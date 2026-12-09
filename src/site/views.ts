/**
 * site/views.ts: HTML page templates for the DeepEpisteme static site kit.
 *
 * Pure string renderers with zero external runtime dependencies. Every
 * interpolated data value passes through escapeHtml, and every external URL
 * passes through safeHref. Interactive pages (explore, timeline, network)
 * mount semantic containers driven by assets/app.js while offering noscript
 * fallbacks to the published JSON exports.
 */

import type { Engine } from '../engine.ts';
import { escapeHtml, safeHref, type SiteConfig } from './config.ts';
import { titleOfRecord, type SiteDataset } from './records.ts';

const BASIS_ORDER = ['documented', 'reported', 'inferred', 'unsubstantiated'] as const;

const BASIS_DESCRIPTIONS: Readonly<Record<(typeof BASIS_ORDER)[number], string>> = {
  documented: 'An official primary record or authoritative instrument states this directly.',
  reported: 'Credible publications report this; attributed to named sources, not primary-verified.',
  inferred: 'No source states this directly; reasoned from structure with explicit falsifiability.',
  unsubstantiated: 'Circulates without reliable evidence. Preserved with attribution, never silently deleted.'
};

const SOURCE_TIERS: readonly { tier: number; label: string; description: string }[] = [
  { tier: 1, label: 'Tier 1: Primary official', description: 'Official gazettes, decrees, statutes, court rulings, and primary registries.' },
  { tier: 2, label: 'Tier 2: Institutional research', description: 'Statistical agencies, parliamentary reports, central banks, and academic research.' },
  { tier: 3, label: 'Tier 3: Established journalism', description: 'National and international reporting with editorial standards.' },
  { tier: 4, label: 'Tier 4: Regional and specialist media', description: 'Local outlets, trade press, and regional reporting.' },
  { tier: 5, label: 'Tier 5: Lead requiring corroboration', description: 'Unverified leads, social posts, and circulating claims kept only with attribution.' }
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
}

function sanitizeSlug(value: string): string {
  const cleaned = value
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+/, '')
    .replace(/-+$/, '');
  return cleaned.length > 0 ? cleaned : 'record';
}

function resolveNavHref(href: string, rootPrefix: string): string {
  const trimmed = href.trim();
  if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(trimmed)) {
    return safeHref(trimmed);
  }
  if (trimmed.startsWith('/') || trimmed.startsWith('#')) {
    return safeHref(trimmed);
  }
  const normalized = trimmed.replace(/^\.\//, '');
  return `${rootPrefix}${normalized}`;
}

function datasetHashOf(dataset: SiteDataset): string {
  const meta = isRecord(dataset.meta) ? dataset.meta : undefined;
  return asString(meta?.datasetHash) ?? '';
}

