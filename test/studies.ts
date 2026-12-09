/**
 * test/studies.ts: the pre-registered studies layer, as a gate.
 *
 * Covers instrument freezing and tamper detection, the commitment ledger
 * chain and accounting rule, exclusion filtering and deterministic
 * aggregation, and Cohen and Fleiss kappa against hand-worked examples.
 */

import {
  StudyInstrumentSchema,
  freezeInstrument,
  verifyFrozenInstrument,
  createCommitmentEntry,
  verifyCommitmentLedger,
  applyExclusions,
  aggregateStudy,
  cohensKappa,
  fleissKappa,
  type StudyInstrument,
  type StudyResponse
} from '../src/studies/index.ts';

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

function near(name: string, actual: number, expected: number) {
  assert(name, Math.abs(actual - expected) < 1e-9, `${actual} !== ${expected}`);
}

function throwsWith(fn: () => unknown, needle: string): boolean {
  try {
    fn();
    return false;
  } catch (e) {
    return String((e as Error).message).includes(needle);
  }
}

const rawInstrument = {
  id: 'example-study',
  version: '1.0.0',
  title: 'Example preferences study',
  design_type: 'cross-sectional-online',
  published_at: '2026-01-15',
  questions: [
    {
      id: 'choice',
      prompt: 'Which option do you prefer?',
      type: 'single-choice',
      options: ['red', 'blue', 'green']
    },
    {
      id: 'rating',
      prompt: 'How strongly do you agree?',
      type: 'scale',
      min: 1,
      max: 5
    },
    {
      id: 'budget',
      prompt: 'How much of the budget should this receive?',
      type: 'allocation',
      min: 0,
      max: 100
    },
    {
      id: 'attention',
      prompt: 'Please select yes to continue',
      type: 'single-choice',
      options: ['yes', 'no']
    },
    {
      id: 'comment',
      prompt: 'Anything else you would like to add?',
      type: 'text',
      required: false
    }
  ],
  exclusions: {
    minDurationSeconds: 30,
    requireComplete: true,
    dropDuplicates: true,
    attentionCheck: { questionId: 'attention', expectedValue: 'yes' }
  },
  allocationTotal: 100
};

const instrument: StudyInstrument = StudyInstrumentSchema.parse(rawInstrument);

function validAnswers(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { choice: 'red', rating: 3, budget: 25, attention: 'yes', ...overrides };
}

function response(id: string, overrides: Partial<StudyResponse> = {}): StudyResponse {
  return {
    id,
    tokenHash: `token-${id}`,
    submittedAt: '2026-02-01T10:00:00.000Z',
    durationSeconds: 60,
    answers: validAnswers(),
    ...overrides
  };
}

// Instrument schema: defaults are applied, unknown keys and bad ids refused.
{
  assert('question required defaults to true', instrument.questions[0].required === true);
  assert('optional question keeps required false', instrument.questions[4].required === false);
  assert('exclusion defaults are explicit after parse', instrument.exclusions.dropDuplicates === true);
  assert(
    'unknown instrument key is refused',
    throwsWith(() => StudyInstrumentSchema.parse({ ...rawInstrument, surprise: 1 }), 'surprise')
  );
  assert(
    'non-slug instrument id is refused',
    throwsWith(() => StudyInstrumentSchema.parse({ ...rawInstrument, id: 'Bad Id' }), 'kebab-case')
  );
  assert(
    'impossible published date is refused',
    throwsWith(() => StudyInstrumentSchema.parse({ ...rawInstrument, published_at: '2026-02-30' }), 'real calendar date')
  );
}

// Freezing: the hash notices a changed word and a changed exclusion rule.
{
  const frozen = freezeInstrument(instrument, '2026-01-15T00:00:00.000Z');
  assert('frozen hash is 64 lowercase hex', /^[0-9a-f]{64}$/.test(frozen.hash), frozen.hash);
  assert('frozenAt is recorded as given', frozen.frozenAt === '2026-01-15T00:00:00.000Z');
  assert('a freshly frozen instrument verifies', verifyFrozenInstrument(frozen));
  assert('freezing twice gives the same hash', freezeInstrument(instrument).hash === frozen.hash);

  const reworded: StudyInstrument = {
    ...frozen.instrument,
    questions: frozen.instrument.questions.map((question, index) =>
      index === 0 ? { ...question, prompt: 'Which option do you prefer most?' } : question
    )
  };
  assert('one changed word breaks verification', !verifyFrozenInstrument({ ...frozen, instrument: reworded }));

  const retuned: StudyInstrument = {
    ...frozen.instrument,
    exclusions: { ...frozen.instrument.exclusions, minDurationSeconds: 5 }
  };
  assert('a changed exclusion rule breaks verification', !verifyFrozenInstrument({ ...frozen, instrument: retuned }));

  assert('a forged hash does not verify', !verifyFrozenInstrument({ ...frozen, hash: '0'.repeat(64) }));
}

