import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DurableState } from '../dist/durable-state.js';
import { createTraversal } from '../dist/traversal.js';
import { runSyntheticBrightData, DEFAULT_WAIT_POLL_INTERVAL_MS } from '../dist/durable-bright-data-submission.js';

const binding = { version: 2, mode: 'bright-data', keyword: 'pizza', country: 'GB', zoom: 14, limitPerInput: 10 };
const MAX_TIMER = 2147483647;
const geometry = { seed: { latitude: 51, longitude: -1 }, spacing: 1000, area: { type: 'radius', radius: 2000 } };
const bounds = (extra = {}) => ({ requestMilliseconds: 1000, activeUntil: Date.now() + 1e9, observationDeadline: Date.now() + 1e9, maxObservations: 20, ...extra });

// Fake clocks plus a fake sleep that records its argument and the persisted activeInterval, then advances both clocks.
async function scenario({ cells = 1, submissions = 2, activeTime = 1e8 } = {}, body) {
  const dir = mkdtempSync(join(tmpdir(), 'wait-')); const path = join(dir, 'state.db'); let state;
  try {
    DurableState.createBound(path, binding, createTraversal(geometry, { cells, submissions, activeTime }));
    state = DurableState.openBound(path, binding);
    const ctx = { state, mono: 0, now: 1000000, sleeps: [], intervals: [], sends: 0, observes: 0, retrieves: 0 };
    ctx.clock = { monotonicNow: () => ctx.mono, wallNow: () => ctx.now };
    ctx.sleep = async ms => { ctx.sleeps.push(ms); ctx.intervals.push(state.readTraversal().activeInterval); ctx.mono += ms; ctx.now += ms; };
    ctx.wait = (extra = {}) => ({ pollIntervalMs: 50, sleep: ctx.sleep, ...extra });
    return await body(ctx);
  } finally { state?.close(); rmSync(dir, { recursive: true, force: true }); }
}
const transportFor = (ctx, { retryAfter, progress = () => ({ status: 200, body: { status: 'ready' } }), results = () => [], submitResponse } = {}) => ({
  submit: async () => { ctx.sends++; return submitResponse ? submitResponse() : { status: 202, body: { snapshot_id: `id-${ctx.sends}` }, ...(retryAfter === undefined ? {} : { retryAfter }) }; },
  observe: async () => { ctx.observes++; return progress(ctx.observes); },
  retrieve: async id => { ctx.retrieves++; return { status: 200, body: results(id) }; },
});

test('default wait poll interval is 5000 ms', () => assert.equal(DEFAULT_WAIT_POLL_INTERVAL_MS, 5000));

test('wait sleeps through Retry-After once, then observes and finishes the cell', () => scenario({}, async ctx => {
  const result = await runSyntheticBrightData(ctx.state, transportFor(ctx, { retryAfter: '2' }), bounds({ wait: ctx.wait() }), ctx.clock);
  assert.deepEqual(ctx.sleeps, [2000]);
  assert.deepEqual([ctx.sends, ctx.observes, ctx.retrieves], [1, 1, 1]);
  const stored = ctx.state.readTraversal();
  assert.ok(Object.values(stored.cells).every(c => c.outcome === 'empty'), JSON.stringify(stored.cells));
  assert.equal(result.reason, 'exhausted');
}));

test('wait debits slept time to persisted active time and never holds activeInterval during sleep', () => scenario({}, async ctx => {
  await runSyntheticBrightData(ctx.state, transportFor(ctx, { retryAfter: '2' }), bounds({ wait: ctx.wait() }), ctx.clock);
  assert.deepEqual(ctx.intervals, [false]);
  const stored = ctx.state.readTraversal();
  assert.ok(stored.activeTime >= 2000 && stored.activeTime < 2000 + 1000, `activeTime ${stored.activeTime}`);
  assert.equal(stored.activeInterval, false);
}));

test('wait debits slept time and clears activeInterval even when sleep throws', () => scenario({}, async ctx => {
  const failing = async ms => { ctx.mono += ms; throw new Error('interrupted'); };
  await assert.rejects(runSyntheticBrightData(ctx.state, transportFor(ctx, { retryAfter: '2' }), bounds({ wait: ctx.wait({ sleep: failing }) }), ctx.clock), /interrupted/);
  const stored = ctx.state.readTraversal();
  assert.ok(stored.activeTime >= 2000, `activeTime ${stored.activeTime}`);
  assert.equal(stored.activeInterval, false); assert.equal(stored.attempts[0].knownId, 'id-1'); assert.equal(ctx.observes, 0);
}));

