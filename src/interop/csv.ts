/**
 * interop/csv.ts: RFC 4180 CSV and TSV, zero dependencies.
 *
 * The parser reads quoted fields with embedded delimiters, doubled quotes and
 * embedded newlines. The serializer quotes only what RFC 4180 requires and
 * renders nested arrays and objects deterministically so a cell never turns
 * into "[object Object]".
 *
 * Importers produce candidate records for data/contrib/: they never set
 * verification to verified, whatever a column says.
 */

export type CsvDelimiter = ',' | '\t';

function deterministicJson(value: unknown): string {
  const sort = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sort);
    if (v !== null && typeof v === 'object') {
      const source = v as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(source).sort()) out[key] = sort(source[key]);
      return out;
    }
    return v;
  };
  return JSON.stringify(sort(value));
}

function cellText(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value);
  }
  if (Array.isArray(value)) {
    const simple = value.every(
      (item) =>
        item === null ||
        item === undefined ||
        typeof item === 'string' ||
        typeof item === 'number' ||
        typeof item === 'boolean'
    );
    if (simple) {
      return value
        .map((item) => (item === null || item === undefined ? '' : String(item)))
        .join(';');
    }
    return deterministicJson(value);
  }
  if (typeof value === 'object') return deterministicJson(value);
  return String(value);
}

function quoteCell(text: string, delimiter: CsvDelimiter): string {
  const needsQuote =
    text.includes(delimiter) ||
    text.includes('"') ||
    text.includes('\n') ||
    text.includes('\r') ||
    /^\s|\s$/.test(text);
  if (!needsQuote) return text;
  return `"${text.replace(/"/g, '""')}"`;
}

function inferColumns(rows: readonly Record<string, unknown>[]): string[] {
  const columns: string[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    for (const key of Object.keys(row)) {
      if (!seen.has(key)) {
        seen.add(key);
        columns.push(key);
      }
    }
  }
  return columns;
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

function safeKey(key: string): boolean {
  return key.length > 0 && key !== '__proto__' && key !== 'constructor' && key !== 'prototype';
}

/**
 * Parse RFC 4180 CSV or TSV text into objects keyed by the first row.
 * Handles a UTF-8 BOM, CRLF or LF line endings, quoted delimiters, doubled
 * quotes and embedded newlines. Missing trailing fields become empty strings.
 */
export function parseCsv(text: string, delimiter: CsvDelimiter = ','): Record<string, string>[] {
  const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  if (source.length === 0) return [];

  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let started = false;
  let index = 0;

  while (index < source.length) {
    const ch = source[index];
    if (inQuotes) {
      if (ch === '"') {
        if (source[index + 1] === '"') {
          field += '"';
          index += 2;
          continue;
        }
        inQuotes = false;
        index += 1;
        continue;
      }
      field += ch;
      index += 1;
      continue;
    }
    if (ch === '"' && field.length === 0) {
      inQuotes = true;
      started = true;
      index += 1;
      continue;
    }
    if (ch === delimiter) {
      row.push(field);
      field = '';
      started = true;
      index += 1;
      continue;
    }
    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && source[index + 1] === '\n') index += 2;
      else index += 1;
      if (started || field.length > 0 || row.length > 0) {
        row.push(field);
        rows.push(row);
      }
      row = [];
      field = '';
      started = false;
      continue;
    }
    field += ch;
    started = true;
    index += 1;
  }

  if (started || field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  if (rows.length === 0) return [];
  const headers = rows[0];
  const out: Record<string, string>[] = [];
  for (let r = 1; r < rows.length; r++) {
    const cells = rows[r];
    if (cells.length === 1 && cells[0] === '' && headers.length > 1) continue;
    const record: Record<string, string> = {};
    for (let c = 0; c < headers.length; c++) {
      const header = headers[c];
      if (!safeKey(header)) continue;
      record[header] = c < cells.length ? cells[c] : '';
    }
    out.push(record);
  }
  return out;
}

/**
 * Serialize rows as RFC 4180 CSV or TSV. Columns are the given list, or every
 * key seen across the rows in first-seen order. Nested arrays of primitives
 * join with ";" and nested objects use canonical sorted-key JSON.
 */
