/**
 * kernel/bridge.ts: the Rust kernel boundary.
 *
 * Loads the compiled kernel once, at module load, in a fixed order:
 * native `.node` addon, then the WASM build, then pure TypeScript.
 * `DEEPEPISTEME_KERNEL_MODE` selects `rust` (default), `shadow`, or `ts`;
 * `shadow` is a mode, not a backend, so the wired callers can run both
 * implementations and throw on any disagreement. When Node APIs are absent
 * (a browser bundle) the backend is `ts` and every helper returns `null`,
 * which each caller reads as "use the TypeScript implementation".
 */

import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { AlignmentVerdict, CheckableAlignmentLine, SlotAlignmentResult, SpanCheckResult } from './alignment.ts';
import type { ExceptionRegister } from './exceptions.ts';
import type { EvidenceLike } from './origins.ts';
import type { GazetteVocabulary } from './review.ts';
import type { Finding } from './rules.ts';

export type KernelBackendKind = 'native' | 'wasm' | 'ts';
export type KernelMode = 'rust' | 'shadow' | 'ts';

export interface KernelBackendInfo {
  kind: KernelBackendKind;
  mode: KernelMode;
  version: string | null;
}

export interface RustExpiredException {
  key: string;
  rule: string;
  findingRule: string;
  record?: { kind: string; id: string };
  detail: string;
}

export interface RustConvertedExceptions {
  emptySources: string[];
  basisOverrides: string[];
  gradeAPrimary: string[];
  expired: RustExpiredException[];
}

export interface RustResolvedInterval {
  startEarliest: number;
  startLatest: number;
  endEarliest: number | null;
  endLatest: number | null;
  startPrecision: string;
  endPrecision: string;
  status: string;
  lastObserved: number | null;
  trimmed?: boolean;
  startClamped?: boolean;
  raw: { start: string | null; end: string | null };
}

export interface ResolveBatchOutput {
  intervals: Array<[string, RustResolvedInterval]>;
  basis: Array<[string, string]>;
  exceptions: RustConvertedExceptions;
  findings: Finding[];
  independentOrigins: Array<[string, number]>;
}

interface NativeKernel {
  kernelVersion(): string;
  canonicalProjectJson(json: string, drops: string[]): string;
  canonicalHashJson(json: string, drops: string[]): string;
  canonicalHashFile(path: string, drops: string[]): string;
  resolveBatchJson(inputJson: string): string;
  runKernelRulesJson(ctxJson: string, only?: string[]): string;
  convertRegisterJson(registerJson: string | null | undefined, cutoffMs: number): string;
  hasDoubleEncoding(text: string): unknown;
  normalisePublisher(publisher: string): string;
  originHost(url: string | null | undefined): string;
  countOriginsJson(evidenceJson?: string | null): number | null | undefined;
  restsOnDefault(publishers: string[]): unknown;
  reviewOverclaims(
    vocabulary: string[],
    sourcePrefixes: string[],
    method: string | null | undefined,
    sources: string[]
  ): boolean;
  loadYamlFile(path: string): unknown;
  loadYamlFilesJson(paths: string[]): string[];
  deriveRecordVerdictJson?(slotsJson: string): string;
  checkAlignmentSpanJson?(alignmentJson: string, captureBytes: Buffer): string;
}

interface WasmKernel {
  kernel_version(): string;
  canonical_project_json(json: string, dropsJson: string): string;
  canonical_hash_json(json: string, dropsJson: string): string;
  resolve_batch_json(inputJson: string): string;
  run_kernel_rules_json(ctxJson: string, onlyJson?: string | null): string;
  convert_register_json(registerJson: string | null | undefined, cutoffMs: number): string;
  has_double_encoding_json(text: string): string;
  normalise_publisher(publisher: string): string;
  origin_host(url?: string | null): string;
  count_origins_json(evidenceJson?: string | null): number | undefined;
  rests_on_default_json(publishersJson: string): string | undefined;
  review_overclaims_json(gazetteJson: string, method: string | null | undefined, sourcesJson: string): boolean;
  derive_record_verdict_json?(slotsJson: string): string;
  check_alignment_span_json?(alignmentJson: string, captureBytes: Uint8Array): string;
}

interface LoadedBackend {
  kind: KernelBackendKind;
  mode: KernelMode;
  version: string | null;
  native: NativeKernel | null;
  wasm: WasmKernel | null;
}

