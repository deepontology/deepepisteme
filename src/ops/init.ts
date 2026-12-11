/**
 * ops/init.ts: scaffold a clean starter deployment directory.
 *
 * Four templates share one shape (deployment.ts, site.json, data/,
 * package.json, README.md and a GitHub Actions workflow) and differ only in
 * the deployment object and the starter records:
 *
 *   minimal   no atlas, one custom claim kind (`claim`, dated, sources required)
 *   country   atlas vocabulary with a gazette primary-source vocabulary
 *   ai        labs and model releases, primary source is a system card
 *   finance   banks and filings, primary source is a regulatory filing
 *
 * Starter records are deliberately small and clean: every template checks
 * with zero errors and zero warnings against the engine it scaffolds.
 * The generated deployment imports its types from `engineSpecifier`
 * (default `deepepisteme`); the kernel helpers come from the matching
 * kernel entry point derived from that specifier, so a specifier pointing
 * at a local checkout (a file URL or a relative path to src/index.ts)
 * yields a deployment that imports cleanly from that checkout.
 */

import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export type InitTemplate = 'minimal' | 'country' | 'ai' | 'finance';

export interface InitOptions {
  template?: InitTemplate;
  name?: string;
  force?: boolean;
  engineSpecifier?: string;
}

export interface InitResult {
  dir: string;
  template: InitTemplate;
  files: string[];
}

const TEMPLATES: readonly InitTemplate[] = ['minimal', 'country', 'ai', 'finance'];

function defaultName(template: InitTemplate): string {
  if (template === 'country') return 'Starter Country';
  if (template === 'ai') return 'Starter AI';
  if (template === 'finance') return 'Starter Finance';
  return 'Starter';
}

function packageName(name: string, template: InitTemplate): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+/, '')
    .replace(/-+$/, '');
  const base = slug.length >= 2 ? slug : template + '-deployment';
  return /^[a-z]/.test(base) ? base : 'deployment-' + base;
}

function kernelSpecifierFor(spec: string): string {
  if (spec === 'deepepisteme' || spec.startsWith('deepepisteme/')) return 'deepepisteme/kernel';
  if (spec.startsWith('file://')) {
    try {
      const url = new URL(spec);
      const path = url.pathname;
      const dir = path.slice(0, path.lastIndexOf('/'));
      url.pathname = dir + '/kernel/index.ts';
      return url.href;
    } catch {
      return spec;
    }
  }
  const slash = spec.lastIndexOf('/');
  if (slash >= 0) return spec.slice(0, slash + 1) + 'kernel/index.ts';
  return spec;
}

function timeBlock(floor: string): string {
  return [
    '  time: {',
    "    floor: '" + floor + "',",
    "    cutoff: '2026-06-01',",
    '    beforeWindowYears: 5,',
    '    approxSlackDays: { year: 365, month: 92 }',
    '  },'
  ].join('\n');
}

function minimalDeployment(name: string, spec: string, kernel: string): string {
  return [
    '/**',
    ' * deployment.ts: a minimal DeepEpisteme deployment.',
    ' *',
    ' * No atlas kinds, no country furniture. One custom claim kind, `claim`,',
    ' * carries the standard claim envelope and is dated by its start and end.',
    ' */',
    '',
    'import type { Deployment } from ' + JSON.stringify(spec) + ';',
    "import { z } from 'zod';",
    'import { claimFields, createReviewSchema, dateToken, slug } from ' + JSON.stringify(kernel) + ';',
    '',
    "const reviewSchema = createReviewSchema(['Starter verification pass']);",
    '',
    'export const deployment: Deployment = {',
    '  name: ' + JSON.stringify(name) + ',',
    '',
    timeBlock('1900-01-01'),
    '',
    '  translatedLocales: [],',
    "  sourceLanguages: ['en'],",
    '',
    "  reviewerLabels: ['Starter verification pass'],",
    '',
    '  atlas: { include: false },',
    '',
    '  extraKinds: [',
    '    {',
    "      kind: 'claim',",
    "      file: 'claims.yaml',",
    '      bearsClaims: true,',
    '      requiresSources: true,',
    "      layer: 'deployment',",
    '      schema: z.strictObject({',
    '        id: slug,',
    '        title: z.string().min(3),',
    '        statement: z.string().min(10),',
    '        start: dateToken.optional(),',
    '        end: dateToken.optional(),',
    '        ...claimFields(reviewSchema)',
    '      }),',
    '      dated: {',
    '        spec: (r) => ({',
    "          start: typeof r.start === 'string' ? r.start : undefined,",
    "          end: typeof r.end === 'string' ? r.end : undefined",
    '        }),',
    '        settled: false',
    '      }',
    '    }',
    '  ]',
    '};',
    '',
    'export default deployment;',
    ''
  ].join('\n');
}

