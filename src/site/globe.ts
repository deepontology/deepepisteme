/**
 * site/globe.ts: pure orthographic globe math, zero imports, no state.
 *
 * North-up drag rotation, true orthographic spherical projection,
 * great-circle slerp arcs, compact continent silhouettes and country
 * centroids for the globe pins, plus a helper for the initial centre.
 * Every function is pure: same inputs, same outputs, nothing cached.
 */

/** Highest latitude the globe centre may reach, in degrees. */
export const MAX_LAT = 78;

/** Degrees to radians conversion factor. */
export const DEG = Math.PI / 180;

/** Clamp a latitude to the displayable band [-78, 78]. */
export function clampLat(lat: number): number {
  return Math.max(-MAX_LAT, Math.min(MAX_LAT, lat));
}

/** Wrap a longitude into [-180, 180). */
export function normaliseLon(lon: number): number {
  return ((((lon + 180) % 360) + 360) % 360) - 180;
}

/**
 * Rotate the globe centre for a drag of (dx, dy) pixels, north-up.
 *
 * The grabbed surface follows the cursor: dragging right moves the
 * centre west (features travel east across the disc) and dragging
 * down moves the centre north. One radius of drag is one radian of
 * rotation at the centre of the disc, so the delta scales with the
 * disc radius. Latitude clamps to [-78, 78]; longitude wraps.
 */
export function applyGlobeDrag(
  lon: number,
  lat: number,
  dx: number,
  dy: number,
  radius: number
): { lon: number; lat: number } {
  if (!Number.isFinite(radius) || radius <= 0) {
    return { lon: normaliseLon(lon), lat: clampLat(lat) };
  }
  const scale = 1 / (radius * DEG);
  return {
    lon: normaliseLon(lon - dx * scale),
    lat: clampLat(lat + dy * scale)
  };
}

/**
 * True orthographic projection of (lon, lat) around (centerLon, centerLat)
 * onto a disc of the given radius centred at (cx, cy).
 *
 * depth is the sine of the angular distance complement: 1 at the centre,
 * 0 at the limb, negative on the far hemisphere. visible is depth >= 0,
 * so points exactly on the limb still draw.
 */
export function projectOrtho(
  lon: number,
  lat: number,
  centerLon: number,
  centerLat: number,
  radius: number,
  cx: number,
  cy: number
): { x: number; y: number; visible: boolean; depth: number } {
  const phi = lat * DEG;
  const phi0 = centerLat * DEG;
  const dLam = (lon - centerLon) * DEG;
  const sinPhi = Math.sin(phi);
  const cosPhi = Math.cos(phi);
  const sinPhi0 = Math.sin(phi0);
  const cosPhi0 = Math.cos(phi0);
  const cosDLam = Math.cos(dLam);
  const depth = sinPhi0 * sinPhi + cosPhi0 * cosPhi * cosDLam;
  return {
    x: cx + radius * cosPhi * Math.sin(dLam),
    y: cy - radius * (cosPhi0 * sinPhi - sinPhi0 * cosPhi * cosDLam),
    visible: depth >= 0,
    depth
  };
}

function toVec(lon: number, lat: number): readonly [number, number, number] {
  const phi = lat * DEG;
  const lam = lon * DEG;
  const cosPhi = Math.cos(phi);
  return [cosPhi * Math.cos(lam), cosPhi * Math.sin(lam), Math.sin(phi)];
}

function toLonLat(v: readonly [number, number, number]): [number, number] {
  const z = Math.max(-1, Math.min(1, v[2]));
  return [normaliseLon(Math.atan2(v[1], v[0]) / DEG), Math.asin(z) / DEG];
}

/**
 * Spherical slerp between two [lon, lat] points, inclusive of both
 * endpoints. steps is the number of segments (default 24), so the
 * result has steps + 1 points. Identical endpoints repeat; antipodal
 * endpoints take an arbitrary great circle through a perpendicular axis.
 */
