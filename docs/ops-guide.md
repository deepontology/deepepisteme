# Operations Guide

Validation catches malformed or unsourced claims inside your YAML files. The operational harness (`deepepisteme/ops` and the CLI commands below) handles day-to-day verification, change auditing, and continuous integration.

## CLI command reference

| Command | Purpose |
|---|---|
| `deepepisteme init <dir> [--template minimal\|country\|ai\|finance] [--name "..."]` | Scaffold a new runnable deployment directory. |
| `deepepisteme check <dir>` | Run `parse -> resolve -> validate` and exit 0 (clean), 1 (errors), or 2 (usage/missing deployment). |
| `deepepisteme build <dir> [--out <outDir>]` | Validate fail-closed and emit `dataset.json`, `sources.csv`, `interval-trims.json`, and `llms.txt`. |
| `deepepisteme site <dir> [--out <outDir>]` | Validate fail-closed and emit the full static website plus zero-JS per-record archival pages. |
| `deepepisteme serve <dir> [--port 4173] [--desk] [--calibrate] [--cal-dir <calDir>]` | Build the site and serve it on `127.0.0.1`, optionally mounting the local Verification Desk at `/_desk` or the blinded calibration desk with `--desk --calibrate`. |
| `deepepisteme calibrate prepare <dir> --alignments <file> [--sample 60] [--out <calDir>] [--seed <seed>]` | Stratify a scored alignment file (JSON array or JSONL) into a deterministic blind calibration sample (`sample-60.json`, default under `<dir>/calibration`). |
| `deepepisteme calibrate fit <dir> [--cal-dir <calDir>] [--preset strict\|balanced\|permissive]` | Fit threshold presets from human calibration labels, freeze `golden-60.jsonl` with its SHA-256 hash, and write `policy.json`. |
| `deepepisteme calibrate check <dir> --alignments <newFile> [--cal-dir <calDir>]` | Verify the frozen golden hash and regression-test new model predictions against the stored policy tolerances. Exits 0 (pass), 1 (regression or hash mismatch), or 2 (usage or missing files). |
| `deepepisteme precheck <dir> [--out <file.jsonl>] [--limit N] [--ids a,b]` | Check live source URLs, Wayback snapshots, and stored excerpt matches without an LLM. |
| `deepepisteme capture <dir> [--out <capturesDir>] [--ocr-en] [--ocr-lang <langs>] [--tables] [--vision-fallback] [--limit N] [--ids a,b] [--no-wayback]` | Fetch cited source URLs into a content-addressed local store and verify quote spans against stored captures. |
| `deepepisteme slots <dir> <kind:id> [--format json\|text]` | Decompose a single record into deterministic atomic claim slots. |
| `deepepisteme align <dir> --run <name> --captures <capturesDir> [--out <file>] [--adapter <gemini\|jev\|local>] [--policy <file.json>] [--dry-run] [--limit N] [--ids a,b]` | Run opt-in two-stage claim-source alignment against a Capture Store. |
| `deepepisteme perturb generate\|run ...` | Generate and run synthetic perturbation benchmark suites against decision adapters. |
| `deepepisteme release-tree <dir> [--release YYYY.MM] [--kinds a,b] [--out <treeDir>] [--force]` | Build an immutable citable file-tier release tree (`deepepisteme.api/1.0`) with `SHA256SUMS` and `CITATION.cff`. |
| `deepepisteme release-verify <treeDir\|releaseRoot>` | Offline-verify every hash, checksum, and resolution rule in a built release tree. |
| `deepepisteme agora discover\|propose ...` | Discover an Agent-Accessible Agora manifest or submit an Ed25519-signed proposal. |
| `deepepisteme diff <before.json> <after.json>` | Print a canonical structural diff between two `dataset.json` artifacts. |

## 1. Source pre-checking (`precheck`)

Before a human spends time reviewing claims, `precheck` checks whether your cited URLs are still reachable and whether stored `excerpt` strings appear on the live page or in a Wayback Machine snapshot.

