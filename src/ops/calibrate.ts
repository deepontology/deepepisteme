/**
 * ops/calibrate.ts: stratified blind calibration samples, threshold fitting,
 * and the frozen golden regression set for decision alignment.
 *
 * Calibration state lives outside canonical deployment data under the
 * deployment's calibration directory: a sample manifest with model scores
 * kept in a hidden map, human labels in JSONL, a fitted policy, and a
 * SHA-256-locked golden label set. Nothing here reads or writes data/*.yaml.
 */

import { createHash, timingSafeEqual } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import type { ResolvedDataset } from '../engine.ts';
import { cohensKappa } from '../studies/aggregate.ts';

export const ALIGNMENT_CLASSES = ['supported', 'partly', 'contradicted', 'not-stated', 'unreadable'] as const;
export type CalibrationAlignmentVerdict = (typeof ALIGNMENT_CLASSES)[number];

export interface CalibrationAlignmentSpan {
  quote: string;
  startByte: number;
  endByte: number;
  page?: number;
  pageEnd?: number;
  startLine?: number;
  endLine?: number;
}

export interface CalibrationSlotResult {
  slot: string;
  verdict: CalibrationAlignmentVerdict;
  span?: CalibrationAlignmentSpan;
  probability?: number;
  confidence?: number;
  flag?: string;
}

export interface CalibrationAlignmentRecord {
  id: string;
  record: { kind: string; id: string };
  sourceId: string;
  captureHash: string;
  datasetHash: string;
  modelId: string;
  modelFamily?: string;
  rubricHash: string;
  evaluatedAt: string;
  verdict: CalibrationAlignmentVerdict;
  slots: CalibrationSlotResult[];
  disagreement?: boolean;
  policyRoute?: 'auto-accept' | 'desk' | 'reject';
}

export const CALIBRATION_VERDICT_KEYS = ['1', '2', '3', '4', '5', '6', 's'] as const;
export type CalibrationVerdictKey = (typeof CALIBRATION_VERDICT_KEYS)[number];
export type CalibrationLabel = CalibrationAlignmentVerdict | 'contested' | 'skipped';

export const VERDICT_KEY_TO_LABEL: Readonly<Record<CalibrationVerdictKey, CalibrationLabel>> = {
  '1': 'supported',
  '2': 'partly',
  '3': 'not-stated',
  '4': 'unreadable',
  '5': 'contested',
  '6': 'contradicted',
  s: 'skipped'
};

export const CALIBRATION_BUCKETS = ['high-accept', 'high-reject', 'ambiguous', 'disagreement'] as const;
export type CalibrationBucket = (typeof CALIBRATION_BUCKETS)[number];
export type PolicyPresetName = 'strict' | 'balanced' | 'permissive';

export interface CalibrationCardSlot {
  slot: string;
  quote?: string;
  startByte?: number;
  endByte?: number;
  page?: number;
  pageEnd?: number;
  startLine?: number;
  endLine?: number;
}

export interface BlindCalibrationCard {
  sampleId: string;
  index: number;
  record: { kind: string; id: string };
  sourceId: string;
  captureHash: string;
  datasetHash: string;
  slots: CalibrationCardSlot[];
}

export interface BlindCalibrationCardView {
  sampleId: string;
  index: number;
  record: { kind: string; id: string };
  sourceId: string;
  captureHash: string;
  datasetHash: string;
  label: string;
  claim: string;
  source: {
    id: string;
    title: string | null;
    publisher: string | null;
    date: string | null;
    lang: string | null;
    url: string | null;
    archive_url: string | null;
    excerpt: string | null;
  };
  slots: CalibrationCardSlot[];
}

export interface HiddenCalibrationScore {
  bucket: CalibrationBucket;
  modelId: string;
  modelIds: string[];
  modelFamily?: string;
  modelVerdict: CalibrationAlignmentVerdict;
  probability: number | null;
  disagreement: boolean;
  rubricHash: string;
  evaluatedAt: string;
  slots: CalibrationSlotResult[];
}

export interface CalibrationSampleManifest {
  schemaVersion: 1;
  createdAt: string;
  seed: string;
  targetSize: number;
  actualSize: number;
  bucketCounts: Record<CalibrationBucket, number>;
  modelIds: string[];
  datasetHash: string;
  cards: BlindCalibrationCard[];
  hidden: Record<string, HiddenCalibrationScore>;
}

export interface CalibrationLabelEntry {
  sampleId: string;
  record: { kind: string; id: string };
  sourceId: string;
  captureHash: string;
  datasetHash: string;
  verdictKey: CalibrationVerdictKey;
  label: CalibrationLabel;
  reviewer: string;
  date: string;
  seconds: number;
  blinded: true;
  recordedAt: string;
  note?: string;
}

export interface WilsonInterval {
  low: number;
  high: number;
}

export interface PerClassMetrics {
  tp: number;
  fp: number;
  fn: number;
  support: number;
  predicted: number;
  precision: number | null;
  recall: number | null;
}

export interface CalibrationMetrics {
  labeledCount: number;
  evaluatedCount: number;
  contestedCount: number;
  skippedCount: number;
  confusionMatrix: Record<CalibrationAlignmentVerdict, Record<CalibrationAlignmentVerdict, number>>;
  perClass: Record<CalibrationAlignmentVerdict, PerClassMetrics>;
  supportedPrecision: number | null;
  supportedPrecisionCI: WilsonInterval | null;
  kappa: number | null;
  observedAgreement: number | null;
  expectedAgreement: number | null;
}

export interface CalibrationPreset {
  name: PolicyPresetName;
  autoAccept: number;
  autoReject: number;
  routeDisagreementsToDesk: true;
  autoAcceptCount: number;
  autoRejectCount: number;
  deskCount: number;
  falseAcceptCount: number;
  falseRejectCount: number;
  falseAcceptRate: number;
  falseRejectRate: number;
  deskRouteRate: number;
  autoAcceptPrecision: number | null;
}

export interface CalibrationPolicy {
  schemaVersion: 1;
  createdAt: string;
  preset: PolicyPresetName;
  autoAccept: number;
  autoReject: number;
  routeDisagreementsToDesk: true;
  goldenHash: string;
  goldenPath: string;
  modelIds: string[];
  presets: Record<PolicyPresetName, CalibrationPreset>;
  metrics: CalibrationMetrics;
}

export interface GoldenRegressionResult {
  passed: boolean;
  hashVerified: boolean;
  expectedHash: string;
  actualHash: string;
  error?: string;
  baseline?: CalibrationMetrics;
  candidate?: CalibrationMetrics;
  candidateRouting?: CalibrationPreset;
  baselineRouting?: CalibrationPreset;
  deltas?: {
    supportedPrecisionDelta: number | null;
    kappaDelta: number | null;
    falseAcceptRateDelta: number;
    falseRejectRateDelta: number;
    deskRouteRateDelta: number;
  };
  missingIds: string[];
  failures: string[];
}

