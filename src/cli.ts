#!/usr/bin/env node
import { fileURLToPath } from 'node:url';
import {
  createLocationResolver,
  lookupLocation,
  resolveLocation,
  resolveStartLocation,
  selectLocationOnTerminal,
  type LocationCandidate,
  type LocationResolver,
  type LocationSelection,
  type ResolvedLocation,
} from './location.js';
import { isAssignedIsoCountry } from './iso-country.js';
import { closeSync, openSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs';
import {
  MAX_POLYGON_FILE_BYTES,
  PolygonValidationError,
  parseGeoJsonPolygon,
  type GeoJsonMultiPolygon,
  type GeoJsonPolygon,
} from './polygon.js';
import { previewProviderInvocation, previewProviderResume } from './provider-preview.js';
import { terminalPrompt } from './terminal-prompt.js';
import { MAPS_DATASET } from './bright-data-mapping.js';
import { DurableState, validateProviderBinding, type ProviderBinding } from './durable-state.js';
import { createTraversal } from './traversal.js';
import { createBrightDataHttpCandidate } from './bright-data-http-candidate.js';
import { MAX_TIMER_MILLISECONDS, runSyntheticBrightData } from './durable-bright-data-submission.js';
import {
  enrichCheckpoint,
  previewEnrich,
  type EnrichCheckpointOptions,
  type EnrichCheckpointResult,
  type PreviewEnrichOptions,
} from './enrichment.js';
import { harvestCheckpoint } from './harvest.js';
import {
  createBrightDataSerpClient,
  validateSerpZone,
  type BrightDataSerpClientOptions,
  type SerpSearchClient,
} from './serp-search.js';
import { cancelCheckpoint, exportResults, projectOperatorStatus, resume, start, status, validateOperatorConfig, type ExportFormat, type FormattedExport, type OperatorResumeOptions, type OperatorStartOptions } from './operator.js';
import type { McpServerHandle, McpServerOptions } from './mcp.js';

const CLI_VERSION: string = (() => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version?: unknown };
  return typeof pkg.version === 'string' && pkg.version.length > 0 ? pkg.version : '0.0.0';
})();

const CLI_USAGE = `maps-reactive-crawler ${CLI_VERSION}

Usage:
  maps-reactive-crawler <command> [options]
  maps-reactive-crawler --help | -h
  maps-reactive-crawler --version | -v

Commands:
  location   Resolve a place name to coordinates and optional polygon boundary
  start      Start a bounded Google Maps spatial crawl (fixture or --provider bright-data)
  resume     Resume an existing SQLite checkpoint with explicit limits
  status     Inspect a local SQLite checkpoint
  cancel     Cancel an open checkpoint
  export     Export results as json, jsonl, or csv
  enrich     Verify websites locally (--verify-http) or via SERP (--web-search)
  harvest    Fetch and extract signals from verified websites locally
  mcp        Run the local stdio MCP server

Safety & Environment:
  --preview              Read-only estimate for paid provider operations (no spend)
  --confirm              Non-interactive approval for paid provider operations
  BRIGHT_DATA_API_KEY    Required only for live --provider bright-data or --web-search runs
`;

// The documented synchronous scrape acknowledgement can take one minute.
// Allow a 15-second buffer; the handoff still enforces remaining active time.
export const PROVIDER_REQUEST_MILLISECONDS = 75000;

const PROVIDER_NEXT_STEPS: Record<string, string> = {
  exhausted: 'Crawl exhausted; export results locally with export or inspect with status.',
  'submission-limit': 'Submission limit reached; export results locally with export, or resume with a higher --submissions limit after preview and approval.',
  'active-or-observation-limit': 'Active-time or observation limit reached; inspect locally with status, or resume with a higher --active-ms limit after preview and approval.',
  'retry-after-pending': 'Provider Retry-After delay is still pending; wait for the delay to elapse and resume after preview and approval, or pass --wait.',
  'observation-pending': 'Remote snapshot is still processing; resume after preview and approval to continue polling, or pass --wait.',
  'wait-slice-reached': 'Wait slice reached before starting the next cell; resume after preview and approval to continue remaining cells.',
  gap: 'Unresolved gap recorded; inspect locally with status or export before any manual action. No automatic resend is safe.',
  unavailable: 'Checkpoint is paused, cancelled, active, or pending recovery; inspect locally with status before proceeding.',
  'invalid-retry-after': 'Provider returned an unsupported Retry-After header; inspect locally with status. No automatic resend is safe.',
  'unsupported-recovery': 'Checkpoint requires manual recovery; inspect locally with status or export. No automatic resend is safe.',
  'unsupported-submission-state': 'Checkpoint has an unsupported submission state; inspect locally with status or export. No automatic resend is safe.',
};
const WAITED_PROVIDER_NEXT_STEPS: Record<string, string> = {
  'retry-after-pending': 'Provider Retry-After delay is still pending; wait for the delay to elapse and resume after preview and approval.',
  'observation-pending': 'Remote snapshot is still processing; resume after preview and approval to continue polling.',
};
const DEFAULT_PROVIDER_NEXT_STEP = 'Inspect checkpoint locally with status or export before proceeding. No automatic resend is safe.';

export function providerNextStep(reason: string, options?: { waited?: boolean }): string {
  if (options?.waited && Object.hasOwn(WAITED_PROVIDER_NEXT_STEPS, reason)) {
    return WAITED_PROVIDER_NEXT_STEPS[reason]!;
  }
  return Object.hasOwn(PROVIDER_NEXT_STEPS, reason) ? PROVIDER_NEXT_STEPS[reason]! : DEFAULT_PROVIDER_NEXT_STEP;
}

const PROVIDER_REQUIREMENTS = 'Bright Data runs use the direct API (MCP is optional) and require --preview (read-only) or --confirm (non-interactive), or fresh interactive terminal confirmation. No checkpoint was changed or provider called.';
const EVIDENCE_REMOVED = 'The --evidence option was removed. Use --preview to inspect the computed estimate (read-only) and --confirm to run without a terminal after the operator approves.';

export type CliIo = { stdout: (text: string) => void; stderr: (text: string) => void };
export type CliLibrary = {
  start: (options: OperatorStartOptions) => Promise<unknown>;
  resume: (options: OperatorResumeOptions) => Promise<unknown>;
  cancelCheckpoint: (options: { checkpoint: string }) => unknown;
  status: (options: { checkpoint: string }) => unknown;
  exportResults: (options: { checkpoint: string; format?: ExportFormat; insideOnly?: boolean; dedupe?: boolean }) => unknown;
  previewEnrich?: (options: PreviewEnrichOptions) => unknown;
  enrichCheckpoint?: (options: EnrichCheckpointOptions) => Promise<EnrichCheckpointResult>;
  harvestCheckpoint?: typeof harvestCheckpoint;
  createSerpClient?: (options: BrightDataSerpClientOptions) => SerpSearchClient;
  createMcpServer?: (options?: McpServerOptions) => McpServerHandle;
  terminalPrompt?: (preview: string) => Promise<boolean>;
};

