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
import {
  buildSerpQuery,
  corroborateSerpResult,
  SerpProviderError,
  validateSerpZone,
  type SerpParsedPayload,
  type SerpProviderErrorCode,
  type SerpSearchClient,
} from './serp-search.js';
import type { CandidateObservation } from './traversal.js';
import { classifyBaselineWebsite } from './website-taxonomy.js';

export type WebsiteVerifier = (url: string) => Promise<HttpVerifyResult>;

export type PreviewEnrichOptions = {
  checkpoint: string;
  verifyHttp?: boolean;
  webSearch?: boolean;
  serpZone?: string;
  insideOnly?: boolean;
  maxPlaces?: number;
  activeMs?: number;
};

export type EnrichPreviewEstimate = {
  currency: 'USD';
  estimatedMaxAmount: number;
  note: string;
  ratePerThousandRequests?: number;
  maxPaidRequests?: number;
  assumptions?: string;
  disclaimer?: string;
};

export type EnrichPreview = {
  kind: 'enrich_preview';
  checkpoint: string;
  authorization?: 'not-authorized';
  notice?: string;
  serpZone?: string;
  stages: {
    verifyHttp: boolean;
    webSearch: boolean;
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
  estimate: EnrichPreviewEstimate;
};

export type EnrichStopReason = 'none' | 'max_places' | 'active_ms' | 'provider_error';

export type EnrichProviderErrorSummary = {
  code: SerpProviderErrorCode;
  httpStatus: number | null;
  message: string;
};

export type EnrichCheckpointOptions = {
  checkpoint: string;
  verifyHttp?: boolean;
  webSearch?: boolean;
  serpZone?: string;
  serpClient?: SerpSearchClient;
  verifySerpCandidates?: boolean;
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
  serpRequests?: number;
  providerError?: EnrichProviderErrorSummary;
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

type TargetClassification = {
  eligible: DeduplicatedPlace[];
  alreadyAscertained: number;
  skippedNoWebsite: number;
  skippedAlreadyChecked: number;
};

type PriorWebsiteState = {
  websiteStatus: WebsiteStatus;
  candidateUrl: string | null;
  httpStatus: number | null;
  httpReason: string | null;
  pageTitle: string | null;
};

const DEFAULT_LIST_CANDIDATES_MAX_PLACES = 20;
const MAX_TIMER_MILLISECONDS = 2_147_483_647;
const DEFAULT_HTTP_VERIFY_TIMEOUT_MS = 6000;
const SERP_RATE_USD_PER_THOUSAND_REQUESTS = 1.5;

const LOCAL_VERIFY_ESTIMATE_NOTE =
  'Local direct HTTP verification incurs no paid provider charges.';
const SERP_DIRECT_API_NOTICE =
  'Direct API use (Bright Data SERP API); MCP is optional. The operator owns the account, billing, and data rights. Local abort does not cancel remote work. This preview implies no authorization.';
const SERP_DISCLAIMER =
  'Indicative reference rate ($1.50/1,000 requests), not an account quote or cap; actual charges may differ.';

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

function getPersistedEnrichment(
  placeEnrichment: Readonly<Record<string, PlaceEnrichmentRecord>>,
  providerPlaceId: string,
): PlaceEnrichmentRecord | undefined {
  return Object.hasOwn(placeEnrichment, providerPlaceId)
    ? placeEnrichment[providerPlaceId]
    : undefined;
}

function validateCheckpointPath(checkpoint: unknown): string {
  if (typeof checkpoint !== 'string' || checkpoint.trim().length === 0) {
    throw new Error('Invalid checkpoint: must be a non-empty path');
  }
  return checkpoint;
}

function validateStagesAndZone(options: {
  verifyHttp?: boolean;
  webSearch?: boolean;
  serpZone?: string;
}): { verifyHttp: boolean; webSearch: boolean; serpZone: string | undefined } {
  const verifyHttp = options.verifyHttp === true;
  const webSearch = options.webSearch === true;
  if (!verifyHttp && !webSearch) {
    throw new Error('Enrichment requires at least one stage: verifyHttp: true or webSearch: true');
  }
  if (options.serpZone !== undefined && !webSearch) {
    throw new Error('serpZone requires webSearch: true');
  }
  const serpZone =
    webSearch && options.serpZone !== undefined ? validateSerpZone(options.serpZone) : undefined;
  return { verifyHttp, webSearch, serpZone };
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

function isStage1AlreadyChecked(persisted: PlaceEnrichmentRecord): boolean {
  return (
    persisted.websiteStatus === 'no_website_found' ||
    persisted.websiteStatus === 'social_or_directory' ||
    persisted.websiteStatus === 'broken_or_parked' ||
    persisted.websiteEvidenceSource === 'http_verify' ||
    persisted.websiteEvidenceSource === 'host_web_search' ||
    persisted.websiteEvidenceSource === 'bright_data_serp'
  );
}

function isStage1Eligible(
  place: DeduplicatedPlace,
  persisted: PlaceEnrichmentRecord | undefined,
): boolean {
  if (persisted?.websiteStatus === 'own_website') return false;
  if (persisted && isStage1AlreadyChecked(persisted)) return false;
  return place.website !== null;
}

function classifyStage1Targets(
  places: readonly DeduplicatedPlace[],
  placeEnrichment: Readonly<Record<string, PlaceEnrichmentRecord>>,
): TargetClassification {
  const eligible: DeduplicatedPlace[] = [];
  let alreadyAscertained = 0;
  let skippedNoWebsite = 0;
  let skippedAlreadyChecked = 0;

  for (const place of places) {
    const persisted = getPersistedEnrichment(placeEnrichment, place.providerPlaceId);
    if (persisted?.websiteStatus === 'own_website') {
      alreadyAscertained += 1;
      continue;
    }
    if (persisted && isStage1AlreadyChecked(persisted)) {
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

function classifyWebSearchTargets(
  places: readonly DeduplicatedPlace[],
  placeEnrichment: Readonly<Record<string, PlaceEnrichmentRecord>>,
): TargetClassification {
  const eligible: DeduplicatedPlace[] = [];
  let alreadyAscertained = 0;
  let skippedAlreadyChecked = 0;

  for (const place of places) {
    const persisted = getPersistedEnrichment(placeEnrichment, place.providerPlaceId);
    if (persisted?.websiteStatus === 'own_website') {
      alreadyAscertained += 1;
      continue;
    }
    if (
      persisted &&
      (persisted.websiteStatus === 'no_website_found' ||
        persisted.websiteEvidenceSource === 'bright_data_serp' ||
        (persisted.websiteEvidenceSource === 'host_web_search' &&
          persisted.websiteStatus !== 'unverified'))
    ) {
      skippedAlreadyChecked += 1;
      continue;
    }
    eligible.push(place);
  }

  return {
    eligible,
    alreadyAscertained,
    skippedNoWebsite: 0,
    skippedAlreadyChecked,
  };
}

function resolvePriorState(
  place: DeduplicatedPlace,
  stage1Record: PlaceEnrichmentRecord | undefined,
  persisted: PlaceEnrichmentRecord | undefined,
): PriorWebsiteState | null {
  const record = stage1Record ?? persisted;
  if (record) {
    return {
      websiteStatus: record.websiteStatus,
      candidateUrl: record.candidateUrl,
      httpStatus: record.httpStatus,
      httpReason: record.httpReason,
      pageTitle: record.pageTitle,
    };
  }
  if (place.website !== null && place.website.trim().length > 0) {
    const trimmed = place.website.trim();
    const baseline = classifyBaselineWebsite(trimmed);
    return {
      websiteStatus: baseline.websiteStatus,
      candidateUrl: trimmed,
      httpStatus: null,
      httpReason: baseline.httpReason,
      pageTitle: null,
    };
  }
  return null;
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
  const { verifyHttp, webSearch, serpZone } = validateStagesAndZone(options);
  const maxPlaces = validatePositiveSafeInt(options.maxPlaces, 'maxPlaces');
  const activeMs = validatePositiveFiniteNumber(options.activeMs, 'activeMs');
  const insideOnly = options.insideOnly === true;

  const snapshot = readOnlyCheckpointSnapshot(checkpoint);
  const places = deduplicateDiscoveredPlaces(snapshot.traversal.candidates, insideOnly);
  const { eligible, alreadyAscertained, skippedNoWebsite, skippedAlreadyChecked } = webSearch
    ? classifyWebSearchTargets(places, snapshot.placeEnrichment)
    : classifyStage1Targets(places, snapshot.placeEnrichment);

  const eligiblePlaces = eligible.length;
  const willProcess = maxPlaces !== undefined ? Math.min(eligiblePlaces, maxPlaces) : eligiblePlaces;
  const skippedByLimit = eligiblePlaces - willProcess;

  if (!webSearch) {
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

  const hasUncheckedMapsWebsites =
    !verifyHttp &&
    eligible.some((place) =>
      isStage1Eligible(place, getPersistedEnrichment(snapshot.placeEnrichment, place.providerPlaceId)),
    );

  const assumptions = verifyHttp
    ? 'Upper bound: every eligible place processed may require 1 paid SERP request (places ascertained as own_website in Stage 1 HTTP verification consume 0 SERP requests).'
    : hasUncheckedMapsWebsites
      ? 'Upper bound: every eligible place processed consumes 1 paid SERP request. Unchecked Google Maps websites are included; run with --verify-http --web-search to verify them locally first and avoid unnecessary paid SERP calls.'
      : 'Upper bound: every eligible place processed consumes 1 paid SERP request.';

  const note = verifyHttp
    ? 'Stage 1 local HTTP verification incurs no paid provider charges; Stage 2 Bright Data SERP fallback is estimated at $1.50 per 1,000 requests.'
    : hasUncheckedMapsWebsites
      ? 'Bright Data SERP web search is estimated at $1.50 per 1,000 requests. Consider --verify-http --web-search to verify existing Maps websites locally first.'
      : 'Bright Data SERP web search is estimated at $1.50 per 1,000 requests.';

  return {
    kind: 'enrich_preview',
    checkpoint,
    authorization: 'not-authorized',
    notice: SERP_DIRECT_API_NOTICE,
    ...(serpZone !== undefined ? { serpZone } : {}),
    stages: { verifyHttp, webSearch: true },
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
      ratePerThousandRequests: SERP_RATE_USD_PER_THOUSAND_REQUESTS,
      maxPaidRequests: willProcess,
      estimatedMaxAmount: (willProcess * SERP_RATE_USD_PER_THOUSAND_REQUESTS) / 1000,
      assumptions,
      disclaimer: SERP_DISCLAIMER,
      note,
    },
  };
}

export async function enrichCheckpoint(
  options: EnrichCheckpointOptions,
): Promise<EnrichCheckpointResult> {
  const checkpoint = validateCheckpointPath(options.checkpoint);
  const { verifyHttp, webSearch } = validateStagesAndZone(options);
  const maxPlaces = validatePositiveSafeInt(options.maxPlaces, 'maxPlaces');
  const activeMs = validatePositiveFiniteNumber(options.activeMs, 'activeMs');
  const insideOnly = options.insideOnly === true;
  const verifySerpCandidates = options.verifySerpCandidates !== false;
  const now = options.now ?? Date.now;

  if (webSearch) {
    if (!options.serpClient || typeof options.serpClient.search !== 'function') {
      throw new Error('serpClient is required when webSearch: true');
    }
  }
  const serpClient = options.serpClient;

  const handle = DurableState.openForEnrichment(checkpoint);
  try {
    const traversal = handle.readTraversal();
    const binding = handle.readBinding();
    const country = binding.version === 2 ? binding.country : undefined;
    const placeEnrichment = handle.readPlaceEnrichment();
    const places = deduplicateDiscoveredPlaces(traversal.candidates, insideOnly);
    const {
      eligible,
      alreadyAscertained: skippedAlreadyAscertained,
      skippedNoWebsite,
      skippedAlreadyChecked,
    } = webSearch
      ? classifyWebSearchTargets(places, placeEnrichment)
      : classifyStage1Targets(places, placeEnrichment);

    const startedAt = now();
    const records: PlaceEnrichmentRecord[] = [];
    const countsByStatus = emptyWebsiteStatusCounts();
    let stoppedByLimit: EnrichStopReason = 'none';
    let serpRequests = 0;
    let providerError: EnrichProviderErrorSummary | undefined;

    const runVerifier = async (url: string): Promise<HttpVerifyResult> => {
      if (options.verifier) {
        return options.verifier(url);
      }
      if (activeMs !== undefined) {
        const remainingMs = activeMs - (now() - startedAt);
        const clampedTimeoutMs = Math.min(
          DEFAULT_HTTP_VERIFY_TIMEOUT_MS,
          Math.max(1, Math.floor(remainingMs)),
        );
        return verifyWebsiteHttp(url, { timeoutMs: clampedTimeoutMs });
      }
      return verifyWebsiteHttp(url);
    };

    const recordFinal = (record: PlaceEnrichmentRecord): void => {
      records.push(record);
      countsByStatus[record.websiteStatus] += 1;
    };

    for (const place of eligible) {
      if (maxPlaces !== undefined && records.length >= maxPlaces) {
        stoppedByLimit = 'max_places';
        break;
      }
      if (activeMs !== undefined && now() - startedAt >= activeMs) {
        stoppedByLimit = 'active_ms';
        break;
      }

      const persisted = getPersistedEnrichment(placeEnrichment, place.providerPlaceId);
      let stage1Record: PlaceEnrichmentRecord | undefined;

      // Stage 1: Local HTTP verification on eligible unchecked Maps websites
      if (verifyHttp && isStage1Eligible(place, persisted)) {
        const candidateUrl = place.website!;
        const verifyResult = await runVerifier(candidateUrl);
        stage1Record = {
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
        handle.upsertPlaceEnrichment(stage1Record);

        if (!webSearch || stage1Record.websiteStatus === 'own_website') {
          recordFinal(stage1Record);
          continue;
        }
      }

      if (!webSearch) {
        continue;
      }

      // Stage 2: Paid Bright Data SERP fallback
      if (activeMs !== undefined && now() - startedAt >= activeMs) {
        if (stage1Record) {
          recordFinal(stage1Record);
        }
        stoppedByLimit = 'active_ms';
        break;
      }

      let serpTimeoutMs: number | undefined;
      if (activeMs !== undefined) {
        const remainingMs = activeMs - (now() - startedAt);
        serpTimeoutMs = Math.max(1, Math.min(MAX_TIMER_MILLISECONDS, Math.floor(remainingMs)));
      }

      const query = buildSerpQuery({
        name: place.name,
        address: place.address,
        phoneNumber: place.phoneNumber,
        providerPlaceId: place.providerPlaceId,
        cid: place.cid,
      });

      serpRequests += 1;
      let payload: SerpParsedPayload;
      try {
        payload = await serpClient!.search({
          query,
          ...(country !== undefined ? { country } : {}),
          ...(serpTimeoutMs !== undefined ? { timeoutMs: serpTimeoutMs } : {}),
        });
      } catch (err) {
        if (err instanceof SerpProviderError) {
          if (stage1Record) {
            recordFinal(stage1Record);
          }
          stoppedByLimit = 'provider_error';
          providerError = {
            code: err.code,
            httpStatus: err.httpStatus,
            message: err.message,
          };
          break;
        }
        throw err;
      }

      // Exclude strictly broken_or_parked URLs (from Stage 1 or prior persisted record), never unverified
      const excludedUrls: string[] = [];
      const effectivePriorRecord = stage1Record ?? persisted;
      if (
        effectivePriorRecord?.websiteStatus === 'broken_or_parked' &&
        typeof effectivePriorRecord.candidateUrl === 'string' &&
        effectivePriorRecord.candidateUrl.trim().length > 0
      ) {
        excludedUrls.push(effectivePriorRecord.candidateUrl);
      }

      const corroboration = corroborateSerpResult(
        {
          name: place.name,
          address: place.address,
          phoneNumber: place.phoneNumber,
          providerPlaceId: place.providerPlaceId,
          cid: place.cid,
        },
        payload,
        excludedUrls.length > 0 ? { excludedUrls } : undefined,
      );

      if (corroboration.outcome === 'candidate') {
        const matchNote =
          corroboration.matchReason === 'cid' ? 'serp_match_cid' : 'serp_match_corroborated';

        if (!verifySerpCandidates) {
          const record: PlaceEnrichmentRecord = {
            providerPlaceId: place.providerPlaceId,
            websiteStatus: 'unverified',
            websiteEvidenceSource: 'bright_data_serp',
            candidateUrl: corroboration.url,
            verifiedWebsite: null,
            httpStatus: null,
            httpReason: 'not_verified',
            pageTitle: null,
            note: matchNote,
            checkedAt: new Date(now()).toISOString(),
          };
          handle.upsertPlaceEnrichment(record);
          recordFinal(record);
          continue;
        }

        if (activeMs !== undefined && now() - startedAt >= activeMs) {
          const record: PlaceEnrichmentRecord = {
            providerPlaceId: place.providerPlaceId,
            websiteStatus: 'unverified',
            websiteEvidenceSource: 'bright_data_serp',
            candidateUrl: corroboration.url,
            verifiedWebsite: null,
            httpStatus: null,
            httpReason: 'not_verified',
            pageTitle: null,
            note: 'serp_active_ms_exceeded_before_http_verify',
            checkedAt: new Date(now()).toISOString(),
          };
          handle.upsertPlaceEnrichment(record);
          recordFinal(record);
          stoppedByLimit = 'active_ms';
          break;
        }

        const verifyResult = await runVerifier(corroboration.url);
        const record: PlaceEnrichmentRecord = {
          providerPlaceId: place.providerPlaceId,
          websiteStatus: verifyResult.websiteStatus,
          websiteEvidenceSource: 'bright_data_serp',
          candidateUrl: corroboration.url,
          verifiedWebsite: verifyResult.verifiedWebsite,
          httpStatus: verifyResult.httpStatus,
          httpReason: verifyResult.httpReason,
          pageTitle: verifyResult.pageTitle,
          note: matchNote,
          checkedAt: new Date(now()).toISOString(),
        };
        handle.upsertPlaceEnrichment(record);
        recordFinal(record);
        continue;
      }

      const priorState = resolvePriorState(place, stage1Record, persisted);

      if (corroboration.outcome === 'no_match') {
        let record: PlaceEnrichmentRecord;
        if (
          priorState &&
          (priorState.websiteStatus === 'social_or_directory' ||
            priorState.websiteStatus === 'broken_or_parked')
        ) {
          record = {
            providerPlaceId: place.providerPlaceId,
            websiteStatus: priorState.websiteStatus,
            websiteEvidenceSource: 'bright_data_serp',
            candidateUrl: priorState.candidateUrl,
            verifiedWebsite: null,
            httpStatus: priorState.httpStatus,
            httpReason: priorState.httpReason,
            pageTitle: priorState.pageTitle,
            note:
              corroboration.reason === 'original_empty'
                ? 'serp_original_empty_no_own_website'
                : 'serp_no_own_website_found',
            checkedAt: new Date(now()).toISOString(),
          };
        } else if (
          priorState &&
          priorState.websiteStatus === 'unverified' &&
          priorState.candidateUrl !== null
        ) {
          record = {
            providerPlaceId: place.providerPlaceId,
            websiteStatus: 'unverified',
            websiteEvidenceSource: 'bright_data_serp',
            candidateUrl: priorState.candidateUrl,
            verifiedWebsite: null,
            httpStatus: priorState.httpStatus,
            httpReason: priorState.httpReason,
            pageTitle: priorState.pageTitle,
            note:
              corroboration.reason === 'original_empty'
                ? 'serp_original_empty_no_own_website'
                : 'serp_no_own_website_found',
            checkedAt: new Date(now()).toISOString(),
          };
        } else {
          record = {
            providerPlaceId: place.providerPlaceId,
            websiteStatus: 'no_website_found',
            websiteEvidenceSource: 'bright_data_serp',
            candidateUrl: null,
            verifiedWebsite: null,
            httpStatus: null,
            httpReason: null,
            pageTitle: null,
            note:
              corroboration.reason === 'original_empty' ? 'serp_original_empty' : 'serp_no_match',
            checkedAt: new Date(now()).toISOString(),
          };
        }
        handle.upsertPlaceEnrichment(record);
        recordFinal(record);
        continue;
      }

      // corroboration.outcome === 'ambiguous'
      const ambiguousNote =
        corroboration.reason === 'conflicting_domains'
          ? 'serp_ambiguous_conflicting_domains'
          : 'serp_ambiguous_insufficient_metadata';

      let record: PlaceEnrichmentRecord;
      if (
        priorState &&
        (priorState.websiteStatus === 'social_or_directory' ||
          priorState.websiteStatus === 'broken_or_parked')
      ) {
        record = {
          providerPlaceId: place.providerPlaceId,
          websiteStatus: priorState.websiteStatus,
          websiteEvidenceSource: 'bright_data_serp',
          candidateUrl: priorState.candidateUrl,
          verifiedWebsite: null,
          httpStatus: priorState.httpStatus,
          httpReason: priorState.httpReason,
          pageTitle: priorState.pageTitle,
          note: ambiguousNote,
          checkedAt: new Date(now()).toISOString(),
        };
      } else {
        const preservePriorCandidate =
          priorState !== null &&
          priorState.websiteStatus === 'unverified' &&
          priorState.candidateUrl !== null;
        record = {
          providerPlaceId: place.providerPlaceId,
          websiteStatus: 'unverified',
          websiteEvidenceSource: 'bright_data_serp',
          candidateUrl: preservePriorCandidate ? priorState.candidateUrl : null,
          verifiedWebsite: null,
          httpStatus: preservePriorCandidate ? priorState.httpStatus : null,
          httpReason: 'serp_ambiguous',
          pageTitle: preservePriorCandidate ? priorState.pageTitle : null,
          note: ambiguousNote,
          checkedAt: new Date(now()).toISOString(),
        };
      }
      handle.upsertPlaceEnrichment(record);
      recordFinal(record);
    }

    const updatedPlaceEnrichment = handle.readPlaceEnrichment();
    const placeHarvest = handle.readPlaceHarvest();
    handle.releaseOwner();
    const status = projectOperatorStatus(
      traversal,
      { pid: null, alive: false },
      updatedPlaceEnrichment,
      placeHarvest,
    );

    const summary: EnrichSummary = {
      processed: records.length,
      skippedAlreadyAscertained,
      skippedNoWebsite,
      skippedAlreadyChecked,
      stoppedByLimit,
      countsByStatus,
      ...(webSearch ? { serpRequests } : {}),
      ...(stoppedByLimit === 'provider_error' && providerError ? { providerError } : {}),
    };

    return {
      summary,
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
 * unresolved places rather than acting as an advancing queue; callers can
 * raise `maxPlaces` and inspect `websiteEvidenceSource` (no cursor state).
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
    const persisted = getPersistedEnrichment(snapshot.placeEnrichment, place.providerPlaceId);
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

    if (
      websiteStatus === 'own_website' ||
      websiteStatus === 'no_website_found' ||
      ((websiteEvidenceSource === 'bright_data_serp' ||
        websiteEvidenceSource === 'host_web_search') &&
        websiteStatus !== 'unverified')
    ) {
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
