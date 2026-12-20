/**
 * ops/capture.ts: content-addressed source capture store.
 *
 * Fetches source URLs politely, stores the raw response bytes under their
 * SHA-256 content address together with normalized extracted text, exact
 * UTF-8 byte and line offsets, and metadata. Supports HTML extraction,
 * pdftotext with a built-in pdf-basic fallback, optional local OCR through
 * tesseract for images and scanned PDFs, Wayback fallback, URL caching,
 * content deduplication, and span verification against stored captures.
 */

import { createHash, randomBytes } from 'node:crypto';
import { execFile as nodeExecFile } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { inflateSync } from 'node:zlib';
import {
  DEFAULT_DELAY_MS,
  DEFAULT_MAX_RETRIES,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_WAYBACK_API,
  decodeEntities,
  normalizeUrlForCompare,
  parseWayback,
  type WaybackSnapshot
} from './precheck.ts';
import {
  classifyExecError,
  detectTextDirection,
  mimeTypeForImageExtension,
  parseTesseractTsvDetailed,
  validateOcrLang,
  type CaptureBBox,
  type ParsedTesseractTsv,
  type TextDirection,
  type VisionFallbackAdapter,
  type VisionFallbackBlock,
  type VisionFallbackProvenance,
  type VisionFallbackResponse
} from './capture-ocr.ts';
import {
  extractTablesFromHtml,
  extractTablesFromText,
  extractTablesFromTsv,
  type CaptureTable,
  type CaptureTablesArtifact
} from './capture-tables.ts';

export * from './capture-ocr.ts';
export * from './capture-tables.ts';

// ---------------------------------------------------------------------------
// Constants and public types
// ---------------------------------------------------------------------------

export const CAPTURE_SCHEMA_VERSION = 1;
export const DEFAULT_CAPTURE_USER_AGENT = 'deepepisteme-capture';
export const DEFAULT_MAX_BODY_BYTES = 16 * 1024 * 1024;
export const DEFAULT_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_UNREADABLE_RATIO = 0.05;
export const MIN_OCR_MEAN_CONFIDENCE = 80;
export const DEFAULT_OCR_LANG = 'eng';
export const DEFAULT_OCR_PSM = 4;

const DEFAULT_PDFTOTEXT_BIN = 'pdftotext';
const DEFAULT_PDFTOPPM_BIN = 'pdftoppm';
const DEFAULT_TESSERACT_BIN = 'tesseract';

const ALLOWED_EXTENSIONS = new Set([
  'html',
  'pdf',
  'png',
  'jpg',
  'tiff',
  'webp',
  'gif',
  'bmp',
  'txt',
  'json',
  'xml',
  'bin'
]);

const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'tiff', 'webp', 'gif', 'bmp']);

export type CaptureFlag = 'low-quality-text' | 'ocr-unavailable' | 'extractor-error';

export type CaptureStatus =
  | 'captured'
  | 'cached'
  | 'deduplicated'
  | 'wayback'
  | 'unreadable'
  | 'dead'
  | 'blocked'
  | 'timeout';

export interface CaptureSource {
  id: string;
  url: string;
}

export interface CaptureOcrOptions {
  enabled: boolean;
  lang?: string;
  psm?: number;
  tesseractBin?: string;
  pdftoppmBin?: string;
}

export type ExecFileImpl = (
  file: string,
  args: readonly string[],
  options?: { encoding?: 'utf8'; timeout?: number; maxBuffer?: number }
) => Promise<{ stdout: string; stderr: string }>;

export interface CaptureOptions {
  storeDir: string;
  userAgent?: string;
  delayMs?: number;
  timeoutMs?: number;
  maxRetries?: number;
  maxBodyBytes?: number;
  cacheTtlMs?: number;
  waybackApi?: string | null;
  ocr?: CaptureOcrOptions;
  visionFallback?: VisionFallbackAdapter;
  extractTables?: boolean;
  pdftotextBin?: string;
  fetchImpl?: typeof fetch;
  execFileImpl?: ExecFileImpl;
  now?: () => Date;
  forceReextract?: boolean;
}

export interface CaptureQuality {
  unreadableRatio: number;
  boilerplateRatio: number;
  ocrMeanConfidence: number | null;
  qualityFloorPassed: boolean;
  flag?: CaptureFlag;
}

export interface CaptureMeta {
  schemaVersion: number;
  sha256: string;
  requestedUrl: string;
  finalUrl: string | null;
  httpStatus: number | null;
  fetchedAt: string;
  contentType: string | null;
  rawExtension: string;
  rawByteLength: number;
  waybackSnapshotUrl: string | null;
  extractor: string;
  extractorVersion: string;
  quality: CaptureQuality;
  ocrLang?: string;
  readingDirection?: TextDirection;
  columnCount?: 1 | 2;
  columnDetectionConfidence?: number;
  visionFallback?: VisionFallbackProvenance;
  tableCount?: number;
}

export interface CapturePageOffset {
  page: number;
  startByte: number;
  endByte: number;
  startLine: number;
  endLine: number;
}

export interface CaptureLineOffset {
  line: number;
  page: number | null;
  startByte: number;
  endByte: number;
  bbox?: CaptureBBox;
}

export interface CaptureBlockOffset {
  index: number;
  page: number | null;
  tag: string;
  startByte: number;
  endByte: number;
  startLine: number;
  endLine: number;
}

export interface CaptureOffsets {
  schemaVersion: number;
  sha256: string;
  byteLength: number;
  lineCount: number;
  pages: CapturePageOffset[];
  lines: CaptureLineOffset[];
  blocks: CaptureBlockOffset[];
  bboxes?: CaptureBBox[];
}

export interface CaptureResult {
  id: string;
  url: string;
  status: CaptureStatus;
  sha256: string | null;
  dir: string | null;
  httpStatus: number | null;
  finalUrl: string | null;
  waybackSnapshotUrl: string | null;
  extractor: string | null;
  quality: CaptureQuality | null;
  meta: CaptureMeta | null;
  reused: boolean;
  wrote: boolean;
  error?: string;
  flag?: CaptureFlag;
}

export interface CaptureSpanLocator {
  page?: number;
  startLine?: number;
  endLine?: number;
  startByte?: number;
  endByte?: number;
  normalizeWhitespace?: boolean;
}

export type SpanVerificationStatus =
  | 'matched'
  | 'mismatch'
  | 'unreadable'
  | 'missing-capture'
  | 'invalid-input';

export interface SpanVerificationResult {
  verified: boolean;
  status: SpanVerificationStatus;
  sha256: string;
  startByte: number | null;
  endByte: number | null;
  page: number | null;
  pageEnd: number | null;
  startLine: number | null;
  endLine: number | null;
  matchedText: string | null;
  reason?: string;
}

export interface ExtractedDocument {
  text: string;
  pages: CapturePageOffset[];
  lines: CaptureLineOffset[];
  blocks: CaptureBlockOffset[];
  boilerplateRatio: number;
  unreadableRatio: number;
  ocrMeanConfidence: number | null;
  extractor: string;
  extractorVersion: string;
  flag?: CaptureFlag;
  error?: string;
  bboxes?: CaptureBBox[];
  ocrLang?: string;
  readingDirection?: TextDirection;
  columnCount?: 1 | 2;
  columnDetectionConfidence?: number;
  visionFallback?: VisionFallbackProvenance;
  rawTsvPages?: Array<{ page: number; tsv: string }>;
}

// ---------------------------------------------------------------------------
// Small pure helpers
// ---------------------------------------------------------------------------

function round6(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function byteLengthOf(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

function countNewlines(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) count++;
  }
  return count;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * Fraction of code points that look unreadable: replacement characters,
 * C0/C1 controls, DEL, lone surrogates, private use characters, and classic
 * UTF-8-decoded-as-Latin-1 mojibake pairs and triples.
 */
export function computeUnreadableRatio(text: string): number {
  const codePoints = Array.from(text);
  const total = codePoints.length;
  if (total === 0) return 0;

  const isE2Third = (cp: number): boolean =>
    (cp >= 0x80 && cp <= 0xbf) ||
    cp === 0x0152 ||
    cp === 0x0153 ||
    cp === 0x0160 ||
    cp === 0x0161 ||
    cp === 0x0178 ||
    cp === 0x017d ||
    cp === 0x017e ||
    cp === 0x0192 ||
    cp === 0x02c6 ||
    cp === 0x02dc ||
    (cp >= 0x2018 && cp <= 0x203a) ||
    cp === 0x20ac ||
    cp === 0x2122;

  let unreadable = 0;
  let index = 0;
  while (index < total) {
    const cp = codePoints[index]!.codePointAt(0) ?? 0;
    const next = index + 1 < total ? codePoints[index + 1]!.codePointAt(0) ?? 0 : -1;
    const next2 = index + 2 < total ? codePoints[index + 2]!.codePointAt(0) ?? 0 : -1;

    if ((cp === 0x00c3 || cp === 0x00c2) && next >= 0x80 && next <= 0xbf) {
      unreadable += 2;
      index += 2;
      continue;
    }
    if (cp === 0x00e2 && next === 0x20ac && isE2Third(next2)) {
      unreadable += 3;
      index += 3;
      continue;
    }

    if (
      cp === 0xfffd ||
      (cp < 0x20 && cp !== 0x09 && cp !== 0x0a && cp !== 0x0d) ||
      cp === 0x7f ||
      (cp >= 0x80 && cp <= 0x9f) ||
      (cp >= 0xd800 && cp <= 0xdfff) ||
      (cp >= 0xe000 && cp <= 0xf8ff)
    ) {
      unreadable += 1;
    }
    index += 1;
  }
  return round6(unreadable / total);
}

function qualityResult(
  input: { unreadableRatio: number; boilerplateRatio: number; ocrMeanConfidence: number | null },
  passed: boolean,
  flag?: CaptureFlag
): CaptureQuality {
  const quality: CaptureQuality = {
    unreadableRatio: input.unreadableRatio,
    boilerplateRatio: input.boilerplateRatio,
    ocrMeanConfidence: input.ocrMeanConfidence,
    qualityFloorPassed: passed
  };
  if (flag !== undefined) quality.flag = flag;
  return quality;
}

export function evaluateQuality(input: {
  text: string;
  unreadableRatio: number;
  boilerplateRatio: number;
  ocrMeanConfidence: number | null;
  explicitFlag?: CaptureFlag;
}): CaptureQuality {
  const base = {
    unreadableRatio: input.unreadableRatio,
    boilerplateRatio: input.boilerplateRatio,
    ocrMeanConfidence: input.ocrMeanConfidence
  };
  if (input.explicitFlag === 'ocr-unavailable') {
    return qualityResult(base, false, 'ocr-unavailable');
  }
  if (input.explicitFlag === 'extractor-error') {
    return qualityResult(base, false, 'extractor-error');
  }
  if (input.explicitFlag === 'low-quality-text') {
    return qualityResult(base, false, 'low-quality-text');
  }
  const empty = input.text.trim().length === 0;
  const unreadable = input.unreadableRatio > MAX_UNREADABLE_RATIO;
  const lowOcr = input.ocrMeanConfidence !== null && input.ocrMeanConfidence < MIN_OCR_MEAN_CONFIDENCE;
  if (empty || unreadable || lowOcr) {
    return qualityResult(base, false, 'low-quality-text');
  }
  return qualityResult(base, true);
}

// ---------------------------------------------------------------------------
// Offset builders
// ---------------------------------------------------------------------------

function buildLines(
  text: string,
  pageForByte: (startByte: number, endByte: number) => number | null
): CaptureLineOffset[] {
  const lines: CaptureLineOffset[] = [];
  if (text.length === 0) return lines;

  let lineNumber = 1;
  let lineStartByte = 0;
  let byteCursor = 0;

  for (const ch of text) {
    const bytes = Buffer.byteLength(ch, 'utf8');
    if (ch === '\n') {
      lines.push({
        line: lineNumber,
        page: pageForByte(lineStartByte, byteCursor),
        startByte: lineStartByte,
        endByte: byteCursor
      });
      lineNumber += 1;
      byteCursor += bytes;
      lineStartByte = byteCursor;
    } else {
      byteCursor += bytes;
    }
  }

  if (text.charCodeAt(text.length - 1) !== 10) {
    lines.push({
      line: lineNumber,
      page: pageForByte(lineStartByte, byteCursor),
      startByte: lineStartByte,
      endByte: byteCursor
    });
  }
  return lines;
}

interface AssembledBlocks {
  text: string;
  blocks: CaptureBlockOffset[];
  lines: CaptureLineOffset[];
}

function assembleBlockSequence(
  blocksInput: ReadonlyArray<{ tag: string; text: string }>,
  separator: string
): AssembledBlocks {
  let text = '';
  let byteCursor = 0;
  let currentLine = 1;
  const blocks: CaptureBlockOffset[] = [];
  const separatorBytes = byteLengthOf(separator);
  const separatorNewlines = countNewlines(separator);

  for (const item of blocksInput) {
    if (item.text.length === 0) continue;
    if (text.length > 0) {
      text += separator;
      byteCursor += separatorBytes;
      currentLine += separatorNewlines;
    }
    const startByte = byteCursor;
    const startLine = currentLine;
    const endLine = startLine + countNewlines(item.text);
    text += item.text;
    byteCursor += byteLengthOf(item.text);
    currentLine = endLine;
    blocks.push({
      index: blocks.length,
      page: null,
      tag: item.tag,
      startByte,
      endByte: byteCursor,
      startLine,
      endLine
    });
  }

  const lines = buildLines(text, () => null);
  return { text, blocks, lines };
}

interface AssembledPaged {
  text: string;
  pages: CapturePageOffset[];
  lines: CaptureLineOffset[];
  blocks: CaptureBlockOffset[];
}

function assemblePagedDocument(pageTexts: readonly string[], separator: string): AssembledPaged {
  let text = '';
  let byteCursor = 0;
  let currentLine = 1;
  const blocks: CaptureBlockOffset[] = [];
  const pages: CapturePageOffset[] = [];
  const separatorBytes = byteLengthOf(separator);
  const separatorNewlines = countNewlines(separator);

  for (let index = 0; index < pageTexts.length; index++) {
    const pageNumber = index + 1;
    const pageText = pageTexts[index] ?? '';
    if (pageText.length === 0) {
      pages.push({
        page: pageNumber,
        startByte: byteCursor,
        endByte: byteCursor,
        startLine: currentLine,
        endLine: currentLine
      });
      continue;
    }
    if (text.length > 0) {
      text += separator;
      byteCursor += separatorBytes;
      currentLine += separatorNewlines;
    }
    const startByte = byteCursor;
    const startLine = currentLine;
    const endLine = startLine + countNewlines(pageText);
    text += pageText;
    byteCursor += byteLengthOf(pageText);
    currentLine = endLine;
    const page: CapturePageOffset = {
      page: pageNumber,
      startByte,
      endByte: byteCursor,
      startLine,
      endLine
    };
    pages.push(page);
    blocks.push({
      index: blocks.length,
      page: pageNumber,
      tag: 'page',
      startByte,
      endByte: byteCursor,
      startLine,
      endLine
    });
  }

  const lines = buildLines(text, (startByte) => {
    for (const page of pages) {
      if (page.endByte > page.startByte && startByte >= page.startByte && startByte < page.endByte) {
        return page.page;
      }
    }
    return null;
  });

  return { text, pages, lines, blocks };
}

function emptyDocument(
  extractor: string,
  extractorVersion: string,
  flag?: CaptureFlag,
  error?: string
): ExtractedDocument {
  const doc: ExtractedDocument = {
    text: '',
    pages: [],
    lines: [],
    blocks: [],
    boilerplateRatio: 0,
    unreadableRatio: 0,
    ocrMeanConfidence: null,
    extractor,
    extractorVersion
  };
  if (flag !== undefined) doc.flag = flag;
  if (error !== undefined) doc.error = error;
  return doc;
}

// ---------------------------------------------------------------------------
// HTML extraction
// ---------------------------------------------------------------------------

const HTML_BLOCK_TAGS = new Set([
  'address',
  'article',
  'aside',
  'blockquote',
  'body',
  'dd',
  'details',
  'dialog',
  'div',
  'dl',
  'dt',
  'fieldset',
  'figcaption',
  'figure',
  'footer',
  'form',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'header',
  'hgroup',
  'hr',
  'li',
  'main',
  'nav',
  'ol',
  'p',
  'pre',
  'section',
  'table',
  'tbody',
  'td',
  'tfoot',
  'th',
  'thead',
  'tr',
  'ul'
]);

const HTML_VOID_TAGS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr'
]);

