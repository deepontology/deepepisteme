/**
 * cli.ts: `deepepisteme check <dir>` and `deepepisteme build <dir> [--out <outDir>]`.
 *
 *   tsx src/cli.ts check examples/ruritania
 *   tsx src/cli.ts build examples/ruritania --out /tmp/ruritania-dist
 *
 * `<dir>` is a deployment directory: a `deployment.ts` that default-exports a
 * Deployment, and a `data/` folder with one YAML list per registered kind
 * (a missing file is zero records, not a failure). Every record goes through
 * the engine's parse stage with the exception register in `<dir>/data/`
 * source-exceptions.yaml, when that file exists, then through resolve and every
 * rule in the engine's register: exit 0 when no finding is an error, exit 1
 * naming every finding otherwise.
 *
 * The deployment module is imported by path at run time, so this file names
 * no country and holds no example inside src/.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parse as parseYaml } from 'yaml';
import {
  createEngine,
  type Deployment,
  type Engine,
  type Finding,
  type RawDataset
} from './engine.ts';
import type { ExceptionRegister } from './kernel/exceptions.ts';

const USAGE = 'usage: deepepisteme <check|build> <deployment-dir> [--out <dir>]';

interface RegisterEntry {
  rule: string;
  kind: string;
  id: string;
  deadline: string;
  reason: string;
  implied?: string;
  authored?: string;
}

type ParsedArgs =
  | { command: 'check'; dir: string }
  | { command: 'build'; dir: string; outDir: string };

interface LoadedDeployment {
  engine: Engine;
  register: ExceptionRegister | undefined;
  raw: RawDataset;
}

function parseArgs(argv: readonly string[]): ParsedArgs | null {
  const [command, dir, ...rest] = argv;
  if (!dir || dir.startsWith('-')) return null;

  if (command === 'check') {
    if (rest.length > 0) return null;
    return { command: 'check', dir };
  }

  if (command === 'build') {
    if (rest.length === 0) {
      return { command: 'build', dir, outDir: join(dir, 'dist') };
    }
    if (rest.length === 2 && rest[0] === '--out' && rest[1].length > 0) {
      return { command: 'build', dir, outDir: rest[1] };
    }
    return null;
  }

  return null;
}

/** The dated escape register, when the deployment ships one. */
function readRegister(dir: string, _cutoff: number): ExceptionRegister | undefined {
  const path = join(dir, 'data', 'source-exceptions.yaml');
  if (!existsSync(path)) return undefined;
  const raw = parseYaml(readFileSync(path, 'utf8'));
  const entries: RegisterEntry[] = Array.isArray(raw) ? raw : [];
  const sourceExceptions = new Map<string, { rule: string; expires: string; reason: string }>();
  const basisOverrides = new Map<string, { reason: string; source: string }>();
  for (const entry of entries) {
    if (entry.rule === 'basis-override' && entry.implied && entry.authored) {
      basisOverrides.set(`${entry.kind}:${entry.id}:${entry.implied}>${entry.authored}`, {
        reason: entry.reason,
        source: entry.deadline
      });
    } else {
      sourceExceptions.set(`${entry.kind}:${entry.id}`, {
        rule: entry.rule,
        expires: entry.deadline,
        reason: entry.reason
      });
    }
  }
  return { sourceExceptions, basisOverrides };
}

/** Load deployment module, exception register, and raw YAML data for one deployment directory. */
async function loadDeployment(dir: string, command: 'check' | 'build'): Promise<LoadedDeployment | null> {
  const resolvedDir = resolve(dir);
  const deploymentPath = join(resolvedDir, 'deployment.ts');
  if (!existsSync(deploymentPath)) {
    console.error(`${command}: ${dir}/deployment.ts not found`);
    return null;
  }
  const loaded = (await import(pathToFileURL(deploymentPath).href)) as {
    default: Deployment;
  };
  const engine = createEngine(loaded.default);

  const register = readRegister(resolvedDir, engine.time.cutoff);
  const raw: Record<string, unknown[]> = {};
  for (const def of engine.kinds.values()) {
    const path = join(resolvedDir, 'data', def.file);
    if (!existsSync(path)) continue;
    const parsed = parseYaml(readFileSync(path, 'utf8'));
    raw[def.kind] = Array.isArray(parsed) ? parsed : [];
  }

  return { engine, register, raw: raw as RawDataset };
}

/** A finding names its record once: parse findings already carry it in the message, rule findings carry it beside it. */
function formatFinding(f: Finding): string {
  const where = f.record ? `${f.record.kind} ${f.record.id}: ` : '';
  return `${f.rule} ${where && !f.message.startsWith(where) ? where : ''}${f.message}`;
}

function reportFindings(command: 'check' | 'build', findings: readonly Finding[]): boolean {
  const warnings = findings.filter((f) => f.severity !== 'error');
  for (const f of warnings) console.log(`  ⚠ ${formatFinding(f)}`);

  const errors = findings.filter((f) => f.severity === 'error');
  if (errors.length > 0) {
    console.error(`\n  ✗ ${command} failed with ${errors.length} error(s):\n`);
    for (const f of errors) console.error(`    • ${formatFinding(f)}`);
    return false;
  }
  return true;
}

