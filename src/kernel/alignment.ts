/**
 * kernel/alignment.ts: the alignment record and its checks.
 *
 * An alignment record is a model's or reader's slot-by-slot reading of one
 * source capture against one canonical record. It lives outside `data/*.yaml`
 * and is validated by `AlignmentRecordSchema`. Every span the model quotes is
 * checked against the captured bytes before it is trusted.
 *
 * No module state, no filesystem or crypto imports: only zod and the kernel
 * bridge.
 */

import { z } from 'zod';
import {
  assertShadowParity,
  isShadowMode,
  rustCheckAlignmentSpan,
  rustDeriveRecordVerdict,
  useRustBackend
} from './bridge.ts';

export const ALIGNMENT_VERDICTS = ['supported', 'partly', 'contradicted', 'not-stated', 'unreadable'] as const;
export type AlignmentVerdict = (typeof ALIGNMENT_VERDICTS)[number];

export interface AlignmentSlot {
  slot: string;
  sentence: string;
  value: string;
}

export interface AlignmentSpan {
  quote: string;
  startByte: number;
  endByte: number;
  page?: number;
  pageEnd?: number;
  startLine?: number;
  endLine?: number;
}

export interface SlotAlignmentResult {
  slot: string;
  verdict: AlignmentVerdict;
  span?: AlignmentSpan;
  probability?: number;
  confidence?: number;
  flag?: string;
}

export interface AlignmentRecord {
  id: string;
  record: { kind: string; id: string };
  sourceId: string;
  captureHash: string;
  datasetHash: string;
  modelId: string;
  modelFamily?: string;
  rubricHash: string;
  evaluatedAt: string;
  verdict: AlignmentVerdict;
  slots: SlotAlignmentResult[];
  disagreement?: boolean;
  policyRoute?: 'auto-accept' | 'desk' | 'reject';
}

export const AlignmentVerdictSchema = z.enum(ALIGNMENT_VERDICTS);

export const AlignmentSlotSchema = z.strictObject({
  slot: z.string(),
  sentence: z.string(),
  value: z.string()
});

const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const EVALUATED_AT_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

export const AlignmentSpanSchema = z
  .strictObject({
    quote: z.string(),
    startByte: z.number().int().min(0),
    endByte: z.number().int().min(0),
    page: z.number().int().min(1).optional(),
    pageEnd: z.number().int().min(1).optional(),
    startLine: z.number().int().min(1).optional(),
    endLine: z.number().int().min(1).optional()
  })
  .refine((span) => span.endByte >= span.startByte, {
    message: 'endByte must be greater than or equal to startByte',
    path: ['endByte']
  })
  .refine((span) => span.pageEnd === undefined || span.page === undefined || span.pageEnd >= span.page, {
    message: 'pageEnd must be greater than or equal to page',
    path: ['pageEnd']
  })
  .refine((span) => span.endLine === undefined || span.startLine === undefined || span.endLine >= span.startLine, {
    message: 'endLine must be greater than or equal to startLine',
    path: ['endLine']
  });

export const SlotAlignmentResultSchema = z.strictObject({
  slot: z.string(),
  verdict: AlignmentVerdictSchema,
  span: AlignmentSpanSchema.optional(),
  probability: z.number().min(0).max(1).optional(),
  confidence: z.number().min(0).max(1).optional(),
  flag: z.string().optional()
});

export const AlignmentRecordSchema = z.strictObject({
  id: z.string(),
  record: z.strictObject({
    kind: z.string(),
    id: z.string()
  }),
  sourceId: z.string(),
  captureHash: z.string().regex(SHA256_PATTERN, 'captureHash must be a 64-character lowercase hex SHA-256'),
  datasetHash: z.string().regex(SHA256_PATTERN, 'datasetHash must be a 64-character lowercase hex SHA-256'),
  modelId: z.string(),
  modelFamily: z.string().optional(),
  rubricHash: z.string().regex(SHA256_PATTERN, 'rubricHash must be a 64-character lowercase hex SHA-256'),
  evaluatedAt: z
    .string()
    .regex(EVALUATED_AT_PATTERN, 'evaluatedAt must be an ISO-8601 UTC timestamp'),
  verdict: AlignmentVerdictSchema,
  slots: z.array(SlotAlignmentResultSchema),
  disagreement: z.boolean().optional(),
  policyRoute: z.enum(['auto-accept', 'desk', 'reject']).optional()
});

