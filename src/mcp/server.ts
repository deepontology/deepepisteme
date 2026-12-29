/**
 * mcp/server.ts: a pure, zero-dependency MCP stdio JSON-RPC 2.0 server.
 *
 * One handler wraps one deployment directory. Tools read the corpus through
 * the ops loader and the engine only; the one write path is propose_candidate,
 * which may only create a new YAML file inside <dir>/data/contrib and never
 * touches canonical data/*.yaml. Every response is a plain JSON-RPC 2.0
 * object, and runMcpStdio frames newline-delimited requests on stdio without
 * logging anything else to stdout.
 */

import { createInterface } from 'node:readline';
import { existsSync, lstatSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { stringify as stringifyYaml } from 'yaml';
import type { BasisValue } from '../kernel/basis.ts';
import { CANONICAL_GENERATED } from '../kernel/canonical.ts';
import type { Finding } from '../kernel/rules.ts';
import {
  GRAPH_DEFAULTS,
  type Engine,
  type GraphActiveMode,
  type GraphFilterOptions,
  type GraphTraversalDirection,
  type GraphView,
  type ParsedDataset,
  type ResolvedDataset
} from '../engine.ts';
import { loadDeployment, type LoadedDeployment } from '../ops/loader.ts';

export const MCP_PROTOCOL_VERSION = '2024-11-05';
const SUPPORTED_PROTOCOL_VERSIONS: readonly string[] = [MCP_PROTOCOL_VERSION];
const DEFAULT_SERVER_NAME = 'deepepisteme';
const DEFAULT_SERVER_VERSION = '1.0.0';
const DEFAULT_SEARCH_LIMIT = 25;
const MAX_SEARCH_LIMIT = 100;
const DEFAULT_MAX_RESPONSE_CHARS = 24000;
const SEARCH_FIELDS: readonly string[] = [
  'id',
  'title',
  'name',
  'name_en',
  'summary',
  'notes',
  'description',
  'excerpt'
];
const SEARCH_TITLE_FIELDS: readonly string[] = ['title', 'name', 'name_en'];
const SEARCH_SUMMARY_FIELDS: readonly string[] = ['summary', 'notes', 'description', 'excerpt'];

export interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: JsonRpcError;
}

export interface McpHandlerOptions {
  serverName?: string;
  serverVersion?: string;
  maxResponseChars?: number;
}

export interface McpHandler {
  handleRequest(req: JsonRpcRequest): Promise<JsonRpcResponse | null>;
}

export interface McpStdioOptions {
  input?: Readable;
  output?: Writable;
  serverName?: string;
  serverVersion?: string;
  maxResponseChars?: number;
}

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

class ToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ToolError';
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function successResponse(id: string | number | null, result: unknown): JsonRpcResponse {
  return { jsonrpc: '2.0', id, result };
}

function errorResponse(id: string | number | null, code: number, message: string, data?: unknown): JsonRpcResponse {
  return {
    jsonrpc: '2.0',
    id,
    error: {
      code,
      message,
      ...(data !== undefined ? { data } : {})
    }
  };
}

function toolTextResult(text: string, isError = false): Record<string, unknown> {
  return {
    content: [{ type: 'text', text }],
    ...(isError ? { isError: true } : {})
  };
}

function toolSuccessResult(value: unknown): Record<string, unknown> {
  return toolTextResult(JSON.stringify(value));
}

function toolErrorResult(message: string): Record<string, unknown> {
  return toolTextResult(message, true);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asPlainObject(value: unknown): Record<string, unknown> | undefined {
  return isPlainObject(value) ? value : undefined;
}

function requireString(args: Record<string, unknown>, field: string): string {
  const value = args[field];
  if (typeof value !== 'string' || value.length === 0) {
    throw new ToolError(`argument "${field}" must be a non-empty string`);
  }
  return value;
}

function optionalString(args: Record<string, unknown>, field: string): string | undefined {
  const value = args[field];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new ToolError(`argument "${field}" must be a string when present`);
  return value;
}

function optionalPositiveInteger(args: Record<string, unknown>, field: string): number | undefined {
  const value = args[field];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new ToolError(`argument "${field}" must be a positive integer when present`);
  }
  return value;
}

function optionalNonNegativeInteger(args: Record<string, unknown>, field: string): number | undefined {
  const value = args[field];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new ToolError(`argument "${field}" must be a non-negative integer when present`);
  }
  return value;
}

function optionalBoolean(args: Record<string, unknown>, field: string): boolean | undefined {
  const value = args[field];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'boolean') {
    throw new ToolError(`argument "${field}" must be a boolean when present`);
  }
  return value;
}

function optionalStringArray(args: Record<string, unknown>, field: string): string[] | undefined {
  const value = args[field];
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string' || entry.length === 0)) {
    throw new ToolError(`argument "${field}" must be an array of non-empty strings when present`);
  }
  return [...new Set(value as string[])];
}