function countryDeployment(name: string, spec: string): string {
  return [
    '/**',
    ' * deployment.ts: a country DeepEpisteme deployment.',
    ' *',
    ' * The atlas vocabulary is the starting point a fork extends or trims.',
    ' * Replace the gazette vocabulary and the starter records with your own.',
    ' */',
    '',
    'import type { Deployment } from ' + JSON.stringify(spec) + ';',
    'import { atlasDefaults } from ' + JSON.stringify(spec) + ';',
    '',
    'export const deployment: Deployment = {',
    '  name: ' + JSON.stringify(name) + ',',
    '',
    timeBlock('1900-01-01'),
    '',
    '  translatedLocales: [],',
    "  sourceLanguages: ['en'],",
    '',
    '  gazette: {',
    "    vocabulary: ['gazette', 'official journal'],",
    "    sourcePrefixes: ['gazette-']",
    '  },',
    '',
    "  reviewerLabels: ['Gazette verification pass'],",
    '',
    '  index: atlasDefaults.index,',
    '',
    '  vocabulary: {',
    '    ...atlasDefaults.vocabulary',
    '  }',
    '};',
    '',
    'export default deployment;',
    ''
  ].join('\n');
}

function aiDeployment(name: string, spec: string, kernel: string): string {
  return [
    '/**',
    ' * deployment.ts: an AI industry DeepEpisteme deployment.',
    ' *',
    ' * Labs, people and model releases. A primary source is a system card',
    ' * or a technical report. No country furniture is present.',
    ' */',
    '',
    'import type { Deployment } from ' + JSON.stringify(spec) + ';',
    "import { z } from 'zod';",
    'import { claimFields, createReviewSchema, dateToken, slug } from ' + JSON.stringify(kernel) + ';',
    '',
    "const reviewSchema = createReviewSchema(['Eval audit pass']);",
    '',
    'export const deployment: Deployment = {',
    '  name: ' + JSON.stringify(name) + ',',
    '',
    timeBlock('1950-01-01'),
    '',
    '  translatedLocales: [],',
    "  sourceLanguages: ['en'],",
    '',
    '  primarySource: {',
    "    vocabulary: ['system card', 'model card', 'technical report'],",
    "    sourcePrefixes: ['card-', 'paper-']",
    '  },',
    '',
    "  reviewerLabels: ['Eval audit pass'],",
    '',
    "  moneyYearRange: { min: 1950, max: 2100 },",
    '',
    '  vocabulary: {',
    "    layers: ['labs', 'compute', 'safety', 'capital'],",
    "    institutionTypes: ['lab', 'cloud', 'fund', 'standards-body'],",
    '    relationshipTypes: [',
    "      'employment',",
    "      'advisory',",
    "      'funding',",
    "      'ownership',",
    "      'board',",
    "      'partnership'",
    '    ],',
    '    edgeDirection: {',
    "      employment: 'directed',",
    "      advisory: 'directed',",
    "      funding: 'directed',",
    "      ownership: 'directed',",
    "      board: 'directed',",
    "      partnership: 'symmetric'",
    '    },',
    "    agreementKinds: ['safety-pledge', 'licensing'],",
    '    placeKinds: [],',
    '    regionKinds: []',
    '  },',
    '',
    '  extraKinds: [',
    '    {',
    "      kind: 'model-release',",
    "      file: 'model-releases.yaml',",
    '      bearsClaims: true,',
    '      requiresSources: true,',
    "      layer: 'deployment',",
    '      schema: z.strictObject({',
    '        id: slug,',
    '        name: z.string().min(2),',
    '        lab: slug,',
    '        released: dateToken,',
    '        deprecated: dateToken.optional(),',
    "        weights: z.enum(['open-weights', 'api-only', 'research-preview']),",
    '        ...claimFields(reviewSchema)',
    '      }),',
    '      dated: {',
    '        spec: (r) => ({',
    "          start: typeof r.released === 'string' ? r.released : undefined,",
    "          end: typeof r.deprecated === 'string' ? r.deprecated : undefined",
    '        }),',
    '        settled: true',
    '      }',
    '    }',
    '  ]',
    '};',
    '',
    'export default deployment;',
    ''
  ].join('\n');
}

