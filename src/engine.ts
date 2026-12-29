/**
 * engine.ts: the one entry point: createEngine(deployment).
 *
 * An engine holds its whole configuration. Two engines in one process do not
 * see each other, because nothing here is module state: the deployment arrives
 * as an argument and everything below closes over it.
 *
 * Slice 0 builds the pieces it moves: the time model and the claim envelope.
 * Slice 1 adds the canonical projection and the splicer. Slice 2 adds the kind
 * register, parse() and the first three rules. Slice 5 adds the name matcher,
 * built from the deployment's word lists. The rest of the interface is
 * present and throws, so a caller meets a named wall, not an undefined
 * function.
 */

import type { z } from 'zod';
import { deriveSuccessions, type Succession, type SuccessionThresholds } from './atlas/succession.ts';
import { createGraphView, type GraphView } from './atlas/graph.ts';
import {
  createTime,
  type ResolvedInterval,
  type Time,
  type TimeParameters
} from './kernel/time.ts';
import {
  Basis,
  Confidence,
  Verification,
  deriveBasis,
  isBasisUpgrade,
  type BasisValue,
  type ConfidenceValue,
  type VerificationValue
} from './kernel/basis.ts';
import {
  SCHEMA_RULE,
  issueRule,
  nonBlank,
  slug,
  withClaimEnvelope as envelopeBuilder,
  type EnvelopeTexts,
  type ExceptionSource
} from './kernel/envelope.ts';
import {
  DisputeSchema,
  ReviewSchema as ReviewSchemaT,
  createReviewSchema,
  reviewOverclaims as reviewOverclaimsIn,
  type GazetteVocabulary,
  type PrimarySourceVocabulary
} from './kernel/review.ts';
import {
  NO_EXCEPTIONS,
  convertRegister,
  type ConvertedExceptions,
  type EnvelopeExceptions,
  type ExceptionRegister
} from './kernel/exceptions.ts';
import type { DatedKindSpec } from './kernel/kinds.ts';
import {
  KERNEL_KIND_NAMES,
  createKernelKinds,
  envelopedSchema,
  objectSchemaOf,
  type KindDefinition,
  type KindLiterals
} from './kernel/kinds.ts';
import {
  KERNEL_RULES,
  type Finding,
  type ParsedRecords,
  type Rule,
  type RuleContext
} from './kernel/rules.ts';
import {
  checkAlignmentSpan,
  defaultSlotsForKind,
  type AlignmentRecord,
  type AlignmentSlot,
  type CheckableAlignmentLine,
  type SpanCheckResult
} from './kernel/alignment.ts';
import { countOrigins, type EvidenceLike } from './kernel/origins.ts';
import {
  assertShadowParity,
  isShadowMode,
  rustResolveBatch,
  rustRunKernelRules,
  useRustBackend,
  type ResolveBatchOutput,
  type RustConvertedExceptions
} from './kernel/bridge.ts';
import { createSplicer, type Splicer } from './kernel/splicer.ts';
import { hash as canonicalHash, project as canonicalProject, type CanonicalOptions } from './kernel/canonical.ts';
import { createMatcher, type MatchEntity, type Matcher, type MatcherOptions } from './atlas/match.ts';
import { createAtlasKinds, type AtlasLiterals } from './atlas/kinds/index.ts';
import { ATLAS_RULES } from './atlas/rules/index.ts';
import {
  createPublish,
  type BuildReleaseOptions,
  type CorrectionLineRef,
  type ProjectOptions,
  type Publish,
  type PublishDefaults,
  type PublishLicense,
  type SupportState
} from './publish/publish.ts';
import { verifyReleaseTree, type VerifyResult } from './publish/verify.ts';

export type { ResolvedInterval, Time, TimeParameters };
export type { BasisValue, ConfidenceValue, VerificationValue };
export type { EnvelopeExceptions, ExceptionRegister, ExceptionSource };
export type { KindDefinition } from './kernel/kinds.ts';
export type { Succession, SuccessionGap, SuccessionOverlap, SuccessionThresholds } from './atlas/succession.ts';
export type {
  GraphActiveMode,
  GraphBuildInput,
  GraphEdge,
  GraphEdgeDirection,
  GraphEdgeKind,
  GraphFilterOptions,
  GraphNeighborEntry,
  GraphNeighborsOptions,
  GraphNeighborsResult,
  GraphNode,
  GraphPath,
  GraphPathsOptions,
  GraphPathsResult,
  GraphSubgraphOptions,
  GraphSubgraphResult,
  GraphTraversalDirection,
  GraphView
} from './atlas/graph.ts';
export { GRAPH_DEFAULTS } from './atlas/graph.ts';
export type { Finding, Rule, RuleContext } from './kernel/rules.ts';
export type {
  Match,
  MatchEntity,
  Matcher,
  MatcherOptions,
  MatcherStats,
  MatcherWords,
  RuleName
} from './atlas/match.ts';
export type { EnvelopeTexts, SourceRelationValue } from './kernel/envelope.ts';
export type { ReviewSchema, GazetteVocabulary, PrimarySourceVocabulary } from './kernel/review.ts';
export type { AtlasLiterals } from './atlas/kinds/index.ts';
export type { DatedKindSpec } from './kernel/kinds.ts';
export type { SourceException } from './kernel/exceptions.ts';
export type {
  CanonicalPosition,
  ConsistencyIssue,
  ConsistencyReport,
  NarrativeClaim,
  NarrativeReference
} from './atlas/consistency.ts';
export type { OriginClass, OriginRule } from './kernel/origins.ts';
export type {
  AlignmentRecord,
  AlignmentSlot,
  AlignmentSpan,
  AlignmentVerdict,
  CheckableAlignmentLine,
  CheckableAlignmentSpan,
  CheckableSlotAlignment,
  SlotAlignmentResult,
  SpanCheckIssue,
  SpanCheckIssueCode,
  SpanCheckResult
} from './kernel/alignment.ts';
export type {
  BuildReleaseOptions,
  CorrectionLineRef,
  ProjectOptions,
  Publish,
  PublishDefaults,
  PublishLicense,
  SupportState,
  VerifyResult
} from './publish/index.ts';

// ---------------------------------------------------------------------------------------------
// The pipeline
// ---------------------------------------------------------------------------------------------

/**
 * Records as loaded from YAML, keyed by kind. parse() is what types them.
 * ParsedDataset carries an entry for every registered kind, empty when the
 * dataset has no records of it.
 */
