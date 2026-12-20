/**
 * test/perturb.ts: offline tests for the synthetic perturbation benchmark.
 *
 * Covers the synthetic Capture Store fixture built from real examples/ruritania
 * records plus hedge-rich, numeric, and leap-year synthetic cases,
 * deterministic 3,000-case suite generation, balanced mutation families, the
 * single-slot mutation invariant, positive controls, JSONL round-tripping and
 * tamper detection, strong, weak, and span-hallucinating mock adapters,
 * dry-run zero-call behavior, report formatting, and the `deepepisteme perturb`
 * CLI. Zero network calls.
 */

import { spawnSync } from 'node:child_process';
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  CAPTURE_SCHEMA_VERSION,
  sha256Hex,
  type CaptureLineOffset,
  type CaptureMeta,
  type CaptureOffsets
} from '../src/ops/capture.ts';
import {
  createMockDecisionAdapter,
  type DecisionAdapter,
  type DecisionEvaluateInput,
  type DecisionOutcome,
  type DecisionQuestion
} from '../src/ops/decision.ts';
import { loadDeployment, type LoadedDeployment } from '../src/ops/loader.ts';
import {
  CONTRADICTION_RECALL_BAR,
  DEFAULT_PERTURBATION_COUNT,
  DEFAULT_PERTURBATION_SEED,
  PERTURBATION_FAMILIES,
  PERTURBATION_SCHEMA_VERSION,
  SPAN_NOT_FOUND_BAR,
  computeSuiteHash,
  extractBasePairsFromDeployment,
  formatPerturbationReportJson,
  formatPerturbationReportMarkdown,
  generatePerturbationSuite,
  parsePerturbationSuiteJsonl,
  readPerturbationSuite,
  runPerturbationBenchmark,
  serializePerturbationSuiteJsonl,
  writePerturbationSuite,
  type AdapterBenchmarkPricing,
  type AdapterBenchmarkResult,
  type BenchmarkAdapterEntry,
  type PerturbationBenchmarkReport,
  type PerturbationCase,
  type PerturbationSuite
} from '../src/ops/perturb.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const BIN = join(ROOT, 'bin', 'deepepisteme.js');
const RURITANIA_DIR = join(ROOT, 'examples', 'ruritania');
const FIXED_ISO = '2026-01-02T03:04:05.000Z';
const ALIGNMENT_VERDICTS = ['supported', 'partly', 'contradicted', 'not-stated', 'unreadable'] as const;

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

// ---------------------------------------------------------------------------
// Synthetic Capture Store fixture
// ---------------------------------------------------------------------------

interface WrittenCapture {
  sourceId: string;
  sha256: string;
  text: string;
}

function writeCaptureFixture(
  storeDir: string,
  sourceId: string,
  url: string,
  text: string,
  manifestLines: string[]
): WrittenCapture {
  mkdirSync(storeDir, { recursive: true });
  const textLines = text.split('\n');
  let cursor = 0;
  const lines: CaptureLineOffset[] = textLines.map((lineText, index) => {
    const startByte = cursor;
    const endByte = startByte + Buffer.byteLength(lineText, 'utf8');
    cursor = endByte + 1;
    return { line: index + 1, page: null, startByte, endByte };
  });
  const totalBytes = Buffer.byteLength(text, 'utf8');
  const rawBytes = Buffer.from(text, 'utf8');
  const sha = sha256Hex(new Uint8Array(rawBytes));
  const offsets: CaptureOffsets = {
    schemaVersion: CAPTURE_SCHEMA_VERSION,
    sha256: sha,
    byteLength: totalBytes,
    lineCount: lines.length,
    pages: [],
    lines,
    blocks: [
      {
        index: 0,
        page: null,
        tag: 'p',
        startByte: 0,
        endByte: totalBytes,
        startLine: 1,
        endLine: Math.max(1, lines.length)
      }
    ]
  };
  const meta: CaptureMeta = {
    schemaVersion: CAPTURE_SCHEMA_VERSION,
    sha256: sha,
    requestedUrl: url,
    finalUrl: url,
    httpStatus: 200,
    fetchedAt: FIXED_ISO,
    contentType: 'text/plain; charset=utf-8',
    rawExtension: 'txt',
    rawByteLength: rawBytes.length,
    waybackSnapshotUrl: null,
    extractor: 'perturb-test',
    extractorVersion: 'test',
    quality: {
      unreadableRatio: 0,
      boilerplateRatio: 0,
      ocrMeanConfidence: null,
      qualityFloorPassed: true
    }
  };
  const dir = join(storeDir, sha);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'raw.txt'), rawBytes);
  writeFileSync(join(dir, 'text.txt'), text, 'utf8');
  writeFileSync(join(dir, 'offsets.json'), JSON.stringify(offsets, null, 2) + '\n', 'utf8');
  writeFileSync(join(dir, 'meta.json'), JSON.stringify(meta, null, 2) + '\n', 'utf8');
  manifestLines.push(JSON.stringify({ id: sourceId, sha256: sha, url }));
  return { sourceId, sha256: sha, text };
}

function sourceUrlFor(loaded: LoadedDeployment, sourceId: string): string {
  const sources = Array.isArray(loaded.raw['source']) ? loaded.raw['source'] : [];
  for (const item of sources) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    if (record['id'] === sourceId && typeof record['url'] === 'string') return record['url'];
  }
  return `https://example.invalid/sources/${sourceId}`;
}

/**
 * Build the synthetic Capture Store from a deployment's real records plus
 * synthetic edge-case records, using the engine's own slot decomposition so
 * every base slot sentence appears verbatim in its source capture text.
 */
