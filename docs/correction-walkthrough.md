# Five-minute correction walkthrough (Ruritania)

This walkthrough runs one correction end to end on a disposable copy of the fictional Ruritania deployment. It never edits `examples/ruritania`, never calls a remote service, and never writes to a database.

## Run it

From the repository root, with dependencies installed:

```bash
npx tsx test/experiment-correction.ts --keep /tmp/ruritania-correction
```

Omit `--keep` to run against a temporary directory that is cleaned up automatically. The command prints one JSON summary to stdout and exits `0` when all workflow assertions pass.

The disposable directory contains:

- `deployment/`: copied Ruritania deployment with `data/contrib/correction-sources.yaml`, updated `data/relationships.yaml`, `data/sources.yaml`, and `ledger/corrections.jsonl`.
- `release/v1/2026.05/`: Release A (before the correction).
- `release/v1/2026.06/`: Release B (after the correction).
- `site-a/` and `site-b/`: static zero-JS HTML sites with `/e/<slug>/index.html` and `/e/<slug>.json`.
- `broken-chain-release/`: negative-control copy whose `corrections.jsonl` has a broken `prev_hash` to verify current gap behavior.

## What happens, step by step

1. **Save Release A (`2026.05`).** Checks the baseline corpus (`0` errors, `2` existing V22 warnings), builds `site-a/`, runs `deepepisteme release-tree` to write `release/v1/2026.05/`, and verifies the tree offline with both `verifyReleaseTree` and `deepepisteme release-verify`. The target record is `relationship:rel-varn-appoints-tell`:
   - Claim: `"Varn appointed Tell deputy minister of infrastructure."`
   - Standing: `confidence: B`, derived `basis: reported`, `verification: unflagged`, source `herald-ruritania-2024-03-10` (Tier 3).
   - Cached agent read: an MCP handler (`createMcpHandler`) caches `corpus_summary`, `record_get`, and `graph_paths` (1 unfiltered appointment path, 0 paths under `basisFloor: 'documented'`).

2. **Submit candidate sources and check intake boundaries.**
   - MCP `propose_candidate` refuses a record carrying `verification: 'verified'`.
   - Four candidate sources go only into `data/contrib/correction-sources.yaml`: `gazette-2022-decree-19` (Tier 1), `valley-observer-2026-05-27` (Tier 4), `blog-rumor-2026-05-25` (Tier 5), and `valley-press-clipping-2024-01-19` (Tier 4, unrelated).
   - Signed Ed25519 Agora intake (`createAgoraIntakeHandler`, `mode: 'beta'`) rejects an unsourced agent submission with `AGENT_SOURCE_REQUIRED`, then accepts an evidence-backed signed submission and verifies its intake ledger.

3. **Review four challenges against `relationship:rel-varn-appoints-tell`.**
   - **Dated withdrawal (negative control):** `prop-withdraw-2026-001` cites `blog-rumor-2026-05-25` and transitions `submitted -> open -> withdrawn`. Reopening (`withdrawn -> accepted`) throws. Its source is never promoted.
   - **Unrelated clipping (negative control):** `prop-unrelated-2026-002` cites `valley-press-clipping-2024-01-19` (Rivertown municipal bridge resurfacing). Reviewer `reviewer-1` rejects it (`submitted -> open -> rejected`) and appends `corr-2026-001` (`outcome: rejected`) to `ledger/corrections.jsonl`. Its source is never promoted.
   - **Weaker or equal disagreement (preserved dispute):** `classifySourceConflict` returns `'dispute'` for `(3, 4)`, `(3, 3)`, `(1, 3)`, and `(1, 1)`, and `'supersede'` only for `(3, 1)`. `prop-dispute-2026-003` (Tier 4) checks self-review refusal (`contributor-d` cannot decide it), hold-window gating (trust level 0 blocked at +3h with `HOLD_WINDOW_ACTIVE`, allowed at +25h), transitions `submitted -> open -> disputed`, applies strictly through `applyProposalToYaml` (`engine.splicer`), preserves the original claim, sets `verification: disputed`, and appends `corr-2026-002` (`outcome: dispute-recorded`).
   - **Stronger-source correction (accepted):** `prop-supersede-2026-004` (Tier 1 Gazette Decree 19/2022) checks self-review refusal (`contributor-c` cannot decide it), stale-edit refusal (wrong `old` value returns `{ ok: false, stale: true }`), transitions `submitted -> open -> accepted -> applied`, verifies terminal state lock (`applied -> open` throws), and applies strictly through `applyProposalToYaml` (`engine.splicer`). It updates `description`, adds `subtype: acting-appointment`, `start: 2022-03-22`, `evidence`, and `review`, upgrades `confidence: A` (derived `basis: documented`), retains `herald-ruritania-2024-03-10` and the open Tier 4 dispute, and appends `corr-2026-003` (`outcome: applied`).

