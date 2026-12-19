import {
  classifyCandidate,
  cellKey,
  isCellEligible,
  neighbors,
  type CandidateClass,
  type Geometry,
} from './index.js';

export type CellOutcome =
  | 'queued'
  | 'running'
  | 'parked'
  | 'nonempty'
  | 'partial'
  | 'empty'
  | 'failed'
  | 'unrecognized';

export type WebResult = {
  title?: string;
  preview?: string;
  link?: string;
  domain?: string;
};

export type CandidateObservation = {
  id: string;
  name?: string;
  coordinate?: { latitude: number; longitude: number } | null;
  address?: string;
  url?: string;
  category?: string;
  rating?: number;
  reviewsCount?: number;
  phoneNumber?: string;
  website?: string;
  openHours?: Record<string, unknown>;
  permanentlyClosed?: boolean;
  temporarilyClosed?: boolean;
  isClaimed?: boolean;
  allCategories?: string[];
  cid?: string;
  reservationLink?: string;
  webResults?: WebResult[];
  description?: string;
  about?: unknown[];
  servicesProvided?: unknown[];
  classification: CandidateClass;
  sourceCell: string;
  observationId: string;
  attemptId: string;
  occurrence: number;
  verifiedCanonicalKey?: string;
};

export type TraversalLimits = {
  cells: number;
  submissions: number;
  activeTime: number;
};

export type Attempt = {
  id: string;
  workId: string;
  cellKey: string;
  status:
    | 'reserved'
    | 'dispatched'
    | 'uncertain'
    | 'observing'
    | 'observed'
    | 'skipped'
    | 'confirmed_no_send';
  knownId?: string;
  submissionBlockReason?: 'invalid-retry-after';
  inlineResult?: true;
  retryAfterSeconds?: number;
  retryAfterNotBeforeEpochMs?: number;
  retryAfterLastWallEpochMs?: number;
  retryOrdinal?: number;
  observationRetryCeiling?: number;
  retryCeiling?: number;
  submissionRetryOrdinal?: number;
  submissionRetryCeiling?: number;
  resendOrdinal?: number;
  resendCeiling?: number;
  approval?: { rationale: string };
  recoveryEvidence?: { source: string; evidence: string; timestamp: string };
  safeRetryAuthorization?: { ordinal: number; ceiling: number; delayMs?: number };
  observationRetryPendingDelayMs?: number;
  observationDeadlineEpochMs?: number;
  nextObservationEligibleEpochMs?: number;
  observationDisposition?: 'active' | 'exhausted' | 'stopped';
};

export type TraversalReport = {
  stopReason:
    | 'cancelled'
    | 'paused'
    | 'active_time'
    | 'submissions'
    | 'cells'
    | 'gaps'
    | 'failed'
    | 'unrecognized'
    | 'empty'
    | 'in_progress'
    | 'complete';
  outcome:
    | 'complete'
    | 'in_progress'
    | 'partial_empty_success'
    | 'partial_failed'
    | 'partial_unrecognized'
    | 'partial_limit'
    | 'partial_cancelled'
    | 'partial_gaps';
  queue: string[];
  blocked: string[];
  gaps: TraversalState['gaps'];
  submissions: number;
  activeTime: number;
  cells: TraversalState['cells'];
};

export type DetailAttempt = {
  id: string;
  status: 'reserved' | 'dispatched' | 'uncertain' | 'completed' | 'skipped';
  knownId?: string;
};

export type DetailWork = {
  id: string;
  status: 'pending' | 'reserved' | 'dispatched' | 'uncertain' | 'completed' | 'skipped';
  identity: string;
  observationIds: string[];
  attempts: DetailAttempt[];
};

export type DetailGap = {
  workId: string;
  identity: string;
  observationIds: string[];
  status: 'unresolved' | 'resolved' | 'skipped';
};

