import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCli } from '../dist/cli.js';
import { MAX_POLYGON_FILE_BYTES } from '../dist/polygon.js';
import { DurableState } from '../dist/durable-state.js';
import { createTraversal } from '../dist/traversal.js';
import { cancelCheckpoint, exportResults, resume, start, status } from '../dist/operator.js';

const DATASET = 'gd_m8ebnr0q2qlklc02fz';
const ATTR = 'Synthetic OSM attribution';
const NETWORK_AND_READ_GUARDS = '--import ./test/helpers/provider-fetch-preload.mjs --import ./test/helpers/credential-read-preload.mjs';

// Simple square around (51.5074, -0.1278)
const squarePolygon = {
  type: 'Polygon',
  coordinates: [[
    [-0.15, 51.49],
    [-0.10, 51.49],
    [-0.10, 51.52],
    [-0.15, 51.52],
    [-0.15, 51.49],
  ]],
};

const squareMultiPolygon = {
  type: 'MultiPolygon',
  coordinates: [
    squarePolygon.coordinates,
    [[
      [-0.25, 51.49],
      [-0.20, 51.49],
      [-0.20, 51.52],
      [-0.25, 51.52],
      [-0.25, 51.49],
    ]],
  ],
};

// Concave U-shaped polygon:
// Bbox is lat [51.0, 51.3], lon [-0.3, 0.0] -> bbox center is (51.15, -0.15), which is in the hollow notch (OUTSIDE)!
// Left arm covers lon [-0.30, -0.22], lat [51.00, 51.30] -> point (51.20, -0.26) is INSIDE!
const concaveUShape = {
  type: 'Polygon',
  coordinates: [[
    [-0.30, 51.00],
    [0.00, 51.00],
    [0.00, 51.30],
    [-0.08, 51.30],
    [-0.08, 51.08],
    [-0.22, 51.08],
    [-0.22, 51.30],
    [-0.30, 51.30],
    [-0.30, 51.00],
  ]],
};

const candWithBoundary = {
  label: 'Synthetic Borough, London',
  country: 'GB',
  latitude: 51.5074,
  longitude: -0.1278,
  boundingbox: [51.49, 51.52, -0.15, -0.10],
  boundary: squarePolygon,
};

const candWithBoundaryError = {
  label: 'Oversize Region, UK',
  country: 'GB',
  latitude: 51.5074,
  longitude: -0.1278,
  boundingbox: [51.49, 51.52, -0.15, -0.10],
  boundaryError: 'Candidate boundary rejected: Polygon exceeds maximum vertex limit (2000). Retry with a larger --polygon-threshold (e.g. 0.005) or specify an explicit --bbox.',
};

const candWithoutBoundary = {
  label: 'Point Village, UK',
  country: 'GB',
  latitude: 51.5074,
  longitude: -0.1278,
  boundingbox: [51.49, 51.52, -0.15, -0.10],
};

const candWithoutBoundaryOrBbox = {
  label: 'Bare Point, UK',
  country: 'GB',
  latitude: 51.5074,
  longitude: -0.1278,
};

const stubLibrary = (overrides = {}) => ({
  start: async options => ({ command: 'start', options }),
  resume: async options => ({ command: 'resume', options }),
  cancelCheckpoint: options => ({ command: 'cancel', checkpoint: options.checkpoint }),
  status: options => ({ command: 'status', checkpoint: options.checkpoint }),
  exportResults: options => ({ command: 'export', options }),
  ...overrides,
});

const realLibrary = { start, resume, cancelCheckpoint, status, exportResults };

function invokeCli(args, library = stubLibrary(), location = undefined) {
  const output = { stdout: '', stderr: '' };
  return runCli(
    args,
    library,
    { stdout: text => { output.stdout += text; }, stderr: text => { output.stderr += text; } },
    location,
  ).then(code => ({ ...output, code }));
}

function guardedSpawn(dir, command, args, { key = 'synthetic-key', allowLoopback = false } = {}) {
  const reads = join(dir, 'credential-reads');
  const calls = join(dir, 'network-calls');
  rmSync(reads, { force: true });
  rmSync(calls, { force: true });
  const env = {
    ...process.env,
    SYNTHETIC_CREDENTIAL_READS: reads,
    SYNTHETIC_CALLS: calls,
    NODE_OPTIONS: NETWORK_AND_READ_GUARDS,
    ...(allowLoopback ? { SYNTHETIC_ALLOW_LOOPBACK_LOCATION: '1' } : {}),
  };
  delete env.BRIGHT_DATA_API_KEY;
  if (key) env.BRIGHT_DATA_API_KEY = key;
  const result = spawnSync(command, args, { encoding: 'utf8', timeout: 15000, env });
  return Object.assign(result, {
    credentialRead: existsSync(reads),
    networkCalled: existsSync(calls),
  });
}

function guardedSpawnAsync(dir, command, args, { key = 'synthetic-key', allowLoopback = false } = {}) {
  const reads = join(dir, 'credential-reads');
  const calls = join(dir, 'network-calls');
  rmSync(reads, { force: true });
  rmSync(calls, { force: true });
  const env = {
    ...process.env,
    SYNTHETIC_CREDENTIAL_READS: reads,
    SYNTHETIC_CALLS: calls,
    NODE_OPTIONS: NETWORK_AND_READ_GUARDS,
    ...(allowLoopback ? { SYNTHETIC_ALLOW_LOOPBACK_LOCATION: '1' } : {}),
  };
  delete env.BRIGHT_DATA_API_KEY;
  if (key) env.BRIGHT_DATA_API_KEY = key;
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += String(chunk); });
    child.stderr.on('data', chunk => { stderr += String(chunk); });
    child.on('error', reject);
    child.on('close', statusCode => {
      resolve({
        status: statusCode,
        stdout,
        stderr,
        credentialRead: existsSync(reads),
        networkCalled: existsSync(calls),
      });
    });
  });
}