export const MCP_TOOLS: readonly McpToolDefinition[] = Object.freeze([
  {
    name: 'corpus_summary',
    description:
      'Summarize the deployment: name, cutoff, canonical dataset hash, record counts by kind, total records, and finding counts.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false
    }
  },
  {
    name: 'corpus_check',
    description:
      'Run the engine check over the deployment corpus and return ok, error and warning counts, and findings. Optionally filter findings by severity or rule and limit the number returned.',
    inputSchema: {
      type: 'object',
      properties: {
        severity: {
          type: 'string',
          enum: ['error', 'warning'],
          description: 'Only return findings with this severity.'
        },
        rule: {
          type: 'string',
          minLength: 1,
          description: 'Only return findings for this rule id, for example V22.'
        },
        limit: {
          type: 'integer',
          minimum: 1,
          description: 'Maximum number of findings to return after filtering.'
        }
      },
      additionalProperties: false
    }
  },
  {
    name: 'corpus_reload',
    description:
      'Clear and refresh the cached corpus (reload deployment data, then parse and resolve it) and return the updated summary counts and dataset hash.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false
    }
  },
  {
    name: 'corpus_search',
    description:
      'Search parsed records across all kinds or one kind by case-insensitive substring match on id, title, name, name_en, summary, notes, description, and excerpt. Results are ranked deterministically (exact id match > title/name/name_en match > summary/notes/description/excerpt match, ties by kind:id) and support offset pagination. Optionally filter by confidence or basis and limit results.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Case-insensitive substring to search for.'
        },
        kind: {
          type: 'string',
          description: 'Restrict the search to one registered kind.'
        },
        confidence: {
          type: 'string',
          enum: ['A', 'B', 'C', 'D'],
          description: 'Only return records with this confidence grade.'
        },
        basis: {
          type: 'string',
          enum: ['documented', 'reported', 'inferred', 'unsubstantiated'],
          description: 'Only return records with this resolved or authored basis.'
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_SEARCH_LIMIT,
          description: 'Maximum number of results to return (default 25, max 100).'
        },
        offset: {
          type: 'integer',
          minimum: 0,
          description: 'Number of ranked matches to skip before returning results (default 0).'
        }
      },
      required: ['query'],
      additionalProperties: false
    }
  },
  {
    name: 'record_get',
    description:
      'Fetch one record by kind and id with its resolved basis and interval (when present) and its linked source records. Returns compact source stubs by default; set includeSources to true for full source records, and optionally project record fields with fields.',
    inputSchema: {
      type: 'object',
      properties: {
        kind: {
          type: 'string',
          description: 'Registered record kind, for example event or position.'
        },
        id: {
          type: 'string',
          description: 'Record id.'
        },
        includeSources: {
          type: 'boolean',
          description:
            'Return full cited source objects when true; when false or omitted return compact { id, tier, title } stubs.'
        },
        fields: {
          type: 'array',
          items: { type: 'string', minLength: 1 },
          description:
            'Project only these top-level record fields. id and kind are always preserved.'
        }
      },
      required: ['kind', 'id'],
      additionalProperties: false
    }
  },
  {
    name: 'claim_slots',
    description:
      'Return the deterministic atomic claim slots the engine exposes for one record, for alignment or verification work.',
    inputSchema: {
      type: 'object',
      properties: {
        kind: {
          type: 'string',
          description: 'Registered record kind.'
        },
        id: {
          type: 'string',
          description: 'Record id.'
        }
      },
      required: ['kind', 'id'],
      additionalProperties: false
    }
  },
  {
    name: 'propose_candidate',
    description:
      'Validate and write a candidate YAML file strictly inside data/contrib/. Provide either a document mapping registered kind names to record arrays, or a kind and records array. Records carrying verification: verified are rejected (V33). Canonical data/*.yaml is never touched.',
    inputSchema: {
      type: 'object',
      properties: {
        filename: {
          type: 'string',
          minLength: 1,
          description:
            'Candidate file name ending in .yaml. Must not contain /, \\, or .. and stays inside data/contrib/.'
        },
        document: {
          type: 'object',
          description:
            'Candidate records grouped by registered kind name, for example { "source": [ { ... } ] }.',
          additionalProperties: {
            type: 'array',
            items: { type: 'object' }
          }
        },
        kind: {
          type: 'string',
          description: 'Registered kind name when using a flat records array.'
        },
        records: {
          type: 'array',
          items: { type: 'object' },
          description: 'Candidate records for kind; use with kind instead of document.'
        }
      },
      required: ['filename'],
      additionalProperties: false
    }
  },
  {
    name: 'graph_neighbors',
    description:
      'Return bounded, deterministically ordered neighbor handles and typed edges around one node key (canonical kind:id or uniquely resolvable bare id). Supports direction, relationTypes, asOf/activeMode temporal filtering, basisFloor filtering, and optional provenance edges.',
    inputSchema: {
      type: 'object',
      properties: {
        nodeKey: {
          type: 'string',
          minLength: 1,
          description: 'Canonical node key (kind:id) or uniquely resolvable bare id.'
        },
        direction: {
          type: 'string',
          enum: ['out', 'in', 'both'],
          description: 'Traversal direction relative to nodeKey (default both).'
        },
        relationTypes: {
          type: 'array',
          items: { type: 'string', minLength: 1 },
          description: 'Restrict traversal to these edge relation types.'
        },
        asOf: {
          type: 'string',
          minLength: 1,
          description: 'Optional date token parsed by engine.time to filter dated edges.'
        },
        activeMode: {
          type: 'string',
          enum: ['certainly', 'possibly'],
          description: 'Temporal predicate used with asOf (default possibly).'
        },
        basisFloor: {
          type: 'string',
          enum: ['documented', 'reported', 'inferred', 'unsubstantiated'],
          description: 'Keep only edges whose basis is at or above this floor.'
        },
        includeProvenance: {
          type: 'boolean',
          description: 'Include record->source (cites) and dispute source (disputes) edges (default false).'
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: GRAPH_DEFAULTS.neighborsMaxLimit,
          description: `Maximum number of neighbor entries to return (default ${GRAPH_DEFAULTS.neighborsLimit}, max ${GRAPH_DEFAULTS.neighborsMaxLimit}).`
        }
      },
      required: ['nodeKey'],
      additionalProperties: false
    }
  },
  {
    name: 'graph_paths',
    description:
      'Find bounded, cycle-safe shortest-first directed paths between two node keys (symmetric relationship edges are traversable in both directions). Returns compact node handles and typed edges.',
    inputSchema: {
      type: 'object',
      properties: {
        fromKey: {
          type: 'string',
          minLength: 1,
          description: 'Start node key (canonical kind:id or uniquely resolvable bare id).'
        },
        toKey: {
          type: 'string',
          minLength: 1,
          description: 'Target node key (canonical kind:id or uniquely resolvable bare id).'
        },
        maxHops: {
          type: 'integer',
          minimum: 0,
          maximum: GRAPH_DEFAULTS.pathsMaxHopsCap,
          description: `Maximum path length in hops (default ${GRAPH_DEFAULTS.pathsMaxHops}, max ${GRAPH_DEFAULTS.pathsMaxHopsCap}).`
        },
        relationTypes: {
          type: 'array',
          items: { type: 'string', minLength: 1 },
          description: 'Restrict traversal to these edge relation types.'
        },
        asOf: {
          type: 'string',
          minLength: 1,
          description: 'Optional date token parsed by engine.time to filter dated edges.'
        },
        activeMode: {
          type: 'string',
          enum: ['certainly', 'possibly'],
          description: 'Temporal predicate used with asOf (default possibly).'
        },
        basisFloor: {
          type: 'string',
          enum: ['documented', 'reported', 'inferred', 'unsubstantiated'],
          description: 'Keep only edges whose basis is at or above this floor.'
        },
        includeProvenance: {
          type: 'boolean',
          description: 'Include record->source (cites) and dispute source (disputes) edges (default false).'
        },
        maxPaths: {
          type: 'integer',
          minimum: 1,
          maximum: GRAPH_DEFAULTS.pathsMaxPathsCap,
          description: `Maximum number of paths to return (default ${GRAPH_DEFAULTS.pathsMaxPaths}, max ${GRAPH_DEFAULTS.pathsMaxPathsCap}).`
        }
      },
      required: ['fromKey', 'toKey'],
      additionalProperties: false
    }
  },
  {
    name: 'graph_subgraph',
    description:
      'Extract a bounded k-hop ego subgraph around one or more seed node keys. Returns compact node handles and typed edges sorted deterministically.',
    inputSchema: {
      type: 'object',
      properties: {
        seedKeys: {
          type: 'array',
          items: { type: 'string', minLength: 1 },
          minItems: 1,
          description: 'Seed node keys (canonical kind:id or uniquely resolvable bare id).'
        },
        hops: {
          type: 'integer',
          minimum: 0,
          maximum: GRAPH_DEFAULTS.subgraphMaxHopsCap,
          description: `Expansion radius in hops (default ${GRAPH_DEFAULTS.subgraphHops}, max ${GRAPH_DEFAULTS.subgraphMaxHopsCap}).`
        },
        relationTypes: {
          type: 'array',
          items: { type: 'string', minLength: 1 },
          description: 'Restrict traversal to these edge relation types.'
        },
        asOf: {
          type: 'string',
          minLength: 1,
          description: 'Optional date token parsed by engine.time to filter dated edges.'
        },
        activeMode: {
          type: 'string',
          enum: ['certainly', 'possibly'],
          description: 'Temporal predicate used with asOf (default possibly).'
        },
        basisFloor: {
          type: 'string',
          enum: ['documented', 'reported', 'inferred', 'unsubstantiated'],
          description: 'Keep only edges whose basis is at or above this floor.'
        },
        includeProvenance: {
          type: 'boolean',
          description: 'Include record->source (cites) and dispute source (disputes) edges (default false).'
        },
        maxNodes: {
          type: 'integer',
          minimum: 1,
          maximum: GRAPH_DEFAULTS.subgraphMaxNodesCap,
          description: `Maximum number of nodes to return (default ${GRAPH_DEFAULTS.subgraphMaxNodes}, max ${GRAPH_DEFAULTS.subgraphMaxNodesCap}).`
        },
        maxEdges: {
          type: 'integer',
          minimum: 0,
          maximum: GRAPH_DEFAULTS.subgraphMaxEdgesCap,
          description: `Maximum number of edges to return (default ${GRAPH_DEFAULTS.subgraphMaxEdges}, max ${GRAPH_DEFAULTS.subgraphMaxEdgesCap}).`
        }
      },
      required: ['seedKeys'],
      additionalProperties: false
    }
  }
]);

