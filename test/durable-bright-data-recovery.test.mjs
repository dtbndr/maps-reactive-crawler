import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { DurableState, readOnlyBoundSnapshot } from '../dist/durable-state.js';
import { previewProviderResume } from '../dist/provider-preview.js';
import { effectiveResumeLimits, providerResumeFingerprint } from '../dist/provider-resume-fingerprint.js';
import {
  admitNextCell,
  applyDiscoveryResult,
  createTraversal,
  dispatchSubmission,
  markUncertain,
  reserveSubmission,
} from '../dist/traversal.js';
import {
  canAutoRecoverKnownSnapshot,
  classifyProviderRecovery,
  runSyntheticBrightData,
} from '../dist/durable-bright-data-submission.js';

const binding = { version: 2, mode: 'bright-data', keyword: 'pizza', country: 'GB', zoom: 14, limitPerInput: 10 };
const geometry = { seed: { latitude: 51, longitude: -1 }, spacing: 1000, area: { type: 'radius', radius: 2000 } };
const bounds = (overrides = {}) => ({
  requestMilliseconds: 1000,
  activeUntil: Date.now() + 10000,
  maxObservations: 4,
  observationDeadline: Date.now() + 10000,
  ...overrides,
});

const durableStateUrl = new URL('../dist/durable-state.js', import.meta.url).href;
const submissionUrl = new URL('../dist/durable-bright-data-submission.js', import.meta.url).href;

function runChild(script) {
  return spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
    timeout: 15000,
  });
}

function makeBaseTraversal(limits = { cells: 3, submissions: 3, activeTime: 10000 }) {
  return createTraversal(geometry, limits);
}

function makeObservingState(overrides = {}) {
  let state = makeBaseTraversal();
  state = admitNextCell(state);
  state = reserveSubmission(state, '0,0');
  state = dispatchSubmission(state, '0,0');
  state = {
    ...state,
    attempts: state.attempts.map(a => ({ ...a, status: 'observing', knownId: 'snap-1' })),
    ...overrides,
  };
  return state;
}

function makeStoppedUncertainState(overrides = {}) {
  let state = makeObservingState();
  state = markUncertain(state, '0,0', 'isolated', 'snap-1');
  state = {
    ...state,
    attempts: state.attempts.map(a => ({ ...a, observationDisposition: 'stopped' })),
    ...overrides,
  };
  return state;
}

function makeSecondCellObservingWithPriorCapHit(overrides = {}) {
  let state = makeBaseTraversal({ cells: 3, submissions: 3, activeTime: 10000 });
  state = admitNextCell(state);
  state = reserveSubmission(state, '0,0');
  state = dispatchSubmission(state, '0,0');
  state = {
    ...state,
    attempts: state.attempts.map(a => ({ ...a, status: 'observed', knownId: 'snap-1' })),
  };
  state = applyDiscoveryResult(state, '0,0', {
    status: 'partial',
    candidates: [{ id: 'p1', name: 'Seed', coordinate: { latitude: 51, longitude: -1 } }],
    expand: true,
    gapScope: 'isolated',
  });
  state = admitNextCell(state);
  const nextCell = Object.entries(state.cells).find(([, c]) => c.outcome === 'running')[0];
  state = reserveSubmission(state, nextCell);
  state = dispatchSubmission(state, nextCell);
  state = {
    ...state,
    attempts: state.attempts.map(a => (a.cellKey === nextCell ? { ...a, status: 'observing', knownId: 'snap-2' } : a)),
    ...overrides,
  };
  return { state, nextCell };
}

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

// ============================================================================
// Unit matrix: canAutoRecoverKnownSnapshot (positive cases)
// ============================================================================

test('canAutoRecoverKnownSnapshot allows observing attempt with running cell', () => {
  assert.equal(canAutoRecoverKnownSnapshot(makeObservingState()), true);
});

test('canAutoRecoverKnownSnapshot does not reject activeInterval: true', () => {
  assert.equal(canAutoRecoverKnownSnapshot(makeObservingState({ activeInterval: true })), true);
});

test('canAutoRecoverKnownSnapshot allows observing attempt with prior clean cap-hit partial+isolated gap on other cell', () => {
  const { state } = makeSecondCellObservingWithPriorCapHit();
  assert.equal(canAutoRecoverKnownSnapshot(state), true);
});

test('canAutoRecoverKnownSnapshot allows stopped uncertain attempt with parked cell and single unresolved untagged isolated uncertain gap', () => {
  assert.equal(canAutoRecoverKnownSnapshot(makeStoppedUncertainState()), true);
});

test('canAutoRecoverKnownSnapshot allows stopped uncertain attempt alongside prior clean cap-hit partial+isolated gap on other cell', () => {
  const { state: base, nextCell } = makeSecondCellObservingWithPriorCapHit();
  let state = markUncertain(base, nextCell, 'isolated', 'snap-2');
  state = {
    ...state,
    attempts: state.attempts.map(a => (a.cellKey === nextCell ? { ...a, observationDisposition: 'stopped' } : a)),
  };
  assert.equal(canAutoRecoverKnownSnapshot(state), true);
});

// ============================================================================
// Unit matrix: canAutoRecoverKnownSnapshot (negative cases)
// ============================================================================

test('canAutoRecoverKnownSnapshot rejects paused and cancelled traversals', () => {
  assert.equal(canAutoRecoverKnownSnapshot(makeObservingState({ paused: true })), false);
  assert.equal(canAutoRecoverKnownSnapshot(makeObservingState({ cancelled: true })), false);
});

test('canAutoRecoverKnownSnapshot rejects unresolved submission blocks (invalid-retry-after and unsupported-submission-state)', () => {
  const invalidRetryAfter = makeObservingState();
  invalidRetryAfter.attempts[0] = { ...invalidRetryAfter.attempts[0], submissionBlockReason: 'invalid-retry-after' };
  assert.equal(canAutoRecoverKnownSnapshot(invalidRetryAfter), false);

  const unsupported = makeObservingState();
  unsupported.attempts[0] = { ...unsupported.attempts[0], submissionBlockReason: 'other-reason' };
  assert.equal(canAutoRecoverKnownSnapshot(unsupported), false);
});

