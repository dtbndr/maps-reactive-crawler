import { MAPS_DATASET } from './bright-data-mapping.js';
import { runCli as defaultRunCli, type CliIo, type CliLibrary } from './cli.js';
import { DEFAULT_WAIT_POLL_INTERVAL_MS, MAX_TIMER_MILLISECONDS } from './durable-bright-data-submission.js';
import {
  enrichCheckpoint,
  listWebsiteCandidates as defaultListWebsiteCandidates,
  previewEnrich,
  recordWebsiteEvidence as defaultRecordWebsiteEvidence,
  type ListWebsiteCandidatesOptions,
  type RecordWebsiteEvidenceOptions,
  type WebsiteEvidenceInput,
} from './enrichment.js';
import {
  getWebsitePages as defaultGetWebsitePages,
  harvestCheckpoint,
  type GetWebsitePagesOptions,
} from './harvest.js';
import { cancelCheckpoint, exportResults, resume, start, status } from './operator.js';

export const DEFAULT_MCP_WAIT_SLICE_MS = 90_000;

export type McpToolName =
  | 'lookup_location'
  | 'preview_start'
  | 'start_crawl'
  | 'preview_resume'
  | 'resume_crawl'
  | 'crawl_status'
  | 'cancel_crawl'
  | 'export_results'
  | 'list_website_candidates'
  | 'record_website_evidence'
  | 'preview_enrich'
  | 'enrich_places'
  | 'harvest_websites'
  | 'get_website_pages';

export type McpToolAnnotations = {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
};

export type McpJsonSchema = {
  type: 'object';
  properties: Record<string, Record<string, unknown>>;
  required?: string[];
  additionalProperties: false;
};

export type McpToolDefinition = {
  name: McpToolName;
  description: string;
  inputSchema: McpJsonSchema;
  annotations: McpToolAnnotations;
};

export type McpToolTextContent = {
  type: 'text';
  text: string;
};

export type McpToolCallResult = {
  content: McpToolTextContent[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

export type McpToolDeps = {
  runCli?: typeof defaultRunCli;
  library?: CliLibrary;
  listWebsiteCandidates?: typeof defaultListWebsiteCandidates;
  recordWebsiteEvidence?: typeof defaultRecordWebsiteEvidence;
  getWebsitePages?: typeof defaultGetWebsitePages;
};

export class UnknownMcpToolError extends Error {
  readonly code = 'UNKNOWN_MCP_TOOL' as const;
  readonly toolName: string;

  constructor(toolName: string) {
    super(`Unknown MCP tool: ${toolName}`);
    this.name = 'UnknownMcpToolError';
    this.toolName = toolName;
  }
}

const DEFAULT_LIBRARY: CliLibrary = {
  start,
  resume,
  cancelCheckpoint,
  status,
  exportResults,
  previewEnrich,
  enrichCheckpoint,
  harvestCheckpoint,
};

const BBOX_SCHEMA: McpJsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['south', 'north', 'west', 'east'],
  properties: {
    south: { type: 'number', minimum: -90, maximum: 90, description: 'Southern latitude bound (-90..90)' },
    north: { type: 'number', minimum: -90, maximum: 90, description: 'Northern latitude bound (-90..90)' },
    west: { type: 'number', minimum: -180, maximum: 180, description: 'Western longitude bound (-180..180)' },
    east: { type: 'number', minimum: -180, maximum: 180, description: 'Eastern longitude bound (-180..180)' },
  },
};

const POLYGON_SCHEMA: McpJsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['type', 'coordinates'],
  properties: {
    type: { type: 'string', enum: ['Polygon', 'MultiPolygon'] },
    coordinates: {
      type: 'array',
      description: 'GeoJSON Polygon (array of linear rings) or MultiPolygon (array of polygons) coordinates in [lon, lat] order',
    },
  },
};

const START_COMMON_PROPERTIES: Record<string, Record<string, unknown>> = {
  checkpoint: { type: 'string', minLength: 1, description: 'Path to local SQLite checkpoint file' },
  account: { type: 'string', minLength: 1, description: 'Operator Bright Data account label' },
  dataset: { type: 'string', minLength: 1, description: `Bright Data dataset ID (defaults to '${MAPS_DATASET}')` },
  keyword: { type: 'string', minLength: 1, description: 'Google Maps search keyword' },
  country: { type: 'string', pattern: '^[A-Z]{2}$', description: 'ISO 3166-1 alpha-2 uppercase country code (e.g. GB, US)' },
  zoom: { type: 'integer', minimum: 0, maximum: 21, description: 'Google Maps zoom level (0..21)' },
  limitPerInput: { type: 'integer', minimum: 1, maximum: 200, description: 'Maximum records per input cell (1..200)' },
  lat: { type: 'number', minimum: -90, maximum: 90, description: 'Seed latitude (-90..90)' },
  lon: { type: 'number', minimum: -180, maximum: 180, description: 'Seed longitude (-180..180)' },
  spacingMeters: { type: 'number', exclusiveMinimum: 0, description: 'Grid cell spacing in meters (> 0)' },
  radiusMeters: {
    type: 'number',
    exclusiveMinimum: 0,
    description: 'Crawl radius in meters (> 0). Specify exactly one of radiusMeters, bbox, polygon, or polygonFile.',
  },
  bbox: {
    ...BBOX_SCHEMA,
    description: 'Crawl bounding box. Specify exactly one of radiusMeters, bbox, polygon, or polygonFile.',
  },
  polygon: {
    ...POLYGON_SCHEMA,
    description: 'Inline GeoJSON Polygon or MultiPolygon boundary (e.g. candidate.boundary from lookup_location). Specify exactly one of radiusMeters, bbox, polygon, or polygonFile.',
  },
  polygonFile: {
    type: 'string',
    minLength: 1,
    description: 'Path to a local GeoJSON file (Polygon, MultiPolygon, Feature, or single-polygon FeatureCollection). Specify exactly one of radiusMeters, bbox, polygon, or polygonFile.',
  },
  cells: { type: 'integer', minimum: 1, description: 'Maximum admitted cells limit (>= 1)' },
  submissions: { type: 'integer', minimum: 0, description: 'Maximum provider submissions limit (>= 0)' },
  activeMs: { type: 'integer', minimum: 0, description: 'Maximum active time limit in milliseconds (>= 0)' },
  wait: {
    type: 'boolean',
    description:
      'Wait through Retry-After and snapshot polling within activeMs (recommended: true for bounded 1-3 cell MCP runs; false returns immediately for step-by-step polling)',
  },
  pollIntervalMs: {
    type: 'integer',
    minimum: 1,
    maximum: MAX_TIMER_MILLISECONDS,
    description: `Optional snapshot polling interval in milliseconds (1..${MAX_TIMER_MILLISECONDS}, default ${DEFAULT_WAIT_POLL_INTERVAL_MS}). Requires wait: true.`,
  },
  maxWaitMs: {
    type: 'integer',
    minimum: 1,
    maximum: MAX_TIMER_MILLISECONDS,
    description: `Optional invocation-local wait slice budget in milliseconds (1..${MAX_TIMER_MILLISECONDS}, default ${DEFAULT_MCP_WAIT_SLICE_MS} when wait: true). Bounds a single MCP wait call without exhausting activeMs; hosts with a 60 s tool-call timeout can still time out during an initial 38-61 s Bright Data submit. Requires wait: true.`,
  },
};

