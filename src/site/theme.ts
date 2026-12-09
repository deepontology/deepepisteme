/**
 * site/theme.ts: the archival-editorial stylesheet for the zero-JS UI kit.
 *
 * Self-contained by design: no imports, no web fonts, no external assets.
 * Warm Paper in light mode and warm Ember dark in dark mode, both driven by
 * one OKLCH neutral ramp (hue 55, chroma multiplier 1.9 on the dark side) and
 * the OKLCH epistemic basis ramp. System font stacks only. The accent colours
 * come from the site config and are re-validated as hex here, so a hand-built
 * config cannot inject CSS. Legacy variable names (--bg, --card, --ink) stay
 * as aliases of the semantic surface and text tokens.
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
    '    color-scheme: dark;',
    '    --n-hue: 55;',
    '    --n-chroma: 1.9;',
    '    --n-0: oklch(99% calc(0.002 * var(--n-chroma)) var(--n-hue));',
    '    --n-25: oklch(97.5% calc(0.003 * var(--n-chroma)) var(--n-hue));',
    '    --n-50: oklch(95% calc(0.004 * var(--n-chroma)) var(--n-hue));',
    '    --n-100: oklch(91% calc(0.005 * var(--n-chroma)) var(--n-hue));',
    '    --n-200: oklch(84% calc(0.006 * var(--n-chroma)) var(--n-hue));',
    '    --n-300: oklch(72% calc(0.007 * var(--n-chroma)) var(--n-hue));',
    '    --n-400: oklch(60% calc(0.008 * var(--n-chroma)) var(--n-hue));',
    '    --n-500: oklch(50% calc(0.008 * var(--n-chroma)) var(--n-hue));',
    '    --n-600: oklch(41% calc(0.008 * var(--n-chroma)) var(--n-hue));',
    '    --n-700: oklch(32% calc(0.008 * var(--n-chroma)) var(--n-hue));',
    '    --n-750: oklch(27% calc(0.008 * var(--n-chroma)) var(--n-hue));',
    '    --n-800: oklch(22% calc(0.008 * var(--n-chroma)) var(--n-hue));',
    '    --n-850: oklch(18.5% calc(0.008 * var(--n-chroma)) var(--n-hue));',
    '    --n-900: oklch(15.5% calc(0.008 * var(--n-chroma)) var(--n-hue));',
    '    --n-950: oklch(12.5% calc(0.008 * var(--n-chroma)) var(--n-hue));',
    '    --n-1000: oklch(9% calc(0.008 * var(--n-chroma)) var(--n-hue));',
    '    --surface-sunken: var(--n-1000);',
    '    --surface-base: var(--n-950);',
    '    --surface-raised: var(--n-900);',
    '    --surface-panel: var(--n-850);',
    '    --surface-overlay: var(--n-800);',
    '    --surface-hover: oklch(100% 0 0 / 0.045);',
    '    --surface-active: oklch(100% 0 0 / 0.075);',
    '    --border-subtle: oklch(100% 0 0 / 0.07);',
    '    --border-default: oklch(100% 0 0 / 0.11);',
    '    --border-strong: oklch(100% 0 0 / 0.18);',
    '    --rule: 1px solid var(--border-subtle);',
    '    --text-primary: var(--n-50);',
    '    --text-secondary: var(--n-300);',
    '    --text-muted: var(--n-400);',
    '    --text-faint: var(--n-500);',
    '    --text-inverted: var(--n-950);',
    '    --basis-documented: #43c98a;',
    '    --basis-documented: oklch(72% 0.115 150);',
    '    --basis-reported: #a8d94e;',
    '    --basis-reported: oklch(72% 0.115 95);',
    '    --basis-inferred: #e0b84f;',
    '    --basis-inferred: oklch(72% 0.115 55);',
    '    --basis-unsubstantiated: #e07a4f;',
    '    --basis-unsubstantiated: oklch(72% 0.115 20);',
    '    --bridge: oklch(80% 0.14 85);',
    '    --bridge-soft: oklch(80% 0.14 85 / 0.35);',
    '    --rupture: oklch(62% 0.14 22);',
    '    --rupture-soft: oklch(62% 0.14 22 / 0.4);',
    '    --seq-0: var(--surface-sunken);',
    '    --seq-1: oklch(29% 0.04 85);',
    '    --seq-2: oklch(38% 0.065 85);',
    '    --seq-3: oklch(49% 0.09 85);',
    '    --seq-4: oklch(63% 0.115 85);',
    '    --seq-5: oklch(78% 0.14 85);',
    '    --seq-ink-1: var(--text-primary);',
    '    --seq-ink-2: var(--text-primary);',
    '    --seq-ink-3: var(--text-primary);',
    '    --seq-ink-4: var(--text-inverted);',
    '    --seq-ink-5: var(--text-inverted);',
    '    --bg: #201913;',
    '    --surface: #33291f;',
    '    --card: #33291f;',
    '    --ink: #f3ead9;',
    '    --muted: #a89a83;',
    '    --hairline: #4a3d2d;',
    '    --border: #55452f;',
    '    --bg: var(--surface-base);',
    '    --surface: var(--surface-panel);',
    '    --card: var(--surface-panel);',
    '    --ink: var(--text-primary);',
    '    --muted: var(--text-muted);',
    '    --hairline: var(--border-subtle);',
    '    --border: var(--border-default);',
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
  --n-hue: 80;
  --n-chroma: 1.5;
  --n-0: oklch(99% calc(0.002 * var(--n-chroma)) var(--n-hue));
  --n-25: oklch(97.5% calc(0.003 * var(--n-chroma)) var(--n-hue));
  --n-50: oklch(95% calc(0.004 * var(--n-chroma)) var(--n-hue));
  --n-100: oklch(91% calc(0.005 * var(--n-chroma)) var(--n-hue));
  --n-200: oklch(84% calc(0.006 * var(--n-chroma)) var(--n-hue));
  --n-300: oklch(72% calc(0.007 * var(--n-chroma)) var(--n-hue));
  --n-400: oklch(60% calc(0.008 * var(--n-chroma)) var(--n-hue));
  --n-500: oklch(50% calc(0.008 * var(--n-chroma)) var(--n-hue));
  --n-600: oklch(41% calc(0.008 * var(--n-chroma)) var(--n-hue));
  --n-700: oklch(32% calc(0.008 * var(--n-chroma)) var(--n-hue));
  --n-750: oklch(27% calc(0.008 * var(--n-chroma)) var(--n-hue));
  --n-800: oklch(22% calc(0.008 * var(--n-chroma)) var(--n-hue));
  --n-850: oklch(18.5% calc(0.008 * var(--n-chroma)) var(--n-hue));
  --n-900: oklch(15.5% calc(0.008 * var(--n-chroma)) var(--n-hue));
  --n-950: oklch(12.5% calc(0.008 * var(--n-chroma)) var(--n-hue));
  --n-1000: oklch(9% calc(0.008 * var(--n-chroma)) var(--n-hue));
  --n-0: oklch(98.6% 0.0045 85);
  --n-25: oklch(96.8% 0.0055 85);
  --surface-sunken: var(--n-50);
  --surface-base: var(--n-0);
  --surface-raised: var(--n-25);
  --surface-panel: var(--n-0);
  --surface-overlay: var(--n-0);
  --surface-hover: oklch(0% 0 0 / 0.035);
  --surface-active: oklch(0% 0 0 / 0.06);
  --border-subtle: oklch(0% 0 0 / 0.07);
  --border-default: oklch(0% 0 0 / 0.12);
  --border-strong: oklch(0% 0 0 / 0.2);
  --rule: 1px solid var(--border-subtle);
  --text-primary: var(--n-900);
  --text-secondary: var(--n-600);
  --text-muted: var(--n-500);
  --text-faint: var(--n-400);
  --text-inverted: var(--n-0);
  --basis-documented: #15803d;
  --basis-documented: oklch(52% 0.14 150);
  --basis-reported: #4d7c0f;
  --basis-reported: oklch(52% 0.14 95);
  --basis-inferred: #b45309;
  --basis-inferred: oklch(52% 0.14 55);
  --basis-unsubstantiated: #b91c1c;
  --basis-unsubstantiated: oklch(52% 0.14 20);
  --bridge: oklch(52% 0.14 70);
  --bridge-soft: oklch(52% 0.14 70 / 0.3);
  --rupture: oklch(52% 0.17 25);
  --rupture-soft: oklch(52% 0.17 25 / 0.3);
  --seq-0: var(--surface-sunken);
  --seq-1: oklch(95% 0.025 85);
  --seq-2: oklch(89% 0.055 85);
  --seq-3: oklch(81% 0.085 82);
  --seq-4: oklch(71% 0.11 78);
  --seq-5: oklch(60% 0.125 72);
  --seq-ink-1: var(--text-primary);
  --seq-ink-2: var(--text-primary);
  --seq-ink-3: var(--text-primary);
  --seq-ink-4: var(--text-primary);
  --seq-ink-5: var(--text-primary);
  --bg: #faf9f6;
  --surface: #ffffff;
  --card: #ffffff;
  --ink: #1c1917;
  --muted: #57534e;
  --hairline: #e7e5e4;
  --border: #e7e5e4;
  --bg: var(--n-0);
  --surface: var(--surface-base);
  --card: var(--surface-panel);
  --ink: var(--text-primary);
  --muted: var(--text-muted);
  --hairline: var(--border-subtle);
  --border: var(--border-default);
  --accent: ${accent};
  --accent-dark: ${accentDark};
  --accent-ink: ${accent};
  --shadow: 0 1px 2px rgba(28, 25, 23, 0.06), 0 8px 24px rgba(28, 25, 23, 0.08);
  --radius: 10px;
  --max-width: 1180px;
  --serif: Georgia, 'Iowan Old Style', serif;
  --sans: system-ui, -apple-system, sans-serif;
  --mono: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
}
[data-theme="dark"] {
${darkVars}
}
[data-theme="dark"] body { background: #201913; background: var(--bg); }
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

/* Segmented view switcher (Events and Network face/mode pickers) */
.view-switch {
  display: inline-flex;
  flex-wrap: wrap;
  gap: 2px;
  background: var(--surface-sunken);
  border: 1px solid var(--hairline);
  border-radius: 999px;
  padding: 3px;
  margin: 0 0 1rem;
}
.view-switch-btn {
  font: inherit;
  font-size: 0.85rem;
  font-weight: 600;
  cursor: pointer;
  color: var(--muted);
  background: transparent;
  border: 1px solid transparent;
  border-radius: 999px;
  padding: 0.35rem 0.85rem;
}
.view-switch-btn:hover { color: var(--ink); }
.view-switch-btn.active {
  color: var(--ink);
  background: var(--card);
  border-color: var(--hairline);
  box-shadow: var(--shadow);
}

