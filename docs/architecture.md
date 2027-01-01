# Architecture

DeepEpisteme is organized into layered modules with strict one-way dependencies. This separation exists so a technical reviewer or fork author can audit the engine as general-purpose epistemic infrastructure rather than a domain-specific fork.

## Layer map

| Layer | Directory | Package export | What belongs here | Allowed external imports |
|---|---|---|---|---|
| **Kernel** | `src/kernel/` | `deepepisteme/kernel`, `deepepisteme/kernel/time` | Time model, basis ladder, claim envelope, reviews and disputes, exception register, rule runner, canonical projection and SHA-256 hash, single-region YAML splicer, double-encoding guard, independent-origin counter, core kinds (`source`, `question`, `hypothesis`, `verification`, plus opt-in `alignment`), rules `V12`, `V25`, `V26`, `V27`, `V33`, `V34`, `V35`, `V36`. | `zod` (anywhere), `node:crypto` (`canonical.ts` only), `yaml` (`splicer.ts` only). `time.ts`, `encoding.ts`, and `origins.ts` import nothing at all. |
| **Atlas** | `src/atlas/` | `deepepisteme/atlas`, `deepepisteme/atlas/vocabulary`, `deepepisteme/match` | Optional power-map domain layer: 17 record kinds, default vocabularies and taxonomies, 15 atlas rules (`V1`, `V3`, `V4/V5`, `V7`, `V8`, `V9`, `V10`, `V11`, `V14`, `V16`, `V17`, `V22`, `V31`, `V32`, `V37`), succession derivation (`V24`), narrative consistency (`checkNarrative`), deterministic name matcher (`createMatcher`, `normalise`). | `zod` and relative imports from `src/kernel/`. `match.ts` and `consistency.ts` import nothing at all. |
| **Engine** | `src/engine.ts` | `deepepisteme` | Single entry point `createEngine(deployment)`. Validates deployment data, wires kernel + optional atlas + deployment `extraKinds`/`extraRules`, and returns frozen functions closed over that deployment. | `src/kernel/`, `src/atlas/`, `zod`. |
| **Ops** | `src/ops/` | `deepepisteme/ops` | Node-side operational harness usable by any deployment: deployment directory loader, canonical structural diff, source link/excerpt pre-checker, generalized human verification desk, and project scaffolder (`init`). | `node:*`, `yaml`, `src/engine.ts`, `src/kernel/`, `src/atlas/`. |
| **Site** | `src/site/` | `deepepisteme/site` | Zero-dependency static site generator and local preview + verification desk HTTP server (`site`, `serve`). Turns any validated deployment into a browsable archival website with zero-JS per-record pages. | `node:*`, `zod`, `src/engine.ts`, `src/ops/`. |
| **Agora (opt-in)** | `src/agora/` | `deepepisteme/agora` | Optional public corrections and community governance: 7 proposal intents, tier rule (`supersede` vs `dispute`), explicit state machine, self-review block, hash-chained `corrections.jsonl` register, mode/trust/rate/abuse gates, and splicer bridge. | `zod`, `node:crypto`, `src/engine.ts`, `src/kernel/`. |
| **Studies (opt-in)** | `src/studies/` | `deepepisteme/studies` | Optional pre-registered surveys and citizen-research layer: instrument freeze hashing, append-only commitment ledger verification (`received - withdrawn - replaced = stored`), transparent exclusion filtering, deterministic aggregation, and Cohen's / Fleiss' kappa. | `zod`, `node:crypto`, `src/kernel/`. |
| **Publish** | `src/publish/` | `deepepisteme/publish` | Citable file-tier release trees (`deepepisteme.api/1.0`): pure record projection, record/envelope hashing, evidence graph export, `SHA256SUMS`, `CITATION.cff`, and offline `verifyReleaseTree`. | `node:*`, `src/kernel/`. |
| **Deployment** | `examples/*/` or your repo | External data | One `deployment.ts` object, optional `site.json`, and `data/*.yaml`. Zero engine code. | Public package exports only. |

## Enforced invariants (`test/layers.ts`)

Every test run executes `test/layers.ts`, which statically inspects the codebase and fails the build on any violation:

1. **Zero module-level mutable state anywhere in `src/`**: No column-0 `let` or `var` declarations exist anywhere under `src/`. All configuration lives inside the `createEngine(deployment)` closure. Two or more engines for different domains coexist safely in the same process (`test/two-engines.ts`, `test/portability.ts`).
2. **Kernel self-containment**: No file under `src/kernel/` may import from `src/atlas/`, `src/ops/`, `src/site/`, or any unapproved package.
3. **Browser-safe zero-import doors**: `src/kernel/time.ts`, `src/atlas/match.ts`, `src/kernel/encoding.ts`, `src/kernel/origins.ts`, and `src/atlas/consistency.ts` have zero imports, so client bundles can import dates or name matching without pulling in `zod`, `yaml`, or Node modules.
4. **Zero example imports inside `src/`**: Nothing under `src/` may import from `examples/`.
5. **Explicit kernel surface**: Every file under `src/kernel/` must be re-exported by `src/kernel/index.ts`.