type Loose = Record<string, unknown>;

interface CalibrationGroup {
  key: string;
  representative: CalibrationAlignmentRecord;
  modelIds: string[];
  disagreement: boolean;
  probability: number | null;
}

interface CalibrationMetricRow {
  label: CalibrationLabel;
  verdict: CalibrationAlignmentVerdict;
  probability: number | null;
  disagreement: boolean;
}

const POLICY_PRESET_NAMES: readonly PolicyPresetName[] = ['strict', 'balanced', 'permissive'];
const SPILL_ORDER: readonly CalibrationBucket[] = ['ambiguous', 'high-accept', 'high-reject', 'disagreement'];
const AUTO_ACCEPT_GRID: readonly number[] = [0.50, 0.55, 0.60, 0.65, 0.70, 0.75, 0.80, 0.85, 0.90, 0.95, 0.98, 0.99];
const AUTO_REJECT_GRID: readonly number[] = [0.05, 0.10, 0.15, 0.20, 0.25, 0.30, 0.35, 0.40, 0.45];
const PRESET_TARGETS: Readonly<Record<PolicyPresetName, { falseAcceptRate: number; falseRejectRate: number }>> = {
  strict: { falseAcceptRate: 0.02, falseRejectRate: 0.05 },
  balanced: { falseAcceptRate: 0.05, falseRejectRate: 0.10 },
  permissive: { falseAcceptRate: 0.10, falseRejectRate: 0.15 }
};

function isLoose(value: unknown): value is Loose {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isAlignmentVerdict(value: unknown): value is CalibrationAlignmentVerdict {
  return typeof value === 'string' && (ALIGNMENT_CLASSES as readonly string[]).includes(value);
}

function isCalibrationLabel(value: unknown): value is CalibrationLabel {
  return value === 'contested' || value === 'skipped' || isAlignmentVerdict(value);
}

function isSkippedLabel(entry: CalibrationLabelEntry): boolean {
  return entry.verdictKey === 's' || entry.label === 'skipped';
}

function finiteOrNull(value: number): number | null {
  return Number.isFinite(value) ? value : null;
}

function clampProbability(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function calibrationItemKey(record: { kind: string; id: string }, sourceId: string): string {
  return `${record.kind}:${record.id}:${sourceId}`;
}

function requireString(obj: Loose, field: string, where: string): string {
  const value = obj[field];
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`${where}: "${field}" must be a non-empty string`);
  }
  return value;
}

function optionalString(obj: Loose, field: string, where: string): void {
  const value = obj[field];
  if (value !== undefined && typeof value !== 'string') {
    throw new Error(`${where}: "${field}" must be a string when present`);
  }
}

function optionalFiniteNumber(obj: Loose, field: string, where: string): void {
  const value = obj[field];
  if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value))) {
    throw new Error(`${where}: "${field}" must be a finite number when present`);
  }
}

function validateAlignmentSpan(value: unknown, where: string): void {
  if (!isLoose(value)) throw new Error(`${where}: "span" must be an object`);
  if (typeof value.quote !== 'string') throw new Error(`${where}: "span.quote" must be a string`);
  optionalFiniteNumber(value, 'startByte', `${where}.span`);
  optionalFiniteNumber(value, 'endByte', `${where}.span`);
  optionalFiniteNumber(value, 'page', `${where}.span`);
  optionalFiniteNumber(value, 'pageEnd', `${where}.span`);
  optionalFiniteNumber(value, 'startLine', `${where}.span`);
  optionalFiniteNumber(value, 'endLine', `${where}.span`);
  if (typeof value.startByte !== 'number' || !Number.isFinite(value.startByte)) {
    throw new Error(`${where}.span: "startByte" must be a finite number`);
  }
  if (typeof value.endByte !== 'number' || !Number.isFinite(value.endByte)) {
    throw new Error(`${where}.span: "endByte" must be a finite number`);
  }
}

function validateAlignmentSlot(value: unknown, where: string): void {
  if (!isLoose(value)) throw new Error(`${where} must be an object`);
  requireString(value, 'slot', where);
  if (!isAlignmentVerdict(value.verdict)) {
    throw new Error(`${where}: "verdict" must be a valid alignment verdict`);
  }
  if (value.span !== undefined) validateAlignmentSpan(value.span, where);
  optionalFiniteNumber(value, 'probability', where);
  optionalFiniteNumber(value, 'confidence', where);
  optionalString(value, 'flag', where);
}

function validateAlignmentRecord(value: unknown, where: string): CalibrationAlignmentRecord {
  if (!isLoose(value)) throw new Error(`${where}: must be a JSON object`);
  requireString(value, 'id', where);
  if (!isLoose(value.record)) throw new Error(`${where}: "record" must be an object`);
  requireString(value.record, 'kind', `${where}.record`);
  requireString(value.record, 'id', `${where}.record`);
  requireString(value, 'sourceId', where);
  requireString(value, 'captureHash', where);
  requireString(value, 'datasetHash', where);
  requireString(value, 'modelId', where);
  optionalString(value, 'modelFamily', where);
  requireString(value, 'rubricHash', where);
  requireString(value, 'evaluatedAt', where);
  if (!isAlignmentVerdict(value.verdict)) {
    throw new Error(`${where}: "verdict" must be a valid alignment verdict`);
  }
  if (!Array.isArray(value.slots)) throw new Error(`${where}: "slots" must be an array`);
  value.slots.forEach((slot, index) => validateAlignmentSlot(slot, `${where}.slots[${index}]`));
  if (value.disagreement !== undefined && typeof value.disagreement !== 'boolean') {
    throw new Error(`${where}: "disagreement" must be a boolean when present`);
  }
  if (
    value.policyRoute !== undefined &&
    value.policyRoute !== 'auto-accept' &&
    value.policyRoute !== 'desk' &&
    value.policyRoute !== 'reject'
  ) {
    throw new Error(`${where}: "policyRoute" must be auto-accept, desk, or reject`);
  }
  return value as unknown as CalibrationAlignmentRecord;
}

