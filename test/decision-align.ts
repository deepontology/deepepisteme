/**
 * test/decision-align.ts: opt-in DecisionAdapter interface and two-stage
 * locate-then-judge alignment runner, offline.
 *
 * Covers reference adapters against injectable fetch stubs and error paths,
 * question and outcome validation, deterministic slot decomposition and
 * blinding, real Capture Store span verification (missing, low quality,
 * hallucinated quotes, page locators, multilingual folding), cross-family
 * disagreement routing, policy thresholds, append-only resumability,
 * dry-run cost estimation, data/ immutability and path boundaries, and the
 * `deepepisteme align` CLI against a loopback stub server.
 */

import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  CAPTURE_SCHEMA_VERSION,
  sha256Hex,
  verifySpanInCapture,
  type CaptureLineOffset,
  type CaptureMeta,
  type CaptureOffsets,
  type CapturePageOffset,
  type CaptureQuality
} from '../src/ops/capture.ts';
import { initDeployment } from '../src/ops/init.ts';
import {
  DecisionAdapterError,
  createGeminiDecisionAdapter,
  createJevDecisionAdapter,
  createLocalDecisionAdapter,
  createMockDecisionAdapter,
  parseAndValidateOutcomes,
  validateDecisionQuestions,
  type DecisionAdapter,
  type DecisionEvaluateInput,
  type DecisionQuestion
} from '../src/ops/decision.ts';
import {
  ALIGNMENT_VERDICT_CHOICES,
  MISSING_CAPTURE_HASH,
  aggregateAlignmentVerdict,
  alignmentResumeKey,
  alignmentRubricHash,
  assertOutsideDataDir,
  buildAlignmentQuestions,
  defaultSlotDecomposer,
  loadCaptureIndex,
  routeAlignmentRecord,
  runAlignment,
  validateRunName,
  type AlignmentPolicy,
  type AlignmentRecord,
  type AlignmentVerdict,
  type SlotAlignmentResult
} from '../src/ops/align.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const BIN = join(ROOT, 'bin', 'deepepisteme.js');
const FIXED_ISO = '2026-01-02T03:04:05.000Z';
const FIXED_NOW = (): Date => new Date(FIXED_ISO);
const TEST_SOURCE_ID = 'src-1';
const TEST_SOURCE_URL = 'https://example.test/source';
const SIMPLE_QUOTE = 'Elena Varn held role-infra-minister from 2022-03-15 to 2024-03-10.';
const DATASET_HASH = sha256Hex(new TextEncoder().encode('alignment-test-dataset-v1'));

let failures = 0;
let passes = 0;

function assert(name: string, cond: boolean, detail = '') {
  if (cond) {
    passes++;
    console.log(`  ✓ ${name}`);
  } else {
    failures++;
    console.error(`  ✗ ${name}${detail ? `: ${detail}` : ''}`);
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

async function caught(fn: () => unknown | Promise<unknown>): Promise<unknown> {
  try {
    await fn();
    return undefined;
  } catch (error) {
    return error;
  }
}

async function expectThrows(
  name: string,
  fn: () => unknown | Promise<unknown>,
  check?: (error: unknown) => boolean
): Promise<void> {
  const error = await caught(fn);
  assert(
    name,
    error !== undefined && (check ? check(error) : true),
    error === undefined ? 'no error thrown' : errorText(error)
  );
}

async function expectAdapterError(
  name: string,
  fn: () => unknown | Promise<unknown>,
  code: string,
  check?: (error: DecisionAdapterError) => boolean
): Promise<void> {
  const error = await caught(fn);
  if (error instanceof DecisionAdapterError) {
    assert(
      name,
      error.code === code &&
        typeof error.adapterId === 'string' &&
        error.adapterId.length > 0 &&
        (check ? check(error) : true),
      `code=${error.code} adapterId=${error.adapterId} status=${String(error.status)} message=${error.message}`
    );
  } else {
    assert(
      name,
      false,
      error === undefined ? 'no error thrown' : `not a DecisionAdapterError: ${errorText(error)}`
    );
  }
}

async function withEnv<T>(
  overrides: Readonly<Record<string, string | undefined>>,
  fn: () => Promise<T> | T
): Promise<T> {
  const saved = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(overrides)) {
    saved.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

// ---------------------------------------------------------------------------
// Fetch and response helpers
// ---------------------------------------------------------------------------

interface FetchCall {
  url: string;
  init: RequestInit | undefined;
  body: unknown;
  rawBody: string;
  header(name: string): string;
}

function headerValue(init: RequestInit | undefined, name: string): string {
  const headers = init?.headers;
  if (!headers) return '';
  if (typeof (headers as Headers).get === 'function') {
    return (headers as Headers).get(name) ?? '';
  }
  if (Array.isArray(headers)) {
    const found = headers.find(([key]) => key.toLowerCase() === name);
    return found ? found[1] : '';
  }
  for (const [key, value] of Object.entries(headers as Record<string, string>)) {
    if (key.toLowerCase() === name) return String(value);
  }
  return '';
}

function mockFetch(
  handler: (call: FetchCall) => Response | Promise<Response>
): { fetchImpl: typeof fetch; calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const fetchImpl = (async (input: unknown, init?: RequestInit) => {
    let url = '';
    if (typeof input === 'string') url = input;
    else if (input instanceof URL) url = input.href;
    else url = String((input as { url?: string }).url ?? input);
    const rawBody = typeof init?.body === 'string' ? init.body : '';
    let body: unknown = rawBody;
    if (rawBody.length > 0) {
      try {
        body = JSON.parse(rawBody) as unknown;
      } catch {
        body = rawBody;
      }
    }
    const call: FetchCall = {
      url,
      init,
      body,
      rawBody,
      header: (name) => headerValue(init, name)
    };
    calls.push(call);
    return await handler(call);
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  });
}

function textResponse(body: string, status = 200, contentType = 'text/plain'): Response {
  return new Response(body, { status, headers: { 'content-type': contentType } });
}

// ---------------------------------------------------------------------------
// Capture Store fixture helper
// ---------------------------------------------------------------------------

interface CaptureFixtureOptions {
  text?: string;
  pages?: readonly string[];
  rawText?: string;
  rawExtension?: string;
  contentType?: string | null;
  requestedUrl?: string;
  qualityFloorPassed?: boolean;
  qualityFlag?: CaptureQuality['flag'];
  unreadableRatio?: number;
}

interface CaptureFixture {
  sha256: string;
  dir: string;
  text: string;
  offsets: CaptureOffsets;
  meta: CaptureMeta;
  rawBytes: Uint8Array;
}

function writeCaptureFixture(storeDir: string, opts: CaptureFixtureOptions = {}): CaptureFixture {
  const text = opts.pages !== undefined ? opts.pages.join('\n') : (opts.text ?? SIMPLE_QUOTE);
  const pageTexts = opts.pages !== undefined ? opts.pages : [text];
  const textLines = text.split('\n');
  let cursor = 0;
  const lines: CaptureLineOffset[] = textLines.map((lineText, index) => {
    const startByte = cursor;
    const endByte = startByte + Buffer.byteLength(lineText, 'utf8');
    cursor = endByte + 1;
    return { line: index + 1, page: null, startByte, endByte };
  });
  const pages: CapturePageOffset[] = [];
  let nextLine = 0;
  for (let pageIndex = 0; pageIndex < pageTexts.length; pageIndex++) {
    const pageLineCount = pageTexts[pageIndex]!.split('\n').length;
    const first = lines[nextLine]!;
    const last = lines[nextLine + pageLineCount - 1]!;
    pages.push({
      page: pageIndex + 1,
      startByte: first.startByte,
      endByte: last.endByte,
      startLine: first.line,
      endLine: last.line
    });
    for (let lineIndex = nextLine; lineIndex < nextLine + pageLineCount; lineIndex++) {
      lines[lineIndex]!.page = pageIndex + 1;
    }
    nextLine += pageLineCount;
  }

  const rawText = opts.rawText ?? text;
  const rawBytes = Buffer.from(rawText, 'utf8');
  const sha = sha256Hex(new Uint8Array(rawBytes));
  const totalBytes = Buffer.byteLength(text, 'utf8');
  const offsets: CaptureOffsets = {
    schemaVersion: CAPTURE_SCHEMA_VERSION,
    sha256: sha,
    byteLength: totalBytes,
    lineCount: lines.length,
    pages,
    lines,
    blocks: [
      {
        index: 0,
        page: null,
        tag: 'p',
        startByte: 0,
        endByte: totalBytes,
        startLine: 1,
        endLine: lines.length
      }
    ]
  };
  const quality: CaptureQuality = {
    unreadableRatio: opts.unreadableRatio ?? 0,
    boilerplateRatio: 0,
    ocrMeanConfidence: null,
    qualityFloorPassed: opts.qualityFloorPassed ?? true,
    ...(opts.qualityFlag !== undefined ? { flag: opts.qualityFlag } : {})
  };
  const requestedUrl = opts.requestedUrl ?? TEST_SOURCE_URL;
  const contentType = opts.contentType === undefined ? 'text/plain; charset=utf-8' : opts.contentType;
  const rawExtension = opts.rawExtension ?? 'txt';
  const meta: CaptureMeta = {
    schemaVersion: CAPTURE_SCHEMA_VERSION,
    sha256: sha,
    requestedUrl,
    finalUrl: requestedUrl,
    httpStatus: 200,
    fetchedAt: FIXED_ISO,
    contentType,
    rawExtension,
    rawByteLength: rawBytes.length,
    waybackSnapshotUrl: null,
    extractor: 'alignment-test',
    extractorVersion: 'test',
    quality
  };
  const dir = join(storeDir, sha);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `raw.${rawExtension}`), rawBytes);
  writeFileSync(join(dir, 'text.txt'), text, 'utf8');
  writeFileSync(join(dir, 'offsets.json'), JSON.stringify(offsets, null, 2) + '\n', 'utf8');
  writeFileSync(join(dir, 'meta.json'), JSON.stringify(meta, null, 2) + '\n', 'utf8');
  return { sha256: sha, dir, text, offsets, meta, rawBytes: new Uint8Array(rawBytes) };
}

// ---------------------------------------------------------------------------
// Alignment fixture and assertions helpers
// ---------------------------------------------------------------------------

function evidenceFor(quote: string, locator = 'p. 1'): Record<string, unknown>[] {
  return [
    {
      passage_type: 'quote',
      passage: quote,
      locator,
      retrieved_at: '2026-01-15',
      capture_missing: '2026-06-01',
      lineage: []
    }
  ];
}

function positionRecord(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'pos-varn-minister-2022',
    holder: 'elena-varn',
    role: 'role-infra-minister',
    start: '2022-03-15',
    end: '2024-03-10',
    sources: [TEST_SOURCE_ID],
    ...overrides
  };
}

function alignRecords(
  record: Record<string, unknown>,
  opts: { kind?: string; sourceUrl?: string } = {}
): Readonly<Record<string, readonly unknown[]>> {
  const sourceId = Array.isArray(record['sources']) ? String(record['sources'][0]) : TEST_SOURCE_ID;
  return {
    source: [{ id: sourceId, url: opts.sourceUrl ?? TEST_SOURCE_URL }],
    [opts.kind ?? 'position']: [record]
  };
}

type AlignInput = Parameters<typeof runAlignment>[0];
type RunSummary = Awaited<ReturnType<typeof runAlignment>>;

function baseAlignInput(
  work: string,
  depDir: string,
  capturesDir: string
): AlignInput {
  return {
    deploymentDir: depDir,
    run: 'test-run',
    capturesDir,
    outPath: join(work, 'out', 'run.jsonl'),
    records: {},
    datasetHash: DATASET_HASH,
    now: FIXED_NOW
  };
}

function observingAdapter(base: DecisionAdapter, inputs: DecisionEvaluateInput[]): DecisionAdapter {
  return {
    id: base.id,
    family: base.family,
    multimodal: base.multimodal,
    evaluate(input) {
      inputs.push(input);
      return base.evaluate(input);
    }
  };
}

function supportedMock(
  opts: Parameters<typeof createMockDecisionAdapter>[0] = {}
): DecisionAdapter {
  return createMockDecisionAdapter({
    defaultChoice: 'supported',
    defaultProbability: 0.95,
    defaultConfidence: 0.9,
    ...opts
  });
}

function readJsonl(path: string): AlignmentRecord[] {
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as AlignmentRecord);
}

function snapshotTree(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(root)) return out;
  const walk = (dir: string): void => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name)
    );
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        out[relative(root, full)] = sha256Hex(new Uint8Array(readFileSync(full)));
      }
    }
  };
  walk(root);
  return out;
}

function scaffoldDeployment(dir: string, name: string): string {
  return initDeployment(dir, {
    template: 'minimal',
    name,
    engineSpecifier: pathToFileURL(join(ROOT, 'src', 'index.ts')).href
  }).dir;
}

function cliEnv(
  envOverrides?: Readonly<Record<string, string | undefined>>
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (envOverrides !== undefined) {
    for (const [key, value] of Object.entries(envOverrides)) {
      if (value === undefined) delete env[key];
      else env[key] = value;
    }
  }
  return env;
}

