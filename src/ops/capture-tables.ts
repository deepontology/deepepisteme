/**
 * ops/capture-tables.ts: deterministic table extraction for captures.
 *
 * Detects pipe, tab and aligned-text tables in extracted text, parses HTML
 * table elements that were kept by the HTML extractor, and reconstructs table
 * rows from Tesseract TSV word boxes. Every row carries exact UTF-8 byte
 * offsets and line ranges into text.txt.
 */

import { decodeEntities } from './precheck.ts';
import { detectTextDirection, type TextDirection } from './capture-ocr.ts';

export interface CaptureTableRow {
  rowIndex: number;
  cells: string[];
  startByte: number;
  endByte: number;
  lineRange: [number, number];
}

export interface CaptureTable {
  tableId: string;
  page: number | null;
  headers: string[];
  rows: CaptureTableRow[];
  expectedRowCount?: number;
  rowCountMatches?: boolean;
}

export interface CaptureTablesArtifact {
  schemaVersion: number;
  sha256: string;
  tables: CaptureTable[];
}

export interface ExtractTablesOptions {
  expectedRowCount?: number;
  pages?: ReadonlyArray<{ page: number; startByte: number; endByte: number }>;
}

const ROW_COUNT_ANNOTATION_PATTERN =
  /\b(?:(?:expected|total)\s+(?:rows?|lignes?|filas?)|row\s*count|rowcount|number\s+of\s+rows|nombre\s+de\s+lignes|total\s+(?:de\s+)?lignes?|n[uú]mero\s+de\s+filas?|total\s+(?:de\s+)?filas?|rows?|lignes?|filas?)\s*[:=]?\s*(\d+)\b/i;

function parseRowCountAnnotation(text: string): number | undefined {
  const match = ROW_COUNT_ANNOTATION_PATTERN.exec(text);
  if (!match) return undefined;
  const value = Number.parseInt(match[1] ?? '', 10);
  return Number.isFinite(value) ? value : undefined;
}

interface TextSpan {
  startIndex: number;
  endIndex: number;
  startByte: number;
  endByte: number;
  startLine: number;
  endLine: number;
}

function normalizeFrom(
  text: string,
  fromIndex: number
): { text: string; mapStart: number[]; mapEnd: number[] } {
  let normalized = '';
  const mapStart: number[] = [];
  const mapEnd: number[] = [];
  let index = fromIndex;
  let pendingWhitespaceStart: number | null = null;
  let pendingWhitespaceEnd = 0;
  let hasContent = false;

  while (index < text.length) {
    const cp = text.codePointAt(index);
    if (cp === undefined) break;
    const ch = String.fromCodePoint(cp);
    const width = ch.length;
    if (/\s/.test(ch)) {
      if (pendingWhitespaceStart === null) pendingWhitespaceStart = index;
      pendingWhitespaceEnd = index + width;
      index += width;
      continue;
    }
    if (pendingWhitespaceStart !== null) {
      if (hasContent) {
        normalized += ' ';
        mapStart.push(pendingWhitespaceStart);
        mapEnd.push(pendingWhitespaceEnd);
      }
      pendingWhitespaceStart = null;
    }
    const start = index;
    const end = index + width;
    normalized += ch;
    for (let unit = 0; unit < width; unit++) {
      mapStart.push(start);
      mapEnd.push(end);
    }
    hasContent = true;
    index = end;
  }

  return { text: normalized, mapStart, mapEnd };
}

class TextLocator {
  readonly text: string;
  private readonly lineStarts: number[];
  private cursor = 0;
  private cursorByte = 0;

  constructor(text: string) {
    this.text = text;
    this.lineStarts = [0];
    for (let i = 0; i < text.length; i++) {
      if (text.charCodeAt(i) === 10) this.lineStarts.push(i + 1);
    }
  }

