import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { isAssignedIsoCountry } from './iso-country.js';
import {
  PolygonValidationError,
  validateGeoJsonPolygon,
  type GeoJsonMultiPolygon,
  type GeoJsonPolygon,
} from './polygon.js';

export type LocationCandidate = {
  label: string;
  country: string;
  latitude: number;
  longitude: number;
  boundingbox?: [number, number, number, number];
  boundary?: GeoJsonPolygon | GeoJsonMultiPolygon;
  boundaryError?: string;
};

export type ResolvedLocation = {
  text: string;
  label: string;
  country: string;
  latitude: number;
  longitude: number;
  attribution: string;
  boundingbox?: [number, number, number, number];
  boundary?: GeoJsonPolygon | GeoJsonMultiPolygon;
  boundaryError?: string;
};

export type ResolveStartLocationOptions = {
  text: string;
  country: string;
  resolver: LocationResolver;
  selectNumber?: number;
  interactive: boolean;
  select?: LocationSelection;
};

export type LocationResolver = (
  query: string,
  country: string,
) => Promise<{ candidates: LocationCandidate[]; attribution: string }>;

export type LocationSelection = (
  display: string,
  candidates: LocationCandidate[],
) => Promise<number | null>;

export class LocationSearchRefusal extends Error {
  constructor(readonly status: 403 | 429) {
    super(
      status === 429
        ? 'Location search HTTP 429: throttled'
        : 'Location search HTTP 403: denied',
    );
  }
}

export class LocationBoundaryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LocationBoundaryError';
  }
}

const MAX_RESPONSE_BYTES = 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MIN_INTERVAL_MS = 1000;
const DEFAULT_POLYGON_THRESHOLD = 0.001;
const OSM_ATTRIBUTION = '© OpenStreetMap contributors';

function resolveBoundaryOptions(config: {
  includeBoundary?: boolean;
  polygonThreshold?: number;
}): { includeBoundary: boolean; polygonThreshold: number } {
  const includeBoundary = config.includeBoundary ?? true;
  if (!includeBoundary && config.polygonThreshold !== undefined) {
    throw new Error('polygonThreshold cannot be set when includeBoundary is false');
  }
  const polygonThreshold = config.polygonThreshold ?? DEFAULT_POLYGON_THRESHOLD;
  if (
    typeof polygonThreshold !== 'number' ||
    !Number.isFinite(polygonThreshold) ||
    polygonThreshold <= 0 ||
    polygonThreshold > 1
  ) {
    throw new Error('Invalid polygonThreshold: expected a finite number in (0, 1]');
  }
  return { includeBoundary, polygonThreshold };
}

function parseBoundingBox(raw: unknown): [number, number, number, number] | undefined {
  if (!Array.isArray(raw) || raw.length !== 4) return undefined;
  const parsed: number[] = [];
  for (const item of raw) {
    let n: number;
    if (typeof item === 'number') {
      n = item;
    } else if (typeof item === 'string' && item.trim().length > 0) {
      n = Number(item);
    } else {
      return undefined;
    }
    if (!Number.isFinite(n)) return undefined;
    parsed.push(n);
  }
  const [south, north, west, east] = parsed as [number, number, number, number];
  if (south <= -90 || north >= 90 || south >= north) return undefined;
  if (west <= -180 || east >= 180 || west >= east) return undefined;
  return [south, north, west, east];
}

function parseNominatimBoundary(
  raw: unknown,
): { boundary?: GeoJsonPolygon | GeoJsonMultiPolygon; boundaryError?: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const geoType = (raw as Record<string, unknown>).type;
  if (geoType !== 'Polygon' && geoType !== 'MultiPolygon') return {};
  try {
    return { boundary: validateGeoJsonPolygon(raw) };
  } catch (error) {
    const reason =
      error instanceof PolygonValidationError ? error.message : 'Invalid polygon geometry';
    return {
      boundaryError: `Candidate boundary rejected: ${reason}. Retry with a larger --polygon-threshold (e.g. 0.005) or specify an explicit --bbox.`,
    };
  }
}

