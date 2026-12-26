/**
 * ops/loader.ts: load one deployment directory into an engine and its raw data.
 *
 * A deployment directory holds a `deployment.ts` that default-exports a
 * Deployment, a `data/` folder with one YAML list per registered kind, and
 * optionally `data/source-exceptions.yaml`. This module is the generic half
 * of what the CLI does inline: resolve the directory, import the deployment
 * module, build the engine, read the exception register, and read the raw
 * YAML for every kind the engine knows. A missing data file is zero records
 * for that kind, not a failure; a missing `deployment.ts` is a clear error.
 * A data file that parses to anything other than a list (or an empty file)
 * is also a clear error naming the file: silently treating it as zero
 * records would lose records to a formatting accident.
 */

import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parse as parseYaml } from 'yaml';
import { createEngine, type Deployment, type Engine } from '../engine.ts';
import { rustLoadYamlFile, rustLoadYamlFilesJson } from '../kernel/bridge.ts';
import type { ExceptionRegister } from '../kernel/exceptions.ts';

export interface LoadedDeployment {
  dir: string;
  deploymentPath: string;
  engine: Engine;
  raw: Record<string, unknown[]>;
  register?: ExceptionRegister;
}

function parseYamlFile(path: string): unknown {
  const rust = rustLoadYamlFile(path);
  if (rust !== null && rust.ok) return rust.value;
  return parseYaml(readFileSync(path, 'utf8'));
}

function describeYamlShape(parsed: unknown): string {
  if (parsed !== null && typeof parsed === 'object') return 'a mapping';
  return `a scalar (${typeof parsed})`;
}

/**
 * The records a YAML data file holds: its top-level list, or nothing for an
 * explicitly empty file. Anything else is a wrongly shaped file and throws
 * naming the file, so a formatting accident cannot silently drop records.
 */
function yamlListRows(path: string, parsed: unknown, what: string, caller = 'loadDeployment'): unknown[] {
  if (Array.isArray(parsed)) return parsed as unknown[];
  if (parsed === null || parsed === undefined) return [];
  throw new Error(
    `${caller}: ${path} must contain a YAML list of ${what}, got ${describeYamlShape(parsed)}`
  );
}

interface RegisterEntry {
  rule: string;
  kind: string;
  id: string;
  deadline: string;
  reason: string;
  implied?: string;
  authored?: string;
}

/**
 * One register row, validated before it reaches the maps: a null or scalar
 * row is a formatting accident and fails with a named error here, never a
 * raw TypeError or a silently keyed `undefined:undefined` entry.
 */
function validateRegisterEntry(row: unknown, index: number, path: string): RegisterEntry {
  const fail = (detail: string): never => {
    throw new Error(
      `readExceptionRegister: ${path} entry ${index} must be a mapping with string fields rule, kind, id, deadline, reason (${detail})`
    );
  };
  if (typeof row !== 'object' || row === null || Array.isArray(row)) {
    fail(row === null ? 'got null' : `got ${Array.isArray(row) ? 'a list' : typeof row}`);
  }
  const entry = row as Record<string, unknown>;
  for (const field of ['rule', 'kind', 'id', 'deadline', 'reason'] as const) {
    if (typeof entry[field] !== 'string' || (entry[field] as string).length === 0) {
      fail(`field "${field}" is missing or not a non-empty string`);
    }
  }
  for (const field of ['implied', 'authored'] as const) {
    if (entry[field] !== undefined && typeof entry[field] !== 'string') {
      fail(`field "${field}" must be a string when present`);
    }
  }
  return entry as unknown as RegisterEntry;
}

/**
 * The dated escape register, when the deployment ships one.
 *
 * Mirrors the CLI's register reader: a `basis-override` entry with both an
 * implied and an authored basis becomes a basis override keyed by the pair,
 * and every other entry becomes a source exception keyed by kind and id. The
 * basis override keeps the deadline as both `source` and `expires`, so a
 * caller converting the register can enforce the deadline there too.
 */
