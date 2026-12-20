/**
 * agora/governance.ts: mode gate, trust policy, rate limiting, abuse checks,
 * and applying an accepted proposal to a record file.
 *
 * An optional, zero-database layer a deployment may opt into. The mode gate
 * decides what a deployment serves at all; the trust policy decides who may
 * file what; the rate limiter and the abuse checks are local defences that
 * keep state only inside a closure the caller owns.
 */

import { createHash, randomBytes } from 'node:crypto';
import type { Engine } from '../engine.ts';
import type { FieldChange, ProposalIntentValue } from './register.ts';

// ---------------------------------------------------------------------------
// The mode gate
// ---------------------------------------------------------------------------

export type CommunityMode = 'off' | 'read-only' | 'beta' | 'open';

export type CommunityAction = 'read' | 'propose' | 'review' | 'moderate';

/**
 * What a mode permits. 'off' permits nothing. 'read-only' permits reads and
 * nothing else. 'beta' and 'open' permit every action.
 */
export function isModeAllowed(mode: CommunityMode, action: CommunityAction): boolean {
  switch (mode) {
    case 'off':
      return false;
    case 'read-only':
      return action === 'read';
    case 'beta':
    case 'open':
      return true;
  }
}

// ---------------------------------------------------------------------------
// The trust policy
// ---------------------------------------------------------------------------

export type TrustLevel = 0 | 1 | 2 | 3;

/**
 * Minimum trust level per intent. A policy may be given as a plain partial
 * record keyed by intent, or nested under `minByIntent` (the alias
 * `minTrustByIntent` is read too). Intents a policy does not name fall back
 * to DEFAULT_TRUST_POLICY.
 *
 * Level 3 is manual-only: no automatic rule in this layer grants it. A
 * caller that holds a level 3 identity by some manual process passes every
 * threshold here, because every default threshold is at most 2.
 */
export type TrustPolicy = Partial<Record<ProposalIntentValue, TrustLevel>> & {
  readonly minByIntent?: Partial<Record<ProposalIntentValue, TrustLevel>>;
  readonly minTrustByIntent?: Partial<Record<ProposalIntentValue, TrustLevel>>;
};

export const DEFAULT_TRUST_POLICY: Readonly<Record<ProposalIntentValue, TrustLevel>> =
  Object.freeze({
    erratum: 0,
    supersede: 0,
    dispute: 0,
    'add-source': 0,
    regrade: 2,
    'add-record': 2,
    'resolve-dispute': 2
  });

export function canPerformWithTrust(
  level: TrustLevel,
  intent: ProposalIntentValue,
  policy?: TrustPolicy
): boolean {
  const required =
    policy?.minByIntent?.[intent] ??
    policy?.minTrustByIntent?.[intent] ??
    policy?.[intent] ??
    DEFAULT_TRUST_POLICY[intent];
  return level >= required;
}

/** Alias for canPerformWithTrust. */
export const meetsTrust = canPerformWithTrust;

// ---------------------------------------------------------------------------
// Rate limiting
// ---------------------------------------------------------------------------

export interface RateLimiterLimits {
  windowMs: number;
  max: number;
}

export interface RateLimitCheck {
  allowed: boolean;
  remaining: number;
  resetAt: number;
}

export interface RateLimiter {
  check(key: string, nowMs?: number): RateLimitCheck;
}

/**
 * A sliding-window rate limiter. Timestamps live in a closure the caller
 * creates, never in module state, so two limiters (or two deployments in one
 * process) never share a bucket. Each allowed check consumes one slot in
 * its key's window.
 */
export function createRateLimiter(limits: RateLimiterLimits): RateLimiter {
  if (!Number.isFinite(limits.windowMs) || limits.windowMs <= 0) {
    throw new Error('rate limiter: windowMs must be a positive number');
  }
  if (!Number.isInteger(limits.max) || limits.max < 1) {
    throw new Error('rate limiter: max must be a positive integer');
  }
  const { windowMs, max } = limits;
  const buckets = new Map<string, number[]>();

  return Object.freeze({
    check(key: string, nowMs?: number): RateLimitCheck {
      const now = nowMs ?? Date.now();
      const cutoff = now - windowMs;
      const recent = (buckets.get(key) ?? []).filter((ts) => ts > cutoff);

      if (recent.length >= max) {
        buckets.set(key, recent);
        return { allowed: false, remaining: 0, resetAt: recent[0] + windowMs };
      }

      recent.push(now);
      buckets.set(key, recent);
      return {
        allowed: true,
        remaining: max - recent.length,
        resetAt: recent[0] + windowMs
      };
    }
  });
}

