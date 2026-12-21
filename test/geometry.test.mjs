import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import {
  validateGeometry,
  cellCenter,
  classifyCandidate,
  neighbors,
  isCellEligible,
  haversineDistance,
  PolygonValidationError,
  MAX_POLYGON_VERTICES,
  MAX_POLYGON_RINGS,
  MAX_POLYGON_BYTES,
  MAX_POLYGON_FILE_BYTES,
  validateGeoJsonPolygon,
  parseGeoJsonPolygon,
  pointInPolygonInclusive,
  polygonAreaKm2,
  summarizePolygonArea,
  EARTH_RADIUS_METERS,
} from '../dist/index.js';

test('bbox includes edges and validates seed before creating grid', () => {
  const g = validateGeometry({ seed: { latitude: 1, longitude: 2 }, spacing: 100, area: { type: 'bbox', south: 1, north: 2, west: 2, east: 3 } });
  assert.deepEqual(cellCenter(g, 0, 0), { latitude: 1, longitude: 2 });
  assert.equal(classifyCandidate(g, { latitude: 1, longitude: 2 }), 'inside');
  assert.deepEqual(neighbors(g, 0, 0), [[0,1],[0,-1],[1,0],[-1,0]]);
});

test('rejects invalid, pole-contacting and seam-contacting geometry', () => {
  assert.throws(() => validateGeometry({ seed: { latitude: NaN, longitude: 0 }, spacing: 1, area: { type: 'radius', radius: 10 } }));
  assert.throws(() => validateGeometry({ seed: { latitude: 80, longitude: 0 }, spacing: 1, area: { type: 'radius', radius: 11119508.34 } }));
  assert.throws(() => validateGeometry({ seed: { latitude: 10, longitude: 179 }, spacing: 1, area: { type: 'radius', radius: 120000 } }));
});

test('radius preflight rejects computed pole-contact threshold and accepts just-inside value', () => {
  const seed = { latitude: 80, longitude: 0 };
  const thresholdAngle = Math.PI / 2 - Math.abs(seed.latitude * Math.PI / 180);
  const thresholdRadius = thresholdAngle * 6371008.8;
  const nextUp = (value) => {
    const buffer = new ArrayBuffer(8), view = new DataView(buffer);
    view.setFloat64(0, value);
    view.setBigUint64(0, view.getBigUint64(0) + 1n);
    return view.getFloat64(0);
  };
  const contactingRadius = nextUp(thresholdRadius);
  assert.ok(contactingRadius / 6371008.8 >= thresholdAngle);
  assert.throws(() => validateGeometry({ seed, spacing: 1, area: { type: 'radius', radius: contactingRadius } }));

  const justInsideRadius = thresholdRadius;
  assert.ok(justInsideRadius / 6371008.8 < thresholdAngle);
  assert.doesNotThrow(() => validateGeometry({ seed, spacing: 1, area: { type: 'radius', radius: justInsideRadius } }));
});

test('radius preflight rejects exact computed pole-contact equality', () => {
  const seed = { latitude: 60, longitude: 0 };
  const thresholdAngle = Math.PI / 2 - Math.abs(seed.latitude * Math.PI / 180);
  const radius = thresholdAngle * 6371008.8;
  assert.equal(radius / 6371008.8, thresholdAngle);
  assert.throws(() => validateGeometry({ seed, spacing: 1, area: { type: 'radius', radius } }));
});

test('rejects bbox contact at either longitude seam', () => {
  for (const bounds of [
    { south: -1, north: 1, west: -180, east: 0 },
    { south: -1, north: 1, west: 0, east: 180 },
  ]) assert.throws(() => validateGeometry({ seed: { latitude: 0, longitude: 0 }, spacing: 1, area: { type: 'bbox', ...bounds } }));
});

test('screens out-of-range projected cardinal centers as ineligible', () => {
  const geometry = validateGeometry({ seed: { latitude: 0, longitude: 0 }, spacing: 20_000_000, area: { type: 'bbox', south: -0.0001, north: 0.0001, west: -0.0001, east: 0.0001 } });
  assert.equal(isCellEligible(geometry, 0, 0), true);
  assert.equal(isCellEligible(geometry, 0, 1), false);
  assert.deepEqual(neighbors(geometry, 0, 0).filter(([c,r]) => isCellEligible(geometry,c,r)), []);
});

