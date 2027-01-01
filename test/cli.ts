/**
 * test/cli.ts: the `deepepisteme check <dir>` and `deepepisteme build <dir>` commands, as child processes.
 *
 * The bin launcher is what a caller runs (`npx deepepisteme check <dir>` /
 * `npx deepepisteme build <dir>`), so the test spawns it with node and reads
 * its exit code and output: 0 on the example deployment, 1 on a copy with
 * one record broken. Copies and build outputs are placed in the OS temp
 * directory and removed afterwards; a copied deployment's imports are
 * rewritten to the engine's absolute paths, because the relative path only
 * resolves inside examples/.
 */

import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createEngine } from '../src/engine.ts';
import { initDeployment } from '../src/ops/init.ts';
import ruritania from '../examples/ruritania/deployment.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const BIN = join(ROOT, 'bin', 'deepepisteme.js');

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

/** One run of the CLI, as a child process, from the package root. */
function runCli(args: readonly string[]) {
  return spawnSync(process.execPath, [BIN, ...args], { cwd: ROOT, encoding: 'utf8' });
}

function check(dir: string) {
  return runCli(['check', dir]);
}

function build(dir: string, outDir?: string) {
  return runCli(outDir ? ['build', dir, '--out', outDir] : ['build', dir]);
}

function copyRuritania(work: string): string {
  const copy = join(work, 'ruritania');
  cpSync(join(ROOT, 'examples', 'ruritania'), copy, { recursive: true });

  const dep = readFileSync(join(copy, 'deployment.ts'), 'utf8');
  writeFileSync(
    join(copy, 'deployment.ts'),
    dep.replaceAll('../../src/', `${pathToFileURL(join(ROOT, 'src')).href}/`)
  );

  return copy;
}

function makeBrokenCopy(work: string): string {
  const copy = copyRuritania(work);
  const companies = readFileSync(join(copy, 'data', 'companies.yaml'), 'utf8');
  writeFileSync(
    join(copy, 'data', 'companies.yaml'),
    `${companies}
- id: ruritania-railways-again
  legal_name_en: "Ruritanian Railways Company (a second record)"
  registration: { registry: company-register, number: "CRN-1001", date: "1962-09-01" }
  sources: [gazette-2022-decree-44]
`
  );
  return copy;
}

function makeMissingCitationCopy(work: string): string {
  const copy = copyRuritania(work);
  const events = readFileSync(join(copy, 'data', 'events.yaml'), 'utf8');
  writeFileSync(
    join(copy, 'data', 'events.yaml'),
    `${events}
- id: ev-missing-citation-2024
  date: "2024-03-11"
  title_en: "Transport portfolio briefing"
  category: political
  summary: "A briefing of the infrastructure ministry; its cited source does not exist."
  actors: [elena-varn]
  institutions: [ministry-infrastructure]
  confidence: B
  sources: [missing-source]
`
  );
  return copy;
}

// 1. check: Exit 0 on the example deployment, the one a clone ships with.
{
  const run = check(join('examples', 'ruritania'));
  assert('check exits 0 on the example deployment', run.status === 0, `${run.status} ${run.stdout}${run.stderr}`);
  assert(
    'check reports its warnings instead of calling the run clean',
    /checks passed with 2 warning\(s\)/.test(run.stdout) && !/checks clean/.test(run.stdout),
    `${run.stdout}${run.stderr}`
  );
  assert(
    'check totals records, not presentation rows',
    run.stdout.includes('50 records') && !run.stdout.includes('group-layer'),
    `${run.stdout}${run.stderr}`
  );
}