  lineAt(index: number): number {
    const clamped = Math.max(0, Math.min(index, this.text.length));
    let lo = 0;
    let hi = this.lineStarts.length - 1;
    let found = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const value = this.lineStarts[mid]!;
      if (value <= clamped) {
        found = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return found + 1;
  }

  current(): TextSpan {
    const line = this.lineAt(this.cursor);
    return {
      startIndex: this.cursor,
      endIndex: this.cursor,
      startByte: this.cursorByte,
      endByte: this.cursorByte,
      startLine: line,
      endLine: line
    };
  }

  findExact(needle: string): TextSpan | null {
    if (needle.length === 0) return null;
    const index = this.text.indexOf(needle, this.cursor);
    if (index === -1) return null;
    return this.advanceSpan(index, index + needle.length);
  }

  findNormalized(needle: string): TextSpan | null {
    const normalizedNeedle = needle.replace(/\s+/g, ' ').trim();
    if (normalizedNeedle.length === 0) return null;
    const normalized = normalizeFrom(this.text, this.cursor);
    const foundAt = normalized.text.indexOf(normalizedNeedle);
    if (foundAt === -1) return null;
    const startIndex = normalized.mapStart[foundAt];
    const endIndex = normalized.mapEnd[foundAt + normalizedNeedle.length - 1];
    if (startIndex === undefined || endIndex === undefined) return null;
    return this.advanceSpan(startIndex, endIndex);
  }

  private advanceSpan(startIndex: number, endIndex: number): TextSpan {
    if (startIndex > this.cursor) {
      this.cursorByte += Buffer.byteLength(this.text.slice(this.cursor, startIndex), 'utf8');
      this.cursor = startIndex;
    }
    const startByte = this.cursorByte;
    const endByte = startByte + Buffer.byteLength(this.text.slice(startIndex, endIndex), 'utf8');
    this.cursor = endIndex;
    this.cursorByte = endByte;
    const startLine = this.lineAt(startIndex);
    const lastIndex = endIndex > startIndex ? endIndex - 1 : startIndex;
    const endLine = this.lineAt(lastIndex);
    return { startIndex, endIndex, startByte, endByte, startLine, endLine };
  }
}

function pageForByte(
  pages: ExtractTablesOptions['pages'],
  byteOffset: number
): number | null {
  if (!pages) return null;
  for (const page of pages) {
    if (byteOffset >= page.startByte && byteOffset < page.endByte) return page.page;
  }
  for (const page of pages) {
    if (page.endByte === page.startByte && byteOffset === page.startByte) return page.page;
  }
  for (const page of pages) {
    if (byteOffset === page.endByte) return page.page;
  }
  return null;
}

interface ExtractedLine {
  lineNumber: number;
  text: string;
  startByte: number;
  endByte: number;
  startIndex: number;
  endIndex: number;
}

function indexTextLines(text: string): ExtractedLine[] {
  const lines: ExtractedLine[] = [];
  if (text.length === 0) return lines;
  let lineStartIndex = 0;
  let lineNumber = 1;
  let byteCursor = 0;

  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) !== 10) continue;
    const lineText = text.slice(lineStartIndex, i);
    const bytes = Buffer.byteLength(lineText, 'utf8');
    lines.push({
      lineNumber,
      text: lineText,
      startByte: byteCursor,
      endByte: byteCursor + bytes,
      startIndex: lineStartIndex,
      endIndex: i
    });
    byteCursor += bytes + 1;
    lineNumber += 1;
    lineStartIndex = i + 1;
  }

  if (text.charCodeAt(text.length - 1) !== 10) {
    const lineText = text.slice(lineStartIndex);
    const bytes = Buffer.byteLength(lineText, 'utf8');
    lines.push({
      lineNumber,
      text: lineText,
      startByte: byteCursor,
      endByte: byteCursor + bytes,
      startIndex: lineStartIndex,
      endIndex: text.length
    });
  }
  return lines;
}

// ---------------------------------------------------------------------------
// Text table extraction
// ---------------------------------------------------------------------------

type TableFamily = 'pipe' | 'tab' | 'aligned';

interface ClassifiedLine {
  family: TableFamily;
  cells: string[];
  separator: boolean;
}

function isPipeSeparatorCells(cells: readonly string[]): boolean {
  if (cells.length === 0) return false;
  return cells.every((cell) => /^:?-{1,}:?$/.test(cell));
}

function classifyTableLine(lineText: string): ClassifiedLine | null {
  const trimmed = lineText.trim();
  if (trimmed.length === 0) return null;

  if (trimmed.includes('|')) {
    let body = trimmed;
    if (body.startsWith('|')) body = body.slice(1);
    if (body.endsWith('|')) body = body.slice(0, -1);
    const cells = body.split('|').map((cell) => cell.trim());
    if (cells.length >= 2) {
      return { family: 'pipe', cells, separator: isPipeSeparatorCells(cells) };
    }
  }

  if (lineText.includes('\t')) {
    const cells = lineText.split('\t').map((cell) => cell.trim());
    if (cells.length >= 2) {
      return { family: 'tab', cells, separator: false };
    }
  }

  const alignedCells = trimmed.split(/\s{2,}/).map((cell) => cell.trim());
  if (alignedCells.length >= 2 && alignedCells.every((cell) => cell.length > 0)) {
    return { family: 'aligned', cells: alignedCells, separator: false };
  }
  return null;
}

interface TextTableBlock {
  family: TableFamily;
  columnCount?: number;
  rows: Array<{ line: ExtractedLine; cells: string[] }>;
}

function annotationNearLines(
  lines: readonly ExtractedLine[],
  startLineIndex: number,
  endLineIndex: number
): number | undefined {
  for (let distance = 1; distance <= 2; distance++) {
    const before = lines[startLineIndex - distance];
    if (before) {
      const value = parseRowCountAnnotation(before.text);
      if (value !== undefined) return value;
    }
    const after = lines[endLineIndex + distance];
    if (after) {
      const value = parseRowCountAnnotation(after.text);
      if (value !== undefined) return value;
    }
  }
  return undefined;
}

