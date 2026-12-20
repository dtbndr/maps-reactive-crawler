import type { DurableState } from './durable-state.js';
import { submitOnce, observeOnce, retrieveOnce, type SyntheticTransport, type HandoffBounds } from './bright-data-handoff.js';
import { mapAdmittedDiscoveryRequest, type Candidate } from './bright-data-mapping.js';
import { admitNextCell, reserveSubmission, dispatchSubmission, confirmNoSend, markUncertain, applyDiscoveryResult, unresolvedSubmissionBlock, promoteCellsBlocked, type Attempt, type TraversalState } from './traversal.js';

export type ProviderRecoveryMode = 'none' | 'known-snapshot' | 'blocked';

export type ProviderRecoveryBlockReason =
  | 'live-owner'
  | 'paused-or-cancelled'
  | 'submission-blocked'
  | 'pre-id-attempt'
  | 'multiple-open-attempts'
  | 'no-open-attempt'
  | 'ambiguous-recovery-state';

export type ProviderRecoveryBlockingAttempt = {
  attemptId: string;
  cellKey: string;
  status: string;
  hasKnownId: boolean;
};

export type ProviderRecoveryBlock = {
  reason: ProviderRecoveryBlockReason;
  summary: string;
  blockingAttempts: ProviderRecoveryBlockingAttempt[];
};

const OPEN_ATTEMPT_STATUSES = ['reserved', 'dispatched', 'uncertain', 'observing'];

const hasTrimmedKnownId = (knownId: string | undefined): boolean =>
  typeof knownId === 'string' && knownId.trim().length > 0;

const toBlockingAttempt = (attempt: Attempt): ProviderRecoveryBlockingAttempt => ({
  attemptId: attempt.id,
  cellKey: attempt.cellKey,
  status: attempt.status,
  hasKnownId: hasTrimmedKnownId(attempt.knownId),
});

const formatBlockingAttempts = (attempts: ProviderRecoveryBlockingAttempt[]): string =>
  attempts
    .map(a => `${a.attemptId} (cell ${a.cellKey}, status=${a.status}, knownId=${a.hasKnownId ? 'present' : 'absent'})`)
    .join('; ');

const BLOCKED_RECOVERY_GUIDANCE =
  'Read-only export/export_results still works; run cancel/cancel_crawl if abandoning discovery to unlock enrichment on already-collected places.';

export function canAutoRecoverKnownSnapshot(state: TraversalState): boolean {
  if (state.paused || state.cancelled) return false;
  if (unresolvedSubmissionBlock(state) !== undefined) return false;
  const openAttempts = state.attempts.filter(a => OPEN_ATTEMPT_STATUSES.includes(a.status));
  if (openAttempts.length !== 1) return false;
  const attempt = openAttempts[0]!;
  if (!hasTrimmedKnownId(attempt.knownId)) return false;
  if (state.attempts.findLast(a => a.cellKey === attempt.cellKey)?.id !== attempt.id) return false;
  const hasSameCellPartial = state.gaps.some(
    g => g.status !== 'resolved' && g.status !== 'skipped' && g.cause === 'partial' && g.cellKey === attempt.cellKey,
  );
  if (hasSameCellPartial) return false;
  const blockingGaps = state.gaps.filter(isBlockingGap);
  if (attempt.status === 'observing') {
    return state.cells[attempt.cellKey]?.outcome === 'running' && blockingGaps.length === 0;
  }
  if (attempt.status === 'uncertain' && attempt.observationDisposition === 'stopped') {
    return (
      state.cells[attempt.cellKey]?.outcome === 'parked' &&
      state.attempts.filter(a => a.cellKey === attempt.cellKey).length === 1 &&
      blockingGaps.length === 1 &&
      blockingGaps[0]!.id === undefined &&
      blockingGaps[0]!.cellKey === attempt.cellKey &&
      blockingGaps[0]!.cause === 'uncertain' &&
      blockingGaps[0]!.scope === 'isolated' &&
      blockingGaps[0]!.status === 'unresolved'
    );
  }
  return false;
}