async function createLoopbackNominatim(items) {
  const requests = [];
  const server = createServer((req, res) => {
    requests.push(req.url);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(items));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    requests,
    endpoint: `http://127.0.0.1:${server.address().port}/search`,
    close: () => new Promise(resolve => server.close(resolve)),
  };
}

function providerStartBase(checkpoint, extra = []) {
  return [
    'start', '--provider', 'bright-data',
    '--checkpoint', checkpoint,
    '--account', 'synthetic',
    '--dataset', DATASET,
    '--zoom', '15',
    '--limit-per-input', '20',
    '--keyword', 'pizza',
    '--country', 'GB',
    '--spacing-m', '500',
    '--cells', '2',
    '--submissions', '2',
    '--active-ms', '5000',
    ...extra,
  ];
}

// --- 1. location CLI ---

test('location --json and --select emit boundary, boundingbox, and boundaryError when present and omit when absent', async () => {
  const resolver = async () => ({
    candidates: [candWithBoundary, candWithBoundaryError, candWithoutBoundaryOrBbox],
    attribution: ATTR,
  });
  const loc = { resolver, select: async () => 0 };

  const jsonRes = await invokeCli(['location', '--text', 'London', '--country', 'GB', '--json'], stubLibrary(), loc);
  assert.equal(jsonRes.code, 0, jsonRes.stderr);
  const parsed = JSON.parse(jsonRes.stdout);
  assert.equal(parsed.candidates.length, 3);
  assert.deepEqual(parsed.candidates[0].boundary, squarePolygon);
  assert.deepEqual(parsed.candidates[0].boundingbox, [51.49, 51.52, -0.15, -0.10]);
  assert.equal('boundaryError' in parsed.candidates[0], false);
  assert.equal('boundary' in parsed.candidates[1], false);
  assert.equal(parsed.candidates[1].boundaryError, candWithBoundaryError.boundaryError);
  assert.equal('boundary' in parsed.candidates[2], false);
  assert.equal('boundingbox' in parsed.candidates[2], false);
  assert.equal('boundaryError' in parsed.candidates[2], false);

  const sel1 = await invokeCli(['location', '--text', 'London', '--country', 'GB', '--select', '1'], stubLibrary(), loc);
  assert.equal(sel1.code, 0, sel1.stderr);
  const s1 = JSON.parse(sel1.stdout);
  assert.deepEqual(s1.boundary, squarePolygon);
  assert.deepEqual(s1.boundingbox, [51.49, 51.52, -0.15, -0.10]);
  assert.equal('boundaryError' in s1, false);

  const sel2 = await invokeCli(['location', '--text', 'London', '--country', 'GB', '--select', '2'], stubLibrary(), loc);
  assert.equal(sel2.code, 0, sel2.stderr);
  const s2 = JSON.parse(sel2.stdout);
  assert.equal('boundary' in s2, false);
  assert.equal(s2.boundaryError, candWithBoundaryError.boundaryError);

  const sel3 = await invokeCli(['location', '--text', 'London', '--country', 'GB', '--select', '3'], stubLibrary(), loc);
  assert.equal(sel3.code, 0, sel3.stderr);
  const s3 = JSON.parse(sel3.stdout);
  assert.equal('boundary' in s3, false);
  assert.equal('boundingbox' in s3, false);
  assert.equal('boundaryError' in s3, false);
});