export function extractTablesFromText(
  text: string,
  options: ExtractTablesOptions = {}
): CaptureTable[] {
  const lines = indexTextLines(text);
  const blocks: TextTableBlock[] = [];
  let current: TextTableBlock | null = null;

  const finalizeCurrent = (): void => {
    if (current !== null && current.rows.length > 0) blocks.push(current);
    current = null;
  };

  for (const line of lines) {
    const classified = classifyTableLine(line.text);
    if (classified === null) {
      finalizeCurrent();
      continue;
    }

    if (classified.family === 'pipe' && classified.separator) {
      if (current !== null && current.family === 'pipe') {
        continue;
      }
      finalizeCurrent();
      continue;
    }

    if (current !== null && current.family === classified.family) {
      if (classified.family === 'aligned') {
        if (current.columnCount === classified.cells.length) {
          current.rows.push({ line, cells: classified.cells });
          continue;
        }
        finalizeCurrent();
        current = {
          family: 'aligned',
          columnCount: classified.cells.length,
          rows: [{ line, cells: classified.cells }]
        };
        continue;
      }
      current.rows.push({ line, cells: classified.cells });
      continue;
    }

    finalizeCurrent();
    current = {
      family: classified.family,
      ...(classified.family === 'aligned' ? { columnCount: classified.cells.length } : {}),
      rows: [{ line, cells: classified.cells }]
    };
  }
  finalizeCurrent();

  const tables: CaptureTable[] = [];
  for (const block of blocks) {
    if (block.rows.length < 2) continue;
    const headerRow = block.rows[0]!;
    const dataRows = block.rows.slice(1);
    const startLineNumber = headerRow.line.lineNumber;
    const endLineNumber = block.rows[block.rows.length - 1]!.line.lineNumber;
    const startLineIndex = startLineNumber - 1;
    const endLineIndex = endLineNumber - 1;

    let expectedRowCount = options.expectedRowCount;
    if (expectedRowCount === undefined) {
      expectedRowCount = annotationNearLines(lines, startLineIndex, endLineIndex);
    }

    const rows: CaptureTableRow[] = dataRows.map((row, rowIndex) => ({
      rowIndex,
      cells: row.cells,
      startByte: row.line.startByte,
      endByte: row.line.endByte,
      lineRange: [row.line.lineNumber, row.line.lineNumber]
    }));

    const table: CaptureTable = {
      tableId: `table-${tables.length + 1}`,
      page: pageForByte(options.pages, headerRow.line.startByte),
      headers: [...headerRow.cells],
      rows
    };
    if (expectedRowCount !== undefined) {
      table.expectedRowCount = expectedRowCount;
      table.rowCountMatches = rows.length === expectedRowCount;
    }
    tables.push(table);
  }
  return tables;
}

// ---------------------------------------------------------------------------
// HTML table extraction
// ---------------------------------------------------------------------------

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

const HTML_BOILERPLATE_ROLES = new Set([
  'navigation',
  'banner',
  'contentinfo',
  'complementary'
]);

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

interface HtmlStartTag {
  name: string;
  attrs: Map<string, string>;
  selfClosing: boolean;
}

function parseHtmlStartTag(inner: string): HtmlStartTag | null {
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

interface HtmlToken {
  kind: 'start' | 'end';
  name: string;
  attrs: Map<string, string>;
  selfClosing: boolean;
  start: number;
  end: number;
}

function tokenizeHtml(source: string): HtmlToken[] {
  const tokens: HtmlToken[] = [];
  let i = 0;
  while (i < source.length) {
    const lt = source.indexOf('<', i);
    if (lt === -1) break;
    if (source.startsWith('<!--', lt)) {
      const end = source.indexOf('-->', lt + 4);
      if (end === -1) break;
      i = end + 3;
      continue;
    }
    if (source.startsWith('<![CDATA[', lt)) {
      const end = source.indexOf(']]>', lt + 9);
      if (end === -1) break;
      i = end + 3;
      continue;
    }
    if (lt + 1 >= source.length) break;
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
      if (nameMatch) {
        tokens.push({
          kind: 'end',
          name: nameMatch[1]!.toLowerCase(),
          attrs: new Map(),
          selfClosing: false,
          start: lt,
          end: end + 1
        });
      }
      i = end + 1;
      continue;
    }
    if (!/[A-Za-z]/.test(next)) {
      i = lt + 1;
      continue;
    }
    const end = findHtmlTagEnd(source, lt);
    if (end === -1) break;
    const parsed = parseHtmlStartTag(source.slice(lt + 1, end));
    if (!parsed) {
      i = end + 1;
      continue;
    }
    if (HTML_RAW_TEXT_TAGS.has(parsed.name) && !parsed.selfClosing) {
      const closePattern = new RegExp(`</${parsed.name}\\s*>`, 'i');
      const rest = source.slice(end + 1);
      const closeMatch = closePattern.exec(rest);
      i = closeMatch ? end + 1 + closeMatch.index + closeMatch[0].length : source.length;
      continue;
    }
    tokens.push({
      kind: 'start',
      name: parsed.name,
      attrs: parsed.attrs,
      selfClosing: parsed.selfClosing || HTML_VOID_TAGS.has(parsed.name),
      start: lt,
      end: end + 1
    });
    i = end + 1;
  }
  return tokens;
}

