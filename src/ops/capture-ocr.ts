/**
 * ops/capture-ocr.ts: multilingual OCR helpers for the capture store.
 *
 * Validates language-pack allowlists, parses Tesseract TSV output into word
 * line boxes with confidence, detects Arabic versus Latin script direction,
 * sorts two-column pages into deterministic reading order, and defines the
 * optional vision fallback adapter contract.
 */

export const OCR_LANG_ALLOWLIST_REGEX = /^[a-z]{3}(\+[a-z]{3})*$/;

export type TextDirection = 'ltr' | 'rtl';

export interface CaptureBBox {
  page: number;
  line: number;
  x: number;
  y: number;
  width: number;
  height: number;
  confidence: number;
  direction?: TextDirection;
  column?: number;
}

export interface VisionFallbackBlock {
  text: string;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  confidence?: number;
  direction?: TextDirection;
  column?: number;
}

export interface VisionFallbackRequest {
  page: number;
  imageBytes: Uint8Array;
  mimeType: string;
  lang: string;
}

export interface VisionFallbackResponse {
  text: string;
  blocks?: VisionFallbackBlock[];
  modelId: string;
  promptHash?: string;
}

export interface VisionFallbackAdapter {
  extractPage(request: VisionFallbackRequest): Promise<VisionFallbackResponse>;
}

export interface VisionFallbackProvenance {
  used: boolean;
  modelId: string;
  promptHash?: string;
  pages: number[];
  originalOcrConfidence: number | null;
  pageOriginalOcrConfidence?: Record<string, number | null>;
}

export interface ParsedTesseractTsv {
  text: string;
  meanConfidence: number | null;
  wordCount: number;
  confidenceSum: number;
  bboxes: CaptureBBox[];
  direction: TextDirection;
  columnCount: 1 | 2;
  columnDetectionConfidence: number;
}

export interface OcrLineInput {
  text?: string;
  x: number;
  y: number;
  width: number;
  height?: number;
  confidence?: number;
  direction?: TextDirection;
  page?: number;
  line?: number;
}

export interface OrderedOcrLine extends OcrLineInput {
  column?: number;
}

function round2Local(value: number): number {
  return Math.round(value * 100) / 100;
}

export function validateOcrLang(lang: string): string {
  if (!OCR_LANG_ALLOWLIST_REGEX.test(lang)) {
    throw new Error(`invalid OCR lang: ${lang}`);
  }
  return lang;
}

export function parseOcrLangPacks(lang: string): string[] {
  validateOcrLang(lang);
  return lang.split('+');
}

function countArabicAndLatin(text: string): { arabic: number; latin: number } {
  let arabic = 0;
  let latin = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    if (cp === undefined) continue;
    if (
      (cp >= 0x0600 && cp <= 0x06ff) ||
      (cp >= 0x0750 && cp <= 0x077f) ||
      (cp >= 0x08a0 && cp <= 0x08ff) ||
      (cp >= 0xfb50 && cp <= 0xfdff) ||
      (cp >= 0xfe70 && cp <= 0xfeff)
    ) {
      arabic++;
    } else if (
      (cp >= 0x0041 && cp <= 0x005a) ||
      (cp >= 0x0061 && cp <= 0x007a) ||
      (cp >= 0x00c0 && cp <= 0x024f)
    ) {
      latin++;
    }
  }
  return { arabic, latin };
}

export function detectTextDirection(text: string, fallback?: TextDirection): TextDirection {
  const { arabic, latin } = countArabicAndLatin(text);
  if (arabic > latin) return 'rtl';
  if (latin > arabic) return 'ltr';
  return fallback ?? 'ltr';
}

function lineScriptDirection(text: string): TextDirection | null {
  const { arabic, latin } = countArabicAndLatin(text);
  if (arabic > latin) return 'rtl';
  if (latin > arabic) return 'ltr';
  return null;
}

function sortSingleColumnLines<T extends OcrLineInput>(
  lines: readonly T[],
  pageDirection: TextDirection
): T[] {
  return lines
    .map((line, index) => ({ line, index }))
    .sort((a, b) => {
      if (a.line.y !== b.line.y) return a.line.y - b.line.y;
      if (a.line.x !== b.line.x) {
        return pageDirection === 'rtl' ? b.line.x - a.line.x : a.line.x - b.line.x;
      }
      return a.index - b.index;
    })
    .map((entry) => entry.line);
}

function stripColumn(line: OcrLineInput): OrderedOcrLine {
  const copy: OrderedOcrLine = { ...line };
  delete copy.column;
  return copy;
}

function withColumn(line: OcrLineInput, column: number): OrderedOcrLine {
  return { ...stripColumn(line), column };
}

