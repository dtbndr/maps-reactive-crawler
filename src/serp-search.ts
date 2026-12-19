import { isSocialOrDirectoryHost } from './website-taxonomy.js';

const BRIGHTDATA_SERP_ENDPOINT = 'https://api.brightdata.com/request';
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 2_147_483_647;

const LEGAL_SUFFIXES: ReadonlySet<string> = new Set([
  'ltd',
  'limited',
  'llc',
  'inc',
  'plc',
  'corp',
  'co',
  'llp',
  'gmbh',
]);

const NAME_STOP_WORDS: ReadonlySet<string> = new Set([
  'the',
  'and',
  'of',
  'at',
  'in',
  'on',
  'for',
  'to',
  'a',
  'an',
  'by',
]);

const STREET_TYPE_WORDS: ReadonlySet<string> = new Set([
  'st',
  'street',
  'rd',
  'road',
  'ave',
  'avenue',
  'ln',
  'lane',
  'dr',
  'drive',
  'blvd',
  'boulevard',
  'ct',
  'court',
  'pl',
  'place',
  'sq',
  'square',
  'way',
  'close',
  'crescent',
  'terrace',
  'park',
  'row',
  'gate',
  'unit',
  'suite',
  'ste',
  'apt',
  'floor',
  'fl',
  'building',
  'bldg',
]);

const COUNTRY_OR_FILLER_WORDS: ReadonlySet<string> = new Set([
  'uk',
  'us',
  'usa',
  'gb',
  'gbr',
  'united',
  'kingdom',
  'states',
  'england',
  'scotland',
  'wales',
  'northern',
  'ireland',
  'canada',
  'australia',
  'germany',
  'deutschland',
  'france',
  'spain',
  'italy',
  'netherlands',
  'north',
  'south',
  'east',
  'west',
]);

export type SerpProviderErrorCode =
  | 'serp_rate_limited'
  | 'serp_auth_error'
  | 'serp_http_error'
  | 'serp_timeout'
  | 'serp_network_error'
  | 'serp_invalid_response';

export class SerpProviderError extends Error {
  readonly code: SerpProviderErrorCode;
  readonly httpStatus: number | null;

