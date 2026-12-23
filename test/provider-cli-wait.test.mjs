import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { previewProviderInvocation } from '../dist/provider-preview.js';
import { DEFAULT_WAIT_POLL_INTERVAL_MS, MAX_TIMER_MILLISECONDS } from '../dist/durable-bright-data-submission.js';
import { DurableState } from '../dist/durable-state.js';
import { admitNextCell, createTraversal, dispatchSubmission, reserveSubmission } from '../dist/traversal.js';
import { providerNextStep } from '../dist/cli.js';

const DATASET = 'gd_m8ebnr0q2qlklc02fz';
const preloads = (...names) => names.map(name => `--import ./test/helpers/${name}.mjs`).join(' ');
const startArgs = (checkpoint, activeMs = '1000', cells = '4', submissions = '3') => ['dist/cli.js', 'start', '--provider', 'bright-data', '--checkpoint', checkpoint, '--account', 'synthetic', '--dataset', DATASET, '--zoom', '15', '--limit-per-input', '20', '--keyword', 'pizza', '--country', 'GB', '--lat', '1', '--lon', '2', '--spacing-m', '500', '--radius-m', '1000', '--cells', cells, '--submissions', submissions, '--active-ms', activeMs];
const requestsOf = path => readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));

function guarded(dir, args, scenario) {
  const reads = join(dir, 'reads'), calls = join(dir, 'calls');
  const env = { ...process.env, BRIGHT_DATA_API_KEY: 'synthetic-key', SYNTHETIC_CREDENTIAL_READS: reads, SYNTHETIC_CALLS: calls, NODE_OPTIONS: preloads('provider-fetch-preload', 'credential-read-preload') };
  if (scenario) env.SYNTHETIC_SCENARIO = scenario;
  const started = Date.now();
  const result = spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 15000, env });
  return Object.assign(result, { credentialRead: existsSync(reads), networkCalled: existsSync(calls), calls, elapsed: Date.now() - started });
}

const previewInvocation = { operation: 'start', query: { keyword: 'pizza', country: 'GB' }, geometry: { seed: { latitude: 1, longitude: 2 }, spacing: 500, area: { type: 'radius', radius: 1000 } }, limits: { cells: 4, submissions: 3, activeTime: 1000 }, account: 'synthetic', dataset: DATASET, zoom: 15, limitPerInput: 20 };

test('previewProviderInvocation reports wait true only when requested', () => {
  assert.equal(previewProviderInvocation({ invocation: previewInvocation }).wait, false);
  assert.equal(previewProviderInvocation({ invocation: previewInvocation, wait: false }).wait, false);
  assert.equal(previewProviderInvocation({ invocation: previewInvocation, wait: true }).wait, true);
});

test('previewProviderInvocation blocks a non-boolean wait', () => {
  assert.deepEqual(previewProviderInvocation({ invocation: previewInvocation, wait: 'yes' }), { kind: 'blocked', reason: 'Invalid wait setting' });
});

