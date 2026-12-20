/**
 * ops/perturb.ts: synthetic perturbation benchmark for claim-source alignment.
 *
 * Generates deterministic mutated alignment cases from record-source pairs,
 * serializes them as JSONL, and runs DecisionAdapter instances against them
 * with contradiction-recall and span-not-found bars. When a captured source
 * text is available, the benchmark checks every span against the captured
 * bytes in code before any adapter evaluates the case.
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  ALIGNMENT_VERDICTS,
  checkAlignmentSpan,
  defaultSlotsForKind,
  deriveRecordVerdict,
  type AlignmentSlot,
  type AlignmentVerdict,
  type CheckableAlignmentSpan
} from '../kernel/alignment.ts';
import {
  DecisionAdapterError,
  parseAndValidateOutcomes,
  type DecisionAdapter,
  type DecisionOutcome
} from './decision.ts';
import {
  ALIGNMENT_VERDICT_CHOICES,
  DEFAULT_ALIGNMENT_RUBRIC_VERSION,
  alignmentRubricHash,
  buildAlignmentQuestions,
  loadCaptureIndex
} from './align.ts';
import { normalizeUrlForCompare } from './precheck.ts';

// ---------------------------------------------------------------------------
// Constants and public types
// ---------------------------------------------------------------------------

export const DEFAULT_PERTURBATION_SEED = 20261220;
export const DEFAULT_PERTURBATION_COUNT = 3000;
export const CONTRADICTION_RECALL_BAR = 0.9;
export const SPAN_NOT_FOUND_BAR = 0.01;
export const PERTURBATION_SCHEMA_VERSION = 1;
export const PERTURBATION_FAMILIES = [
  'entity-swap',
  'date-shift',
  'role-or-number-flip',
  'negation-or-hedge-drop'
] as const;

export type PerturbationFamily = (typeof PERTURBATION_FAMILIES)[number];
export type PerturbationMutationType = PerturbationFamily | 'control';
export type PerturbationSubtype =
  | 'entity-swap'
  | 'date-shift-month'
  | 'date-shift-year'
  | 'role-alter'
  | 'number-flip'
  | 'number-sign-flip'
  | 'event-negation'
  | 'hedge-drop'
  | 'control';

export interface PerturbationSpan {
  quote: string;
  startByte: number;
  endByte: number;
  page?: number;
  pageEnd?: number;
  startLine?: number;
  endLine?: number;
}

export interface PerturbationBasePair {
  recordKind: string;
  recordId: string;
  record: Readonly<Record<string, unknown>>;
  sourceId: string;
  captureHash: string;
  captureText: string;
  span?: PerturbationSpan;
  slots?: readonly AlignmentSlot[];
}

export interface PerturbationCase {
  schemaVersion: 1;
  caseId: string;
  suiteHash: string;
  seed: string;
  datasetHash: string;
  index: number;
  isControl: boolean;
  mutationType: PerturbationMutationType;
  mutationSubtype: PerturbationSubtype;
  record: { kind: string; id: string };
  sourceId: string;
  captureHash: string;
  captureText: string;
  span?: PerturbationSpan;
  slots: AlignmentSlot[];
  baseSlots: AlignmentSlot[];
  mutatedSlot: string | null;
  mutatedSlotIndex: number | null;
  originalValue: string | null;
  mutatedValue: string | null;
  originalSentence: string | null;
  mutatedSentence: string | null;
  expectedVerdict: AlignmentVerdict;
  expectedSlotVerdict: AlignmentVerdict;
}

export interface PerturbationSuite {
  schemaVersion: 1;
  seed: string;
  datasetHash: string;
  targetCount: number;
  mutationCount: number;
  controlCount: number;
  familyCounts: Record<PerturbationFamily, number>;
  subtypeCounts: Record<PerturbationSubtype, number>;
  suiteHash: string;
  cases: PerturbationCase[];
}

export interface GeneratePerturbationSuiteOptions {
  basePairs: readonly PerturbationBasePair[];
  seed?: number | string;
  targetCount?: number;
  includeControls?: boolean;
  controlCount?: number;
  datasetHash?: string;
  slotDecomposer?: (
    kind: string,
    record: Readonly<Record<string, unknown>>
  ) => readonly AlignmentSlot[];
}

export interface ExtractBasePairsOptions {
  records: Readonly<Record<string, readonly unknown[]>>;
  capturesDir: string;
  captureMap?: Readonly<Record<string, string>>;
  slotDecomposer?: (
    kind: string,
    record: Readonly<Record<string, unknown>>
  ) => readonly AlignmentSlot[];
  ids?: readonly string[];
  limit?: number;
}

export interface AdapterBenchmarkPricing {
  inputPer1kTokensUsd?: number;
  outputPer1kTokensUsd?: number;
  per1kSlotsUsd?: number;
  outputTokensPerSlot?: number;
}

export interface BenchmarkAdapterEntry {
  adapter: DecisionAdapter;
  pricing?: AdapterBenchmarkPricing;
  modelId?: string;
  modelFamily?: string;
  locateSpan?: (
    testCase: PerturbationCase,
    slot: AlignmentSlot
  ) => CheckableAlignmentSpan | null | Promise<CheckableAlignmentSpan | null>;
}

export interface RunPerturbationBenchmarkOptions {
  suite: PerturbationSuite;
  adapters: readonly (DecisionAdapter | BenchmarkAdapterEntry)[];
  concurrency?: number;
  dryRun?: boolean;
  rubricVersion?: string;
  contradictionRecallBar?: number;
  spanNotFoundBar?: number;
  verifySpans?: boolean;
  nowMs?: () => number;
  generatedAt?: () => string;
  includeCaseResults?: boolean;
}

export interface VerdictMetrics {
  expected: number;
  predicted: number;
  truePositive: number;
  precision: number | null;
  recall: number | null;
  f1: number | null;
}

export interface FamilyBenchmarkMetrics {
  totalCases: number;
  expectedContradicted: number;
  detectedContradicted: number;
  contradictionRecall: number | null;
  expectedPartly: number;
  detectedPartly: number;
  exactMatchCount: number;
  exactMatchRate: number;
  totalSlots: number;
  spanNotFoundSlots: number;
  spanNotFoundRate: number;
  byPredictedVerdict: Record<AlignmentVerdict, number>;
}

export interface BenchmarkCaseOutcome {
  caseId: string;
  mutationType: PerturbationMutationType;
  mutationSubtype: PerturbationSubtype;
  expectedVerdict: AlignmentVerdict;
  predictedVerdict: AlignmentVerdict;
  latencyMs: number;
  spanNotFoundSlots: number;
  totalSlots: number;
}

export interface AdapterBenchmarkResult {
  modelId: string;
  modelFamily: string;
  rubricHash: string;
  datasetHash: string;
  suiteHash: string;
  seed: string;
  dryRun: boolean;
  totalCases: number;
  mutationCases: number;
  controlCases: number;
  totalSlots: number;
  evaluatedSlots: number;
  spanNotFoundSlots: number;
  spanNotFoundRate: number;
  spanNotFoundCases: number;
  expectedContradicted: number;
  detectedContradicted: number;
  contradictionRecall: number;
  exactMatchCount: number;
  exactMatchRate: number;
  disqualified: boolean;
  passedBars: boolean;
  contradictionRecallBar: number;
  spanNotFoundBar: number;
  p50LatencyMs: number;
  p95LatencyMs: number;
  estimatedQuestions: number;
  estimatedInputTokens: number;
  estimatedOutputTokens: number;
  estimatedCostUsd: number;
  estimatedCostPer1kSlotsUsd: number | null;
  confusionMatrix: Record<AlignmentVerdict, Record<AlignmentVerdict, number>>;
  perVerdict: Record<AlignmentVerdict, VerdictMetrics>;
  byFamily: Record<PerturbationMutationType, FamilyBenchmarkMetrics>;
  caseOutcomes?: BenchmarkCaseOutcome[];
}

export interface PerturbationBenchmarkReport {
  schemaVersion: 1;
  suiteHash: string;
  seed: string;
  datasetHash: string;
  rubricHash: string;
  generatedAt: string;
  dryRun: boolean;
  contradictionRecallBar: number;
  spanNotFoundBar: number;
  totalCases: number;
  mutationCases: number;
  controlCases: number;
  adapters: AdapterBenchmarkResult[];
}

// ---------------------------------------------------------------------------
// Small pure helpers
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

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sha256HexUtf8(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function stableStringify(value: unknown): string {
  if (value === null) return 'null';
  const valueType = typeof value;
  if (valueType === 'string' || valueType === 'number' || valueType === 'boolean') {
    return JSON.stringify(value);
  }
  if (valueType === 'bigint') return JSON.stringify(String(value));
  if (Array.isArray(value)) {
    const items = value.map((item) => (item === undefined ? 'null' : stableStringify(item)));
    return `[${items.join(',')}]`;
  }
  if (valueType === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort();
    const parts = keys.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`);
    return `{${parts.join(',')}}`;
  }
  return 'null';
}

function normalizeCount(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.floor(value));
}

function cloneSlot(slot: AlignmentSlot): AlignmentSlot {
  return { slot: slot.slot, sentence: slot.sentence, value: slot.value };
}

function cloneSpan(span: PerturbationSpan): PerturbationSpan {
  return { ...span };
}

function emptyFamilyCounts(): Record<PerturbationFamily, number> {
  return {
    'entity-swap': 0,
    'date-shift': 0,
    'role-or-number-flip': 0,
    'negation-or-hedge-drop': 0
  };
}

function emptySubtypeCounts(): Record<PerturbationSubtype, number> {
  return {
    'entity-swap': 0,
    'date-shift-month': 0,
    'date-shift-year': 0,
    'role-alter': 0,
    'number-flip': 0,
    'number-sign-flip': 0,
    'event-negation': 0,
    'hedge-drop': 0,
    control: 0
  };
}

function emptyVerdictCounts(): Record<AlignmentVerdict, number> {
  return {
    supported: 0,
    partly: 0,
    contradicted: 0,
    'not-stated': 0,
    unreadable: 0
  };
}

// ---------------------------------------------------------------------------
// Suite hashing and JSONL serialization
// ---------------------------------------------------------------------------

export function computeSuiteHash(input: {
  schemaVersion: 1;
  seed: string;
  datasetHash: string;
  targetCount: number;
  includeControls: boolean;
  controlCount: number;
  cases: readonly Omit<PerturbationCase, 'suiteHash'>[];
}): string {
  const payload = {
    schemaVersion: input.schemaVersion,
    seed: input.seed,
    datasetHash: input.datasetHash,
    targetCount: input.targetCount,
    includeControls: input.includeControls,
    controlCount: input.controlCount,
    cases: input.cases
  };
  return sha256HexUtf8(stableStringify(payload));
}

export function serializePerturbationSuiteJsonl(suite: PerturbationSuite): string {
  if (suite.cases.length === 0) return '';
  return `${suite.cases.map((testCase) => JSON.stringify(testCase)).join('\n')}\n`;
}

const PERTURBATION_SUBTYPES: readonly PerturbationSubtype[] = [
  'entity-swap',
  'date-shift-month',
  'date-shift-year',
  'role-alter',
  'number-flip',
  'number-sign-flip',
  'event-negation',
  'hedge-drop',
  'control'
];

function isPerturbationFamily(value: string): value is PerturbationFamily {
  return (PERTURBATION_FAMILIES as readonly string[]).includes(value);
}

function isPerturbationMutationType(value: string): value is PerturbationMutationType {
  return value === 'control' || isPerturbationFamily(value);
}

function isPerturbationSubtype(value: string): value is PerturbationSubtype {
  return (PERTURBATION_SUBTYPES as readonly string[]).includes(value);
}

function isAlignmentVerdictValue(value: string): value is AlignmentVerdict {
  return (ALIGNMENT_VERDICTS as readonly string[]).includes(value);
}

function isAlignmentVerdictChoice(value: string): value is AlignmentVerdict {
  return (ALIGNMENT_VERDICT_CHOICES as readonly string[]).includes(value);
}

function subtypeBelongsToFamily(
  mutationType: PerturbationMutationType,
  mutationSubtype: PerturbationSubtype
): boolean {
  if (mutationType === 'control') return mutationSubtype === 'control';
  if (mutationType === 'entity-swap') return mutationSubtype === 'entity-swap';
  if (mutationType === 'date-shift') {
    return mutationSubtype === 'date-shift-month' || mutationSubtype === 'date-shift-year';
  }
  if (mutationType === 'role-or-number-flip') {
    return (
      mutationSubtype === 'role-alter' ||
      mutationSubtype === 'number-flip' ||
      mutationSubtype === 'number-sign-flip'
    );
  }
  return mutationSubtype === 'event-negation' || mutationSubtype === 'hedge-drop';
}

function validateParsedSpan(value: unknown, lineNumber: number): void {
  if (!isPlainRecord(value)) {
    throw new Error(`perturbation suite line ${lineNumber}: span must be an object`);
  }
  if (typeof value['quote'] !== 'string') {
    throw new Error(`perturbation suite line ${lineNumber}: span.quote must be a string`);
  }
  const startByte = value['startByte'];
  const endByte = value['endByte'];
  if (
    typeof startByte !== 'number' ||
    !Number.isInteger(startByte) ||
    startByte < 0 ||
    typeof endByte !== 'number' ||
    !Number.isInteger(endByte) ||
    endByte < startByte
  ) {
    throw new Error(`perturbation suite line ${lineNumber}: span byte range is invalid`);
  }
}

function validateParsedSlots(value: unknown, field: string, lineNumber: number): void {
  if (!Array.isArray(value)) {
    throw new Error(`perturbation suite line ${lineNumber}: ${field} must be an array`);
  }
  for (const item of value) {
    if (!isPlainRecord(item)) {
      throw new Error(`perturbation suite line ${lineNumber}: ${field} entries must be objects`);
    }
    if (
      typeof item['slot'] !== 'string' ||
      typeof item['sentence'] !== 'string' ||
      typeof item['value'] !== 'string'
    ) {
      throw new Error(
        `perturbation suite line ${lineNumber}: ${field} entries need string slot, sentence, and value`
      );
    }
  }
}

function validateParsedCase(value: unknown, lineNumber: number): PerturbationCase {
  if (!isPlainRecord(value)) {
    throw new Error(`perturbation suite line ${lineNumber}: case must be a JSON object`);
  }
  if (value['schemaVersion'] !== PERTURBATION_SCHEMA_VERSION) {
    throw new Error(
      `perturbation suite line ${lineNumber}: unsupported schemaVersion ${String(value['schemaVersion'])}`
    );
  }
  if (!isNonBlankString(value['caseId'])) {
    throw new Error(`perturbation suite line ${lineNumber}: caseId must be a non-empty string`);
  }
  if (typeof value['suiteHash'] !== 'string') {
    throw new Error(`perturbation suite line ${lineNumber}: suiteHash must be a string`);
  }
  if (typeof value['seed'] !== 'string') {
    throw new Error(`perturbation suite line ${lineNumber}: seed must be a string`);
  }
  if (typeof value['datasetHash'] !== 'string') {
    throw new Error(`perturbation suite line ${lineNumber}: datasetHash must be a string`);
  }
  const index = value['index'];
  if (typeof index !== 'number' || !Number.isInteger(index) || index < 0) {
    throw new Error(`perturbation suite line ${lineNumber}: index must be a non-negative integer`);
  }
  if (typeof value['isControl'] !== 'boolean') {
    throw new Error(`perturbation suite line ${lineNumber}: isControl must be a boolean`);
  }
  const mutationTypeRaw = value['mutationType'];
  if (typeof mutationTypeRaw !== 'string' || !isPerturbationMutationType(mutationTypeRaw)) {
    throw new Error(`perturbation suite line ${lineNumber}: unknown mutationType`);
  }
  const mutationSubtypeRaw = value['mutationSubtype'];
  if (typeof mutationSubtypeRaw !== 'string' || !isPerturbationSubtype(mutationSubtypeRaw)) {
    throw new Error(`perturbation suite line ${lineNumber}: unknown mutationSubtype`);
  }
  if (!subtypeBelongsToFamily(mutationTypeRaw, mutationSubtypeRaw)) {
    throw new Error(
      `perturbation suite line ${lineNumber}: mutationSubtype ${mutationSubtypeRaw} does not match mutationType ${mutationTypeRaw}`
    );
  }
  if (value['isControl'] === true && mutationTypeRaw !== 'control') {
    throw new Error(`perturbation suite line ${lineNumber}: control case must use mutationType control`);
  }
  if (value['isControl'] === false && mutationTypeRaw === 'control') {
    throw new Error(`perturbation suite line ${lineNumber}: mutation case must not use mutationType control`);
  }
  const record = value['record'];
  if (!isPlainRecord(record) || typeof record['kind'] !== 'string' || typeof record['id'] !== 'string') {
    throw new Error(`perturbation suite line ${lineNumber}: record must hold string kind and id`);
  }
  if (!isNonBlankString(value['sourceId'])) {
    throw new Error(`perturbation suite line ${lineNumber}: sourceId must be a non-empty string`);
  }
  if (typeof value['captureHash'] !== 'string') {
    throw new Error(`perturbation suite line ${lineNumber}: captureHash must be a string`);
  }
  if (typeof value['captureText'] !== 'string') {
    throw new Error(`perturbation suite line ${lineNumber}: captureText must be a string`);
  }
  if (value['span'] !== undefined) validateParsedSpan(value['span'], lineNumber);
  validateParsedSlots(value['slots'], 'slots', lineNumber);
  validateParsedSlots(value['baseSlots'], 'baseSlots', lineNumber);
  const nullableStringFields: readonly string[] = [
    'mutatedSlot',
    'originalValue',
    'mutatedValue',
    'originalSentence',
    'mutatedSentence'
  ];
  for (const field of nullableStringFields) {
    const fieldValue = value[field];
    if (fieldValue !== null && typeof fieldValue !== 'string') {
      throw new Error(`perturbation suite line ${lineNumber}: ${field} must be a string or null`);
    }
  }
  const slotIndex = value['mutatedSlotIndex'];
  if (slotIndex !== null && (typeof slotIndex !== 'number' || !Number.isInteger(slotIndex) || slotIndex < 0)) {
    throw new Error(`perturbation suite line ${lineNumber}: mutatedSlotIndex must be a non-negative integer or null`);
  }
  for (const field of ['expectedVerdict', 'expectedSlotVerdict']) {
    const verdict = value[field];
    if (typeof verdict !== 'string' || !isAlignmentVerdictValue(verdict)) {
      throw new Error(`perturbation suite line ${lineNumber}: ${field} must be an alignment verdict`);
    }
  }
  return value as unknown as PerturbationCase;
}

export function parsePerturbationSuiteJsonl(jsonl: string): PerturbationSuite {
  const lines = jsonl.split('\n');
  const cases: PerturbationCase[] = [];
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    const rawLine = lines[lineIndex]!.replace(/\r$/, '');
    if (rawLine.trim().length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawLine) as unknown;
    } catch (error) {
      throw new Error(
        `perturbation suite line ${lineIndex + 1} is not valid JSON: ${errorMessage(error)}`
      );
    }
    cases.push(validateParsedCase(parsed, lineIndex + 1));
  }

  const familyCounts = emptyFamilyCounts();
  const subtypeCounts = emptySubtypeCounts();

  if (cases.length === 0) {
    const seed = String(DEFAULT_PERTURBATION_SEED);
    const datasetHash = sha256HexUtf8('');
    const suiteHash = computeSuiteHash({
      schemaVersion: PERTURBATION_SCHEMA_VERSION,
      seed,
      datasetHash,
      targetCount: 0,
      includeControls: false,
      controlCount: 0,
      cases: []
    });
    return {
      schemaVersion: PERTURBATION_SCHEMA_VERSION,
      seed,
      datasetHash,
      targetCount: 0,
      mutationCount: 0,
      controlCount: 0,
      familyCounts,
      subtypeCounts,
      suiteHash,
      cases
    };
  }

  const first = cases[0]!;
  const suiteHash = first.suiteHash;
  if (suiteHash.trim().length === 0) {
    throw new Error('perturbation suite has an empty suiteHash');
  }
  for (const testCase of cases) {
    if (testCase.suiteHash !== suiteHash) {
      throw new Error('perturbation suite has inconsistent case suiteHash values');
    }
    if (testCase.seed !== first.seed) {
      throw new Error('perturbation suite has inconsistent seed values');
    }
    if (testCase.datasetHash !== first.datasetHash) {
      throw new Error('perturbation suite has inconsistent datasetHash values');
    }
  }

  let mutationCount = 0;
  let controlCount = 0;
  for (const testCase of cases) {
    subtypeCounts[testCase.mutationSubtype] += 1;
    if (testCase.isControl) {
      controlCount += 1;
    } else {
      mutationCount += 1;
      if (testCase.mutationType !== 'control') familyCounts[testCase.mutationType] += 1;
    }
  }

  const strippedCases: Omit<PerturbationCase, 'suiteHash'>[] = cases.map(
    ({ suiteHash: _ignored, ...rest }) => rest
  );
  const includeCandidates: readonly boolean[] = controlCount === 0 ? [false, true] : [true];
  let matched = false;
  for (const includeControls of includeCandidates) {
    const expected = computeSuiteHash({
      schemaVersion: PERTURBATION_SCHEMA_VERSION,
      seed: first.seed,
      datasetHash: first.datasetHash,
      targetCount: mutationCount,
      includeControls,
      controlCount,
      cases: strippedCases
    });
    if (expected === suiteHash) {
      matched = true;
      break;
    }
  }
  if (!matched) {
    throw new Error(`perturbation suite hash mismatch for ${suiteHash}`);
  }

  return {
    schemaVersion: PERTURBATION_SCHEMA_VERSION,
    seed: first.seed,
    datasetHash: first.datasetHash,
    targetCount: mutationCount,
    mutationCount,
    controlCount,
    familyCounts,
    subtypeCounts,
    suiteHash,
    cases
  };
}

export function writePerturbationSuite(outPath: string, suite: PerturbationSuite): void {
  const resolved = resolve(outPath);
  mkdirSync(dirname(resolved), { recursive: true });
  writeFileSync(resolved, serializePerturbationSuiteJsonl(suite), 'utf8');
}

export function readPerturbationSuite(filePath: string): PerturbationSuite {
  const text = readFileSync(filePath, 'utf8');
  return parsePerturbationSuiteJsonl(text);
}

// ---------------------------------------------------------------------------
// Base pair extraction
// ---------------------------------------------------------------------------

function spanForQuote(captureText: string, rawQuote: string): PerturbationSpan | null {
  if (rawQuote.length === 0) return null;
  const candidates = [rawQuote];
  const trimmed = rawQuote.trim();
  if (trimmed.length > 0 && trimmed !== rawQuote) candidates.push(trimmed);
  for (const quote of candidates) {
    const at = captureText.indexOf(quote);
    if (at === -1) continue;
    const startByte = Buffer.byteLength(captureText.slice(0, at), 'utf8');
    const endByte = startByte + Buffer.byteLength(quote, 'utf8');
    return { quote, startByte, endByte };
  }
  return null;
}

function firstNonEmptyLineSpan(captureText: string): PerturbationSpan | null {
  let lineStart = 0;
  for (let index = 0; index <= captureText.length; index++) {
    if (index !== captureText.length && captureText.charCodeAt(index) !== 10) continue;
    let start = lineStart;
    let end = index;
    if (end > start && captureText.charCodeAt(end - 1) === 13) end -= 1;
    while (start < end && /\s/.test(captureText.charAt(start))) start += 1;
    while (end > start && /\s/.test(captureText.charAt(end - 1))) end -= 1;
    if (end > start) {
      const quote = captureText.slice(start, end);
      const startByte = Buffer.byteLength(captureText.slice(0, start), 'utf8');
      const endByte = startByte + Buffer.byteLength(quote, 'utf8');
      return { quote, startByte, endByte };
    }
    lineStart = index + 1;
  }
  return null;
}

function evidencePassages(record: Readonly<Record<string, unknown>>): string[] {
  const evidence = record['evidence'];
  const passages: string[] = [];
  if (typeof evidence === 'string') {
    if (evidence.trim().length > 0) passages.push(evidence);
    return passages;
  }
  if (isPlainRecord(evidence)) {
    const passage = evidence['passage'];
    if (isNonBlankString(passage)) passages.push(passage);
    return passages;
  }
  if (!Array.isArray(evidence)) return passages;
  for (const item of evidence) {
    if (typeof item === 'string') {
      if (item.trim().length > 0) passages.push(item);
      continue;
    }
    if (!isPlainRecord(item)) continue;
    const passage = item['passage'];
    if (isNonBlankString(passage)) passages.push(passage);
  }
  return passages;
}

export function extractBasePairsFromDeployment(
  opts: ExtractBasePairsOptions
): PerturbationBasePair[] {
  const captureIndex = loadCaptureIndex(opts.capturesDir, opts.captureMap);
  const sourcesById = new Map<string, Record<string, unknown>>();
  const sourceList = opts.records['source'];
  if (Array.isArray(sourceList)) {
    for (const item of sourceList) {
      if (!isPlainRecord(item)) continue;
      const id = item['id'];
      if (isNonBlankString(id)) sourcesById.set(id, item);
    }
  }

  interface CandidatePair {
    kind: string;
    recordId: string;
    record: Record<string, unknown>;
    sourceId: string;
  }

  const idFilter = opts.ids !== undefined ? new Set(opts.ids) : null;
  const candidates: CandidatePair[] = [];
  for (const [kind, list] of Object.entries(opts.records)) {
    if (kind === 'source' || !Array.isArray(list)) continue;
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
      for (const sourceIdRaw of sources) {
        if (!isNonBlankString(sourceIdRaw) || seenSourceIds.has(sourceIdRaw)) continue;
        seenSourceIds.add(sourceIdRaw);
        candidates.push({ kind, recordId, record: item, sourceId: sourceIdRaw });
      }
    }
  }

  candidates.sort(
    (a, b) =>
      compareStrings(a.kind, b.kind) ||
      compareStrings(a.recordId, b.recordId) ||
      compareStrings(a.sourceId, b.sourceId)
  );

  const decomposer = opts.slotDecomposer ?? defaultSlotsForKind;
  const limit =
    opts.limit !== undefined && Number.isFinite(opts.limit)
      ? Math.max(0, Math.floor(opts.limit))
      : undefined;
  const pairs: PerturbationBasePair[] = [];

  for (const candidate of candidates) {
    if (limit !== undefined && pairs.length >= limit) break;
    const source = sourcesById.get(candidate.sourceId);
    let captureHash = captureIndex.bySourceId.get(candidate.sourceId);
    if (captureHash === undefined && source !== undefined) {
      const rawUrl = source['url'];
      if (isNonBlankString(rawUrl)) {
        captureHash = captureIndex.byUrl.get(normalizeUrlForCompare(rawUrl));
      }
    }
    if (typeof captureHash !== 'string' || !/^[0-9a-f]{64}$/.test(captureHash)) continue;

    const captureDir = join(opts.capturesDir, captureHash);
    const metaPath = join(captureDir, 'meta.json');
    const textPath = join(captureDir, 'text.txt');
    if (!existsSync(metaPath) || !existsSync(textPath)) continue;

    let meta: unknown;
    try {
      meta = JSON.parse(readFileSync(metaPath, 'utf8')) as unknown;
    } catch {
      continue;
    }
    if (!isPlainRecord(meta)) continue;
    const quality = meta['quality'];
    if (!isPlainRecord(quality) || quality['qualityFloorPassed'] !== true) continue;

    let captureText = '';
    try {
      captureText = readFileSync(textPath, 'utf8');
    } catch {
      continue;
    }

    let span: PerturbationSpan | undefined;
    for (const passage of evidencePassages(candidate.record)) {
      const found = spanForQuote(captureText, passage);
      if (found !== null) {
        span = found;
        break;
      }
    }
    if (span === undefined && source !== undefined) {
      const excerpt = source['excerpt'];
      if (isNonBlankString(excerpt)) {
        const found = spanForQuote(captureText, excerpt);
        if (found !== null) span = found;
      }
    }
    if (span === undefined) {
      const found = firstNonEmptyLineSpan(captureText);
      if (found !== null) span = found;
    }

    const decomposed = decomposer(candidate.kind, candidate.record);
    const slots: AlignmentSlot[] = Array.isArray(decomposed)
      ? decomposed.map((slot) => cloneSlot(slot))
      : [];
    pairs.push({
      recordKind: candidate.kind,
      recordId: candidate.recordId,
      record: candidate.record,
      sourceId: candidate.sourceId,
      captureHash,
      captureText,
      ...(span !== undefined ? { span } : {}),
      slots
    });
  }

  return pairs;
}

// ---------------------------------------------------------------------------
// Deterministic PRNG and sampling
// ---------------------------------------------------------------------------

function seedStringToUint32(seed: string): number {
  const digest = createHash('sha256').update(seed, 'utf8').digest();
  return digest.readUInt32BE(0);
}

function normalizeSeed(seed: number | string | undefined): {
  seedString: string;
  rngSeed: number;
} {
  const value = seed ?? DEFAULT_PERTURBATION_SEED;
  if (typeof value === 'number') {
    const safe = Number.isFinite(value) ? Math.trunc(value) : DEFAULT_PERTURBATION_SEED;
    return { seedString: String(safe), rngSeed: safe >>> 0 };
  }
  return { seedString: value, rngSeed: seedStringToUint32(value) };
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffledIndices(length: number, rng: () => number): number[] {
  const order = Array.from({ length }, (_, index) => index);
  for (let i = length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const current = order[i]!;
    order[i] = order[j]!;
    order[j] = current;
  }
  return order;
}

function makeCycleSampler<T>(
  pool: readonly T[],
  rng: () => number
): { next: () => T } {
  let order: number[] = [];
  let position = 0;
  return {
    next: (): T => {
      if (pool.length === 0) {
        throw new Error('perturbation template pool is empty');
      }
      if (position >= order.length) {
        order = shuffledIndices(pool.length, rng);
        position = 0;
      }
      const item = pool[order[position]!]!;
      position += 1;
      return item;
    }
  };
}

// ---------------------------------------------------------------------------
// Sentence and value mutation helpers
// ---------------------------------------------------------------------------

function trimTrailingPeriods(text: string): string {
  return text.replace(/\.+$/, '');
}

function replaceValueInSentence(
  sentence: string,
  oldValue: string,
  newValue: string,
  hint?: { oldToken: string; newToken: string }
): string {
  if (oldValue.length > 0 && sentence.includes(oldValue)) {
    const replaced = sentence.split(oldValue).join(newValue);
    if (replaced !== sentence) return replaced;
  }
  const oldCore = trimTrailingPeriods(oldValue);
  if (oldCore.length > 0 && oldCore !== oldValue && sentence.includes(oldCore)) {
    const replacement = newValue.endsWith('.') ? trimTrailingPeriods(newValue) : newValue;
    const replaced = sentence.split(oldCore).join(replacement);
    if (replaced !== sentence) return replaced;
  }
  if (
    hint !== undefined &&
    hint.oldToken.length > 0 &&
    hint.oldToken !== hint.newToken &&
    sentence.includes(hint.oldToken)
  ) {
    const at = sentence.indexOf(hint.oldToken);
    const replaced = `${sentence.slice(0, at)}${hint.newToken}${sentence.slice(at + hint.oldToken.length)}`;
    if (replaced !== sentence) return replaced;
  }
  const base = trimTrailingPeriods(sentence);
  return `${base} (${newValue}).`;
}

// ---------------------------------------------------------------------------
// Entity swap helpers
// ---------------------------------------------------------------------------

const ENTITY_SLOT_NAMES: ReadonlySet<string> = new Set([
  'holder',
  'institution',
  'parties',
  'name',
  'constituency',
  'birthplace',
  'nationality'
]);

function splitEntityParts(value: string): { parts: string[]; separator: ' -> ' | ', ' | null } {
  const trimmed = value.trim();
  if (trimmed.includes(' -> ')) {
    const parts = trimmed
      .split(' -> ')
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
    if (parts.length >= 2) return { parts, separator: ' -> ' };
  }
  if (trimmed.includes(', ')) {
    const parts = trimmed
      .split(', ')
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
    if (parts.length >= 2) return { parts, separator: ', ' };
  }
  return { parts: [trimmed], separator: null };
}

// ---------------------------------------------------------------------------
// Date shift helpers
// ---------------------------------------------------------------------------

type ParsedDateValue =
  | { kind: 'day'; year: number; month: number; day: number }
  | { kind: 'month'; year: number; month: number }
  | { kind: 'year'; year: number };

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysInMonth(year: number, month: number): number {
  switch (month) {
    case 2:
      return isLeapYear(year) ? 29 : 28;
    case 4:
    case 6:
    case 9:
    case 11:
      return 30;
    default:
      return 31;
  }
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function pad4(value: number): string {
  return String(value).padStart(4, '0');
}

function parseDateSlotValue(raw: string): ParsedDateValue | null {
  const value = raw.trim();
  const dayMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (dayMatch !== null) {
    const year = Number.parseInt(dayMatch[1]!, 10);
    const month = Number.parseInt(dayMatch[2]!, 10);
    const day = Number.parseInt(dayMatch[3]!, 10);
    if (month < 1 || month > 12) return null;
    if (day < 1 || day > daysInMonth(year, month)) return null;
    return { kind: 'day', year, month, day };
  }
  const monthMatch = /^(\d{4})-(\d{2})$/.exec(value);
  if (monthMatch !== null) {
    const year = Number.parseInt(monthMatch[1]!, 10);
    const month = Number.parseInt(monthMatch[2]!, 10);
    if (month < 1 || month > 12) return null;
    return { kind: 'month', year, month };
  }
  const yearMatch = /^(\d{4})$/.exec(value);
  if (yearMatch !== null) {
    return { kind: 'year', year: Number.parseInt(yearMatch[1]!, 10) };
  }
  return null;
}

function shiftDateMonth(parsed: ParsedDateValue): string | null {
  if (parsed.kind === 'year') return null;
  const month = parsed.month === 12 ? 1 : parsed.month + 1;
  const year = parsed.month === 12 ? parsed.year + 1 : parsed.year;
  if (year > 9999) return null;
  if (parsed.kind === 'month') return `${pad4(year)}-${pad2(month)}`;
  const day = Math.min(parsed.day, daysInMonth(year, month));
  return `${pad4(year)}-${pad2(month)}-${pad2(day)}`;
}

function shiftDateYear(parsed: ParsedDateValue): string | null {
  const year = parsed.year + 1;
  if (year > 9999) return null;
  if (parsed.kind === 'year') return pad4(year);
  if (parsed.kind === 'month') return `${pad4(year)}-${pad2(parsed.month)}`;
  const day = Math.min(parsed.day, daysInMonth(year, parsed.month));
  return `${pad4(year)}-${pad2(parsed.month)}-${pad2(day)}`;
}

const DATE_SLOT_NAMES: ReadonlySet<string> = new Set([
  'start',
  'end',
  'date',
  'birth',
  'death',
  'year'
]);

function isDateSlotName(slotName: string): boolean {
  const lower = slotName.toLowerCase();
  return DATE_SLOT_NAMES.has(lower) || lower.includes('date');
}

function isDateLikeSlot(slot: AlignmentSlot): boolean {
  if (isDateSlotName(slot.slot)) return true;
  const value = slot.value.trim();
  return /^\d{4}-\d{2}(?:-\d{2})?$/.test(value);
}

// ---------------------------------------------------------------------------
// Role and number helpers
// ---------------------------------------------------------------------------

const ROLE_SLOT_NAMES: ReadonlySet<string> = new Set([
  'role',
  'predicate',
  'category',
  'kind',
  'status',
  'subtype'
]);

const ROLE_FALLBACK_POOL: readonly string[] = ['other', 'alternate', 'general', 'unspecified'];

interface ParsedNumericValue {
  sign: '+' | '-' | '';
  prefix: string;
  numberText: string;
  suffix: string;
  amount: number;
  hasCommas: boolean;
}

const NUMERIC_VALUE_PATTERN = /^([+-]?)([$€£¥]|[A-Z]{3}\s+)?(\d+(?:,\d{3})*(?:\.\d+)?)(%?)$/;

function parseNumericSlotValue(raw: string): ParsedNumericValue | null {
  const value = raw.trim();
  const match = NUMERIC_VALUE_PATTERN.exec(value);
  if (match === null) return null;
  const sign = (match[1] ?? '') as '+' | '-' | '';
  const prefix = match[2] ?? '';
  const numberText = match[3] ?? '';
  const suffix = match[4] ?? '';
  const amount = Number(numberText.replace(/,/g, ''));
  if (!Number.isFinite(amount)) return null;
  return {
    sign,
    prefix,
    numberText,
    suffix,
    amount,
    hasCommas: numberText.includes(',')
  };
}

function formatNumericAmount(amount: number, hasCommas: boolean): string {
  let text: string;
  if (!Number.isFinite(amount)) {
    text = '0';
  } else if (Math.abs(amount) >= 1e21) {
    text = amount.toFixed(0);
  } else {
    text = String(Number(amount.toPrecision(12)));
  }
  if (text.includes('e') || text.includes('E')) text = amount.toFixed(0);
  if (!hasCommas) return text;
  const [integerPartRaw, fractionPart] = text.split('.');
  const integerPart = integerPartRaw ?? '0';
  const grouped = integerPart.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return fractionPart !== undefined ? `${grouped}.${fractionPart}` : grouped;
}

function formatMutatedNumber(
  parsed: ParsedNumericValue,
  newAmount: number,
  newSign: '+' | '-' | ''
): string {
  return `${newSign}${parsed.prefix}${formatNumericAmount(newAmount, parsed.hasCommas)}${parsed.suffix}`;
}

function magnitudeFlipNumber(parsed: ParsedNumericValue): string | null {
  let newAmount = parsed.amount === 0 ? 1 : Number((parsed.amount * 10).toPrecision(12));
  if (!Number.isFinite(newAmount) || newAmount === parsed.amount) newAmount = parsed.amount + 1;
  if (newAmount === parsed.amount) return null;
  const candidate = formatMutatedNumber(parsed, newAmount, parsed.sign);
  return candidate.length > 0 && candidate !== parsed.numberText ? candidate : null;
}

function signFlipNumber(parsed: ParsedNumericValue): string | null {
  const hasSign = parsed.sign === '+' || parsed.sign === '-';
  if (!hasSign && parsed.suffix !== '%') return null;
  const newSign: '+' | '-' | '' = parsed.sign === '+' ? '-' : parsed.sign === '-' ? '' : '-';
  const newAmount = parsed.amount === 0 ? 1 : parsed.amount;
  const candidate = formatMutatedNumber(parsed, newAmount, newSign);
  return candidate.length > 0 ? candidate : null;
}

// ---------------------------------------------------------------------------
// Negation and hedge helpers
// ---------------------------------------------------------------------------

const NEGATION_PATTERN =
  /\b(?:not|never|no|none|neither|nor|without|cannot|can't|won't|isn't|aren't|wasn't|weren't|doesn't|didn't|don't|hasn't|haven't|hadn't|wouldn't|couldn't|shouldn't|mustn't)\b/i;

const CONTRACTION_NEGATIONS: readonly (readonly [RegExp, string])[] = [
  [/\bcan't\b/gi, 'can'],
  [/\bwon't\b/gi, 'will'],
  [/\bisn't\b/gi, 'is'],
  [/\baren't\b/gi, 'are'],
  [/\bwasn't\b/gi, 'was'],
  [/\bweren't\b/gi, 'were'],
  [/\bdoesn't\b/gi, 'does'],
  [/\bdon't\b/gi, 'do'],
  [/\bdidn't\b/gi, 'did'],
  [/\bhasn't\b/gi, 'has'],
  [/\bhaven't\b/gi, 'have'],
  [/\bhadn't\b/gi, 'had'],
  [/\bwouldn't\b/gi, 'would'],
  [/\bcouldn't\b/gi, 'could'],
  [/\bshouldn't\b/gi, 'should'],
  [/\bmustn't\b/gi, 'must'],
  [/\bcannot\b/gi, 'can']
];

function hasNegation(text: string): boolean {
  return NEGATION_PATTERN.test(text);
}

function cleanSpacing(text: string): string {
  return text
    .replace(/\s+/g, ' ')
    .replace(/\s+([,.;:!?])/g, '$1')
    .replace(/([,;:])(?=[.!?])/g, '')
    .trim();
}

function removeNegationText(text: string): string {
  let out = text;
  for (const [pattern, replacement] of CONTRACTION_NEGATIONS) {
    out = out.replace(pattern, replacement);
  }
  out = out.replace(/\bnot\s+the\s+case\s+that\s+/gi, '');
  out = out.replace(/\bnot\s+/gi, '');
  out = out.replace(/\bnever\s+/gi, '');
  out = out.replace(/\bno\s+/gi, '');
  out = out.replace(/\bwithout\s+/gi, '');
  return cleanSpacing(out);
}

function addNegationToSentence(sentence: string): string {
  const aux = /\b(is|are|was|were|has|have|had|does|did|do|will|would|can|could|should|must)\b/i.exec(
    sentence
  );
  if (aux !== null) {
    const end = aux.index + aux[0].length;
    return `${sentence.slice(0, end)} not${sentence.slice(end)}`;
  }
  const label = /^([^:]{1,60}):\s*(.+)$/.exec(sentence);
  if (label !== null) {
    return `${label[1] ?? ''}: It is not the case that ${label[2] ?? ''}`;
  }
  const trimmed = sentence.trim();
  if (trimmed.length === 0) return 'It is not the case that this claim holds.';
  return `It is not the case that ${trimmed.charAt(0).toLowerCase()}${trimmed.slice(1)}`;
}

function toggleNegationValue(value: string): string | null {
  if (value === 'true') return 'false';
  if (value === 'false') return 'true';
  if (hasNegation(value)) {
    const removed = removeNegationText(value);
    if (removed.length > 0 && removed !== value) return removed;
    if (removed.length === 0) {
      if (value.trim().toLowerCase() === 'no') return 'yes';
      return `affirmed ${value}`;
    }
    return `not ${value}`;
  }
  const candidate = `not ${value}`;
  return candidate === value ? null : candidate;
}

function buildEventNegationMutation(
  slot: AlignmentSlot
): { newValue: string; newSentence: string } | null {
  const original = slot.value;
  if (original.trim().length === 0) return null;
  if (
    slot.slot === 'acting' ||
    ((original === 'true' || original === 'false') && /\bacting\b/i.test(slot.sentence))
  ) {
    const newValue = original === 'true' ? 'false' : 'true';
    let newSentence = hasNegation(slot.sentence)
      ? removeNegationText(slot.sentence)
      : addNegationToSentence(slot.sentence);
    if (newSentence.length === 0 || newSentence === slot.sentence) {
      newSentence = replaceValueInSentence(slot.sentence, original, newValue);
    }
    if (newSentence === slot.sentence) {
      newSentence = `${trimTrailingPeriods(slot.sentence)} (not acting).`;
    }
    if (newSentence === slot.sentence) return null;
    return { newValue, newSentence };
  }
  const newValue = toggleNegationValue(original);
  if (newValue === null || newValue.length === 0 || newValue === original) return null;
  let newSentence: string;
  if (hasNegation(slot.sentence)) {
    newSentence = removeNegationText(slot.sentence);
    if (newSentence.length === 0 || newSentence === slot.sentence) {
      if (slot.sentence.includes(original)) {
        newSentence = slot.sentence.split(original).join(newValue);
      } else {
        newSentence = `${trimTrailingPeriods(slot.sentence)} (${trimTrailingPeriods(newValue)}).`;
      }
    }
  } else if (slot.sentence.includes(original)) {
    newSentence = slot.sentence.split(original).join(newValue);
  } else {
    const oldCore = trimTrailingPeriods(original);
    if (oldCore.length > 0 && slot.sentence.includes(oldCore)) {
      const replacement = newValue.endsWith('.') ? trimTrailingPeriods(newValue) : newValue;
      newSentence = slot.sentence.split(oldCore).join(replacement);
    } else {
      newSentence = addNegationToSentence(slot.sentence);
    }
  }
  if (newSentence.trim().length === 0 || newSentence === slot.sentence) {
    newSentence = `${trimTrailingPeriods(slot.sentence)} (not: ${trimTrailingPeriods(newValue)}).`;
  }
  if (newSentence === slot.sentence) return null;
  return { newValue, newSentence };
}

const HEDGE_PATTERNS: readonly RegExp[] = [
  /(?:\s*,\s*)?\ba circulating account holds that\s+/gi,
  /(?:\s*,\s*)?\ba circulating accusation that\s+/gi,
  /(?:\s*,\s*)?\baccording to [^,.;]+[,;:]?\s*/gi,
  /(?:\s*,\s*)?\breported to have\s+/gi,
  /(?:\s*,\s*)?\breported to\s+/gi,
  /(?:\s*,\s*)?\bclaimed to\s+/gi,
  /(?:\s*,\s*)?\bestimated (?:at|to be|to)\s+/gi,
  /(?:\s*,\s*)?\breportedly\b[,]?\s*/gi,
  /(?:\s*,\s*)?\ballegedly\b[,]?\s*/gi,
  /(?:\s*,\s*)?\bpurportedly\b[,]?\s*/gi,
  /(?:\s*,\s*)?\bostensibly\b[,]?\s*/gi,
  /(?:\s*,\s*)?\bsupposedly\b[,]?\s*/gi,
  /(?:\s*,\s*)?\bapparently\b[,]?\s*/gi,
  /(?:\s*,\s*)?\binformally\b[,]?\s*/gi,
  /(?:\s*,\s*)?\broughly\b[,]?\s*/gi,
  /(?:\s*,\s*)?\bapproximately\b[,]?\s*/gi,
  /(?:\s*,\s*)?\bestimated\b[,]?\s*/gi,
  /(?:\s*,\s*)?\bnearly\b[,]?\s*/gi,
  /(?:\s*,\s*)?\babout\s+/gi
];

