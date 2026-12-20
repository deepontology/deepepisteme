/**
 * agora/agent-intake.ts: the opt-in agent-accessible Agora protocol.
 *
 * A deployment publishes a discovery manifest under
 * `/.well-known/deepepisteme-agora.json` and accepts signed Ed25519
 * submissions that satisfy a deterministic SHA-256 proof-of-work, the
 * deployment's role/intent policy, evidence-first gates, abuse screens,
 * posting budgets, and optional hold windows.
 *
 * Everything here is runtime-agnostic apart from `node:crypto` and `zod`:
 * no filesystem access, no module-level mutable state, and all per-deployment
 * state lives inside a closure created by `createAgoraIntakeState`.
 */

import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign,
  verify,
  type KeyObject
} from 'node:crypto';
import { z } from 'zod';
import { project } from '../kernel/canonical.ts';
import { slug } from '../kernel/envelope.ts';
import {
  AgentClientSchema,
  CorrectionOrigin,
  ProposalActor,
  ProposalIntent,
  resolveProposalActor,
  type CorrectionOriginValue,
  type FieldChange,
  type ProposalActorValue,
  type ProposalIntentValue
} from './register.ts';
import {
  DEFAULT_HOLD_WINDOW_MS,
  DEFAULT_POW_DIFFICULTY_BITS,
  DEFAULT_POW_TTL_MS,
  DEFAULT_TRUST_POLICY,
  POW_ALGORITHM,
  canPerformWithTrust,
  checkSubmissionAbuse,
  computeHoldUntil,
  createPostingBudget,
  createPowChallenge,
  isModeAllowed,
  solvePowChallenge,
  verifyPowSolution,
  type HoldWindowPolicy,
  type PostingBudget,
  type PowChallenge,
  type PowSolution,
  type TrustLevel,
  type TrustPolicy
} from './governance.ts';

// ---------------------------------------------------------------------------
// Protocol constants
// ---------------------------------------------------------------------------

export const AGORA_MANIFEST_SCHEMA_VERSION = 'deepepisteme.agora/1.0';
export const AGORA_SUBMISSION_VERSION = 'deepepisteme.agora.submission/1.0';
export const AGORA_WELL_KNOWN_PATH = '/.well-known/deepepisteme-agora.json';

export const AGORA_LIMITS = Object.freeze({
  maxPayloadBytes: 65_536,
  maxReasonLength: 2_000,
  maxEvidencePassageLength: 4_000,
  maxSourceLength: 512,
  maxSources: 25,
  maxChanges: 25,
  maxFieldPathLength: 128,
  maxFieldValueLength: 4_000,
  maxAgentClientLength: 80,
  maxLocatorLength: 256,
  maxCommentLength: 2_000,
  maxTargetLength: 128,
  maxNonceLength: 128
});

const DEFAULT_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;
const DEFAULT_POSTING_BUDGET = {
  windowMs: 86_400_000,
  perKeyDailyMax: 10,
  globalWindowMax: 200
} as const;

const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder();

// ---------------------------------------------------------------------------
// Safety predicates
// ---------------------------------------------------------------------------

const CONTROL_CHARS_DANGEROUS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const CONTROL_CHARS_SINGLE_LINE = /[\u0000-\u001f\u007f]/;
const UNSAFE_MARKUP_PATTERNS: readonly RegExp[] = [
  /<\s*\/?\s*(?:script|iframe|object|embed|svg|style|link|meta|base|form)\b/i,
  /<\s*[^>]*\bon[a-z]+\s*=/i,
  /javascript\s*:/i,
  /vbscript\s*:/i
];
const FORBIDDEN_KEY_NAMES = new Set(['__proto__', 'constructor', 'prototype']);

function containsUnsafeMarkup(value: string): boolean {
  return UNSAFE_MARKUP_PATTERNS.some((pattern) => pattern.test(value));
}

function safeUserText(value: string): boolean {
  return !CONTROL_CHARS_DANGEROUS.test(value) && !containsUnsafeMarkup(value);
}

function hasForbiddenFieldSegment(field: string): boolean {
  return field
    .split(/[.[\]]+/)
    .some((segment) => FORBIDDEN_KEY_NAMES.has(segment));
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function scanUnsafeValue(value: unknown): string | null {
  if (typeof value === 'string') {
    if (CONTROL_CHARS_DANGEROUS.test(value)) {
      return 'control characters are not allowed in submitted content';
    }
    if (containsUnsafeMarkup(value)) {
      return 'raw HTML or executable markup is not allowed in submitted content';
    }
    return null;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const issue = scanUnsafeValue(item);
      if (issue !== null) return issue;
    }
    return null;
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      if (FORBIDDEN_KEY_NAMES.has(key)) {
        return `forbidden object key "${key}" is not allowed`;
      }
      const issue = scanUnsafeValue(record[key]);
      if (issue !== null) return issue;
    }
  }
  return null;
}

function sourceHasNonHttpScheme(value: string): boolean {
  const trimmed = value.trim();
  const match = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(trimmed);
  if (!match) return false;
  const scheme = (match[1] ?? '').toLowerCase();
  return scheme !== 'http' && scheme !== 'https';
}

// ---------------------------------------------------------------------------
// Shared schema helpers
// ---------------------------------------------------------------------------

const trustLevelSchema = z.number().int().min(0).max(3);
const nonNegativeIntSchema = z.number().int().min(0);
const positiveIntSchema = z.number().int().positive();

const httpUrlSchema = z
  .string()
  .min(1)
  .max(2048)
  .url()
  .refine((value) => {
    try {
      const parsed = new URL(value);
      return parsed.protocol === 'http:' || parsed.protocol === 'https:';
    } catch {
      return false;
    }
  }, 'must be an http or https URL');

function safeId(max: number) {
  return z
    .string()
    .min(1)
    .max(max)
    .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/, 'must be a safe identifier')
    .refine((value) => !CONTROL_CHARS_SINGLE_LINE.test(value), 'must not contain control characters')
    .refine((value) => !containsUnsafeMarkup(value), 'must not contain unsafe markup');
}

function safeSingleLine(min: number, max: number) {
  return z
    .string()
    .min(min)
    .max(max)
    .refine(
      (value) => !CONTROL_CHARS_SINGLE_LINE.test(value),
      'must be a single line without control characters'
    )
    .refine((value) => safeUserText(value), 'must not contain unsafe markup or control characters');
}

function boundedProse(min: number, max: number) {
  return z
    .string()
    .min(min)
    .max(max)
    .refine((value) => value.trim().length >= min, `must contain at least ${min} non-blank characters`)
    .refine(
      (value) => safeUserText(value),
      'must not contain unsafe markup or dangerous control characters'
    );
}

const safeNonce = z
  .string()
  .min(1)
  .max(AGORA_LIMITS.maxNonceLength)
  .regex(/^[A-Za-z0-9._:/+-]+$/, 'nonce must be 1-128 safe ASCII characters');

