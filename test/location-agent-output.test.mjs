import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCli } from '../dist/cli.js';

const first = { label: 'First synthetic', country: 'GB', latitude: 51.12345678901234, longitude: -0.123456789012345 };
const second = { label: 'Second synthetic', country: 'GB', latitude: 52.98765432109876, longitude: -1.23456789012345 };
const lib = { start() { throw Error('crawl must not start'); }, resume() {}, cancelCheckpoint() {}, status() {}, exportResults() {} };
const listing = { country: 'GB', attribution: 'Synthetic source', candidates: [first, second].map((c, i) => ({ index: i + 1, label: c.label, country: c.country, latitude: c.latitude, longitude: c.longitude })) };

function withFixture(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'location-agent-'));
  try {
    const fixture = join(dir, 'fixture.json');
    writeFileSync(fixture, JSON.stringify({ candidates: [first, second], attribution: 'Synthetic source' }));
    return fn(fixture, dir);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
const cli = (args, input = '') => spawnSync(process.execPath, ['dist/cli.js', 'location', ...args], { encoding: 'utf8', input, timeout: 15000 });
function injected(args) {
  const state = { lookups: 0, selects: 0, out: '', err: '' };
  const resolver = async () => { state.lookups++; return { candidates: [first, second], attribution: 'Synthetic source' }; };
  const select = async () => { state.selects++; return 0; };
  const promise = runCli(['location', '--text', 'place', '--country', 'GB', ...args], lib, { stdout: s => { state.out += s; }, stderr: s => { state.err += s; } }, { resolver, select });
  return promise.then(code => ({ ...state, code }));
}

test('non-terminal location lists candidates with attribution and exits 0', () => withFixture(fixture => {
  const p = cli(['--text', 'place', '--country', 'GB', '--fixture', fixture]);
  assert.equal(p.status, 0, p.stderr);
  assert.deepEqual(JSON.parse(p.stdout), listing);
  assert.equal(p.stdout.trim().split('\n').length, 1);
}));

test('piped stdin never selects a candidate or confirms', () => withFixture(fixture => {
  const p = cli(['--text', 'place', '--country', 'GB', '--fixture', fixture], '1\nyes\n');
  assert.equal(p.status, 0, p.stderr);
  const parsed = JSON.parse(p.stdout);
  assert.equal(parsed.latitude, undefined);
  assert.equal(parsed.candidates.length, 2);
}));

test('--json lists candidates under a real terminal without prompting', () => withFixture(fixture => {
  const p = spawnSync('/usr/bin/python3', ['test/helpers/location-cli-pty.py', 'single', process.execPath, 'dist/cli.js', 'location', '--text', 'place', '--country', 'GB', '--fixture', fixture, '--json'], { encoding: 'utf8', timeout: 15000 });
  assert.equal(p.status, 0, p.stdout + p.stderr);
  assert.doesNotMatch(p.stdout, /Select candidate/);
  assert.deepEqual(JSON.parse(p.stdout.trim()), listing);
}));

test('injected --json lists candidates and bypasses the injected selection', async () => {
  const r = await injected(['--json']);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(JSON.parse(r.out), listing);
  assert.equal(r.selects, 0);
});

test('injected selection without new flags keeps the confirmed three-field handoff', async () => {
  const r = await injected([]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(JSON.parse(r.out), { country: 'GB', latitude: first.latitude, longitude: first.longitude });
  assert.equal(r.selects, 1);
});

test('--select N prints that candidate with label and attribution without selection', async () => {
  const r = await injected(['--select', '2']);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(JSON.parse(r.out), { country: 'GB', latitude: second.latitude, longitude: second.longitude, label: second.label, attribution: 'Synthetic source' });
  assert.equal(r.selects, 0);
});

test('--select and --json together are accepted in either order', async () => {
  for (const args of [['--select', '1', '--json'], ['--json', '--select', '1']]) {
    const r = await injected(args);
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(JSON.parse(r.out), { country: 'GB', latitude: first.latitude, longitude: first.longitude, label: first.label, attribution: 'Synthetic source' });
  }
});

test('--json is boolean and does not consume the next token', async () => {
  for (const args of [['--json', '--text', 'place', '--country', 'GB'], ['--text', 'place', '--json', '--country', 'GB'], ['--text', 'place', '--country', 'GB', '--json']]) {
    let out = ''; let err = '';
    const resolver = async () => ({ candidates: [first, second], attribution: 'Synthetic source' });
    const code = await runCli(['location', ...args], lib, { stdout: s => { out += s; }, stderr: s => { err += s; } }, { resolver, select: async () => { throw Error('unexpected'); } });
    assert.equal(code, 0, err);
    assert.equal(JSON.parse(out).candidates.length, 2);
  }
});

test('--select beyond the candidate count exits 1 with a clear message', async () => {
  const r = await injected(['--select', '3']);
  assert.equal(r.code, 1);
  assert.match(r.err, /--select 3.*2 candidates/);
  assert.equal(r.out, '');
  assert.equal(r.selects, 0);
});

for (const bad of ['0', '-1', 'abc', '1.5', '01', '+1', '9007199254740993', '99999999999999999999', '1e2', ' 1']) {
  test(`malformed --select ${JSON.stringify(bad)} exits 1 with zero resolver calls`, async () => {
    const r = await injected(['--select', bad]);
    assert.equal(r.code, 1);
    assert.match(r.err, /--select/);
    assert.equal(r.lookups, 0);
    assert.equal(r.out, '');
  });
}

test('empty or missing --select value exits 1 with zero resolver calls', async () => {
  for (const args of [['--select', ''], ['--select'], ['--select', '--json']]) {
    const r = await injected(args);
    assert.equal(r.code, 1);
    assert.equal(r.lookups, 0);
  }
});

test('duplicate, unknown and stray location arguments are still rejected without lookup', async () => {
  for (const args of [['--json', '--json'], ['--select', '1', '--select', '1'], ['--bogus', 'x'], ['--bogus'], ['stray'], ['--json', 'stray']]) {
    const r = await injected(args);
    assert.equal(r.code, 1, JSON.stringify(args));
    assert.equal(r.lookups, 0);
  }
});

test('production fixture --select prints the chosen candidate on a non-terminal', () => withFixture(fixture => {
  const p = cli(['--text', 'place', '--country', 'GB', '--fixture', fixture, '--select', '2']);
  assert.equal(p.status, 0, p.stderr);
  assert.deepEqual(JSON.parse(p.stdout), { country: 'GB', latitude: second.latitude, longitude: second.longitude, label: second.label, attribution: 'Synthetic source' });
}));

test('production malformed --select is rejected before reading the fixture', () => {
  const p = cli(['--text', 'place', '--country', 'GB', '--fixture', '/nonexistent/fixture.json', '--select', '0']);
  assert.equal(p.status, 1);
  assert.match(p.stderr, /--select/);
});

function cliAsync(args, input = '') {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['dist/cli.js', 'location', ...args]);
    let stdout = ''; let stderr = '';
    child.stdout.on('data', c => { stdout += c; }); child.stderr.on('data', c => { stderr += c; });
    child.on('error', reject); child.on('close', status => resolve({ status, stdout, stderr }));
    child.stdin.end(input);
  });
}

