# DeepEpisteme Documentation

DeepEpisteme is an open-source epistemic engine for evidence-graded knowledge ledgers. It separates documented facts from press reports, reasoned inferences, and circulating claims at build time, before a single page is published.

Everything about a specific subject (a country, an industry, a newsroom beat, or a community archive) lives in data and configuration, never in engine code.

## Where to start

| Guide | Audience | What you will learn |
|---|---|---|
| [Getting Started](getting-started.md) | Anyone launching a new ledger | Go from zero to a validated corpus and a live static website in 10 minutes with `init`, `check`, `build`, `site`, and `serve`. |
| [Deployment Guide](deployment-guide.md) | Domain authors and editors | Model a country, an industry (AI, Finance), or a community archive with `deployment.ts`, custom `extraKinds`, `extraRules`, and `source-exceptions.yaml`. |
| [The Claim Envelope](envelope.md) | Editors and researchers | Field-by-field reference for `confidence`, `basis`, `verification`, `sources`, `evidence`, `review`, `disputes`, and the rules that enforce them. |
| [UI Starter Kit](ui-starter.md) | Forkers and frontend builders | Customize the built-in zero-dependency static website (`site.json`, CSS tokens, views) or attach a custom frontend to `dataset.json`. |
| [Operations Guide](ops-guide.md) | Maintainers and verification teams | Run link/excerpt pre-checks (`precheck`), human source-check sessions (`serve --desk`), canonical diffs (`diff`), and CI gates. |
| [Agora and Studies](agora-and-studies.md) | Communities and research teams | Opt-in public corrections register (`deepepisteme/agora`) and pre-registered surveys, commitment ledgers, and kappa (`deepepisteme/studies`). |
| [Architecture](architecture.md) | Technical reviewers and contributors | Module boundaries (`kernel`, `atlas`, `ops`, `site`, `agora`, `studies`, `deployment`), zero-global-state invariants, hash determinism, and how `test/layers.ts` enforces them. |
| [Agent-Ready Guide](agent-guide.md) | AI coding agents and automation | Exact schema contracts, epistemic invariants, and safe edit workflows for agents assisting with a deployment. |
| [Subagent Blueprints](agents/README.md) | Teams using multi-agent harnesses | Ready-to-use `researcher`, `editor`, `auditor`, and `site-builder` role definitions plus the `data/contrib/` outbox pattern, automatically scaffolded by `deepepisteme init`. |

## Three shipped examples

Inspect or run any of the three example deployments shipped in this repository:

- `examples/ruritania/`: A synthetic country power map using the full atlas layer (institutions, roles, people, positions, relationships, events, companies, contracts, places, and succession chains).
- `examples/deepai/`: A synthetic AI industry ledger with zero country furniture (no bounding box, no gazette, no translations), custom `model-release` and `capability-claim` kinds, and a preserved board-change dispute.
- `examples/deepfinance/`: A synthetic historical and modern finance ledger (floor `1850-01-01`, pre-1956 finance records, custom `filing` kind for SEC forms, ownership sum validation, and a macro hypothesis with falsifiers).

Run them all from the repository root:

```bash
npm run check:example
npx tsx src/cli.ts site examples/deepai --out /tmp/deepai-site
npx tsx src/cli.ts serve examples/deepai --desk
```