function formatSelectionDisplay(
  country: string,
  attribution: string,
  candidates: LocationCandidate[],
): string {
  const compactCandidates = candidates.map((c) => ({
    label: c.label,
    country: c.country,
    latitude: c.latitude,
    longitude: c.longitude,
    ...(c.boundingbox !== undefined ? { boundingbox: c.boundingbox } : {}),
    ...(c.boundary !== undefined ? { hasBoundary: true } : {}),
    ...(c.boundaryError !== undefined ? { boundaryError: c.boundaryError } : {}),
  }));
  return JSON.stringify({ country, attribution, candidates: compactCandidates }, null, 2);
}

function toResolvedLocation(
  text: string,
  country: string,
  attribution: string,
  chosen: LocationCandidate,
): ResolvedLocation {
  return {
    text,
    label: chosen.label,
    country,
    latitude: chosen.latitude,
    longitude: chosen.longitude,
    attribution,
    ...(chosen.boundingbox !== undefined ? { boundingbox: chosen.boundingbox } : {}),
    ...(chosen.boundary !== undefined ? { boundary: chosen.boundary } : {}),
    ...(chosen.boundaryError !== undefined ? { boundaryError: chosen.boundaryError } : {}),
  };
}

function parseEndpoint(endpoint: string): URL {
  const url = new URL(endpoint);
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error('Invalid Search endpoint');
  }
  return url;
}

function validateResult(
  value: unknown,
  country: string,
): { candidates: LocationCandidate[]; attribution: string } {
  if (!value || typeof value !== 'object') throw new Error('Invalid resolver result');
  const result = value as Record<string, unknown>;
  if (
    !Array.isArray(result.candidates) ||
    typeof result.attribution !== 'string' ||
    !result.attribution.trim()
  ) {
    throw new Error('Invalid resolver result');
  }
  const candidates = result.candidates.map((item: unknown): LocationCandidate => {
    if (!item || typeof item !== 'object') {
      throw new Error('Invalid candidate or country mismatch');
    }
    const c = item as Record<string, unknown>;
    if (
      typeof c.label !== 'string' ||
      !c.label.trim() ||
      c.country !== country ||
      typeof c.latitude !== 'number' ||
      !Number.isFinite(c.latitude) ||
      Math.abs(c.latitude) > 90 ||
      typeof c.longitude !== 'number' ||
      !Number.isFinite(c.longitude) ||
      Math.abs(c.longitude) > 180
    ) {
      throw new Error('Invalid candidate or country mismatch');
    }
    const boundingbox = parseBoundingBox(c.boundingbox);
    const boundary = c.boundary !== undefined ? validateGeoJsonPolygon(c.boundary) : undefined;
    let boundaryError: string | undefined;
    if (c.boundaryError !== undefined) {
      if (typeof c.boundaryError !== 'string' || !c.boundaryError.trim()) {
        throw new Error('Invalid candidate or country mismatch');
      }
      boundaryError = c.boundaryError;
    }
    return {
      label: c.label,
      country,
      latitude: c.latitude,
      longitude: c.longitude,
      ...(boundingbox !== undefined ? { boundingbox } : {}),
      ...(boundary !== undefined ? { boundary } : {}),
      ...(boundaryError !== undefined ? { boundaryError } : {}),
    };
  });
  return { candidates, attribution: result.attribution };
}

export async function lookupLocation(
  query: string,
  country: string,
  resolver: LocationResolver,
): Promise<{ country: string; attribution: string; candidates: LocationCandidate[] }> {
  if (!isAssignedIsoCountry(country)) {
    throw new Error('Explicit assigned ISO two-letter uppercase country required');
  }
  if (!query.trim()) throw new Error('Location text required');
  let raw: Awaited<ReturnType<LocationResolver>>;
  try {
    raw = await resolver(query, country);
  } catch (error) {
    if (error instanceof LocationSearchRefusal && (error.status === 403 || error.status === 429)) {
      throw new Error(
        error.status === 429
          ? 'Location search HTTP 429: throttled'
          : 'Location search HTTP 403: denied',
      );
    }
    if (error instanceof LocationBoundaryError) {
      throw error;
    }
    throw new Error('Location resolver failed');
  }
  const { attribution, candidates } = validateResult(raw, country);
  if (!candidates.length) throw new Error('No candidates found');
  return { country, attribution, candidates };
}

