/**
 * kernel/rules.ts: findings and the validators that produce them.
 *
 * A data problem is a finding, never a thrown error: a rule id, a severity,
 * the record and one sentence. The build fails on any finding of severity
 * error.
 *
 * A rule declares which stage it runs in. `needs: 'parsed'` rules see records
 * as authored; `needs: 'resolved'` rules also see intervals and the derived
 * basis. The engine's validate() walks the register in order over the
 * resolved dataset; the atlas rules live in atlas/rules.
 *
 * The rules here read the same predicates the schema-level checks read,
 * so a record can never be reported by one and accepted by the other for the
 * same reason.
 */

import {
  deriveBasis,
  isBasisUpgrade,
  type BasisValue,
  type ConfidenceValue,
  type VerificationValue
} from './basis.ts';
import {
  basisOverrideGaps,
  basisOverridePair,
  missingSourceCitation,
  REQUIRED_SOURCE_KINDS
} from './envelope.ts';
import {
  assertShadowParity,
  isShadowMode,
  rustRunKernelRules,
  useRustBackend
} from './bridge.ts';
import { checkAlignmentSpan, type AlignmentRecord } from './alignment.ts';
import type { ConvertedExceptions } from './exceptions.ts';
import { countLineageEntries, countOrigins, type EvidenceLike } from './origins.ts';
import type { ResolvedInterval } from './time.ts';

/** Records as parsed, keyed by kind. */
export type ParsedRecords = Readonly<Record<string, readonly { id: string }[]>>;

/** One finding from one rule about one record. */
export interface Finding {
  rule: string;
  severity: 'error' | 'warning';
  record?: { kind: string; id: string };
  message: string;
}

/**
 * What resolve adds to the parsed records. A rule that needs it declares
 * `needs: 'resolved'`; the runner always provides it.
 */
export interface ResolvedView {
  /** `kind:id` to the record, every kind. */
  readonly index: ReadonlyMap<string, { kind: string; record: { id: string } }>;
  /** The derived basis of every claim record, by `kind:id`. */
  readonly basis: ReadonlyMap<string, BasisValue>;
  /** Independent origin count from evidence lineage, by `kind:id`. */
  readonly independentOrigins?: ReadonlyMap<string, number>;
  /** The resolved interval of every dated record, by `kind:id`. */
  readonly intervals: ReadonlyMap<string, ResolvedInterval>;
  /**
   * The dataset cutoff: the horizon no interval is asserted past. A rule that
   * reads an open end treats it as reaching exactly this far.
   */
  readonly cutoff: number;
}

/** What every rule is given. Built once per validate call. */
export interface RuleContext {
  readonly records: ParsedRecords;
  readonly exceptions: ConvertedExceptions;
  /** Kind names whose schema carries the claim envelope. */
  readonly claimKinds: ReadonlySet<string>;
  /**
   * The registries a company registration may name: the deployment's registry
   * vocabulary (`Deployment.registry.registries`), provided by the runner the
   * same way claimKinds is, so a rule never reads configuration it was handed
   * by the caller it is checking.
   */
  readonly registries: ReadonlySet<string>;
  /**
   * Kind names that must cite a source, when the deployment only requires a
   * subset (or a different set) of kinds. Absent, V12 falls back to
   * REQUIRED_SOURCE_KINDS.
   */
  readonly sourceRequiredKinds?: ReadonlySet<string>;
  /**
   * Record ids (or `kind:id` keys) excepted from V33: a record marked
   * verified without a human source-check review, by name.
   */
  readonly verifiedExceptions?: ReadonlySet<string>;
  /**
   * Optional per-relationship-type domain/range endpoint kind rules for V14,
   * overriding or extending the atlas defaults when supplied by a deployment.
   */
  readonly directionEndpoints?: Readonly<
    Record<
      string,
      {
        readonly from?: string;
        readonly to?: string;
        readonly fromKinds?: readonly string[];
        readonly toKinds?: readonly string[];
      }
    >
  >;
  /** Alignment records to check against captured sources, when the caller supplies them. */
  readonly alignments?: readonly AlignmentRecord[];
  /** Capture bytes by capture hash, used by the span check rule. */
  readonly captures?: ReadonlyMap<string, Uint8Array>;
  /** Present when the runner built the context; resolved-stage rules read it. */
  readonly resolved?: ResolvedView;
}

