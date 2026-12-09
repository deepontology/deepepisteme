/**
 * examples/deepfinance/deployment.ts: a standalone Finance industry deployment.
 *
 * Demonstrates that DeepEpisteme works for historical and modern finance with
 * zero geographic or country-specific furniture: no bounding box, no gazette,
 * no administrative regions, English-only sources, pre-1956 monetary years,
 * SEC EDGAR company registration, and a custom `filing` record kind.
 *
 * All institutions, funds, filings, and people in this example are synthetic.
 */

import { z } from 'zod';
import type { Deployment } from '../../src/engine.ts';
import { atlasDefaults } from '../../src/atlas/vocabulary.ts';
import {
  EvidenceSchema,
  claimFields,
  createReviewSchema,
  dateToken,
  slug
} from '../../src/kernel/index.ts';

const reviewerLabels = ['Filing verification pass'] as const;
const filingReview = createReviewSchema(reviewerLabels);

const filingSchema = z.strictObject({
  id: slug,
  filer: slug,
  form: z.enum(['10-K', '10-Q', '13F', '8-K', 'S-1']),
  accession: z.string().min(5),
  filed: dateToken,
  period: z.string().min(4),
  ...claimFields(filingReview),
  evidence: z.array(EvidenceSchema).optional()
});

export const deepfinance: Deployment = {
  name: 'DeepFinance',

  time: {
    floor: '1850-01-01',
    cutoff: '2026-06-01',
    beforeWindowYears: 5,
    approxSlackDays: { year: 365, month: 92 }
  },

  translatedLocales: [],
  sourceLanguages: ['en'],

  primarySource: {
    vocabulary: ['sec filing', 'edgar', 'fomc minutes', 'court docket'],
    sourcePrefixes: ['sec-', 'fomc-', 'court-']
  },

  registry: {
    label: 'Securities Register',
    idLabel: 'CIK',
    registries: ['sec-edgar']
  },

  reviewerLabels,

  moneyYearRange: { min: 1850, max: 2100 },

  index: atlasDefaults.index,

  vocabulary: {
    layers: ['banking', 'markets', 'regulators', 'funds'],
    institutionTypes: ['bank', 'fund', 'regulator', 'exchange', 'rating-agency'],
    relationshipTypes: [
      'ownership',
      'shareholder',
      'board',
      'lending',
      'advisory',
      'regulatory-authority'
    ],
    edgeDirection: {
      ownership: 'directed',
      shareholder: 'directed',
      board: 'directed',
      lending: 'directed',
      advisory: 'directed',
      'regulatory-authority': 'directed'
    },
    influenceChannels: atlasDefaults.vocabulary.influenceChannels,
    agreementKinds: ['underwriting', 'credit-facility'],
    placeKinds: [],
    regionKinds: []
  },

  taxonomies: {
    eventCategories: ['rate-decision', 'scandal', 'enforcement', 'merger', 'economic'],
    financeRelationshipTypes: ['ownership', 'lending']
  },

  extraKinds: [
    {
      kind: 'filing',
      file: 'filings.yaml',
      schema: filingSchema,
      bearsClaims: true,
      requiresSources: true,
      layer: 'deployment',
      dated: {
        spec: (r) => ({ start: typeof r.filed === 'string' ? r.filed : undefined, end: null }),
        settled: false
      }
    }
  ]
};

export default deepfinance;
