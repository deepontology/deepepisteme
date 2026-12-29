/**
 * test/portability.ts: one engine is one deployment, and four differently
 * shaped deployments can live in one process without touching each other.
 *
 * The suite covers the portability promise in both directions:
 *
 *   - a deployment that is not a country (a model registry, a company ledger)
 *     can run on the kernel alone, with its own dated custom kind, taxonomy,
 *     money window and primary-source vocabulary;
 *   - the country furniture the atlas assumes (a bounding box, a gazette, a
 *     corporate registry, translated locales, source languages) is optional,
 *     and a wrong value is refused at createEngine rather than at parse;
 *   - the built-in atlas engine and three deployment-shaped engines keep their
 *     own schemas, rules, required source kinds, overclaim checks and matchers;
 *   - the canonical hash of the example deployment is stable across build
 *     timestamps.
 *
 * Nothing here imports the other example deployments. Their engines are built
 * from inline fixtures so the suite stays self-contained.
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';

import { createEngine, type Deployment, type Finding, type KindDefinition, type RawDataset } from '../src/engine.ts';
import { Confidence, Verification } from '../src/kernel/basis.ts';
import { dateToken } from '../src/kernel/kinds.ts';
import { ruritania } from '../examples/ruritania/deployment.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const DATA_DIR = join(ROOT, 'examples', 'ruritania', 'data');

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

function throwsWith(fn: () => unknown, needle: string): boolean {
  try {
    fn();
    return false;
  } catch (e) {
    return String((e as Error).message).includes(needle);
  }
}

function hasRule(findings: readonly Finding[], rule: string): boolean {
  return findings.some((f) => f.rule === rule);
}

function ruleIds(findings: readonly Finding[]): string {
  return findings.map((f) => f.rule).join(',');
}

function tokenOf(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

// ---------------------------------------------------------------------------------------------
// Shared fixtures
// ---------------------------------------------------------------------------------------------

const TIME = ruritania.time;

/** The smallest vocabulary an atlas deployment can carry. */
const VOCAB: NonNullable<Deployment['vocabulary']> = {
  layers: ['political'],
  institutionTypes: ['company'],
  relationshipTypes: ['ownership', 'funding'],
  edgeDirection: { ownership: 'directed', funding: 'directed' }
};

/** A vocabulary that also names the custom relationship family. */
const WIDE_VOCAB: NonNullable<Deployment['vocabulary']> = {
  ...VOCAB,
  relationshipTypes: ['ownership', 'funding', 'lending'],
  edgeDirection: { ...VOCAB.edgeDirection, lending: 'directed' }
};

function baseDeployment(overrides: Partial<Deployment> = {}): Deployment {
  return {
    name: 'Testland',
    time: TIME,
    sourceLanguages: ['en'],
    vocabulary: VOCAB,
    ...overrides
  };
}

/**
 * A dated deployment kind for a model release. `released` opens the interval,
 * a `deprecated` token closes it, and its absence means the release is
 * `ongoing` and so needs a recent source observation before it settles.
 */
const MODEL_RELEASE_KIND: KindDefinition = {
  kind: 'model-release',
  file: 'model-releases.yaml',
  schema: z.strictObject({
    id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
    released: dateToken.optional(),
    deprecated: dateToken.optional(),
    confidence: Confidence.default('B'),
    verification: Verification.default('unflagged'),
    sources: z.array(z.string()).default([]),
    review: z
      .strictObject({
        actor: z.enum(['human', 'agent']).optional(),
        method: z.string().optional()
      })
      .optional()
  }),
  bearsClaims: true,
  requiresSources: true,
  layer: 'deployment',
  dated: {
    spec: (record) => ({
      start: tokenOf(record.released),
      end: tokenOf(record.deprecated) ?? 'ongoing'
    }),
    settled: true
  }
};

/** The minimal kernel-only deployment: no atlas, no country furniture. */
const KERNEL_DEPLOYMENT: Deployment = {
  name: 'Model Shop',
  time: TIME,
  sourceLanguages: ['en'],
  atlas: { include: false },
  extraKinds: [MODEL_RELEASE_KIND]
};