  constructor(code: SerpProviderErrorCode, message: string, httpStatus: number | null = null) {
    super(message);
    this.name = 'SerpProviderError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

export type SerpPlaceInput = {
  name?: string | null;
  address?: string | null;
  phoneNumber?: string | null;
  providerPlaceId?: string | null;
  cid?: string | null;
};

export type SerpSnackPackItem = {
  cid?: string | null;
  site?: string | null;
  name?: string | null;
  title?: string | null;
  address?: string | null;
  phone?: string | null;
  [key: string]: unknown;
};

export type SerpOrganicItem = {
  link?: string | null;
  title?: string | null;
  description?: string | null;
  display_link?: string | null;
  [key: string]: unknown;
};

export type SerpParsedPayload = {
  general?: {
    original_empty?: boolean;
    [key: string]: unknown;
  };
  snack_pack?: readonly SerpSnackPackItem[];
  organic?: readonly SerpOrganicItem[];
  [key: string]: unknown;
};

export type SerpSearchRequest = {
  query: string;
  country?: string | null;
  timeoutMs?: number;
};

export type BrightDataSerpClientOptions = {
  apiKey: string;
  zone: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
};

export type SerpSearchClient = {
  search(request: SerpSearchRequest): Promise<SerpParsedPayload>;
};

export type SerpCorroborateOptions = {
  excludedUrls?: readonly string[];
};

export type SerpCorroborationResult =
  | { outcome: 'candidate'; url: string; matchReason: 'cid' | 'name_and_corroboration' }
  | { outcome: 'no_match'; reason: 'original_empty' | 'no_corroborated_candidate' }
  | {
      outcome: 'ambiguous';
      reason: 'conflicting_domains' | 'insufficient_metadata';
      candidateDomains?: string[];
    };

export function validateSerpZone(zone: string): string {
  if (typeof zone !== 'string' || zone.length === 0 || /[\s\x00-\x1f\x7f]/.test(zone)) {
    throw new Error(
      'Invalid Bright Data SERP zone: must be a non-empty string without whitespace or control characters',
    );
  }
  return zone;
}

export function buildSerpQuery(place: SerpPlaceInput): string {
  const name = typeof place.name === 'string' ? place.name.trim() : '';
  const address = typeof place.address === 'string' ? place.address.trim() : '';
  if (name && address) return `${name} ${address}`;
  if (name) return name;
  if (address) return address;
  const phone = typeof place.phoneNumber === 'string' ? place.phoneNumber.trim() : '';
  if (phone) return phone;
  const providerPlaceId =
    typeof place.providerPlaceId === 'string' ? place.providerPlaceId.trim() : '';
  return providerPlaceId;
}

export function createBrightDataSerpClient(options: BrightDataSerpClientOptions): SerpSearchClient {
  if (typeof options?.apiKey !== 'string' || options.apiKey.trim().length === 0) {
    throw new Error('Invalid Bright Data SERP apiKey: must be a non-empty string');
  }
  const trimmedApiKey = options.apiKey.trim();
  const validatedZone = validateSerpZone(options?.zone);

  const clientTimeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (
    typeof clientTimeoutMs !== 'number' ||
    !Number.isFinite(clientTimeoutMs) ||
    !Number.isSafeInteger(clientTimeoutMs) ||
    clientTimeoutMs < 1 ||
    clientTimeoutMs > MAX_TIMEOUT_MS
  ) {
    throw new Error(
      `Invalid Bright Data SERP timeoutMs: must be a positive safe integer <= ${MAX_TIMEOUT_MS}`,
    );
  }

  const fetchImpl = options?.fetchImpl ?? globalThis.fetch;

  return {
    async search(request: SerpSearchRequest): Promise<SerpParsedPayload> {
      if (typeof request?.query !== 'string' || request.query.trim().length === 0) {
        throw new Error('Invalid SERP search query: must be a non-empty string');
      }
      const trimmedQuery = request.query.trim();

      let effectiveTimeoutMs = clientTimeoutMs;
      if (request.timeoutMs !== undefined) {
        if (
          typeof request.timeoutMs !== 'number' ||
          !Number.isFinite(request.timeoutMs) ||
          request.timeoutMs <= 0
        ) {
          throw new Error('Invalid SERP request timeoutMs: must be a positive finite number');
        }
        const boundedRequestTimeout = Math.floor(Math.min(request.timeoutMs, MAX_TIMEOUT_MS));
        effectiveTimeoutMs = Math.max(1, Math.min(clientTimeoutMs, boundedRequestTimeout));
      }

      const googleUrl = new URL('https://www.google.com/search');
      googleUrl.searchParams.set('q', trimmedQuery);
      googleUrl.searchParams.set('brd_json', '1');
      if (typeof request.country === 'string' && request.country.trim().length > 0) {
        googleUrl.searchParams.set('gl', request.country.trim().toLowerCase());
      }

      const controller = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, effectiveTimeoutMs);

      try {
        const response = await fetchImpl(BRIGHTDATA_SERP_ENDPOINT, {
          method: 'POST',
          redirect: 'error',
          headers: {
            Authorization: `Bearer ${trimmedApiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            zone: validatedZone,
            url: googleUrl.toString(),
            format: 'raw',
            data_format: 'parsed',
          }),
          signal: controller.signal,
        });

        if (response.status !== 200) {
          void response.body?.cancel?.().catch(() => {});
          if (response.status === 429) {
            throw new SerpProviderError(
              'serp_rate_limited',
              'Bright Data SERP request rate limited (HTTP 429)',
              429,
            );
          }
          if (response.status === 401 || response.status === 403) {
            throw new SerpProviderError(
              'serp_auth_error',
              `Bright Data SERP authentication failed (HTTP ${response.status})`,
              response.status,
            );
          }
          throw new SerpProviderError(
            'serp_http_error',
            `Bright Data SERP request failed (HTTP ${response.status})`,
            response.status,
          );
        }

        const rawText = await response.text();
        let parsed: unknown;
        try {
          parsed = JSON.parse(rawText);
        } catch {
          throw new SerpProviderError(
            'serp_invalid_response',
            'Bright Data SERP returned non-JSON response',
            200,
          );
        }

        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new SerpProviderError(
            'serp_invalid_response',
            'Bright Data SERP returned non-object JSON response',
            200,
          );
        }

        return parsed as SerpParsedPayload;
      } catch (err) {
        if (err instanceof SerpProviderError) {
          throw err;
        }
        if (
          timedOut ||
          controller.signal.aborted ||
          (err instanceof Error && err.name === 'AbortError')
        ) {
          throw new SerpProviderError('serp_timeout', 'Bright Data SERP request timed out', null);
        }
        throw new SerpProviderError(
          'serp_network_error',
          'Bright Data SERP network request failed',
          null,
        );
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

function normalizeAsciiLower(input: string): string {
  return input
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

function tokenizeText(input: string): string[] {
  return normalizeAsciiLower(input)
    .replace(/['’]/g, '')
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function extractDistinctiveNameTokens(name: string | null | undefined): string[] {
  if (typeof name !== 'string' || !name.trim()) return [];
  const seen = new Set<string>();
  const tokens: string[] = [];
  for (const token of tokenizeText(name)) {
    if (LEGAL_SUFFIXES.has(token) || NAME_STOP_WORDS.has(token)) continue;
    if (!seen.has(token)) {
      seen.add(token);
      tokens.push(token);
    }
  }
  return tokens;
}

function normalizeExclusionKey(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) {
    return null;
  }
  const normalizedPath = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${normalizedPath}`;
}

function parseEligibleUrl(
  rawUrl: string | null | undefined,
  excludedKeys: ReadonlySet<string>,
): { url: string; parsed: URL } | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) {
    return null;
  }
  if (isSocialOrDirectoryHost(parsed.hostname)) {
    return null;
  }
  const exclusionKey = `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
  if (excludedKeys.has(exclusionKey)) {
    return null;
  }
  return { url: trimmed, parsed };
}

type PostcodeSignal = {
  compact: string;
  parts: readonly string[];
};

type StreetSignal = {
  numbers: readonly string[];
  streetToken: string;
};

type CorroborationSignals = {
  phoneLast7: string | null;
  postcodes: readonly PostcodeSignal[];
  streets: readonly StreetSignal[];
  localityTokens: readonly string[];
  localitySegments: readonly (readonly string[])[];
};

function extractPostcodes(address: string): {
  signals: PostcodeSignal[];
  postcodeTokens: Set<string>;
} {
  const normalized = normalizeAsciiLower(address);
  const signals: PostcodeSignal[] = [];
  const seen = new Set<string>();
  const postcodeTokens = new Set<string>();

  const addSignal = (parts: string[]): void => {
    const compact = parts.join('');
    if (seen.has(compact)) return;
    seen.add(compact);
    signals.push({ compact, parts });
    for (const part of parts) {
      postcodeTokens.add(part);
    }
  };

  // UK postcodes (e.g. YO1 8QP, SW1A 1AA)
  for (const match of normalized.matchAll(/\b([a-z]{1,2}\d[a-z\d]?)\s*(\d[a-z]{2})\b/g)) {
    addSignal([match[1], match[2]]);
  }

  // Canadian postcodes (e.g. M5V 3L9)
  for (const match of normalized.matchAll(/\b([a-z]\d[a-z])\s*(\d[a-z]\d)\b/g)) {
    addSignal([match[1], match[2]]);
  }

  // 5-digit numeric postcodes (US/EU), skipping a leading street number before a street name
  const segments = normalized.split(',');
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i].trim();
    for (const match of seg.matchAll(/\b(\d{5})(?:-\d{4})?\b/g)) {
      const idx = match.index ?? 0;
      const after = seg.slice(idx + match[0].length).trim();
      if (i === 0 && idx === 0 && /^[a-z]/.test(after)) {
        continue;
      }
      addSignal([match[1]]);
    }
  }

  return { signals, postcodeTokens };
}

function extractStreetSignals(address: string, postcodeTokens: ReadonlySet<string>): StreetSignal[] {
  const signals: StreetSignal[] = [];
  const segments = address
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  for (const segment of segments) {
    const tokens = tokenizeText(segment);
    if (tokens.length < 2) continue;

    // Collect leading street numbers (e.g. "42" or "6-8" -> ["6", "8"])
    const numbers: string[] = [];
    let idx = 0;
    while (idx < tokens.length && /^\d+[a-z]?$/.test(tokens[idx])) {
      const tok = tokens[idx];
      if (!postcodeTokens.has(tok) && !/^\d{5,}$/.test(tok)) {
        numbers.push(tok);
      }
      idx += 1;
    }
    if (numbers.length === 0) continue;

    let streetToken: string | null = null;
    for (let j = idx; j < tokens.length; j += 1) {
      const tok = tokens[j];
      if (!/^[a-z]{2,}$/.test(tok)) continue;
      if (postcodeTokens.has(tok) || NAME_STOP_WORDS.has(tok)) continue;
      if (STREET_TYPE_WORDS.has(tok) || COUNTRY_OR_FILLER_WORDS.has(tok)) continue;
      streetToken = tok;
      break;
    }

    if (streetToken) {
      signals.push({ numbers, streetToken });
    }
  }

  return signals;
}

function extractLocalitySignals(
  address: string,
  postcodeTokens: ReadonlySet<string>,
): { localityTokens: string[]; localitySegments: string[][] } {
  const segments = address
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (segments.length === 0) return { localityTokens: [], localitySegments: [] };

  const collectSegmentTokens = (segment: string): string[] => {
    const segmentTokens: string[] = [];
    const seenInSegment = new Set<string>();
    for (const tok of tokenizeText(segment)) {
      if (tok.length < 3 || !/^[a-z]+$/.test(tok)) continue;
      if (
        postcodeTokens.has(tok) ||
        NAME_STOP_WORDS.has(tok) ||
        STREET_TYPE_WORDS.has(tok) ||
        COUNTRY_OR_FILLER_WORDS.has(tok)
      ) {
        continue;
      }
      if (!seenInSegment.has(tok)) {
        seenInSegment.add(tok);
        segmentTokens.push(tok);
      }
    }
    return segmentTokens;
  };

  const localitySegments: string[][] = [];
  const localityTokens: string[] = [];
  const seenAll = new Set<string>();

  const addSegment = (segment: string): void => {
    const tokens = collectSegmentTokens(segment);
    if (tokens.length === 0) return;
    localitySegments.push(tokens);
    for (const tok of tokens) {
      if (!seenAll.has(tok)) {
        seenAll.add(tok);
        localityTokens.push(tok);
      }
    }
  };

  if (segments.length > 1) {
    for (let i = 1; i < segments.length; i += 1) {
      addSegment(segments[i]);
    }
  }

  // If no locality tokens found in later segments (e.g. "York, UK" or "York"),
  // check the first segment only if it does not begin with a street number.
  if (localitySegments.length === 0 && !/^\d/.test(segments[0])) {
    addSegment(segments[0]);
  }

  return { localityTokens, localitySegments };
}

function extractCorroborationSignals(place: SerpPlaceInput): CorroborationSignals {
  let phoneLast7: string | null = null;
  if (typeof place.phoneNumber === 'string') {
    const digits = place.phoneNumber.replace(/\D/g, '');
    if (digits.length >= 7) {
      phoneLast7 = digits.slice(-7);
    }
  }

  if (typeof place.address !== 'string' || !place.address.trim()) {
    return { phoneLast7, postcodes: [], streets: [], localityTokens: [], localitySegments: [] };
  }

  const { signals: postcodes, postcodeTokens } = extractPostcodes(place.address);
  const streets = extractStreetSignals(place.address, postcodeTokens);
  const { localityTokens, localitySegments } = extractLocalitySignals(
    place.address,
    postcodeTokens,
  );

  return { phoneLast7, postcodes, streets, localityTokens, localitySegments };
}

function matchesPhoneSignal(text: string, phoneLast7: string): boolean {
  for (const match of text.matchAll(/(?:\+?\d|\(\d)[\d\s().-]{5,}\d/g)) {
    const digits = match[0].replace(/\D/g, '');
    if (digits.length >= 7 && digits.includes(phoneLast7)) {
      return true;
    }
  }
  return false;
}

function matchesPostcodeSignal(
  normalizedText: string,
  textTokens: readonly string[],
  postcodes: readonly PostcodeSignal[],
): boolean {
  if (postcodes.length === 0) return false;
  const tokenSet = new Set(textTokens);
  for (const pc of postcodes) {
    if (pc.parts.length === 1) {
      if (tokenSet.has(pc.parts[0])) return true;
    } else if (pc.parts.length === 2) {
      if (tokenSet.has(pc.compact)) return true;
      for (let i = 0; i < textTokens.length - 1; i += 1) {
        if (textTokens[i] === pc.parts[0] && textTokens[i + 1] === pc.parts[1]) {
          return true;
        }
      }
      if (normalizedText.includes(`${pc.parts[0]} ${pc.parts[1]}`)) return true;
    }
  }
  return false;
}

function matchesStreetSignal(
  textTokenSet: ReadonlySet<string>,
  streets: readonly StreetSignal[],
): boolean {
  for (const street of streets) {
    if (
      textTokenSet.has(street.streetToken) &&
      street.numbers.some((num) => textTokenSet.has(num))
    ) {
      return true;
    }
  }
  return false;
}

function normalizeCandidateHost(parsed: URL): string {
  return parsed.hostname.toLowerCase().replace(/\.+$/, '').replace(/^www\./, '');
}

type CorroboratedCandidate = {
  url: string;
  parsed: URL;
  host: string;
  order: number;
};

function compareClusterCandidates(a: CorroboratedCandidate, b: CorroboratedCandidate): number {
  if (a.host.length !== b.host.length) {
    return a.host.length - b.host.length;
  }
  const aPathLen = a.parsed.pathname.replace(/\/+$/, '').length;
  const bPathLen = b.parsed.pathname.replace(/\/+$/, '').length;
  if (aPathLen !== bPathLen) {
    return aPathLen - bPathLen;
  }
  const aHasQuery = a.parsed.search.length > 0 ? 1 : 0;
  const bHasQuery = b.parsed.search.length > 0 ? 1 : 0;
  if (aHasQuery !== bHasQuery) {
    return aHasQuery - bHasQuery;
  }
  if (a.url.length !== b.url.length) {
    return a.url.length - b.url.length;
  }
  return a.order - b.order;
}

export function corroborateSerpResult(
  place: SerpPlaceInput,
  payload: SerpParsedPayload,
  options?: SerpCorroborateOptions,
): SerpCorroborationResult {
  const excludedKeys = new Set<string>();
  if (Array.isArray(options?.excludedUrls)) {
    for (const excluded of options.excludedUrls) {
      if (typeof excluded !== 'string') continue;
      const key = normalizeExclusionKey(excluded);
      if (key) excludedKeys.add(key);
    }
  }

  const placeCid = typeof place.cid === 'string' && place.cid.trim() ? place.cid.trim() : null;
  const snackPack = Array.isArray(payload?.snack_pack) ? payload.snack_pack : [];
  const organic = Array.isArray(payload?.organic) ? payload.organic : [];

  // Step 1: Exact snack_pack[].cid match (precedes general.original_empty guard)
  if (placeCid) {
    for (const item of snackPack) {
      if (!item || typeof item !== 'object') continue;
      const itemCid = typeof item.cid === 'string' && item.cid.trim() ? item.cid.trim() : null;
      if (itemCid === placeCid) {
        const eligible = parseEligibleUrl(item.site, excludedKeys);
        if (eligible) {
          return {
            outcome: 'candidate',
            url: eligible.url,
            matchReason: 'cid',
          };
        }
      }
    }
  }

  // Step 2: general.original_empty broadened-fallback guard
  if (payload?.general?.original_empty) {
    return {
      outcome: 'no_match',
      reason: 'original_empty',
    };
  }

  // Step 3: Strong business-name match + independent non-name corroboration
  const distinctiveNameTokens = extractDistinctiveNameTokens(place.name);
  if (distinctiveNameTokens.length === 0) {
    return {
      outcome: 'ambiguous',
      reason: 'insufficient_metadata',
    };
  }

  const signals = extractCorroborationSignals(place);
  const localitySet = new Set(signals.localityTokens);
  const nonLocalityNameTokens = distinctiveNameTokens.filter((tok) => !localitySet.has(tok));
  const allowLocality = nonLocalityNameTokens.length >= 2;

  const hasUsableSignal =
    signals.phoneLast7 !== null ||
    signals.postcodes.length > 0 ||
    signals.streets.length > 0 ||
    (allowLocality && signals.localitySegments.length > 0);

  if (!hasUsableSignal) {
    return {
      outcome: 'ambiguous',
      reason: 'insufficient_metadata',
    };
  }

  const candidates: CorroboratedCandidate[] = [];
  let order = 0;

  const evaluateCandidate = (rawUrl: string | null | undefined, textParts: Array<string | null | undefined>): void => {
    const eligible = parseEligibleUrl(rawUrl, excludedKeys);
    if (!eligible) return;

    const combinedText = textParts
      .filter((part): part is string => typeof part === 'string' && part.trim().length > 0)
      .join(' ');
    if (!combinedText) return;

    const textTokens = tokenizeText(combinedText);
    const textTokenSet = new Set(textTokens);

    for (const nameToken of distinctiveNameTokens) {
      if (!textTokenSet.has(nameToken)) {
        return;
      }
    }

    const normalizedText = normalizeAsciiLower(combinedText);
    const corroborated =
      (signals.phoneLast7 !== null && matchesPhoneSignal(combinedText, signals.phoneLast7)) ||
      matchesPostcodeSignal(normalizedText, textTokens, signals.postcodes) ||
      matchesStreetSignal(textTokenSet, signals.streets) ||
      (allowLocality &&
        signals.localitySegments.some((segmentTokens) =>
          segmentTokens.every((loc) => textTokenSet.has(loc)),
        ));

    if (!corroborated) return;

    candidates.push({
      url: eligible.url,
      parsed: eligible.parsed,
      host: normalizeCandidateHost(eligible.parsed),
      order: order++,
    });
  };

  for (const item of snackPack) {
    if (!item || typeof item !== 'object') continue;
    const itemCid = typeof item.cid === 'string' && item.cid.trim() ? item.cid.trim() : null;
    if (placeCid && itemCid && itemCid !== placeCid) {
      continue;
    }
    evaluateCandidate(item.site, [item.name, item.title, item.address, item.phone]);
  }

  for (const item of organic) {
    if (!item || typeof item !== 'object') continue;
    evaluateCandidate(item.link, [item.title, item.description, item.display_link]);
  }

  // Step 4: Same-domain collapse vs. multi-domain conflict abstention
  if (candidates.length === 0) {
    return {
      outcome: 'no_match',
      reason: 'no_corroborated_candidate',
    };
  }

  const sortedByHostLen = [...candidates].sort((a, b) =>
    a.host.length !== b.host.length ? a.host.length - b.host.length : a.order - b.order,
  );

  const clusters: Array<{ rootHost: string; items: CorroboratedCandidate[] }> = [];
  for (const candidate of sortedByHostLen) {
    const existing = clusters.find(
      (cluster) =>
        candidate.host === cluster.rootHost || candidate.host.endsWith(`.${cluster.rootHost}`),
    );
    if (existing) {
      existing.items.push(candidate);
    } else {
      clusters.push({ rootHost: candidate.host, items: [candidate] });
    }
  }

  if (clusters.length === 1) {
    const best = [...clusters[0].items].sort(compareClusterCandidates)[0];
    return {
      outcome: 'candidate',
      url: best.url,
      matchReason: 'name_and_corroboration',
    };
  }

  return {
    outcome: 'ambiguous',
    reason: 'conflicting_domains',
    candidateDomains: clusters.map((cluster) => cluster.rootHost).sort(),
  };
}
