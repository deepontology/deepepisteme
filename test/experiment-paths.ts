/**
 * test/experiment-paths.ts: deterministic experiment for graph path filtering
 * by epistemic basis floor.
 *
 * For chain lengths 1..5, compare unfiltered paths (no basisFloor) against
 * strict documented-only paths (basisFloor: 'documented') over synthetic,
 * fictional records parsed and resolved through the real engine API.
 *
 * Cases:
 * - all-documented controls at every chain length (must survive both views);
 * - one weak link at every position, for reported, inferred, unsubstantiated,
 *   and absent basis (must appear unfiltered and disappear under the floor);
 * - mixed parallel routes with a strong documented route and one weak
 *   alternative (unfiltered finds both; filtered retains only the strong one).
 *
 * Labels here are fixture policy eligibility under the documented basis floor,
 * never truth claims about any real-world relation. Output is one deterministic
 * JSON object; exits nonzero on any regression.
 */

import assert from 'node:assert/strict';
import { createEngine, type RawDataset } from '../src/engine.ts';
import { ruritania } from '../examples/ruritania/deployment.ts';
import type { GraphPath } from '../src/atlas/graph.ts';

const engine = createEngine(ruritania);
const SOURCE_ID = 'exp-source';
const RELATION_TYPE = 'appointment';
const FLOOR = 'documented' as const;
const LENGTHS = [1, 2, 3, 4, 5] as const;
const WEAK_BASES = ['reported', 'inferred', 'unsubstantiated', 'absent'] as const;

type WeakBasis = (typeof WEAK_BASES)[number];
type BasisPolicy = Exclude<WeakBasis, 'absent'> | 'documented';

interface RelationshipPolicyFields {
  readonly confidence: 'A' | 'B' | 'C' | 'D';
  readonly verification: 'unflagged' | 'needs-primary-source';
  readonly basis: BasisPolicy;
  readonly attributed_to?: string;
  readonly reasoning?: string;
  readonly falsifiable_by?: string;
}

function relationshipPolicy(basis: BasisPolicy): RelationshipPolicyFields {
  switch (basis) {
    case 'documented':
      return { confidence: 'A', verification: 'unflagged', basis: 'documented' };
    case 'reported':
      return { confidence: 'B', verification: 'unflagged', basis: 'reported' };
    case 'inferred':
      return {
        confidence: 'C',
        verification: 'needs-primary-source',
        basis: 'inferred',
        attributed_to: 'Synthetic Fixture Observer',
        reasoning: 'Synthetic fixture inference used only to exercise basis eligibility policy.',
        falsifiable_by: 'A contrary synthetic fixture record would falsify this fixture link.'
      };
    case 'unsubstantiated':
      return {
        confidence: 'D',
        verification: 'unflagged',
        basis: 'unsubstantiated',
        attributed_to: 'Synthetic Fixture Rumor Mill'
      };
  }
}

const sourceRecord = {
  id: SOURCE_ID,
  title: 'Synthetic Fixture Source',
  publisher: 'Synthetic Test Press',
  date: '2026-05-01',
  url: `https://example.invalid/${SOURCE_ID}`,
  tier: 1,
  lang: 'en'
};

function personRecord(id: string): Record<string, unknown> {
  return {
    id,
    name_en: `Person ${id}`,
    layers: ['political'],
    tagline: `Synthetic fixture profile for ${id}`,
    summary: `Synthetic fictional person record ${id}.`,
    confidence: 'A',
    basis: 'documented',
    verification: 'unflagged',
    sources: [SOURCE_ID]
  };
}

function institutionRecord(id: string): Record<string, unknown> {
  return {
    id,
    name_en: `Institution ${id}`,
    type: 'ministry',
    layer: 'political',
    parent: null,
    active: { start: '2000-01-01' },
    order: 1,
    summary: `Synthetic fictional institution record ${id}.`,
    confidence: 'A',
    basis: 'documented',
    verification: 'unflagged',
    sources: [SOURCE_ID]
  };
}

function roleRecord(id: string, institutionId: string): Record<string, unknown> {
  return {
    id,
    title_en: `Role ${id}`,
    institution: institutionId,
    authority: 50,
    summary: `Synthetic fictional role record ${id}.`,
    sources: [SOURCE_ID]
  };
}

function relationshipRecord(
  id: string,
  from: string,
  to: string,
  basis: BasisPolicy
): Record<string, unknown> {
  return {
    id,
    from,
    to,
    type: RELATION_TYPE,
    description: `Synthetic fictional ${basis} fixture link ${id}.`,
    sources: [SOURCE_ID],
    ...relationshipPolicy(basis)
  };
}