function stripHedgeText(text: string): string | null {
  if (text.trim().length === 0) return null;
  let out = text;
  let changed = false;
  for (const pattern of HEDGE_PATTERNS) {
    const before = out;
    out = out.replace(pattern, '');
    if (out !== before) changed = true;
  }
  if (!changed) return null;
  out = out
    .replace(/\s+,/g, ',')
    .replace(/,\s*,/g, ',')
    .replace(/\s+/g, ' ')
    .replace(/\s+([,.;:!?])/g, '$1')
    .trim();
  out = out.replace(/^[,;.:]\s*/, '');
  if (out.length === 0) return null;
  const originalFirst = text.trim().charAt(0);
  const outFirst = out.charAt(0);
  if (
    originalFirst === originalFirst.toUpperCase() &&
    originalFirst !== originalFirst.toLowerCase() &&
    outFirst === outFirst.toLowerCase()
  ) {
    out = `${outFirst.toUpperCase()}${out.slice(1)}`;
  }
  if (out === text) return null;
  return out;
}

function buildAttributionHedgeMutation(
  slot: AlignmentSlot
): { newValue: string; newSentence: string } | null {
  if (slot.value.trim().length === 0) return null;
  const lower = slot.value.trim().toLowerCase();
  const newValue = lower === 'unattributed' ? 'bare assertion' : 'unattributed';
  let newSentence = 'The claim is stated as fact without attribution.';
  if (newSentence === slot.sentence) {
    newSentence = 'The claim is presented as an unattributed factual assertion.';
  }
  if (newSentence === slot.sentence) {
    newSentence = `${trimTrailingPeriods(slot.sentence)} (unattributed).`;
  }
  if (newSentence === slot.sentence) return null;
  return { newValue, newSentence };
}