/** An AI-shaped atlas deployment: a primary source vocabulary, no bbox. */
const AI_DEPLOYMENT: Deployment = {
  name: 'Model Atlas',
  time: TIME,
  sourceLanguages: ['en'],
  vocabulary: WIDE_VOCAB,
  primarySource: { vocabulary: ['model card'], sourcePrefixes: ['mc-'] },
  moneyYearRange: { min: 1850, max: 2100 },
  taxonomies: {
    eventCategories: ['model-release'],
    contractKinds: ['compute'],
    financeRelationshipTypes: ['lending']
  }
};

/** A finance-shaped atlas deployment: a registry and a wide money window. */
const FINANCE_DEPLOYMENT: Deployment = {
  name: 'Finance Ledger',
  time: TIME,
  sourceLanguages: ['en'],
  vocabulary: WIDE_VOCAB,
  moneyYearRange: { min: 1850, max: 2100 },
  taxonomies: { financeRelationshipTypes: ['lending'] },
  registry: { registries: ['sec'] }
};

// ---------------------------------------------------------------------------------------------
// 1. Kernel-only deployment
// ---------------------------------------------------------------------------------------------

{
  const engine = createEngine(KERNEL_DEPLOYMENT);

  assert('kernel-only: four kernel kinds plus the custom kind', engine.kinds.size === 5, `${engine.kinds.size}`);
  assert(
    'kernel-only: the register carries the eight kernel rules',
    engine.rules.map((r) => r.id).join(',') === 'V12,V25,V27,V33,V26,V34,V35,V36',
    engine.rules.map((r) => r.id).join(',')
  );
  assert(
    'kernel-only: requiresSources reaches the envelope for a custom kind',
    engine.envelope.requiredSourceKinds.size === 1 && engine.envelope.requiredSourceKinds.has('model-release'),
    [...engine.envelope.requiredSourceKinds].join(',')
  );

  // V12 reads the custom kind's requiresSources flag, not a hard-coded list.
  {
    const missing = engine.parse({ 'model-release': [{ id: 'mr-no-source', released: '2024-01-01' }] } as RawDataset);
    assert('kernel-only: an empty source list on a custom claim kind is V12', hasRule(missing.findings, 'V12'), ruleIds(missing.findings));
    assert('kernel-only: the unsourced record is not kept', (missing.records['model-release'] ?? []).length === 0);
  }

  // resolve() reaches a custom dated kind, not only the atlas dated kinds.
  {
    const parsed = engine.parse({
      'model-release': [{ id: 'mr-resolved', released: '2024-01-01', deprecated: '2025-01-01', sources: ['s-1'] }]
    } as RawDataset);
    assert('kernel-only: a sourced custom release parses clean', parsed.findings.length === 0, ruleIds(parsed.findings));
    const resolved = engine.resolve(parsed.records);
    const interval = resolved.intervals.get('model-release:mr-resolved');
    assert(
      'kernel-only: resolve produces an interval for model-release:id',
      interval !== undefined && interval.raw.start === '2024-01-01' && interval.raw.end === '2025-01-01',
      JSON.stringify(interval)
    );
    assert('kernel-only: the interval is settled as ended', interval?.status === 'ended', interval?.status);
  }

  // V15 is a finding about the record, and the record keeps its place.
  {
    const parsed = engine.parse({
      'model-release': [{ id: 'mr-inverted', released: '2024-06-01', deprecated: '2024-05-01', sources: ['s-1'] }]
    } as RawDataset);
    assert('kernel-only: an inverted custom interval parses', parsed.findings.length === 0, ruleIds(parsed.findings));
    const resolved = engine.resolve(parsed.records);
    const inverted = resolved.findings.find((f) => f.rule === 'V15');
    assert(
      'kernel-only: V15 fires when deprecated precedes released',
      inverted !== undefined && inverted.severity === 'error' && inverted.record?.kind === 'model-release' && inverted.record?.id === 'mr-inverted',
      JSON.stringify(resolved.findings)
    );
    assert(
      'kernel-only: the failed custom record keeps the unknown interval as its span',
      resolved.intervals.get('model-release:mr-inverted')?.status === 'unknown'
    );
  }

  // V22 is read from the custom kind's settled flag.
  {
    const raw = {
      source: [
        {
          id: 's-stale',
          title: 'An older dispatch',
          publisher: 'The Herald',
          date: '2024-01-01',
          url: 'https://example.invalid/stale',
          tier: 3
        }
      ],
      'model-release': [{ id: 'mr-ongoing', released: '2024-01-01', sources: ['s-stale'] }]
    };
    const parsed = engine.parse(raw as RawDataset);
    assert('kernel-only: an ongoing custom release parses', parsed.findings.length === 0, ruleIds(parsed.findings));
    const resolved = engine.resolve(parsed.records);
    const downgrade = resolved.findings.find((f) => f.rule === 'V22');
    assert(
      'kernel-only: V22 fires when ongoing has no recent source observation',
      downgrade !== undefined && downgrade.severity === 'warning' && downgrade.record?.id === 'mr-ongoing',
      JSON.stringify(resolved.findings)
    );
    assert(
      'kernel-only: the ongoing interval is downgraded to last-verified',
      resolved.intervals.get('model-release:mr-ongoing')?.status === 'last-verified'
    );
  }

  // V33 is the kernel's verification rule and reaches a custom claim kind.
  {
    const raw = {
      'model-release': [
        {
          id: 'mr-verified',
          released: '2024-01-01',
          deprecated: '2025-01-01',
          verification: 'verified',
          sources: ['s-1']
        }
      ]
    };
    const checked = engine.check(raw as RawDataset);
    assert('kernel-only: V33 fires on a verified custom record with no human review', !checked.ok && hasRule(checked.findings, 'V33'), ruleIds(checked.findings));

    const parsed = engine.parse(raw as RawDataset);
    const resolved = engine.resolve(parsed.records);
    const excepted = engine.validate(resolved, { verifiedExceptions: new Set(['mr-verified']) });
    assert('kernel-only: V33 passes when verifiedExceptions names its id', !hasRule(excepted, 'V33'), ruleIds(excepted));

    const reviewed = engine.check({
      source: [
        {
          id: 's-1',
          title: 'Release note',
          publisher: 'Lab',
          date: '2024-01-01',
          url: 'https://example.invalid/s1',
          tier: 2
        }
      ],
      'model-release': [
        {
          id: 'mr-reviewed',
          released: '2024-01-01',
          deprecated: '2025-01-01',
          verification: 'verified',
          sources: ['s-1'],
          review: { actor: 'human', method: 'source-check' }
        }
      ]
    } as RawDataset);
    assert('kernel-only: a human source-check review grounds a verified custom record', reviewed.ok, ruleIds(reviewed.findings));
  }
}