export function classifyProviderRecovery(
  state: TraversalState,
  owner: { pid: number | null; alive: boolean } = { pid: null, alive: false },
): ProviderRecoveryMode {
  if (owner.alive === true) return 'blocked';
  const staleOwnerWithoutCleanPause = owner.pid !== null && !owner.alive && !state.cleanPauseEvidence;
  const interrupted = state.recoveryPending === true || state.activeInterval === true || staleOwnerWithoutCleanPause;
  if (!interrupted) return 'none';
  return canAutoRecoverKnownSnapshot(state) ? 'known-snapshot' : 'blocked';
}

export function describeProviderRecoveryBlock(
  state: TraversalState,
  owner: { pid: number | null; alive: boolean } = { pid: null, alive: false },
): ProviderRecoveryBlock | undefined {
  if (classifyProviderRecovery(state, owner) !== 'blocked') return undefined;

  const openAttempts = state.attempts.filter(a => OPEN_ATTEMPT_STATUSES.includes(a.status));
  const openBlocking = openAttempts.map(toBlockingAttempt);

  if (owner.alive === true) {
    const attemptDetail = openBlocking.length
      ? `open attempt(s): ${formatBlockingAttempts(openBlocking)}; historical knownIds are separate from active ownership`
      : 'historical knownIds do not override active ownership';
    return {
      reason: 'live-owner',
      summary: `Recovery blocked: checkpoint is currently owned by a live process (${attemptDetail}). Wait for the active process to finish before resuming; read-only export/export_results still works.`,
      blockingAttempts: openBlocking,
    };
  }

  if (state.paused || state.cancelled) {
    const stateLabel = state.paused && state.cancelled ? 'paused and cancelled' : state.cancelled ? 'cancelled' : 'paused';
    const attemptDetail = openBlocking.length
      ? `open attempt(s): ${formatBlockingAttempts(openBlocking)}; distinct from historical knownIds`
      : 'historical knownIds cannot be auto-recovered';
    return {
      reason: 'paused-or-cancelled',
      summary: `Recovery blocked: interrupted checkpoint is ${stateLabel} (${attemptDetail}). ${BLOCKED_RECOVERY_GUIDANCE}`,
      blockingAttempts: openBlocking,
    };
  }

  const submissionBlock = unresolvedSubmissionBlock(state);
  if (submissionBlock !== undefined) {
    const blockedAttempts = state.attempts
      .filter(a => ['dispatched', 'observing', 'uncertain'].includes(a.status) && a.submissionBlockReason !== undefined)
      .map(toBlockingAttempt);
    return {
      reason: 'submission-blocked',
      summary: `Recovery blocked: unresolved submission block (${submissionBlock}) on ${formatBlockingAttempts(blockedAttempts)} (distinct from historical knownIds). ${BLOCKED_RECOVERY_GUIDANCE}`,
      blockingAttempts: blockedAttempts,
    };
  }

  if (openAttempts.length === 0) {
    return {
      reason: 'no-open-attempt',
      summary: `Recovery blocked: interrupted checkpoint has no open attempt to auto-recover (any entries in knownIds are historical). ${BLOCKED_RECOVERY_GUIDANCE}`,
      blockingAttempts: [],
    };
  }

  if (openAttempts.length > 1) {
    return {
      reason: 'multiple-open-attempts',
      summary: `Recovery blocked: multiple open attempts present (${formatBlockingAttempts(openBlocking)}; distinct from historical knownIds). ${BLOCKED_RECOVERY_GUIDANCE}`,
      blockingAttempts: openBlocking,
    };
  }

  const single = openBlocking[0]!;
  if (!single.hasKnownId) {
    return {
      reason: 'pre-id-attempt',
      summary: `Recovery blocked: open attempt ${formatBlockingAttempts([single])} has no acknowledged snapshot ID (any entries in knownIds are historical from other attempts) and cannot be auto-resent. ${BLOCKED_RECOVERY_GUIDANCE}`,
      blockingAttempts: [single],
    };
  }

  return {
    reason: 'ambiguous-recovery-state',
    summary: `Recovery blocked: ambiguous recovery state for ${formatBlockingAttempts([single])} (cannot safely auto-recover despite knownIds). ${BLOCKED_RECOVERY_GUIDANCE}`,
    blockingAttempts: [single],
  };
}

