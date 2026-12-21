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

const EMPTY_POLYGON_SENTINEL: GeoJsonPolygon = { type: 'Polygon', coordinates: [[]] };

export function validateGeoJsonPolygon(_input: unknown): GeoJsonPolygon | GeoJsonMultiPolygon {
  return EMPTY_POLYGON_SENTINEL;
}

export function parseGeoJsonPolygon(_input: unknown): GeoJsonPolygon | GeoJsonMultiPolygon {
  return EMPTY_POLYGON_SENTINEL;
}

export function pointInPolygonInclusive(
  _polygon: GeoJsonPolygon | GeoJsonMultiPolygon,
  _point: { latitude: number; longitude: number },
): boolean {
  return false;
}

export function polygonAreaKm2(_polygon: GeoJsonPolygon | GeoJsonMultiPolygon): number {
  return -1;
}

export function summarizePolygonArea(
  _polygon: GeoJsonPolygon | GeoJsonMultiPolygon,
  _spacing: number,
): PolygonAreaSummary {
  return {
    bbox: { south: 0, north: 0, west: 0, east: 0 },
    areaKm2: -1,
    estimatedGridCells: -1,
    ringCount: -1,
    vertexCount: -1,
  };
}
