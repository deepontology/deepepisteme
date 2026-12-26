/**
 * interop/ftm.ts: FollowTheMoney (OCCRP Aleph / OpenSanctions) NDJSON.
 *
 * Export maps DeepEpisteme record kinds onto FtM schemas and carries the
 * epistemic metadata in notes, sourceUrl and the entity datasets list rather
 * than inventing properties a schema does not know. Import reads FtM entities
 * into candidate records for data/contrib/, always with verification
 * "unflagged" so an external extract is never promoted to verified.
 */

import type { ParsedDataset, ResolvedDataset } from '../engine.ts';

type DatasetInput = ResolvedDataset | ParsedDataset;
type RecordRow = Record<string, unknown>;

interface FtmEntity {
  id: string;
  schema: string;
  properties: Record<string, string[]>;
  caption?: string;
  datasets?: string[];
}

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

function firstString(value: unknown): string | undefined {
  return stringList(value)[0];
}

function slugify(value: string): string {
  return value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-');
}

function cleanDate(value: unknown): string | undefined {
  const token = asString(value);
  if (!token) return undefined;
  if (token === '?' || token === 'ongoing') return undefined;
  const stripped = token.replace(/^(?:~|<=|>=)/, '');
  return /^\d{4}(?:-\d{2}(?:-\d{2})?)?$/.test(stripped) ? stripped : undefined;
}

function pushProp(props: Record<string, string[]>, key: string, value: unknown): void {
  const text = asString(value);
  if (!text) return;
  if (!props[key]) props[key] = [];
  props[key].push(text);
}

function pushList(props: Record<string, string[]>, key: string, values: unknown): void {
  for (const value of stringList(values)) pushProp(props, key, value);
}

function provenanceNote(kind: string, record: RecordRow, extra: readonly unknown[] = []): string {
  const parts: string[] = [];
  for (const entry of extra) {
    const text = asString(entry);
    if (text) parts.push(text);
  }
  const bits: string[] = [`deepepisteme:${kind}/${asString(record.id) ?? 'unknown'}`];
  if (typeof record.confidence === 'string') bits.push(`confidence=${record.confidence}`);
  if (typeof record.verification === 'string') bits.push(`verification=${record.verification}`);
  if (typeof record.basis === 'string') bits.push(`basis=${record.basis}`);
  const sources = stringList(record.sources);
  if (sources.length > 0) bits.push(`sources=${sources.join(',')}`);
  if (typeof record.attributed_to === 'string') bits.push(`attributed_to=${record.attributed_to}`);
  parts.push(bits.join(' '));
  return parts.join(' | ');
}

function sourceUrlMap(records: Record<string, readonly RecordRow[]>): Map<string, string> {
  const map = new Map<string, string>();
  for (const source of records.source ?? []) {
    const id = asString(source.id);
    const url = asString(source.url);
    if (id && url) map.set(id, url);
  }
  return map;
}

function roleMap(records: Record<string, readonly RecordRow[]>): Map<string, RecordRow> {
  const map = new Map<string, RecordRow>();
  for (const role of records.role ?? []) {
    const id = asString(role.id);
    if (id) map.set(id, role);
  }
  return map;
}

function addSourceUrls(
  props: Record<string, string[]>,
  record: RecordRow,
  urls: ReadonlyMap<string, string>
): void {
  for (const sourceId of stringList(record.sources)) {
    const url = urls.get(sourceId);
    if (url) pushProp(props, 'sourceUrl', url);
  }
}

function combineNotes(record: RecordRow): unknown[] {
  const extras: unknown[] = [];
  for (const key of ['summary', 'tagline', 'description', 'thesis', 'statement', 'note', 'excerpt']) {
    if (record[key] !== undefined) extras.push(record[key]);
  }
  for (const note of stringList(record.notes)) extras.push(note);
  return extras;
}

/**
 * Export mapped DeepEpisteme records as FollowTheMoney NDJSON, one entity per
 * line. Properties are arrays as FtM expects; provenance lives in notes and
 * sourceUrl so no schema-specific fields are violated.
 */