export function parseAlignmentInput(text: string): CalibrationAlignmentRecord[] {
  const cleaned = text.replace(/^\uFEFF/, '');
  if (cleaned.trim().length === 0) throw new Error('alignment input is empty');

  const trimmed = cleaned.trim();
  if (trimmed.startsWith('[')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`invalid alignment JSON array: ${msg}`);
    }
    if (!Array.isArray(parsed)) throw new Error('alignment input must be a JSON array or JSONL');
    return parsed.map((item, index) => validateAlignmentRecord(item, `alignment[${index}]`));
  }

  const out: CalibrationAlignmentRecord[] = [];
  const lines = cleaned.split(/\r?\n/);
  lines.forEach((line, index) => {
    if (line.trim().length === 0) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`invalid alignment JSONL on line ${index + 1}: ${msg}`);
    }
    out.push(validateAlignmentRecord(parsed, `alignment line ${index + 1}`));
  });
  if (out.length === 0) throw new Error('alignment input has no records');
  return out;
}

export function readAlignmentFile(filePath: string): CalibrationAlignmentRecord[] {
  return parseAlignmentInput(readFileSync(filePath, 'utf8'));
}

export function recordProbability(record: CalibrationAlignmentRecord): number | null {
  const values: number[] = [];
  if (Array.isArray(record.slots)) {
    for (const slot of record.slots) {
      if (!slot || typeof slot !== 'object') continue;
      if (typeof slot.probability === 'number' && Number.isFinite(slot.probability)) {
        values.push(clampProbability(slot.probability));
      }
    }
  }
  return values.length > 0 ? Math.min(...values) : null;
}

export function classifyCalibrationBucket(
  record: CalibrationAlignmentRecord,
  probability: number | null,
  disagreement: boolean
): CalibrationBucket {
  if (disagreement === true) return 'disagreement';
  if (probability !== null && probability >= 0.85 && record.verdict === 'supported') return 'high-accept';
  if ((probability !== null && probability <= 0.25) || record.verdict === 'contradicted' || record.verdict === 'not-stated') {
    return 'high-reject';
  }
  if (probability !== null && probability >= 0.30 && probability <= 0.80) return 'ambiguous';
  return 'ambiguous';
}

function seededRandom(seed: string): () => number {
  const digest = createHash('sha256').update(seed, 'utf8').digest();
  let state = digest.readUInt32LE(0) >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffled<T>(items: readonly T[], seed: string): T[] {
  const copy = [...items];
  const rng = seededRandom(seed);
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const temp = copy[i];
    copy[i] = copy[j];
    copy[j] = temp;
  }
  return copy;
}

function compareAlignmentRecords(a: CalibrationAlignmentRecord, b: CalibrationAlignmentRecord): number {
  const byModel = compareStrings(a.modelId, b.modelId);
  if (byModel !== 0) return byModel;
  return compareStrings(a.id, b.id);
}

function groupCalibrationRecords(alignments: readonly CalibrationAlignmentRecord[]): CalibrationGroup[] {
  const byKey = new Map<string, CalibrationAlignmentRecord[]>();
  for (const record of alignments) {
    const key = calibrationItemKey(record.record, record.sourceId);
    const list = byKey.get(key);
    if (list) list.push(record);
    else byKey.set(key, [record]);
  }
  const keys = [...byKey.keys()].sort(compareStrings);
  const groups: CalibrationGroup[] = [];
  for (const key of keys) {
    const list = byKey.get(key) ?? [];
    const sorted = [...list].sort(compareAlignmentRecords);
    const representative = sorted[0];
    if (!representative) continue;
    const modelIdSet = new Set<string>();
    const familySet = new Set<string>();
    const verdictSet = new Set<string>();
    let flagged = false;
    for (const record of list) {
      if (record.disagreement === true) flagged = true;
      if (typeof record.modelId === 'string' && record.modelId.length > 0) modelIdSet.add(record.modelId);
      if (typeof record.modelFamily === 'string' && record.modelFamily.length > 0) familySet.add(record.modelFamily);
      verdictSet.add(record.verdict);
    }
    const crossModel = verdictSet.size > 1 && (modelIdSet.size >= 2 || familySet.size >= 2);
    groups.push({
      key,
      representative,
      modelIds: [...modelIdSet].sort(compareStrings),
      disagreement: flagged || crossModel,
      probability: recordProbability(representative)
    });
  }
  return groups;
}

function cloneSpan(span: CalibrationAlignmentSpan): CalibrationAlignmentSpan {
  const out: CalibrationAlignmentSpan = {
    quote: span.quote,
    startByte: span.startByte,
    endByte: span.endByte
  };
  if (typeof span.page === 'number' && Number.isFinite(span.page)) out.page = span.page;
  if (typeof span.pageEnd === 'number' && Number.isFinite(span.pageEnd)) out.pageEnd = span.pageEnd;
  if (typeof span.startLine === 'number' && Number.isFinite(span.startLine)) out.startLine = span.startLine;
  if (typeof span.endLine === 'number' && Number.isFinite(span.endLine)) out.endLine = span.endLine;
  return out;
}

function cloneSlotResult(slot: CalibrationSlotResult): CalibrationSlotResult {
  const out: CalibrationSlotResult = { slot: slot.slot, verdict: slot.verdict };
  if (slot.span) out.span = cloneSpan(slot.span);
  if (typeof slot.probability === 'number' && Number.isFinite(slot.probability)) out.probability = slot.probability;
  if (typeof slot.confidence === 'number' && Number.isFinite(slot.confidence)) out.confidence = slot.confidence;
  if (typeof slot.flag === 'string') out.flag = slot.flag;
  return out;
}

function cardSlotFromResult(slot: CalibrationSlotResult): CalibrationCardSlot {
  const out: CalibrationCardSlot = { slot: slot.slot };
  const span = slot.span;
  if (span) {
    if (typeof span.quote === 'string') out.quote = span.quote;
    if (typeof span.startByte === 'number' && Number.isFinite(span.startByte)) out.startByte = span.startByte;
    if (typeof span.endByte === 'number' && Number.isFinite(span.endByte)) out.endByte = span.endByte;
    if (typeof span.page === 'number' && Number.isFinite(span.page)) out.page = span.page;
    if (typeof span.pageEnd === 'number' && Number.isFinite(span.pageEnd)) out.pageEnd = span.pageEnd;
    if (typeof span.startLine === 'number' && Number.isFinite(span.startLine)) out.startLine = span.startLine;
    if (typeof span.endLine === 'number' && Number.isFinite(span.endLine)) out.endLine = span.endLine;
  }
  return out;
}

function cloneCardSlotFields(slot: CalibrationCardSlot): CalibrationCardSlot {
  const out: CalibrationCardSlot = { slot: slot.slot };
  if (typeof slot.quote === 'string') out.quote = slot.quote;
  if (typeof slot.startByte === 'number' && Number.isFinite(slot.startByte)) out.startByte = slot.startByte;
  if (typeof slot.endByte === 'number' && Number.isFinite(slot.endByte)) out.endByte = slot.endByte;
  if (typeof slot.page === 'number' && Number.isFinite(slot.page)) out.page = slot.page;
  if (typeof slot.pageEnd === 'number' && Number.isFinite(slot.pageEnd)) out.pageEnd = slot.pageEnd;
  if (typeof slot.startLine === 'number' && Number.isFinite(slot.startLine)) out.startLine = slot.startLine;
  if (typeof slot.endLine === 'number' && Number.isFinite(slot.endLine)) out.endLine = slot.endLine;
  return out;
}