function assembleDataset(
  engine: Engine,
  records: ParsedDataset,
  resolved: ResolvedDataset | undefined
): Record<string, unknown> {
  const counts: Record<string, number> = {};
  const meta = {
    jurisdiction: engine.deployment.name,
    generated: CANONICAL_GENERATED,
    counts,
    datasetHash: ''
  };
  const dataset: Record<string, unknown> = { meta };
  for (const kind of engine.kinds.keys()) {
    const list = records[kind] ?? [];
    counts[kind] = list.length;
    dataset[kind] = list.map((record) => {
      const key = `${kind}:${record.id}`;
      const basis = resolved?.basis.get(key);
      const interval = resolved?.intervals.get(key);
      const independentOrigins = resolved?.independentOrigins.get(key);
      return {
        ...record,
        ...(basis !== undefined ? { basis } : {}),
        ...(interval !== undefined ? { interval } : {}),
        ...(independentOrigins !== undefined ? { independentOrigins } : {})
      };
    });
  }
  meta.datasetHash = engine.canonical.hash(dataset);
  return dataset;
}

interface CorpusCache {
  loaded: LoadedDeployment;
  parsed: { records: ParsedDataset; findings: Finding[] };
  resolved: ResolvedDataset;
  sourceById: ReadonlyMap<string, Record<string, unknown>>;
  check?: { ok: boolean; findings: Finding[]; resolved?: ResolvedDataset };
  graph?: GraphView;
}

function graphCache(cache: CorpusCache): GraphView {
  if (cache.graph === undefined) {
    cache.graph = cache.loaded.engine.graph(cache.resolved);
  }
  return cache.graph;
}

function buildCorpusCache(loaded: LoadedDeployment): CorpusCache {
  const parsed = loaded.engine.parse(loaded.raw, loaded.register);
  const resolved = loaded.engine.resolve(parsed.records, loaded.register);
  const sourceById = new Map<string, Record<string, unknown>>();
  for (const source of (resolved.records.source ?? []) as unknown as Array<Record<string, unknown>>) {
    if (typeof source.id === 'string') sourceById.set(source.id, source);
  }
  return { loaded, parsed, resolved, sourceById };
}

function checkCache(cache: CorpusCache): { ok: boolean; findings: Finding[]; resolved?: ResolvedDataset } {
  if (cache.check !== undefined) return cache.check;
  if (cache.parsed.findings.some((finding) => finding.severity === 'error')) {
    cache.check = { ok: false, findings: cache.parsed.findings };
    return cache.check;
  }
  const findings = [
    ...cache.parsed.findings,
    ...cache.resolved.findings,
    ...cache.loaded.engine.validate(cache.resolved)
  ];
  cache.check = {
    ok: !findings.some((finding) => finding.severity === 'error'),
    findings,
    resolved: cache.resolved
  };
  return cache.check;
}

function summaryFor(cache: CorpusCache): Record<string, unknown> {
  const engine = cache.loaded.engine;
  const checked = checkCache(cache);
  const records = checked.resolved ? checked.resolved.records : cache.parsed.records;
  const dataset = assembleDataset(engine, records, checked.resolved);
  const meta = dataset.meta as { counts: Record<string, number>; datasetHash: string };
  const totalRecords = Object.values(meta.counts).reduce((sum, count) => sum + count, 0);
  const errorCount = checked.findings.filter((finding) => finding.severity === 'error').length;
  const warningCount = checked.findings.filter((finding) => finding.severity === 'warning').length;
  return {
    name: engine.deployment.name,
    cutoff: engine.deployment.time.cutoff,
    datasetHash: meta.datasetHash,
    counts: meta.counts,
    totalRecords,
    ok: checked.ok,
    errorCount,
    warningCount
  };
}

function checkCorpus(cache: CorpusCache, args: Record<string, unknown>): Record<string, unknown> {
  const severity = optionalString(args, 'severity');
  if (severity !== undefined && severity !== 'error' && severity !== 'warning') {
    throw new ToolError('argument "severity" must be "error" or "warning"');
  }
  const rule = optionalString(args, 'rule');
  if (rule !== undefined && rule.length === 0) {
    throw new ToolError('argument "rule" must be a non-empty string');
  }
  const limit = optionalPositiveInteger(args, 'limit');

  const checked = checkCache(cache);
  const errorCount = checked.findings.filter((finding) => finding.severity === 'error').length;
  const warningCount = checked.findings.filter((finding) => finding.severity === 'warning').length;
  let findings: Finding[] = [...checked.findings];
  if (severity !== undefined) {
    findings = findings.filter((finding) => finding.severity === severity);
  }
  if (rule !== undefined) {
    findings = findings.filter((finding) => finding.rule === rule);
  }
  if (limit !== undefined) {
    findings = findings.slice(0, limit);
  }
  return {
    ok: checked.ok,
    errorCount,
    warningCount,
    findings
  };
}

function fieldTexts(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === 'string');
  }
  return [];
}

function searchMatchedFields(record: Record<string, unknown>, needle: string): string[] {
  const matched: string[] = [];
  for (const field of SEARCH_FIELDS) {
    const texts = fieldTexts(record[field]);
    if (texts.some((text) => text.toLowerCase().includes(needle))) matched.push(field);
  }
  return matched;
}

