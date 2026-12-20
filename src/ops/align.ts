/**
 * ops/align.ts: opt-in two-stage claim-source alignment runner.
 *
 * Stage 1 decomposes each claim-bearing record into atomic slots, locates a
 * candidate passage from the content-addressed Capture Store, and verifies
 * the passage byte-for-byte in code. Stage 2 sends only blind slot sentences
 * and verified passages to configured DecisionAdapter instances, aggregates
 * slot verdicts, detects cross-family disagreement, and appends append-only
 * JSONL records outside data/.
 */

import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { normalise } from '../atlas/match.ts';
import {
  sha256Hex,
  verifySpanInCapture,
  type CaptureOffsets,
  type CaptureSpanLocator
} from './capture.ts';
import { normalizeUrlForCompare } from './precheck.ts';
import {
  DecisionAdapterError,
  parseAndValidateOutcomes,
  type DecisionAdapter,
  type DecisionEvaluateInput,
  type DecisionMediaInput,
  type DecisionOutcome,
  type DecisionQuestion
} from './decision.ts';

// ---------------------------------------------------------------------------
// Types and constants
// ---------------------------------------------------------------------------

export type AlignmentVerdict = 'supported' | 'partly' | 'contradicted' | 'not-stated' | 'unreadable';

export interface AlignmentSlot {
  slot: string;
  sentence: string;
  value: string;
}

export interface AlignmentSpan {
  quote: string;
  startByte: number;
  endByte: number;
  page?: number;
  pageEnd?: number;
  startLine?: number;
  endLine?: number;
}

export interface SlotAlignmentResult {
  slot: string;
  verdict: AlignmentVerdict;
  span?: AlignmentSpan;
  probability?: number;
  confidence?: number;
  flag?: string;
}

export interface AlignmentRecord {
  id: string;
  record: { kind: string; id: string };
  sourceId: string;
  captureHash: string;
  datasetHash: string;
  modelId: string;
  modelFamily?: string;
  rubricHash: string;
  evaluatedAt: string;
  verdict: AlignmentVerdict;
  slots: SlotAlignmentResult[];
  disagreement?: boolean;
  policyRoute?: 'auto-accept' | 'desk' | 'reject';
}

export interface AlignmentPolicy {
  autoAccept: number;
  autoReject: number;
  routeDisagreementsToDesk: boolean;
  preset?: string;
  goldenHash?: string;
  modelIds?: readonly string[];
  metrics?: Readonly<Record<string, unknown>>;
}

export const MISSING_CAPTURE_HASH = '0'.repeat(64);
export const DEFAULT_ALIGNMENT_RUBRIC_VERSION = '1';
export const ALIGNMENT_VERDICT_CHOICES = [
  'supported',
  'partly',
  'contradicted',
  'not-stated'
] as const;

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonBlankString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isAlignmentVerdict(value: string): value is (typeof ALIGNMENT_VERDICT_CHOICES)[number] {
  return (ALIGNMENT_VERDICT_CHOICES as readonly string[]).includes(value);
}

function isValidThreshold(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
}

function assertValidPolicy(policy: AlignmentPolicy): void {
  if (!isValidThreshold(policy.autoAccept) || !isValidThreshold(policy.autoReject)) {
    throw new Error('alignment policy autoAccept and autoReject must be finite numbers in [0, 1]');
  }
}

export function aggregateAlignmentVerdict(
  slots: readonly Pick<SlotAlignmentResult, 'verdict'>[]
): AlignmentVerdict {
  if (slots.some((slot) => slot.verdict === 'contradicted')) return 'contradicted';
  if (slots.length === 0 || slots.every((slot) => slot.verdict === 'unreadable')) return 'unreadable';
  if (slots.every((slot) => slot.verdict === 'supported')) return 'supported';
  if (slots.some((slot) => slot.verdict === 'supported' || slot.verdict === 'partly')) return 'partly';
  return 'not-stated';
}

export function alignmentRubricHash(opts?: {
  version?: string;
  includeNoulChecks?: boolean;
}): string {
  const rubric = {
    schemaVersion: 1,
    version: opts?.version ?? DEFAULT_ALIGNMENT_RUBRIC_VERSION,
    verdictChoices: [...ALIGNMENT_VERDICT_CHOICES],
    includeNoulChecks: opts?.includeNoulChecks === true,
    instructions: [
      'Judge whether the verified source passage states the atomic slot sentence.',
      'supported: the passage states the slot explicitly.',
      'partly: the passage states only part of the slot or with material qualification.',
      'contradicted: the passage states the opposite of the slot.',
      'not-stated: the passage does not state the slot.'
    ]
  };
  return createHash('sha256').update(JSON.stringify(rubric), 'utf8').digest('hex');
}

export function alignmentResumeKey(key: {
  recordKind: string;
  recordId: string;
  sourceId: string;
  captureHash: string;
  modelId: string;
  rubricHash: string;
}): string {
  return JSON.stringify([
    key.recordKind,
    key.recordId,
    key.sourceId,
    key.captureHash,
    key.modelId,
    key.rubricHash
  ]);
}

export function assertOutsideDataDir(deploymentDir: string, outPath: string): void {
  const dataDir = resolve(deploymentDir, 'data');
  const target = resolve(outPath);
  const rel = relative(dataDir, target);
  const inside = rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
  if (inside) {
    throw new Error(`alignment output path must stay outside ${dataDir}: ${target}`);
  }
}

export function validateRunName(run: string): string {
  if (typeof run !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(run)) {
    throw new Error(`invalid alignment run name: ${String(run)}`);
  }
  return run;
}