test('canAutoRecoverKnownSnapshot rejects reserved, dispatched, unknown-ID uncertain, and non-stopped known-ID uncertain attempts', () => {
  let reserved = admitNextCell(makeBaseTraversal());
  reserved = reserveSubmission(reserved, '0,0');
  assert.equal(canAutoRecoverKnownSnapshot(reserved), false);

  const dispatched = dispatchSubmission(reserved, '0,0');
  assert.equal(canAutoRecoverKnownSnapshot(dispatched), false);

  const unknownUncertain = markUncertain(dispatched, '0,0', 'isolated');
  assert.equal(canAutoRecoverKnownSnapshot(unknownUncertain), false);

  const nonStoppedKnownUncertain = markUncertain(makeObservingState(), '0,0', 'isolated', 'snap-1');
  assert.equal(canAutoRecoverKnownSnapshot(nonStoppedKnownUncertain), false);

  const activeKnownUncertain = {
    ...nonStoppedKnownUncertain,
    attempts: nonStoppedKnownUncertain.attempts.map(a => ({ ...a, observationDisposition: 'active' })),
  };
  assert.equal(canAutoRecoverKnownSnapshot(activeKnownUncertain), false);
});

test('canAutoRecoverKnownSnapshot rejects blank or whitespace-only knownId on discovery attempts', () => {
  for (const knownId of [undefined, '', '   ']) {
    const obs = makeObservingState();
    obs.attempts[0] = { ...obs.attempts[0], knownId };
    assert.equal(canAutoRecoverKnownSnapshot(obs), false, `observing knownId=${JSON.stringify(knownId)}`);

    const stopped = makeStoppedUncertainState();
    stopped.attempts[0] = { ...stopped.attempts[0], knownId };
    assert.equal(canAutoRecoverKnownSnapshot(stopped), false, `stopped knownId=${JSON.stringify(knownId)}`);
  }
});

test('canAutoRecoverKnownSnapshot rejects non-latest attempt, multiple open attempts, and zero open attempts', () => {
  const nonLatest = makeObservingState();
  nonLatest.attempts.push({ id: 'work:0,0:attempt:2', workId: 'work:0,0', cellKey: '0,0', status: 'confirmed_no_send' });
  assert.equal(canAutoRecoverKnownSnapshot(nonLatest), false);

  const multiOpen = makeObservingState();
  multiOpen.attempts.push({ id: 'work:0,1:attempt:1', workId: 'work:0,1', cellKey: '0,1', status: 'reserved' });
  assert.equal(canAutoRecoverKnownSnapshot(multiOpen), false);

  const twoObserving = makeObservingState();
  twoObserving.attempts.push({ id: 'work:0,1:attempt:1', workId: 'work:0,1', cellKey: '0,1', status: 'observing', knownId: 'snap-2' });
  assert.equal(canAutoRecoverKnownSnapshot(twoObserving), false);

  const zeroOpen = makeBaseTraversal();
  assert.equal(canAutoRecoverKnownSnapshot(zeroOpen), false);
});

test('canAutoRecoverKnownSnapshot rejects global, failed, unrecognized, unrelated uncertain, same-cell partial, and stopped-branch gap mismatches', () => {
  assert.equal(
    canAutoRecoverKnownSnapshot(makeObservingState({ gaps: [{ cellKey: '0,0', cause: 'partial', scope: 'global', status: 'unresolved' }] })),
    false,
  );
  assert.equal(
    canAutoRecoverKnownSnapshot(makeObservingState({ gaps: [{ cellKey: '0,1', cause: 'failed', scope: 'isolated', status: 'unresolved' }] })),
    false,
  );
  assert.equal(
    canAutoRecoverKnownSnapshot(makeObservingState({ gaps: [{ cellKey: '0,1', cause: 'unrecognized', status: 'unresolved' }] })),
    false,
  );
  assert.equal(
    canAutoRecoverKnownSnapshot(makeObservingState({ gaps: [{ cellKey: '0,1', cause: 'uncertain', scope: 'isolated', status: 'unresolved' }] })),
    false,
  );
  assert.equal(
    canAutoRecoverKnownSnapshot(makeObservingState({ gaps: [{ cellKey: '0,0', cause: 'partial', scope: 'isolated', status: 'unresolved' }] })),
    false,
  );

  // Stopped branch: resolved-only gap mismatch
  const stoppedResolvedOnly = makeStoppedUncertainState();
  stoppedResolvedOnly.gaps = stoppedResolvedOnly.gaps.map(g => ({ ...g, status: 'resolved' }));
  assert.equal(canAutoRecoverKnownSnapshot(stoppedResolvedOnly), false);

  // Stopped branch: tagged uncertain gap
  const stoppedTagged = makeStoppedUncertainState();
  stoppedTagged.gaps = stoppedTagged.gaps.map(g => ({ ...g, id: 'gap-1' }));
  assert.equal(canAutoRecoverKnownSnapshot(stoppedTagged), false);

  // Stopped branch: missing explicit status: 'unresolved'
  const stoppedNoStatus = makeStoppedUncertainState();
  stoppedNoStatus.gaps = [{ cellKey: '0,0', cause: 'uncertain', scope: 'isolated' }];
  assert.equal(canAutoRecoverKnownSnapshot(stoppedNoStatus), false);

  // Stopped branch: same-cell unresolved partial gap
  const stoppedSameCellPartial = makeStoppedUncertainState();
  stoppedSameCellPartial.gaps = [...stoppedSameCellPartial.gaps, { cellKey: '0,0', cause: 'partial', scope: 'isolated', status: 'unresolved' }];
  assert.equal(canAutoRecoverKnownSnapshot(stoppedSameCellPartial), false);
});

