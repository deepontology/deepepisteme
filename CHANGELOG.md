# Changelog

All notable changes to DeepEpisteme are documented here. Published tags are immutable; npm releases carry SLSA v1 provenance from `.github/workflows/publish.yml`.

> **Status: pre-stabilization.** DeepEpisteme is a young, pre-stabilization project. APIs, CLI flags, schemas, and export formats may change between releases, and explicit compatibility or stability guarantees are not promised yet. Version `2.5.1` continues the existing `2.x` sequence rather than resetting to `0.x`.

## 2.5.1 (unreleased)

Unreleased patch on `main` after PR #93 (`5682291`) and PR #96 (`e7bafc4`). Delivers citation, export-validation, and JSON-LD relationship fixes that missed the `v2.5.0` tag, plus the offline Ruritania correction walkthrough.

### Fixed
- **Contested event citation validation (`V37`)**: `event.contested[].source` now resolves against parsed `source` records, closing the gap left in `2.5.0` where a dangling contested framing citation passed `check` and `export` (PR #93).
- **Fail-closed CLI `export`**: `deepepisteme export` now runs the full corpus `check` before writing files, creating directories, or writing stdout for every format. Validation errors exit `1` with findings on stderr and no output written; warnings route to stderr so machine-readable stdout stays clean; invalid options still exit `2` (PR #93).
- **JSON-LD relationship endpoints**: `exportJsonLd` now emits `de:from`, `de:to`, and `de:type` on relationship nodes, plus `de:fromEntity` and `de:toEntity` links to exported `@id` IRIs only when the referenced ID uniquely resolves to an entity kind (using the shared `isEntityKind` helper from `V37`). Missing and ambiguous endpoints keep raw strings without inferred entity links (PR #93).
- **Rust parity harness input alignment**: `test/rust-parity.ts` now includes claim records that carry evidence lineage without a `confidence`/`verification` pair, matching the engine's batch input (PR #93).

### Added
- **Offline evidence experiments**: `npm run test:evidence` (`test/experiment-origins.ts`, `test/experiment-paths.ts`, and `test/mcp.ts` cache/reload checks) and [docs/evidence-experiments.md](docs/evidence-experiments.md) (PR #93). These check policy behavior on constructed fixtures and do not measure model accuracy.
- **Offline Ruritania correction walkthrough**: `test/experiment-correction.ts` (wired into `npm run test:evidence` and `npm test`) and [docs/correction-walkthrough.md](docs/correction-walkthrough.md) (PR #96). Runs one correction end to end across two local releases on a disposable copy of `examples/ruritania` and records 9 expected-fail checks for known correction-flow gaps.

### Documentation and Packaging
- Added pre-stabilization stability notes to `README.md`, `CHANGELOG.md`, and `package.json` `description`.
- Added `CHANGELOG.md` to `package.json` `files` so the shipped npm tarball contains the file linked from `README.md`.
- Reconciled `ROADMAP.md`, `README.md`, `docs/interop-guide.md`, `docs/kg-integration.md`, `docs/architecture.md`, `docs/deployment-guide.md`, and `AGENTS.md` with the actual `2.5.0` vs `2.5.1` release boundary, package exports (`./interop`, `./mcp`), rule counts (`V36`, `V37`), MCP tool list, and nine Kani proof harnesses.
- Bumped npm, Cargo workspace, and Python client versions together to `2.5.1`.
- Strengthened `test/cli.ts` to assert `de:from`, `de:to`, `de:type`, `de:fromEntity`, and `de:toEntity` on `rel-varn-appoints-tell` in CLI JSON-LD output.

### Not included in 2.5.1
- SHACL contract export (`deepepisteme schema --format shacl`) remains experimental. External RDF/SHACL processor validation (distinct target classes, IRI/RDF-list encoding, and pySHACL conformance) is not part of this patch release.
- Nine known correction-flow gaps recorded as expected-fail checks in `test/experiment-correction.ts` are not patched in `2.5.1` (including `old: null` / `old: undefined` splicer and JSONL round-tripping, `corrections.lines` `decided` and URL fields, static site correction-history rendering, `verifyRegisterChain` during `release-verify`, `withdrawn` register outcome, MCP correction-history tool, and `site/build.ts` omitting `independentOrigins` from `datasetHash`).
- No dependency upgrades (`zod` remains pinned at `4.4.3`; npm audit reports GHSA-mrhx-c7xc-m3w5 affecting `<4.6.6`, tracked separately from this patch).

## 2.5.0 (2026-12-30)

Tag `v2.5.0` (`5a97183`, PR #92), published on npm as `latest` on 2026-12-30T17:41:55Z.

- Added `V36` kernel referential integrity (with Rust/WASM/N-API parity) for `sources[]` and `disputes[].source`, `V37` atlas structural entity references, and full 30-type `V14` endpoint typing (PR #88).
- Added bounded, time- and basis-aware `engine.graph(resolved)` traversal and MCP `graph_neighbors`, `graph_paths`, and `graph_subgraph` tools (PR #89).
- Added closure-scoped MCP caching (`corpus_reload`), progressive disclosure, search ranking/pagination, and `maxResponseChars` budgeting (PR #87).
- Added `deepepisteme schema --format ontology|shacl` and `docs/kg-integration.md` (PR #91).

**Known omissions in 2.5.0 (fixed in 2.5.1):** `2.5.0` does not validate `event.contested[].source`, does not run full corpus validation in `deepepisteme export`, and omits `de:from`, `de:to`, `de:type`, `de:fromEntity`, and `de:toEntity` on JSON-LD relationship nodes.

## Earlier releases

- **2.4.0** (2026-12-28, tag `v2.4.0` at `33d7436`): compiled ESM packaging (`dist/js/`), JSON/YAML deployments, Draft 2020-12 JSON Schema generation, interop adapters, MCP server, Python CLI wrapper, multilingual OCR/table capture tooling, synthetic perturbation benchmark tooling, and agent-accessible Agora protocol. Empirical benchmark and human-calibration milestones remain open.
- **2.3.0** (2026-12-24, tag `v2.3.0` at `425a489`): claim-source alignment (`V34`, `V35`), origin independence (`V26`), capture store v0, `DecisionAdapter`, blinded 60-record calibration workflow, and MIT license standardization.
- **2.0.0 to 2.1.2** (2026-12-11): first public release, citable release-tree publisher, and Rust/WASM/N-API kernel.
