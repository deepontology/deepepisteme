/**
 * studies/ledger.ts: a public, append-only periodic commitment ledger.
 *
 * Each entry commits, for one study and one period, the four counters of the
 * response record (received, withdrawn, replaced, stored) and the hash of the
 * instrument those responses answered. Entries form a digest chain: every
 * entry after the first names the digest of its predecessor, starting from
 * the literal string 'genesis'. A reader with only this file can check that
 * no row vanished without a withdrawal (the accounting invariant), that the
 * periods never go backwards within a study, and that no entry was edited
 * after the fact (the digest chain). It cannot prove the rows came from real
 * people; it fixes the record in place, which is the part a ledger can do.
 */
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { project } from '../kernel/canonical.ts';
import { slug } from '../kernel/envelope.ts';

const hex64 = z.string().regex(/^[0-9a-f]{64}$/, 'digest must be 64 lowercase hex characters');

const period = z
  .string()
  .regex(/^\d{4}-\d{2}(-\d{2})?$/, 'period must be YYYY-MM or YYYY-MM-DD')
  .refine((value) => {
    const parts = value.split('-').map(Number);
    const month = parts[1];
    if (month < 1 || month > 12) return false;
    if (parts.length === 2) return true;
    const day = parts[2];
    if (day < 1 || day > 31) return false;
    const date = new Date(Date.UTC(parts[0], month - 1, day));
    return date.getUTCFullYear() === parts[0] && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
  }, 'period must be a real month or date');

const nonnegativeInt = z.number().int().nonnegative();

export const CommitmentEntrySchema = z.strictObject({
  study_id: slug,
  period,
  instrument_hash: hex64,
  received: nonnegativeInt,
  withdrawn: nonnegativeInt,
  replaced: nonnegativeInt,
  stored: nonnegativeInt,
  prev_digest: z.union([z.literal('genesis'), hex64]),
  digest: hex64
});

export type CommitmentEntry = z.infer<typeof CommitmentEntrySchema>;

export type CommitmentEntryInput = Omit<CommitmentEntry, 'digest' | 'prev_digest'>;

export type CommitmentEntryWithoutDigest = Omit<CommitmentEntry, 'digest'>;

/** SHA-256 hex over the canonical projection of an entry without its digest. */
export function computeCommitmentDigest(entryWithoutDigest: CommitmentEntryWithoutDigest): string {
  return createHash('sha256').update(JSON.stringify(project(entryWithoutDigest))).digest('hex');
}

/**
 * Build one chained entry. Throws when the accounting invariant
 * received - withdrawn - replaced === stored is violated, or when any field
 * fails the schema, so an unbalanced entry can never enter a ledger built
 * through this function.
 */
export function createCommitmentEntry(prevDigest: string, input: CommitmentEntryInput): CommitmentEntry {
  const balanced = input.received - input.withdrawn - input.replaced;
  if (balanced !== input.stored) {
    throw new Error(
      `commitment entry for ${input.study_id} ${input.period} does not balance: ` +
        `received - withdrawn - replaced = ${balanced}, stored = ${input.stored}`
    );
  }
  const withoutDigest: CommitmentEntryWithoutDigest = { ...input, prev_digest: prevDigest };
  const entry: CommitmentEntry = { ...withoutDigest, digest: computeCommitmentDigest(withoutDigest) };
  return CommitmentEntrySchema.parse(entry);
}

/**
 * Verify a whole ledger in array order. Reports every problem found rather
 * than stopping at the first: schema failures, broken accounting, periods
 * that do not strictly increase within a study, a first entry that is not
 * chained to 'genesis', a broken prev_digest link, and any digest that does
 * not recompute from the entry contents.
 */
export function verifyCommitmentLedger(entries: readonly CommitmentEntry[]): { ok: boolean; errors: string[] } {
  const errors: string[] = [];
  const lastPeriodByStudy = new Map<string, string>();

  entries.forEach((entry, index) => {
    const where = `entry ${index} (${entry.study_id} ${entry.period})`;
    const parsed = CommitmentEntrySchema.safeParse(entry);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        errors.push(`${where}: ${issue.path.join('.') || 'entry'} ${issue.message}`);
      }
    }

    const balanced = entry.received - entry.withdrawn - entry.replaced;
    if (balanced !== entry.stored) {
      errors.push(
        `${where}: stored ${entry.stored} but received - withdrawn - replaced = ${balanced}`
      );
    }

    const previousPeriod = lastPeriodByStudy.get(entry.study_id);
    if (previousPeriod !== undefined && entry.period <= previousPeriod) {
      errors.push(
        `${where}: period ${entry.period} does not increase after ${previousPeriod} for study ${entry.study_id}`
      );
    }
    lastPeriodByStudy.set(entry.study_id, entry.period);

    if (index === 0) {
      if (entry.prev_digest !== 'genesis') {
        errors.push(`entry 0 (${entry.study_id} ${entry.period}): prev_digest must be 'genesis' on the first entry`);
      }
    } else if (entry.prev_digest !== entries[index - 1].digest) {
      errors.push(
        `${where}: prev_digest does not equal the digest of entry ${index - 1}`
      );
    }

    const { digest, ...withoutDigest } = entry;
    const recomputed = computeCommitmentDigest(withoutDigest);
    if (recomputed !== digest) {
      errors.push(`${where}: digest ${digest} does not match recomputed ${recomputed}`);
    }
  });

  return { ok: errors.length === 0, errors };
}
