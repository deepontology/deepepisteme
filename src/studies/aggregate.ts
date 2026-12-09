/**
 * studies/aggregate.ts: exclusion rules, aggregation and inter-annotator
 * reliability for pre-registered online studies.
 *
 * The exclusion rules are the ones frozen into the instrument. They are
 * applied mechanically and deterministically, one reason per excluded
 * response, in a fixed order: withdrawn, too-fast, incomplete,
 * failed-attention, then duplicate (an earlier submission from the same
 * token when a later one survives). Aggregation then summarises only the
 * kept responses and reports the exclusion counts beside the results, so a
 * reader can see exactly what was set aside and why. No clock is read and no
 * randomness is used: the same responses always give the same aggregate.
 */
import type { StudyInstrument } from './instrument.ts';
import { instrumentHash } from './instrument.ts';

export interface StudyResponse {
  id: string;
  tokenHash?: string;
  submittedAt: string;
  durationSeconds?: number;
  withdrawn?: boolean;
  answers: Record<string, unknown>;
}

export const EXCLUSION_REASONS = [
  'withdrawn',
  'too-fast',
  'incomplete',
  'failed-attention',
  'duplicate'
] as const;

export type ExclusionReason = (typeof EXCLUSION_REASONS)[number];

export interface ExclusionOutcome {
  kept: StudyResponse[];
  excluded: { id: string; reason: string }[];
  counts: Record<string, number>;
}

function isAnswered(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === 'string') return value.length > 0;
  if (Array.isArray(value)) return value.length > 0;
  return true;
}

