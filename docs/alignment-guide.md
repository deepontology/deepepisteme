# Alignment Guide

Machine alignment compares a claim-bearing record against a captured source and records whether the source supports, contradicts, or leaves each atomic slot unstated. The capability is opt-in and runs outside the deterministic kernel, in the operations layer (`deepepisteme/ops`). It was added for issue [#55](https://github.com/deepontology/deepepisteme/issues/55) and never changes the zero-model, zero-network guarantees of the core engine.

## 1. Why alignment is opt-in

The kernel, build, site generator, and release trees remain fully usable with no model, no network, and no API key. Alignment lives in `src/ops/decision.ts` and `src/ops/align.ts`, and its records are written as an append-only JSONL file outside `data/`. Nothing under `src/kernel/` imports a provider adapter, performs network I/O, or holds mutable module-level state.

Alignment runs in two stages because System-1 decision models score typed questions in a single prefill pass and cannot emit verbatim quotations:

1. **Stage 1 (locate)**: decompose a record into deterministic atomic slots, choose a candidate passage from the Capture Store, and verify the passage byte-for-byte in code with `verifySpanInCapture`.
2. **Stage 2 (judge)**: send the blind atomic slot sentence plus the verified passage to one or more configured `DecisionAdapter` instances, collect calibrated probabilities, and route disagreements to the human Verification Desk.

The split keeps span provenance under deterministic code. A model only judges a passage that code has already located and byte-checked; a model can never invent a quotation and have it stored as `supported`.

## 2. Epistemic separation

Machine alignment is a review aid, not human verification:

- **`machine_aligned` is not `verified`**. Rule `V33` permits `verification: verified` only when a record carries a human `source-check` review. Alignment records never set `verified` and never write `verification: 'verified'`.
- **JSONL stays outside `data/`**. `runAlignment` and the CLI reject any output path inside `<deploymentDir>/data/` (including traversal paths such as `../data/...`). Output belongs in a dedicated file such as `alignments/<run>.jsonl` or a path outside the deployment directory.
- **Canonical YAML is read-only**. Alignment never mutates `data/*.yaml`, never reorders files, and never rewrites an existing JSONL line. Every file under `data/` has the same SHA-256 before and after a run.
- **Traceable records**. Each JSONL record names the record (`kind` and `id`), `sourceId`, `captureHash`, `datasetHash`, `modelId`, optional `modelFamily`, `rubricHash`, `evaluatedAt`, slot verdicts with verified spans, cross-family `disagreement`, and `policyRoute`.

## 3. System-1 limitations

Decision adapters are System-1 classifiers: they judge **atomic factual entailment** between one verified passage and one atomic slot sentence. They do not reason across steps and they do not replace editorial analysis. In particular:

- **Out of scope for alignment**: multi-hop arithmetic, cross-document joins, legal conclusions, and causal derivation.
- **What to do instead**: keep such claims under `basis: inferred`, with explicit `reasoning` and a `falsifiable_by` condition, so a human reviewer can audit the inference.
- **What to expect from a run**: an adapter asked to judge a derived claim may answer `not-stated` or `partly` because the passage states premises rather than the conclusion. Treat that as a prompt to review, never as a contradiction of the premises.

Blinding reinforces this boundary. The default slot decomposer drops grading and provenance metadata (`confidence`, `basis`, `verification`, `basis_override_reason`, `reasoning`, `falsifiable_by`, `source_relation`, `independence`, `review`, `disputes`, `sources`, `evidence`, `notes`, `note`, `tier`, `interval`, `id`, `kind`, and `*_by` translation fields) before questions are built, and prompts carry no confidence or grading hints.

## 4. The `DecisionAdapter` contract

`src/ops/decision.ts` defines a provider-agnostic interface:

```ts
interface DecisionAdapter {
  readonly id: string;
  readonly family: string;
  readonly multimodal: boolean;
  evaluate(input: {
    contextText?: string;
    contextMedia?: { mimeType: string; bytes: Uint8Array };
    questions: readonly DecisionQuestion[];
  }): Promise<readonly DecisionOutcome[]>;
}
```

Questions carry an `id`, a `kind` (`noul`, `choice`, or `score`), a `prompt`, and kind-specific fields (`choices` for `choice`, `rubric` for `score`). Outcomes carry `{ id, choice, probability, confidence, distribution? }`. Outcomes are returned in input question order even when a provider shuffles them.

Errors are structured as `DecisionAdapterError` with a `code` of `missing-api-key`, `unsupported-media`, `invalid-question`, `http-error`, `timeout`, `network-error`, or `malformed-response`, plus `adapterId` and optional HTTP `status`. `validateDecisionQuestions` and `parseAndValidateOutcomes` reject empty question lists, duplicate question ids, missing or duplicate outcome ids, non-finite probabilities, out-of-range probabilities (after tiny floating-point drift clamping), unknown choices, and invalid `noul` answers.

### Reference adapters

| Factory | Family | Multimodal | Credentials | Endpoint environment | Wire notes |
|---|---|---|---|---|---|
| `createGeminiDecisionAdapter(opts?)` | `gemini` | Yes | `GEMINI_API_KEY` sent in `x-goog-api-key` | `GEMINI_DECISION_ENDPOINT` | Batches `noul`, `choice`, and `score` questions into one POST; encodes `contextMedia` as base64 inline data. |
| `createJevDecisionAdapter(opts?)` | `jev` | No | `TYPESAFE_API_KEY` or `JEV_API_KEY` sent in `Authorization: Bearer ...` | `JEV_DECISION_ENDPOINT` | Low-latency text-only batch evaluation; rejects `contextMedia` with `unsupported-media`. |
| `createLocalDecisionAdapter(opts?)` | `nemotron` | No | None | `LOCAL_DECISION_ENDPOINT` | Local Open-Weight NVIDIA Nemotron 3.5 Decision 8B through `protocol: 'openai'` (`http://127.0.0.1:8000/v1/decisions`) or `protocol: 'ollama'` (`http://127.0.0.1:11434/api/decisions`), also accepting JSON wrapped in `message.content`. |
| `createMockDecisionAdapter(opts?)` | configurable | configurable | None | None | Offline test adapter with `handler` or `batchHandler`; validates questions and outcomes through the same helpers. |

Reference factories accept an injectable `fetchImpl` and `timeoutMs`; tests run end to end with a stub `fetch` and a local loopback server, never the public internet.

## 5. Configuration and privacy

No API keys are bundled in the repository or package. Keys are read from the environment when `evaluate()` runs, so constructing an adapter never fails; a missing key throws `DecisionAdapterError` with code `missing-api-key` on the first evaluation.

| Variable | Used by | Purpose |
|---|---|---|
| `GEMINI_API_KEY` | Gemini Decision 2 adapter | API key, sent only to the configured Gemini endpoint. |
| `GEMINI_DECISION_ENDPOINT` | Gemini Decision 2 adapter | Optional endpoint override for a proxy or regional host. |
| `TYPESAFE_API_KEY` or `JEV_API_KEY` | TypeSafe Jev adapter | API key, sent as a bearer token. |
| `JEV_DECISION_ENDPOINT` | TypeSafe Jev adapter | Optional endpoint override. |
| `LOCAL_DECISION_ENDPOINT` | Local adapter | Base URL of the local Ollama or OpenAI-compatible server. |

The local adapter needs no key and works for air-gapped deployments on a loopback or private network address. Text-only adapters reject `contextMedia` instead of silently dropping it, and the alignment runner only forwards media to adapters that declare `multimodal: true`.

## 6. Two-stage pipeline

### Stage 1: locate and verify

- **Slot decomposition**: `defaultSlotDecomposer(kind, record)` emits deterministic atomic slots (for example `holder`, `role`, `institution`, `start`, `end`). Each slot becomes a blind sentence.
- **Candidate window**: `locateWindow` selects a candidate passage and optional locators (`page`, `startLine`, `endLine`) from the Capture Store. Custom locators can be injected.
- **Byte verification**: the candidate quote is verified against `text.txt` with `verifySpanInCapture`.
  - Missing capture: slot verdict `unreadable`, `flag: 'missing-capture'`, and `captureHash === MISSING_CAPTURE_HASH`; no adapter call is made.
  - Failed quality floor (`qualityFloorPassed: false`, for example `low-quality-text`): slot verdict `unreadable`, `flag: 'low-quality-text'`; no adapter call is made.
  - Quote absent from the capture (including a hallucinated locator): rejected as `not-stated` with `flag: 'span-not-found'`; never stored as `supported` and no adapter call is made.
  - Matched span: records exact UTF-8 `startByte` and `endByte`, `page`/`pageEnd`, `startLine`/`endLine`, and the exact raw capture bytes in `span.quote`. Multilingual matching may fold accents and letter forms through `normalise`, but the stored `span.quote` is always the original capture byte slice.

### Stage 2: blind judging and aggregation

- **Questions**: `buildAlignmentQuestions` emits one `slot:<slot>` question per located slot. Pass `includeNoulChecks: true` to add a companion `noul:<slot>` question per slot.
- **Aggregation**: `aggregateAlignmentVerdict` combines slot verdicts in a fixed order:
  1. any `contradicted` slot yields `contradicted`;
  2. all `unreadable` (or no slots) yields `unreadable`;
  3. all `supported` yields `supported`;
  4. any `supported` or `partly` yields `partly`;
  5. otherwise `not-stated`.
- **Cross-family disagreement**: when two or more configured adapters from **different families** disagree on a record, every emitted record for that pair carries `disagreement: true` and `policyRoute: 'desk'`, regardless of thresholds. Two adapters from the same family are not treated as cross-family disagreement.
- **Optional calibration policy**: `routeAlignmentRecord` applies thresholds (`autoAccept`, `autoReject`, `routeDisagreementsToDesk`) when a policy is supplied. Without a policy, or for `partly`, `not-stated`, `unreadable`, low-confidence accepts, or non-extreme contradictions, the default route is `desk`. Only a `supported` verdict at or above `autoAccept` routes to `auto-accept`, and only a `contradicted` verdict at or above `autoReject` routes to `reject`. Policy presets and golden hashes come from calibration sessions (`policy.preset`, `policy.goldenHash`).

## 7. CLI reference (`deepepisteme align`)

```bash
npx deepepisteme align <dir> --run <name> --captures <capturesDir> \
  [--out <file.jsonl>] [--adapter <gemini|jev|local>] \
  [--policy <file.json>] [--dry-run] [--limit N] [--ids a,b]
```

Options and behavior:

- `--run <name>` is required and validated against path traversal.
- `--captures <capturesDir>` is required and points at the Capture Store written by `deepepisteme capture`.
- `--adapter <name>` accepts `gemini`, `jev`, or `local`, and supports comma-separated lists such as `--adapter gemini,jev`. A live run (without `--dry-run`) requires at least one adapter.
- `--out <file.jsonl>` selects the append-only output file; it defaults to `<deployment-dir>/alignments/<run>.jsonl`. It must resolve outside `<deploymentDir>/data/`; an output path inside `data/` exits 2.
- `--policy <file.json>` loads a JSON `AlignmentPolicy` for threshold routing.
- `--dry-run` builds Stage 1 candidate windows, counts slots and estimated questions and input tokens, makes zero network calls, and writes no file. It works without `--adapter`.
- `--limit N` and `--ids a,b` restrict the run to a subset of records.
- Exit codes: `0` on success, `1` on a runtime failure such as a corrupted JSONL line, `2` on usage errors (missing `--run` or `--captures`, unknown adapter, non-dry-run without `--adapter`, or `--out` inside `data/`).

### Append-only resumability

Output is one JSON object per line, keyed by `(record.kind, record.id, sourceId, captureHash, modelId, rubricHash)`. Re-running the same command skips keys already present in the JSONL (`skippedResumed`, zero adapter calls) and appends only missing keys. Adding a new adapter family later evaluates only the new adapter's keys and marks cross-family disagreement when the new verdict conflicts with a previously written row for another family. A malformed or corrupted JSONL line fails loudly and names the line number instead of overwriting the file.

## 8. Programmatic API

Import from `deepepisteme/ops`:

- **Decision adapters**: `createGeminiDecisionAdapter`, `createJevDecisionAdapter`, `createLocalDecisionAdapter`, `createMockDecisionAdapter`, `DecisionAdapterError`, `validateDecisionQuestions`, `parseAndValidateOutcomes`.
- **Alignment runner**: `runAlignment`, `defaultSlotDecomposer`, `buildAlignmentQuestions`, `aggregateAlignmentVerdict`, `routeAlignmentRecord`, `alignmentRubricHash`, `alignmentResumeKey`, `assertOutsideDataDir`, `validateRunName`, `loadCaptureIndex`, `locateCandidateWindow`, `MISSING_CAPTURE_HASH`, `ALIGNMENT_VERDICT_CHOICES`.

## 9. Perturbation benchmark

The perturbation benchmark is a zero-annotator-cost adversarial mutation suite for stress-testing alignment models before trusting them on real corpora. It derives base pairs from a deployment's records and verified Capture Store passages, mutates one slot at a time into a known-wrong claim, and measures whether each decision adapter catches the contradiction without inventing spans. Because the expected verdicts come from the mutation itself, no human annotators are needed, and every run is reproducible from fixed inputs.

### Mutation families and single-slot invariant

A generated suite is balanced across four mutation families:

- `entity-swap`: replaces an entity, holder, institution, or other attribute with a different value, so the mutated claim contradicts the source (`expectedVerdict: 'contradicted'`).
- `date-shift`: shifts an ISO date across a month or year boundary to a calendar-valid alternative (including leap-year handling for February 29), producing a contradiction (`expectedVerdict: 'contradicted'`).
- `role-or-number-flip`: alters a role or numeric value (a numeric sign or magnitude flip), producing a contradiction (`expectedVerdict: 'contradicted'`).
- `negation-or-hedge-drop`: either negates an event (`event-negation`, `expectedVerdict: 'contradicted'`) or drops a hedge qualifier (`hedge-drop`, `expectedVerdict: 'partly'`).

Every non-control case mutates strictly one slot. The case records both `baseSlots` and the resulting `slots`; the slot count is unchanged, exactly one slot differs, and `mutatedSlot`, `mutatedSlotIndex`, `originalValue`, `mutatedValue`, `originalSentence`, and `mutatedSentence` identify the single edit. Optional clean positive controls (`includeControls`, `controlCount`) add unmutated base cases that must be judged `supported`, guarding against adapters that answer `contradicted` indiscriminately.

### Release bars

An adapter run is evaluated against two release bars:

- `contradictionRecall >= 0.90` on contradiction cases (the `CONTRADICTION_RECALL_BAR` constant).
- `spanNotFoundRate < 0.01` on located slots (the `SPAN_NOT_FOUND_BAR` constant). Any adapter with a span-not-found rate at or above 1% is hard-disqualified (`disqualified: true`, `passedBars: false`) even if its verdict accuracy is otherwise perfect, because ungrounded quotations break the span-verification guarantee.

Only an adapter that passes both bars without disqualification reports `passedBars: true`.

### Reproducibility and provenance

Suite generation is deterministic: fixed seeds (default `20261220`) and a fixed mutation count (default `3000`) produce the same cases, and the suite carries a frozen SHA-256 `suiteHash` computed over its schema version, seed, dataset hash, counts, and cases. JSONL serialization round-trips the suite and re-validates the hash, so tampering with any case field fails parsing.

Every benchmark report records full provenance so rankings can be audited and compared:

- `suiteHash`, `seed`, and `datasetHash` bind the report to the exact suite and input dataset.
- `rubricHash`, `modelId`, and `modelFamily` bind each adapter result to the judging rubric and model identity.
- Per-adapter metrics include a 5x5 confusion matrix over `supported`, `partly`, `contradicted`, `not-stated`, and `unreadable` (expected versus predicted), `contradictionRecall`, `spanNotFoundRate`, `passedBars`, `disqualified`, per-family breakdowns, and latency percentiles (`p50LatencyMs`, `p95LatencyMs`).
- When optional adapter pricing is supplied (`pricing`), reports include finite estimated cost fields (`estimatedCostUsd` and `estimatedCostPer1kSlotsUsd`); otherwise `estimatedCostUsd` is `0` and `estimatedCostPer1kSlotsUsd` is `null` (or `0` in `--dry-run`).

### CLI reference (`deepepisteme perturb`)

```bash
npx deepepisteme perturb generate <dir> --captures <capturesDir> \
  [--count 3000] [--seed 20261220] [--controls N] --out <suite.jsonl>

npx deepepisteme perturb run --suite <suite.jsonl> \
  --adapter <mock|gemini|jev|local> [--concurrency N] \
  [--pricing <file.json>] [--dry-run] \
  [--out <report.json>] [--markdown <report.md>]
```

- `perturb generate` extracts base pairs from `<dir>` and `<capturesDir>`, generates the balanced suite, and writes one JSONL line per case to `--out`. The output path must stay outside `<dir>/data/`; a path inside canonical data exits 2. `--controls N` adds `N` clean positive controls.
- `perturb run` loads a suite written by `perturb generate`, evaluates one or more adapters (`mock`, `gemini`, `jev`, `local`), and writes optional JSON (`--out`) and Markdown (`--markdown`) reports.
- `--dry-run` counts slots, estimates questions and input tokens, reports `$0` estimated cost, and makes zero network calls and zero adapter calls.
- `--pricing <file.json>` supplies optional per-token prices so the report can estimate cost per run and per 1,000 slots.
- Exit codes: `0` on success (or `--dry-run`), `1` when any evaluated adapter fails release bars or is disqualified, or on a runtime failure such as a corrupted or tampered suite file, and `2` on usage errors (missing `--suite`, unknown adapter, invalid count or seed, or an output path inside `data/`).

### Programmatic API

Import from `deepepisteme/ops`:

- **Constants**: `DEFAULT_PERTURBATION_SEED`, `DEFAULT_PERTURBATION_COUNT`, `CONTRADICTION_RECALL_BAR`, `SPAN_NOT_FOUND_BAR`, `PERTURBATION_SCHEMA_VERSION`, `PERTURBATION_FAMILIES`.
- **Suite generation and serialization**: `extractBasePairsFromDeployment`, `generatePerturbationSuite`, `computeSuiteHash`, `serializePerturbationSuiteJsonl`, `parsePerturbationSuiteJsonl`, `writePerturbationSuite`, `readPerturbationSuite`.
- **Benchmark runner and reports**: `runPerturbationBenchmark`, `formatPerturbationReportMarkdown`, `formatPerturbationReportJson`.

### Offline validation versus empirical rankings

The repository's offline tests validate the benchmark harness end to end with mock adapters: deterministic 3,000-case suite generation, single-slot invariants, JSONL round-tripping and tamper detection, strong, weak, and span-hallucinating adapter behavior, dry-run zero-call guarantees, report formatting, and CLI exit codes and reproducibility. They make zero network calls and prove the harness and bars work, not which real model ranks highest. Empirical model rankings require live API or local-server runs against a generated suite, and any published ranking should be recorded with its full provenance (`suiteHash`, `seed`, `datasetHash`, `rubricHash`, `modelId`, `modelFamily`) and pricing settings so it can be reproduced.
