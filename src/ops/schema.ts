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
import { relationshipEndpoints, type RelationshipEndpointKind } from '../atlas/vocabulary.ts';
import { JSONLD_CONTEXT, SCHEMA_TYPES } from '../interop/jsonld.ts';

/** The Draft 2020-12 dialect URI every generated schema declares. */
export const SCHEMA_DRAFT = 'https://json-schema.org/draft/2020-12/schema' as const;

/** The schema version of the machine-readable ontology contract. */
export const ONTOLOGY_SCHEMA_VERSION = 'deepepisteme.ontology/1.0' as const;

/** The schema version of the SHACL shapes graph. */
export const SHACL_SCHEMA_VERSION = 'deepepisteme.shacl/1.0' as const;

const SOURCE_TIERS: readonly number[] = Object.freeze([1, 2, 3, 4, 5]);
const INTERVAL_TOKENS: readonly string[] = Object.freeze([
  'YYYY',
  'YYYY-MM',
  'YYYY-MM-DD',
  '~',
  '<',
  '>',
  'ongoing',
  'verified:<date>',
  '?'
]);
const INTERVAL_PREFIXES: readonly string[] = Object.freeze(['~', '<=', '>=']);

/** One kind in the exported ontology contract. */
export interface OntologyKindContract {
  kind: string;
  layer: 'kernel' | 'atlas' | 'deployment';
  file: string;
  bearsClaims: boolean;
  requiresSources: boolean;
  dated: boolean;
  requiredFields: string[];
  properties: string[];
}

/** One deployment relationship type and its domain/range endpoint kinds. */
export interface OntologyRelationshipContract {
  type: string;
  direction: 'directed' | 'symmetric' | 'contextual';
  fromKinds: string[];
  toKinds: string[];
}

/** One registered rule in register order. */
export interface OntologyRuleContract {
  id: string;
  layer: 'kernel' | 'atlas' | 'deployment';
  severity: 'error' | 'warning';
  needs: 'parsed' | 'resolved';
  title: string;
}

/** The deterministic ontology contract exported by `deepepisteme schema --format ontology`. */
export interface OntologyContract {
  schemaVersion: typeof ONTOLOGY_SCHEMA_VERSION;
  name: string;
  cutoff: string;
  mode: 'kernel' | 'atlas';
  claimEnvelope: {
    confidenceGrades: string[];
    basisLadder: string[];
    verificationStates: string[];
    sourceTiers: number[];
  };
  temporalGrammar: {
    intervalTokens: string[];
    prefixes: string[];
    certainty: string;
    possibility: string;
    ongoingConfirmationDays: number;
  };
  kinds: OntologyKindContract[];
  relationships: OntologyRelationshipContract[];
  rules: OntologyRuleContract[];
}

/** The deterministic JSON-LD SHACL shapes graph exported by `--format shacl`. */
export interface ShaclShapesGraph {
  schemaVersion: typeof SHACL_SCHEMA_VERSION;
  '@context': Record<string, string>;
  '@graph': Record<string, unknown>[];
}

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

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
}

interface RelationshipEndpoints {
  fromKinds: string[];
  toKinds: string[];
}

/**
 * The effective domain/range endpoint kinds for one relationship type: a
 * deployment's `vocabulary.edgeEndpoints` entry overrides the atlas defaults
 * (`relationshipEndpoints`), mirroring V14. A type with neither is unconstrained
 * by V14 and exports empty endpoint lists.
 */
function endpointsForType(engine: Engine, type: string): RelationshipEndpoints {
  const override = engine.deployment.vocabulary?.edgeEndpoints?.[type];
  const base = relationshipEndpoints[type as keyof typeof relationshipEndpoints];
  const overrideFrom = override
    ? override.fromKinds !== undefined
      ? [...override.fromKinds]
      : override.from !== undefined
        ? [override.from]
        : undefined
    : undefined;
  const overrideTo = override
    ? override.toKinds !== undefined
      ? [...override.toKinds]
      : override.to !== undefined
        ? [override.to]
        : undefined
    : undefined;
  return {
    fromKinds: overrideFrom ?? (base ? [...(base.fromKinds as readonly RelationshipEndpointKind[])] : []),
    toKinds: overrideTo ?? (base ? [...(base.toKinds as readonly RelationshipEndpointKind[])] : [])
  };
}

/**
 * Export the deployment's logical contract as one deterministic JSON object:
 * claim-envelope axes, temporal grammar, every registered kind, relationship
 * domains/ranges, and the full rule register in register order.
 */
