/**
 * ops/figures.ts: the opt-in build-time numeric integrity gate.
 *
 * A deployment may ship `data/figures.yaml`, a manifest of the numbers it
 * publishes. Every figure must bind to one of three sources:
 *
 *   record   a numeric field (or numeric string) on a resolved record;
 *   csv      a verified CSV file, matched by raw-byte sha256;
 *   derived  a sum, difference, ratio, percent, or scale of other figures.
 *
 * A figure with an inline literal number, an unchecked CSV file, missing
 * provenance, or a cycle is a finding, never a thrown error. Deployments
 * without the manifest are untouched: checkFigures reports `present: false`
 * and no findings.
 */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, resolve, sep } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import { Basis, type BasisValue } from '../kernel/basis.ts';
import { nonBlank, slug } from '../kernel/envelope.ts';
import type { Finding, ResolvedView } from '../kernel/rules.ts';

export const DEFAULT_FIGURES_FILE = 'data/figures.yaml';
export const FIGURES_SCHEMA_VERSION = 1;

export const FIGURES_RULES = Object.freeze({
  manifest: 'FIG-MANIFEST',
  schema: 'FIG-SCHEMA',
  unbound: 'FIG-UNBOUND',
  duplicate: 'FIG-DUPLICATE',
  record: 'FIG-RECORD',
  field: 'FIG-FIELD',
  type: 'FIG-TYPE',
  unit: 'FIG-UNIT',
  currency: 'FIG-CURRENCY',
  path: 'FIG-PATH',
  csvIo: 'FIG-CSV-IO',
  csvHash: 'FIG-CSV-HASH',
  csvParse: 'FIG-CSV-PARSE',
  csvColumn: 'FIG-CSV-COLUMN',
  csvRow: 'FIG-CSV-ROW',
  csvValue: 'FIG-CSV-VALUE',
  derivedMeta: 'FIG-DERIVED-META',
  derivedBasis: 'FIG-DERIVED-BASIS',
  derivedRef: 'FIG-DERIVED-REF',
  cycle: 'FIG-CYCLE',
  derived: 'FIG-DERIVED'
} as const);

export const RecordBindingSchema = z.strictObject({
  mode: z.literal('record'),
  kind: slug,
  id: slug,
  field: z.string().min(1)
});

export const CsvFilterSchema = z.strictObject({
  column: z.string().min(1),
  equals: z.string()
});

export const CsvBindingSchema = z
  .strictObject({
    mode: z.literal('csv'),
    file: z.string().min(1),
    sha256: z.string().regex(/^[a-fA-F0-9]{64}$/),
    column: z.string().min(1),
    row: z.number().int().min(0).optional(),
    filter: CsvFilterSchema.optional(),
    unit_column: z.string().min(1).optional(),
    currency_column: z.string().min(1).optional(),
    expected: z.union([z.number().finite(), z.array(z.number().finite()).min(1)]).optional()
  })
  .refine((binding) => !(binding.row !== undefined && binding.filter !== undefined), {
    message: 'a csv binding cannot set both row and filter'
  });

export const DerivedBindingSchema = z.discriminatedUnion('op', [
  z.strictObject({
    mode: z.literal('derived'),
    op: z.literal('sum'),
    inputs: z.array(slug).min(1)
  }),
  z.strictObject({
    mode: z.literal('derived'),
    op: z.literal('diff'),
    inputs: z.tuple([slug, slug])
  }),
  z.strictObject({
    mode: z.literal('derived'),
    op: z.literal('ratio'),
    inputs: z.tuple([slug, slug])
  }),
  z.strictObject({
    mode: z.literal('derived'),
    op: z.literal('percent'),
    inputs: z.tuple([slug, slug])
  }),
  z.strictObject({
    mode: z.literal('derived'),
    op: z.literal('scale'),
    input: slug,
    factor: z.number().finite()
  })
]);

export const FigureBindingSchema = z.union([
  RecordBindingSchema,
  CsvBindingSchema,
  DerivedBindingSchema
]);

export const FigureEntrySchema = z.strictObject({
  id: slug,
  label: z.string().min(1).optional(),
  unit: z.string().min(1).optional(),
  currency: z.string().regex(/^[A-Z]{3}$/).optional(),
  basis: Basis.optional(),
  reasoning: z.string().optional(),
  falsifiable_by: z.string().optional(),
  binding: FigureBindingSchema
});

export const FiguresManifestSchema = z.strictObject({
  version: z.literal(1),
  figures: z.array(FigureEntrySchema)
});

export type FiguresReadFile = (relativePath: string) => Buffer | Uint8Array | null;

export interface CheckFiguresOptions {
  dir: string;
  resolved: Pick<ResolvedView, 'index' | 'basis'>;
  manifestPath?: string;
  readFile?: FiguresReadFile;
}

export interface ResolvedFigure {
  readonly id: string;
  readonly label?: string;
  readonly mode: 'record' | 'csv' | 'derived';
  readonly value: number | readonly number[];
  readonly unit?: string;
  readonly currency?: string;
  readonly basis?: BasisValue;
  readonly provenance:
    | { readonly mode: 'record'; readonly kind: string; readonly id: string; readonly field: string }
    | {
        readonly mode: 'csv';
        readonly file: string;
        readonly sha256: string;
        readonly column: string;
        readonly rows: readonly number[];
      }
    | {
        readonly mode: 'derived';
        readonly op: 'sum' | 'diff' | 'ratio' | 'percent' | 'scale';
        readonly inputs: readonly string[];
        readonly factor?: number;
        readonly reasoning: string;
        readonly falsifiable_by: string;
      };
}

export interface FiguresCheckResult {
  readonly ok: boolean;
  readonly present: boolean;
  readonly findings: readonly Finding[];
  readonly figures: readonly ResolvedFigure[];
}

type FigureEntry = z.infer<typeof FigureEntrySchema>;
type RecordBinding = z.infer<typeof RecordBindingSchema>;
type CsvBinding = z.infer<typeof CsvBindingSchema>;
type DerivedBinding = z.infer<typeof DerivedBindingSchema>;

const STRICT_NUMBER = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/;

const LITERAL_KEYS = [
  'value',
  'values',
  'literal',
  'number',
  'numbers',
  'data',
  'amount',
  'series'
] as const;
const LITERAL_KEY_SET: ReadonlySet<string> = new Set(LITERAL_KEYS);
const LITERAL_MODES: ReadonlySet<string> = new Set(['literal', 'static', 'inline', 'raw']);
const KNOWN_BINDING_KEYS: ReadonlySet<string> = new Set([
  'mode',
  'kind',
  'id',
  'field',
  'file',
  'sha256',
  'column',
  'row',
  'filter',
  'unit_column',
  'currency_column',
  'expected',
  'op',
  'inputs',
  'input',
  'factor'
]);

/**
 * Parse a finite number from a number or a strict decimal/exponent string.
 * Whitespace, thousands separators, percent signs, NaN, and Infinity are
 * rejected; CSV cells trim spaces and tabs themselves before calling this.
 */
export function parseStrictNumber(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? raw : null;
  }
  if (typeof raw !== 'string') return null;
  if (!STRICT_NUMBER.test(raw)) return null;
  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
}

/**
 * Parse RFC 4180 CSV text. Quoted fields may hold commas, newlines, and
 * escaped double quotes. A single leading byte order mark is stripped. Rows
 * are returned as null-prototype objects so column names such as `__proto__`
 * or `constructor` cannot pollute prototypes.
 */
