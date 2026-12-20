/**
 * site/indices.ts: the six analytical Rankings indices, pure, zero imports.
 *
 * Authority, proximity, survival, brokerage, reach and influence are
 * computed straight from a resolved dataset (kind keys holding record
 * arrays, with derived basis and interval attached where the build
 * provided them). Weighted counts discount weak-basis records; the
 * composite normalises each index by its column maximum to 0..100
 * before applying user weights, so moving any slider reorders rows.
 */

export const INDEX_KEYS = ['authority', 'proximity', 'survival', 'brokerage', 'reach', 'influence'] as const;

export type IndexKey = (typeof INDEX_KEYS)[number];

export type IndexWeights = Record<IndexKey, number>;

export const DEFAULT_INDEX_WEIGHTS: Readonly<IndexWeights> = {
  authority: 1,
  proximity: 1,
  survival: 1,
  brokerage: 1,
  reach: 1,
  influence: 1
};

export const DEFAULT_BASIS_WEIGHTS: Readonly<Record<string, number>> = {
  documented: 1,
  reported: 0.65,
  inferred: 0.35,
  unsubstantiated: 0.1
};

export interface ContributingRecordCounts {
  positionsHeld: number;
  positionsHoused: number;
  rolesHoused: number;
  relationships: number;
  events: number;
  contracts: number;
  agreements: number;
  total: number;
}

export interface EntityScore {
  id: string;
  kind: string;
  title: string;
  layers: string[];
  basis: string;
  authority: number;
  proximity: number;
  survival: number;
  brokerage: number;
  reach: number;
  influence: number;
  composite: number;
  counts: ContributingRecordCounts;
}

type Rec = Record<string, unknown>;

const DEFAULT_ENTITY_KINDS: readonly string[] = ['person', 'institution', 'company'];

const PLURALS: Readonly<Record<string, string>> = {
  person: 'people',
  institution: 'institutions',
  company: 'companies',
  position: 'positions',
  relationship: 'relationships',
  event: 'events',
  contract: 'contracts',
  agreement: 'agreements',
  role: 'roles'
};

const TITLE_FIELDS: readonly string[] = [
  'name_en',
  'title_en',
  'legal_name_en',
  'name',
  'title',
  'label',
  'id'
];

function isRecord(value: unknown): value is Rec {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/** Records under a kind key, accepting the plural key as a fallback. */
function collectList(dataset: Record<string, unknown>, kind: string): Rec[] {
  const keys = [kind, PLURALS[kind] ?? `${kind}s`];
  for (const key of keys) {
    const list = dataset[key];
    if (Array.isArray(list)) return list.filter(isRecord);
  }
  return [];
}

/** Distinct string ids named by any of the given fields of a record. */
function refsFrom(rec: Rec, fields: readonly string[]): string[] {
  const out: string[] = [];
  for (const field of fields) {
    const value = rec[field];
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (trimmed.length > 0 && !out.includes(trimmed)) out.push(trimmed);
    } else if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === 'string') {
          const trimmed = item.trim();
          if (trimmed.length > 0 && !out.includes(trimmed)) out.push(trimmed);
        } else if (isRecord(item)) {
          const nested = asString(item.id);
          if (nested !== undefined && !out.includes(nested)) out.push(nested);
        }
      }
    }
  }
  return out;
}

/** Analytical layers of a record: a layers list, else a singular layer. */
function layersOf(rec: Rec): string[] {
  const out: string[] = [];
  const push = (value: unknown): void => {
    if (typeof value === 'string' && value.trim().length > 0 && !out.includes(value)) {
      out.push(value);
    }
  };
  if (Array.isArray(rec.layers)) {
    for (const layer of rec.layers) push(layer);
  }
  push(rec.layer);
  if (Array.isArray(rec.analytical_layers)) {
    for (const layer of rec.analytical_layers) push(layer);
  }
  return out;
}

function titleOf(rec: Rec, id: string): string {
  for (const field of TITLE_FIELDS) {
    const value = asString(rec[field]);
    if (value !== undefined) return value;
  }
  return id;
}