export type TraversalState = {
  detailWork?: DetailWork[];
  detailGaps?: DetailGap[];
  detailOriginBlockers?: {
    workId: string;
    gapId: string;
    cellKey: string;
    status: 'unresolved' | 'resolved';
  }[];
  timeUnit: 'milliseconds';
  geometry: Geometry;
  limits: TraversalLimits;
  queue: string[];
  admitted: string[];
  cells: Record<string, { outcome: CellOutcome }>;
  candidates: CandidateObservation[];
  gaps: {
    cellKey: string;
    cause: 'failed' | 'unrecognized' | 'uncertain' | 'partial';
    scope?: 'isolated' | 'global';
    status?: 'unresolved' | 'resolved' | 'skipped';
    id?: string;
  }[];
  paused: boolean;
  submissions: number;
  activeTime: number;
  blocked: string[];
  cellsBlocked?: string[];
  attempts: Attempt[];
  cancelled: boolean;
  activeInterval?: boolean;
  recoveryPending?: boolean;
  cleanPauseEvidence?: { evidence: string };
  recoveryDebitEvidence?: { elapsed: number; evidence: string };
  resendCeiling?: number;
  resendApprovalsConsumed?: number;
};

export type DiscoveryResult =
  | {
      status: 'success' | 'partial';
      candidates: {
        id: string;
        name?: string;
        coordinate?: { latitude: number; longitude: number } | null;
        address?: string;
        url?: string;
        category?: string;
        rating?: number;
        reviewsCount?: number;
        phoneNumber?: string;
        website?: string;
        openHours?: Record<string, unknown>;
        permanentlyClosed?: boolean;
        temporarilyClosed?: boolean;
        isClaimed?: boolean;
        allCategories?: string[];
        cid?: string;
        reservationLink?: string;
        webResults?: WebResult[];
        description?: string;
        about?: unknown[];
        servicesProvided?: unknown[];
        verifiedCanonicalKey?: string;
      }[];
      expand?: boolean;
      gapScope?: 'isolated' | 'global';
    }
  | { status: 'empty' }
  | { status: 'failed'; cause?: string; scope: 'isolated' | 'global' }
  | { status: 'unrecognized' };

function isValidLimits(limits: TraversalLimits): boolean {
  return (
    Boolean(limits) &&
    [limits.cells, limits.submissions, limits.activeTime].every(Number.isFinite) &&
    Number.isSafeInteger(limits.cells) &&
    Number.isSafeInteger(limits.submissions) &&
    limits.cells >= 1 &&
    limits.submissions >= 0 &&
    limits.activeTime >= 0
  );
}

export function createTraversal(geometry: Geometry, limits: TraversalLimits): TraversalState {
  if (!isValidLimits(limits)) {
    throw new Error('Invalid finite traversal limits');
  }
  const key = cellKey(0, 0);
  return {
    timeUnit: 'milliseconds',
    geometry,
    limits,
    queue: [key],
    admitted: [key],
    cells: { [key]: { outcome: 'queued' } },
    candidates: [],
    gaps: [],
    paused: false,
    submissions: 0,
    activeTime: 0,
    blocked: [],
    cellsBlocked: [],
    attempts: [],
    cancelled: false,
    recoveryPending: false,
  };
}

export function authorizeSafeRetryReservation(
  state: TraversalState,
  key: string,
  retryOrdinal: number,
  ceiling: number,
): TraversalState {
  const previous = state.attempts.findLast(a => a.cellKey === key);
  if (
    !previous ||
    previous.status !== 'uncertain' ||
    !Number.isInteger(retryOrdinal) ||
    retryOrdinal < 1 ||
    retryOrdinal > ceiling ||
    state.submissions >= state.limits.submissions ||
    state.activeTime >= state.limits.activeTime ||
    state.paused ||
    state.cancelled
  ) {
    throw new Error('Safe retry cannot be reserved');
  }
  if (
    previous.safeRetryAuthorization?.ordinal !== retryOrdinal ||
    previous.safeRetryAuthorization.ceiling !== ceiling
  ) {
    throw new Error('Safe retry authorization missing');
  }
  const ordinal = state.attempts.filter(a => a.cellKey === key).length + 1;
  return {
    ...state,
    submissions: state.submissions + 1,
    attempts: [
      ...state.attempts,
      {
        id: `${previous.workId}:attempt:${ordinal}`,
        workId: previous.workId,
        cellKey: key,
        status: 'reserved',
        submissionRetryOrdinal: retryOrdinal,
        submissionRetryCeiling: ceiling,
      },
    ],
  };
}