function numericAnswer(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/**
 * Apply the instrument's exclusion rules. Among responses that pass every
 * other rule, only the latest submission per tokenHash is kept when
 * dropDuplicates is true; the earlier ones are reported as 'duplicate'
 * (the ledger word for them is 'replaced'). Responses without a tokenHash
 * are never treated as duplicates of each other.
 */
export function applyExclusions(
  instrument: StudyInstrument,
  responses: readonly StudyResponse[]
): ExclusionOutcome {
  const rules = instrument.exclusions ?? { requireComplete: true, dropDuplicates: true };
  const requireComplete = rules.requireComplete !== false;
  const dropDuplicates = rules.dropDuplicates !== false;
  const attentionCheck = rules.attentionCheck;

  const reasonByIndex = new Map<number, ExclusionReason>();

  responses.forEach((response, index) => {
    if (response.withdrawn === true) {
      reasonByIndex.set(index, 'withdrawn');
      return;
    }
    if (
      rules.minDurationSeconds !== undefined &&
      response.durationSeconds !== undefined &&
      response.durationSeconds < rules.minDurationSeconds
    ) {
      reasonByIndex.set(index, 'too-fast');
      return;
    }
    if (requireComplete) {
      const missing = instrument.questions.some(
        (question) => question.required !== false && !isAnswered(response.answers[question.id])
      );
      if (missing) {
        reasonByIndex.set(index, 'incomplete');
        return;
      }
    }
    if (attentionCheck) {
      const value = response.answers[attentionCheck.questionId];
      if (value !== attentionCheck.expectedValue && String(value ?? '') !== attentionCheck.expectedValue) {
        reasonByIndex.set(index, 'failed-attention');
      }
    }
  });

  if (dropDuplicates) {
    const latestByToken = new Map<string, number>();
    responses.forEach((response, index) => {
      if (reasonByIndex.has(index) || !response.tokenHash) return;
      const current = latestByToken.get(response.tokenHash);
      if (current === undefined) {
        latestByToken.set(response.tokenHash, index);
        return;
      }
      const held = responses[current];
      const wins =
        response.submittedAt > held.submittedAt ||
        (response.submittedAt === held.submittedAt && index > current);
      if (wins) {
        reasonByIndex.set(current, 'duplicate');
        latestByToken.set(response.tokenHash, index);
      } else {
        reasonByIndex.set(index, 'duplicate');
      }
    });
  }

  const counts: Record<string, number> = {};
  for (const reason of EXCLUSION_REASONS) counts[reason] = 0;

  const kept: StudyResponse[] = [];
  const excluded: { id: string; reason: string }[] = [];
  responses.forEach((response, index) => {
    const reason = reasonByIndex.get(index);
    if (reason) {
      excluded.push({ id: response.id, reason });
      counts[reason] += 1;
    } else {
      kept.push(response);
    }
  });

  return { kept, excluded, counts };
}

export interface ChoiceQuestionAggregate {
  type: 'single-choice' | 'multi-choice';
  n: number;
  counts: Record<string, number>;
  shares: Record<string, number>;
  options: Record<string, { count: number; share: number }>;
}

export interface NumericQuestionAggregate {
  type: 'scale' | 'allocation';
  n: number;
  mean: number | null;
  median: number | null;
  min: number | null;
  max: number | null;
}

export interface TextQuestionAggregate {
  type: 'text';
  n: number;
  counts: Record<string, number>;
}

export type QuestionAggregate = ChoiceQuestionAggregate | NumericQuestionAggregate | TextQuestionAggregate;

export interface StudyAggregate {
  instrumentId: string;
  instrumentHash: string;
  n: number;
  keptCount: number;
  totalReceived: number;
  questions: Record<string, QuestionAggregate>;
  perQuestion: Record<string, QuestionAggregate>;
  exclusions: Record<string, number>;
  exclusionCounts: Record<string, number>;
  excluded: { id: string; reason: string }[];
  keptIds: string[];
}

function mean(values: readonly number[]): number {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function summarizeQuestion(
  question: StudyInstrument['questions'][number],
  kept: readonly StudyResponse[]
): QuestionAggregate {
  if (question.type === 'single-choice' || question.type === 'multi-choice') {
    const counts: Record<string, number> = {};
    for (const option of question.options ?? []) counts[option] = 0;
    let n = 0;
    for (const response of kept) {
      const answer = response.answers[question.id];
      if (question.type === 'single-choice') {
        if (typeof answer !== 'string' || answer.length === 0) continue;
        n += 1;
        counts[answer] = (counts[answer] ?? 0) + 1;
      } else {
        const selections =
          typeof answer === 'string' ? [answer] : Array.isArray(answer) ? answer : null;
        if (selections === null) continue;
        const strings = selections.filter((value): value is string => typeof value === 'string');
        n += 1;
        for (const selection of strings) counts[selection] = (counts[selection] ?? 0) + 1;
      }
    }
    const shares: Record<string, number> = {};
    const options: Record<string, { count: number; share: number }> = {};
    for (const [option, count] of Object.entries(counts)) {
      const share = n > 0 ? count / n : 0;
      shares[option] = share;
      options[option] = { count, share };
    }
    return { type: question.type, n, counts, shares, options };
  }

  if (question.type === 'scale' || question.type === 'allocation') {
    const values: number[] = [];
    for (const response of kept) {
      const value = numericAnswer(response.answers[question.id]);
      if (value !== null) values.push(value);
    }
    if (values.length === 0) {
      return { type: question.type, n: 0, mean: null, median: null, min: null, max: null };
    }
    return {
      type: question.type,
      n: values.length,
      mean: mean(values),
      median: median(values),
      min: Math.min(...values),
      max: Math.max(...values)
    };
  }

  const counts: Record<string, number> = {};
  let n = 0;
  for (const response of kept) {
    const answer = response.answers[question.id];
    if (typeof answer !== 'string' || answer.length === 0) continue;
    n += 1;
    counts[answer] = (counts[answer] ?? 0) + 1;
  }
  return { type: 'text', n, counts };
}

/**
 * Run the exclusions and summarise the kept responses question by question.
 * The instrument hash is recomputed from the instrument itself, so the
 * aggregate always names the exact wording it summarises.
 */
export function aggregateStudy(
  instrument: StudyInstrument,
  responses: readonly StudyResponse[]
): StudyAggregate {
  const { kept, excluded, counts } = applyExclusions(instrument, responses);
  const questions: Record<string, QuestionAggregate> = {};
  for (const question of instrument.questions) {
    questions[question.id] = summarizeQuestion(question, kept);
  }
  return {
    instrumentId: instrument.id,
    instrumentHash: instrumentHash(instrument),
    n: kept.length,
    keptCount: kept.length,
    totalReceived: responses.length,
    questions,
    perQuestion: questions,
    exclusions: counts,
    exclusionCounts: counts,
    excluded,
    keptIds: kept.map((response) => response.id)
  };
}

export interface CohensKappaResult {
  kappa: number;
  observedAgreement: number;
  expectedAgreement: number;
  n: number;
}

/** Cohen's kappa for two raters assigning nominal categories item by item. */
export function cohensKappa(
  raterA: readonly string[],
  raterB: readonly string[]
): CohensKappaResult {
  if (raterA.length !== raterB.length) {
    throw new Error(`cohensKappa needs equal-length rating arrays, got ${raterA.length} and ${raterB.length}`);
  }
  const n = raterA.length;
  if (n === 0) return { kappa: Number.NaN, observedAgreement: Number.NaN, expectedAgreement: Number.NaN, n: 0 };

  const categories = [...new Set([...raterA, ...raterB])].sort();
  const countsA = new Map<string, number>(categories.map((category) => [category, 0]));
  const countsB = new Map<string, number>(categories.map((category) => [category, 0]));
  let agreements = 0;
  for (let index = 0; index < n; index += 1) {
    countsA.set(raterA[index], (countsA.get(raterA[index]) ?? 0) + 1);
    countsB.set(raterB[index], (countsB.get(raterB[index]) ?? 0) + 1);
    if (raterA[index] === raterB[index]) agreements += 1;
  }

  const observedAgreement = agreements / n;
  const expectedAgreement = categories.reduce(
    (sum, category) => sum + ((countsA.get(category) ?? 0) / n) * ((countsB.get(category) ?? 0) / n),
    0
  );
  const kappa =
    expectedAgreement === 1 ? 1 : (observedAgreement - expectedAgreement) / (1 - expectedAgreement);
  return { kappa, observedAgreement, expectedAgreement, n };
}

export interface FleissKappaResult {
  kappa: number;
  observedAgreement: number;
  expectedAgreement: number;
  items: number;
  raters: number;
}

/**
 * Fleiss' kappa for several raters assigning nominal categories. Each item
 * contributes the share of agreeing rater pairs on that item, averaged over
 * items with at least two ratings; the expected agreement comes from the
 * overall category proportions. Items with fewer than two ratings carry no
 * agreement information and are left out of both counts.
 */
export function fleissKappa(ratingsByItem: readonly (readonly string[])[]): FleissKappaResult {
  const usable = ratingsByItem.filter((ratings) => ratings.length >= 2);
  const items = usable.length;
  if (items === 0) {
    return { kappa: Number.NaN, observedAgreement: Number.NaN, expectedAgreement: Number.NaN, items: 0, raters: 0 };
  }

  const categories = [...new Set(usable.flatMap((ratings) => [...ratings]))].sort();
  const categoryCounts = new Map<string, number>(categories.map((category) => [category, 0]));
  let totalRatings = 0;
  let agreementSum = 0;

  for (const ratings of usable) {
    totalRatings += ratings.length;
    const perItem = new Map<string, number>();
    for (const rating of ratings) {
      perItem.set(rating, (perItem.get(rating) ?? 0) + 1);
      categoryCounts.set(rating, (categoryCounts.get(rating) ?? 0) + 1);
    }
    let agreeingPairs = 0;
    for (const count of perItem.values()) agreeingPairs += count * (count - 1);
    agreementSum += agreeingPairs / (ratings.length * (ratings.length - 1));
  }

  const observedAgreement = agreementSum / items;
  const expectedAgreement = categories.reduce(
    (sum, category) => sum + ((categoryCounts.get(category) ?? 0) / totalRatings) ** 2,
    0
  );
  const kappa =
    expectedAgreement === 1 ? 1 : (observedAgreement - expectedAgreement) / (1 - expectedAgreement);

  const lengths = new Set(usable.map((ratings) => ratings.length));
  const raters =
    lengths.size === 1 ? usable[0].length : Math.round(totalRatings / items);

  return { kappa, observedAgreement, expectedAgreement, items, raters };
}
