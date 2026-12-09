/**
 * site/matrix.ts: the layer-by-layer network matrix, pure and domain-neutral.
 *
 * Which layers exchange ties, as a matrix: one cell per unordered pair of
 * layers, the diagonal holding ties inside a single layer. Counts are
 * undirected (a tie from A to B and a tie from B to A land in the same cell),
 * and the heat scale is set by the busiest cross-layer pair, never by the
 * diagonal, whose within-layer counts run far larger. No imports, no state:
 * layer names and ties in, a LayerMatrix out.
 */

/** One tie between two records, with the layer each endpoint sits in. */
export interface MatrixTie {
  id: string;
  from: string;
  to: string;
  type: string;
  basis: string;
  fromLayer: string;
  toLayer: string;
}

/** One unordered pair of layers (the diagonal pairs a layer with itself). */
export interface MatrixCell {
  row: string;
  col: string;
  count: number;
  ties: MatrixTie[];
  basisMix: Record<string, number>;
}

/** The full lower-triangular matrix plus its scale and totals. */
export interface LayerMatrix {
  layers: string[];
  cells: MatrixCell[];
  crossMax: number;
  totalCross: number;
  totalInternal: number;
}

/**
 * A perceptually uniform hue for the index-th of total layers, degrees on the
 * OKLCH wheel starting at 32. Hues step evenly (360 / total), so with the
 * handful of layers a deployment carries, neighbours sit at least 51 degrees
 * apart and never read as the same colour. Out-of-range indexes wrap, and a
 * non-positive total falls back to the start hue.
 */
export function layerHue(index: number, total: number): number {
  if (!Number.isFinite(index) || total <= 0) return 32;
  const step = 360 / total;
  const wrapped = ((index % total) + total) % total;
  const hue = (32 + wrapped * step) % 360;
  return hue < 0 ? hue + 360 : hue;
}

/**
 * Five heat steps on a square-root scale, set by the busiest cross-layer pair.
 * Zero ties are step 0; anything above crossMax holds at the top step 5.
 */
export function heatStep(count: number, crossMax: number): number {
  if (count <= 0) return 0;
  return Math.max(1, Math.min(5, Math.ceil(Math.sqrt(count / Math.max(1, crossMax)) * 5)));
}

/**
 * Build the lower-triangular layer matrix for a set of layer names.
 *
 * Cells are emitted row by row with row index >= column index, so each
 * unordered pair appears exactly once and (diagonal included) the matrix has
 * layers.length * (layers.length + 1) / 2 cells. A tie counts in the cell for
 * its two endpoint layers regardless of direction; ties naming a layer that
 * is not in the list are skipped. crossMax is the largest off-diagonal count
 * (at least 1), so a diagonal cell can never flatten the cross-layer ramp.
 */
export function buildLayerMatrix(layers: readonly string[], ties: readonly MatrixTie[]): LayerMatrix {
  const names: string[] = [];
  for (const layer of layers) {
    if (!names.includes(layer)) names.push(layer);
  }
  const indexOf = new Map(names.map((layer, i) => [layer, i]));
  const cells: MatrixCell[] = [];
  const byKey = new Map<string, MatrixCell>();
  for (let r = 0; r < names.length; r++) {
    for (let c = 0; c <= r; c++) {
      const cell: MatrixCell = { row: names[r], col: names[c], count: 0, ties: [], basisMix: {} };
      cells.push(cell);
      byKey.set(`${names[r]}|${names[c]}`, cell);
    }
  }
  for (const tie of ties) {
    const ia = indexOf.get(tie.fromLayer);
    const ib = indexOf.get(tie.toLayer);
    if (ia === undefined || ib === undefined) continue;
    const hi = Math.max(ia, ib);
    const lo = Math.min(ia, ib);
    const cell = byKey.get(`${names[hi]}|${names[lo]}`);
    if (!cell) continue;
    cell.count += 1;
    cell.ties.push(tie);
    cell.basisMix[tie.basis] = (cell.basisMix[tie.basis] ?? 0) + 1;
  }
  let crossMax = 1;
  let totalCross = 0;
  let totalInternal = 0;
  for (const cell of cells) {
    if (cell.row === cell.col) {
      totalInternal += cell.count;
    } else {
      totalCross += cell.count;
      if (cell.count > crossMax) crossMax = cell.count;
    }
  }
  return { layers: names, cells, crossMax, totalCross, totalInternal };
}
