/**
 * publish/publish.ts: the public release projection.
 *
 * Turns an engine dataset (records keyed by kind, plus a source register and
 * a meta block carrying the dataset hash) into the citable file tier of
 * `deepepisteme.api/1.0`: one wrapper document per record, the sources the
 * records cite, per-kind indexes and bulk files, a manifest joining release
 * to commit to hash, checksums and a citation file. Hosting is not this
 * module's business: `buildReleaseTree` is pure over its inputs and
 * `writeReleaseTree` writes the same bytes to a directory a release
 * workflow later uploads unchanged.
 *
 * Project values (base URL, licence, deployment id, page host, release
 * naming) arrive as options, under deployment-level defaults the engine
 * carries in `deployment.publish`. Nothing here names a country, a host or
 * a file of one deployment.
 *
 * The split is the schema's: `claim` holds what the record asserts,
 * `envelope` what it stands on (the kernel claim envelope fields plus the
 * per-source support entries this module adds), `derived` what the build
 * computed. The per-kind allowlist is the kind's own schema shape: a field
 * the schema does not name fails the projection instead of reaching
 * readers, with two named exceptions (dataset-computed fields the caller
 * lists as derived, and the build-added `basis_derived`).
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { gzipSync, type ZlibOptions } from 'node:zlib';
import { deriveBasis, type BasisValue, type ConfidenceValue, type VerificationValue } from '../kernel/basis.ts';
import { project as canonicalProject } from '../kernel/canonical.ts';
import { missingSourceCitation } from '../kernel/envelope.ts';
import {
  convertRegister,
  type ExceptionRegister
} from '../kernel/exceptions.ts';
import { objectSchemaOf, type KindDefinition } from '../kernel/kinds.ts';

export const API_SCHEMA = 'deepepisteme.api/1.0';

export const SUPPORT_STATES = [
  'supported',
  'partly',
  'contradicted',
  'not-stated',
  'unreadable',
  'unchecked'
] as const;
export type SupportState = (typeof SUPPORT_STATES)[number];

const BASES: ReadonlySet<string> = new Set(['documented', 'reported', 'inferred', 'unsubstantiated']);
const DISPUTE_STATUSES: ReadonlySet<string> = new Set(['open', 'adopted', 'rejected']);

/** Claim envelope fields plus the fields this projection adds, in emitted order. */
export const ENVELOPE_FIELDS = [
  'basis',
  'basis_derived',
  'basis_override_reason',
  'confidence',
  'verification',
  'source_relation',
  'independence',
  'attributed_to',
  'reasoning',
  'falsifiable_by',
  'review',
  'disputes',
  'sources',
  'source_exception',
  'evidence',
  'support'
] as const;

const ENVELOPE_SOURCE_FIELDS: ReadonlySet<string> = new Set([
  'confidence',
  'basis',
  'verification',
  'attributed_to',
  'reasoning',
  'falsifiable_by',
  'basis_override_reason',
  'source_relation',
  'independence',
  'disputes',
  'review',
  'sources',
  'evidence'
]);

/** Dataset-computed fields converted into `derived` (or dropped) before the allowlist check. */
const DERIVED_SOURCE_FIELDS: ReadonlySet<string> = new Set([
  'interval',
  'restsOnOrigins',
  'encyclopediaOnly',
  'origins',
  'independentOrigins'
]);

const STANDARD_CSV_ENVELOPE_COLUMNS = [
  'basis',
  'confidence',
  'verification',
  'source_relation',
  'attributed_to',
  'sources',
  'source_count',
  'evidence_count',
  'dispute_count',
  'support_summary',
  'contested',
  'correction_count'
] as const;

export interface PublishLicense {
  id: string;
  url: string;
  attribution?: string;
}

/** Deployment-level publish defaults, carried on `deployment.publish`. */
export interface PublishDefaults {
  baseUrl?: string;
  pageBaseUrl?: string;
  deploymentId?: string;
  jurisdiction?: string;
  license?: PublishLicense;
  authorName?: string;
  affiliation?: string;
  tagPrefix?: string;
  exceptionRegisterFile?: string;
}

export interface PublishContext {
  deploymentName: string;
  translatedLocales: readonly string[];
  kinds: ReadonlyMap<string, KindDefinition>;
  claimKinds: ReadonlySet<string>;
  requiredSourceKinds: ReadonlySet<string>;
  cutoffMs: number;
  defaults?: PublishDefaults;
}

export interface CorrectionLineRef {
  id: string;
  decided?: string;
  intent?: string;
  outcome?: string;
  url: string;
}

export interface ProjectOptions {
  release?: string;
  baseUrl?: string;
  pageBaseUrl?: string;
  exceptions?: ExceptionRegister;
  derivedFields?: readonly string[];
  collectionNames?: Readonly<Record<string, string>>;
  sourceById?: ReadonlyMap<string, Record<string, unknown>>;
  correctionsFor?: (id: string) => readonly CorrectionLineRef[];
  correctionsRegisterUrl?: string | null;
}

export interface BuildReleaseOptions {
  release: string;
  kinds?: readonly string[];
  commit?: string | null;
  previous?: string | null;
  baseUrl?: string;
  pageBaseUrl?: string;
  deploymentId?: string;
  jurisdiction?: string;
  license?: PublishLicense;
  authorName?: string;
  affiliation?: string;
  tag?: string;
  datasetHash?: string;
  cutoff?: string;
  lockHash?: string | null;
  engineVersion?: string | null;
  engineCommit?: string | null;
  exceptions?: ExceptionRegister;
  derivedFields?: readonly string[];
  collectionNames?: Readonly<Record<string, string>>;
  corrections?: string | Buffer | null;
  /** Emit bulk/evidence-graph.jsonl.gz. Defaults to true. */
  graph?: boolean;
  /**
   * Previous release record hashes (`<kind>/<id>` to record_hash), for
   * changes.jsonl. When given (even empty), the changes file is emitted.
   */
  previousHashes?: ReadonlyMap<string, string>;
  /** The canonical dataset.json bytes, shipped as bulk/dataset.json.gz. */
  datasetBytes?: Buffer | string | null;
  /**
   * Refresh releases.json and v1/latest.json beside the tree when it sits
   * under a `v1/` directory. Defaults to true.
   */
  writePointers?: boolean;
  changelog?: string | null;
  codeLicense?: string | null;
  dataLicense?: string | null;
  doi?: string | null;
  conceptDoi?: string | null;
  hashLedgerRows?: readonly string[];
}

export interface WriteReleaseResult {
  outDir: string;
  release: string;
  files: readonly string[];
  counts: Readonly<Record<string, number>>;
  /** Pointer files refreshed beside the tree (releases.json, v1/latest.json), when the layout applied. */
  pointers: readonly string[];
}