function runCli(
  args: readonly string[],
  envOverrides?: Readonly<Record<string, string | undefined>>
) {
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    env: cliEnv(envOverrides)
  });
}

function spawnCli(
  args: readonly string[],
  envOverrides?: Readonly<Record<string, string | undefined>>
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolveRun) => {
    const child = spawn(process.execPath, [BIN, ...args], {
      cwd: ROOT,
      env: cliEnv(envOverrides)
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.on('close', (code) => resolveRun({ status: code, stdout, stderr }));
    child.on('error', (error) =>
      resolveRun({ status: null, stdout, stderr: `${stderr}${error.message}` })
    );
  });
}

// ---------------------------------------------------------------------------
// 1. DecisionAdapter reference adapters and validation
// ---------------------------------------------------------------------------

{
  const noulQuestion: DecisionQuestion = {
    id: 'q-noul',
    kind: 'noul',
    prompt: 'Does the passage state that Elena Varn held the role?'
  };
  const choiceQuestion: DecisionQuestion = {
    id: 'q-choice',
    kind: 'choice',
    prompt: 'Which verdict fits the passage?',
    choices: ['alpha', 'beta', 'gamma']
  };
  const scoreQuestion: DecisionQuestion = {
    id: 'q-score',
    kind: 'score',
    prompt: 'How complete is the support?',
    rubric: ['low', 'medium', 'high']
  };
  const allQuestions: DecisionQuestion[] = [noulQuestion, choiceQuestion, scoreQuestion];

  // Gemini: one batched POST, API key header, base64 media, shuffled response order.
  {
    const mediaBytes = new TextEncoder().encode('MEDIA-PAYLOAD-54');
    const mediaBase64 = Buffer.from(mediaBytes).toString('base64');
    const shuffled = [
      { id: 'q-score', choice: 'high', probability: 0.7, confidence: 0.65 },
      { id: 'q-noul', choice: 'yes', probability: 0.92, confidence: 0.9 },
      {
        id: 'q-choice',
        choice: 'beta',
        probability: 0.85,
        confidence: 0.8,
        distribution: { alpha: 0.15, beta: 0.85 }
      }
    ];
    const mock = mockFetch(() => jsonResponse({ outcomes: shuffled }));
    await withEnv({ GEMINI_API_KEY: 'gem-env-key' }, async () => {
      const adapter = createGeminiDecisionAdapter({
        id: 'gemini-test',
        fetchImpl: mock.fetchImpl,
        timeoutMs: 2000
      });
      assert(
        'gemini adapter: family gemini and multimodal true',
        adapter.family === 'gemini' && adapter.multimodal === true && adapter.id === 'gemini-test',
        `${adapter.id}/${adapter.family}/${String(adapter.multimodal)}`
      );
      const outcomes = await adapter.evaluate({
        contextText: 'Elena Varn held role-infra-minister from 2022-03-15 to 2024-03-10.',
        contextMedia: { mimeType: 'image/png', bytes: mediaBytes },
        questions: allQuestions
      });
      assert(
        'gemini adapter: batches noul, choice and score into one POST',
        mock.calls.length === 1 &&
          mock.calls[0]?.init?.method === 'POST' &&
          Array.isArray((mock.calls[0]?.body as { questions?: unknown }).questions) &&
          (mock.calls[0]?.body as { questions: DecisionQuestion[] }).questions.length === 3,
        JSON.stringify(mock.calls[0]?.body)
      );
      assert(
        'gemini adapter: sends GEMINI_API_KEY in x-goog-api-key',
        mock.calls[0]?.header('x-goog-api-key') === 'gem-env-key',
        JSON.stringify(mock.calls[0]?.header('x-goog-api-key'))
      );
      const sent = mock.calls[0]?.body as {
        context?: { text?: string; media?: { mimeType?: string; data?: string } };
      };
      assert(
        'gemini adapter: sends context text and base64-encoded media',
        sent.context?.text === 'Elena Varn held role-infra-minister from 2022-03-15 to 2024-03-10.' &&
          sent.context?.media?.mimeType === 'image/png' &&
          sent.context?.media?.data === mediaBase64,
        JSON.stringify(sent.context)
      );
      assert(
        'gemini adapter: returns shuffled outcomes in input question order',
        outcomes.map((o) => o.id).join(',') === 'q-noul,q-choice,q-score' &&
          outcomes[0]?.choice === 'yes' &&
          outcomes[1]?.choice === 'beta' &&
          outcomes[1]?.probability === 0.85 &&
          outcomes[1]?.confidence === 0.8 &&
          outcomes[1]?.distribution?.beta === 0.85 &&
          outcomes[2]?.choice === 'high',
        JSON.stringify(outcomes)
      );
    });
  }

  // Gemini missing key, HTTP error, malformed JSON, network error, timeout, invalid outcome.
  {
    await withEnv({ GEMINI_API_KEY: undefined }, async () => {
      const mock = mockFetch(() => jsonResponse({ outcomes: [] }));
      let adapter!: DecisionAdapter;
      const constructError = await caught(() => {
        adapter = createGeminiDecisionAdapter({ id: 'gemini-nokey', fetchImpl: mock.fetchImpl });
      });
      assert(
        'gemini adapter: construction succeeds without GEMINI_API_KEY',
        constructError === undefined && adapter !== undefined,
        errorText(constructError)
      );
      await expectAdapterError(
        'gemini adapter: evaluate without GEMINI_API_KEY throws missing-api-key',
        () => adapter.evaluate({ contextText: 'text', questions: [noulQuestion] }),
        'missing-api-key',
        (err) => err.adapterId === 'gemini-nokey' && err.status === undefined
      );
      assert('gemini adapter: missing API key makes no fetch call', mock.calls.length === 0);
    });

    {
      const mock = mockFetch(() => textResponse('boom', 500));
      const adapter = createGeminiDecisionAdapter({
        id: 'gemini-500',
        apiKey: 'k',
        fetchImpl: mock.fetchImpl
      });
      await expectAdapterError(
        'gemini adapter: HTTP 500 throws http-error with status 500',
        () => adapter.evaluate({ contextText: 'text', questions: [noulQuestion] }),
        'http-error',
        (err) => err.status === 500 && err.adapterId === 'gemini-500'
      );
    }

    {
      const mock = mockFetch(() => textResponse('not json at all', 200, 'application/json'));
      const adapter = createGeminiDecisionAdapter({
        id: 'gemini-json',
        apiKey: 'k',
        fetchImpl: mock.fetchImpl
      });
      await expectAdapterError(
        'gemini adapter: invalid JSON body throws malformed-response',
        () => adapter.evaluate({ contextText: 'text', questions: [noulQuestion] }),
        'malformed-response',
        (err) => err.adapterId === 'gemini-json'
      );
    }

    {
      const mock = mockFetch(() => {
        throw new TypeError('connect ECONNREFUSED');
      });
      const adapter = createGeminiDecisionAdapter({
        id: 'gemini-net',
        apiKey: 'k',
        fetchImpl: mock.fetchImpl
      });
      await expectAdapterError(
        'gemini adapter: rejected fetch throws network-error',
        () => adapter.evaluate({ contextText: 'text', questions: [noulQuestion] }),
        'network-error',
        (err) => err.adapterId === 'gemini-net'
      );
      assert('gemini adapter: network-error attempted one fetch', mock.calls.length === 1);
    }

    {
      const mock = mockFetch(() => new Promise<Response>(() => {}));
      const adapter = createGeminiDecisionAdapter({
        id: 'gemini-timeout',
        apiKey: 'k',
        fetchImpl: mock.fetchImpl,
        timeoutMs: 20
      });
      await expectAdapterError(
        'gemini adapter: request timeout throws timeout',
        () => adapter.evaluate({ contextText: 'text', questions: [noulQuestion] }),
        'timeout',
        (err) => err.adapterId === 'gemini-timeout'
      );
    }

    {
      const mock = mockFetch(() =>
        jsonResponse({
          outcomes: [{ id: 'q-choice', choice: 'delta', probability: 0.8, confidence: 0.7 }]
        })
      );
      const adapter = createGeminiDecisionAdapter({
        id: 'gemini-bad-choice',
        apiKey: 'k',
        fetchImpl: mock.fetchImpl
      });
      await expectAdapterError(
        'gemini adapter: invalid outcome choice throws malformed-response',
        () => adapter.evaluate({ contextText: 'text', questions: [choiceQuestion] }),
        'malformed-response'
      );
    }
  }

  // Jev: bearer header, env fallback, media rejection, missing key.
  {
    const mock = mockFetch(() =>
      jsonResponse({
        outcomes: [
          { id: 'q-choice', choice: 'beta', probability: 0.88, confidence: 0.8 },
          { id: 'q-noul', choice: 'yes', probability: 0.77, confidence: 0.7 }
        ]
      })
    );
    await withEnv({ TYPESAFE_API_KEY: 'jev-env-key', JEV_API_KEY: undefined }, async () => {
      const adapter = createJevDecisionAdapter({
        id: 'jev-test',
        fetchImpl: mock.fetchImpl
      });
      assert(
        'jev adapter: family jev and text-only',
        adapter.family === 'jev' && adapter.multimodal === false,
        `${adapter.family}/${String(adapter.multimodal)}`
      );
      const outcomes = await adapter.evaluate({
        contextText: 'Jev context text',
        questions: [noulQuestion, choiceQuestion]
      });
      assert(
        'jev adapter: sends Authorization Bearer key',
        mock.calls.length === 1 && mock.calls[0]?.header('authorization') === 'Bearer jev-env-key',
        `${mock.calls.length} ${mock.calls[0]?.header('authorization')}`
      );
      assert(
        'jev adapter: posts context and questions and returns outcomes',
        (mock.calls[0]?.body as { context?: string }).context === 'Jev context text' &&
          outcomes.map((o) => o.id).join(',') === 'q-noul,q-choice' &&
          outcomes[1]?.choice === 'beta',
        JSON.stringify({ body: mock.calls[0]?.body, outcomes })
      );
    });

    await withEnv({ TYPESAFE_API_KEY: undefined, JEV_API_KEY: 'jev-fallback' }, async () => {
      const fallbackMock = mockFetch(() =>
        jsonResponse({ outcomes: [{ id: 'q-noul', choice: 'no', probability: 0.2, confidence: 0.8 }] })
      );
      const adapter = createJevDecisionAdapter({
        id: 'jev-fallback',
        fetchImpl: fallbackMock.fetchImpl
      });
      const outcomes = await adapter.evaluate({
        contextText: 'text',
        questions: [noulQuestion]
      });
      assert(
        'jev adapter: falls back to JEV_API_KEY',
        fallbackMock.calls[0]?.header('authorization') === 'Bearer jev-fallback' &&
          outcomes[0]?.choice === 'no',
        JSON.stringify({ header: fallbackMock.calls[0]?.header('authorization'), outcomes })
      );
    });

    await withEnv({ TYPESAFE_API_KEY: undefined, JEV_API_KEY: undefined }, async () => {
      const mock = mockFetch(() => jsonResponse({ outcomes: [] }));
      const adapter = createJevDecisionAdapter({ id: 'jev-nokey', fetchImpl: mock.fetchImpl });
      await expectAdapterError(
        'jev adapter: evaluate without key throws missing-api-key',
        () => adapter.evaluate({ contextText: 'text', questions: [noulQuestion] }),
        'missing-api-key',
        (err) => err.adapterId === 'jev-nokey'
      );
      assert('jev adapter: missing key makes no fetch call', mock.calls.length === 0);
    });

    {
      const mock = mockFetch(() => jsonResponse({ outcomes: [] }));
      const adapter = createJevDecisionAdapter({
        id: 'jev-media',
        apiKey: 'jev-key',
        fetchImpl: mock.fetchImpl
      });
      await expectAdapterError(
        'jev adapter: rejects contextMedia with unsupported-media',
        () =>
          adapter.evaluate({
            contextText: 'text',
            contextMedia: { mimeType: 'image/png', bytes: new Uint8Array([1, 2, 3]) },
            questions: [noulQuestion]
          }),
        'unsupported-media',
        (err) => err.adapterId === 'jev-media'
      );
      assert('jev adapter: unsupported media makes no fetch call', mock.calls.length === 0);
    }
  }

  // Local adapter: openai and ollama protocols, no key, media rejection, malformed content.
  {
    const localOutcomes = [
      { id: 'q-noul', choice: 'yes', probability: 0.9, confidence: 0.85 },
      { id: 'q-choice', choice: 'alpha', probability: 0.8, confidence: 0.75 }
    ];
    const openaiMock = mockFetch((call) => {
      assert(
        'local openai adapter: posts JSON questions to endpoint',
        call.header('content-type').includes('application/json') &&
          Array.isArray((call.body as { questions?: unknown }).questions) &&
          (call.body as { questions: DecisionQuestion[] }).questions[0]?.id === 'q-noul',
        JSON.stringify(call.body)
      );
      return jsonResponse({
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: JSON.stringify({ outcomes: localOutcomes }) },
            finish_reason: 'stop'
          }
        ]
      });
    });
    await withEnv(
      {
        GEMINI_API_KEY: undefined,
        TYPESAFE_API_KEY: undefined,
        JEV_API_KEY: undefined,
        LOCAL_DECISION_ENDPOINT: undefined
      },
      async () => {
        const adapter = createLocalDecisionAdapter({
          id: 'local-openai',
          protocol: 'openai',
          endpoint: 'https://local.test/decisions',
          fetchImpl: openaiMock.fetchImpl
        });
        assert(
          'local adapter: family nemotron and text-only',
          adapter.family === 'nemotron' && adapter.multimodal === false,
          `${adapter.family}/${String(adapter.multimodal)}`
        );
        const outcomes = await adapter.evaluate({
          contextText: 'Local context',
          questions: [noulQuestion, choiceQuestion]
        });
        assert(
          'local openai adapter: reads choices[0].message.content JSON string',
          outcomes.map((o) => o.id).join(',') === 'q-noul,q-choice' &&
            outcomes[1]?.choice === 'alpha' &&
            openaiMock.calls.length === 1 &&
            openaiMock.calls[0]?.url === 'https://local.test/decisions',
          JSON.stringify({ outcomes, calls: openaiMock.calls.length })
        );
        assert(
          'local adapter: sends no authorization or Gemini key header',
          openaiMock.calls[0]?.header('authorization') === '' &&
            openaiMock.calls[0]?.header('x-goog-api-key') === ''
        );
      }
    );

    const ollamaOutcomes = [
      { id: 'q-choice', choice: 'beta', probability: 0.86, confidence: 0.8 },
      { id: 'q-noul', choice: 'no', probability: 0.15, confidence: 0.85 }
    ];
    const ollamaMock = mockFetch((call) => {
      assert(
        'local ollama adapter: posts context and questions with stream false',
        (call.body as { stream?: unknown }).stream === false &&
          (call.body as { context?: string }).context === 'Ollama context',
        JSON.stringify(call.body)
      );
      return jsonResponse({
        message: { role: 'assistant', content: JSON.stringify({ outcomes: ollamaOutcomes }) }
      });
    });
    const ollamaAdapter = createLocalDecisionAdapter({
      id: 'local-ollama',
      protocol: 'ollama',
      endpoint: 'https://local.test/ollama',
      fetchImpl: ollamaMock.fetchImpl
    });
    const ollamaResult = await ollamaAdapter.evaluate({
      contextText: 'Ollama context',
      questions: [noulQuestion, choiceQuestion]
    });
    assert(
      'local ollama adapter: parses message.content JSON string into ordered outcomes',
      ollamaResult.map((o) => o.id).join(',') === 'q-noul,q-choice' &&
        ollamaResult[0]?.choice === 'no' &&
        ollamaResult[1]?.choice === 'beta' &&
        ollamaMock.calls.length === 1,
      JSON.stringify({ ollamaResult, calls: ollamaMock.calls.length })
    );

    for (const protocol of ['openai', 'ollama'] as const) {
      const mock = mockFetch(() => jsonResponse({ outcomes: [] }));
      const adapter = createLocalDecisionAdapter({
        id: `local-media-${protocol}`,
        protocol,
        fetchImpl: mock.fetchImpl
      });
      await expectAdapterError(
        `local ${protocol} adapter: rejects contextMedia with unsupported-media`,
        () =>
          adapter.evaluate({
            contextText: 'text',
            contextMedia: { mimeType: 'image/png', bytes: new Uint8Array([9]) },
            questions: [noulQuestion]
          }),
        'unsupported-media',
        (err) => err.adapterId === `local-media-${protocol}`
      );
      assert(
        `local ${protocol} adapter: unsupported media makes no fetch call`,
        mock.calls.length === 0
      );
    }

    {
      const mock = mockFetch(() =>
        jsonResponse({ message: { role: 'assistant', content: 'not valid json' } })
      );
      const adapter = createLocalDecisionAdapter({
        id: 'local-bad-json',
        protocol: 'ollama',
        fetchImpl: mock.fetchImpl
      });
      await expectAdapterError(
        'local adapter: malformed message.content JSON throws malformed-response',
        () => adapter.evaluate({ contextText: 'text', questions: [noulQuestion] }),
        'malformed-response',
        (err) => err.adapterId === 'local-bad-json'
      );
    }
  }

  // Mock adapter: defaults, handler, batchHandler, validation and multimodal flag.
  {
    const defaults = createMockDecisionAdapter({
      id: 'mock-defaults',
      family: 'mock-family',
      defaultChoice: 'beta',
      defaultProbability: 0.8,
      defaultConfidence: 0.6
    });
    assert(
      'mock adapter: custom id, family and multimodal default false',
      defaults.id === 'mock-defaults' &&
        defaults.family === 'mock-family' &&
        defaults.multimodal === false,
      `${defaults.id}/${defaults.family}/${String(defaults.multimodal)}`
    );
    const defaultOutcomes = await defaults.evaluate({
      contextText: 'text',
      questions: [noulQuestion, choiceQuestion, scoreQuestion]
    });
    assert(
      'mock adapter: default choices valid for noul, choice and score',
      defaultOutcomes[0]?.choice === 'yes' &&
        defaultOutcomes[1]?.choice === 'beta' &&
        defaultOutcomes[2]?.choice === 'low' &&
        defaultOutcomes.every((o) => o.probability === 0.8 && o.confidence === 0.6),
      JSON.stringify(defaultOutcomes)
    );

    const seenHandlerQuestions: string[] = [];
    const seenHandlerIndexes: number[] = [];
    const handlerAdapter = createMockDecisionAdapter({
      id: 'mock-handler',
      handler: (question, input, index) => {
        seenHandlerQuestions.push(`${question.id}:${input.questions.length}`);
        seenHandlerIndexes.push(index);
        return {
          choice: question.kind === 'noul' ? 'yes' : question.kind === 'choice' ? 'alpha' : 'medium',
          probability: 0.7,
          confidence: 0.6
        };
      }
    });
    const handlerOutcomes = await handlerAdapter.evaluate({
      contextText: 'text',
      questions: [noulQuestion, choiceQuestion, scoreQuestion]
    });
    assert(
      'mock adapter: handler runs per question and outcome ids are filled in',
      handlerOutcomes.map((o) => o.id).join(',') === 'q-noul,q-choice,q-score' &&
        handlerOutcomes.map((o) => o.choice).join(',') === 'yes,alpha,medium' &&
        seenHandlerQuestions.join(',') === 'q-noul:3,q-choice:3,q-score:3' &&
        seenHandlerIndexes.join(',') === '0,1,2',
      JSON.stringify({ handlerOutcomes, seenHandlerQuestions, seenHandlerIndexes })
    );

    let batchCalls = 0;
    const batchAdapter = createMockDecisionAdapter({
      id: 'mock-batch',
      batchHandler: async (input) => {
        batchCalls += 1;
        return [...input.questions].reverse().map((question) => ({
          id: question.id,
          choice: question.kind === 'noul' ? 'no' : question.kind === 'choice' ? 'gamma' : 'high',
          probability: 0.66,
          confidence: 0.55
        }));
      }
    });
    const batchOutcomes = await batchAdapter.evaluate({
      contextText: 'text',
      questions: [noulQuestion, choiceQuestion, scoreQuestion]
    });
    assert(
      'mock adapter: batchHandler called once and outcomes returned in question order',
      batchCalls === 1 &&
        batchOutcomes.map((o) => o.id).join(',') === 'q-noul,q-choice,q-score' &&
        batchOutcomes.map((o) => o.choice).join(',') === 'no,gamma,high',
      JSON.stringify({ batchCalls, batchOutcomes })
    );

    const multimodalMock = createMockDecisionAdapter({
      id: 'mock-multimodal',
      multimodal: true,
      defaultChoice: 'alpha'
    });
    assert('mock adapter: multimodal option is honored', multimodalMock.multimodal === true);
    const multimodalOutcome = await multimodalMock.evaluate({
      contextMedia: { mimeType: 'image/png', bytes: new Uint8Array([1]) },
      questions: [choiceQuestion]
    });
    assert(
      'mock adapter: multimodal mock accepts contextMedia',
      multimodalOutcome[0]?.choice === 'alpha'
    );
    await expectAdapterError(
      'mock adapter: text-only mock rejects contextMedia with unsupported-media',
      () =>
        defaults.evaluate({
          contextMedia: { mimeType: 'image/png', bytes: new Uint8Array([1]) },
          questions: [choiceQuestion]
        }),
      'unsupported-media',
      (err) => err.adapterId === 'mock-defaults'
    );

    await expectAdapterError(
      'mock adapter: empty questions throws invalid-question',
      () => defaults.evaluate({ contextText: 'text', questions: [] }),
      'invalid-question',
      (err) => err.adapterId === 'mock-defaults'
    );
    await expectAdapterError(
      'mock adapter: duplicate question ids throws invalid-question',
      () =>
        defaults.evaluate({
          contextText: 'text',
          questions: [choiceQuestion, { ...choiceQuestion }]
        }),
      'invalid-question'
    );

    const badChoiceMock = createMockDecisionAdapter({
      id: 'mock-bad-choice',
      handler: () => ({ choice: 'not-a-choice', probability: 0.5, confidence: 0.5 })
    });
    await expectAdapterError(
      'mock adapter: invalid handler choice throws malformed-response',
      () => badChoiceMock.evaluate({ contextText: 'text', questions: [choiceQuestion] }),
      'malformed-response',
      (err) => err.adapterId === 'mock-bad-choice'
    );

    const badBatchMock = createMockDecisionAdapter({
      id: 'mock-bad-batch',
      batchHandler: () => [
        { id: 'q-choice', choice: 'alpha', probability: 0.5, confidence: 0.5 }
      ]
    });
    await expectAdapterError(
      'mock adapter: batchHandler missing outcome id throws malformed-response',
      () =>
        badBatchMock.evaluate({
          contextText: 'text',
          questions: [noulQuestion, choiceQuestion]
        }),
      'malformed-response',
      (err) => err.adapterId === 'mock-bad-batch'
    );
  }

  // validateDecisionQuestions and parseAndValidateOutcomes.
  {
    const validError = await caught(() =>
      validateDecisionQuestions('validator', [noulQuestion, choiceQuestion, scoreQuestion])
    );
    assert('validateDecisionQuestions: accepts valid noul, choice and score questions', validError === undefined, errorText(validError));

    await expectAdapterError(
      'validateDecisionQuestions: empty list throws invalid-question',
      () => validateDecisionQuestions('validator-empty', []),
      'invalid-question',
      (err) => err.adapterId === 'validator-empty'
    );
    await expectAdapterError(
      'validateDecisionQuestions: duplicate ids throws invalid-question',
      () =>
        validateDecisionQuestions('validator-dup', [
          { ...choiceQuestion },
          { ...choiceQuestion, prompt: 'Second prompt' }
        ]),
      'invalid-question',
      (err) => err.adapterId === 'validator-dup'
    );
    await expectAdapterError(
      'validateDecisionQuestions: choice without choices throws invalid-question',
      () =>
        validateDecisionQuestions('validator-choices', [
          { id: 'q', kind: 'choice', prompt: 'Pick one' }
        ]),
      'invalid-question'
    );
    await expectAdapterError(
      'validateDecisionQuestions: score rubric must be an array',
      () =>
        validateDecisionQuestions('validator-rubric', [
          { id: 'q', kind: 'score', prompt: 'Rate it', rubric: 'not-an-array' as never }
        ]),
      'invalid-question'
    );

    const parseQuestions: DecisionQuestion[] = [noulQuestion, choiceQuestion, scoreQuestion];
    const parsed = parseAndValidateOutcomes('parse-ok', parseQuestions, {
      outcomes: [
        { id: 'q-score', choice: 'high', probability: 0.7, confidence: 0.6 },
        { id: 'q-choice', choice: 'beta', probability: 0.8, confidence: 0.75 },
        { id: 'q-noul', choice: 'yes', probability: 0.9, confidence: 0.85 }
      ]
    });
    assert(
      'parseAndValidateOutcomes: validates, preserves distribution and returns question order',
      parsed.map((o) => o.id).join(',') === 'q-noul,q-choice,q-score' &&
        parsed[0]?.choice === 'yes' &&
        parsed[1]?.distribution === undefined,
      JSON.stringify(parsed)
    );
    const parsedArray = parseAndValidateOutcomes('parse-array', [choiceQuestion], [
      {
        id: 'q-choice',
        choice: 'alpha',
        probability: 0.5,
        confidence: 0.5,
        distribution: { alpha: 0.5, beta: 0.5 }
      }
    ]);
    assert(
      'parseAndValidateOutcomes: accepts a bare array and keeps distribution',
      parsedArray[0]?.choice === 'alpha' && parsedArray[0]?.distribution?.['beta'] === 0.5,
      JSON.stringify(parsedArray)
    );
    const drifted = parseAndValidateOutcomes('parse-drift', [noulQuestion], {
      outcomes: [
        {
          id: 'q-noul',
          choice: 'yes',
          probability: 1 + 1e-9,
          confidence: -1e-9,
          distribution: { yes: 1 + 1e-9, no: -1e-9 }
        }
      ]
    });
    assert(
      'parseAndValidateOutcomes: tiny float drift clamps cleanly to [0, 1]',
      drifted[0]?.probability === 1 &&
        drifted[0]?.confidence === 0 &&
        drifted[0]?.distribution?.['yes'] === 1 &&
        drifted[0]?.distribution?.['no'] === 0,
      JSON.stringify(drifted)
    );

    const invalidOutcomeRows: Array<{ name: string; questions: DecisionQuestion[]; raw: unknown }> = [
      {
        name: 'missing outcome id',
        questions: [noulQuestion, choiceQuestion],
        raw: { outcomes: [{ id: 'q-choice', choice: 'alpha', probability: 0.5, confidence: 0.5 }] }
      },
      {
        name: 'duplicate outcome id',
        questions: [choiceQuestion],
        raw: {
          outcomes: [
            { id: 'q-choice', choice: 'alpha', probability: 0.5, confidence: 0.5 },
            { id: 'q-choice', choice: 'beta', probability: 0.5, confidence: 0.5 }
          ]
        }
      },
      {
        name: 'unknown outcome id',
        questions: [choiceQuestion],
        raw: {
          outcomes: [{ id: 'q-unknown', choice: 'alpha', probability: 0.5, confidence: 0.5 }]
        }
      },
      {
        name: 'non-object outcome',
        questions: [choiceQuestion],
        raw: { outcomes: ['not-an-object'] }
      },
      {
        name: 'NaN probability',
        questions: [choiceQuestion],
        raw: {
          outcomes: [{ id: 'q-choice', choice: 'alpha', probability: Number.NaN, confidence: 0.5 }]
        }
      },
      {
        name: 'non-numeric probability',
        questions: [choiceQuestion],
        raw: {
          outcomes: [{ id: 'q-choice', choice: 'alpha', probability: '0.5', confidence: 0.5 }]
        }
      },
      {
        name: 'probability above 1',
        questions: [choiceQuestion],
        raw: {
          outcomes: [{ id: 'q-choice', choice: 'alpha', probability: 1.5, confidence: 0.5 }]
        }
      },
      {
        name: 'negative probability',
        questions: [choiceQuestion],
        raw: {
          outcomes: [{ id: 'q-choice', choice: 'alpha', probability: -0.2, confidence: 0.5 }]
        }
      },
      {
        name: 'NaN confidence',
        questions: [choiceQuestion],
        raw: {
          outcomes: [{ id: 'q-choice', choice: 'alpha', probability: 0.5, confidence: Number.NaN }]
        }
      },
      {
        name: 'non-numeric confidence',
        questions: [choiceQuestion],
        raw: {
          outcomes: [{ id: 'q-choice', choice: 'alpha', probability: 0.5, confidence: null }]
        }
      },
      {
        name: 'confidence above 1',
        questions: [choiceQuestion],
        raw: {
          outcomes: [{ id: 'q-choice', choice: 'alpha', probability: 0.5, confidence: 1.5 }]
        }
      },
      {
        name: 'negative confidence',
        questions: [choiceQuestion],
        raw: {
          outcomes: [{ id: 'q-choice', choice: 'alpha', probability: 0.5, confidence: -0.2 }]
        }
      },
      {
        name: 'choice not in question choices',
        questions: [choiceQuestion],
        raw: {
          outcomes: [{ id: 'q-choice', choice: 'omega', probability: 0.5, confidence: 0.5 }]
        }
      },
      {
        name: 'invalid noul choice',
        questions: [noulQuestion],
        raw: {
          outcomes: [{ id: 'q-noul', choice: 'maybe', probability: 0.5, confidence: 0.5 }]
        }
      },
      {
        name: 'missing outcomes container',
        questions: [noulQuestion],
        raw: { data: [] }
      }
    ];
    for (const row of invalidOutcomeRows) {
      await expectAdapterError(
        `parseAndValidateOutcomes: rejects ${row.name} with malformed-response`,
        () => parseAndValidateOutcomes('parse-invalid', row.questions, row.raw),
        'malformed-response',
        (err) => err.adapterId === 'parse-invalid'
      );
    }
  }
}