const safeSource = z
  .string()
  .min(1)
  .max(AGORA_LIMITS.maxSourceLength)
  .refine(
    (value) => !CONTROL_CHARS_SINGLE_LINE.test(value),
    'source must be single-line text without control characters'
  )
  .refine((value) => safeUserText(value), 'source must not contain unsafe markup or control characters')
  .refine((value) => !sourceHasNonHttpScheme(value), 'source URLs must use http or https');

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

const isoDateOrDateTime = z.string().refine(
  (value) =>
    !CONTROL_CHARS_SINGLE_LINE.test(value) &&
    (isCalendarDay(value) ||
      (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(value) &&
        isCalendarDay(value.slice(0, 10)) &&
        !Number.isNaN(Date.parse(value)))),
  'must be an ISO date or datetime'
);

const isoDateTime = z.string().refine(
  (value) =>
    !CONTROL_CHARS_SINGLE_LINE.test(value) &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(value) &&
    isCalendarDay(value.slice(0, 10)) &&
    !Number.isNaN(Date.parse(value)),
  'must be an ISO datetime'
);

const boundedFieldChange = z
  .strictObject({
    field: safeSingleLine(1, AGORA_LIMITS.maxFieldPathLength).refine(
      (value) => !hasForbiddenFieldSegment(value),
      'field path may not use prototype-pollution segments'
    ),
    old: z.unknown(),
    new: z.unknown()
  })
  .superRefine((change, ctx) => {
    if (change.field.trim() === 'verification' && change.new === 'verified') {
      ctx.addIssue({
        code: 'custom',
        path: ['new'],
        message: 'changes may not set verification to "verified"'
      });
    }
    for (const key of ['old', 'new'] as const) {
      const value = change[key];
      const issue = scanUnsafeValue(value);
      if (issue !== null) {
        ctx.addIssue({ code: 'custom', path: [key], message: issue });
      }
      let serialized: string | undefined;
      try {
        serialized = JSON.stringify(value);
      } catch {
        serialized = undefined;
      }
      if (serialized === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: [key],
          message: 'field value must be JSON-serializable'
        });
      } else if (serialized.length > AGORA_LIMITS.maxFieldValueLength) {
        ctx.addIssue({
          code: 'custom',
          path: [key],
          message: `field value may not exceed ${AGORA_LIMITS.maxFieldValueLength} serialized characters`
        });
      }
    }
  });

// ---------------------------------------------------------------------------
// Site configuration schema
// ---------------------------------------------------------------------------

const AgoraTrustPolicySchema = z.strictObject({
  erratum: trustLevelSchema.optional(),
  supersede: trustLevelSchema.optional(),
  dispute: trustLevelSchema.optional(),
  'add-source': trustLevelSchema.optional(),
  regrade: trustLevelSchema.optional(),
  'add-record': trustLevelSchema.optional(),
  'resolve-dispute': trustLevelSchema.optional()
});

const AgoraHoldWindowByTrustSchema = z.strictObject({
  '0': nonNegativeIntSchema.optional(),
  '1': nonNegativeIntSchema.optional(),
  '2': nonNegativeIntSchema.optional(),
  '3': nonNegativeIntSchema.optional()
});

const AgoraPostingBudgetSchema = z.strictObject({
  windowMs: positiveIntSchema.default(86_400_000),
  perKeyDailyMax: positiveIntSchema.default(10),
  globalWindowMax: positiveIntSchema.default(200)
});

const AgoraPowConfigSchema = z.strictObject({
  algorithm: z.literal('sha256-hc/1').default('sha256-hc/1'),
  difficultyBits: z.number().int().min(0).max(32).default(18),
  challengeTtlMs: positiveIntSchema.default(600_000)
});

export const AgoraSiteConfigSchema = z.strictObject({
  enabled: z.boolean().default(true),
  deploymentId: z.string().min(1).max(120).optional(),
  endpoint: httpUrlSchema,
  mode: z.enum(['off', 'read-only', 'beta', 'open']).default('open'),
  trustPolicy: AgoraTrustPolicySchema.optional(),
  holdWindowMs: nonNegativeIntSchema.default(86_400_000),
  holdWindowByTrust: AgoraHoldWindowByTrustSchema.optional(),
  postingBudget: AgoraPostingBudgetSchema.optional(),
  pow: AgoraPowConfigSchema.optional(),
  allowUnbackedAgentComments: z.boolean().default(false),
  allowedIntents: z.array(ProposalIntent).min(1).optional(),
  maxPayloadBytes: z.number().int().positive().max(1_048_576).default(65_536)
});
export type AgoraSiteConfig = z.infer<typeof AgoraSiteConfigSchema>;
export type AgoraSiteConfigInput = z.input<typeof AgoraSiteConfigSchema>;

// ---------------------------------------------------------------------------
// Discovery manifest schema
// ---------------------------------------------------------------------------

const TrustThresholdsSchema = z.strictObject({
  erratum: trustLevelSchema,
  supersede: trustLevelSchema,
  dispute: trustLevelSchema,
  'add-source': trustLevelSchema,
  regrade: trustLevelSchema,
  'add-record': trustLevelSchema,
  'resolve-dispute': trustLevelSchema
});

const ManifestHoldWindowSchema = z.strictObject({
  '0': nonNegativeIntSchema,
  '1': nonNegativeIntSchema,
  '2': nonNegativeIntSchema,
  '3': nonNegativeIntSchema
});

const ManifestPostingBudgetSchema = z.strictObject({
  windowMs: positiveIntSchema,
  perKeyDailyMax: positiveIntSchema,
  globalWindowMax: positiveIntSchema
});

const ManifestPowSchema = z.strictObject({
  algorithm: z.literal('sha256-hc/1'),
  difficultyBits: z.number().int().min(0).max(256),
  challengeTtlMs: positiveIntSchema
});

const AgoraLimitsSchema = z.strictObject({
  maxPayloadBytes: positiveIntSchema,
  maxReasonLength: positiveIntSchema,
  maxEvidencePassageLength: positiveIntSchema,
  maxSourceLength: positiveIntSchema,
  maxSources: positiveIntSchema,
  maxChanges: positiveIntSchema,
  maxFieldPathLength: positiveIntSchema,
  maxFieldValueLength: positiveIntSchema,
  maxAgentClientLength: positiveIntSchema,
  maxLocatorLength: positiveIntSchema,
  maxCommentLength: positiveIntSchema,
  maxTargetLength: positiveIntSchema,
  maxNonceLength: positiveIntSchema
});

const ProposalEnvelopeSchema = z.strictObject({
  version: z.literal('deepepisteme.agora.submission/1.0'),
  requiredFields: z.array(z.string().min(1)).min(1),
  payloadRequiredFields: z.array(z.string().min(1)).min(1),
  actorValues: z.tuple([z.literal('human'), z.literal('agent')])
});

