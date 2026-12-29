/**
 * test/atlas-v14-consistency.ts: unit tests for V14 (directed edge endpoints),
 * atlas narrative consistency checking, and widened multi-domain matcher kinds.
 */

import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NO_EXCEPTIONS } from '../src/kernel/exceptions.ts';
import type { RuleContext } from '../src/kernel/rules.ts';
import { ATLAS_RULES, DEFAULT_DIRECTION_ENDPOINTS, V14, V37 } from '../src/atlas/rules/index.ts';
import { relationshipTypes } from '../src/atlas/vocabulary.ts';
import { createEngine } from '../src/engine.ts';
import { loadDeployment } from '../src/ops/loader.ts';
import { ruritania } from '../examples/ruritania/deployment.ts';
import {
  checkNarrative,
  unreferencedCount,
  type CanonicalPosition,
  type NarrativeClaim
} from '../src/atlas/consistency.ts';
import { createMatcher, type MatchEntity, type MatcherWords } from '../src/atlas/match.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const counts = { passes: 0, failures: 0 };

function assert(name: string, cond: boolean, detail = ''): void {
  if (cond) {
    counts.passes++;
    console.log(`  ok    ${name}`);
  } else {
    counts.failures++;
    console.error(`  FAIL  ${name}${detail ? `: ${detail}` : ''}`);
  }
}

function ruleContext(records: Record<string, unknown[]>): RuleContext {
  return {
    records: records as RuleContext['records'],
    exceptions: NO_EXCEPTIONS,
    claimKinds: new Set(),
    registries: new Set()
  };
}

// -----------------------------------------------------------------------------
// 1. V14: directed edge endpoints
// -----------------------------------------------------------------------------

