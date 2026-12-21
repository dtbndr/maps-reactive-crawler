import {
  fetchHttpUrl,
  type DnsLookupAddress,
  type HttpFetchDependencies,
  type HttpFetchLookupCallback,
  type HttpFetchRequestOptions,
} from './http-fetch.js';
import {
  detectParkedPage,
  detectWafChallenge,
  extractHtmlTitle,
  isSocialOrDirectoryHost,
  type WebsiteEvidenceSource,
  type WebsiteStatus,
} from './website-taxonomy.js';

export type { DnsLookupAddress };
export type HttpVerifyLookupCallback = HttpFetchLookupCallback;
export type HttpVerifyRequestOptions = HttpFetchRequestOptions;
export type HttpVerifyDependencies = HttpFetchDependencies;

export type HttpVerifyOptions = {
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  userAgent?: string;
  deps?: HttpVerifyDependencies;
};

export type HttpVerifyResult = {
  websiteStatus: WebsiteStatus;
  websiteEvidenceSource: WebsiteEvidenceSource;
  verifiedWebsite: string | null;
  httpStatus: number | null;
  httpReason: string | null;
  pageTitle: string | null;
};

const DEFAULT_TIMEOUT_MS = 6000;
const DEFAULT_MAX_BYTES = 32768;
const DEFAULT_MAX_REDIRECTS = 5;
const DEFAULT_USER_AGENT =
  'maps-reactive-crawler/0.4 (+https://github.com/dtbndr/maps-reactive-crawler)';

function makeResult(
  websiteStatus: WebsiteStatus,
  httpReason: string | null,
  overrides?: {
    verifiedWebsite?: string | null;
    httpStatus?: number | null;
    pageTitle?: string | null;
  },
): HttpVerifyResult {
  const rawStatus = overrides?.httpStatus ?? null;
  const httpStatus =
    typeof rawStatus === 'number' &&
    Number.isSafeInteger(rawStatus) &&
    rawStatus >= 100 &&
    rawStatus <= 599
      ? rawStatus
      : null;
  const rawVerified = overrides?.verifiedWebsite ?? null;
  const verifiedWebsite =
    typeof rawVerified === 'string' && rawVerified.trim().length > 0 ? rawVerified.trim() : null;
  const rawTitle = overrides?.pageTitle ?? null;
  const pageTitle =
    typeof rawTitle === 'string' && rawTitle.trim().length > 0 ? rawTitle.trim() : null;
  const normalizedReason =
    typeof httpReason === 'string' && httpReason.trim().length > 0 ? httpReason.trim() : null;
  return {
    websiteStatus,
    websiteEvidenceSource: 'http_verify',
    verifiedWebsite,
    httpStatus,
    httpReason: normalizedReason,
    pageTitle,
  };
}

export async function verifyWebsiteHttp(
  url: string,
  options?: HttpVerifyOptions,
): Promise<HttpVerifyResult> {
  const timeoutMs =
    typeof options?.timeoutMs === 'number' && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_TIMEOUT_MS;
  const maxBytes =
    typeof options?.maxBytes === 'number' && options.maxBytes > 0
      ? options.maxBytes
      : DEFAULT_MAX_BYTES;
  const maxRedirects =
    typeof options?.maxRedirects === 'number' && options.maxRedirects >= 0
      ? options.maxRedirects
      : DEFAULT_MAX_REDIRECTS;
  const userAgent =
    typeof options?.userAgent === 'string' && options.userAgent.trim().length > 0
      ? options.userAgent.trim()
      : DEFAULT_USER_AGENT;

  const fetched = await fetchHttpUrl(url, {
    timeoutMs,
    maxBytes,
    maxRedirects,
    userAgent,
    requireHtmlContentType: false,
    beforeHop: (currentUrl) =>
      isSocialOrDirectoryHost(currentUrl.hostname)
        ? { stop: true, reason: 'social_or_directory' }
        : undefined,
    deps: options?.deps,
  });

  if (!fetched.ok) {
    if (fetched.reason === 'before_hop_stopped' && fetched.stopReason === 'social_or_directory') {
      return makeResult('social_or_directory', 'social_or_directory');
    }
    if (fetched.reason === 'invalid_url') {
      return makeResult('broken_or_parked', 'invalid_url', { httpStatus: fetched.httpStatus });
    }
    if (fetched.reason === 'dns_not_found') {
      return makeResult('broken_or_parked', 'dns_not_found');
    }
    if (fetched.reason === 'http_status' && fetched.httpStatus !== null) {
      if (fetched.httpStatus === 404 || fetched.httpStatus === 410) {
        return makeResult('broken_or_parked', `http_${fetched.httpStatus}`, {
          httpStatus: fetched.httpStatus,
        });
      }
      return makeResult('unverified', `http_${fetched.httpStatus}`, {
        httpStatus: fetched.httpStatus,
      });
    }
    return makeResult('unverified', fetched.reason, { httpStatus: fetched.httpStatus });
  }

  const pageTitle = extractHtmlTitle(fetched.body);
  if (detectWafChallenge(fetched.body, pageTitle)) {
    return makeResult('unverified', 'waf_challenge', {
      httpStatus: fetched.httpStatus,
      pageTitle,
    });
  }
  if (detectParkedPage(fetched.body, pageTitle)) {
    return makeResult('broken_or_parked', 'parked_page', {
      httpStatus: fetched.httpStatus,
      pageTitle,
    });
  }
  return makeResult('own_website', 'ok', {
    verifiedWebsite: fetched.finalUrl,
    httpStatus: fetched.httpStatus,
    pageTitle,
  });
}