type StartLocationInput = {
  text: string;
  country?: string;
  selectNumber?: number;
  fixture?: string;
  endpoint?: string;
  cache?: string;
  userAgent?: string;
  includeBoundary: boolean;
  polygonThreshold?: number;
};

type ParsedCommand =
  | { command: 'start'; options: Omit<OperatorStartOptions, 'onPreflight'>; locationInput?: StartLocationInput; autoBoundary?: boolean }
  | { command: 'resume'; options: OperatorResumeOptions }
  | { command: 'cancel'; checkpoint: string }
  | { command: 'status'; checkpoint: string }
  | { command: 'export'; checkpoint: string; format?: ExportFormat; insideOnly?: boolean; dedupe?: boolean }
  | {
      command: 'enrich';
      checkpoint: string;
      verifyHttp: boolean;
      webSearch: boolean;
      serpZone?: string;
      preview?: boolean;
      confirm?: boolean;
      insideOnly?: boolean;
      maxPlaces?: number;
      activeMs?: number;
    }
  | {
      command: 'harvest';
      checkpoint: string;
      insideOnly?: boolean;
      maxPlaces?: number;
      activeMs?: number;
      maxPagesPerSite?: number;
      force?: boolean;
    };

const startOptions = new Set([
  'checkpoint', 'fixture', 'provider', 'lat', 'lon', 'spacing-m', 'radius-m', 'bbox', 'polygon-file', 'polygon-json', 'cells', 'submissions', 'active-ms',
  'location', 'location-select', 'location-fixture', 'location-endpoint', 'location-cache', 'location-user-agent', 'country', 'polygon-threshold',
]);
const resumeOptions = new Set(['checkpoint', 'fixture', 'provider', 'cells', 'submissions', 'active-ms']);
const auxiliaryLocationOptions = ['location-select', 'location-fixture', 'location-endpoint', 'location-cache', 'location-user-agent'] as const;

function parseLocationSelect(raw: string, flag = '--location-select'): number {
  const parsed = /^[1-9]\d*$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(parsed)) {
    throw new Error(`Invalid ${flag}: expected a positive integer candidate number`);
  }
  return parsed;
}

function parsePolygonThreshold(raw: string): number {
  const threshold = strictNumber(raw, 'polygon-threshold');
  if (threshold <= 0 || threshold > 1) {
    throw new Error('Invalid --polygon-threshold: expected a finite number in (0, 1]');
  }
  return threshold;
}

function readPolygonFile(filePath: string): GeoJsonPolygon | GeoJsonMultiPolygon {
  if (!filePath.trim()) {
    throw new Error('Invalid --polygon-file: file path required');
  }
  let stat;
  try {
    stat = statSync(filePath);
  } catch (error) {
    throw new Error(`Failed to read --polygon-file: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!stat.isFile()) {
    throw new Error('Failed to read --polygon-file: path is not a regular file');
  }
  if (stat.size > MAX_POLYGON_FILE_BYTES) {
    throw new PolygonValidationError(`Polygon file exceeds maximum size (${MAX_POLYGON_FILE_BYTES} bytes)`);
  }
  let fd: number | undefined;
  let text: string;
  try {
    fd = openSync(filePath, 'r');
    const chunks: Buffer[] = [];
    const buf = Buffer.allocUnsafe(Math.min(Math.max(stat.size, 4096), MAX_POLYGON_FILE_BYTES + 1));
    let total = 0;
    for (;;) {
      const remaining = MAX_POLYGON_FILE_BYTES + 1 - total;
      const bytesRead = readSync(fd, buf, 0, Math.min(buf.length, remaining), null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > MAX_POLYGON_FILE_BYTES) {
        throw new PolygonValidationError(`Polygon file exceeds maximum size (${MAX_POLYGON_FILE_BYTES} bytes)`);
      }
      chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
    }
    text = Buffer.concat(chunks, total).toString('utf8');
  } catch (error) {
    if (error instanceof PolygonValidationError) throw error;
    throw new Error(`Failed to read --polygon-file: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new PolygonValidationError(`Invalid JSON in --polygon-file: ${error instanceof Error ? error.message : String(error)}`);
  }
  return parseGeoJsonPolygon(parsed);
}

function parsePolygonJsonFlag(raw: string): GeoJsonPolygon | GeoJsonMultiPolygon {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new PolygonValidationError(`Invalid JSON in --polygon-json: ${error instanceof Error ? error.message : String(error)}`);
  }
  return parseGeoJsonPolygon(parsed);
}

function stripCandidateBoundaries(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const record = raw as Record<string, unknown>;
  if (!Array.isArray(record.candidates)) return raw;
  return {
    ...record,
    candidates: record.candidates.map(item => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
      const copy = { ...(item as Record<string, unknown>) };
      delete copy.boundary;
      delete copy.boundaryError;
      return copy;
    }),
  };
}

function compactResolvedLocation(loc: ResolvedLocation): ResolvedLocation {
  return {
    text: loc.text,
    label: loc.label,
    country: loc.country,
    latitude: loc.latitude,
    longitude: loc.longitude,
    attribution: loc.attribution,
  };
}

function resolveAutoBoundaryArea(
  resolvedLocation: ResolvedLocation,
): { type: 'polygon'; polygon: GeoJsonPolygon | GeoJsonMultiPolygon } {
  if (resolvedLocation.boundaryError !== undefined) {
    throw new Error(resolvedLocation.boundaryError);
  }
  if (resolvedLocation.boundary === undefined) {
    if (resolvedLocation.boundingbox !== undefined) {
      const bboxStr = resolvedLocation.boundingbox.join(',');
      throw new Error(
        `Resolved location "${resolvedLocation.label}" (${resolvedLocation.latitude}, ${resolvedLocation.longitude}) has no polygon boundary (boundingbox: ${bboxStr}). Specify an explicit --bbox ${bboxStr}, --radius-m, --polygon-file, or --polygon-json.`,
      );
    }
    throw new Error(
      `Resolved location "${resolvedLocation.label}" (${resolvedLocation.latitude}, ${resolvedLocation.longitude}) has no polygon boundary. Specify an explicit --radius-m, --bbox, --polygon-file, or --polygon-json.`,
    );
  }
  return { type: 'polygon', polygon: resolvedLocation.boundary };
}

