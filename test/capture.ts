/**
 * test/capture.ts: content-addressed source capture store, offline.
 *
 * Covers the pure extractors (HTML, pdf-basic with and without FlateDecode,
 * Tesseract TSV parsing), the hard quality floor, capture stored bytes and
 * metadata, URL cache and content deduplication, polite fetching, retries,
 * size caps, Wayback fallback, text-layer and OCR PDF paths, mocked OCR
 * confidence handling, span verification with exact UTF-8 byte offsets,
 * the CLI subcommand against a local server, and guarded real-binary smoke
 * tests for tesseract and pdftotext when they are installed.
 */

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { deflateSync } from 'node:zlib';
import { initDeployment } from '../src/ops/init.ts';
import {
  CAPTURE_SCHEMA_VERSION,
  DEFAULT_CACHE_TTL_MS,
  DEFAULT_CAPTURE_USER_AGENT,
  DEFAULT_MAX_BODY_BYTES,
  DEFAULT_OCR_LANG,
  DEFAULT_OCR_PSM,
  MAX_UNREADABLE_RATIO,
  MIN_OCR_MEAN_CONFIDENCE,
  captureSource,
  captureSources,
  computeUnreadableRatio,
  evaluateQuality,
  extractHtml,
  extractPdfBasic,
  mapByteSpanToLocation,
  parseTesseractTsv,
  sha256Hex,
  verifySpanInCapture,
  type CaptureLineOffset,
  type CaptureMeta,
  type CaptureOffsets,
  type CaptureOptions,
  type CaptureQuality,
  type CaptureResult,
  type CaptureSource,
  type ExecFileImpl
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

function byteOffsetOfLine(text: string, lineNumber: number): number {
  if (lineNumber <= 1) return 0;
  const lines = text.split('\n');
  return Buffer.byteLength(lines.slice(0, lineNumber - 1).join('\n') + '\n', 'utf8');
}

// ---------------------------------------------------------------------------
// Mock fetch helpers
// ---------------------------------------------------------------------------

interface MockFetch {
  fetchImpl: typeof fetch;
  calls: string[];
  userAgents: string[];
  accepts: string[];
  countFor(predicate: (url: string) => boolean): number;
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
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>
): MockFetch {
  const calls: string[] = [];
  const userAgents: string[] = [];
  const accepts: string[] = [];
  const fetchImpl = (async (input: unknown, init?: RequestInit) => {
    let url = '';
    if (typeof input === 'string') url = input;
    else if (input instanceof URL) url = input.href;
    else url = String((input as { url?: string }).url ?? input);
    calls.push(url);
    userAgents.push(headerValue(init, 'user-agent'));
    accepts.push(headerValue(init, 'accept'));
    return await handler(url, init);
  }) as unknown as typeof fetch;
  return {
    fetchImpl,
    calls,
    userAgents,
    accepts,
    countFor(predicate) {
      return calls.filter(predicate).length;
    }
  };
}

function bytesResponse(
  body: string | Uint8Array,
  opts: {
    status?: number;
    contentType?: string;
    url?: string;
    headers?: Record<string, string>;
  } = {}
): Response {
  const status = opts.status ?? 200;
  const payload =
    typeof body === 'string' ? new TextEncoder().encode(body) : new Uint8Array(body);
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.contentType !== undefined) headers['content-type'] = opts.contentType;
  const response = new Response(payload, { status, headers });
  if (opts.url !== undefined) {
    Object.defineProperty(response, 'url', { value: opts.url, configurable: true });
  }
  return response;
}

function chunkedResponse(
  chunks: readonly Uint8Array[],
  opts: { status?: number; contentType?: string; url?: string } = {}
): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    }
  });
  const response = new Response(stream, {
    status: opts.status ?? 200,
    headers: { 'content-type': opts.contentType ?? 'text/html; charset=utf-8' }
  });
  if (opts.url !== undefined) {
    Object.defineProperty(response, 'url', { value: opts.url, configurable: true });
  }
  return response;
}

// ---------------------------------------------------------------------------
// Tesseract TSV fixture helpers
// ---------------------------------------------------------------------------

const TSV_HEADER =
  'level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext';

interface TsvWord {
  page?: number;
  line?: number;
  word: number;
  conf: number;
  text: string;
}

function tsvForWords(rows: readonly TsvWord[]): string {
  const lines = [TSV_HEADER];
  for (const row of rows) {
    lines.push(
      [
        5,
        row.page ?? 1,
        1,
        1,
        row.line ?? 1,
        row.word,
        0,
        0,
        10,
        10,
        row.conf,
        row.text
      ].join('\t')
    );
  }
  return lines.join('\n') + '\n';
}

// ---------------------------------------------------------------------------
// Minimal PDF builder (uncompressed and FlateDecode streams)
// ---------------------------------------------------------------------------

