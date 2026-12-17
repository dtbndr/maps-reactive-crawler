import test from 'node:test';
import assert from 'node:assert/strict';
import { validateGeometry, createTraversal, admitNextCell, applyDiscoveryResult, reserveSubmission, dispatchSubmission, markUncertain, debitActiveTime, observeKnownId, cancelTraversal, reportTraversal, skipAttempt, authorizeResend, pauseTraversal, resumeTraversal, updateTraversalLimits, promoteCellsBlocked } from '../dist/index.js';
const geometry = validateGeometry({ seed: { latitude: 0, longitude: 0 }, spacing: 100, area: { type: 'bbox', south: -1, north: 1, west: -1, east: 1 } });
const narrowGeometry = validateGeometry({ seed: { latitude: 0, longitude: 0 }, spacing: 100, area: { type: 'bbox', south: -0.0001, north: 0.0001, west: -0.0001, east: 0.001 } });
const limits = { cells: 2, submissions: 2, activeTime: 10 };

test('bounded traversal requires explicit finite independent limits', () => {
  assert.throws(() => createTraversal(geometry), /limits/i);
  assert.throws(() => createTraversal(geometry, { cells: 2, submissions: Infinity, activeTime: 10 }), /limits/i);
});
test('last submission slot is charged once and uncertain sends cannot be resent', () => {
  let state = admitNextCell(createTraversal(geometry, limits));
  state = reserveSubmission(state, '0,0');
  state = dispatchSubmission(state, '0,0');
  state = markUncertain(state, '0,0');
  assert.equal(state.submissions, 1);
  assert.throws(() => reserveSubmission(state, '0,0'), /outstanding/);
  state = debitActiveTime(state, 11);
  assert.equal(state.activeTime, 11);
});
test('known-ID observation is allowed after time cap and records observation time', () => {
  let state = admitNextCell(createTraversal(geometry, limits));
  state = dispatchSubmission(reserveSubmission(state, '0,0'), '0,0');
  state = observeKnownId(state, '0,0', 'job-1', 12);
  assert.equal(state.activeTime, 12);
  assert.equal(state.submissions, 1);
  assert.equal(reportTraversal(state).outcome, 'in_progress');
});

test('cancellation preserves uncertain work and reports partial cancellation', () => {
  let state = admitNextCell(createTraversal(geometry, limits));
  state = markUncertain(dispatchSubmission(reserveSubmission(state, '0,0'), '0,0'), '0,0');
  state = cancelTraversal(state);
  assert.throws(() => admitNextCell(state), /cancel/i);
  assert.equal(reportTraversal(state).outcome, 'partial_cancelled');
  assert.equal(state.gaps[0].cause, 'uncertain');
});

test('uncertain attempts require explicit resend authorization or may be skipped with a gap preserved', () => {
  let state = admitNextCell(createTraversal(geometry, limits));
  state = markUncertain(dispatchSubmission(reserveSubmission(state, '0,0'), '0,0'), '0,0');
  state = skipAttempt(state, '0,0');
  assert.equal(state.gaps.length, 1);
  assert.throws(() => reserveSubmission(state, '0,0'), /outstanding|skipped|not running/i);
  let resend = admitNextCell(createTraversal(geometry, limits));
  resend = markUncertain(dispatchSubmission(reserveSubmission(resend, '0,0'), '0,0'), '0,0');
  resend = authorizeResend(resend, '0,0');
  assert.equal(resend.submissions, 2);
});

test('cell cap admits one neighbor, blocks other eligible neighbors, and continues admitted work', () => {
  const caps = { cells: 2, submissions: 10, activeTime: 100 };
  let state = admitNextCell(createTraversal(geometry, caps));
  state = dispatchSubmission(reserveSubmission(state, '0,0'), '0,0');
  state = applyDiscoveryResult(state, '0,0', { status: 'success', candidates: [{ id: 'seed-result' }] });

  assert.equal(state.admitted.length, 2);
  assert.equal(new Set(state.admitted).size, 2);
  assert.equal(state.queue.length, 1);
  assert.equal(state.blocked.length, 3);
  assert.equal(state.submissions, 1);

  const neighbor = state.queue[0];
  state = admitNextCell(state);
  state = dispatchSubmission(reserveSubmission(state, neighbor), neighbor);
  state = applyDiscoveryResult(state, neighbor, { status: 'empty' });

  const report = reportTraversal(state);
  assert.equal(report.outcome, 'partial_limit');
  assert.equal(report.blocked.length, 3);
  assert.equal(report.queue.length, 0);
  assert.equal(report.submissions, 2);
  assert.deepEqual(state.admitted, ['0,0', neighbor]);
  assert.equal(state.cells[neighbor].outcome, 'empty');
});