{
  assert('V14 metadata is registered as a parsed atlas error', V14.id === 'V14' && V14.layer === 'atlas' && V14.severity === 'error' && V14.needs === 'parsed');
  assert('V37 metadata is registered as a parsed atlas error', V37.id === 'V37' && V37.layer === 'atlas' && V37.severity === 'error' && V37.needs === 'parsed');
  assert('V37 precedes V14 at the end of ATLAS_RULES', ATLAS_RULES[ATLAS_RULES.length - 2]?.id === 'V37' && ATLAS_RULES[ATLAS_RULES.length - 1]?.id === 'V14');
  assert(
    'DEFAULT_DIRECTION_ENDPOINTS covers all 30 default relationshipTypes',
    relationshipTypes.length === 30 &&
      Object.keys(DEFAULT_DIRECTION_ENDPOINTS).length === relationshipTypes.length &&
      relationshipTypes.every((t) => Object.hasOwn(DEFAULT_DIRECTION_ENDPOINTS, t))
  );

  const people = [{ id: 'p-alice' }, { id: 'p-bob' }];
  const institutions = [{ id: 'i-bank' }, { id: 'i-court' }];
  const companies = [{ id: 'c-acme' }];
  const places = [{ id: 'pl-port' }];
  const roles = [{ id: 'r-minister' }];
  const runV14 = (relationships: unknown[], directionEndpoints?: RuleContext['directionEndpoints']) =>
    V14.run({
      ...ruleContext({
        person: people,
        institution: institutions,
        company: companies,
        place: places,
        role: roles,
        relationship: relationships
      }),
      ...(directionEndpoints ? { directionEndpoints } : {})
    });

  // board: from must be person, to must be institution or company
  const badBoard = runV14([{ id: 'rel-board-bad', type: 'board', from: 'i-bank', to: 'i-court' }]);
  assert(
    'V14: reversed board (institution -> institution) fails with exact message',
    badBoard.length === 1 &&
      badBoard[0].rule === 'V14' &&
      badBoard[0].severity === 'error' &&
      badBoard[0].record?.kind === 'relationship' &&
      badBoard[0].record?.id === 'rel-board-bad' &&
      badBoard[0].message === 'board is directed: "from" must be a person, got "i-bank" (V14)',
    JSON.stringify(badBoard)
  );
  assert(
    'V14: board (person -> institution) passes',
    runV14([{ id: 'rel-board-ok', type: 'board', from: 'p-alice', to: 'i-bank' }]).length === 0
  );
  assert(
    'V14: board (person -> company) passes',
    runV14([{ id: 'rel-board-co', type: 'board', from: 'p-alice', to: 'c-acme' }]).length === 0
  );

  // prosecution: from must be institution, to must be person
  const badProsBoth = runV14([{ id: 'rel-pros-bad', type: 'prosecution', from: 'p-alice', to: 'i-court' }]);
  assert(
    'V14: reversed prosecution (person -> institution) fails both endpoints',
    badProsBoth.length === 2 &&
      badProsBoth[0].message === 'prosecution is directed: "from" must be an institution, got "p-alice" (V14)' &&
      badProsBoth[1].message === 'prosecution is directed: "to" must be a person, got "i-court" (V14)',
    JSON.stringify(badProsBoth)
  );
  assert(
    'V14: prosecution (institution -> person) passes',
    runV14([{ id: 'rel-pros-ok', type: 'prosecution', from: 'i-court', to: 'p-alice' }]).length === 0
  );

  // ownership / shareholder: to must be institution or company
  const badOwnership = runV14([{ id: 'rel-own-bad', type: 'ownership', from: 'p-alice', to: 'p-bob' }]);
  assert(
    'V14: ownership to person fails with exact message',
    badOwnership.length === 1 &&
      badOwnership[0].message === 'ownership is directed: "to" must be an institution or company, got "p-bob" (V14)',
    JSON.stringify(badOwnership)
  );
  assert(
    'V14: ownership to institution and company pass',
    runV14([
      { id: 'rel-own-ok', type: 'ownership', from: 'p-alice', to: 'i-bank' },
      { id: 'rel-own-co', type: 'ownership', from: 'i-bank', to: 'c-acme' }
    ]).length === 0
  );
  const badShareholder = runV14([{ id: 'rel-sh-bad', type: 'shareholder', from: 'i-bank', to: 'p-bob' }]);
  assert(
    'V14: shareholder to person fails',
    badShareholder.length === 1 &&
      badShareholder[0].message === 'shareholder is directed: "to" must be an institution or company, got "p-bob" (V14)',
    JSON.stringify(badShareholder)
  );

  // oversight / regulatory-authority: from institution, to institution or company
  const badOversight = runV14([{ id: 'rel-over-bad', type: 'oversight', from: 'p-alice', to: 'i-bank' }]);
  assert(
    'V14: oversight from person fails with exact message',
    badOversight.length === 1 &&
      badOversight[0].message === 'oversight is directed: "from" must be an institution, got "p-alice" (V14)',
    JSON.stringify(badOversight)
  );
  const badRegAuth = runV14([{ id: 'rel-reg-bad', type: 'regulatory-authority', from: 'i-court', to: 'p-alice' }]);
  assert(
    'V14: regulatory-authority to person fails',
    badRegAuth.length === 1 &&
      badRegAuth[0].message === 'regulatory-authority is directed: "to" must be an institution or company, got "p-alice" (V14)',
    JSON.stringify(badRegAuth)
  );
  assert(
    'V14: oversight (institution -> institution) passes',
    runV14([{ id: 'rel-over-ok', type: 'oversight', from: 'i-court', to: 'i-bank' }]).length === 0
  );

  // Non-shortcut checks: dangling IDs and wrong non-person kinds (place, role) MUST fail!
  const danglingOversight = runV14([{ id: 'rel-over-ghost', type: 'oversight', from: 'ghost-a', to: 'ghost-b' }]);
  assert(
    'V14: oversight with dangling IDs fails both endpoints (no !personIds shortcut)',
    danglingOversight.length === 2,
    JSON.stringify(danglingOversight)
  );
  const placeOversight = runV14([{ id: 'rel-over-place', type: 'oversight', from: 'pl-port', to: 'r-minister' }]);
  assert(
    'V14: oversight with place/role endpoints fails both endpoints',
    placeOversight.length === 2,
    JSON.stringify(placeOversight)
  );

  // Newly typed types beyond the old 6: family, franchise, licence, sanction, candidate-campaign
  const badFamily = runV14([{ id: 'rel-fam-bad', type: 'family', from: 'i-bank', to: 'p-alice' }]);
  assert('V14: family from institution fails', badFamily.length === 1 && badFamily[0].message.includes('must be a person'), JSON.stringify(badFamily));
  assert('V14: family person -> person passes', runV14([{ id: 'rel-fam-ok', type: 'family', from: 'p-alice', to: 'p-bob' }]).length === 0);

  const badFranchise = runV14([{ id: 'rel-fran-bad', type: 'franchise', from: 'p-alice', to: 'c-acme' }]);
  assert('V14: franchise from person fails', badFranchise.length === 1, JSON.stringify(badFranchise));
  assert('V14: franchise company -> company passes', runV14([{ id: 'rel-fran-ok', type: 'franchise', from: 'i-bank', to: 'c-acme' }]).length === 0);

  const badLicence = runV14([{ id: 'rel-lic-bad', type: 'licence', from: 'p-alice', to: 'c-acme' }]);
  assert('V14: licence from person fails', badLicence.length === 1, JSON.stringify(badLicence));
  assert('V14: licence institution -> company passes', runV14([{ id: 'rel-lic-ok', type: 'licence', from: 'i-court', to: 'c-acme' }]).length === 0);

  const badSanction = runV14([{ id: 'rel-san-bad', type: 'sanction', from: 'c-acme', to: 'p-alice' }]);
  assert('V14: sanction from company fails', badSanction.length === 1, JSON.stringify(badSanction));

  const badCampaign = runV14([{ id: 'rel-camp-bad', type: 'candidate-campaign', from: 'i-bank', to: 'i-court' }]);
  assert('V14: candidate-campaign from institution fails', badCampaign.length === 1, JSON.stringify(badCampaign));

  // Deployment override via directionEndpoints
  const overridden = runV14(
    [{ id: 'rel-override', type: 'advisory', from: 'i-bank', to: 'p-alice' }],
    { advisory: { fromKinds: ['person'], toKinds: ['institution'] } }
  );
  assert(
    'V14: deployment directionEndpoints override rejects mistyped advisory',
    overridden.length === 2,
    JSON.stringify(overridden)
  );

  // appointment: unconstrained among actors, passes either way
  assert(
    'V14: appointment passes in every direction',
    runV14([
      { id: 'rel-app-1', type: 'appointment', from: 'p-alice', to: 'i-bank' },
      { id: 'rel-app-2', type: 'appointment', from: 'i-court', to: 'p-alice' },
      { id: 'rel-app-3', type: 'appointment', from: 'i-court', to: 'i-bank' },
      { id: 'rel-app-4', type: 'appointment', from: 'p-alice', to: 'p-bob' }
    ]).length === 0
  );

  // V37: global structural entity referential integrity
  const v37Findings = V37.run(
    ruleContext({
      person: people,
      institution: institutions,
      company: companies,
      place: places,
      role: [{ id: 'r-ok', institution: 'i-bank' }, { id: 'r-bad', institution: 'p-alice' }],
      source: [{ id: 's-1' }],
      'model-release': [{ id: 'mr-gpt' }],
      relationship: [
        { id: 'rel-ok-extra', type: 'custom', from: 'p-alice', to: 'mr-gpt' },
        { id: 'rel-dangling', type: 'appointment', from: 'ghost-from', to: 'ghost-to' },
        { id: 'rel-to-source', type: 'appointment', from: 'p-alice', to: 's-1' }
      ],
      position: [
        { id: 'pos-ok', holder: 'p-alice', role: 'r-ok' },
        { id: 'pos-bad', holder: 'i-bank', role: 'missing-role' }
      ],
      event: [
        { id: 'ev-ok', actors: ['p-alice'], institutions: ['i-bank', 'c-acme'], causes: [], consequences: [] },
        { id: 'ev-bad', actors: ['ghost-actor'], institutions: ['p-alice'], causes: ['ev-missing'], consequences: ['ev-missing-2'] }
      ]
    })
  );
  assert(
    'V37: catches dangling/mistyped relationship, position, role, and event refs while allowing extraKinds',
    v37Findings.length === 10 && v37Findings.every((f) => f.rule === 'V37' && f.severity === 'error'),
    `${v37Findings.length}: ${JSON.stringify(v37Findings)}`
  );

  // Engine integration: vocabulary.edgeEndpoints reaches V14 via createEngine
  const overrideEngine = createEngine({
    ...ruritania,
    vocabulary: {
      ...ruritania.vocabulary!,
      edgeEndpoints: {
        appointment: { fromKinds: ['institution'], toKinds: ['person'] }
      }
    }
  });
  const checkedOverride = overrideEngine.check({
    source: [{ id: 's-1', title: 'Test source', publisher: 'Press', date: '2024-01-01', url: 'https://example.invalid/s1', tier: 2 }],
    person: [
      { id: 'p-a', name_en: 'Alice Varn', layers: ['political'], confidence: 'B', sources: ['s-1'] },
      { id: 'p-b', name_en: 'Bob Tell', layers: ['political'], confidence: 'B', sources: ['s-1'] }
    ],
    relationship: [
      { id: 'rel-ov', from: 'p-a', to: 'p-b', type: 'appointment', description: 'Person appoints person', confidence: 'B', sources: ['s-1'] }
    ]
  });
  assert(
    'engine.check: vocabulary.edgeEndpoints override enforces custom domain/range',
    !checkedOverride.ok && checkedOverride.findings.some((f) => f.rule === 'V14' && f.record?.id === 'rel-ov'),
    JSON.stringify(checkedOverride.findings)
  );
}