export function prepareCalibrationSample(
  alignments: readonly CalibrationAlignmentRecord[],
  opts?: { targetSize?: number; seed?: string; createdAt?: string; outPath?: string }
): CalibrationSampleManifest {
  const targetSize =
    opts?.targetSize !== undefined && Number.isFinite(opts.targetSize)
      ? Math.max(0, Math.floor(opts.targetSize))
      : 60;
  const seed = opts?.seed ?? 'deepepisteme-calibration-v1';
  const createdAt = opts?.createdAt ?? new Date().toISOString();

  const groups = groupCalibrationRecords(alignments);
  const byBucket: Record<CalibrationBucket, CalibrationGroup[]> = {
    'high-accept': [],
    'high-reject': [],
    ambiguous: [],
    disagreement: []
  };
  for (const group of groups) {
    const bucket = classifyCalibrationBucket(group.representative, group.probability, group.disagreement);
    byBucket[bucket].push(group);
  }

  const highAcceptQuota = Math.round(targetSize * 0.25);
  const highRejectQuota = Math.round(targetSize * 0.25);
  const disagreementQuota = Math.round(targetSize * (10 / 60));
  const ambiguousQuota = targetSize - highAcceptQuota - highRejectQuota - disagreementQuota;
  const quotas: Record<CalibrationBucket, number> = {
    'high-accept': highAcceptQuota,
    'high-reject': highRejectQuota,
    ambiguous: ambiguousQuota,
    disagreement: disagreementQuota
  };

  const queues: Record<CalibrationBucket, CalibrationGroup[]> = {
    'high-accept': shuffled(byBucket['high-accept'], `${seed}:bucket:high-accept`),
    'high-reject': shuffled(byBucket['high-reject'], `${seed}:bucket:high-reject`),
    ambiguous: shuffled(byBucket.ambiguous, `${seed}:bucket:ambiguous`),
    disagreement: shuffled(byBucket.disagreement, `${seed}:bucket:disagreement`)
  };

  const selected: { group: CalibrationGroup; bucket: CalibrationBucket }[] = [];
  const take = (bucket: CalibrationBucket, limit: number): void => {
    const queue = queues[bucket];
    let taken = 0;
    while (taken < limit && queue.length > 0) {
      const item = queue.shift();
      if (!item) break;
      selected.push({ group: item, bucket });
      taken += 1;
    }
  };

  take('high-accept', quotas['high-accept']);
  take('high-reject', quotas['high-reject']);
  take('disagreement', quotas.disagreement);
  take('ambiguous', quotas.ambiguous);
  for (const bucket of SPILL_ORDER) {
    if (selected.length >= targetSize) break;
    take(bucket, targetSize - selected.length);
  }

  const ordered = shuffled(selected, `${seed}:order`);
  const cards: BlindCalibrationCard[] = [];
  const hidden: Record<string, HiddenCalibrationScore> = {};
  const bucketCounts: Record<CalibrationBucket, number> = {
    'high-accept': 0,
    'high-reject': 0,
    ambiguous: 0,
    disagreement: 0
  };

  ordered.forEach((item, index) => {
    const sampleId = 'card-' + String(index + 1).padStart(3, '0');
    const group = item.group;
    const rep = group.representative;
    cards.push({
      sampleId,
      index,
      record: { kind: rep.record.kind, id: rep.record.id },
      sourceId: rep.sourceId,
      captureHash: rep.captureHash,
      datasetHash: rep.datasetHash,
      slots: Array.isArray(rep.slots) ? rep.slots.map(cardSlotFromResult) : []
    });
    const hiddenEntry: HiddenCalibrationScore = {
      bucket: item.bucket,
      modelId: rep.modelId,
      modelIds: group.modelIds,
      modelVerdict: rep.verdict,
      probability: group.probability,
      disagreement: group.disagreement,
      rubricHash: rep.rubricHash,
      evaluatedAt: rep.evaluatedAt,
      slots: Array.isArray(rep.slots) ? rep.slots.map(cloneSlotResult) : []
    };
    if (typeof rep.modelFamily === 'string' && rep.modelFamily.length > 0) {
      hiddenEntry.modelFamily = rep.modelFamily;
    }
    hidden[sampleId] = hiddenEntry;
    bucketCounts[item.bucket] += 1;
  });

  const modelIdSet = new Set<string>();
  for (const record of alignments) {
    if (typeof record.modelId === 'string' && record.modelId.length > 0) modelIdSet.add(record.modelId);
  }

  const manifest: CalibrationSampleManifest = {
    schemaVersion: 1,
    createdAt,
    seed,
    targetSize,
    actualSize: ordered.length,
    bucketCounts,
    modelIds: [...modelIdSet].sort(compareStrings),
    datasetHash: ordered[0]?.group.representative.datasetHash ?? '',
    cards,
    hidden
  };

  if (opts?.outPath !== undefined) {
    const outPath = opts.outPath;
    const dir = dirname(outPath);
    if (dir && dir !== '.') mkdirSync(dir, { recursive: true });
    writeFileSync(outPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  }
  return manifest;
}

export function loadCalibrationSample(samplePath: string): CalibrationSampleManifest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(samplePath, 'utf8')) as unknown;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`cannot read calibration sample ${samplePath}: ${msg}`);
  }
  if (!isLoose(parsed)) throw new Error(`calibration sample ${samplePath} must be a JSON object`);
  if (parsed.schemaVersion !== 1) throw new Error(`calibration sample ${samplePath} has an unsupported schemaVersion`);
  if (!Array.isArray(parsed.cards)) throw new Error(`calibration sample ${samplePath} is missing cards`);
  if (!isLoose(parsed.hidden)) throw new Error(`calibration sample ${samplePath} is missing hidden scores`);
  return parsed as unknown as CalibrationSampleManifest;
}

function findRecord(resolved: ResolvedDataset | undefined, kind: string, id: string): Loose | null {
  if (!resolved) return null;
  const list = resolved.records[kind];
  if (!Array.isArray(list)) return null;
  for (const item of list) {
    if (!isLoose(item)) continue;
    if (item.id === id) return item as Loose;
  }
  return null;
}

function textOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value : null;
}

function firstText(record: Loose | null, candidates: readonly string[]): string | null {
  if (!record) return null;
  for (const field of candidates) {
    const value = record[field];
    if (typeof value === 'string' && value.trim().length > 0) return value.trim();
  }
  return null;
}

