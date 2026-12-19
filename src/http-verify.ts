import * as dns from 'node:dns';
import * as http from 'node:http';
import * as https from 'node:https';
import { isIP } from 'node:net';
import {
  detectParkedPage,
  detectWafChallenge,
  extractHtmlTitle,
  isSocialOrDirectoryHost,
  type WebsiteEvidenceSource,
  type WebsiteStatus,
} from './website-taxonomy.js';

export type DnsLookupAddress = {
  address: string;
  family: 4 | 6;
};

export type HttpVerifyLookupCallback = (
  err: NodeJS.ErrnoException | null,
  address?: string | DnsLookupAddress[],
  family?: number,
) => void;

export type HttpVerifyRequestOptions = {
  method: 'GET';
  headers: Record<string, string>;
  lookup: (
    hostname: string,
    options: { all?: boolean; family?: number; hints?: number; verbatim?: boolean } | undefined,
    callback: HttpVerifyLookupCallback,
  ) => void;
};

export type HttpVerifyDependencies = {
  dnsLookup?: (
    hostname: string,
    options: { all: true; verbatim: true },
  ) => Promise<DnsLookupAddress[]>;
  request?: (
    url: URL,
    options: HttpVerifyRequestOptions,
    onResponse: (res: http.IncomingMessage) => void,
  ) => http.ClientRequest;
  now?: () => number;
};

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
const DEFAULT_USER_AGENT = 'maps-reactive-crawler/0.4 (+https://github.com/dtbndr/maps-reactive-crawler)';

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

function stripIpv6Zone(ip: string): string {
  const idx = ip.indexOf('%');
  return idx >= 0 ? ip.slice(0, idx) : ip;
}

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  if (isIP(ip) !== 4) return null;
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const octets = parts.map((p) => Number.parseInt(p, 10));
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return [octets[0], octets[1], octets[2], octets[3]];
}

function isBlockedIpv4Octets(a: number, b: number, c: number, _d: number): boolean {
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && (b & 0xc0) === 64) return true; // 100.64.0.0/10
  if (a === 127) return true; // 127.0.0.0/8
  if (a === 169 && b === 254) return true; // 169.254.0.0/16
  if (a === 172 && (b & 0xf0) === 16) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b & 0xfe) === 18) return true; // 198.18.0.0/15
  if ((a & 0xf0) === 224) return true; // 224.0.0.0/4
  if ((a & 0xf0) === 240) return true; // 240.0.0.0/4
  return false;
}

function parseIpv6Groups(ip: string): number[] | null {
  const clean = stripIpv6Zone(ip).toLowerCase();
  if (isIP(clean) !== 6) return null;

  const halves = clean.split('::');
  if (halves.length > 2) return null;

  const parseHalf = (segment: string): number[] | null => {
    if (!segment) return [];
    const tokens = segment.split(':');
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i];
      if (token.includes('.')) {
        if (i !== tokens.length - 1) return null;
        const octets = parseIpv4Octets(token);
        if (!octets) return null;
        out.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
      } else {
        const value = Number.parseInt(token, 16);
        if (!Number.isInteger(value) || value < 0 || value > 0xffff) return null;
        out.push(value);
      }
    }
    return out;
  };

  const left = parseHalf(halves[0]);
  if (!left) return null;
  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }
  const right = parseHalf(halves[1]);
  if (!right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isBlockedIpv6Groups(g: number[]): boolean {
  const first6Zero =
    g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0;
  // ::, ::1, and ::0.0.0.0/96 (IPv4-compatible IPv6)
  if (first6Zero) return true;
  // fc00::/7 (unique local)
  if ((g[0] & 0xfe00) === 0xfc00) return true;
  // fe80::/10 (link-local)
  if ((g[0] & 0xffc0) === 0xfe80) return true;
  // fec0::/10 (deprecated site-local)
  if ((g[0] & 0xffc0) === 0xfec0) return true;
  // ff00::/8 (multicast)
  if ((g[0] & 0xff00) === 0xff00) return true;
  // 64:ff9b::/96 (NAT64 well-known prefix)
  if (
    g[0] === 0x0064 &&
    g[1] === 0xff9b &&
    g[2] === 0 &&
    g[3] === 0 &&
    g[4] === 0 &&
    g[5] === 0
  ) {
    return true;
  }
  // ::ffff:0:0/96 (IPv4-mapped IPv6, both dotted-quad and hex)
  if (
    g[0] === 0 &&
    g[1] === 0 &&
    g[2] === 0 &&
    g[3] === 0 &&
    g[4] === 0 &&
    g[5] === 0xffff
  ) {
    return isBlockedIpv4Octets(g[6] >>> 8, g[6] & 0xff, g[7] >>> 8, g[7] & 0xff);
  }
  return false;
}

function isBlockedIp(ip: string): boolean {
  const clean = stripIpv6Zone(ip.trim());
  const family = isIP(clean);
  if (family === 4) {
    const octets = parseIpv4Octets(clean);
    return octets ? isBlockedIpv4Octets(octets[0], octets[1], octets[2], octets[3]) : true;
  }
  if (family === 6) {
    const groups = parseIpv6Groups(clean);
    return groups ? isBlockedIpv6Groups(groups) : true;
  }
  return true;
}

function unbracketHostname(hostname: string): string {
  if (hostname.startsWith('[') && hostname.endsWith(']')) {
    return hostname.slice(1, -1);
  }
  return hostname;
}

function parseHttpUrl(input: string, base?: URL): URL | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = base ? new URL(trimmed, base) : new URL(trimmed);
  } catch {
    return null;
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) {
    return null;
  }
  return parsed;
}