for (const [label, secondResult] of [
  ['empty', { status: 'empty' }],
  ['isolated failure', { status: 'failed', scope: 'isolated' }],
  ['uncertain send', null],
]) {
  test(`submission cap=2 accounts for attempt 2 (${label}) and denies attempt 3`, () => {
    const caps = { cells: 10, submissions: 2, activeTime: 100 };
    let state = admitNextCell(createTraversal(geometry, caps));
    state = dispatchSubmission(reserveSubmission(state, '0,0'), '0,0');
    state = applyDiscoveryResult(state, '0,0', { status: 'success', candidates: [{ id: 'seed-result' }] });
    const firstNext = state.queue[0];

    state = admitNextCell(state);
    state = dispatchSubmission(reserveSubmission(state, firstNext), firstNext);
    assert.equal(state.submissions, 2);
    if (secondResult === null) state = markUncertain(state, firstNext);
    else state = applyDiscoveryResult(state, firstNext, secondResult);

    assert.equal(state.submissions, 2);
    const remaining = secondResult === null ? state.queue : state.queue;
    assert.ok(remaining.length > 0, 'independent seeded neighbors remain queued');
    const nextCell = remaining[0];
    if (secondResult !== null) state = admitNextCell(state);
    assert.throws(() => reserveSubmission(state, secondResult === null ? firstNext : nextCell), /Submission limit reached/);
    if (secondResult === null) {
      assert.equal(state.gaps.filter(g => g.cause === 'uncertain').length, 1);
      assert.equal(state.attempts.filter(a => a.status === 'reserved' || a.status === 'dispatched' || a.status === 'uncertain').length, 2);
      assert.throws(() => authorizeResend(state, firstNext), /Resend limit reached/);
    } else if (secondResult.status === 'failed') {
      assert.equal(state.gaps.at(-1).cause, 'failed');
      assert.equal(state.gaps.at(-1).scope, 'isolated');
    } else assert.equal(state.gaps.length, 0);

    const report = reportTraversal(state);
    assert.equal(report.outcome, 'partial_limit');
    assert.deepEqual(report.queue, secondResult === null ? remaining : remaining.slice(1));
    assert.equal(report.submissions, 2);
    assert.equal(report.gaps.length, secondResult === null || secondResult.status === 'failed' ? 1 : 0);
  });
}

test('active-time cap at equality blocks new work but permits known-ID observation and result application', () => {
  const caps = { cells: 10, submissions: 10, activeTime: 10 };
  let state = admitNextCell(createTraversal(geometry, caps));
  state = dispatchSubmission(reserveSubmission(state, '0,0'), '0,0');
  state = applyDiscoveryResult(state, '0,0', { status: 'success', candidates: [{ id: 'seed-result' }] });
  const knownCell = state.queue[0];
  state = admitNextCell(state);
  state = dispatchSubmission(reserveSubmission(state, knownCell), knownCell);
  state = debitActiveTime(state, 10);

  assert.throws(() => admitNextCell(state), /Active-time limit/);
  assert.throws(() => reserveSubmission(state, knownCell), /Submission stopped/);
  state = observeKnownId(state, knownCell, 'known-job', 3);
  assert.equal(state.activeTime, 13);
  assert.equal(state.submissions, 2);
  state = applyDiscoveryResult(state, knownCell, { status: 'empty' });
  const report = reportTraversal(state);
  assert.equal(report.outcome, 'partial_limit');
  assert.equal(report.activeTime, 13);
  assert.equal(report.submissions, 2);
  assert.ok(report.queue.length > 0);
});

