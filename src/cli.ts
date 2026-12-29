/**
 * cli.ts: the `deepepisteme` command line.
 *
 *   deepepisteme check <dir>
 *   deepepisteme build <dir> [--out <outDir>]
 *   deepepisteme site <dir> [--out <outDir>]
 *   deepepisteme serve <dir> [--port 4173] [--out <outDir>] [--desk] [--calibrate] [--cal-dir <dir>]
 *   deepepisteme calibrate prepare <dir> --alignments <file> [--sample 60] [--out <calDir>] [--seed <seed>]
 *   deepepisteme calibrate fit <dir> [--cal-dir <calDir>] [--preset strict|balanced|permissive]
 *   deepepisteme calibrate check <dir> --alignments <file> [--cal-dir <calDir>]
 *   deepepisteme init <dir> [--template minimal|country|ai|finance] [--name "..."] [--force]
 *   deepepisteme diff <before.json> <after.json>
 *   deepepisteme precheck <dir> [--out <file.jsonl>] [--limit N] [--ids a,b]
 *   deepepisteme capture <dir> [--out <capturesDir>] [--ocr-en] [--ocr-lang <langs>] [--tables] [--vision-fallback] [--limit N] [--ids a,b] [--no-wayback]
 *   deepepisteme release-tree <dir> [--release YYYY.MM] [--kinds a,b] [--out <treeDir>]
 *     [--dataset <file.json>] [--base-url <url>] [--force]
 *   deepepisteme release-verify <treeDir|releaseRoot>
 *   deepepisteme schema <dir> [--format json-schema|ontology|shacl] [--out <path>] [--name "<Name>"]
 *
 * `<dir>` is a deployment directory: a `deployment.ts` that default-exports
 * a Deployment, and a `data/` folder with one YAML list per registered kind
 * (a missing file is zero records, not a failure). Deployment loading is
 * shared with the site builder through `ops/loader.ts`.
 *
 * Exit codes: 0 on success, 1 when a check or build has error findings (or
 * the operation itself fails), 2 on usage errors and unloadable deployments.
 */

import { createHash, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AGORA_WELL_KNOWN_PATH,
  AgoraDiscoveryManifestSchema,
  discoverAgoraManifest,
  signAgentSubmission,
  submitAgoraProposalToEndpoint,
  type AgoraDiscoveryManifest
} from './agora/agent-intake.ts';
import { ProposalIntent, type ProposalIntentValue } from './agora/register.ts';
import type { Engine, Finding } from './engine.ts';
import { captureSources, validateOcrLang, type CaptureSource } from './ops/capture.ts';
import { canonicalDiff, formatCanonicalDiff } from './ops/diff.ts';
import {
  assertOutsideDataDir,
  runAlignment,
  validateRunName,
  type AlignmentPolicy
} from './ops/align.ts';
import {
  createGeminiDecisionAdapter,
  createJevDecisionAdapter,
  createLocalDecisionAdapter,
  createMockDecisionAdapter,
  type DecisionAdapter
} from './ops/decision.ts';
import {
  DEFAULT_PERTURBATION_COUNT,
  extractBasePairsFromDeployment,
  formatPerturbationReportJson,
  formatPerturbationReportMarkdown,
  generatePerturbationSuite,
  readPerturbationSuite,
  runPerturbationBenchmark,
  writePerturbationSuite,
  type AdapterBenchmarkPricing,
  type BenchmarkAdapterEntry
} from './ops/perturb.ts';
import { checkFigures, hasFiguresManifest } from './ops/figures.ts';
import { initDeployment, type InitTemplate } from './ops/init.ts';
import { loadDeployment, type LoadedDeployment } from './ops/loader.ts';
import { precheckSources, type PrecheckSource } from './ops/precheck.ts';
import {
  evaluateGoldenRegression,
  fitCalibrationPolicy,
  loadCalibrationLabels,
  loadCalibrationSample,
  prepareCalibrationSample,
  readAlignmentFile,
  type CalibrationPolicy,
  type PolicyPresetName
} from './ops/calibrate.ts';
import { buildSite } from './site/build.ts';
import { startSiteServer } from './site/serve.ts';
import { verifyReleaseTree } from './publish/verify.ts';
import { compareReleaseIds, previousHashesFromTree } from './publish/publish.ts';
import { exportOntology, exportShacl, writeDeploymentSchemas } from './ops/schema.ts';
import {
  exportBibtex,
  exportCslJson,
  exportFollowTheMoney,
  exportJsonLd,
  exportKindCsv,
  exportMarkdownVault,
  importCslJson,
  importCsvCandidates,
  importFollowTheMoney,
  importMarkdownNote,
  inferMarkdownKind
} from './interop/index.ts';
import { runMcpStdio } from './mcp/server.ts';
import { stringify as stringifyYaml } from 'yaml';

// The first line stays byte-identical for callers that match on the
// original check and build usage. The lines after it list the rest.
const USAGE = [
  'usage: deepepisteme <check|build> <deployment-dir> [--out <dir>]',
  '  deepepisteme site <dir> [--out <dir>]',
  '  deepepisteme serve <dir> [--port 4173] [--out <dir>] [--desk] [--calibrate] [--cal-dir <dir>]',
  '  deepepisteme calibrate prepare <dir> --alignments <file> [--sample 60] [--out <calDir>] [--seed <seed>]',
  '  deepepisteme calibrate fit <dir> [--cal-dir <calDir>] [--preset strict|balanced|permissive]',
  '  deepepisteme calibrate check <dir> --alignments <file> [--cal-dir <calDir>]',
  '  deepepisteme init <dir> [--template minimal|country|ai|finance] [--name "..."] [--force]',
  '  deepepisteme diff <before.json> <after.json>',
  '  deepepisteme precheck <dir> [--out <file.jsonl>] [--limit N] [--ids a,b]',
  '  deepepisteme capture <dir> [--out <capturesDir>] [--ocr-en] [--ocr-lang <langs>] [--tables] [--vision-fallback] [--limit N] [--ids a,b] [--no-wayback]',
  '  deepepisteme slots <dir> <kind:id> [--format json|text]',
  '  deepepisteme align <dir> --run <name> --captures <capturesDir> [--out <file>] [--adapter <gemini|jev|local>] [--policy <file.json>] [--dry-run] [--limit N] [--ids a,b]',
  '  deepepisteme perturb generate <dir> --captures <capturesDir> [--count 3000] [--seed 20261220] [--controls N] --out <suite.jsonl>',
  '  deepepisteme perturb run --suite <suite.jsonl> --adapter <mock|gemini|jev|local> [--concurrency N] [--pricing <file.json>] [--dry-run] [--out <report.json>] [--markdown <report.md>]',
  '  deepepisteme release-tree <dir> [--release YYYY.MM] [--kinds a,b] [--out <treeDir>] [--dataset <file>] [--base-url <url>] [--previous-tree <dir>] [--no-previous] [--force]',
  '  deepepisteme release-verify <treeDir|releaseRoot>',
  '  deepepisteme agora discover <url-or-file>',
  '  deepepisteme agora propose <endpoint-or-dir> --key <keyFile> --intent <intent> --record <kind:id> --source <url-or-id> --reason <text> [--agent-client <name>] [--actor <human|agent>] [--evidence <text>] [--locator <text>] [--difficulty <bits>] [--manifest <url-or-file>] [--dry-run]',
  '  deepepisteme schema <dir> [--format json-schema|ontology|shacl] [--out <path>] [--name "<Name>"]',
  '  deepepisteme export <dir> --format <ftm|jsonld|csv|tsv|markdown|csl|bibtex> [--kind <kind>] [--out <path>]',
  '  deepepisteme import <dir> --format <ftm|csv|tsv|markdown|csl> --in <path> [--kind <kind>] [--out <contrib.yaml>] [--source <sourceId>]',
  '  deepepisteme mcp <dir>'
].join('\n');

const INIT_TEMPLATES: readonly InitTemplate[] = ['minimal', 'country', 'ai', 'finance'];
type AlignAdapterName = 'gemini' | 'jev' | 'local';
type PerturbBenchmarkAdapterName = 'mock' | 'gemini' | 'jev' | 'local';

type ParsedArgs =
  | { command: 'check'; dir: string }
  | { command: 'build'; dir: string; outDir: string }
  | { command: 'site'; dir: string; outDir: string }
  | { command: 'serve'; dir: string; outDir?: string; port: number; desk: boolean; calibrate: boolean; calDir?: string }
  | {
      command: 'calibrate';
      subcommand: 'prepare';
      dir: string;
      alignments: string;
      sample: number;
      outDir?: string;
      seed?: string;
    }
  | {
      command: 'calibrate';
      subcommand: 'fit';
      dir: string;
      calDir?: string;
      preset?: PolicyPresetName;
    }
  | {
      command: 'calibrate';
      subcommand: 'check';
      dir: string;
      alignments: string;
      calDir?: string;
    }
  | { command: 'init'; dir: string; template?: InitTemplate; name?: string; force: boolean }
  | { command: 'diff'; before: string; after: string }
  | { command: 'slots'; dir: string; kind: string; id: string; format: 'json' | 'text' }
  | { command: 'precheck'; dir: string; outFile?: string; limit?: number; ids?: readonly string[] }
  | {
      command: 'capture';
      dir: string;
      outDir?: string;
      ocrEn: boolean;
      ocrLang?: string;
      tables: boolean;
      visionFallback: boolean;
      noWayback: boolean;
      limit?: number;
      ids?: readonly string[];
    }
  | {
      command: 'release-tree';
      dir: string;
      outDir?: string;
      release?: string;
      kinds?: readonly string[];
      datasetFile?: string;
      baseUrl?: string;
      previousTree?: string;
      noPrevious: boolean;
      force: boolean;
    }
  | { command: 'release-verify'; dir: string }
  | {
      command: 'align';
      dir: string;
      run: string;
      captures: string;
      outFile?: string;
      adapters?: readonly AlignAdapterName[];
      policyFile?: string;
      dryRun: boolean;
      limit?: number;
      ids?: readonly string[];
    }
  | { command: 'agora'; subcommand: 'discover'; target: string }
  | {
      command: 'agora';
      subcommand: 'propose';
      endpoint: string;
      keyFile: string;
      intent: ProposalIntentValue;
      recordKind: string;
      recordId: string;
      source: string;
      reason: string;
      agentClient?: string;
      actor?: 'human' | 'agent';
      evidence?: string;
      locator?: string;
      difficulty?: number;
      manifest?: string;
      dryRun: boolean;
    }
  | {
      command: 'perturb';
      subcommand: 'generate';
      dir: string;
      captures: string;
      count: number;
      seed?: number | string;
      controls?: number;
      out: string;
    }
  | {
      command: 'perturb';
      subcommand: 'run';
      suite: string;
      adapters: readonly PerturbBenchmarkAdapterName[];
      concurrency?: number;
      pricingFile?: string;
      dryRun: boolean;
      outFile?: string;
      markdownFile?: string;
    }
  | {
      command: 'schema';
      dir: string;
      format: 'json-schema' | 'ontology' | 'shacl';
      out?: string;
      name?: string;
    }
  | {
      command: 'export';
      dir: string;
      format: 'ftm' | 'jsonld' | 'csv' | 'tsv' | 'markdown' | 'csl' | 'bibtex';
      kind?: string;
      out?: string;
    }
  | {
      command: 'import';
      dir: string;
      format: 'ftm' | 'csv' | 'tsv' | 'markdown' | 'csl';
      inPath: string;
      kind?: string;
      out?: string;
      sourceId?: string;
    }
  | {
      command: 'mcp';
      dir: string;
    };

interface ParsedFlags {
  values: ReadonlyMap<string, string>;
  bools: ReadonlySet<string>;
}

/** Parse `--flag value` and bare `--flag` tokens; anything else is a usage error. */
function parseFlags(
  rest: readonly string[],
  valueFlags: ReadonlySet<string>,
  boolFlags: ReadonlySet<string>
): ParsedFlags | null {
  const values = new Map<string, string>();
  const bools = new Set<string>();
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i];
    if (token === undefined || !token.startsWith('--')) return null;
    if (boolFlags.has(token)) {
      bools.add(token);
      continue;
    }
    if (!valueFlags.has(token)) return null;
    const value = rest[i + 1];
    if (value === undefined || value.length === 0) return null;
    values.set(token, value);
    i++;
  }
  return { values, bools };
}

function parsePort(text: string | undefined): number | null {
  if (text === undefined) return 4173;
  if (!/^\d+$/.test(text)) return null;
  const port = Number(text);
  return Number.isInteger(port) && port >= 0 && port <= 65535 ? port : null;
}