```bash
npx deepepisteme precheck my-ledger --out precheck.jsonl
```

How it behaves:

- Fetches politely at 1 request per second per host with a clear user agent and at most 2 retries on network errors.
- Classifies every URL as `alive`, `redirected`, `dead`, `blocked`, or `timeout`.
- Queries the Wayback availability API for a snapshot when needed.
- Folds page HTML using the engine's `normalise` function (case, Latin diacritics, Arabic letter forms, whitespace) and classifies each excerpt as `found-live`, `found-snapshot`, `not-found`, `unreadable`, or `no-excerpt`.
- `"not-found"` is a flag for a human reviewer, never an automatic rejection, because excerpts may be translations or paraphrases.

You can also call `precheckSources` programmatically from `deepepisteme/ops` with a custom `userAgent`, custom `delayMs`, or an injected `fetchImpl` in tests.

## 2. Content-addressed source capture (`capture`)

`capture` fetches every cited source URL once, stores the raw bytes and extracted text under a SHA-256 content address, and records exact byte and line offsets for later span verification:

```bash
npx deepepisteme capture my-ledger --out captures
```

Directory layout under `<capturesDir>` (default `<deployment-dir>/captures`):

```text
captures/<sha256>/
  raw.<ext>      original response bytes (html, pdf, png, ...)
  text.txt       extracted UTF-8 text
  offsets.json   schemaVersion, sha256, byteLength, lineCount, pages, lines, blocks, bboxes
  meta.json      schemaVersion, sha256, URLs, status, extractor, quality, OCR/table metadata
  tables.json    optional extracted table rows (written when tables are extracted)
```