// ---------------------------------------------------------------------------------------------
// 2. Collision rejection
// ---------------------------------------------------------------------------------------------

{
  const sourceKind: KindDefinition = {
    kind: 'source',
    file: 'sources.yaml',
    schema: z.strictObject({ id: z.string() }),
    bearsClaims: false,
    layer: 'deployment'
  };
  assert(
    'collision: a custom kind may not shadow a kernel kind',
    throwsWith(
      () =>
        createEngine({
          name: 'Collision',
          time: TIME,
          sourceLanguages: ['en'],
          atlas: { include: false },
          extraKinds: [sourceKind]
        }),
      'which is a kernel kind'
    )
  );

  const positionKind: KindDefinition = {
    kind: 'position',
    file: 'positions.yaml',
    schema: z.strictObject({ id: z.string() }),
    bearsClaims: false,
    layer: 'deployment'
  };
  assert(
    'collision: a custom kind may not shadow an atlas kind when the atlas is included',
    throwsWith(() => createEngine(baseDeployment({ name: 'Collision Atlas', extraKinds: [positionKind] })), 'which is an atlas kind')
  );

  const kernelPosition = createEngine(
    baseDeployment({
      name: 'Collision Kernel',
      atlas: { include: false },
      extraKinds: [positionKind]
    })
  );
  assert(
    'collision: the same name is accepted when the atlas is excluded',
    kernelPosition.kinds.has('position') && kernelPosition.kinds.get('position')?.layer === 'deployment'
  );
}

// ---------------------------------------------------------------------------------------------
// 3. Optional country furniture
// ---------------------------------------------------------------------------------------------