export const DEFAULT_WAIT_POLL_INTERVAL_MS = 5000;
export const MAX_TIMER_MILLISECONDS = 2147483647;
export type WaitBounds = { pollIntervalMs?: number; maxWaitMs?: number; sleep?: (milliseconds: number) => Promise<void> };
type Clock = { monotonicNow: () => number; wallNow?: () => number };
const defaultClock: Clock = { monotonicNow: () => performance.now(), wallNow: () => Date.now() };
function wallSample(clock: Clock): number { try { return (clock.wallNow ?? Date.now)(); } catch { return NaN; } }
function retryReady(state: DurableState, attempt: Attempt, clock: Clock): boolean {
  if (!attempt.retryAfterSeconds) return true;
  const now = wallSample(clock);
  if (!Number.isSafeInteger(now) || now < 0 || attempt.retryAfterNotBeforeEpochMs === undefined || attempt.retryAfterLastWallEpochMs === undefined || now < attempt.retryAfterLastWallEpochMs) return false;
  state.transitionTraversal(s => ({ ...s, attempts: s.attempts.map(a => a.id === attempt.id ? { ...a, retryAfterLastWallEpochMs: now } : a) }));
  return now >= attempt.retryAfterNotBeforeEpochMs;
}

const defaultSleep = (milliseconds: number): Promise<void> => new Promise(resolve => setTimeout(resolve, milliseconds));

/** Remaining local budget in ms: persisted active time and both caller deadlines, from real time. */
function remainingBudget(state: DurableState, bounds: { activeUntil: number; observationDeadline: number }): number {
  const current = state.readTraversal();
  return Math.min(current.limits.activeTime - current.activeTime, bounds.activeUntil - Date.now(), bounds.observationDeadline - Date.now());
}

/** Sleep outside any active interval; debit the sleep to persisted active time even if it is interrupted. */
async function sleepDebited(state: DurableState, milliseconds: number, sleep: (milliseconds: number) => Promise<void>, clock: Clock): Promise<void> {
  const started = clock.monotonicNow();
  try { await sleep(milliseconds); } finally {
    const now = clock.monotonicNow();
    const spent = Number.isFinite(started) && Number.isFinite(now) && now >= started ? now - started : milliseconds;
    state.transitionTraversal(s => ({ ...s, activeTime: s.activeTime + spent }));
  }
}

const isBlockingGap = (g: { cause: string; scope?: string; status?: string }): boolean =>
  g.status !== 'resolved' && g.status !== 'skipped' && !(g.cause === 'partial' && g.scope === 'isolated');