function changesText(
  previousHashes: ReadonlyMap<string, string>,
  current: readonly { kind: string; id: string; record_hash: string }[]
): string {
  const now = new Map(current.map((e) => [`${e.kind}/${e.id}`, e.record_hash]));
  const lines: string[] = [];
  const ids = new Set([...previousHashes.keys(), ...now.keys()]);
  for (const id of [...ids].sort()) {
    const before = previousHashes.get(id);
    const after = now.get(id);
    if (before !== undefined && after === undefined) {
      lines.push(JSON.stringify({ id, change: 'removed', old_record_hash: before }));
    } else if (before === undefined && after !== undefined) {
      lines.push(JSON.stringify({ id, change: 'added', new_record_hash: after }));
    } else if (before !== after) {
      lines.push(JSON.stringify({ id, change: 'changed', old_record_hash: before, new_record_hash: after }));
    }
  }
  return lines.length ? lines.join('\n') + '\n' : '';
}

/**
 * Previous-release record hashes read back from a built tree: kind indexes
 * plus every `sources/{id}.json` record hash (sources have no index file).
 */
export function previousHashesFromTree(treeDir: string): { release: string; hashes: Map<string, string> } {
  const manifest = JSON.parse(readFileSync(join(treeDir, 'manifest.json'), 'utf8')) as {
    release?: string;
    kinds?: string[];
  };
  const hashes = new Map<string, string>();
  for (const kind of manifest.kinds ?? []) {
    const plural = pluralizeKind(kind);
    const indexPath = join(treeDir, plural, 'index.json');
    if (!existsSync(indexPath)) continue;
    const indexDoc = JSON.parse(readFileSync(indexPath, 'utf8')) as { data?: { id: string; record_hash: string }[] };
    for (const row of indexDoc.data ?? []) hashes.set(`${kind}/${row.id}`, row.record_hash);
  }
  const sourcesDir = join(treeDir, 'sources');
  if (existsSync(sourcesDir)) {
    for (const name of readdirSync(sourcesDir)) {
      if (!name.endsWith('.json')) continue;
      const doc = JSON.parse(readFileSync(join(sourcesDir, name), 'utf8')) as {
        data?: { id: string; record_hash: string };
      };
      if (doc.data?.id) hashes.set(`source/${doc.data.id}`, doc.data.record_hash);
    }
  }
  return { release: String(manifest.release ?? ''), hashes };
}

/**
 * Refresh releases.json (beside `v1/`) and v1/latest.json from the sibling
 * release manifests. Only applies when the tree sits directly under a
 * directory named `v1`; returns the pointer paths written.
 */
function writeReleasePointers(outDir: string, baseUrl: string): string[] {
  const v1Dir = dirname(outDir);
  if (resolve(v1Dir).split('/').pop() !== 'v1') return [];
  const entries: Record<string, unknown>[] = [];
  for (const entry of readdirSync(v1Dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const manifestPath = join(v1Dir, entry.name, 'manifest.json');
    if (!existsSync(manifestPath)) continue;
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
    entries.push({
      release: manifest.release,
      dataset_hash: manifest.dataset_hash,
      commit: manifest.commit,
      counts: manifest.counts,
      manifest: `${baseUrl.replace(/\/$/, '')}/v1/${String(manifest.release)}/manifest.json`
    });
  }
  entries.sort((a, b) => compareReleaseIds(String(b.release), String(a.release)));
  if (entries.length === 0) return [];
  const releasesPath = join(dirname(v1Dir), 'releases.json');
  const latestPath = join(v1Dir, 'latest.json');
  writeFileSync(releasesPath, JSON.stringify(entries, null, 2) + '\n', 'utf8');
  writeFileSync(latestPath, JSON.stringify({ release: entries[0]?.release }, null, 2) + '\n', 'utf8');
  return [releasesPath, latestPath];
}

export interface Publish {
  projectRecord(
    kind: string,
    record: Readonly<Record<string, unknown>>,
    options?: ProjectOptions
  ): Record<string, unknown>;
  projectSource(
    source: Readonly<Record<string, unknown>>,
    options?: { release?: string; baseUrl?: string }
  ): Record<string, unknown>;
  recordHash(kind: string, id: string, claim: unknown, envelope: unknown): string;
  envelopeHash(envelope: unknown): string;
  recordsRoot(entries: readonly { kind: string; id: string; record_hash: string }[]): string;
  buildReleaseTree(
    dataset: Readonly<Record<string, unknown>>,
    options: BuildReleaseOptions
  ): Map<string, Buffer>;
  writeReleaseTree(
    dataset: Readonly<Record<string, unknown>>,
    options: BuildReleaseOptions & { outDir: string; force?: boolean }
  ): WriteReleaseResult;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v !== '' ? v : undefined;
}

function arr(v: unknown): readonly unknown[] {
  return Array.isArray(v) ? v : [];
}

function isoDate(ms: unknown): string | null {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return null;
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
}

function sha256Hex(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

/** Canonical JSON bytes for hashing: the kernel projection (deep key sort). */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalProject(value), null, 2) + '\n';
}

export function recordHashOf(kind: string, id: string, claim: unknown, envelope: unknown): string {
  return `sha256:${sha256Hex(canonicalJson({ kind, id, claim, envelope }))}`;
}

export function envelopeHashOf(envelope: unknown): string {
  return `sha256:${sha256Hex(canonicalJson(envelope))}`;
}

const IRREGULAR_PLURALS: Readonly<Record<string, string>> = {
  person: 'people',
  child: 'children'
};

