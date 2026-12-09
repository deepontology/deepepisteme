/**
 * test/agora.ts: the optional Agora register and governance layer.
 *
 * Covers the seven intents, the source tier rule, the explicit proposal
 * state machine (including terminal states with no way out), the
 * self-review refusal, the hash-chained register (creation, verification,
 * and tamper cases), the mode gate, the trust policy, the rate limiter,
 * the abuse checks, and applying a proposal to a record file (clean apply,
 * stale old-value detection, and the dispute append).
 */

import { parseDocument } from 'yaml';
import { createEngine } from '../src/engine.ts';
import { ruritania } from '../examples/ruritania/deployment.ts';
import {
  CorrectionOrigin,
  CorrectionRegisterLineSchema,
  FieldChangeSchema,
  ProposalIntent,
  ProposalSchema,
  ProposalStatus,
  RegisterOutcome,
  PROPOSAL_TRANSITIONS,
  TERMINAL_PROPOSAL_STATES,
  assertReviewerNotAuthor,
  assertTransition,
  buildCorrectionsIndex,
  canTransition,
  classifySourceConflict,
  computeRegisterLineHash,
  correctionsForRecord,
  createRegisterLine,
  isTerminalStatus,
  parseRegisterJsonl,
  sweepLapsedProposals,
  verifyRegisterChain,
  type CorrectionRegisterLine,
  type CreateRegisterLineInput,
  type ProposalIntentValue,
  type ProposalStatusValue
} from '../src/agora/register.ts';
import * as agora from '../src/agora/index.ts';
import {
  DEFAULT_TRUST_POLICY,
  applyProposalToYaml,
  canPerformWithTrust,
  checkSubmissionAbuse,
  createRateLimiter,
  isModeAllowed,
  type CommunityAction,
  type CommunityMode
} from '../src/agora/governance.ts';

let failures = 0;
let passes = 0;

function assert(name: string, cond: boolean, detail = '') {
  if (cond) {
    passes++;
    console.log(`  ok    ${name}`);
  } else {
    failures++;
    console.error(`  FAIL  ${name}${detail ? `: ${detail}` : ''}`);
  }
}

function throwsWith(fn: () => unknown, needle: string): boolean {
  try {
    fn();
    return false;
  } catch (e) {
    return String((e as Error).message).includes(needle);
  }
}

// ---------------------------------------------------------------------------
// Schemas: the enums and every intent
// ---------------------------------------------------------------------------

console.log('\n  -- schema enums --\n');

assert(
  'ProposalIntent carries the seven intents',
  ProposalIntent.options.join(',') ===
    'erratum,supersede,dispute,add-source,regrade,add-record,resolve-dispute'
);
assert(
  'ProposalStatus carries the fourteen states',
  ProposalStatus.options.join(',') ===
    'submitted,screened,declined,open,needs-source,withdrawn,lapsed,accepted,disputed,rejected,applied,stale,superseded,closed'
);
assert('ProposalStatus has fourteen options', ProposalStatus.options.length === 14);
assert(
  'CorrectionOrigin carries the three origins',
  CorrectionOrigin.options.join(',') === 'community,research-pass,maintainer'
);
assert(
  'RegisterOutcome carries the five outcomes',
  RegisterOutcome.options.join(',') ===
    'applied,rejected,dispute-recorded,dispute-resolved,removed'
);

function proposalFor(intent: ProposalIntentValue, overrides: Record<string, unknown> = {}) {
  return {
    id: 'prop-1',
    target: { kind: 'claim', id: 'rec-a' },
    intent,
    status: 'submitted',
    changes: [{ field: 'title', old: 'Old title', new: 'New title' }],
    sources: ['source-1'],
    reason: 'The cited source states the new value plainly',
    authorId: 'author-1',
    origin: 'community',
    createdAt: '2026-12-01T10:00:00.000Z',
    ...overrides
  };
}