function compactAreaForInteractivePrompt(area: OperatorStartOptions['geometry']['area']): unknown {
  if (area.type === 'polygon') {
    return {
      type: 'polygon',
      geometryType: area.polygon.type,
      omittedFromInteractivePrompt: true,
    };
  }
  return area;
}

function preLocationCheckGeometry(
  spacing: number,
  area: OperatorStartOptions['geometry']['area'] | undefined,
): OperatorStartOptions['geometry'] {
  if (area === undefined || area.type === 'polygon') {
    return { seed: { latitude: 0, longitude: 0 }, spacing, area: { type: 'radius', radius: 1 } };
  }
  return { seed: placeholderSeedForArea(area), spacing, area };
}

function placeholderSeedForArea(area: OperatorStartOptions['geometry']['area']): { latitude: number; longitude: number } {
  if (area.type === 'bbox') {
    return { latitude: (area.south + area.north) / 2, longitude: (area.west + area.east) / 2 };
  }
  return { latitude: 0, longitude: 0 };
}

function buildStartLocationResolver(
  loc: StartLocationInput,
  injected?: { resolver: LocationResolver; select: LocationSelection },
): { resolver: LocationResolver; select: LocationSelection } {
  const liveConfigured = loc.endpoint !== undefined || loc.cache !== undefined || loc.userAgent !== undefined;
  if (loc.fixture !== undefined && liveConfigured) {
    throw new Error('Location fixture and live configuration are exclusive');
  }
  if (loc.fixture !== undefined && !loc.fixture.trim()) {
    throw new Error('Invalid --location-fixture');
  }
  if (liveConfigured && (!loc.endpoint?.trim() || !loc.cache?.trim() || !loc.userAgent?.trim())) {
    throw new Error('Complete live location configuration required: --location-endpoint, --location-cache and --location-user-agent');
  }
  if (injected) {
    if (!loc.includeBoundary) {
      return {
        resolver: async (query, country) => stripCandidateBoundaries(await injected.resolver(query, country)) as { candidates: LocationCandidate[]; attribution: string },
        select: injected.select,
      };
    }
    return injected;
  }
  if (liveConfigured) {
    return {
      resolver: createLocationResolver({
        endpoint: loc.endpoint!,
        directory: loc.cache!,
        identification: loc.userAgent!,
        includeBoundary: loc.includeBoundary,
        ...(loc.polygonThreshold !== undefined ? { polygonThreshold: loc.polygonThreshold } : {}),
      }),
      select: selectLocationOnTerminal,
    };
  }
  if (loc.fixture !== undefined) {
    const path = loc.fixture;
    return {
      resolver: async () => {
        const raw = JSON.parse(readFileSync(path, 'utf8'));
        return (loc.includeBoundary ? raw : stripCandidateBoundaries(raw)) as { candidates: LocationCandidate[]; attribution: string };
      },
      select: selectLocationOnTerminal,
    };
  }
  throw new Error('Location resolver unavailable; specify --location-fixture or live --location-endpoint, --location-cache and --location-user-agent');
}

function strictNumber(value: string, flag: string): number {
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value)) throw new Error(`Invalid number for --${flag}`);
  const number = Number(value);
  if (!Number.isFinite(number)) throw new Error(`Invalid number for --${flag}`);
  return number;
}