function envValue(name: string): string | undefined {
  try {
    const proc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
    const value = proc?.env?.[name];
    return typeof value === 'string' ? value : undefined;
  } catch {
    return undefined;
  }
}

function processField(field: 'platform' | 'arch'): string {
  try {
    const proc = (globalThis as unknown as { process?: Record<string, unknown> }).process;
    const value = proc?.[field];
    return typeof value === 'string' ? value : '';
  } catch {
    return '';
  }
}

function kernelMode(): KernelMode {
  const raw = envValue('DEEPEPISTEME_KERNEL_MODE');
  if (raw === 'shadow' || raw === 'ts' || raw === 'rust') return raw;
  return 'rust';
}

function repoRootDir(): string | null {
  try {
    let dir = dirname(fileURLToPath(import.meta.url));
    for (let i = 0; i < 6; i++) {
      if (existsSync(join(dir, 'package.json'))) return dir;
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    return join(dirname(fileURLToPath(import.meta.url)), '..', '..');
  } catch {
    return null;
  }
}

function nativeFileName(): string {
  const platform = processField('platform');
  const arch = processField('arch');
  const suffix = platform === 'linux' ? '-gnu' : platform === 'win32' ? '-msvc' : '';
  return `deepepisteme-kernel.${platform}-${arch}${suffix}.node`;
}

function tryLoadNative(root: string): { kernel: NativeKernel; version: string } | null {
  try {
    if (typeof createRequire !== 'function') return null;
    const override = envValue('DEEPEPISTEME_NATIVE_PATH');
    const target =
      override !== undefined && override !== '' ? override : join(root, 'dist', 'native', nativeFileName());
    const req = createRequire(import.meta.url);
    const mod = req(target) as Partial<NativeKernel> | null;
    if (
      !mod ||
      typeof mod.kernelVersion !== 'function' ||
      typeof mod.canonicalProjectJson !== 'function' ||
      typeof mod.loadYamlFile !== 'function'
    ) {
      return null;
    }
    const kernel = mod as NativeKernel;
    const version = kernel.kernelVersion();
    if (typeof version !== 'string' || version === '') return null;
    return { kernel, version };
  } catch {
    return null;
  }
}

function loadWasmManually(path: string): unknown {
  const code = readFileSync(path, 'utf8');
  const moduleObject: { exports: Record<string, unknown> } = { exports: {} };
  const localRequire = createRequire(path);
  const factory = new Function('exports', 'require', 'module', '__filename', '__dirname', code) as unknown as (
    exportsObject: Record<string, unknown>,
    requireFn: typeof localRequire,
    moduleObjectArg: { exports: Record<string, unknown> },
    filename: string,
    dirnameValue: string
  ) => void;
  factory(moduleObject.exports, localRequire, moduleObject, path, dirname(path));
  return moduleObject.exports;
}

function tryLoadWasm(root: string): { kernel: WasmKernel; version: string } | null {
  try {
    if (typeof createRequire !== 'function') return null;
    const target = join(root, 'dist', 'wasm', 'deepepisteme_wasm.js');
    const req = createRequire(import.meta.url);
    let mod: unknown;
    try {
      mod = req(target) as unknown;
    } catch {
      // Plain Node treats the package as ESM and the wasm-bindgen bundle
      // expects CommonJS bindings; tsx already handles it, so only fall
      // back to evaluating it as a module body when `require` fails.
      mod = loadWasmManually(target);
    }
    const partial = mod as Partial<WasmKernel> | null;
    if (
      !partial ||
      typeof partial.kernel_version !== 'function' ||
      typeof partial.canonical_hash_json !== 'function'
    ) {
      return null;
    }
    const kernel = partial as WasmKernel;
    const version = kernel.kernel_version();
    if (typeof version !== 'string' || version === '') return null;
    return { kernel, version };
  } catch {
    return null;
  }
}

function loadKernelBackend(): LoadedBackend {
  const mode = kernelMode();
  if (mode === 'ts') return { kind: 'ts', mode, version: null, native: null, wasm: null };
  const forceWasm = envValue('DEEPEPISTEME_FORCE_WASM');
  const force = forceWasm === '1' || forceWasm === 'true';
  const root = repoRootDir();
  if (root !== null && !force) {
    const native = tryLoadNative(root);
    if (native !== null) return { kind: 'native', mode, version: native.version, native: native.kernel, wasm: null };
  }
  if (root !== null) {
    const wasm = tryLoadWasm(root);
    if (wasm !== null) return { kind: 'wasm', mode, version: wasm.version, native: null, wasm: wasm.kernel };
  }
  return { kind: 'ts', mode, version: null, native: null, wasm: null };
}

const BACKEND: LoadedBackend = loadKernelBackend();

export function kernelBackendInfo(): Readonly<KernelBackendInfo> {
  return Object.freeze({ kind: BACKEND.kind, mode: BACKEND.mode, version: BACKEND.version });
}

export function useRustBackend(): boolean {
  return BACKEND.kind !== 'ts' && BACKEND.mode !== 'ts';
}

export function isShadowMode(): boolean {
  return BACKEND.mode === 'shadow' && BACKEND.kind !== 'ts';
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function stringifyJson(value: unknown): string | null {
  try {
    const json = JSON.stringify(value);
    return typeof json === 'string' ? json : null;
  } catch {
    return null;
  }
}

function parseJsonOrNull(text: unknown): unknown {
  if (typeof text !== 'string') return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

function stringArrayFrom(value: unknown): string[] | null {
  const out: string[] = [];
  if (value instanceof Set) {
    for (const item of value) {
      if (typeof item !== 'string') return null;
      out.push(item);
    }
    return out;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item !== 'string') return null;
      out.push(item);
    }
    return out;
  }
  return null;
}

function shadowValuesEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
  if (a instanceof Set && b instanceof Set) {
    if (a.size !== b.size) return false;
    const bValues = [...b];
    const used = bValues.map(() => false);
    for (const aValue of a) {
      const at = bValues.findIndex((bValue, index) => !used[index] && shadowValuesEqual(aValue, bValue));
      if (at < 0) return false;
      used[at] = true;
    }
    return true;
  }
  if (a instanceof Map && b instanceof Map) {
    if (a.size !== b.size) return false;
    for (const [key, aValue] of a) {
      if (!b.has(key) || !shadowValuesEqual(aValue, b.get(key))) return false;
    }
    return true;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((value, index) => shadowValuesEqual(value, b[index]));
  }
  const aRecord = asRecord(a);
  const bRecord = asRecord(b);
  if (aRecord === null || bRecord === null) return false;
  const aKeys = Object.keys(aRecord).filter((key) => aRecord[key] !== undefined);
  const bKeys = new Set(Object.keys(bRecord).filter((key) => bRecord[key] !== undefined));
  if (aKeys.length !== bKeys.size) return false;
  return aKeys.every((key) => bKeys.has(key) && shadowValuesEqual(aRecord[key], bRecord[key]));
}

