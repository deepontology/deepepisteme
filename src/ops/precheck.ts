/**
 * ops/precheck.ts: source pre-check, no language model.
 *
 * Clean generic extraction of the deeptunisia precheck-sources script. For
 * every source, once: fetch its URL and record whether it is alive,
 * redirected, dead, blocked or timed out; ask the Wayback availability
 * service for the closest snapshot; and look for the record excerpt in the
 * live page text, then in the snapshot text. The output is one line per
 * source and it is data: "not found" is a flag for a person, not a verdict,
 * because an excerpt may be a translation.
 *
 * Requests are spaced per host by the configured delay, the user agent names
 * the tool, and network errors get at most the configured retries. A page
 * that cannot be read is recorded as unreadable, not as dead. Every network
 * call goes through the injectable `fetchImpl`, so tests run offline.
 */

import { normalise } from '../atlas/match.ts';

export const DEFAULT_USER_AGENT = 'deepepisteme-precheck';
export const DEFAULT_WAYBACK_API = 'https://archive.org/wayback/available';
export const DEFAULT_DELAY_MS = 1000;
export const DEFAULT_TIMEOUT_MS = 15000;
export const DEFAULT_MAX_RETRIES = 2;

/** A body larger than this is not a page a person could read in one sitting. */
const MAX_BODY_BYTES = 4 * 1024 * 1024;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type LinkStatus = 'alive' | 'redirected' | 'dead' | 'blocked' | 'timeout';

export type ExcerptStatus =
  | 'found-live'
  | 'found-snapshot'
  | 'not-found'
  | 'unreadable'
  | 'no-excerpt';

export interface PrecheckSource {
  id: string;
  url: string;
  excerpt?: string;
}

export interface PrecheckLine {
  id: string;
  url: string;
  status: LinkStatus;
  http: number | null;
  final_url: string | null;
  snapshot_url: string | null;
  snapshot_timestamp: string | null;
  excerpt: ExcerptStatus;
}

export interface PrecheckOptions {
  userAgent?: string;
  delayMs?: number;
  timeoutMs?: number;
  maxRetries?: number;
  /** Wayback availability endpoint, or null to skip the lookup entirely. */
  waybackApi?: string | null;
  fetchImpl?: typeof fetch;
}

export interface WaybackSnapshot {
  url: string;
  timestamp: string;
}

/** Alias kept from the original script's vocabulary. */
export type Snapshot = WaybackSnapshot;

interface ResolvedOptions {
  userAgent: string;
  delayMs: number;
  timeoutMs: number;
  maxRetries: number;
  waybackApi: string | null;
  fetchImpl: typeof fetch;
}

function resolveOptions(options: PrecheckOptions = {}): ResolvedOptions {
  return {
    userAgent: options.userAgent ?? DEFAULT_USER_AGENT,
    delayMs: Math.max(0, options.delayMs ?? DEFAULT_DELAY_MS),
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    maxRetries: Math.max(0, Math.floor(options.maxRetries ?? DEFAULT_MAX_RETRIES)),
    waybackApi: options.waybackApi === undefined ? DEFAULT_WAYBACK_API : options.waybackApi,
    fetchImpl: options.fetchImpl ?? globalThis.fetch
  };
}

// ---------------------------------------------------------------------------
// Pure parts
// ---------------------------------------------------------------------------

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  deg: '°',
  middot: '·',
  times: '×',
  euro: '€',
  pound: '£',
  copy: '©',
  reg: '®',
  ndash: '-',
  mdash: '-',
  hellip: '...',
  laquo: '"',
  raquo: '"',
  rsquo: "'",
  lsquo: "'",
  ldquo: '"',
  rdquo: '"',
  agrave: 'à',
  aacute: 'á',
  acirc: 'â',
  atilde: 'ã',
  auml: 'ä',
  aring: 'å',
  aelig: 'æ',
  ccedil: 'ç',
  egrave: 'è',
  eacute: 'é',
  ecirc: 'ê',
  euml: 'ë',
  igrave: 'ì',
  iacute: 'í',
  icirc: 'î',
  iuml: 'ï',
  ntilde: 'ñ',
  ograve: 'ò',
  oacute: 'ó',
  ocirc: 'ô',
  otilde: 'õ',
  ouml: 'ö',
  oslash: 'ø',
  ugrave: 'ù',
  uacute: 'ú',
  ucirc: 'û',
  uuml: 'ü',
  yacute: 'ý',
  yuml: 'ÿ',
  szlig: 'ß'
};

