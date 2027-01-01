# DeepEpisteme Roadmap

DeepEpisteme compiles evidence policies into deterministic build-time invariants.
As of `v2.5.1`, the engine validates schema structure, two-axis epistemic typing
(`confidence` x `basis`), four-field fuzzy time intervals, expiring source
exceptions, canonical SHA-256 dataset hashes, a 4-crate Rust kernel with WASM
and N-API parity, static archival sites, citable release trees, content-addressed
source captures, opt-in claim-source alignment (`V26`, `V34`, `V35`), blinded
60-record calibration (`/_desk --calibrate`), global referential integrity
(`V36`, `V37` including contested event citations), fail-closed CLI exports,
bounded temporal/epistemic graph traversal, MCP server tooling, and JSON-LD
relationship endpoint exports. SHACL contract export remains experimental.
DeepEpisteme is a young, pre-stabilization project; APIs and formats may change
without promised compatibility guarantees yet.

The next chapters close the remaining boundary (Axiom A1: proving that a linked
source actually states the claim it supports) while keeping the core engine
offline, deterministic, and 100% usable without any AI model or network access.

## Progressive Opt-In Architecture

Every layer beyond Level 0 is strictly optional:

- **Level 0 (Core, shipped):** Pure deterministic YAML/TS/WASM/Rust kernel, static
  site generator, and citable `release-tree`. Zero LLMs, zero network calls.
- **Level 1 (Source Hygiene, opt-in, zero LLMs):** Content-addressed source
  captures, deterministic claim slot decomposition, byte-verified quote spans,
  computed origin independence (`V26`), and build-time numeric integrity checks.
- **Level 2 (Calibrated Decision Alignment, opt-in):** Swappable non-generative
  decision-model adapters (cloud or local open-weight) running a two-stage
  locate-then-judge pipeline, tuned via a 60-record blinded calibration session in
  the local Verification Desk (`/_desk --calibrate`).
- **Level 3 (Human & Community Governance, opt-in):** Human source-check sign-off
  (`verified`, `V33`), hash-chained `agora` corrections, and `studies`
  inter-annotator kappa, blind audit slices, and drift checks.

Machine alignment never writes canonical data and never substitutes for human
verification (`V33`).

## Milestones

