/**
 * examples/deepai/deployment.ts: an AI industry deployment, written as data.
 *
 * DeepAI is a standalone example with invented labs, people, models and
 * companies. It proves the engine works outside countries and politics.
 * There is no bounding box, no official journal list, no company
 * register list and no region ladder in this deployment. Geography is
 * not part of the subject.
 *
 * No engine code lives here. If a second industry subject needs a
 * different vocabulary or extra record kinds, the difference is in this
 * file and in the YAML under data/.
 */

import { z } from 'zod';
import type { Deployment } from '../../src/engine.ts';
import { slug } from '../../src/kernel/envelope.ts';
import { claimFields, dateToken } from '../../src/kernel/kinds.ts';
import { createReviewSchema } from '../../src/kernel/review.ts';

const reviewSchema = createReviewSchema(['Eval audit pass']);

export const deepai: Deployment = {
  name: 'DeepAI',

  time: {
    floor: '1950-01-01',
    cutoff: '2026-06-01',
    beforeWindowYears: 4,
    approxSlackDays: { year: 365, month: 92 }
  },

  translatedLocales: [],
  sourceLanguages: ['en'],

  primarySource: {
    vocabulary: ['system card', 'model card', 'technical report'],
    sourcePrefixes: ['card-', 'paper-']
  },

  reviewerLabels: ['Eval audit pass'],

  moneyYearRange: { min: 1950, max: 2100 },

  matcherOptions: { minTokenChars: 2 },

  matcher: {
    particles: [],
    functionWords: ['of', 'the', 'and'],
    splittablePrefixes: [],
    surnameHeads: []
  },

  vocabulary: {
    layers: ['labs', 'compute', 'safety', 'capital'],
    institutionTypes: ['lab', 'cloud', 'fund', 'standards-body'],
    relationshipTypes: [
      'employment',
      'advisory',
      'funding',
      'ownership',
      'board',
      'partnership'
    ],
    edgeDirection: {
      employment: 'directed',
      advisory: 'directed',
      funding: 'directed',
      ownership: 'directed',
      board: 'directed',
      partnership: 'symmetric'
    },
    agreementKinds: ['safety-pledge', 'licensing'],
    placeKinds: [],
    regionKinds: []
  },

  taxonomies: {
    eventCategories: [
      'model-release',
      'board-change',
      'safety-commitment',
      'legal',
      'economic'
    ],
    contractKinds: ['compute', 'licensing', 'cloud-credits']
  },

  extraKinds: [
    {
      kind: 'model-release',
      file: 'model-releases.yaml',
      bearsClaims: true,
      requiresSources: true,
      layer: 'deployment',
      schema: z.strictObject({
        id: slug,
        name: z.string().min(2),
        lab: slug,
        released: dateToken,
        deprecated: dateToken.optional(),
        weights: z.enum(['open-weights', 'api-only', 'research-preview']),
        ...claimFields(reviewSchema)
      }),
      dated: {
        spec: (r) => ({
          start: typeof r.released === 'string' ? r.released : undefined,
          end: typeof r.deprecated === 'string' ? r.deprecated : undefined
        }),
        settled: true
      }
    },
    {
      kind: 'capability-claim',
      file: 'capability-claims.yaml',
      bearsClaims: true,
      requiresSources: true,
      layer: 'deployment',
      schema: z.strictObject({
        id: slug,
        model: slug,
        benchmark: z.string().min(2),
        score: z.string().min(1),
        eval_method: z.enum([
          'reproducible-open',
          'system-card',
          'blog-demo',
          'leak'
        ]),
        ...claimFields(reviewSchema)
      })
    }
  ]
};

export default deepai;
