/**
 * agora/register.ts: the proposal register and the corrections ledger.
 *
 * An optional, zero-database layer a deployment may opt into. Nothing here
 * names a country, a subject, or a record kind: kinds and ids arrive as
 * strings, so the same schemas serve any corpus.
 *
 * Two shapes live here:
 *   - a proposal: one intent, one target, field changes, sources, a reason.
 *   - a register line: one decided outcome, appended to a JSONL ledger and
 *     chained to the previous line by a SHA-256 hash.
 *
 * The proposal status machine is explicit. A transition that is not listed
 * does not exist, and terminal states have no outgoing transitions at all.
 */

import { createHash } from 'node:crypto';
import { z } from 'zod';
import { project } from '../kernel/canonical.ts';
import { slug } from '../kernel/envelope.ts';

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------

export const ProposalIntent = z.enum([
  'erratum',
  'supersede',
  'dispute',
  'add-source',
  'regrade',
  'add-record',
  'resolve-dispute'
]);
export type ProposalIntentValue = z.infer<typeof ProposalIntent>;

export const ProposalStatus = z.enum([
  'submitted',
  'screened',
  'declined',
  'open',
  'needs-source',
  'withdrawn',
  'lapsed',
  'accepted',
  'disputed',
  'rejected',
  'applied',
  'stale',
  'superseded',
  'closed'
]);
export type ProposalStatusValue = z.infer<typeof ProposalStatus>;
export type ProposalStatus = ProposalStatusValue;

export const CorrectionOrigin = z.enum(['community', 'research-pass', 'maintainer']);
export type CorrectionOriginValue = z.infer<typeof CorrectionOrigin>;

export const ProposalActor = z.enum(['human', 'agent']);
export type ProposalActorValue = z.infer<typeof ProposalActor>;

export const AGENT_CLIENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/:+-]{0,79}$/;
export const AgentClientSchema = z
  .string()
  .min(1)
  .max(80)
  .regex(AGENT_CLIENT_PATTERN, 'agent_client must be 1-80 safe identifier characters');

export function resolveProposalActor(proposal: { actor?: ProposalActorValue }): ProposalActorValue {
  return proposal.actor ?? 'human';
}

/**
 * Privacy-preserving origin class for a register line. Examples include
 * 'anonymous-community', 'maintainer', 'reviewer', 'subject' and 'external'.
 * This is a class label only: it must never carry a personal handle or email.
 * Typed as a plain non-empty string so deployments may use their own labels.
 */
export const CorrectionOriginClass = z.string().min(1);
export type CorrectionOriginClassValue = z.infer<typeof CorrectionOriginClass>;

export const RegisterOutcome = z.enum([
  'applied',
  'rejected',
  'dispute-recorded',
  'dispute-resolved',
  'removed'
]);
export type RegisterOutcomeValue = z.infer<typeof RegisterOutcome>;

export const FieldChangeSchema = z.strictObject({
  field: z.string().min(1),
  old: z.unknown(),
  new: z.unknown()
});
export type FieldChange = z.infer<typeof FieldChangeSchema>;

export const TargetSchema = z.strictObject({
  kind: z.string().min(1),
  id: z.string().min(1)
});
export type TargetRef = z.infer<typeof TargetSchema>;

function isCalendarDay(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  );
}

const isoDay = z
  .string()
  .refine((value) => isCalendarDay(value), 'must be a calendar-valid ISO date (YYYY-MM-DD)');

const isoDateOrDateTime = z.string().refine(
  (value) =>
    isCalendarDay(value) ||
    (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(value) &&
      isCalendarDay(value.slice(0, 10)) &&
      !Number.isNaN(Date.parse(value))),
  'must be an ISO date or datetime'
);

const nonBlankMin10 = z
  .string()
  .refine((value) => value.trim().length >= 10, 'must be at least 10 non-blank characters');

