import {
  DurableState,
  readOnlyCheckpointSnapshot,
  type PlaceEnrichmentRecord,
  type WebsiteEvidenceSource,
  type WebsiteStatus,
  type WebsiteStatusCounts,
} from './durable-state.js';
import { verifyWebsiteHttp, type HttpVerifyResult } from './http-verify.js';
import { projectOperatorStatus, type OperatorStatus } from './operator-status.js';
import type { CandidateObservation } from './traversal.js';
import { classifyBaselineWebsite } from './website-taxonomy.js';

export type WebsiteVerifier = (url: string) => Promise<HttpVerifyResult>;

export type PreviewEnrichOptions = {
  checkpoint: string;
  verifyHttp?: boolean;
  insideOnly?: boolean;
  maxPlaces?: number;
  activeMs?: number;
};

export type EnrichPreview = {
  kind: 'enrich_preview';
  checkpoint: string;
  stages: {
    verifyHttp: true;
    webSearch: false;
  };
  filters: {
    insideOnly: boolean;
  };
  limits: {
    maxPlaces: number | null;
    activeMs: number | null;
  };
  targets: {
    totalUniquePlaces: number;
    eligiblePlaces: number;
    alreadyAscertained: number;
    skippedNoWebsite: number;
    skippedAlreadyChecked: number;
    willProcess: number;
    skippedByLimit: number;
  };
  estimate: {
    currency: 'USD';
    estimatedMaxAmount: number;
    note: string;
  };
};

export type EnrichStopReason = 'none' | 'max_places' | 'active_ms';

export type EnrichCheckpointOptions = {
  checkpoint: string;
  verifyHttp?: boolean;
  insideOnly?: boolean;
  maxPlaces?: number;
  activeMs?: number;
  verifier?: WebsiteVerifier;
  now?: () => number;
};

export type EnrichSummary = {
  processed: number;
  skippedAlreadyAscertained: number;
  skippedNoWebsite: number;
  skippedAlreadyChecked: number;
  stoppedByLimit: EnrichStopReason;
  countsByStatus: WebsiteStatusCounts;
};

export type EnrichCheckpointResult = {
  summary: EnrichSummary;
  records: PlaceEnrichmentRecord[];
  status: OperatorStatus;
};

export type ListWebsiteCandidatesOptions = {
  checkpoint: string;
  insideOnly?: boolean;
  maxPlaces?: number;
};

export type WebsiteCandidate = {
  providerPlaceId: string;
  name: string | null;
  address: string | null;
  phoneNumber: string | null;
  cid: string | null;
  website: string | null;
  websiteStatus: WebsiteStatus;
  websiteEvidenceSource: WebsiteEvidenceSource;
  suggestedQuery: string;
};

export type WebsiteCandidatesResult = {
  totalEligible: number;
  returnedCount: number;
  candidates: WebsiteCandidate[];
};

export type WebsiteEvidenceInput =
  | { providerPlaceId: string; verdict: 'candidate_url'; url: string; note?: string }
  | { providerPlaceId: string; verdict: 'no_website_found'; note?: string }
  | { providerPlaceId: string; verdict: 'unverified'; note?: string };

export type RecordWebsiteEvidenceOptions = {
  checkpoint: string;
  entries: WebsiteEvidenceInput[];
  verifyHttp?: boolean;
  verifier?: WebsiteVerifier;
  now?: () => number;
};

export type RecordWebsiteEvidenceResult = {
  recorded: number;
  records: PlaceEnrichmentRecord[];
  countsByStatus: WebsiteStatusCounts;
};

type DeduplicatedPlace = {
  providerPlaceId: string;
  name: string | null;
  address: string | null;
  phoneNumber: string | null;
  cid: string | null;
  website: string | null;
};

type Stage1Classification = {
  eligible: DeduplicatedPlace[];
  alreadyAscertained: number;
  skippedNoWebsite: number;
  skippedAlreadyChecked: number;
};