const START_REQUIRED = [
  'checkpoint',
  'account',
  'keyword',
  'country',
  'zoom',
  'limitPerInput',
  'lat',
  'lon',
  'spacingMeters',
  'cells',
  'submissions',
  'activeMs',
];

const RESUME_COMMON_PROPERTIES: Record<string, Record<string, unknown>> = {
  checkpoint: { type: 'string', minLength: 1, description: 'Path to existing provider-bound SQLite checkpoint file' },
  account: { type: 'string', minLength: 1, description: 'Operator Bright Data account label' },
  dataset: { type: 'string', minLength: 1, description: `Bright Data dataset ID (defaults to '${MAPS_DATASET}')` },
  cells: {
    type: 'integer',
    minimum: 1,
    description: 'Optional strictly higher cells limit (>= 1); raising cells promotes strictly cells-blocked neighbors FIFO when gates allow',
  },
  submissions: { type: 'integer', minimum: 0, description: 'Optional strictly higher submissions limit (>= 0)' },
  activeMs: { type: 'integer', minimum: 0, description: 'Optional strictly higher active time limit in milliseconds (>= 0)' },
  wait: {
    type: 'boolean',
    description:
      'Wait through Retry-After and snapshot polling within activeMs (recommended: true for bounded 1-3 cell MCP runs; false returns immediately for step-by-step polling)',
  },
  pollIntervalMs: {
    type: 'integer',
    minimum: 1,
    maximum: MAX_TIMER_MILLISECONDS,
    description: `Optional snapshot polling interval in milliseconds (1..${MAX_TIMER_MILLISECONDS}, default ${DEFAULT_WAIT_POLL_INTERVAL_MS}). Requires wait: true.`,
  },
  maxWaitMs: {
    type: 'integer',
    minimum: 1,
    maximum: MAX_TIMER_MILLISECONDS,
    description: `Optional invocation-local wait slice budget in milliseconds (1..${MAX_TIMER_MILLISECONDS}, default ${DEFAULT_MCP_WAIT_SLICE_MS} when wait: true). Bounds a single MCP wait call without exhausting activeMs; hosts with a 60 s tool-call timeout can still time out during an initial 38-61 s Bright Data submit. Requires wait: true.`,
  },
};

const ENRICH_COMMON_PROPERTIES: Record<string, Record<string, unknown>> = {
  checkpoint: { type: 'string', minLength: 1, description: 'Path to local SQLite checkpoint file' },
  verifyHttp: {
    type: 'boolean',
    description: 'Verify existing non-social candidate websites via direct local HTTP requests (free, no Bright Data credentials)',
  },
  webSearch: {
    type: 'boolean',
    description: 'Run opt-in paid Bright Data SERP web search ($1.50/1,000 requests) for unresolved places without a verified website',
  },
  serpZone: {
    type: 'string',
    minLength: 1,
    description: 'Optional Bright Data SERP zone name (overrides BRIGHT_DATA_SERP_ZONE; requires webSearch: true)',
  },
  insideOnly: {
    type: 'boolean',
    description: 'Restrict enrichment to places classified as inside the crawl area',
  },
  maxPlaces: {
    type: 'integer',
    minimum: 1,
    description: 'Optional maximum number of eligible places to process (>= 1)',
  },
  activeMs: {
    type: 'integer',
    minimum: 1,
    description: 'Optional active time budget in milliseconds (>= 1)',
  },
};

