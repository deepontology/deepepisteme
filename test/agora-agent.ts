/**
 * test/agora-agent.ts: the opt-in Agent-Accessible Agora Protocol.
 *
 * Covers provenance backwards compatibility, Ed25519 signed submissions,
 * SHA-256 hashcash proof of work, closure-scoped posting budgets, wired hold
 * windows, mode and trust gates, evidence-first agent intake, prompt-injection
 * and XSS bounds, the hash-chained intake ledger, opt-in discovery manifest
 * emission through buildSite and llms.txt, injectable fetch helpers, and the
 * `deepepisteme agora discover` / `agora propose` CLI commands. Everything
 * runs offline: loopback HTTP servers bind 127.0.0.1 on port 0 and all temp
 * directories are removed in finally blocks.
 */

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSite } from '../src/site/build.ts';
import {
  AGORA_LIMITS,
  AGORA_MANIFEST_SCHEMA_VERSION,
  AGORA_SUBMISSION_VERSION,
  AGORA_WELL_KNOWN_PATH,
  AGENT_CLIENT_PATTERN,
  AgentClientSchema,
  AgentProposalPayloadSchema,
  AgoraDiscoveryManifestSchema,
  AgoraSiteConfigSchema,
  DEFAULT_HOLD_WINDOW_MS,
  DEFAULT_POW_DIFFICULTY_BITS,
  POW_ALGORITHM,
  ProposalActor,
  ProposalSchema,
  CorrectionRegisterLineSchema,
  SignedAgentSubmissionSchema,
  assertCanAdvanceFromHold,
  buildAgoraDiscoveryManifest,
  canonicalSignedPayloadBytes,
  checkHoldWindow,
  computeHoldUntil,
  computeRegisterLineHash,
  countLeadingZeroBits,
  createAgoraIntakeHandler,
  createAgoraIntakeState,
  createPostingBudget,
  createPowChallenge,
  createRegisterLine,
  discoverAgoraManifest,
  generateAgentKeyPair,
  getHoldWindowMs,
  handleAgoraSubmission,
  hashSignedPayload,
  isHoldExpired,
  parseEd25519PublicKey,
  parseRegisterJsonl,
  powPreimage,
  renderAgoraLlmsSection,
  resolveProposalActor,
  signAgentSubmission,
  solvePowChallenge,
  submitAgoraProposalToEndpoint,
  verifyIntakeLedger,
  verifyPowSolution,
  verifyRegisterChain,
  type AgentKeyPair,
  type AgentProposalPayloadSeed,
  type AgoraIntakeConfig,
  type AgoraIntakeHandler,
  type AgoraSubmissionResult,
  type CreateRegisterLineInput,
  type SignedAgentSubmission
} from '../src/agora/index.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const BIN = join(ROOT, 'bin', 'deepepisteme.js');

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