- **Keep captures out of Git**: `captures/` MUST be listed in your deployment's `.gitignore`. The store is a local cache keyed by content hash; only SHA-256 hashes and verified quote spans belong in Git.
- **Reuse and deduplication**: a URL fetched within `cacheTtlMs` (24 hours by default) returns `status: 'cached'` without a network request. Re-fetched identical bytes return `status: 'deduplicated'` without rewriting `meta.json`.
- **HTML extractor**: strips `script`, `style`, `noscript`, `svg`, comments, `nav`, `aside`, and top-level `header`/`footer`, keeps `main`/`article` headings and paragraphs, decodes entities, and computes `boilerplateRatio` and `unreadableRatio`. Offsets are exact UTF-8 byte offsets and 1-based line numbers, including around multi-byte characters.
- **Text-layer PDF extractor**: uses local `pdftotext` when present, with a minimal built-in `pdf-basic` fallback that also reads `FlateDecode` streams.
- **Optional multilingual OCR**: disabled by default. Pass `--ocr-en` or `--ocr-lang <langs>` (for example `--ocr-lang ara+fra`) or `ocr: { enabled: true, lang: 'fra' }` to run local `tesseract` (default `--psm 4`). Language packs are limited to three-letter codes joined by `+` (`/^[a-z]{3}(\+[a-z]{3})*$/`); invalid values such as flags, shell metacharacters or uppercase codes are rejected before any fetch, and `--ocr-en` cannot be combined with a non-`eng` `--ocr-lang`. Scanned PDFs are rasterized page by page with local `pdftoppm` before OCR. Each OCR line records a bounding box (`page`, `line`, `x`, `y`, `width`, `height`, `confidence`, optional `direction` and `column`) in `offsets.json` under both `bboxes` and `lines[].bbox`, and `meta.json` records `ocrLang`, `readingDirection`, `columnCount`, and `columnDetectionConfidence`. Reading order follows the detected direction: RTL pages read the right column first (`column: 1`) then the left column (`column: 2`), LTR pages read the left column first then the right column, and full-width headers and footers stay at the top and bottom. Lines with no strong script signal inherit the page direction. Multi-page OCR offsets and weighted mean confidence are recorded.
- **Hard quality floor**: `unreadableRatio > 0.05`, empty extracted text, or `ocrMeanConfidence < 80` yields `qualityFloorPassed: false` with `flag: 'low-quality-text'`, and the result status is `unreadable`. Requesting OCR when `tesseract` or its traineddata is missing yields `flag: 'ocr-unavailable'`; other OCR subprocess failures (for example an unreadable image or a rasterizer that renders no pages) yield `flag: 'extractor-error'`. Downstream alignment MUST treat these failures as `unreadable`, never as `not-stated`.
- **Optional vision fallback**: opt in programmatically by passing a `visionFallback` adapter to `captureSource` or `captureSources`. The adapter is called only for pages that fail the hard quality floor: pages whose OCR already passes are never sent to it, and OCR that is unavailable never triggers it. Recovered pages are tagged with `meta.visionFallback` provenance (`used`, `modelId`, optional `promptHash`, recovered `pages`, original OCR confidence) and switch `extractor` to `tesseract+vision`. Vision output still faces the hard quality floor: empty or garbled recovery remains `unreadable` with `low-quality-text`, and a throwing adapter leaves the capture unreadable with `error` populated. Passing `--vision-fallback` on the CLI exits 2 because the adapter must be injected programmatically.
- **Structured table extraction**: pass `--tables` or `extractTables: true` to write `tables.json` inside the content-addressed capture directory and set `meta.tableCount`. Tables are detected from HTML `<table>` markup (`<thead>` headers, `<tbody>` rows, optional `data-row-count`), pipe-delimited, tab-delimited, or multi-space aligned text, and OCR TSV column geometry. Each table carries `tableId`, optional `page`, `headers`, `rows`, `expectedRowCount`, and `rowCountMatches`; each 0-based row carries its `cells`, exact UTF-8 `startByte`/`endByte`, and `lineRange` so row values verify directly with `verifySpanInCapture`. Text markers such as `Total rows: 3` or `Expected rows: 5` set `expectedRowCount` and flag count mismatches via `rowCountMatches: false`.
- **Politeness and Wayback fallback**: reuses the `precheck` guarantees: `deepepisteme-capture` User-Agent, per-host throttling (1 request per second by default), body size cap (`maxBodyBytes`, 16 MiB by default), request timeout, retries on transient network errors, no retry on timeouts, `blocked` on 401/403/429, and Wayback availability lookup when a live URL is dead, 404, or 5xx. Snapshot captures keep `requestedUrl` as the original URL and record `waybackSnapshotUrl`; disable with `--no-wayback` or `waybackApi: null`.
- **Span verification**: `verifySpanInCapture(storeDir, sha256, quote, locator?)` checks a quote against stored text, optionally narrowed by `page`, `startLine`/`endLine`, `startByte`/`endByte`, or `normalizeWhitespace`. It returns `matched`, `mismatch`, `unreadable`, `missing-capture`, or `invalid-input` (including path-traversal hashes), with exact byte offsets, line numbers, page range, and the matched original text. A capture that failed the quality floor always reports `unreadable`, never `mismatch`.
- **CLI output**: writes one JSONL summary line per source to stdout with `id`, `url`, `status`, `sha256`, `dir`, `httpStatus`, `finalUrl`, `waybackSnapshotUrl`, `extractor`, `quality`, `tableCount` when tables were extracted, `reused`, `wrote`, and `error`/`flag` when present. Exits 0 when the run completes and 2 on usage or deployment load errors, including invalid `--ocr-lang` packs, `--ocr-en` combined with a non-`eng` `--ocr-lang`, and `--vision-fallback` without a programmatic adapter.

## 3. Human verification desk (`serve --desk`)

Under rule `V33`, a record may carry `verification: verified` only when it has a review with `actor: human` and `method: source-check`. An automated script or AI agent cannot mark a record verified.

Start the local site and verification desk together:

```bash
npx deepepisteme serve my-ledger --desk --port 4173
```

Open `http://127.0.0.1:4173/_desk` in your browser. The desk binds to `127.0.0.1` only.

