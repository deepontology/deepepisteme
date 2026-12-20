/**
 * site/views.ts: HTML page templates for the DeepEpisteme static site kit.
 *
 * Pure string renderers with zero external runtime dependencies. Every
 * interpolated data value passes through escapeHtml, and every external URL
 * passes through safeHref. Interactive pages (explore, timeline, network)
 * mount semantic containers driven by assets/app.js while offering noscript
 * fallbacks to the published JSON exports. Interactive pages (explore, events, timeline, network, globe, rankings)
 */

import type { Engine } from '../engine.ts';
import { escapeHtml, safeHref, type SiteConfig } from './config.ts';
import { titleOfRecord, type SiteDataset } from './records.ts';

const BASIS_ORDER = ['documented', 'reported', 'inferred', 'unsubstantiated'] as const;

const VERIFICATION_ORDER = ['unflagged', 'verified', 'needs-primary-source', 'disputed'] as const;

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
.feature-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(250px, 1fr)); gap: 1rem; margin: 1.25rem 0 2rem; }
.feature-card { display: flex; flex-direction: column; gap: 0.45rem; background: var(--card, #fff); border: 1px solid var(--hairline, #e7e5e4); border-radius: var(--radius, 10px); padding: 1.1rem 1.2rem; text-decoration: none; color: var(--ink, #1c1917); box-shadow: var(--shadow, none); }
.feature-card:hover { border-color: var(--accent, #1d4ed8); }
.events-head, .network-head { display: flex; flex-wrap: wrap; align-items: flex-end; justify-content: space-between; gap: 1rem; }
.view-switch { display: inline-flex; border: 1px solid var(--hairline, #e7e5e4); border-radius: 999px; background: var(--card, #fff); padding: 0.2rem; gap: 0.2rem; }
.view-switch-btn { font: inherit; font-size: 0.85rem; font-weight: 600; cursor: pointer; border: 0; border-radius: 999px; padding: 0.35rem 0.9rem; background: transparent; color: var(--muted, #57534e); }
.view-switch-btn:hover { color: var(--ink, #1c1917); }
.view-switch-btn.active { background: var(--accent, #1d4ed8); color: #fff; }
.rings-controls { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 0.75rem 1.25rem; background: var(--card, #fff); border: 1px solid var(--hairline, #e7e5e4); border-radius: var(--radius, 10px); padding: 0.75rem 1rem; margin: 1rem 0; }
.rings-controls[hidden] { display: none; }
.rings-lens-wrap { display: flex; flex: 1 1 280px; align-items: center; gap: 0.75rem; }
.rings-lens-slider { flex: 1 1 180px; accent-color: var(--accent, #1d4ed8); cursor: ew-resize; }
.rings-play-btn, .zoom-btn { font: inherit; font-size: 0.84rem; font-weight: 600; cursor: pointer; background: var(--bg, #faf9f6); color: var(--ink, #1c1917); border: 1px solid var(--hairline, #e7e5e4); border-radius: 8px; padding: 0.35rem 0.8rem; }
.rings-play-btn:hover, .zoom-btn:hover { border-color: var(--accent, #1d4ed8); color: var(--accent, #1d4ed8); }
.rings-play-btn[aria-pressed="true"] { background: var(--accent, #1d4ed8); border-color: var(--accent, #1d4ed8); color: #fff; }
.rings-layout { display: grid; grid-template-columns: minmax(0, 1fr) 320px; gap: 1rem; align-items: start; margin: 1rem 0 2rem; }
.rings-layout.rings-layout-single { grid-template-columns: minmax(0, 1fr); }
.events-stage { background: var(--card, #fff); border: 1px solid var(--hairline, #e7e5e4); border-radius: var(--radius, 10px); padding: 1rem; min-height: 360px; position: relative; }
.rings-svg { width: 100%; height: auto; display: block; max-height: 760px; }
.rings-sidebar { background: var(--card, #fff); border: 1px solid var(--hairline, #e7e5e4); border-radius: var(--radius, 10px); padding: 0.85rem; max-height: 760px; overflow-y: auto; }
.rings-sidebar[hidden] { display: none; }
.rings-side-item { display: flex; flex-direction: column; gap: 0.15rem; width: 100%; text-align: left; font: inherit; padding: 0.55rem 0.65rem; border: 0; border-bottom: 1px solid var(--hairline, #e7e5e4); background: transparent; color: var(--ink, #1c1917); cursor: pointer; border-radius: 6px; }
.rings-side-item:hover, .rings-side-item.active { background: rgba(127, 127, 127, 0.08); }
.network-stage-bar { display: flex; justify-content: flex-end; margin-bottom: 0.65rem; }
.network-zoom-controls { display: inline-flex; gap: 0.35rem; }
.network-zoom-controls[hidden] { display: none; }
.network-compare-banner { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 0.6rem; background: var(--card, #fff); border: 1px solid var(--accent, #1d4ed8); border-radius: var(--radius, 10px); padding: 0.65rem 1rem; margin: 0.85rem 0; font-size: 0.9rem; }
.network-compare-banner[hidden] { display: none; }
.network-common circle { stroke: var(--accent, #1d4ed8); stroke-width: 3; }
.matrix-wrap { display: grid; grid-template-columns: minmax(0, auto) minmax(0, 1fr); gap: 1.25rem; align-items: start; }
.matrix-table { border-collapse: separate; border-spacing: 3px; width: auto; }
.matrix-cell { width: 2.6rem; height: 2.6rem; border: 1px solid var(--hairline, #e7e5e4); border-radius: 6px; cursor: pointer; font: inherit; font-size: 0.82rem; font-weight: 650; background: var(--bg, #faf9f6); color: var(--ink, #1c1917); display: inline-flex; align-items: center; justify-content: center; }
.matrix-cell[data-step="1"] { background: rgba(29, 78, 216, 0.14); }
.matrix-cell[data-step="2"] { background: rgba(29, 78, 216, 0.28); }
.matrix-cell[data-step="3"] { background: rgba(29, 78, 216, 0.45); color: #fff; }
.matrix-cell[data-step="4"] { background: rgba(29, 78, 216, 0.66); color: #fff; }
.matrix-cell[data-step="5"] { background: rgba(29, 78, 216, 0.88); color: #fff; }
.matrix-cell.active { outline: 2px solid var(--accent, #1d4ed8); outline-offset: 2px; }
.matrix-cell:disabled { opacity: 0.4; cursor: default; }
.matrix-detail { border: 1px solid var(--hairline, #e7e5e4); border-radius: var(--radius, 10px); padding: 0.9rem 1rem; background: var(--bg, #faf9f6); }
.matrix-tie-row { display: flex; align-items: center; justify-content: space-between; gap: 0.6rem; padding: 0.45rem 0; border-bottom: 1px solid var(--hairline, #e7e5e4); }
.matrix-tie-btn { flex: 1; text-align: left; background: transparent; border: 0; font: inherit; color: var(--ink, #1c1917); cursor: pointer; padding: 0.2rem 0; }
.matrix-show-btn { font: inherit; font-size: 0.78rem; font-weight: 600; cursor: pointer; border: 1px solid var(--hairline, #e7e5e4); border-radius: 6px; padding: 0.25rem 0.6rem; background: var(--card, #fff); color: var(--ink, #1c1917); }
.matrix-show-btn:hover { border-color: var(--accent, #1d4ed8); color: var(--accent, #1d4ed8); }
.palette-trigger { display: inline-flex; align-items: center; gap: 0.45rem; font: inherit; font-size: 0.85rem; cursor: pointer; color: var(--ink, #1c1917); background: var(--card, #fff); border: 1px solid var(--hairline, #e7e5e4); border-radius: 999px; padding: 0.35rem 0.8rem; }
.palette-trigger:hover { border-color: var(--accent, #1d4ed8); color: var(--accent, #1d4ed8); }
.palette-kbd { font-family: var(--mono, monospace); font-size: 0.75em; padding: 0.05rem 0.38rem; border-radius: 4px; border: 1px solid var(--hairline, #e7e5e4); background: var(--bg, #faf9f6); color: var(--muted, #57534e); }
.palette-backdrop[hidden] { display: none !important; }
.palette-backdrop { position: fixed; inset: 0; background: rgba(28, 25, 23, 0.52); z-index: 80; display: flex; align-items: flex-start; justify-content: center; padding: 10vh 1rem 2rem; }
.palette-modal { width: min(640px, 100%); max-height: 75vh; display: flex; flex-direction: column; background: var(--card, #fff); color: var(--ink, #1c1917); border: 1px solid var(--border, #e7e5e4); border-radius: var(--radius, 10px); box-shadow: var(--shadow, 0 12px 32px rgba(0,0,0,0.2)); overflow: hidden; }
.palette-head { display: flex; align-items: center; gap: 0.5rem; padding: 0.75rem 0.9rem; border-bottom: 1px solid var(--hairline, #e7e5e4); }
.palette-input { flex: 1; font: inherit; font-size: 1rem; color: var(--ink, #1c1917); background: transparent; border: 0; outline: none; min-width: 0; }
.palette-close { font: inherit; font-family: var(--mono, monospace); font-size: 0.76rem; cursor: pointer; color: var(--muted, #57534e); background: var(--bg, #faf9f6); border: 1px solid var(--hairline, #e7e5e4); border-radius: 6px; padding: 0.2rem 0.5rem; }
.palette-status { padding: 0.4rem 0.9rem; font-size: 0.78rem; color: var(--muted, #57534e); border-bottom: 1px solid var(--hairline, #e7e5e4); background: var(--bg, #faf9f6); }
.palette-list { overflow-y: auto; padding: 0.35rem; display: flex; flex-direction: column; gap: 0.2rem; }
.palette-item { display: flex; align-items: center; justify-content: space-between; gap: 0.75rem; width: 100%; text-align: left; font: inherit; padding: 0.55rem 0.7rem; border: 1px solid transparent; border-radius: 8px; background: transparent; color: var(--ink, #1c1917); cursor: pointer; }
.palette-item:hover, .palette-item.active { background: var(--surface-hover, rgba(127, 127, 127, 0.08)); border-color: var(--accent, #1d4ed8); }
.palette-item-main { display: flex; flex-direction: column; min-width: 0; }
.palette-item-title { font-weight: 650; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.palette-item-sub { font-size: 0.78rem; color: var(--muted, #57534e); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.palette-item-badges { display: inline-flex; gap: 0.35rem; align-items: center; flex-shrink: 0; }
.globe-shell, .rankings-shell { margin: 1.5rem 0 2rem; }
.globe-toolbar, .rankings-toolbar { display: flex; flex-wrap: wrap; gap: 0.65rem 1rem; align-items: center; background: var(--card, #fff); border: 1px solid var(--hairline, #e7e5e4); border-radius: var(--radius, 10px); padding: 0.9rem 1rem; margin: 1.25rem 0; box-shadow: var(--shadow, none); }
.globe-layout { display: grid; grid-template-columns: minmax(0, 1fr) 330px; gap: 1rem; align-items: start; margin: 1rem 0 2rem; }
.globe-stage { background: var(--card, #fff); border: 1px solid var(--hairline, #e7e5e4); border-radius: var(--radius, 10px); padding: 1rem; box-shadow: var(--shadow, none); min-height: 440px; }
.globe-svg { width: 100%; height: auto; display: block; max-height: 640px; cursor: grab; touch-action: none; user-select: none; }
.globe-svg:active { cursor: grabbing; }
.globe-sidebar { background: var(--card, #fff); border: 1px solid var(--hairline, #e7e5e4); border-radius: var(--radius, 10px); padding: 0.85rem; max-height: 640px; overflow-y: auto; display: flex; flex-direction: column; gap: 0.45rem; }
.globe-side-item { display: flex; flex-direction: column; gap: 0.15rem; width: 100%; text-align: left; font: inherit; padding: 0.55rem 0.65rem; border: 1px solid var(--hairline, #e7e5e4); background: var(--bg, #faf9f6); color: var(--ink, #1c1917); cursor: pointer; border-radius: 8px; }
.globe-side-item:hover, .globe-side-item.active { border-color: var(--accent, #1d4ed8); background: var(--surface-hover, rgba(127,127,127,0.08)); }
.globe-tooltip { margin-top: 0.65rem; min-height: 1.4rem; font-size: 0.86rem; color: var(--muted, #57534e); }
.globe-empty-note { margin-top: 0.75rem; padding: 0.75rem 0.9rem; border: 1px dashed var(--hairline, #e7e5e4); border-radius: 8px; background: var(--bg, #faf9f6); color: var(--muted, #57534e); font-size: 0.88rem; }
.rankings-weights[hidden] { display: none !important; }
.rankings-weights { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 0.75rem 1.25rem; background: var(--card, #fff); border: 1px solid var(--hairline, #e7e5e4); border-radius: var(--radius, 10px); padding: 1rem 1.15rem; margin: 0 0 1rem; box-shadow: var(--shadow, none); }
.weight-slider-row { display: flex; flex-direction: column; gap: 0.3rem; font-size: 0.86rem; }
.weight-slider-head { display: flex; justify-content: space-between; align-items: center; font-weight: 600; }
.weight-slider-row input[type="range"] { width: 100%; accent-color: var(--accent, #1d4ed8); cursor: ew-resize; }
.rankings-note { margin: 0 0 1rem; padding: 0.7rem 0.95rem; border-left: 3px solid var(--accent, #1d4ed8); background: var(--card, #fff); border-radius: 6px; font-size: 0.88rem; color: var(--muted, #57534e); }
.rankings-table-wrap { overflow-x: auto; background: var(--card, #fff); border: 1px solid var(--hairline, #e7e5e4); border-radius: var(--radius, 10px); box-shadow: var(--shadow, none); }
.rankings-table { width: 100%; border-collapse: collapse; border: 0; }
.rankings-sort-btn { font: inherit; font-size: 0.78rem; font-weight: 700; text-transform: uppercase; letter-spacing: 0.06em; color: var(--muted, #57534e); background: transparent; border: 0; padding: 0; cursor: pointer; display: inline-flex; align-items: center; gap: 0.25rem; }
.rankings-sort-btn:hover, .rankings-sort-btn.active { color: var(--accent, #1d4ed8); }
.rankings-row { cursor: pointer; }
.rankings-row:hover { background: var(--surface-hover, rgba(127, 127, 127, 0.06)); }
.rankings-bar-track { width: 100%; min-width: 58px; height: 6px; border-radius: 999px; background: var(--bg, #faf9f6); border: 1px solid var(--hairline, #e7e5e4); overflow: hidden; margin-top: 0.22rem; }
.rankings-bar-fill { height: 100%; background: var(--accent, #1d4ed8); border-radius: 999px; }
@media (max-width: 900px) { .rings-layout, .matrix-wrap, .globe-layout { grid-template-columns: 1fr; } }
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
    { id: 'events', label: 'Events', href: `${rootPrefix}events/` },
    { id: 'timeline', label: 'Timeline', href: `${rootPrefix}timeline/` },
    { id: 'network', label: 'Network', href: `${rootPrefix}network/` },
    { id: 'globe', label: 'Globe', href: `${rootPrefix}globe/` },
    { id: 'rankings', label: 'Rankings', href: `${rootPrefix}rankings/` },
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
      <button id="palette-trigger" class="palette-trigger" type="button" aria-label="Search records">Search <kbd class="palette-kbd">/</kbd></button>
      <button id="theme-toggle" class="theme-toggle theme-switch" type="button" aria-label="Toggle light or dark theme">Dark mode</button>
    </div>
  </header>
  <main id="main-content" class="wrap container site-main">
${bodyHtml}
  </main>
  <div id="inspector-backdrop" class="inspector-backdrop" hidden></div>
  <aside id="inspector" class="inspector inspector-drawer drawer" aria-label="Record inspector" hidden></aside>
  <div id="search-palette" class="palette-backdrop" hidden role="dialog" aria-modal="true" aria-label="Search corpus">
    <div class="palette-modal">
      <div class="palette-head">
        <label class="sr-only" for="palette-input">Search records and sources</label>
        <input id="palette-input" class="palette-input" type="search" placeholder="Search records, IDs, layers, sources..." autocomplete="off">
        <button id="palette-close" class="palette-close" type="button" aria-label="Close search">Esc</button>
      </div>
      <div id="palette-status" class="palette-status" aria-live="polite"></div>
      <div id="palette-list" class="palette-list" role="listbox"></div>
    </div>
  </div>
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
  /**
   * Records by verification state. Optional for callers constructing a
   * summary by hand; the builder always supplies every state, zeros
   * included, so verification coverage is explicit.
   */
  verificationCounts?: Record<string, number>;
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
      <span class="stat-item"><strong>${summary.verificationCounts?.verified ?? 0}</strong> human-verified</span>
      <span class="stat-item"><strong>${summary.disputeCount}</strong> preserved disputes</span>
    </div>
    ${hash ? `<div class="dataset-hash hash-pill"><span class="hash-label">Dataset Hash</span> <span class="hash">${escapeHtml(hash)}</span></div>` : ''}
  </div>
</section>

<section aria-label="Interactive visualizations">
  <h2>Interactive views</h2>
  <div class="feature-grid">
    <a class="feature-card card" href="events/">
      <span class="record-kind">Events</span>
      <h3 class="record-title">Events Growth-Rings</h3>
      <p class="summary">Tree cross-section radar with Year Lens slider, animated growth front, rupture scars, and causal chords.</p>
      <div class="record-meta"><span class="badge">Rings | Timeline | List</span></div>
    </a>
    <a class="feature-card card" href="network/">
      <span class="record-kind">Network</span>
      <h3 class="record-title">3-Mode Power Network</h3>
      <p class="summary">Analytical layer swimlanes, interactive dot constellation, and layer-by-layer matrix with shared-neighbor compare.</p>
      <div class="record-meta"><span class="badge">Map | Dots | Matrix</span></div>
    </a>
    <a class="feature-card card" href="globe/">
      <span class="record-kind">Geography</span>
      <h3 class="record-title">3D World Globe</h3>
      <p class="summary">Orthographic sphere projecting plotted places, international hubs, and basis-styled great-circle arcs.</p>
      <div class="record-meta"><span class="badge">Rotate | Zoom | Arcs</span></div>
    </a>
    <a class="feature-card card" href="rankings/">
      <span class="record-kind">Indices</span>
      <h3 class="record-title">6-Index Rankings</h3>
      <p class="summary">Authority, proximity, survival, brokerage, reach, and influence scores with live weight sliders and basis floor.</p>
      <div class="record-meta"><span class="badge">Live Weights | 6 Indices</span></div>
    </a>
  </div>
</section>

<section class="basis-breakdown basis-bar-wrap" aria-label="Epistemic basis breakdown">
  <h2>Epistemic basis distribution</h2>
  <p class="muted">Claims keep their epistemic kind rather than collapsing weak attribution into verified fact.</p>
  <div class="basis-bar basis-breakdown-bar" role="img" aria-label="Breakdown of records by basis">${basisSegments}</div>
  <ul class="basis-legend-list">
    ${basisLegend}
  </ul>
  <h3>Verification coverage</h3>
  <ul class="verification-legend-list">
    ${VERIFICATION_ORDER.map(
      (state) =>
        `<li><strong>${escapeHtml(state)}</strong>: ${summary.verificationCounts?.[state] ?? 0}</li>`
    ).join('\n      ')}
  </ul>
  <p class="muted">Human-verified means a record carries a source-check review stamped by the local Verification Desk workflow (V33 checks the review record; the reviewer is a role label, not an authenticated identity). Basis and verification are separate axes: a documented claim may still await human verification. Verification counts cover claim-bearing records only; sources and generic kinds carry no verification state, so they do not appear in these counts.</p>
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
 * Render the interactive Events page with 3 switchable faces (Rings, Timeline, List),
 * Year Lens slider, "Watch it grow" control, category/basis filters, and sidebar.
 */
export function renderEventsPage(dataset: SiteDataset, config: SiteConfig): string {
  const hash = datasetHashOf(dataset);
  const categorySet = new Set<string>();
  const eventList = Array.isArray((dataset as Record<string, unknown>).event)
    ? ((dataset as Record<string, unknown>).event as unknown[])
    : [];
  for (const item of eventList) {
    if (!isRecord(item)) continue;
    const cat = asString(item.category);
    if (cat) categorySet.add(cat);
  }
  if (categorySet.size === 0) {
    for (const [kind, list] of Object.entries(dataset)) {
      if (kind === 'meta' || !Array.isArray(list)) continue;
      for (const item of list) {
        if (!isRecord(item)) continue;
        const cat = asString(item.category);
        if (cat) categorySet.add(cat);
      }
    }
  }
  const categories = Array.from(categorySet).sort();

  const categoryChips = categories
    .map(
      (cat) =>
        `<button class="chip filter-chip" type="button" data-events-category="${escapeHtml(cat)}" aria-pressed="false">${escapeHtml(cat)}</button>`
    )
    .join('\n      ');

  const basisChips = BASIS_ORDER.map(
    (basis) =>
      `<button class="chip basis-chip filter-chip" type="button" data-events-basis="${basis}" data-basis="${basis}" aria-pressed="false">${basis}</button>`
  ).join('\n      ');

  return `<section class="events-shell" aria-label="Events visualization">
  <p class="eyebrow">${escapeHtml(config.title)} &middot; Events</p>
  <div class="events-head">
    <div>
      <h1>Events &amp; Growth Rings</h1>
      <p class="muted">Concentric rings mark each year from core to bark. Rupture scars radiate outward and causal chords trace linked turning points.</p>
    </div>
    <div class="view-switch" role="group" aria-label="Events view mode">
      <button class="view-switch-btn active" type="button" data-events-face="rings" aria-pressed="true">Rings</button>
      <button class="view-switch-btn" type="button" data-events-face="timeline" aria-pressed="false">Timeline</button>
      <button class="view-switch-btn" type="button" data-events-face="list" aria-pressed="false">List</button>
    </div>
  </div>
  ${hash ? `<p><span class="dataset-hash hash-pill"><span class="hash-label">Dataset</span> <span class="hash">${escapeHtml(hash)}</span></span></p>` : ''}

  <div class="toolbar filter-toolbar" role="search">
    <div class="toolbar-group">
      <label class="sr-only" for="events-search">Search events</label>
      <input id="events-search" class="search-input" type="search" placeholder="Search events by title, summary, or participant...">
      <span id="events-status" class="result-count" aria-live="polite">Loading events...</span>
    </div>
    ${
      categories.length > 0
        ? `<div class="toolbar-group chip-row" aria-label="Filter events by category">
      <span class="toolbar-label">Category</span>
      <button class="chip filter-chip active" type="button" data-events-category="" aria-pressed="true">All</button>
      ${categoryChips}
    </div>`
        : ''
    }
    <div class="toolbar-group chip-row" aria-label="Filter events by basis">
      <span class="toolbar-label">Basis</span>
      <button class="chip basis-chip filter-chip active" type="button" data-events-basis="" aria-pressed="true">All</button>
      ${basisChips}
    </div>
  </div>

  <div id="rings-controls" class="rings-controls">
    <label class="rings-lens-wrap" for="rings-lens">
      <span class="toolbar-label">Year Lens</span>
      <input type="range" id="rings-lens" class="rings-lens-slider" min="2000" max="2026" step="0.05" value="2000">
      <span id="rings-lens-readout" class="mono rings-lens-readout">All years</span>
    </label>
    <button type="button" id="rings-play" class="rings-play-btn" aria-pressed="false">Watch it grow</button>
  </div>

  <div id="rings-layout" class="rings-layout">
    <div id="events-stage" class="events-stage"></div>
    <aside id="events-sidebar" class="rings-sidebar" aria-label="Visible events"></aside>
  </div>

  <noscript>
    <div class="empty-state">JavaScript is required for interactive event rings. Browse the static <a href="../records-index.json">records-index.json</a>.</div>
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
 * Render the interactive Network page with 3 switchable modes (Map, Dots, Matrix),
 * basis stroke toggles, compare banner, zoom controls, and stage.
 */
export function renderNetworkPage(config: SiteConfig, datasetHash: string): string {
  return `<section class="network-shell" aria-label="Relationship and position network">
  <p class="eyebrow">${escapeHtml(config.title)} &middot; Network</p>
  <div class="network-head">
    <div>
      <h1>Entity and claim network</h1>
      <p class="muted">Nodes connect across analytical layers, relationships, and held positions. Edge stroke encodes epistemic basis rather than treating all links as equally established.</p>
    </div>
    <div class="view-switch" role="group" aria-label="Network view mode">
      <button class="view-switch-btn active" type="button" data-network-view="map" aria-pressed="true">Map</button>
      <button class="view-switch-btn" type="button" data-network-view="dots" aria-pressed="false">Dots</button>
      <button class="view-switch-btn" type="button" data-network-view="matrix" aria-pressed="false">Matrix</button>
    </div>
  </div>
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

  <div id="network-compare-banner" class="network-compare-banner" hidden></div>

  <div class="network network-graph-wrap network-canvas-wrap">
    <div class="network-stage-bar">
      <div id="network-zoom-controls" class="network-zoom-controls" role="group" aria-label="Zoom controls">
        <button type="button" class="zoom-btn network-zoom-btn" data-zoom="in" aria-label="Zoom in">+</button>
        <button type="button" class="zoom-btn network-zoom-btn" data-zoom="out" aria-label="Zoom out">-</button>
        <button type="button" class="zoom-btn network-zoom-btn" data-zoom="reset" aria-label="Reset view">Reset</button>
      </div>
    </div>
    <div id="network-stage" class="network-stage"></div>
    <p id="network-tooltip" class="network-tooltip">Hover a node or edge to inspect connections; click to open the inspector, or Shift+click to compare two nodes.</p>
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
 * Render the interactive 3D Orthographic Globe page plotting coordinates, hubs,
 * country links, and basis-styled great-circle arcs.
 */
export function renderGlobePage(dataset: SiteDataset, config: SiteConfig): string {
  const hash = datasetHashOf(dataset);
  const basisChips = BASIS_ORDER.map(
    (basis) =>
      `<button class="chip basis-chip filter-chip" type="button" data-globe-basis="${basis}" data-basis="${basis}" aria-pressed="false">${basis}</button>`
  ).join('\n      ');

  return `<section class="globe-shell" aria-label="3D orthographic globe">
  <p class="eyebrow">${escapeHtml(config.title)} &middot; Globe</p>
  <h1>3D World Globe</h1>
  <p class="muted">Orthographic projection of plotted places, international ties, and great-circle arcs styled by epistemic basis. Drag to rotate, scroll to zoom, or click any pin or arc.</p>
  ${hash ? `<p><span class="dataset-hash hash-pill"><span class="hash-label">Dataset</span> <span class="hash">${escapeHtml(hash)}</span></span></p>` : ''}

  <div class="globe-toolbar" role="region" aria-label="Globe controls">
    <div class="toolbar-group">
      <button id="globe-spin" class="rings-play-btn" type="button" aria-pressed="true">Pause spin</button>
      <div class="network-zoom-controls" style="position:static;flex-direction:row;" role="group" aria-label="Globe zoom controls">
        <button type="button" class="zoom-btn" data-globe-zoom="in" aria-label="Zoom in">+</button>
        <button type="button" class="zoom-btn" data-globe-zoom="out" aria-label="Zoom out">-</button>
        <button type="button" class="zoom-btn" data-globe-zoom="reset" aria-label="Reset view">Reset</button>
      </div>
      <span id="globe-status" class="result-count" aria-live="polite">Loading globe...</span>
    </div>
    <div class="toolbar-group chip-row" aria-label="Filter globe by basis">
      <span class="toolbar-label">Basis</span>
      <button class="chip basis-chip filter-chip active" type="button" data-globe-basis="" aria-pressed="true">All</button>
      ${basisChips}
    </div>
  </div>

  <div class="globe-layout">
    <div id="globe-stage" class="globe-stage"></div>
    <aside id="globe-sidebar" class="globe-sidebar" aria-label="Plotted locations and arcs"></aside>
  </div>

  <noscript>
    <div class="empty-state">JavaScript is required for the interactive 3D globe. Browse geographic fields in <a href="../dataset.json">dataset.json</a>.</div>
  </noscript>
</section>`;
}

/**
 * Render the interactive Six-Index Rankings page with live weight sliders,
 * entity kind filters, basis floor selector, and sortable scoreboard.
 */
export function renderRankingsPage(dataset: SiteDataset, config: SiteConfig): string {
  const hash = datasetHashOf(dataset);
  const weightDefs: readonly { key: string; label: string }[] = [
    { key: 'authority', label: 'Authority' },
    { key: 'proximity', label: 'Proximity' },
    { key: 'survival', label: 'Survival' },
    { key: 'brokerage', label: 'Brokerage' },
    { key: 'reach', label: 'Reach' },
    { key: 'influence', label: 'Influence' }
  ];

  const slidersHtml = weightDefs
    .map(
      (w) => `<div class="weight-slider-row">
      <div class="weight-slider-head">
        <label for="weight-${w.key}">${escapeHtml(w.label)}</label>
        <span class="mono" data-weight-readout="${w.key}">1.0</span>
      </div>
      <input id="weight-${w.key}" type="range" min="0" max="3" step="0.1" value="1.0" data-weight-key="${w.key}">
    </div>`
    )
    .join('\n    ');

  return `<section class="rankings-shell" aria-label="Six-index entity rankings">
  <p class="eyebrow">${escapeHtml(config.title)} &middot; Rankings</p>
  <h1>Six-Index Rankings</h1>
  <p class="muted">Compare people, institutions, and companies across six normalized structural dimensions discounted by epistemic basis.</p>
  ${hash ? `<p><span class="dataset-hash hash-pill"><span class="hash-label">Dataset</span> <span class="hash">${escapeHtml(hash)}</span></span></p>` : ''}

  <div class="rankings-toolbar" role="region" aria-label="Rankings filters and weight controls">
    <div class="toolbar-group chip-row" aria-label="Filter by entity kind">
      <span class="toolbar-label">Kind</span>
      <button class="chip kind-chip filter-chip active" type="button" data-rankings-kind="" aria-pressed="true">All</button>
      <button class="chip kind-chip filter-chip" type="button" data-rankings-kind="person" aria-pressed="false">Person</button>
      <button class="chip kind-chip filter-chip" type="button" data-rankings-kind="institution" aria-pressed="false">Institution</button>
      <button class="chip kind-chip filter-chip" type="button" data-rankings-kind="company" aria-pressed="false">Company</button>
      <span id="rankings-status" class="result-count" aria-live="polite">Computing rankings...</span>
    </div>
    <div class="toolbar-group">
      <label class="toolbar-label" for="rankings-basis-floor">Basis floor</label>
      <select id="rankings-basis-floor">
        <option value="unsubstantiated">All bases (unsubstantiated+)</option>
        <option value="inferred">Inferred and above</option>
        <option value="reported">Reported and above</option>
        <option value="documented">Documented only</option>
      </select>
      <button id="rankings-weights-toggle" class="chip" type="button" aria-expanded="false" aria-controls="rankings-weights">Adjust weights</button>
      <button id="rankings-weights-reset" class="chip" type="button">Reset weights</button>
    </div>
  </div>

  <div id="rankings-weights" class="rankings-weights" hidden>
    ${slidersHtml}
  </div>

  <p class="rankings-note">Why rankings shift: composite scores depend on how you weight formal authority, network proximity, survival span, cross-layer brokerage, institutional reach, and influence channels, as well as the minimum epistemic basis floor you accept. Adjust the sliders to inspect which entities remain prominent under different assumptions.</p>

  <div class="rankings-formulas">
    <h2>How each index is calculated</h2>
    <ul>
      <li><strong>Authority</strong>: basis-weighted positions held; for an institution or company, positions held plus roles housed, falling back to housed positions when no role records exist for that entity.</li>
      <li><strong>Proximity</strong>: basis-weighted direct relationships touching the entity.</li>
      <li><strong>Survival</strong>: years between the earliest and latest dates on touching positions, events and relationships, rounded to one decimal.</li>
      <li><strong>Brokerage</strong>: distinct layers spanned by the entity and its counterparties.</li>
      <li><strong>Reach</strong>: distinct entities connected through positions, relationships and events.</li>
      <li><strong>Influence</strong>: basis-weighted total over touching positions, relationships, events, contracts and agreements.</li>
      <li><strong>Composite</strong>: each index normalized to the leading entity in this dataset (0 to 100), then averaged with your weights.</li>
    </ul>
    <p class="rankings-note">These are dataset indicators, computed from the records present in this corpus and discounted by epistemic basis. A well documented entity can score higher because more is recorded about it. They do not measure real-world power or causation, and because scores are normalized to the leading entity, adding one prominent entity rescales every other score.</p>
  </div>

  <div class="rankings-table-wrap">
    <div id="rankings-stage"></div>
  </div>

  <noscript>
    <div class="empty-state">JavaScript is required to compute and weight the six-index rankings. Browse entities in <a href="../records-index.json">records-index.json</a>.</div>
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
