import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createLocationResolver,
  createNominatimResolver,
  LocationBoundaryError,
  LocationSearchRefusal,
  lookupLocation,
  resolveLocation,
  resolveStartLocation,
} from '../dist/location.js';
import { PolygonValidationError } from '../dist/polygon.js';

async function withServer(handler, fn) {
  const server = createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = server.address().port;
    return await fn(`http://127.0.0.1:${port}/search`);
  } finally {
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
  }
}

async function withTempDir(prefix, fn) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('nominatim resolver validates config and rejects unassigned country before transport', async () => {
  assert.throws(
    () => createNominatimResolver({ endpoint: 'ftp://example.invalid/search', identification: 'App/1.0' }),
    /endpoint/i,
  );
  assert.throws(
    () => createNominatimResolver({ endpoint: 'https://example.invalid/search?q=1', identification: 'App/1.0' }),
    /endpoint/i,
  );
  assert.throws(
    () => createNominatimResolver({ endpoint: 'https://user:pass@example.invalid/search', identification: 'App/1.0' }),
    /endpoint/i,
  );
  assert.throws(
    () => createNominatimResolver({ endpoint: 'https://example.invalid/search', identification: '   ' }),
    /identification/i,
  );

  let called = 0;
  const resolver = createNominatimResolver({
    endpoint: 'https://example.invalid/search',
    identification: 'SyntheticTest/1.0',
    fetchFn: async () => {
      called++;
      return new Response('[]', { status: 200 });
    },
  });
  await assert.rejects(resolver('Paris', 'ZZ'), /query and country/i);
  await assert.rejects(resolver('   ', 'FR'), /query and country/i);
  assert.equal(called, 0);
});