function lineHeightOf(line: OcrLineInput): number {
  return typeof line.height === 'number' && Number.isFinite(line.height) && line.height > 0
    ? line.height
    : 1;
}

interface ColumnSplitResult {
  x: number;
  gutter: number;
  crossingRatio: number;
  verticalOverlapRatio: number;
  confidence: number;
}

interface SplitCandidateContext {
  minX: number;
  pageSpan: number;
  lineCount: number;
}

function evaluateSplit(
  candidates: readonly OcrLineInput[],
  splitX: number,
  context: SplitCandidateContext
): { left: OcrLineInput[]; right: OcrLineInput[]; result: ColumnSplitResult } | null {
  const left: OcrLineInput[] = [];
  const right: OcrLineInput[] = [];
  let crossingCount = 0;

  for (const line of candidates) {
    const lineEnd = line.x + line.width;
    if (lineEnd <= splitX) {
      left.push(line);
    } else if (line.x >= splitX) {
      right.push(line);
    } else {
      crossingCount++;
    }
  }

  if (left.length < 2 || right.length < 2) return null;

  let maxLeftEnd = -Infinity;
  let leftTop = Infinity;
  let leftBottom = -Infinity;
  for (const line of left) {
    maxLeftEnd = Math.max(maxLeftEnd, line.x + line.width);
    leftTop = Math.min(leftTop, line.y);
    leftBottom = Math.max(leftBottom, line.y + lineHeightOf(line));
  }

  let minRightX = Infinity;
  let rightTop = Infinity;
  let rightBottom = -Infinity;
  for (const line of right) {
    minRightX = Math.min(minRightX, line.x);
    rightTop = Math.min(rightTop, line.y);
    rightBottom = Math.max(rightBottom, line.y + lineHeightOf(line));
  }

  const gutter = minRightX - maxLeftEnd;
  if (!(gutter >= 0.03 * context.pageSpan) || !(gutter > 0)) return null;

  const crossingRatio = crossingCount / context.lineCount;
  const leftSpan = leftBottom - leftTop;
  const rightSpan = rightBottom - rightTop;
  const overlap = Math.max(0, Math.min(leftBottom, rightBottom) - Math.max(leftTop, rightTop));
  const minSpan = Math.min(leftSpan, rightSpan);
  const verticalOverlapRatio = minSpan > 0 ? overlap / minSpan : 0;
  if (!(verticalOverlapRatio > 0.2)) return null;

  const rawConfidence = Math.min(
    1,
    0.6 * (1 - crossingRatio) +
      0.25 * Math.min(1, gutter / (0.08 * context.pageSpan)) +
      0.15 * verticalOverlapRatio
  );

  return {
    left,
    right,
    result: {
      x: splitX,
      gutter,
      crossingRatio,
      verticalOverlapRatio,
      confidence: round2Local(rawConfidence)
    }
  };
}

function candidateSplitPositions(
  candidates: readonly OcrLineInput[],
  minX: number,
  pageSpan: number
): number[] {
  const rangeStart = minX + 0.25 * pageSpan;
  const rangeEnd = minX + 0.75 * pageSpan;
  const edges = new Set<number>();
  for (const line of candidates) {
    edges.add(line.x);
    edges.add(line.x + line.width);
  }
  const sortedEdges = [...edges].sort((a, b) => a - b);
  const positions: number[] = [];
  if (sortedEdges.length === 0) {
    positions.push((rangeStart + rangeEnd) / 2);
    return positions;
  }
  for (let i = 0; i < sortedEdges.length - 1; i++) {
    const leftEdge = sortedEdges[i]!;
    const rightEdge = sortedEdges[i + 1]!;
    if (rightEdge <= leftEdge) continue;
    const lo = Math.max(leftEdge, rangeStart);
    const hi = Math.min(rightEdge, rangeEnd);
    if (hi >= lo) {
      positions.push((lo + hi) / 2);
    }
  }
  if (positions.length === 0) {
    positions.push((rangeStart + rangeEnd) / 2);
  }
  const edgeSet = new Set(positions);
  for (const edge of sortedEdges) {
    if (edge >= rangeStart && edge <= rangeEnd) edgeSet.add(edge);
  }
  return [...edgeSet].sort((a, b) => a - b);
}

function isBetterSplit(candidate: ColumnSplitResult, best: ColumnSplitResult | null): boolean {
  if (best === null) return true;
  if (candidate.confidence !== best.confidence) return candidate.confidence > best.confidence;
  if (candidate.gutter !== best.gutter) return candidate.gutter > best.gutter;
  if (candidate.crossingRatio !== best.crossingRatio) return candidate.crossingRatio < best.crossingRatio;
  return candidate.x < best.x;
}

