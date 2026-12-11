/**
 * test/site.ts: the static site builder, live server and new CLI commands.
 *
 * buildSite runs on the shipped Ruritania example plus temp-scaffolded AI and
 * Finance deployments and asserts the full file set, a 64-hex datasetHash,
 * zero-JS per-record pages (including custom kinds) and the sitemap. The
 * fail-closed path asserts a broken deployment writes nothing. The live server
 * test starts startSiteServer on the built Ruritania site with the desk
 * enabled, fetches the core pages and desk endpoints, and checks path traversal
 * is refused. The CLI tests spawn bin/deepepisteme.js for `site`, `diff` and
 * `init --template ai`. Every temp directory is removed in a finally.
 */

import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Script } from 'node:vm';
import { initDeployment, type InitTemplate } from '../src/ops/init.ts';
import { loadDeployment } from '../src/ops/loader.ts';
import { hash as canonicalHash } from '../src/kernel/canonical.ts';
import { atlasDefaults } from '../src/atlas/vocabulary.ts';
import { buildSite, SITE_META_DROP_PATHS, verifySiteDatasetHash } from '../src/site/build.ts';
import { startSiteServer } from '../src/site/serve.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const BIN = join(ROOT, 'bin', 'deepepisteme.js');

let failures = 0;
let passes = 0;
const tempDirs: string[] = [];

function assert(name: string, cond: boolean, detail = '') {
  if (cond) {
    passes++;
    console.log(`  ✓ ${name}`);
  } else {
    failures++;
    console.error(`  ✗ ${name}${detail ? `: ${detail}` : ''}`);
  }
}

function tempDir(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `deepepisteme-site-${label}-`));
  tempDirs.push(dir);
  return dir;
}

function cleanupTempDirs(): void {
  for (const dir of tempDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best effort: a leftover temp dir is reported by the gate below.
    }
  }
}

function runCli(args: readonly string[]) {
  return spawnSync(process.execPath, [BIN, ...args], { cwd: ROOT, encoding: 'utf8' });
}

function makeVerifiedCopy(work: string): string {
  const copy = join(work, 'ruritania-verified');
  cpSync(join(ROOT, 'examples', 'ruritania'), copy, { recursive: true });
  const dep = readFileSync(join(copy, 'deployment.ts'), 'utf8');
  writeFileSync(
    join(copy, 'deployment.ts'),
    dep.replaceAll('../../src/', `${pathToFileURL(join(ROOT, 'src')).href}/`)
  );
  const events = readFileSync(join(copy, 'data', 'events.yaml'), 'utf8');
  writeFileSync(
    join(copy, 'data', 'events.yaml'),
    `${events}
- id: ev-verified-fixture
  date: "2024-05-01"
  title_en: "Verified fixture event"
  category: political
  summary: "A fixture event carrying a human source-check review."
  confidence: B
  verification: verified
  review:
    by: maintainer
    date: "2024-06-01"
    method: source-check
    actor: human
    note: "Checked against the cited gazette text."
  sources: [gazette-2024-decree-11]
`
  );
  return copy;
}