function summarizeShadowValue(value: unknown): string {
  try {
    const text = JSON.stringify(value, (_key, val: unknown) => {
      if (val instanceof Set) return [...val];
      if (val instanceof Map) return [...val.entries()];
      return val;
    });
    const rendered = text ?? String(value);
    return rendered.length > 600 ? `${rendered.slice(0, 600)}…` : rendered;
  } catch {
    return String(value);
  }
}

/** Throw when a shadow-mode Rust result disagrees with its TypeScript oracle. */
export function assertShadowParity(op: string, rustValue: unknown, tsValue: unknown): void {
  if (!shadowValuesEqual(rustValue, tsValue)) {
    throw new Error(
      `shadow parity mismatch in ${op}: rust=${summarizeShadowValue(rustValue)} ts=${summarizeShadowValue(tsValue)}`
    );
  }
}

export function rustCanonicalProject(dataset: unknown, drops: readonly string[]): string | null {
  if (!useRustBackend()) return null;
  const json = stringifyJson(dataset);
  if (json === null) return null;
  const dropList = [...drops];
  if (BACKEND.native !== null) return BACKEND.native.canonicalProjectJson(json, dropList);
  if (BACKEND.wasm !== null) return BACKEND.wasm.canonical_project_json(json, JSON.stringify(dropList));
  return null;
}

