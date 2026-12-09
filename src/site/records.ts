/**
 * site/records.ts: zero-JS per-record HTML pages with JSON twins.
 *
 * For every record in a built dataset this writes a crawlable archival
 * page at e/<slug>/index.html plus a pretty JSON twin at e/<slug>.json,
 * a compact records-index.json for agent discovery, and a sitemap.xml.
 * Every value interpolated into HTML passes through escapeHtml, and every
 * href through safeHref. There is no script anywhere in the output.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { escapeHtml, safeHref, type SiteConfig } from './config.ts';

export interface SiteDatasetMeta {
  jurisdiction: string;
  generated: string;
  counts: Record<string, number>;
  datasetHash: string;
  layers?: readonly string[];
  bbox?: { lonMin: number; lonMax: number; latMin: number; latMax: number };
  indexWeights?: { discount: Readonly<Record<string, number>> };
}

export interface SiteDataset {
  meta: SiteDatasetMeta;
  [kind: string]: SiteDatasetMeta | unknown[];
}

export interface RecordSummary {
  id: string;
  kind: string;
  title: string;
  basis?: string;
  confidence?: string;
  verification?: string;
  url: string;
  jsonUrl: string;
}

interface PageEntry {
  kind: string;
  record: Record<string, unknown>;
  id: string;
  slug: string;
}

const REF_FIELDS: readonly string[] = [
  'holder',
  'role',
  'institution',
  'from',
  'to',
  'actors',
  'institutions',
  'lab',
  'filer',
  'model',
  'entity',
  'company'
];

const TITLE_FIELDS: readonly string[] = [
  'name_en',
  'title_en',
  'legal_name_en',
  'name',
  'title',
  'label',
  'question',
  'description',
  'summary',
  'id'
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
}

function sanitizeSlug(value: string): string {
  const cleaned = value
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+/, '')
    .replace(/-+$/, '');
  return cleaned.length > 0 ? cleaned : 'record';
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value ?? '');
  } catch {
    return String(value ?? '');
  }
}

/** A short human title for a record, from the first identifying field present. */
export function titleOfRecord(record: Record<string, unknown>, kind: string): string {
  for (const field of TITLE_FIELDS) {
    const value = asString(record[field]);
    if (value !== undefined) return value;
    const numeric = record[field];
    if (typeof numeric === 'number' && Number.isFinite(numeric)) return String(numeric);
  }
  return kind.length > 0 ? kind : 'Untitled';
}

function collectIds(value: unknown, out: string[], seen: Set<string>): void {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.length > 0 && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectIds(item, out, seen);
    return;
  }
  if (isRecord(value)) {
    const nested = asString(value.id);
    if (nested !== undefined && !seen.has(nested)) {
      seen.add(nested);
      out.push(nested);
    }
  }
}

function extractRefs(record: Record<string, unknown>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const field of REF_FIELDS) collectIds(record[field], out, seen);
  return out;
}

function extractSourceIds(record: Record<string, unknown>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  collectIds(record.sources, out, seen);
  return out;
}

function valueToText(value: unknown): string {
  if (value === null || value === undefined) return '-';
  if (typeof value === 'string') return value.length > 0 ? value : '-';
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) {
    if (value.length === 0) return '-';
    return value.map((item) => valueToText(item)).join(', ');
  }
  return safeJson(value);
}

function formatMs(value: unknown): string | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? new Date(value).toISOString().slice(0, 10)
    : undefined;
}