export const AgoraDiscoveryManifestSchema = z.strictObject({
  schema: z.literal('deepepisteme.agora/1.0'),
  deploymentId: z.string().min(1).max(120),
  endpoint: httpUrlSchema,
  mode: z.enum(['off', 'read-only', 'beta', 'open']),
  datasetHash: z.string().min(1).max(128).optional(),
  allowedIntents: z.array(ProposalIntent).min(1),
  trustThresholds: TrustThresholdsSchema,
  holdWindowMs: ManifestHoldWindowSchema,
  postingBudget: ManifestPostingBudgetSchema,
  pow: ManifestPowSchema,
  signatureAlgorithm: z.literal('ed25519'),
  evidencePolicy: z.strictObject({
    requireSourceForAgentProposals: z.literal(true),
    allowUnbackedAgentComments: z.boolean()
  }),
  limits: AgoraLimitsSchema,
  recordTwinTemplate: z.literal('/e/{slug}.json'),
  proposalEnvelopeSchema: ProposalEnvelopeSchema
});
export type AgoraDiscoveryManifest = z.infer<typeof AgoraDiscoveryManifestSchema>;

// ---------------------------------------------------------------------------
// Submission schemas
// ---------------------------------------------------------------------------

export const AgentProposalPayloadSchema = z.strictObject({
  version: z.literal('deepepisteme.agora.submission/1.0'),
  deploymentId: z
    .string()
    .min(1)
    .max(120)
    .refine(
      (value) => safeUserText(value),
      'deploymentId must not contain unsafe markup or control characters'
    ),
  kind: z.enum(['proposal', 'comment']).optional(),
  proposal: z.strictObject({
    id: slug,
    target: z.strictObject({
      kind: safeId(AGORA_LIMITS.maxTargetLength),
      id: safeId(AGORA_LIMITS.maxTargetLength)
    }),
    intent: ProposalIntent,
    changes: z.array(boundedFieldChange).max(AGORA_LIMITS.maxChanges),
    sources: z.array(safeSource).max(AGORA_LIMITS.maxSources),
    reason: boundedProse(10, AGORA_LIMITS.maxReasonLength),
    origin: CorrectionOrigin.optional(),
    createdAt: isoDateOrDateTime,
    locator: safeSingleLine(1, AGORA_LIMITS.maxLocatorLength).optional(),
    actor: ProposalActor.optional(),
    agent_client: AgentClientSchema.refine(
      (value) => safeUserText(value),
      'agent_client must not contain unsafe markup or control characters'
    ).optional(),
    evidencePassage: boundedProse(1, AGORA_LIMITS.maxEvidencePassageLength).optional(),
    comment: boundedProse(1, AGORA_LIMITS.maxCommentLength).optional()
  }),
  honeypot: z
    .string()
    .max(256)
    .refine(
      (value) => safeUserText(value),
      'honeypot must not contain unsafe markup or control characters'
    )
    .optional(),
  publicKeyHex: z.string().regex(/^[0-9a-f]{64}$/),
  nonce: safeNonce,
  timestamp: isoDateTime
});
export type AgentProposalPayload = z.infer<typeof AgentProposalPayloadSchema>;

export const SignedAgentSubmissionSchema = z.strictObject({
  payload: AgentProposalPayloadSchema,
  signature: z.string().regex(/^(?:[0-9a-fA-F]{128}|[A-Za-z0-9+/]{86}==)$/),
  pow: z.strictObject({
    challenge: z.strictObject({
      version: z.literal('sha256-hc/1'),
      deploymentId: z
        .string()
        .min(1)
        .max(120)
        .refine(
          (value) => safeUserText(value),
          'challenge deploymentId must not contain unsafe markup or control characters'
        ),
      publicKeyHex: z.string().regex(/^[0-9a-fA-F]{64}$/),
      canonicalPayloadHash: z.string().regex(/^[0-9a-fA-F]{64}$/),
      difficultyBits: z.number().int().min(0).max(256),
      expiresAt: z.string().min(1).max(64),
      salt: z
        .string()
        .max(128)
        .refine(
          (value) => safeUserText(value),
          'challenge salt must not contain unsafe markup or control characters'
        )
    }),
    nonce: safeNonce,
    digestHex: z.string().regex(/^[0-9a-fA-F]{64}$/)
  })
});
export type SignedAgentSubmission = z.infer<typeof SignedAgentSubmissionSchema>;

// ---------------------------------------------------------------------------
// Deterministic unsafe-content scan
// ---------------------------------------------------------------------------

function detectUnsafeContent(raw: unknown): string | null {
  const scanned = scanUnsafeValue(raw);
  if (scanned !== null) return scanned;

  const submission = asRecord(raw);
  if (!submission) return null;
  const checkSingle = (value: unknown, label: string): string | null =>
    typeof value === 'string' && CONTROL_CHARS_SINGLE_LINE.test(value)
      ? `${label} must not contain control characters`
      : null;

  const signatureIssue = checkSingle(submission['signature'], 'signature');
  if (signatureIssue !== null) return signatureIssue;

  const payload = asRecord(submission['payload']);
  if (!payload) return null;
  for (const key of ['version', 'deploymentId', 'kind', 'nonce', 'publicKeyHex', 'timestamp']) {
    const issue = checkSingle(payload[key], `payload.${key}`);
    if (issue !== null) return issue;
  }

  const proposal = asRecord(payload['proposal']);
  if (proposal) {
    for (const key of [
      'id',
      'intent',
      'origin',
      'createdAt',
      'locator',
      'actor',
      'agent_client'
    ]) {
      const issue = checkSingle(proposal[key], `payload.proposal.${key}`);
      if (issue !== null) return issue;
    }
    const target = asRecord(proposal['target']);
    if (target) {
      for (const key of ['kind', 'id']) {
        const issue = checkSingle(target[key], `payload.proposal.target.${key}`);
        if (issue !== null) return issue;
      }
    }
    const sources = proposal['sources'];
    if (Array.isArray(sources)) {
      for (const source of sources) {
        if (typeof source !== 'string') continue;
        if (CONTROL_CHARS_SINGLE_LINE.test(source)) {
          return 'sources must not contain control characters';
        }
        if (sourceHasNonHttpScheme(source)) {
          return 'source URLs must use http or https';
        }
      }
    }
    const changes = proposal['changes'];
    if (Array.isArray(changes)) {
      for (const item of changes) {
        const change = asRecord(item);
        if (!change) continue;
        const field = change['field'];
        if (typeof field !== 'string') continue;
        if (CONTROL_CHARS_SINGLE_LINE.test(field)) {
          return 'change field paths must not contain control characters';
        }
        if (hasForbiddenFieldSegment(field)) {
          return 'change field paths may not reference prototype-pollution segments';
        }
        if (field.trim() === 'verification' && change['new'] === 'verified') {
          return 'changes may not set verification to "verified"';
        }
      }
    }
  }

  const pow = asRecord(submission['pow']);
  if (pow) {
    for (const key of ['nonce', 'digestHex']) {
      const issue = checkSingle(pow[key], `pow.${key}`);
      if (issue !== null) return issue;
    }
    const challenge = asRecord(pow['challenge']);
    if (challenge) {
      for (const key of [
        'version',
        'deploymentId',
        'publicKeyHex',
        'canonicalPayloadHash',
        'expiresAt',
        'salt'
      ]) {
        const issue = checkSingle(challenge[key], `pow.challenge.${key}`);
        if (issue !== null) return issue;
      }
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Ed25519 helpers
// ---------------------------------------------------------------------------

export interface AgentKeyPair {
  readonly publicKeyHex: string;
  readonly publicKeyPem: string;
  readonly privateKeyPem: string;
}

export function generateAgentKeyPair(): AgentKeyPair {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
  const publicKeyHex = spkiDer.subarray(spkiDer.length - 32).toString('hex');
  return {
    publicKeyHex,
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }) as string,
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string
  };
}

export interface ParsedEd25519PublicKey {
  readonly keyObject: KeyObject;
  readonly publicKeyHex: string;
}

export function parseEd25519PublicKey(key: string): ParsedEd25519PublicKey {
  if (typeof key !== 'string' || key.trim().length === 0) {
    throw new Error('public key must be a non-empty string');
  }
  const trimmed = key.trim();
  let keyObject: KeyObject;
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    const raw = Buffer.from(trimmed.toLowerCase(), 'hex');
    const spkiPrefix = Buffer.from('302a300506032b6570032100', 'hex');
    keyObject = createPublicKey({
      key: Buffer.concat([spkiPrefix, raw]),
      format: 'der',
      type: 'spki'
    });
  } else if (trimmed.startsWith('-----BEGIN PUBLIC KEY-----')) {
    keyObject = createPublicKey(trimmed);
  } else {
    throw new Error('public key must be 64 hex characters or a PEM SPKI public key');
  }
  if (keyObject.asymmetricKeyType !== 'ed25519') {
    throw new Error('public key must be an Ed25519 key');
  }
  const spkiDer = keyObject.export({ type: 'spki', format: 'der' }) as Buffer;
  const publicKeyHex = spkiDer.subarray(spkiDer.length - 32).toString('hex');
  return { keyObject, publicKeyHex };
}

