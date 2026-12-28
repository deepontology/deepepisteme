/**
 * test/schema.ts: the universal Draft 2020-12 schema generator.
 *
 * Every kind an engine knows, built-in and deployment-specific, must produce
 * a record schema and a list-file schema without crashing on transforms,
 * refinements or dates. The written directory must hold one schema file per
 * kind plus index.json with editor wiring, and clean up after itself.
 */

import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createEngine } from '../src/engine.ts';
import {
  generateDeploymentSchemas,
  SCHEMA_DRAFT,
  writeDeploymentSchemas
} from '../src/ops/schema.ts';
import { ruritania } from '../examples/ruritania/deployment.ts';
import { deployment as deepslop } from '../examples/deepslop/deployment.ts';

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

const deployments = [
  { label: 'ruritania', name: ruritania.name, engine: createEngine(ruritania) },
  { label: 'deepslop', name: deepslop.name, engine: createEngine(deepslop) }
];

// ---------------------------------------------------------------------------------------------
// Every kind produces a valid Draft 2020-12 array schema
// ---------------------------------------------------------------------------------------------

for (const { label, name, engine } of deployments) {
  const bundle = generateDeploymentSchemas(engine);
  const kindNames = [...engine.kinds.keys()];

  assert(`${label}: schemaDraft is Draft 2020-12`, bundle.schemaDraft === SCHEMA_DRAFT);
  assert(`${label}: bundle names the deployment`, bundle.deployment === name, bundle.deployment);
  assert(
    `${label}: bundle has one entry per engine kind`,
    Object.keys(bundle.kinds).length === engine.kinds.size &&
      kindNames.every((kind) => kind in bundle.kinds),
    `${Object.keys(bundle.kinds).length} vs ${engine.kinds.size}`
  );

  let allValid = true;
  for (const kind of kindNames) {
    const def = engine.kinds.get(kind)!;
    const entry = bundle.kinds[kind];
    const fileSchema = entry?.fileSchema;
    const recordSchema = entry?.recordSchema;
    const ok =
      entry !== undefined &&
      entry.file === def.file &&
      fileSchema !== undefined &&
      recordSchema !== undefined &&
      fileSchema.$schema === SCHEMA_DRAFT &&
      typeof fileSchema.$id === 'string' &&
      fileSchema.$id.length > 0 &&
      typeof fileSchema.title === 'string' &&
      fileSchema.title.length > 0 &&
      typeof fileSchema.description === 'string' &&
      fileSchema.description.length > 0 &&
      fileSchema.type === 'array' &&
      typeof fileSchema.items === 'object' &&
      fileSchema.items !== null &&
      recordSchema.type === 'object' &&
      JSON.stringify(fileSchema.items) === JSON.stringify(recordSchema) &&
      bundle.vscodeYamlSchemas[`./schemas/${kind}.schema.json`] === `data/${def.file}`;
    if (!ok) {
      allValid = false;
      console.error(`  ✗ ${label}: invalid schema entry for ${kind}`);
    }
  }
  assert(`${label}: every kind has a valid file and record schema`, allValid);
  assert(
    `${label}: vscodeYamlSchemas covers every kind`,
    Object.keys(bundle.vscodeYamlSchemas).length === engine.kinds.size
  );
}

// DeepSlop's deployment-specific kinds reach the bundle too.
{
  const engine = createEngine(deepslop);
  const bundle = generateDeploymentSchemas(engine);
  const modelRelease = bundle.kinds['model-release'];
  const capabilityClaim = bundle.kinds['capability-claim'];
  assert(
    'deepslop: extraKinds model-release and capability-claim are generated',
    modelRelease !== undefined && capabilityClaim !== undefined,
    Object.keys(bundle.kinds).join(',')
  );
  const modelProps = modelRelease?.recordSchema.properties as
    | Record<string, unknown>
    | undefined;
  const claimProps = capabilityClaim?.recordSchema.properties as
    | Record<string, unknown>
    | undefined;
  assert(
    'deepslop: extraKinds schemas carry their own fields',
    typeof modelProps?.lab === 'object' &&
      typeof modelProps?.weights === 'object' &&
      typeof claimProps?.benchmark === 'object' &&
      typeof claimProps?.score === 'object'
  );
  assert(
    'deepslop: extraKinds schemas map to their YAML files',
    modelRelease?.file === 'model-releases.yaml' &&
      capabilityClaim?.file === 'capability-claims.yaml' &&
      bundle.vscodeYamlSchemas['./schemas/model-release.schema.json'] ===
        'data/model-releases.yaml' &&
      bundle.vscodeYamlSchemas['./schemas/capability-claim.schema.json'] ===
        'data/capability-claims.yaml'
  );
}