test('canAutoRecoverKnownSnapshot rejects mismatched cell outcome and multi-attempt stopped branch', () => {
  const obsParked = makeObservingState();
  obsParked.cells['0,0'] = { outcome: 'parked' };
  assert.equal(canAutoRecoverKnownSnapshot(obsParked), false);

  const stoppedRunning = makeStoppedUncertainState();
  stoppedRunning.cells['0,0'] = { outcome: 'running' };
  assert.equal(canAutoRecoverKnownSnapshot(stoppedRunning), false);

  const stoppedTwoAttempts = makeStoppedUncertainState();
  stoppedTwoAttempts.attempts = [
    { id: 'work:0,0:attempt:0', workId: 'work:0,0', cellKey: '0,0', status: 'confirmed_no_send' },
    ...stoppedTwoAttempts.attempts,
  ];
  assert.equal(canAutoRecoverKnownSnapshot(stoppedTwoAttempts), false);
});

// ============================================================================
// Unit matrix: classifyProviderRecovery
// ============================================================================

test('classifyProviderRecovery returns blocked when owner is alive even if state is clean or eligible', () => {
  assert.equal(classifyProviderRecovery(makeBaseTraversal(), { pid: 12345, alive: true }), 'blocked');
  assert.equal(classifyProviderRecovery(makeObservingState({ recoveryPending: true }), { pid: 12345, alive: true }), 'blocked');
});

test('classifyProviderRecovery returns none when state is clean and unowned', () => {
  assert.equal(classifyProviderRecovery(makeBaseTraversal()), 'none');
  assert.equal(classifyProviderRecovery(makeBaseTraversal(), { pid: null, alive: false }), 'none');
});

test('classifyProviderRecovery returns none for dead owner with cleanPauseEvidence', () => {
  const cleanPaused = { ...makeBaseTraversal(), paused: true, cleanPauseEvidence: { evidence: 'operator-pause' } };
  assert.equal(classifyProviderRecovery(cleanPaused, { pid: 12345, alive: false }), 'none');
});

test('classifyProviderRecovery returns known-snapshot when interrupted and eligible', () => {
  assert.equal(classifyProviderRecovery(makeObservingState({ recoveryPending: true })), 'known-snapshot');
  assert.equal(classifyProviderRecovery(makeObservingState({ activeInterval: true })), 'known-snapshot');
  assert.equal(classifyProviderRecovery(makeObservingState(), { pid: 12345, alive: false }), 'known-snapshot');
  assert.equal(classifyProviderRecovery(makeStoppedUncertainState({ recoveryPending: true })), 'known-snapshot');
});

test('classifyProviderRecovery returns blocked when interrupted and ineligible', () => {
  assert.equal(classifyProviderRecovery({ ...makeBaseTraversal(), recoveryPending: true }), 'blocked');
  assert.equal(classifyProviderRecovery({ ...makeBaseTraversal(), activeInterval: true }), 'blocked');
  assert.equal(classifyProviderRecovery(makeBaseTraversal(), { pid: 12345, alive: false }), 'blocked');
});

// ============================================================================
// Fresh-process crash-then-resume integration tests (spawnSync)
// ============================================================================

test('crash right after 202 persists knownId recovers, polls knownId with zero resend, and continues to queued neighbor', async () => {
  await withTempDb('recovery-202-', async path => {
    DurableState.createBound(path, binding, makeBaseTraversal({ cells: 2, submissions: 2, activeTime: 10000 }));

    // Child crashes right after 202 persists knownId (while activeInterval: true and owner PID stays in DB)
    const crash = runChild(`
      import { DurableState } from ${JSON.stringify(durableStateUrl)};
      import { submitDurableBrightData } from ${JSON.stringify(submissionUrl)};
      const state = DurableState.openBound(${JSON.stringify(path)}, ${JSON.stringify(binding)});
      const orig = state.transitionTraversal.bind(state);
      state.transitionTraversal = fn => {
        const res = orig(fn);
        if (state.readTraversal().attempts.some(a => a.status === 'observing' && a.knownId === 'snap-202')) {
          process.exit(42);
        }
        return res;
      };
      await submitDurableBrightData(state, {
        submit: async () => ({ status: 202, body: { snapshot_id: 'snap-202' } }),
      }, { requestMilliseconds: 1000, activeUntil: Date.now() + 10000 });
    `);
    assert.equal(crash.status, 42, crash.stderr);

    const state = DurableState.openBound(path, binding);
    try {
      assert.equal(state.readTraversal().recoveryPending, true);
      const submittedCells = [];
      const observedIds = [];
      const result = await runSyntheticBrightData(state, {
        submit: async request => {
          submittedCells.push(request.body.input[0]);
          return { status: 202, body: { snapshot_id: `snap-next-${submittedCells.length}` } };
        },
        observe: async id => {
          observedIds.push(id);
          return { status: 200, body: { status: 'ready' } };
        },
        retrieve: async id => ({
          status: 200,
          body: id === 'snap-202' ? [{ name: 'Seed Place', place_id: 'p-seed', lat: 51, lon: -1 }] : [],
        }),
      }, bounds());

      assert.equal(result.reason, 'submission-limit');
      assert.equal(state.readTraversal().recoveryPending, false);
      assert.deepEqual(observedIds, ['snap-202', 'snap-next-1']);
      assert.equal(submittedCells.length, 1, 'seed cell must not be resent; only neighbor submitted');
      assert.notEqual(submittedCells[0].lat, 51, 'submitted cell must be expanded neighbor');
      assert.equal(state.readTraversal().cells['0,0'].outcome, 'nonempty');
      assert.equal(state.readTraversal().candidates[0].id, 'p-seed');
    } finally {
      state.close();
    }
  });
});