export function authorizeSafeRetry(
  state: TraversalState,
  key: string,
  retryOrdinal: number,
  ceiling: number,
  delayMs = 0,
): TraversalState {
  const previous = state.attempts.findLast(a => a.cellKey === key);
  if (
    !previous ||
    previous.status !== 'uncertain' ||
    !Number.isInteger(retryOrdinal) ||
    retryOrdinal < 1 ||
    retryOrdinal > ceiling ||
    !Number.isSafeInteger(delayMs) ||
    delayMs < 0 ||
    state.paused ||
    state.cancelled
  ) {
    throw new Error('Safe retry cannot be authorized');
  }
  const attempts = [...state.attempts];
  attempts[attempts.indexOf(previous)] = {
    ...previous,
    safeRetryAuthorization: { ordinal: retryOrdinal, ceiling, delayMs },
  };
  return { ...state, attempts };
}

export function reserveSubmission(state: TraversalState, key: string): TraversalState {
  if (state.recoveryPending) throw new Error('Recovery accounting is unresolved');
  if (state.paused || state.cancelled || state.activeTime >= state.limits.activeTime) {
    throw new Error('Submission stopped');
  }
  if (state.submissions >= state.limits.submissions) {
    throw new Error('Submission limit reached');
  }
  if (
    state.attempts.some(
      a =>
        a.cellKey === key &&
        ['reserved', 'dispatched', 'uncertain', 'observing', 'observed', 'skipped'].includes(
          a.status,
        ),
    )
  ) {
    throw new Error('Attempt outstanding');
  }
  if (state.cells[key]?.outcome !== 'running') {
    throw new Error('Cell is not running');
  }
  const ordinal = state.attempts.filter(a => a.cellKey === key).length + 1;
  const workId = `work:${key}`;
  return {
    ...state,
    submissions: state.submissions + 1,
    attempts: [
      ...state.attempts,
      {
        id: `${workId}:attempt:${ordinal}`,
        workId,
        cellKey: key,
        status: 'reserved',
        submissionRetryOrdinal: 0,
      },
    ],
  };
}

export function confirmNoSend(state: TraversalState, key: string): TraversalState {
  const i = state.attempts.map(a => a.cellKey).lastIndexOf(key);
  if (i < 0 || !['reserved', 'dispatched'].includes(state.attempts[i].status)) {
    throw new Error('Attempt cannot be confirmed unsent');
  }
  const attempts = [...state.attempts];
  attempts[i] = { ...attempts[i], status: 'confirmed_no_send' };
  return {
    ...state,
    attempts,
    cells: { ...state.cells, [key]: { outcome: 'failed' } },
    gaps: [...state.gaps, { cellKey: key, cause: 'failed', scope: 'isolated', status: 'unresolved' }],
  };
}

export function dispatchSubmission(state: TraversalState, key: string): TraversalState {
  if (state.recoveryPending) throw new Error('Recovery accounting is unresolved');
  if (state.cancelled || state.paused || state.activeTime >= state.limits.activeTime) {
    throw new Error('Dispatch stopped');
  }
  if (state.submissions > state.limits.submissions) {
    throw new Error('Submission limit prevents dispatch');
  }
  const i = state.attempts.map(a => a.cellKey).lastIndexOf(key);
  if (i < 0 || state.attempts[i].status !== 'reserved') {
    throw new Error('Attempt is not reserved');
  }
  const attempts = [...state.attempts];
  attempts[i] = { ...attempts[i], status: 'dispatched' };
  return { ...state, attempts };
}

export function admitNextCell(state: TraversalState): TraversalState {
  if (state.recoveryPending) throw new Error('Recovery accounting is unresolved');
  if (state.cancelled) throw new Error('Traversal is cancelled');
  if (state.paused) throw new Error('Traversal is paused');
  if (state.activeTime >= state.limits.activeTime) throw new Error('Active-time limit reached');
  if (Object.values(state.cells).some(cell => cell.outcome === 'running')) {
    throw new Error('A cell is already running');
  }
  if (state.queue.length === 0) throw new Error('No queued cell to admit');
  const [key, ...queue] = state.queue;
  return { ...state, queue, cells: { ...state.cells, [key]: { outcome: 'running' } } };
}