// ---------------------------------------------------------------------------
// Slot decomposition
// ---------------------------------------------------------------------------

export type SlotDecomposer = (
  kind: string,
  record: Readonly<Record<string, unknown>>
) => readonly AlignmentSlot[];

const META_FIELDS: ReadonlySet<string> = new Set([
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
  'tier_note',
  'archive_url',
  'interval'
]);

const KNOWN_SLOT_GROUPS: readonly { slot: string; fields: readonly string[] }[] = [
  { slot: 'holder', fields: ['holder', 'person'] },
  { slot: 'role', fields: ['role'] },
  { slot: 'institution', fields: ['institution'] },
  { slot: 'start', fields: ['start'] },
  { slot: 'end', fields: ['end'] },
  { slot: 'date', fields: ['date'] },
  { slot: 'parties', fields: ['parties'] },
  { slot: 'value', fields: ['value', 'amount', 'capital'] },
  { slot: 'currency', fields: ['currency'] },
  { slot: 'predicate', fields: ['predicate', 'type', 'relation'] },
  {
    slot: 'claim',
    fields: [
      'claim',
      'statement',
      'summary',
      'title',
      'label',
      'legal_name_en',
      'name_en',
      'name',
      'title_en',
      'label_en',
      'degree_en'
    ]
  },
  { slot: 'attribution', fields: ['attributed_to'] }
];

function isMetaField(key: string): boolean {
  return META_FIELDS.has(key) || key.endsWith('_by');
}

function formatScalar(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? String(value) : null;
  }
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'bigint') return value.toString();
  return null;
}

function formatSlotValue(value: unknown): string | null {
  if (Array.isArray(value)) {
    if (value.length === 0) return null;
    const parts: string[] = [];
    for (const item of value) {
      if (isPlainRecord(item) || Array.isArray(item)) return null;
      const formatted = formatScalar(item);
      if (formatted !== null) parts.push(formatted);
    }
    return parts.length > 0 ? parts.join(', ') : null;
  }
  if (isPlainRecord(value)) return null;
  return formatScalar(value);
}

function makeSlot(slot: string, value: string): AlignmentSlot {
  let sentence: string;
  if (slot === 'claim') {
    sentence = /[.!?]$/.test(value) ? value : `${value}.`;
  } else {
    const label = slot.replace(/_/g, ' ');
    const suffix = /[.!?]$/.test(value) ? '' : '.';
    sentence = `The ${label} is ${value}${suffix}`;
  }
  return { slot, sentence, value };
}