function stripUndefined(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripUndefined);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    const record = value as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      const child = record[key];
      if (child === undefined) continue;
      out[key] = stripUndefined(child);
    }
    return out;
  }
  return value;
}

export function canonicalSignedPayloadBytes(payload: AgentProposalPayload): Buffer {
  const projected = project(stripUndefined(payload));
  return Buffer.from(JSON.stringify(projected), 'utf8');
}

export function hashSignedPayload(payload: AgentProposalPayload): string {
  return createHash('sha256').update(canonicalSignedPayloadBytes(payload)).digest('hex');
}

export type AgentProposalPayloadSeed = Omit<
  AgentProposalPayload,
  'version' | 'publicKeyHex' | 'proposal'
> & {
  readonly version?: typeof AGORA_SUBMISSION_VERSION;
  readonly publicKeyHex?: string;
  readonly proposal: {
    readonly id: string;
    readonly target: { readonly kind: string; readonly id: string };
    readonly intent: ProposalIntentValue;
    readonly changes: readonly FieldChange[];
    readonly sources: readonly string[];
    readonly reason: string;
    readonly origin?: CorrectionOriginValue;
    readonly createdAt: string;
    readonly locator?: string;
    readonly actor?: ProposalActorValue;
    readonly agent_client?: string;
    readonly evidencePassage?: string;
    readonly comment?: string;
  };
};

export interface SignAgentSubmissionInput {
  readonly payload: AgentProposalPayloadSeed;
  readonly privateKeyPem: string;
  readonly difficultyBits?: number;
  readonly ttlMs?: number;
  readonly expiresAt?: string;
  readonly nowMs?: number;
  readonly salt?: string;
  readonly pow?: PowSolution;
}

export function signAgentSubmission(input: SignAgentSubmissionInput): SignedAgentSubmission {
  const privateKey = createPrivateKey(input.privateKeyPem);
  if (privateKey.asymmetricKeyType !== 'ed25519') {
    throw new Error('signAgentSubmission: private key must be an Ed25519 key');
  }
  const publicKey = createPublicKey(privateKey);
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
  const derivedPublicKeyHex = spkiDer.subarray(spkiDer.length - 32).toString('hex');
  const filled = {
    ...input.payload,
    version: input.payload.version ?? AGORA_SUBMISSION_VERSION,
    publicKeyHex: input.payload.publicKeyHex ?? derivedPublicKeyHex
  };
  const payload = AgentProposalPayloadSchema.parse(filled);
  const bytes = canonicalSignedPayloadBytes(payload);
  const signature = sign(null, bytes, privateKey).toString('hex');
  const canonicalPayloadHash = hashSignedPayload(payload);

  let pow: PowSolution;
  if (input.pow !== undefined) {
    pow = input.pow;
  } else {
    const challenge = createPowChallenge({
      deploymentId: payload.deploymentId,
      publicKeyHex: payload.publicKeyHex,
      canonicalPayloadHash,
      difficultyBits: input.difficultyBits ?? DEFAULT_POW_DIFFICULTY_BITS,
      ...(input.ttlMs !== undefined ? { ttlMs: input.ttlMs } : {}),
      ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
      ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {}),
      ...(input.salt !== undefined ? { salt: input.salt } : {})
    });
    pow = solvePowChallenge(challenge);
  }

  return SignedAgentSubmissionSchema.parse({ payload, signature, pow });
}