/**
 * A validator. `needs` says which stage it runs in: 'parsed' rules see records
 * as authored, 'resolved' rules also see intervals and derived basis.
 */
export interface Rule {
  id: string;
  /**
   * Other register ids this rule also enforces, when one check carries two
   * numbered validators. The register is built from `id` plus `covers`.
   */
  covers?: readonly string[];
  title: string;
  layer: 'kernel' | 'atlas' | 'deployment';
  severity: 'error' | 'warning';
  needs: 'parsed' | 'resolved';
  run(ctx: RuleContext): Finding[];
}

/** Every record of one kind, as authored, with the fields a rule reads. */
type LooseRecord = {
  id?: unknown;
  sources?: unknown[];
  confidence?: unknown;
  verification?: unknown;
  basis?: unknown;
  review?: unknown;
  reasoning?: unknown;
  falsifiable_by?: unknown;
  basis_override_reason?: unknown;
  tier?: unknown;
  evidence?: unknown;
  source_relation?: unknown;
  independence?: unknown;
  disputes?: unknown;
};

function rows(ctx: RuleContext, kind: string): LooseRecord[] {
  return (ctx.records[kind] ?? []) as unknown as LooseRecord[];
}

function kinds(ctx: RuleContext): string[] {
  return Object.keys(ctx.records);
}

function idOf(record: LooseRecord): string {
  return typeof record.id === 'string' ? record.id : '';
}

function runKernelRuleWithRust(
  id: string,
  ctx: RuleContext,
  tsRun: (ctx: RuleContext) => Finding[]
): Finding[] {
  if (useRustBackend()) {
    const rust = rustRunKernelRules(ctx, [id]);
    if (rust !== null) {
      if (isShadowMode()) assertShadowParity(`rules.${id}`, rust, tsRun(ctx));
      return rust;
    }
  }
  return tsRun(ctx);
}

// ---------------------------------------------------------------------------------------------
// V12: a claim record cites at least one source, or is registered as not yet
// ---------------------------------------------------------------------------------------------

function runV12Ts(ctx: RuleContext): Finding[] {
    const findings: Finding[] = [];
    const required = ctx.sourceRequiredKinds ?? REQUIRED_SOURCE_KINDS;
    for (const kind of kinds(ctx)) {
      if (!required.has(kind)) continue;
      for (const record of rows(ctx, kind)) {
        const id = idOf(record);
        // missingSourceCitation carries the default required set inside it, so
        // a deployment-supplied set is checked with the same predicate spelled
        // out: no sources, and no live no-source exception for this record.
        const missing =
          required === REQUIRED_SOURCE_KINDS
            ? missingSourceCitation(kind, { id, sources: record.sources }, ctx.exceptions)
            : (record.sources?.length ?? 0) === 0 && !ctx.exceptions.emptySources.has(`${kind}:${id}`);
        if (!missing) {
          continue;
        }
        findings.push({
          rule: 'V12',
          severity: 'error',
          record: { kind, id: idOf(record) },
          message:
            'every claim record must cite at least one source, or be listed in the exception register with an owner and a deadline'
        });
      }
    }
    return findings;
}

export const V12: Rule = Object.freeze({
  id: 'V12',
  title: 'Every claim record cites at least one source, or is a live exception',
  layer: 'kernel',
  severity: 'error',
  needs: 'parsed',
  run(ctx: RuleContext): Finding[] {
    return runKernelRuleWithRust('V12', ctx, runV12Ts);
  }
});

// ---------------------------------------------------------------------------------------------
// V25: grade A means a primary record, not "we are confident"
// ---------------------------------------------------------------------------------------------

/** A source's tier by id, read from the parsed source register. */
function tierById(ctx: RuleContext): Map<string, number> {
  const tiers = new Map<string, number>();
  for (const source of rows(ctx, 'source')) {
    if (typeof source.id === 'string' && typeof source.tier === 'number') {
      tiers.set(source.id, source.tier);
    }
  }
  return tiers;
}