// 2. check: Exit 1 on a copy with one record broken (duplicate V3 company).
{
  const work = mkdtempSync(join(tmpdir(), 'deepepisteme-check-'));
  try {
    const copy = makeBrokenCopy(work);
    const run = check(copy);
    assert('check exits 1 on the broken copy', run.status === 1, `${run.status} ${run.stdout}${run.stderr}`);
    assert(
      'check failure names V3 and the record that broke it',
      /V3/.test(run.stderr) && /ruritania-railways-again/.test(run.stderr),
      run.stderr
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// 3. build: Two independent builds of examples/ruritania produce identical datasetHash.
{
  const work = mkdtempSync(join(tmpdir(), 'deepepisteme-build-'));
  try {
    const out1 = join(work, 'out1');
    const out2 = join(work, 'out2');

    const run1 = build(join('examples', 'ruritania'), out1);
    const run2 = build(join('examples', 'ruritania'), out2);

    assert('build exits 0 on the first run', run1.status === 0, `${run1.status} ${run1.stdout}${run1.stderr}`);
    assert('build exits 0 on the second run', run2.status === 0, `${run2.status} ${run2.stdout}${run2.stderr}`);

    for (const file of ['dataset.json', 'sources.csv', 'interval-trims.json', 'llms.txt']) {
      assert(`build creates ${file}`, existsSync(join(out1, file)), join(out1, file));
    }

    const datasetPath1 = join(out1, 'dataset.json');
    const datasetPath2 = join(out2, 'dataset.json');
    if (existsSync(datasetPath1) && existsSync(datasetPath2)) {
      const dataset1 = JSON.parse(readFileSync(datasetPath1, 'utf8')) as {
        meta: {
          jurisdiction: string;
          generated: string;
          counts: Record<string, number>;
          datasetHash: string;
        };
        position?: Array<{ id: string; basis?: string; interval?: unknown }>;
      };
      const dataset2 = JSON.parse(readFileSync(datasetPath2, 'utf8')) as {
        meta: {
          jurisdiction: string;
          generated: string;
          datasetHash: string;
        };
      };

      assert(
        'dataset.json carries meta.jurisdiction === "Ruritania"',
        dataset1.meta?.jurisdiction === 'Ruritania',
        String(dataset1.meta?.jurisdiction)
      );
      assert(
        'dataset.json carries a 64-hex-char meta.datasetHash',
        /^[0-9a-f]{64}$/.test(dataset1.meta?.datasetHash ?? ''),
        String(dataset1.meta?.datasetHash)
      );
      assert(
        'datasetHash is identical across two separate builds',
        dataset1.meta.datasetHash === dataset2.meta.datasetHash,
        `${dataset1.meta.datasetHash} !== ${dataset2.meta.datasetHash}`
      );

      const engine = createEngine(ruritania);
      assert(
        'datasetHash is recomputable via engine.canonical.hash',
        engine.canonical.hash(dataset1) === dataset1.meta.datasetHash
      );
      assert(
        'resolved records attach derived basis and interval',
        Array.isArray(dataset1.position) &&
          dataset1.position.length > 0 &&
          dataset1.position.every((p) => typeof p.basis === 'string' && p.interval !== undefined)
      );

      const csvLines = readFileSync(join(out1, 'sources.csv'), 'utf8').trimEnd().split('\n');
      assert(
        'sources.csv starts with expected RFC 4180 header',
        csvLines[0] === 'id,title,publisher,tier,lang,date,url',
        csvLines[0]
      );
      assert('sources.csv has one row per source', csvLines.length === 1 + (dataset1.meta.counts.source ?? 0));

      const trims = JSON.parse(readFileSync(join(out1, 'interval-trims.json'), 'utf8'));
      assert('interval-trims.json is a JSON array', Array.isArray(trims));

      const llms = readFileSync(join(out1, 'llms.txt'), 'utf8');
      assert(
        'llms.txt names Ruritania, datasetHash, and exported files',
        llms.includes('Ruritania') &&
          llms.includes(dataset1.meta.datasetHash) &&
          llms.includes('dataset.json') &&
          llms.includes('sources.csv') &&
          llms.includes('interval-trims.json') &&
          !llms.includes('group-layer'),
        llms
      );

      assert(
        'build stdout names dir, outDir, and datasetHash',
        run1.stdout.includes('ruritania') &&
          run1.stdout.includes(out1) &&
          run1.stdout.includes(dataset1.meta.datasetHash) &&
          run1.stdout.includes('50 records') &&
          !run1.stdout.includes('group-layer'),
        run1.stdout
      );
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// 4. build: Default --out writes to <dir>/dist.
{
  const work = mkdtempSync(join(tmpdir(), 'deepepisteme-build-default-'));
  try {
    const copy = join(work, 'ruritania');
    cpSync(join(ROOT, 'examples', 'ruritania'), copy, { recursive: true });
    const dep = readFileSync(join(copy, 'deployment.ts'), 'utf8');
    writeFileSync(
      join(copy, 'deployment.ts'),
      dep.replaceAll('../../src/', `${pathToFileURL(join(ROOT, 'src')).href}/`)
    );
    const run = build(copy);
    assert('build without --out exits 0', run.status === 0, `${run.status} ${run.stdout}${run.stderr}`);
    assert(
      'build without --out writes to <dir>/dist/dataset.json',
      existsSync(join(copy, 'dist', 'dataset.json'))
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// 5. build: Fail-closed on a broken copy (does not write dataset.json).
{
  const work = mkdtempSync(join(tmpdir(), 'deepepisteme-build-broken-'));
  try {
    const copy = makeBrokenCopy(work);
    const brokenOut = join(work, 'broken-out');
    const run = build(copy, brokenOut);

    assert('build exits 1 on the broken copy', run.status === 1, `${run.status} ${run.stdout}${run.stderr}`);
    assert(
      'build failure names V3 and the record that broke it',
      /V3/.test(run.stderr) && /ruritania-railways-again/.test(run.stderr),
      run.stderr
    );
    assert(
      'build is fail-closed and does not create dataset.json',
      !existsSync(join(brokenOut, 'dataset.json'))
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// 6. usage and missing deployment exit 2.
{
  const badUsage = runCli(['unknown']);
  assert('unknown command exits 2', badUsage.status === 2, String(badUsage.status));
  assert(
    'unknown command prints usage message',
    badUsage.stderr.includes('usage: deepepisteme <check|build> <deployment-dir> [--out <dir>]'),
    badUsage.stderr
  );

  const missingDir = build(join(tmpdir(), 'deepepisteme-does-not-exist-xyz'));
  assert('missing deployment exits 2', missingDir.status === 2, String(missingDir.status));
}

// 7. check: A warning-free scaffolded deployment still reports clean.
{
  // Under ROOT, not the OS temp dir, so the scaffold's bare `zod` import
  // resolves through this repo's node_modules the way the other scaffold
  // tests arrange it.
  const work = mkdtempSync(join(ROOT, '.tmp-cli-clean-'));
  try {
    const dir = initDeployment(join(work, 'deployment'), {
      template: 'minimal',
      engineSpecifier: pathToFileURL(join(ROOT, 'src', 'index.ts')).href
    }).dir;
    const run = check(dir);
    assert('check exits 0 on a clean scaffold', run.status === 0, `${run.status} ${run.stdout}${run.stderr}`);
    assert(
      'check reports clean only when there are no warnings',
      /checks clean/.test(run.stdout) && !/warning\(s\)/.test(run.stdout),
      `${run.stdout}${run.stderr}`
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// 8. export: Refuse to emit or write a broken ledger, while keeping stdout clean.
{
  const work = mkdtempSync(join(tmpdir(), 'deepepisteme-export-broken-'));
  try {
    const copy = makeMissingCitationCopy(work);

    const checkRun = check(copy);
    assert('check exits 1 on the missing-citation copy', checkRun.status === 1, `${checkRun.status}`);
    assert(
      'check failure names V36 and the missing source',
      /V36/.test(checkRun.stderr) && /missing-source/.test(checkRun.stderr),
      `${checkRun.stdout}${checkRun.stderr}`
    );

    const existingOut = join(work, 'existing.jsonld');
    const sentinel = '{"sentinel": true}\n';
    writeFileSync(existingOut, sentinel, 'utf8');
    const jsonld = runCli(['export', copy, '--format', 'jsonld', '--out', existingOut]);
    assert('export exits 1 on the missing-citation copy', jsonld.status === 1, `${jsonld.status}`);
    assert('failed export writes nothing to stdout', jsonld.stdout === '', jsonld.stdout);
    assert(
      'export failure names V36 on stderr and routes warnings there too',
      /V36/.test(jsonld.stderr) && /missing-source/.test(jsonld.stderr) && /V22/.test(jsonld.stderr),
      `${jsonld.stdout}${jsonld.stderr}`
    );
    assert(
      'failed export leaves a pre-existing output file unchanged',
      readFileSync(existingOut, 'utf8') === sentinel,
      readFileSync(existingOut, 'utf8')
    );

    const vault = join(work, 'new-vault');
    const markdown = runCli(['export', copy, '--format', 'markdown', '--out', vault]);
    assert('markdown export exits 1 on the missing-citation copy', markdown.status === 1, `${markdown.status}`);
    assert('failed markdown export writes nothing to stdout', markdown.stdout === '', markdown.stdout);
    assert('failed markdown export does not create the output directory', !existsSync(vault));

    const eventsPath = join(copy, 'data', 'events.yaml');
    const events = readFileSync(eventsPath, 'utf8').replace(
      'sources: [missing-source]',
      'sources: [herald-ruritania-2024-03-10]\n  contested: [{framing: Routine, held_by: Herald, source: missing-source}]'
    );
    writeFileSync(eventsPath, events);
    const framing = runCli(['export', copy, '--format', 'jsonld']);
    assert(
      'a missing contested citation also blocks JSON-LD output',
      framing.status === 1 && framing.stdout === '' && /V37/.test(framing.stderr) && !/V36/.test(framing.stderr),
      framing.stderr
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// 9. export: A valid JSON-LD export keeps stdout parseable and carries relationships.
{
  const run = runCli(['export', join('examples', 'ruritania'), '--format', 'jsonld']);
  assert('jsonld export exits 0 on the example deployment', run.status === 0, `${run.status}${run.stderr}`);
  assert(
    'jsonld export routes warnings to stderr',
    /V22/.test(run.stderr),
    `${run.stdout}${run.stderr}`
  );
  let parsed: {
    '@graph'?: Array<{
      'de:id'?: string;
      'de:kind'?: string;
      'de:from'?: string;
      'de:to'?: string;
      'de:type'?: string;
      'de:fromEntity'?: { '@id'?: string };
      'de:toEntity'?: { '@id'?: string };
    }>;
  } | null = null;
  try {
    parsed = JSON.parse(run.stdout) as {
      '@graph'?: Array<{
        'de:id'?: string;
        'de:kind'?: string;
        'de:from'?: string;
        'de:to'?: string;
        'de:type'?: string;
        'de:fromEntity'?: { '@id'?: string };
        'de:toEntity'?: { '@id'?: string };
      }>;
    };
  } catch (err) {
    assert('jsonld export stdout parses as JSON', false, String(err));
  }
  if (parsed) {
    assert('jsonld export stdout parses as JSON', true);
    const relationship = parsed['@graph']?.find(
      (node) => node['de:kind'] === 'relationship' && node['de:id'] === 'rel-varn-appoints-tell'
    );
    assert(
      'jsonld export preserves relationship endpoints, type, and unique entity links',
      relationship !== undefined &&
        relationship['de:from'] === 'elena-varn' &&
        relationship['de:to'] === 'marco-tell' &&
        relationship['de:type'] === 'appointment' &&
        relationship['de:fromEntity']?.['@id'] === 'https://deepepisteme.example/person/elena-varn' &&
        relationship['de:toEntity']?.['@id'] === 'https://deepepisteme.example/person/marco-tell',
      JSON.stringify(relationship)
    );
  }
}

// 10. export: Invalid formats and options still exit 2 before the corpus check.
{
  const work = mkdtempSync(join(tmpdir(), 'deepepisteme-export-options-'));
  try {
    const copy = makeMissingCitationCopy(work);
    const badFormat = runCli(['export', copy, '--format', 'bogus']);
    assert('export with a bad format exits 2', badFormat.status === 2, `${badFormat.status}`);
    assert('export with a bad format writes nothing to stdout', badFormat.stdout === '', badFormat.stdout);

    const missingKind = runCli(['export', copy, '--format', 'csv']);
    assert('csv export without --kind exits 2', missingKind.status === 2, `${missingKind.status}`);
    assert('csv export without --kind writes nothing to stdout', missingKind.stdout === '', missingKind.stdout);

    const unknownKind = runCli([
      'export',
      copy,
      '--format',
      'csv',
      '--kind',
      'not-a-kind'
    ]);
    assert('csv export with an unknown kind exits 2', unknownKind.status === 2, `${unknownKind.status}`);
    assert('csv export with an unknown kind writes nothing to stdout', unknownKind.stdout === '', unknownKind.stdout);
    assert('failed option checks create no output directory', !existsSync(join(copy, 'dist-markdown')));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

console.log(`\n${passes}/${passes + failures} checks passed\n`);
if (failures) process.exit(1);