/** Release-id ordering: YYYY.MM[.N] compared numerically, so 2026.12.10 sorts after 2026.12.9. */
export function compareReleaseIds(a: string, b: string): number {
  const parts = (s: string): number[] => s.split('.').map((p) => Number.parseInt(p, 10) || 0);
  const pa = parts(a);
  const pb = parts(b);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/** Deterministic code-unit ordering, independent of host locale. */
export function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** The file-tier collection segment for one kind: `event` to `events`, `company` to `companies`. */
export function pluralizeKind(kind: string): string {
  const irregular = IRREGULAR_PLURALS[kind];
  if (irregular !== undefined) return irregular;
  if (/(s|x|z|ch|sh)$/.test(kind)) return `${kind}es`;
  if (/[^aeiou]y$/.test(kind)) return `${kind.slice(0, -1)}ies`;
  return `${kind}s`;
}

function slugifyDeploymentId(name: string): string {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return slug.length > 0 ? slug : 'deployment';
}

function disputeIsOpen(d: Record<string, unknown>): boolean {
  // A dispute with no status field is unresolved in the data as authored.
  return d.status === undefined || d.status === 'open';
}

/** Gzip with a fixed header timestamp, so identical inputs give identical bytes. */
function gzipDeterministic(bytes: Buffer): Buffer {
  const opts = { level: 9, mtime: 0 } as unknown as ZlibOptions;
  return gzipSync(bytes, opts);
}

function csvCell(v: unknown): string {
  if (v === null || v === undefined) return '';
  let s: string;
  if (typeof v === 'boolean') s = v ? 'true' : 'false';
  else if (Array.isArray(v)) s = v.map((x) => String(x)).join('|');
  else if (typeof v === 'object') s = JSON.stringify(v);
  else s = String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

interface CorrectionsInfo {
  lines: number;
  sha256: string;
  head: string;
  outcomes: Record<string, number>;
  byRecord: Map<string, Record<string, unknown>[]>;
  decisions: { id: string; outcome: string | null; lineHash: string }[];
  bytes: Buffer;
}

/**
 * Parse a corrections register text the way the tree mirrors it. The head is
 * the sha256 of the last line's bytes (without its line ending). Verifying
 * the register's own hash chain needs the register format's convention,
 * which lives with the register, not here.
 */
function parseCorrections(input: string | Buffer): CorrectionsInfo {
  const bytes = Buffer.isBuffer(input) ? input : Buffer.from(input, 'utf8');
  const text = bytes.toString('utf8');
  const rawLines = text.split(/\r?\n/).filter((l) => l.trim() !== '');
  const byRecord = new Map<string, Record<string, unknown>[]>();
  const decisions: CorrectionsInfo['decisions'] = [];
  const outcomes: Record<string, number> = {};
  let head = `sha256:${sha256Hex('')}`;
  rawLines.forEach((line, i) => {
    head = `sha256:${sha256Hex(line)}`;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(line) as Record<string, unknown>;
    } catch {
      throw new Error(`publish: corrections register line ${i + 1} is not JSON`);
    }
    if (str(parsed.id)) {
      decisions.push({ id: str(parsed.id) as string, outcome: str(parsed.outcome) ?? null, lineHash: head });
    }
    if (str(parsed.outcome)) {
      const key = str(parsed.outcome) as string;
      outcomes[key] = (outcomes[key] ?? 0) + 1;
    }
    const target = isRecord(parsed.target) ? parsed.target : null;
    const targetId =
      typeof parsed.target === 'string'
        ? parsed.target
        : target !== null && str(target.id)
          ? (str(target.id) as string)
          : str(parsed.target_id);
    if (targetId) {
      const list = byRecord.get(targetId) ?? [];
      list.unshift(parsed);
      byRecord.set(targetId, list);
    }
  });
  return { lines: rawLines.length, sha256: `sha256:${sha256Hex(bytes)}`, head, outcomes, byRecord, decisions, bytes };
}

export function createPublish(ctx: PublishContext): Publish {
  const defaults: PublishDefaults = ctx.defaults ?? {};

  function schemaKeys(kind: string): readonly string[] | null {
    const def = ctx.kinds.get(kind);
    if (!def) return null;
    try {
      return Object.keys(objectSchemaOf(def).shape);
    } catch {
      return null;
    }
  }

  function collectionOf(kind: string, collectionNames?: Readonly<Record<string, string>>): string {
    return collectionNames?.[kind] ?? pluralizeKind(kind);
  }

  function recordUrl(kind: string, id: string, o: ResolvedProject): string | undefined {
    if (!o.release) return undefined;
    return `${o.baseUrl}/v1/${o.release}/${collectionOf(kind, o.collectionNames)}/${id}.json`;
  }

  interface ResolvedProject {
    release?: string;
    baseUrl: string;
    pageBaseUrl?: string;
    exceptions?: ExceptionRegister;
    derivedFields: ReadonlySet<string>;
    collectionNames?: Readonly<Record<string, string>>;
    sourceById?: ReadonlyMap<string, Record<string, unknown>>;
    correctionsFor?: (id: string) => readonly CorrectionLineRef[];
    correctionsRegisterUrl?: string | null;
  }

  function resolveProject(options?: ProjectOptions, release?: string): ResolvedProject {
    return {
      ...(options?.release !== undefined || release !== undefined
        ? { release: options?.release ?? release }
        : {}),
      baseUrl: (options?.baseUrl ?? defaults.baseUrl ?? '').replace(/\/$/, ''),
      ...(options?.pageBaseUrl !== undefined || defaults.pageBaseUrl !== undefined
        ? { pageBaseUrl: (options?.pageBaseUrl ?? defaults.pageBaseUrl as string).replace(/\/$/, '') }
        : {}),
      ...(options?.exceptions !== undefined ? { exceptions: options.exceptions } : {}),
      derivedFields: new Set([...DERIVED_SOURCE_FIELDS, ...(options?.derivedFields ?? [])]),
      ...(options?.collectionNames !== undefined ? { collectionNames: options.collectionNames } : {}),
      ...(options?.sourceById !== undefined ? { sourceById: options.sourceById } : {}),
      ...(options?.correctionsFor !== undefined ? { correctionsFor: options.correctionsFor } : {}),
      correctionsRegisterUrl: options?.correctionsRegisterUrl ?? null
    };
  }

  function convertedExceptions(register?: ExceptionRegister) {
    return register !== undefined ? convertRegister(register, ctx.cutoffMs) : undefined;
  }

  function sourceSummary(source: Record<string, unknown>, o: ResolvedProject): Record<string, unknown> {
    const id = String(source.id ?? '');
    return {
      id,
      title: source.title ?? null,
      publisher: source.publisher ?? null,
      date: source.date ?? null,
      tier: source.tier ?? null,
      lang: source.lang ?? null,
      url: source.url ?? null,
      archive_url: source.archive_url ?? null,
      file: o.release ? `${o.baseUrl}/v1/${o.release}/sources/${id}.json` : undefined
    };
  }

  function derivedOf(record: Record<string, unknown>): Record<string, unknown> {
    const interval = isRecord(record.interval) ? record.interval : null;
    return {
      interval: interval
        ? {
            start_earliest: isoDate(interval.startEarliest),
            start_latest: isoDate(interval.startLatest),
            end_earliest: isoDate(interval.endEarliest),
            end_latest: isoDate(interval.endLatest),
            precision: interval.startPrecision ?? null,
            end_precision: interval.endPrecision ?? null,
            status: interval.status ?? null
          }
        : null,
      rests_on_origins:
        typeof record.restsOnOrigins === 'number'
          ? record.restsOnOrigins
          : typeof record.origins === 'number'
            ? record.origins
            : null,
      encyclopedia_only: record.encyclopediaOnly === true,
      ...(typeof record.independentOrigins === 'number'
        ? { independent_origins: record.independentOrigins }
        : {})
    };
  }

  function projectRecordFull(
    kind: string,
    record: Readonly<Record<string, unknown>>,
    o: ResolvedProject
  ): Record<string, unknown> {
    const def = ctx.kinds.get(kind);
    if (!def) throw new Error(`publish: the engine has no kind "${kind}"`);
    const id = str(record.id);
    if (!id) throw new Error(`publish: ${kind} record without an id`);

    const shape = schemaKeys(kind);
    const allowed = new Set<string>([
      ...(shape ?? []),
      ...ENVELOPE_SOURCE_FIELDS,
      'basis_derived',
      ...o.derivedFields
    ]);
    for (const key of Object.keys(record)) {
      if (!allowed.has(key)) {
        throw new Error(
          `publish: ${kind} "${id}" carries field "${key}", which the kind allowlist does not name`
        );
      }
    }

    if (kind === 'source') return projectSourceFull(record, o).record;

    const isClaim = ctx.claimKinds.has(kind);
    const bySuffix = ctx.translatedLocales.map((loc) => `_${loc}_by`);
    const isTranslationTierKey = (key: string): boolean => bySuffix.some((suf) => key.endsWith(suf));

    const orderedKeys = shape !== null ? shape : Object.keys(record);
    const claim: Record<string, unknown> = {};
    const translations: Record<string, string> = {};
    for (const key of orderedKeys) {
      if (!(key in record)) continue;
      if (key === 'id') continue;
      if (isTranslationTierKey(key)) {
        const loc = bySuffix.find((suf) => key.endsWith(suf)) as string;
        const base = key.slice(0, -loc.length);
        const tier = str(record[key]);
        if (tier) translations[`${base}.${loc.slice(1, -3)}`] = tier;
        continue;
      }
      if (isClaim && ENVELOPE_SOURCE_FIELDS.has(key)) continue;
      if (o.derivedFields.has(key)) continue;
      claim[key] = record[key];
    }
    // Fields present on the record but absent from a null shape still publish
    // (no shape means no allowlist to order by beyond the check above).
    if (shape === null) {
      for (const key of Object.keys(record)) {
        if (key in claim || key === 'id' || isTranslationTierKey(key)) continue;
        if (isClaim && ENVELOPE_SOURCE_FIELDS.has(key)) continue;
        if (o.derivedFields.has(key)) continue;
        claim[key] = record[key];
      }
    }

    const disputes = (arr(record.disputes) as Record<string, unknown>[]).filter(isRecord);
    for (const d of disputes) {
      if (d.status !== undefined && !DISPUTE_STATUSES.has(String(d.status))) {
        throw new Error(`publish: ${kind} "${id}" dispute has invalid status ${JSON.stringify(d.status)}`);
      }
    }

    let envelope: Record<string, unknown> | null = null;
    let envelopeHash: string | null = null;
    if (isClaim) {
      const confidence = (str(record.confidence) as ConfidenceValue | undefined) ?? 'B';
      const verification = (str(record.verification) as VerificationValue | undefined) ?? 'unflagged';
      if (!['A', 'B', 'C', 'D'].includes(confidence)) {
        throw new Error(`publish: ${kind} "${id}" confidence ${JSON.stringify(record.confidence)} is not A to D`);
      }
      const derivedBasis = deriveBasis(confidence, verification, undefined);
      const authored = str(record.basis);
      if (authored !== undefined && !BASES.has(authored)) {
        throw new Error(`publish: ${kind} "${id}" basis ${JSON.stringify(record.basis)} is not in the closed enum`);
      }
      const basis = (authored as BasisValue | undefined) ?? derivedBasis;

      const sources = arr(record.sources).filter((s): s is string => typeof s === 'string');
      const converted = convertedExceptions(o.exceptions);
      let sourceException: Record<string, unknown> | null = null;
      if (missingSourceCitation(kind, { id, sources }, converted, ctx.requiredSourceKinds.has(kind))) {
        const key = `${kind}:${id}`;
        const entry = o.exceptions?.sourceExceptions.get(key);
        const live = converted?.emptySources.has(key) ?? false;
        if (!live || !entry) {
          throw new Error(`publish: ${kind} "${id}" cites no source and carries no live exception`);
        }
        sourceException = {
          register: defaults.exceptionRegisterFile ?? null,
          entry: key,
          reason: entry.reason,
          expires: entry.expires
        };
      }

      envelope = {
        basis,
        basis_derived: derivedBasis,
        basis_override_reason: record.basis_override_reason ?? null,
        confidence,
        verification,
        source_relation: record.source_relation ?? null,
        independence: record.independence ?? null,
        attributed_to: record.attributed_to ?? null,
        reasoning: record.reasoning ?? null,
        falsifiable_by: record.falsifiable_by ?? null,
        review: record.review ?? null,
        disputes,
        sources,
        source_exception: sourceException,
        evidence: arr(record.evidence),
        support: sources.map((source) => ({
          source,
          state: 'unchecked' as SupportState,
          method: null,
          actor: null,
          checked_at: null,
          evidence: [] as number[]
        }))
      };
      envelopeHash = envelopeHashOf(envelope);

      if (o.sourceById) {
        for (const sid of sources) {
          if (!o.sourceById.get(sid)) {
            throw new Error(`publish: ${kind} "${id}" cites unknown source "${sid}"`);
          }
        }
        for (const d of disputes) {
          const sid = str(d.source);
          if (sid && !o.sourceById.get(sid)) {
            throw new Error(`publish: ${kind} "${id}" dispute cites unknown source "${sid}"`);
          }
        }
      }
    }

    const derived: Record<string, unknown> = derivedOf(record);
    if (isClaim) derived.contested = disputes.some(disputeIsOpen);

    const corrLines = o.correctionsFor?.(id) ?? [];
    const out: Record<string, unknown> = {
      kind,
      id,
      ...(recordUrl(kind, id, o) !== undefined ? { url: recordUrl(kind, id, o) } : {}),
      ...(o.pageBaseUrl !== undefined ? { page: `${o.pageBaseUrl}/e/${id}` } : {}),
      record_hash: recordHashOf(kind, id, claim, envelope),
      envelope_hash: envelopeHash,
      claim,
      envelope,
      translations,
      corrections: {
        count: corrLines.length,
        lines: corrLines,
        register: o.correctionsRegisterUrl ?? null
      },
      derived
    };
    if (isClaim && o.sourceById) {
      const envelopeSources = envelope !== null ? (arr(envelope.sources) as string[]) : [];
      out.sources = envelopeSources.map((sid) => {
        const source = o.sourceById?.get(sid);
        if (!source) throw new Error(`publish: ${kind} "${id}" cites unknown source "${sid}"`);
        const summary = sourceSummary(source, o);
        if (summary.file === undefined) delete summary.file;
        return summary;
      });
    }
    return out;
  }

  function projectSourceFull(
    source: Readonly<Record<string, unknown>>,
    o: ResolvedProject
  ): { record: Record<string, unknown>; body: Record<string, unknown> } {
    const id = str(source.id);
    if (!id) throw new Error('publish: source record without an id');
    const excerpt: Record<string, string> = {};
    const en = str(source.excerpt);
    if (en) excerpt.en = en;
    for (const loc of ctx.translatedLocales) {
      const v = str(source[`excerpt_${loc}`]);
      if (v) excerpt[loc] = v;
    }
    const body: Record<string, unknown> = {
      title: source.title ?? null,
      publisher: source.publisher ?? null,
      date: source.date ?? null,
      tier: source.tier ?? null,
      lang: source.lang ?? null,
      url: source.url ?? null,
      archive_url: source.archive_url ?? null
    };
    if (Object.keys(excerpt).length > 0) body.excerpt = excerpt;
    const record: Record<string, unknown> = {
      kind: 'source',
      id,
      ...(o.release ? { url: `${o.baseUrl}/v1/${o.release}/sources/${id}.json` } : {}),
      record_hash: `sha256:${sha256Hex(canonicalJson({ kind: 'source', id, source: body }))}`,
      source: body,
      cited_by: { count: 0, ids: [] }
    };
    return { record, body };
  }

  function projectSource(
    source: Readonly<Record<string, unknown>>,
    options?: { release?: string; baseUrl?: string }
  ): Record<string, unknown> {
    const o = resolveProject(
      options !== undefined
        ? {
            ...(options.release !== undefined ? { release: options.release } : {}),
            ...(options.baseUrl !== undefined ? { baseUrl: options.baseUrl } : {})
          }
        : undefined
    );
    return projectSourceFull(source, o).record;
  }

  function wrap(
    o: ResolvedProject & {
      releaseId: string;
      datasetHashPrefixed: string;
      commit: string | null;
      license: Required<PublishLicense>;
      deploymentId: string;
      jurisdiction: string;
    },
    data: unknown,
    page?: { limit: number; next: string | null; total: number }
  ): Record<string, unknown> {
    const out: Record<string, unknown> = {
      schema: API_SCHEMA,
      deployment: { id: o.deploymentId, name: ctx.deploymentName, jurisdiction: o.jurisdiction },
      release: {
        id: o.releaseId,
        dataset_hash: o.datasetHashPrefixed,
        commit: o.commit,
        doi: null,
        concept_doi: null,
        manifest: `${o.baseUrl}/v1/${o.releaseId}/manifest.json`
      },
      license: o.license,
      data
    };
    if (page !== undefined) out.page = page;
    return out;
  }

  function buildReleaseTree(
    dataset: Readonly<Record<string, unknown>>,
    options: BuildReleaseOptions
  ): Map<string, Buffer> {
    if (!/^\d{4}\.\d{2}(\.\d+)?$/.test(options.release)) {
      throw new Error(`publish: release id "${options.release}" must look like YYYY.MM or YYYY.MM.N`);
    }
    const release = options.release;
    const o = resolveProject(
      {
        release,
        ...(options.baseUrl !== undefined ? { baseUrl: options.baseUrl } : {}),
        ...(options.pageBaseUrl !== undefined ? { pageBaseUrl: options.pageBaseUrl } : {}),
        ...(options.exceptions !== undefined ? { exceptions: options.exceptions } : {}),
        ...(options.derivedFields !== undefined ? { derivedFields: options.derivedFields } : {}),
        ...(options.collectionNames !== undefined ? { collectionNames: options.collectionNames } : {})
      },
      release
    );

    const meta = isRecord(dataset.meta) ? dataset.meta : {};
    const rawHash = str(options.datasetHash ?? meta.datasetHash) ?? '';
    if (!rawHash) throw new Error('publish: dataset has no datasetHash (meta.datasetHash or options.datasetHash)');
    const datasetHashPrefixed = rawHash.startsWith('sha256:') ? rawHash : `sha256:${rawHash}`;

    const sourceRows = (
      Array.isArray(dataset.source) ? dataset.source : Array.isArray(dataset.sources) ? dataset.sources : []
    ) as Record<string, unknown>[];
    const sourceById = new Map<string, Record<string, unknown>>(
      sourceRows.filter((s) => str(s.id)).map((s) => [String(s.id), s])
    );

    const correctionsInfo =
      options.corrections !== undefined && options.corrections !== null
        ? parseCorrections(options.corrections)
        : null;
    const correctionsFor = (id: string): CorrectionLineRef[] => {
      const lines = correctionsInfo?.byRecord.get(id) ?? [];
      return lines.map((line) => {
        const lineId = str(line.id) ?? '';
        return {
          id: lineId,
          ...(str(line.decided) ? { decided: str(line.decided) } : {}),
          ...(str(line.intent) ? { intent: str(line.intent) } : {}),
          ...(str(line.outcome) ? { outcome: str(line.outcome) } : {}),
          url: `${o.baseUrl}/v1/${release}/corrections/${lineId}.json`
        };
      });
    };

    const projectOpts: ResolvedProject = {
      ...o,
      sourceById,
      correctionsFor,
      correctionsRegisterUrl: correctionsInfo ? `${o.baseUrl}/v1/${release}/corrections.jsonl` : null
    };

    let kindNames: readonly string[];
    if (options.kinds !== undefined) {
      kindNames = options.kinds;
      for (const kind of kindNames) {
        if (!ctx.kinds.get(kind)) throw new Error(`publish: the engine has no kind "${kind}"`);
        if (kind === 'source') {
          throw new Error('publish: kind "source" is published implicitly from the sources the records cite');
        }
      }
    } else {
      kindNames = [...ctx.kinds.keys()].filter(
        (kind) => ctx.claimKinds.has(kind) && Array.isArray(dataset[kind]) && (dataset[kind] as unknown[]).length > 0
      );
    }

    const license: Required<PublishLicense> = {
      id: options.license?.id ?? defaults.license?.id ?? 'CC-BY-4.0',
      url:
        options.license?.url ??
        defaults.license?.url ??
        'https://creativecommons.org/licenses/by/4.0/',
      attribution:
        options.license?.attribution ??
        defaults.license?.attribution ??
        `${ctx.deploymentName} dataset release ${release}, CC BY 4.0`
    };
    const deploymentId = options.deploymentId ?? defaults.deploymentId ?? slugifyDeploymentId(ctx.deploymentName);
    const jurisdiction = options.jurisdiction ?? defaults.jurisdiction ?? ctx.deploymentName;
    const wrapCtx = {
      ...projectOpts,
      releaseId: release,
      datasetHashPrefixed,
      commit: options.commit ?? null,
      license,
      deploymentId,
      jurisdiction
    };

    const files = new Map<string, Buffer>();
    const counts: Record<string, number> = {};
    const basisCounts: Record<string, number> = {
      documented: 0,
      reported: 0,
      inferred: 0,
      unsubstantiated: 0
    };
    const supportCounts: Record<string, number> = {};
    const disputeCounts = { open: 0, adopted: 0, rejected: 0 };
    let reviewedHuman = 0;
    let reviewedAgent = 0;
    const hashEntries: { kind: string; id: string; record_hash: string }[] = [];

    // Cited sources, gathered over the projected records below.
    const includedSources = new Set<string>();
    const citedBy = new Map<string, string[]>();
    const graphRecords: Record<string, unknown>[] = [];

    for (const kind of kindNames) {
      const plural = collectionOf(kind, options.collectionNames);
      const rows = (Array.isArray(dataset[kind]) ? dataset[kind] : []) as Record<string, unknown>[];
      const sorted = [...rows].sort((a, b) => compareCodeUnits(String(a.id ?? ''), String(b.id ?? '')));
      const records = sorted.map((row) => projectRecordFull(kind, row, projectOpts));
      counts[plural] = records.length;

      for (const rec of records) {
        hashEntries.push({ kind, id: String(rec.id), record_hash: String(rec.record_hash) });
        const env = isRecord(rec.envelope) ? rec.envelope : null;
        if (env) {
          basisCounts[String(env.basis)] = (basisCounts[String(env.basis)] ?? 0) + 1;
          for (const s of arr(env.support) as Record<string, unknown>[]) {
            const state = String(s.state);
            supportCounts[state] = (supportCounts[state] ?? 0) + 1;
          }
          for (const d of arr(env.disputes) as Record<string, unknown>[]) {
            if (d.status === 'adopted') disputeCounts.adopted++;
            else if (d.status === 'rejected') disputeCounts.rejected++;
            else disputeCounts.open++;
          }
          const review = isRecord(env.review) ? env.review : null;
          if (review?.actor === 'human') reviewedHuman++;
          else if (review?.actor === 'agent') reviewedAgent++;
          for (const sid of arr(env.sources) as string[]) {
            includedSources.add(sid);
            citedBy.set(sid, [...(citedBy.get(sid) ?? []), `${kind}/${rec.id}`]);
          }
          for (const d of arr(env.disputes) as Record<string, unknown>[]) {
            if (str(d.source)) includedSources.add(str(d.source) as string);
          }
        } else {
          const claimSources = arr((rec.claim as Record<string, unknown>)?.sources);
          for (const sid of claimSources) {
            if (typeof sid !== 'string') continue;
            includedSources.add(sid);
            citedBy.set(sid, [...(citedBy.get(sid) ?? []), `${kind}/${rec.id}`]);
          }
        }
        graphRecords.push(rec);
        files.set(`${plural}/${rec.id}.json`, Buffer.from(JSON.stringify(wrap(wrapCtx, rec), null, 2) + '\n', 'utf8'));
      }

      const indexRows = records.map((rec) => {
        const env = isRecord(rec.envelope) ? rec.envelope : null;
        const claim = isRecord(rec.claim) ? rec.claim : {};
        const label =
          [claim.title_en, claim.title, claim.name_en, claim.name, claim.label_en, claim.label].find(
            (v) => typeof v === 'string' && v !== ''
          ) ?? rec.id;
        return {
          id: rec.id,
          record_hash: rec.record_hash,
          ...(env ? { basis: env.basis, confidence: env.confidence } : {}),
          label,
          url: rec.url ?? null
        };
      });
      files.set(
        `${plural}/index.json`,
        Buffer.from(
          JSON.stringify(
            wrap(wrapCtx, indexRows, { limit: indexRows.length, next: null, total: indexRows.length }),
            null,
            2
          ) + '\n',
          'utf8'
        )
      );

      const jsonl = records.map((rec) => JSON.stringify(wrap(wrapCtx, rec))).join('\n') + (records.length ? '\n' : '');
      files.set(`bulk/${plural}.jsonl.gz`, gzipDeterministic(Buffer.from(jsonl, 'utf8')));

      const claimColumns: string[] = [];
      for (const rec of records) {
        const claim = isRecord(rec.claim) ? rec.claim : {};
        for (const key of Object.keys(claim)) {
          if (!claimColumns.includes(key)) claimColumns.push(key);
        }
      }
      const isClaimKind = ctx.claimKinds.has(kind);
      const columns = [
        'kind',
        'id',
        'record_hash',
        ...claimColumns,
        ...(isClaimKind ? STANDARD_CSV_ENVELOPE_COLUMNS : []),
        'url'
      ];
      const csvLines = records.map((rec) => {
        const claim = isRecord(rec.claim) ? rec.claim : {};
        const env = isRecord(rec.envelope) ? rec.envelope : null;
        const values: Record<string, unknown> = { kind: rec.kind, id: rec.id, record_hash: rec.record_hash, url: rec.url ?? '' };
        for (const col of claimColumns) values[col] = claim[col];
        if (env) {
          const supportSummary = (arr(env.support) as Record<string, unknown>[])
            .reduce<Record<string, number>>((m, s) => {
              const state = String(s.state);
              m[state] = (m[state] ?? 0) + 1;
              return m;
            }, {});
          values.basis = env.basis;
          values.confidence = env.confidence;
          values.verification = env.verification;
          values.source_relation = env.source_relation ?? '';
          values.attributed_to = env.attributed_to ?? '';
          values.sources = env.sources;
          values.source_count = arr(env.sources).length;
          values.evidence_count = arr(env.evidence).length;
          values.dispute_count = arr(env.disputes).length;
          values.support_summary = Object.entries(supportSummary)
            .map(([k, n]) => `${k}:${n}`)
            .join('|');
          values.contested = (rec.derived as Record<string, unknown>)?.contested;
          values.correction_count = (rec.corrections as Record<string, unknown>)?.count;
        }
        return columns.map((c) => csvCell(values[c])).join(',');
      });
      const csvText = [columns.join(','), ...csvLines].join('\n') + '\n';
      files.set(`bulk/${plural}.csv.gz`, gzipDeterministic(Buffer.from(csvText, 'utf8')));
      files.set(
        `bulk/${plural}.csv-metadata.json`,
        Buffer.from(
          JSON.stringify(
            {
              '@context': 'http://www.w3.org/ns/csvw',
              license: license.url,
              release,
              tables: [
                {
                  url: `${plural}.csv`,
                  tableSchema: {
                    columns: columns.map((name) => ({
                      name,
                      datatype:
                        name === 'contested'
                          ? 'boolean'
                          : name === 'source_count' ||
                              name === 'evidence_count' ||
                              name === 'dispute_count' ||
                              name === 'correction_count'
                            ? 'integer'
                            : 'string'
                    }))
                  }
                }
              ]
            },
            null,
            2
          ) + '\n',
          'utf8'
        )
      );
    }

    // Sources the records cite. Fields outside the source projection (notes,
    // glosses, translation tiers) do not publish.
    const sourceRecords: Record<string, unknown>[] = [];
    for (const sid of [...includedSources].sort()) {
      const source = sourceById.get(sid);
      if (!source) throw new Error(`publish: cited source "${sid}" is not in the dataset`);
      const { record } = projectSourceFull(source, projectOpts);
      const ids = (citedBy.get(sid) ?? []).sort();
      const full: Record<string, unknown> = { ...record, cited_by: { count: ids.length, ids } };
      sourceRecords.push(full);
      hashEntries.push({ kind: 'source', id: sid, record_hash: String(full.record_hash) });
      files.set(`sources/${sid}.json`, Buffer.from(JSON.stringify(wrap(wrapCtx, full), null, 2) + '\n', 'utf8'));
    }
    counts.sources = sourceRecords.length;

    // Evidence graph: nodes for every shipped record, source, evidence
    // passage and correction decision, edges for cites, support, disputes,
    // rests_on, passage_of, republished_by, decided and the domain links.
    // Every endpoint resolves inside this tree: domain edges are emitted
    // only when the record they name shipped in this release. Passage
    // nodes carry no passage text, so the graph stays small. Lineage steps
    // beyond the originator become republished_by self-edges on the passage
    // carrying publisher, url and step, because lineage steps are not
    // records or sources with nodes of their own.
    let graphRel: string | null = null;
    if (options.graph !== false) {
      const shipped = new Map<string, Set<string>>();
      const idKinds = new Map<string, string[]>();
      for (const rec of graphRecords) {
        const kind = String(rec.kind);
        const id = String(rec.id);
        if (!shipped.has(kind)) shipped.set(kind, new Set());
        shipped.get(kind)?.add(id);
        idKinds.set(id, [...(idKinds.get(id) ?? []), kind]);
      }
      const has = (kind: string, id: string): boolean => shipped.get(kind)?.has(id) ?? false;
      const sourcePub = new Map(
        sourceRecords.map((s) => [String(s.id), isRecord(s.source) ? s.source : {}] as const)
      );
      const nodes: Record<string, unknown>[] = [];
      const edges: Record<string, unknown>[] = [];
      for (const rec of graphRecords) {
        nodes.push({ type: 'node', kind: rec.kind, id: rec.id, record_hash: rec.record_hash });
      }
      for (const src of sourceRecords) {
        nodes.push({ type: 'node', kind: 'source', id: src.id, record_hash: src.record_hash });
      }
      for (const decision of correctionsInfo?.decisions ?? []) {
        nodes.push({ type: 'node', kind: 'decision', id: decision.id, line_hash: decision.lineHash });
      }
      for (const rec of graphRecords) {
        const kind = String(rec.kind);
        const id = String(rec.id);
        const ref = `${kind}/${id}`;
        const claim = isRecord(rec.claim) ? rec.claim : {};
        const env = isRecord(rec.envelope) ? rec.envelope : null;
        if (env) {
          for (const sid of arr(env.sources) as string[]) {
            edges.push({ type: 'edge', relation: 'cites', from: ref, to: `source/${sid}` });
          }
          for (const s of arr(env.support) as Record<string, unknown>[]) {
            edges.push({
              type: 'edge',
              relation: 'supports',
              from: ref,
              to: `source/${String(s.source)}`,
              state: s.state ?? null,
              method: s.method ?? null,
              actor: s.actor ?? null
            });
          }
          for (const d of arr(env.disputes) as Record<string, unknown>[]) {
            if (str(d.source)) {
              edges.push({
                type: 'edge',
                relation: 'disputes',
                from: ref,
                to: `source/${str(d.source)}`,
                status: str(d.status) ?? null
              });
            }
          }
          const evidence = arr(env.evidence).filter(isRecord) as Record<string, unknown>[];
          evidence.forEach((entry, n) => {
            const passageId = `${ref}#e${n}`;
            nodes.push({
              type: 'node',
              kind: 'passage',
              id: passageId,
              passage_type: entry.passage_type ?? null,
              locator: entry.locator ?? null,
              retrieved_at: entry.retrieved_at ?? null,
              ...(str(entry.capture_url)
                ? { capture_url: entry.capture_url }
                : { capture_missing: str(entry.capture_missing) ?? null })
            });
            edges.push({ type: 'edge', relation: 'rests_on', from: ref, to: passageId });
            const lineage = arr(entry.lineage).filter(isRecord) as Record<string, unknown>[];
            const capture = str(entry.capture_url);
            const originUrl = str(lineage[0]?.url);
            let matched: string | null = null;
            for (const sid of arr(env.sources) as string[]) {
              const sp = sourcePub.get(sid);
              if (!sp) continue;
              if (
                (capture !== undefined && (sp.url === capture || sp.archive_url === capture)) ||
                (originUrl !== undefined && sp.url === originUrl)
              ) {
                matched = sid;
                break;
              }
            }
            if (matched !== null) {
              edges.push({ type: 'edge', relation: 'passage_of', from: passageId, to: `source/${matched}` });
            }
            lineage.slice(1).forEach((step, i) => {
              edges.push({
                type: 'edge',
                relation: 'republished_by',
                from: passageId,
                to: passageId,
                publisher: step.publisher ?? null,
                ...(str(step.url) ? { url: step.url } : {}),
                step: i + 1
              });
            });
          });
          for (const line of correctionsInfo?.byRecord.get(id) ?? []) {
            const lineId = str(line.id);
            if (lineId) {
              edges.push({
                type: 'edge',
                relation: 'decided',
                from: ref,
                to: lineId,
                outcome: str(line.outcome) ?? null
              });
            }
          }
        }
        const holder = str(claim.holder);
        if (holder && has('person', holder)) {
          edges.push({ type: 'edge', relation: 'holds', from: `person/${holder}`, to: ref });
        }
        const roleId = str(claim.role);
        if (roleId && has('role', roleId)) {
          edges.push({ type: 'edge', relation: 'of_role', from: ref, to: `role/${roleId}` });
        }
        for (const actor of arr(claim.actors)) {
          if (typeof actor === 'string' && has('person', actor)) {
            edges.push({ type: 'edge', relation: 'actor_in', from: ref, to: `person/${actor}` });
          }
        }
        for (const inst of arr(claim.institutions)) {
          if (typeof inst === 'string' && has('institution', inst)) {
            edges.push({ type: 'edge', relation: 'institution_in', from: ref, to: `institution/${inst}` });
          }
        }
        for (const relation of ['from', 'to'] as const) {
          const endpoint = str(claim[relation]);
          if (!endpoint) continue;
          const kinds = idKinds.get(endpoint) ?? [];
          if (kinds.length === 1) {
            edges.push({ type: 'edge', relation, from: ref, to: `${kinds[0]}/${endpoint}` });
          }
        }
      }
      nodes.sort((a, b) => compareCodeUnits(`${String(a.kind)}\0${String(a.id)}`, `${String(b.kind)}\0${String(b.id)}`));
      const edgeKey = (e: Record<string, unknown>): string =>
        [e.relation, e.from, e.to, e.state ?? '', e.status ?? '', e.outcome ?? '', e.publisher ?? '', e.step ?? '']
          .map(String)
          .join('\0');
      edges.sort((a, b) => compareCodeUnits(edgeKey(a), edgeKey(b)));
      const graphText = [...nodes, ...edges].map((l) => JSON.stringify(l)).join('\n') + (nodes.length || edges.length ? '\n' : '');
      files.set('bulk/evidence-graph.jsonl.gz', gzipDeterministic(Buffer.from(graphText, 'utf8')));
      graphRel = 'bulk/evidence-graph.jsonl.gz';
    }

    if (options.datasetBytes) {
      const bytes = Buffer.isBuffer(options.datasetBytes)
        ? options.datasetBytes
        : Buffer.from(options.datasetBytes, 'utf8');
      files.set('bulk/dataset.json.gz', gzipDeterministic(bytes));
    }

    if (options.previousHashes) {
      files.set('changes.jsonl', Buffer.from(changesText(options.previousHashes, hashEntries), 'utf8'));
    }

    if (options.changelog) files.set('api-changelog.md', Buffer.from(options.changelog, 'utf8'));
    if (options.codeLicense) files.set('LICENSE', Buffer.from(options.codeLicense, 'utf8'));
    if (options.dataLicense) files.set('data/LICENSE', Buffer.from(options.dataLicense, 'utf8'));
    if (correctionsInfo) files.set('corrections.jsonl', correctionsInfo.bytes);

    const year = release.slice(0, 4);
    const month = release.slice(5, 7);
    const authorName = options.authorName ?? defaults.authorName ?? ctx.deploymentName;
    const citationLines = [
      'cff-version: 1.2.0',
      'message: "If you use this dataset, please cite it as below."',
      'type: dataset',
      `title: ${ctx.deploymentName} dataset`,
      `version: ${release}`,
      `date-released: ${year}-${month}-01`,
      'authors:',
      `  - name: ${authorName}`,
      ...(options.affiliation ?? defaults.affiliation
        ? [`    affiliation: ${options.affiliation ?? defaults.affiliation}`]
        : []),
      `license: ${license.id}`,
      ...(o.baseUrl ? [`url: "${o.baseUrl}/v1/${release}/"`] : []),
      `abstract: "Release ${release} of the ${ctx.deploymentName} dataset, schema deepepisteme.api/1.0."`,
      ''
    ];
    files.set('CITATION.cff', Buffer.from(citationLines.join('\n'), 'utf8'));

    const metaReview = isRecord(meta.review) ? meta.review : {};
    const cutoff =
      options.cutoff ??
      (typeof meta.cutoff === 'number'
        ? isoDate(meta.cutoff)
        : typeof meta.cutoff === 'string'
          ? meta.cutoff
          : isoDate(ctx.cutoffMs));

    const rootHash = `sha256:${sha256Hex(hashEntries
      .map((e) => `${e.kind}/${e.id} ${e.record_hash}`)
      .sort()
      .map((l) => `${l}\n`)
      .join(''))}`;

    const manifestFiles = [...files.entries()]
      .map(([path, bytes]) => ({ path, bytes: bytes.length, sha256: sha256Hex(bytes) }))
      .sort((a, b) => compareCodeUnits(a.path, b.path));

    const manifest: Record<string, unknown> = {
      schema: API_SCHEMA,
      release,
      previous: options.previous ?? null,
      tag: options.tag ?? `${defaults.tagPrefix ?? 'data-'}${release}`,
      commit: options.commit ?? null,
      cutoff,
      dataset_hash: datasetHashPrefixed,
      records_root: rootHash,
      lock_hash: options.lockHash ?? null,
      engine: {
        name: 'deepepisteme',
        version: options.engineVersion ?? null,
        commit: options.engineCommit ?? null
      },
      kinds: [...kindNames],
      counts,
      basis_counts: basisCounts,
      review: {
        reviewed_human: reviewedHuman,
        reviewed_agent: reviewedAgent,
        independent: typeof metaReview.independent === 'number' ? metaReview.independent : 0
      },
      support_counts: supportCounts,
      disputes: disputeCounts,
      corrections: correctionsInfo
        ? {
            lines: correctionsInfo.lines,
            sha256: correctionsInfo.sha256,
            head: correctionsInfo.head,
            outcomes: correctionsInfo.outcomes
          }
        : null,
      graph: graphRel,
      files: manifestFiles,
      doi: options.doi ?? null,
      concept_doi: options.conceptDoi ?? null,
      hash_ledger_rows: [...(options.hashLedgerRows ?? [])],
      withdrawn: []
    };
    files.set('manifest.json', Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf8'));

    const byPath = [...files.entries()].sort((a, b) => compareCodeUnits(a[0] as string, b[0] as string));
    const sumText = byPath.map(([path, bytes]) => `${sha256Hex(bytes)}  ${path}`).join('\n') + '\n';
    files.set('SHA256SUMS', Buffer.from(sumText, 'utf8'));

    return files;
  }

  function writeReleaseTree(
    dataset: Readonly<Record<string, unknown>>,
    options: BuildReleaseOptions & { outDir: string; force?: boolean }
  ): WriteReleaseResult {
    const files = buildReleaseTree(dataset, options);
    const outDir = resolve(options.outDir);
    if (outDir === resolve('/')) throw new Error('publish: refusing to write a release tree at the filesystem root');
    if (existsSync(outDir)) {
      if (!statSync(outDir).isDirectory()) throw new Error(`publish: ${outDir} exists and is not a directory`);
      if (options.force !== true) {
        throw new Error(
          `publish: ${outDir} already exists; pass force to rebuild it (published releases are immutable)`
        );
      }
      rmSync(outDir, { recursive: true, force: true });
    }
    mkdirSync(outDir, { recursive: true });
    for (const [path, bytes] of [...files.entries()].sort((a, b) => compareCodeUnits(a[0] as string, b[0] as string))) {
      const target = join(outDir, path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, bytes);
    }
    const manifest = JSON.parse(files.get('manifest.json')?.toString('utf8') ?? '{}') as {
      counts?: Record<string, number>;
    };
    const pointers =
      options.writePointers === false
        ? []
        : writeReleasePointers(outDir, options.baseUrl ?? defaults.baseUrl ?? '');
    return {
      outDir,
      release: options.release,
      files: [...files.keys()].sort(),
      counts: manifest.counts ?? {},
      pointers
    };
  }

  const publish: Publish = {
    projectRecord: (kind: string, record: Readonly<Record<string, unknown>>, options?: ProjectOptions) =>
      projectRecordFull(kind, record, resolveProject(options)),
    projectSource,
    recordHash: recordHashOf,
    envelopeHash: envelopeHashOf,
    recordsRoot: (entries: readonly { kind: string; id: string; record_hash: string }[]) =>
      `sha256:${sha256Hex(entries
        .map((e) => `${e.kind}/${e.id} ${e.record_hash}`)
        .sort()
        .map((l) => `${l}\n`)
        .join(''))}`,
    buildReleaseTree,
    writeReleaseTree
  };
  return Object.freeze(publish);
}
