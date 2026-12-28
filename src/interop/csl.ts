/**
 * interop/csl.ts: CSL-JSON and BibTeX for the source register, for Zotero and
 * Pandoc. Export maps source records to standard CSL fields; import maps
 * CSL-JSON items into source candidate records and never attaches a
 * verification flag (source records carry none).
 */

type RecordRow = Record<string, unknown>;

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function firstString(value: unknown): string | undefined {
  if (Array.isArray(value)) {
    for (const entry of value) {
      const text = asString(entry);
      if (text) return text;
    }
    return undefined;
  }
  return asString(value);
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

function cslDateParts(value: unknown): number[][] | undefined {
  const text = asString(value);
  if (!text) return undefined;
  const match = text.match(/(?:~|<=|>=)?(\d{4})(?:-(\d{2}))?(?:-(\d{2}))?/);
  if (!match) return undefined;
  const parts = [Number(match[1])];
  if (match[2]) parts.push(Number(match[2]));
  if (match[3]) parts.push(Number(match[3]));
  return [parts];
}

function cslDateFromParts(value: unknown): string | undefined {
  if (typeof value === 'string') return asString(value);
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const parts = (value as RecordRow)['date-parts'];
  if (!Array.isArray(parts) || !Array.isArray(parts[0])) return undefined;
  const first = parts[0] as unknown[];
  const numbers = first
    .map((part) => (typeof part === 'number' ? part : typeof part === 'string' && /^\d+$/.test(part) ? Number(part) : NaN))
    .filter((part) => Number.isFinite(part));
  if (numbers.length === 0) return undefined;
  const year = String(numbers[0]).padStart(4, '0');
  if (numbers.length === 1) return year;
  const month = String(numbers[1]).padStart(2, '0');
  if (numbers.length === 2) return `${year}-${month}`;
  const day = String(numbers[2]).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function authorLiteral(value: unknown): string | undefined {
  if (typeof value === 'string') return asString(value);
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const first = value[0];
  if (typeof first === 'string') return asString(first);
  if (first && typeof first === 'object' && !Array.isArray(first)) {
    const person = first as RecordRow;
    return (
      asString(person.literal) ??
      asString(person.family) ??
      asString(person.name) ??
      asString(person.given)
    );
  }
  return undefined;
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

function notesOf(record: RecordRow): string[] {
  const out: string[] = [];
  const note = asString(record.note);
  if (note) out.push(note);
  if (Array.isArray(record.notes)) {
    for (const entry of record.notes) {
      const text = asString(entry);
      if (text) out.push(text);
    }
  }
  const tier = record.tier;
  if (typeof tier === 'number' || typeof tier === 'string') out.push(`tier ${String(tier)}`);
  return out;
}

/**
 * Export source records as CSL-JSON items with standard title, publisher,
 * issued date-parts, URL, language and note fields.
 */
export function exportCslJson(
  sources: readonly Record<string, unknown>[]
): Record<string, unknown>[] {
  const items: Record<string, unknown>[] = [];
  sources.forEach((source, index) => {
    const record = source && typeof source === 'object' ? source : {};
    const id = asString(record.id) ?? `source-${index + 1}`;
    const url = asString(record.url);
    const publisher = asString(record.publisher) ?? 'Unknown publisher';
    const item: Record<string, unknown> = {
      id,
      type: url ? 'webpage' : 'document',
      title: asString(record.title) ?? 'Untitled source',
      publisher,
      author: [{ literal: publisher }]
    };
    const issued = cslDateParts(record.date);
    if (issued) item.issued = { 'date-parts': issued };
    if (url) item.URL = url;
    const lang = asString(record.lang);
    if (lang) item.language = lang;
    const excerpt = asString(record.excerpt);
    if (excerpt) item.abstract = excerpt;
    const notes = notesOf(record);
    if (notes.length > 0) item.note = notes.join('; ');
    items.push(item);
  });
  return items;
}

function escapeBib(value: string): string {
  return value
    .replace(/[\\{}%&_#$]/g, (ch) => (ch === '\\' ? '\\textbackslash{}' : `\\${ch}`))
    .replace(/[\r\n]+/g, ' ')
    .trim();
}

function bibKey(value: unknown, index: number, used: Map<string, number>): string {
  const raw = asString(value) ?? `source-${index + 1}`;
  const base = raw.replace(/[^A-Za-z0-9:_-]+/g, '_').replace(/^_+|_+$/g, '') || `source_${index + 1}`;
  const count = used.get(base) ?? 0;
  used.set(base, count + 1);
  return count === 0 ? base : `${base}_${count + 1}`;
}

/**
 * Export source records as a BibTeX @misc collection. Entries are separated
 * by a blank line; keys are stable sanitised record ids.
 */
export function exportBibtex(sources: readonly Record<string, unknown>[]): string {
  const used = new Map<string, number>();
  const entries: string[] = [];
  sources.forEach((source, index) => {
    const record = source && typeof source === 'object' ? source : {};
    const key = bibKey(record.id, index, used);
    const title = asString(record.title) ?? 'Untitled source';
    const publisher = asString(record.publisher) ?? 'Unknown publisher';
    const fields: string[] = [];
    fields.push(`  title = {${escapeBib(title)}}`);
    fields.push(`  author = {{${escapeBib(publisher)}}}`);
    fields.push(`  publisher = {${escapeBib(publisher)}}`);
    const date = asString(record.date);
    if (date) {
      const yearMatch = date.match(/(\d{4})/);
      if (yearMatch) fields.push(`  year = {${yearMatch[1]}}`);
      fields.push(`  date = {${escapeBib(date)}}`);
    }
    const url = asString(record.url);
    if (url) fields.push(`  url = {${url.replace(/[\r\n]+/g, '').trim()}}`);
    const notes = notesOf(record);
    if (notes.length > 0) fields.push(`  note = {${escapeBib(notes.join('; '))}}`);
    entries.push(`@misc{${key},\n${fields.join(',\n')}\n}`);
  });
  return entries.length > 0 ? `${entries.join('\n\n')}\n` : '';
}

/**
 * Import CSL-JSON items as source candidate records. Missing titles,
 * publishers and URLs receive safe defaults, dates are rebuilt from
 * date-parts, and no verification field is added.
 */
export function importCslJson(
  items: readonly Record<string, unknown>[]
): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  const seen = new Map<string, number>();
  items.forEach((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return;
    const record = item as RecordRow;
    const titleRaw = firstString(record.title) ?? asString(record.id);
    const title =
      titleRaw && titleRaw.length >= 3
        ? titleRaw
        : titleRaw
          ? titleRaw.padEnd(3, '?')
          : 'Untitled source';
    const publisherRaw =
      firstString(record.publisher) ??
      firstString(record['container-title']) ??
      authorLiteral(record.author);
    const publisher =
      publisherRaw && publisherRaw.length >= 2
        ? publisherRaw
        : publisherRaw
          ? publisherRaw.padEnd(2, '?')
          : 'Unknown publisher';

    const idSource = asString(record.id) ?? slugify(title);
    const base = slugify(idSource) || `source-${index + 1}`;
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    const id = count === 0 ? base : `${base}-${count + 1}`;

    const url =
      validHttpUrl(firstString(record.URL)) ??
      validHttpUrl(firstString(record.url)) ??
      `https://example.invalid/csl/${encodeURIComponent(id)}`;

    const date =
      cslDateFromParts(record.issued) ??
      asString(record.date) ??
      asString(record.year);

    const candidate: Record<string, unknown> = {
      id,
      title,
      publisher,
      url,
      tier: 3,
      lang: 'en'
    };
    if (date) candidate.date = date;
    const rawTier = record.tier;
    if (typeof rawTier === 'number' && Number.isInteger(rawTier) && rawTier >= 1 && rawTier <= 5) {
      candidate.tier = rawTier;
    } else if (typeof rawTier === 'string' && /^[1-5]$/.test(rawTier)) {
      candidate.tier = Number(rawTier);
    }
    const language = asString(record.language);
    if (language) {
      const match = language.match(/^([A-Za-z]{2})/);
      if (match) candidate.lang = match[1].toLowerCase();
    }
    const note = asString(record.note);
    const abstract = asString(record.abstract);
    if (note) candidate.note = note;
    else if (abstract) candidate.note = abstract;
    out.push(candidate);
  });
  return out;
}
