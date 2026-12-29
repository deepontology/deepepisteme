/**
 * test/experiment-origins.ts: compare a naive citation-row threshold against a
 * guarded origin rule on labeled synthetic cases.
 *
 * Naive rule: evidence has >= 2 citation rows.
 * Guarded rule: every citation row carries a determinable lineage origin
 * (countLineageEntries === citationRows) AND countOrigins >= 2. An incomplete
 * lineage returns "unknown" instead of a boolean decision.
 *
 * The truth labels are ground truth outside the evidence metadata: a wire
 * republished many times is still one origin, and deliberately forged
 * independent-looking first lineage steps are still one origin underneath.
 */

import assert from 'node:assert/strict';
import { countLineageEntries, countOrigins, type EvidenceLike } from '../src/kernel/origins.ts';

type Decision = 'independent' | 'not-independent';
type GuardedDecision = Decision | 'unknown';

interface ExperimentCase {
  id: string;
  truthIndependent: boolean;
  evidence: EvidenceLike[];
}

interface CaseResult {
  id: string;
  truthIndependent: boolean;
  counts: {
    citationRows: number;
    lineageEntries: number;
    independentOrigins: number | null;
  };
  rawDecision: Decision;
  guardedDecision: GuardedDecision;
}

interface Aggregate {
  denominator: number;
  truthIndependentDenominator: number;
  truthNotIndependentDenominator: number;
  falseAccepts: number;
  falseRejects: number;
  abstentions: number;
  correct: number;
}

const WIRE_PUBLISHER = 'Fable Wire Service';
const WIRE_URL = 'https://wire.fable.example/feature';

function wireCopy(republisherNumber: number): EvidenceLike {
  return {
    lineage: [
      { publisher: WIRE_PUBLISHER, url: WIRE_URL },
      {
        publisher: `Fiction Courier ${republisherNumber}`,
        url: `https://courier-${republisherNumber}.fable.example/reprint`
      }
    ]
  };
}

function wireCopies(count: number): EvidenceLike[] {
  return Array.from({ length: count }, (_, index) => wireCopy(index + 1));
}

function origin(name: string, host: string, path: string): EvidenceLike {
  return {
    lineage: [{ publisher: name, url: `https://${host}.fiction.example/${path}` }]
  };
}

function republishedOrigin(
  publisher: string,
  url: string,
  syndicateSlug: string,
  count: number
): EvidenceLike[] {
  return Array.from({ length: count }, (_, index) => ({
    lineage: [
      { publisher, url },
      {
        publisher: `Syndicate ${syndicateSlug} ${index + 1}`,
        url: `https://${syndicateSlug}-${index + 1}.fiction.example/reprint`
      }
    ]
  }));
}

const CASES: ExperimentCase[] = [
  {
    id: 'wire-copies-2',
    truthIndependent: false,
    evidence: wireCopies(2)
  },
  {
    id: 'wire-copies-10',
    truthIndependent: false,
    evidence: wireCopies(10)
  },
  {
    id: 'wire-copies-100',
    truthIndependent: false,
    evidence: wireCopies(100)
  },
  {
    id: 'missing-lineage-2',
    truthIndependent: false,
    evidence: [{}, {}]
  },
  {
    id: 'partial-lineage-4',
    truthIndependent: false,
    evidence: [wireCopy(1), wireCopy(2), {}, wireCopy(3)]
  },
  {
    id: 'partial-lineage-independent-plus-missing',
    truthIndependent: true,
    evidence: [
      origin('Mirage Ledger', 'ledger.mirage', 'brief'),
      {},
      origin('Cinder Journal', 'journal.cinder', 'brief')
    ]
  },
  {
    id: 'independent-two',
    truthIndependent: true,
    evidence: [
      origin('Mirage Ledger', 'ledger.mirage', 'brief'),
      origin('Cinder Journal', 'journal.cinder', 'brief')
    ]
  },
  {
    id: 'independent-plus-copies',
    truthIndependent: true,
    evidence: [
      ...republishedOrigin(
        'Mirage Ledger',
        'https://ledger.mirage.fiction.example/brief',
        'mirage-syndicate',
        4
      ),
      ...republishedOrigin(
        'Cinder Journal',
        'https://journal.cinder.fiction.example/brief',
        'cinder-syndicate',
        4
      )
    ]
  },
  { id: 'one-report', truthIndependent: false, evidence: wireCopies(1) },
  // Same publisher metadata in both worlds. In the first, two stories rely
  // on one interview. In the second, reporters interviewed separate witnesses.
  ...[false, true].map(truthIndependent => ({
    id: truthIndependent ? 'same-outlet-two-witnesses' : 'same-outlet-one-witness',
    truthIndependent,
    evidence: ['one', 'two'].map(path => origin('Harbor Chronicle', 'harbor', path))
  })),
  {
    id: 'forged-independent-lineage-one-origin',
    truthIndependent: false,
    evidence: [
      origin('Forged Beacon', 'beacon.forged', 'dispatch'),
      origin('Forged Herald', 'herald.forged', 'dispatch')
    ]
  }
];

