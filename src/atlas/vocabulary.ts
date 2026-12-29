/**
 * atlas/vocabulary.ts: the default vocabulary of a map of power.
 *
 * These lists are the starting point a deployment extends or trims: layers,
 * institution types, relationship types and their direction, influence
 * channels, agreement kinds, place kinds. They are data for a power map, not
 * facts about one country, so they live in the atlas layer and a deployment
 * copies them.
 *
 * `regionKinds` is deliberately absent: which administrative ladder exists is
 * the deployment's call (Tunisia: governorate, delegation, municipality).
 */

import type { BasisValue } from '../kernel/basis.ts';

export type EdgeDirectionKind = 'directed' | 'symmetric' | 'contextual';

/** Analytical layers. An entity in several layers is a bridge node. */
export const layers = [
  'security',
  'political',
  'economic',
  'media',
  'judicial',
  'civil',
  'foreign'
] as const;

export const institutionTypes = [
  'presidency',
  'government',
  'ministry',
  'military',
  'police',
  'gendarmerie',
  'intelligence',
  'presidential-security',
  'party',
  'company',
  'family',
  'association',
  'media',
  'legislature',
  'judiciary',
  'foreign-state',
  'international-organisation',
  'ngo',
  'bank',
  'state-enterprise',
  'holding',
  'media-company',
  'foundation',
  'regulator',
  'sovereign-fund',
  'cooperative',
  'utility',
  'port-authority',
  // a caucus inside one legislative term; its parent is the term
  'parliamentary-group'
] as const;

export const relationshipTypes = [
  'institutional',
  'appointment',
  'succession',
  'family',
  'business',
  'party',
  'security',
  'funding',
  'diplomatic',
  'political-alliance',
  'political-conflict',
  'prosecution',
  'reported-influence',
  'allegation',
  'dismissal',
  'ownership',
  'board',
  'shareholder',
  'sponsorship',
  'partnership',
  'franchise',
  'oversight',
  'regulatory-authority',
  'licence',
  'sanction',
  'coalition',
  'endorsement',
  'candidate-campaign',
  'influence',
  'advisory'
] as const;

/**
 * Direction per relationship type. `directed` means from→to is the claim and
 * reversing it asserts a different one; `symmetric` means the edge is its own
 * converse; `contextual` means direction is meaningful but not enforced.
 */
export const edgeDirection: Record<(typeof relationshipTypes)[number], EdgeDirectionKind> = {
  institutional: 'contextual',
  appointment: 'directed',
  succession: 'directed',
  dismissal: 'directed',
  family: 'symmetric',
  business: 'contextual',
  party: 'contextual',
  security: 'contextual',
  funding: 'directed',
  diplomatic: 'symmetric',
  'political-alliance': 'symmetric',
  'political-conflict': 'symmetric',
  prosecution: 'directed',
  'reported-influence': 'contextual',
  allegation: 'contextual',
  ownership: 'directed',
  board: 'directed',
  shareholder: 'directed',
  sponsorship: 'directed',
  partnership: 'symmetric',
  franchise: 'directed',
  oversight: 'directed',
  'regulatory-authority': 'directed',
  licence: 'directed',
  sanction: 'directed',
  coalition: 'symmetric',
  endorsement: 'directed',
  'candidate-campaign': 'directed',
  influence: 'directed',
  advisory: 'directed'
};

/** Record kinds that may appear as relationship endpoints (`from`/`to`). */
export type RelationshipEndpointKind =
  | 'person'
  | 'institution'
  | 'company'
  | 'role'
  | 'place'
  | (string & {});

/** Declarative domain (`fromKinds`) and range (`toKinds`) for one relationship type. */
export interface RelationshipEndpointRule {
  readonly fromKinds: readonly RelationshipEndpointKind[];
  readonly toKinds: readonly RelationshipEndpointKind[];
}

const PERSON_KINDS: readonly RelationshipEndpointKind[] = Object.freeze(['person']);
const INSTITUTION_KINDS: readonly RelationshipEndpointKind[] = Object.freeze(['institution']);
const ORG_KINDS: readonly RelationshipEndpointKind[] = Object.freeze(['institution', 'company']);
const ACTOR_KINDS: readonly RelationshipEndpointKind[] = Object.freeze([
  'person',
  'institution',
  'company'
]);

/**
 * Domain/range typing per relationship type (V14). Every default relationship
 * type declares the record kinds accepted at `from` and `to`. Deployments may
 * override or extend entries via `vocabulary.edgeEndpoints`.
 */
export const relationshipEndpoints: Readonly<
  Record<(typeof relationshipTypes)[number], RelationshipEndpointRule>
