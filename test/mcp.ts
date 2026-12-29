/**
 * test/mcp.ts: the MCP stdio JSON-RPC server.
 *
 * Every MCP method and all ten tools run against examples/ruritania. The one
 * write tool, propose_candidate, runs against a temp copy so the example
 * deployment is never dirtied. Security rejections (path traversal and
 * verification: verified), cache reuse and reload, progressive disclosure,
 * ranking/pagination, response budgets, and newline-delimited stdio framing
 * are checked too.
 */

import { PassThrough } from 'node:stream';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parse as parseYaml } from 'yaml';
import {
  createMcpHandler,
  runMcpStdio,
  type JsonRpcRequest,
  type JsonRpcResponse,
  type McpHandler
} from '../src/mcp/index.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const EXAMPLE = join(ROOT, 'examples', 'ruritania');

let failures = 0;
let passes = 0;
let nextId = 1;

function assert(name: string, cond: boolean, detail = ''): void {
  if (cond) {
    passes++;
    console.log('  ok    ' + name);
  } else {
    failures++;
    console.error('  FAIL  ' + name + (detail ? ': ' + detail : ''));
  }
}

async function callTool(
  handler: McpHandler,
  name: string,
  args: Record<string, unknown>
): Promise<{ isError: boolean; text: string; payload: unknown }> {
  const request: JsonRpcRequest = {
    jsonrpc: '2.0',
    id: nextId++,
    method: 'tools/call',
    params: { name, arguments: args }
  };
  const response = await handler.handleRequest(request);
  if (!response || response.result === undefined) {
    throw new Error(`tools/call ${name} returned no result: ${JSON.stringify(response)}`);
  }
  const result = response.result as {
    content?: Array<{ type?: string; text?: string }>;
    isError?: boolean;
  };
  const text = result.content?.[0]?.text ?? '';
  let payload: unknown = text;
  try {
    payload = JSON.parse(text);
  } catch {
    // Error results carry a plain message, not JSON.
  }
  return { isError: result.isError === true, text, payload };
}

function makeTempCopy(tempDirs: string[]): string {
  const work = mkdtempSync(join(tmpdir(), 'deepepisteme-mcp-'));
  tempDirs.push(work);
  const copy = join(work, 'ruritania');
  cpSync(EXAMPLE, copy, { recursive: true });
  const depPath = join(copy, 'deployment.ts');
  const dep = readFileSync(depPath, 'utf8');
  writeFileSync(depPath, dep.replaceAll('../../src/', `${pathToFileURL(join(ROOT, 'src')).href}/`));
  return copy;
}

interface ResolveProbeGlobal {
  __deepepistemeMcpProbeResolve?: number;
}

const PROBE_RECORDS = [
  '- id: alpha',
  '  title: "Exact identifier"',
  '  summary: "Body text"',
  '  start: "2024-01-01"',
  '- id: alpha-title',
  '  title: "Alpha in title"',
  '  summary: "Body text"',
  '  start: "2024-01-02"',
  '- id: a-summary',
  '  title: "No"',
  '  summary: "alpha in summary"',
  '  start: "2024-01-03"',
  '- id: z-summary',
  '  title: "No"',
  '  summary: "alpha in summary"',
  '  start: "2024-01-04"',
  ''
].join('\n');

function makeInstrumentedCopy(tempDirs: string[]): { dir: string; probePath: string } {
  const work = mkdtempSync(join(tmpdir(), 'deepepisteme-mcp-probe-'));
  tempDirs.push(work);
  const copy = join(work, 'ruritania');
  cpSync(EXAMPLE, copy, { recursive: true });
  const zodUrl = pathToFileURL(join(ROOT, 'node_modules', 'zod', 'index.js')).href;
  const engineUrl = pathToFileURL(join(ROOT, 'src', 'engine.ts')).href;
  const ruritaniaUrl = pathToFileURL(join(ROOT, 'examples', 'ruritania', 'deployment.ts')).href;
  const deploymentSource = `import { z } from ${JSON.stringify(zodUrl)};
import type { KindDefinition } from ${JSON.stringify(engineUrl)};
import { ruritania } from ${JSON.stringify(ruritaniaUrl)};

const state = globalThis as unknown as { __deepepistemeMcpProbeResolve?: number };
const probeKind: KindDefinition = {
  kind: 'probe',
  file: 'probe.yaml',
  schema: z.strictObject({
    id: z.string(),
    start: z.string().optional(),
    title: z.string().optional(),
    summary: z.string().optional()
  }),
  bearsClaims: false,
  layer: 'deployment',
  dated: {
    settled: false,
    spec(record) {
      if (record.id === 'alpha') {
        state.__deepepistemeMcpProbeResolve = (state.__deepepistemeMcpProbeResolve ?? 0) + 1;
      }
      return { start: typeof record.start === 'string' ? record.start : undefined };
    }
  }
};

export default { ...ruritania, extraKinds: [probeKind] };
`;
  writeFileSync(join(copy, 'deployment.ts'), deploymentSource);
  const probePath = join(copy, 'data', 'probe.yaml');
  writeFileSync(probePath, PROBE_RECORDS);
  return { dir: copy, probePath };
}

