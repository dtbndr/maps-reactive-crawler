import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DurableState } from '../dist/durable-state.js';
import {
  admitNextCell,
  applyDiscoveryResult,
  createTraversal,
  dispatchSubmission,
  reserveSubmission,
  updateTraversalLimits,
} from '../dist/traversal.js';
import { runSyntheticBrightData } from '../dist/durable-bright-data-submission.js';

const binding = { version: 2, mode: 'bright-data', keyword: 'pizza', country: 'GB', zoom: 14, limitPerInput: 10 };
const geometry = { seed: { latitude: 51, longitude: -1 }, spacing: 1000, area: { type: 'radius', radius: 2500 } };
const bounds = (overrides = {}) => ({
  requestMilliseconds: 1000,
  activeUntil: Date.now() + 10000,
  maxObservations: 4,
  observationDeadline: Date.now() + 10000,
  ...overrides,
});

function withTempDb(prefix, fn) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const path = join(dir, 'state.db');
  return Promise.resolve()
    .then(() => fn(path))
    .finally(() => rmSync(dir, { recursive: true, force: true }));
}

function zeroCallTransport() {
  let calls = 0;
  return {
    get calls() { return calls; },
    transport: {
      submit: async () => { calls++; throw new Error('unexpected submit'); },
      observe: async () => { calls++; throw new Error('unexpected observe'); },
      retrieve: async () => { calls++; throw new Error('unexpected retrieve'); },
    },
  };
}

/**
 * Seed 0,0 completed with 1 candidate under cells=1, leaving all 4 neighbors
 * (0,1, 0,-1, 1,0, -1,0) in both blocked and cellsBlocked, then limits raised.
 */
function makeCleanCellsBlockedState(limits = { cells: 3, submissions: 3, activeTime: 10000 }) {
  let state = createTraversal(geometry, { cells: 1, submissions: 1, activeTime: 10000 });
  state = admitNextCell(state);
  state = reserveSubmission(state, '0,0');
  state = dispatchSubmission(state, '0,0');
  state = {
    ...state,
    attempts: state.attempts.map(a => ({ ...a, status: 'observed', knownId: 'snap-0-0' })),
  };
  state = applyDiscoveryResult(state, '0,0', {
    status: 'success',
    candidates: [{ id: 'p0', name: 'Seed', coordinate: { latitude: 51, longitude: -1 } }],
  });
  return updateTraversalLimits(state, limits);
}

test('clean provider resume with raised cells and submissions promotes and crawls strictly cells-blocked neighbors FIFO', async () => {
  await withTempDb('bd-promote-crawl-', async path => {
    const initial = makeCleanCellsBlockedState({ cells: 3, submissions: 3, activeTime: 10000 });
    DurableState.createBound(path, binding, initial);
    const submitted = [];
    const transport = {
      submit: async request => {
        submitted.push(request);
        const input = request.body.input[0];
        return { status: 200, body: [{ place_id: `p-${submitted.length}`, name: `Place ${submitted.length}`, lat: input.lat, lon: input.long }] };
      },
      observe: async () => { throw new Error('unexpected observe'); },
      retrieve: async () => { throw new Error('unexpected retrieve'); },
    };

    const state = DurableState.openBound(path, binding);
    try {
      const result = await runSyntheticBrightData(state, transport, bounds());
      assert.equal(result.reason, 'submission-limit');
      const final = state.readTraversal();
      // 0,1 and 0,-1 were promoted FIFO from cellsBlocked and crawled.
      assert.deepEqual(final.admitted, ['0,0', '0,1', '0,-1']);
      assert.equal(final.cells['0,1'].outcome, 'nonempty');
      assert.equal(final.cells['0,-1'].outcome, 'nonempty');
      assert.equal(final.submissions, 3);
      assert.equal(submitted.length, 2);
      assert.deepEqual(final.queue, []);
      assert.equal(final.blocked.includes('0,1'), false);
      assert.equal(final.blocked.includes('0,-1'), false);
    } finally {
      state.close();
    }
  });
});

