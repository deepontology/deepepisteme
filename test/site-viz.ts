/**
 * test/site-viz.ts: pure geometry and matrix math for the site viz views.
 *
 * Covers src/site/rings.ts (weights, lens compression, core disc folding,
 * angle/point/arc, lane layout, chord/smooth, growthClock) and
 * src/site/matrix.ts (layerHue spread, symmetric counts, diagonal versus
 * cross-layer, crossMax, heatStep, basisMix), plus a few stylesheet checks
 * that theme.ts carries the classes the views emit.
 */

import { DAY, C, R, R0, TAU, f1, yearOfDay, startOfYear, fracOfDay, dayOf, baseWeight, weights, geometry, angle, point, arc, layout, smooth, chord, growthClock } from '../src/site/rings.ts';
import type { RingEvent } from '../src/site/rings.ts';
import { layerHue, heatStep, buildLayerMatrix } from '../src/site/matrix.ts';
import type { MatrixTie } from '../src/site/matrix.ts';
import { MAX_LAT, DEG, clampLat, normaliseLon, applyGlobeDrag, projectOrtho, greatCircleArc, WORLD_CONTINENTS, COUNTRY_CENTROIDS, initialGlobeCenter } from '../src/site/globe.ts';
import { INDEX_KEYS, DEFAULT_INDEX_WEIGHTS, DEFAULT_BASIS_WEIGHTS, computeEntityIndices, compositeScore, rankEntities, betweennessCentrality, shortestPathHops } from '../src/site/indices.ts';
import type { IndexWeights, EntityScore, ContributingRecordCounts } from '../src/site/indices.ts';
import { renderStylesheet } from '../src/site/theme.ts';
import type { SiteConfig } from '../src/site/config.ts';

let failures = 0;
let passes = 0;

function assert(name: string, cond: boolean, detail = ''): void {
  if (cond) {
    passes++;
    console.log(`  ✓ ${name}`);
  } else {
    failures++;
    console.error(`  ✗ ${name}${detail ? `: ${detail}` : ''}`);
  }
}

function approx(name: string, got: number, want: number, tol = 1e-6): void {
  assert(name, Math.abs(got - want) <= tol, `${got} !== ${want} (tol ${tol})`);
}

function inRange(name: string, got: number, lo: number, hi: number): void {
  assert(name, got >= lo && got <= hi, `${got} outside [${lo}, ${hi}]`);
}

function circularGap(a: number, b: number): number {
  const d = Math.abs(a - b) % 360;
  return Math.min(d, 360 - d);
}

// ---- rings: constants and calendar helpers ----
assert('DAY is one day in ms', DAY === 86_400_000);
assert('plate constants C/R/R0/TAU', C === 500 && R === 455 && R0 === 8 && TAU === 2.2);
approx('f1 rounds half up at one decimal', f1(1.25), 1.3, 1e-9);
approx('f1 rounds negative halves toward positive infinity', f1(-1.25), -1.2, 1e-9);
assert('dayOf inverts startOfYear', dayOf(Date.UTC(2001, 0, 1)) === startOfYear(2001));
assert('dayOf floors within-day remainders', dayOf(Date.UTC(2001, 0, 1) + DAY - 1) === startOfYear(2001));
assert('yearOfDay round-trips startOfYear', yearOfDay(startOfYear(1975)) === 1975);
assert('fracOfDay at Jan 1 is 0', fracOfDay(startOfYear(2001)) === 0);
inRange('fracOfDay mid-year is near a half', fracOfDay(startOfYear(2001) + 182), 0.49, 0.51);
inRange('fracOfDay on the last day is near 1', fracOfDay(startOfYear(2001) + 364), 0.99, 1);
assert('fracOfDay stays inside [0, 1) across a leap year', (() => {
  for (let d = startOfYear(2000); d < startOfYear(2001); d += 17) {
    const f = fracOfDay(d);
    if (f < 0 || f >= 1) return false;
  }
  return true;
})());

// ---- rings: base weights ----
approx('baseWeight(0) is the hairline weight', baseWeight(0), 0.5, 1e-12);
approx('baseWeight(1)', baseWeight(1), 1.5, 1e-12);
approx('baseWeight(16) adds 16^0.75 = 8', baseWeight(16), 8.5, 1e-9);
assert('baseWeight grows with count', baseWeight(100) > baseWeight(10) && baseWeight(10) > baseWeight(2) && baseWeight(2) > baseWeight(0));

// ---- rings: lens compression in weights() ----
const fiveYears = [2000, 2001, 2002, 2003, 2004];
const flatCounts = [8, 8, 8, 8, 8];
const lensAt2004 = weights(fiveYears, flatCounts, 2004, null);
approx('weights at lens year keep full weight', lensAt2004[4], baseWeight(8), 1e-9);
approx('one year before lens shrinks by exp(-1/TAU)', lensAt2004[3] / lensAt2004[4], Math.exp(-1 / TAU), 1e-9);
approx('four years before lens shrinks by exp(-4/TAU)', lensAt2004[0] / lensAt2004[4], Math.exp(-4 / TAU), 1e-9);
assert('older years are strictly thinner under a recent lens', lensAt2004[0] < lensAt2004[1] && lensAt2004[1] < lensAt2004[2] && lensAt2004[2] < lensAt2004[3]);
const lensFractional = weights(fiveYears, flatCounts, 2004.5, null);
approx('fractional lens adds the half-year shrink', lensFractional[3] / lensFractional[4], Math.exp(-1.5 / TAU), 1e-9);
approx('years at or after the lens floor are unshrunk', lensFractional[4], baseWeight(8), 1e-9);
const noLens = weights(fiveYears, flatCounts, 2000, null);
assert('lens at the first year shrinks nothing', noLens.every((w) => Math.abs(w - baseWeight(8)) < 1e-9));
approx('missing counts read as zero-event years', weights(fiveYears, [], 2000, null)[2], 0.5, 1e-12);

// ---- rings: growth front in weights() ----
const growDay = startOfYear(2003) + 100;
const growing = weights(fiveYears, flatCounts, 2000, growDay);
assert('years after the growth day have zero weight', growing[4] === 0);
approx('growth year scales by the fraction lived', growing[3], baseWeight(8) * (100 / 365), 1e-9);
approx('years before the growth year are untouched at an early lens', growing[2], baseWeight(8), 1e-9);
const growAtJan1 = weights(fiveYears, flatCounts, 2000, startOfYear(2003));
assert('growth year on Jan 1 keeps the 0.02 floor, not zero', growAtJan1[3] > 0 && growAtJan1[3] < baseWeight(8) * 0.03, String(growAtJan1[3]));

// ---- rings: geometry() radii ----
const tenYears = [2000, 2001, 2002, 2003, 2004, 2005, 2006, 2007, 2008, 2009];
const tenCounts = [0, 1, 2, 5, 10, 20, 8, 3, 1, 0];
const flat = geometry(tenYears, tenCounts, 2000, null, 5);
approx('first ring starts at the pith R0', flat.inner[0], R0, 1e-9);
approx('last ring ends at the bark R', flat.outer[flat.outer.length - 1], R, 1e-6);
approx('bark field is the last outer radius', flat.bark, R, 1e-6);
assert('radii are contiguous (inner[i+1] equals outer[i])', flat.inner.every((v, i) => i === 0 || Math.abs(v - flat.outer[i - 1]) < 1e-9));
assert('inner radii strictly increase', flat.inner.every((v, i) => i === 0 || v > flat.inner[i - 1]));
assert('every ring has positive thickness here', flat.outer.every((v, i) => v > flat.inner[i]));
const busy = geometry(tenYears, [0, 0, 0, 0, 100, 0, 0, 0, 0, 0], 2000, null, 5);
assert('a busy year is far thicker than a quiet year', busy.outer[4] - busy.inner[4] > 8 * (busy.outer[0] - busy.inner[0]));
const compressed = geometry(tenYears, [4, 4, 4, 4, 4, 4, 4, 4, 4, 4], 2009, null, 5);
const uncompressed = geometry(tenYears, [4, 4, 4, 4, 4, 4, 4, 4, 4, 4], 2000, null, 5);
assert('a recent lens thins the oldest ring', compressed.outer[0] - compressed.inner[0] < uncompressed.outer[0] - uncompressed.inner[0]);
assert('a recent lens thickens the share of the newest ring', compressed.outer[9] - compressed.inner[9] > uncompressed.outer[9] - uncompressed.inner[9]);
const growingGeo = geometry(tenYears, tenCounts, 2000, startOfYear(2005) + 10, 5);
assert('growth stops the bark at the growth year', Math.abs(growingGeo.bark - growingGeo.outer[5]) < 1e-9 && growingGeo.bark < R - 1);