function toDiscoveryCandidate(candidate: Candidate) {
  return {
    id: candidate.placeId,
    name: candidate.name,
    ...(candidate.coordinates ? { coordinate: { latitude: candidate.coordinates.lat, longitude: candidate.coordinates.lon } } : {}),
    ...(candidate.address !== undefined ? { address: candidate.address } : {}),
    ...(candidate.url !== undefined ? { url: candidate.url } : {}),
    ...(candidate.category !== undefined ? { category: candidate.category } : {}),
    ...(candidate.rating !== undefined ? { rating: candidate.rating } : {}),
    ...(candidate.reviewsCount !== undefined ? { reviewsCount: candidate.reviewsCount } : {}),
    ...(candidate.phoneNumber !== undefined ? { phoneNumber: candidate.phoneNumber } : {}),
    ...(candidate.website !== undefined ? { website: candidate.website } : {}),
    ...(candidate.openHours !== undefined ? { openHours: candidate.openHours } : {}),
    ...(candidate.permanentlyClosed !== undefined ? { permanentlyClosed: candidate.permanentlyClosed } : {}),
    ...(candidate.temporarilyClosed !== undefined ? { temporarilyClosed: candidate.temporarilyClosed } : {}),
    ...(candidate.isClaimed !== undefined ? { isClaimed: candidate.isClaimed } : {}),
    ...(candidate.allCategories !== undefined ? { allCategories: candidate.allCategories } : {}),
    ...(candidate.cid !== undefined ? { cid: candidate.cid } : {}),
    ...(candidate.reservationLink !== undefined ? { reservationLink: candidate.reservationLink } : {}),
    ...(candidate.webResults !== undefined ? { webResults: candidate.webResults } : {}),
    ...(candidate.description !== undefined ? { description: candidate.description } : {}),
    ...(candidate.about !== undefined ? { about: candidate.about } : {}),
    ...(candidate.servicesProvided !== undefined ? { servicesProvided: candidate.servicesProvided } : {}),
  };
}