export const ProposalSchema = z.strictObject({
  id: slug,
  target: TargetSchema,
  intent: ProposalIntent,
  status: ProposalStatus,
  changes: z.array(FieldChangeSchema),
  sources: z.array(z.string().min(1)),
  reason: nonBlankMin10,
  authorId: z.string().min(1),
  origin: CorrectionOrigin,
  createdAt: isoDateOrDateTime,
  locator: z.string().min(1).optional(),
  reviewerId: z.string().min(1).optional(),
  decisionNote: z.string().min(1).optional(),
  actor: ProposalActor.optional(),
  agent_client: AgentClientSchema.optional()
});
export type Proposal = z.infer<typeof ProposalSchema>;

const hashHex = z.string().regex(/^[0-9a-f]{64}$/, 'must be 64 lowercase hex characters');

export const CorrectionRegisterLineSchema = z.strictObject({
  id: z.string().min(1),
  seq: z.number().int().positive(),
  date: isoDay,
  target: TargetSchema,
  intent: ProposalIntent,
  outcome: RegisterOutcome,
  origin: CorrectionOrigin,
  changes: z.array(FieldChangeSchema),
  sources: z.array(z.string().min(1)),
  reason: nonBlankMin10,
  decided_by: z.string().min(1),
  origin_class: z.string().min(1).optional(),
  commit: z.string().min(1).optional(),
  actor: ProposalActor.optional(),
  agent_client: AgentClientSchema.optional(),
  prev_hash: z.union([z.literal('genesis'), hashHex]),
  hash: hashHex
});
export type CorrectionRegisterLine = z.infer<typeof CorrectionRegisterLineSchema>;

// ---------------------------------------------------------------------------
// The tier rule
// ---------------------------------------------------------------------------

/**
 * A weaker source never overwrites a stronger one.
 *
 * Lower tier numbers are stronger (1 is primary, 5 is a lead). A new source
 * that is strictly stronger than the strongest source the record rests on
 * may supersede it. A weaker or equal new source can only dispute it.
 * With no existing tier on record, there is nothing stronger to yield to.
 */
export function classifySourceConflict(
  recordStrongestTier: number | null,
  newSourceTier: number
): 'supersede' | 'dispute' {
  if (recordStrongestTier === null || newSourceTier < recordStrongestTier) return 'supersede';
  return 'dispute';
}

// ---------------------------------------------------------------------------
// The proposal state machine
// ---------------------------------------------------------------------------

/**
 * Every legal transition, and only those.
 *
 * Terminal states (declined, withdrawn, lapsed, rejected, applied,
 * superseded, closed) have zero outgoing transitions. A stale proposal
 * goes back to open for re-review once its old values are refreshed from
 * the current record.
 */
export const PROPOSAL_TRANSITIONS: Readonly<
  Record<ProposalStatusValue, readonly ProposalStatusValue[]>
> = Object.freeze({
  submitted: Object.freeze(['screened', 'open', 'declined', 'withdrawn'] as const),
  screened: Object.freeze(['open', 'declined', 'withdrawn'] as const),
  declined: Object.freeze([] as const),
  open: Object.freeze([
    'needs-source',
    'accepted',
    'disputed',
    'rejected',
    'withdrawn',
    'lapsed',
    'superseded'
  ] as const),
  'needs-source': Object.freeze(['open', 'rejected', 'withdrawn', 'lapsed'] as const),
  withdrawn: Object.freeze([] as const),
  lapsed: Object.freeze([] as const),
  accepted: Object.freeze(['applied', 'stale', 'rejected', 'superseded'] as const),
  disputed: Object.freeze(['applied', 'stale', 'closed'] as const),
  rejected: Object.freeze([] as const),
  applied: Object.freeze([] as const),
  stale: Object.freeze(['open', 'closed', 'superseded'] as const),
  superseded: Object.freeze([] as const),
  closed: Object.freeze([] as const)
});

