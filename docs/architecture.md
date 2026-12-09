# Architecture

DeepEpisteme is organized into five layers with strict one-way dependencies. This separation exists so a technical reviewer or fork author can audit the engine as general-purpose epistemic infrastructure rather than a domain-specific fork.

## Layer map

| Layer | Directory | Package export | What belongs here | Allowed external imports |
|---|---|---|---|---|
| **Kernel** | `src/kernel/` | `deepepisteme/kernel`, `deepepisteme/kernel/time` | Time model, basis ladder, claim envelope, reviews and disputes, exception register, rule runner, canonical projection and SHA-256 hash, single-region YAML splicer, double-encoding guard, independent-origin counter, core kinds (`source`, `question`, `hypothesis`, `verification`), rules `V12`, `V25`, `V27`, `V33`. | `zod` (anywhere), `node:crypto` (`canonical.ts` only), `yaml` (`splicer.ts` only). `time.ts`, `encoding.ts`, and `origins.ts` import nothing at all. |
| **Atlas** | `src/atlas/` | `deepepisteme/atlas`, `deepepisteme/atlas/vocabulary`, `deepepisteme/match` | Optional power-map domain layer: 17 record kinds, default vocabularies and taxonomies, 14 atlas rules (`V1`, `V3`, `V4/V5`, `V7`, `V8`, `V9`, `V10`, `V11`, `V14`, `V16`, `V17`, `V22`, `V31`, `V32`), succession derivation (`V24`), narrative consistency (`checkNarrative`), deterministic name matcher (`createMatcher`, `normalise`). | `zod` and relative imports from `src/kernel/`. `match.ts` and `consistency.ts` import nothing at all. |
| **Engine** | `src/engine.ts` | `deepepisteme` | Single entry point `createEngine(deployment)`. Validates deployment data, wires kernel + optional atlas + deployment `extraKinds`/`extraRules`, and returns frozen functions closed over that deployment. | `src/kernel/`, `src/atlas/`, `zod`. |
| **Ops** | `src/ops/` | `deepepisteme/ops` | Node-side operational harness usable by any deployment: deployment directory loader, canonical structural diff, source link/excerpt pre-checker, generalized human verification desk, and project scaffolder (`init`). | `node:*`, `yaml`, `src/engine.ts`, `src/kernel/`, `src/atlas/`. |
| **Site** | `src/site/` | `deepepisteme/site` | Zero-dependency static site generator and local preview + verification desk HTTP server (`site`, `serve`). Turns any validated deployment into a browsable archival website with zero-JS per-record pages. | `node:*`, `zod`, `src/engine.ts`, `src/ops/`. |
| **Agora (opt-in)** | `src/agora/` | `deepepisteme/agora` | Optional public corrections and community governance: 7 proposal intents, tier rule (`supersede` vs `dispute`), explicit state machine, self-review block, hash-chained `corrections.jsonl` register, mode/trust/rate/abuse gates, and splicer bridge. | `zod`, `node:crypto`, `src/engine.ts`, `src/kernel/`. |
| **Studies (opt-in)** | `src/studies/` | `deepepisteme/studies` | Optional pre-registered surveys and citizen-research layer: instrument freeze hashing, append-only commitment ledger verification (`received - withdrawn - replaced = stored`), transparent exclusion filtering, deterministic aggregation, and Cohen's / Fleiss' kappa. | `zod`, `node:crypto`, `src/kernel/`. |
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