test('wait polls a running snapshot one interval at a time until ready', () => scenario({}, async ctx => {
  const transport = transportFor(ctx, { progress: n => ({ status: 200, body: { status: n < 3 ? 'running' : 'ready' } }) });
  const result = await runSyntheticBrightData(ctx.state, transport, bounds({ wait: ctx.wait({ pollIntervalMs: 50 }) }), ctx.clock);
  assert.deepEqual(ctx.sleeps, [50, 50]); assert.deepEqual(ctx.intervals, [false, false]);
  assert.deepEqual([ctx.observes, ctx.retrieves], [3, 1]); assert.equal(result.reason, 'exhausted');
}));

test('wait stops after exactly maxObservations observations without a final sleep', () => scenario({}, async ctx => {
  const transport = transportFor(ctx, { progress: () => ({ status: 200, body: { status: 'running' } }) });
  const result = await runSyntheticBrightData(ctx.state, transport, bounds({ maxObservations: 3, wait: ctx.wait({ pollIntervalMs: 10 }) }), ctx.clock);
  assert.equal(result.reason, 'observation-pending'); assert.equal(ctx.observes, 3); assert.deepEqual(ctx.sleeps, [10, 10]);
}));

test('maxObservations is one invocation-wide budget across snapshots and cells', () => scenario({ cells: 2, submissions: 2 }, async ctx => {
  const transport = transportFor(ctx, {
    progress: n => ({ status: 200, body: { status: n === 1 ? 'ready' : 'running' } }),
    results: id => id === 'id-1' ? [{ name: 'Synthetic', place_id: 'one' }] : [],
  });
  const result = await runSyntheticBrightData(ctx.state, transport, bounds({ maxObservations: 3, wait: ctx.wait({ pollIntervalMs: 10 }) }), ctx.clock);
  assert.equal(ctx.sends, 2); assert.equal(ctx.observes, 3, 'one shared budget of three observations');
  assert.equal(result.reason, 'observation-pending'); assert.deepEqual(ctx.sleeps, [10], 'one sleep between the second and third observation');
}));

test('wait skips Retry-After sleep when maxObservations is already exhausted and preserves pacing for resume', () => scenario({ cells: 2, submissions: 2 }, async ctx => {
  const transport = transportFor(ctx, {
    submitResponse: () => ctx.sends === 1
      ? { status: 202, body: { snapshot_id: 'id-1' } }
      : { status: 202, body: { snapshot_id: 'id-2' }, retryAfter: '30' },
    results: id => id === 'id-1' ? [{ name: 'Synthetic', place_id: 'one' }] : [],
  });
  const result = await runSyntheticBrightData(ctx.state, transport, bounds({ maxObservations: 1, wait: ctx.wait({ pollIntervalMs: 10 }) }), ctx.clock);
  assert.equal(result.reason, 'observation-pending');
  assert.deepEqual(ctx.sleeps, []);
  assert.equal(ctx.sends, 2);
  assert.equal(ctx.observes, 1);
  const stored = ctx.state.readTraversal();
  assert.ok(stored.activeTime < 30000, `expected zero sleep activeTime debit, got ${stored.activeTime}`);
  const pending = stored.attempts.find(a => a.knownId === 'id-2');
  assert.ok(pending, 'second submission knownId should remain persisted');
  assert.equal(pending.retryAfterNotBeforeEpochMs, 1000000 + 30000);
  // Subsequent resume honors persisted Retry-After pacing without losing the acknowledged snapshot.
  const nonWaitResume = await runSyntheticBrightData(ctx.state, transport, bounds({ maxObservations: 1 }), ctx.clock);
  assert.equal(nonWaitResume.reason, 'retry-after-pending');
  assert.equal(ctx.observes, 1);
  const waitResume = await runSyntheticBrightData(ctx.state, transport, bounds({ maxObservations: 1, wait: ctx.wait({ pollIntervalMs: 10 }) }), ctx.clock);
  assert.equal(waitResume.reason, 'submission-limit');
  assert.deepEqual(ctx.sleeps, [30000]);
  assert.equal(ctx.sends, 2);
  assert.equal(ctx.observes, 2);
}));