> = Object.freeze({
  institutional: Object.freeze({ fromKinds: ACTOR_KINDS, toKinds: ACTOR_KINDS }),
  appointment: Object.freeze({ fromKinds: ACTOR_KINDS, toKinds: ACTOR_KINDS }),
  succession: Object.freeze({ fromKinds: ACTOR_KINDS, toKinds: ACTOR_KINDS }),
  family: Object.freeze({ fromKinds: PERSON_KINDS, toKinds: PERSON_KINDS }),
  business: Object.freeze({ fromKinds: ACTOR_KINDS, toKinds: ACTOR_KINDS }),
  party: Object.freeze({ fromKinds: ACTOR_KINDS, toKinds: ACTOR_KINDS }),
  security: Object.freeze({ fromKinds: ACTOR_KINDS, toKinds: ACTOR_KINDS }),
  funding: Object.freeze({ fromKinds: ACTOR_KINDS, toKinds: ACTOR_KINDS }),
  diplomatic: Object.freeze({ fromKinds: ACTOR_KINDS, toKinds: ACTOR_KINDS }),
  'political-alliance': Object.freeze({ fromKinds: ACTOR_KINDS, toKinds: ACTOR_KINDS }),
  'political-conflict': Object.freeze({ fromKinds: ACTOR_KINDS, toKinds: ACTOR_KINDS }),
  prosecution: Object.freeze({ fromKinds: INSTITUTION_KINDS, toKinds: PERSON_KINDS }),
  'reported-influence': Object.freeze({ fromKinds: ACTOR_KINDS, toKinds: ACTOR_KINDS }),
  allegation: Object.freeze({ fromKinds: ACTOR_KINDS, toKinds: ACTOR_KINDS }),
  dismissal: Object.freeze({ fromKinds: ACTOR_KINDS, toKinds: ACTOR_KINDS }),
  ownership: Object.freeze({ fromKinds: ACTOR_KINDS, toKinds: ORG_KINDS }),
  board: Object.freeze({ fromKinds: PERSON_KINDS, toKinds: ORG_KINDS }),
  shareholder: Object.freeze({ fromKinds: ACTOR_KINDS, toKinds: ORG_KINDS }),
  sponsorship: Object.freeze({ fromKinds: ACTOR_KINDS, toKinds: ACTOR_KINDS }),
  partnership: Object.freeze({ fromKinds: ACTOR_KINDS, toKinds: ACTOR_KINDS }),
  franchise: Object.freeze({ fromKinds: ORG_KINDS, toKinds: ORG_KINDS }),
  oversight: Object.freeze({ fromKinds: INSTITUTION_KINDS, toKinds: ORG_KINDS }),
  'regulatory-authority': Object.freeze({ fromKinds: INSTITUTION_KINDS, toKinds: ORG_KINDS }),
  licence: Object.freeze({ fromKinds: INSTITUTION_KINDS, toKinds: ACTOR_KINDS }),
  sanction: Object.freeze({ fromKinds: INSTITUTION_KINDS, toKinds: ACTOR_KINDS }),
  coalition: Object.freeze({ fromKinds: ACTOR_KINDS, toKinds: ACTOR_KINDS }),
  endorsement: Object.freeze({ fromKinds: ACTOR_KINDS, toKinds: ACTOR_KINDS }),
  'candidate-campaign': Object.freeze({ fromKinds: PERSON_KINDS, toKinds: ACTOR_KINDS }),
  influence: Object.freeze({ fromKinds: ACTOR_KINDS, toKinds: ACTOR_KINDS }),
  advisory: Object.freeze({ fromKinds: ACTOR_KINDS, toKinds: ACTOR_KINDS })
});

/** The empty string is a stated absence: the edge exists, its channel is unknown. */
export const influenceChannels = [
  'appointment',
  'advice-relationship',
  'money',
  'publicity',
  'marriage',
  'secret',
  ''
] as const;

export const agreementKinds = [
  'association',
  'accession',
  'free-trade',
  'customs-union',
  'investment',
  'double-taxation',
  'other'
] as const;

export const placeKinds = [
  'port',
  'airport',
  'military-base',
  'power-plant',
  'pipeline',
  'water',
  'desalination',
  'road',
  'rail',
  'industrial-zone',
  'free-zone',
  'resource-field',
  'embassy',
  'palace',
  'town',
  'quarter'
] as const;

/** Basis-discount weights for ranked indices: unsubstantiated evidence weighs nothing. */
export const defaultIndex: { discount: Record<BasisValue, number> } = Object.freeze({
  discount: { documented: 1, reported: 0.55, inferred: 0.2, unsubstantiated: 0 }
});

export const atlasDefaults = {
  vocabulary: {
    layers,
    institutionTypes,
    relationshipTypes,
    edgeDirection,
    influenceChannels,
    agreementKinds,
    placeKinds
  },
  index: defaultIndex
};

/**
 * The year window a money amount may name when the deployment states none.
 * It is the window the ported consumer's records were authored in.
 */
export const DEFAULT_MONEY_YEAR_RANGE = Object.freeze({ min: 1956, max: 2030 });

/**
 * The taxonomies a record kind owns rather than a deployment.
 *
 * These lists sit beside `atlasDefaults` instead of inside it: a deployment's
 * vocabulary is the eight keys `atlasDefaults.vocabulary` has always carried,
 * and a consumer that checks that key set must keep seeing exactly those.
 * Every list here is a default a deployment may override through the atlas
 * literals; omitting the override keeps the list below byte for byte.
 */
export const atlasTaxonomies = Object.freeze({
  eventCategories: [
    'political',
    'military',
    'security',
    'economic',
    'constitutional',
    'election',
    'protest',
    'legal',
    'award',
    'investigation',
    'media'
  ] as const,
  contractKinds: [
    'procurement',
    'ppp',
    'concession',
    'privatisation',
    'service',
    'construction'
  ] as const,
  contractStatuses: [
    'advertised',
    'awarded',
    'signed',
    'annulled',
    'finished',
    'cancelled',
    'sued',
    'unknown'
  ] as const,
  licenceKinds: ['spectrum', 'banking', 'mineral', 'media', 'import-export'] as const,
  licenceStatuses: ['active', 'expired', 'suspended', 'revoked'] as const,
  declarationKinds: [
    'asset-declaration',
    'income',
    'member-of-something',
    'dgi-file'
  ] as const,
  declarationStatuses: ['available', 'referred', 'sealed', 'destroyed'] as const,
  educationKinds: ['phd', 'masters', 'licence', 'baccalaureate', 'certificate', 'other'] as const,
  companyStatuses: [
    'active',
    'dissolved',
    'liquidated',
    'dormant',
    'confiscated',
    'delisted'
  ] as const,
  financeRelationshipTypes: ['funding', 'sponsorship', 'ownership'] as const,
  influenceRelationshipTypes: ['influence', 'reported-influence', 'advisory'] as const
});
