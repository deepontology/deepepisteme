/**
 * interop/jsonld.ts: Schema.org + W3C PROV-O JSON-LD export.
 *
 * Every record becomes a node in one @graph with a stable IRI, a Schema.org
 * type, provenance links back to its cited sources, epistemic confidence and
 * basis annotations under the de: namespace, and its dates as Schema.org date
 * properties. The context maps Schema.org and PROV-O by URI so a consumer
 * needs no loader.
 */

import { isEntityKind } from '../atlas/rules/referential-integrity.ts';
import type { ParsedDataset, ResolvedDataset } from '../engine.ts';

type DatasetInput = ResolvedDataset | ParsedDataset;
type RecordRow = Record<string, unknown>;

export const JSONLD_CONTEXT: Readonly<Record<string, string>> = Object.freeze({
  '@vocab': 'https://schema.org/',
  schema: 'https://schema.org/',
  prov: 'http://www.w3.org/ns/prov#',
  de: 'https://deepepisteme.org/ns#',
  xsd: 'http://www.w3.org/2001/XMLSchema#'
});

export const SCHEMA_TYPES: Readonly<Record<string, string>> = Object.freeze({
  source: 'schema:CreativeWork',
  person: 'schema:Person',
  institution: 'schema:Organization',
  company: 'schema:Corporation',
  position: 'schema:Role',
  relationship: 'de:Relationship',
  contract: 'de:Contract',
  event: 'schema:Event',
  era: 'de:Era',
  agreement: 'schema:CreativeWork',
  'world-claim': 'schema:Claim',
  licence: 'schema:CreativeWork',
  vacancy: 'schema:JobPosting',
  declaration: 'schema:CreativeWork',
  education: 'schema:EducationalOccupationalCredential',
  place: 'schema:Place',
  role: 'schema:Role',
  question: 'schema:Question',
  hypothesis: 'schema:Claim',
  verification: 'prov:Activity',
  'group-layer': 'prov:Collection'
});

function recordsOf(dataset: DatasetInput): Record<string, readonly RecordRow[]> {
  const maybe = dataset as unknown as {
    records?: unknown;
    intervals?: unknown;
  };
  if (maybe && typeof maybe === 'object' && 'records' in maybe && 'intervals' in maybe) {
    if (maybe.records && typeof maybe.records === 'object' && !Array.isArray(maybe.records)) {
      return maybe.records as Record<string, readonly RecordRow[]>;
    }
  }
  return dataset as unknown as Record<string, readonly RecordRow[]>;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function stringList(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value
      .map((entry) => (typeof entry === 'string' ? entry.trim() : ''))
      .filter((entry) => entry.length > 0);
  }
  const single = asString(value);
  return single ? [single] : [];
}

function derivedBasis(record: RecordRow): string | undefined {
  if (typeof record.basis === 'string' && record.basis) return record.basis;
  const confidence = asString(record.confidence);
  if (!confidence) return undefined;
  const verification = asString(record.verification) ?? 'unflagged';
  if (confidence === 'A') return 'documented';
  if (confidence === 'D') return 'unsubstantiated';
  if (confidence === 'C' && verification === 'needs-primary-source') return 'inferred';
  return 'reported';
}

function encodeSegment(value: string): string {
  return encodeURIComponent(value).replace(/%2F/gi, '/');
}

function nodeIri(kind: string, id: string, base: string): string {
  return `${base}/${encodeSegment(kind)}/${encodeSegment(id)}`;
}

/**
 * Map each entity id that resolves to exactly one exported entity node to that
 * node's IRI. Duplicate ids across or within entity kinds stay ambiguous.
 */
function entityNodeIndex(
  records: Record<string, readonly RecordRow[]>,
  base: string
): ReadonlyMap<string, string | null> {
  const index = new Map<string, string | null>();
  for (const [kind, list] of Object.entries(records)) {
    if (!isEntityKind(kind)) continue;
    for (const record of list) {
      const id = asString(record.id);
      if (id) index.set(id, index.has(id) ? null : nodeIri(kind, id, base));
    }
  }
  return index;
}