test('crash during --wait sleep with Retry-After recovers and honors Retry-After without resend', async () => {
  await withTempDb('recovery-wait-sleep-', async path => {
    DurableState.createBound(path, binding, makeBaseTraversal({ cells: 1, submissions: 1, activeTime: 10000 }));
    const baseWall = 1_700_000_000_000;

    // Child receives 202 with Retry-After: 5, enters --wait sleep (activeInterval: false), and crashes mid-sleep
    const crash = runChild(`
      import { DurableState } from ${JSON.stringify(durableStateUrl)};
      import { runSyntheticBrightData } from ${JSON.stringify(submissionUrl)};
      const state = DurableState.openBound(${JSON.stringify(path)}, ${JSON.stringify(binding)});
      await runSyntheticBrightData(state, {
        submit: async () => ({ status: 202, retryAfter: '5', body: { snapshot_id: 'snap-retry' } }),
        observe: async () => { throw new Error('must not observe before retry-after'); },
        retrieve: async () => { throw new Error('must not retrieve'); },
      }, {
        requestMilliseconds: 1000,
        activeUntil: Date.now() + 30000,
        maxObservations: 2,
        observationDeadline: Date.now() + 30000,
        wait: {
          pollIntervalMs: 10,
          sleep: async () => { process.exit(43); },
        },
      }, { monotonicNow: () => 0, wallNow: () => ${baseWall} });
    `);
    assert.equal(crash.status, 43, crash.stderr);

    const state = DurableState.openBound(path, binding);
    try {
      assert.equal(state.readTraversal().recoveryPending, true);
      assert.equal(state.readTraversal().activeInterval, false);
      let submits = 0, observes = 0, sleptMs = 0;
      let wall = baseWall + 1000; // 4s remaining
      let mono = 0;

      // Without --wait: clears recoveryPending and returns retry-after-pending with zero transport calls
      const noWait = await runSyntheticBrightData(state, {
        submit: async () => { submits++; throw new Error('unexpected submit'); },
        observe: async () => { observes++; throw new Error('unexpected observe'); },
        retrieve: async () => { throw new Error('unexpected retrieve'); },
      }, bounds(), { monotonicNow: () => mono, wallNow: () => wall });

      assert.equal(noWait.reason, 'retry-after-pending');
      assert.equal(state.readTraversal().recoveryPending, false);
      assert.equal(submits, 0);
      assert.equal(observes, 0);

      // With --wait: sleeps remaining Retry-After and polls knownId with zero resend
      const withWait = await runSyntheticBrightData(state, {
        submit: async () => { submits++; throw new Error('unexpected submit'); },
        observe: async id => {
          observes++;
          assert.equal(id, 'snap-retry');
          return { status: 200, body: { status: 'ready' } };
        },
        retrieve: async id => {
          assert.equal(id, 'snap-retry');
          return { status: 200, body: [{ name: 'Retry Place', place_id: 'p-retry', lat: 51, lon: -1 }] };
        },
      }, bounds({
        wait: {
          pollIntervalMs: 10,
          sleep: async ms => { sleptMs += ms; wall += ms; mono += ms; },
        },
      }), { monotonicNow: () => mono, wallNow: () => wall });

      assert.equal(withWait.reason, 'submission-limit');
      assert.equal(sleptMs, 4000);
      assert.equal(submits, 0);
      assert.equal(observes, 1);
      assert.equal(state.readTraversal().cells['0,0'].outcome, 'nonempty');
    } finally {
      state.close();
    }
  });
});

test('crash during observeOnce recovers and second crash mid-recovery remains idempotently recoverable', async () => {
  await withTempDb('recovery-observe-twice-', async path => {
    DurableState.createBound(path, binding, makeBaseTraversal({ cells: 1, submissions: 1, activeTime: 10000 }));

    // Crash 1: submit succeeds, then crash inside observeOnce (activeInterval: true)
    const crash1 = runChild(`
      import { DurableState } from ${JSON.stringify(durableStateUrl)};
      import { runSyntheticBrightData } from ${JSON.stringify(submissionUrl)};
      const state = DurableState.openBound(${JSON.stringify(path)}, ${JSON.stringify(binding)});
      await runSyntheticBrightData(state, {
        submit: async () => ({ status: 202, body: { snapshot_id: 'snap-obs' } }),
        observe: async () => { process.exit(44); },
        retrieve: async () => { throw new Error('unexpected'); },
      }, { requestMilliseconds: 1000, activeUntil: Date.now() + 10000, maxObservations: 1, observationDeadline: Date.now() + 10000 });
    `);
    assert.equal(crash1.status, 44, crash1.stderr);

    // Crash 2: openBound recovers, runner clears recoveryPending, enters retrieveOnce, and crashes again
    const crash2 = runChild(`
      import { DurableState } from ${JSON.stringify(durableStateUrl)};
      import { runSyntheticBrightData } from ${JSON.stringify(submissionUrl)};
      const state = DurableState.openBound(${JSON.stringify(path)}, ${JSON.stringify(binding)});
      await runSyntheticBrightData(state, {
        submit: async () => { throw new Error('must not resend'); },
        observe: async id => {
          if (id !== 'snap-obs') throw new Error('wrong id');
          return { status: 200, body: { status: 'ready' } };
        },
        retrieve: async () => { process.exit(45); },
      }, { requestMilliseconds: 1000, activeUntil: Date.now() + 10000, maxObservations: 1, observationDeadline: Date.now() + 10000 });
    `);
    assert.equal(crash2.status, 45, crash2.stderr);

    // Final resume succeeds cleanly with zero resend
    const state = DurableState.openBound(path, binding);
    try {
      assert.equal(state.readTraversal().recoveryPending, true);
      let submits = 0, observes = 0, retrieves = 0;
      const result = await runSyntheticBrightData(state, {
        submit: async () => { submits++; throw new Error('must not resend'); },
        observe: async id => { observes++; assert.equal(id, 'snap-obs'); return { status: 200, body: { status: 'ready' } }; },
        retrieve: async id => { retrieves++; assert.equal(id, 'snap-obs'); return { status: 200, body: [] }; },
      }, bounds());

      assert.equal(result.reason, 'submission-limit');
      assert.equal(submits, 0);
      assert.equal(observes, 1);
      assert.equal(retrieves, 1);
      assert.equal(state.readTraversal().recoveryPending, false);
      assert.equal(state.readTraversal().cells['0,0'].outcome, 'empty');
    } finally {
      state.close();
    }
  });
});

