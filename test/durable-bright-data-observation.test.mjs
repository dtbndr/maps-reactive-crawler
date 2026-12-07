import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DurableState } from '../dist/durable-state.js';
import { createTraversal } from '../dist/traversal.js';
import { submitDurableBrightData, observeDurableBrightData } from '../dist/durable-bright-data-submission.js';

const binding = { version: 2, mode: 'bright-data', keyword: 'pizza', country: 'GB', zoom: 14, limitPerInput: 10 };
const bounds = () => ({ requestMilliseconds: 1000, activeUntil: Date.now() + 10000 });
async function setup(run) {
  const dir = mkdtempSync(join(tmpdir(), 'observe-provider-')); const path = join(dir, 'state.db');
  DurableState.createBound(path, binding, createTraversal({ seed: { latitude: 51, longitude: -1 }, spacing: 1000, area: { type: 'radius', radius: 2000 } }, { cells: 5, submissions: 5, activeTime: 10000 }));
  let state = DurableState.openBound(path, binding);
  try {
    await submitDurableBrightData(state, { submit: async () => ({ status: 202, body: { snapshot_id: 'stored-id' } }) }, bounds());
    await run(state, path, () => { state.close(); state = DurableState.openBound(path, binding); return state; });
  } finally { state.close(); rmSync(dir, { recursive: true, force: true }); }
}
test('observes the SQLite ID then separately retrieves and durably expands below-cap results', async () => setup(async (state, path) => {
  assert.equal(state.readTraversal().attempts.at(-1).knownId, 'stored-id'); // positive submission control
  let calls = 0, retrieves = 0;
  await observeDurableBrightData(state, { observe: async id => {
    calls++; const db = new DatabaseSync(path, { readOnly: true });
    try { assert.equal(JSON.parse(db.prepare('SELECT payload FROM traversal WHERE id=1').get().payload).attempts.at(-1).knownId, id); } finally { db.close(); }
    return { status: 200, body: { status: 'ready' } };
  }, retrieve: async id => { retrieves++; assert.equal(id, 'stored-id'); return { status: 200, body: [{ name: 'Synthetic', place_id: 'p1' }] }; } }, { ...bounds(), maxObservations: 2, observationDeadline: Date.now() + 5000 });
  assert.equal(calls, 1); assert.equal(retrieves, 1);
  assert.equal(state.readTraversal().cells['0,0'].outcome, 'nonempty');
  assert.equal(state.readTraversal().candidates.length, 1); assert.ok(state.readTraversal().queue.length > 0);
}));
test('cutoff known ID resumes after reopen and budget increase without submission', async t => setup(async (state, path, reopen) => {
  // Freeze wall time until dispatch; the real timer still cuts off the pending observation.
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  let now = 0, observes = 0, retrieves = 0, submits = 0;
  const pending = Promise.withResolvers();
  const transport = { submit: async () => { submits++; throw Error('resubmit'); }, observe: async id => { observes++; assert.equal(id, 'stored-id'); now = 15; return pending.promise; }, retrieve: async () => { retrieves++; throw Error('early retrieval'); } };
  state.transitionTraversal(s => ({ ...s, activeTime: 0, limits: { ...s.limits, activeTime: 10 } }));
  await observeDurableBrightData(state, transport, { ...bounds(), maxObservations: 1, observationDeadline: Date.now() + 5000 }, { monotonicNow: () => now });
  let stopped = state.readTraversal();
  assert.equal(observes, 1);
  assert.equal(stopped.activeTime, 15); assert.equal(stopped.activeInterval, false);
  assert.equal(stopped.attempts.at(-1).knownId, 'stored-id'); assert.equal(stopped.attempts.at(-1).observationDisposition, 'stopped');
  assert.ok(stopped.gaps.some(g => g.status === 'unresolved')); assert.equal(retrieves, 0);
  pending.resolve({ status: 200, body: { status: 'ready' } }); await new Promise(resolve => setImmediate(resolve));
  assert.equal(state.readTraversal().candidates.length, 0); assert.equal(state.readTraversal().queue.length, 0);
  const reopened = reopen();
  assert.throws(() => DurableState.openBound(path, { ...binding, keyword: 'other' }));
  {
    assert.equal(reopened.readTraversal().recoveryPending, false);
    await assert.rejects(observeDurableBrightData(reopened, transport, { ...bounds(), maxObservations: 1, observationDeadline: Date.now() + 5000 }, { monotonicNow: () => now }));
    assert.equal(observes, 1); assert.equal(retrieves, 0); assert.equal(submits, 0);
    reopened.transitionTraversal(s => ({ ...s, limits: { ...s.limits, activeTime: 100 } }));
    await observeDurableBrightData(reopened, { observe: async id => { observes++; assert.equal(id, 'stored-id'); return { status: 200, body: { status: 'ready' } }; }, retrieve: async id => { retrieves++; assert.equal(id, 'stored-id'); return { status: 200, body: [{ name: 'Recovered', place_id: 'recovered' }] }; } }, { ...bounds(), maxObservations: 1, observationDeadline: Date.now() + 5000 }, { monotonicNow: () => now });
    assert.equal(submits, 0); assert.equal(observes, 2); assert.equal(retrieves, 1);
    assert.equal(reopened.readTraversal().candidates[0].id, 'recovered'); assert.equal(reopened.readTraversal().cells['0,0'].outcome, 'nonempty');
  }
}));


