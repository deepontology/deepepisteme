# Bolting DeepEpisteme onto an Existing Knowledge Graph

DeepEpisteme is a deterministic, offline-verifiable compiler for evidence-graded claims and their time intervals. It turns hand-authored YAML ledgers into checked records and file formats that other systems can consume.

It is not a graph database, not a triple store, not a reasoner, and not a replacement for Neo4j, RDF4J, Oxigraph, or your investigative stack. It also does not fetch or merge arbitrary records on its own. It compiles a corpus, marks how well each claim is supported, and exports that corpus to formats that graph stores, notebooks, and agents already read.

In practice, DeepEpisteme sits on one side of the stack: you keep canonical entities, edges, and queries where they are, and add the epistemic fields (confidence, basis, verification, source lineage, interval bounds) on top.

## Inspect the logical contract

Version `2.5.0` (published on npm from tag `v2.5.0`, commit `5a97183`) introduced ontology and experimental SHACL export and `V37` structural entity checks. It does not check citations inside `event.contested[]`, does not run full corpus validation in `deepepisteme export`, and omits relationship endpoints in JSON-LD. Version `2.5.1` adds contested event citation validation, fail-closed `export` validation, and JSON-LD relationship endpoints (`de:from`, `de:to`, `de:type`, and unique `de:fromEntity` / `de:toEntity` links).

Every deployment has a machine-readable contract. Two new `deepepisteme schema` formats expose it without reading TypeScript source.

```bash
# Ontology contract as JSON (stdout, or --out <file>)
npx deepepisteme schema ./my-corpus --format ontology
npx deepepisteme schema ./my-corpus --format ontology --out contract/ontology.json

# JSON-LD SHACL shapes graph (stdout, or --out <file>)
npx deepepisteme schema ./my-corpus --format shacl
npx deepepisteme schema ./my-corpus --format shacl --out contract/shapes.jsonld

# Existing Draft 2020-12 JSON Schema directory (default format)
npx deepepisteme schema ./my-corpus --out schemas
```

Both exports are deterministic: the same deployment produces byte-identical JSON on every run.

The ontology contract (`deepepisteme.ontology/1.0`) lists:

- deployment name, cutoff, and whether the atlas layer is enabled (`mode`)
- claim-envelope axes: confidence grades `A` to `D`, the basis ladder (`documented`, `reported`, `inferred`, `unsubstantiated`), verification states, and source tiers `1` to `5`
- temporal grammar: date tokens (`YYYY`, `YYYY-MM`, `YYYY-MM-DD`, `~`, `<=`, `>=`, `?`, `ongoing`, `verified:<date>`), plus the certainty and possibility semantics and the 90-day `ongoing` confirmation window
- every registered kind, sorted, with its layer, YAML file, claim/source/dating flags, required fields, and property names derived from its schema
- every deployment relationship type, sorted, with its direction (`directed`, `symmetric`, `contextual`) and allowed `fromKinds` and `toKinds` (including deployment `edgeEndpoints` overrides)
- every registered rule in register order, with id, layer, severity, stage, and title

The SHACL export (`deepepisteme.shacl/1.0`) is a JSON-LD shapes graph. It maps each record kind to a `sh:NodeShape` whose `sh:targetClass` matches the JSON-LD exporter's Schema.org, PROV-O, and `de:` classes. Required fields appear as `sh:minCount: 1`, and the core claim-envelope and relationship fields carry `sh:datatype`, `sh:in`, `sh:minLength`, and `sh:pattern` constraints.

Programmatic callers can use `exportOntology(engine)` and `exportShacl(engine, { baseUri })` from `deepepisteme/ops`.

## Export into external graph stores

The engine's writers target common ingestion paths:

```bash
# Schema.org + W3C PROV-O JSON-LD for RDF stores and JSON-LD loaders
npx deepepisteme export ./my-corpus --format jsonld --out corpus.jsonld

# FollowTheMoney NDJSON for OCCRP Aleph, OpenSanctions, or similar tools
npx deepepisteme export ./my-corpus --format ftm --out corpus.ftm.jsonl

# Per-kind CSV or TSV for warehouses, notebooks, and spreadsheets
npx deepepisteme export ./my-corpus --format csv --kind relationship --out relationships.csv
npx deepepisteme export ./my-corpus --format tsv --kind source --out sources.tsv

# Markdown vault with YAML frontmatter and [[wikilinks]]
npx deepepisteme export ./my-corpus --format markdown --out ./vault

# Citable release tree with the full evidence graph
npx deepepisteme release-tree ./my-corpus --release 2026.12 --out release/v1/2026.12
npx deepepisteme release-verify release
```

What lands where:

- **JSON-LD**: one `@graph` node per record with a stable IRI, `schema:` type, `schema:name` and date properties, `prov:wasDerivedFrom` source links, and `de:` fields for `id`, `kind`, `confidence`, `basis`, `verification`, and provenance notes. The inline `@context` needs no remote loader. Relationship nodes preserve the authored IDs in `de:from` and `de:to` and the relation in `de:type`. When an endpoint identifies a single exported entity, `de:fromEntity` or `de:toEntity` links to its `@id`. Missing or ambiguous endpoints have no inferred link.
- **FollowTheMoney**: entities mapped to FTM schemas with source and confidence annotations, ready for investigative graph import.
- **Release tree**: per-record wrapper documents split into claim, envelope, and derived sections, plus `bulk/evidence-graph.jsonl.gz` containing record, source, passage, and decision nodes with `cites`, `rests_on`, `passage_of`, `republished_by`, `disputes`, `supports`, and `decided` edges. This is the richest export when you want an evidence graph rather than only records. `manifest.json` and `SHA256SUMS` make the tree verifiable offline with `release-verify`.
- **CSV / TSV**: flat per-kind tables, convenient for loading into Neo4j with `LOAD CSV` or into a warehouse.
- **Markdown**: a notes vault for human review tools and personal knowledge bases.
- **SHACL** is experimental. The shapes describe authoring fields that can be absent or mapped differently in JSON-LD. Several record kinds also share a target class. Use the engine's `check` command for publication decisions until the shapes have been tested against the exported nodes in an independent validator.

A typical flow is: author records in DeepEpisteme, run `check` and `release-tree`, load JSON-LD or `evidence-graph.jsonl.gz` into the graph store, and keep the ontology and SHACL files alongside the data so downstream consumers agree on the meaning of `confidence`, `basis`, `direction`, and relation endpoints.

## AI agents and MCP

Agents should read the corpus through the MCP server rather than editing YAML directly:

```bash
npx deepepisteme mcp ./my-corpus
```

The server speaks stdio JSON-RPC 2.0 and exposes:

- Tools: `corpus_summary`, `corpus_check`, `corpus_reload`, `corpus_search`, `record_get`, `claim_slots`, `propose_candidate`, `graph_neighbors`, `graph_paths`, and `graph_subgraph`.
- Resources: `deepepisteme://summary`, `deepepisteme://kinds`, and `deepepisteme://record/<kind>/<id>`.

All inspection tools are read-only. `propose_candidate` is the only write path: it validates a candidate document and writes YAML strictly inside `<deployment>/data/contrib/`. It rejects path traversal, rejects records claiming `verification: verified` (rule V33), and never modifies canonical `data/*.yaml` files. A human editor or the Editor agent promotes vetted candidates into canonical YAML through `engine.splicer` after review.

Because every query returns records with their derived basis, resolved interval, and source links, an agent can distinguish documented facts from reports and inferences without guessing from prose. See [docs/mcp-guide.md](mcp-guide.md) for the full tool reference and client configuration.
