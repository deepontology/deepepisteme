/**
 * test/rust-parity.ts: differential TypeScript-vs-Rust parity harness.
 *
 * Every case is computed twice: once by the TypeScript kernel in this repo
 * (`src/kernel/*.ts`) and once by the Rust kernel
 * (`crates/deepepisteme-kernel`) through the `parity_runner` example. The
 * runner is a persistent NDJSON process: requests are batched over one stdin
 * pipe and answers must match the TypeScript reference case by case.
 *
 * Usage:
 *   npx tsx test/rust-parity.ts                       # every suite
 *   npx tsx test/rust-parity.ts --only time,canonical # selected suites
 *   npx tsx test/rust-parity.ts --smoke               # ping the runner only
 *
 * Exit code 0 only when every suite has zero diffs.
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parse as parseYaml } from 'yaml';
import { z } from 'zod';

import {
  deriveBasis,
  isBasisUpgrade,
  type BasisValue,
  type ConfidenceValue,
  type VerificationValue
} from '../src/kernel/basis.ts';
import {
  convertRegister,
  type ConvertedExceptions,
  type ExceptionRegister
} from '../src/kernel/exceptions.ts';
import {
  createTime,
  ONGOING_CONFIRMATION_DAYS,
  type ResolvedInterval,
  type TimeParameters
} from '../src/kernel/time.ts';
import { hash, project } from '../src/kernel/canonical.ts';
import { hasDoubleEncoding } from '../src/kernel/encoding.ts';
import { countOrigins, normalisePublisher, originHost, restsOn, type EvidenceLike } from '../src/kernel/origins.ts';
import {
  checkAlignmentSpan,
  deriveRecordVerdict,
  type AlignmentRecord,
  type AlignmentSpan,
  type AlignmentVerdict,
  type CheckableAlignmentLine
} from '../src/kernel/alignment.ts';
import {
  reviewOverclaims,
  reviewerLabelMessage,
  reviewerLabelPattern
} from '../src/kernel/review.ts';
import {
  issueRule,
  withClaimEnvelope,
  type EnvelopeTexts
} from '../src/kernel/envelope.ts';
import { dateToken, isArchiveSnapshot, type KindDefinition } from '../src/kernel/kinds.ts';
import { KERNEL_RULES, type RuleContext } from '../src/kernel/rules.ts';
import { ruritania } from '../examples/ruritania/deployment.ts';
import { deployment as deepslop } from '../examples/deepslop/deployment.ts';
import { loadDeployment } from '../src/ops/loader.ts';
import { createEngine, type Deployment, type Engine, type ParsedDataset, type ResolvedDataset } from '../src/engine.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DAY = 86_400_000;
const BATCH = 400;

const SUITE_NAMES = [
  'basis',
  'time',
  'exceptions',
  'canonical',
  'encoding',
  'origins',
  'review',
  'envelope',
  'evidence',
  'kinds',
  'rules',
  'pipeline'
] as const;
type SuiteName = (typeof SUITE_NAMES)[number];

// ---------------------------------------------------------------------------
// NDJSON client
// ---------------------------------------------------------------------------

type RustResponse = { ok: true; value: unknown } | { ok: false; error: string };

class ParityRunner {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly exitPromise: Promise<void>;
  private readonly waiting: Array<{
    resolve: (response: RustResponse) => void;
    reject: (error: Error) => void;
  }> = [];
  private buffer = '';
  private stderrText = '';
  private exitInfo: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  private failure: Error | null = null;

  constructor(root: string) {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${join(homedir(), '.cargo', 'bin')}:${process.env.PATH ?? ''}`
    };
    this.child = spawn(
      'cargo',
      ['run', '--quiet', '--release', '--package', 'deepepisteme-kernel', '--example', 'parity_runner'],
      { cwd: root, env, stdio: ['pipe', 'pipe', 'pipe'] }
    );
    this.child.stdout.setEncoding('utf8');
    this.child.stderr.setEncoding('utf8');
    this.child.stdout.on('data', (chunk: string) => this.onStdout(chunk));
    this.child.stderr.on('data', (chunk: string) => {
      this.stderrText += chunk;
      if (this.stderrText.length > 64_000) this.stderrText = this.stderrText.slice(-32_000);
    });
    this.child.on('error', (error) => {
      this.failAll(new Error(`parity_runner could not start: ${error.message}`));
    });
    this.child.on('exit', (code, signal) => {
      this.exitInfo = { code, signal };
      if (this.waiting.length > 0) {
        this.failAll(this.exitError());
      }
    });
    this.exitPromise = new Promise<void>((resolveExit) => {
      this.child.once('exit', () => resolveExit());
    });
  }

  private stderrTail(): string {
    const text = this.stderrText.trim();
    return text === '' ? '(no stderr)' : text.split('\n').slice(-20).join('\n');
  }

  private exitError(): Error {
    return new Error(
      `parity_runner exited early (code ${this.exitInfo?.code ?? 'null'}, signal ${this.exitInfo?.signal ?? 'null'})\n${this.stderrTail()}`
    );
  }

  private failAll(error: Error): void {
    this.failure ??= error;
    while (this.waiting.length > 0) {
      const waiter = this.waiting.shift();
      waiter?.reject(error);
    }
  }

  private onStdout(chunk: string): void {
    this.buffer += chunk;
    let index = this.buffer.indexOf('\n');
    while (index >= 0) {
      const line = this.buffer.slice(0, index);
      this.buffer = this.buffer.slice(index + 1);
      index = this.buffer.indexOf('\n');
      if (line.trim() === '') continue;
      let response: RustResponse;
      try {
        response = JSON.parse(line) as RustResponse;
      } catch {
        this.failAll(new Error(`parity_runner emitted non-JSON output: ${line.slice(0, 200)}`));
        return;
      }
      const waiter = this.waiting.shift();
      if (!waiter) {
        this.failAll(new Error('parity_runner emitted a response with no request pending'));
        return;
      }
      waiter.resolve(response);
    }
  }

  async call(requests: readonly Record<string, unknown>[]): Promise<RustResponse[]> {
    if (this.failure) throw this.failure;
    if (requests.length === 0) return [];
    const responses = requests.map(
      () =>
        new Promise<RustResponse>((resolveResponse, rejectResponse) => {
          this.waiting.push({ resolve: resolveResponse, reject: rejectResponse });
        })
    );
    const payload = `${requests.map((request) => JSON.stringify(request)).join('\n')}\n`;
    try {
      await new Promise<void>((resolveWrite, rejectWrite) => {
        this.child.stdin.write(payload, (error) => {
          if (error) rejectWrite(error);
          else resolveWrite();
        });
      });
    } catch (error) {
      this.failAll(error instanceof Error ? error : new Error(String(error)));
      throw this.failure ?? new Error('parity_runner write failed');
    }
    return Promise.all(responses);
  }

  async close(): Promise<void> {
    this.child.stdin.end();
    await this.exitPromise;
    if (this.failure) throw this.failure;
    if (this.exitInfo === null || this.exitInfo.code !== 0) throw this.exitError();
  }
}

// ---------------------------------------------------------------------------
// Case plumbing
// ---------------------------------------------------------------------------

interface ParityCase {
  readonly label: string;
  readonly request: Record<string, unknown>;
  /** TypeScript reference: returns the expected value or throws the expected error. */
  readonly expect: () => unknown;
}

type Expectation = { kind: 'value'; value: unknown } | { kind: 'error'; message: string };

interface SuiteResult {
  name: SuiteName;
  cases: number;
  passed: number;
  failed: number;
  millis: number;
}

function normalize(value: unknown): unknown {
  if (value === undefined) return null;
  if (value instanceof Set) {
    const items = [...value].map(normalize);
    items.sort((a, b) => {
      const left = JSON.stringify(a) ?? '';
      const right = JSON.stringify(b) ?? '';
      return left < right ? -1 : left > right ? 1 : 0;
    });
    return items;
  }
  if (Array.isArray(value)) return value.map(normalize);
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) out[key] = normalize(record[key]);
    return out;
  }
  return value;
}

function clip(text: string, limit = 320): string {
  return text.length <= limit ? text : `${text.slice(0, limit)}… (${text.length} chars)`;
}

function quote(text: string): string {
  return clip(JSON.stringify(text));
}

function expectationOf(testCase: ParityCase): Expectation {
  try {
    return { kind: 'value', value: normalize(testCase.expect()) };
  } catch (error) {
    return { kind: 'error', message: error instanceof Error ? error.message : String(error) };
  }
}

function compareCase(expectation: Expectation, response: RustResponse): string | null {
  if (expectation.kind === 'error') {
    if (response.ok) return `expected error ${quote(expectation.message)}, got value ${clip(JSON.stringify(response.value))}`;
    return response.error === expectation.message
      ? null
      : `error mismatch: TS ${quote(expectation.message)} vs Rust ${quote(response.error)}`;
  }
  if (!response.ok) return `expected a value, got error ${quote(response.error)}`;
  const expected = JSON.stringify(expectation.value);
  const actual = JSON.stringify(normalize(response.value));
  return expected === actual ? null : `value mismatch: TS ${clip(expected)} vs Rust ${clip(actual)}`;
}

async function runSuite(runner: ParityRunner, name: SuiteName, cases: readonly ParityCase[]): Promise<SuiteResult> {
  const started = Date.now();
  const expectations = cases.map(expectationOf);
  let passed = 0;
  let failed = 0;
  let shown = 0;
  for (let start = 0; start < cases.length; start += BATCH) {
    const chunk = cases.slice(start, start + BATCH);
    const responses = await runner.call(chunk.map((testCase) => testCase.request));
    for (let index = 0; index < chunk.length; index += 1) {
      const response = responses[index];
      const expectation = expectations[start + index];
      const testCase = chunk[index];
      if (!response || !expectation || !testCase) {
        failed += 1;
        continue;
      }
      const diff = compareCase(expectation, response);
      if (diff === null) {
        passed += 1;
        continue;
      }
      failed += 1;
      if (shown < 8) {
        shown += 1;
        console.error(`  ✗ [${name}] ${testCase.label}`);
        console.error(`      ${diff}`);
        console.error(`      request: ${clip(JSON.stringify(testCase.request), 500)}`);
      }
    }
  }
  if (failed > shown) console.error(`  … ${failed - shown} more ${name} diffs not shown`);
  return { name, cases: cases.length, passed, failed, millis: Date.now() - started };
}

// ---------------------------------------------------------------------------
// Basis
// ---------------------------------------------------------------------------

const CONFIDENCES: readonly ConfidenceValue[] = ['A', 'B', 'C', 'D'];
const VERIFICATIONS: readonly VerificationValue[] = ['unflagged', 'verified', 'needs-primary-source', 'disputed'];
const BASES: readonly BasisValue[] = ['documented', 'reported', 'inferred', 'unsubstantiated'];

function basisCases(): ParityCase[] {
  const cases: ParityCase[] = [];
  const explicitValues: Array<BasisValue | undefined> = [undefined, ...BASES];
  for (const confidence of CONFIDENCES) {
    for (const verification of VERIFICATIONS) {
      for (const explicit of explicitValues) {
        cases.push({
          label: `derive_basis ${confidence}/${verification}/${explicit ?? 'undefined'}`,
          request: {
            op: 'derive_basis',
            confidence,
            verification,
            ...(explicit === undefined ? {} : { explicit })
          },
          expect: () => deriveBasis(confidence, verification, explicit)
        });
      }
    }
  }
  for (const authored of BASES) {
    for (const derived of BASES) {
      cases.push({
        label: `is_basis_upgrade ${authored}>${derived}`,
        request: { op: 'is_basis_upgrade', authored, derived },
        expect: () => isBasisUpgrade(authored, derived)
      });
    }
  }
  return cases;
}

// ---------------------------------------------------------------------------
// Exceptions
// ---------------------------------------------------------------------------

interface SourceExceptionWire {
  rule: string;
  expires: string;
  reason: string;
}

interface BasisOverrideWire {
  reason: string;
  source: string;
  expires?: string;
}

interface RegisterWire {
  sourceExceptions: Array<[string, SourceExceptionWire]>;
  basisOverrides: Array<[string, BasisOverrideWire]>;
}

interface ExceptionCase {
  label: string;
  register?: RegisterWire;
  cutoff: number;
}

const endOfDay = (iso: string): number => {
  const [year, month, day] = iso.split('-').map(Number) as [number, number, number];
  return Date.UTC(year, month - 1, day, 23, 59, 59, 999);
};

function toRegister(wire: RegisterWire | undefined): ExceptionRegister | undefined {
  if (wire === undefined) return undefined;
  return {
    sourceExceptions: new Map(wire.sourceExceptions),
    basisOverrides: new Map(wire.basisOverrides)
  };
}

const CUTOFF_2026 = Date.UTC(2026, 0, 1);
const CUTOFF_YEAR_9999_END = endOfDay('9999-12-31');

function registerOf(
  sourceExceptions: Array<[string, { rule: string; expires: string; reason: string }]>,
  basisOverrides: Array<[string, { reason: string; source: string; expires?: string }]> = []
): ExceptionRegister {
  return { sourceExceptions: new Map(sourceExceptions), basisOverrides: new Map(basisOverrides) };
}

function exceptionCases(): ParityCase[] {
  const cases: ExceptionCase[] = [];

  const live: RegisterWire = {
    sourceExceptions: [
      ['person:live-no-source', { rule: 'no-source', expires: '2026-12-01', reason: 'archive opens later' }],
      ['person:live-grade-a', { rule: 'grade-a-primary', expires: '2027-06-30', reason: 'gazette check pending' }],
      ['person:live-unknown', { rule: 'something-else', expires: '2027-06-30', reason: 'unknown rules land nowhere' }],
      ['person:live-basis-rule', { rule: 'basis-override', expires: '2027-06-30', reason: 'wrong shape for a source entry' }],
      ['person:gone', { rule: 'no-source', expires: '2020-01-01', reason: 'expired long ago' }],
      ['person:boundary', { rule: 'grade-a-primary', expires: '2026-01-01', reason: 'expires exactly at cutoff' }]
    ],
    basisOverrides: [
      ['position:p1:reported>documented', { reason: 'r', source: 's' }],
      ['position:p2:reported>documented', { reason: 'r', source: 's', expires: '2027-01-01' }],
      ['position:p3:reported>documented', { reason: 'r', source: 's', expires: '2020-01-01' }],
      ['position:p4:reported>documented', { reason: 'r', source: 's', expires: '2026-02-30' }],
      ['position:p5:reported>documented', { reason: 'r', source: 's', expires: 'junk' }]
    ]
  };

  cases.push({ label: 'undefined register', cutoff: CUTOFF_2026 });
  cases.push({ label: 'empty register', register: { sourceExceptions: [], basisOverrides: [] }, cutoff: CUTOFF_2026 });
  cases.push({ label: 'live and expired mix', register: live, cutoff: CUTOFF_2026 });
  cases.push({ label: 'live and expired mix at epoch', register: live, cutoff: 0 });
  cases.push({ label: 'live and expired mix before epoch', register: live, cutoff: -1 });

  const boundary: RegisterWire = {
    sourceExceptions: [['person:z', { rule: 'no-source', expires: '2026-01-01', reason: 'boundary test' }]],
    basisOverrides: [
      ['position:z:reported>documented', { reason: 'r', source: 's', expires: '2026-01-01' }]
    ]
  };
  const end = endOfDay('2026-01-01');
  cases.push({ label: 'cutoff at end of deadline day', register: boundary, cutoff: end });
  cases.push({ label: 'cutoff one ms after end of day', register: boundary, cutoff: end + 1 });
  cases.push({ label: 'cutoff one ms before end of day', register: boundary, cutoff: end - 1 });

  const invalidDates: RegisterWire = {
    sourceExceptions: [
      ['person:shape', { rule: 'no-source', expires: '2026-02-30', reason: 'shape valid, calendar invalid' }],
      ['person:junk', { rule: 'no-source', expires: 'junk', reason: 'not a date at all' }],
      ['person:shape-basis', { rule: 'grade-a-primary', expires: '2026-13-01', reason: 'month thirteen' }]
    ],
    basisOverrides: [
      ['position:shape:reported>documented', { reason: 'r', source: 's', expires: '2026-02-30' }],
      ['position:junk:reported>documented', { reason: 'r', source: 's', expires: 'junk' }]
    ]
  };
  cases.push({ label: 'invalid dates 2026-02-30 and junk', register: invalidDates, cutoff: CUTOFF_2026 });

  // One entry per case, so a diff names the exact rule, key and deadline.
  const solo = (label: string, register: RegisterWire, cutoff = CUTOFF_2026): void => {
    cases.push({ label, register, cutoff });
  };
  const sourceOnly = (key: string, entry: SourceExceptionWire): RegisterWire => ({
    sourceExceptions: [[key, entry]],
    basisOverrides: []
  });
  const overrideOnly = (key: string, entry: BasisOverrideWire): RegisterWire => ({
    sourceExceptions: [],
    basisOverrides: [[key, entry]]
  });

  solo('live no-source alone', sourceOnly('person:live', { rule: 'no-source', expires: '2026-12-01', reason: 'live' }));
  solo('live grade-a-primary alone', sourceOnly('person:live', { rule: 'grade-a-primary', expires: '2027-01-01', reason: 'live' }));
  solo('live unknown rule alone', sourceOnly('person:live', { rule: 'mystery', expires: '2027-01-01', reason: 'unknown' }));
  solo('live basis-override source entry alone', sourceOnly('person:live', { rule: 'basis-override', expires: '2027-01-01', reason: 'source entry' }));
  solo('expired no-source alone', sourceOnly('person:gone', { rule: 'no-source', expires: '2020-01-01', reason: 'expired' }));
  solo('expired grade-a-primary alone', sourceOnly('person:gone', { rule: 'grade-a-primary', expires: '2020-01-01', reason: 'expired' }));
  solo('expired unknown rule alone', sourceOnly('person:gone', { rule: 'mystery', expires: '2020-01-01', reason: 'expired' }));
  solo('invalid 2026-02-30 alone', sourceOnly('person:b', { rule: 'no-source', expires: '2026-02-30', reason: 'shape only' }));
  solo('invalid junk alone', sourceOnly('person:b', { rule: 'no-source', expires: 'junk', reason: 'junk' }));
  solo('invalid month 13 alone', sourceOnly('person:b', { rule: 'no-source', expires: '2026-13-01', reason: 'month thirteen' }));
  for (const key of ['nocolon', ':x', 'kind:', '', 'a:b:c']) {
    solo(
      `missing colon key ${JSON.stringify(key)}`,
      sourceOnly(key, { rule: 'no-source', expires: '2020-01-01', reason: 'key shape' })
    );
  }
  solo('basis override no expiry', overrideOnly('position:p:reported>documented', { reason: 'r', source: 's' }));
  solo('basis override future expiry', overrideOnly('position:p:reported>documented', { reason: 'r', source: 's', expires: '2027-01-01' }));
  solo('basis override past expiry', overrideOnly('position:p:reported>documented', { reason: 'r', source: 's', expires: '2020-01-01' }));
  solo('basis override invalid 2026-02-30', overrideOnly('position:p:reported>documented', { reason: 'r', source: 's', expires: '2026-02-30' }));
  solo('basis override junk expiry', overrideOnly('position:p:reported>documented', { reason: 'r', source: 's', expires: 'junk' }));

  const colonKeys: RegisterWire = {
    sourceExceptions: [
      ['a:b:c', { rule: 'no-source', expires: '2020-01-01', reason: 'extra colons' }],
      ['nocolon', { rule: 'no-source', expires: '2020-01-01', reason: 'no colon' }],
      [':x', { rule: 'no-source', expires: '2020-01-01', reason: 'empty kind' }],
      ['kind:', { rule: 'no-source', expires: '2020-01-01', reason: 'empty id' }],
      ['', { rule: 'no-source', expires: '2020-01-01', reason: 'empty key' }]
    ],
    basisOverrides: [
      ['a:b:c:reported>documented', { reason: 'r', source: 's', expires: '2020-01-01' }],
      ['nocolon', { reason: 'r', source: 's', expires: '2020-01-01' }]
    ]
  };
  cases.push({ label: 'missing colon keys', register: colonKeys, cutoff: 0 });

  const duplicates: RegisterWire = {
    sourceExceptions: [
      ['person:zebra', { rule: 'no-source', expires: '2027-01-01', reason: 'first' }],
      ['person:alpha', { rule: 'no-source', expires: '2027-01-01', reason: 'second' }],
      ['person:zebra', { rule: 'no-source', expires: '2027-01-01', reason: 'duplicate key' }]
    ],
    basisOverrides: [
      ['position:a:reported>documented', { reason: 'r', source: 's' }],
      ['position:a:reported>documented', { reason: 'r2', source: 's2' }]
    ]
  };
  cases.push({ label: 'duplicate keys dedupe', register: duplicates, cutoff: 0 });

  const farFuture: RegisterWire = {
    sourceExceptions: [['person:far', { rule: 'no-source', expires: '9999-12-31', reason: 'the far end' }]],
    basisOverrides: []
  };
  cases.push({ label: 'year 9999 deadline at its end', register: farFuture, cutoff: CUTOFF_YEAR_9999_END });
  cases.push({ label: 'year 9999 deadline after its end', register: farFuture, cutoff: CUTOFF_YEAR_9999_END + 1 });

  return cases.map((testCase) => ({
    label: testCase.label,
    request: {
      op: 'convert_register',
      cutoff: testCase.cutoff,
      ...(testCase.register === undefined ? {} : { register: testCase.register })
    },
    expect: () => convertRegister(toRegister(testCase.register), testCase.cutoff)
  }));
}

