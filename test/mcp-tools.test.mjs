import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  admitNextCell,
  applyDiscoveryResult,
  createTraversal,
  observeKnownId,
  reserveSubmission,
  validateGeometry,
} from '../dist/index.js';
import { DurableState } from '../dist/durable-state.js';
import { MAPS_DATASET } from '../dist/bright-data-mapping.js';
import { runCli } from '../dist/cli.js';
import { MAX_TIMER_MILLISECONDS } from '../dist/durable-bright-data-submission.js';
import { listWebsiteCandidates, previewEnrich, enrichCheckpoint, recordWebsiteEvidence } from '../dist/enrichment.js';
import * as mcpTools from '../dist/mcp-tools.js';
const { callMcpTool, listMcpTools, UnknownMcpToolError } = mcpTools;
import { cancelCheckpoint, exportResults, resume, start, status } from '../dist/operator.js';

const EXPECTED_TOOL_NAMES = [
  'lookup_location',
  'preview_start',
  'start_crawl',
  'preview_resume',
  'resume_crawl',
  'crawl_status',
  'cancel_crawl',
  'export_results',
  'list_website_candidates',
  'record_website_evidence',
  'preview_enrich',
  'enrich_places',
  'harvest_websites',
  'get_website_pages',
];

const PROVIDER_BINDING = {
  version: 2,
  mode: 'bright-data',
  keyword: 'coffee',
  country: 'GB',
  zoom: 14,
  limitPerInput: 20,
};

async function withTempDirAsync(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-tools-'));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function createLocationFixture(dir) {
  const fixturePath = join(dir, 'location-fixture.json');
  writeFileSync(
    fixturePath,
    JSON.stringify({
      attribution: 'Synthetic location source',
      candidates: [
        { label: 'York, England', country: 'GB', latitude: 53.9591, longitude: -1.0815 },
        { label: 'Yorkshire, England', country: 'GB', latitude: 54.0, longitude: -1.1 },
      ],
    }),
  );
  return fixturePath;
}

function createProviderCheckpoint(dir, cellCandidates = []) {
  const checkpoint = join(dir, 'crawl.db');
  let state = createTraversal(
    validateGeometry({
      seed: { latitude: 0, longitude: 0 },
      spacing: 100,
      area: { type: 'bbox', south: -1, north: 1, west: -1, east: 1 },
    }),
    { cells: Math.max(5, cellCandidates.length + 2), submissions: Math.max(2, cellCandidates.length + 1), activeTime: 60000 },
  );
  for (let index = 0; index < cellCandidates.length; index++) {
    const key = state.queue[0];
    state = reserveSubmission(admitNextCell(state), key);
    const id = `snap-${index + 1}`;
    state = {
      ...state,
      attempts: state.attempts.map(a =>
        a.cellKey === key && a.status === 'reserved' ? { ...a, status: 'dispatched', knownId: id } : a,
      ),
    };
    state = observeKnownId(state, key, id, 0);
    state = applyDiscoveryResult(state, key, { status: 'success', candidates: cellCandidates[index] });
  }
  DurableState.createBound(checkpoint, PROVIDER_BINDING, state);
  return checkpoint;
}

function baseStartArgs(checkpoint) {
  return {
    checkpoint,
    account: 'ops-test',
    keyword: 'coffee',
    country: 'GB',
    zoom: 14,
    limitPerInput: 20,
    lat: 53.9591,
    lon: -1.0815,
    spacingMeters: 500,
    radiusMeters: 1000,
    cells: 3,
    submissions: 3,
    activeMs: 60000,
  };
}

test('listMcpTools returns all 14 expected tools', () => {
  const tools = listMcpTools();
  assert.deepEqual(
    tools.map(t => t.name),
    EXPECTED_TOOL_NAMES,
  );
});

function assertNoOneOfAnyOf(node, path) {
  if (!node || typeof node !== 'object') return;
  assert.equal('oneOf' in node, false, `${path} must not use oneOf`);
  assert.equal('anyOf' in node, false, `${path} must not use anyOf`);
  for (const [key, value] of Object.entries(node)) {
    assertNoOneOfAnyOf(value, `${path}.${key}`);
  }
}

test('listMcpTools schemas enforce additionalProperties: false (including bbox and entries.items) and omit oneOf/anyOf everywhere', () => {
  const tools = listMcpTools();
  assert.equal(tools.length, 14);
  for (const tool of tools) {
    assert.equal(tool.inputSchema.type, 'object', `${tool.name} schema must be object`);
    assert.equal(tool.inputSchema.additionalProperties, false, `${tool.name} must forbid additionalProperties`);
    assertNoOneOfAnyOf(tool.inputSchema, `${tool.name}.inputSchema`);
  }
  for (const name of ['preview_start', 'start_crawl']) {
    const tool = tools.find(t => t.name === name);
    assert.ok(tool, `${name} must exist`);
    assert.ok(tool.inputSchema.properties.radiusMeters, `${name} must expose optional radiusMeters`);
    assert.ok(tool.inputSchema.properties.bbox, `${name} must expose optional bbox`);
    assert.equal(tool.inputSchema.properties.bbox.additionalProperties, false, `${name}.bbox must forbid additionalProperties`);
    assert.equal(tool.inputSchema.required?.includes('radiusMeters') ?? false, false);
    assert.equal(tool.inputSchema.required?.includes('bbox') ?? false, false);
  }
  const recordTool = tools.find(t => t.name === 'record_website_evidence');
  assert.ok(recordTool, 'record_website_evidence must exist');
  assert.equal(
    recordTool.inputSchema.properties.entries?.items?.additionalProperties,
    false,
    'record_website_evidence.entries.items must forbid additionalProperties',
  );
  const enrichTool = tools.find(t => t.name === 'enrich_places');
  assert.ok(enrichTool, 'enrich_places must exist');
  assert.ok(enrichTool.inputSchema.properties.confirm, 'enrich_places must expose optional confirm');
  assert.equal(
    enrichTool.inputSchema.required?.includes('confirm') ?? false,
    false,
    'enrich_places must omit confirm from required so omitted confirm returns explicit refusal',
  );
});

test('listMcpTools exposes expected MCP annotations and cancel_crawl remote-job warning', () => {
  const tools = listMcpTools();
  assert.equal(tools.length, 14);
  const byName = new Map(tools.map(t => [t.name, t]));

  assert.deepEqual(byName.get('lookup_location').annotations, {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  });
  for (const roLocal of [
    'preview_start',
    'preview_resume',
    'crawl_status',
    'export_results',
    'list_website_candidates',
    'preview_enrich',
    'get_website_pages',
  ]) {
    assert.deepEqual(byName.get(roLocal).annotations, {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    }, `${roLocal} annotations`);
  }
  for (const paid of ['start_crawl', 'resume_crawl', 'enrich_places']) {
    assert.deepEqual(byName.get(paid).annotations, {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    }, `${paid} annotations`);
  }
  assert.deepEqual(byName.get('cancel_crawl').annotations, {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  });
  assert.deepEqual(byName.get('record_website_evidence').annotations, {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  });
  assert.deepEqual(byName.get('harvest_websites').annotations, {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  });
  assert.match(byName.get('cancel_crawl').description, /remote.*not cancel|does not cancel.*remote|not cancelled/i);
});

test('callMcpTool throws UnknownMcpToolError for unknown tool names', async () => {
  await assert.rejects(
    () => callMcpTool('not_a_real_tool', {}),
    error => error instanceof UnknownMcpToolError && error.toolName === 'not_a_real_tool' && error.code === 'UNKNOWN_MCP_TOOL',
  );
});

test('lookup_location with synthetic fixture and omitted select runs non-interactively with --json', async () => {
  await withTempDirAsync(async dir => {
    const fixture = createLocationFixture(dir);
    const result = await callMcpTool('lookup_location', {
      text: 'York',
      country: 'GB',
      fixture,
    });
    assert.notEqual(result.isError, true);
    assert.equal(result.structuredContent?.country, 'GB');
    assert.equal(result.structuredContent?.attribution, 'Synthetic location source');
    assert.equal(result.structuredContent?.candidates?.length, 2);
    assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
  });
});

test('lookup_location with explicit select returns the selected candidate non-interactively', async () => {
  await withTempDirAsync(async dir => {
    const fixture = createLocationFixture(dir);
    const result = await callMcpTool('lookup_location', {
      text: 'York',
      country: 'GB',
      fixture,
      select: 1,
    });
    assert.notEqual(result.isError, true);
    assert.deepEqual(result.structuredContent, {
      country: 'GB',
      latitude: 53.9591,
      longitude: -1.0815,
      label: 'York, England',
      attribution: 'Synthetic location source',
    });
  });
});

test('preview_start with radiusMeters returns indicative estimate without credentials or checkpoint creation', async () => {
  await withTempDirAsync(async dir => {
    const checkpoint = join(dir, 'not-created.db');
    const result = await callMcpTool('preview_start', baseStartArgs(checkpoint));
    assert.notEqual(result.isError, true);
    assert.equal(result.structuredContent?.kind, 'preview');
    assert.equal(result.structuredContent?.authorization, 'not-authorized');
    assert.equal(result.structuredContent?.estimate?.currency, 'USD');
    assert.equal(result.structuredContent?.estimate?.maxNewRecords, 60);
    assert.equal(existsSync(checkpoint), false, 'preview_start must not create checkpoint file');
  });
});

test('preview_start with bbox returns indicative estimate without credentials or checkpoint creation', async () => {
  await withTempDirAsync(async dir => {
    const checkpoint = join(dir, 'not-created-bbox.db');
    const { radiusMeters: _omitted, ...rest } = baseStartArgs(checkpoint);
    const result = await callMcpTool('preview_start', {
      ...rest,
      bbox: { south: 53.9, north: 54.0, west: -1.15, east: -1.0 },
    });
    assert.notEqual(result.isError, true);
    assert.equal(result.structuredContent?.kind, 'preview');
    assert.equal(result.structuredContent?.invocation?.geometry?.area?.type, 'bbox');
    assert.equal(result.structuredContent?.estimate?.currency, 'USD');
    assert.equal(existsSync(checkpoint), false, 'preview_start with bbox must not create checkpoint file');
  });
});

test('preview_resume against a real provider-bound SQLite checkpoint returns read-only resume preview', async () => {
  await withTempDirAsync(async dir => {
    const checkpoint = createProviderCheckpoint(dir);
    const result = await callMcpTool('preview_resume', {
      checkpoint,
      account: 'ops-test',
      submissions: 5,
    });
    assert.notEqual(result.isError, true);
    assert.equal(result.structuredContent?.kind, 'preview');
    assert.equal(result.structuredContent?.invocation?.operation, 'resume');
    assert.equal(result.structuredContent?.resume?.authorization, 'not-authorized');
    assert.equal(result.structuredContent?.invocation?.limits?.submissions, 5);
  });
});

test('crawl_status against a real SQLite checkpoint returns projected operator status', async () => {
  await withTempDirAsync(async dir => {
    const checkpoint = createProviderCheckpoint(dir);
    const result = await callMcpTool('crawl_status', { checkpoint });
    assert.notEqual(result.isError, true);
    assert.equal(result.structuredContent?.version, 1);
    assert.equal(result.structuredContent?.state, 'idle');
    assert.equal(result.structuredContent?.coverage?.exhaustive, false);
  });
});

test('cancel_crawl against a real SQLite checkpoint marks it cancelled', async () => {
  await withTempDirAsync(async dir => {
    const checkpoint = createProviderCheckpoint(dir);
    const result = await callMcpTool('cancel_crawl', { checkpoint });
    assert.notEqual(result.isError, true);
    assert.equal(result.structuredContent?.version, 1);
    assert.equal(result.structuredContent?.command, 'cancel');
    assert.equal(result.structuredContent?.status?.state, 'cancelled');
  });
});

test('export_results format json with insideOnly and dedupe returns parsed v2 export JSON', async () => {
  await withTempDirAsync(async dir => {
    const checkpoint = createProviderCheckpoint(dir, [
      [
        { id: 'place:in', name: 'Inside Cafe', coordinate: { latitude: 0, longitude: 0 } },
        { id: 'place:out', name: 'Outside Cafe', coordinate: { latitude: 5, longitude: 5 } },
      ],
      [
        { id: 'place:in', name: 'Inside Cafe', coordinate: { latitude: 0, longitude: 0 } },
      ],
    ]);
    const result = await callMcpTool('export_results', {
      checkpoint,
      format: 'json',
      insideOnly: true,
      dedupe: true,
    });
    assert.notEqual(result.isError, true);
    assert.equal(result.structuredContent?.version, 2);
    assert.equal(result.structuredContent?.projection?.dedupe?.verifiedIdentity, false);
    assert.equal(result.structuredContent?.projection?.counts?.exportedObservations, 2);
    assert.equal(result.structuredContent?.projection?.counts?.uniqueProviderPlaceIds, 1);
  });
});

test('export_results format jsonl with insideOnly and dedupe returns { format, content, summary }', async () => {
  await withTempDirAsync(async dir => {
    const checkpoint = createProviderCheckpoint(dir, [
      [
        { id: 'place:in', name: 'Inside Cafe', coordinate: { latitude: 0, longitude: 0 } },
        { id: 'place:out', name: 'Outside Cafe', coordinate: { latitude: 5, longitude: 5 } },
      ],
    ]);
    const result = await callMcpTool('export_results', {
      checkpoint,
      format: 'jsonl',
      insideOnly: true,
      dedupe: true,
    });
    assert.notEqual(result.isError, true);
    assert.equal(result.structuredContent?.format, 'jsonl');
    assert.equal(typeof result.structuredContent?.content, 'string');
    const lines = result.structuredContent.content.trim().split('\n');
    assert.equal(lines.length, 1);
    assert.equal(JSON.parse(lines[0]).providerPlaceId, 'place:in');
    assert.equal(result.structuredContent?.summary?.type, 'export_summary');
    assert.equal(result.structuredContent?.summary?.projection?.dedupe?.verifiedIdentity, false);
    assert.ok(result.structuredContent?.summary?.projection?.counts);
    assert.ok(result.structuredContent?.summary?.projection?.caveats);
  });
});