// ---- rings: core disc folding ----
const twentyYears = Array.from({ length: 20 }, (_, i) => 1990 + i);
const cored = geometry(twentyYears, twentyYears.map(() => 1), 2009, null, 10);
assert('old thin years fold into a core disc', cored.coreEnd !== null && cored.coreEnd > 1995 && cored.coreEnd < 2009, String(cored.coreEnd));
assert('core disc radius is positive and well inside the bark', cored.rc > R0 && cored.rc < 150, String(cored.rc));
approx('core radius is the outer edge of the last folded year', cored.coreEnd === null ? -1 : cored.outer[cored.coreEnd - 1990], cored.rc, 1e-9);
const noCoreEarlyLens = geometry(twentyYears, twentyYears.map(() => 1), 1990, null, 10);
assert('no core disc when the lens sits at the start', noCoreEarlyLens.coreEnd === null && noCoreEarlyLens.rc === 0);
const noCoreGrowing = geometry(twentyYears, twentyYears.map(() => 1), 2009, startOfYear(2005), 10);
assert('no core disc while growing', noCoreGrowing.coreEnd === null && noCoreGrowing.rc === 0);
const singleFold = geometry([2000, 2001, 2002, 2003, 2004, 2005], [0, 10000, 1, 1, 1, 1], 2005, null, 5);
assert('a lone folded first year is cleared (no one-year core)', singleFold.coreEnd === null && singleFold.rc === 0, String(singleFold.coreEnd));

// ---- rings: angle, point, arc ----
approx('angle(0) is the top of the plate', angle(0, 1), -Math.PI / 2, 1e-12);
approx('angle(0.25) clockwise is due east', angle(0.25, 1), 0, 1e-12);
approx('angle(0.5) clockwise is the bottom', angle(0.5, 1), Math.PI / 2, 1e-12);
approx('angle honours the reversed direction', angle(0.25, -1), -Math.PI, 1e-12);
assert('point at radius 0 is the centre', point(0, 1.2345)[0] === C && point(0, 1.2345)[1] === C);
approx('point at the top', point(100, -Math.PI / 2)[1], 400, 1e-9);
approx('point at due east', point(100, 0)[0], 600, 1e-9);
assert('partial arc runs from start point to end point', arc(100, -Math.PI / 2, 0) === 'M500,400A100,100 0 0 1 600,500', arc(100, -Math.PI / 2, 0));
assert('counterclockwise arc clears the sweep flag', arc(100, 0, -Math.PI / 2).includes(' 0 0 0 '), arc(100, 0, -Math.PI / 2));
assert('arc wider than a semicircle sets the large-arc flag', arc(100, 0, (3 * Math.PI) / 2).includes(' 0 1 1 '));
const fullArc = arc(50, 0, 2 * Math.PI);
assert('full-circle arc draws two semicircle segments', fullArc.split('A').length - 1 === 2, fullArc);
assert('full-circle arc closes back on its start', fullArc.startsWith('M550,500') && fullArc.endsWith('550,500'), fullArc);

// ---- rings: layout() lanes ----
const layoutGeo = geometry([2000, 2001, 2002], [50, 50, 50], 2000, null, 4);
const jan2001 = startOfYear(2001) + 10;
const jul2001 = startOfYear(2001) + 190;
const sparse: RingEvent[] = [
  { i: 0, day: jan2001 },
  { i: 1, day: jul2001 }
];
const sparsePos = layout(sparse, [2000, 2001, 2002], layoutGeo, 4, 1);
assert('layout positions every in-range event', sparsePos[0] !== undefined && sparsePos[1] !== undefined);
assert('layout tags positions with their year', sparsePos[0]?.y === 2001 && sparsePos[1]?.y === 2001);
assert('layout radii stay inside their ring band', sparsePos.every((p) => p !== undefined && p.r >= layoutGeo.inner[1] - 1e-9 && p.r <= layoutGeo.outer[1] + 1e-9));
approx('layout angle matches the day fraction', sparsePos[0]?.a ?? NaN, angle(fracOfDay(jan2001), 1), 1e-9);
const reversedSparse = layout(sparse, [2000, 2001, 2002], layoutGeo, 4, -1);
approx('layout honours the reversed direction', reversedSparse[0]?.a ?? NaN, angle(fracOfDay(jan2001), -1), 1e-9);
const outOfRange: RingEvent[] = [{ i: 0, day: startOfYear(1990) }];
assert('layout skips events outside the year list', layout(outOfRange, [2000, 2001, 2002], layoutGeo, 4, 1)[0] === undefined);
const swapped: RingEvent[] = [
  { i: 1, day: jan2001 },
  { i: 0, day: jul2001 }
];
const swappedPos = layout(swapped, [2000, 2001, 2002], layoutGeo, 4, 1);
approx('layout results are indexed by e.i, not input order', swappedPos[0]?.a ?? NaN, angle(fracOfDay(jul2001), 1), 1e-9);
const sameDay: RingEvent[] = Array.from({ length: 8 }, (_, k) => ({ i: k, day: jan2001 }));
const sameDayPos = layout(sameDay, [2000, 2001, 2002], layoutGeo, 4, 1);
const distinctRadii = new Set(sameDayPos.map((p) => p?.r));
assert('marks on the same day spread onto distinct lanes', distinctRadii.size >= 4, `distinct radii: ${distinctRadii.size}`);
assert('same-day lanes stay inside the ring band', sameDayPos.every((p) => p !== undefined && p.r >= layoutGeo.inner[1] - 1e-9 && p.r <= layoutGeo.outer[1] + 1e-9));
const quietGeo = geometry([2000, 2001, 2002], [1000, 0, 1000], 2000, null, 4);
const quietPos = layout([{ i: 0, day: jan2001 }], [2000, 2001, 2002], quietGeo, 4, 1);
approx('a lone mark in a hairline ring sits on its centre line', quietPos[0]?.r ?? NaN, (quietGeo.inner[1] + quietGeo.outer[1]) / 2, 1e-6);
const coredPos = layout(
  [
    { i: 0, day: startOfYear(1992) + 30 },
    { i: 1, day: startOfYear(2008) + 30 }
  ],
  twentyYears,
  cored,
  10,
  1
);
assert('marks in folded years are flagged cored', coredPos[0]?.cored === true);
assert('marks in unfolded years are not flagged cored', coredPos[1]?.cored === false);

// ---- rings: smooth() and chord() ----
assert('smooth of nothing is empty', smooth([]) === '');
assert('smooth of one point is a lone move', smooth([[500, 500]]) === 'M500,500');
const smoothPath = smooth([
  [0, 0],
  [10, 20],
  [30, 40]
]);
assert('smooth emits one cubic per segment', smoothPath.split('C').length - 1 === 2, smoothPath);
assert('smooth ends on the last point', smoothPath.endsWith('30,40'), smoothPath);
assert('chord through the centre stays straight', chord([500, 100], [500, 900]) === 'M500,100Q500,500 500,900', chord([500, 100], [500, 900]));
assert('chord control point is pulled halfway to the centre', chord([600, 500], [500, 600]) === 'M600,500Q525,525 500,600', chord([600, 500], [500, 600]));