export function rustCanonicalHash(dataset: unknown, drops: readonly string[]): string | null {
  if (!useRustBackend()) return null;
  const json = stringifyJson(dataset);
  if (json === null) return null;
  const dropList = [...drops];
  if (BACKEND.native !== null) return BACKEND.native.canonicalHashJson(json, dropList);
  if (BACKEND.wasm !== null) return BACKEND.wasm.canonical_hash_json(json, JSON.stringify(dropList));
  return null;
}

export function rustCanonicalHashFile(filePath: string, drops: readonly string[]): string | null {
  if (!useRustBackend() || BACKEND.kind !== 'native' || BACKEND.native === null) return null;
  return BACKEND.native.canonicalHashFile(filePath, [...drops]);
}

export function rustLoadYamlFile(filePath: string): { ok: true; value: unknown } | null {
  if (!useRustBackend() || BACKEND.kind !== 'native' || BACKEND.native === null) return null;
  return { ok: true, value: BACKEND.native.loadYamlFile(filePath) };
}

export function rustLoadYamlFilesJson(paths: readonly string[]): string[] | null {
  if (!useRustBackend() || BACKEND.kind !== 'native' || BACKEND.native === null) return null;
  if (typeof BACKEND.native.loadYamlFilesJson !== 'function') return null;
  return BACKEND.native.loadYamlFilesJson([...paths]);
}

function normalizeEncodingResult(raw: unknown): { found: boolean; detail?: string } | null {
  const record = asRecord(raw);
  if (record === null || typeof record.found !== 'boolean') return null;
  return typeof record.detail === 'string'
    ? { found: record.found, detail: record.detail }
    : { found: record.found };
}

export function rustHasDoubleEncoding(text: string): { found: boolean; detail?: string } | null {
  if (!useRustBackend() || typeof text !== 'string') return null;
  if (BACKEND.native !== null) return normalizeEncodingResult(BACKEND.native.hasDoubleEncoding(text));
  if (BACKEND.wasm !== null) return normalizeEncodingResult(parseJsonOrNull(BACKEND.wasm.has_double_encoding_json(text)));
  return null;
}

export function rustNormalisePublisher(publisher: string): string | null {
  if (!useRustBackend() || typeof publisher !== 'string') return null;
  if (BACKEND.native !== null) return BACKEND.native.normalisePublisher(publisher);
  if (BACKEND.wasm !== null) return BACKEND.wasm.normalise_publisher(publisher);
  return null;
}

export function rustOriginHost(url: string | undefined): string | null {
  if (!useRustBackend()) return null;
  if (url !== undefined && typeof url !== 'string') return null;
  if (BACKEND.native !== null) return BACKEND.native.originHost(url);
  if (BACKEND.wasm !== null) return BACKEND.wasm.origin_host(url);
  return null;
}

function evidenceForRust(evidence: readonly EvidenceLike[] | undefined): string | null | undefined {
  if (evidence === undefined) return undefined;
  if (!Array.isArray(evidence)) return null;
  for (const entry of evidence) {
    const record = asRecord(entry);
    if (record === null) return null;
    const lineage = record.lineage;
    if (lineage === undefined || lineage === null) continue;
    if (!Array.isArray(lineage)) return null;
    for (const step of lineage) {
      const stepRecord = asRecord(step);
      if (stepRecord === null || typeof stepRecord.publisher !== 'string') return null;
      if (stepRecord.url !== undefined && stepRecord.url !== null && typeof stepRecord.url !== 'string') return null;
    }
  }
  return stringifyJson(evidence);
}

export function rustCountOrigins(
  evidence: readonly EvidenceLike[] | undefined
): number | undefined | null {
  if (!useRustBackend()) return null;
  const evidenceJson = evidenceForRust(evidence);
  if (evidenceJson === null) return null;
  if (BACKEND.native !== null) {
    const result = BACKEND.native.countOriginsJson(evidenceJson);
    return typeof result === 'number' ? result : undefined;
  }
  if (BACKEND.wasm !== null) {
    const result = BACKEND.wasm.count_origins_json(evidenceJson);
    return typeof result === 'number' ? result : undefined;
  }
  return null;
}

function normalizeRestsResult(raw: unknown): { restsOnOrigins: number; encyclopediaOnly: boolean } | null {
  const record = asRecord(raw);
  if (record === null) return null;
  if (typeof record.restsOnOrigins !== 'number' || typeof record.encyclopediaOnly !== 'boolean') return null;
  return { restsOnOrigins: record.restsOnOrigins, encyclopediaOnly: record.encyclopediaOnly };
}