/* Overview feature cards */
.feature-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
  gap: 1.1rem;
  margin: 1.25rem 0 2rem;
}
.feature-card {
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
  background: var(--card);
  border: 1px solid var(--hairline);
  border-radius: var(--radius);
  padding: 1.15rem 1.25rem;
  box-shadow: var(--shadow);
  text-decoration: none;
  color: var(--ink);
}
.feature-card:hover { border-color: var(--accent); }
.feature-card h2, .feature-card h3 { margin: 0; font-size: 1.18rem; }
.feature-card p { color: var(--muted); font-size: 0.94rem; margin: 0; }
.feature-card-tag {
  font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
  font-size: 0.7rem;
  font-weight: 700;
  letter-spacing: 0.1em;
  text-transform: uppercase;
  color: var(--accent);
  border: 1px solid var(--accent);
  border-radius: 999px;
  padding: 0.15rem 0.55rem;
  align-self: flex-start;
}

/* Events view: toolbar, three faces, Growth-Rings plate and sidebar */
.events-shell { margin: 1.5rem 0 2rem; }
.events-toolbar {
  display: flex;
  flex-wrap: wrap;
  gap: 0.6rem;
  align-items: center;
  background: var(--card);
  border: 1px solid var(--hairline);
  border-radius: var(--radius);
  padding: 0.9rem 1rem;
  margin: 0 0 1.25rem;
  box-shadow: var(--shadow);
}
.rings-layout {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(260px, 340px);
  gap: 1.25rem;
  align-items: start;
}
.rings-plate-wrap {
  background: var(--card);
  border: 1px solid var(--hairline);
  border-radius: var(--radius);
  padding: 1rem;
  box-shadow: var(--shadow);
}
.rings-svg { width: 100%; height: auto; display: block; }
.rings-controls {
  display: flex;
  flex-wrap: wrap;
  gap: 0.6rem;
  align-items: center;
  margin-top: 0.9rem;
  font-size: 0.88rem;
  color: var(--muted);
}
.rings-lens-slider { flex: 1 1 180px; accent-color: var(--accent); }
.rings-play-btn {
  font: inherit;
  font-size: 0.85rem;
  font-weight: 600;
  cursor: pointer;
  color: var(--ink);
  background: var(--bg);
  border: 1px solid var(--hairline);
  border-radius: 999px;
  padding: 0.35rem 0.85rem;
}
.rings-play-btn:hover { border-color: var(--accent); color: var(--accent); }
.rings-sidebar {
  display: grid;
  gap: 0.6rem;
  align-content: start;
  max-height: 640px;
  overflow-y: auto;
  padding-right: 0.2rem;
}
.rings-event-item {
  font: inherit;
  text-align: left;
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 0.15rem;
  background: var(--card);
  border: 1px solid var(--hairline);
  border-radius: 8px;
  padding: 0.65rem 0.8rem;
  color: var(--ink);
  width: 100%;
}
.rings-event-item:hover { border-color: var(--accent); }
.rings-event-item.active {
  border-color: var(--accent);
  background: var(--surface-hover);
  box-shadow: inset 3px 0 0 var(--accent);
}
.rings-ring-line { fill: none; stroke: var(--border-strong); stroke-width: 1; }
.rings-ring-era {
  font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
  font-size: 15px;
  letter-spacing: 0.12em;
  fill: var(--muted);
}
.rings-core-disc {
  fill: var(--surface-sunken);
  stroke: var(--border-strong);
  stroke-width: 1.5;
}
.rings-mark { fill: var(--accent); stroke: var(--card); stroke-width: 1.5; cursor: pointer; }
.rings-mark.rupture { fill: var(--rupture); }
.rings-mark.active { stroke: var(--ink); stroke-width: 2.5; }
.rings-chord { fill: none; stroke: var(--accent); stroke-width: 1.6; opacity: 0.45; pointer-events: none; }
.rings-scar {
  fill: none;
  stroke: var(--rupture);
  stroke-width: 2;
  stroke-dasharray: 3 5;
  stroke-linecap: round;
  opacity: 0.85;
  pointer-events: none;
}
.rings-label {
  font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
  font-size: 13px;
  fill: var(--muted);
  pointer-events: none;
}
.events-list { display: grid; gap: 0.6rem; margin: 1rem 0 1.5rem; }
.events-list-item {
  font: inherit;
  text-align: left;
  cursor: pointer;
  display: flex;
  flex-wrap: wrap;
  gap: 0.35rem 0.9rem;
  align-items: baseline;
  background: var(--card);
  border: 1px solid var(--hairline);
  border-radius: 8px;
  padding: 0.65rem 0.9rem;
  color: var(--ink);
  width: 100%;
}
.events-list-item:hover { border-color: var(--accent); }
.events-list-item.active { border-color: var(--accent); background: var(--surface-hover); }