export function parseCsv(
  text: string
): { headers: string[]; rows: Record<string, string>[] } | { error: string } {
  if (typeof text !== 'string') return { error: 'CSV input must be text' };
  const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;

  const records: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let quoteClosed = false;
  let atRecordStart = true;
  let i = 0;

  const finishField = (): void => {
    row.push(field);
    field = '';
    quoteClosed = false;
  };

  const finishRecord = (): void => {
    finishField();
    records.push(row);
    row = [];
    quoteClosed = false;
    atRecordStart = true;
  };

  while (i < source.length) {
    const ch = source[i] as string;
    if (inQuotes) {
      if (ch === '"') {
        if (source[i + 1] === '"') {
          field += '"';
          i += 2;
        } else {
          inQuotes = false;
          quoteClosed = true;
          i += 1;
        }
      } else {
        field += ch;
        i += 1;
      }
      continue;
    }

    if (quoteClosed) {
      if (ch === ',') {
        finishField();
        atRecordStart = false;
        i += 1;
        continue;
      }
      if (ch === '\r' || ch === '\n') {
        if (ch === '\r' && source[i + 1] === '\n') i += 2;
        else i += 1;
        finishRecord();
        continue;
      }
      return { error: `unexpected character after closing quote at offset ${i}` };
    }

    if (ch === '"') {
      if (field.length > 0) {
        return { error: `quote inside unquoted field at offset ${i}` };
      }
      inQuotes = true;
      atRecordStart = false;
      i += 1;
      continue;
    }
    if (ch === ',') {
      finishField();
      atRecordStart = false;
      i += 1;
      continue;
    }
    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && source[i + 1] === '\n') i += 2;
      else i += 1;
      finishRecord();
      continue;
    }
    field += ch;
    atRecordStart = false;
    i += 1;
  }

  if (inQuotes) return { error: 'unclosed quoted field' };
  if (quoteClosed || !atRecordStart) finishRecord();

  if (records.length === 0) return { error: 'CSV has no header row' };
  const headers = records[0] as string[];
  const seen = new Set<string>();
  for (let c = 0; c < headers.length; c++) {
    const name = headers[c] as string;
    if (name.trim().length === 0) {
      return { error: `CSV header column ${c} is blank` };
    }
    if (seen.has(name)) {
      return { error: `CSV header "${name}" is duplicated` };
    }
    seen.add(name);
  }

  const rows: Record<string, string>[] = [];
  for (let r = 1; r < records.length; r++) {
    const fields = records[r] as string[];
    if (fields.length !== headers.length) {
      return {
        error: `CSV data row ${r - 1} has ${fields.length} field(s), expected ${headers.length}`
      };
    }
    const entry = Object.create(null) as Record<string, string>;
    for (let c = 0; c < headers.length; c++) {
      entry[headers[c] as string] = fields[c] as string;
    }
    rows.push(entry);
  }
  return { headers: [...headers], rows };
}

interface ResolvedPath {
  readonly normalized: string;
  readonly absolute: string;
}

type PathCheck = { ok: true; value: ResolvedPath } | { ok: false; reason: string };

/**
 * Validate a deployment-relative path before any reader sees it. Rejects
 * absolute paths, drive prefixes, backslashes, NUL bytes, empty segments,
 * and parent-directory references, and verifies lexical containment.
 */
function checkRelativePath(root: string, file: string): PathCheck {
  if (typeof file !== 'string' || file.length === 0) {
    return { ok: false, reason: 'path is empty' };
  }
  if (file.includes('\0')) return { ok: false, reason: 'path contains a NUL byte' };
  if (file.includes('\\')) return { ok: false, reason: 'path contains a backslash' };
  if (/^[A-Za-z]:/.test(file)) return { ok: false, reason: 'path has a drive prefix' };
  if (file.startsWith('/') || isAbsolute(file)) {
    return { ok: false, reason: 'path must be relative' };
  }
  const segments = file.split('/');
  if (segments.some((segment) => segment.length === 0)) {
    return { ok: false, reason: 'path has an empty segment' };
  }
  if (segments.some((segment) => segment === '..')) {
    return { ok: false, reason: 'path must not contain ".."' };
  }
  const normalizedSegments = segments.filter((segment) => segment !== '.');
  if (normalizedSegments.length === 0) {
    return { ok: false, reason: 'path must name a file' };
  }
  const normalized = normalizedSegments.join('/');
  if (normalized === '.' || normalized === '..' || normalized.startsWith('../') || normalized.startsWith('..')) {
    return { ok: false, reason: 'path escapes the deployment directory' };
  }
  const resolvedRoot = resolve(root);
  const absolute = resolve(resolvedRoot, normalized);
  const prefix = resolvedRoot.endsWith(sep) ? resolvedRoot : resolvedRoot + sep;
  if (!absolute.startsWith(prefix)) {
    return { ok: false, reason: 'path escapes the deployment directory' };
  }
  return { ok: true, value: { normalized, absolute } };
}

type RealPathCheck = { ok: true } | { ok: false; escaped: boolean; message: string };

