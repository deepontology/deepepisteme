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
import { computeEntityIndices, type ContributingRecordCounts } from '../src/site/indices.ts';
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

function countVerifiedRecords(dataset: Record<string, unknown>): number {
  let count = 0;
  for (const list of Object.values(dataset)) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (
        item !== null &&
        typeof item === 'object' &&
        typeof (item as { id?: unknown }).id === 'string' &&
        (item as { id: string }).id.length > 0 &&
        (item as { verification?: unknown }).verification === 'verified'
      ) {
        count++;
      }
    }
  }
  return count;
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

class StubElement {
  tagName: string;
  className = '';
  textContent = '';
  value = '';
  hidden = false;
  tabIndex = -1;
  type = '';
  style: Record<string, string> = {};
  dataset: Record<string, string> = {};
  children: StubElement[] = [];
  attributes: Record<string, string> = {};
  listeners = new Map<string, ((ev: Record<string, unknown>) => void)[]>();
  classList: { toggle(name: string, force?: boolean): void; add(name: string): void; remove(name: string): void };
  private html = '';

  constructor(tag = 'div') {
    this.tagName = tag.toUpperCase();
    this.classList = {
      toggle: (name: string, force?: boolean): void => {
        const classes = new Set(this.className.split(/\s+/).filter(Boolean));
        const want = force === undefined ? !classes.has(name) : force;
        if (want) classes.add(name);
        else classes.delete(name);
        this.className = Array.from(classes).join(' ');
      },
      add: (name: string): void => {
        const classes = new Set(this.className.split(/\s+/).filter(Boolean));
        classes.add(name);
        this.className = Array.from(classes).join(' ');
      },
      remove: (name: string): void => {
        const classes = new Set(this.className.split(/\s+/).filter(Boolean));
        classes.delete(name);
        this.className = Array.from(classes).join(' ');
      }
    };
  }

  get innerHTML(): string {
    return this.html;
  }

  set innerHTML(value: string) {
    this.html = String(value);
    this.children = [];
  }

  setAttribute(name: string, value: string): void {
    this.attributes[name] = String(value);
  }

  getAttribute(name: string): string | null {
    return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null;
  }

  addEventListener(type: string, fn: (ev: Record<string, unknown>) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }

  appendChild(child: StubElement): StubElement {
    this.children.push(child);
    return child;
  }

  querySelectorAll(selector: string): StubElement[] {
    const out: StubElement[] = [];
    const wanted = selector.startsWith('.') ? selector.slice(1) : null;
    const visit = (node: StubElement): void => {
      for (const child of node.children) {
        if (wanted !== null && child.className.split(/\s+/).includes(wanted)) out.push(child);
        visit(child);
      }
    };
    visit(this);
    return out;
  }

  focus(): void {}
  select(): void {}
  scrollIntoView(): void {}
}

interface RankingsClientHarness {
  rows: StubElement[];
  inspector: StubElement;
  palette: StubElement;
  trigger: StubElement;
  paletteList: StubElement;
  fetched: string[];
  dispatch(el: StubElement, type: string, event?: Record<string, unknown>): void;
  dispatchDocument(type: string, event?: Record<string, unknown>): void;
}

