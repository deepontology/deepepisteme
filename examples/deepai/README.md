# DeepAI example deployment

DeepAI is a standalone example deployment for an invented AI industry.
It shows that DeepEpisteme works cleanly outside countries and politics,
with no geography in the subject at all.

Every name in this deployment is synthetic. Helios Research, Veridian
AI, Apex Compute, Meridian Capital, Frontier Safety Forum, Dr. Maya
Chen and the other people, labs, models and companies here are invented
for this example. They are not real organisations or people, and no
record here makes a factual claim about any real lab or person. Source
URLs use example.invalid so nothing points at a real page.

## What this deployment leaves out

There is no country furniture in this deployment. The deployment object
in `deployment.ts` sets no bounding box, no official journal vocabulary
and no company register list. It sets `translatedLocales: []` and
`sourceLanguages: ['en']`, so sources are English only and no translated
prose fields exist. The vocabulary sets `placeKinds: []` and
`regionKinds: []`, so there are no place or region records. A primary
source is recognised by `primarySource` instead: system cards, model
cards and technical reports, with source ids starting `card-` or
`paper-`.

## Vocabulary

The atlas vocabulary is trimmed to the AI industry. Layers are `labs`,
`compute`, `safety` and `capital`. Institution types are `lab`, `cloud`,
`fund` and `standards-body`. Relationship types are employment,
advisory, funding, ownership, board and partnership, each with a
matching entry in `edgeDirection`. Agreement kinds are `safety-pledge`
and `licensing`. Event categories are `model-release`, `board-change`,
`safety-commitment`, `legal` and `economic`. Contract kinds are
`compute`, `licensing` and `cloud-credits`. The money year range runs
from 1950 to 2100, and the name matcher uses a two character minimum
token length with a minimal English function word list.

## Extra kinds

This deployment adds two record kinds of its own, both claim bearing
and both requiring at least one source.

`model-release` lives in `data/model-releases.yaml`. Each record names
a lab, a release date, an optional deprecation date and a weights enum
of `open-weights`, `api-only` or `research-preview`. The release and
deprecation dates form the resolved interval, so release history takes
part in the same cutoff and trimming rules as every other dated kind.

`capability-claim` lives in `data/capability-claims.yaml`. Each record
names a model release, a benchmark, a score string and an evaluation
method of `reproducible-open`, `system-card`, `blog-demo` or `leak`.
One record is a grade C blog claim. It stays attributed to the blog
that reported the demo, with reasoning and a falsifier, instead of
being promoted to a lab fact.

## Sample data

The data under `data/` is one YAML list per kind. Sources run from
tier 1 to tier 5: system cards and a technical report at the top, an
independent safety audit, trade press, a blog report, and an anonymous
leaked memo copy at the bottom. The records show a researcher moving
between two labs through a role, a position and an employment edge at
each lab. A compute contract carries an award value backed by a tier 1
source. A safety pledge agreement binds the two labs. A contested board
vote event records the disagreement in its disputes list instead of
resolving it silently. A hypothesis states a timeline claim with
reasoning, a falsifier and evidence findings that test the claim.

## Running it

From the repository root:

```bash
npx tsx src/cli.ts check examples/deepai
npx tsx src/cli.ts build examples/deepai --out /tmp/deepai-verify-out
```

The check command parses every record, resolves intervals and derived
basis values, and runs every rule. This example is written to pass
with zero errors and zero warnings. The build command writes
`dataset.json`, `sources.csv`, `interval-trims.json` and `llms.txt` to
the output directory. Remove the output directory when you are done
with it:

```bash
rm -rf /tmp/deepai-verify-out
```