function makeBrokenCopy(work: string): string {
  const copy = join(work, 'ruritania');
  cpSync(join(ROOT, 'examples', 'ruritania'), copy, { recursive: true });

  const dep = readFileSync(join(copy, 'deployment.ts'), 'utf8');
  writeFileSync(
    join(copy, 'deployment.ts'),
    dep.replaceAll('../../src/', `${pathToFileURL(join(ROOT, 'src')).href}/`)
  );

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

const CORE_FILES: readonly string[] = [
  'index.html',
  'explore/index.html',
  'events/index.html',
  'timeline/index.html',
  'network/index.html',
  'globe/index.html',
  'rankings/index.html',
  'methodology/index.html',
  'assets/style.css',
  'assets/app.js',
  'dataset.json',
  'sources.csv',
  'interval-trims.json',
  'llms.txt',
  'records-index.json',
  'sitemap.xml'
];

interface RecordsIndexEntry {
  id: string;
  kind: string;
  title: string;
  url: string;
  jsonUrl: string;
}

const ENGINE_SPEC = pathToFileURL(join(ROOT, 'src', 'index.ts')).href;

function localTempDir(label: string): string {
  const dir = mkdtempSync(join(ROOT, `.tmp-site-${label}-`));
  tempDirs.push(dir);
  return dir;
}

const SITE_CASES: readonly { name: string; template?: InitTemplate; extraKind?: string }[] = [
  { name: 'ruritania' },
  { name: 'ai-scaffold', template: 'ai', extraKind: 'model-release' },
  { name: 'finance-scaffold', template: 'finance', extraKind: 'filing' }
];

async function main(): Promise<void> {
  // 1. buildSite on Ruritania and temp-scaffolded AI / Finance templates.
  for (const example of SITE_CASES) {
    const work = example.template ? localTempDir(example.name) : tempDir(example.name);
    try {
      const sourceDir = example.template
        ? initDeployment(join(work, 'src'), {
            template: example.template,
            name: example.name,
            engineSpecifier: ENGINE_SPEC
          }).dir
        : join(ROOT, 'examples', example.name);
      const out = join(work, 'out');
      const result = await buildSite(sourceDir, { outDir: out });

      assert(`${example.name}: buildSite ok`, result.ok === true, JSON.stringify(result.findings.slice(0, 3)));
      assert(
        `${example.name}: datasetHash is 64 hex chars`,
        typeof result.datasetHash === 'string' && /^[0-9a-f]{64}$/.test(result.datasetHash),
        String(result.datasetHash)
      );
      assert(
        `${example.name}: recordCount is positive`,
        result.recordCount > 0,
        String(result.recordCount)
      );

      for (const file of CORE_FILES) {
        assert(`${example.name}: writes ${file}`, existsSync(join(out, file)), join(out, file));
      }

      assert(
        `${example.name}: no duplicate root styles.css`,
        !existsSync(join(out, 'styles.css'))
      );

      const dataset = JSON.parse(readFileSync(join(out, 'dataset.json'), 'utf8')) as {
        meta: { datasetHash: string };
      };
      assert(
        `${example.name}: dataset.json hash matches result`,
        dataset.meta.datasetHash === result.datasetHash,
        `${dataset.meta.datasetHash} !== ${String(result.datasetHash)}`
      );
      assert(
        `${example.name}: site dataset.json hash recomputes from the emitted file`,
        canonicalHash(dataset, { drop: SITE_META_DROP_PATHS }) === dataset.meta.datasetHash &&
          verifySiteDatasetHash(dataset),
        'hash with SITE_META_DROP_PATHS does not reproduce the stored meta.datasetHash'
      );
      assert(
        `${example.name}: site drop paths are the documented site meta fields`,
        JSON.stringify(SITE_META_DROP_PATHS) === JSON.stringify(['meta.layers', 'meta.bbox', 'meta.indexWeights']),
        JSON.stringify(SITE_META_DROP_PATHS)
      );
      {
        const tampered = structuredClone(dataset) as { meta: { datasetHash: string; jurisdiction?: string } };
        tampered.meta.jurisdiction = 'Tampered';
        assert(
          `${example.name}: verifySiteDatasetHash rejects a tampered dataset`,
          !verifySiteDatasetHash(tampered),
          'a changed jurisdiction still verified'
        );
      }

      const recordsIndex = JSON.parse(readFileSync(join(out, 'records-index.json'), 'utf8')) as {
        count: number;
        records: RecordsIndexEntry[];
      };
      assert(
        `${example.name}: records-index count matches recordCount`,
        recordsIndex.count === result.recordCount && recordsIndex.records.length === result.recordCount,
        `${recordsIndex.count} / ${recordsIndex.records.length} !== ${result.recordCount}`
      );

      {
        const expectedVerified = Object.values(dataset as Record<string, unknown>).reduce<number>(
          (n, list) =>
            n +
            (Array.isArray(list)
              ? list.filter(
                  (item) =>
                    item !== null &&
                    typeof item === 'object' &&
                    typeof (item as { id?: unknown }).id === 'string' &&
                    ((item as { id: string }).id.length > 0) &&
                    (item as { verification?: unknown }).verification === 'verified'
                ).length
              : 0),
          0
        );
        const overviewHtml = readFileSync(join(out, 'index.html'), 'utf8');
        assert(
          `${example.name}: overview shows the human-verified count, zero included`,
          overviewHtml.includes(`<strong>${expectedVerified}</strong> human-verified`) &&
            overviewHtml.includes(`<strong>verified</strong>: ${expectedVerified}`),
          `expected ${expectedVerified} verified in the overview stats and coverage list`
        );
        const rankingsHtml = readFileSync(join(out, 'rankings', 'index.html'), 'utf8');
        assert(
          `${example.name}: rankings page explains its formulas and limits`,
          rankingsHtml.includes('How each index is calculated') &&
            rankingsHtml.includes('dataset indicators') &&
            rankingsHtml.includes('leading entity'),
          'rankings formulas or dataset-indicator disclaimer missing'
        );
      }

      if (example.name === 'ruritania') {
        const overview = readFileSync(join(out, 'index.html'), 'utf8');
        assert(
          'ruritania: overview total counts records, not group layers',
          overview.includes('<strong>50</strong> records') &&
            overview.includes('<strong>20</strong> record kinds') &&
            !overview.includes('<strong>52</strong> records'),
          'overview stats row does not show 50 records / 20 record kinds'
        );
        assert(
          'ruritania: overview has no group-layer kind card',
          !overview.includes('>group-layer<'),
          'group-layer presentation rows are presented as a record kind'
        );
        const exploreHtml = readFileSync(join(out, 'explore', 'index.html'), 'utf8');
        const timelineHtml = readFileSync(join(out, 'timeline', 'index.html'), 'utf8');
        assert(
          'ruritania: explore has no group-layer kind chip',
          !exploreHtml.includes('>group-layer<'),
          'explore filter chips present group-layer as a record kind'
        );
        assert(
          'ruritania: timeline has no group-layer kind chip',
          !timelineHtml.includes('>group-layer<'),
          'timeline filter chips present group-layer as a record kind'
        );
        assert(
          'ruritania: emitted dataset carries the configured index weights end to end',
          JSON.stringify((dataset.meta as { indexWeights?: unknown }).indexWeights) ===
            JSON.stringify(atlasDefaults.index),
          JSON.stringify((dataset.meta as { indexWeights?: unknown }).indexWeights)
        );
      }

      const target =
        example.extraKind !== undefined
          ? recordsIndex.records.find((r) => r.kind === example.extraKind)
          : recordsIndex.records[0];
      assert(
        `${example.name}: records-index has a ${example.extraKind ?? 'record'} entry`,
        target !== undefined,
        example.extraKind ?? 'empty index'
      );

      if (target !== undefined) {
        const pagePath = join(out, target.url.replace(/^\//, ''), 'index.html');
        const jsonPath = join(out, target.jsonUrl.replace(/^\//, ''));
        assert(`${example.name}: per-record page exists for ${target.kind}:${target.id}`, existsSync(pagePath), pagePath);
        assert(`${example.name}: per-record JSON twin exists for ${target.kind}:${target.id}`, existsSync(jsonPath), jsonPath);

        if (existsSync(pagePath)) {
          const html = readFileSync(pagePath, 'utf8');
          assert(`${example.name}: per-record page has zero script tags`, !html.includes('<script'));
          assert(
            `${example.name}: per-record page links ../../assets/style.css`,
            html.includes('../../assets/style.css'),
            html.slice(html.indexOf('stylesheet') - 40, html.indexOf('stylesheet') + 80)
          );
        }
        if (existsSync(jsonPath)) {
          const twin = JSON.parse(readFileSync(jsonPath, 'utf8')) as {
            kind: string;
            record: { id: string };
          };
          assert(
            `${example.name}: JSON twin names the record`,
            twin.kind === target.kind && twin.record.id === target.id,
            JSON.stringify(twin).slice(0, 120)
          );
        }
      }

      const sitemap = readFileSync(join(out, 'sitemap.xml'), 'utf8');
      for (const loc of ['/explore/', '/events/', '/timeline/', '/network/', '/globe/', '/rankings/', '/methodology/', '/e/']) {
        assert(`${example.name}: sitemap includes ${loc}`, sitemap.includes(`<loc>${loc}`));
      }
      assert(`${example.name}: sitemap includes the root page`, sitemap.includes('<loc>/</loc>'));

      const eventsHtml = readFileSync(join(out, 'events', 'index.html'), 'utf8');
      assert(
        `${example.name}: events/index.html renders face switchers and rings controls`,
        eventsHtml.includes('data-events-face="rings"') &&
          eventsHtml.includes('data-events-face="timeline"') &&
          eventsHtml.includes('data-events-face="list"') &&
          eventsHtml.includes('id="rings-lens"') &&
          eventsHtml.includes('id="rings-play"')
      );

      const networkHtml = readFileSync(join(out, 'network', 'index.html'), 'utf8');
      assert(
        `${example.name}: network/index.html renders view switchers and zoom controls`,
        networkHtml.includes('data-network-view="map"') &&
          networkHtml.includes('data-network-view="dots"') &&
          networkHtml.includes('data-network-view="matrix"') &&
          networkHtml.includes('data-zoom="in"') &&
          networkHtml.includes('data-zoom="out"') &&
          networkHtml.includes('data-zoom="reset"')
      );

      const globeHtml = readFileSync(join(out, 'globe', 'index.html'), 'utf8');
      assert(
        `${example.name}: globe/index.html renders stage, spin toggle and zoom controls`,
        globeHtml.includes('id="globe-stage"') &&
          globeHtml.includes('id="globe-spin"') &&
          globeHtml.includes('data-globe-zoom="in"') &&
          globeHtml.includes('data-globe-zoom="out"') &&
          globeHtml.includes('data-globe-zoom="reset"')
      );

      const rankingsHtml = readFileSync(join(out, 'rankings', 'index.html'), 'utf8');
      const weightSliderCount = (rankingsHtml.match(/data-weight-key=/g) ?? []).length;
      assert(
        `${example.name}: rankings/index.html renders six weight sliders`,
        weightSliderCount === 6 &&
          ['authority', 'proximity', 'survival', 'brokerage', 'reach', 'influence'].every((key) =>
            rankingsHtml.includes(`data-weight-key="${key}"`)
          ) &&
          rankingsHtml.includes('id="rankings-stage"') &&
          rankingsHtml.includes('id="rankings-weights-toggle"') &&
          rankingsHtml.includes('id="rankings-weights-reset"')
      );

      const overviewHtml = readFileSync(join(out, 'index.html'), 'utf8');
      assert(
        `${example.name}: shell pages carry the search palette and trigger`,
        overviewHtml.includes('id="search-palette"') &&
          overviewHtml.includes('id="palette-trigger"') &&
          overviewHtml.includes('id="palette-input"') &&
          globeHtml.includes('id="search-palette"') &&
          globeHtml.includes('id="palette-trigger"') &&
          rankingsHtml.includes('id="search-palette"') &&
          rankingsHtml.includes('id="palette-trigger"')
      );

      const appJs = readFileSync(join(out, 'assets', 'app.js'), 'utf8');
      let jsValid = false;
      let jsErr = '';
      try {
        new Script(appJs);
        jsValid = true;
      } catch (err) {
        jsErr = err instanceof Error ? err.message : String(err);
      }
      assert(`${example.name}: assets/app.js parses cleanly as valid JS`, jsValid, jsErr);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }

  // 2. buildSite is fail-closed on a broken copy.
  {
    const work = tempDir('broken');
    try {
      const copy = makeBrokenCopy(work);
      const out = join(work, 'broken-out');
      const result = await buildSite(copy, { outDir: out });

      assert('broken: buildSite returns ok false', result.ok === false);
      assert('broken: buildSite recordCount is 0', result.recordCount === 0, String(result.recordCount));
      assert(
        'broken: buildSite findings carry an error',
        result.findings.some((f) => f.severity === 'error'),
        JSON.stringify(result.findings.slice(0, 3))
      );
      assert('broken: buildSite writes no index.html', !existsSync(join(out, 'index.html')));
      assert('broken: buildSite does not create the output directory', !existsSync(out));
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }

  // 3. Live server on the built Ruritania site, desk enabled.
  {
    const work = tempDir('serve');
    try {
      const out = join(work, 'ruritania-site');
      const built = await buildSite(join(ROOT, 'examples', 'ruritania'), { outDir: out });
      assert('serve: Ruritania site builds first', built.ok === true);

      const loaded = await loadDeployment(join(ROOT, 'examples', 'ruritania'));
      const checked = loaded.engine.check(loaded.raw, loaded.register);
      assert('serve: Ruritania resolves for the desk', checked.ok && checked.resolved !== undefined);

      if (checked.resolved !== undefined) {
        const handle = await startSiteServer({
          siteDir: out,
          port: 0,
          desk: {
            dir: join(ROOT, 'examples', 'ruritania'),
            engine: loaded.engine,
            resolved: checked.resolved
          }
        });
        try {
          const rootResp = await fetch(`${handle.url}/`);
          assert('serve: GET / is 200', rootResp.status === 200, String(rootResp.status));
          const rootText = await rootResp.text();
          assert('serve: / names Ruritania', rootText.includes('Ruritania'));

          const exploreResp = await fetch(`${handle.url}/explore/`);
          assert('serve: GET /explore/ is 200', exploreResp.status === 200, String(exploreResp.status));
          const exploreText = await exploreResp.text();
          assert('serve: /explore/ renders the explorer', exploreText.includes('Explore'));

          const eventsResp = await fetch(`${handle.url}/events/`);
          assert('serve: GET /events/ is 200', eventsResp.status === 200, String(eventsResp.status));
          const eventsText = await eventsResp.text();
          assert('serve: /events/ renders the events rings page', eventsText.includes('rings-lens'));

          const globeResp = await fetch(`${handle.url}/globe/`);
          assert('serve: GET /globe/ is 200', globeResp.status === 200, String(globeResp.status));
          const globeText = await globeResp.text();
          assert('serve: /globe/ renders the globe stage', globeText.includes('globe-stage') && globeText.includes('globe-spin'));

          const rankingsResp = await fetch(`${handle.url}/rankings/`);
          assert('serve: GET /rankings/ is 200', rankingsResp.status === 200, String(rankingsResp.status));
          const rankingsText = await rankingsResp.text();
          assert(
            'serve: /rankings/ renders the rankings stage and weight sliders',
            rankingsText.includes('rankings-stage') && rankingsText.includes('data-weight-key="authority"')
          );

          const cssResp = await fetch(`${handle.url}/assets/style.css`);
          assert('serve: GET /assets/style.css is 200', cssResp.status === 200, String(cssResp.status));
          const cssText = await cssResp.text();
          assert('serve: style.css is the site stylesheet', cssText.includes('--bg') && cssText.includes('basis'));

          const jsResp = await fetch(`${handle.url}/assets/app.js`);
          assert('serve: GET /assets/app.js is 200', jsResp.status === 200, String(jsResp.status));
          const jsText = await jsResp.text();
          assert('serve: app.js loads dataset.json', jsText.includes('dataset.json'));

          const deskResp = await fetch(`${handle.url}/_desk`);
          assert('serve: GET /_desk is 200', deskResp.status === 200, String(deskResp.status));
          const deskText = await deskResp.text();
          assert('serve: /_desk renders the verification desk', deskText.includes('Verification Desk'));

          const queueResp = await fetch(`${handle.url}/_desk/api/queue`);
          assert('serve: GET /_desk/api/queue is 200', queueResp.status === 200, String(queueResp.status));
          const queue = (await queueResp.json()) as {
            total: number;
            queue: unknown[];
            packet: unknown;
          };
          assert(
            'serve: desk queue carries records and a packet',
            queue.total > 0 && Array.isArray(queue.queue) && queue.queue.length > 0 && queue.packet !== null && typeof queue.packet === 'object',
            JSON.stringify(queue).slice(0, 200)
          );

          const traversal = await fetch(`${handle.url}/../package.json`);
          assert(
            'serve: path traversal /../package.json is refused',
            traversal.status === 403 || traversal.status === 404,
            String(traversal.status)
          );
          const encodedTraversal = await fetch(`${handle.url}/%2e%2e/package.json`);
          assert(
            'serve: encoded traversal is refused',
            encodedTraversal.status === 403 || encodedTraversal.status === 404,
            String(encodedTraversal.status)
          );
        } finally {
          await handle.close();
        }

        let refused = false;
        try {
          await fetch(`${handle.url}/`);
        } catch {
          refused = true;
        }
        assert('serve: server closes cleanly', refused);
      }
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }

  // 4. CLI: site end to end.
  {
    const work = tempDir('cli-site');
    try {
      const out = join(work, 'cli-out');
      const run = runCli(['site', join('examples', 'ruritania'), '--out', out]);
      assert('cli site: exits 0', run.status === 0, `${run.status} ${run.stdout}${run.stderr}`);
      assert('cli site: writes index.html', existsSync(join(out, 'index.html')));
      assert(
        'cli site: writes the deep pages and assets',
        existsSync(join(out, 'explore', 'index.html')) &&
          existsSync(join(out, 'assets', 'style.css')) &&
          existsSync(join(out, 'assets', 'app.js'))
      );
      if (existsSync(join(out, 'dataset.json'))) {
        const dataset = JSON.parse(readFileSync(join(out, 'dataset.json'), 'utf8')) as {
          meta: { datasetHash: string };
        };
        assert(
          'cli site: stdout names dir, outDir and datasetHash',
          run.stdout.includes('ruritania') && run.stdout.includes(out) && run.stdout.includes(dataset.meta.datasetHash),
          run.stdout
        );
      }
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }

  // 5. CLI: diff end to end.
  {
    const work = tempDir('cli-diff');
    try {
      const beforePath = join(work, 'before.json');
      const afterPath = join(work, 'after.json');
      writeFileSync(
        beforePath,
        JSON.stringify({ meta: { generated: '2026-01-01T00:00:00.000Z' }, x: [{ id: 'a', v: 1 }] }),
        'utf8'
      );
      writeFileSync(
        afterPath,
        JSON.stringify({ meta: { generated: '2026-02-01T00:00:00.000Z' }, x: [{ id: 'a', v: 2 }] }),
        'utf8'
      );

      const changed = runCli(['diff', beforePath, afterPath]);
      assert('cli diff: exits 0 on different files', changed.status === 0, `${changed.status} ${changed.stdout}${changed.stderr}`);
      assert(
        'cli diff: prints the changed scalar',
        changed.stdout.includes('1 -> 2') && changed.stdout.includes('changed path'),
        changed.stdout
      );

      const same = runCli(['diff', beforePath, beforePath]);
      assert('cli diff: exits 0 on identical files', same.status === 0, `${same.status} ${same.stdout}${same.stderr}`);
      assert(
        'cli diff: identical files report no differences',
        same.stdout.includes('no differences in the canonical projection'),
        same.stdout
      );
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }

  // 6. CLI: init --template ai end to end.
  {
    const work = mkdtempSync(join(ROOT, '.tmp-site-init-'));
    tempDirs.push(work);
    try {
      const target = join(work, 'ai-app');
      const run = runCli(['init', target, '--template', 'ai', '--name', 'Starter AI']);
      assert('cli init: exits 0', run.status === 0, `${run.status} ${run.stdout}${run.stderr}`);
      assert('cli init: stdout reports the scaffold', run.stdout.includes('initialized'), run.stdout);

      for (const file of [
        'deployment.ts',
        'site.json',
        'package.json',
        'README.md',
        join('data', 'sources.yaml'),
        join('data', 'model-releases.yaml'),
        join('data', 'institutions.yaml'),
        join('data', 'people.yaml')
      ]) {
        assert(`cli init: scaffolds ${file}`, existsSync(join(target, file)), join(target, file));
      }

      if (existsSync(join(target, 'deployment.ts'))) {
        const deployment = readFileSync(join(target, 'deployment.ts'), 'utf8');
        assert(
          'cli init: ai template declares the model-release kind and name',
          deployment.includes('model-release') && deployment.includes('Starter AI')
        );
      }
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }

  // 7. A verified record with a valid V33 review renders in the overview counts.
  {
    const work = tempDir('verified-fixture');
    try {
      const sourceDir = makeVerifiedCopy(work);
      const out = join(work, 'out');
      const result = await buildSite(sourceDir, { outDir: out });
      assert('verified fixture: buildSite ok', result.ok === true, JSON.stringify(result.findings.slice(0, 3)));
      const overviewHtml = readFileSync(join(out, 'index.html'), 'utf8');
      assert(
        'verified fixture: overview shows one human-verified record',
        overviewHtml.includes('<strong>1</strong> human-verified') &&
          overviewHtml.includes('<strong>verified</strong>: 1'),
        'overview does not render the verified fixture count'
      );
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }
}

main()
  .then(() => {
    cleanupTempDirs();
    console.log(`\n${passes}/${passes + failures} checks passed\n`);
    if (failures) process.exit(1);
  })
  .catch((err: unknown) => {
    cleanupTempDirs();
    console.error(err instanceof Error ? err.stack ?? err.message : String(err));
    process.exit(1);
  });
