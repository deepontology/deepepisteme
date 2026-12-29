/**
 * index.ts: public entry point.
 *
 * `createEngine(deployment)` (src/engine.ts) returns a time model and the
 * claim envelope, wired to one deployment. `createTime(parameters)` is
 * exported separately because a browser bundle needs dates and nothing else.
 */

export { createEngine, GRAPH_DEFAULTS } from './engine.ts';
export { createTime } from './kernel/time.ts';
export { atlasDefaults, atlasTaxonomies, DEFAULT_MONEY_YEAR_RANGE } from './atlas/vocabulary.ts';
export { createMatcher, normalise } from './atlas/match.ts';

export type { Time } from './kernel/time.ts';
export type {
  AtlasLiterals,
  Canonical,
  CanonicalPosition,
  ConsistencyIssue,
  ConsistencyReport,
  DatedKindSpec,
  Deployment,
  Engine,
  Envelope,
  Finding,
  GazetteVocabulary,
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
  GraphView,
  KindDefinition,
  Match,
  MatchEntity,
  Matcher,
  MatcherOptions,
  MatcherStats,
  MatcherWords,
  EnginePublish,
  NarrativeClaim,
  NarrativeReference,
  OriginClass,
  OriginRule,
  ParsedDataset,
  PrimarySourceVocabulary,
  BuildReleaseOptions,
  ProjectOptions,
  Publish,
  PublishDefaults,
  PublishLicense,
  RawDataset,
  ResolvedDataset,
  SupportState,
  VerifyResult,
  Rule,
  RuleName,
  SourceException,
  Splicer
} from './engine.ts';