for (const intent of ProposalIntent.options) {
  assert(
    `ProposalSchema accepts intent ${intent}`,
    ProposalSchema.safeParse(proposalFor(intent)).success
  );
}
assert(
  'ProposalSchema accepts a date-only createdAt',
  ProposalSchema.safeParse(proposalFor('erratum', { createdAt: '2026-12-01' })).success
);
assert(
  'ProposalSchema accepts the optional fields',
  ProposalSchema.safeParse(
    proposalFor('dispute', { locator: 'page 2', reviewerId: 'reviewer-1', decisionNote: 'noted' })
  ).success
);
assert(
  'ProposalSchema refuses a short reason',
  !ProposalSchema.safeParse(proposalFor('erratum', { reason: 'short' })).success
);
assert(
  'ProposalSchema refuses a whitespace-only reason',
  !ProposalSchema.safeParse(proposalFor('erratum', { reason: '          ' })).success
);
assert(
  'ProposalSchema refuses a non-slug id',
  !ProposalSchema.safeParse(proposalFor('erratum', { id: 'Bad Slug!' })).success
);
assert(
  'ProposalSchema refuses an unknown status',
  !ProposalSchema.safeParse(proposalFor('erratum', { status: 'queued' })).success
);
assert(
  'ProposalSchema refuses a non-ISO createdAt',
  !ProposalSchema.safeParse(proposalFor('erratum', { createdAt: '1 December 2026' })).success
);
assert(
  'ProposalSchema is strict about unknown keys',
  !ProposalSchema.safeParse(proposalFor('erratum', { votes: 3 })).success
);
assert(
  'FieldChangeSchema accepts a change',
  FieldChangeSchema.safeParse({ field: 'title', old: 'a', new: 'b' }).success
);
assert(
  'FieldChangeSchema refuses unknown keys',
  !FieldChangeSchema.safeParse({ field: 'title', old: 'a', new: 'b', extra: 1 }).success
);
assert(
  'FieldChangeSchema refuses an empty field name',
  !FieldChangeSchema.safeParse({ field: '', old: 'a', new: 'b' }).success
);

// ---------------------------------------------------------------------------
// The tier rule
// ---------------------------------------------------------------------------

console.log('\n  -- the tier rule --\n');

assert('no existing tier: a new source supersedes', classifySourceConflict(null, 3) === 'supersede');
assert('no existing tier, weakest new source: supersede', classifySourceConflict(null, 5) === 'supersede');
assert('stronger new source (2 < 3): supersede', classifySourceConflict(3, 2) === 'supersede');
assert('strongest new source (1 < 5): supersede', classifySourceConflict(5, 1) === 'supersede');
assert('equal tier (3 = 3): dispute', classifySourceConflict(3, 3) === 'dispute');
assert('weaker new source (4 > 3): dispute', classifySourceConflict(3, 4) === 'dispute');
assert('weakest new source (5 > 1): dispute', classifySourceConflict(1, 5) === 'dispute');

// ---------------------------------------------------------------------------
// The state machine
// ---------------------------------------------------------------------------

console.log('\n  -- the state machine --\n');

const legal: Record<ProposalStatusValue, readonly ProposalStatusValue[]> = {
  submitted: ['screened', 'open', 'declined', 'withdrawn'],
  screened: ['open', 'declined', 'withdrawn'],
  declined: [],
  open: ['needs-source', 'accepted', 'disputed', 'rejected', 'withdrawn', 'lapsed', 'superseded'],
  'needs-source': ['open', 'rejected', 'withdrawn', 'lapsed'],
  withdrawn: [],
  lapsed: [],
  accepted: ['applied', 'stale', 'rejected', 'superseded'],
  disputed: ['applied', 'stale', 'closed'],
  rejected: [],
  applied: [],
  stale: ['open', 'closed', 'superseded'],
  superseded: [],
  closed: []
};

for (const status of ProposalStatus.options) {
  assert(
    `PROPOSAL_TRANSITIONS[${status}] is exactly the legal set`,
    JSON.stringify(PROPOSAL_TRANSITIONS[status]) === JSON.stringify(legal[status]),
    JSON.stringify(PROPOSAL_TRANSITIONS[status])
  );
}

for (const from of ProposalStatus.options) {
  for (const to of ProposalStatus.options) {
    assert(
      `canTransition(${from} -> ${to}) is ${legal[from].includes(to)}`,
      canTransition(from, to) === legal[from].includes(to)
    );
  }
}

const terminals: readonly ProposalStatusValue[] = [
  'declined',
  'withdrawn',
  'lapsed',
  'rejected',
  'applied',
  'superseded',
  'closed'
];
for (const from of terminals) {
  assert(
    `terminal state ${from} has zero outgoing transitions`,
    PROPOSAL_TRANSITIONS[from].length === 0 &&
      ProposalStatus.options.every((to) => !canTransition(from, to))
  );
  assert(
    `assertTransition refuses ${from} -> open`,
    throwsWith(() => assertTransition(from, 'open'), 'not allowed')
  );
}
assert(
  'assertTransition allows submitted -> open',
  !throwsWith(() => assertTransition('submitted', 'open'), 'not allowed')
);
assert(
  'assertTransition refuses submitted -> accepted',
  throwsWith(() => assertTransition('submitted', 'accepted'), 'submitted -> accepted')
);
assert(
  'assertTransition refuses open -> submitted',
  throwsWith(() => assertTransition('open', 'submitted'), 'not allowed')
);
assert(
  'TERMINAL_PROPOSAL_STATES is exactly the seven terminal states',
  TERMINAL_PROPOSAL_STATES.size === 7 &&
    terminals.every((s) => TERMINAL_PROPOSAL_STATES.has(s)) &&
    ProposalStatus.options.every(
      (s) => TERMINAL_PROPOSAL_STATES.has(s) === terminals.includes(s)
    )
);
for (const status of ProposalStatus.options) {
  assert(
    `isTerminalStatus(${status}) is ${terminals.includes(status)}`,
    isTerminalStatus(status) === terminals.includes(status)
  );
}