function dateMs(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value < 100000 ? Date.UTC(value, 0, 1) : value;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.length === 0 || trimmed === 'ongoing' || trimmed === 'present' || trimmed === 'null') {
      return undefined;
    }
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

/** Every epoch-ms date a record carries, resolved interval first. */
function collectDates(rec: Rec): number[] {
  const out: number[] = [];
  const push = (value: unknown): void => {
    const ms = dateMs(value);
    if (ms !== undefined) out.push(ms);
  };
  if (isRecord(rec.interval)) {
    const interval = rec.interval;
    push(interval.startEarliest);
    push(interval.startLatest);
    push(interval.endEarliest);
    push(interval.endLatest);
    push(interval.lastObserved);
    push(interval.start);
    push(interval.end);
    if (isRecord(interval.raw)) {
      push(interval.raw.start);
      push(interval.raw.end);
    }
  }
  push(rec.start);
  push(rec.end);
  push(rec.date);
  push(rec.signed);
  push(rec.in_force);
  push(rec.inForce);
  if (isRecord(rec.active)) {
    push(rec.active.start);
    push(rec.active.end);
  }
  return out;
}

interface Accumulator {
  heldPositions: Rec[];
  housedPositions: Rec[];
  housedRoles: Rec[];
  relationships: Rec[];
  events: Rec[];
  contracts: Rec[];
  agreements: Rec[];
  counterparties: Set<string>;
  dates: number[];
}

function newAccumulator(): Accumulator {
  return {
    heldPositions: [],
    housedPositions: [],
    housedRoles: [],
    relationships: [],
    events: [],
    contracts: [],
    agreements: [],
    counterparties: new Set<string>(),
    dates: []
  };
}

/**
 * Compute the six raw indices (and a default-weighted composite) for
 * every entity of the given kinds in a resolved dataset.
 *
 * authority: basis-weighted positions held; for non-person entities
 * (such as an institution or company), positions held plus roles housed
 * (falling back to housed positions when the dataset carries no role
 * records for it).
 * proximity: basis-weighted direct relationships touching the entity.
 * survival: years from the earliest to the latest date on touching
 * positions, events and relationships, rounded to one decimal.
 * brokerage: distinct layers across the entity and its counterparties.
 * reach: distinct connected entity ids across positions, relationships
 * and events.
 * influence: basis-weighted total over touching positions,
 * relationships, events, contracts and agreements.
 */
