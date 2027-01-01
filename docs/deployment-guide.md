# Deployment Guide

A DeepEpisteme deployment is one plain TypeScript object in `deployment.ts` plus a `data/` directory of YAML files. You never fork or edit engine code to adapt DeepEpisteme to a new domain.

## 1. Choose your starting mode

### Kernel-only mode (`atlas: { include: false }`)

Use kernel-only mode if your subject is not a graph of people, institutions, and offices (for example a scientific replication ledger, a court docket tracker, or a software security archive).

When `atlas: { include: false }`:

- The engine loads only the kernel kinds (`source`, `question`, `hypothesis`, `verification`, plus opt-in `alignment`) and the eight kernel rules (`V12`, `V25`, `V27`, `V33`, `V36`, plus opt-in `V26`, `V34`, `V35`).
- You do not supply `vocabulary`, `bbox`, `gazette`, `registry`, or `matcher`.
- You define your domain's exact record types in `extraKinds` and custom invariants in `extraRules`.

```ts
import { z } from 'zod';
import { type Deployment } from 'deepepisteme';
import { claimFields, dateToken, slug, createReviewSchema } from 'deepepisteme/kernel';

const review = createReviewSchema([]);

const deployment: Deployment = {
  name: 'Replication Ledger',
  time: {
    floor: '1980-01-01',
    cutoff: '2026-06-01',
    beforeWindowYears: 4,
    approxSlackDays: { year: 365, month: 92 }
  },
  sourceLanguages: ['en'],
  atlas: { include: false },
  extraKinds: [
    {
      kind: 'study',
      file: 'studies.yaml',
      bearsClaims: true,
      requiresSources: true,
      layer: 'deployment',
      dated: {
        spec: (r) => ({ start: typeof r.published === 'string' ? r.published : undefined }),
        settled: false
      },
      schema: z.strictObject({
        id: slug,
        title: z.string().min(4),
        published: dateToken,
        replicated: z.enum(['confirmed', 'failed', 'mixed', 'untested']),
        ...claimFields(review)
      })
    }
  ]
};

export default deployment;
```

### Atlas mode (default, `atlas: { include: true }`)

Use atlas mode when your subject involves actors, organizations, roles, tenures, relationships, events, contracts, or corporate ownership. That covers countries, industries (AI, Finance, Pharma, Defense, Energy), lobbying maps, sports ownership, and investigative beats.

Even in atlas mode, all country-specific fields are optional:

- Omit `bbox` for worldwide or non-geographic domains. When supplied, `createEngine` validates finite bounds (`-180 <= lonMin <= lonMax <= 180`, `-90 <= latMin <= latMax <= 90`).
- Omit `gazette` or use its domain-neutral alias `primarySource` (for example `{ vocabulary: ['sec filing', 'edgar'], sourcePrefixes: ['sec-'] }` or `{ vocabulary: ['system card'], sourcePrefixes: ['card-'] }`).
- Omit `registry` if your domain does not track formal company registration numbers.
- Set `translatedLocales: []` for single-language corpora.
- Set `defaultSourceLanguage` to any language in `sourceLanguages` (you are not forced to include `'en'`).
- Set `moneyYearRange: { min: 1850, max: 2100 }` to override the default `1956..2030` financial year window.
- Set `matcherOptions: { minTokenChars: 2 }` if your domain uses two-letter names or tickers.

## 2. Customize vocabularies and taxonomies

In atlas mode, `vocabulary` defines the structural lists for your map. Start from `atlasDefaults.vocabulary` or define your own domain lists:

- Required non-empty lists: `layers`, `institutionTypes`, `relationshipTypes`, and `edgeDirection` (one entry `'directed' | 'symmetric' | 'contextual'` per relationship type).
- Optional (may be empty `[]` or omitted if unused): `influenceChannels`, `agreementKinds`, `placeKinds`, `regionKinds`.

Use `taxonomies` to override any built-in atlas enum without editing engine code:

- `eventCategories` (for example `['model-release', 'board-change', 'safety-commitment']` or `['rate-decision', 'scandal', 'enforcement']`)
- `contractKinds` and `contractStatuses`
- `licenceKinds` and `licenceStatuses`
- `declarationKinds` and `declarationStatuses`
- `educationKinds`
- `companyStatuses`
- `financeRelationshipTypes` (which relationship types may carry `finance` amounts, such as `['ownership', 'lending']`)
- `influenceRelationshipTypes`

## 3. Add custom `extraKinds` properly

Follow four rules when writing a custom kind:

