/**
 * deployment.ts: Deep Slop, an evidence-graded AI industry power map.
 *
 * Labs, people, compute deals, capital, governance bodies, research
 * institutes and open-source organisations, 2012 to 2026. A primary source
 * is a system card, a technical report, or an official government record.
 * Worldwide subject: no bounding box, no company registry list, no
 * jurisdiction gazette. Geography enters through places.yaml records with
 * WGS84 coordinates, which is what the globe view plots.
 */

import type { Deployment } from '../../src/index.ts';
import { z } from 'zod';
import { claimFields, createReviewSchema, dateToken, slug } from '../../src/kernel/index.ts';

const reviewSchema = createReviewSchema(['Agent research pass']);

export const deployment: Deployment = {
  name: "Deep Slop",

  time: {
    floor: '2010-01-01',
    cutoff: '2026-12-09',
    beforeWindowYears: 5,
    approxSlackDays: { year: 365, month: 92 }
  },

  translatedLocales: [],
  sourceLanguages: ['en'],

  primarySource: {
    vocabulary: ['system card', 'model card', 'technical report'],
    sourcePrefixes: ['card-', 'paper-', 'gov-', 'eurlex-', 'nist-']
  },

  reviewerLabels: ['Agent research pass'],

  moneyYearRange: { min: 2010, max: 2026 },

  matcherOptions: { minTokenChars: 2 },

  matcher: {
    particles: [],
    functionWords: ['of', 'the', 'and'],
    splittablePrefixes: [],
    surnameHeads: []
  },

  vocabulary: {
    layers: ['labs', 'compute', 'capital', 'governance', 'research', 'open-source'],
    institutionTypes: [
      'lab',
      'company',
      'cloud',
      'chip-company',
      'fund',
      'standards-body',
      'regulator',
      'government-body',
      'research-institute',
      'nonprofit',
      'university',
      'open-source-org'
    ],
    relationshipTypes: [
      'employment',
      'advisory',
      'funding',
      'ownership',
      'shareholder',
      'board',
      'partnership',
      'oversight',
      'regulatory-authority',
      'founder',
      'affiliation',
      'investment',
      'customer',
      'sponsorship',
      'membership',
      'influence',
      'competition',
      'research-collaboration'
    ],
    edgeDirection: {
      employment: 'directed',
      advisory: 'directed',
      funding: 'directed',
      ownership: 'directed',
      shareholder: 'directed',
      board: 'directed',
      partnership: 'symmetric',
      oversight: 'directed',
      'regulatory-authority': 'directed',
      founder: 'directed',
      affiliation: 'directed',
      investment: 'directed',
      customer: 'directed',
      sponsorship: 'directed',
      membership: 'directed',
      influence: 'directed',
      competition: 'symmetric',
      'research-collaboration': 'symmetric'
    },
    influenceChannels: ['capital', 'compute', 'talent', 'advice', 'governance', ''],
    agreementKinds: [
      'safety-pledge',
      'summit-declaration',
      'code-of-practice',
      'standards-agreement',
      'compute-partnership',
      'licensing',
      'strategic-collaboration'
    ],
    placeKinds: ['headquarters', 'city', 'campus', 'data-centre'],
    regionKinds: ['country', 'supranational']
  },

  taxonomies: {
    eventCategories: [
      'model-release',
      'research-breakthrough',
      'founding',
      'board-change',
      'safety-commitment',
      'regulation',
      'legal',
      'economic',
      'compute-deal',
      'conference',
      'leadership-change',
      'award'
    ],
    contractKinds: ['compute', 'cloud-services', 'licensing', 'investment'],
    contractStatuses: ['advertised', 'awarded', 'signed', 'letter-of-intent', 'annulled', 'finished', 'cancelled', 'sued', 'unknown'],
    financeRelationshipTypes: ['funding', 'ownership', 'shareholder', 'sponsorship', 'investment', 'partnership'],
    influenceRelationshipTypes: ['influence', 'advisory']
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

export default deployment;