{
  const open = createEngine(baseDeployment({ name: 'Open Atlas' }));

  // An omitted bbox turns off the jurisdiction check but not the WGS84 check.
  {
    const place = (id: string, coordinates: number[]) => ({
      id,
      kind: 'port',
      name_en: 'A port',
      coordinates,
      sources: ['s-1']
    });
    const allowed = open.parse({
      place: [place('pl-san-francisco', [-122.4, 37.8]), place('pl-tokyo', [139.7, 35.7])]
    } as RawDataset);
    assert('bbox: omitted, coordinates anywhere on earth parse', allowed.findings.length === 0, ruleIds(allowed.findings));

    const outOfRange = open.parse({ place: [place('pl-bad-lat', [0, 95])] } as RawDataset);
    assert(
      'bbox: omitted, an out-of-range latitude is still refused',
      hasRule(outOfRange.findings, 'V19') && (outOfRange.records.place ?? []).length === 0,
      ruleIds(outOfRange.findings)
    );
  }

  // A malformed bbox is a programming error at createEngine.
  {
    const invalidBoxes: Array<[string, { lonMin: number; lonMax: number; latMin: number; latMax: number }, string]> = [
      ['lonMin greater than lonMax', { lonMin: 20, lonMax: 10, latMin: 0, latMax: 10 }, 'lonMin <= lonMax'],
      ['latMax greater than 90', { lonMin: 0, lonMax: 10, latMin: 0, latMax: 91 }, 'latMin <= latMax <= 90'],
      ['NaN longitude', { lonMin: 0, lonMax: Number.NaN, latMin: 0, latMax: 10 }, 'must be a finite number']
    ];
    for (const [name, bbox, needle] of invalidBoxes) {
      assert(
        `bbox: ${name} is refused at createEngine`,
        throwsWith(() => createEngine(baseDeployment({ name: 'Bad Box', bbox })), needle)
      );
    }
  }

  // No gazette and no primarySource alias disables the overclaim check.
  assert('primary source: omitted, a gazette claim is never an overclaim', open.envelope.reviewOverclaims('gazette check', []) === false);

  // The primarySource alias behaves exactly like gazette.
  {
    const alias = createEngine({
      name: 'Alias Corpus',
      time: TIME,
      sourceLanguages: ['en'],
      atlas: { include: false },
      primarySource: { vocabulary: ['sec filing'], sourcePrefixes: ['sec-'] }
    });
    assert(
      'primary source: a sec filing claim with no sec filing cited overclaims',
      alias.envelope.reviewOverclaims('verified against sec filing', ['press-1']) === true
    );
    assert(
      'primary source: a cited sec filing answers the claim',
      alias.envelope.reviewOverclaims('verified against sec filing', ['sec-10k-2025']) === false
    );
  }

  // With no registry list, any registry name parses, and V3 still checks more
  // than the name: the pair registry plus number must be unique.
  {
    const company = (id: string, number: string) => ({
      id,
      legal_name_en: 'Acme Holdings',
      registration: { registry: 'freetown-registry', number, date: '2020-01-01' },
      sources: ['s-1']
    });
    const parsed = open.parse({ company: [company('acme-one', 'A-1')] } as RawDataset);
    assert('registry: omitted, an arbitrary registry name parses', parsed.findings.length === 0, ruleIds(parsed.findings));

    const checked = open.check({ company: [company('acme-one', 'A-1'), company('acme-two', 'A-1')] } as RawDataset);
    assert(
      'registry: omitted, V3 still refuses a duplicate registration',
      hasRule(checked.findings, 'V3') && checked.findings.some((f) => f.message.includes('already carried by company acme-one')),
      JSON.stringify(checked.findings.map((f) => f.message))
    );
    assert(
      'registry: omitted, V3 does not reject the registry name',
      !checked.findings.some((f) => f.message.includes('not one of the deployment')),
      JSON.stringify(checked.findings.map((f) => f.message))
    );
  }

  // translatedLocales may be empty, but not duplicated.
  assert('locales: an empty list is accepted', !!createEngine(baseDeployment({ name: 'No Locales', translatedLocales: [] })));
  assert(
    'locales: a duplicate is refused',
    throwsWith(() => createEngine(baseDeployment({ name: 'Duplicate Locales', translatedLocales: ['fr', 'fr'] })), 'translatedLocales has a duplicate entry')
  );

  // A deployment whose only source language is not English states its default.
  {
    const french = createEngine({
      name: 'French Corpus',
      time: TIME,
      sourceLanguages: ['fr'],
      defaultSourceLanguage: 'fr',
      atlas: { include: false }
    });
    const source = {
      id: 's-french',
      title: 'Un decret publie',
      publisher: 'Le Journal',
      url: 'https://example.invalid/fr',
      tier: 1
    };
    const parsed = french.parse({ source: [source] } as RawDataset);
    const lang = (parsed.records.source ?? [])[0] as unknown as { lang?: string } | undefined;
    assert('source language: a fr-only deployment parses', parsed.findings.length === 0, ruleIds(parsed.findings));
    assert('source language: source.lang defaults to fr', lang?.lang === 'fr', JSON.stringify(lang));
    assert(
      'source language: omitting the default leaves en missing and is refused',
      throwsWith(() => createEngine({ name: 'French Default', time: TIME, sourceLanguages: ['fr'] }), 'must include "en"')
    );
    assert(
      'source language: a stated default must be in sourceLanguages',
      throwsWith(
        () => createEngine({ name: 'Wrong Default', time: TIME, sourceLanguages: ['fr', 'en'], defaultSourceLanguage: 'de' }),
        'defaultSourceLanguage "de" must be in sourceLanguages'
      )
    );
  }
}