/* Network view: three modes, canvas lanes and the layer matrix */
.network-shell { margin: 1.5rem 0 2rem; }
.network-toolbar {
  display: flex;
  flex-wrap: wrap;
  gap: 0.6rem;
  align-items: center;
  background: var(--card);
  border: 1px solid var(--hairline);
  border-radius: var(--radius);
  padding: 0.9rem 1rem;
  margin: 0 0 1.25rem;
  box-shadow: var(--shadow);
}
.network-canvas-wrap {
  position: relative;
  background: var(--card);
  border: 1px solid var(--hairline);
  border-radius: var(--radius);
  padding: 1rem;
  box-shadow: var(--shadow);
}
.network-canvas-wrap svg { width: 100%; height: auto; min-height: 340px; display: block; }
.network-zoom-controls {
  position: absolute;
  top: 1.6rem;
  right: 1.6rem;
  display: flex;
  flex-direction: column;
  gap: 0.4rem;
  z-index: 3;
}
.network-zoom-btn {
  font: inherit;
  font-size: 1rem;
  line-height: 1;
  cursor: pointer;
  width: 2.1rem;
  height: 2.1rem;
  display: grid;
  place-items: center;
  color: var(--ink);
  background: var(--card);
  border: 1px solid var(--hairline);
  border-radius: 999px;
  box-shadow: var(--shadow);
}
.network-zoom-btn:hover { border-color: var(--accent); color: var(--accent); }
.network-compare-banner {
  border: 1px dashed var(--accent);
  background: var(--surface-hover);
  border-radius: 8px;
  padding: 0.6rem 0.9rem;
  margin: 0 0 1rem;
  font-size: 0.9rem;
  color: var(--ink);
}
.network-lane-bg { fill: var(--surface-sunken); }
.network-lane-label {
  font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
  font-size: 12px;
  font-weight: 700;
  letter-spacing: 0.1em;
  text-transform: uppercase;
  fill: var(--muted);
}
.network-edge {
  fill: none;
  stroke: var(--muted);
  stroke-width: 1.4;
  opacity: 0.65;
  pointer-events: none;
}
.network-node { cursor: pointer; stroke: var(--card); stroke-width: 1.5; }
.network-node:hover { stroke: var(--ink); }
.network-dim { opacity: 0.14; }
.network-selected { stroke: var(--accent) !important; stroke-width: 3; opacity: 1; }
.network-common { stroke: var(--bridge); stroke-width: 2.6; opacity: 1; }
.matrix-layout {
  display: grid;
  grid-template-columns: minmax(0, auto) minmax(0, 1fr);
  gap: 1.25rem;
  align-items: start;
}
.matrix-table {
  border-collapse: separate;
  border-spacing: 2px;
  background: transparent;
  border: none;
  border-radius: 0;
  overflow: visible;
  width: auto;
}
.matrix-table th, .matrix-table td { border-bottom: none; padding: 0.3rem; background: transparent; }
.matrix-cell {
  font: inherit;
  font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
  font-size: 0.85rem;
  font-variant-numeric: tabular-nums;
  min-width: 2.6rem;
  height: 2.6rem;
  display: grid;
  place-items: center;
  border: 1px solid var(--hairline);
  border-radius: 6px;
  cursor: pointer;
  background: var(--seq-0);
  color: var(--text-primary, var(--ink));
  padding: 0;
}
.matrix-cell[data-step="0"] { background: var(--seq-0); color: var(--muted); cursor: default; }
.matrix-cell[data-step="1"] { background: var(--seq-1); color: var(--seq-ink-1); }
.matrix-cell[data-step="2"] { background: var(--seq-2); color: var(--seq-ink-2); }
.matrix-cell[data-step="3"] { background: var(--seq-3); color: var(--seq-ink-3); }
.matrix-cell[data-step="4"] { background: var(--seq-4); color: var(--seq-ink-4); }
.matrix-cell[data-step="5"] { background: var(--seq-5); color: var(--seq-ink-5); }
.matrix-cell:hover { box-shadow: inset 0 0 0 2px var(--text-primary, var(--ink)); }
.matrix-cell.active {
  box-shadow: 0 0 0 2px var(--card), 0 0 0 4px var(--accent);
  outline: none;
}
.matrix-detail {
  min-width: 0;
  background: var(--card);
  border: 1px solid var(--hairline);
  border-radius: var(--radius);
  padding: 1rem 1.15rem;
  box-shadow: var(--shadow);
}
.matrix-tie-card {
  display: flex;
  flex-wrap: wrap;
  gap: 0.35rem 0.9rem;
  align-items: baseline;
  background: var(--bg);
  border: 1px solid var(--hairline);
  border-left: 4px solid var(--accent);
  border-radius: 8px;
  padding: 0.65rem 0.85rem;
  margin: 0 0 0.6rem;
  font-size: 0.92rem;
}
.matrix-show-btn {
  font: inherit;
  font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
  font-size: 0.78rem;
  font-weight: 650;
  cursor: pointer;
  color: var(--muted);
  background: var(--card);
  border: 1px solid var(--hairline);
  border-radius: 999px;
  padding: 0.25rem 0.7rem;
  margin-left: auto;
}
.matrix-show-btn:hover { color: var(--accent); border-color: var(--accent); }
@media (max-width: 900px) {
  .rings-layout, .matrix-layout { grid-template-columns: minmax(0, 1fr); }
  .rings-sidebar { max-height: none; }
  .view-switch { display: flex; width: 100%; }
  .view-switch-btn { flex: 1 1 auto; }
}