function firstString(record: Record<string, unknown>, fields: readonly string[]): string | null {
  for (const field of fields) {
    const value = record[field];
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return null;
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function searchRank(id: string, needle: string, matchedFields: readonly string[]): number {
  if (id.toLowerCase() === needle) return 0;
  if (matchedFields.some((field) => SEARCH_TITLE_FIELDS.includes(field))) return 1;
  if (matchedFields.some((field) => SEARCH_SUMMARY_FIELDS.includes(field))) return 2;
  return 1;
}

function searchCorpus(cache: CorpusCache, args: Record<string, unknown>): Record<string, unknown> {
  const query = requireString(args, 'query');
  const needle = query.toLowerCase();
  const kind = optionalString(args, 'kind');
  const confidence = optionalString(args, 'confidence');
  if (confidence !== undefined && !['A', 'B', 'C', 'D'].includes(confidence)) {
    throw new ToolError('argument "confidence" must be one of A, B, C, D');
  }
  const basisFilter = optionalString(args, 'basis');
  if (
    basisFilter !== undefined &&
    !['documented', 'reported', 'inferred', 'unsubstantiated'].includes(basisFilter)
  ) {
    throw new ToolError('argument "basis" must be documented, reported, inferred, or unsubstantiated');
  }
  const requestedLimit = optionalPositiveInteger(args, 'limit');
  const limit = Math.min(requestedLimit ?? DEFAULT_SEARCH_LIMIT, MAX_SEARCH_LIMIT);
  const offset = optionalNonNegativeInteger(args, 'offset') ?? 0;

  if (kind !== undefined && !cache.loaded.engine.kinds.has(kind)) {
    throw new ToolError(`unknown kind "${kind}"`);
  }
  const records = cache.resolved.records;
  const resolved = cache.resolved;
  const kinds = kind !== undefined ? [kind] : [...cache.loaded.engine.kinds.keys()];
  const matches: Array<{ tier: number; sortKey: string; result: Record<string, unknown> }> = [];

  for (const currentKind of kinds) {
    for (const entry of records[currentKind] ?? []) {
      const record = entry as unknown as Record<string, unknown>;
      const id = typeof record.id === 'string' ? record.id : '';
      const matchedFields = searchMatchedFields(record, needle);
      if (matchedFields.length === 0) continue;
      const key = `${currentKind}:${id}`;
      const derivedBasis = resolved.basis.get(key);
      const authoredBasis = typeof record.basis === 'string' ? record.basis : undefined;
      const basis = derivedBasis ?? authoredBasis ?? null;
      const entryConfidence = typeof record.confidence === 'string' ? record.confidence : null;
      const verification = typeof record.verification === 'string' ? record.verification : null;
      if (confidence !== undefined && entryConfidence !== confidence) continue;
      if (basisFilter !== undefined && basis !== basisFilter) continue;
      matches.push({
        tier: searchRank(id, needle, matchedFields),
        sortKey: key,
        result: {
          kind: currentKind,
          id,
          title: firstString(record, ['title', 'title_en', 'name', 'name_en']),
          summary: firstString(record, ['summary', 'description', 'excerpt', 'notes']),
          confidence: entryConfidence,
          verification,
          basis,
          matchedFields
        }
      });
    }
  }

  matches.sort((a, b) => a.tier - b.tier || compareText(a.sortKey, b.sortKey));
  const totalMatched = matches.length;
  const page = matches.slice(offset, offset + limit).map((entry) => entry.result);
  return {
    query,
    kind: kind ?? null,
    offset,
    limit,
    total: totalMatched,
    totalMatched,
    count: page.length,
    hasMore: offset + page.length < totalMatched,
    results: page
  };
}

function findRecord(
  records: ParsedDataset,
  kind: string,
  id: string
): Record<string, unknown> {
  const entry = (records[kind] ?? []).find((record) => record.id === id);
  if (!entry) throw new ToolError(`record not found: ${kind}/${id}`);
  return entry as unknown as Record<string, unknown>;
}

function projectRecordFields(
  record: Record<string, unknown>,
  fields: readonly string[] | undefined
): Record<string, unknown> {
  if (fields === undefined) return record;
  const wanted = new Set(fields);
  wanted.add('id');
  wanted.add('kind');
  const projected: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (wanted.has(key)) projected[key] = value;
  }
  if (!Object.prototype.hasOwnProperty.call(projected, 'id') && record.id !== undefined) {
    projected.id = record.id;
  }
  return projected;
}

function sourceStub(source: Record<string, unknown>, fallbackId: string): Record<string, unknown> {
  return {
    id: typeof source.id === 'string' ? source.id : fallbackId,
    tier: source.tier ?? null,
    title: typeof source.title === 'string' ? source.title : null
  };
}

function recordDetails(
  cache: CorpusCache,
  kind: string,
  id: string,
  options: { includeSources?: boolean; fields?: string[] } = {}
): Record<string, unknown> {
  if (!cache.loaded.engine.kinds.has(kind)) throw new ToolError(`unknown kind "${kind}"`);
  const records = cache.resolved.records;
  const resolved = cache.resolved;
  const record = findRecord(records, kind, id);
  const key = `${kind}:${id}`;
  const basis = resolved.basis.get(key);
  const interval = resolved.intervals.get(key);
  const rawSources = Array.isArray(record.sources) ? record.sources : [];
  const includeSources = options.includeSources ?? false;
  const sources: Record<string, unknown>[] = [];
  for (const sourceId of rawSources) {
    if (typeof sourceId !== 'string') continue;
    const source = cache.sourceById.get(sourceId);
    if (source === undefined) continue;
    sources.push(includeSources ? source : sourceStub(source, sourceId));
  }
  return {
    kind,
    id,
    record: projectRecordFields(record, options.fields),
    basis: basis ?? null,
    interval: interval ?? null,
    sources
  };
}

function slotsFor(cache: CorpusCache, kind: string, id: string): Record<string, unknown> {
  if (!cache.loaded.engine.kinds.has(kind)) throw new ToolError(`unknown kind "${kind}"`);
  const record = findRecord(cache.parsed.records, kind, id);
  const slots = cache.loaded.engine.slots(kind, record);
  return {
    kind,
    id,
    count: slots.length,
    slots
  };
}

function validateCandidateFilename(filename: string): void {
  if (filename.length === 0) throw new ToolError('filename must be a non-empty string');
  if (!filename.endsWith('.yaml')) throw new ToolError('filename must end in .yaml');
  if (filename.length <= '.yaml'.length) throw new ToolError('filename must name a file before .yaml');
  if (filename.includes('/') || filename.includes('\\')) {
    throw new ToolError('filename must not contain path separators');
  }
  if (filename.includes('..')) throw new ToolError('filename must not contain ..');
  if (filename.includes('\0')) throw new ToolError('filename must not contain NUL bytes');
}

function assertNoVerified(value: unknown): void {
  if (Array.isArray(value)) {
    for (const item of value) assertNoVerified(item);
    return;
  }
  if (!isPlainObject(value)) return;
  if (value.verification === 'verified') {
    throw new ToolError(
      'candidate records must not carry verification: verified; that status is reserved for human source-check review (V33)'
    );
  }
  if (isPlainObject(value.review) && value.review.actor === 'human') {
    throw new ToolError(
      'candidate records must not carry review.actor: human; human review attribution is reserved for the Verification Desk'
    );
  }
  for (const nested of Object.values(value)) assertNoVerified(nested);
}

function extractCandidateDocument(
  loaded: LoadedDeployment,
  args: Record<string, unknown>
): Record<string, unknown[]> {
  const hasDocument = args.document !== undefined;
  const hasKindOrRecords = args.kind !== undefined || args.records !== undefined;
  if (hasDocument && hasKindOrRecords) {
    throw new ToolError('provide either document or kind plus records, not both');
  }
  let document: Record<string, unknown>;
  if (hasDocument) {
    if (!isPlainObject(args.document)) throw new ToolError('argument "document" must be an object');
    document = args.document;
  } else if (hasKindOrRecords) {
    const kind = requireString(args, 'kind');
    if (!Array.isArray(args.records)) throw new ToolError('argument "records" must be an array');
    document = { [kind]: args.records };
  } else {
    throw new ToolError('provide a document mapping kinds to records, or kind plus records');
  }

  const out: Record<string, unknown[]> = {};
  for (const [kind, value] of Object.entries(document)) {
    if (!loaded.engine.kinds.has(kind)) throw new ToolError(`unknown kind "${kind}"`);
    if (!Array.isArray(value)) {
      throw new ToolError(`document entry "${kind}" must be an array of records`);
    }
    for (let index = 0; index < value.length; index++) {
      if (!isPlainObject(value[index])) {
        throw new ToolError(`document entry "${kind}" record ${index} must be an object`);
      }
    }
    out[kind] = value;
  }
  return out;
}

function proposeCandidate(
  loaded: LoadedDeployment,
  rootDir: string,
  args: Record<string, unknown>
): Record<string, unknown> {
  const filename = requireString(args, 'filename');
  validateCandidateFilename(filename);
  const document = extractCandidateDocument(loaded, args);
  assertNoVerified(document);

  for (const [kind, records] of Object.entries(document)) {
    const schema = loaded.engine.schemaOf(kind, loaded.register);
    records.forEach((entry, index) => {
      const parsed = schema.safeParse(entry);
      if (!parsed.success) {
        const detail = parsed.error.issues
          .map((issue) => {
            const path = issue.path.length > 0 ? issue.path.join('.') : '(record)';
            return `${path}: ${issue.message}`;
          })
          .join('; ');
        throw new ToolError(`${kind}[${index}] is not a valid candidate record: ${detail}`);
      }
    });
  }

  const dataDir = join(rootDir, 'data');
  const contribDir = join(dataDir, 'contrib');
  const destination = resolve(contribDir, filename);
  const rel = relative(contribDir, destination);
  if (rel !== filename || rel.startsWith('..') || isAbsolute(rel)) {
    throw new ToolError('filename must stay strictly inside data/contrib/');
  }
  for (const checkPath of [dataDir, contribDir, destination]) {
    try {
      if (lstatSync(checkPath).isSymbolicLink()) {
        throw new ToolError('refusing to write through a symbolic link in data/contrib/');
      }
    } catch (err) {
      if (err instanceof ToolError) throw err;
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }

  const yamlText = stringifyYaml(document);
  mkdirSync(contribDir, { recursive: true });
  const realRoot = realpathSync(rootDir);
  const realContrib = realpathSync(contribDir);
  const relContrib = relative(realRoot, realContrib);
  if (relContrib.startsWith('..') || isAbsolute(relContrib)) {
    throw new ToolError('data/contrib/ must resolve inside the deployment root');
  }
  try {
    writeFileSync(destination, yamlText, { encoding: 'utf8', flag: 'wx' });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new ToolError(`candidate file already exists in data/contrib/: ${filename}`);
    }
    throw err;
  }
  const recordCount = Object.values(document).reduce((sum, list) => sum + list.length, 0);
  return {
    ok: true,
    filename,
    path: destination,
    relativePath: `data/contrib/${filename}`,
    bytes: Buffer.byteLength(yamlText, 'utf8'),
    kinds: Object.keys(document),
    recordCount
  };
}

function parseGraphFilterArgs(args: Record<string, unknown>): GraphFilterOptions {
  const relationTypes = optionalStringArray(args, 'relationTypes');
  const asOf = optionalString(args, 'asOf');
  if (asOf !== undefined && asOf.length === 0) {
    throw new ToolError('argument "asOf" must be a non-empty date token when present');
  }
  const activeModeRaw = optionalString(args, 'activeMode');
  if (activeModeRaw !== undefined && activeModeRaw !== 'certainly' && activeModeRaw !== 'possibly') {
    throw new ToolError('argument "activeMode" must be "certainly" or "possibly"');
  }
  const basisFloorRaw = optionalString(args, 'basisFloor');
  if (
    basisFloorRaw !== undefined &&
    !['documented', 'reported', 'inferred', 'unsubstantiated'].includes(basisFloorRaw)
  ) {
    throw new ToolError(
      'argument "basisFloor" must be documented, reported, inferred, or unsubstantiated'
    );
  }
  const includeProvenance = optionalBoolean(args, 'includeProvenance');
  return {
    ...(relationTypes !== undefined ? { relationTypes } : {}),
    ...(asOf !== undefined ? { asOf } : {}),
    ...(activeModeRaw !== undefined ? { activeMode: activeModeRaw as GraphActiveMode } : {}),
    ...(basisFloorRaw !== undefined ? { basisFloor: basisFloorRaw as BasisValue } : {}),
    ...(includeProvenance !== undefined ? { includeProvenance } : {})
  };
}

function runGraphCall<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if (err instanceof ToolError) throw err;
    throw new ToolError(errorMessage(err));
  }
}

