/**
 * studies/instrument.ts: a pre-registered survey instrument, frozen by hash.
 *
 * An instrument is plain data: its questions, its design type and the
 * exclusion rules that will be applied to its answers. Freezing computes a
 * SHA-256 hash over the canonical projection of the whole instrument, so a
 * later change to any wording, option or exclusion rule breaks verification.
 * Nothing here knows about a database, a country or a transport: the caller
 * owns storage, this module owns the shape and the fingerprint.
 */
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { project } from '../kernel/canonical.ts';
import { slug } from '../kernel/envelope.ts';

export const StudyDesignType = z.enum([
  'cross-sectional-online',
  'repeated-cross-sectional-online',
  'allocation-online',
  'panel-longitudinal',
  'inter-annotator'
]);

export type StudyDesignType = z.infer<typeof StudyDesignType>;

export const StudyQuestionType = z.enum(['single-choice', 'multi-choice', 'scale', 'allocation', 'text']);

export type StudyQuestionType = z.infer<typeof StudyQuestionType>;

const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'date must be YYYY-MM-DD')
  .refine((value) => {
    const [year, month, day] = value.split('-').map(Number);
    if (month < 1 || month > 12 || day < 1 || day > 31) return false;
    const date = new Date(Date.UTC(year, month - 1, day));
    return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
  }, 'date must be a real calendar date');

export const StudyQuestionSchema = z.strictObject({
  id: slug,
  prompt: z.string().min(3),
  type: StudyQuestionType,
  options: z.array(z.string().min(1)).optional(),
  min: z.number().optional(),
  max: z.number().optional(),
  required: z.boolean().default(true)
});

export type StudyQuestion = z.infer<typeof StudyQuestionSchema>;

export const StudyAttentionCheckSchema = z.strictObject({
  questionId: z.string().min(1),
  expectedValue: z.string().min(1)
});

export type StudyAttentionCheck = z.infer<typeof StudyAttentionCheckSchema>;

export const StudyExclusionRulesSchema = z.strictObject({
  minDurationSeconds: z.number().nonnegative().optional(),
  requireComplete: z.boolean().default(true),
  dropDuplicates: z.boolean().default(true),
  attentionCheck: StudyAttentionCheckSchema.optional()
});

export type StudyExclusionRules = z.infer<typeof StudyExclusionRulesSchema>;

export const StudyInstrumentSchema = z.strictObject({
  id: slug,
  version: z.string().min(1),
  title: z.string().min(3),
  design_type: StudyDesignType,
  published_at: isoDate,
  questions: z.array(StudyQuestionSchema).min(1),
  exclusions: StudyExclusionRulesSchema.default({ requireComplete: true, dropDuplicates: true }),
  allocationTotal: z.number().nonnegative().optional(),
  notes: z.string().optional()
});

export type StudyInstrument = z.infer<typeof StudyInstrumentSchema>;

export interface FrozenInstrument {
  instrument: StudyInstrument;
  hash: string;
  frozenAt: string;
}

/** SHA-256 hex over the canonical projection of an instrument. */
export function instrumentHash(instrument: StudyInstrument): string {
  return createHash('sha256').update(JSON.stringify(project(instrument))).digest('hex');
}

/**
 * Freeze an instrument: validate it against the schema (applying defaults),
 * stamp the canonical hash and the freezing time. The returned instrument is
 * the parsed form, so defaults are explicit in the stored copy.
 */
export function freezeInstrument(instrument: StudyInstrument, frozenAt?: string): FrozenInstrument {
  const parsed = StudyInstrumentSchema.parse(instrument);
  return {
    instrument: parsed,
    hash: instrumentHash(parsed),
    frozenAt: frozenAt ?? new Date().toISOString()
  };
}

/**
 * True exactly when the instrument still hashes to the recorded hash. Any
 * post-hoc change to a prompt, an option or an exclusion rule fails here.
 */
export function verifyFrozenInstrument(frozen: FrozenInstrument): boolean {
  if (!frozen || typeof frozen.hash !== 'string' || !/^[0-9a-f]{64}$/.test(frozen.hash)) return false;
  try {
    return instrumentHash(frozen.instrument) === frozen.hash;
  } catch {
    return false;
  }
}