test('crash while resuming stopped known-snapshot attempt (with prior cap-hit gap on other cell) leaves no stale gap and recovers idempotently', async () => {
  await withTempDb('recovery-stopped-mid-observe-', async path => {
    const capBinding = { ...binding, limitPerInput: 1 };
    DurableState.createBound(path, capBinding, makeBaseTraversal({ cells: 2, submissions: 2, activeTime: 10000 }));

    // Prepare state: cell 0,0 completed with clean cap-hit partial+isolated gap; cell 0,1 parked in stopped uncertain with knownId
    {
      const setup = DurableState.openBound(path, capBinding);
      try {
        let submits = 0;
        await runSyntheticBrightData(setup, {
          submit: async () => { submits++; return { status: 202, body: { snapshot_id: `job-${submits}` } }; },
          observe: async id => ({ status: 200, body: { status: id === 'job-1' ? 'ready' : 'running' } }),
          retrieve: async () => ({ status: 200, body: [{ name: 'Seed', place_id: 'p1', lat: 51, lon: -1 }] }),
        }, bounds({ maxObservations: 1 }));
        setup.transitionTraversal(s => {
          const parked = markUncertain(s, '0,1', 'isolated', 'job-2');
          return {
            ...parked,
            recoveryPending: true,
            attempts: parked.attempts.map(a => (a.cellKey === '0,1' ? { ...a, observationDisposition: 'stopped' } : a)),
          };
        });
      } finally {
        setup.close();
      }
    }

    // Child crashes mid-observeOnce while resuming the stopped attempt
    const crash = runChild(`
      import { DurableState } from ${JSON.stringify(durableStateUrl)};
      import { runSyntheticBrightData } from ${JSON.stringify(submissionUrl)};
      const state = DurableState.openBound(${JSON.stringify(path)}, ${JSON.stringify(capBinding)});
      await runSyntheticBrightData(state, {
        submit: async () => { throw new Error('must not resend'); },
        observe: async id => {
          if (id !== 'job-2') throw new Error('wrong id');
          process.exit(46);
        },
        retrieve: async () => { throw new Error('unexpected'); },
      }, { requestMilliseconds: 1000, activeUntil: Date.now() + 10000, maxObservations: 1, observationDeadline: Date.now() + 10000 });
    `);
    assert.equal(crash.status, 46, crash.stderr);

    // Inspect persisted state after mid-observe crash: status observing, outcome running, zero stale uncertain gap
    const state = DurableState.openBound(path, capBinding);
    try {
      const mid = state.readTraversal();
      assert.equal(mid.recoveryPending, true);
      assert.equal(mid.cells['0,1'].outcome, 'running');
      const job2 = mid.attempts.find(a => a.cellKey === '0,1');
      assert.equal(job2.status, 'observing');
      assert.equal(mid.gaps.some(g => g.cause === 'uncertain' && g.status === 'unresolved'), false);
      assert.equal(canAutoRecoverKnownSnapshot(mid), true);

      // Next resume recovers idempotently and completes cell 0,1
      let submits = 0, observes = 0;
      const result = await runSyntheticBrightData(state, {
        submit: async () => { submits++; throw new Error('must not resend'); },
        observe: async id => { observes++; assert.equal(id, 'job-2'); return { status: 200, body: { status: 'ready' } }; },
        retrieve: async id => { assert.equal(id, 'job-2'); return { status: 200, body: [{ name: 'Neighbor', place_id: 'p2', lat: 51.009, lon: -1 }] }; },
      }, bounds());

      assert.equal(result.reason, 'submission-limit');
      assert.equal(submits, 0);
      assert.equal(observes, 1);
      assert.equal(state.readTraversal().recoveryPending, false);
      assert.equal(state.readTraversal().cells['0,1'].outcome, 'partial');
      assert.equal(state.readTraversal().candidates.length, 2);
    } finally {
      state.close();
    }
  });
});

test('recoveryPending with activeTime >= limits.activeTime clears recoveryPending, returns active-or-observation-limit with zero calls, and observes after raising limit', async () => {
  await withTempDb('recovery-active-limit-', async path => {
    DurableState.createBound(path, binding, makeObservingState({
      recoveryPending: true,
      activeTime: 1000,
      limits: { cells: 1, submissions: 1, activeTime: 1000 },
    }));

    const state = DurableState.openBound(path, binding);
    try {
      const zero = zeroCallTransport();
      const atLimit = await runSyntheticBrightData(state, zero.transport, bounds());
      assert.equal(atLimit.reason, 'active-or-observation-limit');
      assert.equal(zero.calls, 0);
      assert.equal(state.readTraversal().recoveryPending, false);
      assert.equal(state.readTraversal().activeTime, 1000);

      // Raising limits.activeTime now observes snap-1 with zero resend
      state.transitionTraversal(s => ({ ...s, limits: { ...s.limits, activeTime: 5000 } }));
      let submits = 0, observes = 0;
      const resumed = await runSyntheticBrightData(state, {
        submit: async () => { submits++; throw new Error('must not resend'); },
        observe: async id => { observes++; assert.equal(id, 'snap-1'); return { status: 200, body: { status: 'ready' } }; },
        retrieve: async () => ({ status: 200, body: [] }),
      }, bounds());
      assert.equal(resumed.reason, 'submission-limit');
      assert.equal(submits, 0);
      assert.equal(observes, 1);
      assert.equal(state.readTraversal().cells['0,0'].outcome, 'empty');
    } finally {
      state.close();
    }
  });
});

// ============================================================================
// Fail-closed negative matrix (crashed checkpoints)
// ============================================================================

