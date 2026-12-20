/**
 * test/capture-ocr-tables.ts: multilingual OCR, RTL/two-column reading order,
 * vision fallback and structured table extraction, 100% offline.
 *
 * Covers OCR language pack validation and flag-injection rejection, French
 * diacritic fixtures with UTF-8 byte offsets and line bounding boxes, Arabic
 * RTL two-column fixtures with spanning header and footer, LTR bilingual
 * `ara+fra` fixtures and direction inheritance, single-column and degenerate
 * TSV layouts, ENOENT/missing-tessdata versus runtime extractor errors, the
 * hard quality floor, the optional injectable VisionFallbackAdapter across
 * passing/failing/recovered/throwing paths, structured table extraction from
 * HTML, pipe-delimited, tab-delimited, multi-space aligned and OCR TSV
 * sources, and offline CLI flag and local-server capture checks.
 */

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { initDeployment } from '../src/ops/init.ts';
import {
  CAPTURE_SCHEMA_VERSION,
  MIN_OCR_MEAN_CONFIDENCE,
  OCR_LANG_ALLOWLIST_REGEX,
  captureSource,
  classifyExecError,
  detectTextDirection,
  extractHtml,
  extractTablesFromHtml,
  extractTablesFromText,
  extractTablesFromTsv,
  parseOcrLangPacks,
  parseTesseractTsv,
  parseTesseractTsvDetailed,
  validateOcrLang,
  verifySpanInCapture,
  type CaptureBBox,
  type CaptureMeta,
  type CaptureOffsets,
  type CaptureOptions,
  type CaptureResult,
  type CaptureTable,
  type CaptureTableRow,
  type CaptureTablesArtifact,
  type ExecFileImpl,
  type VisionFallbackAdapter,
  type VisionFallbackProvenance
} from '../src/ops/capture.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const BIN = join(ROOT, 'bin', 'deepepisteme.js');
const FIXED_ISO = '2026-01-02T03:04:05.000Z';
const FIXED_NOW = (): Date => new Date(FIXED_ISO);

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

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function offlineOptions(storeDir: string, fetchImpl: typeof fetch): CaptureOptions {
  return {
    storeDir,
    fetchImpl,
    delayMs: 0,
    timeoutMs: 2000,
    waybackApi: null,
    now: FIXED_NOW
  };
}

function lineStartByte(text: string, lineNumber: number): number {
  if (lineNumber <= 1) return 0;
  const lines = text.split('\n');
  return Buffer.byteLength(lines.slice(0, lineNumber - 1).join('\n') + '\n', 'utf8');
}

// ---------------------------------------------------------------------------
// Mock fetch and response helpers
// ---------------------------------------------------------------------------

interface MockFetch {
  fetchImpl: typeof fetch;
  calls: string[];
}

function mockFetch(
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>
): MockFetch {
  const calls: string[] = [];
  const fetchImpl = (async (input: unknown, init?: RequestInit) => {
    let url = '';
    if (typeof input === 'string') url = input;
    else if (input instanceof URL) url = input.href;
    else url = String((input as { url?: string }).url ?? input);
    calls.push(url);
    return await handler(url, init);
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

function bytesResponse(
  body: string | Uint8Array,
  opts: { status?: number; contentType?: string; url?: string } = {}
): Response {
  const payload =
    typeof body === 'string' ? new TextEncoder().encode(body) : new Uint8Array(body);
  const headers: Record<string, string> = {};
  if (opts.contentType !== undefined) headers['content-type'] = opts.contentType;
  const response = new Response(payload, { status: opts.status ?? 200, headers });
  if (opts.url !== undefined) {
    Object.defineProperty(response, 'url', { value: opts.url, configurable: true });
  }
  return response;
}

// ---------------------------------------------------------------------------
// Synthetic fixture bytes (all OCR and PDF tooling is mocked offline)
// ---------------------------------------------------------------------------

function fakePng(label: string): Uint8Array {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return new Uint8Array(Buffer.concat([signature, Buffer.from(label, 'utf8')]));
}

function fakePdf(label: string): Uint8Array {
  return new Uint8Array(Buffer.from(`%PDF-1.4\n% ${label}\n%%EOF\n`, 'latin1'));
}

// ---------------------------------------------------------------------------
// Tesseract TSV fixture helpers
// ---------------------------------------------------------------------------

const TSV_HEADER =
  'level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext';

interface TsvWordSpec {
  page?: number;
  block?: number;
  paragraph?: number;
  line: number;
  word: number;
  x: number;
  y: number;
  width: number;
  height: number;
  conf: number;
  text: string;
}

function tsvLine(
  block: number,
  line: number,
  y: number,
  conf: number,
  words: ReadonlyArray<{ text: string; x: number; width: number; conf?: number }>
): TsvWordSpec[] {
  return words.map((word, index) => ({
    page: 1,
    block,
    paragraph: 1,
    line,
    word: index + 1,
    x: word.x,
    y,
    width: word.width,
    height: 20,
    conf: word.conf ?? conf,
    text: word.text
  }));
}

function buildTsv(words: readonly TsvWordSpec[]): string {
  const rows = [TSV_HEADER];
  for (const word of words) {
    rows.push(
      [
        5,
        word.page ?? 1,
        word.block ?? 1,
        word.paragraph ?? 1,
        word.line,
        word.word,
        word.x,
        word.y,
        word.width,
        word.height,
        word.conf,
        word.text
      ].join('\t')
    );
  }
  return rows.join('\n') + '\n';
}

// ---------------------------------------------------------------------------
// Mock execFile helpers
// ---------------------------------------------------------------------------

interface ExecCall {
  file: string;
  args: readonly string[];
}

function baseNameOf(file: string): string {
  return file.split(/[\\/]/).pop() ?? file;
}

function isTesseractCall(call: { file: string; args: readonly string[] }): boolean {
  return baseNameOf(call.file).includes('tesseract') || call.args.includes('tsv');
}

function langArgOf(call: { args: readonly string[] }): string | undefined {
  const index = call.args.indexOf('-l');
  return index >= 0 ? call.args[index + 1] : undefined;
}

function tesseractExec(
  calls: ExecCall[],
  handler: (inputPath: string, args: readonly string[]) => string
): ExecFileImpl {
  return async (file, args) => {
    calls.push({ file, args: [...args] });
    if (isTesseractCall({ file, args })) {
      const inputPath =
        args.find((arg) => /\.(png|jpe?g|tiff?|webp|gif|bmp)$/i.test(arg)) ?? args[0] ?? '';
      return { stdout: handler(inputPath, args), stderr: '' };
    }
    throw new Error(`unexpected exec call: ${file} ${args.join(' ')}`);
  };
}

const PDFTOPPM_VALUE_FLAGS = new Set([
  '-r',
  '-rx',
  '-ry',
  '-f',
  '-l',
  '-sep',
  '-scale-to',
  '-scale-to-x',
  '-scale-to-y',
  '-x',
  '-y',
  '-W',
  '-H',
  '-sz',
  '-opw',
  '-upw',
  '-thumb'
]);

function pdftoppmRenderPages(
  args: readonly string[],
  pageNumbers: readonly number[],
  pngBytes: Uint8Array
): void {
  let pageStart = 1;
  let pageEnd = Number.MAX_SAFE_INTEGER;
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? '';
    if (arg === '-f') {
      pageStart = Number(args[i + 1]);
      i++;
      continue;
    }
    if (arg === '-l') {
      pageEnd = Number(args[i + 1]);
      i++;
      continue;
    }
    if (PDFTOPPM_VALUE_FLAGS.has(arg)) {
      i++;
      continue;
    }
    if (arg.startsWith('-')) continue;
    positional.push(arg);
  }
  const prefix = positional[positional.length - 1] ?? '';
  if (prefix.length === 0) return;
  const outDir = dirname(prefix);
  if (outDir.length > 0) mkdirSync(outDir, { recursive: true });
  for (const page of pageNumbers) {
    if (page < pageStart || page > pageEnd) continue;
    writeFileSync(`${prefix}-${page}.png`, pngBytes);
  }
}

// ---------------------------------------------------------------------------
// Capture inspection helpers
// ---------------------------------------------------------------------------

interface VisionCall {
  page: number;
  mimeType: string;
  lang: string;
  byteLength: number;
}

function bboxForLine(offsets: CaptureOffsets, line: number): CaptureBBox | undefined {
  return offsets.lines[line - 1]?.bbox ?? offsets.bboxes?.[line - 1];
}

function findRowContaining(
  tables: readonly CaptureTable[],
  buf: Buffer,
  needle: string
): CaptureTableRow | undefined {
  for (const table of tables) {
    for (const row of table.rows) {
      if (buf.subarray(row.startByte, row.endByte).toString('utf8').includes(needle)) {
        return row;
      }
    }
  }
  return undefined;
}

function onDiskMeta(dir: string | null): CaptureMeta | null {
  if (dir === null) return null;
  const path = join(dir, 'meta.json');
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, 'utf8')) as CaptureMeta;
}

function provenanceOf(meta: CaptureMeta | null | undefined): VisionFallbackProvenance | undefined {
  return meta?.visionFallback;
}

// ---------------------------------------------------------------------------
// CLI helpers
// ---------------------------------------------------------------------------

function runCli(args: readonly string[]) {
  return spawnSync(process.execPath, [BIN, ...args], { cwd: ROOT, encoding: 'utf8' });
}

function runCliAsync(
  args: readonly string[]
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolveRun) => {
    const child = spawn(process.execPath, [BIN, ...args], { cwd: ROOT });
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
    child.on('error', (err) =>
      resolveRun({ status: null, stdout, stderr: `${stderr}${err.message}` })
    );
  });
}

// ===========================================================================
// 1. Language pack validation and flag-injection rejection
// ===========================================================================