function rawDecision(evidence: readonly EvidenceLike[]): Decision {
  return evidence.length >= 2 ? 'independent' : 'not-independent';
}

function guardedDecision(
  citationRows: number,
  lineageEntries: number,
  independentOrigins: number | null
): GuardedDecision {
  const completeLineage = citationRows > 0 && lineageEntries === citationRows;
  if (!completeLineage || independentOrigins === null) return 'unknown';
  return independentOrigins >= 2 ? 'independent' : 'not-independent';
}

const results: CaseResult[] = CASES.map((testCase) => {
  const citationRows = testCase.evidence.length;
  const lineageEntries = countLineageEntries(testCase.evidence);
  const origins = countOrigins(testCase.evidence);
  const independentOrigins = origins === undefined ? null : origins;

  const raw = rawDecision(testCase.evidence);
  const guarded = guardedDecision(citationRows, lineageEntries, independentOrigins);
  return {
    id: testCase.id,
    truthIndependent: testCase.truthIndependent,
    counts: {
      citationRows,
      lineageEntries,
      independentOrigins
    },
    rawDecision: raw,
    guardedDecision: guarded
  };
});

// Expected detected origins in fixture order, independent of truth labels.
assert.deepEqual(results.map(r => r.counts.independentOrigins),
  [1, 1, 1, null, 1, 2, 2, 2, 1, 1, 1, 2]);
assert.deepEqual(results.map(r => r.counts.lineageEntries),
  [2, 10, 100, 0, 3, 2, 2, 8, 1, 2, 2, 2]);

function aggregate(method: 'raw' | 'guarded'): Aggregate {
  const truthIndependentDenominator = results.filter((result) => result.truthIndependent).length;
  const truthNotIndependentDenominator = results.length - truthIndependentDenominator;
  let falseAccepts = 0;
  let falseRejects = 0;
  let abstentions = 0;
  let correct = 0;

  for (const result of results) {
    const decision = method === 'raw' ? result.rawDecision : result.guardedDecision;
    if (decision === 'unknown') {
      abstentions++;
    } else if (decision === 'independent' && !result.truthIndependent) {
      falseAccepts++;
    } else if (decision === 'not-independent' && result.truthIndependent) {
      falseRejects++;
    } else {
      correct++;
    }
  }

  return {
    denominator: results.length,
    truthIndependentDenominator,
    truthNotIndependentDenominator,
    falseAccepts,
    falseRejects,
    abstentions,
    correct
  };
}

const aggregates = {
  raw: aggregate('raw'),
  guarded: aggregate('guarded')
};

const denominators = { denominator: 12, truthIndependentDenominator: 4, truthNotIndependentDenominator: 8 };
assert.deepEqual(aggregates.raw, {
  ...denominators, falseAccepts: 7, falseRejects: 0, abstentions: 0, correct: 5
});
assert.deepEqual(aggregates.guarded, {
  ...denominators, falseAccepts: 1, falseRejects: 1, abstentions: 3, correct: 7
});
console.log(JSON.stringify({ cases: results, aggregates }));
