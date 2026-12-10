# Deep Slop (AI Industry Example)

An evidence-graded power map of the modern AI industry (2012 to 2026) built with DeepEpisteme as a non-political portability example alongside `examples/ruritania/`.

Labs, compute, capital, governance bodies, research institutes, and open-source organizations, with every claim linked to a real public source, a date interval with honest precision, and preserved disputes where sources disagree. Nothing in this corpus is marked human-verified: that step is reserved for a human at the Verification Desk (`serve --desk`).

## What this example demonstrates

- **Zero country furniture**: no bounding box, no company registry list, no jurisdiction gazette, and `translatedLocales: []`.
- **Custom domain kinds (`extraKinds`)**: `model-release` (dated) and `capability-claim`.
- **Real sourced corpus**: 370 records across 18 YAML files, plus 6 presentation group layers that carry no records (71 public sources, 29 institutions, 29 people, 29 roles, 34 positions, 70 relationships, 38 events with causal chains and ruptures, 20 global places with WGS84 coordinates for `/globe/`, 16 model releases, 9 capability claims, 4 falsifiable hypotheses, 7 agreements, 5 contracts, 1 vacancy, and 6 group layers).

## Running from the repository root

```bash
npx tsx src/cli.ts check examples/deepslop
npx tsx src/cli.ts build examples/deepslop --out /tmp/deepslop-dist
npx tsx src/cli.ts site examples/deepslop --out /tmp/deepslop-site
npx tsx src/cli.ts serve examples/deepslop --desk
npx tsx src/cli.ts precheck examples/deepslop --out /tmp/deepslop-precheck.jsonl
```

`check` exits `0` with five disclosed `V22` warnings on month-precision point events (kept at honest month precision rather than inventing exact days).

## Licence

Released under CC-BY-4.0 (see `site.json`). Verify every figure against `dataset.json`, then check the cited source yourself.