export function buildBlindedCardView(card: BlindCalibrationCard, resolved?: ResolvedDataset): BlindCalibrationCardView {
  const record = findRecord(resolved, card.record.kind, card.record.id);
  const sourceRecord = findRecord(resolved, 'source', card.sourceId);
  const quotes = card.slots
    .map((slot) => (typeof slot.quote === 'string' ? slot.quote.trim() : ''))
    .filter((quote) => quote.length > 0);
  const fallbackLabel = `${card.record.kind}/${card.record.id}`;
  const fallbackClaim = quotes.length > 0 ? quotes.join(' ') : `${card.record.kind} ${card.record.id}`;
  const label =
    firstText(record, ['title', 'title_en', 'name', 'name_en', 'label', 'statement', 'summary', 'question', 'tagline']) ??
    fallbackLabel;
  const claim =
    firstText(record, ['statement', 'summary', 'question', 'claim', 'title', 'title_en', 'name', 'name_en', 'label', 'tagline']) ??
    fallbackClaim;

  const source: BlindCalibrationCardView['source'] = {
    id: card.sourceId,
    title: sourceRecord ? textOrNull(sourceRecord.title) : null,
    publisher: sourceRecord ? textOrNull(sourceRecord.publisher) : null,
    date: sourceRecord ? textOrNull(sourceRecord.date) : null,
    lang: sourceRecord ? textOrNull(sourceRecord.lang) : null,
    url: sourceRecord ? textOrNull(sourceRecord.url) : null,
    archive_url: sourceRecord ? textOrNull(sourceRecord.archive_url) : null,
    excerpt: sourceRecord ? textOrNull(sourceRecord.excerpt) : null
  };

  return {
    sampleId: card.sampleId,
    index: card.index,
    record: { kind: card.record.kind, id: card.record.id },
    sourceId: card.sourceId,
    captureHash: card.captureHash,
    datasetHash: card.datasetHash,
    label,
    claim,
    source,
    slots: card.slots.map(cloneCardSlotFields)
  };
}

export function recordCalibrationLabel(
  labelsPath: string,
  entry: {
    manifest: CalibrationSampleManifest;
    sampleId: string;
    verdict: CalibrationVerdictKey;
    reviewer: string;
    date: string;
    seconds: number;
    note?: string;
    recordedAt?: string;
  }
): CalibrationLabelEntry {
  const card = entry.manifest.cards.find((item) => item.sampleId === entry.sampleId);
  if (!card) throw new Error(`unknown calibration sampleId "${entry.sampleId}"`);
  if (!(CALIBRATION_VERDICT_KEYS as readonly string[]).includes(entry.verdict)) {
    throw new Error(`invalid calibration verdict "${String(entry.verdict)}"`);
  }
  const seconds =
    entry.verdict === 's'
      ? 0
      : Number.isFinite(entry.seconds)
        ? Math.max(0, Math.round(entry.seconds))
        : 0;
  const trimmedNote = typeof entry.note === 'string' ? entry.note.trim() : '';
  const labelEntry: CalibrationLabelEntry = {
    sampleId: card.sampleId,
    record: { kind: card.record.kind, id: card.record.id },
    sourceId: card.sourceId,
    captureHash: card.captureHash,
    datasetHash: card.datasetHash,
    verdictKey: entry.verdict,
    label: VERDICT_KEY_TO_LABEL[entry.verdict],
    reviewer: entry.reviewer,
    date: entry.date,
    seconds,
    blinded: true,
    recordedAt: entry.recordedAt ?? new Date().toISOString()
  };
  if (trimmedNote.length > 0) labelEntry.note = trimmedNote;

  const dir = dirname(labelsPath);
  if (dir && dir !== '.') mkdirSync(dir, { recursive: true });
  appendFileSync(labelsPath, JSON.stringify(labelEntry) + '\n', 'utf8');
  return labelEntry;
}

export function loadCalibrationLabels(labelsPath: string): CalibrationLabelEntry[] {
  if (!existsSync(labelsPath)) return [];
  const text = readFileSync(labelsPath, 'utf8');
  const out: CalibrationLabelEntry[] = [];
  const lines = text.split(/\r?\n/);
  lines.forEach((line, index) => {
    if (line.trim().length === 0) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`invalid calibration label on line ${index + 1} of ${labelsPath}: ${msg}`);
    }
    if (!isLoose(parsed)) {
      throw new Error(`invalid calibration label on line ${index + 1} of ${labelsPath}: expected an object`);
    }
    out.push(parsed as unknown as CalibrationLabelEntry);
  });
  return out;
}

export function latestLabelsBySampleId(labels: readonly CalibrationLabelEntry[]): Map<string, CalibrationLabelEntry> {
  const map = new Map<string, CalibrationLabelEntry>();
  for (const entry of labels) {
    const previous = map.get(entry.sampleId);
    if (!previous) {
      map.set(entry.sampleId, entry);
      continue;
    }
    if (isSkippedLabel(entry)) continue;
    map.set(entry.sampleId, entry);
  }
  return map;
}

export function pendingCalibrationCards(
  manifest: CalibrationSampleManifest,
  labels: readonly CalibrationLabelEntry[]
): BlindCalibrationCard[] {
  const latest = latestLabelsBySampleId(labels);
  return manifest.cards.filter((card) => {
    const entry = latest.get(card.sampleId);
    return !entry || isSkippedLabel(entry);
  });
}

export function wilsonInterval(successes: number, total: number, z = 1.959963984540054): WilsonInterval {
  if (!Number.isFinite(successes) || !Number.isFinite(total) || total <= 0) return { low: 0, high: 0 };
  const n = total;
  const p = Math.max(0, Math.min(1, successes / n));
  const z2 = z * z;
  const denominator = 1 + z2 / n;
  const center = (p + z2 / (2 * n)) / denominator;
  const margin = (z * Math.sqrt((p * (1 - p) + z2 / (4 * n)) / n)) / denominator;
  return {
    low: Math.max(0, Math.min(1, center - margin)),
    high: Math.max(0, Math.min(1, center + margin))
  };
}

export function routeWithPolicy(
  record: { verdict: CalibrationAlignmentVerdict; probability: number | null; disagreement: boolean },
  policy: { autoAccept: number; autoReject: number; routeDisagreementsToDesk: boolean }
): 'auto-accept' | 'desk' | 'reject' {
  if (
    !Number.isFinite(policy.autoAccept) ||
    !Number.isFinite(policy.autoReject) ||
    policy.autoReject < 0 ||
    policy.autoAccept > 1 ||
    policy.autoReject >= policy.autoAccept
  ) {
    throw new Error('invalid calibration policy thresholds');
  }
  if (policy.routeDisagreementsToDesk && record.disagreement) return 'desk';
  if (record.verdict === 'unreadable') return 'desk';
  if (record.verdict === 'supported' && record.probability !== null && record.probability >= policy.autoAccept) {
    return 'auto-accept';
  }
  if (
    (record.verdict === 'contradicted' || record.verdict === 'not-stated') &&
    record.probability !== null &&
    record.probability <= policy.autoReject
  ) {
    return 'reject';
  }
  return 'desk';
}