function buildNodeRecords(
  nodeKinds: ReadonlyMap<string, 'person' | 'institution' | 'role'>,
  roleInstitution: ReadonlyMap<string, string>
): {
  person: Record<string, unknown>[];
  institution: Record<string, unknown>[];
  role: Record<string, unknown>[];
} {
  const person: Record<string, unknown>[] = [];
  const institution: Record<string, unknown>[] = [];
  const role: Record<string, unknown>[] = [];
  for (const id of [...nodeKinds.keys()].sort()) {
    const kind = nodeKinds.get(id);
    if (kind === 'person') person.push(personRecord(id));
    else if (kind === 'institution') institution.push(institutionRecord(id));
    else if (kind === 'role') {
      const institutionId = roleInstitution.get(id);
      if (institutionId === undefined) {
        throw new Error(`fixture role ${id} has no institution`);
      }
      role.push(roleRecord(id, institutionId));
    }
  }
  return { person, institution, role };
}

// A role -> institution edge carries no basis. This isolates traversal
// after parsing and resolution. It does not test publication eligibility.
function run(length: number, weak: WeakBasis | null, position = -1, parallel = false) {
  const kind = parallel ? 'mixed' : weak === null ? 'control' : 'weak';
  const id = [kind, length, weak, position + 1].join('/');
  const nodeKinds = new Map<string, 'person' | 'institution' | 'role'>();
  const roleInstitution = new Map<string, string>();
  const relationships: Record<string, unknown>[] = [];

  function route(prefix: string, weakBasis: WeakBasis | null) {
    const nodes = Array.from({length: length + 1}, (_, i) =>
      i === 0 ? 'start' : i === length ? 'end' : `${prefix}-n${i}`);
    for (const node of nodes) if (!nodeKinds.has(node)) nodeKinds.set(node, 'person');
    return nodes.slice(0, -1).map((from, i) => {
      const to = nodes[i + 1];
      const grade = i === position && weakBasis ? weakBasis : 'documented';
      if (grade === 'absent') {
        nodeKinds.set(from, 'role');
        nodeKinds.set(to, 'institution');
        roleInstitution.set(from, to);
        return `role:${from}:of_role`;
      }
      const edgeId = `${prefix}-e${i}`;
      relationships.push(relationshipRecord(edgeId, from, to, grade));
      return `relationship:${edgeId}`;
    });
  }

  const primary = route('primary', weak);
  const strong = parallel ? route('alternative', null) : primary;
  const raw: RawDataset = {
    source: [sourceRecord], ...buildNodeRecords(nodeKinds, roleInstitution), relationship: relationships
  };
  const parsed = engine.parse(raw);
  assert.deepEqual(parsed.findings.filter(f => f.severity === 'error'), [], id);
  const graph = engine.graph(engine.resolve(parsed.records));
  const all = graph.paths('start', 'end', {maxHops: length});
  const strict = graph.paths('start', 'end', {maxHops: length, basisFloor: FLOOR});
  const ids = (path: GraphPath) => path.edges.map(edge => edge.edgeId);
  assert.ok(!all.truncated && !strict.truncated, id);
  assert.deepEqual(all.paths.map(ids).sort(), (parallel ? [primary, strong] : [primary]).sort(), id);
  const primaryPath = all.paths.find(p => p.edges[0].edgeId === primary[0]);
  assert.deepEqual(primaryPath?.edges.map(e => e.basis),
    primary.map((_, i) => i === position ? (weak === 'absent' ? null : weak) : FLOOR), id);
  assert.deepEqual(strict.paths.map(ids), kind === 'weak' ? [] : [strong], id);
  assert.ok(strict.paths.every(p => p.edges.every(e => e.basis === FLOOR)), id);
  return {id, kind, length, weak, weakPosition: weak ? position + 1 : null,
    rawPathCount: all.paths.length, filteredPathCount: strict.paths.length};
}

const cases = LENGTHS.flatMap(length => [
  run(length, null),
  ...WEAK_BASES.flatMap(basis => Array.from({length}, (_, pos) => [
    run(length, basis, pos), run(length, basis, pos, true)
  ]).flat())
]);
function summarize(kind: string) {
  const subset = cases.filter(c => c.kind === kind);
  return {
    cases: subset.length,
    raw: subset.reduce((sum, c) => sum + c.rawPathCount, 0),
    filtered: subset.reduce((sum, c) => sum + c.filteredPathCount, 0)
  };
}
const aggregates = {control: summarize('control'), weak: summarize('weak'), mixed: summarize('mixed')};
assert.deepEqual(aggregates, {
  control: {cases: 5, raw: 5, filtered: 5},
  weak: {cases: 60, raw: 60, filtered: 0},
  mixed: {cases: 60, raw: 120, filtered: 60}
});
console.log(JSON.stringify({basisFloor: FLOOR, cases, aggregates}));
