# Optional Community (Agora) and Survey (Studies) Layers

DeepEpisteme keeps its core `kernel` and `atlas` layers completely free of user accounts, databases, and public intake logic. Deployments that want community corrections or pre-registered public surveys opt in through two standalone subpaths:

- `deepepisteme/agora`: Corrections register, conflict tier rule, proposal state machine, mode gate, trust ladder, rate limiting, and splicer bridge.
- `deepepisteme/studies`: Pre-registered survey instruments, content-hash freezing, append-only commitment ledgers, deterministic exclusion filtering, aggregation, and inter-annotator kappa.

Neither subpath adds any runtime dependency beyond `zod` and `node:crypto`, and neither touches your `data/*.yaml` files or `meta.datasetHash` until a maintainer explicitly merges an accepted edit.

## 1. Agora: public corrections and community governance (`deepepisteme/agora`)

The Agora layer implements the core invariants of the Agora corrections specification:

1. **Only the compiler changes the graph.** Community proposals never write directly to `data/`. Accepted proposals flow through `applyProposalToYaml` (backed by `engine.splicer`) into a pull request checked by `deepepisteme check`.
2. **A weaker source never overwrites a stronger one.** `classifySourceConflict(recordStrongestTier, newSourceTier)` enforces the tier rule: a stronger source (lower tier number) yields `supersede`, while a weaker or equal source yields `dispute` so both readings stay published.
3. **Nothing decided is erased, and contributor identities stay out of git.** Every decision (applied, rejected, dispute recorded, dispute resolved, or removed) is appended to a hash-chained `ledger/corrections.jsonl` register outside `data/` using `origin_class` only (never personal emails or handles). `verifyRegisterChain` proves sequence continuity and SHA-256 `prev_hash` / `hash` integrity; `buildCorrectionsIndex` groups verified lines by `kind:id` for zero-JS `/e/` record pages.
4. **Full 14-state workflow and self-review blocks.** `canTransition`, `assertTransition`, and `TERMINAL_PROPOSAL_STATES` enforce legal transitions across all 14 states (`submitted`, `screened`, `declined`, `open`, `needs-source`, `withdrawn`, `lapsed`, `accepted`, `disputed`, `rejected`, `applied`, `stale`, `superseded`, `closed`). `sweepLapsedProposals` expires stale reviews on the write path with no cron job. `assertReviewerNotAuthor` prevents any reviewer from deciding their own proposal.
5. **Anonymous-first community gates.** `isModeAllowed` enforces `off`, `read-only`, `beta`, and `open` modes; `DEFAULT_TRUST_POLICY` allows screened anonymous keys (level `0`) to file `erratum`, `supersede`, `dispute`, and `add-source` while reserving `add-record`, `regrade`, and `resolve-dispute` for level `2` (level `3` is manual-only); `createRateLimiter` provides closure-isolated sliding-window limits; `checkSubmissionAbuse` catches honeypot and duplicate spam.

### Wiring a deployment server onto `deepepisteme/agora`

Keep databases, HTTP routing, and anonymous identity keys inside your deployment (for example Cloudflare Workers + D1, SQLite, or Postgres) and call `deepepisteme/agora` at three boundaries:

1. **On submission**: check `isModeAllowed`, `canPerformWithTrust`, `rateLimiter.check`, and `checkSubmissionAbuse` before storing a proposal row in `submitted` or `open`.
2. **On review**: check `assertReviewerNotAuthor` and `assertTransition(current, next)`, and use `classifySourceConflict` when comparing tiers so weaker sources become `disputed` instead of overwriting stronger records.
3. **On apply & build**: apply accepted edits through `applyProposalToYaml`, append the hash-chained line to `ledger/corrections.jsonl` via `createRegisterLine`, verify the chain in CI with `verifyRegisterChain`, and render per-record correction history on `/e/<id>/` via `buildCorrectionsIndex`.

### Agent-Accessible Agora Protocol

Deployments may opt in to a machine-readable contribution contract for external AI agents by adding an `agora` block to `site.json` (or passing the equivalent `config.agora` override to `buildSite`). When Agora is disabled, or enabled with `enabled: false`, no discovery files are emitted and `llms.txt` plus `meta.datasetHash` stay identical to a build without Agora. When enabled, the site emits `/.well-known/deepepisteme-agora.json` (`deepepisteme.agora/1.0`) and appends a `## Agora Contributions` section to `llms.txt`. The manifest advertises the intake endpoint, mode, allowed intents, trust thresholds, hold window, posting budgets, proof-of-work settings, and strict JSON schema, using `buildAgoraDiscoveryManifest` and `renderAgoraLlmsSection`.

Agent submissions use strict provenance and authentication:

- **Signed envelopes.** Keys come from `generateAgentKeyPair` (Ed25519). `signAgentSubmission` signs the canonical payload bytes (`canonicalSignedPayloadBytes`), and `parseEd25519PublicKey` accepts either hex or PEM public keys. Proposals and register lines record optional `actor: 'human' | 'agent'` and `agent_client` metadata; omitted fields keep existing hashes and JSON shapes unchanged.
- **Proof of work.** Anonymous and agent writes may require SHA-256 hashcash (`sha256-hc/1`) via `createPowChallenge`, `solvePowChallenge`, and `verifyPowSolution`, with a default difficulty of 18 bits. Challenge reuse is rejected by nonce and digest replay checks.
- **Hold windows and posting budgets.** `DEFAULT_HOLD_WINDOW_MS` enforces cooling timers before a `submitted` proposal may advance (`getHoldWindowMs`, `computeHoldUntil`, `isHoldExpired`, `checkHoldWindow`, `assertCanAdvanceFromHold`). `createPostingBudget` applies closure-scoped per-key and global window limits atomically, so a rejected request never consumes the other bucket.
- **Evidence-first intake.** Every `actor: 'agent'` proposal must cite at least one source or carry a non-blank `evidencePassage`, otherwise intake returns `AGENT_SOURCE_REQUIRED` (covering `erratum`, `supersede`, `dispute`, and `add-source` at level 0). Agent comments without evidence return `AGENT_COMMENTS_DISABLED` unless the deployment sets `allowUnbackedAgentComments: true`.
- **Strict boundaries.** `AgentProposalPayloadSchema` and `SignedAgentSubmissionSchema` reject undeclared fields and enforce bounded lengths. Intake rejects executable markup, `javascript:` URLs, control characters, prototype-pollution keys, and attempts to set `verification` directly with `UNSAFE_CONTENT`. Trust thresholds, mode gates, deployment ids, timestamps, honeypots, and duplicate bodies are all checked before a proposal enters the hash-chained intake ledger.