export function rustRestsOnDefault(
  publishers: readonly string[]
): { restsOnOrigins: number; encyclopediaOnly: boolean } | undefined | null {
  if (!useRustBackend()) return null;
  const publisherList = stringArrayFrom(publishers);
  if (publisherList === null) return null;
  if (BACKEND.native !== null) {
    const raw = BACKEND.native.restsOnDefault(publisherList);
    if (raw === null || raw === undefined) return undefined;
    return normalizeRestsResult(raw);
  }
  if (BACKEND.wasm !== null) {
    const raw = BACKEND.wasm.rests_on_default_json(JSON.stringify(publisherList));
    if (raw === undefined) return undefined;
    return normalizeRestsResult(parseJsonOrNull(raw));
  }
  return null;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let index = 0; index < bytes.length; index += 1) {
    const byte = bytes[index] ?? 0;
    out += byte.toString(16).padStart(2, '0');
  }
  return out;
}

const ALIGNMENT_VERDICT_VALUES: ReadonlySet<string> = new Set([
  'supported',
  'partly',
  'contradicted',
  'not-stated',
  'unreadable'
]);

export function rustDeriveRecordVerdict(
  slots: readonly Pick<SlotAlignmentResult, 'verdict'>[]
): AlignmentVerdict | null {
  if (!useRustBackend()) return null;
  if (!Array.isArray(slots)) return null;
  const slotsJson = stringifyJson(slots);
  if (slotsJson === null) return null;
  let parsed: unknown;
  if (BACKEND.native !== null) {
    if (typeof BACKEND.native.deriveRecordVerdictJson !== 'function') return null;
    parsed = parseJsonOrNull(BACKEND.native.deriveRecordVerdictJson(slotsJson));
  } else if (BACKEND.wasm !== null) {
    if (typeof BACKEND.wasm.derive_record_verdict_json !== 'function') return null;
    parsed = parseJsonOrNull(BACKEND.wasm.derive_record_verdict_json(slotsJson));
  } else {
    return null;
  }
  return typeof parsed === 'string' && ALIGNMENT_VERDICT_VALUES.has(parsed)
    ? (parsed as AlignmentVerdict)
    : null;
}

function normalizeSpanCheckResult(raw: unknown): SpanCheckResult | null {
  const record = asRecord(raw);
  if (record === null || typeof record.ok !== 'boolean' || !Array.isArray(record.issues)) return null;
  const issues: SpanCheckResult['issues'] = [];
  for (const entry of record.issues) {
    const issue = asRecord(entry);
    if (
      issue === null ||
      typeof issue.slot !== 'string' ||
      typeof issue.code !== 'string' ||
      typeof issue.message !== 'string'
    ) {
      return null;
    }
    issues.push({
      slot: issue.slot,
      code: issue.code as SpanCheckResult['issues'][number]['code'],
      message: issue.message
    });
  }
  return { ok: record.ok, issues };
}

export function rustCheckAlignmentSpan(
  line: CheckableAlignmentLine,
  captureBytes: Uint8Array
): SpanCheckResult | null {
  if (!useRustBackend()) return null;
  if (!(captureBytes instanceof Uint8Array)) return null;
  const alignmentJson = stringifyJson(line);
  if (alignmentJson === null) return null;
  let parsed: unknown;
  if (BACKEND.native !== null) {
    if (typeof BACKEND.native.checkAlignmentSpanJson !== 'function') return null;
    parsed = parseJsonOrNull(
      BACKEND.native.checkAlignmentSpanJson(alignmentJson, Buffer.from(captureBytes))
    );
  } else if (BACKEND.wasm !== null) {
    if (typeof BACKEND.wasm.check_alignment_span_json !== 'function') return null;
    parsed = parseJsonOrNull(BACKEND.wasm.check_alignment_span_json(alignmentJson, captureBytes));
  } else {
    return null;
  }
  return normalizeSpanCheckResult(parsed);
}