export function skipAttempt(state: TraversalState, key: string): TraversalState {
  const i = state.attempts.map(a => a.cellKey).lastIndexOf(key);
  if (i < 0 || state.attempts[i].status !== 'uncertain') {
    throw new Error('Attempt is not uncertain');
  }
  const attempts = [...state.attempts];
  attempts[i] = { ...attempts[i], status: 'skipped' };
  const gaps = state.gaps.map(g =>
    g.cellKey === key && g.cause === 'uncertain' ? { ...g, status: 'skipped' as const } : g,
  );
  const cells = { ...state.cells, [key]: { outcome: 'failed' as const } };
  return { ...state, attempts, cells, gaps };
}

export function authorizeResend(
  state: TraversalState,
  key: string,
  rationale = 'operator-approved',
  ceiling = 1,
): TraversalState {
  const i = state.attempts.map(a => a.cellKey).lastIndexOf(key);
  if (i < 0 || state.attempts[i].status !== 'uncertain') {
    throw new Error('Attempt is not uncertain');
  }
  if (state.attempts[i].knownId) {
    throw new Error('Known ID must be observed, not resubmitted');
  }
  if (!rationale.trim()) throw new Error('Resend rationale is required');
  if (!Number.isSafeInteger(ceiling) || ceiling < 1) throw new Error('Invalid resend ceiling');
  if (state.resendCeiling !== undefined && state.resendCeiling !== ceiling) {
    throw new Error('Resend ceiling is immutable');
  }
  const ordinal = (state.resendApprovalsConsumed ?? 0) + 1;
  if (ordinal > ceiling) throw new Error('Resend ceiling exhausted');
  if (
    state.submissions >= state.limits.submissions ||
    state.activeTime >= state.limits.activeTime ||
    state.cancelled ||
    state.paused
  ) {
    throw new Error('Resend limit reached');
  }
  const attemptNumber = state.attempts.filter(a => a.cellKey === key).length + 1;
  const workId = `work:${key}`;
  return {
    ...state,
    resendCeiling: ceiling,
    resendApprovalsConsumed: ordinal,
    submissions: state.submissions + 1,
    cells: { ...state.cells, [key]: { outcome: 'running' } },
    attempts: [
      ...state.attempts,
      {
        id: `${workId}:attempt:${attemptNumber}`,
        workId,
        cellKey: key,
        status: 'reserved',
        resendOrdinal: ordinal,
        resendCeiling: ceiling,
        approval: { rationale },
      },
    ],
  };
}

export function retryKnownIdObservation(
  state: TraversalState,
  key: string,
  ceiling: number,
): TraversalState {
  if (!Number.isInteger(ceiling) || ceiling < 0) {
    throw new Error('Invalid finite retry ceiling');
  }
  const i = state.attempts.map(a => a.cellKey).lastIndexOf(key);
  const attempt = state.attempts[i];
  if (!attempt?.knownId || !['dispatched', 'observing', 'uncertain'].includes(attempt.status)) {
    throw new Error('No known ID to retry observation');
  }
  const ordinal = (attempt.retryOrdinal ?? 0) + 1;
  const effectiveCeiling =
    attempt.observationRetryCeiling ?? (attempt.retryOrdinal === undefined ? ceiling : 0);
  if (ordinal > effectiveCeiling) {
    throw new Error('Observation retry ceiling exhausted');
  }
  const attempts = [...state.attempts];
  attempts[i] = {
    ...attempt,
    status: 'observing',
    retryOrdinal: ordinal,
    observationRetryCeiling: effectiveCeiling,
  };
  return { ...state, attempts };
}

export function observeKnownId(
  state: TraversalState,
  key: string,
  id: string,
  elapsed: number,
): TraversalState {
  if (!id || !Number.isFinite(elapsed) || elapsed < 0) {
    throw new Error('Invalid observation');
  }
  const i = state.attempts.map(a => a.cellKey).lastIndexOf(key);
  if (i < 0 || !['dispatched', 'uncertain', 'observing'].includes(state.attempts[i].status)) {
    throw new Error('No known submission to observe');
  }
  const attempts = [...state.attempts];
  attempts[i] = { ...attempts[i], status: 'observed', knownId: id };
  return {
    ...state,
    attempts,
    cells: { ...state.cells, [key]: { outcome: 'running' } },
    activeTime: state.activeTime + elapsed,
  };
}