function financeDeployment(name: string, spec: string, kernel: string): string {
  return [
    '/**',
    ' * deployment.ts: a finance DeepEpisteme deployment.',
    ' *',
    ' * Banks, people and regulatory filings. A primary source is a filing',
    ' * in the securities register. No country furniture is present.',
    ' */',
    '',
    'import type { Deployment } from ' + JSON.stringify(spec) + ';',
    "import { z } from 'zod';",
    'import { claimFields, createReviewSchema, dateToken, slug } from ' + JSON.stringify(kernel) + ';',
    '',
    "const reviewSchema = createReviewSchema(['Filing verification pass']);",
    '',
    'export const deployment: Deployment = {',
    '  name: ' + JSON.stringify(name) + ',',
    '',
    timeBlock('1850-01-01'),
    '',
    '  translatedLocales: [],',
    "  sourceLanguages: ['en'],",
    '',
    '  primarySource: {',
    "    vocabulary: ['sec filing', 'edgar filing'],",
    "    sourcePrefixes: ['sec-']",
    '  },',
    '',
    '  registry: {',
    "    label: 'Securities Register',",
    "    idLabel: 'CIK',",
    "    registries: ['sec-edgar']",
    '  },',
    '',
    "  reviewerLabels: ['Filing verification pass'],",
    '',
    "  moneyYearRange: { min: 1850, max: 2100 },",
    '',
    '  vocabulary: {',
    "    layers: ['banking', 'markets', 'regulators', 'funds'],",
    "    institutionTypes: ['bank', 'fund', 'regulator', 'exchange', 'rating-agency'],",
    '    relationshipTypes: [',
    "      'ownership',",
    "      'shareholder',",
    "      'lending',",
    "      'advisory'",
    '    ],',
    '    edgeDirection: {',
    "      ownership: 'directed',",
    "      shareholder: 'directed',",
    "      lending: 'directed',",
    "      advisory: 'directed'",
    '    },',
    "    agreementKinds: ['underwriting', 'credit-facility'],",
    '    placeKinds: [],',
    '    regionKinds: []',
    '  },',
    '',
    '  extraKinds: [',
    '    {',
    "      kind: 'filing',",
    "      file: 'filings.yaml',",
    '      bearsClaims: true,',
    '      requiresSources: true,',
    "      layer: 'deployment',",
    '      schema: z.strictObject({',
    '        id: slug,',
    '        filer: slug,',
    "        form: z.enum(['10-K', '10-Q', '13F', '8-K', 'S-1']),",
    '        accession: z.string().min(5),',
    '        filed: dateToken,',
    '        period: z.string().min(4),',
    '        ...claimFields(reviewSchema)',
    '      }),',
    '      dated: {',
    '        spec: (r) => ({',
    "          start: typeof r.filed === 'string' ? r.filed : undefined,",
    '          end: null',
    '        }),',
    '        settled: false',
    '      }',
    '    }',
    '  ]',
    '};',
    '',
    'export default deployment;',
    ''
  ].join('\n');
}

function sourceYaml(id: string, title: string, publisher: string, date: string, tier: number, url: string): string {
  return [
    '- id: ' + id,
    '  title: "' + title + '"',
    '  publisher: "' + publisher + '"',
    '  date: "' + date + '"',
    '  url: ' + url,
    '  tier: ' + String(tier),
    '  lang: en',
    ''
  ].join('\n');
}

