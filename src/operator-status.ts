import type { PlaceEnrichmentRecord, PlaceHarvestRecord, WebsiteStatusCounts } from './durable-state.js';
import type { Geometry } from './index.js';
import { unresolvedSubmissionBlock, type TraversalLimits, type TraversalState } from './traversal.js';
import { classifyBaselineWebsite } from './website-taxonomy.js';

export type OperatorEligibility = {
  kind: 'submit' | 'observe-known-id' | 'submission-blocked' | 'parked-only-uncertainty' | 'refuse-unknown-id' | 'refuse-safe-retry' | 'recovery-pending' | 'global-gap' | 'paused' | 'cancelled' | 'submission-cap' | 'active-time-cap' | 'exhausted';
  cellKey?: string;
  workId?: string;
  attemptId?: string;
  recoveryPending: boolean;
  globalGap: boolean;
};

/** Core-aligned eligibility decision; it reads persisted state and never mutates it. */
export function classifyOperatorEligibility(state: TraversalState): OperatorEligibility {
  const hasGlobalGap = state.gaps.some(gap => gap.scope === 'global' && gap.status !== 'resolved' && gap.status !== 'skipped');
  const decide = (value: Omit<OperatorEligibility, 'recoveryPending' | 'globalGap'>): OperatorEligibility => ({ ...value, recoveryPending: state.recoveryPending === true, globalGap: hasGlobalGap });
  if (state.cancelled) return decide({ kind: 'cancelled' });
  if (state.paused) return decide({ kind: 'paused' });
  if (state.recoveryPending) return decide({ kind: 'recovery-pending' });
  if (unresolvedSubmissionBlock(state)) return decide({ kind: 'submission-blocked' });

  if (hasGlobalGap) return decide({ kind: 'global-gap' });

  const running = Object.entries(state.cells).find(([, cell]) => cell.outcome === 'running')?.[0];
  const latestAttemptByCell = new Map<string, typeof state.attempts[number]>();
  for (const attempt of state.attempts) latestAttemptByCell.set(attempt.cellKey, attempt);
  const currentAttempts = state.attempts.filter(attempt => latestAttemptByCell.get(attempt.cellKey) === attempt);
  const knownIdAttempt = currentAttempts.findLast(attempt => ['dispatched', 'observing', 'uncertain'].includes(attempt.status) && attempt.knownId);
  const unknownSafeRetry = state.attempts.at(-1)?.status === 'uncertain' && !state.attempts.at(-1)?.knownId && state.attempts.at(-1)?.safeRetryAuthorization ? state.attempts.at(-1) : undefined;
  const recoverableAttempt = knownIdAttempt ?? unknownSafeRetry;
  const preferRecoverable = Boolean(recoverableAttempt && (state.activeTime >= state.limits.activeTime || state.submissions >= state.limits.submissions || (!running && state.queue.length === 0) || (running && !state.attempts.some(attempt => attempt.cellKey === running && ['reserved', 'dispatched', 'observing'].includes(attempt.status)))));
  const key = preferRecoverable ? recoverableAttempt?.cellKey : running;
  const selected = key ? state.attempts.findLast(attempt => attempt.cellKey === key) : undefined;
  if (selected?.status === 'reserved' && !selected.knownId) return decide({ kind: 'refuse-unknown-id', cellKey: key, workId: selected.workId, attemptId: selected.id });
  if (selected?.status === 'dispatched' && !selected.knownId) return decide({ kind: 'refuse-unknown-id', cellKey: key, workId: selected.workId, attemptId: selected.id });
  if (selected?.status === 'uncertain' && !selected.knownId && selected.safeRetryAuthorization) return decide({ kind: 'refuse-safe-retry', cellKey: key, workId: selected.workId, attemptId: selected.id });
  if (selected && ['dispatched', 'observing', 'uncertain'].includes(selected.status) && selected.knownId) {
    return decide({ kind: 'observe-known-id', cellKey: key, workId: selected.workId, attemptId: selected.id });
  }

  const parkedUnknown = currentAttempts.findLast(attempt => attempt.status === 'uncertain' && !attempt.knownId && state.cells[attempt.cellKey]?.outcome === 'parked');
  const hasOtherWork = Boolean(running || state.queue.length || knownIdAttempt);
  if (parkedUnknown && !hasOtherWork) return decide({ kind: 'parked-only-uncertainty', cellKey: parkedUnknown.cellKey, workId: parkedUnknown.workId, attemptId: parkedUnknown.id });

  const cellKey = running ?? state.queue[0];
  if (!cellKey) return decide({ kind: 'exhausted' });
  const attemptForCell = state.attempts.findLast(attempt => attempt.cellKey === cellKey);
  if (attemptForCell?.status === 'uncertain' && !attemptForCell.knownId) return decide({ kind: 'parked-only-uncertainty', cellKey, workId: attemptForCell.workId, attemptId: attemptForCell.id });
  if (state.submissions >= state.limits.submissions) return decide({ kind: 'submission-cap', cellKey, workId: `work:${cellKey}` });
  if (state.activeTime >= state.limits.activeTime) return decide({ kind: 'active-time-cap', cellKey, workId: `work:${cellKey}` });
  return decide({ kind: 'submit', cellKey, workId: `work:${cellKey}` });
}