const DEFAULT_LIST_CANDIDATES_MAX_PLACES = 20;
const LOCAL_VERIFY_ESTIMATE_NOTE =
  'Local direct HTTP verification incurs no paid provider charges.';

const lexical = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const firstNonNull = <T>(values: (T | null)[]): T | null =>
  values.find((value): value is T => value !== null) ?? null;

function emptyWebsiteStatusCounts(): WebsiteStatusCounts {
  return {
    own_website: 0,
    social_or_directory: 0,
    broken_or_parked: 0,
    no_website_found: 0,
    unverified: 0,
  };
}

function validateCheckpointPath(checkpoint: unknown): string {
  if (typeof checkpoint !== 'string' || checkpoint.trim().length === 0) {
    throw new Error('Invalid checkpoint: must be a non-empty path');
  }
  return checkpoint;
}

function validateVerifyHttpRequired(verifyHttp: unknown): void {
  if (verifyHttp !== true) {
    throw new Error(
      'Enrichment requires verifyHttp: true (at least one enrichment stage must be enabled)',
    );
  }
}

function validatePositiveSafeInt(value: unknown, name: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new Error(`Invalid ${name}: must be a positive safe integer`);
  }
  return value;
}

function validatePositiveFiniteNumber(value: unknown, name: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new Error(`Invalid ${name}: must be a positive finite number`);
  }
  return value;
}

function normalizeNote(note: unknown): string | null {
  if (note === undefined) return null;
  if (typeof note !== 'string') {
    throw new Error('Invalid note: must be a string when provided');
  }
  const trimmed = note.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function deduplicateDiscoveredPlaces(
  candidates: readonly CandidateObservation[],
  insideOnly: boolean,
): DeduplicatedPlace[] {
  const sorted = [...candidates].sort((a, b) => lexical(a.observationId, b.observationId));
  const grouped = new Map<string, CandidateObservation[]>();
  for (const candidate of sorted) {
    if (insideOnly && candidate.classification !== 'inside') continue;
    const group = grouped.get(candidate.id) ?? [];
    group.push(candidate);
    grouped.set(candidate.id, group);
  }

  return [...grouped]
    .sort(([a], [b]) => lexical(a, b))
    .map(([providerPlaceId, observations]) => ({
      providerPlaceId,
      name: firstNonNull(observations.map((obs) => obs.name ?? null)),
      address: firstNonNull(observations.map((obs) => obs.address ?? null)),
      phoneNumber: firstNonNull(observations.map((obs) => obs.phoneNumber ?? null)),
      cid: firstNonNull(observations.map((obs) => obs.cid ?? null)),
      website: firstNonNull(observations.map((obs) => obs.website ?? null)),
    }));
}

function classifyStage1Targets(
  places: readonly DeduplicatedPlace[],
  placeEnrichment: Readonly<Record<string, PlaceEnrichmentRecord>>,
): Stage1Classification {
  const eligible: DeduplicatedPlace[] = [];
  let alreadyAscertained = 0;
  let skippedNoWebsite = 0;
  let skippedAlreadyChecked = 0;

  for (const place of places) {
    const persisted = placeEnrichment[place.providerPlaceId];
    if (persisted?.websiteStatus === 'own_website') {
      alreadyAscertained += 1;
      continue;
    }
    if (
      persisted &&
      (persisted.websiteStatus === 'no_website_found' ||
        persisted.websiteStatus === 'social_or_directory' ||
        persisted.websiteStatus === 'broken_or_parked' ||
        persisted.websiteEvidenceSource === 'http_verify' ||
        persisted.websiteEvidenceSource === 'host_web_search')
    ) {
      skippedAlreadyChecked += 1;
      continue;
    }
    if (place.website === null) {
      skippedNoWebsite += 1;
      continue;
    }
    eligible.push(place);
  }

  return {
    eligible,
    alreadyAscertained,
    skippedNoWebsite,
    skippedAlreadyChecked,
  };
}

function buildSuggestedQuery(place: DeduplicatedPlace): string {
  const parts = [place.name, place.address].filter(
    (part): part is string => typeof part === 'string' && part.trim().length > 0,
  );
  if (parts.length === 0) {
    parts.push(place.phoneNumber ?? place.providerPlaceId);
  }
  return `${parts.join(' ')} official website`;
}

type NormalizedEvidenceEntry =
  | { providerPlaceId: string; verdict: 'candidate_url'; url: string; note: string | null }
  | { providerPlaceId: string; verdict: 'no_website_found'; note: string | null }
  | { providerPlaceId: string; verdict: 'unverified'; note: string | null };

function validateEvidenceEntries(entries: unknown): NormalizedEvidenceEntry[] {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error('Invalid entries: must be a non-empty array');
  }

  const seenIds = new Set<string>();
  const normalized: NormalizedEvidenceEntry[] = [];

  for (const rawEntry of entries) {
    if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) {
      throw new Error('Invalid entry: must be an object');
    }
    const entry = rawEntry as Record<string, unknown>;
    if (typeof entry.providerPlaceId !== 'string' || entry.providerPlaceId.trim().length === 0) {
      throw new Error('Invalid entry: providerPlaceId must be a non-empty string');
    }
    const providerPlaceId = entry.providerPlaceId;
    if (seenIds.has(providerPlaceId)) {
      throw new Error(`Duplicate providerPlaceId in entries: ${providerPlaceId}`);
    }
    seenIds.add(providerPlaceId);

    const note = normalizeNote(entry.note);
    const verdict = entry.verdict;

    if (verdict === 'candidate_url') {
      if (typeof entry.url !== 'string' || entry.url.trim().length === 0) {
        throw new Error('Invalid entry: candidate_url verdict requires a non-empty url');
      }
      normalized.push({
        providerPlaceId,
        verdict: 'candidate_url',
        url: entry.url.trim(),
        note,
      });
    } else if (verdict === 'no_website_found' || verdict === 'unverified') {
      if ('url' in entry && entry.url !== undefined) {
        throw new Error(`Invalid entry: ${verdict} verdict must not include url`);
      }
      normalized.push({
        providerPlaceId,
        verdict,
        note,
      });
    } else {
      throw new Error(`Invalid entry: unsupported verdict ${String(verdict)}`);
    }
  }

  return normalized;
}

