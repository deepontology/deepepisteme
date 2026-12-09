/**
 * atlas/kinds/company.ts: a corporate identity keyed by an institution id, so
 * the graph node and the corporate record can never desync.
 *
 * `registration.registry` must name one of the deployment's listed
 * registries when the deployment lists any; a deployment with no registry
 * list accepts any non-blank name. The `capital` object carries an `amount`,
 * the ISO 4217 `currency` it is stated in, and the balance-sheet `date`: the
 * engine names no currency of its own, so a deployment's records say which
 * one they use.
 *
 * Ported from the consumer's schema.
 */

import { z } from 'zod';
import { nonBlank, slug } from '../../kernel/envelope.ts';
import { EvidenceSchema } from '../../kernel/evidence.ts';
import { claimFields, dateToken, translatable } from '../../kernel/kinds.ts';
import { atlasTaxonomies } from '../vocabulary.ts';
import type { AtlasLiterals } from './index.ts';

/** The registry a registration may name: one of the deployment's, or any name. */
function registryName(l: AtlasLiterals) {
  const registries = l.registries ?? [];
  if (registries.length === 0) {
    return z
      .string()
      .refine(nonBlank, { message: 'registration.registry must be a non-blank string' });
  }
  return slug.refine((r) => registries.includes(r), {
    // zod 4 runs a function message but types the field as a string;
    // the consumer's own schema passes the same function.
    message: (() =>
      `registry must be one of the jurisdiction's registries: ${registries.join(', ')} (parameters.jurisdiction.registry.registries)`) as unknown as string
  });
}

/** The company kind's object schema, before the envelope is applied. */
export function companySchema(l: AtlasLiterals) {
  const companyStatuses = l.companyStatuses ?? atlasTaxonomies.companyStatuses;
  // An empty override matches no status rather than crashing the build.
  const status =
    companyStatuses.length > 0
      ? z.enum(companyStatuses as unknown as [string, ...string[]]).default('active')
      : z.never();
  return z.strictObject({
    id: slug, // MUST be the id of an institution of a company-like type (checked at validate)
    legal_name_en: z.string().optional(),
    legal_name_fr: z.string().optional(),
    legal_name_ar: z.string().optional(),
    legal_form: z.string().optional(),
    registration: z
      .strictObject({
        /** The registry this number belongs to, when the deployment lists registries. */
        registry: registryName(l),
        number: z.string().min(1),
        date: dateToken
      })
      .optional(),
    /** The registry's own exact identifier for the company, when it has one. */
    cin: z.string().optional(),
    status,
    founded: dateToken.optional(),
    /** Capital is a claim about a balance-sheet date: numbers never float free. */
    capital: z
      .strictObject({
        amount: z.number().positive(),
        currency: z.string().regex(/^[A-Z]{3}$/, 'currency must be a three-letter ISO 4217 code in capitals'),
        date: dateToken
      })
      .optional(),
    state_owned: z.boolean().default(false),
    activities: z.array(z.string()).default([]),
    /** Place id. */
    headquarters: slug.optional(),
    /** Free-text editorial context (registry gaps, flag resolution, capital mechanics). */
    notes: z.array(z.string()).default([]),
    ...translatable('notes', l.translatedLocales, 'list'),
    ...claimFields(l.review),
    evidence: z.array(EvidenceSchema).optional()
  });
}