function emptyConfusionMatrix(): Record<CalibrationAlignmentVerdict, Record<CalibrationAlignmentVerdict, number>> {
  const matrix = {} as Record<CalibrationAlignmentVerdict, Record<CalibrationAlignmentVerdict, number>>;
  for (const human of ALIGNMENT_CLASSES) {
    const row = {} as Record<CalibrationAlignmentVerdict, number>;
    for (const model of ALIGNMENT_CLASSES) row[model] = 0;
    matrix[human] = row;
  }
  return matrix;
}

function computeMetrics(rows: readonly CalibrationMetricRow[], skippedCount: number): CalibrationMetrics {
  const confusionMatrix = emptyConfusionMatrix();
  const evaluatedRows: CalibrationMetricRow[] = [];
  let contestedCount = 0;
  for (const row of rows) {
    if (row.label === 'contested') {
      contestedCount += 1;
      continue;
    }
    if (isAlignmentVerdict(row.label)) {
      confusionMatrix[row.label][row.verdict] += 1;
      evaluatedRows.push(row);
    }
  }

  const perClass = {} as Record<CalibrationAlignmentVerdict, PerClassMetrics>;
  for (const cls of ALIGNMENT_CLASSES) {
    const tp = confusionMatrix[cls][cls];
    let support = 0;
    let predicted = 0;
    for (const other of ALIGNMENT_CLASSES) {
      support += confusionMatrix[cls][other];
      predicted += confusionMatrix[other][cls];
    }
    const fp = predicted - tp;
    const fn = support - tp;
    perClass[cls] = {
      tp,
      fp,
      fn,
      support,
      predicted,
      precision: predicted > 0 ? tp / predicted : null,
      recall: support > 0 ? tp / support : null
    };
  }

  const supportedClass = perClass.supported;
  const supportedPrecision = supportedClass.precision;
  const supportedPrecisionCI =
    supportedClass.predicted > 0 ? wilsonInterval(supportedClass.tp, supportedClass.predicted) : null;

  const human: string[] = evaluatedRows.map((row) => row.label as string);
  const model: string[] = evaluatedRows.map((row) => row.verdict);
  const kappaResult = cohensKappa(human, model);

  return {
    labeledCount: rows.length,
    evaluatedCount: evaluatedRows.length,
    contestedCount,
    skippedCount,
    confusionMatrix,
    perClass,
    supportedPrecision,
    supportedPrecisionCI,
    kappa: finiteOrNull(kappaResult.kappa),
    observedAgreement: finiteOrNull(kappaResult.observedAgreement),
    expectedAgreement: finiteOrNull(kappaResult.expectedAgreement)
  };
}

function computePreset(
  name: PolicyPresetName,
  autoAccept: number,
  autoReject: number,
  rows: readonly CalibrationMetricRow[]
): CalibrationPreset {
  let autoAcceptCount = 0;
  let autoRejectCount = 0;
  let deskCount = 0;
  let falseAcceptCount = 0;
  let falseRejectCount = 0;
  for (const row of rows) {
    const route = routeWithPolicy(
      { verdict: row.verdict, probability: row.probability, disagreement: row.disagreement },
      { autoAccept, autoReject, routeDisagreementsToDesk: true }
    );
    if (route === 'auto-accept') {
      autoAcceptCount += 1;
      if (row.label !== 'supported') falseAcceptCount += 1;
    } else if (route === 'reject') {
      autoRejectCount += 1;
      if (row.label === 'supported') falseRejectCount += 1;
    } else {
      deskCount += 1;
    }
  }
  const labeledCount = rows.length;
  return {
    name,
    autoAccept,
    autoReject,
    routeDisagreementsToDesk: true,
    autoAcceptCount,
    autoRejectCount,
    deskCount,
    falseAcceptCount,
    falseRejectCount,
    falseAcceptRate: labeledCount > 0 ? falseAcceptCount / labeledCount : 0,
    falseRejectRate: labeledCount > 0 ? falseRejectCount / labeledCount : 0,
    deskRouteRate: labeledCount > 0 ? deskCount / labeledCount : 0,
    autoAcceptPrecision:
      autoAcceptCount > 0 ? (autoAcceptCount - falseAcceptCount) / autoAcceptCount : null
  };
}

function preferredFeasible(candidate: CalibrationPreset, best: CalibrationPreset): boolean {
  if (candidate.deskRouteRate !== best.deskRouteRate) return candidate.deskRouteRate < best.deskRouteRate;
  if (candidate.falseAcceptRate !== best.falseAcceptRate) return candidate.falseAcceptRate < best.falseAcceptRate;
  if (candidate.falseRejectRate !== best.falseRejectRate) return candidate.falseRejectRate < best.falseRejectRate;
  if (candidate.autoAccept !== best.autoAccept) return candidate.autoAccept > best.autoAccept;
  return candidate.autoReject < best.autoReject;
}

function preferredFallback(candidate: CalibrationPreset, best: CalibrationPreset): boolean {
  if (candidate.falseAcceptRate !== best.falseAcceptRate) return candidate.falseAcceptRate < best.falseAcceptRate;
  if (candidate.falseRejectRate !== best.falseRejectRate) return candidate.falseRejectRate < best.falseRejectRate;
  if (candidate.deskRouteRate !== best.deskRouteRate) return candidate.deskRouteRate < best.deskRouteRate;
  if (candidate.autoAccept !== best.autoAccept) return candidate.autoAccept > best.autoAccept;
  return candidate.autoReject < best.autoReject;
}

function collectManifestModelIds(manifest: CalibrationSampleManifest): string[] {
  const ids = new Set<string>();
  if (Array.isArray(manifest.modelIds)) {
    for (const id of manifest.modelIds) {
      if (typeof id === 'string' && id.length > 0) ids.add(id);
    }
  }
  if (ids.size === 0 && manifest.hidden && typeof manifest.hidden === 'object') {
    for (const hidden of Object.values(manifest.hidden)) {
      if (!hidden || typeof hidden !== 'object') continue;
      if (Array.isArray(hidden.modelIds)) {
        for (const id of hidden.modelIds) {
          if (typeof id === 'string' && id.length > 0) ids.add(id);
        }
      }
      if (typeof hidden.modelId === 'string' && hidden.modelId.length > 0) ids.add(hidden.modelId);
    }
  }
  return [...ids].sort(compareStrings);
}

