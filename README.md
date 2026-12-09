# DeepEpisteme

[![CI](https://github.com/deepontology/deepepisteme/actions/workflows/ci.yml/badge.svg)](https://github.com/deepontology/deepepisteme/actions/workflows/ci.yml)

DeepEpisteme is the engine of an evidence-graded map of power: the machinery
that tells a documented fact from a circulating claim at build time, not at
reading time. Everything about one subject is a deployment, data and not code.
The engine ships three example deployments: a country power map (`examples/ruritania/`),
an AI industry ledger (`examples/deepai/`), and a historical and modern finance ledger
(`examples/deepfinance/`). A fork starts by copying the closest example.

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

## The three layers

| Layer | What belongs in it |
|---|---|
| kernel | What a ledger of court cases would need: the time model, the basis ladder, the claim envelope, reviews and disputes, the exception register, the rule runner, canonical bytes and the dataset hash, the splicer, the source, question, hypothesis and verification kinds. `src/kernel/` |
| atlas | What a map of power of another country would need: seventeen record kinds, one file each under `src/atlas/kinds/`, the default vocabulary a deployment extends or trims, the rules under `src/atlas/rules/`, the name matcher |
| deployment | One subject: languages, the gazette vocabulary, the registry list, the bounding box, reviewer labels, word lists for the matcher, region kinds, any extra kind or rule. A deployment is an object, never engine code |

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

## Running check and build

```bash
npx deepepisteme check examples/ruritania
npx deepepisteme check examples/deepai
npx deepepisteme check examples/deepfinance
npx deepepisteme build examples/ruritania --out dist
```

`<dir>` is a deployment directory as above. `check` loads the deployment,
parses every record, resolves and validates them, and exits 0 when no finding
is an error, printing warnings as it goes. It exits 1 naming every finding
otherwise, and 2 when the directory is not a deployment. `build` runs the same
gate, fails closed without writing on any error, and emits `dataset.json`
(with its canonical `datasetHash`), `sources.csv`, `interval-trims.json`, and
`llms.txt` into `--out` (default `<dir>/dist`).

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
| V33 | A record marked verified carries a review made by a human as a source check |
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
| V14 | Directed edge endpoints have the kinds fixed by the ontology |

## The claim envelope

Every claim-bearing record carries the same envelope: the fields that say
what kind of claim a record makes and what stands behind it. The field by
field reading, with the rules that read each one and a worked example, is
[docs/envelope.md](docs/envelope.md).

## Imports

The package ships TypeScript source, as its consumers run it. The entry
points are the exports in `package.json`: `.` (createEngine, createTime,
atlasDefaults, atlasTaxonomies, DEFAULT_MONEY_YEAR_RANGE, createMatcher,
normalise and the types), `./kernel` and `./kernel/time`, the interval
resolver alone, so a browser bundle that needs only dates pulls in no schema
library, `./atlas`, the seventeen record-kind schema factories
(`personSchema(literals)` and the rest) together with the narrative
consistency helpers: `z.infer` of a factory's result is the record type,
which `engine.kinds` does not carry, `./atlas/vocabulary` (`atlasDefaults`,
`atlasTaxonomies`, `DEFAULT_MONEY_YEAR_RANGE` on their own), and `./match`
(`createMatcher`, `normalise`). A consumer that parses one record at a time
reads the schema `engine.parse` uses from `engine.schemaOf(kind, register?)`,
closed over the claim envelope and that call's exception register (or a
function returning it, read at every parse, for a schema built once); an
unknown kind throws.

## Quick start

```bash
npm ci
npm test
npm run check
npm run check:example
```

## License

MIT.