test('crashed checkpoint with invalid-retry-after returns invalid-retry-after, preserves recoveryPending, and makes zero calls', async () => {
  await withTempDb('recovery-block-retry-', async path => {
    const blocked = makeObservingState({ recoveryPending: true });
    blocked.attempts[0] = { ...blocked.attempts[0], submissionBlockReason: 'invalid-retry-after' };
    DurableState.createBound(path, binding, blocked);
    const state = DurableState.openBound(path, binding);
    try {
      const zero = zeroCallTransport();
      const result = await runSyntheticBrightData(state, zero.transport, bounds());
      assert.equal(result.reason, 'invalid-retry-after');
      assert.equal(zero.calls, 0);
      assert.equal(state.readTraversal().recoveryPending, true);
    } finally {
      state.close();
    }
  });
});

test('crashed checkpoint with unsupported-submission-state returns unsupported-submission-state, preserves recoveryPending, and makes zero calls', async () => {
  await withTempDb('recovery-block-unsupported-', async path => {
    const blocked = makeObservingState({ recoveryPending: true });
    blocked.attempts[0] = { ...blocked.attempts[0], submissionBlockReason: 'unknown-future-block' };
    DurableState.createBound(path, binding, blocked);
    const state = DurableState.openBound(path, binding);
    try {
      const zero = zeroCallTransport();
      const result = await runSyntheticBrightData(state, zero.transport, bounds());
      assert.equal(result.reason, 'unsupported-submission-state');
      assert.equal(zero.calls, 0);
      assert.equal(state.readTraversal().recoveryPending, true);
    } finally {
      state.close();
    }
  });
});

test('fail-closed crashed checkpoints return unavailable, preserve recoveryPending: true, and make zero transport calls', async () => {
  const cases = [
    {
      name: 'pre-ID dispatched (fresh-process crash before 202)',
      setup: async path => {
        DurableState.createBound(path, binding, makeBaseTraversal({ cells: 1, submissions: 1, activeTime: 10000 }));
        const crash = runChild(`
          import { DurableState } from ${JSON.stringify(durableStateUrl)};
          import { submitDurableBrightData } from ${JSON.stringify(submissionUrl)};
          const state = DurableState.openBound(${JSON.stringify(path)}, ${JSON.stringify(binding)});
          await submitDurableBrightData(state, {
            submit: async () => { process.exit(47); },
          }, { requestMilliseconds: 1000, activeUntil: Date.now() + 10000 });
        `);
        assert.equal(crash.status, 47, crash.stderr);
      },
    },
    {
      name: 'reserved attempt',
      setup: async path => {
        let s = admitNextCell(makeBaseTraversal());
        s = reserveSubmission(s, '0,0');
        DurableState.createBound(path, binding, { ...s, recoveryPending: true });
      },
    },
    {
      name: 'unknown-ID uncertain attempt',
      setup: async path => {
        let s = admitNextCell(makeBaseTraversal());
        s = reserveSubmission(s, '0,0');
        s = dispatchSubmission(s, '0,0');
        s = markUncertain(s, '0,0', 'isolated');
        DurableState.createBound(path, binding, { ...s, recoveryPending: true });
      },
    },
    {
      name: 'non-stopped known-ID uncertain attempt',
      setup: async path => {
        let s = markUncertain(makeObservingState(), '0,0', 'isolated', 'snap-1');
        DurableState.createBound(path, binding, { ...s, recoveryPending: true });
      },
    },
    {
      name: 'crash between cells (zero open attempts)',
      setup: async path => {
        DurableState.createBound(path, binding, { ...makeBaseTraversal(), recoveryPending: true });
      },
    },
    {
      name: 'global gap',
      setup: async path => {
        const s = makeObservingState({
          recoveryPending: true,
          gaps: [{ cellKey: '0,0', cause: 'partial', scope: 'global', status: 'unresolved' }],
        });
        DurableState.createBound(path, binding, s);
      },
    },
    {
      name: 'same-cell partial gap',
      setup: async path => {
        const s = makeObservingState({
          recoveryPending: true,
          gaps: [{ cellKey: '0,0', cause: 'partial', scope: 'isolated', status: 'unresolved' }],
        });
        DurableState.createBound(path, binding, s);
      },
    },
    {
      name: 'paused',
      setup: async path => {
        DurableState.createBound(path, binding, makeObservingState({ recoveryPending: true, paused: true }));
      },
    },
    {
      name: 'cancelled',
      setup: async path => {
        DurableState.createBound(path, binding, makeObservingState({ recoveryPending: true, cancelled: true }));
      },
    },
  ];

  for (const tc of cases) {
    await withTempDb('recovery-fail-closed-', async path => {
      await tc.setup(path);
      const state = DurableState.openBound(path, binding);
      try {
        const zero = zeroCallTransport();
        const result = await runSyntheticBrightData(state, zero.transport, bounds());
        assert.equal(result.reason, 'unavailable', `${tc.name}: expected unavailable`);
        assert.equal(zero.calls, 0, `${tc.name}: expected zero transport calls`);
        assert.equal(state.readTraversal().recoveryPending, true, `${tc.name}: expected recoveryPending preserved`);
      } finally {
        state.close();
      }
    });
  }
});

// ============================================================================
// previewProviderResume recoveryBlock diagnostics & priority order
// ============================================================================

test('previewProviderResume omits recoveryBlock when recovery is none or known-snapshot', async () => {
  await withTempDb('recovery-block-omit-none-', async path => {
    DurableState.createBound(path, binding, makeBaseTraversal());
    const preview = previewProviderResume(path);
    assert.equal(preview.recovery, 'none');
    assert.equal(Object.hasOwn(preview, 'recoveryBlock'), false);
  });

  await withTempDb('recovery-block-omit-known-', async path => {
    DurableState.createBound(path, binding, makeObservingState({ recoveryPending: true }));
    const preview = previewProviderResume(path);
    assert.equal(preview.recovery, 'known-snapshot');
    assert.equal(Object.hasOwn(preview, 'recoveryBlock'), false);
  });
});

