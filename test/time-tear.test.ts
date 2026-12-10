/**
 * test/time-tear.test.ts: tear property-trial for the kernel time resolver.
 *
 * TRIAL ONLY (ticket 0148, branch feat/tear-trial-0148). Not part of the
 * main `npm test` chain; run with `npm run test:tear`.
 *
 * Pass 1 scope, per the tear agent skill: one target (src/kernel/time.ts),
 * two properties, small generators drawn from the same token lists the
 * hand-written sweep in test/time.ts uses, queries placed on interval
 * boundaries so off-by-one and cutoff bugs surface in few runs.
 *
 *   1. certainlyActive implies possiblyActive, certainty never starts
 *      before startLatest, and nothing is asserted after the cutoff.
 *   2. Derived date edges (<~, ~, >=, ?) honour the floor/cutoff envelope
 *      and widen their base edge instead of narrowing it.
 */

import assert from 'node:assert/strict';
import { gen, property } from '@anomaly/tear/pbt';
import { propTest } from '@anomaly/tear/pbt/node';
import { createTime } from '../src/kernel/time.ts';

// Same parameters as examples/ruritania/deployment.ts, spelled out so this
// trial file needs no deployment import. See TRIAL.md in tickets/0148.
const time = createTime({
  floor: '1900-01-01',
  cutoff: '2026-06-01',
  beforeWindowYears: 8,
  approxSlackDays: { year: 365, month: 92 }
});

const DAY = 86_400_000;

// Mirrors the token lists in the generated sweep in test/time.ts. Every
// pairing below resolves without throwing (ends are in 2020, starts at or
// before 2018, or the resolver clamps), so nothing is discarded.
const STARTS = ['2018-06-01', '2018-06', '2018', '~2017', '~2017-06', '<=2018-06', '>=1984', '?'] as const;
const ENDS = ['2020-06-01', '2020-06', '2020', '~2020', 'ongoing', 'verified:2020-06', 'verified:2020-06-15', '?'] as const;

propTest(
  'certainlyActive implies possiblyActive inside the envelope',
  {
    seed: 20261210,
    testCommand: "node --import tsx --test --test-name-pattern 'certainlyActive implies possiblyActive inside the envelope$' test/time-tear.test.ts"
  },
  property(gen.constantFrom(...STARTS), gen.constantFrom(...ENDS), (start, end, cx) => {
    const iv = time.resolveInterval(start, end);
    cx.collect(`status:${iv.status}`);

    // Interval ordering: each edge pair is a non-empty range.
    assert.ok(iv.startEarliest <= iv.startLatest, `start ordering ${start}/${end}`);
    if (iv.endEarliest !== null && iv.endLatest !== null) {
      assert.ok(iv.endEarliest <= iv.endLatest, `end ordering ${start}/${end}`);
    }

    // Every run checks all boundary queries for this interval (as the
    // hand-written sweep in test/time.ts does): drawing one query per run
    // from a 640-case space misses the after-cutoff case in most 100-run
    // batches. Query instants: just outside/inside the start range, the
    // confident core start, the floor, and the cutoff plus one day.
    const queries = [
      iv.startEarliest - DAY,
      iv.startEarliest,
      iv.startLatest - DAY,
      iv.startLatest,
      iv.startLatest + DAY,
      time.floor - DAY,
      time.floor,
      time.cutoff - DAY,
      time.cutoff,
      time.cutoff + DAY
    ];
    for (const t of queries) {
      const certain = time.certainlyActive(iv, t);
      const possible = time.possiblyActive(iv, t);

      if (certain) {
        assert.ok(t >= iv.startLatest, `certain before startLatest ${start}/${end} @ ${new Date(t).toISOString()}`);
        assert.ok(t <= time.cutoff, `certain after cutoff ${start}/${end} @ ${new Date(t).toISOString()}`);
        assert.ok(possible, `certain without possible ${start}/${end} @ ${new Date(t).toISOString()}`);
      }
      if (possible) {
        assert.ok(t >= iv.startEarliest, `possible before startEarliest ${start}/${end} @ ${new Date(t).toISOString()}`);
        assert.ok(t <= time.cutoff, `possible after cutoff ${start}/${end} @ ${new Date(t).toISOString()}`);
      }
      if (t > time.cutoff) {
        assert.ok(!certain && !possible, `asserted past cutoff ${start}/${end} @ ${new Date(t).toISOString()}`);
      }
    }
  })
);

propTest(
  'derived date edges stay in the envelope and widen their base',
  {
    seed: 20261210,
    testCommand: "node --import tsx --test --test-name-pattern 'derived date edges stay in the envelope and widen their base$' test/time-tear.test.ts"
  },
  property(gen.constantFrom('2018-06-01', '2018-06', '2018', '2020-02-29'), (bare, cx) => {
    const base = time.parseDateEdge(bare);
    cx.collect(`precision:${base.precision}`);
    assert.ok(base.earliest <= base.latest, `edge ordering ${bare}`);

    // ~ widens both sides of the base edge and relabels it.
    const approx = time.parseDateEdge(`~${bare}`);
    assert.ok(approx.precision === 'approx', `approx precision ${bare}`);
    assert.ok(approx.earliest < base.earliest, `approx does not widen earliest ${bare}`);
    assert.ok(approx.latest > base.latest, `approx does not widen latest ${bare}`);

    // <= keeps the base latest edge, clamps the earliest at the floor.
    const before = time.parseDateEdge(`<=${bare}`);
    assert.ok(before.precision === 'before', `before precision ${bare}`);
    assert.ok(before.latest === base.latest, `<= moves the latest edge ${bare}`);
    assert.ok(before.earliest >= time.floor && before.earliest <= before.latest, `<= escapes the floor ${bare}`);

    // >= keeps the base earliest edge, clamps the latest at the cutoff.
    const after = time.parseDateEdge(`>=${bare}`);
    assert.ok(after.precision === 'after', `after precision ${bare}`);
    assert.ok(after.earliest === base.earliest, `>= moves the earliest edge ${bare}`);
    assert.ok(after.latest <= time.cutoff && after.earliest <= after.latest, `>= escapes the cutoff ${bare}`);

    // ? is exactly the whole envelope.
    const unknown = time.parseDateEdge('?');
    assert.ok(
      unknown.earliest === time.floor && unknown.latest === time.cutoff && unknown.precision === 'unknown',
      'unknown edge is not the floor..cutoff envelope'
    );
  })
);
