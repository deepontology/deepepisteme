/**
 * publish/verify.ts: recompute every promise a release tree makes, from the
 * tree alone.
 *
 * No network, no dataset, no engine instance: the canonical sort below is a
 * second implementation on purpose, so a builder bug that both writes and
 * checks the same wrong hash still fails here. Works for any tree the
 * builder emits, whatever kinds it shipped: the manifest names them.
 */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { gunzipSync } from 'node:zlib';
import {
  API_SCHEMA,
  ENVELOPE_FIELDS,
  SUPPORT_STATES,
  pluralizeKind
} from './publish.ts';

const BASES: ReadonlySet<string> = new Set(['documented', 'reported', 'inferred', 'unsubstantiated']);
const DISPUTE_STATUSES: ReadonlySet<string> = new Set(['open', 'adopted', 'rejected']);
const ENVELOPE_FIELD_SET: ReadonlySet<string> = new Set(ENVELOPE_FIELDS);
const DERIVED_KEYS: ReadonlySet<string> = new Set(['interval', 'restsOnOrigins', 'encyclopediaOnly', 'origins']);

/** Deep key sort, arrays in order. Mirrors the kernel canonical projection. */
function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    const record = value as Record<string, unknown>;
    for (const key of Object.keys(record).sort()) out[key] = sortKeys(record[key]);
    return out;
  }
  return value;
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value), null, 2) + '\n';
}

function sha256Hex(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function walk(dir: string, base: string, out: string[]): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walk(full, base, out);
    else if (entry.isFile()) out.push(relative(base, full).split(sep).join('/'));
  }
}

function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] as string;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else inQuotes = false;
      } else cell += ch;
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\n') {
      row.push(cell);
      cell = '';
      rows.push(row);
      row = [];
    } else if (ch !== '\r') {
      cell += ch;
    }
  }
  if (cell !== '' || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter((r) => !(r.length === 1 && r[0] === ''));
}

export interface VerifyResult {
  errors: readonly string[];
  counts: Readonly<Record<string, number>>;
}