## The deterministic pipeline

```text
data/*.yaml + data/source-exceptions.yaml
        |
        v
  1. parse(raw, register?)       strict schemas + claim envelope -> typed records + Findings
        |
        v
  2. resolve(records, register?) id index + derived basis + fuzzy intervals -> ResolvedDataset
        |
        v
  3. validate(resolved, opts?)   kernel rules + optional atlas rules + extraRules -> Findings
        |
        v
  4. canonical.hash(dataset)     fixed timestamp, sorted keys, drop paths -> SHA-256 fingerprint
```

Key design guarantees:

- **Fail closed**: A data problem is always a structured `Finding` (`{ rule, severity, record?, message }`), never a silent drop and never an unhandled exception. Any finding with `severity: 'error'` halts `check`, `build`, and `site` before any artifact is written.
- **Recomputable identity**: `engine.canonical.hash(dataset, opts)` replaces wall-clock timestamps with a fixed stand-in (`1970-01-01T00:00:00.000Z`), strips self-referential hash fields and declared derived drop paths, deep-sorts object keys while preserving array order, and hashes the canonical JSON with SHA-256. Two builds of the same corpus always yield the exact same hash.
- **Single-region YAML splicing**: Editorial and verification writes go through `engine.splicer.applyEdit`, which patches only the byte range of the target record and proves via `assertOnlyTargetChanged` that no other record in the file was altered or reordered.

## Rust kernel (`crates/`)

The kernel's computation (basis derivation, time resolution, claim-envelope checks, rules `V12`/`V25`/`V26`/`V27`/`V33`/`V34`/`V35`/`V36`, canonical projection and SHA-256 hashing, double-encoding detection, origin counting) is implemented in Rust and reached from TypeScript at coarse-grained batch boundaries. The four crates form one Cargo workspace (`Cargo.toml` at the repo root):

| Crate | Directory | Role |
|---|---|---|
| **deepepisteme-kernel** | `crates/deepepisteme-kernel/` | Pure epistemic core: `#![forbid(unsafe_code)]`, zero I/O, zero FFI. Pure logic under `src/core/` stays free of serde/regex adapters, keeping an Aeneas to Lean 4 path open. Holds the `proptest` suites and the Kani proof harnesses (`src/kani_proofs.rs`). |
| **deepepisteme-napi** | `crates/deepepisteme-napi/` | N-API `cdylib` (napi-rs v3). `cargo build --release -p deepepisteme-napi` produces `libdeepepisteme_napi.{so,dylib,dll}`, staged as `dist/native/deepepisteme-kernel.<platform>-<arch>[-gnu|-msvc].node`. Also carries the fast native YAML loader (`serde-saphyr`). |
| **deepepisteme-wasm** | `crates/deepepisteme-wasm/` | Single-threaded `wasm-bindgen` build (`wasm32-unknown-unknown`, no threads/COOP). Built with `wasm-bindgen --target nodejs --out-dir dist/wasm` and shipped inside the `deepepisteme` npm package as the universal fallback. |
| **deepepisteme-cli** | `crates/deepepisteme-cli/` | Standalone zero-Node binary `deepepisteme-kernel` (`check`, `canonical-hash`, `canonical-project`, `encoding-check`, `version`; exit codes `0` ok, `1` findings, `2` usage/IO error). Prebuilt binaries ship on GitHub Releases. |

### The bridge (`src/kernel/bridge.ts`)

`src/kernel/bridge.ts` is the immutable boundary between the TypeScript facade and Rust: one `const BACKEND = loadKernelBackend()` at module load (no module-level `let`/`var`, preserving the `test/layers.ts` invariants), then a fixed fallback chain:

1. **native**: `dist/native/deepepisteme-kernel.<platform>-<arch>[-gnu|-msvc].node` (overridable via `DEEPEPISTEME_NATIVE_PATH`);
2. **wasm**: `dist/wasm/deepepisteme_wasm.js`;
3. **ts**: pure TypeScript. In a browser bundle (no Node APIs) the backend is `ts` and every bridge helper returns `null`, which callers read as "use the TypeScript implementation".

Read-only backend introspection is exported via `kernelBackendInfo()` (returning `{ kind, mode, version }`). Two environment controls, read once at load time, select behavior:

- `DEEPEPISTEME_KERNEL_MODE=rust|shadow|ts`: `rust` (default) uses the loaded Rust backend; `ts` forces pure TypeScript; `shadow` runs both implementations on wired calls and throws via `assertShadowParity` on any disagreement (hash, findings, intervals), turning the differential oracle into a per-call check.
- `DEEPEPISTEME_FORCE_WASM=1`: skips the native addon attempt and goes straight to the WASM fallback (then `ts` if WASM is absent), exercising the shipped universal backend.

### What deliberately stays in TypeScript

- **`src/kernel/splicer.ts`**: the single-region YAML patcher depends on the JS `yaml` v2 CST byte ranges (`[start, value-end, node-end]`), block style tags, and flow-style `stringify` round-trips. No Rust YAML crate offers an equivalent range-preserving serializer, and splicing only ever runs on single-record human edits, never in hot build paths.
- **`src/kernel/time.ts`**: a zero-import synchronous TypeScript door. Browser bundles (e.g. SvelteKit) import `createTime` at top level and call `certainlyActive`/`possiblyActive` synchronously in render loops; browsers forbid synchronous `WebAssembly.Module` compilation above 4 KB on the main thread, and `test/layers.ts` enforces the zero-import door. Node-side batch `resolve()` runs the authoritative Rust `kernel::time`; the TypeScript copy is locked to it by differential tests.

### Formal verification layers

1. **Property-based testing (`proptest`)**: in `deepepisteme-kernel` dev-dependencies; runs under every `cargo test --workspace` (canonical hash invariance under key permutation, `certainly_active => possibly_active`, origin-count transitivity, encoding detection on clean and cp1252-corrupted text).
2. **Bounded model checking (Kani)**: nine proof harnesses in `crates/deepepisteme-kernel/src/kani_proofs.rs` (`proof_certain_implies_possible`, `proof_cutoff_horizon`, `proof_ongoing_observation_bounds`, `proof_basis_ladder_total_order`, `proof_source_relation_partition`, `proof_rules_non_bypassable`, `proof_canonical_utf16_key_sort_order_invariance`, `proof_alignment_verdict_lattice`, `proof_v26_and_v35_invariants`), run in a dedicated CI job: `cargo kani -p deepepisteme-kernel`.
3. **Differential parity**: `test/rust-parity.ts` computes every case through both the TypeScript reference and Rust and fails on any diff in hash, interval, finding, or detail string; CI additionally runs the full suite against the native backend, the forced-WASM backend, and shadow mode.

### Benchmark reproducibility

Build the release artifacts first (matching CI and GitHub Releases):

```bash
cargo build --release -p deepepisteme-cli -p deepepisteme-napi
mkdir -p dist/native
cp target/release/libdeepepisteme_napi.so dist/native/deepepisteme-kernel.linux-x64-gnu.node
cargo build --profile wasm-release --target wasm32-unknown-unknown -p deepepisteme-wasm
wasm-bindgen --target nodejs --out-dir dist/wasm target/wasm32-unknown-unknown/wasm-release/deepepisteme_wasm.wasm
```

On macOS or Windows, replace the staged `.node` source and filename with `libdeepepisteme_napi.dylib` / `deepepisteme-kernel.darwin-arm64.node` or `deepepisteme_napi.dll` / `deepepisteme-kernel.win32-x64-msvc.node`.

To inspect which backend is active and reproduce throughput and parity numbers:

```bash
# Confirm active backend (repeat with DEEPEPISTEME_FORCE_WASM=1 or DEEPEPISTEME_KERNEL_MODE=ts|shadow)
npx tsx -e "import { kernelBackendInfo } from './src/kernel/bridge.ts'; console.log(kernelBackendInfo())"

# Run the 12-suite differential parity harness (timings printed per suite)
npx tsx test/rust-parity.ts

# Run the 4-way oracle, float/UTF-16 fuzz, and 100k-record scale/RSS benchmark
npx tsx test/rust-torture.ts

# Optionally include a large external corpus (read-only) with data/ and static/dataset.json
DEEPEPISTEME_CORPUS_DIR=/path/to/deployment npx tsx test/rust-parity.ts
DEEPEPISTEME_CORPUS_DIR=/path/to/deployment npx tsx test/rust-torture.ts

# Compare cold CLI check latency directly (standalone Rust binary vs. Node/tsx)
./target/release/deepepisteme-kernel check examples/deepslop/data
npx tsx src/cli.ts check examples/deepslop
```

Always record the CPU model, Node version, `rustc --version`, `kernelBackendInfo()` output, and dataset hash alongside any reported timings.