function parseArgs(args: string[], options: { providerMode?: boolean } = {}): ParsedCommand {
  const [command, ...tokens] = args;
  if (command !== 'start' && command !== 'resume' && command !== 'cancel' && command !== 'status' && command !== 'export' && command !== 'enrich' && command !== 'harvest') throw new Error('Expected command: location, start, resume, cancel, status, export, enrich, harvest, or mcp');
  const allowed = command === 'start'
    ? startOptions
    : command === 'resume'
      ? resumeOptions
      : command === 'export'
        ? new Set(['checkpoint', 'format'])
        : command === 'enrich'
          ? new Set(['checkpoint', 'max-places', 'active-ms', 'serp-zone'])
          : command === 'harvest'
            ? new Set(['checkpoint', 'max-places', 'active-ms', 'max-pages-per-site'])
            : new Set(['checkpoint']);
  const commandBooleans = command === 'start'
    ? new Set(['no-boundary'])
    : command === 'export'
      ? new Set(['inside-only', 'dedupe'])
      : command === 'enrich'
        ? new Set(['verify-http', 'web-search', 'preview', 'confirm', 'inside-only'])
        : command === 'harvest'
          ? new Set(['inside-only', 'force'])
          : new Set<string>();
  const values = new Map<string, string>();
  const booleans = new Set<string>();
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]!;
    if (!token.startsWith('--') || token.length === 2) throw new Error(`Unexpected argument: ${token}`);
    const name = token.slice(2);
    if (commandBooleans.has(name)) {
      if (booleans.has(name)) throw new Error(`Duplicate option: ${token}`);
      const next = tokens[index + 1];
      if (next !== undefined && !next.startsWith('--')) throw new Error(`Boolean option ${token} does not take a value: ${next}`);
      booleans.add(name);
      continue;
    }
    if (!allowed.has(name)) throw new Error(`Unknown option: ${token}`);
    if (values.has(name)) throw new Error(`Duplicate option: ${token}`);
    const value = tokens[++index];
    if (value === undefined || value.startsWith('--')) throw new Error(`Missing value for ${token}`);
    values.set(name, value);
  }
  if (values.has('provider')) {
    if (values.get('provider') !== 'bright-data') throw new Error('Unsupported provider');
    throw new Error(PROVIDER_REQUIREMENTS);
  }
  const required = (name: string): string => {
    const value = values.get(name);
    if (value === undefined || value.length === 0) throw new Error(`Missing required option --${name}`);
    return value;
  };
  const optionalNumber = (name: string): number | undefined => values.has(name) ? strictNumber(values.get(name)!, name) : undefined;
  const requiredNumber = (name: string): number => strictNumber(required(name), name);
  const checkpoint = required('checkpoint');
  if (command === 'harvest') {
    let maxPlaces: number | undefined;
    if (values.has('max-places')) {
      const raw = values.get('max-places')!;
      const parsedMax = /^[1-9]\d*$/.test(raw) ? Number(raw) : NaN;
      if (!Number.isSafeInteger(parsedMax)) throw new Error('Invalid --max-places: expected a positive integer');
      maxPlaces = parsedMax;
    }
    let activeMs: number | undefined;
    if (values.has('active-ms')) {
      const parsedActive = strictNumber(values.get('active-ms')!, 'active-ms');
      if (parsedActive <= 0) throw new Error('Invalid --active-ms: expected a positive number');
      activeMs = parsedActive;
    }
    let maxPagesPerSite: number | undefined;
    if (values.has('max-pages-per-site')) {
      const raw = values.get('max-pages-per-site')!;
      const parsedPages = /^[1-9]\d*$/.test(raw) ? Number(raw) : NaN;
      if (!Number.isSafeInteger(parsedPages) || parsedPages < 1 || parsedPages > 10) {
        throw new Error('Invalid --max-pages-per-site: expected an integer between 1 and 10');
      }
      maxPagesPerSite = parsedPages;
    }
    return {
      command,
      checkpoint,
      ...(booleans.has('inside-only') ? { insideOnly: true } : {}),
      ...(maxPlaces !== undefined ? { maxPlaces } : {}),
      ...(activeMs !== undefined ? { activeMs } : {}),
      ...(maxPagesPerSite !== undefined ? { maxPagesPerSite } : {}),
      ...(booleans.has('force') ? { force: true } : {}),
    };
  }
  if (command === 'enrich') {
    const verifyHttp = booleans.has('verify-http');
    const webSearch = booleans.has('web-search');
    const preview = booleans.has('preview');
    const confirm = booleans.has('confirm');
    if (!verifyHttp && !webSearch) {
      throw new Error('Missing required stage flag: --verify-http or --web-search');
    }
    if (preview && confirm) {
      throw new Error('--preview and --confirm are mutually exclusive');
    }
    if (values.has('serp-zone') && !webSearch) {
      throw new Error('Option --serp-zone requires --web-search');
    }
    if (confirm && !webSearch) {
      throw new Error('Option --confirm is not supported for local --verify-http enrichment');
    }
    const serpZone = values.has('serp-zone') ? validateSerpZone(values.get('serp-zone')!) : undefined;
    let maxPlaces: number | undefined;
    if (values.has('max-places')) {
      const raw = values.get('max-places')!;
      const parsedMax = /^[1-9]\d*$/.test(raw) ? Number(raw) : NaN;
      if (!Number.isSafeInteger(parsedMax)) throw new Error('Invalid --max-places: expected a positive integer');
      maxPlaces = parsedMax;
    }
    let activeMs: number | undefined;
    if (values.has('active-ms')) {
      const parsedActive = strictNumber(values.get('active-ms')!, 'active-ms');
      if (parsedActive <= 0) throw new Error('Invalid --active-ms: expected a positive number');
      activeMs = parsedActive;
    }
    return {
      command,
      checkpoint,
      verifyHttp,
      webSearch,
      ...(serpZone !== undefined ? { serpZone } : {}),
      ...(preview ? { preview: true } : {}),
      ...(confirm ? { confirm: true } : {}),
      ...(booleans.has('inside-only') ? { insideOnly: true } : {}),
      ...(maxPlaces !== undefined ? { maxPlaces } : {}),
      ...(activeMs !== undefined ? { activeMs } : {}),
    };
  }
  if (command === 'export') {
    const format = values.get('format');
    if (format !== undefined && format !== 'json' && format !== 'jsonl' && format !== 'csv') throw new Error('Unsupported export format');
    return {
      command,
      checkpoint,
      ...(format ? { format } : {}),
      ...(booleans.has('inside-only') ? { insideOnly: true } : {}),
      ...(booleans.has('dedupe') ? { dedupe: true } : {}),
    };
  }
  if (command === 'cancel' || command === 'status') return { command, checkpoint };
  const fixture = required('fixture');
  if (command === 'resume') {
    const limits: NonNullable<OperatorResumeOptions['limits']> = {};
    const cells = optionalNumber('cells');
    const submissions = optionalNumber('submissions');
    const activeTime = optionalNumber('active-ms');
    if (cells !== undefined) limits.cells = cells;
    if (submissions !== undefined) limits.submissions = submissions;
    if (activeTime !== undefined) limits.activeTime = activeTime;
    return { command, options: { checkpoint, fixture, ...(Object.keys(limits).length ? { limits } : {}) } };
  }
  const hasLocation = values.has('location');
  if (!hasLocation) {
    if (values.has('country')) throw new Error('Unknown option: --country');
    if (booleans.has('no-boundary')) throw new Error('Option --no-boundary requires --location');
    if (values.has('polygon-threshold')) throw new Error('Option --polygon-threshold requires --location');
    for (const flag of auxiliaryLocationOptions) {
      if (values.has(flag)) throw new Error(`Option --${flag} requires --location`);
    }
  } else {
    if (values.has('lat') || values.has('lon')) throw new Error('--location cannot be combined with --lat or --lon');
  }
  const hasRadius = values.has('radius-m');
  const hasBbox = values.has('bbox');
  const hasPolygonFile = values.has('polygon-file');
  const hasPolygonJson = values.has('polygon-json');
  const areaFlagCount = Number(hasRadius) + Number(hasBbox) + Number(hasPolygonFile) + Number(hasPolygonJson);
  if (areaFlagCount > 1) throw new Error('Specify at most one of --radius-m, --bbox, --polygon-file, or --polygon-json');
  if (!hasLocation && areaFlagCount === 0) throw new Error('Specify exactly one of --radius-m, --bbox, --polygon-file, or --polygon-json');
  const noBoundary = booleans.has('no-boundary');
  const hasPolygonThreshold = values.has('polygon-threshold');
  if (noBoundary && hasPolygonThreshold) {
    throw new Error('Option --polygon-threshold cannot be combined with --no-boundary');
  }
  if (hasLocation && areaFlagCount === 1 && hasPolygonThreshold) {
    throw new Error('Option --polygon-threshold cannot be used with an explicit area flag (--radius-m, --bbox, --polygon-file, or --polygon-json)');
  }
  if (hasLocation && areaFlagCount === 0 && noBoundary) {
    throw new Error('Option --location with --no-boundary requires an explicit area flag (--radius-m, --bbox, --polygon-file, or --polygon-json)');
  }
  const polygonThreshold = hasPolygonThreshold ? parsePolygonThreshold(values.get('polygon-threshold')!) : undefined;
  let area: OperatorStartOptions['geometry']['area'];
  const autoBoundary = hasLocation && areaFlagCount === 0;
  if (hasRadius) {
    area = { type: 'radius', radius: requiredNumber('radius-m') };
  } else if (hasBbox) {
    const parts = required('bbox').split(',');
    if (parts.length !== 4) throw new Error('Invalid --bbox; expected SOUTH,NORTH,WEST,EAST');
    const [south, north, west, east] = parts.map((part, index) => strictNumber(part, `bbox[${index}]`));
    area = { type: 'bbox', south: south!, north: north!, west: west!, east: east! };
  } else if (hasPolygonFile) {
    area = { type: 'polygon', polygon: readPolygonFile(required('polygon-file')) };
  } else if (hasPolygonJson) {
    area = { type: 'polygon', polygon: parsePolygonJsonFlag(required('polygon-json')) };
  } else {
    area = { type: 'radius', radius: 1 };
  }
  const limits = { cells: requiredNumber('cells'), submissions: requiredNumber('submissions'), activeTime: requiredNumber('active-ms') };
  const spacing = requiredNumber('spacing-m');
  if (!hasLocation) {
    return {
      command,
      options: {
        checkpoint, fixture,
        geometry: { seed: { latitude: requiredNumber('lat'), longitude: requiredNumber('lon') }, spacing, area },
        limits,
      },
    };
  }
  const locationText = values.get('location')!;
  if (!locationText.trim()) throw new Error('Location text required');
  const selectNumber = values.has('location-select') ? parseLocationSelect(values.get('location-select')!) : undefined;
  let country: string | undefined;
  if (!options.providerMode) {
    country = required('country');
    if (!isAssignedIsoCountry(country)) throw new Error('Explicit assigned ISO two-letter uppercase country required');
  }
  const locationInput: StartLocationInput = {
    text: locationText,
    ...(country !== undefined ? { country } : {}),
    ...(selectNumber !== undefined ? { selectNumber } : {}),
    ...(values.has('location-fixture') ? { fixture: values.get('location-fixture')! } : {}),
    ...(values.has('location-endpoint') ? { endpoint: values.get('location-endpoint')! } : {}),
    ...(values.has('location-cache') ? { cache: values.get('location-cache')! } : {}),
    ...(values.has('location-user-agent') ? { userAgent: values.get('location-user-agent')! } : {}),
    includeBoundary: autoBoundary,
    ...(polygonThreshold !== undefined ? { polygonThreshold } : {}),
  };
  return {
    command,
    options: {
      checkpoint, fixture,
      geometry: { seed: placeholderSeedForArea(area), spacing, area },
      limits,
    },
    locationInput,
    ...(autoBoundary ? { autoBoundary: true } : {}),
  };
}

