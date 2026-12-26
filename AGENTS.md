# AGENTS: DeepEpisteme

This repository is the open-source DeepEpisteme engine. Read this file before modifying engine code or scaffolding a deployment from it.

## If you are building a deployment with DeepEpisteme

Do not edit engine source files to encode subject-specific facts, vocabularies, or rules. Everything about a country, industry, newsroom beat, or community archive belongs in a deployment directory (`deployment.ts`, `site.json`, and `data/*.yaml`).

1. Scaffold a deployment with the CLI:
   ```bash
   npx deepepisteme init <dir> --template <minimal|country|ai|finance> --name "<Name>"
   ```
   `init` generates a tailored `AGENTS.md`, a `data/contrib/` candidate outbox, and four ready-to-use subagent blueprints under `<dir>/agents/`.
2. Read [docs/agent-guide.md](docs/agent-guide.md) for the seven epistemic invariants.
3. Use the recommended subagent separation of powers in [docs/agents/README.md](docs/agents/README.md):
   - **Researcher** ([docs/agents/researcher.md](docs/agents/researcher.md)): finds and grades sources; writes proposals only to `data/contrib/`, never canonical `data/*.yaml`.
   - **Editor** ([docs/agents/editor.md](docs/agents/editor.md)): promotes vetted proposals into `data/*.yaml` via `engine.splicer` and resolves validator errors honestly.
   - **Auditor** ([docs/agents/auditor.md](docs/agents/auditor.md)): runs `check`, `precheck`, and `diff`, checks archive timestamps and source diversity, prepares worklists for the human Verification Desk (`serve --desk`), and orchestrates the blinded calibration workflow (`calibrate prepare`, `calibrate fit`, `calibrate check`). The human reviewer alone reads blinded cards in `serve --desk --calibrate`; the auditor agent never signs human labels or alters the frozen calibration label set.
   - **Site Builder** ([docs/agents/site-builder.md](docs/agents/site-builder.md)): configures `site.json`, builds the static site (`site`), and verifies `/e/<id>` JSON twins and `llms.txt`.

## If you are modifying the engine itself

### Module boundaries (enforced by `test/layers.ts`)

- `src/kernel/`: Domain-neutral epistemic core (`basis`, `time`, `envelope`, `exceptions`, `kinds`, `rules`, `splicer`, `canonical`, `encoding`, `origins`, `bridge`). May not import from `atlas`, `ops`, `site`, `agora`, `studies`, `engine`, or `examples`. `bridge.ts` is the immutable Rust boundary: one `const` backend loaded at module load, fixed fallback chain `native` -> `wasm` -> `ts` (see `docs/architecture.md`). `splicer.ts` (JS `yaml` CST byte ranges) and `time.ts` (zero-import synchronous browser door) deliberately stay in TypeScript.
- `src/atlas/`: Opt-in domain vocabulary, record kinds, rules, succession chains, consistency checks, and bilingual entity matcher.
- `src/engine.ts`: Stateless `createEngine(deployment)` factory.
- `src/ops/`: Deployment loader, canonical diff, source precheck, Verification Desk (including verdict key `6` contradicted), the blinded 60-record calibration workflow (`calibrate.ts`: stratified sampling, blinded card views, kappa and Wilson metrics, threshold presets, and the SHA-256-frozen golden regression set), and project scaffolder (`init`).
- `src/site/`: Zero-dependency static site generator (`buildSite`) and local preview/desk server (`serveSite`).
- `src/agora/`: Opt-in public corrections register, workflow transitions, and governance primitives (`deepepisteme/agora`).
- `src/studies/`: Opt-in pre-registered survey instruments, digest-chained commitment ledger, exclusions, and kappa (`deepepisteme/studies`).
- `src/publish/`: The citable release tree (`deepepisteme.api/1.0`): pure record projection, tree writer and offline verifier, reached as `engine.publish` and `deepepisteme/publish`. Schemas live in `schemas/api/v1/`.
- `src/interop/`: Zero-dependency external format adapters (`deepepisteme/interop`): FollowTheMoney NDJSON, JSON-LD, CSV/TSV, Obsidian/Markdown frontmatter, and CSL-JSON/BibTeX. Importers emit candidates only and never set `verification: 'verified'`.
- `src/mcp/`: Zero-dependency stdio JSON-RPC 2.0 MCP server (`deepepisteme/mcp`) exposing read-only corpus tools/resources plus contrib-only `propose_candidate`.
- `bindings/python/`: Zero-dependency Python 3.10+ client package wrapping the standalone `deepepisteme-kernel` Rust CLI binary.
- `crates/deepepisteme-kernel/`: Pure Rust epistemic core. `#![forbid(unsafe_code)]`, zero I/O, zero FFI; Aeneas-compatible pure logic under `src/core/`. Holds the `proptest` suites and the Kani proof harnesses (`src/kani_proofs.rs`).
- `crates/deepepisteme-napi/`: N-API `cdylib` (napi-rs v3) staged as `dist/native/deepepisteme-kernel.<platform>-<arch>[-gnu|-msvc].node`, including the fast native YAML loader.
- `crates/deepepisteme-wasm/`: Single-threaded `wasm-bindgen` build (`wasm32-unknown-unknown`) staged into `dist/wasm/`; the universal fallback shipped inside the npm package.
- `crates/deepepisteme-cli/`: Standalone zero-Node `deepepisteme-kernel` binary (`check`, `canonical-hash`, `canonical-project`, `encoding-check`, `version`; exit codes `0`/`1`/`2`). Build with `cargo build --release -p deepepisteme-cli`.