// ---- rings: growthClock() ----
const clockSpanEnd = startOfYear(2010);
const uniformDays = Array.from({ length: 40 }, (_, k) => startOfYear(2000) + Math.floor(((clockSpanEnd - startOfYear(2000)) * (k + 1)) / 41));
const uniformClock = growthClock(2000, clockSpanEnd, uniformDays);
assert('growthClock(0) is the first year start', uniformClock(0) === startOfYear(2000));
assert('growthClock(1) is the cutoff', uniformClock(1) === clockSpanEnd);
assert('growthClock is monotonic for uniform days', (() => {
  let prev = -Infinity;
  for (let step = 0; step <= 20; step++) {
    const t = uniformClock(step / 20);
    if (t < prev) return false;
    prev = t;
  }
  return true;
})());
const earlyDays = Array.from({ length: 40 }, (_, k) => startOfYear(2000) + k * 3);
const earlyClock = growthClock(2000, clockSpanEnd, earlyDays);
assert('busy early years stretch the early clock', earlyClock(0.5) < uniformClock(0.5), `${earlyClock(0.5)} !< ${uniformClock(0.5)}`);
const emptyClock = growthClock(2000, clockSpanEnd, []);
assert('growthClock with no days is pure calendar', emptyClock(0.4) === clockSpanEnd && emptyClock(0) === startOfYear(2000));
assert('growthClock is monotonic with no days', emptyClock(0.1) <= emptyClock(0.3) && emptyClock(0.3) <= emptyClock(0.4));
const unsorted = [uniformDays[5], uniformDays[0], uniformDays[3]];
const unsortedSnapshot = [...unsorted];
growthClock(2000, clockSpanEnd, unsorted);
assert('growthClock does not mutate its input order', unsorted.every((v, i) => v === unsortedSnapshot[i]));

// ---- matrix: layerHue() ----
approx('first layer hue starts at 32 degrees', layerHue(0, 7), 32, 1e-9);
approx('single layer takes the start hue', layerHue(0, 1), 32, 1e-9);
approx('four layers step by 90 degrees', layerHue(1, 4), 122, 1e-9);
approx('four layers step by 90 degrees (index 3)', layerHue(3, 4), 302, 1e-9);
approx('two layers sit opposite-ish', layerHue(1, 2), 212, 1e-9);
approx('three layers step by 120 degrees', layerHue(2, 3), 272, 1e-9);
approx('index wraps at total', layerHue(7, 7), 32, 1e-9);
approx('wrapped index keeps the even step', layerHue(8, 7), 32 + 360 / 7, 1e-9);
approx('negative index wraps to the last hue', layerHue(-1, 4), 302, 1e-9);
assert('non-positive total falls back to the start hue', layerHue(0, 0) === 32 && layerHue(5, -2) === 32);
assert('all hues land in [0, 360)', (() => {
  for (let total = 1; total <= 12; total++) {
    for (let index = -2; index < total + 2; index++) {
      const h = layerHue(index, total);
      if (!(h >= 0 && h < 360)) return false;
    }
  }
  return true;
})());
assert('seven layer hues are all distinct', new Set(Array.from({ length: 7 }, (_, i) => Math.round(layerHue(i, 7) * 1000))).size === 7);
assert('adjacent hues for seven layers are never similar', (() => {
  for (let i = 0; i < 6; i++) if (circularGap(layerHue(i, 7), layerHue(i + 1, 7)) < 50) return false;
  return true;
})());
assert('sorted hues for five layers are evenly spaced', (() => {
  const sorted = Array.from({ length: 5 }, (_, i) => layerHue(i, 5)).sort((a, b) => a - b);
  return sorted.every((h, i) => i === 0 || Math.abs(h - sorted[i - 1] - 72) < 1e-9);
})());

// ---- matrix: heatStep() ----
assert('heatStep of zero ties is step 0', heatStep(0, 100) === 0);
assert('heatStep of a negative count is step 0', heatStep(-3, 100) === 0);
assert('heatStep of a tiny count is step 1', heatStep(1, 100) === 1);
assert('heatStep(sqrt boundary 4/100) is step 1', heatStep(4, 100) === 1);
assert('heatStep(5/100) is step 2', heatStep(5, 100) === 2);
assert('heatStep(25/100) is step 3', heatStep(25, 100) === 3);
assert('heatStep at the cross maximum is step 5', heatStep(100, 100) === 5);
assert('heatStep above the cross maximum caps at 5', heatStep(400, 100) === 5);
assert('heatStep treats a zero crossMax as 1', heatStep(1, 0) === 5);
assert('heatStep is monotonic and bounded 0..5', (() => {
  let prev = 0;
  for (let n = 0; n <= 80; n++) {
    const s = heatStep(n, 25);
    if (s < prev || s < 0 || s > 5) return false;
    prev = s;
  }
  return true;
})());

// ---- matrix: buildLayerMatrix() ----
function tie(id: string, fromLayer: string, toLayer: string, basis: string): MatrixTie {
  return { id, from: `${id}-from`, to: `${id}-to`, type: 'holds', basis, fromLayer, toLayer };
}
const layers = ['security', 'economic', 'media'];
const ties: MatrixTie[] = [
  tie('t1', 'security', 'economic', 'documented'),
  tie('t2', 'economic', 'security', 'reported'),
  tie('t3', 'security', 'security', 'inferred'),
  tie('t4', 'economic', 'media', 'documented'),
  tie('t5', 'media', 'media', 'unsubstantiated'),
  tie('t6', 'security', 'media', 'documented'),
  tie('t7', 'local', 'security', 'documented'),
  tie('t8', 'economic', 'economic', 'documented'),
  tie('t9', 'security', 'security', 'documented'),
  tie('t10', 'security', 'security', 'inferred')
];
const matrix = buildLayerMatrix(layers, ties);
function cellOf(row: string, col: string) {
  return matrix.cells.find((c) => c.row === row && c.col === col);
}
assert('matrix echoes the layer list in order', matrix.layers.join(',') === 'security,economic,media');
assert('three layers yield six lower-triangular cells', matrix.cells.length === 6);
assert('cells start on the diagonal and end on the last diagonal', matrix.cells[0].row === 'security' && matrix.cells[0].col === 'security' && matrix.cells[5].row === 'media' && matrix.cells[5].col === 'media');
assert('no cell repeats an unordered pair in mirror', new Set(matrix.cells.map((c) => `${c.row}|${c.col}`)).size === matrix.cells.length);
assert('cross-layer cell counts both directions together', cellOf('economic', 'security')?.count === 2);
assert('cross-layer cell keeps both ties in input order', cellOf('economic', 'security')?.ties.map((t) => t.id).join(',') === 't1,t2');
assert('diagonal cell holds within-layer ties', cellOf('security', 'security')?.count === 3);
assert('basisMix counts bases per cell (cross)', cellOf('economic', 'security')?.basisMix.documented === 1 && cellOf('economic', 'security')?.basisMix.reported === 1);
assert('basisMix counts bases per cell (diagonal)', cellOf('security', 'security')?.basisMix.inferred === 2 && cellOf('security', 'security')?.basisMix.documented === 1);
assert('basisMix of an untouched concept stays honest', cellOf('media', 'media')?.basisMix.unsubstantiated === 1);
assert('crossMax ignores the larger diagonal', matrix.crossMax === 2, String(matrix.crossMax));
assert('totalCross sums off-diagonal cells only', matrix.totalCross === 4, String(matrix.totalCross));
assert('totalInternal sums diagonal cells only', matrix.totalInternal === 5, String(matrix.totalInternal));
assert('cell counts sum to the accepted tie count', matrix.cells.reduce((s, c) => s + c.count, 0) === 9);
assert('each cell count equals its tie list length', matrix.cells.every((c) => c.count === c.ties.length));
const empty = buildLayerMatrix([], []);
assert('empty input yields an empty matrix with crossMax 1', empty.layers.length === 0 && empty.cells.length === 0 && empty.crossMax === 1 && empty.totalCross === 0 && empty.totalInternal === 0);
const single = buildLayerMatrix(['only'], []);
assert('one layer yields one empty diagonal cell', single.cells.length === 1 && single.cells[0].count === 0 && single.crossMax === 1);
assert('basisMix of an empty cell is empty', Object.keys(single.cells[0].basisMix).length === 0);
const internalOnly = buildLayerMatrix(['a', 'b'], [tie('x1', 'a', 'a', 'documented'), tie('x2', 'b', 'b', 'reported')]);
assert('no cross ties: crossMax floors at 1 and totalCross is 0', internalOnly.crossMax === 1 && internalOnly.totalCross === 0 && internalOnly.totalInternal === 2);
const reversedLayers = buildLayerMatrix(['media', 'security'], [tie('r1', 'security', 'media', 'documented')]);
assert('row order follows the given layer order', reversedLayers.cells[1].row === 'security' && reversedLayers.cells[1].col === 'media' && reversedLayers.cells[1].count === 1 && reversedLayers.cells[0].row === 'media' && reversedLayers.cells[0].col === 'media');
const duplicated = buildLayerMatrix(['a', 'b'], [tie('dup', 'a', 'b', 'documented'), tie('dup', 'a', 'b', 'documented')]);
assert('duplicate tie records each count', duplicated.cells.find((c) => c.row === 'b' && c.col === 'a')?.count === 2);