assert(
  'a reviewer cannot decide their own proposal',
  throwsWith(
    () => assertReviewerNotAuthor({ authorId: 'author-1' }, 'author-1'),
    'own proposal'
  )
);
assert(
  'a different reviewer may decide',
  !throwsWith(() => assertReviewerNotAuthor({ authorId: 'author-1' }, 'reviewer-1'), 'own proposal')
);

// ---------------------------------------------------------------------------
// The hash-chained register
// ---------------------------------------------------------------------------

console.log('\n  -- the hash-chained register --\n');

function lineInput(overrides: Partial<CreateRegisterLineInput> = {}): CreateRegisterLineInput {
  return {
    id: 'cr-20261201-0001',
    date: '2026-12-01',
    target: { kind: 'claim', id: 'rec-a' },
    intent: 'erratum',
    outcome: 'applied',
    origin: 'community',
    changes: [{ field: 'title', old: 'Old title', new: 'New title' }],
    sources: ['source-1'],
    reason: 'The cited source states the new value plainly',
    decided_by: 'maintainer',
    ...overrides
  };
}

const line1 = createRegisterLine('genesis', 1, lineInput());
const line2 = createRegisterLine(
  line1.hash,
  2,
  lineInput({
    id: 'cr-20261202-0002',
    date: '2026-12-02',
    intent: 'supersede',
    outcome: 'applied',
    decided_by: 'reviewer-1'
  })
);
const line3 = createRegisterLine(
  line2.hash,
  3,
  lineInput({
    id: 'cr-20261203-0003',
    date: '2026-12-03',
    target: { kind: 'claim', id: 'rec-b' },
    intent: 'dispute',
    outcome: 'dispute-recorded',
    origin: 'research-pass'
  })
);
const chain = [line1, line2, line3];

assert('first line stamps prev_hash genesis', line1.prev_hash === 'genesis');
assert('second line points at the first hash', line2.prev_hash === line1.hash);
assert('third line points at the second hash', line3.prev_hash === line2.hash);
assert('every hash is 64 lowercase hex', chain.every((l) => /^[0-9a-f]{64}$/.test(l.hash)));
assert(
  'created lines validate against the register schema',
  chain.every((l) => CorrectionRegisterLineSchema.safeParse(l).success)
);
assert(
  'line hashes recompute from their content',
  chain.every((l) => computeRegisterLineHash(l) === l.hash)
);
assert(
  'the hash does not depend on key order',
  computeRegisterLineHash({ ...line1 }) === line1.hash &&
    computeRegisterLineHash(JSON.parse(JSON.stringify(line1)) as CorrectionRegisterLine) ===
      line1.hash
);
assert('verifyRegisterChain accepts a clean chain', verifyRegisterChain(chain).ok);
assert(
  'verifyRegisterChain accepts an empty chain',
  verifyRegisterChain([]).ok && verifyRegisterChain([]).errors.length === 0
);

const tamperedReason = chain.map((l, i) =>
  i === 1 ? { ...l, reason: 'A different reason entered after the fact' } : l
);
const tamperedCheck = verifyRegisterChain(tamperedReason);
assert('an edited reason breaks verification', !tamperedCheck.ok);
assert(
  'the edited-reason error names the hash',
  tamperedCheck.errors.some((e) => e.includes('hash does not recompute')),
  tamperedCheck.errors.join('; ')
);

const reordered = [line2, line1, line3];
const reorderedCheck = verifyRegisterChain(reordered);
assert('reordered lines break verification', !reorderedCheck.ok);
assert(
  'the reorder is caught on sequence or genesis',
  reorderedCheck.errors.some((e) => e.includes('seq is') || e.includes('genesis')),
  reorderedCheck.errors.join('; ')
);