{
  assert(
    'OCR lang regex: accepts three-letter packs joined by plus and rejects injection shapes',
    OCR_LANG_ALLOWLIST_REGEX.test('eng') &&
      OCR_LANG_ALLOWLIST_REGEX.test('ara') &&
      OCR_LANG_ALLOWLIST_REGEX.test('fra') &&
      OCR_LANG_ALLOWLIST_REGEX.test('ara+fra') &&
      OCR_LANG_ALLOWLIST_REGEX.test('ara+fra+eng') &&
      !OCR_LANG_ALLOWLIST_REGEX.test('ENG') &&
      !OCR_LANG_ALLOWLIST_REGEX.test('--psm') &&
      !OCR_LANG_ALLOWLIST_REGEX.test('-l') &&
      !OCR_LANG_ALLOWLIST_REGEX.test('eng+') &&
      !OCR_LANG_ALLOWLIST_REGEX.test('+eng') &&
      !OCR_LANG_ALLOWLIST_REGEX.test('eng fra') &&
      !OCR_LANG_ALLOWLIST_REGEX.test('../ara') &&
      !OCR_LANG_ALLOWLIST_REGEX.test(''),
    String(OCR_LANG_ALLOWLIST_REGEX)
  );

  for (const good of ['eng', 'ara', 'fra', 'ara+fra', 'ara+fra+eng']) {
    let returned = '';
    let threw = false;
    try {
      returned = validateOcrLang(good);
    } catch (error) {
      threw = true;
      returned = error instanceof Error ? error.message : String(error);
    }
    assert(`validateOcrLang: accepts ${good}`, !threw && returned === good, returned);
  }

  const badLangs = [
    '--psm',
    '-l',
    'eng;rm -rf /',
    'ENG',
    'eng+',
    '+eng',
    'en',
    'eng+123',
    'eng_old',
    'eng fra',
    '../ara',
    ''
  ];
  for (const bad of badLangs) {
    let message = '';
    let threw = false;
    try {
      validateOcrLang(bad);
    } catch (error) {
      threw = true;
      message = error instanceof Error ? error.message : String(error);
    }
    assert(
      `validateOcrLang: rejects ${JSON.stringify(bad)} with invalid OCR lang`,
      threw && message.includes('invalid OCR lang'),
      message
    );
  }

  assert(
    'parseOcrLangPacks: splits single and combined language packs',
    sameJson(parseOcrLangPacks('eng'), ['eng']) &&
      sameJson(parseOcrLangPacks('ara+fra'), ['ara', 'fra']) &&
      sameJson(parseOcrLangPacks('ara+fra+eng'), ['ara', 'fra', 'eng']),
    JSON.stringify([
      parseOcrLangPacks('eng'),
      parseOcrLangPacks('ara+fra'),
      parseOcrLangPacks('ara+fra+eng')
    ])
  );

  const work = mkdtempSync(join(tmpdir(), 'deepepisteme-capture-lang-invalid-'));
  try {
    const storeDir = join(work, 'captures');
    for (const bad of badLangs) {
      const mock = mockFetch(() => {
        throw new Error('fetch must not be called for an invalid OCR lang');
      });
      let message = '';
      let threw = false;
      let returned: CaptureResult | null = null;
      try {
        returned = await captureSource(
          { id: 'bad-lang', url: 'https://example.test/bad-lang.png' },
          {
            ...offlineOptions(storeDir, mock.fetchImpl),
            ocr: { enabled: true, lang: bad }
          }
        );
      } catch (error) {
        threw = true;
        message = error instanceof Error ? error.message : String(error);
      }
      assert(
        `captureSource: rejects invalid OCR lang ${JSON.stringify(bad)} before fetching`,
        threw && message.includes('invalid OCR lang') && mock.calls.length === 0 && returned === null,
        `${message} calls=${mock.calls.length}`
      );
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// ===========================================================================
// 2. French (`fra`) diacritic gazette fixture
// ===========================================================================

const frenchWords: TsvWordSpec[] = [
  ...tsvLine(1, 1, 40, 96, [
    { text: 'Décret', x: 40, width: 80 },
    { text: '2026-42', x: 130, width: 90, conf: 95 }
  ]),
  ...tsvLine(1, 2, 70, 94, [
    { text: 'Ministère', x: 40, width: 90 },
    { text: 'de', x: 140, width: 30, conf: 95 },
    { text: "l'Économie", x: 180, width: 100, conf: 93 }
  ]),
  ...tsvLine(1, 3, 100, 95, [
    { text: 'Arrêté', x: 40, width: 80 },
    { text: 'du', x: 130, width: 30, conf: 96 },
    { text: 'ministre', x: 170, width: 80, conf: 94 }
  ]),
  ...tsvLine(1, 4, 130, 92, [
    { text: 'résumé', x: 40, width: 80 },
    { text: 'officiel', x: 130, width: 80, conf: 93 }
  ])
];
const frenchTsv = buildTsv(frenchWords);
const expectedFrenchText = [
  'Décret 2026-42',
  "Ministère de l'Économie",
  'Arrêté du ministre',
  'résumé officiel'
].join('\n');

{
  const detailed = parseTesseractTsvDetailed(frenchTsv, 1);
  assert(
    'parseTesseractTsvDetailed: reconstructs French diacritic lines',
    detailed.text === expectedFrenchText,
    JSON.stringify(detailed.text)
  );
  assert(
    'parseTesseractTsvDetailed: confidence sum, mean and word count are exact',
    detailed.wordCount === 10 &&
      detailed.confidenceSum === 943 &&
      detailed.meanConfidence !== null &&
      Math.abs(detailed.meanConfidence - 94.3) < 0.001,
    JSON.stringify({
      wordCount: detailed.wordCount,
      confidenceSum: detailed.confidenceSum,
      meanConfidence: detailed.meanConfidence
    })
  );
  assert(
    'parseTesseractTsvDetailed: single column page reports columnCount 1, confidence 1 and ltr',
    detailed.columnCount === 1 &&
      detailed.columnDetectionConfidence === 1 &&
      detailed.direction === 'ltr',
    JSON.stringify({
      columnCount: detailed.columnCount,
      confidence: detailed.columnDetectionConfidence,
      direction: detailed.direction
    })
  );
  const expectedGeometry: Array<{ x: number; y: number; width: number; height: number; conf: number }> = [
    { x: 40, y: 40, width: 180, height: 20, conf: 95.5 },
    { x: 40, y: 70, width: 240, height: 20, conf: 94 },
    { x: 40, y: 100, width: 210, height: 20, conf: 95 },
    { x: 40, y: 130, width: 170, height: 20, conf: 92.5 }
  ];
  assert(
    'parseTesseractTsvDetailed: line bboxes carry geometry, confidence and page',
    detailed.bboxes.length === 4 &&
      detailed.bboxes.every((bbox, index) => {
        const expected = expectedGeometry[index];
        return (
          expected !== undefined &&
          bbox.page === 1 &&
          bbox.line === index + 1 &&
          bbox.x === expected.x &&
          bbox.y === expected.y &&
          bbox.width === expected.width &&
          bbox.height === expected.height &&
          Math.abs(bbox.confidence - expected.conf) < 0.01
        );
      }),
    JSON.stringify(detailed.bboxes)
  );

  const simple = parseTesseractTsv(frenchTsv, 1);
  assert(
    'parseTesseractTsv: wrapper returns detailed fields without confidenceSum',
    simple.text === detailed.text &&
      simple.meanConfidence === detailed.meanConfidence &&
      simple.wordCount === detailed.wordCount &&
      simple.direction === detailed.direction &&
      simple.columnCount === detailed.columnCount &&
      simple.columnDetectionConfidence === detailed.columnDetectionConfidence &&
      Array.isArray(simple.bboxes) &&
      sameJson(simple.bboxes, detailed.bboxes) &&
      !('confidenceSum' in simple),
    JSON.stringify(simple)
  );
}

{
  const work = mkdtempSync(join(tmpdir(), 'deepepisteme-capture-fra-'));
  try {
    const storeDir = join(work, 'captures');
    const calls: ExecCall[] = [];
    const execFileImpl = tesseractExec(calls, () => frenchTsv);
    const mock = mockFetch((requested) =>
      bytesResponse(fakePng('fra-gazette'), { contentType: 'image/png', url: requested })
    );
    const result = await captureSource(
      { id: 'fra-gazette', url: 'https://example.test/decret.png' },
      {
        ...offlineOptions(storeDir, mock.fetchImpl),
        ocr: { enabled: true, lang: 'fra' },
        execFileImpl
      }
    );

    const tesseractCall = calls.find((call) => isTesseractCall(call));
    assert(
      'capture fra: tesseract receives -l fra and requests TSV output',
      tesseractCall !== undefined &&
        langArgOf(tesseractCall) === 'fra' &&
        tesseractCall.args.includes('tsv'),
      JSON.stringify(calls)
    );
    assert(
      'capture fra: capture passes the floor with fra ltr metadata',
      result.status === 'captured' &&
        result.sha256 !== null &&
        result.quality !== null &&
        result.quality.qualityFloorPassed === true &&
        result.quality.flag === undefined &&
        result.meta?.ocrLang === 'fra' &&
        result.meta?.readingDirection === 'ltr' &&
        result.meta?.columnCount === 1,
      JSON.stringify({ result, meta: result.meta })
    );

    const dir = result.dir ?? join(storeDir, result.sha256 ?? '');
    const text = readFileSync(join(dir, 'text.txt'), 'utf8');
    const offsets = JSON.parse(readFileSync(join(dir, 'offsets.json'), 'utf8')) as CaptureOffsets;
    const meta = onDiskMeta(dir);
    const fraBboxes = offsets.bboxes;
    assert(
      'capture fra: text preserves all French diacritics',
      text === expectedFrenchText,
      JSON.stringify(text)
    );
    assert(
      'capture fra: meta.json records ocrLang, readingDirection and columnCount',
      meta !== null &&
        meta.ocrLang === 'fra' &&
        meta.readingDirection === 'ltr' &&
        meta.columnCount === 1 &&
        offsets.schemaVersion === CAPTURE_SCHEMA_VERSION &&
        offsets.sha256 === result.sha256,
      JSON.stringify({ meta, schemaVersion: offsets.schemaVersion })
    );
    assert(
      'capture fra: offsets.bboxes has one bbox per line on page 1 with exact geometry',
      fraBboxes !== undefined &&
        fraBboxes.length === 4 &&
        fraBboxes.every((bbox, index) => bbox.page === 1 && bbox.line === index + 1) &&
        fraBboxes[0]?.x === 40 &&
        fraBboxes[0]?.y === 40 &&
        fraBboxes[0]?.width === 180 &&
        fraBboxes[0]?.height === 20 &&
        fraBboxes[3]?.x === 40 &&
        fraBboxes[3]?.y === 130 &&
        fraBboxes[3]?.width === 170,
      JSON.stringify(fraBboxes)
    );
    const linesHaveBbox =
      offsets.lines.length === 4 &&
      offsets.lines.every((line, index) => {
        const lineBbox = line.bbox;
        return (
          line.line === index + 1 &&
          line.page === 1 &&
          lineBbox !== undefined &&
          sameJson(lineBbox, fraBboxes?.[index])
        );
      });
    assert(
      'capture fra: each offsets.lines entry carries its matching bbox',
      linesHaveBbox,
      JSON.stringify(offsets.lines)
    );

    const textBuf = Buffer.from(text, 'utf8');
    const quoteChecks: Array<[string, number]> = [
      ['Décret', 1],
      ["l'Économie", 2],
      ['Arrêté', 3],
      ['résumé officiel', 4]
    ];
    for (const [quote, lineNo] of quoteChecks) {
      const verified = verifySpanInCapture(storeDir, result.sha256 ?? '', quote);
      const expectedStart = textBuf.indexOf(Buffer.from(quote, 'utf8'));
      const expectedEnd = expectedStart + Buffer.byteLength(quote, 'utf8');
      const lineBbox = bboxForLine(offsets, lineNo);
      assert(
        `capture fra: verifySpanInCapture matches ${JSON.stringify(quote)} with exact UTF-8 bytes and line ${lineNo}`,
        verified.verified === true &&
          verified.status === 'matched' &&
          verified.sha256 === result.sha256 &&
          verified.startByte === expectedStart &&
          verified.endByte === expectedEnd &&
          verified.startLine === lineNo &&
          verified.endLine === lineNo &&
          verified.page === 1 &&
          verified.pageEnd === 1 &&
          verified.matchedText === quote &&
          lineBbox !== undefined &&
          lineBbox.line === lineNo &&
          lineBbox.page === 1,
        JSON.stringify({ verified, expectedStart, expectedEnd, lineBbox })
      );
    }

    const resumeQuote = 'résumé officiel';
    const resumeStart = textBuf.indexOf(Buffer.from(resumeQuote, 'utf8'));
    assert(
      'capture fra: multi-byte byte offsets exceed UTF-16 code unit indices',
      resumeStart > text.indexOf(resumeQuote),
      `${resumeStart} vs ${text.indexOf(resumeQuote)}`
    );

    const lineTwoBbox = offsets.lines[1]?.bbox;
    assert(
      'capture fra: line 2 bbox matches offsets.bboxes with page 1 and line 2 geometry',
      lineTwoBbox !== undefined &&
        lineTwoBbox.page === 1 &&
        lineTwoBbox.line === 2 &&
        sameJson(lineTwoBbox, offsets.bboxes?.[1]) &&
        lineTwoBbox.x === 40 &&
        lineTwoBbox.y === 70 &&
        lineTwoBbox.width === 240,
      JSON.stringify(lineTwoBbox)
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// ===========================================================================
// 3. Arabic (`ara`) RTL two-column fixture with spanning header and footer
// ===========================================================================

const arabicWords: TsvWordSpec[] = [
  // Spanning header at the top, x=40..580.
  ...tsvLine(1, 1, 40, 95, [
    { text: 'الجمهورية', x: 40, width: 110 },
    { text: 'التونسية', x: 170, width: 110 },
    { text: 'مرسوم', x: 340, width: 100 },
    { text: 'عدد', x: 460, width: 120 }
  ]),
  // TSV order places the left column block before the right column block so
  // the RTL reorder is exercised.
  ...tsvLine(2, 1, 100, 93, [
    { text: 'وزارة', x: 40, width: 110 },
    { text: 'الداخلية', x: 160, width: 120 }
  ]),
  ...tsvLine(2, 2, 125, 92, [
    { text: 'تنظم', x: 40, width: 110 },
    { text: 'الانتخابات', x: 160, width: 120 }
  ]),
  ...tsvLine(2, 3, 150, 94, [
    { text: 'البلدية', x: 40, width: 110 },
    { text: 'القادمة', x: 160, width: 120 }
  ]),
  ...tsvLine(2, 4, 175, 91, [
    { text: 'خلال', x: 40, width: 110 },
    { text: 'الشهر', x: 160, width: 120 }
  ]),
  ...tsvLine(3, 1, 100, 96, [
    { text: 'المادة', x: 340, width: 110 },
    { text: 'الأولى', x: 460, width: 120 }
  ]),
  ...tsvLine(3, 2, 125, 95, [
    { text: 'ينشر', x: 340, width: 110 },
    { text: 'المرسوم', x: 460, width: 120 }
  ]),
  ...tsvLine(3, 3, 150, 94, [
    { text: 'الجريدة', x: 340, width: 110 },
    { text: 'الرسمية', x: 460, width: 120 }
  ]),
  ...tsvLine(3, 4, 175, 93, [
    { text: 'بعد', x: 340, width: 110 },
    { text: 'المصادقة', x: 460, width: 120 }
  ]),
  // Spanning footer at the bottom, x=40..580.
  ...tsvLine(4, 1, 240, 94, [
    { text: 'صدر', x: 40, width: 110 },
    { text: 'بالرائد', x: 170, width: 110 },
    { text: 'الرسمي', x: 340, width: 120 },
    { text: 'للجمهورية', x: 470, width: 110 }
  ])
];
const arabicTsv = buildTsv(arabicWords);
const expectedArabicLines = [
  'الجمهورية التونسية مرسوم عدد',
  'المادة الأولى',
  'ينشر المرسوم',
  'الجريدة الرسمية',
  'بعد المصادقة',
  'وزارة الداخلية',
  'تنظم الانتخابات',
  'البلدية القادمة',
  'خلال الشهر',
  'صدر بالرائد الرسمي للجمهورية'
];

{
  const work = mkdtempSync(join(tmpdir(), 'deepepisteme-capture-ara-rtl-'));
  try {
    const storeDir = join(work, 'captures');
    const mock = mockFetch((requested) =>
      bytesResponse(fakePng('ara-rtl'), { contentType: 'image/png', url: requested })
    );
    const result = await captureSource(
      { id: 'ara-rtl', url: 'https://example.test/jordan-rtl.png' },
      {
        ...offlineOptions(storeDir, mock.fetchImpl),
        ocr: { enabled: true, lang: 'ara' },
        execFileImpl: tesseractExec([], () => arabicTsv)
      }
    );

    assert(
      'capture ara: RTL two-column page passes with rtl metadata and high column confidence',
      result.status === 'captured' &&
        result.sha256 !== null &&
        result.quality !== null &&
        result.quality.qualityFloorPassed === true &&
        result.meta?.ocrLang === 'ara' &&
        result.meta?.readingDirection === 'rtl' &&
        result.meta?.columnCount === 2 &&
        (result.meta?.columnDetectionConfidence ?? 0) > 0.7,
      JSON.stringify({ status: result.status, meta: result.meta, quality: result.quality })
    );

    const dir = result.dir ?? join(storeDir, result.sha256 ?? '');
    const text = readFileSync(join(dir, 'text.txt'), 'utf8');
    const offsets = JSON.parse(readFileSync(join(dir, 'offsets.json'), 'utf8')) as CaptureOffsets;
    const meta = onDiskMeta(dir);
    assert(
      'capture ara: text.txt reads header, right column, left column, then footer',
      text === expectedArabicLines.join('\n'),
      JSON.stringify(text.split('\n'))
    );
    assert(
      'capture ara: meta.json records ara, rtl, two columns and confidence',
      meta !== null &&
        meta.ocrLang === 'ara' &&
        meta.readingDirection === 'rtl' &&
        meta.columnCount === 2 &&
        meta.columnDetectionConfidence !== undefined &&
        meta.columnDetectionConfidence > 0.7,
      JSON.stringify(meta)
    );

    const bboxes = offsets.bboxes ?? [];
    assert(
      'capture ara: offsets.bboxes has 10 bboxes in reading order on page 1',
      bboxes.length === 10 && bboxes.every((bbox, index) => bbox.page === 1 && bbox.line === index + 1),
      JSON.stringify(bboxes)
    );
    assert(
      'capture ara: header bbox spans full width at the top',
      bboxes[0] !== undefined &&
        bboxes[0].x === 40 &&
        bboxes[0].y === 40 &&
        bboxes[0].width === 540 &&
        bboxes[0].height === 20,
      JSON.stringify(bboxes[0])
    );
    const rightYs = [100, 125, 150, 175];
    assert(
      'capture ara: reading-order lines 2..5 are the right column (column 1)',
      bboxes.slice(1, 5).every((bbox, index) => {
        const bboxLine = offsets.lines[index + 1];
        const lineBbox = bboxLine?.bbox;
        return (
          bbox.column === 1 &&
          bbox.x === 340 &&
          bbox.width === 240 &&
          bbox.y === rightYs[index] &&
          bbox.direction === 'rtl' &&
          lineBbox !== undefined &&
          sameJson(lineBbox, bbox)
        );
      }),
      JSON.stringify(bboxes.slice(1, 5))
    );
    assert(
      'capture ara: reading-order lines 6..9 are the left column (column 2)',
      bboxes.slice(5, 9).every((bbox, index) => {
        const bboxLine = offsets.lines[index + 5];
        const lineBbox = bboxLine?.bbox;
        return (
          bbox.column === 2 &&
          bbox.x === 40 &&
          bbox.width === 240 &&
          bbox.y === rightYs[index] &&
          bbox.direction === 'rtl' &&
          lineBbox !== undefined &&
          sameJson(lineBbox, bbox)
        );
      }),
      JSON.stringify(bboxes.slice(5, 9))
    );
    assert(
      'capture ara: footer bbox spans full width at the bottom',
      bboxes[9] !== undefined &&
        bboxes[9].x === 40 &&
        bboxes[9].y === 240 &&
        bboxes[9].width === 540 &&
        offsets.lines.length === 10 &&
        offsets.lines.every((line, index) => line.bbox !== undefined && sameJson(line.bbox, bboxes[index])),
      JSON.stringify({ footer: bboxes[9], lines: offsets.lines.length })
    );

    const textBuf = Buffer.from(text, 'utf8');
    const quoteChecks: Array<{ quote: string; lineNo: number; column?: number }> = [
      { quote: 'الجمهورية التونسية', lineNo: 1 },
      { quote: 'المادة الأولى', lineNo: 2, column: 1 },
      { quote: 'تنظم الانتخابات', lineNo: 7, column: 2 },
      { quote: 'بالرائد الرسمي', lineNo: 10 }
    ];
    for (const check of quoteChecks) {
      const verified = verifySpanInCapture(storeDir, result.sha256 ?? '', check.quote);
      const expectedStart = textBuf.indexOf(Buffer.from(check.quote, 'utf8'));
      const expectedEnd = expectedStart + Buffer.byteLength(check.quote, 'utf8');
      const lineBbox = offsets.lines[check.lineNo - 1]?.bbox;
      const listBbox = offsets.bboxes?.[check.lineNo - 1];
      const columnOk = check.column === undefined || lineBbox?.column === check.column;
      assert(
        `capture ara: verifySpanInCapture matches Arabic quote on line ${check.lineNo} with exact bytes and bbox`,
        verified.verified === true &&
          verified.status === 'matched' &&
          verified.startByte === expectedStart &&
          verified.endByte === expectedEnd &&
          verified.startLine === check.lineNo &&
          verified.endLine === check.lineNo &&
          verified.matchedText === check.quote &&
          expectedStart >= 0 &&
          lineBbox !== undefined &&
          listBbox !== undefined &&
          sameJson(lineBbox, listBbox) &&
          lineBbox.line === check.lineNo &&
          lineBbox.page === 1 &&
          columnOk,
        JSON.stringify({ verified, expectedStart, expectedEnd, lineBbox, listBbox })
      );
    }

    const rightColumnQuote = 'المادة الأولى';
    const rightColumnStart = textBuf.indexOf(Buffer.from(rightColumnQuote, 'utf8'));
    assert(
      'capture ara: multi-byte Arabic byte offsets exceed UTF-16 code unit indices',
      rightColumnStart > 0 && rightColumnStart > text.indexOf(rightColumnQuote),
      `${rightColumnStart} vs ${text.indexOf(rightColumnQuote)}`
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// ===========================================================================
// 4. LTR two-column bilingual (`ara+fra`) fixture and direction inheritance
// ===========================================================================

const bilingualWords: TsvWordSpec[] = [
  ...tsvLine(1, 1, 40, 95, [
    { text: 'République', x: 40, width: 110 },
    { text: 'Tunisienne', x: 160, width: 110 },
    { text: '-', x: 280, width: 20 },
    { text: 'Décret', x: 320, width: 80 },
    { text: 'bilingue', x: 440, width: 160 }
  ]),
  // TSV order places the right Arabic column block before the left French
  // column block so the LTR reorder is exercised.
  ...tsvLine(3, 1, 100, 94, [
    { text: 'وزارة', x: 480, width: 90 },
    { text: 'المالية', x: 580, width: 100 }
  ]),
  ...tsvLine(3, 2, 125, 93, [
    { text: 'الميزانية', x: 480, width: 100 },
    { text: 'السنوية', x: 590, width: 100 }
  ]),
  ...tsvLine(3, 3, 150, 94, [
    { text: 'قانون', x: 480, width: 90 },
    { text: 'المالية', x: 580, width: 100 }
  ]),
  ...tsvLine(3, 4, 175, 95, [
    { text: 'قرار', x: 480, width: 90 },
    { text: 'وزاري', x: 580, width: 90 }
  ]),
  ...tsvLine(2, 1, 100, 96, [
    { text: 'Ministère', x: 40, width: 100 },
    { text: 'de', x: 150, width: 30 },
    { text: 'la', x: 190, width: 30 },
    { text: 'Santé', x: 230, width: 70 }
  ]),
  ...tsvLine(2, 2, 125, 95, [
    { text: 'Budget', x: 40, width: 70 },
    { text: 'annuel', x: 120, width: 70 },
    { text: '2026', x: 200, width: 50 }
  ]),
  ...tsvLine(2, 3, 150, 94, [
    { text: 'Décret', x: 40, width: 70 },
    { text: 'publié', x: 120, width: 70 },
    { text: 'au', x: 200, width: 30 },
    { text: 'Journal', x: 240, width: 70 }
  ]),
  ...tsvLine(2, 4, 175, 93, [
    { text: 'Arrêté', x: 40, width: 70 },
    { text: 'ministériel', x: 120, width: 100 }
  ]),
  ...tsvLine(4, 1, 240, 95, [
    { text: 'Journal', x: 40, width: 80 },
    { text: 'Officiel', x: 140, width: 80 },
    { text: 'de', x: 240, width: 30 },
    { text: 'la', x: 290, width: 30 },
    { text: 'République', x: 340, width: 110 },
    { text: 'Tunisienne', x: 470, width: 120 }
  ])
];
const bilingualTsv = buildTsv(bilingualWords);
const expectedBilingualLines = [
  'République Tunisienne - Décret bilingue',
  'Ministère de la Santé',
  'Budget annuel 2026',
  'Décret publié au Journal',
  'Arrêté ministériel',
  'وزارة المالية',
  'الميزانية السنوية',
  'قانون المالية',
  'قرار وزاري',
  'Journal Officiel de la République Tunisienne'
];

{
  const work = mkdtempSync(join(tmpdir(), 'deepepisteme-capture-bilingual-ltr-'));
  try {
    const storeDir = join(work, 'captures');
    const calls: ExecCall[] = [];
    const mock = mockFetch((requested) =>
      bytesResponse(fakePng('bilingual-ltr'), { contentType: 'image/png', url: requested })
    );
    const result = await captureSource(
      { id: 'bilingual-ltr', url: 'https://example.test/bilingue.png' },
      {
        ...offlineOptions(storeDir, mock.fetchImpl),
        ocr: { enabled: true, lang: 'ara+fra' },
        execFileImpl: tesseractExec(calls, () => bilingualTsv)
      }
    );

    const tesseractCall = calls.find((call) => isTesseractCall(call));
    assert(
      'capture bilingual: tesseract receives -l ara+fra cleanly',
      tesseractCall !== undefined &&
        langArgOf(tesseractCall) === 'ara+fra' &&
        tesseractCall.args.includes('tsv'),
      JSON.stringify(calls)
    );
    assert(
      'capture bilingual: Latin-dominant two-column page reads ltr with columnCount 2',
      result.status === 'captured' &&
        result.sha256 !== null &&
        result.quality?.qualityFloorPassed === true &&
        result.meta?.ocrLang === 'ara+fra' &&
        result.meta?.readingDirection === 'ltr' &&
        result.meta?.columnCount === 2,
      JSON.stringify({ status: result.status, meta: result.meta, quality: result.quality })
    );

    const dir = result.dir ?? join(storeDir, result.sha256 ?? '');
    const text = readFileSync(join(dir, 'text.txt'), 'utf8');
    const offsets = JSON.parse(readFileSync(join(dir, 'offsets.json'), 'utf8')) as CaptureOffsets;
    const meta = onDiskMeta(dir);
    assert(
      'capture bilingual: text.txt reads header, left French column, right Arabic column, footer',
      text === expectedBilingualLines.join('\n'),
      JSON.stringify(text.split('\n'))
    );
    assert(
      'capture bilingual: meta.json records ara+fra and ltr direction',
      meta !== null &&
        meta.ocrLang === 'ara+fra' &&
        meta.readingDirection === 'ltr' &&
        meta.columnCount === 2,
      JSON.stringify(meta)
    );

    const bboxes = offsets.bboxes ?? [];
    assert(
      'capture bilingual: bboxes 2..5 are left column 1 and bboxes 6..9 are right column 2',
      bboxes.length === 10 &&
        bboxes.slice(1, 5).every((bbox) => bbox.column === 1 && bbox.x === 40) &&
        bboxes.slice(5, 9).every((bbox) => bbox.column === 2 && bbox.x === 480) &&
        bboxes[1]?.y === 100 &&
        bboxes[5]?.y === 100 &&
        bboxes[4]?.y === 175 &&
        bboxes[8]?.y === 175 &&
        offsets.lines.length === 10 &&
        offsets.lines.every((line, index) => line.bbox !== undefined && sameJson(line.bbox, bboxes[index])),
      JSON.stringify(bboxes)
    );

    const textBuf = Buffer.from(text, 'utf8');
    const frenchQuote = 'Ministère de la Santé';
    const arabicQuote = 'الميزانية السنوية';
    const frenchVerified = verifySpanInCapture(storeDir, result.sha256 ?? '', frenchQuote);
    const arabicVerified = verifySpanInCapture(storeDir, result.sha256 ?? '', arabicQuote);
    assert(
      'capture bilingual: French quote verifies on line 2 with exact UTF-8 bytes',
      frenchVerified.status === 'matched' &&
        frenchVerified.verified === true &&
        frenchVerified.startByte === textBuf.indexOf(Buffer.from(frenchQuote, 'utf8')) &&
        frenchVerified.endByte ===
          textBuf.indexOf(Buffer.from(frenchQuote, 'utf8')) +
            Buffer.byteLength(frenchQuote, 'utf8') &&
        frenchVerified.startLine === 2 &&
        frenchVerified.endLine === 2 &&
        frenchVerified.matchedText === frenchQuote,
      JSON.stringify(frenchVerified)
    );
    assert(
      'capture bilingual: Arabic quote verifies on line 7 with exact UTF-8 bytes',
      arabicVerified.status === 'matched' &&
        arabicVerified.verified === true &&
        arabicVerified.startByte === textBuf.indexOf(Buffer.from(arabicQuote, 'utf8')) &&
        arabicVerified.endByte ===
          textBuf.indexOf(Buffer.from(arabicQuote, 'utf8')) +
            Buffer.byteLength(arabicQuote, 'utf8') &&
        arabicVerified.startLine === 7 &&
        arabicVerified.endLine === 7 &&
        arabicVerified.matchedText === arabicQuote,
      JSON.stringify(arabicVerified)
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

{
  // Pure-numeric lines on an Arabic-dominant page inherit rtl; neutral
  // punctuation/digit lines on a French page inherit ltr.
  const work = mkdtempSync(join(tmpdir(), 'deepepisteme-capture-direction-inherit-'));
  try {
    const storeDir = join(work, 'captures');
    const arabicNumericTsv = buildTsv([
      ...tsvLine(1, 1, 40, 95, [
        { text: 'القانون', x: 40, width: 100 },
        { text: 'المالي', x: 150, width: 80 }
      ]),
      ...tsvLine(1, 2, 70, 95, [
        { text: '2026', x: 40, width: 50 },
        { text: '15', x: 100, width: 30 },
        { text: '04', x: 140, width: 30 }
      ])
    ]);
    const arabicNumericMock = mockFetch((requested) =>
      bytesResponse(fakePng('dir-inherit-ara'), { contentType: 'image/png', url: requested })
    );
    const arabicNumericResult = await captureSource(
      { id: 'dir-inherit-ara', url: 'https://example.test/dir-ara.png' },
      {
        ...offlineOptions(storeDir, arabicNumericMock.fetchImpl),
        ocr: { enabled: true, lang: 'ara' },
        execFileImpl: tesseractExec([], () => arabicNumericTsv)
      }
    );
    const arabicDir = arabicNumericResult.dir ?? '';
    const arabicOffsets =
      arabicDir.length > 0
        ? (JSON.parse(readFileSync(join(arabicDir, 'offsets.json'), 'utf8')) as CaptureOffsets)
        : null;
    const arabicNumericBbox = arabicOffsets?.bboxes?.[1];
    assert(
      'direction inheritance: pure numeric line on an Arabic-dominant page is rtl',
      arabicNumericResult.status === 'captured' &&
        arabicNumericResult.meta?.readingDirection === 'rtl' &&
        arabicNumericBbox !== undefined &&
        arabicNumericBbox.line === 2 &&
        arabicNumericBbox.direction === 'rtl' &&
        arabicOffsets?.lines[1]?.bbox?.direction === 'rtl',
      JSON.stringify({ meta: arabicNumericResult.meta, bbox: arabicNumericBbox, lines: arabicOffsets?.lines })
    );

    const frenchNeutralTsv = buildTsv([
      ...tsvLine(1, 1, 40, 95, [
        { text: 'Décret', x: 40, width: 80 },
        { text: 'financier', x: 130, width: 80 }
      ]),
      ...tsvLine(1, 2, 70, 95, [
        { text: '2026', x: 40, width: 50 },
        { text: '/', x: 100, width: 10 },
        { text: '15', x: 120, width: 30 },
        { text: '/', x: 160, width: 10 },
        { text: '04', x: 180, width: 30 }
      ])
    ]);
    const frenchNeutralMock = mockFetch((requested) =>
      bytesResponse(fakePng('dir-inherit-fra'), { contentType: 'image/png', url: requested })
    );
    const frenchNeutralResult = await captureSource(
      { id: 'dir-inherit-fra', url: 'https://example.test/dir-fra.png' },
      {
        ...offlineOptions(storeDir, frenchNeutralMock.fetchImpl),
        ocr: { enabled: true, lang: 'fra' },
        execFileImpl: tesseractExec([], () => frenchNeutralTsv)
      }
    );
    const frenchDir = frenchNeutralResult.dir ?? '';
    const frenchOffsets =
      frenchDir.length > 0
        ? (JSON.parse(readFileSync(join(frenchDir, 'offsets.json'), 'utf8')) as CaptureOffsets)
        : null;
    const frenchNeutralBbox = frenchOffsets?.bboxes?.[1];
    assert(
      'direction inheritance: neutral punctuation line on a French page is ltr',
      frenchNeutralResult.status === 'captured' &&
        frenchNeutralResult.meta?.readingDirection === 'ltr' &&
        frenchNeutralBbox !== undefined &&
        frenchNeutralBbox.line === 2 &&
        frenchNeutralBbox.direction === 'ltr' &&
        frenchOffsets?.lines[1]?.bbox?.direction === 'ltr',
      JSON.stringify({ meta: frenchNeutralResult.meta, bbox: frenchNeutralBbox, lines: frenchOffsets?.lines })
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// ===========================================================================
// 5. Single-column and degenerate TSV edge cases
// ===========================================================================

{
  const singleColumnWords: TsvWordSpec[] = [];
  for (let line = 1; line <= 5; line++) {
    singleColumnWords.push(
      ...tsvLine(1, line, 40 + (line - 1) * 30, 94, [
        { text: 'Ligne', x: 40, width: 80 },
        { text: `texte${line}`, x: 130, width: 120 },
        { text: 'complet', x: 260, width: 280 }
      ])
    );
  }
  const singleDetailed = parseTesseractTsvDetailed(buildTsv(singleColumnWords), 1);
  assert(
    'TSV edge: five full-width lines form a single column with confidence 1',
    singleDetailed.text.split('\n').length === 5 &&
      singleDetailed.columnCount === 1 &&
      singleDetailed.columnDetectionConfidence === 1 &&
      singleDetailed.direction === 'ltr' &&
      singleDetailed.bboxes.length === 5,
    JSON.stringify({
      columnCount: singleDetailed.columnCount,
      confidence: singleDetailed.columnDetectionConfidence,
      direction: singleDetailed.direction,
      bboxes: singleDetailed.bboxes.length
    })
  );

  const shortWords = buildTsv([
    ...tsvLine(1, 1, 40, 94, [
      { text: 'Deux', x: 40, width: 100 },
      { text: 'lignes', x: 150, width: 100 }
    ]),
    ...tsvLine(1, 2, 70, 94, [
      { text: 'seulement', x: 40, width: 150 },
      { text: 'ici', x: 200, width: 80 }
    ])
  ]);
  const shortDetailed = parseTesseractTsvDetailed(shortWords, 1);
  assert(
    'TSV edge: fewer than four lines yields columnCount 1 with confidence 0',
    shortDetailed.columnCount === 1 &&
      shortDetailed.columnDetectionConfidence === 0 &&
      shortDetailed.bboxes.length === 2,
    JSON.stringify({
      columnCount: shortDetailed.columnCount,
      confidence: shortDetailed.columnDetectionConfidence,
      bboxes: shortDetailed.bboxes.length
    })
  );

  const degenerateWords: TsvWordSpec[] = [];
  for (let line = 1; line <= 5; line++) {
    degenerateWords.push(
      ...tsvLine(1, line, 40 + (line - 1) * 30, 94, [{ text: 'x', x: 0, width: 10 }])
    );
  }
  const degenerateDetailed = parseTesseractTsvDetailed(buildTsv(degenerateWords), 1);
  assert(
    'TSV edge: zero-position ten-pixel words yield columnCount 1 with confidence 0',
    degenerateDetailed.columnCount === 1 &&
      degenerateDetailed.columnDetectionConfidence === 0 &&
      degenerateDetailed.bboxes.length === 5,
    JSON.stringify({
      columnCount: degenerateDetailed.columnCount,
      confidence: degenerateDetailed.columnDetectionConfidence,
      bboxes: degenerateDetailed.bboxes.length
    })
  );

  assert(
    'detectTextDirection: Arabic sentence is rtl',
    detectTextDirection('الفصل الأول من القانون المالي') === 'rtl',
    detectTextDirection('الفصل الأول من القانون المالي')
  );
  assert(
    'detectTextDirection: French sentence with diacritics is ltr',
    detectTextDirection("Décret du ministère de l'Économie") === 'ltr',
    detectTextDirection("Décret du ministère de l'Économie")
  );
  assert(
    'detectTextDirection: bilingual Arabic-dominant text is rtl',
    detectTextDirection('المادة الأولى من القانون المالي Décret') === 'rtl',
    detectTextDirection('المادة الأولى من القانون المالي Décret')
  );
  assert(
    'detectTextDirection: bilingual French-dominant text is ltr',
    detectTextDirection('Ministère de la Santé: وزارة') === 'ltr',
    detectTextDirection('Ministère de la Santé: وزارة')
  );
  assert(
    'detectTextDirection: pure numeric text with rtl fallback returns rtl',
    detectTextDirection('2026 15 04', 'rtl') === 'rtl',
    detectTextDirection('2026 15 04', 'rtl')
  );
  assert(
    'detectTextDirection: neutral punctuation text with ltr fallback returns ltr',
    detectTextDirection('2026 / 15 / 04', 'ltr') === 'ltr',
    detectTextDirection('2026 / 15 / 04', 'ltr')
  );
}

// ===========================================================================
// 6. ENOENT, missing tessdata and runtime extractor errors
// ===========================================================================

const tessdataMessage =
  'Command failed: tesseract input.png stdout -l ara --psm 4 tsv\n' +
  'Error opening data file /usr/share/tessdata/ara.traineddata\n' +
  'Please make sure the TESSDATA_PREFIX environment variable is set to your tessdata directory.';

{
  const enoent = Object.assign(new Error('spawn tesseract ENOENT'), { code: 'ENOENT' });
  const classifiedEnoent = classifyExecError(enoent);
  assert(
    'classifyExecError: ENOENT maps to ocr-unavailable',
    classifiedEnoent.flag === 'ocr-unavailable' &&
      typeof classifiedEnoent.version === 'string' &&
      typeof classifiedEnoent.error === 'string' &&
      classifiedEnoent.error.length > 0,
    JSON.stringify(classifiedEnoent)
  );

  const tessdataError = Object.assign(new Error(tessdataMessage), {
    code: 1,
    stderr:
      'Error opening data file /usr/share/tessdata/ara.traineddata\n' +
      'Please make sure the TESSDATA_PREFIX environment variable is set to your tessdata directory.'
  });
  const classifiedTessdata = classifyExecError(tessdataError);
  assert(
    'classifyExecError: missing traineddata maps to ocr-unavailable',
    classifiedTessdata.flag === 'ocr-unavailable',
    JSON.stringify(classifiedTessdata)
  );

  const runtimeError = Object.assign(
    new Error('Command failed: tesseract input.png stdout -l eng --psm 4 tsv\nImage read failed'),
    { code: 1, stderr: 'Image read failed' }
  );
  const classifiedRuntime = classifyExecError(runtimeError);
  assert(
    'classifyExecError: runtime exit failure maps to extractor-error',
    classifiedRuntime.flag === 'extractor-error',
    JSON.stringify(classifiedRuntime)
  );

  const eaccesError = Object.assign(new Error('spawn tesseract EACCES'), { code: 'EACCES' });
  const classifiedEacces = classifyExecError(eaccesError);
  assert(
    'classifyExecError: EACCES maps to extractor-error',
    classifiedEacces.flag === 'extractor-error',
    JSON.stringify(classifiedEacces)
  );
}

{
  const work = mkdtempSync(join(tmpdir(), 'deepepisteme-capture-ocr-errors-'));
  try {
    const storeDir = join(work, 'captures');

    const enoentExec: ExecFileImpl = async () => {
      const error = new Error('spawn tesseract ENOENT') as NodeJS.ErrnoException;
      error.code = 'ENOENT';
      throw error;
    };
    const enoentMock = mockFetch((requested) =>
      bytesResponse(fakePng('ocr-enoent'), { contentType: 'image/png', url: requested })
    );
    const enoentResult = await captureSource(
      { id: 'ocr-enoent', url: 'https://example.test/ocr-enoent.png' },
      {
        ...offlineOptions(storeDir, enoentMock.fetchImpl),
        ocr: { enabled: true, lang: 'eng' },
        execFileImpl: enoentExec
      }
    );
    assert(
      'capture OCR errors: ENOENT yields ocr-unavailable and unreadable status',
      enoentResult.status === 'unreadable' &&
        enoentResult.quality?.qualityFloorPassed === false &&
        enoentResult.quality?.flag === 'ocr-unavailable' &&
        enoentResult.flag === 'ocr-unavailable',
      JSON.stringify(enoentResult)
    );
    if (enoentResult.sha256 !== null) {
      const verified = verifySpanInCapture(storeDir, enoentResult.sha256, 'anything');
      assert(
        'capture OCR errors: ocr-unavailable capture verifies as unreadable',
        verified.verified === false && verified.status === 'unreadable',
        JSON.stringify(verified)
      );
    } else {
      assert('capture OCR errors: ocr-unavailable capture verifies as unreadable', false, 'missing sha256');
    }

    const tessdataExec: ExecFileImpl = async () => {
      throw Object.assign(new Error(tessdataMessage), {
        code: 1,
        stderr: 'Error opening data file /usr/share/tessdata/ara.traineddata'
      });
    };
    const tessdataMock = mockFetch((requested) =>
      bytesResponse(fakePng('ocr-tessdata'), { contentType: 'image/png', url: requested })
    );
    const tessdataResult = await captureSource(
      { id: 'ocr-tessdata', url: 'https://example.test/ocr-tessdata.png' },
      {
        ...offlineOptions(storeDir, tessdataMock.fetchImpl),
        ocr: { enabled: true, lang: 'ara' },
        execFileImpl: tessdataExec
      }
    );
    assert(
      'capture OCR errors: missing ara.traineddata yields ocr-unavailable and unreadable',
      tessdataResult.status === 'unreadable' &&
        tessdataResult.quality?.qualityFloorPassed === false &&
        tessdataResult.quality?.flag === 'ocr-unavailable' &&
        tessdataResult.flag === 'ocr-unavailable',
      JSON.stringify(tessdataResult)
    );

    for (const variant of [
      {
        id: 'ocr-runtime',
        label: 'runtime exit 1 Image read failed',
        error: Object.assign(new Error('Command failed: tesseract\nImage read failed'), {
          code: 1,
          stderr: 'Image read failed'
        })
      },
      {
        id: 'ocr-eacces',
        label: 'EACCES spawn failure',
        error: Object.assign(new Error('spawn tesseract EACCES'), { code: 'EACCES' })
      }
    ]) {
      const runtimeExec: ExecFileImpl = async () => {
        throw variant.error;
      };
      const runtimeMock = mockFetch((requested) =>
        bytesResponse(fakePng(variant.id), { contentType: 'image/png', url: requested })
      );
      const runtimeResult = await captureSource(
        { id: variant.id, url: `https://example.test/${variant.id}.png` },
        {
          ...offlineOptions(storeDir, runtimeMock.fetchImpl),
          ocr: { enabled: true, lang: 'eng' },
          execFileImpl: runtimeExec
        }
      );
      assert(
        `capture OCR errors: ${variant.label} yields extractor-error and unreadable status`,
        runtimeResult.status === 'unreadable' &&
          runtimeResult.quality?.qualityFloorPassed === false &&
          runtimeResult.quality?.flag === 'extractor-error' &&
          runtimeResult.flag === 'extractor-error',
        JSON.stringify(runtimeResult)
      );
    }

    const calls: ExecCall[] = [];
    const zeroPngExec: ExecFileImpl = async (file, args) => {
      calls.push({ file, args: [...args] });
      const base = baseNameOf(file);
      if (base.includes('pdftotext')) return { stdout: '', stderr: '' };
      if (base.includes('pdftoppm')) return { stdout: '', stderr: '' };
      if (isTesseractCall({ file, args })) {
        throw new Error('tesseract must not run when pdftoppm renders no pages');
      }
      throw new Error(`unexpected exec call: ${file} ${args.join(' ')}`);
    };
    const zeroPngMock = mockFetch((requested) =>
      bytesResponse(fakePdf('no-rendered-pages'), {
        contentType: 'application/pdf',
        url: requested
      })
    );
    const zeroPngResult = await captureSource(
      { id: 'pdf-no-pngs', url: 'https://example.test/no-pages.pdf' },
      {
        ...offlineOptions(storeDir, zeroPngMock.fetchImpl),
        ocr: { enabled: true, lang: 'eng' },
        execFileImpl: zeroPngExec
      }
    );
    const pdftoppmCalled = calls.some((call) => baseNameOf(call.file).includes('pdftoppm'));
    const tesseractCalled = calls.some((call) => isTesseractCall(call));
    assert(
      'capture OCR errors: pdftoppm rendering zero PNGs yields extractor-error',
      zeroPngResult.status === 'unreadable' &&
        zeroPngResult.quality?.qualityFloorPassed === false &&
        zeroPngResult.quality?.flag === 'extractor-error' &&
        zeroPngResult.flag === 'extractor-error' &&
        pdftoppmCalled &&
        !tesseractCalled,
      JSON.stringify({ result: zeroPngResult, calls })
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// ===========================================================================
// 7. Hard quality floor without vision fallback
// ===========================================================================

{
  const work = mkdtempSync(join(tmpdir(), 'deepepisteme-capture-quality-floor-'));
  try {
    const storeDir = join(work, 'captures');

    const lowConfTsv = buildTsv(
      tsvLine(1, 1, 40, 45, [
        { text: 'BLURRY', x: 40, width: 90 },
        { text: 'TEXT', x: 140, width: 70, conf: 55 }
      ])
    );
    const lowConfMock = mockFetch((requested) =>
      bytesResponse(fakePng('floor-low-conf'), { contentType: 'image/png', url: requested })
    );
    const lowConfResult = await captureSource(
      { id: 'floor-low-conf', url: 'https://example.test/floor-low-conf.png' },
      {
        ...offlineOptions(storeDir, lowConfMock.fetchImpl),
        ocr: { enabled: true, lang: 'eng' },
        execFileImpl: tesseractExec([], () => lowConfTsv)
      }
    );
    const lowConfMeta = onDiskMeta(lowConfResult.dir);
    const lowConfQuality = lowConfResult.quality;
    assert(
      'quality floor: OCR confidence below 80 fails with low-quality-text without vision fallback',
      lowConfResult.status === 'unreadable' &&
        lowConfQuality !== null &&
        lowConfQuality.qualityFloorPassed === false &&
        lowConfQuality.flag === 'low-quality-text' &&
        lowConfQuality.ocrMeanConfidence !== null &&
        lowConfQuality.ocrMeanConfidence < MIN_OCR_MEAN_CONFIDENCE &&
        lowConfResult.meta?.visionFallback === undefined &&
        lowConfMeta !== null &&
        lowConfMeta.visionFallback === undefined &&
        provenanceOf(lowConfMeta) === undefined,
      JSON.stringify({ result: lowConfResult, meta: lowConfMeta })
    );
    if (lowConfResult.sha256 !== null) {
      const verified = verifySpanInCapture(storeDir, lowConfResult.sha256, 'BLURRY');
      assert(
        'quality floor: low-confidence OCR capture verifies as unreadable, never mismatch',
        verified.verified === false && verified.status === 'unreadable',
        JSON.stringify(verified)
      );
    } else {
      assert('quality floor: low-confidence OCR capture verifies as unreadable, never mismatch', false, 'missing sha256');
    }

    const damagedTsv = buildTsv(
      tsvLine(1, 1, 40, 95, [
        { text: 'Damaged', x: 40, width: 90 },
        { text: '\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD', x: 140, width: 90 }
      ])
    );
    const damagedMock = mockFetch((requested) =>
      bytesResponse(fakePng('floor-unreadable'), { contentType: 'image/png', url: requested })
    );
    const damagedResult = await captureSource(
      { id: 'floor-unreadable', url: 'https://example.test/floor-unreadable.png' },
      {
        ...offlineOptions(storeDir, damagedMock.fetchImpl),
        ocr: { enabled: true, lang: 'eng' },
        execFileImpl: tesseractExec([], () => damagedTsv)
      }
    );
    const damagedMeta = onDiskMeta(damagedResult.dir);
    const damagedQuality = damagedResult.quality;
    assert(
      'quality floor: unreadable ratio above 0.05 fails with low-quality-text without vision fallback',
      damagedResult.status === 'unreadable' &&
        damagedQuality !== null &&
        damagedQuality.qualityFloorPassed === false &&
        damagedQuality.flag === 'low-quality-text' &&
        damagedQuality.unreadableRatio > 0.05 &&
        damagedResult.meta?.visionFallback === undefined &&
        damagedMeta !== null &&
        damagedMeta.visionFallback === undefined,
      JSON.stringify({ result: damagedResult, meta: damagedMeta })
    );
    if (damagedResult.sha256 !== null) {
      const verified = verifySpanInCapture(storeDir, damagedResult.sha256, 'Damaged');
      assert(
        'quality floor: unreadable OCR capture verifies as unreadable, never not-stated',
        verified.verified === false && verified.status === 'unreadable',
        JSON.stringify(verified)
      );
    } else {
      assert('quality floor: unreadable OCR capture verifies as unreadable, never not-stated', false, 'missing sha256');
    }

    const emptyTsv = TSV_HEADER + '\n';
    const emptyMock = mockFetch((requested) =>
      bytesResponse(fakePng('floor-empty'), { contentType: 'image/png', url: requested })
    );
    const emptyResult = await captureSource(
      { id: 'floor-empty', url: 'https://example.test/floor-empty.png' },
      {
        ...offlineOptions(storeDir, emptyMock.fetchImpl),
        ocr: { enabled: true, lang: 'eng' },
        execFileImpl: tesseractExec([], () => emptyTsv)
      }
    );
    const emptyMeta = onDiskMeta(emptyResult.dir);
    assert(
      'quality floor: empty OCR text fails with low-quality-text without vision fallback',
      emptyResult.status === 'unreadable' &&
        emptyResult.quality?.qualityFloorPassed === false &&
        emptyResult.quality?.flag === 'low-quality-text' &&
        emptyResult.meta?.visionFallback === undefined &&
        emptyMeta !== null &&
        emptyMeta.visionFallback === undefined,
      JSON.stringify({ result: emptyResult, meta: emptyMeta })
    );
    if (emptyResult.sha256 !== null) {
      const verified = verifySpanInCapture(storeDir, emptyResult.sha256, 'anything');
      assert(
        'quality floor: empty OCR capture verifies as unreadable',
        verified.verified === false && verified.status === 'unreadable',
        JSON.stringify(verified)
      );
    } else {
      assert('quality floor: empty OCR capture verifies as unreadable', false, 'missing sha256');
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// ===========================================================================
// 8. Optional VisionFallbackAdapter
// ===========================================================================

{
  // 2-page scanned PDF: page 1 OCR passes (92), page 2 OCR fails (54).
  const work = mkdtempSync(join(tmpdir(), 'deepepisteme-capture-vision-pdf-'));
  try {
    const storeDir = join(work, 'captures');
    const execCalls: ExecCall[] = [];
    const visionCalls: VisionCall[] = [];
    const page1Tsv = buildTsv(
      tsvLine(1, 1, 40, 92, [
        { text: 'ALPHA', x: 40, width: 80 },
        { text: 'PAGE', x: 130, width: 60 },
        { text: 'ONE', x: 200, width: 60 }
      ])
    );
    const page2Tsv = buildTsv(
      tsvLine(1, 1, 40, 54, [
        { text: 'BLURRY', x: 40, width: 80 },
        { text: 'SCAN', x: 130, width: 60 }
      ])
    );
    const execFileImpl: ExecFileImpl = async (file, args) => {
      execCalls.push({ file, args: [...args] });
      const base = baseNameOf(file);
      if (base.includes('pdftotext')) return { stdout: '', stderr: '' };
      if (base.includes('pdftoppm')) {
        pdftoppmRenderPages(args, [1, 2], fakePng('pdf-rendered'));
        return { stdout: '', stderr: '' };
      }
      if (isTesseractCall({ file, args })) {
        const inputPath = args.find((arg) => /\.png$/i.test(arg)) ?? '';
        const matched = /(?:^|[-_/])(\d+)\.png$/i.exec(inputPath);
        const page = matched?.[1] !== undefined ? Number(matched[1]) : 1;
        return { stdout: page === 2 ? page2Tsv : page1Tsv, stderr: '' };
      }
      throw new Error(`unexpected exec call: ${file} ${args.join(' ')}`);
    };
    const adapter: VisionFallbackAdapter = {
      extractPage: async (input) => {
        visionCalls.push({
          page: input.page,
          mimeType: input.mimeType,
          lang: input.lang,
          byteLength: input.imageBytes.byteLength
        });
        return {
          text: 'VISION RECOVERED PAGE TWO',
          modelId: 'mock-vision-1',
          promptHash: 'sha256:vision-test-hash'
        };
      }
    };
    const mock = mockFetch((requested) =>
      bytesResponse(fakePdf('two-page-scan'), { contentType: 'application/pdf', url: requested })
    );
    const result = await captureSource(
      { id: 'pdf-vision', url: 'https://example.test/scan-two.pdf' },
      {
        ...offlineOptions(storeDir, mock.fetchImpl),
        ocr: { enabled: true, lang: 'ara+fra' },
        visionFallback: adapter,
        execFileImpl
      }
    );

    assert(
      'vision fallback PDF: adapter is called only for the failing page 2 with full input',
      visionCalls.length === 1 &&
        visionCalls[0]?.page === 2 &&
        visionCalls[0]?.mimeType === 'image/png' &&
        visionCalls[0]?.lang === 'ara+fra' &&
        (visionCalls[0]?.byteLength ?? 0) > 0,
      JSON.stringify(visionCalls)
    );
    assert(
      'vision fallback PDF: capture passes floor with tesseract+vision extractor',
      result.status === 'captured' &&
        result.sha256 !== null &&
        result.quality?.qualityFloorPassed === true &&
        result.quality?.flag === undefined &&
        result.meta?.extractor === 'tesseract+vision',
      JSON.stringify({
        status: result.status,
        extractor: result.meta?.extractor,
        quality: result.quality
      })
    );

    const meta = onDiskMeta(result.dir);
    const provenance = provenanceOf(meta);
    assert(
      'vision fallback PDF: meta records provenance for page 2 only',
      provenance !== undefined &&
        provenance.used === true &&
        provenance.modelId === 'mock-vision-1' &&
        provenance.promptHash === 'sha256:vision-test-hash' &&
        sameJson(provenance.pages, [2]) &&
        provenance.originalOcrConfidence === 54 &&
        provenance.pageOriginalOcrConfidence !== undefined &&
        Object.keys(provenance.pageOriginalOcrConfidence).length === 1 &&
        provenance.pageOriginalOcrConfidence['2'] === 54,
      JSON.stringify(provenance)
    );
    assert(
      'vision fallback PDF: result.meta carries the same provenance as meta.json',
      result.meta !== null &&
        provenanceOf(result.meta) !== undefined &&
        sameJson(provenanceOf(result.meta), provenance),
      JSON.stringify({ resultMeta: result.meta?.visionFallback, disk: provenance })
    );

    const pageOneVerify = verifySpanInCapture(storeDir, result.sha256 ?? '', 'ALPHA PAGE ONE', {
      page: 1
    });
    const pageTwoVerify = verifySpanInCapture(
      storeDir,
      result.sha256 ?? '',
      'VISION RECOVERED PAGE TWO',
      { page: 2 }
    );
    assert(
      'vision fallback PDF: page 1 deterministic OCR quote verifies with page 1 locator',
      pageOneVerify.verified === true &&
        pageOneVerify.status === 'matched' &&
        pageOneVerify.page === 1 &&
        pageOneVerify.pageEnd === 1 &&
        pageOneVerify.matchedText === 'ALPHA PAGE ONE',
      JSON.stringify(pageOneVerify)
    );
    assert(
      'vision fallback PDF: page 2 vision-recovered quote verifies with page 2 locator',
      pageTwoVerify.verified === true &&
        pageTwoVerify.status === 'matched' &&
        pageTwoVerify.page === 2 &&
        pageTwoVerify.pageEnd === 2 &&
        pageTwoVerify.matchedText === 'VISION RECOVERED PAGE TWO',
      JSON.stringify(pageTwoVerify)
    );
    const tesseractCalls = execCalls.filter((call) => isTesseractCall(call));
    assert(
      'vision fallback PDF: tesseract receives -l ara+fra for both pages',
      tesseractCalls.length === 2 && tesseractCalls.every((call) => langArgOf(call) === 'ara+fra'),
      JSON.stringify(tesseractCalls)
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

{
  // Single image where OCR passes: adapter is never called and provenance is absent.
  const work = mkdtempSync(join(tmpdir(), 'deepepisteme-capture-vision-unused-'));
  try {
    const storeDir = join(work, 'captures');
    const visionCalls: VisionCall[] = [];
    const adapter: VisionFallbackAdapter = {
      extractPage: async (input) => {
        visionCalls.push({
          page: input.page,
          mimeType: input.mimeType,
          lang: input.lang,
          byteLength: input.imageBytes.byteLength
        });
        throw new Error('vision adapter must not be called when OCR passes');
      }
    };
    const clearTsv = buildTsv(
      tsvLine(1, 1, 40, 95, [
        { text: 'CLEAR', x: 40, width: 80 },
        { text: 'TEXT', x: 130, width: 60 }
      ])
    );
    const mock = mockFetch((requested) =>
      bytesResponse(fakePng('vision-unused'), { contentType: 'image/png', url: requested })
    );
    const result = await captureSource(
      { id: 'image-vision-unused', url: 'https://example.test/clear.png' },
      {
        ...offlineOptions(storeDir, mock.fetchImpl),
        ocr: { enabled: true, lang: 'eng' },
        visionFallback: adapter,
        execFileImpl: tesseractExec([], () => clearTsv)
      }
    );
    const meta = onDiskMeta(result.dir);
    assert(
      'vision fallback image: passing OCR never calls the adapter',
      visionCalls.length === 0 && result.status === 'captured',
      JSON.stringify({ visionCalls, status: result.status })
    );
    assert(
      'vision fallback image: meta.visionFallback is absent when OCR passes',
      result.meta?.visionFallback === undefined &&
        meta !== null &&
        meta.visionFallback === undefined &&
        !Object.prototype.hasOwnProperty.call(meta, 'visionFallback') &&
        result.meta?.extractor === 'tesseract' &&
        meta.extractor === 'tesseract',
      JSON.stringify({ resultMeta: result.meta, disk: meta })
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

{
  // Single image where OCR fails and vision returns blocks with bboxes.
  const work = mkdtempSync(join(tmpdir(), 'deepepisteme-capture-vision-blocks-'));
  try {
    const storeDir = join(work, 'captures');
    const visionCalls: VisionCall[] = [];
    const lowTsv = buildTsv(
      tsvLine(1, 1, 40, 48, [
        { text: 'FAINT', x: 40, width: 80 },
        { text: 'WORDS', x: 130, width: 70 }
      ])
    );
    const visionBlocks: unknown = [
      {
        text: 'RECOVERED LINE ONE',
        line: 1,
        x: 40,
        y: 100,
        left: 40,
        top: 100,
        width: 300,
        height: 20,
        confidence: 88,
        direction: 'ltr',
        bbox: {
          page: 1,
          line: 1,
          x: 40,
          y: 100,
          width: 300,
          height: 20,
          confidence: 88,
          direction: 'ltr'
        }
      },
      {
        text: 'RECOVERED LINE TWO',
        line: 2,
        x: 40,
        y: 130,
        left: 40,
        top: 130,
        width: 280,
        height: 20,
        confidence: 87,
        direction: 'ltr',
        bbox: {
          page: 1,
          line: 2,
          x: 40,
          y: 130,
          width: 280,
          height: 20,
          confidence: 87,
          direction: 'ltr'
        }
      }
    ];
    const adapter: VisionFallbackAdapter = {
      extractPage: async (input) => {
        visionCalls.push({
          page: input.page,
          mimeType: input.mimeType,
          lang: input.lang,
          byteLength: input.imageBytes.byteLength
        });
        return {
          text: 'RECOVERED LINE ONE\nRECOVERED LINE TWO',
          blocks: visionBlocks as never,
          modelId: 'mock-vision-blocks',
          promptHash: 'sha256:vision-blocks-hash'
        };
      }
    };
    const mock = mockFetch((requested) =>
      bytesResponse(fakePng('vision-blocks'), { contentType: 'image/png', url: requested })
    );
    const result = await captureSource(
      { id: 'image-vision-blocks', url: 'https://example.test/blurred.png' },
      {
        ...offlineOptions(storeDir, mock.fetchImpl),
        ocr: { enabled: true, lang: 'fra' },
        visionFallback: adapter,
        execFileImpl: tesseractExec([], () => lowTsv)
      }
    );
    assert(
      'vision fallback blocks: adapter called once with image bytes, png mime and lang',
      visionCalls.length === 1 &&
        visionCalls[0]?.page === 1 &&
        visionCalls[0]?.mimeType === 'image/png' &&
        visionCalls[0]?.lang === 'fra' &&
        (visionCalls[0]?.byteLength ?? 0) > 0,
      JSON.stringify(visionCalls)
    );
    const provenance = provenanceOf(result.meta);
    assert(
      'vision fallback blocks: image is recovered with tesseract+vision and provenance',
      result.status === 'captured' &&
        result.quality?.qualityFloorPassed === true &&
        result.meta?.extractor === 'tesseract+vision' &&
        provenance !== undefined &&
        provenance.used === true &&
        provenance.modelId === 'mock-vision-blocks' &&
        provenance.promptHash === 'sha256:vision-blocks-hash' &&
        sameJson(provenance.pages, [1]) &&
        provenance.originalOcrConfidence === 48,
      JSON.stringify({ result: { status: result.status, quality: result.quality }, provenance })
    );

    const dir = result.dir ?? '';
    const text = dir.length > 0 ? readFileSync(join(dir, 'text.txt'), 'utf8') : '';
    const offsets =
      dir.length > 0
        ? (JSON.parse(readFileSync(join(dir, 'offsets.json'), 'utf8')) as CaptureOffsets)
        : null;
    assert(
      'vision fallback blocks: recovered text is stored',
      text.includes('RECOVERED LINE ONE') && text.includes('RECOVERED LINE TWO'),
      JSON.stringify(text)
    );
    const bboxes = offsets?.bboxes ?? [];
    assert(
      'vision fallback blocks: offsets carry line and page bboxes from vision blocks',
      offsets !== null &&
        bboxes.length >= 2 &&
        offsets.lines.length === 2 &&
        offsets.lines.every((line, index) => {
          const lineBbox = line.bbox;
          return (
            lineBbox !== undefined &&
            lineBbox.page === 1 &&
            lineBbox.x === 40 &&
            lineBbox.line === index + 1 &&
            sameJson(lineBbox, bboxes[index])
          );
        }) &&
        bboxes[0]?.y === 100 &&
        bboxes[0]?.width === 300 &&
        bboxes[0]?.height === 20 &&
        bboxes[1]?.y === 130 &&
        bboxes[1]?.width === 280 &&
        bboxes[1]?.height === 20,
      JSON.stringify({ bboxes, lines: offsets?.lines })
    );

    const verified = verifySpanInCapture(
      storeDir,
      result.sha256 ?? '',
      'RECOVERED LINE TWO'
    );
    const verifiedLineBbox =
      offsets !== null && verified.startLine !== null
        ? offsets.lines[verified.startLine - 1]?.bbox
        : undefined;
    assert(
      'vision fallback blocks: recovered quote verifies with line and bbox locators',
      verified.verified === true &&
        verified.status === 'matched' &&
        verified.startLine === 2 &&
        verified.endLine === 2 &&
        verified.matchedText === 'RECOVERED LINE TWO' &&
        verifiedLineBbox !== undefined &&
        verifiedLineBbox.page === 1 &&
        verifiedLineBbox.line === 2 &&
        verifiedLineBbox.y === 130,
      JSON.stringify({ verified, verifiedLineBbox })
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

{
  // Single image where OCR fails and vision returns empty or garbled text:
  // the hard quality floor still fails.
  const work = mkdtempSync(join(tmpdir(), 'deepepisteme-capture-vision-bad-'));
  try {
    const storeDir = join(work, 'captures');
    const lowTsv = buildTsv(
      tsvLine(1, 1, 40, 46, [
        { text: 'GARBLED', x: 40, width: 90 },
        { text: 'SCAN', x: 140, width: 60 }
      ])
    );
    const cases: Array<{ id: string; text: string }> = [
      { id: 'vision-empty', text: '' },
      { id: 'vision-garbled', text: '\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD' }
    ];
    for (const item of cases) {
      const visionCalls: VisionCall[] = [];
      const adapter: VisionFallbackAdapter = {
        extractPage: async (input) => {
          visionCalls.push({
            page: input.page,
            mimeType: input.mimeType,
            lang: input.lang,
            byteLength: input.imageBytes.byteLength
          });
          return { text: item.text, modelId: 'mock-vision-bad', promptHash: 'sha256:vision-bad' };
        }
      };
      const mock = mockFetch((requested) =>
        bytesResponse(fakePng(item.id), { contentType: 'image/png', url: requested })
      );
      const result = await captureSource(
        { id: item.id, url: `https://example.test/${item.id}.png` },
        {
          ...offlineOptions(storeDir, mock.fetchImpl),
          ocr: { enabled: true, lang: 'eng' },
          visionFallback: adapter,
          execFileImpl: tesseractExec([], () => lowTsv)
        }
      );
      assert(
        `vision fallback image: ${item.id} still fails the hard quality floor with low-quality-text`,
        visionCalls.length === 1 &&
          result.status === 'unreadable' &&
          result.quality?.qualityFloorPassed === false &&
          result.quality?.flag === 'low-quality-text' &&
          result.flag === 'low-quality-text',
        JSON.stringify({ result, visionCalls })
      );
      if (result.sha256 !== null) {
        const verified = verifySpanInCapture(storeDir, result.sha256, 'GARBLED');
        assert(
          `vision fallback image: ${item.id} capture verifies as unreadable`,
          verified.verified === false && verified.status === 'unreadable',
          JSON.stringify(verified)
        );
      } else {
        assert(`vision fallback image: ${item.id} capture verifies as unreadable`, false, 'missing sha256');
      }
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

{
  // Single image where OCR fails and vision adapter throws: remains
  // unreadable with low-quality-text and populated result.error.
  const work = mkdtempSync(join(tmpdir(), 'deepepisteme-capture-vision-throw-'));
  try {
    const storeDir = join(work, 'captures');
    let attempted = false;
    const adapter: VisionFallbackAdapter = {
      extractPage: async () => {
        attempted = true;
        throw new Error('vision backend unavailable');
      }
    };
    const lowTsv = buildTsv(
      tsvLine(1, 1, 40, 44, [
        { text: 'UNREADABLE', x: 40, width: 100 },
        { text: 'PAGE', x: 150, width: 60 }
      ])
    );
    const mock = mockFetch((requested) =>
      bytesResponse(fakePng('vision-throw'), { contentType: 'image/png', url: requested })
    );
    const result = await captureSource(
      { id: 'image-vision-throw', url: 'https://example.test/vision-throw.png' },
      {
        ...offlineOptions(storeDir, mock.fetchImpl),
        ocr: { enabled: true, lang: 'eng' },
        visionFallback: adapter,
        execFileImpl: tesseractExec([], () => lowTsv)
      }
    );
    assert(
      'vision fallback image: adapter throwing leaves unreadable with low-quality-text and error',
      attempted &&
        result.status === 'unreadable' &&
        result.quality?.qualityFloorPassed === false &&
        result.quality?.flag === 'low-quality-text' &&
        typeof result.error === 'string' &&
        result.error.length > 0,
      JSON.stringify(result)
    );
    if (result.sha256 !== null) {
      const verified = verifySpanInCapture(storeDir, result.sha256, 'UNREADABLE');
      assert(
        'vision fallback image: thrown adapter capture verifies as unreadable',
        verified.verified === false && verified.status === 'unreadable',
        JSON.stringify(verified)
      );
    } else {
      assert('vision fallback image: thrown adapter capture verifies as unreadable', false, 'missing sha256');
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

{
  // Single image where tesseract fails with ENOENT: the vision adapter is
  // never called because OCR is unavailable, not merely low quality.
  const work = mkdtempSync(join(tmpdir(), 'deepepisteme-capture-vision-enoent-'));
  try {
    const storeDir = join(work, 'captures');
    const visionCalls: VisionCall[] = [];
    const adapter: VisionFallbackAdapter = {
      extractPage: async (input) => {
        visionCalls.push({
          page: input.page,
          mimeType: input.mimeType,
          lang: input.lang,
          byteLength: input.imageBytes.byteLength
        });
        throw new Error('vision adapter must not be called when tesseract is unavailable');
      }
    };
    const enoentExec: ExecFileImpl = async () => {
      const error = new Error('spawn tesseract ENOENT') as NodeJS.ErrnoException;
      error.code = 'ENOENT';
      throw error;
    };
    const mock = mockFetch((requested) =>
      bytesResponse(fakePng('vision-enoent'), { contentType: 'image/png', url: requested })
    );
    const result = await captureSource(
      { id: 'image-vision-enoent', url: 'https://example.test/vision-enoent.png' },
      {
        ...offlineOptions(storeDir, mock.fetchImpl),
        ocr: { enabled: true, lang: 'eng' },
        visionFallback: adapter,
        execFileImpl: enoentExec
      }
    );
    assert(
      'vision fallback image: tesseract ENOENT never calls the vision adapter',
      visionCalls.length === 0 &&
        result.status === 'unreadable' &&
        result.quality?.qualityFloorPassed === false &&
        result.quality?.flag === 'ocr-unavailable' &&
        result.flag === 'ocr-unavailable',
      JSON.stringify({ result, visionCalls })
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// ===========================================================================
// 9. Structured table extraction
// ===========================================================================

{
  // HTML financial budget table captured with extractTables: true.
  const work = mkdtempSync(join(tmpdir(), 'deepepisteme-capture-tables-html-'));
  try {
    const storeDir = join(work, 'captures');
    const budgetHtml = [
      '<!doctype html>',
      '<html><body><main>',
      '<h1>Budget 2026</h1>',
      '<table data-row-count="3">',
      '  <thead><tr><th>Programme</th><th>Montant</th><th>Évolution</th></tr></thead>',
      '  <tbody>',
      '    <tr><td>Ministère de la Santé</td><td>1 250 000 €</td><td>+3,5 %</td></tr>',
      '    <tr><td>Éducation nationale</td><td>2 400 000 €</td><td>+1,2 %</td></tr>',
      '    <tr><td>Défense</td><td>950 000 €</td><td>-0,8 %</td></tr>',
      '  </tbody>',
      '</table>',
      '</main></body></html>'
    ].join('\n');
    const mock = mockFetch((requested) =>
      bytesResponse(budgetHtml, { contentType: 'text/html; charset=utf-8', url: requested })
    );
    const result = await captureSource(
      { id: 'budget-html', url: 'https://example.test/budget.html' },
      { ...offlineOptions(storeDir, mock.fetchImpl), extractTables: true }
    );
    assert(
      'tables HTML capture: capture succeeds and sets tableCount 1',
      result.status === 'captured' &&
        result.sha256 !== null &&
        result.dir !== null &&
        result.quality?.qualityFloorPassed === true &&
        result.meta?.tableCount === 1 &&
        existsSync(join(result.dir ?? '', 'tables.json')),
      JSON.stringify({ status: result.status, tableCount: result.meta?.tableCount, dir: result.dir })
    );

    if (result.dir !== null) {
      const artifact = JSON.parse(
        readFileSync(join(result.dir, 'tables.json'), 'utf8')
      ) as CaptureTablesArtifact;
      const meta = onDiskMeta(result.dir);
      const table = artifact.tables[0];
      assert(
        'tables HTML capture: tables.json carries schemaVersion, sha256 and one table',
        artifact.schemaVersion === 1 &&
          artifact.sha256 === result.sha256 &&
          artifact.tables.length === 1 &&
          meta !== null &&
          meta.tableCount === 1,
        JSON.stringify({
          schemaVersion: artifact.schemaVersion,
          sha256: artifact.sha256,
          tables: artifact.tables.length,
          metaTableCount: meta?.tableCount
        })
      );

      if (table !== undefined) {
        assert(
          'tables HTML capture: headers, expected row count and 0-based rows match the table',
          typeof table.tableId === 'string' &&
            table.tableId.length > 0 &&
            sameJson(table.headers, ['Programme', 'Montant', 'Évolution']) &&
            table.expectedRowCount === 3 &&
            table.rowCountMatches === true &&
            table.rows.length === 3 &&
            table.rows.every((row, index) => row.rowIndex === index),
          JSON.stringify(table)
        );
        assert(
          'tables HTML capture: row cells preserve French accents and UTF-8 currency',
          sameJson(table.rows[0]?.cells, ['Ministère de la Santé', '1 250 000 €', '+3,5 %']) &&
            sameJson(table.rows[1]?.cells, ['Éducation nationale', '2 400 000 €', '+1,2 %']) &&
            sameJson(table.rows[2]?.cells, ['Défense', '950 000 €', '-0,8 %']),
          JSON.stringify(table.rows)
        );

        const text = readFileSync(join(result.dir, 'text.txt'), 'utf8');
        const textBuf = Buffer.from(text, 'utf8');
        const rowChecks = table.rows.map((row) => {
          const slice = textBuf.subarray(row.startByte, row.endByte).toString('utf8');
          const byBytes = verifySpanInCapture(storeDir, result.sha256 ?? '', slice, {
            startByte: row.startByte,
            endByte: row.endByte
          });
          const byLines = verifySpanInCapture(storeDir, result.sha256 ?? '', slice, {
            startLine: row.lineRange[0],
            endLine: row.lineRange[1]
          });
          return {
            rowIndex: row.rowIndex,
            startByte: row.startByte,
            endByte: row.endByte,
            lineRange: row.lineRange,
            slice,
            bytesOk:
              byBytes.verified === true &&
              byBytes.status === 'matched' &&
              byBytes.startByte === row.startByte &&
              byBytes.endByte === row.endByte &&
              byBytes.startLine === row.lineRange[0] &&
              byBytes.endLine === row.lineRange[1] &&
              byBytes.matchedText === slice,
            linesOk:
              byLines.verified === true &&
              byLines.status === 'matched' &&
              byLines.startLine === row.lineRange[0] &&
              byLines.endLine === row.lineRange[1] &&
              byLines.matchedText === slice,
            containsFirst: slice.includes(row.cells[0] ?? '\u0000'),
            containsLast: slice.includes(row.cells[row.cells.length - 1] ?? '\u0000')
          };
        });
        assert(
          'tables HTML capture: each row span slices text.txt and passes byte and lineRange verification',
          rowChecks.every(
            (check) =>
              check.bytesOk &&
              check.linesOk &&
              check.containsFirst &&
              check.containsLast &&
              check.lineRange[0] <= check.lineRange[1]
          ),
          JSON.stringify(rowChecks)
        );

        const firstRow = table.rows[0];
        if (firstRow !== undefined) {
          const amountQuote = '1 250 000 €';
          const amountByBytes = verifySpanInCapture(storeDir, result.sha256 ?? '', amountQuote, {
            startByte: firstRow.startByte,
            endByte: firstRow.endByte
          });
          const amountByLines = verifySpanInCapture(storeDir, result.sha256 ?? '', amountQuote, {
            startLine: firstRow.lineRange[0],
            endLine: firstRow.lineRange[1]
          });
          const expectedAmountStart = textBuf.indexOf(Buffer.from(amountQuote, 'utf8'));
          assert(
            'tables HTML capture: multi-byte currency cell verifies with exact byte and lineRange locators',
            amountByBytes.status === 'matched' &&
              amountByBytes.verified === true &&
              amountByBytes.startByte === expectedAmountStart &&
              amountByBytes.startByte !== text.indexOf(amountQuote) &&
              amountByBytes.startLine !== null &&
              amountByBytes.startLine >= firstRow.lineRange[0] &&
              amountByBytes.startLine <= firstRow.lineRange[1] &&
              amountByLines.status === 'matched' &&
              amountByLines.verified === true &&
              amountByLines.matchedText === amountQuote,
            JSON.stringify({ amountByBytes, amountByLines, expectedAmountStart })
          );
        }
      } else {
        assert('tables HTML capture: headers, expected row count and 0-based rows match the table', false, 'missing table');
      }
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

{
  // HTML table with mismatched data-row-count.
  const mismatchHtml = [
    '<!doctype html><html><body><main>',
    '<table data-row-count="5">',
    '<thead><tr><th>Nom</th><th>Poste</th></tr></thead>',
    '<tbody>',
    '<tr><td>Aïcha</td><td>Directrice générale</td></tr>',
    '<tr><td>Hatem</td><td>Inspecteur</td></tr>',
    '</tbody></table></main></body></html>'
  ].join('\n');
  const mismatchDoc = extractHtml(mismatchHtml);
  const mismatchTables = extractTablesFromHtml(mismatchHtml, mismatchDoc.text);
  const mismatchTable = mismatchTables[0];
  assert(
    'tables HTML mismatch: data-row-count mismatch sets rowCountMatches false',
    mismatchTables.length === 1 &&
      mismatchTable !== undefined &&
      mismatchTable.expectedRowCount === 5 &&
      mismatchTable.rowCountMatches === false &&
      mismatchTable.rows.length === 2 &&
      sameJson(mismatchTable.headers, ['Nom', 'Poste']) &&
      sameJson(mismatchTable.rows[0]?.cells, ['Aïcha', 'Directrice générale']),
    JSON.stringify(mismatchTables)
  );
  if (mismatchTable !== undefined) {
    const textBuf = Buffer.from(mismatchDoc.text, 'utf8');
    const rowsOk = mismatchTable.rows.every((row) => {
      const slice = textBuf.subarray(row.startByte, row.endByte).toString('utf8');
      return slice.includes(row.cells[0] ?? '\u0000') && slice.includes(row.cells[1] ?? '\u0000');
    });
    assert(
      'tables HTML mismatch: row byte spans still slice the extracted text',
      rowsOk &&
        mismatchTable.rows.every((row) => row.lineRange[0] >= 1 && row.lineRange[0] <= row.lineRange[1]),
      JSON.stringify({ rows: mismatchTable.rows, text: mismatchDoc.text })
    );
  }
}

{
  // Pipe-delimited financial table with Total rows: 3.
  const pipeText = [
    'Budget annexe 2026',
    'Poste | Montant | Variation',
    'Éducation | 1 200 000 € | +4,2 %',
    'Santé | 850 000 € | +2,0 %',
    'Défense | 430 000 € | -1,5 %',
    'Total rows: 3'
  ].join('\n');
  const pipeTables = extractTablesFromText(pipeText);
  const pipeTable = pipeTables[0];
  assert(
    'tables pipe: pipe-delimited financial table is detected with headers and row count',
    pipeTables.length === 1 &&
      pipeTable !== undefined &&
      typeof pipeTable.tableId === 'string' &&
      pipeTable.tableId.length > 0 &&
      sameJson(pipeTable.headers, ['Poste', 'Montant', 'Variation']) &&
      pipeTable.rows.length === 3 &&
      pipeTable.expectedRowCount === 3 &&
      pipeTable.rowCountMatches === true,
    JSON.stringify(pipeTables)
  );
  if (pipeTable !== undefined) {
    const pipeLines = pipeText.split('\n');
    const pipeBuf = Buffer.from(pipeText, 'utf8');
    const rowChecks = pipeTable.rows.map((row, index) => {
      const lineNumber = 3 + index;
      const expectedLine = pipeLines[lineNumber - 1] ?? '';
      const expectedStart = lineStartByte(pipeText, lineNumber);
      const slice = pipeBuf.subarray(row.startByte, row.endByte).toString('utf8');
      return {
        index,
        rowIndex: row.rowIndex,
        slice,
        expectedLine,
        lineRange: row.lineRange,
        startOk: row.startByte === expectedStart,
        endOk: row.endByte === expectedStart + Buffer.byteLength(expectedLine, 'utf8')
      };
    });
    assert(
      'tables pipe: rows are 0-based with exact UTF-8 byte spans and line ranges',
      rowChecks.every(
        (check) =>
          check.rowIndex === check.index &&
          check.slice === check.expectedLine &&
          check.startOk &&
          check.endOk &&
          sameJson(check.lineRange, [3 + check.index, 3 + check.index])
      ),
      JSON.stringify(rowChecks)
    );
    assert(
      'tables pipe: cells preserve accented and currency text',
      sameJson(pipeTable.rows[0]?.cells, ['Éducation', '1 200 000 €', '+4,2 %']) &&
        sameJson(pipeTable.rows[1]?.cells, ['Santé', '850 000 €', '+2,0 %']) &&
        sameJson(pipeTable.rows[2]?.cells, ['Défense', '430 000 €', '-1,5 %']),
      JSON.stringify(pipeTable.rows)
    );
    const lastRowStart = pipeTable.rows[2]?.startByte ?? -1;
    const lastLine = pipeLines[4] ?? '';
    assert(
      'tables pipe: multi-byte rows use UTF-8 byte offsets rather than UTF-16 indices',
      lastRowStart === lineStartByte(pipeText, 5) && lastRowStart > pipeText.indexOf(lastLine),
      `${lastRowStart} vs ${pipeText.indexOf(lastLine)}`
    );
  }
}

{
  // Tab-delimited gazette appointee table with mismatched Expected rows: 5.
  const tabText = [
    'Nominations au Journal Officiel',
    'Nom\tFonction\tDate',
    'Ahmed Ben Salah\tGouverneur\t12 janvier 2026',
    'Leila Trabelsi\tDirectrice générale\t15 janvier 2026',
    'Expected rows: 5'
  ].join('\n');
  const tabTables = extractTablesFromText(tabText);
  const tabTable = tabTables[0];
  assert(
    'tables tab: tab-delimited appointee table reports rowCountMatches false',
    tabTables.length === 1 &&
      tabTable !== undefined &&
      sameJson(tabTable.headers, ['Nom', 'Fonction', 'Date']) &&
      tabTable.rows.length === 2 &&
      tabTable.expectedRowCount === 5 &&
      tabTable.rowCountMatches === false,
    JSON.stringify(tabTables)
  );
  if (tabTable !== undefined) {
    const tabLines = tabText.split('\n');
    const tabBuf = Buffer.from(tabText, 'utf8');
    const rowChecks = tabTable.rows.map((row, index) => {
      const lineNumber = 3 + index;
      const expectedLine = tabLines[lineNumber - 1] ?? '';
      const expectedStart = lineStartByte(tabText, lineNumber);
      const slice = tabBuf.subarray(row.startByte, row.endByte).toString('utf8');
      return {
        index,
        rowIndex: row.rowIndex,
        slice,
        expectedLine,
        startOk: row.startByte === expectedStart,
        endOk: row.endByte === expectedStart + Buffer.byteLength(expectedLine, 'utf8'),
        lineRangeOk: sameJson(row.lineRange, [lineNumber, lineNumber])
      };
    });
    assert(
      'tables tab: rows carry exact UTF-8 spans and accents',
      rowChecks.every(
        (check) =>
          check.rowIndex === check.index &&
          check.slice === check.expectedLine &&
          check.startOk &&
          check.endOk &&
          check.lineRangeOk
      ) &&
        sameJson(tabTable.rows[0]?.cells, ['Ahmed Ben Salah', 'Gouverneur', '12 janvier 2026']) &&
        sameJson(tabTable.rows[1]?.cells, [
          'Leila Trabelsi',
          'Directrice générale',
          '15 janvier 2026'
        ]),
      JSON.stringify({ rowChecks, rows: tabTable.rows })
    );
  }
}

{
  // Multi-space aligned financial table.
  const alignedText = [
    'Programme          Montant        Variation',
    'Éducation          1 200 000 €    +4,2 %',
    'Santé              850 000 €      +2,0 %'
  ].join('\n');
  const alignedTables = extractTablesFromText(alignedText);
  const alignedTable = alignedTables[0];
  assert(
    'tables aligned: multi-space aligned financial table is detected',
    alignedTables.length === 1 &&
      alignedTable !== undefined &&
      sameJson(alignedTable.headers, ['Programme', 'Montant', 'Variation']) &&
      alignedTable.rows.length === 2,
    JSON.stringify(alignedTables)
  );
  if (alignedTable !== undefined) {
    const alignedLines = alignedText.split('\n');
    const alignedBuf = Buffer.from(alignedText, 'utf8');
    const rowChecks = alignedTable.rows.map((row, index) => {
      const lineNumber = 2 + index;
      const expectedLine = alignedLines[lineNumber - 1] ?? '';
      const expectedStart = lineStartByte(alignedText, lineNumber);
      const slice = alignedBuf.subarray(row.startByte, row.endByte).toString('utf8');
      return {
        index,
        rowIndex: row.rowIndex,
        ok:
          row.rowIndex === index &&
          slice === expectedLine &&
          row.startByte === expectedStart &&
          row.endByte === expectedStart + Buffer.byteLength(expectedLine, 'utf8') &&
          sameJson(row.lineRange, [lineNumber, lineNumber])
      };
    });
    const thirdStart = alignedTable.rows[1]?.startByte ?? -1;
    assert(
      'tables aligned: rows expose exact UTF-8 byte spans and line ranges',
      rowChecks.every((check) => check.ok) && thirdStart > alignedText.indexOf(alignedLines[2] ?? ''),
      JSON.stringify({ rowChecks, thirdStart })
    );
    assert(
      'tables aligned: cells split on runs of two or more spaces',
      sameJson(alignedTable.rows[0]?.cells, ['Éducation', '1 200 000 €', '+4,2 %']) &&
        sameJson(alignedTable.rows[1]?.cells, ['Santé', '850 000 €', '+2,0 %']),
      JSON.stringify(alignedTable.rows)
    );
  }
}

{
  // TSV OCR table captured via captureSource with extractTables: true.
  const work = mkdtempSync(join(tmpdir(), 'deepepisteme-capture-tables-tsv-'));
  try {
    const storeDir = join(work, 'captures');
    const tableTsv = buildTsv([
      ...tsvLine(1, 1, 40, 95, [
        { text: 'Programme', x: 40, width: 100 },
        { text: 'Montant', x: 340, width: 90 },
        { text: 'Variation', x: 660, width: 100 }
      ]),
      ...tsvLine(1, 2, 75, 94, [
        { text: 'Éducation', x: 40, width: 110 },
        { text: '1', x: 340, width: 15 },
        { text: '250', x: 365, width: 35 },
        { text: '000', x: 410, width: 35 },
        { text: '€', x: 455, width: 20 },
        { text: '+4,2', x: 660, width: 50 },
        { text: '%', x: 720, width: 20 }
      ]),
      ...tsvLine(1, 3, 110, 94, [
        { text: 'Santé', x: 40, width: 70 },
        { text: '850', x: 340, width: 40 },
        { text: '000', x: 390, width: 35 },
        { text: '€', x: 435, width: 20 },
        { text: '+2,0', x: 660, width: 50 },
        { text: '%', x: 720, width: 20 }
      ]),
      ...tsvLine(1, 4, 145, 93, [
        { text: 'Défense', x: 40, width: 90 },
        { text: '430', x: 340, width: 40 },
        { text: '000', x: 390, width: 35 },
        { text: '€', x: 435, width: 20 },
        { text: '-1,5', x: 660, width: 50 },
        { text: '%', x: 720, width: 20 }
      ])
    ]);
    const expectedTableText = [
      'Programme Montant Variation',
      'Éducation 1 250 000 € +4,2 %',
      'Santé 850 000 € +2,0 %',
      'Défense 430 000 € -1,5 %'
    ].join('\n');
    const parsedTableText = parseTesseractTsvDetailed(tableTsv).text;
    assert(
      'tables TSV: TSV fixture keeps one financial row per line',
      parsedTableText === expectedTableText,
      JSON.stringify(parsedTableText)
    );
    const directTsvTables = extractTablesFromTsv([{ page: 1, tsv: tableTsv }], parsedTableText);
    assert(
      'tables TSV: extractTablesFromTsv detects at least one table with data rows',
      directTsvTables.length >= 1 && directTsvTables.some((table) => table.rows.length >= 2),
      JSON.stringify(directTsvTables)
    );

    const mock = mockFetch((requested) =>
      bytesResponse(fakePng('tables-tsv'), { contentType: 'image/png', url: requested })
    );
    const result = await captureSource(
      { id: 'ocr-table', url: 'https://example.test/budget-table.png' },
      {
        ...offlineOptions(storeDir, mock.fetchImpl),
        ocr: { enabled: true, lang: 'fra' },
        extractTables: true,
        execFileImpl: tesseractExec([], () => tableTsv)
      }
    );
    assert(
      'tables TSV capture: capture succeeds with tables.json and meta.tableCount >= 1',
      result.status === 'captured' &&
        result.sha256 !== null &&
        result.dir !== null &&
        result.quality?.qualityFloorPassed === true &&
        (result.meta?.tableCount ?? 0) >= 1 &&
        existsSync(join(result.dir ?? '', 'tables.json')),
      JSON.stringify({ status: result.status, tableCount: result.meta?.tableCount, dir: result.dir })
    );

    if (result.dir !== null) {
      const artifact = JSON.parse(
        readFileSync(join(result.dir, 'tables.json'), 'utf8')
      ) as CaptureTablesArtifact;
      const meta = onDiskMeta(result.dir);
      const storedText = readFileSync(join(result.dir, 'text.txt'), 'utf8');
      const storedBuf = Buffer.from(storedText, 'utf8');
      assert(
        'tables TSV capture: artifact carries schemaVersion, sha256 and tableCount matches',
        artifact.schemaVersion === 1 &&
          artifact.sha256 === result.sha256 &&
          Array.isArray(artifact.tables) &&
          artifact.tables.length >= 1 &&
          meta !== null &&
          meta.tableCount === artifact.tables.length &&
          meta.tableCount >= 1,
        JSON.stringify({
          schemaVersion: artifact.schemaVersion,
          sha256: artifact.sha256,
          tableCount: meta?.tableCount,
          tables: artifact.tables.length
        })
      );

      const educationRow = findRowContaining(artifact.tables, storedBuf, 'Éducation');
      const healthRow = findRowContaining(artifact.tables, storedBuf, 'Santé');
      assert(
        'tables TSV capture: education and health rows are present on lines 2 and 3',
        educationRow !== undefined &&
          educationRow.lineRange[0] === 2 &&
          educationRow.lineRange[1] === 2 &&
          healthRow !== undefined &&
          healthRow.lineRange[0] === 3 &&
          healthRow.lineRange[1] === 3,
        JSON.stringify({ educationRow, healthRow })
      );

      if (educationRow !== undefined) {
        const byBytes = verifySpanInCapture(storeDir, result.sha256 ?? '', '1 250 000 €', {
          startByte: educationRow.startByte,
          endByte: educationRow.endByte
        });
        const byLines = verifySpanInCapture(storeDir, result.sha256 ?? '', '1 250 000 €', {
          startLine: educationRow.lineRange[0],
          endLine: educationRow.lineRange[1]
        });
        const labelByBytes = verifySpanInCapture(storeDir, result.sha256 ?? '', 'Éducation', {
          startByte: educationRow.startByte,
          endByte: educationRow.endByte
        });
        assert(
          'tables TSV capture: financial row value verifies with row byte and lineRange locators',
          byBytes.status === 'matched' &&
            byBytes.verified === true &&
            byBytes.matchedText === '1 250 000 €' &&
            byBytes.startLine === 2 &&
            byLines.status === 'matched' &&
            byLines.verified === true &&
            byLines.matchedText === '1 250 000 €' &&
            byLines.startLine === 2 &&
            byLines.endLine === 2 &&
            labelByBytes.status === 'matched' &&
            labelByBytes.startLine === 2,
          JSON.stringify({ byBytes, byLines, labelByBytes, educationRow })
        );
      }
      if (healthRow !== undefined) {
        const healthByLines = verifySpanInCapture(storeDir, result.sha256 ?? '', '850 000 €', {
          startLine: healthRow.lineRange[0],
          endLine: healthRow.lineRange[1]
        });
        const healthByBytes = verifySpanInCapture(storeDir, result.sha256 ?? '', '850 000 €', {
          startByte: healthRow.startByte,
          endByte: healthRow.endByte
        });
        assert(
          'tables TSV capture: second financial row value verifies with row locators',
          healthByLines.status === 'matched' &&
            healthByLines.matchedText === '850 000 €' &&
            healthByLines.startLine === 3 &&
            healthByBytes.status === 'matched' &&
            healthByBytes.matchedText === '850 000 €' &&
            healthByBytes.startLine === 3,
          JSON.stringify({ healthByLines, healthByBytes, healthRow })
        );
      }
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// ===========================================================================
// 10. Offline CLI checks for OCR and table flags
// ===========================================================================

{
  const work = mkdtempSync(join(ROOT, '.tmp-capture-cli-flags-'));
  try {
    const depDir = initDeployment(join(work, 'deployment'), {
      template: 'minimal',
      name: 'Capture OCR CLI Flags',
      engineSpecifier: pathToFileURL(join(ROOT, 'src', 'index.ts')).href
    }).dir;

    const badLang = runCli(['capture', depDir, '--ocr-lang', 'invalid!!']);
    const badLangOutput = `${badLang.stdout}${badLang.stderr}`;
    assert(
      'cli flags: --ocr-lang invalid!! exits 2 with an error message',
      badLang.status === 2 &&
        badLangOutput.trim().length > 0 &&
        /ocr|lang|invalid/i.test(badLangOutput),
      `${badLang.status} ${badLangOutput}`
    );

    const injected = runCli(['capture', depDir, '--ocr-lang', '--psm']);
    const injectedOutput = `${injected.stdout}${injected.stderr}`;
    assert(
      'cli flags: --ocr-lang --psm flag injection exits 2',
      injected.status === 2 && injectedOutput.trim().length > 0,
      `${injected.status} ${injectedOutput}`
    );

    const conflict = runCli(['capture', depDir, '--ocr-en', '--ocr-lang', 'ara']);
    const conflictOutput = `${conflict.stdout}${conflict.stderr}`;
    assert(
      'cli flags: --ocr-en together with --ocr-lang exits 2',
      conflict.status === 2 && conflictOutput.trim().length > 0,
      `${conflict.status} ${conflictOutput}`
    );

    const vision = runCli(['capture', depDir, '--vision-fallback']);
    const visionOutput = `${vision.stderr}${vision.stdout}`;
    assert(
      'cli flags: --vision-fallback exits 2 explaining a programmatic adapter is required',
      vision.status === 2 &&
        /vision/i.test(visionOutput) &&
        /programmatic|adapter/i.test(visionOutput),
      `${vision.status} ${visionOutput}`
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

{
  const work = mkdtempSync(join(ROOT, '.tmp-capture-cli-tables-'));
  const html = [
    '<!doctype html><html><body><main>',
    '<h1>Budget local</h1>',
    '<table data-row-count="2">',
    '<thead><tr><th>Programme</th><th>Montant</th></tr></thead>',
    '<tbody>',
    '<tr><td>Ministère de la Santé</td><td>1 250 000 €</td></tr>',
    '<tr><td>Éducation</td><td>800 000 €</td></tr>',
    '</tbody></table></main></body></html>'
  ].join('\n');
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(html);
  });
  try {
    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
    const address = server.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;
    const url = `http://127.0.0.1:${port}/budget`;

    const depDir = initDeployment(join(work, 'deployment'), {
      template: 'minimal',
      name: 'Capture Tables CLI',
      engineSpecifier: pathToFileURL(join(ROOT, 'src', 'index.ts')).href
    }).dir;
    writeFileSync(
      join(depDir, 'data', 'sources.yaml'),
      [
        '- id: local-budget',
        '  title: "Local budget table"',
        '  publisher: "Test Publisher"',
        '  date: "2026-01-15"',
        `  url: ${url}`,
        '  tier: 2',
        '  lang: fr',
        ''
      ].join('\n'),
      'utf8'
    );

    const capturesDir = join(work, 'captures-out');
    const run = await runCliAsync([
      'capture',
      depDir,
      '--tables',
      '--no-wayback',
      '--out',
      capturesDir
    ]);
    assert(
      'cli tables: capture --tables against a local server exits 0',
      run.status === 0,
      `${run.status} ${run.stdout}${run.stderr}`
    );

    const lines = run.stdout
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    let row: Record<string, unknown> = {};
    try {
      row = JSON.parse(lines[0] ?? '{}') as Record<string, unknown>;
    } catch {
      row = {};
    }
    assert(
      'cli tables: JSONL row emits tableCount 1',
      lines.length === 1 &&
        row['id'] === 'local-budget' &&
        row['url'] === url &&
        row['status'] === 'captured' &&
        row['tableCount'] === 1 &&
        typeof row['sha256'] === 'string' &&
        /^[0-9a-f]{64}$/.test(row['sha256'] as string),
      JSON.stringify({ lines, row })
    );

    const sha = typeof row['sha256'] === 'string' ? row['sha256'] : '';
    const captureDir = join(capturesDir, sha);
    const tablesPath = join(captureDir, 'tables.json');
    assert(
      'cli tables: tables.json is written inside the content-addressed capture dir',
      sha.length === 64 && existsSync(tablesPath),
      tablesPath
    );
    if (sha.length === 64 && existsSync(tablesPath)) {
      const artifact = JSON.parse(readFileSync(tablesPath, 'utf8')) as CaptureTablesArtifact;
      const table = artifact.tables[0];
      const text = readFileSync(join(captureDir, 'text.txt'), 'utf8');
      const textBuf = Buffer.from(text, 'utf8');
      const firstRow = table?.rows[0];
      assert(
        'cli tables: tables.json carries one table with exact headers and row count',
        artifact.tables.length === 1 &&
          table !== undefined &&
          sameJson(table.headers, ['Programme', 'Montant']) &&
          table.expectedRowCount === 2 &&
          table.rowCountMatches === true &&
          table.rows.length === 2,
        JSON.stringify(artifact)
      );
      if (firstRow !== undefined) {
        const value = verifySpanInCapture(capturesDir, sha, '1 250 000 €', {
          startByte: firstRow.startByte,
          endByte: firstRow.endByte
        });
        const rowSlice = textBuf.subarray(firstRow.startByte, firstRow.endByte).toString('utf8');
        assert(
          'cli tables: row byte locator verifies the currency cell against the CLI capture',
          value.status === 'matched' &&
            value.matchedText === '1 250 000 €' &&
            rowSlice.includes('Ministère de la Santé'),
          JSON.stringify({ value, rowSlice })
        );
      }
    }
  } finally {
    if (server.listening) {
      server.closeAllConnections();
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
    rmSync(work, { recursive: true, force: true });
  }
}

console.log(`\n  ${passes} passed, ${failures} failed\n`);
if (failures) process.exit(1);