export function readExceptionRegister(dir: string): ExceptionRegister | undefined {
  const path = join(dir, 'data', 'source-exceptions.yaml');
  if (!existsSync(path)) return undefined;
  const parsed: unknown = parseYamlFile(path);
  const rows = yamlListRows(path, parsed, 'source exceptions', 'readExceptionRegister');
  const entries = rows.map((row, i) => validateRegisterEntry(row, i, path));
  const sourceExceptions = new Map<string, { rule: string; expires: string; reason: string }>();
  const basisOverrides = new Map<string, { reason: string; source: string; expires: string }>();
  for (const entry of entries) {
    if (entry.rule === 'basis-override' && entry.implied && entry.authored) {
      basisOverrides.set(`${entry.kind}:${entry.id}:${entry.implied}>${entry.authored}`, {
        reason: entry.reason,
        source: entry.deadline,
        expires: entry.deadline
      });
    } else {
      sourceExceptions.set(`${entry.kind}:${entry.id}`, {
        rule: entry.rule,
        expires: entry.deadline,
        reason: entry.reason
      });
    }
  }
  return { sourceExceptions, basisOverrides };
}

const DEPLOYMENT_CANDIDATES = [
  'deployment.ts',
  'deployment.mjs',
  'deployment.js',
  'deployment.json',
  'deployment.yaml',
  'deployment.yml'
] as const;

/** Load the deployment module (or JSON/YAML manifest), exception register, and raw YAML data for one directory. */
export async function loadDeployment(dir: string): Promise<LoadedDeployment> {
  const resolvedDir = resolve(dir);
  const deploymentPath = DEPLOYMENT_CANDIDATES
    .map((name) => join(resolvedDir, name))
    .find((candidate) => existsSync(candidate));
  if (!deploymentPath) {
    throw new Error(
      `loadDeployment: no deployment file found in ${resolvedDir} (checked ${DEPLOYMENT_CANDIDATES.join(', ')})`
    );
  }
  let deployment: Deployment;
  if (deploymentPath.endsWith('.json')) {
    deployment = JSON.parse(readFileSync(deploymentPath, 'utf8')) as Deployment;
  } else if (deploymentPath.endsWith('.yaml') || deploymentPath.endsWith('.yml')) {
    deployment = parseYamlFile(deploymentPath) as Deployment;
  } else {
    let loaded: { default?: Deployment; deployment?: Deployment };
    try {
      loaded = (await import(pathToFileURL(deploymentPath).href)) as {
        default?: Deployment;
        deployment?: Deployment;
      };
    } catch (nativeErr) {
      if (!deploymentPath.endsWith('.ts')) throw nativeErr;
      // Node 20 has no native TypeScript stripping: register tsx's ESM hook so
      // file:// imports inside temp-dir deployments resolve identically to tsx.
      const tsxApi = (await import('tsx/esm/api')) as {
        register: () => () => void;
      };
      const unregister = tsxApi.register();
      try {
        loaded = (await import(pathToFileURL(deploymentPath).href)) as {
          default?: Deployment;
          deployment?: Deployment;
        };
      } finally {
        unregister();
      }
    }
    // Unwrap tsx CJS double-wrapping ({ default: { default: Deployment } } or
    // { default: { deployment: Deployment } }) for temp/standalone .ts dirs
    // without a package.json "type": "module".
    const mod = loaded as Record<string, unknown>;
    const rawDefault = mod.default as Record<string, unknown> | undefined;
    const candidate =
      mod.deployment ??
      (rawDefault && typeof rawDefault === 'object' && !('time' in rawDefault)
        ? (rawDefault.default ?? rawDefault.deployment ?? rawDefault)
        : rawDefault);
    deployment = candidate as Deployment;
  }
  if (!deployment || typeof deployment !== 'object') {
    throw new Error(`loadDeployment: ${deploymentPath} did not export a Deployment object`);
  }
  const engine = createEngine(deployment);

  const register = readExceptionRegister(resolvedDir);
  const existing: Array<{ kind: string; path: string }> = [];
  for (const def of engine.kinds.values()) {
    const path = join(resolvedDir, 'data', def.file);
    if (existsSync(path)) existing.push({ kind: def.kind, path });
  }
  const batchJson =
    existing.length > 1 ? rustLoadYamlFilesJson(existing.map((entry) => entry.path)) : null;
  const raw: Record<string, unknown[]> = {};
  if (batchJson !== null) {
    for (let i = 0; i < existing.length; i++) {
      const { kind, path } = existing[i]!;
      const parsed: unknown = JSON.parse(batchJson[i]!);
      raw[kind] = yamlListRows(path, parsed, `${kind} records`);
    }
  } else {
    for (const { kind, path } of existing) {
      const parsed: unknown = parseYamlFile(path);
      raw[kind] = yamlListRows(path, parsed, `${kind} records`);
    }
  }

  return {
    dir: resolvedDir,
    deploymentPath,
    engine,
    raw,
    ...(register !== undefined ? { register } : {})
  };
}