// -----------------------------------------------------------------------------
// 1b. V37/V36: contested citation proof against the in-memory Ruritania example
// -----------------------------------------------------------------------------

{
  const loaded = await loadDeployment(join(ROOT, 'examples', 'ruritania'));
  const events = loaded.raw.event as Record<string, unknown>[];
  const withEventPatch = (patch: Record<string, unknown>) => ({
    ...loaded.raw,
    event: events.map((ev) => (ev.id === 'ev-cabinet-reshuffle-2024' ? { ...ev, ...patch } : ev))
  });
  const baseline = loaded.engine.check(loaded.raw, loaded.register);
  const baselineJson = JSON.stringify(baseline.findings);
  const framing = { framing: 'The reshuffle was routine', held_by: 'The Herald' };

  const added = loaded.engine.check(
    withEventPatch({ contested: [{ ...framing, source: 'missing-source' }] }),
    loaded.register
  );
  const addedErrors = added.findings.filter((f) => f.severity === 'error');
  assert(
    'V37: Ruritania contested framing with missing source adds exactly one new error',
    baseline.ok &&
      added.findings.length === baseline.findings.length + 1 &&
      addedErrors.length === 1 &&
      addedErrors[0].rule === 'V37' &&
      addedErrors[0].record?.kind === 'event' &&
      addedErrors[0].record?.id === 'ev-cabinet-reshuffle-2024' &&
      addedErrors[0].message.includes('contested[0].source') &&
      addedErrors[0].message.includes('missing-source'),
    JSON.stringify(added.findings)
  );

  const withoutSource = loaded.engine.check(withEventPatch({ contested: [framing] }), loaded.register);
  assert(
    'V37: omitting the optional contested source restores the original findings',
    JSON.stringify(withoutSource.findings) === baselineJson,
    JSON.stringify(withoutSource.findings)
  );

  const knownSource = loaded.engine.check(
    withEventPatch({ contested: [{ ...framing, source: 'herald-ruritania-2024-03-10' }] }),
    loaded.register
  );
  assert(
    'V37: a valid contested source restores the original findings',
    JSON.stringify(knownSource.findings) === baselineJson,
    JSON.stringify(knownSource.findings)
  );

  const twoBad = loaded.engine.check(
    withEventPatch({
      contested: [
        { ...framing, source: 'missing-source-1' },
        { framing: 'Another account', held_by: 'Observer', source: 'missing-source-2' }
      ]
    }),
    loaded.register
  );
  const twoBadV37 = twoBad.findings.filter((f) => f.rule === 'V37');
  assert(
    'V37: two bad contested entries report in input order',
    twoBadV37.length === 2 &&
      twoBadV37[0].message.includes('contested[0].source') &&
      twoBadV37[0].message.includes('missing-source-1') &&
      twoBadV37[1].message.includes('contested[1].source') &&
      twoBadV37[1].message.includes('missing-source-2'),
    JSON.stringify(twoBadV37)
  );

  const framingOnly = loaded.engine.check(
    withEventPatch({ contested: [{ ...framing, source: 'gazette-2022-decree-44' }] }),
    loaded.register
  );
  assert(
    'V37: a valid source cited only in the framing passes without entering sources[]',
    JSON.stringify(framingOnly.findings) === baselineJson,
    JSON.stringify(framingOnly.findings)
  );

  const badOrdinary = loaded.engine.check(withEventPatch({ sources: ['missing-source'] }), loaded.register);
  const badOrdinaryErrors = badOrdinary.findings.filter((f) => f.severity === 'error');
  assert(
    'V36: a bad ordinary source yields V36 only for that field, not V37',
    badOrdinaryErrors.length === 1 &&
      badOrdinaryErrors[0].rule === 'V36' &&
      badOrdinaryErrors[0].record?.kind === 'event' &&
      badOrdinaryErrors[0].record?.id === 'ev-cabinet-reshuffle-2024' &&
      badOrdinaryErrors[0].message === 'source "missing-source" does not resolve to a source record (V36)',
    JSON.stringify(badOrdinary.findings)
  );
}

