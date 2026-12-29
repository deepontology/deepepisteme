/**
 * atlas/graph.ts: stateless, bounded, time-aware, and basis-aware multi-hop
 * graph view over a resolved dataset.
 *
 * Builds an immutable adjacency index from structural records (relationships,
 * positions, roles, events) plus optional provenance links (cited sources and
 * dispute sources). Every traversal primitive is cycle-safe, deterministically
 * ordered, and bounded by hard default and maximum caps.
 *
 * Zero module-level mutable state and zero runtime dependencies.
 */

import type { BasisValue, ConfidenceValue } from '../kernel/basis.ts';
import type { ParsedRecords } from '../kernel/rules.ts';
import type { ResolvedInterval, Time } from '../kernel/time.ts';
import type { EdgeDirectionKind } from './vocabulary.ts';

export type GraphEdgeKind = 'relationship' | 'position' | 'role' | 'event' | 'provenance';
export type GraphEdgeDirection = EdgeDirectionKind;
export type GraphTraversalDirection = 'out' | 'in' | 'both';
export type GraphActiveMode = 'certainly' | 'possibly';

export const GRAPH_DEFAULTS = Object.freeze({
  neighborsLimit: 50,
  neighborsMaxLimit: 200,
  pathsMaxHops: 3,
  pathsMaxHopsCap: 5,
  pathsMaxPaths: 10,
  pathsMaxPathsCap: 50,
  pathsMaxExpansions: 10_000,
  subgraphHops: 2,
  subgraphMaxHopsCap: 4,
  subgraphMaxNodes: 100,
  subgraphMaxNodesCap: 500,
  subgraphMaxEdges: 250,
  subgraphMaxEdgesCap: 1000
});

const BASIS_RANK: Readonly<Record<BasisValue, number>> = Object.freeze({
  documented: 3,
  reported: 2,
  inferred: 1,
  unsubstantiated: 0
});

const LABEL_FIELDS: readonly string[] = [
  'name_en',
  'title_en',
  'legal_name_en',
  'name',
  'title',
  'label',
  'id'
];

export interface GraphNode {
  readonly key: string;
  readonly kind: string;
  readonly id: string;
  readonly label: string;
}

export interface GraphEdge {
  readonly edgeId: string;
  readonly edgeKind: GraphEdgeKind;
  readonly relationType: string;
  readonly from: string;
  readonly to: string;
  readonly direction: GraphEdgeDirection;
  readonly basis: BasisValue | null;
  readonly confidence: ConfidenceValue | null;
  readonly interval: ResolvedInterval | null;
  readonly sourceIds: readonly string[];
}

export interface GraphFilterOptions {
  readonly relationTypes?: readonly string[];
  readonly asOf?: string;
  readonly activeMode?: GraphActiveMode;
  readonly basisFloor?: BasisValue;
  readonly includeProvenance?: boolean;
}

export interface GraphNeighborsOptions extends GraphFilterOptions {
  readonly direction?: GraphTraversalDirection;
  readonly limit?: number;
}

export interface GraphNeighborEntry {
  readonly node: GraphNode;
  readonly edge: GraphEdge;
  readonly traversal: 'out' | 'in';
}

export interface GraphNeighborsResult {
  readonly origin: GraphNode;
  readonly direction: GraphTraversalDirection;
  readonly limit: number;
  readonly total: number;
  readonly truncated: boolean;
  readonly neighbors: readonly GraphNeighborEntry[];
}

export interface GraphPathsOptions extends GraphFilterOptions {
  readonly maxHops?: number;
  readonly maxPaths?: number;
}

export interface GraphPath {
  readonly hops: number;
  readonly nodes: readonly GraphNode[];
  readonly edges: readonly GraphEdge[];
}

export interface GraphPathsResult {
  readonly from: GraphNode;
  readonly to: GraphNode;
  readonly maxHops: number;
  readonly maxPaths: number;
  readonly truncated: boolean;
  readonly paths: readonly GraphPath[];
}

export interface GraphSubgraphOptions extends GraphFilterOptions {
  readonly hops?: number;
  readonly maxNodes?: number;
  readonly maxEdges?: number;
}

export interface GraphSubgraphResult {
  readonly seeds: readonly GraphNode[];
  readonly hops: number;
  readonly maxNodes: number;
  readonly maxEdges: number;
  readonly truncated: boolean;
  readonly nodes: readonly GraphNode[];
  readonly edges: readonly GraphEdge[];
}