1. **Declare a plain `z.strictObject` schema**: Never wrap it with `withClaimEnvelope` yourself. When `bearsClaims: true`, `parse()` applies the claim envelope per call with that call's exception register. Put kind-specific refinements in `afterEnvelope`.
2. **Set `requiresSources: true`** on claim-bearing kinds so `V12` enforces source citations consistently.
3. **Add `dated`** if the kind carries date tokens (`spec(record)` returning `{ start?, end? }`, optional `allowEnvelopeTrim`, and `settled: true | false`). The engine will resolve its interval into `resolved.intervals`, enforce `V15` (end before start), enforce `V22` (cutoff clamping and stale `ongoing` warnings), and automatically plot it in the Timeline view.
4. **Pick a distinct kind name**: Colliding with a kernel kind (or an atlas kind when atlas is enabled) throws immediately at `createEngine`.

## 4. Add custom `extraRules`

A rule is a frozen object with `id`, `title`, `layer: 'deployment'`, `severity: 'error' | 'warning'`, `needs: 'parsed' | 'resolved'`, and `run(ctx)` returning `Finding[]`. Never throw on a data problem; always return a `Finding`.

```ts
const myRule = Object.freeze({
  id: 'D1',
  title: 'Every open-weights release cites a model card',
  layer: 'deployment' as const,
  severity: 'warning' as const,
  needs: 'parsed' as const,
  run(ctx) {
    const findings = [];
    for (const r of (ctx.records['model-release'] ?? []) as Record<string, unknown>[]) {
      if (r.weights === 'open-weights' && !(r.sources as string[]).some((s) => s.startsWith('card-'))) {
        findings.push({
          rule: 'D1',
          severity: 'warning' as const,
          record: { kind: 'model-release', id: String(r.id) },
          message: 'open-weights release should cite a primary model card (card-*)'
        });
      }
    }
    return findings;
  }
});
```

## 5. Handle dated exceptions cleanly

When a real record temporarily lacks a source (`no-source`), lacks a primary source at grade A (`grade-a-primary`), or carries a basis override (`basis-override`), record it in `data/source-exceptions.yaml` with an owner, a `YYYY-MM-DD` deadline, and a reason:

```yaml
- rule: grade-a-primary
  kind: position
  id: pos-interim-director-2025
  owner: research-desk
  deadline: 2026-12-31
  reason: Official appointment filing requested; secondary press confirms tenure in the meantime.
```

Once `deadline` passes `time.cutoff`, the exception expires automatically and fails the build until the record is fixed or re-justified with a new deadline.

## 6. Preserve contradictions instead of hiding them

When two credible sources disagree (for example a company press release versus a court filing, or two conflicting appointment dates), do not silently average them. Record the adopted reading and preserve the competing claim inside `disputes[]`:

```yaml
disputes:
  - claim: "Management stated the liquidity shortfall began in March 2023."
    held_by: "Alder & Co. Board of Directors"
    source: press-alder-statement-2023
    assessment: "Contradicted by internal treasury emails cited in the court examiner report."
    status: rejected
```

Preserved disputes remain visible in `dataset.json`, on the per-record archival page, and in the site's Overview highlight.

## 7. Opt-in numeric integrity gate (data/figures.yaml)

A deployment can bind every published headline number, table cell, and chart series to validated evidence by adding `data/figures.yaml`. The gate is strictly opt-in: when `data/figures.yaml` is absent, `check`, `build`, `site`, `serve`, and `release-tree` behave identically to v2.1.2. When the file is present, any `FIG-*` error fails the command before outputs are written.

### Manifest structure

The manifest is a strict YAML mapping with `version: 1` and a `figures` list. Every figure has a unique `id`, optional `label`, `unit`, `currency` (ISO 4217, three uppercase letters), `basis`, `reasoning`, and `falsifiable_by`, plus exactly one `binding`. Undeclared keys fail with `FIG-SCHEMA` and duplicate IDs fail with `FIG-DUPLICATE`.

Unbound literals are rejected with `FIG-UNBOUND`. A figure may not carry a hand-typed `value`, `values`, `literal`, `number`, `numbers`, `data`, `amount`, or `series`; a binding may not use `mode: literal`, `static`, `inline`, or `raw` or carry a literal key; and `derived.inputs` may not contain raw numbers.

```yaml
version: 1
figures:
  - id: rail-concession-award
    label: "Rail concession award"
    currency: EUR
    binding:
      mode: record
      kind: contract
      id: ctr-rail-concession-2024
      field: award.value

  - id: ministry-press-award
    label: "Ministry printing contract"
    currency: EUR
    binding:
      mode: record
      kind: contract
      id: ctr-ministry-press-2023
      field: award.value
```