export function rustReviewOverclaims(
  gazette: GazetteVocabulary,
  method: string | undefined,
  sources: readonly string[]
): boolean | null {
  if (!useRustBackend()) return null;
  const vocabulary = stringArrayFrom(gazette?.vocabulary);
  const sourcePrefixes = stringArrayFrom(gazette?.sourcePrefixes);
  const sourceList = stringArrayFrom(sources);
  if (vocabulary === null || sourcePrefixes === null || sourceList === null) return null;
  if (method !== undefined && method !== null && typeof method !== 'string') return null;
  if (BACKEND.native !== null) return BACKEND.native.reviewOverclaims(vocabulary, sourcePrefixes, method, sourceList);
  if (BACKEND.wasm !== null) {
    return BACKEND.wasm.review_overclaims_json(
      JSON.stringify({ vocabulary, sourcePrefixes }),
      method,
      JSON.stringify(sourceList)
    );
  }
  return null;
}

function registerEntryList(
  value: unknown
): Array<[string, Record<string, unknown>]> | null {
  if (value === undefined || value === null) return [];
  if (value instanceof Map) {
    const out: Array<[string, Record<string, unknown>]> = [];
    for (const [key, entry] of value) {
      const record = asRecord(entry);
      if (typeof key !== 'string' || record === null) return null;
      out.push([key, record]);
    }
    return out;
  }
  if (Array.isArray(value)) {
    const out: Array<[string, Record<string, unknown>]> = [];
    for (const pair of value) {
      if (!Array.isArray(pair) || typeof pair[0] !== 'string') return null;
      const record = asRecord(pair[1]);
      if (record === null) return null;
      out.push([pair[0], record]);
    }
    return out;
  }
  const record = asRecord(value);
  if (record === null) return null;
  const out: Array<[string, Record<string, unknown>]> = [];
  for (const [key, entry] of Object.entries(record)) {
    const entryRecord = asRecord(entry);
    if (entryRecord === null) return null;
    out.push([key, entryRecord]);
  }
  return out;
}

function registerToSnakeWire(
  register: ExceptionRegister | undefined
): {
  source_exceptions: Array<[string, { rule: string; expires: string; reason: string }]>;
  basis_overrides: Array<[string, { reason: string; source: string; expires?: string }]>;
} | null {
  if (register === undefined || register === null) {
    return { source_exceptions: [], basis_overrides: [] };
  }
  const sourceEntries = registerEntryList(register.sourceExceptions);
  const basisEntries = registerEntryList(register.basisOverrides);
  if (sourceEntries === null || basisEntries === null) return null;
  const sourceExceptions: Array<[string, { rule: string; expires: string; reason: string }]> = [];
  for (const [key, entry] of sourceEntries) {
    if (typeof entry.rule !== 'string' || typeof entry.expires !== 'string' || typeof entry.reason !== 'string') {
      return null;
    }
    sourceExceptions.push([key, { rule: entry.rule, expires: entry.expires, reason: entry.reason }]);
  }
  const basisOverrides: Array<[string, { reason: string; source: string; expires?: string }]> = [];
  for (const [key, entry] of basisEntries) {
    if (typeof entry.reason !== 'string' || typeof entry.source !== 'string') return null;
    if (entry.expires !== undefined && typeof entry.expires !== 'string') return null;
    basisOverrides.push([
      key,
      entry.expires === undefined
        ? { reason: entry.reason, source: entry.source }
        : { reason: entry.reason, source: entry.source, expires: entry.expires }
    ]);
  }
  return { source_exceptions: sourceExceptions, basis_overrides: basisOverrides };
}

function normalizeConvertedWire(raw: unknown): RustConvertedExceptions | null {
  const record = asRecord(raw);
  if (record === null) return null;
  const emptySources = stringArrayFrom(record.emptySources);
  const basisOverrides = stringArrayFrom(record.basisOverrides);
  const gradeAPrimary = stringArrayFrom(record.gradeAPrimary);
  if (!Array.isArray(record.expired) || emptySources === null || basisOverrides === null || gradeAPrimary === null) {
    return null;
  }
  const expired: RustExpiredException[] = [];
  for (const entry of record.expired) {
    const entryRecord = asRecord(entry);
    if (
      entryRecord === null ||
      typeof entryRecord.key !== 'string' ||
      typeof entryRecord.rule !== 'string' ||
      typeof entryRecord.findingRule !== 'string' ||
      typeof entryRecord.detail !== 'string'
    ) {
      return null;
    }
    const recordRef = entryRecord.record === undefined ? null : asRecord(entryRecord.record);
    if (entryRecord.record !== undefined && recordRef === null) return null;
    const refKind = recordRef?.kind;
    const refId = recordRef?.id;
    if (recordRef !== null && (typeof refKind !== 'string' || typeof refId !== 'string')) return null;
    expired.push({
      key: entryRecord.key,
      rule: entryRecord.rule,
      findingRule: entryRecord.findingRule,
      ...(recordRef !== null ? { record: { kind: refKind as string, id: refId as string } } : {}),
      detail: entryRecord.detail
    });
  }
  return { emptySources, basisOverrides, gradeAPrimary, expired };
}