function fallbackStyles(): string {
  return `<style>
.skip-link { position: absolute; left: -9999px; top: 0; background: var(--card, #fff); color: var(--ink, #1c1917); padding: 0.5rem 0.9rem; z-index: 100; border: 1px solid var(--accent, #1d4ed8); }
.skip-link:focus { left: 0.75rem; top: 0.75rem; }
.site-nav a.active { color: var(--ink, #1c1917); border-bottom: 2px solid var(--accent, #1d4ed8); padding-bottom: 0.15rem; }
.inspector[hidden], .inspector-backdrop[hidden] { display: none !important; }
.inspector-header { display: flex; align-items: flex-start; justify-content: space-between; gap: 0.75rem; margin-bottom: 0.9rem; }
.inspector-section { margin: 1.1rem 0; padding-top: 0.9rem; border-top: 1px solid var(--hairline, #e7e5e4); }
.inspector-section h3 { margin: 0 0 0.5rem; font-size: 0.98rem; }
.download-bar { display: flex; flex-wrap: wrap; gap: 0.6rem; align-items: center; margin: 1rem 0 2rem; }
.download-link { display: inline-flex; align-items: center; gap: 0.4rem; padding: 0.45rem 0.85rem; border: 1px solid var(--hairline, #e7e5e4); border-radius: 8px; background: var(--card, #fff); color: var(--ink, #1c1917); text-decoration: none; font-family: var(--mono, monospace); font-size: 0.84rem; }
.download-link:hover { border-color: var(--accent, #1d4ed8); color: var(--accent, #1d4ed8); }
.stats-row { display: flex; flex-wrap: wrap; gap: 0.75rem 1.5rem; margin: 1rem 0 0.5rem; color: var(--muted, #57534e); font-size: 0.92rem; }
.stat-item strong { color: var(--ink, #1c1917); font-family: var(--mono, monospace); }
.toolbar-group { display: flex; flex-wrap: wrap; gap: 0.45rem; align-items: center; width: 100%; }
.toolbar-label { font-size: 0.75rem; text-transform: uppercase; letter-spacing: 0.08em; color: var(--muted, #57534e); min-width: 5.5rem; font-weight: 650; }
.timeline-row { cursor: pointer; }
.timeline-row:hover { background: rgba(127, 127, 127, 0.06); }
.timeline-meta { display: flex; flex-wrap: wrap; gap: 0.35rem; align-items: center; margin-top: 0.2rem; color: var(--muted, #57534e); font-size: 0.76rem; }
.network-node { cursor: pointer; }
.network-edge { cursor: pointer; transition: opacity 120ms ease; }
.network-dim { opacity: 0.16 !important; }
.network-node text { fill: var(--ink, #1c1917); font-size: 11px; font-family: var(--sans, system-ui, sans-serif); pointer-events: none; }
.network-tooltip { margin-top: 0.65rem; min-height: 1.4rem; font-size: 0.86rem; color: var(--muted, #57534e); }
.record-card-btn { text-align: left; cursor: pointer; font: inherit; width: 100%; }
.footer-inner { display: flex; flex-wrap: wrap; gap: 0.6rem 1.4rem; align-items: center; justify-content: space-between; }
</style>`;
}

export interface RenderShellOptions {
  config: SiteConfig;
  pageTitle: string;
  activeNav: string;
  rootPrefix: string;
  bodyHtml: string;
  datasetHash?: string;
  pageScript?: string;
}

/**
 * Wrap page body HTML in the shared archival-editorial shell, including the
 * sticky navigation header, slide-over #inspector drawer, and footer.
 */