test('active-time cap reached before dispatch denies reservation', () => {
  const caps = { cells: 2, submissions: 10, activeTime: 10 };
  let state = admitNextCell(createTraversal(geometry, caps));
  state = debitActiveTime(state, 10);
  assert.throws(() => reserveSubmission(state, '0,0'), /Submission stopped/);
  assert.equal(state.submissions, 0);
  assert.equal(state.attempts.length, 0);
  assert.equal(reportTraversal(state).outcome, 'partial_limit');
  assert.equal(reportTraversal(state).stopReason, 'active_time');
});

for (const [label, gapResult, expectedOutcome, expectedCause] of [
  ['isolated failure', { status: 'failed', scope: 'isolated' }, 'failed', 'failed'],
  ['unrecognized result', { status: 'unrecognized' }, 'unrecognized', 'unrecognized'],
]) {
  test(`${label} gap remains visible when a later submission cap stops independent work`, () => {
    const caps = { cells: 10, submissions: 3, activeTime: 100 };
    let state = admitNextCell(createTraversal(geometry, caps));
    state = dispatchSubmission(reserveSubmission(state, '0,0'), '0,0');
    state = applyDiscoveryResult(state, '0,0', { status: 'success', candidates: [{ id: 'seed-result' }] });

    const gapCell = state.queue[0];
    state = admitNextCell(state);
    state = dispatchSubmission(reserveSubmission(state, gapCell), gapCell);
    state = applyDiscoveryResult(state, gapCell, gapResult);

    const independentCell = state.queue[0];
    assert.ok(independentCell);
    state = admitNextCell(state);
    state = dispatchSubmission(reserveSubmission(state, independentCell), independentCell);
    state = applyDiscoveryResult(state, independentCell, { status: 'empty' });

    assert.equal(state.submissions, 3);
    const nextCell = state.queue[0];
    assert.ok(nextCell, 'additional independent work remains queued');
    state = admitNextCell(state);
    assert.throws(() => reserveSubmission(state, nextCell), /Submission limit reached/);

    const report = reportTraversal(state);
    assert.equal(report.outcome, 'partial_limit');
    assert.equal(report.cells[gapCell].outcome, expectedOutcome);
    assert.deepEqual(report.gaps, [{ cellKey: gapCell, cause: expectedCause, ...(expectedCause === 'failed' ? { scope: 'isolated' } : {}) }]);
    assert.equal(report.submissions, 3);
    assert.deepEqual(report.queue, state.queue);
    assert.ok(report.queue.length > 0);
    assert.notEqual(report.outcome, 'complete');
  });
}

test('pause and cap increases preserve cumulative counters and enforce paused transitions', () => {
  const caps = { cells: 2, submissions: 1, activeTime: 10 };
  let state = admitNextCell(createTraversal(geometry, caps));
  state = dispatchSubmission(reserveSubmission(state, '0,0'), '0,0');
  state = applyDiscoveryResult(state, '0,0', { status: 'success', candidates: [{ id: 'seed-result' }] });
  const neighbor = state.queue[0];
  state = admitNextCell(state);
  state = pauseTraversal(state);
  assert.throws(() => reserveSubmission(state, neighbor), /stopped|paused/i);
  state = updateTraversalLimits(state, { cells: 4, submissions: 3, activeTime: 20 });
  assert.equal(state.submissions, 1);
  assert.equal(state.activeTime, 0);
  assert.equal(state.admitted.length, 2);
  state = resumeTraversal(state);
  state = dispatchSubmission(reserveSubmission(state, neighbor), neighbor);
  assert.equal(state.submissions, 2);
  state = debitActiveTime(state, 4);
  assert.equal(state.activeTime, 4);
});

test('decreased caps preserve totals and block work without resetting history', () => {
  const initial = { cells: 4, submissions: 4, activeTime: 20 };
  let state = admitNextCell(createTraversal(geometry, initial));
  state = dispatchSubmission(reserveSubmission(state, '0,0'), '0,0');
  state = debitActiveTime(state, 5);
  state = applyDiscoveryResult(state, '0,0', { status: 'success', candidates: [{ id: 'seed-result' }] });
  const previouslyAdmitted = [...state.admitted];
  state = updateTraversalLimits(state, { cells: 1, submissions: 0, activeTime: 4 });
  assert.equal(state.submissions, 1);
  assert.equal(state.activeTime, 5);
  assert.deepEqual(state.admitted, previouslyAdmitted);
  assert.throws(() => admitNextCell(state), /Active-time limit/);
  assert.equal(reportTraversal(state).outcome, 'partial_limit');
  assert.ok(reportTraversal(state).blocked.length > 0);
});