### Provenance modes

#### Record bindings (`mode: record`)

`kind`, `id`, and `field` name one validated record and a dot path into it. A numeric field works directly, and a strict numeric string also works: in the Ruritania deployment `ctr-rail-concession-2024` stores `award.value` as the string `"400000000"`, which parses to the finite number `400000000`. The strict parser accepts only finite numbers or decimal and scientific strings matching `[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?` after a finite `Number()` conversion. It rejects whitespace padding, commas, percent signs, hex, `NaN`, `Infinity`, overflow such as `1e309`, booleans, null, arrays, and objects (`FIG-TYPE`). Missing records fail with `FIG-RECORD`; missing fields and forbidden path segments such as `__proto__`, `constructor`, `prototype`, empty segments, leading dots, and trailing dots fail with `FIG-FIELD`.

When a figure declares `unit` or `currency`, the gate checks the parent object at the end of the dot path first and then the root record. A missing or mismatched unit fails with `FIG-UNIT`; a missing or mismatched currency fails with `FIG-CURRENCY`. When the figure omits `unit` or `currency`, no unit or currency check is applied.

#### CSV bindings (`mode: csv`)

CSV bindings verify raw file bytes against `sha256` before UTF-8 decoding and BOM stripping. The checksum is case-insensitive hexadecimal; a missing or tampered file fails with `FIG-CSV-HASH` or `FIG-CSV-IO`. The parser follows RFC 4180: LF, CRLF, and CR line endings, a leading UTF-8 BOM, quoted commas, embedded newlines, and doubled quote escapes. Unclosed quotes, stray quotes, trailing junk, wrong column counts, empty files, and blank or duplicate headers fail with `FIG-CSV-PARSE`; invalid UTF-8 bytes fail with the same rule.

`column` names the numeric column. With no row selector the binding resolves to the full numeric series. `row` is a zero-based data row index and resolves to one scalar; `filter: { column, equals }` resolves to a scalar when exactly one row matches and a series when several rows match. `row` and `filter` are mutually exclusive. Missing columns fail with `FIG-CSV-COLUMN`; out-of-range rows, zero-match filters, and empty series fail with `FIG-CSV-ROW`. `expected` checks exact equality for a scalar or every value and length of a series (`FIG-CSV-VALUE`).

`unit_column` and `currency_column` name optional CSV columns. Their cells must match the figure's declared `unit` and `currency` and stay consistent across selected rows; otherwise the binding fails with `FIG-UNIT` or `FIG-CURRENCY`. The CSV path must be strictly relative inside the deployment directory: absolute paths, drive letters, backslashes, NUL bytes, `..` traversal, and symlinks escaping the deployment directory fail with `FIG-PATH`.

```yaml
version: 1
figures:
  - id: northern-awards
    label: "Northern award amounts"
    unit: "EUR million"
    currency: EUR
    binding:
      mode: csv
      file: data/awards.csv
      sha256: 2c26b46b68ffc68ff99b453c1d30413413422d706483bfa0f98a5e886266e7ae
      column: amount
      filter:
        column: region
        equals: north
      unit_column: unit
      currency_column: currency
      expected: [10, 20]
```

Replace the example checksum with the file's actual lowercase or uppercase SHA-256 digest. A scalar row binding uses `row: 0` instead of `filter` and compares `expected` with that single number.

#### Derived bindings (`mode: derived`)

Derived formulas compute a figure from other figure IDs in the same manifest. Supported operations are `sum` (sum of `inputs`, flattening scalars and series), `diff` (first input minus second), `ratio` (first input divided by second), `percent` (first input divided by second, times 100), and `scale` (`input` multiplied by `factor`, scalar or series). A diamond dependency graph is valid; any cycle fails with `FIG-CYCLE`.

Derived figures are always tagged `basis: inferred`; `basis: inferred` may be authored or omitted, and any other authored basis fails with `FIG-DERIVED-BASIS`. They must carry non-blank `reasoning` and `falsifiable_by` (`FIG-DERIVED-META`) and may reference only existing figure IDs (`FIG-DERIVED-REF`). Unit and currency compatibility across inputs is enforced (`FIG-UNIT`, `FIG-CURRENCY`); `scale` may change the `unit` label while keeping `currency`. Division by zero, overflow to a non-finite result, or passing a series where a scalar is required fails closed with `FIG-DERIVED`.