function cleanSlotName(key: string): string {
  return key
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

export function defaultSlotDecomposer(
  kind: string,
  record: Readonly<Record<string, unknown>>
): AlignmentSlot[] {
  void kind;
  const slots: AlignmentSlot[] = [];
  const usedFields = new Set<string>();
  const usedNames = new Set<string>();

  for (const group of KNOWN_SLOT_GROUPS) {
    let found = false;
    let value: string | null = null;
    for (const field of group.fields) {
      if (!Object.prototype.hasOwnProperty.call(record, field)) continue;
      found = true;
      if (value !== null) continue;
      const formatted = formatSlotValue(record[field]);
      if (formatted !== null) value = formatted;
    }
    if (!found) continue;
    for (const field of group.fields) usedFields.add(field);
    if (value !== null) {
      usedNames.add(group.slot);
      slots.push(makeSlot(group.slot, value));
    }
  }

  for (const [key, rawValue] of Object.entries(record)) {
    if (usedFields.has(key) || isMetaField(key)) continue;
    const formatted = formatSlotValue(rawValue);
    if (formatted === null) continue;
    const cleaned = cleanSlotName(key);
    if (cleaned.length === 0) continue;
    let name = cleaned;
    let suffix = 2;
    while (usedNames.has(name)) {
      name = `${cleaned}_${suffix}`;
      suffix += 1;
    }
    usedNames.add(name);
    slots.push(makeSlot(name, formatted));
  }
  return slots;
}

// ---------------------------------------------------------------------------
// Candidate windows
// ---------------------------------------------------------------------------

export interface CandidateWindow {
  quote: string;
  contextText: string;
  locator?: CaptureSpanLocator;
}

export type PassageLocator = (input: {
  recordKind: string;
  record: Readonly<Record<string, unknown>>;
  sourceId: string;
  source: Readonly<Record<string, unknown>> | undefined;
  slot: AlignmentSlot;
  captureDir: string;
  captureHash: string;
  captureText: string;
  offsets: CaptureOffsets;
}) => CandidateWindow | null;

function meaningfulTokens(normalised: string): Set<string> {
  const tokens = new Set<string>();
  for (const token of normalised.split(' ')) {
    if (token.length === 0) continue;
    if (token.length >= 2 || /^[0-9]+$/.test(token)) tokens.add(token);
  }
  return tokens;
}

function tokenSetOf(text: string): Set<string> {
  return meaningfulTokens(normalise(text));
}

function countIntersection(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  let count = 0;
  for (const token of a) {
    if (b.has(token)) count += 1;
  }
  return count;
}

interface RawLineChunk {
  text: string;
  start: number;
  end: number;
}

function splitCaptureLines(text: string): RawLineChunk[] {
  const chunks: RawLineChunk[] = [];
  let lineStart = 0;
  for (let index = 0; index <= text.length; index++) {
    if (index !== text.length && text.charCodeAt(index) !== 10) continue;
    let start = lineStart;
    let end = index;
    if (end > start && text.charCodeAt(end - 1) === 13) end -= 1;
    while (start < end && /\s/.test(text.charAt(start))) start += 1;
    while (end > start && /\s/.test(text.charAt(end - 1))) end -= 1;
    if (end > start) chunks.push({ text: text.slice(start, end), start, end });
    lineStart = index + 1;
  }
  return chunks;
}

function contextAroundQuote(captureText: string, quote: string): string {
  const at = captureText.indexOf(quote);
  if (at === -1) return quote;
  const quoteEnd = at + quote.length;
  let start = captureText.lastIndexOf('\n', Math.max(0, at - 1)) + 1;
  if (start > 0) {
    const previousNewline = start - 1;
    start = captureText.lastIndexOf('\n', Math.max(0, previousNewline - 1)) + 1;
  }
  let end = captureText.indexOf('\n', quoteEnd);
  if (end === -1) {
    end = captureText.length;
  } else {
    const nextEnd = captureText.indexOf('\n', end + 1);
    end = nextEnd === -1 ? captureText.length : nextEnd;
  }
  return captureText.slice(start, end);
}

export function locateCandidateWindow(input: Parameters<PassageLocator>[0]): CandidateWindow | null {
  const { record, source, slot, captureText } = input;
  const valueTokens = tokenSetOf(slot.value);

  const evidence = record['evidence'];
  if (Array.isArray(evidence)) {
    let bestItem: Record<string, unknown> | null = null;
    let bestPassage = '';
    let bestScore = -1;
    for (const item of evidence) {
      if (!isPlainRecord(item)) continue;
      const passage = item['passage'];
      if (!isNonBlankString(passage)) continue;
      const score = countIntersection(valueTokens, tokenSetOf(passage));
      if (score > bestScore) {
        bestItem = item;
        bestPassage = passage;
        bestScore = score;
      }
    }
    if (bestItem !== null) {
      let page: number | undefined;
      const rawLocator = bestItem['locator'];
      if (typeof rawLocator === 'string') {
        const match = /\b(?:p\.?|page)\s*(\d+)\b/i.exec(rawLocator);
        if (match) {
          const parsedPage = Number.parseInt(match[1]!, 10);
          if (Number.isFinite(parsedPage) && parsedPage > 0) page = parsedPage;
        }
      }
      const locator: CaptureSpanLocator =
        page !== undefined
          ? { page, normalizeWhitespace: true }
          : { normalizeWhitespace: true };
      return {
        quote: bestPassage,
        contextText: contextAroundQuote(captureText, bestPassage),
        locator
      };
    }
  }

  if (source !== undefined) {
    const excerpt = source['excerpt'];
    if (isNonBlankString(excerpt)) {
      return {
        quote: excerpt,
        contextText: excerpt,
        locator: { normalizeWhitespace: true }
      };
    }
  }

  const chunks = splitCaptureLines(captureText);
  if (chunks.length === 0 || valueTokens.size === 0) return null;
  const sentenceTokens = tokenSetOf(slot.sentence);
  let bestIndex = -1;
  let bestPrimary = 0;
  let bestSecondary = 0;
  for (let index = 0; index < chunks.length; index++) {
    const chunk = chunks[index]!;
    const chunkTokens = tokenSetOf(chunk.text);
    const primary = countIntersection(valueTokens, chunkTokens);
    if (primary < 1) continue;
    const secondary = countIntersection(sentenceTokens, chunkTokens);
    if (
      bestIndex === -1 ||
      primary > bestPrimary ||
      (primary === bestPrimary && secondary > bestSecondary)
    ) {
      bestIndex = index;
      bestPrimary = primary;
      bestSecondary = secondary;
    }
  }
  if (bestIndex === -1) return null;
  const bestChunk = chunks[bestIndex]!;
  const previous = chunks[bestIndex - 1];
  const next = chunks[bestIndex + 1];
  const contextStart = previous !== undefined ? previous.start : bestChunk.start;
  const contextEnd = next !== undefined ? next.end : bestChunk.end;
  return {
    quote: bestChunk.text,
    contextText: captureText.slice(contextStart, contextEnd)
  };
}

// ---------------------------------------------------------------------------
// Questions and routing
// ---------------------------------------------------------------------------

export function buildAlignmentQuestions(
  slots: readonly AlignmentSlot[],
  opts?: { includeNoulChecks?: boolean }
): DecisionQuestion[] {
  const questions: DecisionQuestion[] = [];
  const includeNoulChecks = opts?.includeNoulChecks === true;
  for (const slot of slots) {
    questions.push({
      id: `slot:${slot.slot}`,
      kind: 'choice',
      prompt: slot.sentence,
      choices: ALIGNMENT_VERDICT_CHOICES
    });
    if (includeNoulChecks) {
      questions.push({
        id: `noul:${slot.slot}`,
        kind: 'noul',
        prompt: slot.sentence
      });
    }
  }
  return questions;
}

export function routeAlignmentRecord(input: {
  verdict: AlignmentVerdict;
  slots: readonly SlotAlignmentResult[];
  disagreement: boolean;
  policy?: AlignmentPolicy;
}): 'auto-accept' | 'desk' | 'reject' {
  if (input.disagreement) return 'desk';
  const policy = input.policy;
  if (!policy) return 'desk';
  assertValidPolicy(policy);
  if (
    input.verdict === 'unreadable' ||
    input.verdict === 'partly' ||
    input.verdict === 'not-stated'
  ) {
    return 'desk';
  }
  let minProbability = Number.POSITIVE_INFINITY;
  let found = false;
  for (const slot of input.slots) {
    if (slot.verdict === 'unreadable' || slot.flag === 'span-not-found') continue;
    if (typeof slot.probability === 'number' && Number.isFinite(slot.probability)) {
      found = true;
      if (slot.probability < minProbability) minProbability = slot.probability;
    }
  }
  if (!found) return 'desk';
  if (input.verdict === 'supported' && minProbability >= policy.autoAccept) return 'auto-accept';
  if (input.verdict === 'contradicted' && minProbability >= policy.autoReject) return 'reject';
  return 'desk';
}

// ---------------------------------------------------------------------------
// Capture index
// ---------------------------------------------------------------------------

export function loadCaptureIndex(
  capturesDir: string,
  explicitMap?: Readonly<Record<string, string>>
): { bySourceId: Map<string, string>; byUrl: Map<string, string> } {
  const bySourceId = new Map<string, string>();
  const byUrl = new Map<string, string>();
  const capturedAtByUrl = new Map<string, number>();

  for (const fileName of ['manifest.jsonl', 'captures.jsonl']) {
    const filePath = join(capturesDir, fileName);
    if (!existsSync(filePath)) continue;
    let text = '';
    try {
      text = readFileSync(filePath, 'utf8');
    } catch {
      continue;
    }
    for (const rawLine of text.split('\n')) {
      const line = rawLine.trim();
      if (line.length === 0) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line) as unknown;
      } catch {
        continue;
      }
      if (!isPlainRecord(parsed)) continue;
      const id = parsed['id'];
      const sha256 = parsed['sha256'];
      if (isNonBlankString(id) && isNonBlankString(sha256)) {
        bySourceId.set(id, sha256);
      }
    }
  }

  if (explicitMap !== undefined) {
    for (const [id, sha256] of Object.entries(explicitMap)) {
      if (isNonBlankString(sha256)) bySourceId.set(id, sha256);
    }
  }

  let hashes: string[] = [];
  try {
    hashes = readdirSync(capturesDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && /^[0-9a-f]{64}$/.test(entry.name))
      .map((entry) => entry.name)
      .sort();
  } catch {
    hashes = [];
  }

  for (const hash of hashes) {
    const metaPath = join(capturesDir, hash, 'meta.json');
    if (!existsSync(metaPath)) continue;
    let meta: unknown;
    try {
      meta = JSON.parse(readFileSync(metaPath, 'utf8')) as unknown;
    } catch {
      continue;
    }
    if (!isPlainRecord(meta)) continue;
    const fetchedAtRaw = meta['fetchedAt'];
    const parsedTime = typeof fetchedAtRaw === 'string' ? Date.parse(fetchedAtRaw) : Number.NaN;
    const timestamp = Number.isFinite(parsedTime) ? parsedTime : 0;
    const indexUrl = (rawUrl: unknown): void => {
      if (!isNonBlankString(rawUrl)) return;
      const key = normalizeUrlForCompare(rawUrl);
      const prior = capturedAtByUrl.get(key);
      if (prior === undefined || timestamp >= prior) {
        byUrl.set(key, hash);
        capturedAtByUrl.set(key, timestamp);
      }
    };
    indexUrl(meta['requestedUrl']);
    indexUrl(meta['finalUrl']);
  }

  return { bySourceId, byUrl };
}