function htmlFragmentToText(fragment: string): string {
  let cleaned = fragment
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
  cleaned = cleaned.replace(
    /<(script|style|textarea|title|noscript|svg|template|iframe|head|select|option)\b[^>]*>[\s\S]*?<\/\1\s*>/gi,
    ' '
  );
  cleaned = cleaned.replace(/<br\s*\/?>/gi, ' ');
  cleaned = cleaned.replace(/<[^>]*>/g, '');
  return decodeEntities(cleaned).replace(/\s+/g, ' ').trim();
}

interface HtmlFrame {
  tag: string;
  stripped: boolean;
  boilerplate: boolean;
}

function frameForHtmlStartTag(
  name: string,
  attrs: Map<string, string>,
  stack: readonly HtmlFrame[]
): HtmlFrame {
  const roleValue = decodeEntities(attrs.get('role') ?? '').toLowerCase();
  const roleBoilerplate = roleValue
    .split(/\s+/)
    .filter(Boolean)
    .some((token) => HTML_BOILERPLATE_ROLES.has(token));
  const ariaHidden =
    decodeEntities(attrs.get('aria-hidden') ?? '').trim().toLowerCase() === 'true';
  const nestedInArticleOrMain = stack.some(
    (frame) => frame.tag === 'article' || frame.tag === 'main'
  );
  const headerFooterBoilerplate =
    (name === 'header' || name === 'footer') && !nestedInArticleOrMain;
  return {
    tag: name,
    stripped: HTML_STRIPPED_CONTAINER_TAGS.has(name),
    boilerplate:
      roleBoilerplate ||
      ariaHidden ||
      HTML_BOILERPLATE_TAGS.has(name) ||
      headerFooterBoilerplate
  };
}

function findMatchingHtmlEnd(
  tokens: readonly HtmlToken[],
  startIndex: number,
  limit: number
): { index: number; found: boolean } {
  const startToken = tokens[startIndex];
  if (!startToken) return { index: limit, found: false };
  const name = startToken.name;
  let depth = 0;
  for (let j = startIndex; j < limit; j++) {
    const token = tokens[j]!;
    if (token.name !== name) continue;
    if (token.kind === 'start') {
      if (!token.selfClosing) depth++;
    } else {
      depth--;
      if (depth === 0) return { index: j, found: true };
    }
  }
  return { index: limit, found: false };
}

interface RawHtmlCell {
  tag: 'th' | 'td';
  text: string;
}

interface RawHtmlRow {
  section: string;
  cells: RawHtmlCell[];
}

interface RawHtmlTable {
  attrs: Map<string, string>;
  start: number;
  end: number;
  caption: string;
  rows: RawHtmlRow[];
}

function parseHtmlRow(
  tokens: readonly HtmlToken[],
  rowStartIndex: number,
  rowEndLimit: number,
  source: string
): RawHtmlRow | null {
  const cells: RawHtmlCell[] = [];
  let j = rowStartIndex + 1;
  while (j < rowEndLimit) {
    const token = tokens[j]!;
    if (token.kind === 'start' && (token.name === 'th' || token.name === 'td')) {
      const closing = findMatchingHtmlEnd(tokens, j, rowEndLimit);
      const contentEndToken = closing.found ? tokens[closing.index] : tokens[rowEndLimit];
      const contentEnd = contentEndToken ? contentEndToken.start : source.length;
      const text = htmlFragmentToText(source.slice(token.end, contentEnd));
      cells.push({ tag: token.name, text });
      j = closing.found ? closing.index + 1 : rowEndLimit;
      continue;
    }
    if (token.kind === 'start' && token.name === 'table') {
      const closing = findMatchingHtmlEnd(tokens, j, rowEndLimit);
      j = closing.found ? closing.index + 1 : rowEndLimit;
      continue;
    }
    j++;
  }
  if (cells.length === 0) return null;
  return { section: 'table', cells };
}

function collectHtmlRowsInRange(
  tokens: readonly HtmlToken[],
  rangeStart: number,
  rangeEnd: number,
  section: string,
  source: string,
  rows: RawHtmlRow[]
): void {
  let j = rangeStart;
  while (j < rangeEnd) {
    const token = tokens[j]!;
    if (token.kind === 'start' && token.name === 'tr') {
      const closing = findMatchingHtmlEnd(tokens, j, rangeEnd);
      const row = parseHtmlRow(tokens, j, closing.found ? closing.index : rangeEnd, source);
      if (row) {
        if (row.cells.some((cell) => cell.text.length > 0)) {
          rows.push({ section, cells: row.cells });
        }
      }
      j = closing.found ? closing.index + 1 : rangeEnd;
      continue;
    }
    if (token.kind === 'start' && token.name === 'table') {
      const closing = findMatchingHtmlEnd(tokens, j, rangeEnd);
      j = closing.found ? closing.index + 1 : rangeEnd;
      continue;
    }
    if (
      token.kind === 'start' &&
      (token.name === 'thead' || token.name === 'tbody' || token.name === 'tfoot')
    ) {
      const closing = findMatchingHtmlEnd(tokens, j, rangeEnd);
      collectHtmlRowsInRange(
        tokens,
        j + 1,
        closing.found ? closing.index : rangeEnd,
        token.name,
        source,
        rows
      );
      j = closing.found ? closing.index + 1 : rangeEnd;
      continue;
    }
    j++;
  }
}

