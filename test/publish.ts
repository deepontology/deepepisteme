/**
 * test/publish.ts: the release-tree publisher, as a conformance gate.
 *
 * The Ruritania example dataset (built by the CLI's own `build` command, so
 * the input is exactly what an adopter's pipeline produces) publishes
 * through `engine.publish`, verifies clean from disk, and every emitted
 * document validates against the JSON Schemas shipped in schemas/api/v1/.
 * Bites prove the projection refuses a sourceless claim, an unresolved
 * source and an unlisted field, and that the verifier catches a tampered
 * record. The CLI commands are spawned too, the way test/cli.ts spawns them.
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';
import { createEngine } from '../src/engine.ts';
import { previousHashesFromTree } from '../src/publish/publish.ts';
import { loadDeployment } from '../src/ops/loader.ts';
import ruritania from '../examples/ruritania/deployment.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const BIN = join(ROOT, 'bin', 'deepepisteme.js');
const SCHEMA_DIR = join(ROOT, 'schemas', 'api', 'v1');

let failures = 0;
let passes = 0;

function assert(name: string, cond: boolean, detail = '') {
  if (cond) {
    passes++;
    console.log(`  ✓ ${name}`);
  } else {
    failures++;
    console.error(`  ✗ ${name}${detail ? `: ${detail}` : ''}`);
  }
}

function runCli(args: readonly string[]) {
  return spawnSync(process.execPath, [BIN, ...args], { cwd: ROOT, encoding: 'utf8' });
}

// -- a small JSON Schema validator over the subset schemas/api/v1 uses -------
const schemaCache = new Map<string, Record<string, unknown>>();

function loadSchema(file: string): Record<string, unknown> {
  const cached = schemaCache.get(file);
  if (cached) return cached;
  const parsed = JSON.parse(readFileSync(join(SCHEMA_DIR, file), 'utf8')) as Record<string, unknown>;
  schemaCache.set(file, parsed);
  return parsed;
}

function typeOf(v: unknown): string {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  if (typeof v === 'number') return Number.isInteger(v) ? 'integer' : 'number';
  return typeof v;
}

function validate(value: unknown, schema: Record<string, unknown>, path: string, errors: string[]): void {
  if (typeof schema.$ref === 'string') {
    const ref = schema.$ref;
    if (ref.startsWith('#')) {
      // Internal refs are not used by these schemas; treat as a test bug.
      errors.push(`${path}: unsupported internal $ref ${ref}`);
      return;
    }
    validate(value, loadSchema(ref), path, errors);
    return;
  }
  if (Array.isArray(schema.anyOf)) {
    const ok = (schema.anyOf as Record<string, unknown>[]).some((sub) => {
      const probe: string[] = [];
      validate(value, sub, path, probe);
      return probe.length === 0;
    });
    if (!ok) errors.push(`${path}: matches no anyOf branch`);
    return;
  }
  if ('const' in schema && value !== schema.const) {
    errors.push(`${path}: expected const ${JSON.stringify(schema.const)}, got ${JSON.stringify(value)}`);
  }
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    errors.push(`${path}: ${JSON.stringify(value)} is not in enum ${JSON.stringify(schema.enum)}`);
  }
  const typeSpec = schema.type;
  if (typeof typeSpec === 'string' || Array.isArray(typeSpec)) {
    const wanted = Array.isArray(typeSpec) ? typeSpec : [typeSpec];
    const actual = typeOf(value);
    const ok =
      wanted.includes(actual) ||
      (actual === 'integer' && wanted.includes('number')) ||
      (wanted.includes('integer') && actual === 'number' && Number.isInteger(value as number));
    if (!ok) errors.push(`${path}: type is ${actual}, expected ${wanted.join('|')}`);
    return;
  }
  if (isObj(schema.properties) || Array.isArray(schema.required)) {
    if (!isObj(value)) {
      errors.push(`${path}: expected object, got ${typeOf(value)}`);
      return;
    }
    for (const req of (schema.required as string[] | undefined) ?? []) {
      if (!(req in value)) errors.push(`${path}: missing required ${req}`);
    }
    const props = isObj(schema.properties) ? schema.properties : {};
    for (const [key, sub] of Object.entries(props)) {
      if (key in value) validate(value[key], sub as Record<string, unknown>, `${path}.${key}`, errors);
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!(key in props)) errors.push(`${path}: additional property ${key} is not allowed`);
      }
    }
    return;
  }
  if (isObj(schema.items) && Array.isArray(value)) {
    value.forEach((item, i) => validate(item, schema.items as Record<string, unknown>, `${path}[${i}]`, errors));
  }
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function schemaErrors(value: unknown, file: string): string[] {
  const errors: string[] = [];
  validate(value, loadSchema(file), '$', errors);
  return errors;
}

// -- build the Ruritania dataset through the CLI build ------------------------
const work = mkdtempSync(join(tmpdir(), 'deepepisteme-publish-'));
try {
  const distDir = join(work, 'dist');
  const buildRun = runCli(['build', 'examples/ruritania', '--out', distDir]);
  assert('cli build exits 0 for the conformance dataset', buildRun.status === 0, `${buildRun.status} ${buildRun.stdout}${buildRun.stderr}`);

  const dataset = JSON.parse(readFileSync(join(distDir, 'dataset.json'), 'utf8')) as Record<string, unknown>;
  const loaded = await loadDeployment(join(ROOT, 'examples', 'ruritania'));
  const engine = loaded.engine;
  const events = dataset.event as Record<string, unknown>[];
  assert('ruritania dataset carries events', Array.isArray(events) && events.length > 0, `${events?.length}`);
  const firstEvent = events[0] as Record<string, unknown>;

  // -- API projection + schemas ----------------------------------------------
  const options = {
    release: '2026.06',
    kinds: ['event'],
    baseUrl: 'https://data.example.invalid',
    commit: '0'.repeat(40),
    engineVersion: '2.0.0'
  } as const;
  const files = engine.publish.buildReleaseTree(dataset, options);
  assert('tree carries the manifest and checksums', files.has('manifest.json') && files.has('SHA256SUMS'));
  assert('tree carries one file per event', events.every((e) => files.has(`events/${e.id}.json`)));
  assert('tree carries the index and bulk files', files.has('events/index.json') && files.has('bulk/events.jsonl.gz') && files.has('bulk/events.csv.gz'));
  assert('tree carries the evidence graph', files.has('bulk/evidence-graph.jsonl.gz'));

  const manifest = JSON.parse(files.get('manifest.json')?.toString('utf8') ?? '{}') as Record<string, unknown>;
  assert('manifest schema validates', schemaErrors(manifest, 'manifest.schema.json').length === 0, schemaErrors(manifest, 'manifest.schema.json').join('; '));
  assert('manifest corrections is null without a register', manifest.corrections === null);
  assert('manifest names the commit and release', manifest.release === '2026.06' && manifest.commit === '0'.repeat(40));

  let wrapperOk = true;
  let recordOk = true;
  let sourceOk = true;
  for (const [path, bytes] of files) {
    if (!path.endsWith('.json')) continue;
    const doc = JSON.parse(bytes.toString('utf8')) as Record<string, unknown>;
    if (path === 'manifest.json' || path.startsWith('bulk/')) continue;
    const werr = schemaErrors(doc, 'wrapper.schema.json');
    if (werr.length) {
      wrapperOk = false;
      console.error(`    wrapper ${path}: ${werr.join('; ')}`);
    }
    if (path.startsWith('events/') && path !== 'events/index.json') {
      const rerr = schemaErrors(doc.data, 'claim-record.schema.json');
      if (rerr.length) {
        recordOk = false;
        console.error(`    record ${path}: ${rerr.join('; ')}`);
      }
    }
    if (path.startsWith('sources/')) {
      const serr = schemaErrors(doc.data, 'source-record.schema.json');
      if (serr.length) {
        sourceOk = false;
        console.error(`    source ${path}: ${serr.join('; ')}`);
      }
    }
  }
  assert('every document matches the wrapper schema', wrapperOk);
  assert('every event record matches the claim-record schema', recordOk);
  assert('every source record matches the source-record schema', sourceOk);

  const csvHead = gunzipSync(files.get('bulk/events.csv.gz') as Buffer).toString('utf8').split('\n')[0] ?? '';
  assert('csv header carries basis', csvHead.includes(',basis,'));

  // -- write + verify ----------------------------------------------------------
  const treeDir = join(work, 'tree');
  const written = engine.publish.writeReleaseTree(dataset, { ...options, outDir: treeDir });
  assert('writeReleaseTree writes to disk', existsSync(join(treeDir, 'manifest.json')));
  assert('writeReleaseTree reports counts', written.counts['events'] === events.length, JSON.stringify(written.counts));
  const verified = engine.publish.verifyReleaseTree(treeDir);
  assert('verifier passes the ruritania tree', verified.errors.length === 0, verified.errors.join('; '));

  const victim = join(treeDir, 'events', `${firstEvent.id}.json`);
  const original = readFileSync(victim, 'utf8');
  writeFileSync(victim, original.replace('deepepisteme.api/1.0', 'deepepisteme.api/9.9'));
  assert('verifier catches a tampered record', engine.publish.verifyReleaseTree(treeDir).errors.length > 0);
  writeFileSync(victim, original);

  // -- evidence graph: synthetic passage record --------------------------------
  const passageDataset = {
    meta: { datasetHash: 'c'.repeat(64) },
    source: [
      {
        id: 'wire-one',
        title: 'Wire report',
        publisher: 'Wire Service',
        date: '2024-01-01',
        url: 'https://example.invalid/wire/one',
        archive_url: 'https://web.archive.org/web/20240102000000/https://example.invalid/wire/one',
        tier: 2,
        lang: 'en'
      }
    ],
    event: [
      {
        id: 'ev-passage',
        date: '2024-01-02',
        title_en: 'Passage event',
        category: 'political',
        location: [],
        documents: [],
        materials: [],
        causes: [],
        consequences: [],
        rupture: false,
        summary: 'An event resting on a quoted passage.',
        actors: [],
        institutions: [],
        confidence: 'B',
        verification: 'unflagged',
        disputes: [],
        sources: ['wire-one'],
        evidence: [
          {
            passage_type: 'quote',
            passage: 'The exact words of the wire report matter here.',
            locator: 'lede',
            retrieved_at: '2024-02-01',
            capture_url: 'https://web.archive.org/web/20240102000000/https://example.invalid/wire/one',
            lineage: [
              { publisher: 'Wire Service', url: 'https://example.invalid/wire/one' },
              { publisher: 'Daily Example', url: 'https://example.invalid/daily/one' }
            ]
          }
        ]
      }
    ]
  };
  const passageFiles = engine.publish.buildReleaseTree(passageDataset, {
    release: '2026.06',
    kinds: ['event'],
    baseUrl: 'https://data.example.invalid',
    commit: '0'.repeat(40)
  });
  const graphLines = gunzipSync(passageFiles.get('bulk/evidence-graph.jsonl.gz') as Buffer)
    .toString('utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as Record<string, unknown>);
  const passageNode = graphLines.find((l) => l.type === 'node' && l.kind === 'passage');
  assert('graph carries a passage node with its capture', passageNode?.id === 'event/ev-passage#e0' && passageNode?.capture_url === 'https://web.archive.org/web/20240102000000/https://example.invalid/wire/one', JSON.stringify(passageNode));
  assert('graph rests_on edge reaches the passage', graphLines.some((l) => l.relation === 'rests_on' && l.to === 'event/ev-passage#e0'));
  assert('graph passage_of edge reaches the matched source', graphLines.some((l) => l.relation === 'passage_of' && l.to === 'source/wire-one'));
  assert('graph republished_by carries the second lineage step', graphLines.some((l) => l.relation === 'republished_by' && l.publisher === 'Daily Example' && l.step === 1));
  const passageDir = join(work, 'tree-passage');
  engine.publish.writeReleaseTree(passageDataset, { release: '2026.06', kinds: ['event'], baseUrl: 'https://data.example.invalid', commit: '0'.repeat(40), outDir: passageDir });
  assert('synthetic passage tree verifies clean', engine.publish.verifyReleaseTree(passageDir).errors.length === 0, engine.publish.verifyReleaseTree(passageDir).errors.slice(0, 3).join('; '));

  // -- evidence graph bites (checksums refreshed, so only graph recomputation catches them)
  const graphPath = join(treeDir, 'bulk', 'evidence-graph.jsonl.gz');
  const graphOriginal = readFileSync(graphPath);
  const refreshSums = (dir: string): void => {
    const manifestPath = join(dir, 'manifest.json');
    const man = JSON.parse(readFileSync(manifestPath, 'utf8')) as { files: { path: string; bytes: number; sha256: string }[] };
    for (const entry of man.files) {
      const bytes = readFileSync(join(dir, entry.path));
      entry.bytes = bytes.length;
      entry.sha256 = createHash('sha256').update(bytes).digest('hex');
    }
    writeFileSync(manifestPath, JSON.stringify(man, null, 2) + '\n');
    const lines: string[] = [];
    const walkSums = (d: string): void => {
      for (const name of readdirSync(d)) {
        const full = join(d, name);
        if (statSync(full).isDirectory()) walkSums(full);
        else if (name !== 'SHA256SUMS') lines.push(relative(dir, full));
      }
    };
    walkSums(dir);
    lines.sort();
    writeFileSync(join(dir, 'SHA256SUMS'), lines.map((p) => `${createHash('sha256').update(readFileSync(join(dir, p))).digest('hex')}  ${p}`).join('\n') + '\n');
  };
  const mutateGraph = (mutate: (lines: Record<string, unknown>[]) => void): void => {
    const lines = gunzipSync(readFileSync(graphPath))
      .toString('utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    mutate(lines);
    const text = lines.map((l) => JSON.stringify(l)).join('\n') + '\n';
    writeFileSync(graphPath, gzipSync(Buffer.from(text, 'utf8')));
    refreshSums(treeDir);
  };
  mutateGraph((lines) => {
    const edge = lines.find((l) => l.relation === 'cites') as Record<string, unknown>;
    edge.to = 'source/no-such-source';
  });
  const danglingErrors = engine.publish.verifyReleaseTree(treeDir).errors;
  assert('verifier catches a dangling graph line', danglingErrors.some((e) => e.includes('graph')), danglingErrors.slice(0, 3).join('; '));
  writeFileSync(graphPath, graphOriginal);
  refreshSums(treeDir);
  mutateGraph((lines) => {
    const edge = lines.find((l) => l.relation === 'supports') as Record<string, unknown>;
    edge.state = 'supported';
  });
  const tamperErrors = engine.publish.verifyReleaseTree(treeDir).errors;
  assert('verifier catches a tampered graph line', tamperErrors.some((e) => e.includes('graph')), tamperErrors.slice(0, 3).join('; '));
  writeFileSync(graphPath, graphOriginal);
  refreshSums(treeDir);
  assert('restored graph verifies clean again', engine.publish.verifyReleaseTree(treeDir).errors.length === 0, engine.publish.verifyReleaseTree(treeDir).errors.slice(0, 3).join('; '));

  // -- changes, pointers, bulk dataset ------------------------------------------
  const prev = previousHashesFromTree(treeDir);
  assert('previous hashes read back events and sources', prev.hashes.has(`event/${firstEvent.id}`) && [...prev.hashes.keys()].some((k) => k.startsWith('source/')), `${prev.hashes.size} hashes`);
  const changedDataset = structuredClone(dataset) as Record<string, unknown>;
  const changedEvents = changedDataset.event as Record<string, unknown>[];
  changedEvents[0] = { ...changedEvents[0], summary: 'A changed summary for the diff test.' };
  const removedId = changedEvents[1] ? String(changedEvents[1].id) : null;
  if (changedEvents[1]) changedEvents.splice(1, 1);
  changedEvents.push({ ...changedEvents[0], id: 'ev-added-diff-test', title_en: 'Added diff event' });
  const datasetBytes = Buffer.from(JSON.stringify(dataset, null, 2) + '\n', 'utf8');
  const changedFiles = engine.publish.buildReleaseTree(changedDataset, {
    ...options,
    previousHashes: prev.hashes,
    previous: prev.release,
    datasetBytes
  });
  assert('changed tree carries changes.jsonl and bulk dataset', changedFiles.has('changes.jsonl') && changedFiles.has('bulk/dataset.json.gz'));
  const changeLines = (changedFiles.get('changes.jsonl')?.toString('utf8') ?? '')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as { id: string; change: string });
  const changeById = new Map(changeLines.map((l) => [l.id, l.change]));
  assert('changes lists the changed event', changeById.get(`event/${firstEvent.id}`) === 'changed', JSON.stringify(changeLines));
  assert('changes lists the added event', changeById.get('event/ev-added-diff-test') === 'added');
  if (removedId) assert('changes lists the removed event', changeById.get(`event/${removedId}`) === 'removed');
  assert('changes has no added source lines (removed-event sources may leave with it)', !changeLines.some((l) => l.id.startsWith('source/') && l.change === 'added'), JSON.stringify(changeLines.filter((l) => l.id.startsWith('source/'))));
  assert('changed manifest names the previous release', (JSON.parse(changedFiles.get('manifest.json')?.toString('utf8') ?? '{}') as { previous?: unknown }).previous === prev.release);

  const relRoot = join(work, 'relroot');
  const dirA = join(relRoot, 'v1', '2026.05');
  const dirB = join(relRoot, 'v1', '2026.06');
  engine.publish.writeReleaseTree(dataset, { ...options, release: '2026.05', outDir: dirA });
  const prevA = previousHashesFromTree(dirA);
  engine.publish.writeReleaseTree(changedDataset, {
    ...options,
    outDir: dirB,
    previousHashes: prevA.hashes,
    previous: prevA.release,
    datasetBytes
  });
  const releasesEntries = JSON.parse(readFileSync(join(relRoot, 'releases.json'), 'utf8')) as { release: string }[];
  assert('pointers list releases newest first', releasesEntries[0]?.release === '2026.06' && releasesEntries.some((e) => e.release === '2026.05'), JSON.stringify(releasesEntries.map((e) => e.release)));
  const latest = JSON.parse(readFileSync(join(relRoot, 'v1', 'latest.json'), 'utf8')) as { release: string };
  assert('latest pointer names the newest release', latest.release === '2026.06');
  assert('pointer tree B verifies clean', engine.publish.verifyReleaseTree(dirB).errors.length === 0, engine.publish.verifyReleaseTree(dirB).errors.slice(0, 3).join('; '));

  const releasesPath = join(relRoot, 'releases.json');
  const releasesOriginal = readFileSync(releasesPath, 'utf8');
  const tamperedReleases = JSON.parse(releasesOriginal) as { dataset_hash: string }[];
  tamperedReleases[0]!.dataset_hash = `sha256:${'0'.repeat(64)}`;
  writeFileSync(releasesPath, JSON.stringify(tamperedReleases, null, 2) + '\n');
  assert('verifier catches a tampered releases.json entry', engine.publish.verifyReleaseTree(dirB).errors.some((e) => e.includes('releases.json')), engine.publish.verifyReleaseTree(dirB).errors.slice(0, 3).join('; '));
  writeFileSync(releasesPath, releasesOriginal);

  const bulkPathB = join(dirB, 'bulk', 'dataset.json.gz');
  const bulkOriginalB = readFileSync(bulkPathB);
  writeFileSync(bulkPathB, gzipSync(Buffer.from(JSON.stringify({ meta: { datasetHash: '0'.repeat(64) } }), 'utf8')));
  refreshSums(dirB);
  assert('verifier catches a tampered bulk dataset', engine.publish.verifyReleaseTree(dirB).errors.some((e) => e.includes('bulk/dataset')), engine.publish.verifyReleaseTree(dirB).errors.slice(0, 3).join('; '));
  writeFileSync(bulkPathB, bulkOriginalB);
  refreshSums(dirB);

  const changesPathB = join(dirB, 'changes.jsonl');
  const changesOriginalB = readFileSync(changesPathB, 'utf8');
  const tamperedChanges = changesOriginalB.replace(/sha256:[0-9a-f]{64}/, `sha256:${'0'.repeat(64)}`);
  writeFileSync(changesPathB, tamperedChanges);
  refreshSums(dirB);
  assert('verifier catches a tampered changes line', engine.publish.verifyReleaseTree(dirB).errors.some((e) => e.includes('changes.jsonl')), engine.publish.verifyReleaseTree(dirB).errors.slice(0, 3).join('; '));
  writeFileSync(changesPathB, changesOriginalB);
  refreshSums(dirB);
  assert('restored pointer tree verifies clean again', engine.publish.verifyReleaseTree(dirB).errors.length === 0, engine.publish.verifyReleaseTree(dirB).errors.slice(0, 3).join('; '));

  // -- default kinds: every claim kind with records ----------------------------
  const allFiles = engine.publish.buildReleaseTree(dataset, { ...options, kinds: undefined });
  const allManifest = JSON.parse(allFiles.get('manifest.json')?.toString('utf8') ?? '{}') as {
    kinds?: string[];
    corrections?: unknown;
  };
  assert(
    'default kinds ship every claim kind with records',
    Array.isArray(allManifest.kinds) && allManifest.kinds.length > 1 && allManifest.kinds.includes('event'),
    JSON.stringify(allManifest.kinds)
  );
  const allDir = join(work, 'tree-all');
  engine.publish.writeReleaseTree(dataset, { ...options, outDir: allDir });
  assert('default-kinds tree verifies clean', engine.publish.verifyReleaseTree(allDir).errors.length === 0, engine.publish.verifyReleaseTree(allDir).errors.slice(0, 3).join('; '));

  // -- bites -------------------------------------------------------------------
  const sourceById = new Map(
    (dataset.source as Record<string, unknown>[]).map((s) => [String(s.id), s])
  );
  const projectOpts = {
    release: '2026.06',
    baseUrl: 'https://data.example.invalid',
    sourceById
  };

  let threw = '';
  try {
    engine.publish.projectRecord('event', { ...firstEvent, sources: [] }, projectOpts);
  } catch (e) {
    threw = (e as Error).message;
  }
  assert('a sourceless claim is refused', /cites no source/.test(threw), threw);

  threw = '';
  try {
    engine.publish.projectRecord('event', { ...firstEvent, unpublished_note: 'x' }, projectOpts);
  } catch (e) {
    threw = (e as Error).message;
  }
  assert('an unlisted field is refused', /allowlist/.test(threw), threw);

  threw = '';
  try {
    engine.publish.projectRecord('event', { ...firstEvent, sources: ['no-such-source'] }, projectOpts);
  } catch (e) {
    threw = (e as Error).message;
  }
  assert('an unresolved source is refused', /unknown source/.test(threw), threw);

  const projected = engine.publish.projectRecord('event', firstEvent, projectOpts);
  assert('projection recomputes its own hash', projected.record_hash === engine.publish.recordHash('event', String(projected.id), projected.claim, projected.envelope));
  const env = projected.envelope as Record<string, unknown>;
  const support = env.support as Record<string, unknown>[];
  assert(
    'support is one unchecked entry per cited source',
    support.length === (env.sources as string[]).length && support.every((s) => s.state === 'unchecked')
  );

  // -- deployment publish defaults ---------------------------------------------
  const custom = createEngine({
    ...ruritania,
    publish: { baseUrl: 'https://data.custom.invalid', deploymentId: 'custom-x' }
  });
  const customRecord = custom.publish.projectRecord('event', firstEvent, { release: '2026.06', sourceById });
  assert('deployment.publish defaults reach the projection', String(customRecord.url).startsWith('https://data.custom.invalid/v1/'), String(customRecord.url));

  // -- generic kinds verify clean (envelope-named authored fields in claim) -----
  const genericDataset = {
    meta: { datasetHash: 'd'.repeat(64) },
    source: [
      {
        id: 'wire-one',
        title: 'Wire report',
        publisher: 'Wire Service',
        date: '2024-01-01',
        url: 'https://example.invalid/wire/one',
        tier: 2,
        lang: 'en'
      }
    ],
    role: [
      {
        id: 'role-generic',
        title_en: 'Generic Role',
        institution: 'inst-generic',
        authority: 3,
        sources: ['wire-one']
      }
    ],
    era: [
      {
        id: 'era-generic',
        label_en: 'Generic Era',
        start: '2020-01-01',
        end: '2021-01-01',
        thesis: 'A generic era thesis statement.',
        formula: 'f',
        accent: '#000000',
        sources: ['wire-one'],
        confidence: 'A',
        attributed_to: 'Someone'
      }
    ]
  };
  const genericDir = join(work, 'tree-generic');
  engine.publish.writeReleaseTree(genericDataset, {
    release: '2026.06',
    kinds: ['role', 'era'],
    baseUrl: 'https://data.example.invalid',
    commit: '0'.repeat(40),
    outDir: genericDir
  });
  assert(
    'generic kinds with envelope-named claim fields verify clean',
    engine.publish.verifyReleaseTree(genericDir).errors.length === 0,
    engine.publish.verifyReleaseTree(genericDir).errors.slice(0, 3).join('; ')
  );

  // -- generic questions: authored basis on some rows, none on others ------------
  const questionsDataset = {
    meta: { datasetHash: 'e'.repeat(64) },
    source: [
      {
        id: 'wire-one',
        title: 'Wire report',
        publisher: 'Wire Service',
        date: '2024-01-01',
        url: 'https://example.invalid/wire/one',
        tier: 2,
        lang: 'en'
      }
    ],
    question: [
      {
        id: 'q-one',
        question: 'First question text here?',
        kind: 'analytical',
        status: 'open',
        relates_to: [],
        references: [],
        sources: ['wire-one'],
        basis: 'reported',
        confidence: 'B',
        verification: 'unflagged'
      },
      {
        id: 'q-two',
        question: 'Second question text here?',
        kind: 'analytical',
        status: 'open',
        relates_to: [],
        references: [],
        sources: ['wire-one']
      }
    ]
  };
  const questionsDir = join(work, 'tree-questions');
  engine.publish.writeReleaseTree(questionsDataset, {
    release: '2026.06',
    kinds: ['question'],
    baseUrl: 'https://data.example.invalid',
    commit: '0'.repeat(40),
    outDir: questionsDir
  });
  assert(
    'generic questions with mixed authored basis verify clean',
    engine.publish.verifyReleaseTree(questionsDir).errors.length === 0,
    engine.publish.verifyReleaseTree(questionsDir).errors.slice(0, 3).join('; ')
  );

  // -- claim-kind CSV basis bite (checksums refreshed, only the basis check catches it)
  {
    const csvPath = join(passageDir, 'bulk', 'events.csv.gz');
    const csvOriginal = readFileSync(csvPath);
    const csvText = gunzipSync(csvOriginal).toString('utf8');
    const csvLines = csvText.trim().split('\n');
    const header = (csvLines[0] as string).split(',');
    const basisIdx = header.indexOf('basis');
    const cells = (csvLines[1] as string).split(',');
    cells[basisIdx] = 'bogus-basis';
    csvLines[1] = cells.join(',');
    writeFileSync(csvPath, gzipSync(Buffer.from(csvLines.join('\n') + '\n', 'utf8')));
    refreshSums(passageDir);
    const biteErrors = engine.publish.verifyReleaseTree(passageDir).errors;
    assert(
      'claim-kind CSV row with invalid basis still fails',
      biteErrors.some((e) => e.includes('basis')),
      biteErrors.slice(0, 3).join('; ')
    );
    writeFileSync(csvPath, csvOriginal);
    refreshSums(passageDir);

    // Valid enum value, wrong record: equality with the envelope is what catches it.
    const wrongBasis = (csvLines[1] as string).split(',');
    wrongBasis[basisIdx] = 'documented';
    csvLines[1] = wrongBasis.join(',');
    writeFileSync(csvPath, gzipSync(Buffer.from(csvLines.join('\n') + '\n', 'utf8')));
    refreshSums(passageDir);
    const wrongErrors = engine.publish.verifyReleaseTree(passageDir).errors;
    assert(
      'claim-kind CSV row with another valid basis still fails',
      wrongErrors.some((e) => e.includes('basis disagrees with its record envelope')),
      wrongErrors.slice(0, 3).join('; ')
    );
    writeFileSync(csvPath, csvOriginal);
    refreshSums(passageDir);
  }

  // -- release pointers order patch releases numerically --------------------------
  {
    const ptrRoot = join(work, 'ptrroot');
    for (const rel of ['2026.12.2', '2026.12.10']) {
      engine.publish.writeReleaseTree(passageDataset, {
        release: rel,
        kinds: ['event'],
        baseUrl: 'https://data.example.invalid',
        commit: '0'.repeat(40),
        outDir: join(ptrRoot, 'v1', rel)
      });
    }
    const ptrEntries = JSON.parse(readFileSync(join(ptrRoot, 'releases.json'), 'utf8')) as { release: string }[];
    assert(
      'releases.json orders patch releases numerically',
      ptrEntries[0]?.release === '2026.12.10' && ptrEntries[1]?.release === '2026.12.2',
      JSON.stringify(ptrEntries.map((e) => e.release))
    );
    const ptrLatest = JSON.parse(readFileSync(join(ptrRoot, 'v1', 'latest.json'), 'utf8')) as { release: string };
    assert('latest.json points at the numeric newest patch', ptrLatest.release === '2026.12.10', ptrLatest.release);
  }

  // -- code-unit ordering with mixed dash/underscore and case ids ------------------
  {
    const sortDataset = structuredClone(passageDataset) as Record<string, unknown>;
    const base = (sortDataset.event as Record<string, unknown>[])[0] as Record<string, unknown>;
    sortDataset.event = ['ev-1', 'ev_1', 'Beta', 'alpha'].map((id) => ({ ...base, id }));
    const sortDir = join(work, 'tree-sort');
    engine.publish.writeReleaseTree(sortDataset, {
      release: '2026.06',
      kinds: ['event'],
      baseUrl: 'https://data.example.invalid',
      commit: '0'.repeat(40),
      outDir: sortDir
    });
    assert(
      'mixed dash/underscore/case ids build and verify clean',
      engine.publish.verifyReleaseTree(sortDir).errors.length === 0,
      engine.publish.verifyReleaseTree(sortDir).errors.slice(0, 3).join('; ')
    );
  }

  // -- CLI previous-tree detection orders patch releases numerically -------------
  const patchRoot = join(work, 'patchroot');
  for (const rel of ['2026.12.2', '2026.12.10']) {
    engine.publish.writeReleaseTree(dataset, {
      ...options,
      release: rel,
      kinds: ['event'],
      outDir: join(patchRoot, 'v1', rel)
    });
  }
  const patchRun = runCli([
    'release-tree',
    'examples/ruritania',
    '--release',
    '2027.01',
    '--kinds',
    'event',
    '--dataset',
    join(distDir, 'dataset.json'),
    '--out',
    join(patchRoot, 'v1', '2027.01')
  ]);
  assert('cli release-tree with patch siblings exits 0', patchRun.status === 0, `${patchRun.status} ${patchRun.stdout}${patchRun.stderr}`);
  const patchManifest = JSON.parse(
    readFileSync(join(patchRoot, 'v1', '2027.01', 'manifest.json'), 'utf8')
  ) as { previous?: unknown };
  assert('previous release is the numeric newest patch', patchManifest.previous === '2026.12.10', String(patchManifest.previous));

  // -- CLI end to end ------------------------------------------------------------
  const cliTree = join(work, 'release', 'v1', '2026.06');
  mkdirSync(join(work, 'release', 'v1'), { recursive: true });
  const treeRun = runCli([
    'release-tree',
    'examples/ruritania',
    '--release',
    '2026.06',
    '--kinds',
    'event',
    '--out',
    cliTree
  ]);
  assert('cli release-tree exits 0', treeRun.status === 0, `${treeRun.status} ${treeRun.stdout}${treeRun.stderr}`);
  const verifyRun = runCli(['release-verify', join(work, 'release')]);
  assert('cli release-verify exits 0 on the release root', verifyRun.status === 0, `${verifyRun.status} ${verifyRun.stdout}${verifyRun.stderr}`);
  const verifyTreeRun = runCli(['release-verify', cliTree]);
  assert('cli release-verify exits 0 on one tree', verifyTreeRun.status === 0, `${verifyTreeRun.status} ${verifyTreeRun.stdout}${verifyTreeRun.stderr}`);
  const verifyBadRun = runCli(['release-verify', work]);
  assert('cli release-verify exits 2 without a tree', verifyBadRun.status === 2, `${verifyBadRun.status}`);
} finally {
  rmSync(work, { recursive: true, force: true });
}

console.log(`\n${passes}/${passes + failures} checks passed\n`);
if (failures) process.exit(1);