// Submits with a long Retry-After through the unchanged default path, leaving a persisted not-before for the wait cases.
async function pendingRetry(ctx, delay = '60') {
  const transport = transportFor(ctx, { retryAfter: delay });
  assert.equal((await runSyntheticBrightData(ctx.state, transport, bounds(), ctx.clock)).reason, 'retry-after-pending');
  return transport;
}

for (const [label, limits, extra, delay] of [
  ['persisted active-time budget', { activeTime: 30000 }, () => ({}), '60'],
  ['activeUntil', {}, () => ({ activeUntil: Date.now() + 30000 }), '60'],
  ['observationDeadline', {}, () => ({ observationDeadline: Date.now() + 30000 }), '60'],
  ['non-finite activeUntil', {}, () => ({ activeUntil: NaN }), '60'],
  ['non-finite observationDeadline', {}, () => ({ observationDeadline: NaN }), '60'],
  ['32-bit timer limit', { activeTime: 1e13 }, () => ({ activeUntil: Date.now() + 1e13, observationDeadline: Date.now() + 1e13 }), '3000000'],
]) test(`wait does not sleep or observe when Retry-After exceeds the budget: ${label}`, () => scenario(limits, async ctx => {
  const transport = await pendingRetry(ctx, delay);
  const result = await runSyntheticBrightData(ctx.state, transport, bounds({ ...extra(), wait: ctx.wait() }), ctx.clock);
  assert.equal(result.reason, 'retry-after-pending'); assert.deepEqual(ctx.sleeps, []); assert.equal(ctx.observes, 0); assert.equal(ctx.sends, 1);
}));

test('wait sleeps through a Retry-After that fits the budget (control for the budget stops)', () => scenario({}, async ctx => {
  const transport = await pendingRetry(ctx, '60');
  await runSyntheticBrightData(ctx.state, transport, bounds({ wait: ctx.wait() }), ctx.clock);
  assert.deepEqual(ctx.sleeps, [60000]); assert.equal(ctx.observes, 1);
}));

for (const [label, limits, extra] of [
  ['persisted active-time budget', { activeTime: 1000 }, () => ({})],
  ['activeUntil', {}, () => ({ activeUntil: Date.now() + 2000 })],
  ['observationDeadline', {}, () => ({ observationDeadline: Date.now() + 2000 })],
]) test(`wait does not sleep when the poll interval is not below the budget: ${label}`, () => scenario(limits, async ctx => {
  const transport = transportFor(ctx, { progress: () => ({ status: 200, body: { status: 'running' } }) });
  const result = await runSyntheticBrightData(ctx.state, transport, bounds({ ...extra(), wait: ctx.wait({ pollIntervalMs: 5000 }) }), ctx.clock);
  assert.equal(result.reason, 'observation-pending'); assert.deepEqual(ctx.sleeps, []); assert.equal(ctx.observes, 1);
}));

test('wait returns immediately on an invalid Retry-After value', () => scenario({}, async ctx => {
  const result = await runSyntheticBrightData(ctx.state, transportFor(ctx, { retryAfter: 'unsupported-value' }), bounds({ wait: ctx.wait() }), ctx.clock);
  assert.equal(result.reason, 'invalid-retry-after'); assert.deepEqual(ctx.sleeps, []); assert.equal(ctx.observes, 0);
}));

test('wait returns immediately on a rate-limited submission', () => scenario({}, async ctx => {
  const transport = transportFor(ctx, { submitResponse: () => ({ status: 429, body: {}, retryAfter: '30' }) });
  const result = await runSyntheticBrightData(ctx.state, transport, bounds({ wait: ctx.wait() }), ctx.clock);
  assert.notEqual(result.reason, 'observation-pending'); assert.deepEqual(ctx.sleeps, []); assert.equal(ctx.observes, 0); assert.equal(ctx.sends, 1);
  assert.equal(result.reason, 'gap');
}));

for (const [label, progress] of [
  ['rate-limited observation', () => ({ status: 429, body: {} })],
  ['server error observation', () => ({ status: 500, body: {} })],
  ['failed snapshot', () => ({ status: 200, body: { status: 'failed' } })],
  ['canceled snapshot', () => ({ status: 200, body: { status: 'canceled' } })],
]) test(`wait returns immediately on a gap: ${label}`, () => scenario({}, async ctx => {
  const result = await runSyntheticBrightData(ctx.state, transportFor(ctx, { progress }), bounds({ wait: ctx.wait() }), ctx.clock);
  assert.equal(result.reason, 'gap'); assert.deepEqual(ctx.sleeps, []); assert.equal(ctx.observes, 1);
}));

