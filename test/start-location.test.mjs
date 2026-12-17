import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { LocationSearchRefusal, resolveStartLocation } from '../dist/location.js';
import { previewProviderInvocation } from '../dist/provider-preview.js';
import { runCli } from '../dist/cli.js';

const DATASET = 'gd_m8ebnr0q2qlklc02fz';
const NETWORK_AND_READ_GUARDS = '--import ./test/helpers/provider-fetch-preload.mjs --import ./test/helpers/credential-read-preload.mjs';

const cand1 = { label: 'PRIVATE FIRST CANDIDATE, London', country: 'GB', latitude: 51.5074, longitude: -0.1278 };
const cand2 = { label: 'PRIVATE SECOND CANDIDATE, Manchester', country: 'GB', latitude: 53.4808, longitude: -2.2426 };
const ATTR = 'Synthetic OSM attribution';

const stubLibrary = (overrides = {}) => ({
  start: async options => ({ command: 'start', options }),
  resume: async options => ({ command: 'resume', options }),
  cancelCheckpoint: options => ({ command: 'cancel', checkpoint: options.checkpoint }),
  status: options => ({ command: 'status', checkpoint: options.checkpoint }),
  exportResults: options => ({ command: 'export', options }),
  ...overrides,
});

function invokeCli(args, library = stubLibrary(), location = undefined) {
  const output = { stdout: '', stderr: '' };
  return runCli(
    args,
    library,
    { stdout: text => { output.stdout += text; }, stderr: text => { output.stderr += text; } },
    location,
  ).then(code => ({ ...output, code }));
}

function guardedSpawn(dir, command, args, options = {}, { key = 'synthetic-key', allowLoopback = false, extraEnv = {} } = {}) {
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
    ...extraEnv,
  };
  delete env.BRIGHT_DATA_API_KEY;
  if (key) env.BRIGHT_DATA_API_KEY = key;
  const result = spawnSync(command, args, { encoding: 'utf8', timeout: 15000, ...options, env });
  return Object.assign(result, {
    credentialRead: existsSync(reads),
    networkCalled: existsSync(calls),
    callsPath: calls,
  });
}

function guardedSpawnAsync(dir, command, args, { key = 'synthetic-key', allowLoopback = false, extraEnv = {} } = {}) {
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
    ...extraEnv,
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
    child.on('close', status => {
      resolve({
        status,
        stdout,
        stderr,
        credentialRead: existsSync(reads),
        networkCalled: existsSync(calls),
        callsPath: calls,
      });
    });
  });
}

function providerStartLocationArgs(checkpoint, locationFlags = []) {
  return [
    'dist/cli.js', 'start', '--provider', 'bright-data',
    '--checkpoint', checkpoint,
    '--account', 'synthetic',
    '--dataset', DATASET,
    '--zoom', '15',
    '--limit-per-input', '20',
    '--keyword', 'pizza',
    '--country', 'GB',
    '--location', 'PRIVATE QUERY LONDON',
    ...locationFlags,
    '--spacing-m', '500',
    '--radius-m', '1000',
    '--cells', '1',
    '--submissions', '1',
    '--active-ms', '5000',
  ];
}

function writeOfflineFixture(dir) {
  const fixturePath = join(dir, 'offline-fixture.json');
  writeFileSync(fixturePath, JSON.stringify({
    version: 1,
    discoveries: { 'work:0,0': { id: 'disc-0', observationId: 'obs-0' } },
    observations: { 'obs-0': { result: { outcome: 'empty', places: [] }, elapsed: 10 } },
  }));
  return fixturePath;
}

async function createLoopbackNominatim(candidates) {
  const requests = [];
  const server = createServer((req, res) => {
    requests.push(req.url);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(candidates.map(c => ({
      display_name: c.label,
      lat: String(c.latitude),
      lon: String(c.longitude),
      address: { country_code: c.country.toLowerCase() },
    }))));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    requests,
    endpoint: `http://127.0.0.1:${server.address().port}/search`,
    close: () => new Promise(resolve => server.close(resolve)),
  };
}

// --- 1. resolveStartLocation unit contracts ---