function runV25Ts(ctx: RuleContext): Finding[] {
    const findings: Finding[] = [];
    const tiers = tierById(ctx);
    for (const kind of kinds(ctx)) {
      if (kind === 'source') continue;
      for (const record of rows(ctx, kind)) {
        if (record.confidence !== 'A') continue;
        const cited = (record.sources ?? []).filter((id): id is string => typeof id === 'string');
        const citedTiers = cited
          .map((id) => tiers.get(id))
          .filter((tier): tier is number => typeof tier === 'number');
        if (citedTiers.some((tier) => tier <= 2)) continue;

        const key = `${kind}:${idOf(record)}`;
        if (ctx.exceptions.gradeAPrimary.has(key)) {
          const authored = record.basis as BasisValue | undefined;
          if (deriveBasis('A', record.verification as VerificationValue, authored) === 'reported') {
            findings.push({
              rule: 'V25',
              severity: 'warning',
              record: { kind, id: idOf(record) },
              message:
                'grade A with a reported kind and no tier-1/2 source (V26): the exception is live, but the claim reads stronger than its evidence'
            });
          }
          continue;
        }

        const shown = citedTiers.length
          ? `tier ${[...new Set(citedTiers)].sort().join('/')}`
          : 'no resolvable source tier';
        findings.push({
          rule: 'V25',
          severity: 'error',
          record: { kind, id: idOf(record) },
          message: `grade A must cite at least one tier-1 or tier-2 source (V25); it cites ${shown} and is not listed in the exception register`
        });
      }
    }
    return findings;
}

export const V25: Rule = Object.freeze({
  id: 'V25',
  title: 'A grade-A claim record cites a tier-1 or tier-2 source, or is a live exception',
  layer: 'kernel',
  severity: 'error',
  needs: 'parsed',
  run(ctx: RuleContext): Finding[] {
    return runKernelRuleWithRust('V25', ctx, runV25Ts);
  }
});

// ---------------------------------------------------------------------------------------------
// V27: an authored basis stronger than the grade implies owes its provenance
// ---------------------------------------------------------------------------------------------

function runV27Ts(ctx: RuleContext): Finding[] {
    const findings: Finding[] = [];
    for (const kind of kinds(ctx)) {
      if (!ctx.claimKinds.has(kind)) continue;
      for (const record of rows(ctx, kind)) {
        if (!record.basis || !record.confidence) continue;
        const derived = deriveBasis(
          record.confidence as ConfidenceValue,
          record.verification as VerificationValue,
          undefined
        );
        if (!isBasisUpgrade(record.basis as BasisValue, derived)) continue;
        const key = `${kind}:${idOf(record)}:${derived}>${String(record.basis)}`;
        if (ctx.exceptions.basisOverrides.has(key)) continue;
        const pair = basisOverridePair(record, derived);
        for (const missing of basisOverrideGaps(record, derived)) {
          findings.push({
            rule: 'V27',
            severity: 'error',
            record: { kind, id: idOf(record) },
            message: `${pair}: ${missing}`
          });
        }
      }
    }
    return findings;
}

export const V27: Rule = Object.freeze({
  id: 'V27',
  title: 'A basis override carries a review, reasoning, a falsifier where owed, a source and a reason',
  layer: 'kernel',
  severity: 'error',
  needs: 'parsed',
  run(ctx: RuleContext): Finding[] {
    return runKernelRuleWithRust('V27', ctx, runV27Ts);
  }
});

// ---------------------------------------------------------------------------------------------
// V33: a verified record carries a human source-check review
// ---------------------------------------------------------------------------------------------

/**
 * True when a record does not claim to be verified, or when its verification
 * is grounded in a review made by a human as a source check. An agent pass
 * and an unrecorded check both leave a verified record ungrounded.
 */
export function verifiedGrounded(record: { verification?: unknown; review?: unknown }): boolean {
  if (record.verification !== 'verified') return true;
  const review = record.review;
  if (typeof review !== 'object' || review === null) return false;
  const { actor, method } = review as { actor?: unknown; method?: unknown };
  return actor === 'human' && method === 'source-check';
}

function runV33Ts(ctx: RuleContext): Finding[] {
    const findings: Finding[] = [];
    for (const kind of kinds(ctx)) {
      if (kind === 'source' || kind === 'verification' || kind === 'group-layer') continue;
      for (const record of rows(ctx, kind)) {
        const id = idOf(record);
        if (ctx.verifiedExceptions?.has(id) || ctx.verifiedExceptions?.has(`${kind}:${id}`)) continue;
        if (verifiedGrounded(record)) continue;
        findings.push({
          rule: 'V33',
          severity: 'error',
          record: { kind, id },
          message:
            'verification "verified" needs a review with actor human and method source-check (V33); an agent pass or an unrecorded check cannot make a record verified'
        });
      }
    }
    return findings;
}