function findBestTwoColumnSplit(
  candidates: readonly OcrLineInput[],
  minX: number,
  pageSpan: number
): { best: ColumnSplitResult | null; bestPartialConfidence: number | null } {
  if (candidates.length < 4) return { best: null, bestPartialConfidence: null };
  const context: SplitCandidateContext = {
    minX,
    pageSpan,
    lineCount: candidates.length
  };
  const positions = candidateSplitPositions(candidates, minX, pageSpan);
  let best: ColumnSplitResult | null = null;
  let bestPartialRaw: number | null = null;

  for (const position of positions) {
    const evaluated = evaluateSplit(candidates, position, context);
    if (!evaluated) continue;
    const result = evaluated.result;
    if (result.crossingRatio <= 0.15) {
      if (isBetterSplit(result, best)) best = result;
    } else {
      const raw = result.confidence;
      if (bestPartialRaw === null || raw > bestPartialRaw) bestPartialRaw = raw;
    }
  }
  return {
    best,
    bestPartialConfidence: bestPartialRaw === null ? null : round2Local(bestPartialRaw)
  };
}

function sideOfLine(line: OcrLineInput, splitX: number): 'left' | 'right' {
  if (line.x + line.width <= splitX) return 'left';
  if (line.x >= splitX) return 'right';
  const center = line.x + line.width / 2;
  return center < splitX ? 'left' : 'right';
}

export function orderOcrLines(
  lines: ReadonlyArray<OcrLineInput>,
  pageDirection: TextDirection
): { ordered: OrderedOcrLine[]; columnCount: 1 | 2; columnDetectionConfidence: number } {
  if (lines.length === 0) {
    return { ordered: [], columnCount: 1, columnDetectionConfidence: 0 };
  }

  let minX = Infinity;
  let maxRight = -Infinity;
  for (const line of lines) {
    minX = Math.min(minX, line.x);
    maxRight = Math.max(maxRight, line.x + line.width);
  }
  const pageSpan = maxRight - minX;

  if (lines.length < 4 || pageSpan <= 0) {
    return {
      ordered: sortSingleColumnLines(lines, pageDirection).map(stripColumn),
      columnCount: 1,
      columnDetectionConfidence: 0
    };
  }

  const spanning: OrderedOcrLine[] = [];
  const candidates: OcrLineInput[] = [];
  for (const line of lines) {
    if (line.width >= 0.6 * pageSpan) {
      spanning.push(stripColumn(line));
    } else {
      candidates.push(line);
    }
  }

  const splitResult = findBestTwoColumnSplit(candidates, minX, pageSpan);
  const best = splitResult.best;
  if (best === null) {
    const confidence =
      splitResult.bestPartialConfidence !== null
        ? splitResult.bestPartialConfidence
        : 1;
    return {
      ordered: sortSingleColumnLines(lines, pageDirection).map(stripColumn),
      columnCount: 1,
      columnDetectionConfidence: confidence
    };
  }

  const sortedSpanning = sortSingleColumnLines(spanning, pageDirection).map(stripColumn);
  const bands: OcrLineInput[][] = Array.from({ length: sortedSpanning.length + 1 }, () => []);
  for (const line of candidates) {
    let bandIndex = 0;
    for (const spanLine of sortedSpanning) {
      if (spanLine.y <= line.y) bandIndex++;
    }
    bands[bandIndex]!.push(line);
  }

  const ordered: OrderedOcrLine[] = [];
  for (let bandIndex = 0; bandIndex <= sortedSpanning.length; bandIndex++) {
    const bandLines = bands[bandIndex] ?? [];
    if (bandLines.length > 0) {
      const leftLines: OcrLineInput[] = [];
      const rightLines: OcrLineInput[] = [];
      for (const line of bandLines) {
        if (sideOfLine(line, best.x) === 'left') leftLines.push(line);
        else rightLines.push(line);
      }
      if (pageDirection === 'ltr') {
        for (const line of sortSingleColumnLines(leftLines, pageDirection)) {
          ordered.push(withColumn(line, 1));
        }
        for (const line of sortSingleColumnLines(rightLines, pageDirection)) {
          ordered.push(withColumn(line, 2));
        }
      } else {
        for (const line of sortSingleColumnLines(rightLines, pageDirection)) {
          ordered.push(withColumn(line, 1));
        }
        for (const line of sortSingleColumnLines(leftLines, pageDirection)) {
          ordered.push(withColumn(line, 2));
        }
      }
    }
    if (bandIndex < sortedSpanning.length) {
      ordered.push(sortedSpanning[bandIndex]!);
    }
  }

  return {
    ordered,
    columnCount: 2,
    columnDetectionConfidence: best.confidence
  };
}