test('resolveStartLocation resolves single match without invoking select', async () => {
  let selectCalls = 0;
  const resolved = await resolveStartLocation({
    text: '  London  ',
    country: 'GB',
    resolver: async () => ({ candidates: [cand1], attribution: ATTR }),
    interactive: true,
    select: async () => { selectCalls++; return 0; },
  });
  assert.equal(selectCalls, 0);
  assert.deepEqual(resolved, {
    text: 'London',
    label: cand1.label,
    country: 'GB',
    latitude: cand1.latitude,
    longitude: cand1.longitude,
    attribution: ATTR,
  });
});

test('resolveStartLocation resolves --location-select N without invoking select', async () => {
  let selectCalls = 0;
  const resolved = await resolveStartLocation({
    text: 'Manchester',
    country: 'GB',
    resolver: async () => ({ candidates: [cand1, cand2], attribution: ATTR }),
    selectNumber: 2,
    interactive: true,
    select: async () => { selectCalls++; return 0; },
  });
  assert.equal(selectCalls, 0);
  assert.deepEqual(resolved, {
    text: 'Manchester',
    label: cand2.label,
    country: 'GB',
    latitude: cand2.latitude,
    longitude: cand2.longitude,
    attribution: ATTR,
  });
});

test('resolveStartLocation rejects out-of-range --location-select N', async () => {
  await assert.rejects(
    resolveStartLocation({
      text: 'London',
      country: 'GB',
      resolver: async () => ({ candidates: [cand1, cand2], attribution: ATTR }),
      selectNumber: 3,
      interactive: false,
    }),
    /--location-select 3 exceeds the 2 candidates returned/,
  );
});

test('resolveStartLocation fails closed on multi-match when interactive is false', async () => {
  let selectCalls = 0;
  await assert.rejects(
    resolveStartLocation({
      text: 'London',
      country: 'GB',
      resolver: async () => ({ candidates: [cand1, cand2], attribution: ATTR }),
      interactive: false,
      select: async () => { selectCalls++; return 0; },
    }),
    error => {
      assert.match(error.message, /multiple|ambiguous/i);
      assert.match(error.message, new RegExp(ATTR));
      assert.match(error.message, /1\.\s+PRIVATE FIRST CANDIDATE/);
      assert.match(error.message, /2\.\s+PRIVATE SECOND CANDIDATE/);
      assert.match(error.message, /--location-select/);
      return true;
    },
  );
  assert.equal(selectCalls, 0);
});

test('resolveStartLocation uses select on multi-match when interactive is true', async () => {
  let selectCalls = 0;
  const resolved = await resolveStartLocation({
    text: 'UK city',
    country: 'GB',
    resolver: async () => ({ candidates: [cand1, cand2], attribution: ATTR }),
    interactive: true,
    select: async (_display, candidates) => {
      selectCalls++;
      assert.equal(candidates.length, 2);
      return 1;
    },
  });
  assert.equal(selectCalls, 1);
  assert.deepEqual(resolved, {
    text: 'UK city',
    label: cand2.label,
    country: 'GB',
    latitude: cand2.latitude,
    longitude: cand2.longitude,
    attribution: ATTR,
  });
});

test('resolveStartLocation rejects cancellation when interactive select returns null', async () => {
  await assert.rejects(
    resolveStartLocation({
      text: 'UK city',
      country: 'GB',
      resolver: async () => ({ candidates: [cand1, cand2], attribution: ATTR }),
      interactive: true,
      select: async () => null,
    }),
    /cancel/i,
  );
});

test('resolveStartLocation rejects 0 candidates', async () => {
  await assert.rejects(
    resolveStartLocation({
      text: 'Nowhere',
      country: 'GB',
      resolver: async () => ({ candidates: [], attribution: ATTR }),
      interactive: false,
    }),
    /no candidates/i,
  );
});

test('resolveStartLocation fails closed on HTTP 403, HTTP 429, and generic resolver error without body leakage', async () => {
  await assert.rejects(
    resolveStartLocation({
      text: 'London',
      country: 'GB',
      resolver: async () => { throw new LocationSearchRefusal(403); },
      interactive: false,
    }),
    /HTTP 403: denied/,
  );
  await assert.rejects(
    resolveStartLocation({
      text: 'London',
      country: 'GB',
      resolver: async () => { throw new LocationSearchRefusal(429); },
      interactive: false,
    }),
    /HTTP 429: throttled/,
  );
  await assert.rejects(
    resolveStartLocation({
      text: 'London',
      country: 'GB',
      resolver: async () => { throw new Error('SECRET_UPSTREAM_BODY_LEAK'); },
      interactive: false,
    }),
    error => {
      assert.match(error.message, /Location resolver failed/);
      assert.doesNotMatch(error.message, /SECRET_UPSTREAM_BODY_LEAK/);
      return true;
    },
  );
});

