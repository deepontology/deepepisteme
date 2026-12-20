/**
 * ops/desk.ts: the generalized Verification Desk engine.
 *
 * One queue and one packet shape for every claim-bearing kind in any
 * deployment. Nothing here names a country, a file, or a fixed set of
 * kinds: the kinds come from the engine register, the records come from a
 * resolved dataset, and each verdict write goes through the engine splicer
 * so only the target record changes in its YAML file.
 *
 * Verdict keys:
 *   1  the source says it            verification verified, human source-check review
 *   2  the source says part of it    human review with a note, verification unchanged
 *   3  the source does not say it    verification needs-primary-source, human review with note
 *   4  the source cannot be read     no record edit
 *   5  this is contested             dispute entry, verification disputed, human review
 *   6  the source contradicts it     verification disputed, human review with note
 *   s  skip                          no write, and the packet is not timed
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { parse as parseYaml } from 'yaml';
import type { Engine, ResolvedDataset } from '../engine.ts';
import type { Edit } from '../kernel/splicer.ts';
import type { ResolvedInterval } from '../kernel/time.ts';

export type DeskVerdictKey = '1' | '2' | '3' | '4' | '5' | '6' | 's';

export const MAX_IDLE_SECONDS = 300;

export function verdictSeconds(shownAt: number, judgedAt: number): number {
  const seconds = (judgedAt - shownAt) / 1000;
  if (!Number.isFinite(seconds) || seconds < 0) return 0;
  return Math.min(Math.round(seconds), MAX_IDLE_SECONDS);
}

export function median(values: readonly number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export interface DeskQueueItem {
  kind: string;
  id: string;
  label: string;
  basis: string | null;
  verification: string | null;
  confidence: string | null;
  hasReview: boolean;
  reviewed: boolean;
  sources: string[];
  disputeCount: number;
}

export interface DeskPacketSource {
  id: string;
  record: Record<string, unknown> | null;
  title: string | null;
  publisher: string | null;
  tier: number | null;
  lang: string | null;
  url: string | null;
  archive_url: string | null;
  excerpt: string | null;
  date: string | null;
  precheck: unknown | null;
}

export interface DeskPacket {
  kind: string;
  id: string;
  label: string;
  claim: string;
  record: Record<string, unknown>;
  basis: string | null;
  interval: ResolvedInterval | null;
  confidence: string | null;
  verification: string | null;
  sources: DeskPacketSource[];
  precheck: ReadonlyMap<string, unknown> | null;
  review: Record<string, unknown> | null;
  disputes: Record<string, unknown>[];
  hasReview: boolean;
  standing: {
    basis: string | null;
    confidence: string | null;
    verification: string | null;
    hasReview: boolean;
    disputeCount: number;
  };
}

export interface DeskSessionRow {
  date: string;
  seen: number;
  verified: number;
  partly: number;
  notSaid: number;
  unreadable: number;
  contested: number;
  contradicted?: number;
  skipped: number;
  medianSeconds: number | null;
  by?: string;
  signedBy?: string;
  reviewer?: string;
}

type Loose = Record<string, unknown>;

function asLoose(value: unknown): Loose {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Loose) : {};
}

function strOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function labelOf(record: Loose): string {
  const candidates = [
    record.title,
    record.title_en,
    record.name,
    record.name_en,
    record.label,
    record.statement,
    record.summary,
    record.question,
    record.tagline
  ];
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim().length > 0) {
      const text = c.trim();
      return text.length > 120 ? text.slice(0, 117) + '...' : text;
    }
  }
  return typeof record.id === 'string' ? record.id : '';
}

function sourcesOf(record: Loose): string[] {
  return Array.isArray(record.sources)
    ? record.sources.filter((s): s is string => typeof s === 'string')
    : [];
}

function disputesOf(record: Loose): Loose[] {
  return Array.isArray(record.disputes)
    ? record.disputes.map((d) => asLoose(d))
    : [];
}

/**
 * Risk rank, highest risk first. Basis carries the first two bands and the
 * last two; verification carries the two bands between them, so a reported
 * claim that already needs a primary source still ranks ahead of a clean
 * reported claim, and a disputed claim ranks ahead of both clean bands.
 */