test('clean provider resume with raised cells alone at submission cap promotes into queue and stops with submission-limit without calling transport', async () => {
  await withTempDb('bd-promote-subcap-', async path => {
    const initial = makeCleanCellsBlockedState({ cells: 3, submissions: 1, activeTime: 10000 });
    DurableState.createBound(path, binding, initial);
    const { transport, ...spy } = zeroCallTransport();

    const state = DurableState.openBound(path, binding);
    try {
      const result = await runSyntheticBrightData(state, transport, bounds());
      assert.equal(result.reason, 'submission-limit');
      assert.equal(spy.calls, 0);
      const final = state.readTraversal();
      assert.deepEqual(final.admitted, ['0,0', '0,1', '0,-1']);
      assert.deepEqual(final.queue, ['0,1', '0,-1']);
      assert.deepEqual(final.cellsBlocked, ['1,0', '-1,0']);
      assert.deepEqual(final.blocked, ['1,0', '-1,0']);
    } finally {
      state.close();
    }
  });
});

test('known-snapshot post-crash recovery with raised cells promotes cellsBlocked in strict BFS order ahead of newly expanded neighbors with zero resend', async () => {
  await withTempDb('bd-promote-recovery-bfs-', async path => {
    // Seed 0,0 completed with cells=2: 0,1 admitted; 0,-1, 1,0, -1,0 strictly cellsBlocked.
    let base = createTraversal(geometry, { cells: 2, submissions: 2, activeTime: 10000 });
    base = admitNextCell(base);
    base = reserveSubmission(base, '0,0');
    base = dispatchSubmission(base, '0,0');
    base = {
      ...base,
      attempts: base.attempts.map(a => ({ ...a, status: 'observed', knownId: 'snap-0-0' })),
    };
    base = applyDiscoveryResult(base, '0,0', {
      status: 'success',
      candidates: [{ id: 'p0', name: 'Seed', coordinate: { latitude: 51, longitude: -1 } }],
    });
    // Admit and dispatch 0,1, acknowledge snap-0-1, then crash (recoveryPending: true).
    base = admitNextCell(base);
    base = reserveSubmission(base, '0,1');
    base = dispatchSubmission(base, '0,1');
    base = {
      ...base,
      recoveryPending: true,
      attempts: base.attempts.map(a => (a.cellKey === '0,1' ? { ...a, status: 'observing', knownId: 'snap-0-1' } : a)),
    };
    // Operator raises limits to cells=3, submissions=3.
    const initial = updateTraversalLimits(base, { cells: 3, submissions: 3, activeTime: 10000 });
    DurableState.createBound(path, binding, initial);

    const events = [];
    const transport = {
      observe: async id => {
        events.push(`observe:${id}`);
        return { status: 200, body: { status: 'ready' } };
      },
      retrieve: async id => {
        events.push(`retrieve:${id}`);
        return { status: 200, body: [{ place_id: 'p-0-1', name: 'North', lat: 51.01, lon: -1 }] };
      },
      submit: async request => {
        events.push(`submit:${request.body.input[0].lat.toFixed(4)}`);
        return { status: 200, body: [] };
      },
    };

    const state = DurableState.openBound(path, binding);
    try {
      const result = await runSyntheticBrightData(state, transport, bounds());
      assert.equal(result.reason, 'submission-limit');
      const final = state.readTraversal();
      assert.equal(final.recoveryPending, false);
      // 0,-1 (depth 1, from cellsBlocked) MUST be promoted BEFORE 0,1's newly expanded neighbors (0,2, 1,1, -1,1).
      assert.deepEqual(final.admitted, ['0,0', '0,1', '0,-1']);
      assert.equal(final.cells['0,1'].outcome, 'nonempty');
      assert.equal(final.cells['0,-1'].outcome, 'empty');
      assert.equal(final.submissions, 3);
      assert.equal(final.attempts.filter(a => a.cellKey === '0,1').length, 1, 'zero resend of crashed cell 0,1');
      assert.deepEqual(events.slice(0, 2), ['observe:snap-0-1', 'retrieve:snap-0-1']);
      assert.equal(events.length, 3, 'exactly one new submit for promoted cell 0,-1');
    } finally {
      state.close();
    }
  });
});