export function pauseTraversal(state: TraversalState): TraversalState {
  if (state.cancelled) throw new Error('Traversal is cancelled');
  return { ...state, paused: true };
}

export function resumeTraversal(state: TraversalState): TraversalState {
  if (state.cancelled) throw new Error('Traversal is cancelled');
  return { ...state, paused: false };
}

export function updateTraversalLimits(
  state: TraversalState,
  limits: TraversalLimits,
): TraversalState {
  if (!isValidLimits(limits)) {
    throw new Error('Invalid finite traversal limits');
  }
  return { ...state, limits: { ...limits } };
}

export function promoteCellsBlocked(state: TraversalState): TraversalState {
  if (
    state.cancelled ||
    state.paused ||
    state.recoveryPending ||
    state.activeInterval === true ||
    state.activeTime >= state.limits.activeTime ||
    unresolvedSubmissionBlock(state) !== undefined ||
    state.gaps.some(g => g.scope === 'global' && g.status !== 'resolved' && g.status !== 'skipped') ||
    state.detailGaps?.some(g => g.status === 'unresolved') ||
    state.detailWork?.some(
      w =>
        ['reserved', 'dispatched', 'uncertain'].includes(w.status) &&
        !(typeof w.attempts.at(-1)?.knownId === 'string' && w.attempts.at(-1)!.knownId!.trim().length > 0),
    ) ||
    !state.cellsBlocked?.length ||
    state.admitted.length >= state.limits.cells
  ) {
    return state;
  }

  const slots = state.limits.cells - state.admitted.length;
  const toPromote = state.cellsBlocked
    .filter(key => state.blocked.includes(key) && !state.admitted.includes(key))
    .slice(0, slots);
  if (toPromote.length === 0) return state;

  const promotedSet = new Set(toPromote);
  const cellsBlocked = state.cellsBlocked.filter(key => !promotedSet.has(key));
  const blocked = state.blocked.filter(key => !promotedSet.has(key));
  const admitted = [...state.admitted, ...toPromote];
  const queue = [...state.queue, ...toPromote];
  const cells = { ...state.cells };
  for (const key of toPromote) {
    cells[key] = { outcome: 'queued' };
  }
  return { ...state, cellsBlocked, blocked, admitted, queue, cells };
}

export function cancelTraversal(state: TraversalState): TraversalState {
  return { ...state, cancelled: true };
}

export function reportTraversal(state: TraversalState): TraversalReport {
  let outcome: TraversalReport['outcome'];
  let stopReason: TraversalReport['stopReason'];
  const running = Object.values(state.cells).some(c => c.outcome === 'running');
  const unresolvedGaps = state.gaps.filter(g => g.status !== 'resolved');
  const reserved = state.attempts.some(a => a.status === 'reserved');
  const runningKeys = new Set(
    Object.entries(state.cells)
      .filter(([, cell]) => cell.outcome === 'running')
      .map(([key]) => key),
  );
  const hasAttempt = state.attempts.some(
    a =>
      runningKeys.has(a.cellKey) &&
      ['reserved', 'dispatched', 'uncertain', 'observing', 'observed'].includes(a.status),
  );

  if (state.cancelled) {
    outcome = 'partial_cancelled';
    stopReason = 'cancelled';
  } else if (state.paused && (state.queue.length || running)) {
    outcome = 'partial_limit';
    stopReason = 'paused';
  } else if (
    (state.queue.length || state.blocked.length || reserved || (running && !hasAttempt)) &&
    state.activeTime >= state.limits.activeTime
  ) {
    outcome = 'partial_limit';
    stopReason = 'active_time';
  } else if (
    ((state.queue.length || (running && !hasAttempt)) &&
      state.submissions >= state.limits.submissions) ||
    (reserved && state.submissions > state.limits.submissions)
  ) {
    outcome = 'partial_limit';
    stopReason = 'submissions';
  } else if (state.blocked.length) {
    outcome = 'partial_limit';
    stopReason = 'cells';
  } else if (state.queue.length || running) {
    outcome = 'in_progress';
    stopReason = 'in_progress';
  } else if (unresolvedGaps.length) {
    outcome = 'partial_gaps';
    stopReason = 'gaps';
  } else if (Object.values(state.cells).some(c => c.outcome === 'failed')) {
    outcome = 'partial_failed';
    stopReason = 'failed';
  } else if (Object.values(state.cells).some(c => c.outcome === 'unrecognized')) {
    outcome = 'partial_unrecognized';
    stopReason = 'unrecognized';
  } else if (Object.values(state.cells).some(c => c.outcome === 'empty')) {
    outcome = 'partial_empty_success';
    stopReason = 'empty';
  } else {
    outcome = 'complete';
    stopReason = 'complete';
  }

  return {
    outcome,
    stopReason,
    queue: [...state.queue],
    blocked: [...state.blocked],
    gaps: unresolvedGaps.map(g => ({ ...g })),
    submissions: state.submissions,
    activeTime: state.activeTime,
    cells: { ...state.cells },
  };
}