@media (max-width: 720px) {
  .facts-grid, .facts, .attributes { grid-template-columns: 1fr; }
  .facts-grid dt, .facts dt, .attributes dt { border-bottom: none; padding-bottom: 0; }
  .facts-grid dd, .facts dd, .attributes dd { padding-top: 0; }
  .hero-inner { padding-top: 1.6rem; }
  .result-count { margin-left: 0; }
  table, .attributes-table { display: block; overflow-x: auto; }
}
/* Command palette trigger and modal */
.palette-trigger {
  font: inherit;
  font-size: 0.85rem;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 0.5rem;
  color: var(--muted);
  background: var(--card);
  border: 1px solid var(--hairline);
  border-radius: 999px;
  padding: 0.35rem 0.8rem;
}
.palette-trigger:hover { border-color: var(--accent); color: var(--ink); }
.palette-kbd {
  font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
  font-size: 0.72rem;
  color: var(--muted);
  background: var(--surface-sunken);
  border: 1px solid var(--hairline);
  border-radius: 6px;
  padding: 0.1rem 0.4rem;
}
.palette-backdrop {
  position: fixed;
  inset: 0;
  z-index: 80;
  display: flex;
  justify-content: center;
  align-items: flex-start;
  padding: 12vh 1rem 1rem;
  background: oklch(12% 0.02 85 / 0.45);
  backdrop-filter: blur(2px);
}
.palette-backdrop[hidden] { display: none; }
.palette-modal {
  width: min(560px, 100%);
  background: var(--surface-panel);
  color: var(--ink);
  border: 1px solid var(--border-default);
  border-radius: var(--radius);
  box-shadow: var(--shadow);
  overflow: hidden;
}
.palette-input {
  font: inherit;
  width: 100%;
  color: var(--ink);
  background: transparent;
  border: none;
  border-bottom: 1px solid var(--hairline);
  padding: 0.8rem 1rem;
}
.palette-input:focus { outline: none; background: var(--surface-hover); }
.palette-list {
  list-style: none;
  margin: 0;
  padding: 0.4rem;
  max-height: 52vh;
  overflow-y: auto;
}
.palette-item {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 0.75rem;
  padding: 0.55rem 0.7rem;
  border-radius: 8px;
  cursor: pointer;
  color: var(--ink);
}
.palette-item:hover { background: var(--surface-hover); }
.palette-item.active {
  background: var(--surface-active);
  box-shadow: inset 3px 0 0 var(--accent);
}
.palette-meta {
  font-size: 0.78rem;
  color: var(--muted);
  white-space: nowrap;
}
.palette-empty { padding: 1.5rem 1rem; text-align: center; color: var(--muted); }

