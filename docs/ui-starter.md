# UI Starter Kit

DeepEpisteme ships a zero-dependency static site generator (`deepepisteme site`) and local preview server (`deepepisteme serve`) so any deployment can publish a complete, archival-grade website immediately without configuring a frontend build chain.

## What you get out of the box

Running `npx deepepisteme site <dir> --out dist-site` validates your corpus (failing closed on any error) and writes a self-contained static directory:

```text
dist-site/
  index.html              # Overview: stats, basis breakdown bar, feature launch cards, kind directory, disputes, downloads
  explore/index.html      # Live search, kind/basis/confidence/verification filters, slide-over Inspector drawer
  events/index.html       # 3-face Events visualizer: circular Growth-Rings radar (Year Lens + Watch it grow + causal chords), Timeline, List
  timeline/index.html     # Chronicle view: certainty cores + uncertainty envelopes for all dated kinds
  network/index.html      # 3-mode Network visualizer: analytical layer swimlanes (Map + Compare), Constellation (Dots + pan/zoom), Layer Matrix (5-step heat grid)
  globe/index.html        # Interactive 3D Orthographic Globe: drag-to-rotate (north-up), coastlines, place pins, and great-circle arcs
  rankings/index.html     # 6-Index analytical Rankings (authority, proximity, survival, brokerage, reach, influence) with live weight sliders
  methodology/index.html  # Auto-generated epistemic contract: basis ladder, source tiers, active rules, hash
  e/<id>/index.html       # Zero-JS crawlable archival page per record (all kinds, including extraKinds)
  e/<id>.json             # Machine-readable JSON twin per record
  dataset.json            # Full resolved dataset with meta.datasetHash
  records-index.json      # Compact record index for crawlers and AI agents
  sources.csv             # Bibliography CSV export
  interval-trims.json     # Clamped interval disclosures (V22)
  llms.txt                # Plain-text summary for language models
  sitemap.xml             # Search engine sitemap
  assets/style.css        # OKLCH Ember Dark + Paper Light archival stylesheet (print styles included)
  assets/app.js           # Zero-dependency vanilla ES module client + global Cmd+K / '/' Search Palette
```

### Visual grammar and OKLCH color system

The stylesheet uses DeepEpisteme's OKLCH Ember Dark + Paper Light token system so analytical layer hues remain perceptually uniform for any deployment's `vocabulary.layers[]`, while epistemic basis uses a clear traffic ramp paired with non-color stroke grammar:

- **Documented**: solid stroke (OKLCH green hue `150`), full weight.
- **Reported**: dashed stroke (OKLCH amber-gold hue `95`).
- **Inferred**: dotted stroke (OKLCH warm ochre hue `55`).
- **Unsubstantiated**: faint sparse stroke (OKLCH muted rust hue `20`).

All per-record pages (`/e/<id>/`) and the Overview and Methodology pages work with JavaScript completely disabled. The Explore, Events, Timeline, Network, Globe, Rankings, and global `Cmd+K` / `/` Search Palette enhance cleanly in the browser with zero external CDN requests.

### Pure visualization geometry exports

Custom frontends (SvelteKit, React, Astro) can also import the exact zero-dependency visualization math directly from `deepepisteme/site`:

- `rings.ts`: `geometry`, `layout`, `weights`, `arc`, `chord`, `smooth`, `growthClock` (Growth-Rings circular event geometry).
- `matrix.ts`: `buildLayerMatrix`, `heatStep`, `layerHue` (layer-by-layer matrix counts and uniform OKLCH wheel hues).
- `globe.ts`: `projectOrtho`, `greatCircleArc`, `applyGlobeDrag`, `WORLD_CONTINENTS`, `COUNTRY_CENTROIDS`, `initialGlobeCenter`.
- `indices.ts`: `computeEntityIndices`, `compositeScore`, `rankEntities`, `INDEX_KEYS`.

## Customizing your site (`site.json`)

Place an optional `site.json` beside `deployment.ts`. Every field is strictly validated:

```json
{
  "title": "My Ledger",
  "subtitle": "An evidence-graded ledger of institutions, people, deals, and claims",
  "tagline": "Every claim linked to its source tier, date bounds, and preserved disputes.",
  "intro": "Built with DeepEpisteme. Filter by basis to separate primary records from press reports and leads.",
  "origin": "https://ledger.example.org",
  "repoUrl": "https://github.com/your-org/my-ledger",
  "license": "CC-BY-4.0",
  "accent": "#1d4ed8",
  "accentDark": "#60a5fa",
  "defaultTheme": "system",
  "nav": [
    { "label": "GitHub", "href": "https://github.com/your-org/my-ledger" }
  ],
  "footerNote": "Open data under CC-BY-4.0. Verify every figure against dataset.json."
}
```

If `site.json` is omitted, `deepepisteme site` uses sensible defaults derived from `deployment.name`.

## Styling overrides

`assets/style.css` exposes CSS custom properties at `:root` (`--accent`, `--accent-dark`, `--bg`, `--surface`, `--ink`, `--muted`, `--line`, `--basis-documented`, `--basis-reported`, `--basis-inferred`, `--basis-unsubstantiated`). You can override them in a custom wrapper or pass your own stylesheet by calling `buildSite` programmatically from `deepepisteme/site`.

## Building a custom frontend (SvelteKit, Astro, Next.js)

If your deployment outgrows the built-in static starter (as DeepTunisia did with custom maps, studies, and multilingual prose), keep `deepepisteme` as the pure data engine and import only its browser-safe entry points on the client:

- `deepepisteme/kernel/time` (`createTime`): zero-import interval resolution and `certainlyActive` / `possiblyActive` predicates.
- `deepepisteme/atlas/vocabulary` (`atlasDefaults`, `atlasTaxonomies`): browser-safe default vocabularies with zero `zod` dependency.
- `deepepisteme/match` (`createMatcher`, `normalise`): zero-import deterministic name matching and Latin/Arabic text folding.

Consume `dataset.json` (or split bundles built from `engine.resolve`) at build time, and use `engine.canonical.hash` in CI to guard your published dataset identity.

To verify a downloaded site `dataset.json` against its stored `meta.datasetHash`, drop the site-only meta fields the builder attaches after hashing (`meta.layers`, `meta.bbox`, `meta.indexWeights`, exported as `SITE_META_DROP_PATHS` from `deepepisteme/site`):

```ts
import { SITE_META_DROP_PATHS, verifySiteDatasetHash } from 'deepepisteme/site';

engine.canonical.hash(dataset, { drop: SITE_META_DROP_PATHS }) === dataset.meta.datasetHash;
// or equivalently:
verifySiteDatasetHash(dataset);
```

A `build` (non-site) `dataset.json` carries no site meta and recomputes with `engine.canonical.hash(dataset)` directly.