const HTML_RAW_TEXT_TAGS = new Set(['script', 'style', 'textarea', 'title']);

const HTML_STRIPPED_CONTAINER_TAGS = new Set([
  'head',
  'iframe',
  'noscript',
  'option',
  'select',
  'svg',
  'template'
]);

const HTML_BOILERPLATE_TAGS = new Set(['nav', 'aside', 'form', 'button']);

const HTML_BOILERPLATE_ROLES = new Set(['navigation', 'banner', 'contentinfo', 'complementary']);

function findHtmlTagEnd(html: string, start: number): number {
  let quote: string | null = null;
  for (let i = start + 1; i < html.length; i++) {
    const ch = html[i]!;
    if (quote !== null) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      return i;
    }
  }
  return -1;
}

interface ParsedStartTag {
  name: string;
  attrs: Map<string, string>;
  selfClosing: boolean;
}

function parseHtmlStartTag(inner: string): ParsedStartTag | null {
  const nameMatch = /^[A-Za-z][A-Za-z0-9:_-]*/.exec(inner);
  if (!nameMatch) return null;
  const name = nameMatch[0].toLowerCase();
  let i = nameMatch[0].length;
  const attrs = new Map<string, string>();
  let selfClosing = false;

  while (i < inner.length) {
    while (i < inner.length && /\s/.test(inner[i]!)) i++;
    if (i >= inner.length) break;
    if (inner[i] === '/') {
      selfClosing = true;
      i++;
      continue;
    }
    const attrMatch = /^[^\s=/>]+/.exec(inner.slice(i));
    if (!attrMatch) {
      i++;
      continue;
    }
    const attrName = attrMatch[0].toLowerCase();
    i += attrMatch[0].length;
    while (i < inner.length && /\s/.test(inner[i]!)) i++;
    let value = '';
    if (inner[i] === '=') {
      i++;
      while (i < inner.length && /\s/.test(inner[i]!)) i++;
      if (inner[i] === '"' || inner[i] === "'") {
        const quote = inner[i]!;
        i++;
        const end = inner.indexOf(quote, i);
        if (end === -1) {
          value = inner.slice(i);
          i = inner.length;
        } else {
          value = inner.slice(i, end);
          i = end + 1;
        }
      } else {
        const valueMatch = /^[^\s>]*/.exec(inner.slice(i));
        if (valueMatch) {
          value = valueMatch[0];
          i += valueMatch[0].length;
        }
      }
    }
    if (!attrs.has(attrName)) attrs.set(attrName, value);
  }

  return { name, attrs, selfClosing };
}

interface HtmlFrame {
  tag: string;
  stripped: boolean;
  boilerplate: boolean;
}

export function extractHtml(html: string): ExtractedDocument {
  const source = html.charCodeAt(0) === 0xfeff ? html.slice(1) : html;
  const stack: HtmlFrame[] = [];
  const emitted: Array<{ tag: string; text: string }> = [];
  let currentBlockTag = 'text';
  let buffer = '';
  let boilerplateChars = 0;
  let keptChars = 0;

  const nearestBlockTag = (): string => {
    for (let index = stack.length - 1; index >= 0; index--) {
      const frame = stack[index]!;
      if (HTML_BLOCK_TAGS.has(frame.tag)) return frame.tag;
    }
    return 'text';
  };

  const flushBlock = (): void => {
    if (buffer.length === 0) return;
    let value: string;
    if (currentBlockTag === 'pre') {
      value = buffer.replace(/\r\n?/g, '\n').replace(/^\n+|\n+$/g, '');
      buffer = '';
      if (value.trim().length === 0) return;
    } else {
      value = buffer.replace(/\s+/g, ' ').trim();
      buffer = '';
      if (value.length === 0) return;
    }
    emitted.push({ tag: currentBlockTag, text: value });
  };

  const currentlyStripped = (): boolean => stack.some((frame) => frame.stripped);
  const currentlyBoilerplate = (): boolean => stack.some((frame) => frame.boilerplate);
  const currentlyPre = (): boolean => stack.some((frame) => frame.tag === 'pre');

  const handleText = (raw: string): void => {
    if (raw.length === 0) return;
    if (currentlyStripped()) return;
    const decoded = decodeEntities(raw);
    const inPre = currentlyPre();
    const piece = inPre ? decoded.replace(/\r\n?/g, '\n') : decoded.replace(/\s+/g, ' ');
    const visibleCount = piece.trim().length;
    if (currentlyBoilerplate()) {
      boilerplateChars += visibleCount;
      return;
    }
    keptChars += visibleCount;
    buffer += piece;
  };

  const handleStartTag = (parsed: ParsedStartTag): void => {
    const tag = parsed.name;
    const isVoid = parsed.selfClosing || HTML_VOID_TAGS.has(tag);
    if (isVoid) {
      if (tag === 'br') {
        if (!currentlyStripped() && !currentlyBoilerplate()) {
          if (currentlyPre()) {
            buffer += '\n';
          } else {
            buffer += ' ';
          }
        }
      } else if (tag === 'hr') {
        flushBlock();
      }
      return;
    }

    if (HTML_BLOCK_TAGS.has(tag)) {
      flushBlock();
      currentBlockTag = tag;
    }

    const stripped = HTML_STRIPPED_CONTAINER_TAGS.has(tag);
    const roleValue = decodeEntities(parsed.attrs.get('role') ?? '').toLowerCase();
    const roleBoilerplate = roleValue
      .split(/\s+/)
      .filter(Boolean)
      .some((token) => HTML_BOILERPLATE_ROLES.has(token));
    const ariaHidden = decodeEntities(parsed.attrs.get('aria-hidden') ?? '').trim().toLowerCase() === 'true';
    const nestedInArticleOrMain = stack.some((frame) => frame.tag === 'article' || frame.tag === 'main');
    const headerFooterBoilerplate =
      (tag === 'header' || tag === 'footer') && !nestedInArticleOrMain;
    const boilerplate =
      roleBoilerplate ||
      ariaHidden ||
      HTML_BOILERPLATE_TAGS.has(tag) ||
      headerFooterBoilerplate;

    stack.push({ tag, stripped, boilerplate });
  };

  const handleEndTag = (tag: string): void => {
    if (HTML_VOID_TAGS.has(tag)) return;
    let matchIndex = -1;
    for (let index = stack.length - 1; index >= 0; index--) {
      if (stack[index]!.tag === tag) {
        matchIndex = index;
        break;
      }
    }
    if (matchIndex === -1) return;
    while (stack.length > matchIndex) {
      const frame = stack.pop()!;
      if (HTML_BLOCK_TAGS.has(frame.tag)) {
        flushBlock();
        currentBlockTag = nearestBlockTag();
      }
    }
  };

  let i = 0;
  while (i < source.length) {
    const lt = source.indexOf('<', i);
    if (lt === -1) {
      handleText(source.slice(i));
      break;
    }
    if (lt > i) handleText(source.slice(i, lt));

    if (source.startsWith('<!--', lt)) {
      const end = source.indexOf('-->', lt + 4);
      if (end === -1) break;
      i = end + 3;
      continue;
    }
    if (source.startsWith('<![CDATA[', lt)) {
      const end = source.indexOf(']]>', lt + 9);
      if (end === -1) break;
      handleText(source.slice(lt + 9, end));
      i = end + 3;
      continue;
    }
    if (lt + 1 >= source.length) {
      handleText(source.slice(lt));
      break;
    }
    const next = source[lt + 1]!;
    if (next === '!' || next === '?') {
      const end = findHtmlTagEnd(source, lt);
      if (end === -1) break;
      i = end + 1;
      continue;
    }
    if (next === '/') {
      const end = findHtmlTagEnd(source, lt);
      if (end === -1) break;
      const inner = source.slice(lt + 2, end).trim();
      const nameMatch = /^([A-Za-z][A-Za-z0-9:_-]*)/.exec(inner);
      if (nameMatch) handleEndTag(nameMatch[1]!.toLowerCase());
      i = end + 1;
      continue;
    }
    if (!/[A-Za-z]/.test(next)) {
      handleText('<');
      i = lt + 1;
      continue;
    }

    const end = findHtmlTagEnd(source, lt);
    if (end === -1) {
      handleText(source.slice(lt));
      break;
    }
    const parsed = parseHtmlStartTag(source.slice(lt + 1, end));
    if (!parsed) {
      i = end + 1;
      continue;
    }
    if (HTML_RAW_TEXT_TAGS.has(parsed.name) && !parsed.selfClosing) {
      const closePattern = new RegExp(`</${parsed.name}\\s*>`, 'i');
      const rest = source.slice(end + 1);
      const closeMatch = closePattern.exec(rest);
      if (closeMatch) {
        i = end + 1 + closeMatch.index + closeMatch[0].length;
      } else {
        i = source.length;
      }
      continue;
    }
    handleStartTag(parsed);
    i = end + 1;
  }
  flushBlock();

  const assembled = assembleBlockSequence(emitted, '\n');
  const text = assembled.text;
  const totalVisible = boilerplateChars + keptChars;
  const boilerplateRatio = totalVisible === 0 ? 0 : round6(boilerplateChars / totalVisible);

  return {
    text,
    pages: [],
    lines: assembled.lines,
    blocks: assembled.blocks,
    boilerplateRatio,
    unreadableRatio: computeUnreadableRatio(text),
    ocrMeanConfidence: null,
    extractor: 'html',
    extractorVersion: '1'
  };
}

// ---------------------------------------------------------------------------
// Tesseract TSV parsing
// ---------------------------------------------------------------------------

