/**
 * test/figures.ts: the opt-in numeric integrity gate (data/figures.yaml).
 *
 * Covers the strict number and CSV parsers, absent and explicit manifests,
 * all three provenance modes (record, csv, derived), fail-closed negative
 * fixtures for every rule family, path traversal and symlink defense, and
 * CLI gating across check, build and site on a copy of examples/ruritania.
 */

import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { stringify as toYaml } from 'yaml';
import type { ResolvedView } from '../src/kernel/rules.ts';
import {
  DEFAULT_FIGURES_FILE,
  FIGURES_RULES,
  FIGURES_SCHEMA_VERSION,
  checkFigures,
  hasFiguresManifest,
  parseCsv,
  parseStrictNumber
} from '../src/ops/index.ts';
import { loadDeployment } from '../src/ops/loader.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const BIN = join(ROOT, 'bin', 'deepepisteme.js');

let failures = 0;
let passes = 0;

function assert(name: string, cond: boolean, detail = '') {
  if (cond) {
    passes++;
    console.log(`  \u2713 ${name}`);
  } else {
    failures++;
    console.error(`  \u2717 ${name}${detail ? `: ${detail}` : ''}`);
  }
}

type CheckResult = ReturnType<typeof checkFigures>;
type FigureRecord = Record<string, unknown>;

// ---------------------------------------------------------------------------
// Helpers and fixtures
// ---------------------------------------------------------------------------