test('global failure pauses new work and cancellation takes outcome precedence', () => {
  let state = admitNextCell(createTraversal(geometry, { cells: 4, submissions: 10, activeTime: 100 }));
  state = dispatchSubmission(reserveSubmission(state, '0,0'), '0,0');
  state = applyDiscoveryResult(state, '0,0', { status: 'failed', scope: 'global' });
  assert.equal(state.paused, true);
  assert.throws(() => admitNextCell(state), /paused/i);
  assert.equal(reportTraversal(state).outcome, 'partial_gaps');
  state = cancelTraversal(state);
  assert.equal(reportTraversal(state).outcome, 'partial_cancelled');
});

test('dispatch is denied after time stop, pause, and cancellation', () => {
  for (const stop of [s => debitActiveTime(s, 10), pauseTraversal, cancelTraversal]) {
    let state = admitNextCell(createTraversal(geometry, { cells: 2, submissions: 2, activeTime: 10 }));
    state = reserveSubmission(state, '0,0');
    state = stop(state);
    assert.throws(() => dispatchSubmission(state, '0,0'), /stopped|paused|cancelled/i);
  }
});

test('result after stop is recorded without neighbor admission or predecessor mutation', () => {
  let state = admitNextCell(createTraversal(geometry, { cells: 10, submissions: 3, activeTime: 10 }));
  state = dispatchSubmission(reserveSubmission(state, '0,0'), '0,0');
  state = markUncertain(state, '0,0');
  const before = state;
  state = observeKnownId(state, '0,0', 'job-recovered', 10);
  const observed = state;
  const result = applyDiscoveryResult(state, '0,0', { status: 'success', candidates: [{ id: 'x' }] });
  assert.equal(result.cells['0,0'].outcome, 'nonempty');
  assert.equal(result.queue.length, 0);
  assert.equal(result.admitted.length, 1);
  assert.equal(before.blocked.length, 0);
  assert.equal(observed.blocked.length, 0);
});

test('known ID observation cannot be followed by an ordinary duplicate reservation', () => {
  let state = admitNextCell(createTraversal(geometry, { cells: 2, submissions: 5, activeTime: 50 }));
  state = dispatchSubmission(reserveSubmission(state, '0,0'), '0,0');
  state = observeKnownId(state, '0,0', 'job-1', 1);
  assert.throws(() => reserveSubmission(state, '0,0'), /outstanding|observed/i);
});

test('verified known-ID result resolves its uncertain gap while preserving history', () => {
  let state = admitNextCell(createTraversal(geometry, { cells: 2, submissions: 3, activeTime: 20 }));
  state = dispatchSubmission(reserveSubmission(state, '0,0'), '0,0');
  state = markUncertain(state, '0,0');
  state = observeKnownId(state, '0,0', 'recovered-id', 1);
  state = applyDiscoveryResult(state, '0,0', { status: 'empty' });
  assert.equal(state.gaps.length, 1);
  assert.equal(state.gaps[0].status, 'resolved');
  assert.equal(reportTraversal(state).gaps.length, 0);
  assert.equal(reportTraversal(state).outcome, 'partial_empty_success');
});

test('authorized resend result resolves only its matching uncertain gap', () => {
  let state = admitNextCell(createTraversal(geometry, { cells: 2, submissions: 3, activeTime: 20 }));
  state = markUncertain(dispatchSubmission(reserveSubmission(state, '0,0'), '0,0'), '0,0');
  state = authorizeResend(state, '0,0');
  state = dispatchSubmission(state, '0,0');
  state = applyDiscoveryResult(state, '0,0', { status: 'empty' });
  assert.equal(state.gaps.length, 1);
  assert.equal(state.gaps[0].status, 'resolved');
  assert.equal(reportTraversal(state).gaps.length, 0);
  assert.equal(state.submissions, 2);
});