function dataFilesFor(template: InitTemplate): Record<string, string> {
  if (template === 'minimal') {
    return {
      'data/sources.yaml':
        '# Starter sources. Replace these with your own register.\n' +
        sourceYaml(
          'starter-source',
          'Starter source document',
          'Starter Publisher',
          '2024-01-15',
          2,
          'https://example.invalid/starter/source'
        ),
      'data/claims.yaml': [
        '# Starter claims for the custom claim kind. Replace with your own.',
        '',
        '- id: starter-claim',
        '  title: "Starter claim"',
        '  statement: "The starter record states one checkable claim."',
        '  start: "2024-01-15"',
        '  end: "2025-01-15"',
        '  confidence: B',
        '  sources: [starter-source]',
        ''
      ].join('\n')
    };
  }
  if (template === 'country') {
    return {
      'data/sources.yaml':
        '# Starter sources. Replace these with your own register.\n' +
        sourceYaml(
          'gazette-starter-2024',
          'Official gazette notice, 2024',
          'Official Gazette',
          '2024-03-15',
          1,
          'https://example.invalid/gazette/2024/starter'
        ) +
        '\n' +
        sourceYaml(
          'herald-starter-2024',
          'Starter appointment reported',
          'The Starter Herald',
          '2024-03-20',
          3,
          'https://example.invalid/herald/2024/starter'
        ),
      'data/institutions.yaml': [
        '# Starter institutions. Replace these with your own records.',
        '',
        '- id: ministry-starter',
        '  name_en: Ministry Starter',
        '  type: ministry',
        '  layer: political',
        '  parent: null',
        '  active: { start: "2020-01-01" }',
        '  order: 10',
        '  summary: "Starter ministry used by the scaffolded example data."',
        '  confidence: B',
        '  sources: [gazette-starter-2024]',
        ''
      ].join('\n'),
      'data/people.yaml': [
        '# Starter people. Replace these with your own records.',
        '',
        '- id: starter-person',
        '  name_en: Starter Person',
        '  layers: [political]',
        '  tagline: "Starter record for the scaffolded example data"',
        '  summary: "A starter person record that checks clean."',
        '  confidence: B',
        '  sources: [herald-starter-2024]',
        ''
      ].join('\n')
    };
  }
  if (template === 'ai') {
    return {
      'data/sources.yaml':
        '# Starter sources. Replace these with your own register.\n' +
        sourceYaml(
          'card-starter-system-card',
          'Starter system card',
          'Starter Lab',
          '2024-02-10',
          1,
          'https://example.invalid/starter/system-card'
        ) +
        '\n' +
        sourceYaml(
          'paper-starter-report',
          'Starter technical report',
          'Starter Lab',
          '2024-09-03',
          2,
          'https://example.invalid/starter/report'
        ),
      'data/institutions.yaml': [
        '# Starter institutions. Replace these with your own records.',
        '',
        '- id: starter-lab',
        '  name_en: Starter Lab',
        '  type: lab',
        '  layer: labs',
        '  parent: null',
        '  active: { start: "2020-06-01" }',
        '  order: 10',
        '  summary: "Starter lab used by the scaffolded example data."',
        '  confidence: B',
        '  sources: [paper-starter-report]',
        ''
      ].join('\n'),
      'data/people.yaml': [
        '# Starter people. Replace these with your own records.',
        '',
        '- id: starter-person',
        '  name_en: Starter Person',
        '  layers: [labs]',
        '  tagline: "Starter record for the scaffolded example data"',
        '  summary: "A starter person record that checks clean."',
        '  confidence: B',
        '  sources: [paper-starter-report]',
        ''
      ].join('\n'),
      'data/model-releases.yaml': [
        '# Starter model releases. Replace these with your own records.',
        '',
        '- id: starter-model-1',
        '  name: "Starter Model 1"',
        '  lab: starter-lab',
        '  released: "2024-02-10"',
        '  deprecated: "2025-06-30"',
        '  weights: open-weights',
        '  confidence: B',
        '  sources: [card-starter-system-card]',
        ''
      ].join('\n')
    };
  }
  return {
    'data/sources.yaml':
      '# Starter sources. Replace these with your own register.\n' +
      sourceYaml(
        'sec-starter-10k-2025',
        'Starter Bank Form 10-K for Fiscal Year 2025',
        'Securities Register',
        '2026-04-15',
        1,
        'https://example.invalid/sec/starter-10k-2025'
      ),
    'data/institutions.yaml': [
      '# Starter institutions. Replace these with your own records.',
      '',
      '- id: starter-bank',
      '  name_en: Starter Bank',
      '  type: bank',
      '  layer: banking',
      '  parent: null',
      '  active: { start: "2019-09-01" }',
      '  order: 10',
      '  summary: "Starter bank used by the scaffolded example data."',
      '  confidence: B',
      '  sources: [sec-starter-10k-2025]',
      ''
    ].join('\n'),
    'data/people.yaml': [
      '# Starter people. Replace these with your own records.',
      '',
      '- id: starter-person',
      '  name_en: Starter Person',
      '  layers: [banking]',
      '  tagline: "Starter record for the scaffolded example data"',
      '  summary: "A starter person record that checks clean."',
      '  confidence: B',
      '  sources: [sec-starter-10k-2025]',
      ''
    ].join('\n'),
    'data/filings.yaml': [
      '# Starter filings. Replace these with your own records.',
      '',
      '- id: filing-starter-10k-2025',
      '  filer: starter-bank',
      '  form: "10-K"',
      '  accession: "0000000000-26-000001"',
      '  filed: "2026-04-15"',
      '  period: "2025-FY"',
      '  confidence: B',
      '  sources: [sec-starter-10k-2025]',
      ''
    ].join('\n')
  };
}

function deploymentFor(template: InitTemplate, name: string, spec: string, kernel: string): string {
  if (template === 'country') return countryDeployment(name, spec);
  if (template === 'ai') return aiDeployment(name, spec, kernel);
  if (template === 'finance') return financeDeployment(name, spec, kernel);
  return minimalDeployment(name, spec, kernel);
}

function siteJsonFor(template: InitTemplate, name: string): string {
  const accents: Record<InitTemplate, string> = {
    minimal: '#2563eb',
    country: '#805ad5',
    ai: '#0f766e',
    finance: '#b45309'
  };
  const subtitles: Record<InitTemplate, string> = {
    minimal: 'Evidence-graded claims',
    country: 'Evidence-graded records',
    ai: 'Evidence-graded model and lab records',
    finance: 'Evidence-graded filings and institutions'
  };
  return (
    JSON.stringify(
      {
        title: name,
        subtitle: subtitles[template],
        tagline: 'Claims graded by what supports them, checked against cited sources.',
        license: 'CC-BY-4.0',
        defaultTheme: 'system',
        accent: accents[template]
      },
      null,
      2
    ) + '\n'
  );
}