function defaultDnsLookup(
  hostname: string,
  options: { all: true; verbatim: true },
): Promise<DnsLookupAddress[]> {
  return dns.promises.lookup(hostname, options).then((entries) =>
    entries.map((entry) => ({
      address: entry.address,
      family: entry.family === 6 ? 6 : 4,
    })),
  );
}

function defaultRequest(
  url: URL,
  options: HttpVerifyRequestOptions,
  onResponse: (res: http.IncomingMessage) => void,
): http.ClientRequest {
  const transport = url.protocol === 'https:' ? https : http;
  return transport.request(
    url,
    {
      method: options.method,
      headers: options.headers,
      lookup: options.lookup as http.RequestOptions['lookup'],
    },
    onResponse,
  );
}

function classifyNetworkError(error: unknown): string {
  const code = typeof (error as NodeJS.ErrnoException)?.code === 'string'
    ? (error as NodeJS.ErrnoException).code!
    : '';
  if (code === 'ETIMEDOUT') return 'timeout';
  if (
    code.startsWith('CERT_') ||
    code.startsWith('ERR_TLS_') ||
    code.startsWith('UNABLE_TO_VERIFY_') ||
    code === 'DEPTH_ZERO_SELF_SIGNED_CERT' ||
    code === 'SELF_SIGNED_CERT_IN_CHAIN' ||
    code === 'HOSTNAME_MISMATCH'
  ) {
    return 'tls_error';
  }
  return 'network_error';
}

type HopOutcome =
  | { kind: 'result'; result: HttpVerifyResult }
  | { kind: 'redirect'; location: string; statusCode: number };