export function renderShell(opts: RenderShellOptions): string {
  const { config, pageTitle, activeNav, rootPrefix, bodyHtml, datasetHash, pageScript } = opts;
  const homeHref = rootPrefix.length > 0 ? rootPrefix : './';
  const navItems: { id: string; label: string; href: string }[] = [
    { id: 'overview', label: 'Overview', href: homeHref },
    { id: 'explore', label: 'Explore', href: `${rootPrefix}explore/` },
    { id: 'timeline', label: 'Timeline', href: `${rootPrefix}timeline/` },
    { id: 'network', label: 'Network', href: `${rootPrefix}network/` },
    { id: 'methodology', label: 'Methodology', href: `${rootPrefix}methodology/` }
  ];

  const coreLinks = navItems
    .map((item) => {
      const cls = activeNav === item.id ? ' class="active"' : '';
      const current = activeNav === item.id ? ' aria-current="page"' : '';
      return `<a href="${escapeHtml(item.href)}"${cls}${current}>${escapeHtml(item.label)}</a>`;
    })
    .join('\n          ');

  const extraLinks = (config.nav ?? [])
    .map((item) => {
      const href = resolveNavHref(item.href, rootPrefix);
      return `<a href="${escapeHtml(href)}">${escapeHtml(item.label)}</a>`;
    })
    .join('\n          ');

  const repoHref = config.repoUrl ? safeHref(config.repoUrl) : '';
  const repoHtml =
    repoHref && repoHref !== '#'
      ? `<span><a href="${escapeHtml(repoHref)}" rel="noreferrer noopener">Source repository</a></span>`
      : '';

  const hashHtml =
    datasetHash && datasetHash.length > 0
      ? `<span class="dataset-hash hash-pill"><span class="hash-label">Dataset</span> <span class="hash">${escapeHtml(datasetHash)}</span></span>`
      : '';

  const footerNoteHtml = config.footerNote ? `<p>${escapeHtml(config.footerNote)}</p>` : '';

  const themeInitScript = `<script>
(function () {
  try {
    var saved = localStorage.getItem('de-theme');
    var fallback = ${JSON.stringify(config.defaultTheme)};
    var resolved = saved === 'light' || saved === 'dark'
      ? saved
      : (fallback === 'dark' || (fallback === 'system' && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) ? 'dark' : 'light');
    document.documentElement.setAttribute('data-theme', resolved);
  } catch (e) {}
})();
</script>`;

  let pageScriptHtml = '';
  if (pageScript && pageScript.trim().length > 0) {
    const trimmed = pageScript.trim();
    if (/^[^\s<>"']+\.js$/i.test(trimmed)) {
      const src = /^(?:https?:\/\/|\/)/i.test(trimmed)
        ? safeHref(trimmed)
        : `${rootPrefix}${trimmed.replace(/^\.\//, '')}`;
      pageScriptHtml = `\n  <script type="module" src="${escapeHtml(src)}"></script>`;
    } else {
      pageScriptHtml = `\n  <script type="module">${trimmed.replace(/<\/script>/gi, '<\\/script>')}</script>`;
    }
  }

  const initialAttr = config.defaultTheme === 'dark' ? ' data-theme="dark"' : ' data-theme="light"';

  return `<!DOCTYPE html>
<html lang="en"${initialAttr}>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(pageTitle)} | ${escapeHtml(config.title)}</title>
  ${themeInitScript}
  ${fallbackStyles()}
  <link rel="stylesheet" href="${escapeHtml(rootPrefix)}assets/style.css">
</head>
<body data-root="${escapeHtml(rootPrefix)}" data-page="${escapeHtml(activeNav)}"${datasetHash ? ` data-dataset-hash="${escapeHtml(datasetHash)}"` : ''}>
  <a class="skip-link" href="#main-content">Skip to main content</a>
  <header class="site-header top-header">
    <div class="header-inner masthead-inner">
      <a class="site-title brand" href="${escapeHtml(homeHref)}">${escapeHtml(config.title)}</a>
      <nav class="site-nav top-nav" aria-label="Site navigation">
        ${coreLinks}
        ${extraLinks}
      </nav>
      <button id="theme-toggle" class="theme-toggle theme-switch" type="button" aria-label="Toggle light or dark theme">Dark mode</button>
    </div>
  </header>
  <main id="main-content" class="wrap container site-main">
${bodyHtml}
  </main>
  <div id="inspector-backdrop" class="inspector-backdrop" hidden></div>
  <aside id="inspector" class="inspector inspector-drawer drawer" aria-label="Record inspector" hidden></aside>
  <footer class="site-footer">
    <div class="footer-inner">
      <div>
        <strong>${escapeHtml(config.title)}</strong>
        <span> &middot; Built with DeepEpisteme &middot; License: ${escapeHtml(config.license)}</span>
        ${repoHtml ? ` &middot; ${repoHtml}` : ''}
      </div>
      ${hashHtml}
    </div>
    ${footerNoteHtml}
  </footer>
  <script type="module" src="${escapeHtml(rootPrefix)}assets/app.js"></script>${pageScriptHtml}
</body>
</html>
`;
}

export interface OverviewSummary {
  totalRecords: number;
  basisCounts: Record<string, number>;
  disputeCount: number;
  kindCounts: [string, number][];
}

/**
 * Render the overview page body: hero band, basis breakdown bar, kind directory,
 * preserved disputes preview, and machine-readable download links.
 */
export function renderOverviewPage(
  dataset: SiteDataset,
  config: SiteConfig,
  summary: OverviewSummary
): string {
  const hash = datasetHashOf(dataset);
  const subtitleText = config.subtitle ?? config.tagline;
  const taglineText = config.subtitle && config.tagline ? config.tagline : undefined;

  const basisTotal = BASIS_ORDER.reduce((acc, key) => acc + (summary.basisCounts[key] ?? 0), 0);
  const basisSegments = BASIS_ORDER.map((basis) => {
    const count = summary.basisCounts[basis] ?? 0;
    const pct = basisTotal > 0 ? (count / basisTotal) * 100 : 0;
    return `<div class="basis-bar-segment basis-segment basis-segment-${basis}" style="width: ${pct.toFixed(2)}%" title="${escapeHtml(`${basis}: ${count} (${pct.toFixed(1)}%)`)}"></div>`;
  }).join('');

  const basisLegend = BASIS_ORDER.map((basis) => {
    const count = summary.basisCounts[basis] ?? 0;
    const pct = basisTotal > 0 ? (count / basisTotal) * 100 : 0;
    return `<li><span class="legend-swatch swatch swatch-${basis}" aria-hidden="true"></span><strong>${escapeHtml(basis)}</strong>: ${count} (${pct.toFixed(1)}%)</li>`;
  }).join('\n      ');

  const kindCards = summary.kindCounts
    .filter(([, count]) => count > 0)
    .map(([kind, count]) => {
      const href = `explore/?kind=${encodeURIComponent(kind)}`;
      return `<a class="record-card card" href="${escapeHtml(href)}">
        <span class="record-kind">${escapeHtml(kind)}</span>
        <h3 class="record-title">${escapeHtml(kind)}</h3>
        <p class="summary">${count} ${count === 1 ? 'record' : 'records'}</p>
        <div class="record-meta"><span class="badge">Browse ${escapeHtml(kind)}</span></div>
      </a>`;
    })
    .join('\n      ');

  const kindsById = new Map<string, Set<string>>();
  const disputedRecords: { kind: string; id: string; record: Record<string, unknown>; disputes: Record<string, unknown>[] }[] = [];
  for (const [kind, list] of Object.entries(dataset)) {
    if (kind === 'meta' || !Array.isArray(list)) continue;
    for (const item of list) {
      if (!isRecord(item)) continue;
      const id = asString(item.id);
      if (!id) continue;
      const seenKinds = kindsById.get(id) ?? new Set<string>();
      seenKinds.add(kind);
      kindsById.set(id, seenKinds);
      const disputes = Array.isArray(item.disputes) ? item.disputes.filter(isRecord) : [];
      if (disputes.length > 0) {
        disputedRecords.push({ kind, id, record: item, disputes });
      }
    }
  }

  const slugFor = (kind: string, id: string): string => {
    const shared = (kindsById.get(id)?.size ?? 0) > 1;
    return shared ? `${sanitizeSlug(kind)}--${sanitizeSlug(id)}` : sanitizeSlug(id);
  };

  const previewDisputes = disputedRecords.slice(0, 12);
  const disputesHtml =
    previewDisputes.length > 0
      ? `<div class="disputes disputes-grid preserved-disputes">
        ${previewDisputes
          .map((item) => {
            const title = titleOfRecord(item.record, item.kind);
            const basis = asString(item.record.basis);
            const slug = slugFor(item.kind, item.id);
            const basisBadge = basis
              ? `<span class="badge badge-basis-${escapeHtml(basis)}"><span class="dot dot-${escapeHtml(basis)}" aria-hidden="true"></span>${escapeHtml(basis)}</span>`
              : '';
            const itemsHtml = item.disputes
              .map((d) => {
                const claim = asString(d.claim) ?? '-';
                const heldBy = asString(d.held_by) ?? 'unspecified';
                const status = asString(d.status);
                const assessment = asString(d.assessment);
                return `<div class="dispute-entry">
                  <p><strong>${escapeHtml(claim)}</strong></p>
                  <p class="dispute-by dispute-held-by">Held by ${escapeHtml(heldBy)}${status ? ` (${escapeHtml(status)})` : ''}</p>
                  ${assessment ? `<p>${escapeHtml(assessment)}</p>` : ''}
                </div>`;
              })
              .join('\n');
            return `<article class="dispute-card dispute-box">
              <p class="record-kind">${escapeHtml(item.kind)} &middot; <span class="record-id">${escapeHtml(item.id)}</span></p>
              <h3 class="dispute-claim"><a href="${escapeHtml(`e/${encodeURIComponent(slug)}/`)}">${escapeHtml(title)}</a></h3>
              ${basisBadge ? `<p>${basisBadge}</p>` : ''}
              ${itemsHtml}
            </article>`;
          })
          .join('\n        ')}
      </div>
      ${disputedRecords.length > previewDisputes.length ? `<p><a href="explore/?verification=disputed">View all ${disputedRecords.length} disputed records in Explorer</a></p>` : ''}`
      : `<div class="empty-state">No preserved disputes are recorded in this dataset.</div>`;

  return `<section class="hero hero-band">
  <div class="hero-inner">
    <p class="eyebrow">Evidence-graded corpus</p>
    <h1 class="hero-title">${escapeHtml(config.title)}</h1>
    ${subtitleText ? `<p class="tagline hero-tagline">${escapeHtml(subtitleText)}</p>` : ''}
    ${taglineText ? `<p class="muted">${escapeHtml(taglineText)}</p>` : ''}
    ${config.intro ? `<p class="hero-intro intro">${escapeHtml(config.intro)}</p>` : ''}
    <div class="stats-row">
      <span class="stat-item"><strong>${summary.totalRecords}</strong> records</span>
      <span class="stat-item"><strong>${summary.kindCounts.filter(([, c]) => c > 0).length}</strong> record kinds</span>
      <span class="stat-item"><strong>${summary.disputeCount}</strong> preserved disputes</span>
    </div>
    ${hash ? `<div class="dataset-hash hash-pill"><span class="hash-label">Dataset Hash</span> <span class="hash">${escapeHtml(hash)}</span></div>` : ''}
  </div>
</section>

<section class="basis-breakdown basis-bar-wrap" aria-label="Epistemic basis breakdown">
  <h2>Epistemic basis distribution</h2>
  <p class="muted">Claims keep their epistemic kind rather than collapsing weak attribution into verified fact.</p>
  <div class="basis-bar basis-breakdown-bar" role="img" aria-label="Breakdown of records by basis">${basisSegments}</div>
  <ul class="basis-legend-list">
    ${basisLegend}
  </ul>
</section>

<section aria-label="Record directory">
  <h2>Record directory</h2>
  <div class="record-grid records-grid">
    ${kindCards || '<div class="empty-state">No records published in this dataset.</div>'}
  </div>
</section>

<section aria-label="Preserved contradictions and disputes">
  <h2>Preserved contradictions and disputes</h2>
  <p class="muted">Competing claims are kept beside the record rather than silently overwritten.</p>
  ${disputesHtml}
</section>

<section aria-label="Machine-readable downloads">
  <h2>Download corpus exports</h2>
  <div class="download-bar">
    <a class="download-link" href="dataset.json">dataset.json</a>
    <a class="download-link" href="sources.csv">sources.csv</a>
    <a class="download-link" href="interval-trims.json">interval-trims.json</a>
    <a class="download-link" href="records-index.json">records-index.json</a>
    <a class="download-link" href="llms.txt">llms.txt</a>
  </div>
</section>`;
}

/**
 * Render the interactive Explorer page shell, filter controls, and noscript fallback.
 */
export function renderExplorePage(
  config: SiteConfig,
  kinds: readonly string[],
  datasetHash: string
): string {
  const kindChips = kinds
    .map(
      (kind) =>
        `<button class="chip kind-chip filter-chip" type="button" data-filter-kind="${escapeHtml(kind)}" aria-pressed="false">${escapeHtml(kind)}</button>`
    )
    .join('\n      ');

  const basisChips = BASIS_ORDER.map(
    (basis) =>
      `<button class="chip basis-chip filter-chip" type="button" data-filter-basis="${basis}" data-basis="${basis}" aria-pressed="false">${basis}</button>`
  ).join('\n      ');

  const confidenceChips = (['A', 'B', 'C', 'D'] as const)
    .map(
      (c) =>
        `<button class="chip filter-chip" type="button" data-filter-confidence="${c}" aria-pressed="false">${c}</button>`
    )
    .join('\n      ');

  const verificationChips = (['unflagged', 'verified', 'needs-primary-source', 'disputed'] as const)
    .map(
      (v) =>
        `<button class="chip filter-chip" type="button" data-filter-verification="${v}" aria-pressed="false">${v}</button>`
    )
    .join('\n      ');

  return `<section aria-label="Explore records">
  <p class="eyebrow">${escapeHtml(config.title)} &middot; Explorer</p>
  <h1>Explore the corpus</h1>
  <p class="muted">Filter by kind, epistemic basis, confidence grade, or verification status. Click any record to inspect its sources, intervals, and disputes.</p>
  ${datasetHash ? `<p><span class="dataset-hash hash-pill"><span class="hash-label">Dataset</span> <span class="hash">${escapeHtml(datasetHash)}</span></span></p>` : ''}

  <div class="toolbar filter-toolbar" role="search">
    <div class="toolbar-group">
      <label class="sr-only" for="explore-search">Search records</label>
      <input id="explore-search" class="search-input" type="search" placeholder="Search titles, IDs, descriptions, sources...">
      <span id="explore-status" class="result-count" aria-live="polite">Loading dataset...</span>
    </div>
    <div class="toolbar-group chip-row" aria-label="Filter by kind">
      <span class="toolbar-label">Kind</span>
      <button class="chip kind-chip filter-chip active" type="button" data-filter-kind="" aria-pressed="true">All</button>
      ${kindChips}
    </div>
    <div class="toolbar-group chip-row" aria-label="Filter by basis">
      <span class="toolbar-label">Basis</span>
      <button class="chip basis-chip filter-chip active" type="button" data-filter-basis="" aria-pressed="true">All</button>
      ${basisChips}
    </div>
    <div class="toolbar-group chip-row" aria-label="Filter by confidence">
      <span class="toolbar-label">Confidence</span>
      <button class="chip filter-chip active" type="button" data-filter-confidence="" aria-pressed="true">All</button>
      ${confidenceChips}
    </div>
    <div class="toolbar-group chip-row" aria-label="Filter by verification">
      <span class="toolbar-label">Verification</span>
      <button class="chip filter-chip active" type="button" data-filter-verification="" aria-pressed="true">All</button>
      ${verificationChips}
    </div>
  </div>

  <div id="explore-results" class="record-grid records-grid"></div>
  <noscript>
    <div class="empty-state">JavaScript is required for interactive filtering. Browse the static <a href="../records-index.json">records-index.json</a>.</div>
  </noscript>
</section>`;
}

/**
 * Render the interactive Timeline page showing interval uncertainty envelopes and certainty cores.
 */
export function renderTimelinePage(
  config: SiteConfig,
  kinds: readonly string[],
  datasetHash: string
): string {
  const kindChips = kinds
    .map(
      (kind) =>
        `<button class="chip kind-chip filter-chip" type="button" data-timeline-kind="${escapeHtml(kind)}" aria-pressed="false">${escapeHtml(kind)}</button>`
    )
    .join('\n      ');

  const basisChips = BASIS_ORDER.map(
    (basis) =>
      `<button class="chip basis-chip filter-chip" type="button" data-timeline-basis="${basis}" data-basis="${basis}" aria-pressed="false">${basis}</button>`
  ).join('\n      ');

  const basisLegend = BASIS_ORDER.map(
    (basis) =>
      `<li><span class="legend-swatch swatch swatch-${basis}" aria-hidden="true"></span><span>${basis}</span></li>`
  ).join('\n    ');

  return `<section aria-label="Chronological timeline">
  <p class="eyebrow">${escapeHtml(config.title)} &middot; Timeline</p>
  <h1>Interval timeline</h1>
  <p class="muted">Each bar renders the translucent uncertainty envelope (earliest possible start to latest possible end) and the solid certainty core (confirmed active span).</p>
  ${datasetHash ? `<p><span class="dataset-hash hash-pill"><span class="hash-label">Dataset</span> <span class="hash">${escapeHtml(datasetHash)}</span></span></p>` : ''}

  <div class="toolbar filter-toolbar">
    <div class="toolbar-group chip-row" aria-label="Filter timeline by kind">
      <span class="toolbar-label">Kind</span>
      <button class="chip kind-chip filter-chip active" type="button" data-timeline-kind="" aria-pressed="true">All</button>
      ${kindChips}
      <span id="timeline-status" class="result-count" aria-live="polite">Loading timeline...</span>
    </div>
    <div class="toolbar-group chip-row" aria-label="Filter timeline by basis">
      <span class="toolbar-label">Basis</span>
      <button class="chip basis-chip filter-chip active" type="button" data-timeline-basis="" aria-pressed="true">All</button>
      ${basisChips}
    </div>
  </div>

  <ul class="basis-legend-list" aria-label="Basis legend">
    ${basisLegend}
    <li><span>Translucent band = uncertainty envelope; solid core = confirmed span</span></li>
  </ul>

  <div id="timeline-stage" class="timeline chronicle"></div>
  <noscript>
    <div class="empty-state">JavaScript is required to render the timeline. Inspect intervals in <a href="../dataset.json">dataset.json</a>.</div>
  </noscript>
</section>`;
}

/**
 * Render the interactive Network page with basis stroke toggles, legend, and SVG stage.
 */
export function renderNetworkPage(config: SiteConfig, datasetHash: string): string {
  return `<section aria-label="Relationship and position network">
  <p class="eyebrow">${escapeHtml(config.title)} &middot; Network</p>
  <h1>Entity and claim network</h1>
  <p class="muted">Nodes connect across relationships and held positions. Edge stroke encodes epistemic basis rather than treating all links as equally established.</p>
  ${datasetHash ? `<p><span class="dataset-hash hash-pill"><span class="hash-label">Dataset</span> <span class="hash">${escapeHtml(datasetHash)}</span></span></p>` : ''}

  <div class="toolbar filter-toolbar">
    <div class="toolbar-group">
      <label class="sr-only" for="network-search">Filter or highlight nodes</label>
      <input id="network-search" class="search-input" type="search" placeholder="Highlight nodes by name or ID...">
      <span id="network-status" class="result-count" aria-live="polite">Loading network...</span>
    </div>
    <div class="toolbar-group chip-row" aria-label="Toggle edge basis">
      <span class="toolbar-label">Edges</span>
      <button class="chip basis-chip filter-chip active" type="button" data-network-basis="documented" data-basis="documented" aria-pressed="true">documented</button>
      <button class="chip basis-chip filter-chip active" type="button" data-network-basis="reported" data-basis="reported" aria-pressed="true">reported</button>
      <button class="chip basis-chip filter-chip active" type="button" data-network-basis="inferred" data-basis="inferred" aria-pressed="true">inferred</button>
      <button class="chip basis-chip filter-chip active" type="button" data-network-basis="unsubstantiated" data-basis="unsubstantiated" aria-pressed="true">unsubstantiated</button>
    </div>
  </div>

  <div class="network network-graph-wrap">
    <div id="network-stage" class="network-stage"></div>
    <p id="network-tooltip" class="network-tooltip">Hover a node or edge to inspect connections; click to open the inspector.</p>
    <ul class="network-legend basis-line-legend" aria-label="Edge stroke legend">
      <li class="legend-line-item"><span class="line-sample line-solid" aria-hidden="true"></span><span>documented (solid)</span></li>
      <li class="legend-line-item"><span class="line-sample line-dashed" aria-hidden="true"></span><span>reported (dashed)</span></li>
      <li class="legend-line-item"><span class="line-sample line-dotted" aria-hidden="true"></span><span>inferred (dotted)</span></li>
      <li class="legend-line-item"><span class="line-sample line-faint" aria-hidden="true"></span><span>unsubstantiated (faint)</span></li>
    </ul>
  </div>
  <noscript>
    <div class="empty-state">JavaScript is required for the interactive network graph. Inspect edges in <a href="../dataset.json">dataset.json</a>.</div>
  </noscript>
</section>`;
}

/**
 * Render the auto-generated epistemic contract / methodology page directly from
 * the running Engine deployment configuration and active rule register.
 */
export function renderMethodologyPage(
  engine: Engine,
  dataset: SiteDataset,
  config: SiteConfig
): string {
  const hash = datasetHashOf(dataset);
  const { time } = engine.deployment;

  const basisRows = BASIS_ORDER.map(
    (basis) => `<tr>
      <td><span class="badge badge-basis-${basis}"><span class="dot dot-${basis}" aria-hidden="true"></span>${basis}</span></td>
      <td>${escapeHtml(BASIS_DESCRIPTIONS[basis])}</td>
    </tr>`
  ).join('\n      ');

  const tierRows = SOURCE_TIERS.map(
    (entry) => `<tr>
      <td><span class="tier-pill tier-${entry.tier}">Tier ${entry.tier}</span></td>
      <td>${escapeHtml(entry.label)}</td>
      <td>${escapeHtml(entry.description)}</td>
    </tr>`
  ).join('\n      ');

  const ruleRows = engine.rules
    .map((rule) => {
      const idLabel = rule.covers?.length
        ? `${rule.id} (${rule.covers.join(', ')})`
        : rule.id;
      return `<tr>
      <td class="mono">${escapeHtml(idLabel)}</td>
      <td>${escapeHtml(rule.layer)}</td>
      <td>${escapeHtml(rule.severity)}</td>
      <td>${escapeHtml(rule.needs)}</td>
      <td>${escapeHtml(rule.title)}</td>
    </tr>`;
    })
    .join('\n      ');

  const discount = engine.deployment.index?.discount;
  const discountRows = discount
    ? BASIS_ORDER.map(
        (b) => `<tr><td>${escapeHtml(b)}</td><td class="mono">${escapeHtml(String(discount[b]))}</td></tr>`
      ).join('\n      ')
    : '';

  return `<article class="methodology methods" aria-label="Epistemic methodology">
  <p class="eyebrow">${escapeHtml(config.title)} &middot; Epistemic contract</p>
  <h1>Methodology and rule register</h1>
  <p class="muted">Auto-generated from the deployment configuration for <strong>${escapeHtml(engine.deployment.name)}</strong> and the active DeepEpisteme validation engine (${engine.rules.length} rules).</p>
  ${hash ? `<p><span class="dataset-hash hash-pill"><span class="hash-label">Dataset Hash</span> <span class="hash">${escapeHtml(hash)}</span></span></p>` : ''}

  <section aria-label="Four-tier basis ladder">
    <h2>1. Epistemic basis ladder</h2>
    <p>Basis classifies what kind of claim a record makes rather than blending attribution into certainty.</p>
    <table>
      <thead><tr><th>Basis</th><th>Definition</th></tr></thead>
      <tbody>
        ${basisRows}
      </tbody>
    </table>
  </section>

  <section aria-label="Five source tiers">
    <h2>2. Source tiers</h2>
    <p>Every cited source carries a tier from 1 to 5. Grade A claims require at least one Tier 1 or Tier 2 source.</p>
    <table>
      <thead><tr><th>Tier</th><th>Classification</th><th>Scope</th></tr></thead>
      <tbody>
        ${tierRows}
      </tbody>
    </table>
  </section>

  <section aria-label="Time parameters">
    <h2>3. Time and interval horizon parameters</h2>
    <p>All fuzzy date tokens resolve deterministically inside this deployment window. No interval is asserted beyond the cutoff.</p>
    <dl class="facts-grid">
      <dt>floor</dt><dd>${escapeHtml(time.floor)}</dd>
      <dt>cutoff</dt><dd>${escapeHtml(time.cutoff)}</dd>
      <dt>beforeWindowYears</dt><dd>${escapeHtml(String(time.beforeWindowYears))}</dd>
      <dt>approxSlackDays.year</dt><dd>${escapeHtml(String(time.approxSlackDays.year))}</dd>
      <dt>approxSlackDays.month</dt><dd>${escapeHtml(String(time.approxSlackDays.month))}</dd>
    </dl>
    ${
      discountRows
        ? `<h3>Index basis discount weights</h3>
    <table>
      <thead><tr><th>Basis</th><th>Weight</th></tr></thead>
      <tbody>${discountRows}</tbody>
    </table>`
        : ''
    }
  </section>

  <section aria-label="Active rule register">
    <h2>4. Active rule register (${engine.rules.length})</h2>
    <p>Every rule enforced before publication when building this corpus.</p>
    <table>
      <thead>
        <tr>
          <th>Rule ID</th>
          <th>Layer</th>
          <th>Severity</th>
          <th>Stage</th>
          <th>Title</th>
        </tr>
      </thead>
      <tbody>
        ${ruleRows}
      </tbody>
    </table>
  </section>
</article>`;
}