async function providerPreview(args: string[], library: CliLibrary, io: CliIo, injectedLocation?: { resolver: LocationResolver; select: LocationSelection }): Promise<number> {
  const [command, ...tokens] = args;
  if (command !== 'start' && command !== 'resume') throw new Error('Unsupported provider command');
  const extra = new Map<string, string>();
  const booleans = new Set<string>();
  const ordinary: string[] = [command];
  const providerValueFlags = ['--provider', '--account', '--dataset', '--keyword', '--country', '--zoom', '--limit-per-input', '--poll-interval-ms', '--max-wait-ms'];
  for (let i = 0; i < tokens.length;) {
    const flag = tokens[i]!;
    if (flag === '--evidence') throw new Error(EVIDENCE_REMOVED);
    if (flag === '--preview' || flag === '--confirm' || flag === '--wait') {
      if (booleans.has(flag)) throw new Error(`Duplicate option: ${flag}`);
      if (tokens[i + 1] !== undefined && !tokens[i + 1]!.startsWith('--')) throw new Error(`Boolean option ${flag} does not take a value: ${tokens[i + 1]}`);
      booleans.add(flag); i += 1; continue;
    }
    if (flag === '--no-boundary') {
      if (tokens[i + 1] !== undefined && !tokens[i + 1]!.startsWith('--')) throw new Error(`Boolean option ${flag} does not take a value: ${tokens[i + 1]}`);
      ordinary.push(flag); i += 1; continue;
    }
    const value = tokens[i + 1];
    if (!flag.startsWith('--') || value === undefined || value.startsWith('--')) throw new Error(`Invalid option ${flag}`);
    if (providerValueFlags.includes(flag)) {
      if (extra.has(flag)) throw new Error(`Duplicate option: ${flag}`);
      extra.set(flag, value);
    } else {
      if (flag === '--fixture') throw new Error('Fixture cannot be combined with provider');
      ordinary.push(flag, value);
    }
    i += 2;
  }
  if (booleans.has('--preview') && booleans.has('--confirm')) throw new Error('--preview and --confirm are mutually exclusive');
  if (extra.get('--provider') !== 'bright-data') throw new Error('Unsupported provider');
  const required = (name: string): string => { const value = extra.get(name); if (!value) throw new Error(`Missing required option ${name}. ${PROVIDER_REQUIREMENTS}`); return value; };
  const account = required('--account'); const dataset = required('--dataset');
  if (dataset !== MAPS_DATASET) throw new Error('Unsupported Maps dataset');
  ordinary.push('--fixture', 'unused');
  const parsed = parseArgs(ordinary, { providerMode: true });
  if (parsed.command !== 'start' && parsed.command !== 'resume') throw new Error('Unsupported provider command');
  let pollIntervalMs: number | undefined;
  if (extra.has('--poll-interval-ms')) {
    if (!booleans.has('--wait')) throw new Error('--poll-interval-ms requires --wait');
    const raw = extra.get('--poll-interval-ms')!;
    const parsedPoll = /^[1-9]\d*$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isSafeInteger(parsedPoll) || parsedPoll > MAX_TIMER_MILLISECONDS) {
      throw new Error(`Invalid --poll-interval-ms: expected integer between 1 and ${MAX_TIMER_MILLISECONDS}`);
    }
    pollIntervalMs = parsedPoll;
  }
  let maxWaitMs: number | undefined;
  if (extra.has('--max-wait-ms')) {
    if (!booleans.has('--wait')) throw new Error('--max-wait-ms requires --wait');
    const raw = extra.get('--max-wait-ms')!;
    const parsedMaxWait = /^[1-9]\d*$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isSafeInteger(parsedMaxWait) || parsedMaxWait > MAX_TIMER_MILLISECONDS) {
      throw new Error(`Invalid --max-wait-ms: expected integer between 1 and ${MAX_TIMER_MILLISECONDS}`);
    }
    maxWaitMs = parsedMaxWait;
  }
  let geometry; let limits; let keyword: string; let country: string; let zoom: number; let limitPerInput: number; let resumeDetails;
  if (parsed.command === 'start') {
    geometry = parsed.options.geometry; limits = parsed.options.limits;
    keyword = required('--keyword'); country = required('--country'); zoom = strictNumber(required('--zoom'), 'zoom'); limitPerInput = strictNumber(required('--limit-per-input'), 'limit-per-input');
  } else {
    if (['--keyword', '--country', '--zoom', '--limit-per-input'].some(flag => extra.has(flag))) throw new Error('Resume query and request settings are bound to checkpoint');
    resumeDetails = previewProviderResume(parsed.options.checkpoint, parsed.options.limits);
    geometry = resumeDetails.geometry; limits = resumeDetails.limits;
    ({ keyword, country, zoom, limitPerInput } = resumeDetails.binding);
  }
  const previewGeometry = parsed.command === 'start' && parsed.locationInput
    ? preLocationCheckGeometry(geometry.spacing, parsed.autoBoundary ? undefined : geometry.area)
    : geometry;
  let preview = previewProviderInvocation({ invocation: { operation: command, query: { keyword, country }, geometry: previewGeometry, limits, account, dataset, zoom, limitPerInput }, submissionsUsed: resumeDetails?.submissionsUsed ?? 0, inFlightObservations: resumeDetails?.inFlightObservations ?? 0, wait: booleans.has('--wait'), ...(pollIntervalMs !== undefined ? { pollIntervalMs } : {}), ...(maxWaitMs !== undefined ? { maxWaitMs } : {}) });
  if (preview.kind === 'blocked') throw new Error(preview.reason);
  const interactiveTty = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const canPrompt = library.terminalPrompt !== undefined || interactiveTty;
  if (!booleans.has('--preview') && !booleans.has('--confirm') && !canPrompt) {
    throw new Error('Confirmation requires fresh affirmative terminal input; declined or unavailable. Use --preview to inspect and --confirm to run without a terminal. No checkpoint changed or provider called.');
  }
  let resolvedLocation: ResolvedLocation | undefined;
  if (parsed.command === 'start' && parsed.locationInput) {
    const locationDeps = buildStartLocationResolver(parsed.locationInput, injectedLocation);
    resolvedLocation = await resolveStartLocation({
      text: parsed.locationInput.text,
      country,
      resolver: locationDeps.resolver,
      ...(parsed.locationInput.selectNumber !== undefined ? { selectNumber: parsed.locationInput.selectNumber } : {}),
      interactive: interactiveTty && !booleans.has('--preview') && !booleans.has('--confirm'),
      select: locationDeps.select,
    });
    const resolvedArea = parsed.autoBoundary ? resolveAutoBoundaryArea(resolvedLocation) : geometry.area;
    geometry = { seed: { latitude: resolvedLocation.latitude, longitude: resolvedLocation.longitude }, spacing: geometry.spacing, area: resolvedArea };
    preview = previewProviderInvocation({ invocation: { operation: command, query: { keyword, country }, geometry, limits, account, dataset, zoom, limitPerInput }, submissionsUsed: 0, inFlightObservations: 0, wait: booleans.has('--wait'), ...(pollIntervalMs !== undefined ? { pollIntervalMs } : {}), ...(maxWaitMs !== undefined ? { maxWaitMs } : {}), resolvedLocation: compactResolvedLocation(resolvedLocation) });
    if (preview.kind === 'blocked') throw new Error(preview.reason);
  }
  const binding: ProviderBinding = resumeDetails ? resumeDetails.binding : validateProviderBinding({ version: 2, mode: 'bright-data', keyword, country, zoom, limitPerInput });
  const fullPayload = { ...preview, ...(resumeDetails ? { resume: resumeDetails, ...(resumeDetails.gaps.some(g => g.status !== 'resolved' && g.status !== 'skipped') ? { gapWarning: 'Gaps are keyed by cell and cause, not attempt; ambiguous recovery remains blocked.' } : {}) } : {}) };
  if (booleans.has('--preview')) { io.stdout(`${JSON.stringify(fullPayload, null, 2)}\n`); return 0; }
  if (!booleans.has('--confirm')) {
    const compactPayload = {
      ...fullPayload,
      invocation: {
        ...fullPayload.invocation,
        geometry: {
          ...fullPayload.invocation.geometry,
          area: compactAreaForInteractivePrompt(fullPayload.invocation.geometry.area),
        },
      },
      ...(fullPayload.resume
        ? {
            resume: {
              ...fullPayload.resume,
              geometry: {
                ...fullPayload.resume.geometry,
                area: compactAreaForInteractivePrompt(fullPayload.resume.geometry.area),
              },
            },
          }
        : {}),
    };
    const promptFn = library.terminalPrompt ?? terminalPrompt;
    if (!await promptFn(JSON.stringify(compactPayload, null, 2))) {
      throw new Error('Confirmation requires fresh affirmative terminal input; declined or unavailable. Use --preview to inspect and --confirm to run without a terminal. No checkpoint changed or provider called.');
    }
  }
  const key = process.env.BRIGHT_DATA_API_KEY;
  if (!key) throw new Error('Missing BRIGHT_DATA_API_KEY');
  let state: DurableState | undefined;
  try {
    if (parsed.command === 'start') {
      DurableState.createBound(parsed.options.checkpoint, binding, createTraversal(geometry, limits));
      state = DurableState.openBound(parsed.options.checkpoint, binding);
    } else {
      state = DurableState.openProviderGuarded(parsed.options.checkpoint, binding, parsed.options.limits ?? {}, resumeDetails!.fingerprint);
      if (parsed.options.limits && Object.keys(parsed.options.limits).length) state.writeTraversal({ ...state.readTraversal(), limits });
    }
    const now = Date.now();
    const deadline = now + Math.max(0, limits.activeTime - state.readTraversal().activeTime);
    const transport = createBrightDataHttpCandidate(key, PROVIDER_REQUEST_MILLISECONDS);
    const outcome = await runSyntheticBrightData(state, transport, {
      requestMilliseconds: PROVIDER_REQUEST_MILLISECONDS,
      activeUntil: deadline,
      observationDeadline: deadline,
      maxObservations: 20,
      credential: key,
      ...(booleans.has('--wait') ? {
        wait: {
          ...(pollIntervalMs !== undefined ? { pollIntervalMs } : {}),
          ...(maxWaitMs !== undefined ? { maxWaitMs } : {}),
        },
      } : {}),
    });
    state.releaseOwner();
    io.stdout(`${JSON.stringify({ version: 1, command, status: projectOperatorStatus(state.readTraversalSnapshot(), undefined, state.readPlaceEnrichment(), state.readPlaceHarvest()), reason: outcome.reason, nextStep: providerNextStep(outcome.reason, { waited: booleans.has('--wait') }) })}\n`);
    return 0;
  } catch {
    throw new Error('Provider execution failed; inspect checkpoint locally with status or export. No automatic resend is safe.');
  } finally { state?.close(); }
}