```yaml
version: 1
figures:
  - id: contract-a
    unit: "EUR million"
    currency: EUR
    binding:
      mode: record
      kind: contract
      id: ctr-example-a
      field: award.value

  - id: contract-b
    unit: "EUR million"
    currency: EUR
    binding:
      mode: record
      kind: contract
      id: ctr-example-b
      field: award.value

  - id: total-awards
    unit: "EUR million"
    currency: EUR
    basis: inferred
    binding:
      mode: derived
      op: sum
      inputs: [contract-a, contract-b]
    reasoning: "Adds the two EUR contract awards bound above."
    falsifiable_by: "A corrected award value in either contract changes the total."

  - id: award-difference
    unit: "EUR million"
    currency: EUR
    basis: inferred
    binding:
      mode: derived
      op: diff
      inputs: [contract-a, contract-b]
    reasoning: "Subtracts the second EUR award from the first."
    falsifiable_by: "A corrected award value in either contract changes the difference."

  - id: award-ratio
    basis: inferred
    binding:
      mode: derived
      op: ratio
      inputs: [contract-a, contract-b]
    reasoning: "Divides the first EUR award by the second."
    falsifiable_by: "A corrected award value in either contract changes the ratio."

  - id: award-percent
    unit: "%"
    basis: inferred
    binding:
      mode: derived
      op: percent
      inputs: [contract-a, total-awards]
    reasoning: "Expresses the first award as a percentage of the total."
    falsifiable_by: "A corrected award value in either contract changes the percentage."

  - id: award-thousands
    unit: "thousand EUR"
    currency: EUR
    basis: inferred
    binding:
      mode: derived
      op: scale
      input: contract-a
      factor: 1000
    reasoning: "Rescales the first EUR award from millions to thousands."
    falsifiable_by: "A corrected award value or factor changes the scaled figure."
```

### Programmatic API and CLI gating

`deepepisteme/ops` exports `checkFigures`, `hasFiguresManifest`, `parseStrictNumber`, `parseCsv`, and the constants `DEFAULT_FIGURES_FILE`, `FIGURES_SCHEMA_VERSION`, and `FIGURES_RULES`.

```ts
import { checkFigures, hasFiguresManifest } from 'deepepisteme/ops';

if (hasFiguresManifest(deploymentDir)) {
  const { ok, present, findings, figures } = checkFigures({
    dir: deploymentDir,
    resolved
  });
  if (!ok) {
    for (const finding of findings) console.error(`${finding.rule}: ${finding.message}`);
  }
}
```

`resolved` is the engine's resolved view from `engine.check(raw, register).resolved`. Pass `manifestPath` to use a non-default manifest path, and `readFile` to supply relative file bytes in memory for tests or virtual deployments. An absent default manifest returns `{ ok: true, present: false, findings: [], figures: [] }`; an explicitly named missing manifest returns `FIG-MANIFEST` with `present: false`.

The CLI runs the gate for `check`, `build`, `site`, `serve`, and `release-tree` whenever `data/figures.yaml` exists. Any error exits 1: `build` does not write `dataset.json`, `site` does not write `index.html`, and `serve` does not start. Deployments without `data/figures.yaml` keep their existing behavior unchanged.

### Rule IDs

| Rule | Meaning |
| --- | --- |
| `FIG-MANIFEST` | Manifest missing, unreadable, or malformed YAML |
| `FIG-SCHEMA` | Manifest shape, version, checksum format, or undeclared key error |
| `FIG-UNBOUND` | Hand-typed literal number or unbound binding mode |
| `FIG-DUPLICATE` | Duplicate figure ID |
| `FIG-RECORD` | Bound record not found |
| `FIG-FIELD` | Missing field or unsafe field path |
| `FIG-TYPE` | Non-numeric or non-finite value |
| `FIG-UNIT` | Missing or mismatched unit |
| `FIG-CURRENCY` | Missing or mismatched currency |
| `FIG-PATH` | Unsafe CSV path or symlink escape |
| `FIG-CSV-IO` | CSV file missing or unreadable |
| `FIG-CSV-HASH` | CSV SHA-256 mismatch |
| `FIG-CSV-PARSE` | CSV syntax or UTF-8 parsing failure |
| `FIG-CSV-COLUMN` | Missing CSV column or filter column |
| `FIG-CSV-ROW` | Row selector, filter, or empty series error |
| `FIG-CSV-VALUE` | CSV expected value mismatch |
| `FIG-DERIVED-META` | Missing or blank derived reasoning or falsifiable_by |
| `FIG-DERIVED-BASIS` | Derived figure authored with a basis other than inferred |
| `FIG-DERIVED-REF` | Derived input reference not found |
| `FIG-CYCLE` | Cycle in the derived dependency graph |
| `FIG-DERIVED` | Derived arithmetic failure or series where a scalar is required |
