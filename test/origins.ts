/**
 * test/origins.ts: evidence-lineage origin counts, V26 warnings, independent
 * origins in resolved datasets, dataset assembly and release derivation.
 */

import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { z } from 'zod';
import { createEngine, type Deployment, type KindDefinition } from '../src/engine.ts';
import { ruritania } from '../examples/ruritania/deployment.ts';
import { NO_EXCEPTIONS } from '../src/kernel/exceptions.ts';
import { countLineageEntries, type EvidenceLike } from '../src/kernel/origins.ts';
import { V26, type RuleContext } from '../src/kernel/rules.ts';

let failures = 0;
let passes = 0;

function assert(name: string, cond: boolean, detail = '') {
  if (cond) {
    passes++;
    console.log(`  ✓ ${name}`);
  } else {
    failures++;
    console.error(`  ✗ ${name}${detail ? `: ${detail}` : ''}`);
  }
}

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const BIN = join(ROOT, 'bin', 'deepepisteme.js');

const lineageStepSchema = z.object({
  publisher: z.string(),
  url: z.string().optional()
});

const evidenceEntrySchema = z.object({
  lineage: z.array(lineageStepSchema).optional()
});

const ASSERTION_KIND: KindDefinition = {
  kind: 'assertion',
  file: 'assertions.yaml',
  schema: z.strictObject({
    id: z.string(),
    statement: z.string().optional(),
    confidence: z.enum(['A', 'B', 'C', 'D']).default('B'),
    verification: z.enum(['unflagged', 'verified', 'needs-primary-source', 'disputed']).default('unflagged'),
    basis: z.enum(['documented', 'reported', 'inferred', 'unsubstantiated']).optional(),
    sources: z.array(z.string()).default([]),
    source_relation: z
      .enum([
        'direct-record',
        'direct-report',
        'corroborated-report',
        'single-report',
        'inference-from-records',
        'circulating-claim'
      ])
      .optional(),
    independence: z.number().int().min(1).optional(),
    evidence: z.array(evidenceEntrySchema).optional()
  }),
  bearsClaims: true,
  requiresSources: true,
  layer: 'deployment'
};

const DEPLOYMENT: Deployment = {
  name: 'Origin Ledger',
  time: ruritania.time,
  sourceLanguages: ['en'],
  atlas: { include: false },
  extraKinds: [ASSERTION_KIND]
};

const engine = createEngine(DEPLOYMENT);

function wireEvidence(count: number): EvidenceLike[] {
  return Array.from({ length: count }, (_, index) => ({
    lineage: [
      { publisher: 'Wire News Service', url: 'https://wire.example/story' },
      { publisher: `Daily ${index + 1}`, url: `https://daily-${index + 1}.example/reprint` }
    ]
  }));
}

function assertionRecord(id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    statement: `A claim recorded under ${id}.`,
    confidence: 'B',
    sources: ['s-1'],
    ...extra
  };
}

// ---------------------------------------------------------------------------------------------
// countLineageEntries
// ---------------------------------------------------------------------------------------------

{
  assert('countLineageEntries: undefined is zero', countLineageEntries(undefined) === 0);
  assert('countLineageEntries: empty evidence is zero', countLineageEntries([]) === 0);
  assert('countLineageEntries: entry without lineage is zero', countLineageEntries([{}]) === 0);
  assert('countLineageEntries: entry with empty lineage is zero', countLineageEntries([{ lineage: [] }]) === 0);
  assert(
    'countLineageEntries: archive-only origin with no publisher is zero',
    countLineageEntries([
      { lineage: [{ publisher: '', url: 'https://web.archive.org/web/2024/https://example.invalid/x' }] }
    ]) === 0
  );
  assert(
    'countLineageEntries: blank publisher and no URL is zero',
    countLineageEntries([{ lineage: [{ publisher: '   ' }] }]) === 0
  );
  assert(
    'countLineageEntries: a publisher alone is determinable',
    countLineageEntries([{ lineage: [{ publisher: 'Alpha News' }] }]) === 1
  );
  assert(
    'countLineageEntries: a URL host alone is determinable',
    countLineageEntries([{ lineage: [{ publisher: '', url: 'https://host.example/a' }] }]) === 1
  );
  assert(
    'countLineageEntries: only the first lineage step counts',
    countLineageEntries([
      {
        lineage: [
          { publisher: 'Alpha News' },
          { publisher: 'Beta News' },
          { publisher: 'Gamma News' }
        ]
      }
    ]) === 1
  );
  assert('countLineageEntries: three wire copies count three entries', countLineageEntries(wireEvidence(3)) === 3);
  assert(
    'countLineageEntries: mixed entries count only determinable lineages',
    countLineageEntries([
      { lineage: [{ publisher: '   ' }] },
      { lineage: [{ publisher: 'Alpha News' }] },
      { lineage: [{ publisher: '', url: 'https://host.example/a' }] },
      {}
    ]) === 2
  );
}