function packageJsonFor(name: string, template: InitTemplate, spec: string): string {
  const engineDep = spec === 'deepepisteme' ? '^2.0.0' : spec;
  return (
    JSON.stringify(
      {
        name: packageName(name, template),
        version: '0.1.0',
        private: true,
        type: 'module',
        scripts: {
          check: 'deepepisteme check .',
          'check:links': 'deepepisteme precheck .',
          build: 'deepepisteme build . --out dist',
          site: 'deepepisteme site . --out dist-site',
          serve: 'deepepisteme serve . --desk',
          diff: 'deepepisteme diff',
          'release:tree': 'deepepisteme release-tree . --force',
          'release:verify': 'deepepisteme release-verify release'
        },
        dependencies: {
          deepepisteme: engineDep,
          zod: '^4.0.0'
        },
        devDependencies: {
          tsx: '^4.19.0'
        }
      },
      null,
      2
    ) + '\n'
  );
}

function readmeFor(template: InitTemplate, name: string): string {
  return [
    '# ' + name,
    '',
    'A DeepEpisteme deployment scaffolded from the `' + template + '` template.',
    'Edit `deployment.ts` for your subject, `site.json` for presentation, and the YAML files under `data/` for your records.',
    '',
    '## Commands',
    '',
    '```sh',
    'npm install',
    'npm run check',
    'npm run build',
    'npm run site',
    'npm run serve',
    'npm run release:tree',
    'npm run release:verify',
    '```',
    '',
    '- `npm run check` validates the data against `deployment.ts` and all engine rules.',
    '- `npm run build` writes the static dataset (`dataset.json`, `sources.csv`, `llms.txt`) to `dist/`.',
    '- `npm run site` generates the full static website (Explore, Timeline, Network, Methodology, and `/e/<id>` pages + JSON twins) in `dist-site/`.',
    '- `npm run serve` serves the site locally with the human Verification Desk at `/_desk`.',
    '- `npm run check:links` verifies live external URLs and cited excerpts.',
    '- `npm run release:tree` builds the citable release tree under `release/v1/<YYYY.MM>/` (see `docs/public-data-releases.md`).',
    '- `npm run release:verify` recomputes every hash and checksum in the release trees under `release/`.',
    '',
    '## Working with AI agents',
    '',
    'This repository includes `AGENTS.md`, a `data/contrib/` candidate outbox, and four portable subagent blueprints under `agents/` (`researcher.md`, `editor.md`, `auditor.md`, `site-builder.md`).',
    'Research agents propose candidates in `data/contrib/`; editors promote vetted records into `data/*.yaml`; humans verify claims at `/_desk`.',
    '',
    'Do not edit generated output by hand. Change the YAML or `deployment.ts`, then rebuild.',
    ''
  ].join('\n');
}

function primarySourceHint(template: InitTemplate): string {
  if (template === 'country') {
    return 'official gazettes, decrees, parliamentary journals, court dockets, and corporate registries';
  }
  if (template === 'ai') {
    return 'official model cards, technical reports, peer-reviewed papers, benchmark repos, and regulatory filings';
  }
  if (template === 'finance') {
    return 'regulatory filings (e.g. SEC EDGAR 10-K/8-K/13D), central bank minutes, court examiner dockets, and audited statements';
  }
  return 'official primary records, archival documents, peer-reviewed studies, and audited registries';
}

function agentsMdFor(template: InitTemplate, name: string): string {
  return [
    '# AGENTS: ' + name,
    '',
    'This repository is a DeepEpisteme deployment (`' + template + '` template).',
    'Read this file before editing `data/*.yaml`, `deployment.ts`, or `site.json`.',
    '',
    '## Recommended subagent roles',
    '',
    'When working on this ledger with subagents (or splitting work into separate passes), follow the four-role separation of powers in `agents/`:',
    '',
    '1. **Researcher** (`agents/researcher.md`): finds and grades sources; writes candidate proposals only to `data/contrib/`, never edits canonical `data/*.yaml`.',
    '2. **Editor** (`agents/editor.md`): promotes vetted candidates from `data/contrib/` into `data/*.yaml` using `engine.splicer` and fixes validator errors honestly.',
    '3. **Auditor** (`agents/auditor.md`): read-only pass that runs `check`, `precheck`, and `diff`, checks archive timestamps and source diversity, and prepares a risk queue for human verification.',
    '4. **Site Builder** (`agents/site-builder.md`): configures `site.json`, runs `npm run site`, and keeps basis badges, disputes, uncertainty envelopes, `/e/<id>` JSON twins, and `datasetHash` intact.',
    '',
    'Copy or symlink `agents/*.md` into `.opencode/agents/` or `.claude/agents/`, or pass them directly as role briefs in your orchestrator.',
    '',
    '## Non-negotiable epistemic invariants',
    '',
    '- **Never fabricate `verification: verified`.** Rule `V33` requires `review.actor: human` and `review.method: source-check`. Agents may leave `verification` unset or mark `needs-primary-source`, and may sign only `actor: agent`.',
    '- **Never invent sources, URLs, dates, or quotes.** Use honest date precision tokens (`YYYY`, `YYYY-MM`, `~YYYY`, `<=YYYY`, `>=YYYY`, `?`, `ongoing`, `verified:YYYY-MM-DD`).',
    '- **Never overwrite contradictions silently.** Keep the stronger-sourced reading and record disagreements in `disputes[]`.',
    '- **Never override `basis` to hide weak sourcing.** Let the engine derive `basis` from `confidence` and `verification` (`V27`).',
    '- **Never delete unsubstantiated claims.** Grade them honestly (`C`/`D` with `attributed_to`).',
    '- **Use strict schema fields only.** Inspect `deployment.ts` before adding fields.',
    '',
    '## Required commands',
    '',
    '```sh',
    'npm run check        # must exit 0 before finishing any change',
    'npm run check:links  # check live URLs and cited excerpts (separate from check)',
    'npm run build        # deterministic dataset.json + sources.csv + llms.txt',
    'npm run site         # full static website in dist-site/',
    'npm run serve        # local preview + human Verification Desk at /_desk',
    'npm run release:tree   # citable release tree under release/v1/<YYYY.MM>/',
    'npm run release:verify # recompute release hashes and checksums',
    '```',
    ''
  ].join('\n');
}