// ============================================================================
// Negative matrix: gates MUST block promotion (with positive control)
// ============================================================================

const negativeCases = [
  {
    name: 'pre-ID crash (recovery: blocked)',
    expectedReason: 'unavailable',
    mutate: base => ({
      ...base,
      recoveryPending: true,
      cells: { ...base.cells, '0,0': { outcome: 'running' } },
      attempts: [{ id: 'work:0,0:attempt:1', workId: 'work:0,0', cellKey: '0,0', status: 'dispatched' }],
    }),
  },
  {
    name: 'paused',
    expectedReason: 'unavailable',
    mutate: base => ({ ...base, paused: true }),
  },
  {
    name: 'cancelled',
    expectedReason: 'unavailable',
    mutate: base => ({ ...base, cancelled: true }),
  },
  {
    name: 'activeTime at limit',
    expectedReason: 'active-or-observation-limit',
    mutate: base => ({ ...base, activeTime: base.limits.activeTime }),
  },
  {
    name: 'invalid-retry-after submission block',
    expectedReason: 'invalid-retry-after',
    mutate: base => ({
      ...base,
      attempts: base.attempts.map(a => ({ ...a, status: 'uncertain', submissionBlockReason: 'invalid-retry-after' })),
    }),
  },
  {
    name: 'unresolved global gap',
    expectedReason: 'gap',
    mutate: base => ({
      ...base,
      gaps: [...base.gaps, { cellKey: '0,0', cause: 'failed', scope: 'global', status: 'unresolved' }],
    }),
  },
  {
    name: 'unresolved blocking isolated gap',
    expectedReason: 'gap',
    mutate: base => ({
      ...base,
      gaps: [...base.gaps, { cellKey: '0,0', cause: 'failed', scope: 'isolated', status: 'unresolved' }],
    }),
  },
  {
    name: 'unsupported-recovery (open reserved attempt with no observing attempt)',
    expectedReason: 'unsupported-recovery',
    mutate: base => ({
      ...base,
      submissions: 2,
      attempts: [
        ...base.attempts,
        { id: 'work:0,0:attempt:2', workId: 'work:0,0', cellKey: '0,0', status: 'reserved' },
      ],
    }),
  },
  {
    name: 'unsupported-recovery (extra non-observing reserved attempt alongside observing attempt)',
    expectedReason: 'unsupported-recovery',
    mutate: base => ({
      ...base,
      submissions: 2,
      cells: { ...base.cells, '0,0': { outcome: 'running' } },
      attempts: [
        { id: 'work:0,0:attempt:1', workId: 'work:0,0', cellKey: '0,0', status: 'observing', knownId: 'snap-0-0' },
        { id: 'work:0,0:attempt:2', workId: 'work:0,0', cellKey: '0,0', status: 'reserved' },
      ],
    }),
  },
];

for (const testCase of negativeCases) {
  test(`runSyntheticBrightData never promotes cellsBlocked under ${testCase.name}`, async () => {
    await withTempDb('bd-promote-neg-', async path => {
      const base = makeCleanCellsBlockedState({ cells: 3, submissions: 1, activeTime: 10000 });
      const gated = testCase.mutate(base);
      DurableState.createBound(path, binding, gated);
      const { transport, ...spy } = zeroCallTransport();

      const state = DurableState.openBound(path, binding);
      try {
        const result = await runSyntheticBrightData(state, transport, bounds());
        assert.equal(result.reason, testCase.expectedReason);
        assert.equal(spy.calls, 0);
        const final = state.readTraversal();
        assert.deepEqual(final.admitted, ['0,0']);
        assert.deepEqual(final.queue, []);
        assert.deepEqual(final.cellsBlocked, ['0,1', '0,-1', '1,0', '-1,0']);
      } finally {
        state.close();
      }
    });
  });
}