// ---------------------------------------------------------------------------------------------
// 4. Money year range and custom taxonomies
// ---------------------------------------------------------------------------------------------

{
  const financeEdge = (id: string, year: number) => ({
    id,
    from: 'alpha',
    to: 'beta',
    type: 'funding',
    description: 'A funding relationship.',
    confidence: 'B',
    sources: ['s-1'],
    finance: { amount: 1_000_000, currency: 'USD', year }
  });

  // The default window is the ported consumer's: 1956 through 2030.
  {
    const engine = createEngine(ruritania);
    const old = engine.parse({ relationship: [financeEdge('rel-1929', 1929)] } as RawDataset);
    const future = engine.parse({ relationship: [financeEdge('rel-2045', 2045)] } as RawDataset);
    assert(
      'money: the default window refuses 1929',
      hasRule(old.findings, 'V19') && old.findings.some((f) => f.message.includes('finance.year')),
      JSON.stringify(old.findings.map((f) => f.message))
    );
    assert(
      'money: the default window refuses 2045',
      hasRule(future.findings, 'V19') && future.findings.some((f) => f.message.includes('finance.year')),
      JSON.stringify(future.findings.map((f) => f.message))
    );
  }

  // A deployment may widen the window; both years then parse.
  {
    const engine = createEngine(baseDeployment({ name: 'Wide Money', moneyYearRange: { min: 1850, max: 2100 } }));
    const parsed = engine.parse({
      relationship: [financeEdge('rel-1929', 1929), financeEdge('rel-2045', 2045)]
    } as RawDataset);
    assert('money: a deployment window accepts 1929 and 2045', parsed.findings.length === 0, ruleIds(parsed.findings));
  }

  // Custom taxonomies belong to the deployment that states them.
  {
    const engine = createEngine(
      baseDeployment({
        name: 'Taxonomy Ledger',
        vocabulary: WIDE_VOCAB,
        taxonomies: {
          eventCategories: ['model-release'],
          contractKinds: ['compute'],
          financeRelationshipTypes: ['lending']
        }
      })
    );
    const event = {
      id: 'ev-model',
      date: '2024-01-01',
      title_en: 'A model release',
      category: 'model-release',
      summary: 'A new model shipped today.',
      sources: ['s-1']
    };
    const contract = {
      id: 'ctr-compute',
      title_en: 'A compute deal',
      institution: 'acme',
      kind: 'compute',
      status: 'signed',
      sources: ['s-1']
    };
    const relationship = {
      id: 'rel-lending',
      from: 'acme',
      to: 'beta',
      type: 'lending',
      description: 'A lending relationship.',
      confidence: 'B',
      sources: ['s-1'],
      finance: { amount: 100, currency: 'USD', year: 2000 }
    };
    const custom = engine.parse({ event: [event], contract: [contract], relationship: [relationship] } as RawDataset);
    assert('taxonomy: custom event, contract and finance family parse together', custom.findings.length === 0, ruleIds(custom.findings));

    const defaulted = createEngine(ruritania).parse({
      event: [event],
      contract: [contract],
      relationship: [relationship]
    } as RawDataset);
    assert(
      'taxonomy: the default Ruritania engine refuses all three custom values',
      defaulted.findings.length === 3 && defaulted.findings.every((f) => f.rule === 'V19'),
      JSON.stringify(defaulted.findings.map((f) => f.message))
    );
    assert(
      'taxonomy: the default engine refuses the custom event category',
      defaulted.findings.some((f) => f.record?.kind === 'event')
    );
    assert(
      'taxonomy: the default engine refuses the custom contract kind',
      defaulted.findings.some((f) => f.record?.kind === 'contract')
    );
    assert(
      'taxonomy: the default engine refuses the custom relationship type',
      defaulted.findings.some((f) => f.record?.kind === 'relationship')
    );
  }
}