test('acceptance geometry covers outside seed, tiny area and high latitude', () => {
  assert.throws(() => validateGeometry({ seed: { latitude: 2, longitude: 0 }, spacing: 1, area: { type: 'bbox', south: 0, north: 1, west: -1, east: 1 } }));
  const tiny = validateGeometry({ seed: { latitude: 0, longitude: 0 }, spacing: 1000, area: { type: 'bbox', south: -0.0001, north: 0.0001, west: -0.0001, east: 0.0001 } });
  assert.equal(isCellEligible(tiny, 0, 0), true);
  assert.equal(neighbors(tiny, 0, 0).some(([c,r]) => isCellEligible(tiny,c,r)), false);
  const polar = validateGeometry({ seed: { latitude: 80, longitude: 0 }, spacing: 1000, area: { type: 'radius', radius: 2000 } });
  const east = cellCenter(polar, 1, 0);
  assert.ok(east.longitude > 0.05);
  assert.equal(classifyCandidate(polar, { latitude: 80 + 1000 / 6371008.8 * 180 / Math.PI, longitude: 0 }), 'inside');
});

test('radius membership includes computed equality and excludes computed distance above radius', () => {
  const point = { latitude: 0, longitude: 1000 / 6371008.8 * 180 / Math.PI };
  const exactDistance = haversineDistance({ latitude: 0, longitude: 0 }, point);
  const equal = validateGeometry({ seed: { latitude: 0, longitude: 0 }, spacing: 10, area: { type: 'radius', radius: exactDistance } });
  assert.equal(classifyCandidate(equal, point), 'inside');
  const above = validateGeometry({ seed: { latitude: 0, longitude: 0 }, spacing: 10, area: { type: 'radius', radius: exactDistance - 1e-9 } });
  assert.equal(classifyCandidate(above, point), 'outside');
});

test('radius membership uses computed inclusive haversine comparison', () => {
  const g = validateGeometry({ seed: { latitude: 0, longitude: 0 }, spacing: 100, area: { type: 'radius', radius: 1000 } });
  assert.equal(classifyCandidate(g, { latitude: 0, longitude: 1000 / 6371008.8 * 180 / Math.PI }), 'inside');
  assert.equal(classifyCandidate(g, { latitude: 0, longitude: 1 }), 'outside');
  assert.equal(classifyCandidate(g, null), 'unverified');
});

// --- Polygon geometry & containment tests (Slice A) ---

const SQUARE_EXTERIOR = [
  [-1, -1],
  [1, -1],
  [1, 1],
  [-1, 1],
  [-1, -1],
];

const INNER_HOLE = [
  [-0.25, -0.25],
  [-0.25, 0.25],
  [0.25, 0.25],
  [0.25, -0.25],
  [-0.25, -0.25],
];

const SECOND_SQUARE = [
  [3, -1],
  [5, -1],
  [5, 1],
  [3, 1],
  [3, -1],
];

function makeRegularRing(vertexCount, centerLon = 0, centerLat = 0, radiusDeg = 0.5) {
  const ring = [];
  for (let i = 0; i < vertexCount; i++) {
    const angle = (2 * Math.PI * i) / vertexCount;
    ring.push([
      centerLon + radiusDeg * Math.cos(angle),
      centerLat + radiusDeg * Math.sin(angle),
    ]);
  }
  ring.push([ring[0][0], ring[0][1]]);
  return ring;
}

test('polygon exports hard cap constants with expected values', () => {
  assert.equal(MAX_POLYGON_VERTICES, 2000);
  assert.equal(MAX_POLYGON_RINGS, 64);
  assert.equal(MAX_POLYGON_BYTES, 131_072);
  assert.equal(MAX_POLYGON_FILE_BYTES, 262_144);
});