export function previewEnrich(options: PreviewEnrichOptions): EnrichPreview {
  const checkpoint = validateCheckpointPath(options.checkpoint);
  validateVerifyHttpRequired(options.verifyHttp);
  const maxPlaces = validatePositiveSafeInt(options.maxPlaces, 'maxPlaces');
  const activeMs = validatePositiveFiniteNumber(options.activeMs, 'activeMs');
  const insideOnly = options.insideOnly === true;

  const snapshot = readOnlyCheckpointSnapshot(checkpoint);
  const places = deduplicateDiscoveredPlaces(snapshot.traversal.candidates, insideOnly);
  const { eligible, alreadyAscertained, skippedNoWebsite, skippedAlreadyChecked } =
    classifyStage1Targets(places, snapshot.placeEnrichment);

  const eligiblePlaces = eligible.length;
  const willProcess = maxPlaces !== undefined ? Math.min(eligiblePlaces, maxPlaces) : eligiblePlaces;
  const skippedByLimit = eligiblePlaces - willProcess;

  return {
    kind: 'enrich_preview',
    checkpoint,
    stages: { verifyHttp: true, webSearch: false },
    filters: { insideOnly },
    limits: {
      maxPlaces: maxPlaces ?? null,
      activeMs: activeMs ?? null,
    },
    targets: {
      totalUniquePlaces: places.length,
      eligiblePlaces,
      alreadyAscertained,
      skippedNoWebsite,
      skippedAlreadyChecked,
      willProcess,
      skippedByLimit,
    },
    estimate: {
      currency: 'USD',
      estimatedMaxAmount: 0,
      note: LOCAL_VERIFY_ESTIMATE_NOTE,
    },
  };
}