function nodeFor(
  kind: string,
  record: RecordRow,
  base: string,
  urlBySource: ReadonlyMap<string, string>,
  fallbackId: string,
  entityIndex: ReadonlyMap<string, string | null>
): Record<string, unknown> {
  const id = asString(record.id) ?? asString(record.layer) ?? fallbackId;
  const node: Record<string, unknown> = {
    '@id': nodeIri(kind, id, base),
    '@type': SCHEMA_TYPES[kind] ?? 'prov:Entity',
    'de:id': id,
    'de:kind': kind
  };

  const nameCandidates = [
    record.name_en,
    record.title_en,
    record.legal_name_en,
    record.label_en,
    record.title,
    record.name
  ];
  for (const candidate of nameCandidates) {
    const name = asString(candidate);
    if (name) {
      node['schema:name'] = name;
      break;
    }
  }

  const descriptionCandidates = [
    record.summary,
    record.description,
    record.thesis,
    record.statement,
    record.tagline
  ];
  for (const candidate of descriptionCandidates) {
    const description = asString(candidate);
    if (description) {
      node['schema:description'] = description;
      break;
    }
  }

  const aliases = stringList(record.aliases);
  if (aliases.length > 0) node['schema:alternateName'] = aliases.length === 1 ? aliases[0] : aliases;

  const url = asString(record.url);
  if (url) node['schema:url'] = url;

  const sources = stringList(record.sources);
  if (sources.length > 0) {
    const links = sources.map((sourceId) => {
      const sourceUrl = urlBySource.get(sourceId);
      return {
        '@id': `${base}/source/${encodeSegment(sourceId)}`,
        ...(sourceUrl ? { 'schema:url': sourceUrl } : {})
      };
    });
    node['prov:wasDerivedFrom'] = links;
  } else if (kind === 'source' && url) {
    node['prov:wasDerivedFrom'] = { '@id': url };
  }

  if (typeof record.confidence === 'string') node['de:confidence'] = record.confidence;
  const basis = derivedBasis(record);
  if (basis) node['de:basis'] = basis;
  if (typeof record.verification === 'string') node['de:verification'] = record.verification;
  if (typeof record.attributed_to === 'string') node['de:attributedTo'] = record.attributed_to;
  if (typeof record.reasoning === 'string') node['de:reasoning'] = record.reasoning;
  if (typeof record.falsifiable_by === 'string') node['de:falsifiableBy'] = record.falsifiable_by;
  const notes = stringList(record.notes);
  if (notes.length > 0) node['de:notes'] = notes;

  if (kind === 'relationship') {
    if (typeof record.from === 'string') {
      node['de:from'] = record.from;
      const fromIri = entityIndex.get(record.from);
      if (fromIri) node['de:fromEntity'] = { '@id': fromIri };
    }
    if (typeof record.to === 'string') {
      node['de:to'] = record.to;
      const toIri = entityIndex.get(record.to);
      if (toIri) node['de:toEntity'] = { '@id': toIri };
    }
    if (typeof record.type === 'string') node['de:type'] = record.type;
  }

  const date = asString(record.date);
  if (date) {
    node['de:date'] = date;
    if (kind === 'source' || kind === 'declaration') node['schema:datePublished'] = date;
    if (kind === 'event' || kind === 'era' || kind === 'vacancy' || kind === 'education') {
      node['schema:startDate'] = date;
    }
    if (kind === 'verification') node['schema:dateCreated'] = date;
  }
  const start = asString(record.start) ?? asString(record.signed);
  if (start && !('schema:startDate' in node)) node['schema:startDate'] = start;
  const end = asString(record.end);
  if (end && !('schema:endDate' in node)) node['schema:endDate'] = end;
  const birth = asString(record.birth);
  if (birth) node['schema:birthDate'] = birth;
  const death = asString(record.death);
  if (death) node['schema:deathDate'] = death;
  const founded = asString(record.founded);
  if (founded) node['schema:foundingDate'] = founded;
  if (record.registration && typeof record.registration === 'object' && !Array.isArray(record.registration)) {
    const registrationDate = asString((record.registration as RecordRow).date);
    if (registrationDate) node['schema:dateCreated'] = registrationDate;
  }
  if (record.active && typeof record.active === 'object' && !Array.isArray(record.active)) {
    const active = record.active as RecordRow;
    const activeStart = asString(active.start);
    const activeEnd = asString(active.end);
    if (activeStart && !('schema:startDate' in node)) node['schema:startDate'] = activeStart;
    if (activeEnd && activeEnd !== 'ongoing' && !('schema:endDate' in node)) node['schema:endDate'] = activeEnd;
  }
  if (record.procurement && typeof record.procurement === 'object' && !Array.isArray(record.procurement)) {
    const advertised = asString((record.procurement as RecordRow).advertised);
    if (advertised) node['de:advertisedDate'] = advertised;
  }

  return node;
}

/**
 * Export every record in a dataset as JSON-LD with an inline context mapping
 * Schema.org and PROV-O, one graph node per record keyed by @id.
 */
export function exportJsonLd(
  dataset: DatasetInput,
  options: { baseUrl?: string; datasetName?: string } = {}
): Record<string, unknown> {
  const records = recordsOf(dataset);
  const base = (asString(options.baseUrl) ?? 'https://deepepisteme.example').replace(/\/+$/, '');
  const urlBySource = new Map<string, string>();
  for (const source of records.source ?? []) {
    const id = asString(source.id);
    const url = asString(source.url);
    if (id && url) urlBySource.set(id, url);
  }
  const entityIndex = entityNodeIndex(records, base);

  const graph: Record<string, unknown>[] = [];
  for (const [kind, list] of Object.entries(records)) {
    list.forEach((record, index) => {
      graph.push(nodeFor(kind, record, base, urlBySource, `${kind}-${index + 1}`, entityIndex));
    });
  }

  const document: Record<string, unknown> = {
    '@context': { ...JSONLD_CONTEXT },
    '@graph': graph
  };
  const datasetName = asString(options.datasetName);
  if (datasetName) {
    document['schema:name'] = datasetName;
    document['@id'] = `${base}/dataset`;
  }
  return document;
}