function intervalSection(record: Record<string, unknown>): string {
  const interval = isRecord(record.interval) ? record.interval : undefined;
  const parts: string[] = [];

  if (interval !== undefined) {
    const raw = isRecord(interval.raw) ? interval.raw : undefined;
    const rawStart = asString(raw?.start) ?? asString(interval.start);
    const rawEnd = asString(raw?.end) ?? asString(interval.end);
    const startEarliest = formatMs(interval.startEarliest);
    const startLatest = formatMs(interval.startLatest);
    const endEarliest = formatMs(interval.endEarliest);
    const endLatest = formatMs(interval.endLatest);
    const status = asString(interval.status);
    const startPrecision = asString(interval.startPrecision);
    const endPrecision = asString(interval.endPrecision);

    if (rawStart !== undefined || rawEnd !== undefined) {
      parts.push(
        `${rawStart !== undefined ? escapeHtml(rawStart) : '?'} to ${rawEnd !== undefined ? escapeHtml(rawEnd) : '?'}`
      );
    }
    if (startEarliest !== undefined && startLatest !== undefined && startEarliest !== startLatest) {
      parts.push(`starts ${escapeHtml(startEarliest)} to ${escapeHtml(startLatest)}`);
    } else if (startLatest !== undefined) {
      parts.push(`starts ${escapeHtml(startLatest)}`);
    }
    if (endEarliest !== undefined && endLatest !== undefined && endEarliest !== endLatest) {
      parts.push(`ends ${escapeHtml(endEarliest)} to ${escapeHtml(endLatest)}`);
    } else if (endLatest !== undefined) {
      parts.push(`ends ${escapeHtml(endLatest)}`);
    }
    if (status !== undefined) parts.push(`status: ${escapeHtml(status)}`);
    if (startPrecision !== undefined) parts.push(`start precision: ${escapeHtml(startPrecision)}`);
    if (endPrecision !== undefined) parts.push(`end precision: ${escapeHtml(endPrecision)}`);
    if (interval.trimmed === true) parts.push('end trimmed at the dataset cutoff');
    if (interval.startClamped === true) parts.push('start clamped to the resolved end');
    const lastObserved = formatMs(interval.lastObserved);
    if (lastObserved !== undefined) parts.push(`last observed ${escapeHtml(lastObserved)}`);
  } else {
    const start = asString(record.start);
    const end = asString(record.end);
    if (start !== undefined || end !== undefined) {
      parts.push(`${start !== undefined ? escapeHtml(start) : '?'} to ${end !== undefined ? escapeHtml(end) : '?'}`);
      const status = asString(record.status);
      if (status !== undefined) parts.push(`status: ${escapeHtml(status)}`);
    }
  }

  if (parts.length === 0) return '';
  return `<section class="interval-display resolved-interval" aria-label="Dates"><h2>Dates</h2><p>${parts.join('; ')}</p></section>`;
}

function factsSection(record: Record<string, unknown>): string {
  const rows = Object.entries(record)
    .map(
      ([key, value]) =>
        `<tr><th scope="row">${escapeHtml(key)}</th><td>${escapeHtml(valueToText(value))}</td></tr>`
    )
    .join('\n');
  return `<section aria-label="Facts"><h2>Facts</h2><table class="attributes-table facts-grid"><tbody>\n${rows}\n</tbody></table></section>`;
}

function textField(record: Record<string, unknown>, field: string): string | undefined {
  const value = record[field];
  if (typeof value === 'string' && value.trim().length > 0) return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
}

