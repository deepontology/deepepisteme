# DeepFinance

DeepFinance is a standalone, non-political Finance industry deployment of
DeepEpisteme. It demonstrates that the engine works for historical and modern
financial records with zero geographic or country-specific furniture.

All institutions, funds, filings, and people in `data/` are synthetic.

## What this deployment demonstrates

- **No country furniture**: omits `bbox`, omits `gazette`, omits `matcher`, sets
  `translatedLocales: []`, sets `placeKinds: []` and `regionKinds: []`, and
  uses `sourceLanguages: ['en']`.
- **Domain primary sources and registry**: configures `primarySource` with SEC
  EDGAR, FOMC minutes, and court docket prefixes (`sec-`, `fomc-`, `court-`),
  and configures `registry` with `sec-edgar` (CIK identifiers) checked by rule
  `V3`.
- **Historical and modern money years**: sets `time.floor` to `1850-01-01` and
  `moneyYearRange` to `{ min: 1850, max: 2100 }`, validated by a 1929
  syndicate `lending` relationship with `finance: { amount: 25000000, currency: USD, year: 1929 }`
  under custom `taxonomies.financeRelationshipTypes: ['ownership', 'lending']`.
- **Ownership, boards, succession, and causal events**: includes direct equity
  stakes summing under 100% (`V1`), non-overlapping board seats (`V7`), directed
  edge endpoint checks (`V14`), executive succession on `role-alder-ceo`, a
  moored `advisory` edge (`V9`), a disputed scandal event (`disputes`), and a
  falsifiable macro hypothesis (`reasoning`, `falsifiable_by`, `evidence`).
- **Custom record kind (`filing`)**: registers `filing` (`data/filings.yaml`)
  via `extraKinds` with `bearsClaims: true`, `requiresSources: true`,
  `Filing verification pass` review support, and custom `dated` interval
  resolution on `filed`.

## Running check and build

From the repository root:

```bash
npx tsx src/cli.ts check examples/deepfinance
npx tsx src/cli.ts build examples/deepfinance --out /tmp/deepfinance-dist
```