export function parseTesseractTsv(
  tsv: string,
  page?: number
): {
  text: string;
  meanConfidence: number | null;
  wordCount: number;
  bboxes: CaptureBBox[];
  direction: TextDirection;
  columnCount: 1 | 2;
  columnDetectionConfidence: number;
} {
  const parsed = parseTesseractTsvDetailed(tsv, page);
  return {
    text: parsed.text,
    meanConfidence: parsed.meanConfidence,
    wordCount: parsed.wordCount,
    bboxes: parsed.bboxes,
    direction: parsed.direction,
    columnCount: parsed.columnCount,
    columnDetectionConfidence: parsed.columnDetectionConfidence
  };
}

// ---------------------------------------------------------------------------
// Built-in pdf-basic extractor
// ---------------------------------------------------------------------------

interface PdfObject {
  id: number;
  dict: string;
  decodedStream: string | null;
}

function decodePdfBytes(bytes: readonly number[]): string {
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    let out = '';
    for (let i = 2; i + 1 < bytes.length; i += 2) {
      out += String.fromCharCode(((bytes[i]! << 8) | bytes[i + 1]!) & 0xffff);
    }
    if ((bytes.length - 2) % 2 === 1) {
      const last = bytes[bytes.length - 1];
      if (last !== undefined) out += String.fromCharCode(last);
    }
    return out;
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    let out = '';
    for (let i = 2; i + 1 < bytes.length; i += 2) {
      out += String.fromCharCode((bytes[i]! | (bytes[i + 1]! << 8)) & 0xffff);
    }
    if ((bytes.length - 2) % 2 === 1) {
      const last = bytes[bytes.length - 1];
      if (last !== undefined) out += String.fromCharCode(last);
    }
    return out;
  }
  let out = '';
  for (const byte of bytes) out += String.fromCharCode(byte & 0xff);
  return out;
}

function parsePdfLiteralString(
  content: string,
  start: number
): { value: string; next: number } {
  let i = start + 1;
  let depth = 1;
  const bytes: number[] = [];

  while (i < content.length && depth > 0) {
    const ch = content[i]!;
    const code = content.charCodeAt(i) & 0xff;
    if (ch === '\\') {
      i++;
      if (i >= content.length) break;
      const escaped = content[i]!;
      if (escaped === 'n') {
        bytes.push(0x0a);
        i++;
      } else if (escaped === 'r') {
        bytes.push(0x0d);
        i++;
      } else if (escaped === 't') {
        bytes.push(0x09);
        i++;
      } else if (escaped === 'b') {
        bytes.push(0x08);
        i++;
      } else if (escaped === 'f') {
        bytes.push(0x0c);
        i++;
      } else if (escaped === '(' || escaped === ')' || escaped === '\\') {
        bytes.push(escaped.charCodeAt(0));
        i++;
      } else if (escaped === '\r' || escaped === '\n') {
        if (escaped === '\r' && content[i + 1] === '\n') i += 2;
        else i += 1;
      } else if (escaped >= '0' && escaped <= '7') {
        let octal = escaped;
        i++;
        for (let count = 0; count < 2; count++) {
          const next = content[i];
          if (next !== undefined && next >= '0' && next <= '7') {
            octal += next;
            i++;
          } else {
            break;
          }
        }
        bytes.push(Number.parseInt(octal, 8) & 0xff);
      } else {
        bytes.push(escaped.charCodeAt(0) & 0xff);
        i++;
      }
      continue;
    }
    if (ch === '(') {
      depth++;
      bytes.push(code);
      i++;
      continue;
    }
    if (ch === ')') {
      depth--;
      if (depth > 0) bytes.push(code);
      i++;
      continue;
    }
    if (ch === '\r') {
      bytes.push(0x0a);
      if (content[i + 1] === '\n') i += 2;
      else i++;
      continue;
    }
    bytes.push(code);
    i++;
  }

  return { value: decodePdfBytes(bytes), next: i };
}

function parsePdfHexString(content: string, start: number): { value: string; next: number } {
  let i = start + 1;
  let digits = '';
  while (i < content.length && content[i] !== '>') {
    const ch = content[i]!;
    if (/[0-9a-fA-F]/.test(ch)) digits += ch;
    i++;
  }
  if (i < content.length && content[i] === '>') i++;
  if (digits.length % 2 === 1) digits += '0';
  const bytes: number[] = [];
  for (let j = 0; j + 1 < digits.length; j += 2) {
    bytes.push(Number.parseInt(digits.slice(j, j + 2), 16));
  }
  return { value: decodePdfBytes(bytes), next: i };
}

function isPdfWhitespace(ch: string): boolean {
  return ch === ' ' || ch === '\n' || ch === '\r' || ch === '\t' || ch === '\f' || ch === '\0';
}

function isPdfDelimiter(ch: string): boolean {
  return (
    isPdfWhitespace(ch) ||
    ch === '(' ||
    ch === ')' ||
    ch === '<' ||
    ch === '>' ||
    ch === '[' ||
    ch === ']' ||
    ch === '{' ||
    ch === '}' ||
    ch === '/' ||
    ch === '%'
  );
}

function isPdfRegularChar(ch: string): boolean {
  return !isPdfDelimiter(ch);
}

function isPdfNumberStart(ch: string): boolean {
  return (ch >= '0' && ch <= '9') || ch === '+' || ch === '-' || ch === '.';
}

function findLastStringOperand(operands: readonly unknown[]): string | null {
  for (let i = operands.length - 1; i >= 0; i--) {
    if (typeof operands[i] === 'string') return operands[i] as string;
  }
  return null;
}

function findLastArrayOperand(operands: readonly unknown[]): unknown[] | null {
  for (let i = operands.length - 1; i >= 0; i--) {
    if (Array.isArray(operands[i])) return operands[i] as unknown[];
  }
  return null;
}

function extractTextFromContentStream(content: string): string {
  let out = '';
  let lineHasText = false;
  const arrayMark = { marker: true };

  const appendText = (value: string): void => {
    if (value.length === 0) return;
    out += value;
    lineHasText = true;
  };
  const breakLine = (): void => {
    if (lineHasText && out.length > 0 && !out.endsWith('\n')) out += '\n';
    lineHasText = false;
  };

  let operands: unknown[] = [];
  let i = 0;

  const handleOperator = (operator: string): void => {
    if (operator === 'BT') {
      if (out.length > 0) breakLine();
      lineHasText = false;
    } else if (operator === 'ET') {
      breakLine();
    } else if (operator === 'Tj') {
      const value = findLastStringOperand(operands);
      if (value !== null) appendText(value);
    } else if (operator === 'TJ') {
      const array = findLastArrayOperand(operands);
      if (array) {
        let joined = '';
        for (const item of array) {
          if (typeof item === 'string') joined += item;
        }
        appendText(joined);
      }
    } else if (operator === "'" || operator === '"') {
      const value = findLastStringOperand(operands);
      breakLine();
      if (value !== null) appendText(value);
    } else if (operator === 'Td' || operator === 'TD') {
      const numbers = operands.filter((value): value is number => typeof value === 'number');
      if (numbers.length >= 2) {
        const ty = numbers[numbers.length - 1]!;
        const tx = numbers[numbers.length - 2]!;
        if (ty !== 0) breakLine();
        else if (lineHasText && tx !== 0) appendText(' ');
      } else if (lineHasText) {
        breakLine();
      }
    } else if (operator === 'Tm') {
      if (lineHasText) breakLine();
    } else if (operator === 'T*') {
      breakLine();
    }
  };

  while (i < content.length) {
    const ch = content[i]!;
    if (isPdfWhitespace(ch)) {
      i++;
      continue;
    }
    if (ch === '%') {
      i++;
      while (i < content.length && content[i] !== '\n' && content[i] !== '\r') i++;
      continue;
    }
    if (ch === '(') {
      const parsed = parsePdfLiteralString(content, i);
      operands.push(parsed.value);
      i = parsed.next;
      continue;
    }
    if (ch === '<') {
      if (content[i + 1] === '<') {
        i += 2;
        let depth = 0;
        while (i < content.length) {
          if (content[i] === '<' && content[i + 1] === '<') {
            depth++;
            i += 2;
          } else if (content[i] === '>' && content[i + 1] === '>') {
            if (depth === 0) {
              i += 2;
              break;
            }
            depth--;
            i += 2;
          } else {
            i++;
          }
        }
        continue;
      }
      const parsed = parsePdfHexString(content, i);
      operands.push(parsed.value);
      i = parsed.next;
      continue;
    }
    if (ch === '[') {
      operands.push(arrayMark);
      i++;
      continue;
    }
    if (ch === ']') {
      const items: unknown[] = [];
      while (operands.length > 0) {
        const top = operands.pop();
        if (top === arrayMark) break;
        items.unshift(top);
      }
      operands.push(items);
      i++;
      continue;
    }
    if (ch === '/') {
      i++;
      let name = '';
      while (i < content.length && !isPdfDelimiter(content[i]!)) {
        name += content[i]!;
        i++;
      }
      operands.push({ name });
      continue;
    }
    if (isPdfNumberStart(ch)) {
      let j = i;
      if (content[j] === '+' || content[j] === '-') j++;
      let hasDigit = false;
      while (j < content.length && content[j]! >= '0' && content[j]! <= '9') {
        hasDigit = true;
        j++;
      }
      if (content[j] === '.') {
        j++;
        while (j < content.length && content[j]! >= '0' && content[j]! <= '9') {
          hasDigit = true;
          j++;
        }
      }
      if (!hasDigit) {
        i++;
        continue;
      }
      const value = Number.parseFloat(content.slice(i, j));
      if (Number.isFinite(value)) operands.push(value);
      i = j;
      continue;
    }
    if (isPdfRegularChar(ch)) {
      let j = i;
      while (j < content.length && isPdfRegularChar(content[j]!)) j++;
      const operator = content.slice(i, j);
      i = j;
      handleOperator(operator);
      operands = [];
      continue;
    }
    i++;
  }

  return out.replace(/\r\n?/g, '\n').replace(/\n+$/g, '');
}

function slicePdfStreamToEndstream(body: string, dataStart: number, endStreamIndex: number): string {
  let raw = endStreamIndex === -1 ? body.slice(dataStart) : body.slice(dataStart, endStreamIndex);
  if (raw.endsWith('\r\n')) raw = raw.slice(0, -2);
  else if (raw.endsWith('\n') || raw.endsWith('\r')) raw = raw.slice(0, -1);
  return raw;
}

function decodePdfStream(rawData: string, dict: string): string | null {
  const filterMatch = /\/Filter\s*(\[[^\]]*\]|\/[A-Za-z0-9]+)/.exec(dict);
  const filter = filterMatch ? filterMatch[1]! : '';
  if (/FlateDecode|\/Fl\b/.test(filter)) {
    try {
      const inflated = inflateSync(Buffer.from(rawData, 'latin1'));
      return inflated.toString('latin1');
    } catch {
      return null;
    }
  }
  return rawData;
}

function parsePdfObjects(pdfLatin1: string): Map<number, PdfObject> {
  const objects = new Map<number, PdfObject>();
  const headerPattern = /(\d+)\s+(\d+)\s+obj\b/g;
  let match: RegExpExecArray | null;
  while ((match = headerPattern.exec(pdfLatin1)) !== null) {
    const id = Number.parseInt(match[1]!, 10);
    const bodyStart = match.index + match[0].length;
    const endObjectIndex = pdfLatin1.indexOf('endobj', bodyStart);
    const bodyEnd = endObjectIndex === -1 ? pdfLatin1.length : endObjectIndex;
    const body = pdfLatin1.slice(bodyStart, bodyEnd);

    let dict = body;
    let decodedStream: string | null = null;
    const streamMatch = /\bstream(\r\n|\n|\r)/.exec(body);
    if (streamMatch) {
      dict = body.slice(0, streamMatch.index);
      const dataStart = streamMatch.index + streamMatch[0].length;
      const endStreamIndex = body.indexOf('endstream', dataStart);
      const lengthMatch = /\/Length\s+(\d+)\b(?!\s+\d+\s+R)/.exec(dict);
      const declaredLength = lengthMatch ? Number.parseInt(lengthMatch[1]!, 10) : Number.NaN;
      let rawData: string;
      if (
        Number.isFinite(declaredLength) &&
        declaredLength >= 0 &&
        (endStreamIndex === -1 || dataStart + declaredLength <= endStreamIndex)
      ) {
        rawData = body.slice(dataStart, dataStart + declaredLength);
      } else {
        rawData = slicePdfStreamToEndstream(body, dataStart, endStreamIndex);
      }
      decodedStream = decodePdfStream(rawData, dict);
    }

    objects.set(id, { id, dict, decodedStream });
    if (endObjectIndex !== -1) headerPattern.lastIndex = endObjectIndex + 6;
  }
  return objects;
}

function isPdfPageDict(dict: string): boolean {
  return /\/Type\s*\/Page(?![A-Za-z])/.test(dict);
}

function isPdfPagesDict(dict: string): boolean {
  return /\/Type\s*\/Pages(?![A-Za-z])/.test(dict);
}