export async function enrichCheckpoint(
  options: EnrichCheckpointOptions,
): Promise<EnrichCheckpointResult> {
  const checkpoint = validateCheckpointPath(options.checkpoint);
  validateVerifyHttpRequired(options.verifyHttp);
  const maxPlaces = validatePositiveSafeInt(options.maxPlaces, 'maxPlaces');
  const activeMs = validatePositiveFiniteNumber(options.activeMs, 'activeMs');
  const insideOnly = options.insideOnly === true;
  const verifier = options.verifier ?? verifyWebsiteHttp;
  const now = options.now ?? Date.now;

  const handle = DurableState.openForEnrichment(checkpoint);
  try {
    const traversal = handle.readTraversal();
    const placeEnrichment = handle.readPlaceEnrichment();
    const places = deduplicateDiscoveredPlaces(traversal.candidates, insideOnly);
    const {
      eligible,
      alreadyAscertained: skippedAlreadyAscertained,
      skippedNoWebsite,
      skippedAlreadyChecked,
    } = classifyStage1Targets(places, placeEnrichment);

    const startedAt = now();
    const records: PlaceEnrichmentRecord[] = [];
    const countsByStatus = emptyWebsiteStatusCounts();
    let stoppedByLimit: EnrichStopReason = 'none';

    for (const place of eligible) {
      if (maxPlaces !== undefined && records.length >= maxPlaces) {
        stoppedByLimit = 'max_places';
        break;
      }
      if (activeMs !== undefined && now() - startedAt >= activeMs) {
        stoppedByLimit = 'active_ms';
        break;
      }

      const candidateUrl = place.website!;
      const verifyResult = await verifier(candidateUrl);
      const record: PlaceEnrichmentRecord = {
        providerPlaceId: place.providerPlaceId,
        websiteStatus: verifyResult.websiteStatus,
        websiteEvidenceSource: 'http_verify',
        candidateUrl,
        verifiedWebsite: verifyResult.verifiedWebsite,
        httpStatus: verifyResult.httpStatus,
        httpReason: verifyResult.httpReason,
        pageTitle: verifyResult.pageTitle,
        note: null,
        checkedAt: new Date(now()).toISOString(),
      };
      handle.upsertPlaceEnrichment(record);
      records.push(record);
      countsByStatus[record.websiteStatus] += 1;
    }

    const updatedPlaceEnrichment = handle.readPlaceEnrichment();
    handle.releaseOwner();
    const status = projectOperatorStatus(
      traversal,
      { pid: null, alive: false },
      updatedPlaceEnrichment,
    );

    return {
      summary: {
        processed: records.length,
        skippedAlreadyAscertained,
        skippedNoWebsite,
        skippedAlreadyChecked,
        stoppedByLimit,
        countsByStatus,
      },
      records,
      status,
    };
  } finally {
    handle.close();
  }
}

/**
 * List unresolved places suitable for host-assisted web search.
 *
 * Note: Repeating the same `maxPlaces` cap returns the first `maxPlaces`
 * unresolved places (excluding only `own_website` and `no_website_found`)
 * rather than acting as an advancing queue; callers can raise `maxPlaces` and
 * inspect `websiteEvidenceSource` (no cursor state).
 */
