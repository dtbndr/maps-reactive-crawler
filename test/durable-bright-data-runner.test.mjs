import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DurableState } from '../dist/durable-state.js';
import { createTraversal, markUncertain } from '../dist/traversal.js';
import { submitDurableBrightData, runSyntheticBrightData } from '../dist/durable-bright-data-submission.js';

const binding = { version: 2, mode: 'bright-data', keyword: 'pizza', country: 'GB', zoom: 14, limitPerInput: 10 };
const bounds = () => ({ requestMilliseconds: 1000, activeUntil: Date.now() + 10000, maxObservations: 1, observationDeadline: Date.now() + 10000 });
test('connected runner dispatches seed and expanded neighbor with durable IDs', async () => {
 const dir = mkdtempSync(join(tmpdir(), 'runner-')); const path = join(dir, 'state.db');
 try {
  DurableState.createBound(path, binding, createTraversal({ seed: { latitude: 51, longitude: -1 }, spacing: 1000, area: { type: 'radius', radius: 2000 } }, { cells: 2, submissions: 2, activeTime: 10000 }));
  const state = DurableState.openBound(path, binding); const requests = [];
  const checkpoint = () => { const db = new DatabaseSync(path, { readOnly: true }); try { return JSON.parse(db.prepare('SELECT payload FROM traversal WHERE id=1').get().payload); } finally { db.close(); } };
  try {
   const result = await runSyntheticBrightData(state, {
    submit: async request => { const a = checkpoint().attempts.at(-1); assert.equal(a.status, 'dispatched'); requests.push(request.body.input[0]); return { status: 202, body: { snapshot_id: `id-${requests.length}` } }; },
    observe: async id => { assert.equal(checkpoint().attempts.at(-1).knownId, id); return { status: 200, body: { status: 'ready' } }; },
    retrieve: async id => ({ status: 200, body: id === 'id-1' ? [{ name: 'Synthetic', place_id: 'one' }] : [] }),
   }, bounds());
   assert.equal(requests.length, 2); assert.equal(requests[0].lat, 51); assert.notEqual(requests[1].lat, 51); assert.equal(requests[1].long, -1);
   assert.equal(state.readTraversal().candidates[0].id, 'one'); assert.ok(result.reason);
  } finally { state.close(); }
 } finally { rmSync(dir, { recursive: true, force: true }); }
});
test('runner cutoff isolates late observation and resumes its ID after budget increase', async () => {
 const dir = mkdtempSync(join(tmpdir(), 'runner-cutoff-')); const path = join(dir, 'state.db');
 let state;
 try {
  DurableState.createBound(path, binding, createTraversal({ seed: { latitude: 51, longitude: -1 }, spacing: 1000, area: { type: 'radius', radius: 2000 } }, { cells: 2, submissions: 2, activeTime: 80 }));
  state = DurableState.openBound(path, binding);
  let sends = 0, observes = 0, retrieves = 0, now = 0, beforeObservation;
  const pending = Promise.withResolvers();
  const clock = { monotonicNow: () => now };
  const transport = {
   submit: async () => { sends++; return { status: 202, body: { snapshot_id: 'cutoff-id' } }; },
   observe: async id => { observes++; assert.equal(id, 'cutoff-id'); beforeObservation = state.readTraversal().activeTime; now = 120; return pending.promise; },
   retrieve: async () => { retrieves++; return { status: 200, body: [{ name: 'Late', place_id: 'late' }] }; },
  };
  const started = Date.now();
  await runSyntheticBrightData(state, transport, bounds(), clock);
  assert.ok(Date.now() - started < 2000, 'hung observation must be bounded');
  const stopped = state.readTraversal();
  assert.equal(stopped.activeTime, beforeObservation + 120, 'actual elapsed must not be clamped');
  assert.equal(stopped.activeInterval, false); assert.equal(stopped.attempts[0].knownId, 'cutoff-id');
  assert.equal(stopped.attempts[0].observationDisposition, 'stopped');
  assert.ok(stopped.gaps.some(g => g.cause === 'uncertain' && g.status === 'unresolved'));
  assert.equal(sends, 1); assert.equal(observes, 1); assert.equal(retrieves, 0);
  pending.resolve({ status: 200, body: { status: 'ready' } }); await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(state.readTraversal(), stopped); assert.equal(retrieves, 0); assert.equal(sends, 1);
  state.close(); state = DurableState.openBound(path, binding);
  assert.equal(state.readTraversal().recoveryPending, false);
  state.transitionTraversal(s => ({ ...s, limits: { ...s.limits, activeTime: 1000 } }));
  await runSyntheticBrightData(state, { ...transport, observe: async id => { observes++; assert.equal(id, 'cutoff-id'); return { status: 200, body: { status: 'ready' } }; }, retrieve: async id => { retrieves++; assert.equal(id, 'cutoff-id'); return { status: 200, body: [] }; } }, bounds(), clock);
  assert.equal(sends, 1); assert.equal(observes, 2); assert.equal(retrieves, 1);
  assert.equal(state.readTraversal().cells['0,0'].outcome, 'empty');
 } finally { state?.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('runner reopens known stopped ID without another submission', async () => {
 const dir = mkdtempSync(join(tmpdir(), 'runner-resume-')); const path = join(dir, 'state.db');
 try {
  DurableState.createBound(path, binding, createTraversal({ seed: { latitude: 51, longitude: -1 }, spacing: 1000, area: { type: 'radius', radius: 2000 } }, { cells: 1, submissions: 1, activeTime: 10000 }));
  let state = DurableState.openBound(path, binding); let sends = 0;
  const transport = { submit: async () => { sends++; return { status: 202, body: { snapshot_id: 'known' } }; }, observe: async () => new Promise(() => {}), retrieve: async () => { throw Error('unexpected'); } };
  await submitDurableBrightData(state, transport, bounds());
  state.transitionTraversal(s => { const parked = markUncertain(s, '0,0', 'isolated', 'known'); return { ...parked, attempts: parked.attempts.map(a => ({ ...a, observationDisposition: 'stopped' })) }; });
  assert.equal(sends, 1); assert.equal(state.readTraversal().attempts[0].knownId, 'known'); state.close();
  state = DurableState.openBound(path, binding);
  try {
   await runSyntheticBrightData(state, { ...transport, observe: async id => { assert.equal(id, 'known'); return { status: 200, body: { status: 'ready' } }; }, retrieve: async () => ({ status: 200, body: [] }) }, bounds());
   assert.equal(sends, 1); assert.equal(state.readTraversal().cells['0,0'].outcome, 'empty');
  } finally { state.close(); }
 } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('stopped known ID resumes nonready then reopens and retrieves ready without resubmission', async () => {
 const dir = mkdtempSync(join(tmpdir(), 'runner-pending-recovery-')); const path = join(dir, 'state.db'); let state;
 try {
  DurableState.createBound(path, binding, createTraversal({ seed: { latitude: 51, longitude: -1 }, spacing: 1000, area: { type: 'radius', radius: 2000 } }, { cells: 1, submissions: 1, activeTime: 10000 }));
  state = DurableState.openBound(path, binding); let sends = 0, observes = 0, retrieves = 0;
  const transport = { submit: async () => { sends++; return { status: 202, body: { snapshot_id: 'known' } }; }, observe: async id => { observes++; assert.equal(id, 'known'); return { status: 200, body: { status: observes === 1 ? 'running' : 'ready' } }; }, retrieve: async id => { retrieves++; assert.equal(id, 'known'); return { status: 200, body: [] }; } };
  await submitDurableBrightData(state, transport, bounds());
  state.transitionTraversal(s => { const parked = markUncertain(s, '0,0', 'isolated', 'known'); return { ...parked, attempts: parked.attempts.map(a => ({ ...a, observationDisposition: 'stopped' })) }; });
  const pending = await runSyntheticBrightData(state, transport, { ...bounds(), maxObservations: 3 });
  assert.equal(pending.reason, 'observation-pending'); assert.equal(observes, 1); assert.equal(retrieves, 0); assert.equal(sends, 1);
  assert.equal(state.readTraversal().attempts[0].knownId, 'known'); assert.equal(state.readTraversal().attempts[0].status, 'observing');
  assert.equal(state.readTraversal().gaps.filter(g => g.status === 'unresolved').length, 0);
  state.close(); state = DurableState.openBound(path, binding);
  await runSyntheticBrightData(state, transport, bounds());
  assert.equal(sends, 1); assert.equal(observes, 2); assert.equal(retrieves, 1); assert.equal(state.readTraversal().cells['0,0'].outcome, 'empty');
 } finally { state?.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('nonready response after active time expires retains stopped ID and gap', async () => {
 const dir = mkdtempSync(join(tmpdir(), 'runner-pending-cutoff-')); const path = join(dir, 'state.db'); let state;
 try {
  DurableState.createBound(path, binding, createTraversal({ seed: { latitude: 51, longitude: -1 }, spacing: 1000, area: { type: 'radius', radius: 2000 } }, { cells: 1, submissions: 1, activeTime: 100 }));
  state = DurableState.openBound(path, binding); let now = 0, retrievals = 0;
  const result = await runSyntheticBrightData(state, { submit: async () => ({ status: 202, body: { snapshot_id: 'known' } }), observe: async () => { now = 200; return { status: 200, body: { status: 'running' } }; }, retrieve: async () => { retrievals++; throw Error('early'); } }, bounds(), { monotonicNow: () => now });
  assert.notEqual(result.reason, 'observation-pending'); assert.equal(retrievals, 0); assert.equal(state.readTraversal().attempts[0].observationDisposition, 'stopped'); assert.equal(state.readTraversal().attempts[0].knownId, 'known');
 } finally { state?.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('nonready response after observation deadline retains stopped ID and gap', async t => {
 const dir = mkdtempSync(join(tmpdir(), 'runner-deadline-')); const path = join(dir, 'state.db'); let state;
 try {
  t.mock.timers.enable({ apis: ['Date'], now: 100000 });
  DurableState.createBound(path, binding, createTraversal({ seed: { latitude: 51, longitude: -1 }, spacing: 1000, area: { type: 'radius', radius: 2000 } }, { cells: 1, submissions: 1, activeTime: 10000 }));
  state = DurableState.openBound(path, binding); let retrievals = 0;
  const result = await runSyntheticBrightData(state, { submit: async () => ({ status: 202, body: { snapshot_id: 'known' } }), observe: async () => { t.mock.timers.setTime(100100); return { status: 200, body: { status: 'starting' } }; }, retrieve: async () => { retrievals++; throw Error('early'); } }, { ...bounds(), observationDeadline: 100100 }, { monotonicNow: () => 0 });
  const s = state.readTraversal(); assert.notEqual(result.reason, 'observation-pending'); assert.equal(retrievals, 0); assert.equal(s.attempts[0].observationDisposition, 'stopped'); assert.equal(s.attempts[0].knownId, 'known'); assert.equal(s.activeInterval, false); assert.equal(s.candidates.length, 0); assert.equal(s.queue.length, 0);
 } finally { state?.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('ambiguous or unrelated unresolved gaps block stopped-ID recovery without mutation', async () => {
 for (const variant of ['duplicate', 'unrelated', 'tagged']) {
  const dir = mkdtempSync(join(tmpdir(), 'runner-ambiguous-gap-')); const path = join(dir, 'state.db'); let state;
  try {
   DurableState.createBound(path, binding, createTraversal({ seed: { latitude: 51, longitude: -1 }, spacing: 1000, area: { type: 'radius', radius: 2000 } }, { cells: 1, submissions: 1, activeTime: 10000 }));
   state = DurableState.openBound(path, binding);
   const transport = { submit: async () => ({ status: 202, body: { snapshot_id: 'known' } }), observe: async () => { throw Error('unexpected observation'); }, retrieve: async () => { throw Error('unexpected retrieval'); } };
   await submitDurableBrightData(state, transport, bounds());
   state.transitionTraversal(s => { const parked = markUncertain(s, '0,0', 'isolated', 'known'); return { ...parked, gaps: variant === 'tagged' ? [{ ...parked.gaps[0], id: 'unrelated-gap' }] : [...parked.gaps, variant === 'duplicate' ? { ...parked.gaps[0] } : { cellKey: '0,0', cause: 'partial', scope: 'isolated', status: 'unresolved' }], attempts: parked.attempts.map(a => ({ ...a, observationDisposition: 'stopped' })) }; });
   const before = state.readTraversal(); assert.equal((await runSyntheticBrightData(state, transport, bounds())).reason, 'gap'); assert.deepEqual(state.readTraversal(), before);
  } finally { state?.close(); rmSync(dir, { recursive: true, force: true }); }
 }
});

test('prior clean cap-hit partial gap on another cell does not block stopped-ID recovery', async () => {
 const dir = mkdtempSync(join(tmpdir(), 'runner-cap-then-cutoff-')); const path = join(dir, 'state.db'); let state;
 const capBinding = { ...binding, limitPerInput: 1 };
 try {
  DurableState.createBound(path, capBinding, createTraversal({ seed: { latitude: 51, longitude: -1 }, spacing: 1000, area: { type: 'radius', radius: 2000 } }, { cells: 2, submissions: 2, activeTime: 10000 }));
  state = DurableState.openBound(path, capBinding);
  let submits = 0, observes = 0;
  const transport = {
   submit: async () => { submits++; return { status: 202, body: { snapshot_id: `job-${submits}` } }; },
   observe: async id => { observes++; return { status: 200, body: { status: id === 'job-1' ? 'ready' : 'running' } }; },
   retrieve: async id => ({ status: 200, body: id === 'job-1' ? [{ name: 'Seed', place_id: 'p1', lat: 51, lon: -1 }] : [{ name: 'Neighbor', place_id: 'p2', lat: 51.009, lon: -1 }] }),
  };
  const first = await runSyntheticBrightData(state, transport, bounds());
  assert.equal(first.reason, 'observation-pending');
  assert.equal(submits, 2);
  state.transitionTraversal(s => { const parked = markUncertain(s, '0,1', 'isolated', 'job-2'); return { ...parked, attempts: parked.attempts.map(a => a.cellKey === '0,1' ? { ...a, observationDisposition: 'stopped' } : a) }; });
  const recovered = await runSyntheticBrightData(state, { ...transport, observe: async () => { observes++; return { status: 200, body: { status: 'ready' } }; } }, bounds());
  assert.equal(recovered.reason, 'submission-limit');
  assert.equal(submits, 2);
  assert.equal(state.readTraversal().cells['0,0'].outcome, 'partial');
  assert.equal(state.readTraversal().cells['0,1'].outcome, 'partial');
  assert.equal(state.readTraversal().candidates.length, 2);
 } finally { state?.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('submitDurableBrightData debits activeTime from injected monotonic clock', async () => {
 const dir = mkdtempSync(join(tmpdir(), 'submit-clock-')); const path = join(dir, 'state.db'); let state;
 try {
  DurableState.createBound(path, binding, createTraversal({ seed: { latitude: 51, longitude: -1 }, spacing: 1000, area: { type: 'radius', radius: 2000 } }, { cells: 1, submissions: 1, activeTime: 1000 }));
  state = DurableState.openBound(path, binding);
  let now = 100;
  await submitDurableBrightData(state, {
   submit: async () => {
    await new Promise(resolve => setTimeout(resolve, 30));
    now = 105;
    return { status: 202, body: { snapshot_id: 'clock-id' } };
   },
  }, bounds(), { monotonicNow: () => now });
  assert.equal(state.readTraversal().activeTime, 5);
  assert.equal(state.readTraversal().attempts[0].knownId, 'clock-id');
 } finally { state?.close(); rmSync(dir, { recursive: true, force: true }); }
});