/** Decode the common named entities and every numeric reference. */
export function decodeEntities(text: string): string {
  return text.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (whole, body: string) => {
    if (body.startsWith('#')) {
      const hex = body[1] === 'x' || body[1] === 'X';
      const code = Number.parseInt(hex ? body.slice(2) : body.slice(1), hex ? 16 : 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return whole;
      try {
        return String.fromCodePoint(code);
      } catch {
        return whole;
      }
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? whole;
  });
}

/**
 * Fold page text for excerpt matching: strip scripts, styles and tags, decode
 * the entities that carry meaning, then apply the shared character folding
 * (case, diacritics, Arabic letter forms, whitespace) from the atlas matcher.
 */
export function foldPageText(html: string): string {
  const withoutBlocks = html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ');
  const text = withoutBlocks.replace(/<[^>]+>/g, ' ');
  return normalise(decodeEntities(text));
}

/** Fold one excerpt the same way as page text. */
export function foldExcerpt(excerpt: string): string {
  return normalise(excerpt);
}

/** Does the folded excerpt occur in the folded page text? */
export function matchExcerpt(excerpt: string, pageText: string): boolean {
  const needle = foldExcerpt(excerpt);
  if (needle.length < 3) return false;
  return foldPageText(pageText).includes(needle);
}

/** URL form used only to decide whether a redirect happened. */
export function normalizeUrlForCompare(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.hash = '';
    if (parsed.pathname.length > 1 && parsed.pathname.endsWith('/')) {
      parsed.pathname = parsed.pathname.slice(0, -1);
    }
    return parsed.toString().toLowerCase();
  } catch {
    return url.trim().toLowerCase();
  }
}

/**
 * Classify one fetch. 401, 403 and 429 are blocks, not deaths: the page
 * exists and a person may still reach it. Any other 4xx or 5xx is dead. A
 * network failure with no HTTP status is dead (DNS failure, refused).
 */
export function classifyLink(input: {
  httpStatus: number | null;
  originalUrl: string;
  finalUrl: string | null;
  timedOut?: boolean;
}): LinkStatus {
  if (input.timedOut) return 'timeout';
  const code = input.httpStatus;
  if (code === null) return 'dead';
  if (code === 401 || code === 403 || code === 429) return 'blocked';
  if (code >= 300 && code < 400) {
    return input.finalUrl &&
      normalizeUrlForCompare(input.finalUrl) !== normalizeUrlForCompare(input.originalUrl)
      ? 'redirected'
      : 'dead';
  }
  if (code >= 200 && code < 300) {
    return input.finalUrl &&
      normalizeUrlForCompare(input.finalUrl) !== normalizeUrlForCompare(input.originalUrl)
      ? 'redirected'
      : 'alive';
  }
  return 'dead';
}

/**
 * Classify the excerpt check. A source with no excerpt has nothing to look
 * for. A source whose page could not be read at all is unreadable, which is
 * a statement about the check, not about the source.
 */
export function classifyExcerpt(
  excerpt: string | null | undefined,
  liveText: string | null,
  snapshotText: string | null
): ExcerptStatus {
  if (typeof excerpt !== 'string' || excerpt.trim() === '') return 'no-excerpt';
  if (liveText !== null && matchExcerpt(excerpt, liveText)) return 'found-live';
  if (snapshotText !== null && matchExcerpt(excerpt, snapshotText)) return 'found-snapshot';
  if (liveText === null && snapshotText === null) return 'unreadable';
  return 'not-found';
}

/**
 * Read the closest snapshot out of a Wayback availability reply. Anything
 * unexpected yields null: a failed lookup never fails the source.
 */