export function listWebsiteCandidates(
  options: ListWebsiteCandidatesOptions,
): WebsiteCandidatesResult {
  const checkpoint = validateCheckpointPath(options.checkpoint);
  const maxPlaces =
    validatePositiveSafeInt(options.maxPlaces, 'maxPlaces') ?? DEFAULT_LIST_CANDIDATES_MAX_PLACES;
  const insideOnly = options.insideOnly === true;

  const snapshot = readOnlyCheckpointSnapshot(checkpoint);
  const places = deduplicateDiscoveredPlaces(snapshot.traversal.candidates, insideOnly);

  const eligibleCandidates: WebsiteCandidate[] = [];
  for (const place of places) {
    const persisted = snapshot.placeEnrichment[place.providerPlaceId];
    let websiteStatus: WebsiteStatus;
    let websiteEvidenceSource: WebsiteEvidenceSource;

    if (persisted) {
      websiteStatus = persisted.websiteStatus;
      websiteEvidenceSource = persisted.websiteEvidenceSource;
    } else {
      const baseline = classifyBaselineWebsite(place.website);
      websiteStatus = baseline.websiteStatus;
      websiteEvidenceSource = baseline.websiteEvidenceSource;
    }

    if (websiteStatus === 'own_website' || websiteStatus === 'no_website_found') {
      continue;
    }

    eligibleCandidates.push({
      providerPlaceId: place.providerPlaceId,
      name: place.name,
      address: place.address,
      phoneNumber: place.phoneNumber,
      cid: place.cid,
      website: place.website,
      websiteStatus,
      websiteEvidenceSource,
      suggestedQuery: buildSuggestedQuery(place),
    });
  }

  const candidates = eligibleCandidates.slice(0, maxPlaces);
  return {
    totalEligible: eligibleCandidates.length,
    returnedCount: candidates.length,
    candidates,
  };
}

export async function recordWebsiteEvidence(
  options: RecordWebsiteEvidenceOptions,
): Promise<RecordWebsiteEvidenceResult> {
  const checkpoint = validateCheckpointPath(options.checkpoint);
  const entries = validateEvidenceEntries(options.entries);
  const verifyHttp = options.verifyHttp !== false;
  const verifier = options.verifier ?? verifyWebsiteHttp;
  const now = options.now ?? Date.now;

  const handle = DurableState.openForEnrichment(checkpoint);
  try {
    const traversal = handle.readTraversal();
    const knownPlaceIds = new Set(traversal.candidates.map((candidate) => candidate.id));
    for (const entry of entries) {
      if (!knownPlaceIds.has(entry.providerPlaceId)) {
        throw new Error(`Unknown providerPlaceId: ${entry.providerPlaceId}`);
      }
    }

    const records: PlaceEnrichmentRecord[] = [];
    const countsByStatus = emptyWebsiteStatusCounts();

    for (const entry of entries) {
      let record: PlaceEnrichmentRecord;
      if (entry.verdict === 'candidate_url') {
        if (!verifyHttp) {
          const baseline = classifyBaselineWebsite(entry.url);
          const websiteStatus = baseline.websiteStatus;
          const httpReason =
            websiteStatus === 'social_or_directory'
              ? 'social_or_directory'
              : websiteStatus === 'broken_or_parked'
                ? 'invalid_url'
                : 'not_verified';
          record = {
            providerPlaceId: entry.providerPlaceId,
            websiteStatus,
            websiteEvidenceSource: 'host_web_search',
            candidateUrl: entry.url,
            verifiedWebsite: null,
            httpStatus: null,
            httpReason,
            pageTitle: null,
            note: entry.note,
            checkedAt: new Date(now()).toISOString(),
          };
        } else {
          const verifyResult = await verifier(entry.url);
          record = {
            providerPlaceId: entry.providerPlaceId,
            websiteStatus: verifyResult.websiteStatus,
            websiteEvidenceSource: 'host_web_search',
            candidateUrl: entry.url,
            verifiedWebsite: verifyResult.verifiedWebsite,
            httpStatus: verifyResult.httpStatus,
            httpReason: verifyResult.httpReason,
            pageTitle: verifyResult.pageTitle,
            note: entry.note,
            checkedAt: new Date(now()).toISOString(),
          };
        }
      } else {
        record = {
          providerPlaceId: entry.providerPlaceId,
          websiteStatus: entry.verdict,
          websiteEvidenceSource: 'host_web_search',
          candidateUrl: null,
          verifiedWebsite: null,
          httpStatus: null,
          httpReason: null,
          pageTitle: null,
          note: entry.note,
          checkedAt: new Date(now()).toISOString(),
        };
      }

      handle.upsertPlaceEnrichment(record);
      records.push(record);
      countsByStatus[record.websiteStatus] += 1;
    }

    handle.releaseOwner();

    return {
      recorded: records.length,
      records,
      countsByStatus,
    };
  } finally {
    handle.close();
  }
}