// Commitment ledger: chaining, accounting and period order.
{
  const frozen = freezeInstrument(instrument);
  const first = createCommitmentEntry('genesis', {
    study_id: 'example-study',
    period: '2026-01',
    instrument_hash: frozen.hash,
    received: 10,
    withdrawn: 1,
    replaced: 1,
    stored: 8
  });
  const second = createCommitmentEntry(first.digest, {
    study_id: 'example-study',
    period: '2026-02',
    instrument_hash: frozen.hash,
    received: 12,
    withdrawn: 1,
    replaced: 2,
    stored: 9
  });
  assert('first entry chains to genesis', first.prev_digest === 'genesis');
  assert('second entry chains to the first digest', second.prev_digest === first.digest);
  assert('entry digest is 64 lowercase hex', /^[0-9a-f]{64}$/.test(second.digest), second.digest);

  const good = verifyCommitmentLedger([first, second]);
  assert('a well-formed ledger verifies', good.ok && good.errors.length === 0, good.errors.join('; '));
  assert('an empty ledger verifies vacuously', verifyCommitmentLedger([]).ok);

  assert(
    'an unbalanced entry cannot be created',
    throwsWith(
      () =>
        createCommitmentEntry('genesis', {
          study_id: 'example-study',
          period: '2026-03',
          instrument_hash: frozen.hash,
          received: 10,
          withdrawn: 1,
          replaced: 1,
          stored: 7
        }),
      'does not balance'
    )
  );

  const unbalanced = verifyCommitmentLedger([first, { ...second, stored: 8 }]);
  assert('verification fails on broken accounting', !unbalanced.ok);
  assert(
    'accounting failure names the stored count',
    unbalanced.errors.some((error) => error.includes('stored 8')),
    unbalanced.errors.join('; ')
  );

  const brokenLink = verifyCommitmentLedger([first, { ...second, prev_digest: '0'.repeat(64) }]);
  assert('verification fails on a broken prev_digest link', !brokenLink.ok);
  assert(
    'broken link error names prev_digest',
    brokenLink.errors.some((error) => error.includes('prev_digest')),
    brokenLink.errors.join('; ')
  );

  const ungenesis = verifyCommitmentLedger([{ ...first, prev_digest: second.digest }]);
  assert(
    'verification fails when the first entry is not chained to genesis',
    !ungenesis.ok && ungenesis.errors.some((error) => error.includes('genesis')),
    ungenesis.errors.join('; ')
  );

  const tampered = verifyCommitmentLedger([first, { ...second, received: 99 }]);
  assert(
    'verification fails on a tampered counter (digest no longer recomputes)',
    !tampered.ok && tampered.errors.some((error) => error.includes('digest')),
    tampered.errors.join('; ')
  );

  const backwards = createCommitmentEntry(second.digest, {
    study_id: 'example-study',
    period: '2026-01',
    instrument_hash: frozen.hash,
    received: 3,
    withdrawn: 0,
    replaced: 0,
    stored: 3
  });
  const badOrder = verifyCommitmentLedger([first, second, backwards]);
  assert(
    'verification fails when a period goes backwards within a study',
    !badOrder.ok && badOrder.errors.some((error) => error.includes('period')),
    badOrder.errors.join('; ')
  );
}