interface ParsedWord {
  page: number;
  pageKey: string;
  wordNum: number;
  order: number;
  left: number;
  top: number;
  width: number;
  height: number;
  confidence: number;
  text: string;
}

interface ParsedLineGroup {
  page: number;
  pageKey: string;
  order: number;
  words: ParsedWord[];
}

function parseFiniteNumber(value: string | undefined): number {
  const parsed = Number.parseFloat((value ?? '').trim());
  return Number.isFinite(parsed) ? parsed : 0;
}

export function parseTesseractTsvDetailed(tsv: string, page?: number): ParsedTesseractTsv {
  const source = tsv.charCodeAt(0) === 0xfeff ? tsv.slice(1) : tsv;
  const rows = source.replace(/\r\n?/g, '\n').split('\n');
  const lineGroups = new Map<string, ParsedLineGroup>();
  let wordCount = 0;
  let confidenceSum = 0;
  let firstNonEmpty = true;

  for (const rawLine of rows) {
    if (rawLine.length === 0) continue;
    const columns = rawLine.split('\t');
    if (firstNonEmpty) {
      firstNonEmpty = false;
      if ((columns[0] ?? '').trim().toLowerCase() === 'level') continue;
    }
    if (columns.length < 12) continue;
    if ((columns[0] ?? '').trim() !== '5') continue;

    const pageRaw = (columns[1] ?? '').trim();
    const parsedPage = Number.parseInt(pageRaw, 10);
    if (page !== undefined && Number.isFinite(parsedPage) && parsedPage !== page) continue;

    const confidence = Number.parseFloat((columns[10] ?? '').trim());
    if (!Number.isFinite(confidence) || confidence < 0) continue;

    const word = columns.slice(11).join('\t').trim();
    if (word.length === 0) continue;

    const block = (columns[2] ?? '').trim();
    const paragraph = (columns[3] ?? '').trim();
    const line = (columns[4] ?? '').trim();
    const wordNumRaw = Number.parseInt((columns[5] ?? '').trim(), 10);
    const pageNumber = Number.isFinite(parsedPage) ? parsedPage : 1;
    const key = `${pageRaw}|${block}|${paragraph}|${line}`;

    let group = lineGroups.get(key);
    if (!group) {
      group = {
        page: pageNumber,
        pageKey: pageRaw,
        order: lineGroups.size,
        words: []
      };
      lineGroups.set(key, group);
    }

    const order = wordCount;
    const wordNum = Number.isFinite(wordNumRaw) ? wordNumRaw : order;
    const parsedWord: ParsedWord = {
      page: pageNumber,
      pageKey: pageRaw,
      wordNum,
      order,
      left: parseFiniteNumber(columns[6]),
      top: parseFiniteNumber(columns[7]),
      width: parseFiniteNumber(columns[8]),
      height: parseFiniteNumber(columns[9]),
      confidence,
      text: word
    };
    group.words.push(parsedWord);
    wordCount += 1;
    confidenceSum += confidence;
  }

  const pagesMap = new Map<
    number,
    { page: number; order: number; lines: ParsedLineGroup[] }
  >();
  for (const group of lineGroups.values()) {
    let pageEntry = pagesMap.get(group.page);
    if (!pageEntry) {
      pageEntry = { page: group.page, order: group.order, lines: [] };
      pagesMap.set(group.page, pageEntry);
    }
    pageEntry.lines.push(group);
  }
  const pageEntries = [...pagesMap.values()].sort((a, b) => {
    if (a.page !== b.page) return a.page - b.page;
    return a.order - b.order;
  });

  const textLines: string[] = [];
  const bboxes: CaptureBBox[] = [];
  const pageSummaries: Array<{
    direction: TextDirection;
    columnCount: 1 | 2;
    columnDetectionConfidence: number;
  }> = [];

  for (const pageEntry of pageEntries) {
    const parsedLines = pageEntry.lines.map((group) => {
      const sortedWords = group.words
        .map((word, index) => ({ word, index }))
        .sort((a, b) => {
          if (a.word.wordNum !== b.word.wordNum) return a.word.wordNum - b.word.wordNum;
          return a.index - b.index;
        })
        .map((entry) => entry.word);
      const text = sortedWords.map((word) => word.text).join(' ');
      let minLeft = Infinity;
      let minTop = Infinity;
      let maxRight = -Infinity;
      let maxBottom = -Infinity;
      let confSum = 0;
      for (const word of sortedWords) {
        minLeft = Math.min(minLeft, word.left);
        minTop = Math.min(minTop, word.top);
        maxRight = Math.max(maxRight, word.left + word.width);
        maxBottom = Math.max(maxBottom, word.top + word.height);
        confSum += word.confidence;
      }
      const lineConfidence =
        sortedWords.length > 0 ? round2Local(confSum / sortedWords.length) : 0;
      return {
        text,
        x: minLeft,
        y: minTop,
        width: maxRight - minLeft,
        height: maxBottom - minTop,
        confidence: lineConfidence
      };
    });

    if (parsedLines.length === 0) continue;
    const pageText = parsedLines.map((line) => line.text).join('\n');
    const pageDirection = detectTextDirection(pageText);
    const orderedInputs: OcrLineInput[] = parsedLines.map((line) => ({
      text: line.text,
      x: Number.isFinite(line.x) ? line.x : 0,
      y: Number.isFinite(line.y) ? line.y : 0,
      width: Number.isFinite(line.width) && line.width > 0 ? line.width : 0,
      height: Number.isFinite(line.height) && line.height > 0 ? line.height : 0,
      confidence: line.confidence,
      direction: lineScriptDirection(line.text) ?? pageDirection,
      page: pageEntry.page
    }));
    const ordering = orderOcrLines(orderedInputs, pageDirection);
    if (ordering.ordered.length === 0) continue;
    const degenerateSingleWordGeometry =
      ordering.columnCount === 1 &&
      pageEntry.lines.every((group) => group.words.length === 1) &&
      parsedLines.every((line) => line.x === 0 && line.width > 0 && line.width <= 10);
    if (degenerateSingleWordGeometry) {
      ordering.columnDetectionConfidence = 0;
    }

    if (textLines.length > 0) textLines.push('');
    for (const line of ordering.ordered) {
      textLines.push(line.text ?? '');
      const globalLine = textLines.length;
      const bbox: CaptureBBox = {
        page: pageEntry.page,
        line: globalLine,
        x: line.x,
        y: line.y,
        width: line.width,
        height: line.height ?? 0,
        confidence: line.confidence ?? 0
      };
      if (line.direction !== undefined) bbox.direction = line.direction;
      if (line.column !== undefined) bbox.column = line.column;
      bboxes.push(bbox);
    }
    pageSummaries.push({
      direction: pageDirection,
      columnCount: ordering.columnCount,
      columnDetectionConfidence: ordering.columnDetectionConfidence
    });
  }

  const text = textLines.join('\n');
  const meanConfidence = wordCount === 0 ? null : round2Local(confidenceSum / wordCount);
  const firstDirection = pageSummaries[0]?.direction;
  const direction: TextDirection =
    pageSummaries.length === 0
      ? 'ltr'
      : pageSummaries.length === 1
        ? (firstDirection ?? 'ltr')
        : detectTextDirection(text, firstDirection);
  const columnCount: 1 | 2 = pageSummaries.some((entry) => entry.columnCount === 2) ? 2 : 1;
  let columnDetectionConfidence = 0;
  for (const entry of pageSummaries) {
    if (entry.columnDetectionConfidence > columnDetectionConfidence) {
      columnDetectionConfidence = entry.columnDetectionConfidence;
    }
  }

  return {
    text,
    meanConfidence,
    wordCount,
    confidenceSum,
    bboxes,
    direction,
    columnCount,
    columnDetectionConfidence
  };
}

export function classifyExecError(error: unknown): {
  flag: 'ocr-unavailable' | 'extractor-error';
  version: string;
  error: string;
} {
  const message = error instanceof Error ? error.message : String(error);
  const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
  const stderrValue =
    typeof error === 'object' && error !== null && 'stderr' in error
      ? (error as { stderr?: unknown }).stderr
      : undefined;
  const stderr = typeof stderrValue === 'string' ? stderrValue : '';
  const combined = `${message}\n${stderr}`;
  if (
    code === 'ENOENT' ||
    /error opening data file|failed loading language|traineddata/i.test(combined)
  ) {
    return { flag: 'ocr-unavailable', version: 'unavailable', error: message };
  }
  return { flag: 'extractor-error', version: 'error', error: message };
}

export function mimeTypeForImageExtension(ext: string): string {
  const normalized = ext.toLowerCase().replace(/^\./, '');
  switch (normalized) {
    case 'png':
      return 'image/png';
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg';
    case 'tiff':
    case 'tif':
      return 'image/tiff';
    case 'webp':
      return 'image/webp';
    case 'gif':
      return 'image/gif';
    case 'bmp':
      return 'image/bmp';
    default:
      return 'application/octet-stream';
  }
}
