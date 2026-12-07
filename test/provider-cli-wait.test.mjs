import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { previewProviderInvocation } from '../dist/provider-preview.js';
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

test('--wait is rejected on status and on fixture start', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cli-wait-reject-'));
  try {
    const status = guarded(dir, ['dist/cli.js', 'status', '--checkpoint', join(dir, 'checkpoint'), '--wait']);
    assert.equal(status.status, 1); assert.match(status.stderr, /Unknown option: --wait/);
    const fixture = guarded(dir, ['dist/cli.js', 'start', '--fixture', join(dir, 'fixture.json'), '--checkpoint', join(dir, 'checkpoint'), '--wait']);
    assert.equal(fixture.status, 1); assert.match(fixture.stderr, /Unknown option: --wait/);
    assert.equal(existsSync(join(dir, 'checkpoint')), false); assert.equal(fixture.networkCalled, false);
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

test('providerNextStep maps all 10 runner stop reasons and unknown fallback to concise, deterministic, secret-free strings', () => {
  const knownReasons = [
    'exhausted',
    'submission-limit',
    'active-or-observation-limit',
    'retry-after-pending',
    'observation-pending',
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