function buildCaptureStore(capturesDir: string, loaded: LoadedDeployment): Map<string, WrittenCapture> {
  const linesBySource = new Map<string, string[]>();
  const addLine = (sourceId: string, line: string): void => {
    const existing = linesBySource.get(sourceId);
    if (existing) existing.push(line);
    else linesBySource.set(sourceId, [line]);
  };

  for (const [kind, list] of Object.entries(loaded.raw)) {
    if (kind === 'source' || !Array.isArray(list)) continue;
    for (const item of list) {
      if (item === null || typeof item !== 'object' || Array.isArray(item)) continue;
      const record = item as Record<string, unknown>;
      const sources = Array.isArray(record['sources'])
        ? record['sources'].filter((entry): entry is string => typeof entry === 'string')
        : [];
      if (sources.length === 0) continue;
      const slots = loaded.engine.slots(kind, record);
      if (slots.length === 0) continue;
      const recordId = typeof record['id'] === 'string' ? record['id'] : 'record';
      for (const sourceId of sources) {
        addLine(sourceId, `Record ${kind}:${recordId}`);
        for (const slot of slots) addLine(sourceId, slot.sentence);
      }
    }
  }

  for (const item of Array.isArray(loaded.raw['source']) ? loaded.raw['source'] : []) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    const id = record['id'];
    if (typeof id !== 'string' || linesBySource.has(id)) continue;
    const title = typeof record['title'] === 'string' ? record['title'] : id;
    addLine(id, title);
  }

  const manifestLines: string[] = [];
  const written = new Map<string, WrittenCapture>();
  for (const [sourceId, lines] of [...linesBySource.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const capture = writeCaptureFixture(
      capturesDir,
      sourceId,
      sourceUrlFor(loaded, sourceId),
      lines.join('\n'),
      manifestLines
    );
    written.set(sourceId, capture);
  }
  writeFileSync(join(capturesDir, 'manifest.jsonl'), `${manifestLines.join('\n')}\n`, 'utf8');
  return written;
}

/**
 * Build a temporary deployment copy carrying the real examples/ruritania
 * records plus synthetic hedge-rich, numeric, and leap-year records, all
 * parsed by the real Ruritania deployment module.
 */
function buildSyntheticDeployment(work: string): string {
  const depDir = join(work, 'ruritania-synthetic');
  mkdirSync(depDir, { recursive: true });
  cpSync(join(RURITANIA_DIR, 'data'), join(depDir, 'data'), { recursive: true });
  const deploymentUrl = pathToFileURL(join(RURITANIA_DIR, 'deployment.ts')).href;
  writeFileSync(
    join(depDir, 'deployment.ts'),
    `import ruritania from ${JSON.stringify(deploymentUrl)};\nexport default ruritania;\n`,
    'utf8'
  );
  appendFileSync(
    join(depDir, 'data', 'sources.yaml'),
    [
      '',
      '- id: syn-edge',
      '  title: "Synthetic edge-case source"',
      '  publisher: Synthetic Test',
      '  date: "2024-01-31"',
      '  url: https://example.invalid/syn-edge',
      '  tier: 1',
      '  lang: en',
      ''
    ].join('\n'),
    'utf8'
  );
  appendFileSync(
    join(depDir, 'data', 'positions.yaml'),
    [
      '',
      '- id: syn-pos-leap-2024',
      '  role: role-infra-minister',
      '  holder: elena-varn',
      '  start: "2024-01-31"',
      '  end: "2024-02-29"',
      '  confidence: A',
      '  sources: [syn-edge]',
      '',
      '- id: syn-pos-leap-2023',
      '  role: role-infra-deputy',
      '  holder: marco-tell',
      '  start: "2023-01-31"',
      '  end: "2024-02-29"',
      '  confidence: A',
      '  sources: [syn-edge]',
      ''
    ].join('\n'),
    'utf8'
  );
  appendFileSync(
    join(depDir, 'data', 'events.yaml'),
    [
      '',
      '- id: syn-ev-reportedly',
      '  date: "2024-01-31"',
      '  title_en: "Reportedly awarded numeric contract"',
      '  category: political',
      '  summary: "The ministry reportedly awarded a 100 point concession worth +10% without publication."',
      '  confidence: A',
      '  sources: [syn-edge]',
      '',
      '- id: syn-ev-allegedly',
      '  date: "2023-01-31"',
      '  title_en: "Allegedly shifted project funds"',
      '  category: political',
      '  summary: "The ministry allegedly moved 100 units and a +10% share to a contractor."',
      '  confidence: A',
      '  sources: [syn-edge]',
      ''
    ].join('\n'),
    'utf8'
  );
  appendFileSync(
    join(depDir, 'data', 'contracts.yaml'),
    [
      '',
      '- id: syn-ctr-numeric',
      '  title_en: "Synthetic numeric rail contract"',
      '  institution: ministry-infrastructure',
      '  kind: concession',
      '  award: { value: "+10%", currency: EUR, year: 2024 }',
      '  winner: ruritania-railways',
      '  status: signed',
      '  start: "2024-01-31"',
      '  end: "2024-02-29"',
      '  confidence: A',
      '  sources: [syn-edge]',
      ''
    ].join('\n'),
    'utf8'
  );
  appendFileSync(
    join(depDir, 'data', 'relationships.yaml'),
    [
      '',
      '- id: syn-rel-finance',
      '  from: elena-varn',
      '  to: marco-tell',
      '  type: funding',
      '  description: "The ministry reportedly paid 100 units and a +10% share, allegedly without a receipt."',
      '  start: "2023-01-31"',
      '  end: "2024-02-29"',
      '  finance: { amount: 100, currency: EUR, year: 2024 }',
      '  equity: { pct: 10 }',
      '  confidence: A',
      '  sources: [syn-edge]',
      ''
    ].join('\n'),
    'utf8'
  );
  return depDir;
}

// ---------------------------------------------------------------------------
// Validation helpers and mock adapter setup
// ---------------------------------------------------------------------------

function isValidCalendarDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const year = Number.parseInt(match[1]!, 10);
  const month = Number.parseInt(match[2]!, 10);
  const day = Number.parseInt(match[3]!, 10);
  if (month < 1 || month > 12 || day < 1) return false;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const maxDay = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]!;
  return day <= maxDay;
}

function isValidDateShift(original: string, mutated: string): boolean {
  const dayPattern = /^\d{4}-\d{2}-\d{2}$/;
  if (dayPattern.test(original) && dayPattern.test(mutated)) {
    return (
      isValidCalendarDate(original) &&
      isValidCalendarDate(mutated) &&
      original !== mutated &&
      original.slice(0, 7) !== mutated.slice(0, 7)
    );
  }
  const monthPattern = /^\d{4}-\d{2}$/;
  if (monthPattern.test(original) && monthPattern.test(mutated)) {
    const originalMonth = Number.parseInt(original.slice(5, 7), 10);
    const mutatedMonth = Number.parseInt(mutated.slice(5, 7), 10);
    return (
      originalMonth >= 1 &&
      originalMonth <= 12 &&
      mutatedMonth >= 1 &&
      mutatedMonth <= 12 &&
      original !== mutated
    );
  }
  if (/^\d{4}$/.test(original) && /^\d{4}$/.test(mutated)) {
    return original !== mutated;
  }
  return false;
}