- **Risk-ordered queue**: Unreviewed, `unsubstantiated`, `inferred`, and `needs-primary-source` records surface first across all claim-bearing kinds (including your custom `extraKinds`).
- **Verdict keys**:
  - `1` Source says it: sets `verification: verified` and writes a `V33`-compliant human `source-check` review.
  - `2` Source says part of it: writes a human review with a required note.
  - `3` Source does not say it: sets `verification: needs-primary-source` and writes a human review with a required note.
  - `4` Source cannot be read: leaves the record untouched and moves on.
  - `5` Contested: appends a structured entry to `disputes[]` and sets `verification: disputed`.
  - `6` Source contradicts it: requires a note, sets `verification: disputed`, writes a human `source-check` review whose note is prefixed `contradicted: `, and leaves `disputes[]` untouched.
  - `s` Skip: skips without writing.
- **Calibration label mapping**: the same keys map to the calibration label vocabulary: `1` supported, `2` partly, `3` not-stated, `4` unreadable, `5` contested, `6` contradicted, `s` skipped.
- **Minimal YAML diffs**: Every write goes through `engine.splicer.applyEdit`. Only the target record's byte range changes; surrounding formatting, comments, and line endings stay intact.
- **Session timing**: Idle time above 5 minutes on a packet is capped at 300 seconds (`MAX_IDLE_SECONDS`), and finished sessions can be appended to a `sessions.tsv` log via `appendDeskSession`.

## 4. Blinded 60-record calibration workflow (`serve --desk --calibrate`)

Adopters should not guess abstract probability thresholds. The calibration workflow gives each deployment a short ritual inside the local Verification Desk that fits routing thresholds to its own evidentiary house standard, then freezes the human labels so future model swaps or upgrades can be regression-tested in seconds.

1. **Prepare a stratified sample (agent orchestrated)**:
   ```bash
   npx deepepisteme calibrate prepare my-ledger --alignments alignments.jsonl --sample 60 --out calibration --seed house-v1
   ```
   The alignments file carries the `DecisionAdapter` outputs for a candidate pool (JSON array or JSONL). Selection is deterministic from the seed and stratified by bucket: for 60 cards, 15 `high-accept`, 15 `high-reject`, 10 `disagreement`, and 20 `ambiguous` (with deterministic spillover from leftover candidates if a bucket is short). The written `calibration/sample-60.json` separates public `cards` (sample id, shuffled index, record key, source id, capture and dataset hashes, and slot spans/quotes only) from `hidden` scores (bucket, model ids/family, model verdict, probability, disagreement, rubric hash, evaluation timestamp). Cards are shuffled out of bucket order.
2. **Collect blinded human labels** at `/_desk`:
   ```bash
   npx deepepisteme serve my-ledger --desk --calibrate --cal-dir calibration
   ```
   The page renders only the blinded card: record key, claim, captured slot quotes, and cited source metadata. It never includes model probabilities, verdicts, buckets, disagreements, rubric hashes, derived basis, verification state, confidence, or review data, and loads zero external framework scripts. The human reviewer uses keys `1` to `6` and `s` (or the on-page buttons), watches the progress counter (`completed / 60`), and may pause and resume across multiple short sittings: each label is appended to `calibration/labels.jsonl` with `blinded: true`, and reloading reconstructs the latest label per card while a skip keeps the card pending. Calibration mode never writes canonical `data/*.yaml`; `GET /_desk/api/queue`, `POST /_desk/api/verdict`, and `POST /_desk/api/session` return HTTP 409 while `--calibrate` is active.
3. **Fit thresholds and freeze the golden set (agent orchestrated)**:
   ```bash
   npx deepepisteme calibrate fit my-ledger --cal-dir calibration --preset balanced
   ```
   `fit` evaluates human labels against stored model predictions with a 5x5 confusion matrix, per-class precision and recall, Cohen's kappa reused from `src/studies/aggregate.ts`, and a Wilson interval for supported precision. It grid-searches `autoAccept` and `autoReject` thresholds with `routeDisagreementsToDesk: true` and emits three trade-off presets (`strict`, `balanced`, `permissive`) while writing the chosen preset, thresholds, model ids, metrics, and all presets to `calibration/policy.json`. Human labels (and only labels: no model predictions, probabilities, or buckets) are sorted by sample id, written to `calibration/golden-60.jsonl`, and SHA-256 hashed into `policy.goldenHash`. Contested labels are counted separately and skipped cards stay out of the frozen set.