export function greatCircleArc(
  a: readonly [number, number],
  b: readonly [number, number],
  steps?: number
): [number, number][] {
  const segments = Math.max(1, Math.floor(steps ?? 24));
  const va = toVec(a[0], a[1]);
  const vb = toVec(b[0], b[1]);
  const dot = va[0] * vb[0] + va[1] * vb[1] + va[2] * vb[2];
  const clamped = Math.max(-1, Math.min(1, dot));
  const omega = Math.acos(clamped);
  const sinOmega = Math.sin(omega);
  const points: [number, number][] = [];
  if (sinOmega < 1e-12) {
    if (clamped > 0) {
      for (let i = 0; i <= segments; i++) points.push([normaliseLon(a[0]), a[1]]);
      return points;
    }
    const ref: readonly [number, number, number] = Math.abs(va[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0];
    const px = va[1] * ref[2] - va[2] * ref[1];
    const py = va[2] * ref[0] - va[0] * ref[2];
    const pz = va[0] * ref[1] - va[1] * ref[0];
    const plen = Math.hypot(px, py, pz) || 1;
    for (let i = 0; i <= segments; i++) {
      const t = (i / segments) * Math.PI;
      const c = Math.cos(t);
      const s = Math.sin(t);
      points.push(
        toLonLat([
          va[0] * c + (px / plen) * s,
          va[1] * c + (py / plen) * s,
          va[2] * c + (pz / plen) * s
        ])
      );
    }
    return points;
  }
  for (let i = 0; i <= segments; i++) {
    const t = i / segments;
    const wa = Math.sin((1 - t) * omega) / sinOmega;
    const wb = Math.sin(t * omega) / sinOmega;
    points.push(
      toLonLat([
        va[0] * wa + vb[0] * wb,
        va[1] * wa + vb[1] * wb,
        va[2] * wa + vb[2] * wb
      ])
    );
  }
  points[0] = [normaliseLon(a[0]), a[1]];
  points[points.length - 1] = [normaliseLon(b[0]), b[1]];
  return points;
}

/**
 * Compact simplified continent polygons as [lon, lat] loops, each closed
 * (first point repeated last). Rough silhouettes only: enough for a
 * recognisable disc at pin-map scale, not a coastline dataset.
 * Order: North America, South America, Europe, Africa, Asia,
 * Australia, Greenland.
 */
export const WORLD_CONTINENTS: readonly (readonly (readonly [number, number])[])[] = [
  // North America
  [
    [-168, 66], [-145, 70], [-125, 70], [-90, 66], [-80, 60], [-68, 52], [-61, 46],
    [-68, 43], [-73, 39], [-77, 34], [-81, 26], [-87, 29], [-95, 29], [-97, 23],
    [-94, 17], [-87, 13], [-81, 9], [-92, 15], [-102, 19], [-110, 24], [-117, 33],
    [-124, 45], [-158, 62], [-168, 66]
  ],
  // South America
  [
    [-79, 9], [-68, 11], [-58, 7], [-49, -1], [-35, -8], [-40, -21], [-49, -29],
    [-57, -36], [-65, -43], [-68, -51], [-72, -53], [-74, -45], [-71, -30],
    [-74, -16], [-79, -6], [-79, 9]
  ],
  // Europe
  [
    [-9, 37], [-9, 43], [-4, 48], [1, 51], [7, 54], [9, 57], [7, 63], [14, 67],
    [24, 71], [34, 68], [38, 60], [32, 48], [24, 40], [13, 45], [3, 43],
    [-2, 38], [-9, 37]
  ],
  // Africa
  [
    [-17, 19], [-14, 28], [-7, 34], [1, 36], [9, 37], [18, 33], [27, 31],
    [34, 26], [39, 18], [44, 11], [50, 12], [46, 3], [40, -6], [38, -16],
    [34, -23], [29, -31], [21, -34], [17, -29], [12, -9], [8, 3], [-9, 7],
    [-15, 12], [-17, 19]
  ],
  // Asia
  [
    [28, 41], [36, 34], [41, 20], [47, 13], [55, 17], [59, 23], [63, 25],
    [74, 14], [79, 8], [85, 19], [91, 22], [96, 16], [100, 8], [103, 2],
    [108, 13], [114, 23], [121, 30], [124, 37], [130, 42], [140, 48],
    [152, 55], [163, 61], [176, 67], [158, 70], [136, 72], [92, 77], [70, 71],
    [50, 68], [35, 57], [28, 41]
  ],
  // Australia
  [
    [114, -22], [115, -33], [130, -32], [137, -35], [142, -38], [148, -38],
    [152, -32], [152, -24], [147, -18], [143, -12], [141, -17], [135, -15],
    [121, -17], [116, -20], [114, -22]
  ],
  // Greenland
  [[-44, 60], [-32, 67], [-22, 70], [-24, 77], [-42, 81], [-57, 76], [-54, 66], [-44, 60]]
];

/**
 * Compact centroid lookup by ISO 3166-1 alpha-2 code, as [lon, lat].
 * Coordinates are capital or geographic centre approximations, enough
 * to place a pin; they are not surveying data.
 */
export const COUNTRY_CENTROIDS: Readonly<Record<string, readonly [number, number]>> = {
  US: [-98, 39],
  GB: [-2, 53],
  FR: [2, 47],
  DE: [10, 51],
  CN: [104, 35],
  JP: [138, 37],
  IN: [79, 22],
  CA: [-102, 56],
  CH: [8, 47],
  AE: [54, 24],
  SG: [104, 1],
  KR: [128, 36],
  AU: [134, -25],
  BR: [-53, -10],
  TN: [10, 34],
  MA: [-6, 32],
  EG: [31, 27],
  SA: [45, 24],
  QA: [51, 25],
  IL: [35, 31],
  TR: [35, 39],
  IT: [13, 42],
  ES: [-4, 40],
  NL: [5, 52],
  SE: [15, 62],
  BE: [4, 51],
  RU: [90, 60],
  UA: [32, 49],
  MX: [-102, 23],
  ZA: [25, -29],
  NG: [8, 9],
  KE: [38, 1],
  ID: [107, -6],
  TW: [121, 24],
  IE: [-8, 53],
  NO: [8, 62],
  PL: [19, 52],
  AT: [14, 47],
  GR: [22, 39],
  PT: [-8, 39]
};

/**
 * Initial globe centre as [lon, lat]: the bbox midpoint when a bbox is
 * supplied, else the mean of the given points, else [10, 28] (a warm
 * north-of-equator view over Europe, Africa and western Asia).
 */
export function initialGlobeCenter(
  points: readonly (readonly [number, number])[],
  bbox?: { lonMin: number; lonMax: number; latMin: number; latMax: number }
): [number, number] {
  if (bbox) {
    return [
      normaliseLon((bbox.lonMin + bbox.lonMax) / 2),
      clampLat((bbox.latMin + bbox.latMax) / 2)
    ];
  }
  if (points.length === 0) return [10, 28];
  let lonSum = 0;
  let latSum = 0;
  for (const point of points) {
    lonSum += point[0];
    latSum += point[1];
  }
  return [normaliseLon(lonSum / points.length), clampLat(latSum / points.length)];
}
