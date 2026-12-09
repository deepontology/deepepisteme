# Deployment Guide

A DeepEpisteme deployment is one plain TypeScript object in `deployment.ts` plus a `data/` directory of YAML files. You never fork or edit engine code to adapt DeepEpisteme to a new domain.

## 1. Choose your starting mode

### Kernel-only mode (`atlas: { include: false }`)

Use kernel-only mode if your subject is not a graph of people, institutions, and offices (for example a scientific replication ledger, a court docket tracker, or a software security archive).

When `atlas: { include: false }`:

- The engine loads only the four kernel kinds (`source`, `question`, `hypothesis`, `verification`) and the four kernel rules (`V12`, `V25`, `V27`, `V33`).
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