// ---------------------------------------------------------------------------------------------
// engine.resolve independentOrigins
// ---------------------------------------------------------------------------------------------

{
  const raw = {
    assertion: [
      assertionRecord('wire-collapse', {
        sources: ['s-1', 's-2', 's-3'],
        evidence: wireEvidence(3)
      }),
      assertionRecord('two-origins', {
        sources: ['s-1', 's-2'],
        evidence: [
          { lineage: [{ publisher: 'Alpha News', url: 'https://alpha.example/1' }] },
          { lineage: [{ publisher: 'Beta News', url: 'https://beta.example/1' }] }
        ]
      }),
      assertionRecord('no-lineage', { evidence: [{}] }),
      assertionRecord('no-evidence'),
      assertionRecord('archive-only', {
        evidence: [
          {
            lineage: [
              { publisher: '', url: 'https://web.archive.org/web/2024/https://example.invalid/x' }
            ]
          }
        ]
      }),
      assertionRecord('empty-lineage', { evidence: [{ lineage: [] }] })
    ]
  };
  const parsed = engine.parse(raw);
  assert('resolve fixture parses clean', parsed.findings.length === 0, JSON.stringify(parsed.findings));
  const resolved = engine.resolve(parsed.records);

  assert(
    'resolve: wire-republished copies collapse to one independent origin',
    resolved.independentOrigins.get('assertion:wire-collapse') === 1,
    String(resolved.independentOrigins.get('assertion:wire-collapse'))
  );
  assert(
    'resolve: two distinct origins count two',
    resolved.independentOrigins.get('assertion:two-origins') === 2,
    String(resolved.independentOrigins.get('assertion:two-origins'))
  );
  assert(
    'resolve: records without determinable lineage omit independentOrigins',
    !resolved.independentOrigins.has('assertion:no-lineage') &&
      !resolved.independentOrigins.has('assertion:no-evidence') &&
      !resolved.independentOrigins.has('assertion:archive-only') &&
      !resolved.independentOrigins.has('assertion:empty-lineage')
  );
  assert('resolve: independentOrigins holds only computed records', resolved.independentOrigins.size === 2);
}

// ---------------------------------------------------------------------------------------------
// V26 warnings
// ---------------------------------------------------------------------------------------------

