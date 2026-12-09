# Agent-Ready Deployment Guide

This guide is written for AI coding agents (and the humans supervising them) working on a DeepEpisteme deployment. Follow these rules verbatim so automated research, scaffolding, and editing never violate the ledger's epistemic contract.

## Core invariants (never violate)

1. **Never fabricate `verification: verified`.** Rule `V33` requires `review.actor: human` and `review.method: source-check`. An agent may write `verification: unflagged` (the default) or `verification: needs-primary-source`, and may sign a review with `actor: agent`, never `actor: human`.
2. **Never invent sources, URLs, or quotes.** Every `sources[]` entry must exist in `data/sources.yaml` with an `http(s)` URL that was actually fetched or read. Archive links on `web.archive.org` must be full 14-digit timestamped snapshots (`V29`), never year-only lookups.
3. **Never silently overwrite a contradiction.** If two sources disagree on a date, role, or fact, keep the stronger-sourced reading and record the competing claim in `disputes[]` with `held_by` and `source`.
4. **Never author `basis` to bypass a weak grade.** Let the engine derive `basis` from `confidence` and `verification`. An explicit `basis` stronger than the grade implies is an override (`V27`) and fails unless it carries a review, `reasoning`, `falsifiable_by`, a source, and `basis_override_reason`.
5. **Respect date precision (`V21`) and the 90-day `ongoing` window.** Do not invent a day when the source gives a month or year. Use `YYYY`, `YYYY-MM`, `~YYYY`, `<=YYYY`, `>=YYYY`, `?`, `ongoing`, or `verified:YYYY-MM-DD`. For current positions or ties whose latest source is older than 90 days before `time.cutoff`, use `end: "verified:YYYY-MM-DD"` instead of `ongoing` to avoid `V22` downgrade warnings.
6. **Use strict schemas (`V19`, `V28`).** Undeclared keys fail the build. Check [Record Schemas Reference](schemas-reference.md) and `deployment.ts` before adding any field.
7. **Edit existing YAML through `engine.splicer` when updating single records.** Do not reformat whole YAML files when touching one record; small diffs keep human review honest.

## Fast workflow for an agent building a new deployment

1. **Scaffold first**:
   ```bash
   npx deepepisteme init <dir> --template <minimal|country|ai|finance> --name "<Name>"
   ```
   `init` generates `AGENTS.md` at the project root, a `data/contrib/` candidate outbox, and four tailored subagent role blueprints under `agents/` (`researcher.md`, `editor.md`, `auditor.md`, `site-builder.md`).

## Recommended subagent roles

Whenever you orchestrate subagents (or split work into clean passes) on a DeepEpisteme deployment, use the four-role separation of powers in [docs/agents/README.md](agents/README.md):

1. **Researcher** ([agents/researcher.md](agents/researcher.md)): finds primary and secondary sources, grades them honestly, and writes **candidate records only to `data/contrib/`** (never edits canonical `data/*.yaml`).
2. **Editor** ([agents/editor.md](agents/editor.md)): promotes vetted candidates into `data/*.yaml` via `engine.splicer` and resolves validator failures honestly without weakening rules.
3. **Auditor** ([agents/auditor.md](agents/auditor.md)): read-only pass that runs `check`, `precheck`, and `diff`, checks archive timestamps and source origin diversity, and prepares a risk-ranked queue for human verification.
4. **Site Builder** ([agents/site-builder.md](agents/site-builder.md)): configures `site.json`, runs `site` and `serve`, and preserves every epistemic UI guarantee (basis distinction, uncertainty envelopes, disputes, `/e/<id>` JSON twins, and `meta.datasetHash`).

Read [agents/README.md](agents/README.md) for instructions on wiring these files into OpenCode (`.opencode/agents/`), Claude Code (`.claude/agents/`), or any other agent harness.

### Step-by-step build sequence

1. **Inspect `deployment.ts`** before editing `data/*.yaml`:
   - Check `sourceLanguages`, `defaultSourceLanguage`, `translatedLocales`.
   - Check `vocabulary` (`layers`, `institutionTypes`, `relationshipTypes`, `edgeDirection`) and `taxonomies` (`eventCategories`, `contractKinds`, etc.).
   - Check `moneyYearRange` and `time` (`floor`, `cutoff`).
   - Check any custom `extraKinds` and whether they set `bearsClaims: true`, `requiresSources: true`, and `dated`.
3. **Populate `data/sources.yaml` first**, assigning honest tiers:
   - Tier `1`: Primary official records (filings, decrees, peer-reviewed papers, official system cards, court dockets).
   - Tier `2`: Institutional research, audited registries, standards bodies.
   - Tier `3`: Established journalism and trade press.
   - Tier `4`: Regional press, company blog posts, secondary profiles.
   - Tier `5`: Leaks, social posts, unverified leads.
4. **Populate claim files** (`institutions.yaml`, `people.yaml`, `positions.yaml`, `relationships.yaml`, `events.yaml`, `hypotheses.yaml`, and any custom kind YAML files):
   - Grade `A` requires at least one tier-1 or tier-2 source (`V25`).
   - Grade `C` and `D` require `attributed_to` (`V20`).
   - Any `inferred` claim requires non-blank `reasoning` and `falsifiable_by` (`V18`).
   - Every `hypothesis` requires `reasoning` and `falsifiable_by`.
   - Directed relationships (`board`, `ownership`, `shareholder`, `prosecution`, `oversight`, `regulatory-authority`) must point in the ontology's direction (`V14`).
5. **Gate every change with the engine**:
   ```bash
   npx deepepisteme check <dir>
   npx deepepisteme build <dir> --out /tmp/check-build
   npx deepepisteme site <dir> --out /tmp/check-site
   ```
   A build is not done until `check` exits `0` and you have read every warning.
6. **Pre-check external URLs** before handing to a human reviewer:
   ```bash
   npx deepepisteme precheck <dir> --out /tmp/precheck.jsonl
   ```
7. **Hand off human verification**: Tell the human maintainer to run `npx deepepisteme serve <dir> --desk` and verify records at `/_desk`. Never simulate or fake human verification sessions.

## Key machine-readable files a deployment produces

When inspecting an existing DeepEpisteme site or build output, start with:

- `llms.txt`: Compact plain-text overview, counts, and dataset hash.
- `records-index.json`: Every record's `id`, `kind`, `title`, `basis`, `confidence`, `verification`, and permalink.
- `dataset.json`: Complete resolved corpus with intervals and derived `basis`.
- `e/<id>.json`: Single-record JSON twin with resolved cited sources.