// ---------------------------------------------------------------------------
// Alignment runner
// ---------------------------------------------------------------------------

export interface AlignDatasetInput {
  deploymentDir: string;
  run: string;
  capturesDir: string;
  outPath?: string;
  records: Readonly<Record<string, readonly unknown[]>>;
  datasetHash: string;
  adapters?: readonly DecisionAdapter[];
  policy?: AlignmentPolicy;
  slotDecomposer?: SlotDecomposer;
  locateWindow?: PassageLocator;
  captureMap?: Readonly<Record<string, string>>;
  ids?: readonly string[];
  limit?: number;
  dryRun?: boolean;
  includeNoulChecks?: boolean;
  useMultimodal?: boolean;
  rubricVersion?: string;
  now?: () => Date;
}

export interface AlignmentRunSummary {
  run: string;
  outPath: string;
  dryRun: boolean;
  datasetHash: string;
  rubricHash: string;
  consideredPairs: number;
  skippedResumed: number;
  written: number;
  disagreements: number;
  unreadableSlots: number;
  spanNotFoundSlots: number;
  locatedSlots: number;
  estimatedQuestions: number;
  estimatedInputTokens: number;
  byVerdict: Record<AlignmentVerdict, number>;
  byRoute: Record<'auto-accept' | 'desk' | 'reject', number>;
  records: AlignmentRecord[];
}

interface TargetPair {
  kind: string;
  record: Record<string, unknown>;
  recordId: string;
  sourceId: string;
}

interface LocatedSlotData {
  span: AlignmentSpan;
  contextText: string;
}

interface PairSlotEntry {
  slot: AlignmentSlot;
  fixed?: SlotAlignmentResult;
  located?: LocatedSlotData;
}

interface PendingAdapter {
  adapter: DecisionAdapter;
  resumeKey: string;
}

interface AdapterEvaluationResult {
  adapter: DecisionAdapter;
  resumeKey: string;
  slots: SlotAlignmentResult[];
  verdict: AlignmentVerdict;
}

interface PriorFamilyVerdict {
  verdict: AlignmentVerdict;
  slotVerdicts: Map<string, AlignmentVerdict>;
}

function addFamilyVerdict(
  families: Map<string, PriorFamilyVerdict[]>,
  familyKey: string,
  entry: PriorFamilyVerdict
): void {
  const existing = families.get(familyKey);
  if (existing) existing.push(entry);
  else families.set(familyKey, [entry]);
}

