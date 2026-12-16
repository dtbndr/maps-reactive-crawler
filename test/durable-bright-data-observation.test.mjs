import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DurableState } from '../dist/durable-state.js';
import { createTraversal } from '../dist/traversal.js';
import { submitDurableBrightData, observeDurableBrightData, runSyntheticBrightData } from '../dist/durable-bright-data-submission.js';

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

for (const scenario of ['unknown', 'error', 'observation timeout', 'retrieval timeout', 'partial']) test(`${scenario} retains ID and gap without resending or expansion`, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'observation-gap-')), path = join(dir, 'state.db');
  DurableState.createBound(path, binding, createTraversal({ seed: { latitude: 51, longitude: -1 }, spacing: 1000, area: { type: 'radius', radius: 2000 } }, { cells: 5, submissions: 5, activeTime: 10000 }));
  const state = DurableState.openBound(path, binding); let sends = 0, retrieves = 0, release;
  try {
    await submitDurableBrightData(state, { submit: async () => { sends++; return { status: 202, body: { snapshot_id: 'id' } }; } }, { requestMilliseconds: 1000, activeUntil: Date.now() + 5000 });
    await observeDurableBrightData(state, { observe: async () => {
      if (scenario === 'error') throw Error('synthetic');
      if (scenario === 'observation timeout') return new Promise(resolve => { release = resolve; });
      return { status: 200, body: { status: scenario === 'unknown' ? 'unknown' : 'ready' } };
    }, retrieve: async () => { retrieves++; if (scenario === 'retrieval timeout') return new Promise(resolve => { release = resolve; }); return { status: 200, body: [{ name: 'valid', place_id: 'p' }, {}] }; } }, { requestMilliseconds: 20, activeUntil: Date.now() + 1000, observationDeadline: Date.now() + 1000, maxObservations: 2 });
    const s = state.readTraversal(); assert.equal(s.attempts.at(-1).knownId, 'id'); assert.equal(s.attempts.at(-1).status, scenario === 'partial' ? 'observed' : 'uncertain'); assert.equal(s.cells['0,0'].outcome, scenario === 'partial' ? 'partial' : 'parked'); assert.ok(s.gaps.some(g => g.status === 'unresolved')); assert.equal(s.queue.length, 0); assert.equal(sends, 1); assert.equal(retrieves, ['retrieval timeout', 'partial'].includes(scenario) ? 1 : 0); assert.equal(s.activeInterval, false);
    if (release) { release({ status: 200, body: scenario === 'observation timeout' ? { status: 'ready' } : [{ name: 'late', place_id: 'p' }] }); await new Promise(resolve => setTimeout(resolve, 5)); assert.equal(state.readTraversal().cells['0,0'].outcome, 'parked'); }
  } finally { state.close(); rmSync(dir, { recursive: true, force: true }); }
});

const retryAfterBounds = () => ({ requestMilliseconds: 1000, activeUntil: Date.now() + 10000, maxObservations: 1, observationDeadline: Date.now() + 10000 });

for (const delay of ['60', '0']) test(`durable retry-after ${delay} resumes safely`, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'retry-after-')); const path = join(dir, 'state.db'); let state;
  try {
    DurableState.createBound(path, binding, createTraversal({ seed: { latitude: 51, longitude: -1 }, spacing: 1000, area: { type: 'radius', radius: 2000 } }, { cells: 1, submissions: 1, activeTime: 10000 }));
    let sends = 0, observations = 0, now = 1000000;
    const clock = { monotonicNow: () => 0, wallNow: () => now };
    const transport = { submit: async () => { sends++; return { status: 202, body: { snapshot_id: 'known' }, retryAfter: delay }; }, observe: async id => { assert.equal(id, 'known'); observations++; return { status: 200, body: { status: 'ready' } }; }, retrieve: async () => ({ status: 200, body: [] }) };
    state = DurableState.openBound(path, binding);
    await runSyntheticBrightData(state, transport, retryAfterBounds(), clock);
    if (delay === '60') {
      assert.equal(observations, 0); assert.equal(state.readTraversal().attempts[0].knownId, 'known');
      state.close(); state = DurableState.openBound(path, binding);
      now += 30000; assert.equal((await runSyntheticBrightData(state, transport, retryAfterBounds(), clock)).reason, 'retry-after-pending');
      assert.equal(observations, 0);
      now -= 1; assert.equal((await runSyntheticBrightData(state, transport, retryAfterBounds(), clock)).reason, 'retry-after-pending');
      now = NaN; assert.equal((await runSyntheticBrightData(state, transport, retryAfterBounds(), clock)).reason, 'retry-after-pending');
      assert.equal(observations, 0); now = 1030000;
      now += 30000; await runSyntheticBrightData(state, transport, retryAfterBounds(), clock);
    }
    assert.equal(observations, 1); assert.equal(sends, 1);
  } finally { state?.close(); rmSync(dir, { recursive: true, force: true }); }
});