export function debitActiveTime(state: TraversalState, elapsed: number): TraversalState {
  if (!Number.isFinite(elapsed) || elapsed < 0) {
    throw new Error('Invalid elapsed time');
  }
  return { ...state, activeTime: state.activeTime + elapsed };
}

export function unresolvedSubmissionBlock(
  state: TraversalState,
): 'invalid-retry-after' | 'unsupported-submission-state' | undefined {
  const attempt = state.attempts.find(
    a =>
      ['dispatched', 'observing', 'uncertain'].includes(a.status) &&
      a.submissionBlockReason !== undefined,
  );
  if (!attempt) return undefined;
  return attempt.submissionBlockReason === 'invalid-retry-after'
    ? 'invalid-retry-after'
    : 'unsupported-submission-state';
}

export function markUncertain(
  state: TraversalState,
  key: string,
  scope: 'isolated' | 'global' = 'isolated',
  knownId?: string,
): TraversalState {
  const i = state.attempts.map(a => a.cellKey).lastIndexOf(key);
  if (i < 0 || !['dispatched', 'observing'].includes(state.attempts[i].status)) {
    throw new Error('Attempt is not dispatched');
  }
  const attempts = [...state.attempts];
  attempts[i] = {
    ...attempts[i],
    status: 'uncertain',
    ...(knownId ? { knownId } : {}),
  };
  return {
    ...state,
    attempts,
    cells: { ...state.cells, [key]: { outcome: 'parked' } },
    paused: state.paused || scope === 'global',
    gaps: [...state.gaps, { cellKey: key, cause: 'uncertain', scope, status: 'unresolved' }],
  };
}

