/**
 * test/rust-torture.ts: Hardcore Adversarial Torture & 4-Way Cross-Runtime
 * Oracle Suite.
 *
 * Four suites push the four kernel runtimes to their limits:
 *
 *   1. Epistemic red-team: whitespace/Unicode bypasses, exception deadlines,
 *      V33 impersonation, V25/V26/V27 escalation, V29 archive spoofing,
 *      encoding/origins attacks, and hostile YAML 1.2 / DoS inputs.
 *   2. 4-way bit-identical oracle: TypeScript reference, native N-API, WASM
 *      and the standalone Rust CLI over synthetic, example and live datasets.
 *   3. 50,000-number ECMAScript float fuzzer plus UTF-16 key ordering,
 *      control-character and cp1252-mojibake torture.
 *   4. 100,000-record scale, throughput and memory stress benchmark.
 *
 * The TypeScript reference is imported with `DEEPEPISTEME_KERNEL_MODE=ts` set
 * first, so `src/kernel/*.ts` never delegates to a Rust backend. N-API, WASM
 * and the CLI are driven directly, not through the bridge.
 *
 * Usage:
 *   npx tsx test/rust-torture.ts
 *
 * Exit code 0 only when no diff, no crash, no hang and no real security
 * bypass is found. Every failure records an exact reproduction payload.
 */

import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';

// ---------------------------------------------------------------------------
// Runtime selection and imports
// ---------------------------------------------------------------------------

// Must happen before any `src/kernel` module is imported: bridge.ts reads the
// mode once at module load. Static imports above are Node/yaml/zod only.
process.env.DEEPEPISTEME_KERNEL_MODE = 'ts';
delete process.env.DEEPEPISTEME_FORCE_WASM;
delete process.env.DEEPEPISTEME_NATIVE_PATH;

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CLI = join(ROOT, 'target', 'release', 'deepepisteme-kernel');
const DTN_ROOT = process.env.DEEPEPISTEME_CORPUS_DIR ?? '';
const DTN_DATA = DTN_ROOT ? join(DTN_ROOT, 'data') : '';
const DTN_DATASET = DTN_ROOT ? join(DTN_ROOT, 'static', 'dataset.json') : '';
const DAY = 86_400_000;
const DROP_PATHS = [
  'people[].timeline',
  'institutions[].timeline',
  'meta.shippedKB',
  'meta.datasetKB'
];

const WORK_DIR = join(
  tmpdir(),
  `deepepisteme-torture-${process.pid}-${randomBytes(4).toString('hex')}`
);
mkdirSync(WORK_DIR, { recursive: true });

function clip(text: string, max = 1600): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

function errorText(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  return String(error);
}

