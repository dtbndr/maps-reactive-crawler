export type GeoJsonPosition = [number, number];
export type GeoJsonRing = GeoJsonPosition[];
export type GeoJsonPolygon = {
  type: 'Polygon';
  coordinates: GeoJsonRing[];
};
export type GeoJsonMultiPolygon = {
  type: 'MultiPolygon';
  coordinates: GeoJsonRing[][];
};
export type PolygonAreaSummary = {
  bbox: { south: number; north: number; west: number; east: number };
  areaKm2: number;
  estimatedGridCells: number;
  ringCount: number;
  vertexCount: number;
};

export class PolygonValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PolygonValidationError';
  }
}

export const MAX_POLYGON_VERTICES = 2000;
export const MAX_POLYGON_RINGS = 64;
export const MAX_POLYGON_BYTES = 131_072;
export const MAX_POLYGON_FILE_BYTES = 262_144;

const EARTH_RADIUS_KM = 6_371.0088;
const ON_SEGMENT_EPS = 1e-12;

const radians = (degrees: number): number => (degrees * Math.PI) / 180;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizePosition(pos: unknown): GeoJsonPosition {
  if (!Array.isArray(pos) || pos.length < 2) {
    throw new PolygonValidationError('Polygon position must be a [lon, lat] array of at least 2 finite numbers');
  }
  for (const element of pos) {
    if (typeof element !== 'number' || !Number.isFinite(element)) {
      throw new PolygonValidationError('Polygon position must contain only finite numbers');
    }
  }
  const lon = pos[0] as number;
  const lat = pos[1] as number;
  if (lat <= -90 || lat >= 90 || lon <= -180 || lon >= 180) {
    throw new PolygonValidationError('Polygon coordinate out of supported bounds (-90 < lat < 90, -180 < lon < 180)');
  }
  return [lon, lat];
}

function ringSignedAreaKm2(ring: GeoJsonRing): number {
  const n = ring.length - 1;
  if (n < 3) return 0;
  let total = 0;
  for (let i = 0; i < n; i++) {
    const pLower = ring[i];
    const pMiddle = ring[(i + 1) % n];
    const pUpper = ring[(i + 2) % n];
    total += (radians(pUpper[0]) - radians(pLower[0])) * Math.sin(radians(pMiddle[1]));
  }
  return (total * EARTH_RADIUS_KM * EARTH_RADIUS_KM) / 2;
}

function normalizeRing(rawRing: unknown, counters: { rings: number; vertices: number }): GeoJsonRing {
  if (!Array.isArray(rawRing) || rawRing.length < 4) {
    throw new PolygonValidationError('Polygon ring must be an array of at least 4 positions');
  }
  counters.rings += 1;
  if (counters.rings > MAX_POLYGON_RINGS) {
    throw new PolygonValidationError(`Polygon exceeds maximum ring limit (${MAX_POLYGON_RINGS})`);
  }
  counters.vertices += rawRing.length - 1;
  if (counters.vertices > MAX_POLYGON_VERTICES) {
    throw new PolygonValidationError(`Polygon exceeds maximum vertex limit (${MAX_POLYGON_VERTICES})`);
  }

  const ring: GeoJsonRing = rawRing.map(normalizePosition);
  const first = ring[0];
  const last = ring[ring.length - 1];
  if (first[0] !== last[0] || first[1] !== last[1]) {
    throw new PolygonValidationError('Polygon ring must be closed (first and last positions must match)');
  }

  for (let i = 0; i < ring.length - 1; i++) {
    if (Math.abs(ring[i + 1][0] - ring[i][0]) >= 180) {
      throw new PolygonValidationError('Polygon ring edge crosses the antimeridian');
    }
  }

  return ring;
}

