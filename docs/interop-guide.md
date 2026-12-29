# Ecosystem Interoperability and Schema Guide

DeepEpisteme stores canonical corpora as hand-authored YAML under `data/`. To work with existing newsroom, OSINT, academic, and personal knowledge tools, the engine provides zero-dependency converters (`deepepisteme/interop`), Draft 2020-12 JSON Schema generation (`deepepisteme schema`), non-TypeScript deployment manifests, and a Python client (`bindings/python/`).

## Epistemic Safety Invariants

1. **Imports never touch canonical `data/*.yaml`.** `deepepisteme import` writes candidate records to `data/contrib/` (or an explicit path outside `data/`) and refuses to overwrite canonical files.
2. **Imports never fabricate human verification.** No importer emits `verification: verified` (rule V33 reserves that flag for human source-check reviews).
3. **Zero new runtime dependencies.** Every converter uses Node built-ins, `yaml`, and existing engine modules.

## Compiled Packaging and Non-TypeScript Deployments

`npm run build:pkg` compiles `src/` into ESM JavaScript and `.d.ts` type declarations under `dist/js/`. Published packages and local builds run natively in Node.js (and standard bundlers) without `tsx`.

Deployment directories may define their configuration in any of:

- `deployment.ts`
- `deployment.mjs` or `deployment.js`
- `deployment.json`
- `deployment.yaml` or `deployment.yml`

## JSON Schema Generation

Generate Draft 2020-12 JSON Schemas for every registered kind (including custom `extraKinds`):

```bash
deepepisteme schema ./my-corpus --out ./my-corpus/schemas
```

This writes `<kind>.schema.json` per kind plus `index.json` containing a ready-to-use `vscodeYamlSchemas` map for `.vscode/settings.json` (`yaml.schemas`).

`--format ontology` and `--format shacl` emit the deployment's deterministic ontology contract and JSON-LD SHACL shapes graph (to stdout, or to `--out <path>`):

```bash
deepepisteme schema ./my-corpus --format ontology --out ontology.json
deepepisteme schema ./my-corpus --format shacl --out shapes.jsonld
```

Programmatic API (`deepepisteme/ops`):

```js
import {
  exportOntology,
  exportShacl,
  generateDeploymentSchemas,
  writeDeploymentSchemas
} from 'deepepisteme/ops';
```

## Exporting Corpora

```bash
# FollowTheMoney NDJSON (OCCRP Aleph / OpenSanctions)
deepepisteme export ./my-corpus --format ftm --out corpus.ftm.jsonl

# Schema.org + W3C PROV-O JSON-LD
deepepisteme export ./my-corpus --format jsonld --out corpus.jsonld

# CSV / TSV for a specific record kind
deepepisteme export ./my-corpus --format csv --kind person --out people.csv
deepepisteme export ./my-corpus --format tsv --kind event --out events.tsv

# Obsidian / Markdown vault with YAML frontmatter and [[wikilinks]]
deepepisteme export ./my-corpus --format markdown --out ./vault

# Academic citations (Zotero / Pandoc / LaTeX)
deepepisteme export ./my-corpus --format csl --out sources.csl.json
deepepisteme export ./my-corpus --format bibtex --out sources.bib
```

On the development branch after 2.5.0, `export` runs the same full corpus check as `deepepisteme check` before writing or emitting anything. If the check reports any error, `export` prints the findings to stderr, writes no file, directory, or stdout data, and exits `1`. Warnings are printed to stderr and do not block export, so stdout stays clean for machine-readable formats. Invalid options still exit `2`.

This applies to every output format. Scripts that used `export` to inspect an invalid draft should run `deepepisteme check` first and fix the reported errors. Library callers that need to serialize a draft can call `engine.check(raw, register)` or `engine.parse(raw, register)` and inspect the findings before passing records to the `deepepisteme/interop` serializers directly. Those serializers do not enforce corpus validation.

## Importing Candidate Records

```bash
deepepisteme import ./my-corpus --format ftm --in entities.ftm.jsonl --out ./my-corpus/data/contrib/ftm.yaml
deepepisteme import ./my-corpus --format csv --kind person --in people.csv --source src-registry-2026
deepepisteme import ./my-corpus --format markdown --in note.md --kind event
deepepisteme import ./my-corpus --format csl --in references.csl.json
```

Promote vetted candidates into canonical `data/*.yaml` via `engine.splicer` after editorial review.

## Python Client

A zero-dependency Python 3.10+ package lives under `bindings/python/` and wraps the standalone `deepepisteme-kernel` Rust CLI binary. See [bindings/python/README.md](../bindings/python/README.md).