Use `createAgoraIntakeHandler(config)` or the stateless `handleAgoraSubmission(rawRequest, config, state?, nowMs?)` to expose an intake endpoint in a local Node server, worker runtime, or static deployment adapter. Discovery and submission helpers `discoverAgoraManifest` and `submitAgoraProposalToEndpoint` accept an injectable `fetchImpl` for offline tests. From the CLI:

```bash
deepepisteme agora discover <url-or-manifest-file>
deepepisteme agora propose <endpoint-or-built-site-dir> --key <key-file> \
  --intent erratum --record claim:rec-1 --source https://example.org/doc \
  --reason "The cited source states the corrected value" \
  --agent-client my-agent/1.0 --difficulty 12 [--manifest <url-or-file>]
```

`--key` accepts a PEM private key or a JSON key file carrying `privateKeyPem`. `agora discover` accepts a manifest file or a site URL and resolves the well-known manifest path; `agora propose` fetches discovery from an endpoint URL when no `--manifest` is given. Use `--dry-run` to print the signed submission envelope without sending it. The command exits `0` on a successful receipt and `1` when the endpoint rejects the proposal.

### Example: hash-chained corrections register (zero database)

```ts
import {
  classifySourceConflict,
  createRegisterLine,
  verifyRegisterChain,
  correctionsForRecord
} from 'deepepisteme/agora';

// A tier-3 press report challenging a tier-1 filing becomes a dispute, never a silent overwrite.
const conflict = classifySourceConflict(1, 3); // 'dispute'

const line1 = createRegisterLine('genesis', 1, {
  id: 'corr-2026-001',
  date: '2026-06-01',
  target: { kind: 'position', id: 'pos-director-2025' },
  intent: conflict,
  outcome: 'dispute-recorded',
  origin: 'community',
  changes: [{ field: 'start', old: '2025-01-15', new: '2025-02-01' }],
  sources: ['press-2025-02'],
  reason: 'Press report cites February start; primary filing states January 15. Recorded as open dispute.',
  decided_by: 'maintainer'
});

const check = verifyRegisterChain([line1]); // { ok: true, errors: [] }
const history = correctionsForRecord([line1], 'position', 'pos-director-2025');
```

## 2. Studies: pre-registered surveys and commitment ledgers (`deepepisteme/studies`)

When a deployment runs public surveys, citizen-budget allocations, or inter-annotator reliability studies alongside its corpus, `deepepisteme/studies` enforces methodological transparency before and after data collection:

1. **Pre-registered instrument freeze (`freezeInstrument`, `verifyFrozenInstrument`).** Questions, answer scales, and exclusion rules are validated with `StudyInstrumentSchema` and hashed into a canonical SHA-256 `hash`. Editing a question or relaxing an exclusion rule after launch changes the hash immediately.
2. **Append-only commitment ledger (`createCommitmentEntry`, `verifyCommitmentLedger`).** Every reporting period logs `received`, `withdrawn`, `replaced`, and `stored` counts linked by `prev_digest` and `digest`. `verifyCommitmentLedger` fails loudly if `received - withdrawn - replaced !== stored`, if periods regress, or if any entry was tampered with.
3. **Transparent exclusions and deterministic aggregation (`applyExclusions`, `aggregateStudy`).** Exclusions (`withdrawn`, `too-fast`, `incomplete`, `failed-attention`, `duplicate` replacement keeping the latest submission) are applied deterministically and published as explicit counts beside every summary distribution (option counts, shares, mean, median, min, max).
4. **Inter-annotator reliability (`cohensKappa`, `fleissKappa`).** Pure TypeScript implementations for two-rater and multi-rater agreement scoring over blinded coding runs.

### Example: freeze, verify commitment ledger, and aggregate

```ts
import {
  freezeInstrument,
  createCommitmentEntry,
  verifyCommitmentLedger,
  aggregateStudy
} from 'deepepisteme/studies';

const frozen = freezeInstrument({
  id: 'priority-survey-2026',
  version: '1.0.0',
  title: 'Community Priority Allocation 2026',
  design_type: 'allocation-online',
  published_at: '2026-06-01',
  allocationTotal: 100,
  questions: [
    { id: 'q-transit', prompt: 'Share for public transit (%)', type: 'allocation', min: 0, max: 100, required: true }
  ],
  exclusions: { minDurationSeconds: 15, requireComplete: true, dropDuplicates: true }
});

const commit1 = createCommitmentEntry('genesis', {
  study_id: frozen.instrument.id,
  period: '2026-06',
  instrument_hash: frozen.hash,
  received: 120,
  withdrawn: 2,
  replaced: 5,
  stored: 113
});

const ledgerCheck = verifyCommitmentLedger([commit1]); // { ok: true, errors: [] }
const summary = aggregateStudy(frozen.instrument, []);
```