// ---------------------------------------------------------------------------
// Submission abuse checks
// ---------------------------------------------------------------------------

function normaliseBody(body: string): string {
  return body.toLowerCase().replace(/\s+/g, ' ').trim();
}

/**
 * The cheap submission screens: a filled honeypot, an empty body, or an
 * exact repeat of a recent body. Normalisation (case and whitespace) sits
 * on top of the exact check so a re-spaced repeat does not slip through.
 */
export function checkSubmissionAbuse(input: {
  honeypot?: string;
  body: string;
  recentBodies?: readonly string[];
}): { ok: boolean; reason?: string } {
  if (typeof input.honeypot === 'string' && input.honeypot.trim().length > 0) {
    return { ok: false, reason: 'honeypot filled' };
  }
  if (typeof input.body !== 'string' || input.body.trim().length === 0) {
    return { ok: false, reason: 'empty body' };
  }
  const recent = input.recentBodies ?? [];
  if (recent.includes(input.body)) {
    return { ok: false, reason: 'duplicate body' };
  }
  const normalised = normaliseBody(input.body);
  if (normalised.length > 0 && recent.some((prev) => normaliseBody(prev) === normalised)) {
    return { ok: false, reason: 'duplicate body' };
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Applying a proposal to a record file
// ---------------------------------------------------------------------------

export interface ProposalDisputeInput {
  claim: string;
  held_by: string;
  source?: string;
  assessment?: string;
  status?: 'open' | 'adopted' | 'rejected';
}

export interface ApplyProposalInput {
  target: { id: string };
  intent: string;
  changes: readonly FieldChange[];
  dispute?: ProposalDisputeInput;
}

export type ApplyProposalResult =
  | { ok: true; text: string }
  | { ok: false; stale: boolean; reason: string };

function normaliseValue(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(normaliseValue);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = normaliseValue((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

function valuesEqual(a: unknown, b: unknown): boolean {
  if (a instanceof Date || b instanceof Date) {
    const aText = a instanceof Date ? a.toISOString().slice(0, 10) : String(a);
    const bText = b instanceof Date ? b.toISOString().slice(0, 10) : String(b);
    if (aText === bText) return true;
    const aFull = a instanceof Date ? a.toISOString() : String(a);
    const bFull = b instanceof Date ? b.toISOString() : String(b);
    return aFull === bFull;
  }
  return JSON.stringify(normaliseValue(a)) === JSON.stringify(normaliseValue(b));
}

function formatValue(value: unknown): string {
  const text = JSON.stringify(normaliseValue(value)) ?? String(value);
  return text.length > 80 ? `${text.slice(0, 77)}...` : text;
}

/** Read a (possibly dotted) field path out of a parsed record. */
function readField(
  record: Record<string, unknown>,
  field: string
): { found: boolean; value: unknown } {
  let current: unknown = record;
  for (const part of field.split('.')) {
    if (Array.isArray(current)) {
      const index = Number(part);
      if (!Number.isInteger(index) || index < 0 || index >= current.length) {
        return { found: false, value: undefined };
      }
      current = current[index];
    } else if (current !== null && typeof current === 'object') {
      if (!Object.prototype.hasOwnProperty.call(current, part)) {
        return { found: false, value: undefined };
      }
      current = (current as Record<string, unknown>)[part];
    } else {
      return { found: false, value: undefined };
    }
  }
  return { found: true, value: current };
}

/** Split flow text on top-level commas, respecting quotes and nesting. */
function splitFlow(inner: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote = '';
  let start = 0;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (quote) {
      if (ch === quote && inner[i - 1] !== '\\') quote = '';
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '[' || ch === '{') {
      depth++;
    } else if (ch === ']' || ch === '}') {
      depth--;
    } else if (ch === ',' && depth === 0) {
      parts.push(inner.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = inner.slice(start).trim();
  if (tail.length > 0) parts.push(tail);
  return parts;
}

const KEY_LINE = /^([^:\s][^:]*?):(?:\s+(.*))?$/;

/** Interpret one block mapping's lines (already stripped of leading dash/indent). */
function interpretBlockMap(lines: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const line of lines) {
    const match = KEY_LINE.exec(line.trim());
    if (!match) continue;
    out[match[1].trim()] = interpretReplaced(match[2] ?? '');
  }
  return out;
}

/**
 * Interpret the serialized region a probe splice replaced, back into a
 * value. This covers the shapes a record field carries in practice:
 * quoted and plain scalars, numbers, booleans, null, flow lists and maps,
 * block lists (of scalars or of maps), and block maps. It is a reader for
 * splicer output, not a general YAML parser.
 */
function interpretReplaced(raw: string): unknown {
  const text = raw.trim();
  if (text === '') return null;
  if (text.startsWith('"')) {
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return text.slice(1, -1);
    }
  }
  if (text.startsWith("'") && text.endsWith("'") && text.length >= 2) {
    return text.slice(1, -1).replace(/''/g, "'");
  }
  if (text.startsWith('[') && text.endsWith(']')) {
    const inner = text.slice(1, -1).trim();
    return inner === '' ? [] : splitFlow(inner).map((part) => interpretReplaced(part));
  }
  if (text.startsWith('{') && text.endsWith('}')) {
    const inner = text.slice(1, -1).trim();
    const out: Record<string, unknown> = {};
    if (inner !== '') {
      for (const part of splitFlow(inner)) {
        const sep = part.indexOf(':');
        if (sep === -1) continue;
        out[part.slice(0, sep).trim()] = interpretReplaced(part.slice(sep + 1).trim());
      }
    }
    return out;
  }
  if (text.includes('\n')) {
    const lines = text.split('\n');
    const trimmed = lines.map((l) => l.trim());
    const isItem = trimmed.map((l) => l === '-' || l.startsWith('- '));
    if (isItem.some(Boolean)) {
      const groups: string[][] = [];
      for (let i = 0; i < lines.length; i++) {
        if (isItem[i]) {
          groups.push([trimmed[i] === '-' ? '' : trimmed[i].slice(2)]);
        } else if (groups.length > 0) {
          groups[groups.length - 1].push(trimmed[i]);
        }
      }
      return groups.map((group) => {
        const first = KEY_LINE.exec(group[0] ?? '');
        if (first && group.some((l) => KEY_LINE.test(l))) return interpretBlockMap(group);
        return interpretReplaced(group.join(' '));
      });
    }
    if (trimmed.every((l) => l === '' || KEY_LINE.test(l))) {
      return interpretBlockMap(trimmed.filter((l) => l !== ''));
    }
    return trimmed.filter((l) => l !== '').join('\n');
  }
  if (text === 'null' || text === '~') return null;
  if (text === 'true') return true;
  if (text === 'false') return false;
  if (/^-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(text)) return Number(text);
  return text;
}

interface ProbeResult {
  found: boolean;
  value: unknown;
  missingRecord: boolean;
}

/**
 * Read a top-level field's current value without a YAML parser of our own:
 * a probe splice sets the field to a sentinel on a copy of the text, and
 * the splice reports the region it replaced, which is the current
 * serialized value. The probe result is discarded; the caller's text is
 * never touched. A missing field is reported, not thrown.
 */
function probeField(engine: Engine, text: string, targetId: string, field: string): ProbeResult {
  try {
    const result = engine.splicer.applyEdit(text, {
      op: 'set',
      target: { id: targetId },
      field,
      value: '__agora_probe__'
    });
    return { found: true, value: interpretReplaced(result.splice.replaced), missingRecord: false };
  } catch (e) {
    const message = (e as Error).message;
    if (message.includes('no record with id')) {
      return { found: false, value: undefined, missingRecord: true };
    }
    if (message.includes('has no field')) {
      return { found: false, value: undefined, missingRecord: false };
    }
    if (message.includes('has no value to replace')) {
      return { found: true, value: null, missingRecord: false };
    }
    return { found: false, value: undefined, missingRecord: false };
  }
}

/**
 * Apply an accepted proposal to one record file.
 *
 * Every proposed `old` value is checked against the record as it stands
 * before anything is written: a mismatch means the record moved after the
 * proposal was filed, so the result is stale and nothing is applied.
 * Clean changes then go through the engine splicer one edit at a time, so
 * each change stays a single contiguous splice. For a dispute intent (or
 * when dispute details are supplied) the new reading is appended to
 * `disputes` and `verification` is set to 'disputed'.
 */
export function applyProposalToYaml(
  engine: Engine,
  fileText: string,
  proposal: ApplyProposalInput
): ApplyProposalResult {
  const targetId = proposal.target.id;

  // The record must exist. Probing its id field through the splicer proves
  // that with the real YAML parser, without importing one here.
  const idProbe = probeField(engine, fileText, targetId, 'id');
  if (idProbe.missingRecord) {
    return { ok: false, stale: false, reason: `record "${targetId}" not found` };
  }

  const probes: ProbeResult[] = [];
  for (const change of proposal.changes) {
    const topField = change.field.split('.')[0];
    const probe = probeField(engine, fileText, targetId, topField);
    probes.push(probe);
    let currentValue: unknown;
    if (change.field.includes('.')) {
      const traversed = probe.found
        ? readField({ [topField]: probe.value } as Record<string, unknown>, change.field)
        : { found: false, value: undefined };
      currentValue = traversed.found ? traversed.value : undefined;
    } else {
      currentValue = probe.found ? probe.value : undefined;
    }
    if (!valuesEqual(currentValue, change.old)) {
      return {
        ok: false,
        stale: true,
        reason:
          `stale: field "${change.field}" on "${targetId}" is ${formatValue(currentValue)}, ` +
          `not the proposed old value ${formatValue(change.old)}`
      };
    }
  }

  let text = fileText;
  try {
    for (let i = 0; i < proposal.changes.length; i++) {
      const change = proposal.changes[i];
      if (change.field.includes('.')) {
        return {
          ok: false,
          stale: false,
          reason: `nested field "${change.field}" cannot be applied with the splicer`
        };
      }
      const exists = probes[i]?.found ?? false;
      const edit = exists
        ? ({ op: 'set', target: { id: targetId }, field: change.field, value: change.new } as const)
        : ({ op: 'add-field', target: { id: targetId }, field: change.field, value: change.new } as const);
      text = engine.splicer.applyEdit(text, edit).text;
    }

    if (proposal.intent === 'dispute' || proposal.dispute !== undefined) {
      if (!proposal.dispute) {
        return { ok: false, stale: false, reason: 'a dispute proposal needs dispute details' };
      }
      const dispute = proposal.dispute;
      const entry: Record<string, unknown> = {
        claim: dispute.claim,
        held_by: dispute.held_by,
        ...(dispute.source !== undefined ? { source: dispute.source } : {}),
        ...(dispute.assessment !== undefined ? { assessment: dispute.assessment } : {}),
        status: dispute.status ?? 'open'
      };

      // Append through the splicer. Its refusal tells us which shape the
      // field is in: no list at all (add the field), or a list that is not a
      // block list of objects (set it to a one-entry list).
      try {
        text = engine.splicer.applyEdit(text, {
          op: 'append-object',
          target: { id: targetId },
          field: 'disputes',
          item: entry
        }).text;
      } catch (e) {
        const message = (e as Error).message;
        if (message.includes('has no list "disputes"')) {
          text = engine.splicer.applyEdit(text, {
            op: 'add-field',
            target: { id: targetId },
            field: 'disputes',
            value: [entry]
          }).text;
        } else if (message.includes('not a block list of objects')) {
          text = engine.splicer.applyEdit(text, {
            op: 'set',
            target: { id: targetId },
            field: 'disputes',
            value: [entry]
          }).text;
        } else {
          throw e;
        }
      }

      try {
        text = engine.splicer.applyEdit(text, {
          op: 'set',
          target: { id: targetId },
          field: 'verification',
          value: 'disputed'
        }).text;
      } catch (e) {
        const message = (e as Error).message;
        if (!message.includes('has no field "verification"')) throw e;
        text = engine.splicer.applyEdit(text, {
          op: 'add-field',
          target: { id: targetId },
          field: 'verification',
          value: 'disputed'
        }).text;
      }
    }
  } catch (e) {
    return { ok: false, stale: false, reason: (e as Error).message };
  }

  return { ok: true, text };
}

// ---------------------------------------------------------------------------
// Hold windows
// ---------------------------------------------------------------------------

export type HoldWindowPolicy = Readonly<Partial<Record<TrustLevel, number>>>;

export const DEFAULT_HOLD_WINDOW_MS: Readonly<Record<TrustLevel, number>> = Object.freeze({
  0: 86_400_000,
  1: 21_600_000,
  2: 0,
  3: 0
});

export function getHoldWindowMs(level: TrustLevel, policy?: HoldWindowPolicy): number {
  const value = policy?.[level] ?? DEFAULT_HOLD_WINDOW_MS[level];
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new Error(`hold window for trust level ${level} must be a non-negative finite number`);
  }
  return value;
}

export function computeHoldUntil(
  submittedAtMs: number,
  level: TrustLevel,
  policy?: HoldWindowPolicy
): number {
  if (!Number.isFinite(submittedAtMs)) {
    throw new Error('submittedAtMs must be a finite timestamp');
  }
  return submittedAtMs + getHoldWindowMs(level, policy);
}

export function isHoldExpired(holdUntilMs: number, nowMs: number = Date.now()): boolean {
  return nowMs >= holdUntilMs;
}

export interface HoldGateResult {
  readonly allowed: boolean;
  readonly holdUntil: number;
  readonly remainingMs: number;
  readonly code?: 'HOLD_WINDOW_ACTIVE';
  readonly reason?: string;
}

export function checkHoldWindow(
  submittedAtMs: number,
  level: TrustLevel,
  nowMs: number = Date.now(),
  policy?: HoldWindowPolicy
): HoldGateResult {
  const holdUntil = computeHoldUntil(submittedAtMs, level, policy);
  const remainingMs = Math.max(0, holdUntil - nowMs);
  if (remainingMs > 0) {
    return {
      allowed: false,
      holdUntil,
      remainingMs,
      code: 'HOLD_WINDOW_ACTIVE',
      reason: `hold window active for trust level ${level}: ${remainingMs}ms remaining`
    };
  }
  return { allowed: true, holdUntil, remainingMs: 0 };
}

export function assertCanAdvanceFromHold(
  proposal: { status: string; createdAt: string },
  level: TrustLevel,
  nowMs: number = Date.now(),
  policy?: HoldWindowPolicy
): void {
  if (proposal.status !== 'submitted') return;
  const submittedAtMs = Date.parse(proposal.createdAt);
  if (Number.isNaN(submittedAtMs)) {
    throw new Error('HOLD_WINDOW_ACTIVE: invalid createdAt');
  }
  const gate = checkHoldWindow(submittedAtMs, level, nowMs, policy);
  if (!gate.allowed) {
    throw new Error(`${gate.code ?? 'HOLD_WINDOW_ACTIVE'}: ${gate.reason ?? 'hold window active'}`);
  }
}

// ---------------------------------------------------------------------------
// Posting budgets
// ---------------------------------------------------------------------------

export interface PostingBudgetConfig {
  readonly windowMs: number;
  readonly perKeyDailyMax: number;
  readonly globalWindowMax: number;
}

export interface PostingBudgetCheck {
  readonly allowed: boolean;
  readonly keyRemaining: number;
  readonly globalRemaining: number;
  readonly remaining: number;
  readonly resetAt: number;
  readonly code?: 'RATE_LIMITED_KEY' | 'RATE_LIMITED_GLOBAL';
  readonly reason?: string;
}

export interface PostingBudget {
  check(key: string, nowMs?: number): PostingBudgetCheck;
  peek(key: string, nowMs?: number): PostingBudgetCheck;
}

export function createPostingBudget(config: PostingBudgetConfig): PostingBudget {
  if (typeof config.windowMs !== 'number' || !Number.isFinite(config.windowMs) || config.windowMs <= 0) {
    throw new Error('posting budget: windowMs must be a positive finite number');
  }
  if (!Number.isInteger(config.perKeyDailyMax) || config.perKeyDailyMax < 1) {
    throw new Error('posting budget: perKeyDailyMax must be a positive integer');
  }
  if (!Number.isInteger(config.globalWindowMax) || config.globalWindowMax < 1) {
    throw new Error('posting budget: globalWindowMax must be a positive integer');
  }
  const { windowMs, perKeyDailyMax, globalWindowMax } = config;
  const perKey = new Map<string, number[]>();
  let global: number[] = [];

  const evaluate = (key: string, nowMs: number, commit: boolean): PostingBudgetCheck => {
    const now = nowMs;
    const cutoff = now - windowMs;
    const currentKey = (perKey.get(key) ?? []).filter((ts) => ts > cutoff);
    const currentGlobal = global.filter((ts) => ts > cutoff);
    if (currentKey.length === 0) perKey.delete(key);
    else perKey.set(key, currentKey);
    global = currentGlobal;

    const keyRemainingNow = Math.max(0, perKeyDailyMax - currentKey.length);
    const globalRemainingNow = Math.max(0, globalWindowMax - currentGlobal.length);

    if (currentKey.length >= perKeyDailyMax) {
      return {
        allowed: false,
        keyRemaining: 0,
        globalRemaining: globalRemainingNow,
        remaining: 0,
        resetAt: currentKey[0]! + windowMs,
        code: 'RATE_LIMITED_KEY',
        reason: `posting budget exhausted for key: ${currentKey.length}/${perKeyDailyMax} in window`
      };
    }
    if (currentGlobal.length >= globalWindowMax) {
      return {
        allowed: false,
        keyRemaining: keyRemainingNow,
        globalRemaining: 0,
        remaining: 0,
        resetAt: currentGlobal[0]! + windowMs,
        code: 'RATE_LIMITED_GLOBAL',
        reason: `global posting budget exhausted: ${currentGlobal.length}/${globalWindowMax} in window`
      };
    }

    const oldestKey = currentKey[0] ?? now;
    const oldestGlobal = currentGlobal[0] ?? now;
    const resetAt = Math.min(oldestKey, oldestGlobal) + windowMs;

    if (!commit) {
      return {
        allowed: true,
        keyRemaining: keyRemainingNow,
        globalRemaining: globalRemainingNow,
        remaining: Math.min(keyRemainingNow, globalRemainingNow),
        resetAt
      };
    }

    currentKey.push(now);
    currentGlobal.push(now);
    perKey.set(key, currentKey);
    global = currentGlobal;
    const keyRemaining = perKeyDailyMax - currentKey.length;
    const globalRemaining = globalWindowMax - currentGlobal.length;
    return {
      allowed: true,
      keyRemaining,
      globalRemaining,
      remaining: Math.min(keyRemaining, globalRemaining),
      resetAt
    };
  };

  return Object.freeze({
    check(key: string, nowMs: number = Date.now()): PostingBudgetCheck {
      return evaluate(key, nowMs, true);
    },
    peek(key: string, nowMs: number = Date.now()): PostingBudgetCheck {
      return evaluate(key, nowMs, false);
    }
  });
}

// ---------------------------------------------------------------------------
// Proof of work (deterministic SHA-256 hashcash)
// ---------------------------------------------------------------------------

export const POW_ALGORITHM = 'sha256-hc/1' as const;
export const DEFAULT_POW_DIFFICULTY_BITS = 18;
export const DEFAULT_POW_TTL_MS = 10 * 60 * 1000;

export interface PowChallenge {
  readonly version: 'sha256-hc/1';
  readonly deploymentId: string;
  readonly publicKeyHex: string;
  readonly canonicalPayloadHash: string;
  readonly difficultyBits: number;
  readonly expiresAt: string;
  readonly salt: string;
}

export interface PowSolution {
  readonly challenge: PowChallenge;
  readonly nonce: string;
  readonly digestHex: string;
}

export interface CreatePowChallengeInput {
  readonly deploymentId: string;
  readonly publicKeyHex: string;
  readonly canonicalPayloadHash: string;
  readonly difficultyBits?: number;
  readonly ttlMs?: number;
  readonly expiresAt?: string;
  readonly nowMs?: number;
  readonly salt?: string;
}

export type PowVerifyResult =
  | { readonly ok: true; readonly digestHex: string; readonly zeroBits: number }
  | {
      readonly ok: false;
      readonly code:
        | 'POW_INVALID_CHALLENGE'
        | 'POW_INVALID_NONCE'
        | 'POW_DEPLOYMENT_MISMATCH'
        | 'POW_KEY_MISMATCH'
        | 'POW_PAYLOAD_MISMATCH'
        | 'POW_EXPIRED'
        | 'POW_DIGEST_MISMATCH'
        | 'POW_INSUFFICIENT_DIFFICULTY';
      readonly reason: string;
    };

const POW_HEX_64 = /^[0-9a-fA-F]{64}$/;
const POW_NONCE_PATTERN = /^[A-Za-z0-9._:/+-]{1,128}$/;

export function countLeadingZeroBits(digest: Uint8Array): number {
  let bits = 0;
  for (let i = 0; i < digest.length; i++) {
    const byte = digest[i] ?? 0;
    if (byte === 0) {
      bits += 8;
      continue;
    }
    let mask = 0x80;
    while (mask !== 0 && (byte & mask) === 0) {
      bits++;
      mask >>= 1;
    }
    break;
  }
  return bits;
}

export function powPreimage(challenge: PowChallenge, nonce: string): string {
  return JSON.stringify([
    challenge.version,
    challenge.deploymentId,
    challenge.publicKeyHex.toLowerCase(),
    challenge.canonicalPayloadHash.toLowerCase(),
    challenge.expiresAt,
    challenge.difficultyBits,
    challenge.salt,
    nonce
  ]);
}

export function createPowChallenge(input: CreatePowChallengeInput): PowChallenge {
  if (typeof input.deploymentId !== 'string' || input.deploymentId.trim().length === 0) {
    throw new Error('pow challenge: deploymentId must be a non-empty string');
  }
  if (typeof input.publicKeyHex !== 'string' || !POW_HEX_64.test(input.publicKeyHex)) {
    throw new Error('pow challenge: publicKeyHex must be 64 hex characters');
  }
  if (
    typeof input.canonicalPayloadHash !== 'string' ||
    !POW_HEX_64.test(input.canonicalPayloadHash)
  ) {
    throw new Error('pow challenge: canonicalPayloadHash must be 64 hex characters');
  }
  const difficultyBits = input.difficultyBits ?? DEFAULT_POW_DIFFICULTY_BITS;
  if (!Number.isInteger(difficultyBits) || difficultyBits < 0 || difficultyBits > 256) {
    throw new Error('pow challenge: difficultyBits must be an integer in [0, 256]');
  }
  const nowMs = input.nowMs ?? Date.now();
  if (!Number.isFinite(nowMs)) {
    throw new Error('pow challenge: nowMs must be a finite timestamp');
  }
  if (
    input.ttlMs !== undefined &&
    (typeof input.ttlMs !== 'number' || !Number.isFinite(input.ttlMs) || input.ttlMs <= 0)
  ) {
    throw new Error('pow challenge: ttlMs must be a positive finite number');
  }
  let expiresAt: string;
  if (input.expiresAt !== undefined) {
    if (
      typeof input.expiresAt !== 'string' ||
      input.expiresAt.length === 0 ||
      input.expiresAt.length > 64 ||
      Number.isNaN(Date.parse(input.expiresAt))
    ) {
      throw new Error('pow challenge: expiresAt must be a valid date string');
    }
    expiresAt = input.expiresAt;
  } else {
    const ttlMs = input.ttlMs ?? DEFAULT_POW_TTL_MS;
    expiresAt = new Date(nowMs + ttlMs).toISOString();
  }
  let salt: string;
  if (input.salt !== undefined) {
    if (typeof input.salt !== 'string' || input.salt.length > 128) {
      throw new Error('pow challenge: salt must be a string of at most 128 characters');
    }
    salt = input.salt;
  } else {
    salt = randomBytes(16).toString('hex');
  }
  return {
    version: POW_ALGORITHM,
    deploymentId: input.deploymentId,
    publicKeyHex: input.publicKeyHex.toLowerCase(),
    canonicalPayloadHash: input.canonicalPayloadHash.toLowerCase(),
    difficultyBits,
    expiresAt,
    salt
  };
}

export function solvePowChallenge(
  challenge: PowChallenge,
  opts?: { maxIterations?: number; startNonce?: number }
): PowSolution {
  const maxIterations = opts?.maxIterations ?? 100_000_000;
  const startNonce = opts?.startNonce ?? 0;
  if (!Number.isInteger(maxIterations) || maxIterations < 1) {
    throw new Error('pow solver: maxIterations must be a positive integer');
  }
  if (!Number.isInteger(startNonce) || startNonce < 0) {
    throw new Error('pow solver: startNonce must be a non-negative integer');
  }
  const base =
    JSON.stringify([
      challenge.version,
      challenge.deploymentId,
      challenge.publicKeyHex.toLowerCase(),
      challenge.canonicalPayloadHash.toLowerCase(),
      challenge.expiresAt,
      challenge.difficultyBits,
      challenge.salt
    ]).slice(0, -1) + ',';
  for (let i = 0; i < maxIterations; i++) {
    const nonce = String(startNonce + i);
    const digest = createHash('sha256')
      .update(`${base}${JSON.stringify(nonce)}]`, 'utf8')
      .digest();
    if (countLeadingZeroBits(digest) >= challenge.difficultyBits) {
      return { challenge, nonce, digestHex: digest.toString('hex') };
    }
  }
  throw new Error(`pow solver: no nonce found within ${maxIterations} iteration(s)`);
}

export function verifyPowSolution(
  solution: PowSolution,
  expected: {
    deploymentId: string;
    publicKeyHex: string;
    canonicalPayloadHash: string;
    minDifficultyBits: number;
  },
  nowMs: number = Date.now()
): PowVerifyResult {
  if (typeof solution !== 'object' || solution === null) {
    return { ok: false, code: 'POW_INVALID_CHALLENGE', reason: 'pow solution must be an object' };
  }
  const rawChallenge = (solution as { challenge?: unknown }).challenge;
  if (typeof rawChallenge !== 'object' || rawChallenge === null || Array.isArray(rawChallenge)) {
    return { ok: false, code: 'POW_INVALID_CHALLENGE', reason: 'pow challenge must be an object' };
  }
  const c = rawChallenge as Record<string, unknown>;
  if (c.version !== POW_ALGORITHM) {
    return { ok: false, code: 'POW_INVALID_CHALLENGE', reason: 'unsupported pow challenge version' };
  }
  if (typeof c.deploymentId !== 'string' || c.deploymentId.length === 0) {
    return { ok: false, code: 'POW_INVALID_CHALLENGE', reason: 'pow challenge deploymentId is invalid' };
  }
  if (typeof c.publicKeyHex !== 'string' || !POW_HEX_64.test(c.publicKeyHex)) {
    return { ok: false, code: 'POW_INVALID_CHALLENGE', reason: 'pow challenge publicKeyHex is invalid' };
  }
  if (typeof c.canonicalPayloadHash !== 'string' || !POW_HEX_64.test(c.canonicalPayloadHash)) {
    return {
      ok: false,
      code: 'POW_INVALID_CHALLENGE',
      reason: 'pow challenge canonicalPayloadHash is invalid'
    };
  }
  if (
    typeof c.difficultyBits !== 'number' ||
    !Number.isInteger(c.difficultyBits) ||
    c.difficultyBits < 0 ||
    c.difficultyBits > 256
  ) {
    return { ok: false, code: 'POW_INVALID_CHALLENGE', reason: 'pow challenge difficultyBits is invalid' };
  }
  if (typeof c.expiresAt !== 'string' || c.expiresAt.length === 0 || c.expiresAt.length > 64) {
    return { ok: false, code: 'POW_INVALID_CHALLENGE', reason: 'pow challenge expiresAt is invalid' };
  }
  const expiresMs = Date.parse(c.expiresAt);
  if (Number.isNaN(expiresMs)) {
    return { ok: false, code: 'POW_INVALID_CHALLENGE', reason: 'pow challenge expiresAt is not a valid date' };
  }
  if (typeof c.salt !== 'string' || c.salt.length > 128) {
    return { ok: false, code: 'POW_INVALID_CHALLENGE', reason: 'pow challenge salt is invalid' };
  }
  const challenge = rawChallenge as unknown as PowChallenge;

  const nonce = (solution as { nonce?: unknown }).nonce;
  if (typeof nonce !== 'string' || !POW_NONCE_PATTERN.test(nonce)) {
    return { ok: false, code: 'POW_INVALID_NONCE', reason: 'pow nonce must be 1-128 safe ASCII characters' };
  }
  if (challenge.deploymentId !== expected.deploymentId) {
    return { ok: false, code: 'POW_DEPLOYMENT_MISMATCH', reason: 'pow challenge deploymentId does not match' };
  }
  if (challenge.publicKeyHex.toLowerCase() !== expected.publicKeyHex.toLowerCase()) {
    return { ok: false, code: 'POW_KEY_MISMATCH', reason: 'pow challenge publicKeyHex does not match' };
  }
  if (challenge.canonicalPayloadHash.toLowerCase() !== expected.canonicalPayloadHash.toLowerCase()) {
    return { ok: false, code: 'POW_PAYLOAD_MISMATCH', reason: 'pow challenge canonicalPayloadHash does not match' };
  }
  if (expiresMs < nowMs) {
    return { ok: false, code: 'POW_EXPIRED', reason: 'pow challenge has expired' };
  }
  if (
    !Number.isInteger(expected.minDifficultyBits) ||
    expected.minDifficultyBits < 0 ||
    expected.minDifficultyBits > 256
  ) {
    return {
      ok: false,
      code: 'POW_INVALID_CHALLENGE',
      reason: 'expected minDifficultyBits must be an integer in [0, 256]'
    };
  }
  if (challenge.difficultyBits < expected.minDifficultyBits) {
    return {
      ok: false,
      code: 'POW_INSUFFICIENT_DIFFICULTY',
      reason: `pow challenge difficulty ${challenge.difficultyBits} is below required ${expected.minDifficultyBits}`
    };
  }

  const digest = createHash('sha256').update(powPreimage(challenge, nonce), 'utf8').digest();
  const computedHex = digest.toString('hex');
  const digestHex = (solution as { digestHex?: unknown }).digestHex;
  if (typeof digestHex !== 'string' || digestHex.toLowerCase() !== computedHex) {
    return {
      ok: false,
      code: 'POW_DIGEST_MISMATCH',
      reason: 'pow digest does not match the recomputed SHA-256 digest'
    };
  }
  const zeroBits = countLeadingZeroBits(digest);
  const requiredBits = Math.max(expected.minDifficultyBits, challenge.difficultyBits);
  if (zeroBits < requiredBits) {
    return {
      ok: false,
      code: 'POW_INSUFFICIENT_DIFFICULTY',
      reason: `pow digest has ${zeroBits} leading zero bits, ${requiredBits} required`
    };
  }
  return { ok: true, digestHex: computedHex, zeroBits };
}