// ---------------------------------------------------------------------------------------------
// 5. Matcher deployment options and generic entity kinds
// ---------------------------------------------------------------------------------------------

{
  const engine = createEngine(
    baseDeployment({
      name: 'Matcher Ledger',
      atlas: { include: false },
      matcherOptions: { minTokenChars: 2 }
    })
  );
  const entities = [{ id: 'ai-lab', kind: 'model', names: ['AI'] }];

  const byDefault = engine.match(entities);
  const hits = byDefault.find('The AI lab shipped a model.');
  assert(
    'matcher: deployment minTokenChars 2 matches a two-letter name without a per-call option',
    hits.some((m) => m.id === 'ai-lab'),
    JSON.stringify(hits)
  );
  assert('matcher: the match carries the custom entity kind', hits[0]?.kind === 'model', hits[0]?.kind);

  const byOverride = engine.match(entities, { minTokenChars: 4 });
  assert(
    'matcher: a per-call minTokenChars 4 overrides the deployment option',
    byOverride.find('The AI lab shipped a model.').length === 0,
    JSON.stringify(byOverride.find('The AI lab shipped a model.'))
  );

  const model = engine.match([{ id: 'aurora', kind: 'model', names: ['Aurora'] }]);
  const aurora = model.find('Aurora shipped today.');
  assert(
    'matcher: a custom entity kind matches like any other',
    aurora.some((m) => m.id === 'aurora' && m.kind === 'model'),
    JSON.stringify(aurora)
  );
}

// ---------------------------------------------------------------------------------------------
// 6. Four engines in one process
// ---------------------------------------------------------------------------------------------