const TOOL_DEFINITIONS: readonly McpToolDefinition[] = [
  {
    name: 'lookup_location',
    description:
      'Resolve a text location query to candidate coordinates and optional GeoJSON administrative boundary polygons (boundary, boundingbox, or boundaryError) via a synthetic fixture or guarded live Nominatim endpoint. Always runs non-interactively (--json or --select N), preserves attribution, and never authorizes a crawl. Pass the resolved latitude/longitude (and candidate.boundary as polygon when present) into preview_start and then start_crawl.',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['text', 'country'],
      properties: {
        text: { type: 'string', minLength: 1, description: 'Location search text' },
        country: { type: 'string', pattern: '^[A-Z]{2}$', description: 'ISO 3166-1 alpha-2 uppercase country code (e.g. GB, US)' },
        select: { type: 'integer', minimum: 1, description: '1-based candidate index for deterministic selection; omit to list candidates' },
        fixture: { type: 'string', minLength: 1, description: 'Path to synthetic location fixture JSON (mutually exclusive with endpoint/cache/userAgent)' },
        endpoint: { type: 'string', minLength: 1, description: 'Live Nominatim-compatible geocoding endpoint URL (requires cache and userAgent)' },
        cache: { type: 'string', minLength: 1, description: 'Directory path for guarded location cache (requires endpoint and userAgent)' },
        userAgent: { type: 'string', minLength: 1, description: 'Identifying User-Agent string for live geocoding (requires endpoint and cache)' },
        includeBoundary: {
          type: 'boolean',
          description: 'Fetch and return GeoJSON administrative boundary polygons when available (default: true; set false to omit boundaries)',
        },
        polygonThreshold: {
          type: 'number',
          exclusiveMinimum: 0,
          maximum: 1,
          description: 'Optional Nominatim polygon simplification tolerance in (0, 1] (default 0.001). Forbidden when includeBoundary is false.',
        },
      },
    },
  },
  {
    name: 'preview_start',
    description:
      'Read-only cost and parameter preview for starting a Bright Data Google Maps crawl. Uses zero credentials, makes zero network calls, and never creates or modifies checkpoints. Accepts coordinates (lat/lon) only; resolve text locations first with lookup_location and pass candidate.boundary as polygon when available. Specify exactly one of radiusMeters, bbox, polygon, or polygonFile; polygon previews include areaSummary (with areaSummary.estimatedGridCells for budgeting). When wait: true, defaults maxWaitMs to a 90 s bounded wait slice (note: hosts with a 60 s tool-call timeout can still time out during an initial 38-61 s Bright Data submit).',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: [...START_REQUIRED],
      properties: { ...START_COMMON_PROPERTIES },
    },
  },
  {
    name: 'start_crawl',
    description:
      'Execute a paid Bright Data Google Maps crawl after explicit operator spend approval (confirm: true). Always run preview_start first (inspecting areaSummary.estimatedGridCells for polygon crawls) and obtain explicit operator approval before setting confirm: true. Accepts coordinates (lat/lon) only; resolve text locations first with lookup_location and pass candidate.boundary as polygon when available. Specify exactly one of radiusMeters, bbox, polygon, or polygonFile. When wait: true, defaults maxWaitMs to a 90 s bounded wait slice (note: hosts with a 60 s tool-call timeout can still time out during an initial 38-61 s Bright Data submit).',
    // Keep destructiveHint: true to prompt spend confirmation in MCP clients, and omit
    // confirm from required so omitted confirm returns explicit preview-first refusal
    // rather than a raw schema error (verified live in Claude Desktop on 2026-12-15).
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: [...START_REQUIRED],
      properties: {
        ...START_COMMON_PROPERTIES,
        confirm: {
          type: 'boolean',
          description: 'Must be explicitly set to true after preview_start and operator spend approval; fails closed otherwise',
        },
      },
    },
  },
  {
    name: 'preview_resume',
    description:
      "Read-only cost and state preview for resuming an existing provider-bound SQLite checkpoint. Uses zero credentials, makes zero network calls, and never modifies the checkpoint. Reports resume.recovery ('none', 'known-snapshot' for eligible post-crash known-snapshot_id auto-recovery, or 'blocked' with structured recoveryBlock diagnostics for fail-closed pre-ID/ambiguous crashes). When wait: true, defaults maxWaitMs to a 90 s bounded wait slice (note: hosts with a 60 s tool-call timeout can still time out during an initial 38-61 s Bright Data submit).",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['checkpoint', 'account'],
      properties: { ...RESUME_COMMON_PROPERTIES },
    },
  },
  {
    name: 'resume_crawl',
    description:
      "Resume a paid Bright Data Google Maps crawl from an existing provider-bound SQLite checkpoint after explicit operator spend approval (confirm: true). Always run preview_resume first and obtain explicit operator approval before setting confirm: true. Auto-recovers eligible post-crash known-snapshot_id checkpoints (resume.recovery === 'known-snapshot') without resending; pre-ID and ambiguous crashes (resume.recovery === 'blocked') fail closed. When wait: true, defaults maxWaitMs to a 90 s bounded wait slice (note: hosts with a 60 s tool-call timeout can still time out during an initial 38-61 s Bright Data submit).",
    // Same conservative rationale as start_crawl: destructiveHint: true prompts spend
    // confirmation and optional confirm allows explicit preview-first fail-closed refusal.
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['checkpoint', 'account'],
      properties: {
        ...RESUME_COMMON_PROPERTIES,
        confirm: {
          type: 'boolean',
          description: 'Must be explicitly set to true after preview_resume and operator spend approval; fails closed otherwise',
        },
      },
    },
  },
  {
    name: 'crawl_status',
    description:
      'Read-only inspection of a local SQLite checkpoint status, counters, frontier, gaps, website enrichment summary (status.enrichment), and website harvest summary (status.harvest). Uses zero credentials and makes zero network calls. Discovered places with discovery-detail, website-enrichment, and flat harvest signal fields are exportable via export_results.',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['checkpoint'],
      properties: {
        checkpoint: { type: 'string', minLength: 1, description: 'Path to local SQLite checkpoint file' },
      },
    },
  },
  {
    name: 'cancel_crawl',
    description:
      'Cancel a local SQLite checkpoint so no further local submissions occur; also unlocks blocked/interrupted checkpoints for website enrichment (enrich_places / record_website_evidence). Note: remote provider jobs already submitted to Bright Data are not cancelled by this local action.',
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['checkpoint'],
      properties: {
        checkpoint: { type: 'string', minLength: 1, description: 'Path to local SQLite checkpoint file' },
      },
    },
  },
  {
    name: 'export_results',
    description:
      'Read-only export of discovered places from a local SQLite checkpoint in json, jsonl, or csv format with optional insideOnly filtering and unverified provider_place_id dedupe grouping (verifiedIdentity: false). Includes curated discovery-detail fields (openHours, permanentlyClosed, temporarilyClosed, isClaimed, allCategories, cid, reservationLink, webResults, description, about, servicesProvided), website enrichment fields (websiteStatus, websiteEvidenceSource, verifiedWebsite, httpStatus, httpReason, websiteCheckedAt), flat website harvest signal fields (harvestStatus, harvestedPagesCount, harvestedEmails, harvestedPhones, harvestedSocials, harvestedTechSignals, harvestedAt, plus harvestJsonLd in json/jsonl), and export_summary.status.enrichment / export_summary.status.harvest for jsonl/csv. Harvested cleanText is never exported and is served on demand via get_website_pages. Uses zero credentials and makes zero network calls.',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['checkpoint'],
      properties: {
        checkpoint: { type: 'string', minLength: 1, description: 'Path to local SQLite checkpoint file' },
        format: { type: 'string', enum: ['json', 'jsonl', 'csv'], description: "Output format: 'json' (default), 'jsonl', or 'csv'" },
        insideOnly: { type: 'boolean', description: 'Filter to places classified as inside the crawl area' },
        dedupe: { type: 'boolean', description: 'Group by unverified provider_place_id (verifiedIdentity: false)' },
      },
    },
  },
  {
    name: 'list_website_candidates',
    description:
      'Read-only listing of unresolved discovered places from a local SQLite checkpoint for host-assisted web search, including suggested search queries. Uses zero credentials, makes zero network calls, and never mutates the checkpoint.',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['checkpoint'],
      properties: {
        checkpoint: { type: 'string', minLength: 1, description: 'Path to local SQLite checkpoint file' },
        insideOnly: { type: 'boolean', description: 'Filter to places classified as inside the crawl area' },
        maxPlaces: { type: 'integer', minimum: 1, description: 'Maximum unresolved places to return (>= 1, default 20)' },
      },
    },
  },
  {
    name: 'record_website_evidence',
    description:
      "Record host-assisted web search website verdicts into a local SQLite checkpoint. For verdict 'candidate_url', url is required and verified via direct local HTTP request by default (verifyHttp: true; set verifyHttp: false to skip network verification). For 'no_website_found' or 'unverified', url must be omitted.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['checkpoint', 'entries'],
      properties: {
        checkpoint: { type: 'string', minLength: 1, description: 'Path to local SQLite checkpoint file' },
        entries: {
          type: 'array',
          minItems: 1,
          description: 'Non-empty array of host-assisted website evidence verdicts to persist',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['providerPlaceId', 'verdict'],
            properties: {
              providerPlaceId: { type: 'string', minLength: 1, description: 'Provider place_id from list_website_candidates' },
              verdict: {
                type: 'string',
                enum: ['candidate_url', 'no_website_found', 'unverified'],
                description: "Evidence verdict: 'candidate_url' (requires url), 'no_website_found' (forbids url), or 'unverified' (forbids url)",
              },
              url: {
                type: 'string',
                minLength: 1,
                description: "Candidate website URL; required non-empty string when verdict is 'candidate_url', forbidden otherwise",
              },
              note: {
                type: 'string',
                description: 'Optional short operator or host-search note for this verdict',
              },
            },
          },
        },
        verifyHttp: {
          type: 'boolean',
          description: 'Verify candidate_url entries via direct local HTTP request (default: true; set false to persist without network requests)',
        },
      },
    },
  },
  {
    name: 'preview_enrich',
    description:
      'Read-only cost and eligibility preview for enriching discovered places in a local SQLite checkpoint (local HTTP verification and/or opt-in paid Bright Data SERP web search at $1.50/1,000 requests). Uses zero credentials, makes zero network calls, and never modifies the checkpoint. Specify at least one of verifyHttp: true or webSearch: true.',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['checkpoint'],
      properties: { ...ENRICH_COMMON_PROPERTIES },
    },
  },
  {
    name: 'enrich_places',
    description:
      'Enrich discovered places in a local SQLite checkpoint with website verification (free local HTTP via verifyHttp: true) and/or opt-in paid Bright Data SERP web search (webSearch: true, $1.50/1,000 requests). Paid webSearch: true requires preview_enrich first and explicit operator spend approval (confirm: true); local-only verifyHttp: true runs without credentials and rejects confirm.',
    // Keep destructiveHint: true to prompt spend confirmation in MCP clients, and omit
    // confirm from required so omitted confirm returns explicit preview-first refusal
    // rather than a raw schema error.
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['checkpoint'],
      properties: {
        ...ENRICH_COMMON_PROPERTIES,
        confirm: {
          type: 'boolean',
          description:
            'Must be explicitly set to true after preview_enrich and operator spend approval when webSearch: true; forbidden when webSearch is omitted or false',
        },
      },
    },
  },
  {
    name: 'harvest_websites',
    description:
      'Deterministically fetch the homepage plus top scored 1-hop same-origin subpages over free direct local HTTP ($0 API spend, no Bright Data credentials or confirm gate) for verified own_website places in a local SQLite checkpoint, extracting structured business signals (emails, phones, social profiles, JSON-LD, tech fingerprints) and persisting bounded clean page text for on-demand inspection via get_website_pages.',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['checkpoint'],
      properties: {
        checkpoint: { type: 'string', minLength: 1, description: 'Path to local SQLite checkpoint file' },
        insideOnly: { type: 'boolean', description: 'Restrict harvesting to places classified as inside the crawl area' },
        maxPlaces: { type: 'integer', minimum: 1, description: 'Optional maximum number of eligible places to harvest (>= 1)' },
        activeMs: { type: 'number', exclusiveMinimum: 0, description: 'Optional active time budget in milliseconds (> 0)' },
        maxPagesPerSite: {
          type: 'integer',
          minimum: 1,
          maximum: 10,
          description: 'Optional maximum pages to fetch per site including homepage (1..10, default 6)',
        },
        force: { type: 'boolean', description: 'Re-harvest places that already have a harvest record (default: false)' },
      },
    },
  },
  {
    name: 'get_website_pages',
    description:
      'Read-only inspection of persisted website harvest records and bounded clean page text (cleanText) for 1..20 providerPlaceIds in a local SQLite checkpoint. Uses zero credentials, makes zero network calls, never mutates checkpoints (including v0.5.1 checkpoints without harvest tables), and returns empty entries for unknown or unharvested IDs.',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['checkpoint', 'providerPlaceIds'],
      properties: {
        checkpoint: { type: 'string', minLength: 1, description: 'Path to local SQLite checkpoint file' },
        providerPlaceIds: {
          type: 'array',
          minItems: 1,
          maxItems: 20,
          items: { type: 'string', minLength: 1 },
          description: 'Non-empty array of 1..20 provider place_ids to inspect',
        },
        includeText: {
          type: 'boolean',
          description: 'Include bounded cleanText on each page (default: true; set false to omit cleanText)',
        },
        maxCharsPerPage: {
          type: 'integer',
          minimum: 1,
          maximum: 5000,
          description: 'Optional maximum cleanText characters per page (1..5000, default 5000)',
        },
      },
    },
  },
];