export type SpanCheckIssueCode =
  | 'missing-quote'
  | 'invalid-range'
  | 'out-of-bounds'
  | 'span-mismatch'
  | 'quote-not-found';

export interface SpanCheckIssue {
  slot: string;
  code: SpanCheckIssueCode;
  message: string;
}

export interface SpanCheckResult {
  ok: boolean;
  issues: SpanCheckIssue[];
}

export interface CheckableAlignmentSpan {
  quote: string;
  startByte?: number;
  endByte?: number;
}

export interface CheckableSlotAlignment {
  slot: string;
  span?: CheckableAlignmentSpan;
}

export interface CheckableAlignmentLine {
  slots: readonly CheckableSlotAlignment[];
}

function deriveRecordVerdictTs(slots: readonly Pick<SlotAlignmentResult, 'verdict'>[]): AlignmentVerdict {
  if (slots.length === 0) return 'unreadable';
  if (slots.some((s) => s.verdict === 'contradicted')) return 'contradicted';
  if (slots.every((s) => s.verdict === 'unreadable')) return 'unreadable';
  if (slots.every((s) => s.verdict === 'supported')) return 'supported';
  if (slots.some((s) => s.verdict === 'supported' || s.verdict === 'partly')) return 'partly';
  return 'not-stated';
}

/**
 * The overall verdict a slot list carries, in five steps:
 * zero slots or all unreadable is unreadable, any contradiction dominates,
 * all supported is supported, any support or partial support is partly,
 * and otherwise the slots say nothing stated.
 */
export function deriveRecordVerdict(slots: readonly Pick<SlotAlignmentResult, 'verdict'>[]): AlignmentVerdict {
  if (useRustBackend()) {
    const rust = rustDeriveRecordVerdict(slots);
    if (rust !== null) {
      if (isShadowMode()) assertShadowParity('alignment.deriveRecordVerdict', rust, deriveRecordVerdictTs(slots));
      return rust;
    }
  }
  return deriveRecordVerdictTs(slots);
}

function containsBytes(haystack: Uint8Array, needle: Uint8Array): boolean {
  if (needle.length === 0) return true;
  const limit = haystack.length - needle.length;
  outer: for (let start = 0; start <= limit; start++) {
    for (let offset = 0; offset < needle.length; offset++) {
      if (haystack[start + offset] !== needle[offset]) continue outer;
    }
    return true;
  }
  return false;
}

function checkAlignmentSpanTs(line: CheckableAlignmentLine, bytes: Uint8Array): SpanCheckResult {
  const encoder = new TextEncoder();
  const issues: SpanCheckIssue[] = [];
  for (const slot of line.slots) {
    const span = slot.span;
    if (span === undefined) continue;
    if (span.quote.length === 0) {
      issues.push({
        slot: slot.slot,
        code: 'missing-quote',
        message: `slot "${slot.slot}": span quote must be non-empty`
      });
      continue;
    }
    const quoteBytes = encoder.encode(span.quote);
    const { startByte, endByte } = span;
    if (startByte === undefined && endByte === undefined) {
      if (!containsBytes(bytes, quoteBytes)) {
        issues.push({
          slot: slot.slot,
          code: 'quote-not-found',
          message: `slot "${slot.slot}": quoted span not found in capture bytes`
        });
      }
      continue;
    }
    if (
      startByte === undefined ||
      endByte === undefined ||
      typeof startByte !== 'number' ||
      typeof endByte !== 'number' ||
      !Number.isInteger(startByte) ||
      !Number.isInteger(endByte) ||
      startByte < 0 ||
      endByte < startByte
    ) {
      issues.push({
        slot: slot.slot,
        code: 'invalid-range',
        message: `slot "${slot.slot}": invalid byte range [${String(startByte)}, ${String(endByte)})`
      });
      continue;
    }
    if (endByte > bytes.length) {
      issues.push({
        slot: slot.slot,
        code: 'out-of-bounds',
        message: `slot "${slot.slot}": byte range [${startByte}, ${endByte}) exceeds capture length ${bytes.length}`
      });
      continue;
    }
    const actual = bytes.subarray(startByte, endByte);
    let matches = actual.length === quoteBytes.length;
    if (matches) {
      for (let i = 0; i < quoteBytes.length; i++) {
        if (actual[i] !== quoteBytes[i]) {
          matches = false;
          break;
        }
      }
    }
    if (!matches) {
      issues.push({
        slot: slot.slot,
        code: 'span-mismatch',
        message: `slot "${slot.slot}": quoted span does not match capture bytes at [${startByte}, ${endByte})`
      });
    }
  }
  return { ok: issues.length === 0, issues };
}