function decodeSignature(signature: string): Buffer | null {
  if (/^[0-9a-fA-F]{128}$/.test(signature)) {
    const decoded = Buffer.from(signature, 'hex');
    return decoded.length === 64 ? decoded : null;
  }
  if (/^[A-Za-z0-9+/]{86}==$/.test(signature)) {
    const decoded = Buffer.from(signature, 'base64');
    return decoded.length === 64 ? decoded : null;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Discovery manifest and LLM summary
// ---------------------------------------------------------------------------

export interface AgoraManifestMeta {
  readonly deploymentId?: string;
  readonly datasetHash?: string;
}

function resolveTrustThresholds(
  policy?: AgoraSiteConfig['trustPolicy']
): Record<ProposalIntentValue, TrustLevel> {
  const out = {} as Record<ProposalIntentValue, TrustLevel>;
  for (const intent of ProposalIntent.options) {
    out[intent] = (policy?.[intent] ?? DEFAULT_TRUST_POLICY[intent]) as TrustLevel;
  }
  return out;
}

function resolveHoldWindows(
  config: AgoraSiteConfig
): Record<'0' | '1' | '2' | '3', number> {
  return {
    '0': config.holdWindowByTrust?.['0'] ?? config.holdWindowMs,
    '1': config.holdWindowByTrust?.['1'] ?? DEFAULT_HOLD_WINDOW_MS[1],
    '2': config.holdWindowByTrust?.['2'] ?? DEFAULT_HOLD_WINDOW_MS[2],
    '3': config.holdWindowByTrust?.['3'] ?? DEFAULT_HOLD_WINDOW_MS[3]
  };
}

function holdWindowPolicyFromConfig(config: AgoraSiteConfig): HoldWindowPolicy {
  return {
    0: config.holdWindowByTrust?.['0'] ?? config.holdWindowMs,
    1: config.holdWindowByTrust?.['1'] ?? DEFAULT_HOLD_WINDOW_MS[1],
    2: config.holdWindowByTrust?.['2'] ?? DEFAULT_HOLD_WINDOW_MS[2],
    3: config.holdWindowByTrust?.['3'] ?? DEFAULT_HOLD_WINDOW_MS[3]
  };
}

export function buildAgoraDiscoveryManifest(
  siteAgoraConfig: AgoraSiteConfig | AgoraSiteConfigInput,
  meta: AgoraManifestMeta = {}
): AgoraDiscoveryManifest {
  const config = AgoraSiteConfigSchema.parse(siteAgoraConfig);
  const deploymentId = meta.deploymentId ?? config.deploymentId ?? 'default';
  const postingBudget = config.postingBudget ?? {
    windowMs: DEFAULT_POSTING_BUDGET.windowMs,
    perKeyDailyMax: DEFAULT_POSTING_BUDGET.perKeyDailyMax,
    globalWindowMax: DEFAULT_POSTING_BUDGET.globalWindowMax
  };
  const powSettings = config.pow ?? {
    algorithm: POW_ALGORITHM,
    difficultyBits: DEFAULT_POW_DIFFICULTY_BITS,
    challengeTtlMs: DEFAULT_POW_TTL_MS
  };
  const manifest: AgoraDiscoveryManifest = {
    schema: AGORA_MANIFEST_SCHEMA_VERSION,
    deploymentId,
    endpoint: config.endpoint,
    mode: config.mode,
    ...(meta.datasetHash !== undefined ? { datasetHash: meta.datasetHash } : {}),
    allowedIntents: config.allowedIntents ?? [...ProposalIntent.options],
    trustThresholds: resolveTrustThresholds(config.trustPolicy),
    holdWindowMs: resolveHoldWindows(config),
    postingBudget: {
      windowMs: postingBudget.windowMs,
      perKeyDailyMax: postingBudget.perKeyDailyMax,
      globalWindowMax: postingBudget.globalWindowMax
    },
    pow: {
      algorithm: powSettings.algorithm,
      difficultyBits: powSettings.difficultyBits,
      challengeTtlMs: powSettings.challengeTtlMs
    },
    signatureAlgorithm: 'ed25519',
    evidencePolicy: {
      requireSourceForAgentProposals: true,
      allowUnbackedAgentComments: config.allowUnbackedAgentComments
    },
    limits: { ...AGORA_LIMITS },
    recordTwinTemplate: '/e/{slug}.json',
    proposalEnvelopeSchema: {
      version: AGORA_SUBMISSION_VERSION,
      requiredFields: ['payload', 'signature', 'pow'],
      payloadRequiredFields: [
        'version',
        'deploymentId',
        'proposal',
        'publicKeyHex',
        'nonce',
        'timestamp'
      ],
      actorValues: ['human', 'agent']
    }
  };
  return AgoraDiscoveryManifestSchema.parse(manifest);
}

export function renderAgoraLlmsSection(manifest: AgoraDiscoveryManifest): string {
  const commentsStatus = manifest.evidencePolicy.allowUnbackedAgentComments
    ? 'allowed (true)'
    : 'disabled (false; sources or evidence required)';
  return [
    '## Agora Contributions',
    '',
    `Machine-readable discovery manifest: ${AGORA_WELL_KNOWN_PATH}`,
    `Manifest schema: ${manifest.schema}`,
    `Endpoint: ${manifest.endpoint}`,
    `Mode: ${manifest.mode}`,
    `Record twins: /e/<slug>.json (template ${manifest.recordTwinTemplate})`,
    `Allowed intents: ${manifest.allowedIntents.join(', ')}`,
    `Proof of work: ${manifest.pow.algorithm} with ${manifest.pow.difficultyBits} leading zero bits`,
    `Hold window for trust level 0: ${manifest.holdWindowMs['0']} ms`,
    `Unbacked agent comments: ${commentsStatus}`,
    ''
  ].join('\n');
}

// ---------------------------------------------------------------------------
// Intake state and handler
// ---------------------------------------------------------------------------

export type AgoraIntakeConfig = AgoraSiteConfigInput & {
  readonly resolveTrustLevel?: (publicKeyHex: string) => TrustLevel;
  readonly maxAgeMs?: number;
  readonly maxClockSkewMs?: number;
};

interface ResolvedIntakeConfig {
  readonly siteConfig: AgoraSiteConfig;
  readonly resolveTrustLevel?: (publicKeyHex: string) => TrustLevel;
  readonly maxAgeMs: number;
  readonly maxClockSkewMs: number;
}

function resolveIntakeConfig(config: AgoraIntakeConfig): ResolvedIntakeConfig {
  const { resolveTrustLevel, maxAgeMs, maxClockSkewMs, ...siteInput } = config;
  const siteConfig = AgoraSiteConfigSchema.parse(siteInput);
  const resolvedMaxAge = maxAgeMs ?? DEFAULT_MAX_AGE_MS;
  const resolvedSkew = maxClockSkewMs ?? DEFAULT_MAX_CLOCK_SKEW_MS;
  if (
    typeof resolvedMaxAge !== 'number' ||
    !Number.isFinite(resolvedMaxAge) ||
    resolvedMaxAge < 0
  ) {
    throw new Error('maxAgeMs must be a non-negative finite number');
  }
  if (
    typeof resolvedSkew !== 'number' ||
    !Number.isFinite(resolvedSkew) ||
    resolvedSkew < 0
  ) {
    throw new Error('maxClockSkewMs must be a non-negative finite number');
  }
  return {
    siteConfig,
    ...(resolveTrustLevel !== undefined ? { resolveTrustLevel } : {}),
    maxAgeMs: resolvedMaxAge,
    maxClockSkewMs: resolvedSkew
  };
}

export interface IntakeLedgerEntry {
  readonly seq: number;
  readonly submitted_at: string;
  readonly proposal_id: string;
  readonly proposal_kind: 'proposal' | 'comment';
  readonly target: { readonly kind: string; readonly id: string };
  readonly intent: ProposalIntentValue;
  readonly actor: ProposalActorValue;
  readonly agent_client?: string;
  readonly public_key_hex: string;
  readonly canonical_payload_hash: string;
  readonly pow_digest: string;
  readonly trust_level: TrustLevel;
  readonly status: 'held' | 'submitted';
  readonly hold_until: string;
  readonly prev_hash: string;
  readonly hash: string;
}

export interface IntakeLedgerVerification {
  readonly ok: boolean;
  readonly errors: string[];
}

export function verifyIntakeLedger(
  entries: readonly IntakeLedgerEntry[]
): IntakeLedgerVerification {
  const errors: string[] = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (entry === undefined || typeof entry !== 'object' || entry === null) {
      errors.push(`entry ${i + 1}: not an object`);
      continue;
    }
    const label = `entry ${i + 1} (seq ${entry.seq}, id ${entry.proposal_id})`;
    if (entry.seq !== i + 1) {
      errors.push(`${label}: seq is ${entry.seq}, expected ${i + 1}`);
    }
    if (i === 0) {
      if (entry.prev_hash !== 'genesis') {
        errors.push(`${label}: first entry must have prev_hash "genesis"`);
      }
    } else if (entry.prev_hash !== entries[i - 1]?.hash) {
      errors.push(`${label}: prev_hash does not match the previous entry's hash`);
    }
    const copy: Record<string, unknown> = {
      ...(entry as unknown as Record<string, unknown>)
    };
    delete copy.hash;
    const recomputed = createHash('sha256')
      .update(JSON.stringify(project(copy)))
      .digest('hex');
    if (recomputed !== entry.hash) {
      errors.push(`${label}: hash does not recompute from the entry content`);
    }
  }
  return { ok: errors.length === 0, errors };
}

export interface AgoraIntakeState {
  readonly nonces: Map<string, number>;
  readonly powDigests: Map<string, number>;
  readonly ledger: IntakeLedgerEntry[];
  readonly recentBodies: string[];
  readonly budget: PostingBudget;
}

export function createAgoraIntakeState(config: AgoraIntakeConfig): AgoraIntakeState {
  const { siteConfig } = resolveIntakeConfig(config);
  const budgetConfig = siteConfig.postingBudget ?? {
    windowMs: DEFAULT_POSTING_BUDGET.windowMs,
    perKeyDailyMax: DEFAULT_POSTING_BUDGET.perKeyDailyMax,
    globalWindowMax: DEFAULT_POSTING_BUDGET.globalWindowMax
  };
  return Object.freeze({
    nonces: new Map<string, number>(),
    powDigests: new Map<string, number>(),
    ledger: [] as IntakeLedgerEntry[],
    recentBodies: [] as string[],
    budget: createPostingBudget(budgetConfig)
  });
}

export interface AgoraSubmissionSuccess {
  readonly ok: true;
  readonly proposalId: string;
  readonly chainHash: string;
  readonly status: 'held' | 'submitted';
  readonly holdUntil: string;
  readonly holdUntilMs: number;
  readonly budgetRemaining: {
    readonly key: number;
    readonly global: number;
    readonly remaining: number;
  };
  readonly actor: ProposalActorValue;
  readonly trustLevel: TrustLevel;
  readonly canonicalPayloadHash: string;
}

export interface AgoraSubmissionFailure {
  readonly ok: false;
  readonly code: string;
  readonly reason: string;
  readonly fieldErrors?: Record<string, string[]>;
  readonly retryAfterMs?: number;
}

export type AgoraSubmissionResult = AgoraSubmissionSuccess | AgoraSubmissionFailure;

function failure(
  code: string,
  reason: string,
  extra?: { fieldErrors?: Record<string, string[]>; retryAfterMs?: number }
): AgoraSubmissionFailure {
  return {
    ok: false,
    code,
    reason,
    ...(extra?.fieldErrors !== undefined ? { fieldErrors: extra.fieldErrors } : {}),
    ...(extra?.retryAfterMs !== undefined ? { retryAfterMs: extra.retryAfterMs } : {})
  };
}

type ParsedRawRequest =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly result: AgoraSubmissionFailure };