{
  const v26Of = (record: Record<string, unknown>, id: string) => {
    const parsed = engine.parse({ assertion: [record] });
    assert(`V26 fixture ${id}: parses clean`, parsed.findings.length === 0, JSON.stringify(parsed.findings));
    const checked = engine.check({ assertion: [record] });
    return checked.findings.filter((finding) => finding.rule === 'V26');
  };

  // 1. Declared corroborated-report collapses to one origin.
  {
    const findings = v26Of(
      assertionRecord('wire-corroborated', {
        sources: ['s-1', 's-2', 's-3'],
        source_relation: 'corroborated-report',
        independence: 1,
        evidence: wireEvidence(3)
      }),
      'wire-corroborated'
    );
    assert(
      'V26: corroborated-report with one computed origin warns once',
      findings.length === 1 &&
        findings[0]?.severity === 'warning' &&
        findings[0]?.record?.kind === 'assertion' &&
        findings[0]?.record?.id === 'wire-corroborated' &&
        findings[0]?.message ===
          'source_relation "corroborated-report" collapses to 1 independent origin(s) from evidence lineage (V26)',
      JSON.stringify(findings)
    );
  }

  // 2. Declared independence exceeds the computed origin count.
  {
    const findings = v26Of(
      assertionRecord('wire-overdeclared', {
        sources: ['s-1', 's-2', 's-3'],
        independence: 3,
        evidence: wireEvidence(3)
      }),
      'wire-overdeclared'
    );
    assert(
      'V26: declared independence above computed origins warns once',
      findings.length === 1 &&
        findings[0]?.severity === 'warning' &&
        findings[0]?.message ===
          'declared independence 3 exceeds computed independentOrigins 1 from evidence lineage (V26)',
      JSON.stringify(findings)
    );
  }

  // 3. Neither relation nor independence declared: silent collapse warning.
  {
    const findings = v26Of(
      assertionRecord('wire-silent', {
        sources: ['s-1', 's-2', 's-3'],
        evidence: wireEvidence(3)
      }),
      'wire-silent'
    );
    assert(
      'V26: three lineage entries collapsing silently to one origin warns once',
      findings.length === 1 &&
        findings[0]?.severity === 'warning' &&
        findings[0]?.message === '3 evidence entries with lineage collapse to 1 independent origin (V26)',
      JSON.stringify(findings)
    );
  }

  // 3b. Two silently collapsing entries also warn.
  {
    const findings = v26Of(
      assertionRecord('wire-two', {
        sources: ['s-1', 's-2'],
        evidence: wireEvidence(2)
      }),
      'wire-two'
    );
    assert(
      'V26: two lineage entries collapsing to one origin warns',
      findings.length === 1 &&
        findings[0]?.message === '2 evidence entries with lineage collapse to 1 independent origin (V26)',
      JSON.stringify(findings)
    );
  }

  // 1 + 2 together: both declarations warn independently.
  {
    const findings = v26Of(
      assertionRecord('wire-both', {
        sources: ['s-1', 's-2', 's-3'],
        source_relation: 'corroborated-report',
        independence: 3,
        evidence: wireEvidence(3)
      }),
      'wire-both'
    );
    assert(
      'V26: overdeclared independence and corroborated-report each warn',
      findings.length === 2 &&
        findings.some((finding) => finding.message.startsWith('declared independence 3 exceeds computed independentOrigins 1')) &&
        findings.some((finding) => finding.message.startsWith('source_relation "corroborated-report" collapses to 1')),
      JSON.stringify(findings)
    );
  }

  // 4. Honest single-report with independence one: no warning.
  {
    const findings = v26Of(
      assertionRecord('wire-honest', {
        sources: ['s-1', 's-2', 's-3'],
        source_relation: 'single-report',
        independence: 1,
        evidence: wireEvidence(3)
      }),
      'wire-honest'
    );
    assert('V26: honest single-report with independence one warns nothing', findings.length === 0, JSON.stringify(findings));
  }

  // 5. Two distinct origins with corroborated-report: no warning.
  {
    const record = assertionRecord('wire-two-origins', {
      sources: ['s-1', 's-2'],
      source_relation: 'corroborated-report',
      independence: 2,
      evidence: [
        { lineage: [{ publisher: 'Alpha News', url: 'https://alpha.example/1' }] },
        { lineage: [{ publisher: 'Beta News', url: 'https://beta.example/1' }] }
      ]
    });
    const findings = v26Of(record, 'wire-two-origins');
    assert('V26: two distinct origins with corroborated-report warns nothing', findings.length === 0, JSON.stringify(findings));
    const resolved = engine.resolve(engine.parse({ assertion: [record] }).records);
    assert('V26: two distinct origins resolve to two', resolved.independentOrigins.get('assertion:wire-two-origins') === 2);
  }

  // 6. No determinable lineage means no V26 warning.
  {
    const findings = v26Of(
      assertionRecord('wire-no-lineage', {
        sources: ['s-1', 's-2'],
        source_relation: 'corroborated-report',
        independence: 1,
        evidence: [{}]
      }),
      'wire-no-lineage'
    );
    assert('V26: unknown computed origin skips warnings', findings.length === 0, JSON.stringify(findings));
  }

  // 7. The rule also works directly with its TypeScript fallback and from a resolved map.
  {
    const context = (resolved?: RuleContext['resolved']): RuleContext => ({
      records: {
        assertion: [
          assertionRecord('direct-fallback', {
            sources: ['s-1', 's-2', 's-3'],
            evidence: wireEvidence(3)
          })
        ]
      } as unknown as RuleContext['records'],
      exceptions: NO_EXCEPTIONS,
      claimKinds: new Set(['assertion']),
      registries: new Set(),
      ...(resolved !== undefined ? { resolved } : {})
    });
    const fallback = V26.run(context());
    assert(
      'V26: direct run falls back to countOrigins without a resolved view',
      fallback.length === 1 &&
        fallback[0]?.message === '3 evidence entries with lineage collapse to 1 independent origin (V26)',
      JSON.stringify(fallback)
    );
    const withMap = V26.run(
      context({
        index: new Map(),
        basis: new Map(),
        intervals: new Map(),
        independentOrigins: new Map([['assertion:direct-fallback', 1]]),
        cutoff: engine.time.cutoff
      })
    );
    assert('V26: direct run reads independentOrigins from the resolved view', withMap.length === 1);
  }
}