async function bootRankingsClient(
  appJs: string,
  dataset: Record<string, unknown>
): Promise<RankingsClientHarness> {
  const ids = new Map<string, StubElement>();
  const addId = (id: string, tag = 'div', hidden = false): StubElement => {
    const el = new StubElement(tag);
    el.hidden = hidden;
    ids.set(id, el);
    return el;
  };
  const inspector = addId('inspector', 'aside', true);
  addId('inspector-backdrop', 'div', true);
  const palette = addId('search-palette', 'div', true);
  const trigger = addId('palette-trigger', 'button');
  addId('palette-input', 'input');
  const paletteList = addId('palette-list', 'div');
  addId('palette-status', 'div');
  addId('palette-close', 'button');
  const rankingsStage = addId('rankings-stage', 'div');
  addId('rankings-status', 'span');
  addId('rankings-basis-floor', 'select');
  addId('rankings-weights-toggle', 'button');
  addId('rankings-weights-reset', 'button');
  addId('rankings-weights', 'div', true);

  const body = new StubElement('body');
  body.setAttribute('data-page', 'rankings');
  body.setAttribute('data-root', '');

  const documentListeners = new Map<string, ((ev: Record<string, unknown>) => void)[]>();
  const documentStub = {
    readyState: 'complete',
    body,
    documentElement: new StubElement('html'),
    getElementById(id: string): StubElement | null {
      return ids.get(id) ?? null;
    },
    querySelectorAll(_selector: string): StubElement[] {
      return [];
    },
    querySelector(_selector: string): StubElement | null {
      return null;
    },
    createElement(tag: string): StubElement {
      return new StubElement(tag);
    },
    createDocumentFragment(): StubElement {
      return new StubElement('#fragment');
    },
    addEventListener(type: string, fn: (ev: Record<string, unknown>) => void): void {
      const list = documentListeners.get(type) ?? [];
      list.push(fn);
      documentListeners.set(type, list);
    }
  };

  const fetched: string[] = [];
  const windowStub = {
    location: { search: '', pathname: '/rankings/', href: '' },
    history: { replaceState(): void {} },
    addEventListener(): void {},
    matchMedia(): { matches: boolean } {
      return { matches: false };
    }
  };

  const sandbox: Record<string, unknown> = {
    document: documentStub,
    window: windowStub,
    fetch: (url: string) => {
      fetched.push(url);
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve(structuredClone(dataset))
      });
    },
    URLSearchParams,
    console
  };

  new Script(appJs).runInNewContext(sandbox);
  await new Promise<void>((resolve) => setImmediate(resolve));

  const dispatch = (el: StubElement, type: string, event: Record<string, unknown> = {}): void => {
    const ev: Record<string, unknown> = {
      type,
      target: el,
      preventDefault(): void {},
      stopPropagation(): void {},
      ...event
    };
    for (const fn of el.listeners.get(type) ?? []) fn(ev);
  };
  const dispatchDocument = (type: string, event: Record<string, unknown> = {}): void => {
    const ev: Record<string, unknown> = {
      type,
      target: body,
      preventDefault(): void {},
      stopPropagation(): void {},
      ...event
    };
    for (const fn of documentListeners.get(type) ?? []) fn(ev);
  };

  return {
    rows: rankingsStage.querySelectorAll('.rankings-row'),
    inspector,
    palette,
    trigger,
    paletteList,
    fetched,
    dispatch,
    dispatchDocument
  };
}