// ---- theme: stylesheet carries the viz system safely ----
function configWith(patch: Record<string, unknown>): SiteConfig {
  return {
    title: 'Viz Test',
    license: 'CC-BY-4.0',
    accent: '#123456',
    accentDark: '#abcdef',
    defaultTheme: 'system',
    ...patch
  } as SiteConfig;
}
const css = renderStylesheet(configWith({}));
assert('stylesheet carries the Ember neutral knobs', css.includes('--n-hue: 55') && css.includes('--n-chroma: 1.9'));
assert('stylesheet carries semantic surfaces', css.includes('--surface-sunken') && css.includes('--surface-base') && css.includes('--surface-raised') && css.includes('--surface-panel') && css.includes('--surface-overlay'));
assert('stylesheet carries warm Paper light', css.includes('#faf9f6'));
assert('stylesheet carries the OKLCH basis ramp', css.includes('--basis-documented: oklch(52% 0.14 150)') && css.includes('--basis-unsubstantiated: oklch(52% 0.14 20)') && css.includes('oklch(72% 0.115 150)'));
assert('stylesheet carries the view switcher', css.includes('.view-switch') && css.includes('.view-switch-btn.active'));
assert('stylesheet carries the rings plate classes', css.includes('.rings-svg') && css.includes('.rings-mark.rupture') && css.includes('.rings-chord') && css.includes('.rings-scar') && css.includes('.rings-core-disc'));
assert('stylesheet carries matrix heat steps 0 to 5', [0, 1, 2, 3, 4, 5].every((s) => css.includes(`.matrix-cell[data-step="${s}"]`)));
assert('stylesheet carries feature cards', css.includes('.feature-grid') && css.includes('.feature-card-tag'));
assert('stylesheet emits the configured accents', css.includes('--accent: #123456') && css.includes('--accent: #abcdef'));
const hostile = renderStylesheet(configWith({ accent: 'red; } body{display:none', accentDark: 'url(evil)' }));
assert('stylesheet rejects non-hex accents', !hostile.includes('display:none') && !hostile.includes('url(evil)') && hostile.includes('--accent: #1d4ed8') && hostile.includes('--accent: #60a5fa'));
assert('system theme emits the dark media block', css.includes('@media (prefers-color-scheme: dark)'));
assert('light theme emits no dark media block', !renderStylesheet(configWith({ defaultTheme: 'light' })).includes('@media (prefers-color-scheme: dark)'));

// ---- globe: constants, clamp and wrap ----
assert('MAX_LAT is 78 and DEG converts degrees', MAX_LAT === 78 && Math.abs(DEG - Math.PI / 180) < 1e-15);
approx('clampLat caps above the band', clampLat(90), 78, 1e-12);
approx('clampLat caps below the band', clampLat(-123), -78, 1e-12);
approx('clampLat keeps in-band values', clampLat(45.5), 45.5, 1e-12);
approx('clampLat keeps the band edges', clampLat(78), 78, 1e-12);
approx('clampLat keeps the negative edge', clampLat(-78), -78, 1e-12);
assert('normaliseLon wraps 180 to -180', normaliseLon(180) === -180);
assert('normaliseLon keeps -180', normaliseLon(-180) === -180);
approx('normaliseLon wraps past the antimeridian', normaliseLon(190), -170, 1e-12);
approx('normaliseLon wraps west past the antimeridian', normaliseLon(-190), 170, 1e-12);
approx('normaliseLon unwraps whole turns', normaliseLon(540), -180, 1e-12);
approx('normaliseLon maps whole turns to zero', normaliseLon(360), 0, 1e-12);
approx('normaliseLon keeps in-range values', normaliseLon(-73.5), -73.5, 1e-12);
assert('normaliseLon always lands in [-180, 180)', (() => {
  for (let lon = -1080; lon <= 1080; lon += 37.3) {
    const wrapped = normaliseLon(lon);
    if (!(wrapped >= -180 && wrapped < 180)) return false;
  }
  return true;
})());

// ---- globe: drag rotation, north-up ----
const dragCentre = applyGlobeDrag(10, 30, 0, 0, 100);
assert('zero drag leaves the centre unchanged', dragCentre.lon === 10 && dragCentre.lat === 30);
const dragRight = applyGlobeDrag(10, 20, 100, 0, 100);
approx('dragging right moves the centre west', dragRight.lon, 10 - 1 / DEG, 1e-9);
assert('dragging right keeps latitude put', dragRight.lat === 20);
const dragLeft = applyGlobeDrag(10, 20, -100, 0, 100);
approx('dragging left moves the centre east', dragLeft.lon, 10 + 1 / DEG, 1e-9);
const dragDown = applyGlobeDrag(0, 0, 0, 100, 100);
approx('dragging down moves the centre north', dragDown.lat, 1 / DEG, 1e-9);
const dragUp = applyGlobeDrag(0, 0, 0, -50, 100);
approx('dragging up moves the centre south', dragUp.lat, -0.5 / DEG, 1e-9);
assert('a long downward drag clamps at MAX_LAT', applyGlobeDrag(0, 70, 0, 1000, 100).lat === MAX_LAT);
assert('a long upward drag clamps at -MAX_LAT', applyGlobeDrag(0, -70, 0, -1000, 100).lat === -MAX_LAT);
approx('dragging past the antimeridian wraps longitude', applyGlobeDrag(170, 10, -1000, 0, 100).lon, normaliseLon(170 + 10 / DEG), 1e-9);
const dragWide = applyGlobeDrag(0, 0, 100, 0, 200);
const dragNarrow = applyGlobeDrag(0, 0, 100, 0, 100);
approx('a wider disc turns half as far for the same drag', dragWide.lon - 0, (dragNarrow.lon - 0) / 2, 1e-9);
const dragNoRadius = applyGlobeDrag(200, 90, 50, 50, 0);
assert('a zero radius drag only normalises and clamps', dragNoRadius.lon === -160 && dragNoRadius.lat === 78);

