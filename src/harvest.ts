import {
  DurableState,
  readOnlyWebsitePages,
  type PlaceEnrichmentRecord,
  type PlaceHarvestRecord,
  type WebsitePageRecord,
} from './durable-state.js';
import {
  DEFAULT_HTTP_FETCH_MAX_BYTES,
  DEFAULT_HTTP_FETCH_TIMEOUT_MS,
  fetchHttpUrl,
  type HttpFetchDependencies,
  type HttpFetchOptions,
  type HttpFetchResult,
} from './http-fetch.js';
import { projectOperatorStatus, type HarvestStatusCounts, type OperatorStatus } from './operator-status.js';
import type { CandidateObservation } from './traversal.js';
import {
  classifyHarvestPage,
  DEFAULT_CLEAN_TEXT_MAX_CHARS,
  DEFAULT_MAX_PAGES_PER_SITE,
  extractAndScoreSubpageLinks,
  extractCleanText,
  extractPageMetadata,
} from './website-harvest-html.js';
import {
  aggregateSiteSignals,
  extractPageSignals,
  type HarvestPageForAggregation,
} from './website-harvest-signals.js';

export const DEFAULT_HARVEST_DELAY_MS = 250;

const MIN_MAX_PAGES_PER_SITE = 1;
const MAX_MAX_PAGES_PER_SITE = 10;
const MIN_GET_PAGES_PLACE_IDS = 1;
const MAX_GET_PAGES_PLACE_IDS = 20;
const MIN_MAX_CHARS_PER_PAGE = 1;
const MAX_MAX_CHARS_PER_PAGE = DEFAULT_CLEAN_TEXT_MAX_CHARS;

const TRACKING_QUERY_PARAMS: ReadonlySet<string> = new Set([
  'gclid',
  'fbclid',
  'msclkid',
  'mc_cid',
  'mc_eid',
]);

export type { HarvestStatusCounts };

export type HarvestStopReason = 'none' | 'max_places' | 'active_ms';

export type HarvestSummary = {
  processed: number;
  skippedAlreadyHarvested: number;
  skippedNotOwnWebsite: number;
  pagesAttempted: number;
  pagesOk: number;
  stoppedByLimit: HarvestStopReason;
  countsByStatus: HarvestStatusCounts;
};

export type WebsitePageFetcher = (
  url: string,
  options?: HttpFetchOptions,
) => Promise<HttpFetchResult>;

export type HarvestCheckpointOptions = {
  checkpoint: string;
  insideOnly?: boolean;
  maxPlaces?: number;
  maxPagesPerSite?: number;
  activeMs?: number;
  force?: boolean;
  delayMs?: number;
  httpDeps?: HttpFetchDependencies;
  fetcher?: WebsitePageFetcher;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
};

export type HarvestCheckpointResult = {
  summary: HarvestSummary;
  records: PlaceHarvestRecord[];
  status: OperatorStatus;
};

export type GetWebsitePagesOptions = {
  checkpoint: string;
  providerPlaceIds: string[];
  includeText?: boolean;
  maxCharsPerPage?: number;
};

export type WebsitePageView = Omit<WebsitePageRecord, 'cleanText'> & {
  cleanText: string | null;
  cleanTextTruncated: boolean;
};

export type WebsitePagesPlaceEntry = {
  providerPlaceId: string;
  harvest: PlaceHarvestRecord | null;
  pages: WebsitePageView[];
};

export type GetWebsitePagesResult = {
  checkpoint: string;
  includeText: boolean;
  maxCharsPerPage: number;
  places: WebsitePagesPlaceEntry[];
};

const lexical = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function emptyHarvestStatusCounts(): HarvestStatusCounts {
  return {
    ok: 0,
    blocked: 0,
    js_shell: 0,
    fetch_error: 0,
  };
}

function validateCheckpointPath(checkpoint: unknown): string {
  if (typeof checkpoint !== 'string' || checkpoint.trim().length === 0) {
    throw new Error('Invalid checkpoint: must be a non-empty path');
  }
  return checkpoint;
}

function validatePositiveSafeInt(value: unknown, name: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new Error(`Invalid ${name}: must be a positive safe integer`);
  }
  return value;
}

function validateBoundedSafeInt(
  value: unknown,
  name: string,
  min: number,
  max: number,
  defaultValue: number,
): number {
  if (value === undefined) return defaultValue;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`Invalid ${name}: must be a safe integer between ${min} and ${max}`);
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

function validateNonNegativeFiniteNumber(
  value: unknown,
  name: string,
  defaultValue: number,
): number {
  if (value === undefined) return defaultValue;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new Error(`Invalid ${name}: must be a non-negative finite number`);
  }
  return value;
}

function normalizeRequestedUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  try {
    const parsed = new URL(trimmed);
    parsed.username = '';
    parsed.password = '';
    parsed.hash = '';
    if (parsed.pathname.length > 1 && parsed.pathname.endsWith('/')) {
      parsed.pathname = parsed.pathname.replace(/\/+$/, '') || '/';
    }
    const keysToDelete: string[] = [];
    for (const key of parsed.searchParams.keys()) {
      const lowerKey = key.toLowerCase();
      if (lowerKey.startsWith('utm_') || TRACKING_QUERY_PARAMS.has(lowerKey)) {
        keysToDelete.push(key);
      }
    }
    for (const key of keysToDelete) {
      parsed.searchParams.delete(key);
    }
    return parsed.href;
  } catch {
    return trimmed;
  }
}

function deduplicatePlaceIds(
  candidates: readonly CandidateObservation[],
  insideOnly: boolean,
): string[] {
  const seen = new Set<string>();
  const sorted = [...candidates].sort((a, b) => lexical(a.observationId, b.observationId));
  for (const candidate of sorted) {
    if (insideOnly && candidate.classification !== 'inside') continue;
    seen.add(candidate.id);
  }
  return [...seen].sort(lexical);
}

function getOwn<T>(map: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(map, key) ? map[key] : undefined;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function computeTimeoutMs(
  activeMs: number | undefined,
  startTime: number,
  now: () => number,
): number {
  if (activeMs === undefined) {
    return DEFAULT_HTTP_FETCH_TIMEOUT_MS;
  }
  const remaining = activeMs - (now() - startTime);
  return Math.min(DEFAULT_HTTP_FETCH_TIMEOUT_MS, Math.max(1, Math.floor(remaining)));
}

function buildPageRecord(
  providerPlaceId: string,
  normalizedUrl: string,
  isHomepage: boolean,
  bucket: WebsitePageRecord['bucket'],
  fetchResult: HttpFetchResult,
  now: () => number,
): {
  page: WebsitePageRecord;
  cleanText: string;
} {
  const fetchedAt = new Date(now()).toISOString();
  if (!fetchResult.ok) {
    const classification = classifyHarvestPage(fetchResult);
    return {
      page: {
        providerPlaceId,
        normalizedUrl,
        finalUrl: fetchResult.finalUrl,
        isHomepage,
        bucket,
        httpStatus: fetchResult.httpStatus,
        pageStatus: classification.status,
        errorReason: classification.errorReason,
        title: null,
        metaDescription: null,
        cleanText: '',
        fetchedAt,
      },
      cleanText: '',
    };
  }

  const metadata = extractPageMetadata(fetchResult.body);
  const cleanText = extractCleanText(fetchResult.body);
  const classification = classifyHarvestPage(fetchResult, {
    title: metadata.title,
    cleanText,
  });

  return {
    page: {
      providerPlaceId,
      normalizedUrl,
      finalUrl: fetchResult.finalUrl,
      isHomepage,
      bucket,
      httpStatus: fetchResult.httpStatus,
      pageStatus: classification.status,
      errorReason: classification.errorReason,
      title: metadata.title,
      metaDescription: metadata.metaDescription,
      cleanText,
      fetchedAt,
    },
    cleanText,
  };
}

export async function harvestCheckpoint(
  options: HarvestCheckpointOptions,
): Promise<HarvestCheckpointResult> {
  const checkpoint = validateCheckpointPath(options?.checkpoint);
  const maxPlaces = validatePositiveSafeInt(options.maxPlaces, 'maxPlaces');
  const maxPagesPerSite = validateBoundedSafeInt(
    options.maxPagesPerSite,
    'maxPagesPerSite',
    MIN_MAX_PAGES_PER_SITE,
    MAX_MAX_PAGES_PER_SITE,
    DEFAULT_MAX_PAGES_PER_SITE,
  );
  const activeMs = validatePositiveFiniteNumber(options.activeMs, 'activeMs');
  const delayMs = validateNonNegativeFiniteNumber(
    options.delayMs,
    'delayMs',
    DEFAULT_HARVEST_DELAY_MS,
  );
  const insideOnly = options.insideOnly === true;
  const force = options.force === true;
  const fetcher: WebsitePageFetcher = options.fetcher ?? fetchHttpUrl;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;
  const httpDeps = options.httpDeps;

  const handle = DurableState.openForEnrichment(checkpoint);
  try {
    const traversal = handle.readTraversal();
    const placeEnrichment: Record<string, PlaceEnrichmentRecord> = handle.readPlaceEnrichment();
    const placeHarvest: Record<string, PlaceHarvestRecord> = handle.readPlaceHarvest();

    const uniquePlaceIds = deduplicatePlaceIds(traversal.candidates, insideOnly);

    const eligible: Array<{ providerPlaceId: string; verifiedWebsite: string }> = [];
    let skippedNotOwnWebsite = 0;
    let skippedAlreadyHarvested = 0;

    for (const providerPlaceId of uniquePlaceIds) {
      const enrichment = getOwn(placeEnrichment, providerPlaceId);
      if (
        !enrichment ||
        enrichment.websiteStatus !== 'own_website' ||
        enrichment.verifiedWebsite === null
      ) {
        skippedNotOwnWebsite += 1;
        continue;
      }
      if (!force && getOwn(placeHarvest, providerPlaceId) !== undefined) {
        skippedAlreadyHarvested += 1;
        continue;
      }
      eligible.push({
        providerPlaceId,
        verifiedWebsite: enrichment.verifiedWebsite,
      });
    }

    const startTime = now();
    const countsByStatus = emptyHarvestStatusCounts();
    const records: PlaceHarvestRecord[] = [];
    let processed = 0;
    let pagesAttempted = 0;
    let pagesOk = 0;
    let stoppedByLimit: HarvestStopReason = 'none';

    for (const target of eligible) {
      if (maxPlaces !== undefined && processed >= maxPlaces) {
        stoppedByLimit = 'max_places';
        break;
      }
      if (activeMs !== undefined && activeMs - (now() - startTime) <= 0) {
        stoppedByLimit = 'active_ms';
        break;
      }

      const homepageNormalizedUrl = normalizeRequestedUrl(target.verifiedWebsite);
      const homepageTimeoutMs = computeTimeoutMs(activeMs, startTime, now);
      const homepageFetch = await fetcher(target.verifiedWebsite, {
        timeoutMs: homepageTimeoutMs,
        maxBytes: DEFAULT_HTTP_FETCH_MAX_BYTES,
        requireHtmlContentType: true,
        deps: httpDeps,
      });

      const { page: homepagePage, cleanText: homepageCleanText } = buildPageRecord(
        target.providerPlaceId,
        homepageNormalizedUrl,
        true,
        'homepage',
        homepageFetch,
        now,
      );

      if (homepagePage.pageStatus !== 'ok' || !homepageFetch.ok) {
        const record: PlaceHarvestRecord = {
          providerPlaceId: target.providerPlaceId,
          verifiedWebsite: target.verifiedWebsite,
          harvestStatus: homepagePage.pageStatus,
          pagesAttempted: 1,
          pagesOk: 0,
          emails: [],
          phones: [],
          socials: [],
          techSignals: [],
          jsonLd: [],
          errorReason: homepagePage.errorReason,
          harvestedAt: new Date(now()).toISOString(),
        };
        handle.upsertPlaceHarvest(record, [homepagePage]);
        processed += 1;
        pagesAttempted += 1;
        countsByStatus[record.harvestStatus] += 1;
        records.push(record);
        continue;
      }

      const homepageSignals = extractPageSignals({
        html: homepageFetch.body,
        cleanText: homepageCleanText,
        pageUrl: homepageFetch.finalUrl,
      });

      const scoredLinks = extractAndScoreSubpageLinks(
        homepageFetch.body,
        homepageFetch.finalUrl,
        { maxPagesPerSite },
      );

      const pages: WebsitePageRecord[] = [homepagePage];
      const pagesForAgg: HarvestPageForAggregation[] = [
        {
          status: 'ok',
          finalUrl: homepageFetch.finalUrl,
          signals: homepageSignals,
        },
      ];
      const seenRequestedUrls = new Set<string>([homepageNormalizedUrl]);
      let midSiteBudgetExpired = false;

      for (const link of scoredLinks) {
        const normalizedSubpageUrl = normalizeRequestedUrl(link.url);
        if (seenRequestedUrls.has(normalizedSubpageUrl)) {
          continue;
        }
        if (activeMs !== undefined && activeMs - (now() - startTime) <= 0) {
          midSiteBudgetExpired = true;
          break;
        }
        if (delayMs > 0) {
          await sleep(delayMs);
          if (activeMs !== undefined && activeMs - (now() - startTime) <= 0) {
            midSiteBudgetExpired = true;
            break;
          }
        }

        const subTimeoutMs = computeTimeoutMs(activeMs, startTime, now);
        seenRequestedUrls.add(normalizedSubpageUrl);
        const subFetch = await fetcher(link.url, {
          timeoutMs: subTimeoutMs,
          maxBytes: DEFAULT_HTTP_FETCH_MAX_BYTES,
          requireHtmlContentType: true,
          deps: httpDeps,
        });

        const { page: subPage, cleanText: subCleanText } = buildPageRecord(
          target.providerPlaceId,
          normalizedSubpageUrl,
          false,
          link.bucket,
          subFetch,
          now,
        );
        pages.push(subPage);

        if (subPage.pageStatus === 'ok' && subFetch.ok) {
          const subSignals = extractPageSignals({
            html: subFetch.body,
            cleanText: subCleanText,
            pageUrl: subFetch.finalUrl,
          });
          pagesForAgg.push({
            status: 'ok',
            finalUrl: subFetch.finalUrl,
            signals: subSignals,
          });
        }
      }

      const aggregated = aggregateSiteSignals(pagesForAgg);
      const sitePagesOk = pages.filter((p) => p.pageStatus === 'ok').length;
      const record: PlaceHarvestRecord = {
        providerPlaceId: target.providerPlaceId,
        verifiedWebsite: target.verifiedWebsite,
        harvestStatus: 'ok',
        pagesAttempted: pages.length,
        pagesOk: sitePagesOk,
        emails: aggregated.emails,
        phones: aggregated.phones,
        socials: aggregated.socials,
        techSignals: aggregated.techSignals,
        jsonLd: aggregated.jsonLd,
        errorReason: null,
        harvestedAt: new Date(now()).toISOString(),
      };

      handle.upsertPlaceHarvest(record, pages);
      processed += 1;
      pagesAttempted += record.pagesAttempted;
      pagesOk += record.pagesOk;
      countsByStatus.ok += 1;
      records.push(record);

      if (midSiteBudgetExpired) {
        stoppedByLimit = 'active_ms';
        break;
      }
    }

    const updatedPlaceHarvest = handle.readPlaceHarvest();
    const status = projectOperatorStatus(
      traversal,
      undefined,
      placeEnrichment,
      updatedPlaceHarvest,
    );
    handle.releaseOwner();

    return {
      summary: {
        processed,
        skippedAlreadyHarvested,
        skippedNotOwnWebsite,
        pagesAttempted,
        pagesOk,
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

function compareWebsitePages(a: WebsitePageRecord, b: WebsitePageRecord): number {
  if (a.isHomepage !== b.isHomepage) return a.isHomepage ? -1 : 1;
  return lexical(a.normalizedUrl, b.normalizedUrl);
}

export function getWebsitePages(options: GetWebsitePagesOptions): GetWebsitePagesResult {
  const checkpoint = validateCheckpointPath(options?.checkpoint);
  const rawIds = options?.providerPlaceIds;
  if (
    !Array.isArray(rawIds) ||
    rawIds.length < MIN_GET_PAGES_PLACE_IDS ||
    rawIds.length > MAX_GET_PAGES_PLACE_IDS ||
    !rawIds.every((id) => typeof id === 'string' && id.trim().length > 0)
  ) {
    throw new Error(
      `Invalid providerPlaceIds: must be an array of ${MIN_GET_PAGES_PLACE_IDS}..${MAX_GET_PAGES_PLACE_IDS} non-empty strings`,
    );
  }
  if (options.includeText !== undefined && typeof options.includeText !== 'boolean') {
    throw new Error('Invalid includeText: must be a boolean');
  }
  const includeText = options.includeText ?? true;
  const maxCharsPerPage = validateBoundedSafeInt(
    options.maxCharsPerPage,
    'maxCharsPerPage',
    MIN_MAX_CHARS_PER_PAGE,
    MAX_MAX_CHARS_PER_PAGE,
    MAX_MAX_CHARS_PER_PAGE,
  );

  const uniqueIds = [...new Set(rawIds)];
  const { placeHarvest, websitePages } = readOnlyWebsitePages(checkpoint, uniqueIds);

  const places: WebsitePagesPlaceEntry[] = uniqueIds.map((providerPlaceId) => {
    const harvest = getOwn(placeHarvest, providerPlaceId) ?? null;
    const rawPages = [...(getOwn(websitePages, providerPlaceId) ?? [])].sort(compareWebsitePages);
    const pages: WebsitePageView[] = rawPages.map((page) => {
      if (!includeText) {
        return {
          ...page,
          cleanText: null,
          cleanTextTruncated: false,
        };
      }
      if (page.cleanText.length > maxCharsPerPage) {
        return {
          ...page,
          cleanText: page.cleanText.slice(0, maxCharsPerPage),
          cleanTextTruncated: true,
        };
      }
      return {
        ...page,
        cleanText: page.cleanText,
        cleanTextTruncated: false,
      };
    });

    return {
      providerPlaceId,
      harvest,
      pages,
    };
  });

  return {
    checkpoint,
    includeText,
    maxCharsPerPage,
    places,
  };
}