/** Offline injected-transport runner. The caller owns the bound checkpoint for the whole invocation. */
export async function runSyntheticBrightData(state: DurableState, transport: SyntheticTransport & { retrieve(id: string, signal?: AbortSignal): Promise<{ status: number; body: unknown }> }, bounds: HandoffBounds & { maxObservations: number; observationDeadline: number; wait?: WaitBounds }, clock: Clock = defaultClock): Promise<{ reason: string }> {
  state.providerBinding();
  const wait = bounds.wait;
  const pollIntervalMs = wait?.pollIntervalMs ?? DEFAULT_WAIT_POLL_INTERVAL_MS;
  const maxWaitMs = wait?.maxWaitMs;
  if (wait) {
    if (!Number.isFinite(pollIntervalMs) || pollIntervalMs <= 0 || pollIntervalMs > MAX_TIMER_MILLISECONDS) throw new Error('Invalid wait bounds');
    if (maxWaitMs !== undefined && (!Number.isSafeInteger(maxWaitMs) || maxWaitMs < 1 || maxWaitMs > MAX_TIMER_MILLISECONDS)) throw new Error('Invalid wait bounds');
    if (!Number.isSafeInteger(bounds.maxObservations) || bounds.maxObservations < 1) throw new Error('Invalid observation bounds');
  }
  const waitStarted = maxWaitMs !== undefined ? clock.monotonicNow() : 0;
  const remainingWaitSlice = (): number => {
    if (maxWaitMs === undefined) return Number.POSITIVE_INFINITY;
    const now = clock.monotonicNow();
    if (!Number.isFinite(waitStarted) || !Number.isFinite(now) || now < waitStarted) return 0;
    return maxWaitMs - (now - waitStarted);
  };
  const sleepBudget = (): number => {
    const budget = remainingBudget(state, bounds);
    return maxWaitMs !== undefined ? Math.min(budget, remainingWaitSlice()) : budget;
  };
  const sleep = wait?.sleep ?? defaultSleep;
  let observations = 0;
  let madeProgress = false;
  for (;;) {
    let current = state.readTraversal();
    const submissionBlock = unresolvedSubmissionBlock(current);
    if (submissionBlock) return { reason: submissionBlock };
    if (current.paused || current.cancelled || current.activeInterval) return { reason: 'unavailable' };
    if (current.recoveryPending) {
      if (!canAutoRecoverKnownSnapshot(current)) return { reason: 'unavailable' };
      state.transitionTraversal(s => ({ ...s, recoveryPending: false }));
      current = state.readTraversal();
    }
    // A crash can leave a durable dispatch without an acknowledgement. Never resend it.
    const interrupted = current.attempts.filter(a => a.status === 'dispatched' && !a.knownId);
    if (interrupted.length === 1 && current.cells[interrupted[0]!.cellKey]?.outcome === 'running' && current.attempts.findLast(a => a.cellKey === interrupted[0]!.cellKey)?.id === interrupted[0]!.id) {
      state.transitionTraversal(s => markUncertain(s, interrupted[0]!.cellKey));
      return { reason: 'gap' };
    }
    if (current.activeTime >= current.limits.activeTime || Date.now() >= bounds.activeUntil || Date.now() >= bounds.observationDeadline) return { reason: 'active-or-observation-limit' };
    const outstanding = current.attempts.filter(a => a.status === 'observing' || (a.status === 'uncertain' && a.knownId && a.observationDisposition === 'stopped'));
    const blockingGaps = current.gaps.filter(isBlockingGap);
    const sameCellPartial = outstanding.length === 1 && outstanding[0]!.status === 'uncertain' && current.gaps.some(g => g.status !== 'resolved' && g.status !== 'skipped' && g.cause === 'partial' && g.cellKey === outstanding[0]!.cellKey);
    const resumable = !sameCellPartial && outstanding.length === 1 && outstanding[0]!.status === 'uncertain' && blockingGaps.length === 1 && blockingGaps[0]!.id === undefined && blockingGaps[0]!.cellKey === outstanding[0]!.cellKey && blockingGaps[0]!.cause === 'uncertain' && blockingGaps[0]!.scope === 'isolated' && current.attempts.filter(a => a.cellKey === outstanding[0]!.cellKey).length === 1;
    if ((blockingGaps.length || sameCellPartial) && !resumable) return { reason: 'gap' };
    if (outstanding.length > 1) return { reason: 'unsupported-recovery' };
    if (current.attempts.some(a => a.id !== outstanding[0]?.id && ['reserved', 'dispatched', 'uncertain'].includes(a.status))) return { reason: 'unsupported-recovery' };
    if (current.cellsBlocked?.length && current.admitted.length < current.limits.cells) {
      state.transitionTraversal(promoteCellsBlocked);
      current = state.readTraversal();
    }
    if (outstanding.length === 1) {
      if (wait && observations >= bounds.maxObservations) return { reason: 'observation-pending' };
      if (!retryReady(state, outstanding[0]!, clock)) {
        if (!wait) return { reason: 'retry-after-pending' };
        // Wait only under the conditions retryReady uses to trust the wall clock; never past the budget.
        const persisted = state.readTraversal().attempts.find(a => a.id === outstanding[0]!.id);
        const now = wallSample(clock);
        if (!persisted || persisted.retryAfterNotBeforeEpochMs === undefined || persisted.retryAfterLastWallEpochMs === undefined || !Number.isSafeInteger(now) || now < 0 || now < persisted.retryAfterLastWallEpochMs) return { reason: 'retry-after-pending' };
        const delay = persisted.retryAfterNotBeforeEpochMs - now;
        if (delay <= 0) continue;
        const budget = sleepBudget();
        if (delay > MAX_TIMER_MILLISECONDS || !Number.isFinite(budget) || !(delay < budget)) return { reason: 'retry-after-pending' };
        await sleepDebited(state, delay, sleep, clock);
        continue;
      }
      if (madeProgress && maxWaitMs !== undefined && remainingWaitSlice() <= 0) return { reason: 'observation-pending' };
      observations++;
      await observeDurableBrightData(state, transport, wait ? { ...bounds, maxObservations: bounds.maxObservations - observations + 1 } : bounds, clock);
      madeProgress = true;
      const observed = state.readTraversal();
      if (observed.gaps.some(isBlockingGap)) return { reason: 'gap' };
      if (observed.attempts.some(a => a.id === outstanding[0]!.id && a.status === 'observing')) {
        const budget = sleepBudget();
        if (!wait || observations >= bounds.maxObservations || !Number.isFinite(budget) || !(pollIntervalMs < budget)) return { reason: 'observation-pending' };
        await sleepDebited(state, pollIntervalMs, sleep, clock);
      }
      continue;
    }
    if (current.submissions >= current.limits.submissions) return { reason: 'submission-limit' };
    if (!current.queue.length && !Object.values(current.cells).some(c => c.outcome === 'running')) return { reason: 'exhausted' };
    if (madeProgress && maxWaitMs !== undefined && remainingWaitSlice() < bounds.requestMilliseconds) return { reason: 'wait-slice-reached' };
    await submitDurableBrightData(state, transport, bounds, clock);
    madeProgress = true;
    const after = state.readTraversal();
    const submissionBlockAfter = unresolvedSubmissionBlock(after);
    if (submissionBlockAfter) return { reason: submissionBlockAfter };
    if (after.gaps.some(isBlockingGap)) return { reason: 'gap' };
    if (!after.attempts.some(a => a.status === 'observing') && after.attempts.at(-1)?.status !== 'observed') return { reason: 'unsupported-recovery' };
  }
}