// ---------------------------------------------------------------------------
// 2. Verdict aggregation, rubric, resume keys and routing
// ---------------------------------------------------------------------------

{
  const slot = (verdict: AlignmentVerdict): Pick<SlotAlignmentResult, 'verdict'> => ({ verdict });
  assert(
    'aggregateAlignmentVerdict: any contradicted beats everything',
    aggregateAlignmentVerdict([slot('supported'), slot('contradicted'), slot('unreadable')]) ===
      'contradicted' &&
      aggregateAlignmentVerdict([slot('contradicted'), slot('not-stated')]) === 'contradicted'
  );
  assert(
    'aggregateAlignmentVerdict: empty and all-unreadable yield unreadable',
    aggregateAlignmentVerdict([]) === 'unreadable' &&
      aggregateAlignmentVerdict([slot('unreadable'), slot('unreadable')]) === 'unreadable'
  );
  assert(
    'aggregateAlignmentVerdict: all supported yields supported',
    aggregateAlignmentVerdict([slot('supported'), slot('supported')]) === 'supported'
  );
  assert(
    'aggregateAlignmentVerdict: mixed supported and not-stated yields partly',
    aggregateAlignmentVerdict([slot('supported'), slot('not-stated')]) === 'partly' &&
      aggregateAlignmentVerdict([slot('supported'), slot('unreadable')]) === 'partly'
  );
  assert(
    'aggregateAlignmentVerdict: partly plus unreadable yields partly',
    aggregateAlignmentVerdict([slot('partly'), slot('unreadable')]) === 'partly' &&
      aggregateAlignmentVerdict([slot('partly'), slot('not-stated')]) === 'partly'
  );
  assert(
    'aggregateAlignmentVerdict: not-stated plus unreadable yields not-stated',
    aggregateAlignmentVerdict([slot('not-stated'), slot('unreadable')]) === 'not-stated'
  );

  assert(
    'constants: MISSING_CAPTURE_HASH and verdict choices are frozen values',
    MISSING_CAPTURE_HASH === '0'.repeat(64) &&
      ALIGNMENT_VERDICT_CHOICES.length === 4 &&
      ALIGNMENT_VERDICT_CHOICES.join(',') === 'supported,partly,contradicted,not-stated'
  );

  const rubricDefault = alignmentRubricHash();
  assert(
    'alignmentRubricHash: deterministic SHA-256 hex, sensitive to version and noul checks',
    /^[0-9a-f]{64}$/.test(rubricDefault) &&
      alignmentRubricHash() === rubricDefault &&
      alignmentRubricHash({ version: '2' }) !== rubricDefault &&
      alignmentRubricHash({ includeNoulChecks: true }) !== rubricDefault
  );

  const keyFields = {
    recordKind: 'position',
    recordId: 'pos-1',
    sourceId: 'src-1',
    captureHash: 'a'.repeat(64),
    modelId: 'model-a',
    rubricHash: rubricDefault
  };
  assert(
    'alignmentResumeKey: stable for identical identity and differs per model, capture or rubric',
    alignmentResumeKey(keyFields) === alignmentResumeKey({ ...keyFields }) &&
      alignmentResumeKey(keyFields) !== alignmentResumeKey({ ...keyFields, modelId: 'model-b' }) &&
      alignmentResumeKey(keyFields) !==
        alignmentResumeKey({ ...keyFields, captureHash: 'b'.repeat(64) }) &&
      alignmentResumeKey(keyFields) !==
        alignmentResumeKey({ ...keyFields, rubricHash: 'c'.repeat(64) })
  );

  const decisionSlots = (
    verdict: AlignmentVerdict,
    probability?: number
  ): SlotAlignmentResult[] => [
    {
      slot: 'holder',
      verdict,
      ...(probability !== undefined ? { probability, confidence: 0.9 } : {})
    }
  ];
  const policy: AlignmentPolicy = {
    autoAccept: 0.9,
    autoReject: 0.9,
    routeDisagreementsToDesk: true
  };
  assert(
    'routeAlignmentRecord: disagreement always routes to desk even with high probability',
    routeAlignmentRecord({
      verdict: 'supported',
      slots: decisionSlots('supported', 0.99),
      disagreement: true,
      policy: { ...policy, autoAccept: 0.1, routeDisagreementsToDesk: false }
    }) === 'desk'
  );
  assert(
    'routeAlignmentRecord: single adapter without policy routes to desk',
    routeAlignmentRecord({
      verdict: 'supported',
      slots: decisionSlots('supported', 0.99),
      disagreement: false
    }) === 'desk'
  );
  assert(
    'routeAlignmentRecord: supported above autoAccept routes auto-accept',
    routeAlignmentRecord({
      verdict: 'supported',
      slots: decisionSlots('supported', 0.95),
      disagreement: false,
      policy
    }) === 'auto-accept'
  );
  assert(
    'routeAlignmentRecord: supported below autoAccept routes to desk',
    routeAlignmentRecord({
      verdict: 'supported',
      slots: decisionSlots('supported', 0.8),
      disagreement: false,
      policy
    }) === 'desk' &&
      routeAlignmentRecord({
        verdict: 'supported',
        slots: [
          { slot: 'a', verdict: 'supported', probability: 0.99, confidence: 0.9 },
          { slot: 'b', verdict: 'supported', probability: 0.8, confidence: 0.9 }
        ],
        disagreement: false,
        policy
      }) === 'desk'
  );
  assert(
    'routeAlignmentRecord: contradicted above autoReject routes reject, below routes to desk',
    routeAlignmentRecord({
      verdict: 'contradicted',
      slots: decisionSlots('contradicted', 0.95),
      disagreement: false,
      policy
    }) === 'reject' &&
      routeAlignmentRecord({
        verdict: 'contradicted',
        slots: decisionSlots('contradicted', 0.8),
        disagreement: false,
        policy
      }) === 'desk' &&
      routeAlignmentRecord({
        verdict: 'contradicted',
        slots: decisionSlots('contradicted', 0.95),
        disagreement: false,
        policy: { autoAccept: 0.9, autoReject: 0.99, routeDisagreementsToDesk: true }
      }) === 'desk'
  );
  assert(
    'routeAlignmentRecord: partly, not-stated and unreadable always route to desk',
    routeAlignmentRecord({
      verdict: 'partly',
      slots: decisionSlots('partly', 0.99),
      disagreement: false,
      policy
    }) === 'desk' &&
      routeAlignmentRecord({
        verdict: 'not-stated',
        slots: decisionSlots('not-stated', 0.99),
        disagreement: false,
        policy
      }) === 'desk' &&
      routeAlignmentRecord({
        verdict: 'unreadable',
        slots: decisionSlots('unreadable', 0.99),
        disagreement: false,
        policy
      }) === 'desk'
  );
  assert(
    'routeAlignmentRecord: supported without slot probabilities routes to desk',
    routeAlignmentRecord({
      verdict: 'supported',
      slots: decisionSlots('supported'),
      disagreement: false,
      policy
    }) === 'desk'
  );
}