function buildHedgeMutation(
  slot: AlignmentSlot
): { newValue: string; newSentence: string } | null {
  if (slot.slot === 'attribution') return buildAttributionHedgeMutation(slot);
  const strippedValue = stripHedgeText(slot.value);
  if (strippedValue !== null && strippedValue !== slot.value) {
    let newSentence = replaceValueInSentence(slot.sentence, slot.value, strippedValue);
    if (newSentence === slot.sentence) {
      newSentence = stripHedgeText(slot.sentence) ?? `${trimTrailingPeriods(slot.sentence)} (${strippedValue}).`;
    }
    if (newSentence !== slot.sentence) {
      return { newValue: strippedValue, newSentence };
    }
  }
  const strippedSentence = stripHedgeText(slot.sentence);
  if (strippedSentence !== null && strippedSentence !== slot.sentence) {
    let newValue = strippedSentence;
    if (newValue === slot.value) newValue = `${strippedSentence} (unhedged)`;
    return { newValue, newSentence: strippedSentence };
  }
  return null;
}

const EVENT_NEGATION_SLOT_NAMES: ReadonlySet<string> = new Set([
  'claim',
  'description',
  'title',
  'assessment',
  'role',
  'predicate',
  'acting'
]);

// ---------------------------------------------------------------------------
// Suite generation
// ---------------------------------------------------------------------------

