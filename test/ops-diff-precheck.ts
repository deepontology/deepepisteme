/**
 * test/ops-diff-precheck.ts: the generic ops harness, offline.
 *
 * Covers the deployment loader on the three example deployments, the
 * canonical structural diff (identical ignoring meta.generated, scalar
 * change, added and removed records, drop paths), and the source
 * pre-checker against a mock fetch that never touches the network:
 * alive and found-live, not-found, no-excerpt, redirected, dead with a
 * Wayback snapshot, blocked, timeout, network retries, and non-HTML
 * unreadable.
 */

import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadDeployment, readExceptionRegister } from '../src/ops/loader.ts';
import { initDeployment } from '../src/ops/init.ts';
import { canonicalDiff, formatCanonicalDiff } from '../src/ops/diff.ts';
import {
  decodeEntities,
  foldPageText,
  matchExcerpt,
  precheckSource,
  precheckSources,
  type PrecheckOptions,
  type PrecheckSource
} from '../src/ops/precheck.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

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

// ---------------------------------------------------------------------------
// Loader
// ---------------------------------------------------------------------------

{
  const cases: Array<{ dir: string; name: string }> = [
    { dir: 'examples/ruritania', name: 'Ruritania' },
    { dir: 'examples/deepslop', name: 'Deep Slop' }
  ];
  for (const { dir, name } of cases) {
    const loaded = await loadDeployment(join(ROOT, dir));
    assert(`${name}: dir is resolved`, loaded.dir === resolve(join(ROOT, dir)), loaded.dir);
    assert(`${name}: deploymentPath names deployment.ts`, loaded.deploymentPath.endsWith(join('deployment.ts')), loaded.deploymentPath);
    assert(`${name}: engine built from the deployment`, loaded.engine.deployment.name === name, loaded.engine.deployment.name);
    assert(`${name}: kinds are registered`, loaded.engine.kinds.size > 0, String(loaded.engine.kinds.size));
    const sourceRows = loaded.raw.source;
    assert(`${name}: raw sources are read`, Array.isArray(sourceRows) && sourceRows.length > 0, String(sourceRows?.length));
    const peopleRows = loaded.raw.person;
    assert(`${name}: raw people are read`, Array.isArray(peopleRows) && peopleRows.length > 0, String(peopleRows?.length));
    assert(`${name}: every raw value is a list`, Object.values(loaded.raw).every((list) => Array.isArray(list)));
    assert(`${name}: no register when the deployment ships none`, loaded.register === undefined);
  }

  // A second load of the same dir resolves the same way.
  const rel = await loadDeployment(join(ROOT, 'examples/ruritania'));
  assert('loader accepts the ruritania dir', rel.engine.deployment.name === 'Ruritania');
}

{
  let threw = false;
  let message = '';
  try {
    await loadDeployment(join(tmpdir(), 'deepepisteme-no-such-deployment-xyz'));
  } catch (e) {
    threw = true;
    message = (e as Error).message;
  }
  assert('loader throws on a missing deployment.ts', threw && message.includes('deployment.ts'), message);
}

