# DeepEpisteme Documentation

DeepEpisteme is an open-source epistemic engine for evidence-graded knowledge ledgers. It separates documented facts from press reports, reasoned inferences, and circulating claims at build time, before a single page is published.

Everything about a specific subject (a country, an industry, a newsroom beat, or a community archive) lives in data and configuration, never in engine code.

## Where to start

| Guide | Audience | What you will learn |
|---|---|---|
| [Getting Started](getting-started.md) | Anyone launching a new ledger | Go from zero to a validated corpus and a live static website in 10 minutes with `init`, `check`, `build`, `site`, and `serve`. |
| [Deployment Guide](deployment-guide.md) | Domain authors and editors | Model a country, an industry (AI, Finance), or a community archive with `deployment.ts`, custom `extraKinds`, `extraRules`, and `source-exceptions.yaml`. |
| [The Claim Envelope](envelope.md) | Editors and researchers | Field-by-field reference for `confidence`, `basis`, `verification`, `sources`, `evidence`, `review`, `disputes`, and the rules that enforce them. |
| [Evidence experiments](evidence-experiments.md) | Editors and evaluators | Run offline tests of copied sources, weak links and corrections, then design a controlled agent study. |
| [Correction walkthrough](correction-walkthrough.md) | Editors and reviewers | Step through one fictional Ruritania correction across two immutable local releases, disputes, cached reads, and dependent claims. |
| [Record Schemas Reference](schemas-reference.md) | Data authors and AI agents | Quick YAML field cheat sheet for kernel and atlas kinds, the 90-day `ongoing` rule vs. `verified:YYYY-MM-DD`, and `financeRelationshipTypes`. |
| [UI Starter Kit](ui-starter.md) | Forkers and frontend builders | Customize the built-in zero-dependency static website (`site.json`, CSS tokens, views) or attach a custom frontend to `dataset.json`. |
| [Operations Guide](ops-guide.md) | Maintainers and verification teams | Run link/excerpt pre-checks (`precheck`), content-addressed captures (`capture`), human source-check sessions (`serve --desk`), blind calibration (`calibrate`), canonical diffs (`diff`), and CI gates. |
| [Alignment Guide](alignment-guide.md) | Verification teams and tool builders | Opt-in two-stage claim-source alignment (`DecisionAdapter`, `slots`, `align`), span verification, and cross-family disagreement routing. |
| [Agora and Studies](agora-and-studies.md) | Communities and research teams | Opt-in public corrections register (`deepepisteme/agora`) and pre-registered surveys, commitment ledgers, and kappa (`deepepisteme/studies`). |
| [Architecture](architecture.md) | Technical reviewers and contributors | Module boundaries (`kernel`, `atlas`, `ops`, `site`, `agora`, `studies`, `deployment`), zero-global-state invariants, hash determinism, and how `test/layers.ts` enforces them. |
| [Agent-Ready Guide](agent-guide.md) | AI coding agents and automation | Exact schema contracts, epistemic invariants, and safe edit workflows for agents assisting with a deployment. |
| [Ecosystem Interoperability and Schema Guide](interop-guide.md) | Newsrooms, OSINT, academic, and multi-language teams | Compiled JS packaging, JSON/YAML deployments, Draft 2020-12 JSON Schema generation, FollowTheMoney/JSON-LD/CSV/Markdown/CSL-JSON/BibTeX interop, and the Python client. |
| [Knowledge Graph Integration Guide](kg-integration.md) | Graph engineers and platform teams | Bolt DeepEpisteme onto existing Neo4j/RDF/investigative stacks with ontology and SHACL contracts, JSON-LD/PROV-O and evidence-graph exports, and safe MCP access. |
| [MCP Server Guide](mcp-guide.md) | AI agent and IDE users | Run the zero-dependency stdio MCP server (`deepepisteme mcp`) for read-only corpus inspection and `data/contrib/` candidate drafting. |
| [Subagent Blueprints](agents/README.md) | Teams using multi-agent harnesses | Ready-to-use `researcher`, `editor`, `auditor`, and `site-builder` role definitions plus the `data/contrib/` outbox pattern, automatically scaffolded by `deepepisteme init`. |

## Shipped examples and templates

Inspect or run the two example deployments shipped in this repository, or scaffold a domain-specific starter with `init`:

- `examples/ruritania/`: A synthetic country power map exercising the full atlas layer (institutions, roles, people, positions, relationships, events, companies, contracts, places, and succession chains).
- `examples/deepslop/`: A real-world AI industry power map (370 citation-backed records plus 6 presentation group layers across 18 YAML files, 71 public sources, zero country furniture, custom `model-release` and `capability-claim` kinds, and 20 global hub coordinates).
- Templates via `npx deepepisteme init <dir> --template <minimal|country|ai|finance>`: scaffolds a clean runnable ledger for kernel-only, country, AI industry, or finance domains.

Run the shipped examples from the repository root:

```bash
npm run check:example
npx tsx src/cli.ts site examples/deepslop --out /tmp/deepslop-site
npx tsx src/cli.ts serve examples/deepslop --desk
```