function escapePdfText(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

function buildPdf(pages: readonly string[], compress: boolean): Uint8Array {
  const chunks: Buffer[] = [];
  let offset = 0;
  const push = (part: Buffer | string): void => {
    const buf = typeof part === 'string' ? Buffer.from(part, 'latin1') : part;
    chunks.push(buf);
    offset += buf.length;
  };
  const objectOffsets: number[] = [];
  const startObject = (n: number): void => {
    objectOffsets[n] = offset;
    push(`${n} 0 obj\n`);
  };

  push('%PDF-1.4\n');

  startObject(1);
  push('<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');

  const kids = pages.map((_, i) => `${3 + i * 2} 0 R`).join(' ');
  startObject(2);
  push(`<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>\nendobj\n`);

  const fontObject = 3 + pages.length * 2;
  pages.forEach((pageText, i) => {
    const pageObject = 3 + i * 2;
    const contentObject = pageObject + 1;
    startObject(pageObject);
    push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] ` +
        `/Resources << /Font << /F1 ${fontObject} 0 R >> >> /Contents ${contentObject} 0 R >>\nendobj\n`
    );

    const textLines = pageText.split('\n');
    const ops = ['BT', '/F1 12 Tf', '72 720 Td'];
    textLines.forEach((line, index) => {
      if (index > 0) ops.push('0 -18 Td');
      ops.push(`(${escapePdfText(line)}) Tj`);
    });
    ops.push('ET');
    const content = ops.join('\n') + '\n';
    const raw = Buffer.from(content, 'latin1');
    const data = compress ? deflateSync(raw) : raw;

    startObject(contentObject);
    push(`<< /Length ${data.length}${compress ? ' /Filter /FlateDecode' : ''} >>\nstream\n`);
    push(data);
    push('\nendstream\nendobj\n');
  });

  startObject(fontObject);
  push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n');

  const xrefOffset = offset;
  let xref = `xref\n0 ${fontObject + 1}\n0000000000 65535 f \n`;
  for (let n = 1; n <= fontObject; n++) {
    xref += `${String(objectOffsets[n] ?? 0).padStart(10, '0')} 00000 n \n`;
  }
  push(xref);
  push(
    `trailer\n<< /Size ${fontObject + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`
  );

  return new Uint8Array(Buffer.concat(chunks));
}

// ---------------------------------------------------------------------------
// Pure Node PNG renderer for the real-tesseract smoke test
// ---------------------------------------------------------------------------

type Segment = [number, number, number, number];

const PNG_GLYPH_HEIGHT = 64;
const PNG_GLYPH_WIDTH = 40;
const PNG_STROKE_RADIUS = 3.6;

function lineSegments(x1: number, y1: number, x2: number, y2: number): Segment[] {
  return [[x1, y1, x2, y2]];
}

function cubicSegments(
  p0: readonly [number, number],
  c1: readonly [number, number],
  c2: readonly [number, number],
  p1: readonly [number, number],
  steps = 16
): Segment[] {
  const segments: Segment[] = [];
  let prevX = p0[0];
  let prevY = p0[1];
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const mt = 1 - t;
    const x =
      mt * mt * mt * p0[0] +
      3 * mt * mt * t * c1[0] +
      3 * mt * t * t * c2[0] +
      t * t * t * p1[0];
    const y =
      mt * mt * mt * p0[1] +
      3 * mt * mt * t * c1[1] +
      3 * mt * t * t * c2[1] +
      t * t * t * p1[1];
    segments.push([prevX, prevY, x, y]);
    prevX = x;
    prevY = y;
  }
  return segments;
}

function ellipseSegments(
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  startDeg: number,
  endDeg: number,
  steps = 48
): Segment[] {
  const segments: Segment[] = [];
  let prevX = 0;
  let prevY = 0;
  for (let i = 0; i <= steps; i++) {
    const angle = ((startDeg + ((endDeg - startDeg) * i) / steps) * Math.PI) / 180;
    const x = cx + rx * Math.cos(angle);
    const y = cy + ry * Math.sin(angle);
    if (i > 0) segments.push([prevX, prevY, x, y]);
    prevX = x;
    prevY = y;
  }
  return segments;
}

function glyphSegments(ch: string): Segment[] {
  const H = PNG_GLYPH_HEIGHT;
  const W = PNG_GLYPH_WIDTH;
  const R = PNG_STROKE_RADIUS;
  const top = R;
  const bottom = H - R;
  const left = R;
  const right = W - R;
  const midY = H / 2;
  switch (ch) {
    case 'A': {
      const apexX = W / 2;
      return [
        ...lineSegments(left + 1, bottom, apexX - 1.5, top),
        ...lineSegments(apexX + 1.5, top, right - 1, bottom),
        ...lineSegments(left + 9, 45, right - 9, 45)
      ];
    }
    case 'C':
      return ellipseSegments(
        W / 2,
        midY,
        (W - 2 * R) / 2,
        (H - 2 * R) / 2,
        -50,
        -310,
        56
      );
    case 'P':
      return [
        ...lineSegments(left, bottom, left, top),
        ...lineSegments(left, top, 21, top),
        ...cubicSegments([21, top], [33, top], [33, 36], [21, 36]),
        ...lineSegments(21, 36, left, 36)
      ];
    case 'T':
      return [
        ...lineSegments(left, top, right, top),
        ...lineSegments(W / 2, top, W / 2, bottom)
      ];
    case 'U': {
      const curveY = 40;
      const ry = bottom - curveY;
      return [
        ...lineSegments(left, top, left, curveY),
        ...ellipseSegments(W / 2, curveY, (W - 2 * R) / 2, ry, 180, 0, 32),
        ...lineSegments(right, curveY, right, top)
      ];
    }
    case 'R':
      return [
        ...lineSegments(left, bottom, left, top),
        ...lineSegments(left, top, 20, top),
        ...cubicSegments([20, top], [31, top], [31, 31], [20, 31]),
        ...lineSegments(20, 31, left, 31),
        ...lineSegments(22, 31, right, bottom)
      ];
    case 'E':
      return [
        ...lineSegments(left, top, left, bottom),
        ...lineSegments(left, top, right - 3, top),
        ...lineSegments(left, midY, right - 8, midY),
        ...lineSegments(left, bottom, right - 3, bottom)
      ];
    case 'S':
      return [
        ...cubicSegments([33, 12], [28, 1], [9, 1], [6, 13], 16),
        ...cubicSegments([6, 13], [3, 24], [16, 27], [21, 32], 16),
        ...cubicSegments([21, 32], [26, 37], [36, 40], [33, 51], 16),
        ...cubicSegments([33, 51], [29, 63], [9, 63], [5, 51], 16)
      ];
    case '2':
      return [
        ...cubicSegments([5, 16], [7, 0], [33, 0], [35, 16], 18),
        ...cubicSegments([35, 16], [35, 27], [27, 34], [20, 41], 16),
        ...lineSegments(20, 41, left + 1, bottom),
        ...lineSegments(left + 1, bottom, right - 1, bottom)
      ];
    case '0':
      return ellipseSegments(W / 2, midY, 15.5, (H - 2 * R) / 2, 0, 360, 48);
    case '6': {
      const curveY = 43;
      const ry = bottom - curveY;
      return [
        ...cubicSegments([33, 9], [25, 0], [5, 7], [4.5, 28], 18),
        ...lineSegments(4.5, 28, 4.5, curveY),
        ...ellipseSegments(W / 2, curveY, 15.5, ry, 0, 360, 40)
      ];
    }
    default:
      return [];
  }
}

function distanceToSegment(px: number, py: number, seg: Segment): number {
  const [x1, y1, x2, y2] = seg;
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len2 = dx * dx + dy * dy;
  let t = len2 > 0 ? ((px - x1) * dx + (py - y1) * dy) / len2 : 0;
  if (t < 0) t = 0;
  else if (t > 1) t = 1;
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'latin1');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

/** Render a short uppercase string to a crisp antialiased RGB PNG in pure Node. */
function makeTextPng(text: string): Uint8Array {
  const H = PNG_GLYPH_HEIGHT;
  const W = PNG_GLYPH_WIDTH;
  const spacing = 12;
  const margin = 40;
  const chars = [...text];
  const advances = chars.map((ch) => (ch === ' ' ? 28 : W + spacing));
  const textWidth =
    advances.reduce((a, b) => a + b, 0) -
    (advances.length > 0 ? advances[advances.length - 1] - W : 0);
  const width = Math.ceil(textWidth) + margin * 2;
  const height = H + margin * 2;
  const pixels = Buffer.alloc(width * height * 3, 255);

  let x0 = margin;
  for (let ci = 0; ci < chars.length; ci++) {
    const segments = glyphSegments(chars[ci]);
    if (segments.length > 0) {
      for (let py = 0; py < H; py++) {
        for (let px = 0; px < W; px++) {
          const gx = px + 0.5;
          const gy = py + 0.5;
          let closest = Infinity;
          for (const seg of segments) {
            const d = distanceToSegment(gx, gy, seg);
            if (d < closest) closest = d;
          }
          const coverage = Math.max(
            0,
            Math.min(1, PNG_STROKE_RADIUS + 0.5 - closest)
          );
          if (coverage > 0) {
            const ix = x0 + px;
            const iy = margin + py;
            const value = Math.round(255 * (1 - coverage));
            const idx = (iy * width + ix) * 3;
            const next = Math.min(pixels[idx], value);
            pixels[idx] = next;
            pixels[idx + 1] = next;
            pixels[idx + 2] = next;
          }
        }
      }
    }
    x0 += advances[ci];
  }

  const stride = width * 3 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    raw[y * stride] = 0;
    pixels.copy(raw, y * stride + 1, y * width * 3, (y + 1) * width * 3);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  return new Uint8Array(
    Buffer.concat([
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      pngChunk('IHDR', ihdr),
      pngChunk('IDAT', deflateSync(raw)),
      pngChunk('IEND', Buffer.alloc(0))
    ])
  );
}

// ---------------------------------------------------------------------------
// Manual capture store fixture for span verification tests
// ---------------------------------------------------------------------------

function makeManualCapture(
  storeDir: string,
  rawText: string,
  text: string,
  opts: { qualityFloorPassed?: boolean; qualityFlag?: CaptureQuality['flag'] } = {}
): { sha256: string; dir: string; offsets: CaptureOffsets } {
  const rawBytes = new TextEncoder().encode(rawText);
  const sha = sha256Hex(rawBytes);
  const dir = join(storeDir, sha);
  mkdirSync(dir, { recursive: true });

  const textLines = text.split('\n');
  let cursor = 0;
  const lineOffsets: CaptureLineOffset[] = textLines.map((lineText, idx) => {
    const startByte = cursor;
    const endByte = startByte + Buffer.byteLength(lineText, 'utf8');
    cursor = endByte + 1;
    return { line: idx + 1, page: null, startByte, endByte };
  });
  const totalBytes = Buffer.byteLength(text, 'utf8');
  const offsets: CaptureOffsets = {
    schemaVersion: CAPTURE_SCHEMA_VERSION,
    sha256: sha,
    byteLength: totalBytes,
    lineCount: textLines.length,
    pages: [],
    lines: lineOffsets,
    blocks: [
      {
        index: 0,
        page: null,
        tag: 'p',
        startByte: 0,
        endByte: totalBytes,
        startLine: 1,
        endLine: textLines.length
      }
    ]
  };
  const quality: CaptureQuality = {
    unreadableRatio: 0,
    boilerplateRatio: 0,
    ocrMeanConfidence: null,
    qualityFloorPassed: opts.qualityFloorPassed ?? true,
    ...(opts.qualityFlag !== undefined ? { flag: opts.qualityFlag } : {})
  };
  const meta: CaptureMeta = {
    schemaVersion: CAPTURE_SCHEMA_VERSION,
    sha256: sha,
    requestedUrl: 'https://example.test/manual',
    finalUrl: 'https://example.test/manual',
    httpStatus: 200,
    fetchedAt: FIXED_ISO,
    contentType: 'text/html; charset=utf-8',
    rawExtension: 'html',
    rawByteLength: rawBytes.length,
    waybackSnapshotUrl: null,
    extractor: 'html',
    extractorVersion: 'test',
    quality
  };

  writeFileSync(join(dir, 'raw.html'), rawBytes);
  writeFileSync(join(dir, 'text.txt'), text, 'utf8');
  writeFileSync(join(dir, 'offsets.json'), JSON.stringify(offsets, null, 2) + '\n', 'utf8');
  writeFileSync(join(dir, 'meta.json'), JSON.stringify(meta, null, 2) + '\n', 'utf8');
  return { sha256: sha, dir, offsets };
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
    child.on('error', (err) => resolveRun({ status: null, stdout, stderr: `${stderr}${err.message}` }));
  });
}

// ---------------------------------------------------------------------------
// 1. Pure helpers
// ---------------------------------------------------------------------------

{
  assert(
    'constants: locked default values are intact',
    CAPTURE_SCHEMA_VERSION === 1 &&
      DEFAULT_CAPTURE_USER_AGENT === 'deepepisteme-capture' &&
      DEFAULT_MAX_BODY_BYTES === 16 * 1024 * 1024 &&
      DEFAULT_CACHE_TTL_MS === 24 * 60 * 60 * 1000 &&
      MAX_UNREADABLE_RATIO === 0.05 &&
      MIN_OCR_MEAN_CONFIDENCE === 80 &&
      DEFAULT_OCR_LANG === 'eng' &&
      DEFAULT_OCR_PSM === 4,
    `${CAPTURE_SCHEMA_VERSION}/${DEFAULT_CAPTURE_USER_AGENT}/${DEFAULT_MAX_BODY_BYTES}/${DEFAULT_CACHE_TTL_MS}/${MAX_UNREADABLE_RATIO}/${MIN_OCR_MEAN_CONFIDENCE}/${DEFAULT_OCR_LANG}/${DEFAULT_OCR_PSM}`
  );

  const abcSha = sha256Hex(new TextEncoder().encode('abc'));
  assert(
    'sha256Hex: known vector for abc',
    abcSha === 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    abcSha
  );
  assert(
    'sha256Hex: known empty vector is deterministic',
    sha256Hex(new Uint8Array()) ===
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
  );
  assert(
    'sha256Hex: repeated calls agree',
    sha256Hex(new TextEncoder().encode('repeat')) === sha256Hex(new TextEncoder().encode('repeat'))
  );
}

{
  assert('computeUnreadableRatio: clean multilingual text is zero', computeUnreadableRatio('Café € résumé 2026.') === 0);
  assert('computeUnreadableRatio: empty text is zero', computeUnreadableRatio('') === 0);

  const replacementRatio = computeUnreadableRatio('Damaged \uFFFD\uFFFD\uFFFD text.');
  assert(
    'computeUnreadableRatio: replacement characters exceed the floor',
    replacementRatio > MAX_UNREADABLE_RATIO && replacementRatio <= 1,
    String(replacementRatio)
  );

  const c1Ratio = computeUnreadableRatio('Damaged \u0080\u0093\u0094 text.');
  assert(
    'computeUnreadableRatio: C1 control characters exceed the floor',
    c1Ratio > MAX_UNREADABLE_RATIO && c1Ratio <= 1,
    String(c1Ratio)
  );

  const mojibakeRatio = computeUnreadableRatio('Ã©â€™'.repeat(6) + ' text');
  assert(
    'computeUnreadableRatio: UTF-8-as-Latin-1 mojibake exceeds the floor',
    mojibakeRatio > MAX_UNREADABLE_RATIO && mojibakeRatio <= 1,
    String(mojibakeRatio)
  );

  const allBad = computeUnreadableRatio('\uFFFD'.repeat(20));
  assert(
    'computeUnreadableRatio: all replacement text is near one',
    allBad >= 0.9 && allBad <= 1,
    String(allBad)
  );
}

{
  const good = evaluateQuality({
    text: 'Clean readable prose.',
    unreadableRatio: 0,
    boilerplateRatio: 0.1,
    ocrMeanConfidence: null
  });
  assert(
    'evaluateQuality: clean text passes the floor with no flag',
    good.qualityFloorPassed === true && good.flag === undefined && good.unreadableRatio === 0,
    JSON.stringify(good)
  );

  const boundary = evaluateQuality({
    text: 'Boundary readable text.',
    unreadableRatio: MAX_UNREADABLE_RATIO,
    boilerplateRatio: 0,
    ocrMeanConfidence: null
  });
  assert(
    'evaluateQuality: exactly 0.05 unreadable ratio still passes',
    boundary.qualityFloorPassed === true,
    JSON.stringify(boundary)
  );

  const badRatio = evaluateQuality({
    text: 'Some text remains.',
    unreadableRatio: MAX_UNREADABLE_RATIO + 0.001,
    boilerplateRatio: 0,
    ocrMeanConfidence: null
  });
  assert(
    'evaluateQuality: unreadable ratio above 0.05 fails with low-quality-text',
    badRatio.qualityFloorPassed === false && badRatio.flag === 'low-quality-text',
    JSON.stringify(badRatio)
  );

  const empty = evaluateQuality({
    text: '   \n\t  ',
    unreadableRatio: 0,
    boilerplateRatio: 0,
    ocrMeanConfidence: null
  });
  assert(
    'evaluateQuality: empty extracted text fails with low-quality-text',
    empty.qualityFloorPassed === false && empty.flag === 'low-quality-text',
    JSON.stringify(empty)
  );

  const ocrBoundary = evaluateQuality({
    text: 'Some OCR words.',
    unreadableRatio: 0,
    boilerplateRatio: 0,
    ocrMeanConfidence: MIN_OCR_MEAN_CONFIDENCE
  });
  assert(
    'evaluateQuality: OCR mean confidence of 80 passes',
    ocrBoundary.qualityFloorPassed === true && ocrBoundary.flag === undefined,
    JSON.stringify(ocrBoundary)
  );

  const ocrLow = evaluateQuality({
    text: 'Some OCR words.',
    unreadableRatio: 0,
    boilerplateRatio: 0,
    ocrMeanConfidence: MIN_OCR_MEAN_CONFIDENCE - 0.1
  });
  assert(
    'evaluateQuality: OCR mean confidence below 80 fails with low-quality-text',
    ocrLow.qualityFloorPassed === false && ocrLow.flag === 'low-quality-text',
    JSON.stringify(ocrLow)
  );

  const explicit = evaluateQuality({
    text: '',
    unreadableRatio: 0,
    boilerplateRatio: 0,
    ocrMeanConfidence: null,
    explicitFlag: 'ocr-unavailable'
  });
  assert(
    'evaluateQuality: explicit flag is preserved on failure',
    explicit.qualityFloorPassed === false && explicit.flag === 'ocr-unavailable',
    JSON.stringify(explicit)
  );

  const extractorError = evaluateQuality({
    text: '',
    unreadableRatio: 0,
    boilerplateRatio: 0,
    ocrMeanConfidence: null,
    explicitFlag: 'extractor-error'
  });
  assert(
    'evaluateQuality: extractor-error flag fails the floor',
    extractorError.qualityFloorPassed === false && extractorError.flag === 'extractor-error',
    JSON.stringify(extractorError)
  );
}

// ---------------------------------------------------------------------------
// 2. HTML extractor
// ---------------------------------------------------------------------------

{
  const sampleHtml = [
    '<!doctype html>',
    '<html><body>',
    '<style>.x { color: red; }</style>',
    '<header><div>Site header links here</div></header>',
    '<nav><a href="/">Home</a> <a href="/about">About this site</a></nav>',
    '<aside>Sidebar promotional text with many words</aside>',
    '<main>',
    '<article>',
    '<header><h1>Café € headline</h1></header>',
    '<p>R&#233;sum&#233; &amp; caf&eacute; costs &euro;5.</p>',
    '<p>Second paragraph stays clean.</p>',
    '</article>',
    '</main>',
    '<footer>Copyright notice footer text</footer>',
    '<script>var secret = "do not extract";</script>',
    '<noscript>Enable JavaScript to read this site.</noscript>',
    '<svg><text>Vector label</text></svg>',
    '<!-- hidden comment text -->',
    '</body></html>'
  ].join('\n');

  const doc = extractHtml(sampleHtml);
  assert(
    'extractHtml: keeps main and article headings and paragraphs',
    doc.text.includes('Café € headline') &&
      doc.text.includes('Résumé & café costs €5.') &&
      doc.text.includes('Second paragraph stays clean.'),
    doc.text
  );
  assert(
    'extractHtml: keeps an article header h1',
    doc.text.includes('Café € headline'),
    doc.text
  );
  assert(
    'extractHtml: strips script, style, comment, nav, aside, top-level header/footer, noscript and svg',
    !doc.text.includes('secret') &&
      !doc.text.includes('color: red') &&
      !doc.text.includes('Home') &&
      !doc.text.includes('About this site') &&
      !doc.text.includes('Sidebar promotional') &&
      !doc.text.includes('Site header links') &&
      !doc.text.includes('Copyright notice') &&
      !doc.text.includes('Enable JavaScript') &&
      !doc.text.includes('Vector label') &&
      !doc.text.includes('hidden comment'),
    doc.text
  );
  assert(
    'extractHtml: decodes named and numeric entities',
    doc.text.includes('Résumé & café costs €5.'),
    doc.text
  );
  assert(
    'extractHtml: clean page has zero unreadable ratio',
    doc.unreadableRatio === 0,
    String(doc.unreadableRatio)
  );
  assert(
    'extractHtml: page with boilerplate reports a positive boilerplate ratio',
    doc.boilerplateRatio > 0 && doc.boilerplateRatio <= 1,
    String(doc.boilerplateRatio)
  );
  assert(
    'extractHtml: OCR confidence is null for HTML and extractor metadata is present',
    doc.ocrMeanConfidence === null &&
      doc.extractor.length > 0 &&
      doc.extractorVersion.length > 0,
    `${String(doc.ocrMeanConfidence)}/${doc.extractor}/${doc.extractorVersion}`
  );

  const buf = Buffer.from(doc.text, 'utf8');
  const textLines = doc.text.split('\n');
  assert('extractHtml: text has multiple lines', textLines.length >= 3, String(textLines.length));

  const headingLine = textLines[0] ?? '';
  const headingBytes = Buffer.byteLength(headingLine, 'utf8');
  assert(
    'extractHtml: first line is the article heading with multi-byte characters',
    headingLine.includes('Café € headline'),
    headingLine
  );
  assert(
    'extractHtml: multi-byte heading byte length exceeds JS code unit length',
    headingBytes > headingLine.length,
    `${headingBytes} vs ${headingLine.length}`
  );
  const firstLineOffset = doc.lines.find((line) => line.line === 1);
  assert(
    'extractHtml: first line offset uses exact UTF-8 bytes',
    firstLineOffset !== undefined &&
      firstLineOffset.startByte === 0 &&
      firstLineOffset.endByte === headingBytes,
    JSON.stringify(firstLineOffset)
  );

  const secondIndex = textLines.findIndex((line) => line.includes('Second paragraph stays clean.'));
  assert('extractHtml: second paragraph is on its own line', secondIndex >= 1, String(secondIndex));
  const secondLineNo = secondIndex + 1;
  const secondStart = byteOffsetOfLine(doc.text, secondLineNo);
  const secondLine = textLines[secondIndex] ?? '';
  const secondLineOffset = doc.lines.find((line) => line.line === secondLineNo);
  assert(
    'extractHtml: later line offsets account for earlier multi-byte UTF-8 bytes',
    secondLineOffset !== undefined &&
      secondLineOffset.startByte === secondStart &&
      secondLineOffset.endByte === secondStart + Buffer.byteLength(secondLine, 'utf8'),
    JSON.stringify({ secondLineOffset, secondStart })
  );
  assert(
    'extractHtml: line byte slice reconstructs the exact line text',
    secondLineOffset !== undefined &&
      buf.subarray(secondLineOffset.startByte, secondLineOffset.endByte).toString('utf8') ===
        secondLine,
    JSON.stringify(secondLineOffset)
  );

  const linesAligned = doc.lines.every((lineOffset) => {
    const expected = textLines[lineOffset.line - 1];
    return (
      expected !== undefined &&
      buf.subarray(lineOffset.startByte, lineOffset.endByte).toString('utf8') === expected
    );
  });
  assert(
    'extractHtml: every line offset aligns with 1-based line numbers and UTF-8 bytes',
    linesAligned,
    JSON.stringify(doc.lines.slice(0, 4))
  );

  const headingBlock = doc.blocks.find((block) =>
    buf.subarray(block.startByte, block.endByte).toString('utf8').includes('Café € headline')
  );
  assert(
    'extractHtml: heading block carries exact byte start, line numbers and h1 tag',
    headingBlock !== undefined &&
      headingBlock.tag.toLowerCase() === 'h1' &&
      headingBlock.startByte === 0 &&
      headingBlock.startLine === 1 &&
      headingBlock.endLine === 1 &&
      buf
        .subarray(headingBlock.startByte, headingBlock.endByte)
        .toString('utf8')
        .trimEnd() === headingLine,
    JSON.stringify(headingBlock)
  );

  const paragraphBlock = doc.blocks.find((block) =>
    buf.subarray(block.startByte, block.endByte).toString('utf8').includes('Second paragraph stays clean.')
  );
  assert(
    'extractHtml: paragraph block carries exact start, line numbers and p tag',
    paragraphBlock !== undefined &&
      paragraphBlock.tag.toLowerCase() === 'p' &&
      paragraphBlock.startByte === secondStart &&
      paragraphBlock.startLine === secondLineNo &&
      paragraphBlock.endLine === secondLineNo &&
      buf
        .subarray(paragraphBlock.startByte, paragraphBlock.endByte)
        .toString('utf8')
        .trimEnd() === secondLine,
    JSON.stringify(paragraphBlock)
  );

  const clean = extractHtml('<main><h1>Hello</h1><p>World of clean prose.</p></main>');
  assert(
    'extractHtml: clean page keeps text and has zero unreadable ratio',
    clean.text.includes('Hello') &&
      clean.text.includes('World of clean prose.') &&
      clean.unreadableRatio === 0,
    `${clean.text} / ${clean.unreadableRatio}`
  );

  const boilerplateOnly = extractHtml(
    '<html><body><header>Top header</header><nav>Menu only</nav><footer>Bottom footer</footer></body></html>'
  );
  assert(
    'extractHtml: boilerplate-only page extracts empty text',
    boilerplateOnly.text.trim() === '',
    JSON.stringify(boilerplateOnly.text)
  );
}

// ---------------------------------------------------------------------------
// 3. Tesseract TSV parser
// ---------------------------------------------------------------------------

{
  const tsv = [
    TSV_HEADER,
    '1\t1\t0\t0\t0\t0\t0\t0\t0\t0\t-1\t',
    '4\t1\t1\t1\t1\t1\t0\t0\t0\t0\t-1\t',
    '5\t1\t1\t1\t1\t9\t0\t0\t0\t0\t-1\t###',
    '5\t1\t1\t1\t1\t1\t10\t10\t30\t10\t96\tCAPTURE',
    '5\t1\t1\t1\t1\t2\t50\t10\t30\t10\t94\tTEST',
    '5\t1\t1\t1\t2\t1\t10\t30\t30\t10\t92\t2026'
  ].join('\n');

  const parsed = parseTesseractTsv(tsv, 1);
  assert(
    'parseTesseractTsv: reconstructs lines and words from TSV',
    parsed.text === 'CAPTURE TEST\n2026',
    JSON.stringify(parsed.text)
  );
  assert(
    'parseTesseractTsv: skips header and conf -1 rows',
    !parsed.text.includes('###') && !parsed.text.includes('level'),
    parsed.text
  );
  assert(
    'parseTesseractTsv: computes exact mean confidence and word count',
    parsed.meanConfidence !== null &&
      Math.abs(parsed.meanConfidence - 94) < 0.0001 &&
      parsed.wordCount === 3,
    JSON.stringify(parsed)
  );

  const headerOnly = parseTesseractTsv(TSV_HEADER + '\n');
  assert(
    'parseTesseractTsv: header-only TSV yields empty text and null confidence',
    headerOnly.text === '' && headerOnly.meanConfidence === null && headerOnly.wordCount === 0,
    JSON.stringify(headerOnly)
  );
}

// ---------------------------------------------------------------------------
// 4. Built-in PDF extractor
// ---------------------------------------------------------------------------

{
  const uncompressed = buildPdf(['Alpha page one text', 'Beta page two text'], false);
  const doc = extractPdfBasic(uncompressed);
  assert(
    'extractPdfBasic: uncompressed PDF extracts both pages',
    doc.text.includes('Alpha page one text') && doc.text.includes('Beta page two text'),
    doc.text
  );
  assert(
    'extractPdfBasic: page offsets are 1-based with two pages',
    doc.pages.length === 2 && doc.pages[0]?.page === 1 && doc.pages[1]?.page === 2,
    JSON.stringify(doc.pages)
  );
  assert(
    'extractPdfBasic: lines and blocks are populated',
    doc.lines.length >= 2 && doc.blocks.length >= 1,
    `${doc.lines.length}/${doc.blocks.length}`
  );
  assert(
    'extractPdfBasic: clean PDF has zero unreadable ratio and null OCR confidence',
    doc.unreadableRatio === 0 && doc.ocrMeanConfidence === null,
    `${doc.unreadableRatio}/${String(doc.ocrMeanConfidence)}`
  );
  assert(
    'extractPdfBasic: reports pdf-basic extractor metadata',
    doc.extractor === 'pdf-basic' && doc.extractorVersion.length > 0,
    `${doc.extractor}/${doc.extractorVersion}`
  );
  const docBuf = Buffer.from(doc.text, 'utf8');
  const pageOne = doc.pages[0];
  const pageTwo = doc.pages[1];
  assert(
    'extractPdfBasic: page byte ranges slice to each page text',
    pageOne !== undefined &&
      pageTwo !== undefined &&
      docBuf.subarray(pageOne.startByte, pageOne.endByte).toString('utf8').includes('Alpha page one text') &&
      docBuf.subarray(pageTwo.startByte, pageTwo.endByte).toString('utf8').includes('Beta page two text'),
    JSON.stringify(doc.pages)
  );

  const compressed = buildPdf(['Compressed alpha line', 'Compressed beta line'], true);
  const compressedDoc = extractPdfBasic(compressed);
  assert(
    'extractPdfBasic: FlateDecode streams decompress into both pages',
    compressedDoc.text.includes('Compressed alpha line') &&
      compressedDoc.text.includes('Compressed beta line'),
    compressedDoc.text
  );
  assert(
    'extractPdfBasic: compressed PDF keeps page offsets',
    compressedDoc.pages.length === 2 &&
      compressedDoc.pages[0]?.page === 1 &&
      compressedDoc.pages[1]?.page === 2,
    JSON.stringify(compressedDoc.pages)
  );
  assert(
    'extractPdfBasic: compressed PDF is clean',
    compressedDoc.unreadableRatio === 0,
    String(compressedDoc.unreadableRatio)
  );
}

// ---------------------------------------------------------------------------
// 5. HTML capture, stored files, metadata and offsets
// ---------------------------------------------------------------------------

{
  const work = mkdtempSync(join(tmpdir(), 'deepepisteme-capture-html-'));
  try {
    const storeDir = join(work, 'captures');
    const url = 'https://example.test/article';
    const html = [
      '<!doctype html>',
      '<html><body>',
      '<nav>Menu boilerplate</nav>',
      '<main>',
      '<h1>Capture Heading</h1>',
      '<p>The first verifiable sentence appears here.</p>',
      '<p>Second paragraph stores another claim.</p>',
      '</main>',
      '<footer>Footer boilerplate</footer>',
      '</body></html>'
    ].join('\n');
    const rawBytes = Buffer.from(html, 'utf8');
    const expectedSha = sha256Hex(new Uint8Array(rawBytes));
    const mock = mockFetch((requested) =>
      bytesResponse(html, { contentType: 'text/html; charset=utf-8', url: requested })
    );

    const result = await captureSource(
      { id: 'src-article', url },
      offlineOptions(storeDir, mock.fetchImpl)
    );

    assert(
      'captureSource HTML: returns captured result with reuse flags',
      result.id === 'src-article' &&
        result.url === url &&
        result.status === 'captured' &&
        result.sha256 === expectedSha &&
        result.dir === join(storeDir, expectedSha) &&
        result.httpStatus === 200 &&
        result.finalUrl === url &&
        result.waybackSnapshotUrl === null &&
        result.reused === false &&
        result.wrote === true &&
        result.error === undefined,
      JSON.stringify(result)
    );
    assert(
      'captureSource HTML: result carries quality and extractor',
      result.quality !== null &&
        result.quality.qualityFloorPassed === true &&
        result.quality.flag === undefined &&
        result.quality.unreadableRatio === 0 &&
        result.extractor !== null &&
        result.extractor.length > 0,
      JSON.stringify(result.quality)
    );

    const dir = join(storeDir, expectedSha);
    const files = ['raw.html', 'text.txt', 'offsets.json', 'meta.json'];
    assert(
      'captureSource HTML: writes raw, text, offsets and meta files',
      files.every((name) => existsSync(join(dir, name))),
      JSON.stringify(files.map((name) => [name, existsSync(join(dir, name))]))
    );
    assert(
      'captureSource HTML: stored raw bytes match fetched bytes',
      Buffer.compare(readFileSync(join(dir, 'raw.html')), rawBytes) === 0
    );

    const text = readFileSync(join(dir, 'text.txt'), 'utf8');
    assert(
      'captureSource HTML: stored text keeps main content and drops boilerplate',
      text.includes('Capture Heading') &&
        text.includes('The first verifiable sentence appears here.') &&
        !text.includes('Menu boilerplate') &&
        !text.includes('Footer boilerplate'),
      text
    );

    const meta = JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8')) as CaptureMeta;
    assert(
      'captureSource HTML: meta.json carries identity and request fields',
      meta.schemaVersion === CAPTURE_SCHEMA_VERSION &&
        meta.sha256 === expectedSha &&
        meta.requestedUrl === url &&
        meta.finalUrl === url &&
        meta.httpStatus === 200 &&
        meta.fetchedAt === FIXED_ISO &&
        meta.contentType === 'text/html; charset=utf-8' &&
        meta.rawExtension === 'html' &&
        meta.rawByteLength === rawBytes.length &&
        meta.waybackSnapshotUrl === null,
      JSON.stringify(meta)
    );
    assert(
      'captureSource HTML: meta.json carries extractor and quality fields',
      meta.extractor.length > 0 &&
        meta.extractorVersion.length > 0 &&
        meta.quality.qualityFloorPassed === true &&
        meta.quality.unreadableRatio === 0 &&
        meta.quality.boilerplateRatio > 0 &&
        meta.quality.ocrMeanConfidence === null &&
        meta.quality.flag === undefined,
      JSON.stringify({ extractor: meta.extractor, version: meta.extractorVersion, quality: meta.quality })
    );

    const offsets = JSON.parse(readFileSync(join(dir, 'offsets.json'), 'utf8')) as CaptureOffsets;
    assert(
      'captureSource HTML: offsets.json carries schema, hash, byte and line counts',
      offsets.schemaVersion === CAPTURE_SCHEMA_VERSION &&
        offsets.sha256 === expectedSha &&
        offsets.byteLength === Buffer.byteLength(text, 'utf8') &&
        offsets.lineCount >= 1 &&
        offsets.lines.length >= 1 &&
        offsets.blocks.length >= 1 &&
        Array.isArray(offsets.pages),
      JSON.stringify({
        schemaVersion: offsets.schemaVersion,
        sha256: offsets.sha256,
        byteLength: offsets.byteLength,
        lineCount: offsets.lineCount,
        lines: offsets.lines.length,
        blocks: offsets.blocks.length
      })
    );

    const quote = 'first verifiable sentence';
    const verified = verifySpanInCapture(storeDir, expectedSha, quote);
    const textBuf = Buffer.from(text, 'utf8');
    const expectedStart = textBuf.indexOf(Buffer.from(quote, 'utf8'));
    assert(
      'captureSource HTML: verifySpanInCapture matches exact quote with exact offsets',
      verified.verified === true &&
        verified.status === 'matched' &&
        verified.sha256 === expectedSha &&
        verified.startByte === expectedStart &&
        verified.endByte === expectedStart + Buffer.byteLength(quote, 'utf8') &&
        verified.startLine === 2 &&
        verified.endLine === 2 &&
        verified.page === null &&
        verified.pageEnd === null &&
        verified.matchedText === quote,
      JSON.stringify(verified)
    );
    assert(
      'captureSource HTML: verified matchedText equals the exact byte slice',
      verified.matchedText !== null &&
        verified.startByte !== null &&
        verified.endByte !== null &&
        textBuf.subarray(verified.startByte, verified.endByte).toString('utf8') ===
          verified.matchedText
    );

    const mapped = mapByteSpanToLocation(offsets, verified.startByte ?? 0, verified.endByte ?? 0);
    assert(
      'captureSource HTML: mapByteSpanToLocation maps the quote to line 2',
      mapped.startLine === 2 && mapped.endLine === 2 && mapped.page === null && mapped.pageEnd === null,
      JSON.stringify(mapped)
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// 6. Idempotency, URL cache and content deduplication
// ---------------------------------------------------------------------------

{
  const work = mkdtempSync(join(tmpdir(), 'deepepisteme-capture-cache-'));
  try {
    const storeDir = join(work, 'captures');
    const url = 'https://example.test/cached';
    const html = '<main><p>Cache stable sentence for repeated capture.</p></main>';
    const mock = mockFetch((requested) =>
      bytesResponse(html, { contentType: 'text/html; charset=utf-8', url: requested })
    );
    const base = offlineOptions(storeDir, mock.fetchImpl);

    const first = await captureSource({ id: 'cached-1', url }, base);
    assert(
      'capture cache: first fetch is captured',
      first.status === 'captured' &&
        first.reused === false &&
        first.wrote === true &&
        first.sha256 !== null &&
        first.dir === join(storeDir, first.sha256) &&
        mock.calls.length === 1,
      `${JSON.stringify(first)} calls=${mock.calls.length}`
    );
    const metaPath = join(first.dir ?? '', 'meta.json');
    const metaBefore = readFileSync(metaPath);
    const textBefore = readFileSync(join(first.dir ?? '', 'text.txt'));

    const second = await captureSource(
      { id: 'cached-1', url },
      { ...base, now: () => new Date('2026-01-02T04:04:05.000Z') }
    );
    assert(
      'capture cache: second call within TTL is cached with no fetch or writes',
      second.status === 'cached' &&
        second.reused === true &&
        second.wrote === false &&
        second.sha256 === first.sha256 &&
        second.dir === first.dir &&
        mock.calls.length === 1,
      `${JSON.stringify(second)} calls=${mock.calls.length}`
    );
    assert(
      'capture cache: cached meta.json and text.txt stay byte-identical',
      Buffer.compare(readFileSync(metaPath), metaBefore) === 0 &&
        Buffer.compare(readFileSync(join(first.dir ?? '', 'text.txt')), textBefore) === 0
    );

    const third = await captureSource(
      { id: 'cached-1', url },
      { ...base, cacheTtlMs: 0, now: () => new Date('2026-01-02T04:04:05.000Z') }
    );
    assert(
      'capture cache: cacheTtlMs 0 refetches identical bytes as deduplicated',
      third.status === 'deduplicated' &&
        third.reused === true &&
        third.wrote === false &&
        third.sha256 === first.sha256 &&
        third.dir === first.dir &&
        mock.calls.length === 2,
      `${JSON.stringify(third)} calls=${mock.calls.length}`
    );
    assert(
      'capture cache: deduplicated meta.json stays byte-identical and keeps fetchedAt',
      Buffer.compare(readFileSync(metaPath), metaBefore) === 0 &&
        (JSON.parse(readFileSync(metaPath, 'utf8')) as CaptureMeta).fetchedAt === FIXED_ISO
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// 7. Batch capture
// ---------------------------------------------------------------------------

{
  const work = mkdtempSync(join(tmpdir(), 'deepepisteme-capture-batch-'));
  try {
    const storeDir = join(work, 'captures');
    const pages = new Map<string, string>([
      ['https://example.test/batch-a', '<main><h1>Batch A</h1><p>First batch source text.</p></main>'],
      ['https://example.test/batch-b', '<main><h1>Batch B</h1><p>Second batch source text.</p></main>']
    ]);
    const mock = mockFetch((requested) =>
      bytesResponse(pages.get(requested) ?? '<p>missing</p>', {
        contentType: 'text/html; charset=utf-8',
        url: requested
      })
    );
    const sources: CaptureSource[] = [
      { id: 'batch-a', url: 'https://example.test/batch-a' },
      { id: 'batch-b', url: 'https://example.test/batch-b' }
    ];
    const results = await captureSources(sources, offlineOptions(storeDir, mock.fetchImpl));
    assert(
      'captureSources: returns one result per source in order',
      results.length === 2 &&
        results[0]?.id === 'batch-a' &&
        results[1]?.id === 'batch-b',
      JSON.stringify(results.map((r) => r.id))
    );
    assert(
      'captureSources: captures each distinct source under its own hash',
      results.every((r) => r.status === 'captured' && r.sha256 !== null && r.wrote === true) &&
        results[0]?.sha256 !== results[1]?.sha256 &&
        results[0]?.sha256 !== null &&
        results[1]?.sha256 !== null &&
        existsSync(join(storeDir, results[0].sha256, 'meta.json')) &&
        existsSync(join(storeDir, results[1].sha256, 'meta.json')),
      JSON.stringify(results.map((r) => [r.id, r.status, r.sha256]))
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// 8. Politeness, caps, retries, timeouts, blocked and invalid URLs
// ---------------------------------------------------------------------------

{
  const work = mkdtempSync(join(tmpdir(), 'deepepisteme-capture-agent-'));
  try {
    const storeDir = join(work, 'captures');
    const mock = mockFetch((requested) =>
      bytesResponse('<main><p>Agent check sentence survives capture.</p></main>', {
        contentType: 'text/html; charset=utf-8',
        url: requested
      })
    );
    const base = offlineOptions(storeDir, mock.fetchImpl);
    await captureSource({ id: 'ua-default', url: 'https://example.test/ua-default' }, base);
    assert(
      'capture politeness: default User-Agent is deepepisteme-capture',
      mock.userAgents[0] === DEFAULT_CAPTURE_USER_AGENT &&
        DEFAULT_CAPTURE_USER_AGENT === 'deepepisteme-capture',
      mock.userAgents[0] ?? ''
    );
    await captureSource(
      { id: 'ua-custom', url: 'https://example.test/ua-custom' },
      { ...base, userAgent: 'custom-capture/2.0' }
    );
    assert(
      'capture politeness: custom User-Agent is sent when provided',
      mock.userAgents[1] === 'custom-capture/2.0',
      mock.userAgents[1] ?? ''
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

{
  const work = mkdtempSync(join(tmpdir(), 'deepepisteme-capture-cap-'));
  try {
    const storeDir = join(work, 'captures');

    const headerMock = mockFetch((requested) => {
      const response = new Response('<p>short body under real content length</p>', {
        status: 200,
        headers: {
          'content-type': 'text/html; charset=utf-8',
          'content-length': '100000'
        }
      });
      Object.defineProperty(response, 'url', { value: requested, configurable: true });
      return response;
    });
    const headerResult = await captureSource(
      { id: 'oversize-header', url: 'https://example.test/oversize-header' },
      { ...offlineOptions(storeDir, headerMock.fetchImpl), maxBodyBytes: 64 }
    );
    assert(
      'capture body cap: Content-Length above maxBodyBytes is rejected without storing bytes',
      headerResult.status !== 'captured' &&
        headerResult.status !== 'cached' &&
        headerResult.status !== 'deduplicated' &&
        headerResult.sha256 === null &&
        headerResult.dir === null &&
        headerResult.meta === null &&
        headerResult.wrote === false &&
        headerMock.calls.length === 1,
      JSON.stringify(headerResult)
    );

    const encoder = new TextEncoder();
    const streamMock = mockFetch((requested) =>
      chunkedResponse(
        [
          encoder.encode('<p>' + 'a'.repeat(40)),
          encoder.encode('b'.repeat(40)),
          encoder.encode('c'.repeat(40) + '</p>')
        ],
        { contentType: 'text/html; charset=utf-8', url: requested }
      )
    );
    const streamResult = await captureSource(
      { id: 'oversize-stream', url: 'https://example.test/oversize-stream' },
      { ...offlineOptions(storeDir, streamMock.fetchImpl), maxBodyBytes: 64 }
    );
    assert(
      'capture body cap: streamed chunked body above maxBodyBytes is rejected without storing bytes',
      streamResult.status !== 'captured' &&
        streamResult.status !== 'cached' &&
        streamResult.status !== 'deduplicated' &&
        streamResult.sha256 === null &&
        streamResult.dir === null &&
        streamResult.meta === null &&
        streamResult.wrote === false &&
        streamMock.calls.length === 1,
      JSON.stringify(streamResult)
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

{
  const work = mkdtempSync(join(tmpdir(), 'deepepisteme-capture-retry-'));
  try {
    const storeDir = join(work, 'captures');
    let attempts = 0;
    const retryMock = mockFetch((requested) => {
      attempts++;
      if (attempts <= 2) throw new TypeError('fetch failed');
      return bytesResponse('<main><p>Recovered after transient network errors.</p></main>', {
        contentType: 'text/html; charset=utf-8',
        url: requested
      });
    });
    const retryResult = await captureSource(
      { id: 'retry-success', url: 'https://example.test/retry-success' },
      { ...offlineOptions(storeDir, retryMock.fetchImpl), maxRetries: 2 }
    );
    assert(
      'capture retries: transient network errors are retried up to maxRetries',
      retryResult.status === 'captured' &&
        attempts === 3 &&
        retryMock.calls.length === 3,
      `status=${retryResult.status} attempts=${attempts} calls=${retryMock.calls.length}`
    );

    const failMock = mockFetch(() => {
      throw new TypeError('connection refused');
    });
    const failResult = await captureSource(
      { id: 'retry-exhausted', url: 'https://example.test/retry-exhausted' },
      { ...offlineOptions(storeDir, failMock.fetchImpl), maxRetries: 1 }
    );
    assert(
      'capture retries: exhausted transient retries end dead without stored bytes',
      failResult.status === 'dead' &&
        failResult.httpStatus === null &&
        failResult.sha256 === null &&
        failResult.meta === null &&
        failResult.wrote === false &&
        failMock.calls.length === 2,
      `${JSON.stringify(failResult)} calls=${failMock.calls.length}`
    );

    const timeoutMock = mockFetch(() => {
      const error = new Error('timed out');
      error.name = 'TimeoutError';
      throw error;
    });
    const timeoutResult = await captureSource(
      { id: 'timeout-once', url: 'https://example.test/timeout-once' },
      { ...offlineOptions(storeDir, timeoutMock.fetchImpl), maxRetries: 3 }
    );
    assert(
      'capture retries: TimeoutError is returned as timeout and never retried',
      timeoutResult.status === 'timeout' &&
        timeoutResult.httpStatus === null &&
        timeoutResult.sha256 === null &&
        timeoutResult.meta === null &&
        timeoutResult.wrote === false &&
        timeoutMock.calls.length === 1,
      `${JSON.stringify(timeoutResult)} calls=${timeoutMock.calls.length}`
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

{
  const work = mkdtempSync(join(tmpdir(), 'deepepisteme-capture-blocked-'));
  try {
    const storeDir = join(work, 'captures');
    for (const code of [403, 429]) {
      const mock = mockFetch((requested) =>
        bytesResponse('<p>Access denied</p>', {
          status: code,
          contentType: 'text/html; charset=utf-8',
          url: requested
        })
      );
      const result = await captureSource(
        { id: `blocked-${code}`, url: `https://example.test/blocked-${code}` },
        { ...offlineOptions(storeDir, mock.fetchImpl), maxRetries: 2 }
      );
      assert(
        `capture blocked: HTTP ${code} returns blocked without storing bytes`,
        result.status === 'blocked' &&
          result.httpStatus === code &&
          result.sha256 === null &&
          result.dir === null &&
          result.meta === null &&
          result.wrote === false &&
          mock.calls.length === 1,
        `${JSON.stringify(result)} calls=${mock.calls.length}`
      );
    }
    const storedDirs = existsSync(storeDir)
      ? readdirSync(storeDir).filter((name) => /^[0-9a-f]{64}$/.test(name))
      : [];
    assert(
      'capture blocked: no content-addressed directories were created',
      storedDirs.length === 0,
      storedDirs.join(',')
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

{
  const work = mkdtempSync(join(tmpdir(), 'deepepisteme-capture-invalid-url-'));
  try {
    const storeDir = join(work, 'captures');
    const mock = mockFetch(() => {
      throw new Error('fetch must not be called for an invalid URL');
    });
    const base = offlineOptions(storeDir, mock.fetchImpl);
    const fileResult = await captureSource({ id: 'file-url', url: 'file:///etc/passwd' }, base);
    assert(
      'capture invalid URL: file scheme returns structured failure without fetching',
      fileResult.status !== 'captured' &&
        fileResult.sha256 === null &&
        fileResult.dir === null &&
        fileResult.meta === null &&
        fileResult.wrote === false &&
        typeof fileResult.error === 'string' &&
        fileResult.error.length > 0 &&
        mock.calls.length === 0,
      JSON.stringify(fileResult)
    );
    const malformed = await captureSource({ id: 'bad-url', url: 'not a url' }, base);
    assert(
      'capture invalid URL: malformed URL returns structured failure without fetching',
      malformed.status !== 'captured' &&
        malformed.sha256 === null &&
        malformed.dir === null &&
        malformed.meta === null &&
        malformed.wrote === false &&
        typeof malformed.error === 'string' &&
        malformed.error.length > 0 &&
        mock.calls.length === 0,
      JSON.stringify(malformed)
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// 9. Wayback fallback
// ---------------------------------------------------------------------------

for (const liveStatus of [404, 500] as const) {
  const work = mkdtempSync(join(tmpdir(), `deepepisteme-capture-wayback-${liveStatus}-`));
  try {
    const storeDir = join(work, 'captures');
    const originalUrl = `https://example.test/wayback-${liveStatus}`;
    const snapshotUrl = `https://web.archive.test/web/20200101000000/${originalUrl}`;
    const snapshotHtml =
      '<main><h1>Archived article</h1><p>The snapshot preserves the quoted sentence intact.</p></main>';
    const mock = mockFetch((requested) => {
      if (requested.startsWith('https://wayback.test/available')) {
        return bytesResponse(
          JSON.stringify({
            url: originalUrl,
            archived_snapshots: {
              closest: {
                available: true,
                url: snapshotUrl,
                timestamp: '20200101000000'
              }
            }
          }),
          { contentType: 'application/json' }
        );
      }
      if (requested === snapshotUrl) {
        return bytesResponse(snapshotHtml, {
          contentType: 'text/html; charset=utf-8',
          url: snapshotUrl
        });
      }
      return bytesResponse('<p>Not available live.</p>', {
        status: liveStatus,
        contentType: 'text/html; charset=utf-8',
        url: requested
      });
    });

    const result = await captureSource(
      { id: `wayback-${liveStatus}`, url: originalUrl },
      { ...offlineOptions(storeDir, mock.fetchImpl), waybackApi: 'https://wayback.test/available' }
    );
    assert(
      `capture Wayback: live ${liveStatus} falls back to snapshot with wayback status`,
      result.status === 'wayback' &&
        result.waybackSnapshotUrl === snapshotUrl &&
        result.sha256 === sha256Hex(new TextEncoder().encode(snapshotHtml)) &&
        result.wrote === true &&
        result.reused === false,
      JSON.stringify(result)
    );
    assert(
      `capture Wayback: meta keeps original requestedUrl and snapshot URL`,
      result.meta !== null &&
        result.meta.requestedUrl === originalUrl &&
        result.meta.waybackSnapshotUrl === snapshotUrl &&
        result.meta.finalUrl !== null &&
        result.meta.rawExtension === 'html',
      JSON.stringify(result.meta)
    );
    assert(
      `capture Wayback: snapshot raw bytes are stored`,
      result.dir !== null &&
        readFileSync(join(result.dir, 'raw.html'), 'utf8') === snapshotHtml,
      result.dir ?? ''
    );
    const verified = verifySpanInCapture(
      storeDir,
      result.sha256 ?? '',
      'quoted sentence intact'
    );
    assert(
      `capture Wayback: verifySpanInCapture matches snapshot text`,
      verified.status === 'matched' && verified.verified === true,
      JSON.stringify(verified)
    );
    assert(
      `capture Wayback: live ${liveStatus} queries live, availability and snapshot once each`,
      mock.calls.length === 3 && mock.countFor((u) => u === originalUrl) === 1,
      mock.calls.join(',')
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

{
  const work = mkdtempSync(join(tmpdir(), 'deepepisteme-capture-wayback-dead-'));
  try {
    const storeDir = join(work, 'captures');
    const originalUrl = 'https://example.test/gone';
    const mock = mockFetch((requested) => {
      if (requested.startsWith('https://wayback.test/available')) {
        return bytesResponse(JSON.stringify({ url: originalUrl, archived_snapshots: {} }), {
          contentType: 'application/json'
        });
      }
      return bytesResponse('<p>Gone</p>', {
        status: 404,
        contentType: 'text/html; charset=utf-8',
        url: requested
      });
    });
    const result = await captureSource(
      { id: 'gone', url: originalUrl },
      { ...offlineOptions(storeDir, mock.fetchImpl), waybackApi: 'https://wayback.test/available' }
    );
    assert(
      'capture Wayback: dead URL with no snapshot ends dead without stored bytes',
      result.status === 'dead' &&
        result.httpStatus === 404 &&
        result.waybackSnapshotUrl === null &&
        result.sha256 === null &&
        result.meta === null &&
        result.wrote === false,
      JSON.stringify(result)
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// 10. PDF capture: pdftotext path, fallback and empty PDF
// ---------------------------------------------------------------------------

{
  const work = mkdtempSync(join(tmpdir(), 'deepepisteme-capture-pdf-text-'));
  try {
    const storeDir = join(work, 'captures');
    const pdfBytes = buildPdf(['Raw page one', 'Raw page two'], false);
    const pdfBuffer = Buffer.from(pdfBytes);
    const expectedSha = sha256Hex(pdfBytes);
    const execCalls: Array<{ file: string; args: readonly string[] }> = [];
    const execFileImpl: ExecFileImpl = async (file, args) => {
      execCalls.push({ file, args: [...args] });
      const base = file.split(/[\\/]/).pop() ?? file;
      if (base.includes('pdftotext')) {
        return {
          stdout:
            'Page one carries the alpha sentence.\nSecond line on page one.\f' +
            'Page two carries the beta sentence.\f',
          stderr: ''
        };
      }
      throw new Error(`unexpected exec call: ${file} ${args.join(' ')}`);
    };
    const mock = mockFetch((requested) =>
      bytesResponse(pdfBytes, { contentType: 'application/pdf', url: requested })
    );

    const result = await captureSource(
      { id: 'pdf-text', url: 'https://example.test/document.pdf' },
      { ...offlineOptions(storeDir, mock.fetchImpl), execFileImpl }
    );
    assert(
      'capture PDF: mocked pdftotext text layer is captured',
      result.status === 'captured' &&
        result.sha256 === expectedSha &&
        result.wrote === true &&
        result.quality !== null &&
        result.quality.qualityFloorPassed === true &&
        execCalls.some((call) => {
          const base = call.file.split(/[\\/]/).pop() ?? call.file;
          return base.includes('pdftotext');
        }),
      JSON.stringify({ result, execCalls })
    );

    const dir = join(storeDir, expectedSha);
    const meta = JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8')) as CaptureMeta;
    assert(
      'capture PDF: meta records extension, content type and byte length',
      meta.rawExtension === 'pdf' &&
        meta.contentType === 'application/pdf' &&
        meta.rawByteLength === pdfBuffer.length &&
        meta.sha256 === expectedSha,
      JSON.stringify(meta)
    );

    const text = readFileSync(join(dir, 'text.txt'), 'utf8');
    assert(
      'capture PDF: stored text keeps both pdftotext pages',
      text.includes('Page one carries the alpha sentence.') &&
        text.includes('Page two carries the beta sentence.'),
      text
    );

    const offsets = JSON.parse(readFileSync(join(dir, 'offsets.json'), 'utf8')) as CaptureOffsets;
    assert(
      'capture PDF: offsets record two 1-based pages with lines and blocks',
      offsets.pages.length === 2 &&
        offsets.pages[0]?.page === 1 &&
        offsets.pages[1]?.page === 2 &&
        offsets.lines.length >= 3 &&
        offsets.blocks.length >= 1,
      JSON.stringify({ pages: offsets.pages, lines: offsets.lines.length, blocks: offsets.blocks.length })
    );
    const textBuf = Buffer.from(text, 'utf8');
    const pageOne = offsets.pages[0];
    const pageTwo = offsets.pages[1];
    assert(
      'capture PDF: page byte ranges cover page one and page two text',
      pageOne !== undefined &&
        pageTwo !== undefined &&
        textBuf.subarray(pageOne.startByte, pageOne.endByte).toString('utf8').includes('alpha sentence') &&
        textBuf.subarray(pageTwo.startByte, pageTwo.endByte).toString('utf8').includes('beta sentence'),
      JSON.stringify(offsets.pages)
    );

    const verifiedPageTwo = verifySpanInCapture(
      storeDir,
      expectedSha,
      'beta sentence',
      { page: 2 }
    );
    assert(
      'capture PDF: verifySpanInCapture with page 2 locator matches and reports page range',
      verifiedPageTwo.verified === true &&
        verifiedPageTwo.status === 'matched' &&
        verifiedPageTwo.page === 2 &&
        verifiedPageTwo.pageEnd === 2 &&
        verifiedPageTwo.matchedText === 'beta sentence' &&
        verifiedPageTwo.startByte !== null &&
        verifiedPageTwo.endByte !== null &&
        verifiedPageTwo.startLine !== null &&
        verifiedPageTwo.endLine !== null &&
        pageTwo !== undefined &&
        verifiedPageTwo.startLine >= pageTwo.startLine &&
        verifiedPageTwo.endLine <= pageTwo.endLine,
      JSON.stringify(verifiedPageTwo)
    );

    const wrongPage = verifySpanInCapture(storeDir, expectedSha, 'beta sentence', { page: 1 });
    assert(
      'capture PDF: wrong page locator returns mismatch',
      wrongPage.verified === false &&
        wrongPage.status === 'mismatch' &&
        wrongPage.matchedText === null,
      JSON.stringify(wrongPage)
    );

    const verifiedPageOne = verifySpanInCapture(storeDir, expectedSha, 'alpha sentence', {
      page: 1
    });
    assert(
      'capture PDF: page 1 locator matches page 1 text',
      verifiedPageOne.status === 'matched' && verifiedPageOne.page === 1,
      JSON.stringify(verifiedPageOne)
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

{
  const work = mkdtempSync(join(tmpdir(), 'deepepisteme-capture-pdf-fallback-'));
  try {
    const storeDir = join(work, 'captures');
    const pdfBytes = buildPdf(['Fallback alpha line', 'Fallback beta line'], false);
    const expectedSha = sha256Hex(pdfBytes);
    const execCalls: Array<{ file: string; args: readonly string[] }> = [];
    const execFileImpl: ExecFileImpl = async (file, args) => {
      execCalls.push({ file, args: [...args] });
      const error = new Error('spawn pdftotext ENOENT') as NodeJS.ErrnoException;
      error.code = 'ENOENT';
      throw error;
    };
    const mock = mockFetch((requested) =>
      bytesResponse(pdfBytes, { contentType: 'application/pdf', url: requested })
    );

    const result = await captureSource(
      { id: 'pdf-fallback', url: 'https://example.test/fallback.pdf' },
      { ...offlineOptions(storeDir, mock.fetchImpl), execFileImpl }
    );
    assert(
      'capture PDF fallback: ENOENT from pdftotext falls back to pdf-basic without crashing',
      result.status === 'captured' &&
        result.sha256 === expectedSha &&
        result.quality !== null &&
        result.quality.qualityFloorPassed === true &&
        result.extractor === 'pdf-basic' &&
        execCalls.some((call) => {
          const base = call.file.split(/[\\/]/).pop() ?? call.file;
          return base.includes('pdftotext');
        }),
      JSON.stringify({ result, execCalls })
    );

    const dir = join(storeDir, expectedSha);
    const text = readFileSync(join(dir, 'text.txt'), 'utf8');
    assert(
      'capture PDF fallback: built-in extractor stores both page lines',
      text.includes('Fallback alpha line') && text.includes('Fallback beta line'),
      text
    );
    const verified = verifySpanInCapture(storeDir, expectedSha, 'Fallback beta line');
    assert(
      'capture PDF fallback: verifySpanInCapture matches fallback text',
      verified.status === 'matched' && verified.matchedText === 'Fallback beta line',
      JSON.stringify(verified)
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

{
  const work = mkdtempSync(join(tmpdir(), 'deepepisteme-capture-pdf-empty-'));
  try {
    const storeDir = join(work, 'captures');
    const pdfBytes = buildPdf([''], false);
    const execFileImpl: ExecFileImpl = async (file, args) => {
      const base = file.split(/[\\/]/).pop() ?? file;
      if (base.includes('pdftotext')) return { stdout: '', stderr: '' };
      throw new Error(`unexpected exec call: ${file} ${args.join(' ')}`);
    };
    const mock = mockFetch((requested) =>
      bytesResponse(pdfBytes, { contentType: 'application/pdf', url: requested })
    );

    const result = await captureSource(
      { id: 'pdf-empty', url: 'https://example.test/scan.pdf' },
      { ...offlineOptions(storeDir, mock.fetchImpl), execFileImpl }
    );
    assert(
      'capture empty PDF: OCR disabled leaves capture unreadable with low-quality-text flag',
      result.status === 'unreadable' &&
        result.sha256 !== null &&
        result.quality !== null &&
        result.quality.qualityFloorPassed === false &&
        result.quality.flag === 'low-quality-text',
      JSON.stringify(result)
    );
    const verified = verifySpanInCapture(storeDir, result.sha256 ?? '', 'any quote');
    assert(
      'capture empty PDF: verifySpanInCapture reports unreadable, never mismatch',
      verified.verified === false && verified.status === 'unreadable',
      JSON.stringify(verified)
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// 11. Optional OCR paths with mocked execFileImpl
// ---------------------------------------------------------------------------

{
  const work = mkdtempSync(join(tmpdir(), 'deepepisteme-capture-png-no-ocr-'));
  try {
    const storeDir = join(work, 'captures');
    const png = makeTextPng('CAPTURE TEST 2026');
    const execCalls: Array<{ file: string; args: readonly string[] }> = [];
    const execFileImpl: ExecFileImpl = async (file, args) => {
      execCalls.push({ file, args: [...args] });
      throw new Error('exec must not run when OCR is disabled');
    };
    const mock = mockFetch((requested) =>
      bytesResponse(png, { contentType: 'image/png', url: requested })
    );

    const result = await captureSource(
      { id: 'png-no-ocr', url: 'https://example.test/image.png' },
      { ...offlineOptions(storeDir, mock.fetchImpl), execFileImpl }
    );
    assert(
      'capture image: OCR disabled never invokes tesseract',
      execCalls.length === 0,
      JSON.stringify(execCalls)
    );
    assert(
      'capture image: OCR disabled stores an unreadable capture with low-quality-text',
      result.status === 'unreadable' &&
        result.sha256 !== null &&
        result.quality !== null &&
        result.quality.qualityFloorPassed === false &&
        result.quality.flag === 'low-quality-text' &&
        result.meta?.rawExtension === 'png',
      JSON.stringify({ result, meta: result.meta })
    );
    const verified = verifySpanInCapture(storeDir, result.sha256 ?? '', 'CAPTURE');
    assert(
      'capture image: unreadable OCR-disabled capture verifies as unreadable',
      verified.status === 'unreadable' && verified.verified === false,
      JSON.stringify(verified)
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

{
  const work = mkdtempSync(join(tmpdir(), 'deepepisteme-capture-png-ocr-high-'));
  try {
    const storeDir = join(work, 'captures');
    const png = makeTextPng('CAPTURE TEST 2026');
    const highTsv = tsvForWords([
      { page: 1, line: 1, word: 1, conf: 96, text: 'CAPTURE' },
      { page: 1, line: 1, word: 2, conf: 94, text: 'TEST' },
      { page: 1, line: 2, word: 1, conf: 92, text: '2026' }
    ]);
    const execCalls: Array<{ file: string; args: readonly string[] }> = [];
    const execFileImpl: ExecFileImpl = async (file, args) => {
      execCalls.push({ file, args: [...args] });
      const base = file.split(/[\\/]/).pop() ?? file;
      if (base.includes('tesseract') || args.includes('tsv')) {
        return { stdout: highTsv, stderr: '' };
      }
      throw new Error(`unexpected exec call: ${file} ${args.join(' ')}`);
    };
    const mock = mockFetch((requested) =>
      bytesResponse(png, { contentType: 'image/png', url: requested })
    );

    const result = await captureSource(
      { id: 'png-ocr-high', url: 'https://example.test/image-high.png' },
      {
        ...offlineOptions(storeDir, mock.fetchImpl),
        ocr: { enabled: true, lang: 'eng' },
        execFileImpl
      }
    );

    const tesseractCall = execCalls.find((call) => {
      const base = call.file.split(/[\\/]/).pop() ?? call.file;
      return base.includes('tesseract') || call.args.includes('tsv');
    });
    assert(
      'capture OCR: tesseract is invoked for an image when OCR is enabled',
      tesseractCall !== undefined,
      JSON.stringify(execCalls)
    );
    if (tesseractCall !== undefined) {
      const args = tesseractCall.args;
      const langIndex = args.indexOf('-l');
      const psmIndex = args.indexOf('--psm');
      assert(
        'capture OCR: tesseract receives -l eng',
        langIndex >= 0 && args[langIndex + 1] === 'eng',
        args.join(' ')
      );
      assert(
        'capture OCR: tesseract receives --psm 4',
        psmIndex >= 0 && args[psmIndex + 1] === '4',
        args.join(' ')
      );
      assert(
        'capture OCR: tesseract requests TSV output',
        args.includes('tsv'),
        args.join(' ')
      );
    }

    assert(
      'capture OCR: high-confidence image is captured and passes the floor',
      result.status === 'captured' &&
        result.sha256 !== null &&
        result.quality !== null &&
        result.quality.qualityFloorPassed === true &&
        result.quality.flag === undefined &&
        result.quality.ocrMeanConfidence !== null &&
        result.quality.ocrMeanConfidence >= MIN_OCR_MEAN_CONFIDENCE,
      JSON.stringify(result)
    );

    const text = result.dir !== null ? readFileSync(join(result.dir, 'text.txt'), 'utf8') : '';
    assert(
      'capture OCR: stored text reconstructs lines from TSV',
      text.includes('CAPTURE TEST') && text.includes('2026'),
      JSON.stringify(text)
    );
    const verified = verifySpanInCapture(storeDir, result.sha256 ?? '', 'CAPTURE TEST');
    assert(
      'capture OCR: verifySpanInCapture matches high-confidence OCR text',
      verified.status === 'matched' && verified.matchedText === 'CAPTURE TEST',
      JSON.stringify(verified)
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

{
  const work = mkdtempSync(join(tmpdir(), 'deepepisteme-capture-png-ocr-low-'));
  try {
    const storeDir = join(work, 'captures');
    const png = makeTextPng('CAPTURE TEST 2026');
    const lowTsv = tsvForWords([
      { page: 1, line: 1, word: 1, conf: 45, text: 'BLURRY' },
      { page: 1, line: 1, word: 2, conf: 55, text: 'TEXT' }
    ]);
    const execFileImpl: ExecFileImpl = async (file, args) => {
      const base = file.split(/[\\/]/).pop() ?? file;
      if (base.includes('tesseract') || args.includes('tsv')) {
        return { stdout: lowTsv, stderr: '' };
      }
      throw new Error(`unexpected exec call: ${file} ${args.join(' ')}`);
    };
    const mock = mockFetch((requested) =>
      bytesResponse(png, { contentType: 'image/png', url: requested })
    );

    const result = await captureSource(
      { id: 'png-ocr-low', url: 'https://example.test/image-low.png' },
      {
        ...offlineOptions(storeDir, mock.fetchImpl),
        ocr: { enabled: true, lang: 'eng' },
        execFileImpl
      }
    );
    assert(
      'capture OCR: low-confidence OCR fails the floor with low-quality-text',
      result.status === 'unreadable' &&
        result.sha256 !== null &&
        result.quality !== null &&
        result.quality.qualityFloorPassed === false &&
        result.quality.flag === 'low-quality-text' &&
        result.quality.ocrMeanConfidence !== null &&
        result.quality.ocrMeanConfidence < MIN_OCR_MEAN_CONFIDENCE,
      JSON.stringify(result)
    );
    const text = result.dir !== null ? readFileSync(join(result.dir, 'text.txt'), 'utf8') : '';
    assert(
      'capture OCR: low-confidence text is still stored',
      text.includes('BLURRY') && text.includes('TEXT'),
      JSON.stringify(text)
    );
    const verified = verifySpanInCapture(storeDir, result.sha256 ?? '', 'BLURRY');
    assert(
      'capture OCR: low-confidence capture verifies as unreadable, never mismatch',
      verified.verified === false && verified.status === 'unreadable',
      JSON.stringify(verified)
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

{
  const work = mkdtempSync(join(tmpdir(), 'deepepisteme-capture-png-ocr-missing-'));
  try {
    const storeDir = join(work, 'captures');
    const png = makeTextPng('CAPTURE TEST 2026');
    const execFileImpl: ExecFileImpl = async () => {
      const error = new Error('spawn tesseract ENOENT') as NodeJS.ErrnoException;
      error.code = 'ENOENT';
      throw error;
    };
    const mock = mockFetch((requested) =>
      bytesResponse(png, { contentType: 'image/png', url: requested })
    );

    const result = await captureSource(
      { id: 'png-ocr-missing', url: 'https://example.test/image-missing-ocr.png' },
      {
        ...offlineOptions(storeDir, mock.fetchImpl),
        ocr: { enabled: true, lang: 'eng' },
        execFileImpl
      }
    );
    assert(
      'capture OCR: missing tesseract reports ocr-unavailable without crashing',
      result.status === 'unreadable' &&
        result.quality !== null &&
        result.quality.qualityFloorPassed === false &&
        result.quality.flag === 'ocr-unavailable',
      JSON.stringify(result)
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

{
  const work = mkdtempSync(join(tmpdir(), 'deepepisteme-capture-pdf-ocr-'));
  try {
    const storeDir = join(work, 'captures');
    const pdfBytes = buildPdf(['', ''], false);
    const renderedPage = Buffer.from(makeTextPng('ALPHA BETA'));
    const execCalls: Array<{ file: string; args: readonly string[] }> = [];
    let tesseractCounter = 0;
    const execFileImpl: ExecFileImpl = async (file, args) => {
      execCalls.push({ file, args: [...args] });
      const base = file.split(/[\\/]/).pop() ?? file;
      if (base.includes('pdftotext')) {
        return { stdout: '', stderr: '' };
      }
      if (base.includes('pdftoppm')) {
        const valueFlags = new Set([
          '-r',
          '-rx',
          '-ry',
          '-f',
          '-l',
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
        let pageStart = 1;
        let pageEnd = 2;
        let separator = '-';
        let singleFile = false;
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
          if (arg === '-sep') {
            separator = args[i + 1] ?? '-';
            i++;
            continue;
          }
          if (arg === '-singlefile') {
            singleFile = true;
            continue;
          }
          if (valueFlags.has(arg)) {
            i++;
            continue;
          }
          if (arg.startsWith('-')) continue;
          positional.push(arg);
        }
        const prefix = positional[positional.length - 1] ?? '';
        if (prefix === '' || prefix === positional[0]) {
          return { stdout: Buffer.from(renderedPage).toString('latin1'), stderr: '' };
        }
        const outDir = dirname(prefix);
        if (outDir.length > 0) mkdirSync(outDir, { recursive: true });
        for (let page = pageStart; page <= pageEnd; page++) {
          const names = singleFile
            ? [`${prefix}.png`]
            : [
                `${prefix}${separator}${page}.png`,
                `${prefix}-${page}.png`,
                `${prefix}${page}.png`,
                `${prefix}-${String(page).padStart(2, '0')}.png`
              ];
          for (const name of names) writeFileSync(name, renderedPage);
        }
        return { stdout: '', stderr: '' };
      }
      if (base.includes('tesseract')) {
        const input = args.find((arg) => /\.png$/i.test(arg)) ?? '';
        let page = 1;
        const match = /(?:^|[-_/])(\d+)\.png$/i.exec(input);
        if (match && match[1] !== undefined) {
          page = Number(match[1]);
        } else {
          tesseractCounter++;
          page = tesseractCounter;
        }
        const tsv =
          page >= 2
            ? tsvForWords([
                { page, line: 1, word: 1, conf: 80, text: 'GAMMA' },
                { page, line: 1, word: 2, conf: 80, text: 'DELTA' },
                { page, line: 1, word: 3, conf: 80, text: 'EPSILON' }
              ])
            : tsvForWords([
                { page, line: 1, word: 1, conf: 90, text: 'ALPHA' },
                { page, line: 1, word: 2, conf: 90, text: 'BETA' }
              ]);
        return { stdout: tsv, stderr: '' };
      }
      throw new Error(`unexpected exec call: ${file} ${args.join(' ')}`);
    };
    const mock = mockFetch((requested) =>
      bytesResponse(pdfBytes, { contentType: 'application/pdf', url: requested })
    );

    const result = await captureSource(
      { id: 'pdf-ocr', url: 'https://example.test/scanned.pdf' },
      {
        ...offlineOptions(storeDir, mock.fetchImpl),
        ocr: { enabled: true, lang: 'eng' },
        execFileImpl
      }
    );

    const pngRenderCalls = execCalls.filter((call) => {
      const base = call.file.split(/[\\/]/).pop() ?? call.file;
      return base.includes('pdftoppm');
    });
    const tesseractCalls = execCalls.filter((call) => {
      const base = call.file.split(/[\\/]/).pop() ?? call.file;
      return base.includes('tesseract');
    });
    assert(
      'capture scanned PDF OCR: pdftoppm is invoked before tesseract per page',
      pngRenderCalls.length >= 1 && tesseractCalls.length === 2,
      JSON.stringify(execCalls.map((call) => [call.file, call.args]))
    );
    assert(
      'capture scanned PDF OCR: capture passes the floor with weighted mean confidence',
      result.status === 'captured' &&
        result.sha256 !== null &&
        result.quality !== null &&
        result.quality.qualityFloorPassed === true &&
        result.quality.ocrMeanConfidence !== null &&
        Math.abs(result.quality.ocrMeanConfidence - 84) < 0.01,
      JSON.stringify(result.quality)
    );

    const dir = join(storeDir, result.sha256 ?? '');
    const text = readFileSync(join(dir, 'text.txt'), 'utf8');
    const offsets = JSON.parse(readFileSync(join(dir, 'offsets.json'), 'utf8')) as CaptureOffsets;
    assert(
      'capture scanned PDF OCR: multi-page offsets cover both pages',
      offsets.pages.length === 2 &&
        offsets.pages[0]?.page === 1 &&
        offsets.pages[1]?.page === 2,
      JSON.stringify(offsets.pages)
    );
    const textBuf = Buffer.from(text, 'utf8');
    const pageOne = offsets.pages[0];
    const pageTwo = offsets.pages[1];
    assert(
      'capture scanned PDF OCR: page ranges slice to each page OCR text',
      pageOne !== undefined &&
        pageTwo !== undefined &&
        textBuf
          .subarray(pageOne.startByte, pageOne.endByte)
          .toString('utf8')
          .includes('ALPHA BETA') &&
        textBuf
          .subarray(pageTwo.startByte, pageTwo.endByte)
          .toString('utf8')
          .includes('GAMMA DELTA EPSILON'),
      JSON.stringify({ text, pages: offsets.pages })
    );

    const verifiedPageTwo = verifySpanInCapture(storeDir, result.sha256 ?? '', 'GAMMA DELTA', {
      page: 2
    });
    assert(
      'capture scanned PDF OCR: page 2 locator matches second page',
      verifiedPageTwo.status === 'matched' &&
        verifiedPageTwo.page === 2 &&
        verifiedPageTwo.pageEnd === 2,
      JSON.stringify(verifiedPageTwo)
    );
    const wrongPage = verifySpanInCapture(storeDir, result.sha256 ?? '', 'ALPHA', { page: 2 });
    assert(
      'capture scanned PDF OCR: page 2 locator rejects page 1 quote as mismatch',
      wrongPage.status === 'mismatch',
      JSON.stringify(wrongPage)
    );
    const verifiedPageOne = verifySpanInCapture(storeDir, result.sha256 ?? '', 'ALPHA', {
      page: 1
    });
    assert(
      'capture scanned PDF OCR: page 1 locator matches first page',
      verifiedPageOne.status === 'matched' && verifiedPageOne.page === 1,
      JSON.stringify(verifiedPageOne)
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

{
  const work = mkdtempSync(join(tmpdir(), 'deepepisteme-capture-ocr-upgrade-'));
  try {
    const storeDir = join(work, 'captures');
    const png = makeTextPng('CAPTURE TEST 2026');
    const url = 'https://example.test/upgrade.png';
    const mock = mockFetch((requested) =>
      bytesResponse(png, { contentType: 'image/png', url: requested })
    );
    const base = offlineOptions(storeDir, mock.fetchImpl);

    const noOcrCalls: Array<{ file: string; args: readonly string[] }> = [];
    const noOcrExec: ExecFileImpl = async (file, args) => {
      noOcrCalls.push({ file, args: [...args] });
      throw new Error('exec must not run with OCR disabled');
    };
    const first = await captureSource(
      { id: 'upgrade', url },
      { ...base, execFileImpl: noOcrExec }
    );
    assert(
      'capture OCR upgrade: first non-OCR image capture is unreadable and stores raw bytes',
      first.status === 'unreadable' &&
        first.sha256 !== null &&
        first.quality !== null &&
        first.quality.qualityFloorPassed === false &&
        noOcrCalls.length === 0,
      JSON.stringify(first)
    );
    const ocrTsv = tsvForWords([
      { page: 1, line: 1, word: 1, conf: 95, text: 'CAPTURE' },
      { page: 1, line: 1, word: 2, conf: 93, text: 'TEST' },
      { page: 1, line: 1, word: 3, conf: 91, text: '2026' }
    ]);
    const ocrCalls: Array<{ file: string; args: readonly string[] }> = [];
    const ocrExec: ExecFileImpl = async (file, args) => {
      ocrCalls.push({ file, args: [...args] });
      const baseName = file.split(/[\\/]/).pop() ?? file;
      if (baseName.includes('tesseract') || args.includes('tsv')) {
        return { stdout: ocrTsv, stderr: '' };
      }
      throw new Error(`unexpected exec call: ${file} ${args.join(' ')}`);
    };

    const second = await captureSource(
      { id: 'upgrade', url },
      { ...base, ocr: { enabled: true, lang: 'eng' }, execFileImpl: ocrExec }
    );
    let upgraded: CaptureResult = second;
    if (second.quality?.qualityFloorPassed !== true) {
      upgraded = await captureSource(
        { id: 'upgrade', url },
        {
          ...base,
          ocr: { enabled: true, lang: 'eng' },
          execFileImpl: ocrExec,
          forceReextract: true
        }
      );
    }
    assert(
      'capture OCR upgrade: enabling OCR on a stored low-quality image upgrades extraction',
      upgraded.sha256 === first.sha256 &&
        (upgraded.status === 'captured' || upgraded.status === 'deduplicated') &&
        upgraded.quality !== null &&
        upgraded.quality.qualityFloorPassed === true &&
        upgraded.quality.flag === undefined &&
        ocrCalls.length >= 1,
      JSON.stringify({ upgraded, ocrCalls })
    );
    const metaAfter = JSON.parse(
      readFileSync(join(storeDir, first.sha256 ?? '', 'meta.json'), 'utf8')
    ) as CaptureMeta;
    const textAfter = readFileSync(join(storeDir, first.sha256 ?? '', 'text.txt'), 'utf8');
    assert(
      'capture OCR upgrade: stored meta and text now reflect OCR',
      metaAfter.quality.qualityFloorPassed === true &&
        metaAfter.quality.ocrMeanConfidence !== null &&
        metaAfter.quality.ocrMeanConfidence >= MIN_OCR_MEAN_CONFIDENCE &&
        textAfter.includes('CAPTURE TEST') &&
        textAfter.includes('2026'),
      JSON.stringify({ extractor: metaAfter.extractor, quality: metaAfter.quality, textAfter })
    );
    const verified = verifySpanInCapture(storeDir, first.sha256 ?? '', 'CAPTURE TEST 2026', {
      normalizeWhitespace: true
    });
    assert(
      'capture OCR upgrade: span verification works on the upgraded capture',
      verified.status === 'matched',
      JSON.stringify(verified)
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// 12. Hard quality floor through captureSource
// ---------------------------------------------------------------------------

{
  const work = mkdtempSync(join(tmpdir(), 'deepepisteme-capture-quality-'));
  try {
    const storeDir = join(work, 'captures');
    const damagedHtml =
      '<html><body><main><p>Damaged \uFFFD\uFFFD\uFFFD\uFFFD text about \uFFFD records.</p></main></body></html>';
    const mock = mockFetch((requested) =>
      bytesResponse(damagedHtml, { contentType: 'text/html; charset=utf-8', url: requested })
    );
    const result = await captureSource(
      { id: 'damaged', url: 'https://example.test/damaged' },
      offlineOptions(storeDir, mock.fetchImpl)
    );
    assert(
      'quality floor: replacement characters make the capture unreadable with low-quality-text',
      result.status === 'unreadable' &&
        result.sha256 !== null &&
        result.quality !== null &&
        result.quality.qualityFloorPassed === false &&
        result.quality.flag === 'low-quality-text' &&
        result.quality.unreadableRatio > MAX_UNREADABLE_RATIO,
      JSON.stringify(result)
    );
    const verified = verifySpanInCapture(storeDir, result.sha256 ?? '', 'records');
    assert(
      'quality floor: verifySpanInCapture on unreadable capture returns unreadable',
      verified.verified === false && verified.status === 'unreadable',
      JSON.stringify(verified)
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

{
  const work = mkdtempSync(join(tmpdir(), 'deepepisteme-capture-empty-html-'));
  try {
    const storeDir = join(work, 'captures');
    const emptyHtml = '<html><body><header>Only a header</header></body></html>';
    const mock = mockFetch((requested) =>
      bytesResponse(emptyHtml, { contentType: 'text/html; charset=utf-8', url: requested })
    );
    const result = await captureSource(
      { id: 'empty-html', url: 'https://example.test/empty' },
      offlineOptions(storeDir, mock.fetchImpl)
    );
    assert(
      'quality floor: empty HTML body fails with low-quality-text and unreadable status',
      result.status === 'unreadable' &&
        result.sha256 !== null &&
        result.quality !== null &&
        result.quality.qualityFloorPassed === false &&
        result.quality.flag === 'low-quality-text',
      JSON.stringify(result)
    );
    const verified = verifySpanInCapture(storeDir, result.sha256 ?? '', 'anything');
    assert(
      'quality floor: empty HTML capture verifies as unreadable',
      verified.status === 'unreadable',
      JSON.stringify(verified)
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

{
  const mojibakeHtml = `<main><p>${'Ã©â€™ '.repeat(6)}</p></main>`;
  const doc = extractHtml(mojibakeHtml);
  const quality = evaluateQuality({
    text: doc.text,
    unreadableRatio: doc.unreadableRatio,
    boilerplateRatio: doc.boilerplateRatio,
    ocrMeanConfidence: doc.ocrMeanConfidence
  });
  assert(
    'quality floor: UTF-8-as-Latin-1 mojibake fails with low-quality-text',
    quality.qualityFloorPassed === false &&
      quality.flag === 'low-quality-text' &&
      quality.unreadableRatio > MAX_UNREADABLE_RATIO,
    JSON.stringify({ text: doc.text, quality })
  );

  const c1Doc = extractHtml('<main><p>Bad \u0080\u0093\u0094\u0095 text here.</p></main>');
  const c1Quality = evaluateQuality({
    text: c1Doc.text,
    unreadableRatio: c1Doc.unreadableRatio,
    boilerplateRatio: c1Doc.boilerplateRatio,
    ocrMeanConfidence: c1Doc.ocrMeanConfidence
  });
  assert(
    'quality floor: C1 control characters fail with low-quality-text',
    c1Quality.qualityFloorPassed === false && c1Quality.flag === 'low-quality-text',
    JSON.stringify({ text: c1Doc.text, quality: c1Quality })
  );
}

// ---------------------------------------------------------------------------
// 13. Span verification in a manually written store
// ---------------------------------------------------------------------------

{
  const work = mkdtempSync(join(tmpdir(), 'deepepisteme-capture-verify-'));
  try {
    const storeDir = join(work, 'captures');
    const text =
      'Café € costs 5 dollars.\n' +
      'The  quick   brown\n' +
      'fox jumps over the lazy dog.\n' +
      'First alpha line.\n' +
      'Middle filler line.\n' +
      'Second alpha line.';
    const manual = makeManualCapture(storeDir, '<p>manual</p>', text);
    const textBuf = Buffer.from(text, 'utf8');

    const euroQuote = '€ costs';
    const euroStart = textBuf.indexOf(Buffer.from(euroQuote, 'utf8'));
    const euroEnd = euroStart + Buffer.byteLength(euroQuote, 'utf8');
    const euroVerify = verifySpanInCapture(storeDir, manual.sha256, euroQuote);
    assert(
      'verifySpanInCapture: multi-byte quote uses exact UTF-8 byte offsets, not UTF-16 indices',
      euroStart === 6 &&
        text.indexOf(euroQuote) === 5 &&
        euroVerify.verified === true &&
        euroVerify.status === 'matched' &&
        euroVerify.sha256 === manual.sha256 &&
        euroVerify.startByte === euroStart &&
        euroVerify.endByte === euroEnd &&
        euroVerify.startLine === 1 &&
        euroVerify.endLine === 1 &&
        euroVerify.page === null &&
        euroVerify.pageEnd === null &&
        euroVerify.matchedText === euroQuote,
      JSON.stringify({ euroVerify, euroStart, utf16: text.indexOf(euroQuote) })
    );
    assert(
      'verifySpanInCapture: matchedText equals the exact original byte slice',
      euroVerify.matchedText !== null &&
        euroVerify.startByte !== null &&
        euroVerify.endByte !== null &&
        textBuf.subarray(euroVerify.startByte, euroVerify.endByte).toString('utf8') ===
          euroVerify.matchedText
    );

    const firstOccurrence = verifySpanInCapture(storeDir, manual.sha256, 'alpha');
    const firstLineOffset = manual.offsets.lines[3];
    assert(
      'verifySpanInCapture: exact match reports the first match and its line',
      firstOccurrence.status === 'matched' &&
        firstOccurrence.matchedText === 'alpha' &&
        firstOccurrence.startLine === 4 &&
        firstOccurrence.endLine === 4 &&
        firstLineOffset !== undefined &&
        firstOccurrence.startByte !== null &&
        firstOccurrence.startByte >= firstLineOffset.startByte &&
        firstOccurrence.startByte <= firstLineOffset.endByte,
      JSON.stringify(firstOccurrence)
    );

    const lineSixStart = byteOffsetOfLine(text, 6);
    const expectedLineSixAlpha = textBuf.indexOf(Buffer.from('alpha', 'utf8'), lineSixStart);
    const lineSixVerify = verifySpanInCapture(storeDir, manual.sha256, 'alpha', {
      startLine: 6,
      endLine: 6
    });
    assert(
      'verifySpanInCapture: startLine and endLine locator narrows the match to line 6',
      lineSixVerify.status === 'matched' &&
        lineSixVerify.startLine === 6 &&
        lineSixVerify.endLine === 6 &&
        lineSixVerify.startByte === expectedLineSixAlpha &&
        lineSixVerify.matchedText === 'alpha',
      JSON.stringify({ lineSixVerify, expectedLineSixAlpha })
    );

    const lineFourVerify = verifySpanInCapture(storeDir, manual.sha256, 'alpha', {
      startLine: 4,
      endLine: 4
    });
    assert(
      'verifySpanInCapture: line locator also narrows to line 4',
      lineFourVerify.status === 'matched' && lineFourVerify.startLine === 4,
      JSON.stringify(lineFourVerify)
    );

    const missingInLine = verifySpanInCapture(storeDir, manual.sha256, 'alpha', {
      startLine: 5,
      endLine: 5
    });
    assert(
      'verifySpanInCapture: line locator without the quote returns mismatch',
      missingInLine.verified === false && missingInLine.status === 'mismatch',
      JSON.stringify(missingInLine)
    );

    const rangeMiss = verifySpanInCapture(storeDir, manual.sha256, 'alpha', {
      startLine: 2,
      endLine: 3
    });
    assert(
      'verifySpanInCapture: line range without the quote returns mismatch',
      rangeMiss.status === 'mismatch',
      JSON.stringify(rangeMiss)
    );

    const outOfRange = verifySpanInCapture(storeDir, manual.sha256, 'alpha', {
      startLine: 99,
      endLine: 100
    });
    assert(
      'verifySpanInCapture: out-of-range line locator is rejected',
      outOfRange.verified === false &&
        (outOfRange.status === 'mismatch' || outOfRange.status === 'invalid-input'),
      JSON.stringify(outOfRange)
    );

    const wrappedRaw = 'quick   brown\nfox';
    const wrappedStart = textBuf.indexOf(Buffer.from(wrappedRaw, 'utf8'));
    const wrappedEnd = wrappedStart + Buffer.byteLength(wrappedRaw, 'utf8');
    const withoutNormalize = verifySpanInCapture(storeDir, manual.sha256, 'quick brown fox');
    assert(
      'verifySpanInCapture: wrapped quote with single spaces does not match without normalization',
      withoutNormalize.status === 'mismatch',
      JSON.stringify(withoutNormalize)
    );
    const normalized = verifySpanInCapture(storeDir, manual.sha256, 'quick brown fox', {
      normalizeWhitespace: true
    });
    assert(
      'verifySpanInCapture: normalizeWhitespace matches wrapped and extra-space quote with exact original offsets',
      normalized.verified === true &&
        normalized.status === 'matched' &&
        normalized.startByte === wrappedStart &&
        normalized.endByte === wrappedEnd &&
        normalized.startLine === 2 &&
        normalized.endLine === 3 &&
        normalized.page === null &&
        normalized.pageEnd === null &&
        normalized.matchedText === wrappedRaw &&
        normalized.matchedText !== null &&
        normalized.matchedText.replace(/\s+/g, ' ') === 'quick brown fox',
      JSON.stringify({ normalized, wrappedStart, wrappedEnd })
    );
    assert(
      'verifySpanInCapture: normalized matchedText equals the exact original byte slice',
      normalized.matchedText !== null &&
        normalized.startByte !== null &&
        normalized.endByte !== null &&
        textBuf.subarray(normalized.startByte, normalized.endByte).toString('utf8') ===
          normalized.matchedText
    );

    const mismatch = verifySpanInCapture(storeDir, manual.sha256, 'not in the document');
    assert(
      'verifySpanInCapture: absent quote returns mismatch with null offsets',
      mismatch.verified === false &&
        mismatch.status === 'mismatch' &&
        mismatch.matchedText === null &&
        mismatch.startByte === null &&
        mismatch.endByte === null &&
        mismatch.startLine === null &&
        mismatch.endLine === null &&
        mismatch.page === null &&
        mismatch.pageEnd === null,
      JSON.stringify(mismatch)
    );

    const traversal = verifySpanInCapture(storeDir, '../etc/passwd', 'anything');
    assert(
      'verifySpanInCapture: path-traversal sha256 is rejected as invalid-input',
      traversal.verified === false &&
        traversal.status === 'invalid-input' &&
        traversal.matchedText === null &&
        traversal.startByte === null,
      JSON.stringify(traversal)
    );

    const malformedSha = verifySpanInCapture(storeDir, 'not-a-hash', 'anything');
    assert(
      'verifySpanInCapture: malformed sha256 is rejected as invalid-input',
      malformedSha.verified === false && malformedSha.status === 'invalid-input',
      JSON.stringify(malformedSha)
    );

    const missing = verifySpanInCapture(storeDir, '0'.repeat(64), 'anything');
    assert(
      'verifySpanInCapture: unknown capture hash returns missing-capture',
      missing.verified === false &&
        missing.status === 'missing-capture' &&
        missing.matchedText === null &&
        missing.sha256 === '0'.repeat(64),
      JSON.stringify(missing)
    );

    const badManual = makeManualCapture(storeDir, '<p>bad capture</p>', 'Text with alpha inside.', {
      qualityFloorPassed: false,
      qualityFlag: 'low-quality-text'
    });
    const unreadableMatch = verifySpanInCapture(storeDir, badManual.sha256, 'alpha');
    const unreadableMismatch = verifySpanInCapture(storeDir, badManual.sha256, 'absent words');
    assert(
      'verifySpanInCapture: failed quality floor returns unreadable for matching and absent quotes',
      unreadableMatch.verified === false &&
        unreadableMatch.status === 'unreadable' &&
        unreadableMismatch.verified === false &&
        unreadableMismatch.status === 'unreadable' &&
        unreadableMatch.matchedText === null,
      JSON.stringify({ unreadableMatch, unreadableMismatch })
    );

    const lineOne = manual.offsets.lines[0];
    const lineTwo = manual.offsets.lines[1];
    assert(
      'mapByteSpanToLocation: single line span maps in a page-less capture',
      lineOne !== undefined &&
        (() => {
          const mapped = mapByteSpanToLocation(manual.offsets, lineOne.startByte, lineOne.endByte);
          return (
            mapped.startLine === 1 &&
            mapped.endLine === 1 &&
            mapped.page === null &&
            mapped.pageEnd === null
          );
        })()
    );
    assert(
      'mapByteSpanToLocation: span crossing a newline reports start and end lines',
      lineOne !== undefined &&
        lineTwo !== undefined &&
        (() => {
          const mapped = mapByteSpanToLocation(
            manual.offsets,
            lineOne.startByte,
            lineTwo.startByte + 3
          );
          return mapped.startLine === 1 && mapped.endLine === 2;
        })()
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// 14. CLI: usage errors and a local HTTP server capture
// ---------------------------------------------------------------------------

{
  const bad = runCli(['capture', 'some-deployment', '--bogus']);
  assert(
    'cli: capture with bad flags exits 2',
    bad.status === 2,
    `${bad.status} ${bad.stdout}${bad.stderr}`
  );
  assert(
    'cli: capture usage error prints the capture usage line',
    bad.stderr.includes('deepepisteme capture <dir>') &&
      bad.stderr.includes('--ocr-en') &&
      bad.stderr.includes('--no-wayback'),
    bad.stderr
  );
}

{
  const work = mkdtempSync(join(ROOT, '.tmp-capture-cli-'));
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(
      '<!doctype html><html><body><main><h1>CLI Capture Page</h1>' +
        '<p>The local capture pipeline stores this verifiable sentence.</p></main></body></html>'
    );
  });
  try {
    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
    const address = server.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;
    const url = `http://127.0.0.1:${port}/source`;

    const depDir = initDeployment(join(work, 'deployment'), {
      template: 'minimal',
      name: 'Capture CLI Test',
      engineSpecifier: pathToFileURL(join(ROOT, 'src', 'index.ts')).href
    }).dir;
    writeFileSync(
      join(depDir, 'data', 'sources.yaml'),
      [
        '- id: local-source',
        '  title: "Local test source"',
        '  publisher: "Test Publisher"',
        '  date: "2026-01-15"',
        `  url: ${url}`,
        '  tier: 2',
        '  lang: en',
        ''
      ].join('\n'),
      'utf8'
    );

    const capturesDir = join(work, 'captures-out');
    const run = await runCliAsync([
      'capture',
      depDir,
      '--out',
      capturesDir,
      '--no-wayback'
    ]);
    assert(
      'cli: capture against a local server exits 0',
      run.status === 0,
      `${run.status} ${run.stdout}${run.stderr}`
    );
    const lines = run.stdout
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    assert('cli: capture emits one JSONL line per source', lines.length === 1, run.stdout);
    let row: Record<string, unknown> = {};
    try {
      row = JSON.parse(lines[0] ?? '{}') as Record<string, unknown>;
    } catch {
      row = {};
    }
    assert(
      'cli: capture JSONL row carries id, url, status and sha256',
      row['id'] === 'local-source' &&
        row['url'] === url &&
        row['status'] === 'captured' &&
        typeof row['sha256'] === 'string' &&
        /^[0-9a-f]{64}$/.test(row['sha256'] as string),
      JSON.stringify(row)
    );
    const quality = row['quality'] as { qualityFloorPassed?: boolean } | null | undefined;
    assert(
      'cli: capture JSONL row carries quality, reused and wrote',
      quality !== null &&
        quality !== undefined &&
        quality.qualityFloorPassed === true &&
        row['reused'] === false &&
        row['wrote'] === true,
      JSON.stringify(row)
    );
    const sha = typeof row['sha256'] === 'string' ? row['sha256'] : '';
    assert(
      'cli: capture wrote the content-addressed capture files',
      sha.length === 64 &&
        existsSync(join(capturesDir, sha, 'raw.html')) &&
        existsSync(join(capturesDir, sha, 'text.txt')) &&
        existsSync(join(capturesDir, sha, 'offsets.json')) &&
        existsSync(join(capturesDir, sha, 'meta.json')),
      join(capturesDir, sha)
    );
    if (sha.length === 64) {
      const verified = verifySpanInCapture(
        capturesDir,
        sha,
        'local capture pipeline stores this verifiable sentence'
      );
      assert(
        'cli: captured span verifies against the CLI capture store',
        verified.status === 'matched' && verified.verified === true,
        JSON.stringify(verified)
      );
    } else {
      assert('cli: captured span verifies against the CLI capture store', false, 'missing sha256');
    }
  } finally {
    if (server.listening) {
      server.closeAllConnections();
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
    rmSync(work, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// 15. Guarded real local smoke tests (skipped when binaries are absent)
// ---------------------------------------------------------------------------

function hasTesseractEng(): boolean {
  const probe = spawnSync('tesseract', ['--list-langs'], { encoding: 'utf8' });
  if (probe.error) return false;
  const output = `${probe.stdout ?? ''}\n${probe.stderr ?? ''}`;
  return probe.status === 0 && /(^|\n)eng\r?(\n|$)/.test(output);
}

if (!hasTesseractEng()) {
  console.log('  - skipped: tesseract with eng language data is not installed');
} else {
  const work = mkdtempSync(join(tmpdir(), 'deepepisteme-capture-tesseract-'));
  try {
    const png = makeTextPng('CAPTURE TEST 2026');
    const mock = mockFetch((requested) =>
      bytesResponse(png, { contentType: 'image/png', url: requested })
    );
    const storeDir = join(work, 'captures');
    const result = await captureSource(
      { id: 'smoke-tesseract', url: 'https://example.test/smoke.png' },
      {
        ...offlineOptions(storeDir, mock.fetchImpl),
        timeoutMs: 20000,
        ocr: { enabled: true, lang: 'eng' }
      }
    );
    const text =
      result.dir !== null && existsSync(join(result.dir, 'text.txt'))
        ? readFileSync(join(result.dir, 'text.txt'), 'utf8')
        : '';
    const detail = `status=${result.status} conf=${String(result.quality?.ocrMeanConfidence)} text=${JSON.stringify(text)}`;
    assert(
      'smoke: real tesseract OCR passes the quality floor',
      result.status === 'captured' && result.quality?.qualityFloorPassed === true,
      detail
    );
    assert(
      'smoke: real tesseract OCR text contains CAPTURE and 2026',
      /CAPTURE/i.test(text) && text.includes('2026'),
      detail
    );
    if (result.sha256 !== null) {
      const verified = verifySpanInCapture(storeDir, result.sha256, 'CAPTURE');
      assert(
        'smoke: real tesseract capture verifies a span',
        verified.status === 'matched',
        `${verified.status} ${detail}`
      );
    } else {
      assert('smoke: real tesseract capture verifies a span', false, detail);
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

{
  const probe = spawnSync('pdftotext', ['-v'], { encoding: 'utf8' });
  if (probe.error) {
    console.log('  - skipped: pdftotext is not installed');
  } else {
    const work = mkdtempSync(join(tmpdir(), 'deepepisteme-capture-pdftotext-'));
    try {
      const pdfBytes = buildPdf(['REAL PDF SMOKE 2026'], false);
      const mock = mockFetch((requested) =>
        bytesResponse(pdfBytes, { contentType: 'application/pdf', url: requested })
      );
      const storeDir = join(work, 'captures');
      const result = await captureSource(
        { id: 'smoke-pdftotext', url: 'https://example.test/smoke.pdf' },
        offlineOptions(storeDir, mock.fetchImpl)
      );
      const text =
        result.dir !== null && existsSync(join(result.dir, 'text.txt'))
          ? readFileSync(join(result.dir, 'text.txt'), 'utf8')
          : '';
      const detail = `status=${result.status} extractor=${String(result.extractor)} text=${JSON.stringify(text)}`;
      assert(
        'smoke: real pdftotext extracts the PDF text layer',
        result.status === 'captured' &&
          result.quality?.qualityFloorPassed === true &&
          result.extractor !== 'pdf-basic' &&
          text.includes('REAL') &&
          text.includes('2026'),
        detail
      );
      if (result.sha256 !== null) {
        const verified = verifySpanInCapture(storeDir, result.sha256, 'REAL PDF SMOKE 2026');
        assert(
          'smoke: real pdftotext capture verifies a span',
          verified.status === 'matched',
          `${verified.status} ${detail}`
        );
      } else {
        assert('smoke: real pdftotext capture verifies a span', false, detail);
      }
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }
}

console.log(`\n  ${passes} passed, ${failures} failed\n`);
if (failures) process.exit(1);