function extractPdfRefs(text: string): number[] {
  const refs: number[] = [];
  const pattern = /(\d+)\s+\d+\s+R/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    refs.push(Number.parseInt(match[1]!, 10));
  }
  return refs;
}

function collectPdfPageObjects(objects: Map<number, PdfObject>): PdfObject[] {
  const ordered: PdfObject[] = [];
  const visited = new Set<number>();

  const visit = (id: number): void => {
    if (visited.has(id)) return;
    visited.add(id);
    const object = objects.get(id);
    if (!object) return;
    if (isPdfPageDict(object.dict)) {
      ordered.push(object);
      return;
    }
    if (isPdfPagesDict(object.dict)) {
      const kids = /\/Kids\s*\[([^\]]*)\]/.exec(object.dict);
      if (!kids) return;
      for (const ref of extractPdfRefs(kids[1]!)) visit(ref);
    }
  };

  for (const object of objects.values()) {
    if (/\/Type\s*\/Catalog(?![A-Za-z])/.test(object.dict)) {
      const pagesRef = /\/Pages\s+(\d+)\s+\d+\s+R/.exec(object.dict);
      if (pagesRef) visit(Number.parseInt(pagesRef[1]!, 10));
    }
  }

  if (ordered.length === 0) {
    for (const object of objects.values()) {
      if (isPdfPagesDict(object.dict) && !/\/Parent\b/.test(object.dict)) visit(object.id);
    }
  }

  if (ordered.length === 0) {
    const direct: PdfObject[] = [];
    for (const object of objects.values()) {
      if (isPdfPageDict(object.dict)) direct.push(object);
    }
    direct.sort((a, b) => a.id - b.id);
    return direct;
  }
  return ordered;
}

function pdfPageContent(page: PdfObject, objects: Map<number, PdfObject>): string {
  const contents = /\/Contents\s*(\[[^\]]*\]|\d+\s+\d+\s+R)/.exec(page.dict);
  if (!contents) return '';
  const parts: string[] = [];
  for (const ref of extractPdfRefs(contents[1]!)) {
    const streamObject = objects.get(ref);
    if (streamObject && streamObject.decodedStream !== null) {
      parts.push(streamObject.decodedStream);
    }
  }
  return parts.join('\n');
}

function normalizePdfPageText(text: string): string {
  return text.replace(/\r\n?/g, '\n').replace(/^\n+|\n+$/g, '');
}

interface PageOcrResult {
  page: number;
  text: string;
  meanConfidence: number | null;
  confidenceSum: number;
  wordCount: number;
  bboxes: CaptureBBox[];
  direction: TextDirection;
  columnCount: 1 | 2;
  columnDetectionConfidence: number;
  ocrTextIncluded: boolean;
}

interface PagedDocumentOcrMetadata {
  pages?: ReadonlyArray<PageOcrResult>;
  ocrLang?: string;
  readingDirection?: TextDirection;
  columnCount?: 1 | 2;
  columnDetectionConfidence?: number;
  visionFallback?: VisionFallbackProvenance;
  rawTsvPages?: Array<{ page: number; tsv: string }>;
  error?: string;
}

function buildPagedDocument(
  pageTexts: readonly string[],
  extractor: string,
  extractorVersion: string,
  ocrMeanConfidence: number | null,
  ocrMetadata?: PagedDocumentOcrMetadata
): ExtractedDocument {
  const assembled = assemblePagedDocument(pageTexts, '\n\n');
  const doc: ExtractedDocument = {
    text: assembled.text,
    pages: assembled.pages,
    lines: assembled.lines,
    blocks: assembled.blocks,
    boilerplateRatio: 0,
    unreadableRatio: computeUnreadableRatio(assembled.text),
    ocrMeanConfidence,
    extractor,
    extractorVersion
  };

  if (ocrMetadata !== undefined) {
    const pageOcr = ocrMetadata.pages ?? [];
    const orderedBboxes: CaptureBBox[] = [];
    const bboxByLine = new Map<number, CaptureBBox>();
    for (let index = 0; index < assembled.pages.length; index++) {
      const pageOffset = assembled.pages[index]!;
      const pageResult = pageOcr[index];
      if (!pageResult) continue;
      for (const rawBbox of pageResult.bboxes) {
        const shifted: CaptureBBox = {
          page: rawBbox.page,
          line: rawBbox.line + pageOffset.startLine - 1,
          x: rawBbox.x,
          y: rawBbox.y,
          width: rawBbox.width,
          height: rawBbox.height,
          confidence: rawBbox.confidence
        };
        if (rawBbox.direction !== undefined) shifted.direction = rawBbox.direction;
        if (rawBbox.column !== undefined) shifted.column = rawBbox.column;
        orderedBboxes.push(shifted);
        bboxByLine.set(shifted.line, shifted);
      }
    }
    orderedBboxes.sort((a, b) => a.line - b.line);
    doc.bboxes = orderedBboxes;
    for (const lineOffset of assembled.lines) {
      const bbox = bboxByLine.get(lineOffset.line);
      if (bbox !== undefined) lineOffset.bbox = bbox;
    }
    if (ocrMetadata.ocrLang !== undefined) doc.ocrLang = ocrMetadata.ocrLang;
    if (ocrMetadata.readingDirection !== undefined) {
      doc.readingDirection = ocrMetadata.readingDirection;
    }
    if (ocrMetadata.columnCount !== undefined) doc.columnCount = ocrMetadata.columnCount;
    if (ocrMetadata.columnDetectionConfidence !== undefined) {
      doc.columnDetectionConfidence = ocrMetadata.columnDetectionConfidence;
    }
    if (ocrMetadata.visionFallback !== undefined) {
      doc.visionFallback = ocrMetadata.visionFallback;
    }
    if (ocrMetadata.rawTsvPages !== undefined) doc.rawTsvPages = ocrMetadata.rawTsvPages;
    if (ocrMetadata.error !== undefined) doc.error = ocrMetadata.error;
  }

  return doc;
}

export function extractPdfBasic(pdfBytes: Uint8Array): ExtractedDocument {
  try {
    const pdfLatin1 = Buffer.from(pdfBytes).toString('latin1');
    const objects = parsePdfObjects(pdfLatin1);
    const pageObjects = collectPdfPageObjects(objects);
    let pageTexts: string[] = [];
    if (pageObjects.length > 0) {
      pageTexts = pageObjects.map((page) => {
        const content = pdfPageContent(page, objects);
        return normalizePdfPageText(extractTextFromContentStream(content));
      });
    } else {
      const fallback: string[] = [];
      for (const object of objects.values()) {
        if (object.decodedStream !== null && /\bBT\b|\bTj\b|\bTJ\b/.test(object.decodedStream)) {
          fallback.push(normalizePdfPageText(extractTextFromContentStream(object.decodedStream)));
        }
      }
      pageTexts = fallback;
    }
    return buildPagedDocument(pageTexts, 'pdf-basic', '0.1', null);
  } catch {
    return emptyDocument('pdf-basic', '0.1');
  }
}

// ---------------------------------------------------------------------------
// Plain text extraction
// ---------------------------------------------------------------------------

function extractPlainText(rawText: string, extractor: string): ExtractedDocument {
  const text = rawText.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim();
  if (text.length === 0) return emptyDocument(extractor, '1');
  const assembled = assembleBlockSequence([{ tag: 'text', text }], '\n');
  return {
    text: assembled.text,
    pages: [],
    lines: assembled.lines,
    blocks: assembled.blocks,
    boilerplateRatio: 0,
    unreadableRatio: computeUnreadableRatio(assembled.text),
    ocrMeanConfidence: null,
    extractor,
    extractorVersion: '1'
  };
}

// ---------------------------------------------------------------------------
// Options and execution helpers
// ---------------------------------------------------------------------------

interface ResolvedOcrOptions {
  enabled: boolean;
  lang: string;
  psm: number;
  tesseractBin: string;
  pdftoppmBin: string;
}

interface ResolvedCaptureOptions {
  storeDir: string;
  userAgent: string;
  delayMs: number;
  timeoutMs: number;
  maxRetries: number;
  maxBodyBytes: number;
  cacheTtlMs: number;
  waybackApi: string | null;
  ocr: ResolvedOcrOptions;
  visionFallback: VisionFallbackAdapter | undefined;
  extractTables: boolean;
  pdftotextBin: string;
  fetchImpl: typeof fetch;
  execFileImpl: ExecFileImpl;
  usingDefaultExecFile: boolean;
  now: () => Date;
  forceReextract: boolean;
}

function defaultExecFile(
  file: string,
  args: readonly string[],
  options?: { encoding?: 'utf8'; timeout?: number; maxBuffer?: number }
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolveExec, rejectExec) => {
    nodeExecFile(
      file,
      [...args],
      {
        encoding: 'utf8',
        timeout: options?.timeout,
        maxBuffer: options?.maxBuffer ?? DEFAULT_MAX_BODY_BYTES
      },
      (error, stdout, stderr) => {
        if (error) {
          rejectExec(error);
          return;
        }
        resolveExec({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
      }
    );
  });
}

function resolveCaptureOptions(options: CaptureOptions): ResolvedCaptureOptions {
  if (typeof options.storeDir !== 'string' || options.storeDir.length === 0) {
    throw new Error('capture options require a storeDir');
  }
  const ocrLang = options.ocr?.lang ?? DEFAULT_OCR_LANG;
  const ocrPsm = options.ocr?.psm ?? DEFAULT_OCR_PSM;
  validateOcrLang(ocrLang);
  if (!Number.isInteger(ocrPsm) || ocrPsm < 0 || ocrPsm > 13) {
    throw new Error(`invalid OCR psm: ${String(ocrPsm)}`);
  }
  const ocr: ResolvedOcrOptions = {
    enabled: options.ocr?.enabled === true,
    lang: ocrLang,
    psm: ocrPsm,
    tesseractBin: options.ocr?.tesseractBin ?? DEFAULT_TESSERACT_BIN,
    pdftoppmBin: options.ocr?.pdftoppmBin ?? DEFAULT_PDFTOPPM_BIN
  };
  const cacheTtl = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  return {
    storeDir: options.storeDir,
    userAgent: options.userAgent ?? DEFAULT_CAPTURE_USER_AGENT,
    delayMs: Math.max(0, options.delayMs ?? DEFAULT_DELAY_MS),
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    maxRetries: Math.max(0, Math.floor(options.maxRetries ?? DEFAULT_MAX_RETRIES)),
    maxBodyBytes: Math.max(0, options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES),
    cacheTtlMs: Math.max(0, cacheTtl),
    waybackApi: options.waybackApi === undefined ? DEFAULT_WAYBACK_API : options.waybackApi,
    ocr,
    visionFallback: options.visionFallback,
    extractTables: options.extractTables === true,
    pdftotextBin: options.pdftotextBin ?? DEFAULT_PDFTOTEXT_BIN,
    fetchImpl: options.fetchImpl ?? globalThis.fetch,
    execFileImpl: options.execFileImpl ?? defaultExecFile,
    usingDefaultExecFile: options.execFileImpl === undefined,
    now: options.now ?? (() => new Date()),
    forceReextract: options.forceReextract === true
  };
}

// ---------------------------------------------------------------------------
// HTTP fetching and Wayback lookup
// ---------------------------------------------------------------------------

function headerOf(response: Response, name: string): string | null {
  const headers = response.headers as unknown as { get?: (key: string) => string | null } | undefined;
  if (!headers || typeof headers.get !== 'function') return null;
  const value = headers.get(name);
  return typeof value === 'string' ? value : null;
}

async function cancelBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // Ignoring a body that refuses to cancel is safe here.
  }
}

interface StreamReaderLike {
  read(): Promise<{ done: boolean; value?: Uint8Array }>;
  cancel(reason?: unknown): Promise<void>;
  releaseLock?(): void;
}

interface StreamBodyLike {
  getReader?: () => StreamReaderLike;
  cancel?: () => Promise<void>;
}

type BodyReadResult = { ok: true; bytes: Uint8Array } | { ok: false };

async function readBodyWithCap(response: Response, maxBytes: number): Promise<BodyReadResult> {
  const body = (response as unknown as { body?: StreamBodyLike | null }).body;
  if (body && typeof body.getReader === 'function') {
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const step = await reader.read();
        if (step.done) break;
        const value = step.value;
        if (value && value.byteLength > 0) {
          total += value.byteLength;
          if (total > maxBytes) {
            try {
              await reader.cancel();
            } catch {
              // A stream that refuses cancellation has already failed the cap.
            }
            return { ok: false };
          }
          chunks.push(value);
        }
      }
    } finally {
      try {
        reader.releaseLock?.();
      } catch {
        // Ignore a lock release failure after reading or cancelling.
      }
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return { ok: true, bytes: out };
  }

  const responseLike = response as unknown as {
    arrayBuffer?: () => Promise<ArrayBuffer>;
    text?: () => Promise<string>;
  };
  if (typeof responseLike.arrayBuffer === 'function') {
    const bytes = new Uint8Array(await responseLike.arrayBuffer());
    if (bytes.byteLength > maxBytes) return { ok: false };
    return { ok: true, bytes };
  }
  if (typeof responseLike.text === 'function') {
    const bytes = new Uint8Array(Buffer.from(await responseLike.text(), 'utf8'));
    if (bytes.byteLength > maxBytes) return { ok: false };
    return { ok: true, bytes };
  }
  return { ok: true, bytes: new Uint8Array(0) };
}

