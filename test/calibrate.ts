/**
 * test/calibrate.ts: blinded calibration workflow, desk verdict key 6 and
 * frozen golden regression set.
 *
 * Covers the stratified 60-record sampler (deterministic seeds, exact bucket
 * quotas, spillover, blind order, no scored fields in cards), multi-model
 * grouping and disagreement detection, pause/resume label ledger without
 * touching data/*.yaml, key 6 contradicted on the Verification Desk, the
 * blinded card view, threshold fitting with Cohen's kappa reuse and Wilson
 * intervals, golden regression verification and the calibrate CLI end to end.
 * Every temp directory is removed in a finally.
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parse as parseYaml } from 'yaml';
import { createEngine } from '../src/engine.ts';
import { ruritania } from '../examples/ruritania/deployment.ts';
import { verifiedGrounded } from '../src/kernel/rules.ts';
import { applyDeskVerdict } from '../src/ops/desk.ts';
import {
  ALIGNMENT_CLASSES,
  CALIBRATION_BUCKETS,
  CALIBRATION_VERDICT_KEYS,
  VERDICT_KEY_TO_LABEL,
  calibrationItemKey,
  parseAlignmentInput,
  readAlignmentFile,
  recordProbability,
  classifyCalibrationBucket,
  prepareCalibrationSample,
  loadCalibrationSample,
  buildBlindedCardView,
  recordCalibrationLabel,
  loadCalibrationLabels,
  latestLabelsBySampleId,
  pendingCalibrationCards,
  wilsonInterval,
  routeWithPolicy,
  fitCalibrationPolicy,
  verifyGoldenSetHash,
  evaluateGoldenRegression,
  type BlindCalibrationCard,
  type CalibrationAlignmentRecord,
  type CalibrationAlignmentVerdict,
  type CalibrationBucket,
  type CalibrationLabelEntry,
  type CalibrationPolicy,
  type CalibrationSampleManifest,
  type CalibrationSlotResult,
  type CalibrationVerdictKey,
  type HiddenCalibrationScore,
  type PolicyPresetName
} from '../src/ops/calibrate.ts';
import { cohensKappa } from '../src/studies/aggregate.ts';
import { loadDeployment } from '../src/ops/loader.ts';
import { startSiteServer } from '../src/site/serve.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const BIN = join(ROOT, 'bin', 'deepepisteme.js');

let failures = 0;
let passes = 0;
const tempDirs: string[] = [];

function assert(name: string, cond: boolean, detail = ''): void {
  if (cond) {
    passes++;
    console.log('  ok    ' + name);
  } else {
    failures++;
    console.error('  FAIL  ' + name + (detail ? ': ' + detail : ''));
  }
}

function tempDir(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'deepepisteme-calibrate-' + label + '-'));
  tempDirs.push(dir);
  return dir;
}

function cleanup(): void {
  for (const dir of tempDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best effort: a leftover temp dir is reported by the gate below.
    }
  }
}

function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function sha256File(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function throws(fn: () => unknown): boolean {
  try {
    fn();
    return false;
  } catch {
    return true;
  }
}

function runCli(args: readonly string[], timeout = 30000) {
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout
  });
}

function parseRows(text: string): Record<string, unknown>[] {
  const parsed = parseYaml(text);
  return Array.isArray(parsed) ? (parsed as Record<string, unknown>[]) : [];
}

function snapshotDir(dir: string): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  const walk = (current: string, rel: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      const nextRel = rel ? rel + '/' + entry.name : entry.name;
      if (entry.isDirectory()) walk(full, nextRel);
      else if (entry.isFile()) files.set(nextRel, readFileSync(full));
    }
  };
  if (existsSync(dir)) walk(dir, '');
  return files;
}

function snapshotDiff(before: Map<string, Buffer>, after: Map<string, Buffer>): string {
  const problems: string[] = [];
  for (const [rel, content] of before) {
    const other = after.get(rel);
    if (!other) problems.push('missing ' + rel);
    else if (!content.equals(other)) problems.push('changed ' + rel);
  }
  for (const rel of after.keys()) {
    if (!before.has(rel)) problems.push('added ' + rel);
  }
  return problems.join('; ');
}

const DATASET_HASH = sha256Text('calibrate-fixture-dataset');
const RUBRIC_HASH = sha256Text('calibrate-fixture-rubric');
const EVALUATED_AT = '2026-06-01T00:00:00.000Z';
const CANARY_MODEL = 'canary-secret-model-xyz';
const CANARY_SECOND_MODEL = 'canary-second-model-xyz';

const FORBIDDEN_BLIND_KEYS: ReadonlySet<string> = new Set([
  'hidden',
  'bucket',
  'modelId',
  'modelIds',
  'modelFamily',
  'modelVerdict',
  'probability',
  'confidence',
  'disagreement',
  'policyRoute',
  'rubricHash',
  'flag',
  'basis',
  'verification'
]);

const BLIND_FORBIDDEN_VALUES: readonly string[] = [
  CANARY_MODEL,
  CANARY_SECOND_MODEL,
  'high-accept',
  'high-reject',
  'ambiguous',
  'disagreement'
];

let fixtureSeq = 0;

function fixtureAlignment(
  record: { kind: string; id: string },
  sourceId: string,
  verdict: CalibrationAlignmentVerdict,
  probability: number | null,
  opts: {
    modelId?: string;
    modelFamily?: string;
    disagreement?: boolean;
    quote?: string;
    flag?: string;
  } = {}
): CalibrationAlignmentRecord {
  fixtureSeq += 1;
  const modelId = opts.modelId ?? 'model-a';
  const modelFamily =
    opts.modelFamily ??
    (modelId === 'model-b'
      ? 'family-b'
      : modelId === CANARY_MODEL
        ? 'canary-family-one'
        : modelId === CANARY_SECOND_MODEL
          ? 'canary-family-two'
          : 'family-a');
  const quote = opts.quote ?? 'The cited gazette records the appointment.';
  const slot: CalibrationSlotResult = {
    slot: 'claim',
    verdict,
    span: {
      quote,
      startByte: 0,
      endByte: Buffer.byteLength(quote, 'utf8')
    },
    flag: opts.flag ?? 'model-flag'
  };
  if (probability !== null) {
    slot.probability = probability;
    slot.confidence = Math.min(1, Math.max(0, probability));
  }
  return {
    id: 'align-' + fixtureSeq,
    record: { kind: record.kind, id: record.id },
    sourceId,
    captureHash: sha256Text(sourceId),
    datasetHash: DATASET_HASH,
    modelId,
    modelFamily,
    rubricHash: RUBRIC_HASH,
    evaluatedAt: EVALUATED_AT,
    verdict,
    slots: [slot],
    ...(opts.disagreement !== undefined ? { disagreement: opts.disagreement } : {})
  };
}

function alignmentPool(
  counts: { accept: number; reject: number; ambiguous: number; disagreement: number },
  prefix: string
): CalibrationAlignmentRecord[] {
  const out: CalibrationAlignmentRecord[] = [];
  for (let i = 0; i < counts.accept; i++) {
    out.push(
      fixtureAlignment(
        { kind: 'person', id: prefix + '-acc-' + i },
        'src-' + prefix + '-acc-' + i,
        'supported',
        0.92
      )
    );
  }
  for (let i = 0; i < counts.reject; i++) {
    out.push(
      fixtureAlignment(
        { kind: 'person', id: prefix + '-rej-' + i },
        'src-' + prefix + '-rej-' + i,
        'contradicted',
        0.08
      )
    );
  }
  for (let i = 0; i < counts.ambiguous; i++) {
    out.push(
      fixtureAlignment(
        { kind: 'event', id: prefix + '-amb-' + i },
        'src-' + prefix + '-amb-' + i,
        'partly',
        0.55
      )
    );
  }
  for (let i = 0; i < counts.disagreement; i++) {
    const record = { kind: 'relationship', id: prefix + '-dis-' + i };
    const sourceId = 'src-' + prefix + '-dis-' + i;
    out.push(
      fixtureAlignment(record, sourceId, 'supported', 0.90, {
        modelId: 'model-a',
        modelFamily: 'family-a'
      })
    );
    out.push(
      fixtureAlignment(record, sourceId, 'contradicted', 0.10, {
        modelId: 'model-b',
        modelFamily: 'family-b'
      })
    );
  }
  return out;
}

function fitterAlignments(): CalibrationAlignmentRecord[] {
  const out: CalibrationAlignmentRecord[] = [];
  for (let i = 0; i < 15; i++) {
    out.push(
      fixtureAlignment({ kind: 'person', id: 'fit-ha-' + i }, 'src-fit-ha-' + i, 'supported', 0.92)
    );
  }
  for (let i = 0; i < 10; i++) {
    out.push(
      fixtureAlignment(
        { kind: 'position', id: 'fit-hrc-' + i },
        'src-fit-hrc-' + i,
        'contradicted',
        0.08
      )
    );
  }
  for (let i = 0; i < 5; i++) {
    out.push(
      fixtureAlignment(
        { kind: 'position', id: 'fit-hrn-' + i },
        'src-fit-hrn-' + i,
        'not-stated',
        0.12
      )
    );
  }
  for (let i = 0; i < 10; i++) {
    out.push(
      fixtureAlignment({ kind: 'event', id: 'fit-ambp-' + i }, 'src-fit-ambp-' + i, 'partly', 0.55)
    );
  }
  for (let i = 0; i < 5; i++) {
    out.push(
      fixtureAlignment({ kind: 'event', id: 'fit-ambs-' + i }, 'src-fit-ambs-' + i, 'supported', 0.50)
    );
  }
  for (let i = 0; i < 5; i++) {
    out.push(
      fixtureAlignment(
        { kind: 'person', id: 'fit-ambu-' + i },
        'src-fit-ambu-' + i,
        'unreadable',
        0.50
      )
    );
  }
  for (let i = 0; i < 10; i++) {
    const record = { kind: 'relationship', id: 'fit-dis-' + i };
    const sourceId = 'src-fit-dis-' + i;
    out.push(
      fixtureAlignment(record, sourceId, 'supported', 0.90, {
        modelId: 'model-a',
        modelFamily: 'family-a'
      })
    );
    out.push(
      fixtureAlignment(record, sourceId, 'contradicted', 0.10, {
        modelId: 'model-b',
        modelFamily: 'family-b'
      })
    );
  }
  return out;
}

function degradeAlignment(record: CalibrationAlignmentRecord): CalibrationAlignmentRecord {
  let verdict: CalibrationAlignmentVerdict;
  let probability: number;
  if (record.verdict === 'supported') {
    verdict = 'contradicted';
    probability = 0.05;
  } else if (record.verdict === 'partly') {
    verdict = 'partly';
    probability = 0.55;
  } else {
    verdict = 'supported';
    probability = 0.95;
  }
  return {
    ...record,
    verdict,
    slots: record.slots.map((slot) => ({
      ...slot,
      verdict,
      probability,
      confidence: probability
    }))
  };
}

function mustHidden(manifest: CalibrationSampleManifest, sampleId: string): HiddenCalibrationScore {
  const hidden = manifest.hidden[sampleId];
  if (!hidden) throw new Error('missing hidden score for ' + sampleId);
  return hidden;
}

function forbiddenKeysIn(
  value: unknown,
  forbidden: ReadonlySet<string> = FORBIDDEN_BLIND_KEYS
): string[] {
  const found: string[] = [];
  const visit = (node: unknown, path: string): void => {
    if (Array.isArray(node)) {
      node.forEach((item, index) => visit(item, path + '[' + index + ']'));
      return;
    }
    if (!node || typeof node !== 'object') return;
    for (const [key, child] of Object.entries(node as Record<string, unknown>)) {
      if (forbidden.has(key)) found.push(path + '.' + key);
      visit(child, path + '.' + key);
    }
  };
  visit(value, '$');
  return found;
}

function blindLeaksInBody(bodyText: string): string[] {
  const leaks: string[] = [];
  for (const needle of BLIND_FORBIDDEN_VALUES) {
    if (bodyText.includes(needle)) leaks.push('raw body contains "' + needle + '"');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch (err) {
    leaks.push('response is not valid JSON: ' + (err instanceof Error ? err.message : String(err)));
    return leaks;
  }
  for (const keyPath of forbiddenKeysIn(parsed)) leaks.push('forbidden key ' + keyPath);
  return leaks;
}

function emptyCountMatrix(): Record<CalibrationAlignmentVerdict, Record<CalibrationAlignmentVerdict, number>> {
  const matrix = {} as Record<CalibrationAlignmentVerdict, Record<CalibrationAlignmentVerdict, number>>;
  for (const human of ALIGNMENT_CLASSES) {
    const row = {} as Record<CalibrationAlignmentVerdict, number>;
    for (const model of ALIGNMENT_CLASSES) row[model] = 0;
    matrix[human] = row;
  }
  return matrix;
}

function recordLabel(
  manifest: CalibrationSampleManifest,
  labelsPath: string,
  sampleId: string,
  verdict: CalibrationVerdictKey,
  opts: { seconds?: number; note?: string; reviewer?: string; date?: string; recordedAt?: string } = {}
): CalibrationLabelEntry {
  return recordCalibrationLabel(labelsPath, {
    manifest,
    sampleId,
    verdict,
    reviewer: opts.reviewer ?? 'blinded-reviewer',
    date: opts.date ?? '2026-06-01',
    seconds: opts.seconds ?? 20,
    ...(opts.note !== undefined ? { note: opts.note } : {}),
    recordedAt: opts.recordedAt ?? '2026-06-01T12:00:00.000Z'
  });
}

function testConstantsParsingAndBuckets(): void {
  assert(
    'ALIGNMENT_CLASSES lists the five alignment classes in order',
    sameJson(ALIGNMENT_CLASSES, ['supported', 'partly', 'contradicted', 'not-stated', 'unreadable'])
  );
  assert(
    'CALIBRATION_VERDICT_KEYS lists keys 1 through 6 and s in order',
    sameJson(CALIBRATION_VERDICT_KEYS, ['1', '2', '3', '4', '5', '6', 's'])
  );
  assert(
    'CALIBRATION_BUCKETS lists the four stratification buckets in order',
    sameJson(CALIBRATION_BUCKETS, ['high-accept', 'high-reject', 'ambiguous', 'disagreement'])
  );
  const expectedLabels: Record<CalibrationVerdictKey, string> = {
    '1': 'supported',
    '2': 'partly',
    '3': 'not-stated',
    '4': 'unreadable',
    '5': 'contested',
    '6': 'contradicted',
    s: 'skipped'
  };
  assert(
    'VERDICT_KEY_TO_LABEL maps every calibration key to its label',
    CALIBRATION_VERDICT_KEYS.every((key) => VERDICT_KEY_TO_LABEL[key] === expectedLabels[key]) &&
      Object.keys(VERDICT_KEY_TO_LABEL).length === CALIBRATION_VERDICT_KEYS.length
  );
  assert(
    'calibrationItemKey joins kind, record id and source id',
    calibrationItemKey({ kind: 'person', id: 'elena-varn' }, 'gazette-1') ===
      'person:elena-varn:gazette-1'
  );

  const sample = [
    fixtureAlignment({ kind: 'person', id: 'parse-1' }, 'src-parse-1', 'supported', 0.9),
    fixtureAlignment({ kind: 'event', id: 'parse-2' }, 'src-parse-2', 'contradicted', 0.1),
    fixtureAlignment({ kind: 'event', id: 'parse-3' }, 'src-parse-3', 'not-stated', null)
  ];
  const fromArray = parseAlignmentInput(JSON.stringify(sample));
  assert(
    'parseAlignmentInput reads a JSON array of alignment records',
    fromArray.length === sample.length && sameJson(fromArray, sample)
  );
  const jsonl = '\n' + sample.map((item) => JSON.stringify(item)).join('\r\n\n') + '\r\n\n';
  const fromJsonl = parseAlignmentInput(jsonl);
  assert(
    'parseAlignmentInput reads blank-separated JSONL lines',
    fromJsonl.length === sample.length && sameJson(fromJsonl, sample)
  );
  assert(
    'parseAlignmentInput rejects invalid JSON, missing fields and empty input',
    throws(() => parseAlignmentInput('{not json')) &&
      throws(() => parseAlignmentInput(JSON.stringify([{ id: 'only-an-id' }]))) &&
      throws(() => parseAlignmentInput('   \n'))
  );

  const fileDir = tempDir('alignment-file');
  const arrayPath = join(fileDir, 'alignments.json');
  const jsonlPath = join(fileDir, 'alignments.jsonl');
  writeFileSync(arrayPath, JSON.stringify(sample), 'utf8');
  writeFileSync(jsonlPath, sample.map((item) => JSON.stringify(item)).join('\n') + '\n', 'utf8');
  const readA = readAlignmentFile(arrayPath);
  const readB = readAlignmentFile(jsonlPath);
  assert(
    'readAlignmentFile reads JSON arrays and JSONL files',
    readA.length === sample.length &&
      readB.length === sample.length &&
      sameJson(readA, sample) &&
      sameJson(readB, sample)
  );

  const baseRecord = fixtureAlignment(
    { kind: 'person', id: 'prob-record' },
    'src-prob',
    'supported',
    null
  );
  const withSlots = (slots: CalibrationSlotResult[]): CalibrationAlignmentRecord => ({
    ...baseRecord,
    slots
  });
  assert(
    'recordProbability takes the minimum finite slot probability',
    recordProbability(
      withSlots([
        { slot: 'a', verdict: 'supported', probability: 0.8 },
        { slot: 'b', verdict: 'supported', probability: 0.3 }
      ])
    ) === 0.3
  );
  assert(
    'recordProbability clamps each slot probability to [0,1]',
    recordProbability(
      withSlots([
        { slot: 'a', verdict: 'supported', probability: 2 },
        { slot: 'b', verdict: 'supported', probability: -1 }
      ])
    ) === 0
  );
  assert(
    'recordProbability ignores non-finite probabilities and returns null when none exist',
    recordProbability(
      withSlots([
        { slot: 'a', verdict: 'supported', probability: Number.NaN },
        { slot: 'b', verdict: 'supported', probability: Number.POSITIVE_INFINITY }
      ])
    ) === null &&
      recordProbability(withSlots([{ slot: 'a', verdict: 'supported' }])) === null
  );

  const bucketRecord = (verdict: CalibrationAlignmentVerdict): CalibrationAlignmentRecord =>
    fixtureAlignment({ kind: 'person', id: 'bucket-' + verdict }, 'src-bucket-' + verdict, verdict, null);
  assert(
    'classifyCalibrationBucket: explicit disagreement wins',
    classifyCalibrationBucket(bucketRecord('supported'), 0.99, true) === 'disagreement'
  );
  assert(
    'classifyCalibrationBucket: supported at or above 0.85 is high-accept',
    classifyCalibrationBucket(bucketRecord('supported'), 0.85, false) === 'high-accept' &&
      classifyCalibrationBucket(bucketRecord('supported'), 0.92, false) === 'high-accept'
  );
  assert(
    'classifyCalibrationBucket: contradicted and not-stated are high-reject regardless of probability',
    classifyCalibrationBucket(bucketRecord('contradicted'), 0.99, false) === 'high-reject' &&
      classifyCalibrationBucket(bucketRecord('not-stated'), 0.99, false) === 'high-reject'
  );
  assert(
    'classifyCalibrationBucket: probabilities at or below 0.25 are high-reject',
    classifyCalibrationBucket(bucketRecord('supported'), 0.25, false) === 'high-reject' &&
      classifyCalibrationBucket(bucketRecord('partly'), 0.1, false) === 'high-reject'
  );
  assert(
    'classifyCalibrationBucket: middle band and other cases are ambiguous',
    classifyCalibrationBucket(bucketRecord('partly'), 0.55, false) === 'ambiguous' &&
      classifyCalibrationBucket(bucketRecord('supported'), 0.5, false) === 'ambiguous' &&
      classifyCalibrationBucket(bucketRecord('unreadable'), 0.5, false) === 'ambiguous' &&
      classifyCalibrationBucket(bucketRecord('supported'), 0.84, false) === 'ambiguous' &&
      classifyCalibrationBucket(bucketRecord('supported'), null, false) === 'ambiguous'
  );
}

function testSampler(): void {
  const createdAt = '2026-06-01T00:00:00.000Z';
  const pool = alignmentPool({ accept: 25, reject: 25, ambiguous: 30, disagreement: 15 }, 'pool');
  const manifest = prepareCalibrationSample(pool, { seed: 'stratified-seed', createdAt });

  assert(
    'sampler: default target size is 60 and actual size matches',
    manifest.schemaVersion === 1 &&
      manifest.createdAt === createdAt &&
      manifest.seed === 'stratified-seed' &&
      manifest.targetSize === 60 &&
      manifest.actualSize === 60 &&
      manifest.cards.length === 60,
    JSON.stringify({
      schemaVersion: manifest.schemaVersion,
      targetSize: manifest.targetSize,
      actualSize: manifest.actualSize,
      cards: manifest.cards.length
    })
  );
  assert(
    'sampler: exact 15/15/20/10 bucket counts on a 95-group pool',
    manifest.bucketCounts['high-accept'] === 15 &&
      manifest.bucketCounts['high-reject'] === 15 &&
      manifest.bucketCounts.ambiguous === 20 &&
      manifest.bucketCounts.disagreement === 10 &&
      Object.values(manifest.bucketCounts).reduce((sum, count) => sum + count, 0) === 60,
    JSON.stringify(manifest.bucketCounts)
  );
  assert(
    'sampler: sorted unique model ids and dataset hash are carried',
    sameJson(manifest.modelIds, ['model-a', 'model-b']) &&
      manifest.datasetHash === DATASET_HASH &&
      typeof manifest.datasetHash === 'string'
  );

  const cardIds = manifest.cards.map((card) => card.sampleId);
  const expectedIds = Array.from({ length: 60 }, (_, i) => 'card-' + String(i + 1).padStart(3, '0'));
  assert(
    'sampler: cards are numbered card-001 to card-060 with contiguous indexes',
    sameJson(cardIds, expectedIds) &&
      manifest.cards.every((card, index) => card.index === index) &&
      new Set(cardIds).size === 60
  );
  assert(
    'sampler: hidden map has exactly one score per card',
    Object.keys(manifest.hidden).length === 60 &&
      cardIds.every((id) => Object.prototype.hasOwnProperty.call(manifest.hidden, id))
  );
  const cardItemKeys = manifest.cards.map((card) => calibrationItemKey(card.record, card.sourceId));
  assert(
    'sampler: selected cards cover 60 distinct item keys',
    new Set(cardItemKeys).size === 60,
    String(new Set(cardItemKeys).size)
  );

  const hiddenBuckets = manifest.cards.map((card) => mustHidden(manifest, card.sampleId).bucket);
  const hiddenCounts: Record<CalibrationBucket, number> = {
    'high-accept': 0,
    'high-reject': 0,
    ambiguous: 0,
    disagreement: 0
  };
  for (const bucket of hiddenBuckets) hiddenCounts[bucket] += 1;
  assert(
    'sampler: bucketCounts match hidden bucket distribution',
    sameJson(hiddenCounts, manifest.bucketCounts),
    JSON.stringify({ computed: hiddenCounts, recorded: manifest.bucketCounts })
  );
  let transitions = 0;
  for (let i = 1; i < hiddenBuckets.length; i++) {
    if (hiddenBuckets[i] !== hiddenBuckets[i - 1]) transitions += 1;
  }
  assert(
    'sampler: cards are shuffled out of bucket blocks into blind order',
    new Set(hiddenBuckets).size === 4 && transitions >= 10,
    'distinct=' + String(new Set(hiddenBuckets).size) + ' transitions=' + String(transitions)
  );

  const allowedCardKeys = ['captureHash', 'datasetHash', 'index', 'record', 'sampleId', 'slots', 'sourceId'];
  const cardKeyProblems = manifest.cards.filter((card) => !sameJson(Object.keys(card).sort(), allowedCardKeys));
  assert(
    'sampler: cards carry only the blind allow-listed top-level keys',
    cardKeyProblems.length === 0,
    cardKeyProblems.slice(0, 3).map((card) => card.sampleId + ':' + Object.keys(card).join(',')).join(' ')
  );
  assert(
    'sampler: cards recursively contain zero forbidden scored or standing keys',
    forbiddenKeysIn(manifest.cards).length === 0,
    forbiddenKeysIn(manifest.cards).join(', ')
  );
  const cardSlotProblems: string[] = [];
  for (const card of manifest.cards) {
    for (const slot of card.slots) {
      for (const key of ['verdict', 'probability', 'confidence', 'flag']) {
        if (Object.prototype.hasOwnProperty.call(slot, key)) {
          cardSlotProblems.push(card.sampleId + '.' + key);
        }
      }
    }
  }
  assert(
    'sampler: card slots strip verdict, probability, confidence and flag',
    cardSlotProblems.length === 0,
    cardSlotProblems.join(', ')
  );
  const cardsText = JSON.stringify(manifest.cards);
  const leakedCardTokens = [
    'model-a',
    'model-b',
    'model-flag',
    'supported',
    'partly',
    'contradicted',
    'not-stated',
    'unreadable',
    'high-accept',
    'high-reject',
    'ambiguous',
    'disagreement'
  ].filter((token) => cardsText.includes(token));
  assert(
    'sampler: serialized cards contain no model ids, verdicts, buckets or flags',
    leakedCardTokens.length === 0,
    leakedCardTokens.join(', ')
  );

  let hiddenProblems = '';
  for (const card of manifest.cards) {
    const hidden = mustHidden(manifest, card.sampleId);
    if (!hidden.modelId || !Array.isArray(hidden.modelIds) || hidden.modelIds.length === 0) {
      hiddenProblems = card.sampleId + ' missing model ids';
      break;
    }
    if (!ALIGNMENT_CLASSES.includes(hidden.modelVerdict)) {
      hiddenProblems = card.sampleId + ' invalid model verdict';
      break;
    }
    if (hidden.bucket === 'disagreement') {
      if (hidden.disagreement !== true || hidden.modelIds.length < 2) {
        hiddenProblems = card.sampleId + ' disagreement metadata mismatch';
        break;
      }
    } else if (hidden.disagreement !== false) {
      hiddenProblems = card.sampleId + ' unexpected disagreement flag';
      break;
    }
  }
  assert('sampler: hidden scores retain complete model metadata and bucket rules', hiddenProblems === '', hiddenProblems);
  const hiddenSample = manifest.cards
    .map((card) => mustHidden(manifest, card.sampleId))
    .find((hidden) => hidden.bucket === 'high-accept');
  assert(
    'sampler: hidden slots keep verdict, probability, confidence and flag',
    hiddenSample !== undefined &&
      hiddenSample.modelVerdict === 'supported' &&
      hiddenSample.probability === 0.92 &&
      hiddenSample.rubricHash === RUBRIC_HASH &&
      hiddenSample.evaluatedAt === EVALUATED_AT &&
      hiddenSample.slots[0]?.verdict === 'supported' &&
      hiddenSample.slots[0]?.probability === 0.92 &&
      hiddenSample.slots[0]?.confidence === 0.92 &&
      hiddenSample.slots[0]?.flag === 'model-flag',
    JSON.stringify(hiddenSample ?? null)
  );
  const hiddenDisagreement = manifest.cards
    .map((card) => mustHidden(manifest, card.sampleId))
    .find((hidden) => hidden.bucket === 'disagreement');
  assert(
    'sampler: disagreement hidden score names both models and canonical representative',
    hiddenDisagreement !== undefined &&
      hiddenDisagreement.disagreement === true &&
      sameJson(hiddenDisagreement.modelIds, ['model-a', 'model-b']) &&
      hiddenDisagreement.modelId === 'model-a' &&
      hiddenDisagreement.modelVerdict === 'supported',
    JSON.stringify(hiddenDisagreement ?? null)
  );

  const repeat = prepareCalibrationSample(pool, { seed: 'stratified-seed', createdAt });
  assert('sampler: same seed and timestamp produce an identical manifest', sameJson(repeat, manifest));
  const otherSeed = prepareCalibrationSample(pool, { seed: 'different-seed', createdAt });
  assert(
    'sampler: a different seed changes selection or blind order while keeping quotas',
    !sameJson(otherSeed, manifest) &&
      sameJson(otherSeed.bucketCounts, manifest.bucketCounts) &&
      otherSeed.actualSize === 60
  );

  const fileDir = tempDir('sample-file');
  const outPath = join(fileDir, 'nested', 'sample-60.json');
  const written = prepareCalibrationSample(pool, {
    seed: 'written-seed',
    createdAt,
    outPath
  });
  assert('sampler: outPath writes formatted JSON ending with a newline', existsSync(outPath) && readFileSync(outPath, 'utf8').endsWith('\n'));
  const loaded = loadCalibrationSample(outPath);
  assert('sampler: written manifest round-trips through loadCalibrationSample', sameJson(loaded, written));

  const spillPool = alignmentPool({ accept: 10, reject: 10, ambiguous: 80, disagreement: 0 }, 'spill');
  const spill = prepareCalibrationSample(spillPool, {
    targetSize: 60,
    seed: 'spill-seed',
    createdAt
  });
  assert(
    'spillover: single-model pool fills 60 cards with 10 accept, 10 reject and 40 ambiguous',
    spill.actualSize === 60 &&
      spill.cards.length === 60 &&
      spill.bucketCounts['high-accept'] === 10 &&
      spill.bucketCounts['high-reject'] === 10 &&
      spill.bucketCounts.disagreement === 0 &&
      spill.bucketCounts.ambiguous === 40,
    JSON.stringify(spill.bucketCounts)
  );
  assert(
    'spillover: single-model pool has zero disagreements and unique cards',
    sameJson(spill.modelIds, ['model-a']) &&
      spill.cards.every((card) => {
        const hidden = mustHidden(spill, card.sampleId);
        return hidden.disagreement === false && sameJson(hidden.modelIds, ['model-a']);
      }) &&
      new Set(spill.cards.map((card) => calibrationItemKey(card.record, card.sourceId))).size === 60
  );
}

function testGroupingAndDisagreement(): void {
  const createdAt = '2026-06-01T00:00:00.000Z';
  const record = { kind: 'person', id: 'group-p1' };
  const sourceId = 'src-group-1';

  const disagreePair = [
    fixtureAlignment(record, sourceId, 'supported', 0.92, { modelId: 'model-a', modelFamily: 'family-a' }),
    fixtureAlignment(record, sourceId, 'contradicted', 0.08, { modelId: 'model-b', modelFamily: 'family-b' })
  ];
  const disagreeManifest = prepareCalibrationSample(disagreePair, { seed: 'group-dis', createdAt });
  const disagreeHidden = mustHidden(disagreeManifest, disagreeManifest.cards[0]!.sampleId);
  assert(
    'grouping: two models with different verdicts on one item form a disagreement card',
    disagreeManifest.actualSize === 1 &&
      disagreeManifest.bucketCounts.disagreement === 1 &&
      disagreeHidden.bucket === 'disagreement' &&
      disagreeHidden.disagreement === true &&
      sameJson(disagreeHidden.modelIds, ['model-a', 'model-b']) &&
      disagreeHidden.modelId === 'model-a' &&
      disagreeHidden.modelVerdict === 'supported' &&
      disagreeHidden.probability === 0.92 &&
      disagreeHidden.modelFamily === 'family-a',
    JSON.stringify(disagreeHidden)
  );
  assert(
    'grouping: cards never expose model ids from grouped predictions',
    !JSON.stringify(disagreeManifest.cards).includes('model-a') &&
      !JSON.stringify(disagreeManifest.cards).includes('model-b')
  );

  const agreePair = [
    fixtureAlignment(record, sourceId, 'partly', 0.55, { modelId: 'model-a', modelFamily: 'family-a' }),
    fixtureAlignment(record, sourceId, 'partly', 0.60, { modelId: 'model-b', modelFamily: 'family-b' })
  ];
  const agreeManifest = prepareCalibrationSample(agreePair, { seed: 'group-agree', createdAt });
  const agreeHidden = mustHidden(agreeManifest, agreeManifest.cards[0]!.sampleId);
  assert(
    'grouping: two models that agree are not marked as disagreement',
    agreeManifest.actualSize === 1 &&
      agreeHidden.disagreement === false &&
      agreeHidden.bucket === 'ambiguous' &&
      sameJson(agreeHidden.modelIds, ['model-a', 'model-b']) &&
      agreeHidden.modelId === 'model-a' &&
      agreeHidden.modelVerdict === 'partly' &&
      agreeHidden.probability === 0.55,
    JSON.stringify(agreeHidden)
  );

  const flaggedOnly = fixtureAlignment(record, sourceId, 'supported', 0.99, {
    modelId: 'model-a',
    disagreement: true
  });
  const flaggedManifest = prepareCalibrationSample([flaggedOnly], { seed: 'group-flag', createdAt });
  const flaggedHidden = mustHidden(flaggedManifest, flaggedManifest.cards[0]!.sampleId);
  assert(
    'grouping: an explicit disagreement flag forces the disagreement bucket',
    flaggedManifest.actualSize === 1 &&
      flaggedHidden.bucket === 'disagreement' &&
      flaggedHidden.disagreement === true &&
      flaggedHidden.modelVerdict === 'supported' &&
      sameJson(flaggedHidden.modelIds, ['model-a'])
  );

  const familyPair = [
    fixtureAlignment(record, sourceId, 'supported', 0.92, {
      modelId: 'model-a',
      modelFamily: 'family-a'
    }),
    fixtureAlignment(record, sourceId, 'contradicted', 0.08, {
      modelId: 'model-a',
      modelFamily: 'family-b'
    })
  ];
  const familyManifest = prepareCalibrationSample(familyPair, { seed: 'group-family', createdAt });
  const familyHidden = mustHidden(familyManifest, familyManifest.cards[0]!.sampleId);
  assert(
    'grouping: differing model families with differing verdicts are a disagreement',
    familyHidden.disagreement === true &&
      familyHidden.bucket === 'disagreement' &&
      sameJson(familyHidden.modelIds, ['model-a'])
  );

  const sameRecordDifferentSource = [
    fixtureAlignment(record, 'src-left', 'supported', 0.95, { modelId: 'model-a' }),
    fixtureAlignment(record, 'src-right', 'contradicted', 0.05, { modelId: 'model-a' })
  ];
  const separateManifest = prepareCalibrationSample(sameRecordDifferentSource, {
    seed: 'group-separate',
    createdAt
  });
  const separateBuckets = separateManifest.cards
    .map((card) => mustHidden(separateManifest, card.sampleId).bucket)
    .sort();
  assert(
    'grouping: the same record cited to different sources stays in separate item groups',
    separateManifest.actualSize === 2 &&
      sameJson(separateBuckets, ['high-accept', 'high-reject']) &&
      separateManifest.cards.every((card) => {
        const hidden = mustHidden(separateManifest, card.sampleId);
        return hidden.disagreement === false && hidden.modelIds.length === 1;
      }),
    JSON.stringify(separateManifest.bucketCounts)
  );
}

function testPauseResume(): void {
  const work = tempDir('pause');
  const dataDir = join(work, 'data');
  mkdirSync(join(dataDir, 'nested'), { recursive: true });
  writeFileSync(
    join(dataDir, 'people.yaml'),
    '- id: resume-person\n  name_en: Resume Person\n  layers: [political]\n  confidence: B\n  sources: [resume-source]\n',
    'utf8'
  );
  writeFileSync(
    join(dataDir, 'nested', 'sources.yaml'),
    '- id: resume-source\n  title: Resume Source\n  publisher: Gazette\n  date: "2024-01-01"\n  url: https://example.invalid/resume\n  tier: 1\n',
    'utf8'
  );
  const beforeData = snapshotDir(dataDir);

  const calDir = join(work, 'calibration');
  const labelsPath = join(calDir, 'labels.jsonl');
  const samplePath = join(calDir, 'sample-60.json');
  const pool = alignmentPool({ accept: 20, reject: 20, ambiguous: 25, disagreement: 8 }, 'resume');
  const prepared = prepareCalibrationSample(pool, {
    seed: 'resume-seed',
    createdAt: '2026-06-01T00:00:00.000Z',
    outPath: samplePath
  });
  const manifest = loadCalibrationSample(samplePath);
  assert('resume: loaded manifest matches the prepared 60-card sample', sameJson(manifest, prepared) && manifest.actualSize === 60);
  assert(
    'resume: labels file is absent before any label is recorded',
    !existsSync(labelsPath) && loadCalibrationLabels(labelsPath).length === 0
  );
  assert(
    'resume: all 60 cards start pending with an empty latest map',
    pendingCalibrationCards(manifest, []).length === 60 && latestLabelsBySampleId([]).size === 0
  );

  const keys: readonly CalibrationVerdictKey[] = ['1', '2', '3', '4', '5', '6'];
  const sitting1Entries: CalibrationLabelEntry[] = [];
  let sitting1Problem = '';
  for (let i = 0; i < 15; i++) {
    const card = manifest.cards[i]!;
    const key = keys[i % keys.length]!;
    const note = i % 3 === 0 ? '  Checked source wording  ' : i % 3 === 1 ? '   ' : undefined;
    const seconds = i === 0 ? 12.6 : i === 1 ? -5 : 20 + i;
    const entry = recordLabel(manifest, labelsPath, card.sampleId, key, {
      seconds,
      ...(note !== undefined ? { note } : {})
    });
    sitting1Entries.push(entry);
    const expectedNote = i % 3 === 0 ? 'Checked source wording' : undefined;
    const expectedSeconds = i === 0 ? 13 : i === 1 ? 0 : 20 + i;
    if (
      entry.sampleId !== card.sampleId ||
      !sameJson(entry.record, card.record) ||
      entry.sourceId !== card.sourceId ||
      entry.captureHash !== card.captureHash ||
      entry.datasetHash !== card.datasetHash ||
      entry.verdictKey !== key ||
      entry.label !== VERDICT_KEY_TO_LABEL[key] ||
      entry.reviewer !== 'blinded-reviewer' ||
      entry.date !== '2026-06-01' ||
      entry.seconds !== expectedSeconds ||
      entry.blinded !== true ||
      entry.recordedAt !== '2026-06-01T12:00:00.000Z' ||
      entry.note !== expectedNote ||
      (expectedNote === undefined && Object.prototype.hasOwnProperty.call(entry, 'note'))
    ) {
      sitting1Problem = 'card ' + card.sampleId + ': ' + JSON.stringify(entry);
    }
  }
  assert(
    'resume: sitting 1 records 15 labels with mapping, timings, blinding and note normalization',
    sitting1Entries.length === 15 && sitting1Problem === '',
    sitting1Problem
  );
  const labels1 = loadCalibrationLabels(labelsPath);
  const latest1 = latestLabelsBySampleId(labels1);
  const pending1 = pendingCalibrationCards(manifest, labels1);
  assert(
    'resume: sitting 1 persists 15 lines and leaves 45 pending cards',
    labels1.length === 15 &&
      latest1.size === 15 &&
      pending1.length === 45 &&
      pending1[0]?.sampleId === manifest.cards[15]?.sampleId &&
      pending1[44]?.sampleId === manifest.cards[59]?.sampleId,
    JSON.stringify({ lines: labels1.length, latest: latest1.size, pending: pending1.length })
  );

  const skipCard = manifest.cards[15]!;
  const skipEntry = recordLabel(manifest, labelsPath, skipCard.sampleId, 's', {
    seconds: 99,
    note: 'Not today'
  });
  assert(
    'resume: skip records label skipped with zero seconds and blinded true',
    skipEntry.verdictKey === 's' &&
      skipEntry.label === 'skipped' &&
      skipEntry.seconds === 0 &&
      skipEntry.blinded === true &&
      skipEntry.note === 'Not today'
  );
  const labelsAfterSkip = loadCalibrationLabels(labelsPath);
  const pendingAfterSkip = pendingCalibrationCards(manifest, labelsAfterSkip);
  assert(
    'resume: skip persists and keeps the skipped card pending',
    labelsAfterSkip.length === 16 &&
      pendingAfterSkip.length === 45 &&
      pendingAfterSkip[0]?.sampleId === skipCard.sampleId &&
      latestLabelsBySampleId(labelsAfterSkip).get(skipCard.sampleId)?.label === 'skipped'
  );

  const firstCard = manifest.cards[0]!;
  const firstOriginal = latestLabelsBySampleId(labelsAfterSkip).get(firstCard.sampleId)!;
  recordLabel(manifest, labelsPath, firstCard.sampleId, 's', { seconds: 44 });
  const labelsAfterDupSkip = loadCalibrationLabels(labelsPath);
  const latestAfterDupSkip = latestLabelsBySampleId(labelsAfterDupSkip);
  const pendingAfterDupSkip = pendingCalibrationCards(manifest, labelsAfterDupSkip);
  assert(
    'resume: a later skip never overwrites an existing non-skipped label',
    labelsAfterDupSkip.length === 17 &&
      latestAfterDupSkip.get(firstCard.sampleId)?.verdictKey === firstOriginal.verdictKey &&
      latestAfterDupSkip.get(firstCard.sampleId)?.label === firstOriginal.label &&
      pendingAfterDupSkip.length === 45 &&
      pendingAfterDupSkip[0]?.sampleId === skipCard.sampleId
  );

  const labels2 = loadCalibrationLabels(labelsPath);
  const pending2 = pendingCalibrationCards(manifest, labels2);
  const sitting2Cards = pending2.slice(0, 20);
  const sitting2Keys: readonly CalibrationVerdictKey[] = ['6', '1', '2', '3', '4', '5'];
  for (let i = 0; i < sitting2Cards.length; i++) {
    const card = sitting2Cards[i]!;
    const key = sitting2Keys[i % sitting2Keys.length]!;
    recordLabel(manifest, labelsPath, card.sampleId, key, {
      seconds: 30,
      ...(i === 0 ? { note: 'Contradiction found after resume.' } : {})
    });
  }
  const labels3 = loadCalibrationLabels(labelsPath);
  const latest3 = latestLabelsBySampleId(labels3);
  const pending3 = pendingCalibrationCards(manifest, labels3);
  assert(
    'resume: sitting 2 reaches 37 label lines and leaves 25 pending cards',
    labels3.length === 37 &&
      pending3.length === 25 &&
      pending3[0]?.sampleId === manifest.cards[35]?.sampleId,
    JSON.stringify({ lines: labels3.length, pending: pending3.length })
  );
  assert(
    'resume: relabeling a skipped card with key 6 replaces the skip',
    sitting2Cards[0]?.sampleId === skipCard.sampleId &&
      latest3.get(skipCard.sampleId)?.verdictKey === '6' &&
      latest3.get(skipCard.sampleId)?.label === 'contradicted' &&
      latest3.get(skipCard.sampleId)?.note === 'Contradiction found after resume.' &&
      !pending3.some((card) => card.sampleId === skipCard.sampleId)
  );

  const labels4 = loadCalibrationLabels(labelsPath);
  const pending4 = pendingCalibrationCards(manifest, labels4);
  const sitting3Keys: readonly CalibrationVerdictKey[] = ['1', '2', '3', '4', '5', '6'];
  for (let i = 0; i < pending4.length; i++) {
    recordLabel(manifest, labelsPath, pending4[i]!.sampleId, sitting3Keys[i % sitting3Keys.length]!, {
      seconds: 15
    });
  }
  const labelsAfterAll = loadCalibrationLabels(labelsPath);
  const latestAll = latestLabelsBySampleId(labelsAfterAll);
  const pendingAfterAll = pendingCalibrationCards(manifest, labelsAfterAll);
  assert(
    'resume: sitting 3 completes all 60 cards with none pending',
    labelsAfterAll.length === 62 &&
      latestAll.size === 60 &&
      pendingAfterAll.length === 0 &&
      manifest.cards.every((card) => {
        const entry = latestAll.get(card.sampleId);
        return entry !== undefined && entry.label !== 'skipped';
      }),
    JSON.stringify({ lines: labelsAfterAll.length, latest: latestAll.size, pending: pendingAfterAll.length })
  );

  const dataProblems = snapshotDiff(beforeData, snapshotDir(dataDir));
  assert(
    'resume: calibration labels never touch data/*.yaml',
    dataProblems === '',
    dataProblems
  );

  const labelsBeforeInvalid = readFileSync(labelsPath, 'utf8');
  const unknownThrew = throws(() => recordLabel(manifest, labelsPath, 'card-999', '1'));
  const invalidVerdictThrew = throws(() =>
    recordLabel(manifest, labelsPath, manifest.cards[0]!.sampleId, '9' as unknown as CalibrationVerdictKey)
  );
  assert(
    'resume: label recorder rejects unknown sample ids and invalid verdict keys without appending',
    unknownThrew &&
      invalidVerdictThrew &&
      readFileSync(labelsPath, 'utf8') === labelsBeforeInvalid
  );
}

async function testDeskVerdictSix(): Promise<void> {
  const engine = createEngine(ruritania);
  const yamlText = [
    '- id: alpha-person',
    '  name_en: Alpha Person',
    '  layers: [political]',
    '  confidence: B',
    '  verification: unflagged',
    '  disputes:',
    '    - claim: "An earlier account differs."',
    '      held_by: "One outlet"',
    '  sources: [s-tier3]',
    '',
    '- id: beta-person',
    '  name_en: Beta Person',
    '  layers: [political]',
    '  confidence: B',
    '  verification: unflagged',
    '  sources: [s-tier3]',
    ''
  ].join('\n');
  const before = parseRows(yamlText);
  const alpha = before.find((row) => row.id === 'alpha-person')!;
  const beta = before.find((row) => row.id === 'beta-person')!;

  const result = applyDeskVerdict(engine, yamlText, alpha, {
    verdict: '6',
    reviewer: 'maintainer',
    date: '2026-06-01',
    note: 'The gazette text contradicts the claimed appointment.'
  });
  const after = parseRows(result.text);
  const alphaAfter = after.find((row) => row.id === 'alpha-person')!;
  const betaAfter = after.find((row) => row.id === 'beta-person')!;
  const review = alphaAfter.review as Record<string, unknown>;
  assert('verdict 6: changed the target record', result.changed === true && result.text !== yamlText);
  assert(
    'verdict 6: sets verification disputed',
    alphaAfter.verification === 'disputed',
    JSON.stringify(alphaAfter)
  );
  assert(
    'verdict 6: writes a human source-check review with prefixed note',
    review.by === 'maintainer' &&
      review.date === '2026-06-01' &&
      review.method === 'source-check' &&
      review.actor === 'human' &&
      review.note === 'contradicted: The gazette text contradicts the claimed appointment.',
    JSON.stringify(review)
  );
  assert(
    'verdict 6: leaves the existing disputes array byte-for-value untouched',
    sameJson(alphaAfter.disputes, alpha.disputes),
    JSON.stringify({ before: alpha.disputes, after: alphaAfter.disputes })
  );
  assert('verdict 6: sibling record is untouched', sameJson(betaAfter, beta));
  assert('verdict 6: passes verifiedGrounded', verifiedGrounded(alphaAfter) === true);

  const missingNoteThrew = throws(() =>
    applyDeskVerdict(engine, yamlText, alpha, {
      verdict: '6',
      reviewer: 'maintainer',
      date: '2026-06-01'
    })
  );
  const blankNoteThrew = throws(() =>
    applyDeskVerdict(engine, yamlText, alpha, {
      verdict: '6',
      reviewer: 'maintainer',
      date: '2026-06-01',
      note: '   '
    })
  );
  assert('verdict 6: requires a non-blank note', missingNoteThrew && blankNoteThrew);

  const prefixed = applyDeskVerdict(engine, yamlText, alpha, {
    verdict: '6',
    reviewer: 'maintainer',
    date: '2026-06-01',
    note: 'contradicted: already prefixed'
  });
  const prefixedReview = parseRows(prefixed.text).find((row) => row.id === 'alpha-person')!
    .review as Record<string, unknown>;
  assert(
    'verdict 6: does not double-prefix an existing contradicted note',
    prefixedReview.note === 'contradicted: already prefixed',
    String(prefixedReview.note)
  );
  const upperPrefixed = applyDeskVerdict(engine, yamlText, alpha, {
    verdict: '6',
    reviewer: 'maintainer',
    date: '2026-06-01',
    note: 'Contradicted: upper case already'
  });
  const upperReview = parseRows(upperPrefixed.text).find((row) => row.id === 'alpha-person')!
    .review as Record<string, unknown>;
  assert(
    'verdict 6: prefix detection is case-insensitive',
    upperReview.note === 'Contradicted: upper case already',
    String(upperReview.note)
  );

  const soloYaml = [
    '- id: solo-person',
    '  name_en: Solo Person',
    '  layers: [political]',
    '  confidence: B',
    '  verification: unflagged',
    '  sources: [s-tier3]',
    ''
  ].join('\n');
  const solo = parseRows(soloYaml)[0]!;
  const soloResult = applyDeskVerdict(engine, soloYaml, solo, {
    verdict: '6',
    reviewer: 'maintainer',
    date: '2026-06-01',
    note: 'No source support for this claim.'
  });
  const soloAfter = parseRows(soloResult.text)[0]!;
  assert(
    'verdict 6: does not add a disputes array when none existed',
    soloAfter.verification === 'disputed' &&
      !Object.prototype.hasOwnProperty.call(soloAfter, 'disputes') &&
      (soloAfter.review as Record<string, unknown>).note ===
        'contradicted: No source support for this claim.',
    JSON.stringify(soloAfter)
  );

  const loaded = await loadDeployment(join(ROOT, 'examples', 'ruritania'));
  const peopleText = readFileSync(join(ROOT, 'examples', 'ruritania', 'data', 'people.yaml'), 'utf8');
  const peopleRows = parseRows(peopleText);
  const elena = peopleRows.find((row) => row.id === 'elena-varn');
  assert('verdict 6 schema fixture: elena-varn exists in Ruritania people data', elena !== undefined);
  if (elena !== undefined) {
    const changed = applyDeskVerdict(loaded.engine, peopleText, elena, {
      verdict: '6',
      reviewer: 'maintainer',
      date: '2026-06-01',
      note: 'The decree text contradicts this profile.'
    });
    const updatedRows = parseRows(changed.text);
    const updatedElena = updatedRows.find((row) => row.id === 'elena-varn');
    const checked = loaded.engine.check(
      { ...loaded.raw, person: updatedRows },
      loaded.register
    );
    const elenaFindings = checked.findings.filter(
      (finding) => finding.record?.kind === 'person' && finding.record.id === 'elena-varn'
    );
    assert(
      'verdict 6: changed Ruritania person validates under createEngine(ruritania) with zero findings',
      changed.changed === true &&
        updatedElena !== undefined &&
        updatedElena.verification === 'disputed' &&
        checked.ok === true &&
        elenaFindings.length === 0,
      JSON.stringify({ findings: elenaFindings.slice(0, 3), updated: updatedElena ?? null })
    );
    assert(
      'verdict 6: schema-valid disputed record passes verifiedGrounded',
      updatedElena !== undefined &&
        verifiedGrounded(updatedElena as { verification?: unknown; review?: unknown }) === true
    );
  }
}

function testBlindedCardView(): void {
  const engine = createEngine(ruritania);
  const raw = {
    source: [
      {
        id: 'src-1',
        title: 'Gazette decree',
        publisher: 'Gazette',
        date: '2024-01-01',
        url: 'https://example.invalid/src-1',
        archive_url: 'https://web.archive.org/web/20240101000000/https://example.invalid/src-1',
        excerpt: 'The gazette states the appointment.',
        tier: 1,
        lang: 'en'
      }
    ],
    person: [
      {
        id: 'p-1',
        name_en: 'Elena Varn',
        layers: ['political'],
        confidence: 'A',
        verification: 'verified',
        review: {
          by: 'maintainer',
          date: '2024-06-01',
          method: 'source-check',
          actor: 'human'
        },
        disputes: [{ claim: 'A competing claim.', held_by: 'Another outlet' }],
        summary: 'Elena Varn was appointed minister.',
        sources: ['src-1']
      }
    ]
  };
  const parsed = engine.parse(raw);
  assert('card view fixture parses clean', parsed.findings.length === 0, parsed.findings.map((f) => f.message).join(' | '));
  const resolved = engine.resolve(parsed.records);
  const quote = 'Elena Varn was appointed minister.';
  const card: BlindCalibrationCard = {
    sampleId: 'card-001',
    index: 0,
    record: { kind: 'person', id: 'p-1' },
    sourceId: 'src-1',
    captureHash: sha256Text('src-1'),
    datasetHash: DATASET_HASH,
    slots: [{ slot: 'claim', quote, startByte: 0, endByte: Buffer.byteLength(quote, 'utf8') }]
  };
  const view = buildBlindedCardView(card, resolved);
  assert(
    'card view: top-level keys are the allow-listed view fields only',
    sameJson(
      Object.keys(view).sort(),
      ['captureHash', 'claim', 'datasetHash', 'index', 'label', 'record', 'sampleId', 'slots', 'source', 'sourceId'].sort()
    )
  );
  assert(
    'card view: carries card identifiers and slot spans without change',
    view.sampleId === card.sampleId &&
      view.index === 0 &&
      sameJson(view.record, card.record) &&
      view.sourceId === card.sourceId &&
      view.captureHash === card.captureHash &&
      view.datasetHash === card.datasetHash &&
      sameJson(view.slots, card.slots)
  );
  assert(
    'card view: enriches label, claim and source metadata from the resolved dataset',
    view.label === 'Elena Varn' &&
      view.claim === 'Elena Varn was appointed minister.' &&
      view.source.id === 'src-1' &&
      view.source.title === 'Gazette decree' &&
      view.source.publisher === 'Gazette' &&
      view.source.date === '2024-01-01' &&
      view.source.lang === 'en' &&
      view.source.url === 'https://example.invalid/src-1' &&
      view.source.archive_url ===
        'https://web.archive.org/web/20240101000000/https://example.invalid/src-1' &&
      view.source.excerpt === 'The gazette states the appointment.',
    JSON.stringify(view)
  );
  assert(
    'card view: source has exactly the eight allow-listed metadata keys',
    sameJson(
      Object.keys(view.source).sort(),
      ['archive_url', 'date', 'excerpt', 'id', 'lang', 'publisher', 'title', 'url'].sort()
    )
  );
  assert(
    'card view: record carries kind and id only',
    sameJson(Object.keys(view.record).sort(), ['id', 'kind'])
  );
  const viewText = JSON.stringify(view);
  assert(
    'card view: never leaks basis, verification, confidence, review, disputes or tier',
    forbiddenKeysIn(view).length === 0 &&
      !viewText.includes('"tier"') &&
      !viewText.includes('"review"') &&
      !viewText.includes('"disputes"') &&
      !viewText.includes('"basis"') &&
      !viewText.includes('"verification"') &&
      !viewText.includes('"confidence"'),
    viewText
  );

  const fallback = buildBlindedCardView(card);
  assert(
    'card view: without resolved data falls back to record key and slot quote',
    fallback.label === 'person/p-1' &&
      fallback.claim === quote &&
      fallback.source.id === 'src-1' &&
      fallback.source.title === null &&
      fallback.source.publisher === null &&
      fallback.source.date === null &&
      fallback.source.lang === null &&
      fallback.source.url === null &&
      fallback.source.archive_url === null &&
      fallback.source.excerpt === null &&
      sameJson(fallback.slots, card.slots),
    JSON.stringify(fallback)
  );
  const noQuote = buildBlindedCardView({ ...card, slots: [{ slot: 'claim' }] });
  assert(
    'card view: fallback claim uses kind and id when slots carry no quote',
    noQuote.label === 'person/p-1' && noQuote.claim === 'person p-1' && noQuote.source.title === null,
    JSON.stringify(noQuote)
  );
}

function testThresholdHelpers(): void {
  const zero = wilsonInterval(0, 0);
  assert('wilsonInterval: zero total returns zero interval', zero.low === 0 && zero.high === 0);
  const perfect = wilsonInterval(10, 10);
  assert(
    'wilsonInterval: 10/10 yields a bounded lower edge and high edge at one',
    perfect.low > 0.5 && perfect.low < 0.85 && perfect.high >= 0.999 && perfect.high <= 1,
    JSON.stringify(perfect)
  );
  const nineOfTen = wilsonInterval(9, 10);
  assert(
    'wilsonInterval: 9/10 brackets the point estimate inside zero and one',
    nineOfTen.low > 0.5 &&
      nineOfTen.low < 0.9 &&
      nineOfTen.high > 0.9 &&
      nineOfTen.high < 1 &&
      nineOfTen.low < nineOfTen.high,
    JSON.stringify(nineOfTen)
  );
  const half = wilsonInterval(5, 10);
  assert(
    'wilsonInterval: symmetric half sample stays inside [0,1]',
    half.low > 0 && half.high < 1 && half.low < 0.5 && half.high > 0.5,
    JSON.stringify(half)
  );

  const routingPolicy = { autoAccept: 0.8, autoReject: 0.2, routeDisagreementsToDesk: true };
  const route = (
    verdict: CalibrationAlignmentVerdict,
    probability: number | null,
    disagreement = false
  ) => routeWithPolicy({ verdict, probability, disagreement }, routingPolicy);
  assert(
    'routeWithPolicy: supported at or above autoAccept is auto-accepted',
    route('supported', 0.8) === 'auto-accept' && route('supported', 0.95) === 'auto-accept'
  );
  assert(
    'routeWithPolicy: supported below autoAccept or without probability goes to desk',
    route('supported', 0.79) === 'desk' && route('supported', null) === 'desk'
  );
  assert(
    'routeWithPolicy: contradicted and not-stated at or below autoReject are rejected',
    route('contradicted', 0.2) === 'reject' && route('not-stated', 0.2) === 'reject'
  );
  assert(
    'routeWithPolicy: weak rejections and partly go to desk',
    route('contradicted', 0.21) === 'desk' && route('partly', 0.1) === 'desk'
  );
  assert(
    'routeWithPolicy: unreadable always goes to desk',
    route('unreadable', 0.99) === 'desk' && route('unreadable', 0.01) === 'desk'
  );
  assert(
    'routeWithPolicy: disagreement routes to desk only when the option is enabled',
    route('supported', 0.99, true) === 'desk' &&
      routeWithPolicy(
        { verdict: 'supported', probability: 0.99, disagreement: true },
        { autoAccept: 0.8, autoReject: 0.2, routeDisagreementsToDesk: false }
      ) === 'auto-accept'
  );
  assert(
    'routeWithPolicy: rejects out-of-range or inverted thresholds',
    throws(() =>
      routeWithPolicy(
        { verdict: 'supported', probability: 0.9, disagreement: false },
        { autoAccept: 0.8, autoReject: -0.1, routeDisagreementsToDesk: true }
      )
    ) &&
      throws(() =>
        routeWithPolicy(
          { verdict: 'supported', probability: 0.9, disagreement: false },
          { autoAccept: 1.2, autoReject: 0.1, routeDisagreementsToDesk: true }
        )
      ) &&
      throws(() =>
        routeWithPolicy(
          { verdict: 'supported', probability: 0.9, disagreement: false },
          { autoAccept: 0.5, autoReject: 0.5, routeDisagreementsToDesk: true }
        )
      )
  );
}

function labelPlanForFitter(manifest: CalibrationSampleManifest): Map<string, CalibrationVerdictKey> {
  const plan = new Map<string, CalibrationVerdictKey>();
  const counters = new Map<string, number>();
  for (const card of manifest.cards) {
    const hidden = mustHidden(manifest, card.sampleId);
    const kind = hidden.modelVerdict + ':' + (hidden.disagreement ? 'dis' : 'plain');
    const index = counters.get(kind) ?? 0;
    counters.set(kind, index + 1);
    let key: CalibrationVerdictKey;
    if (hidden.modelVerdict === 'supported') {
      if (hidden.disagreement) {
        key = index < 5 ? '1' : index < 7 ? '2' : index === 7 ? '6' : index === 8 ? '3' : '5';
      } else {
        key = '1';
      }
    } else if (hidden.modelVerdict === 'partly') {
      key = index < 7 ? '2' : index === 7 ? '1' : index === 8 ? '4' : 's';
    } else if (hidden.modelVerdict === 'contradicted') {
      key = index < 7 ? '6' : index === 7 ? '2' : index === 8 ? '3' : '5';
    } else if (hidden.modelVerdict === 'not-stated') {
      key = index < 4 ? '3' : '6';
    } else {
      key = index < 4 ? '4' : '5';
    }
    plan.set(card.sampleId, key);
  }
  return plan;
}

interface FitContext {
  fitDir: string;
  goldenPath: string;
  policy: CalibrationPolicy;
  pool: CalibrationAlignmentRecord[];
  manifest: CalibrationSampleManifest;
  labels: CalibrationLabelEntry[];
  skippedCard: BlindCalibrationCard;
}

function testThresholdFitter(): FitContext {
  const fitDir = tempDir('fit');
  const labelsPath = join(fitDir, 'labels.jsonl');
  const pool = fitterAlignments();
  const manifest = prepareCalibrationSample(pool, {
    seed: 'fit-seed',
    createdAt: '2026-06-01T00:00:00.000Z'
  });
  assert(
    'fit fixture: 60 cards cover the exact 15/15/20/10 quota',
    manifest.actualSize === 60 &&
      manifest.bucketCounts['high-accept'] === 15 &&
      manifest.bucketCounts['high-reject'] === 15 &&
      manifest.bucketCounts.ambiguous === 20 &&
      manifest.bucketCounts.disagreement === 10,
    JSON.stringify(manifest.bucketCounts)
  );

  const plan = labelPlanForFitter(manifest);
  const skippedCard = manifest.cards.find((card) => plan.get(card.sampleId) === 's');
  assert('fit fixture: label plan assigns one skipped card', skippedCard !== undefined);

  const labels: CalibrationLabelEntry[] = [];
  for (const card of manifest.cards) {
    const verdict = plan.get(card.sampleId)!;
    const note = verdict === '1' || verdict === '6' ? '  Checked ' + card.sampleId + '  ' : undefined;
    labels.push(
      recordCalibrationLabel(labelsPath, {
        manifest,
        sampleId: card.sampleId,
        verdict,
        reviewer: 'blinded-reviewer',
        date: '2026-06-01',
        seconds: verdict === 's' ? 30 : 15,
        ...(note !== undefined ? { note } : {}),
        recordedAt: '2026-06-01T12:00:00.000Z'
      })
    );
  }
  const loadedLabels = loadCalibrationLabels(labelsPath);
  assert(
    'fit fixture: all 60 generated labels persist to JSONL and reload identically',
    loadedLabels.length === 60 && labels.length === 60 && sameJson(loadedLabels, labels)
  );

  const latest = latestLabelsBySampleId(labels);
  const expectedMatrix = emptyCountMatrix();
  const humanRatings: string[] = [];
  const modelRatings: string[] = [];
  let expectedContested = 0;
  let expectedSkipped = 0;
  for (const card of manifest.cards) {
    const entry = latest.get(card.sampleId)!;
    const hidden = mustHidden(manifest, card.sampleId);
    if (entry.label === 'skipped') {
      expectedSkipped += 1;
      continue;
    }
    if (entry.label === 'contested') {
      expectedContested += 1;
      continue;
    }
    const humanLabel = entry.label as CalibrationAlignmentVerdict;
    expectedMatrix[humanLabel][hidden.modelVerdict] += 1;
    humanRatings.push(humanLabel);
    modelRatings.push(hidden.modelVerdict);
  }
  assert(
    'fit fixture: label plan yields 56 evaluated, 3 contested and 1 skipped',
    humanRatings.length === 56 && expectedContested === 3 && expectedSkipped === 1,
    JSON.stringify({ evaluated: humanRatings.length, contested: expectedContested, skipped: expectedSkipped })
  );

  const fit = fitCalibrationPolicy(manifest, labels, {
    preset: 'strict',
    createdAt: '2026-06-01T13:00:00.000Z',
    calDir: fitDir
  });
  const { policy, goldenJsonl, goldenHash } = fit;
  const metrics = policy.metrics;

  assert(
    'fit: labeledCount, evaluatedCount, contestedCount and skippedCount are tracked',
    metrics.labeledCount === 59 &&
      metrics.evaluatedCount === 56 &&
      metrics.contestedCount === 3 &&
      metrics.skippedCount === 1,
    JSON.stringify({
      labeledCount: metrics.labeledCount,
      evaluatedCount: metrics.evaluatedCount,
      contestedCount: metrics.contestedCount,
      skippedCount: metrics.skippedCount
    })
  );

  let matrixSum = 0;
  const matrixProblems: string[] = [];
  for (const human of ALIGNMENT_CLASSES) {
    for (const model of ALIGNMENT_CLASSES) {
      const got = metrics.confusionMatrix[human]?.[model];
      const want = expectedMatrix[human][model];
      if (got !== want) matrixProblems.push(human + '->' + model + ' got ' + got + ' want ' + want);
      if (typeof got === 'number') matrixSum += got;
    }
  }
  assert(
    'fit: 5x5 confusion matrix matches labels against hidden model verdicts',
    matrixProblems.length === 0,
    matrixProblems.join('; ')
  );
  assert(
    'fit: confusion matrix counts sum to evaluatedCount',
    matrixSum === metrics.evaluatedCount && matrixSum === 56,
    String(matrixSum)
  );

  const perClassProblems: string[] = [];
  for (const cls of ALIGNMENT_CLASSES) {
    const got = metrics.perClass[cls];
    let support = 0;
    let predicted = 0;
    for (const other of ALIGNMENT_CLASSES) {
      support += expectedMatrix[cls][other];
      predicted += expectedMatrix[other][cls];
    }
    const tp = expectedMatrix[cls][cls];
    const expected = {
      tp,
      fp: predicted - tp,
      fn: support - tp,
      support,
      predicted,
      precision: predicted > 0 ? tp / predicted : null,
      recall: support > 0 ? tp / support : null
    };
    const fields: readonly (keyof typeof expected)[] = [
      'tp',
      'fp',
      'fn',
      'support',
      'predicted',
      'precision',
      'recall'
    ];
    for (const field of fields) {
      if (got[field] !== expected[field]) {
        perClassProblems.push(cls + '.' + field + ' got ' + String(got[field]) + ' want ' + String(expected[field]));
      }
    }
  }
  assert(
    'fit: per-class tp, fp, fn, support, predicted, precision and recall match the matrix',
    perClassProblems.length === 0,
    perClassProblems.join('; ')
  );

  const supportedTp = expectedMatrix.supported.supported;
  const supportedPredicted = ALIGNMENT_CLASSES.reduce(
    (sum, human) => sum + expectedMatrix[human].supported,
    0
  );
  const expectedPrecision = supportedPredicted > 0 ? supportedTp / supportedPredicted : null;
  assert(
    'fit: supported precision and Wilson interval match the confusion matrix',
    supportedPredicted > 0 &&
      expectedPrecision !== null &&
      metrics.supportedPrecision === expectedPrecision &&
      metrics.supportedPrecisionCI !== null &&
      sameJson(metrics.supportedPrecisionCI, wilsonInterval(supportedTp, supportedPredicted)),
    JSON.stringify({ got: metrics.supportedPrecisionCI, want: wilsonInterval(supportedTp, supportedPredicted) })
  );

  const expectedKappa = cohensKappa(humanRatings, modelRatings);
  assert(
    'fit: kappa, observed and expected agreement match cohensKappa from studies/aggregate exactly',
    expectedKappa.n === 56 &&
      Number.isFinite(expectedKappa.kappa) &&
      metrics.kappa === expectedKappa.kappa &&
      metrics.observedAgreement === expectedKappa.observedAgreement &&
      metrics.expectedAgreement === expectedKappa.expectedAgreement,
    JSON.stringify({ got: metrics.kappa, want: expectedKappa.kappa })
  );

  const presetNames: readonly PolicyPresetName[] = ['strict', 'balanced', 'permissive'];
  assert(
    'fit: strict, balanced and permissive presets are all present',
    sameJson(Object.keys(policy.presets).sort(), [...presetNames].sort())
  );
  const presetProblems: string[] = [];
  for (const name of presetNames) {
    const preset = policy.presets[name];
    if (!preset) {
      presetProblems.push(name + ' missing');
      continue;
    }
    if (preset.name !== name) presetProblems.push(name + ' name');
    if (preset.routeDisagreementsToDesk !== true) presetProblems.push(name + ' routeDisagreementsToDesk');
    if (
      typeof preset.autoReject !== 'number' ||
      typeof preset.autoAccept !== 'number' ||
      !(preset.autoReject >= 0 && preset.autoReject < preset.autoAccept && preset.autoAccept <= 1)
    ) {
      presetProblems.push(name + ' thresholds ' + String(preset.autoAccept) + '/' + String(preset.autoReject));
    }
    const labeled = metrics.labeledCount;
    if (preset.autoAcceptCount + preset.autoRejectCount + preset.deskCount !== labeled) {
      presetProblems.push(name + ' route counts sum');
    }
    if (preset.falseAcceptCount > preset.autoAcceptCount || preset.falseRejectCount > preset.autoRejectCount) {
      presetProblems.push(name + ' false counts');
    }
    if (Math.abs(preset.falseAcceptRate - preset.falseAcceptCount / labeled) > 1e-12) {
      presetProblems.push(name + ' falseAcceptRate');
    }
    if (Math.abs(preset.falseRejectRate - preset.falseRejectCount / labeled) > 1e-12) {
      presetProblems.push(name + ' falseRejectRate');
    }
    if (Math.abs(preset.deskRouteRate - preset.deskCount / labeled) > 1e-12) {
      presetProblems.push(name + ' deskRouteRate');
    }
    const expectedAcceptPrecision =
      preset.autoAcceptCount > 0
        ? (preset.autoAcceptCount - preset.falseAcceptCount) / preset.autoAcceptCount
        : null;
    if (preset.autoAcceptPrecision !== expectedAcceptPrecision) {
      presetProblems.push(name + ' autoAcceptPrecision');
    }
  }
  assert(
    'fit: presets obey routing thresholds and rate/count identities',
    presetProblems.length === 0,
    presetProblems.join('; ')
  );

  const contractKeys = [
    'schemaVersion',
    'createdAt',
    'preset',
    'autoAccept',
    'autoReject',
    'routeDisagreementsToDesk',
    'goldenHash',
    'goldenPath',
    'modelIds',
    'presets',
    'metrics'
  ];
  assert(
    'fit: policy carries every contract key and mirrors the selected preset',
    contractKeys.every((key) => Object.prototype.hasOwnProperty.call(policy, key)) &&
      policy.schemaVersion === 1 &&
      policy.createdAt === '2026-06-01T13:00:00.000Z' &&
      policy.preset === 'strict' &&
      policy.routeDisagreementsToDesk === true &&
      policy.autoAccept === policy.presets.strict.autoAccept &&
      policy.autoReject === policy.presets.strict.autoReject &&
      sameJson(policy.modelIds, ['model-a', 'model-b']) &&
      policy.goldenPath === 'golden-60.jsonl',
    JSON.stringify({ keys: Object.keys(policy), modelIds: policy.modelIds, goldenPath: policy.goldenPath })
  );

  const goldenPath = join(fitDir, 'golden-60.jsonl');
  const policyPath = join(fitDir, 'policy.json');
  assert(
    'fit: writes golden-60.jsonl and policy.json under calDir',
    existsSync(goldenPath) && existsSync(policyPath)
  );
  const goldenText = readFileSync(goldenPath, 'utf8');
  const policyText = readFileSync(policyPath, 'utf8');
  const parsedPolicy = JSON.parse(policyText) as CalibrationPolicy;
  assert(
    'fit: golden file matches returned JSONL and SHA-256 goldenHash',
    goldenText === goldenJsonl &&
      goldenText.endsWith('\n') &&
      sha256Text(goldenText) === goldenHash &&
      sha256File(goldenPath) === goldenHash &&
      policy.goldenHash === goldenHash
  );
  assert(
    'fit: policy.json contains all contract keys and the golden hash',
    parsedPolicy.schemaVersion === 1 &&
      parsedPolicy.preset === 'strict' &&
      parsedPolicy.autoAccept === policy.autoAccept &&
      parsedPolicy.autoReject === policy.autoReject &&
      parsedPolicy.routeDisagreementsToDesk === true &&
      parsedPolicy.goldenHash === policy.goldenHash &&
      parsedPolicy.goldenHash === sha256File(goldenPath) &&
      sameJson(parsedPolicy.modelIds, policy.modelIds) &&
      parsedPolicy.metrics.kappa === policy.metrics.kappa &&
      sameJson(Object.keys(parsedPolicy).sort(), contractKeys.sort()),
    JSON.stringify({ keys: Object.keys(parsedPolicy), goldenHash: parsedPolicy.goldenHash })
  );

  const goldenLines = goldenText.split('\n').filter((line) => line.trim().length > 0);
  const goldenRows = goldenLines.map((line) => JSON.parse(line) as Record<string, unknown>);
  const goldenAllowedKeys = new Set([
    'sampleId',
    'record',
    'sourceId',
    'captureHash',
    'datasetHash',
    'verdictKey',
    'label',
    'reviewer',
    'date',
    'seconds',
    'blinded',
    'recordedAt',
    'note'
  ]);
  const goldenForbiddenKeys: ReadonlySet<string> = new Set([
    'hidden',
    'bucket',
    'modelId',
    'modelIds',
    'modelFamily',
    'modelVerdict',
    'probability',
    'confidence',
    'disagreement',
    'policyRoute',
    'rubricHash',
    'flag',
    'basis',
    'verification'
  ]);
  const goldenProblems: string[] = [];
  const goldenSampleIds: string[] = [];
  for (const row of goldenRows) {
    const sampleId = String(row.sampleId);
    goldenSampleIds.push(sampleId);
    for (const keyPath of forbiddenKeysIn(row, goldenForbiddenKeys)) {
      goldenProblems.push(sampleId + ' has forbidden ' + keyPath);
    }
    for (const key of Object.keys(row)) {
      if (!goldenAllowedKeys.has(key)) goldenProblems.push(sampleId + ' has unexpected key ' + key);
    }
    if (row.blinded !== true) goldenProblems.push(sampleId + ' not blinded');
    if (row.label !== VERDICT_KEY_TO_LABEL[row.verdictKey as CalibrationVerdictKey]) {
      goldenProblems.push(sampleId + ' label mismatch');
    }
    if (row.reviewer !== 'blinded-reviewer') goldenProblems.push(sampleId + ' reviewer');
    if (row.recordedAt !== '2026-06-01T12:00:00.000Z') goldenProblems.push(sampleId + ' recordedAt');
  }
  assert(
    'fit: golden-60.jsonl holds one label-only row per non-skipped label',
    goldenRows.length === metrics.labeledCount &&
      goldenRows.length === 59 &&
      goldenProblems.length === 0,
    goldenProblems.slice(0, 5).join('; ')
  );
  assert(
    'fit: golden rows are sorted by sampleId and omit the skipped card',
    sameJson(goldenSampleIds, [...goldenSampleIds].sort()) &&
      new Set(goldenSampleIds).size === 59 &&
      skippedCard !== undefined &&
      !goldenSampleIds.includes(skippedCard.sampleId),
    JSON.stringify({ count: goldenSampleIds.length, skipped: skippedCard?.sampleId })
  );
  const goldenRawLeaks = [
    ...BLIND_FORBIDDEN_VALUES,
    'model-a',
    'model-b'
  ].filter((needle) => goldenText.includes(needle));
  const goldenRawForbiddenKeys = [
    '"probability"',
    '"confidence"',
    '"hidden"',
    '"bucket"',
    '"modelId"',
    '"modelIds"',
    '"modelVerdict"',
    '"disagreement"'
  ].filter((token) => goldenText.includes(token));
  assert(
    'fit: golden JSONL contains zero model predictions, probabilities, buckets or model ids',
    goldenRawLeaks.length === 0 && goldenRawForbiddenKeys.length === 0,
    [...goldenRawLeaks, ...goldenRawForbiddenKeys].join(', ')
  );
  const notedGoldenRow = goldenRows.find(
    (row) => row.label === 'supported' && typeof row.note === 'string'
  );
  assert(
    'fit: golden rows carry trimmed human notes when present',
    notedGoldenRow !== undefined &&
      notedGoldenRow.note === 'Checked ' + String(notedGoldenRow.sampleId),
    JSON.stringify(notedGoldenRow ?? null)
  );

  assert(
    'fit: throws when no labelled cards exist',
    throws(() => fitCalibrationPolicy(manifest, []))
  );

  return {
    fitDir,
    goldenPath,
    policy,
    pool,
    manifest,
    labels,
    skippedCard: skippedCard as BlindCalibrationCard
  };
}

function testGoldenRegression(ctx: FitContext): void {
  const { goldenPath, policy, pool, manifest, labels, fitDir } = ctx;
  const originalText = readFileSync(goldenPath, 'utf8');

  const verified = verifyGoldenSetHash(goldenPath, policy.goldenHash);
  assert(
    'verifyGoldenSetHash: accepts the matching hash and returns content',
    verified.ok === true &&
      verified.expectedHash === policy.goldenHash &&
      verified.actualHash === policy.goldenHash &&
      verified.content === originalText
  );
  const malformed = verifyGoldenSetHash(goldenPath, 'not-a-sha256');
  assert(
    'verifyGoldenSetHash: rejects malformed expected hashes',
    malformed.ok === false && malformed.actualHash === policy.goldenHash
  );

  const identical = evaluateGoldenRegression({ goldenPath, policy, alignments: pool });
  assert(
    'regression: identical predictions pass with hash verified and no missing or failures',
    identical.passed === true &&
      identical.hashVerified === true &&
      identical.expectedHash === policy.goldenHash &&
      identical.actualHash === policy.goldenHash &&
      identical.missingIds.length === 0 &&
      identical.failures.length === 0 &&
      identical.error === undefined,
    JSON.stringify({ passed: identical.passed, failures: identical.failures, missing: identical.missingIds })
  );
  assert(
    'regression: identical candidate metrics reproduce the baseline metrics',
    identical.candidate !== undefined &&
      identical.baseline !== undefined &&
      identical.candidate.evaluatedCount === 56 &&
      identical.candidate.contestedCount === 3 &&
      identical.candidate.kappa === policy.metrics.kappa &&
      identical.candidate.supportedPrecision === policy.metrics.supportedPrecision &&
      identical.baseline.evaluatedCount === 56,
    JSON.stringify({ candidate: identical.candidate ?? null })
  );
  const deltas = identical.deltas;
  assert(
    'regression: identical predictions produce zero deltas on every tracked metric',
    deltas !== undefined &&
      deltas.supportedPrecisionDelta === 0 &&
      deltas.kappaDelta === 0 &&
      deltas.falseAcceptRateDelta === 0 &&
      deltas.falseRejectRateDelta === 0 &&
      deltas.deskRouteRateDelta === 0,
    JSON.stringify(deltas ?? null)
  );
  assert(
    'regression: identical routing presets match the locked policy thresholds',
    identical.baselineRouting !== undefined &&
      identical.candidateRouting !== undefined &&
      identical.baselineRouting.name === 'strict' &&
      identical.candidateRouting.name === 'strict' &&
      identical.candidateRouting.autoAccept === policy.autoAccept &&
      identical.candidateRouting.autoReject === policy.autoReject &&
      identical.candidateRouting.deskRouteRate === identical.baselineRouting.deskRouteRate
  );

  const degradedAlignments = pool.map(degradeAlignment);
  const degraded = evaluateGoldenRegression({ goldenPath, policy, alignments: degradedAlignments });
  assert(
    'regression: degraded predictions fail while the golden hash stays verified',
    degraded.passed === false &&
      degraded.hashVerified === true &&
      degraded.missingIds.length === 0 &&
      degraded.failures.length > 0,
    JSON.stringify(degraded.failures)
  );
  assert(
    'regression: degraded predictions report false-accept increase, kappa drop and precision drop',
    degraded.deltas !== undefined &&
      degraded.deltas.falseAcceptRateDelta > 0.02 &&
      degraded.deltas.kappaDelta !== null &&
      degraded.deltas.kappaDelta < -0.05 &&
      degraded.deltas.supportedPrecisionDelta !== null &&
      degraded.deltas.supportedPrecisionDelta < -0.05 &&
      degraded.failures.some((failure) => /false accept/i.test(failure)) &&
      degraded.failures.some((failure) => /kappa/i.test(failure)),
    JSON.stringify(degraded.deltas ?? null)
  );

  const latest = latestLabelsBySampleId(labels);
  const targetCard = manifest.cards.find((card) => {
    const entry = latest.get(card.sampleId);
    return entry !== undefined && entry.label !== 'skipped' && entry.label !== 'contested';
  });
  assert('regression: fixture contains an evaluated golden card to withhold', targetCard !== undefined);
  if (targetCard !== undefined) {
    const targetKey = calibrationItemKey(targetCard.record, targetCard.sourceId);
    const missingAlignments = pool.filter(
      (record) => calibrationItemKey(record.record, record.sourceId) !== targetKey
    );
    const missing = evaluateGoldenRegression({
      goldenPath,
      policy,
      alignments: missingAlignments,
      allowMissing: false
    });
    assert(
      'regression: missing golden predictions fail with hash verified and the sample id listed',
      missing.passed === false &&
        missing.hashVerified === true &&
        missing.missingIds.length === 1 &&
        missing.missingIds[0] === targetCard.sampleId &&
        missing.failures.length > 0,
      JSON.stringify({ missingIds: missing.missingIds, failures: missing.failures })
    );
  }

  const tamperedPath = join(fitDir, 'tampered-golden.jsonl');
  const needle = '"reviewer":"blinded-reviewer"';
  assert('regression: golden fixture contains the reviewer field for a one-byte change', originalText.includes(needle));
  const tamperedText = originalText.replace(needle, '"reviewer":"blinded-reviewes"');
  writeFileSync(tamperedPath, tamperedText, 'utf8');
  const tamperedHash = sha256Text(tamperedText);
  assert(
    'regression: tampering changes exactly one byte of the golden file',
    Buffer.byteLength(tamperedText, 'utf8') === Buffer.byteLength(originalText, 'utf8') &&
      tamperedText !== originalText &&
      tamperedHash !== policy.goldenHash
  );
  const badVerification = verifyGoldenSetHash(tamperedPath, policy.goldenHash);
  assert(
    'verifyGoldenSetHash: reports hash mismatch with expected and actual hashes',
    badVerification.ok === false &&
      badVerification.expectedHash === policy.goldenHash &&
      badVerification.actualHash === tamperedHash &&
      badVerification.content === tamperedText
  );
  const tamperedResult = evaluateGoldenRegression({
    goldenPath: tamperedPath,
    policy,
    alignments: pool
  });
  assert(
    'regression: a single tampered golden byte fails the hash gate',
    tamperedResult.passed === false &&
      tamperedResult.hashVerified === false &&
      tamperedResult.expectedHash === policy.goldenHash &&
      tamperedResult.actualHash === tamperedHash &&
      typeof tamperedResult.error === 'string' &&
      tamperedResult.error.includes('SHA-256') &&
      tamperedResult.failures.length > 0,
    JSON.stringify({ error: tamperedResult.error, failures: tamperedResult.failures })
  );
}

function buildRuritaniaHttpPool(
  engine: ReturnType<typeof createEngine>,
  raw: Record<string, unknown[]>
): { kind: string; id: string; sourceId: string }[] {
  const items: { kind: string; id: string; sourceId: string }[] = [];
  for (const def of engine.kinds.values()) {
    if (!def.bearsClaims) continue;
    const list = raw[def.kind] ?? [];
    for (const record of list) {
      if (!record || typeof record !== 'object' || Array.isArray(record)) continue;
      const entry = record as Record<string, unknown>;
      if (typeof entry.id !== 'string' || entry.id.length === 0) continue;
      const sources = Array.isArray(entry.sources)
        ? entry.sources.filter((source): source is string => typeof source === 'string')
        : [];
      items.push({
        kind: def.kind,
        id: entry.id,
        sourceId: sources[0] ?? 'source-' + def.kind + '-' + entry.id
      });
    }
  }
  const out = items.slice(0, 60);
  let cursor = 0;
  while (out.length < 60 && items.length > 0) {
    const base = items[cursor % items.length]!;
    cursor += 1;
    out.push({ kind: base.kind, id: base.id, sourceId: 'alt-source-' + cursor });
  }
  return out;
}

async function testCalibrationHttp(): Promise<void> {
  const work = tempDir('http');
  const copy = join(work, 'ruritania');
  cpSync(join(ROOT, 'examples', 'ruritania'), copy, { recursive: true });
  const deploymentPath = join(copy, 'deployment.ts');
  const deploymentText = readFileSync(deploymentPath, 'utf8');
  writeFileSync(
    deploymentPath,
    deploymentText.replaceAll('../../src/', pathToFileURL(join(ROOT, 'src')).href + '/')
  );
  const dataBefore = snapshotDir(join(copy, 'data'));

  const loaded = await loadDeployment(copy);
  const checked = loaded.engine.check(loaded.raw, loaded.register);
  assert(
    'calibrate http: temp Ruritania copy loads and validates',
    checked.ok === true && checked.resolved !== undefined,
    checked.findings.map((finding) => finding.message).join(' | ')
  );
  if (checked.resolved === undefined) return;

  const httpItems = buildRuritaniaHttpPool(loaded.engine, loaded.raw);
  assert('calibrate http: pool covers 60 distinct record/source items', httpItems.length === 60, String(httpItems.length));
  const alignments: CalibrationAlignmentRecord[] = [];
  for (let i = 0; i < httpItems.length; i++) {
    const item = httpItems[i]!;
    const record = { kind: item.kind, id: item.id };
    if (i < 15) {
      alignments.push(fixtureAlignment(record, item.sourceId, 'supported', 0.92, { modelId: CANARY_MODEL }));
    } else if (i < 30) {
      alignments.push(fixtureAlignment(record, item.sourceId, 'contradicted', 0.08, { modelId: CANARY_MODEL }));
    } else if (i < 50) {
      alignments.push(fixtureAlignment(record, item.sourceId, 'partly', 0.55, { modelId: CANARY_MODEL }));
    } else {
      alignments.push(
        fixtureAlignment(record, item.sourceId, 'supported', 0.90, {
          modelId: CANARY_MODEL,
          modelFamily: 'canary-family-one'
        })
      );
      alignments.push(
        fixtureAlignment(record, item.sourceId, 'contradicted', 0.10, {
          modelId: CANARY_SECOND_MODEL,
          modelFamily: 'canary-family-two'
        })
      );
    }
  }
  const calDir = join(work, 'calibration');
  const samplePath = join(calDir, 'sample-60.json');
  const labelsPath = join(calDir, 'labels.jsonl');
  const manifest = prepareCalibrationSample(alignments, {
    targetSize: 60,
    seed: 'http-seed',
    createdAt: '2026-06-01T00:00:00.000Z',
    outPath: samplePath
  });
  assert(
    'calibrate http: manifest has 60 cards with canary model ids in hidden scores',
    manifest.actualSize === 60 &&
      manifest.cards.length === 60 &&
      manifest.modelIds.includes(CANARY_MODEL) &&
      manifest.modelIds.includes(CANARY_SECOND_MODEL) &&
      manifest.hidden[manifest.cards[0]!.sampleId] !== undefined
  );

  const CARD_VIEW_KEYS = [
    'captureHash',
    'claim',
    'datasetHash',
    'index',
    'label',
    'record',
    'sampleId',
    'slots',
    'source',
    'sourceId'
  ].sort();
  const SOURCE_KEYS = [
    'archive_url',
    'date',
    'excerpt',
    'id',
    'lang',
    'publisher',
    'title',
    'url'
  ].sort();
  const SLOT_KEYS = [
    'endByte',
    'endLine',
    'page',
    'pageEnd',
    'quote',
    'slot',
    'startByte',
    'startLine'
  ];

  type QueueJson = {
    mode: string;
    blinded: boolean;
    total: number;
    completed: number;
    pending: number;
    skipped: number;
    progress: string;
    card: Record<string, unknown> | null;
    pendingIds: string[];
  };
  const postJson = (baseUrl: string, path: string, payload: unknown) =>
    fetch(baseUrl + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
  const getQueue = async (baseUrl: string) => {
    const resp = await fetch(baseUrl + '/_desk/api/calibrate/queue');
    const text = await resp.text();
    return {
      status: resp.status,
      text,
      leaks: blindLeaksInBody(text),
      json: JSON.parse(text) as QueueJson
    };
  };

  let handle: Awaited<ReturnType<typeof startSiteServer>> | undefined;
  try {
    handle = await startSiteServer({
      siteDir: copy,
      port: 0,
      desk: {
        dir: copy,
        engine: loaded.engine,
        resolved: checked.resolved,
        calibrate: { calDir }
      }
    });
    const baseUrl = handle.url;

    const deskResp = await fetch(baseUrl + '/_desk');
    const deskHtml = await deskResp.text();
    assert(
      'calibrate http: GET /_desk returns 200 HTML with keys 1-6 and s',
      deskResp.status === 200 &&
        ['1', '2', '3', '4', '5', '6', 's'].every((key) => deskHtml.includes('<kbd>' + key + '</kbd>')),
      String(deskResp.status)
    );
    assert(
      'calibrate http: /_desk HTML carries the progress counter and pause/resume guidance',
      deskHtml.includes('id="cal-progress"') &&
        deskHtml.includes('safe to pause and resume anytime') &&
        /0\s*\/\s*0/.test(deskHtml)
    );
    assert(
      'calibrate http: /_desk HTML has zero external script or stylesheet framework dependencies',
      !deskHtml.includes('<script src=') &&
        !deskHtml.includes('<script src') &&
        !deskHtml.includes('<link rel="stylesheet"')
    );
    assert('calibrate http: /_desk HTML has zero em dashes', !deskHtml.includes('\u2014'));
    assert(
      'calibrate http: /_desk HTML never mentions canary model ids or bucket names',
      BLIND_FORBIDDEN_VALUES.every((needle) => !deskHtml.includes(needle))
    );

    const initialQueue = await getQueue(baseUrl);
    const initialLeaks = initialQueue.leaks;
    assert(
      'calibrate http: GET queue is 200 JSON with mode calibrate and blinded true',
      initialQueue.status === 200 &&
        initialQueue.json.mode === 'calibrate' &&
        initialQueue.json.blinded === true &&
        initialQueue.json.total === 60 &&
        initialQueue.json.completed === 0 &&
        initialQueue.json.pending === 60 &&
        initialQueue.json.skipped === 0 &&
        initialQueue.json.progress === '0 / 60',
      JSON.stringify({ status: initialQueue.status, json: initialQueue.json }).slice(0, 500)
    );
    assert(
      'calibrate http: queue response recursively contains no forbidden keys, canary ids or bucket strings',
      initialLeaks.length === 0,
      initialLeaks.join('; ')
    );
    const firstCard = initialQueue.json.card;
    assert(
      'calibrate http: initial queue exposes the first blinded card view',
      firstCard !== null &&
        firstCard.sampleId === manifest.cards[0]?.sampleId &&
        sameJson(Object.keys(firstCard).sort(), CARD_VIEW_KEYS) &&
        sameJson(Object.keys(firstCard.source as Record<string, unknown>).sort(), SOURCE_KEYS) &&
        sameJson(Object.keys(firstCard.record as Record<string, unknown>).sort(), ['id', 'kind']) &&
        typeof firstCard.label === 'string' &&
        firstCard.label.length > 0 &&
        typeof firstCard.claim === 'string' &&
        firstCard.claim.length > 0 &&
        (firstCard.source as Record<string, unknown>).id === firstCard.sourceId &&
        Array.isArray(firstCard.slots) &&
        (firstCard.slots as Record<string, unknown>[]).every(
          (slot) =>
            sameJson(Object.keys(slot).sort(), Object.keys(slot).filter((key) => SLOT_KEYS.includes(key)).sort()) &&
            forbiddenKeysIn(slot).length === 0
        ),
      JSON.stringify(firstCard ?? null).slice(0, 400)
    );
    assert(
      'calibrate http: initial pendingIds lists all 60 sample ids in order',
      sameJson(initialQueue.json.pendingIds, manifest.cards.map((card) => card.sampleId))
    );

    const blockedQueue = await fetch(baseUrl + '/_desk/api/queue');
    const blockedQueueJson = (await blockedQueue.json()) as { ok?: boolean; error?: string };
    const blockedVerdict = await postJson(baseUrl, '/_desk/api/verdict', {
      kind: firstCard?.record && (firstCard.record as { kind: string }).kind,
      id: firstCard?.record && (firstCard.record as { id: string }).id,
      verdict: '1',
      reviewer: 'blocked-reviewer',
      date: '2026-06-01'
    });
    const blockedVerdictJson = (await blockedVerdict.json()) as { ok?: boolean; error?: string };
    const blockedSession = await postJson(baseUrl, '/_desk/api/session', {
      date: '2026-06-01',
      by: 'blocked-reviewer'
    });
    const blockedSessionJson = (await blockedSession.json()) as { ok?: boolean; error?: string };
    assert(
      'calibrate http: canonical desk queue, verdict and session endpoints return 409 in calibrate mode',
      blockedQueue.status === 409 &&
        blockedVerdict.status === 409 &&
        blockedSession.status === 409 &&
        blockedQueueJson.ok === false &&
        blockedVerdictJson.ok === false &&
        blockedSessionJson.ok === false &&
        blockedQueueJson.error === 'Disabled in blinded calibration mode' &&
        blockedVerdictJson.error === 'Disabled in blinded calibration mode' &&
        blockedSessionJson.error === 'Disabled in blinded calibration mode',
      JSON.stringify({
        queue: { status: blockedQueue.status, body: blockedQueueJson },
        verdict: { status: blockedVerdict.status, body: blockedVerdictJson },
        session: { status: blockedSession.status, body: blockedSessionJson }
      })
    );

    const actions: readonly { key: CalibrationVerdictKey; note?: string }[] = [
      { key: '1', note: 'Supports the claim.' },
      { key: '2', note: 'Partly supported.' },
      { key: '3', note: 'Not stated.' },
      { key: '4' },
      { key: '5' },
      { key: '6', note: 'Source contradicts the claim.' },
      { key: 's', note: 'Skip this sitting.' },
      { key: '1' }
    ];
    let expectedCompleted = 0;
    let expectedPending = 60;
    const verdictProblems: string[] = [];
    const verdictLeaks: string[] = [];
    let lastNextSampleId: unknown = null;
    for (let i = 0; i < actions.length; i++) {
      const action = actions[i]!;
      const card = manifest.cards[i]!;
      const resp = await postJson(baseUrl, '/_desk/api/calibrate/verdict', {
        sampleId: card.sampleId,
        verdict: action.key,
        reviewer: 'calibrate-reviewer',
        date: '2026-06-01',
        note: action.note ?? '',
        shownAt: Date.now() - 3000
      });
      const text = await resp.text();
      for (const leak of blindLeaksInBody(text)) verdictLeaks.push('action ' + i + ' ' + leak);
      const body = JSON.parse(text) as Record<string, unknown>;
      if (action.key !== 's') {
        expectedCompleted += 1;
        expectedPending -= 1;
      }
      lastNextSampleId = body.nextSampleId;
      if (
        resp.status !== 200 ||
        body.ok !== true ||
        body.blinded !== true ||
        body.sampleId !== card.sampleId ||
        body.verdictKey !== action.key ||
        body.label !== VERDICT_KEY_TO_LABEL[action.key] ||
        body.skipped !== (action.key === 's') ||
        body.completed !== expectedCompleted ||
        body.pending !== expectedPending ||
        body.total !== 60 ||
        body.progress !== expectedCompleted + ' / 60' ||
        (action.key !== 's' && body.nextSampleId === card.sampleId) ||
        typeof body.nextSampleId !== 'string'
      ) {
        verdictProblems.push(
          'action ' +
            i +
            ' ' +
            action.key +
            ' -> ' +
            JSON.stringify({ status: resp.status, body })
        );
      }
    }
    assert(
      'calibrate http: verdict POST accepts keys 1-6 and s and updates completed/pending/progress',
      verdictProblems.length === 0,
      verdictProblems.join('; ')
    );
    assert(
      'calibrate http: verdict POST responses carry no forbidden keys, canary ids or buckets',
      verdictLeaks.length === 0,
      verdictLeaks.join('; ')
    );
    assert(
      'calibrate http: last verdict response points to a still-pending card',
      typeof lastNextSampleId === 'string' && lastNextSampleId !== manifest.cards[7]?.sampleId
    );

    const labelsAfterFirstSitting = loadCalibrationLabels(labelsPath);
    const skippedLabel = labelsAfterFirstSitting.find(
      (entry) => entry.sampleId === manifest.cards[6]?.sampleId
    );
    const contradictedLabel = labelsAfterFirstSitting.find(
      (entry) => entry.sampleId === manifest.cards[5]?.sampleId
    );
    assert(
      'calibrate http: verdicts append blinded JSONL labels without touching YAML',
      labelsAfterFirstSitting.length === 8 &&
        labelsAfterFirstSitting.every((entry) => entry.blinded === true) &&
        skippedLabel?.verdictKey === 's' &&
        skippedLabel?.label === 'skipped' &&
        skippedLabel?.seconds === 0 &&
        contradictedLabel?.verdictKey === '6' &&
        contradictedLabel?.label === 'contradicted' &&
        contradictedLabel?.note === 'Source contradicts the claim.',
      JSON.stringify({
        count: labelsAfterFirstSitting.length,
        skipped: skippedLabel ?? null,
        contradicted: contradictedLabel ?? null
      })
    );

    const queueAfterFirst = await getQueue(baseUrl);
    assert(
      'calibrate http: queue reflects 7 completed, 53 pending (including skip) and 1 skipped card',
      queueAfterFirst.status === 200 &&
        queueAfterFirst.json.completed === 7 &&
        queueAfterFirst.json.pending === 53 &&
        queueAfterFirst.json.skipped === 1 &&
        queueAfterFirst.json.total === 60 &&
        queueAfterFirst.json.progress === '7 / 60' &&
        queueAfterFirst.json.card?.sampleId === manifest.cards[6]?.sampleId &&
        queueAfterFirst.json.pendingIds.length === 53 &&
        queueAfterFirst.json.pendingIds.includes(manifest.cards[6]!.sampleId) &&
        !queueAfterFirst.json.pendingIds.includes(manifest.cards[0]!.sampleId) &&
        !queueAfterFirst.json.pendingIds.includes(manifest.cards[7]!.sampleId) &&
        queueAfterFirst.leaks.length === 0,
      JSON.stringify({
        status: queueAfterFirst.status,
        completed: queueAfterFirst.json.completed,
        pending: queueAfterFirst.json.pending,
        skipped: queueAfterFirst.json.skipped,
        progress: queueAfterFirst.json.progress,
        leaks: queueAfterFirst.leaks
      })
    );

    await handle.close();
    handle = undefined;

    handle = await startSiteServer({
      siteDir: copy,
      port: 0,
      desk: {
        dir: copy,
        engine: loaded.engine,
        resolved: checked.resolved,
        calibrate: { calDir }
      }
    });
    const resumed = await getQueue(handle.url);
    assert(
      'calibrate http: restart resumes with completed/pending counts and skips completed cards',
      resumed.status === 200 &&
        resumed.json.completed === 7 &&
        resumed.json.pending === 53 &&
        resumed.json.skipped === 1 &&
        resumed.json.total === 60 &&
        resumed.json.progress === '7 / 60' &&
        resumed.json.card?.sampleId === manifest.cards[6]?.sampleId &&
        resumed.json.pendingIds.length === 53 &&
        resumed.json.pendingIds.includes(manifest.cards[6]!.sampleId) &&
        !resumed.json.pendingIds.includes(manifest.cards[0]!.sampleId) &&
        !resumed.json.pendingIds.includes(manifest.cards[1]!.sampleId) &&
        resumed.leaks.length === 0,
      JSON.stringify({
        status: resumed.status,
        completed: resumed.json.completed,
        pending: resumed.json.pending,
        skipped: resumed.json.skipped,
        progress: resumed.json.progress,
        leaks: resumed.leaks
      })
    );

    const resumeCardId = manifest.cards[6]!.sampleId;
    const resumeResp = await postJson(handle.url, '/_desk/api/calibrate/verdict', {
      sampleId: resumeCardId,
      verdict: '6',
      reviewer: 'calibrate-reviewer',
      date: '2026-06-02',
      note: 'Contradiction recorded after resume.',
      shownAt: Date.now() - 2000
    });
    const resumeBody = (await resumeResp.json()) as Record<string, unknown>;
    assert(
      'calibrate http: relabeling the skipped card after restart accepts key 6 and clears skipped',
      resumeResp.status === 200 &&
        resumeBody.ok === true &&
        resumeBody.sampleId === resumeCardId &&
        resumeBody.verdictKey === '6' &&
        resumeBody.label === 'contradicted' &&
        resumeBody.skipped === false &&
        resumeBody.completed === 8 &&
        resumeBody.pending === 52 &&
        resumeBody.progress === '8 / 60',
      JSON.stringify(resumeBody)
    );
    const queueAfterResume = await getQueue(handle.url);
    assert(
      'calibrate http: queue after relabel has zero skipped and next card follows resume order',
      queueAfterResume.json.completed === 8 &&
        queueAfterResume.json.pending === 52 &&
        queueAfterResume.json.skipped === 0 &&
        queueAfterResume.json.card?.sampleId === manifest.cards[8]?.sampleId &&
        !queueAfterResume.json.pendingIds.includes(resumeCardId) &&
        queueAfterResume.leaks.length === 0,
      JSON.stringify({
        completed: queueAfterResume.json.completed,
        pending: queueAfterResume.json.pending,
        skipped: queueAfterResume.json.skipped,
        card: queueAfterResume.json.card?.sampleId
      })
    );

    const remainingIds = queueAfterResume.json.pendingIds;
    const finalKeys: readonly CalibrationVerdictKey[] = ['1', '2', '3', '4', '5', '6'];
    let restProblems = '';
    let finalNext: unknown = 'unset';
    for (let i = 0; i < remainingIds.length; i++) {
      const sampleId = remainingIds[i]!;
      const key = finalKeys[i % finalKeys.length]!;
      const resp = await postJson(handle.url, '/_desk/api/calibrate/verdict', {
        sampleId,
        verdict: key,
        reviewer: 'calibrate-reviewer',
        date: '2026-06-02',
        ...(key === '6' ? { note: 'Final contradiction.' } : {}),
        shownAt: Date.now() - 1000
      });
      const body = (await resp.json()) as Record<string, unknown>;
      finalNext = body.nextSampleId;
      if (
        resp.status !== 200 ||
        body.ok !== true ||
        body.sampleId !== sampleId ||
        body.verdictKey !== key ||
        body.skipped !== false ||
        body.completed !== 8 + i + 1
      ) {
        restProblems = JSON.stringify({ status: resp.status, body });
        break;
      }
    }
    assert(
      'calibrate http: remaining 52 cards can be labeled through the blinded verdict endpoint',
      restProblems === '',
      restProblems
    );
    assert('calibrate http: final verdict points to no next card', finalNext === null, JSON.stringify(finalNext));
    const completedQueue = await getQueue(handle.url);
    assert(
      'calibrate http: completed sample reports 60 of 60 with no pending cards or card payload',
      completedQueue.status === 200 &&
        completedQueue.json.completed === 60 &&
        completedQueue.json.pending === 0 &&
        completedQueue.json.skipped === 0 &&
        completedQueue.json.total === 60 &&
        completedQueue.json.progress === '60 / 60' &&
        completedQueue.json.card === null &&
        completedQueue.json.pendingIds.length === 0 &&
        completedQueue.leaks.length === 0,
      JSON.stringify({
        completed: completedQueue.json.completed,
        pending: completedQueue.json.pending,
        progress: completedQueue.json.progress,
        card: completedQueue.json.card,
        leaks: completedQueue.leaks
      })
    );
    const finalLabels = loadCalibrationLabels(labelsPath);
    assert(
      'calibrate http: final label ledger has 61 lines covering all 60 cards with no pending work',
      finalLabels.length === 61 &&
        latestLabelsBySampleId(finalLabels).size === 60 &&
        pendingCalibrationCards(manifest, finalLabels).length === 0
    );
  } finally {
    if (handle !== undefined) {
      await handle.close().catch(() => undefined);
    }
  }

  const dataProblems = snapshotDiff(dataBefore, snapshotDir(join(copy, 'data')));
  assert(
    'calibrate http: every file under temp data/ stays byte-identical after the full desk run',
    dataProblems === '',
    dataProblems
  );
}

function testCalibrateCli(): void {
  const work = tempDir('cli');
  const deployDir = join(work, 'deployment');
  mkdirSync(deployDir, { recursive: true });
  const pool = fitterAlignments();
  const alignmentsPath = join(work, 'alignments.jsonl');
  writeFileSync(alignmentsPath, pool.map((record) => JSON.stringify(record)).join('\n') + '\n', 'utf8');

  const prepareRun = runCli([
    'calibrate',
    'prepare',
    deployDir,
    '--alignments',
    alignmentsPath,
    '--sample',
    '60',
    '--seed',
    'cli-seed'
  ]);
  const calDir = join(deployDir, 'calibration');
  const samplePath = join(calDir, 'sample-60.json');
  assert(
    'cli calibrate prepare: exits 0 and writes sample-60.json',
    prepareRun.status === 0 && existsSync(samplePath),
    `${prepareRun.status} ${prepareRun.stdout}${prepareRun.stderr}`
  );
  if (!existsSync(samplePath)) return;
  const manifest = loadCalibrationSample(samplePath);
  assert(
    'cli calibrate prepare: sample is the deterministic 60-card stratified manifest',
    manifest.actualSize === 60 &&
      manifest.targetSize === 60 &&
      manifest.seed === 'cli-seed' &&
      manifest.cards.length === 60 &&
      manifest.bucketCounts['high-accept'] === 15 &&
      manifest.bucketCounts['high-reject'] === 15 &&
      manifest.bucketCounts.ambiguous === 20 &&
      manifest.bucketCounts.disagreement === 10,
    JSON.stringify({ counts: manifest.bucketCounts, actualSize: manifest.actualSize, seed: manifest.seed })
  );

  const plan = labelPlanForFitter(manifest);
  const labelsPath = join(calDir, 'labels.jsonl');
  for (const card of manifest.cards) {
    const verdict = plan.get(card.sampleId)!;
    const note = verdict === '1' || verdict === '6' ? 'Checked ' + card.sampleId : undefined;
    recordCalibrationLabel(labelsPath, {
      manifest,
      sampleId: card.sampleId,
      verdict,
      reviewer: 'blinded-reviewer',
      date: '2026-06-01',
      seconds: verdict === 's' ? 0 : 15,
      ...(note !== undefined ? { note } : {}),
      recordedAt: '2026-06-01T12:00:00.000Z'
    });
  }

  const fitRun = runCli(['calibrate', 'fit', deployDir, '--preset', 'strict']);
  const goldenPath = join(calDir, 'golden-60.jsonl');
  const policyPath = join(calDir, 'policy.json');
  assert(
    'cli calibrate fit: exits 0 and writes golden-60.jsonl and policy.json',
    fitRun.status === 0 && existsSync(goldenPath) && existsSync(policyPath),
    `${fitRun.status} ${fitRun.stdout}${fitRun.stderr}`
  );
  if (!existsSync(policyPath) || !existsSync(goldenPath)) return;
  const policy = JSON.parse(readFileSync(policyPath, 'utf8')) as CalibrationPolicy;
  assert(
    'cli calibrate fit: strict policy carries the golden hash and evaluation counts',
    policy.preset === 'strict' &&
      policy.routeDisagreementsToDesk === true &&
      policy.autoReject >= 0 &&
      policy.autoReject < policy.autoAccept &&
      policy.autoAccept <= 1 &&
      policy.goldenHash === sha256File(goldenPath) &&
      policy.metrics.evaluatedCount === 56 &&
      policy.metrics.contestedCount === 3 &&
      policy.metrics.skippedCount === 1,
    JSON.stringify({
      preset: policy.preset,
      goldenHash: policy.goldenHash,
      autoAccept: policy.autoAccept,
      autoReject: policy.autoReject,
      metrics: {
        evaluated: policy.metrics.evaluatedCount,
        contested: policy.metrics.contestedCount,
        skipped: policy.metrics.skippedCount
      }
    })
  );
  const goldenText = readFileSync(goldenPath, 'utf8');
  const goldenLines = goldenText.split('\n').filter((line) => line.trim().length > 0);
  assert(
    'cli calibrate fit: golden-60.jsonl holds 59 label-only rows with no probabilities or buckets',
    goldenLines.length === 59 &&
      !goldenText.includes('"probability"') &&
      !goldenText.includes('"bucket"') &&
      !goldenText.includes(CANARY_MODEL) &&
      BLIND_FORBIDDEN_VALUES.every((needle) => !goldenText.includes(needle)),
    JSON.stringify({ lines: goldenLines.length })
  );

  const goodCheck = runCli(['calibrate', 'check', deployDir, '--alignments', alignmentsPath]);
  assert(
    'cli calibrate check: exits 0 on identical candidate predictions',
    goodCheck.status === 0,
    `${goodCheck.status} ${goodCheck.stdout}${goodCheck.stderr}`
  );
  const explicitCalCheck = runCli([
    'calibrate',
    'check',
    deployDir,
    '--alignments',
    alignmentsPath,
    '--cal-dir',
    calDir
  ]);
  assert(
    'cli calibrate check: accepts an explicit --cal-dir',
    explicitCalCheck.status === 0,
    `${explicitCalCheck.status} ${explicitCalCheck.stdout}${explicitCalCheck.stderr}`
  );
  const degradedPath = join(work, 'degraded.jsonl');
  writeFileSync(
    degradedPath,
    pool.map(degradeAlignment).map((record) => JSON.stringify(record)).join('\n') + '\n',
    'utf8'
  );
  const badCheck = runCli(['calibrate', 'check', deployDir, '--alignments', degradedPath]);
  assert(
    'cli calibrate check: exits 1 on degraded predictions',
    badCheck.status === 1,
    `${badCheck.status} ${badCheck.stdout}${badCheck.stderr}`
  );

  const unknownSubcommand = runCli(['calibrate', 'bogus', deployDir]);
  assert(
    'cli calibrate: unknown subcommand exits 2',
    unknownSubcommand.status === 2,
    `${unknownSubcommand.status} ${unknownSubcommand.stdout}${unknownSubcommand.stderr}`
  );
  const missingAlignments = runCli([
    'calibrate',
    'check',
    deployDir,
    '--alignments',
    join(work, 'missing.jsonl')
  ]);
  assert(
    'cli calibrate check: missing alignment file exits 2',
    missingAlignments.status === 2,
    `${missingAlignments.status} ${missingAlignments.stdout}${missingAlignments.stderr}`
  );
  const serveNoDesk = runCli(['serve', join(ROOT, 'examples', 'ruritania'), '--calibrate'], 15000);
  assert(
    'cli serve: --calibrate without --desk exits 2',
    serveNoDesk.status === 2,
    `${serveNoDesk.status} ${serveNoDesk.stdout}${serveNoDesk.stderr}`
  );

  const tamperNeedle = '"reviewer":"blinded-reviewer"';
  const tamperedGolden = goldenText.replace(tamperNeedle, '"reviewer":"blinded-reviewes"');
  assert('cli calibrate fixture: golden contains the reviewer field', tamperedGolden !== goldenText);
  writeFileSync(goldenPath, tamperedGolden, 'utf8');
  const tamperedCheck = runCli(['calibrate', 'check', deployDir, '--alignments', alignmentsPath]);
  assert(
    'cli calibrate check: exits 1 on a tampered golden set',
    tamperedCheck.status === 1,
    `${tamperedCheck.status} ${tamperedCheck.stdout}${tamperedCheck.stderr}`
  );
}

async function main(): Promise<void> {
  try {
    console.log('  -- calibration constants, parsing and helpers --');
    testConstantsParsingAndBuckets();

    console.log('  -- stratified 60-record sampler --');
    testSampler();

    console.log('  -- multi-model grouping and disagreement --');
    testGroupingAndDisagreement();

    console.log('  -- pause and resume label ledger --');
    testPauseResume();

    console.log('  -- desk verdict key 6 contradicted --');
    await testDeskVerdictSix();

    console.log('  -- blinded card view --');
    testBlindedCardView();

    console.log('  -- threshold helpers --');
    testThresholdHelpers();

    console.log('  -- threshold fitter and golden set --');
    const fitContext = testThresholdFitter();

    console.log('  -- golden regression verifier --');
    testGoldenRegression(fitContext);

    console.log('  -- HTTP calibration desk blinding --');
    await testCalibrationHttp();

    console.log('  -- CLI calibrate end to end --');
    testCalibrateCli();
  } finally {
    cleanup();
  }
  const leftovers = tempDirs.filter((dir) => existsSync(dir));
  assert('all temp directories are cleaned up', leftovers.length === 0, leftovers.join(', '));
}

main()
  .then(() => {
    console.log('\n  calibrate: ' + passes + ' passed, ' + failures + ' failed');
    process.exit(failures === 0 ? 0 : 1);
  })
  .catch((err: unknown) => {
    cleanup();
    console.error('  FAIL  calibrate crashed: ' + (err instanceof Error ? err.stack : String(err)));
    console.log('\n  calibrate: ' + passes + ' passed, ' + (failures + 1) + ' failed');
    process.exit(1);
  });