const brokenPrev = chain.map((l, i) =>
  i === 2 ? { ...l, prev_hash: '0'.repeat(64) } : l
);
const brokenCheck = verifyRegisterChain(brokenPrev);
assert('a broken prev_hash breaks verification', !brokenCheck.ok);
assert(
  'the broken prev_hash error is reported',
  brokenCheck.errors.some((e) => e.includes('prev_hash')),
  brokenCheck.errors.join('; ')
);

assert(
  'createRegisterLine refuses a malformed prevHash',
  throwsWith(() => createRegisterLine('not-a-hash', 4, lineInput()), 'genesis')
);
assert(
  'createRegisterLine refuses a zero seq',
  throwsWith(() => createRegisterLine('genesis', 0, lineInput()), 'positive integer')
);
assert(
  'the register schema refuses seq 0',
  !CorrectionRegisterLineSchema.safeParse({ ...line1, seq: 0 }).success
);
assert(
  'the register schema refuses an uppercase hash',
  !CorrectionRegisterLineSchema.safeParse({ ...line1, hash: line1.hash.toUpperCase() }).success
);
assert(
  'the register schema refuses an impossible date',
  !CorrectionRegisterLineSchema.safeParse({ ...line1, date: '2026-02-31' }).success
);

const jsonl = `${chain.map((l) => JSON.stringify(l)).join('\n')}\n`;
const parsed = parseRegisterJsonl(jsonl);
assert(
  'parseRegisterJsonl round-trips a register',
  JSON.stringify(parsed) === JSON.stringify(chain)
);
assert('parseRegisterJsonl accepts empty text', parseRegisterJsonl('').length === 0);
assert(
  'parseRegisterJsonl refuses malformed JSON',
  throwsWith(() => parseRegisterJsonl('{not json}\n'), 'invalid JSON')
);
assert('the chain parsed back still verifies', verifyRegisterChain(parsed).ok);

// correctionsForRecord
const line4 = createRegisterLine(
  line3.hash,
  4,
  lineInput({
    id: 'cr-20261204-0004',
    date: '2026-12-04',
    intent: 'dispute',
    outcome: 'rejected',
    decided_by: 'reviewer-2'
  })
);
const withRecA = [...chain, line4];
const forRecA = correctionsForRecord(withRecA, 'claim', 'rec-a');
assert(
  'correctionsForRecord returns newest first',
  forRecA.map((l) => l.seq).join(',') === '4,2,1',
  forRecA.map((l) => l.seq).join(',')
);
assert(
  'correctionsForRecord filters by kind and id',
  correctionsForRecord(withRecA, 'claim', 'rec-b').map((l) => l.seq).join(',') === '3' &&
    correctionsForRecord(withRecA, 'other-kind', 'rec-a').length === 0
);
assert(
  'correctionsForRecord is empty for an untouched record',
  correctionsForRecord(withRecA, 'claim', 'rec-unknown').length === 0
);

// buildCorrectionsIndex
const indexByTarget = buildCorrectionsIndex(withRecA);
assert(
  'buildCorrectionsIndex groups by kind:id newest-first',
  (indexByTarget.get('claim:rec-a') ?? []).map((l) => l.seq).join(',') === '4,2,1' &&
    (indexByTarget.get('claim:rec-b') ?? []).map((l) => l.seq).join(',') === '3',
  [...indexByTarget.entries()].map(([k, v]) => `${k}=${v.map((l) => l.seq).join(',')}`).join('; ')
);
assert(
  'buildCorrectionsIndex lookup for an untouched record is undefined',
  indexByTarget.get('claim:rec-unknown') === undefined
);
assert(
  'buildCorrectionsIndex sorts newest-first even from unsorted input',
  (buildCorrectionsIndex([...withRecA].reverse()).get('claim:rec-a') ?? [])
    .map((l) => l.seq)
    .join(',') === '4,2,1'
);
assert('buildCorrectionsIndex of no lines is empty', buildCorrectionsIndex([]).size === 0);

// origin_class without commit
const anonLine = createRegisterLine(
  line4.hash,
  5,
  lineInput({
    id: 'cr-20261205-0005',
    date: '2026-12-05',
    origin_class: 'anonymous-community'
  })
);
assert('origin_class is carried on the line', anonLine.origin_class === 'anonymous-community');
assert('a line with origin_class may omit commit', !('commit' in anonLine) || anonLine.commit === undefined);
assert(
  'origin_class lines validate and recompute',
  CorrectionRegisterLineSchema.safeParse(anonLine).success &&
    computeRegisterLineHash(anonLine) === anonLine.hash
);
assert(
  'origin_class accepts the documented example classes',
  ['anonymous-community', 'maintainer', 'reviewer', 'subject', 'external', 'custom-class'].every(
    (oc) => CorrectionRegisterLineSchema.safeParse({ ...line1, origin_class: oc }).success
  )
);
assert(
  'origin_class survives a JSONL round-trip',
  parseRegisterJsonl(`${JSON.stringify(anonLine)}\n`)[0]?.origin_class === 'anonymous-community'
);
assert(
  'verifyRegisterChain accepts a chain carrying origin_class',
  verifyRegisterChain([...withRecA, anonLine]).ok
);