// ---- globe: orthographic projection ----
const atCentre = projectOrtho(10, 20, 10, 20, 100, 500, 400);
assert('the centre point projects to the disc centre', atCentre.x === 500 && atCentre.y === 400);
approx('depth at the centre is 1', atCentre.depth, 1, 1e-12);
assert('the centre point is visible', atCentre.visible === true);
const eastLimb = projectOrtho(100, 0, 10, 0, 100, 500, 400);
approx('the east limb lands one radius east of centre', eastLimb.x, 600, 1e-9);
assert('a point on the limb is still visible', eastLimb.visible === true);
approx('depth on the limb is 0', eastLimb.depth, 0, 1e-12);
const northPoint = projectOrtho(10, 90, 10, 0, 100, 500, 400);
approx('the north pole projects one radius above centre', northPoint.y, 300, 1e-9);
assert('north of centre is up on screen', northPoint.y < 400);
const tenEast = projectOrtho(20, 0, 10, 0, 100, 500, 400);
approx('ten degrees east sits at r*sin(10) right', tenEast.x, 500 + 100 * Math.sin(10 * DEG), 1e-9);
approx('ten degrees east keeps the centre latitude line', tenEast.y, 400, 1e-9);
approx('depth ten degrees out is cos(10)', tenEast.depth, Math.cos(10 * DEG), 1e-12);
const farSide = projectOrtho(170, 0, 10, 0, 100, 500, 400);
assert('the far hemisphere is not visible', farSide.visible === false);
assert('far-side depth is negative', farSide.depth < 0);
const antipode = projectOrtho(190, 0, 10, 0, 100, 500, 400);
approx('the antipode has depth -1', antipode.depth, -1, 1e-12);
assert('front hemisphere points are visible and back ones are not', projectOrtho(80, 30, 10, 10, 50, 0, 0).visible === true && projectOrtho(-120, 30, 10, 10, 50, 0, 0).visible === false);

// ---- globe: great-circle arcs ----
const equatorArc = greatCircleArc([0, 0], [90, 0]);
assert('the default arc has 24 segments (25 points)', equatorArc.length === 25);
assert('the arc starts exactly at a', equatorArc[0][0] === 0 && equatorArc[0][1] === 0);
assert('the arc ends exactly at b', equatorArc[24][0] === 90 && equatorArc[24][1] === 0);
const shortArc = greatCircleArc([0, 0], [90, 0], 4);
assert('a 4-segment arc has 5 points', shortArc.length === 5);
approx('the equator arc midpoint longitude is 45', shortArc[2][0], 45, 1e-9);
approx('the equator arc midpoint latitude is 0', shortArc[2][1], 0, 1e-9);
const meridianArc = greatCircleArc([10, 0], [10, 90], 4);
approx('the meridian arc midpoint latitude is 45', meridianArc[2][1], 45, 1e-9);
approx('the meridian arc midpoint longitude stays 10', meridianArc[2][0], 10, 1e-9);
assert('every arc point stays in valid lon/lat ranges', shortArc.every((p) => p[0] >= -180 && p[0] < 180 && p[1] >= -90 && p[1] <= 90));
const samePointArc = greatCircleArc([10, 20], [10, 20], 3);
assert('an arc between identical points repeats the point', samePointArc.length === 4 && samePointArc.every((p) => p[0] === 10 && p[1] === 20));
const antipodalArc = greatCircleArc([0, 0], [180, 0], 4);
assert('an antipodal arc still spans endpoints to endpoints', antipodalArc.length === 5 && antipodalArc[0][0] === 0 && antipodalArc[4][0] === -180);
assert('a zero-step arc is a single segment', greatCircleArc([0, 0], [5, 5], 0).length === 2);

// ---- globe: continents and centroids ----
assert('there are seven continent polygons', WORLD_CONTINENTS.length === 7);
const continentVertices = WORLD_CONTINENTS.reduce((sum, poly) => sum + poly.length, 0);
assert('continent vertices total between 100 and 140', continentVertices >= 100 && continentVertices <= 140, String(continentVertices));
assert('every continent loop is closed', WORLD_CONTINENTS.every((poly) => poly.length >= 5 && poly[0][0] === poly[poly.length - 1][0] && poly[0][1] === poly[poly.length - 1][1]));
assert('every continent vertex is a finite in-range [lon, lat] pair', WORLD_CONTINENTS.every((poly) => poly.every((pt) => pt.length === 2 && Number.isFinite(pt[0]) && Number.isFinite(pt[1]) && pt[0] >= -180 && pt[0] <= 180 && pt[1] >= -90 && pt[1] <= 90)));
assert('every continent spans a recognisable width', WORLD_CONTINENTS.every((poly) => {
  const lons = poly.map((pt) => pt[0]);
  return Math.max(...lons) - Math.min(...lons) > 10;
}));
const centroidCodes = ['US', 'GB', 'FR', 'DE', 'CN', 'JP', 'IN', 'CA', 'CH', 'AE', 'SG', 'KR', 'AU', 'BR', 'TN', 'MA', 'EG', 'SA', 'QA', 'IL', 'TR', 'IT', 'ES', 'NL', 'SE', 'BE', 'RU', 'UA', 'MX', 'ZA', 'NG', 'KE', 'ID', 'TW', 'IE', 'NO', 'PL', 'AT', 'GR', 'PT'];
assert('all 40 listed centroid codes are present', centroidCodes.every((code) => COUNTRY_CENTROIDS[code] !== undefined));
assert('the centroid table holds at least those 40 entries', Object.keys(COUNTRY_CENTROIDS).length >= 40);
assert('every centroid is an in-range pair within the latitude band', Object.values(COUNTRY_CENTROIDS).every((pt) => pt.length === 2 && pt[0] >= -180 && pt[0] <= 180 && pt[1] >= -MAX_LAT && pt[1] <= MAX_LAT));
assert('the US centroid sits in North America', COUNTRY_CENTROIDS.US[0] < -60 && COUNTRY_CENTROIDS.US[1] > 25);
assert('the SG centroid sits on the equator', Math.abs(COUNTRY_CENTROIDS.SG[1]) <= 2);
assert('the TN centroid sits in North Africa', COUNTRY_CENTROIDS.TN[0] > 0 && COUNTRY_CENTROIDS.TN[1] > 25);

// ---- globe: initial centre ----
const bboxCentre = initialGlobeCenter([[100, 70]], { lonMin: -10, lonMax: 30, latMin: 0, latMax: 60 });
assert('a bbox midpoint wins over points', bboxCentre[0] === 10 && bboxCentre[1] === 30);
const meanCentre = initialGlobeCenter([[0, 0], [20, 40]]);
assert('the point mean is the centre of the points', meanCentre[0] === 10 && meanCentre[1] === 20);
const singleCentre = initialGlobeCenter([[-30, 15]]);
assert('a single point centres on itself', singleCentre[0] === -30 && singleCentre[1] === 15);
const emptyCentre = initialGlobeCenter([]);
assert('no points falls back to [10, 28]', emptyCentre[0] === 10 && emptyCentre[1] === 28);
assert('the mean latitude clamps to the band', initialGlobeCenter([[0, 80], [0, 90]])[1] === MAX_LAT);

// ---- indices: constants ----
assert('INDEX_KEYS lists the six indices in order', INDEX_KEYS.join(',') === 'authority,proximity,survival,brokerage,reach,influence');
assert('default index weights are all one', INDEX_KEYS.every((key) => DEFAULT_INDEX_WEIGHTS[key] === 1));
assert('default basis weights discount weaker bases', DEFAULT_BASIS_WEIGHTS.documented === 1 && DEFAULT_BASIS_WEIGHTS.reported === 0.65 && DEFAULT_BASIS_WEIGHTS.inferred === 0.35 && DEFAULT_BASIS_WEIGHTS.unsubstantiated === 0.1);