export async function resolveLocation(
  query: string,
  country: string,
  resolver: LocationResolver,
  select: LocationSelection,
): Promise<{ country: string; latitude: number; longitude: number }> {
  const { attribution, candidates } = await lookupLocation(query, country, resolver);
  const display = formatSelectionDisplay(country, attribution, candidates);
  const selected = await select(display, candidates);
  if (selected === null) throw new Error('Location selection cancelled');
  if (!Number.isInteger(selected) || selected < 0 || selected >= candidates.length) {
    throw new Error('Invalid candidate selection');
  }
  const candidate = candidates[selected]!;
  return { country, latitude: candidate.latitude, longitude: candidate.longitude };
}

export async function resolveStartLocation(
  options: ResolveStartLocationOptions,
): Promise<ResolvedLocation> {
  if (
    options.selectNumber !== undefined &&
    (!Number.isSafeInteger(options.selectNumber) || options.selectNumber < 1)
  ) {
    throw new Error('Invalid --location-select: expected a positive integer candidate number');
  }
  const { country, attribution, candidates } = await lookupLocation(
    options.text,
    options.country,
    options.resolver,
  );
  const normalizedText = options.text.trim();
  if (options.selectNumber !== undefined) {
    const chosen = candidates[options.selectNumber - 1];
    if (!chosen) {
      throw new Error(
        `--location-select ${options.selectNumber} exceeds the ${candidates.length} candidates returned`,
      );
    }
    return toResolvedLocation(normalizedText, country, attribution, chosen);
  }
  if (candidates.length === 1) {
    const chosen = candidates[0]!;
    return toResolvedLocation(normalizedText, country, attribution, chosen);
  }
  if (!options.interactive) {
    const lines = candidates
      .map((c, index) => `${index + 1}. ${c.label} | ${c.country} | ${c.latitude}, ${c.longitude}`)
      .join('\n');
    throw new Error(
      `Multiple location candidates (${candidates.length}) matched for ${JSON.stringify(normalizedText)} (${country}); ambiguous location requires --location-select N (1-${candidates.length}).\nAttribution: ${attribution}\n${lines}`,
    );
  }
  const select = options.select ?? selectLocationOnTerminal;
  const display = formatSelectionDisplay(country, attribution, candidates);
  const selected = await select(display, candidates);
  if (selected === null) throw new Error('Location selection cancelled');
  if (!Number.isInteger(selected) || selected < 0 || selected >= candidates.length) {
    throw new Error('Invalid candidate selection');
  }
  const chosen = candidates[selected]!;
  return toResolvedLocation(normalizedText, country, attribution, chosen);
}

const terminalHelper = String.raw`
import json, os, sys, termios
try:
    if not os.isatty(0) or not os.isatty(1): sys.exit(1)
    print(sys.argv[1])
    rows = json.loads(sys.argv[2])
    for index, row in enumerate(rows, 1): print(str(index) + '. ' + row)
    termios.tcflush(0, termios.TCIFLUSH)
    print('Select candidate number, or cancel: ', end='', flush=True)
    choice = sys.stdin.buffer.readline(128).strip()
    if not choice.isdigit(): sys.exit(1)
    number = int(choice)
    if number < 1 or number > len(rows): sys.exit(1)
    print('Selected candidate: ' + rows[number - 1])
    termios.tcflush(0, termios.TCIFLUSH)
    print('Confirm this candidate? Only yes confirms: ', end='', flush=True)
    answer = sys.stdin.buffer.readline(128)
    if answer not in (b'yes\n', b'yes\r\n'): sys.exit(1)
    sys.stderr.write(choice.decode('ascii'))
except (OSError, ValueError): sys.exit(1)
`;