export function rustConvertRegister(
  register: ExceptionRegister | undefined,
  cutoff: number
): RustConvertedExceptions | null {
  if (!useRustBackend()) return null;
  if (typeof cutoff !== 'number' || !Number.isFinite(cutoff) || !Number.isInteger(cutoff)) return null;
  if (register === undefined || register === null) {
    if (BACKEND.native !== null) {
      return normalizeConvertedWire(parseJsonOrNull(BACKEND.native.convertRegisterJson(undefined, cutoff)));
    }
    if (BACKEND.wasm !== null) {
      return normalizeConvertedWire(parseJsonOrNull(BACKEND.wasm.convert_register_json(undefined, cutoff)));
    }
    return null;
  }
  const wire = registerToSnakeWire(register);
  if (wire === null) return null;
  const wireJson = JSON.stringify(wire);
  if (BACKEND.native !== null) {
    return normalizeConvertedWire(parseJsonOrNull(BACKEND.native.convertRegisterJson(wireJson, cutoff)));
  }
  if (BACKEND.wasm !== null) {
    return normalizeConvertedWire(parseJsonOrNull(BACKEND.wasm.convert_register_json(wireJson, cutoff)));
  }
  return null;
}

function normalizeResolveBatchInput(input: unknown): Record<string, unknown> | null {
  const record = asRecord(input);
  if (record === null) return null;
  const normalised: Record<string, unknown> = { ...record };
  if ('register' in normalised) {
    const register = normalised.register;
    if (register === undefined || register === null) {
      delete normalised.register;
    } else {
      const registerRecord = asRecord(register);
      if (registerRecord === null) return null;
      const alreadySnake =
        Array.isArray(registerRecord.source_exceptions) || Array.isArray(registerRecord.basis_overrides);
      if (!alreadySnake) {
        const asRegister = {
          sourceExceptions: registerRecord.sourceExceptions,
          basisOverrides: registerRecord.basisOverrides
        } as unknown as ExceptionRegister;
        const wire = registerToSnakeWire(asRegister);
        if (wire === null) return null;
        normalised.register = wire;
      }
    }
  }
  return normalised;
}

export function rustResolveBatch(input: unknown): ResolveBatchOutput | null {
  if (!useRustBackend()) return null;
  const normalised = normalizeResolveBatchInput(input);
  if (normalised === null) return null;
  const inputJson = stringifyJson(normalised);
  if (inputJson === null) return null;
  let parsed: unknown;
  if (BACKEND.native !== null) parsed = parseJsonOrNull(BACKEND.native.resolveBatchJson(inputJson));
  else if (BACKEND.wasm !== null) parsed = parseJsonOrNull(BACKEND.wasm.resolve_batch_json(inputJson));
  else return null;
  const record = asRecord(parsed);
  if (
    record === null ||
    !Array.isArray(record.intervals) ||
    !Array.isArray(record.basis) ||
    !Array.isArray(record.independentOrigins) ||
    !Array.isArray(record.findings) ||
    normalizeConvertedWire(record.exceptions) === null
  ) {
    return null;
  }
  return parsed as ResolveBatchOutput;
}

function expiredWireFrom(value: unknown): RustExpiredException[] | null {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) return null;
  const out: RustExpiredException[] = [];
  for (const entry of value) {
    const record = asRecord(entry);
    if (
      record === null ||
      typeof record.key !== 'string' ||
      typeof record.rule !== 'string' ||
      typeof record.findingRule !== 'string' ||
      typeof record.detail !== 'string'
    ) {
      return null;
    }
    const recordRef = record.record === undefined ? null : asRecord(record.record);
    if (record.record !== undefined && recordRef === null) return null;
    const refKind = recordRef?.kind;
    const refId = recordRef?.id;
    if (recordRef !== null && (typeof refKind !== 'string' || typeof refId !== 'string')) return null;
    out.push({
      key: record.key,
      rule: record.rule,
      findingRule: record.findingRule,
      ...(recordRef !== null ? { record: { kind: refKind as string, id: refId as string } } : {}),
      detail: record.detail
    });
  }
  return out;
}