interface PreparedPair {
  pair: PerturbationBasePair;
  slots: AlignmentSlot[];
}

interface CaseTemplate {
  pair: PerturbationBasePair;
  baseSlots: AlignmentSlot[];
  slotIndex: number;
  mutationType: PerturbationFamily;
  mutationSubtype: PerturbationSubtype;
  expectedVerdict: AlignmentVerdict;
  expectedSlotVerdict: AlignmentVerdict;
  originalValue: string;
  mutatedValue: string;
  originalSentence: string;
  mutatedSentence: string;
  mutatedSlot: AlignmentSlot;
}

interface MakeTemplateInput {
  pair: PerturbationBasePair;
  baseSlots: AlignmentSlot[];
  slotIndex: number;
  mutationType: PerturbationFamily;
  mutationSubtype: PerturbationSubtype;
  newValue: string;
  expectedVerdict: AlignmentVerdict;
  expectedSlotVerdict: AlignmentVerdict;
  sentenceHint?: { oldToken: string; newToken: string };
  mutatedSentenceOverride?: string;
}

function makeCaseTemplate(input: MakeTemplateInput): CaseTemplate | null {
  const slot = input.baseSlots[input.slotIndex];
  if (slot === undefined) return null;
  if (input.newValue.length === 0 || input.newValue === slot.value) return null;
  const originalSentence = slot.sentence;
  let mutatedSentence =
    input.mutatedSentenceOverride !== undefined
      ? input.mutatedSentenceOverride
      : replaceValueInSentence(originalSentence, slot.value, input.newValue, input.sentenceHint);
  if (mutatedSentence.length === 0 || mutatedSentence === originalSentence) {
    mutatedSentence = replaceValueInSentence(
      originalSentence,
      slot.value,
      input.newValue,
      input.sentenceHint
    );
  }
  if (mutatedSentence.length === 0 || mutatedSentence === originalSentence) {
    mutatedSentence = `${trimTrailingPeriods(originalSentence)} (${input.newValue}).`;
  }
  if (mutatedSentence === originalSentence) return null;
  return {
    pair: input.pair,
    baseSlots: input.baseSlots,
    slotIndex: input.slotIndex,
    mutationType: input.mutationType,
    mutationSubtype: input.mutationSubtype,
    expectedVerdict: input.expectedVerdict,
    expectedSlotVerdict: input.expectedSlotVerdict,
    originalValue: slot.value,
    mutatedValue: input.newValue,
    originalSentence,
    mutatedSentence,
    mutatedSlot: { slot: slot.slot, sentence: mutatedSentence, value: input.newValue }
  };
}

function buildGenericTemplates(
  prepared: readonly PreparedPair[],
  mutationType: PerturbationFamily,
  mutationSubtype: PerturbationSubtype
): CaseTemplate[] {
  const out: CaseTemplate[] = [];
  const expectedVerdict: AlignmentVerdict =
    mutationSubtype === 'hedge-drop' ? 'partly' : 'contradicted';
  for (const item of prepared) {
    if (item.slots.length === 0) continue;
    const slotIndex = 0;
    const slot = item.slots[slotIndex]!;
    const oldValue = slot.value.length > 0 ? slot.value : slot.sentence;
    let newValue = `${oldValue} (${mutationSubtype === 'hedge-drop' ? 'asserted' : 'altered'})`;
    let mutatedSentenceOverride: string | undefined;
    if (mutationType === 'negation-or-hedge-drop' && mutationSubtype === 'event-negation') {
      const negated = buildEventNegationMutation(slot);
      if (negated !== null) {
        newValue = negated.newValue;
        mutatedSentenceOverride = negated.newSentence;
      } else {
        newValue = oldValue.startsWith('not ') ? oldValue.slice(4) : `not ${oldValue}`;
        if (newValue === oldValue || newValue.length === 0) newValue = `${oldValue} (negated)`;
      }
    }
    if (newValue === slot.value) newValue = `${slot.value} (${mutationSubtype})`;
    const template = makeCaseTemplate({
      pair: item.pair,
      baseSlots: item.slots,
      slotIndex,
      mutationType,
      mutationSubtype,
      newValue,
      expectedVerdict,
      expectedSlotVerdict: expectedVerdict,
      ...(mutatedSentenceOverride !== undefined ? { mutatedSentenceOverride } : {})
    });
    if (template !== null) out.push(template);
  }
  return out;
}

