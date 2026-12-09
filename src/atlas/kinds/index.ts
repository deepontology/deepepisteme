/**
 * atlas/kinds/index.ts: the register of the record kinds of a map of power.
 *
 * Slice 3 ports them from the consumer's schema, one file per kind, so its
 * records parse byte-identically here. Every schema is built inside a function
 * of the deployment's literals, never at module load, because the lists a
 * schema validates against (types, layers, channels, registries, the box) are
 * the deployment's. Two engines in one process build two registers.
 *
 * Claim-bearing kinds are declared as their plain object schema; parse()
 * applies the envelope with that call's exception register, so an excepted
 * record parses exactly like a compliant one with no state held between
 * calls. Scaffolding kinds (role, era, and the group layer) carry no
 * envelope: their standing is the standing of the records inside them.
 *
 * A deployment need not be a country: the box and the registries are optional
 * overrides, and every list a deployment does not state falls back to the
 * atlas default. An empty list matches nothing rather than crashing the build,
 * so a deployment that trims a kind it never writes still builds its register.
 */

import type { z } from 'zod';
import { atlasDefaults } from '../vocabulary.ts';
import type { KindDefinition } from '../../kernel/kinds.ts';
import type { ReviewSchema } from '../../kernel/review.ts';
import { DATED_KINDS } from '../resolve.ts';
import { agreementSchema } from './agreement.ts';
import { companySchema } from './company.ts';
import { contractSchema } from './contract.ts';
import { declarationSchema } from './declaration.ts';
import { educationSchema } from './education.ts';
import { eraSchema } from './era.ts';
import { eventSchema } from './event.ts';
import { groupLayerSchema } from './group-layer.ts';
import { institutionSchema } from './institution.ts';
import { licenceSchema } from './licence.ts';
import { personSchema } from './person.ts';
import { placeSchema } from './place.ts';
import { positionSchema } from './position.ts';
import { relationshipRefines, relationshipSchema } from './relationship.ts';
import { roleSchema } from './role.ts';
import { vacancySchema } from './vacancy.ts';
import { worldClaimSchema } from './world-claim.ts';

export { agreementSchema } from './agreement.ts';
export { companySchema } from './company.ts';
export { contractSchema } from './contract.ts';
export { declarationSchema } from './declaration.ts';
export { educationSchema } from './education.ts';
export { eraSchema } from './era.ts';
export { eventSchema } from './event.ts';
export { groupLayerSchema } from './group-layer.ts';
export { institutionSchema } from './institution.ts';
export { licenceSchema } from './licence.ts';
export { personSchema } from './person.ts';
export { placeSchema } from './place.ts';
export { positionSchema } from './position.ts';
export { relationshipRefines, relationshipSchema } from './relationship.ts';
export { roleSchema } from './role.ts';
export { vacancySchema } from './vacancy.ts';
export { worldClaimSchema } from './world-claim.ts';

/**
 * The atlas kinds whose records assert something about the world and so must
 * cite at least one source (V12) unless the exception register excuses them.
 */
export const ATLAS_REQUIRED_SOURCE_KINDS: ReadonlySet<string> = new Set([
  'institution',
  'person',
  'position',
  'relationship',
  'event',
  'agreement',
  'world-claim',
  'company',
  'contract',
  'licence',
  'vacancy',
  'declaration',
  'education',
  'place'
]);