const TOOL_BY_NAME = new Map<string, McpToolDefinition>(
  TOOL_DEFINITIONS.map(definition => [definition.name, definition]),
);

export function listMcpTools(): McpToolDefinition[] {
  return structuredClone(TOOL_DEFINITIONS) as McpToolDefinition[];
}

function scrubSecret(text: string): string {
  const secret = process.env.BRIGHT_DATA_API_KEY;
  if (!secret) return text;
  return text.replaceAll(secret, '[REDACTED]');
}

function staticToolError(text: string): McpToolCallResult {
  return {
    isError: true,
    content: [{ type: 'text', text }],
  };
}

function toolError(message: string): McpToolCallResult {
  return {
    isError: true,
    content: [{ type: 'text', text: scrubSecret(message) }],
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

class ValidationError extends Error {
  readonly isStatic: boolean;

  constructor(message: string, isStatic = true) {
    super(message);
    this.name = 'ValidationError';
    this.isStatic = isStatic;
  }
}

function assertAllowedKeys(record: Record<string, unknown>, allowed: readonly string[], label: string): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(record)) {
    if (!allowedSet.has(key)) {
      throw new ValidationError(`Unknown argument "${key}" for ${label}`, false);
    }
  }
}

function requireNonEmptyString(record: Record<string, unknown>, key: string, label = key): string {
  const value = record[key];
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new ValidationError(`Invalid "${label}": expected non-empty string`);
  }
  return value;
}