function familyCasePrefix(mutationType: PerturbationMutationType): string {
  switch (mutationType) {
    case 'entity-swap':
      return 'ent';
    case 'date-shift':
      return 'dat';
    case 'role-or-number-flip':
      return 'rnf';
    case 'negation-or-hedge-drop':
      return 'nhd';
    default:
      return 'ctl';
  }
}

function buildMutationCaseRecord(
  template: CaseTemplate,
  index: number,
  seed: string,
  datasetHash: string
): Omit<PerturbationCase, 'suiteHash'> {
  const pair = template.pair;
  const baseSlots = template.baseSlots.map(cloneSlot);
  const slots = baseSlots.map(cloneSlot);
  slots[template.slotIndex] = cloneSlot(template.mutatedSlot);
  const prefix = familyCasePrefix(template.mutationType);
  const caseHash = sha256HexUtf8(
    stableStringify([
      template.mutationType,
      template.mutationSubtype,
      pair.recordKind,
      pair.recordId,
      pair.sourceId,
      pair.captureHash,
      index,
      template.slotIndex,
      template.mutatedSlot.slot,
      template.originalValue,
      template.mutatedValue,
      template.originalSentence,
      template.mutatedSentence
    ])
  ).slice(0, 8);
  const caseId = `pc-${prefix}-${String(index).padStart(5, '0')}-${caseHash}`;
  const record: Omit<PerturbationCase, 'suiteHash'> = {
    schemaVersion: PERTURBATION_SCHEMA_VERSION,
    caseId,
    seed,
    datasetHash,
    index,
    isControl: false,
    mutationType: template.mutationType,
    mutationSubtype: template.mutationSubtype,
    record: { kind: pair.recordKind, id: pair.recordId },
    sourceId: pair.sourceId,
    captureHash: pair.captureHash,
    captureText: pair.captureText,
    ...(pair.span !== undefined ? { span: cloneSpan(pair.span) } : {}),
    slots,
    baseSlots,
    mutatedSlot: template.mutatedSlot.slot,
    mutatedSlotIndex: template.slotIndex,
    originalValue: template.originalValue,
    mutatedValue: template.mutatedValue,
    originalSentence: template.originalSentence,
    mutatedSentence: template.mutatedSentence,
    expectedVerdict: template.expectedVerdict,
    expectedSlotVerdict: template.expectedSlotVerdict
  };
  return record;
}

function buildControlCaseRecord(
  pair: PerturbationBasePair,
  baseSlotsSource: readonly AlignmentSlot[],
  index: number,
  seed: string,
  datasetHash: string
): Omit<PerturbationCase, 'suiteHash'> {
  const baseSlots = baseSlotsSource.map(cloneSlot);
  const slots = baseSlots.map(cloneSlot);
  const caseHash = sha256HexUtf8(
    stableStringify([
      'control',
      pair.recordKind,
      pair.recordId,
      pair.sourceId,
      pair.captureHash,
      index
    ])
  ).slice(0, 8);
  const caseId = `pc-ctl-${String(index).padStart(5, '0')}-${caseHash}`;
  const record: Omit<PerturbationCase, 'suiteHash'> = {
    schemaVersion: PERTURBATION_SCHEMA_VERSION,
    caseId,
    seed,
    datasetHash,
    index,
    isControl: true,
    mutationType: 'control',
    mutationSubtype: 'control',
    record: { kind: pair.recordKind, id: pair.recordId },
    sourceId: pair.sourceId,
    captureHash: pair.captureHash,
    captureText: pair.captureText,
    ...(pair.span !== undefined ? { span: cloneSpan(pair.span) } : {}),
    slots,
    baseSlots,
    mutatedSlot: null,
    mutatedSlotIndex: null,
    originalValue: null,
    mutatedValue: null,
    originalSentence: null,
    mutatedSentence: null,
    expectedVerdict: 'supported',
    expectedSlotVerdict: 'supported'
  };
  return record;
}

function slotsEqual(a: AlignmentSlot, b: AlignmentSlot): boolean {
  return a.slot === b.slot && a.sentence === b.sentence && a.value === b.value;
}

function assertSingleSlotMutation(testCase: Omit<PerturbationCase, 'suiteHash'>): void {
  if (testCase.slots.length !== testCase.baseSlots.length) {
    throw new Error(`perturbation case ${testCase.caseId} changed the number of slots`);
  }
  if (testCase.isControl) {
    if (testCase.mutationType !== 'control' || testCase.mutationSubtype !== 'control') {
      throw new Error(`perturbation control case ${testCase.caseId} has an invalid mutation type`);
    }
    for (let index = 0; index < testCase.slots.length; index++) {
      if (!slotsEqual(testCase.slots[index]!, testCase.baseSlots[index]!)) {
        throw new Error(`perturbation control case ${testCase.caseId} altered a slot`);
      }
    }
    if (
      testCase.mutatedSlot !== null ||
      testCase.mutatedSlotIndex !== null ||
      testCase.originalValue !== null ||
      testCase.mutatedValue !== null ||
      testCase.originalSentence !== null ||
      testCase.mutatedSentence !== null
    ) {
      throw new Error(`perturbation control case ${testCase.caseId} carries mutation fields`);
    }
    return;
  }
  if (testCase.mutationType === 'control' || testCase.mutationSubtype === 'control') {
    throw new Error(`perturbation mutation case ${testCase.caseId} has control metadata`);
  }
  let diffIndex = -1;
  for (let index = 0; index < testCase.slots.length; index++) {
    const current = testCase.slots[index]!;
    const base = testCase.baseSlots[index]!;
    if (!slotsEqual(current, base)) {
      if (diffIndex !== -1) {
        throw new Error(`perturbation case ${testCase.caseId} mutated more than one slot`);
      }
      diffIndex = index;
    }
  }
  if (diffIndex === -1 || diffIndex !== testCase.mutatedSlotIndex) {
    throw new Error(`perturbation case ${testCase.caseId} does not match its single mutated slot`);
  }
  const mutated = testCase.slots[diffIndex]!;
  const base = testCase.baseSlots[diffIndex]!;
  if (mutated.slot !== base.slot || mutated.slot !== testCase.mutatedSlot) {
    throw new Error(`perturbation case ${testCase.caseId} changed a slot name`);
  }
  if (
    testCase.originalValue === null ||
    testCase.mutatedValue === null ||
    testCase.originalSentence === null ||
    testCase.mutatedSentence === null
  ) {
    throw new Error(`perturbation case ${testCase.caseId} is missing mutation metadata`);
  }
  if (testCase.originalValue === testCase.mutatedValue) {
    throw new Error(`perturbation case ${testCase.caseId} kept the original value`);
  }
  if (testCase.originalSentence === testCase.mutatedSentence) {
    throw new Error(`perturbation case ${testCase.caseId} kept the original sentence`);
  }
  if (testCase.mutatedValue !== mutated.value || testCase.mutatedSentence !== mutated.sentence) {
    throw new Error(`perturbation case ${testCase.caseId} mutation metadata disagrees with slots`);
  }
  if (testCase.originalValue !== base.value || testCase.originalSentence !== base.sentence) {
    throw new Error(`perturbation case ${testCase.caseId} original metadata disagrees with baseSlots`);
  }
}

function normalizeDatasetHash(provided: string | undefined, fallback: string): string {
  if (provided === undefined) return fallback;
  if (/^[0-9a-f]{64}$/.test(provided)) return provided;
  return sha256HexUtf8(provided);
}