export function serializeCsv(
  rows: readonly Record<string, unknown>[],
  columns?: readonly string[],
  delimiter: CsvDelimiter = ','
): string {
  const cols = columns ? [...columns] : inferColumns(rows);
  if (cols.length === 0) return '';
  const lines: string[] = [cols.map((col) => quoteCell(col, delimiter)).join(delimiter)];
  for (const row of rows) {
    const source = row && typeof row === 'object' ? row : {};
    const cells = cols.map((col) => quoteCell(cellText(source[col]), delimiter));
    lines.push(cells.join(delimiter));
  }
  return lines.join('\r\n');
}

/**
 * Export arbitrary records as CSV or TSV. Nested arrays and objects are
 * flattened deterministically so every callback cell is string-safe.
 */
export function exportKindCsv(
  records: readonly Record<string, unknown>[],
  options: { delimiter?: CsvDelimiter; columns?: readonly string[] } = {}
): string {
  const delimiter = options.delimiter ?? ',';
  const columns = options.columns ?? inferColumns(records);
  return serializeCsv(records, columns, delimiter);
}

const NON_CLAIM_KINDS: ReadonlySet<string> = new Set([
  'source',
  'role',
  'era',
  'verification',
  'group-layer',
  'question',
  'hypothesis'
]);

const ARRAY_FIELDS: ReadonlySet<string> = new Set(['aliases', 'layers', 'actors', 'institutions', 'parties']);

/**
 * Turn a CSV/TSV extract into candidate records. Every row receives a slug id,
 * coerced scalar/list fields, and (for claim-bearing kinds) safe default
 * confidence, normalised sources and verification "unflagged". A row claiming
 * verified or human review is downgraded/stripped: importers never emit verified.
 */
export function importCsvCandidates(
  csvText: string,
  options: {
    kind: string;
    defaultSourceId?: string;
    defaultConfidence?: string;
    delimiter?: CsvDelimiter;
  }
): Record<string, unknown>[] {
  const rows = parseCsv(csvText, options.delimiter ?? ',');
  const defaultConfidence =
    typeof options.defaultConfidence === 'string' && /^[ABCD]$/.test(options.defaultConfidence)
      ? options.defaultConfidence
      : 'B';
  const seen = new Map<string, number>();
  const out: Record<string, unknown>[] = [];

  rows.forEach((row, index) => {
    const record: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(row)) {
      if (!safeKey(key)) continue;
      if (key === 'ledger_kind') continue;
      if (key === 'tier' && typeof value === 'string' && /^[1-5]$/.test(value.trim())) {
        record[key] = Number(value.trim());
      } else if (ARRAY_FIELDS.has(key) && typeof value === 'string') {
        record[key] = value
          .split(/[;|]/)
          .map((part) => part.trim())
          .filter((part) => part.length > 0);
      } else {
        record[key] = value;
      }
    }

    const rawId = typeof record.id === 'string' ? slugify(record.id) : '';
    const baseId = rawId || slugify(`${options.kind}-${index + 1}`) || `${options.kind}-${index + 1}`;
    const count = seen.get(baseId) ?? 0;
    seen.set(baseId, count + 1);
    record.id = count === 0 ? baseId : `${baseId}-${count + 1}`;

    let sources: string[] = [];
    const rawSources = record.sources;
    if (Array.isArray(rawSources)) {
      sources = rawSources.map((value) => String(value).trim()).filter((value) => value.length > 0);
    } else if (typeof rawSources === 'string' && rawSources.trim().length > 0) {
      sources = rawSources
        .split(/[;|]/)
        .map((value) => slugify(value))
        .filter((value) => value.length > 0);
    }
    if (sources.length === 0 && typeof options.defaultSourceId === 'string' && options.defaultSourceId) {
      sources = [options.defaultSourceId];
    }

    delete record.review;
    if (NON_CLAIM_KINDS.has(options.kind)) {
      delete record.verification;
      delete record.confidence;
      if (options.kind === 'source') delete record.sources;
      else if (sources.length > 0) record.sources = sources;
    } else {
      if (typeof record.confidence !== 'string' || !/^[ABCD]$/.test(record.confidence)) {
        record.confidence = defaultConfidence;
      }
      record.verification = 'unflagged';
      record.sources = sources;
    }
    out.push(record);
  });

  return out;
}