// ---------------------------------------------------------------------------
// Time
// ---------------------------------------------------------------------------

const TIME_PARAM_SETS: ReadonlyArray<{ name: string; params: TimeParameters }> = [
  {
    name: 'ruritania',
    params: { floor: '1900-01-01', cutoff: '2026-06-01', beforeWindowYears: 8, approxSlackDays: { year: 365, month: 92 } }
  },
  {
    name: 'deeptunisia',
    params: { floor: '1956-03-20', cutoff: '2026-12-13', beforeWindowYears: 8, approxSlackDays: { year: 365, month: 92 } }
  },
  {
    name: 'pre-1970',
    params: { floor: '1880-01-01', cutoff: '1972-12-31', beforeWindowYears: 6, approxSlackDays: { year: 240, month: 45 } }
  }
];

const START_TOKENS = [
  '2018-06-01',
  '2018-06',
  '2018',
  '~2017',
  '~2017-06',
  '~2020-06-15',
  '<=2018-06',
  '<=1956-03-20',
  '>=1984',
  '>=2020-01',
  '?',
  '',
  '1956-03-20',
  '2026-06-01',
  '2020-02-29'
] as const;

const END_TOKENS = [
  '2020-06-01',
  '2020-06',
  '2020',
  '~2020',
  '~2020-06',
  'ongoing',
  'verified:2020-06',
  'verified:2020-06-15',
  '?',
  '<=2020-06',
  '>=2020',
  ''
] as const;

const EDGE_TOKENS = [
  '2018-06-01',
  '2018-06',
  '2018',
  '~2017',
  '~2017-06',
  '~2020-06-15',
  '<=2018-06',
  '<=1956-03-20',
  '>=1984',
  '>=2020-01',
  '?',
  '',
  ' 2018-06-01 ',
  '<= 2018-06\n',
  '1900-02-29',
  '2020-02-29',
  '2024-02-29',
  '0000',
  '0050',
  '2100-02-28',
  '2020-6',
  '2020-00',
  '2020-13-01',
  '2020-06-31',
  '~?',
  'junk',
  '2020-01-01 ',
  '2020-01-01\n'
] as const;

const PENDING_START_END_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['2022-01-01', 'ongoing'],
  ['1950-01-01', 'ongoing'],
  ['<=2018-06', 'ongoing'],
  ['2018', 'ongoing'],
  ['2020-01-01', '2020-12-31'],
  ['2020-01-01', '?'],
  ['1900', 'ongoing'],
  ['>=2020', 'verified:2021']
];

function timeCases(): ParityCase[] {
  const cases: ParityCase[] = [];

  for (const { name, params } of TIME_PARAM_SETS) {
    const time = createTime(params);

    for (const start of START_TOKENS) {
      for (const end of END_TOKENS) {
        for (const allowEnvelopeTrim of [false, true]) {
          cases.push({
            label: `resolve ${name} ${JSON.stringify(start)}..${JSON.stringify(end)} trim=${allowEnvelopeTrim}`,
            request: {
              op: 'time_resolve_interval',
              params,
              start,
              end,
              allowEnvelopeTrim
            },
            expect: () => time.resolveInterval(start, end, { allowEnvelopeTrim })
          });
        }
      }
    }

    for (const token of EDGE_TOKENS) {
      cases.push({
        label: `parse_edge ${name} ${JSON.stringify(token)}`,
        request: { op: 'time_parse_edge', params, token },
        expect: () => time.parseDateEdge(token)
      });
    }

    const intervals: ResolvedInterval[] = [];
    for (const [start, end] of PENDING_START_END_PAIRS) {
      try {
        intervals.push(time.resolveInterval(start, end));
      } catch {
        // A pair the cutoff rejects (e.g. a post-cutoff start under the
        // pre-1970 model) has no interval to settle or query.
      }
    }
    const observations: Array<number | null> = [
      null,
      time.cutoff - ONGOING_CONFIRMATION_DAYS * DAY,
      time.cutoff - ONGOING_CONFIRMATION_DAYS * DAY - 1,
      time.cutoff - 10 * DAY,
      time.cutoff - 1,
      time.cutoff,
      time.cutoff + DAY,
      Date.UTC(2024, 0, 1),
      time.floor,
      0,
      -1
    ];
    for (let index = 0; index < intervals.length; index += 1) {
      const interval = intervals[index] as ResolvedInterval;
      for (const observation of observations) {
        cases.push({
          label: `apply_ongoing ${name} #${index} obs=${observation ?? 'null'}`,
          request: {
            op: 'time_apply_ongoing',
            params,
            interval,
            ...(observation === null ? {} : { lastObservation: observation })
          },
          expect: () => time.applyOngoingObservation(interval, observation)
        });
      }
    }

    const queries = new Set<number>([
      time.floor - 1,
      time.floor,
      time.floor + 1,
      time.cutoff - 1,
      time.cutoff,
      time.cutoff + 1,
      Date.UTC(2020, 1, 29),
      Date.UTC(2024, 1, 29),
      0,
      -1
    ]);
    for (const interval of intervals) {
      queries.add(interval.startEarliest - 1);
      queries.add(interval.startEarliest);
      queries.add(interval.startLatest - 1);
      queries.add(interval.startLatest);
      if (interval.endEarliest !== null) {
        queries.add(interval.endEarliest - 1);
        queries.add(interval.endEarliest);
      }
      if (interval.endLatest !== null) {
        queries.add(interval.endLatest);
        queries.add(interval.endLatest + 1);
      }
      if (interval.lastObserved !== null) {
        queries.add(interval.lastObserved - 1);
        queries.add(interval.lastObserved);
      }
    }
    for (let index = 0; index < intervals.length; index += 1) {
      const interval = intervals[index] as ResolvedInterval;
      for (const at of queries) {
        cases.push({
          label: `predicates ${name} #${index} at=${at}`,
          request: { op: 'time_predicates', params, interval, at },
          expect: () => ({
            certainlyActive: time.certainlyActive(interval, at),
            possiblyActive: time.possiblyActive(interval, at),
            durationYears: time.durationYears(interval)
          })
        });
      }
    }

    const settled = time.applyOngoingObservation(time.resolveInterval('2022-01-01', 'ongoing'), time.cutoff - 100 * DAY);
    for (const at of queries) {
      cases.push({
        label: `predicates-settled ${name} at=${at}`,
        request: { op: 'time_predicates', params, interval: settled, at },
        expect: () => ({
          certainlyActive: time.certainlyActive(settled, at),
          possiblyActive: time.possiblyActive(settled, at),
          durationYears: time.durationYears(settled)
        })
      });
    }
  }

  const ruritaniaTime = createTime(TIME_PARAM_SETS[0]?.params as TimeParameters);
  cases.push({
    label: 'reversed interval error',
    request: { op: 'time_resolve_interval', params: TIME_PARAM_SETS[0]?.params, start: '2020-06-01', end: '2020-01-01' },
    expect: () => ruritaniaTime.resolveInterval('2020-06-01', '2020-01-01')
  });
  cases.push({
    label: 'reversed interval trimmed',
    request: { op: 'time_resolve_interval', params: TIME_PARAM_SETS[0]?.params, start: '2020-06-01', end: '2020-01-01', allowEnvelopeTrim: true },
    expect: () => ruritaniaTime.resolveInterval('2020-06-01', '2020-01-01', { allowEnvelopeTrim: true })
  });
  cases.push({
    label: 'open end before start (null end)',
    request: { op: 'time_resolve_interval', params: TIME_PARAM_SETS[0]?.params, start: '2028-01-01' },
    expect: () => ruritaniaTime.resolveInterval('2028-01-01')
  });
  cases.push({
    label: 'open end before start (question mark)',
    request: { op: 'time_resolve_interval', params: TIME_PARAM_SETS[0]?.params, start: '2028-01-01', end: '?' },
    expect: () => ruritaniaTime.resolveInterval('2028-01-01', '?')
  });
  cases.push({
    label: 'month-only start overlaps end',
    request: { op: 'time_resolve_interval', params: TIME_PARAM_SETS[0]?.params, start: '2020', end: '2020-06' },
    expect: () => ruritaniaTime.resolveInterval('2020', '2020-06')
  });

  const badParams: Array<{ label: string; params: Record<string, unknown> }> = [
    { label: 'floor not day precision', params: { floor: '1900', cutoff: '2026-06-01', beforeWindowYears: 8, approxSlackDays: { year: 365, month: 92 } } },
    { label: 'cutoff not day precision', params: { floor: '1900-01-01', cutoff: '2026-06', beforeWindowYears: 8, approxSlackDays: { year: 365, month: 92 } } },
    { label: 'floor unparseable with newline', params: { floor: '1900-01-01\n', cutoff: '2026-06-01', beforeWindowYears: 8, approxSlackDays: { year: 365, month: 92 } } },
    { label: 'floor unparseable junk', params: { floor: 'junk', cutoff: '2026-06-01', beforeWindowYears: 8, approxSlackDays: { year: 365, month: 92 } } },
    { label: 'beforeWindowYears zero', params: { floor: '1900-01-01', cutoff: '2026-06-01', beforeWindowYears: 0, approxSlackDays: { year: 365, month: 92 } } },
    { label: 'beforeWindowYears negative', params: { floor: '1900-01-01', cutoff: '2026-06-01', beforeWindowYears: -1, approxSlackDays: { year: 365, month: 92 } } },
    { label: 'approxSlack year zero', params: { floor: '1900-01-01', cutoff: '2026-06-01', beforeWindowYears: 8, approxSlackDays: { year: 0, month: 92 } } },
    { label: 'approxSlack month zero', params: { floor: '1900-01-01', cutoff: '2026-06-01', beforeWindowYears: 8, approxSlackDays: { year: 365, month: 0 } } }
  ];
  for (const bad of badParams) {
    cases.push({
      label: `params error: ${bad.label}`,
      request: { op: 'time_parse_edge', params: bad.params, token: '2020-01-01' },
      expect: () => {
        const time = createTime(bad.params as unknown as TimeParameters);
        return time.parseDateEdge('2020-01-01');
      }
    });
  }

  return cases;
}

// ---------------------------------------------------------------------------
// Canonical
// ---------------------------------------------------------------------------

const DROP_PATHS = ['people[].timeline', 'institutions[].timeline', 'meta.shippedKB', 'meta.datasetKB'];

function canonicalFixture(): Record<string, unknown> {
  return {
    meta: {
      generated: '2026-11-12T03:04:05.000Z',
      jurisdiction: 'Ruritania',
      shippedKB: 412,
      datasetKB: 233,
      datasetHash: 'not-the-real-one'
    },
    people: [
      {
        id: 'vodrik',
        name_en: 'Aleks Vodrik',
        tagline: 'Held the interior ministry through two constitutions',
        timeline: [{ from: 1956, to: 1961 }]
      },
      {
        id: 'halbeck',
        name_en: 'Mira Halbeck',
        tagline: 'A judge who outlasted three governments',
        timeline: [{ from: 1961, to: 1974 }]
      }
    ],
    institutions: [
      {
        id: 'ministry-interior',
        name_en: 'Ministry of the Interior',
        timeline: [{ from: 1949, to: 1980 }]
      }
    ]
  };
}

function addCanonicalValue(
  cases: ParityCase[],
  label: string,
  value: unknown,
  drops: readonly string[]
): void {
  const json = JSON.stringify(value);
  cases.push({
    label: `project ${label}`,
    request: { op: 'canonical_project', json, drops },
    expect: () => `${JSON.stringify(project(value, { drop: drops }), null, 2)}\n`
  });
  cases.push({
    label: `hash ${label}`,
    request: { op: 'canonical_hash', json, drops },
    expect: () => hash(value, { drop: drops })
  });
}

function addCanonicalRaw(
  cases: ParityCase[],
  label: string,
  raw: string,
  drops: readonly string[]
): void {
  cases.push({
    label: `project raw ${label}`,
    request: { op: 'canonical_project', json: raw, drops },
    expect: () => `${JSON.stringify(project(JSON.parse(raw) as unknown, { drop: drops }), null, 2)}\n`
  });
  cases.push({
    label: `hash raw ${label}`,
    request: { op: 'canonical_hash', json: raw, drops },
    expect: () => hash(JSON.parse(raw) as unknown, { drop: drops })
  });
}

function addDropError(cases: ParityCase[], label: string, drops: readonly string[]): void {
  const json = JSON.stringify({ meta: { generated: 'x' }, people: [{ id: 'a' }] });
  cases.push({
    label: `drop error project ${label}`,
    request: { op: 'canonical_project', json, drops },
    expect: () => `${JSON.stringify(project(JSON.parse(json) as unknown, { drop: drops }), null, 2)}\n`
  });
  cases.push({
    label: `drop error hash ${label}`,
    request: { op: 'canonical_hash', json, drops },
    expect: () => hash(JSON.parse(json) as unknown, { drop: drops })
  });
}

