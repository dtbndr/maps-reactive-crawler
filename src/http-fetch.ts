import type * as http from 'node:http';

export const DEFAULT_HTTP_FETCH_TIMEOUT_MS = 10_000;
export const DEFAULT_HTTP_FETCH_MAX_BYTES = 524_288;
export const DEFAULT_HTTP_FETCH_MAX_REDIRECTS = 5;
export const DEFAULT_HTTP_FETCH_USER_AGENT =
  'maps-reactive-crawler/0.5 (+https://github.com/dtbndr/maps-reactive-crawler)';

export type DnsLookupAddress = {
  address: string;
  family: 4 | 6;
};

export type HttpFetchLookupCallback = (
  err: NodeJS.ErrnoException | null,
  address?: string | DnsLookupAddress[],
  family?: number,
) => void;

export type HttpFetchRequestOptions = {
  method: 'GET';
  headers: Record<string, string>;
  lookup: (
    hostname: string,
    options: { all?: boolean; family?: number; hints?: number; verbatim?: boolean } | undefined,
    callback: HttpFetchLookupCallback,
  ) => void;
};

export type HttpFetchDependencies = {
  dnsLookup?: (
    hostname: string,
    options: { all: true; verbatim: true },
  ) => Promise<DnsLookupAddress[]>;
  request?: (
    url: URL,
    options: HttpFetchRequestOptions,
    onResponse: (res: http.IncomingMessage) => void,
  ) => http.ClientRequest;
  now?: () => number;
};

export type HttpFetchBeforeHopStop = {
  stop: true;
  reason: string;
};

export type HttpFetchBeforeHop = (
  url: URL,
) => HttpFetchBeforeHopStop | null | undefined | void;

export type HttpFetchOptions = {
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  userAgent?: string;
  requireHtmlContentType?: boolean;
  beforeHop?: HttpFetchBeforeHop;
  deps?: HttpFetchDependencies;
};

export type HttpFetchErrorReason =
  | 'invalid_url'
  | 'before_hop_stopped'
  | 'ssrf_blocked'
  | 'timeout'
  | 'dns_not_found'
  | 'dns_error'
  | 'invalid_http_status'
  | 'missing_redirect_location'
  | 'redirect_limit'
  | 'redirect_loop'
  | 'http_status'
  | 'non_html_content_type'
  | 'tls_error'
  | 'network_error';

export type HttpFetchSuccess = {
  ok: true;
  finalUrl: string;
  httpStatus: number;
  contentType: string | null;
  body: string;
  truncated: boolean;
};

export type HttpFetchFailure = {
  ok: false;
  reason: HttpFetchErrorReason;
  httpStatus: number | null;
  contentType: string | null;
  finalUrl: string | null;
  stopReason?: string;
};

export type HttpFetchResult = HttpFetchSuccess | HttpFetchFailure;

export async function fetchHttpUrl(
  _url: string,
  _options?: HttpFetchOptions,
): Promise<HttpFetchResult> {
  return {
    ok: false,
    reason: 'unimplemented' as unknown as HttpFetchErrorReason,
    httpStatus: null,
    contentType: null,
    finalUrl: null,
  };
}