export function parseWayback(json: unknown): WaybackSnapshot | null {
  if (typeof json !== 'object' || json === null) return null;
  const closest = (json as { archived_snapshots?: { closest?: unknown } }).archived_snapshots?.closest;
  if (typeof closest !== 'object' || closest === null) return null;
  const row = closest as { available?: unknown; url?: unknown; timestamp?: unknown };
  if (row.available !== true) return null;
  if (typeof row.url !== 'string' || row.url === '') return null;
  return { url: row.url, timestamp: typeof row.timestamp === 'string' ? row.timestamp : '' };
}

/** Count rows by one field, for a printed summary. */
export function countBy(rows: Array<Record<string, unknown>>, key: string): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const row of rows) {
    const value = String(row[key]);
    counts[value] = (counts[value] ?? 0) + 1;
  }
  return counts;
}

/** One summary string over a set of precheck lines. */
export function summarize(rows: readonly PrecheckLine[]): string {
  const asRecords = rows as unknown as Array<Record<string, unknown>>;
  const links = countBy(asRecords, 'status');
  const excerpts = countBy(asRecords, 'excerpt');
  const order = (counts: Record<string, number>, keys: string[]) => {
    const known = keys.map((key) => `${key} ${counts[key] ?? 0}`);
    const extra = Object.keys(counts)
      .filter((key) => !keys.includes(key))
      .map((key) => `${key} ${counts[key]}`);
    return [...known, ...extra].join(', ');
  };
  const withSnapshot = rows.filter((row) => row.snapshot_url !== null).length;
  return [
    `precheck: ${rows.length} sources, ${withSnapshot} with a snapshot`,
    `link: ${order(links, ['alive', 'redirected', 'dead', 'blocked', 'timeout'])}`,
    `excerpt: ${order(excerpts, ['found-live', 'found-snapshot', 'not-found', 'unreadable', 'no-excerpt'])}`
  ].join('\n');
}

// ---------------------------------------------------------------------------
// Network parts
// ---------------------------------------------------------------------------

function hostOf(url: string): string {
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return '';
  }
}

function isTextual(contentType: string | null): boolean {
  if (!contentType) return true;
  const value = contentType.toLowerCase();
  return value.includes('text/') || value.includes('html') || value.includes('xml') || value.includes('json');
}

interface FetchResult {
  httpStatus: number | null;
  finalUrl: string | null;
  body: string | null;
  timedOut: boolean;
}

type HostLimiter = (host: string) => Promise<void>;

interface FetchContext {
  options: ResolvedOptions;
  limit: HostLimiter;
}

function headerOf(response: Response, name: string): string | null {
  const headers = response.headers;
  if (!headers || typeof headers.get !== 'function') return null;
  return headers.get(name);
}

function isOk(response: Response): boolean {
  if (typeof response.ok === 'boolean') return response.ok;
  return response.status >= 200 && response.status < 300;
}

async function cancelBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // A body that refuses to cancel is not a finding about the source.
  }
}

/**
 * Fetch one URL with the configured user agent. Network errors get at most
 * `maxRetries` retries; HTTP status codes are answers, not failures, and
 * are not retried. A timeout is returned at once, as in the original.
 */
async function fetchOnce(url: string, ctx: FetchContext): Promise<FetchResult> {
  const { options, limit } = ctx;
  let lastTimedOut = false;
  let last: FetchResult | null = null;
  for (let attempt = 0; attempt <= options.maxRetries; attempt++) {
    await limit(hostOf(url));
    try {
      const response = await options.fetchImpl(url, {
        redirect: 'follow',
        headers: {
          'user-agent': options.userAgent,
          accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5'
        },
        signal: AbortSignal.timeout(options.timeoutMs)
      });
      const finalUrl = response.url || url;
      let body: string | null = null;
      if (isTextual(headerOf(response, 'content-type'))) {
        try {
          body = (await response.text()).slice(0, MAX_BODY_BYTES);
        } catch {
          body = null;
        }
      } else {
        await cancelBody(response);
      }
      last = { httpStatus: response.status, finalUrl, body, timedOut: false };
      return last;
    } catch (error) {
      const name = (error as Error).name;
      lastTimedOut = name === 'TimeoutError' || name === 'AbortError';
      last = { httpStatus: null, finalUrl: null, body: null, timedOut: lastTimedOut };
      if (lastTimedOut) return last;
    }
  }
  return last ?? { httpStatus: null, finalUrl: null, body: null, timedOut: lastTimedOut };
}