function mimeTypeForExtension(extension: string): string {
  switch (extension.toLowerCase()) {
    case 'html':
      return 'text/html';
    case 'pdf':
      return 'application/pdf';
    case 'png':
      return 'image/png';
    case 'jpg':
      return 'image/jpeg';
    case 'tiff':
      return 'image/tiff';
    case 'webp':
      return 'image/webp';
    case 'gif':
      return 'image/gif';
    case 'bmp':
      return 'image/bmp';
    case 'txt':
      return 'text/plain';
    case 'json':
      return 'application/json';
    case 'xml':
      return 'application/xml';
    default:
      return 'application/octet-stream';
  }
}

function familiesDisagree(families: ReadonlyMap<string, readonly PriorFamilyVerdict[]>): boolean {
  const entries = [...families.entries()];
  for (let i = 0; i < entries.length; i++) {
    const [familyA, listA] = entries[i]!;
    for (let j = i + 1; j < entries.length; j++) {
      const [familyB, listB] = entries[j]!;
      if (familyA === familyB) continue;
      for (const resultA of listA) {
        for (const resultB of listB) {
          if (resultA.verdict !== resultB.verdict) return true;
          for (const [slotName, slotVerdict] of resultA.slotVerdicts) {
            const other = resultB.slotVerdicts.get(slotName);
            if (other !== undefined && other !== slotVerdict) return true;
          }
        }
      }
    }
  }
  return false;
}

function verdictsMapFromSlots(slots: readonly SlotAlignmentResult[]): Map<string, AlignmentVerdict> {
  const map = new Map<string, AlignmentVerdict>();
  for (const slot of slots) map.set(slot.slot, slot.verdict);
  return map;
}