async function canonicalCases(): Promise<ParityCase[]> {
  const cases: ParityCase[] = [];
  const base = canonicalFixture();

  addCanonicalValue(cases, 'fixture with drops', base, DROP_PATHS);
  addCanonicalValue(cases, 'fixture without drops', base, []);

  const reordered: Record<string, unknown> = {
    institutions: base.institutions,
    people: base.people,
    meta: {
      datasetKB: 233,
      datasetHash: 'not-the-real-one',
      shippedKB: 412,
      jurisdiction: 'Ruritania',
      generated: '2026-11-12T03:04:05.000Z'
    }
  };
  addCanonicalValue(cases, 'fixture key order', reordered, DROP_PATHS);

  const reversed = canonicalFixture();
  (reversed.people as unknown[]).reverse();
  addCanonicalValue(cases, 'fixture array order', reversed, DROP_PATHS);

  const changedDropped = canonicalFixture();
  (changedDropped.people as Array<Record<string, unknown>>)[0]!.timeline = [{ from: 1900, to: 1999 }];
  (changedDropped.institutions as Array<Record<string, unknown>>)[0]!.timeline = [];
  (changedDropped.meta as Record<string, unknown>).shippedKB = 9999;
  (changedDropped.meta as Record<string, unknown>).datasetKB = 1;
  addCanonicalValue(cases, 'fixture changed dropped fields', changedDropped, DROP_PATHS);

  const changedTagline = canonicalFixture();
  (changedTagline.people as Array<Record<string, unknown>>)[0]!.tagline = 'A different sentence entirely';
  addCanonicalValue(cases, 'fixture changed tagline', changedTagline, DROP_PATHS);

  const later = canonicalFixture();
  (later.meta as Record<string, unknown>).generated = '2027-01-01T00:00:00.000Z';
  addCanonicalValue(cases, 'fixture later generated', later, DROP_PATHS);

  const changedHash = canonicalFixture();
  (changedHash.meta as Record<string, unknown>).datasetHash = 'aaaaaaaaaaaaaaaa';
  addCanonicalValue(cases, 'fixture changed datasetHash', changedHash, DROP_PATHS);

  const short = { meta: { generated: 'x' }, people: [{ id: 'a' }] };
  addCanonicalValue(cases, 'path naming nothing', short, [...DROP_PATHS, 'meta.absent']);

  addCanonicalRaw(
    cases,
    'tricky floats',
    '{"meta":{"generated":"x"},"floats":[0,-0,1.0,0.55,1e21,1e-7,0.9856465225158627,1.8891558348220703,10.138469646878443,1e20,2.2250738585072014e-308,5e-324,1.7976931348623157e308,9007199254740991,9007199254740992,9007199254740993,9007199254740995,18446744073709551616]}',
    []
  );
  addCanonicalRaw(
    cases,
    'utf16 key ordering',
    '{"meta":{"generated":"x"},"\\uFFFF":1,"\\uE000":2,"😀":3,"𐀀":4,"a":5,"":6,"\\u0000":7,"\\u2028":8,"\\u007F":9}',
    []
  );
  addCanonicalRaw(
    cases,
    'escaped slash and surrogate pair',
    '{"meta":{"generated":"x"},"s":"\\/ \\uD83D\\uDE00 \\u00e9","big":18446744073709551616}',
    []
  );
  addCanonicalRaw(
    cases,
    'string escapes',
    '{"meta":{"generated":"x"},"strings":["", "\\"", "\\\\", "\\b", "\\f", "\\n", "\\r", "\\t", "\\u0000", "\\u001b", "/", "\\u007f", "\\u0080", "\\u2028", "😀"]}',
    []
  );

  for (const drops of [[''], ['   \t\n\uFEFF '], ['meta..x'], ['.meta'], ['meta.'], ['[].x'], ['people.[]']]) {
    addDropError(cases, JSON.stringify(drops), drops);
  }

  // A real example deployment, assembled the way `deepepisteme build` does.
  const loaded = await loadDeployment(join(ROOT, 'examples', 'ruritania'));
  const checked = loaded.engine.check(loaded.raw, loaded.register);
  if (!checked.ok || !checked.resolved) {
    throw new Error('rust-parity: examples/ruritania did not build cleanly; cannot compare canonical output');
  }
  const resolved = checked.resolved;
  const counts: Record<string, number> = {};
  const meta: Record<string, unknown> = {
    jurisdiction: loaded.engine.deployment.name,
    generated: new Date(0).toISOString(),
    counts,
    datasetHash: ''
  };
  const dataset: Record<string, unknown> = { meta };
  for (const kind of loaded.engine.kinds.keys()) {
    const list = resolved.records[kind] ?? [];
    counts[kind] = list.length;
    dataset[kind] = list.map((record) => {
      const key = `${kind}:${record.id}`;
      const basis = resolved.basis.get(key);
      const interval = resolved.intervals.get(key);
      return {
        ...(record as unknown as Record<string, unknown>),
        ...(basis === undefined ? {} : { basis }),
        ...(interval === undefined ? {} : { interval })
      };
    });
  }
  meta.datasetHash = hash(dataset);
  addCanonicalValue(cases, 'ruritania built dataset', dataset, []);
  addCanonicalValue(cases, 'ruritania built dataset with drops', dataset, DROP_PATHS);

  const corpusRoot = process.env.DEEPEPISTEME_CORPUS_DIR;
  const liveDataset = corpusRoot ? join(corpusRoot, 'static', 'dataset.json') : null;
  if (liveDataset && existsSync(liveDataset)) {
    const text = readFileSync(liveDataset, 'utf8');
    const parsed = JSON.parse(text) as unknown;
    cases.push({
      label: 'live corpus dataset hash file',
      request: { op: 'canonical_hash_file', path: liveDataset, drops: DROP_PATHS },
      expect: () => hash(parsed, { drop: DROP_PATHS })
    });
  } else {
    console.log('  · DEEPEPISTEME_CORPUS_DIR dataset.json not set/present; skipping optional live corpus hash case');
  }

  return cases;
}

// ---------------------------------------------------------------------------
// Encoding
// ---------------------------------------------------------------------------

function collectStrings(node: unknown, out: Set<string>): void {
  if (typeof node === 'string') {
    out.add(node);
    return;
  }
  if (Array.isArray(node)) {
    for (const item of node) collectStrings(item, out);
    return;
  }
  if (node !== null && typeof node === 'object') {
    for (const value of Object.values(node as Record<string, unknown>)) collectStrings(value, out);
  }
}

function encodingCases(): ParityCase[] {
  const texts = new Set<string>([
    'The quick brown fox jumps over the lazy dog.',
    'Créé à Âme, âgé de dix ans, il a résumé la situation.',
    'تونس مدينة قديمة على البحر المتوسط، أسسها الفينيقيون.',
    'déjà vu, piñata, façade, naïve',
    '',
    'He said “hello” loudly for €5.',
    '””',
    'Le cafÃ© est fermÃ©.',
    'cafÃ© au lait',
    'rÃ©sumÃ©',
    'â€™',
    'â€”',
    'â€œquotedâ€',
    'â€“',
    'Ã©',
    'Ã©Ã©',
    'CrÃ©Ã© Ãƒme',
    'mojibake 😀 mixing cafÃ© and emoji',
    'plain ASCII with “smart quotes”',
    '§ middle dot · and NBSP\u00A0here',
    'Æ’ ligature',
    'â€œÃ©â€\u009d'
  ]);

  const dir = join(ROOT, 'examples', 'ruritania', 'data');
  for (const file of readdirSync(dir).sort()) {
    if (!file.endsWith('.yaml')) continue;
    collectStrings(parseYaml(readFileSync(join(dir, file), 'utf8')), texts);
  }

  return [...texts].map((text) => ({
    label: `has_double_encoding ${JSON.stringify(text.slice(0, 48))}`,
    request: { op: 'has_double_encoding', text },
    expect: () => hasDoubleEncoding(text)
  }));
}

// ---------------------------------------------------------------------------
// Origins
// ---------------------------------------------------------------------------

function originCases(): ParityCase[] {
  const cases: ParityCase[] = [];

  const publishers = [
    'Tunis Afrique Presse (TAP)',
    'tunis-afrique   presse tap',
    'Tunis Afrique Presse (TAP)',
    'Wikipédia',
    'wikipedia',
    'Research & Policy!',
    'Agence Françaíse',
    'agence francaise',
    'Reuters',
    'reuters',
    'A.B.C. News',
    '  spaced   out  ',
    '',
    'Ærø Tidende',
    'العربية',
    'Wikipédia (français)',
    'JORT',
    '—dash—',
    'under_score',
    '100% source'
  ];
  for (const publisher of publishers) {
    cases.push({
      label: `normalise_publisher ${JSON.stringify(publisher)}`,
      request: { op: 'normalise_publisher', publisher },
      expect: () => normalisePublisher(publisher)
    });
  }

  const urls: Array<string | undefined> = [
    undefined,
    '',
    'not a url',
    'https://WWW.Example.COM/Path',
    'http://News.Example.org/a/b?x=1',
    'https://web.archive.org/web/2024/https://example.com/',
    'https://archive.org/details/item',
    'https://archive.ph/newest/https://example.com/',
    'https://perma.cc/ABC123',
    'https://www.web.archive.org/web/2024/https://example.com/',
    'https://example.com:8443/x',
    'https://example.com:443/x',
    'http://example.com:443/x',
    'https://web.archive.org:8080/web/2024/https://example.com/',
    'ftp://example.com/x',
    'mailto:someone@example.com',
    'https://[::1]:8080/x',
    'https://user:pass@example.com/x',
    'https://EXAMPLE.com./x',
    'http://example.com:80/x',
    'https://example.com:80/x'
  ];
  for (const url of urls) {
    cases.push({
      label: `origin_host ${JSON.stringify(url)}`,
      request: { op: 'origin_host', ...(url === undefined ? {} : { url }) },
      expect: () => originHost(url)
    });
  }

  const step = (publisher: string, url?: string): { publisher: string; url?: string } =>
    url === undefined ? { publisher } : { publisher, url };
  const evidenceCases: Array<{ label: string; evidence?: EvidenceLike[] }> = [
    { label: 'undefined evidence' },
    { label: 'empty evidence', evidence: [] },
    { label: 'no lineage', evidence: [{}, { lineage: [] }] },
    {
      label: 'wire chain collapses',
      evidence: [
        { lineage: [step('Wire News Service', 'https://wire.example/story'), step('Daily One', 'https://daily-one.example/reprint'), step('Daily Two', 'https://daily-two.example/reprint')] },
        { lineage: [step('wire news service', 'https://wire.example/other'), step('Daily Three', 'https://daily-three.example/reprint')] },
        { lineage: [step('Wire News Service', 'https://WWW.Wire.Example/third'), step('Daily Four')] }
      ]
    },
    {
      label: 'distinct origins',
      evidence: [
        { lineage: [step('Alpha News', 'https://alpha.example/1')] },
        { lineage: [step('Beta News', 'https://beta.example/1')] }
      ]
    },
    {
      label: 'later steps never add origins',
      evidence: [{ lineage: [step('Alpha News'), step('Beta News'), step('Gamma News')] }]
    },
    {
      label: 'renamed outlet same host',
      evidence: [
        { lineage: [step('Old Name', 'https://shared.example/a')] },
        { lineage: [step('New Name', 'https://shared.example/b')] }
      ]
    },
    {
      label: 'accented spellings',
      evidence: [
        { lineage: [step('Agence Françaíse')] },
        { lineage: [step('agence francaise')] }
      ]
    },
    {
      label: 'transitive merge',
      evidence: [
        { lineage: [step('Alpha News', 'https://alpha.example/1')] },
        { lineage: [step('Beta News', 'https://alpha.example/2')] },
        { lineage: [step('Beta News', 'https://beta.example/1')] }
      ]
    },
    {
      label: 'archive hosts do not merge',
      evidence: [
        { lineage: [step('Alpha News', 'https://web.archive.org/web/2024/https://alpha.example/')] },
        { lineage: [step('Beta News', 'https://web.archive.org/web/2024/https://beta.example/')] }
      ]
    },
    {
      label: 'empty publisher and archive url',
      evidence: [{ lineage: [step('', 'https://archive.org/details/x')] }]
    },
    {
      label: 'entry without lineage does not hide origins',
      evidence: [{}, { lineage: [step('Alpha News')] }]
    },
    {
      label: 'publisher and host identity merge',
      evidence: [
        { lineage: [step('Alpha News', 'https://alpha.example/1')] },
        { lineage: [step('Beta News', 'https://alpha.example/2')] },
        { lineage: [step('Beta News', 'https://beta.example/1')] },
        { lineage: [step('Gamma News', 'https://beta.example/2')] }
      ]
    },
    {
      label: 'duplicate entries one group',
      evidence: [
        { lineage: [step('Same News', 'https://same.example/a')] },
        { lineage: [step('Same News', 'https://same.example/b')] },
        { lineage: [step('same-news', 'https://other.example/c')] }
      ]
    },
    {
      label: 'invalid urls still count by publisher',
      evidence: [
        { lineage: [step('Alpha News', 'not a url')] },
        { lineage: [step('Beta News', 'also not a url')] }
      ]
    },
    {
      label: 'empty publishers with distinct hosts',
      evidence: [
        { lineage: [step('', 'https://one.example/a')] },
        { lineage: [step('', 'https://two.example/a')] }
      ]
    }
  ];
  for (const entry of evidenceCases) {
    const evidence = entry.evidence;
    cases.push({
      label: `count_origins ${entry.label}`,
      request: { op: 'count_origins', ...(evidence === undefined ? {} : { evidence }) },
      expect: () => countOrigins(evidence)
    });
    if (evidence !== undefined) {
      const reversed = [...evidence].reverse();
      cases.push({
        label: `count_origins reversed ${entry.label}`,
        request: { op: 'count_origins', evidence: reversed },
        expect: () => countOrigins(reversed)
      });
    }
  }

  const wikipediaSpellings = [
    'Wikipedia',
    'Wikipedia (FR)',
    'Wikipedia (French)',
    'Wikipedia (français)',
    'Wikipedia (en)',
    'Wikipedia (EN)',
    'Wikipedia (English)',
    'Wikipedia (AR)',
    'Wikipedia (ar)',
    'French Wikipedia',
    'English Wikipedia',
    'English Wikipedia (index article)',
    'Wikipédia',
    'Wikipédia (fr)',
    'Wikipédia (FR)',
    'Wikipédia (français)',
    'Wikipédia (ar)',
    'Wikipédia (encyclopédie référencée)',
    'fr.wikipedia',
    'Arabic Wikipedia',
    'Arabic Wikipedia (governorate page)',
    'Arabic Wikipedia (municipality list)',
    'French Wikipedia (municipality list)',
    'ويكيبيديا (العربية)',
    'ويكيبيديا (ar)',
    'ويكيبيديا (Arabic Wikipedia)',
    'Wikidata'
  ];
  const restsCases: string[][] = [
    ...wikipediaSpellings.map((spelling) => [spelling]),
    ['Wikipedia', 'Wikipédia (fr)', 'WIKIPEDIA'],
    ['Wikipedia', 'Wikidata'],
    ['Wikipedia', 'Reuters'],
    ['Reuters', 'Associated Press'],
    ['Reuters'],
    [''],
    ['Wikipedia', 'fr.wikipedia', 'Wikidata', 'Reuters']
  ];
  for (const list of restsCases) {
    cases.push({
      label: `rests_on ${JSON.stringify(list)}`,
      request: { op: 'rests_on', publishers: list },
      expect: () => restsOn(list)
    });
  }
  cases.push({
    label: 'rests_on empty',
    request: { op: 'rests_on', publishers: [] },
    expect: () => restsOn([])
  });

  return cases;
}

// ---------------------------------------------------------------------------
// Review
// ---------------------------------------------------------------------------

interface GazetteWire {
  vocabulary: string[];
  sourcePrefixes: string[];
}