function normalizePolygonRings(rawRings: unknown, counters: { rings: number; vertices: number }): GeoJsonRing[] {
  if (!Array.isArray(rawRings) || rawRings.length === 0) {
    throw new PolygonValidationError('Polygon must contain at least one linear ring');
  }
  const rings = rawRings.map((rawRing) => normalizeRing(rawRing, counters));
  if (Math.abs(ringSignedAreaKm2(rings[0])) === 0) {
    throw new PolygonValidationError('Polygon exterior ring must have non-zero area');
  }
  return rings;
}

export function validateGeoJsonPolygon(input: unknown): GeoJsonPolygon | GeoJsonMultiPolygon {
  if (!isPlainObject(input)) {
    throw new PolygonValidationError('GeoJSON polygon must be a plain object');
  }

  const counters = { rings: 0, vertices: 0 };
  let normalized: GeoJsonPolygon | GeoJsonMultiPolygon;

  if (input.type === 'Polygon') {
    normalized = {
      type: 'Polygon',
      coordinates: normalizePolygonRings(input.coordinates, counters),
    };
  } else if (input.type === 'MultiPolygon') {
    if (!Array.isArray(input.coordinates) || input.coordinates.length === 0) {
      throw new PolygonValidationError('MultiPolygon must contain at least one polygon');
    }
    normalized = {
      type: 'MultiPolygon',
      coordinates: input.coordinates.map((part) => normalizePolygonRings(part, counters)),
    };
  } else {
    throw new PolygonValidationError('GeoJSON geometry type must be Polygon or MultiPolygon');
  }

  if (Buffer.byteLength(JSON.stringify(normalized), 'utf8') > MAX_POLYGON_BYTES) {
    throw new PolygonValidationError(`Polygon exceeds maximum serialized size (${MAX_POLYGON_BYTES} bytes)`);
  }

  return normalized;
}

export function parseGeoJsonPolygon(input: unknown): GeoJsonPolygon | GeoJsonMultiPolygon {
  if (!isPlainObject(input)) {
    throw new PolygonValidationError('GeoJSON input must be a plain object');
  }
  if (input.type === 'Polygon' || input.type === 'MultiPolygon') {
    return validateGeoJsonPolygon(input);
  }
  if (input.type === 'Feature') {
    return validateGeoJsonPolygon(input.geometry);
  }
  if (input.type === 'FeatureCollection') {
    if (!Array.isArray(input.features) || input.features.length !== 1) {
      throw new PolygonValidationError('FeatureCollection must contain exactly one Feature');
    }
    const feature = input.features[0];
    if (!isPlainObject(feature) || feature.type !== 'Feature') {
      throw new PolygonValidationError('FeatureCollection entry must be a GeoJSON Feature');
    }
    return validateGeoJsonPolygon(feature.geometry);
  }
  throw new PolygonValidationError('Unsupported GeoJSON type; expected Polygon, MultiPolygon, Feature, or single-feature FeatureCollection');
}

function getPolygonParts(polygon: GeoJsonPolygon | GeoJsonMultiPolygon): GeoJsonRing[][] {
  return polygon.type === 'Polygon' ? [polygon.coordinates] : polygon.coordinates;
}

function computePolygonBbox(polygon: GeoJsonPolygon | GeoJsonMultiPolygon): {
  south: number;
  north: number;
  west: number;
  east: number;
} {
  let south = Infinity;
  let north = -Infinity;
  let west = Infinity;
  let east = -Infinity;

  for (const part of getPolygonParts(polygon)) {
    for (const ring of part) {
      for (const [lon, lat] of ring) {
        if (lat < south) south = lat;
        if (lat > north) north = lat;
        if (lon < west) west = lon;
        if (lon > east) east = lon;
      }
    }
  }

  return { south, north, west, east };
}