// sweepLapsedProposals
const sweepNow = '2026-12-31T00:00:00.000Z';
const sweepInput: Array<{ id: string; status: ProposalStatusValue; updated_at: string }> = [
  { id: 'p-old-open', status: 'open', updated_at: '2026-11-30T00:00:00.000Z' },
  { id: 'p-old-needs', status: 'needs-source', updated_at: '2026-11-01T00:00:00.000Z' },
  { id: 'p-recent-open', status: 'open', updated_at: '2026-12-20T00:00:00.000Z' },
  { id: 'p-exact-open', status: 'open', updated_at: '2026-12-01T00:00:00.000Z' },
  { id: 'p-old-accepted', status: 'accepted', updated_at: '2026-01-01T00:00:00.000Z' },
  { id: 'p-old-submitted', status: 'submitted', updated_at: '2026-01-01T00:00:00.000Z' },
  { id: 'p-old-screened', status: 'screened', updated_at: '2026-01-01T00:00:00.000Z' },
  { id: 'p-old-disputed', status: 'disputed', updated_at: '2026-01-01T00:00:00.000Z' },
  { id: 'p-old-stale', status: 'stale', updated_at: '2026-01-01T00:00:00.000Z' },
  { id: 'p-old-closed', status: 'closed', updated_at: '2026-01-01T00:00:00.000Z' },
  { id: 'p-old-applied', status: 'applied', updated_at: '2026-01-01T00:00:00.000Z' },
  { id: 'p-old-declined', status: 'declined', updated_at: '2026-01-01T00:00:00.000Z' },
  { id: 'p-bad-date', status: 'open', updated_at: 'not-a-date' }
];
assert(
  'sweepLapsedProposals defaults to 30 days and only sweeps open/needs-source',
  sweepLapsedProposals(sweepInput, sweepNow).join(',') === 'p-old-open,p-old-needs',
  sweepLapsedProposals(sweepInput, sweepNow).join(',')
);
assert(
  'sweepLapsedProposals honours a custom threshold',
  sweepLapsedProposals(sweepInput, sweepNow, 10).join(',') ===
    'p-old-open,p-old-needs,p-recent-open,p-exact-open',
  sweepLapsedProposals(sweepInput, sweepNow, 10).join(',')
);
assert(
  'sweepLapsedProposals with a huge threshold sweeps nothing',
  sweepLapsedProposals(sweepInput, sweepNow, 10000).length === 0
);
assert('sweepLapsedProposals of no proposals is empty', sweepLapsedProposals([], sweepNow).length === 0);
assert(
  'sweepLapsedProposals accepts date-only timestamps',
  sweepLapsedProposals(
    [{ id: 'p-date-only', status: 'open', updated_at: '2026-11-01' }],
    sweepNow
  ).join(',') === 'p-date-only'
);

// ---------------------------------------------------------------------------
// The mode gate
// ---------------------------------------------------------------------------

console.log('\n  -- the mode gate --\n');

const modes: readonly CommunityMode[] = ['off', 'read-only', 'beta', 'open'];
const actions: readonly CommunityAction[] = ['read', 'propose', 'review', 'moderate'];
const allowedByMode: Record<CommunityMode, readonly CommunityAction[]> = {
  off: [],
  'read-only': ['read'],
  beta: ['read', 'propose', 'review', 'moderate'],
  open: ['read', 'propose', 'review', 'moderate']
};
for (const mode of modes) {
  for (const action of actions) {
    assert(
      `isModeAllowed(${mode}, ${action}) is ${allowedByMode[mode].includes(action)}`,
      isModeAllowed(mode, action) === allowedByMode[mode].includes(action)
    );
  }
}

// ---------------------------------------------------------------------------
// The trust policy
// ---------------------------------------------------------------------------

console.log('\n  -- the trust policy --\n');

