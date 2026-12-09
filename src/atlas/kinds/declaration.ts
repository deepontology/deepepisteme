/**
 * atlas/kinds/declaration.ts: a record ABOUT documents, not about the world.
 *
 * The record captures that a document exists and what it says; it never
 * asserts the declared values are true. `declarer` and `body` are required
 * and nullable, because a declaration may belong to a regime or a class of
 * declarants rather than a person, and be held by a body that has no graph
 * record. The kind and status taxonomies are literals the deployment may
 * override.
 *
 * Ported from the consumer's schema.
 */

import { z } from 'zod';
import { slug } from '../../kernel/envelope.ts';
import { EvidenceSchema } from '../../kernel/evidence.ts';
import { claimFields, dateToken, translatable } from '../../kernel/kinds.ts';
import { atlasTaxonomies } from '../vocabulary.ts';
import type { AtlasLiterals } from './index.ts';

/** An enum over the deployment's list; an empty list matches nothing. */
function enumOf(values: readonly string[]) {
  return values.length > 0 ? z.enum(values as unknown as [string, ...string[]]) : z.never();
}

/** The declaration kind's object schema, before the envelope is applied. */
export function declarationSchema(l: AtlasLiterals) {
  const declarationKinds = l.declarationKinds ?? atlasTaxonomies.declarationKinds;
  const declarationStatuses = l.declarationStatuses ?? atlasTaxonomies.declarationStatuses;
  // An empty override matches no status rather than crashing the build.
  const status =
    declarationStatuses.length > 0
      ? z.enum(declarationStatuses as unknown as [string, ...string[]]).default('available')
      : z.never();
  return z.strictObject({
    id: slug,
    /** Person id; null for regime or class records (a legal regime, a class of declarants). */
    declarer: slug.nullable(),
    date: dateToken,
    kind: enumOf(declarationKinds),
    jurisdiction: slug,
    /** Institution holding the document, when it is a graph entity. */
    body: slug.nullable(),
    summary: z.string().min(1),
    ...translatable('summary', l.translatedLocales),
    status,
    /** Free-text editorial context (filing history, verification status). */
    notes: z.array(z.string()).default([]),
    ...translatable('notes', l.translatedLocales, 'list'),
    ...claimFields(l.review),
    evidence: z.array(EvidenceSchema).optional()
  });
}
