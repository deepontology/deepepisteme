/**
 * test/experiment-correction.ts: end-to-end offline correction walkthrough on
 * a disposable copy of the fictional Ruritania deployment.
 *
 * Exercises the full lifecycle without touching examples/ruritania, any remote
 * service, or any database:
 *   1. Build and verify Release A (2026.05) locally and capture an immutable
 *      citation plus a cached MCP agent read for relationship:rel-varn-appoints-tell.
 *   2. Draft candidate sources only in data/contrib/ via MCP propose_candidate
 *      (verifying verification: verified is refused).
 *   3. Test signed Ed25519 Agora agent intake (verifying unbacked submissions
 *      are refused with AGENT_SOURCE_REQUIRED and evidence-backed ones pass).
 *   4. Submit four challenges against the exact ID relationship:rel-varn-appoints-tell:
 *      - a dated withdrawal negative control (withdrawn, terminal);
 *      - an unrelated clipping negative control (rejected, logged);
 *      - a weaker-source disagreement (Tier 4 vs Tier 3 -> dispute, preserved);
 *      - a stronger-source correction (Tier 1 vs Tier 3 -> supersede, applied).
 *   5. Enforce self-review refusal, hold window checks, equal/weaker tier
 *      dispute policy, terminal state locks, and stale-edit refusal.
 *   6. Apply accepted edits only through applyProposalToYaml (engine.splicer)
 *      and record decisions in a hash-chained ledger/corrections.jsonl register.
 *   7. Verify cached MCP reads stay stale until corpus_reload, then reflect
 *      Release B on both reloaded and fresh handlers.
 *   8. Build Site B and Release B (2026.06) locally, verify both release trees
 *      offline, confirm Release A bytes remain unchanged, classify dependent
 *      claims with zero silent cascades, and record observed integration gaps.
 *
 * Pass --keep <new-dir> to preserve the disposable workspace for inspection.
 * --keep refuses existing paths (never deletes or overwrites caller files) and
 * prints one deterministic JSON summary object. Exits nonzero on any workflow
 * assertion failure.
 */

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { parse as parseYaml } from 'yaml';
import {
  ProposalSchema,
  RegisterOutcome,
  applyProposalToYaml,
  assertReviewerNotAuthor,
  assertTransition,
  canTransition,
  checkHoldWindow,
  classifySourceConflict,
  createAgoraIntakeHandler,
  createRegisterLine,
  generateAgentKeyPair,
  parseRegisterJsonl,
  signAgentSubmission,
  verifyRegisterChain,
  type CorrectionRegisterLine,
  type Proposal,
  type ProposalStatusValue
} from '../src/agora/index.ts';
import { createMcpHandler, MCP_TOOLS, type JsonRpcRequest, type McpHandler } from '../src/mcp/index.ts';
import { canonicalDiff } from '../src/ops/diff.ts';
import { loadDeployment } from '../src/ops/loader.ts';
import { verifyReleaseTree } from '../src/publish/verify.ts';
import { buildSite } from '../src/site/build.ts';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const ROOT = join(dirname(SCRIPT_PATH), '..');
const EXAMPLE = join(ROOT, 'examples', 'ruritania');
const BIN = join(ROOT, 'bin', 'deepepisteme.js');
const BASE_URL = 'https://example.invalid/ruritania-demo';
const TARGET_KIND = 'relationship';
const TARGET_ID = 'rel-varn-appoints-tell';
const RELEASE_A = '2026.05';
const RELEASE_B = '2026.06';

const DEPENDENT_CLASSIFICATION = [
  {
    key: 'relationship/rel-varn-appoints-tell',
    classification: 'corrected',
    reason: 'Direct target updated to Tier 1 Decree 19/2022 acting appointment effective 2022-03-22; open Tier 4 dispute preserved.'
  },
  {
    key: 'position/pos-tell-deputy-2022',
    classification: 'needs-review',
    reason: 'Cites Herald Tier 3 with start 2022-03-15 and acting: false; conflicts with Decree 19/2022 effective 2022-03-22 acting appointment. Not silently modified.'
  },
  {
    key: 'vacancy/vac-infra-deputy-2024',
    classification: 'needs-review',
    reason: 'Cites Herald Tier 3 for the 2024 deputy vacancy window tied to Marco Tell. Not silently modified.'
  },
  {
    key: 'event/ev-cabinet-reshuffle-2024',
    classification: 'needs-review',
    reason: 'Lists elena-varn and marco-tell as actors and relies on Herald Tier 3, now shown imprecise on the 2022 appointment. Not silently modified.'
  },
  {
    key: 'question/q-varn-reshuffle-reason',
    classification: 'needs-review',
    reason: 'References marco-tell deputy role on 2024-03-10 using Herald Tier 3. Not silently modified.'
  },
  {
    key: 'person/marco-tell',
    classification: 'needs-review',
    reason: 'Tagline and summary state deputy minister from 2022 without noting acting status, citing Herald Tier 3. Not silently modified.'
  },
  {
    key: 'hypothesis/h-concession-shuffle',
    classification: 'unchanged',
    reason: 'Evaluates the 2024 concession dispute timing, not the 2022 acting appointment wording.'
  },
  {
    key: 'position/pos-varn-minister-2022',
    classification: 'unchanged',
    reason: 'Rests on Gazette Decree 44/2022 (Tier 1) and independent verification v-minister-appointment-2022.'
  },
  {
    key: 'person/elena-varn',
    classification: 'unchanged',
    reason: 'Rests on Gazette Decree 44/2022 (Tier 1); unaffected by deputy appointment correction.'
  },
  {
    key: 'relationship/rel-kern-alliance-varn',
    classification: 'unchanged',
    reason: 'Describes 2023 party endorsement; independent of Tell appointment wording.'
  },
  {
    key: 'relationship/rel-voss-advises-varn',
    classification: 'unchanged',
    reason: 'Rests on valley-observer-2023-11-02; independent of Tell appointment wording.'
  },
  {
    key: 'relationship/rel-allegation-voss-contract',
    classification: 'unchanged',
    reason: 'Separate allegation resting on valley-observer-2023-11-02; independent of appointing decree.'
  },
  {
    key: 'contract/ctr-rail-concession-2024',
    classification: 'unchanged',
    reason: 'Rests on Gazette Decree 11/2024 (Tier 1); unrelated to 2022 deputy appointment.'
  },
  {
    key: 'agreement/agr-free-trade-2020',
    classification: 'unchanged',
    reason: 'Unrelated trade agreement record.'
  },
  {
    key: 'world-claim/wc-debt-total-2024',
    classification: 'unchanged',
    reason: 'Unrelated statistical claim.'
  },
  {
    key: 'verification/v-minister-appointment-2022',
    classification: 'unchanged',
    reason: 'Checks pos-varn-minister-2022 against Gazette Decree 44/2022.'
  },
  {
    key: 'verification/v-reshuffle-cause-2024',
    classification: 'unchanged',
    reason: 'Checks q-varn-reshuffle-reason and remains insufficient_evidence.'
  }
] as const;

const sha256Hex = (data: Buffer | string): string =>
  createHash('sha256').update(data).digest('hex');

const stripSha256 = (value: unknown): string => String(value ?? '').replace(/^sha256:/, '');

function pathExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Create a brand-new exclusive directory for --keep. Never deletes or
 * overwrites an existing file, directory (empty or nonempty), or symlink.
 */
function createExclusiveKeepDir(dir: string): string {
  const resolved = resolve(dir);
  if (resolved === resolve('/')) {
    throw new Error('--keep cannot target the filesystem root');
  }
  if (pathExists(resolved)) {
    throw new Error(
      `--keep destination already exists and will not be overwritten or deleted: ${resolved}`
    );
  }
  const parent = dirname(resolved);
  if (!existsSync(parent)) {
    mkdirSync(parent, { recursive: true });
  }
  try {
    mkdirSync(resolved);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new Error(
        `--keep destination already exists and will not be overwritten or deleted: ${resolved}`
      );
    }
    throw err;
  }
  return resolved;
}

function runSelf(args: readonly string[]): { status: number | null; stdout: string; stderr: string } {
  const tsxBin = join(ROOT, 'node_modules', '.bin', 'tsx');
  const res = spawnSync(tsxBin, [SCRIPT_PATH, ...args], { cwd: ROOT, encoding: 'utf8' });
  return { status: res.status, stdout: res.stdout, stderr: res.stderr };
}