function sourcesSection(
  citedIds: readonly string[],
  sourceById: ReadonlyMap<string, Record<string, unknown>>,
  slugByKindId: ReadonlyMap<string, string>
): string {
  if (citedIds.length === 0) return '';
  const cards = citedIds
    .map((sourceId) => {
      const source = sourceById.get(sourceId);
      const slug = slugByKindId.get(`source:${sourceId}`);
      const pageHref = slug !== undefined ? `/e/${slug}/` : `#${escapeHtml(sourceId)}`;
      const title =
        source !== undefined ? titleOfRecord(source, 'source') : sourceId;
      const tier = source !== undefined ? textField(source, 'tier') : undefined;
      const publisher = source !== undefined ? textField(source, 'publisher') : undefined;
      const date = source !== undefined ? textField(source, 'date') : undefined;
      const lang = source !== undefined ? textField(source, 'lang') : undefined;
      const excerpt =
        source !== undefined ? (textField(source, 'excerpt') ?? textField(source, 'note')) : undefined;
      const url = source !== undefined ? textField(source, 'url') : undefined;
      const archiveUrl = source !== undefined ? textField(source, 'archive_url') : undefined;
      const missing = source === undefined ? ' source-missing' : '';
      const tierPill =
        tier !== undefined
          ? `<span class="tier-pill tier-${escapeHtml(tier)}">Tier ${escapeHtml(tier)}</span>`
          : '';
      const metaParts = [
        publisher !== undefined ? escapeHtml(publisher) : undefined,
        date !== undefined ? `<span class="date">${escapeHtml(date)}</span>` : undefined,
        lang !== undefined ? escapeHtml(lang) : undefined
      ].filter((part): part is string => part !== undefined);
      const urlHtml =
        url !== undefined
          ? `<p class="source-url"><a href="${escapeHtml(safeHref(url))}" rel="noreferrer noopener">${escapeHtml(url)}</a></p>`
          : '';
      const archiveHtml =
        archiveUrl !== undefined
          ? `<p class="source-url"><a href="${escapeHtml(safeHref(archiveUrl))}" rel="noreferrer noopener">Archived copy</a></p>`
          : '';
      const excerptHtml =
        excerpt !== undefined ? `<p>${escapeHtml(excerpt)}</p>` : '';
      const missingNote =
        source === undefined ? '<p class="source-missing">Cited source not present in this dataset.</p>' : '';
      const metaHtml = metaParts.length > 0 ? `<p class="source-publisher">${metaParts.join(' · ')}</p>` : '';
      return `<article class="source-card citation-card${missing}"><p>${tierPill}<span class="record-id">${escapeHtml(sourceId)}</span></p><h3><a href="${escapeHtml(safeHref(pageHref))}">${escapeHtml(title)}</a></h3>${metaHtml}${excerptHtml}${urlHtml}${archiveHtml}${missingNote}</article>`;
    })
    .join('\n');
  return `<section aria-label="Sources"><h2>Sources</h2><div class="sources-list source-list">\n${cards}\n</div></section>`;
}

function disputesSection(record: Record<string, unknown>): string {
  const disputes = Array.isArray(record.disputes) ? record.disputes.filter(isRecord) : [];
  if (disputes.length === 0) return '';
  const cards = disputes
    .map((dispute) => {
      const claim = textField(dispute, 'claim') ?? '-';
      const heldBy = textField(dispute, 'held_by');
      const source = textField(dispute, 'source');
      const assessment = textField(dispute, 'assessment');
      const status = textField(dispute, 'status');
      const resolvedBy = textField(dispute, 'resolved_by');
      const resolvedAt = textField(dispute, 'resolved_at');
      const lines = [
        heldBy !== undefined ? `<p class="dispute-held-by">Held by ${escapeHtml(heldBy)}</p>` : '',
        source !== undefined ? `<p>Source: <span class="record-id">${escapeHtml(source)}</span></p>` : '',
        assessment !== undefined ? `<p>${escapeHtml(assessment)}</p>` : '',
        status !== undefined ? `<p>Status: ${escapeHtml(status)}</p>` : '',
        resolvedBy !== undefined ? `<p>Resolved by ${escapeHtml(resolvedBy)}</p>` : '',
        resolvedAt !== undefined ? `<p>Resolved at <span class="date">${escapeHtml(resolvedAt)}</span></p>` : ''
      ].join('');
      return `<article class="dispute-card dispute-box"><h3 class="dispute-claim">${escapeHtml(claim)}</h3>${lines}</article>`;
    })
    .join('\n');
  return `<section aria-label="Disputes"><h2>Preserved disputes</h2><p>Disagreements are kept beside the claim, not edited away.</p><div class="disputes disputes-grid preserved-disputes">\n${cards}\n</div></section>`;
}

function reviewSection(record: Record<string, unknown>): string {
  if (!isRecord(record.review)) return '';
  const review = record.review;
  const by = textField(review, 'by');
  const date = textField(review, 'date');
  const method = textField(review, 'method');
  const note = textField(review, 'note');
  const actor = textField(review, 'actor');
  const parts = [
    by !== undefined ? `by ${escapeHtml(by)}` : undefined,
    date !== undefined ? `<span class="date">${escapeHtml(date)}</span>` : undefined,
    method !== undefined ? escapeHtml(method) : undefined,
    actor !== undefined ? escapeHtml(actor) : undefined
  ].filter((part): part is string => part !== undefined);
  const noteHtml = note !== undefined ? `<p>${escapeHtml(note)}</p>` : '';
  return `<section aria-label="Review"><h2>Review</h2><div class="review-stamp review"><span class="stamp-title">Reviewed</span>${parts.length > 0 ? `<p>${parts.join(' · ')}</p>` : ''}${noteHtml}</div></section>`;
}