function parsePositiveInt(text: string | undefined): number | null {
  if (text === undefined) return null;
  if (!/^\d+$/.test(text)) return null;
  const value = Number(text);
  return Number.isInteger(value) && value > 0 ? value : null;
}

function parseNonNegativeInt(text: string | undefined): number | null {
  if (text === undefined) return null;
  if (!/^\d+$/.test(text)) return null;
  const value = Number(text);
  return Number.isInteger(value) && value >= 0 ? value : null;
}

function parseArgs(argv: readonly string[]): ParsedArgs | null {
  const [command, dir, ...rest] = argv;

  if (command === 'calibrate') {
    const subcommand = dir;
    const targetDir = rest[0];
    if (!subcommand || !targetDir || targetDir.startsWith('-')) return null;
    const flagArgs = rest.slice(1);
    if (subcommand === 'prepare') {
      const flags = parseFlags(
        flagArgs,
        new Set(['--alignments', '--sample', '--out', '--seed']),
        new Set()
      );
      if (!flags) return null;
      const alignments = flags.values.get('--alignments');
      if (!alignments) return null;
      const sampleText = flags.values.get('--sample');
      const sample = sampleText === undefined ? 60 : parsePositiveInt(sampleText);
      if (sample === null) return null;
      const outDir = flags.values.get('--out');
      const seed = flags.values.get('--seed');
      return {
        command: 'calibrate',
        subcommand: 'prepare',
        dir: targetDir,
        alignments,
        sample,
        ...(outDir !== undefined ? { outDir } : {}),
        ...(seed !== undefined ? { seed } : {})
      };
    }
    if (subcommand === 'fit') {
      const flags = parseFlags(flagArgs, new Set(['--cal-dir', '--preset']), new Set());
      if (!flags) return null;
      const presetText = flags.values.get('--preset');
      if (presetText !== undefined && !['strict', 'balanced', 'permissive'].includes(presetText)) {
        return null;
      }
      const calDir = flags.values.get('--cal-dir');
      return {
        command: 'calibrate',
        subcommand: 'fit',
        dir: targetDir,
        ...(calDir !== undefined ? { calDir } : {}),
        ...(presetText !== undefined ? { preset: presetText as PolicyPresetName } : {})
      };
    }
    if (subcommand === 'check') {
      const flags = parseFlags(flagArgs, new Set(['--alignments', '--cal-dir']), new Set());
      if (!flags) return null;
      const alignments = flags.values.get('--alignments');
      if (!alignments) return null;
      const calDir = flags.values.get('--cal-dir');
      return {
        command: 'calibrate',
        subcommand: 'check',
        dir: targetDir,
        alignments,
        ...(calDir !== undefined ? { calDir } : {})
      };
    }
    return null;
  }

  if (command === 'agora') {
    const subcommand = dir;
    const target = rest[0];
    if (!subcommand || !target || target.startsWith('-')) return null;
    const flagArgs = rest.slice(1);
    if (subcommand === 'discover') {
      if (flagArgs.length > 0) return null;
      return { command: 'agora', subcommand: 'discover', target };
    }
    if (subcommand === 'propose') {
      const flags = parseFlags(
        flagArgs,
        new Set([
          '--key',
          '--intent',
          '--record',
          '--source',
          '--reason',
          '--agent-client',
          '--actor',
          '--evidence',
          '--locator',
          '--difficulty',
          '--manifest'
        ]),
        new Set(['--dry-run'])
      );
      if (!flags) return null;
      const keyFile = flags.values.get('--key');
      const intentText = flags.values.get('--intent');
      const recordText = flags.values.get('--record');
      const source = flags.values.get('--source');
      const reason = flags.values.get('--reason');
      if (!keyFile || !intentText || !recordText || !source || !reason) return null;
      const parsedIntent = ProposalIntent.safeParse(intentText);
      if (!parsedIntent.success) return null;
      const separator = recordText.indexOf(':');
      if (
        separator <= 0 ||
        separator === recordText.length - 1 ||
        recordText.indexOf(':', separator + 1) !== -1
      ) {
        return null;
      }
      const actorText = flags.values.get('--actor');
      if (actorText !== undefined && actorText !== 'human' && actorText !== 'agent') return null;
      const difficultyText = flags.values.get('--difficulty');
      let difficulty: number | undefined;
      if (difficultyText !== undefined) {
        if (!/^\d+$/.test(difficultyText)) return null;
        const parsedDifficulty = Number(difficultyText);
        if (!Number.isInteger(parsedDifficulty) || parsedDifficulty > 256) return null;
        difficulty = parsedDifficulty;
      }
      const agentClient = flags.values.get('--agent-client');
      const evidence = flags.values.get('--evidence');
      const locator = flags.values.get('--locator');
      const manifest = flags.values.get('--manifest');
      return {
        command: 'agora',
        subcommand: 'propose',
        endpoint: target,
        keyFile,
        intent: parsedIntent.data,
        recordKind: recordText.slice(0, separator),
        recordId: recordText.slice(separator + 1),
        source,
        reason,
        ...(agentClient !== undefined ? { agentClient } : {}),
        ...(actorText !== undefined ? { actor: actorText as 'human' | 'agent' } : {}),
        ...(evidence !== undefined ? { evidence } : {}),
        ...(locator !== undefined ? { locator } : {}),
        ...(difficulty !== undefined ? { difficulty } : {}),
        ...(manifest !== undefined ? { manifest } : {}),
        dryRun: flags.bools.has('--dry-run')
      };
    }
    return null;
  }

  if (command === 'perturb') {
    const subcommand = dir;
    if (subcommand === 'generate') {
      const targetDir = rest[0];
      if (!targetDir || targetDir.startsWith('-')) return null;
      const flags = parseFlags(
        rest.slice(1),
        new Set(['--captures', '--count', '--seed', '--controls', '--out']),
        new Set()
      );
      if (!flags) return null;
      const captures = flags.values.get('--captures');
      const out = flags.values.get('--out');
      if (captures === undefined || out === undefined) return null;
      const countText = flags.values.get('--count');
      const count =
        countText === undefined ? DEFAULT_PERTURBATION_COUNT : parsePositiveInt(countText);
      if (count === null) return null;
      const controlsText = flags.values.get('--controls');
      const controls =
        controlsText === undefined ? undefined : parseNonNegativeInt(controlsText);
      if (controls === null) return null;
      const seedText = flags.values.get('--seed');
      let seed: number | undefined;
      if (seedText !== undefined) {
        const numericSeed = Number(seedText);
        if (!/^-?\d+$/.test(seedText) || !Number.isSafeInteger(numericSeed)) return null;
        seed = numericSeed;
      }
      return {
        command: 'perturb',
        subcommand: 'generate',
        dir: targetDir,
        captures,
        count,
        ...(seed !== undefined ? { seed } : {}),
        ...(controls !== undefined ? { controls } : {}),
        out
      };
    }
    if (subcommand === 'run') {
      const flags = parseFlags(
        rest,
        new Set(['--suite', '--adapter', '--concurrency', '--pricing', '--out', '--markdown']),
        new Set(['--dry-run'])
      );
      if (!flags) return null;
      const suite = flags.values.get('--suite');
      const adapterText = flags.values.get('--adapter');
      if (suite === undefined || adapterText === undefined) return null;
      const names = adapterText
        .split(',')
        .map((part) => part.trim())
        .filter((part) => part.length > 0);
      if (names.length === 0) return null;
      const known: readonly PerturbBenchmarkAdapterName[] = ['mock', 'gemini', 'jev', 'local'];
      for (const name of names) {
        if (!(known as readonly string[]).includes(name)) return null;
      }
      const concurrencyText = flags.values.get('--concurrency');
      const concurrency =
        concurrencyText === undefined ? undefined : parsePositiveInt(concurrencyText);
      if (concurrency === null) return null;
      const pricingFile = flags.values.get('--pricing');
      const outFile = flags.values.get('--out');
      const markdownFile = flags.values.get('--markdown');
      return {
        command: 'perturb',
        subcommand: 'run',
        suite,
        adapters: names as PerturbBenchmarkAdapterName[],
        ...(concurrency !== undefined ? { concurrency } : {}),
        ...(pricingFile !== undefined ? { pricingFile } : {}),
        dryRun: flags.bools.has('--dry-run'),
        ...(outFile !== undefined ? { outFile } : {}),
        ...(markdownFile !== undefined ? { markdownFile } : {})
      };
    }
    return null;
  }

  if (command === 'diff') {
    const after = rest[0];
    if (!dir || dir.startsWith('-') || !after || after.startsWith('-')) {
      return null;
    }
    if (rest.length !== 1) return null;
    return { command: 'diff', before: dir, after };
  }

  if (!dir || dir.startsWith('-')) return null;

  if (command === 'check') {
    if (rest.length > 0) return null;
    return { command: 'check', dir };
  }

  if (command === 'slots') {
    const target = rest[0];
    if (target === undefined || target.startsWith('-')) return null;
    const flags = parseFlags(rest.slice(1), new Set(['--format']), new Set());
    if (!flags) return null;
    const formatText = flags.values.get('--format') ?? 'json';
    if (formatText !== 'json' && formatText !== 'text') return null;
    const separator = target.indexOf(':');
    if (
      separator <= 0 ||
      separator === target.length - 1 ||
      target.indexOf(':', separator + 1) !== -1
    ) {
      return null;
    }
    return {
      command: 'slots',
      dir,
      kind: target.slice(0, separator),
      id: target.slice(separator + 1),
      format: formatText
    };
  }

  if (command === 'build' || command === 'site') {
    const flags = parseFlags(rest, new Set(['--out']), new Set());
    if (!flags) return null;
    const fallback = command === 'build' ? join(dir, 'dist') : join(dir, 'dist-site');
    return { command, dir, outDir: flags.values.get('--out') ?? fallback };
  }

  if (command === 'serve') {
    const flags = parseFlags(
      rest,
      new Set(['--port', '--out', '--cal-dir']),
      new Set(['--desk', '--calibrate'])
    );
    if (!flags) return null;
    const port = parsePort(flags.values.get('--port'));
    if (port === null) return null;
    const outDir = flags.values.get('--out');
    const calDir = flags.values.get('--cal-dir');
    return {
      command: 'serve',
      dir,
      port,
      desk: flags.bools.has('--desk'),
      calibrate: flags.bools.has('--calibrate'),
      ...(outDir !== undefined ? { outDir } : {}),
      ...(calDir !== undefined ? { calDir } : {})
    };
  }

  if (command === 'init') {
    const flags = parseFlags(rest, new Set(['--template', '--name']), new Set(['--force']));
    if (!flags) return null;
    const templateText = flags.values.get('--template');
    if (templateText !== undefined && !(INIT_TEMPLATES as readonly string[]).includes(templateText)) {
      return null;
    }
    const name = flags.values.get('--name');
    return {
      command: 'init',
      dir,
      force: flags.bools.has('--force'),
      ...(templateText !== undefined ? { template: templateText as InitTemplate } : {}),
      ...(name !== undefined && name.length > 0 ? { name } : {})
    };
  }

  if (command === 'precheck') {
    const flags = parseFlags(rest, new Set(['--out', '--limit', '--ids']), new Set());
    if (!flags) return null;
    const limitText = flags.values.get('--limit');
    const limit = limitText === undefined ? undefined : parsePositiveInt(limitText);
    if (limit === null) return null;
    const idsText = flags.values.get('--ids');
    const ids =
      idsText === undefined
        ? undefined
        : idsText
            .split(',')
            .map((part) => part.trim())
            .filter((part) => part.length > 0);
    if (ids !== undefined && ids.length === 0) return null;
    const outFile = flags.values.get('--out');
    return {
      command: 'precheck',
      dir,
      ...(outFile !== undefined ? { outFile } : {}),
      ...(limit !== undefined ? { limit } : {}),
      ...(ids !== undefined ? { ids } : {})
    };
  }

  if (command === 'capture') {
    const flags = parseFlags(
      rest,
      new Set(['--out', '--limit', '--ids', '--ocr-lang']),
      new Set(['--ocr-en', '--no-wayback', '--tables', '--vision-fallback'])
    );
    if (!flags) return null;
    const limitText = flags.values.get('--limit');
    const limit = limitText === undefined ? undefined : parsePositiveInt(limitText);
    if (limit === null) return null;
    const idsText = flags.values.get('--ids');
    const ids =
      idsText === undefined
        ? undefined
        : idsText
            .split(',')
            .map((part) => part.trim())
            .filter((part) => part.length > 0);
    if (ids !== undefined && ids.length === 0) return null;
    const outDir = flags.values.get('--out');
    const ocrLang = flags.values.get('--ocr-lang');
    return {
      command: 'capture',
      dir,
      ocrEn: flags.bools.has('--ocr-en'),
      tables: flags.bools.has('--tables'),
      visionFallback: flags.bools.has('--vision-fallback'),
      noWayback: flags.bools.has('--no-wayback'),
      ...(ocrLang !== undefined ? { ocrLang } : {}),
      ...(outDir !== undefined ? { outDir } : {}),
      ...(limit !== undefined ? { limit } : {}),
      ...(ids !== undefined ? { ids } : {})
    };
  }

  if (command === 'align') {
    const flags = parseFlags(
      rest,
      new Set(['--run', '--captures', '--out', '--adapter', '--policy', '--limit', '--ids']),
      new Set(['--dry-run'])
    );
    if (!flags) return null;
    const run = flags.values.get('--run');
    const captures = flags.values.get('--captures');
    if (run === undefined || captures === undefined) return null;
    const dryRun = flags.bools.has('--dry-run');
    const adapterText = flags.values.get('--adapter');
    let adapters: AlignAdapterName[] | undefined;
    if (adapterText !== undefined) {
      const names = adapterText
        .split(',')
        .map((part) => part.trim())
        .filter((part) => part.length > 0);
      if (names.length === 0) return null;
      const known: readonly AlignAdapterName[] = ['gemini', 'jev', 'local'];
      for (const name of names) {
        if (!(known as readonly string[]).includes(name)) return null;
      }
      adapters = names as AlignAdapterName[];
    }
    if (!dryRun && (adapters === undefined || adapters.length === 0)) return null;
    const limitText = flags.values.get('--limit');
    const limit = limitText === undefined ? undefined : parsePositiveInt(limitText);
    if (limit === null) return null;
    const idsText = flags.values.get('--ids');
    const ids =
      idsText === undefined
        ? undefined
        : idsText
            .split(',')
            .map((part) => part.trim())
            .filter((part) => part.length > 0);
    if (ids !== undefined && ids.length === 0) return null;
    const outFile = flags.values.get('--out');
    const policyFile = flags.values.get('--policy');
    return {
      command: 'align',
      dir,
      run,
      captures,
      dryRun,
      ...(outFile !== undefined ? { outFile } : {}),
      ...(adapters !== undefined ? { adapters } : {}),
      ...(policyFile !== undefined ? { policyFile } : {}),
      ...(limit !== undefined ? { limit } : {}),
      ...(ids !== undefined ? { ids } : {})
    };
  }

  if (command === 'release-verify') {
    if (rest.length > 0) return null;
    return { command: 'release-verify', dir };
  }

  if (command === 'release-tree') {
    const flags = parseFlags(
      rest,
      new Set(['--out', '--release', '--kinds', '--dataset', '--base-url', '--previous-tree']),
      new Set(['--force', '--no-previous'])
    );
    if (!flags) return null;
    const kindsText = flags.values.get('--kinds');
    const kinds =
      kindsText === undefined
        ? undefined
        : kindsText
            .split(',')
            .map((part) => part.trim())
            .filter((part) => part.length > 0);
    if (kinds !== undefined && kinds.length === 0) return null;
    const release = flags.values.get('--release');
    if (release !== undefined && !/^\d{4}\.\d{2}(\.\d+)?$/.test(release)) return null;
    const outDir = flags.values.get('--out');
    const datasetFile = flags.values.get('--dataset');
    const baseUrl = flags.values.get('--base-url');
    const previousTree = flags.values.get('--previous-tree');
    return {
      command: 'release-tree',
      dir,
      force: flags.bools.has('--force'),
      noPrevious: flags.bools.has('--no-previous'),
      ...(outDir !== undefined ? { outDir } : {}),
      ...(release !== undefined ? { release } : {}),
      ...(kinds !== undefined ? { kinds } : {}),
      ...(datasetFile !== undefined ? { datasetFile } : {}),
      ...(baseUrl !== undefined ? { baseUrl } : {}),
      ...(previousTree !== undefined ? { previousTree } : {})
    };
  }

  if (command === 'schema') {
    const flags = parseFlags(rest, new Set(['--format', '--out', '--name']), new Set());
    if (!flags) return null;
    const formatText = flags.values.get('--format') ?? 'json-schema';
    if (formatText !== 'json-schema' && formatText !== 'ontology' && formatText !== 'shacl') {
      return null;
    }
    const out = flags.values.get('--out');
    const name = flags.values.get('--name');
    return {
      command: 'schema',
      dir,
      format: formatText,
      ...(out !== undefined ? { out } : {}),
      ...(name !== undefined ? { name } : {})
    };
  }

  if (command === 'export') {
    const flags = parseFlags(rest, new Set(['--format', '--kind', '--out']), new Set());
    if (!flags) return null;
    const format = flags.values.get('--format');
    if (
      format !== 'ftm' &&
      format !== 'jsonld' &&
      format !== 'csv' &&
      format !== 'tsv' &&
      format !== 'markdown' &&
      format !== 'csl' &&
      format !== 'bibtex'
    ) {
      return null;
    }
    const kind = flags.values.get('--kind');
    const out = flags.values.get('--out');
    return {
      command: 'export',
      dir,
      format,
      ...(kind !== undefined ? { kind } : {}),
      ...(out !== undefined ? { out } : {})
    };
  }

  if (command === 'import') {
    const flags = parseFlags(rest, new Set(['--format', '--in', '--kind', '--out', '--source']), new Set());
    if (!flags) return null;
    const format = flags.values.get('--format');
    const inPath = flags.values.get('--in');
    if (
      !inPath ||
      (format !== 'ftm' && format !== 'csv' && format !== 'tsv' && format !== 'markdown' && format !== 'csl')
    ) {
      return null;
    }
    const kind = flags.values.get('--kind');
    const out = flags.values.get('--out');
    const sourceId = flags.values.get('--source');
    return {
      command: 'import',
      dir,
      format,
      inPath,
      ...(kind !== undefined ? { kind } : {}),
      ...(out !== undefined ? { out } : {}),
      ...(sourceId !== undefined ? { sourceId } : {})
    };
  }

  if (command === 'mcp') {
    if (rest.length > 0) return null;
    return { command: 'mcp', dir };
  }

  return null;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Load one deployment through the shared ops loader. A missing
 * `deployment.ts` keeps the original CLI wording exactly; any other load
 * failure is reported on the same line shape and also exits 2.
 */
async function tryLoadDeployment(dir: string, command: string): Promise<LoadedDeployment | null> {
  const resolved = resolve(dir);
  const hasAny = ['deployment.ts', 'deployment.mjs', 'deployment.js', 'deployment.json', 'deployment.yaml', 'deployment.yml'].some(
    (name) => existsSync(join(resolved, name))
  );
  if (!hasAny) {
    console.error(`${command}: ${dir}/deployment.ts not found`);
    return null;
  }
  try {
    return await loadDeployment(dir);
  } catch (err) {
    console.error(`${command}: ${errorMessage(err)}`);
    return null;
  }
}

/** A finding names its record once: parse findings already carry it in the message, rule findings carry it beside it. */
function formatFinding(f: Finding): string {
  const where = f.record ? `${f.record.kind} ${f.record.id}: ` : '';
  return `${f.rule} ${where && !f.message.startsWith(where) ? where : ''}${f.message}`;
}

function reportFindings(command: string, findings: readonly Finding[]): boolean {
  const warnings = findings.filter((f) => f.severity !== 'error');
  for (const f of warnings) console.log(`  ⚠ ${formatFinding(f)}`);

  const errors = findings.filter((f) => f.severity === 'error');
  if (errors.length > 0) {
    console.error(`\n  ✗ ${command} failed with ${errors.length} error(s):\n`);
    for (const f of errors) console.error(`    • ${formatFinding(f)}`);
    return false;
  }
  return true;
}

/**
 * Record counts by kind, and their total. A record is an entry with a
 * string id; presentation kinds such as group-layer carry no id and are
 * not records, so they never enter a record total. Per-kind dataset
 * counts elsewhere still describe list lengths and are unchanged.
 */
function recordCountsByKind(lists: Record<string, readonly unknown[]>): {
  counts: Record<string, number>;
  total: number;
} {
  const counts: Record<string, number> = {};
  let total = 0;
  for (const [kind, list] of Object.entries(lists)) {
    const n = list.filter(
      (item) =>
        item !== null &&
        typeof item === 'object' &&
        typeof (item as { id?: unknown }).id === 'string' &&
        ((item as { id: string }).id.length > 0)
    ).length;
    counts[kind] = n;
    total += n;
  }
  return { counts, total };
}

function formatRecordCounts(counts: Readonly<Record<string, number>>): string {
  return Object.entries(counts)
    .filter(([, count]) => count > 0)
    .map(([kind, count]) => `${count} ${kind}`)
    .join(', ');
}

function runCalibratePrepare(
  dir: string,
  opts: { alignments: string; sample: number; outDir?: string; seed?: string }
): number {
  const root = resolve(dir);
  if (!existsSync(root)) {
    console.error(`calibrate: ${dir} not found`);
    return 2;
  }
  if (!existsSync(opts.alignments)) {
    console.error(`calibrate: alignments file ${opts.alignments} not found`);
    return 2;
  }
  let alignments;
  try {
    alignments = readAlignmentFile(opts.alignments);
  } catch (err) {
    console.error(`calibrate: ${errorMessage(err)}`);
    return 1;
  }
  const calDir = opts.outDir !== undefined ? resolve(opts.outDir) : join(root, 'calibration');
  const outPath = join(calDir, 'sample-60.json');
  try {
    const manifest = prepareCalibrationSample(alignments, {
      targetSize: opts.sample,
      ...(opts.seed !== undefined ? { seed: opts.seed } : {}),
      outPath
    });
    const counts = manifest.bucketCounts;
    console.log(
      `  ✓ calibration sample written to ${outPath}: ${manifest.actualSize} card(s) (high-accept=${counts['high-accept']}, high-reject=${counts['high-reject']}, ambiguous=${counts.ambiguous}, disagreement=${counts.disagreement})`
    );
    return 0;
  } catch (err) {
    console.error(`calibrate: ${errorMessage(err)}`);
    return 1;
  }
}

function runCalibrateFit(dir: string, opts: { calDir?: string; preset?: PolicyPresetName }): number {
  const root = resolve(dir);
  if (!existsSync(root)) {
    console.error(`calibrate: ${dir} not found`);
    return 2;
  }
  const calDir = opts.calDir !== undefined ? resolve(opts.calDir) : join(root, 'calibration');
  const samplePath = join(calDir, 'sample-60.json');
  if (!existsSync(samplePath)) {
    console.error(`calibrate: ${samplePath} not found`);
    return 2;
  }
  try {
    const manifest = loadCalibrationSample(samplePath);
    const labels = loadCalibrationLabels(join(calDir, 'labels.jsonl'));
    const { policy, goldenHash } = fitCalibrationPolicy(manifest, labels, {
      calDir,
      ...(opts.preset !== undefined ? { preset: opts.preset } : {})
    });
    const formatPct = (value: number): string => `${(value * 100).toFixed(1)}%`;
    const formatNum = (value: number | null): string => (value === null ? 'n/a' : value.toFixed(4));
    const ci = policy.metrics.supportedPrecisionCI;
    const ciText = ci ? ` [${formatPct(ci.low)}, ${formatPct(ci.high)}]` : '';
    console.log(
      `  ✓ calibration policy fitted (${policy.preset}) in ${calDir}: golden hash ${goldenHash}`
    );
    console.log(
      `    kappa=${formatNum(policy.metrics.kappa)}, supported precision=${policy.metrics.supportedPrecision === null ? 'n/a' : formatPct(policy.metrics.supportedPrecision)}${ciText}, evaluated=${policy.metrics.evaluatedCount}, contested=${policy.metrics.contestedCount}, skipped=${policy.metrics.skippedCount}`
    );
    for (const name of ['strict', 'balanced', 'permissive'] as const) {
      const p = policy.presets[name];
      const mark = name === policy.preset ? '*' : ' ';
      console.log(
        `    ${mark} ${name.padEnd(10)} autoAccept>=${p.autoAccept.toFixed(2)} autoReject<=${p.autoReject.toFixed(2)} falseAccept=${formatPct(p.falseAcceptRate)} deskRoute=${formatPct(p.deskRouteRate)}`
      );
    }
    return 0;
  } catch (err) {
    console.error(`calibrate: ${errorMessage(err)}`);
    return 1;
  }
}

function runCalibrateCheck(dir: string, opts: { alignments: string; calDir?: string }): number {
  const root = resolve(dir);
  if (!existsSync(root)) {
    console.error(`calibrate: ${dir} not found`);
    return 2;
  }
  const calDir = opts.calDir !== undefined ? resolve(opts.calDir) : join(root, 'calibration');
  const policyPath = join(calDir, 'policy.json');
  const goldenPath = join(calDir, 'golden-60.jsonl');
  if (!existsSync(policyPath)) {
    console.error(`calibrate: ${policyPath} not found`);
    return 2;
  }
  if (!existsSync(goldenPath)) {
    console.error(`calibrate: ${goldenPath} not found`);
    return 2;
  }
  if (!existsSync(opts.alignments)) {
    console.error(`calibrate: alignments file ${opts.alignments} not found`);
    return 2;
  }
  try {
    const parsed = JSON.parse(readFileSync(policyPath, 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`policy ${policyPath} must be a JSON object`);
    }
    const policy = parsed as CalibrationPolicy;
    const alignments = readAlignmentFile(opts.alignments);
    const result = evaluateGoldenRegression({ goldenPath, policy, alignments });
    const deltaText = result.deltas
      ? ` (dPrec=${result.deltas.supportedPrecisionDelta === null ? 'n/a' : result.deltas.supportedPrecisionDelta.toFixed(4)}, dKappa=${result.deltas.kappaDelta === null ? 'n/a' : result.deltas.kappaDelta.toFixed(4)}, dFalseAccept=${result.deltas.falseAcceptRateDelta.toFixed(4)}, dDesk=${result.deltas.deskRouteRateDelta.toFixed(4)})`
      : '';
    if (!result.passed) {
      console.error(`  ✗ golden regression failed for ${goldenPath}${deltaText}`);
      if (result.error) console.error(`    ${result.error}`);
      for (const failure of result.failures) {
        if (result.error && failure === result.error) continue;
        console.error(`    - ${failure}`);
      }
      return 1;
    }
    const kappa =
      result.candidate?.kappa === null || result.candidate?.kappa === undefined
        ? 'n/a'
        : result.candidate.kappa.toFixed(4);
    console.log(
      `  ✓ golden regression passed: hash verified (${result.actualHash.slice(0, 12)}), kappa ${kappa}${deltaText}`
    );
    return 0;
  } catch (err) {
    console.error(`calibrate: ${errorMessage(err)}`);
    return 1;
  }
}

function escapeCsvCell(value: unknown): string {
  const text = String(value ?? '');
  if (text.includes(',') || text.includes('"') || text.includes('\n') || text.includes('\r')) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

function toCsv(rows: readonly Record<string, unknown>[], columns: readonly string[]): string {
  const header = columns.join(',');
  const lines = rows.map((row) => columns.map((col) => escapeCsvCell(row[col])).join(','));
  return [header, ...lines].join('\n') + '\n';
}

function buildLlmsTxt(info: {
  jurisdiction: string;
  datasetHash: string;
  counts: Readonly<Record<string, number>>;
  hasSources: boolean;
  trimCount: number;
}): string {
  const nonEmptyCounts = Object.entries(info.counts)
    .filter(([, count]) => count > 0)
    .map(([kind, count]) => `- ${kind}: ${count}`);

  const files = [
    '- dataset.json: resolved dataset with derived basis and intervals',
    ...(info.hasSources
      ? ['- sources.csv: source register CSV (id,title,publisher,tier,lang,date,url)']
      : []),
    `- interval-trims.json: resolved intervals trimmed or start-clamped at cutoff (${info.trimCount})`,
    '- llms.txt: concise summary of this dataset'
  ];

  return [
    `# ${info.jurisdiction}`,
    '',
    `datasetHash: ${info.datasetHash}`,
    '',
    'Record counts:',
    ...(nonEmptyCounts.length > 0 ? nonEmptyCounts : ['- none']),
    '',
    'Exported files:',
    ...files,
    ''
  ].join('\n');
}

async function runCheck(dir: string): Promise<number> {
  const loaded = await tryLoadDeployment(dir, 'check');
  if (!loaded) return 2;

  const { engine, register, raw } = loaded;
  const { findings, resolved } = engine.check(raw, register);
  const records = resolved?.records ?? engine.parse(raw, register).records;

  let allFindings: Finding[] = findings;
  let figureSuffix = '';
  if (resolved && hasFiguresManifest(dir)) {
    const figureResult = checkFigures({ dir, resolved });
    allFindings = [...findings, ...figureResult.findings];
    if (figureResult.present) {
      figureSuffix = `; ${figureResult.figures.length} figure(s) verified`;
    }
  }

  if (!reportFindings('check', allFindings)) return 1;

  const { counts: recordCounts, total } = recordCountsByKind(records);
  const kept = formatRecordCounts(recordCounts);
  const warningCount = allFindings.filter((f) => f.severity !== 'error').length;
  const verdict = warningCount > 0 ? `checks passed with ${warningCount} warning(s)` : 'checks clean';
  console.log(
    `  ✓ ${dir} ${verdict} \u2014 ${total} ${total === 1 ? 'record' : 'records'}${kept ? ` (${kept})` : ''}${figureSuffix}`
  );
  return 0;
}

type Resolved = NonNullable<ReturnType<Engine['check']>['resolved']>;

/**
 * The dataset the build and release commands publish: parsed records with
 * their derived basis and interval attached, keyed by kind, hashed once.
 * Shared so `build` and `release-tree` can never disagree about the dataset.
 */
function assembleDataset(engine: Engine, resolved: Resolved): {
  dataset: Record<string, unknown>;
  trims: { id: string; kind: string; interval: unknown }[];
} {
  const counts: Record<string, number> = {};
  const meta = {
    jurisdiction: engine.deployment.name,
    generated: new Date().toISOString(),
    counts,
    datasetHash: ''
  };
  const dataset: Record<string, unknown> = { meta };
  const trims: { id: string; kind: string; interval: unknown }[] = [];

  for (const kind of engine.kinds.keys()) {
    const list = resolved.records[kind] ?? [];
    counts[kind] = list.length;
    dataset[kind] = list.map((r) => {
      const key = `${kind}:${r.id}`;
      const basis = resolved.basis.get(key);
      const interval = resolved.intervals.get(key);
      const independentOrigins = resolved.independentOrigins.get(key);
      if (interval && (interval.trimmed || interval.startClamped)) {
        trims.push({ id: r.id, kind, interval });
      }
      return {
        ...r,
        ...(basis !== undefined ? { basis } : {}),
        ...(interval !== undefined ? { interval } : {}),
        ...(independentOrigins !== undefined ? { independentOrigins } : {})
      };
    });
  }

  meta.datasetHash = engine.canonical.hash(dataset);
  return { dataset, trims };
}

async function runBuild(dir: string, outDir: string): Promise<number> {
  const loaded = await tryLoadDeployment(dir, 'build');
  if (!loaded) return 2;

  const { engine, register, raw } = loaded;
  const { ok, findings, resolved } = engine.check(raw, register);
  let allFindings: Finding[] = findings;
  if (resolved && hasFiguresManifest(dir)) {
    const figureResult = checkFigures({ dir, resolved });
    allFindings = [...findings, ...figureResult.findings];
  }
  if (!reportFindings('build', allFindings) || !ok || !resolved) return 1;

  const { dataset, trims } = assembleDataset(engine, resolved);
  const meta = dataset.meta as { datasetHash: string };

  const resolvedOutDir = resolve(outDir);
  mkdirSync(resolvedOutDir, { recursive: true });
  writeFileSync(join(resolvedOutDir, 'dataset.json'), JSON.stringify(dataset, null, 2) + '\n', 'utf8');

  const sources = (resolved.records.source ?? []) as unknown as readonly Record<string, unknown>[];
  if (sources.length > 0) {
    const csv = toCsv(sources, ['id', 'title', 'publisher', 'tier', 'lang', 'date', 'url']);
    writeFileSync(join(resolvedOutDir, 'sources.csv'), csv, 'utf8');
  }

  writeFileSync(join(resolvedOutDir, 'interval-trims.json'), JSON.stringify(trims, null, 2) + '\n', 'utf8');

  const { counts: recordCounts, total } = recordCountsByKind(resolved.records);
  const llms = buildLlmsTxt({
    jurisdiction: engine.deployment.name,
    datasetHash: meta.datasetHash,
    counts: recordCounts,
    hasSources: sources.length > 0,
    trimCount: trims.length
  });
  writeFileSync(join(resolvedOutDir, 'llms.txt'), llms, 'utf8');

  const kept = formatRecordCounts(recordCounts);
  console.log(
    `  ✓ ${dir} built to ${outDir}: ${total} ${total === 1 ? 'record' : 'records'}${kept ? ` (${kept})` : ''} (hash ${meta.datasetHash})`
  );
  return 0;
}

async function runSite(dir: string, outDir: string): Promise<number> {
  const resolved = resolve(dir);
  const hasAny = ['deployment.ts', 'deployment.mjs', 'deployment.js', 'deployment.json', 'deployment.yaml', 'deployment.yml'].some(
    (name) => existsSync(join(resolved, name))
  );
  if (!hasAny) {
    console.error(`site: ${dir}/deployment.ts not found`);
    return 2;
  }

  if (hasFiguresManifest(dir)) {
    const loaded = await tryLoadDeployment(dir, 'site');
    if (!loaded) return 2;
    const { engine, register, raw } = loaded;
    const checked = engine.check(raw, register);
    let findings: Finding[] = [...checked.findings];
    if (checked.resolved) {
      const figureResult = checkFigures({ dir, resolved: checked.resolved });
      findings = [...checked.findings, ...figureResult.findings];
    }
    if (!checked.ok || !checked.resolved || findings.some((f) => f.severity === 'error')) {
      reportFindings('site', findings);
      return 1;
    }
  }

  let result;
  try {
    result = await buildSite(dir, { outDir });
  } catch (err) {
    console.error(`site: ${errorMessage(err)}`);
    return 2;
  }

  if (!reportFindings('site', result.findings) || !result.ok) return 1;

  console.log(
    `  ✓ ${dir} site built to ${outDir}: ${result.recordCount} records (hash ${result.datasetHash ?? ''})`
  );
  return 0;
}

async function runServe(
  dir: string,
  opts: { port: number; outDir?: string; desk: boolean; calibrate?: boolean; calDir?: string }
): Promise<number> {
  if (opts.calibrate && !opts.desk) {
    console.error('serve: --calibrate requires --desk');
    return 2;
  }
  const loaded = await tryLoadDeployment(dir, 'serve');
  if (!loaded) return 2;

  const isTempOut = opts.outDir === undefined;
  const serveOutDir = opts.outDir ?? mkdtempSync(join(tmpdir(), 'deepepisteme-serve-'));

  if (hasFiguresManifest(loaded.dir)) {
    const { engine, register, raw } = loaded;
    const checked = engine.check(raw, register);
    let findings: Finding[] = [...checked.findings];
    if (checked.resolved) {
      const figureResult = checkFigures({ dir: loaded.dir, resolved: checked.resolved });
      findings = [...checked.findings, ...figureResult.findings];
    }
    if (!checked.ok || !checked.resolved || findings.some((f) => f.severity === 'error')) {
      reportFindings('serve', findings);
      if (isTempOut) rmSync(serveOutDir, { recursive: true, force: true });
      return 1;
    }
  }

  let built;
  try {
    built = await buildSite(dir, { outDir: serveOutDir });
  } catch (err) {
    console.error(`serve: ${errorMessage(err)}`);
    if (isTempOut) rmSync(serveOutDir, { recursive: true, force: true });
    return 2;
  }

  if (!built.ok) {
    reportFindings('serve', built.findings);
    if (isTempOut) rmSync(serveOutDir, { recursive: true, force: true });
    return 1;
  }
  reportFindings('serve', built.findings);

  let deskContext: { dir: string; engine: LoadedDeployment['engine']; resolved: NonNullable<ReturnType<LoadedDeployment['engine']['check']>['resolved']> } | undefined;
  if (opts.desk) {
    const checked = loaded.engine.check(loaded.raw, loaded.register);
    if (!checked.ok || !checked.resolved) {
      if (isTempOut) rmSync(serveOutDir, { recursive: true, force: true });
      return 1;
    }
    deskContext = { dir: loaded.dir, engine: loaded.engine, resolved: checked.resolved };
  }

  let handle;
  try {
    handle = await startSiteServer({
      siteDir: serveOutDir,
      port: opts.port,
      ...(deskContext !== undefined
        ? {
            desk: {
              ...deskContext,
              ...(opts.calibrate
                ? { calibrate: opts.calDir !== undefined ? { calDir: opts.calDir } : {} }
                : {})
            }
          }
        : {})
    });
  } catch (err) {
    console.error(`serve: ${errorMessage(err)}`);
    if (isTempOut) rmSync(serveOutDir, { recursive: true, force: true });
    return 1;
  }

  console.log(`  ✓ ${dir} serving at ${handle.url}`);
  if (opts.desk) {
    console.log(`  ✓ ${opts.calibrate ? 'blinded calibration desk' : 'verifying desk'} at ${handle.url}/_desk`);
  }
  console.log('  Press Ctrl+C to stop.');

  await new Promise<void>((resolveWait) => {
    const stop = (): void => resolveWait();
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  });

  await handle.close();
  if (isTempOut) rmSync(serveOutDir, { recursive: true, force: true });
  return 0;
}

function runInit(dir: string, opts: { template?: InitTemplate; name?: string; force: boolean }): number {
  try {
    const result = initDeployment(dir, {
      force: opts.force,
      ...(opts.template !== undefined ? { template: opts.template } : {}),
      ...(opts.name !== undefined ? { name: opts.name } : {})
    });
    console.log(`  ✓ ${dir} initialized (${result.template}): ${result.files.length} files`);
    return 0;
  } catch (err) {
    console.error(`init: ${errorMessage(err)}`);
    return 1;
  }
}

function readJsonFile(path: string, label: string): { value: unknown } | { error: string } {
  try {
    return { value: JSON.parse(readFileSync(path, 'utf8')) as unknown };
  } catch (err) {
    return { error: `diff: cannot read ${label} ${path}: ${errorMessage(err)}` };
  }
}

function runDiff(beforePath: string, afterPath: string): number {
  const before = readJsonFile(beforePath, 'before file');
  if ('error' in before) {
    console.error(before.error);
    return 2;
  }
  const after = readJsonFile(afterPath, 'after file');
  if ('error' in after) {
    console.error(after.error);
    return 2;
  }
  console.log(formatCanonicalDiff(canonicalDiff(before.value, after.value)));
  return 0;
}

async function runSlots(
  dir: string,
  opts: { kind: string; id: string; format: 'json' | 'text' }
): Promise<number> {
  const loaded = await tryLoadDeployment(dir, 'slots');
  if (!loaded) return 2;
  const { engine, raw, register } = loaded;
  if (!engine.kinds.has(opts.kind)) {
    console.error(`slots: unknown kind "${opts.kind}"`);
    return 2;
  }
  const parsed = engine.parse(raw, register);
  const record = (parsed.records[opts.kind] ?? []).find((entry) => entry.id === opts.id) as
    | Readonly<Record<string, unknown>>
    | undefined;
  if (record === undefined) {
    console.error(`slots: record "${opts.kind}:${opts.id}" not found`);
    return 1;
  }
  const slots = engine.slots(opts.kind, record);
  if (opts.format === 'json') {
    console.log(JSON.stringify({ record: { kind: opts.kind, id: opts.id }, slots }, null, 2));
    return 0;
  }
  console.log(`${opts.kind}:${opts.id}`);
  for (const slot of slots) {
    console.log(`  ${slot.slot}: ${slot.sentence} (${slot.value})`);
  }
  return 0;
}

function isLooseRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function runPrecheck(
  dir: string,
  opts: { outFile?: string; limit?: number; ids?: readonly string[] }
): Promise<number> {
  const loaded = await tryLoadDeployment(dir, 'precheck');
  if (!loaded) return 2;

  const rawSources = loaded.raw['source'] ?? [];
  let sources: PrecheckSource[] = [];
  for (const item of rawSources) {
    if (!isLooseRecord(item)) continue;
    const id = item['id'];
    const url = item['url'];
    if (typeof id !== 'string' || id.length === 0 || typeof url !== 'string' || url.length === 0) continue;
    const excerpt = item['excerpt'];
    sources.push({
      id,
      url,
      ...(typeof excerpt === 'string' && excerpt.length > 0 ? { excerpt } : {})
    });
  }

  if (opts.ids !== undefined) {
    const wanted = new Set(opts.ids);
    sources = sources.filter((source) => wanted.has(source.id));
  }
  if (opts.limit !== undefined) {
    sources = sources.slice(0, opts.limit);
  }

  let lines;
  try {
    lines = await precheckSources(sources);
  } catch (err) {
    console.error(`precheck: ${errorMessage(err)}`);
    return 2;
  }

  const jsonl = lines.map((line) => JSON.stringify(line)).join('\n') + (lines.length > 0 ? '\n' : '');
  if (opts.outFile !== undefined) {
    mkdirSync(dirname(resolve(opts.outFile)), { recursive: true });
    writeFileSync(opts.outFile, jsonl, 'utf8');
    console.log(`  ✓ prechecked ${lines.length} source(s) written to ${opts.outFile}`);
  } else {
    process.stdout.write(jsonl);
  }
  return 0;
}

async function runCapture(
  dir: string,
  opts: {
    outDir?: string;
    ocrEn: boolean;
    ocrLang?: string;
    tables: boolean;
    visionFallback: boolean;
    noWayback: boolean;
    limit?: number;
    ids?: readonly string[];
  }
): Promise<number> {
  if (opts.visionFallback) {
    console.error(
      'capture: --vision-fallback requires a programmatic VisionFallbackAdapter via captureSources()'
    );
    return 2;
  }
  if (opts.ocrEn && opts.ocrLang !== undefined && opts.ocrLang !== 'eng') {
    console.error('capture: --ocr-en cannot be combined with --ocr-lang other than eng');
    return 2;
  }
  if (opts.ocrLang !== undefined) {
    try {
      validateOcrLang(opts.ocrLang);
    } catch (err) {
      console.error(`capture: ${errorMessage(err)}`);
      return 2;
    }
  }

  const loaded = await tryLoadDeployment(dir, 'capture');
  if (!loaded) return 2;

  const rawSources = loaded.raw['source'] ?? [];
  let sources: CaptureSource[] = [];
  for (const item of rawSources) {
    if (!isLooseRecord(item)) continue;
    const id = item['id'];
    const url = item['url'];
    if (typeof id !== 'string' || id.length === 0 || typeof url !== 'string' || url.length === 0) continue;
    sources.push({ id, url });
  }

  if (opts.ids !== undefined) {
    const wanted = new Set(opts.ids);
    sources = sources.filter((source) => wanted.has(source.id));
  }
  if (opts.limit !== undefined) {
    sources = sources.slice(0, opts.limit);
  }

  const storeDir = opts.outDir ?? join(resolve(dir), 'captures');
  let results;
  try {
    results = await captureSources(sources, {
      storeDir,
      ...(opts.ocrEn || opts.ocrLang !== undefined
        ? { ocr: { enabled: true, lang: opts.ocrLang ?? 'eng' } }
        : {}),
      ...(opts.tables ? { extractTables: true } : {}),
      ...(opts.noWayback ? { waybackApi: null } : {})
    });
  } catch (err) {
    console.error(`capture: ${errorMessage(err)}`);
    return 2;
  }

  const jsonl =
    results
      .map((result) =>
        JSON.stringify({
          id: result.id,
          url: result.url,
          status: result.status,
          sha256: result.sha256,
          dir: result.dir,
          httpStatus: result.httpStatus,
          finalUrl: result.finalUrl,
          waybackSnapshotUrl: result.waybackSnapshotUrl,
          extractor: result.extractor,
          quality: result.quality,
          reused: result.reused,
          wrote: result.wrote,
          ...(result.meta?.tableCount !== undefined ? { tableCount: result.meta.tableCount } : {}),
          ...(result.meta?.visionFallback !== undefined
            ? { visionFallback: result.meta.visionFallback }
            : {}),
          ...(result.error !== undefined ? { error: result.error } : {}),
          ...(result.flag !== undefined ? { flag: result.flag } : {})
        })
      )
      .join('\n') + (results.length > 0 ? '\n' : '');
  process.stdout.write(jsonl);
  return 0;
}

function readOptionalText(path: string): string | null {
  return existsSync(path) ? readFileSync(path, 'utf8') : null;
}

async function runReleaseTree(
  dir: string,
  opts: {
    outDir?: string;
    release?: string;
    kinds?: readonly string[];
    datasetFile?: string;
    baseUrl?: string;
    previousTree?: string;
    noPrevious: boolean;
    force: boolean;
  }
): Promise<number> {
  const loaded = await tryLoadDeployment(dir, 'release-tree');
  if (!loaded) return 2;

  const { engine, register, raw } = loaded;
  let dataset: Record<string, unknown>;
  let datasetBytes: Buffer;
  if (opts.datasetFile !== undefined) {
    const datasetPath = resolve(opts.datasetFile);
    try {
      datasetBytes = readFileSync(datasetPath);
      const parsed = JSON.parse(datasetBytes.toString('utf8')) as unknown;
      if (!isLooseRecord(parsed)) {
        console.error(`release-tree: ${datasetPath} must hold a JSON object (the dataset)`);
        return 2;
      }
      dataset = parsed;
    } catch (err) {
      console.error(`release-tree: cannot read dataset ${datasetPath}: ${errorMessage(err)}`);
      return 2;
    }
  } else {
    const { ok, findings, resolved } = engine.check(raw, register);
    let allFindings: Finding[] = findings;
    if (resolved && hasFiguresManifest(loaded.dir)) {
      const figureResult = checkFigures({ dir: loaded.dir, resolved });
      allFindings = [...findings, ...figureResult.findings];
    }
    if (!reportFindings('release-tree', allFindings) || !ok || !resolved) return 1;
    dataset = assembleDataset(engine, resolved).dataset;
    datasetBytes = Buffer.from(JSON.stringify(dataset, null, 2) + '\n', 'utf8');
  }

  const now = new Date();
  const release =
    opts.release ?? `${now.getUTCFullYear()}.${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
  const root = resolve(dir);
  const outDir = opts.outDir !== undefined ? resolve(opts.outDir) : join(root, 'release', 'v1', release);

  let commit: string | null = null;
  try {
    commit = execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    }).trim();
  } catch {
    commit = null;
  }
  let engineVersion: string | null = null;
  try {
    let dir = dirname(fileURLToPath(import.meta.url));
    for (let i = 0; i < 6; i++) {
      const candidate = join(dir, 'package.json');
      if (existsSync(candidate)) {
        const pkg = JSON.parse(readFileSync(candidate, 'utf8')) as { version?: string };
        engineVersion = pkg.version ?? null;
        break;
      }
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } catch {
    engineVersion = null;
  }
  const lockPath = join(root, 'package-lock.json');
  const lockHash = existsSync(lockPath)
    ? `sha256:${createHash('sha256').update(readFileSync(lockPath)).digest('hex')}`
    : null;
  const registerPath = join(root, 'ledger', 'corrections.jsonl');
  const corrections = existsSync(registerPath) ? readFileSync(registerPath) : null;

  // Previous release for changes.jsonl: explicit tree wins, else the newest
  // sibling tree under v1/ older than this release, else none.
  let previousHashes: Map<string, string> | undefined;
  let previousRelease: string | null = null;
  try {
    if (opts.previousTree !== undefined) {
      const prev = previousHashesFromTree(resolve(opts.previousTree));
      previousHashes = prev.hashes;
      previousRelease = prev.release;
    } else if (!opts.noPrevious) {
      const v1Dir = dirname(outDir);
      if (existsSync(v1Dir)) {
        const self = outDir.split('/').pop() as string;
        const candidates = readdirSync(v1Dir, { withFileTypes: true })
          .filter(
            (e) =>
              e.isDirectory() &&
              e.name !== self &&
              compareReleaseIds(e.name, self) < 0 &&
              existsSync(join(v1Dir, e.name, 'manifest.json'))
          )
          .map((e) => e.name)
          .sort(compareReleaseIds);
        const newest = candidates[candidates.length - 1];
        if (newest !== undefined) {
          const prev = previousHashesFromTree(join(v1Dir, newest));
          previousHashes = prev.hashes;
          previousRelease = prev.release;
        }
      }
    }
  } catch (err) {
    console.error(`release-tree: cannot read previous tree: ${errorMessage(err)}`);
    return 2;
  }

  try {
    const result = engine.publish.writeReleaseTree(dataset, {
      release,
      outDir,
      force: opts.force,
      commit,
      lockHash,
      engineVersion,
      datasetBytes,
      ...(previousHashes !== undefined ? { previousHashes, previous: previousRelease } : {}),
      ...(opts.kinds !== undefined ? { kinds: opts.kinds } : {}),
      ...(opts.baseUrl !== undefined ? { baseUrl: opts.baseUrl } : {}),
      ...(register !== undefined ? { exceptions: register } : {}),
      ...(corrections !== null ? { corrections } : {}),
      changelog: readOptionalText(join(root, 'docs', 'api-changelog.md')),
      codeLicense: readOptionalText(join(root, 'LICENSE')),
      dataLicense: readOptionalText(join(root, 'data', 'LICENSE'))
    });
    const kept = formatRecordCounts(result.counts);
    console.log(
      `  ✓ ${dir} release tree built to ${outDir}: release ${release} (${kept})`
    );
    return 0;
  } catch (err) {
    console.error(`release-tree: ${errorMessage(err)}`);
    return 1;
  }
}

function releaseTreeDirs(dir: string): string[] | null {
  const root = resolve(dir);
  if (!existsSync(root)) return null;
  if (existsSync(join(root, 'manifest.json'))) return [root];
  const v1 = join(root, 'v1');
  if (!existsSync(v1)) return null;
  const found = readdirSync(v1, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(v1, entry.name, 'manifest.json')))
    .map((entry) => join(v1, entry.name))
    .sort();
  return found.length > 0 ? found : null;
}

function runReleaseVerify(dir: string): number {
  const trees = releaseTreeDirs(dir);
  if (trees === null) {
    console.error(
      `release-verify: ${dir} holds no manifest.json (expected a release tree, or a release root holding v1/<release>/ trees)`
    );
    return 2;
  }
  let failed = false;
  for (const treeDir of trees) {
    const result = verifyReleaseTree(treeDir);
    if (result.errors.length > 0) {
      failed = true;
      console.error(`release-verify: FAIL ${treeDir} (${result.errors.length} problem(s))`);
      for (const e of result.errors.slice(0, 40)) console.error(`  - ${e}`);
      if (result.errors.length > 40) console.error(`  - ... and ${result.errors.length - 40} more`);
    } else {
      const total = Object.values(result.counts).reduce((a, b) => a + b, 0);
      console.log(`  ✓ ${treeDir} verified (${total} records)`);
    }
  }
  return failed ? 1 : 0;
}

async function runAlign(
  dir: string,
  opts: {
    run: string;
    captures: string;
    outFile?: string;
    adapters?: readonly AlignAdapterName[];
    policyFile?: string;
    dryRun: boolean;
    limit?: number;
    ids?: readonly string[];
  }
): Promise<number> {
  const loaded = await tryLoadDeployment(dir, 'align');
  if (!loaded) return 2;

  const { engine, register, raw } = loaded;
  const checked = engine.check(raw, register);
  if (!checked.ok || !checked.resolved) {
    reportFindings('align', checked.findings);
    return 1;
  }

  try {
    validateRunName(opts.run);
    const defaultOut = join(loaded.dir, 'alignments', `${opts.run}.jsonl`);
    assertOutsideDataDir(loaded.dir, opts.outFile ?? defaultOut);
  } catch (err) {
    console.error(`align: ${errorMessage(err)}`);
    return 2;
  }

  let policy: AlignmentPolicy | undefined;
  if (opts.policyFile !== undefined) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(resolve(opts.policyFile), 'utf8'));
      if (!isLooseRecord(parsed)) throw new Error('policy must be a JSON object');
      const autoAccept = parsed['autoAccept'];
      const autoReject = parsed['autoReject'];
      if (
        typeof autoAccept !== 'number' ||
        !Number.isFinite(autoAccept) ||
        autoAccept < 0 ||
        autoAccept > 1
      ) {
        throw new Error('policy autoAccept must be a finite number in [0, 1]');
      }
      if (
        typeof autoReject !== 'number' ||
        !Number.isFinite(autoReject) ||
        autoReject < 0 ||
        autoReject > 1
      ) {
        throw new Error('policy autoReject must be a finite number in [0, 1]');
      }
      policy = parsed as unknown as AlignmentPolicy;
    } catch (err) {
      console.error(`align: cannot read policy ${opts.policyFile}: ${errorMessage(err)}`);
      return 2;
    }
  }

  const adapters: DecisionAdapter[] = [];
  for (const name of opts.adapters ?? []) {
    if (name === 'gemini') adapters.push(createGeminiDecisionAdapter());
    else if (name === 'jev') adapters.push(createJevDecisionAdapter());
    else adapters.push(createLocalDecisionAdapter());
  }

  const { dataset } = assembleDataset(engine, checked.resolved);
  const meta = dataset.meta as { datasetHash: string };
  let summary;
  try {
    summary = await runAlignment({
      deploymentDir: loaded.dir,
      run: opts.run,
      capturesDir: opts.captures,
      ...(opts.outFile !== undefined ? { outPath: opts.outFile } : {}),
      records: dataset as unknown as Readonly<Record<string, readonly unknown[]>>,
      datasetHash: meta.datasetHash,
      ...(adapters.length > 0 ? { adapters } : {}),
      ...(policy !== undefined ? { policy } : {}),
      ...(opts.dryRun ? { dryRun: true } : {}),
      ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
      ...(opts.ids !== undefined ? { ids: opts.ids } : {})
    });
  } catch (err) {
    console.error(`align: ${errorMessage(err)}`);
    return 1;
  }

  if (summary.dryRun) {
    console.log(
      `  ✓ ${dir} align dry-run (${summary.run}): ${summary.consideredPairs} pair(s), ${summary.locatedSlots} located slot(s), ${summary.unreadableSlots} unreadable slot(s), ${summary.spanNotFoundSlots} span-not-found slot(s), ~${summary.estimatedQuestions} question(s), ~${summary.estimatedInputTokens} input token(s)`
    );
  } else {
    console.log(
      `  ✓ ${dir} align (${summary.run}): ${summary.written} written, ${summary.skippedResumed} skipped, ${summary.disagreements} disagreement(s), ${summary.consideredPairs} pair(s) -> ${summary.outPath}`
    );
  }
  return 0;
}

function missingFileError(message: string): Error & { missingFile: true } {
  return Object.assign(new Error(message), { missingFile: true as const });
}

function isExistingDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

async function loadAgoraManifestSource(source: string): Promise<AgoraDiscoveryManifest> {
  if (/^https?:\/\//i.test(source)) {
    return discoverAgoraManifest(source);
  }
  const resolved = resolve(source);
  if (!existsSync(resolved)) {
    throw missingFileError(`${source} not found`);
  }
  let manifestPath = resolved;
  if (statSync(resolved).isDirectory()) {
    manifestPath = join(
      resolved,
      ...AGORA_WELL_KNOWN_PATH.split('/').filter((part) => part.length > 0)
    );
    if (!existsSync(manifestPath)) {
      throw missingFileError(`${manifestPath} not found`);
    }
  }
  const raw = JSON.parse(readFileSync(manifestPath, 'utf8')) as unknown;
  return AgoraDiscoveryManifestSchema.parse(raw);
}

async function runAgoraDiscover(target: string): Promise<number> {
  try {
    const manifest = await loadAgoraManifestSource(target);
    console.log(JSON.stringify(manifest, null, 2));
    return 0;
  } catch (err) {
    console.error(`agora discover: ${errorMessage(err)}`);
    return (err as { missingFile?: boolean }).missingFile === true ? 2 : 1;
  }
}

function loadAgoraPrivateKey(keyFile: string): string {
  const resolved = resolve(keyFile);
  if (!existsSync(resolved)) {
    throw missingFileError(`${keyFile} not found`);
  }
  const text = readFileSync(resolved, 'utf8').trim();
  if (text.startsWith('-----BEGIN')) return text;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw new Error(`key file ${keyFile} must be a PEM private key or JSON with privateKeyPem`);
  }
  if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const privateKeyPem = (parsed as Record<string, unknown>)['privateKeyPem'];
    if (typeof privateKeyPem === 'string' && privateKeyPem.trim().length > 0) {
      return privateKeyPem;
    }
  }
  throw new Error(`key file ${keyFile} must contain privateKeyPem`);
}

async function runAgoraPropose(opts: {
  endpoint: string;
  keyFile: string;
  intent: ProposalIntentValue;
  recordKind: string;
  recordId: string;
  source: string;
  reason: string;
  agentClient?: string;
  actor?: 'human' | 'agent';
  evidence?: string;
  locator?: string;
  difficulty?: number;
  manifest?: string;
  dryRun: boolean;
}): Promise<number> {
  let manifest: AgoraDiscoveryManifest;
  if (opts.manifest !== undefined) {
    try {
      manifest = await loadAgoraManifestSource(opts.manifest);
    } catch (err) {
      console.error(`agora propose: ${errorMessage(err)}`);
      return (err as { missingFile?: boolean }).missingFile === true ? 2 : 1;
    }
  } else if (/^https?:\/\//i.test(opts.endpoint)) {
    try {
      manifest = await discoverAgoraManifest(opts.endpoint);
    } catch (err) {
      console.error(`agora propose: ${errorMessage(err)}`);
      return 1;
    }
  } else {
    const endpointPath = resolve(opts.endpoint);
    let manifestPath: string;
    if (isExistingDirectory(endpointPath)) {
      manifestPath = join(
        endpointPath,
        ...AGORA_WELL_KNOWN_PATH.split('/').filter((part) => part.length > 0)
      );
      if (!existsSync(manifestPath)) {
        console.error(
          `agora propose: ${manifestPath} not found (pass --manifest or build a site with agora enabled)`
        );
        return 2;
      }
    } else if (existsSync(endpointPath)) {
      manifestPath = endpointPath;
    } else {
      console.error(
        `agora propose: ${opts.endpoint} is not an http(s) URL, local directory, or manifest file`
      );
      return 2;
    }
    try {
      manifest = AgoraDiscoveryManifestSchema.parse(
        JSON.parse(readFileSync(manifestPath, 'utf8')) as unknown
      );
    } catch (err) {
      console.error(`agora propose: ${errorMessage(err)}`);
      return 1;
    }
  }

  if (!opts.dryRun && !/^https?:\/\//i.test(opts.endpoint)) {
    console.error(
      'agora propose: endpoint must be an http(s) URL; pass an HTTP endpoint URL or --dry-run for a local directory'
    );
    return 2;
  }

  let privateKeyPem: string;
  try {
    privateKeyPem = loadAgoraPrivateKey(opts.keyFile);
  } catch (err) {
    console.error(`agora propose: ${errorMessage(err)}`);
    return (err as { missingFile?: boolean }).missingFile === true ? 2 : 1;
  }

  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const proposalId = `prop-${now}-${randomBytes(4).toString('hex')}`;
  const nonce = randomBytes(16).toString('hex');
  const difficultyBits = opts.difficulty ?? manifest.pow.difficultyBits;

  let signed;
  try {
    signed = signAgentSubmission({
      privateKeyPem,
      difficultyBits,
      nowMs: now,
      payload: {
        deploymentId: manifest.deploymentId,
        proposal: {
          id: proposalId,
          target: { kind: opts.recordKind, id: opts.recordId },
          intent: opts.intent,
          changes: [],
          sources: [opts.source],
          reason: opts.reason,
          createdAt: nowIso,
          ...(opts.locator !== undefined ? { locator: opts.locator } : {}),
          actor: opts.actor ?? 'agent',
          ...(opts.agentClient !== undefined ? { agent_client: opts.agentClient } : {}),
          ...(opts.evidence !== undefined ? { evidencePassage: opts.evidence } : {})
        },
        nonce,
        timestamp: nowIso
      }
    });
  } catch (err) {
    console.error(`agora propose: ${errorMessage(err)}`);
    return 1;
  }

  if (opts.dryRun) {
    console.log(JSON.stringify(signed, null, 2));
    return 0;
  }

  try {
    const receipt = await submitAgoraProposalToEndpoint(opts.endpoint, signed);
    console.log(JSON.stringify(receipt, null, 2));
    return receipt['ok'] === true ? 0 : 1;
  } catch (err) {
    console.error(`agora propose: ${errorMessage(err)}`);
    return 1;
  }
}

async function runPerturbGenerate(
  dir: string,
  opts: {
    captures: string;
    count: number;
    seed?: number | string;
    controls?: number;
    out: string;
  }
): Promise<number> {
  try {
    assertOutsideDataDir(resolve(dir), resolve(opts.out));
  } catch (err) {
    console.error(`perturb: ${errorMessage(err)}`);
    return 2;
  }

  const loaded = await tryLoadDeployment(dir, 'perturb');
  if (!loaded) return 2;

  const capturesDir = resolve(opts.captures);
  if (!existsSync(capturesDir)) {
    console.error(`perturb: captures directory ${opts.captures} not found`);
    return 2;
  }

  const { engine, register, raw } = loaded;
  const checked = engine.check(raw, register);
  if (!checked.ok || !checked.resolved) {
    reportFindings('perturb', checked.findings);
    return 1;
  }

  const startedAt = Date.now();
  try {
    const { dataset } = assembleDataset(engine, checked.resolved);
    const meta = dataset.meta as { datasetHash: string };
    const basePairs = extractBasePairsFromDeployment({
      records: dataset as unknown as Readonly<Record<string, readonly unknown[]>>,
      capturesDir,
      slotDecomposer: (kind, record) => engine.slots(kind, record)
    });
    const suite = generatePerturbationSuite({
      basePairs,
      targetCount: opts.count,
      ...(opts.seed !== undefined ? { seed: opts.seed } : {}),
      ...(opts.controls !== undefined
        ? { includeControls: true, controlCount: opts.controls }
        : {}),
      datasetHash: meta.datasetHash
    });
    writePerturbationSuite(opts.out, suite);
    const elapsedMs = Date.now() - startedAt;
    console.log(
      `  ✓ perturb suite written to ${opts.out}: ${suite.mutationCount} mutation case(s), ${suite.controlCount} control case(s), suite ${suite.suiteHash} in ${elapsedMs}ms`
    );
    return 0;
  } catch (err) {
    console.error(`perturb: ${errorMessage(err)}`);
    return 1;
  }
}

interface ParsedPricingConfig {
  flat?: AdapterBenchmarkPricing;
  byAdapter: Partial<Record<PerturbBenchmarkAdapterName, AdapterBenchmarkPricing>>;
}

function parsePricingRecord(value: unknown, label: string): AdapterBenchmarkPricing {
  if (!isLooseRecord(value)) throw new Error(`${label} must be a JSON object`);
  const out: AdapterBenchmarkPricing = {};
  const input = value['inputPer1kTokensUsd'];
  if (input !== undefined) {
    if (typeof input !== 'number' || !Number.isFinite(input) || input < 0) {
      throw new Error(`${label}.inputPer1kTokensUsd must be a finite non-negative number`);
    }
    out.inputPer1kTokensUsd = input;
  }
  const output = value['outputPer1kTokensUsd'];
  if (output !== undefined) {
    if (typeof output !== 'number' || !Number.isFinite(output) || output < 0) {
      throw new Error(`${label}.outputPer1kTokensUsd must be a finite non-negative number`);
    }
    out.outputPer1kTokensUsd = output;
  }
  const per1kSlots = value['per1kSlotsUsd'];
  if (per1kSlots !== undefined) {
    if (typeof per1kSlots !== 'number' || !Number.isFinite(per1kSlots) || per1kSlots < 0) {
      throw new Error(`${label}.per1kSlotsUsd must be a finite non-negative number`);
    }
    out.per1kSlotsUsd = per1kSlots;
  }
  const outputTokens = value['outputTokensPerSlot'];
  if (outputTokens !== undefined) {
    if (typeof outputTokens !== 'number' || !Number.isFinite(outputTokens) || outputTokens < 0) {
      throw new Error(`${label}.outputTokensPerSlot must be a finite non-negative number`);
    }
    out.outputTokensPerSlot = outputTokens;
  }
  return out;
}

function parsePricingConfig(value: unknown): ParsedPricingConfig {
  if (!isLooseRecord(value)) throw new Error('pricing file must hold a JSON object');
  const pricingKeys = [
    'inputPer1kTokensUsd',
    'outputPer1kTokensUsd',
    'per1kSlotsUsd',
    'outputTokensPerSlot'
  ];
  if (Object.keys(value).some((key) => pricingKeys.includes(key))) {
    return { flat: parsePricingRecord(value, 'pricing'), byAdapter: {} };
  }
  const byAdapter: Partial<Record<PerturbBenchmarkAdapterName, AdapterBenchmarkPricing>> = {};
  const known: readonly PerturbBenchmarkAdapterName[] = ['mock', 'gemini', 'jev', 'local'];
  for (const name of known) {
    const rawPricing = value[name];
    if (rawPricing === undefined) continue;
    byAdapter[name] = parsePricingRecord(rawPricing, `pricing.${name}`);
  }
  return { byAdapter };
}

function createPerturbBenchmarkAdapter(name: PerturbBenchmarkAdapterName): DecisionAdapter {
  if (name === 'mock') return createMockDecisionAdapter();
  if (name === 'gemini') return createGeminiDecisionAdapter();
  if (name === 'jev') return createJevDecisionAdapter();
  return createLocalDecisionAdapter();
}

async function runPerturbRun(opts: {
  suite: string;
  adapters: readonly PerturbBenchmarkAdapterName[];
  concurrency?: number;
  pricingFile?: string;
  dryRun: boolean;
  outFile?: string;
  markdownFile?: string;
}): Promise<number> {
  const suitePath = resolve(opts.suite);
  if (!existsSync(suitePath)) {
    console.error(`perturb: suite file ${opts.suite} not found`);
    return 2;
  }
  let suite;
  try {
    suite = readPerturbationSuite(suitePath);
  } catch (err) {
    console.error(`perturb: ${errorMessage(err)}`);
    return 1;
  }

  let pricingConfig: ParsedPricingConfig | undefined;
  if (opts.pricingFile !== undefined) {
    const pricingPath = resolve(opts.pricingFile);
    if (!existsSync(pricingPath)) {
      console.error(`perturb: pricing file ${opts.pricingFile} not found`);
      return 2;
    }
    try {
      const parsed: unknown = JSON.parse(readFileSync(pricingPath, 'utf8'));
      pricingConfig = parsePricingConfig(parsed);
    } catch (err) {
      console.error(`perturb: cannot read pricing ${opts.pricingFile}: ${errorMessage(err)}`);
      return 2;
    }
  }

  const adapterEntries: BenchmarkAdapterEntry[] = [];
  for (const name of opts.adapters) {
    const adapter = createPerturbBenchmarkAdapter(name);
    let pricing: AdapterBenchmarkPricing | undefined;
    if (pricingConfig !== undefined) {
      pricing =
        pricingConfig.flat !== undefined
          ? pricingConfig.flat
          : pricingConfig.byAdapter[name];
    }
    adapterEntries.push({ adapter, ...(pricing !== undefined ? { pricing } : {}) });
  }

  let report;
  try {
    report = await runPerturbationBenchmark({
      suite,
      adapters: adapterEntries,
      ...(opts.concurrency !== undefined ? { concurrency: opts.concurrency } : {}),
      ...(opts.dryRun ? { dryRun: true } : {})
    });
  } catch (err) {
    console.error(`perturb: ${errorMessage(err)}`);
    return 1;
  }

  try {
    if (opts.outFile !== undefined) {
      const outPath = resolve(opts.outFile);
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, formatPerturbationReportJson(report), 'utf8');
    }
    if (opts.markdownFile !== undefined) {
      const markdownPath = resolve(opts.markdownFile);
      mkdirSync(dirname(markdownPath), { recursive: true });
      writeFileSync(markdownPath, formatPerturbationReportMarkdown(report), 'utf8');
    }
  } catch (err) {
    console.error(`perturb: ${errorMessage(err)}`);
    return 1;
  }

  if (opts.outFile === undefined && opts.markdownFile === undefined) {
    process.stdout.write(formatPerturbationReportMarkdown(report));
  } else {
    console.log(
      `  ✓ perturb run (${report.dryRun ? 'dry-run' : 'live'}): ${report.adapters.length} adapter(s), ${report.totalCases} case(s), suite ${report.suiteHash}`
    );
  }

  if (report.dryRun) return 0;
  const failed = report.adapters.some((result) => result.disqualified || !result.passedBars);
  return failed ? 1 : 0;
}

async function main(): Promise<number> {
  const parsed = parseArgs(process.argv.slice(2));
  if (!parsed) {
    console.error(USAGE);
    return 2;
  }

  switch (parsed.command) {
    case 'check':
      return runCheck(parsed.dir);
    case 'build':
      return runBuild(parsed.dir, parsed.outDir);
    case 'site':
      return runSite(parsed.dir, parsed.outDir);
    case 'serve':
      return runServe(parsed.dir, {
        port: parsed.port,
        desk: parsed.desk,
        calibrate: parsed.calibrate,
        ...(parsed.outDir !== undefined ? { outDir: parsed.outDir } : {}),
        ...(parsed.calDir !== undefined ? { calDir: parsed.calDir } : {})
      });
    case 'calibrate':
      if (parsed.subcommand === 'prepare') {
        return runCalibratePrepare(parsed.dir, {
          alignments: parsed.alignments,
          sample: parsed.sample,
          ...(parsed.outDir !== undefined ? { outDir: parsed.outDir } : {}),
          ...(parsed.seed !== undefined ? { seed: parsed.seed } : {})
        });
      }
      if (parsed.subcommand === 'fit') {
        return runCalibrateFit(parsed.dir, {
          ...(parsed.calDir !== undefined ? { calDir: parsed.calDir } : {}),
          ...(parsed.preset !== undefined ? { preset: parsed.preset } : {})
        });
      }
      return runCalibrateCheck(parsed.dir, {
        alignments: parsed.alignments,
        ...(parsed.calDir !== undefined ? { calDir: parsed.calDir } : {})
      });
    case 'init':
      return runInit(parsed.dir, {
        force: parsed.force,
        ...(parsed.template !== undefined ? { template: parsed.template } : {}),
        ...(parsed.name !== undefined ? { name: parsed.name } : {})
      });
    case 'diff':
      return runDiff(parsed.before, parsed.after);
    case 'slots':
      return runSlots(parsed.dir, { kind: parsed.kind, id: parsed.id, format: parsed.format });
    case 'precheck':
      return runPrecheck(parsed.dir, {
        ...(parsed.outFile !== undefined ? { outFile: parsed.outFile } : {}),
        ...(parsed.limit !== undefined ? { limit: parsed.limit } : {}),
        ...(parsed.ids !== undefined ? { ids: parsed.ids } : {})
      });
    case 'capture':
      return runCapture(parsed.dir, {
        ocrEn: parsed.ocrEn,
        tables: parsed.tables,
        visionFallback: parsed.visionFallback,
        noWayback: parsed.noWayback,
        ...(parsed.ocrLang !== undefined ? { ocrLang: parsed.ocrLang } : {}),
        ...(parsed.outDir !== undefined ? { outDir: parsed.outDir } : {}),
        ...(parsed.limit !== undefined ? { limit: parsed.limit } : {}),
        ...(parsed.ids !== undefined ? { ids: parsed.ids } : {})
      });
    case 'release-tree':
      return runReleaseTree(parsed.dir, {
        force: parsed.force,
        ...(parsed.outDir !== undefined ? { outDir: parsed.outDir } : {}),
        ...(parsed.release !== undefined ? { release: parsed.release } : {}),
        ...(parsed.kinds !== undefined ? { kinds: parsed.kinds } : {}),
        ...(parsed.datasetFile !== undefined ? { datasetFile: parsed.datasetFile } : {}),
        ...(parsed.baseUrl !== undefined ? { baseUrl: parsed.baseUrl } : {}),
        ...(parsed.previousTree !== undefined ? { previousTree: parsed.previousTree } : {}),
        noPrevious: parsed.noPrevious
      });
    case 'release-verify':
      return runReleaseVerify(parsed.dir);
    case 'align':
      return runAlign(parsed.dir, {
        run: parsed.run,
        captures: parsed.captures,
        dryRun: parsed.dryRun,
        ...(parsed.outFile !== undefined ? { outFile: parsed.outFile } : {}),
        ...(parsed.adapters !== undefined ? { adapters: parsed.adapters } : {}),
        ...(parsed.policyFile !== undefined ? { policyFile: parsed.policyFile } : {}),
        ...(parsed.limit !== undefined ? { limit: parsed.limit } : {}),
        ...(parsed.ids !== undefined ? { ids: parsed.ids } : {})
      });
    case 'agora':
      if (parsed.subcommand === 'discover') return runAgoraDiscover(parsed.target);
      return runAgoraPropose({
        endpoint: parsed.endpoint,
        keyFile: parsed.keyFile,
        intent: parsed.intent,
        recordKind: parsed.recordKind,
        recordId: parsed.recordId,
        source: parsed.source,
        reason: parsed.reason,
        dryRun: parsed.dryRun,
        ...(parsed.agentClient !== undefined ? { agentClient: parsed.agentClient } : {}),
        ...(parsed.actor !== undefined ? { actor: parsed.actor } : {}),
        ...(parsed.evidence !== undefined ? { evidence: parsed.evidence } : {}),
        ...(parsed.locator !== undefined ? { locator: parsed.locator } : {}),
        ...(parsed.difficulty !== undefined ? { difficulty: parsed.difficulty } : {}),
        ...(parsed.manifest !== undefined ? { manifest: parsed.manifest } : {})
      });
    case 'perturb':
      if (parsed.subcommand === 'generate') {
        return runPerturbGenerate(parsed.dir, {
          captures: parsed.captures,
          count: parsed.count,
          ...(parsed.seed !== undefined ? { seed: parsed.seed } : {}),
          ...(parsed.controls !== undefined ? { controls: parsed.controls } : {}),
          out: parsed.out
        });
      }
      return runPerturbRun({
        suite: parsed.suite,
        adapters: parsed.adapters,
        ...(parsed.concurrency !== undefined ? { concurrency: parsed.concurrency } : {}),
        ...(parsed.pricingFile !== undefined ? { pricingFile: parsed.pricingFile } : {}),
        dryRun: parsed.dryRun,
        ...(parsed.outFile !== undefined ? { outFile: parsed.outFile } : {}),
        ...(parsed.markdownFile !== undefined ? { markdownFile: parsed.markdownFile } : {})
      });
    case 'schema':
      return runSchema(parsed.dir, {
        format: parsed.format,
        ...(parsed.out !== undefined ? { out: parsed.out } : {}),
        ...(parsed.name !== undefined ? { name: parsed.name } : {})
      });
    case 'export':
      return runExport(parsed.dir, {
        format: parsed.format,
        ...(parsed.kind !== undefined ? { kind: parsed.kind } : {}),
        ...(parsed.out !== undefined ? { out: parsed.out } : {})
      });
    case 'import':
      return runImport(parsed.dir, {
        format: parsed.format,
        inPath: parsed.inPath,
        ...(parsed.kind !== undefined ? { kind: parsed.kind } : {}),
        ...(parsed.out !== undefined ? { out: parsed.out } : {}),
        ...(parsed.sourceId !== undefined ? { sourceId: parsed.sourceId } : {})
      });
    case 'mcp':
      return runMcp(parsed.dir);
  }
}

async function runSchema(
  dir: string,
  opts: { format: 'json-schema' | 'ontology' | 'shacl'; out?: string; name?: string }
): Promise<number> {
  const loaded = await tryLoadDeployment(dir, 'schema');
  if (!loaded) return 2;

  if (opts.format === 'ontology' || opts.format === 'shacl') {
    const payload =
      opts.format === 'ontology' ? exportOntology(loaded.engine) : exportShacl(loaded.engine);
    const output = JSON.stringify(payload, null, 2) + '\n';
    if (opts.out !== undefined) {
      const target = resolve(opts.out);
      const filePath = isExistingDirectory(target)
        ? join(target, opts.format === 'ontology' ? 'ontology.json' : 'shacl.json')
        : target;
      mkdirSync(dirname(filePath), { recursive: true });
      writeFileSync(filePath, output, 'utf8');
      console.log(`  ✓ wrote ${opts.format} contract to ${filePath}`);
    } else {
      process.stdout.write(output);
    }
    return 0;
  }

  const outDir = opts.out ?? join(dir, 'schemas');
  const result = writeDeploymentSchemas(
    loaded.engine,
    outDir,
    opts.name !== undefined ? { deploymentName: opts.name } : undefined
  );
  console.log(`  ✓ wrote ${result.kindCount} JSON Schemas (+ index.json) to ${result.outDir}`);
  return 0;
}

async function runExport(
  dir: string,
  opts: { format: 'ftm' | 'jsonld' | 'csv' | 'tsv' | 'markdown' | 'csl' | 'bibtex'; kind?: string; out?: string }
): Promise<number> {
  const loaded = await tryLoadDeployment(dir, 'export');
  if (!loaded) return 2;
  if ((opts.format === 'csv' || opts.format === 'tsv') && !opts.kind) {
    console.error('export: --kind <kind> is required for csv and tsv formats');
    return 2;
  }
  if (opts.kind && !loaded.engine.kinds.has(opts.kind)) {
    console.error(`export: unknown kind "${opts.kind}"`);
    return 2;
  }
  const parsed = loaded.engine.parse(loaded.raw, loaded.register);
  const parseErrors = parsed.findings.filter((f) => f.severity === 'error');
  if (parseErrors.length > 0) {
    reportFindings('export', parseErrors);
    return 1;
  }
  const resolved = loaded.engine.resolve(parsed.records, loaded.register);
  const deploymentName = loaded.engine.deployment.name;

  if (opts.format === 'markdown') {
    const outDir = resolve(opts.out ?? join(loaded.dir, 'dist-markdown'));
    const notes = exportMarkdownVault(resolved);
    for (const note of notes) {
      const target = resolve(join(outDir, note.path));
      if (!isPathInside(target, outDir)) {
        console.error(`export: refusing to write markdown note outside ${outDir}: ${note.path}`);
        return 2;
      }
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, note.content, 'utf8');
    }
    console.log(`  ✓ exported ${notes.length} Markdown notes to ${outDir}`);
    return 0;
  }

  let output: string;
  if (opts.format === 'ftm') {
    output = exportFollowTheMoney(resolved, { datasetName: deploymentName });
  } else if (opts.format === 'jsonld') {
    output = JSON.stringify(exportJsonLd(resolved, { datasetName: deploymentName }), null, 2) + '\n';
  } else if (opts.format === 'csv' || opts.format === 'tsv') {
    const records = (resolved.records[opts.kind!] ?? []) as readonly Record<string, unknown>[];
    output = exportKindCsv(records, { delimiter: opts.format === 'tsv' ? '\t' : ',' });
  } else if (opts.format === 'csl') {
    const sources = (resolved.records.source ?? []) as readonly Record<string, unknown>[];
    output = JSON.stringify(exportCslJson(sources), null, 2) + '\n';
  } else {
    const sources = (resolved.records.source ?? []) as readonly Record<string, unknown>[];
    output = exportBibtex(sources);
  }

  if (opts.out) {
    const target = resolve(opts.out);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, output, 'utf8');
    console.log(`  ✓ exported ${opts.format} to ${target}`);
  } else {
    process.stdout.write(output);
  }
  return 0;
}

function normalizePathForCompare(p: string): string {
  const normalized = p.replace(/\\/g, '/');
  return process.platform === 'win32' || process.platform === 'darwin' ? normalized.toLowerCase() : normalized;
}

function isPathInside(child: string, parent: string): boolean {
  const c = normalizePathForCompare(child);
  const p = normalizePathForCompare(parent).replace(/\/+$/, '');
  return c === p || c.startsWith(`${p}/`);
}

function resolveExistingAncestorRealpath(targetPath: string): string {
  let cursor = resolve(targetPath);
  const suffix: string[] = [];
  for (;;) {
    try {
      const real = realpathSync(cursor);
      return suffix.length > 0 ? join(real, ...suffix.reverse()) : real;
    } catch {
      const parent = dirname(cursor);
      if (parent === cursor) return resolve(targetPath);
      suffix.push(cursor.slice(parent.length).replace(/^[/\\]+/, ''));
      cursor = parent;
    }
  }
}

function hasSymlinkAtPath(targetPath: string): boolean {
  try {
    return lstatSync(targetPath).isSymbolicLink();
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return false;
    throw err;
  }
}

async function runImport(
  dir: string,
  opts: {
    format: 'ftm' | 'csv' | 'tsv' | 'markdown' | 'csl';
    inPath: string;
    kind?: string;
    out?: string;
    sourceId?: string;
  }
): Promise<number> {
  const loaded = await tryLoadDeployment(dir, 'import');
  if (!loaded) return 2;
  if (opts.kind && !loaded.engine.kinds.has(opts.kind)) {
    console.error(`import: unknown kind "${opts.kind}"`);
    return 2;
  }
  const srcPath = resolve(opts.inPath);
  if (!existsSync(srcPath)) {
    console.error(`import: input file not found: ${srcPath}`);
    return 2;
  }
  const outPath = resolve(opts.out ?? join(loaded.dir, 'data', 'contrib', `import-${opts.format}.yaml`));
  if (hasSymlinkAtPath(outPath)) {
    console.error(`import: refusing to write through a symbolic link: ${outPath}`);
    return 2;
  }
  const dataDir = resolve(loaded.dir, 'data');
  const contribDir = resolve(dataDir, 'contrib');
  if (hasSymlinkAtPath(contribDir)) {
    console.error(`import: refusing to write through symlinked data/contrib/: ${contribDir}`);
    return 2;
  }
  const realDataDir = existsSync(dataDir) ? realpathSync(dataDir) : dataDir;
  const realContribDir = existsSync(contribDir) ? realpathSync(contribDir) : join(realDataDir, 'contrib');
  const realOutPath = resolveExistingAncestorRealpath(outPath);
  if (isPathInside(realOutPath, realDataDir) && !isPathInside(realOutPath, realContribDir)) {
    console.error(
      `import: refusing to write directly into canonical data/: ${outPath} (write to data/contrib/ or outside data/)`
    );
    return 2;
  }

  const text = readFileSync(srcPath, 'utf8');
  let payload: Record<string, unknown[]>;
  if (opts.format === 'ftm') {
    const dep = loaded.engine.deployment;
    const layers = dep.vocabulary?.layers;
    const instTypes = dep.vocabulary?.institutionTypes;
    const contractKinds = dep.taxonomies?.contractKinds;
    const companyStatuses = dep.taxonomies?.companyStatuses;
    payload = importFollowTheMoney(text, {
      ...(opts.sourceId ? { defaultSourceId: opts.sourceId } : {}),
      defaults: {
        ...(layers && layers.length > 0 ? { layer: layers[0] } : {}),
        ...(instTypes && instTypes.length > 0 ? { publicBodyType: instTypes[0], organizationType: instTypes[instTypes.length - 1] } : {}),
        ...(companyStatuses && companyStatuses.length > 0 ? { companyStatus: companyStatuses[0] } : {}),
        ...(contractKinds && contractKinds.length > 0 ? { contractKind: contractKinds[0] } : {}),
        ...(dep.sourceLanguages.length > 0 ? { sourceLang: dep.defaultSourceLanguage ?? dep.sourceLanguages[0] } : {})
      }
    });
  } else if (opts.format === 'csv' || opts.format === 'tsv') {
    if (!opts.kind) {
      console.error('import: --kind <kind> is required for csv and tsv formats');
      return 2;
    }
    payload = {
      [opts.kind]: importCsvCandidates(text, {
        kind: opts.kind,
        delimiter: opts.format === 'tsv' ? '\t' : ',',
        ...(opts.sourceId ? { defaultSourceId: opts.sourceId } : {})
      })
    };
  } else if (opts.format === 'markdown') {
    const inferred = inferMarkdownKind(text);
    const note = importMarkdownNote(text, opts.kind ? { kind: opts.kind } : undefined);
    const kind =
      opts.kind ??
      (inferred && loaded.engine.kinds.has(inferred)
        ? inferred
        : typeof note.kind === 'string' && loaded.engine.kinds.has(note.kind)
          ? note.kind
          : undefined);
    if (!kind) {
      console.error('import: --kind <kind> is required for markdown when the note does not declare a known kind');
      return 2;
    }
    payload = { [kind]: [note] };
  } else {
    const parsed = JSON.parse(text) as Record<string, unknown>[];
    if (!Array.isArray(parsed)) {
      console.error('import: csl input must be a JSON array');
      return 2;
    }
    payload = { source: importCslJson(parsed) };
  }

  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, stringifyYaml(payload), 'utf8');
  console.log(`  ✓ imported ${opts.format} candidates to ${outPath}`);
  return 0;
}

async function runMcp(dir: string): Promise<number> {
  await runMcpStdio(resolve(dir));
  return 0;
}

main()
  .then((code) => {
    process.exit(code);
  })
  .catch((err: unknown) => {
    console.error(errorMessage(err));
    process.exit(2);
  });