export interface GraphView {
  readonly nodes: ReadonlyMap<string, GraphNode>;
  readonly edges: readonly GraphEdge[];
  resolveKey(keyOrId: string): string;
  node(keyOrId: string): GraphNode;
  neighbors(nodeKey: string, opts?: GraphNeighborsOptions): GraphNeighborsResult;
  paths(fromKey: string, toKey: string, opts?: GraphPathsOptions): GraphPathsResult;
  subgraph(seedKeys: readonly string[], opts?: GraphSubgraphOptions): GraphSubgraphResult;
}

export interface GraphBuildInput {
  readonly records: ParsedRecords;
  readonly intervals: ReadonlyMap<string, ResolvedInterval>;
  readonly basis: ReadonlyMap<string, BasisValue>;
  readonly time: Time;
  readonly edgeDirection?: Readonly<Record<string, EdgeDirectionKind>>;
}

interface AdjacencyEntry {
  readonly edge: GraphEdge;
  readonly neighborKey: string;
  readonly traversal: 'out' | 'in';
}

interface CompiledFilter {
  readonly relationTypes: ReadonlySet<string> | null;
  readonly asOfMs: number | null;
  readonly activeMode: GraphActiveMode;
  readonly minBasisRank: number | null;
  readonly includeProvenance: boolean;
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback;
  const truncated = Math.trunc(value);
  if (!Number.isFinite(truncated)) return fallback;
  return Math.max(min, Math.min(max, truncated));
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item === 'string' && item.length > 0 && !seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  out.sort(compareText);
  return out;
}

function labelOf(record: Record<string, unknown>, id: string): string {
  for (const field of LABEL_FIELDS) {
    const val = record[field];
    if (typeof val === 'string' && val.length > 0) return val;
  }
  return id;
}

function confidenceOf(record: Record<string, unknown>): ConfidenceValue | null {
  const c = record.confidence;
  if (c === 'A' || c === 'B' || c === 'C' || c === 'D') return c;
  return null;
}

function basisOf(
  key: string,
  record: Record<string, unknown>,
  basisMap: ReadonlyMap<string, BasisValue>
): BasisValue | null {
  const derived = basisMap.get(key);
  if (derived !== undefined) return derived;
  const authored = record.basis;
  if (
    authored === 'documented' ||
    authored === 'reported' ||
    authored === 'inferred' ||
    authored === 'unsubstantiated'
  ) {
    return authored;
  }
  return null;
}

function compileFilter(time: Time, opts: GraphFilterOptions | undefined): CompiledFilter {
  const relationTypes =
    opts?.relationTypes !== undefined ? new Set(opts.relationTypes) : null;
  const activeMode: GraphActiveMode = opts?.activeMode ?? 'possibly';
  const asOfMs = opts?.asOf !== undefined ? time.parseDateEdge(opts.asOf).earliest : null;
  const minBasisRank = opts?.basisFloor !== undefined ? BASIS_RANK[opts.basisFloor] : null;
  const includeProvenance = opts?.includeProvenance === true;
  return { relationTypes, asOfMs, activeMode, minBasisRank, includeProvenance };
}

function edgeMatchesFilter(edge: GraphEdge, filter: CompiledFilter, time: Time): boolean {
  if (!filter.includeProvenance && edge.edgeKind === 'provenance') return false;
  if (filter.relationTypes !== null && !filter.relationTypes.has(edge.relationType)) return false;
  if (filter.minBasisRank !== null) {
    if (edge.basis === null || BASIS_RANK[edge.basis] < filter.minBasisRank) return false;
  }
  if (filter.asOfMs !== null && edge.interval !== null) {
    const active =
      filter.activeMode === 'certainly'
        ? time.certainlyActive(edge.interval, filter.asOfMs)
        : time.possiblyActive(edge.interval, filter.asOfMs);
    if (!active) return false;
  }
  return true;
}

function sortRecordsById(records: readonly { id: string }[] | undefined): Array<Record<string, unknown>> {
  if (!records || records.length === 0) return [];
  return [...(records as unknown as Array<Record<string, unknown>>)].sort((a, b) =>
    compareText(typeof a.id === 'string' ? a.id : '', typeof b.id === 'string' ? b.id : '')
  );
}