// --- 2. previewProviderInvocation optional resolvedLocation ---

const baseInvocation = () => ({
  operation: 'start',
  query: { keyword: 'pizza', country: 'GB' },
  geometry: { seed: { latitude: cand1.latitude, longitude: cand1.longitude }, spacing: 500, area: { type: 'radius', radius: 1000 } },
  limits: { cells: 1, submissions: 1, activeTime: 1000 },
  account: 'synthetic',
  dataset: DATASET,
  zoom: 15,
  limitPerInput: 20,
});

test('previewProviderInvocation clones and includes valid resolvedLocation', () => {
  const resolvedLocation = { text: 'London', label: cand1.label, country: 'GB', latitude: cand1.latitude, longitude: cand1.longitude, attribution: ATTR };
  const result = previewProviderInvocation({ invocation: baseInvocation(), resolvedLocation });
  assert.equal(result.kind, 'preview');
  assert.deepEqual(result.resolvedLocation, resolvedLocation);
  resolvedLocation.label = 'mutated';
  assert.equal(result.resolvedLocation.label, cand1.label);
});

test('previewProviderInvocation omits resolvedLocation when not provided', () => {
  const result = previewProviderInvocation({ invocation: baseInvocation() });
  assert.equal(result.kind, 'preview');
  assert.equal('resolvedLocation' in result, false);
});

test('previewProviderInvocation blocks malformed resolvedLocation', () => {
  const valid = { text: 'London', label: cand1.label, country: 'GB', latitude: cand1.latitude, longitude: cand1.longitude, attribution: ATTR };
  const badCases = [
    null,
    'London',
    { ...valid, text: '   ' },
    { ...valid, label: '' },
    { ...valid, attribution: ' \t ' },
    { ...valid, country: 'ZZ' },
    { ...valid, country: 'gb' },
    { ...valid, latitude: 91 },
    { ...valid, latitude: NaN },
    { ...valid, longitude: -181 },
    { ...valid, longitude: Infinity },
  ];
  for (const resolvedLocation of badCases) {
    const result = previewProviderInvocation({ invocation: baseInvocation(), resolvedLocation });
    assert.equal(result.kind, 'blocked', JSON.stringify(resolvedLocation));
    assert.match(result.reason, /resolvedLocation/i);
  }
});

// --- 3. Offline fixture start --location ---

test('offline fixture start --location single match emits resolvedLocation in preflight and routes seed', async () => {
  let routed;
  const library = stubLibrary({
    start: async options => {
      routed = options;
      options.onPreflight({ geometry: options.geometry, limits: options.limits });
      return { kind: 'completed' };
    },
  });
  const result = await invokeCli(
    ['start', '--checkpoint', 'local.db', '--fixture', 'fixture.json', '--location', 'London', '--country', 'GB', '--spacing-m', '500', '--radius-m', '1000', '--cells', '1', '--submissions', '1', '--active-ms', '1000'],
    library,
    { resolver: async () => ({ candidates: [cand1], attribution: ATTR }), select: async () => { throw new Error('unexpected select'); } },
  );
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(routed.geometry.seed, { latitude: cand1.latitude, longitude: cand1.longitude });
  assert.equal('resolvedLocation' in routed, false);
  const preflight = JSON.parse(result.stderr);
  assert.equal(preflight.type, 'preflight');
  assert.deepEqual(preflight.resolvedLocation, {
    text: 'London',
    label: cand1.label,
    country: 'GB',
    latitude: cand1.latitude,
    longitude: cand1.longitude,
    attribution: ATTR,
  });
});

test('offline fixture start --location --location-select N selects candidate N', async () => {
  let routed;
  const library = stubLibrary({ start: async options => { routed = options; return { kind: 'completed' }; } });
  const result = await invokeCli(
    ['start', '--checkpoint', 'local.db', '--fixture', 'fixture.json', '--location', 'UK', '--country', 'GB', '--location-select', '2', '--spacing-m', '500', '--radius-m', '1000', '--cells', '1', '--submissions', '1', '--active-ms', '1000'],
    library,
    { resolver: async () => ({ candidates: [cand1, cand2], attribution: ATTR }), select: async () => { throw new Error('unexpected select'); } },
  );
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(routed.geometry.seed, { latitude: cand2.latitude, longitude: cand2.longitude });
});