export function computeEntityIndices(
  dataset: Record<string, unknown>,
  opts?: { kinds?: readonly string[]; basisWeights?: Readonly<Record<string, number>> }
): EntityScore[] {
  const kinds = opts?.kinds !== undefined && opts.kinds.length > 0 ? [...opts.kinds] : [...DEFAULT_ENTITY_KINDS];
  const basisWeights: Record<string, number> = {
    ...DEFAULT_BASIS_WEIGHTS,
    ...(opts?.basisWeights ?? {})
  };
  const weightOf = (rec: Rec): number => {
    const basis = asString(rec.basis);
    if (basis === undefined) return 1;
    const weight = basisWeights[basis];
    return typeof weight === 'number' && Number.isFinite(weight) ? weight : 1;
  };
  const sumWeights = (recs: readonly Rec[]): number =>
    recs.reduce((total, rec) => total + weightOf(rec), 0);

  const entities = new Map<string, { kind: string; rec: Rec }>();
  for (const kind of kinds) {
    for (const rec of collectList(dataset, kind)) {
      const id = asString(rec.id);
      if (id !== undefined && !entities.has(id)) entities.set(id, { kind, rec });
    }
  }

  // Layers by id, merged across every entity-like list, so a counterparty
  // outside the scored kinds still contributes its layers to brokerage.
  const layerById = new Map<string, string[]>();
  const layerKinds = new Set<string>([...DEFAULT_ENTITY_KINDS, ...kinds]);
  for (const kind of layerKinds) {
    for (const rec of collectList(dataset, kind)) {
      const id = asString(rec.id);
      if (id === undefined) continue;
      const merged = layerById.get(id) ?? [];
      for (const layer of layersOf(rec)) {
        if (!merged.includes(layer)) merged.push(layer);
      }
      layerById.set(id, merged);
    }
  }

  const roleById = new Map<string, Rec>();
  for (const rec of collectList(dataset, 'role')) {
    const id = asString(rec.id);
    if (id !== undefined && !roleById.has(id)) roleById.set(id, rec);
  }

  const accs = new Map<string, Accumulator>();
  for (const id of entities.keys()) accs.set(id, newAccumulator());
  const accOf = (id: string): Accumulator | undefined => accs.get(id);
  const link = (fromId: string, toId: string): void => {
    if (fromId === toId) return;
    accOf(fromId)?.counterparties.add(toId);
  };

  for (const pos of collectList(dataset, 'position')) {
    const holder = asString(pos.holder) ?? asString(pos.entity) ?? asString(pos.person);
    const roleId = asString(pos.role);
    const roleRec = roleId !== undefined ? roleById.get(roleId) : undefined;
    const institution =
      asString(pos.institution) ?? (roleRec !== undefined ? asString(roleRec.institution) : undefined);
    const dates = collectDates(pos);
    if (holder !== undefined) {
      const acc = accOf(holder);
      if (acc !== undefined) {
        acc.heldPositions.push(pos);
        acc.dates.push(...dates);
        if (institution !== undefined) link(holder, institution);
      }
    }
    if (institution !== undefined) {
      const acc = accOf(institution);
      if (acc !== undefined) {
        if (holder !== institution) acc.housedPositions.push(pos);
        acc.dates.push(...dates);
        if (holder !== undefined) link(institution, holder);
      }
    }
  }

  for (const role of collectList(dataset, 'role')) {
    const institution = asString(role.institution);
    if (institution !== undefined) accOf(institution)?.housedRoles.push(role);
  }

  for (const rel of collectList(dataset, 'relationship')) {
    const endpoints = refsFrom(rel, ['from', 'to', 'actors', 'participants']);
    const dates = collectDates(rel);
    for (const id of endpoints) {
      const acc = accOf(id);
      if (acc === undefined) continue;
      acc.relationships.push(rel);
      acc.dates.push(...dates);
      for (const other of endpoints) link(id, other);
    }
  }

  for (const event of collectList(dataset, 'event')) {
    const involved = refsFrom(event, ['actors', 'institutions', 'participants', 'attendees', 'entities']);
    const dates = collectDates(event);
    for (const id of involved) {
      const acc = accOf(id);
      if (acc === undefined) continue;
      acc.events.push(event);
      acc.dates.push(...dates);
      for (const other of involved) link(id, other);
    }
  }

  for (const contract of collectList(dataset, 'contract')) {
    const involved = refsFrom(contract, ['institution', 'winner', 'holder', 'company', 'parties', 'entity', 'actors']);
    for (const id of involved) accOf(id)?.contracts.push(contract);
  }

  for (const agreement of collectList(dataset, 'agreement')) {
    const involved = refsFrom(agreement, ['parties', 'institution', 'institutions', 'entity', 'actors']);
    for (const id of involved) accOf(id)?.agreements.push(agreement);
  }

  const yearMs = 365.25 * 86_400_000;
  const rows: Omit<EntityScore, 'composite'>[] = [];
  for (const [id, entity] of entities) {
    const acc = accOf(id) ?? newAccumulator();
    const housedWeight =
      acc.housedRoles.length > 0 ? sumWeights(acc.housedRoles) : sumWeights(acc.housedPositions);
    const authority =
      entity.kind === 'person'
        ? sumWeights(acc.heldPositions)
        : sumWeights(acc.heldPositions) + housedWeight;
    const proximity = sumWeights(acc.relationships);
    const influence =
      sumWeights(acc.heldPositions) +
      sumWeights(acc.housedPositions) +
      proximity +
      sumWeights(acc.events) +
      sumWeights(acc.contracts) +
      sumWeights(acc.agreements);
    let survival = 0;
    if (acc.dates.length > 0) {
      const span = Math.max(...acc.dates) - Math.min(...acc.dates);
      survival = Math.round((span / yearMs) * 10) / 10;
    }
    const layerSet = new Set<string>(layersOf(entity.rec));
    for (const counterparty of acc.counterparties) {
      for (const layer of layerById.get(counterparty) ?? []) layerSet.add(layer);
    }
    const counts: ContributingRecordCounts = {
      positionsHeld: acc.heldPositions.length,
      positionsHoused: acc.housedPositions.length,
      rolesHoused: acc.housedRoles.length,
      relationships: acc.relationships.length,
      events: acc.events.length,
      contracts: acc.contracts.length,
      agreements: acc.agreements.length,
      total:
        acc.heldPositions.length +
        acc.housedPositions.length +
        acc.housedRoles.length +
        acc.relationships.length +
        acc.events.length +
        acc.contracts.length +
        acc.agreements.length
    };
    rows.push({
      id,
      kind: entity.kind,
      title: titleOf(entity.rec, id),
      layers: layersOf(entity.rec),
      basis: asString(entity.rec.basis) ?? '',
      authority: round2(authority),
      proximity: round2(proximity),
      survival,
      brokerage: layerSet.size,
      reach: acc.counterparties.size,
      influence: round2(influence),
      counts
    });
  }

  const maxByKey = maxByIndexKey(rows);
  return rows.map((row) => ({
    ...row,
    composite: compositeScore(row, DEFAULT_INDEX_WEIGHTS, maxByKey)
  }));
}

