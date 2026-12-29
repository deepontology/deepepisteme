/**
 * test/ontology-shacl.ts: deterministic ontology contract and SHACL export.
 *
 * Verifies exportOntology and exportShacl on both example deployments:
 * stable output, claim-envelope and temporal grammar axes, all 30 default
 * relationship types with endpoint kinds, V36/V37 in register order, and
 * JSON-LD SHACL node shapes aligned with the record exporter's schema classes.
 * Also exercises the CLI --format ontology|shacl|json-schema paths.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createEngine, type Deployment } from '../src/engine.ts';
import {
  exportOntology,
  exportShacl,
  ONTOLOGY_SCHEMA_VERSION,
  SHACL_SCHEMA_VERSION
} from '../src/ops/schema.ts';
import { relationshipEndpoints, relationshipTypes } from '../src/atlas/vocabulary.ts';
import { SCHEMA_TYPES } from '../src/interop/jsonld.ts';
import { ruritania } from '../examples/ruritania/deployment.ts';
import { deployment as deepslop } from '../examples/deepslop/deployment.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const BIN = join(ROOT, 'bin', 'deepepisteme.js');

let failures = 0;
let passes = 0;

function assert(name: string, cond: boolean, detail = ''): void {
  if (cond) {
    passes++;
    console.log(`  ✓ ${name}`);
  } else {
    failures++;
    console.error(`  ✗ ${name}${detail ? `: ${detail}` : ''}`);
  }
}

const deployments = [
  { label: 'ruritania', deployment: ruritania },
  { label: 'deepslop', deployment: deepslop }
] as const;

// ---------------------------------------------------------------------------------------------
// Ontology contract: deterministic, complete and faithful to the engine
// ---------------------------------------------------------------------------------------------

for (const { label, deployment } of deployments) {
  const engineA = createEngine(deployment);
  const engineB = createEngine(deployment);
  const ontology = exportOntology(engineA);
  const ontologyAgain = exportOntology(engineB);

  assert(
    `${label}: exportOntology is deterministic across engines`,
    JSON.stringify(ontology) === JSON.stringify(ontologyAgain)
  );
  assert(`${label}: ontology schemaVersion is stable`, ontology.schemaVersion === ONTOLOGY_SCHEMA_VERSION);
  assert(
    `${label}: ontology names the deployment, cutoff and mode`,
    ontology.name === deployment.name &&
      ontology.cutoff === deployment.time.cutoff &&
      ontology.mode === (deployment.atlas?.include === false ? 'kernel' : 'atlas')
  );
  assert(
    `${label}: ontology carries claim-envelope axes`,
    JSON.stringify(ontology.claimEnvelope.confidenceGrades) === JSON.stringify(['A', 'B', 'C', 'D']) &&
      JSON.stringify(ontology.claimEnvelope.basisLadder) ===
        JSON.stringify(['documented', 'reported', 'inferred', 'unsubstantiated']) &&
      JSON.stringify(ontology.claimEnvelope.verificationStates) ===
        JSON.stringify(['unflagged', 'verified', 'needs-primary-source', 'disputed']) &&
      JSON.stringify(ontology.claimEnvelope.sourceTiers) === JSON.stringify([1, 2, 3, 4, 5])
  );
  assert(
    `${label}: ontology carries the temporal interval grammar`,
    Array.isArray(ontology.temporalGrammar.intervalTokens) &&
      ['YYYY', 'YYYY-MM', 'YYYY-MM-DD', '~', '<', '>', 'ongoing', 'verified:<date>', '?'].every(
        (token) => ontology.temporalGrammar.intervalTokens.includes(token)
      ) &&
      typeof ontology.temporalGrammar.certainty === 'string' &&
      ontology.temporalGrammar.certainty.length > 0 &&
      typeof ontology.temporalGrammar.possibility === 'string' &&
      ontology.temporalGrammar.possibility.length > 0
  );

  const kindNames = ontology.kinds.map((entry) => entry.kind);
  assert(
    `${label}: ontology kinds match the engine kind register and are sorted`,
    ontology.kinds.length === engineA.kinds.size &&
      JSON.stringify(kindNames) === JSON.stringify([...kindNames].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)))
  );
  let everyKindComplete = true;
  for (const entry of ontology.kinds) {
    const def = engineA.kinds.get(entry.kind);
    if (
      def === undefined ||
      entry.layer !== def.layer ||
      entry.file !== def.file ||
      entry.bearsClaims !== (def.bearsClaims === true) ||
      entry.requiresSources !== (def.requiresSources === true) ||
      entry.dated !== (def.dated !== undefined) ||
      !Array.isArray(entry.requiredFields) ||
      !Array.isArray(entry.properties) ||
      entry.properties.length === 0 ||
      entry.properties.some((field, i) => i > 0 && entry.properties[i - 1] > field)
    ) {
      everyKindComplete = false;
      console.error(`  ✗ ${label}: incomplete ontology kind entry for ${entry.kind}`);
    }
  }
  assert(`${label}: every ontology kind carries derived schema fields`, everyKindComplete);

  const person = ontology.kinds.find((entry) => entry.kind === 'person');
  const source = ontology.kinds.find((entry) => entry.kind === 'source');
  assert(
    `${label}: requiredFields and properties come from each kind schema`,
    person !== undefined &&
      person.bearsClaims &&
      person.requiredFields.includes('id') &&
      person.requiredFields.includes('confidence') &&
      person.requiredFields.includes('sources') &&
      person.properties.includes('name_en') &&
      source !== undefined &&
      source.requiredFields.includes('id') &&
      source.requiredFields.includes('title') &&
      source.properties.includes('tier')
  );

  assert(
    `${label}: ontology relationship types match deployment vocabulary and are sorted`,
    ontology.relationships.length === deployment.vocabulary!.relationshipTypes.length &&
      JSON.stringify(ontology.relationships.map((rel) => rel.type)) ===
        JSON.stringify(
          [...deployment.vocabulary!.relationshipTypes].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
        ) &&
      ontology.relationships.every((rel) => {
        const dir = deployment.vocabulary!.edgeDirection[rel.type];
        return (
          rel.direction === dir &&
          Array.isArray(rel.fromKinds) &&
          Array.isArray(rel.toKinds)
        );
      })
  );

  assert(
    `${label}: ontology rules preserve engine register order with all fields`,
    JSON.stringify(ontology.rules.map((rule) => rule.id)) ===
      JSON.stringify(engineA.rules.map((rule) => rule.id)) &&
      ontology.rules.every((rule, i) => {
        const sourceRule = engineA.rules[i];
        return (
          sourceRule !== undefined &&
          rule.layer === sourceRule.layer &&
          rule.severity === sourceRule.severity &&
          rule.needs === sourceRule.needs &&
          rule.title === sourceRule.title
        );
      })
  );
  assert(
    `${label}: ontology includes V36 and V37`,
    ontology.rules.some((rule) => rule.id === 'V36') &&
      ontology.rules.some((rule) => rule.id === 'V37')
  );
}

// The full 30-type default atlas vocabulary exports non-empty domain/range.
{
  const engine = createEngine(ruritania);
  const ontology = exportOntology(engine);
  assert(
    'the atlas vocabulary declares 30 default relationship types with endpoints',
    relationshipTypes.length === 30 &&
      relationshipTypes.every((type) => {
        const spec = relationshipEndpoints[type];
        return spec !== undefined && spec.fromKinds.length > 0 && spec.toKinds.length > 0;
      })
  );
  assert(
    'ruritania exports all 30 relationship types with fromKinds and toKinds',
    ontology.relationships.length === 30 &&
      relationshipTypes.every((type) => {
        const entry = ontology.relationships.find((rel) => rel.type === type);
        return entry !== undefined && entry.fromKinds.length > 0 && entry.toKinds.length > 0;
      })
  );
  const board = ontology.relationships.find((rel) => rel.type === 'board');
  const prosecution = ontology.relationships.find((rel) => rel.type === 'prosecution');
  assert(
    'ruritania relationship export carries default domains and ranges',
    board !== undefined &&
      board.direction === 'directed' &&
      JSON.stringify(board.fromKinds) === JSON.stringify(['person']) &&
      JSON.stringify(board.toKinds) === JSON.stringify(['institution', 'company']) &&
      prosecution !== undefined &&
      JSON.stringify(prosecution.fromKinds) === JSON.stringify(['institution']) &&
      JSON.stringify(prosecution.toKinds) === JSON.stringify(['person'])
  );

  const overridden: Deployment = {
    ...ruritania,
    vocabulary: {
      ...ruritania.vocabulary!,
      edgeEndpoints: {
        board: { fromKinds: ['institution'], toKinds: ['person'] }
      }
    }
  };
  const overriddenOntology = exportOntology(createEngine(overridden));
  const overriddenBoard = overriddenOntology.relationships.find((rel) => rel.type === 'board');
  assert(
    'deployment edgeEndpoints override relation domain and range in the ontology',
    overriddenBoard !== undefined &&
      JSON.stringify(overriddenBoard.fromKinds) === JSON.stringify(['institution']) &&
      JSON.stringify(overriddenBoard.toKinds) === JSON.stringify(['person'])
  );
}

// ---------------------------------------------------------------------------------------------
// SHACL shapes graph: deterministic JSON-LD aligned with the record exporter
// ---------------------------------------------------------------------------------------------

for (const { label, deployment } of deployments) {
  const engineA = createEngine(deployment);
  const engineB = createEngine(deployment);
  const shacl = exportShacl(engineA);
  const shaclAgain = exportShacl(engineB);

  assert(
    `${label}: exportShacl is deterministic across engines`,
    JSON.stringify(shacl) === JSON.stringify(shaclAgain)
  );
  assert(`${label}: SHACL schemaVersion is stable`, shacl.schemaVersion === SHACL_SCHEMA_VERSION);
  assert(
    `${label}: SHACL @context maps schema, prov, de, sh and xsd`,
    shacl['@context'].schema === 'https://schema.org/' &&
      shacl['@context'].prov === 'http://www.w3.org/ns/prov#' &&
      shacl['@context'].de === 'https://deepepisteme.org/ns#' &&
      shacl['@context'].sh === 'http://www.w3.org/ns/shacl#' &&
      shacl['@context'].xsd === 'http://www.w3.org/2001/XMLSchema#'
  );
  assert(
    `${label}: SHACL @graph has one NodeShape per registered kind`,
    Array.isArray(shacl['@graph']) &&
      shacl['@graph'].length === engineA.kinds.size &&
      new Set(shacl['@graph'].map((shape) => shape['@id'])).size === engineA.kinds.size
  );

  let everyShapeValid = true;
  for (const shape of shacl['@graph']) {
    const id = String(shape['@id'] ?? '');
    const kind = id.split('/').pop() ?? '';
    const props = shape['sh:property'];
    if (
      shape['@type'] !== 'sh:NodeShape' ||
      shape['sh:targetClass'] !== (SCHEMA_TYPES[kind] ?? 'prov:Entity') ||
      !Array.isArray(props) ||
      props.length === 0 ||
      props.some(
        (prop) =>
          typeof (prop as Record<string, unknown>)['sh:path'] !== 'string' ||
          ((prop as Record<string, unknown>)['sh:path'] as string).length === 0
      )
    ) {
      everyShapeValid = false;
      console.error(`  ✗ ${label}: invalid SHACL shape for ${kind}`);
    }
  }
  assert(`${label}: every SHACL node shape is valid and targets its JSON-LD class`, everyShapeValid);

  const relationshipShape = shacl['@graph'].find((shape) =>
    String(shape['@id'] ?? '').endsWith('/shapes/relationship')
  );
  const relProps = Array.isArray(relationshipShape?.['sh:property'])
    ? (relationshipShape['sh:property'] as Array<Record<string, unknown>>)
    : [];
  const byPath = new Map(relProps.map((prop) => [String(prop['sh:path']), prop]));
  assert(
    `${label}: relationship SHACL shape constrains from, to, type and envelope`,
    relationshipShape?.['sh:targetClass'] === SCHEMA_TYPES.relationship &&
      byPath.get('de:from')?.['sh:minCount'] === 1 &&
      byPath.get('de:to')?.['sh:minCount'] === 1 &&
      byPath.get('de:type')?.['sh:minCount'] === 1 &&
      Array.isArray(byPath.get('de:type')?.['sh:in']) &&
      byPath.get('de:confidence')?.['sh:minCount'] === 1 &&
      Array.isArray(byPath.get('de:confidence')?.['sh:in']) &&
      byPath.get('de:verification')?.['sh:minCount'] === 1 &&
      byPath.get('prov:wasDerivedFrom')?.['sh:minCount'] === 1 &&
      byPath.has('de:basis')
  );

  const sourceShape = shacl['@graph'].find((shape) =>
    String(shape['@id'] ?? '').endsWith('/shapes/source')
  );
  const sourceProps = new Map(
    (Array.isArray(sourceShape?.['sh:property'])
      ? (sourceShape['sh:property'] as Array<Record<string, unknown>>)
      : []
    ).map((prop) => [String(prop['sh:path']), prop])
  );
  assert(
    `${label}: source SHACL shape marks required fields minCount 1`,
    sourceProps.get('de:id')?.['sh:minCount'] === 1 &&
      sourceProps.get('de:title')?.['sh:minCount'] === 1 &&
      sourceProps.get('de:url')?.['sh:minCount'] === 1 &&
      sourceProps.get('de:tier')?.['sh:minCount'] === 1
  );
}

{
  const custom = exportShacl(createEngine(ruritania), { baseUri: 'https://example.org/kg/' });
  assert(
    'SHACL baseUri option sets shape ids without a double slash',
    custom['@graph'].every((shape) => String(shape['@id']).startsWith('https://example.org/kg/shapes/')) &&
      !custom['@graph'].some((shape) => String(shape['@id']).includes('kg//'))
  );
}

// ---------------------------------------------------------------------------------------------
// CLI --format ontology|shacl|json-schema
// ---------------------------------------------------------------------------------------------

function runCli(args: readonly string[]) {
  return spawnSync(process.execPath, [BIN, ...args], { cwd: ROOT, encoding: 'utf8' });
}

{
  const ontologyRun = runCli(['schema', 'examples/ruritania', '--format', 'ontology']);
  assert(
    'CLI schema --format ontology writes the contract JSON to stdout',
    ontologyRun.status === 0 &&
      JSON.stringify(JSON.parse(ontologyRun.stdout)) ===
        JSON.stringify(exportOntology(createEngine(ruritania))),
    `${ontologyRun.status} ${ontologyRun.stderr}`
  );

  const shaclRun = runCli(['schema', 'examples/deepslop', '--format', 'shacl']);
  assert(
    'CLI schema --format shacl writes the shapes graph JSON to stdout',
    shaclRun.status === 0 &&
      JSON.stringify(JSON.parse(shaclRun.stdout)) ===
        JSON.stringify(exportShacl(createEngine(deepslop))),
    `${shaclRun.status} ${shaclRun.stderr}`
  );

  const work = mkdtempSync(join(tmpdir(), 'deepepisteme-ontology-cli-'));
  try {
    const ontologyPath = join(work, 'ontology.json');
    const outRun = runCli([
      'schema',
      'examples/ruritania',
      '--format',
      'ontology',
      '--out',
      ontologyPath
    ]);
    assert(
      'CLI schema --format ontology --out writes the file',
      outRun.status === 0 &&
        existsSync(ontologyPath) &&
        JSON.stringify(JSON.parse(readFileSync(ontologyPath, 'utf8'))) ===
          JSON.stringify(exportOntology(createEngine(ruritania))),
      `${outRun.status} ${outRun.stdout}${outRun.stderr}`
    );

    const dir = join(work, 'shapes');
    mkdirSync(dir, { recursive: true });
    const dirRun = runCli(['schema', 'examples/ruritania', '--format', 'shacl', '--out', dir]);
    assert(
      'CLI schema --format shacl --out directory writes shacl.json inside it',
      dirRun.status === 0 &&
        existsSync(join(dir, 'shacl.json')) &&
        JSON.stringify(JSON.parse(readFileSync(join(dir, 'shacl.json'), 'utf8'))) ===
          JSON.stringify(exportShacl(createEngine(ruritania))),
      `${dirRun.status} ${dirRun.stdout}${dirRun.stderr}`
    );

    const schemasDir = join(work, 'schemas');
    const defaultRun = runCli(['schema', 'examples/ruritania', '--out', schemasDir]);
    assert(
      'CLI schema without --format keeps generating JSON Schema files',
      defaultRun.status === 0 && existsSync(join(schemasDir, 'index.json')),
      `${defaultRun.status} ${defaultRun.stdout}${defaultRun.stderr}`
    );

    const badFormat = runCli(['schema', 'examples/ruritania', '--format', 'yaml']);
    assert('CLI schema rejects an unknown --format with exit 2', badFormat.status === 2);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

console.log(`\n  ${passes} passed, ${failures} failed\n`);
if (failures) process.exit(1);