test('export_results format csv with insideOnly and dedupe returns { format, content, summary }', async () => {
  await withTempDirAsync(async dir => {
    const checkpoint = createProviderCheckpoint(dir, [
      [
        { id: 'place:in', name: 'Inside Cafe', coordinate: { latitude: 0, longitude: 0 } },
        { id: 'place:out', name: 'Outside Cafe', coordinate: { latitude: 5, longitude: 5 } },
      ],
    ]);
    const result = await callMcpTool('export_results', {
      checkpoint,
      format: 'csv',
      insideOnly: true,
      dedupe: true,
    });
    assert.notEqual(result.isError, true);
    assert.equal(result.structuredContent?.format, 'csv');
    assert.match(result.structuredContent?.content, /^grouping,verifiedIdentity,providerPlaceId,/);
    assert.match(result.structuredContent?.content, /place:in/);
    assert.doesNotMatch(result.structuredContent?.content, /place:out/);
    assert.equal(result.structuredContent?.summary?.type, 'export_summary');
    assert.equal(result.structuredContent?.summary?.projection?.dedupe?.verifiedIdentity, false);
    assert.ok(result.structuredContent?.summary?.projection?.counts);
    assert.ok(result.structuredContent?.summary?.projection?.caveats);
  });
});

test('start_crawl with omitted confirm fails closed with preview_start guidance and never invokes runCli', async () => {
  let cliCalls = 0;
  const spyRunCli = async () => {
    cliCalls++;
    return 0;
  };
  const result = await callMcpTool('start_crawl', baseStartArgs('/tmp/never.db'), { runCli: spyRunCli });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /preview_start/);
  assert.equal(cliCalls, 0);
});

test('start_crawl with confirm: false fails closed with preview_start guidance and never invokes runCli', async () => {
  let cliCalls = 0;
  const spyRunCli = async () => {
    cliCalls++;
    return 0;
  };
  const result = await callMcpTool(
    'start_crawl',
    { ...baseStartArgs('/tmp/never.db'), confirm: false },
    { runCli: spyRunCli },
  );
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /preview_start/);
  assert.equal(cliCalls, 0);
});

test('resume_crawl with omitted confirm or confirm: false fails closed with preview_resume guidance and never invokes runCli', async () => {
  let cliCalls = 0;
  const spyRunCli = async () => {
    cliCalls++;
    return 0;
  };
  for (const args of [
    { checkpoint: '/tmp/never.db', account: 'ops-test' },
    { checkpoint: '/tmp/never.db', account: 'ops-test', confirm: false },
  ]) {
    const result = await callMcpTool('resume_crawl', args, { runCli: spyRunCli });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /preview_resume/);
  }
  assert.equal(cliCalls, 0);
});

test('start_crawl with confirm: true and missing BRIGHT_DATA_API_KEY fails closed via real runCli', async () => {
  const savedKey = process.env.BRIGHT_DATA_API_KEY;
  delete process.env.BRIGHT_DATA_API_KEY;
  try {
    await withTempDirAsync(async dir => {
      const checkpoint = join(dir, 'no-key.db');
      const result = await callMcpTool('start_crawl', {
        ...baseStartArgs(checkpoint),
        confirm: true,
      });
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, /BRIGHT_DATA_API_KEY/);
      assert.equal(existsSync(checkpoint), false, 'missing API key must not create checkpoint');
    });
  } finally {
    if (savedKey === undefined) delete process.env.BRIGHT_DATA_API_KEY;
    else process.env.BRIGHT_DATA_API_KEY = savedKey;
  }
});

test('resume_crawl with confirm: true and missing BRIGHT_DATA_API_KEY fails closed via real runCli', async () => {
  const savedKey = process.env.BRIGHT_DATA_API_KEY;
  delete process.env.BRIGHT_DATA_API_KEY;
  try {
    await withTempDirAsync(async dir => {
      const checkpoint = createProviderCheckpoint(dir);
      const result = await callMcpTool('resume_crawl', {
        checkpoint,
        account: 'ops-test',
        submissions: 5,
        confirm: true,
      });
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, /BRIGHT_DATA_API_KEY/);
    });
  } finally {
    if (savedKey === undefined) delete process.env.BRIGHT_DATA_API_KEY;
    else process.env.BRIGHT_DATA_API_KEY = savedKey;
  }
});

test('static spend-gate refusals do not read or scrub against process.env.BRIGHT_DATA_API_KEY', async () => {
  const savedKey = process.env.BRIGHT_DATA_API_KEY;
  try {
    process.env.BRIGHT_DATA_API_KEY = 'preview_start';
    const startRefusal = await callMcpTool('start_crawl', baseStartArgs('/tmp/never.db'));
    assert.equal(startRefusal.isError, true);
    assert.match(startRefusal.content[0].text, /preview_start/);
    assert.doesNotMatch(startRefusal.content[0].text, /\[REDACTED\]/);

    process.env.BRIGHT_DATA_API_KEY = 'preview_resume';
    const resumeRefusal = await callMcpTool('resume_crawl', { checkpoint: '/tmp/never.db', account: 'ops-test' });
    assert.equal(resumeRefusal.isError, true);
    assert.match(resumeRefusal.content[0].text, /preview_resume/);
    assert.doesNotMatch(resumeRefusal.content[0].text, /\[REDACTED\]/);
  } finally {
    if (savedKey === undefined) delete process.env.BRIGHT_DATA_API_KEY;
    else process.env.BRIGHT_DATA_API_KEY = savedKey;
  }
});

test('start_crawl with confirm: true invokes injected runCli with exact argv and parses structured output', async () => {
  const recordedArgvs = [];
  const spyRunCli = async (argv, _lib, io) => {
    recordedArgvs.push(argv);
    io.stdout(
      `${JSON.stringify({
        version: 1,
        command: 'start',
        status: { version: 1, state: 'idle', headline: 'ready' },
        reason: 'exhausted',
        nextStep: 'Crawl exhausted; export results locally with export or inspect with status.',
      })}\n`,
    );
    return 0;
  };

  const withoutWait = await callMcpTool(
    'start_crawl',
    { ...baseStartArgs('/tmp/start.db'), confirm: true },
    { runCli: spyRunCli },
  );
  const withWait = await callMcpTool(
    'start_crawl',
    { ...baseStartArgs('/tmp/start.db'), confirm: true, wait: true },
    { runCli: spyRunCli },
  );

  assert.equal(recordedArgvs.length, 2);
  assert.deepEqual(recordedArgvs[0], [
    'start',
    '--provider', 'bright-data',
    '--account', 'ops-test',
    '--dataset', MAPS_DATASET,
    '--keyword', 'coffee',
    '--country', 'GB',
    '--zoom', '14',
    '--limit-per-input', '20',
    '--checkpoint', '/tmp/start.db',
    '--lat', '53.9591',
    '--lon', '-1.0815',
    '--spacing-m', '500',
    '--radius-m', '1000',
    '--cells', '3',
    '--submissions', '3',
    '--active-ms', '60000',
    '--confirm',
  ]);
  assert.deepEqual(recordedArgvs[1], [...recordedArgvs[0], '--wait', '--max-wait-ms', '90000']);

  assert.notEqual(withoutWait.isError, true);
  assert.equal(withoutWait.structuredContent?.version, 1);
  assert.equal(withoutWait.structuredContent?.command, 'start');
  assert.equal(withoutWait.structuredContent?.reason, 'exhausted');
  assert.match(withoutWait.structuredContent?.nextStep, /export/);
  assert.notEqual(withWait.isError, true);
});

test('resume_crawl with confirm: true invokes injected runCli with exact argv and parses structured output', async () => {
  const recordedArgvs = [];
  const spyRunCli = async (argv, _lib, io) => {
    recordedArgvs.push(argv);
    io.stdout(
      `${JSON.stringify({
        version: 1,
        command: 'resume',
        status: { version: 1, state: 'idle', headline: 'submissions' },
        reason: 'submission-limit',
        nextStep: 'Submission limit reached; export results locally with export, or resume with a higher --submissions limit after preview and approval.',
      })}\n`,
    );
    return 0;
  };

  const withoutWait = await callMcpTool(
    'resume_crawl',
    { checkpoint: '/tmp/resume.db', account: 'ops-test', submissions: 5, confirm: true },
    { runCli: spyRunCli },
  );
  const withWait = await callMcpTool(
    'resume_crawl',
    { checkpoint: '/tmp/resume.db', account: 'ops-test', cells: 10, submissions: 5, activeMs: 120000, wait: true, confirm: true },
    { runCli: spyRunCli },
  );

  assert.equal(recordedArgvs.length, 2);
  assert.deepEqual(recordedArgvs[0], [
    'resume',
    '--provider', 'bright-data',
    '--account', 'ops-test',
    '--dataset', MAPS_DATASET,
    '--checkpoint', '/tmp/resume.db',
    '--submissions', '5',
    '--confirm',
  ]);
  assert.deepEqual(recordedArgvs[1], [
    'resume',
    '--provider', 'bright-data',
    '--account', 'ops-test',
    '--dataset', MAPS_DATASET,
    '--checkpoint', '/tmp/resume.db',
    '--cells', '10',
    '--submissions', '5',
    '--active-ms', '120000',
    '--confirm',
    '--wait',
    '--max-wait-ms', '90000',
  ]);

  assert.notEqual(withoutWait.isError, true);
  assert.equal(withoutWait.structuredContent?.command, 'resume');
  assert.equal(withoutWait.structuredContent?.reason, 'submission-limit');
  assert.notEqual(withWait.isError, true);
});

test('non-zero exit code from runCli maps to isError: true with non-JSON stderr handled gracefully', async () => {
  const spyRunCli = async (_argv, _lib, io) => {
    io.stderr('Plain text CLI failure: checkpoint missing\n');
    return 1;
  };
  const result = await callMcpTool('crawl_status', { checkpoint: '/tmp/missing.db' }, { runCli: spyRunCli });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /Plain text CLI failure: checkpoint missing/);
});

test('unknown keys are rejected with isError: true', async () => {
  const result = await callMcpTool('crawl_status', {
    checkpoint: '/tmp/a.db',
    unexpectedKey: true,
  });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /unexpectedKey|unknown/i);
});

test('invalid types and ranges (zoom, limitPerInput, non-finite numbers) are rejected with isError: true', async () => {
  for (const patch of [
    { zoom: 22 },
    { zoom: -1 },
    { zoom: 14.5 },
    { limitPerInput: 0 },
    { limitPerInput: 201 },
    { lat: Number.NaN },
    { spacingMeters: Number.POSITIVE_INFINITY },
    { radiusMeters: 0 },
  ]) {
    const result = await callMcpTool('preview_start', { ...baseStartArgs('/tmp/a.db'), ...patch });
    assert.equal(result.isError, true, `expected rejection for ${JSON.stringify(patch)}`);
  }
});

test('radiusMeters and bbox exclusivity rejects both provided and neither provided', async () => {
  const { radiusMeters: _omitted, ...neither } = baseStartArgs('/tmp/a.db');
  const neitherResult = await callMcpTool('preview_start', neither);
  assert.equal(neitherResult.isError, true);
  assert.match(neitherResult.content[0].text, /radiusMeters.*bbox|exactly one/i);

  const bothResult = await callMcpTool('preview_start', {
    ...baseStartArgs('/tmp/a.db'),
    bbox: { south: 53.9, north: 54.0, west: -1.15, east: -1.0 },
  });
  assert.equal(bothResult.isError, true);
  assert.match(bothResult.content[0].text, /radiusMeters.*bbox|exactly one/i);
});

test('defensive BRIGHT_DATA_API_KEY scrubbing strips literal secret including regex metacharacters from error text', async () => {
  const savedKey = process.env.BRIGHT_DATA_API_KEY;
  const trickySecret = 'bd_secret.$+*[a-z](foo)?\\bar';
  process.env.BRIGHT_DATA_API_KEY = trickySecret;
  try {
    const spyRunCli = async (_argv, _lib, io) => {
      io.stderr(`Provider error: auth failed with ${trickySecret} and again ${trickySecret}\n`);
      return 1;
    };
    const result = await callMcpTool('crawl_status', { checkpoint: '/tmp/a.db' }, { runCli: spyRunCli });
    assert.equal(result.isError, true);
    assert.equal(result.content[0].text.includes(trickySecret), false, 'secret must be scrubbed');
    assert.match(result.content[0].text, /Provider error: auth failed with \[REDACTED\] and again \[REDACTED\]/);
  } finally {
    if (savedKey === undefined) delete process.env.BRIGHT_DATA_API_KEY;
    else process.env.BRIGHT_DATA_API_KEY = savedKey;
  }
});

test('listMcpTools documents known-snapshot recovery vs blocked fail-closed semantics on preview_resume and resume_crawl', () => {
  const tools = new Map(listMcpTools().map(t => [t.name, t]));
  assert.match(tools.get('preview_resume').description, /known-snapshot/i);
  assert.match(tools.get('preview_resume').description, /blocked/i);
  assert.match(tools.get('resume_crawl').description, /known-snapshot/i);
  assert.match(tools.get('resume_crawl').description, /blocked/i);
});