function linkList(
  heading: string,
  entries: readonly PageEntry[]
): string {
  if (entries.length === 0) return '';
  const items = entries
    .map((entry) => {
      const title = titleOfRecord(entry.record, entry.kind);
      return `<li><a href="${escapeHtml(safeHref(`/e/${entry.slug}/`))}">${escapeHtml(title)}</a> <span class="record-kind">${escapeHtml(entry.kind)}</span> <span class="record-id">${escapeHtml(entry.id)}</span></li>`;
    })
    .join('\n');
  return `<h3>${escapeHtml(heading)}</h3><ul>\n${items}\n</ul>`;
}

function connectedSection(
  referencing: readonly PageEntry[],
  outgoing: readonly PageEntry[]
): string {
  const referencedBy = linkList('Referenced by', referencing);
  const references = linkList('References', outgoing);
  if (referencedBy.length === 0 && references.length === 0) return '';
  return `<section class="connected-records connected-list" aria-label="Connected records"><h2>Connected records</h2>${referencedBy}${references}</section>`;
}

interface RenderArgs {
  entry: PageEntry;
  config: SiteConfig;
  datasetHash: string;
  sourcesSectionHtml: string;
  referencing: readonly PageEntry[];
  outgoing: readonly PageEntry[];
}

function renderRecordPage(args: RenderArgs): string {
  const { entry, config, datasetHash } = args;
  const record = entry.record;
  const title = titleOfRecord(record, entry.kind);
  const description =
    textField(record, 'summary') ??
    textField(record, 'description') ??
    textField(record, 'statement') ??
    config.subtitle ??
    config.tagline ??
    config.title;
  const originBase = (config.origin ?? '').replace(/\/+$/, '');
  const canonical = `${originBase}/e/${entry.slug}/`;
  const navItems = (config.nav ?? [])
    .map(
      (item) =>
        `<a href="${escapeHtml(safeHref(item.href))}">${escapeHtml(item.label)}</a>`
    )
    .join('');
  const nav = navItems.length > 0 ? navItems : '<a href="/">Home</a>';
  const basis = asString(record.basis);
  const confidence = asString(record.confidence);
  const verification = asString(record.verification);
  const badges = [
    basis !== undefined
      ? `<span class="badge badge-basis-${escapeHtml(basis)} basis-${escapeHtml(basis)}"><span class="dot dot-${escapeHtml(basis)}" aria-hidden="true"></span>Basis: ${escapeHtml(basis)}</span>`
      : '',
    confidence !== undefined
      ? `<span class="badge">Confidence: ${escapeHtml(confidence)}</span>`
      : '',
    verification !== undefined
      ? `<span class="badge">Verification: ${escapeHtml(verification)}</span>`
      : ''
  ].join('');
  const badgesHtml =
    badges.length > 0 ? `<div class="badges record-badges">${badges}<span class="badge">Kind: ${escapeHtml(entry.kind)}</span></div>` : `<div class="badges record-badges"><span class="badge">Kind: ${escapeHtml(entry.kind)}</span></div>`;
  const ledeText = textField(record, 'summary') ?? textField(record, 'description');
  const ledeHtml =
    ledeText !== undefined && ledeText !== title
      ? `<p class="lede summary">${escapeHtml(ledeText)}</p>`
      : '';
  const hashHtml =
    datasetHash.length > 0
      ? `<p><span class="dataset-hash hash-pill"><span class="hash-label">Dataset</span> <span class="hash">${escapeHtml(datasetHash)}</span></span></p>`
      : '';
  const footerNote =
    config.footerNote !== undefined
      ? `<p>${escapeHtml(config.footerNote)}</p>`
      : '';
  const licenseText = config.license.length > 0 ? `<p>Licence: ${escapeHtml(config.license)}</p>` : '';

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} - ${escapeHtml(config.title)}</title>
<meta name="description" content="${escapeHtml(description)}">
<meta property="og:title" content="${escapeHtml(title)}">
<meta property="og:description" content="${escapeHtml(description)}">
<meta property="og:type" content="article">
<meta property="og:url" content="${escapeHtml(canonical)}">
<link rel="canonical" href="${escapeHtml(canonical)}">
<link rel="stylesheet" href="../../assets/style.css">
</head>
<body>
<header class="site-header top-header"><div class="header-inner masthead-inner"><a class="site-title brand" href="/">${escapeHtml(config.title)}</a><nav class="site-nav top-nav" aria-label="Site">${nav}</nav></div></header>
<main class="wrap container site-main record-detail archival-detail detail">
<nav class="breadcrumb breadcrumbs" aria-label="Breadcrumb"><a href="/">Home</a><span aria-hidden="true">/</span><span>${escapeHtml(entry.kind)}</span><span aria-hidden="true">/</span><span class="record-id">${escapeHtml(entry.id)}</span></nav>
<p class="eyebrow">${escapeHtml(entry.kind)}</p>
<h1 class="record-title">${escapeHtml(title)}</h1>
<p class="record-id">${escapeHtml(entry.id)}</p>
${badgesHtml}
${ledeHtml}
${intervalSection(record)}
${factsSection(record)}
${args.sourcesSectionHtml}
${disputesSection(record)}
${reviewSection(record)}
${connectedSection(args.referencing, args.outgoing)}
<p><a class="json-link raw-link" href="../${escapeHtml(entry.slug)}.json">Raw JSON</a></p>
${hashHtml}
</main>
<footer class="site-footer"><p>${escapeHtml(config.title)}</p>${licenseText}${footerNote}</footer>
</body>
</html>
`;
}

function uniqueEntries(
  entries: readonly PageEntry[],
  exclude: PageEntry
): PageEntry[] {
  const seen = new Set<string>([`${exclude.kind}:${exclude.id}`]);
  const out: PageEntry[] = [];
  for (const entry of entries) {
    const key = `${entry.kind}:${entry.id}:${entry.slug}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (entry.kind === exclude.kind && entry.id === exclude.id) continue;
    out.push(entry);
  }
  return out;
}

