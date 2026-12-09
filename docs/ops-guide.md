# Operations Guide

Validation catches malformed or unsourced claims inside your YAML files. The operational harness (`deepepisteme/ops` and the CLI commands below) handles day-to-day verification, change auditing, and continuous integration.

## CLI command reference

| Command | Purpose |
|---|---|
| `deepepisteme init <dir> [--template minimal\|country\|ai\|finance] [--name "..."]` | Scaffold a new runnable deployment directory. |
| `deepepisteme check <dir>` | Run `parse -> resolve -> validate` and exit 0 (clean), 1 (errors), or 2 (usage/missing deployment). |
| `deepepisteme build <dir> [--out <outDir>]` | Validate fail-closed and emit `dataset.json`, `sources.csv`, `interval-trims.json`, and `llms.txt`. |
| `deepepisteme site <dir> [--out <outDir>]` | Validate fail-closed and emit the full static website plus zero-JS per-record archival pages. |
| `deepepisteme serve <dir> [--port 4173] [--desk]` | Build the site and serve it on `127.0.0.1`, optionally mounting the local Verification Desk at `/_desk`. |
| `deepepisteme precheck <dir> [--out <file.jsonl>] [--limit N] [--ids a,b]` | Check live source URLs, Wayback snapshots, and stored excerpt matches without an LLM. |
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

## 2. Human verification desk (`serve --desk`)

Under rule `V33`, a record may carry `verification: verified` only when it has a review with `actor: human` and `method: source-check`. An automated script or AI agent cannot mark a record verified.

Start the local site and verification desk together:

```bash
npx deepepisteme serve my-ledger --desk --port 4173
```

Open `http://127.0.0.1:4173/_desk` in your browser. The desk binds to `127.0.0.1` only.

- **Risk-ordered queue**: Unreviewed, `unsubstantiated`, `inferred`, and `needs-primary-source` records surface first across all claim-bearing kinds (including your custom `extraKinds`).
- **Five verdict keys**:
  - `1` Source says it: sets `verification: verified` and writes a `V33`-compliant human `source-check` review.
  - `2` Source says part of it: writes a human review with a required note.
  - `3` Source does not say it: sets `verification: needs-primary-source` and writes a human review with a required note.
  - `4` Source cannot be read: leaves the record untouched and moves on.
  - `5` Contested: appends a structured entry to `disputes[]` and sets `verification: disputed`.
  - `s` Skip: skips without writing.
- **Minimal YAML diffs**: Every write goes through `engine.splicer.applyEdit`. Only the target record's byte range changes; surrounding formatting, comments, and line endings stay intact.
- **Session timing**: Idle time above 5 minutes on a packet is capped at 300 seconds (`MAX_IDLE_SECONDS`), and finished sessions can be appended to a `sessions.tsv` log via `appendDeskSession`.

## 3. Canonical dataset diff (`diff`)

When refactoring a deployment or upgrading `deepepisteme`, compare the canonical projections of two builds to prove nothing shifted unintentionally:

```bash
npx deepepisteme diff before/dataset.json after/dataset.json
```

`diff` ignores `meta.generated` timestamps, groups every added, removed, or changed value by field path, and exits cleanly so you can inspect exact structural deltas before opening a pull request.

## 4. Programmatic operational helpers

Import directly from `deepepisteme/ops` in your own scripts:

- `loadDeployment(dir)` and `readExceptionRegister(dir)`
- `canonicalDiff(before, after, opts?)` and `formatCanonicalDiff(report)`
- `precheckSources(sources, opts?)`, `precheckSource(...)`, `foldPageText`, `decodeEntities`
- `buildDeskQueue`, `buildDeskPacket`, `applyDeskVerdict`, `verdictSeconds`, `median`, `appendDeskSession`
- `initDeployment(targetDir, opts?)`