test('previewProviderResume classifies all 7 recoveryBlock reasons with secret-free summaries and preserves knownIds/fingerprint', async () => {
  const buildCell00ObservedThenCell01Open = (cell01Attempt) => {
    let state = makeBaseTraversal({ cells: 3, submissions: 3, activeTime: 10000 });
    state = admitNextCell(state);
    state = reserveSubmission(state, '0,0');
    state = dispatchSubmission(state, '0,0');
    state = {
      ...state,
      attempts: state.attempts.map(a => ({ ...a, status: 'observed', knownId: 'secret-snap-hist-00' })),
    };
    state = applyDiscoveryResult(state, '0,0', {
      status: 'success',
      candidates: [{ id: 'p1', name: 'Seed Place', coordinate: { latitude: 51, longitude: -1 } }],
    });
    state = admitNextCell(state);
    const nextCell = Object.entries(state.cells).find(([, c]) => c.outcome === 'running')[0];
    state = reserveSubmission(state, nextCell);
    state = dispatchSubmission(state, nextCell);
    state = {
      ...state,
      attempts: state.attempts.map(a => (a.cellKey === nextCell ? { ...a, ...cell01Attempt } : a)),
    };
    return { state, nextCell };
  };

  // 1. live-owner
  await withTempDb('rb-live-owner-', async path => {
    DurableState.createBound(path, binding, makeObservingState());
    const db = new DatabaseSync(path);
    try { db.prepare('INSERT OR REPLACE INTO owner(id,pid) VALUES(1,?)').run(process.pid); } finally { db.close(); }
    const snap = readOnlyBoundSnapshot(path);
    const expectedFp = providerResumeFingerprint(snap.binding, snap.traversal, snap.checkpointPayload, snap.ownerPid, effectiveResumeLimits(snap.traversal, {}));

    const preview = previewProviderResume(path);
    assert.equal(preview.recovery, 'blocked');
    assert.equal(preview.fingerprint, expectedFp);
    assert.deepEqual(preview.knownIds, [{ attemptId: 'work:0,0:attempt:1', id: 'snap-1' }]);
    assert.equal(preview.recoveryBlock?.reason, 'live-owner');
    assert.deepEqual(preview.recoveryBlock?.blockingAttempts, [
      { attemptId: 'work:0,0:attempt:1', cellKey: '0,0', status: 'observing', hasKnownId: true },
    ]);
    assert.match(preview.recoveryBlock.summary, /wait|active process/i);
    assert.match(preview.recoveryBlock.summary, /export/);
    assert.doesNotMatch(preview.recoveryBlock.summary, /cancel/i);
    assert.doesNotMatch(preview.recoveryBlock.summary, /snap-1/);
  });

  // 2. paused-or-cancelled
  await withTempDb('rb-paused-cancelled-', async path => {
    DurableState.createBound(path, binding, makeObservingState({ recoveryPending: true, paused: true }));
    const preview = previewProviderResume(path);
    assert.equal(preview.recovery, 'blocked');
    assert.equal(preview.recoveryBlock?.reason, 'paused-or-cancelled');
    assert.deepEqual(preview.recoveryBlock?.blockingAttempts, [
      { attemptId: 'work:0,0:attempt:1', cellKey: '0,0', status: 'observing', hasKnownId: true },
    ]);
    assert.match(preview.recoveryBlock.summary, /work:0,0:attempt:1/);
    assert.match(preview.recoveryBlock.summary, /export/);
    assert.match(preview.recoveryBlock.summary, /cancel/);
    assert.doesNotMatch(preview.recoveryBlock.summary, /snap-1/);
  });

  // 3. submission-blocked
  await withTempDb('rb-submission-blocked-', async path => {
    const blocked = makeObservingState({ recoveryPending: true });
    blocked.attempts[0] = { ...blocked.attempts[0], submissionBlockReason: 'invalid-retry-after' };
    DurableState.createBound(path, binding, blocked);
    const preview = previewProviderResume(path);
    assert.equal(preview.recovery, 'blocked');
    assert.equal(preview.recoveryBlock?.reason, 'submission-blocked');
    assert.deepEqual(preview.recoveryBlock?.blockingAttempts, [
      { attemptId: 'work:0,0:attempt:1', cellKey: '0,0', status: 'observing', hasKnownId: true },
    ]);
    assert.match(preview.recoveryBlock.summary, /invalid-retry-after/);
    assert.match(preview.recoveryBlock.summary, /work:0,0:attempt:1/);
    assert.match(preview.recoveryBlock.summary, /export/);
    assert.match(preview.recoveryBlock.summary, /cancel/);
    assert.doesNotMatch(preview.recoveryBlock.summary, /snap-1/);
  });

  // 4. no-open-attempt
  await withTempDb('rb-no-open-attempt-', async path => {
    DurableState.createBound(path, binding, { ...makeBaseTraversal(), recoveryPending: true });
    const preview = previewProviderResume(path);
    assert.equal(preview.recovery, 'blocked');
    assert.equal(preview.recoveryBlock?.reason, 'no-open-attempt');
    assert.deepEqual(preview.recoveryBlock?.blockingAttempts, []);
    assert.match(preview.recoveryBlock.summary, /no open attempt/i);
    assert.match(preview.recoveryBlock.summary, /knownIds/);
    assert.match(preview.recoveryBlock.summary, /export/);
    assert.match(preview.recoveryBlock.summary, /cancel/);
  });

  // 5. multiple-open-attempts
  await withTempDb('rb-multiple-open-', async path => {
    let state = makeObservingState({ recoveryPending: true });
    state = {
      ...state,
      submissions: 2,
      admitted: ['0,0', '0,1'],
      cells: { '0,0': { outcome: 'running' }, '0,1': { outcome: 'running' } },
      attempts: [
        ...state.attempts,
        { id: 'work:0,1:attempt:1', workId: 'work:0,1', cellKey: '0,1', status: 'reserved' },
      ],
    };
    DurableState.createBound(path, binding, state);
    const preview = previewProviderResume(path);
    assert.equal(preview.recovery, 'blocked');
    assert.equal(preview.recoveryBlock?.reason, 'multiple-open-attempts');
    assert.deepEqual(preview.recoveryBlock?.blockingAttempts, [
      { attemptId: 'work:0,0:attempt:1', cellKey: '0,0', status: 'observing', hasKnownId: true },
      { attemptId: 'work:0,1:attempt:1', cellKey: '0,1', status: 'reserved', hasKnownId: false },
    ]);
    assert.match(preview.recoveryBlock.summary, /work:0,0:attempt:1/);
    assert.match(preview.recoveryBlock.summary, /work:0,1:attempt:1/);
    assert.match(preview.recoveryBlock.summary, /export/);
    assert.match(preview.recoveryBlock.summary, /cancel/);
    assert.doesNotMatch(preview.recoveryBlock.summary, /snap-1/);
  });

  // 6. pre-id-attempt (with historical knownId on cell 0,0)
  await withTempDb('rb-pre-id-', async path => {
    const { state, nextCell } = buildCell00ObservedThenCell01Open({ status: 'dispatched' });
    DurableState.createBound(path, binding, { ...state, recoveryPending: true });
    const preview = previewProviderResume(path);
    assert.equal(preview.recovery, 'blocked');
    assert.deepEqual(preview.knownIds, [{ attemptId: 'work:0,0:attempt:1', id: 'secret-snap-hist-00' }]);
    assert.equal(preview.recoveryBlock?.reason, 'pre-id-attempt');
    assert.deepEqual(preview.recoveryBlock?.blockingAttempts, [
      { attemptId: `work:${nextCell}:attempt:1`, cellKey: nextCell, status: 'dispatched', hasKnownId: false },
    ]);
    assert.match(preview.recoveryBlock.summary, new RegExp(`work:${nextCell}:attempt:1`));
    assert.match(preview.recoveryBlock.summary, /historical|knownIds/i);
    assert.match(preview.recoveryBlock.summary, /export/);
    assert.match(preview.recoveryBlock.summary, /cancel/);
    assert.doesNotMatch(preview.recoveryBlock.summary, /secret-snap-hist-00/);
  });

  // 7. ambiguous-recovery-state
  await withTempDb('rb-ambiguous-', async path => {
    const state = makeObservingState({
      recoveryPending: true,
      gaps: [{ cellKey: '0,0', cause: 'partial', scope: 'global', status: 'unresolved' }],
    });
    DurableState.createBound(path, binding, state);
    const preview = previewProviderResume(path);
    assert.equal(preview.recovery, 'blocked');
    assert.equal(preview.recoveryBlock?.reason, 'ambiguous-recovery-state');
    assert.deepEqual(preview.recoveryBlock?.blockingAttempts, [
      { attemptId: 'work:0,0:attempt:1', cellKey: '0,0', status: 'observing', hasKnownId: true },
    ]);
    assert.match(preview.recoveryBlock.summary, /work:0,0:attempt:1/);
    assert.match(preview.recoveryBlock.summary, /export/);
    assert.match(preview.recoveryBlock.summary, /cancel/);
    assert.doesNotMatch(preview.recoveryBlock.summary, /snap-1/);
  });
});