/** Observe only the checkpoint's acknowledged ID. A gap never triggers a resend. */
export async function observeDurableBrightData(state: DurableState, transport: { observe(id: string, signal?: AbortSignal): Promise<{ status: number; body: unknown }>; retrieve(id: string, signal?: AbortSignal): Promise<{ status: number; body: unknown }> }, bounds: HandoffBounds & { maxObservations: number; observationDeadline: number }, clock: Clock = defaultClock): Promise<void> {
  if (!Number.isSafeInteger(bounds.maxObservations) || bounds.maxObservations < 1 || !Number.isFinite(bounds.observationDeadline)) throw new Error('Invalid observation bounds');
  const binding = state.providerBinding();
  const current = state.readTraversal();
  if (unresolvedSubmissionBlock(current)) throw new Error('Submission is blocked');
  if (current.recoveryPending || current.paused || current.cancelled || current.activeInterval) throw new Error('Traversal is not available for observation');
  const eligible = current.attempts.filter(a => a.knownId && ((a.status === 'observing' && current.cells[a.cellKey]?.outcome === 'running') || (a.status === 'uncertain' && a.observationDisposition === 'stopped' && current.cells[a.cellKey]?.outcome === 'parked')));
  if (eligible.length !== 1) throw new Error('Exactly one acknowledged running attempt is required');
  if (current.activeTime >= current.limits.activeTime) throw new Error('Active-time limit reached');
  const attempt = eligible[0], id = attempt.knownId!;
  const staleGaps = current.gaps.filter(g => g.cellKey === attempt.cellKey && g.cause === 'uncertain' && g.scope === 'isolated' && g.status === 'unresolved');
  if (attempt.status === 'uncertain' && (staleGaps.length !== 1 || staleGaps[0]!.id !== undefined || current.attempts.filter(a => a.cellKey === attempt.cellKey).length !== 1 || current.gaps.some(g => g.status !== 'resolved' && g.status !== 'skipped' && g !== staleGaps[0] && !(g.cause === 'partial' && g.scope === 'isolated' && g.cellKey !== attempt.cellKey)))) throw new Error('Ambiguous observation recovery gap');
  const removeStaleGap = (gaps: typeof current.gaps) => {
    if (attempt.status !== 'uncertain') return gaps;
    let removed = false;
    return gaps.filter(g => {
      if (!removed && g.id === undefined && g.cellKey === attempt.cellKey && g.cause === 'uncertain' && g.scope === 'isolated' && g.status === 'unresolved') { removed = true; return false; }
      return true;
    });
  };
  if (!retryReady(state, attempt, clock)) return;
  const started = clock.monotonicNow();
  if (!Number.isFinite(started)) throw new Error('Invalid monotonic clock sample');
  const elapsed = () => { const now = clock.monotonicNow(); if (!Number.isFinite(now) || now < started) throw new Error('Invalid monotonic clock sample'); return now - started; };
  const remainingActive = current.limits.activeTime - current.activeTime;
  if (attempt.status === 'uncertain') state.transitionTraversal(s => ({ ...s, cells: { ...s.cells, [attempt.cellKey]: { outcome: 'running' } }, attempts: s.attempts.map(a => a.id === attempt.id ? { ...a, status: 'observing', observationDisposition: 'active' } : a), gaps: removeStaleGap(s.gaps) }));
  const activeDeadline = Date.now() + remainingActive;
  const deadline = Math.min(bounds.activeUntil, bounds.observationDeadline, activeDeadline);
  const effective = { ...bounds, activeUntil: deadline };
  state.transitionTraversal(s => ({ ...s, activeInterval: true }));
  try {
    for (let count = 0; count < bounds.maxObservations; count++) {
      const progress = await observeOnce(transport, id, effective);
      if (progress.kind === 'gap' || elapsed() >= remainingActive || Date.now() >= deadline) break;
      if (progress.state !== 'ready') return;
      const result = await retrieveOnce(transport, id, binding.limitPerInput, effective);
      if (result.kind === 'gap' || elapsed() >= remainingActive || Date.now() >= deadline) break;
      // Clean cap-hit partial results retain an isolated gap and expand; error/malformed partial results fail closed as global gaps.
      state.transitionTraversal(s => {
        const latest = s.attempts.find(a => a.id === attempt.id);
        if (latest?.status !== 'observing' || latest.knownId !== id || s.paused || s.cancelled) throw new Error('Observation no longer applicable');
        const attempts = s.attempts.map(a => a.id === attempt.id ? { ...a, status: 'observed' as const } : a);
        const candidates = result.candidates.map(toDiscoveryCandidate);
        return applyDiscoveryResult({ ...s, attempts }, attempt.cellKey, candidates.length ? (result.gap ? { status: 'partial', candidates, ...(result.expand ? { expand: true } : { gapScope: 'global' as const }) } : { status: 'success', candidates }) : { status: 'empty' });
      });
      return;
    }
    // Any elapsed local observation deadline is a bounded stop, not a remote cancellation.
    // The caller's deadline can precede activeDeadline by scheduling overhead.
    const stopped = elapsed() >= remainingActive || Date.now() >= deadline;
    state.transitionTraversal(s => { const uncertain = markUncertain(s, attempt.cellKey, 'isolated', id); return stopped ? { ...uncertain, attempts: uncertain.attempts.map(a => a.id === attempt.id ? { ...a, observationDisposition: 'stopped' } : a) } : uncertain; });
  } finally {
    const spent = elapsed();
    state.transitionTraversal(s => ({ ...s, activeTime: s.activeTime + spent, activeInterval: false }));
  }
}

