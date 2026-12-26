/**
 * test/packaging.ts: verify compiled ESM packaging, zero-tsx CLI execution,
 * and non-TypeScript deployment manifests (JSON, YAML, MJS).
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';
import { loadDeployment } from '../src/ops/loader.ts';
import { createMcpHandler } from '../src/mcp/server.ts';
import { exportBibtex, importMarkdownNote } from '../src/interop/index.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

let passes = 0;
let failures = 0;

function assert(name: string, cond: boolean, detail = ''): void {
  if (cond) {
    passes++;
    console.log(`  ✓ ${name}`);
  } else {
    failures++;
    console.error(`  ✗ ${name}${detail ? `: ${detail}` : ''}`);
  }
}

async function main(): Promise<void> {
  // 1. Ensure compiled package exists (or build it on demand).
  const distIndex = join(ROOT, 'dist', 'js', 'index.js');
  if (!existsSync(distIndex)) {
    execFileSync('npm', ['run', 'build:pkg'], { cwd: ROOT, stdio: 'pipe' });
  }
  assert('dist/js/index.js exists after build:pkg', existsSync(distIndex));
  assert('dist/js/index.d.ts exists after build:pkg', existsSync(join(ROOT, 'dist', 'js', 'index.d.ts')));
  assert('dist/js/cli.js exists after build:pkg', existsSync(join(ROOT, 'dist', 'js', 'cli.js')));

  // 2. Plain Node (without tsx) can import every subpath export.
  const subpaths = [
    'deepepisteme',
    'deepepisteme/kernel',
    'deepepisteme/kernel/time',
    'deepepisteme/atlas',
    'deepepisteme/atlas/vocabulary',
    'deepepisteme/match',
    'deepepisteme/ops',
    'deepepisteme/site',
    'deepepisteme/agora',
    'deepepisteme/studies',
    'deepepisteme/publish',
    'deepepisteme/interop',
    'deepepisteme/mcp'
  ];
  const importScript = `
    const subs = ${JSON.stringify(subpaths)};
    const counts = {};
    for (const s of subs) {
      const m = await import(s);
      counts[s] = Object.keys(m).length;
    }
    console.log(JSON.stringify(counts));
  `;
  const importOut = execFileSync(process.execPath, ['--input-type=module', '-e', importScript], {
    cwd: ROOT,
    encoding: 'utf8'
  }).trim();
  const counts = JSON.parse(importOut) as Record<string, number>;
  for (const s of subpaths) {
    assert(`plain node imports ${s} (${counts[s] ?? 0} exports)`, (counts[s] ?? 0) > 0);
  }

  // 3. Plain Node runs bin/deepepisteme.js directly against dist/js/cli.js.
  const cliOut = execFileSync(process.execPath, [join(ROOT, 'bin', 'deepepisteme.js'), 'check', 'examples/ruritania'], {
    cwd: ROOT,
    encoding: 'utf8'
  });
  assert('bin/deepepisteme.js runs check examples/ruritania in plain Node', cliOut.includes('examples/ruritania checks passed'));

  // 4. Non-TypeScript deployment manifests: deployment.json, deployment.yaml, deployment.mjs.
  const scratch = mkdtempSync(join(tmpdir(), 'deepepisteme-pkg-test-'));
  try {
    const baseDeployment = {
      name: 'plain-test',
      time: {
        floor: '1900-01-01',
        cutoff: '2026-12-01',
        beforeWindowYears: 8,
        approxSlackDays: { year: 365, month: 92 }
      },
      translatedLocales: [],
      sourceLanguages: ['en'],
      atlas: { include: false }
    };
    const sampleSources = [
      '- id: src-1',
      '  title: Public Bulletin',
      '  publisher: National Gazette',
      '  date: "2026-11-15"',
      '  tier: 1',
      '  url: https://example.invalid/bulletin-1',
      '  lang: en'
    ].join('\n');

    for (const [label, file, content] of [
      ['deployment.json', 'deployment.json', JSON.stringify(baseDeployment, null, 2)],
      [
        'deployment.yaml',
        'deployment.yaml',
        [
          'name: plain-test',
          'time:',
          '  floor: "1900-01-01"',
          '  cutoff: "2026-12-01"',
          '  beforeWindowYears: 8',
          '  approxSlackDays:',
          '    year: 365',
          '    month: 92',
          'translatedLocales: []',
          'sourceLanguages:',
          '  - en',
          'atlas:',
          '  include: false'
        ].join('\n') + '\n'
      ],
      ['deployment.mjs', 'deployment.mjs', `export default ${JSON.stringify(baseDeployment)};\n`]
    ] as const) {
      const dir = join(scratch, label.replace('.', '-'));
      mkdirSync(join(dir, 'data'), { recursive: true });
      writeFileSync(join(dir, file), content);
      writeFileSync(join(dir, 'data', 'sources.yaml'), sampleSources + '\n');

      const loaded = await loadDeployment(dir);
      const checked = loaded.engine.check(loaded.raw, loaded.register);
      assert(`loadDeployment supports ${label} (${checked.findings.length} findings)`, checked.ok);

      if (label === 'deployment.json') {
        const siteRes = spawnSync(
          process.execPath,
          [join(ROOT, 'bin', 'deepepisteme.js'), 'site', dir, '--out', join(dir, 'dist-site')],
          { cwd: ROOT, encoding: 'utf8' }
        );
        assert('CLI site command supports deployment.json', siteRes.status === 0 && existsSync(join(dir, 'dist-site', 'index.html')));

        // CLI export/import kind-preservation and dangling symlink guard.
        const csvPath = join(dir, 'sources.csv');
        const expRes = spawnSync(
          process.execPath,
          [join(ROOT, 'bin', 'deepepisteme.js'), 'export', dir, '--format', 'csv', '--kind', 'source', '--out', csvPath],
          { cwd: ROOT, encoding: 'utf8' }
        );
        assert('CLI export csv works on deployment.json', expRes.status === 0 && existsSync(csvPath));

        const badKind = spawnSync(
          process.execPath,
          [join(ROOT, 'bin', 'deepepisteme.js'), 'export', dir, '--format', 'csv', '--kind', 'nonexistent'],
          { cwd: ROOT, encoding: 'utf8' }
        );
        assert('CLI export rejects unknown kind', badKind.status === 2);

        const impOut = join(dir, 'data', 'contrib', 'imported-sources.yaml');
        const impRes = spawnSync(
          process.execPath,
          [join(ROOT, 'bin', 'deepepisteme.js'), 'import', dir, '--format', 'csv', '--kind', 'source', '--in', csvPath, '--out', impOut],
          { cwd: ROOT, encoding: 'utf8' }
        );
        const imported = impRes.status === 0 ? (parseYaml(readFileSync(impOut, 'utf8')) as Record<string, unknown[]>) : {};
        assert('CLI import csv writes { source: [...] } mapping', impRes.status === 0 && Array.isArray(imported.source) && imported.source.length === 1);

        // Dangling symlink inside data/contrib pointing to canonical data/sources.yaml must be rejected.
        const symlinkTarget = join(dir, 'data', 'contrib', 'evil-link.yaml');
        symlinkSync(join(dir, 'data', 'sources.yaml'), symlinkTarget);
        const symRes = spawnSync(
          process.execPath,
          [join(ROOT, 'bin', 'deepepisteme.js'), 'import', dir, '--format', 'csv', '--kind', 'source', '--in', csvPath, '--out', symlinkTarget],
          { cwd: ROOT, encoding: 'utf8' }
        );
        assert('CLI import refuses writing through a symlink in data/contrib/', symRes.status === 2);

        // MCP propose_candidate rejects forged review.actor: human and dangling symlinks.
        const mcp = createMcpHandler(dir);
        const forged = await mcp.handleRequest({
          jsonrpc: '2.0',
          id: 99,
          method: 'tools/call',
          params: {
            name: 'propose_candidate',
            arguments: {
              filename: 'forged.yaml',
              kind: 'source',
              records: [{ id: 's-forged', title: 'Test', publisher: 'Pub', url: 'https://example.invalid/x', tier: 1, lang: 'en', review: { actor: 'human' } }]
            }
          }
        });
        assert('MCP propose_candidate rejects forged review.actor: human', Boolean(forged?.result && (forged.result as { isError?: boolean }).isError));

        const dangling = join(dir, 'data', 'contrib', 'dangling.yaml');
        symlinkSync(join(dir, 'data', 'new-canonical.yaml'), dangling);
        const mcpSym = await mcp.handleRequest({
          jsonrpc: '2.0',
          id: 100,
          method: 'tools/call',
          params: {
            name: 'propose_candidate',
            arguments: {
              filename: 'dangling.yaml',
              kind: 'source',
              records: [{ id: 's-ok', title: 'Test', publisher: 'Pub', url: 'https://example.invalid/x', tier: 1, lang: 'en' }]
            }
          }
        });
        assert('MCP propose_candidate rejects dangling symlink in data/contrib/', Boolean(mcpSym?.result && (mcpSym.result as { isError?: boolean }).isError));
      }
    }

    // Regression checks for BibTeX single-pass escaping + unescaped URLs, Markdown round-trip & human-review stripping.
    const bib = exportBibtex([{ id: 's-esc', title: 'A\\B & 50% #1', publisher: 'Pub', url: 'https://example.invalid/my_doc?a=1&b=2#sec', tier: 1, lang: 'en' }]);
    assert(
      'BibTeX escapes title specials without corrupting url',
      bib.includes('\\textbackslash{}') &&
        !bib.includes('\\textbackslash\\{\\}') &&
        bib.includes('\\&') &&
        bib.includes('\\%') &&
        bib.includes('url = {https://example.invalid/my_doc?a=1&b=2#sec}')
    );

    const mdEra = importMarkdownNote('---\nkind: era\nid: e1\nreview:\n  actor: human\n---\n\nPrimary thesis paragraph.\n');
    assert('Markdown import strips forged human review and maps era body to thesis', mdEra.review === undefined && mdEra.thesis === 'Primary thesis paragraph.' && mdEra.summary === undefined);

    // Markdown export -> CLI import without --kind infers ledger_kind cleanly.
    const mdVault = join(scratch, 'md-vault');
    const mdExp = spawnSync(process.execPath, [join(ROOT, 'bin', 'deepepisteme.js'), 'export', join(scratch, 'deployment-json'), '--format', 'markdown', '--out', mdVault], {
      cwd: ROOT,
      encoding: 'utf8'
    });
    const mdImpOut = join(scratch, 'md-imported.yaml');
    const mdImp = spawnSync(
      process.execPath,
      [join(ROOT, 'bin', 'deepepisteme.js'), 'import', join(scratch, 'deployment-json'), '--format', 'markdown', '--in', join(mdVault, 'source', 'src-1.md'), '--out', mdImpOut],
      { cwd: ROOT, encoding: 'utf8' }
    );
    const mdParsed = mdImp.status === 0 ? (parseYaml(readFileSync(mdImpOut, 'utf8')) as Record<string, unknown[]>) : {};
    assert('CLI import --format markdown infers kind without --kind', mdExp.status === 0 && mdImp.status === 0 && Array.isArray(mdParsed.source) && mdParsed.source.length === 1);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }

  console.log(`\n${passes}/${passes + failures} checks passed\n`);
  if (failures > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