### `v2.2`: Rust Kernel & Core Hardening (Shipped)
- Merge the 4-crate Rust kernel (`deepepisteme-kernel`, N-API, WASM, CLI, and 7
  Kani formal proofs) with byte-for-byte TypeScript parity
  ([PR #48](https://github.com/deepontology/deepepisteme/pull/48),
  [#49](https://github.com/deepontology/deepepisteme/issues/49)).
- Add a build-time numeric integrity gate binding published charts and tables to
  validated evidence or checksummed CSVs
  ([#50](https://github.com/deepontology/deepepisteme/issues/50)).
- Emit per-entity contributing-record counts in the rankings inspector and close
  remaining site test coverage gaps
  ([#51](https://github.com/deepontology/deepepisteme/issues/51)).

### `v2.3`: Opt-In Claim-Source Alignment & Calibration (Shipped)
- Pure-kernel `alignment` kind, deterministic `engine.slots()`, byte-verified
  span check, and rules `V34` / `V35` (warnings first)
  ([#52](https://github.com/deepontology/deepepisteme/issues/52)).
- Computed origin independence from evidence lineage (`V26` warning)
  ([#53](https://github.com/deepontology/deepepisteme/issues/53)).
- Content-addressed source Capture Store v0 (HTML, text-layer PDFs, and optional
  single-column English OCR with quality floor)
  ([#54](https://github.com/deepontology/deepepisteme/issues/54)).
- Opt-in `DecisionAdapter` interface and two-stage alignment runner supporting
  swappable backends (Gemini Decision 2, TypeSafe Jev, local NVIDIA Nemotron 3.5
  Decision) and cross-family disagreement routing
  ([#55](https://github.com/deepontology/deepepisteme/issues/55)).
- `/_desk --calibrate`: 60-record stratified blind calibration workflow that fits
  simple adopter thresholds and saves a frozen golden regression set
  ([#56](https://github.com/deepontology/deepepisteme/issues/56)).

### `v2.4`: OCR, Perturbation Benchmarks & Empirical Baselines (Tooling Shipped in `v2.4.0`; Empirical Baselines Open)
- **Shipped tooling:** Multilingual OCR and table-aware capture v1 (Tesseract
  `ara+fra`, RTL/two-column layouts, bounding-box crops, structured table rows,
  optional vision fallback)
  ([#57](https://github.com/deepontology/deepepisteme/issues/57)), synthetic
  perturbation suite generator and runner (`deepepisteme perturb generate|run`)
  ([#58](https://github.com/deepontology/deepepisteme/issues/58)), and the
  opt-in Agent-Accessible Agora Protocol (`deepepisteme agora discover|propose`,
  Ed25519-signed proposals, hashcash proof of work, hold windows, posting
  budgets, and evidence-first intake)
  ([#71](https://github.com/deepontology/deepepisteme/issues/71)).
- **Planned empirical baselines:** 3,000-case benchmark run measuring
  contradiction recall (target `>= 0.90`) and `span-not-found` rate (`< 1%`)
  ([#58](https://github.com/deepontology/deepepisteme/issues/58)); first
  published 60-record pilot calibration report (confusion matrix, Cohen's kappa,
  cost and time per claim)
  ([#59](https://github.com/deepontology/deepepisteme/issues/59)); and a funded
  600-record multi-reviewer gold benchmark per language (`needs-funding`),
  gating public alignment counts on `precision(supported) >= 0.97` (95% CI lower
  bound `> 0.95`)
  ([#60](https://github.com/deepontology/deepepisteme/issues/60)).

### `v2.5.0`: Epistemic Graph Integrity, Bounded Traversal & Bolt-On Interop (Shipped)
- Global referential integrity (`V36` kernel source and dispute-source refs with
  Rust/WASM/TS parity, `V37` atlas structural entity refs) and full 30-type
  relation `domain`/`range` typing on `V14` with deployment `edgeEndpoints`
  overrides ([#83](https://github.com/deepontology/deepepisteme/issues/83),
  [PR #88](https://github.com/deepontology/deepepisteme/pull/88)).
- Stateless, bounded, time-aware (`asOf` / `certainlyActive` / `possiblyActive`)
  and basis-aware (`basisFloor`) multi-hop traversal via `engine.graph(resolved)`
  and MCP `graph_neighbors`, `graph_paths`, and `graph_subgraph`
  ([#84](https://github.com/deepontology/deepepisteme/issues/84),
  [PR #89](https://github.com/deepontology/deepepisteme/pull/89)).
- MCP server closure-scoped corpus caching (`corpus_reload`), progressive
  disclosure (`includeSources`, `fields`), deterministic `corpus_search`
  ranking and `offset` pagination, and O(log N) `maxResponseChars` context
  budgets ([#85](https://github.com/deepontology/deepepisteme/issues/85),
  [PR #87](https://github.com/deepontology/deepepisteme/pull/87)).
- Machine-readable ontology (`deepepisteme.ontology/1.0`) and experimental
  JSON-LD SHACL (`deepepisteme.shacl/1.0`) contract export (`deepepisteme schema
  --format ontology|shacl`) plus the bolt-on KG integration guide
  (`docs/kg-integration.md`)
  ([#86](https://github.com/deepontology/deepepisteme/issues/86),
  [PR #91](https://github.com/deepontology/deepepisteme/pull/91)).
- Published on npm as `2.5.0` from tag `v2.5.0` (`5a97183`). Does **not**
  include the contested-citation, export-validation, or JSON-LD relationship
  endpoint fixes below.

### `v2.5.1`: Contested Citations, Fail-Closed Exports & JSON-LD Relationship Endpoints (Unreleased)
- Validate `event.contested[].source` under `V37` so dangling contested framing
  citations fail `check` and `export`
  ([PR #93](https://github.com/deepontology/deepepisteme/pull/93)).
- Gate `deepepisteme export` on the full `engine.check` pass for every format,
  routing warnings and errors to stderr and exiting `1` without writing output
  on error ([PR #93](https://github.com/deepontology/deepepisteme/pull/93)).
- Emit `de:from`, `de:to`, `de:type`, and unique `de:fromEntity` /
  `de:toEntity` IRIs on JSON-LD relationship nodes, sharing `isEntityKind` with
  `V37` ([PR #93](https://github.com/deepontology/deepepisteme/pull/93)).
- Align `test/rust-parity.ts` claim inputs for lineage-only records and add
  offline policy checks (`npm run test:evidence`,
  `docs/evidence-experiments.md`)
  ([PR #93](https://github.com/deepontology/deepepisteme/pull/93)). These tests
  measure deterministic engine behavior, not model accuracy.
- Add the offline Ruritania correction walkthrough
  (`test/experiment-correction.ts`, `docs/correction-walkthrough.md`)
  ([PR #96](https://github.com/deepontology/deepepisteme/pull/96)), including
  nine expected-fail checks documenting known correction-flow gaps that are not
  patched in `2.5.1`.
- SHACL contract export remains experimental; independent RDF/SHACL processor
  conformance is deferred until a consumer or interoperability claim needs it.

### `Horizon / RFC` (Parked Until Empirical Bars Pass)
- Incremental Rust delta engine (`validate_delta < 1 ms`) and PyO3 Python
  bindings (`pip install deepepisteme`)
  ([#61](https://github.com/deepontology/deepepisteme/issues/61)).
- Epistemic write-gate for long-running AI agents and RAG memory (measuring
  memory-rot reduction vs. task recall on longitudinal benchmarks)
  ([#62](https://github.com/deepontology/deepepisteme/issues/62)).
- Stateless Claim-Check API and vertical starter packs for OSINT/CTI, forensic
  finance, and living meta-science
  ([#63](https://github.com/deepontology/deepepisteme/issues/63)).