export const TERMINAL_PROPOSAL_STATES: ReadonlySet<ProposalStatusValue> = Object.freeze(
  new Set<ProposalStatusValue>([
    'declined',
    'withdrawn',
    'lapsed',
    'rejected',
    'applied',
    'superseded',
    'closed'
  ])
);

export function isTerminalStatus(status: ProposalStatusValue): boolean {
  return TERMINAL_PROPOSAL_STATES.has(status);
}

/**
 * Pure write-path sweep: ids of proposals in 'open' or 'needs-source'
 * whose updated_at is older than lapseAfterDays days relative to nowIso.
 * Callers transition those ids to 'lapsed' on the write path, so no cron
 * job is needed. Invalid timestamps are skipped.
 */
export function sweepLapsedProposals(
  proposals: readonly {
    id: string;
    status: ProposalStatusValue;
    updated_at?: string;
    updatedAt?: string;
  }[],
  nowIso: string,
  lapseAfterDays: number = 30
): string[] {
  const nowMs = Date.parse(nowIso);
  if (Number.isNaN(nowMs) || !Number.isFinite(lapseAfterDays)) return [];
  const thresholdMs = lapseAfterDays * 24 * 60 * 60 * 1000;
  const ids: string[] = [];
  for (const proposal of proposals) {
    if (proposal.status !== 'open' && proposal.status !== 'needs-source') continue;
    const stamp = proposal.updated_at ?? proposal.updatedAt;
    if (stamp === undefined) continue;
    const updatedMs = Date.parse(stamp);
    if (Number.isNaN(updatedMs)) continue;
    if (nowMs - updatedMs > thresholdMs) ids.push(proposal.id);
  }
  return ids;
}

export function canTransition(
  from: ProposalStatusValue,
  to: ProposalStatusValue
): boolean {
  const allowed = PROPOSAL_TRANSITIONS[from];
  return allowed !== undefined && allowed.includes(to);
}

export function assertTransition(
  from: ProposalStatusValue,
  to: ProposalStatusValue
): void {
  if (!canTransition(from, to)) {
    throw new Error(`invalid proposal transition: ${from} -> ${to} is not allowed`);
  }
}

/** A reviewer never decides their own proposal. */
export function assertReviewerNotAuthor(
  proposal: { authorId: string },
  reviewerId: string
): void {
  if (proposal.authorId === reviewerId) {
    throw new Error('a reviewer cannot decide their own proposal');
  }
}

// ---------------------------------------------------------------------------
// The hash-chained register
// ---------------------------------------------------------------------------

/**
 * SHA-256 hex over the canonical projection of a line without its hash.
 * The canonical projection sorts keys, so the hash does not depend on the
 * order in which an object was assembled.
 */
export function computeRegisterLineHash(
  lineWithoutHash: Omit<CorrectionRegisterLine, 'hash'> | CorrectionRegisterLine
): string {
  const copy: Record<string, unknown> = { ...(lineWithoutHash as Record<string, unknown>) };
  delete copy.hash;
  return createHash('sha256')
    .update(JSON.stringify(project(copy)))
    .digest('hex');
}

export type CreateRegisterLineInput = Omit<
  CorrectionRegisterLine,
  'hash' | 'prev_hash' | 'seq'
> & {
  prev_hash?: string;
  hash?: string;
  seq?: number;
};

/**
 * Stamp a new register line: attach the previous line's hash (or 'genesis'
 * for the first line) and compute this line's own hash over the result.
 */