function isFormattedExport(value: unknown): value is FormattedExport {
  return typeof value === 'object' && value !== null
    && typeof (value as { content?: unknown }).content === 'string'
    && 'summary' in value && (value as { summary?: unknown }).summary !== undefined;
}

export async function runCli(args: string[], library: CliLibrary, io: CliIo, location?: { resolver: LocationResolver; select: LocationSelection }): Promise<number> {
  try {
    if (args[0] === 'mcp') {
      if (args.length > 1) {
        throw new Error('mcp does not accept additional arguments');
      }
      const createMcpServer = library.createMcpServer ?? (await import('./mcp.js')).createMcpServer;
      await createMcpServer({ input: process.stdin, output: process.stdout }).done;
      return 0;
    }
    if (args[0] === '--version' || args[0] === '-v') {
      if (args.length > 1) {
        throw new Error('--version does not accept additional arguments');
      }
      io.stdout(`${CLI_VERSION}\n`);
      return 0;
    }
    if (args[0] === '--help' || args[0] === '-h') {
      if (args.length > 1) {
        throw new Error('--help does not accept additional arguments');
      }
      io.stdout(CLI_USAGE);
      return 0;
    }
    if (args[0] === 'location') {
      const injected = location !== undefined;
      const values = new Map<string, string>();
      let json = false;
      let noBoundary = false;
      for (let i = 1; i < args.length;) {
        const flag = args[i]!;
        if (flag === '--json') {
          if (json) throw new Error('Invalid location option');
          json = true; i += 1; continue;
        }
        if (flag === '--no-boundary') {
          if (noBoundary) throw new Error('Duplicate option: --no-boundary');
          const next = args[i + 1];
          if (next !== undefined && !next.startsWith('--')) throw new Error(`Boolean option --no-boundary does not take a value: ${next}`);
          noBoundary = true; i += 1; continue;
        }
        const value = args[i + 1];
        if (!['--text', '--country', '--fixture', '--endpoint', '--cache', '--user-agent', '--select', '--polygon-threshold'].includes(flag) || !value || value.startsWith('--') || values.has(flag)) throw new Error('Invalid location option');
        values.set(flag, value); i += 2;
      }
      if (noBoundary && values.has('--polygon-threshold')) {
        throw new Error('Option --polygon-threshold cannot be combined with --no-boundary');
      }
      const polygonThreshold = values.has('--polygon-threshold')
        ? parsePolygonThreshold(values.get('--polygon-threshold')!)
        : undefined;
      let selectNumber: number | undefined;
      if (values.has('--select')) {
        const raw = values.get('--select')!;
        selectNumber = /^[1-9]\d*$/.test(raw) ? Number(raw) : NaN;
        if (!Number.isSafeInteger(selectNumber)) throw new Error('Invalid --select: expected a positive integer candidate number');
      }
      if (!values.get('--country')) throw new Error('Missing required option --country');
      if (!values.get('--text')) throw new Error('Missing required option --text');
      const liveFlags = ['--endpoint', '--cache', '--user-agent'];
      const liveConfigured = liveFlags.some(flag => values.has(flag));
      if (values.has('--fixture') && liveConfigured) throw new Error('Fixture and live configuration are exclusive');
      if (liveConfigured && liveFlags.some(flag => !values.get(flag)?.trim())) throw new Error('Complete live configuration required: --endpoint, --cache and --user-agent');
      if (location && noBoundary) {
        const orig = location;
        location = {
          resolver: async (query, country) => stripCandidateBoundaries(await orig.resolver(query, country)) as { candidates: LocationCandidate[]; attribution: string },
          select: orig.select,
        };
      }
      if (!location && liveConfigured) {
        location = {
          resolver: createLocationResolver({
            endpoint: values.get('--endpoint')!,
            directory: values.get('--cache')!,
            identification: values.get('--user-agent')!,
            includeBoundary: !noBoundary,
            ...(polygonThreshold !== undefined ? { polygonThreshold } : {}),
          }),
          select: selectLocationOnTerminal,
        };
      }
      if (!location && values.has('--fixture')) {
        const path = values.get('--fixture')!;
        location = {
          resolver: async () => {
            const raw = JSON.parse(readFileSync(path, 'utf8'));
            return (noBoundary ? stripCandidateBoundaries(raw) : raw) as { candidates: LocationCandidate[]; attribution: string };
          },
          select: selectLocationOnTerminal,
        };
      }
      if (!location) throw new Error('Location resolver unavailable; specify a synthetic --fixture');
      const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
      if (selectNumber === undefined && !json && (injected || interactive)) {
        const result = await resolveLocation(values.get('--text')!, values.get('--country')!, location.resolver, location.select);
        io.stdout(`${JSON.stringify(result)}\n`);
        return 0;
      }
      const { country, attribution, candidates } = await lookupLocation(values.get('--text')!, values.get('--country')!, location.resolver);
      if (selectNumber === undefined) {
        io.stdout(`${JSON.stringify({
          country,
          attribution,
          candidates: candidates.map((c, i) => ({
            index: i + 1,
            label: c.label,
            country: c.country,
            latitude: c.latitude,
            longitude: c.longitude,
            ...(c.boundingbox !== undefined ? { boundingbox: c.boundingbox } : {}),
            ...(c.boundary !== undefined ? { boundary: c.boundary } : {}),
            ...(c.boundaryError !== undefined ? { boundaryError: c.boundaryError } : {}),
          })),
        })}\n`);
        return 0;
      }
      const chosen = candidates[selectNumber - 1];
      if (!chosen) throw new Error(`--select ${selectNumber} exceeds the ${candidates.length} candidates returned`);
      io.stdout(`${JSON.stringify({
        country,
        latitude: chosen.latitude,
        longitude: chosen.longitude,
        label: chosen.label,
        attribution,
        ...(chosen.boundingbox !== undefined ? { boundingbox: chosen.boundingbox } : {}),
        ...(chosen.boundary !== undefined ? { boundary: chosen.boundary } : {}),
        ...(chosen.boundaryError !== undefined ? { boundaryError: chosen.boundaryError } : {}),
      })}\n`);
      return 0;
    }
    if (args.includes('--provider')) return await providerPreview(args, library, io, location);
    const parsed = parseArgs(args);
    let result: unknown;
    if (parsed.command === 'start') {
      let options = parsed.options;
      let resolvedLocation: ResolvedLocation | undefined;
      if (parsed.locationInput) {
        const precheckGeometry = preLocationCheckGeometry(options.geometry.spacing, parsed.autoBoundary ? undefined : options.geometry.area);
        validateOperatorConfig({ geometry: precheckGeometry, limits: options.limits });
        const locationDeps = buildStartLocationResolver(parsed.locationInput, location);
        resolvedLocation = await resolveStartLocation({
          text: parsed.locationInput.text,
          country: parsed.locationInput.country!,
          resolver: locationDeps.resolver,
          ...(parsed.locationInput.selectNumber !== undefined ? { selectNumber: parsed.locationInput.selectNumber } : {}),
          interactive: false,
        });
        const area = parsed.autoBoundary ? resolveAutoBoundaryArea(resolvedLocation) : options.geometry.area;
        const geometry = { seed: { latitude: resolvedLocation.latitude, longitude: resolvedLocation.longitude }, spacing: options.geometry.spacing, area };
        validateOperatorConfig({ geometry, limits: options.limits });
        options = { ...options, geometry };
      }
      result = await library.start({ ...options, onPreflight: configuration => {
        io.stderr(`${JSON.stringify({ version: 1, type: 'preflight', geometry: configuration.geometry, limits: configuration.limits, ...(resolvedLocation ? { resolvedLocation: compactResolvedLocation(resolvedLocation) } : {}) })}\n`);
      } });
    } else if (parsed.command === 'resume') result = await library.resume(parsed.options);
    else if (parsed.command === 'cancel') result = library.cancelCheckpoint({ checkpoint: parsed.checkpoint });
    else if (parsed.command === 'status') result = library.status({ checkpoint: parsed.checkpoint });
    else if (parsed.command === 'harvest') {
      const harvested = await (library.harvestCheckpoint ?? harvestCheckpoint)({
        checkpoint: parsed.checkpoint,
        ...(parsed.insideOnly ? { insideOnly: true } : {}),
        ...(parsed.maxPlaces !== undefined ? { maxPlaces: parsed.maxPlaces } : {}),
        ...(parsed.activeMs !== undefined ? { activeMs: parsed.activeMs } : {}),
        ...(parsed.maxPagesPerSite !== undefined ? { maxPagesPerSite: parsed.maxPagesPerSite } : {}),
        ...(parsed.force ? { force: true } : {}),
      });
      result = {
        version: 1,
        command: 'harvest',
        summary: harvested.summary,
        status: harvested.status,
      };
    } else if (parsed.command === 'enrich') {
      if (!parsed.webSearch) {
        const enrichOptions = {
          checkpoint: parsed.checkpoint,
          verifyHttp: true as const,
          ...(parsed.insideOnly ? { insideOnly: true } : {}),
          ...(parsed.maxPlaces !== undefined ? { maxPlaces: parsed.maxPlaces } : {}),
          ...(parsed.activeMs !== undefined ? { activeMs: parsed.activeMs } : {}),
        };
        if (parsed.preview) {
          result = (library.previewEnrich ?? previewEnrich)(enrichOptions);
        } else {
          const enriched = await (library.enrichCheckpoint ?? enrichCheckpoint)(enrichOptions);
          result = {
            version: 1,
            command: 'enrich',
            summary: enriched.summary,
            status: enriched.status,
          };
        }
      } else {
        const previewOptions: PreviewEnrichOptions = {
          checkpoint: parsed.checkpoint,
          ...(parsed.verifyHttp ? { verifyHttp: true } : {}),
          webSearch: true,
          ...(parsed.serpZone !== undefined ? { serpZone: parsed.serpZone } : {}),
          ...(parsed.insideOnly ? { insideOnly: true } : {}),
          ...(parsed.maxPlaces !== undefined ? { maxPlaces: parsed.maxPlaces } : {}),
          ...(parsed.activeMs !== undefined ? { activeMs: parsed.activeMs } : {}),
        };
        const preview = (library.previewEnrich ?? previewEnrich)(previewOptions);
        if (parsed.preview) {
          result = preview;
        } else {
          if (!parsed.confirm) {
            const display = JSON.stringify(preview, null, 2);
            const confirmError = 'Confirmation requires fresh affirmative terminal input; declined or unavailable. Use --preview to inspect and --confirm to run without a terminal. No checkpoint changed or provider called.';
            if (library.terminalPrompt !== undefined) {
              if (!await library.terminalPrompt(display)) {
                throw new Error(confirmError);
              }
            } else {
              const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
              if (!interactive || !await terminalPrompt(display)) {
                throw new Error(confirmError);
              }
            }
          }
          const rawApiKey = process.env.BRIGHT_DATA_API_KEY;
          const apiKey = typeof rawApiKey === 'string' ? rawApiKey.trim() : '';
          if (!apiKey) throw new Error('Missing BRIGHT_DATA_API_KEY');
          const rawZone = parsed.serpZone ?? process.env.BRIGHT_DATA_SERP_ZONE;
          if (typeof rawZone !== 'string' || rawZone.trim().length === 0) {
            throw new Error('Missing Bright Data SERP zone: pass --serp-zone or set BRIGHT_DATA_SERP_ZONE');
          }
          const zone = validateSerpZone(rawZone);
          const serpClient = (library.createSerpClient ?? createBrightDataSerpClient)({ apiKey, zone });
          const enriched = await (library.enrichCheckpoint ?? enrichCheckpoint)({
            checkpoint: parsed.checkpoint,
            ...(parsed.verifyHttp ? { verifyHttp: true } : {}),
            webSearch: true,
            serpZone: zone,
            serpClient,
            ...(parsed.insideOnly ? { insideOnly: true } : {}),
            ...(parsed.maxPlaces !== undefined ? { maxPlaces: parsed.maxPlaces } : {}),
            ...(parsed.activeMs !== undefined ? { activeMs: parsed.activeMs } : {}),
          });
          const payload = {
            version: 1,
            command: 'enrich',
            summary: enriched.summary,
            status: enriched.status,
          };
          if (enriched.summary.stoppedByLimit === 'provider_error') {
            io.stdout(`${JSON.stringify(payload)}\n`);
            const err = enriched.summary.providerError;
            const rawDetail = err
              ? `${err.code}${err.httpStatus !== null ? ` (HTTP ${err.httpStatus})` : ''}: ${err.message}`
              : 'provider_error';
            const safeDetail = rawDetail.split(apiKey).join('[REDACTED]');
            io.stderr(`Enrichment stopped due to SERP provider error (${safeDetail}). Partial progress was saved.\n`);
            return 1;
          }
          result = payload;
        }
      }
    } else {
      result = library.exportResults({
        checkpoint: parsed.checkpoint,
        ...(parsed.format ? { format: parsed.format } : {}),
        ...(parsed.insideOnly ? { insideOnly: true } : {}),
        ...(parsed.dedupe ? { dedupe: true } : {}),
      });
      if (parsed.format === 'jsonl' || parsed.format === 'csv') {
        if (!isFormattedExport(result)) throw new Error('Invalid formatted export result');
        io.stdout(result.content);
        io.stderr(`${JSON.stringify(result.summary)}\n`);
        return 0;
      }
    }
    io.stdout(`${JSON.stringify(result)}\n`);
    return 0;
  } catch (error) {
    io.stderr(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) {
  void runCli(process.argv.slice(2), { start, resume, cancelCheckpoint, status, exportResults, previewEnrich, enrichCheckpoint, harvestCheckpoint }, {
    stdout: text => process.stdout.write(text),
    stderr: text => process.stderr.write(text),
  }).then(code => { process.exitCode = code; });
}