function riskRank(basis: string | null, verification: string | null, disputeCount: number): number {
  if (basis === 'unsubstantiated') return 0;
  if (basis === 'inferred') return 1;
  if (verification === 'needs-primary-source') return 2;
  if (verification === 'disputed' || disputeCount > 0) return 3;
  if (basis === 'reported') return 4;
  if (basis === 'documented') return 5;
  return 4;
}

export function buildDeskQueue(
  engine: Engine,
  resolved: ResolvedDataset,
  opts?: { kinds?: readonly string[]; onlyUnverified?: boolean }
): DeskQueueItem[] {
  const wanted = opts?.kinds ? new Set(opts.kinds) : null;
  const claimKinds = [...engine.kinds.values()].filter((k) => k.bearsClaims).map((k) => k.kind);
  const allKinds = wanted ? claimKinds.filter((k) => wanted.has(k)) : claimKinds;

  const items: DeskQueueItem[] = [];
  for (const kind of allKinds) {
    const list = (resolved.records[kind] ?? []) as unknown as Loose[];
    for (const record of list) {
      const id = typeof record.id === 'string' ? record.id : '';
      if (!id) continue;
      const verification = strOrNull(record.verification);
      if (opts?.onlyUnverified && verification === 'verified') continue;
      const hasReview = Boolean(record.review && typeof record.review === 'object');
      items.push({
        kind,
        id,
        label: labelOf(record),
        basis: resolved.basis.get(kind + ':' + id) ?? strOrNull(record.basis),
        verification,
        confidence: strOrNull(record.confidence),
        hasReview,
        reviewed: hasReview,
        sources: sourcesOf(record),
        disputeCount: disputesOf(record).length
      });
    }
  }

  items.sort((a, b) => {
    const ra = riskRank(a.basis, a.verification, a.disputeCount);
    const rb = riskRank(b.basis, b.verification, b.disputeCount);
    if (ra !== rb) return ra - rb;
    if (a.hasReview !== b.hasReview) return a.hasReview ? 1 : -1;
    if (a.kind !== b.kind) return a.kind < b.kind ? -1 : 1;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  return items;
}

function claimSentence(record: Loose, interval: ResolvedInterval | null): string {
  const statement = strOrNull(record.statement) ?? strOrNull(record.summary) ?? strOrNull(record.question);
  const heading = labelOf(record);
  const base = statement ?? heading;
  const rawStart = interval?.raw?.start ?? strOrNull(record.start) ?? strOrNull(record.date);
  const rawEnd = interval?.raw?.end ?? strOrNull(record.end);
  const when = rawStart || rawEnd
    ? ' (' + (rawStart ?? '?') + (rawEnd ? ' to ' + rawEnd : '') + ')'
    : '';
  return base.endsWith('.') || base.endsWith(when) ? base + when : base + when + '.';
}

export function buildDeskPacket(
  engine: Engine,
  resolved: ResolvedDataset,
  target: { kind: string; id: string },
  precheck?: ReadonlyMap<string, unknown>
): DeskPacket {
  void engine;
  const key = target.kind + ':' + target.id;
  const list = (resolved.records[target.kind] ?? []) as unknown as Loose[];
  const record = list.find((r) => r.id === target.id);
  if (!record) throw new Error('no ' + target.kind + ' record "' + target.id + '"');
  const sourceList = (resolved.records.source ?? []) as unknown as Loose[];
  const byId = new Map(sourceList.map((s) => [String(s.id), s]));
  const interval = resolved.intervals.get(key) ?? null;
  const basis = resolved.basis.get(key) ?? strOrNull(record.basis);
  const verification = strOrNull(record.verification);
  const confidence = strOrNull(record.confidence);
  const disputes = disputesOf(record);
  const review = record.review && typeof record.review === 'object' && !Array.isArray(record.review)
    ? (record.review as Loose)
    : null;

  const sources: DeskPacketSource[] = sourcesOf(record).map((id) => {
    const src = byId.get(id) ?? null;
    return {
      id,
      record: src,
      title: src ? strOrNull(src.title) : null,
      publisher: src ? strOrNull(src.publisher) : null,
      tier: src && typeof src.tier === 'number' ? src.tier : null,
      lang: src ? strOrNull(src.lang) : null,
      url: src ? strOrNull(src.url) : null,
      archive_url: src ? strOrNull(src.archive_url) : null,
      excerpt: src ? strOrNull(src.excerpt) : null,
      date: src ? strOrNull(src.date) : null,
      precheck: precheck ? (precheck.get(id) ?? null) : null
    };
  });

  return {
    kind: target.kind,
    id: target.id,
    label: labelOf(record),
    claim: claimSentence(record, interval),
    record,
    basis,
    interval,
    confidence,
    verification,
    sources,
    precheck: precheck ?? null,
    review,
    disputes,
    hasReview: review !== null,
    standing: {
      basis,
      confidence,
      verification,
      hasReview: review !== null,
      disputeCount: disputes.length
    }
  };
}

export interface DeskVerdictInput {
  verdict: Exclude<DeskVerdictKey, 's'>;
  reviewer: string;
  date: string;
  note?: string;
  fields?: Record<string, unknown>;
  dispute?: { claim: string; held_by: string; source?: string };
}

function recordIn(text: string, id: string): Loose {
  const parsed = parseYaml(text) as unknown;
  const rows = Array.isArray(parsed) ? (parsed as Loose[]) : [];
  const found = rows.find((r) => r && typeof r === 'object' && r.id === id);
  if (!found) throw new Error('no record with id "' + id + '" in file text');
  return found;
}

function cleanCell(value: string): string {
  return value.replace(/[\t\r\n]+/g, ' ');
}

export function formatDeskSessionHeader(): string {
  return 'date\trecords_seen\tverified\tpartly\tnot_said\tunreadable\tcontested\tskipped\tmedian_seconds\tsigned_by';
}

export function formatDeskSessionRow(row: DeskSessionRow): string {
  const by = row.signedBy ?? row.by ?? row.reviewer ?? '';
  return [
    cleanCell(String(row.date ?? '')),
    String(row.seen),
    String(row.verified),
    String(row.partly),
    String(row.notSaid),
    String(row.unreadable),
    String(row.contested),
    String(row.skipped),
    row.medianSeconds === null || row.medianSeconds === undefined ? '' : String(row.medianSeconds),
    cleanCell(String(by))
  ].join('\t');
}

export function appendDeskSession(tsvPath: string, row: DeskSessionRow): void {
  const dir = dirname(tsvPath);
  if (dir && dir !== '.') mkdirSync(dir, { recursive: true });
  const header = formatDeskSessionHeader();
  const line = formatDeskSessionRow(row);
  if (!existsSync(tsvPath)) {
    writeFileSync(tsvPath, header + '\n' + line + '\n', 'utf8');
    return;
  }
  const existing = readFileSync(tsvPath, 'utf8');
  if (existing.length === 0) {
    writeFileSync(tsvPath, header + '\n' + line + '\n', 'utf8');
    return;
  }
  const prefix = existing.endsWith('\n') ? '' : '\n';
  appendFileSync(tsvPath, prefix + line + '\n', 'utf8');
}

export function applyDeskVerdict(
  engine: Engine,
  fileText: string,
  record: Record<string, unknown>,
  input: DeskVerdictInput
): { text: string; changed: boolean } {
  const id = typeof record.id === 'string' ? record.id : '';
  if (!id) throw new Error('applyDeskVerdict needs a record with a string id');

  if (input.verdict === '4') {
    return { text: fileText, changed: false };
  }
  if (!['1', '2', '3', '5', '6'].includes(input.verdict)) {
    throw new Error('unsupported desk verdict "' + String(input.verdict) + '"');
  }
  if (!input.reviewer || !input.reviewer.trim()) throw new Error('a desk verdict needs a reviewer');
  if (!input.date || !input.date.trim()) throw new Error('a desk verdict needs a date');
  const note = input.note?.trim() ?? '';

  // Verdicts 2, 3 and 6 owe the next reader a note: which part the
  // source supports, what the source does not say, or how it contradicts.
  if ((input.verdict === '2' || input.verdict === '3' || input.verdict === '6') && !note) {
    throw new Error('verdict ' + input.verdict + ' needs a note');
  }

  let text = fileText;
  const apply = (edit: Edit) => {
    text = engine.splicer.applyEdit(text, edit).text;
  };
  const current = () => recordIn(text, id);
  const has = (field: string) => Object.prototype.hasOwnProperty.call(current(), field);

  const writeVerification = (value: string) => {
    if (has('verification')) apply({ op: 'set', target: { id }, field: 'verification', value });
    else apply({ op: 'add-field', target: { id }, field: 'verification', value });
  };

  const writeReview = (withNote: boolean) => {
    const review: Record<string, string> = {
      by: input.reviewer,
      date: input.date,
      method: 'source-check',
      actor: 'human'
    };
    if (withNote && note) review.note = note;
    else if (note) review.note = note;
    if (has('review')) apply({ op: 'set', target: { id }, field: 'review', value: review });
    else apply({ op: 'add-block', target: { id }, field: 'review', entries: review });
  };

  if (input.verdict === '1') {
    writeReview(true);
    writeVerification('verified');
    return { text, changed: text !== fileText };
  }

  if (input.verdict === '2') {
    writeReview(true);
    for (const [field, value] of Object.entries(input.fields ?? {})) {
      if (field === 'id' || field === 'review' || field === 'verification' || field === 'disputes') {
        throw new Error('field "' + field + '" is not editable through a verdict 2');
      }
      if (has(field)) apply({ op: 'set', target: { id }, field, value });
      else apply({ op: 'add-field', target: { id }, field, value });
    }
    return { text, changed: text !== fileText };
  }

  if (input.verdict === '3') {
    writeReview(true);
    writeVerification('needs-primary-source');
    return { text, changed: text !== fileText };
  }

  if (input.verdict === '6') {
    const contradictionNote = /^contradicted\s*:/i.test(note) ? note : 'contradicted: ' + note;
    const review: Record<string, string> = {
      by: input.reviewer,
      date: input.date,
      method: 'source-check',
      actor: 'human',
      note: contradictionNote
    };
    if (has('review')) apply({ op: 'set', target: { id }, field: 'review', value: review });
    else apply({ op: 'add-block', target: { id }, field: 'review', entries: review });
    writeVerification('disputed');
    return { text, changed: text !== fileText };
  }

  // Verdict 5: contested.
  const dispute = input.dispute;
  if (!dispute || !dispute.claim?.trim() || !dispute.held_by?.trim()) {
    throw new Error('verdict 5 needs the disputed claim and who holds it');
  }
  const entry: Record<string, unknown> = {
    claim: dispute.claim.trim(),
    held_by: dispute.held_by.trim()
  };
  if (dispute.source?.trim()) entry.source = dispute.source.trim();

  const rec = current();
  const existing = Array.isArray(rec.disputes) ? (rec.disputes as unknown[]) : null;
  if (!Object.prototype.hasOwnProperty.call(rec, 'disputes')) {
    apply({ op: 'add-field', target: { id }, field: 'disputes', value: [entry] });
  } else if (existing && existing.length > 0) {
    try {
      apply({ op: 'append-object', target: { id }, field: 'disputes', item: entry });
    } catch {
      const again = current();
      const list = Array.isArray(again.disputes) ? again.disputes : [];
      apply({ op: 'set', target: { id }, field: 'disputes', value: [...list, entry] });
    }
  } else {
    apply({ op: 'set', target: { id }, field: 'disputes', value: [entry] });
  }
  writeVerification('disputed');
  writeReview(true);
  return { text, changed: text !== fileText };
}