export type HarvestStatusCounts = {
  ok: number;
  blocked: number;
  js_shell: number;
  fetch_error: number;
};

export type OperatorStatus = {
  version: 1;
  state: 'potentially_interrupted' | 'cancelled' | 'paused' | 'idle';
  headline: string;
  conditions: string[];
  geometry: Geometry;
  limits: TraversalLimits;
  counters: { admitted: number; submissions: number; activeTime: number };
  frontier: { queued: string[]; running: string[]; parked: string[]; blocked: string[]; discoveryExhausted: boolean };
  discoveryGaps: { id: string | null; cellKey: string; cause: string; scope: 'isolated' | 'global' | null; status: 'unresolved' | 'resolved' | 'skipped' | null }[];
  coverage: { cellCenterEligibility: true; returnedPlacesFiltered: false; exhaustive: false };
  enrichment: {
    totalUniquePlaces: number;
    ascertainedOwnWebsite: number;
    byStatus: WebsiteStatusCounts;
  };
  harvest: {
    eligibleOwnWebsite: number;
    harvested: number;
    byStatus: HarvestStatusCounts;
  };
};

const lexical = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;
const nullableLexical = (a: string | null, b: string | null): number => a === null ? b === null ? 0 : -1 : b === null ? 1 : lexical(a, b);

