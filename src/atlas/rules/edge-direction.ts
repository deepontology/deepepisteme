/**
 * atlas/rules/edge-direction.ts: V14, directed edge endpoints have the kinds
 * fixed by the ontology.
 *
 * Checks every relationship type declared in `relationshipEndpoints` (all 30
 * default atlas relationship types) plus any deployment overrides supplied via
 * `ctx.directionEndpoints`. Endpoints are checked against actual record kinds
 * in `ctx.records`, never by a person-vs-not-person shortcut.
 */

import type { Finding, Rule, RuleContext } from '../../kernel/rules.ts';
import {
  relationshipEndpoints,
  type RelationshipEndpointKind
} from '../vocabulary.ts';

export type EndpointKind = RelationshipEndpointKind;

export type DirectionEndpointRule = {
  readonly from?: EndpointKind;
  readonly to?: EndpointKind;
  readonly fromKinds?: readonly EndpointKind[];
  readonly toKinds?: readonly EndpointKind[];
};

export const DEFAULT_DIRECTION_ENDPOINTS: Readonly<Record<string, DirectionEndpointRule>> = Object.freeze(
  Object.fromEntries(
    Object.entries(relationshipEndpoints).map(([type, spec]) => [
      type,
      Object.freeze({
        fromKinds: Object.freeze([...spec.fromKinds]),
        toKinds: Object.freeze([...spec.toKinds])
      })
    ])
  )
);

type RelationshipRow = {
  id?: unknown;
  type?: unknown;
  from?: unknown;
  to?: unknown;
};

function allowedKinds(
  rule: DirectionEndpointRule,
  side: 'from' | 'to'
): readonly EndpointKind[] | undefined {
  const plural = side === 'from' ? rule.fromKinds : rule.toKinds;
  if (plural && plural.length > 0) return plural;
  const singular = side === 'from' ? rule.from : rule.to;
  return singular ? [singular] : undefined;
}

function withArticle(kind: string): string {
  return /^[aeiou]/i.test(kind) ? `an ${kind}` : `a ${kind}`;
}

function formatAllowedKinds(kinds: readonly string[]): string {
  if (kinds.length === 1) return withArticle(kinds[0]);
  const first = withArticle(kinds[0]);
  if (kinds.length === 2) return `${first} or ${kinds[1]}`;
  return `${first}, ${kinds.slice(1, -1).join(', ')} or ${kinds[kinds.length - 1]}`;
}

function buildRecordKindIndex(records: RuleContext['records']): Map<string, Set<string>> {
  const byId = new Map<string, Set<string>>();
  for (const [kind, rows] of Object.entries(records)) {
    for (const row of rows ?? []) {
      if (typeof row.id !== 'string' || row.id.length === 0) continue;
      let kinds = byId.get(row.id);
      if (!kinds) {
        kinds = new Set<string>();
        byId.set(row.id, kinds);
      }
      kinds.add(kind);
    }
  }
  return byId;
}

function matchesAnyKind(actual: Set<string> | undefined, allowed: readonly string[]): boolean {
  if (!actual || actual.size === 0) return false;
  return allowed.some((kind) => actual.has(kind));
}

export const V14: Rule = Object.freeze({
  id: 'V14',
  title: 'Directed edge endpoints have the kinds fixed by the ontology',
  layer: 'atlas',
  severity: 'error',
  needs: 'parsed',
  run(ctx: RuleContext): Finding[] {
    const findings: Finding[] = [];
    const kindIndex = buildRecordKindIndex(ctx.records);
    const relationships = (ctx.records.relationship ?? []) as unknown as RelationshipRow[];
    const rules = ctx.directionEndpoints
      ? { ...DEFAULT_DIRECTION_ENDPOINTS, ...ctx.directionEndpoints }
      : DEFAULT_DIRECTION_ENDPOINTS;

    for (const rel of relationships) {
      const relType = typeof rel.type === 'string' ? rel.type : '';
      if (!Object.hasOwn(rules, relType)) continue;
      const rule = rules[relType];
      if (!rule) continue;
      const id = typeof rel.id === 'string' ? rel.id : '';
      const from = typeof rel.from === 'string' ? rel.from : String(rel.from ?? '');
      const to = typeof rel.to === 'string' ? rel.to : String(rel.to ?? '');

      const fromAllowed = allowedKinds(rule, 'from');
      if (fromAllowed && !matchesAnyKind(kindIndex.get(from), fromAllowed)) {
        findings.push({
          rule: 'V14',
          severity: 'error',
          record: { kind: 'relationship', id },
          message: `${relType} is directed: "from" must be ${formatAllowedKinds(fromAllowed)}, got "${from}" (V14)`
        });
      }

      const toAllowed = allowedKinds(rule, 'to');
      if (toAllowed && !matchesAnyKind(kindIndex.get(to), toAllowed)) {
        findings.push({
          rule: 'V14',
          severity: 'error',
          record: { kind: 'relationship', id },
          message: `${relType} is directed: "to" must be ${formatAllowedKinds(toAllowed)}, got "${to}" (V14)`
        });
      }
    }

    return findings;
  }
});