export function generatePerturbationSuite(
  opts: GeneratePerturbationSuiteOptions
): PerturbationSuite {
  const targetCount = normalizeCount(opts.targetCount, DEFAULT_PERTURBATION_COUNT);
  const includeControlsFlag = opts.includeControls === true;
  const { seedString, rngSeed } = normalizeSeed(opts.seed);
  const rng = mulberry32(rngSeed);

  const sortedPairs = [...opts.basePairs].sort(
    (a, b) =>
      compareStrings(a.recordKind, b.recordKind) ||
      compareStrings(a.recordId, b.recordId) ||
      compareStrings(a.sourceId, b.sourceId) ||
      compareStrings(a.captureHash, b.captureHash)
  );

  const controlCount =
    includeControlsFlag
      ? opts.controlCount !== undefined
        ? normalizeCount(opts.controlCount, 0)
        : Math.min(50, sortedPairs.length)
      : 0;

  if (sortedPairs.length === 0 && (targetCount > 0 || controlCount > 0)) {
    throw new Error('perturbation suite requires at least one base pair');
  }

  const fallbackDatasetHash = sha256HexUtf8(
    stableStringify(
      sortedPairs.map((pair) => [
        pair.recordKind,
        pair.recordId,
        pair.sourceId,
        pair.captureHash
      ])
    )
  );
  const datasetHash = normalizeDatasetHash(opts.datasetHash, fallbackDatasetHash);

  const decomposer = opts.slotDecomposer ?? defaultSlotsForKind;
  const prepared: PreparedPair[] = sortedPairs.map((pair) => {
    const rawSlots =
      pair.slots !== undefined && pair.slots.length > 0
        ? pair.slots
        : decomposer(pair.recordKind, pair.record);
    const slots: AlignmentSlot[] = Array.isArray(rawSlots)
      ? rawSlots.map((slot) => cloneSlot(slot))
      : [];
    return { pair, slots };
  });

  // First pass: gather corpus entity and role pools deterministically.
  const entityPoolsBySlot = new Map<string, Set<string>>();
  const allEntityPoolSet = new Set<string>();
  const rolePoolsBySlot = new Map<string, Set<string>>();
  for (const item of prepared) {
    for (const slot of item.slots) {
      if (ENTITY_SLOT_NAMES.has(slot.slot)) {
        const { parts } = splitEntityParts(slot.value);
        let slotPool = entityPoolsBySlot.get(slot.slot);
        if (slotPool === undefined) {
          slotPool = new Set<string>();
          entityPoolsBySlot.set(slot.slot, slotPool);
        }
        for (const rawPart of parts) {
          const part = rawPart.trim();
          if (part.length === 0) continue;
          slotPool.add(part);
          allEntityPoolSet.add(part);
        }
      }
      if (ROLE_SLOT_NAMES.has(slot.slot)) {
        const trimmed = slot.value.trim();
        if (trimmed.length > 0) {
          let rolePool = rolePoolsBySlot.get(slot.slot);
          if (rolePool === undefined) {
            rolePool = new Set<string>();
            rolePoolsBySlot.set(slot.slot, rolePool);
          }
          rolePool.add(trimmed);
        }
      }
    }
  }
  const entityPoolsBySlotSorted = new Map<string, string[]>();
  for (const [slotName, pool] of entityPoolsBySlot) {
    entityPoolsBySlotSorted.set(slotName, [...pool].sort(compareStrings));
  }
  const allEntityPool = [...allEntityPoolSet].sort(compareStrings);
  const rolePoolsBySlotSorted = new Map<string, string[]>();
  for (const [slotName, pool] of rolePoolsBySlot) {
    rolePoolsBySlotSorted.set(slotName, [...pool].sort(compareStrings));
  }

  const cursors = new Map<string, number>();
  const selectAlternate = (
    key: string,
    candidates: readonly string[],
    excluded: readonly string[]
  ): string | null => {
    const excludedSet = new Set(excluded);
    let choices = candidates.filter(
      (candidate) => candidate.trim().length > 0 && !excludedSet.has(candidate)
    );
    if (choices.length === 0) {
      choices = candidates.filter(
        (candidate) => candidate.trim().length > 0 && candidate !== excluded[0]
      );
    }
    if (choices.length === 0) return null;
    const cursor = cursors.get(key) ?? 0;
    cursors.set(key, cursor + 1);
    return choices[cursor % choices.length]!;
  };

  interface FamilyPools {
    entity: CaseTemplate[];
    dateMonth: CaseTemplate[];
    dateYear: CaseTemplate[];
    role: CaseTemplate[];
    numberFlip: CaseTemplate[];
    numberSign: CaseTemplate[];
    eventNegation: CaseTemplate[];
    hedgeDrop: CaseTemplate[];
  }
  const pools: FamilyPools = {
    entity: [],
    dateMonth: [],
    dateYear: [],
    role: [],
    numberFlip: [],
    numberSign: [],
    eventNegation: [],
    hedgeDrop: []
  };

  // Second pass: build one template per eligible slot occurrence.
  for (const item of prepared) {
    const baseSlots = item.slots;
    for (let slotIndex = 0; slotIndex < baseSlots.length; slotIndex++) {
      const slot = baseSlots[slotIndex]!;

      if (ENTITY_SLOT_NAMES.has(slot.slot)) {
        const entityInfo = splitEntityParts(slot.value);
        const currentParts = entityInfo.parts;
        if (currentParts.length > 0 && currentParts[0]!.length > 0) {
          const sameSlotPool = entityPoolsBySlotSorted.get(slot.slot) ?? [];
          let alternate = selectAlternate(
            `entity:${slot.slot}`,
            sameSlotPool,
            currentParts
          );
          if (alternate === null) {
            alternate = selectAlternate('entity:all', allEntityPool, currentParts);
          }
          if (alternate !== null) {
            const replacedParty = currentParts[0]!;
            const nextParts = [...currentParts];
            nextParts[0] = alternate;
            const joined = entityInfo.separator !== null ? nextParts.join(entityInfo.separator) : alternate;
            if (joined !== slot.value) {
              const template = makeCaseTemplate({
                pair: item.pair,
                baseSlots,
                slotIndex,
                mutationType: 'entity-swap',
                mutationSubtype: 'entity-swap',
                newValue: joined,
                expectedVerdict: 'contradicted',
                expectedSlotVerdict: 'contradicted',
                ...(currentParts.length > 1
                  ? { sentenceHint: { oldToken: replacedParty, newToken: alternate } }
                  : {})
              });
              if (template !== null) pools.entity.push(template);
            }
          }
        }
      }

      if (isDateLikeSlot(slot)) {
        const parsed = parseDateSlotValue(slot.value);
        if (parsed !== null) {
          if (parsed.kind !== 'year') {
            const shifted = shiftDateMonth(parsed);
            if (shifted !== null && shifted !== slot.value) {
              const template = makeCaseTemplate({
                pair: item.pair,
                baseSlots,
                slotIndex,
                mutationType: 'date-shift',
                mutationSubtype: 'date-shift-month',
                newValue: shifted,
                expectedVerdict: 'contradicted',
                expectedSlotVerdict: 'contradicted'
              });
              if (template !== null) pools.dateMonth.push(template);
            }
          }
          const shiftedYear = shiftDateYear(parsed);
          if (shiftedYear !== null && shiftedYear !== slot.value) {
            const template = makeCaseTemplate({
              pair: item.pair,
              baseSlots,
              slotIndex,
              mutationType: 'date-shift',
              mutationSubtype: 'date-shift-year',
              newValue: shiftedYear,
              expectedVerdict: 'contradicted',
              expectedSlotVerdict: 'contradicted'
            });
            if (template !== null) pools.dateYear.push(template);
          }
        }
      }

      if (ROLE_SLOT_NAMES.has(slot.slot)) {
        const rolePool = rolePoolsBySlotSorted.get(slot.slot) ?? [];
        let alternate = selectAlternate(`role:${slot.slot}`, rolePool, [slot.value]);
        if (alternate === null) {
          alternate = selectAlternate(
            `role-fallback:${slot.slot}`,
            ROLE_FALLBACK_POOL,
            [slot.value]
          );
        }
        if (alternate !== null && alternate !== slot.value) {
          const template = makeCaseTemplate({
            pair: item.pair,
            baseSlots,
            slotIndex,
            mutationType: 'role-or-number-flip',
            mutationSubtype: 'role-alter',
            newValue: alternate,
            expectedVerdict: 'contradicted',
            expectedSlotVerdict: 'contradicted'
          });
          if (template !== null) pools.role.push(template);
        }
      }

      if (!isDateSlotName(slot.slot) && !isDateLikeSlot(slot)) {
        const parsedNumber = parseNumericSlotValue(slot.value);
        if (parsedNumber !== null) {
          const flipped = magnitudeFlipNumber(parsedNumber);
          if (flipped !== null && flipped !== slot.value) {
            const template = makeCaseTemplate({
              pair: item.pair,
              baseSlots,
              slotIndex,
              mutationType: 'role-or-number-flip',
              mutationSubtype: 'number-flip',
              newValue: flipped,
              expectedVerdict: 'contradicted',
              expectedSlotVerdict: 'contradicted'
            });
            if (template !== null) pools.numberFlip.push(template);
          }
          const signFlipped = signFlipNumber(parsedNumber);
          if (signFlipped !== null && signFlipped !== slot.value) {
            const template = makeCaseTemplate({
              pair: item.pair,
              baseSlots,
              slotIndex,
              mutationType: 'role-or-number-flip',
              mutationSubtype: 'number-sign-flip',
              newValue: signFlipped,
              expectedVerdict: 'contradicted',
              expectedSlotVerdict: 'contradicted'
            });
            if (template !== null) pools.numberSign.push(template);
          }
        }
      }

      if (EVENT_NEGATION_SLOT_NAMES.has(slot.slot)) {
        const negated = buildEventNegationMutation(slot);
        if (negated !== null) {
          const template = makeCaseTemplate({
            pair: item.pair,
            baseSlots,
            slotIndex,
            mutationType: 'negation-or-hedge-drop',
            mutationSubtype: 'event-negation',
            newValue: negated.newValue,
            expectedVerdict: 'contradicted',
            expectedSlotVerdict: 'contradicted',
            mutatedSentenceOverride: negated.newSentence
          });
          if (template !== null) pools.eventNegation.push(template);
        }
      }

      const hedge = buildHedgeMutation(slot);
      if (hedge !== null) {
        const expected: AlignmentVerdict = 'partly';
        const template = makeCaseTemplate({
          pair: item.pair,
          baseSlots,
          slotIndex,
          mutationType: 'negation-or-hedge-drop',
          mutationSubtype: 'hedge-drop',
          newValue: hedge.newValue,
          expectedVerdict: expected,
          expectedSlotVerdict: expected,
          mutatedSentenceOverride: hedge.newSentence
        });
        if (template !== null) pools.hedgeDrop.push(template);
      }
    }
  }

  if (pools.entity.length === 0 && targetCount > 0) {
    pools.entity = buildGenericTemplates(prepared, 'entity-swap', 'entity-swap');
  }
  if (pools.dateMonth.length === 0 && pools.dateYear.length === 0 && targetCount > 0) {
    pools.dateMonth = buildGenericTemplates(prepared, 'date-shift', 'date-shift-month');
    pools.dateYear = buildGenericTemplates(prepared, 'date-shift', 'date-shift-year');
  }
  if (
    pools.role.length === 0 &&
    pools.numberFlip.length === 0 &&
    pools.numberSign.length === 0 &&
    targetCount > 0
  ) {
    pools.role = buildGenericTemplates(prepared, 'role-or-number-flip', 'role-alter');
  }
  if (pools.eventNegation.length === 0 && pools.hedgeDrop.length === 0 && targetCount > 0) {
    pools.eventNegation = buildGenericTemplates(
      prepared,
      'negation-or-hedge-drop',
      'event-negation'
    );
  }

  if (
    targetCount > 0 &&
    (pools.entity.length === 0 ||
      (pools.dateMonth.length === 0 && pools.dateYear.length === 0) ||
      (pools.role.length === 0 &&
        pools.numberFlip.length === 0 &&
        pools.numberSign.length === 0) ||
      (pools.eventNegation.length === 0 && pools.hedgeDrop.length === 0))
  ) {
    throw new Error('perturbation suite has no mutable slots');
  }

  const samplers = {
    entity: makeCycleSampler(pools.entity, rng),
    dateMonth: makeCycleSampler(pools.dateMonth, rng),
    dateYear: makeCycleSampler(pools.dateYear, rng),
    role: makeCycleSampler(pools.role, rng),
    numberFlip: makeCycleSampler(pools.numberFlip, rng),
    numberSign: makeCycleSampler(pools.numberSign, rng),
    eventNegation: makeCycleSampler(pools.eventNegation, rng),
    hedge: makeCycleSampler(pools.hedgeDrop, rng)
  };
  const pairSampler = makeCycleSampler(prepared, rng);

  const records: Omit<PerturbationCase, 'suiteHash'>[] = [];
  const baseQuota = Math.floor(targetCount / 4);
  const remainder = targetCount % 4;
  let numberOrdinal = 0;

  for (let familyIndex = 0; familyIndex < PERTURBATION_FAMILIES.length; familyIndex++) {
    const family = PERTURBATION_FAMILIES[familyIndex]!;
    const quota = baseQuota + (familyIndex < remainder ? 1 : 0);
    for (let local = 0; local < quota; local++) {
      let template: CaseTemplate;
      if (family === 'entity-swap') {
        template = samplers.entity.next();
      } else if (family === 'date-shift') {
        const hasMonth = pools.dateMonth.length > 0;
        const hasYear = pools.dateYear.length > 0;
        const useMonth = hasMonth && hasYear ? local % 2 === 0 : hasMonth;
        template = useMonth ? samplers.dateMonth.next() : samplers.dateYear.next();
      } else if (family === 'role-or-number-flip') {
        const hasRole = pools.role.length > 0;
        const hasFlip = pools.numberFlip.length > 0;
        const hasSign = pools.numberSign.length > 0;
        const hasNumber = hasFlip || hasSign;
        const useRole = hasRole && hasNumber ? local % 2 === 0 : hasRole;
        if (useRole) {
          template = samplers.role.next();
        } else {
          const useSign = hasFlip && hasSign ? numberOrdinal % 2 === 1 : hasSign;
          numberOrdinal += 1;
          template = useSign ? samplers.numberSign.next() : samplers.numberFlip.next();
        }
      } else {
        const hasEvent = pools.eventNegation.length > 0;
        const hasHedge = pools.hedgeDrop.length > 0;
        const useEvent = hasEvent && hasHedge ? local % 2 === 0 : hasEvent;
        template = useEvent ? samplers.eventNegation.next() : samplers.hedge.next();
      }
      const caseIndex = records.length;
      const record = buildMutationCaseRecord(template, caseIndex, seedString, datasetHash);
      assertSingleSlotMutation(record);
      records.push(record);
    }
  }

  for (let controlIndex = 0; controlIndex < controlCount; controlIndex++) {
    if (prepared.length === 0) {
      throw new Error('perturbation controls require at least one base pair');
    }
    const item = pairSampler.next();
    const caseIndex = records.length;
    const record = buildControlCaseRecord(
      item.pair,
      item.slots,
      caseIndex,
      seedString,
      datasetHash
    );
    assertSingleSlotMutation(record);
    records.push(record);
  }

  const suiteHash = computeSuiteHash({
    schemaVersion: PERTURBATION_SCHEMA_VERSION,
    seed: seedString,
    datasetHash,
    targetCount,
    includeControls: includeControlsFlag,
    controlCount,
    cases: records
  });
  const cases: PerturbationCase[] = records.map((record) => ({ ...record, suiteHash }));

  const familyCounts = emptyFamilyCounts();
  const subtypeCounts = emptySubtypeCounts();
  let mutationCount = 0;
  let generatedControlCount = 0;
  for (const testCase of cases) {
    subtypeCounts[testCase.mutationSubtype] += 1;
    if (testCase.isControl) {
      generatedControlCount += 1;
    } else {
      mutationCount += 1;
      if (testCase.mutationType !== 'control') familyCounts[testCase.mutationType] += 1;
    }
  }

  return {
    schemaVersion: PERTURBATION_SCHEMA_VERSION,
    seed: seedString,
    datasetHash,
    targetCount,
    mutationCount,
    controlCount: generatedControlCount,
    familyCounts,
    subtypeCounts,
    suiteHash,
    cases
  };
}

// ---------------------------------------------------------------------------
// Benchmark execution
// ---------------------------------------------------------------------------

interface NormalizedAdapterEntry {
  adapter: DecisionAdapter;
  pricing?: AdapterBenchmarkPricing;
  modelId?: string;
  modelFamily?: string;
  locateSpan?: BenchmarkAdapterEntry['locateSpan'];
}

function normalizeAdapterEntry(entry: DecisionAdapter | BenchmarkAdapterEntry): NormalizedAdapterEntry {
  const maybeEntry = entry as BenchmarkAdapterEntry;
  if (
    maybeEntry.adapter !== undefined &&
    typeof maybeEntry.adapter === 'object' &&
    maybeEntry.adapter !== null &&
    typeof maybeEntry.adapter.id === 'string' &&
    typeof maybeEntry.adapter.evaluate === 'function'
  ) {
    return maybeEntry;
  }
  const adapter = entry as DecisionAdapter;
  if (
    typeof adapter !== 'object' ||
    adapter === null ||
    typeof adapter.id !== 'string' ||
    typeof adapter.evaluate !== 'function'
  ) {
    throw new Error('perturbation benchmark adapter must be a DecisionAdapter or BenchmarkAdapterEntry');
  }
  return { adapter };
}