test('location --fixture with --no-boundary strips boundary and boundaryError and validates --polygon-threshold', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loc-boundary-'));
  try {
    const fixturePath = join(dir, 'loc.json');
    writeFileSync(fixturePath, JSON.stringify({
      candidates: [candWithBoundary, candWithBoundaryError],
      attribution: ATTR,
    }));

    const stripped = await invokeCli(['location', '--text', 'London', '--country', 'GB', '--fixture', fixturePath, '--no-boundary', '--json']);
    assert.equal(stripped.code, 0, stripped.stderr);
    const parsed = JSON.parse(stripped.stdout);
    assert.equal('boundary' in parsed.candidates[0], false);
    assert.deepEqual(parsed.candidates[0].boundingbox, [51.49, 51.52, -0.15, -0.10]);
    assert.equal('boundaryError' in parsed.candidates[1], false);

    // Valid --polygon-threshold accepted with --fixture (no network effect)
    const withThreshold = await invokeCli(['location', '--text', 'London', '--country', 'GB', '--fixture', fixturePath, '--polygon-threshold', '0.005', '--json']);
    assert.equal(withThreshold.code, 0, withThreshold.stderr);
    assert.deepEqual(JSON.parse(withThreshold.stdout).candidates[0].boundary, squarePolygon);

    // Reject --polygon-threshold with --no-boundary
    const conflict = await invokeCli(['location', '--text', 'London', '--country', 'GB', '--fixture', fixturePath, '--no-boundary', '--polygon-threshold', '0.005', '--json']);
    assert.equal(conflict.code, 1);
    assert.match(conflict.stderr, /--polygon-threshold|--no-boundary/i);

    // Reject invalid thresholds
    for (const bad of ['0', '-0.01', '1.5', 'abc']) {
      const invalid = await invokeCli(['location', '--text', 'London', '--country', 'GB', '--fixture', fixturePath, '--polygon-threshold', bad, '--json']);
      assert.equal(invalid.code, 1, bad);
      assert.match(invalid.stderr, /polygon-threshold/i);
    }

    // Reject duplicate --no-boundary or stray value
    const dup = await invokeCli(['location', '--text', 'London', '--country', 'GB', '--fixture', fixturePath, '--no-boundary', '--no-boundary', '--json']);
    assert.equal(dup.code, 1);
    const stray = await invokeCli(['location', '--text', 'London', '--country', 'GB', '--fixture', fixturePath, '--no-boundary', 'true', '--json']);
    assert.equal(stray.code, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('location live loopback passes polygon_geojson/polygon_threshold by default, honors --polygon-threshold and --no-boundary', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loc-live-boundary-'));
  const live = await createLoopbackNominatim([{
    display_name: 'Synthetic Borough, London',
    lat: '51.5074',
    lon: '-0.1278',
    boundingbox: ['51.49', '51.52', '-0.15', '-0.10'],
    geojson: squarePolygon,
    address: { country_code: 'gb' },
  }]);
  try {
    const cacheDir = join(dir, 'cache');
    const base = [
      'dist/cli.js', 'location', '--text', 'London', '--country', 'GB',
      '--endpoint', live.endpoint, '--cache', cacheDir, '--user-agent', 'SyntheticTest/1.0', '--json',
    ];

    const defRes = await guardedSpawnAsync(dir, process.execPath, base, { allowLoopback: true });
    assert.equal(defRes.status, 0, defRes.stderr);
    assert.deepEqual(JSON.parse(defRes.stdout).candidates[0].boundary, squarePolygon);
    assert.match(live.requests[0], /polygon_geojson=1/);
    assert.match(live.requests[0], /polygon_threshold=0\.001/);

    const threshRes = await guardedSpawnAsync(dir, process.execPath, [...base, '--polygon-threshold', '0.005'], { allowLoopback: true });
    assert.equal(threshRes.status, 0, threshRes.stderr);
    assert.match(live.requests[1], /polygon_geojson=1/);
    assert.match(live.requests[1], /polygon_threshold=0\.005/);

    const noBoundRes = await guardedSpawnAsync(dir, process.execPath, [...base, '--no-boundary'], { allowLoopback: true });
    assert.equal(noBoundRes.status, 0, noBoundRes.stderr);
    assert.equal('boundary' in JSON.parse(noBoundRes.stdout).candidates[0], false);
    assert.doesNotMatch(live.requests[2], /polygon_geojson/);
    assert.doesNotMatch(live.requests[2], /polygon_threshold/);
  } finally {
    await live.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- 2. start CLI auto-boundary with --location ---

test('offline start --location with no explicit area flag uses resolved boundary and keeps preflight resolvedLocation compact', async () => {
  let routed;
  const library = stubLibrary({
    start: async options => {
      routed = options;
      options.onPreflight({ geometry: options.geometry, limits: options.limits });
      return { kind: 'completed' };
    },
  });
  const res = await invokeCli(
    ['start', '--checkpoint', 'cp.db', '--fixture', 'f.json', '--location', 'London', '--country', 'GB', '--spacing-m', '500', '--cells', '2', '--submissions', '2', '--active-ms', '5000'],
    library,
    { resolver: async () => ({ candidates: [candWithBoundary], attribution: ATTR }), select: async () => 0 },
  );
  assert.equal(res.code, 0, res.stderr);
  assert.deepEqual(routed.geometry.area, { type: 'polygon', polygon: squarePolygon });
  assert.deepEqual(routed.geometry.seed, { latitude: 51.5074, longitude: -0.1278 });
  const preflight = JSON.parse(res.stderr);
  assert.deepEqual(preflight.resolvedLocation, {
    text: 'London',
    label: candWithBoundary.label,
    country: 'GB',
    latitude: 51.5074,
    longitude: -0.1278,
    attribution: ATTR,
  });
  assert.equal('boundary' in preflight.resolvedLocation, false);
  assert.equal('boundingbox' in preflight.resolvedLocation, false);
});

test('provider start --location --preview with no explicit area flag uses resolved boundary, emits areaSummary, and keeps resolvedLocation compact', async () => {
  const res = await invokeCli(
    [...providerStartBase('cp.db', ['--location', 'London', '--preview'])],
    stubLibrary(),
    { resolver: async () => ({ candidates: [candWithBoundary], attribution: ATTR }), select: async () => 0 },
  );
  assert.equal(res.code, 0, res.stderr);
  const shown = JSON.parse(res.stdout);
  assert.equal(shown.kind, 'preview');
  assert.deepEqual(shown.invocation.geometry.area, { type: 'polygon', polygon: squarePolygon });
  assert.ok(shown.areaSummary);
  assert.ok(shown.areaSummary.areaKm2 > 0);
  assert.equal(shown.areaSummary.ringCount, 1);
  assert.equal(shown.areaSummary.vertexCount, 4);
  assert.deepEqual(shown.resolvedLocation, {
    text: 'London',
    label: candWithBoundary.label,
    country: 'GB',
    latitude: 51.5074,
    longitude: -0.1278,
    attribution: ATTR,
  });
  assert.equal('boundary' in shown.resolvedLocation, false);
});

test('auto-boundary start --location fails closed on boundaryError or missing boundary (with and without boundingbox) across offline and provider modes', async () => {
  // boundaryError
  for (const args of [
    ['start', '--checkpoint', 'cp.db', '--fixture', 'f.json', '--location', 'Region', '--country', 'GB', '--spacing-m', '500', '--cells', '2', '--submissions', '2', '--active-ms', '5000'],
    providerStartBase('cp.db', ['--location', 'Region', '--preview']),
  ]) {
    const res = await invokeCli(args, stubLibrary(), {
      resolver: async () => ({ candidates: [candWithBoundaryError], attribution: ATTR }),
      select: async () => 0,
    });
    assert.equal(res.code, 1, JSON.stringify(args));
    assert.equal(res.stdout, '');
    assert.match(res.stderr, /Polygon exceeds maximum vertex limit/);
    assert.match(res.stderr, /--polygon-threshold/);
  }

  // Missing boundary WITH boundingbox
  for (const args of [
    ['start', '--checkpoint', 'cp.db', '--fixture', 'f.json', '--location', 'Village', '--country', 'GB', '--spacing-m', '500', '--cells', '2', '--submissions', '2', '--active-ms', '5000'],
    providerStartBase('cp.db', ['--location', 'Village', '--preview']),
  ]) {
    const res = await invokeCli(args, stubLibrary(), {
      resolver: async () => ({ candidates: [candWithoutBoundary], attribution: ATTR }),
      select: async () => 0,
    });
    assert.equal(res.code, 1, JSON.stringify(args));
    assert.equal(res.stdout, '');
    assert.match(res.stderr, /51\.5074/);
    assert.match(res.stderr, /-0\.1278/);
    assert.match(res.stderr, /51\.49,51\.52,-0\.15,-0\.1/);
    assert.match(res.stderr, /--bbox|--radius-m/);
  }

  // Missing boundary WITHOUT boundingbox
  for (const args of [
    ['start', '--checkpoint', 'cp.db', '--fixture', 'f.json', '--location', 'Bare', '--country', 'GB', '--spacing-m', '500', '--cells', '2', '--submissions', '2', '--active-ms', '5000'],
    providerStartBase('cp.db', ['--location', 'Bare', '--preview']),
  ]) {
    const res = await invokeCli(args, stubLibrary(), {
      resolver: async () => ({ candidates: [candWithoutBoundaryOrBbox], attribution: ATTR }),
      select: async () => 0,
    });
    assert.equal(res.code, 1, JSON.stringify(args));
    assert.equal(res.stdout, '');
    assert.match(res.stderr, /51\.5074/);
    assert.match(res.stderr, /-0\.1278/);
    assert.match(res.stderr, /--radius-m/);
  }
});

test('start --location --no-boundary without explicit area flag fails closed before calling location resolver', async () => {
  let lookups = 0;
  const loc = { resolver: async () => { lookups++; return { candidates: [candWithBoundary], attribution: ATTR }; }, select: async () => 0 };
  for (const args of [
    ['start', '--checkpoint', 'cp.db', '--fixture', 'f.json', '--location', 'London', '--country', 'GB', '--no-boundary', '--spacing-m', '500', '--cells', '2', '--submissions', '2', '--active-ms', '5000'],
    providerStartBase('cp.db', ['--location', 'London', '--no-boundary', '--preview']),
  ]) {
    const res = await invokeCli(args, stubLibrary(), loc);
    assert.equal(res.code, 1, JSON.stringify(args));
    assert.equal(res.stdout, '');
    assert.match(res.stderr, /--no-boundary/);
    assert.match(res.stderr, /--radius-m|--bbox|--polygon-file|--polygon-json/);
  }
  assert.equal(lookups, 0);
});

// --- 3. Explicit area flag overrides auto-boundary + --no-boundary / --polygon-threshold rules ---

test('start --location with explicit area flag passes includeBoundary: false and rejects --polygon-threshold', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'start-explicit-override-'));
  const live = await createLoopbackNominatim([{
    display_name: 'Synthetic Borough, London',
    lat: '51.5074',
    lon: '-0.1278',
    boundingbox: ['51.49', '51.52', '-0.15', '-0.10'],
    geojson: squarePolygon,
    address: { country_code: 'gb' },
  }]);
  try {
    const cacheDir = join(dir, 'cache');
    const cp = join(dir, 'cp.db');
    const polyFile = join(dir, 'poly.json');
    writeFileSync(polyFile, JSON.stringify(squarePolygon));
    const locFlags = ['--location', 'London', '--location-endpoint', live.endpoint, '--location-cache', cacheDir, '--location-user-agent', 'SyntheticTest/1.0'];

    for (const areaFlags of [
      ['--radius-m', '1000'],
      ['--bbox', '51.49,51.52,-0.15,-0.10'],
      ['--polygon-file', polyFile],
      ['--polygon-json', JSON.stringify(squarePolygon)],
    ]) {
      const res = await guardedSpawnAsync(dir, process.execPath, [
        'dist/cli.js', ...providerStartBase(cp, [...locFlags, ...areaFlags, '--preview']),
      ], { allowLoopback: true });
      assert.equal(res.status, 0, `${areaFlags.join(' ')}: ${res.stderr}`);

      // Reject --polygon-threshold with any explicit area flag
      const badThresh = await invokeCli(
        providerStartBase(cp, ['--location', 'London', ...areaFlags, '--polygon-threshold', '0.005', '--preview']),
        stubLibrary(),
        { resolver: async () => { throw new Error('must not resolve'); }, select: async () => 0 },
      );
      assert.equal(badThresh.code, 1, `provider ${areaFlags.join(' ')}`);
      assert.match(badThresh.stderr, /--polygon-threshold/);

      const badOfflineThresh = await invokeCli(
        ['start', '--checkpoint', cp, '--fixture', 'f.json', '--location', 'London', '--country', 'GB', ...areaFlags, '--polygon-threshold', '0.005', '--spacing-m', '500', '--cells', '2', '--submissions', '2', '--active-ms', '5000'],
        stubLibrary(),
        { resolver: async () => { throw new Error('must not resolve'); }, select: async () => 0 },
      );
      assert.equal(badOfflineThresh.code, 1, `offline ${areaFlags.join(' ')}`);
      assert.match(badOfflineThresh.stderr, /--polygon-threshold/);
    }
    // Single cached request without polygon_geojson
    assert.equal(live.requests.length, 1);
    assert.doesNotMatch(live.requests[0], /polygon_geojson/);
  } finally {
    await live.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('start rejects --no-boundary and --polygon-threshold when --location is absent', async () => {
  for (const flag of [['--no-boundary'], ['--polygon-threshold', '0.005']]) {
    const offline = await invokeCli([
      'start', '--checkpoint', 'cp.db', '--fixture', 'f.json',
      '--lat', '51.5', '--lon', '-0.1', '--spacing-m', '500', '--radius-m', '1000',
      '--cells', '2', '--submissions', '2', '--active-ms', '5000', ...flag,
    ]);
    assert.equal(offline.code, 1, `offline ${flag.join(' ')}`);
    assert.match(offline.stderr, /requires --location/i);

    const provider = await invokeCli([
      ...providerStartBase('cp.db', ['--lat', '51.5', '--lon', '-0.1', '--radius-m', '1000', ...flag, '--preview']),
    ]);
    assert.equal(provider.code, 1, `provider ${flag.join(' ')}`);
    assert.match(provider.stderr, /requires --location/i);
  }
});

test('start --location-fixture validates --polygon-threshold and supports --no-boundary with explicit area', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'start-loc-fixture-'));
  try {
    const locFixture = join(dir, 'loc.json');
    writeFileSync(locFixture, JSON.stringify({ candidates: [candWithBoundary], attribution: ATTR }));

    // Valid --polygon-threshold with auto-boundary
    const okThresh = await invokeCli(
      providerStartBase('cp.db', ['--location', 'London', '--location-fixture', locFixture, '--polygon-threshold', '0.005', '--preview']),
    );
    assert.equal(okThresh.code, 0, okThresh.stderr);
    assert.deepEqual(JSON.parse(okThresh.stdout).invocation.geometry.area, { type: 'polygon', polygon: squarePolygon });

    // Invalid --polygon-threshold rejected
    const badThresh = await invokeCli(
      providerStartBase('cp.db', ['--location', 'London', '--location-fixture', locFixture, '--polygon-threshold', '2', '--preview']),
    );
    assert.equal(badThresh.code, 1);
    assert.match(badThresh.stderr, /polygon-threshold/i);

    // --no-boundary + explicit area succeeds
    const okNoBound = await invokeCli(
      providerStartBase('cp.db', ['--location', 'London', '--location-fixture', locFixture, '--no-boundary', '--radius-m', '1000', '--preview']),
    );
    assert.equal(okNoBound.code, 0, okNoBound.stderr);
    assert.deepEqual(JSON.parse(okNoBound.stdout).invocation.geometry.area, { type: 'radius', radius: 1000 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- 4. --polygon-file and --polygon-json ---

test('--polygon-file and --polygon-json unwrap Polygon, MultiPolygon, Feature, and single-feature FeatureCollection', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'poly-inputs-'));
  try {
    const cases = [
      { name: 'Polygon', input: squarePolygon, expected: squarePolygon },
      { name: 'MultiPolygon', input: squareMultiPolygon, expected: squareMultiPolygon },
      { name: 'Feature', input: { type: 'Feature', properties: { name: 'test' }, geometry: squarePolygon }, expected: squarePolygon },
      { name: 'FeatureCollection', input: { type: 'FeatureCollection', features: [{ type: 'Feature', properties: {}, geometry: squarePolygon }] }, expected: squarePolygon },
    ];
    for (const c of cases) {
      const filePath = join(dir, `${c.name}.geojson`);
      writeFileSync(filePath, JSON.stringify(c.input));

      let routed;
      const offFile = await invokeCli(
        ['start', '--checkpoint', 'cp.db', '--fixture', 'f.json', '--lat', '51.5074', '--lon', '-0.1278', '--spacing-m', '500', '--polygon-file', filePath, '--cells', '2', '--submissions', '2', '--active-ms', '5000'],
        stubLibrary({ start: async opts => { routed = opts; return { ok: true }; } }),
      );
      assert.equal(offFile.code, 0, `${c.name} offline file: ${offFile.stderr}`);
      assert.deepEqual(routed.geometry.area, { type: 'polygon', polygon: c.expected });

      const provJson = await invokeCli(
        providerStartBase('cp.db', ['--lat', '51.5074', '--lon', '-0.1278', '--polygon-json', JSON.stringify(c.input), '--preview']),
      );
      assert.equal(provJson.code, 0, `${c.name} provider json: ${provJson.stderr}`);
      const shown = JSON.parse(provJson.stdout);
      assert.deepEqual(shown.invocation.geometry.area, { type: 'polygon', polygon: c.expected });
      assert.ok(shown.areaSummary && shown.areaSummary.areaKm2 > 0);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('--polygon-file enforces 256 KiB cap before JSON.parse and handles missing files cleanly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'poly-file-cap-'));
  try {
    // Oversize file with invalid JSON proves size check happens BEFORE JSON.parse
    const bigFile = join(dir, 'big.geojson');
    writeFileSync(bigFile, 'x'.repeat(MAX_POLYGON_FILE_BYTES + 1));

    const bigRes = await invokeCli([
      'start', '--checkpoint', 'cp.db', '--fixture', 'f.json',
      '--lat', '51.5074', '--lon', '-0.1278', '--spacing-m', '500',
      '--polygon-file', bigFile, '--cells', '2', '--submissions', '2', '--active-ms', '5000',
    ]);
    assert.equal(bigRes.code, 1);
    assert.match(bigRes.stderr, /262144|maximum|size/i);
    assert.doesNotMatch(bigRes.stderr, /Unexpected token/i);

    const missingRes = await invokeCli([
      'start', '--checkpoint', 'cp.db', '--fixture', 'f.json',
      '--lat', '51.5074', '--lon', '-0.1278', '--spacing-m', '500',
      '--polygon-file', join(dir, 'does-not-exist.geojson'), '--cells', '2', '--submissions', '2', '--active-ms', '5000',
    ]);
    assert.equal(missingRes.code, 1);
    assert.match(missingRes.stderr, /--polygon-file|ENOENT|read/i);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('start enforces mutual exclusivity across --radius-m, --bbox, --polygon-file, --polygon-json and requires one without --location', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'poly-mutex-'));
  try {
    const polyFile = join(dir, 'poly.json');
    writeFileSync(polyFile, JSON.stringify(squarePolygon));
    const polyJson = JSON.stringify(squarePolygon);

    // None provided without --location
    const noneOffline = await invokeCli([
      'start', '--checkpoint', 'cp.db', '--fixture', 'f.json',
      '--lat', '51.5', '--lon', '-0.1', '--spacing-m', '500', '--cells', '2', '--submissions', '2', '--active-ms', '5000',
    ]);
    assert.equal(noneOffline.code, 1);
    assert.match(noneOffline.stderr, /--polygon-file/);
    assert.match(noneOffline.stderr, /--polygon-json/);

    // Pairs rejected
    const pairs = [
      ['--radius-m', '1000', '--polygon-file', polyFile],
      ['--bbox', '51.49,51.52,-0.15,-0.10', '--polygon-json', polyJson],
      ['--polygon-file', polyFile, '--polygon-json', polyJson],
    ];
    for (const pair of pairs) {
      const off = await invokeCli([
        'start', '--checkpoint', 'cp.db', '--fixture', 'f.json',
        '--lat', '51.5', '--lon', '-0.1', '--spacing-m', '500', ...pair, '--cells', '2', '--submissions', '2', '--active-ms', '5000',
      ]);
      assert.equal(off.code, 1, `offline ${pair.join(' ')}`);
      const prov = await invokeCli(
        providerStartBase('cp.db', ['--lat', '51.5', '--lon', '-0.1', ...pair, '--preview']),
      );
      assert.equal(prov.code, 1, `provider ${pair.join(' ')}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- 5. Concave polygon pre-location validation ---

test('concave polygon whose bbox center is outside succeeds with --location when resolved seed is inside, while bad pre-location flags still fail before geocoding', async () => {
  const candInsideArm = { label: 'Left Arm Town', country: 'GB', latitude: 51.20, longitude: -0.26 };
  const uJson = JSON.stringify(concaveUShape);

  // Offline start succeeds
  let routed;
  const offOk = await invokeCli(
    ['start', '--checkpoint', 'cp.db', '--fixture', 'f.json', '--location', 'Left Arm', '--country', 'GB', '--spacing-m', '500', '--polygon-json', uJson, '--cells', '2', '--submissions', '2', '--active-ms', '5000'],
    stubLibrary({ start: async opts => { routed = opts; return { ok: true }; } }),
    { resolver: async () => ({ candidates: [candInsideArm], attribution: ATTR }), select: async () => 0 },
  );
  assert.equal(offOk.code, 0, offOk.stderr);
  assert.deepEqual(routed.geometry.seed, { latitude: 51.20, longitude: -0.26 });
  assert.deepEqual(routed.geometry.area, { type: 'polygon', polygon: concaveUShape });

  // Provider start --preview succeeds
  const provOk = await invokeCli(
    providerStartBase('cp.db', ['--location', 'Left Arm', '--polygon-json', uJson, '--preview']),
    stubLibrary(),
    { resolver: async () => ({ candidates: [candInsideArm], attribution: ATTR }), select: async () => 0 },
  );
  assert.equal(provOk.code, 0, provOk.stderr);
  assert.equal(JSON.parse(provOk.stdout).kind, 'preview');

  // Bad limits / provider / TTY / polygon syntax still rejected BEFORE calling location resolver
  let lookups = 0;
  const countingLoc = { resolver: async () => { lookups++; return { candidates: [candInsideArm], attribution: ATTR }; }, select: async () => 0 };

  const preLocationFailures = [
    ['start', '--checkpoint', 'cp.db', '--fixture', 'f.json', '--location', 'Left Arm', '--country', 'GB', '--spacing-m', '500', '--polygon-json', uJson, '--cells', '0', '--submissions', '2', '--active-ms', '5000'],
    ['start', '--checkpoint', 'cp.db', '--fixture', 'f.json', '--location', 'Left Arm', '--country', 'GB', '--spacing-m', '500', '--polygon-json', '{"type":"Point","coordinates":[0,0]}', '--cells', '2', '--submissions', '2', '--active-ms', '5000'],
    providerStartBase('cp.db', ['--location', 'Left Arm', '--polygon-json', uJson, '--poll-interval-ms', '1000', '--preview']),
    // Non-TTY without --preview or --confirm
    providerStartBase('cp.db', ['--location', 'Left Arm', '--polygon-json', uJson]),
  ];
  for (const args of preLocationFailures) {
    const res = await invokeCli(args, stubLibrary(), countingLoc);
    assert.equal(res.code, 1, JSON.stringify(args));
  }
  assert.equal(lookups, 0, 'pre-location validation must fail before calling location resolver');
});

// --- 6. Seed outside polygon ---

test('seed outside polygon fails closed with verbatim "Seed outside polygon" for --lat/--lon and --location across offline and provider modes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'seed-outside-poly-'));
  try {
    const cp = join(dir, 'cp.db');
    const fixture = join(dir, 'f.json');
    writeFileSync(fixture, JSON.stringify({
      version: 1,
      discoveries: { 'work:0,0': { id: 'o0', observationId: 'o0' } },
      observations: { o0: { result: { status: 'empty' }, elapsed: 10 } },
    }));
    const polyJson = JSON.stringify(squarePolygon);
    const outsideCand = { label: 'Outside', country: 'GB', latitude: 52.0, longitude: 0.0 };

    const cases = [
      // Offline --lat/--lon (real start)
      {
        args: ['start', '--checkpoint', cp, '--fixture', fixture, '--lat', '52.0', '--lon', '0.0', '--spacing-m', '500', '--polygon-json', polyJson, '--cells', '2', '--submissions', '2', '--active-ms', '5000'],
        lib: realLibrary,
      },
      // Offline --location
      {
        args: ['start', '--checkpoint', cp, '--fixture', fixture, '--location', 'Outside', '--country', 'GB', '--spacing-m', '500', '--polygon-json', polyJson, '--cells', '2', '--submissions', '2', '--active-ms', '5000'],
        lib: stubLibrary(),
        loc: { resolver: async () => ({ candidates: [outsideCand], attribution: ATTR }), select: async () => 0 },
      },
      // Provider --lat/--lon --preview and --confirm
      { args: providerStartBase(cp, ['--lat', '52.0', '--lon', '0.0', '--polygon-json', polyJson, '--preview']), lib: stubLibrary() },
      { args: providerStartBase(cp, ['--lat', '52.0', '--lon', '0.0', '--polygon-json', polyJson, '--confirm']), lib: stubLibrary() },
      // Provider --location --preview and --confirm
      {
        args: providerStartBase(cp, ['--location', 'Outside', '--polygon-json', polyJson, '--preview']),
        lib: stubLibrary(),
        loc: { resolver: async () => ({ candidates: [outsideCand], attribution: ATTR }), select: async () => 0 },
      },
      {
        args: providerStartBase(cp, ['--location', 'Outside', '--polygon-json', polyJson, '--confirm']),
        lib: stubLibrary(),
        loc: { resolver: async () => ({ candidates: [outsideCand], attribution: ATTR }), select: async () => 0 },
      },
    ];

    for (const c of cases) {
      const res = await invokeCli(c.args, c.lib, c.loc);
      assert.equal(res.code, 1, JSON.stringify(c.args));
      assert.equal(res.stdout, '');
      assert.equal(res.stderr.trim(), 'Seed outside polygon');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- 7. Interactive TTY prompt compaction ---

test('interactive terminalPrompt compacts invocation.geometry.area and resume.geometry.area while keeping areaSummary and full --preview stdout intact', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'prompt-compact-'));
  try {
    const polyJson = JSON.stringify(squarePolygon);

    // 1. start interactive prompt
    let startPromptDisplay = '';
    const startRes = await invokeCli(
      providerStartBase(join(dir, 'start.db'), ['--lat', '51.5074', '--lon', '-0.1278', '--polygon-json', polyJson]),
      stubLibrary({
        terminalPrompt: async display => {
          startPromptDisplay = display;
          return false; // decline so no credential read or execution
        },
      }),
    );
    assert.equal(startRes.code, 1);
    assert.match(startRes.stderr, /declined or unavailable/);
    const startShown = JSON.parse(startPromptDisplay);
    assert.deepEqual(startShown.invocation.geometry.area, {
      type: 'polygon',
      geometryType: 'Polygon',
      omittedFromInteractivePrompt: true,
    });
    assert.ok(startShown.areaSummary && startShown.areaSummary.areaKm2 > 0);
    assert.doesNotMatch(startPromptDisplay, /"coordinates"/);

    // 2. start --preview stdout stays intact
    const startPreviewRes = await invokeCli(
      providerStartBase(join(dir, 'start.db'), ['--lat', '51.5074', '--lon', '-0.1278', '--polygon-json', polyJson, '--preview']),
    );
    assert.equal(startPreviewRes.code, 0, startPreviewRes.stderr);
    const startPreview = JSON.parse(startPreviewRes.stdout);
    assert.deepEqual(startPreview.invocation.geometry.area, { type: 'polygon', polygon: squarePolygon });
    assert.ok(startPreview.areaSummary && startPreview.areaSummary.areaKm2 > 0);

    // 3. resume interactive prompt compacts both invocation.geometry.area and resume.geometry.area
    const resumeCp = join(dir, 'resume.db');
    const binding = { version: 2, mode: 'bright-data', keyword: 'pizza', country: 'GB', zoom: 15, limitPerInput: 20 };
    const geometry = { seed: { latitude: 51.5074, longitude: -0.1278 }, spacing: 500, area: { type: 'polygon', polygon: squarePolygon } };
    DurableState.createBound(resumeCp, binding, createTraversal(geometry, { cells: 2, submissions: 2, activeTime: 5000 }));

    let resumePromptDisplay = '';
    const resumeRes = await invokeCli(
      ['resume', '--provider', 'bright-data', '--checkpoint', resumeCp, '--account', 'synthetic', '--dataset', DATASET],
      stubLibrary({
        terminalPrompt: async display => {
          resumePromptDisplay = display;
          return false;
        },
      }),
    );
    assert.equal(resumeRes.code, 1);
    assert.match(resumeRes.stderr, /declined or unavailable/);
    const resumeShown = JSON.parse(resumePromptDisplay);
    assert.deepEqual(resumeShown.invocation.geometry.area, {
      type: 'polygon',
      geometryType: 'Polygon',
      omittedFromInteractivePrompt: true,
    });
    assert.deepEqual(resumeShown.resume.geometry.area, {
      type: 'polygon',
      geometryType: 'Polygon',
      omittedFromInteractivePrompt: true,
    });
    assert.ok(resumeShown.areaSummary && resumeShown.areaSummary.areaKm2 > 0);
    assert.doesNotMatch(resumePromptDisplay, /"coordinates"/);

    // 4. resume --preview stdout stays intact
    const resumePreviewRes = await invokeCli(
      ['resume', '--provider', 'bright-data', '--checkpoint', resumeCp, '--account', 'synthetic', '--dataset', DATASET, '--preview'],
    );
    assert.equal(resumePreviewRes.code, 0, resumePreviewRes.stderr);
    const resumePreview = JSON.parse(resumePreviewRes.stdout);
    assert.deepEqual(resumePreview.invocation.geometry.area, { type: 'polygon', polygon: squarePolygon });
    assert.deepEqual(resumePreview.resume.geometry.area, { type: 'polygon', polygon: squarePolygon });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- 8. Flag rejection on non-start commands ---

test('polygon and boundary flags are rejected on resume, status, cancel, export, enrich, and harvest', async () => {
  const flags = [
    ['--polygon-file', 'poly.json'],
    ['--polygon-json', JSON.stringify(squarePolygon)],
    ['--no-boundary'],
    ['--polygon-threshold', '0.005'],
  ];
  const commands = [
    ['resume', '--checkpoint', 'cp.db', '--fixture', 'f.json'],
    ['resume', '--provider', 'bright-data', '--checkpoint', 'cp.db', '--account', 'a', '--dataset', DATASET, '--preview'],
    ['status', '--checkpoint', 'cp.db'],
    ['cancel', '--checkpoint', 'cp.db'],
    ['export', '--checkpoint', 'cp.db'],
    ['enrich', '--checkpoint', 'cp.db', '--verify-http'],
    ['harvest', '--checkpoint', 'cp.db'],
  ];
  for (const cmd of commands) {
    for (const flag of flags) {
      const res = await invokeCli([...cmd, ...flag]);
      assert.equal(res.code, 1, `${cmd[0]} ${flag.join(' ')}`);
      assert.equal(res.stdout, '');
      assert.match(res.stderr, /Unknown option:/i, `${cmd[0]} ${flag.join(' ')}: ${res.stderr}`);
    }
  }
});

// --- 9. End-to-end offline workflow: start -> status -> resume -> export --inside-only ---

test('end-to-end offline workflow: start (polygon-file) -> status -> resume -> export --inside-only (csv and jsonl)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'e2e-poly-cli-'));
  try {
    const cp = join(dir, 'crawl.db');
    const polyFile = join(dir, 'u-shape.geojson');
    writeFileSync(polyFile, JSON.stringify({
      type: 'Feature',
      properties: { name: 'U-Shape' },
      geometry: concaveUShape,
    }));
    const fixturePath = join(dir, 'fixture.json');
    // Seed at (51.20, -0.26) inside left arm of concave U-shape.
    // work:0,0 returns 2 places: one inside left arm (51.20, -0.26), one in the hollow notch (51.15, -0.15) which is inside bbox but OUTSIDE polygon!
    writeFileSync(fixturePath, JSON.stringify({
      version: 1,
      discoveries: {
        'work:0,0': { id: 'obs-0', observationId: 'obs-0' },
        'work:1,0': { id: 'obs-1', observationId: 'obs-1' },
        'work:-1,0': { id: 'obs-2', observationId: 'obs-2' },
        'work:0,1': { id: 'obs-3', observationId: 'obs-3' },
        'work:0,-1': { id: 'obs-4', observationId: 'obs-4' },
      },
      observations: {
        'obs-0': {
          result: {
            status: 'success',
            candidates: [
              { id: 'place-inside', coordinate: { latitude: 51.20, longitude: -0.26 } },
              { id: 'place-in-notch', coordinate: { latitude: 51.15, longitude: -0.15 } },
            ],
          },
          elapsed: 10,
        },
        'obs-1': { result: { status: 'empty' }, elapsed: 10 },
        'obs-2': { result: { status: 'empty' }, elapsed: 10 },
        'obs-3': { result: { status: 'empty' }, elapsed: 10 },
        'obs-4': { result: { status: 'empty' }, elapsed: 10 },
      },
    }));

    // 1. start with --cells 1 --submissions 1
    const startRes = await invokeCli([
      'start', '--checkpoint', cp, '--fixture', fixturePath,
      '--lat', '51.20', '--lon', '-0.26', '--spacing-m', '1000',
      '--polygon-file', polyFile, '--cells', '1', '--submissions', '1', '--active-ms', '5000',
    ], realLibrary);
    assert.equal(startRes.code, 0, startRes.stderr);

    // 2. status
    const statusRes = await invokeCli(['status', '--checkpoint', cp], realLibrary);
    assert.equal(statusRes.code, 0, statusRes.stderr);
    const st = JSON.parse(statusRes.stdout);
    assert.equal(st.geometry.area.type, 'polygon');

    // 3. resume with raised limits
    const resumeRes = await invokeCli([
      'resume', '--checkpoint', cp, '--fixture', fixturePath, '--cells', '2', '--submissions', '2',
    ], realLibrary);
    assert.equal(resumeRes.code, 0, resumeRes.stderr);

    // 4. export --inside-only --format csv
    const csvRes = await invokeCli(['export', '--checkpoint', cp, '--inside-only', '--format', 'csv'], realLibrary);
    assert.equal(csvRes.code, 0, csvRes.stderr);
    assert.match(csvRes.stdout, /place-inside/);
    assert.doesNotMatch(csvRes.stdout, /place-in-notch/);
    const csvSummary = JSON.parse(csvRes.stderr);
    assert.equal(csvSummary.type, 'export_summary');
    assert.equal(csvSummary.projection.insideOnly, true);

    // 5. export --inside-only --format jsonl
    const jsonlRes = await invokeCli(['export', '--checkpoint', cp, '--inside-only', '--format', 'jsonl'], realLibrary);
    assert.equal(jsonlRes.code, 0, jsonlRes.stderr);
    const lines = jsonlRes.stdout.trim().split('\n').map(JSON.parse);
    assert.equal(lines.length, 1);
    assert.equal(lines[0].candidateId, 'place-inside');
    const jsonlSummary = JSON.parse(jsonlRes.stderr);
    assert.equal(jsonlSummary.type, 'export_summary');
    assert.equal(jsonlSummary.projection.insideOnly, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