export function applyDiscoveryResult(
  state: TraversalState,
  key: string,
  result: DiscoveryResult,
): TraversalState {
  if (!state.admitted.includes(key) || state.cells[key]?.outcome !== 'running') {
    throw new Error('Cell is not awaiting a result');
  }
  const latestAttempt = state.attempts.findLast(attempt => attempt.cellKey === key);
  if (!latestAttempt || !['dispatched', 'observed'].includes(latestAttempt.status)) {
    throw new Error('Result requires dispatched attempt');
  }

  const cells = { ...state.cells };
  const candidates = [...state.candidates];
  // Upgrade legacy snapshots atomically when a result is applied; observations
  // without explicit verified identity remain independent work items.
  const detailWork = state.detailWork
    ? state.detailWork.map(work => ({ ...work, observationIds: [...work.observationIds] }))
    : [];

  if (state.detailWork === undefined) {
    for (const candidate of state.candidates) {
      const identity = candidate.verifiedCanonicalKey
        ? `verified:${candidate.verifiedCanonicalKey}`
        : `observation:${candidate.observationId}`;
      let work = detailWork.find(item => item.identity === identity);
      if (!work) {
        work = {
          id: `detail:${identity}`,
          status: 'pending',
          identity,
          observationIds: [],
          attempts: [],
        };
        detailWork.push(work);
      }
      work.observationIds.push(candidate.observationId);
    }
  }

  const byVerifiedIdentity = new Map<string, string>();
  for (const work of detailWork) {
    if (work.identity.startsWith('verified:')) {
      if (work.id !== `detail:${work.identity}` || byVerifiedIdentity.has(work.identity)) {
        throw new Error('Invalid detail work identity');
      }
      byVerifiedIdentity.set(work.identity, work.id);
    }
  }

  const gaps = [...state.gaps];
  const queue = [...state.queue];
  const admitted = [...state.admitted];
  const blocked = [...state.blocked];
  const cellsBlocked = state.cellsBlocked ? [...state.cellsBlocked] : [];
  let paused = state.paused;

  if ((result.status === 'success' || result.status === 'partial') && result.candidates.length > 0) {
    cells[key] = { outcome: result.status === 'partial' ? 'partial' : 'nonempty' };
    if (result.status === 'partial') {
      gaps.push({
        cellKey: key,
        cause: 'partial',
        scope: result.gapScope ?? 'isolated',
        status: 'unresolved',
      });
    }
    for (const [occurrence, candidate] of result.candidates.entries()) {
      const observationId = `${latestAttempt.id}:observation:${occurrence + 1}`;
      candidates.push({
        ...candidate,
        classification: classifyCandidate(state.geometry, candidate.coordinate),
        sourceCell: key,
        observationId,
        attemptId: latestAttempt.id,
        occurrence: occurrence + 1,
      });
      const identity = candidate.verifiedCanonicalKey
        ? `verified:${candidate.verifiedCanonicalKey}`
        : `observation:${observationId}`;
      let work = detailWork.find(item => item.identity === identity);
      if (work && work.id !== `detail:${identity}`) {
        throw new Error('Invalid detail work identity');
      }
      if (!work) {
        work = {
          id: `detail:${identity}`,
          status: 'pending',
          identity,
          observationIds: [],
          attempts: [],
        };
        detailWork.push(work);
      }
      if (!work.observationIds.includes(observationId)) {
        work.observationIds.push(observationId);
      }
    }
    const [column, row] = key.split(',').map(Number);
    const shouldExpand = result.status === 'success' || result.expand === true;
    for (const [c, r] of shouldExpand ? neighbors(state.geometry, column, row) : []) {
      const nextKey = cellKey(c, r);
      if (isCellEligible(state.geometry, c, r) && !admitted.includes(nextKey)) {
        if (
          state.cancelled ||
          state.paused ||
          state.activeTime >= state.limits.activeTime ||
          admitted.length >= state.limits.cells
        ) {
          const strictlyCellsBlocked =
            !state.cancelled &&
            !state.paused &&
            state.activeTime < state.limits.activeTime &&
            admitted.length >= state.limits.cells;
          if (!blocked.includes(nextKey)) {
            blocked.push(nextKey);
            if (strictlyCellsBlocked && !cellsBlocked.includes(nextKey)) {
              cellsBlocked.push(nextKey);
            }
          }
          continue;
        }
        const blockedIndex = blocked.indexOf(nextKey);
        if (blockedIndex >= 0) blocked.splice(blockedIndex, 1);
        const cellsBlockedIndex = cellsBlocked.indexOf(nextKey);
        if (cellsBlockedIndex >= 0) cellsBlocked.splice(cellsBlockedIndex, 1);
        admitted.push(nextKey);
        cells[nextKey] = { outcome: 'queued' };
        queue.push(nextKey);
      }
    }
  } else if (result.status === 'success' || result.status === 'empty') {
    cells[key] = { outcome: 'empty' };
  } else if (result.status === 'failed') {
    cells[key] = { outcome: 'failed' };
    gaps.push({ cellKey: key, cause: 'failed', scope: result.scope });
    if (result.scope === 'global') paused = true;
  } else {
    cells[key] = { outcome: 'unrecognized' };
    gaps.push({ cellKey: key, cause: 'unrecognized' });
  }

  const attempts = [...state.attempts];
  const latest = attempts.map(a => a.cellKey).lastIndexOf(key);
  if (
    (attempts[latest]?.status === 'observed' || attempts[latest]?.status === 'dispatched') &&
    (result.status === 'success' || result.status === 'partial' || result.status === 'empty')
  ) {
    for (let index = 0; index < gaps.length; index++) {
      if (
        gaps[index].cellKey === key &&
        gaps[index].cause === 'uncertain' &&
        gaps[index].status !== 'skipped'
      ) {
        gaps[index] = { ...gaps[index], status: 'resolved' };
      }
    }
  }

  return { ...state, queue, admitted, cells, candidates, detailWork, gaps, blocked, cellsBlocked, paused };
}
