/**
 * test/graph.ts: bounded, time-aware, and basis-aware multi-hop graph view.
 *
 * Exercises engine.graph(resolved) across both examples/ruritania and focused
 * synthetic fixtures covering: structural edge mapping, canonical vs ambiguous
 * node keys, symmetric vs directed edges, multi-hop paths, cycle safety, asOf
 * temporal filtering (certainly vs possibly), basisFloor filtering, optional
 * provenance edges (cites and disputes), hard-cap truncation, and deterministic
 * ordering invariant to input record order.
 */

import { createEngine, GRAPH_DEFAULTS, type RawDataset } from '../src/engine.ts';
import { ruritania } from '../examples/ruritania/deployment.ts';
import { loadDeployment } from '../src/ops/loader.ts';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const EXAMPLE = join(ROOT, 'examples', 'ruritania');

let passes = 0;
let failures = 0;

function assert(name: string, cond: boolean, detail = ''): void {
  if (cond) {
    passes++;
    console.log('  ok    ' + name);
  } else {
    failures++;
    console.error('  FAIL  ' + name + (detail ? ': ' + detail : ''));
  }
}

const baseSource = (id: string, tier: 1 | 2 | 3 | 4 | 5 = 1, date = '2026-05-01') => ({
  id,
  title: `Source ${id}`,
  publisher: 'Test Press',
  date,
  url: `https://example.invalid/${id}`,
  tier,
  lang: 'en'
});

const basePerson = (id: string, name: string) => ({
  id,
  name_en: name,
  layers: ['political'],
  tagline: `Profile of ${name}`,
  summary: `Summary for ${name} used in graph tests.`,
  confidence: 'A',
  sources: ['src-primary']
});

const baseInst = (id: string, name: string) => ({
  id,
  name_en: name,
  type: 'ministry',
  layer: 'political',
  parent: null,
  active: { start: '2000-01-01' },
  order: 1,
  summary: `Institution ${name} used in graph tests.`,
  confidence: 'A',
  sources: ['src-primary']
});

const baseEvent = (id: string, date: string, extra: Record<string, unknown> = {}) => ({
  id,
  date,
  title_en: `Event ${id}`,
  category: 'political',
  summary: `Event ${id} summary text for graph tests.`,
  confidence: 'A',
  sources: ['src-primary'],
  ...extra
});