function optionalNonEmptyString(record: Record<string, unknown>, key: string): string | undefined {
  if (record[key] === undefined) return undefined;
  return requireNonEmptyString(record, key);
}

function requireCountryCode(record: Record<string, unknown>, key: string): string {
  const value = requireNonEmptyString(record, key);
  if (!/^[A-Z]{2}$/.test(value)) {
    throw new ValidationError(`Invalid "${key}": expected 2-letter uppercase ISO country code`);
  }
  return value;
}

function requireSafeInt(record: Record<string, unknown>, key: string, min: number, max?: number): number {
  const value = record[key];
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || (max !== undefined && value > max)) {
    const range = max !== undefined ? `${min}..${max}` : `>= ${min}`;
    throw new ValidationError(`Invalid "${key}": expected integer (${range})`);
  }
  return value;
}

function optionalSafeInt(record: Record<string, unknown>, key: string, min: number, max?: number): number | undefined {
  if (record[key] === undefined) return undefined;
  return requireSafeInt(record, key, min, max);
}

function requireFiniteNumber(
  record: Record<string, unknown>,
  key: string,
  bounds: { min?: number; max?: number; exclusiveMin?: number },
): number {
  const value = record[key];
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ValidationError(`Invalid "${key}": expected finite number`);
  }
  if (bounds.min !== undefined && value < bounds.min) {
    throw new ValidationError(`Invalid "${key}": must be >= ${bounds.min}`);
  }
  if (bounds.max !== undefined && value > bounds.max) {
    throw new ValidationError(`Invalid "${key}": must be <= ${bounds.max}`);
  }
  if (bounds.exclusiveMin !== undefined && value <= bounds.exclusiveMin) {
    throw new ValidationError(`Invalid "${key}": must be > ${bounds.exclusiveMin}`);
  }
  return value;
}

function optionalBoolean(record: Record<string, unknown>, key: string): boolean | undefined {
  const value = record[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') {
    throw new ValidationError(`Invalid "${key}": expected boolean`);
  }
  return value;
}

function buildStartArgv(record: Record<string, unknown>, mode: 'preview' | 'confirm'): string[] {
  const checkpoint = requireNonEmptyString(record, 'checkpoint');
  const account = requireNonEmptyString(record, 'account');
  const dataset = optionalNonEmptyString(record, 'dataset') ?? MAPS_DATASET;
  const keyword = requireNonEmptyString(record, 'keyword');
  const country = requireCountryCode(record, 'country');
  const zoom = requireSafeInt(record, 'zoom', 0, 21);
  const limitPerInput = requireSafeInt(record, 'limitPerInput', 1, 200);
  const lat = requireFiniteNumber(record, 'lat', { min: -90, max: 90 });
  const lon = requireFiniteNumber(record, 'lon', { min: -180, max: 180 });
  const spacingMeters = requireFiniteNumber(record, 'spacingMeters', { exclusiveMin: 0 });
  const cells = requireSafeInt(record, 'cells', 1);
  const submissions = requireSafeInt(record, 'submissions', 0);
  const activeMs = requireSafeInt(record, 'activeMs', 0);
  const wait = optionalBoolean(record, 'wait') ?? false;
  const pollIntervalMs = optionalSafeInt(record, 'pollIntervalMs', 1, MAX_TIMER_MILLISECONDS);
  if (pollIntervalMs !== undefined && !wait) {
    throw new ValidationError('"pollIntervalMs" requires "wait": true');
  }
  const maxWaitMs = optionalSafeInt(record, 'maxWaitMs', 1, MAX_TIMER_MILLISECONDS);
  if (maxWaitMs !== undefined && !wait) {
    throw new ValidationError('"maxWaitMs" requires "wait": true');
  }
  const effectiveMaxWaitMs = wait ? (maxWaitMs ?? DEFAULT_MCP_WAIT_SLICE_MS) : undefined;

  const hasRadius = record.radiusMeters !== undefined;
  const hasBbox = record.bbox !== undefined;
  const hasPolygon = record.polygon !== undefined;
  const hasPolygonFile = record.polygonFile !== undefined;
  const areaCount = [hasRadius, hasBbox, hasPolygon, hasPolygonFile].filter(Boolean).length;
  if (areaCount !== 1) {
    throw new ValidationError('Specify exactly one of "radiusMeters", "bbox", "polygon", or "polygonFile"');
  }

  const areaArgs: string[] = [];
  if (hasRadius) {
    const radiusMeters = requireFiniteNumber(record, 'radiusMeters', { exclusiveMin: 0 });
    areaArgs.push('--radius-m', String(radiusMeters));
  } else if (hasBbox) {
    if (!isPlainRecord(record.bbox)) {
      throw new ValidationError('Invalid "bbox": expected object with south, north, west, east');
    }
    assertAllowedKeys(record.bbox, ['south', 'north', 'west', 'east'], 'bbox');
    const south = requireFiniteNumber(record.bbox, 'south', { min: -90, max: 90 });
    const north = requireFiniteNumber(record.bbox, 'north', { min: -90, max: 90 });
    const west = requireFiniteNumber(record.bbox, 'west', { min: -180, max: 180 });
    const east = requireFiniteNumber(record.bbox, 'east', { min: -180, max: 180 });
    areaArgs.push('--bbox', `${south},${north},${west},${east}`);
  } else if (hasPolygon) {
    if (!isPlainRecord(record.polygon)) {
      throw new ValidationError('Invalid "polygon": expected GeoJSON Polygon or MultiPolygon object');
    }
    assertAllowedKeys(record.polygon, ['type', 'coordinates'], 'polygon');
    if (record.polygon.type !== 'Polygon' && record.polygon.type !== 'MultiPolygon') {
      throw new ValidationError('Invalid "polygon.type": expected "Polygon" or "MultiPolygon"');
    }
    if (!Array.isArray(record.polygon.coordinates)) {
      throw new ValidationError('Invalid "polygon.coordinates": expected array');
    }
    areaArgs.push('--polygon-json', JSON.stringify(record.polygon));
  } else {
    const polygonFile = requireNonEmptyString(record, 'polygonFile');
    areaArgs.push('--polygon-file', polygonFile);
  }

  return [
    'start',
    '--provider', 'bright-data',
    '--account', account,
    '--dataset', dataset,
    '--keyword', keyword,
    '--country', country,
    '--zoom', String(zoom),
    '--limit-per-input', String(limitPerInput),
    '--checkpoint', checkpoint,
    '--lat', String(lat),
    '--lon', String(lon),
    '--spacing-m', String(spacingMeters),
    ...areaArgs,
    '--cells', String(cells),
    '--submissions', String(submissions),
    '--active-ms', String(activeMs),
    mode === 'preview' ? '--preview' : '--confirm',
    ...(wait ? ['--wait'] : []),
    ...(pollIntervalMs !== undefined ? ['--poll-interval-ms', String(pollIntervalMs)] : []),
    ...(effectiveMaxWaitMs !== undefined ? ['--max-wait-ms', String(effectiveMaxWaitMs)] : []),
  ];
}