function sha256Of(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

function makeResolved(
  entries: ReadonlyArray<{ kind: string; record: Record<string, unknown> }>
): ResolvedView {
  const index = new Map<string, { kind: string; record: { id: string } }>();
  for (const { kind, record } of entries) {
    const id = record.id;
    if (typeof id !== 'string') throw new Error('test fixture record needs a string id');
    index.set(`${kind}:${id}`, { kind, record: record as unknown as { id: string } });
  }
  const view: ResolvedView = {
    index,
    basis: new Map(),
    intervals: new Map(),
    cutoff: 0
  };
  return view;
}

const emptyResolved = makeResolved([]);

interface RunCaseOptions {
  files?: Record<string, string | Uint8Array>;
  resolved?: Pick<ResolvedView, 'index' | 'basis'>;
  readFile?: (relativePath: string) => Buffer | Uint8Array | null;
  manifestPath?: string;
  setup?: (dir: string) => void;
}

function runCase(
  manifest: string | null,
  opts: RunCaseOptions = {}
): { result?: CheckResult; error?: string } {
  const dir = mkdtempSync(join(tmpdir(), 'deepepisteme-figures-'));
  try {
    mkdirSync(join(dir, 'data'), { recursive: true });
    if (manifest !== null) {
      const rel = opts.manifestPath ?? DEFAULT_FIGURES_FILE;
      const absolute = join(dir, rel);
      mkdirSync(dirname(absolute), { recursive: true });
      writeFileSync(absolute, manifest, 'utf8');
    }
    for (const [rel, content] of Object.entries(opts.files ?? {})) {
      const absolute = join(dir, rel);
      mkdirSync(dirname(absolute), { recursive: true });
      writeFileSync(absolute, content);
    }
    opts.setup?.(dir);
    const checkOpts = {
      dir,
      resolved: opts.resolved ?? emptyResolved,
      ...(opts.readFile !== undefined ? { readFile: opts.readFile } : {}),
      ...(opts.manifestPath !== undefined ? { manifestPath: opts.manifestPath } : {})
    };
    return { result: checkFigures(checkOpts) };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function expectFinding(
  name: string,
  manifest: string,
  expected: string | readonly string[],
  opts: RunCaseOptions = {}
) {
  const wanted = typeof expected === 'string' ? [expected] : expected;
  const run = runCase(manifest, opts);
  if (run.error !== undefined) {
    assert(`${name} fails closed with ${wanted.join(' or ')}`, false, `threw: ${run.error}`);
    return;
  }
  const result = run.result as CheckResult;
  const rules = result.findings.map((f) => f.rule);
  assert(
    `${name} fails closed with ${wanted.join(' or ')}`,
    result.ok === false &&
      result.present === true &&
      wanted.some((rule) => rules.includes(rule)),
    `ok=${result.ok} present=${result.present} findings=${JSON.stringify(result.findings)}`
  );
}

function figureOf(result: CheckResult, id: string): FigureRecord | undefined {
  const found = result.figures.find((f) => (f as unknown as { id?: string }).id === id);
  return found as unknown as FigureRecord | undefined;
}

function figureValue(fig: FigureRecord | undefined): unknown {
  if (fig === undefined) return undefined;
  if ('value' in fig) return fig.value;
  if ('values' in fig) return fig.values;
  return undefined;
}

function figureNumber(fig: FigureRecord | undefined): number | undefined {
  const value = figureValue(fig);
  return typeof value === 'number' ? value : undefined;
}

function figureSeries(fig: FigureRecord | undefined): number[] | undefined {
  const value = figureValue(fig);
  if (Array.isArray(value) && value.every((v) => typeof v === 'number')) {
    return value as number[];
  }
  return undefined;
}

function sameNumbers(actual: readonly number[] | undefined, expected: readonly number[]): boolean {
  return (
    actual !== undefined &&
    actual.length === expected.length &&
    actual.every((value, i) => value === expected[i])
  );
}

function csvCell(raw: string): string {
  if (raw.includes(',') || raw.includes('"') || raw.includes('\n') || raw.includes('\r')) {
    return `"${raw.replaceAll('"', '""')}"`;
  }
  return raw;
}

// Shared record fixtures for record bindings.
const recordView = makeResolved([
  { kind: 'relationship', record: { id: 'rel-voss', influence: { strength: 0.6 } } },
  { kind: 'contract', record: { id: 'ctr-one', award: { value: '400000000', currency: 'EUR' } } },
  {
    kind: 'contract',
    record: { id: 'ctr-root-currency', award: { value: '100' }, currency: 'EUR' }
  },
  { kind: 'station', record: { id: 'st-1', output: 120, unit: 'MW' } },
  { kind: 'station', record: { id: 'st-2', output: 80, unit: 'MW', currency: 'USD' } }
]);

// Shared CSV fixtures.
const simpleCsv =
  'id,group,amount,unit,currency\n' +
  'r1,north,10,MW,EUR\n' +
  'r2,north,20,MW,EUR\n' +
  'r3,south,30,MW,EUR\n';
const simpleCsvHash = sha256Of(simpleCsv);

const trickyCsvText =
  '\uFEFFid,label,amount,unit,currency\r\n' +
  '1,"Alpha, Inc.",10,MW,EUR\r\n' +
  '2,"Line one\nLine two",20,MW,EUR\r\n' +
  '3,"He said ""hi""",30,MW,EUR\r\n';
const trickyCsvBytes = Buffer.from(trickyCsvText, 'utf8');
const trickyCsvHash = sha256Of(trickyCsvBytes);

// Shared record fixtures for derived bindings.
const derivedView = makeResolved([
  { kind: 'metric', record: { id: 'm-a', value: 10 } },
  { kind: 'metric', record: { id: 'm-b', value: 20 } },
  { kind: 'metric', record: { id: 'm-part', value: 25 } },
  { kind: 'metric', record: { id: 'm-whole', value: 100 } },
  { kind: 'metric', record: { id: 'm-zero', value: 0 } },
  { kind: 'metric', record: { id: 'm-big', value: 1e308 } },
  { kind: 'metric', record: { id: 'm-dia', value: 10 } },
  { kind: 'metric', record: { id: 'm-eur', value: 10, unit: 'EUR', currency: 'EUR' } },
  { kind: 'metric', record: { id: 'm-eur2', value: 20, unit: 'EUR', currency: 'EUR' } },
  { kind: 'metric', record: { id: 'm-usd', value: 20, unit: 'EUR', currency: 'USD' } },
  { kind: 'metric', record: { id: 'm-mw', value: 5, unit: 'MW', currency: 'EUR' } },
  { kind: 'metric', record: { id: 'm-kw', value: 6, unit: 'kW', currency: 'EUR' } }
]);

function recordFigure(
  id: string,
  recordId: string,
  extra: Record<string, unknown> = {},
  kind = 'metric'
): Record<string, unknown> {
  return {
    id,
    ...extra,
    binding: { mode: 'record', kind, id: recordId, field: 'value' }
  };
}

function derivedFigure(
  id: string,
  binding: Record<string, unknown>,
  extra: Record<string, unknown> = {},
  withMeta = true
): Record<string, unknown> {
  return {
    id,
    ...extra,
    binding,
    ...(withMeta
      ? {
          reasoning: 'Computed from validated bound figures.',
          falsifiable_by: 'A corrected input value would change this result.'
        }
      : {})
  };
}

function manifestOf(figures: readonly unknown[]): string {
  return toYaml({ version: 1, figures });
}

// ---------------------------------------------------------------------------
// 1. Constants and parseStrictNumber
// ---------------------------------------------------------------------------

{
  assert('DEFAULT_FIGURES_FILE is data/figures.yaml', DEFAULT_FIGURES_FILE === 'data/figures.yaml', DEFAULT_FIGURES_FILE);
  assert('FIGURES_SCHEMA_VERSION is 1', FIGURES_SCHEMA_VERSION === 1, String(FIGURES_SCHEMA_VERSION));
  assert(
    'FIGURES_RULES exposes every rule id',
    FIGURES_RULES.manifest === 'FIG-MANIFEST' &&
      FIGURES_RULES.schema === 'FIG-SCHEMA' &&
      FIGURES_RULES.unbound === 'FIG-UNBOUND' &&
      FIGURES_RULES.duplicate === 'FIG-DUPLICATE' &&
      FIGURES_RULES.record === 'FIG-RECORD' &&
      FIGURES_RULES.field === 'FIG-FIELD' &&
      FIGURES_RULES.type === 'FIG-TYPE' &&
      FIGURES_RULES.unit === 'FIG-UNIT' &&
      FIGURES_RULES.currency === 'FIG-CURRENCY' &&
      FIGURES_RULES.path === 'FIG-PATH' &&
      FIGURES_RULES.csvIo === 'FIG-CSV-IO' &&
      FIGURES_RULES.csvHash === 'FIG-CSV-HASH' &&
      FIGURES_RULES.csvParse === 'FIG-CSV-PARSE' &&
      FIGURES_RULES.csvColumn === 'FIG-CSV-COLUMN' &&
      FIGURES_RULES.csvRow === 'FIG-CSV-ROW' &&
      FIGURES_RULES.csvValue === 'FIG-CSV-VALUE' &&
      FIGURES_RULES.derivedMeta === 'FIG-DERIVED-META' &&
      FIGURES_RULES.derivedBasis === 'FIG-DERIVED-BASIS' &&
      FIGURES_RULES.derivedRef === 'FIG-DERIVED-REF' &&
      FIGURES_RULES.cycle === 'FIG-CYCLE' &&
      FIGURES_RULES.derived === 'FIG-DERIVED',
    JSON.stringify(FIGURES_RULES)
  );
  const allRules = Object.values(FIGURES_RULES);
  assert('every FIGURES_RULES value is a unique FIG-* id', new Set(allRules).size === allRules.length && allRules.every((r) => /^FIG-/.test(r)));
}

{
  const valid: Array<[unknown, number]> = [
    [0, 0],
    [42, 42],
    [-3.5, -3.5],
    [1e3, 1000],
    ['42', 42],
    ['0', 0],
    ['-3.5', -3.5],
    ['+2.5', 2.5],
    ['.5', 0.5],
    ['1e3', 1000],
    ['1E-3', 0.001],
    ['400000000', 400000000]
  ];
  for (const [raw, expected] of valid) {
    const got = parseStrictNumber(raw);
    assert(`parseStrictNumber accepts ${JSON.stringify(raw)}`, got === expected, String(got));
  }

  const invalid: Array<[string, unknown]> = [
    ['NaN number', Number.NaN],
    ['Infinity number', Number.POSITIVE_INFINITY],
    ['-Infinity number', Number.NEGATIVE_INFINITY],
    ['empty string', ''],
    ['single space', ' '],
    ['padded number', ' 42 '],
    ['trailing space', '42 '],
    ['NaN string', 'NaN'],
    ['Infinity string', 'Infinity'],
    ['-Infinity string', '-Infinity'],
    ['overflow exponent', '1e309'],
    ['comma grouping', '1,000'],
    ['percent suffix', '12%'],
    ['hex literal', '0x10'],
    ['numeric separator', '1_000'],
    ['lone plus', '+'],
    ['lone dot', '.'],
    ['trailing dot', '1.'],
    ['boolean true', true],
    ['boolean false', false],
    ['null', null],
    ['undefined', undefined],
    ['object', {}],
    ['array value', [1]],
    ['number object', new Number(42)]
  ];
  for (const [label, raw] of invalid) {
    const got = parseStrictNumber(raw);
    assert(`parseStrictNumber rejects ${label}`, got === null, String(got));
  }
}

// ---------------------------------------------------------------------------
// 2. parseCsv
// ---------------------------------------------------------------------------

{
  const basic = parseCsv('a,b\n1,2\n3,4\n');
  assert(
    'parseCsv parses headers and rows',
    !('error' in basic) &&
      basic.headers.length === 2 &&
      basic.headers[0] === 'a' &&
      basic.headers[1] === 'b' &&
      basic.rows.length === 2 &&
      basic.rows[0].a === '1' &&
      basic.rows[1].b === '4',
    JSON.stringify(basic)
  );
  assert(
    'parseCsv rows are null-prototype objects',
    !('error' in basic) && Object.getPrototypeOf(basic.rows[0]) === null
  );

  for (const [label, text] of [
    ['LF', 'a,b\n1,2\n'],
    ['CRLF', 'a,b\r\n1,2\r\n'],
    ['CR', 'a,b\r1,2\r']
  ] as const) {
    const parsed = parseCsv(text);
    assert(
      `parseCsv supports ${label} line endings`,
      !('error' in parsed) && parsed.rows.length === 1 && parsed.rows[0].a === '1' && parsed.rows[0].b === '2',
      JSON.stringify(parsed)
    );
  }

  const bom = parseCsv('\uFEFFa,b\n1,2');
  assert(
    'parseCsv strips a leading BOM',
    !('error' in bom) && bom.headers[0] === 'a' && bom.headers[1] === 'b',
    JSON.stringify(bom)
  );

  const quoted = parseCsv('a,b\n"x,y",2\n"say ""hi""","line1\nline2"\n');
  assert(
    'parseCsv handles quoted commas, escaped quotes and embedded newlines',
    !('error' in quoted) &&
      quoted.rows.length === 2 &&
      quoted.rows[0].a === 'x,y' &&
      quoted.rows[0].b === '2' &&
      quoted.rows[1].a === 'say "hi"' &&
      quoted.rows[1].b === 'line1\nline2',
    JSON.stringify(quoted)
  );

  const headerOnly = parseCsv('a,b\n');
  assert(
    'parseCsv accepts a header-only file with zero rows',
    !('error' in headerOnly) && headerOnly.rows.length === 0 && headerOnly.headers.length === 2,
    JSON.stringify(headerOnly)
  );

  const proto = parseCsv('__proto__,constructor,prototype\n1,2,3\n');
  const protoRow = 'error' in proto ? undefined : (proto.rows[0] as unknown as Record<string, string>);
  assert(
    'parseCsv handles __proto__ headers without pollution',
    !('error' in proto) &&
      protoRow !== undefined &&
      Object.getPrototypeOf(protoRow) === null &&
      Object.prototype.hasOwnProperty.call(protoRow, '__proto__') &&
      protoRow['__proto__'] === '1' &&
      protoRow['constructor'] === '2' &&
      protoRow['prototype'] === '3' &&
      ({} as Record<string, unknown>).polluted === undefined,
    JSON.stringify(proto)
  );

  const invalidCsv: Array<[string, string]> = [
    ['empty file', ''],
    ['unclosed quote', 'a,b\n"oops,2\n'],
    ['stray quote in unquoted field', 'a,b\n1,x"y\n'],
    ['trailing junk after quote', 'a,b\n"x"junk,2\n'],
    ['too few columns', 'a,b\n1\n'],
    ['too many columns', 'a,b\n1,2,3\n'],
    ['duplicate header', 'a,a\n1,2\n'],
    ['empty header', 'a,\n1,2\n'],
    ['whitespace header', 'a,   \n1,2\n']
  ];
  for (const [label, text] of invalidCsv) {
    const parsed = parseCsv(text);
    assert(`parseCsv rejects ${label}`, 'error' in parsed, JSON.stringify(parsed));
  }
}

// ---------------------------------------------------------------------------
// 3. Manifest presence and absence
// ---------------------------------------------------------------------------

{
  const work = mkdtempSync(join(tmpdir(), 'deepepisteme-figures-presence-'));
  try {
    assert('hasFiguresManifest is false when data/figures.yaml is absent', hasFiguresManifest(work) === false);
    mkdirSync(join(work, 'data'), { recursive: true });
    writeFileSync(join(work, 'data', 'figures.yaml'), 'version: 1\nfigures: []\n', 'utf8');
    assert('hasFiguresManifest is true when data/figures.yaml exists', hasFiguresManifest(work) === true);
    assert(
      'hasFiguresManifest honors a custom missing manifestPath',
      hasFiguresManifest(work, 'custom/other.yaml') === false
    );
    mkdirSync(join(work, 'custom'), { recursive: true });
    writeFileSync(join(work, 'custom', 'other.yaml'), 'version: 1\nfigures: []\n', 'utf8');
    assert(
      'hasFiguresManifest honors a custom present manifestPath',
      hasFiguresManifest(work, 'custom/other.yaml') === true
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

{
  const absentReal = runCase(null);
  assert(
    'absent manifest via real temp dir is a no-op',
    absentReal.error === undefined &&
      absentReal.result?.ok === true &&
      absentReal.result.present === false &&
      absentReal.result.findings.length === 0 &&
      absentReal.result.figures.length === 0,
    JSON.stringify(absentReal)
  );

  const absentInjected = runCase(null, { readFile: () => null });
  assert(
    'absent manifest via readFile returning null is a no-op',
    absentInjected.error === undefined &&
      absentInjected.result?.ok === true &&
      absentInjected.result.present === false &&
      absentInjected.result.findings.length === 0 &&
      absentInjected.result.figures.length === 0,
    JSON.stringify(absentInjected)
  );

  const missingExplicit = runCase(null, { manifestPath: 'data/custom-figures.yaml' });
  const missingRules = missingExplicit.result?.findings.map((f) => f.rule) ?? [];
  assert(
    'explicit missing manifestPath fails with FIG-MANIFEST',
    missingExplicit.error === undefined &&
      missingExplicit.result?.ok === false &&
      missingExplicit.result.present === false &&
      missingExplicit.result.figures.length === 0 &&
      missingRules.includes('FIG-MANIFEST'),
    JSON.stringify(missingExplicit)
  );

  const customPresent = runCase('version: 1\nfigures: []\n', { manifestPath: 'custom/figures.yaml' });
  assert(
    'explicit present manifestPath is read and accepted',
    customPresent.error === undefined &&
      customPresent.result?.ok === true &&
      customPresent.result.present === true &&
      customPresent.result.findings.length === 0,
    JSON.stringify(customPresent)
  );
}

// ---------------------------------------------------------------------------
// 4. Record bindings (positive)
// ---------------------------------------------------------------------------

{
  const manifest = manifestOf([
    {
      id: 'influence-strength',
      binding: { mode: 'record', kind: 'relationship', id: 'rel-voss', field: 'influence.strength' }
    },
    {
      id: 'rail-award',
      currency: 'EUR',
      binding: { mode: 'record', kind: 'contract', id: 'ctr-one', field: 'award.value' }
    },
    {
      id: 'root-currency-award',
      currency: 'EUR',
      binding: { mode: 'record', kind: 'contract', id: 'ctr-root-currency', field: 'award.value' }
    },
    {
      id: 'station-output',
      unit: 'MW',
      binding: { mode: 'record', kind: 'station', id: 'st-1', field: 'output' }
    }
  ]);
  const run = runCase(manifest, { resolved: recordView });
  const result = run.result;
  assert(
    'valid record bindings pass cleanly',
    run.error === undefined &&
      result?.ok === true &&
      result.present === true &&
      result.findings.length === 0 &&
      result.figures.length === 4,
    JSON.stringify(run)
  );
  assert(
    'record binding reads a numeric field',
    figureNumber(figureOf(result as CheckResult, 'influence-strength')) === 0.6,
    JSON.stringify(figureOf(result as CheckResult, 'influence-strength'))
  );
  assert(
    'record binding reads a nested strict numeric string',
    figureNumber(figureOf(result as CheckResult, 'rail-award')) === 400000000,
    JSON.stringify(figureOf(result as CheckResult, 'rail-award'))
  );
  assert(
    'record binding falls back to root currency when parent lacks it',
    figureNumber(figureOf(result as CheckResult, 'root-currency-award')) === 100,
    JSON.stringify(figureOf(result as CheckResult, 'root-currency-award'))
  );
  assert(
    'record binding reads a top-level field with unit',
    figureNumber(figureOf(result as CheckResult, 'station-output')) === 120,
    JSON.stringify(figureOf(result as CheckResult, 'station-output'))
  );
}

{
  const loaded = await loadDeployment(join(ROOT, 'examples', 'ruritania'));
  const checked = loaded.engine.check(loaded.raw, loaded.register);
  assert('ruritania resolves for figure checks', checked.resolved !== undefined, JSON.stringify(checked.findings));
  const manifest = manifestOf([
    {
      id: 'ruritania-rail-award',
      currency: 'EUR',
      binding: {
        mode: 'record',
        kind: 'contract',
        id: 'ctr-rail-concession-2024',
        field: 'award.value'
      }
    },
    {
      id: 'ruritania-press-award',
      currency: 'EUR',
      binding: {
        mode: 'record',
        kind: 'contract',
        id: 'ctr-ministry-press-2023',
        field: 'award.value'
      }
    }
  ]);
  const run = runCase(manifest, { resolved: checked.resolved });
  assert(
    'real ruritania resolved view passes record bindings',
    run.error === undefined &&
      run.result?.ok === true &&
      run.result.findings.length === 0 &&
      run.result.figures.length === 2,
    JSON.stringify(run)
  );
  assert(
    'real ruritania award values resolve from numeric strings',
    figureNumber(figureOf(run.result as CheckResult, 'ruritania-rail-award')) === 400000000 &&
      figureNumber(figureOf(run.result as CheckResult, 'ruritania-press-award')) === 25000,
    JSON.stringify(run.result?.figures)
  );
}

// ---------------------------------------------------------------------------
// 5. CSV bindings (positive)
// ---------------------------------------------------------------------------

{
  const manifest = manifestOf([
    {
      id: 'all-amounts',
      binding: { mode: 'csv', file: 'data/simple.csv', sha256: simpleCsvHash, column: 'amount' }
    },
    {
      id: 'row-amount',
      binding: {
        mode: 'csv',
        file: 'data/simple.csv',
        sha256: simpleCsvHash,
        column: 'amount',
        row: 0,
        expected: 10
      }
    },
    {
      id: 'north-amounts',
      binding: {
        mode: 'csv',
        file: 'data/simple.csv',
        sha256: simpleCsvHash,
        column: 'amount',
        filter: { column: 'group', equals: 'north' }
      }
    },
    {
      id: 'r2-amount',
      binding: {
        mode: 'csv',
        file: 'data/simple.csv',
        sha256: simpleCsvHash,
        column: 'amount',
        filter: { column: 'id', equals: 'r2' },
        expected: 20
      }
    },
    {
      id: 'checked-metadata',
      unit: 'MW',
      currency: 'EUR',
      binding: {
        mode: 'csv',
        file: 'data/simple.csv',
        sha256: simpleCsvHash,
        column: 'amount',
        unit_column: 'unit',
        currency_column: 'currency'
      }
    },
    {
      id: 'upper-hash',
      binding: {
        mode: 'csv',
        file: 'data/simple.csv',
        sha256: simpleCsvHash.toUpperCase(),
        column: 'amount',
        row: 2,
        expected: 30
      }
    }
  ]);
  const run = runCase(manifest, { files: { 'data/simple.csv': simpleCsv } });
  const result = run.result;
  assert(
    'valid CSV bindings pass cleanly',
    run.error === undefined &&
      result?.ok === true &&
      result.findings.length === 0 &&
      result.figures.length === 6,
    JSON.stringify(run)
  );
  assert(
    'CSV whole column returns a numeric series',
    sameNumbers(figureSeries(figureOf(result as CheckResult, 'all-amounts')), [10, 20, 30]),
    JSON.stringify(figureOf(result as CheckResult, 'all-amounts'))
  );
  assert(
    'CSV row selector returns a scalar matching expected',
    figureNumber(figureOf(result as CheckResult, 'row-amount')) === 10,
    JSON.stringify(figureOf(result as CheckResult, 'row-amount'))
  );
  assert(
    'CSV filter matching multiple rows returns a series',
    sameNumbers(figureSeries(figureOf(result as CheckResult, 'north-amounts')), [10, 20]),
    JSON.stringify(figureOf(result as CheckResult, 'north-amounts'))
  );
  assert(
    'CSV filter matching one row returns a scalar matching expected',
    figureNumber(figureOf(result as CheckResult, 'r2-amount')) === 20,
    JSON.stringify(figureOf(result as CheckResult, 'r2-amount'))
  );
  assert(
    'CSV unit_column and currency_column matching the figure pass',
    sameNumbers(figureSeries(figureOf(result as CheckResult, 'checked-metadata')), [10, 20, 30]),
    JSON.stringify(figureOf(result as CheckResult, 'checked-metadata'))
  );
  assert(
    'CSV SHA-256 accepts uppercase hex',
    figureNumber(figureOf(result as CheckResult, 'upper-hash')) === 30,
    JSON.stringify(figureOf(result as CheckResult, 'upper-hash'))
  );
}

{
  const manifest = manifestOf([
    {
      id: 'tricky-amounts',
      binding: { mode: 'csv', file: 'data/tricky.csv', sha256: trickyCsvHash, column: 'amount' }
    },
    {
      id: 'quoted-comma',
      binding: {
        mode: 'csv',
        file: 'data/tricky.csv',
        sha256: trickyCsvHash,
        column: 'amount',
        filter: { column: 'label', equals: 'Alpha, Inc.' },
        expected: 10
      }
    },
    {
      id: 'embedded-newline',
      binding: {
        mode: 'csv',
        file: 'data/tricky.csv',
        sha256: trickyCsvHash,
        column: 'amount',
        filter: { column: 'label', equals: 'Line one\nLine two' },
        expected: 20
      }
    },
    {
      id: 'escaped-quotes',
      binding: {
        mode: 'csv',
        file: 'data/tricky.csv',
        sha256: trickyCsvHash,
        column: 'amount',
        filter: { column: 'label', equals: 'He said "hi"' },
        expected: 30
      }
    }
  ]);
  const run = runCase(manifest, { files: { 'data/tricky.csv': trickyCsvBytes } });
  const result = run.result;
  assert(
    'CSV with BOM, CRLF, quoted commas, newlines and escaped quotes passes with raw-byte hash',
    run.error === undefined &&
      result?.ok === true &&
      result.findings.length === 0 &&
      sameNumbers(figureSeries(figureOf(result, 'tricky-amounts')), [10, 20, 30]) &&
      figureNumber(figureOf(result, 'quoted-comma')) === 10 &&
      figureNumber(figureOf(result, 'embedded-newline')) === 20 &&
      figureNumber(figureOf(result, 'escaped-quotes')) === 30,
    JSON.stringify(run)
  );
}

// ---------------------------------------------------------------------------
// 6. Derived bindings (positive)
// ---------------------------------------------------------------------------

{
  const manifest = manifestOf([
    recordFigure('a', 'm-a'),
    recordFigure('b', 'm-b'),
    recordFigure('part', 'm-part'),
    recordFigure('whole', 'm-whole'),
    recordFigure('dia-base', 'm-dia'),
    recordFigure('eur-a', 'm-eur', { unit: 'EUR', currency: 'EUR' }),
    recordFigure('eur-b', 'm-eur2', { unit: 'EUR', currency: 'EUR' }),
    {
      id: 'series',
      binding: { mode: 'csv', file: 'data/simple.csv', sha256: simpleCsvHash, column: 'amount' }
    },
    derivedFigure('sum-ab', { mode: 'derived', op: 'sum', inputs: ['a', 'b'] }),
    derivedFigure('diff-ba', { mode: 'derived', op: 'diff', inputs: ['b', 'a'] }),
    derivedFigure('ratio-ab', { mode: 'derived', op: 'ratio', inputs: ['a', 'b'] }),
    derivedFigure('percent-part', { mode: 'derived', op: 'percent', inputs: ['part', 'whole'] }),
    derivedFigure('scale-a', { mode: 'derived', op: 'scale', input: 'a', factor: 2 }),
    derivedFigure('sum-series', { mode: 'derived', op: 'sum', inputs: ['series'] }),
    derivedFigure('scale-series', { mode: 'derived', op: 'scale', input: 'series', factor: 2 }),
    derivedFigure(
      'eur-sum',
      { mode: 'derived', op: 'sum', inputs: ['eur-a', 'eur-b'] },
      { unit: 'EUR', currency: 'EUR' }
    ),
    derivedFigure(
      'eur-scaled',
      { mode: 'derived', op: 'scale', input: 'eur-a', factor: 0.001 },
      { unit: 'thousand EUR', currency: 'EUR' }
    ),
    derivedFigure('dia-b', { mode: 'derived', op: 'scale', input: 'dia-base', factor: 2 }),
    derivedFigure('dia-c', { mode: 'derived', op: 'scale', input: 'dia-base', factor: 3 }),
    derivedFigure('dia-sum', { mode: 'derived', op: 'sum', inputs: ['dia-b', 'dia-c'] })
  ]);
  const run = runCase(manifest, {
    resolved: derivedView,
    files: { 'data/simple.csv': simpleCsv }
  });
  const result = run.result;
  assert(
    'valid derived bindings pass cleanly',
    run.error === undefined &&
      result?.ok === true &&
      result.findings.length === 0 &&
      result.figures.length === 20,
    JSON.stringify(run)
  );

  const expectedNumbers: Array<[string, number]> = [
    ['sum-ab', 30],
    ['diff-ba', 10],
    ['ratio-ab', 0.5],
    ['percent-part', 25],
    ['scale-a', 20],
    ['sum-series', 60],
    ['eur-sum', 30],
    ['eur-scaled', 0.01],
    ['dia-sum', 50]
  ];
  for (const [id, expected] of expectedNumbers) {
    assert(
      `derived ${id} computes ${expected}`,
      figureNumber(figureOf(result as CheckResult, id)) === expected,
      JSON.stringify(figureOf(result as CheckResult, id))
    );
  }
  assert(
    'derived scale over a series scales every value',
    sameNumbers(figureSeries(figureOf(result as CheckResult, 'scale-series')), [20, 40, 60]),
    JSON.stringify(figureOf(result as CheckResult, 'scale-series'))
  );
  assert(
    'diamond DAG passes without a false cycle error',
    figureNumber(figureOf(result as CheckResult, 'dia-b')) === 20 &&
      figureNumber(figureOf(result as CheckResult, 'dia-c')) === 30 &&
      figureNumber(figureOf(result as CheckResult, 'dia-sum')) === 50,
    JSON.stringify(result?.figures)
  );

  const derivedIds = [
    'sum-ab',
    'diff-ba',
    'ratio-ab',
    'percent-part',
    'scale-a',
    'sum-series',
    'scale-series',
    'eur-sum',
    'eur-scaled',
    'dia-b',
    'dia-c',
    'dia-sum'
  ];
  for (const id of derivedIds) {
    const fig = figureOf(result as CheckResult, id);
    assert(
      `derived ${id} is automatically tagged basis inferred`,
      fig?.basis === 'inferred',
      JSON.stringify(fig)
    );
  }
}

// ---------------------------------------------------------------------------
// 7. Negative fixtures: manifest, schema, unbound literals, record bindings
// ---------------------------------------------------------------------------

{
  expectFinding('malformed YAML syntax', 'version: 1\nfigures: [\n', 'FIG-MANIFEST');
  expectFinding('empty YAML', '', 'FIG-SCHEMA');
  expectFinding('list YAML root', '- id: hand-typed\n  value: 42\n', 'FIG-SCHEMA');
  expectFinding('scalar YAML root', 'just a scalar\n', 'FIG-SCHEMA');
  expectFinding('wrong schema version', toYaml({ version: 2, figures: [] }), 'FIG-SCHEMA');
  expectFinding('missing schema version', toYaml({ figures: [] }), 'FIG-SCHEMA');
  expectFinding(
    'undeclared root key',
    toYaml({ version: 1, figures: [], extra: true }),
    'FIG-SCHEMA'
  );
}

{
  const duplicate = manifestOf([
    recordFigure('dup', 'm-a'),
    recordFigure('dup', 'm-b')
  ]);
  expectFinding('duplicate figure id', duplicate, 'FIG-DUPLICATE', { resolved: derivedView });

  expectFinding(
    'undeclared figure key',
    manifestOf([
      {
        id: 'extra-key',
        extra: true,
        binding: { mode: 'record', kind: 'metric', id: 'm-a', field: 'value' }
      }
    ]),
    'FIG-SCHEMA',
    { resolved: derivedView }
  );

  expectFinding(
    'undeclared record binding key',
    manifestOf([
      {
        id: 'extra-record-key',
        binding: {
          mode: 'record',
          kind: 'metric',
          id: 'm-a',
          field: 'value',
          extra: true
        }
      }
    ]),
    'FIG-SCHEMA',
    { resolved: derivedView }
  );

  expectFinding(
    'undeclared csv binding key',
    manifestOf([
      {
        id: 'extra-csv-key',
        binding: {
          mode: 'csv',
          file: 'data/simple.csv',
          sha256: simpleCsvHash,
          column: 'amount',
          extra: true
        }
      }
    ]),
    'FIG-SCHEMA',
    { files: { 'data/simple.csv': simpleCsv } }
  );

  expectFinding(
    'undeclared derived binding key',
    manifestOf([
      recordFigure('a', 'm-a'),
      derivedFigure(
        'bad-derived-key',
        { mode: 'derived', op: 'scale', input: 'a', factor: 2, extra: true }
      )
    ]),
    'FIG-SCHEMA',
    { resolved: derivedView }
  );
}

{
  const unboundFigureKeys: Array<[string, unknown]> = [
    ['value', 42],
    ['values', [1, 2]],
    ['literal', 5],
    ['number', 3],
    ['numbers', [1, 2]],
    ['data', [1, 2]],
    ['amount', 4],
    ['series', [1, 2]]
  ];
  for (const [key, value] of unboundFigureKeys) {
    expectFinding(
      `figure unbound literal key ${key}`,
      manifestOf([{ id: 'unbound', [key]: value }]),
      'FIG-UNBOUND'
    );
  }

  for (const mode of ['literal', 'static', 'inline', 'raw'] as const) {
    expectFinding(
      `binding mode ${mode} is unbound`,
      manifestOf([{ id: 'unbound-mode', binding: { mode, value: 42 } }]),
      'FIG-UNBOUND'
    );
  }

  expectFinding(
    'bare number in figures list',
    toYaml({ version: 1, figures: [42] }),
    'FIG-UNBOUND'
  );

  expectFinding(
    'literal key inside record binding',
    manifestOf([
      {
        id: 'literal-in-binding',
        binding: {
          mode: 'record',
          kind: 'metric',
          id: 'm-a',
          field: 'value',
          literal: 5
        }
      }
    ]),
    'FIG-UNBOUND',
    { resolved: derivedView }
  );

  expectFinding(
    'raw number inside derived inputs',
    manifestOf([
      recordFigure('a', 'm-a'),
      derivedFigure('raw-input', { mode: 'derived', op: 'sum', inputs: [42, 'a'] })
    ]),
    'FIG-UNBOUND',
    { resolved: derivedView }
  );
}

{
  expectFinding(
    'missing record',
    manifestOf([
      {
        id: 'missing-record',
        binding: { mode: 'record', kind: 'contract', id: 'no-such', field: 'award.value' }
      }
    ]),
    'FIG-RECORD',
    { resolved: recordView }
  );

  expectFinding(
    'missing field',
    manifestOf([
      {
        id: 'missing-field',
        binding: { mode: 'record', kind: 'contract', id: 'ctr-one', field: 'award.missing' }
      }
    ]),
    'FIG-FIELD',
    { resolved: recordView }
  );
}

{
  const protoView = makeResolved([
    { kind: 'metric', record: { id: 'proto', value: 1, a: { b: 2 } } }
  ]);
  for (const field of [
    '__proto__.polluted',
    'constructor.prototype',
    'prototype.polluted',
    'a..b',
    '.a',
    'a.'
  ]) {
    expectFinding(
      `forbidden record field path ${field}`,
      manifestOf([
        {
          id: 'bad-path',
          binding: { mode: 'record', kind: 'metric', id: 'proto', field }
        }
      ]),
      'FIG-FIELD',
      { resolved: protoView }
    );
  }
}

{
  const invalidRecordValues: Array<[string, unknown]> = [
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['-Infinity', Number.NEGATIVE_INFINITY],
    ['1e309 string', '1e309'],
    ['empty string', ''],
    ['spaces string', '   '],
    ['comma string', '1,000'],
    ['percent string', '12%'],
    ['true', true],
    ['null', null],
    ['object', { nested: 1 }],
    ['array', [1, 2]]
  ];
  for (const [label, badValue] of invalidRecordValues) {
    const view = makeResolved([
      { kind: 'metric', record: { id: 'bad', value: badValue } }
    ]);
    expectFinding(
      `invalid numeric record value ${label}`,
      manifestOf([
        {
          id: 'bad-number',
          binding: { mode: 'record', kind: 'metric', id: 'bad', field: 'value' }
        }
      ]),
      'FIG-TYPE',
      { resolved: view }
    );
  }
}

{
  expectFinding(
    'record unit mismatch',
    manifestOf([
      { id: 'u', unit: 'MW', binding: { mode: 'record', kind: 'metric', id: 'u', field: 'value' } }
    ]),
    'FIG-UNIT',
    { resolved: makeResolved([{ kind: 'metric', record: { id: 'u', value: 5, unit: 'kW' } }]) }
  );

  expectFinding(
    'record missing unit',
    manifestOf([
      { id: 'u', unit: 'MW', binding: { mode: 'record', kind: 'metric', id: 'u', field: 'value' } }
    ]),
    'FIG-UNIT',
    { resolved: makeResolved([{ kind: 'metric', record: { id: 'u', value: 5 } }]) }
  );

  expectFinding(
    'record currency mismatch',
    manifestOf([
      {
        id: 'c',
        currency: 'EUR',
        binding: { mode: 'record', kind: 'metric', id: 'c', field: 'value' }
      }
    ]),
    'FIG-CURRENCY',
    {
      resolved: makeResolved([
        { kind: 'metric', record: { id: 'c', value: 5, currency: 'USD' } }
      ])
    }
  );

  expectFinding(
    'record missing currency',
    manifestOf([
      {
        id: 'c',
        currency: 'EUR',
        binding: { mode: 'record', kind: 'metric', id: 'c', field: 'value' }
      }
    ]),
    'FIG-CURRENCY',
    { resolved: makeResolved([{ kind: 'metric', record: { id: 'c', value: 5 } }]) }
  );

  expectFinding(
    'nested record parent currency mismatch',
    manifestOf([
      {
        id: 'c',
        currency: 'EUR',
        binding: { mode: 'record', kind: 'contract', id: 'c', field: 'award.value' }
      }
    ]),
    'FIG-CURRENCY',
    {
      resolved: makeResolved([
        {
          kind: 'contract',
          record: { id: 'c', award: { value: '5', currency: 'USD' } }
        }
      ])
    }
  );
}

// ---------------------------------------------------------------------------
// 8. Negative fixtures: CSV bindings
// ---------------------------------------------------------------------------

{
  expectFinding(
    'tampered CSV byte',
    manifestOf([
      {
        id: 'tampered',
        binding: {
          mode: 'csv',
          file: 'data/simple.csv',
          sha256: simpleCsvHash,
          column: 'amount'
        }
      }
    ]),
    'FIG-CSV-HASH',
    {
      files: {
        'data/simple.csv': simpleCsv.replace('r1,north,10', 'r1,north,11')
      }
    }
  );

  expectFinding(
    'missing CSV file',
    manifestOf([
      {
        id: 'missing-csv',
        binding: {
          mode: 'csv',
          file: 'data/missing.csv',
          sha256: simpleCsvHash,
          column: 'amount'
        }
      }
    ]),
    'FIG-CSV-IO'
  );

  {
    const manifest = manifestOf([
      {
        id: 'missing-csv-readfile',
        binding: {
          mode: 'csv',
          file: 'data/missing.csv',
          sha256: simpleCsvHash,
          column: 'amount'
        }
      }
    ]);
    const run = runCase(manifest, {
      readFile: (relativePath) =>
        relativePath.endsWith('figures.yaml') ? Buffer.from(manifest, 'utf8') : null
    });
    const rules = run.result?.findings.map((f) => f.rule) ?? [];
    assert(
      'missing CSV file returned null by readFile fails with FIG-CSV-IO',
      run.error === undefined &&
        run.result?.ok === false &&
        rules.includes('FIG-CSV-IO'),
      JSON.stringify(run)
    );
  }

  const invalidUtf8 = Buffer.from([0x69, 0x64, 0x2c, 0x76, 0x0a, 0x31, 0x2c, 0xff, 0x0a]);
  expectFinding(
    'invalid UTF-8 bytes in CSV',
    manifestOf([
      {
        id: 'bad-utf8',
        binding: {
          mode: 'csv',
          file: 'data/bad-utf8.csv',
          sha256: sha256Of(invalidUtf8),
          column: 'v'
        }
      }
    ]),
    'FIG-CSV-PARSE',
    { files: { 'data/bad-utf8.csv': invalidUtf8 } }
  );
}

{
  const malformedCsv: Array<[string, string]> = [
    ['unclosed quote', 'id,v\n1,"oops\n'],
    ['stray quote', 'id,v\n1,x"y\n'],
    ['trailing junk after quote', 'id,v\n1,"x"junk\n'],
    ['wrong column count', 'id,v\n1\n'],
    ['duplicate header', 'id,id\n1,2\n'],
    ['blank header', 'id,\n1,2\n'],
    ['empty CSV', '']
  ];
  for (const [label, content] of malformedCsv) {
    expectFinding(
      `malformed CSV ${label}`,
      manifestOf([
        {
          id: 'bad-csv',
          binding: {
            mode: 'csv',
            file: 'data/bad.csv',
            sha256: sha256Of(content),
            column: 'v'
          }
        }
      ]),
      'FIG-CSV-PARSE',
      { files: { 'data/bad.csv': content } }
    );
  }
}

{
  const csvBinding = (extra: Record<string, unknown>): string =>
    manifestOf([
      {
        id: 'csv-figure',
        binding: {
          mode: 'csv',
          file: 'data/simple.csv',
          sha256: simpleCsvHash,
          column: 'amount',
          ...extra
        }
      }
    ]);
  const files = { 'data/simple.csv': simpleCsv };

  expectFinding(
    'CSV missing column',
    manifestOf([
      {
        id: 'missing-column',
        binding: {
          mode: 'csv',
          file: 'data/simple.csv',
          sha256: simpleCsvHash,
          column: 'missing'
        }
      }
    ]),
    'FIG-CSV-COLUMN',
    { files }
  );

  expectFinding(
    'CSV missing filter column',
    csvBinding({ filter: { column: 'missing', equals: 'x' } }),
    'FIG-CSV-COLUMN',
    { files }
  );

  expectFinding(
    'CSV row out of range',
    csvBinding({ row: 99 }),
    'FIG-CSV-ROW',
    { files }
  );

  expectFinding(
    'CSV negative row rejected',
    csvBinding({ row: -1 }),
    ['FIG-SCHEMA', 'FIG-CSV-ROW'],
    { files }
  );

  expectFinding(
    'CSV negative fractional row rejected as schema error',
    csvBinding({ row: -1.5 }),
    'FIG-SCHEMA',
    { files }
  );

  expectFinding(
    'CSV filter matches zero rows',
    csvBinding({ filter: { column: 'group', equals: 'west' } }),
    ['FIG-CSV-ROW', 'FIG-CSV-VALUE'],
    { files }
  );

  const headerOnly = 'id,amount\n';
  expectFinding(
    'CSV empty data rows for a series',
    manifestOf([
      {
        id: 'empty-series',
        binding: {
          mode: 'csv',
          file: 'data/header-only.csv',
          sha256: sha256Of(headerOnly),
          column: 'amount'
        }
      }
    ]),
    ['FIG-CSV-ROW', 'FIG-CSV-VALUE'],
    { files: { 'data/header-only.csv': headerOnly } }
  );

  expectFinding(
    'CSV scalar expected mismatch',
    csvBinding({ row: 0, expected: 999 }),
    'FIG-CSV-VALUE',
    { files }
  );

  expectFinding(
    'CSV series expected value mismatch',
    csvBinding({ expected: [10, 20, 99] }),
    'FIG-CSV-VALUE',
    { files }
  );

  expectFinding(
    'CSV series expected length mismatch',
    csvBinding({ expected: [10, 20] }),
    'FIG-CSV-VALUE',
    { files }
  );

  expectFinding(
    'CSV row and filter together are rejected',
    csvBinding({ row: 0, filter: { column: 'id', equals: 'r1' } }),
    ['FIG-SCHEMA', 'FIG-CSV-ROW'],
    { files }
  );

  expectFinding(
    'CSV binding missing sha256',
    manifestOf([
      {
        id: 'no-hash',
        binding: {
          mode: 'csv',
          file: 'data/simple.csv',
          column: 'amount'
        }
      }
    ]),
    ['FIG-SCHEMA', 'FIG-CSV-HASH'],
    { files }
  );

  expectFinding(
    'CSV binding malformed sha256',
    manifestOf([
      {
        id: 'bad-hash',
        binding: {
          mode: 'csv',
          file: 'data/simple.csv',
          sha256: 'not-a-checksum',
          column: 'amount'
        }
      }
    ]),
    ['FIG-SCHEMA', 'FIG-CSV-HASH'],
    { files }
  );
}

{
  const mixedUnitCsv =
    'id,group,amount,unit,currency\n' +
    'r1,north,10,MW,EUR\n' +
    'r2,north,20,kW,EUR\n';
  expectFinding(
    'CSV mixed unit_column values',
    manifestOf([
      {
        id: 'mixed-unit',
        unit: 'MW',
        currency: 'EUR',
        binding: {
          mode: 'csv',
          file: 'data/mixed-unit.csv',
          sha256: sha256Of(mixedUnitCsv),
          column: 'amount',
          unit_column: 'unit',
          currency_column: 'currency'
        }
      }
    ]),
    'FIG-UNIT',
    { files: { 'data/mixed-unit.csv': mixedUnitCsv } }
  );

  const mixedCurrencyCsv =
    'id,group,amount,unit,currency\n' +
    'r1,north,10,MW,EUR\n' +
    'r2,north,20,MW,USD\n';
  expectFinding(
    'CSV mixed currency_column values',
    manifestOf([
      {
        id: 'mixed-currency',
        unit: 'MW',
        currency: 'EUR',
        binding: {
          mode: 'csv',
          file: 'data/mixed-currency.csv',
          sha256: sha256Of(mixedCurrencyCsv),
          column: 'amount',
          unit_column: 'unit',
          currency_column: 'currency'
        }
      }
    ]),
    'FIG-CURRENCY',
    { files: { 'data/mixed-currency.csv': mixedCurrencyCsv } }
  );
}

{
  const invalidCells: Array<[string, string]> = [
    ['NaN', 'NaN'],
    ['Infinity', 'Infinity'],
    ['-Infinity', '-Infinity'],
    ['1e309', '1e309'],
    ['empty cell', ''],
    ['spaces cell', '   '],
    ['comma cell', '1,000'],
    ['percent cell', '12%'],
    ['boolean text', 'true']
  ];
  for (const [label, cell] of invalidCells) {
    const content = `id,v\n1,${csvCell(cell)}\n`;
    expectFinding(
      `CSV invalid numeric cell ${label}`,
      manifestOf([
        {
          id: 'bad-cell',
          binding: {
            mode: 'csv',
            file: 'data/bad-cell.csv',
            sha256: sha256Of(content),
            column: 'v'
          }
        }
      ]),
      'FIG-TYPE',
      { files: { 'data/bad-cell.csv': content } }
    );
  }
}

// ---------------------------------------------------------------------------
// 9. Negative fixtures: path traversal and symlink escape
// ---------------------------------------------------------------------------

{
  const maliciousPaths = [
    '../secret.csv',
    'data/../../secret.csv',
    '/etc/passwd',
    'C:\\Windows\\win.ini',
    'data\\macro.csv',
    'data/foo\0bar.csv'
  ];
  const work = mkdtempSync(join(tmpdir(), 'deepepisteme-figures-path-inject-'));
  try {
    mkdirSync(join(work, 'data'), { recursive: true });
    for (const bad of maliciousPaths) {
      const manifest = manifestOf([
        {
          id: 'path-figure',
          binding: {
            mode: 'csv',
            file: bad,
            sha256: simpleCsvHash,
            column: 'amount'
          }
        }
      ]);
      writeFileSync(join(work, 'data', 'figures.yaml'), manifest, 'utf8');
      const calls: string[] = [];
      const readFile = (relativePath: string): Buffer | Uint8Array | null => {
        calls.push(relativePath);
        if (relativePath.endsWith('figures.yaml')) return Buffer.from(manifest, 'utf8');
        return Buffer.from(simpleCsv, 'utf8');
      };
      let thrown = '';
      let result: CheckResult | undefined;
      try {
        result = checkFigures({
          dir: work,
          resolved: emptyResolved,
          readFile
        });
      } catch (err) {
        thrown = err instanceof Error ? err.message : String(err);
      }
      const rules = result?.findings.map((f) => f.rule) ?? [];
      const calledBad = calls.some((call) => call === bad);
      assert(
        `injectable readFile path traversal rejected: ${JSON.stringify(bad)}`,
        thrown === '' &&
          result?.ok === false &&
          rules.includes('FIG-PATH') &&
          !calledBad,
        `thrown=${thrown} findings=${JSON.stringify(result?.findings)} calls=${JSON.stringify(calls)}`
      );
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

{
  const work = mkdtempSync(join(tmpdir(), 'deepepisteme-figures-path-real-'));
  try {
    const deploy = join(work, 'deploy');
    mkdirSync(join(deploy, 'data'), { recursive: true });
    writeFileSync(join(work, 'secret.csv'), simpleCsv, 'utf8');

    const maliciousPaths = [
      '../secret.csv',
      'data/../../secret.csv',
      '/etc/passwd',
      'C:\\Windows\\win.ini',
      'data\\macro.csv',
      'data/foo\0bar.csv'
    ];
    for (const bad of maliciousPaths) {
      const manifest = manifestOf([
        {
          id: 'path-figure',
          binding: {
            mode: 'csv',
            file: bad,
            sha256: simpleCsvHash,
            column: 'amount'
          }
        }
      ]);
      writeFileSync(join(deploy, 'data', 'figures.yaml'), manifest, 'utf8');
      const result = checkFigures({ dir: deploy, resolved: emptyResolved });
      const rules = result.findings.map((f) => f.rule);
      assert(
        `real filesystem path traversal rejected: ${JSON.stringify(bad)}`,
        result.ok === false && rules.includes('FIG-PATH'),
        JSON.stringify(result.findings)
      );
    }

    symlinkSync(join(work, 'secret.csv'), join(deploy, 'data', 'link.csv'), 'file');
    const symlinkManifest = manifestOf([
      {
        id: 'symlink-figure',
        binding: {
          mode: 'csv',
          file: 'data/link.csv',
          sha256: simpleCsvHash,
          column: 'amount'
        }
      }
    ]);
    writeFileSync(join(deploy, 'data', 'figures.yaml'), symlinkManifest, 'utf8');
    const symlinkResult = checkFigures({ dir: deploy, resolved: emptyResolved });
    assert(
      'real symlink escaping the deployment dir is rejected with FIG-PATH',
      symlinkResult.ok === false && symlinkResult.findings.some((f) => f.rule === 'FIG-PATH'),
      JSON.stringify(symlinkResult.findings)
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// 10. Negative fixtures: derived bindings
// ---------------------------------------------------------------------------

{
  expectFinding(
    'derived self-cycle',
    manifestOf([
      derivedFigure('a', { mode: 'derived', op: 'scale', input: 'a', factor: 1 })
    ]),
    'FIG-CYCLE',
    { resolved: derivedView }
  );

  expectFinding(
    'derived two-node cycle',
    manifestOf([
      derivedFigure('a', { mode: 'derived', op: 'scale', input: 'b', factor: 1 }),
      derivedFigure('b', { mode: 'derived', op: 'scale', input: 'a', factor: 1 })
    ]),
    'FIG-CYCLE',
    { resolved: derivedView }
  );

  expectFinding(
    'derived three-node cycle',
    manifestOf([
      derivedFigure('a', { mode: 'derived', op: 'scale', input: 'b', factor: 1 }),
      derivedFigure('b', { mode: 'derived', op: 'scale', input: 'c', factor: 1 }),
      derivedFigure('c', { mode: 'derived', op: 'scale', input: 'a', factor: 1 })
    ]),
    'FIG-CYCLE',
    { resolved: derivedView }
  );
}

{
  const base = recordFigure('a', 'm-a');
  const metaCases: Array<[string, Record<string, unknown>]> = [
    ['missing reasoning', { falsifiable_by: 'A correction would change this.' }],
    ['blank reasoning', { reasoning: '   ', falsifiable_by: 'A correction would change this.' }],
    ['missing falsifiable_by', { reasoning: 'Computed from validated records.' }],
    ['blank falsifiable_by', { reasoning: 'Computed from validated records.', falsifiable_by: '  ' }]
  ];
  for (const [label, fields] of metaCases) {
    const figure: Record<string, unknown> = {
      id: 'meta',
      ...fields,
      binding: { mode: 'derived', op: 'scale', input: 'a', factor: 2 }
    };
    expectFinding(
      `derived ${label}`,
      manifestOf([base, figure]),
      'FIG-DERIVED-META',
      { resolved: derivedView }
    );
  }

  expectFinding(
    'derived authored with documented basis',
    manifestOf([
      base,
      derivedFigure(
        'documented',
        { mode: 'derived', op: 'scale', input: 'a', factor: 2 },
        { basis: 'documented' }
      )
    ]),
    'FIG-DERIVED-BASIS',
    { resolved: derivedView }
  );

  expectFinding(
    'derived missing input reference',
    manifestOf([
      base,
      derivedFigure('missing-ref', { mode: 'derived', op: 'scale', input: 'nope', factor: 2 })
    ]),
    'FIG-DERIVED-REF',
    { resolved: derivedView }
  );
}

{
  const base = recordFigure('a', 'm-a');
  const zero = recordFigure('zero', 'm-zero');
  expectFinding(
    'derived ratio division by zero',
    manifestOf([
      base,
      zero,
      derivedFigure('ratio-zero', { mode: 'derived', op: 'ratio', inputs: ['a', 'zero'] })
    ]),
    'FIG-DERIVED',
    { resolved: derivedView }
  );

  expectFinding(
    'derived percent division by zero',
    manifestOf([
      base,
      zero,
      derivedFigure('percent-zero', { mode: 'derived', op: 'percent', inputs: ['a', 'zero'] })
    ]),
    'FIG-DERIVED',
    { resolved: derivedView }
  );

  expectFinding(
    'derived scale overflow to Infinity',
    manifestOf([
      recordFigure('big', 'm-big'),
      derivedFigure('scaled-infinity', { mode: 'derived', op: 'scale', input: 'big', factor: 10 })
    ]),
    'FIG-DERIVED',
    { resolved: derivedView }
  );
}

{
  const csvFigure = {
    id: 'series',
    binding: { mode: 'csv', file: 'data/simple.csv', sha256: simpleCsvHash, column: 'amount' }
  };
  const base = recordFigure('a', 'm-a');
  for (const op of ['diff', 'ratio', 'percent'] as const) {
    expectFinding(
      `derived ${op} rejects a series input`,
      manifestOf([
        base,
        csvFigure,
        derivedFigure('bad-series', { mode: 'derived', op, inputs: ['a', 'series'] })
      ]),
      'FIG-DERIVED',
      { resolved: derivedView, files: { 'data/simple.csv': simpleCsv } }
    );
  }
}

{
  const baseFigures = [
    recordFigure('eur', 'm-eur', { unit: 'EUR', currency: 'EUR' }),
    recordFigure('eur2', 'm-eur2', { unit: 'EUR', currency: 'EUR' }),
    recordFigure('usd', 'm-usd', { unit: 'EUR', currency: 'USD' })
  ];
  for (const op of ['sum', 'diff', 'percent', 'ratio'] as const) {
    expectFinding(
      `derived ${op} currency mismatch`,
      manifestOf([
        ...baseFigures,
        derivedFigure(
          'currency-mismatch',
          { mode: 'derived', op, inputs: ['eur', 'usd'] },
          { currency: 'EUR' }
        )
      ]),
      'FIG-CURRENCY',
      { resolved: derivedView }
    );
  }

  expectFinding(
    'derived scale currency mismatch',
    manifestOf([
      ...baseFigures,
      derivedFigure(
        'scale-currency',
        { mode: 'derived', op: 'scale', input: 'eur', factor: 2 },
        { unit: 'EUR', currency: 'USD' }
      )
    ]),
    'FIG-CURRENCY',
    { resolved: derivedView }
  );

  const unitFigures = [
    recordFigure('mw', 'm-mw', { unit: 'MW', currency: 'EUR' }),
    recordFigure('kw', 'm-kw', { unit: 'kW', currency: 'EUR' })
  ];
  for (const op of ['sum', 'diff'] as const) {
    expectFinding(
      `derived ${op} unit mismatch`,
      manifestOf([
        ...unitFigures,
        derivedFigure('unit-mismatch', { mode: 'derived', op, inputs: ['mw', 'kw'] })
      ]),
      'FIG-UNIT',
      { resolved: derivedView }
    );
  }

  expectFinding(
    'derived sum rejects tagged currency mixed with untagged input',
    manifestOf([
      recordFigure('eur', 'm-eur', { unit: 'EUR', currency: 'EUR' }),
      recordFigure('untagged', 'm-a'),
      derivedFigure(
        'mixed-tagged-currency',
        { mode: 'derived', op: 'sum', inputs: ['eur', 'untagged'] },
        { currency: 'EUR' }
      )
    ]),
    'FIG-CURRENCY',
    { resolved: derivedView }
  );

  expectFinding(
    'derived sum rejects tagged unit mixed with untagged input',
    manifestOf([
      recordFigure('mw', 'm-mw', { unit: 'MW', currency: 'EUR' }),
      recordFigure('untagged', 'm-a'),
      derivedFigure('mixed-tagged-unit', { mode: 'derived', op: 'sum', inputs: ['mw', 'untagged'] })
    ]),
    'FIG-UNIT',
    { resolved: derivedView }
  );
}

// ---------------------------------------------------------------------------
// 11. CLI integration on a temporary copy of examples/ruritania
// ---------------------------------------------------------------------------

function runCli(args: readonly string[]) {
  return spawnSync(process.execPath, [BIN, ...args], { cwd: ROOT, encoding: 'utf8' });
}

function makeRuritaniaCopy(work: string): string {
  const copy = join(work, 'ruritania');
  cpSync(join(ROOT, 'examples', 'ruritania'), copy, { recursive: true });
  const dep = readFileSync(join(copy, 'deployment.ts'), 'utf8');
  writeFileSync(
    join(copy, 'deployment.ts'),
    dep.replaceAll('../../src/', `${pathToFileURL(join(ROOT, 'src')).href}/`)
  );
  return copy;
}

{
  const work = mkdtempSync(join(tmpdir(), 'deepepisteme-figures-cli-'));
  try {
    const copy = makeRuritaniaCopy(work);
    const baseline = runCli(['check', join('examples', 'ruritania')]);
    const withoutManifest = runCli(['check', copy]);
    const normalized = withoutManifest.stdout.split(copy).join(join('examples', 'ruritania'));
    assert(
      'CLI check without data/figures.yaml exits 0 and matches baseline',
      baseline.status === 0 &&
        withoutManifest.status === 0 &&
        normalized === baseline.stdout &&
        withoutManifest.stderr === baseline.stderr &&
        !normalized.includes('FIG-'),
      `baseline=${baseline.status} run=${withoutManifest.status}\n${normalized}\n${withoutManifest.stderr}`
    );

    const csvText =
      'id,amount,currency\n' +
      'rail,400000000,EUR\n' +
      'press,25000,EUR\n';
    const csvPath = join(copy, 'data', 'awards.csv');
    writeFileSync(csvPath, csvText, 'utf8');
    const csvHash = sha256Of(Buffer.from(csvText, 'utf8'));
    const validManifest = toYaml({
      version: 1,
      figures: [
        {
          id: 'rail-award',
          currency: 'EUR',
          binding: {
            mode: 'record',
            kind: 'contract',
            id: 'ctr-rail-concession-2024',
            field: 'award.value'
          }
        },
        {
          id: 'press-award',
          currency: 'EUR',
          binding: {
            mode: 'record',
            kind: 'contract',
            id: 'ctr-ministry-press-2023',
            field: 'award.value'
          }
        },
        {
          id: 'award-csv',
          currency: 'EUR',
          binding: {
            mode: 'csv',
            file: 'data/awards.csv',
            sha256: csvHash,
            column: 'amount',
            currency_column: 'currency'
          }
        },
        {
          id: 'award-total',
          currency: 'EUR',
          binding: { mode: 'derived', op: 'sum', inputs: ['rail-award', 'press-award'] },
          reasoning: 'Sum of the two EUR contract awards in the register.',
          falsifiable_by: 'A corrected award value in either contract changes the total.'
        }
      ]
    });
    writeFileSync(join(copy, 'data', 'figures.yaml'), validManifest, 'utf8');

    const validCheck = runCli(['check', copy]);
    assert(
      'CLI check with valid figures exits 0',
      validCheck.status === 0 && !validCheck.stderr.includes('FIG-'),
      `${validCheck.status} ${validCheck.stdout}${validCheck.stderr}`
    );

    const buildOut = join(work, 'build-out');
    const validBuild = runCli(['build', copy, '--out', buildOut]);
    assert(
      'CLI build with valid figures exits 0 and writes dataset.json',
      validBuild.status === 0 && existsSync(join(buildOut, 'dataset.json')),
      `${validBuild.status} ${validBuild.stdout}${validBuild.stderr}`
    );

    writeFileSync(csvPath, csvText.replace('400000000', '400000001'), 'utf8');
    const tamperedCheck = runCli(['check', copy]);
    assert(
      'CLI check fails on tampered CSV with FIG-CSV-HASH',
      tamperedCheck.status === 1 &&
        `${tamperedCheck.stdout}${tamperedCheck.stderr}`.includes('FIG-CSV-HASH'),
      `${tamperedCheck.status} ${tamperedCheck.stdout}${tamperedCheck.stderr}`
    );

    const badBuildOut = join(work, 'bad-build-out');
    const tamperedBuild = runCli(['build', copy, '--out', badBuildOut]);
    assert(
      'CLI build fails on tampered CSV without dataset.json',
      tamperedBuild.status === 1 &&
        `${tamperedBuild.stdout}${tamperedBuild.stderr}`.includes('FIG-CSV-HASH') &&
        !existsSync(join(badBuildOut, 'dataset.json')),
      `${tamperedBuild.status} ${tamperedBuild.stdout}${tamperedBuild.stderr}`
    );

    const siteOut = join(work, 'site-out');
    const tamperedSite = runCli(['site', copy, '--out', siteOut]);
    assert(
      'CLI site fails on tampered CSV without index.html',
      tamperedSite.status === 1 &&
        `${tamperedSite.stdout}${tamperedSite.stderr}`.includes('FIG-CSV-HASH') &&
        !existsSync(join(siteOut, 'index.html')),
      `${tamperedSite.status} ${tamperedSite.stdout}${tamperedSite.stderr}`
    );

    const unboundManifest = toYaml({
      version: 1,
      figures: [{ id: 'hand-typed', label: 'Hand typed number', value: 42 }]
    });
    writeFileSync(join(copy, 'data', 'figures.yaml'), unboundManifest, 'utf8');
    const unboundCheck = runCli(['check', copy]);
    assert(
      'CLI check fails on unbound literal with FIG-UNBOUND',
      unboundCheck.status === 1 &&
        `${unboundCheck.stdout}${unboundCheck.stderr}`.includes('FIG-UNBOUND'),
      `${unboundCheck.status} ${unboundCheck.stdout}${unboundCheck.stderr}`
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

console.log(`\n  ${passes} passed, ${failures} failed\n`);
if (failures) process.exit(1);