function testKeepSafetyGuards(): {
  existingNonEmptyRefused: boolean;
  existingNonEmptyCliRefused: boolean;
  repeatInvocationRefused: boolean;
  repeatInvocationCliRefused: boolean;
  brokenSymlinkRefused: boolean;
} {
  const sandbox = mkdtempSync(join(tmpdir(), 'deepepisteme-keep-guard-'));
  try {
    const existingDir = join(sandbox, 'existing');
    mkdirSync(existingDir);
    const sentinel = join(existingDir, 'sentinel.txt');
    writeFileSync(sentinel, 'keep-me', 'utf8');

    expectThrows(
      'createExclusiveKeepDir refuses existing nonempty directory',
      () => createExclusiveKeepDir(existingDir),
      /already exists/
    );
    assert.equal(readFileSync(sentinel, 'utf8'), 'keep-me');

    const cliExisting = runSelf(['--keep', existingDir]);
    assert.notEqual(cliExisting.status, 0, 'CLI --keep must fail on existing nonempty directory');
    assert.match(cliExisting.stderr, /already exists/);
    assert.equal(readFileSync(sentinel, 'utf8'), 'keep-me');

    const repeatDir = join(sandbox, 'repeat-run');
    const created = createExclusiveKeepDir(repeatDir);
    const firstRunFile = join(created, 'first-run.txt');
    writeFileSync(firstRunFile, 'run-1', 'utf8');
    expectThrows(
      'createExclusiveKeepDir refuses repeat invocation',
      () => createExclusiveKeepDir(repeatDir),
      /already exists/
    );
    assert.equal(readFileSync(firstRunFile, 'utf8'), 'run-1');

    const cliRepeat = runSelf(['--keep', repeatDir]);
    assert.notEqual(cliRepeat.status, 0, 'CLI --keep must fail on repeat invocation');
    assert.match(cliRepeat.stderr, /already exists/);
    assert.equal(readFileSync(firstRunFile, 'utf8'), 'run-1');

    const danglingLink = join(sandbox, 'dangling-link');
    symlinkSync(join(sandbox, 'nonexistent-target'), danglingLink);
    expectThrows(
      'createExclusiveKeepDir refuses broken symlink',
      () => createExclusiveKeepDir(danglingLink),
      /already exists/
    );
    assert.equal(lstatSync(danglingLink).isSymbolicLink(), true);

    return {
      existingNonEmptyRefused: true,
      existingNonEmptyCliRefused: true,
      repeatInvocationRefused: true,
      repeatInvocationCliRefused: true,
      brokenSymlinkRefused: true
    };
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
}

interface TransitionEntry {
  readonly from: ProposalStatusValue;
  readonly to: ProposalStatusValue;
  readonly at: string;
  readonly by: string;
  readonly note: string;
}

interface TrackedProposal {
  proposal: Proposal;
  readonly transitions: TransitionEntry[];
  readonly contributorChanges: Proposal['changes'];
  readonly reviewerAddedFields: string[];
  readonly nullSubstitutedFields: string[];
  readonly disputeSideEffects: string[];
}

function trackProposal(proposal: Proposal): TrackedProposal {
  return {
    proposal,
    transitions: [],
    contributorChanges: proposal.changes.map((c) => ({ ...c })),
    reviewerAddedFields: [],
    nullSubstitutedFields: [],
    disputeSideEffects: []
  };
}

function advanceProposal(
  tracked: TrackedProposal,
  to: ProposalStatusValue,
  at: string,
  by: string,
  note: string
): void {
  const from = tracked.proposal.status;
  assertTransition(from, to);
  tracked.transitions.push({ from, to, at, by, note });
  tracked.proposal = ProposalSchema.parse({ ...tracked.proposal, status: to });
}

function assertExpectedGap(name: string, observed: boolean, rationale: string): {
  status: 'expected-fail';
  observed: true;
  rationale: string;
} {
  assert.equal(
    observed,
    true,
    `expected-fail check "${name}" no longer reproduces (${rationale}); update this test to a positive assertion`
  );
  return { status: 'expected-fail', observed: true, rationale };
}

function parseKeepArg(argv: readonly string[]): string | null {
  const idx = argv.indexOf('--keep');
  if (idx === -1) return null;
  const target = argv[idx + 1];
  if (!target || target.startsWith('--')) {
    throw new Error('--keep requires a directory path');
  }
  return resolve(target);
}

function runCli(args: readonly string[]): { status: number | null; stdout: string; stderr: string } {
  const res = spawnSync(process.execPath, [BIN, ...args], { cwd: ROOT, encoding: 'utf8' });
  return { status: res.status, stdout: res.stdout, stderr: res.stderr };
}

function gitHead(): string | null {
  try {
    return execFileSync('git', ['-C', ROOT, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    }).trim();
  } catch {
    return null;
  }
}

async function callTool(
  handler: McpHandler,
  id: number,
  name: string,
  args: Record<string, unknown>
): Promise<{ isError: boolean; text: string; payload: Record<string, unknown> | null }> {
  const request: JsonRpcRequest = {
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: { name, arguments: args }
  };
  const response = await handler.handleRequest(request);
  assert.ok(response && response.result !== undefined, `tools/call ${name} returned no result`);
  const result = response.result as {
    content?: Array<{ text?: string }>;
    isError?: boolean;
  };
  const text = result.content?.[0]?.text ?? '';
  let payload: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      payload = parsed as Record<string, unknown>;
    }
  } catch {
    payload = null;
  }
  return { isError: result.isError === true, text, payload };
}

function setupDisposableDeployment(destDir: string): void {
  cpSync(EXAMPLE, destDir, { recursive: true });
  const depPath = join(destDir, 'deployment.ts');
  const dep = readFileSync(depPath, 'utf8');
  writeFileSync(
    depPath,
    dep.replaceAll('../../src/', `${pathToFileURL(join(ROOT, 'src')).href}/`),
    'utf8'
  );
  writeFileSync(
    join(destDir, 'site.json'),
    JSON.stringify(
      {
        title: 'Ruritania (Disposable Correction Demo)',
        subtitle: 'Fictional deployment for offline correction verification',
        origin: BASE_URL,
        license: 'CC-BY-4.0'
      },
      null,
      2
    ) + '\n',
    'utf8'
  );
}

function readJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
}