interface FetchContext {
  options: ResolvedCaptureOptions;
  limit: (host: string) => Promise<void>;
}

type HostLimiter = (host: string) => Promise<void>;

function hostOf(url: string): string {
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return '';
  }
}

interface FetchBytesSuccess {
  ok: true;
  httpStatus: number;
  finalUrl: string;
  contentType: string | null;
  bytes: Uint8Array;
}

interface FetchBytesFailure {
  ok: false;
  kind: 'timeout' | 'dead' | 'blocked' | 'too-large';
  httpStatus: number | null;
  finalUrl: string | null;
  contentType: string | null;
  error: string;
}

type FetchBytesResult = FetchBytesSuccess | FetchBytesFailure;

async function fetchBytes(url: string, ctx: FetchContext): Promise<FetchBytesResult> {
  const options = ctx.options;
  let lastFailure: FetchBytesFailure | null = null;

  for (let attempt = 0; attempt <= options.maxRetries; attempt++) {
    await ctx.limit(hostOf(url));
    try {
      const response = await options.fetchImpl(url, {
        redirect: 'follow',
        headers: {
          'user-agent': options.userAgent,
          accept: 'text/html,application/xhtml+xml,application/pdf,image/*,text/plain;q=0.9,*/*;q=0.5'
        },
        signal: AbortSignal.timeout(options.timeoutMs)
      });
      const finalUrl = response.url || url;
      const rawContentType = headerOf(response, 'content-type');
      const contentType = rawContentType !== null && rawContentType !== '' ? rawContentType : null;
      const status = response.status;

      if (status === 401 || status === 403 || status === 429) {
        await cancelBody(response);
        return {
          ok: false,
          kind: 'blocked',
          httpStatus: status,
          finalUrl,
          contentType,
          error: `HTTP ${status}`
        };
      }
      if (status < 200 || status >= 300) {
        await cancelBody(response);
        return {
          ok: false,
          kind: 'dead',
          httpStatus: status,
          finalUrl,
          contentType,
          error: `HTTP ${status}`
        };
      }

      const contentLength = headerOf(response, 'content-length');
      if (contentLength !== null) {
        const declared = Number.parseInt(contentLength.trim(), 10);
        if (Number.isFinite(declared) && declared > options.maxBodyBytes) {
          await cancelBody(response);
          return {
            ok: false,
            kind: 'too-large',
            httpStatus: status,
            finalUrl,
            contentType,
            error: `response body exceeds ${options.maxBodyBytes} bytes`
          };
        }
      }

      const read = await readBodyWithCap(response, options.maxBodyBytes);
      if (!read.ok) {
        await cancelBody(response);
        return {
          ok: false,
          kind: 'too-large',
          httpStatus: status,
          finalUrl,
          contentType,
          error: `response body exceeds ${options.maxBodyBytes} bytes`
        };
      }
      return {
        ok: true,
        httpStatus: status,
        finalUrl,
        contentType,
        bytes: read.bytes
      };
    } catch (error) {
      const name = error instanceof Error ? error.name : '';
      if (name === 'TimeoutError' || name === 'AbortError') {
        return {
          ok: false,
          kind: 'timeout',
          httpStatus: null,
          finalUrl: null,
          contentType: null,
          error: 'request timed out'
        };
      }
      lastFailure = {
        ok: false,
        kind: 'dead',
        httpStatus: null,
        finalUrl: null,
        contentType: null,
        error: errorMessage(error)
      };
    }
  }

  return (
    lastFailure ?? {
      ok: false,
      kind: 'dead',
      httpStatus: null,
      finalUrl: null,
      contentType: null,
      error: 'network request failed'
    }
  );
}