{
  const ruritaniaEngine = createEngine(ruritania);
  const ruritaniaRules = ruritaniaEngine.rules.map((r) => r.id).join(',');
  const ruritaniaRequired = [...ruritaniaEngine.envelope.requiredSourceKinds].sort().join(',');

  const kernelEngine = createEngine(KERNEL_DEPLOYMENT);
  const aiEngine = createEngine(AI_DEPLOYMENT);
  const financeEngine = createEngine(FINANCE_DEPLOYMENT);

  // The engines are four different register shapes, and building the later
  // ones did not move the first one.
  assert('isolation: the kernel-only engine keeps eight rules', kernelEngine.rules.map((r) => r.id).join(',') === 'V12,V25,V27,V33,V26,V34,V35,V36');
  assert('isolation: the Ruritania engine keeps its twenty-three rules', ruritaniaEngine.rules.length === 23, `${ruritaniaEngine.rules.length}`);
  assert('isolation: the AI engine keeps twenty-three rules', aiEngine.rules.length === 23, `${aiEngine.rules.length}`);
  assert('isolation: the Finance engine keeps twenty-three rules', financeEngine.rules.length === 23, `${financeEngine.rules.length}`);
  assert('isolation: the kernel-only engine has no atlas rule', !kernelEngine.rules.some((r) => r.id === 'V3'));
  assert(
    'isolation: every atlas engine keeps V3',
    [ruritaniaEngine, aiEngine, financeEngine].every((e) => e.rules.some((r) => r.id === 'V3'))
  );
  assert('isolation: building the other engines leaves the Ruritania rules unchanged', ruritaniaEngine.rules.map((r) => r.id).join(',') === ruritaniaRules);
  assert(
    'isolation: building the other engines leaves the Ruritania required source kinds unchanged',
    [...ruritaniaEngine.envelope.requiredSourceKinds].sort().join(',') === ruritaniaRequired
  );

  // Schemas: the bbox is one engine's, and a taxonomies override is another's.
  {
    const tokyo = { id: 'pl-tokyo', kind: 'port', name_en: 'Tokyo Port', coordinates: [139.7, 35.7], sources: ['s-1'] };
    assert(
      'isolation: only the bbox engine refuses a Tokyo coordinate',
      !ruritaniaEngine.schemaOf('place').safeParse(tokyo).success &&
        aiEngine.schemaOf('place').safeParse(tokyo).success &&
        financeEngine.schemaOf('place').safeParse(tokyo).success
    );
    assert('isolation: the kernel-only engine has no place schema', throwsWith(() => kernelEngine.schemaOf('place'), 'no kind "place"'));

    const event = {
      id: 'ev-model',
      date: '2024-01-01',
      title_en: 'A model release',
      category: 'model-release',
      summary: 'A new model shipped today.',
      sources: ['s-1']
    };
    assert(
      'isolation: the custom event taxonomy stays in the AI engine',
      aiEngine.schemaOf('event').safeParse(event).success && !ruritaniaEngine.schemaOf('event').safeParse(event).success
    );
  }

  // requiredSourceKinds is per register.
  assert(
    'isolation: the kernel-only engine requires a source only for model-release',
    kernelEngine.envelope.requiredSourceKinds.size === 1 && kernelEngine.envelope.requiredSourceKinds.has('model-release')
  );
  for (const [name, engine] of [
    ['Ruritania', ruritaniaEngine],
    ['AI', aiEngine],
    ['Finance', financeEngine]
  ] as const) {
    assert(
      `isolation: the ${name} engine requires sources for its atlas kinds, not for model-release`,
      engine.envelope.requiredSourceKinds.has('place') && !engine.envelope.requiredSourceKinds.has('model-release')
    );
  }

  // reviewOverclaims reads one deployment's vocabulary.
  assert(
    'isolation: Ruritania recognises its gazette',
    ruritaniaEngine.envelope.reviewOverclaims('checked against the gazette', ['press-1']) === true
  );
  assert(
    'isolation: the AI engine does not inherit the gazette',
    aiEngine.envelope.reviewOverclaims('checked against the gazette', ['press-1']) === false
  );
  assert(
    'isolation: the AI engine recognises its model card corpus',
    aiEngine.envelope.reviewOverclaims('verified against model card', ['press-1']) === true &&
      aiEngine.envelope.reviewOverclaims('verified against model card', ['mc-2026-01']) === false
  );
  assert(
    'isolation: the Finance engine inherits neither vocabulary',
    financeEngine.envelope.reviewOverclaims('checked against the gazette', ['press-1']) === false &&
      financeEngine.envelope.reviewOverclaims('verified against model card', ['press-1']) === false
  );
  assert(
    'isolation: the AI engine did not change the Ruritania overclaim answer',
    ruritaniaEngine.envelope.reviewOverclaims('checked against the gazette', ['press-1']) === true
  );

  // The matcher word lists are per deployment too.
  {
    const benAli = [{ id: 'ben-ali', kind: 'person', names: ['Ben Ali'] }];
    assert(
      'isolation: the Ruritania matcher joins its particle',
      ruritaniaEngine.match(benAli).find('BenAli arrived').some((m) => m.id === 'ben-ali')
    );
    assert(
      'isolation: the AI engine has no particle list and does not join it',
      aiEngine.match(benAli).find('BenAli arrived').length === 0
    );
    assert(
      'isolation: the Ruritania matcher still joins after the other engines are built',
      ruritaniaEngine.match(benAli).find('BenAli arrived').some((m) => m.id === 'ben-ali')
    );
  }
}

// ---------------------------------------------------------------------------------------------
// 7. Golden canonical hash on the example deployment
// ---------------------------------------------------------------------------------------------

{
  const engine = createEngine(ruritania);
  const raw: Record<string, unknown[]> = {};
  for (const def of engine.kinds.values()) {
    const path = join(DATA_DIR, def.file);
    if (!existsSync(path)) continue;
    const parsed = parseYaml(readFileSync(path, 'utf8'));
    raw[def.kind] = Array.isArray(parsed) ? parsed : [];
  }

  const checked = engine.check(raw as RawDataset);
  assert('golden: the example deployment checks clean', checked.ok, JSON.stringify(checked.findings.filter((f) => f.severity === 'error')));

  const early = {
    ...raw,
    meta: { jurisdiction: 'Ruritania', generated: '2026-12-09T00:00:00.000Z' }
  };
  const late = {
    ...raw,
    meta: { jurisdiction: 'Ruritania', generated: '2031-01-01T12:34:56.789Z' }
  };

  const first = engine.canonical.hash(early);
  const second = engine.canonical.hash(late);
  assert('golden: the canonical hash is a 64-character lowercase hex string', /^[0-9a-f]{64}$/.test(first), first);
  assert('golden: two build timestamps produce the same canonical hash', first === second, `${first} / ${second}`);
}

console.log(`\n  ${passes} passed, ${failures} failed\n`);
if (failures) process.exit(1);