function reviewCases(): ParityCase[] {
  const cases: ParityCase[] = [];

  const labelSets: string[][] = [
    [],
    ['Gazette verification pass'],
    ['Initial compilation', 'JORT verification pass', 'Research pass YYYY-MM-DD'],
    ['Research pass YYYY-MM-DD'],
    ['C++ pass YYYY-MM-DD'],
    ['A.B (v2) [x]*'],
    [''],
    ['', ''],
    ['x', ''],
    [' YYYY-MM-DD'],
    ['Pass YYYY-MM-D'],
    ['é pass'],
    ['a, b'],
    ['a|b'],
    ['gazette (fr)']
  ];
  const candidates: string[] = [
    'maintainer',
    'reviewer-0',
    'reviewer-12',
    'reviewer-007',
    'reviewer-',
    'reviewer-one',
    'reviewer-1a',
    'reviewer-1 ',
    'Maintainer',
    'maintainer ',
    '',
    'Jane Doe',
    'Initial compilation',
    'initial compilation',
    'JORT verification pass',
    'JORT verification pass ',
    'Gazette verification pass',
    'Research pass 2026-10-09',
    'Research pass 2026-10-9',
    'Research pass 26-10-09',
    'Research pass 9999-99-99',
    'Research pass 0000-00-00',
    'Research pass YYYY-MM-DD',
    'C++ pass 2026-01-01',
    'C pass 2026-01-01',
    'A.B (v2) [x]*',
    'AXB (v2) [x]*',
    'A.B (v2) [x]',
    'A.B v2 x',
    'Pass YYYY-MM-D',
    'Pass 2026-01-01',
    ' 2026-01-01',
    'é pass',
    'é pass 2026-01-01',
    'a, b',
    'a|b',
    'gazette (fr)',
    'gazette (en)'
  ];
  for (const labels of labelSets) {
    const pattern = reviewerLabelPattern(labels);
    const message = reviewerLabelMessage(labels);
    for (const candidate of candidates) {
      cases.push({
        label: `reviewer_label ${JSON.stringify(labels)} ${JSON.stringify(candidate)}`,
        request: { op: 'reviewer_label', labels, candidate },
        expect: () => ({ matches: pattern.test(candidate), message })
      });
    }
  }

  const ruritaniaGazette = ruritania.gazette ?? { vocabulary: [], sourcePrefixes: [] };
  const gazzettes: Array<{ name: string; gazette: GazetteWire }> = [
    { name: 'ruritania', gazette: { vocabulary: [...ruritaniaGazette.vocabulary], sourcePrefixes: [...ruritaniaGazette.sourcePrefixes] } },
    { name: 'jort', gazette: { vocabulary: ['JORT', 'gazette'], sourcePrefixes: ['jort-'] } },
    { name: 'dotted', gazette: { vocabulary: ['J.O.R.T'], sourcePrefixes: ['jort-'] } },
    { name: 'phrase', gazette: { vocabulary: ['gazette bulletin'], sourcePrefixes: ['jort-'] } },
    { name: 'empty-vocabulary', gazette: { vocabulary: [], sourcePrefixes: ['jort-'] } },
    { name: 'empty-prefixes', gazette: { vocabulary: ['JORT'], sourcePrefixes: [] } }
  ];
  const methods: Array<string | undefined> = [
    undefined,
    '',
    'checked directly against the JORT decree text',
    'CHECKED against the GAZETTE bulletin',
    'NOT verified against a JORT decree — corroborated in the press only',
    'reviewed the press coverage of the handover',
    'checked the gazettes carefully',
    'checked the-gazette text',
    'JORT notebook verified by the desk',
    'gazette not checked at all',
    'JORT verified, not checked',
    'JORT not. verified by the desk',
    'JORT not verified',
    'café checked against the JORT decree',
    'décret verified',
    'Le décret a été vérifié',
    'jort verified (JORT)'
  ];
  const sourceSets: string[][] = [[], ['tier3-article'], ['jort-2020-123'], ['JORT-1'], ['xjort-1'], ['tier3-article', 'jort-2020-123'], ['gazette-2019'], ['decree-44']];
  for (const { name, gazette } of gazzettes) {
    for (const method of methods) {
      for (const sources of [sourceSets[0] as string[], sourceSets[1] as string[]]) {
        cases.push({
          label: `review_overclaims ${name} ${JSON.stringify(method)} ${JSON.stringify(sources)}`,
          request: {
            op: 'review_overclaims',
            gazette,
            ...(method === undefined ? {} : { method }),
            sources
          },
          expect: () => reviewOverclaims(gazette, method, sources)
        });
      }
    }
  }
  for (const { name, gazette } of gazzettes.slice(1, 3)) {
    for (const method of methods.slice(2, 4)) {
      for (const sources of sourceSets) {
        cases.push({
          label: `review_overclaims prefixes ${name} ${JSON.stringify(method)} ${JSON.stringify(sources)}`,
          request: {
            op: 'review_overclaims',
            gazette,
            ...(method === undefined ? {} : { method }),
            sources
          },
          expect: () => reviewOverclaims(gazette, method, sources)
        });
      }
    }
  }
  for (const filler of [0, 1, 37, 38, 39, 40, 41, 60]) {
    for (const verb of ['verified', 'checked']) {
      const method = `JORT not ${'x'.repeat(filler)} ${verb}`;
      cases.push({
        label: `review_overclaims negation window ${filler}/${verb}`,
        request: { op: 'review_overclaims', gazette: gazzettes[1]?.gazette, method, sources: [] },
        expect: () => reviewOverclaims(gazzettes[1]?.gazette as GazetteWire, method, [])
      });
    }
  }

  return cases;
}

// ---------------------------------------------------------------------------
// Envelope
// ---------------------------------------------------------------------------

interface EnvelopeInputSpec {
  confidence: ConfidenceValue;
  verification: VerificationValue;
  basis?: BasisValue;
  attributedTo?: string;
  reasoning?: string;
  falsifiableBy?: string;
  basisOverrideReason?: string;
  review?: unknown;
  sources?: string[];
  sourceRelation?: string;
  independence?: number;
}

const envelopeShape = z.object({
  id: z.string().optional(),
  confidence: z.string().optional(),
  verification: z.string().optional(),
  basis: z.string().optional(),
  attributed_to: z.string().optional(),
  reasoning: z.string().optional(),
  falsifiable_by: z.string().optional(),
  basis_override_reason: z.string().optional(),
  review: z.unknown().optional(),
  sources: z.array(z.string()).optional(),
  source_relation: z.string().optional(),
  independence: z.number().optional()
});

function envelopeRecord(input: EnvelopeInputSpec, id?: string): Record<string, unknown> {
  const record: Record<string, unknown> = {
    confidence: input.confidence,
    verification: input.verification
  };
  if (id !== undefined) record.id = id;
  if (input.basis !== undefined) record.basis = input.basis;
  if (input.attributedTo !== undefined) record.attributed_to = input.attributedTo;
  if (input.reasoning !== undefined) record.reasoning = input.reasoning;
  if (input.falsifiableBy !== undefined) record.falsifiable_by = input.falsifiableBy;
  if (input.basisOverrideReason !== undefined) record.basis_override_reason = input.basisOverrideReason;
  if (input.review !== undefined) record.review = input.review;
  if (input.sources !== undefined) record.sources = input.sources;
  if (input.sourceRelation !== undefined) record.source_relation = input.sourceRelation;
  if (input.independence !== undefined) record.independence = input.independence;
  return record;
}

function envelopeWire(input: EnvelopeInputSpec): Record<string, unknown> {
  const wire: Record<string, unknown> = {
    confidence: input.confidence,
    verification: input.verification
  };
  if (input.basis !== undefined) wire.basis = input.basis;
  if (input.attributedTo !== undefined) wire.attributedTo = input.attributedTo;
  if (input.reasoning !== undefined) wire.reasoning = input.reasoning;
  if (input.falsifiableBy !== undefined) wire.falsifiableBy = input.falsifiableBy;
  if (input.basisOverrideReason !== undefined) wire.basisOverrideReason = input.basisOverrideReason;
  if (input.review !== undefined) wire.review = input.review;
  if (input.sources !== undefined) wire.sources = input.sources;
  if (input.sourceRelation !== undefined) wire.sourceRelation = input.sourceRelation;
  if (input.independence !== undefined) wire.independence = input.independence;
  return wire;
}

function envelopeFindings(
  kind: string,
  input: EnvelopeInputSpec,
  exceptions?: ConvertedExceptions,
  texts?: EnvelopeTexts,
  id?: string
): Array<{ rule: string; path: string[]; message: string }> {
  const schema = withClaimEnvelope(kind, envelopeShape, exceptions, texts);
  const result = schema.safeParse(envelopeRecord(input, id));
  if (result.success) return [];
  return result.error.issues.map((issue) => ({
    rule: issueRule(issue),
    path: issue.path.map((segment) => String(segment)),
    message: issue.message
  }));
}

function convertedWire(converted: ConvertedExceptions): Record<string, unknown> {
  return {
    emptySources: [...converted.emptySources].sort(),
    basisOverrides: [...converted.basisOverrides].sort(),
    gradeAPrimary: [...converted.gradeAPrimary].sort(),
    expired: converted.expired.map((entry) => ({ ...entry }))
  };
}

function envelopeCases(): ParityCase[] {
  const cases: ParityCase[] = [];
  const add = (
    label: string,
    kind: string,
    input: EnvelopeInputSpec,
    options?: { id?: string; exceptions?: ConvertedExceptions; texts?: EnvelopeTexts }
  ): void => {
    cases.push({
      label: `${label} (${kind})`,
      request: {
        op: 'check_claim_envelope',
        kind,
        ...(options?.id === undefined ? {} : { id: options.id }),
        input: envelopeWire(input),
        ...(options?.exceptions === undefined ? {} : { exceptions: convertedWire(options.exceptions) }),
        ...(options?.texts === undefined ? {} : { texts: options.texts })
      },
      expect: () => envelopeFindings(kind, input, options?.exceptions, options?.texts, options?.id)
    });
  };

  // 1. Attribution, inferred, and required-source sweeps.
  for (const confidence of CONFIDENCES) {
    for (const verification of VERIFICATIONS) {
      for (const attributedTo of [undefined, 'An observer']) {
        for (const sources of [['s-1'], []]) {
          add(
            `sweep ${confidence}/${verification}/attr=${attributedTo === undefined ? 'none' : 'yes'}/sources=${sources.length}`,
            'person',
            {
              confidence,
              verification,
              attributedTo,
              reasoning: 'Reasoned from the record structure.',
              falsifiableBy: 'A later record reversing the structure.',
              review: {},
              basisOverrideReason: 'The primary record is the claim itself.',
              sources
            },
            { id: 'p-1' }
          );
        }
      }
    }
  }

  // 2. Basis-override gaps, one case per (confidence, verification, authored basis).
  for (const confidence of CONFIDENCES) {
    for (const verification of VERIFICATIONS) {
      for (const basis of BASES) {
        add(
          `override gaps ${confidence}/${verification}/${basis}`,
          'role',
          { confidence, verification, basis, attributedTo: 'An observer', sources: [] }
        );
      }
    }
  }

  // 3. Focused override variants: what is still owed and what is registered.
  const overrideBase: EnvelopeInputSpec = {
    confidence: 'B',
    verification: 'unflagged',
    basis: 'documented',
    attributedTo: 'An observer',
    sources: ['s-1'],
    review: {},
    reasoning: 'Reasoned from the decree structure.',
    falsifiableBy: 'A later decree reversing it.',
    basisOverrideReason: 'The primary decree is the claim; the grade reflects the missing literature.'
  };
  add('override full provenance', 'position', overrideBase, { id: 'pos-1' });
  add('override no review', 'position', { ...overrideBase, review: undefined }, { id: 'pos-2' });
  add('override no reasoning', 'position', { ...overrideBase, reasoning: undefined }, { id: 'pos-3' });
  add('override no falsifier', 'position', { ...overrideBase, falsifiableBy: undefined }, { id: 'pos-4' });
  add('override no sources', 'position', { ...overrideBase, sources: [] }, { id: 'pos-5' });
  add('override short reason', 'position', { ...overrideBase, basisOverrideReason: 'short' }, { id: 'pos-6' });
  add('override white reason', 'position', { ...overrideBase, basisOverrideReason: '          ' }, { id: 'pos-7' });
  add('authored inferred over reported', 'position', { ...overrideBase, basis: 'inferred', falsifiableBy: undefined }, { id: 'pos-8' });
  add('authored unsubstantiated over reported', 'position', { ...overrideBase, basis: 'unsubstantiated' }, { id: 'pos-9' });
  add('authored equal basis is no override', 'position', { ...overrideBase, basis: 'reported' }, { id: 'pos-10' });
  add('authored weaker basis is no override', 'position', { ...overrideBase, basis: 'inferred' }, { id: 'pos-11' });

  const derivedInferred: EnvelopeInputSpec = {
    confidence: 'C',
    verification: 'needs-primary-source',
    attributedTo: 'An observer',
    basis: 'documented',
    review: {},
    reasoning: 'Reasoned from the decree structure.',
    basisOverrideReason: 'The primary decree is the claim itself.'
  };
  add('authored documented over derived inferred', 'position', derivedInferred, { id: 'pos-12' });
  add(
    'authored documented over derived inferred with falsifier',
    'position',
    { ...derivedInferred, falsifiableBy: 'A later decree reversing the structure.' },
    { id: 'pos-13' }
  );

  const registered = convertRegister(
    registerOf([], [['position:pos-20:reported>documented', { reason: 'r', source: 's', expires: '2027-01-01' }]]),
    CUTOFF_2026
  );
  add('registered override silences', 'position', overrideBase, { id: 'pos-20', exceptions: registered });
  const expired = convertRegister(
    registerOf([], [['position:pos-21:reported>documented', { reason: 'r', source: 's', expires: '2020-01-01' }]]),
    CUTOFF_2026
  );
  add('expired override does not silence', 'position', overrideBase, { id: 'pos-21', exceptions: expired });
  const wrongPair = convertRegister(
    registerOf([], [['position:pos-22:inferred>documented', { reason: 'r', source: 's', expires: '2027-01-01' }]]),
    CUTOFF_2026
  );
  add('wrong registered pair does not silence', 'position', overrideBase, { id: 'pos-22', exceptions: wrongPair });

  const texts: EnvelopeTexts = {
    exceptionFile: 'data/source-exceptions.yaml',
    basisOverrideRule: 'V99',
    requiresSources: false
  };
  add('custom texts rule and file', 'position', { ...overrideBase, review: undefined }, { id: 'pos-23', texts });
  add('custom texts requiresSources false', 'widget', { confidence: 'B', verification: 'unflagged', sources: [] }, { texts });
  add('custom texts requiresSources true', 'widget', { confidence: 'B', verification: 'unflagged', sources: [] }, { texts: { requiresSources: true } });
  add('person sources skipped by text override', 'person', { confidence: 'B', verification: 'unflagged', sources: [] }, { id: 'p-2', texts: { requiresSources: false } });

  // 4. V12 with live and expired registers, including the undefined-id key.
  const liveNoSource = convertRegister(
    registerOf([
      ['person:p-30', { rule: 'no-source', expires: '2027-01-01', reason: 'archive opens later' }],
      ['person:undefined', { rule: 'no-source', expires: '2027-01-01', reason: 'no id case' }]
    ]),
    CUTOFF_2026
  );
  const expiredNoSource = convertRegister(
    registerOf([
      ['person:p-31', { rule: 'no-source', expires: '2020-01-01', reason: 'long gone' }]
    ]),
    CUTOFF_2026
  );
  add('live no-source silences V12', 'person', { confidence: 'B', verification: 'unflagged', sources: [] }, { id: 'p-30', exceptions: liveNoSource });
  add('expired no-source fires V12', 'person', { confidence: 'B', verification: 'unflagged', sources: [] }, { id: 'p-31', exceptions: expiredNoSource });
  add('neighbour exception does not silence', 'person', { confidence: 'B', verification: 'unflagged', sources: [] }, { id: 'p-32', exceptions: liveNoSource });
  add('undefined id live exception silences', 'person', { confidence: 'B', verification: 'unflagged', sources: [] }, { exceptions: liveNoSource });
  add('undefined id with id present fires', 'person', { confidence: 'B', verification: 'unflagged', sources: [] }, { id: 'p-33' });

  // 5. V26: relation compatibility against each derived basis, plus counts.
  const derivedBases: Array<{ basis: BasisValue; confidence: ConfidenceValue; verification: VerificationValue }> = [
    { basis: 'documented', confidence: 'A', verification: 'unflagged' },
    { basis: 'reported', confidence: 'B', verification: 'unflagged' },
    { basis: 'inferred', confidence: 'C', verification: 'needs-primary-source' },
    { basis: 'unsubstantiated', confidence: 'D', verification: 'unflagged' }
  ];
  const relations = [
    'direct-record',
    'direct-report',
    'corroborated-report',
    'single-report',
    'inference-from-records',
    'circulating-claim'
  ];
  for (const derived of derivedBases) {
    for (const relation of relations) {
      add(
        `v26 incompatible ${derived.basis}/${relation}`,
        'position',
        {
          confidence: derived.confidence,
          verification: derived.verification,
          attributedTo: 'An observer',
          sources: ['s-1'],
          sourceRelation: relation,
          independence: 1
        }
      );
      add(
        `v26 missing independence ${derived.basis}/${relation}`,
        'position',
        {
          confidence: derived.confidence,
          verification: derived.verification,
          attributedTo: 'An observer',
          sources: ['s-1', 's-2'],
          sourceRelation: relation
        }
      );
      add(
        `v26 exceeding independence ${derived.basis}/${relation}`,
        'position',
        {
          confidence: derived.confidence,
          verification: derived.verification,
          attributedTo: 'An observer',
          sources: ['s-1', 's-2'],
          sourceRelation: relation,
          independence: 3
        }
      );
    }
    for (const independence of [0, 1, 2]) {
      add(
        `v26 independence only ${derived.basis}/${independence}`,
        'position',
        {
          confidence: derived.confidence,
          verification: derived.verification,
          attributedTo: 'An observer',
          sources: ['s-1', 's-2'],
          independence
        }
      );
    }
  }

  // 6. Issue order when several checks fire at once.
  add(
    'order multiple findings',
    'person',
    {
      confidence: 'C',
      verification: 'needs-primary-source',
      sources: [],
      sourceRelation: 'direct-record'
    },
    { id: 'p-40' }
  );
  add(
    'order override then v26',
    'position',
    {
      confidence: 'B',
      verification: 'unflagged',
      basis: 'documented',
      sources: [],
      sourceRelation: 'single-report'
    },
    { id: 'pos-40' }
  );
  add(
    'order live override beside v26',
    'position',
    {
      confidence: 'B',
      verification: 'unflagged',
      basis: 'documented',
      sources: ['s-1'],
      sourceRelation: 'direct-report',
      independence: 1
    },
    { id: 'pos-41', exceptions: convertRegister(registerOf([], [['position:pos-41:reported>documented', { reason: 'r', source: 's' }]]), 0) }
  );

  return cases;
}

// ---------------------------------------------------------------------------
// Evidence predicates
// ---------------------------------------------------------------------------

/** Everything the two evidence predicates read from the live corpus, once. */
interface LiveCorpus {
  readonly present: boolean;
  readonly records: Readonly<Record<string, readonly unknown[]>>;
}

const LIVE_CORPUS_DIR = process.env.DEEPEPISTEME_CORPUS_DIR
  ? join(process.env.DEEPEPISTEME_CORPUS_DIR, 'data')
  : '';