async function main(): Promise<void> {
  // 1. Synthetic graph covering all structural, provenance, cycle, temporal, basis, and cap cases.
  const engine = createEngine(ruritania);
  const raw: RawDataset = {
    source: [
      baseSource('src-primary', 1, '2026-05-01'),
      baseSource('src-dispute', 3, '2026-05-01'),
      baseSource('src-press', 3, '2026-05-01')
    ],
    institution: [
      baseInst('inst-alpha', 'Alpha Ministry'),
      baseInst('inst-beta', 'Beta Agency'),
      baseInst('shared-entity', 'Shared Institution')
    ],
    company: [
      {
        id: 'shared-entity',
        legal_name_en: 'Shared Company Ltd',
        legal_form: 'limited company',
        status: 'active',
        state_owned: false,
        activities: ['logistics'],
        sources: ['src-primary']
      }
    ],
    role: [
      {
        id: 'role-alpha-head',
        title_en: 'Head of Alpha',
        institution: 'inst-alpha',
        authority: 90,
        sources: ['src-primary']
      }
    ],
    person: [
      basePerson('p-a', 'Alice'),
      basePerson('p-b', 'Bob'),
      basePerson('p-c', 'Carol'),
      basePerson('p-d', 'Dan'),
      basePerson('p-isolated', 'Ivy')
    ],
    position: [
      {
        id: 'pos-a-alpha',
        role: 'role-alpha-head',
        holder: 'p-a',
        start: '2022', // fuzzy year interval: outer envelope 2022-01-01..2022-12-31 for start
        end: '2025-06-01',
        confidence: 'A',
        basis: 'documented',
        sources: ['src-primary'],
        disputes: [
          {
            claim: 'Alternative start date reported in press.',
            held_by: 'Press outlet',
            source: 'src-dispute'
          }
        ]
      }
    ],
    relationship: [
      // Directed edge p-a -> p-b
      {
        id: 'rel-dir-ab',
        from: 'p-a',
        to: 'p-b',
        type: 'appointment',
        start: '2023-01-01',
        end: '2024-12-31',
        description: 'Alice appointed Bob.',
        confidence: 'A',
        basis: 'documented',
        sources: ['src-primary']
      },
      // Directed edge p-b -> p-c (forms cycle with p-c -> p-a)
      {
        id: 'rel-dir-bc',
        from: 'p-b',
        to: 'p-c',
        type: 'appointment',
        description: 'Bob appointed Carol.',
        confidence: 'B',
        basis: 'reported',
        sources: ['src-press']
      },
      // Directed edge p-c -> p-a (closes directed cycle)
      {
        id: 'rel-dir-ca',
        from: 'p-c',
        to: 'p-a',
        type: 'appointment',
        description: 'Carol appointed Alice.',
        confidence: 'C',
        basis: 'inferred',
        attributed_to: 'Observer note',
        reasoning: 'Inferred from subsequent decrees and staffing records.',
        falsifiable_by: 'A contrary decree naming another appointee.',
        sources: ['src-press']
      },
      // Symmetric edge p-a <-> p-d
      {
        id: 'rel-sym-ad',
        from: 'p-a',
        to: 'p-d',
        type: 'political-alliance',
        description: 'Alice and Dan formed an alliance.',
        confidence: 'D',
        basis: 'unsubstantiated',
        attributed_to: 'Anonymous forum post',
        sources: ['src-press']
      },
      // Symmetric edge p-d <-> p-b (forms symmetric triangle with directed edges)
      {
        id: 'rel-sym-db',
        from: 'p-d',
        to: 'p-b',
        type: 'political-alliance',
        description: 'Dan and Bob formed an alliance.',
        confidence: 'B',
        basis: 'reported',
        sources: ['src-press']
      },
      // Ambiguous id fallback (exists in both institution and company)
      {
        id: 'rel-ambig',
        from: 'p-a',
        to: 'shared-entity',
        type: 'business',
        description: 'Alice interacted with shared-entity.',
        confidence: 'B',
        basis: 'reported',
        sources: ['src-press']
      },
      // Contextual edge (direction preserved, not symmetric)
      {
        id: 'rel-ctx-cd',
        from: 'p-c',
        to: 'p-d',
        type: 'allegation',
        description: 'Allegation from Carol to Dan.',
        confidence: 'D',
        basis: 'unsubstantiated',
        attributed_to: 'Regional rumor',
        sources: ['src-press']
      }
    ],
    event: [
      baseEvent('ev-1', '2024-01-10', {
        actors: ['p-a'],
        institutions: ['inst-alpha'],
        consequences: ['ev-2']
      }),
      baseEvent('ev-2', '2024-02-10', {
        actors: ['p-b'],
        institutions: ['inst-beta'],
        causes: ['ev-1'] // duplicates ev-1.consequences -> must deduplicate
      })
    ]
  };

  const parsed = engine.parse(raw);
  const parseErrors = parsed.findings.filter((f) => f.severity === 'error');
  assert('synthetic graph dataset parses cleanly', parseErrors.length === 0, JSON.stringify(parseErrors));

  const resolved = engine.resolve(parsed.records);
  const graph = engine.graph(resolved);

  // Structural edges & canonical keys
  const holdsEdge = graph.edges.find((e) => e.edgeId === 'position:pos-a-alpha');
  assert(
    'position emits holder -> role edge with relation holds',
    holdsEdge?.from === 'person:p-a' &&
      holdsEdge?.to === 'role:role-alpha-head' &&
      holdsEdge?.relationType === 'holds' &&
      holdsEdge?.edgeKind === 'position',
    JSON.stringify(holdsEdge)
  );
  const ofRoleEdge = graph.edges.find((e) => e.edgeId === 'role:role-alpha-head:of_role');
  assert(
    'role emits role -> institution edge with relation of_role',
    ofRoleEdge?.from === 'role:role-alpha-head' &&
      ofRoleEdge?.to === 'institution:inst-alpha' &&
      ofRoleEdge?.relationType === 'of_role' &&
      ofRoleEdge?.edgeKind === 'role',
    JSON.stringify(ofRoleEdge)
  );
  const actorEdge = graph.edges.find((e) => e.edgeId === 'event:ev-1:actor_in:p-a');
  const instEdge = graph.edges.find((e) => e.edgeId === 'event:ev-1:institution_in:inst-alpha');
  const causeEdges = graph.edges.filter((e) => e.relationType === 'causes');
  assert(
    'event emits actor_in, institution_in, and deduplicated causes edges',
    actorEdge?.from === 'person:p-a' &&
      actorEdge?.to === 'event:ev-1' &&
      instEdge?.from === 'institution:inst-alpha' &&
      instEdge?.to === 'event:ev-1' &&
      causeEdges.length === 1 &&
      causeEdges[0]?.from === 'event:ev-1' &&
      causeEdges[0]?.to === 'event:ev-2',
    JSON.stringify({ actorEdge, instEdge, causeEdges })
  );

  // Ambiguous bare id fallback vs unique canonical resolution
  const ambigEdge = graph.edges.find((e) => e.edgeId === 'relationship:rel-ambig');
  assert(
    'ambiguous reference falls back to bare id while unique reference uses kind:id',
    ambigEdge?.from === 'person:p-a' && ambigEdge?.to === 'shared-entity',
    JSON.stringify(ambigEdge)
  );
  assert(
    'resolveKey resolves unique bare id to kind:id and preserves ambiguous bare id',
    graph.resolveKey('p-a') === 'person:p-a' && graph.resolveKey('shared-entity') === 'shared-entity'
  );

  // Symmetric vs directed vs contextual
  const danOut = graph.neighbors('p-d', { direction: 'out', relationTypes: ['political-alliance'] });
  const danIn = graph.neighbors('p-d', { direction: 'in', relationTypes: ['political-alliance'] });
  const danBoth = graph.neighbors('p-d', { direction: 'both', relationTypes: ['political-alliance'] });
  assert(
    'symmetric relationship traverses in both out and in without duplicates in both',
    danOut.neighbors.map((n) => n.node.key).join(',') === 'person:p-a,person:p-b' &&
      danIn.neighbors.map((n) => n.node.key).join(',') === 'person:p-a,person:p-b' &&
      danBoth.neighbors.map((n) => n.node.key).join(',') === 'person:p-a,person:p-b',
    JSON.stringify({
      out: danOut.neighbors.map((n) => n.node.key),
      in: danIn.neighbors.map((n) => n.node.key),
      both: danBoth.neighbors.map((n) => n.node.key)
    })
  );

  const bobOutAppt = graph.neighbors('p-b', { direction: 'out', relationTypes: ['appointment'] });
  const bobInAppt = graph.neighbors('p-b', { direction: 'in', relationTypes: ['appointment'] });
  assert(
    'directed appointment edge respects direction',
    bobOutAppt.neighbors.map((n) => n.node.key).join(',') === 'person:p-c' &&
      bobInAppt.neighbors.map((n) => n.node.key).join(',') === 'person:p-a',
    JSON.stringify({ out: bobOutAppt.neighbors, in: bobInAppt.neighbors })
  );

  const danOutCtx = graph.neighbors('p-d', { direction: 'out', relationTypes: ['allegation'] });
  const carolOutCtx = graph.neighbors('p-c', { direction: 'out', relationTypes: ['allegation'] });
  assert(
    'contextual allegation edge keeps its direction',
    danOutCtx.neighbors.length === 0 && carolOutCtx.neighbors.map((n) => n.node.key).join(',') === 'person:p-d',
    JSON.stringify({ danOutCtx, carolOutCtx })
  );

  // Multi-hop paths and cycle safety
  const abPaths = graph.paths('p-a', 'p-c', {
    maxHops: 3,
    relationTypes: ['appointment', 'political-alliance']
  });
  assert(
    'paths finds shortest multi-hop paths and handles cycles safely',
    abPaths.paths.length >= 2 &&
      abPaths.paths[0]?.hops === 2 &&
      abPaths.paths[0]?.nodes.map((n) => n.key).join(',') === 'person:p-a,person:p-b,person:p-c' &&
      abPaths.paths.every((p) => new Set(p.nodes.map((n) => n.key)).size === p.nodes.length),
    JSON.stringify(abPaths.paths.map((p) => ({ hops: p.hops, nodes: p.nodes.map((n) => n.key) })))
  );

  const selfPath = graph.paths('p-a', 'p-a');
  assert(
    'paths returns a 0-hop path when fromKey equals toKey',
    selfPath.paths.length === 1 &&
      selfPath.paths[0]?.hops === 0 &&
      selfPath.paths[0]?.nodes[0]?.key === 'person:p-a'
  );

  const zeroHopMiss = graph.paths('p-a', 'p-b', { maxHops: 0 });
  assert('paths with maxHops 0 returns no path for distinct nodes', zeroHopMiss.paths.length === 0);

  const symReversePath = graph.paths('p-d', 'p-a', { relationTypes: ['political-alliance'] });
  assert(
    'paths traverses symmetric edges in reverse',
    symReversePath.paths.length === 1 &&
      symReversePath.paths[0]?.edges[0]?.edgeId === 'relationship:rel-sym-ad'
  );

  // Cycle safety stress: p-a -> p-b -> p-c -> p-a with maxHops: 5
  const cyclePaths = graph.paths('p-a', 'p-d', {
    maxHops: 5,
    relationTypes: ['appointment', 'political-alliance', 'allegation']
  });
  assert(
    'paths with cycles terminates cleanly with simple paths only',
    cyclePaths.paths.length > 0 &&
      cyclePaths.paths[0]?.hops === 1 &&
      cyclePaths.paths.every((p) => new Set(p.nodes.map((n) => n.key)).size === p.nodes.length)
  );

  // Temporal filtering: certainly vs possibly on fuzzy start `2022`
  const posPossiblyMid2022 = graph.neighbors('p-a', {
    relationTypes: ['holds'],
    asOf: '2022-06-01',
    activeMode: 'possibly'
  });
  const posCertainlyMid2022 = graph.neighbors('p-a', {
    relationTypes: ['holds'],
    asOf: '2022-06-01',
    activeMode: 'certainly'
  });
  const posCertainly2023 = graph.neighbors('p-a', {
    relationTypes: ['holds'],
    asOf: '2023-06-01',
    activeMode: 'certainly'
  });
  const posAfterEnd = graph.neighbors('p-a', {
    relationTypes: ['holds'],
    asOf: '2025-12-01',
    activeMode: 'possibly'
  });
  assert(
    'asOf distinguishes possiblyActive from certainlyActive on fuzzy interval',
    posPossiblyMid2022.neighbors.length === 1 &&
      posCertainlyMid2022.neighbors.length === 0 &&
      posCertainly2023.neighbors.length === 1 &&
      posAfterEnd.neighbors.length === 0,
    JSON.stringify({
      possibly2022: posPossiblyMid2022.neighbors.length,
      certainly2022: posCertainlyMid2022.neighbors.length,
      certainly2023: posCertainly2023.neighbors.length,
      afterEnd: posAfterEnd.neighbors.length
    })
  );

  // Undated edges pass asOf filtering
  const undatedRole = graph.neighbors('role:role-alpha-head', {
    relationTypes: ['of_role'],
    asOf: '2010-01-01',
    activeMode: 'certainly'
  });
  assert('undated edge passes asOf temporal filter', undatedRole.neighbors.length === 1);

  // Epistemic filtering: basisFloor ladder
  const floorDoc = graph.neighbors('p-a', { basisFloor: 'documented' });
  const floorRep = graph.neighbors('p-a', { basisFloor: 'reported' });
  const floorInf = graph.neighbors('p-a', { basisFloor: 'inferred' });
  const floorUns = graph.neighbors('p-a', { basisFloor: 'unsubstantiated' });
  assert(
    'basisFloor filters along documented > reported > inferred > unsubstantiated ladder',
    floorDoc.neighbors.every((n) => n.edge.basis === 'documented') &&
      floorRep.neighbors.every((n) => n.edge.basis === 'documented' || n.edge.basis === 'reported') &&
      floorInf.neighbors.every((n) => n.edge.basis !== 'unsubstantiated' && n.edge.basis !== null) &&
      floorDoc.total < floorRep.total &&
      floorRep.total < floorInf.total &&
      floorInf.total < floorUns.total,
    JSON.stringify({
      doc: floorDoc.total,
      rep: floorRep.total,
      inf: floorInf.total,
      uns: floorUns.total
    })
  );

  // Null-basis structural edges excluded when basisFloor is requested
  const roleWithFloor = graph.neighbors('role:role-alpha-head', {
    relationTypes: ['of_role'],
    basisFloor: 'unsubstantiated'
  });
  assert('null-basis edge is excluded when basisFloor is set', roleWithFloor.total === 0);

  // Optional provenance edges (cites & disputes)
  const withoutProv = graph.neighbors('position:pos-a-alpha');
  const withProv = graph.neighbors('position:pos-a-alpha', { includeProvenance: true });
  assert(
    'includeProvenance defaults to false and adds cites and disputes edges when true',
    withoutProv.neighbors.length === 0 &&
      withProv.neighbors.some((n) => n.edge.relationType === 'cites' && n.node.key === 'source:src-primary') &&
      withProv.neighbors.some((n) => n.edge.relationType === 'disputes' && n.node.key === 'source:src-dispute'),
    JSON.stringify({ without: withoutProv.neighbors.length, with: withProv.neighbors.map((n) => n.edge.edgeId) })
  );

  // Subgraph extraction and caps
  const sub1 = graph.subgraph(['p-a'], { hops: 1, maxNodes: 3, maxEdges: 2 });
  assert(
    'subgraph enforces maxNodes and maxEdges hard caps and sets truncated',
    sub1.truncated === true && sub1.nodes.length <= 3 && sub1.edges.length <= 2,
    JSON.stringify({ truncated: sub1.truncated, nodes: sub1.nodes.length, edges: sub1.edges.length })
  );
  const subFull = graph.subgraph(['p-a'], { hops: 2 });
  const subNodeKeys = new Set(subFull.nodes.map((n) => n.key));
  assert(
    'untruncated subgraph includes both endpoints for every returned edge',
    subFull.truncated === false &&
      subFull.edges.every((e) => subNodeKeys.has(e.from) && subNodeKeys.has(e.to)),
    JSON.stringify({ nodes: subFull.nodes.length, edges: subFull.edges.length })
  );
  const isolatedSub = graph.subgraph(['p-isolated'], { hops: 2 });
  assert(
    'subgraph keeps isolated seed node',
    isolatedSub.nodes.length === 1 &&
      isolatedSub.nodes[0]?.key === 'person:p-isolated' &&
      isolatedSub.edges.length === 0
  );

  // Invalid asOf throws cleanly
  let badDateThrew = false;
  try {
    graph.neighbors('p-a', { asOf: 'not-a-date' });
  } catch {
    badDateThrew = true;
  }
  assert('invalid asOf token throws an error', badDateThrew);

  // Hard cap clamping
  const clampedNeighbors = graph.neighbors('p-a', { limit: 9999 });
  const clampedPaths = graph.paths('p-a', 'p-c', { maxHops: 99, maxPaths: 999 });
  const clampedSub = graph.subgraph(['p-a'], { hops: 99, maxNodes: 9999, maxEdges: 9999 });
  assert(
    'hard maximum caps clamp caller-supplied bounds',
    clampedNeighbors.limit === GRAPH_DEFAULTS.neighborsMaxLimit &&
      clampedPaths.maxHops === GRAPH_DEFAULTS.pathsMaxHopsCap &&
      clampedPaths.maxPaths === GRAPH_DEFAULTS.pathsMaxPathsCap &&
      clampedSub.hops === GRAPH_DEFAULTS.subgraphMaxHopsCap &&
      clampedSub.maxNodes === GRAPH_DEFAULTS.subgraphMaxNodesCap &&
      clampedSub.maxEdges === GRAPH_DEFAULTS.subgraphMaxEdgesCap
  );

  // Deterministic ordering invariant to input record order
  const reversedRaw: RawDataset = Object.fromEntries(
    Object.entries(raw)
      .reverse()
      .map(([kind, list]) => [kind, [...list].reverse()])
  );
  const reversedResolved = engine.resolve(engine.parse(reversedRaw).records);
  const reversedGraph = engine.graph(reversedResolved);
  assert(
    'graph neighbors, paths, and subgraph are byte-identical under reversed input order',
    JSON.stringify(graph.neighbors('p-a', { includeProvenance: true })) ===
      JSON.stringify(reversedGraph.neighbors('p-a', { includeProvenance: true })) &&
      JSON.stringify(graph.paths('p-a', 'p-c', { maxHops: 4 })) ===
        JSON.stringify(reversedGraph.paths('p-a', 'p-c', { maxHops: 4 })) &&
      JSON.stringify(graph.subgraph(['p-a'], { hops: 2, includeProvenance: true })) ===
        JSON.stringify(reversedGraph.subgraph(['p-a'], { hops: 2, includeProvenance: true }))
  );

  // Truncation on neighbors limit
  const limNeighbors = graph.neighbors('p-a', { limit: 2 });
  assert(
    'neighbors sets truncated when total exceeds limit',
    limNeighbors.truncated === true && limNeighbors.neighbors.length === 2 && limNeighbors.total > 2
  );

  // 2. End-to-end check on examples/ruritania
  const loaded = await loadDeployment(EXAMPLE);
  const rParsed = loaded.engine.parse(loaded.raw, loaded.register);
  const rResolved = loaded.engine.resolve(rParsed.records, loaded.register);
  const rGraph = loaded.engine.graph(rResolved);
  const rPaths = rGraph.paths('person:iren-voss', 'event:ev-cabinet-reshuffle-2024', {
    maxHops: 3
  });
  assert(
    'ruritania graph connects iren-voss to ev-cabinet-reshuffle-2024 via event causal edge',
    rPaths.paths.some(
      (p) =>
        p.hops === 2 &&
        p.edges[0]?.relationType === 'actor_in' &&
        p.edges[1]?.relationType === 'causes'
    ),
    JSON.stringify(rPaths.paths.map((p) => p.edges.map((e) => e.relationType)))
  );
  const rSub = rGraph.subgraph(['person:elena-varn'], { hops: 2 });
  assert(
    'ruritania subgraph returns compact handles and reaches ministry-infrastructure',
    rSub.nodes.some((n) => n.key === 'institution:ministry-infrastructure') &&
      rSub.nodes.every((n) => Object.keys(n).sort().join(',') === 'id,key,kind,label')
  );
}

main()
  .then(() => {
    console.log(`\n  ${passes} passed, ${failures} failed`);
    if (failures > 0) process.exit(1);
  })
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
