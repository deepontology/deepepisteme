/**
 * site/build.ts: build the full static site for one deployment directory.
 *
 * Fail-closed, like `deepepisteme build`: the deployment is loaded and
 * checked first, and when the check has any error the output directory is
 * not created at all. On success this writes the dataset exports, the
 * shared assets, the five shell pages and the per-record archival pages
 * into one output directory.
 *
 * The dataset shape is the same deterministic one the CLI build writes:
 * derived `basis` and `interval` attached to every resolved record, and
 * `meta.datasetHash` computed over the whole dataset with the engine
 * canonical hash.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  AGORA_WELL_KNOWN_PATH,
  buildAgoraDiscoveryManifest,
  renderAgoraLlmsSection
} from '../agora/agent-intake.ts';
import type { Finding } from '../engine.ts';
import { hash as canonicalHash } from '../kernel/canonical.ts';
import { loadDeployment } from '../ops/loader.ts';
import { renderClientScript } from './client.ts';
import { loadSiteConfig, SiteConfigSchema, type SiteConfig, type SiteConfigInput } from './config.ts';
import { writeRecordPages, type SiteDataset } from './records.ts';
import { renderStylesheet } from './theme.ts';
import {
  renderEventsPage,
  renderExplorePage,
  renderGlobePage,
  renderMethodologyPage,
  renderNetworkPage,
  renderOverviewPage,
  renderRankingsPage,
  renderShell,
  renderTimelinePage,
  type OverviewSummary
} from './views.ts';

export type BuildSiteOptions = {
  outDir?: string;
  config?: Partial<SiteConfigInput>;
};

export type BuildSiteResult = {
  ok: boolean;
  outDir: string;
  datasetHash?: string;
  recordCount: number;
  findings: readonly Finding[];
};

/**
 * The site-only meta fields attached to the emitted dataset after its
 * hash is computed. Recomputing `meta.datasetHash` from a site
 * `dataset.json` needs these dropped:
 * `engine.canonical.hash(dataset, { drop: SITE_META_DROP_PATHS })`.
 * The `build` command emits no site meta, so its dataset rehashes
 * directly. If the builder attaches a new meta field after hashing,
 * add its drop path here and the emitted-file tests will fail until
 * the contract moves with it.
 */
export const SITE_META_DROP_PATHS = ['meta.layers', 'meta.bbox', 'meta.indexWeights'] as const;