function canonicalGoldenEntry(entry: CalibrationLabelEntry): Record<string, unknown> {
  const golden: Record<string, unknown> = {
    sampleId: entry.sampleId,
    record: { kind: entry.record.kind, id: entry.record.id },
    sourceId: entry.sourceId,
    captureHash: entry.captureHash,
    datasetHash: entry.datasetHash,
    verdictKey: entry.verdictKey,
    label: entry.label,
    reviewer: entry.reviewer,
    date: entry.date,
    seconds: entry.seconds,
    blinded: true,
    recordedAt: entry.recordedAt
  };
  if (typeof entry.note === 'string' && entry.note.length > 0) golden.note = entry.note;
  return golden;
}

export function fitCalibrationPolicy(
  manifest: CalibrationSampleManifest,
  labels: readonly CalibrationLabelEntry[],
  opts?: {
    preset?: PolicyPresetName;
    createdAt?: string;
    calDir?: string;
    goldenPath?: string;
    policyPath?: string;
  }
): { policy: CalibrationPolicy; goldenJsonl: string; goldenHash: string } {
  const presetName = opts?.preset ?? 'balanced';
  if (!POLICY_PRESET_NAMES.includes(presetName)) {
    throw new Error(`unknown calibration preset "${String(presetName)}"`);
  }
  const createdAt = opts?.createdAt ?? new Date().toISOString();
  const calDir = opts?.calDir !== undefined ? resolve(opts.calDir) : undefined;
  const resolvedGoldenPath =
    opts?.goldenPath !== undefined
      ? opts.goldenPath
      : calDir !== undefined
        ? join(calDir, 'golden-60.jsonl')
        : undefined;
  const resolvedPolicyPath =
    opts?.policyPath !== undefined
      ? opts.policyPath
      : calDir !== undefined
        ? join(calDir, 'policy.json')
        : undefined;

  const latest = latestLabelsBySampleId(labels);
  const rows: { card: BlindCalibrationCard; labelEntry: CalibrationLabelEntry; metric: CalibrationMetricRow }[] = [];
  let skippedCount = 0;
  for (const card of manifest.cards) {
    const entry = latest.get(card.sampleId);
    if (!entry) continue;
    if (isSkippedLabel(entry)) {
      skippedCount += 1;
      continue;
    }
    if (!isCalibrationLabel(entry.label) || entry.label === 'skipped') {
      throw new Error(`invalid label "${String(entry.label)}" on ${card.sampleId}`);
    }
    const hidden = manifest.hidden[card.sampleId];
    if (!hidden) throw new Error(`missing hidden score for calibration card "${card.sampleId}"`);
    if (!isAlignmentVerdict(hidden.modelVerdict)) {
      throw new Error(`invalid modelVerdict in hidden score for "${card.sampleId}"`);
    }
    const probability =
      typeof hidden.probability === 'number' && Number.isFinite(hidden.probability)
        ? clampProbability(hidden.probability)
        : null;
    rows.push({
      card,
      labelEntry: entry,
      metric: {
        label: entry.label,
        verdict: hidden.modelVerdict,
        probability,
        disagreement: hidden.disagreement === true
      }
    });
  }
  if (rows.length === 0) throw new Error('cannot fit calibration policy: no labeled cards');

  const metrics = computeMetrics(
    rows.map((row) => row.metric),
    skippedCount
  );

  const presets = {} as Record<PolicyPresetName, CalibrationPreset>;
  for (const name of POLICY_PRESET_NAMES) {
    const target = PRESET_TARGETS[name];
    let best: CalibrationPreset | null = null;
    let fallback: CalibrationPreset | null = null;
    for (const autoAccept of AUTO_ACCEPT_GRID) {
      for (const autoReject of AUTO_REJECT_GRID) {
        if (autoReject >= autoAccept) continue;
        const candidate = computePreset(
          name,
          autoAccept,
          autoReject,
          rows.map((row) => row.metric)
        );
        const feasible =
          candidate.falseAcceptRate <= target.falseAcceptRate + 1e-12 &&
          candidate.falseRejectRate <= target.falseRejectRate + 1e-12;
        if (feasible && (!best || preferredFeasible(candidate, best))) best = candidate;
        if (!fallback || preferredFallback(candidate, fallback)) fallback = candidate;
      }
    }
    const chosen = best ?? fallback;
    if (!chosen) throw new Error(`no calibration thresholds evaluated for preset "${name}"`);
    presets[name] = chosen;
  }

  const goldenEntries = rows
    .map((row) => canonicalGoldenEntry(row.labelEntry))
    .sort((a, b) => compareStrings(String(a.sampleId), String(b.sampleId)));
  const goldenJsonl = goldenEntries.map((entry) => JSON.stringify(entry)).join('\n') + '\n';
  const goldenHash = createHash('sha256').update(goldenJsonl, 'utf8').digest('hex');

  const chosenPreset = presets[presetName];
  const modelIds = collectManifestModelIds(manifest);
  const policy: CalibrationPolicy = {
    schemaVersion: 1,
    createdAt,
    preset: presetName,
    autoAccept: chosenPreset.autoAccept,
    autoReject: chosenPreset.autoReject,
    routeDisagreementsToDesk: true,
    goldenHash,
    goldenPath: basename(resolvedGoldenPath ?? 'golden-60.jsonl'),
    modelIds,
    presets,
    metrics
  };

  if (resolvedGoldenPath !== undefined) {
    const dir = dirname(resolvedGoldenPath);
    if (dir && dir !== '.') mkdirSync(dir, { recursive: true });
    writeFileSync(resolvedGoldenPath, goldenJsonl, 'utf8');
  }
  if (resolvedPolicyPath !== undefined) {
    const dir = dirname(resolvedPolicyPath);
    if (dir && dir !== '.') mkdirSync(dir, { recursive: true });
    writeFileSync(resolvedPolicyPath, JSON.stringify(policy, null, 2) + '\n', 'utf8');
  }

  return { policy, goldenJsonl, goldenHash };
}

export function verifyGoldenSetHash(
  goldenPath: string,
  expectedHash: string
): { ok: boolean; expectedHash: string; actualHash: string; content: string } {
  const bytes = readFileSync(goldenPath);
  const actualHash = createHash('sha256').update(bytes).digest('hex');
  const expected = typeof expectedHash === 'string' ? expectedHash : '';
  let ok = false;
  if (/^[0-9a-f]{64}$/.test(expected)) {
    const expectedBytes = Buffer.from(expected, 'hex');
    const actualBytes = Buffer.from(actualHash, 'hex');
    ok = expectedBytes.length === actualBytes.length && timingSafeEqual(expectedBytes, actualBytes);
  }
  return { ok, expectedHash: expected, actualHash, content: bytes.toString('utf8') };
}