/** Verify a real file stays inside a real deployment directory after symlinks. */
function checkRealPath(root: string, absolute: string): RealPathCheck {
  try {
    const realRoot = realpathSync(root);
    const realTarget = realpathSync(absolute);
    const prefix = realRoot.endsWith(sep) ? realRoot : realRoot + sep;
    if (!realTarget.startsWith(prefix)) {
      return { ok: false, escaped: true, message: 'path resolves outside the deployment directory' };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, escaped: false, message: errorMessage(err) };
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function hasOwn(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function ownString(obj: Record<string, unknown> | undefined, key: string): string | undefined {
  if (obj === undefined) return undefined;
  if (!hasOwn(obj, key)) return undefined;
  const value = obj[key];
  return typeof value === 'string' ? value : undefined;
}

function finding(rule: string, message: string, id?: string): Finding {
  return {
    rule,
    severity: 'error',
    ...(id !== undefined ? { record: { kind: 'figure', id } } : {}),
    message
  };
}

function trimSpaceTab(text: string): string {
  return text.replace(/^[ \t]+|[ \t]+$/g, '');
}

function uniqueStrings(values: readonly (string | undefined)[]): string[] {
  const out: string[] = [];
  for (const value of values) {
    if (value !== undefined && !out.includes(value)) out.push(value);
  }
  return out;
}

function formatValue(value: unknown): string {
  return JSON.stringify(value) ?? String(value);
}

interface SchemaIssueLike {
  readonly code?: string;
  readonly path?: readonly PropertyKey[];
  readonly message?: string;
  readonly errors?: readonly (readonly SchemaIssueLike[])[];
}

function describeSchemaIssue(raw: unknown): string {
  const issue = raw as SchemaIssueLike;
  const path = Array.isArray(issue.path) ? issue.path.map((part) => String(part)).join('.') : '';
  let message = typeof issue.message === 'string' ? issue.message : 'invalid value';
  if (Array.isArray(issue.errors)) {
    const nested: string[] = [];
    for (const branch of issue.errors) {
      if (!Array.isArray(branch)) continue;
      for (const sub of branch) {
        if (!sub || typeof sub !== 'object') continue;
        const detail = sub as SchemaIssueLike;
        if (typeof detail.message !== 'string') continue;
        const subPath = Array.isArray(detail.path) && detail.path.length > 0
          ? `${detail.path.map((part) => String(part)).join('.')}: `
          : '';
        const text = `${subPath}${detail.message}`;
        if (!nested.includes(text)) nested.push(text);
      }
    }
    if (nested.length > 0) {
      message = `${message} (${nested.slice(0, 4).join('; ')})`;
    }
  }
  return path.length > 0 ? `${path}: ${message}` : message;
}

/** True when a deployment directory ships the figures manifest. */
export function hasFiguresManifest(dir: string, manifestPath?: string): boolean {
  try {
    if (manifestPath !== undefined && isAbsolute(manifestPath)) {
      return existsSync(manifestPath);
    }
    const root = resolve(dir);
    const relative = manifestPath !== undefined ? manifestPath : DEFAULT_FIGURES_FILE;
    const checked = checkRelativePath(root, relative);
    return checked.ok ? existsSync(checked.value.absolute) : false;
  } catch {
    return false;
  }
}

/**
 * Check the deployment's figures manifest, if present. Every problem is
 * returned as an error Finding; this function never throws on data, YAML,
 * CSV, path, schema, or I/O problems.
 */
export function checkFigures(opts: CheckFiguresOptions): FiguresCheckResult {
  const findings: Finding[] = [];
  let figures: ResolvedFigure[] = [];
  let present = false;

  try {
    const root = resolve(opts.dir);
    const explicit = opts.manifestPath !== undefined;
    const readFile = opts.readFile;
    let displayPath = explicit ? (opts.manifestPath as string) : DEFAULT_FIGURES_FILE;
    let bytes: Uint8Array | null = null;

    if (readFile === undefined && explicit && isAbsolute(opts.manifestPath as string)) {
      const absolute = opts.manifestPath as string;
      if (!existsSync(absolute)) {
        findings.push(finding(FIGURES_RULES.manifest, `figures manifest not found: ${absolute}`));
        return { ok: false, present: false, findings, figures: [] };
      }
      present = true;
      try {
        bytes = readFileSync(absolute);
      } catch (err) {
        findings.push(
          finding(FIGURES_RULES.manifest, `cannot read figures manifest ${absolute}: ${errorMessage(err)}`)
        );
        return { ok: false, present: true, findings, figures: [] };
      }
    } else {
      const requested = explicit ? (opts.manifestPath as string) : DEFAULT_FIGURES_FILE;
      const checkedPath = checkRelativePath(root, requested);
      if (!checkedPath.ok) {
        findings.push(
          finding(FIGURES_RULES.path, `figures manifest path is invalid: ${checkedPath.reason}`)
        );
        return { ok: false, present: false, findings, figures: [] };
      }
      const { normalized, absolute } = checkedPath.value;
      displayPath = normalized;

      if (readFile !== undefined) {
        let data: Buffer | Uint8Array | null;
        try {
          data = readFile(normalized);
        } catch (err) {
          findings.push(
            finding(
              FIGURES_RULES.manifest,
              `cannot read figures manifest ${normalized}: ${errorMessage(err)}`
            )
          );
          return { ok: false, present: false, findings, figures: [] };
        }
        if (data === null || data === undefined) {
          if (!explicit) {
            return { ok: true, present: false, findings: [], figures: [] };
          }
          findings.push(finding(FIGURES_RULES.manifest, `figures manifest not found: ${normalized}`));
          return { ok: false, present: false, findings, figures: [] };
        }
        if (!(data instanceof Uint8Array)) {
          findings.push(
            finding(FIGURES_RULES.manifest, `figures manifest ${normalized} did not return bytes`)
          );
          return { ok: false, present: false, findings, figures: [] };
        }
        present = true;
        bytes = data;
      } else {
        if (!existsSync(absolute)) {
          if (!explicit) {
            return { ok: true, present: false, findings: [], figures: [] };
          }
          findings.push(finding(FIGURES_RULES.manifest, `figures manifest not found: ${normalized}`));
          return { ok: false, present: false, findings, figures: [] };
        }
        present = true;
        const real = checkRealPath(root, absolute);
        if (!real.ok) {
          if (real.escaped) {
            findings.push(
              finding(
                FIGURES_RULES.path,
                `figures manifest ${normalized} resolves outside the deployment directory`
              )
            );
          } else {
            findings.push(
              finding(
                FIGURES_RULES.manifest,
                `cannot resolve figures manifest ${normalized}: ${real.message}`
              )
            );
          }
          return { ok: false, present: true, findings, figures: [] };
        }
        try {
          bytes = readFileSync(absolute);
        } catch (err) {
          findings.push(
            finding(
              FIGURES_RULES.manifest,
              `cannot read figures manifest ${normalized}: ${errorMessage(err)}`
            )
          );
          return { ok: false, present: true, findings, figures: [] };
        }
      }
    }

    if (bytes === null) {
      findings.push(finding(FIGURES_RULES.manifest, `figures manifest ${displayPath} was not read`));
      return { ok: false, present, findings, figures: [] };
    }

    let manifestText: string;
    try {
      manifestText = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      findings.push(
        finding(FIGURES_RULES.manifest, `figures manifest ${displayPath} is not valid UTF-8`)
      );
      return { ok: false, present, findings, figures: [] };
    }

    let parsed: unknown;
    try {
      parsed = parseYaml(manifestText);
    } catch (err) {
      findings.push(
        finding(
          FIGURES_RULES.manifest,
          `figures manifest ${displayPath} is not valid YAML: ${errorMessage(err)}`
        )
      );
      return { ok: false, present, findings, figures: [] };
    }

    if (!isPlainRecord(parsed)) {
      findings.push(
        finding(
          FIGURES_RULES.schema,
          `figures manifest ${displayPath} must be a mapping with version and figures`
        )
      );
      return { ok: false, present, findings, figures: [] };
    }

    const manifest = parsed;
    let topInvalid = false;
    for (const key of Object.keys(manifest)) {
      if (key !== 'version' && key !== 'figures') {
        findings.push(
          finding(FIGURES_RULES.schema, `figures manifest ${displayPath} has unexpected key "${key}"`)
        );
        topInvalid = true;
      }
    }
    if (manifest['version'] !== FIGURES_SCHEMA_VERSION) {
      findings.push(
        finding(
          FIGURES_RULES.schema,
          `figures manifest ${displayPath} version must be ${FIGURES_SCHEMA_VERSION}`
        )
      );
      topInvalid = true;
    }
    const rawFigures = manifest['figures'];
    if (!Array.isArray(rawFigures)) {
      findings.push(
        finding(FIGURES_RULES.schema, `figures manifest ${displayPath} must have a "figures" list`)
      );
      return { ok: false, present, findings, figures: [] };
    }

    const validEntries: FigureEntry[] = [];
    for (let index = 0; index < rawFigures.length; index++) {
      const rawEntry = rawFigures[index];
      if (!isPlainRecord(rawEntry)) {
        findings.push(
          finding(
            FIGURES_RULES.unbound,
            `figures[${index}] must be a mapping bound to a record, csv file, or derived inputs, not a literal value`
          )
        );
        continue;
      }

      const rawId = rawEntry['id'];
      const figureId = typeof rawId === 'string' && rawId.length > 0 ? rawId : undefined;
      const where = figureId !== undefined ? `figure "${figureId}"` : `figures[${index}]`;
      let entryProblem = false;
      const literalKeysOnEntry = new Set<string>();

      for (const key of LITERAL_KEYS) {
        if (hasOwn(rawEntry, key)) {
          findings.push(
            finding(
              FIGURES_RULES.unbound,
              `${where} must not declare literal "${key}"; bind it to a record, csv file, or derived inputs`,
              figureId
            )
          );
          entryProblem = true;
          literalKeysOnEntry.add(key);
        }
      }

      const rawBinding = rawEntry['binding'];
      const literalKeysOnBinding = new Set<string>();
      const unboundNumericInputs = new Set<number>();
      let bindingModeUnbound = false;
      let negativeCsvRow = false;
      if (isPlainRecord(rawBinding)) {
        for (const key of LITERAL_KEYS) {
          if (hasOwn(rawBinding, key)) {
            findings.push(
              finding(
                FIGURES_RULES.unbound,
                `${where} binding must not declare literal "${key}"; bind it to a record, csv file, or derived inputs`,
                figureId
              )
            );
            entryProblem = true;
            literalKeysOnBinding.add(key);
          }
        }
        const mode = rawBinding['mode'];
        if (typeof mode === 'string' && LITERAL_MODES.has(mode)) {
          findings.push(
            finding(
              FIGURES_RULES.unbound,
              `${where} binding mode "${mode}" is a literal; bind it to a record, csv file, or derived inputs`,
              figureId
            )
          );
          entryProblem = true;
          bindingModeUnbound = true;
        }
        if (mode === 'csv') {
          const rawRow = rawBinding['row'];
          if (typeof rawRow === 'number' && Number.isInteger(rawRow) && rawRow < 0) {
            findings.push(
              finding(
                FIGURES_RULES.csvRow,
                `${where} csv row ${String(rawRow)} is out of range`,
                figureId
              )
            );
            entryProblem = true;
            negativeCsvRow = true;
          }
        }
        if (mode === 'derived') {
          const inputs = rawBinding['inputs'];
          if (Array.isArray(inputs)) {
            for (let inputIndex = 0; inputIndex < inputs.length; inputIndex++) {
              const item = inputs[inputIndex];
              if (typeof item === 'number') {
                findings.push(
                  finding(
                    FIGURES_RULES.unbound,
                    `${where} derived input at index ${inputIndex} is the literal number ${String(item)}; reference a figure id instead`,
                    figureId
                  )
                );
                entryProblem = true;
                unboundNumericInputs.add(inputIndex);
              }
            }
          }
        }
        if (bindingModeUnbound) {
          for (const key of Object.keys(rawBinding)) {
            if (key === 'mode' || LITERAL_KEY_SET.has(key)) continue;
            if (!KNOWN_BINDING_KEYS.has(key)) {
              findings.push(
                finding(
                  FIGURES_RULES.schema,
                  `${where} binding has unexpected key "${key}"`,
                  figureId
                )
              );
              entryProblem = true;
            }
          }
        }
      }

      const sanitizedEntry: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(rawEntry)) {
        if (literalKeysOnEntry.has(key)) continue;
        if (key === 'binding') {
          if (bindingModeUnbound) {
            sanitizedEntry['binding'] = {
              mode: 'record',
              kind: 'placeholder',
              id: 'placeholder',
              field: 'placeholder'
            };
          } else if (isPlainRecord(rawBinding)) {
            const cleanBinding: Record<string, unknown> = {};
            for (const [bindingKey, bindingValue] of Object.entries(rawBinding)) {
              if (literalKeysOnBinding.has(bindingKey)) continue;
              if (negativeCsvRow && bindingKey === 'row') continue;
              if (
                bindingKey === 'inputs' &&
                unboundNumericInputs.size > 0 &&
                Array.isArray(bindingValue)
              ) {
                cleanBinding[bindingKey] = bindingValue.map((item, inputIndex) =>
                  unboundNumericInputs.has(inputIndex) ? 'placeholder' : item
                );
              } else {
                cleanBinding[bindingKey] = bindingValue;
              }
            }
            sanitizedEntry['binding'] = cleanBinding;
          } else {
            sanitizedEntry['binding'] = value;
          }
        } else {
          sanitizedEntry[key] = value;
        }
      }

      const parsedEntry = FigureEntrySchema.safeParse(sanitizedEntry);
      if (!parsedEntry.success) {
        for (const issue of parsedEntry.error.issues) {
          findings.push(
            finding(
              FIGURES_RULES.schema,
              `${where} is invalid: ${describeSchemaIssue(issue)}`,
              figureId
            )
          );
        }
        entryProblem = true;
      }

      if (!entryProblem && parsedEntry.success) {
        validEntries.push(parsedEntry.data);
      }
    }

    const uniqueEntries: FigureEntry[] = [];
    const knownIds = new Set<string>();
    for (const entry of validEntries) {
      if (knownIds.has(entry.id)) {
        findings.push(
          finding(FIGURES_RULES.duplicate, `duplicate figure id "${entry.id}"`, entry.id)
        );
        continue;
      }
      knownIds.add(entry.id);
      uniqueEntries.push(entry);
    }

    if (topInvalid) {
      return { ok: false, present, findings, figures: [] };
    }

    const resolvedById = new Map<string, ResolvedFigure>();

    const resolveRecordFigure = (
      figure: FigureEntry,
      binding: RecordBinding
    ): ResolvedFigure | undefined => {
      const key = `${binding.kind}:${binding.id}`;
      const indexed = opts.resolved.index.get(key);
      if (indexed === undefined) {
        findings.push(
          finding(
            FIGURES_RULES.record,
            `figure "${figure.id}" binds to missing record ${key}`,
            figure.id
          )
        );
        return undefined;
      }

      const segments = binding.field.split('.');
      if (
        segments.some(
          (segment) =>
            segment.length === 0 ||
            segment === '__proto__' ||
            segment === 'constructor' ||
            segment === 'prototype'
        )
      ) {
        findings.push(
          finding(
            FIGURES_RULES.field,
            `figure "${figure.id}" field "${binding.field}" is not a valid record field path`,
            figure.id
          )
        );
        return undefined;
      }

      let current: unknown = indexed.record;
      let leaf: unknown;
      let parent: Record<string, unknown> | undefined;
      for (let i = 0; i < segments.length; i++) {
        const segment = segments[i] as string;
        if (Array.isArray(current)) {
          if (!/^\d+$/.test(segment)) {
            findings.push(
              finding(
                FIGURES_RULES.field,
                `figure "${figure.id}" field "${binding.field}" has a non-numeric array index "${segment}"`,
                figure.id
              )
            );
            return undefined;
          }
          const arrayIndex = Number(segment);
          if (!Number.isInteger(arrayIndex) || arrayIndex < 0 || arrayIndex >= current.length) {
            findings.push(
              finding(
                FIGURES_RULES.field,
                `figure "${figure.id}" field "${binding.field}" is out of array bounds at "${segment}"`,
                figure.id
              )
            );
            return undefined;
          }
          const next = current[arrayIndex];
          if (i === segments.length - 1) {
            leaf = next;
            parent = undefined;
          }
          current = next;
        } else if (typeof current === 'object' && current !== null) {
          const obj = current as Record<string, unknown>;
          if (!hasOwn(obj, segment)) {
            findings.push(
              finding(
                FIGURES_RULES.field,
                `figure "${figure.id}" field "${binding.field}" is missing at "${segment}"`,
                figure.id
              )
            );
            return undefined;
          }
          const next = obj[segment];
          if (i === segments.length - 1) {
            leaf = next;
            parent = isPlainRecord(current) ? obj : undefined;
          }
          current = next;
        } else {
          findings.push(
            finding(
              FIGURES_RULES.field,
              `figure "${figure.id}" field "${binding.field}" cannot be read at "${segment}"`,
              figure.id
            )
          );
          return undefined;
        }
      }

      const value = parseStrictNumber(leaf);
      if (value === null) {
        findings.push(
          finding(
            FIGURES_RULES.type,
            `figure "${figure.id}" field "${binding.field}" on ${key} must be a finite number`,
            figure.id
          )
        );
        return undefined;
      }

      const rootRecord = indexed.record as unknown as Record<string, unknown>;
      const foundUnit = ownString(parent, 'unit') ?? ownString(rootRecord, 'unit');
      const foundCurrency = ownString(parent, 'currency') ?? ownString(rootRecord, 'currency');
      let metadataOk = true;
      if (figure.unit !== undefined && foundUnit !== figure.unit) {
        findings.push(
          finding(
            FIGURES_RULES.unit,
            `figure "${figure.id}" declares unit "${figure.unit}" but ${key} field "${binding.field}" has ${foundUnit === undefined ? 'no unit' : `unit "${foundUnit}"`}`,
            figure.id
          )
        );
        metadataOk = false;
      }
      if (figure.currency !== undefined && foundCurrency !== figure.currency) {
        findings.push(
          finding(
            FIGURES_RULES.currency,
            `figure "${figure.id}" declares currency "${figure.currency}" but ${key} field "${binding.field}" has ${foundCurrency === undefined ? 'no currency' : `currency "${foundCurrency}"`}`,
            figure.id
          )
        );
        metadataOk = false;
      }
      if (!metadataOk) return undefined;

      const unit = figure.unit ?? foundUnit;
      const currency = figure.currency ?? foundCurrency;
      const basis = figure.basis ?? opts.resolved.basis.get(key);
      return {
        id: figure.id,
        ...(figure.label !== undefined ? { label: figure.label } : {}),
        mode: 'record',
        value,
        ...(unit !== undefined ? { unit } : {}),
        ...(currency !== undefined ? { currency } : {}),
        ...(basis !== undefined ? { basis } : {}),
        provenance: {
          mode: 'record',
          kind: binding.kind,
          id: binding.id,
          field: binding.field
        }
      };
    };

    const resolveCsvFigure = (figure: FigureEntry, binding: CsvBinding): ResolvedFigure | undefined => {
      const checkedPath = checkRelativePath(root, binding.file);
      if (!checkedPath.ok) {
        findings.push(
          finding(
            FIGURES_RULES.path,
            `figure "${figure.id}" csv path "${binding.file}" is invalid: ${checkedPath.reason}`,
            figure.id
          )
        );
        return undefined;
      }
      const { normalized, absolute } = checkedPath.value;
      let bytes: Uint8Array | null = null;

      if (readFile !== undefined) {
        try {
          const data = readFile(normalized);
          if (data === null || data === undefined) {
            findings.push(
              finding(
                FIGURES_RULES.csvIo,
                `figure "${figure.id}" cannot read csv file ${normalized}: no such file`,
                figure.id
              )
            );
            return undefined;
          }
          if (!(data instanceof Uint8Array)) {
            findings.push(
              finding(
                FIGURES_RULES.csvIo,
                `figure "${figure.id}" csv file ${normalized} did not return bytes`,
                figure.id
              )
            );
            return undefined;
          }
          bytes = data;
        } catch (err) {
          findings.push(
            finding(
              FIGURES_RULES.csvIo,
              `figure "${figure.id}" cannot read csv file ${normalized}: ${errorMessage(err)}`,
              figure.id
            )
          );
          return undefined;
        }
      } else {
        const real = checkRealPath(root, absolute);
        if (!real.ok) {
          if (real.escaped) {
            findings.push(
              finding(
                FIGURES_RULES.path,
                `figure "${figure.id}" csv path "${normalized}" resolves outside the deployment directory`,
                figure.id
              )
            );
          } else {
            findings.push(
              finding(
                FIGURES_RULES.csvIo,
                `figure "${figure.id}" cannot read csv file ${normalized}: ${real.message}`,
                figure.id
              )
            );
          }
          return undefined;
        }
        try {
          bytes = readFileSync(absolute);
        } catch (err) {
          findings.push(
            finding(
              FIGURES_RULES.csvIo,
              `figure "${figure.id}" cannot read csv file ${normalized}: ${errorMessage(err)}`,
              figure.id
            )
          );
          return undefined;
        }
      }

      if (bytes === null) {
        findings.push(
          finding(FIGURES_RULES.csvIo, `figure "${figure.id}" csv file ${normalized} was not read`, figure.id)
        );
        return undefined;
      }

      const actualHash = createHash('sha256').update(bytes).digest('hex');
      const expectedHash = binding.sha256.toLowerCase();
      if (actualHash !== expectedHash) {
        findings.push(
          finding(
            FIGURES_RULES.csvHash,
            `figure "${figure.id}" csv file ${normalized} sha256 mismatch: expected ${binding.sha256}, actual ${actualHash}`,
            figure.id
          )
        );
        return undefined;
      }

      let text: string;
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      } catch {
        findings.push(
          finding(
            FIGURES_RULES.csvParse,
            `figure "${figure.id}" csv file ${normalized} is not valid UTF-8`,
            figure.id
          )
        );
        return undefined;
      }

      const parsedCsv = parseCsv(text);
      if ('error' in parsedCsv) {
        findings.push(
          finding(
            FIGURES_RULES.csvParse,
            `figure "${figure.id}" csv file ${normalized} could not be parsed: ${parsedCsv.error}`,
            figure.id
          )
        );
        return undefined;
      }
      const headers = parsedCsv.headers;
      const rows = parsedCsv.rows;

      const missingColumns: { role: string; name: string }[] = [];
      if (!headers.includes(binding.column)) {
        missingColumns.push({ role: 'value column', name: binding.column });
      }
      if (binding.filter !== undefined && !headers.includes(binding.filter.column)) {
        missingColumns.push({ role: 'filter column', name: binding.filter.column });
      }
      if (binding.unit_column !== undefined && !headers.includes(binding.unit_column)) {
        missingColumns.push({ role: 'unit column', name: binding.unit_column });
      }
      if (binding.currency_column !== undefined && !headers.includes(binding.currency_column)) {
        missingColumns.push({ role: 'currency column', name: binding.currency_column });
      }
      if (missingColumns.length > 0) {
        for (const missing of missingColumns) {
          findings.push(
            finding(
              FIGURES_RULES.csvColumn,
              `figure "${figure.id}" csv file ${normalized} has no ${missing.role} "${missing.name}"`,
              figure.id
            )
          );
        }
        return undefined;
      }

      if (binding.row !== undefined && binding.filter !== undefined) {
        findings.push(
          finding(
            FIGURES_RULES.schema,
            `figure "${figure.id}" csv binding cannot set both row and filter`,
            figure.id
          )
        );
        return undefined;
      }

      const selected: { index: number; row: Record<string, string> }[] = [];
      let scalarOutput = false;
      if (binding.row !== undefined) {
        if (binding.row < 0 || binding.row >= rows.length) {
          findings.push(
            finding(
              FIGURES_RULES.csvRow,
              `figure "${figure.id}" csv file ${normalized} row ${binding.row} is out of range (${rows.length} data row(s))`,
              figure.id
            )
          );
          return undefined;
        }
        selected.push({ index: binding.row, row: rows[binding.row] as Record<string, string> });
        scalarOutput = true;
      } else if (binding.filter !== undefined) {
        const filterColumn = binding.filter.column;
        const wanted = binding.filter.equals;
        for (let rowIndex = 0; rowIndex < rows.length; rowIndex++) {
          const row = rows[rowIndex] as Record<string, string>;
          if (row[filterColumn] === wanted) selected.push({ index: rowIndex, row });
        }
        if (selected.length === 0) {
          findings.push(
            finding(
              FIGURES_RULES.csvRow,
              `figure "${figure.id}" csv file ${normalized} has no row matching ${filterColumn} = ${formatValue(wanted)}`,
              figure.id
            )
          );
          return undefined;
        }
        scalarOutput = selected.length === 1;
      } else {
        if (rows.length === 0) {
          findings.push(
            finding(
              FIGURES_RULES.csvRow,
              `figure "${figure.id}" csv file ${normalized} has no data rows`,
              figure.id
            )
          );
          return undefined;
        }
        for (let rowIndex = 0; rowIndex < rows.length; rowIndex++) {
          selected.push({ index: rowIndex, row: rows[rowIndex] as Record<string, string> });
        }
        scalarOutput = false;
      }

      const values: number[] = [];
      let valueError = false;
      for (const selectedRow of selected) {
        const rawCell = selectedRow.row[binding.column] ?? '';
        const parsedValue = parseStrictNumber(trimSpaceTab(rawCell));
        if (parsedValue === null) {
          findings.push(
            finding(
              FIGURES_RULES.type,
              `figure "${figure.id}" csv column "${binding.column}" row ${selectedRow.index} is not a finite number`,
              figure.id
            )
          );
          valueError = true;
        } else {
          values.push(parsedValue);
        }
      }
      if (valueError) return undefined;

      let resolvedUnit: string | undefined;
      let resolvedCurrency: string | undefined;
      let metadataError = false;

      if (binding.unit_column !== undefined) {
        let rowUnit: string | undefined;
        let bad = false;
        for (const selectedRow of selected) {
          const cell = (selectedRow.row[binding.unit_column] ?? '').trim();
          if (cell.length === 0) {
            findings.push(
              finding(
                FIGURES_RULES.unit,
                `figure "${figure.id}" csv unit column "${binding.unit_column}" row ${selectedRow.index} is blank`,
                figure.id
              )
            );
            bad = true;
            continue;
          }
          if (figure.unit !== undefined) {
            if (cell !== figure.unit) {
              findings.push(
                finding(
                  FIGURES_RULES.unit,
                  `figure "${figure.id}" declares unit "${figure.unit}" but csv unit column "${binding.unit_column}" row ${selectedRow.index} is "${cell}"`,
                  figure.id
                )
              );
              bad = true;
            }
          } else if (rowUnit === undefined) {
            rowUnit = cell;
          } else if (cell !== rowUnit) {
            findings.push(
              finding(
                FIGURES_RULES.unit,
                `figure "${figure.id}" csv unit column "${binding.unit_column}" row ${selectedRow.index} is "${cell}", expected "${rowUnit}"`,
                figure.id
              )
            );
            bad = true;
          }
        }
        if (bad) {
          metadataError = true;
        } else {
          resolvedUnit = figure.unit ?? rowUnit;
        }
      } else {
        resolvedUnit = figure.unit;
      }

      if (binding.currency_column !== undefined) {
        let rowCurrency: string | undefined;
        let bad = false;
        for (const selectedRow of selected) {
          const cell = (selectedRow.row[binding.currency_column] ?? '').trim();
          if (cell.length === 0) {
            findings.push(
              finding(
                FIGURES_RULES.currency,
                `figure "${figure.id}" csv currency column "${binding.currency_column}" row ${selectedRow.index} is blank`,
                figure.id
              )
            );
            bad = true;
            continue;
          }
          if (figure.currency !== undefined) {
            if (cell !== figure.currency) {
              findings.push(
                finding(
                  FIGURES_RULES.currency,
                  `figure "${figure.id}" declares currency "${figure.currency}" but csv currency column "${binding.currency_column}" row ${selectedRow.index} is "${cell}"`,
                  figure.id
                )
              );
              bad = true;
            }
          } else if (rowCurrency === undefined) {
            rowCurrency = cell;
          } else if (cell !== rowCurrency) {
            findings.push(
              finding(
                FIGURES_RULES.currency,
                `figure "${figure.id}" csv currency column "${binding.currency_column}" row ${selectedRow.index} is "${cell}", expected "${rowCurrency}"`,
                figure.id
              )
            );
            bad = true;
          }
        }
        if (bad) {
          metadataError = true;
        } else {
          resolvedCurrency = figure.currency ?? rowCurrency;
        }
      } else {
        resolvedCurrency = figure.currency;
      }

      if (metadataError) return undefined;

      const resultValue: number | number[] = scalarOutput ? (values[0] as number) : values;
      if (binding.expected !== undefined) {
        const expected = binding.expected;
        let matches = false;
        if (scalarOutput) {
          const actual = values[0] as number;
          if (typeof expected === 'number') {
            matches = actual === expected;
          } else if (Array.isArray(expected)) {
            matches = expected.length === 1 && actual === expected[0];
          }
        } else if (Array.isArray(expected)) {
          matches =
            expected.length === values.length &&
            values.every((value, valueIndex) => value === expected[valueIndex]);
        }
        if (!matches) {
          findings.push(
            finding(
              FIGURES_RULES.csvValue,
              `figure "${figure.id}" csv value does not match expected: expected ${formatValue(expected)}, actual ${formatValue(resultValue)}`,
              figure.id
            )
          );
          return undefined;
        }
      }

      return {
        id: figure.id,
        ...(figure.label !== undefined ? { label: figure.label } : {}),
        mode: 'csv',
        value: resultValue,
        ...(resolvedUnit !== undefined ? { unit: resolvedUnit } : {}),
        ...(resolvedCurrency !== undefined ? { currency: resolvedCurrency } : {}),
        ...(figure.basis !== undefined ? { basis: figure.basis } : {}),
        provenance: {
          mode: 'csv',
          file: normalized,
          sha256: binding.sha256.toLowerCase(),
          column: binding.column,
          rows: selected.map((selectedRow) => selectedRow.index)
        }
      };
    };

    for (const entry of uniqueEntries) {
      if (entry.binding.mode === 'record') {
        const resolved = resolveRecordFigure(entry, entry.binding);
        if (resolved !== undefined) resolvedById.set(entry.id, resolved);
      } else if (entry.binding.mode === 'csv') {
        const resolved = resolveCsvFigure(entry, entry.binding);
        if (resolved !== undefined) resolvedById.set(entry.id, resolved);
      }
    }

    const derivedEntries: { entry: FigureEntry; binding: DerivedBinding }[] = [];
    for (const entry of uniqueEntries) {
      if (entry.binding.mode === 'derived') {
        derivedEntries.push({ entry, binding: entry.binding });
      }
    }

    const derivedById = new Map<string, FigureEntry>();
    for (const item of derivedEntries) derivedById.set(item.entry.id, item.entry);

    const derivedInputs = new Map<string, string[]>();
    const invalidDerived = new Set<string>();
    for (const item of derivedEntries) {
      const { entry, binding } = item;
      const inputs = binding.op === 'scale' ? [binding.input] : [...binding.inputs];
      derivedInputs.set(entry.id, inputs);

      const gaps: string[] = [];
      if (!nonBlank(entry.reasoning)) gaps.push('reasoning');
      if (!nonBlank(entry.falsifiable_by)) gaps.push('falsifiable_by');
      if (gaps.length > 0) {
        findings.push(
          finding(
            FIGURES_RULES.derivedMeta,
            `derived figure "${entry.id}" requires non-blank ${gaps.join(' and ')}`,
            entry.id
          )
        );
        invalidDerived.add(entry.id);
      }
      if (entry.basis !== undefined && entry.basis !== 'inferred') {
        findings.push(
          finding(
            FIGURES_RULES.derivedBasis,
            `derived figure "${entry.id}" basis must be "inferred"`,
            entry.id
          )
        );
        invalidDerived.add(entry.id);
      }
      const missingInputs: string[] = [];
      for (const input of inputs) {
        if (!knownIds.has(input) && !missingInputs.includes(input)) missingInputs.push(input);
      }
      for (const missing of missingInputs) {
        findings.push(
          finding(
            FIGURES_RULES.derivedRef,
            `derived figure "${entry.id}" references unknown figure "${missing}"`,
            entry.id
          )
        );
      }
      if (missingInputs.length > 0) invalidDerived.add(entry.id);
    }

    const visitState = new Map<string, 'visiting' | 'visited'>();
    const stack: string[] = [];
    const cyclic = new Set<string>();
    const visitDerived = (id: string): void => {
      visitState.set(id, 'visiting');
      stack.push(id);
      for (const input of derivedInputs.get(id) ?? []) {
        if (!derivedById.has(input)) continue;
        const state = visitState.get(input);
        if (state === 'visiting') {
          const start = stack.indexOf(input);
          if (start !== -1) {
            const cyclePath = [...stack.slice(start), input];
            for (const node of cyclePath.slice(0, -1)) cyclic.add(node);
            findings.push(
              finding(
                FIGURES_RULES.cycle,
                `derived figures form a cycle: ${cyclePath.join(' -> ')}`,
                input
              )
            );
          }
        } else if (state === undefined) {
          visitDerived(input);
        }
      }
      stack.pop();
      visitState.set(id, 'visited');
    };
    for (const item of derivedEntries) {
      if (!visitState.has(item.entry.id)) visitDerived(item.entry.id);
    }

    const triedDerived = new Set<string>();
    const evaluateDerived = (id: string): ResolvedFigure | undefined => {
      const existing = resolvedById.get(id);
      if (existing !== undefined) return existing;
      if (triedDerived.has(id)) return undefined;
      triedDerived.add(id);

      if (invalidDerived.has(id) || cyclic.has(id)) return undefined;
      const entry = derivedById.get(id);
      if (entry === undefined || entry.binding.mode !== 'derived') return undefined;
      const binding = entry.binding;
      const inputIds = derivedInputs.get(id) ?? [];
      const resolvedInputs: ResolvedFigure[] = [];
      for (const inputId of inputIds) {
        let inputFigure = resolvedById.get(inputId);
        if (inputFigure === undefined && derivedById.has(inputId)) {
          inputFigure = evaluateDerived(inputId);
        }
        if (inputFigure === undefined) return undefined;
        resolvedInputs.push(inputFigure);
      }

      const scalarInputs = (opName: string): [number, number] | null => {
        if (resolvedInputs.length !== 2) {
          findings.push(
            finding(
              FIGURES_RULES.derived,
              `derived figure "${entry.id}" ${opName} requires exactly two inputs`,
              entry.id
            )
          );
          return null;
        }
        const values: number[] = [];
        for (let inputIndex = 0; inputIndex < resolvedInputs.length; inputIndex++) {
          const inputValue = (resolvedInputs[inputIndex] as ResolvedFigure).value;
          if (typeof inputValue !== 'number') {
            findings.push(
              finding(
                FIGURES_RULES.derived,
                `derived figure "${entry.id}" ${opName} requires scalar inputs, but "${inputIds[inputIndex] ?? ''}" is a series`,
                entry.id
              )
            );
            return null;
          }
          values.push(inputValue);
        }
        return [values[0] as number, values[1] as number];
      };

      const additiveCompatibility = (
        opName: string
      ): { unit?: string; currency?: string } | null => {
        const carriedCurrencies = uniqueStrings(
          resolvedInputs.map((input) => input.currency)
        );
        const hasMissingCurrency = resolvedInputs.some((input) => input.currency === undefined);
        const carriedUnits = uniqueStrings(resolvedInputs.map((input) => input.unit));
        const hasMissingUnit = resolvedInputs.some((input) => input.unit === undefined);
        const currencyProblems: string[] = [];
        if (carriedCurrencies.length > 1) {
          currencyProblems.push(`inputs carry conflicting currencies (${carriedCurrencies.join(', ')})`);
        } else if (carriedCurrencies.length === 1 && hasMissingCurrency) {
          currencyProblems.push(
            `inputs mix currency "${carriedCurrencies[0]}" with an input carrying no currency`
          );
        }
        if (entry.currency !== undefined) {
          const off = carriedCurrencies.filter((value) => value !== entry.currency);
          if (off.length > 0) {
            currencyProblems.push(
              `declared currency "${entry.currency}" does not match input currency ${off.map((value) => `"${value}"`).join(', ')}`
            );
          } else if (hasMissingCurrency) {
            currencyProblems.push(
              `declared currency "${entry.currency}" requires every input to carry currency "${entry.currency}"`
            );
          }
        }
        const unitProblems: string[] = [];
        if (carriedUnits.length > 1) {
          unitProblems.push(`inputs carry conflicting units (${carriedUnits.join(', ')})`);
        } else if (carriedUnits.length === 1 && hasMissingUnit) {
          unitProblems.push(
            `inputs mix unit "${carriedUnits[0]}" with an input carrying no unit`
          );
        }
        if (entry.unit !== undefined) {
          const off = carriedUnits.filter((value) => value !== entry.unit);
          if (off.length > 0) {
            unitProblems.push(
              `declared unit "${entry.unit}" does not match input unit ${off.map((value) => `"${value}"`).join(', ')}`
            );
          } else if (hasMissingUnit) {
            unitProblems.push(
              `declared unit "${entry.unit}" requires every input to carry unit "${entry.unit}"`
            );
          }
        }
        let ok = true;
        if (currencyProblems.length > 0) {
          findings.push(
            finding(
              FIGURES_RULES.currency,
              `derived figure "${entry.id}" ${opName} currency mismatch: ${currencyProblems.join('; ')}`,
              entry.id
            )
          );
          ok = false;
        }
        if (unitProblems.length > 0) {
          findings.push(
            finding(
              FIGURES_RULES.unit,
              `derived figure "${entry.id}" ${opName} unit mismatch: ${unitProblems.join('; ')}`,
              entry.id
            )
          );
          ok = false;
        }
        if (!ok) return null;
        const resolvedUnit = entry.unit ?? carriedUnits[0];
        const resolvedCurrency = entry.currency ?? carriedCurrencies[0];
        return {
          ...(resolvedUnit !== undefined ? { unit: resolvedUnit } : {}),
          ...(resolvedCurrency !== undefined ? { currency: resolvedCurrency } : {})
        };
      };

      let value: number | readonly number[] = 0;
      let unit: string | undefined;
      let currency: string | undefined;

      if (binding.op === 'sum') {
        const metadata = additiveCompatibility('sum');
        if (metadata === null) return undefined;
        const flat: number[] = [];
        for (const input of resolvedInputs) {
          if (typeof input.value === 'number') {
            flat.push(input.value);
          } else {
            for (const item of input.value) flat.push(item);
          }
        }
        let total = 0;
        for (const item of flat) total += item;
        if (!Number.isFinite(total)) {
          findings.push(
            finding(
              FIGURES_RULES.derived,
              `derived figure "${entry.id}" sum result is not finite`,
              entry.id
            )
          );
          return undefined;
        }
        value = total;
        unit = metadata.unit;
        currency = metadata.currency;
      } else if (binding.op === 'diff') {
        const values = scalarInputs('diff');
        if (values === null) return undefined;
        const metadata = additiveCompatibility('diff');
        if (metadata === null) return undefined;
        const result = values[0] - values[1];
        if (!Number.isFinite(result)) {
          findings.push(
            finding(
              FIGURES_RULES.derived,
              `derived figure "${entry.id}" diff result is not finite`,
              entry.id
            )
          );
          return undefined;
        }
        value = result;
        unit = metadata.unit;
        currency = metadata.currency;
      } else if (binding.op === 'ratio') {
        const values = scalarInputs('ratio');
        if (values === null) return undefined;
        const firstCurrency = (resolvedInputs[0] as ResolvedFigure).currency;
        const secondCurrency = (resolvedInputs[1] as ResolvedFigure).currency;
        const currencyProblems: string[] = [];
        if (
          firstCurrency !== undefined &&
          secondCurrency !== undefined &&
          firstCurrency !== secondCurrency
        ) {
          currencyProblems.push(
            `inputs carry different currencies ("${firstCurrency}" and "${secondCurrency}")`
          );
        }
        if (entry.currency !== undefined) {
          if (firstCurrency !== undefined && firstCurrency !== entry.currency) {
            currencyProblems.push(
              `declared currency "${entry.currency}" does not match input currency "${firstCurrency}"`
            );
          }
          if (secondCurrency !== undefined && secondCurrency !== entry.currency) {
            currencyProblems.push(
              `declared currency "${entry.currency}" does not match input currency "${secondCurrency}"`
            );
          }
        }
        let ok = true;
        if (currencyProblems.length > 0) {
          findings.push(
            finding(
              FIGURES_RULES.currency,
              `derived figure "${entry.id}" ratio currency mismatch: ${uniqueStrings(currencyProblems).join('; ')}`,
              entry.id
            )
          );
          ok = false;
        }
        if (values[1] === 0) {
          findings.push(
            finding(
              FIGURES_RULES.derived,
              `derived figure "${entry.id}" ratio denominator is zero`,
              entry.id
            )
          );
          ok = false;
        }
        if (!ok) return undefined;
        const result = values[0] / values[1];
        if (!Number.isFinite(result)) {
          findings.push(
            finding(
              FIGURES_RULES.derived,
              `derived figure "${entry.id}" ratio result is not finite`,
              entry.id
            )
          );
          return undefined;
        }
        value = result;
        unit = entry.unit;
        currency = entry.currency;
      } else if (binding.op === 'percent') {
        const values = scalarInputs('percent');
        if (values === null) return undefined;
        const firstCurrency = (resolvedInputs[0] as ResolvedFigure).currency;
        const secondCurrency = (resolvedInputs[1] as ResolvedFigure).currency;
        const currencyProblems: string[] = [];
        if (
          (firstCurrency !== undefined || secondCurrency !== undefined) &&
          firstCurrency !== secondCurrency
        ) {
          currencyProblems.push(
            `inputs must carry the same currency (${firstCurrency ?? 'none'} and ${secondCurrency ?? 'none'})`
          );
        }
        if (
          entry.currency !== undefined &&
          firstCurrency !== undefined &&
          firstCurrency !== entry.currency
        ) {
          currencyProblems.push(
            `declared currency "${entry.currency}" does not match input currency "${firstCurrency}"`
          );
        }
        const unitProblems: string[] = [];
        const firstUnit = (resolvedInputs[0] as ResolvedFigure).unit;
        const secondUnit = (resolvedInputs[1] as ResolvedFigure).unit;
        if (firstUnit !== undefined && secondUnit !== undefined && firstUnit !== secondUnit) {
          unitProblems.push(`inputs carry different units ("${firstUnit}" and "${secondUnit}")`);
        }
        let ok = true;
        if (currencyProblems.length > 0) {
          findings.push(
            finding(
              FIGURES_RULES.currency,
              `derived figure "${entry.id}" percent currency mismatch: ${uniqueStrings(currencyProblems).join('; ')}`,
              entry.id
            )
          );
          ok = false;
        }
        if (unitProblems.length > 0) {
          findings.push(
            finding(
              FIGURES_RULES.unit,
              `derived figure "${entry.id}" percent unit mismatch: ${unitProblems.join('; ')}`,
              entry.id
            )
          );
          ok = false;
        }
        if (values[1] === 0) {
          findings.push(
            finding(
              FIGURES_RULES.derived,
              `derived figure "${entry.id}" percent denominator is zero`,
              entry.id
            )
          );
          ok = false;
        }
        if (!ok) return undefined;
        const result = (values[0] / values[1]) * 100;
        if (!Number.isFinite(result)) {
          findings.push(
            finding(
              FIGURES_RULES.derived,
              `derived figure "${entry.id}" percent result is not finite`,
              entry.id
            )
          );
          return undefined;
        }
        value = result;
        unit = entry.unit;
        currency = entry.currency;
      } else if (binding.op === 'scale') {
        const input = resolvedInputs[0] as ResolvedFigure;
        if (
          entry.currency !== undefined &&
          input.currency !== undefined &&
          input.currency !== entry.currency
        ) {
          findings.push(
            finding(
              FIGURES_RULES.currency,
              `derived figure "${entry.id}" declares currency "${entry.currency}" but input "${inputIds[0] ?? ''}" has currency "${input.currency}"`,
              entry.id
            )
          );
          return undefined;
        }
        const factor = binding.factor;
        if (typeof input.value === 'number') {
          const result = input.value * factor;
          if (!Number.isFinite(result)) {
            findings.push(
              finding(
                FIGURES_RULES.derived,
                `derived figure "${entry.id}" scale result is not finite`,
                entry.id
              )
            );
            return undefined;
          }
          value = result;
        } else {
          const scaled: number[] = [];
          for (const item of input.value) {
            const result = item * factor;
            if (!Number.isFinite(result)) {
              findings.push(
                finding(
                  FIGURES_RULES.derived,
                  `derived figure "${entry.id}" scale result is not finite`,
                  entry.id
                )
              );
              return undefined;
            }
            scaled.push(result);
          }
          value = scaled;
        }
        unit = entry.unit ?? input.unit;
        currency = entry.currency ?? input.currency;
      }

      const derivedFigure: ResolvedFigure = {
        id: entry.id,
        ...(entry.label !== undefined ? { label: entry.label } : {}),
        mode: 'derived',
        value,
        ...(unit !== undefined ? { unit } : {}),
        ...(currency !== undefined ? { currency } : {}),
        basis: 'inferred',
        provenance: {
          mode: 'derived',
          op: binding.op,
          inputs: inputIds,
          ...(binding.op === 'scale' ? { factor: binding.factor } : {}),
          reasoning: entry.reasoning ?? '',
          falsifiable_by: entry.falsifiable_by ?? ''
        }
      };
      resolvedById.set(id, derivedFigure);
      return derivedFigure;
    };

    for (const item of derivedEntries) {
      if (invalidDerived.has(item.entry.id) || cyclic.has(item.entry.id)) continue;
      evaluateDerived(item.entry.id);
    }

    figures = [];
    for (const entry of uniqueEntries) {
      const resolved = resolvedById.get(entry.id);
      if (resolved !== undefined) figures.push(resolved);
    }

    return {
      ok: !findings.some((item) => item.severity === 'error'),
      present,
      findings,
      figures
    };
  } catch (err) {
    if (findings.length === 0) {
      findings.push(
        finding(FIGURES_RULES.manifest, `figures check failed: ${errorMessage(err)}`)
      );
    }
    return {
      ok: false,
      present,
      findings,
      figures
    };
  }
}