export function exportFollowTheMoney(
  dataset: DatasetInput,
  options: { datasetName?: string } = {}
): string {
  const records = recordsOf(dataset);
  const urls = sourceUrlMap(records);
  const roles = roleMap(records);
  const lines: string[] = [];
  const datasetName = asString(options.datasetName);

  const emit = (
    kind: string,
    record: RecordRow,
    schema: string,
    properties: Record<string, string[]>,
    caption?: string
  ): void => {
    const rawId = asString(record.id) ?? 'unknown';
    const entity: FtmEntity = {
      id: `${kind}-${slugify(rawId) || rawId}`,
      schema,
      properties
    };
    const captionText = asString(caption);
    if (captionText) entity.caption = captionText;
    if (datasetName) entity.datasets = [datasetName];
    lines.push(JSON.stringify(entity));
  };

  for (const record of records.person ?? []) {
    const props: Record<string, string[]> = {};
    pushProp(props, 'name', record.name_en ?? record.name ?? record.id);
    const personAliases = stringList(record.aliases);
    if (personAliases.length > 0) props.alias = personAliases;
    pushProp(props, 'birthDate', cleanDate(record.birth));
    pushProp(props, 'deathDate', cleanDate(record.death));
    pushProp(props, 'notes', provenanceNote('person', record, combineNotes(record)));
    addSourceUrls(props, record, urls);
    emit('person', record, 'Person', props, asString(record.tagline) ?? asString(record.name_en));
  }

  for (const record of records.institution ?? []) {
    const props: Record<string, string[]> = {};
    pushProp(props, 'name', record.name_en ?? record.name ?? record.id);
    const personAliases = stringList(record.aliases);
    if (personAliases.length > 0) props.alias = personAliases;
    pushProp(props, 'notes', provenanceNote('institution', record, combineNotes(record)));
    pushProp(props, 'incorporationDate', cleanDate(
      record.active && typeof record.active === 'object'
        ? (record.active as RecordRow).start
        : undefined
    ));
    addSourceUrls(props, record, urls);
    emit('institution', record, 'PublicBody', props, asString(record.name_en) ?? asString(record.summary));
  }

  for (const record of records.company ?? []) {
    const props: Record<string, string[]> = {};
    const registration =
      record.registration && typeof record.registration === 'object'
        ? (record.registration as RecordRow)
        : undefined;
    pushProp(props, 'name', record.legal_name_en ?? record.name_en ?? record.id);
    const jurisdiction =
      asString(record.jurisdiction) ??
      asString(record.country) ??
      slugify(datasetName ?? '') ??
      'unknown';
    pushProp(props, 'jurisdiction', jurisdiction || 'unknown');
    pushProp(props, 'incorporationDate', cleanDate(registration?.date ?? record.founded));
    pushProp(props, 'legalForm', record.legal_form);
    pushProp(props, 'registrationNumber', registration?.number);
    pushProp(props, 'notes', provenanceNote('company', record, combineNotes(record)));
    addSourceUrls(props, record, urls);
    emit('company', record, 'Company', props, asString(record.legal_name_en));
  }

  for (const record of records.position ?? []) {
    const props: Record<string, string[]> = {};
    const roleId = asString(record.role);
    const roleRecord = roleId ? roles.get(roleId) : undefined;
    const organization =
      asString(roleRecord?.institution) ?? asString(record.organization) ?? roleId;
    const roleLabel =
      asString(roleRecord?.title_en) ?? asString(roleRecord?.title) ?? roleId;
    pushProp(props, 'member', record.holder);
    pushProp(props, 'organization', organization);
    pushProp(props, 'role', roleLabel);
    pushProp(props, 'startDate', cleanDate(record.start));
    pushProp(props, 'endDate', cleanDate(record.end));
    pushProp(props, 'notes', provenanceNote('position', record, combineNotes(record)));
    addSourceUrls(props, record, urls);
    emit('position', record, 'Membership', props);
  }

  for (const record of records.relationship ?? []) {
    const props: Record<string, string[]> = {};
    pushProp(props, 'person', record.from);
    pushProp(props, 'associate', record.to);
    pushProp(props, 'relationship', record.type ?? record.subtype);
    pushProp(props, 'startDate', cleanDate(record.start));
    pushProp(props, 'endDate', cleanDate(record.end));
    pushProp(props, 'notes', provenanceNote('relationship', record, combineNotes(record)));
    addSourceUrls(props, record, urls);
    emit('relationship', record, 'Associate', props, asString(record.description));
  }

  for (const record of records.contract ?? []) {
    const props: Record<string, string[]> = {};
    const procurement =
      record.procurement && typeof record.procurement === 'object'
        ? (record.procurement as RecordRow)
        : undefined;
    const award =
      record.award && typeof record.award === 'object' ? (record.award as RecordRow) : undefined;
    pushProp(props, 'title', record.title_en ?? record.title ?? record.id);
    pushProp(props, 'authority', record.institution);
    const awardDate =
      award && (typeof award.year === 'string' || typeof award.year === 'number')
        ? String(award.year)
        : cleanDate(procurement?.advertised) ?? cleanDate(record.start);
    pushProp(props, 'awardDate', awardDate);
    if (award) {
      const value =
        typeof award.value === 'string' || typeof award.value === 'number'
          ? String(award.value)
          : undefined;
      pushProp(props, 'amount', value);
      pushProp(props, 'currency', award.currency);
    }
    pushProp(props, 'contractor', record.winner);
    pushProp(props, 'notes', provenanceNote('contract', record, combineNotes(record)));
    addSourceUrls(props, record, urls);
    emit('contract', record, 'Contract', props, asString(record.title_en));
  }

  for (const record of records.source ?? []) {
    const props: Record<string, string[]> = {};
    pushProp(props, 'title', record.title ?? record.id);
    pushProp(props, 'publisher', record.publisher);
    pushProp(props, 'publishedAt', cleanDate(record.date));
    pushProp(props, 'sourceUrl', record.url);
    const extras: unknown[] = [];
    if (record.tier !== undefined) extras.push(`tier=${String(record.tier)}`);
    if (record.lang !== undefined) extras.push(`lang=${String(record.lang)}`);
    if (record.note !== undefined) extras.push(record.note);
    if (record.excerpt !== undefined) extras.push(record.excerpt);
    for (const note of stringList(record.notes)) extras.push(note);
    pushProp(props, 'notes', provenanceNote('source', record, extras));
    emit('source', record, 'Document', props, asString(record.title));
  }

  return lines.length > 0 ? `${lines.join('\n')}\n` : '';
}