// Exclusions: every rule fires once, duplicate replacement keeps the latest.
{
  const responses: StudyResponse[] = [
    response('kept-1'),
    response('withdrawn-1', { withdrawn: true }),
    response('too-fast-1', { durationSeconds: 5 }),
    response('incomplete-1', {
      answers: { choice: 'red', budget: 25, attention: 'yes' }
    }),
    response('failed-attention-1', { answers: validAnswers({ attention: 'no' }) }),
    response('dup-old', {
      tokenHash: 'token-shared',
      submittedAt: '2026-02-01T09:00:00.000Z',
      answers: validAnswers({ choice: 'blue' })
    }),
    response('dup-new', {
      tokenHash: 'token-shared',
      submittedAt: '2026-02-02T09:00:00.000Z',
      answers: validAnswers({ choice: 'green' })
    })
  ];
  const outcome = applyExclusions(instrument, responses);
  const reasonFor = (id: string) => outcome.excluded.find((entry) => entry.id === id)?.reason;

  assert('withdrawn response is excluded as withdrawn', reasonFor('withdrawn-1') === 'withdrawn');
  assert('too-fast response is excluded as too-fast', reasonFor('too-fast-1') === 'too-fast');
  assert('incomplete response is excluded as incomplete', reasonFor('incomplete-1') === 'incomplete');
  assert(
    'wrong attention answer is excluded as failed-attention',
    reasonFor('failed-attention-1') === 'failed-attention'
  );
  assert('earlier duplicate is excluded as duplicate', reasonFor('dup-old') === 'duplicate');
  assert(
    'latest duplicate submission is kept',
    outcome.kept.some((entry) => entry.id === 'dup-new') && reasonFor('dup-new') === undefined
  );
  assert('plain valid response is kept', outcome.kept.some((entry) => entry.id === 'kept-1'));
  assert(
    'counts tally every rule once',
    outcome.counts['withdrawn'] === 1 &&
      outcome.counts['too-fast'] === 1 &&
      outcome.counts['incomplete'] === 1 &&
      outcome.counts['failed-attention'] === 1 &&
      outcome.counts['duplicate'] === 1,
    JSON.stringify(outcome.counts)
  );
  assert('kept plus excluded is every response', outcome.kept.length + outcome.excluded.length === responses.length);

  const noDedup: StudyInstrument = {
    ...instrument,
    exclusions: { ...instrument.exclusions, dropDuplicates: false }
  };
  const relaxed = applyExclusions(noDedup, responses);
  assert(
    'dropDuplicates false keeps both submissions from one token',
    relaxed.kept.some((entry) => entry.id === 'dup-old') && relaxed.counts['duplicate'] === 0
  );
}

// Aggregation: deterministic summaries over the kept responses only.
{
  const responses: StudyResponse[] = [
    response('agg-1', { answers: validAnswers({ choice: 'red', rating: 1, budget: 10 }) }),
    response('agg-2', { answers: validAnswers({ choice: 'blue', rating: 2, budget: 20 }) }),
    response('agg-3', { answers: validAnswers({ choice: 'red', rating: 3, budget: 30 }) }),
    response('agg-4', { answers: validAnswers({ choice: 'green', rating: 10, budget: 40 }) }),
    response('agg-withdrawn', { withdrawn: true, answers: validAnswers({ choice: 'blue', rating: 5, budget: 99 }) })
  ];
  const aggregate = aggregateStudy(instrument, responses);

  assert('aggregate names the instrument id', aggregate.instrumentId === 'example-study');
  assert('aggregate recomputes the frozen instrument hash', aggregate.instrumentHash === freezeInstrument(instrument).hash);
  assert('aggregate n counts kept responses only', aggregate.n === 4 && aggregate.keptCount === 4);
  assert('aggregate reports received total', aggregate.totalReceived === 5);
  assert('aggregate exclusions count the withdrawal', aggregate.exclusions['withdrawn'] === 1);

  const choice = aggregate.questions['choice'];
  assert('single-choice summary has counts per option', choice.type === 'single-choice');
  if (choice.type === 'single-choice') {
    assert(
      'single-choice counts are red 2, blue 1, green 1',
      choice.counts['red'] === 2 && choice.counts['blue'] === 1 && choice.counts['green'] === 1,
      JSON.stringify(choice.counts)
    );
    near('red share is one half', choice.shares['red'], 0.5);
    near('blue share is one quarter', choice.shares['blue'], 0.25);
    assert('single-choice n is the answerers', choice.n === 4);
  }

  const rating = aggregate.questions['rating'];
  assert('scale summary is numeric', rating.type === 'scale');
  if (rating.type === 'scale') {
    near('scale mean of 1,2,3,10 is 4', rating.mean ?? Number.NaN, 4);
    near('scale median of 1,2,3,10 is 2.5', rating.median ?? Number.NaN, 2.5);
    assert('scale min and max are 1 and 10', rating.min === 1 && rating.max === 10);
    assert('scale n is 4', rating.n === 4);
  }

  const budget = aggregate.questions['budget'];
  assert('allocation summary is numeric', budget.type === 'allocation');
  if (budget.type === 'allocation') {
    near('allocation mean of 10,20,30,40 is 25', budget.mean ?? Number.NaN, 25);
    near('allocation median of 10,20,30,40 is 25', budget.median ?? Number.NaN, 25);
    assert('allocation min and max are 10 and 40', budget.min === 10 && budget.max === 40);
  }

  const again = aggregateStudy(instrument, responses);
  assert(
    'aggregation is deterministic',
    JSON.stringify(again.questions) === JSON.stringify(aggregate.questions)
  );
}