function graphNeighbors(cache: CorpusCache, args: Record<string, unknown>): Record<string, unknown> {
  const nodeKey = requireString(args, 'nodeKey');
  const directionRaw = optionalString(args, 'direction');
  if (directionRaw !== undefined && directionRaw !== 'out' && directionRaw !== 'in' && directionRaw !== 'both') {
    throw new ToolError('argument "direction" must be "out", "in", or "both"');
  }
  const limit = optionalPositiveInteger(args, 'limit');
  const filter = parseGraphFilterArgs(args);
  const graph = graphCache(cache);
  return runGraphCall(() =>
    graph.neighbors(nodeKey, {
      ...filter,
      ...(directionRaw !== undefined ? { direction: directionRaw as GraphTraversalDirection } : {}),
      ...(limit !== undefined ? { limit } : {})
    })
  ) as unknown as Record<string, unknown>;
}

function graphPaths(cache: CorpusCache, args: Record<string, unknown>): Record<string, unknown> {
  const fromKey = requireString(args, 'fromKey');
  const toKey = requireString(args, 'toKey');
  const maxHops = optionalNonNegativeInteger(args, 'maxHops');
  const maxPaths = optionalPositiveInteger(args, 'maxPaths');
  const filter = parseGraphFilterArgs(args);
  const graph = graphCache(cache);
  return runGraphCall(() =>
    graph.paths(fromKey, toKey, {
      ...filter,
      ...(maxHops !== undefined ? { maxHops } : {}),
      ...(maxPaths !== undefined ? { maxPaths } : {})
    })
  ) as unknown as Record<string, unknown>;
}