function fingerprint(text: string): number {
  let hash = 2166136261;
  for (let index = 0; index < text.length; index++) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function buildPromptMaps(suite: PerturbationSuite): {
  byQuestionSet: Map<string, string>;
  bySentence: Map<string, string>;
} {
  const byQuestionSet = new Map<string, string>();
  const bySentence = new Map<string, string>();
  for (const c of suite.cases) {
    for (const slot of c.baseSlots) bySentence.set(slot.sentence, 'supported');
    for (const slot of c.slots) {
      if (slot.sentence !== c.mutatedSentence) bySentence.set(slot.sentence, 'supported');
    }
  }
  for (const c of suite.cases) {
    if (c.mutatedSentence !== null) {
      if (c.expectedVerdict === 'supported') bySentence.set(c.mutatedSentence, 'supported');
      else if (c.expectedVerdict === 'contradicted') bySentence.set(c.mutatedSentence, 'contradicted');
      else if (bySentence.get(c.mutatedSentence) !== 'contradicted') {
        bySentence.set(c.mutatedSentence, c.expectedVerdict);
      }
    }
  }
  for (const c of suite.cases) {
    const key = JSON.stringify(c.slots.map((slot) => slot.sentence));
    if (!byQuestionSet.has(key)) byQuestionSet.set(key, c.expectedVerdict);
  }
  return { byQuestionSet, bySentence };
}

function expectedForQuestion(map: ReadonlyMap<string, string>, prompt: string): string {
  const exact = map.get(prompt);
  if (exact !== undefined) return exact;
  let bestKey = '';
  let bestValue: string | undefined;
  for (const [sentence, verdict] of map) {
    if (sentence.length <= bestKey.length) continue;
    if (prompt.includes(sentence) || sentence.includes(prompt)) {
      bestKey = sentence;
      bestValue = verdict;
    }
  }
  return bestValue ?? 'supported';
}

function outcome(question: DecisionQuestion, choice: string): DecisionOutcome {
  let chosen = choice;
  if (question.kind === 'choice' && Array.isArray(question.choices) && !question.choices.includes(chosen)) {
    chosen = question.choices.includes('supported') ? 'supported' : (question.choices[0] ?? chosen);
  } else if (question.kind === 'noul' && !['yes', 'no', 'true', 'false'].includes(chosen)) {
    chosen = 'yes';
  } else if (question.kind === 'score' && Array.isArray(question.rubric) && !question.rubric.includes(chosen)) {
    chosen = question.rubric[0] ?? chosen;
  }
  return { id: question.id, choice: chosen, probability: 0.95, confidence: 0.9 };
}

function observingAdapter(base: DecisionAdapter, counter: { calls: number }): DecisionAdapter {
  return {
    id: base.id,
    family: base.family,
    multimodal: base.multimodal,
    evaluate(input: DecisionEvaluateInput) {
      counter.calls += 1;
      return base.evaluate(input);
    }
  };
}

function adapterResultOf(report: PerturbationBenchmarkReport, modelId: string): AdapterBenchmarkResult {
  const found = report.adapters.find((entry) => entry.modelId === modelId);
  if (!found) {
    throw new Error(
      `missing adapter result for ${modelId}; found ${report.adapters.map((entry) => entry.modelId).join(', ')}`
    );
  }
  return found;
}

function tamperFirstLine(line: string): string {
  const parsed = JSON.parse(line) as Record<string, unknown>;
  if (typeof parsed['mutatedValue'] === 'string') {
    parsed['mutatedValue'] = `${parsed['mutatedValue']} TAMPERED`;
  } else {
    parsed['expectedVerdict'] = 'partly';
  }
  return JSON.stringify(parsed);
}

function runCli(args: readonly string[]) {
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env }
  });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const work = mkdtempSync(join(tmpdir(), 'deepepisteme-perturb-'));
  try {
    const capturesDir = join(work, 'captures');
    mkdirSync(capturesDir, { recursive: true });

    const ruritania = await loadDeployment(RURITANIA_DIR);
    const syntheticDeploymentDir = buildSyntheticDeployment(work);
    const syntheticLoaded = await loadDeployment(syntheticDeploymentDir);

    // 1. Synthetic Capture Store built from real examples/ruritania records plus edge cases.
    const captures = buildCaptureStore(capturesDir, syntheticLoaded);
    assert(
      'synthetic captures: store contains ruritania sources and syn-edge',
      captures.has('syn-edge') && captures.size >= 5,
      `captures=${captures.size}`
    );
    const edgeCapture = captures.get('syn-edge');
    assert(
      'synthetic captures: syn-edge text includes hedge, numeric, and leap-year values',
      edgeCapture !== undefined &&
        edgeCapture.text.includes('reportedly') &&
        edgeCapture.text.includes('allegedly') &&
        edgeCapture.text.includes('100') &&
        edgeCapture.text.includes('+10%') &&
        edgeCapture.text.includes('2024-01-31') &&
        edgeCapture.text.includes('2023-01-31') &&
        edgeCapture.text.includes('2024-02-29'),
      edgeCapture?.text ?? 'missing syn-edge capture'
    );
    const metaOnDisk = JSON.parse(
      readFileSync(join(capturesDir, edgeCapture!.sha256, 'meta.json'), 'utf8')
    ) as { quality?: { qualityFloorPassed?: boolean } };
    assert(
      'synthetic captures: meta qualityFloorPassed is true',
      metaOnDisk.quality?.qualityFloorPassed === true,
      JSON.stringify(metaOnDisk)
    );

    const extractedRuritania = extractBasePairsFromDeployment({
      records: ruritania.raw,
      capturesDir,
      slotDecomposer: (kind, record) => ruritania.engine.slots(kind, record)
    });
    assert(
      'extractBasePairsFromDeployment loads base pairs from the synthetic Capture Store for examples/ruritania',
      Array.isArray(extractedRuritania) &&
        extractedRuritania.length > 0 &&
        extractedRuritania.every(
          (pair) =>
            /^[0-9a-f]{64}$/.test(pair.captureHash) &&
            typeof pair.captureText === 'string' &&
            pair.captureText.length > 0
        ),
      `count=${Array.isArray(extractedRuritania) ? extractedRuritania.length : String(extractedRuritania)}`
    );
    const extractedSynthetic = extractBasePairsFromDeployment({
      records: syntheticLoaded.raw,
      capturesDir,
      slotDecomposer: (kind, record) => syntheticLoaded.engine.slots(kind, record)
    });
    assert(
      'extractBasePairsFromDeployment loads synthetic edge-case base pairs',
      Array.isArray(extractedSynthetic) &&
        extractedSynthetic.length > extractedRuritania.length &&
        extractedSynthetic.some((pair) => pair.sourceId === 'syn-edge'),
      `synthetic=${Array.isArray(extractedSynthetic) ? extractedSynthetic.length : String(extractedSynthetic)} ruritania=${Array.isArray(extractedRuritania) ? extractedRuritania.length : String(extractedRuritania)}`
    );

    // 2. Real 3,000-case suite generation from examples/ruritania plus synthetic captures.
    const genStart = performance.now();
    const suiteA = generatePerturbationSuite({
      basePairs: extractedSynthetic,
      seed: DEFAULT_PERTURBATION_SEED,
      targetCount: DEFAULT_PERTURBATION_COUNT,
      includeControls: false
    });
    const genElapsed = performance.now() - genStart;
    console.log(`  · 3,000-case suite generated in ${genElapsed.toFixed(1)}ms`);
    assert('3000-case suite generation finishes in under 5000ms', genElapsed < 5000, `${genElapsed.toFixed(1)}ms`);
    assert(
      'suite mutationCount and cases length are 3000',
      suiteA.mutationCount === 3000 && suiteA.cases.length === 3000 && suiteA.controlCount === 0,
      `mutationCount=${String(suiteA.mutationCount)} controlCount=${String(suiteA.controlCount)} cases=${suiteA.cases.length}`
    );
    assert(
      'DEFAULT constants match the documented contract',
      DEFAULT_PERTURBATION_SEED === 20261220 &&
        DEFAULT_PERTURBATION_COUNT === 3000 &&
        CONTRADICTION_RECALL_BAR === 0.9 &&
        SPAN_NOT_FOUND_BAR === 0.01 &&
        PERTURBATION_SCHEMA_VERSION === 1,
      `${String(DEFAULT_PERTURBATION_SEED)} ${String(DEFAULT_PERTURBATION_COUNT)} ${String(CONTRADICTION_RECALL_BAR)} ${String(SPAN_NOT_FOUND_BAR)} ${String(PERTURBATION_SCHEMA_VERSION)}`
    );
    assert(
      'suite has provenance fields and schema version',
      suiteA.schemaVersion === 1 &&
        typeof suiteA.suiteHash === 'string' &&
        /^[0-9a-f]{64}$/.test(suiteA.suiteHash) &&
        typeof suiteA.datasetHash === 'string' &&
        /^[0-9a-f]{64}$/.test(suiteA.datasetHash) &&
        suiteA.seed === String(DEFAULT_PERTURBATION_SEED),
      JSON.stringify({
        schemaVersion: suiteA.schemaVersion,
        suiteHash: suiteA.suiteHash,
        datasetHash: suiteA.datasetHash,
        seed: suiteA.seed
      })
    );
    const strippedCases = suiteA.cases.map(({ suiteHash: _ignored, ...rest }) => rest);
    const recomputedHash = computeSuiteHash({
      schemaVersion: 1,
      seed: suiteA.seed,
      datasetHash: suiteA.datasetHash,
      targetCount: suiteA.targetCount,
      includeControls: false,
      controlCount: suiteA.controlCount,
      cases: strippedCases
    });
    assert(
      'computeSuiteHash reproduces the frozen suiteHash',
      recomputedHash === suiteA.suiteHash,
      `recomputed=${recomputedHash} suite=${suiteA.suiteHash}`
    );

    const suiteB = generatePerturbationSuite({
      basePairs: extractedSynthetic,
      seed: 20261220,
      targetCount: 3000,
      includeControls: false
    });
    const jsonlA = serializePerturbationSuiteJsonl(suiteA);
    const jsonlB = serializePerturbationSuiteJsonl(suiteB);
    assert(
      'same seed is byte-for-byte deterministic with identical suiteHash',
      jsonlA === jsonlB && suiteA.suiteHash === suiteB.suiteHash,
      `hashA=${suiteA.suiteHash} hashB=${suiteB.suiteHash}`
    );
    const suiteC = generatePerturbationSuite({
      basePairs: extractedSynthetic,
      seed: 20261221,
      targetCount: 3000,
      includeControls: false
    });
    assert(
      'different seed produces a different suiteHash',
      suiteC.suiteHash !== suiteA.suiteHash && suiteC.suiteHash !== suiteB.suiteHash,
      `A=${suiteA.suiteHash} C=${suiteC.suiteHash}`
    );

    // Balanced 4 mutation families.
    const families = PERTURBATION_FAMILIES;
    assert(
      'PERTURBATION_FAMILIES lists the four balanced families',
      Array.isArray(families) &&
        families.length === 4 &&
        ['entity-swap', 'date-shift', 'role-or-number-flip', 'negation-or-hedge-drop'].every((f) =>
          (families as readonly string[]).includes(f)
        ),
      JSON.stringify(families)
    );
    for (const family of ['entity-swap', 'date-shift', 'role-or-number-flip', 'negation-or-hedge-drop'] as const) {
      const count = suiteA.cases.filter((c) => c.mutationType === family).length;
      assert(
        `family ${family} has exactly 750 cases`,
        count === 750 && suiteA.familyCounts[family] === 750,
        `count=${count} familyCounts=${String(suiteA.familyCounts[family])}`
      );
    }

    // Single-slot invariant and family-specific checks across all 3,000 mutation cases.
    let singleSlotOk = true;
    let singleSlotDetail = '';
    let entitySwapOk = true;
    let entityDetail = '';
    let dateShiftOk = true;
    let dateDetail = '';
    let roleNumberOk = true;
    let roleNumberDetail = '';
    let negationHedgeOk = true;
    let negationDetail = '';
    const roleSubtypes = new Set<string>();
    const numericSubtypes = new Set<string>();
    const negationSubtypes = new Set<string>();

    for (let index = 0; index < suiteA.cases.length; index++) {
      const c = suiteA.cases[index]!;
      if (c.isControl) {
        singleSlotOk = false;
        singleSlotDetail = `unexpected control case at ${index}`;
        break;
      }
      const baseSlots = c.baseSlots;
      const slots = c.slots;
      if (slots.length === 0 || slots.length !== baseSlots.length) {
        singleSlotOk = false;
        singleSlotDetail = `slot count mismatch at ${index}: base=${baseSlots.length} mut=${slots.length}`;
        break;
      }
      const diffIndices: number[] = [];
      for (let slotIndex = 0; slotIndex < baseSlots.length; slotIndex++) {
        const base = baseSlots[slotIndex]!;
        const mutated = slots[slotIndex]!;
        if (base.slot !== mutated.slot || base.value !== mutated.value || base.sentence !== mutated.sentence) {
          diffIndices.push(slotIndex);
        }
      }
      if (diffIndices.length !== 1) {
        singleSlotOk = false;
        singleSlotDetail = `expected exactly 1 differing slot at case ${index}, got ${diffIndices.length}`;
        break;
      }
      const changedIndex = diffIndices[0]!;
      const baseSlot = baseSlots[changedIndex]!;
      const mutatedSlot = slots[changedIndex]!;
      if (
        c.mutatedSlotIndex !== changedIndex ||
        c.mutatedSlot !== mutatedSlot.slot ||
        c.originalValue !== baseSlot.value ||
        c.mutatedValue !== mutatedSlot.value ||
        c.originalSentence !== baseSlot.sentence ||
        c.mutatedSentence !== mutatedSlot.sentence ||
        c.originalValue === c.mutatedValue ||
        c.originalSentence === c.mutatedSentence
      ) {
        singleSlotOk = false;
        singleSlotDetail = `mutated metadata mismatch at case ${index}: ${JSON.stringify({
          mutatedSlotIndex: c.mutatedSlotIndex,
          changedIndex,
          mutatedSlot: c.mutatedSlot,
          slotName: mutatedSlot.slot,
          originalValue: c.originalValue,
          baseValue: baseSlot.value,
          mutatedValue: c.mutatedValue,
          slotValue: mutatedSlot.value,
          originalSentence: c.originalSentence,
          mutatedSentence: c.mutatedSentence
        })}`;
        break;
      }

      if (c.mutationType === 'entity-swap') {
        if (
          c.mutationSubtype !== 'entity-swap' ||
          c.expectedVerdict !== 'contradicted' ||
          c.mutatedValue === c.originalValue
        ) {
          entitySwapOk = false;
          entityDetail = `case ${index}: subtype=${c.mutationSubtype} expectedVerdict=${c.expectedVerdict} original=${c.originalValue} mutated=${c.mutatedValue}`;
          break;
        }
      } else if (c.mutationType === 'date-shift') {
        if (
          (c.mutationSubtype !== 'date-shift-month' && c.mutationSubtype !== 'date-shift-year') ||
          c.expectedVerdict !== 'contradicted' ||
          !isValidDateShift(c.originalValue ?? '', c.mutatedValue ?? '')
        ) {
          dateShiftOk = false;
          dateDetail = `case ${index}: ${String(c.originalValue)} -> ${String(c.mutatedValue)} subtype=${c.mutationSubtype} expectedVerdict=${c.expectedVerdict}`;
          break;
        }
      } else if (c.mutationType === 'role-or-number-flip') {
        if (
          (c.mutationSubtype !== 'role-alter' &&
            c.mutationSubtype !== 'number-flip' &&
            c.mutationSubtype !== 'number-sign-flip') ||
          c.expectedVerdict !== 'contradicted' ||
          c.mutatedValue === c.originalValue
        ) {
          roleNumberOk = false;
          roleNumberDetail = `case ${index}: subtype=${c.mutationSubtype} expectedVerdict=${c.expectedVerdict} ${String(c.originalValue)} -> ${String(c.mutatedValue)}`;
          break;
        }
        if (c.mutationSubtype === 'role-alter') roleSubtypes.add(c.mutationSubtype);
        if (c.mutationSubtype === 'number-flip' || c.mutationSubtype === 'number-sign-flip') {
          numericSubtypes.add(c.mutationSubtype);
        }
      } else if (c.mutationType === 'negation-or-hedge-drop') {
        negationSubtypes.add(c.mutationSubtype);
        if (c.mutationSubtype === 'event-negation' && c.expectedVerdict !== 'contradicted') {
          negationHedgeOk = false;
          negationDetail = `case ${index}: event-negation expectedVerdict=${c.expectedVerdict}`;
          break;
        }
        if (c.mutationSubtype === 'hedge-drop' && c.expectedVerdict !== 'partly') {
          negationHedgeOk = false;
          negationDetail = `case ${index}: hedge-drop expectedVerdict=${c.expectedVerdict}`;
          break;
        }
        if (c.mutationSubtype !== 'event-negation' && c.mutationSubtype !== 'hedge-drop') {
          negationHedgeOk = false;
          negationDetail = `case ${index}: unexpected negation subtype=${c.mutationSubtype}`;
          break;
        }
      } else {
        singleSlotOk = false;
        singleSlotDetail = `unknown mutationType at case ${index}: ${String(c.mutationType)}`;
        break;
      }
    }
    assert(
      'every non-control case mutates strictly one slot with matching metadata',
      singleSlotOk,
      singleSlotDetail
    );
    assert(
      'entity-swap cases change value and expect contradicted',
      entitySwapOk,
      entityDetail
    );
    assert(
      'date-shift cases produce calendar-valid shifted dates across a month or year boundary and expect contradicted',
      dateShiftOk,
      dateDetail
    );
    assert(
      'role-or-number-flip covers both role-alter and numeric subtypes and expects contradicted',
      roleNumberOk && roleSubtypes.has('role-alter') && numericSubtypes.size > 0,
      `${roleNumberDetail} subtypes=${JSON.stringify([...roleSubtypes])} numeric=${JSON.stringify([...numericSubtypes])}`
    );
    assert(
      'negation-or-hedge-drop distinguishes event-negation (contradicted) and hedge-drop (partly)',
      negationHedgeOk && negationSubtypes.has('event-negation') && negationSubtypes.has('hedge-drop'),
      `${negationDetail} subtypes=${JSON.stringify([...negationSubtypes])}`
    );

    // Positive controls.
    const suiteControls = generatePerturbationSuite({
      basePairs: extractedSynthetic,
      seed: 20261220,
      targetCount: 3000,
      includeControls: true,
      controlCount: 20
    });
    const controlCases = suiteControls.cases.filter((c) => c.isControl);
    assert(
      'positive controls: mutationCount 3000, controlCount 20, and case count 3020',
      suiteControls.mutationCount === 3000 &&
        suiteControls.controlCount === 20 &&
        suiteControls.cases.length === 3020 &&
        controlCases.length === 20,
      `mutationCount=${String(suiteControls.mutationCount)} controlCount=${String(suiteControls.controlCount)} cases=${suiteControls.cases.length} controls=${controlCases.length}`
    );
    assert(
      'positive controls: zero slot mutations, null mutation metadata, and expectedVerdict supported',
      controlCases.length === 20 &&
        controlCases.every(
          (c) =>
            c.mutationType === 'control' &&
            c.mutationSubtype === 'control' &&
            c.expectedVerdict === 'supported' &&
            c.expectedSlotVerdict === 'supported' &&
            JSON.stringify(c.slots) === JSON.stringify(c.baseSlots) &&
            c.mutatedSlot === null &&
            c.mutatedSlotIndex === null &&
            c.originalValue === null &&
            c.mutatedValue === null &&
            c.originalSentence === null &&
            c.mutatedSentence === null
        ),
      controlCases
        .filter((c) => JSON.stringify(c.slots) !== JSON.stringify(c.baseSlots))
        .slice(0, 1)
        .map((c) => JSON.stringify(c))
        .join('')
    );

    // JSONL file round-trip and tamper detection.
    const suitePath = join(work, 'suite.jsonl');
    writePerturbationSuite(suitePath, suiteA);
    const readBack = readPerturbationSuite(suitePath);
    assert(
      'writePerturbationSuite and readPerturbationSuite preserve suiteHash and case counts',
      readBack.suiteHash === suiteA.suiteHash &&
        readBack.mutationCount === suiteA.mutationCount &&
        readBack.controlCount === suiteA.controlCount &&
        readBack.cases.length === suiteA.cases.length &&
        readBack.datasetHash === suiteA.datasetHash &&
        readBack.seed === suiteA.seed,
      `hash=${readBack.suiteHash} cases=${readBack.cases.length}`
    );
    const lines = jsonlA.split('\n').filter((line) => line.trim().length > 0);
    assert(
      'serialized JSONL has one line per case',
      lines.length === 3000,
      `lines=${lines.length}`
    );
    const tamperedLines = [...lines];
    tamperedLines[0] = tamperFirstLine(tamperedLines[0]!);
    const tamperError = await caught(() => parsePerturbationSuiteJsonl(tamperedLines.join('\n') + '\n'));
    assert(
      'tampering with a JSONL case field makes parsePerturbationSuiteJsonl throw',
      tamperError !== undefined,
      errorText(tamperError)
    );

    // 3. Benchmark runner against mock adapters.
    const { byQuestionSet, bySentence } = buildPromptMaps(suiteA);

    const strongPricing: AdapterBenchmarkPricing = {
      inputPer1kTokensUsd: 0.00025,
      outputPer1kTokensUsd: 0.001,
      outputTokensPerSlot: 8
    };
    const strongAdapter = createMockDecisionAdapter({
      id: 'strong-mock',
      family: 'mock-strong',
      handler: (question: DecisionQuestion, input: DecisionEvaluateInput) => {
        const key = JSON.stringify(input.questions.map((q) => q.prompt));
        const caseExpected = byQuestionSet.get(key);
        if (caseExpected !== undefined) {
          let choice = caseExpected;
          if (caseExpected !== 'supported' && fingerprint(key) % 100 < 5) {
            choice = 'supported';
          }
          return outcome(question, choice);
        }
        return outcome(question, expectedForQuestion(bySentence, question.prompt));
      }
    });

    const weakAdapter = createMockDecisionAdapter({
      id: 'weak-mock',
      family: 'mock-weak',
      handler: (question: DecisionQuestion, input: DecisionEvaluateInput) => {
        const key = JSON.stringify(input.questions.map((q) => q.prompt));
        const caseExpected = byQuestionSet.get(key);
        if (caseExpected !== undefined) {
          let choice = caseExpected;
          if (caseExpected === 'contradicted' && fingerprint(key) % 100 < 50) {
            choice = 'supported';
          }
          return outcome(question, choice);
        }
        return outcome(question, expectedForQuestion(bySentence, question.prompt));
      }
    });

    const hallucinatingAdapter = createMockDecisionAdapter({
      id: 'hallucinating-mock',
      family: 'mock-hallucinating',
      handler: (question: DecisionQuestion, input: DecisionEvaluateInput) => {
        const key = JSON.stringify(input.questions.map((q) => q.prompt));
        const caseExpected = byQuestionSet.get(key);
        if (caseExpected !== undefined) return outcome(question, caseExpected);
        return outcome(question, expectedForQuestion(bySentence, question.prompt));
      }
    });

    let hallucinatingLocateCalls = 0;
    const hallucinatingEntry: BenchmarkAdapterEntry = {
      adapter: hallucinatingAdapter,
      locateSpan: (testCase: PerturbationCase, _slot) => {
        hallucinatingLocateCalls += 1;
        if ((hallucinatingLocateCalls - 1) % 83 === 0) {
          const quote = 'UNGROUNDED HALLUCINATED QUOTE NOT PRESENT IN CAPTURE';
          return { quote, startByte: 0, endByte: Buffer.byteLength(quote, 'utf8') };
        }
        if (testCase.span === undefined) return null;
        return {
          quote: testCase.span.quote,
          startByte: testCase.span.startByte,
          endByte: testCase.span.endByte
        };
      }
    };

    const combinedReport = await runPerturbationBenchmark({
      suite: suiteA,
      adapters: [
        { adapter: strongAdapter, pricing: strongPricing },
        { adapter: weakAdapter },
        hallucinatingEntry
      ],
      concurrency: 16
    });

    const strongResult = adapterResultOf(combinedReport, 'strong-mock');
    const weakResult = adapterResultOf(combinedReport, 'weak-mock');
    const hallucinatingResult = adapterResultOf(combinedReport, 'hallucinating-mock');

    assert(
      'strong adapter: contradictionRecall >= 0.90, spanNotFoundRate < 0.01, not disqualified, passedBars true',
      strongResult.contradictionRecall >= CONTRADICTION_RECALL_BAR &&
        strongResult.spanNotFoundRate < SPAN_NOT_FOUND_BAR &&
        strongResult.disqualified === false &&
        strongResult.passedBars === true,
      JSON.stringify({
        contradictionRecall: strongResult.contradictionRecall,
        spanNotFoundRate: strongResult.spanNotFoundRate,
        disqualified: strongResult.disqualified,
        passedBars: strongResult.passedBars
      })
    );
    assert(
      'strong adapter: pricing metadata yields finite estimated costs',
      Number.isFinite(strongResult.estimatedCostUsd) &&
        strongResult.estimatedCostUsd > 0 &&
        strongResult.estimatedCostPer1kSlotsUsd !== null &&
        Number.isFinite(strongResult.estimatedCostPer1kSlotsUsd) &&
        strongResult.estimatedCostPer1kSlotsUsd > 0,
      JSON.stringify({
        estimatedCostUsd: strongResult.estimatedCostUsd,
        estimatedCostPer1kSlotsUsd: strongResult.estimatedCostPer1kSlotsUsd
      })
    );
    assert(
      'strong adapter: latency percentiles are ordered and non-negative',
      Number.isFinite(strongResult.p50LatencyMs) &&
        Number.isFinite(strongResult.p95LatencyMs) &&
        strongResult.p95LatencyMs >= strongResult.p50LatencyMs &&
        strongResult.p50LatencyMs >= 0,
      `p50=${String(strongResult.p50LatencyMs)} p95=${String(strongResult.p95LatencyMs)}`
    );
    const matrix = strongResult.confusionMatrix;
    let matrixTotal = 0;
    let matrixShapeOk = true;
    for (const expected of ALIGNMENT_VERDICTS) {
      const row = matrix[expected];
      if (typeof row !== 'object' || row === null) {
        matrixShapeOk = false;
        break;
      }
      for (const predicted of ALIGNMENT_VERDICTS) {
        const cell = row[predicted];
        if (typeof cell !== 'number' || !Number.isFinite(cell)) {
          matrixShapeOk = false;
        } else {
          matrixTotal += cell;
        }
      }
    }
    assert(
      'strong adapter: 5x5 confusion matrix totals sum to totalCases',
      matrixShapeOk && strongResult.totalCases === 3000 && matrixTotal === strongResult.totalCases,
      `shapeOk=${matrixShapeOk} total=${matrixTotal} totalCases=${strongResult.totalCases}`
    );
    const rubricHash = combinedReport.rubricHash;
    const provenanceOk =
      combinedReport.suiteHash === suiteA.suiteHash &&
      String(combinedReport.seed) === String(DEFAULT_PERTURBATION_SEED) &&
      combinedReport.datasetHash === suiteA.datasetHash &&
      typeof rubricHash === 'string' &&
      /^[0-9a-f]{64}$/.test(rubricHash) &&
      strongResult.suiteHash === suiteA.suiteHash &&
      strongResult.datasetHash === suiteA.datasetHash &&
      strongResult.rubricHash === rubricHash &&
      strongResult.modelId === 'strong-mock' &&
      typeof strongResult.modelFamily === 'string' &&
      strongResult.modelFamily.length > 0;
    assert(
      'benchmark report carries full provenance fields',
      provenanceOk,
      JSON.stringify({
        suiteHash: combinedReport.suiteHash,
        seed: combinedReport.seed,
        datasetHash: combinedReport.datasetHash,
        rubricHash: combinedReport.rubricHash,
        modelId: strongResult.modelId,
        modelFamily: strongResult.modelFamily
      })
    );

    assert(
      'weak adapter: contradictionRecall < 0.90, not disqualified, passedBars false',
      weakResult.contradictionRecall < CONTRADICTION_RECALL_BAR &&
        weakResult.contradictionRecall > 0 &&
        weakResult.disqualified === false &&
        weakResult.passedBars === false,
      JSON.stringify({
        contradictionRecall: weakResult.contradictionRecall,
        disqualified: weakResult.disqualified,
        passedBars: weakResult.passedBars
      })
    );

    assert(
      'span-hallucinating adapter: spanNotFoundRate between 0.01 and 0.02, disqualified true, passedBars false',
      hallucinatingResult.spanNotFoundRate >= SPAN_NOT_FOUND_BAR &&
        hallucinatingResult.spanNotFoundRate < 0.02 &&
        hallucinatingResult.disqualified === true &&
        hallucinatingResult.passedBars === false &&
        hallucinatingLocateCalls === hallucinatingResult.totalSlots,
      JSON.stringify({
        spanNotFoundRate: hallucinatingResult.spanNotFoundRate,
        locateCalls: hallucinatingLocateCalls,
        totalSlots: hallucinatingResult.totalSlots,
        disqualified: hallucinatingResult.disqualified,
        passedBars: hallucinatingResult.passedBars
      })
    );

    // Dry-run mode: zero adapter and locator calls, $0 estimated cost, positive estimates.
    const dryCalls = { calls: 0 };
    let dryLocateCalls = 0;
    const dryBase = createMockDecisionAdapter({
      id: 'dry-run-mock',
      family: 'mock-dry',
      handler: (question: DecisionQuestion) => outcome(question, 'supported')
    });
    const dryAdapter = observingAdapter(dryBase, dryCalls);
    const dryEntry: BenchmarkAdapterEntry = {
      adapter: dryAdapter,
      locateSpan: () => {
        dryLocateCalls += 1;
        return null;
      }
    };
    const dryReport = await runPerturbationBenchmark({
      suite: suiteA,
      adapters: [dryEntry],
      concurrency: 16,
      dryRun: true
    });
    const dryResult = adapterResultOf(dryReport, 'dry-run-mock');
    assert(
      'dry-run mode makes zero adapter evaluate and locateSpan calls, reports $0 cost and positive estimates',
      dryReport.dryRun === true &&
        dryResult.dryRun === true &&
        dryCalls.calls === 0 &&
        dryLocateCalls === 0 &&
        dryResult.estimatedCostUsd === 0 &&
        dryResult.estimatedQuestions > 0 &&
        dryResult.estimatedInputTokens > 0,
      JSON.stringify({
        evaluateCalls: dryCalls.calls,
        locateCalls: dryLocateCalls,
        estimatedCostUsd: dryResult.estimatedCostUsd,
        estimatedQuestions: dryResult.estimatedQuestions,
        estimatedInputTokens: dryResult.estimatedInputTokens
      })
    );

    // 4. Report formatting.
    const markdown = formatPerturbationReportMarkdown(combinedReport);
    const markdownModelIds = ['strong-mock', 'weak-mock', 'hallucinating-mock'].every((id) =>
      markdown.includes(id)
    );
    const markdownFamilies = [
      'entity-swap',
      'date-shift',
      'role-or-number-flip',
      'negation-or-hedge-drop'
    ].every((family) => markdown.includes(family));
    const markdownVerdicts = ALIGNMENT_VERDICTS.every((verdict) => markdown.includes(verdict));
    assert(
      'markdown report includes hashes, model ids, PASS/FAIL/DISQUALIFIED, families, and 5x5 confusion matrix',
      markdown.includes(combinedReport.suiteHash) &&
        markdown.includes(combinedReport.rubricHash) &&
        markdown.includes(combinedReport.datasetHash) &&
        markdownModelIds &&
        markdown.includes('PASS') &&
        markdown.includes('FAIL') &&
        markdown.includes('DISQUALIFIED') &&
        markdownFamilies &&
        markdownVerdicts &&
        markdown.includes('Confusion Matrix'),
      markdown.slice(0, 2000)
    );
    assert('markdown report contains no em dash', !markdown.includes('\u2014'), 'found em dash');

    const parsedReport = JSON.parse(formatPerturbationReportJson(combinedReport)) as PerturbationBenchmarkReport;
    const parsedStrong = adapterResultOf(parsedReport, 'strong-mock');
    assert(
      'formatted JSON report parses back to matching provenance and metrics',
      JSON.stringify(parsedReport) === JSON.stringify(combinedReport) &&
        parsedReport.suiteHash === combinedReport.suiteHash &&
        parsedReport.datasetHash === combinedReport.datasetHash &&
        parsedReport.rubricHash === combinedReport.rubricHash &&
        parsedStrong.contradictionRecall === strongResult.contradictionRecall &&
        parsedStrong.spanNotFoundRate === strongResult.spanNotFoundRate &&
        parsedStrong.modelId === 'strong-mock',
      JSON.stringify(parsedReport).slice(0, 1000)
    );

    // 5. CLI checks (spawned offline).
    const cliSuite = join(work, 'cli-suite.jsonl');
    const cliGenerateArgs = [
      'perturb',
      'generate',
      RURITANIA_DIR,
      '--captures',
      capturesDir,
      '--count',
      '200',
      '--seed',
      '20261220',
      '--out',
      cliSuite
    ];
    const cliGen = runCli(cliGenerateArgs);
    const cliSuiteLineCount = existsSync(cliSuite)
      ? readFileSync(cliSuite, 'utf8')
          .split('\n')
          .filter((line) => line.trim().length > 0).length
      : -1;
    assert(
      'cli perturb generate exits 0 and writes 200 JSONL lines',
      cliGen.status === 0 && cliSuiteLineCount === 200,
      `status=${String(cliGen.status)} lines=${cliSuiteLineCount} stdout=${cliGen.stdout} stderr=${cliGen.stderr}`
    );
    const cliSuiteHashFirst = existsSync(cliSuite)
      ? sha256Hex(new Uint8Array(readFileSync(cliSuite)))
      : '';
    const cliGenAgain = runCli(cliGenerateArgs);
    const cliSuiteHashSecond = existsSync(cliSuite)
      ? sha256Hex(new Uint8Array(readFileSync(cliSuite)))
      : '';
    assert(
      'cli perturb generate is reproducible with identical SHA-256 output',
      cliGenAgain.status === 0 &&
        cliSuiteHashFirst.length === 64 &&
        cliSuiteHashFirst === cliSuiteHashSecond,
      `status=${String(cliGenAgain.status)} first=${cliSuiteHashFirst} second=${cliSuiteHashSecond} stderr=${cliGenAgain.stderr}`
    );

    const badOut = join(RURITANIA_DIR, 'data', 'bad.jsonl');
    const cliBadOut = runCli([
      'perturb',
      'generate',
      RURITANIA_DIR,
      '--captures',
      capturesDir,
      '--count',
      '200',
      '--seed',
      '20261220',
      '--out',
      badOut
    ]);
    try {
      assert(
        'cli perturb generate rejects --out inside data/ with exit code 2',
        cliBadOut.status === 2 && !existsSync(badOut),
        `status=${String(cliBadOut.status)} exists=${existsSync(badOut)} stdout=${cliBadOut.stdout} stderr=${cliBadOut.stderr}`
      );
    } finally {
      if (existsSync(badOut)) rmSync(badOut, { force: true });
    }

    const cliDryRun = runCli([
      'perturb',
      'run',
      '--suite',
      cliSuite,
      '--adapter',
      'mock',
      '--dry-run'
    ]);
    const cliDryOutput = `${cliDryRun.stdout}\n${cliDryRun.stderr}`;
    assert(
      'cli perturb run --dry-run exits 0 and prints $0 and dry-run without network calls',
      cliDryRun.status === 0 &&
        cliDryOutput.includes('$0') &&
        /dry[- ]?run/i.test(cliDryOutput),
      `status=${String(cliDryRun.status)} stdout=${cliDryRun.stdout} stderr=${cliDryRun.stderr}`
    );

    const cliBogus = runCli(['perturb', 'run', '--suite', cliSuite, '--adapter', 'bogus']);
    assert(
      'cli perturb run with unknown adapter exits 2',
      cliBogus.status === 2,
      `status=${String(cliBogus.status)} stdout=${cliBogus.stdout} stderr=${cliBogus.stderr}`
    );

    const cliMissingSuite = runCli(['perturb', 'run']);
    assert(
      'cli perturb run without --suite exits 2',
      cliMissingSuite.status === 2,
      `status=${String(cliMissingSuite.status)} stdout=${cliMissingSuite.stdout} stderr=${cliMissingSuite.stderr}`
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }

  console.log(`\n${passes}/${passes + failures} checks passed\n`);
  if (failures) process.exit(1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
