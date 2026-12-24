# Getting Started

This guide takes you from a blank folder to a validated knowledge ledger and a live static website in under 10 minutes.

## Requirements

- Node.js 20 or newer.
- A terminal and a text editor.

## 1. Scaffold a new deployment

Use `deepepisteme init` to generate a ready-to-run project directory. Choose the template closest to your subject:

| Template | Best for | Atlas layer |
|---|---|---|
| `minimal` | Any custom ledger (research claims, court cases, product history) | Off (`atlas: { include: false }`) |
| `ai` | AI labs, researchers, model releases, compute deals, benchmarks | On, tailored vocabulary + custom kinds |
| `finance` | Banks, funds, filings, board interlocks, historical finance | On, `1850-2100` year window + `filing` kind |
| `country` | Political, institutional, and corporate power maps | On, full geographic and gazette setup |

```bash
npx deepepisteme init my-ledger --template ai --name "My AI Ledger"
cd my-ledger
npm install
```

This creates:

```text
my-ledger/
  deployment.ts                # Your domain configuration, vocabulary, and custom kinds
  site.json                    # Your website title, accent color, license, and links
  data/                        # One YAML file per record kind
    sources.yaml
    contrib/                   # Candidate outbox for research proposals
    ...
  AGENTS.md                    # Epistemic invariants for coding and research agents
  agents/                      # Tailored researcher, editor, auditor, site-builder blueprints
  package.json                 # Ready-to-run npm scripts
  .github/workflows/deploy.yml # Fail-closed CI and static build workflow
  README.md
```

## 2. Validate your corpus

Run the compiler gate:

```bash
npm run check
```

DeepEpisteme parses every YAML file against strict schemas, resolves every fuzzy date interval, derives every record's epistemic basis, and runs the full rule register.

- Exit code `0`: No errors. Warnings (such as stale `ongoing` records) are printed and never silently dropped.
- Exit code `1`: One or more epistemic errors were found. Each error names the rule ID (for example `V12`, `V18`, `V25`, `V33`), the exact record, and what to fix.

## 3. Build data artifacts

Generate machine-readable outputs:

```bash
npm run build
```

If validation fails, `build` exits `1` and writes nothing. When clean, it writes into `dist/`:

- `dataset.json`: Full resolved corpus with `meta.datasetHash` (a deterministic SHA-256 fingerprint).
- `sources.csv`: Clean RFC 4180 bibliography export.
- `interval-trims.json`: Every record whose date envelope was clamped against the cutoff (`V22`).
- `llms.txt`: Compact plain-text summary for AI agents and search crawlers.

## 4. Build and preview your website

Generate the complete zero-dependency static website:

```bash
npm run site
```

Then preview it locally, with the built-in human verification desk enabled at `/_desk`:

```bash
npm run serve
```

Open the printed localhost URL in your browser. You immediately get:

- **Overview**: Basis breakdown bar, record-kind directory, preserved contradictions, and dataset hash.
- **Explore**: Instant full-text search, multi-facet filters (kind, basis, confidence, verification), and a slide-over Inspector.
- **Timeline**: Interactive Chronicle plotting certainty cores and uncertainty envelopes across time.
- **Network**: Interactive relationship graph styled with DeepEpisteme's basis line grammar (solid for documented, dashed for reported, dotted for inferred, faint for unsubstantiated).
- **Per-record archival pages (`/e/<id>/`)**: Zero-JS HTML pages with full source citations and machine-readable JSON twins (`/e/<id>.json`).
- **Methodology**: Auto-generated contract listing your active rules, time window, and `datasetHash`.
- **Verification Desk (`/_desk`)**: Keyboard-driven human source-check queue that writes `V33`-compliant reviews directly into your YAML files via the single-region splicer.

## 5. Publish anywhere

The output of `npm run site` (default `dist-site/`) is plain static HTML, CSS, JS, JSON, and CSV with zero server runtime required. Deploy it directly to:

- **GitHub Pages**: Push your repository; `.github/workflows/deploy.yml` runs `check` and `site` on every push.
- **Cloudflare Pages**: Set build command to `npm run site` and output directory to `dist-site`.
- **Netlify / Vercel / static object storage**: Point at `dist-site`.

## Next steps

- Read the [Deployment Guide](deployment-guide.md) to customize vocabularies, add your own record kinds, and manage dated exceptions.
- Read [The Claim Envelope](envelope.md) before authoring records.
- Read the [Operations Guide](ops-guide.md) to pre-check cited URLs and run human verification passes.
