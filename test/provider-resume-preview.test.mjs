import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DurableState } from '../dist/durable-state.js';
import { createTraversal } from '../dist/traversal.js';
import { effectiveResumeLimits, previewProviderResume } from '../dist/provider-preview.js';
import { runSyntheticBrightData } from '../dist/durable-bright-data-submission.js';
import { status } from '../dist/operator.js';

const geometry = { seed: { latitude: 51, longitude: -1 }, spacing: 1000, area: { type: 'radius', radius: 2000 } };
const limits = { cells: 5, submissions: 5, activeTime: 10000 };
const binding = { version: 2, mode: 'bright-data', keyword: 'cafe', country: 'GB', zoom: 15, limitPerInput: 20 };
function withDb(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'resume-preview-')); const path = join(dir, 'checkpoint.db');
  try { DurableState.createBound(path, binding, createTraversal(geometry, limits)); fn(path); } finally { rmSync(dir, { recursive: true, force: true }); }
}
function rows(path) { const db = new DatabaseSync(path, { readOnly: true }); try { return ['checkpoint', 'operator_binding', 'traversal', 'owner'].map(t => db.prepare(`SELECT * FROM ${t}`).all()); } finally { db.close(); } }
test('resume preview uses bound state and effective increased limits without mutation', () => withDb(path => {
  const before = rows(path); const result = previewProviderResume(path, { submissions: 9 });
  assert.deepEqual(result.limits, { ...limits, submissions: 9 });
  assert.deepEqual(result.binding, binding); assert.deepEqual(result.geometry, geometry);
  assert.match(result.fingerprint, /^[a-f0-9]{64}$/); assert.deepEqual(result.knownIds, []); assert.deepEqual(result.gaps, []);
  assert.equal(result.authorization, 'not-authorized');
  assert.equal(result.submissionsUsed, 0); assert.equal(result.inFlightObservations, 0);
  assert.notEqual(result.fingerprint, previewProviderResume(path).fingerprint);
  assert.deepEqual(rows(path), before);
}));
test('resume preview counts used submissions and only unresolved known-ID attempts as in flight', () => {
  const dir = mkdtempSync(join(tmpdir(), 'resume-preview-')); const path = join(dir, 'checkpoint.db');
  try {
    const keys = ['0,0', '1,0', '-1,0', '0,1', '0,-1'];
    const attempt = (n, status, knownId) => ({ id: `work:${keys[n]}:attempt:0`, workId: `work:${keys[n]}`, cellKey: keys[n], status, ...(knownId ? { knownId } : {}) });
    const attempts = [attempt(0, 'observed', 'done-1'), attempt(1, 'uncertain', 'open-2'), attempt(2, 'observing', 'open-3'), attempt(3, 'uncertain'), attempt(4, 'confirmed_no_send')];
    const base = createTraversal(geometry, limits);
    const cells = { ...Object.fromEntries(attempts.map(a => [a.cellKey, { outcome: a.status === 'confirmed_no_send' ? 'failed' : 'nonempty' }])) };
    const gaps = [{ cellKey: keys[4], cause: 'failed', scope: 'isolated', status: 'unresolved' }];
    const state = { ...base, queue: [], admitted: keys, submissions: attempts.length, attempts, cells, gaps };
    DurableState.createBound(path, binding, state);
    const before = rows(path); const result = previewProviderResume(path);
    assert.equal(result.knownIds.length, 3);
    assert.equal(result.submissionsUsed, 5);
    assert.equal(result.inFlightObservations, 2);
    assert.deepEqual(rows(path), before);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test('invalid limits and corrupt or fixture bindings fail closed', () => withDb(path => {
  for (const invalid of [{ cells: 5 }, { submissions: 4 }, { activeTime: 1.5 }, { extra: 9 }, null]) assert.throws(() => previewProviderResume(path, invalid));
  const db = new DatabaseSync(path);
  try {
    db.prepare('UPDATE operator_binding SET payload=?').run(JSON.stringify({ ...binding, country: 'bad' }));
    assert.throws(() => previewProviderResume(path), /binding/);
    db.prepare('UPDATE operator_binding SET payload=?').run(JSON.stringify(binding));
    db.prepare('UPDATE traversal SET payload=?').run('{bad');
    assert.throws(() => previewProviderResume(path));
    db.prepare('UPDATE operator_binding SET payload=?').run(JSON.stringify({ version: 1, fixtureIdentity: 'a'.repeat(64) }));
    assert.throws(() => previewProviderResume(path));
  } finally { db.close(); }
}));
test('preview retains known provider ID and actionable gap from a synthetic failure', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'resume-preview-')); const path = join(dir, 'checkpoint.db');
  try {
    let calls = 0;
    const transport = { submit: async () => { calls++; return { status: 202, body: { snapshot_id: 'synthetic-id' } }; }, observe: async () => { calls++; return { status: 200, body: { status: 'ready' } }; }, retrieve: async () => { calls++; return { status: 500, body: {} }; } };
    const bounds = { requestMilliseconds: 1000, activeUntil: Date.now() + 10000, maxObservations: 1, observationDeadline: Date.now() + 10000 };
    DurableState.createBound(path, binding, createTraversal(geometry, limits));
    const state = DurableState.openBound(path, binding);
    try { await runSyntheticBrightData(state, transport, bounds); state.releaseOwner(); } finally { state.close(); }
    const before = rows(path); const count = calls; const preview = previewProviderResume(path);
    assert.equal(preview.knownIds[0].id, 'synthetic-id'); assert.ok(preview.gaps.length > 0);
    assert.equal(calls, count); assert.deepEqual(rows(path), before);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test('preview limits match effective synthetic resume and preview performs no transport', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'resume-preview-')); const path = join(dir, 'checkpoint.db');
  try {
    DurableState.createBound(path, binding, createTraversal(geometry, limits));
    let calls = 0;
    const transport = { submit: async () => { calls++; throw Error('unexpected'); }, observe: async () => { calls++; throw Error('unexpected'); }, retrieve: async () => { calls++; throw Error('unexpected'); } };
    const before = rows(path); const preview = previewProviderResume(path, { submissions: 9 });
    assert.equal(calls, 0); assert.deepEqual(rows(path), before);
    const bounds = { requestMilliseconds: 1000, activeUntil: Date.now() + 10000, maxObservations: 1, observationDeadline: Date.now() + 10000 };
    // Pause the queued checkpoint so resume persists limits without sending.
    const db = new DatabaseSync(path); const row = db.prepare('SELECT payload FROM traversal').get(); const state = JSON.parse(row.payload); state.paused = true; db.prepare('UPDATE traversal SET payload=?').run(JSON.stringify(state)); db.close();
    const updatedPreview = previewProviderResume(path, { submissions: 9 });
    assert.notEqual(preview.fingerprint, updatedPreview.fingerprint);
    const resumedState = DurableState.openBound(path, binding);
    try {
      const current = resumedState.readTraversal();
      resumedState.writeTraversal({ ...current, limits: effectiveResumeLimits(current, { submissions: 9 }) });
      await runSyntheticBrightData(resumedState, transport, bounds);
      resumedState.releaseOwner();
    } finally { resumedState.close(); }
    assert.deepEqual(status({ checkpoint: path }).limits, updatedPreview.limits); assert.equal(calls, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('guarded acquisition rejects stale state without writes and accepts unchanged preview', () => withDb(path => {
  const requested = { submissions: 9 };
  const preview = previewProviderResume(path, requested);
  const db = new DatabaseSync(path);
  const state = JSON.parse(db.prepare('SELECT payload FROM traversal').get().payload);
  state.paused = true;
  db.prepare('UPDATE traversal SET payload=?').run(JSON.stringify(state)); db.close();
  const before = rows(path);
  assert.throws(() => DurableState.openProviderGuarded(path, binding, requested, preview.fingerprint), /stale/i);
  assert.deepEqual(rows(path), before);
  for (const fingerprint of ['', 'a'.repeat(63), null]) {
    assert.throws(() => DurableState.openProviderGuarded(path, binding, requested, fingerprint));
    assert.deepEqual(rows(path), before);
  }
  const fresh = previewProviderResume(path, requested);
  assert.throws(() => DurableState.openProviderGuarded(path, binding, { submissions: 10 }, fresh.fingerprint), /stale/i);
  assert.throws(() => DurableState.openProviderGuarded(path, { ...binding, keyword: 'other' }, requested, fresh.fingerprint), /binding/i);
  assert.deepEqual(rows(path), before);
  const acquired = DurableState.openProviderGuarded(path, binding, requested, fresh.fingerprint);
  assert.deepEqual(acquired.providerBinding(), binding); acquired.close();
}));
test('guard detects checkpoint and owner changes before recovery writes', () => withDb(path => {
  for (const mutate of [
    db => db.prepare('UPDATE checkpoint SET payload=?').run(JSON.stringify({ version: 1, work: [], observations: ['changed'], gaps: [] })),
    db => db.prepare('INSERT INTO owner VALUES(1, ?)').run(2147483647),
  ]) {
    const preview = previewProviderResume(path);
    const db = new DatabaseSync(path); mutate(db); db.close();
    const before = rows(path);
    assert.throws(() => DurableState.openProviderGuarded(path, binding, {}, preview.fingerprint), /stale/i);
    assert.deepEqual(rows(path), before);
  }
}));

function withNoCredentialReads(fn) {
  const originalEnv = process.env;
  let reads = 0;
  process.env = new Proxy(originalEnv, {
    get(target, key) {
      if (key === 'BRIGHT_DATA_API_KEY') reads++;
      return Reflect.get(target, key);
    },
  });
  try {
    return fn(() => reads);
  } finally {
    process.env = originalEnv;
  }
}

function withBoundState(state, { ownerPid } = {}, fn) {
  const dir = mkdtempSync(join(tmpdir(), 'resume-preview-recovery-'));
  const path = join(dir, 'checkpoint.db');
  try {
    DurableState.createBound(path, binding, state);
    if (ownerPid !== undefined) {
      const db = new DatabaseSync(path);
      try {
        db.prepare('INSERT INTO owner VALUES(1, ?)').run(ownerPid);
      } finally {
        db.close();
      }
    }
    return fn(path);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function observingKnownIdState(overrides = {}) {
  const base = createTraversal(geometry, limits);
  return {
    ...base,
    queue: [],
    admitted: ['0,0'],
    submissions: 1,
    cells: { '0,0': { outcome: 'running' } },
    attempts: [{ id: 'work:0,0:attempt:0', workId: 'work:0,0', cellKey: '0,0', status: 'observing', knownId: 'snap-0-0' }],
    ...overrides,
  };
}

const DEAD_PID = 2147483647;

test('resume preview classifies clean idle checkpoint as recovery none without mutation or credential reads', () =>
  withDb(path =>
    withNoCredentialReads(getReads => {
      const before = rows(path);
      const preview = previewProviderResume(path);
      assert.equal(preview.recovery, 'none');
      assert.deepEqual(rows(path), before);
      assert.equal(getReads(), 0);
    }),
  ));

test('resume preview classifies clean unowned --no-wait observing checkpoint as recovery none', () =>
  withBoundState(observingKnownIdState({ activeInterval: false, recoveryPending: false }), {}, path =>
    withNoCredentialReads(getReads => {
      const before = rows(path);
      const preview = previewProviderResume(path);
      assert.equal(preview.recovery, 'none');
      assert.deepEqual(rows(path), before);
      assert.equal(getReads(), 0);
    }),
  ));

test('resume preview classifies dead-owner known-snapshot checkpoint with activeInterval true as known-snapshot', () =>
  withBoundState(observingKnownIdState({ activeInterval: true }), { ownerPid: DEAD_PID }, path =>
    withNoCredentialReads(getReads => {
      const before = rows(path);
      const preview = previewProviderResume(path);
      assert.equal(preview.recovery, 'known-snapshot');
      assert.deepEqual(rows(path), before);
      assert.equal(getReads(), 0);
    }),
  ));

test('resume preview classifies dead-owner known-snapshot checkpoint with activeInterval false as known-snapshot', () =>
  withBoundState(observingKnownIdState({ activeInterval: false }), { ownerPid: DEAD_PID }, path =>
    withNoCredentialReads(getReads => {
      const before = rows(path);
      const preview = previewProviderResume(path);
      assert.equal(preview.recovery, 'known-snapshot');
      assert.deepEqual(rows(path), before);
      assert.equal(getReads(), 0);
    }),
  ));

test('resume preview classifies persisted recoveryPending known-snapshot checkpoint as known-snapshot', () =>
  withBoundState(observingKnownIdState({ recoveryPending: true, activeInterval: false }), {}, path =>
    withNoCredentialReads(getReads => {
      const before = rows(path);
      const preview = previewProviderResume(path);
      assert.equal(preview.recovery, 'known-snapshot');
      assert.deepEqual(rows(path), before);
      assert.equal(getReads(), 0);
    }),
  ));

test('resume preview classifies known-snapshot checkpoint with invalid-retry-after submission block as blocked', () =>
  withBoundState(
    observingKnownIdState({
      recoveryPending: true,
      attempts: [{ id: 'work:0,0:attempt:0', workId: 'work:0,0', cellKey: '0,0', status: 'observing', knownId: 'snap-0-0', submissionBlockReason: 'invalid-retry-after' }],
    }),
    {},
    path =>
      withNoCredentialReads(getReads => {
        const before = rows(path);
        const preview = previewProviderResume(path);
        assert.equal(preview.recovery, 'blocked');
        assert.deepEqual(rows(path), before);
        assert.equal(getReads(), 0);
      }),
  ));

test('resume preview classifies pre-ID dispatched crash as blocked', () =>
  withBoundState(
    observingKnownIdState({
      activeInterval: true,
      attempts: [{ id: 'work:0,0:attempt:0', workId: 'work:0,0', cellKey: '0,0', status: 'dispatched' }],
    }),
    { ownerPid: DEAD_PID },
    path =>
      withNoCredentialReads(getReads => {
        const before = rows(path);
        const preview = previewProviderResume(path);
        assert.equal(preview.recovery, 'blocked');
        assert.deepEqual(rows(path), before);
        assert.equal(getReads(), 0);
      }),
  ));

test('resume preview classifies live owner PID checkpoint as blocked', () =>
  withBoundState(observingKnownIdState({ activeInterval: true }), { ownerPid: process.pid }, path =>
    withNoCredentialReads(getReads => {
      const before = rows(path);
      const preview = previewProviderResume(path);
      assert.equal(preview.recovery, 'blocked');
      assert.deepEqual(rows(path), before);
      assert.equal(getReads(), 0);
    }),
  ));

test('resume preview classifies paused interrupted checkpoint as blocked', () =>
  withBoundState(observingKnownIdState({ recoveryPending: true, paused: true }), {}, path =>
    withNoCredentialReads(getReads => {
      const before = rows(path);
      const preview = previewProviderResume(path);
      assert.equal(preview.recovery, 'blocked');
      assert.deepEqual(rows(path), before);
      assert.equal(getReads(), 0);
    }),
  ));

test('resume preview classifies ambiguous interrupted checkpoint with two open attempts as blocked', () =>
  withBoundState(
    observingKnownIdState({
      recoveryPending: true,
      admitted: ['0,0', '0,1'],
      submissions: 2,
      cells: { '0,0': { outcome: 'running' }, '0,1': { outcome: 'running' } },
      attempts: [
        { id: 'work:0,0:attempt:0', workId: 'work:0,0', cellKey: '0,0', status: 'observing', knownId: 'snap-0-0' },
        { id: 'work:0,1:attempt:0', workId: 'work:0,1', cellKey: '0,1', status: 'observing', knownId: 'snap-0-1' },
      ],
    }),
    {},
    path =>
      withNoCredentialReads(getReads => {
        const before = rows(path);
        const preview = previewProviderResume(path);
        assert.equal(preview.recovery, 'blocked');
        assert.deepEqual(rows(path), before);
        assert.equal(getReads(), 0);
      }),
  ));

test('resume preview classifies global-gap interrupted checkpoint as blocked', () =>
  withBoundState(
    observingKnownIdState({
      recoveryPending: true,
      gaps: [{ cellKey: '0,0', cause: 'failed', scope: 'global', status: 'unresolved' }],
    }),
    {},
    path =>
      withNoCredentialReads(getReads => {
        const before = rows(path);
        const preview = previewProviderResume(path);
        assert.equal(preview.recovery, 'blocked');
        assert.deepEqual(rows(path), before);
        assert.equal(getReads(), 0);
      }),
  ));
