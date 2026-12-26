/**
 * interop/markdown.ts: an Obsidian-style Markdown vault.
 *
 * Each record becomes <kind>/<id>.md with YAML frontmatter carrying the
 * record fields, a readable body with summary and notes, and [[wikilinks]] to
 * cited sources and referenced entities. The importer parses frontmatter and
 * body into a candidate record and forces verification to "unflagged" whenever
 * a note tries to claim verified.
 */

import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import type { ParsedDataset, ResolvedDataset } from '../engine.ts';

type DatasetInput = ResolvedDataset | ParsedDataset;
type RecordRow = Record<string, unknown>;

const LEDGER_KINDS: ReadonlySet<string> = new Set([
  'source',
  'question',
  'hypothesis',
  'verification',
  'institution',
  'role',
  'person',
  'position',
  'relationship',
  'event',
  'era',
  'agreement',
  'world-claim',
  'company',
  'contract',
  'licence',
  'vacancy',
  'declaration',
  'education',
  'place',
  'group-layer',
  'capability-claim',
  'model-release'
]);

const PRIMARY_PROSE_FIELD: Readonly<Record<string, string>> = {
  person: 'summary',
  institution: 'summary',
  event: 'summary',
  agreement: 'summary',
  role: 'summary',
  declaration: 'summary',
  era: 'thesis',
  hypothesis: 'statement',
  question: 'question',
  'world-claim': 'claim',
  place: 'notes',
  vacancy: 'notes',
  licence: 'notes'
};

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

function collectReferences(value: unknown, known: ReadonlySet<string>, out: Set<string>): void {
  if (typeof value === 'string') {
    if (known.has(value)) out.add(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const entry of value) collectReferences(entry, known, out);
    return;
  }
  if (value && typeof value === 'object') {
    for (const entry of Object.values(value as RecordRow)) {
      collectReferences(entry, known, out);
    }
  }
}

function titleOf(record: RecordRow, fallback: string): string {
  const candidates = [
    record.name_en,
    record.title_en,
    record.legal_name_en,
    record.label_en,
    record.title,
    record.name
  ];
  for (const candidate of candidates) {
    const title = asString(candidate);
    if (title) return title;
  }
  return fallback;
}

function bodyFor(
  kind: string,
  record: RecordRow,
  id: string,
  sources: string[],
  related: string[]
): string {
  const sections: string[] = [];
  sections.push(`# ${titleOf(record, id)}`);

  const summary =
    asString(record.summary) ??
    asString(record.description) ??
    asString(record.thesis) ??
    asString(record.statement);
  if (summary) sections.push(summary);

  const notes = stringList(record.notes);
  const note = asString(record.note);
  if (note) notes.unshift(note);
  if (notes.length > 0) {
    sections.push(`## Notes\n${notes.map((entry) => `- ${entry}`).join('\n')}`);
  }

  if (typeof record.url === 'string') sections.push(`Source: ${record.url}`);

  if (sources.length > 0) {
    sections.push(`## Sources\n${sources.map((sourceId) => `- [[${sourceId}]]`).join('\n')}`);
  }
  if (related.length > 0) {
    sections.push(`## Related\n${related.map((target) => `- [[${target}]]`).join('\n')}`);
  }

  const tier = typeof record.tier === 'number' ? String(record.tier) : asString(record.tier);
  const lang = asString(record.lang);
  if (kind === 'source' && (tier || lang)) {
    const meta: string[] = [];
    if (tier) meta.push(`tier: ${tier}`);
    if (lang) meta.push(`lang: ${lang}`);
    sections.push(meta.join(' | '));
  }

  return `${sections.join('\n\n')}\n`;
}

/**
 * Export every record as a Markdown note. Paths are <kind>/<id>.md and the
 * YAML frontmatter carries kind, id and every record field; the body repeats
 * summary and notes and links sources and referenced entities with wikilinks.
 */
export function exportMarkdownVault(
  dataset: DatasetInput
): { path: string; content: string }[] {
  const records = recordsOf(dataset);
  const knownIds = new Set<string>();
  for (const list of Object.values(records)) {
    for (const record of list) {
      const id = asString(record.id);
      if (id) knownIds.add(id);
    }
  }

  const files: { path: string; content: string }[] = [];
  for (const [kind, list] of Object.entries(records)) {
    list.forEach((record, index) => {
      const rawId = asString(record.id);
      const id = rawId ?? asString(record.layer) ?? `${kind}-${index + 1}`;
      const frontmatter: Record<string, unknown> = {
        kind,
        ledger_kind: kind,
        ...(rawId !== undefined ? { id: rawId } : {})
      };
      for (const [key, value] of Object.entries(record)) {
        if (key === 'id') continue;
        if (value === undefined) continue;
        if (key === 'kind') {
          frontmatter.record_kind = value;
          continue;
        }
        frontmatter[key] = value;
      }
      const yaml = stringifyYaml(frontmatter).trimEnd();
      const sources = stringList(record.sources);
      const relatedSet = new Set<string>();
      for (const [key, value] of Object.entries(record)) {
        if (key === 'id' || key === 'sources') continue;
        collectReferences(value, knownIds, relatedSet);
      }
      relatedSet.delete(id);
      for (const sourceId of sources) relatedSet.delete(sourceId);
      const related = [...relatedSet];
      const body = bodyFor(kind, record, id, sources, related);
      files.push({
        path: `${kind}/${id}.md`,
        content: `---\n${yaml}\n---\n\n${body}`
      });
    });
  }
  return files;
}