for (const progress of ['starting', 'running']) test(`${progress} pauses after one observation without uncertainty`, async () => setup(async state => {
  let calls = 0, retrieves = 0;
  await observeDurableBrightData(state, { observe: async () => { calls++; return { status: 200, body: { status: progress } }; }, retrieve: async () => { retrieves++; throw Error('early retrieval'); } }, { ...bounds(), maxObservations: 3, observationDeadline: Date.now() + 5000 });
  const s = state.readTraversal();
  assert.equal(calls, 1); assert.equal(retrieves, 0); assert.equal(s.activeInterval, false);
  assert.equal(s.attempts.at(-1).knownId, 'stored-id'); assert.equal(s.attempts.at(-1).status, 'observing');
  assert.equal(s.gaps.filter(g => g.status === 'unresolved').length, 0);
  assert.equal(s.candidates.length, 0); assert.equal(s.queue.length, 0);
}));

test('async retrieve persists all 7 optional metadata fields including zero values and omits absent fields', async () => setup(async (state, _path, reopen) => {
  const body = [
    {
      name: 'Async Full',
      place_id: 'p-async-full',
      lat: 51,
      lon: -1,
      address: '  456 Async Rd  ',
      url: 'https://maps.example.test/async-full',
      category: 'Bakery',
      rating: 4.8,
      reviews_count: 85,
      phone_number: '+44 20 7946 0001',
      open_website: 'https://async.example.test',
    },
    {
      name: 'Async Zero',
      place_id: 'p-async-zero',
      rating: 0,
      reviews_count: 0,
    },
  ];
  await observeDurableBrightData(state, {
    observe: async () => ({ status: 200, body: { status: 'ready' } }),
    retrieve: async () => ({ status: 200, body }),
  }, { ...bounds(), maxObservations: 2, observationDeadline: Date.now() + 5000 });
  const reopened = reopen();
  const [full, zero] = reopened.readTraversal().candidates;
  assert.equal(full.address, '456 Async Rd');
  assert.equal(full.url, 'https://maps.example.test/async-full');
  assert.equal(full.category, 'Bakery');
  assert.equal(full.rating, 4.8);
  assert.equal(full.reviewsCount, 85);
  assert.equal(full.phoneNumber, '+44 20 7946 0001');
  assert.equal(full.website, 'https://async.example.test');
  assert.equal(zero.rating, 0);
  assert.equal(zero.reviewsCount, 0);
  for (const field of ['address', 'url', 'category', 'phoneNumber', 'website']) {
    assert.equal(Object.hasOwn(zero, field), false, `expected absent ${field} to be omitted`);
  }
}));
