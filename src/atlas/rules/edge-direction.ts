/**
 * atlas/rules/edge-direction.ts: V14, directed edge endpoints have the kinds
 * fixed by the ontology.
 *
 * For relationship types whose orientation is fixed by the ontology (for
 * instance, a board seat is held by a person, a prosecution targets a person,
 * ownership points at an institution), this rule checks endpoint kinds so a
 * reversed edge cannot land silently.
 *
 * Ported from DeepTunisia's build-data.ts V14 check.
 */

import type { Finding, Rule, RuleContext } from '../../kernel/rules.ts';

export type EndpointKind = 'person' | 'institution';

export type DirectionEndpointRule = {
  from?: EndpointKind;
  to?: EndpointKind;
};

export const DEFAULT_DIRECTION_ENDPOINTS: Readonly<Record<string, DirectionEndpointRule>> = Object.freeze({
  prosecution: { from: 'institution', to: 'person' },
  board: { from: 'person' },
  ownership: { to: 'institution' },
  shareholder: { to: 'institution' },
  oversight: { from: 'institution', to: 'institution' },
  'regulatory-authority': { from: 'institution', to: 'institution' }
});

type RelationshipRow = {
  id?: unknown;
  type?: unknown;
  from?: unknown;
  to?: unknown;
};

export const V14: Rule = Object.freeze({
  id: 'V14',
  title: 'Directed edge endpoints have the kinds fixed by the ontology',
  layer: 'atlas',
  severity: 'error',
  needs: 'parsed',
  run(ctx: RuleContext): Finding[] {
    const findings: Finding[] = [];
    const personIds = new Set((ctx.records.person ?? []).map((r) => r.id));
    const relationships = (ctx.records.relationship ?? []) as unknown as RelationshipRow[];

    for (const rel of relationships) {
      const relType = typeof rel.type === 'string' ? rel.type : '';
      if (!Object.hasOwn(DEFAULT_DIRECTION_ENDPOINTS, relType)) continue;
      const rule = DEFAULT_DIRECTION_ENDPOINTS[relType];
      const id = typeof rel.id === 'string' ? rel.id : '';
      const from = typeof rel.from === 'string' ? rel.from : String(rel.from ?? '');
      const to = typeof rel.to === 'string' ? rel.to : String(rel.to ?? '');
      const fromPerson = personIds.has(from);
      const toPerson = personIds.has(to);

      if (rule.from === 'person' && !fromPerson) {
        findings.push({
          rule: 'V14',
          severity: 'error',
          record: { kind: 'relationship', id },
          message: `${relType} is directed: "from" must be a person, got "${from}" (V14)`
        });
      }
      if (rule.from === 'institution' && fromPerson) {
        findings.push({
          rule: 'V14',
          severity: 'error',
          record: { kind: 'relationship', id },
          message: `${relType} is directed: "from" must be an institution, got "${from}" (V14)`
        });
      }
      if (rule.to === 'person' && !toPerson) {
        findings.push({
          rule: 'V14',
          severity: 'error',
          record: { kind: 'relationship', id },
          message: `${relType} is directed: "to" must be a person, got "${to}" (V14)`
        });
      }
      if (rule.to === 'institution' && toPerson) {
        findings.push({
          rule: 'V14',
          severity: 'error',
          record: { kind: 'relationship', id },
          message: `${relType} is directed: "to" must be an institution, got "${to}" (V14)`
        });
      }
    }

    return findings;
  }
});