function readGzipJsonl(path: string): Record<string, unknown>[] {
  const text = gunzipSync(readFileSync(path)).toString('utf8');
  return text
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function expectThrows(label: string, fn: () => unknown, pattern: RegExp): string {
  try {
    fn();
  } catch (err) {
    const msg = (err as Error).message;
    assert.match(msg, pattern, `${label}: unexpected error message "${msg}"`);
    return msg;
  }
  throw new Error(`${label}: expected function to throw`);
}

function recordHashesFromTree(treeDir: string): Map<string, string> {
  const manifest = readJson(join(treeDir, 'manifest.json'));
  const kinds = (manifest.kinds as string[]) ?? [];
  const map = new Map<string, string>();
  const pluralMap: Record<string, string> = { person: 'people' };
  const pluralOf = (kind: string): string => {
    if (pluralMap[kind]) return pluralMap[kind];
    if (/(s|x|z|ch|sh)$/.test(kind)) return `${kind}es`;
    if (/[^aeiou]y$/.test(kind)) return `${kind.slice(0, -1)}ies`;
    return `${kind}s`;
  };
  for (const kind of kinds) {
    const indexDoc = readJson(join(treeDir, pluralOf(kind), 'index.json'));
    for (const row of (indexDoc.data as Array<{ id: string; record_hash: string }>) ?? []) {
      map.set(`${kind}/${row.id}`, row.record_hash);
    }
  }
  return map;
}

async function main(): Promise<void> {
  const keepDir = parseKeepArg(process.argv.slice(2));
  let work: string | null = null;
  let cleanup = false;

  try {
    if (keepDir !== null) {
      work = createExclusiveKeepDir(keepDir);
      cleanup = false;
    } else {
      work = mkdtempSync(join(tmpdir(), 'deepepisteme-correction-'));
      cleanup = true;
    }
    const keepSafety = testKeepSafetyGuards();
    const depDir = join(work, 'deployment');
    const siteADir = join(work, 'site-a');
    const siteBDir = join(work, 'site-b');
    const releaseRoot = join(work, 'release');
    const relADir = join(releaseRoot, 'v1', RELEASE_A);
    const relBDir = join(releaseRoot, 'v1', RELEASE_B);
    const brokenRoot = join(work, 'broken-chain-release');
    const brokenDepDir = join(brokenRoot, 'deployment');
    const brokenTreeDir = join(brokenRoot, 'tree');

    const head = gitHead();
    setupDisposableDeployment(depDir);

    // -----------------------------------------------------------------------
    // 1. Release A: check, build site A, publish Release A locally, verify,
    //    capture immutable citation and cached MCP agent read.
    // -----------------------------------------------------------------------
    const loadedA = await loadDeployment(depDir);
    const checkA = loadedA.engine.check(loadedA.raw, loadedA.register);
    assert.equal(checkA.ok, true, 'Release A must pass engine.check');
    const warningsA = checkA.findings.filter((f) => f.severity === 'warning').length;

    const siteA = await buildSite(depDir, { outDir: siteADir });
    assert.equal(siteA.ok, true, 'Site A build must succeed');

    const rtA = runCli([
      'release-tree',
      depDir,
      '--release',
      RELEASE_A,
      '--out',
      relADir,
      '--base-url',
      BASE_URL,
      '--no-previous'
    ]);
    assert.equal(rtA.status, 0, `release-tree A failed: ${rtA.stdout}${rtA.stderr}`);

    const verifyA = verifyReleaseTree(relADir);
    assert.deepEqual(verifyA.errors, [], `Release A verifyReleaseTree errors: ${verifyA.errors.join('; ')}`);
    const cliVerifyA = runCli(['release-verify', relADir]);
    assert.equal(cliVerifyA.status, 0, `release-verify A failed: ${cliVerifyA.stdout}${cliVerifyA.stderr}`);

    const relARecordPath = join(relADir, 'relationships', `${TARGET_ID}.json`);
    const relARecordBytes = readFileSync(relARecordPath);
    const relARecordSha256 = sha256Hex(relARecordBytes);
    const relARecordDoc = readJson(relARecordPath);
    const relAData = relARecordDoc.data as Record<string, unknown>;
    const relAEnv = relAData.envelope as Record<string, unknown>;
    const relAClaim = relAData.claim as Record<string, unknown>;
    const relAManifest = readJson(join(relADir, 'manifest.json'));
    assert.equal(relAClaim.description, 'Varn appointed Tell deputy minister of infrastructure.');
    assert.equal(relAEnv.confidence, 'B');
    assert.equal(relAEnv.basis, 'reported');
    assert.equal(relAEnv.verification, 'unflagged');
    assert.deepEqual(relAEnv.sources, ['herald-ruritania-2024-03-10']);

    const immutableCitationA = {
      release: RELEASE_A,
      url: relAData.url,
      dataset_hash: relAManifest.dataset_hash,
      records_root: relAManifest.records_root,
      record_hash: relAData.record_hash,
      file_sha256: `sha256:${relARecordSha256}`
    };

    const cachedReader = createMcpHandler(depDir);
    let rpcId = 1;
    const summaryBefore = await callTool(cachedReader, rpcId++, 'corpus_summary', {});
    const recordBefore = await callTool(cachedReader, rpcId++, 'record_get', {
      kind: TARGET_KIND,
      id: TARGET_ID,
      includeSources: true
    });
    const pathAllBefore = await callTool(cachedReader, rpcId++, 'graph_paths', {
      fromKey: 'person:elena-varn',
      toKey: 'person:marco-tell',
      maxHops: 1,
      relationTypes: ['appointment']
    });
    const pathDocBefore = await callTool(cachedReader, rpcId++, 'graph_paths', {
      fromKey: 'person:elena-varn',
      toKey: 'person:marco-tell',
      maxHops: 1,
      relationTypes: ['appointment'],
      basisFloor: 'documented'
    });
    assert.equal(summaryBefore.isError, false);
    assert.equal(recordBefore.isError, false);
    assert.equal(pathAllBefore.isError, false);
    assert.equal(pathDocBefore.isError, false);
    const hashBefore = String(summaryBefore.payload?.datasetHash ?? '');
    assert.equal((pathAllBefore.payload?.paths as unknown[]).length, 1);
    assert.equal((pathDocBefore.payload?.paths as unknown[]).length, 0);

    // -----------------------------------------------------------------------
    // 2. Intake controls: MCP contrib outbox and signed Agora agent intake.
    // -----------------------------------------------------------------------
    const rejectedVerified = await callTool(cachedReader, rpcId++, 'propose_candidate', {
      filename: 'must-fail-verified.yaml',
      document: {
        relationship: [
          {
            id: 'rel-should-not-write',
            from: 'elena-varn',
            to: 'marco-tell',
            type: 'appointment',
            description: 'Attempt to smuggle verified status through intake.',
            confidence: 'A',
            verification: 'verified',
            sources: ['herald-ruritania-2024-03-10']
          }
        ]
      }
    });
    assert.equal(rejectedVerified.isError, true, 'propose_candidate must reject verification: verified');
    assert.equal(existsSync(join(depDir, 'data', 'contrib', 'must-fail-verified.yaml')), false);

    const candidateSources = [
      {
        id: 'gazette-2022-decree-19',
        title: 'Ruritanian Gazette: Decree 19/2022 on acting deputy appointment',
        publisher: 'Ruritanian Gazette',
        date: '2022-03-22',
        url: 'https://example.invalid/gazette/2022/decree-19',
        tier: 1,
        lang: 'en',
        excerpt: 'Article 1: Minister Elena Varn appoints Marco Tell acting deputy minister of infrastructure effective 2022-03-22.'
      },
      {
        id: 'valley-observer-2026-05-27',
        title: 'Valley Observer: Column claims party leader steered deputy choice',
        publisher: 'Valley Observer',
        date: '2026-05-27',
        url: 'https://example.invalid/valley-observer/2026-05-27/deputy-choice',
        tier: 4,
        lang: 'en',
        excerpt: 'An unnamed regional source says Sofia Kern chose Marco Tell and Varn merely signed off.'
      },
      {
        id: 'blog-rumor-2026-05-25',
        title: 'Harbor Blog: Post alleging no deputy appointment occurred',
        publisher: 'Harbor Blog',
        date: '2026-05-25',
        url: 'https://example.invalid/blog/2026-05-25/no-appointment',
        tier: 5,
        lang: 'en',
        excerpt: 'Blog post claiming Elena Varn never appointed Marco Tell to the ministry.'
      },
      {
        id: 'valley-press-clipping-2024-01-19',
        title: 'Valley Press: Rivertown municipal bridge resurfacing schedule',
        publisher: 'Valley Press',
        date: '2024-01-19',
        url: 'https://example.invalid/valley-press/2024-01-19/bridge-schedule',
        tier: 4,
        lang: 'en',
        excerpt: 'Municipal crews will close North Bridge in Rivertown for asphalt resurfacing on weekends in February.'
      }
    ];
    const proposedSources = await callTool(cachedReader, rpcId++, 'propose_candidate', {
      filename: 'correction-sources.yaml',
      document: { source: candidateSources }
    });
    assert.equal(proposedSources.isError, false, `propose_candidate failed: ${proposedSources.text}`);
    const contribPath = join(depDir, 'data', 'contrib', 'correction-sources.yaml');
    assert.equal(existsSync(contribPath), true);

    const agentKeys = generateAgentKeyPair();
    const intakeNowMs = Date.parse('2026-05-29T12:00:00Z');
    const intakeHandler = createAgoraIntakeHandler({
      enabled: true,
      mode: 'beta',
      deploymentId: 'ruritania-demo',
      endpoint: `${BASE_URL}/agora/propose`,
      pow: { difficultyBits: 8 },
      resolveTrustLevel: () => 0
    });
    const unbackedEnvelope = signAgentSubmission({
      privateKeyPem: agentKeys.privateKeyPem,
      difficultyBits: 8,
      nowMs: intakeNowMs,
      payload: {
        deploymentId: 'ruritania-demo',
        nonce: 'nonce-unbacked-001',
        timestamp: '2026-05-29T11:59:00Z',
        proposal: {
          id: 'agent-unbacked-001',
          target: { kind: TARGET_KIND, id: TARGET_ID },
          intent: 'erratum',
          changes: [
            {
              field: 'description',
              old: 'Varn appointed Tell deputy minister of infrastructure.',
              new: 'Unsupported agent edit without source.'
            }
          ],
          sources: [],
          reason: 'Testing evidence-first intake rejection for unsourced agent proposal.',
          actor: 'agent',
          agent_client: 'demo-agent/1.0',
          createdAt: '2026-05-29T11:59:00Z'
        }
      }
    });
    const unbackedResult = intakeHandler.submit(unbackedEnvelope, intakeNowMs);
    assert.equal(unbackedResult.ok, false);
    assert.equal(unbackedResult.code, 'AGENT_SOURCE_REQUIRED');

    const backedEnvelope = signAgentSubmission({
      privateKeyPem: agentKeys.privateKeyPem,
      difficultyBits: 8,
      nowMs: intakeNowMs,
      payload: {
        deploymentId: 'ruritania-demo',
        nonce: 'nonce-backed-001',
        timestamp: '2026-05-29T11:59:30Z',
        proposal: {
          id: 'agent-backed-001',
          target: { kind: TARGET_KIND, id: TARGET_ID },
          intent: 'supersede',
          changes: [
            {
              field: 'start',
              old: null,
              new: '2022-03-22'
            }
          ],
          sources: ['gazette-2022-decree-19'],
          evidencePassage: 'Article 1: Minister Elena Varn appoints Marco Tell acting deputy minister of infrastructure effective 2022-03-22.',
          reason: 'Gazette Decree 19/2022 specifies the effective appointment date and acting status.',
          actor: 'agent',
          agent_client: 'demo-agent/1.0',
          createdAt: '2026-05-29T11:59:30Z'
        }
      }
    });
    const backedResult = intakeHandler.submit(backedEnvelope, intakeNowMs);
    assert.equal(backedResult.ok, true, `backed agent intake failed: ${JSON.stringify(backedResult)}`);
    assert.equal(intakeHandler.verifyLedger().ok, true);

    // -----------------------------------------------------------------------
    // 3. Challenges, negative controls, self-review refusal, tier policy,
    //    hold window, stale-edit refusal, and compiler-only edits.
    // -----------------------------------------------------------------------
    const tierChecks = {
      weakerTier4VsTier3: classifySourceConflict(3, 4),
      equalTier3VsTier3: classifySourceConflict(3, 3),
      weakerTier3VsTier1: classifySourceConflict(1, 3),
      equalTier1VsTier1: classifySourceConflict(1, 1),
      strongerTier1VsTier3: classifySourceConflict(3, 1)
    };
    assert.deepEqual(tierChecks, {
      weakerTier4VsTier3: 'dispute',
      equalTier3VsTier3: 'dispute',
      weakerTier3VsTier1: 'dispute',
      equalTier1VsTier1: 'dispute',
      strongerTier1VsTier3: 'supersede'
    });

    const withdrawTracked = trackProposal(
      ProposalSchema.parse({
        id: 'prop-withdraw-2026-001',
        target: { kind: TARGET_KIND, id: TARGET_ID },
        intent: 'erratum',
        status: 'submitted',
        changes: [
          {
            field: 'description',
            old: 'Varn appointed Tell deputy minister of infrastructure.',
            new: 'Claim removed because a blog post says no appointment happened.'
          }
        ],
        sources: ['blog-rumor-2026-05-25'],
        reason: 'A blog post claimed no deputy appointment took place; checking decree archive.',
        authorId: 'contributor-w',
        origin: 'community',
        createdAt: '2026-05-25T10:00:00Z'
      })
    );
    advanceProposal(
      withdrawTracked,
      'open',
      '2026-05-25T12:00:00Z',
      'reviewer-1',
      'Opened for review awaiting primary decree check.'
    );
    advanceProposal(
      withdrawTracked,
      'withdrawn',
      '2026-05-26T14:00:00Z',
      'contributor-w',
      'Contributor withdrew challenge after finding no decree supporting a non-appointment.'
    );
    assert.equal(withdrawTracked.proposal.status, 'withdrawn');
    assert.equal(canTransition(withdrawTracked.proposal.status, 'accepted'), false);
    const withdrawnReopenError = expectThrows(
      'withdrawn cannot reopen',
      () => assertTransition(withdrawTracked.proposal.status, 'accepted'),
      /invalid proposal transition: withdrawn -> accepted/
    );

    const unrelatedTracked = trackProposal(
      ProposalSchema.parse({
        id: 'prop-unrelated-2026-002',
        target: { kind: TARGET_KIND, id: TARGET_ID },
        intent: 'erratum',
        status: 'submitted',
        changes: [
          {
            field: 'description',
            old: 'Varn appointed Tell deputy minister of infrastructure.',
            new: 'Unrelated clipping about Rivertown bridge resurfacing schedule.'
          }
        ],
        sources: ['valley-press-clipping-2024-01-19'],
        reason: 'Submitting a regional clipping as a proposed change to the ministry appointment record.',
        authorId: 'contributor-u',
        reviewerId: 'reviewer-1',
        decisionNote: 'Rejected: clipping covers Rivertown bridge resurfacing and does not mention Varn, Tell, or the appointment.',
        origin: 'community',
        createdAt: '2026-05-26T09:00:00Z'
      })
    );
    assertReviewerNotAuthor(unrelatedTracked.proposal, 'reviewer-1');
    advanceProposal(
      unrelatedTracked,
      'open',
      '2026-05-26T15:00:00Z',
      'reviewer-1',
      'Opened to verify whether the cited clipping references the appointment.'
    );
    advanceProposal(
      unrelatedTracked,
      'rejected',
      '2026-05-27T09:00:00Z',
      'reviewer-1',
      'Rejected: clipping covers Rivertown bridge resurfacing and does not mention Varn, Tell, or the appointment.'
    );
    assert.equal(unrelatedTracked.proposal.status, 'rejected');

    const disputeTracked = trackProposal(
      ProposalSchema.parse({
        id: 'prop-dispute-2026-003',
        target: { kind: TARGET_KIND, id: TARGET_ID },
        intent: 'dispute',
        status: 'submitted',
        changes: [],
        sources: ['valley-observer-2026-05-27'],
        reason: 'Regional column claims Sofia Kern selected Tell and Varn only signed off; Tier 4 cannot overwrite Tier 3.',
        authorId: 'contributor-d',
        reviewerId: 'reviewer-1',
        decisionNote: 'Preserved as open dispute per tier policy (Tier 4 weaker than Tier 3 Herald); core claim unchanged.',
        origin: 'community',
        createdAt: '2026-05-27T09:00:00Z'
      })
    );
    const disputeSelfReviewError = expectThrows(
      'dispute self-review refused',
      () => assertReviewerNotAuthor(disputeTracked.proposal, 'contributor-d'),
      /cannot decide their own proposal/
    );
    const holdBlocked = checkHoldWindow(
      Date.parse('2026-05-27T09:00:00Z'),
      0,
      Date.parse('2026-05-27T12:00:00Z')
    );
    const holdAllowed = checkHoldWindow(
      Date.parse('2026-05-27T09:00:00Z'),
      0,
      Date.parse('2026-05-28T10:00:00Z')
    );
    assert.equal(holdBlocked.allowed, false);
    assert.equal(holdBlocked.code, 'HOLD_WINDOW_ACTIVE');
    assert.equal(holdAllowed.allowed, true);
    assertReviewerNotAuthor(disputeTracked.proposal, 'reviewer-1');
    advanceProposal(
      disputeTracked,
      'open',
      '2026-05-28T10:00:00Z',
      'reviewer-1',
      'Hold window expired; Tier 4 vs Tier 3 yields dispute per conflict policy.'
    );
    advanceProposal(
      disputeTracked,
      'disputed',
      '2026-05-28T11:00:00Z',
      'reviewer-1',
      'Recorded as open dispute; applyProposalToYaml appends dispute entry and sets verification: disputed.'
    );
    disputeTracked.disputeSideEffects.push(
      'disputes (append open entry)',
      'verification: unflagged -> disputed'
    );
    assert.equal(disputeTracked.proposal.status, 'disputed');

    const supersedeTracked = trackProposal(
      ProposalSchema.parse({
        id: 'prop-supersede-2026-004',
        target: { kind: TARGET_KIND, id: TARGET_ID },
        intent: 'supersede',
        status: 'submitted',
        changes: [
          {
            field: 'description',
            old: 'Varn appointed Tell deputy minister of infrastructure.',
            new: 'Varn appointed Tell acting deputy minister of infrastructure under Decree 19/2022 (effective 2022-03-22).'
          },
          { field: 'subtype', old: undefined, new: 'acting-appointment' },
          { field: 'start', old: undefined, new: '2022-03-22' },
          { field: 'confidence', old: 'B', new: 'A' },
          {
            field: 'sources',
            old: ['herald-ruritania-2024-03-10'],
            new: ['gazette-2022-decree-19', 'herald-ruritania-2024-03-10']
          }
        ],
        sources: ['gazette-2022-decree-19'],
        reason: 'Primary Gazette Decree 19/2022 (Tier 1) establishes acting deputy status and effective date 2022-03-22.',
        authorId: 'contributor-c',
        reviewerId: 'reviewer-1',
        decisionNote: 'Accepted: Tier 1 decree supersedes Tier 3 Herald summary; prior Herald source and open Tier 4 dispute retained.',
        origin: 'community',
        createdAt: '2026-05-28T11:00:00Z'
      })
    );
    const supersedeSelfReviewError = expectThrows(
      'supersede self-review refused',
      () => assertReviewerNotAuthor(supersedeTracked.proposal, 'contributor-c'),
      /cannot decide their own proposal/
    );
    assertReviewerNotAuthor(supersedeTracked.proposal, 'reviewer-1');
    advanceProposal(
      supersedeTracked,
      'open',
      '2026-05-28T15:00:00Z',
      'reviewer-1',
      'Opened to verify Decree 19/2022 text (Tier 1 supersedes Tier 3).'
    );
    advanceProposal(
      supersedeTracked,
      'accepted',
      '2026-05-29T09:00:00Z',
      'reviewer-1',
      'Accepted with reviewer-supplied evidence passage and review stamp.'
    );
    const unrelatedProposal = unrelatedTracked.proposal;
    const disputeProposal = disputeTracked.proposal;
    const supersedeProposal = supersedeTracked.proposal;

    // Promote only the two sources needed by recorded decisions (dispute + supersede).
    // Withdrawn and rejected candidate sources stay out of canonical data/sources.yaml.
    const contribDoc = parseYaml(readFileSync(contribPath, 'utf8')) as {
      source: Array<Record<string, unknown>>;
    };
    const sourcesPath = join(depDir, 'data', 'sources.yaml');
    let sourcesText = readFileSync(sourcesPath, 'utf8');
    for (const sid of ['valley-observer-2026-05-27', 'gazette-2022-decree-19']) {
      const rec = contribDoc.source.find((s) => s.id === sid);
      assert.ok(rec, `missing candidate source ${sid}`);
      sourcesText = loadedA.engine.splicer.applyEdit(sourcesText, {
        op: 'append-record',
        record: rec
      }).text;
    }
    writeFileSync(sourcesPath, sourcesText, 'utf8');

    // Apply dispute via reviewed compiler path (applyProposalToYaml -> engine.splicer).
    const relPath = join(depDir, 'data', 'relationships.yaml');
    const relYamlBefore = readFileSync(relPath, 'utf8');
    const disputeApplied = applyProposalToYaml(loadedA.engine, relYamlBefore, {
      target: { id: TARGET_ID },
      intent: 'dispute',
      changes: [],
      dispute: {
        claim: 'Regional column claims Sofia Kern selected Tell and Varn only signed off.',
        held_by: 'Valley Observer columnist',
        source: 'valley-observer-2026-05-27',
        assessment: 'Tier 4 secondary column is weaker than Tier 3 Herald and Tier 1 Gazette; kept as open dispute per policy.',
        status: 'open'
      }
    });
    assert.equal(disputeApplied.ok, true, disputeApplied.ok ? '' : disputeApplied.reason);
    const relYamlAfterDispute = disputeApplied.text;
    loadedA.engine.splicer.assertOnlyTargetChanged(relYamlBefore, relYamlAfterDispute, TARGET_ID);

    // Stale-edit refusal check before applying the accepted correction.
    const staleAttempt = applyProposalToYaml(loadedA.engine, relYamlAfterDispute, {
      target: { id: TARGET_ID },
      intent: 'supersede',
      changes: [
        {
          field: 'description',
          old: 'A stale description that no longer matches the record.',
          new: 'Should not be applied.'
        }
      ]
    });
    assert.equal(staleAttempt.ok, false);
    assert.equal(staleAttempt.stale, true);

    // Apply accepted Tier 1 correction through applyProposalToYaml (engine.splicer).
    const evidenceEntry = {
      passage_type: 'quote',
      passage: 'Article 1: Minister Elena Varn appoints Marco Tell acting deputy minister of infrastructure effective 2022-03-22.',
      locator: 'Article 1, Ruritanian Gazette issue 2022-19',
      retrieved_at: '2026-05-29',
      capture_missing: '2026-06-12',
      lineage: [
        {
          publisher: 'Ruritanian Gazette',
          url: 'https://example.invalid/gazette/2022/decree-19'
        }
      ]
    };
    const reviewStamp = {
      by: 'reviewer-1',
      date: '2026-05-29',
      method: 'source-check',
      actor: 'human',
      note: 'Checked Decree 19/2022 confirming acting deputy appointment effective 2022-03-22; open Tier 4 dispute preserved.'
    };
    const reviewerAddedChanges = [
      { field: 'evidence', old: undefined, new: [evidenceEntry] },
      { field: 'review', old: undefined, new: reviewStamp }
    ];
    supersedeTracked.reviewerAddedFields.push(...reviewerAddedChanges.map((c) => c.field));
    const appliedChanges = [...supersedeProposal.changes, ...reviewerAddedChanges];
    const supersedeApplied = applyProposalToYaml(loadedA.engine, relYamlAfterDispute, {
      target: { id: TARGET_ID },
      intent: 'supersede',
      changes: appliedChanges
    });
    assert.equal(supersedeApplied.ok, true, supersedeApplied.ok ? '' : supersedeApplied.reason);
    advanceProposal(
      supersedeTracked,
      'applied',
      '2026-05-29T10:00:00Z',
      'reviewer-1',
      'Applied 5 contributor changes plus reviewer-added evidence and review fields via engine.splicer.'
    );
    assert.equal(supersedeTracked.proposal.status, 'applied');
    const appliedReopenError = expectThrows(
      'applied cannot reopen',
      () => assertTransition(supersedeTracked.proposal.status, 'open'),
      /invalid proposal transition: applied -> open/
    );
    const relYamlAfterApply = supersedeApplied.text;
    loadedA.engine.splicer.assertOnlyTargetChanged(relYamlAfterDispute, relYamlAfterApply, TARGET_ID);
    writeFileSync(relPath, relYamlAfterApply, 'utf8');

    // Hash-chained ledger/corrections.jsonl for all decided outcomes.
    const line1 = createRegisterLine('genesis', 1, {
      id: 'corr-2026-001',
      date: '2026-05-27',
      target: { kind: TARGET_KIND, id: TARGET_ID },
      intent: 'erratum',
      outcome: 'rejected',
      origin: 'community',
      origin_class: 'anonymous-community',
      changes: unrelatedProposal.changes,
      sources: unrelatedProposal.sources,
      reason: 'Rejected: Rivertown municipal bridge resurfacing clipping is unrelated to the appointment record.',
      decided_by: 'reviewer-1',
      actor: 'human'
    });
    const line2 = createRegisterLine(line1.hash, 2, {
      id: 'corr-2026-002',
      date: '2026-05-28',
      target: { kind: TARGET_KIND, id: TARGET_ID },
      intent: 'dispute',
      outcome: 'dispute-recorded',
      origin: 'community',
      origin_class: 'anonymous-community',
      changes: [],
      sources: disputeProposal.sources,
      reason: 'Recorded as open dispute: Tier 4 regional column cannot overwrite Tier 3 Herald record under conflict policy.',
      decided_by: 'reviewer-1',
      actor: 'human'
    });
    // Check JSONL round-trip defect for newly added fields (old: undefined vs old: null).
    const absentFieldWithNull = applyProposalToYaml(loadedA.engine, relYamlAfterDispute, {
      target: { id: TARGET_ID },
      intent: 'supersede',
      changes: [{ field: 'start', old: null, new: '2022-03-22' }]
    });
    assert.equal(absentFieldWithNull.ok, false);
    assert.equal(absentFieldWithNull.stale, true);

    // Record all 7 actually applied fields in corrections.jsonl, substituting
    // old: undefined -> old: null because JSON drops undefined and
    // FieldChangeSchema rejects missing keys on parseRegisterJsonl.
    const nullSubstitutedFields = appliedChanges
      .filter((c) => c.old === undefined)
      .map((c) => c.field);
    supersedeTracked.nullSubstitutedFields.push(...nullSubstitutedFields);
    const registerChangesForJsonl = appliedChanges.map((c) => ({
      field: c.field,
      old: c.old === undefined ? null : c.old,
      new: c.new
    }));
    const rawUndefLine = createRegisterLine(line2.hash, 3, {
      id: 'corr-2026-003',
      date: '2026-05-29',
      target: { kind: TARGET_KIND, id: TARGET_ID },
      intent: 'supersede',
      outcome: 'applied',
      origin: 'community',
      origin_class: 'anonymous-community',
      changes: appliedChanges,
      sources: supersedeProposal.sources,
      reason: 'Applied Tier 1 Gazette Decree 19/2022 establishing acting deputy status and start 2022-03-22; open dispute preserved.',
      decided_by: 'reviewer-1',
      actor: 'human',
      ...(head ? { commit: head } : {})
    });
    const undefJsonlRoundTripError = expectThrows(
      'JSONL round-trip drops old: undefined and fails FieldChangeSchema',
      () => parseRegisterJsonl(JSON.stringify(rawUndefLine) + '\n'),
      /nonoptional/
    );

    const line3 = createRegisterLine(line2.hash, 3, {
      id: 'corr-2026-003',
      date: '2026-05-29',
      target: { kind: TARGET_KIND, id: TARGET_ID },
      intent: 'supersede',
      outcome: 'applied',
      origin: 'community',
      origin_class: 'anonymous-community',
      changes: registerChangesForJsonl,
      sources: supersedeProposal.sources,
      reason: 'Applied Tier 1 Gazette Decree 19/2022 establishing acting deputy status and start 2022-03-22; open dispute preserved.',
      decided_by: 'reviewer-1',
      actor: 'human',
      ...(head ? { commit: head } : {})
    });
    const ledgerDir = join(depDir, 'ledger');
    mkdirSync(ledgerDir, { recursive: true });
    // Persist proposal state transitions (including the dated withdrawal that
    // RegisterOutcome cannot represent in corrections.jsonl).
    const trackedProposals = [withdrawTracked, unrelatedTracked, disputeTracked, supersedeTracked];
    const proposalsJsonlPath = join(ledgerDir, 'proposals.jsonl');
    const proposalsText = trackedProposals.map((t) => JSON.stringify(t)).join('\n') + '\n';
    writeFileSync(proposalsJsonlPath, proposalsText, 'utf8');
    const persistedProposals = readFileSync(proposalsJsonlPath, 'utf8')
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line) => JSON.parse(line) as TrackedProposal);
    assert.deepEqual(
      persistedProposals.map((t) => `${t.proposal.id}:${t.proposal.status}`),
      [
        'prop-withdraw-2026-001:withdrawn',
        'prop-unrelated-2026-002:rejected',
        'prop-dispute-2026-003:disputed',
        'prop-supersede-2026-004:applied'
      ]
    );
    assert.equal(
      persistedProposals[0]?.transitions.find((tr) => tr.to === 'withdrawn')?.at,
      '2026-05-26T14:00:00Z'
    );
    assert.deepEqual(persistedProposals[3]?.reviewerAddedFields, ['evidence', 'review']);
    assert.deepEqual(persistedProposals[3]?.nullSubstitutedFields, [
      'subtype',
      'start',
      'evidence',
      'review'
    ]);

    const registerLines: CorrectionRegisterLine[] = [line1, line2, line3];
    const registerText = registerLines.map((l) => JSON.stringify(l)).join('\n') + '\n';
    writeFileSync(join(ledgerDir, 'corrections.jsonl'), registerText, 'utf8');
    const parsedChain = parseRegisterJsonl(registerText);
    const chainCheck = verifyRegisterChain(parsedChain);
    assert.deepEqual(chainCheck, { ok: true, errors: [] });
    assert.equal(parsedChain[2]?.changes.length, appliedChanges.length);

    const tamperedLine = { ...parsedChain[1]!, reason: 'Tampered reason text in middle of register.' };
    const tamperedCheck = verifyRegisterChain([parsedChain[0]!, tamperedLine, parsedChain[2]!]);
    assert.equal(tamperedCheck.ok, false, 'verifyRegisterChain must catch a tampered register line');

    // -----------------------------------------------------------------------
    // 4. Cached vs reloaded vs fresh MCP agent query.
    // -----------------------------------------------------------------------
    const summaryCached = await callTool(cachedReader, rpcId++, 'corpus_summary', {});
    const recordCached = await callTool(cachedReader, rpcId++, 'record_get', {
      kind: TARGET_KIND,
      id: TARGET_ID,
      includeSources: true
    });
    const pathAllCached = await callTool(cachedReader, rpcId++, 'graph_paths', {
      fromKey: 'person:elena-varn',
      toKey: 'person:marco-tell',
      maxHops: 1,
      relationTypes: ['appointment']
    });
    const pathDocCached = await callTool(cachedReader, rpcId++, 'graph_paths', {
      fromKey: 'person:elena-varn',
      toKey: 'person:marco-tell',
      maxHops: 1,
      relationTypes: ['appointment'],
      basisFloor: 'documented'
    });
    assert.equal(recordBefore.payload?.basis, 'reported');
    assert.equal(summaryCached.payload?.datasetHash, hashBefore);
    assert.deepEqual(recordCached.payload, recordBefore.payload);
    assert.deepEqual(pathAllCached.payload, pathAllBefore.payload);
    assert.deepEqual(pathDocCached.payload, pathDocBefore.payload);
    assert.equal((pathDocCached.payload?.paths as unknown[]).length, 0);

    const summaryReloaded = await callTool(cachedReader, rpcId++, 'corpus_reload', {});
    const recordReloaded = await callTool(cachedReader, rpcId++, 'record_get', {
      kind: TARGET_KIND,
      id: TARGET_ID,
      includeSources: true
    });
    const pathAllReloaded = await callTool(cachedReader, rpcId++, 'graph_paths', {
      fromKey: 'person:elena-varn',
      toKey: 'person:marco-tell',
      maxHops: 1,
      relationTypes: ['appointment']
    });
    const pathDocReloaded = await callTool(cachedReader, rpcId++, 'graph_paths', {
      fromKey: 'person:elena-varn',
      toKey: 'person:marco-tell',
      maxHops: 1,
      relationTypes: ['appointment'],
      basisFloor: 'documented'
    });
    const hashAfter = String(summaryReloaded.payload?.datasetHash ?? '');
    assert.notEqual(hashAfter, hashBefore);
    const reloadedRec = recordReloaded.payload?.record as Record<string, unknown>;
    assert.equal(
      reloadedRec.description,
      'Varn appointed Tell acting deputy minister of infrastructure under Decree 19/2022 (effective 2022-03-22).'
    );
    assert.equal(reloadedRec.subtype, 'acting-appointment');
    assert.equal(reloadedRec.start, '2022-03-22');
    assert.equal(reloadedRec.confidence, 'A');
    assert.equal(recordReloaded.payload?.basis, 'documented');
    assert.equal(reloadedRec.verification, 'disputed');
    assert.equal((reloadedRec.disputes as unknown[]).length, 1);
    assert.equal((reloadedRec.evidence as unknown[]).length, 1);
    assert.deepEqual(reloadedRec.review, reviewStamp);
    assert.deepEqual(reloadedRec.sources, ['gazette-2022-decree-19', 'herald-ruritania-2024-03-10']);
    assert.equal((pathAllReloaded.payload?.paths as unknown[]).length, 1);
    assert.equal((pathDocReloaded.payload?.paths as unknown[]).length, 1);

    const freshReader = createMcpHandler(depDir);
    const summaryFresh = await callTool(freshReader, 1, 'corpus_summary', {});
    const recordFresh = await callTool(freshReader, 2, 'record_get', {
      kind: TARGET_KIND,
      id: TARGET_ID,
      includeSources: true
    });
    const pathAllFresh = await callTool(freshReader, 3, 'graph_paths', {
      fromKey: 'person:elena-varn',
      toKey: 'person:marco-tell',
      maxHops: 1,
      relationTypes: ['appointment']
    });
    const pathDocFresh = await callTool(freshReader, 4, 'graph_paths', {
      fromKey: 'person:elena-varn',
      toKey: 'person:marco-tell',
      maxHops: 1,
      relationTypes: ['appointment'],
      basisFloor: 'documented'
    });
    assert.equal(summaryFresh.payload?.datasetHash, hashAfter);
    assert.deepEqual(recordFresh.payload, recordReloaded.payload);
    assert.deepEqual(pathAllFresh.payload, pathAllReloaded.payload);
    assert.deepEqual(pathDocFresh.payload, pathDocReloaded.payload);

    // -----------------------------------------------------------------------
    // 5. Release B: check, site B, release-tree B, offline verification of
    //    both trees, intact Release A citation, diff, and dependent claims.
    // -----------------------------------------------------------------------
    const loadedB = await loadDeployment(depDir);
    const checkB = loadedB.engine.check(loadedB.raw, loadedB.register);
    assert.equal(checkB.ok, true, `Release B check failed: ${JSON.stringify(checkB.findings)}`);
    const warningsB = checkB.findings.filter((f) => f.severity === 'warning').length;

    const siteB = await buildSite(depDir, { outDir: siteBDir });
    assert.equal(siteB.ok, true, 'Site B build must succeed');

    const rtB = runCli([
      'release-tree',
      depDir,
      '--release',
      RELEASE_B,
      '--out',
      relBDir,
      '--base-url',
      BASE_URL,
      '--previous-tree',
      relADir
    ]);
    assert.equal(rtB.status, 0, `release-tree B failed: ${rtB.stdout}${rtB.stderr}`);

    const verifyABeforeB = verifyReleaseTree(relADir);
    const verifyB = verifyReleaseTree(relBDir);
    assert.deepEqual(verifyABeforeB.errors, [], `Release A re-verify failed: ${verifyABeforeB.errors.join('; ')}`);
    assert.deepEqual(verifyB.errors, [], `Release B verify failed: ${verifyB.errors.join('; ')}`);
    const cliVerifyB = runCli(['release-verify', relBDir]);
    assert.equal(cliVerifyB.status, 0, `release-verify B failed: ${cliVerifyB.stdout}${cliVerifyB.stderr}`);

    // Release A old citation stays byte-for-byte unchanged.
    assert.equal(sha256Hex(readFileSync(relARecordPath)), relARecordSha256);

    const latestPtr = readJson(join(releaseRoot, 'v1', 'latest.json'));
    const releasesPtr = JSON.parse(readFileSync(join(releaseRoot, 'releases.json'), 'utf8')) as Array<{
      release: string;
    }>;
    assert.equal(latestPtr.release, RELEASE_B);
    assert.deepEqual(
      releasesPtr.map((entry) => entry.release),
      [RELEASE_B, RELEASE_A]
    );

    const relBRecordDoc = readJson(join(relBDir, 'relationships', `${TARGET_ID}.json`));
    const relBData = relBRecordDoc.data as Record<string, unknown>;
    const relBEnv = relBData.envelope as Record<string, unknown>;
    const relBClaim = relBData.claim as Record<string, unknown>;
    const relBCorrections = relBData.corrections as {
      count: number;
      lines: Array<Record<string, unknown>>;
      register: string | null;
    };
    const relBManifest = readJson(join(relBDir, 'manifest.json'));
    assert.notEqual(relBData.record_hash, relAData.record_hash);
    assert.equal(relBEnv.basis, 'documented');
    assert.equal(relBEnv.confidence, 'A');
    assert.equal(relBEnv.verification, 'disputed');
    assert.equal((relBEnv.disputes as unknown[]).length, 1);
    assert.equal((relBClaim.start as string), '2022-03-22');
    assert.equal(relBCorrections.count, 3);

    const changesLines = readFileSync(join(relBDir, 'changes.jsonl'), 'utf8')
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line) => JSON.parse(line) as { id: string; change: string });
    assert.deepEqual(
      changesLines.map((c) => `${c.change}:${c.id}`).sort(),
      [
        `added:source/gazette-2022-decree-19`,
        `added:source/valley-observer-2026-05-27`,
        `changed:relationship/${TARGET_ID}`
      ].sort()
    );

    // Confirm zero silent cascade on every audited dependent or unrelated record.
    // Default release-tree exports only claim kinds; non-claim kinds (such as
    // question, hypothesis, verification) are checked via bulk/dataset.json.gz.
    const datasetA = JSON.parse(gunzipSync(readFileSync(join(relADir, 'bulk', 'dataset.json.gz'))).toString('utf8')) as Record<string, unknown>;
    const datasetB = JSON.parse(gunzipSync(readFileSync(join(relBDir, 'bulk', 'dataset.json.gz'))).toString('utf8')) as Record<string, unknown>;
    const datasetHashFor = (ds: Record<string, unknown>, key: string): string | null => {
      const [kind, id] = key.split('/');
      const list = ds[kind!];
      if (!Array.isArray(list)) return null;
      const rec = list.find((item) => item && typeof item === 'object' && (item as Record<string, unknown>).id === id);
      if (!rec) return null;
      return `sha256:${loadedB.engine.canonical.hash(rec)}`;
    };
    const hashesA = recordHashesFromTree(relADir);
    const hashesB = recordHashesFromTree(relBDir);
    const dependentAudit = DEPENDENT_CLASSIFICATION.map((item) => {
      const treeHashA = hashesA.get(item.key) ?? null;
      const treeHashB = hashesB.get(item.key) ?? null;
      const dsHashA = datasetHashFor(datasetA, item.key);
      const dsHashB = datasetHashFor(datasetB, item.key);
      assert.ok(dsHashA && dsHashB, `missing dataset hash for ${item.key}`);
      if (item.classification === 'corrected') {
        assert.notEqual(dsHashA, dsHashB, `${item.key} must change in Release B`);
        assert.ok(treeHashA && treeHashB && treeHashA !== treeHashB, `${item.key} release-tree hash must change`);
      } else {
        assert.equal(dsHashA, dsHashB, `${item.key} must not silently change in Release B`);
        if (treeHashA !== null || treeHashB !== null) {
          assert.equal(treeHashA, treeHashB, `${item.key} release-tree hash must not silently change`);
        }
      }
      return {
        ...item,
        inReleaseTree: treeHashA !== null && treeHashB !== null,
        unchangedBytes: dsHashA === dsHashB
      };
    });

    // Evidence graph in Release B carries decision nodes and decided edges.
    const graphLinesB = readGzipJsonl(join(relBDir, 'bulk', 'evidence-graph.jsonl.gz'));
    const decisionNodes = graphLinesB
      .filter((line) => line.type === 'node' && line.kind === 'decision')
      .map((line) => String(line.id))
      .sort();
    const decidedEdges = graphLinesB
      .filter((line) => line.type === 'edge' && line.relation === 'decided')
      .map((line) => `${String(line.from)}->${String(line.to)}:${String(line.outcome)}`)
      .sort();
    assert.deepEqual(decisionNodes, ['corr-2026-001', 'corr-2026-002', 'corr-2026-003']);
    assert.deepEqual(decidedEdges, [
      `relationship/${TARGET_ID}->corr-2026-001:rejected`,
      `relationship/${TARGET_ID}->corr-2026-002:dispute-recorded`,
      `relationship/${TARGET_ID}->corr-2026-003:applied`
    ]);

    const diffReport = canonicalDiff(datasetA, datasetB, { drop: ['meta.generated'] });

    // -----------------------------------------------------------------------
    // 6. Enforce cross-surface hash equality and static page content checks.
    // -----------------------------------------------------------------------
    assert.equal(stripSha256(relAManifest.dataset_hash), hashBefore);
    assert.equal(stripSha256(relBManifest.dataset_hash), hashAfter);
    assert.equal(siteA.datasetHash, hashBefore);
    const siteBHashDivergesFromReleaseAndMcp = siteB.datasetHash !== hashAfter;

    const siteAHtml = readFileSync(join(siteADir, 'e', TARGET_ID, 'index.html'), 'utf8');
    assert.match(siteAHtml, /Varn appointed Tell deputy minister of infrastructure\./);
    assert.match(siteAHtml, /Basis: reported/);
    assert.match(siteAHtml, /Confidence: B/);
    assert.match(siteAHtml, /Verification: unflagged/);
    assert.match(siteAHtml, /herald-ruritania-2024-03-10/);
    assert.ok(siteAHtml.includes(hashBefore), 'Site A page must display Release A datasetHash');
    assert.equal(siteAHtml.includes('Preserved disputes'), false);
    assert.equal(siteAHtml.includes('acting deputy minister'), false);

    const siteAJson = readJson(join(siteADir, 'e', `${TARGET_ID}.json`));
    assert.equal(siteAJson.datasetHash, hashBefore);
    assert.equal((siteAJson.record as Record<string, unknown>).basis, 'reported');
    assert.equal((siteAJson.record as Record<string, unknown>).confidence, 'B');

    const siteBHtml = readFileSync(join(siteBDir, 'e', TARGET_ID, 'index.html'), 'utf8');
    assert.match(
      siteBHtml,
      /Varn appointed Tell acting deputy minister of infrastructure under Decree 19\/2022 \(effective 2022-03-22\)\./
    );
    assert.match(siteBHtml, /acting-appointment/);
    assert.match(siteBHtml, /2022-03-22/);
    assert.match(siteBHtml, /Basis: documented/);
    assert.match(siteBHtml, /Confidence: A/);
    assert.match(siteBHtml, /Verification: disputed/);
    assert.match(siteBHtml, /Preserved disputes/);
    assert.match(siteBHtml, /Sofia Kern/);
    assert.match(siteBHtml, /Reviewed/);
    assert.match(siteBHtml, /reviewer-1/);
    assert.match(siteBHtml, /2026-05-29/);
    assert.match(siteBHtml, /source-check/);
    assert.match(siteBHtml, /gazette-2022-decree-19/);
    assert.match(siteBHtml, /herald-ruritania-2024-03-10/);
    assert.ok(siteBHtml.includes(siteB.datasetHash ?? ''), 'Site B page must display its own buildSite datasetHash');

    const siteBJson = readJson(join(siteBDir, 'e', `${TARGET_ID}.json`));
    const siteBRec = siteBJson.record as Record<string, unknown>;
    assert.equal(siteBJson.datasetHash, siteB.datasetHash);
    assert.equal(siteBRec.basis, 'documented');
    assert.equal(siteBRec.confidence, 'A');
    assert.equal(siteBRec.verification, 'disputed');
    assert.equal(siteBRec.subtype, 'acting-appointment');
    assert.equal(siteBRec.start, '2022-03-22');
    assert.equal((siteBRec.disputes as unknown[]).length, 1);
    assert.deepEqual(siteBRec.review, reviewStamp);

    const siteBShowsDispute = siteBHtml.includes('Preserved disputes');
    const siteBShowsReview = siteBHtml.includes('Reviewed');

    // -----------------------------------------------------------------------
    // 7. Expected-fail checks for known engine gaps on this revision.
    //    Each assertion fails loudly if a later engine PR fixes the gap, so
    //    the check gets promoted to a positive assertion at that time.
    // -----------------------------------------------------------------------
    const firstCorrRef = relBCorrections.lines[0] ?? {};
    const publishMissingDecidedField = !('decided' in firstCorrRef);
    const firstCorrUrl = String(firstCorrRef.url ?? '');
    const firstCorrRelPath = firstCorrUrl.replace(`${BASE_URL}/v1/${RELEASE_B}/`, '');
    const publishDanglingCorrectionLineUrl =
      firstCorrRelPath.length > 0 && !existsSync(join(relBDir, firstCorrRelPath));
    const siteBOmitsCorrectionHistory =
      !siteBHtml.includes('corr-2026-003') && !siteBHtml.includes('corrections.jsonl');

    // Negative control: corrupt prev_hash in ledger/corrections.jsonl and run
    // release-tree + verifyReleaseTree in a separate disposable directory.
    cpSync(depDir, brokenDepDir, { recursive: true });
    const brokenLine2 = { ...line2, prev_hash: '0'.repeat(64) };
    const brokenRegisterText = [line1, brokenLine2, line3].map((l) => JSON.stringify(l)).join('\n') + '\n';
    writeFileSync(join(brokenDepDir, 'ledger', 'corrections.jsonl'), brokenRegisterText, 'utf8');
    const brokenChainCheck = verifyRegisterChain(parseRegisterJsonl(brokenRegisterText));
    assert.equal(brokenChainCheck.ok, false);
    const brokenRt = runCli([
      'release-tree',
      brokenDepDir,
      '--release',
      RELEASE_B,
      '--out',
      brokenTreeDir,
      '--base-url',
      BASE_URL,
      '--no-previous'
    ]);
    assert.equal(brokenRt.status, 0);
    const brokenVerify = verifyReleaseTree(brokenTreeDir);
    const verifyMissesBrokenCorrectionChain = brokenVerify.errors.length === 0;

    const registerSchemaMissingWithdrawnOutcome =
      !RegisterOutcome.safeParse('withdrawn').success;
    const mcpMissingCorrectionsTool =
      !MCP_TOOLS.some((tool) => tool.name.includes('correction'));

    const expectedGaps = {
      publishMissingDecidedField: assertExpectedGap(
        'publishMissingDecidedField',
        publishMissingDecidedField,
        'src/publish/publish.ts reads line.decided while CorrectionRegisterLineSchema writes date'
      ),
      publishDanglingCorrectionLineUrl: assertExpectedGap(
        'publishDanglingCorrectionLineUrl',
        publishDanglingCorrectionLineUrl,
        'src/publish/publish.ts emits corrections/<id>.json URLs without writing those files'
      ),
      siteBOmitsCorrectionHistory: assertExpectedGap(
        'siteBOmitsCorrectionHistory',
        siteBOmitsCorrectionHistory,
        'src/site/build.ts and src/site/records.ts do not load ledger/corrections.jsonl'
      ),
      verifyMissesBrokenCorrectionChain: assertExpectedGap(
        'verifyMissesBrokenCorrectionChain',
        verifyMissesBrokenCorrectionChain,
        'src/cli.ts release-tree and src/publish/verify.ts do not call verifyRegisterChain'
      ),
      registerSchemaMissingWithdrawnOutcome: assertExpectedGap(
        'registerSchemaMissingWithdrawnOutcome',
        registerSchemaMissingWithdrawnOutcome,
        'RegisterOutcome in src/agora/register.ts has no withdrawn outcome'
      ),
      mcpMissingCorrectionsTool: assertExpectedGap(
        'mcpMissingCorrectionsTool',
        mcpMissingCorrectionsTool,
        'src/mcp/server.ts exposes no tool for reading ledger/corrections.jsonl'
      ),
      absentFieldNullRejectedBySplicer: assertExpectedGap(
        'absentFieldNullRejectedBySplicer',
        !absentFieldWithNull.ok && absentFieldWithNull.stale,
        'applyProposalToYaml in src/agora/governance.ts treats absent fields as undefined, rejecting old: null'
      ),
      absentFieldUndefFailsJsonlRoundTrip: assertExpectedGap(
        'absentFieldUndefFailsJsonlRoundTrip',
        undefJsonlRoundTripError.includes('nonoptional'),
        'JSON.stringify drops old: undefined, which FieldChangeSchema rejects on parseRegisterJsonl'
      ),
      siteHashOmitsIndependentOrigins: assertExpectedGap(
        'siteHashOmitsIndependentOrigins',
        siteBHashDivergesFromReleaseAndMcp,
        'src/site/build.ts omits resolved.independentOrigins, so siteB datasetHash diverges from release-tree and MCP once a record carries evidence lineage'
      )
    };

    console.log(
      JSON.stringify(
        {
          commit: head,
          workDir: keepDir,
          target: `${TARGET_KIND}:${TARGET_ID}`,
          keepSafety,
          checks: {
            releaseA: { ok: checkA.ok, warnings: warningsA },
            releaseB: { ok: checkB.ok, warnings: warningsB }
          },
          immutableCitationA,
          releaseB: {
            release: RELEASE_B,
            url: relBData.url,
            dataset_hash: relBManifest.dataset_hash,
            records_root: relBManifest.records_root,
            record_hash: relBData.record_hash,
            basis: relBEnv.basis,
            confidence: relBEnv.confidence,
            verification: relBEnv.verification,
            disputeCount: (relBEnv.disputes as unknown[]).length,
            correctionCount: relBCorrections.count,
            correctionsManifest: relBManifest.corrections,
            decisionNodes,
            decidedEdges
          },
          proposalAudit: {
            intakeProbeSeparateFromApplied: true,
            intakeProbeId: 'agent-backed-001',
            intakeProbeChanges: [{ field: 'start', old: null, new: '2022-03-22' }],
            persistedProposalsPath: 'deployment/ledger/proposals.jsonl',
            contributorProposalChangeCount: supersedeTracked.contributorChanges.length,
            reviewerAddedFields: supersedeTracked.reviewerAddedFields,
            appliedChangeCount: appliedChanges.length,
            nullSubstitutedFields: supersedeTracked.nullSubstitutedFields,
            disputeSideEffects: disputeTracked.disputeSideEffects
          },
          controls: {
            rejectedVerifiedCandidate: true,
            unbackedAgentIntakeCode: unbackedResult.code,
            backedAgentIntakeOk: backedResult.ok,
            tierChecks,
            holdWindowBlockedCode: holdBlocked.code,
            holdWindowAllowedAfter24h: holdAllowed.allowed,
            disputeSelfReviewError,
            supersedeSelfReviewError,
            withdrawnReopenError,
            appliedReopenError,
            staleEditRefused: staleAttempt.stale,
            chainVerifiedOk: chainCheck.ok,
            tamperedChainRejected: !tamperedCheck.ok
          },
          agentQuery: {
            cachedBeforeReloadMatchesA: true,
            reloadedMatchesB: true,
            freshMatchesReloaded: true,
            releaseToMcpHashesMatch: true,
            datasetHashA: hashBefore,
            datasetHashB: hashAfter
          },
          diff: {
            releaseChangesJsonl: changesLines,
            canonicalChangedPaths: diffReport.totalChanges,
            canonicalChangedKeys: diffReport.keyCount
          },
          siteA: {
            datasetHash: siteA.datasetHash,
            showsReported: true,
            noDisputeOrCorrection: true
          },
          siteB: {
            datasetHash: siteB.datasetHash,
            releaseAndMcpDatasetHash: hashAfter,
            showsDispute: siteBShowsDispute,
            showsReview: siteBShowsReview,
            omitsCorrectionHistory: siteBOmitsCorrectionHistory
          },
          dependentAudit,
          expectedGaps,
          sampleCorrectionLineRef: firstCorrRef,
          brokenChainVerifyErrors: brokenChainCheck.errors
        },
        null,
        2
      )
    );
  } finally {
    if (cleanup && work !== null) rmSync(work, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