for (const [label, extra, expected] of [['default', [], false], ['--wait', ['--wait'], true]]) test(`--preview reports wait ${expected} (${label}) without credential read, network call or checkpoint`, () => {
  const dir = mkdtempSync(join(tmpdir(), 'cli-wait-preview-'));
  try {
    const checkpoint = join(dir, 'checkpoint');
    const args = startArgs(checkpoint); args.splice(2, 0, '--preview', ...extra);
    const result = guarded(dir, args);
    assert.equal(result.status, 0, result.stderr); assert.equal(result.stderr, '');
    assert.equal(result.credentialRead, false); assert.equal(result.networkCalled, false); assert.equal(existsSync(checkpoint), false);
    assert.equal(JSON.parse(result.stdout).wait, expected);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('--wait is rejected when duplicated, with no credential read, network call or checkpoint', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cli-wait-dup-'));
  try {
    const checkpoint = join(dir, 'checkpoint');
    const args = startArgs(checkpoint); args.splice(2, 0, '--confirm', '--wait', '--wait');
    const result = guarded(dir, args);
    assert.equal(result.status, 1); assert.match(result.stderr, /Duplicate option: --wait/);
    assert.equal(result.credentialRead, false); assert.equal(result.networkCalled, false); assert.equal(existsSync(checkpoint), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('--wait is rejected on status, export, cancel, and fixture start and resume', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cli-wait-reject-'));
  try {
    const checkpoint = join(dir, 'checkpoint');
    const fixture = join(dir, 'fixture.json');
    for (const args of [
      ['dist/cli.js', 'status', '--checkpoint', checkpoint, '--wait'],
      ['dist/cli.js', 'export', '--checkpoint', checkpoint, '--wait'],
      ['dist/cli.js', 'cancel', '--checkpoint', checkpoint, '--wait'],
      ['dist/cli.js', 'start', '--fixture', fixture, '--checkpoint', checkpoint, '--wait'],
      ['dist/cli.js', 'resume', '--fixture', fixture, '--checkpoint', checkpoint, '--wait'],
    ]) {
      const result = guarded(dir, args);
      assert.equal(result.status, 1, args.join(' '));
      assert.match(result.stderr, /Unknown option: --wait/, args.join(' '));
      assert.equal(result.credentialRead, false);
      assert.equal(result.networkCalled, false);
      assert.equal(existsSync(checkpoint), false);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('start --confirm --wait sleeps through a one second Retry-After and completes in one invocation', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cli-wait-run-'));
  try {
    const checkpoint = join(dir, 'checkpoint');
    const args = startArgs(checkpoint, '20000', '1', '1'); args.splice(2, 0, '--confirm', '--wait');
    const result = guarded(dir, args, 'retry-then-ready');
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.deepEqual(requestsOf(result.calls).map(r => [r.method, new URL(r.url).pathname]), [['POST', '/datasets/v3/scrape'], ['GET', '/datasets/v3/progress/synthetic-id'], ['GET', '/datasets/v3/snapshot/synthetic-id']]);
    const output = JSON.parse(result.stdout);
    assert.equal(output.reason, 'submission-limit');
    assert.equal(typeof output.nextStep, 'string');
    assert.ok(output.nextStep.length > 0, 'nextStep must be non-empty');
    assert.equal(output.nextStep, providerNextStep('submission-limit'));
    assert.ok(!output.nextStep.includes(checkpoint), 'nextStep must not leak checkpoint path');
    assert.ok(result.elapsed >= 900, `waited ${result.elapsed} ms`); assert.ok(result.elapsed < 6000, `took ${result.elapsed} ms`);
    assert.doesNotMatch(result.stdout + result.stderr, /synthetic-key/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('providerNextStep maps all 11 runner stop reasons and unknown fallback to concise, deterministic, secret-free strings', () => {
  const knownReasons = [
    'exhausted',
    'submission-limit',
    'active-or-observation-limit',
    'retry-after-pending',
    'observation-pending',
    'wait-slice-reached',
    'gap',
    'unavailable',
    'invalid-retry-after',
    'unsupported-recovery',
    'unsupported-submission-state',
  ];
  const seen = new Set();
  for (const reason of knownReasons) {
    const step = providerNextStep(reason);
    assert.equal(typeof step, 'string', reason);
    assert.ok(step.trim().length > 0, `empty nextStep for ${reason}`);
    assert.equal(providerNextStep(reason), step, `non-deterministic nextStep for ${reason}`);
    assert.doesNotMatch(step, /BRIGHT_DATA|API_KEY|Bearer|\//i, `nextStep for ${reason} must be path- and secret-free`);
    seen.add(step);
  }
  assert.equal(seen.size, knownReasons.length, 'each known stop reason should have a distinct nextStep');
  const fallback = providerNextStep('unrecognized-future-reason');
  assert.equal(typeof fallback, 'string');
  assert.ok(fallback.trim().length > 0, 'empty fallback nextStep');
  assert.equal(providerNextStep('another-unknown-reason'), fallback, 'unknown reasons should map to the same safe fallback');
  assert.doesNotMatch(fallback, /unrecognized-future-reason|BRIGHT_DATA|API_KEY|Bearer|\//i);
});

test('providerNextStep is wait-aware for observation-pending and retry-after-pending while preserving defaults', () => {
  for (const reason of ['observation-pending', 'retry-after-pending']) {
    const defaultStep = providerNextStep(reason);
    const explicitFalse = providerNextStep(reason, { waited: false });
    const waitedStep = providerNextStep(reason, { waited: true });
    assert.equal(explicitFalse, defaultStep);
    assert.match(defaultStep, /or pass --wait/);
    assert.doesNotMatch(waitedStep, /--wait/);
    assert.match(waitedStep, /resume after preview and approval/i);
    assert.doesNotMatch(waitedStep, /BRIGHT_DATA|API_KEY|Bearer|\//i);
  }
  assert.equal(providerNextStep('wait-slice-reached', { waited: true }), providerNextStep('wait-slice-reached'));
  assert.match(providerNextStep('wait-slice-reached'), /resume/i);
  assert.doesNotMatch(providerNextStep('wait-slice-reached'), /BRIGHT_DATA|API_KEY|Bearer|\//i);
});

test('previewProviderInvocation omits pollIntervalMs when wait is false or omitted', () => {
  const omitted = previewProviderInvocation({ invocation: previewInvocation });
  const explicitFalse = previewProviderInvocation({ invocation: previewInvocation, wait: false });
  assert.equal(omitted.kind, 'preview');
  assert.equal(explicitFalse.kind, 'preview');
  assert.equal(Object.hasOwn(omitted, 'pollIntervalMs'), false);
  assert.equal(Object.hasOwn(explicitFalse, 'pollIntervalMs'), false);
});

test('previewProviderInvocation defaults pollIntervalMs to 5000 when wait is true', () => {
  const preview = previewProviderInvocation({ invocation: previewInvocation, wait: true });
  assert.equal(preview.kind, 'preview');
  assert.equal(preview.pollIntervalMs, DEFAULT_WAIT_POLL_INTERVAL_MS);
  assert.equal(preview.pollIntervalMs, 5000);
});

test('previewProviderInvocation echoes custom pollIntervalMs when wait is true', () => {
  const preview = previewProviderInvocation({ invocation: previewInvocation, wait: true, pollIntervalMs: 250 });
  assert.equal(preview.kind, 'preview');
  assert.equal(preview.pollIntervalMs, 250);
});

test('previewProviderInvocation blocks pollIntervalMs when wait is false or omitted', () => {
  for (const input of [
    { invocation: previewInvocation, pollIntervalMs: 250 },
    { invocation: previewInvocation, wait: false, pollIntervalMs: 250 },
  ]) {
    const result = previewProviderInvocation(input);
    assert.equal(result.kind, 'blocked');
    assert.match(result.reason, /pollIntervalMs.*wait/i);
  }
});

test('previewProviderInvocation blocks invalid pollIntervalMs values', () => {
  for (const invalid of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '100', MAX_TIMER_MILLISECONDS + 1]) {
    const result = previewProviderInvocation({ invocation: previewInvocation, wait: true, pollIntervalMs: invalid });
    assert.equal(result.kind, 'blocked', `expected blocked for ${String(invalid)}`);
    assert.match(result.reason, /pollIntervalMs/i);
  }
});

test('--preview --wait echoes default pollIntervalMs 5000 without credential read, network call, or checkpoint', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cli-wait-default-poll-'));
  try {
    const checkpoint = join(dir, 'checkpoint');
    const args = startArgs(checkpoint); args.splice(2, 0, '--preview', '--wait');
    const result = guarded(dir, args);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, '');
    assert.equal(result.credentialRead, false);
    assert.equal(result.networkCalled, false);
    assert.equal(existsSync(checkpoint), false);
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.wait, true);
    assert.equal(parsed.pollIntervalMs, 5000);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('--preview --wait --poll-interval-ms 250 echoes pollIntervalMs 250 without credential read, network call, or checkpoint', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cli-wait-custom-poll-'));
  try {
    const checkpoint = join(dir, 'checkpoint');
    const args = startArgs(checkpoint); args.splice(2, 0, '--preview', '--wait', '--poll-interval-ms', '250');
    const result = guarded(dir, args);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, '');
    assert.equal(result.credentialRead, false);
    assert.equal(result.networkCalled, false);
    assert.equal(existsSync(checkpoint), false);
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.wait, true);
    assert.equal(parsed.pollIntervalMs, 250);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('start --confirm --wait --poll-interval-ms 25 completes running -> ready multi-poll under default 5s poll interval', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cli-wait-poll-start-'));
  try {
    const checkpoint = join(dir, 'checkpoint');
    // activeMs 2000 < default 5000ms poll interval, so only custom 25ms polling completes running -> ready.
    const args = startArgs(checkpoint, '2000', '1', '1'); args.splice(2, 0, '--confirm', '--wait', '--poll-interval-ms', '25');
    const result = guarded(dir, args, 'running-then-ready');
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.deepEqual(
      requestsOf(result.calls).map(r => [r.method, new URL(r.url).pathname]),
      [
        ['POST', '/datasets/v3/scrape'],
        ['GET', '/datasets/v3/progress/synthetic-id'],
        ['GET', '/datasets/v3/progress/synthetic-id'],
        ['GET', '/datasets/v3/snapshot/synthetic-id'],
      ],
    );
    const output = JSON.parse(result.stdout);
    assert.equal(output.reason, 'submission-limit');
    assert.ok(result.elapsed < 4000, `expected < 4000 ms, took ${result.elapsed} ms`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('resume --confirm --wait --poll-interval-ms 25 completes running -> ready multi-poll under default 5s poll interval', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cli-wait-poll-resume-'));
  try {
    const checkpoint = join(dir, 'checkpoint.db');
    let state = createTraversal(
      { seed: { latitude: 1, longitude: 2 }, spacing: 500, area: { type: 'radius', radius: 1000 } },
      { cells: 1, submissions: 1, activeTime: 2000 },
    );
    state = dispatchSubmission(reserveSubmission(admitNextCell(state), '0,0'), '0,0');
    state = {
      ...state,
      attempts: state.attempts.map(a => ({ ...a, status: 'observing', knownId: 'synthetic-id' })),
    };
    DurableState.createBound(
      checkpoint,
      { version: 2, mode: 'bright-data', keyword: 'pizza', country: 'GB', zoom: 15, limitPerInput: 20 },
      state,
    );
    const args = [
      'dist/cli.js', 'resume', '--provider', 'bright-data', '--checkpoint', checkpoint,
      '--account', 'synthetic', '--dataset', DATASET,
      '--confirm', '--wait', '--poll-interval-ms', '25',
    ];
    const result = guarded(dir, args, 'running-then-ready');
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.deepEqual(
      requestsOf(result.calls).map(r => [r.method, new URL(r.url).pathname]),
      [
        ['GET', '/datasets/v3/progress/synthetic-id'],
        ['GET', '/datasets/v3/progress/synthetic-id'],
        ['GET', '/datasets/v3/snapshot/synthetic-id'],
      ],
    );
    const output = JSON.parse(result.stdout);
    assert.equal(output.reason, 'submission-limit');
    assert.ok(result.elapsed < 4000, `expected < 4000 ms, took ${result.elapsed} ms`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('--poll-interval-ms without --wait is rejected before credential read, network call, or checkpoint open', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cli-poll-no-wait-'));
  try {
    const checkpoint = join(dir, 'missing-checkpoint.db');
    const startRes = guarded(dir, [...startArgs(checkpoint), '--preview', '--poll-interval-ms', '250']);
    assert.equal(startRes.status, 1);
    assert.match(startRes.stderr, /--poll-interval-ms requires --wait/);
    assert.equal(startRes.credentialRead, false);
    assert.equal(startRes.networkCalled, false);
    assert.equal(existsSync(checkpoint), false);

    // Resume pointing to a nonexistent checkpoint must fail on --poll-interval-ms BEFORE opening checkpoint.
    const resumeRes = guarded(dir, [
      'dist/cli.js', 'resume', '--provider', 'bright-data', '--checkpoint', checkpoint,
      '--account', 'synthetic', '--dataset', DATASET, '--preview', '--poll-interval-ms', '250',
    ]);
    assert.equal(resumeRes.status, 1);
    assert.match(resumeRes.stderr, /--poll-interval-ms requires --wait/);
    assert.equal(resumeRes.credentialRead, false);
    assert.equal(resumeRes.networkCalled, false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('--poll-interval-ms rejects duplicates and invalid values with zero credential read, network call, or checkpoint write', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cli-poll-invalid-'));
  try {
    const checkpoint = join(dir, 'checkpoint');
    const dupRes = guarded(dir, [...startArgs(checkpoint), '--confirm', '--wait', '--poll-interval-ms', '250', '--poll-interval-ms', '500']);
    assert.equal(dupRes.status, 1);
    assert.match(dupRes.stderr, /Duplicate option: --poll-interval-ms/);
    assert.equal(dupRes.credentialRead, false);
    assert.equal(dupRes.networkCalled, false);
    assert.equal(existsSync(checkpoint), false);

    for (const bad of ['0', '-1', '1.5', '100.0', '1e3', '0100', 'abc', String(MAX_TIMER_MILLISECONDS + 1)]) {
      const res = guarded(dir, [...startArgs(checkpoint), '--confirm', '--wait', '--poll-interval-ms', bad]);
      assert.equal(res.status, 1, `expected rejection for ${bad}`);
      assert.match(res.stderr, /Invalid --poll-interval-ms/, `bad=${bad}: ${res.stderr}`);
      assert.equal(res.credentialRead, false);
      assert.equal(res.networkCalled, false);
      assert.equal(existsSync(checkpoint), false);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('previewProviderInvocation handles maxWaitMs omission, echo, wait requirement, and validation', () => {
  const omitted = previewProviderInvocation({ invocation: previewInvocation });
  const waitNoMax = previewProviderInvocation({ invocation: previewInvocation, wait: true });
  assert.equal(omitted.kind, 'preview');
  assert.equal(waitNoMax.kind, 'preview');
  assert.equal(Object.hasOwn(omitted, 'maxWaitMs'), false);
  assert.equal(Object.hasOwn(waitNoMax, 'maxWaitMs'), false);

  const echoed = previewProviderInvocation({ invocation: previewInvocation, wait: true, maxWaitMs: 30000 });
  assert.equal(echoed.kind, 'preview');
  assert.equal(echoed.maxWaitMs, 30000);
  assert.equal(echoed.invocation.limits.activeTime, 1000);

  for (const input of [
    { invocation: previewInvocation, maxWaitMs: 250 },
    { invocation: previewInvocation, wait: false, maxWaitMs: 250 },
  ]) {
    const blocked = previewProviderInvocation(input);
    assert.deepEqual(blocked, { kind: 'blocked', reason: 'maxWaitMs requires wait: true' });
  }

  for (const invalid of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '100', MAX_TIMER_MILLISECONDS + 1]) {
    const blocked = previewProviderInvocation({ invocation: previewInvocation, wait: true, maxWaitMs: invalid });
    assert.equal(blocked.kind, 'blocked', `expected blocked for ${String(invalid)}`);
    assert.match(blocked.reason, /maxWaitMs/i);
  }
});

test('--preview --wait --max-wait-ms 250 echoes maxWaitMs on start and start --location without credential read or network call', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cli-maxwait-preview-'));
  try {
    const checkpoint = join(dir, 'checkpoint');
    const plainWait = startArgs(checkpoint); plainWait.splice(2, 0, '--preview', '--wait');
    const plainRes = guarded(dir, plainWait);
    assert.equal(plainRes.status, 0, plainRes.stderr);
    assert.equal(Object.hasOwn(JSON.parse(plainRes.stdout), 'maxWaitMs'), false);

    const startMaxWait = startArgs(checkpoint); startMaxWait.splice(2, 0, '--preview', '--wait', '--max-wait-ms', '250');
    const startRes = guarded(dir, startMaxWait);
    assert.equal(startRes.status, 0, startRes.stderr);
    assert.equal(startRes.credentialRead, false);
    assert.equal(startRes.networkCalled, false);
    assert.equal(existsSync(checkpoint), false);
    const startParsed = JSON.parse(startRes.stdout);
    assert.equal(startParsed.wait, true);
    assert.equal(startParsed.maxWaitMs, 250);

    const locFixture = join(dir, 'location.json');
    writeFileSync(locFixture, JSON.stringify({ attribution: 'Synthetic fixture', candidates: [{ label: 'Bath, Somerset, UK', country: 'GB', latitude: 51.3811, longitude: -2.359 }] }));
    const locArgs = [
      'dist/cli.js', 'start', '--provider', 'bright-data', '--preview', '--wait', '--max-wait-ms', '250',
      '--checkpoint', checkpoint, '--account', 'synthetic', '--dataset', DATASET,
      '--zoom', '15', '--limit-per-input', '20', '--keyword', 'pizza', '--country', 'GB',
      '--location', 'Bath', '--location-fixture', locFixture,
      '--spacing-m', '500', '--radius-m', '1000', '--cells', '4', '--submissions', '3', '--active-ms', '1000',
    ];
    const locRes = guarded(dir, locArgs);
    assert.equal(locRes.status, 0, locRes.stderr);
    assert.equal(locRes.credentialRead, false);
    assert.equal(locRes.networkCalled, false);
    assert.equal(existsSync(checkpoint), false);
    const locParsed = JSON.parse(locRes.stdout);
    assert.equal(locParsed.wait, true);
    assert.equal(locParsed.maxWaitMs, 250);
    assert.equal(locParsed.resolvedLocation.text, 'Bath');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('--max-wait-ms without --wait, duplicated, or invalid is rejected before credential read, network call, or checkpoint open', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cli-maxwait-invalid-'));
  try {
    const checkpoint = join(dir, 'missing-checkpoint.db');
    const startNoWait = guarded(dir, [...startArgs(checkpoint), '--preview', '--max-wait-ms', '250']);
    assert.equal(startNoWait.status, 1);
    assert.match(startNoWait.stderr, /--max-wait-ms requires --wait/);
    assert.equal(startNoWait.credentialRead, false);
    assert.equal(startNoWait.networkCalled, false);
    assert.equal(existsSync(checkpoint), false);

    const resumeNoWait = guarded(dir, [
      'dist/cli.js', 'resume', '--provider', 'bright-data', '--checkpoint', checkpoint,
      '--account', 'synthetic', '--dataset', DATASET, '--preview', '--max-wait-ms', '250',
    ]);
    assert.equal(resumeNoWait.status, 1);
    assert.match(resumeNoWait.stderr, /--max-wait-ms requires --wait/);
    assert.equal(resumeNoWait.credentialRead, false);
    assert.equal(resumeNoWait.networkCalled, false);

    const dup = guarded(dir, [...startArgs(checkpoint), '--confirm', '--wait', '--max-wait-ms', '250', '--max-wait-ms', '500']);
    assert.equal(dup.status, 1);
    assert.match(dup.stderr, /Duplicate option: --max-wait-ms/);
    assert.equal(dup.credentialRead, false);
    assert.equal(dup.networkCalled, false);
    assert.equal(existsSync(checkpoint), false);

    for (const bad of ['0', '-1', '1.5', '100.0', '1e3', '0100', 'abc', String(MAX_TIMER_MILLISECONDS + 1)]) {
      const res = guarded(dir, [...startArgs(checkpoint), '--confirm', '--wait', '--max-wait-ms', bad]);
      assert.equal(res.status, 1, `expected rejection for ${bad}`);
      assert.match(res.stderr, /Invalid --max-wait-ms/, `bad=${bad}: ${res.stderr}`);
      assert.equal(res.credentialRead, false);
      assert.equal(res.networkCalled, false);
      assert.equal(existsSync(checkpoint), false);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('resume --confirm --wait sleeps through persisted Retry-After and completes in one subprocess invocation', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cli-wait-resume-retry-'));
  try {
    const checkpoint = join(dir, 'checkpoint.db');
    let state = createTraversal(
      { seed: { latitude: 1, longitude: 2 }, spacing: 500, area: { type: 'radius', radius: 1000 } },
      { cells: 1, submissions: 1, activeTime: 20000 },
    );
    state = dispatchSubmission(reserveSubmission(admitNextCell(state), '0,0'), '0,0');
    const now = Date.now();
    const notBefore = now + 1000;
    state = {
      ...state,
      attempts: state.attempts.map(a => ({
        ...a,
        status: 'observing',
        knownId: 'synthetic-id',
        retryAfterSeconds: 1,
        retryAfterNotBeforeEpochMs: notBefore,
        retryAfterLastWallEpochMs: now,
      })),
    };
    DurableState.createBound(
      checkpoint,
      { version: 2, mode: 'bright-data', keyword: 'pizza', country: 'GB', zoom: 15, limitPerInput: 20 },
      state,
    );
    const args = [
      'dist/cli.js', 'resume', '--provider', 'bright-data', '--checkpoint', checkpoint,
      '--account', 'synthetic', '--dataset', DATASET, '--confirm', '--wait',
    ];
    const result = guarded(dir, args, 'retry-then-ready');
    const finishedAt = Date.now();
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.deepEqual(
      requestsOf(result.calls).map(r => [r.method, new URL(r.url).pathname]),
      [
        ['GET', '/datasets/v3/progress/synthetic-id'],
        ['GET', '/datasets/v3/snapshot/synthetic-id'],
      ],
    );
    const output = JSON.parse(result.stdout);
    assert.equal(output.command, 'resume');
    assert.equal(output.reason, 'submission-limit');
    assert.ok(
      finishedAt >= notBefore,
      `expected sleep through Retry-After until ${notBefore}, finishedAt=${finishedAt}, elapsed=${result.elapsed}`,
    );
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('start and resume with --confirm --wait --max-wait-ms stop cleanly on slice boundary, emit wait-aware nextStep, and preserve persisted activeTime', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cli-maxwait-run-'));
  try {
    const checkpoint = join(dir, 'checkpoint.db');
    // Slice 1: pollIntervalMs 50 >= maxWaitMs 25, so stops cleanly after first 'running' poll with observation-pending.
    const startCmd = startArgs(checkpoint, '20000', '1', '1');
    startCmd.splice(2, 0, '--confirm', '--wait', '--poll-interval-ms', '50', '--max-wait-ms', '25');
    const slice1 = guarded(dir, startCmd, 'running-then-ready');
    assert.equal(slice1.status, 0, slice1.stderr + slice1.stdout);
    const out1 = JSON.parse(slice1.stdout);
    assert.equal(out1.reason, 'observation-pending');
    assert.equal(out1.nextStep, providerNextStep('observation-pending', { waited: true }));
    assert.doesNotMatch(out1.nextStep, /--wait/);
    const state1 = DurableState.openBound(checkpoint, { version: 2, mode: 'bright-data', keyword: 'pizza', country: 'GB', zoom: 15, limitPerInput: 20 });
    try {
      const t = state1.readTraversal();
      assert.equal(t.limits.activeTime, 20000, 'maxWaitMs must not be persisted into limits.activeTime');
      assert.equal(t.activeInterval, false);
      assert.deepEqual(t.gaps, []);
    } finally { state1.close(); }

    // Slice 2: resume with --wait --poll-interval-ms 25 --max-wait-ms 2000 finishes the snapshot.
    const resumeCmd = [
      'dist/cli.js', 'resume', '--provider', 'bright-data', '--checkpoint', checkpoint,
      '--account', 'synthetic', '--dataset', DATASET,
      '--confirm', '--wait', '--poll-interval-ms', '25', '--max-wait-ms', '2000',
    ];
    const slice2 = guarded(dir, resumeCmd, 'running-then-ready');
    assert.equal(slice2.status, 0, slice2.stderr + slice2.stdout);
    const out2 = JSON.parse(slice2.stdout);
    assert.equal(out2.command, 'resume');
    assert.equal(out2.reason, 'submission-limit');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