test('wait stops without sleeping on an unresolved gap left by an earlier invocation', () => scenario({}, async ctx => {
  const transport = transportFor(ctx, { progress: () => ({ status: 500, body: {} }) });
  assert.equal((await runSyntheticBrightData(ctx.state, transport, bounds(), ctx.clock)).reason, 'gap');
  const result = await runSyntheticBrightData(ctx.state, transport, bounds({ wait: ctx.wait() }), ctx.clock);
  assert.equal(result.reason, 'gap'); assert.deepEqual(ctx.sleeps, []); assert.equal(ctx.observes, 1);
}));

for (const [label, change] of [
  ['NaN', ctx => { ctx.now = NaN; }],
  ['backwards', ctx => { ctx.now -= 1; }],
  ['negative', ctx => { ctx.now = -5; }],
]) test(`wait does not sleep on an invalid wall clock: ${label}`, () => scenario({}, async ctx => {
  const transport = await pendingRetry(ctx);
  change(ctx);
  const result = await runSyntheticBrightData(ctx.state, transport, bounds({ wait: ctx.wait() }), ctx.clock);
  assert.equal(result.reason, 'retry-after-pending'); assert.deepEqual(ctx.sleeps, []); assert.equal(ctx.observes, 0);
}));

for (const interval of [0, -1, NaN, Infinity, MAX_TIMER + 1]) test(`wait rejects an invalid poll interval before any provider call: ${interval}`, () => scenario({}, async ctx => {
  await assert.rejects(runSyntheticBrightData(ctx.state, transportFor(ctx), bounds({ wait: ctx.wait({ pollIntervalMs: interval }) }), ctx.clock), /Invalid wait/);
  assert.equal(ctx.sends, 0); assert.deepEqual(ctx.sleeps, []);
}));

test('wait accepts the maximum timer interval and the default interval when none is given', () => scenario({}, async ctx => {
  const transport = transportFor(ctx, { progress: () => ({ status: 200, body: { status: 'running' } }) });
  const result = await runSyntheticBrightData(ctx.state, transport, bounds({ activeUntil: Date.now() + 1000, wait: ctx.wait({ pollIntervalMs: MAX_TIMER }) }), ctx.clock);
  assert.equal(result.reason, 'observation-pending');
  const stopped = await runSyntheticBrightData(ctx.state, transport, bounds({ activeUntil: Date.now() + DEFAULT_WAIT_POLL_INTERVAL_MS + 1000, maxObservations: 2, wait: { sleep: ctx.sleep } }), ctx.clock);
  assert.equal(stopped.reason, 'observation-pending'); assert.deepEqual(ctx.sleeps, [DEFAULT_WAIT_POLL_INTERVAL_MS]);
}));

test('without wait the runner keeps single-step behavior and never sleeps', () => scenario({}, async ctx => {
  const transport = transportFor(ctx, { retryAfter: '2' });
  assert.equal((await runSyntheticBrightData(ctx.state, transport, bounds(), ctx.clock)).reason, 'retry-after-pending');
  const running = transportFor(ctx, { progress: () => ({ status: 200, body: { status: 'running' } }) });
  ctx.now += 5000;
  assert.equal((await runSyntheticBrightData(ctx.state, running, bounds(), ctx.clock)).reason, 'observation-pending');
  assert.deepEqual(ctx.sleeps, []); assert.equal(ctx.observes, 1);
}));

for (const bad of [0, -1, 1.5, NaN, Infinity, MAX_TIMER + 1]) test(`wait rejects an invalid maxWaitMs before any provider call: ${bad}`, () => scenario({}, async ctx => {
  await assert.rejects(runSyntheticBrightData(ctx.state, transportFor(ctx), bounds({ wait: ctx.wait({ maxWaitMs: bad }) }), ctx.clock), /Invalid wait/);
  assert.equal(ctx.sends, 0); assert.deepEqual(ctx.sleeps, []);
}));