export function createGraphView(input: GraphBuildInput): GraphView {
  const { records, intervals, basis, time, edgeDirection } = input;

  // 1. Index all nodes by canonical `kind:id` key and map bare ids to candidate keys.
  const nodes = new Map<string, GraphNode>();
  const idToKeys = new Map<string, string[]>();

  const kindsSorted = Object.keys(records).sort(compareText);
  for (const kind of kindsSorted) {
    for (const record of sortRecordsById(records[kind])) {
      const id = typeof record.id === 'string' ? record.id : '';
      if (!id) continue;
      const key = `${kind}:${id}`;
      if (!nodes.has(key)) {
        nodes.set(key, Object.freeze({ key, kind, id, label: labelOf(record, id) }));
        const bucket = idToKeys.get(id);
        if (bucket) bucket.push(key);
        else idToKeys.set(id, [key]);
      }
    }
  }

  for (const bucket of idToKeys.values()) {
    bucket.sort(compareText);
  }

  function resolveKey(ref: string, preferredKinds?: readonly string[]): string {
    if (ref.includes(':') && nodes.has(ref)) return ref;
    if (preferredKinds) {
      for (const kind of preferredKinds) {
        const candidate = `${kind}:${ref}`;
        if (nodes.has(candidate)) return candidate;
      }
    }
    const matches = idToKeys.get(ref);
    if (matches && matches.length === 1) return matches[0]!;
    return ref;
  }

  function nodeHandle(keyOrId: string): GraphNode {
    const resolved = resolveKey(keyOrId);
    const known = nodes.get(resolved);
    if (known) return known;
    const colon = resolved.indexOf(':');
    if (colon > 0 && colon < resolved.length - 1) {
      const kind = resolved.slice(0, colon);
      const id = resolved.slice(colon + 1);
      return Object.freeze({ key: resolved, kind, id, label: id });
    }
    return Object.freeze({ key: resolved, kind: 'unknown', id: resolved, label: resolved });
  }

  // 2. Collect edges deterministically, deduplicating by edgeId.
  const edgeList: GraphEdge[] = [];
  const seenEdgeIds = new Set<string>();
  const outAdj = new Map<string, AdjacencyEntry[]>();
  const inAdj = new Map<string, AdjacencyEntry[]>();

  function pushAdj(map: Map<string, AdjacencyEntry[]>, key: string, entry: AdjacencyEntry): void {
    const existing = map.get(key);
    if (existing) existing.push(entry);
    else map.set(key, [entry]);
  }

  function addEdge(edge: GraphEdge): void {
    if (seenEdgeIds.has(edge.edgeId)) return;
    seenEdgeIds.add(edge.edgeId);
    const frozen = Object.freeze({
      ...edge,
      sourceIds: Object.freeze([...edge.sourceIds])
    });
    edgeList.push(frozen);

    pushAdj(outAdj, frozen.from, { edge: frozen, neighborKey: frozen.to, traversal: 'out' });
    pushAdj(inAdj, frozen.to, { edge: frozen, neighborKey: frozen.from, traversal: 'in' });

    if (frozen.direction === 'symmetric' && frozen.from !== frozen.to) {
      pushAdj(outAdj, frozen.to, { edge: frozen, neighborKey: frozen.from, traversal: 'out' });
      pushAdj(inAdj, frozen.from, { edge: frozen, neighborKey: frozen.to, traversal: 'in' });
    }
  }

  // 2a. Relationships
  for (const rel of sortRecordsById(records.relationship)) {
    const id = typeof rel.id === 'string' ? rel.id : '';
    const fromId = typeof rel.from === 'string' ? rel.from : '';
    const toId = typeof rel.to === 'string' ? rel.to : '';
    const relType = typeof rel.type === 'string' ? rel.type : '';
    if (!id || !fromId || !toId || !relType) continue;
    const key = `relationship:${id}`;
    const direction: GraphEdgeDirection = edgeDirection?.[relType] ?? 'directed';
    addEdge({
      edgeId: `relationship:${id}`,
      edgeKind: 'relationship',
      relationType: relType,
      from: resolveKey(fromId),
      to: resolveKey(toId),
      direction,
      basis: basisOf(key, rel, basis),
      confidence: confidenceOf(rel),
      interval: intervals.get(key) ?? null,
      sourceIds: stringList(rel.sources)
    });
  }

  // 2b. Positions (holder -> role, relation 'holds')
  for (const pos of sortRecordsById(records.position)) {
    const id = typeof pos.id === 'string' ? pos.id : '';
    const holderId = typeof pos.holder === 'string' ? pos.holder : '';
    const roleId = typeof pos.role === 'string' ? pos.role : '';
    if (!id || !holderId || !roleId) continue;
    const key = `position:${id}`;
    addEdge({
      edgeId: `position:${id}`,
      edgeKind: 'position',
      relationType: 'holds',
      from: resolveKey(holderId, ['person', 'institution', 'company']),
      to: resolveKey(roleId, ['role']),
      direction: 'directed',
      basis: basisOf(key, pos, basis),
      confidence: confidenceOf(pos),
      interval: intervals.get(key) ?? null,
      sourceIds: stringList(pos.sources)
    });
  }

  // 2c. Roles (role -> institution, relation 'of_role')
  for (const role of sortRecordsById(records.role)) {
    const id = typeof role.id === 'string' ? role.id : '';
    const institutionId = typeof role.institution === 'string' ? role.institution : '';
    if (!id || !institutionId) continue;
    const key = `role:${id}`;
    addEdge({
      edgeId: `role:${id}:of_role`,
      edgeKind: 'role',
      relationType: 'of_role',
      from: resolveKey(id, ['role']),
      to: resolveKey(institutionId, ['institution', 'company']),
      direction: 'directed',
      basis: basisOf(key, role, basis),
      confidence: confidenceOf(role),
      interval: intervals.get(key) ?? null,
      sourceIds: stringList(role.sources)
    });
  }

  // 2d. Events (actor_in, institution_in, causes)
  const eventRecords = sortRecordsById(records.event);
  for (const ev of eventRecords) {
    const id = typeof ev.id === 'string' ? ev.id : '';
    if (!id) continue;
    const key = `event:${id}`;
    const evKey = resolveKey(id, ['event']);
    const evBasis = basisOf(key, ev, basis);
    const evConfidence = confidenceOf(ev);
    const evInterval = intervals.get(key) ?? null;
    const evSources = stringList(ev.sources);

    for (const actorId of stringList(ev.actors)) {
      addEdge({
        edgeId: `event:${id}:actor_in:${actorId}`,
        edgeKind: 'event',
        relationType: 'actor_in',
        from: resolveKey(actorId, ['person', 'institution', 'company']),
        to: evKey,
        direction: 'directed',
        basis: evBasis,
        confidence: evConfidence,
        interval: evInterval,
        sourceIds: evSources
      });
    }

    for (const instId of stringList(ev.institutions)) {
      addEdge({
        edgeId: `event:${id}:institution_in:${instId}`,
        edgeKind: 'event',
        relationType: 'institution_in',
        from: resolveKey(instId, ['institution', 'company']),
        to: evKey,
        direction: 'directed',
        basis: evBasis,
        confidence: evConfidence,
        interval: evInterval,
        sourceIds: evSources
      });
    }

    for (const consequenceId of stringList(ev.consequences)) {
      addEdge({
        edgeId: `event:${id}:causes:${consequenceId}`,
        edgeKind: 'event',
        relationType: 'causes',
        from: evKey,
        to: resolveKey(consequenceId, ['event']),
        direction: 'directed',
        basis: evBasis,
        confidence: evConfidence,
        interval: evInterval,
        sourceIds: evSources
      });
    }

    for (const causeId of stringList(ev.causes)) {
      addEdge({
        edgeId: `event:${causeId}:causes:${id}`,
        edgeKind: 'event',
        relationType: 'causes',
        from: resolveKey(causeId, ['event']),
        to: evKey,
        direction: 'directed',
        basis: evBasis,
        confidence: evConfidence,
        interval: evInterval,
        sourceIds: evSources
      });
    }
  }

  // 2e. Provenance edges (record -> source 'cites', record -> dispute.source 'disputes')
  for (const kind of kindsSorted) {
    if (kind === 'source') continue;
    for (const record of sortRecordsById(records[kind])) {
      const id = typeof record.id === 'string' ? record.id : '';
      if (!id) continue;
      const recKey = `${kind}:${id}`;
      const recBasis = basisOf(recKey, record, basis);
      const recConfidence = confidenceOf(record);
      const recInterval = intervals.get(recKey) ?? null;

      for (const sourceId of stringList(record.sources)) {
        addEdge({
          edgeId: `provenance:${recKey}:cites:${sourceId}`,
          edgeKind: 'provenance',
          relationType: 'cites',
          from: recKey,
          to: resolveKey(sourceId, ['source']),
          direction: 'directed',
          basis: recBasis,
          confidence: recConfidence,
          interval: recInterval,
          sourceIds: [sourceId]
        });
      }

      if (Array.isArray(record.disputes)) {
        const disputeSources = new Set<string>();
        for (const dispute of record.disputes) {
          if (dispute && typeof dispute === 'object') {
            const src = (dispute as { source?: unknown }).source;
            if (typeof src === 'string' && src.length > 0) disputeSources.add(src);
          }
        }
        for (const sourceId of [...disputeSources].sort(compareText)) {
          addEdge({
            edgeId: `provenance:${recKey}:disputes:${sourceId}`,
            edgeKind: 'provenance',
            relationType: 'disputes',
            from: recKey,
            to: resolveKey(sourceId, ['source']),
            direction: 'directed',
            basis: recBasis,
            confidence: recConfidence,
            interval: recInterval,
            sourceIds: [sourceId]
          });
        }
      }
    }
  }

  // 3. Sort edge list and every adjacency bucket deterministically.
  edgeList.sort((a, b) => compareText(a.edgeId, b.edgeId));
  const sortAdj = (list: AdjacencyEntry[]): void => {
    list.sort(
      (a, b) =>
        compareText(a.neighborKey, b.neighborKey) || compareText(a.edge.edgeId, b.edge.edgeId)
    );
  };
  for (const list of outAdj.values()) sortAdj(list);
  for (const list of inAdj.values()) sortAdj(list);

  function incidentEntries(
    nodeKey: string,
    direction: GraphTraversalDirection,
    filter: CompiledFilter
  ): AdjacencyEntry[] {
    const out: AdjacencyEntry[] = [];
    const seen = new Set<string>();
    const collect = (list: AdjacencyEntry[] | undefined): void => {
      if (!list) return;
      for (const entry of list) {
        if (seen.has(entry.edge.edgeId)) continue;
        if (!edgeMatchesFilter(entry.edge, filter, time)) continue;
        seen.add(entry.edge.edgeId);
        out.push(entry);
      }
    };
    if (direction === 'out' || direction === 'both') collect(outAdj.get(nodeKey));
    if (direction === 'in' || direction === 'both') collect(inAdj.get(nodeKey));
    out.sort(
      (a, b) =>
        compareText(a.neighborKey, b.neighborKey) || compareText(a.edge.edgeId, b.edge.edgeId)
    );
    return out;
  }

  function neighbors(nodeKey: string, opts?: GraphNeighborsOptions): GraphNeighborsResult {
    const direction: GraphTraversalDirection = opts?.direction ?? 'both';
    const limit = clampInt(opts?.limit, GRAPH_DEFAULTS.neighborsLimit, 1, GRAPH_DEFAULTS.neighborsMaxLimit);
    const filter = compileFilter(time, opts);
    const originKey = resolveKey(nodeKey);
    const entries = incidentEntries(originKey, direction, filter);
    const total = entries.length;
    const sliced = entries.slice(0, limit);
    return {
      origin: nodeHandle(originKey),
      direction,
      limit,
      total,
      truncated: total > limit,
      neighbors: sliced.map((entry) => ({
        node: nodeHandle(entry.neighborKey),
        edge: entry.edge,
        traversal: entry.traversal
      }))
    };
  }

  function paths(fromKey: string, toKey: string, opts?: GraphPathsOptions): GraphPathsResult {
    const maxHops = clampInt(opts?.maxHops, GRAPH_DEFAULTS.pathsMaxHops, 0, GRAPH_DEFAULTS.pathsMaxHopsCap);
    const maxPaths = clampInt(opts?.maxPaths, GRAPH_DEFAULTS.pathsMaxPaths, 1, GRAPH_DEFAULTS.pathsMaxPathsCap);
    const filter = compileFilter(time, opts);
    const startKey = resolveKey(fromKey);
    const targetKey = resolveKey(toKey);

    if (startKey === targetKey) {
      return {
        from: nodeHandle(startKey),
        to: nodeHandle(targetKey),
        maxHops,
        maxPaths,
        truncated: false,
        paths: [{ hops: 0, nodes: [nodeHandle(startKey)], edges: [] }]
      };
    }

    interface QueueState {
      readonly current: string;
      readonly visited: readonly string[];
      readonly edges: readonly GraphEdge[];
    }

    const found: GraphPath[] = [];
    let truncated = false;
    let expansions = 0;

    const queue: QueueState[] = [{ current: startKey, visited: [startKey], edges: [] }];
    let head = 0;

    while (head < queue.length) {
      const state = queue[head++]!;
      if (state.edges.length >= maxHops) continue;
      if (expansions >= GRAPH_DEFAULTS.pathsMaxExpansions) {
        truncated = true;
        break;
      }
      expansions++;

      const outgoing = incidentEntries(state.current, 'out', filter);
      for (const entry of outgoing) {
        if (state.visited.includes(entry.neighborKey)) continue;
        const nextVisited = [...state.visited, entry.neighborKey];
        const nextEdges = [...state.edges, entry.edge];

        if (entry.neighborKey === targetKey) {
          if (found.length < maxPaths) {
            found.push({
              hops: nextEdges.length,
              nodes: nextVisited.map((k) => nodeHandle(k)),
              edges: nextEdges
            });
          } else {
            truncated = true;
            break;
          }
          continue;
        }

        if (nextEdges.length < maxHops) {
          queue.push({ current: entry.neighborKey, visited: nextVisited, edges: nextEdges });
        }
      }
      if (truncated) break;
    }

    found.sort((a, b) => {
      if (a.hops !== b.hops) return a.hops - b.hops;
      const nodesA = a.nodes.map((n) => n.key).join('\0');
      const nodesB = b.nodes.map((n) => n.key).join('\0');
      const nodeCmp = compareText(nodesA, nodesB);
      if (nodeCmp !== 0) return nodeCmp;
      return compareText(
        a.edges.map((e) => e.edgeId).join('\0'),
        b.edges.map((e) => e.edgeId).join('\0')
      );
    });

    return {
      from: nodeHandle(startKey),
      to: nodeHandle(targetKey),
      maxHops,
      maxPaths,
      truncated,
      paths: found
    };
  }

  function subgraph(seedKeys: readonly string[], opts?: GraphSubgraphOptions): GraphSubgraphResult {
    const hops = clampInt(opts?.hops, GRAPH_DEFAULTS.subgraphHops, 0, GRAPH_DEFAULTS.subgraphMaxHopsCap);
    const maxNodes = clampInt(
      opts?.maxNodes,
      GRAPH_DEFAULTS.subgraphMaxNodes,
      1,
      GRAPH_DEFAULTS.subgraphMaxNodesCap
    );
    const maxEdges = clampInt(
      opts?.maxEdges,
      GRAPH_DEFAULTS.subgraphMaxEdges,
      0,
      GRAPH_DEFAULTS.subgraphMaxEdgesCap
    );
    const filter = compileFilter(time, opts);

    const resolvedSeeds = [...new Set(seedKeys.map((k) => resolveKey(k)))].sort(compareText);
    const includedNodes = new Set<string>();
    const includedEdges = new Map<string, GraphEdge>();
    let truncated = false;

    const initialFrontier: string[] = [];
    for (const seed of resolvedSeeds) {
      if (includedNodes.size >= maxNodes) {
        truncated = true;
        break;
      }
      includedNodes.add(seed);
      initialFrontier.push(seed);
    }

    let frontier = initialFrontier;
    for (let depth = 0; depth < hops && frontier.length > 0; depth++) {
      const nextFrontierSet = new Set<string>();
      for (const current of frontier) {
        const incident = incidentEntries(current, 'both', filter);
        for (const entry of incident) {
          const edge = entry.edge;
          const neighborKey = entry.neighborKey;
          if (includedEdges.has(edge.edgeId)) continue;

          if (includedNodes.has(neighborKey)) {
            if (includedEdges.size < maxEdges) {
              includedEdges.set(edge.edgeId, edge);
            } else {
              truncated = true;
            }
          } else {
            if (includedNodes.size < maxNodes && includedEdges.size < maxEdges) {
              includedNodes.add(neighborKey);
              includedEdges.set(edge.edgeId, edge);
              nextFrontierSet.add(neighborKey);
            } else {
              truncated = true;
            }
          }
        }
      }
      frontier = [...nextFrontierSet].sort(compareText);
    }

    const sortedNodes = [...includedNodes].sort(compareText).map((k) => nodeHandle(k));
    const sortedEdges = [...includedEdges.values()].sort((a, b) => compareText(a.edgeId, b.edgeId));

    return {
      seeds: resolvedSeeds.map((k) => nodeHandle(k)),
      hops,
      maxNodes,
      maxEdges,
      truncated,
      nodes: sortedNodes,
      edges: sortedEdges
    };
  }

  return Object.freeze({
    nodes,
    edges: Object.freeze(edgeList),
    resolveKey: (keyOrId: string) => resolveKey(keyOrId),
    node: nodeHandle,
    neighbors,
    paths,
    subgraph
  });
}