// -----------------------------------------------------------------------------
// 2. checkNarrative and unreferencedCount
// -----------------------------------------------------------------------------

{
  const ms = (iso: string): number => Date.parse(`${iso}T00:00:00Z`);
  const CUTOFF = ms('2026-09-10');

  const positions: CanonicalPosition[] = [
    {
      id: 'p-bennour-2',
      holder: 'abdessatar-bennour',
      role: 'dg-national-security',
      institution: 'dgsn',
      start: '2011-03-02',
      end: '~2012',
      sources: ['src-webdo'],
      interval: { startEarliest: ms('2011-03-02'), endLatest: ms('2013-12-31') }
    },
    {
      id: 'p-unsourced',
      holder: 'someone-unsourced',
      role: 'director',
      institution: 'ministry',
      start: '2020-01-01',
      end: '2020-12-31',
      sources: [],
      interval: { startEarliest: ms('2020-01-01'), endLatest: ms('2020-12-31') }
    },
    {
      id: 'p-raw-fallback',
      holder: 'raw-holder',
      role: 'advisor',
      start: '2022',
      end: 'ongoing',
      sources: ['src-official']
    }
  ];

  const makeClaim = (on: string, overrides: Partial<NarrativeClaim> = {}): NarrativeClaim => ({
    file: 'hypotheses.yaml',
    id: 'h2-continuity',
    sources: ['src-report'],
    references: [{ person: 'abdessatar-bennour', role: 'dg-national-security', on }],
    ...overrides
  });

  // Matching date passes
  const passReport = checkNarrative([makeClaim('2011-03-02')], positions, CUTOFF);
  assert(
    'checkNarrative: matching date inside interval passes without errors or warnings',
    passReport.errors.length === 0 && passReport.warnings.length === 0,
    JSON.stringify(passReport)
  );

  // Raw start/end fallback passes up to cutoff
  const rawReport = checkNarrative(
    [makeClaim('2025-05-01', { references: [{ person: 'raw-holder', role: 'advisor', on: '2025-05-01' }] })],
    positions,
    CUTOFF
  );
  assert(
    'checkNarrative: raw year start and ongoing end fallback passes within cutoff',
    rawReport.errors.length === 0 && rawReport.warnings.length === 0,
    JSON.stringify(rawReport)
  );

  // Date outside interval fails
  const outsideReport = checkNarrative([makeClaim('2018-03-01')], positions, CUTOFF);
  assert(
    'checkNarrative: date outside interval fails with contradiction message and span',
    outsideReport.errors.length === 1 &&
      outsideReport.errors[0].where === 'hypotheses.yaml [h2-continuity]' &&
      /contradicts the canonical record/.test(outsideReport.errors[0].message) &&
      /p-bennour-2 2011-03-02/.test(outsideReport.errors[0].message),
    JSON.stringify(outsideReport)
  );

  // Missing position fails (unknown person or wrong role)
  const missingPerson = checkNarrative(
    [makeClaim('2011-03-02', { references: [{ person: 'nobody', role: 'dg-national-security', on: '2011-03-02' }] })],
    positions,
    CUTOFF
  );
  assert(
    'checkNarrative: missing person position fails with no canonical record',
    missingPerson.errors.length === 1 && /no canonical record/.test(missingPerson.errors[0].message),
    JSON.stringify(missingPerson)
  );

  const wrongRole = checkNarrative(
    [makeClaim('2011-03-02', { references: [{ person: 'abdessatar-bennour', role: 'minister', on: '2011-03-02' }] })],
    positions,
    CUTOFF
  );
  assert(
    'checkNarrative: right person in wrong role fails with no canonical record',
    wrongRole.errors.length === 1 && /no canonical record/.test(wrongRole.errors[0].message),
    JSON.stringify(wrongRole)
  );

  // Non-exact date fails
  const badDate = checkNarrative([makeClaim('2011-03')], positions, CUTOFF);
  assert(
    'checkNarrative: non-exact date fails',
    badDate.errors.length === 1 && /has no exact date/.test(badDate.errors[0].message),
    JSON.stringify(badDate)
  );

  // Unsourced position warns
  const unsourcedReport = checkNarrative(
    [
      makeClaim('2020-06-01', {
        references: [{ person: 'someone-unsourced', role: 'director', on: '2020-06-01' }]
      })
    ],
    positions,
    CUTOFF
  );
  assert(
    'checkNarrative: unsourced position emits warning naming the position id',
    unsourcedReport.errors.length === 0 &&
      unsourcedReport.warnings.length === 1 &&
      /unsourced canonical record\(s\) p-unsourced/.test(unsourcedReport.warnings[0].message),
    JSON.stringify(unsourcedReport)
  );

  // Claim with no references warns and increments unreferencedCount
  const mixedClaims: NarrativeClaim[] = [
    { file: 'questions.yaml', id: 'q-unchecked', sources: [], references: [] },
    { file: 'questions.yaml', id: 'q-null', sources: [], references: null },
    makeClaim('2011-03-02')
  ];
  const mixedReport = checkNarrative(mixedClaims, positions, CUTOFF);
  assert(
    'checkNarrative: claims with no references produce warnings naming file and id',
    mixedReport.errors.length === 0 &&
      mixedReport.warnings.length === 2 &&
      mixedReport.warnings[0].where === 'questions.yaml [q-unchecked]' &&
      /never parsed/.test(mixedReport.warnings[0].message) &&
      mixedReport.warnings[1].where === 'questions.yaml [q-null]',
    JSON.stringify(mixedReport)
  );
  assert(
    'unreferencedCount counts claims without references',
    unreferencedCount(mixedClaims) === 2
  );
}