// ---------------------------------------------------------------------------
// 3. Deterministic slot decomposition and blinding
// ---------------------------------------------------------------------------

{
  const record: Record<string, unknown> = {
    id: 'ZZIDZZ',
    kind: 'ZZKINDZZ',
    holder: 'elena-varn',
    role: 'role-infra-minister',
    institution: 'ministry-infrastructure',
    start: '2022-03-15',
    end: '2024-03-10',
    confidence: 'ZZCONFIDENCEZZ',
    basis: 'ZZBASISZZ',
    verification: 'ZZVERIFICATIONZZ',
    basis_override_reason: 'ZZOVERRIDEZZ',
    reasoning: 'ZZREASONINGZZ',
    falsifiable_by: 'ZZFALSIFYZZ',
    source_relation: 'ZZRELATIONZZ',
    independence: 'ZZINDEPENDENCEZZ',
    review: { actor: 'ZZREVIEWACTORZZ', method: 'ZZREVIEWMETHODZZ' },
    disputes: [{ note: 'ZZDISPUTEZZ' }],
    sources: ['ZZSOURCESZZ'],
    evidence: [{ passage: 'ZZEVIDENCEZZ' }],
    notes: ['ZZNOTESZZ'],
    note: 'ZZNOTEZZ',
    tier: 'ZZTIERZZ',
    interval: { start: 'ZZINTERVALZZ' },
    authored_by: 'ZZAUTHOREDBYZZ',
    translated_by: 'ZZTRANSLATEDBYZZ',
    reviewed_by: 'ZZREVIEWEDBYZZ'
  };
  const slots = defaultSlotDecomposer('position', record);
  const slotsAgain = defaultSlotDecomposer('position', record);
  const slotNames = slots.map((s) => s.slot);
  assert(
    'defaultSlotDecomposer: emits deterministic holder, role, institution, start and end slots',
    slotNames.includes('holder') &&
      slotNames.includes('role') &&
      slotNames.includes('institution') &&
      slotNames.includes('start') &&
      slotNames.includes('end') &&
      JSON.stringify(slots) === JSON.stringify(slotsAgain),
    JSON.stringify(slotNames)
  );
  assert(
    'defaultSlotDecomposer: slots carry sentence and value fields',
    slots.every(
      (s) =>
        typeof s.slot === 'string' &&
        s.slot.length > 0 &&
        typeof s.sentence === 'string' &&
        s.sentence.length > 0 &&
        typeof s.value === 'string' &&
        s.value.length > 0
    ),
    JSON.stringify(slots)
  );
  const serialized = JSON.stringify(slots);
  assert(
    'defaultSlotDecomposer: excludes grading metadata and *_by fields from slots',
    !serialized.includes('ZZ') &&
      !slotNames.some((name) =>
        [
          'id',
          'kind',
          'confidence',
          'basis',
          'verification',
          'basis_override_reason',
          'reasoning',
          'falsifiable_by',
          'source_relation',
          'independence',
          'review',
          'disputes',
          'sources',
          'evidence',
          'notes',
          'note',
          'tier',
          'interval',
          'authored_by',
          'translated_by',
          'reviewed_by'
        ].includes(name)
      ),
    serialized
  );

  const roleSlots = defaultSlotDecomposer('role', {
    id: 'role-1',
    title_en: 'Infrastructure Minister',
    title_fr: 'Ministre des infrastructures',
    institution: 'ministry-infrastructure',
    authority: 80,
    sources: [TEST_SOURCE_ID]
  });
  assert(
    'defaultSlotDecomposer: role records emit an institution slot',
    roleSlots.some((s) => s.slot === 'institution' && s.value === 'ministry-infrastructure') &&
      roleSlots.every((s) => s.sentence.length > 0),
    JSON.stringify(roleSlots)
  );

  const questionSlots = [
    { slot: 'holder', sentence: 'The holder is elena-varn.', value: 'elena-varn' },
    { slot: 'role', sentence: 'The role is role-infra-minister.', value: 'role-infra-minister' }
  ];
  const baseQuestions = buildAlignmentQuestions(questionSlots);
  assert(
    'buildAlignmentQuestions: emits one slot:<slot> choice question per slot',
    baseQuestions.length === 2 &&
      baseQuestions.map((q) => q.id).join(',') === 'slot:holder,slot:role' &&
      baseQuestions.every(
        (q) =>
          q.kind === 'choice' &&
          q.choices?.join(',') === ALIGNMENT_VERDICT_CHOICES.join(',')
      ),
    JSON.stringify(baseQuestions)
  );
  const noulQuestions = buildAlignmentQuestions(questionSlots, { includeNoulChecks: true });
  assert(
    'buildAlignmentQuestions: includeNoulChecks adds noul:<slot> alongside slot:<slot>',
    noulQuestions.length === 4 &&
      noulQuestions.map((q) => q.id).join(',') ===
        'slot:holder,noul:holder,slot:role,noul:role' &&
      noulQuestions[1]?.kind === 'noul' &&
      noulQuestions[3]?.kind === 'noul',
    JSON.stringify(noulQuestions)
  );
}

