import type {
  PlaceHarvestRecord,
  WebsitePageRecord,
} from './durable-state.js';
import type {
  HttpFetchDependencies,
  HttpFetchOptions,
  HttpFetchResult,
} from './http-fetch.js';
import type { OperatorStatus } from './operator-status.js';

export const DEFAULT_HARVEST_DELAY_MS = 250;

export type HarvestStatusCounts = {
  ok: number;
  blocked: number;
  js_shell: number;
  fetch_error: number;
};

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

export async function harvestCheckpoint(
  _options: HarvestCheckpointOptions,
): Promise<HarvestCheckpointResult> {
  return {
    summary: {
      processed: -1,
      skippedAlreadyHarvested: -1,
      skippedNotOwnWebsite: -1,
      pagesAttempted: -1,
      pagesOk: -1,
      stoppedByLimit: 'none',
      countsByStatus: { ok: 0, blocked: 0, js_shell: 0, fetch_error: 0 },
    },
    records: [],
    status: { version: 1 } as OperatorStatus,
  };
}

export function getWebsitePages(
  _options: GetWebsitePagesOptions,
): GetWebsitePagesResult {
  return {
    checkpoint: '',
    includeText: false,
    maxCharsPerPage: 0,
    places: [],
  };
}