/* Globe view: orthographic stage, pins, arcs and sidebar */
.globe-shell { margin: 1.5rem 0 2rem; }
.globe-toolbar {
  display: flex;
  flex-wrap: wrap;
  gap: 0.6rem;
  align-items: center;
  background: var(--card);
  border: 1px solid var(--hairline);
  border-radius: var(--radius);
  padding: 0.9rem 1rem;
  margin: 0 0 1.25rem;
  box-shadow: var(--shadow);
}
.globe-layout {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(260px, 340px);
  gap: 1.25rem;
  align-items: start;
}
.globe-stage {
  position: relative;
  background: var(--card);
  border: 1px solid var(--hairline);
  border-radius: var(--radius);
  padding: 1rem;
  box-shadow: var(--shadow);
}
.globe-svg { width: 100%; height: auto; display: block; cursor: grab; touch-action: none; }
.globe-svg:active { cursor: grabbing; }
.globe-sphere { fill: var(--surface-raised); stroke: var(--border-strong); stroke-width: 1.5; }
.globe-graticule { fill: none; stroke: var(--border-default); stroke-width: 0.6; opacity: 0.6; }
.globe-land { fill: oklch(72% 0.05 85 / 0.5); stroke: var(--border-strong); stroke-width: 1; }
.globe-arc { fill: none; stroke: var(--accent); stroke-width: 1.6; opacity: 0.75; pointer-events: none; }
.globe-pin { fill: var(--accent); stroke: var(--card); stroke-width: 1.5; cursor: pointer; }
.globe-pin:hover { stroke: var(--ink); }
.globe-pin.active { fill: var(--rupture); stroke: var(--ink); stroke-width: 2.5; }
.globe-label {
  font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
  font-size: 11px;
  fill: var(--text-secondary, var(--muted));
  pointer-events: none;
}
.globe-sidebar {
  display: grid;
  gap: 0.6rem;
  align-content: start;
  max-height: 640px;
  overflow-y: auto;
  padding-right: 0.2rem;
}
.globe-item {
  font: inherit;
  text-align: left;
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 0.15rem;
  background: var(--card);
  border: 1px solid var(--hairline);
  border-radius: 8px;
  padding: 0.65rem 0.8rem;
  color: var(--ink);
  width: 100%;
}
.globe-item:hover { border-color: var(--accent); }
.globe-item.active { border-color: var(--accent); background: var(--surface-hover); box-shadow: inset 3px 0 0 var(--accent); }
.globe-controls { display: flex; flex-wrap: wrap; gap: 0.6rem; align-items: center; margin-top: 0.9rem; }
.globe-btn {
  font: inherit;
  font-size: 0.85rem;
  font-weight: 600;
  cursor: pointer;
  color: var(--ink);
  background: var(--bg);
  border: 1px solid var(--hairline);
  border-radius: 999px;
  padding: 0.35rem 0.85rem;
}
.globe-btn:hover { border-color: var(--accent); color: var(--accent); }