const RELATIONSHIP_TYPES = new Set([
  'institutional',
  'appointment',
  'succession',
  'family',
  'business',
  'party',
  'security',
  'funding',
  'diplomatic',
  'political-alliance',
  'political-conflict',
  'prosecution',
  'reported-influence',
  'allegation',
  'dismissal',
  'ownership',
  'board',
  'shareholder',
  'sponsorship',
  'partnership',
  'franchise',
  'oversight',
  'regulatory-authority',
  'licence',
  'sanction',
  'coalition',
  'endorsement',
  'candidate-campaign',
  'influence',
  'advisory'
]);

function mapRelationshipType(value: string | undefined): string {
  const raw = (value ?? '').toLowerCase().trim();
  if (RELATIONSHIP_TYPES.has(raw)) return raw;
  if (raw.includes('own')) return 'ownership';
  if (raw.includes('board') || raw.includes('director')) return 'board';
  if (raw.includes('share')) return 'shareholder';
  if (raw.includes('fund') || raw.includes('finance')) return 'funding';
  if (raw.includes('sponsor')) return 'sponsorship';
  if (raw.includes('partner')) return 'partnership';
  if (raw.includes('family') || raw.includes('relative')) return 'family';
  if (raw.includes('alleg')) return 'allegation';
  if (raw.includes('influen')) return 'influence';
  return 'business';
}

function ensureMin(value: string | undefined, fallback: string, min: number): string {
  const text = asString(value) ?? fallback;
  if (text.length >= min) return text;
  return text.padEnd(min, 'x');
}

function firstProp(props: Record<string, string[]>, key: string): string | undefined {
  const values = props[key];
  return Array.isArray(values) && values.length > 0 ? asString(values[0]) : undefined;
}

function allProps(props: Record<string, string[]>, key: string): string[] {
  const values = props[key] ?? [];
  return values.map((value) => asString(value)).filter((value): value is string => Boolean(value));
}

function readProperties(entity: RecordRow): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  const raw = entity.properties;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [key, value] of Object.entries(raw as RecordRow)) {
    if (Array.isArray(value)) {
      out[key] = value
        .filter((entry) => entry !== null && entry !== undefined)
        .map((entry) => String(entry));
    } else if (
      typeof value === 'string' ||
      typeof value === 'number' ||
      typeof value === 'boolean'
    ) {
      out[key] = [String(value)];
    }
  }
  return out;
}