/**
 * Write every record page, JSON twin, the discovery index and the sitemap
 * for one built dataset. Returns the summary index in dataset order.
 */
export function writeRecordPages(
  dataset: SiteDataset,
  config: SiteConfig,
  outDir: string
): { count: number; index: RecordSummary[] } {
  const meta = isRecord(dataset.meta) ? dataset.meta : {};
  const datasetHash = textField(meta, 'datasetHash') ?? '';
  const jurisdiction = textField(meta, 'jurisdiction') ?? config.title;

  const sourceById = new Map<string, Record<string, unknown>>();
  const rawSources = (dataset as Record<string, unknown>).source;
  if (Array.isArray(rawSources)) {
    for (const item of rawSources) {
      if (!isRecord(item)) continue;
      const id = asString(item.id);
      if (id !== undefined && !sourceById.has(id)) sourceById.set(id, item);
    }
  }

  const preliminary: { kind: string; record: Record<string, unknown>; id: string }[] = [];
  const kindsById = new Map<string, Set<string>>();
  for (const [kind, list] of Object.entries(dataset)) {
    if (kind === 'meta' || !Array.isArray(list)) continue;
    for (const item of list) {
      if (!isRecord(item)) continue;
      const id = asString(item.id);
      if (id === undefined) continue;
      preliminary.push({ kind, record: item, id });
      const kinds = kindsById.get(id) ?? new Set<string>();
      kinds.add(kind);
      kindsById.set(id, kinds);
    }
  }

  const usedSlugs = new Map<string, number>();
  const entries: PageEntry[] = preliminary.map((item) => {
    const shared = (kindsById.get(item.id)?.size ?? 0) > 1;
    const base = shared
      ? `${sanitizeSlug(item.kind)}--${sanitizeSlug(item.id)}`
      : sanitizeSlug(item.id);
    const seenCount = usedSlugs.get(base) ?? 0;
    usedSlugs.set(base, seenCount + 1);
    const slug = seenCount === 0 ? base : `${base}-${seenCount + 1}`;
    return { kind: item.kind, record: item.record, id: item.id, slug };
  });

  const slugByKindId = new Map<string, string>();
  const entriesById = new Map<string, PageEntry[]>();
  for (const entry of entries) {
    const key = `${entry.kind}:${entry.id}`;
    if (!slugByKindId.has(key)) slugByKindId.set(key, entry.slug);
    const list = entriesById.get(entry.id) ?? [];
    list.push(entry);
    entriesById.set(entry.id, list);
  }

  const reverseById = new Map<string, PageEntry[]>();
  for (const entry of entries) {
    for (const refId of extractRefs(entry.record)) {
      const list = reverseById.get(refId) ?? [];
      if (!list.includes(entry)) list.push(entry);
      reverseById.set(refId, list);
    }
  }

  const eDir = join(outDir, 'e');
  mkdirSync(eDir, { recursive: true });

  const index: RecordSummary[] = [];
  for (const entry of entries) {
    const citedIds = extractSourceIds(entry.record);
    const resolvedSources = citedIds
      .map((sourceId) => sourceById.get(sourceId))
      .filter((source): source is Record<string, unknown> => source !== undefined);
    const outgoingRaw: PageEntry[] = [];
    for (const refId of extractRefs(entry.record)) {
      for (const target of entriesById.get(refId) ?? []) outgoingRaw.push(target);
    }
    const sourcesHtml = sourcesSection(citedIds, sourceById, slugByKindId);
    const html = renderRecordPage({
      entry,
      config,
      datasetHash,
      sourcesSectionHtml: sourcesHtml,
      referencing: uniqueEntries(reverseById.get(entry.id) ?? [], entry),
      outgoing: uniqueEntries(outgoingRaw, entry)
    });

    mkdirSync(join(eDir, entry.slug), { recursive: true });
    writeFileSync(join(eDir, entry.slug, 'index.html'), html, 'utf8');
    writeFileSync(
      join(eDir, `${entry.slug}.json`),
      JSON.stringify(
        { kind: entry.kind, record: entry.record, sources: resolvedSources, datasetHash },
        null,
        2
      ) + '\n',
      'utf8'
    );

    const basis = asString(entry.record.basis);
    const confidence = asString(entry.record.confidence);
    const verification = asString(entry.record.verification);
    index.push({
      id: entry.id,
      kind: entry.kind,
      title: titleOfRecord(entry.record, entry.kind),
      ...(basis !== undefined ? { basis } : {}),
      ...(confidence !== undefined ? { confidence } : {}),
      ...(verification !== undefined ? { verification } : {}),
      url: `/e/${entry.slug}/`,
      jsonUrl: `/e/${entry.slug}.json`
    });
  }

  writeFileSync(
    join(outDir, 'records-index.json'),
    JSON.stringify({ datasetHash, jurisdiction, count: index.length, records: index }) + '\n',
    'utf8'
  );

  const originBase = (config.origin ?? '').replace(/\/+$/, '');
  const sitemapLines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    `  <url><loc>${escapeHtml(`${originBase}/`)}</loc></url>`,
    `  <url><loc>${escapeHtml(`${originBase}/explore/`)}</loc></url>`,
    `  <url><loc>${escapeHtml(`${originBase}/events/`)}</loc></url>`,
    `  <url><loc>${escapeHtml(`${originBase}/timeline/`)}</loc></url>`,
    `  <url><loc>${escapeHtml(`${originBase}/network/`)}</loc></url>`,
    `  <url><loc>${escapeHtml(`${originBase}/globe/`)}</loc></url>`,
    `  <url><loc>${escapeHtml(`${originBase}/rankings/`)}</loc></url>`,
    `  <url><loc>${escapeHtml(`${originBase}/methodology/`)}</loc></url>`,
    ...entries.map(
      (entry) => `  <url><loc>${escapeHtml(`${originBase}/e/${entry.slug}/`)}</loc></url>`
    ),
    '</urlset>'
  ];
  writeFileSync(join(outDir, 'sitemap.xml'), sitemapLines.join('\n') + '\n', 'utf8');

  return { count: index.length, index };
}
