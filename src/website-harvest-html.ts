import type { HttpFetchResult } from './http-fetch.js';

export const DEFAULT_CLEAN_TEXT_MAX_CHARS = 5_000;
export const DEFAULT_MAX_PAGES_PER_SITE = 6;
export const DEFAULT_NEARBY_TEXT_MAX_CHARS = 180;
export const JS_SHELL_MAX_CLEAN_TEXT_CHARS = 200;

export type HarvestStatus = 'ok' | 'blocked' | 'js_shell' | 'fetch_error';

export type HarvestPageBucket = 'homepage' | 'contact' | 'prospect' | 'offering';

export type SubpageBucket = Exclude<HarvestPageBucket, 'homepage'>;

export type LinkContainerHint = 'nav' | 'header' | 'main' | 'section' | 'footer' | 'unknown';

export type PageMetadata = {
  title: string | null;
  metaDescription: string | null;
};

export type HarvestPageClassification = {
  status: HarvestStatus;
  errorReason: string | null;
};

export type ScoredSubpageLink = {
  url: string;
  bucket: SubpageBucket;
  score: number;
  anchorText: string;
  containerHint: LinkContainerHint;
  nearbyText: string;
};

export type ExtractCleanTextOptions = {
  maxChars?: number;
};

export type ClassifyHarvestPageOptions = {
  cleanText?: string;
  title?: string | null;
};

export type ExtractSubpageLinksOptions = {
  maxPagesPerSite?: number;
};

export function extractCleanText(_html: string, _options?: ExtractCleanTextOptions): string {
  return '__unimplemented__';
}

export function extractPageMetadata(_html: string): PageMetadata {
  return {
    title: '__unimplemented__',
    metaDescription: '__unimplemented__',
  };
}

export function detectJsShell(_html: string, _cleanText?: string): boolean {
  return false;
}

export function classifyHarvestPage(
  _fetchResult: HttpFetchResult,
  _options?: ClassifyHarvestPageOptions,
): HarvestPageClassification {
  return {
    status: 'fetch_error',
    errorReason: '__unimplemented__',
  };
}

export function extractAndScoreSubpageLinks(
  _html: string,
  _homepageFinalUrl: string,
  _options?: ExtractSubpageLinksOptions,
): ScoredSubpageLink[] {
  return [];
}