function proposalFor(intent: string, overrides: Record<string, unknown> = {}) {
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

// ---------------------------------------------------------------------------
// 1. Provenance backwards compatibility
// ---------------------------------------------------------------------------

console.log('\n  -- provenance --\n');

assert(
  'ProposalActor carries human and agent',
  ProposalActor.options.join(',') === 'human,agent'
);
assert('AGENT_CLIENT_PATTERN is a RegExp', AGENT_CLIENT_PATTERN instanceof RegExp);
assert(
  'AgentClientSchema accepts a safe agent client string',
  AgentClientSchema.safeParse('my-agent/1.0').success &&
    AgentClientSchema.safeParse('test-bot/1.0').success
);
assert(
  'AgentClientSchema refuses an overlong agent client',
  !AgentClientSchema.safeParse('a'.repeat(81)).success &&
    !AgentClientSchema.safeParse('a'.repeat(200)).success
);
assert(
  'AgentClientSchema refuses spaces',
  !AgentClientSchema.safeParse('my agent/1.0').success &&
    !AgentClientSchema.safeParse('agent client').success
);
assert(
  'AgentClientSchema refuses markup',
  !AgentClientSchema.safeParse('<script>alert(1)</script>').success &&
    !AgentClientSchema.safeParse('agent/<script>').success
);

const bareProposal = ProposalSchema.parse(proposalFor('erratum'));
assert(
  'ProposalSchema keeps actor and agent_client optional',
  ProposalSchema.safeParse(proposalFor('erratum')).success &&
    !('actor' in bareProposal) &&
    !('agent_client' in bareProposal)
);
assert(
  'resolveProposalActor defaults to human',
  resolveProposalActor({}) === 'human' &&
    resolveProposalActor(bareProposal) === 'human' &&
    resolveProposalActor({ actor: undefined }) === 'human'
);
assert(
  'resolveProposalActor reads the agent actor',
  resolveProposalActor({ actor: 'agent' }) === 'agent'
);
assert(
  'ProposalSchema accepts actor and agent_client',
  ProposalSchema.safeParse(
    proposalFor('erratum', { actor: 'agent', agent_client: 'my-agent/1.0' })
  ).success
);
assert(
  'ProposalSchema refuses an invalid actor',
  !ProposalSchema.safeParse(proposalFor('erratum', { actor: 'robot' })).success
);
assert(
  'ProposalSchema refuses invalid agent_client values',
  !ProposalSchema.safeParse(proposalFor('erratum', { agent_client: 'my agent/1.0' })).success &&
    !ProposalSchema.safeParse(proposalFor('erratum', { agent_client: 'a'.repeat(120) })).success &&
    !ProposalSchema.safeParse(proposalFor('erratum', { agent_client: '<script>alert(1)</script>' }))
      .success
);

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

const plainLine = createRegisterLine('genesis', 1, lineInput());
assert(
  'register lines omit absent provenance fields from their JSON shape',
  !('actor' in plainLine) &&
    !('agent_client' in plainLine) &&
    !JSON.stringify(plainLine).includes('"actor"') &&
    !JSON.stringify(plainLine).includes('"agent_client"')
);
assert(
  'omitting provenance keeps the register line hash unchanged',
  plainLine.hash === '74230ac5c5c5094268c880f2fa0525a21375b945fc478928bc72aef5ce4ce7de',
  plainLine.hash
);

const agentLine = createRegisterLine(
  plainLine.hash,
  2,
  lineInput({
    id: 'cr-20261202-0002',
    date: '2026-12-02',
    actor: 'agent',
    agent_client: 'my-agent/1.0'
  })
);
const siblingLine = createRegisterLine(
  plainLine.hash,
  2,
  lineInput({
    id: 'cr-20261202-0002',
    date: '2026-12-02'
  })
);
assert(
  'agent provenance persists on the register line',
  agentLine.actor === 'agent' && agentLine.agent_client === 'my-agent/1.0'
);
assert(
  'agent provenance enters the SHA-256 chain hash',
  agentLine.hash !== siblingLine.hash &&
    computeRegisterLineHash(agentLine) === agentLine.hash &&
    computeRegisterLineHash({ ...agentLine, actor: 'human' }) !== agentLine.hash
);
assert(
  'agent register lines validate against the schema',
  CorrectionRegisterLineSchema.safeParse(agentLine).success &&
    !CorrectionRegisterLineSchema.safeParse({ ...agentLine, actor: 'robot' }).success &&
    !CorrectionRegisterLineSchema.safeParse({ ...agentLine, agent_client: 'bad client' }).success
);
assert(
  'the register chain with agent provenance verifies',
  verifyRegisterChain([plainLine, agentLine]).ok
);
const reparsedChain = parseRegisterJsonl(
  `${JSON.stringify(plainLine)}\n${JSON.stringify(agentLine)}\n`
);
assert(
  'agent provenance survives a JSONL round-trip',
  reparsedChain.length === 2 &&
    !('actor' in reparsedChain[0]!) &&
    reparsedChain[1]!.actor === 'agent' &&
    reparsedChain[1]!.agent_client === 'my-agent/1.0' &&
    verifyRegisterChain(reparsedChain).ok
);
assert(
  'createRegisterLine refuses an invalid agent_client',
  throwsWith(
    () => createRegisterLine('genesis', 1, lineInput({ actor: 'agent', agent_client: 'bad client' })),
    ''
  )
);

// ---------------------------------------------------------------------------
// 2. Ed25519 signing and verification
// ---------------------------------------------------------------------------

console.log('\n  -- Ed25519 signing --\n');

const TEST_NOW = Date.parse('2026-12-20T12:00:00.000Z');
const TEST_ISO = new Date(TEST_NOW).toISOString();
const agentKey: AgentKeyPair = generateAgentKeyPair();
const otherAgentKey: AgentKeyPair = generateAgentKeyPair();
const BASE_REASON = 'The cited source states the corrected value plainly';
let payloadCounter = 0;

function payloadSeed(
  proposalOverrides: Partial<AgentProposalPayloadSeed['proposal']> = {},
  overrides: Partial<Omit<AgentProposalPayloadSeed, 'proposal'>> = {}
): AgentProposalPayloadSeed {
  payloadCounter++;
  return {
    deploymentId: 'ruritania',
    proposal: {
      id: `prop-agent-${payloadCounter}`,
      target: { kind: 'claim', id: 'rec-a' },
      intent: 'erratum',
      changes: [],
      sources: ['https://example.org/doc'],
      reason: BASE_REASON,
      createdAt: TEST_ISO,
      actor: 'agent',
      agent_client: 'my-agent/1.0',
      ...proposalOverrides
    },
    nonce: `nonce-${payloadCounter}`,
    timestamp: TEST_ISO,
    ...overrides
  };
}

function intakeConfig(overrides: Partial<AgoraIntakeConfig> = {}): AgoraIntakeConfig {
  return {
    deploymentId: 'ruritania',
    endpoint: 'https://agora.example/submit',
    mode: 'open',
    holdWindowMs: 3_600_000,
    pow: { difficultyBits: 4 },
    postingBudget: { windowMs: 86_400_000, perKeyDailyMax: 50, globalWindowMax: 500 },
    ...overrides
  };
}

function signWith(
  payload: AgentProposalPayloadSeed,
  opts: {
    key?: AgentKeyPair;
    difficultyBits?: number;
    nowMs?: number;
    ttlMs?: number;
    expiresAt?: string;
    salt?: string;
    pow?: SignedAgentSubmission['pow'];
  } = {}
): SignedAgentSubmission {
  return signAgentSubmission({
    payload,
    privateKeyPem: (opts.key ?? agentKey).privateKeyPem,
    difficultyBits: opts.difficultyBits ?? 4,
    nowMs: opts.nowMs ?? TEST_NOW,
    ...(opts.ttlMs !== undefined ? { ttlMs: opts.ttlMs } : {}),
    ...(opts.expiresAt !== undefined ? { expiresAt: opts.expiresAt } : {}),
    ...(opts.salt !== undefined ? { salt: opts.salt } : {}),
    ...(opts.pow !== undefined ? { pow: opts.pow } : {})
  });
}

function outcome(result: AgoraSubmissionResult): string {
  return result.ok ? 'OK' : result.code;
}

function failureHasDetail(result: AgoraSubmissionResult): boolean {
  if (result.ok) return false;
  const record = result as unknown as Record<string, unknown>;
  return (
    typeof record['message'] === 'string' ||
    typeof record['reason'] === 'string'
  );
}

function reverseKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(reverseKeys);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).reverse()) {
      out[key] = reverseKeys((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

const parsedHex = parseEd25519PublicKey(agentKey.publicKeyHex);
const parsedPem = parseEd25519PublicKey(agentKey.publicKeyPem);
assert(
  'generateAgentKeyPair returns an Ed25519 hex and PEM pair',
  /^[0-9a-f]{64}$/.test(agentKey.publicKeyHex) &&
    agentKey.publicKeyPem.includes('-----BEGIN PUBLIC KEY-----') &&
    agentKey.privateKeyPem.includes('-----BEGIN PRIVATE KEY-----') &&
    agentKey.publicKeyHex !== otherAgentKey.publicKeyHex
);
assert(
  'parseEd25519PublicKey accepts hex and PEM forms',
  parsedHex.publicKeyHex === agentKey.publicKeyHex &&
    parsedPem.publicKeyHex === agentKey.publicKeyHex &&
    parsedHex.keyObject.asymmetricKeyType === 'ed25519' &&
    parsedPem.keyObject.asymmetricKeyType === 'ed25519'
);
assert(
  'parseEd25519PublicKey refuses malformed keys',
  throwsWith(() => parseEd25519PublicKey('not-a-key'), 'public key') &&
    throwsWith(() => parseEd25519PublicKey(''), 'public key') &&
    throwsWith(() => parseEd25519PublicKey('0'.repeat(63)), 'public key')
);

const validSigned = signWith(payloadSeed());
assert(
  'SignedAgentSubmissionSchema accepts a signed envelope',
  SignedAgentSubmissionSchema.safeParse(validSigned).success &&
    validSigned.payload.version === AGORA_SUBMISSION_VERSION &&
    validSigned.payload.publicKeyHex === agentKey.publicKeyHex &&
    /^[0-9a-f]{128}$/.test(validSigned.signature) &&
    validSigned.pow.challenge.version === POW_ALGORITHM
);
assert(
  'canonicalSignedPayloadBytes is independent of key order',
  canonicalSignedPayloadBytes(validSigned.payload).equals(
    canonicalSignedPayloadBytes(reverseKeys(validSigned.payload) as typeof validSigned.payload)
  ) &&
    !canonicalSignedPayloadBytes(validSigned.payload).equals(
      canonicalSignedPayloadBytes({
        ...validSigned.payload,
        nonce: 'a-different-nonce'
      })
    )
);
const signedBytes = canonicalSignedPayloadBytes(validSigned.payload);
const payloadHash = hashSignedPayload(validSigned.payload);
assert(
  'hashSignedPayload is SHA-256 over the canonical bytes',
  /^[0-9a-f]{64}$/.test(payloadHash) &&
    payloadHash === createHash('sha256').update(signedBytes).digest('hex')
);

const validReceipt = handleAgoraSubmission(
  JSON.stringify(validSigned),
  intakeConfig(),
  undefined,
  TEST_NOW
);
assert(
  'a valid signed submission passes intake',
  validReceipt.ok &&
    validReceipt.proposalId === validSigned.payload.proposal.id &&
    /^[0-9a-f]{64}$/.test(validReceipt.chainHash) &&
    validReceipt.actor === 'agent' &&
    validReceipt.trustLevel === 0 &&
    validReceipt.canonicalPayloadHash === payloadHash,
  JSON.stringify(validReceipt)
);

function mutatedSubmission(raw: SignedAgentSubmission): string {
  return JSON.stringify(raw);
}

const tamperedReason = structuredClone(validSigned);
tamperedReason.payload.proposal.reason = 'A different reason entered after signing the envelope';
assert(
  'a tampered reason fails with INVALID_SIGNATURE',
  outcome(
    handleAgoraSubmission(mutatedSubmission(tamperedReason), intakeConfig(), undefined, TEST_NOW)
  ) === 'INVALID_SIGNATURE'
);
const tamperedSource = structuredClone(validSigned);
tamperedSource.payload.proposal.sources = ['https://example.org/another-source'];
assert(
  'a tampered source fails with INVALID_SIGNATURE',
  outcome(
    handleAgoraSubmission(mutatedSubmission(tamperedSource), intakeConfig(), undefined, TEST_NOW)
  ) === 'INVALID_SIGNATURE'
);
const tamperedActor = structuredClone(validSigned);
tamperedActor.payload.proposal.actor = 'human';
assert(
  'a tampered actor fails with INVALID_SIGNATURE',
  outcome(
    handleAgoraSubmission(mutatedSubmission(tamperedActor), intakeConfig(), undefined, TEST_NOW)
  ) === 'INVALID_SIGNATURE'
);
const wrongKey = structuredClone(validSigned);
wrongKey.payload.publicKeyHex = otherAgentKey.publicKeyHex;
assert(
  'a submission verified against the wrong key fails with INVALID_SIGNATURE',
  outcome(
    handleAgoraSubmission(mutatedSubmission(wrongKey), intakeConfig(), undefined, TEST_NOW)
  ) === 'INVALID_SIGNATURE'
);
const malformedSignature = structuredClone(validSigned);
malformedSignature.signature = 'f'.repeat(128);
const malformedSignatureResult = handleAgoraSubmission(
  mutatedSubmission(malformedSignature),
  intakeConfig(),
  undefined,
  TEST_NOW
);
assert(
  'a malformed signature fails with INVALID_SIGNATURE or INVALID_PUBLIC_KEY',
  outcome(malformedSignatureResult) === 'INVALID_SIGNATURE' ||
    outcome(malformedSignatureResult) === 'INVALID_PUBLIC_KEY',
  outcome(malformedSignatureResult)
);
assert(
  'intake failures carry a structured detail string',
  failureHasDetail(
    handleAgoraSubmission(mutatedSubmission(tamperedReason), intakeConfig(), undefined, TEST_NOW)
  )
);

// ---------------------------------------------------------------------------
// 3. SHA-256 hashcash proof of work
// ---------------------------------------------------------------------------

console.log('\n  -- proof of work --\n');

assert('POW_ALGORITHM is sha256-hc/1', POW_ALGORITHM === 'sha256-hc/1');
assert('DEFAULT_POW_DIFFICULTY_BITS is 18', DEFAULT_POW_DIFFICULTY_BITS === 18);
assert(
  'countLeadingZeroBits handles a high bit (0x80)',
  countLeadingZeroBits(new Uint8Array([0x80])) === 0
);
assert(
  'countLeadingZeroBits handles 0x01',
  countLeadingZeroBits(new Uint8Array([0x01])) === 7
);
assert(
  'countLeadingZeroBits handles a zero byte (0x00)',
  countLeadingZeroBits(new Uint8Array([0x00])) === 8 &&
    countLeadingZeroBits(new Uint8Array([0x00, 0x80])) === 8
);
assert(
  'countLeadingZeroBits counts an all-zero digest',
  countLeadingZeroBits(new Uint8Array(32)) === 256
);

const POW_NOW = Date.parse('2026-12-20T12:00:00.000Z');
const POW_KEY_A = '1'.repeat(64);
const POW_KEY_B = '2'.repeat(64);
const POW_PAYLOAD_A = 'a'.repeat(64);
const POW_PAYLOAD_B = 'b'.repeat(64);

const challenge0 = createPowChallenge({
  deploymentId: 'ruritania',
  publicKeyHex: POW_KEY_A,
  canonicalPayloadHash: POW_PAYLOAD_A,
  difficultyBits: 0,
  ttlMs: 60_000,
  nowMs: POW_NOW,
  salt: 'fixed-salt'
});
assert(
  'createPowChallenge stamps the documented fields',
  challenge0.version === POW_ALGORITHM &&
    challenge0.deploymentId === 'ruritania' &&
    challenge0.publicKeyHex === POW_KEY_A &&
    challenge0.canonicalPayloadHash === POW_PAYLOAD_A &&
    challenge0.difficultyBits === 0 &&
    challenge0.expiresAt === '2026-12-20T12:01:00.000Z' &&
    challenge0.salt === 'fixed-salt'
);
const solution0 = solvePowChallenge(challenge0);
const verified0 = verifyPowSolution(
  solution0,
  {
    deploymentId: 'ruritania',
    publicKeyHex: POW_KEY_A,
    canonicalPayloadHash: POW_PAYLOAD_A,
    minDifficultyBits: 0
  },
  POW_NOW
);
assert(
  'difficulty 0 solve and verify succeeds',
  verified0.ok &&
    /^[0-9a-f]{64}$/.test(verified0.digestHex) &&
    verified0.zeroBits >= 0 &&
    verified0.digestHex === solution0.digestHex
);
assert(
  'powPreimage is deterministic and binds the nonce',
  powPreimage(challenge0, solution0.nonce) === powPreimage(challenge0, solution0.nonce) &&
    powPreimage(challenge0, solution0.nonce) !== powPreimage(challenge0, 'other-nonce') &&
    powPreimage(challenge0, solution0.nonce).includes(solution0.nonce)
);

const challenge10 = createPowChallenge({
  deploymentId: 'ruritania',
  publicKeyHex: POW_KEY_A,
  canonicalPayloadHash: POW_PAYLOAD_A,
  difficultyBits: 10,
  ttlMs: 60_000,
  nowMs: POW_NOW,
  salt: 'fixed-salt-10'
});
const solution10 = solvePowChallenge(challenge10);
const verified10 = verifyPowSolution(
  solution10,
  {
    deploymentId: 'ruritania',
    publicKeyHex: POW_KEY_A,
    canonicalPayloadHash: POW_PAYLOAD_A,
    minDifficultyBits: 10
  },
  POW_NOW
);
assert(
  'difficulty 10 solve and verify succeeds',
  verified10.ok && verified10.zeroBits >= 10 && verified10.digestHex === solution10.digestHex,
  JSON.stringify(verified10)
);
assert(
  'the solved digest recomputes from the preimage',
  createHash('sha256')
    .update(powPreimage(challenge10, solution10.nonce), 'utf8')
    .digest('hex') === solution10.digestHex
);

const expected10 = {
  deploymentId: 'ruritania',
  publicKeyHex: POW_KEY_A,
  canonicalPayloadHash: POW_PAYLOAD_A,
  minDifficultyBits: 10
};
const failCode = (result: { ok: boolean; code?: string }): string =>
  result.ok ? 'OK' : (result.code ?? 'MISSING_CODE');
assert(
  'a wrong deploymentId fails with POW_DEPLOYMENT_MISMATCH',
  failCode(verifyPowSolution(solution10, { ...expected10, deploymentId: 'other' }, POW_NOW)) ===
    'POW_DEPLOYMENT_MISMATCH'
);
assert(
  'a wrong publicKeyHex fails with POW_KEY_MISMATCH',
  failCode(verifyPowSolution(solution10, { ...expected10, publicKeyHex: POW_KEY_B }, POW_NOW)) ===
    'POW_KEY_MISMATCH'
);
assert(
  'a wrong canonicalPayloadHash fails with POW_PAYLOAD_MISMATCH',
  failCode(
    verifyPowSolution(solution10, { ...expected10, canonicalPayloadHash: POW_PAYLOAD_B }, POW_NOW)
  ) === 'POW_PAYLOAD_MISMATCH'
);
assert(
  'an expired challenge fails with POW_EXPIRED',
  failCode(verifyPowSolution(solution10, expected10, POW_NOW + 120_000)) === 'POW_EXPIRED'
);
const tamperedDigest = `${solution10.digestHex.slice(0, 63)}${solution10.digestHex.endsWith('0') ? '1' : '0'}`;
assert(
  'a tampered digestHex fails with POW_DIGEST_MISMATCH',
  failCode(verifyPowSolution({ ...solution10, digestHex: tamperedDigest }, expected10, POW_NOW)) ===
    'POW_DIGEST_MISMATCH'
);
assert(
  'a challenge below the required difficulty fails with POW_INSUFFICIENT_DIFFICULTY',
  failCode(
    verifyPowSolution(
      solution0,
      { ...expected10, minDifficultyBits: 10 },
      POW_NOW
    )
  ) === 'POW_INSUFFICIENT_DIFFICULTY'
);
let weakNonce = '';
let weakDigest = '';
for (let i = 0; i < 10_000; i++) {
  const candidate = String(i);
  const digest = createHash('sha256')
    .update(powPreimage(challenge10, candidate), 'utf8')
    .digest();
  if (countLeadingZeroBits(digest) < 10) {
    weakNonce = candidate;
    weakDigest = digest.toString('hex');
    break;
  }
}
assert(
  'a digest with too few zero bits fails with POW_INSUFFICIENT_DIFFICULTY',
  weakNonce !== '' &&
    failCode(
      verifyPowSolution(
        { challenge: challenge10, nonce: weakNonce, digestHex: weakDigest },
        expected10,
        POW_NOW
      )
    ) === 'POW_INSUFFICIENT_DIFFICULTY'
);
assert(
  'an invalid challenge fails with POW_INVALID_CHALLENGE',
  failCode(
    verifyPowSolution(
      { challenge: null, nonce: '0', digestHex: '0'.repeat(64) } as unknown as typeof solution10,
      expected10,
      POW_NOW
    )
  ) === 'POW_INVALID_CHALLENGE' &&
    failCode(
      verifyPowSolution(
        { ...solution10, challenge: { ...challenge10, version: 'other' } } as unknown as typeof solution10,
        expected10,
        POW_NOW
      )
    ) === 'POW_INVALID_CHALLENGE'
);
assert(
  'an invalid nonce fails with POW_INVALID_NONCE',
  failCode(verifyPowSolution({ ...solution10, nonce: 'bad nonce!' }, expected10, POW_NOW)) ===
    'POW_INVALID_NONCE'
);
assert(
  'createPowChallenge refuses an invalid difficulty',
  throwsWith(
    () =>
      createPowChallenge({
        deploymentId: 'ruritania',
        publicKeyHex: POW_KEY_A,
        canonicalPayloadHash: POW_PAYLOAD_A,
        difficultyBits: 999
      }),
    'difficultyBits'
  )
);

// ---------------------------------------------------------------------------
// 4. Posting budgets (closure-scoped)
// ---------------------------------------------------------------------------

console.log('\n  -- posting budgets --\n');

const budget = createPostingBudget({ windowMs: 1000, perKeyDailyMax: 2, globalWindowMax: 3 });
const budgetFirst = budget.check('key-a', 0);
assert(
  'the first check is allowed and reports both buckets',
  budgetFirst.allowed &&
    budgetFirst.keyRemaining === 1 &&
    budgetFirst.globalRemaining === 2 &&
    budgetFirst.remaining === 1 &&
    budgetFirst.resetAt === 1000,
  JSON.stringify(budgetFirst)
);
const peeked = budget.peek('key-a', 50);
assert(
  'peek reports remaining budget without consuming it',
  peeked.allowed &&
    peeked.keyRemaining === 1 &&
    peeked.globalRemaining === 2 &&
    peeked.remaining === 1
);
const budgetSecond = budget.check('key-a', 100);
assert(
  'the second key check exhausts its per-key bucket',
  budgetSecond.allowed &&
    budgetSecond.keyRemaining === 0 &&
    budgetSecond.globalRemaining === 1 &&
    budgetSecond.remaining === 0,
  JSON.stringify(budgetSecond)
);
const budgetKeyBlocked = budget.check('key-a', 200);
assert(
  'a per-key limit triggers RATE_LIMITED_KEY',
  !budgetKeyBlocked.allowed &&
    budgetKeyBlocked.code === 'RATE_LIMITED_KEY' &&
    budgetKeyBlocked.keyRemaining === 0 &&
    budgetKeyBlocked.globalRemaining === 1 &&
    budgetKeyBlocked.remaining === 0,
  JSON.stringify(budgetKeyBlocked)
);
const budgetOtherKey = budget.check('key-b', 200);
assert(
  'a rejected per-key check never decrements the global bucket',
  budgetOtherKey.allowed &&
    budgetOtherKey.keyRemaining === 1 &&
    budgetOtherKey.globalRemaining === 0,
  JSON.stringify(budgetOtherKey)
);

const globalBudget = createPostingBudget({
  windowMs: 1000,
  perKeyDailyMax: 2,
  globalWindowMax: 2
});
assert('global budget first key allowed', globalBudget.check('key-a', 0).allowed);
assert('global budget second key allowed', globalBudget.check('key-b', 0).allowed);
const budgetGlobalBlocked = globalBudget.check('key-c', 0);
assert(
  'the global limit across keys triggers RATE_LIMITED_GLOBAL',
  !budgetGlobalBlocked.allowed &&
    budgetGlobalBlocked.code === 'RATE_LIMITED_GLOBAL' &&
    budgetGlobalBlocked.globalRemaining === 0 &&
    budgetGlobalBlocked.remaining === 0,
  JSON.stringify(budgetGlobalBlocked)
);
assert(
  'a rejected global check never decrements the per-key bucket of another key',
  budgetGlobalBlocked.keyRemaining === 2 &&
    globalBudget.peek('key-c', 0).keyRemaining === 2
);

const expiryBudget = createPostingBudget({
  windowMs: 1000,
  perKeyDailyMax: 1,
  globalWindowMax: 1
});
assert('expiry budget first check allowed', expiryBudget.check('key-a', 0).allowed);
const expiryBlocked = expiryBudget.check('key-a', 500);
assert(
  'expiry budget blocks inside the window',
  !expiryBlocked.allowed && expiryBlocked.code === 'RATE_LIMITED_KEY'
);
const expiryAfter = expiryBudget.check('key-a', 1001);
assert(
  'window expiry restores the per-key and global budget',
  expiryAfter.allowed &&
    expiryAfter.keyRemaining === 0 &&
    expiryAfter.globalRemaining === 0 &&
    expiryAfter.resetAt === 2001,
  JSON.stringify(expiryAfter)
);

const separateBudget = createPostingBudget({
  windowMs: 1000,
  perKeyDailyMax: 1,
  globalWindowMax: 1
});
assert(
  'two posting budgets do not share buckets',
  separateBudget.check('key-a', 0).allowed &&
    separateBudget.peek('key-a', 0).keyRemaining === 0
);
assert(
  'createPostingBudget refuses invalid limits',
  throwsWith(
    () => createPostingBudget({ windowMs: 0, perKeyDailyMax: 1, globalWindowMax: 1 }),
    'windowMs'
  ) &&
    throwsWith(
      () => createPostingBudget({ windowMs: 1000, perKeyDailyMax: 0, globalWindowMax: 1 }),
      'perKeyDailyMax'
    ) &&
    throwsWith(
      () => createPostingBudget({ windowMs: 1000, perKeyDailyMax: 1, globalWindowMax: 0 }),
      'globalWindowMax'
    )
);

const budgetHandlerOne = createAgoraIntakeHandler(
  intakeConfig({ postingBudget: { windowMs: 60_000, perKeyDailyMax: 1, globalWindowMax: 2 } })
);
const budgetHandlerTwo = createAgoraIntakeHandler(
  intakeConfig({ postingBudget: { windowMs: 60_000, perKeyDailyMax: 1, globalWindowMax: 2 } })
);
const budgetSignedOne = signWith(
  payloadSeed({ id: 'prop-budget-1', reason: 'Budget handler submission body one' })
);
const budgetSignedTwo = signWith(
  payloadSeed({ id: 'prop-budget-2', reason: 'Budget handler submission body two' })
);
const budgetFirstReceipt = budgetHandlerOne.submit(JSON.stringify(budgetSignedOne), TEST_NOW);
assert(
  'handler posting budget reports remaining buckets',
  budgetFirstReceipt.ok &&
    budgetFirstReceipt.budgetRemaining.key === 0 &&
    budgetFirstReceipt.budgetRemaining.global === 1 &&
    budgetFirstReceipt.budgetRemaining.remaining === 0,
  JSON.stringify(budgetFirstReceipt)
);
const budgetKeyRejected = budgetHandlerOne.submit(JSON.stringify(budgetSignedTwo), TEST_NOW);
assert(
  'handler per-key posting budget triggers RATE_LIMITED_KEY',
  !budgetKeyRejected.ok &&
    budgetKeyRejected.code === 'RATE_LIMITED_KEY' &&
    (budgetKeyRejected.retryAfterMs ?? 0) > 0,
  JSON.stringify(budgetKeyRejected)
);
const budgetSecondHandler = budgetHandlerTwo.submit(JSON.stringify(budgetSignedTwo), TEST_NOW);
assert(
  'two intake handlers do not share posting budgets',
  budgetSecondHandler.ok &&
    budgetSecondHandler.budgetRemaining.key === 0 &&
    budgetSecondHandler.budgetRemaining.global === 1,
  JSON.stringify(budgetSecondHandler)
);

const globalIntakeHandler = createAgoraIntakeHandler(
  intakeConfig({ postingBudget: { windowMs: 60_000, perKeyDailyMax: 2, globalWindowMax: 2 } })
);
const thirdAgentKey = generateAgentKeyPair();
const globalFirst = globalIntakeHandler.submit(
  JSON.stringify(
    signWith(payloadSeed({ id: 'prop-global-1', reason: 'Global budget body one' }))
  ),
  TEST_NOW
);
const globalSecond = globalIntakeHandler.submit(
  JSON.stringify(
    signWith(payloadSeed({ id: 'prop-global-2', reason: 'Global budget body two' }), {
      key: otherAgentKey
    })
  ),
  TEST_NOW
);
const globalThirdSigned = signWith(
  payloadSeed({ id: 'prop-global-3', reason: 'Global budget body three' }),
  { key: thirdAgentKey }
);
const globalThird = globalIntakeHandler.submit(JSON.stringify(globalThirdSigned), TEST_NOW);
assert(
  'handler global posting budget across keys triggers RATE_LIMITED_GLOBAL',
  globalFirst.ok && globalSecond.ok && !globalThird.ok && globalThird.code === 'RATE_LIMITED_GLOBAL',
  JSON.stringify(globalThird)
);

const expiryHandler = createAgoraIntakeHandler(
  intakeConfig({ postingBudget: { windowMs: 1000, perKeyDailyMax: 1, globalWindowMax: 1 } })
);
const handlerExpiryFirst = expiryHandler.submit(
  JSON.stringify(
    signWith(payloadSeed({ id: 'prop-expiry-1', reason: 'Expiry handler body one' }))
  ),
  TEST_NOW
);
const handlerExpiryBlocked = expiryHandler.submit(
  JSON.stringify(
    signWith(payloadSeed({ id: 'prop-expiry-2', reason: 'Expiry handler body two' }))
  ),
  TEST_NOW + 500
);
const handlerExpiryRestored = expiryHandler.submit(
  JSON.stringify(
    signWith(payloadSeed({ id: 'prop-expiry-3', reason: 'Expiry handler body three' }))
  ),
  TEST_NOW + 1001
);
assert(
  'handler posting budget blocks inside the window and expires cleanly',
  handlerExpiryFirst.ok &&
    !handlerExpiryBlocked.ok &&
    handlerExpiryBlocked.code === 'RATE_LIMITED_KEY' &&
    handlerExpiryRestored.ok,
  JSON.stringify(handlerExpiryRestored)
);

// ---------------------------------------------------------------------------
// 5. Hold windows
// ---------------------------------------------------------------------------

console.log('\n  -- hold windows --\n');

assert(
  'default hold windows are 24h, 6h, 0, 0',
  DEFAULT_HOLD_WINDOW_MS[0] === 86_400_000 &&
    DEFAULT_HOLD_WINDOW_MS[1] === 21_600_000 &&
    DEFAULT_HOLD_WINDOW_MS[2] === 0 &&
    DEFAULT_HOLD_WINDOW_MS[3] === 0
);
assert(
  'getHoldWindowMs reads the default per level',
  getHoldWindowMs(0) === 86_400_000 &&
    getHoldWindowMs(1) === 21_600_000 &&
    getHoldWindowMs(2) === 0 &&
    getHoldWindowMs(3) === 0
);
assert(
  'getHoldWindowMs honours a per-level policy override',
  getHoldWindowMs(0, { 0: 5000 }) === 5000 &&
    getHoldWindowMs(1, { 0: 5000 }) === 21_600_000 &&
    throwsWith(() => getHoldWindowMs(0, { 0: -1 }), 'hold window')
);
assert(
  'computeHoldUntil adds the level hold window',
  computeHoldUntil(1000, 0) === 1000 + 86_400_000 &&
    computeHoldUntil(1000, 1) === 1000 + 21_600_000 &&
    computeHoldUntil(1000, 2) === 1000 &&
    computeHoldUntil(1000, 0, { 0: 5000 }) === 6000
);
assert(
  'isHoldExpired is true only at or after holdUntil',
  !isHoldExpired(1000, 999) && isHoldExpired(1000, 1000) && isHoldExpired(1000, 1001)
);
const activeGate = checkHoldWindow(1000, 0, 1000 + 1000);
assert(
  'checkHoldWindow blocks while the hold is active',
  !activeGate.allowed &&
    activeGate.holdUntil === 1000 + 86_400_000 &&
    activeGate.remainingMs === 86_400_000 - 1000 &&
    activeGate.code === 'HOLD_WINDOW_ACTIVE',
  JSON.stringify(activeGate)
);
const expiredGate = checkHoldWindow(1000, 0, 1000 + 86_400_000);
assert(
  'checkHoldWindow allows once the hold expires',
  expiredGate.allowed && expiredGate.remainingMs === 0 && expiredGate.holdUntil === 1000 + 86_400_000
);
assert(
  'assertCanAdvanceFromHold blocks submitted before hold expiry',
  throwsWith(
    () =>
      assertCanAdvanceFromHold(
        { status: 'submitted', createdAt: new Date(1000).toISOString() },
        0,
        2000
      ),
    'HOLD_WINDOW_ACTIVE'
  )
);
assert(
  'assertCanAdvanceFromHold allows submitted after hold expiry',
  !throwsWith(
    () =>
      assertCanAdvanceFromHold(
        { status: 'submitted', createdAt: new Date(1000).toISOString() },
        0,
        1000 + 86_400_000
      ),
    'HOLD_WINDOW_ACTIVE'
  )
);
assert(
  'assertCanAdvanceFromHold ignores non-submitted statuses',
  !throwsWith(
    () =>
      assertCanAdvanceFromHold(
        { status: 'open', createdAt: new Date(1000).toISOString() },
        0,
        1001
      ),
    'HOLD_WINDOW_ACTIVE'
  )
);

const heldHandler = createAgoraIntakeHandler(intakeConfig({ holdWindowMs: 3_600_000 }));
const heldReceipt = heldHandler.submit(
  JSON.stringify(signWith(payloadSeed({ id: 'prop-hold-1' }))),
  TEST_NOW
);
assert(
  'intake receipt returns status held when holdWindowMs > 0',
  heldReceipt.ok &&
    heldReceipt.status === 'held' &&
    heldReceipt.holdUntilMs === TEST_NOW + 3_600_000 &&
    heldReceipt.holdUntil === new Date(heldReceipt.holdUntilMs).toISOString(),
  JSON.stringify(heldReceipt)
);
const zeroHoldHandler = createAgoraIntakeHandler(intakeConfig({ holdWindowMs: 0 }));
const zeroHoldReceipt = zeroHoldHandler.submit(
  JSON.stringify(signWith(payloadSeed({ id: 'prop-hold-2' }))),
  TEST_NOW
);
assert(
  'intake receipt returns status submitted when holdWindowMs is 0',
  zeroHoldReceipt.ok &&
    zeroHoldReceipt.status === 'submitted' &&
    zeroHoldReceipt.holdUntilMs === TEST_NOW &&
    zeroHoldReceipt.holdUntil === TEST_ISO,
  JSON.stringify(zeroHoldReceipt)
);

// ---------------------------------------------------------------------------
// 6. Mode, trust, timestamp, deployment and abuse gates
// ---------------------------------------------------------------------------

console.log('\n  -- mode, trust and gate checks --\n');

function freshSigned(
  proposalOverrides: Partial<AgentProposalPayloadSeed['proposal']> = {},
  payloadOverrides: Partial<Omit<AgentProposalPayloadSeed, 'proposal'>> = {},
  signOpts: Parameters<typeof signWith>[1] = {}
): SignedAgentSubmission {
  return signWith(payloadSeed(proposalOverrides, payloadOverrides), signOpts);
}

function submitFresh(
  signed: SignedAgentSubmission,
  config: AgoraIntakeConfig = intakeConfig()
): AgoraSubmissionResult {
  return handleAgoraSubmission(JSON.stringify(signed), config, undefined, TEST_NOW);
}

for (const mode of ['read-only', 'off'] as const) {
  const result = submitFresh(freshSigned(), intakeConfig({ mode }));
  assert(
    `mode "${mode}" rejects submissions with MODE_DISALLOWED`,
    outcome(result) === 'MODE_DISALLOWED',
    JSON.stringify(result)
  );
}
for (const intent of ['regrade', 'add-record', 'resolve-dispute'] as const) {
  const result = submitFresh(freshSigned({ intent }));
  assert(
    `trust level 0 cannot submit ${intent}`,
    outcome(result) === 'INSUFFICIENT_TRUST',
    JSON.stringify(result)
  );
}
const levelTwoConfig = intakeConfig({
  resolveTrustLevel: (publicKeyHex) =>
    publicKeyHex === agentKey.publicKeyHex ? 2 : 0
});
const levelTwoReceipt = submitFresh(freshSigned({ intent: 'add-record' }), levelTwoConfig);
assert(
  'server-side resolveTrustLevel grants level 2 access',
  levelTwoReceipt.ok && levelTwoReceipt.trustLevel === 2,
  JSON.stringify(levelTwoReceipt)
);
const levelOneReceipt = submitFresh(
  freshSigned({ intent: 'add-record' }),
  intakeConfig({ resolveTrustLevel: () => 1 })
);
assert(
  'trust level 1 still cannot submit add-record',
  outcome(levelOneReceipt) === 'INSUFFICIENT_TRUST',
  JSON.stringify(levelOneReceipt)
);
const allowedIntentsConfig = intakeConfig({ allowedIntents: ['erratum'] });
assert(
  'allowedIntents blocks an unlisted intent with INTENT_DISALLOWED',
  outcome(submitFresh(freshSigned({ intent: 'dispute' }), allowedIntentsConfig)) ===
    'INTENT_DISALLOWED'
);
assert(
  'allowedIntents accepts a listed intent',
  submitFresh(freshSigned({ intent: 'erratum' }), allowedIntentsConfig).ok
);

const expiredTimestamp = new Date(TEST_NOW - 2 * 24 * 60 * 60 * 1000).toISOString();
const expiredSigned = signWith(payloadSeed({}, { timestamp: expiredTimestamp }));
assert(
  'an expired timestamp fails with TIMESTAMP_EXPIRED',
  outcome(submitFresh(expiredSigned)) === 'TIMESTAMP_EXPIRED'
);
const futureTimestamp = new Date(TEST_NOW + 10 * 60 * 1000).toISOString();
const futureSigned = signWith(payloadSeed({}, { timestamp: futureTimestamp }));
assert(
  'a far-future timestamp fails with TIMESTAMP_FUTURE',
  outcome(submitFresh(futureSigned)) === 'TIMESTAMP_FUTURE'
);
const wrongDeploymentSigned = signWith(payloadSeed({}, { deploymentId: 'other-deployment' }));
assert(
  'a deployment mismatch fails with DEPLOYMENT_MISMATCH',
  outcome(submitFresh(wrongDeploymentSigned)) === 'DEPLOYMENT_MISMATCH'
);
const honeypotSigned = signWith(payloadSeed({}, { honeypot: 'http://spam.example' }));
assert(
  'a filled honeypot fails with ABUSE_DETECTED',
  outcome(submitFresh(honeypotSigned)) === 'ABUSE_DETECTED'
);
const duplicateHandler = createAgoraIntakeHandler(intakeConfig());
const duplicatePayload = payloadSeed({ reason: 'A repeated sentence submitted twice in a row' });
const duplicateFirst = duplicateHandler.submit(JSON.stringify(signWith(duplicatePayload)), TEST_NOW);
const duplicateSecond = duplicateHandler.submit(
  JSON.stringify(signWith(payloadSeed({ reason: 'A repeated sentence submitted twice in a row' }))),
  TEST_NOW
);
assert(
  'a duplicate body fails with ABUSE_DETECTED',
  duplicateFirst.ok && outcome(duplicateSecond) === 'ABUSE_DETECTED',
  JSON.stringify(duplicateSecond)
);

// ---------------------------------------------------------------------------
// 7. Evidence-first intake and unbacked agent comments
// ---------------------------------------------------------------------------

console.log('\n  -- evidence-first agent intake --\n');

const evidenceIntents = ['erratum', 'supersede', 'dispute', 'add-source'] as const;
for (const intent of evidenceIntents) {
  const sourceless = signWith(payloadSeed({ intent, sources: [] }));
  assert(
    `agent ${intent} without sources or evidence fails AGENT_SOURCE_REQUIRED`,
    outcome(submitFresh(sourceless)) === 'AGENT_SOURCE_REQUIRED'
  );
  const cited = signWith(payloadSeed({ intent, sources: ['https://example.org/doc'] }));
  assert(`agent ${intent} with a source passes`, submitFresh(cited).ok);
  const quoted = signWith(
    payloadSeed({
      intent,
      sources: [],
      evidencePassage: 'A quoted passage from the primary filing.'
    })
  );
  assert(`agent ${intent} with an evidencePassage passes`, submitFresh(quoted).ok);
}
const commentPayload = payloadSeed({ sources: [] }, { kind: 'comment' });
const commentDefault = submitFresh(signWith(commentPayload));
assert(
  'unbacked agent comments are disabled by default',
  outcome(commentDefault) === 'AGENT_COMMENTS_DISABLED',
  JSON.stringify(commentDefault)
);
const commentAllowed = submitFresh(
  signWith(payloadSeed({ sources: [] }, { kind: 'comment' })),
  intakeConfig({ allowUnbackedAgentComments: true })
);
assert(
  'allowUnbackedAgentComments permits unbacked agent comments',
  commentAllowed.ok,
  JSON.stringify(commentAllowed)
);
const humanNoEvidence = signWith(
  payloadSeed({ actor: 'human', agent_client: undefined, sources: [] })
);
const humanResult = submitFresh(humanNoEvidence);
assert(
  'a human actor does not trigger AGENT_SOURCE_REQUIRED',
  humanResult.ok && humanResult.actor === 'human',
  JSON.stringify(humanResult)
);

// ---------------------------------------------------------------------------
// 8. Prompt-injection, XSS and payload bounds
// ---------------------------------------------------------------------------

console.log('\n  -- prompt-injection, XSS and payload bounds --\n');

assert(
  'AGORA_LIMITS is frozen and bounded',
  Object.isFrozen(AGORA_LIMITS) &&
    AGORA_LIMITS.maxPayloadBytes > 0 &&
    AGORA_LIMITS.maxReasonLength > 0
);

function tamperSubmission(
  mutator: (copy: SignedAgentSubmission) => void
): AgoraSubmissionResult {
  const copy = structuredClone(validSigned);
  mutator(copy);
  return handleAgoraSubmission(JSON.stringify(copy), intakeConfig(), undefined, TEST_NOW);
}

assert(
  'AgentProposalPayloadSchema accepts signed payloads and rejects extra fields',
  AgentProposalPayloadSchema.safeParse(validSigned.payload).success &&
    !AgentProposalPayloadSchema.safeParse({ ...validSigned.payload, extra: true }).success
);
const extraField = tamperSubmission((copy) => {
  (copy as unknown as Record<string, unknown>)['extra'] = true;
});
assert(
  'an undeclared extra field fails with INVALID_SCHEMA',
  outcome(extraField) === 'INVALID_SCHEMA',
  JSON.stringify(extraField)
);
const oversizedReason = tamperSubmission((copy) => {
  copy.payload.proposal.reason = 'A'.repeat(AGORA_LIMITS.maxReasonLength + 100);
});
assert(
  'an oversized reason fails with INVALID_SCHEMA',
  outcome(oversizedReason) === 'INVALID_SCHEMA',
  JSON.stringify(oversizedReason)
);
const oversizedBody = handleAgoraSubmission(
  JSON.stringify({ junk: 'a'.repeat(AGORA_LIMITS.maxPayloadBytes + 1000) }),
  intakeConfig(),
  undefined,
  TEST_NOW
);
assert(
  'an oversized JSON body fails with PAYLOAD_TOO_LARGE',
  outcome(oversizedBody) === 'PAYLOAD_TOO_LARGE',
  JSON.stringify(oversizedBody)
);
const scriptReason = tamperSubmission((copy) => {
  copy.payload.proposal.reason = '<script>alert(1)</script> a crafted reason';
});
assert(
  'script markup in reason fails with UNSAFE_CONTENT',
  outcome(scriptReason) === 'UNSAFE_CONTENT'
);
const scriptEvidence = tamperSubmission((copy) => {
  copy.payload.proposal.evidencePassage = '<script>alert(1)</script>';
});
assert(
  'script markup in evidencePassage fails with UNSAFE_CONTENT',
  outcome(scriptEvidence) === 'UNSAFE_CONTENT'
);
const scriptChange = tamperSubmission((copy) => {
  copy.payload.proposal.changes = [
    { field: 'title', old: 'Old title', new: '<script>alert(1)</script>' }
  ];
});
assert(
  'script markup in changes fails with UNSAFE_CONTENT',
  outcome(scriptChange) === 'UNSAFE_CONTENT'
);
const javascriptSource = tamperSubmission((copy) => {
  copy.payload.proposal.sources = ['javascript:alert(1)'];
});
assert(
  'a javascript: source URL fails with UNSAFE_CONTENT',
  outcome(javascriptSource) === 'UNSAFE_CONTENT'
);
const nullTarget = tamperSubmission((copy) => {
  copy.payload.proposal.target = { kind: 'claim', id: 'rec-\u0000-a' };
});
const nullSource = tamperSubmission((copy) => {
  copy.payload.proposal.sources = ['https://example.org/\u0000'];
});
const nullReason = tamperSubmission((copy) => {
  copy.payload.proposal.reason = 'A reason carrying a \u0000 control character';
});
assert(
  'control characters in target fail with UNSAFE_CONTENT',
  outcome(nullTarget) === 'UNSAFE_CONTENT'
);
assert(
  'control characters in a source fail with UNSAFE_CONTENT',
  outcome(nullSource) === 'UNSAFE_CONTENT'
);
assert(
  'control characters in reason fail with UNSAFE_CONTENT',
  outcome(nullReason) === 'UNSAFE_CONTENT'
);
const prototypeField = tamperSubmission((copy) => {
  copy.payload.proposal.changes = [{ field: '__proto__.polluted', old: 'a', new: 'b' }];
});
assert(
  'prototype pollution field __proto__.polluted fails with UNSAFE_CONTENT',
  outcome(prototypeField) === 'UNSAFE_CONTENT'
);
const forgedVerification = tamperSubmission((copy) => {
  copy.payload.proposal.changes = [
    { field: 'verification', old: 'unflagged', new: 'verified' }
  ];
});
assert(
  'attempting to set verification to verified fails with UNSAFE_CONTENT',
  outcome(forgedVerification) === 'UNSAFE_CONTENT'
);

// ---------------------------------------------------------------------------
// 9. Intake ledger hash chain
// ---------------------------------------------------------------------------

console.log('\n  -- intake ledger --\n');

const ledgerHandler = createAgoraIntakeHandler(intakeConfig());
const ledgerFirstSigned = signWith(
  payloadSeed({ id: 'prop-ledger-1', reason: 'First ledger submission with its own body' })
);
const ledgerSecondSigned = signWith(
  payloadSeed({ id: 'prop-ledger-2', reason: 'Second ledger submission with another body' })
);
const ledgerFirst = ledgerHandler.submit(JSON.stringify(ledgerFirstSigned), TEST_NOW);
const ledgerSecond = ledgerHandler.submit(JSON.stringify(ledgerSecondSigned), TEST_NOW);
const ledger = ledgerHandler.getLedger();
assert('multiple accepted proposals are recorded', ledgerFirst.ok && ledgerSecond.ok);
assert(
  'the intake ledger chain verifies',
  ledger.length === 2 &&
    ledger[0]!.seq === 1 &&
    ledger[1]!.seq === 2 &&
    ledger[0]!.prev_hash === 'genesis' &&
    ledger[1]!.prev_hash === ledger[0]!.hash &&
    ledgerHandler.verifyLedger().ok &&
    verifyIntakeLedger(ledger).ok,
  JSON.stringify(ledgerHandler.verifyLedger())
);
assert(
  'receipt chainHash matches the ledger hash',
  ledgerFirst.ok &&
    ledgerSecond.ok &&
    ledgerFirst.chainHash === ledger[0]!.hash &&
    ledgerSecond.chainHash === ledger[1]!.hash
);
const tamperedLedger = JSON.parse(JSON.stringify(ledger)) as Array<Record<string, unknown>>;
tamperedLedger[1]!['proposal_id'] = 'prop-tampered';
const tamperedLedgerResult = verifyIntakeLedger(
  tamperedLedger as unknown as typeof ledger
);
assert(
  'tampering the ledger breaks verification',
  !tamperedLedgerResult.ok && tamperedLedgerResult.errors.length > 0,
  tamperedLedgerResult.errors.join('; ')
);
const brokenPrevLedger = JSON.parse(JSON.stringify(ledger)) as Array<Record<string, unknown>>;
brokenPrevLedger[1]!['prev_hash'] = '0'.repeat(64);
assert(
  'breaking prev_hash breaks ledger verification',
  !verifyIntakeLedger(brokenPrevLedger as unknown as typeof ledger).ok
);

const statelessSigned = signWith(payloadSeed({ id: 'prop-stateless-1' }));
const statelessResult = handleAgoraSubmission(
  JSON.stringify(statelessSigned),
  intakeConfig(),
  undefined,
  TEST_NOW
);
assert('handleAgoraSubmission works statelessly', statelessResult.ok, JSON.stringify(statelessResult));
const explicitState = createAgoraIntakeState(intakeConfig());
const explicitSigned = signWith(payloadSeed({ id: 'prop-state-1' }));
const explicitResult = handleAgoraSubmission(
  JSON.stringify(explicitSigned),
  intakeConfig(),
  explicitState,
  TEST_NOW
);
assert(
  'handleAgoraSubmission works with explicit createAgoraIntakeState',
  explicitResult.ok &&
    explicitState.ledger.length === 1 &&
    verifyIntakeLedger(explicitState.ledger).ok,
  JSON.stringify(explicitResult)
);

const replayHandler = createAgoraIntakeHandler(intakeConfig());
const replaySigned = signWith(
  payloadSeed({ id: 'prop-replay-1', reason: 'Replay detection body one' })
);
const replayFirst = replayHandler.submit(JSON.stringify(replaySigned), TEST_NOW);
const replayNonce = replayHandler.submit(JSON.stringify(replaySigned), TEST_NOW);
assert(
  'replaying a nonce fails with REPLAY_NONCE',
  replayFirst.ok && !replayNonce.ok && replayNonce.code === 'REPLAY_NONCE',
  JSON.stringify(replayNonce)
);
const replayPowSigned = signWith(
  payloadSeed({ id: 'prop-replay-2', reason: 'Replay detection body two' }),
  { pow: replaySigned.pow }
);
const replayPow = replayHandler.submit(JSON.stringify(replayPowSigned), TEST_NOW);
assert(
  'replaying a proof-of-work digest fails with REPLAY_POW',
  !replayPow.ok && replayPow.code === 'REPLAY_POW',
  JSON.stringify(replayPow)
);

const handlerManifest = ledgerHandler.getManifest();
assert(
  'handler getManifest returns a valid discovery manifest',
  AgoraDiscoveryManifestSchema.safeParse(handlerManifest).success &&
    handlerManifest.endpoint === 'https://agora.example/submit' &&
    handlerManifest.deploymentId === 'ruritania'
);
const handlerChallenge = ledgerHandler.createChallenge({
  deploymentId: 'ruritania',
  publicKeyHex: agentKey.publicKeyHex,
  canonicalPayloadHash: payloadHash,
  nowMs: TEST_NOW
});
assert(
  'handler createChallenge honours the configured deployment and difficulty',
  handlerChallenge.version === POW_ALGORITHM &&
    handlerChallenge.deploymentId === 'ruritania' &&
    handlerChallenge.difficultyBits === 4
);

// ---------------------------------------------------------------------------
// 10. Discovery manifest and llms.txt opt-in vs default off
// ---------------------------------------------------------------------------

console.log('\n  -- discovery manifest and site opt-in --\n');

const agoraSiteInput = {
  enabled: true,
  endpoint: 'https://agora.example/submit',
  mode: 'open' as const,
  holdWindowMs: 3_600_000,
  pow: { difficultyBits: 12 },
  postingBudget: { windowMs: 86_400_000, perKeyDailyMax: 5, globalWindowMax: 50 }
};
const parsedDisabledAgora = AgoraSiteConfigSchema.parse({
  enabled: false,
  endpoint: 'https://agora.example/submit',
  mode: 'open'
});
assert(
  'AgoraSiteConfigSchema defaults allowUnbackedAgentComments to false',
  parsedDisabledAgora.allowUnbackedAgentComments === false &&
    parsedDisabledAgora.enabled === false
);
const parsedEnabledAgora = AgoraSiteConfigSchema.parse(agoraSiteInput);
const directManifest = buildAgoraDiscoveryManifest(agoraSiteInput, {
  deploymentId: 'ruritania',
  datasetHash: 'a'.repeat(64)
});
assert(
  'buildAgoraDiscoveryManifest emits schema deepepisteme.agora/1.0',
  AGORA_MANIFEST_SCHEMA_VERSION === 'deepepisteme.agora/1.0' &&
    directManifest.schema === 'deepepisteme.agora/1.0' &&
    AgoraDiscoveryManifestSchema.safeParse(directManifest).success &&
    directManifest.deploymentId === 'ruritania' &&
    directManifest.endpoint === 'https://agora.example/submit' &&
    directManifest.evidencePolicy.allowUnbackedAgentComments === false &&
    directManifest.holdWindowMs['0'] === 3_600_000 &&
    directManifest.pow.difficultyBits === 12 &&
    directManifest.postingBudget.windowMs === 86_400_000 &&
    directManifest.postingBudget.perKeyDailyMax === 5 &&
    directManifest.postingBudget.globalWindowMax === 50
);
const llmsSection = renderAgoraLlmsSection(directManifest);
assert(
  'renderAgoraLlmsSection emits manifest path, endpoint and record twins',
  llmsSection.includes('## Agora Contributions') &&
    llmsSection.includes(AGORA_WELL_KNOWN_PATH) &&
    llmsSection.includes('https://agora.example/submit') &&
    llmsSection.includes('/e/<slug>.json')
);

const siteWork = mkdtempSync(join(tmpdir(), 'deepepisteme-agora-site-'));
try {
  const defaultOut = join(siteWork, 'default');
  const defaultBuild = await buildSite(join(ROOT, 'examples', 'ruritania'), {
    outDir: defaultOut
  });
  assert('the default site build succeeds', defaultBuild.ok === true, JSON.stringify(defaultBuild.findings));
  const defaultLlms = readFileSync(join(defaultOut, 'llms.txt'), 'utf8');
  const defaultDataset = JSON.parse(
    readFileSync(join(defaultOut, 'dataset.json'), 'utf8')
  ) as { meta: { datasetHash: string } };
  assert(
    'the default build emits no .well-known directory',
    !existsSync(join(defaultOut, '.well-known'))
  );
  assert(
    'the default llms.txt has no Agora Contributions section',
    !defaultLlms.includes('## Agora Contributions')
  );

  const disabledOut = join(siteWork, 'disabled');
  const disabledBuild = await buildSite(join(ROOT, 'examples', 'ruritania'), {
    outDir: disabledOut,
    config: { agora: parsedDisabledAgora }
  });
  assert('the explicitly disabled Agora build succeeds', disabledBuild.ok === true);
  assert(
    'the explicitly disabled Agora build emits no .well-known directory',
    !existsSync(join(disabledOut, '.well-known'))
  );
  const disabledLlms = readFileSync(join(disabledOut, 'llms.txt'), 'utf8');
  const disabledDataset = JSON.parse(
    readFileSync(join(disabledOut, 'dataset.json'), 'utf8')
  ) as { meta: { datasetHash: string } };
  assert(
    'the explicitly disabled llms.txt is byte-identical to the default build',
    disabledLlms === defaultLlms
  );
  assert(
    'the explicitly disabled datasetHash matches the default build',
    disabledDataset.meta.datasetHash === defaultDataset.meta.datasetHash &&
      disabledBuild.datasetHash === defaultBuild.datasetHash
  );

  const enabledOut = join(siteWork, 'enabled');
  const enabledBuild = await buildSite(join(ROOT, 'examples', 'ruritania'), {
    outDir: enabledOut,
    config: { agora: parsedEnabledAgora }
  });
  assert('the enabled Agora build succeeds', enabledBuild.ok === true);
  const manifestPath = join(enabledOut, '.well-known', 'deepepisteme-agora.json');
  assert(
    'the enabled Agora build emits .well-known/deepepisteme-agora.json',
    existsSync(manifestPath)
  );
  if (existsSync(manifestPath)) {
    const emitted = JSON.parse(readFileSync(manifestPath, 'utf8')) as unknown;
    const parsedManifest = AgoraDiscoveryManifestSchema.safeParse(emitted);
    assert('the emitted manifest validates against AgoraDiscoveryManifestSchema', parsedManifest.success);
    if (parsedManifest.success) {
      const manifest = parsedManifest.data;
      assert(
        'the emitted manifest carries schema deepepisteme.agora/1.0',
        manifest.schema === 'deepepisteme.agora/1.0'
      );
      assert(
        'the emitted manifest disables unbacked agent comments by default',
        manifest.evidencePolicy.allowUnbackedAgentComments === false
      );
      assert(
        'the emitted manifest records the configured endpoint and limits',
        manifest.endpoint === 'https://agora.example/submit' &&
          manifest.holdWindowMs['0'] === 3_600_000 &&
          manifest.pow.difficultyBits === 12 &&
          manifest.postingBudget.windowMs === 86_400_000 &&
          manifest.postingBudget.perKeyDailyMax === 5 &&
          manifest.postingBudget.globalWindowMax === 50 &&
          manifest.datasetHash === defaultDataset.meta.datasetHash
      );
    }
  }
  const enabledLlms = readFileSync(join(enabledOut, 'llms.txt'), 'utf8');
  const enabledDataset = JSON.parse(
    readFileSync(join(enabledOut, 'dataset.json'), 'utf8')
  ) as { meta: { datasetHash: string } };
  assert(
    'the enabled llms.txt contains the Agora Contributions section',
    enabledLlms.includes('## Agora Contributions')
  );
  assert(
    'the enabled llms.txt names the manifest path, endpoint and /e/<slug>.json',
    enabledLlms.includes(AGORA_WELL_KNOWN_PATH) &&
      enabledLlms.includes('https://agora.example/submit') &&
      enabledLlms.includes('/e/<slug>.json')
  );
  assert(
    'the enabled datasetHash is identical to the disabled build',
    enabledDataset.meta.datasetHash === defaultDataset.meta.datasetHash &&
      enabledBuild.datasetHash === defaultBuild.datasetHash
  );
} finally {
  rmSync(siteWork, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
// 11. Injectable fetch helpers, loopback server and CLI
// ---------------------------------------------------------------------------

console.log('\n  -- fetch helpers and CLI --\n');

const discoveryCalls: string[] = [];
const discoveryFetch = (async (input: unknown) => {
  discoveryCalls.push(String(input));
  return new Response(JSON.stringify(directManifest), {
    status: 200,
    headers: { 'content-type': 'application/json' }
  });
}) as unknown as typeof fetch;
const discoveredManifest = await discoverAgoraManifest('https://agora.example', {
  fetchImpl: discoveryFetch
});
assert(
  'discoverAgoraManifest uses the injectable fetchImpl on the well-known path',
  discoveryCalls.length === 1 &&
    discoveryCalls[0] === `https://agora.example${AGORA_WELL_KNOWN_PATH}` &&
    discoveredManifest.schema === AGORA_MANIFEST_SCHEMA_VERSION &&
    AgoraDiscoveryManifestSchema.safeParse(discoveredManifest).success,
  discoveryCalls.join(',')
);
await discoverAgoraManifest(`https://agora.example${AGORA_WELL_KNOWN_PATH}`, {
  fetchImpl: discoveryFetch
});
assert(
  'discoverAgoraManifest does not duplicate an explicit well-known path',
  discoveryCalls.length === 2 &&
    discoveryCalls[1] === `https://agora.example${AGORA_WELL_KNOWN_PATH}`
);

const submitCalls: Array<{ url: string; method?: string; body?: string; contentType?: string }> =
  [];
const submitFetch = (async (input: unknown, init?: unknown) => {
  const record = (init ?? {}) as Record<string, unknown>;
  const headers = (record['headers'] ?? {}) as Record<string, string>;
  submitCalls.push({
    url: String(input),
    ...(typeof record['method'] === 'string' ? { method: record['method'] } : {}),
    ...(typeof record['body'] === 'string' ? { body: record['body'] } : {}),
    contentType: headers['content-type'] ?? headers['Content-Type']
  });
  return new Response(
    JSON.stringify({
      ok: true,
      proposalId: 'prop-fetch',
      chainHash: 'c'.repeat(64),
      status: 'submitted',
      holdUntil: TEST_ISO,
      holdUntilMs: TEST_NOW,
      budgetRemaining: { key: 1, global: 1, remaining: 1 },
      actor: 'agent',
      trustLevel: 0,
      canonicalPayloadHash: payloadHash
    }),
    { status: 200, headers: { 'content-type': 'application/json' } }
  );
}) as unknown as typeof fetch;
const fetchedReceipt = await submitAgoraProposalToEndpoint(
  'https://agora.example/submit',
  validSigned,
  { fetchImpl: submitFetch }
);
assert(
  'submitAgoraProposalToEndpoint uses the injectable fetchImpl',
  submitCalls.length === 1 &&
    submitCalls[0]!.url === 'https://agora.example/submit' &&
    submitCalls[0]!.method === 'POST' &&
    submitCalls[0]!.contentType === 'application/json' &&
    submitCalls[0]!.body !== undefined &&
    JSON.stringify(JSON.parse(submitCalls[0]!.body!)) === JSON.stringify(validSigned) &&
    fetchedReceipt['ok'] === true &&
    fetchedReceipt['proposalId'] === 'prop-fetch'
);
const rejectedSubmitFetch = (async () =>
  new Response(
    JSON.stringify({ ok: false, code: 'INSUFFICIENT_TRUST', reason: 'denied by policy' }),
    { status: 422, headers: { 'content-type': 'application/json' } }
  )) as unknown as typeof fetch;
const rejectedSubmitReceipt = await submitAgoraProposalToEndpoint(
  'https://agora.example/submit',
  validSigned,
  { fetchImpl: rejectedSubmitFetch }
);
assert(
  'submitAgoraProposalToEndpoint returns structured rejection receipts',
  rejectedSubmitReceipt['ok'] === false &&
    rejectedSubmitReceipt['code'] === 'INSUFFICIENT_TRUST'
);

async function startLoopback(
  onRequest: (
    req: IncomingMessage,
    body: string
  ) => Promise<{ status: number; body: unknown }> | { status: number; body: unknown }
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => {
      body += chunk;
    });
    req.on('end', () => {
      Promise.resolve(onRequest(req, body))
        .then((result) => {
          res.statusCode = result.status;
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify(result.body));
        })
        .catch((err) => {
          res.statusCode = 500;
          res.end(JSON.stringify({ ok: false, code: 'SERVER_ERROR', reason: String(err) }));
        });
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === 'string') {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    throw new Error('loopback server did not bind a TCP port');
  }
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
        server.closeAllConnections?.();
      })
  };
}

function runCli(
  args: readonly string[]
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, ...args], { cwd: ROOT });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
    }, 60_000);
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ status: code, stdout, stderr });
    });
  });
}