function parseRawHtmlTable(
  tokens: readonly HtmlToken[],
  tableStartIndex: number,
  tableEndIndex: number,
  tableEndFound: boolean,
  source: string
): RawHtmlTable | null {
  const tableToken = tokens[tableStartIndex];
  if (!tableToken) return null;
  const rows: RawHtmlRow[] = [];
  let caption = '';
  let j = tableStartIndex + 1;
  const limit = tableEndFound ? tableEndIndex : tokens.length;
  while (j < limit) {
    const token = tokens[j]!;
    if (token.kind === 'start' && token.name === 'caption') {
      const closing = findMatchingHtmlEnd(tokens, j, limit);
      const contentEndToken = closing.found ? tokens[closing.index] : tokens[limit];
      const contentEnd = contentEndToken ? contentEndToken.start : source.length;
      caption = htmlFragmentToText(source.slice(token.end, contentEnd));
      j = closing.found ? closing.index + 1 : limit;
      continue;
    }
    if (
      token.kind === 'start' &&
      (token.name === 'thead' || token.name === 'tbody' || token.name === 'tfoot')
    ) {
      const closing = findMatchingHtmlEnd(tokens, j, limit);
      collectHtmlRowsInRange(
        tokens,
        j + 1,
        closing.found ? closing.index : limit,
        token.name,
        source,
        rows
      );
      j = closing.found ? closing.index + 1 : limit;
      continue;
    }
    if (token.kind === 'start' && token.name === 'tr') {
      const closing = findMatchingHtmlEnd(tokens, j, limit);
      const row = parseHtmlRow(tokens, j, closing.found ? closing.index : limit, source);
      if (row && row.cells.some((cell) => cell.text.length > 0)) {
        rows.push({ section: 'table', cells: row.cells });
      }
      j = closing.found ? closing.index + 1 : limit;
      continue;
    }
    if (token.kind === 'start' && token.name === 'table') {
      const closing = findMatchingHtmlEnd(tokens, j, limit);
      j = closing.found ? closing.index + 1 : limit;
      continue;
    }
    j++;
  }
  if (rows.length === 0) return null;
  const endToken = tableEndFound ? tokens[tableEndIndex] : undefined;
  return {
    attrs: tableToken.attrs,
    start: tableToken.start,
    end: endToken ? endToken.end : source.length,
    caption,
    rows
  };
}

function collectHtmlTables(html: string): RawHtmlTable[] {
  const tokens = tokenizeHtml(html);
  const tables: RawHtmlTable[] = [];
  const stack: HtmlFrame[] = [];
  let i = 0;

  while (i < tokens.length) {
    const token = tokens[i]!;
    if (token.kind === 'start' && token.name === 'table' && !token.selfClosing) {
      const ancestorStripped = stack.some((frame) => frame.stripped);
      const ancestorBoilerplate = stack.some((frame) => frame.boilerplate);
      const ownFrame = frameForHtmlStartTag(token.name, token.attrs, stack);
      const closing = findMatchingHtmlEnd(tokens, i, tokens.length);
      if (
        !ancestorStripped &&
        !ancestorBoilerplate &&
        !ownFrame.stripped &&
        !ownFrame.boilerplate
      ) {
        const raw = parseRawHtmlTable(
          tokens,
          i,
          closing.index,
          closing.found,
          html
        );
        if (raw) tables.push(raw);
      }
      i = closing.found ? closing.index + 1 : tokens.length;
      continue;
    }

    if (token.kind === 'start') {
      if (!token.selfClosing) {
        stack.push(frameForHtmlStartTag(token.name, token.attrs, stack));
      }
      i++;
      continue;
    }

    let matchIndex = -1;
    for (let index = stack.length - 1; index >= 0; index--) {
      if (stack[index]!.tag === token.name) {
        matchIndex = index;
        break;
      }
    }
    if (matchIndex !== -1) stack.length = matchIndex;
    i++;
  }

  return tables;
}

function isHeaderLikeHtmlRow(row: RawHtmlRow): boolean {
  const texts = row.cells.map((cell) => cell.text.trim()).filter((text) => text.length > 0);
  if (texts.length === 0) return false;
  return texts.every((text) => !/^[\d\s.,%$€£¥+-]+$/.test(text));
}

function parseDataRowCountAttribute(raw: RawHtmlTable): number | undefined {
  const tableAttr = decodeEntities(raw.attrs.get('data-row-count') ?? '').trim();
  if (tableAttr.length > 0) {
    const match = /^(\d+)$/.exec(tableAttr);
    if (match) {
      const value = Number.parseInt(match[1]!, 10);
      if (Number.isFinite(value)) return value;
    }
  }
  return undefined;
}