export function verifyReleaseTree(dir: string): VerifyResult {
  const errors: string[] = [];
  const fail = (m: string): void => {
    errors.push(m);
  };
  const root = resolve(dir);
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    return { errors: [`tree not found: ${dir}`], counts: {} };
  }

  const allFiles: string[] = [];
  walk(root, root, allFiles);
  allFiles.sort();
  const read = (rel: string): Buffer => readFileSync(join(root, rel));
  const exists = (rel: string): boolean => allFiles.includes(rel);
  const readJson = (rel: string): Record<string, unknown> =>
    JSON.parse(read(rel).toString('utf8')) as Record<string, unknown>;

  if (!exists('manifest.json')) fail('manifest.json is missing');
  if (!exists('SHA256SUMS')) fail('SHA256SUMS is missing');
  if (errors.length > 0) return { errors, counts: {} };

  let manifest: Record<string, unknown>;
  try {
    manifest = readJson('manifest.json');
  } catch (e) {
    fail(`manifest.json does not parse: ${(e as Error).message}`);
    return { errors, counts: {} };
  }
  if (manifest.schema !== API_SCHEMA) {
    fail(`manifest schema is ${JSON.stringify(manifest.schema)}, expected ${API_SCHEMA}`);
  }
  if (typeof manifest.dataset_hash !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(manifest.dataset_hash)) {
    fail('manifest dataset_hash is not a sha256: value');
  }

  // SHA256SUMS covers every file except itself; the manifest file list
  // covers every file except manifest.json and SHA256SUMS (a file cannot
  // contain its own hash).
  const listedSums = new Map<string, string>();
  for (const line of read('SHA256SUMS').toString('utf8').split('\n').filter((l) => l.trim() !== '')) {
    const m = line.match(/^([0-9a-f]{64})  (.+)$/);
    if (!m) fail(`SHA256SUMS line is malformed: ${line.slice(0, 80)}`);
    else listedSums.set(m[2] as string, m[1] as string);
  }
  for (const rel of allFiles) {
    if (rel === 'SHA256SUMS') continue;
    const listed = listedSums.get(rel);
    if (!listed) fail(`SHA256SUMS does not list ${rel}`);
    else if (listed !== sha256Hex(read(rel))) fail(`SHA256SUMS hash mismatch for ${rel}`);
  }
  for (const rel of listedSums.keys()) {
    if (!allFiles.includes(rel)) fail(`SHA256SUMS lists ${rel}, which is not in the tree`);
  }

  if (!Array.isArray(manifest.files)) fail('manifest files list is missing or not an array');
  const manifestEntries = Array.isArray(manifest.files) ? manifest.files : [];
  const manifestFileList: { path: string; bytes: number; sha256: string }[] = [];
  manifestEntries.forEach((entry, i) => {
    if (
      !isObject(entry) ||
      typeof entry.path !== 'string' ||
      typeof entry.bytes !== 'number' ||
      typeof entry.sha256 !== 'string'
    ) {
      fail(`manifest files[${i}] is malformed`);
    } else {
      manifestFileList.push(entry as { path: string; bytes: number; sha256: string });
    }
  });
  const listedInManifest = new Set(manifestFileList.map((f) => f.path));
  for (const rel of allFiles) {
    if (rel === 'manifest.json' || rel === 'SHA256SUMS') continue;
    if (!listedInManifest.has(rel)) fail(`manifest.json files list does not include ${rel}`);
  }
  for (const entry of manifestFileList) {
    if (!exists(entry.path)) fail(`manifest lists ${entry.path}, which is not in the tree`);
    else {
      const bytes = read(entry.path);
      if (bytes.length !== entry.bytes) fail(`manifest byte count mismatch for ${entry.path}`);
      if (sha256Hex(bytes) !== entry.sha256) fail(`manifest sha256 mismatch for ${entry.path}`);
    }
  }

  const checkWrapper = (relPath: string, doc: Record<string, unknown>): void => {
    if (doc.schema !== API_SCHEMA) {
      fail(`${relPath}: schema is ${JSON.stringify(doc.schema)}, expected ${API_SCHEMA}`);
    }
    const lic = isObject(doc.license) ? doc.license : undefined;
    if (!lic || typeof lic.id !== 'string' || lic.id === '') fail(`${relPath}: licence block missing`);
    const relBlock = isObject(doc.release) ? doc.release : undefined;
    if (relBlock?.id !== manifest.release) fail(`${relPath}: release id disagrees with the manifest`);
  };

  const kindNames = Array.isArray(manifest.kinds)
    ? (manifest.kinds.filter((k): k is string => typeof k === 'string'))
    : [];
  if (kindNames.length === 0) fail('manifest kinds list is missing or empty');

  const sourceFiles = allFiles.filter((f) => f.startsWith('sources/') && f.endsWith('.json'));
  const sourceIds = new Set(sourceFiles.map((f) => f.slice('sources/'.length, -'.json'.length)));

  const counts: Record<string, number> = {};
  const basisCounts: Record<string, number> = { documented: 0, reported: 0, inferred: 0, unsubstantiated: 0 };
  const recordLines: string[] = [];
  const fileExistsForRef = (ref: string): boolean => {
    const slash = ref.indexOf('/');
    if (slash <= 0) return false;
    const kind = ref.slice(0, slash);
    const id = ref.slice(slash + 1);
    if (kind === 'source') return sourceIds.has(id);
    return exists(`${pluralizeKind(kind)}/${id}.json`);
  };

  for (const kind of kindNames) {
    const plural = pluralizeKind(kind);
    const recordFiles = allFiles.filter(
      (f) => f.startsWith(`${plural}/`) && f.endsWith('.json') && f !== `${plural}/index.json`
    );
    counts[plural] = recordFiles.length;
    const hashById = new Map<string, string>();

    for (const relPath of recordFiles) {
      let doc: Record<string, unknown>;
      try {
        doc = readJson(relPath);
      } catch (e) {
        fail(`${relPath}: does not parse: ${(e as Error).message}`);
        continue;
      }
      checkWrapper(relPath, doc);
      const data = isObject(doc.data) ? doc.data : undefined;
      if (!data) {
        fail(`${relPath}: no data block`);
        continue;
      }
      const id = typeof data.id === 'string' ? data.id : '';
      if (relPath !== `${plural}/${id}.json`) fail(`${relPath}: record id "${id}" does not match its file name`);
      if (data.kind !== kind) fail(`${relPath}: kind is ${JSON.stringify(data.kind)}, expected "${kind}"`);
      const claim = isObject(data.claim) ? data.claim : undefined;
      if (!claim) {
        fail(`${relPath}: claim block missing`);
        continue;
      }
      const envelopeRaw = data.envelope === undefined ? null : data.envelope;
      const expectHash = `sha256:${sha256Hex(
        canonicalJson({ kind: data.kind, id: data.id, claim, envelope: envelopeRaw })
      )}`;
      if (data.record_hash !== expectHash) fail(`${relPath}: record_hash does not recompute`);
      hashById.set(id, String(data.record_hash));
      recordLines.push(`${kind}/${id} ${data.record_hash}`);

      for (const key of Object.keys(claim)) {
        if (key === 'id' || ENVELOPE_FIELD_SET.has(key) || DERIVED_KEYS.has(key) || /_(?:[a-z]{2})_by$/.test(key)) {
          fail(`${relPath}: claim carries non-claim field "${key}"`);
        }
      }

      if (envelopeRaw !== null && envelopeRaw !== undefined) {
        if (!isObject(envelopeRaw)) {
          fail(`${relPath}: envelope is not an object`);
          continue;
        }
        const env = envelopeRaw;
        const expectEnvHash = `sha256:${sha256Hex(canonicalJson(env))}`;
        if (data.envelope_hash !== expectEnvHash) fail(`${relPath}: envelope_hash does not recompute`);
        const envKeys = Object.keys(env).sort();
        const expectEnvKeys = [...ENVELOPE_FIELDS].sort();
        if (JSON.stringify(envKeys) !== JSON.stringify(expectEnvKeys)) {
          fail(`${relPath}: envelope fields are [${envKeys.join(',')}], expected [${expectEnvKeys.join(',')}]`);
        }
        if (!BASES.has(String(env.basis))) {
          fail(`${relPath}: basis ${JSON.stringify(env.basis)} is not in the closed enum`);
        } else {
          basisCounts[String(env.basis)] = (basisCounts[String(env.basis)] ?? 0) + 1;
        }
        const cited = Array.isArray(env.sources) ? (env.sources as string[]) : [];
        if (cited.length === 0 && env.source_exception === null) fail(`${relPath}: cites no source`);
        for (const sid of cited) {
          if (!sourceIds.has(sid)) fail(`${relPath}: cited source "${sid}" has no sources/${sid}.json in this release`);
        }
        const support = Array.isArray(env.support) ? (env.support as Record<string, unknown>[]) : [];
        if (support.length !== cited.length) {
          fail(`${relPath}: support has ${support.length} entries for ${cited.length} cited sources`);
        }
        support.forEach((s, i) => {
          if (s.source !== cited[i]) fail(`${relPath}: support[${i}] names ${JSON.stringify(s.source)}, expected "${cited[i]}"`);
          if (!(SUPPORT_STATES as readonly string[]).includes(String(s.state))) {
            fail(`${relPath}: support[${i}] state ${JSON.stringify(s.state)} is not a known state`);
          }
        });
        const disputes = Array.isArray(env.disputes) ? (env.disputes as Record<string, unknown>[]) : [];
        let contested = false;
        for (const d of disputes) {
          if (!isObject(d)) continue;
          if (d.status !== undefined && !DISPUTE_STATUSES.has(String(d.status))) {
            fail(`${relPath}: dispute status ${JSON.stringify(d.status)} is invalid`);
          }
          if (d.status === undefined || d.status === 'open') contested = true;
          if (typeof d.source === 'string' && !sourceIds.has(d.source)) {
            fail(`${relPath}: dispute source "${d.source}" has no source file`);
          }
        }
        const derived = isObject(data.derived) ? data.derived : undefined;
        if (derived?.contested !== contested) {
          fail(`${relPath}: derived.contested is ${JSON.stringify(derived?.contested)}, recomputed ${contested}`);
        }
      } else if (data.envelope_hash !== null && data.envelope_hash !== undefined) {
        fail(`${relPath}: envelope_hash present but envelope is null`);
      }
    }

    // Index rows pin the same hashes.
    const indexRel = `${plural}/index.json`;
    if (exists(indexRel)) {
      let indexDoc: Record<string, unknown> | undefined;
      try {
        indexDoc = readJson(indexRel);
      } catch (e) {
        fail(`${indexRel} does not parse: ${(e as Error).message}`);
      }
      if (indexDoc) {
        checkWrapper(indexRel, indexDoc);
        const rows = Array.isArray(indexDoc.data) ? (indexDoc.data as Record<string, unknown>[]) : [];
        if (rows.length !== recordFiles.length) {
          fail(`${indexRel} has ${rows.length} rows for ${recordFiles.length} records`);
        }
        for (const row of rows) {
          const rowId = typeof row.id === 'string' ? row.id : '';
          if (!rowId || !hashById.has(rowId) || hashById.get(rowId) !== row.record_hash) {
            fail(`${indexRel} row "${row.id}" hash disagrees with its record file`);
          }
        }
      }
    } else {
      fail(`${indexRel} is missing`);
    }

    // Bulk files carry the same objects, sorted by id, and the same hashes.
    const jsonlRel = `bulk/${plural}.jsonl.gz`;
    if (exists(jsonlRel)) {
      let text: string | undefined;
      try {
        text = gunzipSync(read(jsonlRel)).toString('utf8');
      } catch {
        fail(`${jsonlRel} does not gunzip`);
      }
      if (text !== undefined) {
        const lines = text.split('\n').filter((l) => l.trim() !== '');
        if (lines.length !== recordFiles.length) {
          fail(`${jsonlRel} has ${lines.length} lines for ${recordFiles.length} records`);
        }
        let prev = '';
        for (const line of lines) {
          let doc: Record<string, unknown>;
          try {
            doc = JSON.parse(line) as Record<string, unknown>;
          } catch {
            fail(`${jsonlRel} has a line that does not parse as JSON`);
            continue;
          }
          const data = isObject(doc.data) ? doc.data : undefined;
          const rowId = typeof data?.id === 'string' ? data.id : '';
          if (!rowId) fail(`${jsonlRel} has a record with no id`);
          if (rowId < prev) fail(`${jsonlRel} is not sorted by id`);
          prev = rowId;
          if (!rowId || !hashById.has(rowId) || hashById.get(rowId) !== data?.record_hash) {
            fail(`${jsonlRel} record "${data?.id}" hash disagrees with its file`);
          }
        }
      }
    } else {
      fail(`${jsonlRel} is missing`);
    }

    const csvRel = `bulk/${plural}.csv.gz`;
    if (exists(csvRel)) {
      let text: string | undefined;
      try {
        text = gunzipSync(read(csvRel)).toString('utf8');
      } catch {
        fail(`${csvRel} does not gunzip`);
      }
      if (text !== undefined) {
        const rows = parseCsv(text);
        const header = rows[0] ?? [];
        if (header[0] !== 'kind' || header[1] !== 'id' || header[2] !== 'record_hash' || header[header.length - 1] !== 'url') {
          fail(`${csvRel} header does not start kind,id,record_hash and end url`);
        }
        if (rows.length - 1 !== recordFiles.length) {
          fail(`${csvRel} has ${rows.length - 1} data rows for ${recordFiles.length} records`);
        }
        const basisCol = header.indexOf('basis');
        for (const row of rows.slice(1)) {
          const rowId = row[1] ?? '';
          if (!rowId || !hashById.has(rowId) || row[2] !== hashById.get(rowId)) {
            fail(`${csvRel} row "${rowId}" record_hash disagrees with its file`);
          }
          if (basisCol >= 0 && !BASES.has(row[basisCol] as string)) {
            fail(`${csvRel} row "${rowId}" carries no valid basis`);
          }
        }
      }
    } else {
      fail(`${csvRel} is missing`);
    }
  }

  for (const relPath of sourceFiles) {
    let doc: Record<string, unknown>;
    try {
      doc = readJson(relPath);
    } catch (e) {
      fail(`${relPath}: does not parse: ${(e as Error).message}`);
      continue;
    }
    checkWrapper(relPath, doc);
    const data = isObject(doc.data) ? doc.data : undefined;
    if (!data) {
      fail(`${relPath}: no data block`);
      continue;
    }
    const id = typeof data.id === 'string' ? data.id : '';
    if (relPath !== `sources/${id}.json`) fail(`${relPath}: source id "${id}" does not match its file name`);
    const expectHash = `sha256:${sha256Hex(
      canonicalJson({ kind: 'source', id: data.id, source: data.source })
    )}`;
    if (data.record_hash !== expectHash) fail(`${relPath}: record_hash does not recompute`);
    recordLines.push(`source/${id} ${data.record_hash}`);
    const citedBy = isObject(data.cited_by) ? data.cited_by : undefined;
    const citedIds = Array.isArray(citedBy?.ids) ? (citedBy.ids as string[]) : [];
    if (!citedBy || citedBy.count !== citedIds.length) fail(`${relPath}: cited_by count disagrees with its ids`);
    for (const ref of citedIds) {
      if (!fileExistsForRef(ref)) fail(`${relPath}: cited_by names "${ref}", which is not in this release`);
    }
  }
  counts.sources = sourceFiles.length;

  recordLines.sort();
  const recordsRoot = `sha256:${sha256Hex(recordLines.map((l) => `${l}\n`).join(''))}`;
  if (manifest.records_root !== recordsRoot) fail('manifest records_root does not recompute from the record files');

  const manifestCounts = isObject(manifest.counts) ? manifest.counts : {};
  for (const [plural, n] of Object.entries(counts)) {
    if (manifestCounts[plural] !== n) fail(`manifest counts.${plural} is ${manifestCounts[plural]}, tree holds ${n}`);
  }
  const manifestBasis = isObject(manifest.basis_counts) ? manifest.basis_counts : {};
  for (const b of Object.keys(basisCounts)) {
    if (manifestBasis[b] !== basisCounts[b]) {
      fail(`manifest basis_counts.${b} is ${manifestBasis[b]}, recomputed ${basisCounts[b]}`);
    }
  }

  if (manifest.corrections === null || manifest.corrections === undefined) {
    if (manifest.corrections === null && exists('corrections.jsonl')) {
      fail('corrections.jsonl is in the tree but the manifest corrections block is null');
    }
    if (manifest.corrections === undefined) fail('manifest corrections block is missing');
  } else if (!isObject(manifest.corrections)) {
    fail(`manifest corrections block is ${JSON.stringify(manifest.corrections)}, expected null or an object`);
  } else {
    if (!exists('corrections.jsonl')) {
      fail('manifest corrections block present but corrections.jsonl is missing');
    } else {
      const c = manifest.corrections;
      const bytes = read('corrections.jsonl');
      if (`sha256:${sha256Hex(bytes)}` !== c.sha256) fail('corrections.jsonl sha256 disagrees with the manifest');
      const lines = bytes.toString('utf8').split(/\r?\n/).filter((l) => l.trim() !== '').length;
      if (lines !== c.lines) fail(`corrections.jsonl has ${lines} lines, manifest says ${c.lines}`);
    }
  }

  // No local path belongs in a published tree: a home path at the start of a
  // token fails, as does mentioning this machine's own home directory.
  const homePath = /(^|[\s'"`=(\[,;])\/(home|Users)\/[A-Za-z][\w.-]*\//m;
  const home = process.env.HOME;
  for (const relPath of allFiles) {
    let text: string;
    if (relPath.endsWith('.gz')) {
      try {
        text = gunzipSync(read(relPath)).toString('utf8');
      } catch {
        fail(`${relPath}: does not gunzip`);
        continue;
      }
    } else {
      text = read(relPath).toString('utf8');
    }
    if (homePath.test(text)) fail(`${relPath}: contains a home-directory path`);
    if (home && text.includes(home)) fail(`${relPath}: contains the local home path`);
  }

  return { errors, counts };
}