/**
 * Check every span in one alignment line against the captured source bytes.
 * A string capture is UTF-8 encoded; Uint8Array captures (including Buffer)
 * are read as-is. A span with neither byte range searches for its quote.
 */
export function checkAlignmentSpan(
  line: CheckableAlignmentLine,
  capture: Uint8Array | string
): SpanCheckResult {
  const bytes = typeof capture === 'string' ? new TextEncoder().encode(capture) : capture;
  if (useRustBackend()) {
    const rust = rustCheckAlignmentSpan(line, bytes);
    if (rust !== null) {
      if (isShadowMode()) {
        assertShadowParity('alignment.checkAlignmentSpan', rust, checkAlignmentSpanTs(line, bytes));
      }
      return rust;
    }
  }
  return checkAlignmentSpanTs(line, bytes);
}

function trimmedString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function withoutTrailingPeriod(text: string): string {
  return text.replace(/\.+$/, '');
}

function finalizeSentence(core: string): string {
  return `${withoutTrailingPeriod(core)}.`;
}

function prose(value: string): string {
  return withoutTrailingPeriod(value);
}

function nestedRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function numberText(value: unknown): string | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : undefined;
}

function stringParts(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const parts: string[] = [];
  for (const item of value) {
    const text = trimmedString(item);
    if (text !== undefined) parts.push(text);
  }
  return parts;
}

/**
 * The deterministic plain-English atomic slots a built-in atlas record
 * presents to a model or reader. Fields absent or blank are omitted, values
 * keep their trimmed text, and prose sentences drop any trailing period from
 * the value before the one sentence period is added back.
 */