function parseAdjacentRowCountMarker(raw: RawHtmlTable, source: string): number | undefined {
  const beforeStart = Math.max(0, raw.start - 500);
  const beforeText = htmlFragmentToText(source.slice(beforeStart, raw.start));
  const beforeTail = beforeText.slice(Math.max(0, beforeText.length - 200));
  const fromBefore = parseRowCountAnnotation(beforeTail);
  if (fromBefore !== undefined) return fromBefore;

  const afterEnd = Math.min(source.length, raw.end + 500);
  const afterText = htmlFragmentToText(source.slice(raw.end, afterEnd));
  const afterHead = afterText.slice(0, 200);
  return parseRowCountAnnotation(afterHead);
}

interface MappedHtmlSpan {
  startByte: number;
  endByte: number;
  lineRange: [number, number];
}

function mapHtmlRows(
  raw: RawHtmlTable,
  locator: TextLocator
): Map<number, MappedHtmlSpan> {
  const mapped = new Map<number, MappedHtmlSpan>();
  for (let rowIndex = 0; rowIndex < raw.rows.length; rowIndex++) {
    const row = raw.rows[rowIndex]!;
    let first: TextSpan | null = null;
    let last: TextSpan | null = null;
    for (const cell of row.cells) {
      const cellText = cell.text.trim();
      if (cellText.length === 0) continue;
      const found = locator.findExact(cellText) ?? locator.findNormalized(cellText);
      if (found) {
        if (first === null) first = found;
        last = found;
      }
    }
    if (first !== null && last !== null) {
      mapped.set(rowIndex, {
        startByte: first.startByte,
        endByte: last.endByte,
        lineRange: [first.startLine, last.endLine]
      });
    } else {
      const position = locator.current();
      mapped.set(rowIndex, {
        startByte: position.startByte,
        endByte: position.endByte,
        lineRange: [position.startLine, position.endLine]
      });
    }
  }
  return mapped;
}

export function extractTablesFromHtml(
  html: string,
  extractedText: string,
  options: ExtractTablesOptions = {}
): CaptureTable[] {
  const rawTables = collectHtmlTables(html);
  const locator = new TextLocator(extractedText);
  const tables: CaptureTable[] = [];

  for (const raw of rawTables) {
    const rowTexts = raw.rows.map((row) => row.cells.map((cell) => cell.text));
    let headerRowIndex = -1;
    for (let rowIndex = 0; rowIndex < raw.rows.length; rowIndex++) {
      const row = raw.rows[rowIndex]!;
      if (row.cells.some((cell) => cell.tag === 'th')) {
        headerRowIndex = rowIndex;
        break;
      }
    }
    if (headerRowIndex === -1 && raw.rows.length > 0) {
      const firstRow = raw.rows[0]!;
      if (firstRow.section === 'thead' || isHeaderLikeHtmlRow(firstRow)) {
        headerRowIndex = 0;
      }
    }

    const mapped = mapHtmlRows(raw, locator);
    const headers = headerRowIndex >= 0 ? [...(rowTexts[headerRowIndex] ?? [])] : [];
    const dataRowIndexes: number[] = [];
    for (let rowIndex = 0; rowIndex < raw.rows.length; rowIndex++) {
      if (rowIndex !== headerRowIndex) dataRowIndexes.push(rowIndex);
    }

    const rows: CaptureTableRow[] = dataRowIndexes.map((rawRowIndex, rowIndex) => {
      const span = mapped.get(rawRowIndex) ?? {
        startByte: locator.current().startByte,
        endByte: locator.current().endByte,
        lineRange: [locator.current().startLine, locator.current().endLine] as [number, number]
      };
      return {
        rowIndex,
        cells: [...(rowTexts[rawRowIndex] ?? [])],
        startByte: span.startByte,
        endByte: span.endByte,
        lineRange: span.lineRange
      };
    });

    let expectedRowCount = options.expectedRowCount;
    if (expectedRowCount === undefined) {
      expectedRowCount = parseDataRowCountAttribute(raw);
    }
    if (expectedRowCount === undefined) {
      expectedRowCount = parseRowCountAnnotation(raw.caption);
    }
    if (expectedRowCount === undefined) {
      expectedRowCount = parseAdjacentRowCountMarker(raw, html);
    }

    let page: number | null = null;
    const firstMapped = mapped.get(0) ?? mapped.get(dataRowIndexes[0] ?? -1);
    if (firstMapped !== undefined) {
      page = pageForByte(options.pages, firstMapped.startByte);
    }

    const table: CaptureTable = {
      tableId: `table-${tables.length + 1}`,
      page,
      headers,
      rows
    };
    if (expectedRowCount !== undefined) {
      table.expectedRowCount = expectedRowCount;
      table.rowCountMatches = rows.length === expectedRowCount;
    }
    tables.push(table);
  }

  return tables;
}

// ---------------------------------------------------------------------------
// Tesseract TSV table extraction
// ---------------------------------------------------------------------------

interface TsvTableWord {
  text: string;
  left: number;
  top: number;
  width: number;
  height: number;
  wordNum: number;
  order: number;
}