function graphSubgraph(cache: CorpusCache, args: Record<string, unknown>): Record<string, unknown> {
  const seedKeys = optionalStringArray(args, 'seedKeys');
  if (!seedKeys || seedKeys.length === 0) {
    throw new ToolError('argument "seedKeys" must be a non-empty array of non-empty strings');
  }
  const hops = optionalNonNegativeInteger(args, 'hops');
  const maxNodes = optionalPositiveInteger(args, 'maxNodes');
  const maxEdges = optionalNonNegativeInteger(args, 'maxEdges');
  const filter = parseGraphFilterArgs(args);
  const graph = graphCache(cache);
  return runGraphCall(() =>
    graph.subgraph(seedKeys, {
      ...filter,
      ...(hops !== undefined ? { hops } : {}),
      ...(maxNodes !== undefined ? { maxNodes } : {}),
      ...(maxEdges !== undefined ? { maxEdges } : {})
    })
  ) as unknown as Record<string, unknown>;
}

interface ToolContext {
  rootDir: string;
  getCache(): Promise<CorpusCache>;
  reload(): Promise<CorpusCache>;
}

async function callTool(
  context: ToolContext,
  name: string,
  args: Record<string, unknown>
): Promise<unknown> {
  switch (name) {
    case 'corpus_summary':
      return summaryFor(await context.getCache());
    case 'corpus_check':
      return checkCorpus(await context.getCache(), args);
    case 'corpus_reload': {
      const refreshed = await context.reload();
      return { reloaded: true, ...summaryFor(refreshed) };
    }
    case 'corpus_search':
      return searchCorpus(await context.getCache(), args);
    case 'record_get': {
      const kind = requireString(args, 'kind');
      const id = requireString(args, 'id');
      const includeSources = optionalBoolean(args, 'includeSources');
      const fields = optionalStringArray(args, 'fields');
      return recordDetails(await context.getCache(), kind, id, {
        ...(includeSources !== undefined ? { includeSources } : {}),
        ...(fields !== undefined ? { fields } : {})
      });
    }
    case 'claim_slots':
      return slotsFor(
        await context.getCache(),
        requireString(args, 'kind'),
        requireString(args, 'id')
      );
    case 'propose_candidate':
      return proposeCandidate((await context.getCache()).loaded, context.rootDir, args);
    case 'graph_neighbors':
      return graphNeighbors(await context.getCache(), args);
    case 'graph_paths':
      return graphPaths(await context.getCache(), args);
    case 'graph_subgraph':
      return graphSubgraph(await context.getCache(), args);
    default:
      throw new ToolError(`unknown tool "${name}"`);
  }
}

function jsonChars(value: unknown): number {
  return JSON.stringify(value).length;
}

function addTruncation(
  payload: Record<string, unknown>,
  budget: number,
  guidance: string
): Record<string, unknown> | undefined {
  const variants = [
    guidance,
    'Response exceeded maxResponseChars; narrow the query or reduce fields/limit.',
    'Narrow the query or reduce limit/fields.',
    'Narrow query.'
  ];
  const seen = new Set<string>();
  for (const text of variants) {
    if (seen.has(text)) continue;
    seen.add(text);
    const candidate = { ...payload, truncated: true, guidance: text };
    if (jsonChars(candidate) <= budget) return candidate;
  }
  return undefined;
}

