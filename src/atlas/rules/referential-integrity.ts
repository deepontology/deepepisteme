/**
 * atlas/rules/referential-integrity.ts: V37, structural entity references
 * resolve to existing records of the matching kinds.
 *
 * Checks:
 * - `relationship.from` / `relationship.to` -> entity records (`person`,
 *   `institution`, `company`, `role`, `place`, or deployment `extraKinds`)
 * - `position.holder` -> `person`, `position.role` -> `role`
 * - `role.institution` -> `institution` or `company`
 * - `event.actors[]` -> `person`, `event.institutions[]` -> `institution` or
 *   `company`, `event.causes[]` / `event.consequences[]` -> `event`
 * - `event.contested[].source` -> `source`
 */

import type { Finding, Rule, RuleContext } from '../../kernel/rules.ts';

/** Built-in kinds that represent edges, metadata, or scaffolding rather than entity nodes. */
const NON_ENTITY_KINDS: ReadonlySet<string> = new Set([
  'source',
  'question',
  'hypothesis',
  'verification',
  'alignment',
  'position',
  'relationship',
  'event',
  'era',
  'agreement',
  'world-claim',
  'contract',
  'licence',
  'vacancy',
  'declaration',
  'education',
  'group-layer'
]);

function idSet(ctx: RuleContext, kinds: readonly string[]): Set<string> {
  const ids = new Set<string>();
  for (const kind of kinds) {
    for (const row of ctx.records[kind] ?? []) {
      if (typeof row.id === 'string' && row.id.length > 0) ids.add(row.id);
    }
  }
  return ids;
}

/** Shared by V37 and the JSON-LD endpoint index, including deployment kinds. */
export function isEntityKind(kind: string): boolean {
  return !NON_ENTITY_KINDS.has(kind);
}

function entityIdSet(ctx: RuleContext): Set<string> {
  const ids = new Set<string>();
  for (const [kind, rows] of Object.entries(ctx.records)) {
    if (!isEntityKind(kind)) continue;
    for (const row of rows ?? []) {
      if (typeof row.id === 'string' && row.id.length > 0) ids.add(row.id);
    }
  }
  return ids;
}

function strId(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function rowsOf(ctx: RuleContext, kind: string): readonly Record<string, unknown>[] {
  return (ctx.records[kind] ?? []) as unknown as readonly Record<string, unknown>[];
}

export const V37: Rule = Object.freeze({
  id: 'V37',
  title: 'Entity references and contested event citations resolve to records of the matching kinds',
  layer: 'atlas',
  severity: 'error',
  needs: 'parsed',
  run(ctx: RuleContext): Finding[] {
    const findings: Finding[] = [];
    const entityIds = entityIdSet(ctx);
    const personIds = idSet(ctx, ['person']);
    const roleIds = idSet(ctx, ['role']);
    const orgIds = idSet(ctx, ['institution', 'company']);
    const eventIds = idSet(ctx, ['event']);
    const sourceIds = idSet(ctx, ['source']);

    for (const rel of rowsOf(ctx, 'relationship')) {
      const id = strId(rel.id);
      const from = rel.from;
      const to = rel.to;
      if (typeof from === 'string' && !entityIds.has(from)) {
        findings.push({
          rule: 'V37',
          severity: 'error',
          record: { kind: 'relationship', id },
          message: `relationship "from" "${from}" does not resolve to an entity record (V37)`
        });
      }
      if (typeof to === 'string' && !entityIds.has(to)) {
        findings.push({
          rule: 'V37',
          severity: 'error',
          record: { kind: 'relationship', id },
          message: `relationship "to" "${to}" does not resolve to an entity record (V37)`
        });
      }
    }

    for (const pos of rowsOf(ctx, 'position')) {
      const id = strId(pos.id);
      if (typeof pos.holder === 'string' && !personIds.has(pos.holder)) {
        findings.push({
          rule: 'V37',
          severity: 'error',
          record: { kind: 'position', id },
          message: `position "holder" "${pos.holder}" does not resolve to a person record (V37)`
        });
      }
      if (typeof pos.role === 'string' && !roleIds.has(pos.role)) {
        findings.push({
          rule: 'V37',
          severity: 'error',
          record: { kind: 'position', id },
          message: `position "role" "${pos.role}" does not resolve to a role record (V37)`
        });
      }
    }

    for (const role of rowsOf(ctx, 'role')) {
      const id = strId(role.id);
      if (typeof role.institution === 'string' && !orgIds.has(role.institution)) {
        findings.push({
          rule: 'V37',
          severity: 'error',
          record: { kind: 'role', id },
          message: `role "institution" "${role.institution}" does not resolve to an institution or company record (V37)`
        });
      }
    }

    for (const ev of rowsOf(ctx, 'event')) {
      const id = strId(ev.id);
      if (Array.isArray(ev.actors)) {
        for (const actor of ev.actors) {
          if (typeof actor === 'string' && !personIds.has(actor)) {
            findings.push({
              rule: 'V37',
              severity: 'error',
              record: { kind: 'event', id },
              message: `event "actors" entry "${actor}" does not resolve to a person record (V37)`
            });
          }
        }
      }
      if (Array.isArray(ev.institutions)) {
        for (const inst of ev.institutions) {
          if (typeof inst === 'string' && !orgIds.has(inst)) {
            findings.push({
              rule: 'V37',
              severity: 'error',
              record: { kind: 'event', id },
              message: `event "institutions" entry "${inst}" does not resolve to an institution or company record (V37)`
            });
          }
        }
      }
      if (Array.isArray(ev.causes)) {
        for (const cause of ev.causes) {
          if (typeof cause === 'string' && !eventIds.has(cause)) {
            findings.push({
              rule: 'V37',
              severity: 'error',
              record: { kind: 'event', id },
              message: `event "causes" entry "${cause}" does not resolve to an event record (V37)`
            });
          }
        }
      }
      if (Array.isArray(ev.consequences)) {
        for (const consequence of ev.consequences) {
          if (typeof consequence === 'string' && !eventIds.has(consequence)) {
            findings.push({
              rule: 'V37',
              severity: 'error',
              record: { kind: 'event', id },
              message: `event "consequences" entry "${consequence}" does not resolve to an event record (V37)`
            });
          }
        }
      }
      if (Array.isArray(ev.contested)) {
        for (let index = 0; index < ev.contested.length; index++) {
          const entry: unknown = ev.contested[index];
          if (entry === null || typeof entry !== 'object') continue;
          const source = (entry as Record<string, unknown>).source;
          if (typeof source === 'string' && !sourceIds.has(source)) {
            findings.push({
              rule: 'V37',
              severity: 'error',
              record: { kind: 'event', id },
              message: `event "contested[${index}].source" "${source}" does not resolve to a source record (V37)`
            });
          }
        }
      }
    }

    return findings;
  }
});