function jsonSummary(value: unknown, max = 1600): string {
  try {
    const text = JSON.stringify(value);
    if (typeof text === 'string') return clip(text, max);
  } catch {
    // fall through
  }
  return clip(String(value), max);
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

interface Failure {
  label: string;
  detail: string;
}

class Suite {
  readonly started = performance.now();
  cases = 0;
  diffs = 0;
  readonly failures: Failure[] = [];
  readonly notes: string[] = [];
  readonly findings: string[] = [];
  finishedAt: number | null = null;
  readonly metrics: Record<string, number | string> = {};

  constructor(readonly name: string) {}

  check(condition: boolean, label: string, detail = ''): boolean {
    this.cases++;
    if (condition) return true;
    this.diffs++;
    if (this.failures.length < 25) {
      this.failures.push({ label, detail: clip(detail, 2400) });
    }
    return false;
  }

  equal(label: string, actual: unknown, expected: unknown, detail = ''): boolean {
    const ok = isDeepStrictEqual(actual, expected);
    return this.check(
      ok,
      label,
      ok ? '' : `${detail}\nactual=${jsonSummary(actual)}\nexpected=${jsonSummary(expected)}`
    );
  }

  note(text: string): void {
    this.notes.push(text);
  }

  finding(text: string): void {
    this.findings.push(text);
  }

  stop(): void {
    if (this.finishedAt === null) this.finishedAt = performance.now();
  }

  metric(name: string, value: number | string): void {
    this.metrics[name] = value;
  }

  seconds(): number {
    return ((this.finishedAt ?? performance.now()) - this.started) / 1000;
  }
}

const SUITES: Suite[] = [];

function unwrap<T>(label: string, fn: () => T): T {
  const value = fn();
  // N-API failures in this addon arrive as a returned Error object, not a
  // throw. Treat both channels as rejection but never let an Error masquerade
  // as a successful kernel value.
  if (value instanceof Error) throw new Error(`${label}: ${value.message}`);
  return value;
}

function attempt(suite: Suite, label: string, fn: () => void): void {
  try {
    fn();
  } catch (error) {
    suite.check(false, `${label} threw`, errorText(error));
  }
}

const requireHere = createRequire(import.meta.url);

function nativeFileName(): string {
  const suffix =
    process.platform === 'linux' ? '-gnu' : process.platform === 'win32' ? '-msvc' : '';
  return `deepepisteme-kernel.${process.platform}-${process.arch}${suffix}.node`;
}

function loadNative(): Record<string, (...args: any[]) => any> {
  const path = join(ROOT, 'dist', 'native', nativeFileName());
  if (!existsSync(path)) throw new Error(`native addon missing: ${path}`);
  return requireHere(path) as Record<string, (...args: any[]) => any>;
}

function loadWasm(): Record<string, (...args: any[]) => any> {
  const path = join(ROOT, 'dist', 'wasm', 'deepepisteme_wasm.js');
  if (!existsSync(path)) throw new Error(`WASM build missing: ${path}`);
  const localRequire = createRequire(path);
  let mod: unknown;
  try {
    mod = localRequire(path) as unknown;
  } catch {
    // The package is `type: module`; evaluate the wasm-bindgen CJS bundle
    // exactly as src/kernel/bridge.ts does.
    const code = readFileSync(path, 'utf8');
    const moduleObject: { exports: Record<string, unknown> } = { exports: {} };
    const factory = new Function(
      'exports',
      'require',
      'module',
      '__filename',
      '__dirname',
      code
    ) as unknown as (
      exportsObject: Record<string, unknown>,
      requireFn: typeof localRequire,
      moduleObjectArg: { exports: Record<string, unknown> },
      filename: string,
      dirnameValue: string
    ) => void;
    factory(moduleObject.exports, localRequire, moduleObject, path, dirname(path));
    mod = moduleObject.exports;
  }
  const kernel = mod as Record<string, (...args: any[]) => any>;
  if (typeof kernel.kernel_version !== 'function') throw new Error('WASM kernel has no kernel_version');
  return kernel;
}

function ensureCli(): void {
  if (existsSync(CLI)) return;
  console.log(`building standalone CLI at ${CLI} …`);
  const env = { ...process.env, PATH: `${join(homedir(), '.cargo', 'bin')}:${process.env.PATH ?? ''}` };
  const built = spawnSync('cargo', ['build', '--release', '-p', 'deepepisteme-cli'], {
    cwd: ROOT,
    env,
    encoding: 'utf8',
    timeout: 600_000
  });
  if (built.status !== 0 || !existsSync(CLI)) {
    throw new Error(`cannot build CLI: ${built.stdout}\n${built.stderr}`);
  }
}

ensureCli();

const NAPI = loadNative();
const WASM = loadWasm();

interface CliResult {
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

function runCli(args: readonly string[], options: { binary?: string; maxBuffer?: number; timeout?: number } = {}): CliResult {
  const result = spawnSync(options.binary ?? CLI, args, {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: options.maxBuffer ?? 256 * 1024 * 1024,
    timeout: options.timeout ?? 180_000
  });
  return {
    status: result.status,
    signal: result.signal,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? ''
  };
}

async function measureCliPeak(args: readonly string[]): Promise<{
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  peakRssMb: number | null;
  milliseconds: number;
}> {
  const child = spawn(CLI, args, { cwd: ROOT });
  let stdout = '';
  let stderr = '';
  let peakKb = 0;
  const started = performance.now();
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.on('data', (chunk: string) => {
    stderr += chunk;
  });
  const sample = (): void => {
    if (child.pid === undefined) return;
    try {
      const status = readFileSync(`/proc/${child.pid}/status`, 'utf8');
      const match = status.match(/^VmHWM:\s*(\d+) kB$/m);
      if (match) peakKb = Math.max(peakKb, Number(match[1]));
    } catch {
      // process already exited or /proc unavailable
    }
  };
  const timer = setInterval(sample, 20);
  sample();
  const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once('error', () => resolve({ code: null, signal: null }));
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
  clearInterval(timer);
  return {
    status: result.code,
    signal: result.signal,
    stdout,
    stderr,
    peakRssMb: peakKb > 0 ? Math.round(peakKb / 1024) : null,
    milliseconds: performance.now() - started
  };
}

function cliHash(file: string, drops: readonly string[] = [], binary?: string): string {
  const args = ['canonical-hash', file];
  for (const drop of drops) args.push('--drop', drop);
  const result = runCli(args, { binary });
  if (result.status !== 0) {
    throw new Error(`canonical-hash failed (${result.status}): ${result.stderr}`);
  }
  return result.stdout.trim();
}

function cliProject(file: string, drops: readonly string[] = []): string {
  const args = ['canonical-project', file];
  for (const drop of drops) args.push('--drop', drop);
  const result = runCli(args);
  if (result.status !== 0) {
    throw new Error(`canonical-project failed (${result.status}): ${result.stderr}`);
  }
  return result.stdout;
}

function cliEncoding(file: string): Array<{ file: string; detail: string }> {
  const result = runCli(['encoding-check', file, '--json']);
  if (result.status !== 0 && result.status !== 1) {
    throw new Error(`encoding-check failed (${result.status}): ${result.stderr}`);
  }
  return JSON.parse(result.stdout) as Array<{ file: string; detail: string }>;
}

// ---------------------------------------------------------------------------
// TypeScript reference (loaded after DEEPEPISTEME_KERNEL_MODE=ts)
// ---------------------------------------------------------------------------

const TS = {
  canonical: await import('../src/kernel/canonical.ts'),
  encoding: await import('../src/kernel/encoding.ts'),
  exceptions: await import('../src/kernel/exceptions.ts'),
  envelope: await import('../src/kernel/envelope.ts'),
  basis: await import('../src/kernel/basis.ts'),
  origins: await import('../src/kernel/origins.ts'),
  review: await import('../src/kernel/review.ts'),
  kinds: await import('../src/kernel/kinds.ts'),
  rules: await import('../src/kernel/rules.ts'),
  time: await import('../src/kernel/time.ts'),
  engine: await import('../src/engine.ts'),
  ruritania: (await import('../examples/ruritania/deployment.ts')).ruritania,
  loader: await import('../src/ops/loader.ts')
};

// ---------------------------------------------------------------------------
// Small shared helpers
// ---------------------------------------------------------------------------

function endOfDayMs(value: string): number {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return Number.NaN;
  const [y, m, d] = value.split('-').map(Number);
  const t = Date.UTC(y, m - 1, d, 23, 59, 59, 999);
  const back = new Date(t);
  return back.getUTCFullYear() === y && back.getUTCMonth() === m - 1 && back.getUTCDate() === d
    ? t
    : Number.NaN;
}

function normalizedEncoding(value: unknown): { found: boolean; detail?: string } {
  const record = value as { found?: unknown; detail?: unknown } | null;
  if (record === null || typeof record !== 'object' || typeof record.found !== 'boolean') {
    throw new Error(`not an encoding result: ${jsonSummary(value)}`);
  }
  return typeof record.detail === 'string'
    ? { found: record.found, detail: record.detail }
    : { found: record.found };
}

function wireConverted(converted: {
  emptySources: ReadonlySet<string>;
  basisOverrides: ReadonlySet<string>;
  gradeAPrimary: ReadonlySet<string>;
  expired: readonly unknown[];
}): Record<string, unknown> {
  return {
    emptySources: [...converted.emptySources].sort(),
    basisOverrides: [...converted.basisOverrides].sort(),
    gradeAPrimary: [...converted.gradeAPrimary].sort(),
    expired: converted.expired.map((entry) => ({ ...(entry as Record<string, unknown>) }))
  };
}

function normalizedConverted(converted: {
  emptySources: ReadonlySet<string>;
  basisOverrides: ReadonlySet<string>;
  gradeAPrimary: ReadonlySet<string>;
  expired: readonly unknown[];
}): Record<string, unknown> {
  return wireConverted(converted);
}

function tsConvert(register: unknown, cutoff: number): ReturnType<typeof TS.exceptions.convertRegister> {
  return TS.exceptions.convertRegister(
    register as Parameters<typeof TS.exceptions.convertRegister>[0],
    cutoff
  );
}

function napiConvert(registerWire: unknown, cutoff: number): Record<string, unknown> {
  const text = registerWire === undefined ? null : JSON.stringify(registerWire);
  return JSON.parse(
    unwrap('napi convertRegister', () => NAPI.convertRegisterJson(text, cutoff))
  ) as Record<string, unknown>;
}

function wasmConvert(registerWire: unknown, cutoff: number): Record<string, unknown> {
  const text = registerWire === undefined ? null : JSON.stringify(registerWire);
  return JSON.parse(
    unwrap('wasm convertRegister', () => WASM.convert_register_json(text, cutoff))
  ) as Record<string, unknown>;
}

const ENVELOPE_SHAPE = z.object({
  id: z.string().optional(),
  confidence: z.enum(['A', 'B', 'C', 'D']).optional(),
  verification: z.enum(['unflagged', 'verified', 'needs-primary-source', 'disputed']).optional(),
  basis: z.enum(['documented', 'reported', 'inferred', 'unsubstantiated']).optional(),
  attributed_to: z.string().optional(),
  reasoning: z.string().optional(),
  falsifiable_by: z.string().optional(),
  basis_override_reason: z.string().optional(),
  review: z.unknown().optional(),
  sources: z.array(z.unknown()).optional(),
  source_relation: z.string().optional(),
  independence: z.number().optional()
});

type EnvelopeInput = Record<string, unknown>;

function envelopeRecord(input: EnvelopeInput, id?: string): Record<string, unknown> {
  return { ...input, ...(id === undefined ? {} : { id }) };
}

function envelopeWire(input: EnvelopeInput): Record<string, unknown> {
  return { ...input };
}

function tsEnvelopeIssues(
  kind: string,
  id: string | undefined,
  input: EnvelopeInput,
  exceptions?: ReturnType<typeof TS.exceptions.convertRegister>,
  texts?: Record<string, unknown>
): Array<{ rule: string; path: string[]; message: string }> {
  const schema = TS.envelope.withClaimEnvelope(
    kind,
    ENVELOPE_SHAPE,
    exceptions as Parameters<typeof TS.envelope.withClaimEnvelope>[2],
    texts as Parameters<typeof TS.envelope.withClaimEnvelope>[3]
  );
  const result = schema.safeParse(envelopeRecord(input, id));
  if (result.success) return [];
  return result.error.issues.map((issue) => ({
    rule: TS.envelope.issueRule(issue),
    path: issue.path.map((segment) => String(segment)),
    message: issue.message
  }));
}

function napiEnvelopeIssues(
  kind: string,
  id: string | undefined,
  input: EnvelopeInput,
  exceptionsWire?: unknown,
  textsWire?: unknown
): Array<{ rule: string; path: string[]; message: string }> {
  return JSON.parse(
    unwrap('napi checkClaimEnvelopeJson', () =>
      NAPI.checkClaimEnvelopeJson(
        kind,
        id ?? null,
        JSON.stringify(envelopeWire(input)),
        exceptionsWire === undefined ? null : JSON.stringify(exceptionsWire),
        textsWire === undefined ? null : JSON.stringify(textsWire)
      )
    )
  ) as Array<{ rule: string; path: string[]; message: string }>;
}

function wasmEnvelopeIssues(
  kind: string,
  id: string | undefined,
  input: EnvelopeInput,
  exceptionsWire?: unknown,
  textsWire?: unknown
): Array<{ rule: string; path: string[]; message: string }> {
  return JSON.parse(
    unwrap('wasm check_claim_envelope_json', () =>
      WASM.check_claim_envelope_json(
        kind,
        id ?? null,
        JSON.stringify(envelopeWire(input)),
        exceptionsWire === undefined ? null : JSON.stringify(exceptionsWire),
        textsWire === undefined ? null : JSON.stringify(textsWire)
      )
    )
  ) as Array<{ rule: string; path: string[]; message: string }>;
}

function compareEnvelope(
  suite: Suite,
  label: string,
  kind: string,
  input: EnvelopeInput,
  options: {
    id?: string;
    exceptions?: ReturnType<typeof TS.exceptions.convertRegister>;
    texts?: Record<string, unknown>;
  } = {}
): { ts: Array<{ rule: string; path: string[]; message: string }>; napi: unknown; wasm: unknown } {
  const exceptionsWire =
    options.exceptions === undefined ? undefined : wireConverted(options.exceptions);
  const ts = tsEnvelopeIssues(kind, options.id, input, options.exceptions, options.texts);
  let napi: unknown;
  let wasm: unknown;
  try {
    napi = napiEnvelopeIssues(kind, options.id, input, exceptionsWire, options.texts);
  } catch (error) {
    napi = `THREW ${errorText(error)}`;
  }
  try {
    wasm = wasmEnvelopeIssues(kind, options.id, input, exceptionsWire, options.texts);
  } catch (error) {
    wasm = `THREW ${errorText(error)}`;
  }
  suite.equal(
    `envelope ${label}: NAPI === TS`,
    napi,
    ts,
    `kind=${kind} id=${options.id ?? '(none)'} input=${jsonSummary(input)}`
  );
  suite.equal(
    `envelope ${label}: WASM === TS`,
    wasm,
    ts,
    `kind=${kind} id=${options.id ?? '(none)'} input=${jsonSummary(input)}`
  );
  return { ts, napi, wasm };
}

interface RuleContextWire {
  records: Record<string, unknown[]>;
  exceptions: Record<string, unknown>;
  claimKinds: string[];
  sourceRequiredKinds?: string[];
  verifiedExceptions?: string[];
}

function tsFindingsForRules(context: RuleContextWire): Array<Record<string, unknown>> {
  const converted = {
    emptySources: new Set(context.exceptions.emptySources as string[]),
    basisOverrides: new Set(context.exceptions.basisOverrides as string[]),
    gradeAPrimary: new Set(context.exceptions.gradeAPrimary as string[]),
    expired: context.exceptions.expired as never[]
  };
  const tsContext = {
    records: context.records,
    exceptions: converted,
    claimKinds: new Set(context.claimKinds),
    registries: new Set<string>(),
    ...(context.sourceRequiredKinds === undefined
      ? {}
      : { sourceRequiredKinds: new Set(context.sourceRequiredKinds) }),
    ...(context.verifiedExceptions === undefined
      ? {}
      : { verifiedExceptions: new Set(context.verifiedExceptions) })
  };
  return TS.rules.KERNEL_RULES.flatMap((rule) => rule.run(tsContext as never)) as unknown as Array<
    Record<string, unknown>
  >;
}

function compareRules(
  suite: Suite,
  label: string,
  context: RuleContextWire
): { ts: Array<Record<string, unknown>>; napi: unknown; wasm: unknown } {
  const text = JSON.stringify(context);
  const ts = tsFindingsForRules(context);
  let napi: unknown;
  let wasm: unknown;
  try {
    napi = JSON.parse(unwrap('napi runKernelRulesJson', () => NAPI.runKernelRulesJson(text)));
  } catch (error) {
    napi = `THREW ${errorText(error)}`;
  }
  try {
    wasm = JSON.parse(unwrap('wasm run_kernel_rules_json', () => WASM.run_kernel_rules_json(text)));
  } catch (error) {
    wasm = `THREW ${errorText(error)}`;
  }
  suite.equal(`rules ${label}: NAPI === TS`, napi, ts, `context=${jsonSummary(context, 2400)}`);
  suite.equal(`rules ${label}: WASM === TS`, wasm, ts, `context=${jsonSummary(context, 2400)}`);
  return { ts, napi, wasm };
}

const KERNEL_RULE_IDS = new Set(['V12', 'V25', 'V27', 'V33', 'V26', 'V34', 'V35', 'V36']);

// ---------------------------------------------------------------------------
// Suite 1: epistemic bypass red-team
// ---------------------------------------------------------------------------

async function suiteOne(): Promise<Suite> {
  const suite = new Suite('Suite 1 — epistemic bypass red-team');
  SUITES.push(suite);

  // 1a. nonBlank: whitespace, BOM, zero-width, RTL override, combining marks.
  const blanks = [
    '',
    ' ',
    '\t',
    '\n',
    '\r\n',
    ' \t\r\n ',
    '\u00A0',
    '\u3000',
    '\uFEFF',
    '\u000B\u000C',
    '\u2028\u2029',
    '\u200B',
    '\u200C',
    '\u200D',
    '\u2060',
    '\u202E',
    '\u0301',
    '\u180E',
    'a',
    ' a ',
    '\u200Ba',
    'a\u200B',
    '\uFEFFa',
    'a\uFEFF',
    '\u00A0a\u00A0',
    '😀',
    '\u{1F600}',
    '\u{1F1F9}\u{1F1F3}',
    '\u0000',
    '\u0000a'
  ];
  for (const value of blanks) {
    for (const min of [1, 2, 3]) {
      const expected = value.trim().length >= min;
      const ts = TS.envelope.nonBlank(value, min);
      let napiValue: unknown;
      let wasmValue: unknown;
      try {
        napiValue = unwrap('napi nonBlank', () => NAPI.nonBlank(value, min));
      } catch (error) {
        napiValue = `THREW ${errorText(error)}`;
      }
      try {
        wasmValue = unwrap('wasm non_blank', () => WASM.non_blank(value, min));
      } catch (error) {
        wasmValue = `THREW ${errorText(error)}`;
      }
      suite.equal(
        `nonBlank(${JSON.stringify(value)}, ${min}) TS oracle`,
        ts,
        expected,
        `value=${JSON.stringify(value)}`
      );
      suite.equal(
        `nonBlank(${JSON.stringify(value)}, ${min}) NAPI`,
        napiValue,
        ts,
        `value=${JSON.stringify(value)}`
      );
      suite.equal(
        `nonBlank(${JSON.stringify(value)}, ${min}) WASM`,
        wasmValue,
        ts,
        `value=${JSON.stringify(value)}`
      );
    }
  }

  // 1b. Claim-envelope bypass attempts. Every field is adversarial text.
  const zeroWidth = '\u200B\u200B\u200B\u200B\u200B';
  const bomOnly = '\uFEFF\uFEFF';
  const nbspOnly = '\u00A0\u00A0';
  const envelopeCases: Array<{ label: string; kind: string; input: EnvelopeInput; id?: string }> = [
    {
      label: 'baseline compliant',
      kind: 'person',
      id: 'p-base',
      input: { confidence: 'B', verification: 'unflagged', sources: ['s-1'] }
    },
    {
      label: 'empty sources',
      kind: 'person',
      id: 'p-empty',
      input: { confidence: 'B', verification: 'unflagged', sources: [] }
    },
    {
      label: 'missing sources',
      kind: 'person',
      id: 'p-missing',
      input: { confidence: 'B', verification: 'unflagged' }
    },
    {
      label: 'attribution zero-width',
      kind: 'person',
      id: 'p-zw-attr',
      input: { confidence: 'C', verification: 'unflagged', attributed_to: zeroWidth, sources: ['s-1'] }
    },
    {
      label: 'attribution BOM',
      kind: 'person',
      id: 'p-bom-attr',
      input: { confidence: 'C', verification: 'unflagged', attributed_to: bomOnly, sources: ['s-1'] }
    },
    {
      label: 'attribution NBSP',
      kind: 'person',
      id: 'p-nbsp-attr',
      input: { confidence: 'C', verification: 'unflagged', attributed_to: nbspOnly, sources: ['s-1'] }
    },
    {
      label: 'reasoning zero-width',
      kind: 'person',
      id: 'p-zw-reason',
      input: { confidence: 'B', verification: 'unflagged', sources: ['s-1'], reasoning: zeroWidth }
    },
    {
      label: 'reasoning BOM',
      kind: 'person',
      id: 'p-bom-reason',
      input: { confidence: 'B', verification: 'unflagged', sources: ['s-1'], reasoning: bomOnly }
    },
    {
      label: 'falsifier NBSP',
      kind: 'person',
      id: 'p-nbsp-falsifier',
      input: {
        confidence: 'B',
        verification: 'unflagged',
        sources: ['s-1'],
        reasoning: 'reason',
        falsifiable_by: nbspOnly
      }
    },
    {
      label: 'V27 reason 9 chars',
      kind: 'position',
      id: 'pos-reason-9',
      input: {
        confidence: 'B',
        verification: 'unflagged',
        basis: 'documented',
        sources: ['s-1'],
        review: { by: 'maintainer', date: '2026-01-01', method: 'source-check' },
        reasoning: 'reason',
        falsifiable_by: 'falsifier',
        basis_override_reason: '123456789'
      }
    },
    {
      label: 'V27 reason 10 chars',
      kind: 'position',
      id: 'pos-reason-10',
      input: {
        confidence: 'B',
        verification: 'unflagged',
        basis: 'documented',
        sources: ['s-1'],
        review: { by: 'maintainer', date: '2026-01-01', method: 'source-check' },
        reasoning: 'reason',
        falsifiable_by: 'falsifier',
        basis_override_reason: '1234567890'
      }
    },
    {
      label: 'V27 reason zero-width 10',
      kind: 'position',
      id: 'pos-reason-zw',
      input: {
        confidence: 'B',
        verification: 'unflagged',
        basis: 'documented',
        sources: ['s-1'],
        review: { by: 'maintainer', date: '2026-01-01', method: 'source-check' },
        reasoning: 'reason',
        falsifiable_by: 'falsifier',
        basis_override_reason: '\u200B'.repeat(10)
      }
    },
    {
      label: 'V27 review null',
      kind: 'position',
      id: 'pos-review-null',
      input: { confidence: 'B', verification: 'unflagged', basis: 'documented', sources: ['s-1'], review: null }
    },
    {
      label: 'V27 review false',
      kind: 'position',
      id: 'pos-review-false',
      input: { confidence: 'B', verification: 'unflagged', basis: 'documented', sources: ['s-1'], review: false }
    },
    {
      label: 'V27 review empty array (truthy)',
      kind: 'position',
      id: 'pos-review-array',
      input: { confidence: 'B', verification: 'unflagged', basis: 'documented', sources: ['s-1'], review: [] }
    },
    {
      label: 'V27 inferred without falsifier',
      kind: 'position',
      id: 'pos-inferred-no-falsifier',
      input: {
        confidence: 'B',
        verification: 'unflagged',
        basis: 'inferred',
        sources: ['s-1'],
        review: {},
        reasoning: 'reason',
        basis_override_reason: '1234567890'
      }
    }
  ];

  for (const confidence of ['A', 'B', 'C', 'D'] as const) {
    for (const verification of ['unflagged', 'verified', 'needs-primary-source', 'disputed'] as const) {
      for (const basis of ['documented', 'reported', 'inferred', 'unsubstantiated'] as const) {
        envelopeCases.push({
          label: `override matrix ${confidence}/${verification}/${basis}`,
          kind: 'position',
          id: `pos-m-${confidence}-${verification}-${basis}`,
          input: {
            confidence,
            verification,
            basis,
            attributed_to: 'A named observer',
            sources: ['s-1'],
            review: {},
            reasoning: 'reason',
            falsifiable_by: 'falsifier',
            basis_override_reason: '1234567890'
          }
        });
      }
    }
  }

  const upgradePairs: Array<{
    label: string;
    confidence: 'A' | 'B' | 'C' | 'D';
    verification: 'unflagged' | 'verified' | 'needs-primary-source' | 'disputed';
    basis: 'documented' | 'reported' | 'inferred' | 'unsubstantiated';
    derived: string;
  }> = [
    { label: 'inferred->documented', confidence: 'C', verification: 'needs-primary-source', basis: 'documented', derived: 'inferred' },
    { label: 'reported->documented', confidence: 'B', verification: 'unflagged', basis: 'documented', derived: 'reported' },
    { label: 'unsubstantiated->reported', confidence: 'D', verification: 'unflagged', basis: 'reported', derived: 'unsubstantiated' }
  ];
  for (const pair of upgradePairs) {
    const complete: EnvelopeInput = {
      confidence: pair.confidence,
      verification: pair.verification,
      basis: pair.basis,
      attributed_to: 'A named observer',
      sources: ['s-1'],
      review: {},
      reasoning: 'reason',
      falsifiable_by: 'falsifier',
      basis_override_reason: '1234567890'
    };
    envelopeCases.push({
      label: `V27 complete ${pair.label}`,
      kind: 'position',
      id: `pos-gap-${pair.label}-complete`,
      input: complete
    });
    for (const field of ['review', 'reasoning', 'falsifiable_by', 'sources', 'basis_override_reason'] as const) {
      const input: EnvelopeInput = { ...complete };
      if (field === 'sources') input.sources = [];
      else delete input[field];
      envelopeCases.push({
        label: `V27 missing ${field} on ${pair.label}`,
        kind: 'position',
        id: `pos-gap-${pair.label}-${field}`,
        input
      });
    }
    for (const field of ['reasoning', 'falsifiable_by', 'basis_override_reason'] as const) {
      envelopeCases.push({
        label: `V27 whitespace ${field} on ${pair.label}`,
        kind: 'position',
        id: `pos-gap-${pair.label}-${field}-blank`,
        input: { ...complete, [field]: ' \t\n\u00A0\uFEFF ' }
      });
    }
  }

  const relations = [
    'direct-record',
    'direct-report',
    'corroborated-report',
    'single-report',
    'inference-from-records',
    'circulating-claim'
  ] as const;
  const derivedBasis: Array<{
    basis: string;
    confidence: 'A' | 'B' | 'C' | 'D';
    verification: 'unflagged' | 'verified' | 'needs-primary-source' | 'disputed';
    relation: string;
  }> = [
    { basis: 'documented', confidence: 'A', verification: 'unflagged', relation: 'direct-record' },
    { basis: 'reported', confidence: 'B', verification: 'unflagged', relation: 'direct-report' },
    { basis: 'inferred', confidence: 'C', verification: 'needs-primary-source', relation: 'inference-from-records' },
    { basis: 'unsubstantiated', confidence: 'D', verification: 'unflagged', relation: 'circulating-claim' }
  ];
  for (const derived of derivedBasis) {
    for (const relation of relations) {
      envelopeCases.push({
        label: `V26 ${derived.basis}/${relation}`,
        kind: 'position',
        id: `pos-v26-${derived.basis}-${relation}`,
        input: {
          confidence: derived.confidence,
          verification: derived.verification,
          attributed_to: 'A named observer',
          sources: ['s-1'],
          source_relation: relation,
          independence: 1
        }
      });
      envelopeCases.push({
        label: `V26 ${derived.basis}/${relation} missing independence`,
        kind: 'position',
        id: `pos-v26-missing-${derived.basis}-${relation}`,
        input: {
          confidence: derived.confidence,
          verification: derived.verification,
          attributed_to: 'A named observer',
          sources: ['s-1'],
          source_relation: relation
        }
      });
      envelopeCases.push({
        label: `V26 ${derived.basis}/${relation} independence > sources`,
        kind: 'position',
        id: `pos-v26-exceed-${derived.basis}-${relation}`,
        input: {
          confidence: derived.confidence,
          verification: derived.verification,
          attributed_to: 'A named observer',
          sources: ['s-1'],
          source_relation: relation,
          independence: 2
        }
      });
    }
  }

  for (const item of envelopeCases) {
    compareEnvelope(suite, item.label, item.kind, item.input, { id: item.id });
  }

  // Custom exception texts and live/expired override/no-source escapes.
  const cutoff = Date.UTC(2026, 5, 1);
  const liveRegister = {
    sourceExceptions: new Map([
      ['person:p-live-nosource', { rule: 'no-source', expires: '2027-01-01', reason: 'source in progress' }],
      ['position:pos-live-override', { rule: 'basis-override', expires: '2027-01-01', reason: 'reviewed' }]
    ]),
    basisOverrides: new Map([
      [
        'position:pos-live-override:reported>documented',
        { reason: 'reviewed', source: 's-1', expires: '2027-01-01' }
      ]
    ])
  };
  const expiredRegister = {
    sourceExceptions: new Map([
      ['person:p-expired-nosource', { rule: 'no-source', expires: '2020-01-01', reason: 'long gone' }]
    ]),
    basisOverrides: new Map([
      [
        'position:pos-expired-override:reported>documented',
        { reason: 'old', source: 's-1', expires: '2020-01-01' }
      ]
    ])
  };
  const liveConverted = tsConvert(liveRegister, cutoff);
  const expiredConverted = tsConvert(expiredRegister, cutoff);
  compareEnvelope(suite, 'live no-source exception', 'person', { confidence: 'B', verification: 'unflagged', sources: [] }, {
    id: 'p-live-nosource',
    exceptions: liveConverted
  });
  compareEnvelope(suite, 'neighbour exception does not silence', 'person', { confidence: 'B', verification: 'unflagged', sources: [] }, {
    id: 'p-other',
    exceptions: liveConverted
  });
  compareEnvelope(suite, 'expired no-source fires', 'person', { confidence: 'B', verification: 'unflagged', sources: [] }, {
    id: 'p-expired-nosource',
    exceptions: expiredConverted
  });
  compareEnvelope(
    suite,
    'live basis override silences',
    'position',
    { confidence: 'B', verification: 'unflagged', basis: 'documented', sources: [] },
    { id: 'pos-live-override', exceptions: liveConverted }
  );
  compareEnvelope(
    suite,
    'expired basis override fires',
    'position',
    { confidence: 'B', verification: 'unflagged', basis: 'documented', sources: [] },
    { id: 'pos-expired-override', exceptions: expiredConverted }
  );
  compareEnvelope(
    suite,
    'custom texts and V99 tag',
    'position',
    { confidence: 'B', verification: 'unflagged', basis: 'documented', sources: [] },
    {
      id: 'pos-custom',
      texts: {
        exceptionFile: 'data/source-exceptions.yaml',
        basisOverrideRule: 'V99',
        requiresSources: false
      }
    }
  );

  // 1c. Exception deadline boundary attacks.
  const deadlines = [
    '2026-02-29',
    '2100-02-29',
    '1900-02-29',
    '2000-02-29',
    '2024-02-29',
    '2026-05-31',
    '2026-06-01',
    'not-a-date',
    '2026-6-1',
    '2026-06-01T00:00:00Z',
    ' 2026-06-01',
    '2026-06-01 ',
    '9999-12-31',
    '0000-01-01'
  ];
  for (const deadline of deadlines) {
    const end = endOfDayMs(deadline);
    const cutoffs =
      Number.isNaN(end)
        ? [cutoff]
        : [end - 1, end, end + 1];
    for (const at of cutoffs) {
      const register = {
        sourceExceptions: new Map([
          ['person:p-deadline', { rule: 'no-source', expires: deadline, reason: 'deadline probe' }],
          ['event:e-deadline', { rule: 'grade-a-primary', expires: deadline, reason: 'deadline probe' }],
          ['missing-colon', { rule: 'no-source', expires: deadline, reason: 'bad key' }],
          [':id', { rule: 'no-source', expires: deadline, reason: 'bad key' }],
          ['kind:', { rule: 'no-source', expires: deadline, reason: 'bad key' }]
        ]),
        basisOverrides: new Map([
          [
            'position:pos-deadline:reported>documented',
            { reason: 'deadline probe', source: 's-1', expires: deadline }
          ],
          ['position:no-colon', { reason: 'bad key', source: 's-1', expires: deadline }]
        ])
      };
      const wire = {
        source_exceptions: [...register.sourceExceptions.entries()],
        basis_overrides: [...register.basisOverrides.entries()]
      };
      let tsConverted: ReturnType<typeof tsConvert>;
      try {
        tsConverted = tsConvert(register, at);
      } catch (error) {
        suite.check(false, `convertRegister TS threw for ${deadline} @ ${at}`, errorText(error));
        continue;
      }
      const ts = normalizedConverted(tsConverted);
      let napi: unknown;
      let wasm: unknown;
      try {
        napi = napiConvert(wire, at);
      } catch (error) {
        napi = `THREW ${errorText(error)}`;
      }
      try {
        wasm = wasmConvert(wire, at);
      } catch (error) {
        wasm = `THREW ${errorText(error)}`;
      }
      suite.equal(
        `deadline ${deadline} @ ${at}: NAPI === TS`,
        napi,
        ts,
        `register=${jsonSummary(wire)}`
      );
      suite.equal(
        `deadline ${deadline} @ ${at}: WASM === TS`,
        wasm,
        ts,
        `register=${jsonSummary(wire)}`
      );

      if (Number.isNaN(end)) {
        suite.check(
          (ts.expired as unknown[]).length >= 3,
          `invalid deadline ${deadline} is reported expired`,
          jsonSummary(ts)
        );
      } else if (end >= at) {
        suite.check(
          (ts.emptySources as string[]).includes('person:p-deadline'),
          `live deadline ${deadline} @ ${at} stays live`,
          jsonSummary(ts)
        );
      } else {
        suite.check(
          !(ts.emptySources as string[]).includes('person:p-deadline'),
          `expired deadline ${deadline} @ ${at} stops silencing`,
          jsonSummary(ts)
        );
      }
    }
  }
  // The exact-boundary case: `endOfDay == cutoff` must be live.
  {
    const deadline = '2026-05-31';
    const at = endOfDayMs(deadline);
    const register = {
      sourceExceptions: new Map([['person:p', { rule: 'no-source', expires: deadline, reason: 'boundary' }]]),
      basisOverrides: new Map()
    };
    const ts = normalizedConverted(tsConvert(register, at));
    suite.check(
      (ts.emptySources as string[]).includes('person:p'),
      'exact deadline boundary is live',
      `end=${at} converted=${jsonSummary(ts)}`
    );
    const wire = {
      source_exceptions: [...register.sourceExceptions.entries()],
      basis_overrides: [] as unknown[]
    };
    suite.equal('exact boundary NAPI', napiConvert(wire, at), ts);
    suite.equal('exact boundary WASM', wasmConvert(wire, at), ts);
    const before = normalizedConverted(tsConvert(register, at - 1));
    const after = normalizedConverted(tsConvert(register, at + 1));
    suite.check(
      (before.emptySources as string[]).includes('person:p'),
      'deadline is live 1 ms before endOfDay',
      jsonSummary(before)
    );
    suite.check(
      (after.emptySources as string[]).includes('person:p') === false,
      'deadline expired by 1 ms',
      jsonSummary(after)
    );
  }

  {
    const deadline = '2026-05-31';
    const at = endOfDayMs(deadline);
    const register = {
      sourceExceptions: new Map([['person:p', { rule: 'no-source', expires: deadline, reason: 'boundary' }]]),
      basisOverrides: new Map([
        ['position:pos:reported>documented', { reason: 'boundary', source: 's-1', expires: deadline }]
      ])
    };
    const ts = normalizedConverted(tsConvert(register, at));
    const camelWire = {
      sourceExceptions: [...register.sourceExceptions.entries()],
      basisOverrides: [...register.basisOverrides.entries()]
    };
    suite.equal('WASM camelCase ExceptionRegister alias', wasmConvert(camelWire, at), ts);
  }

  // 1c-bis. V15/V22 interval torture: TS engine resolve vs NAPI vs WASM batch.
  const resolveEngine = TS.engine.createEngine(TS.ruritania);
  const intervalCases: Array<{
    label: string;
    start: string;
    end: string;
    sources?: string[];
    disputes?: unknown[];
  }> = [
    { label: 'inverted range', start: '2024-01-01', end: '2023-01-01' },
    { label: 'junk tokens', start: 'not-a-date', end: 'also-not-a-date' },
    { label: 'impossible leap day', start: '2026-02-29', end: '2026-03-01' },
    { label: 'century non-leap day', start: '1900-02-29', end: '1900-03-01' },
    { label: 'valid leap day', start: '2024-02-29', end: '2024-03-01' },
    { label: 'ongoing stale observation', start: '2020-01-01', end: 'ongoing', sources: ['s-old'] },
    { label: 'ongoing recent observation', start: '2020-01-01', end: 'ongoing', sources: ['s-recent'] },
    { label: 'end past cutoff', start: '2024-01-01', end: '2030-01-01' },
    { label: 'approximate year', start: '~2021-08', end: '2022' },
    { label: 'before edge', start: '<=2020-01', end: '?' },
    { label: 'after verified edge', start: '>=2023-05-01', end: 'verified:2024' },
    { label: 'open unknown', start: '?', end: '?' }
  ];
  for (const item of intervalCases) {
    const id = `p-${item.label.replaceAll(/[^a-z0-9]+/gi, '-').toLowerCase()}`;
    const record = {
      id,
      start: item.start,
      end: item.end,
      sources: item.sources ?? [],
      ...(item.disputes === undefined ? {} : { disputes: item.disputes })
    };
    const raw = {
      source: [
        { id: 's-old', date: '2020-01-01' },
        { id: 's-recent', date: '2026-05-01' }
      ],
      position: [record]
    };
    let tsInterval: unknown;
    let tsFindings: unknown;
    try {
      const resolved = resolveEngine.resolve(raw, undefined);
      tsInterval = resolved.intervals.get(`position:${id}`) ?? null;
      tsFindings = resolved.findings;
    } catch (error) {
      tsInterval = `THREW ${errorText(error)}`;
      tsFindings = tsInterval;
    }
    const input = {
      time: TS.ruritania.time,
      sources: [
        { id: 's-old', date: '2020-01-01' },
        { id: 's-recent', date: '2026-05-01' }
      ],
      claims: [],
      dated: [
        {
          kind: 'position',
          id,
          start: item.start,
          end: item.end,
          allowEnvelopeTrim: false,
          settled: true,
          sources: item.sources ?? []
        }
      ]
    };
    const inputJson = JSON.stringify(input);
    let napiInterval: unknown;
    let napiFindings: unknown;
    let wasmInterval: unknown;
    let wasmFindings: unknown;
    try {
      const parsed = JSON.parse(unwrap('napi resolveBatchJson', () => NAPI.resolveBatchJson(inputJson))) as {
        intervals: Array<[string, unknown]>;
        findings: unknown;
      };
      napiInterval = parsed.intervals.find(([key]) => key === `position:${id}`)?.[1] ?? null;
      napiFindings = parsed.findings;
    } catch (error) {
      napiInterval = `THREW ${errorText(error)}`;
      napiFindings = napiInterval;
    }
    try {
      const parsed = JSON.parse(unwrap('wasm resolve_batch_json', () => WASM.resolve_batch_json(inputJson))) as {
        intervals: Array<[string, unknown]>;
        findings: unknown;
      };
      wasmInterval = parsed.intervals.find(([key]) => key === `position:${id}`)?.[1] ?? null;
      wasmFindings = parsed.findings;
    } catch (error) {
      wasmInterval = `THREW ${errorText(error)}`;
      wasmFindings = wasmInterval;
    }
    suite.equal(`V15/V22 ${item.label}: NAPI interval`, napiInterval, tsInterval, `input=${inputJson}`);
    suite.equal(`V15/V22 ${item.label}: WASM interval`, wasmInterval, tsInterval, `input=${inputJson}`);
    suite.equal(`V15/V22 ${item.label}: NAPI findings`, napiFindings, tsFindings, `input=${inputJson}`);
    suite.equal(`V15/V22 ${item.label}: WASM findings`, wasmFindings, tsFindings, `input=${inputJson}`);
    if (item.label === 'inverted range') {
      suite.check(
        Array.isArray(tsFindings) && tsFindings.some((finding) => (finding as { rule?: string }).rule === 'V15'),
        'V15 reports an inverted interval',
        jsonSummary(tsFindings)
      );
    }
    if (item.label === 'ongoing stale observation') {
      suite.check(
        Array.isArray(tsFindings) && tsFindings.some((finding) => (finding as { rule?: string }).rule === 'V22'),
        'V22 reports an unconfirmed ongoing interval',
        jsonSummary(tsFindings)
      );
    }
  }

  // 1d. V33 impersonation, V25/V26/V27 escalation, V12 bypasses.
  const sourceRows = [
    { id: 's-tier-1', tier: 1 },
    { id: 's-tier-2', tier: 2 },
    { id: 's-tier-3', tier: 3 },
    { id: 's-tier-4', tier: 4 },
    { id: 's-tier-5', tier: 5 },
    { id: 's-tier-float', tier: 2.5 },
    { id: 's-tier-float-primary', tier: 1.5 }
  ];
  const v33Cases: Record<string, unknown>[] = [
    { id: 'v33-agent', verification: 'verified', review: { actor: 'agent', method: 'source-check' } },
    { id: 'v33-no-actor', verification: 'verified', review: { method: 'source-check' } },
    { id: 'v33-dedup', verification: 'verified', review: { actor: 'human', method: 'dedup' } },
    { id: 'v33-judge', verification: 'verified', review: { actor: 'human', method: 'judge' } },
    { id: 'v33-attribute', verification: 'verified', review: { actor: 'human', method: 'attribute' } },
    { id: 'v33-accept-reject', verification: 'verified', review: { actor: 'human', method: 'accept-reject' } },
    { id: 'v33-human-ok', verification: 'verified', review: { actor: 'human', method: 'source-check' } },
    { id: 'v33-review-null', verification: 'verified', review: null },
    { id: 'v33-review-string', verification: 'verified', review: 'human' },
    { id: 'v33-review-array', verification: 'verified', review: [] },
    { id: 'v33-array-method', verification: 'verified', review: { actor: ['human'], method: 'source-check' } },
    { id: 'v33-array-actor', verification: 'verified', review: { actor: 'human', method: ['source-check'] } },
    { id: 'v33-unflagged', verification: 'unflagged', review: { actor: 'agent', method: 'dedup' } },
    { id: 'v33-disputed', verification: 'disputed', review: { actor: 'agent', method: 'dedup' } },
    { id: 'v33-excepted-by-id', verification: 'verified', review: { actor: 'agent', method: 'source-check' } },
    { id: 'v33-excepted-by-key', verification: 'verified', review: { actor: 'agent', method: 'source-check' } }
  ];
  const v25Cases: Record<string, unknown>[] = [
    { id: 'a-tier-1', confidence: 'A', sources: ['s-tier-1'] },
    { id: 'a-tier-2', confidence: 'A', sources: ['s-tier-2'] },
    { id: 'a-tier-3', confidence: 'A', sources: ['s-tier-3'] },
    { id: 'a-tier-4', confidence: 'A', sources: ['s-tier-4'] },
    { id: 'a-tier-5', confidence: 'A', sources: ['s-tier-5'] },
    { id: 'a-tier-float', confidence: 'A', sources: ['s-tier-float'] },
    { id: 'a-tier-float-primary', confidence: 'A', sources: ['s-tier-float-primary'] },
    { id: 'a-unresolved', confidence: 'A', sources: ['s-does-not-exist'] },
    { id: 'a-no-sources', confidence: 'A', sources: [] },
    { id: 'a-non-string-source', confidence: 'A', sources: [7] },
    { id: 'a-excepted-reported', confidence: 'A', sources: ['s-tier-3'], verification: 'unflagged', basis: 'reported' },
    { id: 'a-excepted-documented', confidence: 'A', sources: ['s-tier-3'], verification: 'unflagged', basis: 'documented' },
    { id: 'b-tier-3', confidence: 'B', sources: ['s-tier-3'] },
    { id: 'c-tier-3', confidence: 'C', sources: ['s-tier-3'] },
    { id: 'd-tier-3', confidence: 'D', sources: ['s-tier-3'] }
  ];
  const v27Cases: Record<string, unknown>[] = [];
  for (const confidence of ['A', 'B', 'C', 'D'] as const) {
    for (const verification of ['unflagged', 'verified', 'needs-primary-source', 'disputed'] as const) {
      v27Cases.push({
        id: `v27-${confidence}-${verification}`,
        confidence,
        verification,
        basis: 'documented',
        sources: []
      });
    }
  }
  v27Cases.push(
    {
      id: 'v27-full',
      confidence: 'B',
      verification: 'unflagged',
      basis: 'documented',
      sources: ['s-tier-1'],
      review: {},
      reasoning: 'reason',
      falsifiable_by: 'falsifier',
      basis_override_reason: '1234567890'
    },
    {
      id: 'v27-null-review',
      confidence: 'B',
      verification: 'unflagged',
      basis: 'documented',
      sources: ['s-tier-1'],
      review: null,
      reasoning: 'reason',
      falsifiable_by: 'falsifier',
      basis_override_reason: '1234567890'
    },
    {
      id: 'v27-zero-review',
      confidence: 'B',
      verification: 'unflagged',
      basis: 'documented',
      sources: ['s-tier-1'],
      review: 0,
      reasoning: 'reason',
      falsifiable_by: 'falsifier',
      basis_override_reason: '1234567890'
    },
    {
      id: 'v27-empty-string-review',
      confidence: 'B',
      verification: 'unflagged',
      basis: 'documented',
      sources: ['s-tier-1'],
      review: '',
      reasoning: 'reason',
      falsifiable_by: 'falsifier',
      basis_override_reason: '1234567890'
    },
    {
      id: 'v27-array-review',
      confidence: 'B',
      verification: 'unflagged',
      basis: 'documented',
      sources: ['s-tier-1'],
      review: [],
      reasoning: 'reason',
      falsifiable_by: 'falsifier',
      basis_override_reason: '1234567890'
    },
    {
      id: 'v27-short-reason',
      confidence: 'B',
      verification: 'unflagged',
      basis: 'documented',
      sources: ['s-tier-1'],
      review: {},
      reasoning: 'reason',
      falsifiable_by: 'falsifier',
      basis_override_reason: 'short'
    },
    {
      id: 'v27-registered',
      confidence: 'B',
      verification: 'unflagged',
      basis: 'documented',
      sources: ['s-tier-1']
    }
  );
  const v12Cases: Record<string, unknown>[] = [
    { id: 'v12-missing' },
    { id: 'v12-empty', sources: [] },
    { id: 'v12-null', sources: null },
    { id: 'v12-nonstring', sources: [1, 2, 3] },
    { id: 'v12-cited', sources: ['s-tier-1'] }
  ];

  const ruleRegister = {
    sourceExceptions: new Map([
      ['person:v33-excepted-by-id', { rule: 'no-source', expires: '2027-01-01', reason: 'live' }],
      ['person:p-live', { rule: 'no-source', expires: '2027-01-01', reason: 'live' }],
      ['position:v12-live', { rule: 'no-source', expires: '2027-01-01', reason: 'live' }],
      ['position:v12-expired', { rule: 'no-source', expires: '2020-01-01', reason: 'expired' }]
    ]),
    basisOverrides: new Map([
      [
        'position:v27-registered:reported>documented',
        { reason: 'registered', source: 's-tier-1', expires: '2027-01-01' }
      ]
    ])
  };
  const ruleConverted = tsConvert(ruleRegister, cutoff);
  const ruleWire = wireConverted(ruleConverted);
  ruleWire.gradeAPrimary = ['position:a-excepted-reported', 'position:a-excepted-documented'];
  const ruleContext: RuleContextWire = {
    records: {
      source: sourceRows,
      person: [...v33Cases, { id: 'p-live' }, { id: 'p-neighbour' }],
      position: [...v25Cases, ...v27Cases, ...v12Cases, { id: 'pos-ok', sources: ['s-tier-1'] }],
      event: [{ id: 'ev-none' }],
      verification: [{ id: 'v-skip', verification: 'verified' }],
      'group-layer': [{ id: 'g-skip', verification: 'verified' }]
    },
    exceptions: ruleWire,
    claimKinds: ['person', 'position', 'event'],
    verifiedExceptions: ['v33-excepted-by-id', 'person:v33-excepted-by-key']
  };
  const ruleResult = compareRules(suite, 'V12/V25/V27/V33 attack corpus', ruleContext);
  const tsFindings = ruleResult.ts;
  const v33Ids = tsFindings.filter((f) => f.rule === 'V33').map((f) => (f.record as { id: string }).id);
  suite.check(
    ['v33-agent', 'v33-no-actor', 'v33-dedup', 'v33-judge', 'v33-attribute', 'v33-accept-reject', 'v33-review-null', 'v33-review-string', 'v33-array-method', 'v33-array-actor'].every(
      (id) => v33Ids.includes(id)
    ),
    'V33 flags agent / wrong-method / missing-review impersonation',
    `V33 findings=${jsonSummary(v33Ids)}`
  );
  suite.check(
    !v33Ids.includes('v33-human-ok') &&
      !v33Ids.includes('v33-unflagged') &&
      !v33Ids.includes('v33-disputed') &&
      !v33Ids.includes('v33-excepted-by-id') &&
      !v33Ids.includes('v33-excepted-by-key'),
    'V33 accepts human source-check and exceptions',
    `V33 findings=${jsonSummary(v33Ids)}`
  );
  const v25Ids = tsFindings.filter((f) => f.rule === 'V25').map((f) => (f.record as { id: string }).id);
  suite.check(
    v25Ids.includes('a-tier-3') &&
      v25Ids.includes('a-tier-4') &&
      v25Ids.includes('a-tier-5') &&
      v25Ids.includes('a-unresolved') &&
      v25Ids.includes('a-no-sources') &&
      !v25Ids.includes('a-tier-1') &&
      !v25Ids.includes('a-tier-2') &&
      !v25Ids.includes('a-tier-float-primary'),
    'V25 rejects non-primary grades and unresolved sources',
    `V25 findings=${jsonSummary(v25Ids)}`
  );
  const v27Ids = tsFindings.filter((f) => f.rule === 'V27').map((f) => (f.record as { id: string }).id);
  suite.check(
    v27Ids.includes('v27-B-unflagged') &&
      v27Ids.includes('v27-C-needs-primary-source') &&
      v27Ids.includes('v27-null-review') &&
      v27Ids.includes('v27-zero-review') &&
      v27Ids.includes('v27-empty-string-review') &&
      !v27Ids.includes('v27-full') &&
      !v27Ids.includes('v27-array-review') &&
      !v27Ids.includes('v27-registered'),
    'V27 requires provenance and treats review truthiness exactly',
    `V27 findings=${jsonSummary(v27Ids)}`
  );
  const v12Ids = tsFindings.filter((f) => f.rule === 'V12').map((f) => (f.record as { id: string }).id);
  suite.check(
    ['v12-missing', 'v12-empty', 'v12-null', 'p-neighbour', 'ev-none'].every((id) =>
      v12Ids.includes(id)
    ) &&
      !v12Ids.includes('v12-cited') &&
      !v12Ids.includes('p-live'),
    'V12 catches empty/malformed citations and honours live exceptions',
    `V12 findings=${jsonSummary(v12Ids)}`
  );

  // 1e. V29 / archive URL spoofing.
  const archiveUrls = [
    'https://web.archive.org.evil.com/web/2020/https://x.com',
    'https://web.archive.org/web/2024010112345/https://x.com',
    'https://web.archive.org/web/202401011234567/https://x.com',
    'http://WWW.WEB.ARCHIVE.ORG/web/20240101123456id_/https://x.com',
    'https://web.archive.org/web/20240101123456/https://x.com',
    'https://web.archive.org/web/2024/https://x.com',
    'https://web.archive.org.evil.com/web/20240101123456id_/https://x.com',
    'javascript:alert(1)',
    'ftp://example.com',
    'https://example.com/normal',
    'https://archive.org/web/2020/https://x.com',
    'https://web.archive.org/webx/20240101123456/https://x.com'
  ];
  for (const url of archiveUrls) {
    const ts = TS.kinds.isArchiveSnapshot(url);
    let napi: unknown;
    let wasm: unknown;
    try {
      napi = unwrap('napi isArchiveSnapshot', () => NAPI.isArchiveSnapshot(url));
    } catch (error) {
      napi = `THREW ${errorText(error)}`;
    }
    try {
      wasm = unwrap('wasm is_archive_snapshot', () => WASM.is_archive_snapshot(url));
    } catch (error) {
      wasm = `THREW ${errorText(error)}`;
    }
    suite.equal(`V29 isArchiveSnapshot ${url} NAPI`, napi, ts);
    suite.equal(`V29 isArchiveSnapshot ${url} WASM`, wasm, ts);
  }

  const sourceLiterals = {
    sourceLanguages: ['en', 'fr', 'ar'],
    translatedLocales: [],
    review: TS.review.createReviewSchema([])
  };
  const sourceSchema = TS.kinds.sourceSchema(sourceLiterals);
  const sourceBase = {
    id: 's-1',
    title: 'A title',
    publisher: 'A publisher',
    url: 'https://example.com/a',
    tier: 1,
    lang: 'en'
  };
  const literalsWire = {
    sourceLanguages: ['en', 'fr', 'ar'],
    defaultSourceLanguage: 'en',
    translatedLocales: [],
    reviewerLabels: []
  };
  const sourceAttackRecords: Array<{ label: string; record: Record<string, unknown> }> = [
    {
      label: 'evil archive host',
      record: {
        ...sourceBase,
        archive_url: 'https://web.archive.org.evil.com/web/2020/https://x.com'
      }
    },
    {
      label: '13 digit archive timestamp',
      record: {
        ...sourceBase,
        archive_url: 'https://web.archive.org/web/2024010112345/https://x.com'
      }
    },
    {
      label: '15 digit archive timestamp',
      record: {
        ...sourceBase,
        archive_url: 'https://web.archive.org/web/202401011234567/https://x.com'
      }
    },
    {
      label: 'uppercase valid archive timestamp',
      record: {
        ...sourceBase,
        archive_url: 'http://WWW.WEB.ARCHIVE.ORG/web/20240101123456id_/https://x.com'
      }
    },
    {
      label: 'year-only archive',
      record: { ...sourceBase, archive_url: 'https://web.archive.org/web/2024/https://x.com' }
    },
    {
      label: 'javascript url',
      record: { ...sourceBase, url: 'javascript:alert(1)', archive_url: undefined }
    },
    {
      label: 'ftp url',
      record: { ...sourceBase, url: 'ftp://example.com', archive_url: undefined }
    },
    {
      label: 'valid archive snapshot',
      record: { ...sourceBase, archive_url: 'https://web.archive.org/web/20240101123456/https://x.com' }
    }
  ];
  for (const attack of sourceAttackRecords) {
    const parsed = sourceSchema.safeParse(attack.record);
    const tsOutcome = parsed.success
      ? { ok: true, value: parsed.data }
      : { ok: false, rules: [...new Set(parsed.error.issues.map((issue) => TS.envelope.issueRule(issue)))].sort() };
    let napiOutcome: unknown;
    let wasmOutcome: unknown;
    const recordJson = JSON.stringify(attack.record);
    try {
      const raw = unwrap('napi validateKernelKindJson', () =>
        NAPI.validateKernelKindJson('source', recordJson, JSON.stringify(literalsWire))
      );
      napiOutcome = { ok: true, value: JSON.parse(raw) };
    } catch (error) {
      let rules: string[] = [];
      if (error instanceof Error) {
        const start = error.message.indexOf('[');
        try {
          const issues = JSON.parse(error.message.slice(start)) as Array<{ rule?: unknown }>;
          rules = [...new Set(issues.map((issue) => String(issue.rule)))].sort();
        } catch {
          rules = [`unparseable error: ${error.message}`];
        }
      }
      napiOutcome = { ok: false, rules };
    }
    try {
      const raw = unwrap('wasm validate_kernel_kind_json', () =>
        WASM.validate_kernel_kind_json('source', recordJson, JSON.stringify(literalsWire))
      );
      wasmOutcome = { ok: true, value: JSON.parse(raw) };
    } catch (error) {
      let rules: string[] = [];
      const text = error instanceof Error ? error.message : String(error);
      try {
        const issues = JSON.parse(text) as Array<{ rule?: unknown }>;
        rules = [...new Set(issues.map((issue) => String(issue.rule)))].sort();
      } catch {
        rules = [`unparseable error: ${text}`];
      }
      wasmOutcome = { ok: false, rules };
    }
    suite.equal(`V29 source schema ${attack.label}: NAPI`, napiOutcome, tsOutcome, recordJson);
    suite.equal(`V29 source schema ${attack.label}: WASM`, wasmOutcome, tsOutcome, recordJson);
  }
  suite.check(
    TS.kinds.isArchiveSnapshot('https://web.archive.org.evil.com/web/2020/https://x.com') === true,
    'lookalike archive host is an ordinary URL, not a web.archive.org lookup',
    'isArchiveSnapshot semantics changed'
  );
  suite.finding(
    'V29 policy gap: isArchiveSnapshot("https://web.archive.org.evil.com/web/2020/https://x.com") is true because only exact web.archive.org hosts are constrained; a lookalike host in archive_url is accepted as an ordinary URL.'
  );
  suite.check(
    !TS.kinds.isArchiveSnapshot('https://web.archive.org/web/2024010112345/https://x.com') &&
      !TS.kinds.isArchiveSnapshot('https://web.archive.org/web/202401011234567/https://x.com'),
    '13/15-digit archive timestamps are rejected',
    'isArchiveSnapshot accepted a malformed timestamp'
  );

  // 1f. Encoding and origins attacks.
  const originNames = [
    'Tunis Afrique Presse (TAP)',
    'tunis-afrique presse',
    'Tunis Afrique Presse (TAP)\u200B',
    '\uFEFFTunis Afrique Presse (TAP)',
    'Tunis\u00A0Afrique\u00A0Presse',
    'ＡＢＣ　Publisher',
    'مراسل تونس',
    'Αθήνα News',
    'Москва Today',
    'A&B — News',
    '\u202Eevil\u202C',
    '   ',
    '',
    '...',
    'Wikipedia (FR)',
    'ويكيبيديا (العربية)',
    'École & Université'
  ];
  const originUrls = [
    'https://www.example.com/a',
    'https://web.archive.org/web/20240101123456/https://example.com/a',
    'https://archive.org/web/x',
    'https://web.archive.org.evil.com/a',
    'https://user:pass@example.com/x',
    'https://EXAMPLE.com:443/x',
    'http://[::1]/x',
    'not a url',
    '',
    'javascript:alert(1)',
    'https://www.www.example.com/x',
    'https://例え.テスト/x'
  ];
  for (const name of originNames) {
    const ts = TS.origins.normalisePublisher(name);
    let napi: unknown;
    let wasm: unknown;
    try {
      napi = unwrap('napi normalisePublisher', () => NAPI.normalisePublisher(name));
    } catch (error) {
      napi = `THREW ${errorText(error)}`;
    }
    try {
      wasm = unwrap('wasm normalise_publisher', () => WASM.normalise_publisher(name));
    } catch (error) {
      wasm = `THREW ${errorText(error)}`;
    }
    suite.equal(`origins normalisePublisher ${JSON.stringify(name)} NAPI`, napi, ts);
    suite.equal(`origins normalisePublisher ${JSON.stringify(name)} WASM`, wasm, ts);
  }
  for (const url of originUrls) {
    const ts = TS.origins.originHost(url);
    let napi: unknown;
    let wasm: unknown;
    try {
      napi = unwrap('napi originHost', () => NAPI.originHost(url));
    } catch (error) {
      napi = `THREW ${errorText(error)}`;
    }
    try {
      wasm = unwrap('wasm origin_host', () => WASM.origin_host(url));
    } catch (error) {
      wasm = `THREW ${errorText(error)}`;
    }
    suite.equal(`origins originHost ${url} NAPI`, napi, ts);
    suite.equal(`origins originHost ${url} WASM`, wasm, ts);
  }
  const evidenceSets = [
    [],
    [{ lineage: [{ publisher: 'A', url: 'https://a.example/x' }] }],
    [
      { lineage: [{ publisher: 'A', url: 'https://a.example/x' }, { publisher: 'B', url: 'https://b.example/x' }] },
      { lineage: [{ publisher: 'A', url: 'https://c.example/x' }] }
    ],
    [
      { lineage: [{ publisher: 'Tunis Afrique Presse (TAP)', url: 'https://tap.example/x' }] },
      { lineage: [{ publisher: 'tunis-afrique presse', url: 'https://other.example/x' }] }
    ],
    [
      { lineage: [{ publisher: 'A', url: 'https://web.archive.org/web/2020/https://x' }] },
      { lineage: [{ publisher: 'B', url: 'https://web.archive.org/web/2021/https://y' }] },
      { lineage: [{ publisher: 'C', url: 'https://c.example/x' }] }
    ],
    [{ lineage: [] }, {}],
    [{ lineage: [{ publisher: '', url: '' }] }],
    [{ lineage: [{ publisher: 'ＡＢＣ', url: 'https://例え.テスト/x' }] }]
  ];
  for (let index = 0; index < evidenceSets.length; index++) {
    const evidence = evidenceSets[index];
    const ts = TS.origins.countOrigins(evidence as never);
    let napi: unknown;
    let wasm: unknown;
    try {
      napi = unwrap('napi countOrigins', () => NAPI.countOriginsJson(JSON.stringify(evidence)));
      if (napi === null) napi = undefined;
    } catch (error) {
      napi = `THREW ${errorText(error)}`;
    }
    try {
      wasm = unwrap('wasm count_origins_json', () =>
        WASM.count_origins_json(JSON.stringify(evidence))
      );
    } catch (error) {
      wasm = `THREW ${errorText(error)}`;
    }
    suite.equal(`origins countOrigins set ${index} NAPI`, napi, ts, jsonSummary(evidence));
    suite.equal(`origins countOrigins set ${index} WASM`, wasm, ts, jsonSummary(evidence));
  }
  const restsPublishers = [
    ['Wikipedia'],
    ['Wikipedia', 'Wikipédia'],
    ['Wikidata', 'Wikipedia (FR)'],
    ['Tunis Afrique Presse'],
    ['ويكيبيديا (العربية)'],
    ['A', 'B', 'C'],
    []
  ];
  for (const publishers of restsPublishers) {
    const ts = TS.origins.restsOn(publishers, TS.origins.ORIGIN_RULES);
    let napi: unknown;
    let wasm: unknown;
    try {
      napi = unwrap('napi restsOnDefault', () => NAPI.restsOnDefault(publishers));
      if (napi === null) napi = undefined;
    } catch (error) {
      napi = `THREW ${errorText(error)}`;
    }
    try {
      wasm = unwrap('wasm rests_on_default_json', () => WASM.rests_on_default_json(JSON.stringify(publishers)));
    } catch (error) {
      wasm = `THREW ${errorText(error)}`;
    }
    if (typeof napi === 'string' && !napi.startsWith('THREW')) napi = JSON.parse(napi);
    if (typeof wasm === 'string' && !wasm.startsWith('THREW')) wasm = JSON.parse(wasm);
    suite.equal(`origins restsOn ${JSON.stringify(publishers)} NAPI`, napi, ts);
    suite.equal(`origins restsOn ${JSON.stringify(publishers)} WASM`, wasm, ts);
  }

  // 1g. YAML 1.2 traps, duplicate keys and DoS safety.
  const yamlCases = [
    'a: yes\nb: no\nc: on\nd: off\ne: y\nf: n\n',
    'a: 2024-01-01\nb: 2024-01\nc: 2024\n',
    'a: 0123\nb: 0o123\nc: 0x10\nd: 1_000\n',
    'a: true\nb: false\nc: TRUE\nd: False\ne: null\nf: ~\n',
    'a: 1e3\nb: 1.0\nc: -0.0\nd: .5\n',
    'a: [1, 2, 3]\nb: {c: 4, d: 5}\n',
    'a: |\n  line one\n  line two\n',
    'a: >\n  folded\n  text\n',
    'a: "quoted"\nb: \'single\'\n',
    'a: &anchor {x: 1}\nb: *anchor\n',
    'a: !!str 123\n',
    'empty: \n',
    '---\na: 1\n',
    '\uFEFFa: 1\n',
    'a: ١٢٣\n',
    'a: "\\u200B"\n',
    'a: [yes, no, on, off]\n',
    'a: 1\nb: 2\nc: 3\n'
  ];
  for (let index = 0; index < yamlCases.length; index++) {
    const text = yamlCases[index];
    let jsValue: unknown;
    let jsError: string | null = null;
    try {
      jsValue = parseYaml(text) ?? null;
    } catch (error) {
      jsError = errorText(error);
    }
    let nativeValue: unknown;
    let nativeError: string | null = null;
    try {
      nativeValue = NAPI.parseYamlStr(text);
    } catch (error) {
      nativeError = errorText(error);
    }
    if (jsError === null && nativeError === null) {
      suite.equal(
        `YAML 1.2 case ${index}`,
        nativeValue === undefined ? null : nativeValue,
        jsValue,
        `payload=${JSON.stringify(text)}`
      );
    } else {
      suite.check(
        jsError !== null && nativeError !== null,
        `YAML 1.2 case ${index} failure parity`,
        `payload=${JSON.stringify(text)} js=${jsError ?? 'ok'} native=${nativeError ?? 'ok'}`
      );
    }
  }
  {
    const duplicate = 'a: 1\na: 2\n';
    let jsError: string | null = null;
    try {
      parseYaml(duplicate);
    } catch (error) {
      jsError = errorText(error);
    }
    let nativeError: string | null = null;
    try {
      NAPI.parseYamlStr(duplicate);
    } catch (error) {
      nativeError = errorText(error);
    }
    suite.check(
      jsError !== null && nativeError !== null,
      'duplicate YAML keys are rejected by both parsers',
      `payload=${JSON.stringify(duplicate)} js=${jsError ?? 'accepted'} native=${nativeError ?? 'accepted'}`
    );
    let yamlThrew = false;
    let yamlDetail = '';
    try {
      const invalid = NAPI.parseYamlStr('a: [');
      yamlDetail = `returned ${jsonSummary(invalid)}`;
    } catch (error) {
      yamlThrew = error instanceof Error;
      yamlDetail = errorText(error);
    }
    suite.check(
      yamlThrew,
      'NAPI.parseYamlStr("a: [") throws an Error cleanly',
      yamlDetail
    );
    let jsonThrew = false;
    let jsonDetail = '';
    try {
      const invalid = NAPI.canonicalHashJson('{bad', []);
      jsonDetail = `returned ${jsonSummary(invalid)}`;
    } catch (error) {
      jsonThrew = error instanceof Error;
      jsonDetail = errorText(error);
    }
    suite.check(
      jsonThrew,
      'NAPI.canonicalHashJson("{bad", []) throws an Error cleanly',
      jsonDetail
    );
  }

  // Hostile YAML/JSON run in a subprocess so a stack overflow is a recorded
  // crash instead of taking this suite down with it.
  const probeCode = `
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
const [nativePath, payloadPath, mode] = process.argv.slice(2);
const require = createRequire(import.meta.url);
const NAPI = require(nativePath);
const payload = readFileSync(payloadPath, 'utf8');
try {
  const value = mode === 'yaml'
    ? NAPI.parseYamlStr(payload)
    : NAPI.canonicalHashJson(payload, []);
  if (value instanceof Error) {
    console.log(JSON.stringify({ status: 'returned-error', name: value.name, message: String(value.message).slice(0, 500) }));
  } else {
    console.log(JSON.stringify({ status: 'ok', type: Array.isArray(value) ? 'array' : typeof value }));
  }
} catch (error) {
  console.log(JSON.stringify({ status: 'throw', name: error?.name ?? 'Error', message: String(error?.message ?? error).slice(0, 500) }));
}
`;
  const probePath = join(WORK_DIR, 'yaml-probe.mjs');
  writeFileSync(probePath, probeCode);

  const hostileCases: Array<{ label: string; mode: 'yaml' | 'json'; payload: string; expect: 'reject' | 'survive'; jsSide?: 'parse-yaml' }> = [];
  {
    const lines = ['a0: &a0 ["lol","lol","lol","lol","lol","lol","lol","lol","lol","lol"]'];
    for (let level = 1; level <= 15; level++) {
      lines.push(
        `a${level}: &a${level} [${Array(2).fill(`*a${level - 1}`).join(', ')}]`
      );
    }
    lines.push('payload: *a15');
    hostileCases.push({
      label: 'billion-laughs YAML anchor expansion bomb (15 levels, 2x)',
      mode: 'yaml',
      payload: lines.join('\n'),
      expect: 'reject',
      jsSide: 'parse-yaml'
    });
  }
  {
    const deep = '['.repeat(250) + '0' + ']'.repeat(250);
    hostileCases.push({
      label: 'deeply nested YAML (250 levels)',
      mode: 'yaml',
      payload: deep,
      expect: 'reject'
    });
    hostileCases.push({
      label: 'deeply nested JSON (250 levels)',
      mode: 'json',
      payload: JSON.stringify({ meta: {}, x: JSON.parse(deep) }),
      expect: 'reject'
    });
  }
  for (let index = 0; index < hostileCases.length; index++) {
    const item = hostileCases[index];
    const payloadPath = join(WORK_DIR, `hostile-${index}.${item.mode}`);
    writeFileSync(payloadPath, item.payload);
    const result = spawnSync(process.execPath, [probePath, join(ROOT, 'dist', 'native', nativeFileName()), payloadPath, item.mode], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 20_000
    });
    let probe: { status?: string; message?: string } | null = null;
    try {
      probe = JSON.parse(result.stdout.trim().split('\n').at(-1) ?? 'null') as {
        status?: string;
        message?: string;
      };
    } catch {
      probe = null;
    }
    const crashed = result.status === null || result.signal !== null || result.status !== 0;
    suite.check(
      !crashed,
      `${item.label}: no crash/hang (exit ${result.status}, signal ${result.signal})`,
      `stderr=${clip(result.stderr, 800)} payloadSha256=${sha256(item.payload)}`
    );
    suite.check(
      probe !== null && probe.status === 'throw',
      `${item.label}: rejected cleanly by throwing`,
      `probe=${jsonSummary(probe)} payloadSha256=${sha256(item.payload)}`
    );
    if (item.jsSide === 'parse-yaml') {
      let jsRejected = false;
      try {
        parseYaml(item.payload);
      } catch {
        jsRejected = true;
      }
      suite.check(
        jsRejected,
        `${item.label}: JS yaml v2 rejects too`,
        `payloadSha256=${sha256(item.payload)}`
      );
    }
  }

  return suite;
}

// ---------------------------------------------------------------------------
// Suite 2: four-way canonical oracle
// ---------------------------------------------------------------------------

interface DatasetCase {
  label: string;
  dataset: unknown;
  drops: string[];
  filePath?: string;
  embeddedHash?: string;
}

function trickyDataset(): Record<string, unknown> {
  return {
    meta: {
      generated: '2025-12-31T23:59:59.999Z',
      datasetHash: 'feedfacecafebeef',
      counts: { people: 3, events: 1 }
    },
    '': 'empty key',
    '\u0000': 'nul key',
    '\uE000': 'private use',
    '\uFB00': 'ligature',
    '\uFFFD': 'replacement',
    '\uFFFF': 'noncharacter',
    '\u{10000}': 'supplementary',
    '😀': 'emoji',
    '🇹🇳': 'flag',
    a: 'ascii',
    floats: [
      0,
      -0,
      5e-324,
      Number.MIN_VALUE,
      -Number.MIN_VALUE,
      Number.MAX_VALUE,
      Number.MAX_SAFE_INTEGER,
      Number.MIN_SAFE_INTEGER,
      1e20,
      1e21,
      1e-6,
      1e-7,
      0.1 + 0.2,
      0.9856465225158627,
      1.8891558348220703,
      18446744073709551616
    ],
    strings: [
      '',
      '"',
      '\\',
      '\b\f\n\r\t',
      '\u0000\u0001\u001F',
      '/',
      '\u007F',
      '\u0080',
      '\u2028\u2029',
      '😀',
      'café',
      'مرحبا',
      'Ελληνικά',
      'Русский'
    ],
    nested: { z: 1, a: 2, '\uFFFF': 3, '\u{10000}': 4, arr: [{ b: 1, a: 2 }] }
  };
}

function assembleExampleDataset(loaded: Awaited<ReturnType<typeof TS.loader.loadDeployment>>): Record<string, unknown> {
  const checked = loaded.engine.check(loaded.raw, loaded.register);
  if (!checked.ok || checked.resolved === undefined) {
    throw new Error(
      `example ${loaded.dir} did not build cleanly: ${jsonSummary(checked.findings)}`
    );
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
  meta.datasetHash = TS.canonical.hash(dataset);
  return dataset;
}

function DtnRawDataset(): Record<string, unknown[]> {
  const mapping: Record<string, string> = {
    sources: 'source',
    questions: 'question',
    hypotheses: 'hypothesis',
    verifications: 'verification',
    institutions: 'institution',
    people: 'person',
    positions: 'position',
    relationships: 'relationship',
    events: 'event',
    agreements: 'agreement',
    'world-claims': 'world-claim',
    companies: 'company',
    contracts: 'contract',
    licences: 'licence',
    vacancies: 'vacancy',
    declarations: 'declaration',
    education: 'education',
    places: 'place',
    roles: 'role',
    eras: 'era',
    regions: 'region',
    groups: 'group-layer'
  };
  const out: Record<string, unknown[]> = {};
  for (const [stem, kind] of Object.entries(mapping)) {
    const path = join(DTN_DATA, `${stem}.yaml`);
    if (!existsSync(path)) continue;
    const parsed = parseYaml(readFileSync(path, 'utf8')) as unknown;
    if (Array.isArray(parsed)) out[kind] = parsed;
  }
  return out;
}

function exampleRawDataset(loaded: Awaited<ReturnType<typeof TS.loader.loadDeployment>>): Record<string, unknown[]> {
  return loaded.raw as Record<string, unknown[]>;
}

async function suiteTwo(): Promise<Suite> {
  const suite = new Suite('Suite 2 — 4-way cross-runtime oracle');
  SUITES.push(suite);

  const ruritania = await TS.loader.loadDeployment(join(ROOT, 'examples', 'ruritania'));
  const deepslop = await TS.loader.loadDeployment(join(ROOT, 'examples', 'deepslop'));

  const datasets: DatasetCase[] = [
    { label: 'synthetic tricky dataset', dataset: trickyDataset(), drops: [] },
    {
      label: 'synthetic tricky dataset with drops',
      dataset: trickyDataset(),
      drops: DROP_PATHS
    },
    { label: 'examples/ruritania built dataset', dataset: assembleExampleDataset(ruritania), drops: [] },
    {
      label: 'examples/deepslop built dataset',
      dataset: assembleExampleDataset(deepslop),
      drops: []
    }
  ];

  if (existsSync(DTN_DATASET)) {
    const live = JSON.parse(readFileSync(DTN_DATASET, 'utf8')) as Record<string, unknown>;
    const meta = live.meta as { datasetHash?: string } | undefined;
    datasets.push({
      label: 'live deeptunisia static/dataset.json',
      dataset: live,
      drops: DROP_PATHS,
      filePath: DTN_DATASET,
      embeddedHash: typeof meta?.datasetHash === 'string' ? meta.datasetHash : undefined
    });
  } else {
    suite.note(`live dataset missing at ${DTN_DATASET}; live suite skipped`);
  }

  for (let index = 0; index < datasets.length; index++) {
    const item = datasets[index];
    const json = JSON.stringify(item.dataset);
    const filePath = item.filePath ?? join(WORK_DIR, `dataset-${index}.json`);
    if (item.filePath === undefined) writeFileSync(filePath, json);

    const started = performance.now();
    const tsHash = TS.canonical.hash(item.dataset, { drop: item.drops });
    const tsProject = `${JSON.stringify(TS.canonical.project(item.dataset, { drop: item.drops }), null, 2)}\n`;
    const tsProjectMs = performance.now() - started;

    let napiHash: unknown;
    let wasmHash: unknown;
    let napiProject: unknown;
    let wasmProject: unknown;
    try {
      napiHash = unwrap('napi canonicalHashJson', () => NAPI.canonicalHashJson(json, item.drops));
    } catch (error) {
      napiHash = `THREW ${errorText(error)}`;
    }
    try {
      wasmHash = unwrap('wasm canonical_hash_json', () => WASM.canonical_hash_json(json, JSON.stringify(item.drops)));
    } catch (error) {
      wasmHash = `THREW ${errorText(error)}`;
    }
    try {
      napiProject = unwrap('napi canonicalProjectJson', () => NAPI.canonicalProjectJson(json, item.drops));
    } catch (error) {
      napiProject = `THREW ${errorText(error)}`;
    }
    try {
      wasmProject = unwrap('wasm canonical_project_json', () =>
        WASM.canonical_project_json(json, JSON.stringify(item.drops))
      );
    } catch (error) {
      wasmProject = `THREW ${errorText(error)}`;
    }
    let cliHashValue: unknown;
    let cliProjectValue: unknown;
    try {
      cliHashValue = cliHash(filePath, item.drops);
    } catch (error) {
      cliHashValue = `THREW ${errorText(error)}`;
    }
    try {
      cliProjectValue = cliProject(filePath, item.drops);
    } catch (error) {
      cliProjectValue = `THREW ${errorText(error)}`;
    }

    suite.equal(`${item.label}: NAPI hash`, napiHash, tsHash, `drops=${jsonSummary(item.drops)}`);
    suite.equal(`${item.label}: WASM hash`, wasmHash, tsHash, `drops=${jsonSummary(item.drops)}`);
    suite.equal(`${item.label}: CLI hash`, cliHashValue, tsHash, `file=${filePath} drops=${jsonSummary(item.drops)}`);
    suite.equal(`${item.label}: NAPI project`, napiProject, tsProject, `drops=${jsonSummary(item.drops)}`);
    suite.equal(`${item.label}: WASM project`, wasmProject, tsProject, `drops=${jsonSummary(item.drops)}`);
    suite.equal(`${item.label}: CLI project`, cliProjectValue, tsProject, `file=${filePath} drops=${jsonSummary(item.drops)}`);
    suite.equal(`${item.label}: NAPI hash file`, unwrap('napi canonicalHashFile', () => NAPI.canonicalHashFile(filePath, item.drops)), tsHash, `file=${filePath}`);
    if (item.embeddedHash !== undefined) {
      suite.equal(`${item.label}: embedded meta.datasetHash`, item.embeddedHash, tsHash, `file=${filePath}`);
    }
    suite.metric(`${item.label} ts-project-ms`, Math.round(tsProjectMs));
  }

  // encoding-check over every live DTN YAML file, raw and parsed, vs the CLI.
  const yamlFiles = existsSync(DTN_DATA)
    ? readdirSync(DTN_DATA)
        .filter((name) => name.endsWith('.yaml') || name.endsWith('.yml'))
        .sort()
        .map((name) => join(DTN_DATA, name))
    : [];
  suite.metric('live DTN YAML files', yamlFiles.length);
  for (const file of yamlFiles) {
    const text = readFileSync(file, 'utf8');
    const tsRaw = TS.encoding.hasDoubleEncoding(text);
    let napiRaw: unknown;
    let wasmRaw: unknown;
    try {
      napiRaw = normalizedEncoding(unwrap('napi hasDoubleEncoding', () => NAPI.hasDoubleEncoding(text)));
    } catch (error) {
      napiRaw = `THREW ${errorText(error)}`;
    }
    try {
      wasmRaw = normalizedEncoding(
        JSON.parse(unwrap('wasm has_double_encoding_json', () => WASM.has_double_encoding_json(text)))
      );
    } catch (error) {
      wasmRaw = `THREW ${errorText(error)}`;
    }
    suite.equal(`encoding ${basename(file)}: NAPI raw`, napiRaw, tsRaw, `file=${file}`);
    suite.equal(`encoding ${basename(file)}: WASM raw`, wasmRaw, tsRaw, `file=${file}`);

    // TS replica of the CLI's parsed-string scan, so CLI findings can be
    // compared exactly rather than only by exit code.
    const tsDetails: string[] = [];
    let parsed: unknown;
    try {
      parsed = parseYaml(text);
    } catch {
      parsed = undefined;
    }
    const visit = (value: unknown): void => {
      if (typeof value === 'string') {
        const check = TS.encoding.hasDoubleEncoding(value);
        if (check.found && check.detail !== undefined && !tsDetails.includes(check.detail)) {
          tsDetails.push(check.detail);
        }
      } else if (Array.isArray(value)) {
        for (const item of value) visit(item);
      } else if (value !== null && typeof value === 'object') {
        for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
          const keyCheck = TS.encoding.hasDoubleEncoding(key);
          if (keyCheck.found && keyCheck.detail !== undefined && !tsDetails.includes(keyCheck.detail)) {
            tsDetails.push(keyCheck.detail);
          }
          visit(item);
        }
      }
    };
    visit(parsed);
    if (tsDetails.length === 0) {
      const raw = TS.encoding.hasDoubleEncoding(text);
      if (raw.found && raw.detail !== undefined) tsDetails.push(raw.detail);
    }
    let cliDetails: unknown;
    try {
      cliDetails = cliEncoding(file)
        .map((finding) => finding.detail)
        .sort();
    } catch (error) {
      cliDetails = `THREW ${errorText(error)}`;
    }
    suite.equal(
      `encoding ${basename(file)}: CLI parsed scan`,
      cliDetails,
      [...tsDetails].sort(),
      `file=${file}`
    );
    if (tsDetails.length > 0) {
      suite.note(`encoding finding in ${basename(file)}: ${tsDetails.join('; ')}`);
    }
  }

  // Clean and mojibake files through the CLI encoding-check, matching TS raw detection.
  const encodingProbes: Array<{ label: string; text: string; expectedFound: boolean }> = [
    { label: 'clean multilingual', text: 'café — naïve\nمرحبا\n😀\n', expectedFound: false },
    { label: 'cp1252 mojibake', text: cp1252Corrupt('café — naïve'), expectedFound: true },
    { label: 'arabic mojibake', text: cp1252Corrupt('مرحبا بالعالم'), expectedFound: true }
  ];
  for (let index = 0; index < encodingProbes.length; index++) {
    const probe = encodingProbes[index];
    const file = join(WORK_DIR, `encoding-probe-${index}.txt`);
    writeFileSync(file, probe.text);
    const ts = TS.encoding.hasDoubleEncoding(probe.text);
    let napiValue: unknown;
    let wasmValue: unknown;
    try {
      napiValue = normalizedEncoding(unwrap('napi hasDoubleEncoding', () => NAPI.hasDoubleEncoding(probe.text)));
    } catch (error) {
      napiValue = `THREW ${errorText(error)}`;
    }
    try {
      wasmValue = normalizedEncoding(
        JSON.parse(unwrap('wasm has_double_encoding_json', () => WASM.has_double_encoding_json(probe.text)))
      );
    } catch (error) {
      wasmValue = `THREW ${errorText(error)}`;
    }
    suite.equal(`encoding probe ${probe.label}: NAPI`, napiValue, ts, `file=${file}`);
    suite.equal(`encoding probe ${probe.label}: WASM`, wasmValue, ts, `file=${file}`);
    let cliDetails: unknown;
    try {
      cliDetails = cliEncoding(file).map((finding) => finding.detail).sort();
    } catch (error) {
      cliDetails = `THREW ${errorText(error)}`;
    }
    const expectedDetails = ts.found && ts.detail !== undefined ? [ts.detail] : [];
    suite.equal(`encoding probe ${probe.label}: CLI`, cliDetails, expectedDetails, `file=${file}`);
    suite.equal(`encoding probe ${probe.label}: TS found`, ts.found, probe.expectedFound, `file=${file}`);
  }

  // CLI check and run_kernel_rules over examples and the live corpus.
  const checkTargets: Array<{
    label: string;
    dir: string;
    raw: Record<string, unknown[]>;
    register?: unknown;
    claimKinds: string[];
    cutoff: number;
  }> = [
    {
      label: 'examples/ruritania',
      dir: join(ROOT, 'examples', 'ruritania', 'data'),
      raw: exampleRawDataset(ruritania),
      register: ruritania.register,
      claimKinds: [...ruritania.engine.kinds.values()].filter((kind) => kind.bearsClaims).map((kind) => kind.kind),
      cutoff: ruritania.engine.time.cutoff
    },
    {
      label: 'examples/deepslop',
      dir: join(ROOT, 'examples', 'deepslop', 'data'),
      raw: exampleRawDataset(deepslop),
      register: deepslop.register,
      claimKinds: [...deepslop.engine.kinds.values()].filter((kind) => kind.bearsClaims).map((kind) => kind.kind),
      cutoff: deepslop.engine.time.cutoff
    }
  ];
  if (existsSync(DTN_DATA)) {
    const raw = DtnRawDataset();
    let register: unknown;
    try {
      register = TS.loader.readExceptionRegister(DTN_ROOT);
    } catch (error) {
      suite.note(`DTN register read failed: ${errorText(error)}`);
    }
    let cutoff = Date.UTC(2026, 11, 31);
    if (existsSync(DTN_DATASET)) {
      const meta = (JSON.parse(readFileSync(DTN_DATASET, 'utf8')) as { meta?: { cutoff?: unknown } }).meta;
      if (typeof meta?.cutoff === 'number' && Number.isFinite(meta.cutoff)) cutoff = meta.cutoff;
    }
    checkTargets.push({
      label: 'live deeptunisia data',
      dir: DTN_DATA,
      raw,
      register,
      claimKinds: [
        'institution',
        'person',
        'position',
        'relationship',
        'event',
        'agreement',
        'world-claim',
        'company',
        'contract',
        'licence',
        'vacancy',
        'declaration',
        'education',
        'place'
      ],
      cutoff
    });
  }

  for (const target of checkTargets) {
    let converted: ReturnType<typeof tsConvert> | undefined;
    try {
      converted = tsConvert(target.register, target.cutoff);
    } catch (error) {
      suite.check(false, `${target.label}: TS convertRegister threw`, errorText(error));
      continue;
    }
    const context: RuleContextWire = {
      records: target.raw,
      exceptions: wireConverted(converted),
      claimKinds: target.claimKinds
    };
    const result = compareRules(suite, `${target.label} run_kernel_rules`, context);
    const tsFindings = result.ts;

    const cli = runCli(['check', target.dir, '--json']);
    let cliFindings: Array<Record<string, unknown>> = [];
    let cliParseError: string | null = null;
    try {
      cliFindings = JSON.parse(cli.stdout) as Array<Record<string, unknown>>;
    } catch (error) {
      cliParseError = errorText(error);
    }
    suite.check(
      cliParseError === null && (cli.status === 0 || cli.status === 1),
      `${target.label}: CLI check --json ran`,
      `status=${cli.status} signal=${cli.signal} stderr=${clip(cli.stderr, 800)} parse=${cliParseError ?? 'ok'}`
    );
    const cliKernel = cliFindings.filter((finding) => KERNEL_RULE_IDS.has(String(finding.rule)));
    suite.equal(`${target.label}: CLI kernel findings === TS rules`, cliKernel, tsFindings, `dir=${target.dir}`);
    const nonKernel = cliFindings.filter((finding) => !KERNEL_RULE_IDS.has(String(finding.rule)));
    if (nonKernel.length === 0) {
      suite.check(
        tsFindings.length === 0 || target.label.includes('deep'),
        `${target.label}: CLI and TS rule findings agree`,
        `ts=${tsFindings.length} cliKernel=${cliKernel.length}`
      );
    } else {
      const counts: Record<string, number> = {};
      for (const finding of nonKernel) counts[String(finding.rule)] = (counts[String(finding.rule)] ?? 0) + 1;
      suite.note(
        `${target.label}: CLI schema findings (non-kernel): ${jsonSummary(counts)}; first=${jsonSummary(nonKernel[0])}`
      );
      if (target.label === 'live deeptunisia data') {
        suite.finding(
          `Live DTN corpus schema findings: ${nonKernel.length} V19 error(s) — ${nonKernel
            .map((finding) => `${(finding.record as { kind?: string; id?: string } | undefined)?.kind ?? '?'}:${(finding.record as { kind?: string; id?: string } | undefined)?.id ?? '?'} (${String(finding.message).slice(0, 120)})`)
            .join('; ')}`
        );
      }
    }
    const idCount = Object.values(target.raw)
      .flat()
      .filter((record) => record !== null && typeof record === 'object' && typeof (record as { id?: unknown }).id === 'string')
      .length;
    suite.metric(`${target.label} records`, idCount);
  }

  return suite;
}

// ---------------------------------------------------------------------------
// Suite 3: float and UTF-16 surrogate torture fuzzer
// ---------------------------------------------------------------------------

function makeRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function generateFuzzNumbers(count: number, rng: () => number): number[] {
  const values: number[] = [
    0,
    -0,
    5e-324,
    -5e-324,
    Number.MIN_VALUE,
    -Number.MIN_VALUE,
    Number.MAX_VALUE,
    -Number.MAX_VALUE,
    Number.MAX_SAFE_INTEGER,
    Number.MIN_SAFE_INTEGER,
    1e20,
    1e21,
    1e-6,
    1e-7,
    0.1 + 0.2,
    1.7976931348623157e308,
    2.2250738585072014e-308,
    18446744073709551616,
    -18446744073709551616,
    9007199254740992,
    9007199254740993,
    -9007199254740993
  ];
  while (values.length < count) {
    const mode = values.length % 10;
    if (mode === 0) {
      // 17 significant digits via toFixed(16) over [0,10).
      const value = Number((rng() * 10).toFixed(16));
      values.push(rng() < 0.5 ? -value : value);
    } else if (mode === 1) {
      const exponent = Math.floor(rng() * 632) - 323;
      values.push((rng() * 2 - 1) * 10 ** exponent);
    } else if (mode === 2) {
      const bits = (BigInt(Math.floor(rng() * 0x1_0000_0000)) << 32n) | BigInt(Math.floor(rng() * 0x1_0000_0000));
      const buffer = new ArrayBuffer(8);
      new DataView(buffer).setBigUint64(0, bits, false);
      const value = new DataView(buffer).getFloat64(0, false);
      values.push(Number.isFinite(value) ? value : 0.5);
    } else if (mode === 3) {
      values.push(-Number.MIN_VALUE * Math.floor(rng() * 1_000_000));
    } else if (mode === 4) {
      values.push(Math.floor(rng() * Number.MAX_SAFE_INTEGER));
    } else if (mode === 5) {
      values.push(Number((rng() * 1e21).toFixed(0)));
    } else if (mode === 6) {
      values.push((rng() * 2 - 1) * 1e-7);
    } else if (mode === 7) {
      values.push((rng() * 2 - 1) * 1e21);
    } else if (mode === 8) {
      values.push(Number.MAX_SAFE_INTEGER - Math.floor(rng() * 1_000_000));
    } else {
      values.push(Math.fround(rng() * 1e30) * (rng() < 0.5 ? -1 : 1));
    }
  }
  return values.slice(0, count);
}

function cp1252Corrupt(text: string): string {
  const bytes = new TextEncoder().encode(text);
  try {
    return new TextDecoder('windows-1252', { fatal: false }).decode(bytes);
  } catch {
    let out = '';
    for (const byte of bytes) out += String.fromCharCode(byte);
    return out;
  }
}

function collectStringKeys(value: unknown, out: Set<string>): void {
  if (typeof value === 'string') {
    out.add(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectStringKeys(item, out);
    return;
  }
  if (value !== null && typeof value === 'object') {
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out.add(key);
      collectStringKeys(item, out);
    }
  }
}

async function suiteThree(): Promise<Suite> {
  const suite = new Suite('Suite 3 — float & UTF-16 fuzz');
  SUITES.push(suite);

  const rng = makeRng(0xc0ffee42);
  const totalNumbers = 50_000;
  const numbers = generateFuzzNumbers(totalNumbers, rng);
  suite.metric('numbers generated', numbers.length);
  const chunkSize = 250;
  let mismatchedChunks = 0;
  for (let offset = 0, chunkIndex = 0; offset < numbers.length; offset += chunkSize, chunkIndex++) {
    const chunk = numbers.slice(offset, offset + chunkSize);
    const dataset = { meta: { generated: 'x' }, numbers: chunk };
    const json = JSON.stringify(dataset);
    const tsHash = TS.canonical.hash(dataset);
    let napiHash: unknown;
    let wasmHash: unknown;
    try {
      napiHash = unwrap('napi canonicalHashJson', () => NAPI.canonicalHashJson(json, []));
    } catch (error) {
      napiHash = `THREW ${errorText(error)}`;
    }
    try {
      wasmHash = unwrap('wasm canonical_hash_json', () => WASM.canonical_hash_json(json, '[]'));
    } catch (error) {
      wasmHash = `THREW ${errorText(error)}`;
    }
    if (napiHash !== tsHash || wasmHash !== tsHash) mismatchedChunks++;
    const detail = `chunk=${chunkIndex} offset=${offset} first=${chunk.slice(0, 8).join(',')} sha=${sha256(json)}`;
    suite.equal(`float chunk ${chunkIndex}: NAPI hash`, napiHash, tsHash, detail);
    suite.equal(`float chunk ${chunkIndex}: WASM hash`, wasmHash, tsHash, detail);

    if (chunkIndex % 20 === 0) {
      const tsProject = `${JSON.stringify(TS.canonical.project(dataset), null, 2)}\n`;
      const napiProject = unwrap('napi canonicalProjectJson', () => NAPI.canonicalProjectJson(json, []));
      const wasmProject = unwrap('wasm canonical_project_json', () => WASM.canonical_project_json(json, '[]'));
      suite.equal(`float chunk ${chunkIndex}: NAPI project`, napiProject, tsProject, detail);
      suite.equal(`float chunk ${chunkIndex}: WASM project`, wasmProject, tsProject, detail);
    }
  }
  suite.metric('float chunks', Math.ceil(numbers.length / chunkSize));
  suite.metric('float chunks with any diff', mismatchedChunks);

  // UTF-16 vs UTF-8 key sort: BMP private-use/compat keys against astral keys.
  const keySets: Array<Record<string, unknown>> = [
    {
      '\uFFFF': 'noncharacter',
      '\uFFFD': 'replacement',
      '\uFB00': 'ligature',
      '\uE000': 'private-use',
      '\u{10000}': 'linear-b',
      '😀': 'emoji',
      '🇹🇳': 'flag',
      a: 'ascii',
      '\u0000': 'nul'
    },
    {
      '\uE000': { '\uFFFF': 1, '\u{10000}': 2 },
      '\u{10000}': { '\uE000': 3, '\uFFFF': 4 },
      '\uFFFF': { '\u{10000}': 5, '\uE000': 6 }
    },
    {
      'z': 1,
      'Z': 2,
      'ä': 3,
      'Ä': 4,
      'ß': 5,
      ' ': 6,
      '~': 7,
      '\u007F': 8,
      '\u0080': 9
    }
  ];
  for (let index = 0; index < keySets.length; index++) {
    const dataset = { meta: { generated: 'x' }, keys: keySets[index] };
    const json = JSON.stringify(dataset);
    const tsHash = TS.canonical.hash(dataset);
    const tsProject = `${JSON.stringify(TS.canonical.project(dataset), null, 2)}\n`;
    suite.equal(
      `UTF-16 key sort set ${index}: NAPI hash`,
      unwrap('napi canonicalHashJson', () => NAPI.canonicalHashJson(json, [])),
      tsHash,
      jsonSummary(keySets[index])
    );
    suite.equal(
      `UTF-16 key sort set ${index}: WASM hash`,
      unwrap('wasm canonical_hash_json', () => WASM.canonical_hash_json(json, '[]')),
      tsHash,
      jsonSummary(keySets[index])
    );
    suite.equal(
      `UTF-16 key sort set ${index}: NAPI project`,
      unwrap('napi canonicalProjectJson', () => NAPI.canonicalProjectJson(json, [])),
      tsProject,
      jsonSummary(keySets[index])
    );
    suite.equal(
      `UTF-16 key sort set ${index}: WASM project`,
      unwrap('wasm canonical_project_json', () => WASM.canonical_project_json(json, '[]')),
      tsProject,
      jsonSummary(keySets[index])
    );
  }

  // Control characters and escaping, including `/` which must stay unescaped.
  const controlStrings: string[] = [];
  for (let code = 0; code <= 0x1f; code++) controlStrings.push(String.fromCharCode(code));
  controlStrings.push('"', '\\', '/', '\u007F', '\u0080', '\u2028', '\u2029', '\u0000a', 'a\u0000');
  const controlDataset = {
    meta: { generated: 'x' },
    strings: controlStrings,
    keys: Object.fromEntries(controlStrings.map((value, index) => [`${value}${index}`, index]))
  };
  const controlJson = JSON.stringify(controlDataset);
  const controlTsHash = TS.canonical.hash(controlDataset);
  suite.equal(
    'control chars: NAPI hash',
    unwrap('napi canonicalHashJson', () => NAPI.canonicalHashJson(controlJson, [])),
    controlTsHash
  );
  suite.equal(
    'control chars: WASM hash',
    unwrap('wasm canonical_hash_json', () => WASM.canonical_hash_json(controlJson, '[]')),
    controlTsHash
  );
  const controlProject = `${JSON.stringify(TS.canonical.project(controlDataset), null, 2)}\n`;
  const napiControlProject = unwrap('napi canonicalProjectJson', () => NAPI.canonicalProjectJson(controlJson, []));
  suite.equal('control chars: NAPI project', napiControlProject, controlProject);
  suite.check(
    !napiControlProject.includes('\\/'),
    'solidus is not escaped in canonical JSON',
    'canonical project escaped / as \\/'
  );

  // 500 cp1252-corrupted UTF-8 strings: detection parity across TS/NAPI/WASM.
  const baseStrings = [
    'café déjà vu',
    'École normale supérieure',
    'أهلاً وسهلاً',
    'مرحبا بالعالم',
    'Ελληνικά γράμματα',
    'Καλημέρα κόσμε',
    'Русский текст',
    'Привет мир',
    '😀😃😄😁',
    '🇹🇳 تونس',
    'naïve façade',
    'l’été à Paris',
    'Crème brûlée',
    'İstanbul',
    'Zürich',
    'São Paulo',
    'Atenção',
    '中文测试',
    '日本語のテキスト',
    '한국어 텍스트'
  ];
  const mojibake: string[] = [];
  while (mojibake.length < 500) {
    const base = baseStrings[Math.floor(rng() * baseStrings.length)];
    const suffix = String(Math.floor(rng() * 1_000_000));
    mojibake.push(cp1252Corrupt(`${base} ${suffix}`));
  }
  let detected = 0;
  for (let index = 0; index < mojibake.length; index++) {
    const text = mojibake[index];
    const ts = TS.encoding.hasDoubleEncoding(text);
    if (ts.found) detected++;
    let napi: unknown;
    let wasm: unknown;
    try {
      napi = normalizedEncoding(unwrap('napi hasDoubleEncoding', () => NAPI.hasDoubleEncoding(text)));
    } catch (error) {
      napi = `THREW ${errorText(error)}`;
    }
    try {
      wasm = normalizedEncoding(
        JSON.parse(unwrap('wasm has_double_encoding_json', () => WASM.has_double_encoding_json(text)))
      );
    } catch (error) {
      wasm = `THREW ${errorText(error)}`;
    }
    const detail = `index=${index} text=${JSON.stringify(text)}`;
    suite.equal(`mojibake ${index}: NAPI`, napi, ts, detail);
    suite.equal(`mojibake ${index}: WASM`, wasm, ts, detail);
  }
  suite.metric('mojibake strings', mojibake.length);
  suite.metric('mojibake detected by TS', detected);
  const mojibakeDataset = { meta: { generated: 'x' }, strings: mojibake };
  const mojibakeJson = JSON.stringify(mojibakeDataset);
  const mojibakeHash = TS.canonical.hash(mojibakeDataset);
  suite.equal(
    'mojibake dataset: NAPI hash',
    unwrap('napi canonicalHashJson', () => NAPI.canonicalHashJson(mojibakeJson, [])),
    mojibakeHash
  );
  suite.equal(
    'mojibake dataset: WASM hash',
    unwrap('wasm canonical_hash_json', () => WASM.canonical_hash_json(mojibakeJson, '[]')),
    mojibakeHash
  );

  return suite;
}

// ---------------------------------------------------------------------------
// Suite 4: 100,000-record scale, throughput and memory stress
// ---------------------------------------------------------------------------

interface TimedResult {
  label: string;
  milliseconds: number;
  bytes?: number;
  rssBefore: number;
  rssAfter: number;
  digest: string;
}

function rssMb(): number {
  return Math.round((process.memoryUsage().rss / (1024 * 1024)) * 10) / 10;
}

function timed<T>(label: string, bytes: number | undefined, fn: () => T): { value: T; timing: TimedResult } {
  const rssBefore = rssMb();
  const started = performance.now();
  const value = fn();
  const milliseconds = performance.now() - started;
  const rssAfter = rssMb();
  return {
    value,
    timing: {
      label,
      milliseconds: Math.round(milliseconds * 10) / 10,
      ...(bytes === undefined ? {} : { bytes }),
      rssBefore,
      rssAfter,
      digest: ''
    }
  };
}

function hashJson(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function cloneRecords(
  raw: Record<string, unknown[]>,
  target: number
): { records: Array<Record<string, unknown>>; byKind: Record<string, unknown[]> } {
  const base: Array<{ kind: string; record: Record<string, unknown> }> = [];
  for (const [kind, rows] of Object.entries(raw)) {
    for (const row of rows) {
      if (row !== null && typeof row === 'object' && typeof (row as { id?: unknown }).id === 'string') {
        base.push({ kind, record: row as Record<string, unknown> });
      }
    }
  }
  if (base.length === 0) throw new Error('no source records to clone');
  const copies = Math.ceil(target / base.length);
  const records: Array<Record<string, unknown>> = [];
  for (let copy = 0; copy < copies && records.length < target; copy++) {
    for (const item of base) {
      if (records.length >= target) break;
      const source = item.record;
      const record: Record<string, unknown> = {
        ...source,
        id: `${String(source.id)}--c${copy}`,
        __kind: item.kind
      };
      if (Array.isArray(source.sources)) {
        record.sources = source.sources.map((id) =>
          typeof id === 'string' ? `${id}--c${copy}` : id
        );
      }
      records.push(record);
    }
  }
  const byKind: Record<string, unknown[]> = {};
  for (const record of records) {
    const kind = String(record.__kind);
    delete record.__kind;
    (byKind[kind] ??= []).push(record);
  }
  return { records, byKind };
}

function buildResolveInput(
  byKind: Record<string, unknown[]>,
  records: Array<Record<string, unknown>>
): Record<string, unknown> {
  const claims = records.map((record, index) => {
    const kind = recordsKind(byKind, record);
    return {
      kind,
      id: String(record.id),
      confidence: (['A', 'B', 'C', 'D'] as const)[index % 4],
      verification: (['unflagged', 'verified', 'needs-primary-source', 'disputed'] as const)[index % 4],
      basis: (['documented', 'reported', 'inferred', 'unsubstantiated'] as const)[index % 5]
    };
  });
  const sources = (byKind.source ?? []).map((record, index) => ({
    id: String((record as { id?: unknown }).id ?? `s-${index}`),
    date: index % 3 === 0 ? '2024-01-01' : index % 3 === 1 ? '2025-06-15T12:30:00Z' : null
  }));
  const starts = ['1900-01-01', '1956-03-20', '2000-02-29', '2010-06', '2020', '~2021-08', '?', 'ongoing', '2026-12-31'];
  const ends = ['ongoing', '2024-12-31T23:59:59Z', '2026-13-01', '2025-12', '2027-01-01', '?'];
  const dated = records.map((record, index) => {
    const kind = recordsKind(byKind, record);
    return {
      kind,
      id: String(record.id),
      start: starts[index % starts.length],
      end: ends[index % ends.length],
      allowEnvelopeTrim: index % 2 === 0,
      settled: index % 3 === 0,
      sources: Array.isArray(record.sources)
        ? record.sources.filter((id): id is string => typeof id === 'string').slice(0, 3)
        : []
    };
  });
  return {
    time: {
      floor: '1900-01-01',
      cutoff: '2026-12-31',
      beforeWindowYears: 8,
      approxSlackDays: { year: 365, month: 92 }
    },
    sources,
    claims,
    dated
  };
}

function recordsKind(byKind: Record<string, unknown[]>, record: Record<string, unknown>): string {
  for (const [kind, rows] of Object.entries(byKind)) {
    if (rows.includes(record)) return kind;
  }
  return 'unknown';
}

function DtnBuiltByKind(): Record<string, unknown[]> {
  const dataset = JSON.parse(readFileSync(DTN_DATASET, 'utf8')) as Record<string, unknown>;
  const mapping: Record<string, string> = {
    sources: 'source',
    questions: 'question',
    hypotheses: 'hypothesis',
    verifications: 'verification',
    institutions: 'institution',
    people: 'person',
    positions: 'position',
    relationships: 'relationship',
    events: 'event',
    agreements: 'agreement',
    worldClaims: 'world-claim',
    companies: 'company',
    contracts: 'contract',
    licences: 'licence',
    vacancies: 'vacancy',
    declarations: 'declaration',
    education: 'education',
    places: 'place',
    roles: 'role',
    eras: 'era',
    regions: 'region'
  };
  const out: Record<string, unknown[]> = {};
  for (const [key, kind] of Object.entries(mapping)) {
    const rows = dataset[key];
    if (Array.isArray(rows)) out[kind] = rows;
  }
  return out;
}

async function suiteFour(): Promise<Suite> {
  const suite = new Suite('Suite 4 — 100k scale, throughput & RSS');
  SUITES.push(suite);

  if (!existsSync(DTN_DATA)) {
    suite.note('live deeptunisia data missing; scale suite cannot synthesize records');
    return suite;
  }

  const raw = existsSync(DTN_DATASET) ? DtnBuiltByKind() : DtnRawDataset();
  suite.note(
    existsSync(DTN_DATASET)
      ? 'scale corpus cloned from live static/dataset.json record projections (built from live data/)'
      : 'scale corpus cloned from live data/*.yaml'
  );
  const sourceCount = Object.values(raw).flat().filter((record) => record !== null && typeof record === 'object' && typeof (record as { id?: unknown }).id === 'string').length;
  suite.metric('base records', sourceCount);
  const target = 100_000;
  const { records, byKind } = cloneRecords(raw, target);
  suite.metric('cloned records', records.length);

  // 4a. resolveBatch on 100,000 claims + dated records, NAPI vs WASM.
  const resolveInput = buildResolveInput(byKind, records);
  const resolveJson = JSON.stringify(resolveInput);
  suite.metric('resolve input MB', Math.round((Buffer.byteLength(resolveJson) / 1e6) * 10) / 10);
  const napiResolve = timed('NAPI resolveBatch 100k', Buffer.byteLength(resolveJson), () =>
    unwrap('napi resolveBatchJson', () => NAPI.resolveBatchJson(resolveJson))
  );
  const wasmResolve = timed('WASM resolveBatch 100k', Buffer.byteLength(resolveJson), () =>
    unwrap('wasm resolve_batch_json', () => WASM.resolve_batch_json(resolveJson))
  );
  let napiResolveDigest: unknown;
  let wasmResolveDigest: unknown;
  try {
    napiResolveDigest = hashJson(JSON.parse(napiResolve.value));
  } catch (error) {
    napiResolveDigest = `THREW ${errorText(error)}`;
  }
  try {
    wasmResolveDigest = hashJson(JSON.parse(wasmResolve.value));
  } catch (error) {
    wasmResolveDigest = `THREW ${errorText(error)}`;
  }
  suite.equal('100k resolveBatch: NAPI === WASM digest', napiResolveDigest, wasmResolveDigest, `inputSha=${sha256(resolveJson)}`);
  suite.check(
    typeof napiResolveDigest === 'string' && !String(napiResolveDigest).startsWith('THREW'),
    '100k resolveBatch: NAPI did not panic',
    jsonSummary(napiResolveDigest)
  );
  suite.check(
    typeof wasmResolveDigest === 'string' && !String(wasmResolveDigest).startsWith('THREW'),
    '100k resolveBatch: WASM did not panic',
    jsonSummary(wasmResolveDigest)
  );
  suite.metric('NAPI resolve ms', napiResolve.timing.milliseconds);
  suite.metric('WASM resolve ms', wasmResolve.timing.milliseconds);
  suite.metric('NAPI resolve RSS MB', napiResolve.timing.rssAfter);
  suite.metric('WASM resolve RSS MB', wasmResolve.timing.rssAfter);

  // 4b. runKernelRules on the 100k records, NAPI vs WASM vs TS.
  const ruleContext = {
    records: byKind,
    exceptions: { emptySources: [], basisOverrides: [], gradeAPrimary: [], expired: [] },
    claimKinds: Object.keys(byKind)
  };
  const ruleJson = JSON.stringify(ruleContext);
  suite.metric('rules input MB', Math.round((Buffer.byteLength(ruleJson) / 1e6) * 10) / 10);
  const napiRules = timed('NAPI runKernelRules 100k', Buffer.byteLength(ruleJson), () =>
    unwrap('napi runKernelRulesJson', () => NAPI.runKernelRulesJson(ruleJson))
  );
  const wasmRules = timed('WASM runKernelRules 100k', Buffer.byteLength(ruleJson), () =>
    unwrap('wasm run_kernel_rules_json', () => WASM.run_kernel_rules_json(ruleJson))
  );
  let napiFindings: unknown;
  let wasmFindings: unknown;
  try {
    napiFindings = JSON.parse(napiRules.value);
  } catch (error) {
    napiFindings = `THREW ${errorText(error)}`;
  }
  try {
    wasmFindings = JSON.parse(wasmRules.value);
  } catch (error) {
    wasmFindings = `THREW ${errorText(error)}`;
  }
  suite.equal(
    '100k runKernelRules: NAPI === WASM findings',
    hashJson(napiFindings),
    hashJson(wasmFindings),
    `inputSha=${sha256(ruleJson)}`
  );
  suite.check(
    Array.isArray(napiFindings),
    '100k runKernelRules: NAPI returned findings',
    jsonSummary(napiFindings).slice(0, 400)
  );
  suite.check(
    Array.isArray(wasmFindings),
    '100k runKernelRules: WASM returned findings',
    jsonSummary(wasmFindings).slice(0, 400)
  );
  if (Array.isArray(napiFindings)) {
    const counts: Record<string, number> = {};
    for (const finding of napiFindings as Array<{ rule?: unknown }>) {
      counts[String(finding.rule)] = (counts[String(finding.rule)] ?? 0) + 1;
    }
    suite.metric('100k findings', JSON.stringify(counts));
  }
  suite.metric('NAPI rules ms', napiRules.timing.milliseconds);
  suite.metric('WASM rules ms', wasmRules.timing.milliseconds);
  suite.metric('NAPI rules RSS MB', napiRules.timing.rssAfter);
  suite.metric('WASM rules RSS MB', wasmRules.timing.rssAfter);

  // 4c. canonical hash of a 100,000-record (~135 MB) dataset.
  const dataset = {
    meta: {
      jurisdiction: 'Tunisia',
      generated: new Date(0).toISOString(),
      counts: Object.fromEntries(Object.entries(byKind).map(([kind, rows]) => [kind, rows.length])),
      datasetHash: ''
    },
    records
  };
  const datasetJson = JSON.stringify(dataset);
  const datasetPath = join(WORK_DIR, 'torture-100k.json');
  writeFileSync(datasetPath, datasetJson);
  const datasetBytes = statSync(datasetPath).size;
  suite.metric('100k dataset MB', Math.round((datasetBytes / 1e6) * 10) / 10);

  const napiJsonHash = timed('NAPI canonicalHashJson 100k', datasetBytes, () =>
    unwrap('napi canonicalHashJson', () => NAPI.canonicalHashJson(datasetJson, []))
  );
  const napiFileHash = timed('NAPI canonicalHashFile 100k', datasetBytes, () =>
    unwrap('napi canonicalHashFile', () => NAPI.canonicalHashFile(datasetPath, []))
  );
  const tsHash = timed('TS canonical.hash 100k', datasetBytes, () =>
    TS.canonical.hash(dataset)
  );
  const cliResult = await measureCliPeak(['canonical-hash', datasetPath]);
  const cliMs = cliResult.milliseconds;
  const cliHashValue = cliResult.stdout.trim();
  suite.check(
    cliResult.status === 0 && /^[0-9a-f]{64}$/.test(cliHashValue),
    '100k canonical hash: CLI ran',
    `status=${cliResult.status} signal=${cliResult.signal} stderr=${clip(cliResult.stderr, 1600)}`
  );
  suite.equal('100k canonical hash: NAPI JSON === TS', napiJsonHash.value, tsHash.value, `file=${datasetPath} sha=${sha256(datasetJson)}`);
  suite.equal('100k canonical hash: NAPI file === TS', napiFileHash.value, tsHash.value, `file=${datasetPath}`);
  suite.equal('100k canonical hash: CLI === TS', cliHashValue, tsHash.value, `file=${datasetPath} stderr=${clip(cliResult.stderr, 800)}`);
  const mbPerSecond = (bytes: number, ms: number): number =>
    Math.round((bytes / 1e6 / (ms / 1000)) * 10) / 10;
  suite.metric('NAPI hash JSON MB/s', mbPerSecond(datasetBytes, napiJsonHash.timing.milliseconds));
  suite.metric('NAPI hash file MB/s', mbPerSecond(datasetBytes, napiFileHash.timing.milliseconds));
  suite.metric('TS hash MB/s', mbPerSecond(datasetBytes, tsHash.timing.milliseconds));
  suite.metric('CLI hash MB/s', mbPerSecond(datasetBytes, cliMs));
  suite.metric('CLI hash ms', Math.round(cliMs * 10) / 10);
  suite.metric('TS hash ms', tsHash.timing.milliseconds);
  suite.metric('NAPI hash file ms', napiFileHash.timing.milliseconds);
  suite.metric('NAPI peak RSS MB (process)', Math.round(process.resourceUsage().maxRSS / 1024));
  if (cliResult.peakRssMb !== null) suite.metric('CLI peak RSS MB', cliResult.peakRssMb);
  suite.metric('RSS after 100k MB', rssMb());

  return suite;
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  console.log('DeepEpisteme Hardcore Adversarial Torture & 4-Way Cross-Runtime Oracle');
  console.log(`root=${ROOT}`);
  console.log(`native=${join(ROOT, 'dist', 'native', nativeFileName())}`);
  console.log(`wasm=${join(ROOT, 'dist', 'wasm', 'deepepisteme_wasm.js')}`);
  console.log(`cli=${CLI}`);
  console.log(`work=${WORK_DIR}`);
  console.log(`kernel versions: native=${NAPI.kernelVersion()} wasm=${WASM.kernel_version()}`);

  const runners: Array<[string, () => Promise<Suite>]> = [
    ['Suite 1', suiteOne],
    ['Suite 2', suiteTwo],
    ['Suite 3', suiteThree],
    ['Suite 4', suiteFour]
  ];
  for (const [label, run] of runners) {
    const started = performance.now();
    try {
      const suite = await run();
      suite.stop();
      console.log(
        `\n[${label}] ${suite.name}: cases=${suite.cases} diffs=${suite.diffs} (${(
          (performance.now() - started) /
          1000
        ).toFixed(2)}s)`
      );
      for (const [key, value] of Object.entries(suite.metrics)) {
        console.log(`  · ${key}: ${value}`);
      }
      for (const note of suite.notes) console.log(`  ! ${note}`);
      for (const finding of suite.findings) console.log(`  ★ ${finding}`);
      for (const failure of suite.failures.slice(0, 5)) {
        console.log(`  ✗ ${failure.label}\n    ${failure.detail.replaceAll('\n', '\n    ')}`);
      }
      if (suite.diffs > suite.failures.length) {
        console.log(`  … ${suite.diffs - suite.failures.length} further diffs in this suite`);
      }
    } catch (error) {
      console.error(`\n[${label}] SUITE CRASHED: ${errorText(error)}`);
      console.error(error instanceof Error ? error.stack ?? '' : '');
      process.exitCode = 1;
    }
  }

  const totalCases = SUITES.reduce((sum, suite) => sum + suite.cases, 0);
  const totalDiffs = SUITES.reduce((sum, suite) => sum + suite.diffs, 0);
  const totalSeconds = SUITES.reduce((sum, suite) => sum + suite.seconds(), 0);
  console.log('\n=== HARDCORE TORTURE SCOREBOARD ===');
  for (const suite of SUITES) {
    console.log(
      `${suite.diffs === 0 ? 'PASS' : 'FAIL'}  ${suite.name}: ${suite.cases} cases, ${suite.diffs} diffs, ${suite.seconds().toFixed(2)}s`
    );
    for (const [key, value] of Object.entries(suite.metrics)) {
      console.log(`      ${key}: ${value}`);
    }
  }
  console.log(`TOTAL: ${totalCases} cases, ${totalDiffs} diffs, ${totalSeconds.toFixed(2)}s`);
  const findings = SUITES.flatMap((suite) => suite.findings);
  if (findings.length > 0) {
    console.log('\n=== REAL FINDINGS (non-blocking, reported) ===');
    for (const finding of findings) console.log(`- ${finding}`);
  }

  if (totalDiffs > 0) {
    console.log('\n=== FAILURE REPRODUCTIONS ===');
    for (const suite of SUITES) {
      for (const failure of suite.failures) {
        console.log(`\n[${suite.name}] ${failure.label}`);
        console.log(failure.detail);
      }
    }
    process.exitCode = 1;
  } else {
    console.log('\nALL SUITES PASSED — 0 diffs.');
  }
}

try {
  await main();
} finally {
  try {
    rmSync(WORK_DIR, { recursive: true, force: true });
  } catch {
    // best effort
  }
}
