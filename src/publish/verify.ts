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
import { dirname, join, relative, resolve, sep } from 'node:path';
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
const DERIVED_KEYS: ReadonlySet<string> = new Set(['interval', 'restsOnOrigins', 'encyclopediaOnly', 'origins', 'independentOrigins']);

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

type GraphRecord = {
  kind: string;
  id: string;
  claim: Record<string, unknown>;
  envelope: unknown;
  record_hash: unknown;
};
type GraphSource = { id: string; record_hash: unknown; url: unknown; archive_url: unknown };

function arrOf(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

function strOf(v: unknown): string | undefined {
  return typeof v === 'string' && v !== '' ? v : undefined;
}

/**
 * The expected evidence graph, derived from the shipped record files alone.
 * This mirrors the builder's derivation rule for rule (nodes for records,
 * sources, passages and decisions; cites, supports, disputes, rests_on,
 * passage_of by capture/origin URL identity against cited sources,
 * republished_by self-edges per lineage step beyond the originator, decided
 * edges from register targets, and domain links only to shipped records),
 * written again here so a builder drift fails verification.
 */
function expectedGraphLines(
  records: GraphRecord[],
  sources: GraphSource[],
  correctionsBytes: Buffer | null,
  fail: (m: string) => void
): Record<string, unknown>[] {
  const shipped = new Map<string, Set<string>>();
  const idKinds = new Map<string, string[]>();
  for (const r of records) {
    if (!shipped.has(r.kind)) shipped.set(r.kind, new Set());
    shipped.get(r.kind)?.add(r.id);
    idKinds.set(r.id, [...(idKinds.get(r.id) ?? []), r.kind]);
  }
  const has = (kind: string, id: string): boolean => shipped.get(kind)?.has(id) ?? false;
  const sourcePub = new Map(sources.map((s) => [s.id, s] as const));

  const decisions: { id: string; outcome: string | null; lineHash: string }[] = [];
  const byTarget = new Map<string, Record<string, unknown>[]>();
  if (correctionsBytes !== null) {
    correctionsBytes
      .toString('utf8')
      .split(/\r?\n/)
      .filter((l) => l.trim() !== '')
      .forEach((line) => {
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(line) as Record<string, unknown>;
        } catch {
          fail('corrections.jsonl line does not parse as JSON');
          return;
        }
        if (strOf(parsed.id)) {
          decisions.push({ id: strOf(parsed.id) as string, outcome: strOf(parsed.outcome) ?? null, lineHash: `sha256:${sha256Hex(line)}` });
        }
        const target = isObject(parsed.target) ? parsed.target : null;
        const targetId =
          typeof parsed.target === 'string' ? parsed.target : target !== null && strOf(target.id) ? (strOf(target.id) as string) : strOf(parsed.target_id);
        if (targetId) byTarget.set(targetId, [...(byTarget.get(targetId) ?? []), parsed]);
      });
  }

  const nodes: Record<string, unknown>[] = [];
  const edges: Record<string, unknown>[] = [];
  for (const r of records) nodes.push({ type: 'node', kind: r.kind, id: r.id, record_hash: r.record_hash });
  for (const s of sources) nodes.push({ type: 'node', kind: 'source', id: s.id, record_hash: s.record_hash });
  for (const d of decisions) nodes.push({ type: 'node', kind: 'decision', id: d.id, line_hash: d.lineHash });

  for (const rec of records) {
    const ref = `${rec.kind}/${rec.id}`;
    const env = isObject(rec.envelope) ? rec.envelope : null;
    if (env) {
      for (const sid of arrOf(env.sources) as string[]) {
        edges.push({ type: 'edge', relation: 'cites', from: ref, to: `source/${sid}` });
      }
      for (const s of arrOf(env.support) as Record<string, unknown>[]) {
        if (!isObject(s)) continue;
        edges.push({ type: 'edge', relation: 'supports', from: ref, to: `source/${String(s.source)}`, state: s.state ?? null, method: s.method ?? null, actor: s.actor ?? null });
      }
      for (const d of arrOf(env.disputes) as Record<string, unknown>[]) {
        if (isObject(d) && strOf(d.source)) {
          edges.push({ type: 'edge', relation: 'disputes', from: ref, to: `source/${strOf(d.source)}`, status: strOf(d.status) ?? null });
        }
      }
      const evidence = arrOf(env.evidence).filter(isObject) as Record<string, unknown>[];
      evidence.forEach((entry, n) => {
        const passageId = `${ref}#e${n}`;
        nodes.push({
          type: 'node',
          kind: 'passage',
          id: passageId,
          passage_type: entry.passage_type ?? null,
          locator: entry.locator ?? null,
          retrieved_at: entry.retrieved_at ?? null,
          ...(strOf(entry.capture_url) ? { capture_url: entry.capture_url } : { capture_missing: strOf(entry.capture_missing) ?? null })
        });
        edges.push({ type: 'edge', relation: 'rests_on', from: ref, to: passageId });
        const lineage = arrOf(entry.lineage).filter(isObject) as Record<string, unknown>[];
        const capture = strOf(entry.capture_url);
        const originUrl = strOf(lineage[0]?.url);
        let matched: string | null = null;
        for (const sid of arrOf(env.sources) as string[]) {
          const sp = sourcePub.get(sid);
          if (!sp) continue;
          if ((capture !== undefined && (sp.url === capture || sp.archive_url === capture)) || (originUrl !== undefined && sp.url === originUrl)) {
            matched = sid;
            break;
          }
        }
        if (matched !== null) edges.push({ type: 'edge', relation: 'passage_of', from: passageId, to: `source/${matched}` });
        lineage.slice(1).forEach((step, i) => {
          edges.push({
            type: 'edge',
            relation: 'republished_by',
            from: passageId,
            to: passageId,
            publisher: step.publisher ?? null,
            ...(strOf(step.url) ? { url: step.url } : {}),
            step: i + 1
          });
        });
      });
      for (const line of byTarget.get(rec.id) ?? []) {
        const lineId = strOf(line.id);
        if (lineId) edges.push({ type: 'edge', relation: 'decided', from: ref, to: lineId, outcome: strOf(line.outcome) ?? null });
      }
    }
    const holder = strOf(rec.claim.holder);
    if (holder && has('person', holder)) edges.push({ type: 'edge', relation: 'holds', from: `person/${holder}`, to: ref });
    const roleId = strOf(rec.claim.role);
    if (roleId && has('role', roleId)) edges.push({ type: 'edge', relation: 'of_role', from: ref, to: `role/${roleId}` });
    for (const actor of arrOf(rec.claim.actors)) {
      if (typeof actor === 'string' && has('person', actor)) edges.push({ type: 'edge', relation: 'actor_in', from: ref, to: `person/${actor}` });
    }
    for (const inst of arrOf(rec.claim.institutions)) {
      if (typeof inst === 'string' && has('institution', inst)) edges.push({ type: 'edge', relation: 'institution_in', from: ref, to: `institution/${inst}` });
    }
    for (const relation of ['from', 'to'] as const) {
      const endpoint = strOf(rec.claim[relation]);
      if (!endpoint) continue;
      const kinds = idKinds.get(endpoint) ?? [];
      if (kinds.length === 1) edges.push({ type: 'edge', relation, from: ref, to: `${kinds[0]}/${endpoint}` });
    }
  }
  return [...nodes, ...edges];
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
  const graphRecords: { kind: string; id: string; claim: Record<string, unknown>; envelope: unknown; record_hash: unknown }[] = [];
  const graphSources: { id: string; record_hash: unknown; url: unknown; archive_url: unknown }[] = [];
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
    const basisById = new Map<string, string>();
    // Whether this kind shipped envelopes (claim kinds). The CSV basis
    // check below is scoped to those kinds: generic kinds carry authored
    // basis as a claim field on some rows and legitimately none on others.
    let kindHasEnvelope = false;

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
      graphRecords.push({ kind, id, claim, envelope: envelopeRaw, record_hash: data.record_hash });

      for (const key of Object.keys(claim)) {
        // Envelope field names are only forbidden in claim when an envelope
        // exists: generic kinds carry authored sources/confidence fields in
        // claim legitimately, with a null envelope.
        const envelopeNamed = envelopeRaw !== null && envelopeRaw !== undefined && ENVELOPE_FIELD_SET.has(key);
        if (key === 'id' || envelopeNamed || DERIVED_KEYS.has(key) || /_(?:[a-z]{2})_by$/.test(key)) {
          fail(`${relPath}: claim carries non-claim field "${key}"`);
        }
      }

      if (envelopeRaw !== null && envelopeRaw !== undefined) {
        kindHasEnvelope = true;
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
          basisById.set(id, String(env.basis));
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
        if (kindHasEnvelope && basisCol < 0) {
          fail(`${csvRel} is missing the basis column`);
        }
        for (const row of rows.slice(1)) {
          const rowId = row[1] ?? '';
          if (!rowId || !hashById.has(rowId) || row[2] !== hashById.get(rowId)) {
            fail(`${csvRel} row "${rowId}" record_hash disagrees with its file`);
          }
          if (kindHasEnvelope && basisCol >= 0 && row[basisCol] !== basisById.get(rowId)) {
            fail(`${csvRel} row "${rowId}" basis disagrees with its record envelope`);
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
    graphSources.push({
      id,
      record_hash: data.record_hash,
      url: isObject(data.source) ? data.source.url : undefined,
      archive_url: isObject(data.source) ? data.source.archive_url : undefined
    });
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

  // Evidence graph: recompute the expected lines from the shipped records
  // with a second derivation (mirroring the builder's rules on purpose) and
  // compare sets. A dangling edge, a wrong node hash or a tampered edge
  // attribute all surface here even if the checksums were updated to match.
  const graphRel = 'bulk/evidence-graph.jsonl.gz';
  const manifestGraph = manifest.graph;
  if (manifestGraph === null && exists(graphRel)) {
    fail('evidence graph is in the tree but the manifest graph field is null');
  }
  if (typeof manifestGraph === 'string' && manifestGraph !== graphRel) {
    fail(`manifest graph field is ${JSON.stringify(manifestGraph)}, expected "${graphRel}" or null`);
  }
  if ((typeof manifestGraph === 'string' && manifestGraph === graphRel) || (manifestGraph === undefined && exists(graphRel))) {
    if (!exists(graphRel)) {
      fail('manifest graph field names the evidence graph but the file is missing');
    } else {
      let actualText: string | undefined;
      try {
        actualText = gunzipSync(read(graphRel)).toString('utf8');
      } catch {
        fail(`${graphRel} does not gunzip`);
      }
      if (actualText !== undefined) {
        const actual: unknown[] = [];
        actualText
          .split('\n')
          .filter((l) => l.trim() !== '')
          .forEach((line, i) => {
            try {
              actual.push(JSON.parse(line) as unknown);
            } catch {
              fail(`${graphRel} line ${i + 1} does not parse as JSON`);
            }
          });
        const expected = expectedGraphLines(graphRecords, graphSources, exists('corrections.jsonl') ? read('corrections.jsonl') : null, fail);
        const canon = (v: unknown): string => JSON.stringify(sortKeys(v));
        const actualSet = actual.map(canon).sort();
        const expectedSet = expected.map(canon).sort();
        if (JSON.stringify(actualSet) !== JSON.stringify(expectedSet)) {
          fail(`evidence graph does not recompute from the shipped records (actual ${actualSet.length} lines, expected ${expectedSet.length})`);
          const actualOnly = actualSet.filter((l) => !expectedSet.includes(l));
          const expectedOnly = expectedSet.filter((l) => !actualSet.includes(l));
          for (const l of [...actualOnly.slice(0, 2), ...expectedOnly.slice(0, 2)]) {
            fail(`graph line mismatch: ${l.slice(0, 200)}`);
          }
        }
        const nodeKeys = actual
          .filter((l) => isObject(l) && l.type === 'node')
          .map((l) => `${String((l as Record<string, unknown>).kind)}\0${String((l as Record<string, unknown>).id)}`);
        const sortedNodeKeys = [...nodeKeys].sort();
        if (JSON.stringify(nodeKeys) !== JSON.stringify(sortedNodeKeys)) fail('evidence graph nodes are not sorted by kind and id');
      }
    }
  }

  // Changes against the previous release agree with this tree's hashes.
  const allHashes = new Map<string, string>([
    ...graphRecords.map((r) => [`${r.kind}/${r.id}`, String(r.record_hash)] as const),
    ...graphSources.map((s) => [`source/${s.id}`, String(s.record_hash)] as const)
  ]);
  if (exists('changes.jsonl')) {
    for (const line of read('changes.jsonl').toString('utf8').split('\n').filter((l) => l.trim() !== '')) {
      let entry: Record<string, unknown>;
      try {
        entry = JSON.parse(line) as Record<string, unknown>;
      } catch {
        fail('changes.jsonl has a line that does not parse as JSON');
        continue;
      }
      const entryId = typeof entry.id === 'string' ? entry.id : '';
      if (entry.change === 'removed') {
        if (allHashes.has(entryId)) fail(`changes.jsonl marks "${entryId}" removed but it is in this tree`);
      } else if (entry.change === 'added' || entry.change === 'changed') {
        if (entry.new_record_hash !== allHashes.get(entryId)) {
          fail(`changes.jsonl ${String(entry.change)} "${entryId}" new_record_hash disagrees with this tree`);
        }
      } else {
        fail(`changes.jsonl entry "${entryId}" has unknown change ${JSON.stringify(entry.change)}`);
      }
    }
  }

  // The bulk dataset copy, when shipped, is the dataset the manifest names.
  if (exists('bulk/dataset.json.gz')) {
    try {
      const inner = JSON.parse(gunzipSync(read('bulk/dataset.json.gz')).toString('utf8')) as Record<string, unknown>;
      const innerMeta = isObject(inner.meta) ? inner.meta : undefined;
      const innerHash = typeof innerMeta?.datasetHash === 'string' ? innerMeta.datasetHash : '';
      if (innerHash && `sha256:${innerHash}` !== manifest.dataset_hash && innerHash !== manifest.dataset_hash) {
        fail('bulk/dataset.json.gz datasetHash disagrees with the manifest');
      }
    } catch {
      fail('bulk/dataset.json.gz does not gunzip to JSON');
    }
  }

  // Release pointers beside the tree, when present, agree with this manifest.
  const parentDir = dirname(root);
  if (parentDir.split('/').pop() === 'v1') {
    const releasesPath = join(dirname(parentDir), 'releases.json');
    if (existsSync(releasesPath)) {
      try {
        const entries = JSON.parse(readFileSync(releasesPath, 'utf8')) as Record<string, unknown>[];
        const mine = Array.isArray(entries) ? entries.find((e) => isObject(e) && e.release === manifest.release) : undefined;
        if (!mine) {
          fail('releases.json beside the tree has no entry for this release');
        } else {
          const pick = (o: Record<string, unknown>): string => JSON.stringify(sortKeys({ release: o.release, dataset_hash: o.dataset_hash, commit: o.commit, counts: o.counts }));
          if (pick(mine) !== pick(manifest)) fail('releases.json entry for this release disagrees with the manifest');
        }
      } catch {
        fail('releases.json beside the tree does not parse');
      }
    }
    const latestPath = join(parentDir, 'latest.json');
    if (existsSync(latestPath)) {
      try {
        const latest = JSON.parse(readFileSync(latestPath, 'utf8')) as { release?: unknown };
        if (typeof latest.release !== 'string' || !existsSync(join(parentDir, latest.release, 'manifest.json'))) {
          fail('v1/latest.json beside the tree names no shipped release');
        }
      } catch {
        fail('v1/latest.json beside the tree does not parse');
      }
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