export function projectOperatorStatus(
  state: TraversalState,
  owner: { pid: number | null; alive: boolean } = { pid: null, alive: false },
  placeEnrichment: Readonly<Record<string, PlaceEnrichmentRecord>> = {},
  placeHarvest: Readonly<Record<string, PlaceHarvestRecord>> = {},
): OperatorStatus {
  const decision = classifyOperatorEligibility(state);
  const staleOwnerWithoutCleanPause = owner.pid !== null && !owner.alive && !state.cleanPauseEvidence;
  const ownerInterrupted = owner.alive || staleOwnerWithoutCleanPause;
  const conditions = new Set<string>();
  const submissionBlock = unresolvedSubmissionBlock(state);
  if (submissionBlock) conditions.add(submissionBlock);
  if (state.blocked.length) conditions.add('cells');
  if (state.submissions >= state.limits.submissions) conditions.add('submissions');
  if (state.activeTime >= state.limits.activeTime) conditions.add('active_time');
  if (state.recoveryPending || state.activeInterval === true || ownerInterrupted || ['refuse-unknown-id', 'refuse-safe-retry', 'parked-only-uncertainty'].includes(decision.kind)) conditions.add('recovery_pending');
  if (decision.globalGap) conditions.add('global_gap');
  if (state.cancelled) conditions.add('cancelled');
  if (state.paused) conditions.add('paused');
  const sortedConditions = [...conditions].sort();
  const queued = [...state.queue].sort();
  const running = Object.entries(state.cells).filter(([, cell]) => cell.outcome === 'running').map(([key]) => key).sort();
  const parked = Object.entries(state.cells).filter(([, cell]) => cell.outcome === 'parked').map(([key]) => key).sort();
  const blocked = [...state.blocked].sort();
  const latestByCell = new Map<string, typeof state.attempts[number]>();
  for (const attempt of state.attempts) latestByCell.set(attempt.cellKey, attempt);
  const unresolvedCurrent = [...latestByCell.values()].some(attempt => ['reserved', 'dispatched', 'uncertain', 'observing'].includes(attempt.status));
  const discoveryExhausted = !queued.length && !running.length && !parked.length && !blocked.length && !unresolvedCurrent;
  const unresolvedGlobal = state.gaps.some(gap => gap.scope === 'global' && (gap.status ?? 'unresolved') === 'unresolved');
  const headline = submissionBlock ?? (conditions.has('recovery_pending') ? 'recovery_pending'
    : unresolvedGlobal ? 'global_gap'
      : state.cancelled ? 'cancelled'
        : state.paused ? 'paused'
          : conditions.has('submissions') ? 'submissions'
            : conditions.has('active_time') ? 'active_time'
              : conditions.has('cells') ? 'cells'
                : discoveryExhausted ? 'discovery_exhausted' : 'ready');
  const outputState = state.recoveryPending || state.activeInterval === true || ownerInterrupted ? 'potentially_interrupted' : state.cancelled ? 'cancelled' : state.paused || (owner.pid !== null && !!state.cleanPauseEvidence) ? 'paused' : 'idle';
  const sortedCandidates = [...state.candidates].sort((a, b) => lexical(a.observationId, b.observationId));
  const websiteByPlace = new Map<string, string | null>();
  for (const candidate of sortedCandidates) {
    const existing = websiteByPlace.get(candidate.id);
    if (existing === undefined) {
      websiteByPlace.set(candidate.id, candidate.website ?? null);
    } else if (existing === null && candidate.website != null) {
      websiteByPlace.set(candidate.id, candidate.website);
    }
  }
  const byStatus: WebsiteStatusCounts = {
    own_website: 0,
    social_or_directory: 0,
    broken_or_parked: 0,
    no_website_found: 0,
    unverified: 0,
  };
  let eligibleOwnWebsite = 0;
  let harvested = 0;
  const harvestByStatus: HarvestStatusCounts = {
    ok: 0,
    blocked: 0,
    js_shell: 0,
    fetch_error: 0,
  };
  for (const [id, website] of websiteByPlace) {
    const enrichmentRecord = Object.hasOwn(placeEnrichment, id)
      ? placeEnrichment[id]!
      : undefined;
    const statusKey = enrichmentRecord
      ? enrichmentRecord.websiteStatus
      : classifyBaselineWebsite(website).websiteStatus;
    byStatus[statusKey] += 1;
    if (
      enrichmentRecord &&
      enrichmentRecord.websiteStatus === 'own_website' &&
      enrichmentRecord.verifiedWebsite !== null
    ) {
      eligibleOwnWebsite += 1;
    }
    if (Object.hasOwn(placeHarvest, id)) {
      harvested += 1;
      harvestByStatus[placeHarvest[id]!.harvestStatus] += 1;
    }
  }
  return {
    version: 1, state: outputState, headline, conditions: sortedConditions,
    geometry: {
      seed: { latitude: state.geometry.seed.latitude, longitude: state.geometry.seed.longitude },
      spacing: state.geometry.spacing,
      area: state.geometry.area.type === 'bbox'
        ? { type: 'bbox', south: state.geometry.area.south, north: state.geometry.area.north, west: state.geometry.area.west, east: state.geometry.area.east }
        : state.geometry.area.type === 'radius'
          ? { type: 'radius', radius: state.geometry.area.radius }
          : { type: 'polygon', polygon: structuredClone(state.geometry.area.polygon) },
    },
    limits: { cells: state.limits.cells, submissions: state.limits.submissions, activeTime: state.limits.activeTime },
    counters: { admitted: state.admitted.length, submissions: state.submissions, activeTime: state.activeTime },
    frontier: { queued, running, parked, blocked, discoveryExhausted },
    discoveryGaps: state.gaps.map(gap => ({ id: gap.id ?? null, cellKey: gap.cellKey, cause: gap.cause, scope: gap.scope ?? null, status: gap.status ?? null }))
      .sort((a, b) => lexical(a.cellKey, b.cellKey) || nullableLexical(a.id, b.id) || lexical(a.cause, b.cause) || nullableLexical(a.scope, b.scope) || nullableLexical(a.status, b.status)),
    coverage: { cellCenterEligibility: true, returnedPlacesFiltered: false, exhaustive: false },
    enrichment: {
      totalUniquePlaces: websiteByPlace.size,
      ascertainedOwnWebsite: byStatus.own_website,
      byStatus,
    },
    harvest: {
      eligibleOwnWebsite,
      harvested,
      byStatus: harvestByStatus,
    },
  };
}