function parseRawRequest(rawRequest: unknown, maxPayloadBytes: number): ParsedRawRequest {
  if (typeof rawRequest === 'string') {
    if (UTF8_ENCODER.encode(rawRequest).length > maxPayloadBytes) {
      return {
        ok: false,
        result: failure('PAYLOAD_TOO_LARGE', `payload exceeds ${maxPayloadBytes} bytes`)
      };
    }
    try {
      return { ok: true, value: JSON.parse(rawRequest) as unknown };
    } catch {
      return { ok: false, result: failure('INVALID_JSON', 'submission body is not valid JSON') };
    }
  }
  if (rawRequest instanceof Uint8Array) {
    if (rawRequest.byteLength > maxPayloadBytes) {
      return {
        ok: false,
        result: failure('PAYLOAD_TOO_LARGE', `payload exceeds ${maxPayloadBytes} bytes`)
      };
    }
    try {
      return { ok: true, value: JSON.parse(UTF8_DECODER.decode(rawRequest)) as unknown };
    } catch {
      return { ok: false, result: failure('INVALID_JSON', 'submission body is not valid JSON') };
    }
  }
  if (rawRequest !== null && typeof rawRequest === 'object') {
    let serialized: string | undefined;
    try {
      serialized = JSON.stringify(rawRequest);
    } catch {
      return { ok: false, result: failure('INVALID_JSON', 'request is not JSON-serializable') };
    }
    if (serialized === undefined) {
      return { ok: false, result: failure('INVALID_JSON', 'request is not JSON-serializable') };
    }
    if (UTF8_ENCODER.encode(serialized).length > maxPayloadBytes) {
      return {
        ok: false,
        result: failure('PAYLOAD_TOO_LARGE', `payload exceeds ${maxPayloadBytes} bytes`)
      };
    }
    try {
      return { ok: true, value: JSON.parse(serialized) as unknown };
    } catch {
      return { ok: false, result: failure('INVALID_JSON', 'request is not JSON-serializable') };
    }
  }
  return { ok: true, value: rawRequest };
}

