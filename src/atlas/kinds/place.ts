/**
 * atlas/kinds/place.ts: a point feature with coordinates.
 *
 * Coordinates are a claim like any other number: authored only from a cited
 * source, and WGS84. A deployment that states a bounding box has them held
 * inside it, and the refusal message carries that jurisdiction's own name; a
 * deployment with no bounded geography (a company, a group of people) checks
 * only that the pair is a real lon/lat.
 *
 * Ported from the consumer's schema.
 */

import { z } from 'zod';
import { slug } from '../../kernel/envelope.ts';
import { EvidenceSchema } from '../../kernel/evidence.ts';
import { claimFields, translatable } from '../../kernel/kinds.ts';
import { atlasDefaults } from '../vocabulary.ts';
import type { AtlasLiterals } from './index.ts';

/** An enum over the deployment's list; an empty list matches nothing. */
function enumOf(values: readonly string[]) {
  return values.length > 0 ? z.enum(values as unknown as [string, ...string[]]) : z.never();
}

/** WGS84 [lon, lat], within the deployment's bounding box when it states one. */
function coordinates(l: AtlasLiterals) {
  const base = z.array(z.number()).length(2);
  const bbox = l.bbox;
  if (!bbox) {
    return base.refine(([lon, lat]) => lon >= -180 && lon <= 180 && lat >= -90 && lat <= 90, {
      message: 'coordinates must be a WGS84 [lon, lat] pair (lon -180..180, lat -90..90)'
    });
  }
  return base.refine(
    ([lon, lat]) =>
      lon >= bbox.lonMin && lon <= bbox.lonMax && lat >= bbox.latMin && lat <= bbox.latMax,
    {
      // zod 4 runs a function message but types the field as a string; the
      // consumer's own coordinates check passes the same function.
      message: (() => {
        return `coordinates must fall inside ${l.name} (lon ${bbox.lonMin}..${bbox.lonMax}, lat ${bbox.latMin}..${bbox.latMax})`;
      }) as unknown as string
    }
  );
}

/** The place kind's object schema, before the envelope is applied. */
export function placeSchema(l: AtlasLiterals) {
  const placeKinds = l.placeKinds ?? atlasDefaults.vocabulary.placeKinds;
  return z.strictObject({
    id: slug,
    kind: enumOf(placeKinds),
    name_en: z.string().min(2),
    name_fr: z.string().optional(),
    name_ar: z.string().optional(),
    /** Region this place belongs to; the chain must terminate. */
    parent: slug.optional(),
    /** [lon, lat] WGS84. */
    coordinates: coordinates(l).optional(),
    /** Strategic asset flag: feeds the economic layer. */
    asset: z.boolean().default(false),
    /** Graph entity that owns or operates it, when known. */
    owner: slug.optional(),
    ...claimFields(l.review),
    evidence: z.array(EvidenceSchema).optional(),
    /** Source-backed notes; the base key must exist or a strict parse drops them. */
    notes: z.array(z.string()).default([]),
    ...translatable('notes', l.translatedLocales, 'list')
  });
}