function createCrashedProviderCheckpoint(dir, attempt) {
  const checkpoint = join(dir, 'crashed.db');
  const base = createTraversal(
    validateGeometry({
      seed: { latitude: 51, longitude: -1 },
      spacing: 500,
      area: { type: 'radius', radius: 1000 },
    }),
    { cells: 3, submissions: 2, activeTime: 10000 },
  );
  const state = {
    ...base,
    queue: [],
    admitted: ['0,0'],
    submissions: 1,
    activeInterval: true,
    cells: { '0,0': { outcome: 'running' } },
    attempts: [attempt],
  };
  DurableState.createBound(checkpoint, PROVIDER_BINDING, state);
  return checkpoint;
}

test('MCP preview_resume, resume_crawl, and crawl_status parity for known-snapshot post-crash recovery', async () => {
  const savedKey = process.env.BRIGHT_DATA_API_KEY;
  const savedFetch = globalThis.fetch;
  const calls = [];
  try {
    await withTempDirAsync(async dir => {
      const checkpoint = createCrashedProviderCheckpoint(dir, {
        id: 'work:0,0:attempt:0',
        workId: 'work:0,0',
        cellKey: '0,0',
        status: 'observing',
        knownId: 'snap-0-0',
      });

      const beforeStatus = await callMcpTool('crawl_status', { checkpoint });
      assert.notEqual(beforeStatus.isError, true);
      assert.equal(beforeStatus.structuredContent?.state, 'potentially_interrupted');
      assert.ok(beforeStatus.structuredContent?.conditions?.includes('recovery_pending'));

      delete process.env.BRIGHT_DATA_API_KEY;
      const preview = await callMcpTool('preview_resume', { checkpoint, account: 'ops-test', wait: true });
      assert.notEqual(preview.isError, true);
      assert.equal(preview.structuredContent?.resume?.recovery, 'known-snapshot');

      process.env.BRIGHT_DATA_API_KEY = 'synthetic-key';
      globalThis.fetch = async (url, options = {}) => {
        const pathname = new URL(String(url)).pathname;
        calls.push([options.method ?? 'GET', pathname]);
        if (options.method === 'GET' && pathname === '/datasets/v3/progress/snap-0-0') {
          return new Response(JSON.stringify({ status: 'ready' }), { status: 200 });
        }
        if (options.method === 'GET' && pathname === '/datasets/v3/snapshot/snap-0-0') {
          return new Response(JSON.stringify([{ name: 'Seed Cafe', place_id: 'place-0-0', lat: 51, lon: -1 }]), { status: 200 });
        }
        if (options.method === 'POST' && pathname === '/datasets/v3/scrape') {
          return new Response(JSON.stringify({ snapshot_id: 'snap-neighbor-1' }), { status: 202 });
        }
        if (options.method === 'GET' && pathname === '/datasets/v3/progress/snap-neighbor-1') {
          return new Response(JSON.stringify({ status: 'ready' }), { status: 200 });
        }
        if (options.method === 'GET' && pathname === '/datasets/v3/snapshot/snap-neighbor-1') {
          return new Response(JSON.stringify([{ name: 'Neighbor Cafe', place_id: 'place-neighbor-1', lat: 51.001, lon: -1 }]), { status: 200 });
        }
        throw new Error(`Unexpected fetch: ${options.method} ${pathname}`);
      };

      const resumed = await callMcpTool('resume_crawl', {
        checkpoint,
        account: 'ops-test',
        wait: true,
        confirm: true,
      });
      assert.notEqual(resumed.isError, true);
      assert.equal(resumed.structuredContent?.command, 'resume');
      assert.equal(resumed.structuredContent?.reason, 'submission-limit');
      assert.equal(resumed.structuredContent?.status?.state, 'idle');
      assert.deepEqual(calls, [
        ['GET', '/datasets/v3/progress/snap-0-0'],
        ['GET', '/datasets/v3/snapshot/snap-0-0'],
        ['POST', '/datasets/v3/scrape'],
        ['GET', '/datasets/v3/progress/snap-neighbor-1'],
        ['GET', '/datasets/v3/snapshot/snap-neighbor-1'],
      ]);

      const afterStatus = await callMcpTool('crawl_status', { checkpoint });
      assert.notEqual(afterStatus.isError, true);
      assert.equal(afterStatus.structuredContent?.state, 'idle');
      assert.equal(afterStatus.structuredContent?.conditions?.includes('recovery_pending'), false);
    });
  } finally {
    globalThis.fetch = savedFetch;
    if (savedKey === undefined) delete process.env.BRIGHT_DATA_API_KEY;
    else process.env.BRIGHT_DATA_API_KEY = savedKey;
  }
});

test('MCP preview_resume, resume_crawl, and crawl_status parity for pre-ID fail-closed crash', async () => {
  const savedKey = process.env.BRIGHT_DATA_API_KEY;
  const savedFetch = globalThis.fetch;
  const calls = [];
  try {
    await withTempDirAsync(async dir => {
      const checkpoint = createCrashedProviderCheckpoint(dir, {
        id: 'work:0,0:attempt:0',
        workId: 'work:0,0',
        cellKey: '0,0',
        status: 'dispatched',
      });

      delete process.env.BRIGHT_DATA_API_KEY;
      const preview = await callMcpTool('preview_resume', { checkpoint, account: 'ops-test', wait: true });
      assert.notEqual(preview.isError, true);
      assert.equal(preview.structuredContent?.resume?.recovery, 'blocked');

      process.env.BRIGHT_DATA_API_KEY = 'synthetic-key';
      globalThis.fetch = async (url, options = {}) => {
        calls.push([options.method ?? 'GET', new URL(String(url)).pathname]);
        throw new Error('Unexpected network call on pre-ID fail-closed crash');
      };

      const resumed = await callMcpTool('resume_crawl', {
        checkpoint,
        account: 'ops-test',
        wait: true,
        confirm: true,
      });
      assert.notEqual(resumed.isError, true);
      assert.equal(resumed.structuredContent?.command, 'resume');
      assert.equal(resumed.structuredContent?.reason, 'unavailable');
      assert.equal(resumed.structuredContent?.status?.state, 'potentially_interrupted');
      assert.ok(resumed.structuredContent?.status?.conditions?.includes('recovery_pending'));
      assert.equal(calls.length, 0);

      const afterStatus = await callMcpTool('crawl_status', { checkpoint });
      assert.notEqual(afterStatus.isError, true);
      assert.equal(afterStatus.structuredContent?.state, 'potentially_interrupted');
      assert.ok(afterStatus.structuredContent?.conditions?.includes('recovery_pending'));
    });
  } finally {
    globalThis.fetch = savedFetch;
    if (savedKey === undefined) delete process.env.BRIGHT_DATA_API_KEY;
    else process.env.BRIGHT_DATA_API_KEY = savedKey;
  }
});

test('listMcpTools exposes optional pollIntervalMs (integer 1..2147483647) on start and resume tools', () => {
  const tools = new Map(listMcpTools().map(t => [t.name, t]));
  for (const name of ['preview_start', 'start_crawl', 'preview_resume', 'resume_crawl']) {
    const tool = tools.get(name);
    assert.ok(tool, `${name} must exist`);
    const prop = tool.inputSchema.properties.pollIntervalMs;
    assert.ok(prop, `${name} must expose pollIntervalMs`);
    assert.equal(prop.type, 'integer');
    assert.equal(prop.minimum, 1);
    assert.equal(prop.maximum, MAX_TIMER_MILLISECONDS);
    assert.equal(tool.inputSchema.required?.includes('pollIntervalMs') ?? false, false);
  }
});

test('preview_start and start_crawl forward --poll-interval-ms when wait is true', async () => {
  const recordedArgvs = [];
  const spyRunCli = async (argv, _lib, io) => {
    recordedArgvs.push(argv);
    io.stdout(`${JSON.stringify({ ok: true })}\n`);
    return 0;
  };
  const previewRes = await callMcpTool(
    'preview_start',
    { ...baseStartArgs('/tmp/start.db'), wait: true, pollIntervalMs: 250 },
    { runCli: spyRunCli },
  );
  const startRes = await callMcpTool(
    'start_crawl',
    { ...baseStartArgs('/tmp/start.db'), wait: true, pollIntervalMs: 250, confirm: true },
    { runCli: spyRunCli },
  );
  assert.notEqual(previewRes.isError, true, previewRes.content[0]?.text);
  assert.notEqual(startRes.isError, true, startRes.content[0]?.text);
  assert.equal(recordedArgvs.length, 2);
  assert.deepEqual(recordedArgvs[0].slice(-6), ['--preview', '--wait', '--poll-interval-ms', '250', '--max-wait-ms', '90000']);
  assert.deepEqual(recordedArgvs[1].slice(-6), ['--confirm', '--wait', '--poll-interval-ms', '250', '--max-wait-ms', '90000']);
});

test('preview_resume and resume_crawl forward --poll-interval-ms when wait is true', async () => {
  const recordedArgvs = [];
  const spyRunCli = async (argv, _lib, io) => {
    recordedArgvs.push(argv);
    io.stdout(`${JSON.stringify({ ok: true })}\n`);
    return 0;
  };
  const previewRes = await callMcpTool(
    'preview_resume',
    { checkpoint: '/tmp/resume.db', account: 'ops-test', wait: true, pollIntervalMs: 125 },
    { runCli: spyRunCli },
  );
  const resumeRes = await callMcpTool(
    'resume_crawl',
    { checkpoint: '/tmp/resume.db', account: 'ops-test', wait: true, pollIntervalMs: 125, confirm: true },
    { runCli: spyRunCli },
  );
  assert.notEqual(previewRes.isError, true, previewRes.content[0]?.text);
  assert.notEqual(resumeRes.isError, true, resumeRes.content[0]?.text);
  assert.equal(recordedArgvs.length, 2);
  assert.deepEqual(recordedArgvs[0].slice(-6), ['--preview', '--wait', '--poll-interval-ms', '125', '--max-wait-ms', '90000']);
  assert.deepEqual(recordedArgvs[1].slice(-6), ['--confirm', '--wait', '--poll-interval-ms', '125', '--max-wait-ms', '90000']);
});

test('MCP start and resume tools reject pollIntervalMs without wait: true and never invoke runCli', async () => {
  let cliCalls = 0;
  const spyRunCli = async () => {
    cliCalls++;
    return 0;
  };
  const cases = [
    ['preview_start', { ...baseStartArgs('/tmp/a.db'), pollIntervalMs: 250 }],
    ['preview_start', { ...baseStartArgs('/tmp/a.db'), wait: false, pollIntervalMs: 250 }],
    ['start_crawl', { ...baseStartArgs('/tmp/a.db'), confirm: true, pollIntervalMs: 250 }],
    ['preview_resume', { checkpoint: '/tmp/a.db', account: 'ops-test', pollIntervalMs: 250 }],
    ['preview_resume', { checkpoint: '/tmp/a.db', account: 'ops-test', wait: false, pollIntervalMs: 250 }],
    ['resume_crawl', { checkpoint: '/tmp/a.db', account: 'ops-test', confirm: true, pollIntervalMs: 250 }],
  ];
  for (const [toolName, args] of cases) {
    const res = await callMcpTool(toolName, args, { runCli: spyRunCli });
    assert.equal(res.isError, true, `${toolName} should fail`);
    assert.match(res.content[0].text, /pollIntervalMs.*wait/i, `${toolName}: ${res.content[0].text}`);
  }
  assert.equal(cliCalls, 0);
});

test('MCP start and resume tools reject invalid or out-of-range pollIntervalMs values and never invoke runCli', async () => {
  let cliCalls = 0;
  const spyRunCli = async () => {
    cliCalls++;
    return 0;
  };
  for (const invalid of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '100', MAX_TIMER_MILLISECONDS + 1]) {
    const startRes = await callMcpTool(
      'preview_start',
      { ...baseStartArgs('/tmp/a.db'), wait: true, pollIntervalMs: invalid },
      { runCli: spyRunCli },
    );
    assert.equal(startRes.isError, true, `preview_start should reject ${String(invalid)}`);
    assert.match(startRes.content[0].text, /Invalid "pollIntervalMs"/, `preview_start(${String(invalid)}): ${startRes.content[0].text}`);

    const resumeRes = await callMcpTool(
      'preview_resume',
      { checkpoint: '/tmp/a.db', account: 'ops-test', wait: true, pollIntervalMs: invalid },
      { runCli: spyRunCli },
    );
    assert.equal(resumeRes.isError, true, `preview_resume should reject ${String(invalid)}`);
    assert.match(resumeRes.content[0].text, /Invalid "pollIntervalMs"/, `preview_resume(${String(invalid)}): ${resumeRes.content[0].text}`);
  }
  assert.equal(cliCalls, 0);
});