export function handleAgoraSubmission(
  rawRequest: unknown,
  config: AgoraIntakeConfig,
  state?: AgoraIntakeState,
  nowMs: number = Date.now()
): AgoraSubmissionResult {
  const { siteConfig, resolveTrustLevel, maxAgeMs, maxClockSkewMs } = resolveIntakeConfig(config);
  const activeState = state ?? createAgoraIntakeState(config);

  const parsedRequest = parseRawRequest(rawRequest, siteConfig.maxPayloadBytes);
  if (!parsedRequest.ok) return parsedRequest.result;

  if (!isModeAllowed(siteConfig.mode, 'propose')) {
    return failure('MODE_DISALLOWED', `mode "${siteConfig.mode}" does not accept proposals`);
  }

  const unsafe = detectUnsafeContent(parsedRequest.value);
  if (unsafe !== null) return failure('UNSAFE_CONTENT', unsafe);

  const parsed = SignedAgentSubmissionSchema.safeParse(parsedRequest.value);
  if (!parsed.success) {
    const fieldErrors: Record<string, string[]> = {};
    for (const issue of parsed.error.issues) {
      const path =
        issue.path.length > 0 ? issue.path.map((part) => String(part)).join('.') : '(root)';
      const existing = fieldErrors[path];
      if (existing) existing.push(issue.message);
      else fieldErrors[path] = [issue.message];
    }
    return failure(
      'INVALID_SCHEMA',
      'submission does not match the signed agent submission schema',
      { fieldErrors }
    );
  }
  const submission = parsed.data;
  const payload = submission.payload;

  if (
    siteConfig.deploymentId !== undefined &&
    payload.deploymentId !== siteConfig.deploymentId
  ) {
    return failure(
      'DEPLOYMENT_MISMATCH',
      `submission is for deployment "${payload.deploymentId}", expected "${siteConfig.deploymentId}"`
    );
  }

  const timestampMs = Date.parse(payload.timestamp);
  if (Number.isNaN(timestampMs)) {
    return failure('INVALID_SCHEMA', 'timestamp is not a valid ISO datetime');
  }
  if (nowMs - timestampMs > maxAgeMs) {
    return failure(
      'TIMESTAMP_EXPIRED',
      `submission timestamp is expired (older than ${maxAgeMs}ms)`
    );
  }
  if (timestampMs - nowMs > maxClockSkewMs) {
    return failure(
      'TIMESTAMP_FUTURE',
      `submission timestamp is more than ${maxClockSkewMs}ms in the future`
    );
  }

  let keyObject: KeyObject;
  try {
    keyObject = parseEd25519PublicKey(payload.publicKeyHex).keyObject;
  } catch (err) {
    return failure('INVALID_PUBLIC_KEY', `invalid Ed25519 public key: ${(err as Error).message}`);
  }
  const signatureBytes = decodeSignature(submission.signature);
  if (signatureBytes === null) {
    return failure('INVALID_SIGNATURE', 'signature must be Ed25519 hex or base64');
  }
  const signedBytes = canonicalSignedPayloadBytes(payload);
  let signatureValid = false;
  try {
    signatureValid = verify(null, signedBytes, keyObject, signatureBytes);
  } catch {
    signatureValid = false;
  }
  if (!signatureValid) {
    return failure('INVALID_SIGNATURE', 'signature does not verify over the canonical payload');
  }

  const trustLevel = (resolveTrustLevel?.(payload.publicKeyHex) ?? 0) as TrustLevel;
  const allowedIntents = siteConfig.allowedIntents ?? ProposalIntent.options;
  if (!allowedIntents.includes(payload.proposal.intent)) {
    return failure(
      'INTENT_DISALLOWED',
      `intent "${payload.proposal.intent}" is not allowed by this deployment`
    );
  }
  if (
    !canPerformWithTrust(
      trustLevel,
      payload.proposal.intent,
      siteConfig.trustPolicy as TrustPolicy | undefined
    )
  ) {
    return failure(
      'INSUFFICIENT_TRUST',
      `trust level ${trustLevel} may not file intent "${payload.proposal.intent}"`
    );
  }

  const actor = resolveProposalActor(payload.proposal);
  const kind = payload.kind ?? 'proposal';
  const hasEvidence =
    payload.proposal.sources.some((source) => source.trim().length > 0) ||
    (typeof payload.proposal.evidencePassage === 'string' &&
      payload.proposal.evidencePassage.trim().length > 0);
  if (
    kind === 'comment' &&
    actor === 'agent' &&
    !hasEvidence &&
    !siteConfig.allowUnbackedAgentComments
  ) {
    return failure(
      'AGENT_COMMENTS_DISABLED',
      'unbacked agent comments are disabled by this deployment'
    );
  }
  if (kind === 'proposal' && actor === 'agent' && !hasEvidence) {
    return failure(
      'AGENT_SOURCE_REQUIRED',
      'agent proposals must cite at least one source or evidence passage'
    );
  }

  for (const [nonceKey, expiresAt] of activeState.nonces) {
    if (expiresAt <= nowMs) activeState.nonces.delete(nonceKey);
  }
  for (const [digestKey, expiresAt] of activeState.powDigests) {
    if (expiresAt <= nowMs) activeState.powDigests.delete(digestKey);
  }
  const nonceKey = `${payload.publicKeyHex}:${payload.nonce}`;
  if (activeState.nonces.has(nonceKey)) {
    return failure('REPLAY_NONCE', 'nonce has already been used by this key');
  }
  const powDigest = submission.pow.digestHex.toLowerCase();
  if (activeState.powDigests.has(powDigest)) {
    return failure('REPLAY_POW', 'proof-of-work digest has already been used');
  }

  const canonicalPayloadHash = hashSignedPayload(payload);
  const minDifficultyBits = siteConfig.pow?.difficultyBits ?? DEFAULT_POW_DIFFICULTY_BITS;
  const powCheck = verifyPowSolution(
    submission.pow,
    {
      deploymentId: payload.deploymentId,
      publicKeyHex: payload.publicKeyHex,
      canonicalPayloadHash,
      minDifficultyBits
    },
    nowMs
  );
  if (!powCheck.ok) {
    return failure(powCheck.code, powCheck.reason);
  }

  const body = [
    payload.proposal.reason,
    payload.proposal.evidencePassage ?? '',
    payload.proposal.comment ?? ''
  ]
    .join(' ')
    .trim();
  const abuse = checkSubmissionAbuse({
    ...(payload.honeypot !== undefined ? { honeypot: payload.honeypot } : {}),
    body,
    recentBodies: activeState.recentBodies
  });
  if (!abuse.ok) {
    return failure('ABUSE_DETECTED', abuse.reason ?? 'submission rejected by abuse checks');
  }

  const budgetCheck = activeState.budget.check(payload.publicKeyHex, nowMs);
  if (!budgetCheck.allowed) {
    return failure(
      budgetCheck.code ?? 'RATE_LIMITED_KEY',
      budgetCheck.reason ?? 'posting budget exceeded',
      { retryAfterMs: Math.max(0, budgetCheck.resetAt - nowMs) }
    );
  }

  const nonceExpiry = timestampMs + maxAgeMs + 1;
  const powExpiry = Date.parse(submission.pow.challenge.expiresAt) + 1;
  activeState.nonces.set(nonceKey, nonceExpiry);
  activeState.powDigests.set(powDigest, powExpiry);
  const normalisedBody = body.toLowerCase().replace(/\s+/g, ' ').trim();
  activeState.recentBodies.push(normalisedBody);
  if (activeState.recentBodies.length > 500) {
    activeState.recentBodies.splice(0, activeState.recentBodies.length - 500);
  }

  const holdUntilMs = computeHoldUntil(nowMs, trustLevel, holdWindowPolicyFromConfig(siteConfig));
  const status: 'held' | 'submitted' = holdUntilMs > nowMs ? 'held' : 'submitted';
  const holdUntil = new Date(holdUntilMs).toISOString();
  const seq = activeState.ledger.length + 1;
  const prevHash =
    activeState.ledger.length === 0
      ? 'genesis'
      : activeState.ledger[activeState.ledger.length - 1]!.hash;
  const entryWithoutHash: Omit<IntakeLedgerEntry, 'hash'> = {
    seq,
    submitted_at: new Date(nowMs).toISOString(),
    proposal_id: payload.proposal.id,
    proposal_kind: kind,
    target: { kind: payload.proposal.target.kind, id: payload.proposal.target.id },
    intent: payload.proposal.intent,
    actor,
    ...(payload.proposal.agent_client !== undefined
      ? { agent_client: payload.proposal.agent_client }
      : {}),
    public_key_hex: payload.publicKeyHex,
    canonical_payload_hash: canonicalPayloadHash,
    pow_digest: powDigest,
    trust_level: trustLevel,
    status,
    hold_until: holdUntil,
    prev_hash: prevHash
  };
  const hash = createHash('sha256')
    .update(JSON.stringify(project(entryWithoutHash)))
    .digest('hex');
  const entry: IntakeLedgerEntry = { ...entryWithoutHash, hash };
  activeState.ledger.push(entry);

  return {
    ok: true,
    proposalId: payload.proposal.id,
    chainHash: entry.hash,
    status,
    holdUntil,
    holdUntilMs,
    budgetRemaining: {
      key: budgetCheck.keyRemaining,
      global: budgetCheck.globalRemaining,
      remaining: budgetCheck.remaining
    },
    actor,
    trustLevel,
    canonicalPayloadHash
  };
}