async function main(): Promise<void> {
  assert(
    'countVerifiedRecords ignores entries without a non-empty string id',
    countVerifiedRecords({
      meta: { verification: 'verified' },
      event: [
        { id: 'counted', verification: 'verified' },
        { verification: 'verified' },
        { id: '', verification: 'verified' },
        { id: 7, verification: 'verified' },
        { id: 'unverified', verification: 'unflagged' },
        null
      ]
    }) === 1
  );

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

      const dataset = JSON.parse(readFileSync(join(out, 'dataset.json'), 'utf8')) as Record<string, unknown> & {
        meta: {
          datasetHash: string;
          jurisdiction?: string;
          layers?: unknown;
          bbox?: unknown;
          indexWeights?: unknown;
        };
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
        const expectedVerified = countVerifiedRecords(dataset);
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
        assert(
          `${example.name}: rankings authority formula names the housed-position fallback`,
          rankingsHtml.includes(
            '<li><strong>Authority</strong>: basis-weighted positions held; for an institution or company, positions held plus roles housed, falling back to housed positions when no role records exist for that entity.</li>'
          ),
          'authority formula copy does not match the documented fallback wording'
        );
        assert(
          `${example.name}: rankings survival formula names the touching-record span and rounding`,
          rankingsHtml.includes(
            '<li><strong>Survival</strong>: years between the earliest and latest dates on touching positions, events and relationships, rounded to one decimal.</li>'
          ),
          'survival formula copy does not match the documented rounding wording'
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
          'ruritania: emitted dataset carries configured vocabulary layers',
          Array.isArray(dataset.meta.layers) && dataset.meta.layers.length > 0,
          JSON.stringify(dataset.meta.layers)
        );
        {
          const bbox = dataset.meta.bbox;
          const bboxRecord =
            bbox !== null && typeof bbox === 'object' && !Array.isArray(bbox)
              ? (bbox as Record<string, unknown>)
              : null;
          assert(
            'ruritania: emitted dataset carries a finite bounding box',
            bboxRecord !== null &&
              ['lonMin', 'lonMax', 'latMin', 'latMax'].every(
                (key) =>
                  typeof bboxRecord[key] === 'number' && Number.isFinite(bboxRecord[key] as number)
              ),
            JSON.stringify(bbox)
          );
        }
        assert(
          'ruritania: emitted dataset carries the configured index weights end to end',
          JSON.stringify(dataset.meta.indexWeights) === JSON.stringify(atlasDefaults.index),
          JSON.stringify(dataset.meta.indexWeights)
        );
        {
          const storedHash = dataset.meta.datasetHash;
          const leaveOne: readonly [string, readonly string[]][] = [
            ['meta.layers', ['meta.bbox', 'meta.indexWeights']],
            ['meta.bbox', ['meta.layers', 'meta.indexWeights']],
            ['meta.indexWeights', ['meta.layers', 'meta.bbox']]
          ];
          for (const [kept, drop] of leaveOne) {
            assert(
              `ruritania: leaving ${kept} in the projection does not reproduce meta.datasetHash`,
              canonicalHash(dataset, { drop }) !== storedHash,
              `dropping ${JSON.stringify(drop)} still matched meta.datasetHash`
            );
          }
          assert(
            'ruritania: dropping all three site meta fields reproduces meta.datasetHash',
            verifySiteDatasetHash(dataset) === true &&
              canonicalHash(dataset, { drop: SITE_META_DROP_PATHS }) === storedHash
          );
        }
        assert(
          'ruritania: verifySiteDatasetHash rejects missing meta',
          !verifySiteDatasetHash({ event: [] }) &&
            !verifySiteDatasetHash(null) &&
            !verifySiteDatasetHash('dataset')
        );
        assert(
          'ruritania: verifySiteDatasetHash rejects malformed meta.datasetHash',
          !verifySiteDatasetHash({ meta: { datasetHash: 'not-a-hash' } }) &&
            !verifySiteDatasetHash({ meta: { datasetHash: 42 } }) &&
            !verifySiteDatasetHash({ meta: { datasetHash: 'a'.repeat(63) } })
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
      const dataset = JSON.parse(readFileSync(join(out, 'dataset.json'), 'utf8')) as Record<string, unknown>;
      assert(
        'verified fixture: dataset.json counts exactly one verified record',
        countVerifiedRecords(dataset) === 1,
        String(countVerifiedRecords(dataset))
      );
      const events = Array.isArray(dataset.event) ? dataset.event : [];
      const verifiedEvent = events.find(
        (item) =>
          item !== null &&
          typeof item === 'object' &&
          (item as { id?: unknown }).id === 'ev-verified-fixture'
      ) as Record<string, unknown> | undefined;
      const review =
        verifiedEvent !== undefined &&
        verifiedEvent.review !== null &&
        typeof verifiedEvent.review === 'object' &&
        !Array.isArray(verifiedEvent.review)
          ? (verifiedEvent.review as Record<string, unknown>)
          : undefined;
      assert(
        'verified fixture: ev-verified-fixture carries verification and the human source-check review',
        verifiedEvent !== undefined &&
          verifiedEvent.verification === 'verified' &&
          review !== undefined &&
          review.method === 'source-check' &&
          review.actor === 'human',
        JSON.stringify(verifiedEvent ?? null).slice(0, 240)
      );
      const overviewHtml = readFileSync(join(out, 'index.html'), 'utf8');
      assert(
        'verified fixture: overview shows one human-verified record',
        overviewHtml.includes('<strong>1</strong> human-verified') &&
          overviewHtml.includes('<strong>verified</strong>: 1'),
        'overview does not render the verified fixture count'
      );
      const recordPage = join(out, 'e', 'ev-verified-fixture', 'index.html');
      assert('verified fixture: per-record page exists', existsSync(recordPage), recordPage);
      if (existsSync(recordPage)) {
        const recordHtml = readFileSync(recordPage, 'utf8');
        assert(
          'verified fixture: per-record page has zero script tags',
          !recordHtml.includes('<script'),
          'per-record page contains a script tag'
        );
        assert(
          'verified fixture: per-record page names the verification state and review method',
          recordHtml.includes('verified') && recordHtml.includes('source-check'),
          'per-record page does not mention verified and source-check'
        );
      }
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }

  // 8. Deep Slop fixture: record counts, no group-layer chips, dataset hash parity.
  {
    const work = tempDir('deepslop');
    try {
      const out = join(work, 'out');
      const result = await buildSite(join(ROOT, 'examples', 'deepslop'), { outDir: out });
      assert('deepslop: buildSite ok', result.ok === true, JSON.stringify(result.findings.slice(0, 3)));
      assert('deepslop: recordCount is 370', result.recordCount === 370, String(result.recordCount));
      const overview = readFileSync(join(out, 'index.html'), 'utf8');
      assert(
        'deepslop: overview counts 370 records',
        overview.includes('<strong>370</strong> records'),
        'overview stats row does not show 370 records'
      );
      const exploreHtml = readFileSync(join(out, 'explore', 'index.html'), 'utf8');
      const timelineHtml = readFileSync(join(out, 'timeline', 'index.html'), 'utf8');
      assert(
        'deepslop: overview, explore and timeline have no group-layer kind',
        !overview.includes('>group-layer<') &&
          !exploreHtml.includes('>group-layer<') &&
          !timelineHtml.includes('>group-layer<'),
        'group-layer appears as a record kind'
      );
      const dataset = JSON.parse(readFileSync(join(out, 'dataset.json'), 'utf8')) as {
        meta: { layers?: unknown };
      };
      assert(
        'deepslop: dataset.json verifies its hash and carries non-empty layers',
        verifySiteDatasetHash(dataset) &&
          Array.isArray(dataset.meta.layers) &&
          dataset.meta.layers.length > 0,
        JSON.stringify(dataset.meta.layers)
      );
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }

  // 9. Rankings inspector counts table, notes and escaping in the emitted client.
  {
    const work = tempDir('rankings-inspector');
    try {
      const out = join(work, 'out');
      const built = await buildSite(join(ROOT, 'examples', 'ruritania'), { outDir: out });
      assert(
        'rankings inspector: fixture site builds',
        built.ok === true,
        JSON.stringify(built.findings.slice(0, 3))
      );
      const appJs = readFileSync(join(out, 'assets', 'app.js'), 'utf8');

      const xssName = '<img src=x onerror=alert(1)>';
      const syntheticDataset: Record<string, unknown> = {
        meta: { jurisdiction: 'Synthetic', layers: ['political', 'economic'] },
        person: [{ id: 'xss-person', name_en: xssName, layers: ['political'], basis: 'documented' }],
        institution: [
          { id: 'role-inst', name_en: 'Role Institution', layers: ['political'], basis: 'documented' },
          { id: 'fallback-inst', name_en: 'Fallback Institution', layers: ['economic'], basis: 'reported' }
        ],
        role: [
          { id: 'syn-role-1', institution: 'role-inst', basis: 'documented' },
          { id: 'syn-role-2', institution: 'role-inst', basis: 'reported' }
        ],
        position: [
          { id: 'syn-pos-1', holder: 'xss-person', institution: 'role-inst', role: 'syn-role-1', start: '2010-01-01', end: '2012-01-01', basis: 'documented' },
          { id: 'syn-pos-2', holder: 'xss-person', institution: 'role-inst', role: 'syn-role-2', start: '2012-01-01', end: '2014-01-01', basis: 'reported' },
          { id: 'syn-pos-3', holder: 'external-holder', institution: 'fallback-inst', start: '2011-01-01', end: '2015-01-01', basis: 'documented' },
          { id: 'syn-pos-4', holder: 'external-holder-2', institution: 'fallback-inst', start: '2013-01-01', end: '2016-01-01', basis: 'inferred' }
        ],
        relationship: [
          { id: 'syn-rel-1', from: 'xss-person', to: 'fallback-inst', basis: 'documented' },
          { id: 'syn-rel-2', from: 'role-inst', to: 'fallback-inst', basis: 'reported' }
        ],
        event: [
          { id: 'syn-ev-1', date: '2015-05-01', actors: ['xss-person'], institutions: ['role-inst', 'fallback-inst'], basis: 'documented' }
        ],
        contract: [
          { id: 'syn-ctr-1', institution: 'role-inst', winner: 'fallback-inst', basis: 'documented' }
        ],
        agreement: [
          { id: 'syn-agr-1', parties: ['xss-person', 'role-inst', 'fallback-inst'], basis: 'inferred' }
        ]
      };

      const expectedScores = computeEntityIndices(syntheticDataset);
      const expectedById = new Map(expectedScores.map((score) => [score.id, score]));
      const harness = await bootRankingsClient(appJs, syntheticDataset);
      assert(
        'rankings inspector: client fetched dataset.json once',
        harness.fetched.length === 1 && harness.fetched[0] === 'dataset.json',
        JSON.stringify(harness.fetched)
      );
      assert(
        'rankings inspector: three entity rows render',
        harness.rows.length === 3,
        String(harness.rows.length)
      );
      assert(
        'rankings inspector: table rows escape hostile entity titles',
        harness.rows.some((row) => row.innerHTML.includes('&lt;img src=x onerror=alert(1)&gt;')) &&
          harness.rows.every((row) => !row.innerHTML.includes('<img src=x')),
        harness.rows.map((row) => row.innerHTML).join('\n').slice(0, 400)
      );

      const rowFor = (id: string): StubElement | undefined =>
        harness.rows.find((row) => row.innerHTML.includes(`&middot; ${id}</span>`));
      const parseCount = (html: string, label: string): number | undefined => {
        const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const match = html.match(
          new RegExp(`<t[hd][^>]*>\\s*${escaped}\\s*</t[hd]>\\s*<t[hd][^>]*>\\s*(\\d+)\\s*</t[hd]>`)
        );
        return match ? Number(match[1]) : undefined;
      };
      const countsSection = (html: string): string => {
        const start = html.indexOf('data-inspector-section="rankings-counts"');
        if (start === -1) return '';
        const tableStart = html.indexOf('<table', start);
        const tableEnd = tableStart === -1 ? -1 : html.indexOf('</table>', tableStart);
        return tableEnd === -1 ? '' : html.slice(start, tableEnd);
      };
      const countFields: readonly [string, keyof ContributingRecordCounts][] = [
        ['Positions held', 'positionsHeld'],
        ['Positions housed', 'positionsHoused'],
        ['Roles housed', 'rolesHoused'],
        ['Relationships', 'relationships'],
        ['Events', 'events'],
        ['Contracts', 'contracts'],
        ['Agreements', 'agreements'],
        ['Total contributing records', 'total']
      ];

      for (const id of ['xss-person', 'role-inst', 'fallback-inst']) {
        const row = rowFor(id);
        assert(`rankings inspector: row exists for ${id}`, row !== undefined);
        const expected = expectedById.get(id);
        assert(`rankings inspector: computeEntityIndices scores ${id}`, expected !== undefined);
        if (row === undefined || expected === undefined) continue;
        harness.dispatch(row, 'click');
        const html = harness.inspector.innerHTML;
        const section = countsSection(html);
        assert(
          `rankings inspector: ${id} renders the rankings-counts section`,
          harness.inspector.hidden === false &&
            html.includes('<div class="inspector-section" data-inspector-section="rankings-counts">') &&
            html.includes('<table class="attributes-table rankings-counts-table">'),
          html.slice(0, 400)
        );
        assert(
          `rankings inspector: ${id} heading names the contributing total`,
          html.includes(`<h3>Contributing records (${expected.counts.total})</h3>`),
          `missing heading for total ${expected.counts.total}`
        );
        const renderedCounts = countFields.map(([label]) => parseCount(section, label));
        const expectedCounts = countFields.map(([, field]) => expected.counts[field]);
        assert(
          `rankings inspector: ${id} contributing counts match computeEntityIndices exactly`,
          section.includes('Total contributing records') &&
            renderedCounts.every((value, index) => value === expectedCounts[index]),
          JSON.stringify({ rendered: renderedCounts, expected: expectedCounts })
        );
        if (id === 'xss-person') {
          assert(
            'rankings inspector: inspector escapes hostile entity titles',
            html.includes('&lt;img') && !html.includes('<img src=x'),
            html.slice(0, 400)
          );
        }
        if (id === 'role-inst') {
          assert(
            'rankings inspector: role-backed institution note mentions roles housed',
            html.includes('roles housed'),
            'missing roles housed note'
          );
        }
        if (id === 'fallback-inst') {
          assert(
            'rankings inspector: fallback institution note mentions falls back to housed positions',
            html.includes('falls back to housed positions'),
            'missing housed-position fallback note'
          );
        }
      }

      const enterRow = rowFor('role-inst');
      if (enterRow !== undefined) {
        harness.inspector.innerHTML = '';
        harness.dispatch(enterRow, 'keydown', { key: 'Enter' });
        const html = harness.inspector.innerHTML;
        const enterTotal = expectedById.get('role-inst')?.counts.total ?? -1;
        assert(
          'rankings inspector: Enter keydown opens the rankings counts section',
          html.includes('data-inspector-section="rankings-counts"') &&
            html.includes(`<h3>Contributing records (${enterTotal})</h3>`) &&
            !html.includes('<img src=x'),
          html.slice(0, 300)
        );
      }

      harness.dispatch(harness.trigger, 'click');
      assert(
        'rankings inspector: search palette opens without crashing',
        harness.palette.hidden === false
      );
      const paletteItems = harness.paletteList.querySelectorAll('.palette-item');
      assert(
        'rankings inspector: palette renders selectable hits',
        paletteItems.length > 0,
        String(paletteItems.length)
      );
      if (paletteItems.length > 0) {
        harness.dispatch(paletteItems[0], 'click');
        assert(
          'rankings inspector: non-rankings open does not leak stale rankings counts',
          harness.palette.hidden === true &&
            !harness.inspector.innerHTML.includes('data-inspector-section="rankings-counts"'),
          harness.inspector.innerHTML.slice(0, 300)
        );
      }
      harness.dispatchDocument('keydown', { key: 'Escape' });
      assert(
        'rankings inspector: Escape closes the inspector and clears its content',
        harness.inspector.hidden === true && harness.inspector.innerHTML === ''
      );
      harness.dispatch(harness.trigger, 'click');
      assert(
        'rankings inspector: search palette reopens after Escape',
        harness.palette.hidden === false
      );
      harness.dispatchDocument('keydown', { key: 'Escape' });
      assert(
        'rankings inspector: Escape closes the open search palette',
        harness.palette.hidden === true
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