/** Synthetic single submission, including atomic application of understood inline results. */
export async function submitDurableBrightData(state: DurableState, transport: Pick<SyntheticTransport, 'submit'>, bounds: HandoffBounds, clock: Clock = defaultClock): Promise<void> {
  const binding = state.providerBinding();
  let current = state.readTraversal();
  if (unresolvedSubmissionBlock(current)) throw new Error('Submission is blocked');
  if (current.recoveryPending || current.paused || current.cancelled || current.activeInterval) throw new Error('Traversal is not available for submission');
  if (current.gaps.some(g => g.scope === 'global' && g.status !== 'resolved' && g.status !== 'skipped')) throw new Error('Global uncertainty blocks submission');
  const started = clock.monotonicNow();
  if (!Number.isFinite(started)) throw new Error('Invalid monotonic clock sample');
  state.transitionTraversal(s => ({ ...s, activeInterval: true }));
  try {
  let key = Object.entries(current.cells).find(([, cell]) => cell.outcome === 'running')?.[0];
  if (!key) {
    state.transitionTraversal(admitNextCell);
    current = state.readTraversal();
    key = Object.entries(current.cells).find(([, cell]) => cell.outcome === 'running')![0];
  }
  const cell = key;
  // No automatic resend, including a previously confirmed no-send attempt.
  const previous = current.attempts.findLast(a => a.cellKey === cell);
  if (previous) {
    if (previous.status === 'dispatched') state.transitionTraversal(s => markUncertain(s, cell, 'isolated', previous.knownId));
    else if (previous.status === 'reserved') state.transitionTraversal(s => confirmNoSend(s, cell));
    throw new Error('Cell already has a submission attempt');
  }
  state.transitionTraversal(s => reserveSubmission(s, cell));
  state.transitionTraversal(s => dispatchSubmission(s, cell));
  current = state.readTraversal();
  let called = false;
  try {
    const mapped = mapAdmittedDiscoveryRequest(current, current.attempts.at(-1)!, binding);
    if ('kind' in mapped) { state.transitionTraversal(s => confirmNoSend(s, cell)); return; }
    const item = mapped.body.input[0];
    const remaining = Math.max(0, current.limits.activeTime - current.activeTime);
    const result = await submitOnce({ submit: (request, signal) => { called = true; return transport.submit(request, signal); } }, { country: item.country, keyword: item.keyword, lat: item.lat, lon: item.long, zoom: item.zoom_level, limit: mapped.body.limit_per_input }, { ...bounds, activeUntil: Math.min(bounds.activeUntil, Date.now() + remaining) });
    if (result.kind === 'acknowledged') {
      const now = result.retryAfterSeconds ? wallSample(clock) : 0;
      const deadline = now + (result.retryAfterSeconds ?? 0) * 1000;
      const timing = result.retryAfterSeconds && Number.isSafeInteger(now) && now >= 0 && Number.isSafeInteger(deadline) ? { retryAfterNotBeforeEpochMs: deadline, retryAfterLastWallEpochMs: now } : {};
      state.transitionTraversal(s => {
        const attempts = s.attempts.map(a => a.id === current.attempts.at(-1)!.id ? { ...a, knownId: result.id, status: 'observing' as const, ...(result.retryAfterSeconds === undefined ? {} : { retryAfterSeconds: result.retryAfterSeconds }), ...(result.gap === 'invalid-retry-after' ? { submissionBlockReason: 'invalid-retry-after' as const } : {}), ...timing } : a);
        const withId = { ...s, attempts };
        return result.gap ? markUncertain(withId, cell, 'isolated', result.id) : withId;
      });
    } else if (result.kind === 'results') {
      state.transitionTraversal(s => {
        const attempt = s.attempts.at(-1);
        if (!attempt || attempt.id !== current.attempts.at(-1)!.id || attempt.status !== 'dispatched' || s.paused || s.cancelled) throw new Error('Inline result no longer applicable');
        const attempts = s.attempts.map(a => a.id === attempt.id ? { ...a, status: 'observed' as const, inlineResult: true as const } : a);
        const candidates = result.candidates.map(toDiscoveryCandidate);
        return applyDiscoveryResult({ ...s, attempts }, cell, candidates.length ? (result.gap ? { status: 'partial', candidates, ...(result.expand ? { expand: true } : { gapScope: 'global' as const }) } : { status: 'success', candidates }) : { status: 'empty' });
      });
    } else if (!called) state.transitionTraversal(s => confirmNoSend(s, cell));
    else state.transitionTraversal(s => markUncertain(s, cell));
  } catch (error) {
    const last = state.readTraversal().attempts.at(-1);
    if (last?.status === 'dispatched') state.transitionTraversal(s => called ? markUncertain(s, cell) : confirmNoSend(s, cell));
    throw error;
  }
  } finally {
    const now = clock.monotonicNow();
    const elapsed = Number.isFinite(now) && now >= started ? now - started : 0;
    state.transitionTraversal(s => ({ ...s, activeTime: s.activeTime + elapsed, activeInterval: false }));
  }
}