function assertSuiteHashValid(suite: PerturbationSuite): void {
  const hash = typeof suite.suiteHash === 'string' ? suite.suiteHash : '';
  if (hash.length === 0) return;
  for (const testCase of suite.cases) {
    if (
      typeof testCase.suiteHash === 'string' &&
      testCase.suiteHash.length > 0 &&
      testCase.suiteHash !== hash
    ) {
      throw new Error('perturbation suite case suiteHash does not match the suite suiteHash');
    }
  }
  const strippedCases: Omit<PerturbationCase, 'suiteHash'>[] = suite.cases.map(
    ({ suiteHash: _ignored, ...rest }) => rest
  );
  const includeCandidates: readonly boolean[] =
    suite.controlCount === 0 ? [false, true] : [true];
  let matched = false;
  for (const includeControls of includeCandidates) {
    const expected = computeSuiteHash({
      schemaVersion: PERTURBATION_SCHEMA_VERSION,
      seed: suite.seed,
      datasetHash: suite.datasetHash,
      targetCount: suite.targetCount,
      includeControls,
      controlCount: suite.controlCount,
      cases: strippedCases
    });
    if (expected === hash) {
      matched = true;
      break;
    }
  }
  if (!matched) {
    throw new Error(`perturbation suite hash mismatch for suite ${hash}`);
  }
}

interface CaseEvaluationInternal {
  outcome: BenchmarkCaseOutcome;
  questions: number;
  contextChars: number;
  promptChars: number;
  evaluatedSlots: number;
  spanNotFoundSlots: number;
  latencyMs: number;
}

async function evaluateSingleCase(
  entry: NormalizedAdapterEntry,
  testCase: PerturbationCase,
  opts: { dryRun: boolean; verifySpans: boolean; nowMs: () => number }
): Promise<CaseEvaluationInternal> {
  const startMs = opts.dryRun ? 0 : opts.nowMs();
  const slots = testCase.slots;
  const slotCount = slots.length;
  const defaultSpan: CheckableAlignmentSpan | null =
    testCase.span !== undefined
      ? {
          quote: testCase.span.quote,
          startByte: testCase.span.startByte,
          endByte: testCase.span.endByte
        }
      : null;

  const spans: (CheckableAlignmentSpan | null)[] = new Array(slotCount).fill(null);
  if (!opts.dryRun && entry.locateSpan !== undefined) {
    for (let index = 0; index < slotCount; index++) {
      const slot = slots[index]!;
      const located = await entry.locateSpan(testCase, slot);
      spans[index] = located ?? null;
    }
  } else {
    for (let index = 0; index < slotCount; index++) spans[index] = defaultSpan;
  }

  const valid = new Array<boolean>(slotCount).fill(false);
  if (opts.verifySpans) {
    const checkEntries: { index: number; slot: string; span: CheckableAlignmentSpan }[] = [];
    for (let index = 0; index < slotCount; index++) {
      const span = spans[index];
      if (span !== null) {
        checkEntries.push({ index, slot: slots[index]!.slot, span });
      }
    }
    if (checkEntries.length > 0) {
      const checkResult = checkAlignmentSpan(
        { slots: checkEntries.map((item) => ({ slot: item.slot, span: item.span })) },
        testCase.captureText
      );
      if (checkResult.ok) {
        for (const item of checkEntries) valid[item.index] = true;
      } else {
        const badSlots = new Set(checkResult.issues.map((issue) => issue.slot));
        for (const item of checkEntries) {
          if (!badSlots.has(item.slot)) valid[item.index] = true;
        }
      }
    }
  } else {
    for (let index = 0; index < slotCount; index++) {
      if (spans[index] !== null) valid[index] = true;
    }
  }

  const locatedIndices: number[] = [];
  for (let index = 0; index < slotCount; index++) {
    if (valid[index]) locatedIndices.push(index);
  }
  const spanNotFoundSlots = slotCount - locatedIndices.length;
  const locatedSlots = locatedIndices.map((index) => slots[index]!);
  const judged = new Map<
    number,
    { slot: string; verdict: AlignmentVerdict }
  >();
  let questionCount = 0;
  let contextChars = 0;
  let promptChars = 0;

  if (locatedSlots.length > 0) {
    const questions = buildAlignmentQuestions(locatedSlots);
    questionCount = questions.length;
    for (const question of questions) promptChars += question.prompt.length;
    const contextText = testCase.span?.quote ?? testCase.captureText;
    contextChars = contextText.length;
    if (!opts.dryRun) {
      const raw = await entry.adapter.evaluate({ contextText, questions });
      const outcomes = parseAndValidateOutcomes(entry.adapter.id, questions, raw);
      const outcomesById = new Map<string, DecisionOutcome>();
      for (const outcome of outcomes) outcomesById.set(outcome.id, outcome);
      for (const index of locatedIndices) {
        const slot = slots[index]!;
        const questionId = `slot:${slot.slot}`;
        const outcome = outcomesById.get(questionId);
        if (outcome === undefined) {
          throw new DecisionAdapterError(
            entry.adapter.id,
            'malformed-response',
            `missing outcome for question ${questionId}`
          );
        }
        if (!isAlignmentVerdictChoice(outcome.choice)) {
          throw new DecisionAdapterError(
            entry.adapter.id,
            'malformed-response',
            `outcome for ${questionId} is not an alignment verdict: ${outcome.choice}`
          );
        }
        judged.set(index, { slot: slot.slot, verdict: outcome.choice });
      }
    } else {
      for (const index of locatedIndices) {
        judged.set(index, { slot: slots[index]!.slot, verdict: 'not-stated' });
      }
    }
  }

  const finalSlots: { slot: string; verdict: AlignmentVerdict; flag?: string }[] = [];
  for (let index = 0; index < slotCount; index++) {
    const item = judged.get(index);
    if (item !== undefined) {
      finalSlots.push({ slot: item.slot, verdict: item.verdict });
    } else {
      finalSlots.push({
        slot: slots[index]!.slot,
        verdict: 'not-stated',
        flag: 'span-not-found'
      });
    }
  }
  const predictedVerdict = deriveRecordVerdict(finalSlots);
  const latencyMs = opts.dryRun ? 0 : Math.max(0, opts.nowMs() - startMs);
  const outcome: BenchmarkCaseOutcome = {
    caseId: testCase.caseId,
    mutationType: testCase.mutationType,
    mutationSubtype: testCase.mutationSubtype,
    expectedVerdict: testCase.expectedVerdict,
    predictedVerdict,
    latencyMs,
    spanNotFoundSlots,
    totalSlots: slotCount
  };
  return {
    outcome,
    questions: questionCount,
    contextChars,
    promptChars,
    evaluatedSlots: locatedSlots.length,
    spanNotFoundSlots,
    latencyMs
  };
}

function nearestRank(sorted: readonly number[], percentile: number): number {
  if (sorted.length === 0) return 0;
  const rank = Math.ceil(percentile * sorted.length);
  const index = Math.min(sorted.length - 1, Math.max(0, rank - 1));
  return sorted[index]!;
}

function emptyConfusionMatrix(): Record<AlignmentVerdict, Record<AlignmentVerdict, number>> {
  const matrix = {} as Record<AlignmentVerdict, Record<AlignmentVerdict, number>>;
  for (const expected of ALIGNMENT_VERDICTS) {
    const row = {} as Record<AlignmentVerdict, number>;
    for (const predicted of ALIGNMENT_VERDICTS) row[predicted] = 0;
    matrix[expected] = row;
  }
  return matrix;
}

function emptyFamilyBenchmarkMetrics(): FamilyBenchmarkMetrics {
  return {
    totalCases: 0,
    expectedContradicted: 0,
    detectedContradicted: 0,
    contradictionRecall: null,
    expectedPartly: 0,
    detectedPartly: 0,
    exactMatchCount: 0,
    exactMatchRate: 0,
    totalSlots: 0,
    spanNotFoundSlots: 0,
    spanNotFoundRate: 0,
    byPredictedVerdict: emptyVerdictCounts()
  };
}

function emptyByFamilyMetrics(): Record<PerturbationMutationType, FamilyBenchmarkMetrics> {
  const byFamily = {} as Record<PerturbationMutationType, FamilyBenchmarkMetrics>;
  for (const family of PERTURBATION_FAMILIES) {
    byFamily[family] = emptyFamilyBenchmarkMetrics();
  }
  byFamily.control = emptyFamilyBenchmarkMetrics();
  return byFamily;
}

function finiteNonNegative(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

async function runAdapterBenchmark(
  entry: NormalizedAdapterEntry,
  suite: PerturbationSuite,
  opts: {
    contradictionRecallBar: number;
    spanNotFoundBar: number;
    rubricHash: string;
    dryRun: boolean;
    verifySpans: boolean;
    nowMs: () => number;
    includeCaseResults: boolean;
    concurrency: number;
  }
): Promise<AdapterBenchmarkResult> {
  const cases = suite.cases;
  const results: (CaseEvaluationInternal | undefined)[] = new Array(cases.length);
  let nextIndex = 0;
  const worker = async (): Promise<void> => {
    while (true) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= cases.length) return;
      const testCase = cases[index]!;
      results[index] = await evaluateSingleCase(entry, testCase, {
        dryRun: opts.dryRun,
        verifySpans: opts.verifySpans,
        nowMs: opts.nowMs
      });
    }
  };
  const workerCount = Math.max(1, Math.min(opts.concurrency, Math.max(1, cases.length)));
  const workers: Promise<void>[] = [];
  for (let index = 0; index < workerCount; index++) workers.push(worker());
  await Promise.all(workers);
  const ordered: CaseEvaluationInternal[] = results.map((result, index) => {
    if (result === undefined) {
      throw new Error(`perturbation benchmark did not evaluate case index ${index}`);
    }
    return result;
  });

  const confusionMatrix = emptyConfusionMatrix();
  const byFamily = emptyByFamilyMetrics();
  const latencies: number[] = [];
  let totalSlots = 0;
  let evaluatedSlots = 0;
  let spanNotFoundSlots = 0;
  let spanNotFoundCases = 0;
  let expectedContradicted = 0;
  let detectedContradicted = 0;
  let exactMatchCount = 0;
  let estimatedQuestions = 0;
  let contextChars = 0;
  let promptChars = 0;

  for (const item of ordered) {
    const outcome = item.outcome;
    latencies.push(item.latencyMs);
    totalSlots += outcome.totalSlots;
    evaluatedSlots += item.evaluatedSlots;
    spanNotFoundSlots += outcome.spanNotFoundSlots;
    if (outcome.spanNotFoundSlots > 0) spanNotFoundCases += 1;
    if (outcome.expectedVerdict === 'contradicted') {
      expectedContradicted += 1;
      if (outcome.predictedVerdict === 'contradicted') detectedContradicted += 1;
    }
    if (outcome.predictedVerdict === outcome.expectedVerdict) exactMatchCount += 1;
    estimatedQuestions += item.questions;
    contextChars += item.contextChars;
    promptChars += item.promptChars;
    confusionMatrix[outcome.expectedVerdict][outcome.predictedVerdict] += 1;

    const familyMetrics = byFamily[outcome.mutationType];
    familyMetrics.totalCases += 1;
    if (outcome.expectedVerdict === 'contradicted') {
      familyMetrics.expectedContradicted += 1;
      if (outcome.predictedVerdict === 'contradicted') {
        familyMetrics.detectedContradicted += 1;
      }
    }
    if (outcome.expectedVerdict === 'partly') {
      familyMetrics.expectedPartly += 1;
      if (outcome.predictedVerdict === 'partly') familyMetrics.detectedPartly += 1;
    }
    if (outcome.predictedVerdict === outcome.expectedVerdict) {
      familyMetrics.exactMatchCount += 1;
    }
    familyMetrics.totalSlots += outcome.totalSlots;
    familyMetrics.spanNotFoundSlots += outcome.spanNotFoundSlots;
    familyMetrics.byPredictedVerdict[outcome.predictedVerdict] += 1;
  }

  for (const familyMetrics of Object.values(byFamily)) {
    familyMetrics.exactMatchRate =
      familyMetrics.totalCases === 0
        ? 0
        : familyMetrics.exactMatchCount / familyMetrics.totalCases;
    familyMetrics.spanNotFoundRate =
      familyMetrics.totalSlots === 0
        ? 0
        : familyMetrics.spanNotFoundSlots / familyMetrics.totalSlots;
    familyMetrics.contradictionRecall =
      familyMetrics.expectedContradicted === 0
        ? null
        : familyMetrics.detectedContradicted / familyMetrics.expectedContradicted;
  }

  const perVerdict = {} as Record<AlignmentVerdict, VerdictMetrics>;
  for (const verdict of ALIGNMENT_VERDICTS) {
    let expectedCount = 0;
    let predictedCount = 0;
    for (const predicted of ALIGNMENT_VERDICTS) {
      expectedCount += confusionMatrix[verdict][predicted];
    }
    for (const expected of ALIGNMENT_VERDICTS) {
      predictedCount += confusionMatrix[expected][verdict];
    }
    const truePositive = confusionMatrix[verdict][verdict];
    const precision = predictedCount === 0 ? null : truePositive / predictedCount;
    const recall = expectedCount === 0 ? null : truePositive / expectedCount;
    const f1 =
      precision === null || recall === null || precision + recall === 0
        ? null
        : (2 * precision * recall) / (precision + recall);
    perVerdict[verdict] = {
      expected: expectedCount,
      predicted: predictedCount,
      truePositive,
      precision,
      recall,
      f1
    };
  }

  const totalCases = cases.length;
  let mutationCases = 0;
  for (const testCase of cases) {
    if (!testCase.isControl) mutationCases += 1;
  }
  const controlCases = totalCases - mutationCases;
  const spanNotFoundRate = totalSlots === 0 ? 0 : spanNotFoundSlots / totalSlots;
  const contradictionRecall =
    expectedContradicted === 0 ? 0 : detectedContradicted / expectedContradicted;
  const exactMatchRate = totalCases === 0 ? 0 : exactMatchCount / totalCases;
  const disqualified = spanNotFoundRate >= opts.spanNotFoundBar;
  const passedBars =
    expectedContradicted > 0 &&
    contradictionRecall >= opts.contradictionRecallBar &&
    !disqualified;
  const sortedLatencies = [...latencies].sort((a, b) => a - b);
  const p50LatencyMs = nearestRank(sortedLatencies, 0.5);
  const p95LatencyMs = nearestRank(sortedLatencies, 0.95);
  const estimatedInputTokens = Math.ceil((contextChars + promptChars) / 4);
  const outputTokensPerSlot = entry.pricing?.outputTokensPerSlot ?? 8;
  const estimatedOutputTokens = evaluatedSlots * outputTokensPerSlot;

  const pricing = entry.pricing;
  const hasPricing =
    pricing !== undefined &&
    (pricing.per1kSlotsUsd !== undefined ||
      pricing.inputPer1kTokensUsd !== undefined ||
      pricing.outputPer1kTokensUsd !== undefined);
  let projectedCostUsd = 0;
  if (hasPricing && pricing !== undefined) {
    if (pricing.per1kSlotsUsd !== undefined) {
      projectedCostUsd = (evaluatedSlots / 1000) * finiteNonNegative(pricing.per1kSlotsUsd);
    } else {
      projectedCostUsd =
        (estimatedInputTokens / 1000) * finiteNonNegative(pricing.inputPer1kTokensUsd) +
        (estimatedOutputTokens / 1000) * finiteNonNegative(pricing.outputPer1kTokensUsd);
    }
  }
  const estimatedCostUsd = opts.dryRun ? 0 : projectedCostUsd;
  let estimatedCostPer1kSlotsUsd: number | null;
  if (pricing !== undefined && pricing.per1kSlotsUsd !== undefined) {
    estimatedCostPer1kSlotsUsd = finiteNonNegative(pricing.per1kSlotsUsd);
  } else if (hasPricing) {
    if (evaluatedSlots > 0) {
      estimatedCostPer1kSlotsUsd = (projectedCostUsd / evaluatedSlots) * 1000;
    } else {
      estimatedCostPer1kSlotsUsd = opts.dryRun ? 0 : null;
    }
  } else {
    estimatedCostPer1kSlotsUsd = opts.dryRun ? 0 : null;
  }

  return {
    modelId: entry.modelId ?? entry.adapter.id,
    modelFamily: entry.modelFamily ?? entry.adapter.family,
    rubricHash: opts.rubricHash,
    datasetHash: suite.datasetHash,
    suiteHash: suite.suiteHash,
    seed: suite.seed,
    dryRun: opts.dryRun,
    totalCases,
    mutationCases,
    controlCases,
    totalSlots,
    evaluatedSlots,
    spanNotFoundSlots,
    spanNotFoundRate,
    spanNotFoundCases,
    expectedContradicted,
    detectedContradicted,
    contradictionRecall,
    exactMatchCount,
    exactMatchRate,
    disqualified,
    passedBars,
    contradictionRecallBar: opts.contradictionRecallBar,
    spanNotFoundBar: opts.spanNotFoundBar,
    p50LatencyMs,
    p95LatencyMs,
    estimatedQuestions,
    estimatedInputTokens,
    estimatedOutputTokens,
    estimatedCostUsd,
    estimatedCostPer1kSlotsUsd,
    confusionMatrix,
    perVerdict,
    byFamily,
    ...(opts.includeCaseResults ? { caseOutcomes: ordered.map((item) => item.outcome) } : {})
  };
}