function parseTsvTableWords(tsv: string): TsvTableWord[] {
  const source = tsv.charCodeAt(0) === 0xfeff ? tsv.slice(1) : tsv;
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  const words: TsvTableWord[] = [];
  let firstNonEmpty = true;

  for (const rawLine of lines) {
    if (rawLine.length === 0) continue;
    const columns = rawLine.split('\t');
    if (firstNonEmpty) {
      firstNonEmpty = false;
      if ((columns[0] ?? '').trim().toLowerCase() === 'level') continue;
    }
    if (columns.length < 12) continue;
    if ((columns[0] ?? '').trim() !== '5') continue;
    const confidence = Number.parseFloat((columns[10] ?? '').trim());
    if (!Number.isFinite(confidence) || confidence < 0) continue;
    const text = columns.slice(11).join('\t').trim();
    if (text.length === 0) continue;
    const left = Number.parseFloat((columns[6] ?? '').trim());
    const top = Number.parseFloat((columns[7] ?? '').trim());
    const width = Number.parseFloat((columns[8] ?? '').trim());
    const height = Number.parseFloat((columns[9] ?? '').trim());
    const wordNumRaw = Number.parseInt((columns[5] ?? '').trim(), 10);
    const order = words.length;
    words.push({
      text,
      left: Number.isFinite(left) ? left : 0,
      top: Number.isFinite(top) ? top : 0,
      width: Number.isFinite(width) && width > 0 ? width : 0,
      height: Number.isFinite(height) && height > 0 ? height : 0,
      wordNum: Number.isFinite(wordNumRaw) ? wordNumRaw : order,
      order
    });
  }
  return words;
}

interface TsvYRow {
  words: TsvTableWord[];
  top: number;
  bottom: number;
  center: number;
  centerSum: number;
}

function wordHeightForCluster(word: TsvTableWord): number {
  return word.height > 0 ? word.height : 1;
}

function wordCenterY(word: TsvTableWord): number {
  return word.top + wordHeightForCluster(word) / 2;
}

function clusterTsvRows(words: readonly TsvTableWord[]): TsvYRow[] {
  const sorted = [...words].sort((a, b) => {
    const centerDiff = wordCenterY(a) - wordCenterY(b);
    if (centerDiff !== 0) return centerDiff;
    if (a.left !== b.left) return a.left - b.left;
    return a.order - b.order;
  });
  const rows: TsvYRow[] = [];
  for (const word of sorted) {
    const center = wordCenterY(word);
    const height = wordHeightForCluster(word);
    let bestRow: TsvYRow | null = null;
    let bestDiff = Infinity;
    for (const row of rows) {
      const rowHeight = Math.max(1, row.bottom - row.top);
      const diff = Math.abs(center - row.center);
      if (diff <= 0.5 * Math.max(height, rowHeight) && diff < bestDiff) {
        bestRow = row;
        bestDiff = diff;
      }
    }
    if (bestRow !== null) {
      bestRow.words.push(word);
      bestRow.top = Math.min(bestRow.top, word.top);
      bestRow.bottom = Math.max(bestRow.bottom, word.top + height);
      bestRow.centerSum += center;
      bestRow.center = bestRow.centerSum / bestRow.words.length;
    } else {
      rows.push({
        words: [word],
        top: word.top,
        bottom: word.top + height,
        center,
        centerSum: center
      });
    }
  }
  rows.sort((a, b) => {
    if (a.top !== b.top) return a.top - b.top;
    const leftA = Math.min(...a.words.map((word) => word.left));
    const leftB = Math.min(...b.words.map((word) => word.left));
    return leftA - leftB;
  });
  return rows;
}

function medianWordHeight(words: readonly TsvTableWord[]): number {
  if (words.length === 0) return 1;
  const heights = words.map((word) => wordHeightForCluster(word)).sort((a, b) => a - b);
  const middle = Math.floor(heights.length / 2);
  return heights[middle] ?? 1;
}

interface XColumnCluster {
  start: number;
  end: number;
}

function detectXColumnClusters(words: readonly TsvTableWord[]): XColumnCluster[] {
  const intervals = words
    .map((word) => {
      const start = word.left;
      const end = word.left + (word.width > 0 ? word.width : 1);
      return { start: Math.min(start, end), end: Math.max(start, end) };
    })
    .sort((a, b) => {
      if (a.start !== b.start) return a.start - b.start;
      return a.end - b.end;
    });
  if (intervals.length === 0) return [];
  const minGap = Math.max(1, medianWordHeight(words) * 0.4);
  const clusters: XColumnCluster[] = [];
  for (const interval of intervals) {
    const current = clusters[clusters.length - 1];
    if (current !== undefined && interval.start - current.end < minGap) {
      current.end = Math.max(current.end, interval.end);
    } else {
      clusters.push({ start: interval.start, end: interval.end });
    }
  }
  return clusters;
}