export async function runAlignment(input: AlignDatasetInput): Promise<AlignmentRunSummary> {
  validateRunName(input.run);
  const deploymentDir = resolve(input.deploymentDir);
  const outPath = resolve(
    input.outPath ?? join(deploymentDir, 'alignments', `${input.run}.jsonl`)
  );
  assertOutsideDataDir(input.deploymentDir, outPath);
  if (input.policy !== undefined) assertValidPolicy(input.policy);

  const dryRun = input.dryRun === true;
  const adapters = input.adapters ?? [];
  const decomposer = input.slotDecomposer ?? defaultSlotDecomposer;
  const locator = input.locateWindow ?? locateCandidateWindow;
  const includeNoulChecks = input.includeNoulChecks === true;
  const rubricHash = alignmentRubricHash({
    version: input.rubricVersion ?? DEFAULT_ALIGNMENT_RUBRIC_VERSION,
    includeNoulChecks
  });
  const clock = input.now ?? (() => new Date());
  const adapterMultiplier = Math.max(1, adapters.length);

  const sourcesById = new Map<string, Record<string, unknown>>();
  const sourceList = input.records['source'];
  if (Array.isArray(sourceList)) {
    for (const item of sourceList) {
      if (!isPlainRecord(item)) continue;
      const id = item['id'];
      if (isNonBlankString(id)) sourcesById.set(id, item);
    }
  }

  const idFilter = input.ids !== undefined ? new Set(input.ids) : null;
  const allPairs: TargetPair[] = [];
  for (const [kind, list] of Object.entries(input.records)) {
    if (kind === 'source') continue;
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (!isPlainRecord(item)) continue;
      const recordId = item['id'];
      if (!isNonBlankString(recordId)) continue;
      if (
        idFilter !== null &&
        !idFilter.has(recordId) &&
        !idFilter.has(`${kind}:${recordId}`)
      ) {
        continue;
      }
      const sources = item['sources'];
      if (!Array.isArray(sources) || sources.length === 0) continue;
      const seenSourceIds = new Set<string>();
      for (const sourceId of sources) {
        if (!isNonBlankString(sourceId) || seenSourceIds.has(sourceId)) continue;
        seenSourceIds.add(sourceId);
        allPairs.push({ kind, record: item, recordId, sourceId });
      }
    }
  }
  let pairs = allPairs;
  if (input.limit !== undefined) {
    const limit = Number.isFinite(input.limit) ? Math.max(0, Math.floor(input.limit)) : 0;
    pairs = allPairs.slice(0, limit);
  }
  const consideredPairs = pairs.length;

  const captureIndex = loadCaptureIndex(input.capturesDir, input.captureMap);

  const seenKeys = new Set<string>();
  const priorVerdictsByGroup = new Map<string, Map<string, PriorFamilyVerdict[]>>();
  let needsLeadingNewline = false;
  if (!dryRun && existsSync(outPath)) {
    const existing = readFileSync(outPath, 'utf8');
    needsLeadingNewline = existing.length > 0 && !existing.endsWith('\n');
    const lines = existing.split('\n');
    for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
      const rawLine = lines[lineIndex]!.replace(/\r$/, '');
      if (rawLine.trim().length === 0) continue;
      const lineNumber = lineIndex + 1;
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawLine) as unknown;
      } catch (error) {
        throw new Error(
          `alignment: ${outPath} line ${lineNumber} is not valid JSON: ${errorMessage(error)}`
        );
      }
      if (!isPlainRecord(parsed)) {
        throw new Error(`alignment: ${outPath} line ${lineNumber} must be a JSON object`);
      }
      const recordRef = parsed['record'];
      if (!isPlainRecord(recordRef)) {
        throw new Error(`alignment: ${outPath} line ${lineNumber} has no record object`);
      }
      const priorKind = recordRef['kind'];
      const priorId = recordRef['id'];
      const priorSourceId = parsed['sourceId'];
      const priorCaptureHash = parsed['captureHash'];
      const priorModelId = parsed['modelId'];
      const priorRubricHash = parsed['rubricHash'];
      const priorVerdict = parsed['verdict'];
      if (
        !isNonBlankString(priorKind) ||
        !isNonBlankString(priorId) ||
        !isNonBlankString(priorSourceId) ||
        !isNonBlankString(priorCaptureHash) ||
        !isNonBlankString(priorModelId) ||
        !isNonBlankString(priorRubricHash) ||
        !isNonBlankString(priorVerdict)
      ) {
        throw new Error(
          `alignment: ${outPath} line ${lineNumber} is missing required alignment fields`
        );
      }
      seenKeys.add(
        alignmentResumeKey({
          recordKind: priorKind,
          recordId: priorId,
          sourceId: priorSourceId,
          captureHash: priorCaptureHash,
          modelId: priorModelId,
          rubricHash: priorRubricHash
        })
      );
      const groupKey = JSON.stringify([
        priorKind,
        priorId,
        priorSourceId,
        priorCaptureHash,
        priorRubricHash
      ]);
      const priorFamilyRaw = parsed['modelFamily'];
      const priorFamily = isNonBlankString(priorFamilyRaw) ? priorFamilyRaw : priorModelId;
      const slotVerdicts = new Map<string, AlignmentVerdict>();
      const priorSlots = parsed['slots'];
      if (Array.isArray(priorSlots)) {
        for (const slot of priorSlots) {
          if (!isPlainRecord(slot)) continue;
          const slotName = slot['slot'];
          const slotVerdict = slot['verdict'];
          if (typeof slotName === 'string' && typeof slotVerdict === 'string') {
            slotVerdicts.set(slotName, slotVerdict as AlignmentVerdict);
          }
        }
      }
      let group = priorVerdictsByGroup.get(groupKey);
      if (!group) {
        group = new Map<string, PriorFamilyVerdict[]>();
        priorVerdictsByGroup.set(groupKey, group);
      }
      addFamilyVerdict(group, priorFamily, {
        verdict: priorVerdict as AlignmentVerdict,
        slotVerdicts
      });
    }
  }

  let skippedResumed = 0;
  let written = 0;
  let disagreements = 0;
  let unreadableSlots = 0;
  let spanNotFoundSlots = 0;
  let locatedSlots = 0;
  let estimatedQuestions = 0;
  let contextChars = 0;
  let promptChars = 0;
  let outputDirReady = false;
  let wroteAny = false;
  const emittedRecords: AlignmentRecord[] = [];
  const byVerdict: Record<AlignmentVerdict, number> = {
    supported: 0,
    partly: 0,
    contradicted: 0,
    'not-stated': 0,
    unreadable: 0
  };
  const byRoute: Record<'auto-accept' | 'desk' | 'reject', number> = {
    'auto-accept': 0,
    desk: 0,
    reject: 0
  };

  const appendRecord = (record: AlignmentRecord): void => {
    if (!outputDirReady) {
      mkdirSync(dirname(outPath), { recursive: true });
      outputDirReady = true;
    }
    const prefix = !wroteAny && needsLeadingNewline ? '\n' : '';
    appendFileSync(outPath, `${prefix}${JSON.stringify(record)}\n`, 'utf8');
    if (prefix.length > 0) needsLeadingNewline = false;
    wroteAny = true;
  };

  for (const pair of pairs) {
    const { kind, record, recordId, sourceId } = pair;
    const source = sourcesById.get(sourceId);
    const decomposed = decomposer(kind, record);
    const slots: AlignmentSlot[] = Array.isArray(decomposed) ? [...decomposed] : [];

    let captureHash: string | undefined;
    const mappedHash = captureIndex.bySourceId.get(sourceId);
    if (mappedHash !== undefined) {
      captureHash = mappedHash;
    } else if (source !== undefined && isNonBlankString(source['url'])) {
      captureHash = captureIndex.byUrl.get(normalizeUrlForCompare(source['url']));
    }

    let captureHashValue = MISSING_CAPTURE_HASH;
    let captureDirPath = '';
    let captureMeta: Record<string, unknown> | null = null;
    let entries: PairSlotEntry[] = [];

    let missingCapture = true;
    if (typeof captureHash === 'string' && /^[0-9a-f]{64}$/.test(captureHash)) {
      const candidateDir = join(input.capturesDir, captureHash);
      if (
        existsSync(join(candidateDir, 'meta.json')) &&
        existsSync(join(candidateDir, 'text.txt')) &&
        existsSync(join(candidateDir, 'offsets.json'))
      ) {
        try {
          const parsedMeta = JSON.parse(readFileSync(join(candidateDir, 'meta.json'), 'utf8')) as unknown;
          if (isPlainRecord(parsedMeta)) {
            captureMeta = parsedMeta;
            captureDirPath = candidateDir;
            captureHashValue = captureHash;
            missingCapture = false;
          }
        } catch {
          missingCapture = true;
        }
      }
    }

    if (missingCapture) {
      captureHashValue = MISSING_CAPTURE_HASH;
      entries = slots.map((slot) => ({
        slot,
        fixed: { slot: slot.slot, verdict: 'unreadable', flag: 'missing-capture' }
      }));
      unreadableSlots += slots.length;
    } else {
      const quality = captureMeta?.['quality'];
      const qualityPassed = isPlainRecord(quality) && quality['qualityFloorPassed'] === true;
      if (!qualityPassed) {
        entries = slots.map((slot) => ({
          slot,
          fixed: { slot: slot.slot, verdict: 'unreadable', flag: 'low-quality-text' }
        }));
        unreadableSlots += slots.length;
      } else {
        let captureText = '';
        let captureOffsets: CaptureOffsets | null = null;
        let filesReadable = true;
        try {
          captureText = readFileSync(join(captureDirPath, 'text.txt'), 'utf8');
          const parsedOffsets = JSON.parse(readFileSync(join(captureDirPath, 'offsets.json'), 'utf8')) as unknown;
          if (!isPlainRecord(parsedOffsets)) {
            filesReadable = false;
          } else {
            captureOffsets = parsedOffsets as unknown as CaptureOffsets;
          }
        } catch {
          filesReadable = false;
        }
        if (!filesReadable || captureOffsets === null) {
          captureHashValue = MISSING_CAPTURE_HASH;
          captureDirPath = '';
          captureMeta = null;
          entries = slots.map((slot) => ({
            slot,
            fixed: { slot: slot.slot, verdict: 'unreadable', flag: 'missing-capture' }
          }));
          unreadableSlots += slots.length;
        } else {
          for (const slot of slots) {
            const candidate = locator({
              recordKind: kind,
              record,
              sourceId,
              source,
              slot,
              captureDir: captureDirPath,
              captureHash: captureHashValue,
              captureText,
              offsets: captureOffsets
            });
            if (candidate === null) {
              spanNotFoundSlots += 1;
              entries.push({
                slot,
                fixed: { slot: slot.slot, verdict: 'not-stated', flag: 'span-not-found' }
              });
              continue;
            }
            const verification = verifySpanInCapture(
              input.capturesDir,
              captureHashValue,
              candidate.quote,
              candidate.locator
            );
            if (!verification.verified) {
              if (verification.status === 'unreadable') {
                unreadableSlots += 1;
                entries.push({
                  slot,
                  fixed: { slot: slot.slot, verdict: 'unreadable', flag: 'low-quality-text' }
                });
              } else if (verification.status === 'missing-capture') {
                unreadableSlots += 1;
                entries.push({
                  slot,
                  fixed: { slot: slot.slot, verdict: 'unreadable', flag: 'missing-capture' }
                });
              } else {
                spanNotFoundSlots += 1;
                entries.push({
                  slot,
                  fixed: { slot: slot.slot, verdict: 'not-stated', flag: 'span-not-found' }
                });
              }
              continue;
            }
            locatedSlots += 1;
            const startByte = verification.startByte ?? 0;
            const endByte = verification.endByte ?? startByte;
            const span: AlignmentSpan = {
              quote: verification.matchedText ?? candidate.quote,
              startByte,
              endByte
            };
            if (verification.page !== null && verification.page !== undefined) {
              span.page = verification.page;
            }
            if (verification.pageEnd !== null && verification.pageEnd !== undefined) {
              span.pageEnd = verification.pageEnd;
            }
            if (verification.startLine !== null && verification.startLine !== undefined) {
              span.startLine = verification.startLine;
            }
            if (verification.endLine !== null && verification.endLine !== undefined) {
              span.endLine = verification.endLine;
            }
            entries.push({
              slot,
              located: { span, contextText: candidate.contextText }
            });
          }
        }
      }
    }

    const locatedEntries = entries.filter((entry) => entry.located !== undefined);
    if (locatedEntries.length > 0) {
      const locatedSlotsOnly = locatedEntries.map((entry) => entry.slot);
      const estimateQuestions = buildAlignmentQuestions(locatedSlotsOnly, { includeNoulChecks });
      estimatedQuestions += estimateQuestions.length * adapterMultiplier;
      for (const entry of locatedEntries) {
        contextChars += entry.located!.contextText.length;
      }
      for (const question of estimateQuestions) {
        promptChars += question.prompt.length;
      }
    }

    if (dryRun) continue;

    const pendingAdapters: PendingAdapter[] = [];
    for (const adapter of adapters) {
      const resumeKey = alignmentResumeKey({
        recordKind: kind,
        recordId,
        sourceId,
        captureHash: captureHashValue,
        modelId: adapter.id,
        rubricHash
      });
      if (seenKeys.has(resumeKey)) {
        skippedResumed += 1;
        continue;
      }
      pendingAdapters.push({ adapter, resumeKey });
    }
    if (pendingAdapters.length === 0) continue;

    let pairMedia: DecisionMediaInput | undefined;
    if (
      input.useMultimodal === true &&
      captureMeta !== null &&
      captureDirPath.length > 0 &&
      pendingAdapters.some((pending) => pending.adapter.multimodal)
    ) {
      const rawExtension = captureMeta['rawExtension'];
      if (isNonBlankString(rawExtension) && /^[A-Za-z0-9]+$/.test(rawExtension)) {
        const rawPath = join(captureDirPath, `raw.${rawExtension}`);
        if (existsSync(rawPath)) {
          try {
            const bytes = new Uint8Array(readFileSync(rawPath));
            const contentType = captureMeta['contentType'];
            const mimeType = isNonBlankString(contentType)
              ? contentType.trim()
              : mimeTypeForExtension(rawExtension);
            pairMedia = { mimeType, bytes };
          } catch {
            pairMedia = undefined;
          }
        }
      }
    }

    const contextGroups: { contextText: string; entries: PairSlotEntry[] }[] = [];
    const groupByContext = new Map<string, { contextText: string; entries: PairSlotEntry[] }>();
    for (const entry of entries) {
      if (!entry.located) continue;
      let group = groupByContext.get(entry.located.contextText);
      if (!group) {
        group = { contextText: entry.located.contextText, entries: [] };
        groupByContext.set(entry.located.contextText, group);
        contextGroups.push(group);
      }
      group.entries.push(entry);
    }

    const adapterResults: AdapterEvaluationResult[] = [];
    for (const pending of pendingAdapters) {
      const adapter = pending.adapter;
      if (locatedEntries.length === 0) {
        const fixedSlots = entries.map((entry) => ({ ...entry.fixed! }));
        const verdict = aggregateAlignmentVerdict(fixedSlots);
        adapterResults.push({
          adapter,
          resumeKey: pending.resumeKey,
          slots: fixedSlots,
          verdict
        });
        continue;
      }

      const media = input.useMultimodal === true && adapter.multimodal ? pairMedia : undefined;
      const slotResults = new Map<string, SlotAlignmentResult>();
      for (const group of contextGroups) {
        const groupSlots = group.entries.map((entry) => entry.slot);
        const questions = buildAlignmentQuestions(groupSlots, { includeNoulChecks });
        const evaluateInput: DecisionEvaluateInput = {
          contextText: group.contextText,
          questions,
          ...(media !== undefined ? { contextMedia: media } : {})
        };
        const rawOutcomes = await adapter.evaluate(evaluateInput);
        const outcomes = parseAndValidateOutcomes(adapter.id, questions, rawOutcomes);
        const outcomesById = new Map<string, DecisionOutcome>();
        for (const outcome of outcomes) outcomesById.set(outcome.id, outcome);
        for (const entry of group.entries) {
          const questionId = `slot:${entry.slot.slot}`;
          const outcome = outcomesById.get(questionId);
          if (!outcome) {
            throw new DecisionAdapterError(
              adapter.id,
              'malformed-response',
              `missing outcome for question ${questionId}`
            );
          }
          if (!isAlignmentVerdict(outcome.choice)) {
            throw new DecisionAdapterError(
              adapter.id,
              'malformed-response',
              `outcome for ${questionId} is not an alignment verdict: ${outcome.choice}`
            );
          }
          const located = entry.located!;
          slotResults.set(entry.slot.slot, {
            slot: entry.slot.slot,
            verdict: outcome.choice,
            span: located.span,
            probability: outcome.probability,
            confidence: outcome.confidence
          });
        }
      }
      const finalSlots: SlotAlignmentResult[] = entries.map((entry) => {
        if (entry.fixed) return { ...entry.fixed };
        const judged = slotResults.get(entry.slot.slot);
        if (!judged) {
          throw new DecisionAdapterError(
            adapter.id,
            'malformed-response',
            `missing judged result for slot ${entry.slot.slot}`
          );
        }
        return judged;
      });
      adapterResults.push({
        adapter,
        resumeKey: pending.resumeKey,
        slots: finalSlots,
        verdict: aggregateAlignmentVerdict(finalSlots)
      });
    }

    const groupKey = JSON.stringify([
      kind,
      recordId,
      sourceId,
      captureHashValue,
      rubricHash
    ]);
    const families = new Map<string, PriorFamilyVerdict[]>();
    const priorGroup = priorVerdictsByGroup.get(groupKey);
    if (priorGroup !== undefined) {
      for (const [familyKey, verdictList] of priorGroup) {
        for (const verdict of verdictList) {
          addFamilyVerdict(families, familyKey, {
            verdict: verdict.verdict,
            slotVerdicts: new Map(verdict.slotVerdicts)
          });
        }
      }
    }
    for (const result of adapterResults) {
      const familyKey = isNonBlankString(result.adapter.family)
        ? result.adapter.family
        : result.adapter.id;
      addFamilyVerdict(families, familyKey, {
        verdict: result.verdict,
        slotVerdicts: verdictsMapFromSlots(result.slots)
      });
    }
    const disagreement = familiesDisagree(families);
    if (disagreement && adapterResults.length > 0) disagreements += 1;

    for (const result of adapterResults) {
      const route = routeAlignmentRecord({
        verdict: result.verdict,
        slots: result.slots,
        disagreement,
        ...(input.policy !== undefined ? { policy: input.policy } : {})
      });
      const recordIdHash = sha256Hex(Buffer.from(result.resumeKey, 'utf8')).slice(0, 16);
      const alignmentRecord: AlignmentRecord = {
        id: recordIdHash,
        record: { kind, id: recordId },
        sourceId,
        captureHash: captureHashValue,
        datasetHash: input.datasetHash,
        modelId: result.adapter.id,
        ...(isNonBlankString(result.adapter.family)
          ? { modelFamily: result.adapter.family }
          : {}),
        rubricHash,
        evaluatedAt: clock().toISOString(),
        verdict: result.verdict,
        slots: result.slots,
        ...(disagreement ? { disagreement: true } : {}),
        policyRoute: route
      };
      appendRecord(alignmentRecord);
      written += 1;
      seenKeys.add(result.resumeKey);
      emittedRecords.push(alignmentRecord);
      byVerdict[alignmentRecord.verdict] += 1;
      byRoute[route] += 1;
    }
  }

  const estimatedInputTokens = Math.ceil((contextChars + promptChars) / 4);
  return {
    run: input.run,
    outPath,
    dryRun,
    datasetHash: input.datasetHash,
    rubricHash,
    consideredPairs,
    skippedResumed,
    written,
    disagreements,
    unreadableSlots,
    spanNotFoundSlots,
    locatedSlots,
    estimatedQuestions,
    estimatedInputTokens,
    byVerdict,
    byRoute,
    records: emittedRecords
  };
}