export type RawDataset = Readonly<Record<string, readonly unknown[]>>;
export type ParsedDataset = ParsedRecords;
export interface ResolvedDataset {
  records: ParsedDataset;
  /**
   * Intervals by `kind:id`, for every dated record kind. A problem resolving
   * one record's interval is a finding, never a missing entry: the record
   * keeps its place with the unknown interval as its span.
   */
  intervals: ReadonlyMap<string, ResolvedInterval>;
  /** The derived basis of every claim record, by `kind:id`. */
  basis: ReadonlyMap<string, BasisValue>;
  /** Independent origin counts computed from evidence lineage, by `kind:id`. */
  independentOrigins: ReadonlyMap<string, number>;
  /** Every record of every kind, by `kind:id`. */
  index: ReadonlyMap<string, { kind: string; record: { id: string } }>;
  /** The register this dataset was resolved against, converted once. */
  exceptions: ConvertedExceptions;
  /**
   * What resolving the intervals themselves discovered: an interval that ends
   * before it begins (V15, error) and an `ongoing` downgraded for want of a
   * dated observation (V22, warning).
   */
  findings: readonly Finding[];
}

/**
 * Splicer. Moves upstream from deeptunisia scripts/emit.ts: seven edit
 * operations and the self-check that the rest of the file did not move. The
 * target travels inside the edit, so a call is `applyEdit(text, edit)`.
 */
export type { Edit, EmitResult, Records, Splice, Splicer, Target } from './kernel/splicer.ts';

/**
 * Canonical bytes and the dataset hash. Moves upstream from scripts/canonical.ts.
 * `drop` names the fields a deployment emits but the hash must ignore, so the
 * one hash is reachable without a branch in the kernel.
 */
export interface Canonical {
  project(dataset: unknown, opts?: CanonicalOptions): unknown;
  hash(dataset: unknown, opts?: CanonicalOptions): string;
}
export type { CanonicalOptions };

/** The publisher of one engine, plus the standalone tree verifier. */
export interface EnginePublish extends Publish {
  verifyReleaseTree(dir: string): VerifyResult;
}

// ---------------------------------------------------------------------------------------------
// Deployment: everything that is about one country or one subject
// ---------------------------------------------------------------------------------------------

export interface Deployment {
  name: string;
  time: TimeParameters;

  /** Languages prose is translated into. Optional, defaults to an empty list. */
  translatedLocales?: readonly string[];
  /** Languages a source may be written in. Non-empty, with no duplicates. */
  sourceLanguages: readonly string[];
  /** Default source language when a source omits one. Optional, defaults to 'en'. */
  defaultSourceLanguage?: string;

  /**
   * How a primary source is recognised. Optional; when omitted (and no
   * primarySource alias is given either), the check is disabled and
   * reviewOverclaims returns false.
   */
  gazette?: GazetteVocabulary;
  /** Alias for gazette, for subjects whose primary sources are not gazettes. */
  primarySource?: PrimarySourceVocabulary;
  registry?: { label?: string; idLabel?: string; registries: readonly string[] };
  bbox?: { lonMin: number; lonMax: number; latMin: number; latMax: number };

  /** Labels a review may be signed with, beyond a person's handle. Optional, defaults to empty. */
  reviewerLabels?: readonly string[];

  /**
   * The words an envelope finding carries that a deployment owns: where its
   * escapes are registered (a published file name), and which rule id a
   * basis-override finding names after the pair. A deployment that passes
   * both gets its published message strings back; the defaults name a
   * register and no rule, so the engine itself names no file.
   */
  envelopeTexts?: EnvelopeTexts;

  /** Scoring parameters used by derived indexes. Optional, defaults to the atlas default index. */
  index?: { discount: Record<BasisValue, number> };

  /** Whether the atlas kinds and rules are included. Optional, defaults to included. */
  atlas?: { include?: boolean };

  /**
   * Vocabulary. Required when the atlas is included; optional when it is not.
   * Each list starts from the atlas default and may add or drop entries. The
   * three core lists must be non-empty when the atlas is included, while the
   * remaining lists may be empty or omitted.
   */
  vocabulary?: {
    layers: readonly string[];
    institutionTypes: readonly string[];
    relationshipTypes: readonly string[];
    edgeDirection: Readonly<Record<string, 'directed' | 'symmetric' | 'contextual'>>;
    /** Optional per-relationship-type domain/range endpoint overrides (V14). */
    edgeEndpoints?: Readonly<
      Record<
        string,
        {
          readonly from?: string;
          readonly to?: string;
          readonly fromKinds?: readonly string[];
          readonly toKinds?: readonly string[];
        }
      >
    >;
    influenceChannels?: readonly string[];
    agreementKinds?: readonly string[];
    placeKinds?: readonly string[];
    regionKinds?: readonly string[];
  };

  /** Taxonomy lists a deployment may override. Each provided list must be non-empty. */
  taxonomies?: {
    eventCategories?: readonly string[];
    contractKinds?: readonly string[];
    contractStatuses?: readonly string[];
    licenceKinds?: readonly string[];
    licenceStatuses?: readonly string[];
    declarationKinds?: readonly string[];
    declarationStatuses?: readonly string[];
    educationKinds?: readonly string[];
    companyStatuses?: readonly string[];
    financeRelationshipTypes?: readonly string[];
    influenceRelationshipTypes?: readonly string[];
  };

  /** The year window money amounts may name. Optional; validated when provided. */
  moneyYearRange?: { min: number; max: number };

  /**
   * Name-matcher word lists: the naming conventions of one deployment's
   * country, in folded form or any form foldable to it. The matcher itself
   * is engine code (engine.match); these lists are data. Optional; each list
   * defaults to empty.
   */
  matcher?: {
    particles: readonly string[];
    functionWords: readonly string[];
    splittablePrefixes: readonly string[];
    surnameHeads: readonly string[];
  };

  /** Default matcher options, merged under the options of each engine.match call. */
  matcherOptions?: MatcherOptions;

  /**
   * Defaults for the release-tree publisher (`engine.publish`): the base URL
   * the files will be served under, the licence block, the deployment id in
   * every wrapper, and the citation author. All optional; per-call options
   * override them. Generic defaults apply when neither is given.
   */
  publish?: PublishDefaults;

  /** Record kinds only this deployment has. */
  extraKinds?: readonly KindDefinition[];
  /** Rules only this deployment has. */
  extraRules?: readonly Rule[];
}

// ---------------------------------------------------------------------------------------------
// The engine
// ---------------------------------------------------------------------------------------------

/** The envelope helpers of one engine, wired to that engine's deployment. */
export interface Envelope {
  readonly exceptions: EnvelopeExceptions;
  nonBlank(v: unknown, min?: number): boolean;
  /**
   * The kernel builder, unchanged. It is exposed here so a caller reaches the
   * envelope through the engine, and the deployment reaches it through the
   * gazette check; the generic is kept so record types stay inferred.
   */
  withClaimEnvelope: typeof envelopeBuilder;
  deriveBasis(
    confidence: ConfidenceValue,
    verification: VerificationValue,
    explicit?: BasisValue
  ): BasisValue;
  isBasisUpgrade(authored: BasisValue, derived: BasisValue): boolean;
  reviewOverclaims(method: string | undefined, sources: readonly string[]): boolean;
  readonly Confidence: typeof Confidence;
  readonly Basis: typeof Basis;
  readonly Verification: typeof Verification;
  /** The strict review object, built from this deployment's reviewer labels. */
  readonly ReviewSchema: ReviewSchemaT;
  readonly DisputeSchema: typeof DisputeSchema;
  readonly slug: typeof slug;
  readonly requiredSourceKinds: ReadonlySet<string>;
}