{
  const work = mkdtempSync(join(tmpdir(), 'deepepisteme-register-'));
  try {
    mkdirSync(join(work, 'data'), { recursive: true });
    writeFileSync(
      join(work, 'data', 'source-exceptions.yaml'),
      [
        '- rule: no-source',
        '  kind: position',
        '  id: pos-1',
        '  owner: Test Owner',
        '  deadline: "2027-01-01"',
        '  reason: "source is on order for testing"',
        '- rule: basis-override',
        '  kind: person',
        '  id: person-1',
        '  owner: Test Owner',
        '  deadline: "2027-06-01"',
        '  reason: "authored basis is upgraded for testing"',
        '  implied: reported',
        '  authored: documented',
        ''
      ].join('\n'),
      'utf8'
    );
    const register = readExceptionRegister(work);
    assert('register: file present yields a register', register !== undefined);
    const source = register?.sourceExceptions.get('position:pos-1');
    assert(
      'register: source exception carries rule, expires and reason',
      source?.rule === 'no-source' && source?.expires === '2027-01-01' && source.reason.includes('on order'),
      JSON.stringify(source)
    );
    const basis = register?.basisOverrides.get('person:person-1:reported>documented');
    assert(
      'register: basis override carries reason, source and expires',
      basis?.reason?.includes('upgraded') === true && basis?.source === '2027-06-01' && basis?.expires === '2027-06-01',
      JSON.stringify(basis)
    );
    assert('register: absent file yields undefined', readExceptionRegister(join(work, 'nope')) === undefined);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

{
  // A wrongly shaped exception register must fail loudly, not silently
  // drop live exceptions the way a non-list coercion to [] would.
  const work = mkdtempSync(join(tmpdir(), 'deepepisteme-register-shape-'));
  try {
    mkdirSync(join(work, 'data'), { recursive: true });
    const registerPath = join(work, 'data', 'source-exceptions.yaml');

    writeFileSync(registerPath, 'id: not-a-list\nrule: no-source\n', 'utf8');
    let mappingThrew = false;
    let mappingMessage = '';
    try {
      readExceptionRegister(work);
    } catch (e) {
      mappingThrew = true;
      mappingMessage = (e as Error).message;
    }
    assert(
      'register: a mapping throws naming source-exceptions.yaml',
      mappingThrew && mappingMessage.includes('source-exceptions.yaml'),
      mappingMessage
    );

    writeFileSync(registerPath, 'just a scalar\n', 'utf8');
    let scalarThrew = false;
    let scalarMessage = '';
    try {
      readExceptionRegister(work);
    } catch (e) {
      scalarThrew = true;
      scalarMessage = (e as Error).message;
    }
    assert(
      'register: a scalar throws naming source-exceptions.yaml',
      scalarThrew && scalarMessage.includes('source-exceptions.yaml'),
      scalarMessage
    );

    for (const [label, content] of [
      ['a null entry', '- null\n'],
      ['a scalar entry', '- bogus\n'],
      ['an entry missing deadline', '- id: ev-x\n  rule: no-source\n  kind: event\n  reason: because\n']
    ] as const) {
      writeFileSync(registerPath, content, 'utf8');
      let entryThrew = false;
      let entryMessage = '';
      try {
        readExceptionRegister(work);
      } catch (e) {
        entryThrew = true;
        entryMessage = (e as Error).message;
      }
      assert(
        `register: ${label} throws a named readExceptionRegister error`,
        entryThrew &&
          entryMessage.includes('readExceptionRegister') &&
          entryMessage.includes('entry 0') &&
          !entryMessage.includes('undefined:undefined'),
        entryMessage
      );
    }

    writeFileSync(registerPath, '', 'utf8');
    const empty = readExceptionRegister(work);
    assert(
      'register: an empty file yields an empty register',
      empty !== undefined && empty.sourceExceptions.size === 0 && empty.basisOverrides.size === 0
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

{
  // A wrongly shaped data file must fail loudly, not silently lose its
  // records. Missing files and explicitly empty files stay zero records.
  const work = mkdtempSync(join(ROOT, '.tmp-loader-'));
  try {
    const dir = initDeployment(join(work, 'deployment'), {
      template: 'minimal',
      engineSpecifier: pathToFileURL(join(ROOT, 'src', 'index.ts')).href
    }).dir;
    const claimsPath = join(dir, 'data', 'claims.yaml');

    const expectThrow = async (label: string, content: string) => {
      writeFileSync(claimsPath, content, 'utf8');
      let threw = false;
      let message = '';
      try {
        await loadDeployment(dir);
      } catch (e) {
        threw = true;
        message = (e as Error).message;
      }
      assert(label, threw && message.includes('claims.yaml'), message);
    };

    await expectThrow('loader: a mapping in claims.yaml throws naming the file', 'id: not-a-list\nstatement: replaced\n');
    await expectThrow('loader: a scalar in claims.yaml throws naming the file', 'just a scalar\n');

    writeFileSync(claimsPath, '', 'utf8');
    const emptied = await loadDeployment(dir);
    assert('loader: an empty claims.yaml is zero records', Array.isArray(emptied.raw.claim) && emptied.raw.claim.length === 0);

    writeFileSync(claimsPath, '[]\n', 'utf8');
    const listed = await loadDeployment(dir);
    assert('loader: an explicit empty list is zero records', Array.isArray(listed.raw.claim) && listed.raw.claim.length === 0);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Canonical diff
// ---------------------------------------------------------------------------

{
  const before = {
    meta: { generated: '2026-01-01T00:00:00.000Z', jurisdiction: 'Ruritania' },
    people: [
      { id: 'vodrik', name_en: 'Aleks Vodrik', timeline: [{ from: 1956, to: 1961 }] },
      { id: 'halbeck', name_en: 'Mira Halbeck', timeline: [{ from: 1961, to: 1974 }] }
    ]
  };
  const after = {
    people: [
      { timeline: [{ from: 1956, to: 1961 }], name_en: 'Aleks Vodrik', id: 'vodrik' },
      { id: 'halbeck', name_en: 'Mira Halbeck', timeline: [{ from: 1961, to: 1974 }] }
    ],
    meta: { jurisdiction: 'Ruritania', generated: '2027-05-05T00:00:00.000Z' }
  };

  const identical = canonicalDiff(before, after);
  assert('diff: identical ignoring meta.generated has 0 diffs', identical.totalChanges === 0, String(identical.totalChanges));
  assert('diff: identical report is clean', identical.clean === true && identical.hasDifferences === false);
  assert('diff: identical groups are empty', identical.groups.length === 0);
  assert(
    'diff: identical format is the no-differences line',
    formatCanonicalDiff(identical) === 'no differences in the canonical projection',
    formatCanonicalDiff(identical)
  );

  const scalarAfter = structuredClone(before) as typeof before;
  scalarAfter.people[0].name_en = 'Aleksandr Vodrik';
  const scalar = canonicalDiff(before, scalarAfter);
  assert('diff: scalar change counts one path', scalar.totalChanges === 1, String(scalar.totalChanges));
  assert('diff: scalar change is not clean', scalar.clean === false && scalar.hasDifferences === true);
  assert('diff: scalar group is keyed by name_en', scalar.groups.length === 1 && scalar.groups[0].key === 'name_en', JSON.stringify(scalar.groups));
  assert(
    'diff: scalar entry carries old, new and count',
    scalar.groups[0].scalar.length === 1 &&
      scalar.groups[0].scalar[0].count === 1 &&
      scalar.groups[0].scalar[0].old === 'Aleks Vodrik' &&
      scalar.groups[0].scalar[0].new === 'Aleksandr Vodrik',
    JSON.stringify(scalar.groups[0]?.scalar)
  );
  const scalarText = formatCanonicalDiff(scalar);
  assert('diff: scalar format names key and values', scalarText.includes('name_en: 1') && scalarText.includes('"Aleks Vodrik" -> "Aleksandr Vodrik"'), scalarText);
  assert('diff: scalar format ends with the summary line', scalarText.trimEnd().endsWith('1 changed path across 1 key'), scalarText);

  const repeatedAfter = structuredClone(before) as typeof before;
  repeatedAfter.people[0].name_en = 'Changed Name';
  repeatedAfter.people[1].name_en = 'Changed Name';
  const repeated = canonicalDiff(before, repeatedAfter);
  // Two different old values cannot share one scalar label, so this is two groups entries under one key.
  assert('diff: repeated key groups under one group', repeated.groups.length === 1 && repeated.groups[0].count === 2, JSON.stringify(repeated.groups));

  const addedAfter = structuredClone(before) as typeof before;
  addedAfter.people.push({ id: 'new-person', name_en: 'New Person', timeline: [] });
  const added = canonicalDiff(before, addedAfter);
  assert('diff: added record counts one path', added.totalChanges === 1, String(added.totalChanges));
  assert(
    'diff: added record is reported under people with its path',
    added.groups.some((g) => g.key === 'people' && g.added.includes('people[2]')),
    JSON.stringify(added.groups)
  );
  assert('diff: added format names the path', formatCanonicalDiff(added).includes('added 1: people[2]'), formatCanonicalDiff(added));

  const removedAfter = structuredClone(before) as typeof before;
  removedAfter.people.pop();
  const removed = canonicalDiff(before, removedAfter);
  assert('diff: removed record counts one path', removed.totalChanges === 1, String(removed.totalChanges));
  assert(
    'diff: removed record is reported under people with its path',
    removed.groups.some((g) => g.key === 'people' && g.removed.includes('people[1]')),
    JSON.stringify(removed.groups)
  );
  assert('diff: removed format names the path', formatCanonicalDiff(removed).includes('removed 1: people[1]'), formatCanonicalDiff(removed));

  const fieldAfter = structuredClone(before) as typeof before;
  (fieldAfter.people[0] as Record<string, unknown>).tagline = 'A new field';
  const fieldAdded = canonicalDiff(before, fieldAfter);
  assert(
    'diff: added field is keyed by the field name',
    fieldAdded.groups.some((g) => g.key === 'tagline' && g.added.includes('people[0].tagline')),
    JSON.stringify(fieldAdded.groups)
  );

  const droppedAfter = structuredClone(before) as typeof before;
  droppedAfter.people[0].timeline = [{ from: 1900, to: 1999 }];
  (droppedAfter.meta as Record<string, unknown>).shippedKB = 9999;
  const withDrops = canonicalDiff(before, droppedAfter, { drop: ['people[].timeline', 'meta.shippedKB'] });
  assert('diff: drop paths produce 0 diffs', withDrops.totalChanges === 0, formatCanonicalDiff(withDrops));
  const withoutDrops = canonicalDiff(before, droppedAfter);
  assert('diff: without drops the same change is reported', withoutDrops.totalChanges > 0, String(withoutDrops.totalChanges));
  assert(
    'diff: inputs are not mutated by projecting',
    before.people[0].timeline[0].from === 1956 && before.meta.generated === '2026-01-01T00:00:00.000Z'
  );
}

// ---------------------------------------------------------------------------
// Precheck: pure helpers
// ---------------------------------------------------------------------------

{
  assert('decodeEntities: named amp', decodeEntities('fish &amp; chips') === 'fish & chips');
  assert('decodeEntities: lt and gt', decodeEntities('&lt;b&gt;') === '<b>');
  assert('decodeEntities: decimal numeric', decodeEntities('caf&#233;') === 'café');
  assert('decodeEntities: hex numeric', decodeEntities('caf&#xE9;') === 'café');
  assert('decodeEntities: unknown entity is left alone', decodeEntities('&nosuchentity;') === '&nosuchentity;');
  assert('decodeEntities: nbsp becomes a space', decodeEntities('a&nbsp;b') === 'a b');
}

{
  const folded = foldPageText(
    '<style>body { color: red; }</style><script>var secret = 1;</script><!-- hidden note --><p>Caf&eacute; &amp; Th&eacute; Society</p>'
  );
  assert('foldPageText: strips style', !folded.includes('color'), folded);
  assert('foldPageText: strips script', !folded.includes('secret'), folded);
  assert('foldPageText: strips comments', !folded.includes('hidden'), folded);
  assert('foldPageText: folds tags, entities and case', folded === 'cafe the society', folded);
  assert('matchExcerpt: folded excerpt matches folded page', matchExcerpt('Cafe Society', '<p>CAFÉ   society</p>') === true);
  assert('matchExcerpt: absent excerpt does not match', matchExcerpt('missing words here', '<p>other text entirely</p>') === false);
  assert('matchExcerpt: very short excerpt never matches', matchExcerpt('ab', '<p>ab ab ab</p>') === false);
}

// ---------------------------------------------------------------------------
// Precheck: mock fetch
// ---------------------------------------------------------------------------

interface FakeResponseOptions {
  status?: number;
  body?: string;
  url?: string;
  contentType?: string | null;
  json?: unknown;
}

function fakeResponse(opts: FakeResponseOptions = {}): Response {
  const status = opts.status ?? 200;
  const contentType = opts.contentType === undefined ? 'text/html; charset=utf-8' : opts.contentType;
  const response = {
    status,
    ok: status >= 200 && status < 300,
    url: opts.url ?? '',
    headers: {
      get(name: string) {
        return name.toLowerCase() === 'content-type' ? contentType : null;
      }
    },
    text: async () => opts.body ?? '',
    json: async () => opts.json,
    body: { cancel: async () => undefined }
  };
  return response as unknown as Response;
}

interface MockFetch {
  fetchImpl: typeof fetch;
  calls: string[];
  userAgents: string[];
  countFor(predicate: (url: string) => boolean): number;
}

function mockFetch(handler: (url: string) => Response): MockFetch {
  const calls: string[] = [];
  const userAgents: string[] = [];
  const fetchImpl = (async (input: unknown, init?: { headers?: Record<string, string> }) => {
    let url = '';
    if (typeof input === 'string') url = input;
    else if (input instanceof URL) url = input.href;
    else url = String((input as { url?: string }).url ?? input);
    calls.push(url);
    userAgents.push(init?.headers?.['user-agent'] ?? '');
    return handler(url);
  }) as unknown as typeof fetch;
  return {
    fetchImpl,
    calls,
    userAgents,
    countFor(predicate) {
      return calls.filter(predicate).length;
    }
  };
}

const offline: PrecheckOptions = { delayMs: 0, timeoutMs: 1000, waybackApi: null };

{
  const mock = mockFetch((url) =>
    fakeResponse({
      url,
      body: '<html><body><p>The Gazette published the decree on Tuesday.</p></body></html>'
    })
  );
  const line = await precheckSource(
    { id: 'src-alive', url: 'https://example.test/alive', excerpt: 'gazette published the decree' },
    { ...offline, fetchImpl: mock.fetchImpl }
  );
  assert('precheck: alive status', line.status === 'alive', JSON.stringify(line));
  assert('precheck: alive http 200', line.http === 200, String(line.http));
  assert('precheck: alive excerpt found-live', line.excerpt === 'found-live', line.excerpt);
  assert('precheck: waybackApi null skips the lookup', mock.calls.length === 1 && mock.calls[0] === 'https://example.test/alive', mock.calls.join(','));
  assert('precheck: default user agent', mock.userAgents[0] === 'deepepisteme-precheck', mock.userAgents[0]);
}

{
  const mock = mockFetch((url) => fakeResponse({ url, body: '<p>Entirely different wording.</p>' }));
  const lines = await precheckSources(
    [
      { id: 'src-missing-excerpt', url: 'https://example.test/not-found', excerpt: 'the quoted sentence' },
      { id: 'src-no-excerpt', url: 'https://example.test/no-excerpt' }
    ],
    { ...offline, fetchImpl: mock.fetchImpl, userAgent: 'test-agent/1.0' }
  );
  assert('precheck: batch returns one line per source in order', lines.length === 2 && lines[0].id === 'src-missing-excerpt');
  assert('precheck: absent excerpt is not-found', lines[0].status === 'alive' && lines[0].excerpt === 'not-found', JSON.stringify(lines[0]));
  assert('precheck: missing excerpt is no-excerpt', lines[1].excerpt === 'no-excerpt', JSON.stringify(lines[1]));
  assert('precheck: custom user agent is sent', mock.userAgents.every((ua) => ua === 'test-agent/1.0'), mock.userAgents.join(','));
}

{
  const mock = mockFetch((url) =>
    fakeResponse({
      url: 'https://example.test/new-home',
      body: '<p>Redirected page with the quoted sentence intact.</p>'
    })
  );
  const line = await precheckSource(
    { id: 'src-redirect', url: 'https://example.test/old-home', excerpt: 'quoted sentence intact' },
    { ...offline, fetchImpl: mock.fetchImpl }
  );
  assert('precheck: changed final url is redirected', line.status === 'redirected', JSON.stringify(line));
  assert('precheck: redirected keeps final_url', line.final_url === 'https://example.test/new-home', line.final_url ?? '');
  assert('precheck: redirected excerpt still found-live', line.excerpt === 'found-live', line.excerpt);
}

{
  const snapshotUrl = 'https://web.archive.org/web/20200101000000/https://example.test/dead';
  const mock = mockFetch((url) => {
    if (url.startsWith('https://wayback.test/available')) {
      return fakeResponse({
        url,
        contentType: 'application/json',
        json: {
          url: 'https://example.test/dead',
          archived_snapshots: {
            closest: { available: true, url: snapshotUrl, timestamp: '20200101000000' }
          }
        }
      });
    }
    if (url === snapshotUrl) {
      return fakeResponse({ url, body: '<p>Archived text with the quoted sentence preserved.</p>' });
    }
    return fakeResponse({ url, status: 404, body: '<p>Not here any more.</p>' });
  });
  const line = await precheckSource(
    { id: 'src-dead-snapshot', url: 'https://example.test/dead', excerpt: 'quoted sentence preserved' },
    { ...offline, fetchImpl: mock.fetchImpl, waybackApi: 'https://wayback.test/available' }
  );
  assert('precheck: 404 is dead', line.status === 'dead' && line.http === 404, JSON.stringify(line));
  assert('precheck: dead with snapshot excerpt is found-snapshot', line.excerpt === 'found-snapshot', line.excerpt);
  assert('precheck: snapshot url and timestamp recorded', line.snapshot_url === snapshotUrl && line.snapshot_timestamp === '20200101000000', JSON.stringify(line));
}

{
  const mock = mockFetch((url) => fakeResponse({ url, status: 403, body: '<p>Forbidden</p>' }));
  const line = await precheckSource(
    { id: 'src-blocked', url: 'https://example.test/blocked', excerpt: 'quoted sentence' },
    { ...offline, fetchImpl: mock.fetchImpl }
  );
  assert('precheck: 403 is blocked, not dead', line.status === 'blocked' && line.http === 403, JSON.stringify(line));
}

{
  const mock = mockFetch(() => {
    const error = new Error('timed out');
    error.name = 'TimeoutError';
    throw error;
  });
  const line = await precheckSource(
    { id: 'src-timeout', url: 'https://example.test/slow', excerpt: 'quoted sentence' },
    { ...offline, fetchImpl: mock.fetchImpl }
  );
  assert('precheck: TimeoutError is timeout', line.status === 'timeout' && line.http === null, JSON.stringify(line));
  assert('precheck: timeout excerpt is unreadable', line.excerpt === 'unreadable', line.excerpt);
  assert('precheck: timeout is not retried', mock.countFor((u) => u.includes('slow')) === 1, mock.calls.join(','));
}

{
  let attempts = 0;
  const mock = mockFetch((url) => {
    attempts++;
    if (attempts <= 2) throw new TypeError('fetch failed');
    return fakeResponse({ url, body: '<p>The quoted sentence survives a retry.</p>' });
  });
  const line = await precheckSource(
    { id: 'src-retry', url: 'https://example.test/flaky', excerpt: 'quoted sentence survives' },
    { ...offline, fetchImpl: mock.fetchImpl }
  );
  assert('precheck: network errors are retried until success', line.status === 'alive' && line.excerpt === 'found-live', JSON.stringify(line));
  assert('precheck: retry success took three attempts', attempts === 3, String(attempts));
}

{
  const mock = mockFetch(() => {
    throw new TypeError('connection refused');
  });
  const line = await precheckSource(
    { id: 'src-down', url: 'https://example.test/down', excerpt: 'quoted sentence' },
    { ...offline, fetchImpl: mock.fetchImpl, maxRetries: 1 }
  );
  assert('precheck: exhausted network retries are dead', line.status === 'dead' && line.http === null, JSON.stringify(line));
  assert('precheck: exhausted retries made maxRetries + 1 attempts', mock.calls.length === 2, String(mock.calls.length));
}

{
  const mock = mockFetch((url) =>
    fakeResponse({ url, contentType: 'application/pdf', body: 'quoted sentence in binary clothing' })
  );
  const line = await precheckSource(
    { id: 'src-pdf', url: 'https://example.test/paper.pdf', excerpt: 'quoted sentence' },
    { ...offline, fetchImpl: mock.fetchImpl }
  );
  assert('precheck: non-HTML 200 is alive', line.status === 'alive' && line.http === 200, JSON.stringify(line));
  assert('precheck: non-HTML excerpt is unreadable', line.excerpt === 'unreadable', line.excerpt);
}

console.log(`\n  ${passes} passed, ${failures} failed\n`);
if (failures) process.exit(1);