test('offline fixture start --location fails closed on multi-match', async () => {
  let starts = 0;
  const library = stubLibrary({ start: async () => { starts++; return {}; } });
  const result = await invokeCli(
    ['start', '--checkpoint', 'local.db', '--fixture', 'fixture.json', '--location', 'UK', '--country', 'GB', '--spacing-m', '500', '--radius-m', '1000', '--cells', '1', '--submissions', '1', '--active-ms', '1000'],
    library,
    { resolver: async () => ({ candidates: [cand1, cand2], attribution: ATTR }), select: async () => 0 },
  );
  assert.equal(result.code, 1);
  assert.equal(result.stdout, '');
  assert.equal(starts, 0);
  assert.match(result.stderr, new RegExp(ATTR));
  assert.match(result.stderr, /1\.\s+PRIVATE FIRST CANDIDATE/);
  assert.match(result.stderr, /2\.\s+PRIVATE SECOND CANDIDATE/);
  assert.match(result.stderr, /--location-select/);
});

test('offline fixture start --location rejects missing --country before geocoding', async () => {
  let lookups = 0;
  const result = await invokeCli(
    ['start', '--checkpoint', 'local.db', '--fixture', 'fixture.json', '--location', 'London', '--spacing-m', '500', '--radius-m', '1000', '--cells', '1', '--submissions', '1', '--active-ms', '1000'],
    stubLibrary(),
    { resolver: async () => { lookups++; return { candidates: [cand1], attribution: ATTR }; }, select: async () => 0 },
  );
  assert.equal(result.code, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /--country/);
  assert.equal(lookups, 0);
});

test('offline fixture start without --location rejects --country', async () => {
  const result = await invokeCli(
    ['start', '--checkpoint', 'local.db', '--fixture', 'fixture.json', '--country', 'GB', '--lat', '51', '--lon', '-0.1', '--spacing-m', '500', '--radius-m', '1000', '--cells', '1', '--submissions', '1', '--active-ms', '1000'],
  );
  assert.equal(result.code, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /--country/);
});

test('offline fixture start rejects mixing --location with --lat or --lon before geocoding', async () => {
  let lookups = 0;
  const loc = { resolver: async () => { lookups++; return { candidates: [cand1], attribution: ATTR }; }, select: async () => 0 };
  for (const extra of [['--lat', '51'], ['--lon', '-0.1'], ['--lat', '51', '--lon', '-0.1']]) {
    const result = await invokeCli(
      ['start', '--checkpoint', 'local.db', '--fixture', 'fixture.json', '--location', 'London', '--country', 'GB', ...extra, '--spacing-m', '500', '--radius-m', '1000', '--cells', '1', '--submissions', '1', '--active-ms', '1000'],
      stubLibrary(),
      loc,
    );
    assert.equal(result.code, 1, JSON.stringify(extra));
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /--location.*--lat|--lat.*--location/i);
  }
  assert.equal(lookups, 0);
});