function loadLiveCorpus(): LiveCorpus {
  if (!LIVE_CORPUS_DIR || !existsSync(LIVE_CORPUS_DIR)) return { present: false, records: {} };
  const records: Record<string, unknown[]> = {};
  for (const file of readdirSync(LIVE_CORPUS_DIR).sort()) {
    if (!file.endsWith('.yaml') || file === 'source-exceptions.yaml') continue;
    const parsed = parseYaml(readFileSync(join(LIVE_CORPUS_DIR, file), 'utf8'));
    if (!Array.isArray(parsed)) continue;
    const base = file.slice(0, -'.yaml'.length);
    records[base === 'sources' ? 'source' : base] = parsed as unknown[];
  }
  return { present: true, records };
}

const LIVE = loadLiveCorpus();

function liveRecordCount(): number {
  let total = 0;
  for (const list of Object.values(LIVE.records)) total += list.length;
  return total;
}

function collectUrlStrings(node: unknown, out: Set<string>): void {
  if (node === null || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) collectUrlStrings(item, out);
    return;
  }
  const record = node as Record<string, unknown>;
  for (const key of ['url', 'archive_url', 'capture_url']) {
    const value = record[key];
    if (typeof value === 'string') out.add(value);
  }
  for (const value of Object.values(record)) {
    if (value !== null && typeof value === 'object') collectUrlStrings(value, out);
  }
}

const ARCHIVE_URLS = [
  'https://web.archive.org/web/20260101000000/https://example.invalid/a',
  'http://web.archive.org/web/20260101000000/https://example.invalid/a',
  'https://www.web.archive.org/web/20260101000000/https://example.invalid/a',
  'https://web.archive.org/web/20260101000000id_/https://example.invalid/a',
  'https://web.archive.org/web/20260101000000if_/https://example.invalid/a',
  'HTTPS://WEB.ARCHIVE.ORG/WEB/20260101000000ID_/https://example.invalid/a',
  'https://web.archive.org/web/00010101000000/',
  'https://web.archive.org/web/2026/https://example.invalid/a',
  'https://web.archive.org/web/20260101/https://example.invalid/a',
  'https://web.archive.org/web/2026010100000/https://example.invalid/a',
  'https://web.archive.org/web/202601010000000/https://example.invalid/a',
  'https://web.archive.org/web/20260101000000',
  'https://web.archive.org/web/20260101000000id-_/https://example.invalid/a',
  'https://web.archive.org/20260101000000/https://example.invalid/a',
  'https://web.archive.org/web/abcd0101000000/https://example.invalid/a',
  'https://web.archive.org/web/2026010100000a/https://example.invalid/a',
  'https://example.invalid/a',
  'http://example.com/web/2026/https://example.invalid/a',
  'ftp://web.archive.org/web/2026/https://example.invalid/a',
  'web.archive.org/web/2026/https://example.invalid/a',
  'https://web.archive.org.evil.example/web/2026/https://example.invalid/a',
  'https://web.archive.org',
  'https://web.archive.org:443/web/2026/https://example.invalid/a',
  '',
  'not a url',
  'https://web.archive.org/web/20260101000000',
  'https://web.archive.org/web/20260101000000/',
  'https://web.archive.org/web/20260101000000x/https://example.invalid/a',
  'https://web.archive.org/web/20260101000000_/https://example.invalid/a',
  'https://web.archive.org/web/20260101000000A/https://example.invalid/a',
  'http://www.web.archive.org/web/20260101000000id_/https://example.invalid/a',
  'https://WEB.archive.org/WEB/20260101000000/https://example.invalid/a',
  'https://web.archive.org:8080/web/2026/https://example.invalid/a'
] as const;

const DATE_TOKEN_CASES = [
  ...EDGE_TOKENS,
  '2018-06-01',
  '2018-06',
  '2018',
  '~2017',
  '~2017-06',
  '~2017-06-15',
  '<=2018-06',
  '<=2018-06-01',
  '>=1984',
  '>=1984-01',
  '>=1984-01-01',
  '?',
  'ongoing',
  'verified:2020',
  'verified:2020-06',
  'verified:2020-06-15',
  '~',
  '<=',
  '>=',
  '~?',
  '<=?',
  '>=ongoing',
  'verified:',
  'verified:2020-6',
  'verified:2020-06-1',
  'verified:20200',
  'Verified:2020',
  'VERIFIED:2020',
  '2020-6',
  '202-06',
  '20200',
  '2020-00',
  '2020-13',
  '2020-06-32',
  '2020-06-0',
  '2020-06-001',
  '2020-06-01T00:00:00Z',
  '+2020',
  '-2020',
  '<=~2020',
  '~~2020',
  '2020--06',
  '2020-06-',
  '2020-06-01-',
  '? ',
  ' ongoing',
  'ongoing ',
  '2020\n',
  '2020\r',
  '\u00A02020',
  '2020年',
  '😀',
  '0000',
  '0050',
  '9999-12-31',
  '1956-03-20'
] as const;

function evidenceCases(): ParityCase[] {
  const cases: ParityCase[] = [];
  const urls = new Set<string>(ARCHIVE_URLS);
  collectUrlStrings(LIVE.records.source ?? [], urls);
  for (const dir of ['examples/ruritania', 'examples/deepslop']) {
    const file = join(ROOT, dir, 'data', 'sources.yaml');
    if (existsSync(file)) collectUrlStrings(parseYaml(readFileSync(file, 'utf8')), urls);
  }
  for (const url of urls) {
    cases.push({
      label: `is_archive_snapshot ${JSON.stringify(url.slice(0, 80))}`,
      request: { op: 'is_archive_snapshot', url },
      expect: () => isArchiveSnapshot(url)
    });
  }
  for (const token of DATE_TOKEN_CASES) {
    cases.push({
      label: `is_valid_date_token ${JSON.stringify(token)}`,
      request: { op: 'is_valid_date_token', token },
      expect: () => dateToken.safeParse(token).success
    });
  }
  return cases;
}

// ---------------------------------------------------------------------------
// Kernel kinds
// ---------------------------------------------------------------------------

interface KernelLiteralsWire {
  sourceLanguages: string[];
  defaultSourceLanguage: string;
  translatedLocales: string[];
  reviewerLabels: string[];
}

function literalsOf(deployment: Deployment): KernelLiteralsWire {
  return {
    sourceLanguages: [...deployment.sourceLanguages],
    defaultSourceLanguage: deployment.defaultSourceLanguage ?? 'en',
    translatedLocales: [...(deployment.translatedLocales ?? [])],
    reviewerLabels: [...(deployment.reviewerLabels ?? [])]
  };
}

/**
 * A kernel-kind validation case. A valid record must come back with exactly
 * the defaults the Zod schema applies. A refused record is compared by the
 * rule ids it cites, not by wording or per-key issue granularity: Zod reports
 * untagged defaults and groups unrecognized keys differently from the Rust
 * validator, while the accepted/refused decision and the rules are the
 * contract both sides share.
 */
function addKernelKindCase(
  cases: ParityCase[],
  label: string,
  kind: string,
  record: unknown,
  engine: Engine,
  literals: KernelLiteralsWire
): void {
  cases.push({
    label: `validate_kernel_kind ${label} (${kind})`,
    request: { op: 'validate_kernel_kind', kind, record, literals },
    expect: () => {
      const schema = engine.kinds.get(kind)?.schema;
      if (schema === undefined) return { known: false };
      const parsed = schema.safeParse(record);
      if (parsed.success) return { known: true, ok: true, value: parsed.data };
      const rules = [...new Set(parsed.error.issues.map((issue) => issueRule(issue)))].sort();
      return { known: true, ok: false, rules };
    }
  });
}

const SOURCE_BASE = {
  id: 's-1',
  title: 'A title',
  publisher: 'A publisher',
  url: 'https://example.invalid/a',
  tier: 1
};

const QUESTION_BASE = {
  id: 'q-1',
  question: 'Why did the ministry move the file?',
  kind: 'analytical'
};

const HYPOTHESIS_BASE = {
  id: 'h-1',
  label: 'A causal claim',
  statement: 'The reshuffle followed the concession dispute.',
  support: 'moderate',
  reasoning: 'Both accounts place it in the same week.',
  falsifiable_by: 'A cabinet minute naming a different cause.'
};

const VERIFICATION_BASE = {
  id: 'v-1',
  claim: 'position:pos-1',
  kind: 'position',
  basis: 'documented',
  date: '2026-04-18',
  by: 'second reader',
  method: 'Study rubric',
  outcome: 'supported'
};

function kernelKindCases(): ParityCase[] {
  const cases: ParityCase[] = [];
  const engine = createEngine(ruritania);
  const literals = literalsOf(ruritania);

  const source = (label: string, record: unknown): void =>
    addKernelKindCase(cases, label, 'source', record, engine, literals);
  const question = (label: string, record: unknown): void =>
    addKernelKindCase(cases, label, 'question', record, engine, literals);
  const hypothesis = (label: string, record: unknown): void =>
    addKernelKindCase(cases, label, 'hypothesis', record, engine, literals);
  const verification = (label: string, record: unknown): void =>
    addKernelKindCase(cases, label, 'verification', record, engine, literals);

  // -- source ---------------------------------------------------------------
  source('minimal valid with default language', { ...SOURCE_BASE });
  source('full valid record', {
    ...SOURCE_BASE,
    kind: 'source',
    date: '2026-04-18',
    archive_url: 'https://web.archive.org/web/20260101000000/https://example.invalid/a',
    tier: 2,
    lang: 'fr',
    excerpt: 'An excerpt.',
    note: 'A note.',
    notes: ['one', 'two'],
    tier_note: 'Tier note.',
    excerpt_fr: 'Un extrait.',
    excerpt_fr_by: 'machine',
    title_gloss_ar: 'عنوان',
    title_gloss_ar_by: 'human'
  });
  source('tier five', { ...SOURCE_BASE, tier: 5 });
  source('uppercase https url', { ...SOURCE_BASE, url: 'HTTPS://example.invalid/a' });
  source('empty record', {});
  source('bad slug', { ...SOURCE_BASE, id: 'S-1' });
  source('title too short', { ...SOURCE_BASE, title: 'Ab' });
  source('publisher too short', { ...SOURCE_BASE, publisher: 'A' });
  source('date not a string', { ...SOURCE_BASE, date: 2026 });
  source('url missing', { ...SOURCE_BASE, url: undefined });
  source('url not a url', { ...SOURCE_BASE, url: 'not a url' });
  source('url ftp', { ...SOURCE_BASE, url: 'ftp://example.invalid/a' });
  source('archive url year only', {
    ...SOURCE_BASE,
    archive_url: 'https://web.archive.org/web/2026/https://example.invalid/a'
  });
  source('archive url invalid', { ...SOURCE_BASE, archive_url: 'nope' });
  for (const tier of [0, 6, -1, '1', 2.5, true]) {
    source(`tier ${JSON.stringify(tier)}`, { ...SOURCE_BASE, tier });
  }
  source('unknown language', { ...SOURCE_BASE, lang: 'zz' });
  source('unknown key', { ...SOURCE_BASE, unknown_key: true });
  source('untranslated by value', { ...SOURCE_BASE, excerpt_fr_by: 'automatic' });
  source('locale the deployment does not translate', { ...SOURCE_BASE, title_gloss_de: 'Titel' });
  source('notes not strings', { ...SOURCE_BASE, notes: [1] });
  source('null record', null);
  source('array record', [1, 2]);

  // -- question -------------------------------------------------------------
  question('minimal valid with defaults', { ...QUESTION_BASE });
  question('full valid record', {
    ...QUESTION_BASE,
    status: 'partial',
    relates_to: ['person-a', 'role-b'],
    references: [
      { person: 'marco-tell', role: 'role-deputy-minister-infrastructure', institution: 'ministry-infrastructure', on: '2024-03-10', note: 'Promoted.' }
    ],
    notes: 'A note.',
    answer: 'An answer.',
    basis: 'reported',
    confidence: 'B',
    verification: 'unflagged',
    attributed_to: 'An observer',
    reasoning: 'Reasoned.',
    falsifiable_by: 'A minute.',
    sources: ['s-1'],
    question_fr: 'Pourquoi ?',
    question_fr_by: 'machine',
    notes_ar: 'ملاحظة',
    answer_fr: 'Une réponse.'
  });
  question('question too short', { ...QUESTION_BASE, question: 'Why?' });
  question('unknown kind', { ...QUESTION_BASE, kind: 'editorial' });
  question('unknown status', { ...QUESTION_BASE, status: 'done' });
  question('bad relates_to slug', { ...QUESTION_BASE, relates_to: ['Bad Id'] });
  question('reference bad person slug', {
    ...QUESTION_BASE,
    references: [{ person: 'Marco Tell', on: '2024-03-10' }]
  });
  question('reference not an exact date', {
    ...QUESTION_BASE,
    references: [{ person: 'marco-tell', on: '2024-03' }]
  });
  question('reference note too long', {
    ...QUESTION_BASE,
    references: [{ person: 'marco-tell', on: '2024-03-10', note: 'x'.repeat(401) }]
  });
  question('unknown key', { ...QUESTION_BASE, unknown_key: true });
  question('locale the deployment does not translate', { ...QUESTION_BASE, question_de: 'Warum?' });
  question('bad source slug', { ...QUESTION_BASE, sources: ['Bad Id'] });
  question('null record', null);

  // -- hypothesis -----------------------------------------------------------
  hypothesis('minimal valid with defaults', { ...HYPOTHESIS_BASE });
  hypothesis('full valid record', {
    ...HYPOTHESIS_BASE,
    sources: ['s-1'],
    references: [{ person: 'marco-tell', on: '2024-03-10' }],
    evidence: [
      {
        falsifier_part: 'The cabinet minute.',
        finding: 'neutral',
        evidence: 'The account names the file but not the cause.',
        falsifier_progress: 'No minute found yet.',
        note: 'A note.',
        references: [{ person: 'marco-tell', on: '2024-03-10' }],
        confidence: 'C',
        basis: 'reported',
        verification: 'unflagged',
        attributed_to: 'A newspaper',
        reasoning: 'The account is second-hand.',
        falsifiable_by: 'A cabinet minute.',
        basis_override_reason: 'The primary record is the claim itself.',
        source_relation: 'direct-report',
        independence: 1,
        disputes: [
          { claim: 'the office stood empty', held_by: 'a newspaper', source: 's-1', assessment: 'unresolved', status: 'open', resolved_by: 'desk', resolved_at: '2026-04-18' }
        ],
        review: { by: 'Gazette verification pass', date: '2026-09-10', method: 'judge', note: 'ok', actor: 'human' },
        sources: ['s-1']
      }
    ],
    label_fr: 'Une revendication causale',
    label_fr_by: 'machine',
    statement_ar: 'بيان',
    reasoning_fr: 'Un raisonnement.',
    falsifiable_by_ar: 'دقيقة.'
  });
  hypothesis('label too short', { ...HYPOTHESIS_BASE, label: 'Ab' });
  hypothesis('statement too short', { ...HYPOTHESIS_BASE, statement: 'Short.' });
  hypothesis('unknown support', { ...HYPOTHESIS_BASE, support: 'likely' });
  hypothesis('reasoning too short', { ...HYPOTHESIS_BASE, reasoning: 'Short.' });
  hypothesis('falsifier too short', { ...HYPOTHESIS_BASE, falsifiable_by: 'A minute.' });
  hypothesis('evidence not an array', { ...HYPOTHESIS_BASE, evidence: {} });
  hypothesis('evidence item without source', {
    ...HYPOTHESIS_BASE,
    evidence: [{ finding: 'neutral', evidence: 'The account names the file but not the cause.' }]
  });
  hypothesis('evidence item grade D without attribution', {
    ...HYPOTHESIS_BASE,
    evidence: [
      { finding: 'neutral', evidence: 'The account names the file but not the cause.', sources: ['s-1'], confidence: 'D' }
    ]
  });
  hypothesis('evidence item unknown key', {
    ...HYPOTHESIS_BASE,
    evidence: [
      { finding: 'neutral', evidence: 'The account names the file but not the cause.', sources: ['s-1'], confidence: 'B', unknown_key: true }
    ]
  });
  hypothesis('evidence item bad review label', {
    ...HYPOTHESIS_BASE,
    evidence: [
      {
        finding: 'neutral',
        evidence: 'The account names the file but not the cause.',
        sources: ['s-1'],
        confidence: 'B',
        review: { by: 'Jane Doe', date: '2026-09-10', method: 'judge' }
      }
    ]
  });
  hypothesis('reference bad date', {
    ...HYPOTHESIS_BASE,
    references: [{ person: 'marco-tell', on: '?' }]
  });
  hypothesis('bad source slug', { ...HYPOTHESIS_BASE, sources: ['Bad Id'] });
  hypothesis('unknown key', { ...HYPOTHESIS_BASE, unknown_key: true });
  hypothesis('untranslated by value', { ...HYPOTHESIS_BASE, label_fr_by: 'automatic' });
  hypothesis('null record', null);

  // -- verification ---------------------------------------------------------
  verification('minimal valid with defaults', { ...VERIFICATION_BASE });
  verification('full valid record', {
    ...VERIFICATION_BASE,
    blinded: false,
    sources: ['s-1'],
    note: 'A note.'
  });
  for (const outcome of ['supported', 'refuted', 'disputed', 'unresolved', 'insufficient_evidence']) {
    verification(`outcome ${outcome}`, { ...VERIFICATION_BASE, outcome });
  }
  verification('bad date shape', { ...VERIFICATION_BASE, date: '2026-4-18' });
  verification('unknown outcome', { ...VERIFICATION_BASE, outcome: 'maybe' });
  verification('envelope field is unknown', { ...VERIFICATION_BASE, confidence: 'A' });
  verification('blinded not boolean', { ...VERIFICATION_BASE, blinded: 'yes' });
  verification('bad source slug', { ...VERIFICATION_BASE, sources: ['Bad Id'] });
  verification('note too long', { ...VERIFICATION_BASE, note: 'x'.repeat(2001) });
  verification('by too short', { ...VERIFICATION_BASE, by: 'x' });
  verification('method too short', { ...VERIFICATION_BASE, method: 'x' });
  verification('kind not a slug', { ...VERIFICATION_BASE, kind: 'Bad Kind' });
  verification('unknown basis', { ...VERIFICATION_BASE, basis: 'rumoured' });
  verification('claim too short', { ...VERIFICATION_BASE, claim: 'ab' });
  verification('unknown key', { ...VERIFICATION_BASE, unknown_key: true });
  verification('null record', null);

  // -- example corpora ------------------------------------------------------
  for (const [name, deployment] of [
    ['ruritania', ruritania],
    ['deepslop', deepslop]
  ] as const) {
    const exampleEngine = createEngine(deployment);
    const exampleLiterals = literalsOf(deployment);
    for (const kind of ['source', 'question', 'hypothesis', 'verification']) {
      const file = join(ROOT, 'examples', name, 'data', `${kind}s.yaml`);
      if (!existsSync(file)) continue;
      const rows = parseYaml(readFileSync(file, 'utf8'));
      if (!Array.isArray(rows)) continue;
      for (let index = 0; index < rows.length; index += 1) {
        addKernelKindCase(
          cases,
          `${name} ${kind}[${index}]`,
          kind,
          rows[index],
          exampleEngine,
          exampleLiterals
        );
      }
    }
  }

  // -- live corpus kernel kinds --------------------------------------------
  for (const kind of ['source', 'question', 'hypothesis', 'verification']) {
    const rows = LIVE.records[kind] ?? [];
    for (let index = 0; index < rows.length; index += 1) {
      addKernelKindCase(cases, `live corpus ${kind}[${index}]`, kind, rows[index], engine, literals);
    }
  }

  return cases;
}