function buildResumeArgv(record: Record<string, unknown>, mode: 'preview' | 'confirm'): string[] {
  const checkpoint = requireNonEmptyString(record, 'checkpoint');
  const account = requireNonEmptyString(record, 'account');
  const dataset = optionalNonEmptyString(record, 'dataset') ?? MAPS_DATASET;
  const cells = optionalSafeInt(record, 'cells', 1);
  const submissions = optionalSafeInt(record, 'submissions', 0);
  const activeMs = optionalSafeInt(record, 'activeMs', 0);
  const wait = optionalBoolean(record, 'wait') ?? false;
  const pollIntervalMs = optionalSafeInt(record, 'pollIntervalMs', 1, MAX_TIMER_MILLISECONDS);
  if (pollIntervalMs !== undefined && !wait) {
    throw new ValidationError('"pollIntervalMs" requires "wait": true');
  }
  const maxWaitMs = optionalSafeInt(record, 'maxWaitMs', 1, MAX_TIMER_MILLISECONDS);
  if (maxWaitMs !== undefined && !wait) {
    throw new ValidationError('"maxWaitMs" requires "wait": true');
  }
  const effectiveMaxWaitMs = wait ? (maxWaitMs ?? DEFAULT_MCP_WAIT_SLICE_MS) : undefined;

  return [
    'resume',
    '--provider', 'bright-data',
    '--account', account,
    '--dataset', dataset,
    '--checkpoint', checkpoint,
    ...(cells !== undefined ? ['--cells', String(cells)] : []),
    ...(submissions !== undefined ? ['--submissions', String(submissions)] : []),
    ...(activeMs !== undefined ? ['--active-ms', String(activeMs)] : []),
    mode === 'preview' ? '--preview' : '--confirm',
    ...(wait ? ['--wait'] : []),
    ...(pollIntervalMs !== undefined ? ['--poll-interval-ms', String(pollIntervalMs)] : []),
    ...(effectiveMaxWaitMs !== undefined ? ['--max-wait-ms', String(effectiveMaxWaitMs)] : []),
  ];
}

function buildLocationArgv(record: Record<string, unknown>): string[] {
  const text = requireNonEmptyString(record, 'text');
  const country = requireCountryCode(record, 'country');
  const select = optionalSafeInt(record, 'select', 1);
  const fixture = optionalNonEmptyString(record, 'fixture');
  const endpoint = optionalNonEmptyString(record, 'endpoint');
  const cache = optionalNonEmptyString(record, 'cache');
  const userAgent = optionalNonEmptyString(record, 'userAgent');
  const includeBoundary = optionalBoolean(record, 'includeBoundary');
  const polygonThreshold = record.polygonThreshold !== undefined
    ? requireFiniteNumber(record, 'polygonThreshold', { exclusiveMin: 0, max: 1 })
    : undefined;

  if (includeBoundary === false && polygonThreshold !== undefined) {
    throw new ValidationError('"polygonThreshold" cannot be used when "includeBoundary" is false');
  }

  const liveProvided = endpoint !== undefined || cache !== undefined || userAgent !== undefined;
  if (fixture !== undefined && liveProvided) {
    throw new ValidationError('Specify either "fixture" or live geocoding options ("endpoint", "cache", "userAgent"), not both');
  }
  if (liveProvided && (endpoint === undefined || cache === undefined || userAgent === undefined)) {
    throw new ValidationError('Complete live geocoding configuration required: "endpoint", "cache", and "userAgent"');
  }
  if (fixture === undefined && !liveProvided) {
    throw new ValidationError('Specify either "fixture" or live geocoding options ("endpoint", "cache", "userAgent")');
  }

  return [
    'location',
    '--text', text,
    '--country', country,
    ...(fixture !== undefined
      ? ['--fixture', fixture]
      : ['--endpoint', endpoint!, '--cache', cache!, '--user-agent', userAgent!]),
    ...(includeBoundary === false ? ['--no-boundary'] : []),
    ...(polygonThreshold !== undefined ? ['--polygon-threshold', String(polygonThreshold)] : []),
    ...(select !== undefined ? ['--select', String(select)] : ['--json']),
  ];
}

function buildExportArgv(record: Record<string, unknown>): { argv: string[]; format: 'json' | 'jsonl' | 'csv' } {
  const checkpoint = requireNonEmptyString(record, 'checkpoint');
  const rawFormat = record.format;
  let format: 'json' | 'jsonl' | 'csv' = 'json';
  if (rawFormat !== undefined) {
    if (rawFormat !== 'json' && rawFormat !== 'jsonl' && rawFormat !== 'csv') {
      throw new ValidationError('Invalid "format": expected "json", "jsonl", or "csv"');
    }
    format = rawFormat;
  }
  const insideOnly = optionalBoolean(record, 'insideOnly') ?? false;
  const dedupe = optionalBoolean(record, 'dedupe') ?? false;

  const argv = [
    'export',
    '--checkpoint', checkpoint,
    ...(rawFormat !== undefined ? ['--format', format] : []),
    ...(insideOnly ? ['--inside-only'] : []),
    ...(dedupe ? ['--dedupe'] : []),
  ];
  return { argv, format };
}

