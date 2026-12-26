/**
 * interop/index.ts: DeepEpisteme's external interoperability layer.
 *
 * Pure, zero-new-dependency adapters between DeepEpisteme corpora and the
 * tools an investigative or research team already uses: OCCRP Aleph /
 * OpenSanctions (FollowTheMoney NDJSON), Schema.org + PROV-O JSON-LD, CSV
 * and TSV, Obsidian / Markdown vaults, and Zotero / Pandoc CSL-JSON and
 * BibTeX.
 */

export * from './ftm.ts';
export * from './jsonld.ts';
export * from './csv.ts';
export * from './markdown.ts';
export * from './csl.ts';