export interface AgoraChallengeInput {
  readonly publicKeyHex: string;
  readonly canonicalPayloadHash: string;
  readonly deploymentId?: string;
  readonly difficultyBits?: number;
  readonly ttlMs?: number;
  readonly expiresAt?: string;
  readonly nowMs?: number;
  readonly salt?: string;
}

export interface AgoraIntakeHandler {
  submit(rawRequest: unknown, nowMs?: number): AgoraSubmissionResult;
  getManifest(): AgoraDiscoveryManifest;
  createChallenge(input: AgoraChallengeInput): PowChallenge;
  getLedger(): IntakeLedgerEntry[];
  verifyLedger(): IntakeLedgerVerification;
}

export function createAgoraIntakeHandler(config: AgoraIntakeConfig): AgoraIntakeHandler {
  const state = createAgoraIntakeState(config);
  const { siteConfig } = resolveIntakeConfig(config);
  return Object.freeze({
    submit(rawRequest: unknown, nowMs?: number): AgoraSubmissionResult {
      return handleAgoraSubmission(rawRequest, config, state, nowMs);
    },
    getManifest(): AgoraDiscoveryManifest {
      return buildAgoraDiscoveryManifest(siteConfig, {
        deploymentId: siteConfig.deploymentId ?? 'default'
      });
    },
    createChallenge(input: AgoraChallengeInput): PowChallenge {
      if (
        input.deploymentId !== undefined &&
        siteConfig.deploymentId !== undefined &&
        input.deploymentId !== siteConfig.deploymentId
      ) {
        throw new Error('createChallenge: deploymentId does not match the configured deployment');
      }
      const deploymentId = input.deploymentId ?? siteConfig.deploymentId ?? 'default';
      return createPowChallenge({
        deploymentId,
        publicKeyHex: input.publicKeyHex,
        canonicalPayloadHash: input.canonicalPayloadHash,
        difficultyBits:
          input.difficultyBits ?? siteConfig.pow?.difficultyBits ?? DEFAULT_POW_DIFFICULTY_BITS,
        ...(input.ttlMs !== undefined
          ? { ttlMs: input.ttlMs }
          : { ttlMs: siteConfig.pow?.challengeTtlMs ?? DEFAULT_POW_TTL_MS }),
        ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
        ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {}),
        ...(input.salt !== undefined ? { salt: input.salt } : {})
      });
    },
    getLedger(): IntakeLedgerEntry[] {
      return [...state.ledger];
    },
    verifyLedger(): IntakeLedgerVerification {
      return verifyIntakeLedger(state.ledger);
    }
  });
}

// ---------------------------------------------------------------------------
// Network discovery and submission
// ---------------------------------------------------------------------------

export async function discoverAgoraManifest(
  targetUrl: string,
  opts?: { fetchImpl?: typeof fetch }
): Promise<AgoraDiscoveryManifest> {
  if (typeof targetUrl !== 'string' || targetUrl.trim().length === 0) {
    throw new Error('discoverAgoraManifest: target URL is empty');
  }
  let base: URL;
  try {
    base = new URL(targetUrl.trim());
  } catch {
    throw new Error(`discoverAgoraManifest: invalid URL "${targetUrl}"`);
  }
  if (base.protocol !== 'http:' && base.protocol !== 'https:') {
    throw new Error('discoverAgoraManifest: target URL must use http or https');
  }
  const manifestUrl =
    base.pathname.endsWith(AGORA_WELL_KNOWN_PATH) || base.pathname.endsWith('.json')
      ? base
      : new URL(AGORA_WELL_KNOWN_PATH, base.origin);
  const fetchImpl = opts?.fetchImpl ?? fetch;
  const response = await fetchImpl(manifestUrl.toString(), {
    method: 'GET',
    headers: { accept: 'application/json' }
  });
  if (!response.ok) {
    throw new Error(
      `discoverAgoraManifest: HTTP ${response.status} fetching ${manifestUrl.toString()}`
    );
  }
  const body = (await response.json()) as unknown;
  return AgoraDiscoveryManifestSchema.parse(body);
}

export async function submitAgoraProposalToEndpoint(
  endpointUrl: string,
  submission: SignedAgentSubmission,
  opts?: { fetchImpl?: typeof fetch }
): Promise<Record<string, unknown>> {
  let endpoint: URL;
  try {
    endpoint = new URL(endpointUrl);
  } catch {
    throw new Error(`submitAgoraProposalToEndpoint: invalid endpoint URL "${endpointUrl}"`);
  }
  if (endpoint.protocol !== 'http:' && endpoint.protocol !== 'https:') {
    throw new Error('submitAgoraProposalToEndpoint: endpoint URL must use http or https');
  }
  const fetchImpl = opts?.fetchImpl ?? fetch;
  const response = await fetchImpl(endpointUrl, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json'
    },
    body: JSON.stringify(submission)
  });
  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch {
    if (!response.ok) {
      return {
        ok: false,
        code: `HTTP_${response.status}`,
        reason: `endpoint returned HTTP ${response.status}`
      };
    }
    throw new Error('submitAgoraProposalToEndpoint: response is not valid JSON');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('submitAgoraProposalToEndpoint: response must be a JSON object');
  }
  return parsed as Record<string, unknown>;
}