// ---------------------------------------------------------------------------
// Kernel rules
// ---------------------------------------------------------------------------

type KernelFinding = {
  rule: string;
  severity: 'error' | 'warning';
  record?: { kind: string; id: string };
  message: string;
};

interface RuleContextSpec {
  readonly label: string;
  readonly records: Readonly<Record<string, readonly unknown[]>>;
  readonly register?: ExceptionRegister;
  readonly claimKinds: ReadonlySet<string>;
  readonly sourceRequiredKinds?: ReadonlySet<string>;
  readonly verifiedExceptions?: ReadonlySet<string>;
  readonly cutoff?: number;
  readonly only?: readonly string[];
  readonly independentOrigins?: ReadonlyMap<string, number>;
  readonly alignments?: readonly AlignmentRecord[];
  readonly captures?: ReadonlyMap<string, Uint8Array>;
}

function registerWireOf(register: ExceptionRegister): RegisterWire {
  return {
    sourceExceptions: [...register.sourceExceptions].map(([key, entry]) => [key, { ...entry }]),
    basisOverrides: [...register.basisOverrides].map(([key, entry]) => [key, { ...entry }])
  };
}

function ruleExpectation(spec: RuleContextSpec): KernelFinding[] {
  const cutoff = spec.cutoff ?? CUTOFF_2026;
  const context: RuleContext = {
    records: spec.records as RuleContext['records'],
    exceptions: convertRegister(spec.register, cutoff),
    claimKinds: spec.claimKinds,
    registries: new Set<string>(),
    ...(spec.sourceRequiredKinds === undefined ? {} : { sourceRequiredKinds: spec.sourceRequiredKinds }),
    ...(spec.verifiedExceptions === undefined ? {} : { verifiedExceptions: spec.verifiedExceptions }),
    ...(spec.alignments === undefined ? {} : { alignments: spec.alignments }),
    ...(spec.captures === undefined ? {} : { captures: spec.captures }),
    ...(spec.independentOrigins === undefined
      ? {}
      : {
          resolved: {
            index: new Map(),
            basis: new Map(),
            intervals: new Map(),
            independentOrigins: spec.independentOrigins,
            cutoff
          }
        })
  };
  const selected =
    spec.only === undefined
      ? KERNEL_RULES
      : KERNEL_RULES.filter((rule) => spec.only?.includes(rule.id) ?? false);
  return selected.flatMap((rule) => rule.run(context));
}

function addRuleCase(cases: ParityCase[], spec: RuleContextSpec): void {
  const exceptions = convertRegister(spec.register, spec.cutoff ?? CUTOFF_2026);
  const captures =
    spec.captures === undefined
      ? undefined
      : Object.fromEntries(
          [...spec.captures].map(([hashText, bytes]) => [hashText, Buffer.from(bytes).toString('hex')])
        );
  cases.push({
    label: `run_kernel_rules ${spec.label}`,
    request: {
      op: 'run_kernel_rules',
      ctx: {
        records: spec.records,
        exceptions: convertedWire(exceptions),
        claimKinds: [...spec.claimKinds],
        ...(spec.sourceRequiredKinds === undefined
          ? {}
          : { sourceRequiredKinds: [...spec.sourceRequiredKinds] }),
        ...(spec.verifiedExceptions === undefined
          ? {}
          : { verifiedExceptions: [...spec.verifiedExceptions] }),
        ...(spec.independentOrigins === undefined || spec.independentOrigins.size === 0
          ? {}
          : { independentOrigins: Object.fromEntries(spec.independentOrigins) }),
        ...(spec.alignments === undefined || spec.alignments.length === 0
          ? {}
          : { alignments: spec.alignments }),
        ...(captures === undefined ? {} : { captures })
      },
      ...(spec.only === undefined ? {} : { only: [...spec.only] })
    },
    expect: () => ruleExpectation(spec)
  });
}

const SOURCE_REGISTER_ROWS = [
  { id: 's-primary', tier: 1 },
  { id: 's-institutional', tier: 2 },
  { id: 's-journalism', tier: 3 },
  { id: 's-regional', tier: 4 },
  { id: 's-tenth', tier: 10 },
  { id: 's-float', tier: 2.5 }
];

const ALL_CLAIMS = new Set(['position', 'person', 'event']);

function registerWith(
  sourceExceptions: Array<[string, { rule: string; expires: string; reason: string }]> = [],
  basisOverrides: Array<[string, { reason: string; source: string; expires?: string }]> = []
): ExceptionRegister {
  return {
    sourceExceptions: new Map(sourceExceptions),
    basisOverrides: new Map(basisOverrides)
  };
}