test('maxWaitMs stops cleanly before Retry-After sleep when delay meets or exceeds remaining slice', () => scenario({}, async ctx => {
  const transport = await pendingRetry(ctx, '10');
  const result = await runSyntheticBrightData(ctx.state, transport, bounds({ wait: ctx.wait({ maxWaitMs: 10000 }) }), ctx.clock);
  assert.equal(result.reason, 'retry-after-pending');
  assert.deepEqual(ctx.sleeps, []);
  assert.equal(ctx.observes, 0);
  const stored = ctx.state.readTraversal();
  assert.equal(stored.attempts[0].knownId, 'id-1');
  assert.equal(stored.activeInterval, false);
  assert.deepEqual(stored.gaps, []);
  assert.equal(stored.limits.activeTime, 1e8);
}));

test('maxWaitMs stops cleanly before pollIntervalMs sleep when poll interval meets or exceeds remaining slice', () => scenario({}, async ctx => {
  const transport = transportFor(ctx, { progress: () => ({ status: 200, body: { status: 'running' } }) });
  const result = await runSyntheticBrightData(ctx.state, transport, bounds({ wait: ctx.wait({ pollIntervalMs: 500, maxWaitMs: 500 }) }), ctx.clock);
  assert.equal(result.reason, 'observation-pending');
  assert.deepEqual(ctx.sleeps, []);
  assert.equal(ctx.observes, 1);
  const stored = ctx.state.readTraversal();
  assert.equal(stored.attempts[0].knownId, 'id-1');
  assert.equal(stored.activeInterval, false);
  assert.deepEqual(stored.gaps, []);
}));

test('post-submit zero-delay poll guard returns observation-pending without observing when submit exhausts maxWaitMs', () => scenario({}, async ctx => {
  const transport = transportFor(ctx, {
    submitResponse: () => {
      ctx.mono += 1500;
      ctx.now += 1500;
      return { status: 202, body: { snapshot_id: 'id-1' } };
    },
  });
  const result = await runSyntheticBrightData(ctx.state, transport, bounds({ wait: ctx.wait({ pollIntervalMs: 50, maxWaitMs: 1000 }) }), ctx.clock);
  assert.equal(result.reason, 'observation-pending');
  assert.equal(ctx.sends, 1);
  assert.equal(ctx.observes, 0);
  assert.deepEqual(ctx.sleeps, []);
  const stored = ctx.state.readTraversal();
  assert.equal(stored.attempts[0].knownId, 'id-1');
  assert.equal(stored.activeInterval, false);
  assert.deepEqual(stored.gaps, []);
}));

test('post-submit with Retry-After whose submit exhausts maxWaitMs returns retry-after-pending instead of observation-pending', () => scenario({}, async ctx => {
  const transport = transportFor(ctx, {
    submitResponse: () => {
      ctx.mono += 1500;
      ctx.now += 1500;
      return { status: 202, body: { snapshot_id: 'id-1' }, retryAfter: '30' };
    },
  });
  const result = await runSyntheticBrightData(ctx.state, transport, bounds({ wait: ctx.wait({ pollIntervalMs: 50, maxWaitMs: 1000 }) }), ctx.clock);
  assert.equal(result.reason, 'retry-after-pending');
  assert.equal(ctx.sends, 1);
  assert.equal(ctx.observes, 0);
  assert.deepEqual(ctx.sleeps, []);
}));

test('pre-submit slice guard returns wait-slice-reached before admitting next cell without shrinking first submit deadline', () => scenario({ cells: 3, submissions: 3 }, async ctx => {
  const transport = transportFor(ctx, {
    submitResponse: () => {
      ctx.mono += 400;
      ctx.now += 400;
      return { status: 200, body: [{ name: 'Place 1', place_id: 'p-1', lat: 51, lon: -1 }] };
    },
  });
  // requestMilliseconds is 1000; maxWaitMs is 800 (< requestMilliseconds) so first submit still runs with full deadline,
  // then remainingWaitSlice (400) < requestMilliseconds (1000) stops before cell 2.
  const result = await runSyntheticBrightData(ctx.state, transport, bounds({ requestMilliseconds: 1000, wait: ctx.wait({ pollIntervalMs: 50, maxWaitMs: 800 }) }), ctx.clock);
  assert.equal(result.reason, 'wait-slice-reached');
  assert.equal(ctx.sends, 1);
  assert.equal(ctx.observes, 0);
  assert.deepEqual(ctx.sleeps, []);
  const stored = ctx.state.readTraversal();
  assert.equal(stored.activeInterval, false);
  assert.deepEqual(stored.gaps, []);
  assert.ok(stored.queue.length > 0, 'queued neighbor cells must remain intact');
  assert.ok(Object.values(stored.cells).every(c => c.outcome !== 'running'), 'no next cell should be admitted');
}));