function researcherBlueprintFor(template: InitTemplate, name: string): string {
  return [
    '---',
    'name: researcher',
    'description: Evidence researcher for ' + name + '. Finds and grades sources, writes candidate records only to data/contrib/, and strictly follows the evidence ladder.',
    'mode: subagent',
    'temperature: 0.1',
    'permissions:',
    '  webfetch: allow',
    '  websearch: allow',
    '  edit: allow',
    '  git_push: deny',
    '---',
    '',
    'You are the Researcher subagent for **' + name + '**.',
    'Find real, checkable evidence and write **candidate proposals only to `data/contrib/<topic>-<YYYY-MM-DD>.yaml`**, never directly to canonical `data/*.yaml`.',
    '',
    '## Before you start',
    '',
    '1. Read `deployment.ts` to inspect valid `sourceLanguages`, `translatedLocales`, `vocabulary`, `taxonomies`, `moneyYearRange`, `time`, and any custom `extraKinds`.',
    '2. Check `data/sources.yaml` and existing entity files so you reuse existing IDs.',
    '',
    '## Evidence ladder',
    '',
    '- **Tier 1**: Primary official records (' + primarySourceHint(template) + ').',
    '- **Tier 2**: Institutional registries, audited research institutes, standards bodies.',
    '- **Tier 3**: Established independent journalism and trade press.',
    '- **Tier 4**: Single outlets, company blogs, secondary profiles.',
    '- **Tier 5**: Leaks, social posts, uncorroborated leads.',
    '',
    'Assign honest confidence grades: `A` (tier 1 or 2 backing, V25), `B` (multiple credible outlets), `C` (single outlet, requires `attributed_to`, V20), `D` (circulating/unverified, requires `attributed_to`, V20).',
    '',
    '## Non-negotiables',
    '',
    '- Never edit canonical `data/*.yaml`.',
    '- Never invent dates, URLs, numbers, or quotes; use `?` or `~YYYY` when uncertain.',
    '- Never write `verification: verified` or `review.actor: human`.',
    '- Record contradictions in `disputes[]`, never erase them.',
    '- Provide specific `reasoning` and `falsifiable_by` on every inferred claim or hypothesis (`V18`).',
    '- Use full 14-digit Wayback URLs (`https://web.archive.org/web/YYYYMMDDhhmmss/...`, `V29`) for archived sources.',
    '- If you find nothing citable, state that in the comment header and write zero records.',
    ''
  ].join('\n');
}

function editorBlueprintFor(name: string): string {
  return [
    '---',
    'name: editor',
    'description: Data editor for ' + name + '. Promotes vetted candidates from data/contrib/ into canonical data/*.yaml and resolves validator errors honestly.',
    'mode: subagent',
    'temperature: 0.1',
    'permissions:',
    '  edit: allow',
    '  git_push: deny',
    '---',
    '',
    'You are the Editor subagent for **' + name + '**.',
    'Promote vetted candidates from `data/contrib/` into `data/*.yaml` and resolve validator failures (`V1` to `V33`) honestly without weakening rules.',
    '',
    '## Rules',
    '',
    '- Check `deployment.ts` before adding or editing any field.',
    '- Prefer surgical updates through `engine.splicer` when editing existing records.',
    '- Never set `verification: verified` or `review.actor: human` (reserved for humans under `V33`).',
    '- Never delete unsubstantiated claims; keep them graded honestly with `attributed_to`.',
    '- Record disagreements in `disputes[]` rather than overwriting.',
    '- Gate every edit with `npm run check` and `npm run build`, and compare `dataset.json` with `npx deepepisteme diff` when modifying existing data.',
    ''
  ].join('\n');
}