function escapeCsvCell(value: unknown): string {
  const text = String(value ?? '');
  if (text.includes(',') || text.includes('"') || text.includes('\n') || text.includes('\r')) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

function toCsv(rows: readonly Record<string, unknown>[], columns: readonly string[]): string {
  const header = columns.join(',');
  const lines = rows.map((row) => columns.map((col) => escapeCsvCell(row[col])).join(','));
  return [header, ...lines].join('\n') + '\n';
}

function buildLlmsTxt(info: {
  jurisdiction: string;
  datasetHash: string;
  counts: Readonly<Record<string, number>>;
  hasSources: boolean;
  trimCount: number;
}): string {
  const nonEmptyCounts = Object.entries(info.counts)
    .filter(([, count]) => count > 0)
    .map(([kind, count]) => `- ${kind}: ${count}`);

  const files = [
    '- dataset.json: resolved dataset with derived basis and intervals',
    ...(info.hasSources
      ? ['- sources.csv: source register CSV (id,title,publisher,tier,lang,date,url)']
      : []),
    `- interval-trims.json: resolved intervals trimmed or start-clamped at cutoff (${info.trimCount})`,
    '- llms.txt: concise summary of this dataset'
  ];

  return [
    `# ${info.jurisdiction}`,
    '',
    `datasetHash: ${info.datasetHash}`,
    '',
    'Record counts:',
    ...(nonEmptyCounts.length > 0 ? nonEmptyCounts : ['- none']),
    '',
    'Exported files:',
    ...files,
    ''
  ].join('\n');
}

async function runCheck(dir: string): Promise<number> {
  const loaded = await loadDeployment(dir, 'check');
  if (!loaded) return 2;

  const { engine, register, raw } = loaded;
  const { findings, resolved } = engine.check(raw, register);
  const records = resolved?.records ?? engine.parse(raw, register).records;

  if (!reportFindings('check', findings)) return 1;

  const kept = Object.entries(records)
    .filter(([, list]) => list.length > 0)
    .map(([kind, list]) => `${list.length} ${kind}`)
    .join(', ');
  console.log(`  ✓ ${dir} checks clean — ${kept || 'no records'}`);
  return 0;
}

async function runBuild(dir: string, outDir: string): Promise<number> {
  const loaded = await loadDeployment(dir, 'build');
  if (!loaded) return 2;

  const { engine, register, raw } = loaded;
  const { ok, findings, resolved } = engine.check(raw, register);
  if (!reportFindings('build', findings) || !ok || !resolved) return 1;

  const counts: Record<string, number> = {};
  const meta = {
    jurisdiction: engine.deployment.name,
    generated: new Date().toISOString(),
    counts,
    datasetHash: ''
  };
  const dataset: Record<string, unknown> = { meta };
  const trims: { id: string; kind: string; interval: unknown }[] = [];

  for (const kind of engine.kinds.keys()) {
    const list = resolved.records[kind] ?? [];
    counts[kind] = list.length;
    dataset[kind] = list.map((r) => {
      const key = `${kind}:${r.id}`;
      const basis = resolved.basis.get(key);
      const interval = resolved.intervals.get(key);
      if (interval && (interval.trimmed || interval.startClamped)) {
        trims.push({ id: r.id, kind, interval });
      }
      return {
        ...r,
        ...(basis !== undefined ? { basis } : {}),
        ...(interval !== undefined ? { interval } : {})
      };
    });
  }

  meta.datasetHash = engine.canonical.hash(dataset);

  const resolvedOutDir = resolve(outDir);
  mkdirSync(resolvedOutDir, { recursive: true });
  writeFileSync(join(resolvedOutDir, 'dataset.json'), JSON.stringify(dataset, null, 2) + '\n', 'utf8');

  const sources = (resolved.records.source ?? []) as unknown as readonly Record<string, unknown>[];
  if (sources.length > 0) {
    const csv = toCsv(sources, ['id', 'title', 'publisher', 'tier', 'lang', 'date', 'url']);
    writeFileSync(join(resolvedOutDir, 'sources.csv'), csv, 'utf8');
  }

  writeFileSync(join(resolvedOutDir, 'interval-trims.json'), JSON.stringify(trims, null, 2) + '\n', 'utf8');

  const llms = buildLlmsTxt({
    jurisdiction: engine.deployment.name,
    datasetHash: meta.datasetHash,
    counts,
    hasSources: sources.length > 0,
    trimCount: trims.length
  });
  writeFileSync(join(resolvedOutDir, 'llms.txt'), llms, 'utf8');

  const kept = Object.entries(counts)
    .filter(([, count]) => count > 0)
    .map(([kind, count]) => `${count} ${kind}`)
    .join(', ');
  console.log(`  ✓ ${dir} built to ${outDir}: ${kept || 'no records'} (hash ${meta.datasetHash})`);
  return 0;
}

async function main(): Promise<number> {
  const parsed = parseArgs(process.argv.slice(2));
  if (!parsed) {
    console.error(USAGE);
    return 2;
  }

  if (parsed.command === 'check') {
    return runCheck(parsed.dir);
  }
  return runBuild(parsed.dir, parsed.outDir);
}

main().then((code) => {
  process.exit(code);
});