function largestFittingPrefix(
  length: number,
  attempt: (count: number) => Record<string, unknown> | undefined
): Record<string, unknown> | undefined {
  let low = 0;
  let high = length - 1;
  let best: Record<string, unknown> | undefined;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const candidate = attempt(mid);
    if (candidate !== undefined) {
      best = candidate;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return best;
}

function minimalTruncated(budget: number): Record<string, unknown> {
  const withGuidance = { truncated: true, guidance: 'Narrow query.' };
  if (jsonChars(withGuidance) <= budget) return withGuidance;
  const tiny = { truncated: true };
  if (jsonChars(tiny) <= budget) return tiny;
  return {};
}

function boundGenericObject(
  payload: Record<string, unknown>,
  budget: number,
  guidance: string
): Record<string, unknown> {
  if (jsonChars(payload) <= budget) return payload;
  const working: Record<string, unknown> = { ...payload };
  const keys = Object.keys(working);
  for (let i = keys.length - 1; i >= 0; i--) {
    delete working[keys[i]!];
    const bounded = addTruncation(working, budget, guidance);
    if (bounded !== undefined) return bounded;
  }
  return minimalTruncated(budget);
}

function boundArrayResponse(
  payload: Record<string, unknown>,
  arrayKey: string,
  countKey: string | undefined,
  budget: number,
  guidance: string
): Record<string, unknown> {
  const original = payload[arrayKey];
  if (!Array.isArray(original)) return boundGenericObject(payload, budget, guidance);
  const bounded = largestFittingPrefix(original.length, (n) => {
    const candidate: Record<string, unknown> = { ...payload, [arrayKey]: original.slice(0, n) };
    if (countKey !== undefined) candidate[countKey] = n;
    return addTruncation(candidate, budget, guidance);
  });
  if (bounded !== undefined) return bounded;
  return boundGenericObject({ ...payload, [arrayKey]: [] }, budget, guidance);
}

function boundSearchResponse(
  payload: Record<string, unknown>,
  budget: number
): Record<string, unknown> {
  if (jsonChars(payload) <= budget) return payload;
  const guidance =
    'Response exceeded maxResponseChars; narrow the query, reduce limit, or use offset paging.';
  const results = Array.isArray(payload.results) ? payload.results : [];
  const totalMatched = typeof payload.totalMatched === 'number' ? payload.totalMatched : results.length;
  const offset = typeof payload.offset === 'number' ? payload.offset : 0;
  const bounded = largestFittingPrefix(results.length, (n) => {
    const page = results.slice(0, n);
    const candidate = {
      ...payload,
      results: page,
      count: n,
      hasMore: totalMatched > offset + n
    };
    return addTruncation(candidate, budget, guidance);
  });
  if (bounded !== undefined) return bounded;
  return boundGenericObject({ ...payload, results: [], count: 0 }, budget, guidance);
}

function boundRecordResponse(
  payload: Record<string, unknown>,
  budget: number
): Record<string, unknown> {
  if (jsonChars(payload) <= budget) return payload;
  const guidance =
    'Response exceeded maxResponseChars; request fewer fields, set includeSources: false, or narrow the record.';
  const originalSources = Array.isArray(payload.sources) ? payload.sources : [];
  const boundedSources = largestFittingPrefix(originalSources.length, (n) =>
    addTruncation({ ...payload, sources: originalSources.slice(0, n) }, budget, guidance)
  );
  if (boundedSources !== undefined) return boundedSources;
  let working: Record<string, unknown> = { ...payload, sources: [] };
  if (isPlainObject(payload.record)) {
    const shrunk: Record<string, unknown> = { ...payload.record };
    const removable = Object.keys(shrunk).filter((key) => key !== 'id' && key !== 'kind');
    for (let i = removable.length - 1; i >= 0; i--) {
      delete shrunk[removable[i]!];
      working = { ...working, record: { ...shrunk } };
      const bounded = addTruncation(working, budget, guidance);
      if (bounded !== undefined) return bounded;
    }
    const recordId =
      typeof payload.record.id === 'string' || typeof payload.record.id === 'number'
        ? payload.record.id
        : undefined;
    working = { ...working, record: recordId !== undefined ? { id: recordId } : {} };
    const boundedRecord = addTruncation(working, budget, guidance);
    if (boundedRecord !== undefined) return boundedRecord;
  }
  for (const key of ['sources', 'interval', 'basis']) {
    if (!(key in working)) continue;
    const copy: Record<string, unknown> = { ...working };
    delete copy[key];
    working = copy;
    const bounded = addTruncation(working, budget, guidance);
    if (bounded !== undefined) return bounded;
  }
  const essential: Record<string, unknown> = {};
  if (payload.kind !== undefined) essential.kind = payload.kind;
  if (payload.id !== undefined) essential.id = payload.id;
  if (isPlainObject(payload.record)) {
    const recordId = payload.record.id;
    if (typeof recordId === 'string' || typeof recordId === 'number') {
      essential.record = { id: recordId };
    }
  }
  const boundedEssential = addTruncation(essential, budget, guidance);
  if (boundedEssential !== undefined) return boundedEssential;
  return boundGenericObject(essential, budget, guidance);
}

function boundSubgraphResponse(
  payload: Record<string, unknown>,
  budget: number
): Record<string, unknown> {
  if (jsonChars(payload) <= budget) return payload;
  const guidance =
    'Response exceeded maxResponseChars; reduce hops, maxNodes, maxEdges, or filter by relationTypes/basisFloor.';
  const edges = Array.isArray(payload.edges) ? payload.edges : [];
  const boundedEdges = largestFittingPrefix(edges.length, (n) =>
    addTruncation({ ...payload, edges: edges.slice(0, n) }, budget, guidance)
  );
  if (boundedEdges !== undefined) return boundedEdges;
  const nodes = Array.isArray(payload.nodes) ? payload.nodes : [];
  const withoutEdges: Record<string, unknown> = { ...payload, edges: [] };
  const boundedNodes = largestFittingPrefix(nodes.length, (n) =>
    addTruncation({ ...withoutEdges, nodes: nodes.slice(0, n) }, budget, guidance)
  );
  if (boundedNodes !== undefined) return boundedNodes;
  return boundGenericObject({ ...withoutEdges, nodes: [] }, budget, guidance);
}

function applyResponseBudget(toolName: string, value: unknown, maxChars: number): unknown {
  if (jsonChars(value) <= maxChars) return value;
  if (!isPlainObject(value)) return value;
  switch (toolName) {
    case 'corpus_search':
      return boundSearchResponse(value, maxChars);
    case 'record_get':
      return boundRecordResponse(value, maxChars);
    case 'corpus_check':
      return boundArrayResponse(
        value,
        'findings',
        undefined,
        maxChars,
        'Response exceeded maxResponseChars; filter by severity or rule, or reduce limit.'
      );
    case 'claim_slots':
      return boundArrayResponse(
        value,
        'slots',
        'count',
        maxChars,
        'Response exceeded maxResponseChars; narrow the record or use record_get with fields.'
      );
    case 'graph_neighbors':
      return boundArrayResponse(
        value,
        'neighbors',
        undefined,
        maxChars,
        'Response exceeded maxResponseChars; reduce limit or filter by direction/relationTypes/basisFloor.'
      );
    case 'graph_paths':
      return boundArrayResponse(
        value,
        'paths',
        undefined,
        maxChars,
        'Response exceeded maxResponseChars; reduce maxHops/maxPaths or filter by relationTypes/basisFloor.'
      );
    case 'graph_subgraph':
      return boundSubgraphResponse(value, maxChars);
    case 'resources/list':
      return boundArrayResponse(
        value,
        'resources',
        undefined,
        maxChars,
        'Response exceeded maxResponseChars; read individual resources or narrow the selection.'
      );
    default:
      return boundGenericObject(
        value,
        maxChars,
        'Response exceeded maxResponseChars; narrow the query or reduce limit/fields.'
      );
  }
}

function kindsFor(loaded: LoadedDeployment): Record<string, unknown> {
  return {
    kinds: [...loaded.engine.kinds.values()].map((def) => ({
      kind: def.kind,
      file: def.file,
      layer: def.layer,
      bearsClaims: def.bearsClaims,
      dated: def.dated !== undefined
    }))
  };
}

function listResources(cache: CorpusCache): Record<string, unknown>[] {
  const resources: Record<string, unknown>[] = [
    {
      uri: 'deepepisteme://summary',
      name: 'summary',
      description: 'Deployment summary, canonical dataset hash, and record counts',
      mimeType: 'application/json'
    },
    {
      uri: 'deepepisteme://kinds',
      name: 'kinds',
      description: 'Registered record kinds and their canonical data files',
      mimeType: 'application/json'
    }
  ];
  const records = cache.resolved.records;
  for (const kind of cache.loaded.engine.kinds.keys()) {
    for (const entry of records[kind] ?? []) {
      const id = entry.id;
      if (typeof id !== 'string' || id.length === 0) continue;
      resources.push({
        uri: `deepepisteme://record/${encodeURIComponent(kind)}/${encodeURIComponent(id)}`,
        name: `${kind}:${id}`,
        description: `${kind} record ${id}`,
        mimeType: 'application/json'
      });
    }
  }
  return resources;
}

type ResourceReadResult =
  | { ok: true; value: unknown }
  | { ok: false; code: number; message: string };

function readResource(cache: CorpusCache, uri: string): ResourceReadResult {
  if (uri === 'deepepisteme://summary') {
    return { ok: true, value: summaryFor(cache) };
  }
  if (uri === 'deepepisteme://kinds') {
    return { ok: true, value: kindsFor(cache.loaded) };
  }
  const prefix = 'deepepisteme://record/';
  if (uri.startsWith(prefix)) {
    const rest = uri.slice(prefix.length);
    const parts = rest.split('/');
    if (parts.length !== 2 || parts[0]!.length === 0 || parts[1]!.length === 0) {
      return {
        ok: false,
        code: -32602,
        message: 'record resource must be deepepisteme://record/<kind>/<id>'
      };
    }
    let kind: string;
    let id: string;
    try {
      kind = decodeURIComponent(parts[0]!);
      id = decodeURIComponent(parts[1]!);
    } catch {
      return { ok: false, code: -32602, message: 'record resource has an invalid URI encoding' };
    }
    try {
      return { ok: true, value: recordDetails(cache, kind, id) };
    } catch (err) {
      if (err instanceof ToolError) {
        return { ok: false, code: -32002, message: err.message };
      }
      throw err;
    }
  }
  return { ok: false, code: -32002, message: `Resource not found: ${uri}` };
}

export function createMcpHandler(dir: string, options: McpHandlerOptions = {}): McpHandler {
  const rootDir = resolve(dir);
  const serverName = options.serverName ?? DEFAULT_SERVER_NAME;
  const serverVersion = options.serverVersion ?? DEFAULT_SERVER_VERSION;
  const maxResponseChars = options.maxResponseChars ?? DEFAULT_MAX_RESPONSE_CHARS;
  if (!Number.isInteger(maxResponseChars) || maxResponseChars < 1) {
    throw new Error('createMcpHandler: maxResponseChars must be a positive integer');
  }
  let loadedPromise: Promise<LoadedDeployment> | undefined;
  let cache: CorpusCache | undefined;

  const load = (): Promise<LoadedDeployment> => {
    if (loadedPromise === undefined) loadedPromise = loadDeployment(rootDir);
    return loadedPromise;
  };

  const getCache = async (): Promise<CorpusCache> => {
    const loaded = await load();
    if (cache === undefined || cache.loaded !== loaded) {
      cache = buildCorpusCache(loaded);
    }
    return cache;
  };

  const reload = async (): Promise<CorpusCache> => {
    loadedPromise = undefined;
    cache = undefined;
    const loaded = await load();
    cache = buildCorpusCache(loaded);
    return cache;
  };

  const toolContext: ToolContext = { rootDir, getCache, reload };

  async function dispatch(req: JsonRpcRequest, id: string | number | null): Promise<JsonRpcResponse> {
    switch (req.method) {
      case 'initialize': {
        const params = asPlainObject(req.params) ?? {};
        const requested =
          typeof params.protocolVersion === 'string' ? params.protocolVersion : undefined;
        const protocolVersion =
          requested !== undefined && SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
            ? requested
            : MCP_PROTOCOL_VERSION;
        return successResponse(id, {
          protocolVersion,
          capabilities: { tools: {}, resources: {} },
          serverInfo: { name: serverName, version: serverVersion }
        });
      }
      case 'ping':
        return successResponse(id, {});
      case 'tools/list':
        return successResponse(id, { tools: MCP_TOOLS });
      case 'tools/call': {
        const params = asPlainObject(req.params);
        if (!params || typeof params.name !== 'string' || params.name.length === 0) {
          return errorResponse(id, -32602, 'Invalid params: tools/call requires a tool name');
        }
        const tool = MCP_TOOLS.find((entry) => entry.name === params.name);
        if (!tool) return errorResponse(id, -32602, `Unknown tool: ${params.name}`);
        const args = params.arguments === undefined ? {} : asPlainObject(params.arguments);
        if (!args) {
          return errorResponse(id, -32602, 'Invalid params: tool arguments must be an object');
        }
        try {
          const value = await callTool(toolContext, tool.name, args);
          const budgeted = applyResponseBudget(tool.name, value, maxResponseChars);
          return successResponse(id, toolSuccessResult(budgeted));
        } catch (err) {
          if (err instanceof ToolError) {
            return successResponse(id, toolErrorResult(err.message));
          }
          return errorResponse(id, -32603, `Internal error: ${errorMessage(err)}`);
        }
      }
      case 'resources/list': {
        const current = await getCache();
        const value = { resources: listResources(current) };
        const budgeted = applyResponseBudget('resources/list', value, maxResponseChars);
        return successResponse(id, budgeted);
      }
      case 'resources/read': {
        const params = asPlainObject(req.params);
        if (!params || typeof params.uri !== 'string' || params.uri.length === 0) {
          return errorResponse(id, -32602, 'Invalid params: resources/read requires a uri');
        }
        const current = await getCache();
        const result = readResource(current, params.uri);
        if (!result.ok) return errorResponse(id, result.code, result.message);
        const budgeted = params.uri.startsWith('deepepisteme://record/')
          ? applyResponseBudget('record_get', result.value, maxResponseChars)
          : applyResponseBudget('resources/read', result.value, maxResponseChars);
        return successResponse(id, {
          contents: [
            {
              uri: params.uri,
              mimeType: 'application/json',
              text: JSON.stringify(budgeted)
            }
          ]
        });
      }
      default:
        return errorResponse(id, -32601, `Method not found: ${req.method}`);
    }
  }

  async function handleRequest(req: JsonRpcRequest): Promise<JsonRpcResponse | null> {
    if (!req || typeof req !== 'object') {
      return errorResponse(null, -32600, 'Invalid Request');
    }
    const hasId = Object.prototype.hasOwnProperty.call(req, 'id') && req.id !== undefined;
    const id = typeof req.id === 'string' || typeof req.id === 'number' ? req.id : null;
    if (typeof req.method !== 'string') {
      if (!hasId) return null;
      return errorResponse(id, -32600, 'Invalid Request');
    }
    if (req.method === 'notifications/initialized') return null;
    if (!hasId) return null;
    try {
      return await dispatch(req, id);
    } catch (err) {
      return errorResponse(id, -32603, `Internal error: ${errorMessage(err)}`);
    }
  }

  return { handleRequest };
}

export async function runMcpStdio(dir: string, options: McpStdioOptions = {}): Promise<void> {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const handler = createMcpHandler(dir, {
    ...(options.serverName !== undefined ? { serverName: options.serverName } : {}),
    ...(options.serverVersion !== undefined ? { serverVersion: options.serverVersion } : {}),
    ...(options.maxResponseChars !== undefined ? { maxResponseChars: options.maxResponseChars } : {})
  });

  const writeResponse = (response: JsonRpcResponse): void => {
    output.write(`${JSON.stringify(response)}\n`);
  };

  const handleMessage = async (message: unknown): Promise<void> => {
    if (!isPlainObject(message) || typeof message.method !== 'string') {
      const rawId = isPlainObject(message) ? message.id : undefined;
      const id = typeof rawId === 'string' || typeof rawId === 'number' ? rawId : null;
      writeResponse(errorResponse(id, -32600, 'Invalid Request'));
      return;
    }
    const request = message as unknown as JsonRpcRequest;
    try {
      const response = await handler.handleRequest(request);
      if (response !== null) writeResponse(response);
    } catch (err) {
      const rawId = message.id;
      const id = typeof rawId === 'string' || typeof rawId === 'number' ? rawId : null;
      writeResponse(errorResponse(id, -32603, `Internal error: ${errorMessage(err)}`));
    }
  };

  const processLine = async (line: string): Promise<void> => {
    const trimmed = line.trim();
    if (trimmed.length === 0) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      writeResponse(errorResponse(null, -32700, 'Parse error'));
      return;
    }
    if (Array.isArray(parsed)) {
      if (parsed.length === 0) {
        writeResponse(errorResponse(null, -32600, 'Invalid Request'));
        return;
      }
      for (const item of parsed) await handleMessage(item);
      return;
    }
    await handleMessage(parsed);
  };

  const rl = createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      await processLine(line);
    }
  } finally {
    rl.close();
  }
}