async function performSingleHop(
  url: URL,
  validatedAddresses: DnsLookupAddress[],
  deadline: number,
  maxBytes: number,
  userAgent: string,
  requestFn: NonNullable<HttpVerifyDependencies['request']>,
  now: () => number,
): Promise<HopOutcome> {
  const remainingMs = deadline - now();
  if (remainingMs <= 0) {
    return { kind: 'result', result: makeResult('unverified', 'timeout') };
  }

  return new Promise<HopOutcome>((resolve) => {
    let settled = false;
    let activeRes: http.IncomingMessage | null = null;
    let activeReq: http.ClientRequest | null = null;

    const finish = (outcome: HopOutcome): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(outcome);
    };

    const abortForTimeout = (): void => {
      if (settled) return;
      finish({ kind: 'result', result: makeResult('unverified', 'timeout') });
      if (activeRes && !activeRes.destroyed) activeRes.destroy();
      if (activeReq && !activeReq.destroyed) activeReq.destroy();
    };

    const timer = setTimeout(abortForTimeout, Math.max(1, remainingMs));

    const pinnedLookup: HttpVerifyRequestOptions['lookup'] = (
      _hostname,
      lookupOptions,
      callback,
    ) => {
      if (lookupOptions && typeof lookupOptions === 'object' && lookupOptions.all === true) {
        callback(
          null,
          validatedAddresses.map((entry) => ({ address: entry.address, family: entry.family })),
        );
        return;
      }
      const first = validatedAddresses[0];
      callback(null, first.address, first.family);
    };

    const options: HttpVerifyRequestOptions = {
      method: 'GET',
      headers: {
        'Accept-Encoding': 'identity',
        'User-Agent': userAgent,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      },
      lookup: pinnedLookup,
    };

    try {
      activeReq = requestFn(url, options, (res) => {
        activeRes = res;
        // Attach no-op error listener after settlement so destroying on cap/timeout never throws
        res.on('error', (err) => {
          if (settled) return;
          finish({ kind: 'result', result: makeResult('unverified', classifyNetworkError(err)) });
        });

        if (settled) {
          res.destroy();
          return;
        }
        if (now() >= deadline) {
          abortForTimeout();
          return;
        }

        const statusCode = res.statusCode;
        if (
          typeof statusCode !== 'number' ||
          !Number.isSafeInteger(statusCode) ||
          statusCode < 100 ||
          statusCode > 599
        ) {
          finish({ kind: 'result', result: makeResult('unverified', 'invalid_http_status') });
          res.destroy();
          return;
        }

        if (statusCode >= 300 && statusCode <= 399) {
          const rawLocation = res.headers.location;
          const location = Array.isArray(rawLocation)
            ? (rawLocation[0] ?? '').trim()
            : typeof rawLocation === 'string'
              ? rawLocation.trim()
              : '';
          res.destroy();
          if (!location) {
            finish({
              kind: 'result',
              result: makeResult('unverified', 'missing_redirect_location', { httpStatus: statusCode }),
            });
            return;
          }
          finish({ kind: 'redirect', location, statusCode });
          return;
        }

        if (statusCode === 404 || statusCode === 410) {
          res.destroy();
          finish({
            kind: 'result',
            result: makeResult('broken_or_parked', `http_${statusCode}`, { httpStatus: statusCode }),
          });
          return;
        }

        if (statusCode < 200 || statusCode >= 300) {
          res.destroy();
          finish({
            kind: 'result',
            result: makeResult('unverified', `http_${statusCode}`, { httpStatus: statusCode }),
          });
          return;
        }

        const chunks: Buffer[] = [];
        let totalBytes = 0;

        const classifyBufferedBody = (): void => {
          const body = Buffer.concat(chunks).toString('utf8');
          const pageTitle = extractHtmlTitle(body);
          if (detectWafChallenge(body, pageTitle)) {
            finish({
              kind: 'result',
              result: makeResult('unverified', 'waf_challenge', {
                httpStatus: statusCode,
                pageTitle,
              }),
            });
            return;
          }
          if (detectParkedPage(body, pageTitle)) {
            finish({
              kind: 'result',
              result: makeResult('broken_or_parked', 'parked_page', {
                httpStatus: statusCode,
                pageTitle,
              }),
            });
            return;
          }
          finish({
            kind: 'result',
            result: makeResult('own_website', 'ok', {
              verifiedWebsite: url.href,
              httpStatus: statusCode,
              pageTitle,
            }),
          });
        };

        res.on('data', (rawChunk: Buffer | string) => {
          if (settled) return;
          if (now() >= deadline) {
            abortForTimeout();
            return;
          }
          const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
          const remainingBytes = maxBytes - totalBytes;
          if (chunk.length >= remainingBytes) {
            if (remainingBytes > 0) {
              chunks.push(chunk.subarray(0, remainingBytes));
              totalBytes += remainingBytes;
            }
            classifyBufferedBody();
            res.destroy();
            if (activeReq && !activeReq.destroyed) activeReq.destroy();
            return;
          }
          chunks.push(chunk);
          totalBytes += chunk.length;
        });

        res.on('end', () => {
          if (settled) return;
          if (now() >= deadline) {
            abortForTimeout();
            return;
          }
          classifyBufferedBody();
        });

        res.on('close', () => {
          if (settled) return;
          finish({ kind: 'result', result: makeResult('unverified', 'network_error') });
        });
      });

      activeReq.on('error', (err) => {
        if (settled) return;
        finish({ kind: 'result', result: makeResult('unverified', classifyNetworkError(err)) });
      });

      activeReq.end();
    } catch (err) {
      finish({ kind: 'result', result: makeResult('unverified', classifyNetworkError(err)) });
    }
  });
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

  const dnsLookup = options?.deps?.dnsLookup ?? defaultDnsLookup;
  const requestFn = options?.deps?.request ?? defaultRequest;
  const now = options?.deps?.now ?? Date.now;

  const initialUrl = parseHttpUrl(url);
  if (!initialUrl) {
    return makeResult('broken_or_parked', 'invalid_url');
  }

  const deadline = now() + timeoutMs;
  const visited = new Set<string>([initialUrl.href]);
  let currentUrl = initialUrl;
  let redirects = 0;

  while (true) {
    if (isSocialOrDirectoryHost(currentUrl.hostname)) {
      return makeResult('social_or_directory', 'social_or_directory');
    }

    if (now() >= deadline) {
      return makeResult('unverified', 'timeout');
    }

    const rawHost = unbracketHostname(currentUrl.hostname);
    const literalFamily = isIP(stripIpv6Zone(rawHost));
    let validatedAddresses: DnsLookupAddress[];

    if (literalFamily === 4 || literalFamily === 6) {
      if (isBlockedIp(rawHost)) {
        return makeResult('unverified', 'ssrf_blocked');
      }
      validatedAddresses = [{ address: rawHost, family: literalFamily }];
    } else {
      const dnsRemainingMs = deadline - now();
      if (dnsRemainingMs <= 0) {
        return makeResult('unverified', 'timeout');
      }
      let resolved: DnsLookupAddress[];
      try {
        let dnsTimer: ReturnType<typeof setTimeout> | undefined;
        try {
          const timeoutPromise = new Promise<never>((_, reject) => {
            dnsTimer = setTimeout(() => {
              const err = new Error('DNS lookup timed out') as NodeJS.ErrnoException;
              err.code = 'ETIMEDOUT';
              reject(err);
            }, Math.max(1, dnsRemainingMs));
          });
          resolved = await Promise.race([
            dnsLookup(rawHost, { all: true, verbatim: true }),
            timeoutPromise,
          ]);
        } finally {
          if (dnsTimer !== undefined) clearTimeout(dnsTimer);
        }
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === 'ETIMEDOUT') {
          return makeResult('unverified', 'timeout');
        }
        if (code === 'ENOTFOUND' || code === 'EAI_NONAME') {
          return makeResult('broken_or_parked', 'dns_not_found');
        }
        return makeResult('unverified', 'dns_error');
      }
      if (!Array.isArray(resolved) || resolved.length === 0) {
        return makeResult('broken_or_parked', 'dns_not_found');
      }
      for (const entry of resolved) {
        if (!entry || typeof entry.address !== 'string' || isBlockedIp(entry.address)) {
          return makeResult('unverified', 'ssrf_blocked');
        }
      }
      validatedAddresses = resolved.map((entry) => ({
        address: entry.address,
        family: isIP(stripIpv6Zone(entry.address)) === 6 ? 6 : 4,
      }));
    }

    const hop = await performSingleHop(
      currentUrl,
      validatedAddresses,
      deadline,
      maxBytes,
      userAgent,
      requestFn,
      now,
    );

    if (hop.kind === 'result') {
      return hop.result;
    }

    if (redirects >= maxRedirects) {
      return makeResult('unverified', 'redirect_limit', { httpStatus: hop.statusCode });
    }

    const nextUrl = parseHttpUrl(hop.location, currentUrl);
    if (!nextUrl) {
      return makeResult('broken_or_parked', 'invalid_url', { httpStatus: hop.statusCode });
    }

    if (visited.has(nextUrl.href)) {
      return makeResult('unverified', 'redirect_loop', { httpStatus: hop.statusCode });
    }

    visited.add(nextUrl.href);
    currentUrl = nextUrl;
    redirects += 1;
  }
}