test('end-to-end MCP preview_resume and resume_crawl promotes cellsBlocked FIFO (#22) and polls with custom pollIntervalMs 25ms (#14)', async () => {
  const savedKey = process.env.BRIGHT_DATA_API_KEY;
  const savedFetch = globalThis.fetch;
  const calls = [];
  let progressPolls = 0;
  try {
    await withTempDirAsync(async dir => {
      const checkpoint = join(dir, 'cells-blocked.db');
      let state = createTraversal(
        validateGeometry({
          seed: { latitude: 51, longitude: -1 },
          spacing: 500,
          area: { type: 'radius', radius: 1000 },
        }),
        { cells: 1, submissions: 2, activeTime: 2000 },
      );
      state = reserveSubmission(admitNextCell(state), '0,0');
      state = {
        ...state,
        attempts: state.attempts.map(a => ({ ...a, status: 'dispatched', knownId: 'snap-seed' })),
      };
      state = observeKnownId(state, '0,0', 'snap-seed', 0);
      state = applyDiscoveryResult(state, '0,0', {
        status: 'success',
        candidates: [{ id: 'place-seed', name: 'Seed Cafe', coordinate: { latitude: 51, longitude: -1 } }],
      });
      assert.deepEqual(state.queue, []);
      assert.ok(state.cellsBlocked && state.cellsBlocked.length > 0, 'seed neighbors should be recorded in cellsBlocked');
      DurableState.createBound(checkpoint, PROVIDER_BINDING, state);

      delete process.env.BRIGHT_DATA_API_KEY;
      const preview = await callMcpTool('preview_resume', {
        checkpoint,
        account: 'ops-test',
        cells: 2,
        wait: true,
        pollIntervalMs: 25,
      });
      assert.notEqual(preview.isError, true, preview.content[0]?.text);
      assert.equal(preview.structuredContent?.wait, true);
      assert.equal(preview.structuredContent?.pollIntervalMs, 25);
      assert.equal(preview.structuredContent?.invocation?.limits?.cells, 2);

      process.env.BRIGHT_DATA_API_KEY = 'synthetic-key';
      globalThis.fetch = async (url, options = {}) => {
        const pathname = new URL(String(url)).pathname;
        calls.push([options.method ?? 'GET', pathname]);
        if (options.method === 'POST' && pathname === '/datasets/v3/scrape') {
          return new Response(JSON.stringify({ snapshot_id: 'snap-promoted' }), { status: 202 });
        }
        if (options.method === 'GET' && pathname === '/datasets/v3/progress/snap-promoted') {
          progressPolls++;
          return new Response(JSON.stringify({ status: progressPolls === 1 ? 'running' : 'ready' }), { status: 200 });
        }
        if (options.method === 'GET' && pathname === '/datasets/v3/snapshot/snap-promoted') {
          return new Response(JSON.stringify([{ name: 'Promoted Cafe', place_id: 'place-promoted', lat: 51.0045, lon: -1 }]), { status: 200 });
        }
        throw new Error(`Unexpected fetch: ${options.method} ${pathname}`);
      };

      const started = Date.now();
      const resumed = await callMcpTool('resume_crawl', {
        checkpoint,
        account: 'ops-test',
        cells: 2,
        wait: true,
        pollIntervalMs: 25,
        confirm: true,
      });
      const elapsed = Date.now() - started;
      assert.notEqual(resumed.isError, true, resumed.content[0]?.text);
      assert.equal(resumed.structuredContent?.command, 'resume');
      assert.equal(resumed.structuredContent?.reason, 'submission-limit');
      assert.deepEqual(calls, [
        ['POST', '/datasets/v3/scrape'],
        ['GET', '/datasets/v3/progress/snap-promoted'],
        ['GET', '/datasets/v3/progress/snap-promoted'],
        ['GET', '/datasets/v3/snapshot/snap-promoted'],
      ]);
      assert.ok(elapsed < 4000, `expected < 4000 ms, took ${elapsed} ms`);

      const afterStatus = await callMcpTool('crawl_status', { checkpoint });
      assert.notEqual(afterStatus.isError, true);
      assert.equal(afterStatus.structuredContent?.counters?.submissions, 2);
      assert.equal(afterStatus.structuredContent?.counters?.admitted, 2);
    });
  } finally {
    globalThis.fetch = savedFetch;
    if (savedKey === undefined) delete process.env.BRIGHT_DATA_API_KEY;
    else process.env.BRIGHT_DATA_API_KEY = savedKey;
  }
});

test('preview_start and start_crawl remain coordinates-only with required lat/lon and preview_start keeps openWorldHint: false', () => {
  const tools = new Map(listMcpTools().map(t => [t.name, t]));
  const previewStart = tools.get('preview_start');
  const startCrawl = tools.get('start_crawl');

  assert.equal(previewStart.annotations.openWorldHint, false);
  for (const [name, tool] of [['preview_start', previewStart], ['start_crawl', startCrawl]]) {
    assert.ok(tool.inputSchema.required?.includes('lat'), `${name} must require lat`);
    assert.ok(tool.inputSchema.required?.includes('lon'), `${name} must require lon`);
    assert.equal('location' in tool.inputSchema.properties, false, `${name} must not accept text location input`);
    assert.equal('locationSelect' in tool.inputSchema.properties, false, `${name} must not accept locationSelect input`);
  }
});

test('lookup_location description documents composing resolved coordinates into preview_start and start_crawl', () => {
  const tools = new Map(listMcpTools().map(t => [t.name, t]));
  const description = tools.get('lookup_location').description;
  assert.match(description, /preview_start/);
  assert.match(description, /start_crawl/);
});

test('preview_start description documents coordinates-only contract and lookup_location composition', () => {
  const tools = new Map(listMcpTools().map(t => [t.name, t]));
  const description = tools.get('preview_start').description;
  assert.match(description, /lookup_location/);
  assert.match(description, /lat.*lon|coordinates/i);
});

test('start_crawl description documents coordinates-only contract and lookup_location composition', () => {
  const tools = new Map(listMcpTools().map(t => [t.name, t]));
  const description = tools.get('start_crawl').description;
  assert.match(description, /lookup_location/);
  assert.match(description, /lat.*lon|coordinates/i);
});

test('crawl_status preserves its tool name (no get_run_status alias) and documents M8 enrichment summary', () => {
  const tools = new Map(listMcpTools().map(t => [t.name, t]));
  assert.ok(tools.has('crawl_status'), 'crawl_status must exist');
  assert.equal(tools.has('get_run_status'), false, 'get_run_status must not be added');
  const description = tools.get('crawl_status').description;
  assert.match(description, /enrichment/i);
  assert.match(description, /export_results/);
});

test('export_results description documents M8 discovery-detail fields and website enrichment projections', () => {
  const tools = new Map(listMcpTools().map(t => [t.name, t]));
  const description = tools.get('export_results').description;
  assert.match(description, /websiteStatus|website[- ]enrichment/i);
  assert.match(description, /discovery[- ]detail|openHours|allCategories/i);
});

test('list_website_candidates validates arguments and invokes injected McpToolDeps override on valid input', async () => {
  const calls = [];
  const stubList = opts => {
    calls.push(opts);
    return { totalEligible: 1, returnedCount: 1, candidates: [] };
  };

  const invalidCases = [
    {},
    { checkpoint: '' },
    { checkpoint: '   ' },
    { checkpoint: '/tmp/a.db', insideOnly: 'true' },
    { checkpoint: '/tmp/a.db', maxPlaces: 0 },
    { checkpoint: '/tmp/a.db', maxPlaces: -1 },
    { checkpoint: '/tmp/a.db', maxPlaces: 1.5 },
    { checkpoint: '/tmp/a.db', maxPlaces: '20' },
    { checkpoint: '/tmp/a.db', unknownField: true },
  ];
  for (const args of invalidCases) {
    const res = await callMcpTool('list_website_candidates', args, { listWebsiteCandidates: stubList });
    assert.equal(res.isError, true, `expected rejection for ${JSON.stringify(args)}`);
  }
  assert.equal(calls.length, 0, 'invalid inputs must never invoke listWebsiteCandidates');

  const valid = await callMcpTool(
    'list_website_candidates',
    { checkpoint: '/tmp/a.db', insideOnly: true, maxPlaces: 5 },
    { listWebsiteCandidates: stubList },
  );
  assert.notEqual(valid.isError, true, valid.content[0]?.text);
  assert.deepEqual(calls, [{ checkpoint: '/tmp/a.db', insideOnly: true, maxPlaces: 5 }]);
  assert.deepEqual(valid.structuredContent, { totalEligible: 1, returnedCount: 1, candidates: [] });
  assert.deepEqual(JSON.parse(valid.content[0].text), valid.structuredContent);
});

test('list_website_candidates runs read-only without credentials, network, or checkpoint writes and matches listWebsiteCandidates parity', async () => {
  const savedKey = process.env.BRIGHT_DATA_API_KEY;
  const savedFetch = globalThis.fetch;
  delete process.env.BRIGHT_DATA_API_KEY;
  globalThis.fetch = async () => {
    throw new Error('list_website_candidates must never make network calls');
  };
  try {
    await withTempDirAsync(async dir => {
      const checkpoint = createProviderCheckpoint(dir, [
        [
          {
            id: 'place:no-site',
            name: 'No Site Bakery',
            address: '1 High St, York',
            phoneNumber: '+44 1904 111111',
            coordinate: { latitude: 0, longitude: 0 },
          },
          {
            id: 'place:social',
            name: 'Social Coffee',
            address: '2 High St, York',
            website: 'https://www.instagram.com/socialcoffee/',
            coordinate: { latitude: 0.001, longitude: 0.001 },
          },
          {
            id: 'place:outside',
            name: 'Outside Roasters',
            address: '99 Far Rd',
            coordinate: { latitude: 5, longitude: 5 },
          },
        ],
      ]);

      const beforeBytes = readFileSync(checkpoint);

      const defaultRes = await callMcpTool('list_website_candidates', { checkpoint });
      assert.notEqual(defaultRes.isError, true, defaultRes.content[0]?.text);
      assert.deepEqual(defaultRes.structuredContent, listWebsiteCandidates({ checkpoint }));
      assert.deepEqual(JSON.parse(defaultRes.content[0].text), defaultRes.structuredContent);

      const filteredRes = await callMcpTool('list_website_candidates', {
        checkpoint,
        insideOnly: true,
        maxPlaces: 1,
      });
      assert.notEqual(filteredRes.isError, true, filteredRes.content[0]?.text);
      assert.deepEqual(
        filteredRes.structuredContent,
        listWebsiteCandidates({ checkpoint, insideOnly: true, maxPlaces: 1 }),
      );
      assert.equal(filteredRes.structuredContent.totalEligible, 2);
      assert.equal(filteredRes.structuredContent.returnedCount, 1);

      const afterBytes = readFileSync(checkpoint);
      assert.deepEqual(afterBytes, beforeBytes, 'list_website_candidates must not mutate checkpoint file');
    });
  } finally {
    globalThis.fetch = savedFetch;
    if (savedKey === undefined) delete process.env.BRIGHT_DATA_API_KEY;
    else process.env.BRIGHT_DATA_API_KEY = savedKey;
  }
});

test('record_website_evidence validates arguments and conditional url per verdict without invoking dependency', async () => {
  const calls = [];
  const stubRecord = async opts => {
    calls.push(opts);
    return {
      recorded: opts.entries.length,
      records: [],
      countsByStatus: {
        own_website: 0,
        social_or_directory: 0,
        broken_or_parked: 0,
        no_website_found: 1,
        unverified: 0,
      },
    };
  };

  const invalidCases = [
    {},
    { checkpoint: '', entries: [{ providerPlaceId: 'p1', verdict: 'no_website_found' }] },
    { checkpoint: '/tmp/a.db', entries: [] },
    { checkpoint: '/tmp/a.db', entries: 'not-an-array' },
    { checkpoint: '/tmp/a.db', entries: [null] },
    { checkpoint: '/tmp/a.db', entries: [{ providerPlaceId: '', verdict: 'no_website_found' }] },
    { checkpoint: '/tmp/a.db', entries: [{ providerPlaceId: 'p1', verdict: 'invalid_verdict' }] },
    { checkpoint: '/tmp/a.db', entries: [{ providerPlaceId: 'p1', verdict: 'candidate_url' }] },
    { checkpoint: '/tmp/a.db', entries: [{ providerPlaceId: 'p1', verdict: 'candidate_url', url: '   ' }] },
    { checkpoint: '/tmp/a.db', entries: [{ providerPlaceId: 'p1', verdict: 'no_website_found', url: 'https://example.com' }] },
    { checkpoint: '/tmp/a.db', entries: [{ providerPlaceId: 'p1', verdict: 'unverified', url: 'https://example.com' }] },
    { checkpoint: '/tmp/a.db', entries: [{ providerPlaceId: 'p1', verdict: 'no_website_found', note: 123 }] },
    { checkpoint: '/tmp/a.db', entries: [{ providerPlaceId: 'p1', verdict: 'no_website_found', extraKey: true }] },
    { checkpoint: '/tmp/a.db', entries: [{ providerPlaceId: 'p1', verdict: 'no_website_found' }], verifyHttp: 'false' },
    { checkpoint: '/tmp/a.db', entries: [{ providerPlaceId: 'p1', verdict: 'no_website_found' }], extraTop: true },
  ];

  for (const args of invalidCases) {
    const res = await callMcpTool('record_website_evidence', args, { recordWebsiteEvidence: stubRecord });
    assert.equal(res.isError, true, `expected rejection for ${JSON.stringify(args)}`);
  }
  assert.equal(calls.length, 0, 'invalid inputs must never invoke recordWebsiteEvidence');

  const valid = await callMcpTool(
    'record_website_evidence',
    {
      checkpoint: '/tmp/a.db',
      entries: [{ providerPlaceId: 'p1', verdict: 'no_website_found', note: 'Checked search results' }],
      verifyHttp: false,
    },
    { recordWebsiteEvidence: stubRecord },
  );
  assert.notEqual(valid.isError, true, valid.content[0]?.text);
  assert.deepEqual(calls, [
    {
      checkpoint: '/tmp/a.db',
      entries: [{ providerPlaceId: 'p1', verdict: 'no_website_found', note: 'Checked search results' }],
      verifyHttp: false,
    },
  ]);
});