test('reports the stop reason that prevents queued work', () => {
  let timeLimited = admitNextCell(createTraversal(geometry, { cells: 2, submissions: 5, activeTime: 1 }));
  timeLimited = dispatchSubmission(reserveSubmission(timeLimited, '0,0'), '0,0');
  timeLimited = applyDiscoveryResult(timeLimited, '0,0', { status: 'success', candidates: [{ id: 'seed-result' }] });
  timeLimited = debitActiveTime(timeLimited, 1);
  assert.equal(reportTraversal(timeLimited).stopReason, 'active_time');
  assert.equal(reportTraversal(timeLimited).outcome, 'partial_limit');

  let submissionLimited = admitNextCell(createTraversal(geometry, { cells: 5, submissions: 1, activeTime: 20 }));
  submissionLimited = dispatchSubmission(reserveSubmission(submissionLimited, '0,0'), '0,0');
  submissionLimited = applyDiscoveryResult(submissionLimited, '0,0', { status: 'success', candidates: [{ id: 'seed-result' }] });
  assert.equal(reportTraversal(submissionLimited).stopReason, 'submissions');
});

test('reserved last slot and known-ID observation are not reported as prevented limits', () => {
  let reserved = admitNextCell(createTraversal(geometry, { cells: 2, submissions: 1, activeTime: 10 }));
  reserved = reserveSubmission(reserved, '0,0');
  assert.equal(reportTraversal(reserved).stopReason, 'in_progress');
  assert.equal(reportTraversal(reserved).outcome, 'in_progress');

  let timeBlocked = admitNextCell(createTraversal(geometry, { cells: 2, submissions: 2, activeTime: 1 }));
  timeBlocked = reserveSubmission(timeBlocked, '0,0');
  timeBlocked = debitActiveTime(timeBlocked, 1);
  assert.equal(reportTraversal(timeBlocked).stopReason, 'active_time');
  assert.equal(reportTraversal(timeBlocked).outcome, 'partial_limit');

  let known = admitNextCell(createTraversal(geometry, { cells: 2, submissions: 2, activeTime: 10 }));
  known = dispatchSubmission(reserveSubmission(known, '0,0'), '0,0');
  known = observeKnownId(known, '0,0', 'known', 10);
  assert.equal(reportTraversal(known).stopReason, 'in_progress');
  assert.equal(reportTraversal(known).outcome, 'in_progress');
  const fresh = reportTraversal(createTraversal(geometry, { cells: 2, submissions: 2, activeTime: 10 }));
  assert.equal(fresh.stopReason, 'in_progress');
  assert.equal(fresh.outcome, 'in_progress');

  const submissionBlocked = reportTraversal(admitNextCell(createTraversal(geometry, { cells: 2, submissions: 0, activeTime: 10 })));
  assert.equal(submissionBlocked.stopReason, 'submissions');
  assert.equal(submissionBlocked.outcome, 'partial_limit');

  let timeState = admitNextCell(createTraversal(geometry, { cells: 2, submissions: 2, activeTime: 1 }));
  timeState = debitActiveTime(timeState, 1);
  const unreservedTimeBlocked = reportTraversal(timeState);
  assert.equal(unreservedTimeBlocked.stopReason, 'active_time');
  assert.equal(unreservedTimeBlocked.outcome, 'partial_limit');
});

test('historical completed-cell attempts do not mask next cell blocked by submission cap', () => {
  let state = admitNextCell(createTraversal(narrowGeometry, { cells: 2, submissions: 1, activeTime: 10 }));
  state = dispatchSubmission(reserveSubmission(state, '0,0'), '0,0');
  state = applyDiscoveryResult(state, '0,0', { status: 'success', candidates: [{ id: 'east' }] });
  state = admitNextCell(state);
  assert.deepEqual(state.queue, []);
  assert.deepEqual(state.blocked, []);
  assert.equal(state.cells['1,0'].outcome, 'running');
  assert.throws(() => reserveSubmission(state, '1,0'), /submission/i);
  assert.equal(reportTraversal(state).stopReason, 'submissions');
  assert.equal(reportTraversal(state).outcome, 'partial_limit');
});