test('previewProviderResume follows deterministic recoveryBlock priority order', async () => {
  // live-owner beats paused-or-cancelled + submission-blocked
  await withTempDb('rb-prio-1-', async path => {
    const s = makeObservingState({ recoveryPending: true, paused: true });
    s.attempts[0] = { ...s.attempts[0], submissionBlockReason: 'invalid-retry-after' };
    DurableState.createBound(path, binding, s);
    const db = new DatabaseSync(path);
    try { db.prepare('INSERT OR REPLACE INTO owner(id,pid) VALUES(1,?)').run(process.pid); } finally { db.close(); }
    assert.equal(previewProviderResume(path).recoveryBlock?.reason, 'live-owner');
  });

  // paused-or-cancelled beats submission-blocked + no-open-attempt
  await withTempDb('rb-prio-2-', async path => {
    const s = makeObservingState({ recoveryPending: true, cancelled: true });
    s.attempts[0] = { ...s.attempts[0], submissionBlockReason: 'invalid-retry-after' };
    DurableState.createBound(path, binding, s);
    assert.equal(previewProviderResume(path).recoveryBlock?.reason, 'paused-or-cancelled');
  });

  // submission-blocked beats multiple-open-attempts
  await withTempDb('rb-prio-3-', async path => {
    let s = makeObservingState({ recoveryPending: true });
    s.attempts[0] = { ...s.attempts[0], submissionBlockReason: 'invalid-retry-after' };
    s = {
      ...s,
      submissions: 2,
      admitted: ['0,0', '0,1'],
      cells: { '0,0': { outcome: 'running' }, '0,1': { outcome: 'running' } },
      attempts: [...s.attempts, { id: 'work:0,1:attempt:1', workId: 'work:0,1', cellKey: '0,1', status: 'reserved' }],
    };
    DurableState.createBound(path, binding, s);
    assert.equal(previewProviderResume(path).recoveryBlock?.reason, 'submission-blocked');
  });

  // pre-id-attempt beats ambiguous-recovery-state (e.g. pre-ID attempt + global gap)
  await withTempDb('rb-prio-4-', async path => {
    let s = admitNextCell(makeBaseTraversal());
    s = reserveSubmission(s, '0,0');
    s = { ...s, recoveryPending: true, gaps: [{ cellKey: '0,0', cause: 'partial', scope: 'global', status: 'unresolved' }] };
    DurableState.createBound(path, binding, s);
    assert.equal(previewProviderResume(path).recoveryBlock?.reason, 'pre-id-attempt');
  });
});
