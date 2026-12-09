/**
 * site/theme.ts: the archival-editorial stylesheet for the zero-JS UI kit.
 *
 * Self-contained by design: no imports, no web fonts, no external assets.
 * Warm paper in light mode, refined dark slate in dark mode, system font
 * stacks only. The accent colours come from the site config and are
 * re-validated as hex here, so a hand-built config cannot inject CSS.
 */

import type { SiteConfig } from './config.ts';

function safeHex(value: unknown, fallback: string): string {
  return typeof value === 'string' && /^#[0-9a-fA-F]{6}$/.test(value) ? value : fallback;
}

/** Render the complete stylesheet for one site config. */
export function renderStylesheet(config: SiteConfig): string {
  const accent = safeHex(config.accent, '#1d4ed8');
  const accentDark = safeHex(config.accentDark, '#60a5fa');

  const darkVars = [
    '    --bg: #0f172a;',
    '    --surface: #1e293b;',
    '    --card: #1e293b;',
    '    --ink: #f1f5f9;',
    '    --muted: #94a3b8;',
    '    --hairline: #334155;',
    '    --border: #334155;',
    `    --accent: ${accentDark};`,
    `    --accent-dark: ${accentDark};`,
    '    --accent-ink: #bfdbfe;',
    '    --shadow: 0 12px 32px rgba(0, 0, 0, 0.45);'
  ].join('\n');

  const systemDark =
    config.defaultTheme === 'system'
      ? `\n  @media (prefers-color-scheme: dark) {\n    :root:not([data-theme="light"]) {\n${darkVars}\n    }\n  }\n`
      : '';

  return `/* DeepEpisteme site stylesheet: archival editorial, zero dependencies. */
:root {
  color-scheme: light;
  --bg: #faf9f6;
  --surface: #ffffff;
  --card: #ffffff;
  --ink: #1c1917;
  --muted: #57534e;
  --hairline: #e7e5e4;
  --border: #e7e5e4;
  --accent: ${accent};
  --accent-dark: ${accentDark};
  --accent-ink: ${accent};
  --basis-documented: #15803d;
  --basis-reported: #1d4ed8;
  --basis-inferred: #b45309;
  --basis-unsubstantiated: #b91c1c;
  --shadow: 0 1px 2px rgba(28, 25, 23, 0.06), 0 8px 24px rgba(28, 25, 23, 0.08);
  --radius: 10px;
  --max-width: 1180px;
  --serif: Georgia, 'Iowan Old Style', serif;
  --sans: system-ui, -apple-system, sans-serif;
  --mono: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
}
[data-theme="dark"] {
  color-scheme: dark;
  --bg: #0f172a;
  --surface: #1e293b;
  --card: #1e293b;
  --ink: #f1f5f9;
  --muted: #94a3b8;
  --hairline: #334155;
  --border: #334155;
  --accent: ${accentDark};
  --accent-dark: ${accentDark};
  --accent-ink: #bfdbfe;
  --shadow: 0 12px 32px rgba(0, 0, 0, 0.45);
}
[data-theme="dark"] body { background: #0f172a; }
${systemDark}
* { box-sizing: border-box; }
html { scroll-behavior: smooth; }
body {
  margin: 0;
  background: var(--bg);
  color: var(--ink);
  font-family: system-ui, -apple-system, sans-serif;
  font-size: 16px;
  line-height: 1.55;
  -webkit-font-smoothing: antialiased;
}
h1, h2, h3, h4, .serif, .site-title, .hero-title, .record-title {
  font-family: Georgia, 'Iowan Old Style', serif;
  line-height: 1.2;
  letter-spacing: -0.01em;
}
h1 { font-size: clamp(1.9rem, 4vw, 2.8rem); margin: 0 0 0.5rem; }
h2 { font-size: 1.45rem; margin: 2rem 0 0.75rem; }
h3 { font-size: 1.12rem; margin: 1.5rem 0 0.5rem; }
p { margin: 0 0 1rem; }
a { color: var(--accent); text-decoration-thickness: 1px; text-underline-offset: 2px; }
a:hover { color: var(--accent-dark); }
code, .mono, .record-id, .id, .hash, .dataset-hash, .date, .facts-grid dd, .attr-value {
  font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
  font-size: 0.86em;
}
.wrap, .container, .site-main, main {
  max-width: var(--max-width);
  margin: 0 auto;
  padding: 0 1.25rem 3rem;
}
.muted, .subtitle, .lede { color: var(--muted); }
.eyebrow {
  font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
  font-size: 0.75rem;
  letter-spacing: 0.14em;
  text-transform: uppercase;
  color: var(--muted);
}

/* Sticky top header, navigation and theme toggle */
.site-header, .top-header, header.site-header, .masthead {
  position: sticky;
  top: 0;
  z-index: 40;
  background: var(--bg);
  border-bottom: 1px solid var(--hairline);
}
.header-inner, .masthead-inner {
  max-width: var(--max-width);
  margin: 0 auto;
  padding: 0.8rem 1.25rem;
  display: flex;
  align-items: center;
  gap: 1.25rem;
  flex-wrap: wrap;
}
.site-title, .brand {
  font-family: Georgia, 'Iowan Old Style', serif;
  font-size: 1.25rem;
  font-weight: 700;
  color: var(--ink);
  text-decoration: none;
  margin-right: auto;
}
.site-nav, .top-nav, nav.site-nav {
  display: flex;
  gap: 1rem;
  flex-wrap: wrap;
  align-items: center;
}
.site-nav a, .top-nav a {
  color: var(--muted);
  text-decoration: none;
  font-size: 0.92rem;
  font-weight: 550;
}
.site-nav a:hover, .top-nav a:hover { color: var(--ink); }
.theme-toggle, .theme-switch {
  font: inherit;
  font-size: 0.85rem;
  cursor: pointer;
  color: var(--ink);
  background: var(--card);
  border: 1px solid var(--hairline);
  border-radius: 999px;
  padding: 0.35rem 0.8rem;
}
.theme-toggle:hover, .theme-switch:hover { border-color: var(--accent); color: var(--accent); }

/* Hero band and dataset hash pill */
.hero, .hero-band {
  border-bottom: 1px solid var(--hairline);
  background: var(--card);
  margin-bottom: 2rem;
}
.hero-inner {
  max-width: var(--max-width);
  margin: 0 auto;
  padding: 2.5rem 1.25rem 2rem;
}
.hero .tagline, .hero-tagline { font-size: 1.2rem; color: var(--muted); max-width: 42rem; }
.hero-intro, .intro { max-width: 44rem; color: var(--muted); }
.dataset-hash, .hash-pill, .dataset-hash-pill {
  display: inline-flex;
  align-items: center;
  gap: 0.5rem;
  font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
  font-size: 0.8rem;
  color: var(--muted);
  background: var(--bg);
  border: 1px solid var(--hairline);
  border-radius: 999px;
  padding: 0.3rem 0.75rem;
  margin-top: 0.75rem;
  word-break: break-all;
}
.dataset-hash .hash-label, .hash-pill .hash-label { text-transform: uppercase; letter-spacing: 0.08em; font-size: 0.7rem; }

/* Basis breakdown bar */
.basis-breakdown, .basis-bar-wrap { margin: 1.5rem 0 2rem; }
.basis-bar, .basis-breakdown-bar {
  display: flex;
  height: 12px;
  border-radius: 999px;
  overflow: hidden;
  border: 1px solid var(--hairline);
  background: var(--card);
}
.basis-bar-segment, .basis-segment { min-width: 0; }
.basis-segment-documented, .segment-documented { background: var(--basis-documented); }
.basis-segment-reported, .segment-reported { background: var(--basis-reported); }
.basis-segment-inferred, .segment-inferred { background: var(--basis-inferred); }
.basis-segment-unsubstantiated, .segment-unsubstantiated { background: var(--basis-unsubstantiated); }
.basis-legend-list {
  display: flex;
  flex-wrap: wrap;
  gap: 0.4rem 1.25rem;
  margin-top: 0.6rem;
  font-size: 0.88rem;
  color: var(--muted);
  list-style: none;
  padding: 0;
}
.basis-legend-list li, .legend-item { display: inline-flex; align-items: center; gap: 0.4rem; }
.legend-swatch, .swatch {
  display: inline-block;
  width: 0.85rem;
  height: 0.85rem;
  border-radius: 3px;
  border: 1px solid var(--hairline);
}
.swatch-documented { background: var(--basis-documented); }
.swatch-reported { background: var(--basis-reported); }
.swatch-inferred { background: var(--basis-inferred); }
.swatch-unsubstantiated { background: var(--basis-unsubstantiated); }

/* Searchable filter toolbar and chips */
.toolbar, .filter-toolbar, .filters {
  display: flex;
  flex-wrap: wrap;
  gap: 0.6rem;
  align-items: center;
  background: var(--card);
  border: 1px solid var(--hairline);
  border-radius: var(--radius);
  padding: 0.9rem 1rem;
  margin: 1.5rem 0;
  box-shadow: var(--shadow);
}
.toolbar input[type="search"], .filter-toolbar input[type="search"], .search-input,
.toolbar input[type="text"], .filter-toolbar input[type="text"] {
  font: inherit;
  flex: 1 1 220px;
  min-width: 12rem;
  color: var(--ink);
  background: var(--bg);
  border: 1px solid var(--hairline);
  border-radius: 8px;
  padding: 0.5rem 0.75rem;
}
.toolbar select, .filter-toolbar select {
  font: inherit;
  color: var(--ink);
  background: var(--bg);
  border: 1px solid var(--hairline);
  border-radius: 8px;
  padding: 0.5rem 0.6rem;
}
.chip-row, .chips { display: flex; flex-wrap: wrap; gap: 0.45rem; align-items: center; }
.chip, .kind-chip, .basis-chip, .filter-chip {
  font: inherit;
  font-size: 0.82rem;
  cursor: pointer;
  color: var(--muted);
  background: var(--bg);
  border: 1px solid var(--hairline);
  border-radius: 999px;
  padding: 0.3rem 0.75rem;
  text-decoration: none;
}
.chip:hover, .kind-chip:hover, .basis-chip:hover, .filter-chip:hover { color: var(--ink); border-color: var(--accent); }
.chip[aria-pressed="true"], .chip.active, .kind-chip.active, .basis-chip.active, .filter-chip.active {
  color: #ffffff;
  background: var(--accent);
  border-color: var(--accent);
}
.basis-chip[data-basis="documented"] { border-left: 3px solid var(--basis-documented); }
.basis-chip[data-basis="reported"] { border-left: 3px solid var(--basis-reported); }
.basis-chip[data-basis="inferred"] { border-left: 3px solid var(--basis-inferred); }
.basis-chip[data-basis="unsubstantiated"] { border-left: 3px solid var(--basis-unsubstantiated); }
.basis-chip.active[data-basis="documented"] { background: var(--basis-documented); border-color: var(--basis-documented); }
.basis-chip.active[data-basis="reported"] { background: var(--basis-reported); border-color: var(--basis-reported); }
.basis-chip.active[data-basis="inferred"] { background: var(--basis-inferred); border-color: var(--basis-inferred); }
.basis-chip.active[data-basis="unsubstantiated"] { background: var(--basis-unsubstantiated); border-color: var(--basis-unsubstantiated); }
.result-count { color: var(--muted); font-size: 0.88rem; margin-left: auto; }

/* Responsive record grid and cards */
.record-grid, .records-grid, .grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(290px, 1fr));
  gap: 1.1rem;
  margin: 1.25rem 0 2rem;
}
.record-card, .card {
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
  background: var(--card);
  border: 1px solid var(--hairline);
  border-radius: var(--radius);
  padding: 1.05rem 1.15rem;
  box-shadow: var(--shadow);
  text-decoration: none;
  color: var(--ink);
}
.record-card:hover, .card:hover { border-color: var(--accent); }
.record-card .record-title, .card-title {
  font-family: Georgia, 'Iowan Old Style', serif;
  font-size: 1.12rem;
  font-weight: 700;
  color: var(--ink);
  margin: 0;
}
.record-card .summary, .record-summary { color: var(--muted); font-size: 0.94rem; margin: 0; }
.record-kind {
  font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
  font-size: 0.72rem;
  letter-spacing: 0.1em;
  text-transform: uppercase;
  color: var(--muted);
}
.record-meta, .card-meta { display: flex; flex-wrap: wrap; gap: 0.4rem; margin-top: auto; }
.badge, .pill {
  display: inline-flex;
  align-items: center;
  font-size: 0.74rem;
  font-weight: 650;
  border-radius: 999px;
  padding: 0.18rem 0.6rem;
  border: 1px solid var(--hairline);
  background: var(--bg);
  color: var(--muted);
}
.badge-basis-documented, .basis-documented { color: var(--basis-documented); border-color: var(--basis-documented); }
.badge-basis-reported, .basis-reported { color: var(--basis-reported); border-color: var(--basis-reported); }
.badge-basis-inferred, .basis-inferred { color: var(--basis-inferred); border-color: var(--basis-inferred); }
.badge-basis-unsubstantiated, .basis-unsubstantiated { color: var(--basis-unsubstantiated); border-color: var(--basis-unsubstantiated); }
.dot { display: inline-block; width: 0.55rem; height: 0.55rem; border-radius: 50%; margin-right: 0.35rem; }
.dot-documented { background: var(--basis-documented); }
.dot-reported { background: var(--basis-reported); }
.dot-inferred { background: var(--basis-inferred); }
.dot-unsubstantiated { background: var(--basis-unsubstantiated); }

/* Slide-over Inspector drawer */
.inspector, .inspector-drawer, .drawer {
  position: fixed;
  top: 0;
  right: 0;
  height: 100dvh;
  width: 460px;
  max-width: 100vw;
  background: var(--card);
  color: var(--ink);
  border-left: 1px solid var(--hairline);
  box-shadow: var(--shadow);
  overflow-y: auto;
  padding: 1.25rem 1.4rem 2rem;
  z-index: 60;
}
.inspector-backdrop, .drawer-backdrop {
  position: fixed;
  inset: 0;
  background: rgba(28, 25, 23, 0.45);
  z-index: 59;
}
.inspector-close, .drawer-close {
  font: inherit;
  cursor: pointer;
  float: right;
  background: var(--bg);
  color: var(--ink);
  border: 1px solid var(--hairline);
  border-radius: 8px;
  padding: 0.35rem 0.65rem;
}
@media (max-width: 640px) {
  .inspector, .inspector-drawer, .drawer { width: 100vw; border-left: none; }
}

/* Chronicle and timeline with certainty core and uncertainty envelope */
.chronicle, .timeline, .chronology {
  background: var(--card);
  border: 1px solid var(--hairline);
  border-radius: var(--radius);
  padding: 1.25rem;
  margin: 1.5rem 0;
}
.timeline-row, .chronicle-row {
  display: grid;
  grid-template-columns: 10rem 1fr;
  gap: 1rem;
  align-items: center;
  padding: 0.55rem 0;
  border-bottom: 1px solid var(--hairline);
}
.timeline-label, .chronicle-label { font-size: 0.9rem; }
.timeline-track, .interval-track {
  position: relative;
  height: 18px;
  background: var(--bg);
  border: 1px solid var(--hairline);
  border-radius: 999px;
  overflow: hidden;
}
.uncertainty-envelope {
  position: absolute;
  top: 0;
  height: 100%;
  background: var(--accent);
  opacity: 0.25;
}
.certainty-core {
  position: absolute;
  top: 0;
  height: 100%;
  background: var(--accent);
  opacity: 0.9;
}
.certainty-core-basis-documented { background: var(--basis-documented); }
.certainty-core-basis-reported { background: var(--basis-reported); }
.certainty-core-basis-inferred { background: var(--basis-inferred); }
.certainty-core-basis-unsubstantiated { background: var(--basis-unsubstantiated); }
.timeline-axis {
  display: flex;
  justify-content: space-between;
  font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
  font-size: 0.75rem;
  color: var(--muted);
  margin-top: 0.4rem;
}
@media (max-width: 640px) {
  .timeline-row, .chronicle-row { grid-template-columns: 1fr; gap: 0.35rem; }
}

/* Network graph stage and basis line legend */
.network, .network-stage, .network-graph-wrap {
  background: var(--card);
  border: 1px solid var(--hairline);
  border-radius: var(--radius);
  padding: 1.25rem;
  margin: 1.5rem 0;
}
.network-stage svg, .network-graph, .network-canvas, .graph-stage {
  width: 100%;
  min-height: 340px;
  display: block;
  background: var(--bg);
  border: 1px solid var(--hairline);
  border-radius: 8px;
}
.network-legend, .basis-line-legend, .graph-legend {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem 1.4rem;
  list-style: none;
  padding: 0;
  margin: 0.9rem 0 0;
  font-size: 0.88rem;
  color: var(--muted);
}
.network-legend li, .basis-line-legend li, .legend-line-item { display: inline-flex; align-items: center; gap: 0.5rem; }
.line-sample {
  display: inline-block;
  width: 2rem;
  border-top: 3px solid var(--ink);
  vertical-align: middle;
}
.line-solid, .basis-line-solid { border-top-style: solid; border-top-color: var(--basis-documented); }
.line-dashed, .basis-line-dashed { border-top-style: dashed; border-top-color: var(--basis-reported); }
.line-dotted, .basis-line-dotted { border-top-style: dotted; border-top-color: var(--basis-inferred); }
.line-faint, .basis-line-faint { border-top-style: solid; border-top-color: var(--basis-unsubstantiated); opacity: 0.35; }
.edge-documented { stroke: var(--basis-documented); stroke-dasharray: none; }
.edge-reported { stroke: var(--basis-reported); stroke-dasharray: 7 4; }
.edge-inferred { stroke: var(--basis-inferred); stroke-dasharray: 2 4; stroke-linecap: round; }
.edge-unsubstantiated { stroke: var(--basis-unsubstantiated); stroke-dasharray: none; opacity: 0.35; }

/* Per-record archival detail layout */
.breadcrumb, .breadcrumbs {
  display: flex;
  flex-wrap: wrap;
  gap: 0.4rem;
  align-items: center;
  font-size: 0.88rem;
  color: var(--muted);
  margin: 1.25rem 0 0.5rem;
}
.breadcrumb a { color: var(--muted); }
.record-detail, .archival-detail, .detail { max-width: 860px; }
.record-detail .record-id, .detail-id {
  font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
  color: var(--muted);
  word-break: break-all;
}
.badges, .record-badges { display: flex; flex-wrap: wrap; gap: 0.45rem; margin: 0.9rem 0; }
.facts-grid, .facts, .attributes {
  display: grid;
  grid-template-columns: minmax(9rem, 14rem) 1fr;
  gap: 0.45rem 1.25rem;
  background: var(--card);
  border: 1px solid var(--hairline);
  border-radius: var(--radius);
  padding: 1.1rem 1.25rem;
  margin: 1.25rem 0;
}
.facts-grid dt, .facts dt, .attributes dt {
  color: var(--muted);
  font-size: 0.82rem;
  font-weight: 650;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  padding: 0.3rem 0;
  border-bottom: 1px solid var(--hairline);
}
.facts-grid dd, .facts dd, .attributes dd { margin: 0; padding: 0.3rem 0; border-bottom: 1px solid var(--hairline); overflow-wrap: anywhere; }
.attributes-table, table.methodology, .methodology-table, table {
  width: 100%;
  border-collapse: collapse;
  background: var(--card);
  border: 1px solid var(--hairline);
  border-radius: var(--radius);
  overflow: hidden;
}
table.facts-grid, table.attributes-table { display: table; }
.attributes-table caption, .methodology caption { text-align: left; font-weight: 700; padding: 0.8rem 1rem; }
th, td { text-align: left; vertical-align: top; padding: 0.6rem 0.9rem; border-bottom: 1px solid var(--hairline); }
th { font-size: 0.8rem; text-transform: uppercase; letter-spacing: 0.06em; color: var(--muted); background: var(--bg); }
.raw-json {
  background: var(--bg);
  border: 1px solid var(--hairline);
  border-radius: 8px;
  padding: 1rem;
  overflow-x: auto;
  font-size: 0.82rem;
}
.json-link, .raw-link { font-weight: 650; }

/* Source citation cards and tier pills */
.sources-list, .source-list { display: grid; gap: 0.9rem; margin: 1rem 0 1.5rem; }
.source-card, .citation-card {
  background: var(--card);
  border: 1px solid var(--hairline);
  border-left: 4px solid var(--accent);
  border-radius: var(--radius);
  padding: 1rem 1.15rem;
}
.source-card h3, .source-card h4, .citation-title { margin: 0 0 0.3rem; font-size: 1.02rem; }
.source-publisher { color: var(--muted); margin: 0 0 0.4rem; }
.source-url { overflow-wrap: anywhere; font-size: 0.88rem; }
.tier-pill, .tier-badge {
  display: inline-flex;
  font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
  font-size: 0.72rem;
  font-weight: 700;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  border-radius: 999px;
  padding: 0.2rem 0.6rem;
  border: 1px solid var(--accent);
  color: var(--accent);
  background: var(--bg);
  margin-right: 0.4rem;
}
.tier-1 { border-color: var(--basis-documented); color: var(--basis-documented); }
.tier-2 { border-color: var(--basis-reported); color: var(--basis-reported); }
.tier-3 { border-color: var(--accent); color: var(--accent); }
.tier-4 { border-color: var(--basis-inferred); color: var(--basis-inferred); }
.tier-5 { border-color: var(--basis-unsubstantiated); color: var(--basis-unsubstantiated); }
.source-missing { border-left-color: var(--basis-unsubstantiated); color: var(--muted); }

/* Preserved disputes and review stamp */
.disputes, .disputes-grid, .preserved-disputes {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
  gap: 1rem;
  margin: 1rem 0 1.5rem;
}
.dispute-card, .dispute-box {
  background: var(--card);
  border: 1px solid var(--hairline);
  border-top: 4px solid var(--basis-inferred);
  border-radius: var(--radius);
  padding: 1rem 1.15rem;
}
.dispute-card h3, .dispute-claim { margin-top: 0; }
.dispute-by, .dispute-held-by { color: var(--muted); }
.review-stamp, .review {
  display: inline-block;
  border: 2px solid var(--basis-documented);
  color: var(--basis-documented);
  border-radius: 8px;
  padding: 0.7rem 1rem;
  margin: 1rem 0;
  transform: rotate(-1deg);
  background: var(--card);
  font-size: 0.9rem;
}
.review-stamp .stamp-title { font-weight: 800; text-transform: uppercase; letter-spacing: 0.08em; }
.connected-records, .connected-list { margin: 1rem 0 1.5rem; }
.connected-records ul, .connected-list ul { padding-left: 1.2rem; }
.interval-display, .resolved-interval {
  background: var(--card);
  border: 1px solid var(--hairline);
  border-radius: var(--radius);
  padding: 1rem 1.15rem;
  margin: 1.25rem 0;
}
.methodology, .methods { margin: 2rem 0; }
.methodology table { margin: 1rem 0; }
.site-footer, footer.site-footer {
  border-top: 1px solid var(--hairline);
  color: var(--muted);
  font-size: 0.88rem;
  padding: 1.5rem 1.25rem 2.5rem;
  max-width: var(--max-width);
  margin: 0 auto;
}
.empty-state {
  border: 1px dashed var(--hairline);
  border-radius: var(--radius);
  padding: 2rem 1.25rem;
  text-align: center;
  color: var(--muted);
  background: var(--card);
}
.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip: rect(0 0 0 0);
  white-space: nowrap;
}
:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }

@media (max-width: 720px) {
  .facts-grid, .facts, .attributes { grid-template-columns: 1fr; }
  .facts-grid dt, .facts dt, .attributes dt { border-bottom: none; padding-bottom: 0; }
  .facts-grid dd, .facts dd, .attributes dd { padding-top: 0; }
  .hero-inner { padding-top: 1.6rem; }
  .result-count { margin-left: 0; }
  table, .attributes-table { display: block; overflow-x: auto; }
}
@media print {
  .site-header, .toolbar, .filter-toolbar, .theme-toggle, .inspector, .drawer, .site-nav { display: none !important; }
  body { background: #ffffff; color: #1c1917; font-size: 11pt; }
  .record-card, .card, .source-card, .dispute-card, .facts-grid, table {
    box-shadow: none;
    border-color: #999999;
    break-inside: avoid;
  }
  a { color: #1c1917; text-decoration: none; }
  a[href^="http"]::after { content: " (" attr(href) ")"; font-size: 0.75em; overflow-wrap: anywhere; }
  .wrap, .container, .site-main, main { max-width: none; padding: 0; }
}
`;
}