test('historical completed-cell attempts do not mask next cell blocked by active-time cap', () => {
  let state = admitNextCell(createTraversal(narrowGeometry, { cells: 2, submissions: 2, activeTime: 10 }));
  state = dispatchSubmission(reserveSubmission(state, '0,0'), '0,0');
  state = applyDiscoveryResult(state, '0,0', { status: 'success', candidates: [{ id: 'east' }] });
  state = admitNextCell(state);
  assert.deepEqual(state.queue, []);
  assert.deepEqual(state.blocked, []);
  assert.equal(state.cells['1,0'].outcome, 'running');
  state = debitActiveTime(state, 10);
  assert.throws(() => reserveSubmission(state, '1,0'), /stopped/i);
  assert.equal(reportTraversal(state).stopReason, 'active_time');
  assert.equal(reportTraversal(state).outcome, 'partial_limit');
});

test('lowered submission cap prevents dispatch without refunding reservation', () => {
  let state = admitNextCell(createTraversal(geometry, { cells: 1, submissions: 2, activeTime: 10 }));
  state = reserveSubmission(state, '0,0');
  state = updateTraversalLimits(state, { cells: 1, submissions: 0, activeTime: 10 });
  assert.throws(() => dispatchSubmission(state, '0,0'), /submission limit/i);
  assert.equal(reportTraversal(state).stopReason, 'submissions');
  assert.equal(reportTraversal(state).outcome, 'partial_limit');
  assert.equal(state.submissions, 1);
  let equality = admitNextCell(createTraversal(geometry, { cells: 1, submissions: 1, activeTime: 10 }));
  equality = dispatchSubmission(reserveSubmission(equality, '0,0'), '0,0');
  assert.equal(equality.attempts[0].status, 'dispatched');
});

test('failed resend does not resolve original uncertainty history', () => {
  let state = admitNextCell(createTraversal(geometry, { cells: 1, submissions: 3, activeTime: 10 }));
  state = markUncertain(dispatchSubmission(reserveSubmission(state, '0,0'), '0,0'), '0,0');
  state = authorizeResend(state, '0,0');
  state = dispatchSubmission(state, '0,0');
  state = applyDiscoveryResult(state, '0,0', { status: 'failed', scope: 'isolated' });
  assert.equal(state.gaps.find(g => g.cause === 'uncertain').status, 'unresolved');
  assert.ok(reportTraversal(state).gaps.some(g => g.cause === 'uncertain'));
});

test('queued initial work and running work cannot be reported complete', () => {
  const queued = createTraversal(geometry, { cells: 2, submissions: 3, activeTime: 20 });
  assert.notEqual(reportTraversal(queued).outcome, 'complete');
  let running = admitNextCell(queued);
  running = dispatchSubmission(reserveSubmission(running, '0,0'), '0,0');
  assert.notEqual(reportTraversal(running).outcome, 'complete');
});

test('discovery result cannot be applied before a submission is dispatched', () => {
  const state = admitNextCell(createTraversal(geometry, limits));
  assert.throws(() => applyDiscoveryResult(state, '0,0', { status: 'empty' }), /dispatched/i);
});

// ============================================================================
// Strictly cells-blocked tracking and promoteCellsBlocked contracts
// ============================================================================

function makeCellsBlockedState(cellLimit = 1, activeTime = 100) {
  let state = admitNextCell(createTraversal(geometry, { cells: cellLimit, submissions: 10, activeTime }));
  state = dispatchSubmission(reserveSubmission(state, '0,0'), '0,0');
  state = applyDiscoveryResult(state, '0,0', { status: 'success', candidates: [{ id: 'seed-1' }] });
  return state;
}

test('createTraversal initializes cellsBlocked to an empty array', () => {
  const state = createTraversal(geometry, { cells: 2, submissions: 2, activeTime: 10 });
  assert.deepEqual(state.cellsBlocked, []);
});

test('applyDiscoveryResult records strictly cells-blocked neighbors in discovery order', () => {
  const state = makeCellsBlockedState(2);
  // neighbors(0,0) = [[0,1], [0,-1], [1,0], [-1,0]] -> 0,1 admitted; rest strictly cells-blocked
  assert.deepEqual(state.admitted, ['0,0', '0,1']);
  assert.deepEqual(state.blocked, ['0,-1', '1,0', '-1,0']);
  assert.deepEqual(state.cellsBlocked, ['0,-1', '1,0', '-1,0']);
});