// ---------------------------------------------------------------------------------------------
// Dataset assembly and release tree derivation
// ---------------------------------------------------------------------------------------------

{
  const record = {
    id: 'with-lineage',
    statement: 'A claim carried by one wire report.',
    confidence: 'B' as const,
    verification: 'unflagged' as const,
    basis: 'reported' as const,
    sources: ['s-1'],
    evidence: wireEvidence(1)
  };

  const projectedWith = engine.publish.projectRecord(
    'assertion',
    { ...record, independentOrigins: 1 },
    {}
  ) as {
    record_hash?: string;
    claim?: Record<string, unknown>;
    derived?: Record<string, unknown>;
  };
  const projectedWithout = engine.publish.projectRecord('assertion', record, {}) as {
    record_hash?: string;
    claim?: Record<string, unknown>;
    derived?: Record<string, unknown>;
  };
  assert(
    'publish: derived.independent_origins surfaces the plain count',
    projectedWith.derived?.independent_origins === 1,
    JSON.stringify(projectedWith.derived)
  );
  assert(
    'publish: independentOrigins is derived and leaves the claim untouched',
    projectedWith.claim?.independentOrigins === undefined &&
      projectedWith.record_hash === projectedWithout.record_hash,
    JSON.stringify(projectedWith.claim)
  );
  assert(
    'publish: without independentOrigins the derived field is omitted',
    projectedWithout.derived !== undefined &&
      !Object.prototype.hasOwnProperty.call(projectedWithout.derived, 'independent_origins'),
    JSON.stringify(projectedWithout.derived)
  );

  const files = engine.publish.buildReleaseTree(
    {
      meta: { datasetHash: 'a'.repeat(64) },
      source: [
        {
          id: 's-1',
          title: 'Wire report',
          publisher: 'Wire Service',
          date: '2024-01-01',
          url: 'https://wire.example/story',
          tier: 3,
          lang: 'en'
        }
      ],
      assertion: [{ ...record, independentOrigins: 1 }]
    },
    { release: '2026.06', baseUrl: 'https://data.example.invalid' }
  );
  const recordFile = files.get('assertions/with-lineage.json');
  let derivedCount: unknown;
  let claimKeys: string[] = [];
  try {
    const doc = JSON.parse(recordFile?.toString('utf8') ?? '{}') as {
      data?: { derived?: Record<string, unknown>; claim?: Record<string, unknown> };
    };
    derivedCount = doc.data?.derived?.independent_origins;
    claimKeys = Object.keys(doc.data?.claim ?? {});
  } catch {
    derivedCount = undefined;
  }
  assert(
    'release tree: the record file carries derived.independent_origins',
    recordFile !== undefined && derivedCount === 1,
    String(derivedCount)
  );
  assert(
    'release tree: independentOrigins does not enter the claim block',
    claimKeys.length > 0 && !claimKeys.includes('independentOrigins') && !claimKeys.includes('independent_origins'),
    claimKeys.join(',')
  );
}

// ---------------------------------------------------------------------------------------------
// CLI assembleDataset: independentOrigins added only when defined
// ---------------------------------------------------------------------------------------------