function pointOnSegment(px: number, py: number, x1: number, y1: number, x2: number, y2: number): boolean {
  if (
    px < Math.min(x1, x2) - ON_SEGMENT_EPS ||
    px > Math.max(x1, x2) + ON_SEGMENT_EPS ||
    py < Math.min(y1, y2) - ON_SEGMENT_EPS ||
    py > Math.max(y1, y2) + ON_SEGMENT_EPS
  ) {
    return false;
  }
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len = Math.hypot(dx, dy);
  if (len === 0) {
    return Math.hypot(px - x1, py - y1) <= ON_SEGMENT_EPS;
  }
  const cross = Math.abs((px - x1) * dy - (py - y1) * dx);
  return cross <= ON_SEGMENT_EPS * len;
}

function pointOnRingBoundary(ring: GeoJsonRing, lon: number, lat: number): boolean {
  for (let i = 0; i < ring.length - 1; i++) {
    if (pointOnSegment(lon, lat, ring[i][0], ring[i][1], ring[i + 1][0], ring[i + 1][1])) {
      return true;
    }
  }
  return false;
}

function rayCastRing(ring: GeoJsonRing, lon: number, lat: number): boolean {
  let inside = false;
  for (let i = 0; i < ring.length - 1; i++) {
    const [x1, y1] = ring[i];
    const [x2, y2] = ring[i + 1];
    const intersects =
      (y1 > lat) !== (y2 > lat) &&
      lon < ((x2 - x1) * (lat - y1)) / (y2 - y1) + x1;
    if (intersects) inside = !inside;
  }
  return inside;
}

function pointInRingInclusive(ring: GeoJsonRing, lon: number, lat: number): boolean {
  return pointOnRingBoundary(ring, lon, lat) || rayCastRing(ring, lon, lat);
}

function pointStrictlyInsideRing(ring: GeoJsonRing, lon: number, lat: number): boolean {
  return !pointOnRingBoundary(ring, lon, lat) && rayCastRing(ring, lon, lat);
}

function pointInPolygonPart(part: GeoJsonRing[], lon: number, lat: number): boolean {
  if (part.length === 0) return false;
  const [exterior, ...holes] = part;
  if (!pointInRingInclusive(exterior, lon, lat)) return false;
  return !holes.some((hole) => pointStrictlyInsideRing(hole, lon, lat));
}

export function pointInPolygonInclusive(
  polygon: GeoJsonPolygon | GeoJsonMultiPolygon,
  point: { latitude: number; longitude: number },
): boolean {
  const { latitude: lat, longitude: lon } = point;
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return false;
  const bbox = computePolygonBbox(polygon);
  if (lat < bbox.south || lat > bbox.north || lon < bbox.west || lon > bbox.east) {
    return false;
  }
  return getPolygonParts(polygon).some((part) => pointInPolygonPart(part, lon, lat));
}

export function polygonAreaKm2(polygon: GeoJsonPolygon | GeoJsonMultiPolygon): number {
  let total = 0;
  for (const part of getPolygonParts(polygon)) {
    if (part.length === 0) continue;
    const [exterior, ...holes] = part;
    const exteriorArea = Math.abs(ringSignedAreaKm2(exterior));
    const holesArea = holes.reduce((sum, hole) => sum + Math.abs(ringSignedAreaKm2(hole)), 0);
    total += Math.max(0, exteriorArea - holesArea);
  }
  return total;
}

export function summarizePolygonArea(
  polygon: GeoJsonPolygon | GeoJsonMultiPolygon,
  spacing: number,
): PolygonAreaSummary {
  if (!Number.isFinite(spacing) || spacing <= 0) {
    throw new Error('Invalid spacing');
  }
  const bbox = computePolygonBbox(polygon);
  const areaKm2 = polygonAreaKm2(polygon);
  let ringCount = 0;
  let vertexCount = 0;
  for (const part of getPolygonParts(polygon)) {
    for (const ring of part) {
      ringCount += 1;
      vertexCount += Math.max(0, ring.length - 1);
    }
  }
  const estimatedGridCells = Math.max(1, Math.round((areaKm2 * 1_000_000) / (spacing * spacing)));
  return {
    bbox,
    areaKm2,
    estimatedGridCells,
    ringCount,
    vertexCount,
  };
}