test('nominatim resolver builds request with User-Agent, parses candidates, and attaches OSM attribution', async () => {
  let seenUrl;
  let seenInit;
  const resolver = createNominatimResolver({
    endpoint: 'https://example.invalid/search',
    identification: 'SyntheticTest/1.0 (operator@example.invalid)',
    fetchFn: async (url, init) => {
      seenUrl = new URL(String(url));
      seenInit = init;
      return new Response(
        JSON.stringify([
          { display_name: 'London, UK', lat: '51.5074', lon: '-0.1278', address: { country_code: 'gb' } },
          { display_name: 'Bristol, UK', lat: '51.4545', lon: '-2.5879', address: { country_code: 'GB' } },
        ]),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    },
  });

  const result = await resolver('  London  ', 'GB');
  assert.equal(seenUrl.searchParams.get('q'), 'London');
  assert.equal(seenUrl.searchParams.get('countrycodes'), 'gb');
  assert.equal(seenUrl.searchParams.get('format'), 'jsonv2');
  assert.equal(seenUrl.searchParams.get('addressdetails'), '1');
  assert.equal(seenInit.headers['User-Agent'], 'SyntheticTest/1.0 (operator@example.invalid)');
  assert.equal(seenInit.redirect, 'error');
  assert.deepEqual(result, {
    attribution: '© OpenStreetMap contributors',
    candidates: [
      { label: 'London, UK', country: 'GB', latitude: 51.5074, longitude: -0.1278 },
      { label: 'Bristol, UK', country: 'GB', latitude: 51.4545, longitude: -2.5879 },
    ],
  });
});

test('nominatim resolver classifies 429/403 refusals, 500 errors, valid empty array, and invalid payloads', async () => {
  const make = (status, body) =>
    createNominatimResolver({
      endpoint: 'https://example.invalid/search',
      identification: 'SyntheticTest/1.0',
      fetchFn: async () => new Response(body, { status }),
    });

  await assert.rejects(make(429, 'slow down')('Paris', 'FR'), err => err instanceof LocationSearchRefusal && err.status === 429);
  await assert.rejects(make(403, 'blocked')('Paris', 'FR'), err => err instanceof LocationSearchRefusal && err.status === 403);
  await assert.rejects(make(500, 'internal')('Paris', 'FR'), /Search request failed/);
  assert.deepEqual(await make(200, '[]')('Paris', 'FR'), {
    candidates: [],
    attribution: '© OpenStreetMap contributors',
  });

  for (const bad of [
    '{"not":"array"}',
    JSON.stringify([{ display_name: 'Wrong', lat: '48.8', lon: '2.3', address: { country_code: 'gb' } }]),
    JSON.stringify([{ display_name: 'Missing country', lat: '48.8', lon: '2.3', address: {} }]),
    JSON.stringify([{ display_name: 'Bad lat', lat: 'NaN', lon: '2.3', address: { country_code: 'fr' } }]),
    JSON.stringify([{ display_name: 'Out of range', lat: '91', lon: '2.3', address: { country_code: 'fr' } }]),
  ]) {
    await assert.rejects(make(200, bad)('Paris', 'FR'), /Invalid Search/i);
  }
});

test('loopback HTTP refuses redirects, enforces timeoutMs, and rejects bodies over 1 MiB without caching', async () => {
  // 1. Redirect refused
  let redirectHits = 0;
  await withServer(
    (_req, res) => {
      redirectHits++;
      res.writeHead(302, { location: 'http://127.0.0.1/elsewhere' });
      res.end();
    },
    async endpoint => {
      await withTempDir('loc-redirect-', async directory => {
        const resolver = createLocationResolver({
          directory,
          endpoint,
          identification: 'SyntheticTest/1.0',
          minIntervalMs: 0,
        });
        await assert.rejects(resolver('London', 'GB'));
        assert.equal(redirectHits, 1);
        const files = (await readdir(directory)).filter(f => f !== 'last-request.json');
        assert.deepEqual(files, []);
      });
    },
  );

  // 2. Timeout aborts cleanly and does not cache
  await withServer(
    (_req, _res) => {
      // intentionally hang
    },
    async endpoint => {
      await withTempDir('loc-timeout-', async directory => {
        const resolver = createLocationResolver({
          directory,
          endpoint,
          identification: 'SyntheticTest/1.0',
          timeoutMs: 100,
          minIntervalMs: 0,
        });
        const started = Date.now();
        await assert.rejects(resolver('London', 'GB'));
        assert.ok(Date.now() - started < 2000, 'timeout should abort quickly');
        const files = (await readdir(directory)).filter(f => f !== 'last-request.json');
        assert.deepEqual(files, []);
      });
    },
  );

  // 3. Oversized body (> 1 MiB) rejected and not cached
  await withServer(
    (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('[' + ' '.repeat(1024 * 1024 + 64) + ']');
    },
    async endpoint => {
      await withTempDir('loc-oversize-', async directory => {
        const resolver = createLocationResolver({
          directory,
          endpoint,
          identification: 'SyntheticTest/1.0',
          minIntervalMs: 0,
        });
        await assert.rejects(resolver('London', 'GB'), /too large/i);
        const files = (await readdir(directory)).filter(f => f !== 'last-request.json');
        assert.deepEqual(files, []);
      });
    },
  );
});

test('cache keys include endpoint, trimmed query, and country; strips extra fields; caches empty; dedupes in-flight misses', async () => {
  await withTempDir('loc-cache-', async directory => {
    let calls = 0;
    const makeResolver = endpoint =>
      createLocationResolver({
        directory,
        endpoint,
        identification: 'SyntheticTest/1.0',
        minIntervalMs: 0,
        fetchFn: async url => {
          calls++;
          const parsed = new URL(String(url));
          const q = parsed.searchParams.get('q');
          const cc = parsed.searchParams.get('countrycodes');
          await new Promise(resolve => setTimeout(resolve, 30));
          if (q === 'nowhere') return new Response('[]', { status: 200 });
          return new Response(
            JSON.stringify([
              {
                display_name: `${q}-${cc}`,
                lat: '51.5',
                lon: '-0.1',
                address: { country_code: cc },
                extra_secret: 'must-not-be-persisted',
              },
            ]),
            { status: 200 },
          );
        },
      });

    const r1 = makeResolver('https://a.example.invalid/search');
    // Concurrent in-process misses for same trimmed query share 1 outbound call
    const [a, b] = await Promise.all([r1('  London  ', 'GB'), r1('London', 'GB')]);
    assert.deepEqual(a, b);
    assert.equal(calls, 1);

    // Fresh resolver instance reuses on-disk cache
    const r2 = makeResolver('https://a.example.invalid/search');
    const c = await r2('London', 'GB');
    assert.deepEqual(c, a);
    assert.equal(calls, 1);

    // Persisted cache entry strips extra fields
    const cacheFiles = (await readdir(directory)).filter(f => f.endsWith('.json') && f !== 'last-request.json');
    assert.equal(cacheFiles.length, 1);
    const persisted = await readFile(join(directory, cacheFiles[0]), 'utf8');
    assert.doesNotMatch(persisted, /extra_secret/);

    // Distinct endpoint or country misses cache
    await makeResolver('https://b.example.invalid/search')('London', 'GB');
    assert.equal(calls, 2);
    await r2('London', 'US');
    assert.equal(calls, 3);

    // Validated empty array is cached
    const empty1 = await r2('nowhere', 'GB');
    const empty2 = await makeResolver('https://a.example.invalid/search')('nowhere', 'GB');
    assert.deepEqual(empty1.candidates, []);
    assert.deepEqual(empty2.candidates, []);
    assert.equal(calls, 4);
  });
});

test('1-second timestamp spacing guard delays consecutive misses across instances while cache hits bypass it', async () => {
  await withTempDir('loc-spacing-', async directory => {
    const timestamps = [];
    const makeResolver = () =>
      createLocationResolver({
        directory,
        endpoint: 'https://example.invalid/search',
        identification: 'SyntheticTest/1.0',
        minIntervalMs: 150,
        fetchFn: async url => {
          timestamps.push(Date.now());
          const q = new URL(String(url)).searchParams.get('q');
          return new Response(
            JSON.stringify([{ display_name: q, lat: '51.5', lon: '-0.1', address: { country_code: 'gb' } }]),
            { status: 200 },
          );
        },
      });

    await makeResolver()('alpha', 'GB');
    // Fresh instance reads last-request.json and waits for minIntervalMs before second miss
    await makeResolver()('beta', 'GB');
    assert.equal(timestamps.length, 2);
    assert.ok(
      timestamps[1] - timestamps[0] >= 120,
      `expected spacing >= 120ms, got ${timestamps[1] - timestamps[0]}ms`,
    );

    // Cache hit does not wait for minIntervalMs
    const hitStart = Date.now();
    await makeResolver()('alpha', 'GB');
    assert.ok(Date.now() - hitStart < 80, 'cache hit should not sleep');
    assert.equal(timestamps.length, 2);
  });
});

const SAMPLE_POLYGON = {
  type: 'Polygon',
  coordinates: [[[-0.2, 51.4], [0.0, 51.4], [0.0, 51.6], [-0.2, 51.6], [-0.2, 51.4]]],
};

const SAMPLE_MULTIPOLYGON = {
  type: 'MultiPolygon',
  coordinates: [
    [[[-0.2, 51.4], [-0.1, 51.4], [-0.1, 51.5], [-0.2, 51.5], [-0.2, 51.4]]],
    [[[0.0, 51.5], [0.1, 51.5], [0.1, 51.6], [0.0, 51.6], [0.0, 51.5]]],
  ],
};

function makeOversizedPolygon(vertices = 2005) {
  const ring = [];
  for (let i = 0; i < vertices; i++) {
    const angle = (2 * Math.PI * i) / vertices;
    ring.push([-0.1 + 0.05 * Math.cos(angle), 51.5 + 0.05 * Math.sin(angle)]);
  }
  ring.push(ring[0]);
  return { type: 'Polygon', coordinates: [ring] };
}

test('nominatim resolver requests polygon_geojson=1 and polygon_threshold=0.001 by default', async () => {
  let seenUrl;
  const resolver = createNominatimResolver({
    endpoint: 'https://example.invalid/search',
    identification: 'SyntheticTest/1.0',
    fetchFn: async url => {
      seenUrl = new URL(String(url));
      return new Response('[]', { status: 200 });
    },
  });
  await resolver('London', 'GB');
  assert.equal(seenUrl.searchParams.get('polygon_geojson'), '1');
  assert.equal(seenUrl.searchParams.get('polygon_threshold'), '0.001');
});

test('nominatim resolver omits polygon params when includeBoundary is false', async () => {
  let seenUrl;
  const resolver = createNominatimResolver({
    endpoint: 'https://example.invalid/search',
    identification: 'SyntheticTest/1.0',
    includeBoundary: false,
    fetchFn: async url => {
      seenUrl = new URL(String(url));
      return new Response(
        JSON.stringify([
          {
            display_name: 'London, UK',
            lat: '51.5074',
            lon: '-0.1278',
            address: { country_code: 'gb' },
            geojson: SAMPLE_POLYGON,
          },
        ]),
        { status: 200 },
      );
    },
  });
  const res = await resolver('London', 'GB');
  assert.equal(seenUrl.searchParams.has('polygon_geojson'), false);
  assert.equal(seenUrl.searchParams.has('polygon_threshold'), false);
  assert.equal('boundary' in res.candidates[0], false);
  assert.equal('boundaryError' in res.candidates[0], false);
});

test('nominatim resolver forwards custom polygonThreshold', async () => {
  let seenUrl;
  const resolver = createNominatimResolver({
    endpoint: 'https://example.invalid/search',
    identification: 'SyntheticTest/1.0',
    polygonThreshold: 0.005,
    fetchFn: async url => {
      seenUrl = new URL(String(url));
      return new Response('[]', { status: 200 });
    },
  });
  await resolver('London', 'GB');
  assert.equal(seenUrl.searchParams.get('polygon_geojson'), '1');
  assert.equal(seenUrl.searchParams.get('polygon_threshold'), '0.005');
});

test('resolver creation synchronously rejects invalid polygonThreshold and includeBoundary=false with polygonThreshold', async () => {
  for (const badThreshold of [0, -0.001, 1.01, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    assert.throws(
      () =>
        createNominatimResolver({
          endpoint: 'https://example.invalid/search',
          identification: 'SyntheticTest/1.0',
          polygonThreshold: badThreshold,
        }),
      /polygonThreshold/i,
      `expected createNominatimResolver to reject polygonThreshold=${String(badThreshold)}`,
    );
    assert.throws(
      () =>
        createLocationResolver({
          directory: '/tmp/unused',
          endpoint: 'https://example.invalid/search',
          identification: 'SyntheticTest/1.0',
          polygonThreshold: badThreshold,
        }),
      /polygonThreshold/i,
      `expected createLocationResolver to reject polygonThreshold=${String(badThreshold)}`,
    );
  }
  assert.throws(
    () =>
      createNominatimResolver({
        endpoint: 'https://example.invalid/search',
        identification: 'SyntheticTest/1.0',
        includeBoundary: false,
        polygonThreshold: 0.005,
      }),
    /includeBoundary|polygonThreshold/i,
  );
  assert.throws(
    () =>
      createLocationResolver({
        directory: '/tmp/unused',
        endpoint: 'https://example.invalid/search',
        identification: 'SyntheticTest/1.0',
        includeBoundary: false,
        polygonThreshold: 0.005,
      }),
    /includeBoundary|polygonThreshold/i,
  );

  // Positive control: boundary upper edge polygonThreshold=1 is accepted
  let seenUrl;
  const okResolver = createNominatimResolver({
    endpoint: 'https://example.invalid/search',
    identification: 'SyntheticTest/1.0',
    polygonThreshold: 1,
    fetchFn: async url => {
      seenUrl = new URL(String(url));
      return new Response('[]', { status: 200 });
    },
  });
  await okResolver('London', 'GB');
  assert.equal(seenUrl.searchParams.get('polygon_threshold'), '1');
});

test('nominatim resolver validates Polygon and MultiPolygon geojson and parses numeric boundingbox', async () => {
  const resolver = createNominatimResolver({
    endpoint: 'https://example.invalid/search',
    identification: 'SyntheticTest/1.0',
    fetchFn: async () =>
      new Response(
        JSON.stringify([
          {
            display_name: 'London, UK',
            lat: '51.5',
            lon: '-0.1',
            address: { country_code: 'gb' },
            boundingbox: ['51.4', '51.6', '-0.2', '0.0'],
            geojson: SAMPLE_POLYGON,
          },
          {
            display_name: 'Greater London, UK',
            lat: '51.55',
            lon: '-0.05',
            address: { country_code: 'gb' },
            boundingbox: [51.4, 51.6, -0.2, 0.1],
            geojson: SAMPLE_MULTIPOLYGON,
          },
        ]),
        { status: 200 },
      ),
  });
  const result = await resolver('London', 'GB');
  assert.deepEqual(result.candidates[0], {
    label: 'London, UK',
    country: 'GB',
    latitude: 51.5,
    longitude: -0.1,
    boundingbox: [51.4, 51.6, -0.2, 0.0],
    boundary: SAMPLE_POLYGON,
  });
  assert.equal('boundaryError' in result.candidates[0], false);
  assert.deepEqual(result.candidates[1], {
    label: 'Greater London, UK',
    country: 'GB',
    latitude: 51.55,
    longitude: -0.05,
    boundingbox: [51.4, 51.6, -0.2, 0.1],
    boundary: SAMPLE_MULTIPOLYGON,
  });
  assert.equal('boundaryError' in result.candidates[1], false);
});

test('nominatim resolver attaches per-candidate boundaryError on invalid/over-cap polygon without failing valid sibling', async () => {
  const resolver = createNominatimResolver({
    endpoint: 'https://example.invalid/search',
    identification: 'SyntheticTest/1.0',
    fetchFn: async () =>
      new Response(
        JSON.stringify([
          {
            display_name: 'Oversized Region, GB',
            lat: '51.5',
            lon: '-0.1',
            address: { country_code: 'gb' },
            boundingbox: ['51.4', '51.6', '-0.2', '0.0'],
            geojson: makeOversizedPolygon(2005),
          },
          {
            display_name: 'Valid City, GB',
            lat: '51.5',
            lon: '-0.1',
            address: { country_code: 'gb' },
            boundingbox: ['51.4', '51.6', '-0.2', '0.0'],
            geojson: SAMPLE_POLYGON,
          },
        ]),
        { status: 200 },
      ),
  });
  const result = await resolver('London', 'GB');
  assert.equal(result.candidates.length, 2);
  assert.equal('boundary' in result.candidates[0], false);
  assert.equal(typeof result.candidates[0].boundaryError, 'string');
  assert.match(result.candidates[0].boundaryError, /--polygon-threshold/i);
  assert.match(result.candidates[0].boundaryError, /--bbox/i);
  assert.deepEqual(result.candidates[0].boundingbox, [51.4, 51.6, -0.2, 0.0]);
  assert.deepEqual(result.candidates[1].boundary, SAMPLE_POLYGON);
  assert.equal('boundaryError' in result.candidates[1], false);
});

test('nominatim resolver omits boundary and boundaryError for Point/LineString/absent geojson and omits invalid boundingbox', async () => {
  const resolver = createNominatimResolver({
    endpoint: 'https://example.invalid/search',
    identification: 'SyntheticTest/1.0',
    fetchFn: async () =>
      new Response(
        JSON.stringify([
          {
            display_name: 'Point Place, GB',
            lat: '51.5',
            lon: '-0.1',
            address: { country_code: 'gb' },
            boundingbox: ['51.4', '51.6', '-0.2', '0.0'],
            geojson: { type: 'Point', coordinates: [-0.1, 51.5] },
          },
          {
            display_name: 'Line Road, GB',
            lat: '51.5',
            lon: '-0.1',
            address: { country_code: 'gb' },
            boundingbox: ['51.6', '51.4', '-0.2', '0.0'], // inverted south >= north
            geojson: { type: 'LineString', coordinates: [[-0.2, 51.5], [0.0, 51.5]] },
          },
          {
            display_name: 'No Geojson, GB',
            lat: '51.5',
            lon: '-0.1',
            address: { country_code: 'gb' },
            boundingbox: ['-90', '90', '-180', '180'], // strict bounds violation
          },
        ]),
        { status: 200 },
      ),
  });
  const result = await resolver('London', 'GB');
  assert.deepEqual(result.candidates[0], {
    label: 'Point Place, GB',
    country: 'GB',
    latitude: 51.5,
    longitude: -0.1,
    boundingbox: [51.4, 51.6, -0.2, 0.0],
  });
  assert.deepEqual(result.candidates[1], {
    label: 'Line Road, GB',
    country: 'GB',
    latitude: 51.5,
    longitude: -0.1,
  });
  assert.deepEqual(result.candidates[2], {
    label: 'No Geojson, GB',
    country: 'GB',
    latitude: 51.5,
    longitude: -0.1,
  });
});

test('1 MiB cap with includeBoundary throws LocationBoundaryError propagated verbatim by lookupLocation', async () => {
  await withServer(
    (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('[' + ' '.repeat(1024 * 1024 + 64) + ']');
    },
    async endpoint => {
      const resolver = createNominatimResolver({
        endpoint,
        identification: 'SyntheticTest/1.0',
      });
      await assert.rejects(
        lookupLocation('London', 'GB', resolver),
        err =>
          err instanceof LocationBoundaryError &&
          /too large/i.test(err.message) &&
          /--polygon-threshold|--no-boundary/i.test(err.message),
      );
    },
  );
});

test('cache key versioning isolates coordinate-only cache from boundary cache and distinct thresholds', async () => {
  await withTempDir('loc-cache-ver-', async directory => {
    const endpoint = 'https://a.example.invalid/search';
    let calls = 0;
    const fetchFn = async url => {
      calls++;
      const parsed = new URL(String(url));
      const hasPoly = parsed.searchParams.get('polygon_geojson') === '1';
      return new Response(
        JSON.stringify([
          {
            display_name: 'London, UK',
            lat: '51.5',
            lon: '-0.1',
            address: { country_code: 'gb' },
            ...(hasPoly ? { geojson: SAMPLE_POLYGON } : {}),
          },
        ]),
        { status: 200 },
      );
    };

    const coordOnly = createLocationResolver({
      directory,
      endpoint,
      identification: 'SyntheticTest/1.0',
      includeBoundary: false,
      minIntervalMs: 0,
      fetchFn,
    });
    const rCoord = await coordOnly('London', 'GB');
    assert.equal('boundary' in rCoord.candidates[0], false);
    assert.equal(calls, 1);

    // Coordinate-only key must match legacy [endpoint, query, country]
    const legacyKey = createHash('sha256')
      .update(JSON.stringify([endpoint, 'London', 'GB']))
      .digest('hex');
    const filesAfterCoord = (await readdir(directory)).filter(f => f !== 'last-request.json');
    assert.deepEqual(filesAfterCoord, [`${legacyKey}.json`]);

    // Default boundary resolver must NOT hit the coordinate-only cache file
    const withBoundary = createLocationResolver({
      directory,
      endpoint,
      identification: 'SyntheticTest/1.0',
      minIntervalMs: 0,
      fetchFn,
    });
    const rBound = await withBoundary('London', 'GB');
    assert.deepEqual(rBound.candidates[0].boundary, SAMPLE_POLYGON);
    assert.equal(calls, 2);

    // Distinct polygonThreshold uses distinct cache key
    const customThreshold = createLocationResolver({
      directory,
      endpoint,
      identification: 'SyntheticTest/1.0',
      polygonThreshold: 0.005,
      minIntervalMs: 0,
      fetchFn,
    });
    await customThreshold('London', 'GB');
    assert.equal(calls, 3);
  });
});

test('persisted cache strips untrusted extra fields while preserving validated boundingbox, boundary, and boundaryError', async () => {
  await withTempDir('loc-cache-sanitize-', async directory => {
    let calls = 0;
    const makeResolver = () =>
      createLocationResolver({
        directory,
        endpoint: 'https://a.example.invalid/search',
        identification: 'SyntheticTest/1.0',
        minIntervalMs: 0,
        fetchFn: async () => {
          calls++;
          return new Response(
            JSON.stringify([
              {
                display_name: 'Valid City, GB',
                lat: '51.5',
                lon: '-0.1',
                address: { country_code: 'gb' },
                boundingbox: ['51.4', '51.6', '-0.2', '0.0'],
                geojson: SAMPLE_POLYGON,
                extra_secret: 'must-not-leak',
              },
              {
                display_name: 'Oversized Region, GB',
                lat: '51.5',
                lon: '-0.1',
                address: { country_code: 'gb' },
                boundingbox: ['51.4', '51.6', '-0.2', '0.0'],
                geojson: makeOversizedPolygon(2005),
                extra_secret: 'must-not-leak-2',
              },
            ]),
            { status: 200 },
          );
        },
      });

    const first = await makeResolver()('London', 'GB');
    const cached = await makeResolver()('London', 'GB');
    assert.equal(calls, 1);
    assert.deepEqual(cached, first);
    assert.deepEqual(cached.candidates[0].boundary, SAMPLE_POLYGON);
    assert.deepEqual(cached.candidates[0].boundingbox, [51.4, 51.6, -0.2, 0.0]);
    assert.equal(typeof cached.candidates[1].boundaryError, 'string');
    assert.equal('boundary' in cached.candidates[1], false);

    const cacheFiles = (await readdir(directory)).filter(f => f.endsWith('.json') && f !== 'last-request.json');
    assert.equal(cacheFiles.length, 1);
    const persisted = await readFile(join(directory, cacheFiles[0]), 'utf8');
    assert.doesNotMatch(persisted, /extra_secret/);
    assert.match(persisted, /"boundary"/);
    assert.match(persisted, /"boundaryError"/);
    assert.match(persisted, /"boundingbox"/);
  });
});

test('resolveStartLocation propagates boundary, boundingbox, and boundaryError when present and omits when absent', async () => {
  const resolverSingle = async () => ({
    attribution: '© OpenStreetMap contributors',
    candidates: [
      {
        label: 'London, UK',
        country: 'GB',
        latitude: 51.5,
        longitude: -0.1,
        boundingbox: [51.4, 51.6, -0.2, 0.0],
        boundary: SAMPLE_POLYGON,
      },
    ],
  });
  const single = await resolveStartLocation({
    text: 'London',
    country: 'GB',
    resolver: resolverSingle,
    interactive: false,
  });
  assert.deepEqual(single, {
    text: 'London',
    label: 'London, UK',
    country: 'GB',
    latitude: 51.5,
    longitude: -0.1,
    attribution: '© OpenStreetMap contributors',
    boundingbox: [51.4, 51.6, -0.2, 0.0],
    boundary: SAMPLE_POLYGON,
  });
  assert.equal('boundaryError' in single, false);

  const resolverMulti = async () => ({
    attribution: '© OpenStreetMap contributors',
    candidates: [
      {
        label: 'Oversized, UK',
        country: 'GB',
        latitude: 51.5,
        longitude: -0.1,
        boundaryError: 'Candidate boundary rejected: too many vertices',
      },
      {
        label: 'Plain, UK',
        country: 'GB',
        latitude: 51.6,
        longitude: -0.2,
      },
    ],
  });
  const pickedError = await resolveStartLocation({
    text: 'London',
    country: 'GB',
    resolver: resolverMulti,
    selectNumber: 1,
    interactive: false,
  });
  assert.equal(pickedError.boundaryError, 'Candidate boundary rejected: too many vertices');
  assert.equal('boundary' in pickedError, false);
  assert.equal('boundingbox' in pickedError, false);

  const pickedPlain = await resolveStartLocation({
    text: 'London',
    country: 'GB',
    resolver: resolverMulti,
    selectNumber: 2,
    interactive: false,
  });
  assert.equal('boundary' in pickedPlain, false);
  assert.equal('boundingbox' in pickedPlain, false);
  assert.equal('boundaryError' in pickedPlain, false);
});

test('interactive display compaction omits raw boundary coordinates in resolveLocation and resolveStartLocation', async () => {
  const candidates = [
    {
      label: 'London, UK',
      country: 'GB',
      latitude: 51.5,
      longitude: -0.1,
      boundingbox: [51.4, 51.6, -0.2, 0.0],
      boundary: SAMPLE_POLYGON,
    },
    {
      label: 'Oversized, UK',
      country: 'GB',
      latitude: 51.6,
      longitude: -0.2,
      boundaryError: 'Candidate boundary rejected: retry with larger --polygon-threshold',
    },
  ];
  const resolver = async () => ({ attribution: '© OpenStreetMap contributors', candidates });

  let seenResolveDisplay = '';
  await resolveLocation('London', 'GB', resolver, async display => {
    seenResolveDisplay = display;
    return 0;
  });
  const parsedResolve = JSON.parse(seenResolveDisplay);
  assert.equal(parsedResolve.candidates[0].hasBoundary, true);
  assert.equal('boundary' in parsedResolve.candidates[0], false);
  assert.deepEqual(parsedResolve.candidates[0].boundingbox, [51.4, 51.6, -0.2, 0.0]);
  assert.equal(parsedResolve.candidates[1].boundaryError, candidates[1].boundaryError);
  assert.equal('hasBoundary' in parsedResolve.candidates[1], false);
  assert.doesNotMatch(seenResolveDisplay, /"coordinates"/);

  let seenStartDisplay = '';
  const resolved = await resolveStartLocation({
    text: 'London',
    country: 'GB',
    resolver,
    interactive: true,
    select: async display => {
      seenStartDisplay = display;
      return 0;
    },
  });
  const parsedStart = JSON.parse(seenStartDisplay);
  assert.equal(parsedStart.candidates[0].hasBoundary, true);
  assert.equal('boundary' in parsedStart.candidates[0], false);
  assert.doesNotMatch(seenStartDisplay, /"coordinates"/);
  assert.deepEqual(resolved.boundary, SAMPLE_POLYGON);
});

test('lookupLocation validates synthetic fixture boundary and boundingbox and fails closed on invalid boundary', async () => {
  const valid = await lookupLocation('London', 'GB', async () => ({
    attribution: 'Synthetic source',
    candidates: [
      {
        label: 'London, UK',
        country: 'GB',
        latitude: 51.5,
        longitude: -0.1,
        boundingbox: [51.4, 51.6, -0.2, 0.0],
        boundary: SAMPLE_POLYGON,
      },
    ],
  }));
  assert.deepEqual(valid.candidates[0].boundary, SAMPLE_POLYGON);
  assert.deepEqual(valid.candidates[0].boundingbox, [51.4, 51.6, -0.2, 0.0]);

  await assert.rejects(
    lookupLocation('London', 'GB', async () => ({
      attribution: 'Synthetic source',
      candidates: [
        {
          label: 'Broken, UK',
          country: 'GB',
          latitude: 51.5,
          longitude: -0.1,
          boundary: { type: 'Polygon', coordinates: [[[-0.2, 51.4], [0.0, 51.4], [0.0, 51.6]]] }, // unclosed & < 4 positions
        },
      ],
    })),
    PolygonValidationError,
  );
});