test('record_website_evidence persists evidence offline with verifyHttp: false and matches recordWebsiteEvidence parity', async () => {
  const savedFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error('record_website_evidence with verifyHttp: false must not make network calls');
  };
  try {
    await withTempDirAsync(async dir => {
      const candidates = [
        [
          { id: 'place:cand', name: 'Cand Cafe', coordinate: { latitude: 0, longitude: 0 } },
          { id: 'place:none', name: 'None Cafe', coordinate: { latitude: 0.001, longitude: 0 } },
          { id: 'place:unv', name: 'Unv Cafe', coordinate: { latitude: 0.002, longitude: 0 } },
        ],
      ];
      const mcpDir = join(dir, 'mcp-dir');
      const directDir = join(dir, 'direct-dir');
      mkdirSync(mcpDir);
      mkdirSync(directDir);
      const cpMcp = createProviderCheckpoint(mcpDir, candidates);
      const cpDirect = createProviderCheckpoint(directDir, candidates);

      const entries = [
        { providerPlaceId: 'place:cand', verdict: 'candidate_url', url: 'https://candcafe.example', note: 'Found via host search' },
        { providerPlaceId: 'place:none', verdict: 'no_website_found', note: 'No official website' },
        { providerPlaceId: 'place:unv', verdict: 'unverified' },
      ];

      const mcpRes = await callMcpTool('record_website_evidence', {
        checkpoint: cpMcp,
        entries,
        verifyHttp: false,
      });
      assert.notEqual(mcpRes.isError, true, mcpRes.content[0]?.text);

      const directRes = await recordWebsiteEvidence({
        checkpoint: cpDirect,
        entries,
        verifyHttp: false,
      });

      const stripCheckedAt = res => ({
        ...res,
        records: res.records.map(({ checkedAt: _checkedAt, ...rest }) => rest),
      });
      assert.deepEqual(stripCheckedAt(mcpRes.structuredContent), stripCheckedAt(directRes));
      assert.deepEqual(JSON.parse(mcpRes.content[0].text), mcpRes.structuredContent);
      assert.equal(mcpRes.structuredContent.recorded, 3);
    });
  } finally {
    globalThis.fetch = savedFetch;
  }
});

test('record_website_evidence defaults verifyHttp to true and works with injected verifier via McpToolDeps', async () => {
  await withTempDirAsync(async dir => {
    const checkpoint = createProviderCheckpoint(dir, [
      [
        { id: 'place:verified', name: 'Verified Cafe', coordinate: { latitude: 0, longitude: 0 } },
        { id: 'place:none', name: 'None Cafe', coordinate: { latitude: 0.001, longitude: 0 } },
      ],
    ]);

    const verifiedUrls = [];
    const stubVerifier = async url => {
      verifiedUrls.push(url);
      return {
        websiteStatus: 'own_website',
        verifiedWebsite: 'https://verifiedcafe.example/',
        httpStatus: 200,
        httpReason: 'ok',
        pageTitle: 'Verified Cafe',
      };
    };

    const res = await callMcpTool(
      'record_website_evidence',
      {
        checkpoint,
        entries: [
          { providerPlaceId: 'place:verified', verdict: 'candidate_url', url: 'https://verifiedcafe.example', note: 'Host search hit' },
          { providerPlaceId: 'place:none', verdict: 'no_website_found' },
        ],
      },
      {
        recordWebsiteEvidence: opts =>
          recordWebsiteEvidence({
            ...opts,
            verifier: stubVerifier,
            now: () => 1_700_000_000_000,
          }),
      },
    );

    assert.notEqual(res.isError, true, res.content[0]?.text);
    assert.deepEqual(verifiedUrls, ['https://verifiedcafe.example']);
    assert.equal(res.structuredContent.recorded, 2);
    assert.equal(res.structuredContent.countsByStatus.own_website, 1);
    assert.equal(res.structuredContent.countsByStatus.no_website_found, 1);
    assert.equal(res.structuredContent.records[0].verifiedWebsite, 'https://verifiedcafe.example/');
    assert.equal(res.structuredContent.records[0].websiteEvidenceSource, 'host_web_search');
    assert.deepEqual(JSON.parse(res.content[0].text), res.structuredContent);
  });
});

test('record_website_evidence scrubs BRIGHT_DATA_API_KEY from thrown errors', async () => {
  const savedKey = process.env.BRIGHT_DATA_API_KEY;
  const secret = 'bd_secret_record_test';
  process.env.BRIGHT_DATA_API_KEY = secret;
  try {
    const res = await callMcpTool(
      'record_website_evidence',
      {
        checkpoint: '/tmp/a.db',
        entries: [{ providerPlaceId: 'p1', verdict: 'no_website_found' }],
      },
      {
        recordWebsiteEvidence: async () => {
          throw new Error(`boom with ${secret}`);
        },
      },
    );
    assert.equal(res.isError, true);
    assert.equal(res.content[0].text.includes(secret), false);
    assert.match(res.content[0].text, /\[REDACTED\]/);
  } finally {
    if (savedKey === undefined) delete process.env.BRIGHT_DATA_API_KEY;
    else process.env.BRIGHT_DATA_API_KEY = savedKey;
  }
});

async function runCliCapture(argv, libraryOverrides = {}) {
  let stdout = '';
  let stderr = '';
  const exitCode = await runCli(
    argv,
    { start, resume, cancelCheckpoint, status, exportResults, previewEnrich, enrichCheckpoint, ...libraryOverrides },
    {
      stdout: chunk => { stdout += chunk; },
      stderr: chunk => { stderr += chunk; },
    },
  );
  return { exitCode, stdout, stderr };
}

async function createM8EnrichedCheckpoint(dir) {
  const checkpoint = createProviderCheckpoint(dir, [
    [
      {
        id: 'place:in-own',
        name: 'Inside Own Cafe',
        coordinate: { latitude: 0, longitude: 0 },
        address: '10 Stonegate, York',
        url: 'https://maps.google.com/?cid=101',
        category: 'Cafe',
        rating: 4.8,
        reviewsCount: 120,
        phoneNumber: '+44 1904 100100',
        website: 'https://insideown.example',
        openHours: { Monday: '08:00-17:00' },
        permanentlyClosed: false,
        temporarilyClosed: false,
        isClaimed: true,
        allCategories: ['Cafe', 'Bakery'],
        cid: '101',
        reservationLink: 'https://reserve.insideown.example',
        webResults: [{ title: 'Inside Own', link: 'https://insideown.example', domain: 'insideown.example' }],
        description: 'Specialty coffee roaster',
        about: [{ id: 'wifi', name: 'Free Wi-Fi' }],
        servicesProvided: ['Dine-in', 'Takeaway'],
      },
      {
        id: 'place:in-none',
        name: 'Inside No-Site Tea',
        coordinate: { latitude: 0.001, longitude: 0.001 },
        address: '12 Stonegate, York',
      },
      {
        id: 'place:out-social',
        name: 'Outside Social Bar',
        coordinate: { latitude: 5, longitude: 5 },
        website: 'https://www.facebook.com/outsidesocial',
      },
    ],
    [
      {
        id: 'place:in-own',
        name: 'Inside Own Cafe',
        coordinate: { latitude: 0, longitude: 0 },
      },
    ],
  ]);

  await recordWebsiteEvidence({
    checkpoint,
    entries: [
      { providerPlaceId: 'place:in-own', verdict: 'candidate_url', url: 'https://insideown.example', note: 'Verified own site' },
      { providerPlaceId: 'place:in-none', verdict: 'no_website_found', note: 'No site' },
    ],
    verifier: async () => ({
      websiteStatus: 'own_website',
      verifiedWebsite: 'https://insideown.example/',
      httpStatus: 200,
      httpReason: 'ok',
      pageTitle: 'Inside Own Cafe',
    }),
    now: () => 1_700_000_000_000,
  });

  return checkpoint;
}

test('crawl_status CLI/MCP parity includes status.enrichment counts on an M8-enriched checkpoint', async () => {
  await withTempDirAsync(async dir => {
    const checkpoint = await createM8EnrichedCheckpoint(dir);
    const cli = await runCliCapture(['status', '--checkpoint', checkpoint]);
    assert.equal(cli.exitCode, 0, cli.stderr);
    const cliJson = JSON.parse(cli.stdout);

    const mcp = await callMcpTool('crawl_status', { checkpoint });
    assert.notEqual(mcp.isError, true, mcp.content[0]?.text);
    assert.deepEqual(mcp.structuredContent, cliJson);
    assert.deepEqual(mcp.structuredContent.enrichment, {
      totalUniquePlaces: 3,
      ascertainedOwnWebsite: 1,
      byStatus: {
        own_website: 1,
        social_or_directory: 1,
        broken_or_parked: 0,
        no_website_found: 1,
        unverified: 0,
      },
    });
  });
});

test('export_results CLI/MCP parity across json, jsonl, and csv includes 11 discovery fields, website enrichment columns, and export_summary.status.enrichment', async () => {
  await withTempDirAsync(async dir => {
    const checkpoint = await createM8EnrichedCheckpoint(dir);

    // JSON parity (insideOnly + dedupe)
    const cliJsonRes = await runCliCapture(['export', '--checkpoint', checkpoint, '--format', 'json', '--inside-only', '--dedupe']);
    assert.equal(cliJsonRes.exitCode, 0, cliJsonRes.stderr);
    const mcpJsonRes = await callMcpTool('export_results', { checkpoint, format: 'json', insideOnly: true, dedupe: true });
    assert.notEqual(mcpJsonRes.isError, true, mcpJsonRes.content[0]?.text);
    assert.deepEqual(mcpJsonRes.structuredContent, JSON.parse(cliJsonRes.stdout));

    const ownGroup = mcpJsonRes.structuredContent.providerPlaceIdGroups.find(g => g.providerPlaceId === 'place:in-own');
    assert.ok(ownGroup, 'place:in-own group must be exported');
    // Verify all 11 curated M8 discovery fields
    assert.deepEqual(ownGroup.openHours, { Monday: '08:00-17:00' });
    assert.equal(ownGroup.permanentlyClosed, false);
    assert.equal(ownGroup.temporarilyClosed, false);
    assert.equal(ownGroup.isClaimed, true);
    assert.deepEqual(ownGroup.allCategories, ['Cafe', 'Bakery']);
    assert.equal(ownGroup.cid, '101');
    assert.equal(ownGroup.reservationLink, 'https://reserve.insideown.example');
    assert.deepEqual(ownGroup.webResults, [{ title: 'Inside Own', link: 'https://insideown.example', domain: 'insideown.example' }]);
    assert.equal(ownGroup.description, 'Specialty coffee roaster');
    assert.deepEqual(ownGroup.about, [{ id: 'wifi', name: 'Free Wi-Fi' }]);
    assert.deepEqual(ownGroup.servicesProvided, ['Dine-in', 'Takeaway']);
    // Verify website enrichment fields
    assert.equal(ownGroup.websiteStatus, 'own_website');
    assert.equal(ownGroup.websiteEvidenceSource, 'host_web_search');
    assert.equal(ownGroup.verifiedWebsite, 'https://insideown.example/');
    assert.equal(ownGroup.httpStatus, 200);
    assert.equal(ownGroup.httpReason, 'ok');
    assert.equal(ownGroup.websiteCheckedAt, new Date(1_700_000_000_000).toISOString());

    // JSONL parity (insideOnly + dedupe)
    const cliJsonlRes = await runCliCapture(['export', '--checkpoint', checkpoint, '--format', 'jsonl', '--inside-only', '--dedupe']);
    assert.equal(cliJsonlRes.exitCode, 0, cliJsonlRes.stderr);
    const mcpJsonlRes = await callMcpTool('export_results', { checkpoint, format: 'jsonl', insideOnly: true, dedupe: true });
    assert.notEqual(mcpJsonlRes.isError, true, mcpJsonlRes.content[0]?.text);
    assert.equal(mcpJsonlRes.structuredContent.format, 'jsonl');
    assert.equal(mcpJsonlRes.structuredContent.content, cliJsonlRes.stdout);
    assert.deepEqual(mcpJsonlRes.structuredContent.summary, JSON.parse(cliJsonlRes.stderr));
    assert.equal(mcpJsonlRes.structuredContent.summary.status.enrichment.ascertainedOwnWebsite, 1);

    // CSV parity (insideOnly + dedupe)
    const cliCsvRes = await runCliCapture(['export', '--checkpoint', checkpoint, '--format', 'csv', '--inside-only', '--dedupe']);
    assert.equal(cliCsvRes.exitCode, 0, cliCsvRes.stderr);
    const mcpCsvRes = await callMcpTool('export_results', { checkpoint, format: 'csv', insideOnly: true, dedupe: true });
    assert.notEqual(mcpCsvRes.isError, true, mcpCsvRes.content[0]?.text);
    assert.equal(mcpCsvRes.structuredContent.format, 'csv');
    assert.equal(mcpCsvRes.structuredContent.content, cliCsvRes.stdout);
    assert.deepEqual(mcpCsvRes.structuredContent.summary, JSON.parse(cliCsvRes.stderr));
    assert.equal(mcpCsvRes.structuredContent.summary.status.enrichment.totalUniquePlaces, 3);
    const csvHeader = mcpCsvRes.structuredContent.content.split('\n')[0];
    for (const col of [
      'permanentlyClosed',
      'temporarilyClosed',
      'isClaimed',
      'allCategories',
      'cid',
      'reservationLink',
      'description',
      'servicesProvided',
      'websiteStatus',
      'websiteEvidenceSource',
      'verifiedWebsite',
      'httpStatus',
      'httpReason',
      'websiteCheckedAt',
    ]) {
      assert.ok(csvHeader.split(',').includes(col), `CSV header must include ${col}`);
    }
  });
});