function validHttpUrl(value: string | undefined): string | undefined {
  if (!value) return undefined;
  if (!/^https?:\/\//i.test(value)) return undefined;
  try {
    return new URL(value).toString();
  } catch {
    return undefined;
  }
}

/**
 * Import FollowTheMoney NDJSON into candidate records keyed by DeepEpisteme
 * kind (person, institution, company, source, position, relationship,
 * contract). Every claim candidate receives verification "unflagged" and a
 * default source only when the caller names one; nothing is ever marked
 * verified.
 */
export interface FtmImportDefaults {
  layer?: string;
  publicBodyType?: string;
  organizationType?: string;
  companyStatus?: string;
  contractKind?: string;
  sourceLang?: string;
}

export function importFollowTheMoney(
  ndjson: string,
  options: { defaultSourceId?: string; defaults?: FtmImportDefaults } = {}
): Record<string, Record<string, unknown>[]> {
  const out: Record<string, Record<string, unknown>[]> = {};
  const seen = new Map<string, number>();
  const defaultSources =
    typeof options.defaultSourceId === 'string' && options.defaultSourceId
      ? [options.defaultSourceId]
      : [];
  const defaultLayer = options.defaults?.layer ?? 'political';
  const defaultPublicBodyType = options.defaults?.publicBodyType ?? 'government';
  const defaultOrgType = options.defaults?.organizationType ?? 'association';
  const defaultCompanyStatus = options.defaults?.companyStatus ?? 'active';
  const defaultContractKind = options.defaults?.contractKind ?? 'procurement';
  const defaultSourceLang = options.defaults?.sourceLang ?? 'en';

  const add = (kind: string, record: Record<string, unknown>): void => {
    if (!out[kind]) out[kind] = [];
    out[kind].push(record);
  };

  const uniqueId = (kind: string, raw: string): string => {
    const base = slugify(raw) || slugify(kind) || kind;
    const count = seen.get(`${kind}:${base}`) ?? 0;
    seen.set(`${kind}:${base}`, count + 1);
    return count === 0 ? base : `${base}-${count + 1}`;
  };

  const strippedId = (kind: string, entityId: string): string => {
    const prefix = `${kind}-`;
    return entityId.startsWith(prefix) ? entityId.slice(prefix.length) : entityId;
  };

  const lines = ndjson.split(/\r?\n/);
  lines.forEach((line, lineIndex) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    const entity = parsed as RecordRow;
    const schema = asString(entity.schema);
    if (!schema) return;
    const props = readProperties(entity);
    const rawId = asString(entity.id) ?? `${schema}-${lineIndex + 1}`;
    const name = firstProp(props, 'name') ?? firstProp(props, 'title') ?? rawId;
    const notes = firstProp(props, 'notes') ?? firstProp(props, 'note') ?? firstProp(props, 'description');
    const aliases = allProps(props, 'alias');

    if (schema === 'Person') {
      const id = uniqueId('person', strippedId('person', rawId));
      const record: Record<string, unknown> = {
        id,
        name_en: ensureMin(name, id, 2),
        layers: [defaultLayer],
        aliases: aliases.filter((alias) => alias !== name),
        confidence: 'B',
        verification: 'unflagged',
        sources: [...defaultSources],
        notes: notes ? [notes] : []
      };
      const birth = cleanDate(firstProp(props, 'birthDate'));
      const death = cleanDate(firstProp(props, 'deathDate'));
      if (birth) record.birth = birth;
      if (death) record.death = death;
      if (notes && notes.length >= 2) record.summary = notes;
      add('person', record);
      return;
    }

    if (schema === 'PublicBody' || schema === 'Organization') {
      const id = uniqueId('institution', strippedId('institution', rawId));
      const record: Record<string, unknown> = {
        id,
        name_en: ensureMin(name, id, 2),
        type: schema === 'PublicBody' ? defaultPublicBodyType : defaultOrgType,
        layer: defaultLayer,
        parent: null,
        active: {},
        order: 100,
        aliases,
        notes: notes ? [notes] : [],
        confidence: 'B',
        verification: 'unflagged',
        sources: [...defaultSources]
      };
      if (notes && notes.length >= 1) record.summary = notes;
      add('institution', record);
      return;
    }

    if (schema === 'Company') {
      const id = uniqueId('company', strippedId('company', rawId));
      const noteParts: string[] = [];
      if (notes) noteParts.push(notes);
      const jurisdiction = firstProp(props, 'jurisdiction');
      if (jurisdiction) noteParts.push(`jurisdiction: ${jurisdiction}`);
      const registrationNumber = firstProp(props, 'registrationNumber');
      if (registrationNumber) noteParts.push(`registration: ${registrationNumber}`);
      const record: Record<string, unknown> = {
        id,
        legal_name_en: ensureMin(name, id, 2),
        status: defaultCompanyStatus,
        state_owned: false,
        activities: [],
        notes: noteParts,
        confidence: 'B',
        verification: 'unflagged',
        sources: [...defaultSources]
      };
      const legalForm = firstProp(props, 'legalForm');
      if (legalForm) record.legal_form = legalForm;
      const founded = cleanDate(firstProp(props, 'incorporationDate'));
      if (founded) record.founded = founded;
      add('company', record);
      return;
    }

    if (schema === 'Document') {
      const id = uniqueId('source', strippedId('source', rawId));
      const title = ensureMin(firstProp(props, 'title') ?? name, id, 3);
      const publisher = ensureMin(firstProp(props, 'publisher'), 'FollowTheMoney', 2);
      const url =
        validHttpUrl(firstProp(props, 'sourceUrl')) ??
        validHttpUrl(firstProp(props, 'url')) ??
        `https://example.invalid/followthemoney/${encodeURIComponent(id)}`;
      const published = cleanDate(firstProp(props, 'publishedAt'));
      const record: Record<string, unknown> = {
        id,
        title,
        publisher,
        url,
        tier: 3,
        lang: defaultSourceLang
      };
      if (published) record.date = published;
      if (notes) record.note = notes;
      add('source', record);
      return;
    }

    if (schema === 'Membership') {
      const id = uniqueId('position', strippedId('position', rawId));
      const member = firstProp(props, 'member') ?? name;
      const organization = firstProp(props, 'organization');
      const role = firstProp(props, 'role') ?? 'role';
      const noteParts: string[] = [];
      if (notes) noteParts.push(notes);
      if (organization) noteParts.push(`organization: ${organization}`);
      const record: Record<string, unknown> = {
        id,
        role: slugify(role) || 'role',
        holder: slugify(member) || id,
        confidence: 'B',
        verification: 'unflagged',
        notes: noteParts,
        sources: [...defaultSources]
      };
      const start = cleanDate(firstProp(props, 'startDate'));
      const end = cleanDate(firstProp(props, 'endDate'));
      if (start) record.start = start;
      if (end) record.end = end;
      add('position', record);
      return;
    }

    if (schema === 'Associate') {
      const id = uniqueId('relationship', strippedId('relationship', rawId));
      const from = slugify(firstProp(props, 'person') ?? '') || 'unknown-from';
      const to = slugify(firstProp(props, 'associate') ?? '') || 'unknown-to';
      const relationship = firstProp(props, 'relationship');
      const description =
        notes && notes.length >= 4
          ? notes
          : `${from} and ${to}: ${relationship ?? 'associate'}`;
      const record: Record<string, unknown> = {
        id,
        from,
        to,
        type: mapRelationshipType(relationship),
        description,
        confidence: 'B',
        verification: 'unflagged',
        notes: notes ? [notes] : [],
        sources: [...defaultSources]
      };
      const start = cleanDate(firstProp(props, 'startDate'));
      const end = cleanDate(firstProp(props, 'endDate'));
      if (start) record.start = start;
      if (end) record.end = end;
      add('relationship', record);
      return;
    }

    if (schema === 'Contract') {
      const id = uniqueId('contract', strippedId('contract', rawId));
      const title = ensureMin(firstProp(props, 'title') ?? name, id, 2);
      const noteParts: string[] = [];
      if (notes) noteParts.push(notes);
      const amount = firstProp(props, 'amount');
      const currency = firstProp(props, 'currency');
      if (amount) noteParts.push(`amount: ${amount}${currency ? ` ${currency}` : ''}`);
      const awardDate = firstProp(props, 'awardDate');
      if (awardDate) noteParts.push(`awardDate: ${awardDate}`);
      const record: Record<string, unknown> = {
        id,
        title_en: title,
        institution: slugify(firstProp(props, 'authority') ?? '') || 'unknown-institution',
        kind: defaultContractKind,
        status: 'unknown',
        notes: noteParts,
        confidence: 'B',
        verification: 'unflagged',
        sources: [...defaultSources]
      };
      add('contract', record);
    }
  });

  return out;
}
