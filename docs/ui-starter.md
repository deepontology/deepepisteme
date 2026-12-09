# UI Starter Kit

DeepEpisteme ships a zero-dependency static site generator (`deepepisteme site`) and local preview server (`deepepisteme serve`) so any deployment can publish a complete, archival-grade website immediately without configuring a frontend build chain.

## What you get out of the box

Running `npx deepepisteme site <dir> --out dist-site` validates your corpus (failing closed on any error) and writes a self-contained static directory:

```text
dist-site/
  index.html              # Overview: stats, basis breakdown bar, kind directory, disputes, downloads
  explore/index.html      # Live search, kind/basis/confidence/verification filters, Inspector drawer
  timeline/index.html     # Chronicle view: certainty cores + uncertainty envelopes for all dated kinds
  network/index.html      # Interactive entity-relationship SVG graph styled by basis line grammar
  methodology/index.html  # Auto-generated epistemic contract: basis ladder, source tiers, active rules, hash
  e/<id>/index.html       # Zero-JS crawlable archival page per record (all kinds, including extraKinds)
  e/<id>.json             # Machine-readable JSON twin per record
  dataset.json            # Full resolved dataset with meta.datasetHash
  records-index.json      # Compact record index for crawlers and AI agents
  sources.csv             # Bibliography CSV export
  interval-trims.json     # Clamped interval disclosures (V22)
  llms.txt                # Plain-text summary for language models
  sitemap.xml             # Search engine sitemap
  assets/style.css        # Editorial archival stylesheet (light + dark mode, print styles)
  assets/app.js           # Zero-dependency vanilla ES module client
```

### Visual grammar

Every view shares DeepEpisteme's epistemic visual contract:

- **Documented**: solid stroke (`#15803d`), full weight.
- **Reported**: dashed stroke (`#1d4ed8`).
- **Inferred**: dotted stroke (`#b45309`).
- **Unsubstantiated**: faint sparse stroke (`#b91c1c`).

All per-record pages (`/e/<id>/`) and the Overview and Methodology pages work with JavaScript completely disabled. The Explore, Timeline, and Network views enhance cleanly in the browser with no external CDN requests.

## Customizing your site (`site.json`)

Place an optional `site.json` beside `deployment.ts`. Every field is strictly validated:

```json
{
  "title": "DeepAI",
  "subtitle": "An evidence-graded ledger of labs, researchers, compute deals, and model claims",
  "tagline": "Every claim linked to its source tier, date bounds, and preserved disputes.",
  "intro": "Built with DeepEpisteme. Filter by basis to separate system cards from press reports and leaks.",
  "origin": "https://deepai.example.org",
  "repoUrl": "https://github.com/your-org/deepai",
  "license": "CC-BY-4.0",
  "accent": "#1d4ed8",
  "accentDark": "#60a5fa",
  "defaultTheme": "system",
  "nav": [
    { "label": "GitHub", "href": "https://github.com/your-org/deepai" }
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