function kernelRuleFixtures(): RuleContextSpec[] {
  const specs: RuleContextSpec[] = [];

  // -- V12 ---------------------------------------------------------------
  specs.push({
    label: 'v12 cited record passes',
    records: { position: [{ id: 'pos-cited', sources: ['s-primary'] }] },
    claimKinds: ALL_CLAIMS
  });
  specs.push({
    label: 'v12 uncited record fails',
    records: { position: [{ id: 'pos-uncited', sources: [] }] },
    claimKinds: ALL_CLAIMS
  });
  specs.push({
    label: 'v12 absent sources field fails',
    records: { position: [{ id: 'pos-null' }] },
    claimKinds: ALL_CLAIMS
  });
  specs.push({
    label: 'v12 default required kind named by position',
    records: { position: [{ id: 'pos-default' }] },
    claimKinds: ALL_CLAIMS
  });
  specs.push({
    label: 'v12 default leaves a question alone',
    records: { question: [{ id: 'q-1' }] },
    claimKinds: ALL_CLAIMS
  });
  specs.push({
    label: 'v12 custom set requires a custom kind',
    records: { widget: [{ id: 'w-1' }], position: [{ id: 'pos-ok', sources: ['s-1'] }] },
    claimKinds: ALL_CLAIMS,
    sourceRequiredKinds: new Set(['widget'])
  });
  specs.push({
    label: 'v12 custom set releases a default kind',
    records: { position: [{ id: 'pos-free' }] },
    claimKinds: ALL_CLAIMS,
    sourceRequiredKinds: new Set(['widget'])
  });
  specs.push({
    label: 'v12 live exception silences a record',
    records: { position: [{ id: 'pos-excepted', sources: [] }] },
    claimKinds: ALL_CLAIMS,
    register: registerWith([['position:pos-excepted', { rule: 'no-source', expires: '2026-12-01', reason: 'source in progress' }]])
  });
  specs.push({
    label: 'v12 expired exception silences nothing',
    records: { position: [{ id: 'pos-excepted', sources: [] }] },
    claimKinds: ALL_CLAIMS,
    register: registerWith([['position:pos-excepted', { rule: 'no-source', expires: '2026-01-01', reason: 'source in progress' }]])
  });
  specs.push({
    label: 'v12 neighbour exception does not silence',
    records: { position: [{ id: 'pos-neighbour', sources: [] }] },
    claimKinds: ALL_CLAIMS,
    register: registerWith([['position:pos-other', { rule: 'no-source', expires: '2026-12-01', reason: 'other record' }]])
  });
  specs.push({
    label: 'v12 custom set honours a live exception',
    records: { widget: [{ id: 'w-1' }] },
    claimKinds: ALL_CLAIMS,
    sourceRequiredKinds: new Set(['widget']),
    register: registerWith([['widget:w-1', { rule: 'no-source', expires: '2026-12-01', reason: 'on order' }]])
  });
  specs.push({
    label: 'v12 multiple kinds report in context order',
    records: {
      event: [{ id: 'ev-1' }],
      position: [{ id: 'pos-1' }, { id: 'pos-2', sources: ['s-1'] }],
      person: [{ id: 'per-1' }]
    },
    claimKinds: ALL_CLAIMS
  });

  // -- V25 ---------------------------------------------------------------
  const gradeA = { id: 'pos-grade-a', confidence: 'A', sources: ['s-journalism'] };
  const v25Sources = { source: SOURCE_REGISTER_ROWS };
  specs.push({
    label: 'v25 grade A citing only tier 3 fails',
    records: { ...v25Sources, position: [{ ...gradeA }] },
    claimKinds: ALL_CLAIMS
  });
  specs.push({
    label: 'v25 grade A citing tier 1 passes',
    records: { ...v25Sources, position: [{ ...gradeA, sources: ['s-primary'] }] },
    claimKinds: ALL_CLAIMS
  });
  specs.push({
    label: 'v25 grade A citing tier 2 passes',
    records: { ...v25Sources, position: [{ ...gradeA, sources: ['s-institutional'] }] },
    claimKinds: ALL_CLAIMS
  });
  specs.push({
    label: 'v25 one good source among bad passes',
    records: { ...v25Sources, position: [{ ...gradeA, sources: ['s-regional', 's-primary'] }] },
    claimKinds: ALL_CLAIMS
  });
  specs.push({
    label: 'v25 unresolvable source id fails',
    records: { ...v25Sources, position: [{ ...gradeA, sources: ['s-unknown'] }] },
    claimKinds: ALL_CLAIMS
  });
  specs.push({
    label: 'v25 no sources at all fails',
    records: { ...v25Sources, position: [{ id: 'pos-bare-a', confidence: 'A', sources: [] }] },
    claimKinds: ALL_CLAIMS
  });
  specs.push({
    label: 'v25 multiple tiers sort as strings',
    records: { ...v25Sources, position: [{ ...gradeA, sources: ['s-tenth', 's-journalism', 's-regional'] }] },
    claimKinds: ALL_CLAIMS
  });
  specs.push({
    label: 'v25 duplicate and float tiers format',
    records: { ...v25Sources, position: [{ ...gradeA, sources: ['s-journalism', 's-journalism', 's-float'] }] },
    claimKinds: ALL_CLAIMS
  });
  specs.push({
    label: 'v25 grade B is not checked',
    records: { ...v25Sources, position: [{ ...gradeA, confidence: 'B' }] },
    claimKinds: ALL_CLAIMS
  });
  specs.push({
    label: 'v25 source register itself is not checked',
    records: { source: [{ id: 's-odd', confidence: 'A' }] },
    claimKinds: ALL_CLAIMS
  });
  specs.push({
    label: 'v25 live exception silences',
    records: { ...v25Sources, position: [{ ...gradeA }] },
    claimKinds: ALL_CLAIMS,
    register: registerWith([['position:pos-grade-a', { rule: 'grade-a-primary', expires: '2026-12-01', reason: 'primary source requested' }]])
  });
  specs.push({
    label: 'v25 live exception with reported basis warns V26',
    records: { ...v25Sources, position: [{ ...gradeA, basis: 'reported' }] },
    claimKinds: ALL_CLAIMS,
    register: registerWith([['position:pos-grade-a', { rule: 'grade-a-primary', expires: '2026-12-01', reason: 'primary source requested' }]])
  });
  for (const verification of ['unflagged', 'verified', 'needs-primary-source', 'disputed']) {
    specs.push({
      label: `v25 live exception with reported basis and ${verification}`,
      records: { ...v25Sources, position: [{ ...gradeA, basis: 'reported', verification }] },
      claimKinds: ALL_CLAIMS,
      register: registerWith([['position:pos-grade-a', { rule: 'grade-a-primary', expires: '2026-12-01', reason: 'primary source requested' }]])
    });
  }
  specs.push({
    label: 'v25 live exception with documented basis does not warn',
    records: { ...v25Sources, position: [{ ...gradeA, basis: 'documented' }] },
    claimKinds: ALL_CLAIMS,
    register: registerWith([['position:pos-grade-a', { rule: 'grade-a-primary', expires: '2026-12-01', reason: 'primary source requested' }]])
  });
  specs.push({
    label: 'v25 expired exception fails again',
    records: { ...v25Sources, position: [{ ...gradeA }] },
    claimKinds: ALL_CLAIMS,
    register: registerWith([['position:pos-grade-a', { rule: 'grade-a-primary', expires: '2026-01-01', reason: 'primary source requested' }]])
  });
  specs.push({
    label: 'v25 non-string source entries are skipped',
    records: { ...v25Sources, position: [{ ...gradeA, sources: [7, null, { id: 's-primary' }, 's-regional'] }] },
    claimKinds: ALL_CLAIMS
  });

  // -- V27 ---------------------------------------------------------------
  const fullOverride = {
    id: 'pos-override',
    sources: ['s-primary'],
    confidence: 'C',
    verification: 'needs-primary-source',
    basis: 'documented',
    attributed_to: 'An observer',
    reasoning: 'Reasoned from the decree structure.',
    falsifiable_by: 'A later decree reversing the structure.',
    basis_override_reason: 'The primary decree is the claim; the grade reflects the missing literature.',
    review: { by: 'maintainer', date: '2026-09-10', method: 'judge' }
  };
  const claimKinds = new Set(['position']);
  specs.push({
    label: 'v27 full override passes',
    records: { position: [{ ...fullOverride }] },
    claimKinds
  });
  specs.push({
    label: 'v27 no authored basis is not an override',
    records: { position: [{ id: 'pos-plain', confidence: 'B' }] },
    claimKinds
  });
  specs.push({
    label: 'v27 equal basis is not an override',
    records: { position: [{ id: 'pos-equal', confidence: 'B', basis: 'reported' }] },
    claimKinds
  });
  specs.push({
    label: 'v27 weaker basis is not an override',
    records: { position: [{ id: 'pos-weaker', confidence: 'B', basis: 'inferred' }] },
    claimKinds
  });
  specs.push({
    label: 'v27 missing review',
    records: { position: [{ ...fullOverride, review: undefined }] },
    claimKinds
  });
  specs.push({
    label: 'v27 missing reasoning',
    records: { position: [{ ...fullOverride, reasoning: undefined }] },
    claimKinds
  });
  specs.push({
    label: 'v27 missing falsifier on an inference',
    records: { position: [{ ...fullOverride, falsifiable_by: undefined }] },
    claimKinds
  });
  specs.push({
    label: 'v27 missing source',
    records: { position: [{ ...fullOverride, sources: [] }] },
    claimKinds
  });
  specs.push({
    label: 'v27 short override reason',
    records: { position: [{ ...fullOverride, basis_override_reason: 'too short' }] },
    claimKinds
  });
  specs.push({
    label: 'v27 bare override reports every gap',
    records: { position: [{ id: 'pos-bare', confidence: 'B', basis: 'documented' }] },
    claimKinds
  });
  specs.push({
    label: 'v27 live registered override silences',
    records: { position: [{ id: 'pos-legacy', confidence: 'C', verification: 'needs-primary-source', basis: 'documented' }] },
    claimKinds,
    register: registerWith([], [['position:pos-legacy:inferred>documented', { reason: 'pre-dates the rule', source: 'gazette-1' }]])
  });
  specs.push({
    label: 'v27 expired registered override fails again',
    records: { position: [{ id: 'pos-legacy', confidence: 'C', verification: 'needs-primary-source', basis: 'documented' }] },
    claimKinds,
    register: registerWith([], [['position:pos-legacy:inferred>documented', { reason: 'pre-dates the rule', source: 'gazette-1', expires: '2026-01-01' }]])
  });
  specs.push({
    label: 'v27 wrong registered pair does not silence',
    records: { position: [{ id: 'pos-legacy', confidence: 'C', verification: 'needs-primary-source', basis: 'documented' }] },
    claimKinds,
    register: registerWith([], [['position:pos-legacy:reported>documented', { reason: 'wrong pair', source: 'gazette-1' }]])
  });
  specs.push({
    label: 'v27 kind without the envelope is not checked',
    records: { question: [{ id: 'q-1', confidence: 'B', basis: 'documented' }] },
    claimKinds
  });
  specs.push({
    label: 'v27 inferred target owes a falsifier',
    records: {
      position: [
        {
          id: 'pos-inferred',
          sources: ['s-1'],
          confidence: 'C',
          verification: 'needs-primary-source',
          basis: 'documented',
          reasoning: 'Reasoned.',
          basis_override_reason: 'The decree is the claim.',
          review: { by: 'maintainer', date: '2026-09-10' }
        }
      ]
    },
    claimKinds
  });

  // -- V33 ---------------------------------------------------------------
  const verified = { id: 'pos-verified', verification: 'verified' };
  const humanReview = { by: 'maintainer', date: '2026-09-10', method: 'source-check', actor: 'human' };
  specs.push({
    label: 'v33 human source-check passes',
    records: { position: [{ ...verified, review: humanReview }] },
    claimKinds
  });
  specs.push({
    label: 'v33 agent review fails',
    records: { position: [{ ...verified, review: { ...humanReview, actor: 'agent' } }] },
    claimKinds
  });
  specs.push({
    label: 'v33 wrong method fails',
    records: { position: [{ ...verified, review: { ...humanReview, method: 'judge' } }] },
    claimKinds
  });
  specs.push({
    label: 'v33 no review fails',
    records: { position: [{ ...verified }] },
    claimKinds
  });
  specs.push({
    label: 'v33 review not an object fails',
    records: { position: [{ ...verified, review: 'source-check' }] },
    claimKinds
  });
  specs.push({
    label: 'v33 unverified passes',
    records: { position: [{ id: 'pos-unverified' }] },
    claimKinds
  });
  specs.push({
    label: 'v33 exception by id silences',
    records: { position: [{ ...verified }] },
    claimKinds,
    verifiedExceptions: new Set(['pos-verified'])
  });
  specs.push({
    label: 'v33 exception by kind:id silences',
    records: { position: [{ ...verified }] },
    claimKinds,
    verifiedExceptions: new Set(['position:pos-verified'])
  });
  specs.push({
    label: 'v33 neighbour exception does not silence',
    records: { position: [{ ...verified }] },
    claimKinds,
    verifiedExceptions: new Set(['pos-other'])
  });
  for (const kind of ['source', 'verification', 'group-layer']) {
    specs.push({
      label: `v33 skips ${kind}`,
      records: { [kind]: [{ ...verified }] },
      claimKinds
    });
  }

  // -- V26 ---------------------------------------------------------------
  const wireEvidence = [
    { lineage: [{ publisher: 'Wire News Service', url: 'https://wire.example/story' }] },
    { lineage: [{ publisher: 'wire news service', url: 'https://wire.example/other' }] },
    { lineage: [{ publisher: 'Wire News Service', url: 'https://WWW.Wire.Example/third' }] }
  ];
  const distinctEvidence = [
    { lineage: [{ publisher: 'Alpha News', url: 'https://alpha.example/story' }] },
    { lineage: [{ publisher: 'Beta News', url: 'https://beta.example/story' }] }
  ];
  specs.push({
    label: 'v26 declared independence exceeds computed count',
    records: {
      position: [{ id: 'pos-v26-declared', sources: ['s-1'], independence: 3, evidence: wireEvidence }]
    },
    claimKinds: new Set(['position'])
  });
  specs.push({
    label: 'v26 corroborated report collapses to one origin',
    records: {
      position: [
        {
          id: 'pos-v26-corroborated',
          sources: ['s-1', 's-2'],
          source_relation: 'corroborated-report',
          evidence: wireEvidence
        }
      ]
    },
    claimKinds: new Set(['position'])
  });
  specs.push({
    label: 'v26 lineage entries collapse to one origin',
    records: {
      position: [{ id: 'pos-v26-lineage', sources: ['s-1', 's-2', 's-3'], evidence: wireEvidence }]
    },
    claimKinds: new Set(['position'])
  });
  specs.push({
    label: 'v26 distinct origins pass',
    records: {
      position: [
        {
          id: 'pos-v26-distinct',
          sources: ['s-1', 's-2'],
          independence: 2,
          evidence: distinctEvidence
        }
      ]
    },
    claimKinds: new Set(['position'])
  });
  specs.push({
    label: 'v26 supplied independentOrigins override drives the comparison',
    records: {
      position: [{ id: 'pos-v26-supplied', sources: ['s-1', 's-2', 's-3'], independence: 3, evidence: wireEvidence }]
    },
    claimKinds: new Set(['position']),
    independentOrigins: new Map([['position:pos-v26-supplied', 2]])
  });
  specs.push({
    label: 'v26 non-claim kind is skipped',
    records: {
      event: [{ id: 'ev-v26-skip', evidence: wireEvidence, independence: 5 }]
    },
    claimKinds: new Set(['position'])
  });

  // -- V34 / V35 ---------------------------------------------------------
  const ALIGN_HASH = 'a'.repeat(64);
  const alignRecord = (overrides: Partial<AlignmentRecord> = {}): AlignmentRecord => ({
    id: 'align-1',
    record: { kind: 'event', id: 'ev-1' },
    sourceId: 'src-1',
    captureHash: ALIGN_HASH,
    datasetHash: 'b'.repeat(64),
    modelId: 'model-a',
    rubricHash: 'c'.repeat(64),
    evaluatedAt: '2026-06-01T12:34:56Z',
    verdict: 'supported',
    slots: [{ slot: 'date', verdict: 'supported' }],
    ...overrides
  });
  const alignmentCapture = new TextEncoder().encode('hello world');
  const alignmentCaptures = new Map<string, Uint8Array>([[ALIGN_HASH, alignmentCapture]]);
  const span: AlignmentSpan = { quote: 'hello', startByte: 0, endByte: 5 };
  specs.push({
    label: 'v34 valid span against captured bytes',
    records: {},
    claimKinds: new Set<string>(),
    alignments: [alignRecord({ slots: [{ slot: 'greeting', verdict: 'supported', span }] })],
    captures: alignmentCaptures
  });
  specs.push({
    label: 'v34 tampered span warns',
    records: {},
    claimKinds: new Set<string>(),
    alignments: [
      alignRecord({
        slots: [{ slot: 'greeting', verdict: 'contradicted', span: { quote: 'hellO', startByte: 0, endByte: 5 } }]
      })
    ],
    captures: alignmentCaptures
  });
  specs.push({
    label: 'v34 search miss warns',
    records: {},
    claimKinds: new Set<string>(),
    alignments: [
      alignRecord({
        slots: [{ slot: 'greeting', verdict: 'not-stated', span: { quote: 'absent' } as AlignmentSpan }]
      })
    ],
    captures: alignmentCaptures
  });
  specs.push({
    label: 'v34 missing capture warns',
    records: {},
    claimKinds: new Set<string>(),
    alignments: [alignRecord({ slots: [{ slot: 'greeting', verdict: 'supported', span }] })]
  });
  specs.push({
    label: 'v34 flagged span-not-found without span warns',
    records: {},
    claimKinds: new Set<string>(),
    alignments: [
      alignRecord({ slots: [{ slot: 'missing', verdict: 'not-stated', flag: 'span-not-found' }] })
    ],
    captures: alignmentCaptures
  });
  specs.push({
    label: 'v34 flagged slot beside a valid span stays silent',
    records: {},
    claimKinds: new Set<string>(),
    alignments: [
      alignRecord({
        slots: [{ slot: 'greeting', verdict: 'supported', flag: 'span-not-found', span }]
      })
    ],
    captures: alignmentCaptures
  });
  specs.push({
    label: 'v34 missing capture and flagged slot both warn in order',
    records: {},
    claimKinds: new Set<string>(),
    alignments: [
      alignRecord({
        slots: [
          { slot: 'missing', verdict: 'not-stated', flag: 'span-not-found' },
          { slot: 'greeting', verdict: 'supported', span }
        ]
      })
    ]
  });
  specs.push({
    label: 'v35 contradicted slots warn naming every slot',
    records: {},
    claimKinds: new Set<string>(),
    alignments: [
      alignRecord({
        verdict: 'partly',
        slots: [
          { slot: 'holder', verdict: 'contradicted' },
          { slot: 'role', verdict: 'supported' },
          { slot: 'date', verdict: 'contradicted' }
        ]
      })
    ]
  });
  specs.push({
    label: 'v35 contradicted verdict without slot contradiction warns',
    records: {},
    claimKinds: new Set<string>(),
    alignments: [
      alignRecord({
        id: 'align-2',
        verdict: 'contradicted',
        slots: [{ slot: 'date', verdict: 'supported' }]
      })
    ]
  });
  specs.push({
    label: 'v35 contradicted slots take precedence over verdict',
    records: {},
    claimKinds: new Set<string>(),
    alignments: [
      alignRecord({
        verdict: 'contradicted',
        slots: [{ slot: 'date', verdict: 'contradicted' }]
      })
    ]
  });
  specs.push({
    label: 'v35 supported and partly alignments stay silent',
    records: {},
    claimKinds: new Set<string>(),
    alignments: [
      alignRecord({ slots: [{ slot: 'date', verdict: 'supported' }] }),
      alignRecord({ id: 'align-2', verdict: 'partly', slots: [{ slot: 'date', verdict: 'partly' }] })
    ]
  });

  // -- V36 ---------------------------------------------------------------
  specs.push({
    label: 'v36 dangling sources and dispute sources across grades',
    records: {
      source: SOURCE_REGISTER_ROWS,
      position: [
        {
          id: 'pos-ok',
          confidence: 'B',
          sources: ['s-journalism'],
          disputes: [{ claim: 'alt', held_by: 'critic', source: 's-regional' }]
        },
        {
          id: 'pos-dangling',
          confidence: 'B',
          sources: ['s-primary', 's-missing-a'],
          disputes: [
            { claim: 'alt', held_by: 'critic', source: 's-missing-dispute' },
            { claim: 'no-src', held_by: 'critic' }
          ]
        }
      ],
      event: [
        { id: 'ev-grade-d', confidence: 'D', sources: ['s-missing-ev'] },
        { id: 'ev-grade-a', confidence: 'A', sources: ['s-missing-a-ev'] }
      ],
      role: [{ id: 'r-nonclaim', sources: ['s-ignored'] }]
    },
    claimKinds: ALL_CLAIMS
  });
  specs.push({
    label: 'v36 empty source register catches all cited sources',
    records: {
      event: [{ id: 'ev-1', confidence: 'C', sources: ['s-1', 's-2'] }]
    },
    claimKinds: ALL_CLAIMS
  });
  specs.push({
    label: 'v36 skips source kind even if listed in claimKinds',
    records: {
      source: [{ id: 's-self', tier: 1, sources: ['s-other'] }]
    },
    claimKinds: new Set(['source'])
  });

  // -- only filters -------------------------------------------------------
  const mixed = {
    position: [{ id: 'pos-mixed', sources: [], confidence: 'A', basis: 'documented', verification: 'verified' }],
    source: SOURCE_REGISTER_ROWS
  };
  specs.push({ label: 'only V12', records: mixed, claimKinds, only: ['V12'] });
  specs.push({ label: 'only V25 and V33', records: mixed, claimKinds, only: ['V25', 'V33'] });
  specs.push({ label: 'only empty runs nothing', records: mixed, claimKinds, only: [] });
  specs.push({ label: 'only unknown runs nothing', records: mixed, claimKinds, only: ['V99'] });
  specs.push({ label: 'only all five in order', records: mixed, claimKinds, only: ['V36', 'V33', 'V12', 'V27', 'V25'] });

  return specs;
}

async function exampleRuleSpec(dir: string, label: string): Promise<RuleContextSpec> {
  const loaded = await loadDeployment(join(ROOT, dir));
  const parsed = loaded.engine.parse(loaded.raw, loaded.register);
  const claimKinds = new Set(
    [...loaded.engine.kinds.values()].filter((def) => def.bearsClaims).map((def) => def.kind)
  );
  return {
    label,
    records: parsed.records as unknown as Record<string, readonly unknown[]>,
    register: loaded.register,
    claimKinds,
    sourceRequiredKinds: loaded.engine.envelope.requiredSourceKinds,
    cutoff: loaded.engine.time.cutoff
  };
}

function liveCorpusRuleSpec(): RuleContextSpec {
  const records = LIVE.records;
  const nonClaim = new Set(['source', 'questions', 'hypotheses', 'verifications', 'roles', 'groups']);
  const claimKinds = new Set(
    Object.keys(records).filter(
      (kind) =>
        !nonClaim.has(kind) &&
        (records[kind] ?? []).some(
          (record) =>
            record !== null &&
            typeof record === 'object' &&
            typeof (record as Record<string, unknown>).confidence === 'string'
        )
    )
  );
  return {
    label: `live deeptunisia corpus (${liveRecordCount()} records)`,
    records,
    claimKinds,
    sourceRequiredKinds: claimKinds,
    cutoff: Date.UTC(2026, 11, 13)
  };
}

async function ruleCases(): Promise<ParityCase[]> {
  const cases: ParityCase[] = [];

  // -- alignment verdict aggregation ---------------------------------------
  const verdictCombos: AlignmentVerdict[][] = [
    [],
    ['supported'],
    ['supported', 'supported'],
    ['partly'],
    ['supported', 'partly'],
    ['unreadable', 'unreadable'],
    ['unreadable', 'not-stated'],
    ['not-stated', 'not-stated'],
    ['contradicted', 'supported', 'partly'],
    ['unreadable', 'contradicted']
  ];
  for (const verdicts of verdictCombos) {
    const slots = verdicts.map((verdict) => ({ verdict }));
    cases.push({
      label: `derive_record_verdict ${verdicts.join(',') || 'empty'}`,
      request: { op: 'derive_record_verdict', slots },
      expect: () => deriveRecordVerdict(slots)
    });
  }

  // -- alignment span checks -----------------------------------------------
  const encoder = new TextEncoder();
  const asciiCapture = 'The minister resigned at noon.';
  const asciiBytes = encoder.encode(asciiCapture);
  const asciiStart = encoder.encode('The minister ').length;
  const asciiEnd = asciiStart + encoder.encode('resigned').length;
  const frenchCapture = 'Le café est fermé. مدينة';
  const frenchBytes = encoder.encode(frenchCapture);
  const frenchStart = encoder.encode('Le ').length;
  const frenchEnd = frenchStart + encoder.encode('café').length;
  const arabicQuote = 'مدينة';
  const spanCases: Array<{ label: string; line: CheckableAlignmentLine; bytes: Uint8Array }> = [
    {
      label: 'ascii exact range',
      line: { slots: [{ slot: 'verb', span: { quote: 'resigned', startByte: asciiStart, endByte: asciiEnd } }] },
      bytes: asciiBytes
    },
    {
      label: 'utf8 multibyte exact range',
      line: { slots: [{ slot: 'drink', span: { quote: 'café', startByte: frenchStart, endByte: frenchEnd } }] },
      bytes: frenchBytes
    },
    {
      label: 'utf8 arabic omitted range search',
      line: { slots: [{ slot: 'city', span: { quote: arabicQuote } }] },
      bytes: frenchBytes
    },
    {
      label: 'single character edit is mismatch',
      line: {
        slots: [{ slot: 'verb', span: { quote: 'resigned!', startByte: asciiStart, endByte: asciiEnd } }]
      },
      bytes: asciiBytes
    },
    {
      label: 'omitted range found',
      line: { slots: [{ slot: 'verb', span: { quote: 'noon' } }] },
      bytes: asciiBytes
    },
    {
      label: 'omitted range not found',
      line: { slots: [{ slot: 'verb', span: { quote: 'appointed' } }] },
      bytes: asciiBytes
    },
    {
      label: 'invalid range negative start',
      line: { slots: [{ slot: 'verb', span: { quote: 'noon', startByte: -1, endByte: 2 } }] },
      bytes: asciiBytes
    },
    {
      label: 'invalid range fractional start',
      line: { slots: [{ slot: 'verb', span: { quote: 'noon', startByte: 1.5, endByte: 3 } }] },
      bytes: asciiBytes
    },
    {
      label: 'invalid range missing end',
      line: { slots: [{ slot: 'verb', span: { quote: 'noon', startByte: 1 } }] },
      bytes: asciiBytes
    },
    {
      label: 'out of bounds range',
      line: {
        slots: [
          {
            slot: 'verb',
            span: { quote: 'noon', startByte: asciiBytes.length - 2, endByte: asciiBytes.length + 5 }
          }
        ]
      },
      bytes: asciiBytes
    },
    {
      label: 'empty quote',
      line: { slots: [{ slot: 'claim', span: { quote: '', startByte: 0, endByte: 0 } }] },
      bytes: asciiBytes
    },
    {
      label: 'spanless slot skipped and issue order kept',
      line: {
        slots: [
          { slot: 'skip' },
          { slot: 'one', span: { quote: 'resigned' } },
          { slot: 'two', span: { quote: 'absent' } },
          { slot: 'three', span: { quote: '' } }
        ]
      },
      bytes: asciiBytes
    }
  ];
  for (const entry of spanCases) {
    cases.push({
      label: `check_alignment_span ${entry.label}`,
      request: {
        op: 'check_alignment_span',
        alignment: entry.line,
        captureHex: Buffer.from(entry.bytes).toString('hex')
      },
      expect: () => checkAlignmentSpan(entry.line, entry.bytes)
    });
  }

  for (const spec of kernelRuleFixtures()) addRuleCase(cases, spec);
  addRuleCase(cases, await exampleRuleSpec('examples/ruritania', 'ruritania parsed corpus'));
  addRuleCase(cases, await exampleRuleSpec('examples/deepslop', 'deepslop parsed corpus'));
  if (LIVE.present) {
    const corpus = liveCorpusRuleSpec();
    console.log(
      `  · live deeptunisia rules: ${liveRecordCount()} records across ${Object.keys(LIVE.records).length} kinds, ${corpus.claimKinds.size} claim kinds`
    );
    addRuleCase(cases, corpus);
  } else {
    console.log('  · live deeptunisia corpus not present; skipping rules corpus case');
  }
  return cases;
}

