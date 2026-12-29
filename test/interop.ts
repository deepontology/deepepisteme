/**
 * test/interop.ts: external interoperability layer tests.
 *
 * Loads both example deployments and exercises every exporter and importer:
 * FollowTheMoney NDJSON, Schema.org + PROV-O JSON-LD, RFC 4180 CSV/TSV,
 * Obsidian Markdown vaults, and CSL-JSON / BibTeX.
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';

import { createEngine, type Deployment, type Engine, type ParsedDataset, type RawDataset } from '../src/engine.ts';
import { ruritania } from '../examples/ruritania/deployment.ts';
import { deployment as deepslop } from '../examples/deepslop/deployment.ts';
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
  parseCsv,
  serializeCsv
} from '../src/interop/index.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');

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

interface Loaded {
  engine: Engine;
  raw: RawDataset;
  records: ParsedDataset;
  resolved: ReturnType<Engine['resolve']>;
  total: number;
}

function readList(path: string): unknown[] {
  if (!existsSync(path)) return [];
  const parsed = parseYaml(readFileSync(path, 'utf8'));
  return Array.isArray(parsed) ? parsed : [];
}

function loadExample(name: string, deployment: Deployment): Loaded {
  const engine = createEngine(deployment);
  const dataDir = join(ROOT, 'examples', name, 'data');
  const raw: Record<string, unknown[]> = {};
  for (const def of engine.kinds.values()) {
    raw[def.kind] = readList(join(dataDir, def.file));
  }
  const parsed = engine.parse(raw);
  const records = parsed.records;
  const resolved = engine.resolve(records);
  const total = Object.values(records).reduce((sum, list) => sum + list.length, 0);
  return { engine, raw, records, resolved, total };
}

const datasets: Record<string, Loaded> = {
  ruritania: loadExample('ruritania', ruritania),
  deepslop: loadExample('deepslop', deepslop)
};

const recorded = (value: unknown): boolean => {
  if (!value || typeof value !== 'object') return false;
  return Object.values(value as Record<string, unknown>).some((entry) =>
    entry === 'verified' ? true : recorded(entry)
  );
};

// ---------------------------------------------------------------------------------------------
// Examples load cleanly
// ---------------------------------------------------------------------------------------------

{
  const dir = join(ROOT, 'src', 'interop');
  const files = [
    'index.ts',
    'ftm.ts',
    'jsonld.ts',
    'csv.ts',
    'markdown.ts',
    'csl.ts'
  ];
  assert(
    'interop source files contain no em dash',
    files.every((file) => !readFileSync(join(dir, file), 'utf8').includes('\u2014')) &&
      !readFileSync(join(ROOT, 'test', 'interop.ts'), 'utf8').includes('\u2014')
  );
}

for (const [name, loaded] of Object.entries(datasets)) {
  assert(`${name}: example parses with no finding`, loaded.engine.parse(loaded.raw).findings.length === 0);
  assert(`${name}: has records`, loaded.total > 0, `total=${loaded.total}`);
}

// ---------------------------------------------------------------------------------------------
// FollowTheMoney NDJSON
// ---------------------------------------------------------------------------------------------

const FTM_MAPPED = ['person', 'institution', 'company', 'position', 'relationship', 'contract', 'source'] as const;
const FTM_SCHEMAS = new Set([
  'Person',
  'PublicBody',
  'Company',
  'Membership',
  'Associate',
  'Contract',
  'Document'
]);

for (const [name, loaded] of Object.entries(datasets)) {
  const ndjson = exportFollowTheMoney(loaded.resolved, { datasetName: name });
  const lines = ndjson.split('\n').filter((line) => line.trim().length > 0);
  const entities = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
  const expected = FTM_MAPPED.reduce(
    (sum, kind) => sum + ((loaded.records[kind] ?? []) as unknown[]).length,
    0
  );
  assert(`${name}: FtM emits one entity per mapped record`, entities.length === expected, `${entities.length} vs ${expected}`);
  assert(
    `${name}: FtM entities carry id, schema and array properties`,
    entities.every(
      (entity) =>
        typeof entity.id === 'string' &&
        entity.id.length > 0 &&
        typeof entity.schema === 'string' &&
        FTM_SCHEMAS.has(entity.schema) &&
        entity.properties !== null &&
        typeof entity.properties === 'object' &&
        Object.values(entity.properties as Record<string, unknown>).every(
          (values) => Array.isArray(values) && values.every((entry) => typeof entry === 'string')
        )
    )
  );
  assert(
    `${name}: FtM carries datasets and provenance notes`,
    entities.every((entity) => {
      const datasetsList = entity.datasets;
      const properties = entity.properties as Record<string, unknown>;
      const notes = properties.notes;
      return (
        Array.isArray(datasetsList) &&
        datasetsList[0] === name &&
        Array.isArray(notes) &&
        (notes as string[]).some((entry) => entry.includes('deepepisteme:'))
      );
    })
  );
}

{
  const loaded = datasets.ruritania;
  const ndjson = exportFollowTheMoney(loaded.resolved, { datasetName: 'Ruritania' });
  const entities = ndjson
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  const propsOf = (schema: string, idPart: string): Record<string, string[]> | undefined => {
    const entity = entities.find(
      (candidate) => candidate.schema === schema && String(candidate.id).includes(idPart)
    );
    return entity?.properties as Record<string, string[]> | undefined;
  };

  const person = propsOf('Person', 'elena-varn');
  assert('ruritania: FtM person maps name, notes, and omits empty alias', !!person && person.name?.[0] === 'Elena Varn' && person.alias === undefined && !!person.notes);
  const marco = propsOf('Person', 'marco-tell');
  assert('ruritania: FtM person maps aliases', !!marco && marco.alias?.[0] === 'M. Tell');
  const inst = propsOf('PublicBody', 'ministry-infrastructure');
  assert('ruritania: FtM institution maps to PublicBody', !!inst && inst.name?.[0] === 'Ministry of Infrastructure' && !!inst.notes);
  const company = propsOf('Company', 'ruritania-railways');
  assert(
    'ruritania: FtM company maps name, jurisdiction, legal form',
    !!company &&
      company.name?.[0] === 'Ruritanian Railways Company' &&
      company.jurisdiction?.[0] === 'ruritania' &&
      company.legalForm?.[0] === 'state company'
  );
  const membership = propsOf('Membership', 'pos-varn-minister-2022');
  assert(
    'ruritania: FtM position maps to Membership',
    !!membership &&
      membership.member?.[0] === 'elena-varn' &&
      membership.organization?.[0] === 'ministry-infrastructure' &&
      membership.role?.[0] === 'Minister of Infrastructure' &&
      membership.startDate?.[0] === '2022-03-15' &&
      membership.endDate?.[0] === '2024-03-10'
  );
  const associate = propsOf('Associate', 'rel-varn-appoints-tell');
  assert(
    'ruritania: FtM relationship maps to Associate',
    !!associate &&
      associate.person?.[0] === 'elena-varn' &&
      associate.associate?.[0] === 'marco-tell' &&
      associate.relationship?.[0] === 'appointment'
  );
  const contract = propsOf('Contract', 'ctr-rail-concession-2024');
  assert(
    'ruritania: FtM contract maps authority and amount',
    !!contract &&
      contract.title?.[0] === 'Rail concession award' &&
      contract.authority?.[0] === 'ministry-infrastructure' &&
      contract.amount?.[0] === '400000000' &&
      contract.currency?.[0] === 'EUR'
  );
  const document = propsOf('Document', 'gazette-2022-decree-44');
  assert(
    'ruritania: FtM source maps to Document',
    !!document &&
      document.title?.[0]?.includes('Decree 44/2022') === true &&
      document.publisher?.[0] === 'Ruritanian Gazette' &&
      document.publishedAt?.[0] === '2022-03-15' &&
      document.sourceUrl?.[0] === 'https://example.invalid/gazette/2022/decree-44'
  );

  const imported = importFollowTheMoney(ndjson, { defaultSourceId: 'gazette-2022-decree-44' });
  assert(
    'ruritania: FtM import returns every mapped kind',
    FTM_MAPPED.every((kind) => Array.isArray(imported[kind]) && imported[kind].length === (loaded.records[kind] as unknown[]).length),
    JSON.stringify(Object.fromEntries(Object.entries(imported).map(([k, v]) => [k, v.length])))
  );
  assert(
    'ruritania: FtM import recovers original ids',
    imported.person.some((record) => record.id === 'elena-varn') &&
      imported.institution.some((record) => record.id === 'ministry-infrastructure') &&
      imported.company.some((record) => record.id === 'ruritania-railways') &&
      imported.source.some((record) => record.id === 'gazette-2022-decree-44') &&
      imported.position.some((record) => record.id === 'pos-varn-minister-2022') &&
      imported.relationship.some((record) => record.id === 'rel-varn-appoints-tell') &&
      imported.contract.some((record) => record.id === 'ctr-rail-concession-2024')
  );
  assert(
    'ruritania: FtM import never emits verified',
    !recorded(imported) &&
      FTM_MAPPED.every((kind) =>
        imported[kind].every((record) => record.verification === undefined || record.verification === 'unflagged')
      )
  );
  assert(
    'ruritania: FtM imported candidates parse through the engine schema',
    loaded.engine.parse(imported as RawDataset).findings.length === 0,
    JSON.stringify(loaded.engine.parse(imported as RawDataset).findings.slice(0, 3).map((f) => f.message))
  );

  const deep = datasets.deepslop;
  const deepNdjson = exportFollowTheMoney(deep.resolved, { datasetName: 'Deep Slop' });
  const deepImported = importFollowTheMoney(deepNdjson);
  assert(
    'deepslop: FtM import never emits verified',
    !recorded(deepImported) &&
      deepImported.person.every((record) => record.verification === 'unflagged') &&
      deepImported.relationship.every((record) => record.verification === 'unflagged')
  );
}

// ---------------------------------------------------------------------------------------------
// JSON-LD
// ---------------------------------------------------------------------------------------------

for (const [name, loaded] of Object.entries(datasets)) {
  const jsonld = exportJsonLd(loaded.resolved, { baseUrl: 'https://example.org/corpus/', datasetName: name });
  const context = jsonld['@context'] as Record<string, string>;
  const graph = jsonld['@graph'] as Record<string, unknown>[];
  assert(
    `${name}: JSON-LD context maps schema.org and PROV-O`,
    context.schema === 'https://schema.org/' &&
      context.prov === 'http://www.w3.org/ns/prov#' &&
      context['@vocab'] === 'https://schema.org/'
  );
  assert(`${name}: JSON-LD graph holds every record`, Array.isArray(graph) && graph.length === loaded.total, `${graph.length} vs ${loaded.total}`);
  assert(
    `${name}: JSON-LD nodes carry unique @id and @type`,
    new Set(graph.map((node) => node['@id'])).size === graph.length &&
      graph.every((node) => typeof node['@id'] === 'string' && String(node['@id']).startsWith('https://example.org/corpus/') && typeof node['@type'] === 'string')
  );
  assert(
    `${name}: JSON-LD nodes carry epistemic metadata or sources`,
    graph.some((node) => typeof node['de:confidence'] === 'string' && typeof node['de:basis'] === 'string') &&
      graph.some((node) => Array.isArray(node['prov:wasDerivedFrom']) || node['prov:wasDerivedFrom'] !== undefined)
  );
}

{
  const jsonld = exportJsonLd(datasets.ruritania.resolved, {
    baseUrl: 'https://example.org/corpus',
    datasetName: 'Ruritania'
  });
  const graph = jsonld['@graph'] as Record<string, unknown>[];
  const person = graph.find((node) => node['@id'] === 'https://example.org/corpus/person/elena-varn');
  assert('ruritania: JSON-LD person node carries confidence, basis and source links', !!person &&
    person['@type'] === 'schema:Person' &&
    person['schema:name'] === 'Elena Varn' &&
    person['de:confidence'] === 'A' &&
    person['de:basis'] === 'documented' &&
    Array.isArray(person['prov:wasDerivedFrom']) &&
    (person['prov:wasDerivedFrom'] as Array<Record<string, unknown>>).some(
      (link) => link['@id'] === 'https://example.org/corpus/source/gazette-2022-decree-44'
    ));
  const source = graph.find((node) => node['@id'] === 'https://example.org/corpus/source/gazette-2022-decree-44');
  assert(
    'ruritania: JSON-LD source node carries date and URL provenance',
    !!source &&
      source['schema:datePublished'] === '2022-03-15' &&
      source['schema:url'] === 'https://example.invalid/gazette/2022/decree-44' &&
      (source['prov:wasDerivedFrom'] as Record<string, unknown>)['@id'] === 'https://example.invalid/gazette/2022/decree-44'
  );
  const event = graph.find((node) => node['@id'] === 'https://example.org/corpus/event/ev-cabinet-reshuffle-2024');
  assert('ruritania: JSON-LD event node carries startDate', !!event && event['schema:startDate'] === '2024-03-10');
}

{
  const base = 'https://data.example/custom';
  const jsonld = exportJsonLd(datasets.ruritania.resolved, {
    baseUrl: `${base}/`,
    datasetName: 'Ruritania'
  });
  const graph = jsonld['@graph'] as Record<string, unknown>[];
  const nodeIds = new Set(graph.map((node) => node['@id']));
  const expectedEdges = [
    {
      id: 'rel-varn-appoints-tell',
      from: 'elena-varn',
      to: 'marco-tell',
      type: 'appointment',
      source: 'herald-ruritania-2024-03-10',
      sourceUrl: 'https://example.invalid/herald/2024-03-10/reshuffle'
    },
    {
      id: 'rel-kern-alliance-varn',
      from: 'sofia-kern',
      to: 'elena-varn',
      type: 'political-alliance',
      source: 'herald-ruritania-2024-03-10',
      sourceUrl: 'https://example.invalid/herald/2024-03-10/reshuffle'
    },
    {
      id: 'rel-voss-advises-varn',
      from: 'iren-voss',
      to: 'elena-varn',
      type: 'reported-influence',
      source: 'valley-observer-2023-11-02',
      sourceUrl: 'https://example.invalid/valley-observer/2023-11-02/rector'
    },
    {
      id: 'rel-allegation-voss-contract',
      from: 'iren-voss',
      to: 'marco-tell',
      type: 'allegation',
      source: 'valley-observer-2023-11-02',
      sourceUrl: 'https://example.invalid/valley-observer/2023-11-02/rector'
    }
  ];
  const relationshipNodes = graph.filter(
    (node) => typeof node['@id'] === 'string' && node['@id'].startsWith(`${base}/relationship/`)
  );
  assert(
    'ruritania: JSON-LD exports all four relationship edges with preserved @type',
    relationshipNodes.length === expectedEdges.length &&
      relationshipNodes.every((node) => node['@type'] === 'de:Relationship'),
    `${relationshipNodes.length} vs ${expectedEdges.length}`
  );
  for (const edge of expectedEdges) {
    const rel = relationshipNodes.find((node) => node['@id'] === `${base}/relationship/${edge.id}`);
    const fromIri = `${base}/person/${edge.from}`;
    const toIri = `${base}/person/${edge.to}`;
    const citations = rel?.['prov:wasDerivedFrom'];
    const citation = Array.isArray(citations)
      ? (citations.find(
          (link) => (link as Record<string, unknown>)['@id'] === `${base}/source/${edge.source}`
        ) as Record<string, unknown> | undefined)
      : undefined;
    const fromEntity = rel?.['de:fromEntity'] as Record<string, unknown> | undefined;
    const toEntity = rel?.['de:toEntity'] as Record<string, unknown> | undefined;
    assert(
      `ruritania: JSON-LD relationship ${edge.id} carries endpoints, type, entity refs and citation`,
      !!rel &&
        rel['@type'] === 'de:Relationship' &&
        rel['de:from'] === edge.from &&
        rel['de:to'] === edge.to &&
        rel['de:type'] === edge.type &&
        fromEntity?.['@id'] === fromIri &&
        toEntity?.['@id'] === toIri &&
        nodeIds.has(fromIri) &&
        nodeIds.has(toIri) &&
        citation?.['@id'] === `${base}/source/${edge.source}` &&
        citation?.['schema:url'] === edge.sourceUrl
    );
  }
}

{
  const base = 'https://negative.example/base';
  const records = {
    source: [{ id: 'src-1', title: 'Source one', url: 'https://example.invalid/src-1' }],
    person: [
      { id: 'unique-person', name_en: 'Unique Person' },
      { id: 'dup-within', name_en: 'First Twin' },
      { id: 'dup-within', name_en: 'Second Twin' }
    ],
    institution: [{ id: 'ambiguous-org', name_en: 'Ambiguous Institution' }],
    company: [{ id: 'ambiguous-org', name_en: 'Ambiguous Company' }],
    relationship: [
      { id: 'rel-missing', from: 'ghost-from', to: 'src-1', type: 'appointment', sources: ['src-1'] },
      {
        id: 'rel-ambiguous-cross',
        from: 'ambiguous-org',
        to: 'unique-person',
        type: 'political-alliance',
        sources: ['src-1']
      },
      {
        id: 'rel-ambiguous-within',
        from: 'unique-person',
        to: 'dup-within',
        type: 'reported-influence',
        sources: ['src-1']
      }
    ]
  };
  const jsonld = exportJsonLd(records as unknown as ParsedDataset, { baseUrl: base });
  const graph = jsonld['@graph'] as Record<string, unknown>[];
  const relOf = (id: string): Record<string, unknown> | undefined =>
    graph.find((node) => node['@id'] === `${base}/relationship/${id}`);
  const missing = relOf('rel-missing');
  assert(
    'jsonld negative: unresolved and non-entity endpoints keep strings but omit entity refs',
    !!missing &&
      missing['de:from'] === 'ghost-from' &&
      missing['de:to'] === 'src-1' &&
      missing['de:type'] === 'appointment' &&
      !('de:fromEntity' in missing) &&
      !('de:toEntity' in missing)
  );
  const ambiguousCross = relOf('rel-ambiguous-cross');
  assert(
    'jsonld negative: cross-kind ambiguity omits only the ambiguous entity ref',
    !!ambiguousCross &&
      ambiguousCross['de:from'] === 'ambiguous-org' &&
      ambiguousCross['de:to'] === 'unique-person' &&
      !('de:fromEntity' in ambiguousCross) &&
      (ambiguousCross['de:toEntity'] as Record<string, unknown> | undefined)?.['@id'] ===
        `${base}/person/unique-person`
  );
  const ambiguousWithin = relOf('rel-ambiguous-within');
  assert(
    'jsonld negative: duplicate entity ids stay unresolved',
    !!ambiguousWithin &&
      ambiguousWithin['de:from'] === 'unique-person' &&
      ambiguousWithin['de:to'] === 'dup-within' &&
      (ambiguousWithin['de:fromEntity'] as Record<string, unknown> | undefined)?.['@id'] ===
        `${base}/person/unique-person` &&
      !('de:toEntity' in ambiguousWithin)
  );
}

// ---------------------------------------------------------------------------------------------
// CSV / TSV
// ---------------------------------------------------------------------------------------------

{
  assert('csv: empty text parses to no rows', parseCsv('').length === 0);
  assert('csv: header only parses to no rows', parseCsv('a,b\n').length === 0);
  const bom = parseCsv('\ufeffa,b\r\n1,2\r\n');
  assert('csv: BOM and CRLF are handled', bom.length === 1 && bom[0].a === '1' && bom[0].b === '2');

  const tricky =
    'name,note\r\n"Smith, Jane","line1\nline2 with ""quotes"""\r\nBob,"tab\there"\r\n';
  const parsedTricky = parseCsv(tricky);
  assert(
    'csv: quoted comma, newline and doubled quotes parse per RFC 4180',
    parsedTricky.length === 2 &&
      parsedTricky[0].name === 'Smith, Jane' &&
      parsedTricky[0].note === 'line1\nline2 with "quotes"' &&
      parsedTricky[1].name === 'Bob' &&
      parsedTricky[1].note === 'tab\there'
  );
  const tsv = parseCsv('a\tb\n1\t"x\ty"', '\t');
  assert('tsv: tab delimiter and quoted tabs parse', tsv.length === 1 && tsv[0].a === '1' && tsv[0].b === 'x\ty');
  const emptyQuoted = parseCsv('a,b\n"",x');
  assert('csv: quoted empty field is preserved', emptyQuoted.length === 1 && emptyQuoted[0].a === '' && emptyQuoted[0].b === 'x');
  const missing = parseCsv('a,b,c\n1,2');
  assert('csv: missing trailing fields become empty strings', missing.length === 1 && missing[0].c === '');

  const rows = [
    { id: 'one', note: 'simple' },
    { id: 'two', note: 'comma, quote " here\nand newline' },
    { id: 'three', note: '' }
  ];
  const serialized = serializeCsv(rows, ['id', 'note']);
  assert('csv: serializer uses CRLF and quotes only when needed', serialized.includes('\r\n') && serialized.split('\r\n')[1] === 'one,simple');
  assert(
    'csv: serialize/parse round-trips quoted values',
    JSON.stringify(parseCsv(serialized)) === JSON.stringify(rows.map((row) => ({ id: row.id, note: row.note })))
  );
  const nested = serializeCsv([{ tags: ['a', 'b'], meta: { z: 1, a: 2 } }]);
  assert(
    'csv: nested values serialize deterministically',
    nested === 'tags,meta\r\na;b,"{""a"":2,""z"":1}"',
    nested
  );
  const tabbed = serializeCsv(rows, undefined, '\t');
  assert('tsv: serializer respects tab delimiter', tabbed.includes('\t') && parseCsv(tabbed, '\t')[0].id === 'one');

  const personRows = datasets.ruritania.records.person as unknown as Record<string, unknown>[];
  const exportCsv = exportKindCsv(personRows);
  const roundCsv = parseCsv(exportCsv);
  assert(
    'ruritania: exportKindCsv emits header and every person row',
    roundCsv.length === personRows.length &&
      roundCsv[0].id === 'elena-varn' &&
      roundCsv[0].name_en === 'Elena Varn' &&
      roundCsv[0].confidence === 'A'
  );
  assert(
    'ruritania: exportKindCsv joins primitive arrays with semicolons',
    roundCsv[1].aliases === 'M. Tell',
    roundCsv[1].aliases
  );
  const exportTsv = exportKindCsv(personRows, { delimiter: '\t', columns: ['id', 'name_en'] });
  assert(
    'ruritania: exportKindCsv supports TSV and explicit columns',
    parseCsv(exportTsv, '\t').length === personRows.length && exportTsv.split('\r\n')[0] === 'id\tname_en'
  );
  const sourceRows = datasets.deepslop.records.source as unknown as Record<string, unknown>[];
  const deepCsv = exportKindCsv(sourceRows);
  assert('deepslop: exportKindCsv handles all source rows', parseCsv(deepCsv).length === sourceRows.length);

  const candidatesCsv = [
    'id,name_en,confidence,verification,sources,__proto__',
    'Person One,Alice Example,A,verified,src-a,oops',
    ',Bob Example,Z,verified,,polluted'
  ].join('\n');
  const candidates = importCsvCandidates(candidatesCsv, {
    kind: 'person',
    defaultSourceId: 'src-default',
    defaultConfidence: 'C'
  });
  assert(
    'csv import: rows become slugged candidates with safe defaults',
    candidates.length === 2 &&
      candidates[0].id === 'person-one' &&
      candidates[0].name_en === 'Alice Example' &&
      candidates[0].confidence === 'A' &&
      candidates[0].verification === 'unflagged' &&
      JSON.stringify(candidates[0].sources) === JSON.stringify(['src-a']) &&
      candidates[1].id === 'person-2' &&
      candidates[1].confidence === 'C'
  );
  assert(
    'csv import: verified input is downgraded and never emitted',
    candidates.every((record) => record.verification === 'unflagged') && !recorded(candidates)
  );
  assert(
    'csv import: prototype pollution columns are dropped',
    candidates.every((record) => !Object.prototype.hasOwnProperty.call(record, '__proto__')) &&
      ({} as Record<string, unknown>).polluted === undefined
  );
  const sourceCandidates = importCsvCandidates('id,title,publisher,url,tier,verification\nsrc-x,A Title,A Pub,https://example.invalid/x,2,verified', {
    kind: 'source'
  });
  assert(
    'csv import: source candidates omit claim fields and never carry verified',
    sourceCandidates.length === 1 &&
      sourceCandidates[0].id === 'src-x' &&
      !('verification' in sourceCandidates[0]) &&
      !('confidence' in sourceCandidates[0]) &&
      sourceCandidates[0].title === 'A Title'
  );
}

// ---------------------------------------------------------------------------------------------
// Markdown vault
// ---------------------------------------------------------------------------------------------

function frontmatterOf(content: string): Record<string, unknown> {
  const lines = content.split(/\r?\n/);
  if (lines[0] !== '---') return {};
  let close = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i] === '---') {
      close = i;
      break;
    }
  }
  if (close === -1) return {};
  const parsed = parseYaml(lines.slice(1, close).join('\n'));
  return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
}

for (const [name, loaded] of Object.entries(datasets)) {
  const vault = exportMarkdownVault(loaded.resolved);
  assert(`${name}: vault emits one note per record`, vault.length === loaded.total, `${vault.length} vs ${loaded.total}`);
  assert(
    `${name}: vault paths are unique <kind>/<id>.md`,
    new Set(vault.map((file) => file.path)).size === vault.length &&
      vault.every((file) => /^[a-z-]+\/[a-z0-9-]+\.md$/.test(file.path))
  );
  assert(
    `${name}: every note has YAML frontmatter with kind and id or layer`,
    vault.every((file) => {
      if (!file.content.startsWith('---\n')) return false;
      const front = frontmatterOf(file.content);
      const pathParts = file.path.replace(/\.md$/, '').split('/');
      return front.kind === pathParts[0] && (front.id ?? front.layer) === pathParts[1] && front.ledger_kind === pathParts[0];
    })
  );
  assert(
    `${name}: every claim note links its sources with wikilinks`,
    vault
      .filter((file) => {
        const front = frontmatterOf(file.content);
        return Array.isArray(front.sources) && (front.sources as string[]).length > 0;
      })
      .every((file) => {
        const front = frontmatterOf(file.content);
        return (front.sources as string[]).every((sourceId) => file.content.includes(`[[${sourceId}]]`));
      })
  );
}

{
  const loaded = datasets.ruritania;
  const vault = exportMarkdownVault(loaded.resolved);
  const personFile = vault.find((file) => file.path === 'person/elena-varn.md');
  assert(
    'ruritania: person note carries summary, notes and source wikilinks',
    !!personFile &&
      personFile.content.includes('Career civil servant; appointed minister in March 2022.') &&
      personFile.content.includes('[[gazette-2022-decree-44]]')
  );
  const importedPerson = importMarkdownNote(personFile?.content ?? '');
  assert(
    'ruritania: Markdown note imports back with fields and no verified',
    importedPerson.id === 'elena-varn' &&
      importedPerson.name_en === 'Elena Varn' &&
      importedPerson.confidence === 'A' &&
      importedPerson.verification === 'unflagged' &&
      JSON.stringify(importedPerson.sources) === JSON.stringify(['gazette-2022-decree-44'])
  );

  const contractFile = vault.find((file) => file.path === 'contract/ctr-rail-concession-2024.md');
  const importedContract = importMarkdownNote(contractFile?.content ?? '');
  const contractFront = frontmatterOf(contractFile?.content ?? '');
  assert(
    'ruritania: contract note round-trips its colliding kind field',
    contractFront.kind === 'contract' &&
      contractFront.record_kind === 'concession' &&
      importedContract.kind === 'concession' &&
      importedContract.title_en === 'Rail concession award'
  );

  const handWritten = [
    '---',
    'kind: person',
    'id: test-note',
    'name_en: Test Note',
    'confidence: C',
    'verification: verified',
    'sources:',
    '  - gazette-2022-decree-44',
    '---',
    '',
    '# Test Note',
    '',
    'A hand written candidate paragraph.',
    ''
  ].join('\n');
  const importedHand = importMarkdownNote(handWritten);
  assert(
    'markdown import: hand written note parses frontmatter and body safely',
    importedHand.id === 'test-note' &&
      importedHand.name_en === 'Test Note' &&
      importedHand.verification === 'unflagged' &&
      importedHand.summary === 'A hand written candidate paragraph.' &&
      !('kind' in importedHand) &&
      !recorded(importedHand)
  );

  const withKind = importMarkdownNote(
    '---\nkind: concession\nid: ctr-demo\ntitle_en: Demo Contract\n---\n\nBody text.\n',
    { kind: 'contract' }
  );
  assert(
    'markdown import: options.kind keeps a differing record kind field',
    withKind.kind === 'concession' && withKind.id === 'ctr-demo' && withKind.title_en === 'Demo Contract'
  );

  const noFrontmatter = importMarkdownNote('# Title\n\nJust a body.\n', { kind: 'source' });
  assert(
    'markdown import: note without frontmatter falls back safely',
    noFrontmatter.note === 'Just a body.' && !('verification' in noFrontmatter)
  );

  const deepVault = exportMarkdownVault(datasets.deepslop.resolved);
  const deepNote = deepVault.find((file) => file.path === 'person/sam-altman.md');
  const importedDeep = importMarkdownNote(deepNote?.content ?? '');
  assert(
    'deepslop: deepslop person note imports back',
    importedDeep.id === 'sam-altman' &&
      importedDeep.verification === 'unflagged' &&
      !recorded(importedDeep)
  );
  const extraNote = deepVault.find((file) => file.path.startsWith('model-release/'));
  const importedExtra = importMarkdownNote(extraNote?.content ?? '');
  assert(
    'deepslop: extra deployment kind note imports back cleanly',
    !!extraNote && typeof importedExtra.id === 'string' && !('ledger_kind' in importedExtra) && !recorded(importedExtra)
  );
}

// ---------------------------------------------------------------------------------------------
// CSL-JSON and BibTeX
// ---------------------------------------------------------------------------------------------

for (const [name, loaded] of Object.entries(datasets)) {
  const sources = loaded.records.source as unknown as Record<string, unknown>[];
  const csl = exportCslJson(sources);
  assert(`${name}: CSL export holds every source`, csl.length === sources.length);
  assert(
    `${name}: every CSL item has title, publisher and id`,
    csl.every(
      (item) =>
        typeof item.id === 'string' &&
        typeof item.title === 'string' &&
        typeof item.publisher === 'string' &&
        typeof item.type === 'string'
    )
  );
  const bibtex = exportBibtex(sources);
  const entryCount = (bibtex.match(/@misc\{/g) ?? []).length;
  assert(`${name}: BibTeX emits one entry per source`, entryCount === sources.length, `${entryCount} vs ${sources.length}`);
  assert(
    `${name}: BibTeX output has title and url fields`,
    bibtex.includes('title = {') && bibtex.includes('url = {')
  );
  const imported = importCslJson(csl);
  assert(
    `${name}: CSL import maps every item and never emits verified`,
    imported.length === sources.length &&
      imported.every(
        (record) =>
          typeof record.id === 'string' &&
          typeof record.title === 'string' &&
          record.title.length >= 3 &&
          typeof record.publisher === 'string' &&
          typeof record.url === 'string' &&
          /^https?:\/\//.test(record.url) &&
          !('verification' in record)
      ) &&
      !recorded(imported)
  );
  assert(
    `${name}: CSL round-trip keeps source ids and titles`,
    imported.every((record, index) => {
      const original = sources[index];
      return record.id === original.id && record.title === original.title && record.publisher === original.publisher;
    })
  );
}

{
  const csl = exportCslJson(datasets.ruritania.records.source as unknown as Record<string, unknown>[]);
  const first = csl[0];
  assert(
    'ruritania: CSL item maps date-parts, URL, language and note',
    first.id === 'gazette-2022-decree-44' &&
      first.type === 'webpage' &&
      first.URL === 'https://example.invalid/gazette/2022/decree-44' &&
      first.language === 'en' &&
      JSON.stringify(first.issued) === JSON.stringify({ 'date-parts': [[2022, 3, 15]] }) &&
      typeof first.note === 'string' &&
      first.note.includes('tier 1')
  );

  const bibtex = exportBibtex(datasets.ruritania.records.source as unknown as Record<string, unknown>[]);
  assert(
    'ruritania: BibTeX entry carries key, year, publisher and URL',
    bibtex.includes('@misc{gazette-2022-decree-44,') &&
      bibtex.includes('year = {2022}') &&
      bibtex.includes('publisher = {Ruritanian Gazette}') &&
      bibtex.includes('url = {https://example.invalid/gazette/2022/decree-44}')
  );

  const handItems: Record<string, unknown>[] = [
    {
      id: 'csl-1',
      type: 'article',
      title: 'A Very Short',
      author: [{ family: 'Author', given: 'A' }],
      issued: { 'date-parts': [[2024]] },
      URL: 'https://example.invalid/article',
      language: 'fr-FR',
      note: 'imported item',
      verification: 'verified'
    },
    {
      id: 'csl-2',
      title: 'No URL Item',
      publisher: 'P',
      issued: { 'date-parts': [[2023, 7]] },
      tier: '2'
    },
    { id: 'csl-3', title: 'X', publisher: 'Y' }
  ];
  const importedHand = importCslJson(handItems);
  assert(
    'csl import: defaults dates, authors, language and placeholder URLs',
    importedHand.length === 3 &&
      importedHand[0].id === 'csl-1' &&
      importedHand[0].publisher === 'Author' &&
      importedHand[0].date === '2024' &&
      importedHand[0].lang === 'fr' &&
      importedHand[0].url === 'https://example.invalid/article' &&
      importedHand[0].note === 'imported item' &&
      importedHand[1].date === '2023-07' &&
      importedHand[1].url === 'https://example.invalid/csl/csl-2' &&
      importedHand[1].tier === 2 &&
      (importedHand[2].title as string).length >= 3 &&
      (importedHand[2].publisher as string).length >= 2 &&
      importedHand.every((record) => !('verification' in record))
  );
}

// ---------------------------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------------------------

if (failures > 0) {
  console.error(`\n  ✗ interop: ${failures} failure(s), ${passes} passed\n`);
  process.exit(1);
}

console.log(`\n  ✓ interop: ${passes} passed, 0 failures\n`);