### Hard invariants

- **Zero module-level mutable state**: No top-level `let` or `var` anywhere in `src/`. All configuration flows through function arguments or `createEngine(deployment)`.
- **No example or deployment leakage**: `src/` may never import from `examples/` or hardcode any country, currency, or single-deployment entity.
- **No silent hash drift**: Keep `src/kernel/canonical.ts` projections stable; do not alter canonical record shapes without documenting the migration.
- **Rust parity is exact**: The Rust kernel must match the TypeScript oracle byte-for-byte (canonical SHA-256, finding order and messages, interval timestamps). Do not reorder the `bridge.ts` fallback chain (`native` -> `wasm` -> `ts`), and keep `#![forbid(unsafe_code)]` in `deepepisteme-kernel`.
- **No new runtime dependencies without strong justification**: `zod` and `yaml` are the only runtime library dependencies imported by `src/`. `tsx` is also a runtime dependency, used only by `bin/deepepisteme.js` to run the shipped TypeScript source. `src/site/`, `src/agora/`, and `src/studies/` use only Node built-ins, `zod`, and engine modules.

### Gates before finishing any engine change

```bash
cargo test --workspace
cargo clippy --workspace --all-targets -- -D warnings
npx tsx test/rust-parity.ts
cargo kani -p deepepisteme-kernel   # dedicated CI job; setup: cargo install --locked kani-verifier && cargo kani setup
npm test
DEEPEPISTEME_FORCE_WASM=1 npm test
DEEPEPISTEME_KERNEL_MODE=shadow npm test
npm run check
npm run check:example
```

With the Rust toolchain installed (`wasm32-unknown-unknown` target and `wasm-bindgen-cli` 0.2.130), `cargo build --release -p deepepisteme-napi` staged into `dist/native/` plus the `deepepisteme-wasm` build staged into `dist/wasm/` let the bridge load the native/WASM backends; without them the suite still passes through the pure-TypeScript fallback. The standalone CLI runs the kernel with zero Node: `cargo build --release -p deepepisteme-cli`, then e.g. `deepepisteme-kernel check <data-dir>` or `deepepisteme-kernel canonical-hash <file.json>`.

All Rust tests (including `proptest` suites), the differential parity harness (`test/rust-parity.ts`), all seven Kani harnesses, all TypeScript test suites (including `test/layers.ts` and `test/readme.ts`) under the native, forced-WASM, and shadow backends, TypeScript strict checking (`tsc --noEmit`), and both example deployments (`examples/ruritania` and `examples/deepslop`) must pass cleanly. Rust output must stay byte-for-byte identical to the TypeScript oracle (canonical hashes, finding order and messages); `DEEPEPISTEME_KERNEL_MODE=shadow` runs both sides per call and throws on any mismatch.