4. **Check cached, reloaded, and fresh agent reads.**
   - Before `corpus_reload`, the existing MCP handler still returns Release A's hash, old description, `basis: reported`, and `0` documented paths.
   - After `corpus_reload`, the hash changes, `record_get` returns the corrected record (`basis: documented`, `verification: disputed`), and `graph_paths` with `basisFloor: 'documented'` returns `1` path.
   - A fresh MCP handler returns the same Release B hash and corrected record.

5. **Publish Release B (`2026.06`) and verify both trees offline.**
   - Both `release/v1/2026.05/` and `release/v1/2026.06/` pass `verifyReleaseTree` and `deepepisteme release-verify`.
   - `release/v1/2026.05/relationships/rel-varn-appoints-tell.json` keeps its exact Release A bytes and SHA-256.
   - `release/v1/2026.06/changes.jsonl` lists exactly three entries: `relationship/rel-varn-appoints-tell` (`changed`), `source/gazette-2022-decree-19` (`added`), and `source/valley-observer-2026-05-27` (`added`).
   - `release/v1/2026.06/bulk/evidence-graph.jsonl.gz` holds `decision` nodes `corr-2026-001` through `corr-2026-003` and their `decided` edges.
   - `release/v1/latest.json` points to `2026.06`, and `release/releases.json` lists both `2026.06` and `2026.05`.

## Dependent claims (no silent cascade)

Every audited dependent or unrelated record keeps the exact same canonical hash in Release B (`unchangedBytes: true` for all 16 non-target records). Non-claim kinds (`question`, `hypothesis`, `verification`) are omitted from the default `release-tree` export and checked via `bulk/dataset.json.gz`.

| Record | Classification | Why |
| --- | --- | --- |
| `relationship/rel-varn-appoints-tell` | corrected | Direct target updated to Tier 1 Decree 19/2022 acting appointment effective `2022-03-22`; open Tier 4 dispute kept. |
| `position/pos-tell-deputy-2022` | needs-review | Cites Herald Tier 3 with `start: 2022-03-15` and `acting: false`; conflicts with Decree 19/2022. Not silently edited. |
| `vacancy/vac-infra-deputy-2024` | needs-review | Cites Herald Tier 3 for the 2024 deputy vacancy window tied to Marco Tell. |
| `event/ev-cabinet-reshuffle-2024` | needs-review | Lists `elena-varn` and `marco-tell` as actors and cites Herald Tier 3. |
| `question/q-varn-reshuffle-reason` | needs-review | References `marco-tell` deputy role on `2024-03-10` using Herald Tier 3. |
| `person/marco-tell` | needs-review | Tagline and summary say deputy minister from 2022 without noting acting status. |
| `hypothesis/h-concession-shuffle` and 10 other audited records | unchanged | Independent records (including Decree 44/2022 and Decree 11/2024 records and unrelated claims). |

## Observed integration gaps

The script records eight reproducible gaps in the current codebase (no core engine files were modified for this walkthrough):

1. `applyProposalToYaml` (`src/agora/governance.ts`) rejects `old: null` for an absent field (`stale`), while `FieldChangeSchema` (`src/agora/register.ts`) rejects a JSON-serialized entry where `old: undefined` was stripped by `JSON.stringify` (`expected nonoptional`). Callers adding optional fields must pass `old: undefined` to the splicer and write `old: null` to `corrections.jsonl`.
2. `buildReleaseTree` (`src/publish/publish.ts`) reads `line.decided` when building `corrections.lines`, whereas `CorrectionRegisterLineSchema` writes `date`, so `decided` is omitted.
3. `buildReleaseTree` (`src/publish/publish.ts`) emits `corrections.lines[i].url` as `.../v1/<release>/corrections/<id>.json`, but only `corrections.jsonl` is written into the release tree.
4. `buildSite` and `writeRecordPages` (`src/site/build.ts`, `src/site/records.ts`) do not load `ledger/corrections.jsonl` or call `buildCorrectionsIndex`. Static record pages display `Preserved disputes` and `Review`, not correction register entries.
5. `release-tree` (`src/cli.ts`) and `verifyReleaseTree` (`src/publish/verify.ts`) verify `corrections.jsonl` SHA-256 and line count, but never call `verifyRegisterChain`. A corrupted `prev_hash` in `ledger/corrections.jsonl` still passes both commands (reproduced in `broken-chain-release/`).
6. `RegisterOutcome` (`src/agora/register.ts`) has no `withdrawn` outcome (`applied | rejected | dispute-recorded | dispute-resolved | removed`).
7. `src/mcp/server.ts` has no tool exposing `ledger/corrections.jsonl` history to agents.
8. Promotion from `data/contrib/`, review checks, applying proposals, ledger appends, and dependent-claim triage remain scripted or manual steps rather than CLI subcommands.