async function waybackLookup(url: string, ctx: FetchContext): Promise<WaybackSnapshot | null> {
  const endpoint = ctx.options.waybackApi;
  if (endpoint === null) return null;
  await ctx.limit(hostOf(endpoint));
  try {
    const separator = endpoint.includes('?') ? '&' : '?';
    const response = await ctx.options.fetchImpl(`${endpoint}${separator}url=${encodeURIComponent(url)}`, {
      redirect: 'follow',
      headers: { 'user-agent': ctx.options.userAgent, accept: 'application/json' },
      signal: AbortSignal.timeout(ctx.options.timeoutMs)
    });
    if (response.status < 200 || response.status >= 300) {
      await cancelBody(response);
      return null;
    }
    const json: unknown = await response.json();
    return parseWayback(json);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Document extraction dispatch, OCR and pdf tooling
// ---------------------------------------------------------------------------

function detectExtensionFromContentType(contentType: string | null): string | null {
  if (!contentType) return null;
  const value = contentType.split(';')[0]!.trim().toLowerCase();
  if (!value) return null;
  if (value === 'text/html' || value === 'application/xhtml+xml' || value.includes('html')) return 'html';
  if (value === 'application/pdf') return 'pdf';
  if (value === 'image/png') return 'png';
  if (value === 'image/jpeg' || value === 'image/jpg') return 'jpg';
  if (value === 'image/tiff') return 'tiff';
  if (value === 'image/webp') return 'webp';
  if (value === 'image/gif') return 'gif';
  if (value === 'image/bmp' || value === 'image/x-ms-bmp') return 'bmp';
  if (value === 'text/plain') return 'txt';
  if (value === 'application/json' || value.endsWith('+json')) return 'json';
  if (value === 'application/xml' || value === 'text/xml' || value.endsWith('+xml')) return 'xml';
  return null;
}

function startsWithAscii(bytes: Uint8Array, signature: string): boolean {
  if (bytes.length < signature.length) return false;
  for (let i = 0; i < signature.length; i++) {
    if (bytes[i] !== signature.charCodeAt(i)) return false;
  }
  return true;
}

function detectExtensionFromMagic(bytes: Uint8Array): string | null {
  if (startsWithAscii(bytes, '%PDF-')) return 'pdf';
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'png';
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpg';
  if (
    bytes.length >= 4 &&
    ((bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2a && bytes[3] === 0x00) ||
      (bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0x00 && bytes[3] === 0x2a))
  ) {
    return 'tiff';
  }
  if (startsWithAscii(bytes, 'GIF87a') || startsWithAscii(bytes, 'GIF89a')) return 'gif';
  if (
    bytes.length >= 12 &&
    startsWithAscii(bytes, 'RIFF') &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'webp';
  }
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) return 'bmp';

  const head = Buffer.from(bytes.subarray(0, Math.min(bytes.length, 2048))).toString('utf8');
  const trimmed = head.replace(/^\uFEFF/, '').trimStart().toLowerCase();
  if (
    trimmed.startsWith('<!doctype html') ||
    trimmed.startsWith('<html') ||
    /^<(?:head|body)\b/.test(trimmed)
  ) {
    return 'html';
  }
  return null;
}

function detectExtensionFromUrl(url: string): string {
  try {
    const pathname = new URL(url).pathname.toLowerCase();
    const base = pathname.slice(pathname.lastIndexOf('/') + 1);
    const dot = base.lastIndexOf('.');
    if (dot === -1) return 'bin';
    const ext = base.slice(dot + 1);
    if (ext === 'html' || ext === 'htm' || ext === 'xhtml') return 'html';
    if (ext === 'pdf') return 'pdf';
    if (ext === 'png') return 'png';
    if (ext === 'jpg' || ext === 'jpeg') return 'jpg';
    if (ext === 'tif' || ext === 'tiff') return 'tiff';
    if (ext === 'webp') return 'webp';
    if (ext === 'gif') return 'gif';
    if (ext === 'bmp') return 'bmp';
    if (ext === 'txt') return 'txt';
    if (ext === 'json') return 'json';
    if (ext === 'xml') return 'xml';
    return 'bin';
  } catch {
    return 'bin';
  }
}

function detectExtension(contentType: string | null, bytes: Uint8Array, url: string): string {
  const fromType = detectExtensionFromContentType(contentType);
  if (fromType !== null) return fromType;
  const fromMagic = detectExtensionFromMagic(bytes);
  if (fromMagic !== null) return fromMagic;
  const fromUrl = detectExtensionFromUrl(url);
  return ALLOWED_EXTENSIONS.has(fromUrl) ? fromUrl : 'bin';
}

function pageMeetsOcrQualityFloor(text: string, meanConfidence: number | null): boolean {
  if (text.trim().length === 0) return false;
  if (computeUnreadableRatio(text) > MAX_UNREADABLE_RATIO) return false;
  if (meanConfidence !== null && meanConfidence < MIN_OCR_MEAN_CONFIDENCE) return false;
  return true;
}

function visionColumnInfo(response: VisionFallbackResponse): {
  columnCount: 1 | 2;
  columnDetectionConfidence: number;
} {
  const columns = (response.blocks ?? [])
    .map((block) => block.column)
    .filter((value): value is number => typeof value === 'number' && Number.isFinite(value));
  if (columns.length > 0 && Math.max(...columns) >= 2) {
    return { columnCount: 2, columnDetectionConfidence: 1 };
  }
  return { columnCount: 1, columnDetectionConfidence: 0 };
}

function visionBlocksToBBoxes(
  blocks: readonly VisionFallbackBlock[] | undefined,
  page: number,
  fallbackDirection: TextDirection
): CaptureBBox[] {
  if (!blocks) return [];
  const bboxes: CaptureBBox[] = [];
  for (const block of blocks) {
    if (
      typeof block.x !== 'number' ||
      !Number.isFinite(block.x) ||
      typeof block.y !== 'number' ||
      !Number.isFinite(block.y) ||
      typeof block.width !== 'number' ||
      !Number.isFinite(block.width) ||
      typeof block.height !== 'number' ||
      !Number.isFinite(block.height)
    ) {
      continue;
    }
    const direction = block.direction ?? detectTextDirection(block.text ?? '', fallbackDirection);
    const bbox: CaptureBBox = {
      page,
      line: bboxes.length + 1,
      x: block.x,
      y: block.y,
      width: block.width,
      height: block.height,
      confidence:
        typeof block.confidence === 'number' && Number.isFinite(block.confidence)
          ? block.confidence
          : 100,
      direction
    };
    if (block.column !== undefined) bbox.column = block.column;
    bboxes.push(bbox);
  }
  return bboxes;
}

interface OcrPageInput {
  page: number;
  text: string;
  parsed: ParsedTesseractTsv;
  tsv: string;
  bboxes: CaptureBBox[];
  direction: TextDirection;
  columnCount: 1 | 2;
  columnDetectionConfidence: number;
  image: () => Uint8Array;
  mimeType: string;
}

interface ResolvedOcrPages {
  pages: PageOcrResult[];
  visionFallback?: VisionFallbackProvenance;
  rawTsvPages: Array<{ page: number; tsv: string }>;
  error?: string;
  visionUsed: boolean;
  ocrMeanConfidence: number | null;
}

async function resolveOcrPagesWithFallback(
  inputs: readonly OcrPageInput[],
  options: ResolvedCaptureOptions
): Promise<ResolvedOcrPages> {
  const pages: PageOcrResult[] = [];
  const rawTsvPages: Array<{ page: number; tsv: string }> = [];
  const recoveredPages: number[] = [];
  const pageOriginalOcrConfidence: Record<string, number | null> = {};
  const errors: string[] = [];
  let visionModelId: string | undefined;
  let visionPromptHash: string | undefined;
  let recoveredOriginalWords = 0;
  let recoveredOriginalConfidenceSum = 0;
  let includedWords = 0;
  let includedConfidenceSum = 0;

  for (const input of inputs) {
    const parsed = input.parsed;
    let result: PageOcrResult = {
      page: input.page,
      text: input.text,
      meanConfidence: parsed.meanConfidence,
      confidenceSum: parsed.confidenceSum,
      wordCount: parsed.wordCount,
      bboxes: input.bboxes,
      direction: input.direction,
      columnCount: input.columnCount,
      columnDetectionConfidence: input.columnDetectionConfidence,
      ocrTextIncluded: true
    };
    const failsFloor = !pageMeetsOcrQualityFloor(input.text, parsed.meanConfidence);
    let recovered = false;

    if (failsFloor && options.visionFallback !== undefined) {
      try {
        const response = await options.visionFallback.extractPage({
          page: input.page,
          imageBytes: input.image(),
          mimeType: input.mimeType,
          lang: options.ocr.lang
        });
        const responseText = typeof response.text === 'string' ? response.text : '';
        const direction = detectTextDirection(responseText, input.direction);
        const columnInfo = visionColumnInfo(response);
        const bboxes = visionBlocksToBBoxes(response.blocks, input.page, direction);
        result = {
          page: input.page,
          text: responseText,
          meanConfidence: null,
          confidenceSum: 0,
          wordCount: 0,
          bboxes,
          direction,
          columnCount: columnInfo.columnCount,
          columnDetectionConfidence: columnInfo.columnDetectionConfidence,
          ocrTextIncluded: false
        };
        recovered = true;
        recoveredPages.push(input.page);
        pageOriginalOcrConfidence[String(input.page)] = parsed.meanConfidence;
        recoveredOriginalWords += parsed.wordCount;
        recoveredOriginalConfidenceSum += parsed.confidenceSum;
        if (visionModelId === undefined) visionModelId = response.modelId ?? '';
        if (visionPromptHash === undefined && response.promptHash !== undefined) {
          visionPromptHash = response.promptHash;
        }
      } catch (error) {
        errors.push(errorMessage(error));
      }
    }

    if (!recovered) rawTsvPages.push({ page: input.page, tsv: input.tsv });
    if (result.ocrTextIncluded) {
      includedWords += result.wordCount;
      includedConfidenceSum += result.confidenceSum;
    }
    pages.push(result);
  }

  let visionFallback: VisionFallbackProvenance | undefined;
  if (recoveredPages.length > 0) {
    const originalOcrConfidence =
      recoveredOriginalWords === 0
        ? null
        : round2(recoveredOriginalConfidenceSum / recoveredOriginalWords);
    visionFallback = {
      used: true,
      modelId: visionModelId ?? '',
      ...(visionPromptHash !== undefined ? { promptHash: visionPromptHash } : {}),
      pages: recoveredPages,
      originalOcrConfidence,
      pageOriginalOcrConfidence
    };
  }

  const ocrMeanConfidence =
    includedWords === 0 ? null : round2(includedConfidenceSum / includedWords);
  const resolved: ResolvedOcrPages = {
    pages,
    rawTsvPages,
    visionUsed: recoveredPages.length > 0,
    ocrMeanConfidence
  };
  if (visionFallback !== undefined) resolved.visionFallback = visionFallback;
  if (errors.length > 0) resolved.error = errors.join('; ');
  return resolved;
}

function summarizeOcrPageResults(
  pages: readonly PageOcrResult[],
  documentText: string
): {
  readingDirection: TextDirection;
  columnCount: 1 | 2;
  columnDetectionConfidence: number;
} {
  let readingDirection: TextDirection;
  if (pages.length === 0) {
    readingDirection = detectTextDirection(documentText);
  } else {
    const firstDirection = pages[0]!.direction;
    readingDirection = pages.every((page) => page.direction === firstDirection)
      ? firstDirection
      : detectTextDirection(documentText, firstDirection);
  }
  const columnCount: 1 | 2 = pages.some((page) => page.columnCount === 2) ? 2 : 1;
  let columnDetectionConfidence = 0;
  for (const page of pages) {
    if (page.columnDetectionConfidence > columnDetectionConfidence) {
      columnDetectionConfidence = page.columnDetectionConfidence;
    }
  }
  return { readingDirection, columnCount, columnDetectionConfidence };
}

function pageNumberFromImagePath(imagePath: string, fallback: number): number {
  const match = /(\d+)\.png$/i.exec(basename(imagePath));
  if (match) {
    const value = Number.parseInt(match[1]!, 10);
    if (Number.isFinite(value) && value > 0) return value;
  }
  return fallback;
}

async function runImageOcr(
  bytes: Uint8Array,
  ext: string,
  options: ResolvedCaptureOptions
): Promise<ExtractedDocument> {
  const tmpDir = mkdtempSync(join(tmpdir(), 'deepepisteme-ocr-'));
  try {
    const imagePath = join(tmpDir, `input.${ext}`);
    writeFileSync(imagePath, bytes);
    let stdout = '';
    try {
      const result = await options.execFileImpl(
        options.ocr.tesseractBin,
        [imagePath, 'stdout', '-l', options.ocr.lang, '--psm', String(options.ocr.psm), 'tsv'],
        { encoding: 'utf8', timeout: options.timeoutMs, maxBuffer: DEFAULT_MAX_BODY_BYTES }
      );
      stdout = result.stdout;
    } catch (error) {
      const classified = classifyExecError(error);
      const failedDoc = emptyDocument(
        'tesseract',
        classified.version,
        classified.flag,
        classified.error
      );
      failedDoc.ocrLang = options.ocr.lang;
      return failedDoc;
    }
    const parsed = parseTesseractTsvDetailed(stdout);
    const resolved = await resolveOcrPagesWithFallback(
      [
        {
          page: 1,
          text: parsed.text,
          parsed,
          tsv: stdout,
          bboxes: parsed.bboxes.map((bbox) => ({ ...bbox, page: 1 })),
          direction: parsed.direction,
          columnCount: parsed.columnCount,
          columnDetectionConfidence: parsed.columnDetectionConfidence,
          image: () => bytes,
          mimeType: mimeTypeForImageExtension(ext)
        }
      ],
      options
    );
    const pageTexts = resolved.pages.map((page) => page.text);
    const summary = summarizeOcrPageResults(resolved.pages, pageTexts.join('\n\n'));
    const metadata: PagedDocumentOcrMetadata = {
      pages: resolved.pages,
      ocrLang: options.ocr.lang,
      readingDirection: summary.readingDirection,
      columnCount: summary.columnCount,
      columnDetectionConfidence: summary.columnDetectionConfidence,
      rawTsvPages: resolved.rawTsvPages
    };
    if (resolved.visionFallback !== undefined) metadata.visionFallback = resolved.visionFallback;
    if (resolved.error !== undefined) metadata.error = resolved.error;
    return buildPagedDocument(
      pageTexts,
      resolved.visionUsed ? 'tesseract+vision' : 'tesseract',
      'system',
      resolved.ocrMeanConfidence,
      metadata
    );
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

function splitPdftotextPages(stdout: string): string[] {
  const normalized = stdout.replace(/\r\n?/g, '\n');
  if (normalized.length === 0) return [];
  const segments = normalized.split('\f');
  if (segments.length > 1 && (segments[segments.length - 1] ?? '').trim() === '') {
    segments.pop();
  }
  return segments.map((segment) => normalizePdfPageText(segment));
}

async function pdftotextVersion(options: ResolvedCaptureOptions): Promise<string> {
  if (!options.usingDefaultExecFile) return 'system';
  try {
    const result = await options.execFileImpl(options.pdftotextBin, ['-v'], {
      encoding: 'utf8',
      timeout: options.timeoutMs,
      maxBuffer: DEFAULT_MAX_BODY_BYTES
    });
    const text = `${result.stderr}\n${result.stdout}`;
    const match = /(\d+\.\d+(?:\.\d+)?)/.exec(text);
    return match ? match[1]! : 'system';
  } catch {
    return 'system';
  }
}

function listRenderedPngPages(tmpDir: string, outPrefix: string): string[] {
  const prefixBase = basename(outPrefix);
  let names: string[] = [];
  try {
    names = readdirSync(tmpDir);
  } catch {
    return [];
  }
  const byPage = new Map<number, { name: string; preferred: boolean }>();
  const loose: string[] = [];

  for (const name of names) {
    if (!name.toLowerCase().endsWith('.png')) continue;
    if (!name.startsWith(prefixBase)) continue;
    const match = /(\d+)\.png$/i.exec(name);
    if (!match) {
      loose.push(name);
      continue;
    }
    const pageNumber = Number.parseInt(match[1]!, 10);
    if (!Number.isFinite(pageNumber)) {
      loose.push(name);
      continue;
    }
    const preferred = name === `${prefixBase}-${pageNumber}.png`;
    const existing = byPage.get(pageNumber);
    if (
      !existing ||
      (preferred && !existing.preferred) ||
      (preferred === existing.preferred && name < existing.name)
    ) {
      byPage.set(pageNumber, { name, preferred });
    }
  }

  if (byPage.size > 0) {
    return [...byPage.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, info]) => join(tmpDir, info.name));
  }
  return loose.sort().map((name) => join(tmpDir, name));
}

async function ocrPdfPages(
  pdfPath: string,
  tmpDir: string,
  options: ResolvedCaptureOptions
): Promise<ExtractedDocument> {
  const outPrefix = join(tmpDir, 'page');
  try {
    await options.execFileImpl(
      options.ocr.pdftoppmBin,
      ['-png', '-r', '200', pdfPath, outPrefix],
      { encoding: 'utf8', timeout: options.timeoutMs, maxBuffer: DEFAULT_MAX_BODY_BYTES }
    );
  } catch (error) {
    const classified = classifyExecError(error);
    const failedDoc = emptyDocument(
      'tesseract',
      classified.version,
      classified.flag,
      classified.error
    );
    failedDoc.ocrLang = options.ocr.lang;
    return failedDoc;
  }

  const imagePaths = listRenderedPngPages(tmpDir, outPrefix);
  if (imagePaths.length === 0) {
    const failedDoc = emptyDocument(
      'tesseract',
      'error',
      'extractor-error',
      'pdftoppm produced no page images'
    );
    failedDoc.ocrLang = options.ocr.lang;
    return failedDoc;
  }

  interface PreparedOcrPage {
    page: number;
    imagePath: string;
    stdout: string;
    parsed: ParsedTesseractTsv;
  }
  const prepared: PreparedOcrPage[] = [];
  for (let index = 0; index < imagePaths.length; index++) {
    const imagePath = imagePaths[index]!;
    let stdout = '';
    try {
      const result = await options.execFileImpl(
        options.ocr.tesseractBin,
        [imagePath, 'stdout', '-l', options.ocr.lang, '--psm', String(options.ocr.psm), 'tsv'],
        { encoding: 'utf8', timeout: options.timeoutMs, maxBuffer: DEFAULT_MAX_BODY_BYTES }
      );
      stdout = result.stdout;
    } catch (error) {
      const classified = classifyExecError(error);
      const failedDoc = emptyDocument(
        'tesseract',
        classified.version,
        classified.flag,
        classified.error
      );
      failedDoc.ocrLang = options.ocr.lang;
      return failedDoc;
    }
    const parsed = parseTesseractTsvDetailed(stdout);
    prepared.push({
      page: pageNumberFromImagePath(imagePath, index + 1),
      imagePath,
      stdout,
      parsed
    });
  }

  const resolved = await resolveOcrPagesWithFallback(
    prepared.map((entry) => ({
      page: entry.page,
      text: entry.parsed.text,
      parsed: entry.parsed,
      tsv: entry.stdout,
      bboxes: entry.parsed.bboxes.map((bbox) => ({ ...bbox, page: entry.page })),
      direction: entry.parsed.direction,
      columnCount: entry.parsed.columnCount,
      columnDetectionConfidence: entry.parsed.columnDetectionConfidence,
      image: () => new Uint8Array(readFileSync(entry.imagePath)),
      mimeType: mimeTypeForImageExtension('png')
    })),
    options
  );

  const pageTexts = resolved.pages.map((page) => page.text);
  const summary = summarizeOcrPageResults(resolved.pages, pageTexts.join('\n\n'));
  const metadata: PagedDocumentOcrMetadata = {
    pages: resolved.pages,
    ocrLang: options.ocr.lang,
    readingDirection: summary.readingDirection,
    columnCount: summary.columnCount,
    columnDetectionConfidence: summary.columnDetectionConfidence,
    rawTsvPages: resolved.rawTsvPages
  };
  if (resolved.visionFallback !== undefined) metadata.visionFallback = resolved.visionFallback;
  if (resolved.error !== undefined) metadata.error = resolved.error;
  return buildPagedDocument(
    pageTexts,
    resolved.visionUsed ? 'tesseract+vision' : 'tesseract',
    'system',
    resolved.ocrMeanConfidence,
    metadata
  );
}

async function extractPdfDocument(
  pdfBytes: Uint8Array,
  options: ResolvedCaptureOptions
): Promise<ExtractedDocument> {
  const tmpDir = mkdtempSync(join(tmpdir(), 'deepepisteme-pdf-'));
  try {
    const pdfPath = join(tmpDir, 'input.pdf');
    writeFileSync(pdfPath, pdfBytes);
    let primary: ExtractedDocument;
    try {
      const result = await options.execFileImpl(
        options.pdftotextBin,
        ['-enc', 'UTF-8', pdfPath, '-'],
        { encoding: 'utf8', timeout: options.timeoutMs, maxBuffer: DEFAULT_MAX_BODY_BYTES }
      );
      const version = await pdftotextVersion(options);
      const pageTexts = splitPdftotextPages(result.stdout);
      primary = buildPagedDocument(pageTexts, 'pdftotext', version, null);
    } catch {
      // A missing or failing pdftotext binary falls back to the built-in parser.
      primary = extractPdfBasic(pdfBytes);
    }
    const needsOcr =
      primary.flag === undefined &&
      (primary.text.trim().length === 0 || primary.unreadableRatio > MAX_UNREADABLE_RATIO);
    if (needsOcr && options.ocr.enabled) {
      return await ocrPdfPages(pdfPath, tmpDir, options);
    }
    return primary;
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function extractDocument(
  bytes: Uint8Array,
  ext: string,
  options: ResolvedCaptureOptions
): Promise<ExtractedDocument> {
  if (ext === 'html') {
    return extractHtml(Buffer.from(bytes).toString('utf8'));
  }
  if (ext === 'pdf') {
    return extractPdfDocument(bytes, options);
  }
  if (ext === 'txt' || ext === 'json' || ext === 'xml') {
    return extractPlainText(Buffer.from(bytes).toString('utf8'), 'text');
  }
  if (IMAGE_EXTENSIONS.has(ext)) {
    if (options.ocr.enabled !== true) {
      return emptyDocument('none', '0', 'low-quality-text');
    }
    return runImageOcr(bytes, ext, options);
  }
  return emptyDocument('none', '0', 'low-quality-text');
}

// ---------------------------------------------------------------------------
// Content-addressed store persistence
// ---------------------------------------------------------------------------

interface ExistingCapture {
  sha256: string;
  dir: string;
  meta: CaptureMeta;
}

function isValidCaptureDir(storeDir: string, sha256: string): ExistingCapture | null {
  if (!/^[0-9a-f]{64}$/.test(sha256)) return null;
  const dir = join(storeDir, sha256);
  try {
    const metaPath = join(dir, 'meta.json');
    if (!existsSync(metaPath)) return null;
    const parsed = JSON.parse(readFileSync(metaPath, 'utf8')) as Partial<CaptureMeta> | null;
    if (!parsed || typeof parsed !== 'object') return null;
    if (parsed.sha256 !== sha256) return null;
    if (parsed.schemaVersion !== CAPTURE_SCHEMA_VERSION) return null;
    if (typeof parsed.rawExtension !== 'string' || !ALLOWED_EXTENSIONS.has(parsed.rawExtension)) {
      return null;
    }
    if (typeof parsed.requestedUrl !== 'string') return null;
    if (typeof parsed.extractor !== 'string') return null;
    if (typeof parsed.fetchedAt !== 'string' || Number.isNaN(Date.parse(parsed.fetchedAt))) {
      return null;
    }
    const quality = parsed.quality as Partial<CaptureQuality> | undefined;
    if (!quality || typeof quality !== 'object' || typeof quality.qualityFloorPassed !== 'boolean') {
      return null;
    }
    if (!existsSync(join(dir, `raw.${parsed.rawExtension}`))) return null;
    if (!existsSync(join(dir, 'text.txt'))) return null;
    if (!existsSync(join(dir, 'offsets.json'))) return null;
    return { sha256, dir, meta: parsed as CaptureMeta };
  } catch {
    return null;
  }
}

function loadCacheIndex(storeDir: string): Map<string, ExistingCapture> {
  const index = new Map<string, ExistingCapture>();
  try {
    for (const entry of readdirSync(storeDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (!/^[0-9a-f]{64}$/.test(entry.name)) continue;
      const existing = isValidCaptureDir(storeDir, entry.name);
      if (!existing) continue;
      const key = normalizeUrlForCompare(existing.meta.requestedUrl);
      const prior = index.get(key);
      if (
        !prior ||
        Date.parse(existing.meta.fetchedAt) >= Date.parse(prior.meta.fetchedAt)
      ) {
        index.set(key, existing);
      }
    }
  } catch {
    return index;
  }
  return index;
}

function writeCaptureDir(
  storeDir: string,
  sha256: string,
  rawExt: string,
  rawBytes: Uint8Array,
  text: string,
  offsets: CaptureOffsets,
  meta: CaptureMeta,
  tables?: CaptureTablesArtifact
): { dir: string } {
  mkdirSync(storeDir, { recursive: true });
  const targetDir = join(storeDir, sha256);
  const tmpDir = mkdtempSync(join(storeDir, `.tmp-${sha256.slice(0, 12)}-`));
  try {
    writeFileSync(join(tmpDir, `raw.${rawExt}`), rawBytes);
    writeFileSync(join(tmpDir, 'text.txt'), text, 'utf8');
    writeFileSync(join(tmpDir, 'offsets.json'), `${JSON.stringify(offsets, null, 2)}\n`, 'utf8');
    writeFileSync(join(tmpDir, 'meta.json'), `${JSON.stringify(meta, null, 2)}\n`, 'utf8');
    if (tables !== undefined) {
      writeFileSync(join(tmpDir, 'tables.json'), `${JSON.stringify(tables, null, 2)}\n`, 'utf8');
    }

    if (!existsSync(targetDir)) {
      renameSync(tmpDir, targetDir);
    } else {
      const backupDir = join(
        storeDir,
        `.old-${sha256.slice(0, 12)}-${randomBytes(6).toString('hex')}`
      );
      renameSync(targetDir, backupDir);
      try {
        renameSync(tmpDir, targetDir);
      } catch (error) {
        try {
          if (!existsSync(targetDir) && existsSync(backupDir)) {
            renameSync(backupDir, targetDir);
          }
        } catch {
          // Restoring the old capture is best effort after a rename failure.
        }
        throw error;
      }
      rmSync(backupDir, { recursive: true, force: true });
    }
  } finally {
    if (existsSync(tmpDir)) {
      try {
        rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        // Cleanup of the temp directory is best effort.
      }
    }
  }
  return { dir: targetDir };
}

// ---------------------------------------------------------------------------
// Capture orchestration
// ---------------------------------------------------------------------------

function invalidUrlResult(source: CaptureSource, message: string): CaptureResult {
  return {
    id: source.id,
    url: source.url,
    status: 'unreadable',
    sha256: null,
    dir: null,
    httpStatus: null,
    finalUrl: null,
    waybackSnapshotUrl: null,
    extractor: null,
    quality: null,
    meta: null,
    reused: false,
    wrote: false,
    error: message
  };
}

function failureResult(
  source: CaptureSource,
  status: CaptureStatus,
  partial: {
    httpStatus?: number | null;
    finalUrl?: string | null;
    waybackSnapshotUrl?: string | null;
    error?: string;
  } = {}
): CaptureResult {
  const result: CaptureResult = {
    id: source.id,
    url: source.url,
    status,
    sha256: null,
    dir: null,
    httpStatus: partial.httpStatus ?? null,
    finalUrl: partial.finalUrl ?? null,
    waybackSnapshotUrl: partial.waybackSnapshotUrl ?? null,
    extractor: null,
    quality: null,
    meta: null,
    reused: false,
    wrote: false
  };
  if (partial.error !== undefined) result.error = partial.error;
  return result;
}

function reusedResult(
  source: CaptureSource,
  status: 'cached' | 'deduplicated',
  existing: ExistingCapture
): CaptureResult {
  const meta = existing.meta;
  const result: CaptureResult = {
    id: source.id,
    url: source.url,
    status,
    sha256: existing.sha256,
    dir: existing.dir,
    httpStatus: meta.httpStatus,
    finalUrl: meta.finalUrl,
    waybackSnapshotUrl: meta.waybackSnapshotUrl,
    extractor: meta.extractor,
    quality: meta.quality,
    meta,
    reused: true,
    wrote: false
  };
  if (meta.quality.flag !== undefined) result.flag = meta.quality.flag;
  return result;
}

interface CaptureContext extends FetchContext {
  cache: Map<string, ExistingCapture>;
  cacheEnabled: boolean;
}

function needsOcrUpgrade(existing: ExistingCapture, options: ResolvedCaptureOptions): boolean {
  const meta = existing.meta;
  if (
    options.extractTables === true &&
    !existsSync(join(existing.dir, 'tables.json'))
  ) {
    return true;
  }
  if (
    options.visionFallback !== undefined &&
    !meta.quality.qualityFloorPassed &&
    !meta.visionFallback?.used
  ) {
    return true;
  }
  return (
    options.ocr.enabled &&
    !meta.quality.qualityFloorPassed &&
    !meta.extractor.includes('tesseract')
  );
}

async function captureOne(source: CaptureSource, ctx: CaptureContext): Promise<CaptureResult> {
  const options = ctx.options;

  try {
    const parsedUrl = new URL(source.url);
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      return invalidUrlResult(source, `invalid URL scheme: ${parsedUrl.protocol}`);
    }
  } catch {
    return invalidUrlResult(source, 'invalid URL');
  }

  const nowMs = options.now().getTime();
  if (ctx.cacheEnabled) {
    const cached = ctx.cache.get(normalizeUrlForCompare(source.url));
    if (cached) {
      const fetchedAtMs = Date.parse(cached.meta.fetchedAt);
      const fresh = Number.isFinite(fetchedAtMs) && nowMs - fetchedAtMs < options.cacheTtlMs;
      if (fresh && !needsOcrUpgrade(cached, options)) {
        return reusedResult(source, 'cached', cached);
      }
    }
  }

  const live = await fetchBytes(source.url, ctx);
  let bytes: Uint8Array | null = null;
  let httpStatus: number | null = null;
  let finalUrl: string | null = null;
  let contentType: string | null = null;
  let waybackSnapshotUrl: string | null = null;
  let fromWayback = false;

  if (live.ok) {
    bytes = live.bytes;
    httpStatus = live.httpStatus;
    finalUrl = live.finalUrl;
    contentType = live.contentType;
  } else if (live.kind === 'blocked') {
    return failureResult(source, 'blocked', {
      httpStatus: live.httpStatus,
      finalUrl: live.finalUrl,
      error: live.error
    });
  } else if (live.kind === 'too-large') {
    return failureResult(source, 'unreadable', {
      httpStatus: live.httpStatus,
      finalUrl: live.finalUrl,
      error: live.error
    });
  } else {
    if (options.waybackApi !== null) {
      const snapshot = await waybackLookup(source.url, ctx);
      if (snapshot) {
        waybackSnapshotUrl = snapshot.url;
        const snapshotFetch = await fetchBytes(snapshot.url, ctx);
        if (snapshotFetch.ok) {
          bytes = snapshotFetch.bytes;
          httpStatus = snapshotFetch.httpStatus;
          finalUrl = snapshotFetch.finalUrl;
          contentType = snapshotFetch.contentType;
          fromWayback = true;
        }
      }
    }
    if (bytes === null) {
      const status: CaptureStatus = live.kind === 'timeout' ? 'timeout' : 'dead';
      return failureResult(source, status, {
        httpStatus: live.httpStatus,
        finalUrl: live.finalUrl,
        waybackSnapshotUrl,
        error: live.error
      });
    }
  }

  const capturedBytes = bytes;
  const sha256 = sha256Hex(capturedBytes);

  if (!options.forceReextract) {
    const existing = isValidCaptureDir(options.storeDir, sha256);
    if (existing && !needsOcrUpgrade(existing, options)) {
      return reusedResult(source, 'deduplicated', existing);
    }
  }

  const ext = detectExtension(contentType, capturedBytes, finalUrl ?? source.url);
  let doc: ExtractedDocument;
  let extractionError: string | undefined;
  try {
    doc = await extractDocument(capturedBytes, ext, options);
  } catch (error) {
    extractionError = errorMessage(error);
    doc = emptyDocument('none', '0', 'extractor-error', extractionError);
  }

  let tablesArtifact: CaptureTablesArtifact | undefined;
  if (options.extractTables === true) {
    const pages = doc.pages;
    let tables: CaptureTable[];
    if (ext === 'html') {
      const rawHtml = Buffer.from(capturedBytes).toString('utf8');
      tables = extractTablesFromHtml(rawHtml, doc.text, { pages });
    } else if (doc.rawTsvPages !== undefined) {
      tables = extractTablesFromTsv(doc.rawTsvPages, doc.text, { pages });
      if (tables.length === 0) {
        tables = extractTablesFromText(doc.text, { pages });
      }
    } else {
      tables = extractTablesFromText(doc.text, { pages });
    }
    tablesArtifact = {
      schemaVersion: CAPTURE_SCHEMA_VERSION,
      sha256,
      tables
    };
  }

  const quality = evaluateQuality({
    text: doc.text,
    unreadableRatio: doc.unreadableRatio,
    boilerplateRatio: doc.boilerplateRatio,
    ocrMeanConfidence: doc.ocrMeanConfidence,
    explicitFlag: doc.flag
  });

  const offsets: CaptureOffsets = {
    schemaVersion: CAPTURE_SCHEMA_VERSION,
    sha256,
    byteLength: byteLengthOf(doc.text),
    lineCount: doc.lines.length,
    pages: doc.pages,
    lines: doc.lines,
    blocks: doc.blocks,
    ...(doc.bboxes !== undefined ? { bboxes: doc.bboxes } : {})
  };

  const meta: CaptureMeta = {
    schemaVersion: CAPTURE_SCHEMA_VERSION,
    sha256,
    requestedUrl: source.url,
    finalUrl,
    httpStatus,
    fetchedAt: options.now().toISOString(),
    contentType,
    rawExtension: ext,
    rawByteLength: capturedBytes.byteLength,
    waybackSnapshotUrl,
    extractor: doc.extractor,
    extractorVersion: doc.extractorVersion,
    quality
  };
  if (doc.ocrLang !== undefined) meta.ocrLang = doc.ocrLang;
  if (doc.readingDirection !== undefined) meta.readingDirection = doc.readingDirection;
  if (doc.columnCount !== undefined) meta.columnCount = doc.columnCount;
  if (doc.columnDetectionConfidence !== undefined) {
    meta.columnDetectionConfidence = doc.columnDetectionConfidence;
  }
  if (doc.visionFallback !== undefined) meta.visionFallback = doc.visionFallback;
  if (tablesArtifact !== undefined) meta.tableCount = tablesArtifact.tables.length;

  const { dir } = writeCaptureDir(
    options.storeDir,
    sha256,
    ext,
    capturedBytes,
    doc.text,
    offsets,
    meta,
    tablesArtifact
  );

  const status: CaptureStatus = quality.qualityFloorPassed
    ? fromWayback
      ? 'wayback'
      : 'captured'
    : 'unreadable';

  const result: CaptureResult = {
    id: source.id,
    url: source.url,
    status,
    sha256,
    dir,
    httpStatus,
    finalUrl,
    waybackSnapshotUrl,
    extractor: doc.extractor,
    quality,
    meta,
    reused: false,
    wrote: true
  };
  if (quality.flag !== undefined) result.flag = quality.flag;
  const finalError = extractionError ?? doc.error;
  if (finalError !== undefined) result.error = finalError;

  if (ctx.cacheEnabled) {
    ctx.cache.set(normalizeUrlForCompare(source.url), { sha256, dir, meta });
  }
  return result;
}

export async function captureSources(
  sources: readonly CaptureSource[],
  options: CaptureOptions
): Promise<CaptureResult[]> {
  const resolved = resolveCaptureOptions(options);
  const lastAtByHost = new Map<string, number>();
  const sleep = (ms: number): Promise<void> =>
    new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
  const limit: HostLimiter = async (host: string): Promise<void> => {
    if (resolved.delayMs <= 0) {
      lastAtByHost.set(host, Date.now());
      return;
    }
    const lastAt = lastAtByHost.get(host);
    if (lastAt !== undefined) {
      const wait = resolved.delayMs - (Date.now() - lastAt);
      if (wait > 0) await sleep(wait);
    }
    lastAtByHost.set(host, Date.now());
  };

  const cacheEnabled = resolved.cacheTtlMs > 0 && !resolved.forceReextract;
  const cache = cacheEnabled ? loadCacheIndex(resolved.storeDir) : new Map<string, ExistingCapture>();
  const ctx: CaptureContext = { options: resolved, limit, cache, cacheEnabled };

  const results: CaptureResult[] = [];
  for (const source of sources) {
    results.push(await captureOne(source, ctx));
  }
  return results;
}

export async function captureSource(
  source: CaptureSource,
  options: CaptureOptions
): Promise<CaptureResult> {
  const results = await captureSources([source], options);
  return results[0]!;
}

// ---------------------------------------------------------------------------
// Span mapping and verification
// ---------------------------------------------------------------------------

function lineAtByte(lines: readonly CaptureLineOffset[], byteOffset: number): number | null {
  let found: number | null = null;
  for (const line of lines) {
    if (line.startByte <= byteOffset) found = line.line;
    else break;
  }
  return found;
}

function pageAtByte(pages: readonly CapturePageOffset[], byteOffset: number): number | null {
  let emptyMatch: number | null = null;
  for (const page of pages) {
    if (page.endByte > page.startByte) {
      if (byteOffset >= page.startByte && byteOffset < page.endByte) return page.page;
    } else if (byteOffset === page.startByte) {
      emptyMatch = page.page;
    }
  }
  return emptyMatch;
}

export function mapByteSpanToLocation(
  offsets: CaptureOffsets,
  startByte: number,
  endByte: number
): { page: number | null; pageEnd: number | null; startLine: number | null; endLine: number | null } {
  const lines = Array.isArray(offsets.lines) ? offsets.lines : [];
  const pages = Array.isArray(offsets.pages) ? offsets.pages : [];
  const lastByte = endByte > startByte ? endByte - 1 : startByte;
  const startLine = lineAtByte(lines, startByte);
  const endLine = lineAtByte(lines, lastByte);
  const startPage = pageAtByte(pages, startByte);
  const endPage = pageAtByte(pages, lastByte);
  const page = startPage ?? endPage;
  const pageEnd = endPage ?? startPage;
  return { page, pageEnd, startLine, endLine };
}

interface NormalizedEntry {
  ch: string;
  start: number;
  end: number;
}

function normalizeWindowForWhitespaceSearch(
  windowBytes: Buffer,
  windowStart: number
): { text: string; mapStart: number[]; mapEnd: number[] } {
  const windowText = windowBytes.toString('utf8');
  const entries: NormalizedEntry[] = [];
  let relativeByte = 0;
  let pendingWhitespaceStart: number | null = null;
  let pendingWhitespaceEnd = 0;
  let hasContent = false;

  for (const ch of windowText) {
    const bytes = Buffer.byteLength(ch, 'utf8');
    const absStart = windowStart + relativeByte;
    const absEnd = absStart + bytes;
    relativeByte += bytes;
    if (/\s/.test(ch)) {
      if (pendingWhitespaceStart === null) pendingWhitespaceStart = absStart;
      pendingWhitespaceEnd = absEnd;
      continue;
    }
    if (pendingWhitespaceStart !== null) {
      if (hasContent) {
        entries.push({ ch: ' ', start: pendingWhitespaceStart, end: pendingWhitespaceEnd });
      }
      pendingWhitespaceStart = null;
    }
    entries.push({ ch, start: absStart, end: absEnd });
    hasContent = true;
  }

  let text = '';
  const mapStart: number[] = [];
  const mapEnd: number[] = [];
  for (const entry of entries) {
    text += entry.ch;
    for (let unit = 0; unit < entry.ch.length; unit++) {
      mapStart.push(entry.start);
      mapEnd.push(entry.end);
    }
  }
  return { text, mapStart, mapEnd };
}

function spanBaseResult(
  sha256: string,
  status: SpanVerificationStatus,
  reason?: string
): SpanVerificationResult {
  const result: SpanVerificationResult = {
    verified: false,
    status,
    sha256,
    startByte: null,
    endByte: null,
    page: null,
    pageEnd: null,
    startLine: null,
    endLine: null,
    matchedText: null
  };
  if (reason !== undefined) result.reason = reason;
  return result;
}

export function verifySpanInCapture(
  storeDir: string,
  sha256: string,
  quote: string,
  locator?: CaptureSpanLocator
): SpanVerificationResult {
  if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) {
    return spanBaseResult(typeof sha256 === 'string' ? sha256 : '', 'invalid-input', 'invalid sha256');
  }
  if (typeof quote !== 'string' || quote.trim().length === 0) {
    return spanBaseResult(sha256, 'invalid-input', 'quote is empty');
  }

  const dir = join(storeDir, sha256);
  const metaPath = join(dir, 'meta.json');
  const textPath = join(dir, 'text.txt');
  const offsetsPath = join(dir, 'offsets.json');
  if (!existsSync(metaPath) || !existsSync(textPath) || !existsSync(offsetsPath)) {
    return spanBaseResult(sha256, 'missing-capture', 'capture artifacts are missing');
  }

  let meta: CaptureMeta;
  let offsets: CaptureOffsets;
  let textBytes: Buffer;
  try {
    meta = JSON.parse(readFileSync(metaPath, 'utf8')) as CaptureMeta;
    offsets = JSON.parse(readFileSync(offsetsPath, 'utf8')) as CaptureOffsets;
    textBytes = readFileSync(textPath);
  } catch {
    return spanBaseResult(sha256, 'missing-capture', 'capture artifacts could not be read');
  }

  if (!meta || typeof meta !== 'object' || meta.sha256 !== sha256) {
    return spanBaseResult(sha256, 'invalid-input', 'capture meta sha256 does not match');
  }
  if (!meta.quality || meta.quality.qualityFloorPassed !== true) {
    const flag = meta.quality?.flag;
    return spanBaseResult(
      sha256,
      'unreadable',
      flag !== undefined
        ? `capture quality floor failed: ${flag}`
        : 'capture quality floor failed'
    );
  }

  const pages = Array.isArray(offsets.pages) ? offsets.pages : [];
  const lines = Array.isArray(offsets.lines) ? offsets.lines : [];
  const safeOffsets: CaptureOffsets = {
    schemaVersion: offsets.schemaVersion,
    sha256: offsets.sha256,
    byteLength: offsets.byteLength,
    lineCount: offsets.lineCount,
    pages,
    lines,
    blocks: Array.isArray(offsets.blocks) ? offsets.blocks : []
  };

  const totalBytes = textBytes.byteLength;
  let windowStart = 0;
  let windowEnd = totalBytes;
  const mismatch = (reason: string): SpanVerificationResult =>
    spanBaseResult(sha256, 'mismatch', reason);

  if (locator) {
    if (locator.startByte !== undefined) {
      if (
        !Number.isInteger(locator.startByte) ||
        locator.startByte < 0 ||
        locator.startByte > totalBytes
      ) {
        return mismatch(`invalid startByte: ${String(locator.startByte)}`);
      }
    }
    if (locator.endByte !== undefined) {
      if (
        !Number.isInteger(locator.endByte) ||
        locator.endByte < 0 ||
        locator.endByte > totalBytes
      ) {
        return mismatch(`invalid endByte: ${String(locator.endByte)}`);
      }
    }
    if (
      locator.startByte !== undefined &&
      locator.endByte !== undefined &&
      locator.startByte > locator.endByte
    ) {
      return mismatch('invalid byte range: startByte exceeds endByte');
    }
    if (locator.startByte !== undefined) {
      windowStart = Math.max(windowStart, locator.startByte);
    }
    if (locator.endByte !== undefined) {
      windowEnd = Math.min(windowEnd, locator.endByte);
    }

    if (locator.page !== undefined) {
      if (!Number.isInteger(locator.page) || locator.page < 1) {
        return mismatch(`page ${String(locator.page)} not found in capture`);
      }
      const pageEntry = pages.find((page) => page.page === locator.page);
      if (!pageEntry) {
        return mismatch(`page ${String(locator.page)} not found in capture`);
      }
      windowStart = Math.max(windowStart, pageEntry.startByte);
      windowEnd = Math.min(windowEnd, pageEntry.endByte);
    }

    if (locator.startLine !== undefined) {
      if (!Number.isInteger(locator.startLine) || locator.startLine < 1) {
        return mismatch(`line ${String(locator.startLine)} not found in capture`);
      }
      const lineEntry = lines.find((line) => line.line === locator.startLine);
      if (!lineEntry) {
        return mismatch(`line ${String(locator.startLine)} not found in capture`);
      }
      windowStart = Math.max(windowStart, lineEntry.startByte);
    }
    if (locator.endLine !== undefined) {
      if (!Number.isInteger(locator.endLine) || locator.endLine < 1) {
        return mismatch(`line ${String(locator.endLine)} not found in capture`);
      }
      const lineEntry = lines.find((line) => line.line === locator.endLine);
      if (!lineEntry) {
        return mismatch(`line ${String(locator.endLine)} not found in capture`);
      }
      windowEnd = Math.min(windowEnd, lineEntry.endByte);
    }
    if (
      locator.startLine !== undefined &&
      locator.endLine !== undefined &&
      locator.startLine > locator.endLine
    ) {
      return mismatch('invalid line range: startLine exceeds endLine');
    }
  }

  if (windowStart > windowEnd) {
    return mismatch('locator constraints produce an inverted window');
  }
  if (windowStart === windowEnd) {
    return mismatch('search window is empty');
  }

  const quoteBuffer = Buffer.from(quote, 'utf8');
  const windowBytes = textBytes.subarray(windowStart, windowEnd);
  let matchStart = -1;
  let matchEnd = -1;

  const relative = windowBytes.indexOf(quoteBuffer);
  if (relative !== -1) {
    matchStart = windowStart + relative;
    matchEnd = matchStart + quoteBuffer.length;
  } else if (locator?.normalizeWhitespace === true) {
    const normalizedQuote = quote.replace(/\s+/g, ' ').trim();
    if (normalizedQuote.length > 0) {
      const normalized = normalizeWindowForWhitespaceSearch(windowBytes, windowStart);
      const foundAt = normalized.text.indexOf(normalizedQuote);
      if (foundAt !== -1) {
        const mappedStart = normalized.mapStart[foundAt];
        const mappedEnd = normalized.mapEnd[foundAt + normalizedQuote.length - 1];
        if (mappedStart !== undefined && mappedEnd !== undefined) {
          matchStart = mappedStart;
          matchEnd = mappedEnd;
        }
      }
    }
  }

  if (matchStart < 0 || matchEnd < 0 || matchEnd < matchStart) {
    return mismatch('quote not found in capture');
  }

  const matchedText = textBytes.subarray(matchStart, matchEnd).toString('utf8');
  const location = mapByteSpanToLocation(safeOffsets, matchStart, matchEnd);
  return {
    verified: true,
    status: 'matched',
    sha256,
    startByte: matchStart,
    endByte: matchEnd,
    page: location.page,
    pageEnd: location.pageEnd,
    startLine: location.startLine,
    endLine: location.endLine,
    matchedText
  };
}