// ---- indices: fixture dataset ----
const fixture: Record<string, unknown> = {
  meta: { layers: ['political', 'economic', 'media'] },
  person: [
    { id: 'alice', name_en: 'Alice', layers: ['political', 'economic'], basis: 'documented' },
    { id: 'bob', name_en: 'Bob', layers: ['political'], basis: 'reported' },
    { id: 'carol', name_en: 'Carol', layers: ['media', 'economic'], basis: 'inferred' }
  ],
  institution: [
    { id: 'ministry', name_en: 'Ministry', layer: 'political', basis: 'documented' },
    { id: 'gazette-org', name_en: 'Gazette', layer: 'media', basis: 'documented' }
  ],
  company: [
    { id: 'acme', legal_name_en: 'Acme', layers: ['economic'], basis: 'documented' }
  ],
  role: [
    { id: 'role-minister', institution: 'ministry', basis: 'documented' },
    { id: 'role-deputy', institution: 'ministry', basis: 'reported' },
    { id: 'role-editor', institution: 'gazette-org', basis: 'documented' }
  ],
  position: [
    { id: 'pos1', holder: 'alice', role: 'role-minister', start: '2020-01-01', end: '2024-01-01', basis: 'documented' },
    { id: 'pos2', holder: 'alice', role: 'role-deputy', start: '2018-01-01', end: '2020-01-01', basis: 'reported' },
    { id: 'pos3', holder: 'bob', role: 'role-editor', start: '2022-01-01', end: 'ongoing', basis: 'unsubstantiated' },
    { id: 'pos4', holder: 'carol', role: 'role-minister', start: '2021-06-01', end: '2023-06-01', basis: 'inferred' }
  ],
  relationship: [
    { id: 'rel1', from: 'alice', to: 'bob', basis: 'documented' },
    { id: 'rel2', from: 'alice', to: 'carol', basis: 'reported' },
    { id: 'rel3', from: 'bob', to: 'ministry', basis: 'inferred' },
    { id: 'rel4', from: 'carol', to: 'acme', basis: 'unsubstantiated' }
  ],
  event: [
    { id: 'ev1', date: '2019-01-01', actors: ['alice', 'bob'], institutions: ['ministry'], basis: 'documented' },
    { id: 'ev2', date: '2023-01-01', actors: ['carol'], institutions: ['gazette-org', 'acme'], basis: 'reported' }
  ],
  contract: [
    { id: 'ctr1', institution: 'ministry', winner: 'acme', basis: 'documented' }
  ],
  agreement: [
    { id: 'agr1', parties: ['alice', 'ministry'], basis: 'inferred' }
  ]
};
const scored = computeEntityIndices(fixture);
function scoreOf(id: string): EntityScore {
  const found = scored.find((row) => row.id === id);
  if (found === undefined) throw new Error(`missing score for ${id}`);
  return found;
}
assert('all six fixture entities are scored', scored.length === 6);
assert('entity kinds come from the dataset keys', scoreOf('alice').kind === 'person' && scoreOf('ministry').kind === 'institution' && scoreOf('acme').kind === 'company');
assert('titles resolve from name fields', scoreOf('alice').title === 'Alice' && scoreOf('acme').title === 'Acme' && scoreOf('ministry').title === 'Ministry');
assert('layers resolve from lists and singular layer fields', scoreOf('alice').layers.join(',') === 'political,economic' && scoreOf('ministry').layers.join(',') === 'political');
assert('basis is carried onto the score', scoreOf('bob').basis === 'reported');

// contributing-record counts: exact per-entity tallies from the fixture
function sameCounts(got: ContributingRecordCounts, want: ContributingRecordCounts): boolean {
  return (
    got.positionsHeld === want.positionsHeld &&
    got.positionsHoused === want.positionsHoused &&
    got.rolesHoused === want.rolesHoused &&
    got.relationships === want.relationships &&
    got.events === want.events &&
    got.contracts === want.contracts &&
    got.agreements === want.agreements &&
    got.total === want.total
  );
}
assert(
  'every fixture score carries exactly the eight contributing-record count fields',
  scored.every(
    (row) =>
      Object.keys(row.counts).sort().join(',') ===
      'agreements,contracts,events,positionsHeld,positionsHoused,relationships,rolesHoused,total'
  )
);
const expectedCountsById: Record<string, ContributingRecordCounts> = {
  alice: { positionsHeld: 2, positionsHoused: 0, rolesHoused: 0, relationships: 2, events: 1, contracts: 0, agreements: 1, total: 6 },
  bob: { positionsHeld: 1, positionsHoused: 0, rolesHoused: 0, relationships: 2, events: 1, contracts: 0, agreements: 0, total: 4 },
  carol: { positionsHeld: 1, positionsHoused: 0, rolesHoused: 0, relationships: 2, events: 1, contracts: 0, agreements: 0, total: 4 },
  ministry: { positionsHeld: 0, positionsHoused: 3, rolesHoused: 2, relationships: 1, events: 1, contracts: 1, agreements: 1, total: 9 },
  'gazette-org': { positionsHeld: 0, positionsHoused: 1, rolesHoused: 1, relationships: 0, events: 1, contracts: 0, agreements: 0, total: 3 },
  acme: { positionsHeld: 0, positionsHoused: 0, rolesHoused: 0, relationships: 1, events: 1, contracts: 1, agreements: 0, total: 3 }
};
for (const [id, expected] of Object.entries(expectedCountsById)) {
  const got = scoreOf(id).counts;
  assert(`${id} contributing-record counts match the fixture`, sameCounts(got, expected), JSON.stringify(got));
}

// authority: held positions for people, housed roles for institutions
approx('alice authority discounts the reported position', scoreOf('alice').authority, 1.65, 1e-9);
approx('bob authority discounts the unsubstantiated position', scoreOf('bob').authority, 0.1, 1e-9);
approx('carol authority discounts the inferred position', scoreOf('carol').authority, 0.35, 1e-9);
approx('ministry authority counts its housed roles', scoreOf('ministry').authority, 1.65, 1e-9);
approx('gazette authority counts its one housed role', scoreOf('gazette-org').authority, 1, 1e-9);
approx('acme authority is zero with no positions or roles', scoreOf('acme').authority, 0, 1e-12);

// authority fallback: an institution with housed positions but zero roles
const fallbackFixture: Record<string, unknown> = {
  institution: [{ id: 'archive', name_en: 'Archive', layer: 'political', basis: 'documented' }],
  position: [
    { id: 'archive-pos-1', holder: 'worker-one', institution: 'archive', start: '2000-01-01', end: '2010-01-01', basis: 'documented' },
    { id: 'archive-pos-2', holder: 'worker-two', institution: 'archive', start: '2005-01-01', end: '2015-01-01', basis: 'reported' }
  ]
};
const fallbackScore = computeEntityIndices(fallbackFixture).find((row) => row.id === 'archive');
assert(
  'an institution with no role records falls back to basis-weighted housed positions for authority',
  fallbackScore !== undefined && Math.abs(fallbackScore.authority - 1.65) < 1e-9,
  String(fallbackScore?.authority)
);
assert(
  'the fallback institution counts its two housed positions and zero roles',
  fallbackScore !== undefined &&
    sameCounts(fallbackScore.counts, {
      positionsHeld: 0,
      positionsHoused: 2,
      rolesHoused: 0,
      relationships: 0,
      events: 0,
      contracts: 0,
      agreements: 0,
      total: 2
    }),
  JSON.stringify(fallbackScore?.counts)
);

// self-housing: an institution holding a position at itself is not double counted
const selfHoldFixture: Record<string, unknown> = {
  institution: [{ id: 'self-holding', name_en: 'Self Holding', basis: 'documented' }],
  position: [
    { id: 'self-position', holder: 'self-holding', institution: 'self-holding', start: '2001-01-01', end: '2002-01-01', basis: 'documented' }
  ]
};
const selfHoldScore = computeEntityIndices(selfHoldFixture).find((row) => row.id === 'self-holding');
assert(
  'an institution holding a position at itself records one held position and no housed position',
  selfHoldScore !== undefined &&
    sameCounts(selfHoldScore.counts, {
      positionsHeld: 1,
      positionsHoused: 0,
      rolesHoused: 0,
      relationships: 0,
      events: 0,
      contracts: 0,
      agreements: 0,
      total: 1
    }),
  JSON.stringify(selfHoldScore?.counts)
);