test('validateGeometry accepts valid Polygon with hole, normalizes 3D positions, strips foreign members, and does not mutate input', () => {
  const rawPolygon = {
    type: 'Polygon',
    bbox: [-1, -1, 1, 1],
    extraForeignMember: 'strip-me',
    coordinates: [
      [
        [-1, -1, 10],
        [1, -1, 20],
        [1, 1, 30],
        [-1, 1, 40],
        [-1, -1, 10],
      ],
      INNER_HOLE.map(([lon, lat]) => [lon, lat, 5]),
    ],
  };
  const snapshotBefore = JSON.stringify(rawPolygon);
  const input = { seed: { latitude: 0.5, longitude: 0.5 }, spacing: 1000, area: { type: 'polygon', polygon: rawPolygon } };
  const normalized = validateGeometry(input);

  assert.equal(JSON.stringify(rawPolygon), snapshotBefore, 'caller input must not be mutated');
  assert.equal(normalized.area.type, 'polygon');
  assert.deepEqual(Object.keys(normalized.area.polygon).sort(), ['coordinates', 'type']);
  assert.deepEqual(normalized.area.polygon, {
    type: 'Polygon',
    coordinates: [SQUARE_EXTERIOR, INNER_HOLE],
  });
});

test('validateGeometry accepts MultiPolygon with seed in second part', () => {
  const multi = {
    type: 'MultiPolygon',
    coordinates: [[SQUARE_EXTERIOR], [SECOND_SQUARE]],
  };
  const g = validateGeometry({
    seed: { latitude: 0, longitude: 4 },
    spacing: 1000,
    area: { type: 'polygon', polygon: multi },
  });
  assert.equal(g.area.type, 'polygon');
  assert.equal(g.area.polygon.type, 'MultiPolygon');
  assert.equal(isCellEligible(g, 0, 0), true);
});

test('validateGeometry throws PolygonValidationError when seed is outside polygon', () => {
  assert.throws(
    () => validateGeometry({
      seed: { latitude: 2, longitude: 2 },
      spacing: 1000,
      area: { type: 'polygon', polygon: { type: 'Polygon', coordinates: [SQUARE_EXTERIOR] } },
    }),
    (err) => err instanceof PolygonValidationError && /Seed outside polygon/.test(err.message),
  );
});

test('validateGeometry throws PolygonValidationError when seed is strictly inside an interior hole', () => {
  assert.throws(
    () => validateGeometry({
      seed: { latitude: 0, longitude: 0 },
      spacing: 1000,
      area: { type: 'polygon', polygon: { type: 'Polygon', coordinates: [SQUARE_EXTERIOR, INNER_HOLE] } },
    }),
    (err) => err instanceof PolygonValidationError && /Seed outside polygon/.test(err.message),
  );
});

test('validateGeometry accepts seed on exterior boundary edge and on interior hole boundary edge', () => {
  const polyWithHole = { type: 'Polygon', coordinates: [SQUARE_EXTERIOR, INNER_HOLE] };
  const onExterior = validateGeometry({
    seed: { latitude: 1, longitude: 0 },
    spacing: 1000,
    area: { type: 'polygon', polygon: polyWithHole },
  });
  assert.equal(isCellEligible(onExterior, 0, 0), true);

  const onHoleEdge = validateGeometry({
    seed: { latitude: 0.25, longitude: 0 },
    spacing: 1000,
    area: { type: 'polygon', polygon: polyWithHole },
  });
  assert.equal(isCellEligible(onHoleEdge, 0, 0), true);
});

test('validateGeoJsonPolygon rejects unclosed ring with PolygonValidationError', () => {
  assert.throws(
    () => validateGeoJsonPolygon({
      type: 'Polygon',
      coordinates: [[[-1, -1], [1, -1], [1, 1], [-1, 1]]],
    }),
    PolygonValidationError,
  );
});

test('validateGeoJsonPolygon rejects ring with fewer than 4 positions with PolygonValidationError', () => {
  assert.throws(
    () => validateGeoJsonPolygon({
      type: 'Polygon',
      coordinates: [[[-1, -1], [1, -1], [-1, -1]]],
    }),
    PolygonValidationError,
  );
});