export const V33: Rule = Object.freeze({
  id: 'V33',
  title: 'A record marked verified carries a desk-stamped source-check review record (role label, not authenticated identity)',
  layer: 'kernel',
  severity: 'error',
  needs: 'parsed',
  run(ctx: RuleContext): Finding[] {
    return runKernelRuleWithRust('V33', ctx, runV33Ts);
  }
});

// ---------------------------------------------------------------------------------------------
// V26: multi-source corroboration matches the origin count evidence lineage computes
// ---------------------------------------------------------------------------------------------

function runV26Ts(ctx: RuleContext): Finding[] {
  const findings: Finding[] = [];
  for (const kind of kinds(ctx)) {
    if (!ctx.claimKinds.has(kind)) continue;
    for (const record of rows(ctx, kind)) {
      const id = idOf(record);
      const evidence = Array.isArray(record.evidence)
        ? (record.evidence as readonly EvidenceLike[])
        : undefined;
      const computed = ctx.resolved?.independentOrigins?.get(`${kind}:${id}`) ?? countOrigins(evidence);
      if (computed === undefined) continue;
      const declaredIndependence =
        typeof record.independence === 'number' && Number.isFinite(record.independence)
          ? record.independence
          : undefined;
      const relation = typeof record.source_relation === 'string' ? record.source_relation : undefined;
      if (declaredIndependence !== undefined && declaredIndependence > computed) {
        findings.push({
          rule: 'V26',
          severity: 'warning',
          record: { kind, id },
          message: `declared independence ${declaredIndependence} exceeds computed independentOrigins ${computed} from evidence lineage (V26)`
        });
      }
      if (relation === 'corroborated-report' && computed < 2) {
        findings.push({
          rule: 'V26',
          severity: 'warning',
          record: { kind, id },
          message: `source_relation "corroborated-report" collapses to ${computed} independent origin(s) from evidence lineage (V26)`
        });
      } else if (declaredIndependence === undefined && relation === undefined && computed === 1) {
        const lineageCount = countLineageEntries(evidence);
        if (lineageCount >= 2) {
          findings.push({
            rule: 'V26',
            severity: 'warning',
            record: { kind, id },
            message: `${lineageCount} evidence entries with lineage collapse to 1 independent origin (V26)`
          });
        }
      }
    }
  }
  return findings;
}

export const V26: Rule = Object.freeze({
  id: 'V26',
  title: 'Multi-source corroboration matches computed independent origin count from evidence lineage',
  layer: 'kernel',
  severity: 'warning',
  needs: 'resolved',
  run(ctx: RuleContext): Finding[] {
    return runKernelRuleWithRust('V26', ctx, runV26Ts);
  }
});

// ---------------------------------------------------------------------------------------------
// V34: alignment spans match the captured source bytes
// ---------------------------------------------------------------------------------------------

function runV34Ts(ctx: RuleContext): Finding[] {
  if (!ctx.alignments?.length) return [];
  const findings: Finding[] = [];
  for (const alignment of ctx.alignments) {
    const hasSpan = alignment.slots.some((s) => s.span !== undefined);
    if (hasSpan) {
      const capture = ctx.captures?.get(alignment.captureHash);
      if (capture === undefined) {
        findings.push({
          rule: 'V34',
          severity: 'warning',
          record: { kind: alignment.record.kind, id: alignment.record.id },
          message: `alignment ${alignment.id}: capture ${alignment.captureHash} not provided for span verification (V34)`
        });
      } else {
        const checked = checkAlignmentSpan(alignment, capture);
        for (const issue of checked.issues) {
          findings.push({
            rule: 'V34',
            severity: 'warning',
            record: { kind: alignment.record.kind, id: alignment.record.id },
            message: `alignment ${alignment.id} ${issue.message} (V34)`
          });
        }
      }
    }
    for (const slot of alignment.slots) {
      if (slot.span === undefined && slot.flag === 'span-not-found') {
        findings.push({
          rule: 'V34',
          severity: 'warning',
          record: { kind: alignment.record.kind, id: alignment.record.id },
          message: `alignment ${alignment.id} slot "${slot.slot}": flagged span-not-found (V34)`
        });
      }
    }
  }
  return findings;
}