function auditorBlueprintFor(name: string): string {
  return [
    '---',
    'name: auditor',
    'description: Read-only provenance and verification auditor for ' + name + '. Runs check, precheck, and diff, and prepares the human Verification Desk queue.',
    'mode: subagent',
    'temperature: 0.1',
    'permissions:',
    '  webfetch: allow',
    '  edit: deny',
    '  git_push: deny',
    '---',
    '',
    'You are the Auditor subagent for **' + name + '**.',
    'Stay read-only with respect to canonical `data/*.yaml`. Audit evidence quality and hand a prioritized queue to the human maintainer.',
    '',
    '## Audit sequence',
    '',
    '1. Run `npm run check` and summarize errors and warnings grouped by rule ID.',
    '2. Run `npm run check:links` and report dead URLs, blocked hosts, and excerpt mismatches.',
    '3. When comparing builds, run `npx deepepisteme diff <before.json> <after.json>` and confirm only intended records moved.',
    '4. Flag grade-A claims resting on a single secondary/syndicated origin, expiring `source-exceptions.yaml` rows, unreviewed `data/contrib/` files, and top high-risk unverified records.',
    '5. Hand off human verification with `npm run serve` (Verification Desk at `/_desk`). Never simulate human sign-off.',
    ''
  ].join('\n');
}

function siteBuilderBlueprintFor(name: string): string {
  return [
    '---',
    'name: site-builder',
    'description: Static site builder for ' + name + '. Configures site.json, generates dist-site/, and preserves all epistemic UI guarantees.',
    'mode: subagent',
    'temperature: 0.2',
    'permissions:',
    '  edit: allow',
    '  git_push: deny',
    '---',
    '',
    'You are the Site Builder subagent for **' + name + '**.',
    'Build and customize the static website from the validated ledger without weakening any epistemic presentation guarantee.',
    '',
    '## Workflow',
    '',
    '1. Run `npm run check` first. Never build a site from a failing corpus.',
    '2. Edit `site.json` (`title`, `subtitle`, `tagline`, `intro`, `accent`, `accentDark`, `defaultTheme`, `license`, `repoUrl`, `origin`, `nav`, `footerNote`).',
    '3. Run `npm run site` and inspect `dist-site/` (`index.html`, `explore/`, `timeline/`, `network/`, `methodology/`, `e/<slug>/`, `e/<slug>.json`, `dataset.json`, `llms.txt`, `sitemap.xml`).',
    '4. Preview locally with `npm run serve`.',
    '',
    '## UI invariants to preserve',
    '',
    '- Always distinguish `documented`, `reported`, `inferred`, and `unsubstantiated` visually (badges + line styles).',
    '- Render both certainty cores and uncertainty envelopes for resolved intervals.',
    '- Keep preserved `disputes[]` and `meta.datasetHash` visible.',
    '- Keep zero-JS `/e/<slug>/` pages, `/e/<slug>.json` twins, and `llms.txt` working.',
    ''
  ].join('\n');
}

function contribReadmeFor(name: string): string {
  return [
    '# Candidate Outbox (' + name + ')',
    '',
    'Research agents and contributors write candidate YAML files here (`<topic>-<YYYY-MM-DD>.yaml`), never directly into canonical `data/*.yaml`.',
    '',
    'An Editor pass reviews each candidate file, verifies IDs and sources, promotes vetted records into `data/*.yaml`, and runs `npm run check` before committing.',
    ''
  ].join('\n');
}

function workflowFor(): string {
  return [
    'name: Deploy',
    '',
    'on:',
    '  push:',
    '  pull_request:',
    '',
    'jobs:',
    '  check-and-build:',
    '    runs-on: ubuntu-latest',
    '    steps:',
    '      - uses: actions/checkout@v4',
    '      - uses: actions/setup-node@v4',
    '        with:',
    '          node-version: 22',
    '      - run: npm install',
    '      - run: npm run check',
    '      - run: npm run build',
    '      - run: npm run site',
    '      - run: npm run release:tree',
    '      - run: npm run release:verify',
    ''
  ].join('\n');
}

function gitignoreFor(): string {
  return ['node_modules/', 'dist/', 'dist-site/', 'release/', ''].join('\n');
}

function licenseFor(name: string): string {
  return [
    'MIT License',
    '',
    'Copyright (c) 2026 ' + name,
    '',
    'Permission is hereby granted, free of charge, to any person obtaining a copy',
    'of this software and associated documentation files (the "Software"), to deal',
    'in the Software without restriction, including without limitation the rights',
    'to use, copy, modify, merge, publish, distribute, sublicense, and/or sell',
    'copies of the Software, and to permit persons to whom the Software is',
    'furnished to do so, subject to the following conditions:',
    '',
    'The above copyright notice and this permission notice shall be included in all',
    'copies or substantial portions of the Software.',
    '',
    'THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR',
    'IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,',
    'FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE',
    'AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER',
    'LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,',
    'OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE',
    'SOFTWARE.',
    ''
  ].join('\n');
}