function probeResolveCount(): number {
  return (globalThis as ResolveProbeGlobal).__deepepistemeMcpProbeResolve ?? 0;
}

async function main(): Promise<void> {
  const tempDirs: string[] = [];
  const hadExampleContrib = existsSync(join(EXAMPLE, 'data', 'contrib'));

  try {
    const handler = createMcpHandler(EXAMPLE, {
      serverName: 'deepepisteme-mcp-test',
      serverVersion: '9.9.9'
    });

    // initialize
    const initResponse = await handler.handleRequest({
      jsonrpc: '2.0',
      id: nextId++,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'test-client', version: '1.0.0' }
      }
    });
    const initResult = initResponse?.result as {
      protocolVersion?: string;
      capabilities?: { tools?: Record<string, unknown>; resources?: Record<string, unknown> };
      serverInfo?: { name?: string; version?: string };
    };
    assert(
      'initialize returns protocolVersion 2024-11-05',
      initResult?.protocolVersion === '2024-11-05',
      JSON.stringify(initResult)
    );
    assert(
      'initialize advertises tools and resources capabilities',
      typeof initResult?.capabilities?.tools === 'object' &&
        typeof initResult?.capabilities?.resources === 'object'
    );
    assert(
      'initialize returns serverInfo with configured name and version',
      initResult?.serverInfo?.name === 'deepepisteme-mcp-test' &&
        initResult?.serverInfo?.version === '9.9.9',
      JSON.stringify(initResult?.serverInfo)
    );

    // notifications/initialized
    const initialized = await handler.handleRequest({
      jsonrpc: '2.0',
      method: 'notifications/initialized'
    });
    assert('notifications/initialized returns null', initialized === null);

    // ping
    const ping = await handler.handleRequest({ jsonrpc: '2.0', id: nextId++, method: 'ping' });
    assert(
      'ping returns an empty object',
      ping !== null &&
        ping.result !== undefined &&
        Object.keys(ping.result as Record<string, unknown>).length === 0,
      JSON.stringify(ping)
    );

    // tools/list
    const toolList = await handler.handleRequest({
      jsonrpc: '2.0',
      id: nextId++,
      method: 'tools/list'
    });
    const tools = ((toolList?.result as { tools?: Array<{ name: string; inputSchema?: { type?: string } }> })
      ?.tools ?? []);
    const toolNames = tools.map((tool) => tool.name).sort().join(',');
    assert(
      'tools/list exposes all ten tools',
      toolNames ===
        'claim_slots,corpus_check,corpus_reload,corpus_search,corpus_summary,graph_neighbors,graph_paths,graph_subgraph,propose_candidate,record_get',
      toolNames
    );
    assert(
      'every tool has an object JSON Schema inputSchema',
      tools.length === 10 && tools.every((tool) => tool.inputSchema?.type === 'object')
    );

    // unknown method
    const unknown = await handler.handleRequest({
      jsonrpc: '2.0',
      id: nextId++,
      method: 'does/not/exist'
    });
    assert(
      'unknown method returns JSON-RPC method not found error',
      unknown?.error?.code === -32601,
      JSON.stringify(unknown)
    );

    // corpus_summary
    const summaryCall = await callTool(handler, 'corpus_summary', {});
    const summary = summaryCall.payload as {
      name?: string;
      cutoff?: string;
      datasetHash?: string;
      counts?: Record<string, number>;
      totalRecords?: number;
      errorCount?: number;
      warningCount?: number;
      ok?: boolean;
    };
    assert(
      'corpus_summary returns deployment name and cutoff',
      summary.name === 'Ruritania' && summary.cutoff === '2026-06-01',
      JSON.stringify(summary)
    );
    assert(
      'corpus_summary returns a 64-hex datasetHash',
      typeof summary.datasetHash === 'string' && /^[0-9a-f]{64}$/.test(summary.datasetHash),
      String(summary.datasetHash)
    );
    assert(
      'corpus_summary returns record counts by kind and total',
      summary.counts?.event === 2 &&
        typeof summary.totalRecords === 'number' &&
        summary.totalRecords === Object.values(summary.counts ?? {}).reduce((sum, count) => sum + count, 0),
      JSON.stringify(summary.counts)
    );
    assert(
      'corpus_summary reports zero errors and two warnings',
      summary.ok === true && summary.errorCount === 0 && summary.warningCount === 2,
      JSON.stringify({ ok: summary.ok, e: summary.errorCount, w: summary.warningCount })
    );

    // corpus_check and filters
    const checkCall = await callTool(handler, 'corpus_check', {});
    const check = checkCall.payload as {
      ok?: boolean;
      errorCount?: number;
      warningCount?: number;
      findings?: Array<{ rule?: string; severity?: string }>;
    };
    assert(
      'corpus_check returns ok, counts, and findings',
      check.ok === true &&
        check.errorCount === 0 &&
        check.warningCount === 2 &&
        Array.isArray(check.findings) &&
        check.findings.length === 2,
      JSON.stringify(check)
    );
    const warningCheck = await callTool(handler, 'corpus_check', { severity: 'warning', limit: 1 });
    const warningPayload = warningCheck.payload as {
      errorCount?: number;
      warningCount?: number;
      findings?: Array<{ severity?: string }>;
    };
    assert(
      'corpus_check filters by severity and limit while keeping total counts',
      warningPayload.errorCount === 0 &&
        warningPayload.warningCount === 2 &&
        warningPayload.findings?.length === 1 &&
        warningPayload.findings[0]?.severity === 'warning',
      JSON.stringify(warningPayload)
    );
    const ruleCheck = await callTool(handler, 'corpus_check', { rule: 'V22' });
    const rulePayload = ruleCheck.payload as {
      findings?: Array<{ rule?: string }>;
    };
    assert(
      'corpus_check filters by rule',
      rulePayload.findings?.length === 2 && rulePayload.findings.every((f) => f.rule === 'V22'),
      JSON.stringify(rulePayload)
    );

    // corpus_search
    const searchCall = await callTool(handler, 'corpus_search', { query: 'CONCESSION' });
    const search = searchCall.payload as {
      total?: number;
      results?: Array<{ kind?: string; id?: string }>;
    };
    assert(
      'corpus_search matches case-insensitively across kinds',
      typeof search.total === 'number' &&
        search.total >= 1 &&
        Array.isArray(search.results) &&
        search.results.some((result) => result.id === 'ev-transport-concession-2024'),
      JSON.stringify(search)
    );
    assert(
      'tool responses are compact JSON',
      !searchCall.text.includes('\n') && !searchCall.text.includes('": "'),
      searchCall.text.slice(0, 120)
    );
    const filteredSearch = await callTool(handler, 'corpus_search', {
      query: 'concession',
      kind: 'event',
      confidence: 'A',
      basis: 'documented',
      limit: 1
    });
    const filteredPayload = filteredSearch.payload as {
      count?: number;
      results?: Array<{ kind?: string; id?: string; confidence?: string; basis?: string }>;
    };
    assert(
      'corpus_search filters by kind, confidence, and basis',
      filteredPayload.count === 1 &&
        filteredPayload.results?.length === 1 &&
        filteredPayload.results[0]?.kind === 'event' &&
        filteredPayload.results[0]?.id === 'ev-transport-concession-2024' &&
        filteredPayload.results[0]?.confidence === 'A' &&
        filteredPayload.results[0]?.basis === 'documented',
      JSON.stringify(filteredPayload)
    );

    // record_get
    const eventRecordCall = await callTool(handler, 'record_get', {
      kind: 'event',
      id: 'ev-cabinet-reshuffle-2024'
    });
    const eventRecord = eventRecordCall.payload as {
      record?: { id?: string; title_en?: string };
      basis?: string | null;
      interval?: unknown;
      sources?: Array<{ id?: string }>;
    };
    assert(
      'record_get returns record and linked sources',
      !eventRecordCall.isError &&
        eventRecord.record?.id === 'ev-cabinet-reshuffle-2024' &&
        eventRecord.sources?.length === 1 &&
        eventRecord.sources[0]?.id === 'herald-ruritania-2024-03-10',
      JSON.stringify(eventRecord)
    );
    assert(
      'record_get returns resolved basis for claim records',
      eventRecord.basis === 'reported',
      String(eventRecord.basis)
    );
    const positionRecordCall = await callTool(handler, 'record_get', {
      kind: 'position',
      id: 'pos-varn-minister-2022'
    });
    const positionRecord = positionRecordCall.payload as {
      interval?: { status?: string } | null;
      sources?: Array<{ id?: string }>;
    };
    assert(
      'record_get returns resolved interval for dated records',
      positionRecord.interval !== null &&
        typeof positionRecord.interval === 'object' &&
        typeof positionRecord.interval?.status === 'string',
      JSON.stringify(positionRecord.interval)
    );
    const missingRecord = await callTool(handler, 'record_get', {
      kind: 'event',
      id: 'ev-does-not-exist'
    });
    assert('record_get rejects a missing record', missingRecord.isError === true, missingRecord.text);

    // record_get progressive disclosure: includeSources and fields
    const defaultSource = (eventRecord.sources ?? [])[0] as Record<string, unknown> | undefined;
    assert(
      'record_get returns compact source stubs by default',
      defaultSource !== undefined &&
        Object.keys(defaultSource).sort().join(',') === 'id,tier,title',
      JSON.stringify(defaultSource)
    );
    const fullSourceCall = await callTool(handler, 'record_get', {
      kind: 'event',
      id: 'ev-cabinet-reshuffle-2024',
      includeSources: true
    });
    const fullSourcePayload = fullSourceCall.payload as {
      sources?: Array<Record<string, unknown>>;
    };
    const fullSource = fullSourcePayload.sources?.[0];
    assert(
      'record_get includeSources true returns full source records',
      fullSource !== undefined &&
        typeof fullSource.url === 'string' &&
        typeof fullSource.publisher === 'string' &&
        Object.keys(fullSource).length > 3,
      JSON.stringify(fullSource)
    );
    const projectedCall = await callTool(handler, 'record_get', {
      kind: 'event',
      id: 'ev-cabinet-reshuffle-2024',
      fields: ['title_en']
    });
    const projected = projectedCall.payload as {
      kind?: string;
      id?: string;
      record?: Record<string, unknown>;
    };
    const projectedKeys = Object.keys(projected.record ?? {}).sort().join(',');
    assert(
      'record_get fields projects record fields while preserving id and kind',
      projected.kind === 'event' &&
        projected.id === 'ev-cabinet-reshuffle-2024' &&
        projectedKeys === 'id,title_en' &&
        projected.record?.title_en === 'Cabinet reshuffle at the Ministry of Infrastructure',
      `${projected.kind}/${projected.id}: ${projectedKeys}`
    );

    // instrumented temp deployment: resolve caching, reload, ranking, pagination
    (globalThis as ResolveProbeGlobal).__deepepistemeMcpProbeResolve = 0;
    const instrumented = makeInstrumentedCopy(tempDirs);
    const cacheHandler = createMcpHandler(instrumented.dir);
    const rankedCall = await callTool(cacheHandler, 'corpus_search', {
      query: 'alpha',
      kind: 'probe'
    });
    const initialCount = probeResolveCount();
    assert(
      'first corpus_search populates the cache with at least one resolve',
      initialCount > 0,
      String(initialCount)
    );
    const ranked = rankedCall.payload as {
      totalMatched?: number;
      results?: Array<{ id?: string }>;
      offset?: number;
      limit?: number;
      hasMore?: boolean;
    };
    assert(
      'corpus_search ranks exact id > title > summary with deterministic kind:id tie-break',
      ranked.results?.map((entry) => entry.id).join(',') ===
        'alpha,alpha-title,a-summary,z-summary',
      JSON.stringify(ranked.results?.map((entry) => entry.id))
    );
    assert(
      'corpus_search returns totalMatched, offset, limit, and hasMore',
      ranked.totalMatched === 4 &&
        ranked.offset === 0 &&
        typeof ranked.limit === 'number' &&
        ranked.hasMore === false,
      JSON.stringify({ totalMatched: ranked.totalMatched, offset: ranked.offset, limit: ranked.limit, hasMore: ranked.hasMore })
    );
    const pageOne = await callTool(cacheHandler, 'corpus_search', {
      query: 'alpha',
      kind: 'probe',
      limit: 2,
      offset: 0
    });
    const pageTwo = await callTool(cacheHandler, 'corpus_search', {
      query: 'alpha',
      kind: 'probe',
      limit: 2,
      offset: 2
    });
    const pastEnd = await callTool(cacheHandler, 'corpus_search', {
      query: 'alpha',
      kind: 'probe',
      limit: 2,
      offset: 10
    });
    const pageOnePayload = pageOne.payload as {
      results?: Array<{ id?: string }>;
      count?: number;
      totalMatched?: number;
      hasMore?: boolean;
      offset?: number;
      limit?: number;
    };
    const pageTwoPayload = pageTwo.payload as {
      results?: Array<{ id?: string }>;
      count?: number;
      hasMore?: boolean;
    };
    const pastEndPayload = pastEnd.payload as {
      results?: Array<{ id?: string }>;
      hasMore?: boolean;
    };
    assert(
      'corpus_search offset paginates deterministically and reports hasMore',
      pageOnePayload.results?.map((entry) => entry.id).join(',') === 'alpha,alpha-title' &&
        pageOnePayload.count === 2 &&
        pageOnePayload.totalMatched === 4 &&
        pageOnePayload.offset === 0 &&
        pageOnePayload.limit === 2 &&
        pageOnePayload.hasMore === true &&
        pageTwoPayload.results?.map((entry) => entry.id).join(',') === 'a-summary,z-summary' &&
        pageTwoPayload.count === 2 &&
        pageTwoPayload.hasMore === false &&
        (pastEndPayload.results?.length ?? -1) === 0 &&
        pastEndPayload.hasMore === false,
      JSON.stringify({ one: pageOnePayload, two: pageTwoPayload, past: pastEndPayload })
    );
    await callTool(cacheHandler, 'record_get', { kind: 'probe', id: 'alpha' });
    await callTool(cacheHandler, 'corpus_search', { query: 'alpha', kind: 'probe', offset: 1 });
    await cacheHandler.handleRequest({ jsonrpc: '2.0', id: nextId++, method: 'resources/list' });
    assert(
      'resolve() runs once across sequential search, record_get, and listResources calls',
      probeResolveCount() === initialCount,
      `${probeResolveCount()} vs ${initialCount}`
    );
    const reloadCall = await callTool(cacheHandler, 'corpus_reload', {});
    const reloadPayload = reloadCall.payload as {
      reloaded?: boolean;
      counts?: Record<string, number>;
      datasetHash?: string;
    };
    assert(
      'corpus_reload refreshes the cache once and returns updated summary counts and hash',
      probeResolveCount() === initialCount * 2 &&
        reloadPayload.reloaded === true &&
        reloadPayload.counts?.probe === 4 &&
        typeof reloadPayload.datasetHash === 'string' &&
        /^[0-9a-f]{64}$/.test(reloadPayload.datasetHash),
      JSON.stringify({ count: probeResolveCount(), payload: reloadPayload })
    );
    writeFileSync(
      instrumented.probePath,
      `${PROBE_RECORDS}- id: alpha-new\n  title: "Fresh after reload"\n  summary: "alpha-new"\n  start: "2024-01-05"\n`
    );
    const staleSearch = await callTool(cacheHandler, 'corpus_search', {
      query: 'alpha-new',
      kind: 'probe'
    });
    await callTool(cacheHandler, 'corpus_reload', {});
    const refreshedSearch = await callTool(cacheHandler, 'corpus_search', {
      query: 'alpha-new',
      kind: 'probe'
    });
    assert(
      'cached corpus stays stable until corpus_reload then reflects new data',
      ((staleSearch.payload as { totalMatched?: number }).totalMatched ?? -1) === 0 &&
        ((refreshedSearch.payload as { totalMatched?: number }).totalMatched ?? -1) === 1 &&
        probeResolveCount() === initialCount * 3,
      JSON.stringify({
        stale: staleSearch.payload,
        refreshed: refreshedSearch.payload,
        count: probeResolveCount()
      })
    );

    // response budget truncation
    const budgetHandler = createMcpHandler(EXAMPLE, { maxResponseChars: 500 });
    const budgetedSearch = await callTool(budgetHandler, 'corpus_search', {
      query: 'concession',
      limit: 25
    });
    const budgetedSearchPayload = budgetedSearch.payload as {
      truncated?: boolean;
      guidance?: string;
      results?: unknown[];
      count?: number;
    };
    const budgetedSearchAgain = await callTool(budgetHandler, 'corpus_search', {
      query: 'concession',
      limit: 25
    });
    const budgetedRecord = await callTool(budgetHandler, 'record_get', {
      kind: 'event',
      id: 'ev-cabinet-reshuffle-2024',
      includeSources: true
    });
    const budgetedRecordPayload = budgetedRecord.payload as {
      truncated?: boolean;
      guidance?: string;
      record?: Record<string, unknown>;
    };
    assert(
      'corpus_search enforces maxResponseChars with valid JSON and truncated metadata',
      budgetedSearch.text.length <= 500 &&
        !budgetedSearch.isError &&
        budgetedSearchPayload.truncated === true &&
        typeof budgetedSearchPayload.guidance === 'string' &&
        /narrow|reduce|limit|fields/i.test(budgetedSearchPayload.guidance) &&
        budgetedSearch.text === budgetedSearchAgain.text &&
        (budgetedSearchPayload.results?.length ?? 1) < 25,
      `${budgetedSearch.text.length}: ${budgetedSearch.text.slice(0, 200)}`
    );
    assert(
      'record_get enforces maxResponseChars with valid JSON and truncated metadata',
      budgetedRecord.text.length <= 500 &&
        !budgetedRecord.isError &&
        budgetedRecordPayload.truncated === true &&
        typeof budgetedRecordPayload.guidance === 'string' &&
        /narrow|reduce|limit|fields|includeSources/i.test(budgetedRecordPayload.guidance),
      `${budgetedRecord.text.length}: ${budgetedRecord.text.slice(0, 200)}`
    );

    // claim_slots
    const slotsCall = await callTool(handler, 'claim_slots', {
      kind: 'event',
      id: 'ev-cabinet-reshuffle-2024'
    });
    const slotsPayload = slotsCall.payload as {
      kind?: string;
      id?: string;
      count?: number;
      slots?: Array<{ slot?: string; sentence?: string; value?: string }>;
    };
    assert(
      'claim_slots returns deterministic slots',
      !slotsCall.isError &&
        slotsPayload.kind === 'event' &&
        slotsPayload.id === 'ev-cabinet-reshuffle-2024' &&
        slotsPayload.count === slotsPayload.slots?.length &&
        (slotsPayload.count ?? 0) > 0 &&
        slotsPayload.slots?.[0]?.slot === 'date',
      JSON.stringify(slotsPayload)
    );
    const slotsAgain = await callTool(handler, 'claim_slots', {
      kind: 'event',
      id: 'ev-cabinet-reshuffle-2024'
    });
    assert(
      'claim_slots is deterministic across calls',
      JSON.stringify(slotsAgain.payload) === JSON.stringify(slotsCall.payload)
    );

    // graph_neighbors, graph_paths, graph_subgraph against examples/ruritania
    const gnCall = await callTool(handler, 'graph_neighbors', {
      nodeKey: 'elena-varn',
      direction: 'out',
      basisFloor: 'reported'
    });
    const gnPayload = gnCall.payload as {
      origin?: { key?: string; kind?: string; id?: string; label?: string };
      neighbors?: Array<{
        node?: { key?: string; kind?: string; id?: string; label?: string };
        edge?: { edgeId?: string; relationType?: string; basis?: string | null };
      }>;
    };
    assert(
      'graph_neighbors returns compact node handles and respects direction and basisFloor',
      !gnCall.isError &&
        gnPayload.origin?.key === 'person:elena-varn' &&
        Array.isArray(gnPayload.neighbors) &&
        gnPayload.neighbors.length > 0 &&
        gnPayload.neighbors.every(
          (entry) =>
            entry.node !== undefined &&
            Object.keys(entry.node).sort().join(',') === 'id,key,kind,label' &&
            (entry.edge?.basis === 'documented' || entry.edge?.basis === 'reported')
        ) &&
        gnPayload.neighbors.some((entry) => entry.node?.key === 'person:sofia-kern'),
      JSON.stringify(gnPayload)
    );

    const gnProvCall = await callTool(handler, 'graph_neighbors', {
      nodeKey: 'event:ev-transport-concession-2024',
      includeProvenance: true
    });
    const gnProvPayload = gnProvCall.payload as {
      neighbors?: Array<{ node?: { key?: string }; edge?: { relationType?: string } }>;
    };
    assert(
      'graph_neighbors includeProvenance returns cites edges',
      !gnProvCall.isError &&
        gnProvPayload.neighbors?.some(
          (entry) =>
            entry.edge?.relationType === 'cites' &&
            entry.node?.key === 'source:gazette-2024-decree-11'
        ) === true,
      JSON.stringify(gnProvPayload)
    );

    const gnBadDate = await callTool(handler, 'graph_neighbors', {
      nodeKey: 'person:elena-varn',
      asOf: 'invalid-date'
    });
    assert('graph_neighbors rejects invalid asOf token', gnBadDate.isError === true, gnBadDate.text);

    const gpCall = await callTool(handler, 'graph_paths', {
      fromKey: 'person:iren-voss',
      toKey: 'event:ev-cabinet-reshuffle-2024',
      maxHops: 3
    });
    const gpPayload = gpCall.payload as {
      paths?: Array<{
        hops?: number;
        nodes?: Array<{ key?: string }>;
        edges?: Array<{ relationType?: string }>;
      }>;
    };
    assert(
      'graph_paths finds multi-hop causal path in ruritania',
      !gpCall.isError &&
        Array.isArray(gpPayload.paths) &&
        gpPayload.paths.some(
          (path) =>
            path.hops === 2 &&
            path.edges?.map((e) => e.relationType).join(',') === 'actor_in,causes'
        ),
      JSON.stringify(gpPayload)
    );

    // Withdraw a relationship after a client has already traversed it.
    // The original snapshot must stay coherent until reload, then disappear.
    const correctionDir = makeTempCopy(tempDirs);
    const reader = createMcpHandler(correctionDir);
    async function snapshot(tool: 'corpus_summary' | 'corpus_reload') {
      const summary = await callTool(reader, tool, {});
      const hash = (summary.payload as { datasetHash?: string }).datasetHash;
      const result = await callTool(reader, 'graph_paths', {
        fromKey: 'person:elena-varn', toKey: 'person:marco-tell',
        maxHops: 1, relationTypes: ['appointment']
      });
      if (summary.isError || result.isError || !hash) throw new Error('Could not inspect correction fixture');
      return { hash, paths: (result.payload as { paths: unknown[] }).paths.length };
    }
    const original = await snapshot('corpus_summary');
    const relFile = join(correctionDir, 'data', 'relationships.yaml');
    const rows = parseYaml(readFileSync(relFile, 'utf8')) as Array<{ id: string }>;
    writeFileSync(relFile, JSON.stringify(rows.filter(row => row.id !== 'rel-varn-appoints-tell')));
    const cached = await snapshot('corpus_summary');
    const corrected = await snapshot('corpus_reload');
    const repeated = await snapshot('corpus_summary');
    assert(
      'withdrawn appointment remains visible in the old snapshot before reload',
      original.paths === 1 && cached.paths === 1 && cached.hash === original.hash
    );
    assert(
      'reload changes the dataset hash and removes the withdrawn path on successive reads',
      corrected.hash !== original.hash && corrected.paths === 0 &&
        repeated.hash === corrected.hash && repeated.paths === 0
    );

    const gsCall = await callTool(handler, 'graph_subgraph', {
      seedKeys: ['person:elena-varn'],
      hops: 2
    });
    const gsPayload = gsCall.payload as {
      nodes?: Array<{ key?: string }>;
      edges?: Array<{ edgeId?: string; from?: string; to?: string }>;
      truncated?: boolean;
    };
    assert(
      'graph_subgraph extracts compact k-hop ego subgraph',
      !gsCall.isError &&
        Array.isArray(gsPayload.nodes) &&
        Array.isArray(gsPayload.edges) &&
        gsPayload.nodes.some((n) => n.key === 'institution:ministry-infrastructure') &&
        gsPayload.nodes.every((n) => Object.keys(n).sort().join(',') === 'id,key,kind,label'),
      JSON.stringify(gsPayload)
    );

    const budgetedGraph = await callTool(budgetHandler, 'graph_subgraph', {
      seedKeys: ['person:elena-varn'],
      hops: 2
    });
    const budgetedGraphPayload = budgetedGraph.payload as {
      truncated?: boolean;
      guidance?: string;
    };
    assert(
      'graph_subgraph enforces maxResponseChars with valid JSON and truncated metadata',
      budgetedGraph.text.length <= 500 &&
        !budgetedGraph.isError &&
        budgetedGraphPayload.truncated === true &&
        typeof budgetedGraphPayload.guidance === 'string',
      `${budgetedGraph.text.length}: ${budgetedGraph.text.slice(0, 200)}`
    );

    // resources/list and resources/read
    const resourceList = await handler.handleRequest({
      jsonrpc: '2.0',
      id: nextId++,
      method: 'resources/list'
    });
    const resources = ((resourceList?.result as { resources?: Array<{ uri?: string }> })?.resources ?? []);
    const uris = resources.map((resource) => resource.uri);
    assert(
      'resources/list includes summary, kinds, and record resources',
      uris.includes('deepepisteme://summary') &&
        uris.includes('deepepisteme://kinds') &&
        uris.includes('deepepisteme://record/event/ev-cabinet-reshuffle-2024'),
      JSON.stringify(uris.slice(0, 5))
    );
    const summaryResource = await handler.handleRequest({
      jsonrpc: '2.0',
      id: nextId++,
      method: 'resources/read',
      params: { uri: 'deepepisteme://summary' }
    });
    const summaryResourceText =
      (summaryResource?.result as { contents?: Array<{ text?: string }> })?.contents?.[0]?.text ?? '';
    const summaryResourcePayload = JSON.parse(summaryResourceText) as {
      name?: string;
      datasetHash?: string;
    };
    assert(
      'resources/read summary returns the same summary JSON',
      summaryResourcePayload.name === 'Ruritania' &&
        summaryResourcePayload.datasetHash === summary.datasetHash,
      summaryResourceText.slice(0, 120)
    );
    const kindsResource = await handler.handleRequest({
      jsonrpc: '2.0',
      id: nextId++,
      method: 'resources/read',
      params: { uri: 'deepepisteme://kinds' }
    });
    const kindsText =
      (kindsResource?.result as { contents?: Array<{ text?: string }> })?.contents?.[0]?.text ?? '';
    const kindsPayload = JSON.parse(kindsText) as {
      kinds?: Array<{ kind?: string; file?: string }>;
    };
    assert(
      'resources/read kinds lists registered kinds and files',
      kindsPayload.kinds?.some((entry) => entry.kind === 'event' && entry.file === 'events.yaml') ===
        true,
      kindsText.slice(0, 120)
    );
    const recordResource = await handler.handleRequest({
      jsonrpc: '2.0',
      id: nextId++,
      method: 'resources/read',
      params: { uri: 'deepepisteme://record/event/ev-cabinet-reshuffle-2024' }
    });
    const recordText =
      (recordResource?.result as { contents?: Array<{ text?: string }> })?.contents?.[0]?.text ?? '';
    const recordPayload = JSON.parse(recordText) as { record?: { id?: string } };
    assert(
      'resources/read record returns the record JSON',
      recordPayload.record?.id === 'ev-cabinet-reshuffle-2024',
      recordText.slice(0, 120)
    );
    const missingResource = await handler.handleRequest({
      jsonrpc: '2.0',
      id: nextId++,
      method: 'resources/read',
      params: { uri: 'deepepisteme://record/event/ev-missing' }
    });
    assert(
      'resources/read rejects an unknown record resource',
      missingResource?.error !== undefined,
      JSON.stringify(missingResource)
    );

    // propose_candidate against a temp copy only
    const tempDir = makeTempCopy(tempDirs);
    const tempHandler = createMcpHandler(tempDir, { serverVersion: 'test-temp' });
    const beforeEvents = readFileSync(join(tempDir, 'data', 'events.yaml'), 'utf8');

    const traversal = await callTool(tempHandler, 'propose_candidate', {
      filename: '../events.yaml',
      document: {
        source: [
          {
            id: 'mcp-probe-source',
            title: 'MCP probe source',
            publisher: 'MCP Probe',
            date: '2024-05-01',
            url: 'https://example.invalid/mcp-probe',
            tier: 3,
            lang: 'en'
          }
        ]
      }
    });
    assert(
      'propose_candidate rejects path traversal filename',
      traversal.isError === true && /path separators|\.\.|strictly inside/.test(traversal.text),
      traversal.text
    );
    assert(
      'path traversal leaves canonical events.yaml untouched',
      readFileSync(join(tempDir, 'data', 'events.yaml'), 'utf8') === beforeEvents
    );
    const backslashTraversal = await callTool(tempHandler, 'propose_candidate', {
      filename: '..\\events.yaml',
      document: {}
    });
    assert(
      'propose_candidate rejects backslash traversal filename',
      backslashTraversal.isError === true,
      backslashTraversal.text
    );

    const verifiedCandidate = await callTool(tempHandler, 'propose_candidate', {
      filename: 'verified-probe.yaml',
      document: {
        event: [
          {
            id: 'ev-mcp-verified-probe',
            date: '2024-05-01',
            title_en: 'MCP verified probe',
            category: 'political',
            summary: 'A probe event for the MCP verification test.',
            confidence: 'B',
            verification: 'verified',
            sources: ['herald-ruritania-2024-03-10']
          }
        ]
      }
    });
    assert(
      'propose_candidate rejects verification: verified',
      verifiedCandidate.isError === true &&
        /verification: verified|V33/.test(verifiedCandidate.text),
      verifiedCandidate.text
    );
    assert(
      'rejected verified candidate file is not written',
      !existsSync(join(tempDir, 'data', 'contrib', 'verified-probe.yaml'))
    );

    const proposed = await callTool(tempHandler, 'propose_candidate', {
      filename: 'probe-2026-12-26.yaml',
      document: {
        source: [
          {
            id: 'mcp-probe-source',
            title: 'MCP probe source',
            publisher: 'MCP Probe',
            date: '2024-05-01',
            url: 'https://example.invalid/mcp-probe',
            tier: 3,
            lang: 'en'
          }
        ]
      }
    });
    const proposedPayload = proposed.payload as {
      ok?: boolean;
      relativePath?: string;
      recordCount?: number;
    };
    assert(
      'propose_candidate writes a valid candidate file',
      proposed.isError === false &&
        proposedPayload.ok === true &&
        proposedPayload.relativePath === 'data/contrib/probe-2026-12-26.yaml' &&
        proposedPayload.recordCount === 1,
      proposed.text
    );
    const candidatePath = join(tempDir, 'data', 'contrib', 'probe-2026-12-26.yaml');
    assert('candidate file exists under data/contrib', existsSync(candidatePath));
    const parsedCandidate = parseYaml(readFileSync(candidatePath, 'utf8')) as {
      source?: Array<{ id?: string }>;
    };
    assert(
      'candidate YAML round-trips with the proposed records',
      Array.isArray(parsedCandidate.source) &&
        parsedCandidate.source[0]?.id === 'mcp-probe-source',
      readFileSync(candidatePath, 'utf8')
    );
    assert(
      'propose_candidate leaves canonical events.yaml untouched',
      readFileSync(join(tempDir, 'data', 'events.yaml'), 'utf8') === beforeEvents
    );
    assert(
      'examples/ruritania was never dirtied by propose_candidate',
      existsSync(join(EXAMPLE, 'data', 'contrib')) === hadExampleContrib &&
        !existsSync(join(EXAMPLE, 'data', 'contrib', 'probe-2026-12-26.yaml'))
    );

    // runMcpStdio with a PassThrough stream pair
    const input = new PassThrough();
    const output = new PassThrough();
    let rawOutput = '';
    output.on('data', (chunk: Buffer | string) => {
      rawOutput += chunk.toString();
    });
    const stdioPromise = runMcpStdio(EXAMPLE, {
      input,
      output,
      serverVersion: 'stdio-test'
    });
    const frames: JsonRpcRequest[] = [
      {
        jsonrpc: '2.0',
        id: 101,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'stdio-test', version: '1.0.0' }
        }
      },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 102, method: 'ping' },
      { jsonrpc: '2.0', id: 103, method: 'tools/list' },
      {
        jsonrpc: '2.0',
        id: 104,
        method: 'tools/call',
        params: { name: 'corpus_summary', arguments: {} }
      }
    ];
    input.write(frames.map((frame) => JSON.stringify(frame)).join('\n') + '\n');
    input.end();
    await stdioPromise;

    const outputLines = rawOutput.split('\n').filter((line) => line.trim().length > 0);
    let allValidFrames = outputLines.length === 4;
    const stdioResponses: JsonRpcResponse[] = [];
    for (const line of outputLines) {
      try {
        const parsed = JSON.parse(line) as JsonRpcResponse;
        if (parsed.jsonrpc !== '2.0') allValidFrames = false;
        stdioResponses.push(parsed);
      } catch {
        allValidFrames = false;
      }
    }
    assert(
      'runMcpStdio writes only valid JSON-RPC frames and skips notifications',
      allValidFrames && stdioResponses.length === 4,
      rawOutput
    );
    assert(
      'runMcpStdio preserves request ids across multiple requests',
      stdioResponses.map((response) => response.id).join(',') === '101,102,103,104',
      JSON.stringify(stdioResponses.map((response) => response.id))
    );
    const stdioInit = stdioResponses[0]?.result as { serverInfo?: { version?: string } };
    assert(
      'runMcpStdio forwards serverVersion to initialize',
      stdioInit?.serverInfo?.version === 'stdio-test',
      JSON.stringify(stdioInit?.serverInfo)
    );
    const stdioSummaryText =
      (stdioResponses[3]?.result as { content?: Array<{ text?: string }> })?.content?.[0]?.text ?? '';
    let stdioSummaryName: string | undefined;
    try {
      stdioSummaryName = (JSON.parse(stdioSummaryText) as { name?: string }).name;
    } catch {
      stdioSummaryName = undefined;
    }
    assert(
      'runMcpStdio executes tools over stdio',
      stdioSummaryName === 'Ruritania',
      stdioSummaryText.slice(0, 120)
    );
  } finally {
    for (const dir of tempDirs) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // Best effort cleanup.
      }
    }
  }
}

main()
  .then(() => {
    console.log(`\n  ${passes} passed, ${failures} failed`);
    if (failures > 0) process.exit(1);
  })
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