test('preview_enrich validates arguments without invoking runCli and forwards valid flags', async () => {
  const recordedArgvs = [];
  const spyRunCli = async (argv, _lib, io) => {
    recordedArgvs.push(argv);
    io.stdout(`${JSON.stringify({ kind: 'enrich-preview', eligiblePlaces: 2 })}\n`);
    return 0;
  };

  const invalidCases = [
    {},
    { checkpoint: '' },
    { checkpoint: '/tmp/a.db' },
    { checkpoint: '/tmp/a.db', verifyHttp: false, webSearch: false },
    { checkpoint: '/tmp/a.db', verifyHttp: true, serpZone: 'serp_zone' },
    { checkpoint: '/tmp/a.db', verifyHttp: true, maxPlaces: 0 },
    { checkpoint: '/tmp/a.db', verifyHttp: true, maxPlaces: -1 },
    { checkpoint: '/tmp/a.db', verifyHttp: true, maxPlaces: 1.5 },
    { checkpoint: '/tmp/a.db', verifyHttp: true, activeMs: 0 },
    { checkpoint: '/tmp/a.db', verifyHttp: true, activeMs: -10 },
    { checkpoint: '/tmp/a.db', verifyHttp: true, activeMs: 12.5 },
    { checkpoint: '/tmp/a.db', verifyHttp: true, confirm: true },
    { checkpoint: '/tmp/a.db', verifyHttp: true, extraKey: true },
  ];

  for (const args of invalidCases) {
    const res = await callMcpTool('preview_enrich', args, { runCli: spyRunCli });
    assert.equal(res.isError, true, `expected rejection for ${JSON.stringify(args)}`);
  }
  assert.equal(recordedArgvs.length, 0, 'invalid inputs must never invoke runCli');

  const valid = await callMcpTool(
    'preview_enrich',
    {
      checkpoint: '/tmp/a.db',
      verifyHttp: true,
      webSearch: true,
      serpZone: 'serp_api1',
      insideOnly: true,
      maxPlaces: 5,
      activeMs: 30000,
    },
    { runCli: spyRunCli },
  );
  assert.notEqual(valid.isError, true, valid.content[0]?.text);
  assert.deepEqual(recordedArgvs, [
    [
      'enrich',
      '--checkpoint', '/tmp/a.db',
      '--verify-http',
      '--web-search',
      '--serp-zone', 'serp_api1',
      '--preview',
      '--inside-only',
      '--max-places', '5',
      '--active-ms', '30000',
    ],
  ]);
  assert.deepEqual(valid.structuredContent, { kind: 'enrich-preview', eligiblePlaces: 2 });
});

test('preview_enrich runs read-only without credentials, network, or checkpoint writes and matches CLI parity', async () => {
  const savedKey = process.env.BRIGHT_DATA_API_KEY;
  const savedZone = process.env.BRIGHT_DATA_SERP_ZONE;
  const savedFetch = globalThis.fetch;
  delete process.env.BRIGHT_DATA_API_KEY;
  delete process.env.BRIGHT_DATA_SERP_ZONE;
  globalThis.fetch = async () => {
    throw new Error('preview_enrich must never make network calls');
  };
  try {
    await withTempDirAsync(async dir => {
      const checkpoint = createProviderCheckpoint(dir, [
        [
          {
            id: 'place:with-site',
            name: 'Site Cafe',
            website: 'https://sitecafe.example',
            coordinate: { latitude: 0, longitude: 0 },
          },
          {
            id: 'place:no-site',
            name: 'No Site Bakery',
            coordinate: { latitude: 0.001, longitude: 0.001 },
          },
          {
            id: 'place:out',
            name: 'Outside Roasters',
            coordinate: { latitude: 5, longitude: 5 },
          },
        ],
      ]);

      const beforeBytes = readFileSync(checkpoint);

      const cliLocal = await runCliCapture(['enrich', '--checkpoint', checkpoint, '--verify-http', '--preview']);
      assert.equal(cliLocal.exitCode, 0, cliLocal.stderr);
      const mcpLocal = await callMcpTool('preview_enrich', { checkpoint, verifyHttp: true });
      assert.notEqual(mcpLocal.isError, true, mcpLocal.content[0]?.text);
      assert.deepEqual(mcpLocal.structuredContent, JSON.parse(cliLocal.stdout));

      const cliSerp = await runCliCapture([
        'enrich',
        '--checkpoint', checkpoint,
        '--verify-http',
        '--web-search',
        '--inside-only',
        '--max-places', '2',
        '--preview',
      ]);
      assert.equal(cliSerp.exitCode, 0, cliSerp.stderr);
      const mcpSerp = await callMcpTool('preview_enrich', {
        checkpoint,
        verifyHttp: true,
        webSearch: true,
        insideOnly: true,
        maxPlaces: 2,
      });
      assert.notEqual(mcpSerp.isError, true, mcpSerp.content[0]?.text);
      assert.deepEqual(mcpSerp.structuredContent, JSON.parse(cliSerp.stdout));
      assert.deepEqual(JSON.parse(mcpSerp.content[0].text), mcpSerp.structuredContent);

      const afterBytes = readFileSync(checkpoint);
      assert.deepEqual(afterBytes, beforeBytes, 'preview_enrich must not mutate checkpoint file');
    });
  } finally {
    globalThis.fetch = savedFetch;
    if (savedKey === undefined) delete process.env.BRIGHT_DATA_API_KEY;
    else process.env.BRIGHT_DATA_API_KEY = savedKey;
    if (savedZone === undefined) delete process.env.BRIGHT_DATA_SERP_ZONE;
    else process.env.BRIGHT_DATA_SERP_ZONE = savedZone;
  }
});

test('enrich_places with webSearch: true and omitted or false confirm fails closed before runCli with preview_enrich and $1.50/1,000 guidance', async () => {
  const savedKey = process.env.BRIGHT_DATA_API_KEY;
  const savedZone = process.env.BRIGHT_DATA_SERP_ZONE;
  try {
    await withTempDirAsync(async dir => {
      const checkpoint = createProviderCheckpoint(dir, [
        [{ id: 'place:no-site', name: 'No Site Cafe', coordinate: { latitude: 0, longitude: 0 } }],
      ]);
      const beforeBytes = readFileSync(checkpoint);

      // Even if API key happens to equal 'preview_enrich', static refusal must not read or scrub it
      process.env.BRIGHT_DATA_API_KEY = 'preview_enrich';
      delete process.env.BRIGHT_DATA_SERP_ZONE;

      let cliCalls = 0;
      const spyRunCli = async () => {
        cliCalls++;
        return 0;
      };

      for (const args of [
        { checkpoint, webSearch: true },
        { checkpoint, webSearch: true, confirm: false },
        { checkpoint, verifyHttp: true, webSearch: true },
      ]) {
        const res = await callMcpTool('enrich_places', args, { runCli: spyRunCli });
        assert.equal(res.isError, true, `expected spend-gate refusal for ${JSON.stringify(args)}`);
        assert.match(res.content[0].text, /preview_enrich/);
        assert.match(res.content[0].text, /\$1\.50\/1,000/);
        assert.match(res.content[0].text, /confirm:\s*true/);
        assert.doesNotMatch(res.content[0].text, /\[REDACTED\]/);
      }

      assert.equal(cliCalls, 0, 'blocked enrich_places must never invoke runCli');
      assert.deepEqual(readFileSync(checkpoint), beforeBytes, 'blocked enrich_places must not mutate checkpoint');
    });
  } finally {
    if (savedKey === undefined) delete process.env.BRIGHT_DATA_API_KEY;
    else process.env.BRIGHT_DATA_API_KEY = savedKey;
    if (savedZone === undefined) delete process.env.BRIGHT_DATA_SERP_ZONE;
    else process.env.BRIGHT_DATA_SERP_ZONE = savedZone;
  }
});

test('enrich_places local-only mode (verifyHttp: true) succeeds without credentials or confirm and rejects confirm when webSearch is not true', async () => {
  const savedKey = process.env.BRIGHT_DATA_API_KEY;
  const savedZone = process.env.BRIGHT_DATA_SERP_ZONE;
  delete process.env.BRIGHT_DATA_API_KEY;
  delete process.env.BRIGHT_DATA_SERP_ZONE;
  try {
    let cliCalls = 0;
    const spyRunCli = async () => {
      cliCalls++;
      return 0;
    };

    for (const args of [
      { checkpoint: '/tmp/a.db', verifyHttp: true, confirm: true },
      { checkpoint: '/tmp/a.db', verifyHttp: true, confirm: false },
      { checkpoint: '/tmp/a.db', verifyHttp: true, webSearch: false, confirm: true },
      { checkpoint: '/tmp/a.db', verifyHttp: true, webSearch: false, confirm: false },
    ]) {
      const rejected = await callMcpTool('enrich_places', args, { runCli: spyRunCli });
      assert.equal(rejected.isError, true, `expected validation rejection for ${JSON.stringify(args)}`);
      assert.match(rejected.content[0].text, /confirm/i);
    }
    assert.equal(cliCalls, 0, 'rejected local-only confirm must never invoke runCli');

    await withTempDirAsync(async dir => {
      const checkpoint = createProviderCheckpoint(dir, [
        [{ id: 'place:site', name: 'Local Site Cafe', website: 'https://localsite.example', coordinate: { latitude: 0, longitude: 0 } }],
      ]);

      const stubLibrary = {
        start,
        resume,
        cancelCheckpoint,
        status,
        exportResults,
        previewEnrich,
        enrichCheckpoint: opts =>
          enrichCheckpoint({
            ...opts,
            verifier: async () => ({
              websiteStatus: 'own_website',
              verifiedWebsite: 'https://localsite.example/',
              httpStatus: 200,
              httpReason: 'ok',
              pageTitle: 'Local Site Cafe',
            }),
            now: () => 1_700_000_000_000,
          }),
      };

      const res = await callMcpTool('enrich_places', { checkpoint, verifyHttp: true }, { library: stubLibrary });
      assert.notEqual(res.isError, true, res.content[0]?.text);
      assert.equal(res.structuredContent?.version, 1);
      assert.equal(res.structuredContent?.command, 'enrich');
      assert.equal(res.structuredContent?.summary?.processed, 1);
      assert.equal(res.structuredContent?.status?.enrichment?.ascertainedOwnWebsite, 1);
      assert.deepEqual(JSON.parse(res.content[0].text), res.structuredContent);
    });
  } finally {
    if (savedKey === undefined) delete process.env.BRIGHT_DATA_API_KEY;
    else process.env.BRIGHT_DATA_API_KEY = savedKey;
    if (savedZone === undefined) delete process.env.BRIGHT_DATA_SERP_ZONE;
    else process.env.BRIGHT_DATA_SERP_ZONE = savedZone;
  }
});

test('enrich_places with webSearch: true and confirm: true forwards flags through runCli with injectable deps.library and matches CLI parity', async () => {
  const savedKey = process.env.BRIGHT_DATA_API_KEY;
  const savedZone = process.env.BRIGHT_DATA_SERP_ZONE;
  process.env.BRIGHT_DATA_API_KEY = 'synthetic-serp-key';
  delete process.env.BRIGHT_DATA_SERP_ZONE;
  try {
    const recordedArgvs = [];
    const spyRunCli = async (argv, _lib, io) => {
      recordedArgvs.push(argv);
      io.stdout(`${JSON.stringify({ version: 1, command: 'enrich', summary: { processed: 1 }, status: { version: 1 } })}\n`);
      return 0;
    };

    const spied = await callMcpTool(
      'enrich_places',
      {
        checkpoint: '/tmp/enrich.db',
        verifyHttp: true,
        webSearch: true,
        serpZone: 'serp_api1',
        insideOnly: true,
        maxPlaces: 3,
        activeMs: 45000,
        confirm: true,
      },
      { runCli: spyRunCli },
    );
    assert.notEqual(spied.isError, true, spied.content[0]?.text);
    assert.deepEqual(recordedArgvs, [
      [
        'enrich',
        '--checkpoint', '/tmp/enrich.db',
        '--verify-http',
        '--web-search',
        '--serp-zone', 'serp_api1',
        '--confirm',
        '--inside-only',
        '--max-places', '3',
        '--active-ms', '45000',
      ],
    ]);

    await withTempDirAsync(async dir => {
      const mcpDir = join(dir, 'mcp');
      const cliDir = join(dir, 'cli');
      mkdirSync(mcpDir);
      mkdirSync(cliDir);
      const candidates = [[{ id: 'place:no-site', name: 'Serp Bakery', address: '1 High St, York', coordinate: { latitude: 0, longitude: 0 } }]];
      const cpMcp = createProviderCheckpoint(mcpDir, candidates);
      const cpCli = createProviderCheckpoint(cliDir, candidates);

      const makeLibrary = () => ({
        start,
        resume,
        cancelCheckpoint,
        status,
        exportResults,
        previewEnrich,
        createSerpClient: () => ({
          search: async () => ({
            organic: [{ title: 'Serp Bakery', link: 'https://serpbakery.example', description: '1 High St, York' }],
          }),
        }),
        enrichCheckpoint: opts =>
          enrichCheckpoint({
            ...opts,
            verifier: async () => ({
              websiteStatus: 'own_website',
              verifiedWebsite: 'https://serpbakery.example/',
              httpStatus: 200,
              httpReason: 'ok',
              pageTitle: 'Serp Bakery',
            }),
            now: () => 1_700_000_000_000,
          }),
      });

      const mcpRes = await callMcpTool(
        'enrich_places',
        {
          checkpoint: cpMcp,
          webSearch: true,
          serpZone: 'serp_api1',
          insideOnly: true,
          maxPlaces: 2,
          confirm: true,
        },
        { library: makeLibrary() },
      );
      assert.notEqual(mcpRes.isError, true, mcpRes.content[0]?.text);

      const cliRes = await runCliCapture(
        ['enrich', '--checkpoint', cpCli, '--web-search', '--serp-zone', 'serp_api1', '--inside-only', '--max-places', '2', '--confirm'],
        makeLibrary(),
      );
      assert.equal(cliRes.exitCode, 0, cliRes.stderr);
      assert.deepEqual(mcpRes.structuredContent, JSON.parse(cliRes.stdout));
      assert.equal(mcpRes.structuredContent.status.enrichment.ascertainedOwnWebsite, 1);
    });
  } finally {
    if (savedKey === undefined) delete process.env.BRIGHT_DATA_API_KEY;
    else process.env.BRIGHT_DATA_API_KEY = savedKey;
    if (savedZone === undefined) delete process.env.BRIGHT_DATA_SERP_ZONE;
    else process.env.BRIGHT_DATA_SERP_ZONE = savedZone;
  }
});