const cliWork = mkdtempSync(join(tmpdir(), 'deepepisteme-agora-cli-'));
try {
  const pemKeyPath = join(cliWork, 'agent-key.pem');
  const jsonKeyPath = join(cliWork, 'agent-key.json');
  writeFileSync(pemKeyPath, agentKey.privateKeyPem, 'utf8');
  writeFileSync(jsonKeyPath, JSON.stringify(agentKey), 'utf8');

  const fileManifest = buildAgoraDiscoveryManifest(agoraSiteInput, {
    deploymentId: 'ruritania',
    datasetHash: 'a'.repeat(64)
  });
  const manifestPath = join(cliWork, 'manifest.json');
  writeFileSync(manifestPath, JSON.stringify(fileManifest, null, 2), 'utf8');

  const discoverLocal = await runCli(['agora', 'discover', manifestPath]);
  assert(
    'CLI agora discover <local-file> exits 0',
    discoverLocal.status === 0,
    `${discoverLocal.stdout}${discoverLocal.stderr}`
  );
  let discoveredLocal: unknown = null;
  try {
    discoveredLocal = JSON.parse(discoverLocal.stdout);
  } catch {
    discoveredLocal = null;
  }
  const parsedLocal = AgoraDiscoveryManifestSchema.safeParse(discoveredLocal);
  assert(
    'CLI agora discover <local-file> emits valid deepepisteme.agora/1.0 JSON',
    parsedLocal.success && parsedLocal.data.schema === 'deepepisteme.agora/1.0',
    discoverLocal.stdout.slice(0, 200)
  );

  const dryRun = await runCli([
    'agora',
    'propose',
    manifestPath,
    '--manifest',
    manifestPath,
    '--key',
    pemKeyPath,
    '--intent',
    'erratum',
    '--record',
    'claim:rec-1',
    '--source',
    'https://example.org/doc',
    '--reason',
    BASE_REASON,
    '--agent-client',
    'test-bot/1.0',
    '--difficulty',
    '4',
    '--dry-run'
  ]);
  assert(
    'CLI agora propose --dry-run exits 0',
    dryRun.status === 0,
    `${dryRun.stdout}${dryRun.stderr}`
  );
  let dryEnvelope: unknown = null;
  try {
    dryEnvelope = JSON.parse(dryRun.stdout);
  } catch {
    dryEnvelope = null;
  }
  const dryEnvelopeParsed = SignedAgentSubmissionSchema.safeParse(dryEnvelope);
  assert(
    'CLI agora propose --dry-run prints a valid signed envelope',
    dryEnvelopeParsed.success,
    dryRun.stdout.slice(0, 300)
  );
  if (dryEnvelopeParsed.success) {
    const envelope = dryEnvelopeParsed.data;
    assert(
      'the dry-run envelope carries the requested proposal fields',
      envelope.payload.deploymentId === 'ruritania' &&
        envelope.payload.proposal.intent === 'erratum' &&
        envelope.payload.proposal.target.kind === 'claim' &&
        envelope.payload.proposal.target.id === 'rec-1' &&
        envelope.payload.proposal.sources[0] === 'https://example.org/doc' &&
        envelope.payload.proposal.reason === BASE_REASON &&
        envelope.payload.proposal.agent_client === 'test-bot/1.0' &&
        envelope.payload.proposal.actor === 'agent' &&
        envelope.pow.challenge.difficultyBits === 4
    );
    const dryVerifyHandler = createAgoraIntakeHandler(
      intakeConfig({ holdWindowMs: 0 })
    );
    const dryReceipt = dryVerifyHandler.submit(JSON.stringify(envelope));
    assert(
      'the dry-run envelope is verifiable by createAgoraIntakeHandler',
      dryReceipt.ok &&
        dryReceipt.status === 'submitted' &&
        dryReceipt.proposalId === envelope.payload.proposal.id,
      JSON.stringify(dryReceipt)
    );
  }

  let activeHandler: AgoraIntakeHandler | undefined;
  let loopManifest: unknown = null;
  let receivedPosts = 0;
  const loop = await startLoopback((req, body) => {
    if (req.method === 'GET' && req.url === AGORA_WELL_KNOWN_PATH) {
      return { status: 200, body: loopManifest };
    }
    if (req.method === 'POST' && req.url === '/submit') {
      receivedPosts++;
      if (activeHandler === undefined) {
        return { status: 503, body: { ok: false, code: 'NOT_READY', reason: 'handler missing' } };
      }
      const receipt = activeHandler.submit(body);
      return { status: receipt.ok ? 200 : 422, body: receipt };
    }
    return {
      status: 404,
      body: { ok: false, code: 'NOT_FOUND', reason: `unexpected ${req.method} ${req.url}` }
    };
  });
  try {
    const loopConfig = intakeConfig({
      endpoint: `${loop.url}/submit`,
      mode: 'open',
      holdWindowMs: 3_600_000,
      pow: { difficultyBits: 4 },
      postingBudget: { windowMs: 86_400_000, perKeyDailyMax: 5, globalWindowMax: 50 }
    });
    activeHandler = createAgoraIntakeHandler(loopConfig);
    loopManifest = activeHandler.getManifest();

    const discoverUrl = await runCli(['agora', 'discover', `${loop.url}/`]);
    assert(
      'CLI agora discover <loopback-url> exits 0',
      discoverUrl.status === 0,
      `${discoverUrl.stdout}${discoverUrl.stderr}`
    );
    let discoveredUrl: unknown = null;
    try {
      discoveredUrl = JSON.parse(discoverUrl.stdout);
    } catch {
      discoveredUrl = null;
    }
    const parsedUrlManifest = AgoraDiscoveryManifestSchema.safeParse(discoveredUrl);
    assert(
      'CLI agora discover <loopback-url> emits valid deepepisteme.agora/1.0 JSON',
      parsedUrlManifest.success && parsedUrlManifest.data.schema === 'deepepisteme.agora/1.0',
      discoverUrl.stdout.slice(0, 200)
    );

    const live = await runCli([
      'agora',
      'propose',
      `${loop.url}/submit`,
      '--key',
      jsonKeyPath,
      '--intent',
      'erratum',
      '--record',
      'claim:rec-1',
      '--source',
      'https://example.org/doc',
      '--reason',
      BASE_REASON,
      '--agent-client',
      'test-bot/1.0',
      '--difficulty',
      '4'
    ]);
    assert(
      'CLI agora propose against a loopback endpoint exits 0',
      live.status === 0,
      `status=${String(live.status)} stdout=${live.stdout} stderr=${live.stderr}`
    );
    let liveReceipt: Record<string, any> | null = null;
    try {
      liveReceipt = JSON.parse(live.stdout) as Record<string, any>;
    } catch {
      liveReceipt = null;
    }
    assert(
      'CLI agora propose prints a structured success receipt',
      liveReceipt !== null &&
        liveReceipt['ok'] === true &&
        typeof liveReceipt['proposalId'] === 'string' &&
        /^[0-9a-f]{64}$/.test(String(liveReceipt['chainHash'])) &&
        liveReceipt['status'] === 'held' &&
        typeof liveReceipt['holdUntil'] === 'string' &&
        typeof liveReceipt['holdUntilMs'] === 'number' &&
        liveReceipt['actor'] === 'agent' &&
        liveReceipt['trustLevel'] === 0 &&
        typeof liveReceipt['budgetRemaining']?.remaining === 'number',
      JSON.stringify(liveReceipt)
    );
    assert(
      'the loopback server received and recorded the proposal',
      receivedPosts === 1 &&
        activeHandler.getLedger().length === 1 &&
        activeHandler.verifyLedger().ok
    );

    const rejected = await runCli([
      'agora',
      'propose',
      `${loop.url}/submit`,
      '--key',
      jsonKeyPath,
      '--intent',
      'regrade',
      '--record',
      'claim:rec-1',
      '--source',
      'https://example.org/doc',
      '--reason',
      BASE_REASON,
      '--agent-client',
      'test-bot/1.0',
      '--difficulty',
      '4'
    ]);
    assert(
      'CLI agora propose exits 1 when the loopback endpoint rejects',
      rejected.status === 1,
      `status=${String(rejected.status)} stdout=${rejected.stdout} stderr=${rejected.stderr}`
    );
    let rejectedReceipt: Record<string, any> | null = null;
    try {
      rejectedReceipt = JSON.parse(rejected.stdout) as Record<string, any>;
    } catch {
      rejectedReceipt = null;
    }
    assert(
      'CLI agora propose prints the structured rejection receipt',
      rejectedReceipt !== null &&
        rejectedReceipt['ok'] === false &&
        rejectedReceipt['code'] === 'INSUFFICIENT_TRUST',
      JSON.stringify(rejectedReceipt)
    );
    assert('the loopback server received the rejected proposal', receivedPosts === 2);
  } finally {
    await loop.close();
  }
} finally {
  rmSync(cliWork, { recursive: true, force: true });
}

console.log(`\n  ${passes} passed, ${failures} failed\n`);
if (failures) process.exit(1);