// Cohen kappa: perfect, chance, and a worked contingency table.
{
  const perfect = cohensKappa(['a', 'b', 'a', 'c'], ['a', 'b', 'a', 'c']);
  near('Cohen perfect agreement kappa is 1', perfect.kappa, 1);
  near('Cohen perfect observed agreement is 1', perfect.observedAgreement, 1);
  assert('Cohen n counts every item', perfect.n === 4);

  const chance = cohensKappa(['x', 'x', 'y', 'y'], ['x', 'y', 'x', 'y']);
  near('Cohen chance-level observed agreement is 0.5', chance.observedAgreement, 0.5);
  near('Cohen chance-level expected agreement is 0.5', chance.expectedAgreement, 0.5);
  near('Cohen chance agreement kappa is 0', chance.kappa, 0);

  // Worked table, rows rater A, columns rater B: [[20, 5], [10, 15]] over
  // yes/no, 50 items. Observed agreement (20+15)/50 = 0.7. Marginals give
  // expected agreement 0.5*0.6 + 0.5*0.4 = 0.5, so kappa = 0.4 exactly.
  const raterA: string[] = [
    ...Array.from({ length: 20 }, () => 'yes'),
    ...Array.from({ length: 5 }, () => 'yes'),
    ...Array.from({ length: 10 }, () => 'no'),
    ...Array.from({ length: 15 }, () => 'no')
  ];
  const raterB: string[] = [
    ...Array.from({ length: 20 }, () => 'yes'),
    ...Array.from({ length: 5 }, () => 'no'),
    ...Array.from({ length: 10 }, () => 'yes'),
    ...Array.from({ length: 15 }, () => 'no')
  ];
  const worked = cohensKappa(raterA, raterB);
  near('Cohen worked example observed agreement is 0.7', worked.observedAgreement, 0.7);
  near('Cohen worked example expected agreement is 0.5', worked.expectedAgreement, 0.5);
  near('Cohen worked example kappa is 0.4', worked.kappa, 0.4);
  assert('Cohen worked example n is 50', worked.n === 50);

  assert(
    'Cohen refuses unequal rating arrays',
    throwsWith(() => cohensKappa(['a'], ['a', 'b']), 'equal-length')
  );
}

// Fleiss kappa: perfect agreement and a hand-worked example.
{
  const perfect = fleissKappa([
    ['a', 'a', 'a'],
    ['b', 'b', 'b'],
    ['a', 'a', 'a'],
    ['b', 'b', 'b']
  ]);
  near('Fleiss perfect agreement kappa is 1', perfect.kappa, 1);
  near('Fleiss perfect observed agreement is 1', perfect.observedAgreement, 1);
  assert('Fleiss counts items and raters', perfect.items === 4 && perfect.raters === 3);

  // Hand worked: 6 items, 3 raters. Four items unanimous, two items split
  // 2-1. Per-item agreement is 1 on the unanimous items and 1/3 on the
  // split ones, so observed agreement is (4 + 2/3)/6 = 7/9. Nine of the 18
  // ratings are a and nine are b, so expected agreement is 0.5 and
  // kappa = (7/9 - 1/2) / (1/2) = 5/9.
  const worked = fleissKappa([
    ['a', 'a', 'a'],
    ['a', 'a', 'a'],
    ['b', 'b', 'b'],
    ['b', 'b', 'b'],
    ['a', 'a', 'b'],
    ['b', 'b', 'a']
  ]);
  near('Fleiss worked example observed agreement is 7/9', worked.observedAgreement, 7 / 9);
  near('Fleiss worked example expected agreement is 0.5', worked.expectedAgreement, 0.5);
  near('Fleiss worked example kappa is 5/9', worked.kappa, 5 / 9);
  assert('Fleiss worked example counts six items', worked.items === 6);
}

console.log(`\n  ${passes} passed, ${failures} failed\n`);
if (failures) process.exit(1);