function firstParagraph(body: string): string | undefined {
  const lines = body.split(/\r?\n/);
  const paragraph: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('#')) {
      if (paragraph.length > 0) break;
      continue;
    }
    if (trimmed.length === 0) {
      if (paragraph.length > 0) break;
      continue;
    }
    if (trimmed.startsWith('- ')) {
      if (paragraph.length > 0) break;
      continue;
    }
    paragraph.push(trimmed);
  }
  const text = paragraph.join(' ').trim();
  return text.length > 0 ? text : undefined;
}

function stripForbiddenClaims(value: unknown): void {
  if (Array.isArray(value)) {
    for (const item of value) stripForbiddenClaims(item);
    return;
  }
  if (!value || typeof value !== 'object') return;
  const obj = value as Record<string, unknown>;
  if (obj.verification === 'verified') obj.verification = 'unflagged';
  if (
    typeof obj.review === 'object' &&
    obj.review !== null &&
    !Array.isArray(obj.review) &&
    (obj.review as Record<string, unknown>).actor === 'human'
  ) {
    delete obj.review;
  }
  for (const nested of Object.values(obj)) stripForbiddenClaims(nested);
}

/** Infer the ledger kind declared in a Markdown note's YAML frontmatter, if any. */
export function inferMarkdownKind(content: string): string | undefined {
  const lines = content.replace(/^\ufeff/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  if (lines[0]?.trim() !== '---') return undefined;
  let close = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i]!.trim() === '---') {
      close = i;
      break;
    }
  }
  if (close === -1) return undefined;
  try {
    const parsed = parseYaml(lines.slice(1, close).join('\n'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    const fm = parsed as Record<string, unknown>;
    const ledgerKind = asString(fm.ledger_kind);
    if (ledgerKind) return ledgerKind;
    const rawKind = asString(fm.kind);
    if (rawKind && LEDGER_KINDS.has(rawKind)) return rawKind;
  } catch {
    return undefined;
  }
  return undefined;
}

/**
 * Parse a Markdown note into one candidate record. Frontmatter fields become
 * record fields (record_kind restores a colliding kind field), the first body
 * paragraph fills summary where the kind has one, and verification is always
 * forced to "unflagged" so no note can import as verified.
 */
export function importMarkdownNote(
  content: string,
  options: { kind?: string } = {}
): Record<string, unknown> {
  const source = content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
  const lines = source.split(/\r?\n/);
  const frontmatter: Record<string, unknown> = {};
  let body = source;

  if (lines[0]?.trim() === '---') {
    let close = -1;
    for (let i = 1; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (trimmed === '---' || trimmed === '...') {
        close = i;
        break;
      }
    }
    if (close !== -1) {
      const yamlText = lines.slice(1, close).join('\n');
      try {
        const parsed = parseYaml(yamlText) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          for (const [key, value] of Object.entries(parsed as RecordRow)) {
            if (value !== undefined) frontmatter[key] = value;
          }
        }
      } catch {
        // A malformed frontmatter block is left as body text.
      }
      body = lines.slice(close + 1).join('\n');
    }
  }

  const record: Record<string, unknown> = { ...frontmatter };
  const declaredLedgerKind = asString(record.ledger_kind);
  delete record.ledger_kind;
  delete record.tags;

  const recordKind = record.record_kind;
  delete record.record_kind;

  let kind = options.kind ?? declaredLedgerKind;
  if (typeof record.kind === 'string') {
    const kindValue = record.kind;
    const isMarker =
      declaredLedgerKind !== undefined
        ? kindValue === declaredLedgerKind
        : options.kind !== undefined
          ? kindValue === options.kind || LEDGER_KINDS.has(kindValue)
          : LEDGER_KINDS.has(kindValue);
    if (isMarker) {
      delete record.kind;
      if (!kind) kind = kindValue;
    }
  }
  if (recordKind !== undefined) record.kind = recordKind;
  if (!kind && typeof record.kind === 'string' && LEDGER_KINDS.has(record.kind)) {
    kind = record.kind;
    delete record.kind;
  }

  if ('verification' in record) record.verification = 'unflagged';
  stripForbiddenClaims(record);
  if ('confidence' in record) {
    if (typeof record.confidence !== 'string' || !/^[ABCD]$/.test(record.confidence)) {
      record.confidence = 'B';
    }
  }

  const paragraph = firstParagraph(body);
  if (paragraph) {
    const targetField = kind ? PRIMARY_PROSE_FIELD[kind] : undefined;
    if (targetField) {
      if (record[targetField] === undefined) record[targetField] = paragraph;
    } else if (kind === 'source') {
      if (record.note === undefined && record.notes === undefined) record.note = paragraph;
    }
  }

  return record;
}