test('offline fixture start --location uses loopback Nominatim cache across cold and warm runs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'offline-loc-loopback-'));
  const live = await createLoopbackNominatim([cand1]);
  try {
    const fixture = writeOfflineFixture(dir);
    const cacheDir = join(dir, 'cache');
    for (let i = 0; i < 2; i++) {
      const cp = join(dir, `cp-${i}.db`);
      const res = await guardedSpawnAsync(dir, process.execPath, [
        'dist/cli.js', 'start',
        '--checkpoint', cp,
        '--fixture', fixture,
        '--location', 'London',
        '--country', 'GB',
        '--location-endpoint', live.endpoint,
        '--location-cache', cacheDir,
        '--location-user-agent', 'SyntheticTest/1.0 (operator@example.invalid)',
        '--spacing-m', '500', '--radius-m', '1000', '--cells', '1', '--submissions', '1', '--active-ms', '1000',
      ], { allowLoopback: true });
      assert.equal(res.status, 0, res.stderr);
      const preflight = JSON.parse(res.stderr.trim());
      assert.equal(preflight.resolvedLocation.label, cand1.label);
      assert.match(preflight.resolvedLocation.attribution, /OpenStreetMap contributors/);
    }
    assert.equal(live.requests.length, 1);
  } finally {
    await live.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('offline fixture start --location rejects resolved seed outside --bbox before start', async () => {
  let starts = 0;
  const library = stubLibrary({ start: async () => { starts++; return {}; } });
  const result = await invokeCli(
    ['start', '--checkpoint', 'local.db', '--fixture', 'fixture.json', '--location', 'London', '--country', 'GB', '--spacing-m', '500', '--bbox', '40,41,-5,-4', '--cells', '1', '--submissions', '1', '--active-ms', '1000'],
    library,
    { resolver: async () => ({ candidates: [cand1], attribution: ATTR }), select: async () => 0 },
  );
  assert.equal(result.code, 1);
  assert.equal(result.stdout, '');
  assert.equal(starts, 0);
  assert.match(result.stderr, /seed|bbox|bounds|inside/i);
});

// --- 4. Provider start --location ---

test('provider start --location --preview with --location-fixture emits resolvedLocation with zero credential read, network call, or checkpoint', () => {
  const dir = mkdtempSync(join(tmpdir(), 'prov-loc-preview-'));
  try {
    const checkpoint = join(dir, 'cp.db');
    const locFixture = join(dir, 'loc.json');
    writeFileSync(locFixture, JSON.stringify({ candidates: [cand1], attribution: ATTR }));
    const res = guardedSpawn(dir, process.execPath, [
      ...providerStartLocationArgs(checkpoint, ['--location-fixture', locFixture]),
      '--preview',
    ]);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stderr, '');
    assert.equal(res.credentialRead, false);
    assert.equal(res.networkCalled, false);
    assert.equal(existsSync(checkpoint), false);
    const shown = JSON.parse(res.stdout);
    assert.equal(shown.kind, 'preview');
    assert.deepEqual(shown.invocation.geometry.seed, { latitude: cand1.latitude, longitude: cand1.longitude });
    assert.deepEqual(shown.resolvedLocation, {
      text: 'PRIVATE QUERY LONDON',
      label: cand1.label,
      country: 'GB',
      latitude: cand1.latitude,
      longitude: cand1.longitude,
      attribution: ATTR,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('provider start --location --preview then --confirm reuses loopback Nominatim cache with one geocoder request and zero SQLite/export privacy leakage', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'prov-loc-loopback-'));
  const live = await createLoopbackNominatim([cand1]);
  try {
    const checkpoint = join(dir, 'cp.db');
    const cacheDir = join(dir, 'cache');
    const locFlags = [
      '--location-endpoint', live.endpoint,
      '--location-cache', cacheDir,
      '--location-user-agent', 'SyntheticTest/1.0 (operator@example.invalid)',
    ];
    const previewRes = await guardedSpawnAsync(dir, process.execPath, [
      ...providerStartLocationArgs(checkpoint, locFlags),
      '--preview',
    ], { allowLoopback: true });
    assert.equal(previewRes.status, 0, previewRes.stderr);
    assert.equal(previewRes.credentialRead, false);
    assert.equal(previewRes.networkCalled, false);
    assert.equal(existsSync(checkpoint), false);
    assert.equal(live.requests.length, 1);

    const confirmRes = await guardedSpawnAsync(dir, process.execPath, [
      ...providerStartLocationArgs(checkpoint, locFlags),
      '--confirm',
    ], { allowLoopback: true });
    assert.equal(confirmRes.status, 0, confirmRes.stderr);
    assert.equal(confirmRes.credentialRead, true);
    assert.equal(confirmRes.networkCalled, true);
    assert.equal(live.requests.length, 1, 'warm cache must avoid second Nominatim request');

    const requests = readFileSync(confirmRes.callsPath, 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(requests[0].body.input[0].lat, cand1.latitude);
    assert.equal(requests[0].body.input[0].long, cand1.longitude);

    // Privacy check: SQLite checkpoint and export must contain zero query text, candidate label, or attribution
    const db = new DatabaseSync(checkpoint, { readOnly: true });
    const rows = ['checkpoint', 'operator_binding', 'traversal', 'owner']
      .map(table => JSON.stringify(db.prepare(`SELECT * FROM ${table}`).all()))
      .join('\n');
    db.close();
    const exported = spawnSync(process.execPath, ['dist/cli.js', 'export', '--checkpoint', checkpoint], { encoding: 'utf8' });
    assert.equal(exported.status, 0, exported.stderr);
    for (const surface of [rows, exported.stdout]) {
      assert.doesNotMatch(surface, /PRIVATE QUERY LONDON/);
      assert.doesNotMatch(surface, /PRIVATE FIRST CANDIDATE/);
      assert.doesNotMatch(surface, /OpenStreetMap contributors/);
    }
  } finally {
    await live.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('provider start --location fails closed on multi-match for both --preview and --confirm', () => {
  const dir = mkdtempSync(join(tmpdir(), 'prov-loc-multi-'));
  try {
    const checkpoint = join(dir, 'cp.db');
    const locFixture = join(dir, 'loc.json');
    writeFileSync(locFixture, JSON.stringify({ candidates: [cand1, cand2], attribution: ATTR }));
    for (const mode of ['--preview', '--confirm']) {
      const res = guardedSpawn(dir, process.execPath, [
        ...providerStartLocationArgs(checkpoint, ['--location-fixture', locFixture]),
        mode,
      ]);
      assert.equal(res.status, 1, mode);
      assert.equal(res.stdout, '', mode);
      assert.match(res.stderr, new RegExp(ATTR));
      assert.match(res.stderr, /1\.\s+PRIVATE FIRST CANDIDATE/);
      assert.match(res.stderr, /2\.\s+PRIVATE SECOND CANDIDATE/);
      assert.match(res.stderr, /--location-select/);
      assert.equal(res.credentialRead, false);
      assert.equal(res.networkCalled, false);
      assert.equal(existsSync(checkpoint), false);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('provider start --location --location-select N resolves Nth candidate and rejects out-of-range or malformed select', () => {
  const dir = mkdtempSync(join(tmpdir(), 'prov-loc-select-'));
  try {
    const checkpoint = join(dir, 'cp.db');
    const locFixture = join(dir, 'loc.json');
    writeFileSync(locFixture, JSON.stringify({ candidates: [cand1, cand2], attribution: ATTR }));

    const ok = guardedSpawn(dir, process.execPath, [
      ...providerStartLocationArgs(checkpoint, ['--location-fixture', locFixture, '--location-select', '2']),
      '--preview',
    ]);
    assert.equal(ok.status, 0, ok.stderr);
    const shown = JSON.parse(ok.stdout);
    assert.deepEqual(shown.invocation.geometry.seed, { latitude: cand2.latitude, longitude: cand2.longitude });
    assert.equal(shown.resolvedLocation.label, cand2.label);

    const oob = guardedSpawn(dir, process.execPath, [
      ...providerStartLocationArgs(checkpoint, ['--location-fixture', locFixture, '--location-select', '3']),
      '--preview',
    ]);
    assert.equal(oob.status, 1);
    assert.equal(oob.stdout, '');
    assert.match(oob.stderr, /--location-select 3 exceeds the 2 candidates returned/);
    assert.equal(oob.credentialRead, false);
    assert.equal(oob.networkCalled, false);
    assert.equal(existsSync(checkpoint), false);

    for (const bad of ['0', '-1', 'abc', '1.5', '01', '9007199254740993']) {
      const malformed = guardedSpawn(dir, process.execPath, [
        ...providerStartLocationArgs(checkpoint, ['--location-fixture', '/nonexistent/loc.json', '--location-select', bad]),
        '--preview',
      ]);
      assert.equal(malformed.status, 1, bad);
      assert.equal(malformed.stdout, '');
      assert.match(malformed.stderr, /--location-select/);
      assert.equal(malformed.credentialRead, false);
      assert.equal(malformed.networkCalled, false);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('interactive TTY PTY single-match shows resolvedLocation before READY: Type yes and executes on yes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'prov-loc-pty-single-'));
  try {
    const checkpoint = join(dir, 'cp.db');
    const locFixture = join(dir, 'loc.json');
    writeFileSync(locFixture, JSON.stringify({ candidates: [cand1], attribution: ATTR }));
    const res = guardedSpawn(dir, '/usr/bin/python3', [
      'test/helpers/start-location-pty.py', 'confirm',
      process.execPath,
      ...providerStartLocationArgs(checkpoint, ['--location-fixture', locFixture]),
    ]);
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.doesNotMatch(res.stdout, /Select candidate number/);
    const readyPos = res.stdout.indexOf('READY: Type yes and press Enter: ');
    assert.ok(readyPos > 0, res.stdout);
    assert.ok(res.stdout.indexOf('PRIVATE FIRST CANDIDATE') >= 0 && res.stdout.indexOf('PRIVATE FIRST CANDIDATE') < readyPos);
    assert.equal(res.credentialRead, true);
    assert.equal(res.networkCalled, true);
    const requests = readFileSync(res.callsPath, 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(requests[0].body.input[0].lat, cand1.latitude);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('interactive TTY PTY multi-match selects candidate, previews before READY: Type yes, and executes on yes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'prov-loc-pty-multi-'));
  try {
    const checkpoint = join(dir, 'cp.db');
    const locFixture = join(dir, 'loc.json');
    writeFileSync(locFixture, JSON.stringify({ candidates: [cand1, cand2], attribution: ATTR }));
    const res = guardedSpawn(dir, '/usr/bin/python3', [
      'test/helpers/start-location-pty.py', 'confirm',
      process.execPath,
      ...providerStartLocationArgs(checkpoint, ['--location-fixture', locFixture]),
    ]);
    assert.equal(res.status, 0, res.stdout + res.stderr);
    const selectPos = res.stdout.indexOf('Select candidate number, or cancel: ');
    const readyPos = res.stdout.indexOf('READY: Type yes and press Enter: ');
    assert.ok(selectPos >= 0 && readyPos > selectPos, res.stdout);
    assert.ok(res.stdout.indexOf('PRIVATE SECOND CANDIDATE', selectPos) < readyPos);
    assert.equal(res.credentialRead, true);
    assert.equal(res.networkCalled, true);
    const requests = readFileSync(res.callsPath, 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(requests[0].body.input[0].lat, cand2.latitude);
    assert.equal(requests[0].body.input[0].long, cand2.longitude);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('interactive TTY PTY multi-match cancel and preview decline never read BRIGHT_DATA_API_KEY or call network', () => {
  const dir = mkdtempSync(join(tmpdir(), 'prov-loc-pty-cancel-'));
  try {
    const checkpoint = join(dir, 'cp.db');
    const locFixture = join(dir, 'loc.json');
    writeFileSync(locFixture, JSON.stringify({ candidates: [cand1, cand2], attribution: ATTR }));
    for (const mode of ['cancel-select', 'decline-select', 'decline-preview']) {
      const res = guardedSpawn(dir, '/usr/bin/python3', [
        'test/helpers/start-location-pty.py', mode,
        process.execPath,
        ...providerStartLocationArgs(checkpoint, ['--location-fixture', locFixture]),
      ]);
      assert.equal(res.status, 1, `${mode}: ${res.stdout}`);
      assert.match(res.stdout, /Select candidate number/, `${mode}: must reach selection prompt`);
      if (mode === 'decline-preview') {
        assert.match(res.stdout, /READY: Type yes/, `${mode}: must reach preview prompt`);
        assert.match(res.stdout, /declined or unavailable/, `${mode}: must report preview decline`);
      } else {
        assert.match(res.stdout, /Location selection cancelled/, `${mode}: must report location selection cancel`);
      }
      assert.equal(res.credentialRead, false, `${mode}: credential must not be read`);
      assert.equal(res.networkCalled, false, `${mode}: network must not be called`);
      assert.equal(existsSync(checkpoint), false, `${mode}: checkpoint must not exist`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('invalid pre-geocoding provider flags make zero resolver calls and preserve Invalid effective invocation', async () => {
  let lookups = 0;
  const loc = { resolver: async () => { lookups++; return { candidates: [cand1], attribution: ATTR }; }, select: async () => 0 };
  const base = [
    'start', '--provider', 'bright-data', '--checkpoint', 'cp.db',
    '--account', 'synthetic', '--dataset', DATASET,
    '--zoom', '15', '--limit-per-input', '20', '--keyword', 'pizza', '--country', 'GB',
    '--location', 'London', '--spacing-m', '500', '--radius-m', '1000',
    '--cells', '1', '--submissions', '1', '--active-ms', '1000', '--preview',
  ];
  const replace = (flag, value) => {
    const copy = [...base];
    copy[copy.indexOf(flag) + 1] = value;
    return copy;
  };
  for (const [flag, value] of [['--account', '   '], ['--zoom', '22'], ['--limit-per-input', '201']]) {
    const res = await invokeCli(replace(flag, value), stubLibrary(), loc);
    assert.equal(res.code, 1, `${flag}=${value}`);
    assert.equal(res.stdout, '');
    assert.match(res.stderr, /Invalid effective invocation/);
    assert.doesNotMatch(res.stderr, /invalid operator binding/i);
  }
  const pollRes = await invokeCli([...base, '--poll-interval-ms', '1000'], stubLibrary(), loc);
  assert.equal(pollRes.code, 1);
  assert.equal(pollRes.stdout, '');
  assert.match(pollRes.stderr, /--poll-interval-ms requires --wait/);
  assert.equal(lookups, 0);
});

test('non-TTY provider start --location without --preview or --confirm fails closed before geocoding even with injected location', async () => {
  let lookups = 0;
  const loc = { resolver: async () => { lookups++; return { candidates: [cand1], attribution: ATTR }; }, select: async () => 0 };
  const res = await invokeCli(
    [
      'start', '--provider', 'bright-data', '--checkpoint', 'cp.db',
      '--account', 'synthetic', '--dataset', DATASET,
      '--zoom', '15', '--limit-per-input', '20', '--keyword', 'pizza', '--country', 'GB',
      '--location', 'London', '--spacing-m', '500', '--radius-m', '1000',
      '--cells', '1', '--submissions', '1', '--active-ms', '1000',
    ],
    stubLibrary(),
    loc,
  );
  assert.equal(res.code, 1);
  assert.equal(res.stdout, '');
  assert.match(res.stderr, /declined or unavailable/);
  assert.match(res.stderr, /--preview/);
  assert.match(res.stderr, /--confirm/);
  assert.equal(lookups, 0);
});

test('provider start --location with --bbox rejects resolved seed outside box before prompt, credentials, or checkpoint', () => {
  const dir = mkdtempSync(join(tmpdir(), 'prov-loc-bbox-'));
  try {
    const checkpoint = join(dir, 'cp.db');
    const locFixture = join(dir, 'loc.json');
    writeFileSync(locFixture, JSON.stringify({ candidates: [cand1], attribution: ATTR }));
    const args = [
      'dist/cli.js', 'start', '--provider', 'bright-data',
      '--checkpoint', checkpoint,
      '--account', 'synthetic', '--dataset', DATASET,
      '--zoom', '15', '--limit-per-input', '20', '--keyword', 'pizza', '--country', 'GB',
      '--location', 'London', '--location-fixture', locFixture,
      '--spacing-m', '500', '--bbox', '40,41,-5,-4',
      '--cells', '1', '--submissions', '1', '--active-ms', '1000', '--confirm',
    ];
    const res = guardedSpawn(dir, process.execPath, args);
    assert.equal(res.status, 1);
    assert.equal(res.stdout, '');
    assert.match(res.stderr, /Invalid effective invocation/);
    assert.equal(res.credentialRead, false);
    assert.equal(res.networkCalled, false);
    assert.equal(existsSync(checkpoint), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('non-start commands and auxiliary --location-* without --location are rejected', async () => {
  const cases = [
    ['resume', '--checkpoint', 'cp.db', '--fixture', 'f.json', '--location', 'London'],
    ['resume', '--provider', 'bright-data', '--checkpoint', 'cp.db', '--account', 'a', '--dataset', DATASET, '--location', 'London', '--preview'],
    ['status', '--checkpoint', 'cp.db', '--location', 'London'],
    ['cancel', '--checkpoint', 'cp.db', '--location-select', '1'],
    ['export', '--checkpoint', 'cp.db', '--location-fixture', 'loc.json'],
    ['location', '--text', 'London', '--country', 'GB', '--location-select', '1'],
    ['start', '--checkpoint', 'cp.db', '--fixture', 'f.json', '--lat', '51', '--lon', '-0.1', '--location-select', '1', '--spacing-m', '500', '--radius-m', '1000', '--cells', '1', '--submissions', '1', '--active-ms', '1000'],
    ['start', '--provider', 'bright-data', '--checkpoint', 'cp.db', '--account', 'a', '--dataset', DATASET, '--zoom', '15', '--limit-per-input', '20', '--keyword', 'pizza', '--country', 'GB', '--lat', '51', '--lon', '-0.1', '--location-fixture', 'loc.json', '--spacing-m', '500', '--radius-m', '1000', '--cells', '1', '--submissions', '1', '--active-ms', '1000', '--preview'],
  ];
  for (const args of cases) {
    const res = await invokeCli(args);
    assert.equal(res.code, 1, JSON.stringify(args));
    assert.equal(res.stdout, '', JSON.stringify(args));
    assert.ok(res.stderr.trim().length > 0, JSON.stringify(args));
  }
});