export const V34: Rule = Object.freeze({
  id: 'V34',
  title: 'Alignment spans match the captured source bytes',
  layer: 'kernel',
  severity: 'warning',
  needs: 'parsed',
  run(ctx: RuleContext): Finding[] {
    return runKernelRuleWithRust('V34', ctx, runV34Ts);
  }
});

// ---------------------------------------------------------------------------------------------
// V35: contradicted alignment findings are flagged for human review
// ---------------------------------------------------------------------------------------------

function runV35Ts(ctx: RuleContext): Finding[] {
  if (!ctx.alignments?.length) return [];
  const findings: Finding[] = [];
  for (const alignment of ctx.alignments) {
    const contradictedSlots = alignment.slots
      .filter((s) => s.verdict === 'contradicted')
      .map((s) => s.slot);
    if (contradictedSlots.length > 0) {
      findings.push({
        rule: 'V35',
        severity: 'warning',
        record: { kind: alignment.record.kind, id: alignment.record.id },
        message: `alignment ${alignment.id} (${alignment.sourceId}) contradicts record on slot(s) ${contradictedSlots.join(', ')}; flagged for human review (V35)`
      });
    } else if (alignment.verdict === 'contradicted') {
      findings.push({
        rule: 'V35',
        severity: 'warning',
        record: { kind: alignment.record.kind, id: alignment.record.id },
        message: `alignment ${alignment.id} (${alignment.sourceId}) has verdict "contradicted"; flagged for human review (V35)`
      });
    }
  }
  return findings;
}

export const V35: Rule = Object.freeze({
  id: 'V35',
  title: 'Contradicted alignment findings are flagged for human review',
  layer: 'kernel',
  severity: 'warning',
  needs: 'parsed',
  run(ctx: RuleContext): Finding[] {
    return runKernelRuleWithRust('V35', ctx, runV35Ts);
  }
});

// ---------------------------------------------------------------------------------------------
// V36: every cited source id resolves to a source record
// ---------------------------------------------------------------------------------------------

/** Known source ids from the parsed source register. */
function sourceIdSet(ctx: RuleContext): Set<string> {
  const ids = new Set<string>();
  for (const source of rows(ctx, 'source')) {
    const id = idOf(source);
    if (id.length > 0) ids.add(id);
  }
  return ids;
}

function runV36Ts(ctx: RuleContext): Finding[] {
  const findings: Finding[] = [];
  const knownSources = sourceIdSet(ctx);
  for (const kind of kinds(ctx)) {
    if (kind === 'source' || !ctx.claimKinds.has(kind)) continue;
    for (const record of rows(ctx, kind)) {
      const id = idOf(record);
      if (Array.isArray(record.sources)) {
        for (const sourceId of record.sources) {
          if (typeof sourceId !== 'string') continue;
          if (!knownSources.has(sourceId)) {
            findings.push({
              rule: 'V36',
              severity: 'error',
              record: { kind, id },
              message: `source "${sourceId}" does not resolve to a source record (V36)`
            });
          }
        }
      }
      if (Array.isArray(record.disputes)) {
        for (const dispute of record.disputes) {
          if (typeof dispute !== 'object' || dispute === null || Array.isArray(dispute)) continue;
          const sourceId = (dispute as { source?: unknown }).source;
          if (typeof sourceId !== 'string' || sourceId.length === 0) continue;
          if (!knownSources.has(sourceId)) {
            findings.push({
              rule: 'V36',
              severity: 'error',
              record: { kind, id },
              message: `dispute source "${sourceId}" does not resolve to a source record (V36)`
            });
          }
        }
      }
    }
  }
  return findings;
}

export const V36: Rule = Object.freeze({
  id: 'V36',
  title: 'Every cited source id resolves to a source record',
  layer: 'kernel',
  severity: 'error',
  needs: 'parsed',
  run(ctx: RuleContext): Finding[] {
    return runKernelRuleWithRust('V36', ctx, runV36Ts);
  }
});

/** The kernel rules, in register order. */
export const KERNEL_RULES: readonly Rule[] = Object.freeze([V12, V25, V27, V33, V26, V34, V35, V36]);