test('validateGeoJsonPolygon rejects non-finite and out-of-bounds coordinates with PolygonValidationError', () => {
  const invalidCases = [
    [[[NaN, 0], [1, 0], [1, 1], [NaN, 0]]],
    [[[0, Infinity], [1, 0], [1, 1], [0, Infinity]]],
    [[[0, 90], [1, 0], [1, 1], [0, 90]]],
    [[[0, -90], [1, 0], [1, 1], [0, -90]]],
    [[[180, 0], [179, 0], [179, 1], [180, 0]]],
    [[[-180, 0], [-179, 0], [-179, 1], [-180, 0]]],
  ];
  for (const coordinates of invalidCases) {
    assert.throws(
      () => validateGeoJsonPolygon({ type: 'Polygon', coordinates }),
      PolygonValidationError,
    );
  }
});

test('validateGeoJsonPolygon rejects antimeridian-crossing consecutive ring edges with PolygonValidationError', () => {
  assert.throws(
    () => validateGeoJsonPolygon({
      type: 'Polygon',
      coordinates: [[[170, 0], [-170, 0], [-170, 10], [170, 10], [170, 0]]],
    }),
    PolygonValidationError,
  );
});

test('validateGeoJsonPolygon rejects empty Polygon and MultiPolygon coordinates with PolygonValidationError', () => {
  assert.throws(() => validateGeoJsonPolygon({ type: 'Polygon', coordinates: [] }), PolygonValidationError);
  assert.throws(() => validateGeoJsonPolygon({ type: 'MultiPolygon', coordinates: [] }), PolygonValidationError);
  assert.throws(() => validateGeoJsonPolygon({ type: 'MultiPolygon', coordinates: [[]] }), PolygonValidationError);
});

test('validateGeoJsonPolygon rejects zero-area exterior ring with PolygonValidationError', () => {
  assert.throws(
    () => validateGeoJsonPolygon({
      type: 'Polygon',
      coordinates: [[[0, 0], [1, 0], [2, 0], [0, 0]]],
    }),
    PolygonValidationError,
  );
});

test('validateGeoJsonPolygon enforces MAX_POLYGON_VERTICES using unique vertex count (ring.length - 1)', () => {
  const atLimit = { type: 'Polygon', coordinates: [makeRegularRing(MAX_POLYGON_VERTICES)] };
  const validated = validateGeoJsonPolygon(atLimit);
  assert.equal(validated.coordinates[0].length - 1, MAX_POLYGON_VERTICES);

  const overLimit = { type: 'Polygon', coordinates: [makeRegularRing(MAX_POLYGON_VERTICES + 1)] };
  assert.throws(() => validateGeoJsonPolygon(overLimit), PolygonValidationError);
});

test('validateGeoJsonPolygon enforces MAX_POLYGON_RINGS (64 rings accepted, 65 rejected)', () => {
  const makeMulti = (count) => ({
    type: 'MultiPolygon',
    coordinates: Array.from({ length: count }, (_, idx) => {
      const lon = -10 + idx * 0.1;
      return [[[lon, 0], [lon + 0.05, 0], [lon + 0.05, 0.05], [lon, 0.05], [lon, 0]]];
    }),
  });
  const atLimit = validateGeoJsonPolygon(makeMulti(MAX_POLYGON_RINGS));
  assert.equal(atLimit.coordinates.length, MAX_POLYGON_RINGS);

  assert.throws(() => validateGeoJsonPolygon(makeMulti(MAX_POLYGON_RINGS + 1)), PolygonValidationError);
});

test('validateGeoJsonPolygon enforces MAX_POLYGON_BYTES (131_072 serialized UTF-8 bytes)', () => {
  const huge = { type: 'Polygon', coordinates: [makeRegularRing(3500)] };
  assert.ok(Buffer.byteLength(JSON.stringify(huge), 'utf8') > MAX_POLYGON_BYTES);
  assert.throws(() => validateGeoJsonPolygon(huge), PolygonValidationError);
});