// An explicit deploymentName overrides the bundle label and schema ids.
{
  const override = generateDeploymentSchemas(createEngine(ruritania), {
    deploymentName: 'Ruritania Mirror'
  });
  assert(
    'deploymentName option labels the bundle and ids',
    override.deployment === 'Ruritania Mirror' &&
      override.kinds.source!.fileSchema.$id ===
        'deepepisteme.deployment/ruritania-mirror/source.schema.json'
  );
}

// ---------------------------------------------------------------------------------------------
// Writing the directory, manifest and cleanup
// ---------------------------------------------------------------------------------------------

const tmpRoot = mkdtempSync(join(tmpdir(), 'deepepisteme-schema-'));
try {
  const outDir = join(tmpRoot, 'schemas');
  const engine = createEngine(deepslop);
  const bundle = generateDeploymentSchemas(engine);
  const result = writeDeploymentSchemas(engine, outDir);
  const kindNames = [...engine.kinds.keys()];

  assert('write: returns the resolved output directory', result.outDir === resolve(outDir));
  assert('write: reports the kind count', result.kindCount === kindNames.length);
  assert(
    'write: returns every written file',
    result.files.length === kindNames.length + 1 &&
      kindNames.every((kind) => result.files.includes(join(resolve(outDir), `${kind}.schema.json`))) &&
      result.files.includes(join(resolve(outDir), 'index.json'))
  );
  assert(
    'write: directory holds one schema per kind plus index.json',
    JSON.stringify(readdirSync(outDir).sort()) ===
      JSON.stringify([...kindNames.map((kind) => `${kind}.schema.json`), 'index.json'].sort())
  );

  let allFilesMatch = true;
  let allFormatted = true;
  for (const kind of kindNames) {
    const path = join(outDir, `${kind}.schema.json`);
    const text = readFileSync(path, 'utf8');
    const parsed: unknown = JSON.parse(text);
    if (JSON.stringify(parsed) !== JSON.stringify(bundle.kinds[kind]!.fileSchema)) {
      allFilesMatch = false;
      console.error(`  ✗ write: ${kind}.schema.json does not match the bundle`);
    }
    if (!text.endsWith('\n')) allFormatted = false;
  }
  assert('write: every schema file matches the bundle', allFilesMatch);
  assert('write: schema files end with a newline', allFormatted);

  const indexPath = join(outDir, 'index.json');
  const indexText = readFileSync(indexPath, 'utf8');
  const manifest = JSON.parse(indexText) as {
    schemaDraft?: string;
    deployment?: string;
    kinds?: Array<{ kind: string; file: string; schemaFile: string }>;
    vscodeYamlSchemas?: Record<string, string>;
  };
  assert(
    'write: index manifest names the deployment and dialect',
    manifest.schemaDraft === SCHEMA_DRAFT && manifest.deployment === deepslop.name
  );
  assert(
    'write: index manifest lists every kind, file and schema filename',
    Array.isArray(manifest.kinds) &&
      manifest.kinds.length === kindNames.length &&
      manifest.kinds.every((entry) => {
        const def = engine.kinds.get(entry.kind);
        return (
          def !== undefined &&
          entry.file === def.file &&
          entry.schemaFile === `${entry.kind}.schema.json` &&
          existsSync(join(outDir, entry.schemaFile))
        );
      })
  );
  assert(
    'write: index manifest carries vscodeYamlSchemas',
    JSON.stringify(manifest.vscodeYamlSchemas) === JSON.stringify(bundle.vscodeYamlSchemas)
  );
} finally {
  rmSync(tmpRoot, { recursive: true, force: true });
}

assert('write: temporary directory is cleaned up', !existsSync(tmpRoot));

console.log(`\n  ${passes} passed, ${failures} failed\n`);
if (failures) process.exit(1);