test('enrich_places preserves structuredContent and scrubs secret from stderr on provider_error', async () => {
  const savedKey = process.env.BRIGHT_DATA_API_KEY;
  const secret = 'bd_secret_serp_err_123';
  process.env.BRIGHT_DATA_API_KEY = secret;
  try {
    const partialPayload = {
      version: 1,
      command: 'enrich',
      summary: {
        processed: 1,
        stoppedByLimit: 'provider_error',
        providerError: { code: 'http_error', httpStatus: 429, message: 'rate limited' },
      },
      status: { version: 1, state: 'idle' },
    };

    const res = await callMcpTool(
      'enrich_places',
      { checkpoint: '/tmp/enrich.db', webSearch: true, confirm: true },
      {
        runCli: async (_argv, _lib, io) => {
          io.stdout(`${JSON.stringify(partialPayload)}\n`);
          io.stderr(`Enrichment stopped due to SERP provider error (auth ${secret}). Partial progress was saved.\n`);
          return 1;
        },
      },
    );
    assert.equal(res.isError, true);
    assert.equal(res.content[0].text.includes(secret), false, 'secret must be scrubbed from stderr');
    assert.match(res.content[0].text, /\[REDACTED\]/);
    assert.deepEqual(res.structuredContent, partialPayload);

    // Fallback text when stderr is empty on provider_error
    const emptyStderrRes = await callMcpTool(
      'enrich_places',
      { checkpoint: '/tmp/enrich.db', webSearch: true, confirm: true },
      {
        runCli: async (_argv, _lib, io) => {
          io.stdout(`${JSON.stringify(partialPayload)}\n`);
          return 1;
        },
      },
    );
    assert.equal(emptyStderrRes.isError, true);
    assert.equal(emptyStderrRes.content[0].text, 'Enrichment stopped due to SERP provider error. Partial progress was saved.');
    assert.deepEqual(emptyStderrRes.structuredContent, partialPayload);

    // Non-provider_error or malformed stdout must NOT attach structuredContent
    for (const badStdout of ['not-json', '[]', JSON.stringify({ summary: { stoppedByLimit: 'max_places' } })]) {
      const nonProviderRes = await callMcpTool(
        'enrich_places',
        { checkpoint: '/tmp/enrich.db', webSearch: true, confirm: true },
        {
          runCli: async (_argv, _lib, io) => {
            io.stdout(`${badStdout}\n`);
            io.stderr('generic failure\n');
            return 1;
          },
        },
      );
      assert.equal(nonProviderRes.isError, true);
      assert.equal(nonProviderRes.structuredContent, undefined, `must not attach structuredContent for stdout=${badStdout}`);
      assert.equal(nonProviderRes.content[0].text, 'generic failure');
    }
  } finally {
    if (savedKey === undefined) delete process.env.BRIGHT_DATA_API_KEY;
    else process.env.BRIGHT_DATA_API_KEY = savedKey;
  }
});

test('listMcpTools exposes optional maxWaitMs (integer 1..2147483647) and documents bounded wait slices, 60 s caveat, recoveryBlock, and cancel_crawl enrichment unlock', () => {
  assert.equal(mcpTools.DEFAULT_MCP_WAIT_SLICE_MS, 90_000);
  const tools = new Map(listMcpTools().map(t => [t.name, t]));
  for (const name of ['preview_start', 'start_crawl', 'preview_resume', 'resume_crawl']) {
    const tool = tools.get(name);
    assert.ok(tool, `${name} must exist`);
    const prop = tool.inputSchema.properties.maxWaitMs;
    assert.ok(prop, `${name} must expose maxWaitMs`);
    assert.equal(prop.type, 'integer');
    assert.equal(prop.minimum, 1);
    assert.equal(prop.maximum, MAX_TIMER_MILLISECONDS);
    assert.equal(tool.inputSchema.required?.includes('maxWaitMs') ?? false, false);
    assert.match(tool.description, /maxWaitMs/i, `${name} description should mention maxWaitMs`);
    assert.match(tool.description, /90\s*s/i, `${name} description should mention 90 s default`);
    assert.match(tool.description, /60\s*s/i, `${name} description should mention 60 s host-timeout caveat`);
  }
  assert.match(tools.get('preview_resume').description, /recoveryBlock/);
  assert.match(tools.get('cancel_crawl').description, /enrich/i);
});

test('MCP start and resume tools default --max-wait-ms to 90000 when wait is true, forward custom maxWaitMs, and omit it when wait is false', async () => {
  const recordedArgvs = [];
  const spyRunCli = async (argv, _lib, io) => {
    recordedArgvs.push(argv);
    io.stdout(`${JSON.stringify({ ok: true })}\n`);
    return 0;
  };

  await callMcpTool('preview_start', { ...baseStartArgs('/tmp/s.db'), wait: false }, { runCli: spyRunCli });
  await callMcpTool('preview_start', { ...baseStartArgs('/tmp/s.db'), wait: true }, { runCli: spyRunCli });
  await callMcpTool('start_crawl', { ...baseStartArgs('/tmp/s.db'), wait: true, maxWaitMs: 45000, confirm: true }, { runCli: spyRunCli });
  await callMcpTool('preview_resume', { checkpoint: '/tmp/r.db', account: 'ops-test', wait: false }, { runCli: spyRunCli });
  await callMcpTool('preview_resume', { checkpoint: '/tmp/r.db', account: 'ops-test', wait: true }, { runCli: spyRunCli });
  await callMcpTool('resume_crawl', { checkpoint: '/tmp/r.db', account: 'ops-test', wait: true, maxWaitMs: 30000, confirm: true }, { runCli: spyRunCli });

  assert.equal(recordedArgvs.length, 6);
  assert.equal(recordedArgvs[0].includes('--max-wait-ms'), false);
  assert.deepEqual(recordedArgvs[1].slice(-4), ['--preview', '--wait', '--max-wait-ms', '90000']);
  assert.deepEqual(recordedArgvs[2].slice(-4), ['--confirm', '--wait', '--max-wait-ms', '45000']);
  assert.equal(recordedArgvs[3].includes('--max-wait-ms'), false);
  assert.deepEqual(recordedArgvs[4].slice(-4), ['--preview', '--wait', '--max-wait-ms', '90000']);
  assert.deepEqual(recordedArgvs[5].slice(-4), ['--confirm', '--wait', '--max-wait-ms', '30000']);
});

test('MCP start and resume tools reject maxWaitMs without wait: true and invalid/out-of-range maxWaitMs without invoking runCli', async () => {
  let cliCalls = 0;
  const spyRunCli = async () => {
    cliCalls++;
    return 0;
  };

  const withoutWaitCases = [
    ['preview_start', { ...baseStartArgs('/tmp/a.db'), maxWaitMs: 30000 }],
    ['preview_start', { ...baseStartArgs('/tmp/a.db'), wait: false, maxWaitMs: 30000 }],
    ['start_crawl', { ...baseStartArgs('/tmp/a.db'), confirm: true, maxWaitMs: 30000 }],
    ['preview_resume', { checkpoint: '/tmp/a.db', account: 'ops-test', maxWaitMs: 30000 }],
    ['preview_resume', { checkpoint: '/tmp/a.db', account: 'ops-test', wait: false, maxWaitMs: 30000 }],
    ['resume_crawl', { checkpoint: '/tmp/a.db', account: 'ops-test', confirm: true, maxWaitMs: 30000 }],
  ];
  for (const [toolName, args] of withoutWaitCases) {
    const res = await callMcpTool(toolName, args, { runCli: spyRunCli });
    assert.equal(res.isError, true, `${toolName} should fail without wait: true`);
    assert.match(res.content[0].text, /maxWaitMs.*wait/i);
  }

  for (const invalid of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '30000', MAX_TIMER_MILLISECONDS + 1]) {
    const startRes = await callMcpTool(
      'preview_start',
      { ...baseStartArgs('/tmp/a.db'), wait: true, maxWaitMs: invalid },
      { runCli: spyRunCli },
    );
    assert.equal(startRes.isError, true, `preview_start should reject maxWaitMs=${String(invalid)}`);
    assert.match(startRes.content[0].text, /Invalid "maxWaitMs"/);

    const resumeRes = await callMcpTool(
      'preview_resume',
      { checkpoint: '/tmp/a.db', account: 'ops-test', wait: true, maxWaitMs: invalid },
      { runCli: spyRunCli },
    );
    assert.equal(resumeRes.isError, true, `preview_resume should reject maxWaitMs=${String(invalid)}`);
    assert.match(resumeRes.content[0].text, /Invalid "maxWaitMs"/);
  }
  assert.equal(cliCalls, 0);
});

test('static argument validation errors route through staticToolError with zero BRIGHT_DATA_API_KEY read', async () => {
  const savedKey = process.env.BRIGHT_DATA_API_KEY;
  try {
    process.env.BRIGHT_DATA_API_KEY = 'pollIntervalMs';
    const pollErr = await callMcpTool('preview_start', { ...baseStartArgs('/tmp/a.db'), pollIntervalMs: 250 });
    assert.equal(pollErr.isError, true);
    assert.match(pollErr.content[0].text, /pollIntervalMs/);
    assert.doesNotMatch(pollErr.content[0].text, /\[REDACTED\]/);

    process.env.BRIGHT_DATA_API_KEY = 'maxWaitMs';
    const maxWaitErr = await callMcpTool('preview_resume', { checkpoint: '/tmp/a.db', account: 'ops-test', maxWaitMs: 1000 });
    assert.equal(maxWaitErr.isError, true);
    assert.match(maxWaitErr.content[0].text, /maxWaitMs/);
    assert.doesNotMatch(maxWaitErr.content[0].text, /\[REDACTED\]/);

    process.env.BRIGHT_DATA_API_KEY = 'Invalid';
    const badRangeErr = await callMcpTool('preview_start', { ...baseStartArgs('/tmp/a.db'), zoom: 99 });
    assert.equal(badRangeErr.isError, true);
    assert.match(badRangeErr.content[0].text, /Invalid "zoom"/);
    assert.doesNotMatch(badRangeErr.content[0].text, /\[REDACTED\]/);

    const nonObjectErr = await callMcpTool('crawl_status', 'not-an-object');
    assert.equal(nonObjectErr.isError, true);
    assert.match(nonObjectErr.content[0].text, /Invalid arguments for crawl_status/);
    assert.doesNotMatch(nonObjectErr.content[0].text, /\[REDACTED\]/);

    // Unknown argument keys interpolate untrusted strings, so they must still scrub secrets.
    process.env.BRIGHT_DATA_API_KEY = 'secret_key_name';
    const unknownKeyErr = await callMcpTool('crawl_status', { checkpoint: '/tmp/a.db', secret_key_name: 1 });
    assert.equal(unknownKeyErr.isError, true);
    assert.equal(unknownKeyErr.content[0].text.includes('secret_key_name'), false);
    assert.match(unknownKeyErr.content[0].text, /\[REDACTED\]/);
  } finally {
    if (savedKey === undefined) delete process.env.BRIGHT_DATA_API_KEY;
    else process.env.BRIGHT_DATA_API_KEY = savedKey;
  }
});

test('record_website_evidence prefixes entries[index].providerPlaceId and entries[index].url validation errors', async () => {
  const missingId0 = await callMcpTool('record_website_evidence', {
    checkpoint: '/tmp/a.db',
    entries: [{ providerPlaceId: '', verdict: 'no_website_found' }],
  });
  assert.equal(missingId0.isError, true);
  assert.match(missingId0.content[0].text, /Invalid "entries\[0\]\.providerPlaceId":/);

  const missingId1 = await callMcpTool('record_website_evidence', {
    checkpoint: '/tmp/a.db',
    entries: [
      { providerPlaceId: 'p0', verdict: 'no_website_found' },
      { providerPlaceId: '   ', verdict: 'unverified' },
    ],
  });
  assert.equal(missingId1.isError, true);
  assert.match(missingId1.content[0].text, /Invalid "entries\[1\]\.providerPlaceId":/);

  const missingUrl0 = await callMcpTool('record_website_evidence', {
    checkpoint: '/tmp/a.db',
    entries: [{ providerPlaceId: 'p0', verdict: 'candidate_url' }],
  });
  assert.equal(missingUrl0.isError, true);
  assert.match(missingUrl0.content[0].text, /Invalid "entries\[0\]\.url":/);

  const emptyUrl1 = await callMcpTool('record_website_evidence', {
    checkpoint: '/tmp/a.db',
    entries: [
      { providerPlaceId: 'p0', verdict: 'no_website_found' },
      { providerPlaceId: 'p1', verdict: 'candidate_url', url: '  ' },
    ],
  });
  assert.equal(emptyUrl1.isError, true);
  assert.match(emptyUrl1.content[0].text, /Invalid "entries\[1\]\.url":/);
});