assert('default policy: level 0 may erratum', canPerformWithTrust(0, 'erratum'));
assert('default policy: level 1 may erratum', canPerformWithTrust(1, 'erratum'));
assert('default policy: level 0 may dispute', canPerformWithTrust(0, 'dispute'));
assert('default policy: level 1 may dispute', canPerformWithTrust(1, 'dispute'));
assert('default policy: level 0 may supersede', canPerformWithTrust(0, 'supersede'));
assert('default policy: level 1 may supersede', canPerformWithTrust(1, 'supersede'));
assert('default policy: level 0 may add-source', canPerformWithTrust(0, 'add-source'));
assert('default policy: level 1 may add-source', canPerformWithTrust(1, 'add-source'));
assert('default policy: level 0 may not add-record', !canPerformWithTrust(0, 'add-record'));
assert('default policy: level 0 may not regrade', !canPerformWithTrust(0, 'regrade'));
assert('default policy: level 0 may not resolve-dispute', !canPerformWithTrust(0, 'resolve-dispute'));
assert(
  'default policy: level 0 intents are exactly erratum/supersede/dispute/add-source',
  ProposalIntent.options.filter((i) => canPerformWithTrust(0, i)).join(',') ===
    'erratum,supersede,dispute,add-source'
);
assert(
  'default policy: level 2 unlocks add-record/regrade/resolve-dispute',
  ProposalIntent.options.every((i) => canPerformWithTrust(2, i)) &&
    DEFAULT_TRUST_POLICY.erratum === 0 &&
    DEFAULT_TRUST_POLICY.supersede === 0 &&
    DEFAULT_TRUST_POLICY.dispute === 0 &&
    DEFAULT_TRUST_POLICY['add-source'] === 0 &&
    DEFAULT_TRUST_POLICY['add-record'] === 2 &&
    DEFAULT_TRUST_POLICY.regrade === 2 &&
    DEFAULT_TRUST_POLICY['resolve-dispute'] === 2
);
assert('default policy: level 1 may not add-record', !canPerformWithTrust(1, 'add-record'));
assert('default policy: level 2 may add-record', canPerformWithTrust(2, 'add-record'));
assert('default policy: level 1 may not regrade', !canPerformWithTrust(1, 'regrade'));
assert('default policy: level 2 may regrade', canPerformWithTrust(2, 'regrade'));
assert(
  'default policy: level 1 may not resolve-dispute',
  !canPerformWithTrust(1, 'resolve-dispute')
);
assert(
  'default policy: level 2 may resolve-dispute',
  canPerformWithTrust(2, 'resolve-dispute')
);
assert(
  'level 3 passes every default threshold',
  ProposalIntent.options.every((intent) => canPerformWithTrust(3, intent))
);
assert('the default policy is frozen', Object.isFrozen(DEFAULT_TRUST_POLICY));
assert(
  'a custom policy can lower a threshold',
  canPerformWithTrust(0, 'erratum', { erratum: 0 })
);
assert(
  'a custom policy can raise a threshold',
  !canPerformWithTrust(2, 'add-record', { 'add-record': 3 }) &&
    canPerformWithTrust(3, 'add-record', { 'add-record': 3 })
);
assert(
  'a nested minByIntent policy is honoured',
  canPerformWithTrust(1, 'add-record', { minByIntent: { 'add-record': 1 } })
);
assert(
  'intents a policy does not name keep the default',
  !canPerformWithTrust(0, 'add-record', { erratum: 0 }) &&
    canPerformWithTrust(0, 'dispute', { erratum: 0 })
);
assert(
  'meetsTrust alias agrees with canPerformWithTrust',
  typeof agora.meetsTrust === 'function' &&
    agora.meetsTrust(0, 'erratum') === canPerformWithTrust(0, 'erratum') &&
    agora.meetsTrust(0, 'add-record') === canPerformWithTrust(0, 'add-record')
);

// ---------------------------------------------------------------------------
// The rate limiter
// ---------------------------------------------------------------------------

console.log('\n  -- the rate limiter --\n');

const limiter = createRateLimiter({ windowMs: 1000, max: 2 });
const first = limiter.check('key-a', 0);
assert('limiter allows the first check', first.allowed && first.remaining === 1, JSON.stringify(first));
assert('limiter resetAt is the window end', first.resetAt === 1000);
const second = limiter.check('key-a', 100);
assert(
  'limiter allows the second check and reports none remaining',
  second.allowed && second.remaining === 0,
  JSON.stringify(second)
);
const blocked = limiter.check('key-a', 200);
assert(
  'limiter blocks the third check inside the window',
  !blocked.allowed && blocked.remaining === 0 && blocked.resetAt === 1000,
  JSON.stringify(blocked)
);
assert('limiter buckets are independent per key', limiter.check('key-b', 200).allowed);
const afterWindow = limiter.check('key-a', 1001);
assert(
  'limiter is a sliding window: the oldest entry lapses',
  afterWindow.allowed && afterWindow.resetAt === 1100,
  JSON.stringify(afterWindow)
);
assert(
  'a second limiter does not share buckets',
  createRateLimiter({ windowMs: 1000, max: 1 }).check('key-a', 0).allowed
);
assert(
  'limiter refuses a non-positive window',
  throwsWith(() => createRateLimiter({ windowMs: 0, max: 1 }), 'windowMs')
);
assert(
  'limiter refuses a zero max',
  throwsWith(() => createRateLimiter({ windowMs: 1000, max: 0 }), 'max')
);