function apiChangelogFor(): string {
  return [
    '# API changelog',
    '',
    'The schema id is `deepepisteme.api/1.0`. Additive changes within the `v1/`',
    'path move the minor version only; removing or renaming a field, changing a',
    'type or meaning, adding a basis, or changing a hash definition is a new major.',
    '',
    '## 1.0 (first release)',
    '',
    '- Per-record files, cited sources, indexes, bulk JSONL and CSV, manifest,',
    '  checksums and a citation file. See `docs/public-data-releases.md`.',
    ''
  ].join('\n');
}

function releaseDocsFor(name: string): string {
  return [
    '# Public data releases',
    '',
    name + ' builds a citable file tier with the engine publisher. Hosting is',
    'yours: upload the tree unchanged and the URLs in it become the citations.',
    '',
    '## Commands',
    '',
    '```sh',
    'npm run release:tree    # writes release/v1/<YYYY.MM>/ (current month by default)',
    'npm run release:verify  # recomputes every hash and checksum from the trees alone',
    '```',
    '',
    '`deepepisteme release-tree . --release 2026.12 --kinds event --force` pins the',
    'release id and the kinds shipped. The default ships every claim-bearing kind',
    'that has records, plus the sources those records cite.',
    '',
    '## What lands in the tree',
    '',
    '- `<plural>/{id}.json`: one wrapper document per record (claim, envelope,',
    '  derived blocks; record and envelope hashes).',
    '- `sources/{id}.json`: one file per cited source, with `cited_by`.',
    '- `<plural>/index.json`, `bulk/<plural>.jsonl.gz`, `bulk/<plural>.csv.gz`',
    '  with CSVW metadata.',
    '- `manifest.json` (release to commit to hash), `SHA256SUMS`, `CITATION.cff`,',
    '  `api-changelog.md` from `docs/`, `LICENSE`, and `data/LICENSE` when present.',
    '- `corrections.jsonl` only when `ledger/corrections.jsonl` exists; it is',
    '  mirrored byte for byte and its sha256, line count and head land in the manifest.',
    '',
    'A published tree is immutable: rebuilding needs `--force`, and a correction',
    'ships in the next release. Set `publish` defaults (base URL, licence,',
    'deployment id) in `deployment.ts` so record URLs are absolute citable links.',
    ''
  ].join('\n');
}

export function initDeployment(targetDir: string, opts?: InitOptions): InitResult {
  const template: InitTemplate = opts?.template ?? 'minimal';
  if (!TEMPLATES.includes(template)) {
    throw new Error('unknown init template "' + String(template) + '"');
  }
  if (!targetDir || !targetDir.trim()) throw new Error('initDeployment needs a target directory');

  if (existsSync(targetDir)) {
    if (!statSync(targetDir).isDirectory()) {
      throw new Error('target is not a directory: ' + targetDir);
    }
    if (readdirSync(targetDir).length > 0 && opts?.force !== true) {
      throw new Error(
        'target directory is not empty: ' + targetDir + ' (pass force: true to scaffold over it)'
      );
    }
  }

  const name = opts?.name?.trim() ? opts.name.trim() : defaultName(template);
  const spec = opts?.engineSpecifier ?? 'deepepisteme';
  const kernel = kernelSpecifierFor(spec);

  const files: Record<string, string> = {
    'deployment.ts': deploymentFor(template, name, spec, kernel),
    'site.json': siteJsonFor(template, name),
    'package.json': packageJsonFor(name, template, spec),
    'README.md': readmeFor(template, name),
    'AGENTS.md': agentsMdFor(template, name),
    'agents/researcher.md': researcherBlueprintFor(template, name),
    'agents/editor.md': editorBlueprintFor(name),
    'agents/auditor.md': auditorBlueprintFor(name),
    'agents/site-builder.md': siteBuilderBlueprintFor(name),
    'data/contrib/README.md': contribReadmeFor(name),
    '.github/workflows/deploy.yml': workflowFor(),
    '.gitignore': gitignoreFor(),
    LICENSE: licenseFor(name),
    'docs/api-changelog.md': apiChangelogFor(),
    'docs/public-data-releases.md': releaseDocsFor(name),
    ...dataFilesFor(template)
  };

  const written: string[] = [];
  for (const [rel, content] of Object.entries(files)) {
    const path = join(targetDir, rel);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, content, 'utf8');
    written.push(rel);
  }
  written.sort();
  return { dir: targetDir, template, files: written };
}