for (const [label, delay, initial] of [['overflow', '9007199254740991', 1000000], ['invalid-clock', '60', NaN]]) test(`retry-after ${label} preserves ID and fails closed`, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'retry-invalid-')); const path = join(dir, 'state.db'); let state;
  try {
    DurableState.createBound(path, binding, createTraversal({ seed: { latitude: 51, longitude: -1 }, spacing: 1000, area: { type: 'radius', radius: 2000 } }, { cells: 1, submissions: 1, activeTime: 10000 }));
    let sends = 0, observations = 0, now = initial;
    const clock = { monotonicNow: () => 0, wallNow: () => now };
    const transport = { submit: async () => { sends++; return { status: 202, body: { snapshot_id: 'known' }, retryAfter: delay }; }, observe: async () => { observations++; return { status: 200, body: { status: 'ready' } }; }, retrieve: async () => ({ status: 200, body: [] }) };
    state = DurableState.openBound(path, binding);
    assert.equal((await runSyntheticBrightData(state, transport, retryAfterBounds(), clock)).reason, 'retry-after-pending');
    state.close(); state = DurableState.openBound(path, binding); now = 2000000;
    assert.equal((await runSyntheticBrightData(state, transport, retryAfterBounds(), clock)).reason, 'retry-after-pending');
    assert.equal(state.readTraversal().attempts[0].knownId, 'known'); assert.equal(sends, 1); assert.equal(observations, 0);
  } finally { state?.close(); rmSync(dir, { recursive: true, force: true }); }
});