function buildListWebsiteCandidatesOptions(record: Record<string, unknown>): ListWebsiteCandidatesOptions {
  const checkpoint = requireNonEmptyString(record, 'checkpoint');
  const insideOnly = optionalBoolean(record, 'insideOnly');
  const maxPlaces = optionalSafeInt(record, 'maxPlaces', 1);
  return {
    checkpoint,
    ...(insideOnly !== undefined ? { insideOnly } : {}),
    ...(maxPlaces !== undefined ? { maxPlaces } : {}),
  };
}

function buildRecordWebsiteEvidenceOptions(record: Record<string, unknown>): RecordWebsiteEvidenceOptions {
  const checkpoint = requireNonEmptyString(record, 'checkpoint');
  const verifyHttp = optionalBoolean(record, 'verifyHttp');
  const rawEntries = record.entries;
  if (!Array.isArray(rawEntries) || rawEntries.length === 0) {
    throw new ValidationError('Invalid "entries": expected non-empty array');
  }

  const entries: WebsiteEvidenceInput[] = rawEntries.map((rawEntry, index) => {
    if (!isPlainRecord(rawEntry)) {
      throw new ValidationError(`Invalid "entries[${index}]": expected object`);
    }
    assertAllowedKeys(rawEntry, ['providerPlaceId', 'verdict', 'url', 'note'], `entries[${index}]`);
    const providerPlaceId = requireNonEmptyString(rawEntry, 'providerPlaceId', `entries[${index}].providerPlaceId`);
    const verdict = rawEntry.verdict;
    const rawNote = rawEntry.note;
    if (rawNote !== undefined && typeof rawNote !== 'string') {
      throw new ValidationError(`Invalid "entries[${index}].note": expected string`);
    }
    if (verdict === 'candidate_url') {
      const url = requireNonEmptyString(rawEntry, 'url', `entries[${index}].url`);
      return {
        providerPlaceId,
        verdict: 'candidate_url',
        url,
        ...(rawNote !== undefined ? { note: rawNote } : {}),
      };
    }
    if (verdict === 'no_website_found' || verdict === 'unverified') {
      if ('url' in rawEntry && rawEntry.url !== undefined) {
        throw new ValidationError(`Invalid "entries[${index}].url": forbidden when verdict is "${verdict}"`);
      }
      return {
        providerPlaceId,
        verdict,
        ...(rawNote !== undefined ? { note: rawNote } : {}),
      };
    }
    throw new ValidationError(
      `Invalid "entries[${index}].verdict": expected "candidate_url", "no_website_found", or "unverified"`,
    );
  });

  return {
    checkpoint,
    entries,
    ...(verifyHttp !== undefined ? { verifyHttp } : {}),
  };
}

function buildEnrichArgv(record: Record<string, unknown>, mode: 'preview' | 'execute'): string[] {
  const checkpoint = requireNonEmptyString(record, 'checkpoint');
  const verifyHttp = optionalBoolean(record, 'verifyHttp') ?? false;
  const webSearch = optionalBoolean(record, 'webSearch') ?? false;
  const serpZone = optionalNonEmptyString(record, 'serpZone');
  const insideOnly = optionalBoolean(record, 'insideOnly') ?? false;
  const maxPlaces = optionalSafeInt(record, 'maxPlaces', 1);
  const activeMs = optionalSafeInt(record, 'activeMs', 1);
  const confirm = mode === 'execute' ? optionalBoolean(record, 'confirm') : undefined;

  if (!verifyHttp && !webSearch) {
    throw new ValidationError('Specify at least one of "verifyHttp": true or "webSearch": true');
  }
  if (serpZone !== undefined && !webSearch) {
    throw new ValidationError('"serpZone" requires "webSearch": true');
  }
  if (mode === 'execute' && confirm !== undefined && !webSearch) {
    throw new ValidationError('"confirm" is not supported when "webSearch" is omitted or false');
  }

  return [
    'enrich',
    '--checkpoint', checkpoint,
    ...(verifyHttp ? ['--verify-http'] : []),
    ...(webSearch ? ['--web-search'] : []),
    ...(serpZone !== undefined ? ['--serp-zone', serpZone] : []),
    ...(mode === 'preview' ? ['--preview'] : []),
    ...(mode === 'execute' && confirm === true ? ['--confirm'] : []),
    ...(insideOnly ? ['--inside-only'] : []),
    ...(maxPlaces !== undefined ? ['--max-places', String(maxPlaces)] : []),
    ...(activeMs !== undefined ? ['--active-ms', String(activeMs)] : []),
  ];
}

function buildHarvestArgv(record: Record<string, unknown>): string[] {
  const checkpoint = requireNonEmptyString(record, 'checkpoint');
  const insideOnly = optionalBoolean(record, 'insideOnly') ?? false;
  const maxPlaces = optionalSafeInt(record, 'maxPlaces', 1);
  const activeMs = record.activeMs !== undefined
    ? requireFiniteNumber(record, 'activeMs', { exclusiveMin: 0 })
    : undefined;
  const maxPagesPerSite = optionalSafeInt(record, 'maxPagesPerSite', 1, 10);
  const force = optionalBoolean(record, 'force') ?? false;

  return [
    'harvest',
    '--checkpoint', checkpoint,
    ...(insideOnly ? ['--inside-only'] : []),
    ...(maxPlaces !== undefined ? ['--max-places', String(maxPlaces)] : []),
    ...(activeMs !== undefined ? ['--active-ms', String(activeMs)] : []),
    ...(maxPagesPerSite !== undefined ? ['--max-pages-per-site', String(maxPagesPerSite)] : []),
    ...(force ? ['--force'] : []),
  ];
}

function buildGetWebsitePagesOptions(record: Record<string, unknown>): GetWebsitePagesOptions {
  const checkpoint = requireNonEmptyString(record, 'checkpoint');
  const rawIds = record.providerPlaceIds;
  if (
    !Array.isArray(rawIds)
    || rawIds.length < 1
    || rawIds.length > 20
    || !rawIds.every((id): id is string => typeof id === 'string' && id.trim().length > 0)
  ) {
    throw new ValidationError('Invalid "providerPlaceIds": expected array of 1..20 non-empty strings');
  }
  const includeText = optionalBoolean(record, 'includeText');
  const maxCharsPerPage = optionalSafeInt(record, 'maxCharsPerPage', 1, 5000);
  return {
    checkpoint,
    providerPlaceIds: rawIds,
    ...(includeText !== undefined ? { includeText } : {}),
    ...(maxCharsPerPage !== undefined ? { maxCharsPerPage } : {}),
  };
}