export interface Engine {
  readonly deployment: Deployment;
  readonly time: Time;
  readonly envelope: Envelope;
  readonly kinds: ReadonlyMap<string, KindDefinition>;
  readonly rules: readonly Rule[];
  readonly splicer: Splicer;
  readonly canonical: Canonical;
  /**
   * The release-tree publisher for this deployment: project records into
   * `deepepisteme.api/1.0` documents, build or write a citable release tree,
   * and verify one from disk alone.
   */
  readonly publish: EnginePublish;

  parse(raw: RawDataset, exceptions?: ExceptionRegister): { records: ParsedDataset; findings: Finding[] };
  resolve(records: ParsedDataset, exceptions?: ExceptionRegister): ResolvedDataset;
  /**
   * Run the register over a resolved dataset. `only` limits the run to the
   * named rules (an id or an id the rule covers), for a caller that still runs
   * the rest itself; an id no rule carries is an error, not a silent no-op.
   */
  validate(
    resolved: ResolvedDataset,
    options?: {
      only?: readonly string[];
      verifiedExceptions?: ReadonlySet<string>;
      alignments?: readonly AlignmentRecord[];
      captures?: ReadonlyMap<string, Uint8Array>;
    }
  ): Finding[];
  /**
   * The schema `parse` reads a kind's records with: the kind's object schema,
   * closed over the claim envelope for a claim-bearing kind and the register
   * given here, then any refinements the kind chains after it. For a consumer
   * that parses records one at a time and wants the engine's schema, not a copy
   * of it. An unknown kind is an error, not a schema that accepts everything.
   *
   * The register may be a function. It is then read again at every parse, so a
   * schema built once at start-up answers with the register as it stands when a
   * record is parsed, not as it stood when the schema was built.
   */
  schemaOf(kind: string, register?: ExceptionRegister | (() => ExceptionRegister | undefined)): z.ZodType;
  check(raw: RawDataset, exceptions?: ExceptionRegister): { ok: boolean; findings: Finding[]; resolved?: ResolvedDataset };
  /**
   * V24. The succession chain of every non-seated role over a resolved dataset:
   * each position's predecessor and successor, the handovers that left a gap
   * and the holders who certainly overlapped. The thresholds are the caller's,
   * published beside the counts so the counts can be recomputed. A derivation,
   * not a rule: it raises no finding.
   */
  successions(resolved: ResolvedDataset, thresholds: SuccessionThresholds): Succession;
  /**
   * Build an immutable, bounded, time-aware and basis-aware multi-hop graph
   * view over a resolved dataset using this deployment's `vocabulary.edgeDirection`.
   */
  graph(resolved: ResolvedDataset): GraphView;
  /**
   * The deterministic name matcher, built from this deployment's word lists
   * over the entities a caller passes in. Two engines with different lists
   * answer differently in one process.
   */
  match(entities: readonly MatchEntity[], options?: MatcherOptions): Matcher;
  /**
   * The atomic plain-English slots a record of this kind presents for
   * alignment. A custom kind's own slots hook wins; otherwise built-in kinds
   * get their deterministic default slots and unknown kinds get none.
   */
  slots(kind: string, record: Readonly<Record<string, unknown>>): AlignmentSlot[];
  /** Check alignment span quotes and byte ranges against one captured source. */
  checkAlignment(line: CheckableAlignmentLine, capture: Uint8Array | string): SpanCheckResult;
}

function checkList(name: string, list: readonly string[] | undefined): void {
  if (!Array.isArray(list) || list.length === 0) {
    throw new Error(`deployment: ${name} must be a non-empty list`);
  }
  if (new Set(list).size !== list.length) {
    throw new Error(`deployment: ${name} has a duplicate entry`);
  }
}

function checkOptionalList(name: string, list: readonly string[] | undefined): void {
  if (list === undefined) return;
  if (!Array.isArray(list)) {
    throw new Error(`deployment: ${name} must be a list`);
  }
  if (new Set(list).size !== list.length) {
    throw new Error(`deployment: ${name} has a duplicate entry`);
  }
}

const DIRECTIONS = new Set(['directed', 'symmetric', 'contextual']);
const BASIS_VALUES: readonly BasisValue[] = ['documented', 'reported', 'inferred', 'unsubstantiated'];
const ATLAS_KIND_NAMES: readonly string[] = [
  'institution',
  'role',
  'person',
  'position',
  'relationship',
  'event',
  'era',
  'agreement',
  'world-claim',
  'company',
  'contract',
  'licence',
  'vacancy',
  'declaration',
  'education',
  'place',
  'group-layer'
];
const TAXONOMY_KEYS = [
  'eventCategories',
  'contractKinds',
  'contractStatuses',
  'licenceKinds',
  'licenceStatuses',
  'declarationKinds',
  'declarationStatuses',
  'educationKinds',
  'companyStatuses',
  'financeRelationshipTypes',
  'influenceRelationshipTypes'
] as const;

