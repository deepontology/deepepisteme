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
import { CANONICAL_GENERATED } from '../kernel/canonical.ts';
import type { Finding } from '../kernel/rules.ts';
import type { Engine, ParsedDataset, ResolvedDataset } from '../engine.ts';
import { loadDeployment, type LoadedDeployment } from '../ops/loader.ts';

export const MCP_PROTOCOL_VERSION = '2024-11-05';
const SUPPORTED_PROTOCOL_VERSIONS: readonly string[] = [MCP_PROTOCOL_VERSION];
const DEFAULT_SERVER_NAME = 'deepepisteme';
const DEFAULT_SERVER_VERSION = '1.0.0';
const DEFAULT_SEARCH_LIMIT = 25;
const MAX_SEARCH_LIMIT = 100;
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
}

export interface McpHandler {
  handleRequest(req: JsonRpcRequest): Promise<JsonRpcResponse | null>;
}

export interface McpStdioOptions {
  input?: Readable;
  output?: Writable;
  serverName?: string;
  serverVersion?: string;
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
  return toolTextResult(JSON.stringify(value, null, 2));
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
    name: 'corpus_search',
    description:
      'Search parsed records across all kinds or one kind by case-insensitive substring match on id, title, name, name_en, summary, notes, description, and excerpt. Optionally filter by confidence or basis and limit results.',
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
        }
      },
      required: ['query'],
      additionalProperties: false
    }
  },
  {
    name: 'record_get',
    description:
      'Fetch one record by kind and id with its resolved basis and interval (when present) and its linked source records.',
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

function summaryFor(loaded: LoadedDeployment): Record<string, unknown> {
  const engine = loaded.engine;
  const checked = engine.check(loaded.raw, loaded.register);
  const records = checked.resolved
    ? checked.resolved.records
    : engine.parse(loaded.raw, loaded.register).records;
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

function resolveDataset(loaded: LoadedDeployment): {
  records: ParsedDataset;
  resolved: ResolvedDataset;
} {
  const parsed = loaded.engine.parse(loaded.raw, loaded.register);
  const resolved = loaded.engine.resolve(parsed.records, loaded.register);
  return { records: resolved.records, resolved };
}

function checkCorpus(loaded: LoadedDeployment, args: Record<string, unknown>): Record<string, unknown> {
  const severity = optionalString(args, 'severity');
  if (severity !== undefined && severity !== 'error' && severity !== 'warning') {
    throw new ToolError('argument "severity" must be "error" or "warning"');
  }
  const rule = optionalString(args, 'rule');
  if (rule !== undefined && rule.length === 0) {
    throw new ToolError('argument "rule" must be a non-empty string');
  }
  const limit = optionalPositiveInteger(args, 'limit');

  const checked = loaded.engine.check(loaded.raw, loaded.register);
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

function searchCorpus(loaded: LoadedDeployment, args: Record<string, unknown>): Record<string, unknown> {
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

  if (kind !== undefined && !loaded.engine.kinds.has(kind)) {
    throw new ToolError(`unknown kind "${kind}"`);
  }
  const { records, resolved } = resolveDataset(loaded);
  const kinds = kind !== undefined ? [kind] : [...loaded.engine.kinds.keys()];
  const matches: Record<string, unknown>[] = [];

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
        kind: currentKind,
        id,
        title: firstString(record, ['title', 'title_en', 'name', 'name_en']),
        summary: firstString(record, ['summary', 'description', 'excerpt', 'notes']),
        confidence: entryConfidence,
        verification,
        basis,
        matchedFields
      });
    }
  }

  return {
    query,
    kind: kind ?? null,
    total: matches.length,
    count: Math.min(matches.length, limit),
    results: matches.slice(0, limit)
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

function recordDetails(loaded: LoadedDeployment, kind: string, id: string): Record<string, unknown> {
  if (!loaded.engine.kinds.has(kind)) throw new ToolError(`unknown kind "${kind}"`);
  const { records, resolved } = resolveDataset(loaded);
  const record = findRecord(records, kind, id);
  const key = `${kind}:${id}`;
  const basis = resolved.basis.get(key);
  const interval = resolved.intervals.get(key);
  const rawSources = Array.isArray(record.sources) ? record.sources : [];
  const sourceRecords = (records.source ?? []) as unknown as Array<Record<string, unknown>>;
  const byId = new Map<string, Record<string, unknown>>();
  for (const source of sourceRecords) {
    if (typeof source.id === 'string') byId.set(source.id, source);
  }
  const sources: Record<string, unknown>[] = [];
  for (const sourceId of rawSources) {
    if (typeof sourceId !== 'string') continue;
    const source = byId.get(sourceId);
    if (source !== undefined) sources.push(source);
  }
  return {
    kind,
    id,
    record,
    basis: basis ?? null,
    interval: interval ?? null,
    sources
  };
}

function slotsFor(loaded: LoadedDeployment, kind: string, id: string): Record<string, unknown> {
  if (!loaded.engine.kinds.has(kind)) throw new ToolError(`unknown kind "${kind}"`);
  const parsed = loaded.engine.parse(loaded.raw, loaded.register);
  const record = findRecord(parsed.records, kind, id);
  const slots = loaded.engine.slots(kind, record);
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

function callTool(
  loaded: LoadedDeployment,
  rootDir: string,
  name: string,
  args: Record<string, unknown>
): unknown {
  switch (name) {
    case 'corpus_summary':
      return summaryFor(loaded);
    case 'corpus_check':
      return checkCorpus(loaded, args);
    case 'corpus_search':
      return searchCorpus(loaded, args);
    case 'record_get':
      return recordDetails(loaded, requireString(args, 'kind'), requireString(args, 'id'));
    case 'claim_slots':
      return slotsFor(loaded, requireString(args, 'kind'), requireString(args, 'id'));
    case 'propose_candidate':
      return proposeCandidate(loaded, rootDir, args);
    default:
      throw new ToolError(`unknown tool "${name}"`);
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

function listResources(loaded: LoadedDeployment): Record<string, unknown>[] {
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
  const { records } = resolveDataset(loaded);
  for (const kind of loaded.engine.kinds.keys()) {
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

function readResource(loaded: LoadedDeployment, uri: string): ResourceReadResult {
  if (uri === 'deepepisteme://summary') {
    return { ok: true, value: summaryFor(loaded) };
  }
  if (uri === 'deepepisteme://kinds') {
    return { ok: true, value: kindsFor(loaded) };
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
      return { ok: true, value: recordDetails(loaded, kind, id) };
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
  let loadedPromise: Promise<LoadedDeployment> | undefined;

  const load = (): Promise<LoadedDeployment> => {
    if (loadedPromise === undefined) loadedPromise = loadDeployment(rootDir);
    return loadedPromise;
  };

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
          const loaded = await load();
          const value = callTool(loaded, rootDir, tool.name, args);
          return successResponse(id, toolSuccessResult(value));
        } catch (err) {
          if (err instanceof ToolError) {
            return successResponse(id, toolErrorResult(err.message));
          }
          return errorResponse(id, -32603, `Internal error: ${errorMessage(err)}`);
        }
      }
      case 'resources/list': {
        const loaded = await load();
        return successResponse(id, { resources: listResources(loaded) });
      }
      case 'resources/read': {
        const params = asPlainObject(req.params);
        if (!params || typeof params.uri !== 'string' || params.uri.length === 0) {
          return errorResponse(id, -32602, 'Invalid params: resources/read requires a uri');
        }
        const loaded = await load();
        const result = readResource(loaded, params.uri);
        if (!result.ok) return errorResponse(id, result.code, result.message);
        return successResponse(id, {
          contents: [
            {
              uri: params.uri,
              mimeType: 'application/json',
              text: JSON.stringify(result.value, null, 2)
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
    ...(options.serverVersion !== undefined ? { serverVersion: options.serverVersion } : {})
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