test('applyDiscoveryResult does not record cellsBlocked when blocked by paused, cancelled, or activeTime', () => {
  for (const [label, stop] of [
    ['paused', s => pauseTraversal(s)],
    ['cancelled', s => cancelTraversal(s)],
    ['activeTime', s => debitActiveTime(s, 100)],
  ]) {
    let state = admitNextCell(createTraversal(geometry, { cells: 1, submissions: 10, activeTime: 100 }));
    state = dispatchSubmission(reserveSubmission(state, '0,0'), '0,0');
    state = stop(state);
    state = applyDiscoveryResult(state, '0,0', { status: 'success', candidates: [{ id: 'seed-1' }] });
    assert.equal(state.blocked.length, 4, `${label}: neighbors should be recorded in blocked`);
    assert.deepEqual(state.cellsBlocked, [], `${label}: neighbors must not be recorded in cellsBlocked`);
  }
});

test('applyDiscoveryResult never upgrades a key already in blocked for a non-cells reason to cellsBlocked', () => {
  // Expand 0,0 with cells=2 so 0,1 is admitted and 0,-1, 1,0, -1,0 are cellsBlocked.
  // Actually set up a cell 1,0 already blocked due to activeTime, then expand 0,1 (whose neighbor is 1,1; use 0,0 -> 0,1 -> 1,1 -> 1,0 or seed with blocked=['1,0']).
  let state = admitNextCell(createTraversal(geometry, { cells: 2, submissions: 10, activeTime: 100 }));
  state = dispatchSubmission(reserveSubmission(state, '0,0'), '0,0');
  state = { ...state, blocked: ['1,0'], cellsBlocked: [] };
  state = applyDiscoveryResult(state, '0,0', { status: 'success', candidates: [{ id: 'seed-1' }] });
  assert.ok(state.blocked.includes('1,0'));
  assert.equal(state.cellsBlocked.includes('1,0'), false, 'previously blocked key must not be upgraded to cellsBlocked');
  assert.deepEqual(state.cellsBlocked, ['0,-1', '-1,0']);
});

test('applyDiscoveryResult prunes newly admitted key from blocked and cellsBlocked when admitted after updateTraversalLimits', () => {
  // Seed 0,0 with cells=1 blocks 0,1, 0,-1, 1,0, -1,0 in both blocked and cellsBlocked.
  // Raise limits.cells directly via updateTraversalLimits (no promoteCellsBlocked) and simulate admitting 0,1 on expansion from 1,1 (neighbor 0,1) or 0,0 -> 0,1.
  let state = makeCellsBlockedState(2); // admitted: ['0,0', '0,1'], blocked/cellsBlocked: ['0,-1', '1,0', '-1,0']
  // Now raise cells to 5 without promoting, then expand 0,1? Its neighbors are [0,2], [0,0], [1,1], [-1,1] (not 1,0).
  // Use a state where 0,1 is in blocked & cellsBlocked, raise cells to 3, and expand 0,0.
  let direct = admitNextCell(createTraversal(geometry, { cells: 3, submissions: 10, activeTime: 100 }));
  direct = dispatchSubmission(reserveSubmission(direct, '0,0'), '0,0');
  direct = { ...direct, blocked: ['0,1', '0,-1'], cellsBlocked: ['0,1', '0,-1'] };
  direct = applyDiscoveryResult(direct, '0,0', { status: 'success', candidates: [{ id: 'seed-1' }] });
  assert.ok(direct.admitted.includes('0,1'));
  assert.ok(direct.admitted.includes('0,-1'));
  assert.equal(direct.blocked.includes('0,1'), false);
  assert.equal(direct.cellsBlocked.includes('0,1'), false);
  assert.equal(direct.blocked.includes('0,-1'), false);
  assert.equal(direct.cellsBlocked.includes('0,-1'), false);
});