function validateDeployment(d: Deployment): void {
  if (typeof d?.name !== 'string' || !nonBlank(d.name, 2)) {
    throw new Error('deployment: name must be at least 2 non-blank characters');
  }

  const atlasIncluded = d.atlas?.include !== false;
  if (d.atlas?.include !== undefined && typeof d.atlas.include !== 'boolean') {
    throw new Error('deployment: atlas.include must be a boolean when present');
  }

  checkOptionalList('translatedLocales', d.translatedLocales);
  checkList('sourceLanguages', d.sourceLanguages);
  const defaultSourceLanguage = d.defaultSourceLanguage ?? 'en';
  if (typeof defaultSourceLanguage !== 'string' || !nonBlank(defaultSourceLanguage)) {
    throw new Error('deployment: defaultSourceLanguage must be a non-blank string when present');
  }
  if (!d.sourceLanguages.includes(defaultSourceLanguage)) {
    throw new Error(
      `deployment: defaultSourceLanguage "${defaultSourceLanguage}" must be in sourceLanguages; sourceLanguages must include "en", the default the source kind applies`
    );
  }

  if (d.gazette !== undefined) {
    if (!Array.isArray(d.gazette?.vocabulary)) throw new Error('deployment: gazette.vocabulary must be a list');
    if (!Array.isArray(d.gazette?.sourcePrefixes)) throw new Error('deployment: gazette.sourcePrefixes must be a list');
    checkOptionalList('gazette.vocabulary', d.gazette.vocabulary);
    checkOptionalList('gazette.sourcePrefixes', d.gazette.sourcePrefixes);
  }
  if (d.primarySource !== undefined) {
    if (!Array.isArray(d.primarySource?.vocabulary)) throw new Error('deployment: primarySource.vocabulary must be a list');
    if (!Array.isArray(d.primarySource?.sourcePrefixes)) {
      throw new Error('deployment: primarySource.sourcePrefixes must be a list');
    }
    checkOptionalList('primarySource.vocabulary', d.primarySource.vocabulary);
    checkOptionalList('primarySource.sourcePrefixes', d.primarySource.sourcePrefixes);
  }
  checkOptionalList('registry.registries', d.registry?.registries);

  if (d.bbox !== undefined) {
    const b = d.bbox as { lonMin?: unknown; lonMax?: unknown; latMin?: unknown; latMax?: unknown };
    for (const key of ['lonMin', 'lonMax', 'latMin', 'latMax'] as const) {
      if (typeof b[key] !== 'number' || !Number.isFinite(b[key])) {
        throw new Error(`deployment: bbox.${key} must be a finite number`);
      }
    }
    const box = b as { lonMin: number; lonMax: number; latMin: number; latMax: number };
    if (!(-180 <= box.lonMin && box.lonMin <= box.lonMax && box.lonMax <= 180)) {
      throw new Error('deployment: bbox must satisfy -180 <= lonMin <= lonMax <= 180');
    }
    if (!(-90 <= box.latMin && box.latMin <= box.latMax && box.latMax <= 90)) {
      throw new Error('deployment: bbox must satisfy -90 <= latMin <= latMax <= 90');
    }
  }

  const v = d.vocabulary;
  if (atlasIncluded) {
    checkList('vocabulary.layers', v?.layers);
    checkList('vocabulary.institutionTypes', v?.institutionTypes);
    checkList('vocabulary.relationshipTypes', v?.relationshipTypes);
    checkOptionalList('vocabulary.influenceChannels', v?.influenceChannels);
    checkOptionalList('vocabulary.agreementKinds', v?.agreementKinds);
    checkOptionalList('vocabulary.placeKinds', v?.placeKinds);
    checkOptionalList('vocabulary.regionKinds', v?.regionKinds);
    const vocab = v as NonNullable<typeof v>;
    const types = new Set(vocab.relationshipTypes);
    const directed = Object.keys(vocab.edgeDirection ?? {});
    for (const type of vocab.relationshipTypes) {
      const dir = vocab.edgeDirection?.[type];
      if (!dir) throw new Error(`deployment: edgeDirection has no entry for relationship type "${type}"`);
      if (!DIRECTIONS.has(dir)) {
        throw new Error(`deployment: edgeDirection["${type}"] is "${dir}", not one of directed, symmetric, contextual`);
      }
    }
    for (const key of directed) {
      if (!types.has(key)) {
        throw new Error(`deployment: edgeDirection names "${key}", which is not a relationship type`);
      }
    }
    if (vocab.edgeEndpoints !== undefined) {
      if (typeof vocab.edgeEndpoints !== 'object' || vocab.edgeEndpoints === null || Array.isArray(vocab.edgeEndpoints)) {
        throw new Error('deployment: vocabulary.edgeEndpoints must be an object');
      }
      for (const [type, rule] of Object.entries(vocab.edgeEndpoints)) {
        if (!types.has(type)) {
          throw new Error(`deployment: edgeEndpoints names "${type}", which is not a relationship type`);
        }
        if (typeof rule !== 'object' || rule === null || Array.isArray(rule)) {
          throw new Error(`deployment: edgeEndpoints["${type}"] must be an object`);
        }
        for (const key of ['fromKinds', 'toKinds'] as const) {
          if (rule[key] !== undefined) checkList(`vocabulary.edgeEndpoints["${type}"].${key}`, rule[key]);
        }
        for (const key of ['from', 'to'] as const) {
          if (rule[key] !== undefined && (typeof rule[key] !== 'string' || !nonBlank(rule[key]))) {
            throw new Error(`deployment: edgeEndpoints["${type}"].${key} must be a non-blank string`);
          }
        }
      }
    }
  } else if (v !== undefined) {
    checkOptionalList('vocabulary.layers', v.layers);
    checkOptionalList('vocabulary.institutionTypes', v.institutionTypes);
    checkOptionalList('vocabulary.relationshipTypes', v.relationshipTypes);
    checkOptionalList('vocabulary.influenceChannels', v.influenceChannels);
    checkOptionalList('vocabulary.agreementKinds', v.agreementKinds);
    checkOptionalList('vocabulary.placeKinds', v.placeKinds);
    checkOptionalList('vocabulary.regionKinds', v.regionKinds);
  }

  if (d.taxonomies !== undefined) {
    for (const key of TAXONOMY_KEYS) {
      if (d.taxonomies[key] !== undefined) checkList(`taxonomies.${key}`, d.taxonomies[key]);
    }
  }

  if (d.moneyYearRange !== undefined) {
    const range = d.moneyYearRange as { min?: unknown; max?: unknown };
    if (
      typeof range.min !== 'number' ||
      typeof range.max !== 'number' ||
      !Number.isInteger(range.min) ||
      !Number.isInteger(range.max) ||
      range.min > range.max
    ) {
      throw new Error('deployment: moneyYearRange must be finite integers with min <= max');
    }
  }

  if (d.matcher !== undefined) {
    for (const list of ['particles', 'functionWords', 'splittablePrefixes', 'surnameHeads'] as const) {
      const words = d.matcher?.[list];
      if (!Array.isArray(words)) throw new Error(`deployment: matcher.${list} must be a list`);
      if (new Set(words).size !== words.length) {
        throw new Error(`deployment: matcher.${list} has a duplicate entry`);
      }
    }
  }

  if (d.reviewerLabels !== undefined) {
    if (!Array.isArray(d.reviewerLabels)) {
      throw new Error('deployment: reviewerLabels must be a list (it may be empty)');
    }
    for (const label of d.reviewerLabels) {
      if (typeof label !== 'string' || !nonBlank(label, 2)) {
        throw new Error('deployment: every reviewer label must be at least 2 non-blank characters');
      }
    }
  }

  if (d.envelopeTexts !== undefined) {
    const texts = d.envelopeTexts as { exceptionFile?: unknown; basisOverrideRule?: unknown };
    if (texts.exceptionFile !== undefined && (typeof texts.exceptionFile !== 'string' || !nonBlank(texts.exceptionFile))) {
      throw new Error('deployment: envelopeTexts.exceptionFile must be a non-blank string when present');
    }
    if (
      texts.basisOverrideRule !== undefined &&
      (typeof texts.basisOverrideRule !== 'string' || !nonBlank(texts.basisOverrideRule))
    ) {
      throw new Error('deployment: envelopeTexts.basisOverrideRule must be a non-blank string when present');
    }
  }

  if (d.index !== undefined) {
    for (const basis of BASIS_VALUES) {
      const weight = d.index?.discount?.[basis];
      if (typeof weight !== 'number' || !(weight >= 0) || !(weight <= 1)) {
        throw new Error(`deployment: index.discount.${basis} must be a number between 0 and 1`);
      }
    }
  }

  if (d.extraKinds) {
    const seen = new Set<string>();
    for (const k of d.extraKinds) {
      if (!nonBlank(k.kind)) throw new Error('deployment: extraKinds entries need a kind name');
      if (seen.has(k.kind)) throw new Error(`deployment: extraKinds repeats "${k.kind}"`);
      if (k.layer !== 'kernel' && k.layer !== 'atlas' && k.layer !== 'deployment') {
        throw new Error(`deployment: extraKinds "${k.kind}" has no valid layer`);
      }
      if (k.bearsClaims) objectSchemaOf(k);
      if ((KERNEL_KIND_NAMES as readonly string[]).includes(k.kind)) {
        throw new Error(`deployment: extraKinds names "${k.kind}", which is a kernel kind`);
      }
      if (atlasIncluded && ATLAS_KIND_NAMES.includes(k.kind)) {
        throw new Error(`deployment: extraKinds names "${k.kind}", which is an atlas kind`);
      }
      seen.add(k.kind);
    }
  }
  if (d.extraRules) {
    const seen = new Set<string>();
    for (const r of d.extraRules) {
      if (!nonBlank(r.id)) throw new Error('deployment: extraRules entries need an id');
      if (seen.has(r.id)) throw new Error(`deployment: extraRules repeats "${r.id}"`);
      seen.add(r.id);
    }
  }

  if (d.publish !== undefined) {
    const p = d.publish as Record<string, unknown>;
    for (const key of [
      'baseUrl',
      'pageBaseUrl',
      'deploymentId',
      'jurisdiction',
      'authorName',
      'affiliation',
      'tagPrefix',
      'exceptionRegisterFile'
    ]) {
      if (p[key] !== undefined && (typeof p[key] !== 'string' || !nonBlank(p[key] as string))) {
        throw new Error(`deployment: publish.${key} must be a non-blank string when present`);
      }
    }
    if (p.license !== undefined) {
      const lic = p.license as { id?: unknown; url?: unknown; attribution?: unknown };
      if (typeof lic?.id !== 'string' || !nonBlank(lic.id)) {
        throw new Error('deployment: publish.license.id must be a non-blank string when present');
      }
      if (typeof lic.url !== 'string' || !nonBlank(lic.url)) {
        throw new Error('deployment: publish.license.url must be a non-blank string when present');
      }
      if (lic.attribution !== undefined && (typeof lic.attribution !== 'string' || !nonBlank(lic.attribution))) {
        throw new Error('deployment: publish.license.attribution must be a non-blank string when present');
      }
    }
  }
}