export function exportOntology(engine: Engine): OntologyContract {
  const bundle = generateDeploymentSchemas(engine);
  const kinds: OntologyKindContract[] = [...engine.kinds.entries()]
    .map(([kind, def]) => {
      const recordSchema = bundle.kinds[kind]?.recordSchema ?? {};
      const props = asObject(recordSchema.properties) ?? {};
      return {
        kind,
        layer: def.layer,
        file: def.file,
        bearsClaims: def.bearsClaims === true,
        requiresSources: def.requiresSources === true,
        dated: def.dated !== undefined,
        requiredFields: stringArray(recordSchema.required),
        properties: Object.keys(props).sort(compareText)
      };
    })
    .sort((a, b) => compareText(a.kind, b.kind));

  const vocab = engine.deployment.vocabulary;
  const relationships: OntologyRelationshipContract[] = [...(vocab?.relationshipTypes ?? [])]
    .sort(compareText)
    .map((type) => {
      const direction = vocab?.edgeDirection?.[type] ?? 'contextual';
      const endpoints = endpointsForType(engine, type);
      return {
        type,
        direction,
        fromKinds: endpoints.fromKinds,
        toKinds: endpoints.toKinds
      };
    });

  const rules: OntologyRuleContract[] = engine.rules.map((rule) => ({
    id: rule.id,
    layer: rule.layer,
    severity: rule.severity,
    needs: rule.needs,
    title: rule.title
  }));

  return {
    schemaVersion: ONTOLOGY_SCHEMA_VERSION,
    name: engine.deployment.name,
    cutoff: engine.deployment.time.cutoff,
    mode: engine.deployment.atlas?.include === false ? 'kernel' : 'atlas',
    claimEnvelope: {
      confidenceGrades: [...engine.envelope.Confidence.options],
      basisLadder: [...engine.envelope.Basis.options],
      verificationStates: [...engine.envelope.Verification.options],
      sourceTiers: [...SOURCE_TIERS]
    },
    temporalGrammar: {
      intervalTokens: [...INTERVAL_TOKENS],
      prefixes: [...INTERVAL_PREFIXES],
      certainty:
        'certainlyActive(t) holds when every reading of the evidence places the interval active at t: inside the confident start core and no later than lastObserved',
      possibility:
        'possiblyActive(t) holds when at least one reading of the evidence places the interval active at t',
      ongoingConfirmationDays: 90
    },
    kinds,
    relationships,
    rules
  };
}

const SHACL_FIELD_PATHS: Readonly<Record<string, string>> = Object.freeze({
  id: 'de:id',
  kind: 'de:kind',
  confidence: 'de:confidence',
  basis: 'de:basis',
  verification: 'de:verification',
  sources: 'prov:wasDerivedFrom',
  from: 'de:from',
  to: 'de:to',
  type: 'de:type',
  disputes: 'de:disputes',
  evidence: 'de:evidence',
  review: 'de:review',
  attributed_to: 'de:attributedTo',
  reasoning: 'de:reasoning',
  falsifiable_by: 'de:falsifiableBy',
  date: 'de:date',
  start: 'de:start',
  end: 'de:end'
});

const XSD_DATATYPES: Readonly<Record<string, string>> = Object.freeze({
  string: 'xsd:string',
  integer: 'xsd:integer',
  number: 'xsd:decimal',
  boolean: 'xsd:boolean'
});

const CLAIM_CORE_FIELDS: readonly string[] = Object.freeze([
  'id',
  'confidence',
  'basis',
  'verification',
  'sources'
]);

const RELATIONSHIP_CORE_FIELDS: readonly string[] = Object.freeze([
  'id',
  'from',
  'to',
  'type',
  'start',
  'end'
]);

function propertyShape(
  field: string,
  propSchema: Record<string, unknown> | undefined,
  required: boolean
): Record<string, unknown> {
  const shape: Record<string, unknown> = {
    'sh:path': SHACL_FIELD_PATHS[field] ?? `de:${field}`
  };
  if (required) shape['sh:minCount'] = 1;
  const type = propSchema?.type;
  if (typeof type === 'string' && XSD_DATATYPES[type] !== undefined) {
    shape['sh:datatype'] = XSD_DATATYPES[type];
  }
  if (Array.isArray(propSchema?.enum)) {
    shape['sh:in'] = [...(propSchema.enum as unknown[])];
  }
  if (typeof propSchema?.minLength === 'number') {
    shape['sh:minLength'] = propSchema.minLength;
  }
  if (typeof propSchema?.pattern === 'string') {
    shape['sh:pattern'] = propSchema.pattern;
  }
  return shape;
}

/**
 * Export a deterministic JSON-LD SHACL shapes graph: one `sh:NodeShape` per
 * registered kind, targeting the same Schema.org / PROV-O / de: classes the
 * JSON-LD record exporter uses, with required fields as `sh:minCount: 1` and
 * explicit constraints for the claim-envelope and relationship core fields.
 */
export function exportShacl(
  engine: Engine,
  options: { baseUri?: string } = {}
): ShaclShapesGraph {
  const bundle = generateDeploymentSchemas(engine);
  const base = (options.baseUri ?? 'https://deepepisteme.example').replace(/\/+$/, '');
  const kindNames = [...engine.kinds.keys()].sort(compareText);

  const graph: Record<string, unknown>[] = kindNames.map((kind) => {
    const def = engine.kinds.get(kind)!;
    const recordSchema = bundle.kinds[kind]?.recordSchema ?? {};
    const props = asObject(recordSchema.properties) ?? {};
    const required = new Set(stringArray(recordSchema.required));

    const orderedFields: string[] = [];
    const addField = (field: string): void => {
      if (!orderedFields.includes(field)) orderedFields.push(field);
    };
    for (const field of stringArray(recordSchema.required)) addField(field);
    if (def.bearsClaims === true) {
      for (const field of CLAIM_CORE_FIELDS) addField(field);
    }
    if (kind === 'relationship') {
      for (const field of RELATIONSHIP_CORE_FIELDS) addField(field);
    }

    const propertyShapes = orderedFields.map((field) => {
      const propSchema = asObject(props[field]);
      return propertyShape(field, propSchema, required.has(field));
    });

    return {
      '@id': `${base}/shapes/${kind}`,
      '@type': 'sh:NodeShape',
      'sh:targetClass': SCHEMA_TYPES[kind] ?? 'prov:Entity',
      'sh:property': propertyShapes
    };
  });

  return {
    schemaVersion: SHACL_SCHEMA_VERSION,
    '@context': {
      ...JSONLD_CONTEXT,
      sh: 'http://www.w3.org/ns/shacl#'
    },
    '@graph': graph
  };
}