for (const header of ['Wed, 21 Oct 2015 07:28:00 GMT', 'unsupported-value']) test(`unsupported submission Retry-After is durably blocked: ${header}`, async () => {
  const { createBrightDataHttpCandidate } = await import('../dist/bright-data-http-candidate.js');
  const dir = mkdtempSync(join(tmpdir(), 'retry-unsupported-')); const path = join(dir, 'state.db'); let state;
  try {
    DurableState.createBound(path, binding, createTraversal({ seed: { latitude: 51, longitude: -1 }, spacing: 1000, area: { type: 'radius', radius: 2000 } }, { cells: 1, submissions: 1, activeTime: 10000 }));
    const calls = [];
    const transport = createBrightDataHttpCandidate('synthetic-key', 1000, async (url, init) => {
      calls.push([String(url), init.method]);
      return new Response(JSON.stringify({ snapshot_id: 'known' }), { status: 202, headers: { 'retry-after': header } });
    });
    state = DurableState.openBound(path, binding);
    const first = await runSyntheticBrightData(state, transport, retryAfterBounds());
    assert.equal(first.reason, 'invalid-retry-after');
    assert.equal(state.readTraversal().attempts[0].knownId, 'known');
    assert.ok(!JSON.stringify(state.readTraversal()).includes(header));
    state.close(); state = DurableState.openBound(path, binding);
    assert.equal((await runSyntheticBrightData(state, transport, retryAfterBounds())).reason, 'invalid-retry-after');
    assert.equal(calls.length, 1);
  } finally { state?.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('persisted unsupported retry block prevents all provider actions after reopen', async () => {
  const { admitNextCell, reserveSubmission, dispatchSubmission, markUncertain } = await import('../dist/traversal.js');
  const dir = mkdtempSync(join(tmpdir(), 'retry-block-reopen-')); const path = join(dir, 'state.db'); let state;
  try {
    DurableState.createBound(path, binding, createTraversal({ seed: { latitude: 51, longitude: -1 }, spacing: 1000, area: { type: 'radius', radius: 2000 } }, { cells: 2, submissions: 2, activeTime: 10000 }));
    state = DurableState.openBound(path, binding);
    state.transitionTraversal(s => { s = admitNextCell(s); const key = Object.keys(s.cells).find(k => s.cells[k].outcome === 'running'); s = reserveSubmission(s, key); s = dispatchSubmission(s, key); s = markUncertain(s, key, 'isolated', 'known'); return { ...s, attempts: s.attempts.map(a => ({ ...a, observationDisposition: 'stopped', submissionBlockReason: 'invalid-retry-after' })) }; });
    state.close(); state = DurableState.openBound(path, binding);
    const calls = []; const transport = { submit: async () => { calls.push('submit'); throw Error('unexpected submit'); }, observe: async () => { calls.push('observe'); throw Error('unexpected observe'); }, retrieve: async () => { calls.push('retrieve'); throw Error('unexpected retrieve'); } };
    await runSyntheticBrightData(state, transport, retryAfterBounds());
    assert.deepEqual(calls, []);
    await assert.rejects(observeDurableBrightData(state, transport, retryAfterBounds()), /blocked/);
    await assert.rejects(submitDurableBrightData(state, transport, retryAfterBounds()), /blocked/);
    assert.deepEqual(calls, []);
  } finally { state?.close(); rmSync(dir, { recursive: true, force: true }); }
});

for (const delay of [undefined, '0', '60']) test(`actual HTTP adapter retry-after ${delay ?? 'absent'} preserves supported behavior`, async () => {
  const { createBrightDataHttpCandidate } = await import('../dist/bright-data-http-candidate.js');
  const dir = mkdtempSync(join(tmpdir(), 'retry-adapter-control-')); const path = join(dir, 'state.db'); let state;
  try {
    DurableState.createBound(path, binding, createTraversal({ seed: { latitude: 51, longitude: -1 }, spacing: 1000, area: { type: 'radius', radius: 2000 } }, { cells: 1, submissions: 1, activeTime: 10000 }));
    let now = 1000000; const calls = [];
    const clock = { monotonicNow: () => 0, wallNow: () => now };
    const transport = createBrightDataHttpCandidate('synthetic-key', 1000, async (url, init) => {
      calls.push([new URL(url).pathname, init.method]);
      const response = init.method === 'POST' ? { snapshot_id: 'known' } : String(url).includes('/progress/') ? { status: 'ready' } : [];
      return new Response(JSON.stringify(response), { status: init.method === 'POST' ? 202 : 200, headers: init.method === 'POST' && delay !== undefined ? { 'retry-after': delay } : {} });
    });
    state = DurableState.openBound(path, binding); await runSyntheticBrightData(state, transport, retryAfterBounds(), clock);
    state.close(); state = DurableState.openBound(path, binding);
    if (delay === '60') {
      assert.equal(calls.length, 1); now += 30000;
      assert.equal((await runSyntheticBrightData(state, transport, retryAfterBounds(), clock)).reason, 'retry-after-pending');
      assert.equal(calls.length, 1); now += 30000;
      await runSyntheticBrightData(state, transport, retryAfterBounds(), clock);
    }
    assert.deepEqual(calls.map(c => c[1]), ['POST', 'GET', 'GET']);
  } finally { state?.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('missing retry deadline remains pending after reopen without provider calls', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'retry-missing-deadline-')); const path = join(dir, 'state.db'); let state;
  try {
    DurableState.createBound(path, binding, createTraversal({ seed: { latitude: 51, longitude: -1 }, spacing: 1000, area: { type: 'radius', radius: 2000 } }, { cells: 1, submissions: 1, activeTime: 10000 }));
    const calls = []; const transport = { submit: async () => { calls.push('submit'); return { status: 202, body: { snapshot_id: 'known' }, retryAfter: '60' }; }, observe: async () => { calls.push('observe'); throw Error('unexpected'); }, retrieve: async () => { calls.push('retrieve'); throw Error('unexpected'); } };
    state = DurableState.openBound(path, binding); await runSyntheticBrightData(state, transport, retryAfterBounds(), { monotonicNow: () => 0, wallNow: () => NaN });
    state.close(); state = DurableState.openBound(path, binding);
    assert.equal((await runSyntheticBrightData(state, transport, retryAfterBounds(), { monotonicNow: () => 0, wallNow: () => 2000000 })).reason, 'retry-after-pending');
    assert.deepEqual(calls, ['submit']);
  } finally { state?.close(); rmSync(dir, { recursive: true, force: true }); }
});
