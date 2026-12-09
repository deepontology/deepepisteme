/**
 * ops/diff.ts: what two datasets differ by, over the canonical projection.
 *
 * Pure extraction of the deeptunisia canonical-diff script: project both
 * sides with `project` from the kernel (drop paths applied, the wall-clock
 * timestamp replaced, keys sorted), walk the two projections together, and
 * group the differing paths by their last key name. Scalar changes are
 * counted per (key, old value, new value); added and removed leaves and
 * subtrees are counted per key. The report is a summary, not a patch: enough
 * to say what moved and no further. This module does no file or CLI work.
 */

import { project, type CanonicalOptions } from '../kernel/canonical.ts';

export type { CanonicalOptions };

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

export type DiffChangeKind = 'changed' | 'added' | 'removed';

export interface DiffChange {
  path: string;
  key: string;
  kind: DiffChangeKind;
  old: Json;
  new: Json;
}

export interface DiffScalar {
  /** JSON form of the old value, for display. */
  label: string;
  old: Json;
  new: Json;
  count: number;
  paths: readonly string[];
}

export interface DiffGroup {
  key: string;
  /** Total changed paths grouped under this key. */
  count: number;
  scalar: DiffScalar[];
  added: readonly string[];
  removed: readonly string[];
  changes: readonly DiffChange[];
}

export interface CanonicalDiffReport {
  groups: readonly DiffGroup[];
  changes: readonly DiffChange[];
  /** Total number of changed paths. */
  totalChanges: number;
  /** Alias for totalChanges, kept for callers that read the short name. */
  total: number;
  /** Alias for totalChanges: the changed-path count in the old CLI wording. */
  changedPaths: number;
  /** Number of distinct last keys among the changes. */
  keyCount: number;
  clean: boolean;
  hasDifferences: boolean;
}

function lastKey(path: string): string {
  const tail = path.includes('.') ? path.slice(path.lastIndexOf('.') + 1) : path;
  return tail.replace(/\[\d+\]/g, '') || '(root)';
}

function walk(a: Json, b: Json, path: string, out: DiffChange[]): void {
  if (a === b) return;
  const arrayA = Array.isArray(a);
  const arrayB = Array.isArray(b);
  if (arrayA && arrayB) {
    const len = Math.max(a.length, b.length);
    for (let i = 0; i < len; i++) {
      const child = `${path}[${i}]`;
      if (i >= a.length) out.push({ path: child, key: lastKey(path), kind: 'added', old: null, new: b[i] });
      else if (i >= b.length) out.push({ path: child, key: lastKey(path), kind: 'removed', old: a[i], new: null });
      else walk(a[i], b[i], child, out);
    }
    return;
  }
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    for (const key of keys) {
      const child = path ? `${path}.${key}` : key;
      if (!(key in a)) out.push({ path: child, key, kind: 'added', old: null, new: (b as Record<string, Json>)[key] });
      else if (!(key in b)) out.push({ path: child, key, kind: 'removed', old: (a as Record<string, Json>)[key], new: null });
      else walk((a as Record<string, Json>)[key], (b as Record<string, Json>)[key], child, out);
    }
    return;
  }
  out.push({ path, key: lastKey(path), kind: 'changed', old: a, new: b });
}

const show = (value: Json): string => JSON.stringify(value) ?? 'null';

/** Group the changes by last key, in the order the old CLI printed them. */
function groupChanges(changes: readonly DiffChange[]): DiffGroup[] {
  const byKey = new Map<string, DiffChange[]>();
  for (const change of changes) {
    const list = byKey.get(change.key) ?? [];
    list.push(change);
    byKey.set(change.key, list);
  }

  const groups: DiffGroup[] = [];
  const sorted = [...byKey].sort((x, y) => y[1].length - x[1].length || x[0].localeCompare(y[0]));
  for (const [key, list] of sorted) {
    const scalarByLabel = new Map<string, DiffScalar & { paths: string[] }>();
    const added: string[] = [];
    const removed: string[] = [];
    for (const change of list) {
      if (change.kind === 'added') added.push(change.path);
      else if (change.kind === 'removed') removed.push(change.path);
      else {
        const label = `${show(change.old)} -> ${show(change.new)}`;
        const prior = scalarByLabel.get(label);
        if (prior) {
          prior.count += 1;
          prior.paths.push(change.path);
        } else {
          scalarByLabel.set(label, { label, old: change.old, new: change.new, count: 1, paths: [change.path] });
        }
      }
    }
    const scalar = [...scalarByLabel.values()].sort((x, y) => y.count - x.count || x.label.localeCompare(y.label));
    groups.push({ key, count: list.length, scalar, added, removed, changes: list });
  }
  return groups;
}

/**
 * Compare two datasets over their canonical projections. `opts` is the
 * kernel's projection options, so a caller's drop paths (derived fields,
 * payload sizes) are ignored on both sides, and `meta.generated` never
 * counts as a difference.
 */
export function canonicalDiff(before: unknown, after: unknown, opts?: CanonicalOptions): CanonicalDiffReport {
  const projectedBefore = project(before, opts) as Json;
  const projectedAfter = project(after, opts) as Json;
  const changes: DiffChange[] = [];
  walk(projectedBefore, projectedAfter, '', changes);
  const groups = groupChanges(changes);
  return {
    groups,
    changes,
    totalChanges: changes.length,
    total: changes.length,
    changedPaths: changes.length,
    keyCount: groups.length,
    clean: changes.length === 0,
    hasDifferences: changes.length > 0
  };
}

/** The CLI wording of the old script, as one string with no trailing newline. */
export function formatCanonicalDiff(report: CanonicalDiffReport): string {
  if (report.totalChanges === 0) return 'no differences in the canonical projection';
  const lines: string[] = [];
  for (const group of report.groups) {
    lines.push(`${group.key}: ${group.count}`);
    for (const entry of group.scalar) lines.push(`  ${entry.count}x ${entry.label}`);
    if (group.added.length) {
      lines.push(
        `  added ${group.added.length}: ${group.added[0]}${group.added.length > 1 ? ` (+${group.added.length - 1} more)` : ''}`
      );
    }
    if (group.removed.length) {
      lines.push(
        `  removed ${group.removed.length}: ${group.removed[0]}${group.removed.length > 1 ? ` (+${group.removed.length - 1} more)` : ''}`
      );
    }
  }
  const total = report.totalChanges;
  const keys = report.keyCount;
  lines.push('');
  lines.push(`${total} changed path${total === 1 ? '' : 's'} across ${keys} key${keys === 1 ? '' : 's'}`);
  return lines.join('\n');
}