function columnIndexForWord(
  word: TsvTableWord,
  clusters: readonly XColumnCluster[]
): number {
  const width = word.width > 0 ? word.width : 1;
  const center = word.left + width / 2;
  for (let index = 0; index < clusters.length; index++) {
    const cluster = clusters[index]!;
    if (center >= cluster.start && center <= cluster.end) return index;
  }
  let bestIndex = 0;
  let bestDistance = Infinity;
  for (let index = 0; index < clusters.length; index++) {
    const cluster = clusters[index]!;
    const distance = Math.min(Math.abs(center - cluster.start), Math.abs(center - cluster.end));
    if (distance < bestDistance) {
      bestDistance = distance;
      bestIndex = index;
    }
  }
  return bestIndex;
}

interface BuiltTsvRow {
  cells: string[];
  nonEmptyCells: string[];
  joinedText: string;
}

function buildTsvTableRow(
  row: TsvYRow,
  clusters: readonly XColumnCluster[],
  direction: TextDirection
): BuiltTsvRow {
  const columnCount = clusters.length;
  const physicalBuckets: TsvTableWord[][] = Array.from({ length: columnCount }, () => []);
  for (const word of row.words) {
    const columnIndex = columnIndexForWord(word, clusters);
    physicalBuckets[columnIndex]!.push(word);
  }
  const cells: string[] = [];
  for (let readingIndex = 0; readingIndex < columnCount; readingIndex++) {
    const physicalIndex = direction === 'rtl' ? columnCount - 1 - readingIndex : readingIndex;
    const bucket = physicalBuckets[physicalIndex] ?? [];
    const sorted = [...bucket].sort((a, b) => {
      if (direction === 'rtl') {
        if (a.left !== b.left) return b.left - a.left;
      } else if (a.left !== b.left) {
        return a.left - b.left;
      }
      return a.order - b.order;
    });
    cells.push(sorted.map((word) => word.text).join(' '));
  }
  const nonEmptyCells = cells.filter((cell) => cell.length > 0);
  return {
    cells,
    nonEmptyCells,
    joinedText: nonEmptyCells.join(' ')
  };
}

function mapTsvRowToText(locator: TextLocator, row: BuiltTsvRow): TextSpan {
  if (row.joinedText.length > 0) {
    const exact = locator.findExact(row.joinedText);
    if (exact) return exact;
    const normalized = locator.findNormalized(row.joinedText);
    if (normalized) return normalized;
  }
  let first: TextSpan | null = null;
  let last: TextSpan | null = null;
  for (const cell of row.nonEmptyCells) {
    const found = locator.findNormalized(cell);
    if (found) {
      if (first === null) first = found;
      last = found;
    }
  }
  if (first !== null && last !== null) {
    return {
      startIndex: first.startIndex,
      endIndex: last.endIndex,
      startByte: first.startByte,
      endByte: last.endByte,
      startLine: first.startLine,
      endLine: last.endLine
    };
  }
  return locator.current();
}

export function extractTablesFromTsv(
  tsvPages: ReadonlyArray<{ page: number; tsv: string }>,
  extractedText: string,
  options: ExtractTablesOptions = {}
): CaptureTable[] {
  const locator = new TextLocator(extractedText);
  const tables: CaptureTable[] = [];

  for (const pageEntry of tsvPages) {
    const words = parseTsvTableWords(pageEntry.tsv);
    if (words.length < 2) continue;
    const pageText = words
      .slice()
      .sort((a, b) => {
        if (a.top !== b.top) return a.top - b.top;
        if (a.left !== b.left) return a.left - b.left;
        return a.order - b.order;
      })
      .map((word) => word.text)
      .join(' ');
    const direction = detectTextDirection(pageText);
    const clusters = detectXColumnClusters(words);
    if (clusters.length < 2) continue;
    const yRows = clusterTsvRows(words);
    const builtRows = yRows.map((row) => buildTsvTableRow(row, clusters, direction));

    interface RowBlock {
      rows: BuiltTsvRow[];
    }
    const rowBlocks: RowBlock[] = [];
    let currentBlock: RowBlock | null = null;
    for (const built of builtRows) {
      if (built.nonEmptyCells.length >= 2) {
        if (currentBlock === null) {
          currentBlock = { rows: [] };
          rowBlocks.push(currentBlock);
        }
        currentBlock.rows.push(built);
      } else {
        currentBlock = null;
      }
    }

    for (const block of rowBlocks) {
      if (block.rows.length < 2) continue;
      const headerRow = block.rows[0]!;
      mapTsvRowToText(locator, headerRow);
      const dataRows = block.rows.slice(1);
      const rows: CaptureTableRow[] = dataRows.map((row, rowIndex) => {
        const span = mapTsvRowToText(locator, row);
        return {
          rowIndex,
          cells: [...row.cells],
          startByte: span.startByte,
          endByte: span.endByte,
          lineRange: [span.startLine, span.endLine]
        };
      });
      const table: CaptureTable = {
        tableId: `table-${tables.length + 1}`,
        page: pageEntry.page,
        headers: [...headerRow.cells],
        rows
      };
      if (options.expectedRowCount !== undefined) {
        table.expectedRowCount = options.expectedRowCount;
        table.rowCountMatches = rows.length === options.expectedRowCount;
      }
      tables.push(table);
    }
  }

  return tables;
}