export async function runPerturbationBenchmark(
  opts: RunPerturbationBenchmarkOptions
): Promise<PerturbationBenchmarkReport> {
  const suite = opts.suite;
  if (!isPlainRecord(suite) || !Array.isArray(suite.cases)) {
    throw new Error('perturbation benchmark requires a valid PerturbationSuite');
  }
  assertSuiteHashValid(suite);

  const contradictionRecallBar = opts.contradictionRecallBar ?? CONTRADICTION_RECALL_BAR;
  const spanNotFoundBar = opts.spanNotFoundBar ?? SPAN_NOT_FOUND_BAR;
  if (
    !Number.isFinite(contradictionRecallBar) ||
    contradictionRecallBar < 0 ||
    contradictionRecallBar > 1
  ) {
    throw new Error('contradictionRecallBar must be a finite number in [0, 1]');
  }
  if (!Number.isFinite(spanNotFoundBar) || spanNotFoundBar < 0 || spanNotFoundBar > 1) {
    throw new Error('spanNotFoundBar must be a finite number in [0, 1]');
  }

  const dryRun = opts.dryRun === true;
  const verifySpans = opts.verifySpans !== false;
  const rubricHash = alignmentRubricHash({
    version: opts.rubricVersion ?? DEFAULT_ALIGNMENT_RUBRIC_VERSION
  });
  const nowMs = opts.nowMs ?? (() => performance.now());
  const generatedAt = opts.generatedAt !== undefined ? opts.generatedAt() : new Date().toISOString();
  const rawConcurrency = opts.concurrency ?? 8;
  const concurrency = Math.max(
    1,
    Math.floor(Number.isFinite(rawConcurrency) ? rawConcurrency : 8)
  );
  const normalizedAdapters = opts.adapters.map(normalizeAdapterEntry);
  const results: AdapterBenchmarkResult[] = [];
  for (const entry of normalizedAdapters) {
    results.push(
      await runAdapterBenchmark(entry, suite, {
        contradictionRecallBar,
        spanNotFoundBar,
        rubricHash,
        dryRun,
        verifySpans,
        nowMs,
        includeCaseResults: opts.includeCaseResults === true,
        concurrency
      })
    );
  }

  const totalCases = suite.cases.length;
  let mutationCases = 0;
  for (const testCase of suite.cases) {
    if (!testCase.isControl) mutationCases += 1;
  }
  return {
    schemaVersion: PERTURBATION_SCHEMA_VERSION,
    suiteHash: suite.suiteHash,
    seed: suite.seed,
    datasetHash: suite.datasetHash,
    rubricHash,
    generatedAt,
    dryRun,
    contradictionRecallBar,
    spanNotFoundBar,
    totalCases,
    mutationCases,
    controlCases: totalCases - mutationCases,
    adapters: results
  };
}

// ---------------------------------------------------------------------------
// Report formatting
// ---------------------------------------------------------------------------

function formatRatio(value: number): string {
  return `${(value * 100).toFixed(2)}%`;
}

function formatNullableNumber(value: number | null): string {
  return value === null ? 'n/a' : value.toFixed(4);
}

function formatUsd(value: number | null): string {
  return value === null ? 'n/a' : `$${value.toFixed(4)}`;
}

function adapterStatusLabel(result: AdapterBenchmarkResult): string {
  if (result.dryRun) return 'DRY-RUN';
  if (result.disqualified) return 'DISQUALIFIED';
  if (result.passedBars) return 'PASS';
  return 'FAIL';
}

export function formatPerturbationReportMarkdown(report: PerturbationBenchmarkReport): string {
  const lines: string[] = [];
  lines.push('# Perturbation Benchmark Report');
  lines.push('');
  lines.push('## Provenance');
  lines.push('');
  lines.push(`- Schema version: ${report.schemaVersion}`);
  lines.push(`- Suite hash: \`${report.suiteHash}\``);
  lines.push(`- Seed: \`${report.seed}\``);
  lines.push(`- Dataset hash: \`${report.datasetHash}\``);
  lines.push(`- Rubric hash: \`${report.rubricHash}\``);
  lines.push(`- Generated at: ${report.generatedAt}`);
  lines.push(`- Mode: ${report.dryRun ? 'dry-run' : 'live'}`);
  lines.push(`- Contradiction recall bar: ${report.contradictionRecallBar}`);
  lines.push(`- Span not found bar: ${report.spanNotFoundBar}`);
  lines.push(
    `- Cases: ${report.totalCases} total (${report.mutationCases} mutation, ${report.controlCases} control)`
  );
  lines.push('');
  lines.push('## Adapter Summary');
  lines.push('');
  lines.push(
    '| Model | Family | Status | Contradiction recall | Span not found | Exact match | p50 ms | p95 ms | Est. cost USD |'
  );
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const adapter of report.adapters) {
    lines.push(
      `| ${adapter.modelId} | ${adapter.modelFamily} | ${adapterStatusLabel(adapter)} | ${formatRatio(adapter.contradictionRecall)} | ${formatRatio(adapter.spanNotFoundRate)} | ${formatRatio(adapter.exactMatchRate)} | ${adapter.p50LatencyMs.toFixed(2)} | ${adapter.p95LatencyMs.toFixed(2)} | ${formatUsd(adapter.estimatedCostUsd)} |`
    );
  }
  lines.push('');

  for (const adapter of report.adapters) {
    lines.push(`## Adapter: ${adapter.modelId}`);
    lines.push('');
    lines.push(`- Model family: ${adapter.modelFamily}`);
    lines.push(`- Status: ${adapterStatusLabel(adapter)}`);
    lines.push(`- Dry run: ${adapter.dryRun ? 'yes' : 'no'}`);
    lines.push(
      `- Cases: ${adapter.totalCases} (${adapter.mutationCases} mutation, ${adapter.controlCases} control)`
    );
    lines.push(
      `- Slots: ${adapter.evaluatedSlots} evaluated of ${adapter.totalSlots} total; span-not-found cases: ${adapter.spanNotFoundCases}`
    );
    lines.push(
      `- Contradiction recall: ${adapter.detectedContradicted}/${adapter.expectedContradicted} = ${formatRatio(adapter.contradictionRecall)} (bar ${formatRatio(adapter.contradictionRecallBar)})`
    );
    lines.push(
      `- Span not found: ${adapter.spanNotFoundSlots}/${adapter.totalSlots} = ${formatRatio(adapter.spanNotFoundRate)} (bar ${formatRatio(adapter.spanNotFoundBar)})`
    );
    lines.push(
      `- Exact match: ${adapter.exactMatchCount}/${adapter.totalCases} = ${formatRatio(adapter.exactMatchRate)}`
    );
    lines.push(
      `- Latency: p50 ${adapter.p50LatencyMs.toFixed(2)} ms, p95 ${adapter.p95LatencyMs.toFixed(2)} ms`
    );
    lines.push(
      `- Estimates: questions ${adapter.estimatedQuestions}, input tokens ${adapter.estimatedInputTokens}, output tokens ${adapter.estimatedOutputTokens}, cost ${formatUsd(adapter.estimatedCostUsd)}, cost per 1k slots ${formatUsd(adapter.estimatedCostPer1kSlotsUsd)}`
    );
    lines.push('');
    lines.push('### Per-Family Breakdown');
    lines.push('');
    lines.push(
      '| Mutation type | Cases | Expected contradicted | Detected contradicted | Contradiction recall | Expected partly | Detected partly | Exact match | Exact match rate | Total slots | Span not found | Span not found rate |'
    );
    lines.push(
      '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |'
    );
    const familyOrder: readonly PerturbationMutationType[] = [
      ...PERTURBATION_FAMILIES,
      'control'
    ];
    for (const family of familyOrder) {
      const metrics = adapter.byFamily[family];
      lines.push(
        `| ${family} | ${metrics.totalCases} | ${metrics.expectedContradicted} | ${metrics.detectedContradicted} | ${formatNullableNumber(metrics.contradictionRecall)} | ${metrics.expectedPartly} | ${metrics.detectedPartly} | ${metrics.exactMatchCount} | ${formatRatio(metrics.exactMatchRate)} | ${metrics.totalSlots} | ${metrics.spanNotFoundSlots} | ${formatRatio(metrics.spanNotFoundRate)} |`
      );
    }
    lines.push('');
    lines.push('### Confusion Matrix');
    lines.push('');
    lines.push(
      `| Expected / Predicted | ${ALIGNMENT_VERDICTS.join(' | ')} |`
    );
    lines.push(
      `| --- | ${ALIGNMENT_VERDICTS.map(() => '---').join(' | ')} |`
    );
    for (const expected of ALIGNMENT_VERDICTS) {
      const row = ALIGNMENT_VERDICTS.map((predicted) => adapter.confusionMatrix[expected][predicted]);
      lines.push(`| ${expected} | ${row.join(' | ')} |`);
    }
    lines.push('');
    lines.push('### Per-Verdict Metrics');
    lines.push('');
    lines.push('| Verdict | Expected | Predicted | True positives | Precision | Recall | F1 |');
    lines.push('| --- | --- | --- | --- | --- | --- | --- |');
    for (const verdict of ALIGNMENT_VERDICTS) {
      const metrics = adapter.perVerdict[verdict];
      lines.push(
        `| ${verdict} | ${metrics.expected} | ${metrics.predicted} | ${metrics.truePositive} | ${formatNullableNumber(metrics.precision)} | ${formatNullableNumber(metrics.recall)} | ${formatNullableNumber(metrics.f1)} |`
      );
    }
    lines.push('');
  }
  return `${lines.join('\n')}\n`;
}

export function formatPerturbationReportJson(report: PerturbationBenchmarkReport): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}