interface GoldenLabelRow {
  sampleId: string;
  record: { kind: string; id: string };
  sourceId: string;
  label: CalibrationLabel;
}

function parseGoldenContent(content: string): GoldenLabelRow[] {
  const rows: GoldenLabelRow[] = [];
  const lines = content.split(/\r?\n/);
  lines.forEach((line, index) => {
    if (line.trim().length === 0) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`invalid golden JSON on line ${index + 1}: ${msg}`);
    }
    if (!isLoose(parsed)) throw new Error(`invalid golden JSON on line ${index + 1}: expected an object`);
    if (typeof parsed.sampleId !== 'string' || parsed.sampleId.length === 0) {
      throw new Error(`invalid golden JSON on line ${index + 1}: missing sampleId`);
    }
    if (!isLoose(parsed.record) || typeof parsed.record.kind !== 'string' || typeof parsed.record.id !== 'string') {
      throw new Error(`invalid golden JSON on line ${index + 1}: missing record`);
    }
    if (typeof parsed.sourceId !== 'string' || parsed.sourceId.length === 0) {
      throw new Error(`invalid golden JSON on line ${index + 1}: missing sourceId`);
    }
    let label: unknown = parsed.label;
    if (
      typeof label !== 'string' &&
      typeof parsed.verdictKey === 'string' &&
      (CALIBRATION_VERDICT_KEYS as readonly string[]).includes(parsed.verdictKey)
    ) {
      label = VERDICT_KEY_TO_LABEL[parsed.verdictKey as CalibrationVerdictKey];
    }
    if (!isCalibrationLabel(label)) {
      throw new Error(`invalid golden JSON on line ${index + 1}: invalid label`);
    }
    if (label === 'skipped') return;
    rows.push({
      sampleId: parsed.sampleId,
      record: { kind: parsed.record.kind, id: parsed.record.id },
      sourceId: parsed.sourceId,
      label
    });
  });
  return rows;
}

export function evaluateGoldenRegression(opts: {
  goldenPath: string;
  policy: CalibrationPolicy;
  alignments: readonly CalibrationAlignmentRecord[];
  maxFalseAcceptRateIncrease?: number;
  maxKappaDrop?: number;
  maxSupportedPrecisionDrop?: number;
  allowMissing?: boolean;
}): GoldenRegressionResult {
  const maxFalseAcceptRateIncrease = opts.maxFalseAcceptRateIncrease ?? 0.02;
  const maxKappaDrop = opts.maxKappaDrop ?? 0.05;
  const maxSupportedPrecisionDrop = opts.maxSupportedPrecisionDrop ?? 0.05;
  const allowMissing = opts.allowMissing ?? false;

  const verification = verifyGoldenSetHash(opts.goldenPath, opts.policy.goldenHash);
  if (!verification.ok) {
    const error = `Golden set SHA-256 hash mismatch: expected ${opts.policy.goldenHash}, got ${verification.actualHash}`;
    return {
      passed: false,
      hashVerified: false,
      expectedHash: opts.policy.goldenHash,
      actualHash: verification.actualHash,
      error,
      missingIds: [],
      failures: [error]
    };
  }

  let goldenRows: GoldenLabelRow[];
  try {
    goldenRows = parseGoldenContent(verification.content);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const error = `Golden set parse error: ${msg}`;
    return {
      passed: false,
      hashVerified: true,
      expectedHash: opts.policy.goldenHash,
      actualHash: verification.actualHash,
      error,
      missingIds: [],
      failures: [error]
    };
  }

  const groupsByKey = new Map<string, CalibrationGroup>();
  for (const group of groupCalibrationRecords(opts.alignments)) groupsByKey.set(group.key, group);

  const matched: CalibrationMetricRow[] = [];
  const missingIds: string[] = [];
  for (const row of goldenRows) {
    const key = calibrationItemKey(row.record, row.sourceId);
    const group = groupsByKey.get(key);
    if (!group) {
      missingIds.push(row.sampleId);
      continue;
    }
    const probability =
      typeof group.probability === 'number' && Number.isFinite(group.probability)
        ? clampProbability(group.probability)
        : null;
    matched.push({
      label: row.label,
      verdict: group.representative.verdict,
      probability,
      disagreement: group.disagreement
    });
  }

  const candidate = computeMetrics(matched, 0);
  const baselineRouting = opts.policy.presets[opts.policy.preset];
  const candidateRouting = computePreset(opts.policy.preset, opts.policy.autoAccept, opts.policy.autoReject, matched);

  const deltas = {
    supportedPrecisionDelta:
      candidate.supportedPrecision !== null && opts.policy.metrics.supportedPrecision !== null
        ? candidate.supportedPrecision - opts.policy.metrics.supportedPrecision
        : null,
    kappaDelta:
      candidate.kappa !== null && opts.policy.metrics.kappa !== null
        ? candidate.kappa - opts.policy.metrics.kappa
        : null,
    falseAcceptRateDelta: candidateRouting.falseAcceptRate - baselineRouting.falseAcceptRate,
    falseRejectRateDelta: candidateRouting.falseRejectRate - baselineRouting.falseRejectRate,
    deskRouteRateDelta: candidateRouting.deskRouteRate - baselineRouting.deskRouteRate
  };

  const failures: string[] = [];
  if (!allowMissing && missingIds.length > 0) {
    failures.push(`missing alignment(s) for golden sample(s): ${missingIds.join(', ')}`);
  }
  if (deltas.falseAcceptRateDelta > maxFalseAcceptRateIncrease) {
    failures.push(
      `false accept rate increased by ${deltas.falseAcceptRateDelta.toFixed(4)} (max ${maxFalseAcceptRateIncrease})`
    );
  }
  if (deltas.kappaDelta !== null && deltas.kappaDelta < -maxKappaDrop) {
    failures.push(`kappa dropped by ${(-deltas.kappaDelta).toFixed(4)} (max ${maxKappaDrop})`);
  }
  if (deltas.supportedPrecisionDelta !== null && deltas.supportedPrecisionDelta < -maxSupportedPrecisionDrop) {
    failures.push(
      `supported precision dropped by ${(-deltas.supportedPrecisionDelta).toFixed(4)} (max ${maxSupportedPrecisionDrop})`
    );
  }

  return {
    passed: failures.length === 0,
    hashVerified: true,
    expectedHash: opts.policy.goldenHash,
    actualHash: verification.actualHash,
    baseline: opts.policy.metrics,
    candidate,
    candidateRouting,
    baselineRouting,
    deltas,
    missingIds,
    failures
  };
}