4. **Regression-check new models (agent orchestrated)**:
   ```bash
   npx deepepisteme calibrate check my-ledger --alignments new-alignments.jsonl --cal-dir calibration
   ```
   `check` verifies the golden file byte hash, matches candidate alignments to frozen cards, and compares false-accept rate, kappa, and supported precision against the stored baseline tolerances (`maxFalseAcceptRateIncrease` 0.02, `maxKappaDrop` 0.05, `maxSupportedPrecisionDrop` 0.05 by default). It exits 0 on pass, 1 on regression or hash mismatch (including missing golden predictions unless `allowMissing`), and 2 on usage errors or missing files.

**Separation of duties**: the human reviewer only reviews blinded cards in `/_desk`; coding and research agents orchestrate `calibrate prepare`, `calibrate fit`, and `calibrate check` and must never sign or fabricate human labels. Calibration mode keeps canonical YAML off limits to the desk, and `golden-60.jsonl` freezes the human labels under SHA-256 so a model change cannot silently rewrite the baseline.

Files under `<calDir>` (default `<dir>/calibration`): `sample-60.json`, `labels.jsonl`, `golden-60.jsonl`, and `policy.json`.

## 5. Canonical dataset diff (`diff`)

When refactoring a deployment or upgrading `deepepisteme`, compare the canonical projections of two builds to prove nothing shifted unintentionally:

```bash
npx deepepisteme diff before/dataset.json after/dataset.json
```

`diff` ignores `meta.generated` timestamps, groups every added, removed, or changed value by field path, and exits cleanly so you can inspect exact structural deltas before opening a pull request.

## 6. Programmatic operational helpers

Import directly from `deepepisteme/ops` in your own scripts:

- `loadDeployment(dir)` and `readExceptionRegister(dir)`
- `canonicalDiff(before, after, opts?)` and `formatCanonicalDiff(report)`
- `precheckSources(sources, opts?)`, `precheckSource(...)`, `foldPageText`, `decodeEntities`
- `captureSources(sources, opts?)`, `captureSource(source, opts?)`, `verifySpanInCapture(storeDir, sha256, quote, locator?)`, `extractHtml`, `extractPdfBasic`, `parseTesseractTsv`, `parseTesseractTsvDetailed`, `validateOcrLang`, `parseOcrLangPacks`, `detectTextDirection`, `classifyExecError`, `extractTablesFromText`, `extractTablesFromHtml`, `extractTablesFromTsv`, `evaluateQuality`, `computeUnreadableRatio`, `mapByteSpanToLocation`, `sha256Hex`
- `buildDeskQueue`, `buildDeskPacket`, `applyDeskVerdict` (keys `1` to `6` and `s`), `verdictSeconds`, `median`, `appendDeskSession`
- Calibration helpers: `calibrationItemKey`, `parseAlignmentInput`, `readAlignmentFile`, `recordProbability`, `classifyCalibrationBucket`, `prepareCalibrationSample`, `loadCalibrationSample`, `buildBlindedCardView`, `recordCalibrationLabel`, `loadCalibrationLabels`, `latestLabelsBySampleId`, `pendingCalibrationCards`, `wilsonInterval`, `routeWithPolicy`, `fitCalibrationPolicy`, `verifyGoldenSetHash`, `evaluateGoldenRegression`, plus the constants `ALIGNMENT_CLASSES`, `CALIBRATION_VERDICT_KEYS`, `VERDICT_KEY_TO_LABEL`, and `CALIBRATION_BUCKETS`
- `initDeployment(targetDir, opts?)`