function maxByIndexKey(rows: readonly Omit<EntityScore, 'composite' | 'counts'>[]): Record<IndexKey, number> {
  const max: Record<IndexKey, number> = {
    authority: 0,
    proximity: 0,
    survival: 0,
    brokerage: 0,
    reach: 0,
    influence: 0
  };
  for (const row of rows) {
    for (const key of INDEX_KEYS) {
      if (row[key] > max[key]) max[key] = row[key];
    }
  }
  return max;
}

/**
 * Composite 0..100: each index normalised by its column maximum, then a
 * weighted average over the six normalised scores. A zero maximum
 * normalises to 0, and all-zero weights score 0, so reweighting any
 * slider genuinely moves the ranking.
 */
export function compositeScore(
  score: Omit<EntityScore, 'composite' | 'counts'>,
  weights: Readonly<IndexWeights>,
  maxByKey: Readonly<Record<IndexKey, number>>
): number {
  let totalWeight = 0;
  let weighted = 0;
  for (const key of INDEX_KEYS) {
    const rawWeight = weights[key];
    const weight = typeof rawWeight === 'number' && Number.isFinite(rawWeight) ? rawWeight : 0;
    totalWeight += weight;
    const max = maxByKey[key];
    const normalised =
      typeof max === 'number' && max > 0
        ? Math.max(0, Math.min(100, (score[key] / max) * 100))
        : 0;
    weighted += weight * normalised;
  }
  if (totalWeight <= 0) return 0;
  return round2(weighted / totalWeight);
}

/**
 * Rank scores descending. With sortBy 'composite' (the default) each row
 * is rescored under the given weights against the column maxima of the
 * input, and the returned copies carry that composite. Sorting by a
 * single index still recomputes the composite under the same weights.
 * Ties break on composite, then on id, for a stable order. The input
 * array and its rows are never mutated.
 */
export function rankEntities(
  scores: readonly EntityScore[],
  weights?: Readonly<IndexWeights>,
  sortBy?: IndexKey | 'composite'
): EntityScore[] {
  const resolvedWeights = weights ?? DEFAULT_INDEX_WEIGHTS;
  const maxByKey = maxByIndexKey(scores);
  const key: IndexKey | 'composite' = sortBy ?? 'composite';
  const rescored = scores.map((score) => ({
    ...score,
    counts: { ...score.counts },
    composite: compositeScore(score, resolvedWeights, maxByKey)
  }));
  rescored.sort((a, b) => {
    const byKey = b[key] - a[key];
    if (byKey !== 0) return byKey;
    if (b.composite !== a.composite) return b.composite - a.composite;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  return rescored;
}