function ruleContextToWire(ctx: unknown): Record<string, unknown> | null {
  const record = asRecord(ctx);
  if (record === null) return null;
  const records = asRecord(record.records);
  if (records === null) return null;
  const exceptionsRecord = asRecord(record.exceptions) ?? {};
  const emptySources = stringArrayFrom(exceptionsRecord.emptySources) ?? [];
  const basisOverrides = stringArrayFrom(exceptionsRecord.basisOverrides) ?? [];
  const gradeAPrimary = stringArrayFrom(exceptionsRecord.gradeAPrimary) ?? [];
  const expired = expiredWireFrom(exceptionsRecord.expired);
  const claimKinds = stringArrayFrom(record.claimKinds);
  if (expired === null || claimKinds === null) return null;
  const wire: Record<string, unknown> = {
    records,
    exceptions: { emptySources, basisOverrides, gradeAPrimary, expired },
    claimKinds
  };
  if (record.sourceRequiredKinds !== undefined) {
    const sourceRequiredKinds = stringArrayFrom(record.sourceRequiredKinds);
    if (sourceRequiredKinds === null) return null;
    wire.sourceRequiredKinds = sourceRequiredKinds;
  }
  if (record.verifiedExceptions !== undefined) {
    const verifiedExceptions = stringArrayFrom(record.verifiedExceptions);
    if (verifiedExceptions === null) return null;
    wire.verifiedExceptions = verifiedExceptions;
  }
  const resolved = asRecord(record.resolved);
  if (resolved !== null) {
    const origins = resolved.independentOrigins;
    if (origins instanceof Map && origins.size > 0) {
      const independentOrigins: Record<string, number> = {};
      for (const [key, value] of origins) {
        if (typeof key !== 'string' || typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
          return null;
        }
        independentOrigins[key] = value;
      }
      wire.independentOrigins = independentOrigins;
    } else if (Array.isArray(origins) && origins.length > 0) {
      const independentOrigins: Record<string, number> = {};
      for (const pair of origins) {
        if (
          !Array.isArray(pair) ||
          typeof pair[0] !== 'string' ||
          typeof pair[1] !== 'number' ||
          !Number.isInteger(pair[1]) ||
          pair[1] < 0
        ) {
          return null;
        }
        independentOrigins[pair[0]] = pair[1];
      }
      wire.independentOrigins = independentOrigins;
    }
  }
  if (Array.isArray(record.alignments) && record.alignments.length > 0) {
    wire.alignments = record.alignments;
  }
  if (record.captures instanceof Map && record.captures.size > 0) {
    const captures: Record<string, string> = {};
    for (const [hash, bytes] of record.captures) {
      if (typeof hash !== 'string' || !(bytes instanceof Uint8Array)) return null;
      captures[hash] = bytesToHex(bytes);
    }
    wire.captures = captures;
  }
  return wire;
}

export function rustRunKernelRules(ctx: unknown, only?: readonly string[]): Finding[] | null {
  if (!useRustBackend()) return null;
  const wire = ruleContextToWire(ctx);
  if (wire === null) return null;
  const ctxJson = stringifyJson(wire);
  if (ctxJson === null) return null;
  const onlyList = only === undefined ? undefined : stringArrayFrom(only);
  if (onlyList === null) return null;
  let parsed: unknown;
  if (BACKEND.native !== null) {
    parsed = parseJsonOrNull(
      onlyList === undefined ? BACKEND.native.runKernelRulesJson(ctxJson) : BACKEND.native.runKernelRulesJson(ctxJson, onlyList)
    );
  } else if (BACKEND.wasm !== null) {
    parsed = parseJsonOrNull(
      BACKEND.wasm.run_kernel_rules_json(ctxJson, onlyList === undefined ? undefined : JSON.stringify(onlyList))
    );
  } else {
    return null;
  }
  return Array.isArray(parsed) ? (parsed as Finding[]) : null;
}