test('promoteCellsBlocked promotes FIFO up to limits.cells - admitted.length and preserves remainder', () => {
  let state = makeCellsBlockedState(1); // admitted: ['0,0'], blocked & cellsBlocked: ['0,1', '0,-1', '1,0', '-1,0']
  state = updateTraversalLimits(state, { cells: 3, submissions: 10, activeTime: 100 });
  assert.deepEqual(state.admitted, ['0,0'], 'updateTraversalLimits must remain non-promoting');

  const promoted = promoteCellsBlocked(state);
  assert.deepEqual(promoted.admitted, ['0,0', '0,1', '0,-1']);
  assert.deepEqual(promoted.queue, ['0,1', '0,-1']);
  assert.deepEqual(promoted.cells['0,1'], { outcome: 'queued' });
  assert.deepEqual(promoted.cells['0,-1'], { outcome: 'queued' });
  assert.deepEqual(promoted.blocked, ['1,0', '-1,0']);
  assert.deepEqual(promoted.cellsBlocked, ['1,0', '-1,0']);
});

test('promoteCellsBlocked fails closed on untagged blocked entries (cellsBlocked omitted or key absent)', () => {
  let state = makeCellsBlockedState(1);
  state = updateTraversalLimits(state, { cells: 5, submissions: 10, activeTime: 100 });
  // Positive control: with cellsBlocked intact, promotion happens.
  assert.equal(promoteCellsBlocked(state).admitted.length, 5);

  const legacyOmitted = { ...state, cellsBlocked: undefined };
  const afterOmitted = promoteCellsBlocked(legacyOmitted);
  assert.deepEqual(afterOmitted.admitted, ['0,0']);
  assert.deepEqual(afterOmitted.blocked, state.blocked);

  const partialTagged = { ...state, cellsBlocked: ['1,0'] };
  const afterPartial = promoteCellsBlocked(partialTagged);
  assert.deepEqual(afterPartial.admitted, ['0,0', '1,0']);
  assert.deepEqual(afterPartial.blocked, ['0,1', '0,-1', '-1,0']);
  assert.deepEqual(afterPartial.cellsBlocked, []);
});

test('promoteCellsBlocked is a no-op under every stop, recovery, and gap gate (with positive control)', () => {
  let base = makeCellsBlockedState(1);
  base = updateTraversalLimits(base, { cells: 3, submissions: 10, activeTime: 100 });

  // Positive control: open gates promote 2 cells.
  assert.equal(promoteCellsBlocked(base).admitted.length, 3);

  const gatedCases = [
    ['paused', { ...base, paused: true }],
    ['cancelled', { ...base, cancelled: true }],
    ['recoveryPending', { ...base, recoveryPending: true }],
    ['activeInterval', { ...base, activeInterval: true }],
    ['activeTime at limit', { ...base, activeTime: 100 }],
    ['unresolvedSubmissionBlock', {
      ...base,
      attempts: [{ ...base.attempts[0], status: 'uncertain', submissionBlockReason: 'invalid-retry-after' }],
    }],
    ['unresolved global gap', {
      ...base,
      gaps: [{ cellKey: '0,0', cause: 'failed', scope: 'global', status: 'unresolved' }],
    }],
    ['unresolved detailGaps', {
      ...base,
      detailGaps: [{ workId: 'detail:observation:1', identity: 'observation:1', observationIds: ['work:0,0:attempt:1:observation:1'], status: 'unresolved' }],
    }],
    ['unknown-ID detailWork (dispatched without knownId)', {
      ...base,
      detailWork: [{
        id: 'detail:observation:work:0,0:attempt:1:observation:1',
        status: 'dispatched',
        identity: 'observation:work:0,0:attempt:1:observation:1',
        observationIds: ['work:0,0:attempt:1:observation:1'],
        attempts: [{ id: 'detail:observation:work:0,0:attempt:1:observation:1:attempt:1', status: 'dispatched' }],
      }],
    }],
  ];

  for (const [label, gated] of gatedCases) {
    const result = promoteCellsBlocked(gated);
    assert.deepEqual(result.admitted, ['0,0'], `${label}: must not promote`);
    assert.deepEqual(result.queue, [], `${label}: queue must remain empty`);
    assert.deepEqual(result.cellsBlocked, gated.cellsBlocked, `${label}: cellsBlocked must remain unchanged`);
  }
});