/** The deployment values the atlas schemas validate against. */
export interface AtlasLiterals {
  /** The jurisdiction's name, read by the bounding-box message a place's coordinates carry. */
  readonly name: string;
  /** Languages prose is translated into. */
  readonly translatedLocales: readonly string[];
  /** The strict review object, built from the deployment's reviewer labels. */
  readonly review: ReviewSchema;
  /** Vocabulary a deployment may extend or trim. */
  readonly institutionTypes: readonly string[];
  readonly layers: readonly string[];
  readonly relationshipTypes: readonly string[];
  /** Influence channels; defaults to the atlas vocabulary. An empty list matches no channel. */
  readonly influenceChannels?: readonly string[];
  /** Agreement kinds; defaults to the atlas vocabulary. An empty list matches no kind. */
  readonly agreementKinds?: readonly string[];
  /** Place kinds; defaults to the atlas vocabulary. An empty list matches no kind. */
  readonly placeKinds?: readonly string[];
  /** The corporate registries a company registration may name; omit to accept any. */
  readonly registries?: readonly string[];
  /** The jurisdiction's WGS84 bounding box; omit for a subject with no bounded geography. */
  readonly bbox?: { lonMin: number; lonMax: number; latMin: number; latMax: number };
  /** The year window money amounts may name; defaults to DEFAULT_MONEY_YEAR_RANGE. */
  readonly moneyYearRange?: { min: number; max: number };
  /** Event taxonomy; defaults to the atlas taxonomy. */
  readonly eventCategories?: readonly string[];
  /** Contract taxonomy and status list; each defaults to the atlas taxonomy. */
  readonly contractKinds?: readonly string[];
  readonly contractStatuses?: readonly string[];
  /** Licence taxonomy and status list; each defaults to the atlas taxonomy. */
  readonly licenceKinds?: readonly string[];
  readonly licenceStatuses?: readonly string[];
  /** Declaration taxonomy and status list; each defaults to the atlas taxonomy. */
  readonly declarationKinds?: readonly string[];
  readonly declarationStatuses?: readonly string[];
  /** Education taxonomy; defaults to the atlas taxonomy. */
  readonly educationKinds?: readonly string[];
  /** Company status list; defaults to the atlas taxonomy. */
  readonly companyStatuses?: readonly string[];
  /** Relationship types that may carry finance and influence metadata. */
  readonly financeRelationshipTypes?: readonly string[];
  readonly influenceRelationshipTypes?: readonly string[];
}

/**
 * One atlas kind, carrying the two facts the register derives from its name:
 * whether it must cite sources, and the interval its records expose to
 * resolve() when it is a dated kind.
 */
function atlasKind(
  kind: string,
  file: string,
  schema: z.ZodType,
  bearsClaims: boolean,
  afterEnvelope?: KindDefinition['afterEnvelope']
): KindDefinition {
  const dated = DATED_KINDS.find((row) => row.kind === kind);
  return {
    kind,
    file,
    schema,
    bearsClaims,
    layer: 'atlas',
    requiresSources: ATLAS_REQUIRED_SOURCE_KINDS.has(kind),
    ...(dated
      ? {
          dated: {
            spec: dated.spec,
            ...(dated.allowEnvelopeTrim ? { allowEnvelopeTrim: dated.allowEnvelopeTrim } : {}),
            settled: dated.settled
          }
        }
      : {}),
    ...(afterEnvelope ? { afterEnvelope } : {})
  };
}

/** The atlas kinds, built for one deployment's literals. */
export function createAtlasKinds(l: AtlasLiterals): readonly KindDefinition[] {
  /**
   * A deployment that states no list for these three vocabulary keys reads the
   * atlas default, exactly as if it had copied the default in. This keeps an
   * out-of-tree schema (the agreement factory, which reads the same literals
   * without its own fallback) safe when a deployment omits the key.
   */
  const literals: AtlasLiterals = {
    ...l,
    influenceChannels: l.influenceChannels ?? atlasDefaults.vocabulary.influenceChannels,
    agreementKinds: l.agreementKinds ?? atlasDefaults.vocabulary.agreementKinds,
    placeKinds: l.placeKinds ?? atlasDefaults.vocabulary.placeKinds
  };

  return Object.freeze([
    atlasKind('institution', 'institutions.yaml', institutionSchema(literals), true),
    atlasKind('role', 'roles.yaml', roleSchema(literals), false),
    atlasKind('person', 'people.yaml', personSchema(literals), true),
    atlasKind('position', 'positions.yaml', positionSchema(literals), true),
    atlasKind(
      'relationship',
      'relationships.yaml',
      relationshipSchema(literals),
      true,
      (schema) => relationshipRefines(schema, literals)
    ),
    atlasKind('event', 'events.yaml', eventSchema(literals), true),
    atlasKind('era', 'eras.yaml', eraSchema(literals), false),
    atlasKind('agreement', 'agreements.yaml', agreementSchema(literals), true),
    atlasKind('world-claim', 'world-claims.yaml', worldClaimSchema(literals), true),
    atlasKind('company', 'companies.yaml', companySchema(literals), true),
    atlasKind('contract', 'contracts.yaml', contractSchema(literals), true),
    atlasKind('licence', 'licences.yaml', licenceSchema(literals), true),
    atlasKind('vacancy', 'vacancies.yaml', vacancySchema(literals), true),
    atlasKind('declaration', 'declarations.yaml', declarationSchema(literals), true),
    atlasKind('education', 'education.yaml', educationSchema(literals), true),
    atlasKind('place', 'places.yaml', placeSchema(literals), true),
    atlasKind('group-layer', 'groups.yaml', groupLayerSchema(literals), false)
  ]);
}