function structuredToolSuccess(payload: Record<string, unknown>): McpToolCallResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
    structuredContent: payload,
  };
}

export async function callMcpTool(
  name: string,
  args: unknown,
  deps?: McpToolDeps,
): Promise<McpToolCallResult> {
  const definition = TOOL_BY_NAME.get(name);
  if (!definition) {
    throw new UnknownMcpToolError(name);
  }

  if (!isPlainRecord(args)) {
    return staticToolError(`Invalid arguments for ${definition.name}: expected a JSON object`);
  }

  try {
    assertAllowedKeys(args, Object.keys(definition.inputSchema.properties), name);

    if (name === 'start_crawl' && args.confirm !== true) {
      return staticToolError(
        'Explicit operator spend confirmation required (confirm: true). Run preview_start first, review the indicative cost estimate with the operator, and re-run start_crawl with confirm: true after approval. No checkpoint was changed or provider called.',
      );
    }
    if (name === 'resume_crawl' && args.confirm !== true) {
      return staticToolError(
        'Explicit operator spend confirmation required (confirm: true). Run preview_resume first, review the indicative cost estimate with the operator, and re-run resume_crawl with confirm: true after approval. No checkpoint was changed or provider called.',
      );
    }
    if (name === 'enrich_places' && args.webSearch === true && args.confirm !== true) {
      return staticToolError(
        'Explicit operator spend confirmation required (confirm: true) for paid Bright Data SERP web search ($1.50/1,000 requests). Run preview_enrich first, review the indicative cost estimate with the operator, and re-run enrich_places with confirm: true after approval. No checkpoint was changed or provider called.',
      );
    }

    if (definition.name === 'list_website_candidates') {
      const options = buildListWebsiteCandidatesOptions(args);
      const listFn = deps?.listWebsiteCandidates ?? defaultListWebsiteCandidates;
      const result = listFn(options);
      return structuredToolSuccess(result as unknown as Record<string, unknown>);
    }

    if (definition.name === 'record_website_evidence') {
      const options = buildRecordWebsiteEvidenceOptions(args);
      const recordFn = deps?.recordWebsiteEvidence ?? defaultRecordWebsiteEvidence;
      const result = await recordFn(options);
      return structuredToolSuccess(result as unknown as Record<string, unknown>);
    }

    if (definition.name === 'get_website_pages') {
      const options = buildGetWebsitePagesOptions(args);
      const getPagesFn = deps?.getWebsitePages ?? defaultGetWebsitePages;
      const result = getPagesFn(options);
      return structuredToolSuccess(result as unknown as Record<string, unknown>);
    }

    let argv: string[];
    let exportFormat: 'json' | 'jsonl' | 'csv' | undefined;

    switch (definition.name) {
      case 'lookup_location':
        argv = buildLocationArgv(args);
        break;
      case 'preview_start':
        argv = buildStartArgv(args, 'preview');
        break;
      case 'start_crawl':
        argv = buildStartArgv(args, 'confirm');
        break;
      case 'preview_resume':
        argv = buildResumeArgv(args, 'preview');
        break;
      case 'resume_crawl':
        argv = buildResumeArgv(args, 'confirm');
        break;
      case 'crawl_status':
        argv = ['status', '--checkpoint', requireNonEmptyString(args, 'checkpoint')];
        break;
      case 'cancel_crawl':
        argv = ['cancel', '--checkpoint', requireNonEmptyString(args, 'checkpoint')];
        break;
      case 'export_results': {
        const built = buildExportArgv(args);
        argv = built.argv;
        exportFormat = built.format;
        break;
      }
      case 'preview_enrich':
        argv = buildEnrichArgv(args, 'preview');
        break;
      case 'enrich_places':
        argv = buildEnrichArgv(args, 'execute');
        break;
      case 'harvest_websites':
        argv = buildHarvestArgv(args);
        break;
    }

    let stdout = '';
    let stderr = '';
    const io: CliIo = {
      stdout: chunk => { stdout += chunk; },
      stderr: chunk => { stderr += chunk; },
    };
    const runCliFn = deps?.runCli ?? defaultRunCli;
    const library = deps?.library ?? DEFAULT_LIBRARY;

    const exitCode = await runCliFn(argv, library, io);
    if (exitCode !== 0) {
      if (definition.name === 'enrich_places') {
        const trimmedOut = stdout.trim();
        if (trimmedOut) {
          try {
            const parsed: unknown = JSON.parse(trimmedOut);
            if (
              isPlainRecord(parsed)
              && isPlainRecord(parsed.summary)
              && parsed.summary.stoppedByLimit === 'provider_error'
            ) {
              const message = stderr.trim() || 'Enrichment stopped due to SERP provider error. Partial progress was saved.';
              return {
                isError: true,
                content: [{ type: 'text', text: scrubSecret(message) }],
                structuredContent: parsed,
              };
            }
          } catch {
            // Fall through to standard toolError when stdout is not valid JSON
          }
        }
      }
      const errorText = stderr.trim() || stdout.trim() || `CLI exited with code ${exitCode}`;
      return toolError(errorText);
    }

    if (definition.name === 'export_results' && (exportFormat === 'jsonl' || exportFormat === 'csv')) {
      let summary: unknown;
      try {
        summary = JSON.parse(stderr.trim());
      } catch {
        return toolError(`Failed to parse export_summary JSON from stderr for format "${exportFormat}"`);
      }
      const shaped: Record<string, unknown> = {
        format: exportFormat,
        content: stdout,
        summary,
      };
      return {
        content: [{ type: 'text', text: JSON.stringify(shaped, null, 2) }],
        structuredContent: shaped,
      };
    }

    const trimmedStdout = stdout.trim();
    if (!trimmedStdout) {
      return { content: [{ type: 'text', text: '' }] };
    }
    try {
      const parsed: unknown = JSON.parse(trimmedStdout);
      if (isPlainRecord(parsed)) {
        return {
          content: [{ type: 'text', text: JSON.stringify(parsed, null, 2) }],
          structuredContent: parsed,
        };
      }
      return { content: [{ type: 'text', text: JSON.stringify(parsed, null, 2) }] };
    } catch {
      return { content: [{ type: 'text', text: scrubSecret(trimmedStdout) }] };
    }
  } catch (error) {
    if (error instanceof UnknownMcpToolError) throw error;
    if (error instanceof ValidationError && error.isStatic) {
      return staticToolError(error.message);
    }
    return toolError(error instanceof Error ? error.message : String(error));
  }
}