/** True when a site `dataset.json` value recomputes to its stored `meta.datasetHash`. */
export function verifySiteDatasetHash(dataset: unknown): boolean {
  if (!isRecordValue(dataset) || !isRecordValue(dataset.meta)) return false;
  const stored = dataset.meta.datasetHash;
  if (typeof stored !== 'string' || !/^[0-9a-f]{64}$/.test(stored)) return false;
  return canonicalHash(dataset, { drop: SITE_META_DROP_PATHS }) === stored;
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

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Record counts by kind for display totals. A record is an entry with a
 * string id; presentation kinds such as group-layer carry no id and are
 * not records, so they contribute no count here. The per-kind counts in
 * dataset meta still describe list lengths and are unchanged, so the
 * dataset hash is unaffected.
 */
function recordCountsByKind(
  lists: Record<string, unknown>,
  kinds: readonly string[]
): { counts: Record<string, number>; total: number } {
  const counts: Record<string, number> = {};
  let total = 0;
  for (const kind of kinds) {
    const list = lists[kind];
    const n = Array.isArray(list)
      ? list.filter((item) => isRecordValue(item) && typeof item.id === 'string' && item.id.length > 0).length
      : 0;
    counts[kind] = n;
    total += n;
  }
  return { counts, total };
}

const VERIFICATION_STATES = ['unflagged', 'verified', 'needs-primary-source', 'disputed'] as const;

function overviewSummary(dataset: SiteDataset, counts: Readonly<Record<string, number>>): OverviewSummary {
  const basisCounts: Record<string, number> = {};
  const verificationCounts: Record<string, number> = Object.fromEntries(
    VERIFICATION_STATES.map((state) => [state, 0])
  );
  let disputeCount = 0;
  for (const [kind, list] of Object.entries(dataset)) {
    if (kind === 'meta' || !Array.isArray(list)) continue;
    for (const item of list) {
      if (!isRecordValue(item)) continue;
      const basis = item.basis;
      if (typeof basis === 'string' && basis.length > 0) {
        basisCounts[basis] = (basisCounts[basis] ?? 0) + 1;
      }
      // Verification coverage counts records only (id-bearing entries),
      // and every state is present in the result so a zero verified
      // count is explicit rather than absent.
      const verification = item.verification;
      if (
        typeof item.id === 'string' &&
        item.id.length > 0 &&
        typeof verification === 'string' &&
        verification in verificationCounts
      ) {
        verificationCounts[verification] = (verificationCounts[verification] ?? 0) + 1;
      }
      if (Array.isArray(item.disputes)) disputeCount += item.disputes.length;
    }
  }
  const { counts: recordCounts, total: totalRecords } = recordCountsByKind(dataset, Object.keys(counts));
  const kindCounts: [string, number][] = Object.entries(recordCounts);
  return { totalRecords, basisCounts, disputeCount, kindCounts, verificationCounts };
}

/**
 * Build the static site for one deployment directory into `outDir`
 * (default `<dir>/dist-site`). Returns `ok: false` with the check
 * findings and writes nothing when the deployment does not check clean.
 * A missing or unloadable `deployment.ts` throws, as the loader does.
 */
export async function buildSite(dir: string, opts?: BuildSiteOptions): Promise<BuildSiteResult> {
  const outDir = resolve(opts?.outDir ?? join(dir, 'dist-site'));

  const loaded = await loadDeployment(dir);
  const { engine, register, raw } = loaded;
  const { ok, findings, resolved } = engine.check(raw, register);
  if (!ok || !resolved) {
    return { ok: false, outDir, recordCount: 0, findings };
  }

  const baseConfig = loadSiteConfig(loaded.dir, engine.deployment.name);
  const config: SiteConfig = SiteConfigSchema.parse({ ...baseConfig, ...(opts?.config ?? {}) });

  const counts: Record<string, number> = {};
  const meta: {
    jurisdiction: string;
    generated: string;
    counts: Record<string, number>;
    datasetHash: string;
    layers?: readonly string[];
    bbox?: { lonMin: number; lonMax: number; latMin: number; latMax: number };
    indexWeights?: { discount: Readonly<Record<string, number>> };
  } = {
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

  // Compute canonical datasetHash before attaching the site-only meta fields
  // named in SITE_META_DROP_PATHS, so hash inputs stay unchanged and a
  // consumer can recompute the hash from the emitted file with those drops.
  meta.datasetHash = engine.canonical.hash(dataset);
  meta.layers = [...(engine.deployment.vocabulary?.layers ?? [])];
  if (engine.deployment.bbox !== undefined) {
    meta.bbox = engine.deployment.bbox;
  }
  if (engine.deployment.index !== undefined) {
    meta.indexWeights = engine.deployment.index;
  }
  const siteDataset = dataset as unknown as SiteDataset;
  const datasetHash = meta.datasetHash;

  mkdirSync(outDir, { recursive: true });
  const assetsDir = join(outDir, 'assets');
  mkdirSync(assetsDir, { recursive: true });

  writeFileSync(join(outDir, 'dataset.json'), JSON.stringify(dataset, null, 2) + '\n', 'utf8');

  const sources = (resolved.records.source ?? []) as unknown as readonly Record<string, unknown>[];
  const csv = toCsv(sources, ['id', 'title', 'publisher', 'tier', 'lang', 'date', 'url']);
  writeFileSync(join(outDir, 'sources.csv'), csv, 'utf8');

  writeFileSync(join(outDir, 'interval-trims.json'), JSON.stringify(trims, null, 2) + '\n', 'utf8');

  const { counts: recordCounts } = recordCountsByKind(dataset, Object.keys(counts));
  const baseLlms = buildLlmsTxt({
    jurisdiction: engine.deployment.name,
    datasetHash,
    counts: recordCounts,
    hasSources: sources.length > 0,
    trimCount: trims.length
  });
  const agoraConfig = config.agora;
  const agoraEnabled =
    agoraConfig !== undefined && agoraConfig.enabled !== false && agoraConfig.mode !== 'off';
  const agoraManifest =
    agoraEnabled && agoraConfig !== undefined
      ? buildAgoraDiscoveryManifest(agoraConfig, {
          deploymentId: agoraConfig.deploymentId ?? engine.deployment.name,
          datasetHash
        })
      : undefined;
  const llms =
    agoraManifest !== undefined
      ? `${baseLlms}\n${renderAgoraLlmsSection(agoraManifest)}`
      : baseLlms;
  writeFileSync(join(outDir, 'llms.txt'), llms, 'utf8');
  if (agoraManifest !== undefined) {
    const manifestPath = join(
      outDir,
      ...AGORA_WELL_KNOWN_PATH.split('/').filter((part) => part.length > 0)
    );
    mkdirSync(dirname(manifestPath), { recursive: true });
    writeFileSync(manifestPath, JSON.stringify(agoraManifest, null, 2) + '\n', 'utf8');
  }

  writeFileSync(join(assetsDir, 'style.css'), renderStylesheet(config), 'utf8');
  writeFileSync(join(assetsDir, 'app.js'), renderClientScript(), 'utf8');

  // Filter chips list record kinds only: presentation kinds such as
  // group-layer carry no id-bearing records and would match nothing.
  const kinds = Object.keys(recordCounts).filter((kind) => (recordCounts[kind] ?? 0) > 0);
  const summary = overviewSummary(siteDataset, counts);

  const writePage = (relDir: string, html: string): void => {
    const pageDir = relDir.length > 0 ? join(outDir, relDir) : outDir;
    mkdirSync(pageDir, { recursive: true });
    writeFileSync(join(pageDir, 'index.html'), html, 'utf8');
  };

  writePage(
    '',
    renderShell({
      config,
      pageTitle: 'Overview',
      activeNav: 'overview',
      rootPrefix: '',
      bodyHtml: renderOverviewPage(siteDataset, config, summary),
      datasetHash
    })
  );
  writePage(
    'explore',
    renderShell({
      config,
      pageTitle: 'Explore',
      activeNav: 'explore',
      rootPrefix: '../',
      bodyHtml: renderExplorePage(config, kinds, datasetHash),
      datasetHash
    })
  );
  writePage(
    'events',
    renderShell({
      config,
      pageTitle: 'Events',
      activeNav: 'events',
      rootPrefix: '../',
      bodyHtml: renderEventsPage(siteDataset, config),
      datasetHash
    })
  );
  writePage(
    'timeline',
    renderShell({
      config,
      pageTitle: 'Timeline',
      activeNav: 'timeline',
      rootPrefix: '../',
      bodyHtml: renderTimelinePage(config, kinds, datasetHash),
      datasetHash
    })
  );
  writePage(
    'network',
    renderShell({
      config,
      pageTitle: 'Network',
      activeNav: 'network',
      rootPrefix: '../',
      bodyHtml: renderNetworkPage(config, datasetHash),
      datasetHash
    })
  );
  writePage(
    'globe',
    renderShell({
      config,
      pageTitle: 'Globe',
      activeNav: 'globe',
      rootPrefix: '../',
      bodyHtml: renderGlobePage(siteDataset, config),
      datasetHash
    })
  );
  writePage(
    'rankings',
    renderShell({
      config,
      pageTitle: 'Rankings',
      activeNav: 'rankings',
      rootPrefix: '../',
      bodyHtml: renderRankingsPage(siteDataset, config),
      datasetHash
    })
  );
  writePage(
    'methodology',
    renderShell({
      config,
      pageTitle: 'Methodology',
      activeNav: 'methodology',
      rootPrefix: '../',
      bodyHtml: renderMethodologyPage(engine, siteDataset, config),
      datasetHash
    })
  );

  const recordPages = writeRecordPages(siteDataset, config, outDir);

  return {
    ok: true,
    outDir,
    datasetHash,
    recordCount: recordPages.count,
    findings
  };
}