test('parseGeoJsonPolygon unwraps Polygon, MultiPolygon, Feature, and single-feature FeatureCollection', () => {
  const poly = { type: 'Polygon', coordinates: [SQUARE_EXTERIOR] };
  const multi = { type: 'MultiPolygon', coordinates: [[SQUARE_EXTERIOR], [SECOND_SQUARE]] };
  const feature = { type: 'Feature', properties: { name: 'test' }, geometry: poly };
  const fc = { type: 'FeatureCollection', features: [feature] };

  assert.deepEqual(parseGeoJsonPolygon(poly), poly);
  assert.deepEqual(parseGeoJsonPolygon(multi), multi);
  assert.deepEqual(parseGeoJsonPolygon(feature), poly);
  assert.deepEqual(parseGeoJsonPolygon(fc), poly);
});

test('parseGeoJsonPolygon rejects multi-feature FeatureCollection, empty FeatureCollection, and unsupported geometry types', () => {
  const feature = { type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [SQUARE_EXTERIOR] } };
  assert.throws(
    () => parseGeoJsonPolygon({ type: 'FeatureCollection', features: [feature, feature] }),
    PolygonValidationError,
  );
  assert.throws(
    () => parseGeoJsonPolygon({ type: 'FeatureCollection', features: [] }),
    PolygonValidationError,
  );
  assert.throws(
    () => parseGeoJsonPolygon({ type: 'Point', coordinates: [0, 0] }),
    PolygonValidationError,
  );
  assert.throws(
    () => parseGeoJsonPolygon({ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: [[0, 0], [1, 1]] } }),
    PolygonValidationError,
  );
});

test('isCellEligible and classifyCandidate classify interior, exterior boundary, vertex, hole boundary, and MultiPolygon second part as inside', () => {
  const polyWithHole = { type: 'Polygon', coordinates: [SQUARE_EXTERIOR, INNER_HOLE] };
  const g = validateGeometry({
    seed: { latitude: 0.5, longitude: 0.5 },
    spacing: 10_000,
    area: { type: 'polygon', polygon: polyWithHole },
  });

  assert.equal(isCellEligible(g, 0, 0), true);
  assert.equal(classifyCandidate(g, { latitude: 0.5, longitude: 0.5 }), 'inside');
  // Exterior edge
  assert.equal(classifyCandidate(g, { latitude: 1, longitude: 0 }), 'inside');
  // Exterior vertex
  assert.equal(classifyCandidate(g, { latitude: 1, longitude: 1 }), 'inside');
  // Hole boundary edge (inclusive!)
  assert.equal(classifyCandidate(g, { latitude: 0.25, longitude: 0 }), 'inside');
  // Hole boundary vertex (inclusive!)
  assert.equal(classifyCandidate(g, { latitude: 0.25, longitude: 0.25 }), 'inside');

  // MultiPolygon second part
  const multi = validateGeometry({
    seed: { latitude: 0, longitude: 0 },
    spacing: 10_000,
    area: { type: 'polygon', polygon: { type: 'MultiPolygon', coordinates: [[SQUARE_EXTERIOR], [SECOND_SQUARE]] } },
  });
  assert.equal(classifyCandidate(multi, { latitude: 0, longitude: 4 }), 'inside');
  assert.equal(pointInPolygonInclusive(multi.area.polygon, { latitude: 0, longitude: 4 }), true);
});

test('isCellEligible and classifyCandidate classify outside, strictly-in-hole, and missing/non-finite coordinates', () => {
  const polyWithHole = { type: 'Polygon', coordinates: [SQUARE_EXTERIOR, INNER_HOLE] };
  const g = validateGeometry({
    seed: { latitude: 0.5, longitude: 0.5 },
    spacing: 200_000,
    area: { type: 'polygon', polygon: polyWithHole },
  });

  // Positive control
  assert.equal(isCellEligible(g, 0, 0), true);
  assert.equal(classifyCandidate(g, { latitude: 0.5, longitude: 0.5 }), 'inside');

  // Strictly outside polygon
  assert.equal(isCellEligible(g, 2, 0), false);
  assert.equal(classifyCandidate(g, { latitude: 2, longitude: 2 }), 'outside');

  // Strictly inside interior hole
  assert.equal(classifyCandidate(g, { latitude: 0, longitude: 0 }), 'outside');
  assert.equal(pointInPolygonInclusive(polyWithHole, { latitude: 0, longitude: 0 }), false);

  // Missing / non-finite candidate coordinates
  assert.equal(classifyCandidate(g, null), 'unverified');
  assert.equal(classifyCandidate(g, undefined), 'unverified');
  assert.equal(classifyCandidate(g, { latitude: NaN, longitude: 0 }), 'unverified');
});