// proximity: direct relationships only
approx('alice proximity counts both direct ties discounted', scoreOf('alice').proximity, 1.65, 1e-9);
approx('bob proximity counts documented plus inferred ties', scoreOf('bob').proximity, 1.35, 1e-9);
approx('carol proximity counts reported plus unsubstantiated ties', scoreOf('carol').proximity, 0.75, 1e-9);
approx('ministry proximity counts its one inferred tie', scoreOf('ministry').proximity, 0.35, 1e-9);
approx('gazette proximity is zero with no relationships', scoreOf('gazette-org').proximity, 0, 1e-12);

// survival: earliest to latest touching date, one decimal
approx('alice survival spans 2018 to 2024', scoreOf('alice').survival, 6, 1e-9);
approx('bob survival spans the 2019 event to the 2022 position', scoreOf('bob').survival, 3, 1e-9);
approx('carol survival spans her two-year position', scoreOf('carol').survival, 2, 1e-9);
approx('ministry survival spans its housed positions', scoreOf('ministry').survival, 6, 1e-9);
approx('gazette survival spans position start to event date', scoreOf('gazette-org').survival, 1, 1e-9);
approx('acme survival is zero from a single event date', scoreOf('acme').survival, 0, 1e-12);

// brokerage and reach: counterparties across positions, ties and events
approx('alice brokerage spans political, economic and media', scoreOf('alice').brokerage, 3, 1e-12);
approx('ministry brokerage spans its people layers', scoreOf('ministry').brokerage, 3, 1e-12);
approx('acme brokerage spans economic and media only', scoreOf('acme').brokerage, 2, 1e-12);
approx('alice reach counts ministry, bob and carol once each', scoreOf('alice').reach, 3, 1e-12);
approx('carol reach counts four distinct counterparties', scoreOf('carol').reach, 4, 1e-12);
approx('ministry reach counts its holders and partners', scoreOf('ministry').reach, 3, 1e-12);
approx('acme reach ignores the contract-only link', scoreOf('acme').reach, 2, 1e-12);

// influence: positions plus ties plus events plus contracts/agreements
approx('alice influence sums every touching record', scoreOf('alice').influence, 4.65, 1e-9);
approx('ministry influence includes contract and agreement', scoreOf('ministry').influence, 4.7, 1e-9);
approx('bob influence counts position, ties and event', scoreOf('bob').influence, 2.45, 1e-9);
approx('carol influence counts position, ties and event', scoreOf('carol').influence, 1.75, 1e-9);
approx('acme influence counts tie, event and contract', scoreOf('acme').influence, 1.75, 1e-9);
approx('gazette influence counts housed position and event', scoreOf('gazette-org').influence, 0.75, 1e-9);
assert('every composite lands inside 0..100', scored.every((row) => row.composite >= 0 && row.composite <= 100));
approx('alice default composite averages her normalised indices', scoreOf('alice').composite, 95.66, 0.01);

// basis weights are caller-controlled
const rescored = computeEntityIndices(fixture, {
  basisWeights: { documented: 1, reported: 0.5, inferred: 0.25, unsubstantiated: 0 }
});
const aliceCustom = rescored.find((row) => row.id === 'alice');
const bobCustom = rescored.find((row) => row.id === 'bob');
assert('custom basis weights re-discount authority', aliceCustom !== undefined && Math.abs(aliceCustom.authority - 1.5) < 1e-9);
assert('a zero basis weight zeroes its records', bobCustom !== undefined && bobCustom.authority === 0 && Math.abs(bobCustom.proximity - 1.25) < 1e-9);

// kinds option and plural keys
const peopleOnly = computeEntityIndices(fixture, { kinds: ['person'] });
assert('the kinds option restricts scoring to people', peopleOnly.length === 3 && peopleOnly.every((row) => row.kind === 'person'));
assert('counterparties outside the scored kinds still count for reach', (peopleOnly.find((row) => row.id === 'alice')?.reach ?? -1) === 3);
assert('an empty dataset scores nobody', computeEntityIndices({}).length === 0);
const pluralScored = computeEntityIndices({ people: [{ id: 'p1', name_en: 'Plural Person' }] });
assert('plural dataset keys are accepted as a fallback', pluralScored.length === 1 && pluralScored[0].id === 'p1' && pluralScored[0].reach === 0);

// compositeScore: slider sensitivity on two synthetic rivals
const zeroMax: IndexWeights = { authority: 0, proximity: 0, survival: 0, brokerage: 0, reach: 0, influence: 0 };
assert('compositeScore with zero maxima is zero', compositeScore({ id: 'z', kind: 'person', title: 'Z', layers: [], basis: '', authority: 5, proximity: 5, survival: 5, brokerage: 5, reach: 5, influence: 5 }, DEFAULT_INDEX_WEIGHTS, zeroMax) === 0);
const weightsOnly = (key: string): IndexWeights => ({
  authority: key === 'authority' ? 1 : 0,
  proximity: key === 'proximity' ? 1 : 0,
  survival: 0,
  brokerage: 0,
  reach: 0,
  influence: 0
});
const ZERO_COUNTS: ContributingRecordCounts = {
  positionsHeld: 0,
  positionsHoused: 0,
  rolesHoused: 0,
  relationships: 0,
  events: 0,
  contracts: 0,
  agreements: 0,
  total: 0
};
const rivalA: EntityScore = { id: 'rival-a', kind: 'person', title: 'A', layers: [], basis: 'documented', authority: 100, proximity: 0, survival: 0, brokerage: 0, reach: 0, influence: 0, composite: 0, counts: { ...ZERO_COUNTS } };
const rivalB: EntityScore = { id: 'rival-b', kind: 'person', title: 'B', layers: [], basis: 'documented', authority: 0, proximity: 100, survival: 0, brokerage: 0, reach: 0, influence: 0, composite: 0, counts: { ...ZERO_COUNTS } };
const rivalMax = { authority: 100, proximity: 100, survival: 1, brokerage: 1, reach: 1, influence: 1 };
approx('authority-only weights crown the authority rival', compositeScore(rivalA, weightsOnly('authority'), rivalMax), 100, 1e-9);
approx('authority-only weights zero the proximity rival', compositeScore(rivalB, weightsOnly('authority'), rivalMax), 0, 1e-12);
approx('proximity-only weights crown the proximity rival', compositeScore(rivalB, weightsOnly('proximity'), rivalMax), 100, 1e-9);
approx('proximity-only weights zero the authority rival', compositeScore(rivalA, weightsOnly('proximity'), rivalMax), 0, 1e-12);
assert('all-zero weights score zero instead of dividing by zero', compositeScore(rivalA, weightsOnly('none'), rivalMax) === 0);
assert('equal weights tie the two rivals', Math.abs(compositeScore(rivalA, DEFAULT_INDEX_WEIGHTS, rivalMax) - compositeScore(rivalB, DEFAULT_INDEX_WEIGHTS, rivalMax)) < 1e-9);