/** Ask the Wayback availability service for the closest snapshot. */
async function waybackLookup(url: string, ctx: FetchContext): Promise<WaybackSnapshot | null> {
  const endpoint = ctx.options.waybackApi;
  if (endpoint === null) return null;
  await ctx.limit(hostOf(endpoint));
  try {
    const separator = endpoint.includes('?') ? '&' : '?';
    const response = await ctx.options.fetchImpl(`${endpoint}${separator}url=${encodeURIComponent(url)}`, {
      redirect: 'follow',
      headers: { 'user-agent': ctx.options.userAgent, accept: 'application/json' },
      signal: AbortSignal.timeout(ctx.options.timeoutMs)
    });
    if (!isOk(response)) {
      await cancelBody(response);
      return null;
    }
    const json: unknown = await response.json();
    return parseWayback(json);
  } catch {
    return null;
  }
}

/** Fetch snapshot text, or null when it cannot be read. */
async function fetchText(url: string, ctx: FetchContext): Promise<string | null> {
  const result = await fetchOnce(url, ctx);
  if (result.httpStatus === null || result.httpStatus >= 400) return null;
  return result.body;
}

async function checkOne(source: PrecheckSource, ctx: FetchContext): Promise<PrecheckLine> {
  const live = await fetchOnce(source.url, ctx);
  const status = classifyLink({
    httpStatus: live.httpStatus,
    originalUrl: source.url,
    finalUrl: live.finalUrl,
    timedOut: live.timedOut
  });

  const snapshot = await waybackLookup(source.url, ctx);

  // The snapshot is only read when there is an excerpt and the live page did
  // not settle it, so a resolved source costs one request plus one lookup.
  const excerpt =
    typeof source.excerpt === 'string' && source.excerpt.trim() !== '' ? source.excerpt : null;
  const foundLive = excerpt !== null && live.body !== null && matchExcerpt(excerpt, live.body);
  let snapshotText: string | null = null;
  if (excerpt !== null && !foundLive && snapshot) {
    snapshotText = await fetchText(snapshot.url, ctx);
  }

  return {
    id: source.id,
    url: source.url,
    status,
    http: live.httpStatus,
    final_url: live.finalUrl,
    snapshot_url: snapshot?.url ?? null,
    snapshot_timestamp: snapshot?.timestamp ?? null,
    excerpt: classifyExcerpt(excerpt, live.body, snapshotText)
  };
}

/**
 * Check sources in order, one line per source. Polite spacing lives here:
 * a local map of the last request time per host, created fresh for this
 * call and never shared at module level, gates every request to a host
 * that was already asked within `delayMs`.
 */
export async function precheckSources(
  sources: readonly PrecheckSource[],
  options: PrecheckOptions = {}
): Promise<PrecheckLine[]> {
  const resolved = resolveOptions(options);
  const lastAtByHost = new Map<string, number>();
  const sleep = (ms: number) => new Promise<void>((resolveSleep) => setTimeout(resolveSleep, ms));
  const limit: HostLimiter = async (host: string) => {
    if (resolved.delayMs <= 0) {
      lastAtByHost.set(host, Date.now());
      return;
    }
    const lastAt = lastAtByHost.get(host);
    if (lastAt !== undefined) {
      const wait = resolved.delayMs - (Date.now() - lastAt);
      if (wait > 0) await sleep(wait);
    }
    lastAtByHost.set(host, Date.now());
  };

  const ctx: FetchContext = { options: resolved, limit };
  const lines: PrecheckLine[] = [];
  for (const source of sources) {
    lines.push(await checkOne(source, ctx));
  }
  return lines;
}

/** Check a single source. The batch limiter is fresh for the call. */
export async function precheckSource(
  source: PrecheckSource,
  options: PrecheckOptions = {}
): Promise<PrecheckLine> {
  const lines = await precheckSources([source], options);
  return lines[0];
}