/* Rankings view: weight sliders, sortable table and bars */
.rankings-shell { margin: 1.5rem 0 2rem; }
.rankings-toolbar {
  display: flex;
  flex-wrap: wrap;
  gap: 0.6rem;
  align-items: center;
  background: var(--card);
  border: 1px solid var(--hairline);
  border-radius: var(--radius);
  padding: 0.9rem 1rem;
  margin: 0 0 1.25rem;
  box-shadow: var(--shadow);
}
.rankings-weights {
  display: grid;
  gap: 0.5rem;
  background: var(--card);
  border: 1px solid var(--hairline);
  border-radius: var(--radius);
  padding: 1rem 1.15rem;
  margin: 0 0 1.25rem;
  box-shadow: var(--shadow);
}
.rankings-weights[hidden] { display: none; }
.weight-slider-row {
  display: grid;
  grid-template-columns: 8.5rem minmax(0, 1fr) 3.5rem;
  gap: 0.75rem;
  align-items: center;
  font-size: 0.88rem;
  color: var(--muted);
}
.weight-slider-row input[type="range"] { width: 100%; accent-color: var(--accent); }
.rankings-table-wrap {
  background: var(--card);
  border: 1px solid var(--hairline);
  border-radius: var(--radius);
  box-shadow: var(--shadow);
  overflow-x: auto;
}
.rankings-table { border: none; border-radius: 0; font-variant-numeric: tabular-nums; }
.rankings-table th, .rankings-table td { vertical-align: middle; }
.rankings-sort-btn {
  font: inherit;
  font-weight: 650;
  cursor: pointer;
  color: var(--muted);
  background: transparent;
  border: none;
  padding: 0;
}
.rankings-sort-btn:hover { color: var(--ink); }
.rankings-sort-btn.active { color: var(--accent); text-decoration: underline; text-underline-offset: 3px; }
.rankings-row:hover { background: var(--surface-hover); }
.rankings-bar-track {
  display: block;
  min-width: 5rem;
  height: 8px;
  background: var(--surface-sunken);
  border: 1px solid var(--border-subtle);
  border-radius: 999px;
  overflow: hidden;
}
.rankings-bar-fill { display: block; height: 100%; background: var(--accent); border-radius: 999px; }
.rankings-note { color: var(--muted); font-size: 0.88rem; margin-top: 0.9rem; }
@media (max-width: 900px) {
  .globe-layout { grid-template-columns: minmax(0, 1fr); }
  .globe-sidebar { max-height: none; }
  .weight-slider-row { grid-template-columns: 7rem minmax(0, 1fr) 3rem; }
}
@media print {
  .palette-backdrop, .globe-toolbar, .globe-controls, .globe-sidebar, .rankings-toolbar, .rankings-weights { display: none !important; }
}
@media print {
  .site-header, .toolbar, .filter-toolbar, .theme-toggle, .inspector, .drawer, .site-nav,
  .view-switch, .events-toolbar, .network-toolbar, .rings-controls, .network-zoom-controls, .matrix-show-btn { display: none !important; }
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