test('polygonAreaKm2 matches analytical spherical rectangle area, subtracts holes, and sums MultiPolygon parts', () => {
  // Spherical rectangle [west=-1, east=1] x [south=-1, north=1]
  const rad = (deg) => (deg * Math.PI) / 180;
  const rKm = EARTH_RADIUS_METERS / 1000;
  const expectedSquareKm2 = rKm * rKm * (rad(1) - rad(-1)) * (Math.sin(rad(1)) - Math.sin(rad(-1)));

  const squareArea = polygonAreaKm2({ type: 'Polygon', coordinates: [SQUARE_EXTERIOR] });
  assert.ok(
    Math.abs(squareArea - expectedSquareKm2) / expectedSquareKm2 < 1e-6,
    `expected ${squareArea} to be within 1e-6 relative error of ${expectedSquareKm2}`,
  );

  // Hole subtraction
  const expectedHoleKm2 = rKm * rKm * (rad(0.25) - rad(-0.25)) * (Math.sin(rad(0.25)) - Math.sin(rad(-0.25)));
  const withHoleArea = polygonAreaKm2({ type: 'Polygon', coordinates: [SQUARE_EXTERIOR, INNER_HOLE] });
  const expectedWithHole = expectedSquareKm2 - expectedHoleKm2;
  assert.ok(
    Math.abs(withHoleArea - expectedWithHole) / expectedWithHole < 1e-6,
    `expected ${withHoleArea} to match ${expectedWithHole}`,
  );

  // MultiPolygon summation (two identical 2x2 degree squares at same latitude band)
  const multiArea = polygonAreaKm2({
    type: 'MultiPolygon',
    coordinates: [[SQUARE_EXTERIOR], [SECOND_SQUARE]],
  });
  assert.ok(
    Math.abs(multiArea - 2 * expectedSquareKm2) / (2 * expectedSquareKm2) < 1e-6,
    `expected ${multiArea} to match ${2 * expectedSquareKm2}`,
  );
});

test('polygonAreaKm2 is winding-order invariant for CW and CCW exterior and hole rings', () => {
  const ccwExterior = SQUARE_EXTERIOR;
  const cwExterior = [...SQUARE_EXTERIOR].reverse();
  const cwHole = INNER_HOLE;
  const ccwHole = [...INNER_HOLE].reverse();

  const a1 = polygonAreaKm2({ type: 'Polygon', coordinates: [ccwExterior, cwHole] });
  const a2 = polygonAreaKm2({ type: 'Polygon', coordinates: [cwExterior, cwHole] });
  const a3 = polygonAreaKm2({ type: 'Polygon', coordinates: [ccwExterior, ccwHole] });
  const a4 = polygonAreaKm2({ type: 'Polygon', coordinates: [cwExterior, ccwHole] });

  assert.ok(a1 > 0);
  assert.ok(Math.abs(a1 - a2) < 1e-9);
  assert.ok(Math.abs(a1 - a3) < 1e-9);
  assert.ok(Math.abs(a1 - a4) < 1e-9);
});

test('summarizePolygonArea returns derived bbox, areaKm2, ringCount, unique vertexCount, and estimatedGridCells', () => {
  const poly = { type: 'Polygon', coordinates: [SQUARE_EXTERIOR, INNER_HOLE] };
  const spacing = 5000;
  const summary = summarizePolygonArea(poly, spacing);

  assert.deepEqual(summary.bbox, { south: -1, north: 1, west: -1, east: 1 });
  assert.equal(summary.ringCount, 2);
  // Unique vertex convention: (5 - 1) + (5 - 1) = 8
  assert.equal(summary.vertexCount, 8);
  const expectedArea = polygonAreaKm2(poly);
  assert.equal(summary.areaKm2, expectedArea);
  assert.equal(
    summary.estimatedGridCells,
    Math.max(1, Math.round((expectedArea * 1_000_000) / (spacing * spacing))),
  );
});
