# DeepEpisteme

[![CI](https://github.com/deepontology/deepepisteme/actions/workflows/ci.yml/badge.svg)](https://github.com/deepontology/deepepisteme/actions/workflows/ci.yml)

> **Status: pre-stabilization.** DeepEpisteme is a young, pre-stabilization
> project. APIs, CLI flags, schemas, and export formats may change between
> releases, and explicit compatibility or stability guarantees are not promised
> yet. The `2.5.1` version line continues the existing `2.x` sequence without
> resetting to `0.x`.

DeepEpisteme is an open-source epistemic engine for evidence-graded knowledge
ledgers: the machinery that separates a documented fact from a press report, a
reasoned inference, or a circulating claim at build time, not at reading time.
Everything about one subject is a deployment (data and configuration, never
engine code).

The repository ships two complete example deployments: a country power map
(`examples/ruritania/`) and a real-world AI industry ledger (`examples/deepslop/`,
370 citation-backed records plus 6 presentation group layers, with zero country furniture), plus a project
scaffolder (`init` with `minimal`, `country`, `ai`, and `finance` templates), a
zero-dependency static site generator (`site`), a local Verification Desk
(`serve --desk`), optional community corrections (`agora`) and pre-registered
survey (`studies`) modules, and portable AI subagent blueprints (`docs/agents/`).

## Launch a deployment in 60 seconds

```bash
npx deepepisteme init my-ledger --template ai --name "My Ledger"
cd my-ledger && npm install
npm run check
npm run site
npm run serve   # local preview + human Verification Desk at /_desk
```

Available templates: `minimal` (kernel-only), `country`, `ai`, and `finance`.
Every scaffolded project includes `deployment.ts`, `site.json`, starter YAML
under `data/`, a `data/contrib/` candidate outbox, `AGENTS.md`, four tailored
subagent blueprints under `agents/`, and a GitHub Actions workflow.

2.0.0 is the first public release; 0.x and 1.0.0 were internal releases during the extraction.

## Documentation

Full guides live under [docs/](docs/README.md):

- [Getting Started](docs/getting-started.md): from zero to a validated corpus and live static website in 10 minutes.
- [Deployment Guide](docs/deployment-guide.md): modeling a country, industry, or community archive with `deployment.ts`, `extraKinds`, and `extraRules`.
- [The Claim Envelope](docs/envelope.md): field-by-field reference for `confidence`, `basis`, `verification`, `sources`, `review`, and `disputes`.
- [UI Starter Kit](docs/ui-starter.md): customizing `site.json`, editorial themes, Explore, Timeline, Network, Methodology, and zero-JS `/e/<id>` pages + JSON twins.
- [Operations Guide](docs/ops-guide.md): link/excerpt `precheck`, human Verification Desk (`serve --desk`), canonical `diff`, and CI gates.
- [Agora and Studies](docs/agora-and-studies.md): opt-in hash-chained public corrections (`deepepisteme/agora`) and pre-registered surveys, commitment ledgers, and kappa (`deepepisteme/studies`).
- [Architecture](docs/architecture.md): module boundaries, zero-global-state guarantees, and hash determinism.
- [Agent-Ready Guide](docs/agent-guide.md) and [Subagent Blueprints](docs/agents/README.md): epistemic invariants and portable `researcher`, `editor`, `auditor`, and `site-builder` role definitions.
- [Alignment Guide](docs/alignment-guide.md): opt-in two-stage claim-source alignment (`DecisionAdapter`, `capture`, `slots`, `align`) and blind 60-record calibration.
- [Ecosystem Interoperability and Schema Guide](docs/interop-guide.md): compiled JS packaging, JSON/YAML deployments, Draft 2020-12 JSON Schema generation, FollowTheMoney/JSON-LD/CSV/Markdown/CSL-JSON/BibTeX interop, and Python client (`bindings/python/`).
- [Knowledge Graph Integration Guide](docs/kg-integration.md): bolting DeepEpisteme onto existing Neo4j/RDF/investigative stacks via ontology and SHACL contracts, JSON-LD/PROV-O and evidence-graph exports, and safe MCP access for agents.
- [MCP Server Guide](docs/mcp-guide.md): zero-dependency stdio JSON-RPC 2.0 MCP server (`deepepisteme mcp`).
- [Changelog](CHANGELOG.md): release boundaries and notes (shipped inside the npm package), including what shipped in `2.5.0` versus unreleased `2.5.1`.
- [Roadmap](ROADMAP.md): progressive opt-in architecture, shipped `v2.2`/`v2.3`/`v2.5` milestones, `v2.4` tooling vs open empirical baselines, and `Horizon / RFC`.

## The three stages

| Stage | Input | Output |
|---|---|---|
| parse | records as loaded from YAML, the exception register | typed records, findings from the schema-level checks |
| resolve | typed records | the id index, the derived basis of every claim record |
| validate | resolved records | findings from every rule in the register |

`engine.check(raw, register?)` runs all three and returns `{ ok, findings }`.
A finding is a rule id, a severity, the record and one sentence. The run is
not ok when any finding is an error. Warnings are returned and never dropped.

`engine.successions(resolved, { gapYears, overlapYears })` derives the succession
chain of every non-seated role (V24): each position's predecessor and successor,
the handovers that left a gap, and the holders who certainly overlapped. It is a
derivation, not a rule. The thresholds are the caller's, published beside the
counts so the counts can be recomputed, and no finding is raised.

## The layers

| Layer | What belongs in it |
|---|---|
| kernel | What any evidence-graded ledger needs: the time model, the basis ladder, the claim envelope, reviews and disputes, the exception register, the rule runner, canonical bytes and the dataset hash, the splicer, encoding and origin checks, and the source, question, hypothesis and verification kinds. `src/kernel/` |
| atlas | Opt-in power-map and institutional layer: seventeen record kinds under `src/atlas/kinds/`, default vocabulary and extensible taxonomies, rules under `src/atlas/rules/`, succession chains, narrative consistency, and the bilingual entity matcher. Set `atlas: { include: false }` for kernel-only deployments. |
| ops | Operational harness: deployment loader, canonical `diff`, live URL/excerpt `precheck`, generalized Verification Desk, and project scaffolder (`init`). `src/ops/` |
| site | Zero-dependency archival-editorial static site generator (`buildSite`) and local preview + Verification Desk HTTP server (`serveSite`). `src/site/` |
| agora | Opt-in public corrections register: typed proposals, workflow transitions, hash-chained `corrections.jsonl`, trust policies, rate limits, and splicer application. `src/agora/` |
| studies | Opt-in pre-registered survey instruments: frozen instrument hashing, digest-chained commitment ledger, deterministic exclusions, aggregation, and Cohen's / Fleiss' kappa. `src/studies/` |
| publish | Citable file-tier release trees (`deepepisteme.api/1.0`): per-record wrappers, evidence graph exports, `SHA256SUMS`, `CITATION.cff`, and offline verification. `src/publish/` |
| interop | Pure external format adapters: FollowTheMoney NDJSON (OCCRP Aleph / OpenSanctions), Schema.org + PROV-O JSON-LD, CSV/TSV, Obsidian/Markdown frontmatter vaults, and CSL-JSON / BibTeX. `src/interop/` |
| mcp | Zero-dependency stdio JSON-RPC 2.0 Model Context Protocol server for read-only corpus queries and `data/contrib/` candidate drafting. `src/mcp/` |
| deployment | One subject: languages, primary-source vocabulary, registries, bounding box, reviewer labels, matcher word lists, custom `extraKinds` and `extraRules`. A deployment is an object (`deployment.ts`, `.mjs`, `.js`, `.json`, or `.yaml`), never engine code. |

Nothing is module state. `createEngine(deployment)` returns functions closed
over one deployment, so two engines in one process cannot see each other.

## Writing a deployment

A deployment is one object, validated by `createEngine` before anything runs
(a malformed deployment is a programming error, not a finding). The example
to copy is `examples/ruritania/deployment.ts`.

- `name`, `time` (`floor`, `cutoff`, `beforeWindowYears`, `approxSlackDays`)
- `translatedLocales` (optional, defaults to empty), `sourceLanguages` (non-empty, no duplicates)
- `defaultSourceLanguage` (optional, defaults to `en`; must be one of `sourceLanguages`)
- `gazette` (optional): `vocabulary` and `sourcePrefixes`, what counts as a primary source. `primarySource` is an alias with the same shape. When both are omitted, the primary-source check is disabled
- `registry` (optional): `label`, `idLabel` and the `registries` a company registration may name; when omitted, no registries are named
- `bbox` (optional, validated when present: finite numbers, `-180 <= lonMin <= lonMax <= 180`, `-90 <= latMin <= latMax <= 90`)
- `reviewerLabels` (optional, defaults to empty), `index` (optional, defaults to `atlasDefaults.index`: the basis discount weights)
- `atlas` (optional, defaults to `{ include: true }`): set `atlas: { include: false }` to build an engine with only the kernel kinds and rules
- `vocabulary`: required when the atlas is included, optional when it is not. Starts from `atlasDefaults.vocabulary`, extended or trimmed. `layers`, `institutionTypes` and `relationshipTypes` must be non-empty and `edgeDirection` must match `relationshipTypes`; `influenceChannels`, `agreementKinds`, `placeKinds` and `regionKinds` may be empty or omitted
- `taxonomies` (optional): override lists such as `eventCategories`, `contractKinds` or `companyStatuses`; each provided list must be non-empty with no duplicates
- `moneyYearRange` (optional): `{ min, max }` finite integers with `min <= max`; defaults to `DEFAULT_MONEY_YEAR_RANGE`
- `matcher` (optional, each list defaults to empty): `particles`, `functionWords`, `splittablePrefixes`, `surnameHeads`
- `matcherOptions` (optional): default matcher options, merged under the options of each `engine.match` call
- `extraKinds`, `extraRules`: kinds and rules only this deployment has. An extra kind may not reuse a kernel kind name, or an atlas kind name when the atlas is included. A claim-bearing extra kind may set `requiresSources: true` to require a cited source (V12), and may set `dated` to receive full interval resolution

A deployment directory carries `deployment.ts` (default-exporting the
object) and `data/`, one YAML list per registered kind named by the kind's
`file` field; a missing file is zero records, not a failure. Records may
break a named rule on purpose until a date: list them in
`data/source-exceptions.yaml` with a rule, a deadline and a reason, and the
engine reports the entry when its deadline passes instead of silently
dropping it.

## CLI commands

```bash
npx deepepisteme init <dir> --template <minimal|country|ai|finance> --name "<Name>"
npx deepepisteme check examples/ruritania
npx deepepisteme check examples/deepslop
npx deepepisteme build examples/ruritania --out dist
npx deepepisteme site examples/deepslop --out dist-site
npx deepepisteme serve examples/deepslop --port 4173 --desk
npx deepepisteme diff before/dataset.json after/dataset.json
npx deepepisteme precheck examples/deepslop --out precheck.jsonl
npx deepepisteme capture examples/deepslop --out captures
npx deepepisteme slots examples/deepslop event:ev-alexnet-2012
npx deepepisteme align examples/deepslop --run dry --captures captures --dry-run
npx deepepisteme calibrate prepare examples/deepslop --alignments alignments.jsonl
npx deepepisteme calibrate fit examples/deepslop --preset balanced
npx deepepisteme calibrate check examples/deepslop --alignments new-alignments.jsonl
npx deepepisteme perturb generate examples/deepslop --captures captures --out suite.jsonl
npx deepepisteme perturb run --suite suite.jsonl --adapter mock --dry-run
npx deepepisteme release-tree examples/ruritania --release 2026.06 --kinds event
npx deepepisteme release-verify release
npx deepepisteme agora discover <url-or-manifest-file>
npx deepepisteme agora propose <endpoint-or-dir> --key key.pem --intent erratum --record kind:id --source https://example.org/doc --reason "..."
npx deepepisteme schema examples/ruritania --out schemas
npx deepepisteme schema examples/ruritania --format ontology --out ontology.json
npx deepepisteme schema examples/ruritania --format shacl --out shapes.jsonld
npx deepepisteme export examples/ruritania --format ftm --out ruritania.ftm.jsonl
npx deepepisteme import examples/ruritania --format ftm --in ruritania.ftm.jsonl
npx deepepisteme mcp examples/ruritania
```

- `init`: scaffolds a runnable deployment (`deployment.ts`, `site.json`, starter `data/*.yaml`, `AGENTS.md`, `agents/*.md`, `data/contrib/`, CI workflow).
- `check`: loads the deployment, parses, resolves, and validates every record; exits `0` when there are no errors (warnings may be printed and are counted in the success line), `1` on validation errors, and `2` when the directory is not a deployment.
- `build`: runs `check`, fails closed without writing on any error, and emits `dataset.json` (with canonical `datasetHash`), `sources.csv`, `interval-trims.json`, and `llms.txt` into `--out` (default `<dir>/dist`).
- `site`: runs `check` and generates the complete zero-dependency static website (Overview, Explore + Inspector, Events 3-face Growth-Rings/Timeline/List, Timeline, Network 3-mode Map/Dots/Matrix, 3D Orthographic Globe, 6-Index Rankings with live weight sliders, Methodology, global `Cmd+K` / `/` Search Palette, zero-JS `/e/<slug>/` pages + `/e/<slug>.json` twins, `sitemap.xml`, `llms.txt`, and dataset exports) into `--out` (default `<dir>/dist-site`).
- `serve`: builds the site and serves it over local HTTP (`127.0.0.1`); pass `--desk` to mount the human Verification Desk at `/_desk`.
- `diff`: prints a canonical semantic diff between two `dataset.json` files (ignoring `meta.generated`).
- `precheck`: fetches cited source URLs, checks HTTP status and cited excerpts (falling back to Wayback snapshots on dead URLs), and emits JSONL.
- `capture`: fetches cited source URLs into a content-addressed local store (`captures/<sha256>/`) with optional multilingual OCR (`--ocr-en`, `--ocr-lang`), table extraction (`--tables`), and byte-offset span verification.
- `slots` and `align`: decompose a record into deterministic atomic slots and run opt-in two-stage claim-source alignment against a Capture Store (see [docs/alignment-guide.md](docs/alignment-guide.md)).
- `calibrate prepare|fit|check`: run the 60-record blinded calibration workflow, fit threshold presets, freeze `golden-60.jsonl`, and regression-check new model outputs.
- `perturb generate|run`: generate and run synthetic perturbation suites against decision adapters.
- `release-tree`: runs `check`, then publishes the dataset into a citable file tier under `release/v1/<release>/` (default `<dir>/release/v1/<YYYY.MM>`): per-record wrapper documents (`deepepisteme.api/1.0`, claim/envelope/derived split), cited sources, indexes, bulk JSONL/CSV, the evidence graph (`bulk/evidence-graph.jsonl.gz`: record/source/passage/decision nodes and cites, rests_on, passage_of, republished_by, disputes, supports, decided and domain-link edges), `bulk/dataset.json.gz`, `changes.jsonl` against the previous release when one is found, `manifest.json`, `SHA256SUMS` and `CITATION.cff`, plus `releases.json` and `v1/latest.json` pointers beside the trees. `--kinds` picks the claim kinds shipped (default: every claim kind with records); `--force` rebuilds an existing tree. Hosting and uploading the tree are the adopter's step; the tree itself is immutable once published.
- `release-verify`: recomputes every hash, checksum and resolution rule in a release tree (or every tree under a `v1/` release root) from the files alone; exits `0` only when the tree verifies clean.
- `agora discover|propose`: discover an opt-in Agent-Accessible Agora manifest (`/.well-known/deepepisteme-agora.json`) and submit Ed25519-signed, proof-of-work-backed proposals (see [docs/agora-and-studies.md](docs/agora-and-studies.md)).

The same publisher is `engine.publish` in code (`deepepisteme/publish` for the standalone verifier and types): `projectRecord`, `recordHash`, `envelopeHash`, `recordsRoot`, `buildReleaseTree`, `writeReleaseTree`. Deployment values (base URL, licence, deployment id) come from `deployment.publish` or per-call options. The JSON Schemas live in `schemas/api/v1/`.

## Adding a rule

1. One file per rule or small family under `src/atlas/rules/` (kernel rules
   live in `src/kernel/rules.ts`). A rule is a frozen value: `id`, `title`,
   `layer`, `severity`, `needs` ('parsed' or 'resolved') and `run(ctx)`.
2. Register it in `ATLAS_RULES` in `src/atlas/rules/index.ts`. The register
   order is the order findings are reported in.
3. In `test/atlas-rules.ts`, a failing fixture and a control that differs
   from it by exactly one field, and one run through `engine.check`.
4. Add its row to the table below; `test/readme.ts` fails until the table
   matches `engine.rules`.

## The rule register

Every rule the engine runs, in register order. A numbered id missing from
this table does not run in the engine.

| Id | Rule |
|---|---|
| V12 | Every claim record cites at least one source, or is a live exception |
| V25 | A grade-A claim record cites a tier-1 or tier-2 source, or is a live exception |
| V27 | A basis override carries a review, reasoning, a falsifier where owed, a source and a reason |
| V33 | A record marked verified carries a desk-stamped source-check review record (role label, not authenticated identity) |
| V26 | Multi-source corroboration matches computed independent origin count from evidence lineage |
| V34 | Alignment spans match the captured source bytes |
| V35 | Contradicted alignment findings are flagged for human review |
| V36 | Every cited source id resolves to a source record |
| V4 / V5 | A contract award value is attributed or backed by a tier-1 or tier-2 source |
| V10 | A place has a parent region, a real owner if it names one, and coordinates for the map |
| V16 | Duplicate relationships on the same key with overlapping intervals fail |
| V17 | A rupture event not linked into the causal graph is flagged |
| V8 | A cause cannot begin after its consequence, and a causal cycle fails |
| V3 | Company registration numbers are valid and unique |
| V11 | Events with no participants, organisations, documents or recorded disputes are orphaned |
| V1 | Direct ownership shares into one entity sum to 100 percent or less at any instant |
| V7 | A person on two board edges into different entities over the same period is flagged |
| V31 | No record interval begins past the research cutoff |
| V32 | A vacancy names a known, non-seated office and overlaps no titular holder or other vacancy |
| V22 | A clamped interval is published with its record |
| V9 | An influence edge is attached to a position or a documented edge |
| V37 | Entity references and contested event citations resolve to records of the matching kinds |
| V14 | Directed edge endpoints have the kinds fixed by the ontology |

## The claim envelope

Every claim-bearing record carries the same envelope: the fields that say
what kind of claim a record makes and what stands behind it. The field by
field reading, with the rules that read each one and a worked example, is
[docs/envelope.md](docs/envelope.md).

## Imports

The package exports compiled ESM JavaScript and `.d.ts` declarations under
`dist/js/`, and also ships `src/` and the universal `dist/wasm/` fallback. The
entry points in `package.json` are:

- `.`: `createEngine`, `createTime`, `atlasDefaults`, `atlasTaxonomies`, `DEFAULT_MONEY_YEAR_RANGE`, `createMatcher`, `normalise`, and core types.
- `./kernel`: domain-neutral kernel modules (`basis`, `time`, `envelope`, `exceptions`, `kinds`, `rules`, `splicer`, `canonical`, `encoding`, `origins`).
- `./kernel/time`: the interval resolver alone (zero imports, safe for lightweight browser bundles).
- `./atlas`: the seventeen record-kind schema factories (`personSchema(literals)`, etc.) and narrative consistency helpers (`checkNarrative`, `unreferencedCount`).
- `./atlas/vocabulary`: browser-safe vocabulary and taxonomy defaults (`atlasDefaults`, `atlasTaxonomies`, `DEFAULT_MONEY_YEAR_RANGE`).
- `./match`: browser-safe bilingual entity matcher (`createMatcher`, `normalise`).
- `./ops`: deployment loader, canonical diff, source precheck, Verification Desk, and project scaffolder (`initDeployment`).
- `./site`: static site generator (`buildSite`), site config/XSS helpers, editorial theme renderer, and local preview/desk server (`startSiteServer`).
- `./agora`: opt-in public corrections register, workflow transitions, hash chain, governance, and splicer application.
- `./studies`: opt-in pre-registered survey instruments, digest-chained commitment ledger, exclusions, aggregation, and Cohen's / Fleiss' kappa.
- `./publish`: citable release-tree builder (`buildReleaseTree`, `writeReleaseTree`), record/envelope hashing (`recordHash`, `envelopeHash`, `recordsRoot`), and offline verifier (`verifyReleaseTree`).
- `./interop`: external format adapters (FollowTheMoney NDJSON, JSON-LD, CSV/TSV, Obsidian/Markdown frontmatter, and CSL-JSON/BibTeX).
- `./mcp`: zero-dependency stdio JSON-RPC 2.0 MCP server (`createMcpHandler`, `runMcpStdio`).

A consumer that parses one record at a time reads the schema `engine.parse`
uses from `engine.schemaOf(kind, register?)`, closed over the claim envelope
and that call's exception register (or a function returning it, read at every
parse, for a schema built once); an unknown kind throws.

## Quick start

```bash
npm ci
npm test
npm run check
npm run check:example
```

## License

Engine code: MIT (see [LICENSE](LICENSE)).

What this license covers: the engine code in this repository (`src/`, `crates/`, `bin/`, `test/`, documentation, and build configuration).

What it does not cover: example deployment data, licensed per example:

- `examples/deepslop/`: CC-BY-4.0, see `examples/deepslop/site.json`.
- `examples/ruritania/`: MIT (synthetic demonstration data), see `examples/ruritania/LICENSE`.