// rankEntities: reweighting reorders, index sorts, input untouched
const rivals = [rivalB, rivalA];
assert('rankEntities under authority weights puts rival A first', rankEntities(rivals, weightsOnly('authority'))[0].id === 'rival-a');
assert('rankEntities under proximity weights puts rival B first', rankEntities(rivals, weightsOnly('proximity'))[0].id === 'rival-b');
assert('rankEntities by a single index sorts on that index', rankEntities(rivals, DEFAULT_INDEX_WEIGHTS, 'proximity')[0].id === 'rival-b');
assert('rankEntities leaves the input order and rows untouched', rivals[0].id === 'rival-b' && rivalA.composite === 0);
assert('rankEntities returns fresh rows', rankEntities(rivals, weightsOnly('authority'))[0] !== rivalA);
assert('rankEntities of nothing is nothing', rankEntities([]).length === 0);
const rankedFixture = rankEntities(scored, DEFAULT_INDEX_WEIGHTS);
const rankedAlice = rankedFixture.find((row) => row.id === 'alice');
const sourceAlice = scoreOf('alice');
assert(
  'rankEntities preserves counts on every ranked row',
  rankedFixture.length === scored.length && rankedFixture.every((row) => sameCounts(row.counts, scoreOf(row.id).counts)),
  JSON.stringify(rankedFixture.map((row) => [row.id, row.counts]))
);
assert(
  'rankEntities returns fresh counts objects',
  rankedAlice !== undefined && rankedAlice.counts !== sourceAlice.counts
);
if (rankedAlice !== undefined) {
  const originalEvents = sourceAlice.counts.events;
  rankedAlice.counts.events = originalEvents + 7;
  assert(
    'mutating a ranked row counts object leaves the input row counts untouched',
    sourceAlice.counts.events === originalEvents && sourceAlice.counts.total === 6,
    JSON.stringify(sourceAlice.counts)
  );
}
assert('the default fixture ranking leads with alice', rankEntities(scored)[0].id === 'alice');
assert('sorting the fixture by reach leads with carol', rankEntities(scored, DEFAULT_INDEX_WEIGHTS, 'reach')[0].id === 'carol');

// ---- CSR shortestPathHops and exact false-twin betweennessCentrality ----
{
  const pathEdges: [string, string][] = [
    ['a', 'b'],
    ['b', 'c'],
    ['c', 'd'],
    ['b', 'a'], // duplicate reversed edge
    ['b', 'b']  // self-loop ignored
  ];
  const hops = shortestPathHops(pathEdges, 'a');
  assert(
    'shortestPathHops computes exact BFS distances and deduplicates edges',
    hops.get('a') === 0 && hops.get('b') === 1 && hops.get('c') === 2 && hops.get('d') === 3 && hops.size === 4
  );
  assert('shortestPathHops returns empty map for unknown node', shortestPathHops(pathEdges, 'missing').size === 0);

  // Reference naive Brandes for exact differential verification.
  function naiveBrandes(edges: readonly [string, string][], normalized: boolean): Record<string, number> {
    const adj = new Map<string, Set<string>>();
    for (const [u, v] of edges) {
      if (!adj.has(u)) adj.set(u, new Set());
      if (!adj.has(v)) adj.set(v, new Set());
      if (u !== v) {
        adj.get(u)!.add(v);
        adj.get(v)!.add(u);
      }
    }
    const nodes = [...adj.keys()];
    const cb: Record<string, number> = Object.fromEntries(nodes.map((id) => [id, 0]));
    const n = nodes.length;
    if (n <= 2) return cb;
    for (const s of nodes) {
      const stack: string[] = [];
      const pred = new Map<string, string[]>(nodes.map((id) => [id, []]));
      const sigma = new Map<string, number>(nodes.map((id) => [id, 0]));
      const dist = new Map<string, number>(nodes.map((id) => [id, -1]));
      sigma.set(s, 1);
      dist.set(s, 0);
      const q = [s];
      while (q.length) {
        const v = q.shift()!;
        stack.push(v);
        for (const w of adj.get(v)!) {
          if (dist.get(w)! < 0) {
            q.push(w);
            dist.set(w, dist.get(v)! + 1);
          }
          if (dist.get(w)! === dist.get(v)! + 1) {
            sigma.set(w, sigma.get(w)! + sigma.get(v)!);
            pred.get(w)!.push(v);
          }
        }
      }
      const delta = new Map<string, number>(nodes.map((id) => [id, 0]));
      while (stack.length) {
        const w = stack.pop()!;
        for (const v of pred.get(w)!) {
          delta.set(v, delta.get(v)! + (sigma.get(v)! / sigma.get(w)!) * (1 + delta.get(w)!));
        }
        if (w !== s) cb[w] += delta.get(w)!;
      }
    }
    const scale = normalized ? 1 / ((n - 1) * (n - 2)) : 0.5;
    for (const id of nodes) cb[id] *= scale;
    return cb;
  }

  // Stress false-twin contraction: K_{3,4} bridged to K_{2,3}, leaves, triangles, star, pair.
  const complexEdges: [string, string][] = [];
  for (let a = 0; a < 3; a++) for (let b = 0; b < 4; b++) complexEdges.push([`a${a}`, `b${b}`]);
  for (let c = 0; c < 2; c++) for (let d = 0; d < 3; d++) complexEdges.push([`c${c}`, `d${d}`]);
  complexEdges.push(['b0', 'c0'], ['b1', 'c0'], ['b0', 'c1'], ['b1', 'c1']);
  complexEdges.push(['a0', 'leaf1'], ['a0', 'leaf2'], ['d0', 'tri1'], ['d0', 'tri2'], ['tri1', 'tri2']);
  complexEdges.push(['hub', 's1'], ['hub', 's2'], ['hub', 's3']);
  complexEdges.push(['p1', 'p2']);

  for (const normalized of [true, false]) {
    const got = betweennessCentrality(complexEdges, { normalized });
    const want = naiveBrandes(complexEdges, normalized);
    let maxErr = 0;
    for (const [id, val] of Object.entries(want)) {
      const err = Math.abs((got[id] ?? 0) - val);
      if (err > maxErr) maxErr = err;
    }
    assert(
      `betweennessCentrality (${normalized ? 'normalized' : 'raw'}) matches naive Brandes on twin-heavy graph`,
      maxErr < 1e-12,
      `maxErr=${maxErr}`
    );
  }

  // Large date-count survival test: ensures inline min/max avoids spread stack overflow.
  const bigHub = {
    institution: [{ id: 'hub', name_en: 'Hub', layer: 'political', basis: 'documented' }],
    position: Array.from({ length: 15_000 }, (_, i) => ({
      id: `p-${i}`,
      institution: 'hub',
      start: i === 0 ? '1960-01-01' : '2000-01-01',
      end: i === 14_999 ? '2020-01-01' : '2001-01-01',
      basis: 'documented'
    }))
  };
  const bigScored = computeEntityIndices(bigHub);
  assert(
    'computeEntityIndices computes survival over 15k dated records without spread overflow',
    bigScored.length === 1 && Math.abs(bigScored[0].survival - 60) < 0.2,
    JSON.stringify(bigScored[0]?.survival)
  );
}

// ---- theme: palette, globe and rankings classes ----
assert('stylesheet carries the palette classes', ['.palette-trigger', '.palette-kbd', '.palette-backdrop', '.palette-backdrop[hidden]', '.palette-modal', '.palette-input', '.palette-list', '.palette-item', '.palette-item.active', '.palette-meta', '.palette-empty'].every((cls) => css.includes(cls)));
assert('stylesheet carries the globe classes', ['.globe-shell', '.globe-toolbar', '.globe-layout', '.globe-stage', '.globe-svg', '.globe-sphere', '.globe-graticule', '.globe-land', '.globe-arc', '.globe-pin', '.globe-pin.active', '.globe-label', '.globe-sidebar', '.globe-item', '.globe-controls', '.globe-btn'].every((cls) => css.includes(cls)));
assert('stylesheet carries the rankings classes', ['.rankings-shell', '.rankings-toolbar', '.rankings-weights', '.rankings-weights[hidden]', '.weight-slider-row', '.rankings-table-wrap', '.rankings-table', '.rankings-sort-btn', '.rankings-sort-btn.active', '.rankings-row', '.rankings-bar-track', '.rankings-bar-fill', '.rankings-note'].every((cls) => css.includes(cls)));

console.log(`\n  site-viz: ${passes} passed, ${failures} failed`);
if (failures > 0) process.exit(1);
console.log('  ✓ site-viz: rings geometry, layer matrix and viz stylesheet hold');
