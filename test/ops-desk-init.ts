/**
 * test/ops-desk-init.ts: the Verification Desk engine and the scaffolder.
 *
 * Init: every template scaffolds in a temp directory (inside the repo root
 * so the scaffolded deployment resolves zod and the local engine), imports
 * cleanly through the engine specifier passed in, and checks with zero
 * errors and zero warnings. The kernel helpers a scaffolded deployment
 * imports are derived from that same engine specifier, ending at
 * src/kernel/index.ts in this checkout.
 *
 * Desk: queue ordering by risk, packet building, all five verdict writes
 * on real YAML text through the splicer, and the session TSV line.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parse as parseYaml } from 'yaml';
import { createEngine, type Deployment, type RawDataset } from '../src/engine.ts';
import { ruritania } from '../examples/ruritania/deployment.ts';
import { verifiedGrounded } from '../src/kernel/rules.ts';
import {
  appendDeskSession,
  applyDeskVerdict,
  buildDeskPacket,
  buildDeskQueue,
  formatDeskSessionHeader,
  formatDeskSessionRow,
  median,
  verdictSeconds,
  MAX_IDLE_SECONDS
} from '../src/ops/desk.ts';
import { initDeployment, type InitTemplate } from '../src/ops/init.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const ENGINE_SPEC = pathToFileURL(join(ROOT, 'src', 'index.ts')).href;
const KERNEL_SPEC = pathToFileURL(join(ROOT, 'src', 'kernel', 'index.ts')).href;

let failures = 0;
let passes = 0;
const tempDirs: string[] = [];

function assert(name: string, cond: boolean, detail = '') {
  if (cond) {
    passes++;
    console.log('  ok    ' + name);
  } else {
    failures++;
    console.error('  FAIL  ' + name + (detail ? ': ' + detail : ''));
  }
}

function tempDir(label: string): string {
  const dir = mkdtempSync(join(ROOT, '.tmp-ops-' + label + '-'));
  tempDirs.push(dir);
  return dir;
}

function cleanup() {
  for (const dir of tempDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best effort: a leftover temp dir is reported by the gate below.
    }
  }
}

async function loadScaffold(dir: string): Promise<Deployment> {
  const loaded = (await import(pathToFileURL(join(dir, 'deployment.ts')).href)) as { default: Deployment };
  return loaded.default;
}

function rawFor(dir: string, deployment: Deployment) {
  const engine = createEngine(deployment);
  const raw: Record<string, unknown[]> = {};
  for (const def of engine.kinds.values()) {
    const path = join(dir, 'data', def.file);
    if (!existsSync(path)) continue;
    const parsed = parseYaml(readFileSync(path, 'utf8'));
    raw[def.kind] = Array.isArray(parsed) ? parsed : [];
  }
  return { engine, raw: raw as RawDataset };
}

async function testInitTemplate(template: InitTemplate, name: string) {
  const parent = tempDir(template);
  const dir = join(parent, 'deployment');
  const result = initDeployment(dir, { template, name, engineSpecifier: ENGINE_SPEC });

  assert(template + ': result carries dir and template', result.dir === dir && result.template === template);
  for (const rel of [
    'deployment.ts',
    'site.json',
    'package.json',
    'README.md',
    'AGENTS.md',
    'agents/researcher.md',
    'agents/editor.md',
    'agents/auditor.md',
    'agents/site-builder.md',
    'data/contrib/README.md',
    '.github/workflows/deploy.yml'
  ]) {
    assert(template + ': scaffolds ' + rel, result.files.includes(rel) && existsSync(join(dir, rel)));
  }
  const agentsMd = readFileSync(join(dir, 'AGENTS.md'), 'utf8');
  assert(
    template + ': AGENTS.md names deployment and recommended subagent roles',
    agentsMd.includes(name) &&
      agentsMd.includes('agents/researcher.md') &&
      agentsMd.includes('agents/editor.md') &&
      agentsMd.includes('agents/auditor.md') &&
      agentsMd.includes('agents/site-builder.md') &&
      agentsMd.includes('data/contrib/')
  );
  assert(template + ': scaffolds data records', result.files.some((f) => f.startsWith('data/') && f.endsWith('.yaml')));

  const site = JSON.parse(readFileSync(join(dir, 'site.json'), 'utf8')) as Record<string, unknown>;
  assert(
    template + ': site.json is a clean starter config',
    site.title === name &&
      typeof site.subtitle === 'string' &&
      typeof site.tagline === 'string' &&
      site.license === 'CC-BY-4.0' &&
      site.defaultTheme === 'system' &&
      typeof site.accent === 'string' &&
      (site.accent as string).length > 0,
    JSON.stringify(site)
  );

  const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as {
    scripts?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  const scripts = pkg.scripts ?? {};
  assert(
    template + ': package.json has check, check:links, build, site, serve and diff scripts (and no npm precheck hook)',
    ['check', 'check:links', 'build', 'site', 'serve', 'diff'].every(
      (k) => typeof scripts[k] === 'string' && scripts[k].length > 0
    ) && scripts.precheck === undefined,
    JSON.stringify(scripts)
  );
  assert(
    template + ': package.json declares tsx in devDependencies',
    typeof pkg.devDependencies?.tsx === 'string' && pkg.devDependencies.tsx.length > 0,
    JSON.stringify(pkg.devDependencies)
  );

  const readme = readFileSync(join(dir, 'README.md'), 'utf8');
  assert(
    template + ': README lists the starter commands',
    readme.includes('npm run check') && readme.includes('npm run build') &&
      readme.includes('npm run site') && readme.includes('npm run serve')
  );

  const workflow = readFileSync(join(dir, '.github/workflows/deploy.yml'), 'utf8');
  assert(
    template + ': workflow runs check and build',
    workflow.includes('npm run check') && workflow.includes('npm run build') && workflow.includes('actions/checkout')
  );

  const deploymentText = readFileSync(join(dir, 'deployment.ts'), 'utf8');
  assert(template + ': deployment imports the engine specifier', deploymentText.includes(ENGINE_SPEC));
  if (template === 'minimal' || template === 'ai' || template === 'finance') {
    assert(template + ': deployment imports the derived kernel path', deploymentText.includes(KERNEL_SPEC));
  }
  if (template === 'minimal') {
    assert(
      'minimal: atlas is off and one custom claim kind is dated with required sources',
      deploymentText.includes('include: false') &&
        deploymentText.includes("kind: 'claim'") &&
        deploymentText.includes('requiresSources: true') &&
        deploymentText.includes('dated:')
    );
  }
  if (template === 'ai' || template === 'finance') {
    assert(
      template + ': no country furniture in the deployment',
      !/gazette/i.test(deploymentText) && !deploymentText.includes('bbox')
    );
  }

  const deployment = await loadScaffold(dir);
  const { engine, raw } = rawFor(dir, deployment);
  const checked = engine.check(raw);
  const summary = checked.findings.map((f) => f.rule + ' ' + f.record?.kind + ':' + f.record?.id + ' ' + f.message).join(' | ');
  assert(template + ': scaffolded deployment checks ok', checked.ok === true, summary);
  assert(
    template + ': scaffolded deployment has 0 errors and 0 warnings',
    checked.findings.length === 0,
    summary
  );
  return { dir, engine, raw, checked };
}

async function testInitRefusal() {
  const parent = tempDir('refusal');
  const dir = join(parent, 'occupied');
  // initDeployment creates the directory when scaffolding; make it non-empty first.
  const seeded = initDeployment(dir, { template: 'minimal', engineSpecifier: ENGINE_SPEC });
  assert('refusal setup: first scaffold succeeds', seeded.files.length > 0);

  let threw = false;
  let message = '';
  try {
    initDeployment(dir, { template: 'minimal', engineSpecifier: ENGINE_SPEC });
  } catch (e) {
    threw = true;
    message = (e as Error).message;
  }
  assert('init refuses a non-empty directory without force', threw && message.includes('not empty'), message);

  let forced = false;
  try {
    const again = initDeployment(dir, { template: 'minimal', engineSpecifier: ENGINE_SPEC, force: true });
    forced = again.files.includes('deployment.ts');
  } catch {
    forced = false;
  }
  assert('init scaffolds over a directory with force: true', forced);
}

function testDeskQueueAndPacket() {
  const engine = createEngine(ruritania);
  const raw = {
    source: [
      { id: 's-tier1', title: 'Primary record one', publisher: 'The Gazette', date: '2024-01-01', url: 'https://example.invalid/s1', tier: 1 },
      { id: 's-tier3', title: 'Reported news one', publisher: 'The Herald', date: '2024-02-01', url: 'https://example.invalid/s3', tier: 3 },
      { id: 's-tier5', title: 'Circulating post one', publisher: 'Anonymous', date: '2024-03-01', url: 'https://example.invalid/s5', tier: 5 }
    ],
    person: [
      { id: 'doc-person', name_en: 'Doc Person', layers: ['political'], confidence: 'A', sources: ['s-tier1'] },
      {
        id: 'doc-reviewed',
        name_en: 'Doc Reviewed',
        layers: ['political'],
        confidence: 'A',
        verification: 'verified',
        review: { by: 'maintainer', date: '2026-01-01', method: 'source-check', actor: 'human' },
        sources: ['s-tier1']
      },
      { id: 'rep-person', name_en: 'Rep Person', layers: ['political'], confidence: 'B', sources: ['s-tier3'] },
      {
        id: 'rep-reviewed',
        name_en: 'Rep Reviewed',
        layers: ['political'],
        confidence: 'B',
        review: { by: 'maintainer', date: '2026-01-01', method: 'source-check', actor: 'agent' },
        sources: ['s-tier3']
      },
      {
        id: 'nps-person',
        name_en: 'Nps Person',
        layers: ['political'],
        confidence: 'B',
        verification: 'needs-primary-source',
        sources: ['s-tier3']
      },
      {
        id: 'disp-person',
        name_en: 'Disp Person',
        layers: ['political'],
        confidence: 'B',
        verification: 'disputed',
        disputes: [{ claim: 'The appointment date is disputed.', held_by: 'The Herald' }],
        sources: ['s-tier3']
      },
      {
        id: 'inf-person',
        name_en: 'Inf Person',
        layers: ['political'],
        confidence: 'C',
        verification: 'needs-primary-source',
        attributed_to: 'A regional outlet',
        reasoning: 'The profile aligns with the known career sequence.',
        falsifiable_by: 'A dated appointment record without this person would refute it.',
        sources: ['s-tier3']
      },
      {
        id: 'unsub-person',
        name_en: 'Unsub Person',
        layers: ['political'],
        confidence: 'D',
        attributed_to: 'Circulating posts',
        sources: ['s-tier5']
      }
    ]
  };
  const parsed = engine.parse(raw);
  assert('desk fixture parses clean', parsed.findings.length === 0, parsed.findings.map((f) => f.message).join(' | '));
  const resolved = engine.resolve(parsed.records);

  const queue = buildDeskQueue(engine, resolved, { kinds: ['person'] });
  const ids = queue.map((q) => q.id);
  const pos = (id: string) => ids.indexOf(id);
  assert('queue: unsubstantiated ranks before documented', pos('unsub-person') >= 0 && pos('unsub-person') < pos('doc-person'), ids.join(','));
  assert('queue: inferred ranks before needs-primary-source band', pos('inf-person') < pos('nps-person'), ids.join(','));
  assert('queue: needs-primary-source ranks before disputed', pos('nps-person') < pos('disp-person'), ids.join(','));
  assert('queue: disputed ranks before reported', pos('disp-person') < pos('rep-person'), ids.join(','));
  assert('queue: reported ranks before documented', pos('rep-person') < pos('doc-person'), ids.join(','));
  assert('queue: unreviewed ranks before reviewed within a band', pos('rep-person') < pos('rep-reviewed'), ids.join(','));
  assert('queue: kinds filter limits the walk', queue.every((q) => q.kind === 'person'));

  const unverified = buildDeskQueue(engine, resolved, { kinds: ['person'], onlyUnverified: true });
  assert('queue: onlyUnverified excludes verified records', !unverified.some((q) => q.id === 'doc-reviewed'));

  const all = buildDeskQueue(engine, resolved);
  assert('queue: default walks every claim-bearing kind', all.some((q) => q.kind === 'person') && all.length >= queue.length);

  const precheck = new Map<string, unknown>([['s-tier5', { id: 's-tier5', status: 'alive', http: 200 }]]);
  const packet = buildDeskPacket(engine, resolved, { kind: 'person', id: 'unsub-person' }, precheck);
  assert('packet: carries the record and derived basis', packet.record.id === 'unsub-person' && packet.basis === 'unsubstantiated');
  assert('packet: claim sentence is human readable', packet.claim.includes('Unsub Person'), packet.claim);
  assert(
    'packet: cited source objects are resolved with precheck status',
    packet.sources.length === 1 &&
      packet.sources[0].id === 's-tier5' &&
      packet.sources[0].title === 'Circulating post one' &&
      (packet.sources[0].precheck as { status?: string } | null)?.status === 'alive',
    JSON.stringify(packet.sources)
  );
  assert('packet: existing review and disputes are carried', packet.review === null && packet.disputes.length === 0 && packet.hasReview === false);

  const disputed = buildDeskPacket(engine, resolved, { kind: 'person', id: 'disp-person' });
  assert('packet: disputes ride along', disputed.disputes.length === 1 && disputed.verification === 'disputed');
  assert('packet: interval is null for an undated kind', disputed.interval === null);

  let packetThrew = false;
  try {
    buildDeskPacket(engine, resolved, { kind: 'person', id: 'no-such-person' });
  } catch {
    packetThrew = true;
  }
  assert('packet: unknown target throws', packetThrew);
  return { engine, resolved };
}

function parseRows(text: string): Record<string, unknown>[] {
  return parseYaml(text) as Record<string, unknown>[];
}

function testDeskVerdicts() {
  const engine = createEngine(ruritania);
  const yamlText = [
    '- id: alpha-person',
    '  name_en: Alpha Person',
    '  layers: [political]',
    '  confidence: B',
    '  verification: unflagged',
    '  sources: [s-tier3]',
    '',
    '- id: beta-person',
    '  name_en: Beta Person',
    '  layers: [political]',
    '  confidence: B',
    '  verification: unflagged',
    '  sources: [s-tier3]',
    ''
  ].join('\n');
  const before = parseRows(yamlText);
  const alpha = before.find((r) => r.id === 'alpha-person') as Record<string, unknown>;

  // Verdict 1.
  const v1 = applyDeskVerdict(engine, yamlText, alpha, {
    verdict: '1',
    reviewer: 'maintainer',
    date: '2026-06-01',
    note: 'Checked against the cited source.'
  });
  const after1 = parseRows(v1.text);
  const alpha1 = after1.find((r) => r.id === 'alpha-person') as Record<string, unknown>;
  const beta1 = after1.find((r) => r.id === 'beta-person') as Record<string, unknown>;
  const review1 = alpha1.review as Record<string, unknown>;
  assert('verdict 1: changed', v1.changed && v1.text !== yamlText);
  assert('verdict 1: sets verified', alpha1.verification === 'verified', JSON.stringify(alpha1));
  assert(
    'verdict 1: writes a human source-check review',
    review1.by === 'maintainer' && review1.date === '2026-06-01' && review1.method === 'source-check' && review1.actor === 'human',
    JSON.stringify(review1)
  );
  assert('verdict 1: passes V33 (verifiedGrounded)', verifiedGrounded(alpha1));
  assert(
    'verdict 1: the other record is untouched',
    JSON.stringify(beta1) === JSON.stringify(before.find((r) => r.id === 'beta-person'))
  );

  // Verdict 2.
  const v2 = applyDeskVerdict(engine, yamlText, alpha, {
    verdict: '2',
    reviewer: 'maintainer',
    date: '2026-06-01',
    note: 'The source supports the role but not the start date.',
    fields: { tagline: 'Checked role only' }
  });
  const alpha2 = parseRows(v2.text).find((r) => r.id === 'alpha-person') as Record<string, unknown>;
  assert('verdict 2: review with note, verification unchanged', alpha2.verification === 'unflagged' && (alpha2.review as { note?: string }).note?.includes('supports the role') === true);
  assert('verdict 2: optional field edit lands', alpha2.tagline === 'Checked role only');

  // Verdict 3.
  const v3 = applyDeskVerdict(engine, yamlText, alpha, {
    verdict: '3',
    reviewer: 'maintainer',
    date: '2026-06-01',
    note: 'The cited source does not mention this appointment.'
  });
  const alpha3 = parseRows(v3.text).find((r) => r.id === 'alpha-person') as Record<string, unknown>;
  assert('verdict 3: sets needs-primary-source', alpha3.verification === 'needs-primary-source');
  assert('verdict 3: writes a human review with note', (alpha3.review as { actor?: string; note?: string }).actor === 'human' && Boolean((alpha3.review as { note?: string }).note));

  let v3Threw = false;
  try {
    applyDeskVerdict(engine, yamlText, alpha, { verdict: '3', reviewer: 'maintainer', date: '2026-06-01' });
  } catch {
    v3Threw = true;
  }
  assert('verdict 3: a note is required', v3Threw);

  // Verdict 4.
  const v4 = applyDeskVerdict(engine, yamlText, alpha, {
    verdict: '4',
    reviewer: 'maintainer',
    date: '2026-06-01',
    note: 'The scan was unreadable.'
  });
  assert('verdict 4: YAML is unchanged', v4.text === yamlText && v4.changed === false);

  // Verdict 5 on a record with no disputes field.
  const v5 = applyDeskVerdict(engine, yamlText, alpha, {
    verdict: '5',
    reviewer: 'maintainer',
    date: '2026-06-01',
    dispute: { claim: 'The appointment date is contested.', held_by: 'The Herald', source: 's-tier3' }
  });
  const alpha5 = parseRows(v5.text).find((r) => r.id === 'alpha-person') as Record<string, unknown>;
  const disputes5 = alpha5.disputes as Record<string, unknown>[];
  assert('verdict 5: sets disputed and adds a dispute entry', alpha5.verification === 'disputed' && disputes5.length === 1 && disputes5[0].held_by === 'The Herald' && disputes5[0].source === 's-tier3', JSON.stringify(alpha5));
  assert('verdict 5: beta record untouched', JSON.stringify(parseRows(v5.text).find((r) => r.id === 'beta-person')) === JSON.stringify(before.find((r) => r.id === 'beta-person')));

  // Verdict 5 on a record that already carries a block list of disputes.
  const withDispute = [
    '- id: gamma-person',
    '  name_en: Gamma Person',
    '  layers: [political]',
    '  confidence: B',
    '  verification: unflagged',
    '  disputes:',
    '    - claim: "The first account differs."',
    '      held_by: "One outlet"',
    '  sources: [s-tier3]',
    ''
  ].join('\n');
  const gamma = parseRows(withDispute)[0] as Record<string, unknown>;
  const v5b = applyDeskVerdict(engine, withDispute, gamma, {
    verdict: '5',
    reviewer: 'maintainer',
    date: '2026-06-01',
    dispute: { claim: 'A second account contests the date.', held_by: 'Another outlet' }
  });
  const gamma5 = parseRows(v5b.text)[0] as Record<string, unknown>;
  const disputes5b = gamma5.disputes as Record<string, unknown>[];
  assert('verdict 5: appends to an existing dispute list', disputes5b.length === 2 && disputes5b[0].held_by === 'One outlet' && disputes5b[1].held_by === 'Another outlet', JSON.stringify(disputes5b));
}

function testDeskTimingAndSessions() {
  assert('MAX_IDLE_SECONDS is 300', MAX_IDLE_SECONDS === 300);
  assert('verdictSeconds caps idle time at five minutes', verdictSeconds(0, 60 * 60 * 1000) === 300);
  assert('verdictSeconds rounds ordinary gaps', verdictSeconds(1000, 2500) === 2);
  assert('verdictSeconds never goes negative', verdictSeconds(5000, 1000) === 0);
  assert('median of an odd list is the middle', median([3, 1, 2]) === 2);
  assert('median of an even list averages the middles', median([1, 2, 3, 4]) === 2.5);
  assert('median of an empty list is null', median([]) === null);

  const header = formatDeskSessionHeader();
  assert('session header is the TSV header', header === 'date\trecords_seen\tverified\tpartly\tnot_said\tunreadable\tcontested\tskipped\tmedian_seconds\tsigned_by');

  const row = {
    date: '2026-06-01',
    seen: 4,
    verified: 2,
    partly: 1,
    notSaid: 0,
    unreadable: 1,
    contested: 0,
    skipped: 0,
    medianSeconds: 42,
    by: 'maintainer'
  };
  const formatted = formatDeskSessionRow(row);
  assert('session row formats to ten TSV cells', formatted.split('\t').length === 10 && formatted.startsWith('2026-06-01\t4\t2\t'), formatted);

  const dir = tempDir('sessions');
  const path = join(dir, 'nested', 'sessions.tsv');
  appendDeskSession(path, row);
  appendDeskSession(path, { ...row, date: '2026-06-02', verified: 1, medianSeconds: null });
  const text = readFileSync(path, 'utf8');
  const lines = text.split('\n').filter((l) => l.length > 0);
  assert('appendDeskSession writes header once and one line per row', lines.length === 3 && lines[0] === header, JSON.stringify(lines));
  assert('appendDeskSession rows parse back as TSV', lines[1].split('\t').length === 10 && lines[2].split('\t')[8] === '');
}

async function main() {
  try {
    console.log('  -- init templates --');
    const minimal = await testInitTemplate('minimal', 'Test Minimal');
    await testInitTemplate('country', 'Test Country');
    await testInitTemplate('ai', 'Test AI');
    await testInitTemplate('finance', 'Test Finance');
    await testInitRefusal();

    console.log('  -- desk queue and packet --');
    testDeskQueueAndPacket();
    // The minimal scaffold is also a desk target: its custom claim kind is dated.
    const minimalParsed = minimal.engine.parse(minimal.raw);
    const minimalResolved = minimal.engine.resolve(minimalParsed.records);
    const minimalPacket = buildDeskPacket(minimal.engine, minimalResolved, { kind: 'claim', id: 'starter-claim' });
    assert(
      'packet: minimal claim kind resolves an interval',
      minimalPacket.interval !== null && minimalPacket.interval.raw.start === '2024-01-15',
      JSON.stringify(minimalPacket.interval)
    );

    console.log('  -- desk verdicts --');
    testDeskVerdicts();

    console.log('  -- desk timing and sessions --');
    testDeskTimingAndSessions();
  } finally {
    cleanup();
  }
  const leftovers = tempDirs.filter((d) => existsSync(d));
  assert('all temp directories are cleaned up', leftovers.length === 0, leftovers.join(', '));
}

main()
  .then(() => {
    console.log('\n  ops-desk-init: ' + passes + ' passed, ' + failures + ' failed');
    process.exit(failures === 0 ? 0 : 1);
  })
  .catch((e) => {
    cleanup();
    console.error('  FAIL  ops-desk-init crashed: ' + (e as Error).stack);
    console.log('\n  ops-desk-init: ' + passes + ' passed, ' + (failures + 1) + ' failed');
    process.exit(1);
  });