export function defaultSlotsForKind(
  kind: string,
  record: Readonly<Record<string, unknown>>
): AlignmentSlot[] {
  const out: AlignmentSlot[] = [];
  const addString = (slot: string, raw: unknown, make: (clean: string) => string): void => {
    const value = trimmedString(raw);
    if (value === undefined) return;
    out.push({ slot, sentence: finalizeSentence(make(prose(value))), value });
  };
  const addAttribution = (): void => {
    const value = trimmedString(record.attributed_to);
    if (value === undefined) return;
    out.push({
      slot: 'attribution',
      sentence: finalizeSentence(`Claim is attributed to ${prose(value)}`),
      value
    });
  };

  switch (kind) {
    case 'position': {
      addString('holder', record.holder, (value) => `Holder is ${value}`);
      addString('role', record.role, (value) => `Role is ${value}`);
      const constituency = nestedRecord(record.constituency);
      if (constituency !== undefined) {
        const value = trimmedString(constituency.name_en) ?? trimmedString(constituency.id);
        if (value !== undefined) {
          out.push({
            slot: 'constituency',
            sentence: finalizeSentence(`Constituency is ${prose(value)}`),
            value
          });
        }
      }
      addString('institution', record.institution, (value) => `Institution is ${value}`);
      addString('start', record.start, (value) => `Start date is ${value}`);
      addString('end', record.end, (value) => `End date is ${value}`);
      if (record.acting === true) {
        out.push({ slot: 'acting', sentence: 'Appointment is acting.', value: 'true' });
      }
      addAttribution();
      break;
    }
    case 'relationship': {
      const from = trimmedString(record.from);
      const to = trimmedString(record.to);
      if (from !== undefined && to !== undefined) {
        out.push({
          slot: 'parties',
          sentence: finalizeSentence(`Relationship connects ${prose(from)} and ${prose(to)}`),
          value: `${from} -> ${to}`
        });
      }
      addString('predicate', record.type, (value) => `Relationship type is ${value}`);
      addString('subtype', record.subtype, (value) => `Relationship qualifier is ${value}`);
      addString('description', record.description, (value) => `Description: ${value}`);
      addString('start', record.start, (value) => `Start date is ${value}`);
      addString('end', record.end, (value) => `End date is ${value}`);
      const finance = nestedRecord(record.finance);
      if (finance !== undefined) {
        const amount = numberText(finance.amount);
        if (amount !== undefined) {
          out.push({
            slot: 'value',
            sentence: finalizeSentence(`Finance amount is ${amount}`),
            value: amount
          });
        }
        addString('currency', finance.currency, (value) => `Finance currency is ${value}`);
        const year = numberText(finance.year);
        if (year !== undefined) {
          out.push({
            slot: 'date',
            sentence: finalizeSentence(`Finance year is ${year}`),
            value: year
          });
        }
      }
      const equity = nestedRecord(record.equity);
      if (equity !== undefined) {
        const pct = numberText(equity.pct);
        if (pct !== undefined) {
          out.push({
            slot: 'equity',
            sentence: finalizeSentence(`Equity stake is ${pct}%`),
            value: `${pct}%`
          });
        }
      }
      addAttribution();
      break;
    }
    case 'event': {
      addString('date', record.date, (value) => `Event date is ${value}`);
      addString('end', record.date_end, (value) => `Event end date is ${value}`);
      addString('title', record.title_en, (value) => `Event title is ${value}`);
      addString('category', record.category, (value) => `Event category is ${value}`);
      addString('claim', record.summary, (value) => `Event summary: ${value}`);
      const actors = stringParts(record.actors);
      if (actors.length > 0) {
        out.push({
          slot: 'parties',
          sentence: finalizeSentence(`Actors involved: ${actors.map(prose).join(', ')}`),
          value: actors.join(', ')
        });
      }
      const institutions = stringParts(record.institutions);
      if (institutions.length > 0) {
        out.push({
          slot: 'institution',
          sentence: finalizeSentence(`Institutions involved: ${institutions.map(prose).join(', ')}`),
          value: institutions.join(', ')
        });
      }
      addAttribution();
      break;
    }
    case 'contract': {
      addString('title', record.title_en, (value) => `Contract title is ${value}`);
      addString('institution', record.institution, (value) => `Buying institution is ${value}`);
      addString('kind', record.kind, (value) => `Contract kind is ${value}`);
      addString('status', record.status, (value) => `Contract status is ${value}`);
      addString('parties', record.winner, (value) => `Contract winner is ${value}`);
      const award = nestedRecord(record.award);
      if (award !== undefined) {
        addString('value', award.value, (value) => `Award value is ${value}`);
        addString('currency', award.currency, (value) => `Award currency is ${value}`);
        const year = numberText(award.year);
        if (year !== undefined) {
          out.push({
            slot: 'date',
            sentence: finalizeSentence(`Award year is ${year}`),
            value: year
          });
        }
      }
      addString('start', record.start, (value) => `Start date is ${value}`);
      addString('end', record.end, (value) => `End date is ${value}`);
      addAttribution();
      break;
    }
    case 'person': {
      addString('name', record.name_en, (value) => `Person name is ${value}`);
      addString('start', record.birth, (value) => `Date of birth is ${value}`);
      addString('end', record.death, (value) => `Date of death is ${value}`);
      addString('birthplace', record.birthplace, (value) => `Place of birth is ${value}`);
      const nationality = stringParts(record.nationality);
      if (nationality.length > 0) {
        out.push({
          slot: 'nationality',
          sentence: finalizeSentence(`Nationality: ${nationality.map(prose).join(', ')}`),
          value: nationality.join(', ')
        });
      }
      addString('role', record.tagline, (value) => `Identification: ${value}`);
      addString('claim', record.summary, (value) => `Summary: ${value}`);
      addAttribution();
      break;
    }
    case 'world-claim': {
      addString('institution', record.entity, (value) => `Subject entity is ${value}`);
      addString('claim', record.claim, (value) => `Claim: ${value}`);
      addString('assessment', record.assessment, (value) => `Assessment: ${value}`);
      addAttribution();
      break;
    }
    default:
      return [];
  }
  return out;
}