export const selectLocationOnTerminal: LocationSelection = async (display, candidates) => {
  if (
    !process.stdin.isTTY ||
    !process.stdout.isTTY ||
    process.stdin.readableLength !== 0 ||
    process.stdin.readableFlowing === true
  ) {
    return null;
  }
  return await new Promise(resolve => {
    const rows = candidates.map(
      c => `${JSON.stringify(c.label).slice(1, -1)} | ${c.country} | ${c.latitude}, ${c.longitude}`,
    );
    const child = spawn('/usr/bin/python3', ['-I', '-c', terminalHelper, display, JSON.stringify(rows)], {
      // Do not inherit operator credentials (BRIGHT_DATA_API_KEY) into the helper.
      env: {},
      stdio: ['inherit', 'inherit', 'pipe'],
    });
    let choice = '';
    child.stderr.on('data', chunk => {
      choice += String(chunk);
    });
    child.once('error', () => resolve(null));
    child.once('close', (code, signal) =>
      resolve(code === 0 && signal === null && /^\d+$/.test(choice) ? Number(choice) - 1 : null),
    );
  });
};

async function readBoundedText(response: Response, includeBoundary: boolean): Promise<string> {
  const makeOversizeError = (): Error =>
    includeBoundary
      ? new LocationBoundaryError(
          'Location search response too large (> 1 MiB) with boundary geometry; retry with a larger --polygon-threshold (e.g. 0.005) or --no-boundary',
        )
      : new Error('Search response too large');

  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > MAX_RESPONSE_BYTES) {
      throw makeOversizeError();
    }
    return text;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_RESPONSE_BYTES) {
        await reader.cancel().catch(() => {});
        throw makeOversizeError();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function createNominatimResolver(config: {
  endpoint: string;
  identification: string;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  includeBoundary?: boolean;
  polygonThreshold?: number;
}): LocationResolver {
  const endpoint = parseEndpoint(config.endpoint);
  if (!config.identification.trim()) throw new Error('Identification required');
  const { includeBoundary, polygonThreshold } = resolveBoundaryOptions(config);
  const fetchImpl = config.fetchFn ?? fetch;
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  return async (query, country) => {
    if (!query.trim() || !isAssignedIsoCountry(country)) {
      throw new Error('Explicit query and country required');
    }
    const url = new URL(endpoint);
    url.searchParams.set('q', query.trim());
    url.searchParams.set('countrycodes', country.toLowerCase());
    url.searchParams.set('format', 'jsonv2');
    url.searchParams.set('addressdetails', '1');
    if (includeBoundary) {
      url.searchParams.set('polygon_geojson', '1');
      url.searchParams.set('polygon_threshold', String(polygonThreshold));
    }

    const response = await fetchImpl(url.toString(), {
      method: 'GET',
      headers: { 'User-Agent': config.identification },
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      if (response.status === 403 || response.status === 429) {
        throw new LocationSearchRefusal(response.status);
      }
      throw new Error('Search request failed');
    }

    const body: unknown = JSON.parse(await readBoundedText(response, includeBoundary));
    if (!Array.isArray(body)) throw new Error('Invalid Search response');

    const candidates: LocationCandidate[] = body.map((value: unknown) => {
      if (!value || typeof value !== 'object') throw new Error('Invalid Search candidate');
      const item = value as Record<string, unknown>;
      const address = item.address;
      const code =
        address && typeof address === 'object'
          ? (address as Record<string, unknown>).country_code
          : undefined;
      if (
        typeof item.display_name !== 'string' ||
        !item.display_name.trim() ||
        typeof code !== 'string' ||
        !/^[a-z]{2}$/i.test(code) ||
        code.toUpperCase() !== country ||
        typeof item.lat !== 'string' ||
        !item.lat.trim() ||
        typeof item.lon !== 'string' ||
        !item.lon.trim()
      ) {
        throw new Error('Invalid Search candidate');
      }
      const latitude = Number(item.lat);
      const longitude = Number(item.lon);
      if (
        !Number.isFinite(latitude) ||
        Math.abs(latitude) > 90 ||
        !Number.isFinite(longitude) ||
        Math.abs(longitude) > 180
      ) {
        throw new Error('Invalid Search candidate');
      }
      const boundingbox = parseBoundingBox(item.boundingbox);
      const { boundary, boundaryError } = includeBoundary
        ? parseNominatimBoundary(item.geojson)
        : {};
      return {
        label: item.display_name,
        country: code.toUpperCase(),
        latitude,
        longitude,
        ...(boundingbox !== undefined ? { boundingbox } : {}),
        ...(boundary !== undefined ? { boundary } : {}),
        ...(boundaryError !== undefined ? { boundaryError } : {}),
      };
    });

    return { candidates, attribution: OSM_ATTRIBUTION };
  };
}

async function writeAtomicJson(directory: string, targetPath: string, value: unknown): Promise<void> {
  const temporary = join(directory, `.${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
    await rename(temporary, targetPath);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function readLastRequestTimestamp(path: string): Promise<number> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path, 'utf8'));
    if (
      parsed &&
      typeof parsed === 'object' &&
      'timestamp' in parsed &&
      typeof (parsed as { timestamp: unknown }).timestamp === 'number' &&
      Number.isFinite((parsed as { timestamp: number }).timestamp)
    ) {
      return (parsed as { timestamp: number }).timestamp;
    }
    return 0;
  } catch {
    return 0;
  }
}

export function createLocationResolver(config: {
  directory: string;
  endpoint: string;
  identification: string;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  minIntervalMs?: number;
  includeBoundary?: boolean;
  polygonThreshold?: number;
}): LocationResolver {
  const endpoint = parseEndpoint(config.endpoint);
  const { includeBoundary, polygonThreshold } = resolveBoundaryOptions(config);
  const nominatim = createNominatimResolver(config);
  const minIntervalMs = config.minIntervalMs ?? DEFAULT_MIN_INTERVAL_MS;
  const timingPath = join(config.directory, 'last-request.json');
  const inFlight = new Map<string, Promise<{ candidates: LocationCandidate[]; attribution: string }>>();
  let outboundChain: Promise<void> = Promise.resolve();

  const serializeOutbound = <T>(operation: () => Promise<T>): Promise<T> => {
    const run = outboundChain.then(operation, operation);
    outboundChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  return async (query, country) => {
    if (!query.trim() || !isAssignedIsoCountry(country)) {
      throw new Error('Explicit query and country required');
    }
    const normalizedQuery = query.trim();
    const keyPayload = includeBoundary
      ? [endpoint.href, normalizedQuery, country, 'boundary', polygonThreshold]
      : [endpoint.href, normalizedQuery, country];
    const key = createHash('sha256')
      .update(JSON.stringify(keyPayload))
      .digest('hex');
    const cachePath = join(config.directory, `${key}.json`);

    try {
      const cached = await readFile(cachePath, 'utf8');
      return validateResult(JSON.parse(cached) as unknown, country);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }

    const existing = inFlight.get(key);
    if (existing) return await existing;

    const task = serializeOutbound(async () => {
      await mkdir(config.directory, { recursive: true, mode: 0o700 });
      try {
        const cached = await readFile(cachePath, 'utf8');
        return validateResult(JSON.parse(cached) as unknown, country);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }

      if (minIntervalMs > 0) {
        const last = await readLastRequestTimestamp(timingPath);
        const elapsed = Date.now() - last;
        if (elapsed >= 0 && elapsed < minIntervalMs) {
          await sleep(minIntervalMs - elapsed);
        }
      }

      await writeAtomicJson(config.directory, timingPath, { timestamp: Date.now() });
      let result: { candidates: LocationCandidate[]; attribution: string };
      try {
        result = validateResult(await nominatim(normalizedQuery, country), country);
      } finally {
        await writeAtomicJson(config.directory, timingPath, { timestamp: Date.now() }).catch(() => {});
      }
      await writeAtomicJson(config.directory, cachePath, result);
      return result;
    });

    inFlight.set(key, task);
    try {
      return await task;
    } finally {
      inFlight.delete(key);
    }
  };
}