/**
 * The only way to get an Engine. Validates the deployment (a malformed one is a
 * programming error, not a data finding) and returns self-contained functions.
 */
export function createEngine(deployment: Deployment): Engine {
  validateDeployment(deployment);

  const time = createTime(deployment.time);
  const atlasIncluded = deployment.atlas?.include !== false;
  const translatedLocales = deployment.translatedLocales ?? [];
  const reviewerLabels = deployment.reviewerLabels ?? [];
  const gazetteVocabulary: GazetteVocabulary = deployment.gazette ??
    deployment.primarySource ?? { vocabulary: [], sourcePrefixes: [] };

  /** The review schema is the deployment's: its labels decide who may sign. */
  const review = createReviewSchema(reviewerLabels);

  const literals: KindLiterals = {
    sourceLanguages: deployment.sourceLanguages,
    defaultSourceLanguage: deployment.defaultSourceLanguage ?? 'en',
    translatedLocales,
    review
  };

  /** The atlas kinds' literals: the vocabulary and the box are the deployment's. */
  const atlasLiterals: AtlasLiterals = {
    name: deployment.name,
    translatedLocales,
    review,
    institutionTypes: deployment.vocabulary?.institutionTypes ?? [],
    layers: deployment.vocabulary?.layers ?? [],
    relationshipTypes: deployment.vocabulary?.relationshipTypes ?? [],
    influenceChannels: deployment.vocabulary?.influenceChannels,
    agreementKinds: deployment.vocabulary?.agreementKinds,
    placeKinds: deployment.vocabulary?.placeKinds,
    registries: deployment.registry?.registries ?? [],
    bbox: deployment.bbox,
    moneyYearRange: deployment.moneyYearRange,
    eventCategories: deployment.taxonomies?.eventCategories,
    contractKinds: deployment.taxonomies?.contractKinds,
    contractStatuses: deployment.taxonomies?.contractStatuses,
    licenceKinds: deployment.taxonomies?.licenceKinds,
    licenceStatuses: deployment.taxonomies?.licenceStatuses,
    declarationKinds: deployment.taxonomies?.declarationKinds,
    declarationStatuses: deployment.taxonomies?.declarationStatuses,
    educationKinds: deployment.taxonomies?.educationKinds,
    companyStatuses: deployment.taxonomies?.companyStatuses,
    financeRelationshipTypes: deployment.taxonomies?.financeRelationshipTypes,
    influenceRelationshipTypes: deployment.taxonomies?.influenceRelationshipTypes
  };

  const kinds: KindDefinition[] = [
    ...createKernelKinds(literals),
    ...(atlasIncluded ? createAtlasKinds(atlasLiterals) : []),
    ...(deployment.extraKinds ?? [])
  ];
  const kindMap: ReadonlyMap<string, KindDefinition> = new Map(kinds.map((k) => [k.kind, k]));
  const claimKinds: ReadonlySet<string> = new Set(kinds.filter((k) => k.bearsClaims).map((k) => k.kind));
  const sourceRequiredKinds: ReadonlySet<string> = new Set(
    kinds.filter((k) => k.requiresSources === true).map((k) => k.kind)
  );
  /** The registries a company registration may name, for the rules that read them. */
  const registries: ReadonlySet<string> = new Set(deployment.registry?.registries ?? []);

  const envelope: Envelope = Object.freeze({
    exceptions: NO_EXCEPTIONS,
    nonBlank,
    withClaimEnvelope: envelopeBuilder,
    deriveBasis,
    isBasisUpgrade,
    reviewOverclaims: (method: string | undefined, sources: readonly string[]) =>
      reviewOverclaimsIn(gazetteVocabulary, method, sources),
    Confidence,
    Basis,
    Verification,
    ReviewSchema: review,
    DisputeSchema,
    slug,
    requiredSourceKinds: sourceRequiredKinds
  });

  /**
   * Stage 1. Every record through its kind's schema; a schema-level problem is
   * a finding, never a thrown error. The register is converted once per call,
   * so it is the register this call was given that decides which records parse
   * and which findings stand.
   */
  function parse(raw: RawDataset, register?: ExceptionRegister): { records: ParsedDataset; findings: Finding[] } {
    const exceptions = convertRegister(register, time.cutoff);
    const findings: Finding[] = [];

    for (const entry of exceptions.expired) {
      findings.push({
        rule: entry.findingRule,
        severity: 'error',
        ...(entry.record ? { record: entry.record } : {}),
        message: `the exception "${entry.key}" no longer counts: ${entry.detail}; source the record, fix it, or re-justify it with a new deadline`
      });
    }

    const records: Record<string, { id: string }[]> = {};
    const named = Object.keys(raw);
    const order = [...kindMap.keys(), ...named.filter((kind) => !kindMap.has(kind))];

    for (const kind of order) {
      const def = kindMap.get(kind);
      if (!def) {
        findings.push({
          rule: SCHEMA_RULE,
          severity: 'error',
          message: `unknown kind "${kind}": the engine has no schema for it, so its records are not read`
        });
        continue;
      }

      const out: { id: string }[] = [];
      records[kind] = out;
      const list = raw[kind];
      if (list === undefined) continue;
      if (!Array.isArray(list)) {
        findings.push({
          rule: SCHEMA_RULE,
          severity: 'error',
          message: `kind "${kind}" must be a list of records`
        });
        continue;
      }

      const schema = envelopedSchema(def, exceptions, deployment.envelopeTexts);
      list.forEach((entry, index) => {
        const label = recordLabel(entry, index);
        const result = schema.safeParse(entry);
        if (result.success) {
          out.push(result.data as { id: string });
          return;
        }
        for (const issue of result.error.issues) {
          const path = issue.path.length ? `${issue.path.join('.')}: ` : '';
          findings.push({
            rule: issueRule(issue),
            severity: 'error',
            record: { kind, id: label },
            message: `${kind} ${label}: ${path}${issue.message}`
          });
        }
      });
    }

    return { records, findings };
  }

  /**
   * Stage 2. The id index, the derived basis of every claim record and the
   * interval of every dated record: what the rules read, and nothing the site
   * alone needs.
   *
   * An interval is settled the way the consumer's build settles it: `ongoing`
   * is checked against the record's latest dated source and downgraded (with a
   * warning) when no observation is recent enough, and a dated end past the
   * cutoff is pulled back to it and marked `trimmed`, so nothing is ever
   * asserted past the horizon. A record whose interval cannot resolve at all
   * is a finding (V15), not a thrown error: the record keeps its place with
   * the unknown interval as its span.
   */
  function resolveTs(records: ParsedDataset, register?: ExceptionRegister): ResolvedDataset {
    const index = new Map<string, { kind: string; record: { id: string } }>();
    const basis = new Map<string, BasisValue>();
    const independentOrigins = new Map<string, number>();
    for (const [kind, list] of Object.entries(records)) {
      for (const record of list) {
        const key = `${kind}:${record.id}`;
        if (!index.has(key)) index.set(key, { kind, record });
        if (!claimKinds.has(kind)) continue;
        const r = record as unknown as {
          confidence?: ConfidenceValue;
          verification?: VerificationValue;
          basis?: BasisValue;
          evidence?: unknown;
        };
        if (r.confidence && r.verification) basis.set(key, deriveBasis(r.confidence, r.verification, r.basis));
        const evidence = Array.isArray(r.evidence) ? (r.evidence as readonly EvidenceLike[]) : undefined;
        if (evidence !== undefined && evidence.length > 0) {
          const origins = countOrigins(evidence);
          if (origins !== undefined) independentOrigins.set(key, origins);
        }
      }
    }

    const intervals = new Map<string, ResolvedInterval>();
    const findings: Finding[] = [];

    // Latest publication date among a record's sources: the observation an
    // `ongoing` interval is settled against. An undated source contributes
    // nothing, so an interval citing only those cannot be confirmed at the
    // cutoff.
    const sourceDates = new Map<string, number>();
    for (const source of (records.source ?? []) as unknown as { id?: unknown; date?: unknown }[]) {
      if (typeof source.id !== 'string' || typeof source.date !== 'string') continue;
      const t = Date.parse(source.date);
      if (!Number.isNaN(t)) sourceDates.set(source.id, t);
    }

    for (const def of [...kindMap.values()].filter((k) => k.dated)) {
      const dated = def.dated as DatedKindSpec;
      for (const record of (records[def.kind] ?? []) as unknown as Record<string, unknown>[]) {
        const id = typeof record.id === 'string' ? record.id : '';
        const spec = dated.spec(record);
        const opts = dated.allowEnvelopeTrim
          ? { allowEnvelopeTrim: dated.allowEnvelopeTrim(record) }
          : undefined;

        let interval: ResolvedInterval;
        try {
          interval = time.resolveInterval(spec.start ?? undefined, spec.end ?? undefined, opts);
        } catch (e) {
          // V15: the resolver's own message names the tokens; the finding
          // names the record. The fallback keeps the record's place in the
          // index so the rest of the run can still reach it.
          findings.push({
            rule: 'V15',
            severity: 'error',
            record: { kind: def.kind, id },
            message: (e as Error).message
          });
          interval = time.resolveInterval(undefined, undefined, opts);
        }

        if (dated.settled) {
          if (interval.status === 'ongoing') {
            let latest: number | null = null;
            for (const sourceId of Array.isArray(record.sources) ? record.sources : []) {
              if (typeof sourceId !== 'string') continue;
              const t = sourceDates.get(sourceId);
              if (t !== undefined && (latest === null || t > latest)) latest = t;
            }
            const settled = time.applyOngoingObservation(interval, latest);
            if (settled.status !== 'ongoing') {
              findings.push({
                rule: 'V22',
                severity: 'warning',
                record: { kind: def.kind, id },
                message: 'ongoing with no source dated within 90 days of the cutoff — downgraded to last-verified'
              });
            }
            interval = settled;
          }

          if (interval.endLatest !== null && interval.endLatest > time.cutoff) {
            // The cutoff contract: the authored token stays in `raw` and the
            // clamp is published as `trimmed` (V22). A start that can now fall
            // after the lowered end is clamped down to it and flagged.
            const endLatest = time.cutoff;
            const endEarliest = interval.endEarliest !== null ? Math.min(interval.endEarliest, endLatest) : null;
            const startLatest = interval.startLatest > endLatest ? endLatest : interval.startLatest;
            interval = {
              ...interval,
              endEarliest,
              endLatest,
              startLatest,
              startClamped: interval.startClamped || startLatest < interval.startLatest,
              lastObserved: interval.lastObserved !== null ? Math.min(interval.lastObserved, endLatest) : null,
              trimmed: true
            };
          }
        }

        intervals.set(`${def.kind}:${id}`, interval);
      }
    }

    return {
      records,
      intervals,
      basis,
      independentOrigins,
      index,
      exceptions: convertRegister(register, time.cutoff),
      findings
    };
  }

  const CONFIDENCE_VALUES = new Set(['A', 'B', 'C', 'D']);
  const VERIFICATION_VALUES = new Set(['unflagged', 'verified', 'needs-primary-source', 'disputed']);
  const BASIS_ENUM_VALUES = new Set(['documented', 'reported', 'inferred', 'unsubstantiated']);

  /**
   * The small evidence projection the resolve batch sends to Rust: each entry
   * is checked structurally against EvidenceLike and reduced to its optional
   * lineage steps. Undefined or null evidence is omitted; structurally invalid
   * evidence returns null so resolve falls back to TypeScript.
   */
  function evidenceWire(
    evidence: unknown
  ): { ok: true; value?: Array<Record<string, unknown>> } | { ok: false } {
    if (evidence === undefined || evidence === null) return { ok: true };
    if (!Array.isArray(evidence)) return { ok: false };
    const out: Array<Record<string, unknown>> = [];
    for (const entry of evidence) {
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return { ok: false };
      const record = entry as Record<string, unknown>;
      const lineage = record.lineage;
      if (lineage === undefined || lineage === null) {
        out.push({});
        continue;
      }
      if (!Array.isArray(lineage)) return { ok: false };
      const steps: Array<Record<string, unknown>> = [];
      for (const step of lineage) {
        if (typeof step !== 'object' || step === null || Array.isArray(step)) return { ok: false };
        const stepRecord = step as Record<string, unknown>;
        if (typeof stepRecord.publisher !== 'string') return { ok: false };
        if (
          stepRecord.url !== undefined &&
          stepRecord.url !== null &&
          typeof stepRecord.url !== 'string'
        ) {
          return { ok: false };
        }
        steps.push({
          publisher: stepRecord.publisher,
          ...(typeof stepRecord.url === 'string' ? { url: stepRecord.url } : {})
        });
      }
      out.push({ lineage: steps });
    }
    return { ok: true, value: out };
  }

  function buildResolveBatchInput(
    records: ParsedDataset,
    register: ExceptionRegister | undefined
  ): Record<string, unknown> | null {
    const sources: Array<{ id: string; date: string | null }> = [];
    for (const source of (records.source ?? []) as unknown as Array<Record<string, unknown>>) {
      if (!source || typeof source.id !== 'string') continue;
      sources.push({ id: source.id, date: typeof source.date === 'string' ? source.date : null });
    }

    const claims: Array<Record<string, unknown>> = [];
    for (const [kind, list] of Object.entries(records)) {
      if (!claimKinds.has(kind)) continue;
      for (const record of list) {
        const r = record as unknown as {
          id?: unknown;
          confidence?: unknown;
          verification?: unknown;
          basis?: unknown;
          evidence?: unknown;
        };
        if (typeof r.id !== 'string') return null;
        if (r.confidence !== undefined && r.confidence !== null && !CONFIDENCE_VALUES.has(r.confidence as string)) {
          return null;
        }
        if (
          r.verification !== undefined &&
          r.verification !== null &&
          !VERIFICATION_VALUES.has(r.verification as string)
        ) {
          return null;
        }
        if (r.basis !== undefined && r.basis !== null && !BASIS_ENUM_VALUES.has(r.basis as string)) return null;
        const wireEvidence = evidenceWire(r.evidence);
        if (!wireEvidence.ok) return null;
        claims.push({
          kind,
          id: r.id,
          confidence: r.confidence ?? undefined,
          verification: r.verification ?? undefined,
          basis: r.basis ?? undefined,
          ...(wireEvidence.value !== undefined ? { evidence: wireEvidence.value } : {})
        });
      }
    }

    const dated: Array<Record<string, unknown>> = [];
    for (const def of [...kindMap.values()].filter((k) => k.dated)) {
      const datedSpec = def.dated as DatedKindSpec;
      for (const record of (records[def.kind] ?? []) as unknown as Array<Record<string, unknown>>) {
        const spec = datedSpec.spec(record);
        if (spec.start !== undefined && spec.start !== null && typeof spec.start !== 'string') return null;
        if (spec.end !== undefined && spec.end !== null && typeof spec.end !== 'string') return null;
        dated.push({
          kind: def.kind,
          id: typeof record.id === 'string' ? record.id : '',
          start: spec.start ?? null,
          end: spec.end ?? null,
          allowEnvelopeTrim: datedSpec.allowEnvelopeTrim ? datedSpec.allowEnvelopeTrim(record) : false,
          settled: Boolean(datedSpec.settled),
          sources: Array.isArray(record.sources)
            ? record.sources.filter((sourceId): sourceId is string => typeof sourceId === 'string')
            : []
        });
      }
    }

    return {
      time: deployment.time,
      sources,
      claims,
      dated,
      ...(register !== undefined ? { register } : {})
    };
  }

  function convertedFromRustWire(wire: RustConvertedExceptions, register: ExceptionRegister | undefined): ConvertedExceptions {
    if (
      !register &&
      wire.emptySources.length === 0 &&
      wire.basisOverrides.length === 0 &&
      wire.gradeAPrimary.length === 0 &&
      wire.expired.length === 0
    ) {
      return NO_EXCEPTIONS;
    }
    return Object.freeze({
      emptySources: Object.freeze(new Set(wire.emptySources)) as ReadonlySet<string>,
      basisOverrides: Object.freeze(new Set(wire.basisOverrides)) as ReadonlySet<string>,
      gradeAPrimary: Object.freeze(new Set(wire.gradeAPrimary)) as ReadonlySet<string>,
      expired: Object.freeze(wire.expired.map((entry) => ({ ...entry }))) as readonly ConvertedExceptions['expired'][number][]
    }) as ConvertedExceptions;
  }

  function resolvedFromRust(
    records: ParsedDataset,
    out: ResolveBatchOutput,
    register: ExceptionRegister | undefined
  ): ResolvedDataset {
    const index = new Map<string, { kind: string; record: { id: string } }>();
    for (const [kind, list] of Object.entries(records)) {
      for (const record of list) {
        const key = `${kind}:${record.id}`;
        if (!index.has(key)) index.set(key, { kind, record });
      }
    }
    return {
      records,
      intervals: new Map(out.intervals as Array<[string, ResolvedInterval]>),
      basis: new Map(out.basis as Array<[string, BasisValue]>),
      independentOrigins: new Map(out.independentOrigins ?? []),
      index,
      exceptions: convertedFromRustWire(out.exceptions, register),
      findings: out.findings
    };
  }

  function resolve(records: ParsedDataset, register?: ExceptionRegister): ResolvedDataset {
    if (useRustBackend()) {
      const input = buildResolveBatchInput(records, register);
      if (input !== null) {
        const rustOut = rustResolveBatch(input);
        if (rustOut !== null) {
          if (isShadowMode()) {
            const ts = resolveTs(records, register);
            assertShadowParity('engine.resolve', resolvedFromRust(records, rustOut, register), ts);
            return ts;
          }
          return resolvedFromRust(records, rustOut, register);
        }
      }
    }
    return resolveTs(records, register);
  }

  /**
   * Stage 3. Every rule in register order over the resolved dataset. A rule
   * that throws is a bug in the rule, not a finding about the data, so it is
   * not caught here.
   */
  function validate(
    resolved: ResolvedDataset,
    options?: {
      only?: readonly string[];
      verifiedExceptions?: ReadonlySet<string>;
      alignments?: readonly AlignmentRecord[];
      captures?: ReadonlyMap<string, Uint8Array>;
    }
  ): Finding[] {
    let selected = rules;
    if (options?.only) {
      const known = new Set(rules.flatMap((r) => [r.id, ...(r.covers ?? [])]));
      const unknown = options.only.filter((id) => !known.has(id));
      if (unknown.length) throw new Error(`validate: no rule carries ${unknown.join(', ')}`);
      const wanted = new Set(options.only);
      selected = rules.filter((r) => wanted.has(r.id) || (r.covers ?? []).some((id) => wanted.has(id)));
    }
    const ctx: RuleContext = {
      records: resolved.records,
      exceptions: resolved.exceptions,
      claimKinds,
      registries,
      sourceRequiredKinds,
      verifiedExceptions: options?.verifiedExceptions,
      ...(deployment.vocabulary?.edgeEndpoints !== undefined
        ? { directionEndpoints: deployment.vocabulary.edgeEndpoints }
        : {}),
      resolved: {
        index: resolved.index,
        basis: resolved.basis,
        intervals: resolved.intervals,
        independentOrigins: resolved.independentOrigins,
        cutoff: time.cutoff
      },
      ...(options?.alignments !== undefined ? { alignments: options.alignments } : {}),
      ...(options?.captures !== undefined ? { captures: options.captures } : {})
    };
    if (useRustBackend()) {
      const kernelRuleSet = new Set<Rule>(KERNEL_RULES);
      const kernelSelected = selected.filter((rule) => kernelRuleSet.has(rule));
      if (kernelSelected.length > 0) {
        const rustFindings = rustRunKernelRules(
          ctx,
          kernelSelected.map((rule) => rule.id)
        );
        if (rustFindings !== null) {
          const findings: Finding[] = [];
          let kernelEmitted = false;
          for (const rule of selected) {
            if (kernelRuleSet.has(rule)) {
              if (!kernelEmitted) {
                findings.push(...rustFindings);
                kernelEmitted = true;
              }
              continue;
            }
            findings.push(...rule.run(ctx));
          }
          if (isShadowMode()) {
            const tsFindings: Finding[] = [];
            for (const rule of selected) tsFindings.push(...rule.run(ctx));
            assertShadowParity('engine.validate', findings, tsFindings);
            return tsFindings;
          }
          return findings;
        }
      }
    }
    const findings: Finding[] = [];
    for (const rule of selected) findings.push(...rule.run(ctx));
    return findings;
  }

  const splicer = createSplicer();

  const canonical: Canonical = Object.freeze({
    project: (dataset: unknown, opts?: CanonicalOptions) => canonicalProject(dataset, opts),
    hash: (dataset: unknown, opts?: CanonicalOptions) => canonicalHash(dataset, opts)
  });

  const publishDefaults: PublishDefaults = {
    ...(deployment.publish ?? {}),
    ...(deployment.publish?.exceptionRegisterFile === undefined &&
    deployment.envelopeTexts?.exceptionFile !== undefined
      ? { exceptionRegisterFile: deployment.envelopeTexts.exceptionFile }
      : {})
  };
  const publish: EnginePublish = Object.freeze({
    ...createPublish({
      deploymentName: deployment.name,
      translatedLocales,
      kinds: kindMap,
      claimKinds,
      requiredSourceKinds: sourceRequiredKinds,
      cutoffMs: time.cutoff,
      defaults: publishDefaults
    }),
    verifyReleaseTree
  });

  const rules: readonly Rule[] = Object.freeze([
    ...KERNEL_RULES,
    ...(atlasIncluded ? ATLAS_RULES : []),
    ...(deployment.extraRules ?? [])
  ]);

  /** Stage 2.5: the schema a kind is parsed with, for a caller that reads records one at a time. */
  function schemaOf(
    kind: string,
    register?: ExceptionRegister | (() => ExceptionRegister | undefined)
  ): z.ZodType {
    const def = kindMap.get(kind);
    if (!def) throw new Error(`schemaOf: the engine has no kind "${kind}"`);
    const exceptions =
      typeof register === 'function'
        ? () => convertRegister(register(), time.cutoff)
        : convertRegister(register, time.cutoff);
    return envelopedSchema(def, exceptions, deployment.envelopeTexts);
  }

  /**
   * The name matcher: deployment word lists, closed over. Built per call,
   * so the entity set is the caller's and nothing matcher-shaped survives
   * between engines.
   */
  function match(entities: readonly MatchEntity[], options?: MatcherOptions): Matcher {
    const words = {
      particles: deployment.matcher?.particles ?? [],
      functionWords: deployment.matcher?.functionWords ?? [],
      splittablePrefixes: deployment.matcher?.splittablePrefixes ?? [],
      surnameHeads: deployment.matcher?.surnameHeads ?? []
    };
    return createMatcher(entities, words, { ...deployment.matcherOptions, ...options });
  }

  const engine: Engine = {
    deployment,
    time,
    envelope,
    kinds: kindMap,
    rules,
    splicer,
    canonical,
    publish,
    parse,
    resolve,
    validate,
    schemaOf,
    check(raw: RawDataset, register?: ExceptionRegister) {
      const parsed = parse(raw, register);
      if (parsed.findings.some((f) => f.severity === 'error')) {
        return { ok: false, findings: parsed.findings };
      }
      const resolved = resolve(parsed.records, register);
      const findings = [...parsed.findings, ...resolved.findings, ...validate(resolved)];
      return { ok: !findings.some((f) => f.severity === 'error'), findings, resolved };
    },
    successions(resolved: ResolvedDataset, thresholds: SuccessionThresholds) {
      return deriveSuccessions({ records: resolved.records, intervals: resolved.intervals, cutoff: time.cutoff }, thresholds);
    },
    graph(resolved: ResolvedDataset): GraphView {
      return createGraphView({
        records: resolved.records,
        intervals: resolved.intervals,
        basis: resolved.basis,
        time,
        edgeDirection: deployment.vocabulary?.edgeDirection
      });
    },
    match,
    slots(kind: string, record: Readonly<Record<string, unknown>>): AlignmentSlot[] {
      return (
        kindMap.get(kind)?.slots?.(record as Record<string, unknown>) ??
        defaultSlotsForKind(kind, record)
      );
    },
    checkAlignment(line: CheckableAlignmentLine, capture: Uint8Array | string): SpanCheckResult {
      return checkAlignmentSpan(line, capture);
    }
  };

  return Object.freeze(engine);
}

/** The record label a finding names: the authored id, or its position. */
function recordLabel(entry: unknown, index: number): string {
  if (entry && typeof entry === 'object' && 'id' in entry) {
    const id = (entry as { id: unknown }).id;
    if (typeof id === 'string' && id.length > 0) return id;
  }
  return `#${index}`;
}

/** The atlas defaults a deployment starts from. */
export { atlasDefaults } from './atlas/vocabulary.ts';
export { createTime };