// ---------------------------------------------------------------------------
// Abuse checks
// ---------------------------------------------------------------------------

console.log('\n  -- abuse checks --\n');

assert(
  'a filled honeypot is refused',
  !checkSubmissionAbuse({ honeypot: 'http://spam.example', body: 'A real looking body of text' }).ok
);
assert(
  'a blank honeypot passes',
  checkSubmissionAbuse({ honeypot: '   ', body: 'A real looking body of text' }).ok
);
assert('an empty body is refused', !checkSubmissionAbuse({ body: '' }).ok);
assert(
  'a whitespace-only body is refused',
  !checkSubmissionAbuse({ body: '  \n\t ' }).ok
);
assert(
  'an exact duplicate is refused',
  !checkSubmissionAbuse({
    body: 'The same sentence submitted twice in a row',
    recentBodies: ['The same sentence submitted twice in a row']
  }).ok
);
assert(
  'a re-spaced duplicate is refused',
  !checkSubmissionAbuse({
    body: 'the same sentence submitted twice in a row',
    recentBodies: ['The  same sentence   submitted twice in a row']
  }).ok
);
assert(
  'a fresh body passes',
  checkSubmissionAbuse({
    body: 'A different point about a different record entirely',
    recentBodies: ['The same sentence submitted twice in a row']
  }).ok
);
assert(
  'abuse refusals carry a reason',
  typeof checkSubmissionAbuse({ body: '' }).reason === 'string'
);

// ---------------------------------------------------------------------------
// Applying a proposal to a record file
// ---------------------------------------------------------------------------

console.log('\n  -- applying a proposal --\n');

const engine = createEngine(ruritania);
const fileText = `- id: rec-a
  title: Old title
  status: draft
  start: "1956-04-15"
  sources: [source-1]
  verification: unflagged
  disputes:
    - claim: An existing reading of the title
      held_by: The Herald
      status: open

- id: rec-b
  title: Neighbour title
  status: draft
`;

function recordsOf(text: string): Array<Record<string, any>> {
  return parseDocument(text).toJS() as Array<Record<string, any>>;
}

const clean = applyProposalToYaml(engine, fileText, {
  target: { id: 'rec-a' },
  intent: 'erratum',
  changes: [
    { field: 'title', old: 'Old title', new: 'New title' },
    { field: 'status', old: 'draft', new: 'published' }
  ]
});
assert('a clean proposal applies', clean.ok, clean.ok ? '' : clean.reason);
if (clean.ok) {
  const after = recordsOf(clean.text).find((r) => r.id === 'rec-a')!;
  assert('the clean apply sets the title', after.title === 'New title');
  assert('the clean apply sets the status', after.status === 'published');
  assert(
    'the clean apply leaves the neighbouring record untouched',
    JSON.stringify(recordsOf(clean.text).find((r) => r.id === 'rec-b')) ===
      JSON.stringify(recordsOf(fileText).find((r) => r.id === 'rec-b'))
  );
}

const stale = applyProposalToYaml(engine, fileText, {
  target: { id: 'rec-a' },
  intent: 'erratum',
  changes: [{ field: 'title', old: 'A value the record no longer holds', new: 'New title' }]
});
assert('a mismatched old value is stale', !stale.ok && stale.stale, JSON.stringify(stale));
assert(
  'the stale reason names the field',
  !stale.ok && stale.reason.includes('title'),
  !stale.ok ? stale.reason : ''
);

const staleSecond = applyProposalToYaml(engine, fileText, {
  target: { id: 'rec-a' },
  intent: 'supersede',
  changes: [
    { field: 'title', old: 'Old title', new: 'New title' },
    { field: 'status', old: 'archived', new: 'published' }
  ]
});
assert(
  'a mismatch on any one change makes the whole proposal stale',
  !staleSecond.ok && staleSecond.stale
);

