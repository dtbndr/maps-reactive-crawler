import { readOnlyCheckpointSnapshot } from './durable-state.js';
import type { Coordinate } from './index.js';
import { projectOperatorStatus, type OperatorStatus } from './operator-status.js';
import type { CandidateObservation, DetailWork } from './traversal.js';

type DetailState = Exclude<DetailWork['status'], 'pending'> | 'not_attempted' | 'unknown';
const PROVIDER_PLACE_ID_DEDUPE_NOTE = 'Grouped by provider-reported place_id (candidateId); not independently verified canonical identity.' as const;

export type ExportDedupeInfo = {
  mode: 'provider_place_id';
  verifiedIdentity: false;
  note: typeof PROVIDER_PLACE_ID_DEDUPE_NOTE;
};
export type ExportCounts = {
  rawObservations: number;
  insideObservations: number;
  outsideObservations: number;
  unverifiedObservations: number;
  exportedObservations: number;
  uniqueProviderPlaceIds?: number;
};
export type ExportCaveats = {
  exhaustive: false;
  returnedPlacesFiltered: boolean;
  hasPartialOrUnresolvedGaps: boolean;
};
export type ExportProjection = {
  insideOnly: boolean;
  dedupe: ExportDedupeInfo | null;
  counts: ExportCounts;
  caveats: ExportCaveats;
};
export type OperatorOccurrence = {
  candidateId: string; name: string | null; coordinate: Coordinate | null;
  address: string | null; url: string | null; category: string | null; rating: number | null; reviewsCount: number | null; phoneNumber: string | null; website: string | null;
  classification: CandidateObservation['classification']; fieldStatus: { name: 'present' | 'not_present'; coordinate: 'present' | 'not_present' };
  detailState: DetailState; sourceCell: string; workId: string; attemptId: string; observationId: string; occurrence: number;
};
export type ProviderPlaceIdGroup = {
  grouping: 'provider_place_id';
  verifiedIdentity: false;
  providerPlaceId: string;
  name: string | null;
  coordinate: Coordinate | null;
  classification: CandidateObservation['classification'];
  address: string | null;
  url: string | null;
  category: string | null;
  rating: number | null;
  reviewsCount: number | null;
  phoneNumber: string | null;
  website: string | null;
  observationCount: number;
  sourceCells: string[];
  observationIds: string[];
  verifiedCanonicalKeys: string[];
  observations: OperatorOccurrence[];
};
export type OperatorExport = {
  version: 2;
  status: OperatorStatus;
  projection: ExportProjection;
  verifiedPlaces: { canonicalKey: string; observations: OperatorOccurrence[] }[];
  unverifiedObservations: OperatorOccurrence[];
};
export type OperatorDedupedExport = {
  version: 2;
  status: OperatorStatus;
  projection: ExportProjection;
  providerPlaceIdGroups: ProviderPlaceIdGroup[];
};

const lexical = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;
const firstNonNull = <T>(values: (T | null)[]): T | null => values.find((value): value is T => value !== null) ?? null;