// ---------------------------------------------------------------------------
// Pipeline (resolve_batch)
// ---------------------------------------------------------------------------

interface PipelineSpec {
  readonly label: string;
  readonly time: TimeParameters;
  readonly engine: Engine;
  readonly raw: Readonly<Record<string, readonly unknown[]>>;
  readonly register?: ExceptionRegister;
}

function sourceInputsOf(raw: Readonly<Record<string, readonly unknown[]>>): Array<{ id: string; date: string }> {
  const out: Array<{ id: string; date: string }> = [];
  for (const record of raw.source ?? []) {
    if (record === null || typeof record !== 'object') continue;
    const row = record as Record<string, unknown>;
    if (typeof row.id === 'string' && typeof row.date === 'string') {
      out.push({ id: row.id, date: row.date });
    }
  }
  return out;
}

function evidenceInputOf(row: Record<string, unknown>): unknown[] | undefined {
  if (!Array.isArray(row.evidence)) return undefined;
  const out: unknown[] = [];
  for (const entry of row.evidence) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      out.push({});
      continue;
    }
    const record = entry as Record<string, unknown>;
    const lineage = record.lineage;
    if (lineage === undefined || lineage === null) {
      out.push({});
      continue;
    }
    if (!Array.isArray(lineage)) {
      out.push({});
      continue;
    }
    const steps: Array<Record<string, unknown>> = [];
    for (const step of lineage) {
      if (step === null || typeof step !== 'object' || Array.isArray(step)) continue;
      const stepRecord = step as Record<string, unknown>;
      if (typeof stepRecord.publisher !== 'string') continue;
      steps.push({
        publisher: stepRecord.publisher,
        ...(typeof stepRecord.url === 'string' ? { url: stepRecord.url } : {})
      });
    }
    out.push({ lineage: steps });
  }
  return out;
}

function claimInputsOf(
  engine: Engine,
  raw: Readonly<Record<string, readonly unknown[]>>
): Array<{
  kind: string;
  id: string;
  confidence?: ConfidenceValue;
  verification?: VerificationValue;
  basis?: BasisValue;
  evidence?: unknown[];
}> {
  const out: Array<{
    kind: string;
    id: string;
    confidence?: ConfidenceValue;
    verification?: VerificationValue;
    basis?: BasisValue;
    evidence?: unknown[];
  }> = [];
  const confidences = new Set<string>(CONFIDENCES);
  const verifications = new Set<string>(VERIFICATIONS);
  const bases = new Set<string>(BASES);
  for (const [kind, list] of Object.entries(raw)) {
    if (!engine.kinds.get(kind)?.bearsClaims) continue;
    for (const record of list) {
      if (record === null || typeof record !== 'object') continue;
      const row = record as Record<string, unknown>;
      if (typeof row.id !== 'string') continue;
      const confidence = row.confidence;
      const verification = row.verification;
      // Mirror the engine's batch input. Lineage still contributes origins
      // when the record lacks the pair needed to derive a basis.
      const basis = typeof row.basis === 'string' && bases.has(row.basis) ? (row.basis as BasisValue) : undefined;
      const evidence = evidenceInputOf(row);
      out.push({
        kind,
        id: row.id,
        confidence: typeof confidence === 'string' && confidences.has(confidence)
          ? (confidence as ConfidenceValue) : undefined,
        verification: typeof verification === 'string' && verifications.has(verification)
          ? (verification as VerificationValue) : undefined,
        ...(basis === undefined ? {} : { basis }),
        ...(evidence === undefined ? {} : { evidence })
      });
    }
  }
  return out;
}

function datedInputsOf(
  engine: Engine,
  raw: Readonly<Record<string, readonly unknown[]>>
): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const def of engine.kinds.values()) {
    const dated = def.dated;
    if (dated === undefined) continue;
    for (const record of raw[def.kind] ?? []) {
      if (record === null || typeof record !== 'object') continue;
      const row = record as Record<string, unknown>;
      const spec = dated.spec(row);
      const id = typeof row.id === 'string' ? row.id : '';
      const sources = Array.isArray(row.sources)
        ? row.sources.filter((source): source is string => typeof source === 'string')
        : [];
      out.push({
        kind: def.kind,
        id,
        start: spec.start ?? null,
        end: spec.end ?? null,
        allowEnvelopeTrim: dated.allowEnvelopeTrim ? dated.allowEnvelopeTrim(row) : false,
        settled: dated.settled,
        sources
      });
    }
  }
  return out;
}

function resolveExpectation(spec: PipelineSpec): Record<string, unknown> {
  const resolved: ResolvedDataset = spec.engine.resolve(
    spec.raw as unknown as ParsedDataset,
    spec.register
  );
  return {
    intervals: Object.fromEntries(resolved.intervals),
    basis: Object.fromEntries(resolved.basis),
    independentOrigins: Object.fromEntries(resolved.independentOrigins),
    exceptions: convertedWire(resolved.exceptions),
    findings: resolved.findings
  };
}

function addPipelineCase(cases: ParityCase[], spec: PipelineSpec): void {
  cases.push({
    label: `resolve_batch ${spec.label}`,
    request: {
      op: 'resolve_batch',
      input: {
        time: spec.time,
        sources: sourceInputsOf(spec.raw),
        claims: claimInputsOf(spec.engine, spec.raw),
        dated: datedInputsOf(spec.engine, spec.raw),
        ...(spec.register === undefined ? {} : { register: registerWireOf(spec.register) })
      }
    },
    expect: () => resolveExpectation(spec)
  });
}

const LIVE_TIME: TimeParameters = {
  floor: '1956-03-20',
  cutoff: '2026-12-13',
  beforeWindowYears: 8,
  approxSlackDays: { year: 365, month: 92 }
};

const CORPUS_CLAIM_KINDS = [
  'people',
  'positions',
  'relationships',
  'institutions',
  'events',
  'agreements',
  'companies',
  'contracts',
  'licences',
  'declarations',
  'education',
  'places',
  'regions',
  'vacancies',
  'world-claims',
  'eras'
] as const;

const CORPUS_DATED_FIELDS: Readonly<Record<string, { start: readonly string[]; end?: readonly string[] }>> = {
  people: { start: ['birth'], end: ['death'] },
  positions: { start: ['start'], end: ['end'] },
  relationships: { start: ['start'], end: ['end'] },
  institutions: { start: ['active', 'start'], end: ['active', 'end'] },
  agreements: { start: ['signed'], end: ['in_force'] },
  companies: { start: ['founded'] },
  contracts: { start: ['start'], end: ['end'] },
  declarations: { start: ['date'] },
  education: { start: ['start'], end: ['end'] },
  eras: { start: ['start'], end: ['end'] },
  events: { start: ['date'] },
  licences: { start: ['grant'] },
  vacancies: { start: ['start'], end: ['end'] }
};

function fieldOf(record: Record<string, unknown>, path: readonly string[]): string | undefined {
  let value: unknown = record;
  for (const key of path) {
    if (value === null || typeof value !== 'object') return undefined;
    value = (value as Record<string, unknown>)[key];
  }
  return typeof value === 'string' ? value : undefined;
}

const CORPUS_ENGINE: Engine = createEngine({
  name: 'Live deeptunisia corpus',
  time: LIVE_TIME,
  sourceLanguages: ['ar', 'fr', 'en'],
  translatedLocales: [],
  atlas: { include: false },
  extraKinds: Object.keys(CORPUS_DATED_FIELDS).map((kind): KindDefinition => {
    const fields = CORPUS_DATED_FIELDS[kind] as { start: readonly string[]; end?: readonly string[] };
    return {
      kind,
      file: `${kind}.yaml`,
      schema: z.object({}).passthrough(),
      bearsClaims: (CORPUS_CLAIM_KINDS as readonly string[]).includes(kind),
      layer: 'deployment',
      dated: {
        spec(record: Record<string, unknown>) {
          return {
            start: fieldOf(record, fields.start),
            end: fields.end === undefined ? undefined : fieldOf(record, fields.end)
          };
        },
        settled: true
      }
    };
  })
});

function smallPipelineEngine(): Engine {
  return createEngine({
    ...ruritania,
    atlas: { include: false },
    extraKinds: [
      {
        kind: 'dated-widget',
        file: 'dated-widgets.yaml',
        schema: z.object({}).passthrough(),
        bearsClaims: false,
        layer: 'deployment',
        dated: {
          spec(record: Record<string, unknown>) {
            return {
              start: typeof record.start === 'string' ? record.start : undefined,
              end: typeof record.end === 'string' ? record.end : undefined
            };
          },
          settled: true
        }
      }
    ]
  });
}

async function pipelineCases(): Promise<ParityCase[]> {
  const cases: ParityCase[] = [];

  for (const [dir, label] of [
    ['examples/ruritania', 'ruritania'],
    ['examples/deepslop', 'deepslop']
  ] as const) {
    const loaded = await loadDeployment(join(ROOT, dir));
    addPipelineCase(cases, {
      label,
      time: loaded.engine.deployment.time,
      engine: loaded.engine,
      raw: loaded.raw,
      register: loaded.register
    });
  }

  if (LIVE.present) {
    const datedCount = datedInputsOf(CORPUS_ENGINE, LIVE.records).length;
    const claimCount = claimInputsOf(CORPUS_ENGINE, LIVE.records).length;
    console.log(
      `  · live deeptunisia pipeline: ${liveRecordCount()} records, ${datedCount} dated projections, ${claimCount} claim inputs`
    );
    addPipelineCase(cases, {
      label: `live deeptunisia corpus (${liveRecordCount()} records)`,
      time: LIVE_TIME,
      engine: CORPUS_ENGINE,
      raw: LIVE.records
    });
  } else {
    console.log('  · live deeptunisia corpus not present; skipping pipeline corpus case');
  }

  const small = smallPipelineEngine();
  const smallRaw: Record<string, unknown[]> = {
    source: [
      { id: 's-old', date: '2020-01-01' },
      { id: 's-new', date: '2026-05-01' },
      { id: 's-undated' }
    ],
    'dated-widget': [
      { id: 'd-v15', start: 'junk' },
      { id: 'd-ongoing-old', start: '2020-01-01', end: 'ongoing', sources: ['s-old'] },
      { id: 'd-ongoing-new', start: '2020-01-01', end: 'ongoing', sources: ['s-new'] },
      { id: 'd-clamp', start: '2020-01-01', end: '2030-01-01' },
      { id: 'd-clamp', start: '2020-01-01', end: '2031-01-01' },
      { start: '2020-01-01', end: '2021-01-01' }
    ]
  };
  addPipelineCase(cases, {
    label: 'synthetic V15, V22, clamp and duplicate keys',
    time: ruritania.time,
    engine: small,
    raw: smallRaw
  });

  const wireRepublishedEngine = createEngine({
    ...ruritania,
    atlas: { include: false },
    extraKinds: [
      {
        kind: 'wire-claim',
        file: 'wire-claims.yaml',
        schema: z.object({}).passthrough(),
        bearsClaims: true,
        layer: 'deployment'
      }
    ]
  });
  const wireRepublishedRaw: Record<string, unknown[]> = {
    source: [{ id: 's-wire', date: '2026-05-01' }],
    'wire-claim': [
      {
        id: 'wc-without-verification',
        confidence: 'B',
        sources: ['s-wire'],
        evidence: [{ lineage: [{ publisher: 'Wire News Service' }] }]
      },
      {
        id: 'wc-wire',
        confidence: 'B',
        verification: 'unflagged',
        sources: ['s-wire'],
        evidence: [
          { lineage: [{ publisher: 'Wire News Service', url: 'https://wire.example/story' }] },
          { lineage: [{ publisher: 'wire news service', url: 'https://wire.example/other' }] },
          { lineage: [{ publisher: 'Wire News Service', url: 'https://WWW.Wire.Example/third' }] }
        ]
      }
    ]
  };
  addPipelineCase(cases, {
    label: 'wire-republished claim resolves to one independent origin',
    time: ruritania.time,
    engine: wireRepublishedEngine,
    raw: wireRepublishedRaw
  });

  const badTime: TimeParameters = {
    floor: '1900-01-01',
    cutoff: '2026-06-01',
    beforeWindowYears: 0,
    approxSlackDays: { year: 365, month: 92 }
  };
  cases.push({
    label: 'resolve_batch rejects invalid time parameters',
    request: {
      op: 'resolve_batch',
      input: { time: badTime, sources: [], claims: [], dated: [] }
    },
    expect: () => {
      const engine = createEngine({ ...ruritania, time: badTime });
      return engine.resolve({});
    }
  });

  return cases;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

const SUITE_BUILDERS: Record<SuiteName, () => ParityCase[] | Promise<ParityCase[]>> = {
  basis: basisCases,
  time: timeCases,
  exceptions: exceptionCases,
  canonical: canonicalCases,
  encoding: encodingCases,
  origins: originCases,
  review: reviewCases,
  envelope: envelopeCases,
  evidence: evidenceCases,
  kinds: kernelKindCases,
  rules: ruleCases,
  pipeline: pipelineCases
};

function parseArgs(argv: readonly string[]): { smoke: boolean; only: SuiteName[] } {
  const smoke = argv.includes('--smoke');
  const onlyIndex = argv.indexOf('--only');
  let only: SuiteName[] = [...SUITE_NAMES];
  if (onlyIndex >= 0) {
    const raw = argv[onlyIndex + 1];
    if (raw === undefined || raw.startsWith('--')) {
      console.error('rust-parity: --only requires a comma-separated suite list');
      process.exit(2);
    }
    const requested = raw.split(',').map((name) => name.trim()).filter((name) => name !== '');
    const unknown = requested.filter((name) => !(SUITE_NAMES as readonly string[]).includes(name));
    if (unknown.length > 0) {
      console.error(`rust-parity: unknown suite(s): ${unknown.join(', ')}`);
      console.error(`  known suites: ${SUITE_NAMES.join(', ')}`);
      process.exit(2);
    }
    only = requested as SuiteName[];
  }
  return { smoke, only };
}

async function main(): Promise<number> {
  const { smoke, only } = parseArgs(process.argv.slice(2));

  console.log('rust-parity: differential TS-vs-Rust kernel harness');
  console.log(`  repo: ${ROOT}`);

  const runner = new ParityRunner(ROOT);
  const results: SuiteResult[] = [];
  try {
    if (smoke) {
      const [response] = await runner.call([{ op: 'ping' }]);
      if (!response || !response.ok || response.value !== 'pong') {
        console.error(`  ✗ ping: ${JSON.stringify(response)}`);
        return 1;
      }
      console.log('  ✓ ping -> pong');
      return 0;
    }

    for (const name of only) {
      const started = Date.now();
      const cases = await SUITE_BUILDERS[name]();
      const result = await runSuite(runner, name, cases);
      results.push(result);
      const status = result.failed === 0 ? 'ok' : `${result.failed} DIFF${result.failed === 1 ? '' : 'S'}`;
      console.log(
        `  ${name.padEnd(11)} ${String(result.cases).padStart(6)} cases  ${String(result.passed).padStart(6)} pass  ${String(result.failed).padStart(4)} diff  ${status}  ${((Date.now() - started) / 1000).toFixed(1)}s`
      );
    }
  } finally {
    await runner.close().catch((error: unknown) => {
      console.error(`  ✗ parity_runner shutdown: ${error instanceof Error ? error.message : String(error)}`);
    });
  }

  const totalCases = results.reduce((sum, result) => sum + result.cases, 0);
  const totalPassed = results.reduce((sum, result) => sum + result.passed, 0);
  const totalFailed = results.reduce((sum, result) => sum + result.failed, 0);

  console.log('');
  console.log(`  ${'suite'.padEnd(12)}${'cases'.padStart(8)}${'pass'.padStart(8)}${'diff'.padStart(8)}${'time'.padStart(9)}`);
  console.log(`  ${'-'.repeat(45)}`);
  for (const result of results) {
    console.log(
      `  ${result.name.padEnd(12)}${String(result.cases).padStart(8)}${String(result.passed).padStart(8)}${String(result.failed).padStart(8)}${`${(result.millis / 1000).toFixed(1)}s`.padStart(9)}`
    );
  }
  console.log(`  ${'-'.repeat(45)}`);
  console.log(
    `  ${'TOTAL'.padEnd(12)}${String(totalCases).padStart(8)}${String(totalPassed).padStart(8)}${String(totalFailed).padStart(8)}`
  );

  if (totalFailed > 0) {
    console.error(`\nrust-parity: ${totalFailed} diff(s) across ${results.length} suite(s)\n`);
    return 1;
  }
  console.log(`\nrust-parity: ${totalCases} cases, 0 diffs across ${results.length} suite(s)\n`);
  return 0;
}

process.exitCode = await main();