async function liveServer(dir) {
  const requests = [];
  const server = createServer((req, res) => { requests.push(req.url); res.setHeader('content-type', 'application/json'); res.end(JSON.stringify([{ display_name: 'First', lat: '51.1', lon: '-0.1', address: { country_code: 'gb' } }, { display_name: 'Second', lat: '52.5', lon: '-1.5', address: { country_code: 'gb' } }])); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const args = ['--text', 'synthetic place', '--country', 'GB', '--endpoint', `http://127.0.0.1:${server.address().port}/search`, '--cache', dir, '--user-agent', 'SyntheticTest/1.0 (operator@example.invalid)'];
  return { requests, args, close: () => new Promise(resolve => server.close(resolve)) };
}

test('live --select returns attribution for fresh and cached results with one request', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'location-agent-live-'));
  const live = await liveServer(dir);
  try {
    for (let i = 0; i < 2; i++) {
      const p = await cliAsync([...live.args, '--select', '2']);
      assert.equal(p.status, 0, p.stderr);
      const out = JSON.parse(p.stdout);
      assert.equal(out.label, 'Second');
      assert.equal(out.latitude, 52.5);
      assert.match(out.attribution, /OpenStreetMap contributors/);
    }
    assert.equal(live.requests.length, 1);
  } finally { await live.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('live non-terminal listing returns attribution for fresh and cached results with one request', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'location-agent-live-'));
  const live = await liveServer(dir);
  try {
    for (let i = 0; i < 2; i++) {
      const p = await cliAsync(live.args, '1\nyes\n');
      assert.equal(p.status, 0, p.stderr);
      const out = JSON.parse(p.stdout);
      assert.match(out.attribution, /OpenStreetMap contributors/);
      assert.deepEqual(out.candidates.map(c => c.label), ['First', 'Second']);
      assert.deepEqual(out.candidates.map(c => c.index), [1, 2]);
    }
    assert.equal(live.requests.length, 1);
  } finally { await live.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('live malformed --select makes zero network requests', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'location-agent-live-'));
  const live = await liveServer(dir);
  try {
    for (const bad of ['0', 'abc', '99999999999999999999']) {
      const p = await cliAsync([...live.args, '--select', bad]);
      assert.equal(p.status, 1);
    }
    assert.equal(live.requests.length, 0);
  } finally { await live.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('production fixture location accepts valid boundary/boundingbox and fails closed on invalid boundary', () => {
  const dir = mkdtempSync(join(tmpdir(), 'location-agent-boundary-'));
  try {
    const validFixture = join(dir, 'valid.json');
    writeFileSync(validFixture, JSON.stringify({
      attribution: 'Synthetic source',
      candidates: [{
        ...first,
        boundingbox: [51.0, 51.2, -0.2, 0.0],
        boundary: {
          type: 'Polygon',
          coordinates: [[[-0.2, 51.0], [0.0, 51.0], [0.0, 51.2], [-0.2, 51.2], [-0.2, 51.0]]],
        },
      }],
    }));
    const ok = cli(['--text', 'place', '--country', 'GB', '--fixture', validFixture]);
    assert.equal(ok.status, 0, ok.stderr);

    const invalidFixture = join(dir, 'invalid.json');
    writeFileSync(invalidFixture, JSON.stringify({
      attribution: 'Synthetic source',
      candidates: [{
        ...first,
        boundary: { type: 'Polygon', coordinates: [[[-0.2, 51.0], [0.0, 51.0], [0.0, 51.2]]] },
      }],
    }));
    const bad = cli(['--text', 'place', '--country', 'GB', '--fixture', invalidFixture]);
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /polygon|ring/i);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