const SAMPLE_YORK_POLYGON = {
  type: 'Polygon',
  coordinates: [[
    [-1.15, 53.92],
    [-1.02, 53.92],
    [-1.02, 54.0],
    [-1.15, 54.0],
    [-1.15, 53.92],
  ]],
};

test('listMcpTools exposes boundary/polygon schemas on lookup_location, preview_start, and start_crawl while keeping 14 tools, coordinates-only start, openWorldHint: false, and no oneOf/anyOf', () => {
  const tools = listMcpTools();
  assert.equal(tools.length, 14);
  const byName = new Map(tools.map(t => [t.name, t]));

  const lookup = byName.get('lookup_location');
  assert.ok(lookup.inputSchema.properties.includeBoundary, 'lookup_location must expose includeBoundary');
  assert.equal(lookup.inputSchema.properties.includeBoundary.type, 'boolean');
  assert.ok(lookup.inputSchema.properties.polygonThreshold, 'lookup_location must expose polygonThreshold');
  assert.equal(lookup.inputSchema.properties.polygonThreshold.type, 'number');
  assert.equal(lookup.inputSchema.properties.polygonThreshold.exclusiveMinimum, 0);
  assert.equal(lookup.inputSchema.properties.polygonThreshold.maximum, 1);
  assert.equal(lookup.inputSchema.required?.includes('includeBoundary') ?? false, false);
  assert.equal(lookup.inputSchema.required?.includes('polygonThreshold') ?? false, false);
  assert.match(lookup.description, /boundary/i);
  assert.match(lookup.description, /polygon/i);

  for (const name of ['preview_start', 'start_crawl']) {
    const tool = byName.get(name);
    assert.ok(tool.inputSchema.properties.polygon, `${name} must expose optional polygon`);
    assert.equal(tool.inputSchema.properties.polygon.type, 'object');
    assert.equal(tool.inputSchema.properties.polygon.additionalProperties, false);
    assert.deepEqual(tool.inputSchema.properties.polygon.required, ['type', 'coordinates']);
    assert.deepEqual(tool.inputSchema.properties.polygon.properties.type, {
      type: 'string',
      enum: ['Polygon', 'MultiPolygon'],
    });
    assert.equal(tool.inputSchema.properties.polygon.properties.coordinates.type, 'array');
    assert.ok(tool.inputSchema.properties.polygonFile, `${name} must expose optional polygonFile`);
    assert.equal(tool.inputSchema.properties.polygonFile.type, 'string');
    assert.equal(tool.inputSchema.properties.polygonFile.minLength, 1);
    assert.equal(tool.inputSchema.required?.includes('polygon') ?? false, false);
    assert.equal(tool.inputSchema.required?.includes('polygonFile') ?? false, false);
    assert.equal(tool.inputSchema.required?.includes('lat'), true, `${name} must keep lat required`);
    assert.equal(tool.inputSchema.required?.includes('lon'), true, `${name} must keep lon required`);
    assert.equal('location' in tool.inputSchema.properties, false, `${name} must remain coordinates-only`);
    assert.match(tool.description, /polygon/i);
    assert.match(tool.description, /areaSummary\.estimatedGridCells/);
  }
  assert.equal(byName.get('preview_start').annotations.openWorldHint, false);
});

test('lookup_location maps includeBoundary and polygonThreshold to CLI flags and rejects invalid combinations without invoking runCli', async () => {
  const recordedArgvs = [];
  const spyRunCli = async (argv, _lib, io) => {
    recordedArgvs.push(argv);
    io.stdout(`${JSON.stringify({ country: 'GB', attribution: 'Test', candidates: [] })}\n`);
    return 0;
  };

  const noBoundaryRes = await callMcpTool(
    'lookup_location',
    { text: 'York', country: 'GB', fixture: '/tmp/loc.json', includeBoundary: false },
    { runCli: spyRunCli },
  );
  assert.notEqual(noBoundaryRes.isError, true, noBoundaryRes.content[0]?.text);

  const thresholdRes = await callMcpTool(
    'lookup_location',
    {
      text: 'York',
      country: 'GB',
      endpoint: 'https://nominatim.example/search',
      cache: '/tmp/cache',
      userAgent: 'test-agent/1.0',
      includeBoundary: true,
      polygonThreshold: 0.005,
    },
    { runCli: spyRunCli },
  );
  assert.notEqual(thresholdRes.isError, true, thresholdRes.content[0]?.text);

  assert.equal(recordedArgvs.length, 2);
  assert.deepEqual(recordedArgvs[0], [
    'location', '--text', 'York', '--country', 'GB', '--fixture', '/tmp/loc.json', '--no-boundary', '--json',
  ]);
  assert.deepEqual(recordedArgvs[1], [
    'location',
    '--text', 'York',
    '--country', 'GB',
    '--endpoint', 'https://nominatim.example/search',
    '--cache', '/tmp/cache',
    '--user-agent', 'test-agent/1.0',
    '--polygon-threshold', '0.005',
    '--json',
  ]);

  let blockedCalls = 0;
  const blockedSpy = async () => {
    blockedCalls++;
    return 0;
  };

  const conflictRes = await callMcpTool(
    'lookup_location',
    { text: 'York', country: 'GB', fixture: '/tmp/loc.json', includeBoundary: false, polygonThreshold: 0.01 },
    { runCli: blockedSpy },
  );
  assert.equal(conflictRes.isError, true);
  assert.match(conflictRes.content[0].text, /polygonThreshold.*includeBoundary/i);

  for (const badThreshold of [0, -0.1, 1.01, Number.NaN, Number.POSITIVE_INFINITY, '0.01']) {
    const res = await callMcpTool(
      'lookup_location',
      { text: 'York', country: 'GB', fixture: '/tmp/loc.json', polygonThreshold: badThreshold },
      { runCli: blockedSpy },
    );
    assert.equal(res.isError, true, `expected rejection for polygonThreshold=${String(badThreshold)}`);
    assert.match(res.content[0].text, /Invalid "polygonThreshold"/);
  }
  assert.equal(blockedCalls, 0);
});

test('lookup_location returns boundary, boundingbox, and boundaryError from fixture candidates and strips boundary when includeBoundary: false', async () => {
  await withTempDirAsync(async dir => {
    const fixturePath = join(dir, 'boundary-fixture.json');
    writeFileSync(
      fixturePath,
      JSON.stringify({
        attribution: 'Synthetic boundary source',
        candidates: [
          {
            label: 'York, England',
            country: 'GB',
            latitude: 53.9591,
            longitude: -1.0815,
            boundingbox: [53.92, 54.0, -1.15, -1.02],
            boundary: SAMPLE_YORK_POLYGON,
          },
          {
            label: 'Broken City, England',
            country: 'GB',
            latitude: 53.96,
            longitude: -1.08,
            boundingbox: [53.92, 54.0, -1.15, -1.02],
            boundaryError: 'Candidate boundary rejected: too many vertices',
          },
        ],
      }),
    );

    const listed = await callMcpTool('lookup_location', {
      text: 'York',
      country: 'GB',
      fixture: fixturePath,
    });
    assert.notEqual(listed.isError, true, listed.content[0]?.text);
    assert.deepEqual(listed.structuredContent?.candidates?.[0]?.boundary, SAMPLE_YORK_POLYGON);
    assert.deepEqual(listed.structuredContent?.candidates?.[0]?.boundingbox, [53.92, 54.0, -1.15, -1.02]);
    assert.equal(listed.structuredContent?.candidates?.[1]?.boundaryError, 'Candidate boundary rejected: too many vertices');

    const selected = await callMcpTool('lookup_location', {
      text: 'York',
      country: 'GB',
      fixture: fixturePath,
      select: 1,
    });
    assert.notEqual(selected.isError, true, selected.content[0]?.text);
    assert.deepEqual(selected.structuredContent?.boundary, SAMPLE_YORK_POLYGON);
    assert.deepEqual(selected.structuredContent?.boundingbox, [53.92, 54.0, -1.15, -1.02]);

    const stripped = await callMcpTool('lookup_location', {
      text: 'York',
      country: 'GB',
      fixture: fixturePath,
      includeBoundary: false,
    });
    assert.notEqual(stripped.isError, true, stripped.content[0]?.text);
    assert.equal('boundary' in (stripped.structuredContent?.candidates?.[0] ?? {}), false);
    assert.equal('boundaryError' in (stripped.structuredContent?.candidates?.[1] ?? {}), false);
  });
});

test('preview_start and start_crawl enforce exactly-one among radiusMeters, bbox, polygon, and polygonFile and map polygon/polygonFile to CLI flags', async () => {
  const recordedArgvs = [];
  const spyRunCli = async (argv, _lib, io) => {
    recordedArgvs.push(argv);
    io.stdout(`${JSON.stringify({ ok: true })}\n`);
    return 0;
  };

  const { radiusMeters: _omitted, ...baseNoArea } = baseStartArgs('/tmp/poly.db');

  const previewPoly = await callMcpTool(
    'preview_start',
    { ...baseNoArea, polygon: SAMPLE_YORK_POLYGON },
    { runCli: spyRunCli },
  );
  assert.notEqual(previewPoly.isError, true, previewPoly.content[0]?.text);

  const startPolyFile = await callMcpTool(
    'start_crawl',
    { ...baseNoArea, polygonFile: '/tmp/york.geojson', confirm: true },
    { runCli: spyRunCli },
  );
  assert.notEqual(startPolyFile.isError, true, startPolyFile.content[0]?.text);

  assert.equal(recordedArgvs.length, 2);
  const polyFlagIdx = recordedArgvs[0].indexOf('--polygon-json');
  assert.notEqual(polyFlagIdx, -1, 'expected --polygon-json flag');
  assert.deepEqual(JSON.parse(recordedArgvs[0][polyFlagIdx + 1]), SAMPLE_YORK_POLYGON);

  const fileFlagIdx = recordedArgvs[1].indexOf('--polygon-file');
  assert.notEqual(fileFlagIdx, -1, 'expected --polygon-file flag');
  assert.equal(recordedArgvs[1][fileFlagIdx + 1], '/tmp/york.geojson');

  let blockedCalls = 0;
  const blockedSpy = async () => {
    blockedCalls++;
    return 0;
  };

  const invalidAreaCombos = [
    baseNoArea,
    { ...baseNoArea, radiusMeters: 1000, polygon: SAMPLE_YORK_POLYGON },
    { ...baseNoArea, radiusMeters: 1000, polygonFile: '/tmp/york.geojson' },
    { ...baseNoArea, bbox: { south: 53.9, north: 54.0, west: -1.15, east: -1.0 }, polygon: SAMPLE_YORK_POLYGON },
    { ...baseNoArea, bbox: { south: 53.9, north: 54.0, west: -1.15, east: -1.0 }, polygonFile: '/tmp/york.geojson' },
    { ...baseNoArea, polygon: SAMPLE_YORK_POLYGON, polygonFile: '/tmp/york.geojson' },
  ];
  for (const args of invalidAreaCombos) {
    const res = await callMcpTool('preview_start', args, { runCli: blockedSpy });
    assert.equal(res.isError, true, `expected area exclusivity rejection for keys ${Object.keys(args).join(',')}`);
    assert.match(res.content[0].text, /exactly one/i);
  }
  assert.equal(blockedCalls, 0);
});

test('preview_start with inline polygon returns areaSummary with zero credentials, zero network calls, and zero checkpoint writes', async () => {
  const savedKey = process.env.BRIGHT_DATA_API_KEY;
  const savedFetch = globalThis.fetch;
  delete process.env.BRIGHT_DATA_API_KEY;
  globalThis.fetch = async () => {
    throw new Error('preview_start must not call fetch');
  };
  try {
    await withTempDirAsync(async dir => {
      const checkpoint = join(dir, 'not-created-polygon.db');
      const { radiusMeters: _omitted, ...baseNoArea } = baseStartArgs(checkpoint);
      const result = await callMcpTool('preview_start', {
        ...baseNoArea,
        polygon: SAMPLE_YORK_POLYGON,
      });
      assert.notEqual(result.isError, true, result.content[0]?.text);
      assert.equal(result.structuredContent?.kind, 'preview');
      assert.equal(result.structuredContent?.authorization, 'not-authorized');
      assert.equal(result.structuredContent?.invocation?.geometry?.area?.type, 'polygon');
      assert.ok(result.structuredContent?.areaSummary, 'expected areaSummary on polygon preview');
      assert.deepEqual(result.structuredContent.areaSummary.bbox, { south: 53.92, north: 54, west: -1.15, east: -1.02 });
      assert.equal(result.structuredContent.areaSummary.ringCount, 1);
      assert.equal(result.structuredContent.areaSummary.vertexCount, 4);
      assert.ok(result.structuredContent.areaSummary.areaKm2 > 0);
      assert.ok(result.structuredContent.areaSummary.estimatedGridCells > 0);
      assert.equal(existsSync(checkpoint), false, 'preview_start with polygon must not create checkpoint');
    });
  } finally {
    globalThis.fetch = savedFetch;
    if (savedKey === undefined) delete process.env.BRIGHT_DATA_API_KEY;
    else process.env.BRIGHT_DATA_API_KEY = savedKey;
  }
});

test('preview_start with polygon rejects seed outside polygon with verbatim Seed outside polygon error', async () => {
  await withTempDirAsync(async dir => {
    const checkpoint = join(dir, 'outside-seed.db');
    const { radiusMeters: _omitted, ...baseNoArea } = baseStartArgs(checkpoint);
    const result = await callMcpTool('preview_start', {
      ...baseNoArea,
      lat: 51.5,
      lon: -0.1,
      polygon: SAMPLE_YORK_POLYGON,
    });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /Seed outside polygon/);
    assert.equal(existsSync(checkpoint), false);
  });
});
