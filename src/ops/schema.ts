/**
 * ops/schema.ts: universal Draft 2020-12 JSON Schemas for a deployment.
 *
 * Every record kind the engine registers gets a JSON Schema for one record
 * and for the YAML list file that holds it. The schemas come from the same
 * Zod schemas parse() uses, converted by Zod's own draft 2020-12 generator,
 * so a deployment with extraKinds needs no schema code of its own. The
 * written directory carries an index manifest and vscodeYamlSchemas ready
 * for an editor's "yaml.schemas" settings.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import type { Engine } from '../engine.ts';

/** The Draft 2020-12 dialect URI every generated schema declares. */
export const SCHEMA_DRAFT = 'https://json-schema.org/draft/2020-12/schema' as const;

/** One record kind's schemas: the file it lives in and both JSON Schemas. */
export interface DeploymentKindSchema {
  /** The YAML file name under the deployment's data directory. */
  file: string;
  /** JSON Schema for one record of this kind, envelope included. */
  recordSchema: Record<string, unknown>;
  /** JSON Schema for the whole YAML list file of this kind. */
  fileSchema: Record<string, unknown>;
}

/** Every kind's schemas for one deployment, plus editor wiring. */
export interface DeploymentSchemaBundle {
  schemaDraft: typeof SCHEMA_DRAFT;
  deployment: string;
  kinds: Record<string, DeploymentKindSchema>;
  vscodeYamlSchemas: Record<string, string>;
}

/** A deployment name folded into a URL-safe id segment. */
function slugify(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug.length > 0 ? slug : 'deployment';
}

/**
 * Build the JSON Schema bundle for every kind the engine knows, built-in and
 * deployment-specific. `unrepresentable: 'any'` keeps custom transforms,
 * refinements and dates from crashing generation; they become permissive
 * subschemas instead.
 */
export function generateDeploymentSchemas(
  engine: Engine,
  options?: { deploymentName?: string }
): DeploymentSchemaBundle {
  const deploymentName = options?.deploymentName ?? engine.deployment.name;
  const deploymentSlug = slugify(deploymentName);
  const kinds: Record<string, DeploymentKindSchema> = {};
  const vscodeYamlSchemas: Record<string, string> = {};

  for (const [kind, def] of engine.kinds) {
    const generated = z.toJSONSchema(engine.schemaOf(kind), { unrepresentable: 'any' }) as unknown as Record<
      string,
      unknown
    >;
    const recordSchema: Record<string, unknown> = { ...generated };
    // The record schema is embedded under items, where the file schema owns
    // the dialect declaration; keep only the schema body here.
    delete recordSchema.$schema;
    const fileSchema: Record<string, unknown> = {
      $schema: SCHEMA_DRAFT,
      $id: `deepepisteme.deployment/${deploymentSlug}/${kind}.schema.json`,
      title: `${deploymentName} ${kind} records`,
      description: `The data/${def.file} YAML list: one object per ${kind} record.`,
      type: 'array',
      items: recordSchema
    };
    kinds[kind] = { file: def.file, recordSchema, fileSchema };
    vscodeYamlSchemas[`./schemas/${kind}.schema.json`] = `data/${def.file}`;
  }

  return {
    schemaDraft: SCHEMA_DRAFT,
    deployment: deploymentName,
    kinds,
    vscodeYamlSchemas
  };
}

/**
 * Write every kind's file schema as `<kind>.schema.json` plus an `index.json`
 * manifest into `outDir`, creating the directory when missing.
 */
export function writeDeploymentSchemas(
  engine: Engine,
  outDir: string,
  options?: { deploymentName?: string }
): { outDir: string; files: string[]; kindCount: number } {
  const bundle = generateDeploymentSchemas(engine, options);
  const resolvedOut = resolve(outDir);
  mkdirSync(resolvedOut, { recursive: true });

  const files: string[] = [];
  const manifestKinds: Array<{ kind: string; file: string; schemaFile: string }> = [];

  for (const [kind, entry] of Object.entries(bundle.kinds)) {
    const schemaFile = `${kind}.schema.json`;
    const schemaPath = join(resolvedOut, schemaFile);
    writeFileSync(schemaPath, `${JSON.stringify(entry.fileSchema, null, 2)}\n`, 'utf8');
    files.push(schemaPath);
    manifestKinds.push({ kind, file: entry.file, schemaFile });
  }

  const manifest = {
    schemaDraft: bundle.schemaDraft,
    deployment: bundle.deployment,
    kinds: manifestKinds,
    vscodeYamlSchemas: bundle.vscodeYamlSchemas
  };
  const indexPath = join(resolvedOut, 'index.json');
  writeFileSync(indexPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  files.push(indexPath);

  return { outDir: resolvedOut, files, kindCount: manifestKinds.length };
}