export function projectV2Checkpoint(options: { checkpoint: string; insideOnly?: boolean; dedupe: true }): OperatorDedupedExport;
export function projectV2Checkpoint(options: { checkpoint: string; insideOnly?: boolean; dedupe?: false }): OperatorExport;
export function projectV2Checkpoint(options: { checkpoint: string; insideOnly?: boolean; dedupe?: boolean }): OperatorExport | OperatorDedupedExport;
export function projectV2Checkpoint(options: { checkpoint: string; insideOnly?: boolean; dedupe?: boolean }): OperatorExport | OperatorDedupedExport {
  const insideOnly = options.insideOnly === true;
  const dedupe = options.dedupe === true;
  const snapshot = readOnlyCheckpointSnapshot(options.checkpoint);
  const state = snapshot.traversal;
  const status = projectOperatorStatus(state, { pid: snapshot.ownerPid, alive: snapshot.ownerAlive });
  const details = new Map<string, DetailState>();
  for (const work of state.detailWork ?? []) for (const id of work.observationIds) details.set(id, work.status === 'pending' ? 'not_attempted' : work.status);
  const candidates = [...state.candidates].sort((a, b) => lexical(a.observationId, b.observationId));
  let insideObservations = 0;
  let outsideObservations = 0;
  let unverifiedObservationsCount = 0;
  const surviving: { occurrence: OperatorOccurrence; verifiedCanonicalKey: string | null }[] = [];
  for (const candidate of candidates) {
    const attempt = state.attempts.find(item => item.id === candidate.attemptId);
    if (!attempt) throw new Error('Corrupt traversal checkpoint: occurrence attempt is missing');
    const detailState = state.detailWork === undefined ? 'unknown' : details.get(candidate.observationId);
    if (!detailState) throw new Error('Corrupt traversal checkpoint: occurrence detail work is missing');
    const occurrence: OperatorOccurrence = {
      candidateId: candidate.id, name: candidate.name ?? null, coordinate: candidate.coordinate ?? null,
      address: candidate.address ?? null, url: candidate.url ?? null, category: candidate.category ?? null, rating: candidate.rating ?? null, reviewsCount: candidate.reviewsCount ?? null, phoneNumber: candidate.phoneNumber ?? null, website: candidate.website ?? null,
      classification: candidate.classification,
      fieldStatus: { name: candidate.name == null ? 'not_present' : 'present', coordinate: candidate.coordinate == null ? 'not_present' : 'present' },
      detailState, sourceCell: candidate.sourceCell, workId: attempt.workId, attemptId: candidate.attemptId, observationId: candidate.observationId, occurrence: candidate.occurrence,
    };
    if (occurrence.classification === 'inside') insideObservations++;
    else if (occurrence.classification === 'outside') outsideObservations++;
    else unverifiedObservationsCount++;
    if (!insideOnly || occurrence.classification === 'inside') {
      surviving.push({ occurrence, verifiedCanonicalKey: candidate.verifiedCanonicalKey ?? null });
    }
  }
  const rawObservations = candidates.length;
  const exportedObservations = insideOnly ? insideObservations : rawObservations;
  const caveats: ExportCaveats = {
    exhaustive: false,
    returnedPlacesFiltered: insideOnly,
    hasPartialOrUnresolvedGaps: status.discoveryGaps.some(gap => gap.status !== 'resolved' && gap.status !== 'skipped')
      || status.detailGaps.some(gap => gap.status === 'unresolved'),
  };
  if (dedupe) {
    const grouped = new Map<string, { occurrence: OperatorOccurrence; verifiedCanonicalKey: string | null }[]>();
    for (const entry of surviving) {
      const group = grouped.get(entry.occurrence.candidateId) ?? [];
      group.push(entry);
      grouped.set(entry.occurrence.candidateId, group);
    }
    const providerPlaceIdGroups: ProviderPlaceIdGroup[] = [...grouped]
      .sort(([a], [b]) => lexical(a, b))
      .map(([providerPlaceId, entries]) => {
        const observations = entries.map(entry => entry.occurrence);
        const firstWithCoordinate = observations.find(item => item.coordinate !== null);
        return {
          grouping: 'provider_place_id',
          verifiedIdentity: false,
          providerPlaceId,
          name: firstNonNull(observations.map(item => item.name)),
          coordinate: firstWithCoordinate ? firstWithCoordinate.coordinate : null,
          classification: firstWithCoordinate ? firstWithCoordinate.classification : 'unverified',
          address: firstNonNull(observations.map(item => item.address)),
          url: firstNonNull(observations.map(item => item.url)),
          category: firstNonNull(observations.map(item => item.category)),
          rating: firstNonNull(observations.map(item => item.rating)),
          reviewsCount: firstNonNull(observations.map(item => item.reviewsCount)),
          phoneNumber: firstNonNull(observations.map(item => item.phoneNumber)),
          website: firstNonNull(observations.map(item => item.website)),
          observationCount: observations.length,
          sourceCells: [...new Set(observations.map(item => item.sourceCell))].sort(lexical),
          observationIds: observations.map(item => item.observationId),
          verifiedCanonicalKeys: [...new Set(entries.map(entry => entry.verifiedCanonicalKey).filter((key): key is string => key !== null))].sort(lexical),
          observations,
        };
      });
    const projection: ExportProjection = {
      insideOnly,
      dedupe: {
        mode: 'provider_place_id',
        verifiedIdentity: false,
        note: PROVIDER_PLACE_ID_DEDUPE_NOTE,
      },
      counts: {
        rawObservations,
        insideObservations,
        outsideObservations,
        unverifiedObservations: unverifiedObservationsCount,
        exportedObservations,
        uniqueProviderPlaceIds: providerPlaceIdGroups.length,
      },
      caveats,
    };
    return { version: 2, status, projection, providerPlaceIdGroups };
  }
  const groups = new Map<string, OperatorOccurrence[]>();
  const unverifiedObservations: OperatorOccurrence[] = [];
  for (const entry of surviving) {
    if (entry.verifiedCanonicalKey) {
      const group = groups.get(entry.verifiedCanonicalKey) ?? [];
      group.push(entry.occurrence);
      groups.set(entry.verifiedCanonicalKey, group);
    } else unverifiedObservations.push(entry.occurrence);
  }
  const projection: ExportProjection = {
    insideOnly,
    dedupe: null,
    counts: {
      rawObservations,
      insideObservations,
      outsideObservations,
      unverifiedObservations: unverifiedObservationsCount,
      exportedObservations,
    },
    caveats,
  };
  return {
    version: 2,
    status,
    projection,
    verifiedPlaces: [...groups].sort(([a], [b]) => lexical(a, b)).map(([canonicalKey, observations]) => ({ canonicalKey, observations })),
    unverifiedObservations,
  };
}