export function createRegisterLine(
  prevHash: string,
  seq: number,
  input: CreateRegisterLineInput
): CorrectionRegisterLine {
  if (prevHash !== 'genesis' && !/^[0-9a-f]{64}$/.test(prevHash)) {
    throw new Error('prevHash must be "genesis" or 64 lowercase hex characters');
  }
  if (!Number.isInteger(seq) || seq < 1) {
    throw new Error('seq must be a positive integer');
  }
  const withoutHash: Omit<CorrectionRegisterLine, 'hash'> = {
    id: input.id,
    seq,
    date: input.date,
    target: input.target,
    intent: input.intent,
    outcome: input.outcome,
    origin: input.origin,
    changes: input.changes,
    sources: input.sources,
    reason: input.reason,
    decided_by: input.decided_by,
    ...(input.origin_class !== undefined ? { origin_class: input.origin_class } : {}),
    ...(input.commit !== undefined ? { commit: input.commit } : {}),
    ...(input.actor !== undefined ? { actor: input.actor } : {}),
    ...(input.agent_client !== undefined ? { agent_client: input.agent_client } : {}),
    prev_hash: prevHash as CorrectionRegisterLine['prev_hash']
  };
  const line: CorrectionRegisterLine = {
    ...withoutHash,
    hash: computeRegisterLineHash(withoutHash)
  };
  return CorrectionRegisterLineSchema.parse(line);
}

/** Parse a JSONL register. Blank lines are skipped; every other line must validate. */
export function parseRegisterJsonl(text: string): CorrectionRegisterLine[] {
  const lines: CorrectionRegisterLine[] = [];
  const rawLines = text.split(/\r?\n/);
  for (let i = 0; i < rawLines.length; i++) {
    const raw = rawLines[i];
    if (raw.trim() === '') continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (e) {
      throw new Error(`register line ${i + 1}: invalid JSON: ${(e as Error).message}`);
    }
    lines.push(CorrectionRegisterLineSchema.parse(parsed));
  }
  return lines;
}

/**
 * Verify a chain: sequence numbers run 1..N, the first line points at
 * 'genesis', every later line points at its predecessor's hash, and every
 * line's hash recomputes from its own content.
 */
export function verifyRegisterChain(
  lines: readonly CorrectionRegisterLine[]
): { ok: boolean; errors: string[] } {
  const errors: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const label = `line ${i + 1} (seq ${line.seq}, id ${line.id})`;

    const checked = CorrectionRegisterLineSchema.safeParse(line);
    if (!checked.success) {
      errors.push(`${label}: does not match the register schema`);
    }

    if (line.seq !== i + 1) {
      errors.push(`${label}: seq is ${line.seq}, expected ${i + 1}`);
    }

    if (i === 0) {
      if (line.prev_hash !== 'genesis') {
        errors.push(`${label}: first line must have prev_hash "genesis"`);
      }
    } else if (line.prev_hash !== lines[i - 1].hash) {
      errors.push(`${label}: prev_hash does not match the previous line's hash`);
    }

    if (computeRegisterLineHash(line) !== line.hash) {
      errors.push(`${label}: hash does not recompute from the line content`);
    }
  }
  return { ok: errors.length === 0, errors };
}

/** Every register line decided on one record, newest first. */
export function correctionsForRecord(
  lines: readonly CorrectionRegisterLine[],
  kind: string,
  id: string
): CorrectionRegisterLine[] {
  return lines
    .filter((line) => line.target.kind === kind && line.target.id === id)
    .sort((a, b) => b.seq - a.seq);
}

/**
 * Group register lines by target as `${target_kind}:${target_id}`, each
 * group newest-first by seq descending, so static record-page builders can
 * render a per-record Corrections section with an O(1) lookup.
 */
export function buildCorrectionsIndex(
  lines: readonly CorrectionRegisterLine[]
): ReadonlyMap<string, CorrectionRegisterLine[]> {
  const index = new Map<string, CorrectionRegisterLine[]>();
  const sorted = [...lines].sort((a, b) => b.seq - a.seq);
  for (const line of sorted) {
    const key = `${line.target.kind}:${line.target.id}`;
    const existing = index.get(key);
    if (existing) {
      existing.push(line);
    } else {
      index.set(key, [line]);
    }
  }
  return index;
}
