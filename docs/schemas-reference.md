# Record Schemas Quick Reference

Every deployment directory stores one YAML list per registered kind inside `data/` (named by the kind's `file` field). Missing files are treated as zero records. All schemas are strict (`V19`, `V28`): undeclared keys fail validation.

## Common claim envelope (all claim-bearing kinds)

| Field | Type / Values | Notes |
|---|---|---|
| `id` | slug (`a-z0-9-`) | Unique within kind |
| `confidence` | `A`, `B`, `C`, `D` | `A` requires a tier 1 or 2 source (`V25`); `C`/`D` require `attributed_to` (`V20`) |
| `verification` | `unflagged`, `verified`, `needs-primary-source`, `disputed` | `verified` requires `review.actor: human` and `review.method: source-check` (`V33` checks the review record; it does not authenticate the reviewer) |
| `sources` | `string[]` | Source IDs in `data/sources.yaml` (`V12` requires at least one) |
| `attributed_to` | `string` | Required on `C`/`D` claims (`V20`) |
| `basis` | `documented`, `reported`, `inferred`, `unsubstantiated` | Omit by default; derived automatically. Explicit upgrades trigger `V27` |
| `reasoning` | `string` | Required on `inferred` claims and hypotheses (`V18`) |
| `falsifiable_by` | `string` | Required on `inferred` claims and hypotheses (`V18`) |
| `disputes` | `{ claim, held_by, source, ... }[]` | Record competing accounts here instead of overwriting |
| `review` | `{ by, date, method, actor?, note? }` | `by` is a required role label (never a personal name); `actor` is `human` or `agent` |

## Honest date tokens and the 90-day `ongoing` rule

Dated records accept `YYYY-MM-DD`, `YYYY-MM`, `YYYY`, `~YYYY`, `<=YYYY`, `>=YYYY`, `?`, `ongoing`, and `verified:YYYY-MM-DD` (`V21`).

- **`ongoing` vs. `verified:YYYY-MM-DD`**: The engine requires any `ongoing` end token to cite a source dated within 90 days of `deployment.time.cutoff`; otherwise it downgrades the interval to last-verified with a `V22` warning. For current office holders or active relationships whose most recent confirmation is older than 90 days before cutoff, use `end: "verified:YYYY-MM-DD"` (dating the observation honestly with no warning).

## Kernel kinds (always registered)

| Kind | File | Key fields |
|---|---|---|
| `source` | `sources.yaml` | `id`, `title`, `tier` (1-5), `url` (`http(s)`, 14-digit Wayback timestamps under `V29`), `lang`, `accessed`, `published?`, `publisher?`, `excerpt?`, `lineage?` |
| `question` | `questions.yaml` | `id`, `question` (>=10 chars), `kind`, `status`, `references?`, `sources?` |
| `hypothesis` | `hypotheses.yaml` | `id`, `claim`, `status`, `reasoning`, `falsifiable_by`, `evidence?`, `sources?` |
| `verification` | `verifications.yaml` | `id`, `target_kind`, `target_id`, `date` (`YYYY-MM-DD`), `outcome`, `blinded?`, `sources?` |

## Atlas kinds (registered unless `atlas: { include: false }`)

| Kind | File | Key fields |
|---|---|---|
| `institution` | `institutions.yaml` | `id`, `name_en`, `type` (from `vocabulary.institutionTypes`), `layers[]`, `country?` (ISO2 for Globe), `tagline?`, `summary?`, envelope |
| `role` | `roles.yaml` | `id`, `title_en`, `institution`, `layers[]`, `authority?` (`0..1`), `seated?`, envelope |
| `person` | `people.yaml` | `id`, `name_en`, `layers[]`, `born?`, `died?`, `tagline?`, `summary?`, envelope |
| `position` | `positions.yaml` | `id`, `holder` (person ID), `role` (role ID), `start`, `end`, `acting?`, envelope |
| `relationship` | `relationships.yaml` | `id`, `from`, `to`, `type` (from `vocabulary.relationshipTypes`), `start`, `end`, `equity?`, `finance?`, `influence?`, envelope |
| `event` | `events.yaml` | `id`, `title_en`, `category` (from `taxonomies.eventCategories`), `start`, `end?`, `rupture?`, `actors[]?`, `institutions[]?`, `causes[]?`, `consequences[]?`, envelope |
| `era` | `eras.yaml` | `id`, `name_en`, `start`, `end`, `summary?`, envelope |
| `agreement` | `agreements.yaml` | `id`, `title_en`, `kind` (from `vocabulary.agreementKinds`), `parties[]`, `start`, `end?`, `countries[]?`, envelope |
| `world-claim` | `world-claims.yaml` | `id`, `subject`, `claim`, `country?`, `start?`, `end?`, envelope |
| `company` | `companies.yaml` | `id`, `legal_name_en`, `layers[]`, `status` (from `taxonomies.companyStatuses`), `registration?` (`registry` + `id`), `country?`, envelope |
| `contract` | `contracts.yaml` | `id`, `title_en`, `kind` (from `taxonomies.contractKinds`), `awarded_by`, `awarded_to`, `start`, `end?`, `value?`, envelope |
| `licence` | `licences.yaml` | `id`, `title_en`, `kind`, `issuer`, `holder`, `start`, `end?`, envelope |
| `vacancy` | `vacancies.yaml` | `id`, `role`, `start`, `end`, `reason?`, envelope (`V32` checks non-overlap with titular holders) |
| `declaration` | `declarations.yaml` | `id`, `person`, `kind`, `date`, `summary`, envelope |
| `education` | `education.yaml` | `id`, `person`, `institution`, `degree?`, `start?`, `end?`, envelope |
| `place` | `places.yaml` | `id`, `name_en`, `kind` (from `vocabulary.placeKinds`), `parent?` (required except `town`/`quarter` under `V10`), `lat`, `lon`, `owner?`, envelope |
| `group-layer` | `groups.yaml` | `id`, `name_en`, `layers[]`, `members[]`, `summary?` |

## Common authoring tips

- **Putting `finance` on custom relationship types (`V13`)**: By default, `finance: { amount, currency, year }` is only allowed on default finance relationship types (`lending`, `credit`, `grant`, `procurement`, etc.). To attach `finance` to custom types like `investment` or `partnership`, declare `taxonomies: { financeRelationshipTypes: ['investment', 'partnership', ...] }` in `deployment.ts`.
- **Adding `place` records for the 3D Globe**: Any `place` with `lat`/`lon` (and any `institution`, `company`, or `agreement` naming an ISO2 `country` code) is automatically plotted on `/globe/`. If your deployment does not track administrative regions, use `kind: town` (or name a parent slug) so `V10` passes cleanly.
- **Custom `extraKinds`**: Set `bearsClaims: true`, `requiresSources: true`, and `dated: true` (or a custom `dated` field mapping) on your `KindDefinition` so custom kinds participate in `V12`, Timeline/Chronicle, and Events Growth-Rings.
