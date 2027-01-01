# Changelog

All notable changes to DeepEpisteme are documented here. Published tags are immutable; npm releases carry SLSA v1 provenance from `.github/workflows/publish.yml`.

## 2.5.1 (unreleased)

Patch release prepared from `main` after PR #93 (`5682291`) to deliver citation, export-validation, and JSON-LD relationship fixes that missed the `v2.5.0` tag.

### Fixed
- **Contested event citation validation (`V37`)**: `event.contested[].source` now resolves against parsed `source` records, closing the gap left in `2.5.0` where a dangling contested framing citation passed `check` and `export`.
- **Fail-closed CLI `export`**: `deepepisteme export` now runs the full corpus `check` before writing files, creating directories, or writing stdout for every format. Validation errors exit `1` with findings on stderr and no output written; warnings route to stderr so machine-readable stdout stays clean; invalid options still exit `2`.
- **JSON-LD relationship endpoints**: `exportJsonLd` now emits `de:from`, `de:to`, and `de:type` on relationship nodes, plus `de:fromEntity` and `de:toEntity` links to exported `@id` IRIs only when the referenced ID uniquely resolves to an entity kind (using the shared `isEntityKind` helper from `V37`). Missing and ambiguous endpoints keep raw strings without inferred entity links.
- **Rust parity harness input alignment**: `test/rust-parity.ts` now includes claim records that carry evidence lineage without a `confidence`/`verification` pair, matching the engine's batch input.

### Added
- **Offline evidence experiments**: `npm run test:evidence` (`test/experiment-origins.ts`, `test/experiment-paths.ts`, and `test/mcp.ts` cache/reload checks) and [docs/evidence-experiments.md](docs/evidence-experiments.md). These check policy behavior on constructed fixtures and do not measure model accuracy.

### Documentation and Packaging
- Reconciled `ROADMAP.md`, `README.md`, `docs/interop-guide.md`, `docs/kg-integration.md`, `docs/architecture.md`, `docs/deployment-guide.md`, and `AGENTS.md` with the actual `2.5.0` vs `2.5.1` release boundary, package exports (`./interop`, `./mcp`), rule counts (`V36`, `V37`), MCP tool list, and nine Kani proof harnesses.
- Bumped npm, Cargo workspace, and Python client versions together to `2.5.1`.
- Strengthened `test/cli.ts` to assert `de:from`, `de:to`, `de:type`, `de:fromEntity`, and `de:toEntity` on `rel-varn-appoints-tell` in CLI JSON-LD output.

### Not included in 2.5.1
- SHACL contract export (`deepepisteme schema --format shacl`) remains experimental. External RDF/SHACL processor validation (distinct target classes, IRI/RDF-list encoding, and pySHACL conformance) is not part of this patch release.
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