{
  const work = mkdtempSync(join(ROOT, '.tmp-origins-'));
  try {
    const dir = join(work, 'deployment');
    const outDir = join(work, 'out');
    mkdirSync(join(dir, 'data'), { recursive: true });
    const engineSpec = pathToFileURL(join(ROOT, 'src', 'engine.ts')).href;
    const deploymentSource = [
      `import type { Deployment } from ${JSON.stringify(engineSpec)};`,
      "import { z } from 'zod';",
      '',
      'export default {',
      "  name: 'Origin Ledger',",
      '  time: {',
      "    floor: '1900-01-01',",
      "    cutoff: '2026-06-01',",
      '    beforeWindowYears: 8,',
      '    approxSlackDays: { year: 365, month: 92 }',
      '  },',
      "  sourceLanguages: ['en'],",
      '  atlas: { include: false },',
      '  extraKinds: [',
      '    {',
      "      kind: 'assertion',",
      "      file: 'assertions.yaml',",
      '      bearsClaims: true,',
      '      requiresSources: true,',
      "      layer: 'deployment',",
      '      schema: z.strictObject({',
      '        id: z.string(),',
      '        statement: z.string().optional(),',
      "        confidence: z.enum(['A', 'B', 'C', 'D']).default('B'),",
      "        verification: z.enum(['unflagged', 'verified', 'needs-primary-source', 'disputed']).default('unflagged'),",
      "        basis: z.enum(['documented', 'reported', 'inferred', 'unsubstantiated']).optional(),",
      '        sources: z.array(z.string()).default([]),',
      '        evidence: z.array(z.object({',
      '          lineage: z.array(z.object({ publisher: z.string(), url: z.string().optional() })).optional()',
      '        })).optional()',
      '      })',
      '    }',
      '  ]',
      '} satisfies Deployment;',
      ''
    ].join('\n');
    writeFileSync(join(dir, 'deployment.ts'), deploymentSource);
    writeFileSync(
      join(dir, 'data', 'sources.yaml'),
      [
        '- id: s-1',
        '  title: Wire story',
        '  publisher: Wire News Service',
        '  date: 2026-01-10',
        '  url: https://wire.example/story',
        '  tier: 3',
        '- id: s-2',
        '  title: Secondary report',
        '  publisher: Daily Example',
        '  date: 2026-01-11',
        '  url: https://daily.example/report',
        '  tier: 3',
        ''
      ].join('\n')
    );
    writeFileSync(
      join(dir, 'data', 'assertions.yaml'),
      [
        '- id: with-lineage',
        '  statement: A claim carried by one wire report.',
        '  sources: [s-1]',
        '  evidence:',
        '    - lineage:',
        '        - publisher: Wire News Service',
        '          url: https://wire.example/story',
        '        - publisher: Daily Example',
        '          url: https://daily.example/reprint',
        '- id: no-lineage',
        '  statement: A claim with no lineage evidence.',
        '  sources: [s-2]',
        ''
      ].join('\n')
    );

    const run = spawnSync(process.execPath, [BIN, 'build', dir, '--out', outDir], {
      cwd: ROOT,
      encoding: 'utf8'
    });
    assert('CLI build on the origins fixture exits 0', run.status === 0, `${run.status} ${run.stdout}${run.stderr}`);
    let dataset: {
      meta?: { datasetHash?: string };
      assertion?: Array<Record<string, unknown>>;
    } = {};
    try {
      dataset = JSON.parse(readFileSync(join(outDir, 'dataset.json'), 'utf8')) as typeof dataset;
    } catch {
      dataset = {};
    }
    const withLineage = dataset.assertion?.find((entry) => entry.id === 'with-lineage');
    const noLineage = dataset.assertion?.find((entry) => entry.id === 'no-lineage');
    assert(
      'assembleDataset: a record with lineage carries independentOrigins',
      withLineage?.independentOrigins === 1,
      JSON.stringify(withLineage)
    );
    assert(
      'assembleDataset: a record without lineage omits independentOrigins',
      noLineage !== undefined && !Object.prototype.hasOwnProperty.call(noLineage, 'independentOrigins'),
      JSON.stringify(noLineage)
    );
    assert(
      'assembleDataset: datasetHash recomputes over the assembled dataset',
      typeof dataset.meta?.datasetHash === 'string' &&
        dataset.meta.datasetHash.length === 64 &&
        engine.canonical.hash(dataset) === dataset.meta.datasetHash,
      dataset.meta?.datasetHash
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

console.log(`\n  ${passes} passed, ${failures} failed\n`);
if (failures) process.exit(1);