const disputed = applyProposalToYaml(engine, fileText, {
  target: { id: 'rec-a' },
  intent: 'dispute',
  changes: [],
  dispute: {
    claim: 'A second reading of the title from another index',
    held_by: 'The Gazette',
    source: 'gazette-1',
    status: 'open'
  }
});
assert('a dispute proposal applies', disputed.ok, disputed.ok ? '' : disputed.reason);
if (disputed.ok) {
  const after = recordsOf(disputed.text).find((r) => r.id === 'rec-a')!;
  assert('the dispute appends a second entry last', after.disputes.length === 2);
  assert(
    'the appended dispute reads back',
    after.disputes[1].held_by === 'The Gazette' && after.disputes[1].status === 'open',
    JSON.stringify(after.disputes[1])
  );
  assert('the existing dispute survives unchanged', after.disputes[0].held_by === 'The Herald');
  assert('the dispute sets verification disputed', after.verification === 'disputed');
  assert('the dispute leaves the adopted title alone', after.title === 'Old title');
}

const disputedBare = applyProposalToYaml(engine, fileText, {
  target: { id: 'rec-b' },
  intent: 'dispute',
  changes: [],
  dispute: { claim: 'A rival reading recorded on a bare record', held_by: 'The Index' }
});
assert('a dispute on a record with no disputes applies', disputedBare.ok, disputedBare.ok ? '' : disputedBare.reason);
if (disputedBare.ok) {
  const after = recordsOf(disputedBare.text).find((r) => r.id === 'rec-b')!;
  assert(
    'the bare record gains a one-entry disputes list',
    Array.isArray(after.disputes) && after.disputes.length === 1 && after.disputes[0].status === 'open'
  );
  assert('the bare record gains disputed verification', after.verification === 'disputed');
}

const missing = applyProposalToYaml(engine, fileText, {
  target: { id: 'rec-unknown' },
  intent: 'erratum',
  changes: [{ field: 'title', old: 'Old title', new: 'New title' }]
});
assert(
  'an unknown record is refused without being stale',
  !missing.ok && !missing.stale && missing.reason.includes('not found')
);

const added = applyProposalToYaml(engine, fileText, {
  target: { id: 'rec-b' },
  intent: 'add-source',
  changes: [{ field: 'note', old: undefined, new: 'A fresh note' }]
});
assert('a change to an absent field is added', added.ok, added.ok ? '' : added.reason);
if (added.ok) {
  assert(
    'the added field reads back',
    recordsOf(added.text).find((r) => r.id === 'rec-b')!.note === 'A fresh note'
  );
}

const dated = applyProposalToYaml(engine, fileText, {
  target: { id: 'rec-a' },
  intent: 'erratum',
  changes: [
    { field: 'start', old: '1956-04-15', new: '1956-04-16' },
    { field: 'sources', old: ['source-1'], new: ['source-1', 'source-2'] }
  ]
});
assert('quoted-date and flow-list changes apply', dated.ok, dated.ok ? '' : dated.reason);
if (dated.ok) {
  const after = recordsOf(dated.text).find((r) => r.id === 'rec-a')!;
  assert(
    'the date stays a string with the new value',
    after.start === '1956-04-16' && typeof after.start === 'string'
  );
  assert(
    'the flow list is replaced as decided',
    JSON.stringify(after.sources) === JSON.stringify(['source-1', 'source-2'])
  );
}

const datedStale = applyProposalToYaml(engine, fileText, {
  target: { id: 'rec-a' },
  intent: 'erratum',
  changes: [{ field: 'start', old: '1956-04-16', new: '1956-04-17' }]
});
assert('an off-by-one quoted date is stale', !datedStale.ok && datedStale.stale);

// The barrel surface.
assert(
  'the barrel exports the register and governance',
  typeof agora.createRegisterLine === 'function' &&
    typeof agora.applyProposalToYaml === 'function' &&
    typeof agora.classifySourceConflict === 'function' &&
    agora.ProposalIntent === ProposalIntent
);
assert(
  'the barrel exports the 14-state helpers',
  typeof agora.isTerminalStatus === 'function' &&
    typeof agora.sweepLapsedProposals === 'function' &&
    typeof agora.buildCorrectionsIndex === 'function' &&
    agora.TERMINAL_PROPOSAL_STATES === TERMINAL_PROPOSAL_STATES &&
    agora.TERMINAL_PROPOSAL_STATES.has('closed') &&
    !agora.TERMINAL_PROPOSAL_STATES.has('open')
);

// V33 guard: applying proposals never writes verification verified by itself.
assert(
  'applying a clean proposal does not set verification verified',
  clean.ok && !clean.text.includes('verification: verified')
);

console.log(`\n  ${passes} passed, ${failures} failed\n`);
if (failures) process.exit(1);
