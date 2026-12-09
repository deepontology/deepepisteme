/**
 * atlas/kinds/licence.ts: a time-bound right between an operating company
 * and a state body.
 *
 * `grant` is required and `term`, `scope` and `fees` are strict optional
 * objects, so a licence that says nothing about its duration says so
 * deliberately. The kind and status taxonomies and the year window a fee may
 * name are literals the deployment may override.
 *
 * Ported from the consumer's schema.
 */

import { z } from 'zod';
import { slug } from '../../kernel/envelope.ts';
import { EvidenceSchema } from '../../kernel/evidence.ts';
import { claimFields, dateToken, translatable } from '../../kernel/kinds.ts';
import { DEFAULT_MONEY_YEAR_RANGE, atlasTaxonomies } from '../vocabulary.ts';
import type { AtlasLiterals } from './index.ts';

/** An enum over the deployment's list; an empty list matches nothing. */
function enumOf(values: readonly string[]) {
  return values.length > 0 ? z.enum(values as unknown as [string, ...string[]]) : z.never();
}

/** The licence kind's object schema, before the envelope is applied. */
export function licenceSchema(l: AtlasLiterals) {
  const licenceKinds = l.licenceKinds ?? atlasTaxonomies.licenceKinds;
  const licenceStatuses = l.licenceStatuses ?? atlasTaxonomies.licenceStatuses;
  const yearRange = l.moneyYearRange ?? DEFAULT_MONEY_YEAR_RANGE;
  // An empty override matches no status rather than crashing the build.
  const status =
    licenceStatuses.length > 0
      ? z.enum(licenceStatuses as unknown as [string, ...string[]]).default('active')
      : z.never();
  return z.strictObject({
    id: slug,
    holder: slug,
    issuer: slug,
    kind: enumOf(licenceKinds),
    grant: dateToken,
    term: z.strictObject({ years: z.number().int().positive() }).optional(),
    scope: z
      .strictObject({ frequency: z.string().optional(), region: z.string().min(1) })
      .optional(),
    fees: z
      .strictObject({
        amount: z.number().nonnegative(),
        currency: z.string().regex(/^[A-Z]{3}$/, 'ISO 4217 code'),
        year: z.number().int().min(yearRange.min).max(yearRange.max)
      })
      .optional(),
    status,
    /** Free-text editorial context (decree references, licence chains). */
    notes: z.array(z.string()).default([]),
    ...translatable('notes', l.translatedLocales, 'list'),
    ...claimFields(l.review),
    evidence: z.array(EvidenceSchema).optional()
  });
}