// -----------------------------------------------------------------------------
// 3. createMatcher: widened entity kinds and minTokenChars
// -----------------------------------------------------------------------------

{
  const words: MatcherWords = {
    particles: ['ben', 'el'],
    functionWords: ['the', 'of'],
    splittablePrefixes: ['ben'],
    surnameHeads: ['ben']
  };

  const entities: MatchEntity[] = [
    { id: 'p-greta', kind: 'person', names: ['Greta Mebaz'] },
    { id: 'i-bank', kind: 'institution', names: ['Central Bank'] },
    { id: 'm-opus', kind: 'model', names: ['Claude Opus'] },
    { id: 'm-ai', kind: 'model', names: ['AI'] },
    { id: 'f-sequoia', kind: 'fund', names: ['Sequoia Capital'] },
    { id: 'f-horizon', kind: 'fund', names: ['Horizon Capital'] },
    { id: 'f-atlas', kind: 'fund', names: ['Atlas Capital'] }
  ];

  const defaultMatcher = createMatcher(entities, words);

  const modelMatches = defaultMatcher.find('Claude Opus outperformed expectations at Sequoia Capital.');
  assert(
    'createMatcher: custom kinds model and fund match cleanly with preserved kind',
    modelMatches.length === 2 &&
      modelMatches[0].id === 'm-opus' &&
      modelMatches[0].kind === 'model' &&
      modelMatches[1].id === 'f-sequoia' &&
      modelMatches[1].kind === 'fund',
    JSON.stringify(modelMatches)
  );

  // Non-person custom kinds do NOT get surname extraction (R4 is person-only)
  assert(
    'createMatcher: custom non-person kind does not match by surname-only fragment',
    defaultMatcher.find('Opus released today.').length === 0
  );

  // Person still matches by surname (R4) and institution matches full name
  const personAndInst = defaultMatcher.find('Mebaz met officials from Central Bank.');
  assert(
    'createMatcher: person surname and institution rules still behave identically',
    personAndInst.length === 2 &&
      personAndInst[0].id === 'p-greta' &&
      personAndInst[0].kind === 'person' &&
      personAndInst[0].rule === 'surname' &&
      personAndInst[1].id === 'i-bank' &&
      personAndInst[1].kind === 'institution',
    JSON.stringify(personAndInst)
  );

  // Default minTokenChars (3) rejects 2-char token 'AI'
  assert(
    'createMatcher: default minTokenChars refuses two-character token AI',
    defaultMatcher.find('AI investments rose.').length === 0 &&
      defaultMatcher.rejectionsFor('m-ai').some((r) => r.includes('"ai"'))
  );

  // minTokenChars: 2 matches short token 'AI' when cased
  const shortMatcher = createMatcher(entities, words, { minTokenChars: 2 });
  const aiMatches = shortMatcher.find('AI investments rose.');
  assert(
    'createMatcher: minTokenChars 2 matches short cased token AI',
    aiMatches.length === 1 && aiMatches[0].id === 'm-ai' && aiMatches[0].kind === 'model' && aiMatches[0].text === 'AI',
    JSON.stringify(aiMatches)
  );
  assert(
    'createMatcher: minTokenChars 2 still respects case evidence for lowercase ai',
    shortMatcher.find('ai investments rose.').length === 0
  );

  // genericHeadDrop applies to non-person kinds (3 funds sharing "Capital")
  const headDropMatcher = createMatcher(entities, words, { genericHeadDrop: true });
  const dropped = headDropMatcher.find('Sequoia backed the round.');
  assert(
    'createMatcher: genericHeadDrop treats non-person kinds as organisational entities',
    dropped.length === 1 &&
      dropped[0].id === 'f-sequoia' &&
      dropped[0].kind === 'fund' &&
      dropped[0].rule === 'generic-head-drop',
    JSON.stringify(dropped)
  );
}

console.log(`\n  ${counts.passes} passed, ${counts.failures} failed\n`);
if (counts.failures) process.exit(1);