// ---------------------------------------------------------------------------
// 4. Stage 1 capture verification and real span offsets
// ---------------------------------------------------------------------------

{
  const work = mkdtempSync(join(tmpdir(), 'deepepisteme-align-stage1-'));
  try {
    const depDir = scaffoldDeployment(join(work, 'deployment'), 'Alignment Stage 1');
    const capturesDir = join(work, 'captures');
    const base = baseAlignInput(work, depDir, capturesDir);

    // Missing capture -> unreadable, no adapter calls.
    {
      mkdirSync(capturesDir, { recursive: true });
      const inputs: DecisionEvaluateInput[] = [];
      const adapter = observingAdapter(supportedMock({ id: 'missing-mock', family: 'gemini' }), inputs);
      const summary = await runAlignment({
        ...base,
        run: 'missing-capture',
        outPath: join(work, 'out', 'missing.jsonl'),
        records: alignRecords(positionRecord()),
        adapters: [adapter]
      });
      const record = summary.records[0];
      assert(
        'stage 1 missing capture: record is unreadable with missing-capture flag and MISSING_CAPTURE_HASH',
        summary.unreadableSlots > 0 &&
          record?.verdict === 'unreadable' &&
          record.captureHash === MISSING_CAPTURE_HASH &&
          record.slots.length > 0 &&
          record.slots.every((s) => s.verdict === 'unreadable' && s.flag === 'missing-capture'),
        JSON.stringify(record)
      );
      assert(
        'stage 1 missing capture: adapter is not called and summary counts unreadable verdict',
        inputs.length === 0 &&
          summary.byVerdict.unreadable === 1 &&
          record?.policyRoute === 'desk',
        JSON.stringify({ inputs: inputs.length, byVerdict: summary.byVerdict })
      );
    }

    // Low quality floor capture -> unreadable, no adapter calls.
    {
      const lowStore = join(work, 'captures-low');
      mkdirSync(lowStore, { recursive: true });
      const low = writeCaptureFixture(lowStore, {
        text: SIMPLE_QUOTE,
        qualityFloorPassed: false,
        qualityFlag: 'low-quality-text',
        unreadableRatio: 0.25
      });
      const inputs: DecisionEvaluateInput[] = [];
      const adapter = observingAdapter(supportedMock({ id: 'low-mock', family: 'gemini' }), inputs);
      const summary = await runAlignment({
        ...base,
        run: 'low-quality',
        capturesDir: lowStore,
        outPath: join(work, 'out', 'low.jsonl'),
        records: alignRecords(positionRecord()),
        captureMap: { [TEST_SOURCE_ID]: low.sha256 },
        adapters: [adapter]
      });
      const record = summary.records[0];
      assert(
        'stage 1 low quality: record is unreadable with low-quality-text flag and real capture hash',
        summary.unreadableSlots > 0 &&
          record?.verdict === 'unreadable' &&
          record.captureHash === low.sha256 &&
          record.slots.length > 0 &&
          record.slots.every((s) => s.verdict === 'unreadable' && s.flag === 'low-quality-text'),
        JSON.stringify(record)
      );
      assert(
        'stage 1 low quality: adapter is not called',
        inputs.length === 0 && summary.byVerdict.unreadable === 1,
        JSON.stringify({ inputs: inputs.length, byVerdict: summary.byVerdict })
      );
    }

    // Custom locateWindow returning a hallucinated quote -> rejected, no adapter calls.
    {
      const goodStore = join(work, 'captures-hallucinated');
      mkdirSync(goodStore, { recursive: true });
      const capture = writeCaptureFixture(goodStore, { text: SIMPLE_QUOTE });
      const inputs: DecisionEvaluateInput[] = [];
      const adapter = observingAdapter(
        supportedMock({ id: 'hallucinated-mock', family: 'gemini' }),
        inputs
      );
      const summary = await runAlignment({
        ...base,
        run: 'hallucinated-quote',
        capturesDir: goodStore,
        outPath: join(work, 'out', 'hallucinated.jsonl'),
        records: alignRecords(positionRecord()),
        captureMap: { [TEST_SOURCE_ID]: capture.sha256 },
        adapters: [adapter],
        locateWindow: () => ({
          quote: 'This quoted sentence was never in the captured document.',
          contextText: 'This quoted sentence was never in the captured document.'
        })
      });
      const record = summary.records[0];
      assert(
        'stage 1 hallucinated quote: rejected as not-stated with span-not-found, never supported',
        summary.spanNotFoundSlots > 0 &&
          summary.locatedSlots === 0 &&
          record?.verdict === 'not-stated' &&
          record.slots.length > 0 &&
          record.slots.every((s) => s.verdict === 'not-stated' && s.flag === 'span-not-found') &&
          !readFileSync(join(work, 'out', 'hallucinated.jsonl'), 'utf8').includes(
            '"verdict":"supported"'
          ),
        JSON.stringify(record)
      );
      assert(
        'stage 1 hallucinated quote: adapter is not called and span-not-found is counted',
        inputs.length === 0 && summary.byVerdict['not-stated'] === 1,
        JSON.stringify({ inputs: inputs.length, byVerdict: summary.byVerdict })
      );
    }

    // evidence[].passage with explicit page locator p. 2 verified byte-for-byte.
    {
      const pageStore = join(work, 'captures-pages');
      mkdirSync(pageStore, { recursive: true });
      const pageOne = 'First page sentence about procedure.\nSecond line of page one.';
      const pageTwoQuote = 'The exact second page passage appears here.';
      const pageTwo = `Opening line of page two.\n${pageTwoQuote}\nClosing line of page two.`;
      const capture = writeCaptureFixture(pageStore, {
        pages: [pageOne, pageTwo]
      });
      const inputs: DecisionEvaluateInput[] = [];
      const adapter = observingAdapter(supportedMock({ id: 'page-mock', family: 'gemini' }), inputs);
      const record = positionRecord({
        evidence: evidenceFor(pageTwoQuote, 'p. 2')
      });
      const summary = await runAlignment({
        ...base,
        run: 'page-locator',
        capturesDir: pageStore,
        outPath: join(work, 'out', 'page.jsonl'),
        records: alignRecords(record),
        captureMap: { [TEST_SOURCE_ID]: capture.sha256 },
        adapters: [adapter]
      });
      const text = capture.text;
      const textBytes = Buffer.from(text, 'utf8');
      const quoteBytes = Buffer.from(pageTwoQuote, 'utf8');
      const expectedStart = textBytes.indexOf(quoteBytes);
      const expectedEnd = expectedStart + quoteBytes.length;
      const outRecord = summary.records[0];
      const spans = outRecord?.slots.map((s) => s.span).filter((span) => span !== undefined) ?? [];
      const matchedSpan = spans.find((span) => span?.quote === pageTwoQuote);
      assert(
        'stage 1 page locator: verified span carries exact bytes, page 2 and lines',
        summary.locatedSlots === 4,
        JSON.stringify(summary)
      );
      assert(
        'stage 1 page locator: evidence passage on p. 2 matches exact byte range and page 2',
        matchedSpan !== undefined &&
          matchedSpan.startByte === expectedStart &&
          matchedSpan.endByte === expectedEnd &&
          matchedSpan.page === 2 &&
          matchedSpan.pageEnd === 2 &&
          matchedSpan.startLine === 4 &&
          matchedSpan.endLine === 4 &&
          textBytes
            .subarray(matchedSpan.startByte, matchedSpan.endByte)
            .toString('utf8') === pageTwoQuote &&
          outRecord?.verdict === 'supported',
        JSON.stringify({ matchedSpan, expectedStart, expectedEnd, outRecord })
      );
      assert(
        'stage 1 page locator: adapter receives verified quote and context',
        inputs.length === 1 &&
          inputs[0]?.questions.some((q) => q.id === 'slot:holder') &&
          typeof inputs[0]?.contextText === 'string' &&
          inputs[0].contextText.includes(pageTwoQuote),
        JSON.stringify(inputs)
      );
    }

    // Multilingual folded matching via normalise preserves raw capture bytes.
    {
      const foldStore = join(work, 'captures-fold');
      mkdirSync(foldStore, { recursive: true });
      const rawLine = 'La République proclame la loi.';
      const capture = writeCaptureFixture(foldStore, { text: rawLine });
      const inputs: DecisionEvaluateInput[] = [];
      const adapter = observingAdapter(supportedMock({ id: 'fold-mock', family: 'gemini' }), inputs);
      const summary = await runAlignment({
        ...base,
        run: 'multilingual-fold',
        capturesDir: foldStore,
        outPath: join(work, 'out', 'fold.jsonl'),
        records: alignRecords(
          {
            id: 'pos-fold-1',
            holder: 'Republique',
            sources: [TEST_SOURCE_ID]
          }
        ),
        captureMap: { [TEST_SOURCE_ID]: capture.sha256 },
        adapters: [adapter]
      });
      const outRecord = summary.records[0];
      const span = outRecord?.slots[0]?.span;
      assert(
        'stage 1 multilingual: normalise folds slot value to accented capture text',
        summary.locatedSlots === 1 &&
          outRecord?.verdict === 'supported' &&
          span !== undefined &&
          span.quote === rawLine &&
          span.startByte === 0 &&
          span.endByte === Buffer.byteLength(rawLine, 'utf8') &&
          Buffer.from(rawLine, 'utf8')
            .subarray(span.startByte, span.endByte)
            .toString('utf8') === rawLine,
        JSON.stringify({ outRecord, span })
      );
      const verified = verifySpanInCapture(foldStore, capture.sha256, rawLine, { page: 1 });
      assert(
        'stage 1 multilingual: raw span quote verifies byte-for-byte in capture store',
        verified.status === 'matched' && verified.matchedText === rawLine,
        JSON.stringify(verified)
      );
    }

    // Blind prompt contains no grading metadata strings from the record.
    {
      const blindStore = join(work, 'captures-blind');
      mkdirSync(blindStore, { recursive: true });
      const capture = writeCaptureFixture(blindStore, { text: SIMPLE_QUOTE });
      const inputs: DecisionEvaluateInput[] = [];
      const adapter = observingAdapter(supportedMock({ id: 'blind-mock', family: 'gemini' }), inputs);
      const blindRecord = positionRecord({
        evidence: evidenceFor(SIMPLE_QUOTE),
        confidence: 'ZZCONFIDENCEZZ',
        basis: 'ZZBASISZZ',
        verification: 'ZZVERIFICATIONZZ',
        basis_override_reason: 'ZZOVERRIDEZZ',
        reasoning: 'ZZREASONINGZZ',
        falsifiable_by: 'ZZFALSIFYZZ',
        source_relation: 'ZZRELATIONZZ',
        independence: 'ZZINDEPENDENCEZZ',
        review: { actor: 'ZZREVIEWACTORZZ', method: 'ZZREVIEWMETHODZZ' },
        disputes: [{ note: 'ZZDISPUTEZZ' }],
        notes: ['ZZNOTESZZ'],
        note: 'ZZNOTEZZ',
        tier: 1,
        interval: { start: 'ZZINTERVALZZ', end: 'ZZINTERVAL2ZZ' },
        authored_by: 'ZZAUTHOREDBYZZ',
        translated_by: 'ZZTRANSLATEDBYZZ'
      });
      await runAlignment({
        ...base,
        run: 'blind-prompt',
        capturesDir: blindStore,
        outPath: join(work, 'out', 'blind.jsonl'),
        records: alignRecords(blindRecord),
        captureMap: { [TEST_SOURCE_ID]: capture.sha256 },
        adapters: [adapter]
      });
      const captured = inputs[0];
      const prompts = (captured?.questions ?? []).map((q) => q.prompt).join('\n');
      const context = captured?.contextText ?? '';
      const promptAndContext = `${context}\n${prompts}`;
      assert(
        'stage 1 blinding: adapter prompt contains no grading metadata sentinels',
        inputs.length === 1 &&
          !promptAndContext.includes('ZZ') &&
          !/confidence/i.test(prompts) &&
          !/\bbasis\b/i.test(prompts) &&
          !/\bverification\b/i.test(prompts),
        JSON.stringify({ prompts, context })
      );
      assert(
        'stage 1 blinding: questions carry only slot prompts and verdict choices',
        (captured?.questions ?? []).every(
          (q) =>
            q.id.startsWith('slot:') &&
            q.kind === 'choice' &&
            q.choices?.join(',') === ALIGNMENT_VERDICT_CHOICES.join(',') &&
            !Object.prototype.hasOwnProperty.call(q, 'confidence') &&
            !Object.prototype.hasOwnProperty.call(q, 'basis') &&
            !Object.prototype.hasOwnProperty.call(q, 'verification')
        ),
        JSON.stringify(captured?.questions)
      );
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// 5. Stage 2 cross-family disagreement, policy routing, noul checks and media
// ---------------------------------------------------------------------------

{
  const work = mkdtempSync(join(tmpdir(), 'deepepisteme-align-stage2-'));
  try {
    const depDir = scaffoldDeployment(join(work, 'deployment'), 'Alignment Stage 2');
    const capturesDir = join(work, 'captures');
    mkdirSync(capturesDir, { recursive: true });
    const capture = writeCaptureFixture(capturesDir, { text: SIMPLE_QUOTE });
    const base = baseAlignInput(work, depDir, capturesDir);
    const captureMap = { [TEST_SOURCE_ID]: capture.sha256 };
    const recordWithEvidence = (overrides: Record<string, unknown> = {}): Record<string, unknown> =>
      positionRecord({ evidence: evidenceFor(SIMPLE_QUOTE), ...overrides });

    // Two different families agree -> disagreement false, auto-accept.
    {
      const summary = await runAlignment({
        ...base,
        run: 'agree',
        outPath: join(work, 'out', 'agree.jsonl'),
        records: alignRecords(recordWithEvidence()),
        captureMap,
        policy: { autoAccept: 0.9, autoReject: 0.9, routeDisagreementsToDesk: true },
        adapters: [
          supportedMock({ id: 'mock-gemini', family: 'gemini' }),
          supportedMock({ id: 'mock-jev', family: 'jev' })
        ]
      });
      assert(
        'stage 2 agreement: two families agreeing writes two records without disagreement and auto-accepts',
        summary.consideredPairs === 1 &&
          summary.written === 2 &&
          summary.disagreements === 0 &&
          summary.records.length === 2 &&
          summary.records.every(
            (r) =>
              r.verdict === 'supported' &&
              r.disagreement !== true &&
              r.policyRoute === 'auto-accept' &&
              r.modelFamily !== undefined
          ) &&
          summary.byVerdict.supported === 2 &&
          summary.byRoute['auto-accept'] === 2,
        JSON.stringify(summary)
      );
    }

    // Two different families disagree -> both records marked, desk even with routeDisagreementsToDesk false.
    {
      const summary = await runAlignment({
        ...base,
        run: 'disagree',
        outPath: join(work, 'out', 'disagree.jsonl'),
        records: alignRecords(recordWithEvidence()),
        captureMap,
        policy: { autoAccept: 0.5, autoReject: 0.5, routeDisagreementsToDesk: false },
        adapters: [
          supportedMock({
            id: 'disagree-supported',
            family: 'gemini',
            defaultProbability: 0.99
          }),
          createMockDecisionAdapter({
            id: 'disagree-contradicted',
            family: 'jev',
            defaultChoice: 'contradicted',
            defaultProbability: 0.99,
            defaultConfidence: 0.9
          })
        ]
      });
      assert(
        'stage 2 disagreement: two families disagreeing marks both records and routes both to desk',
        summary.consideredPairs === 1 &&
          summary.written === 2 &&
          summary.disagreements === 1 &&
          summary.records.length === 2 &&
          summary.records.every(
            (r) => r.disagreement === true && r.policyRoute === 'desk'
          ) &&
          summary.records.map((r) => r.verdict).sort().join(',') === 'contradicted,supported' &&
          summary.byRoute.desk === 2,
        JSON.stringify(summary)
      );
      const lines = readJsonl(join(work, 'out', 'disagree.jsonl'));
      assert(
        'stage 2 disagreement: both JSONL rows carry disagreement true and desk route',
        lines.length === 2 &&
          lines.every((r) => r.disagreement === true && r.policyRoute === 'desk'),
        JSON.stringify(lines)
      );
    }

    // Two adapters from the same family disagreeing do NOT set cross-family disagreement.
    {
      const summary = await runAlignment({
        ...base,
        run: 'same-family',
        outPath: join(work, 'out', 'same-family.jsonl'),
        records: alignRecords(recordWithEvidence()),
        captureMap,
        policy: { autoAccept: 0.5, autoReject: 0.5, routeDisagreementsToDesk: true },
        adapters: [
          supportedMock({ id: 'same-a', family: 'gemini', defaultProbability: 0.99 }),
          createMockDecisionAdapter({
            id: 'same-b',
            family: 'gemini',
            defaultChoice: 'contradicted',
            defaultProbability: 0.99,
            defaultConfidence: 0.9
          })
        ]
      });
      assert(
        'stage 2 same-family disagreement: not cross-family, each record routes on its own verdict',
        summary.disagreements === 0 &&
          summary.records.length === 2 &&
          summary.records.every((r) => r.disagreement !== true) &&
          summary.records.find((r) => r.modelId === 'same-a')?.policyRoute === 'auto-accept' &&
          summary.records.find((r) => r.modelId === 'same-b')?.policyRoute === 'reject',
        JSON.stringify(summary)
      );
    }

    // Two adapters in family A where only the first disagrees with family B still trigger cross-family disagreement.
    {
      const summary = await runAlignment({
        ...base,
        run: 'same-family-no-masking',
        outPath: join(work, 'out', 'same-family-no-masking.jsonl'),
        records: alignRecords(recordWithEvidence()),
        captureMap,
        policy: { autoAccept: 0.5, autoReject: 0.5, routeDisagreementsToDesk: true },
        adapters: [
          createMockDecisionAdapter({
            id: 'fam-a-first',
            family: 'gemini',
            defaultChoice: 'contradicted',
            defaultProbability: 0.99,
            defaultConfidence: 0.9
          }),
          supportedMock({ id: 'fam-a-second', family: 'gemini', defaultProbability: 0.99 }),
          supportedMock({ id: 'fam-b-first', family: 'jev', defaultProbability: 0.99 })
        ]
      });
      assert(
        'stage 2 same-family shadowing: earlier adapter disagreement with another family is preserved',
        summary.disagreements === 1 &&
          summary.records.length === 3 &&
          summary.records.every((r) => r.disagreement === true && r.policyRoute === 'desk'),
        JSON.stringify(summary)
      );
    }

    // Single adapter routing matrix with and without policy.
    {
      const noPolicy = await runAlignment({
        ...base,
        run: 'single-no-policy',
        outPath: join(work, 'out', 'single-no-policy.jsonl'),
        records: alignRecords(recordWithEvidence()),
        captureMap,
        adapters: [supportedMock({ id: 'single-no-policy', family: 'gemini' })]
      });
      assert(
        'stage 2 routing: single adapter without policy routes to desk',
        noPolicy.records[0]?.verdict === 'supported' &&
          noPolicy.records[0]?.policyRoute === 'desk' &&
          noPolicy.byRoute.desk === 1,
        JSON.stringify(noPolicy.records)
      );

      const policy: AlignmentPolicy = {
        autoAccept: 0.9,
        autoReject: 0.9,
        routeDisagreementsToDesk: true
      };
      const cases: Array<{
        label: string;
        choice: string;
        probability: number;
        expectedRoute: 'auto-accept' | 'desk' | 'reject';
      }> = [
        {
          label: 'supported below autoAccept',
          choice: 'supported',
          probability: 0.8,
          expectedRoute: 'desk'
        },
        {
          label: 'supported at autoAccept',
          choice: 'supported',
          probability: 0.95,
          expectedRoute: 'auto-accept'
        },
        {
          label: 'contradicted at autoReject',
          choice: 'contradicted',
          probability: 0.95,
          expectedRoute: 'reject'
        },
        {
          label: 'contradicted below autoReject',
          choice: 'contradicted',
          probability: 0.8,
          expectedRoute: 'desk'
        },
        { label: 'partly', choice: 'partly', probability: 0.99, expectedRoute: 'desk' },
        {
          label: 'not-stated',
          choice: 'not-stated',
          probability: 0.99,
          expectedRoute: 'desk'
        }
      ];
      for (const scenario of cases) {
        const summary = await runAlignment({
          ...base,
          run: `routing-${scenario.choice}-${String(scenario.probability).replace('.', '-')}`,
          outPath: join(
            work,
            'out',
            `routing-${scenario.choice}-${String(scenario.probability).replace('.', '-')}.jsonl`
          ),
          records: alignRecords(recordWithEvidence()),
          captureMap,
          policy,
          adapters: [
            createMockDecisionAdapter({
              id: `routing-${scenario.choice}`,
              family: 'gemini',
              defaultChoice: scenario.choice,
              defaultProbability: scenario.probability,
              defaultConfidence: 0.9
            })
          ]
        });
        assert(
          `stage 2 routing: ${scenario.label} routes ${scenario.expectedRoute}`,
          summary.records[0]?.verdict === scenario.choice &&
            summary.records[0]?.policyRoute === scenario.expectedRoute &&
            summary.byRoute[scenario.expectedRoute] === 1,
          JSON.stringify(summary.records)
        );
      }

      // Unreadable from missing capture with a policy still routes to desk.
      const missingStore = join(work, 'captures-missing-policy');
      mkdirSync(missingStore, { recursive: true });
      const unreadable = await runAlignment({
        ...base,
        run: 'routing-unreadable',
        capturesDir: missingStore,
        outPath: join(work, 'out', 'routing-unreadable.jsonl'),
        records: alignRecords(recordWithEvidence()),
        policy,
        adapters: [supportedMock({ id: 'routing-unreadable', family: 'gemini' })]
      });
      assert(
        'stage 2 routing: unreadable routes to desk',
        unreadable.records[0]?.verdict === 'unreadable' &&
          unreadable.records[0]?.policyRoute === 'desk' &&
          unreadable.byRoute.desk === 1 &&
          unreadable.records[0]?.captureHash === MISSING_CAPTURE_HASH,
        JSON.stringify(unreadable.records)
      );
    }

    // includeNoulChecks adds noul:<slot> alongside slot:<slot>.
    {
      const inputs: DecisionEvaluateInput[] = [];
      const adapter = observingAdapter(
        supportedMock({ id: 'noul-mock', family: 'gemini', defaultProbability: 0.96 }),
        inputs
      );
      const summary = await runAlignment({
        ...base,
        run: 'noul-checks',
        outPath: join(work, 'out', 'noul.jsonl'),
        records: alignRecords(recordWithEvidence()),
        captureMap,
        includeNoulChecks: true,
        adapters: [adapter]
      });
      const questions = inputs[0]?.questions ?? [];
      const slotIds = questions.filter((q) => q.id.startsWith('slot:')).map((q) => q.id);
      const noulIds = questions.filter((q) => q.id.startsWith('noul:')).map((q) => q.id);
      const record = summary.records[0];
      assert(
        'stage 2 noul checks: adds noul:<slot> questions alongside slot:<slot>',
        inputs.length === 1 &&
          slotIds.length === record?.slots.length &&
          noulIds.length === record?.slots.length &&
          slotIds.every((id) => noulIds.includes(`noul:${id.slice('slot:'.length)}`)) &&
          questions.filter((q) => q.id.startsWith('noul:')).every((q) => q.kind === 'noul'),
        JSON.stringify(questions)
      );
      assert(
        'stage 2 noul checks: slot verdicts still aggregate normally',
        record?.verdict === 'supported' &&
          summary.byVerdict.supported === 1 &&
          summary.written === 1,
        JSON.stringify(summary)
      );
    }

    // useMultimodal passes contextMedia only to multimodal adapters.
    {
      const mediaStore = join(work, 'captures-media');
      mkdirSync(mediaStore, { recursive: true });
      const rawPdf = '%PDF-1.4 alignment media stub bytes';
      const mediaCapture = writeCaptureFixture(mediaStore, {
        text: SIMPLE_QUOTE,
        rawText: rawPdf,
        rawExtension: 'pdf',
        contentType: 'application/pdf'
      });
      const multiInputs: DecisionEvaluateInput[] = [];
      const textInputs: DecisionEvaluateInput[] = [];
      const multi = observingAdapter(
        supportedMock({ id: 'multimodal-mock', family: 'gemini', multimodal: true }),
        multiInputs
      );
      const text = observingAdapter(
        supportedMock({ id: 'textonly-mock', family: 'jev', multimodal: false }),
        textInputs
      );
      await runAlignment({
        ...base,
        run: 'multimodal',
        capturesDir: mediaStore,
        outPath: join(work, 'out', 'multimodal.jsonl'),
        records: alignRecords(recordWithEvidence()),
        captureMap: { [TEST_SOURCE_ID]: mediaCapture.sha256 },
        useMultimodal: true,
        adapters: [multi, text]
      });
      assert(
        'stage 2 multimodal: contextMedia passed only to multimodal adapters',
        multiInputs.length === 1 &&
          textInputs.length === 1 &&
          multiInputs[0]?.contextMedia?.mimeType === 'application/pdf' &&
          multiInputs[0]?.contextMedia?.bytes.length === Buffer.byteLength(rawPdf, 'utf8') &&
          textInputs[0]?.contextMedia === undefined,
        JSON.stringify({
          multiMedia: multiInputs[0]?.contextMedia,
          textMedia: textInputs[0]?.contextMedia
        })
      );
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// 6. Resumability, append-only JSONL and corrupted lines
// ---------------------------------------------------------------------------

{
  const work = mkdtempSync(join(tmpdir(), 'deepepisteme-align-resume-'));
  try {
    const depDir = scaffoldDeployment(join(work, 'deployment'), 'Alignment Resume');
    const capturesDir = join(work, 'captures');
    mkdirSync(capturesDir, { recursive: true });
    const capture = writeCaptureFixture(capturesDir, { text: SIMPLE_QUOTE });
    const outPath = join(work, 'out', 'resume.jsonl');
    const base = baseAlignInput(work, depDir, capturesDir);
    const record = positionRecord({ evidence: evidenceFor(SIMPLE_QUOTE) });
    const captureMap = { [TEST_SOURCE_ID]: capture.sha256 };

    const inputsA: DecisionEvaluateInput[] = [];
    const adapterA = observingAdapter(
      supportedMock({ id: 'resume-a', family: 'gemini', defaultProbability: 0.95 }),
      inputsA
    );
    const first = await runAlignment({
      ...base,
      run: 'resume-run',
      outPath,
      records: alignRecords(record),
      captureMap,
      adapters: [adapterA]
    });
    const firstBytes = readFileSync(outPath);
    assert(
      'resume: first run writes one JSONL row and calls the adapter once',
      first.written === 1 &&
        first.skippedResumed === 0 &&
        inputsA.length === 1 &&
        readJsonl(outPath).length === 1,
      JSON.stringify(first)
    );

    const second = await runAlignment({
      ...base,
      run: 'resume-run',
      outPath,
      records: alignRecords(record),
      captureMap,
      adapters: [adapterA]
    });
    assert(
      'resume: second run skips written keys with zero adapter calls and zero writes',
      second.skippedResumed > 0 &&
        second.written === 0 &&
        second.records.length === 0 &&
        inputsA.length === 1 &&
        Buffer.compare(readFileSync(outPath), firstBytes) === 0,
      JSON.stringify({ second, calls: inputsA.length })
    );

    const inputsB: DecisionEvaluateInput[] = [];
    const adapterB = observingAdapter(
      createMockDecisionAdapter({
        id: 'resume-b',
        family: 'jev',
        defaultChoice: 'contradicted',
        defaultProbability: 0.99,
        defaultConfidence: 0.9
      }),
      inputsB
    );
    const third = await runAlignment({
      ...base,
      run: 'resume-run',
      outPath,
      records: alignRecords(record),
      captureMap,
      adapters: [adapterA, adapterB]
    });
    const afterThird = readFileSync(outPath);
    assert(
      'resume: adding a second adapter family evaluates only the new adapter',
      third.skippedResumed === 1 &&
        third.written === 1 &&
        inputsA.length === 1 &&
        inputsB.length === 1 &&
        readJsonl(outPath).length === 2 &&
        afterThird.subarray(0, firstBytes.length).equals(firstBytes),
      JSON.stringify({ third, callsA: inputsA.length, callsB: inputsB.length })
    );
    const newRows = readJsonl(outPath);
    const addedRow = newRows.find((r) => r.modelId === 'resume-b');
    assert(
      'resume: new adapter row marks cross-family disagreement with prior JSONL row',
      addedRow?.modelFamily === 'jev' &&
        addedRow.verdict === 'contradicted' &&
        addedRow.disagreement === true &&
        addedRow.policyRoute === 'desk' &&
        newRows.find((r) => r.modelId === 'resume-a')?.verdict === 'supported',
      JSON.stringify(newRows)
    );
    assert(
      'resume: JSONL append is prefix-preserving and disagreement counted',
      third.disagreements === 1 &&
        readJsonl(outPath).filter((r) => r.disagreement === true).length === 1,
      JSON.stringify(newRows)
    );

    const corruptedPath = join(work, 'out', 'corrupted.jsonl');
    mkdirSync(dirname(corruptedPath), { recursive: true });
    const validLine = readFileSync(outPath, 'utf8').split('\n')[0] ?? '{}';
    writeFileSync(corruptedPath, `${validLine}\n{this is not valid json}\n`, 'utf8');
    const corruptedBytes = readFileSync(corruptedPath);
    const corruptedError = await caught(() =>
      runAlignment({
        ...base,
        run: 'corrupt-run',
        outPath: corruptedPath,
        records: alignRecords(record),
        captureMap,
        adapters: [adapterA]
      })
    );
    assert(
      'resume: corrupted JSONL line throws error naming the line number',
      corruptedError instanceof Error &&
        /\bline\s+2\b/i.test(corruptedError.message) &&
        Buffer.compare(readFileSync(corruptedPath), corruptedBytes) === 0,
      errorText(corruptedError)
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// 7. Dry-run zero-network estimation
// ---------------------------------------------------------------------------

{
  const work = mkdtempSync(join(tmpdir(), 'deepepisteme-align-dry-'));
  try {
    const depDir = scaffoldDeployment(join(work, 'deployment'), 'Alignment Dry Run');
    const capturesDir = join(work, 'captures');
    mkdirSync(capturesDir, { recursive: true });
    const capture = writeCaptureFixture(capturesDir, { text: SIMPLE_QUOTE });
    const outPath = join(work, 'dry-out', 'never.jsonl');
    const base = baseAlignInput(work, depDir, capturesDir);
    const record = positionRecord({ evidence: evidenceFor(SIMPLE_QUOTE) });
    const inputs: DecisionEvaluateInput[] = [];
    const adapter = observingAdapter(supportedMock({ id: 'dry-mock', family: 'gemini' }), inputs);
    const summary = await runAlignment({
      ...base,
      run: 'dry-run',
      outPath,
      records: alignRecords(record),
      captureMap: { [TEST_SOURCE_ID]: capture.sha256 },
      adapters: [adapter],
      dryRun: true
    });
    assert(
      'dry-run: returns positive question, token and located-slot estimates',
      summary.dryRun === true &&
        summary.estimatedQuestions > 0 &&
        summary.estimatedInputTokens > 0 &&
        summary.locatedSlots > 0 &&
        summary.written === 0,
      JSON.stringify(summary)
    );
    assert(
      'dry-run: calls adapter zero times and creates no output file or directory',
      inputs.length === 0 && !existsSync(outPath) && !existsSync(dirname(outPath)),
      JSON.stringify({ calls: inputs.length, exists: existsSync(outPath) })
    );

    const noAdapterSummary = await runAlignment({
      ...base,
      run: 'dry-run-no-adapter',
      outPath: join(work, 'dry-out-2', 'never.jsonl'),
      records: alignRecords(record),
      captureMap: { [TEST_SOURCE_ID]: capture.sha256 },
      dryRun: true
    });
    assert(
      'dry-run: works without any adapter and still estimates cost',
      noAdapterSummary.dryRun === true &&
        noAdapterSummary.estimatedQuestions > 0 &&
        noAdapterSummary.estimatedInputTokens > 0 &&
        noAdapterSummary.locatedSlots > 0 &&
        noAdapterSummary.written === 0 &&
        !existsSync(join(work, 'dry-out-2', 'never.jsonl')),
      JSON.stringify(noAdapterSummary)
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// 8. Strict data/ boundary, run name validation and non-mutation
// ---------------------------------------------------------------------------

{
  const work = mkdtempSync(join(tmpdir(), 'deepepisteme-align-boundary-'));
  try {
    const depDir = scaffoldDeployment(join(work, 'deployment'), 'Alignment Boundary');
    const capturesDir = join(work, 'captures');
    mkdirSync(capturesDir, { recursive: true });
    const capture = writeCaptureFixture(capturesDir, { text: SIMPLE_QUOTE });
    const base = baseAlignInput(work, depDir, capturesDir);
    const dataBefore = snapshotTree(join(depDir, 'data'));

    await expectThrows(
      'boundary: assertOutsideDataDir rejects an output file inside data/',
      () => assertOutsideDataDir(depDir, join(depDir, 'data', 'alignment.jsonl')),
      (err) => /outside/i.test(errorText(err))
    );
    await expectThrows(
      'boundary: assertOutsideDataDir rejects the data directory itself',
      () => assertOutsideDataDir(depDir, join(depDir, 'data')),
      (err) => /outside/i.test(errorText(err))
    );
    await expectThrows(
      'boundary: assertOutsideDataDir rejects traversal into data/',
      () => assertOutsideDataDir(depDir, join(depDir, 'alignments', '..', 'data', 'x.jsonl')),
      (err) => /outside/i.test(errorText(err))
    );
    let outsideError: unknown;
    try {
      assertOutsideDataDir(depDir, join(depDir, 'alignments', 'ok.jsonl'));
      assertOutsideDataDir(depDir, join(work, 'elsewhere.jsonl'));
    } catch (err) {
      outsideError = err;
    }
    assert(
      'boundary: assertOutsideDataDir accepts paths outside data/',
      outsideError === undefined,
      errorText(outsideError)
    );

    assert(
      'boundary: validateRunName accepts a normal run name',
      validateRunName('aligned-run-1.2') === 'aligned-run-1.2'
    );
    for (const badName of ['../data/bad', 'a/b', '', '.hidden', 'bad name', '..']) {
      assert(
        `boundary: validateRunName rejects ${JSON.stringify(badName)}`,
        (await caught(() => validateRunName(badName))) !== undefined
      );
    }

    await expectThrows(
      'boundary: runAlignment rejects outPath inside data/',
      () =>
        runAlignment({
          ...base,
          run: 'boundary-out',
          outPath: join(depDir, 'data', 'alignment.jsonl'),
          records: alignRecords(positionRecord({ evidence: evidenceFor(SIMPLE_QUOTE) })),
          captureMap: { [TEST_SOURCE_ID]: capture.sha256 },
          adapters: [supportedMock({ id: 'boundary-mock', family: 'gemini' })]
        }),
      (err) => /outside/i.test(errorText(err))
    );
    await expectThrows(
      'boundary: runAlignment rejects traversal run names',
      () =>
        runAlignment({
          ...base,
          run: '../data/bad',
          records: alignRecords(positionRecord({ evidence: evidenceFor(SIMPLE_QUOTE) })),
          captureMap: { [TEST_SOURCE_ID]: capture.sha256 },
          adapters: [supportedMock({ id: 'boundary-mock', family: 'gemini' })]
        }),
      (err) => /invalid alignment run name/i.test(errorText(err))
    );
    assert(
      'boundary: rejected paths create no files inside data/',
      Object.keys(snapshotTree(join(depDir, 'data'))).length === Object.keys(dataBefore).length &&
        !existsSync(join(depDir, 'data', 'alignment.jsonl'))
    );

    const outPath = join(work, 'out', 'boundary-run.jsonl');
    const summary = await runAlignment({
      ...base,
      run: 'boundary-run',
      outPath,
      records: alignRecords(positionRecord({ evidence: evidenceFor(SIMPLE_QUOTE) })),
      captureMap: { [TEST_SOURCE_ID]: capture.sha256 },
      adapters: [supportedMock({ id: 'boundary-mock', family: 'gemini' })]
    });
    const dataAfter = snapshotTree(join(depDir, 'data'));
    const jsonl = readFileSync(outPath, 'utf8');
    const rows = readJsonl(outPath);
    const record = rows[0];
    const span = record?.slots[0]?.span;
    assert(
      'boundary: every file under data/ has identical SHA-256 before and after runAlignment',
      JSON.stringify(dataBefore) === JSON.stringify(dataAfter),
      JSON.stringify({ dataBefore, dataAfter })
    );
    assert(
      'boundary: output records carry traceable identity, hashes and timestamp',
      summary.written === 1 &&
        rows.length === 1 &&
        record?.record.kind === 'position' &&
        record.record.id === 'pos-varn-minister-2022' &&
        record.sourceId === TEST_SOURCE_ID &&
        record.captureHash === capture.sha256 &&
        record.datasetHash === DATASET_HASH &&
        record.modelId === 'boundary-mock' &&
        record.modelFamily === 'gemini' &&
        record.rubricHash === alignmentRubricHash() &&
        record.evaluatedAt === FIXED_ISO &&
        record.verdict === 'supported' &&
        span?.quote === SIMPLE_QUOTE,
      JSON.stringify(record)
    );
    assert(
      'boundary: output records never contain verification verified',
      rows.every((r) => !Object.prototype.hasOwnProperty.call(r, 'verification')) &&
        !jsonl.includes('"verification"') &&
        !jsonl.includes('"verified"'),
      jsonl
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// 9. loadCaptureIndex explicit map and URL index
// ---------------------------------------------------------------------------

{
  const work = mkdtempSync(join(tmpdir(), 'deepepisteme-align-index-'));
  try {
    const capturesDir = join(work, 'captures');
    mkdirSync(capturesDir, { recursive: true });
    const capture = writeCaptureFixture(capturesDir, {
      text: SIMPLE_QUOTE,
      requestedUrl: 'https://example.test/indexed-source'
    });
    const byUrl = loadCaptureIndex(capturesDir);
    assert(
      'loadCaptureIndex: indexes captures by requested URL',
      [...byUrl.byUrl.values()].includes(capture.sha256) && byUrl.bySourceId.size === 0,
      JSON.stringify({ byUrl: [...byUrl.byUrl.entries()], bySourceId: [...byUrl.bySourceId.entries()] })
    );
    const withMap = loadCaptureIndex(capturesDir, { [TEST_SOURCE_ID]: capture.sha256 });
    assert(
      'loadCaptureIndex: explicit map populates bySourceId alongside URL index',
      withMap.bySourceId.get(TEST_SOURCE_ID) === capture.sha256 &&
        [...withMap.byUrl.values()].includes(capture.sha256),
      JSON.stringify([...withMap.bySourceId.entries()])
    );
    const empty = loadCaptureIndex(join(work, 'missing-dir'));
    assert(
      'loadCaptureIndex: missing directory yields empty maps',
      empty.byUrl.size === 0 && empty.bySourceId.size === 0,
      JSON.stringify({ byUrl: empty.byUrl.size, bySourceId: empty.bySourceId.size })
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// 10. CLI `deepepisteme align` end-to-end
// ---------------------------------------------------------------------------

{
  const work = mkdtempSync(join(ROOT, '.tmp-decision-align-cli-'));
  try {
    const depDir = scaffoldDeployment(join(work, 'deployment'), 'Alignment CLI Test');
    const capturesDir = join(work, 'captures');
    mkdirSync(capturesDir, { recursive: true });
    const capture = writeCaptureFixture(capturesDir, {
      text: 'The starter record states one checkable claim. 2024-01-15 2025-01-15.',
      requestedUrl: 'https://example.invalid/starter/source'
    });
    const treeBeforeDryRun = snapshotTree(depDir);
    const dryRun = runCli([
      'align',
      depDir,
      '--run',
      'dry-cli',
      '--captures',
      capturesDir,
      '--dry-run'
    ]);
    const dryQuestions = /~(\d+) question\(s\)/.exec(dryRun.stdout);
    const dryTokens = /~(\d+) input token\(s\)/.exec(dryRun.stdout);
    const dryLocated = /(\d+) located slot\(s\)/.exec(dryRun.stdout);
    assert(
      'cli align dry-run: exits 0 and reports estimates',
      dryRun.status === 0 &&
        dryRun.stdout.includes('align dry-run') &&
        dryQuestions !== null &&
        Number(dryQuestions[1]) > 0 &&
        dryTokens !== null &&
        Number(dryTokens[1]) > 0 &&
        dryLocated !== null &&
        Number(dryLocated[1]) > 0,
      `${dryRun.status} ${dryRun.stdout}${dryRun.stderr}`
    );
    assert(
      'cli align dry-run: writes no file and leaves the deployment tree unchanged',
      !existsSync(join(depDir, 'alignments')) &&
        JSON.stringify(snapshotTree(depDir)) === JSON.stringify(treeBeforeDryRun),
      JSON.stringify(snapshotTree(depDir))
    );

    const dryWithAdapters = runCli([
      'align',
      depDir,
      '--run',
      'dry-cli-adapters',
      '--captures',
      capturesDir,
      '--adapter',
      'gemini,jev',
      '--dry-run'
    ]);
    const dryAdapterQuestions = /~(\d+) question\(s\)/.exec(dryWithAdapters.stdout);
    assert(
      'cli align dry-run: comma-separated adapters work without keys and scale estimates',
      dryWithAdapters.status === 0 &&
        dryQuestions !== null &&
        dryAdapterQuestions !== null &&
        Number(dryAdapterQuestions[1]) === Number(dryQuestions[1]) * 2 &&
        !existsSync(join(depDir, 'alignments')),
      `${dryWithAdapters.status} ${dryWithAdapters.stdout}${dryWithAdapters.stderr}`
    );

    const usageErrorCases: Array<{ name: string; args: string[]; detail?: string }> = [
      {
        name: 'cli align: missing --run exits 2',
        args: ['align', depDir, '--captures', capturesDir, '--dry-run']
      },
      {
        name: 'cli align: missing --captures exits 2',
        args: ['align', depDir, '--run', 'missing-captures', '--dry-run']
      },
      {
        name: 'cli align: non-dry-run without --adapter exits 2',
        args: [
          'align',
          depDir,
          '--run',
          'no-adapter',
          '--captures',
          capturesDir,
          '--out',
          join(work, 'no-adapter.jsonl')
        ]
      },
      {
        name: 'cli align: unknown adapter exits 2',
        args: [
          'align',
          depDir,
          '--run',
          'bad-adapter',
          '--captures',
          capturesDir,
          '--adapter',
          'bogus',
          '--out',
          join(work, 'bad-adapter.jsonl')
        ]
      },
      {
        name: 'cli align: --out inside data/ exits 2',
        args: [
          'align',
          depDir,
          '--run',
          'out-in-data',
          '--captures',
          capturesDir,
          '--adapter',
          'local',
          '--out',
          join(depDir, 'data', 'align.jsonl')
        ],
        detail: 'outside'
      },
      {
        name: 'cli align: --out traversal into data/ exits 2',
        args: [
          'align',
          depDir,
          '--run',
          'out-traversal',
          '--captures',
          capturesDir,
          '--adapter',
          'local',
          '--out',
          join(depDir, 'alignments', '..', 'data', 'align.jsonl')
        ],
        detail: 'outside'
      }
    ];
    for (const usage of usageErrorCases) {
      const result = runCli(usage.args);
      const text = `${result.stdout}${result.stderr}`;
      assert(
        usage.name,
        result.status === 2 &&
          (usage.detail !== undefined
            ? new RegExp(usage.detail, 'i').test(text)
            : text.includes('deepepisteme align')),
        `${result.status} ${text}`
      );
    }
    assert(
      'cli align: usage errors write no alignment files',
      !existsSync(join(depDir, 'data', 'align.jsonl')) &&
        !existsSync(join(work, 'no-adapter.jsonl')) &&
        !existsSync(join(work, 'bad-adapter.jsonl'))
    );

    const serverRequests: unknown[] = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        let parsed: Record<string, unknown> = {};
        try {
          parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        } catch {
          parsed = {};
        }
        serverRequests.push(parsed);
        const questions = Array.isArray(parsed['questions'])
          ? (parsed['questions'] as DecisionQuestion[])
          : [];
        const outcomes = questions.map((question) => {
          if (question.kind === 'noul') {
            return { id: question.id, choice: 'yes', probability: 0.95, confidence: 0.9 };
          }
          if (question.kind === 'choice') {
            const choices = question.choices ?? [];
            const choice = choices.includes('supported') ? 'supported' : (choices[0] ?? 'supported');
            return { id: question.id, choice, probability: 0.95, confidence: 0.9 };
          }
          return {
            id: question.id,
            choice: question.rubric?.[0] ?? '0',
            probability: 0.9,
            confidence: 0.8
          };
        });
        const content = JSON.stringify({ outcomes });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'local-stub',
            object: 'chat.completion',
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content },
                finish_reason: 'stop'
              }
            ]
          })
        );
      });
    });
    try {
      await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      const endpoint = `http://127.0.0.1:${port}`;
      const liveOut = join(work, 'out', 'live.jsonl');
      const env = {
        LOCAL_DECISION_ENDPOINT: endpoint,
        GEMINI_API_KEY: undefined,
        TYPESAFE_API_KEY: undefined,
        JEV_API_KEY: undefined
      };
      const treeBeforeLive = snapshotTree(depDir);
      const liveArgs = [
        'align',
        depDir,
        '--run',
        'live-cli',
        '--captures',
        capturesDir,
        '--adapter',
        'local',
        '--out',
        liveOut
      ];
      const liveRun = await spawnCli(liveArgs, env);
      assert(
        'cli align live: local adapter run exits 0 and writes JSONL outside data/',
        liveRun.status === 0 &&
          liveRun.stdout.includes('align (live-cli)') &&
          liveRun.stdout.includes('1 written') &&
          existsSync(liveOut) &&
          readJsonl(liveOut).length === 1 &&
          JSON.stringify(snapshotTree(depDir)) === JSON.stringify(treeBeforeLive),
        `${liveRun.status} ${liveRun.stdout}${liveRun.stderr}`
      );
      const liveRows = existsSync(liveOut) ? readJsonl(liveOut) : [];
      const liveRecord = liveRows[0];
      assert(
        'cli align live: JSONL row is a valid alignment record from the local family',
        liveRecord?.record.kind === 'claim' &&
          liveRecord.record.id === 'starter-claim' &&
          liveRecord.modelFamily === 'nemotron' &&
          liveRecord.modelId === 'nemotron-3.5-decision-local' &&
          liveRecord.verdict === 'supported' &&
          liveRecord.policyRoute === 'desk' &&
          liveRecord.captureHash === capture.sha256 &&
          liveRecord.slots.length > 0 &&
          liveRecord.slots.every(
            (slot) => slot.verdict === 'supported' && slot.span?.quote !== undefined
          ) &&
          !readFileSync(liveOut, 'utf8').includes('"verification":"verified"'),
        JSON.stringify(liveRecord)
      );
      const firstRequest = serverRequests[0] as Record<string, unknown> | undefined;
      assert(
        'cli align live: stub server received one structured local decision request',
        serverRequests.length === 1 &&
          Array.isArray(firstRequest?.['questions']) &&
          (firstRequest?.['questions'] as DecisionQuestion[]).length === 3,
        JSON.stringify(serverRequests)
      );

      const liveBytes = readFileSync(liveOut);
      const resumed = await spawnCli(liveArgs, env);
      assert(
        'cli align live: second run resumes cleanly without new rows or adapter calls',
        resumed.status === 0 &&
          resumed.stdout.includes('0 written') &&
          resumed.stdout.includes('1 skipped') &&
          Buffer.compare(readFileSync(liveOut), liveBytes) === 0 &&
          serverRequests.length === 1,
        `${resumed.status} ${resumed.stdout}${resumed.stderr}`
      );
    } finally {
      if (server.listening) {
        server.closeAllConnections();
        await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
      }
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

console.log(`\n${passes}/${passes + failures} checks passed\n`);
if (failures) process.exit(1);