test('pre-submit slice guard checks submission-limit and exhausted before returning wait-slice-reached', async () => {
  await scenario({ cells: 3, submissions: 1 }, async ctx => {
    const transport = transportFor(ctx, {
      submitResponse: () => {
        ctx.mono += 900;
        ctx.now += 900;
        return { status: 200, body: [{ name: 'Place 1', place_id: 'p-1', lat: 51, lon: -1 }] };
      },
    });
    const result = await runSyntheticBrightData(ctx.state, transport, bounds({ requestMilliseconds: 1000, wait: ctx.wait({ maxWaitMs: 1000 }) }), ctx.clock);
    assert.equal(result.reason, 'submission-limit');
  });
  await scenario({ cells: 1, submissions: 3 }, async ctx => {
    const transport = transportFor(ctx, {
      submitResponse: () => {
        ctx.mono += 900;
        ctx.now += 900;
        return { status: 200, body: [] };
      },
    });
    const result = await runSyntheticBrightData(ctx.state, transport, bounds({ requestMilliseconds: 1000, wait: ctx.wait({ maxWaitMs: 1000 }) }), ctx.clock);
    assert.equal(result.reason, 'exhausted');
  });
});

test('multi-slice long-running snapshot across resumes and raised activeMs retrieves with zero resend, zero gap, and zero off-process debit', () => scenario({ cells: 1, submissions: 1, activeTime: 1000 }, async ctx => {
  const transport = transportFor(ctx, {
    progress: n => ({ status: 200, body: { status: n < 4 ? 'running' : 'ready' } }),
    results: () => [{ name: 'Long Snapshot Place', place_id: 'long-1' }],
  });
  // Slice 1: submits and observes once, sleeps 200ms, observes second time, then 200ms poll would hit remaining slice (50ms) -> stops cleanly.
  const slice1 = await runSyntheticBrightData(ctx.state, transport, bounds({ wait: ctx.wait({ pollIntervalMs: 200, maxWaitMs: 250 }) }), ctx.clock);
  assert.equal(slice1.reason, 'observation-pending');
  assert.equal(ctx.sends, 1);
  assert.equal(ctx.observes, 2);
  assert.deepEqual(ctx.sleeps, [200]);
  const activeAfterSlice1 = ctx.state.readTraversal().activeTime;
  assert.equal(activeAfterSlice1, 200);
  assert.equal(ctx.state.readTraversal().limits.activeTime, 1000, 'maxWaitMs must never overwrite persisted limits.activeTime');

  // Simulate 5 minutes off-process between slices: zero debit to persisted activeTime.
  ctx.mono += 300000;
  ctx.now += 300000;
  assert.equal(ctx.state.readTraversal().activeTime, activeAfterSlice1);

  // Slice 2: observes third time (still running), poll 200ms would exceed maxWaitMs 150 -> stops before sleep.
  const slice2 = await runSyntheticBrightData(ctx.state, transport, bounds({ wait: ctx.wait({ pollIntervalMs: 200, maxWaitMs: 150 }) }), ctx.clock);
  assert.equal(slice2.reason, 'observation-pending');
  assert.equal(ctx.sends, 1);
  assert.equal(ctx.observes, 3);
  assert.deepEqual(ctx.sleeps, [200]);
  assert.equal(ctx.state.readTraversal().activeTime, activeAfterSlice1);

  // Raise persisted activeTime on resume and finish in slice 3.
  ctx.state.writeTraversal({ ...ctx.state.readTraversal(), limits: { ...ctx.state.readTraversal().limits, activeTime: 5000 } });
  const slice3 = await runSyntheticBrightData(ctx.state, transport, bounds({ wait: ctx.wait({ pollIntervalMs: 200, maxWaitMs: 250 }) }), ctx.clock);
  assert.equal(slice3.reason, 'submission-limit');
  assert.equal(ctx.sends, 1, 'must never resend');
  assert.equal(ctx.observes, 4);
  assert.equal(ctx.retrieves, 1);
  const final = ctx.state.readTraversal();
  assert.deepEqual(final.gaps, []);
  assert.equal(final.activeInterval, false);
  assert.equal(final.limits.activeTime, 5000);
  assert.ok(final.candidates.some(c => c.id === 'long-1'));
}));
