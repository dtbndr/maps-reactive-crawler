import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PassThrough } from 'node:stream';
import {
  admitNextCell,
  applyDiscoveryResult,
  cancel,
  createTraversal,
  enrichCheckpoint,
  exportResults,
  harvestCheckpoint,
  observeKnownId,
  reserveSubmission,
  resume,
  start,
  status,
  validateGeometry,
} from '../dist/index.js';
import { DurableState } from '../dist/durable-state.js';
import { runCli } from '../dist/cli.js';
import { callMcpTool, listMcpTools } from '../dist/mcp-tools.js';
import { createMcpServer } from '../dist/mcp.js';

const PROVIDER_BINDING = {
  version: 2,
  mode: 'bright-data',
  keyword: 'coffee',
  country: 'GB',
  zoom: 14,
  limitPerInput: 20,
};

const CLEAN_TEXT_SENTINEL = 'UNIQUE_CLEAN_TEXT_SENTINEL_NEVER_EXPORT_424242';

async function withTempDirAsync(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'website-harvest-mcp-'));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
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

function createCrashedProviderCheckpoint(dir) {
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
    attempts: [
      {
        id: 'work:0,0:attempt:0',
        workId: 'work:0,0',
        cellKey: '0,0',
        status: 'observing',
        knownId: 'snap-0-0',
      },
    ],
  };
  DurableState.createBound(checkpoint, PROVIDER_BINDING, state);
  return checkpoint;
}

async function seedVerifiedPlaceCheckpoint(dir) {
  const checkpoint = createProviderCheckpoint(dir, [
    [
      {
        id: 'place:alpha',
        name: 'Alpha Roasters',
        coordinate: { latitude: 0, longitude: 0 },
        website: 'https://alpha.example',
      },
      {
        id: 'place:outside',
        name: 'Outside Beans',
        coordinate: { latitude: 5, longitude: 5 },
        website: 'https://outside.example',
      },
    ],
  ]);

  await enrichCheckpoint({
    checkpoint,
    verifyHttp: true,
    verifier: async url => ({
      websiteStatus: 'own_website',
      websiteEvidenceSource: 'direct_http_verify',
      verifiedWebsite: url,
      httpStatus: 200,
      httpReason: null,
      pageTitle: 'Home',
    }),
  });
  return checkpoint;
}

function createFakeHarvestFetcher() {
  const pages = new Map([
    [
      'https://alpha.example/',
      {
        ok: true,
        httpStatus: 200,
        finalUrl: 'https://alpha.example/',
        contentType: 'text/html; charset=utf-8',
        truncated: false,
        body: `<!doctype html>
<html>
  <head>
    <title>Alpha Roasters Home</title>
    <meta name="description" content="Specialty coffee roasters">
    <script src="https://www.googletagmanager.com/gtag/js?id=G-TEST123"></script>
  </head>
  <body>
    <main>
      <h1>Alpha Roasters</h1>
      <p>${CLEAN_TEXT_SENTINEL} Fresh roasted coffee beans daily.</p>
      <a href="/contact">Contact Us</a>
      <a href="https://instagram.com/alpharoasters">Instagram</a>
      <a href="mailto:hello@alpha.example">hello@alpha.example</a>
    </main>
  </body>
</html>`,
      },
    ],
    [
      'https://alpha.example/contact',
      {
        ok: true,
        httpStatus: 200,
        finalUrl: 'https://alpha.example/contact',
        contentType: 'text/html; charset=utf-8',
        truncated: false,
        body: `<!doctype html>
<html>
  <head><title>Contact Alpha Roasters</title></head>
  <body>
    <main>
      <p>Call us at +44 1904 555010 or email sales@alpha.example.</p>
      <p>${CLEAN_TEXT_SENTINEL} Visit our York shop.</p>
    </main>
  </body>
</html>`,
      },
    ],
  ]);

  return async url => {
    const normalized = url.endsWith('/') || url.includes('/contact') ? url : `${url}/`;
    const match = pages.get(normalized);
    if (!match) {
      return {
        ok: false,
        httpStatus: 404,
        finalUrl: normalized,
        contentType: 'text/html',
        reason: 'http_status',
      };
    }
    return match;
  };
}

function createBaseLibrary(overrides = {}) {
  return {
    start,
    resume,
    cancelCheckpoint: cancel,
    status,
    exportResults,
    harvestCheckpoint,
    ...overrides,
  };
}

async function runCliCapture(argv, library = createBaseLibrary()) {
  let stdout = '';
  let stderr = '';
  const code = await runCli(argv, library, {
    stdout: chunk => { stdout += chunk; },
    stderr: chunk => { stderr += chunk; },
  });
  return { code, stdout, stderr };
}

async function runServerInProcess(messages, options = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  const chunks = [];
  output.setEncoding('utf8');
  output.on('data', chunk => chunks.push(chunk));

  const server = createMcpServer({ input, output, ...options });
  for (const msg of messages) {
    input.write(`${JSON.stringify(msg)}\n`);
  }
  input.end();
  await server.done;
  const lines = chunks.join('').split('\n').filter(line => line.length > 0);
  return lines.map(line => JSON.parse(line));
}

test('MCP tools/list exposes 14 tools including harvest_websites (no confirm) and get_website_pages with exact annotations', async () => {
  const responses = await runServerInProcess([
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
  ]);

  const tools = responses[1].result?.tools ?? [];
  assert.equal(tools.length, 14);
  const byName = new Map(tools.map(t => [t.name, t]));

  const harvestTool = byName.get('harvest_websites');
  assert.ok(harvestTool, 'harvest_websites must be listed');
  assert.deepEqual(harvestTool.annotations, {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  });
  assert.equal('confirm' in harvestTool.inputSchema.properties, false, 'harvest_websites must not expose confirm');
  assert.deepEqual(harvestTool.inputSchema.required, ['checkpoint']);
  assert.equal(harvestTool.inputSchema.additionalProperties, false);

  const pagesTool = byName.get('get_website_pages');
  assert.ok(pagesTool, 'get_website_pages must be listed');
  assert.deepEqual(pagesTool.annotations, {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  });
  assert.deepEqual(pagesTool.inputSchema.required, ['checkpoint', 'providerPlaceIds']);
  assert.equal(pagesTool.inputSchema.additionalProperties, false);
  assert.equal(pagesTool.inputSchema.properties.providerPlaceIds?.minItems, 1);
  assert.equal(pagesTool.inputSchema.properties.providerPlaceIds?.maxItems, 20);
  assert.equal(pagesTool.inputSchema.properties.maxCharsPerPage?.minimum, 1);
  assert.equal(pagesTool.inputSchema.properties.maxCharsPerPage?.maximum, 5000);
});

test('crawl_status and export_results descriptions document harvest counts, exported harvest signals, and on-demand get_website_pages cleanText', () => {
  const byName = new Map(listMcpTools().map(t => [t.name, t]));
  assert.match(byName.get('crawl_status').description, /harvest/i);
  assert.match(byName.get('export_results').description, /harvest/i);
  assert.match(byName.get('export_results').description, /get_website_pages/);
  assert.match(byName.get('export_results').description, /cleanText/i);
});

test('harvest_websites routes through runCli with exact argv and rejects confirm or invalid inputs', async () => {
  const recordedArgvs = [];
  const spyRunCli = async (argv, _lib, io) => {
    recordedArgvs.push(argv);
    io.stdout(
      `${JSON.stringify({
        version: 1,
        command: 'harvest',
        summary: {
          processed: 1,
          skippedAlreadyHarvested: 0,
          skippedNotOwnWebsite: 0,
          pagesAttempted: 2,
          pagesOk: 2,
          stoppedByLimit: 'none',
          countsByStatus: { ok: 1, blocked: 0, js_shell: 0, fetch_error: 0 },
        },
        status: { version: 1, state: 'idle' },
      })}\n`,
    );
    return 0;
  };

  const ok = await callMcpTool(
    'harvest_websites',
    {
      checkpoint: '/tmp/crawl.db',
      insideOnly: true,
      maxPlaces: 5,
      activeMs: 15000,
      maxPagesPerSite: 4,
      force: true,
    },
    { runCli: spyRunCli },
  );
  assert.notEqual(ok.isError, true);
  assert.equal(ok.structuredContent?.command, 'harvest');
  assert.deepEqual(recordedArgvs, [
    [
      'harvest',
      '--checkpoint', '/tmp/crawl.db',
      '--inside-only',
      '--max-places', '5',
      '--active-ms', '15000',
      '--max-pages-per-site', '4',
      '--force',
    ],
  ]);

  for (const invalidArgs of [
    { checkpoint: '' },
    { checkpoint: '/tmp/crawl.db', confirm: true },
    { checkpoint: '/tmp/crawl.db', insideOnly: 'yes' },
    { checkpoint: '/tmp/crawl.db', maxPlaces: 0 },
    { checkpoint: '/tmp/crawl.db', maxPlaces: 1.5 },
    { checkpoint: '/tmp/crawl.db', activeMs: 0 },
    { checkpoint: '/tmp/crawl.db', activeMs: -10 },
    { checkpoint: '/tmp/crawl.db', activeMs: Number.NaN },
    { checkpoint: '/tmp/crawl.db', maxPagesPerSite: 0 },
    { checkpoint: '/tmp/crawl.db', maxPagesPerSite: 11 },
    { checkpoint: '/tmp/crawl.db', force: 'true' },
  ]) {
    const res = await callMcpTool('harvest_websites', invalidArgs, { runCli: spyRunCli });
    assert.equal(res.isError, true, `expected rejection for ${JSON.stringify(invalidArgs)}`);
  }
  assert.equal(recordedArgvs.length, 1, 'invalid arguments must never invoke runCli');
});

test('harvest_websites matches CLI harvest envelope and crawl_status harvest counts', async () => {
  await withTempDirAsync(async dir => {
    const mcpDir = join(dir, 'mcp');
    const cliDir = join(dir, 'cli');
    mkdirSync(mcpDir, { recursive: true });
    mkdirSync(cliDir, { recursive: true });
    const mcpCheckpoint = await seedVerifiedPlaceCheckpoint(mcpDir);
    const cliCheckpoint = await seedVerifiedPlaceCheckpoint(cliDir);

    const fixedNow = () => Date.UTC(2026, 11, 21, 10, 0, 0);
    const fetcher = createFakeHarvestFetcher();
    const injectedHarvest = opts =>
      harvestCheckpoint({
        ...opts,
        fetcher,
        delayMs: 0,
        now: fixedNow,
        sleep: async () => {},
      });

    const mcpRes = await callMcpTool(
      'harvest_websites',
      { checkpoint: mcpCheckpoint, insideOnly: true, maxPagesPerSite: 3 },
      { library: createBaseLibrary({ harvestCheckpoint: injectedHarvest }) },
    );
    assert.notEqual(mcpRes.isError, true);

    const cliRes = await runCliCapture(
      ['harvest', '--checkpoint', cliCheckpoint, '--inside-only', '--max-pages-per-site', '3'],
      createBaseLibrary({ harvestCheckpoint: injectedHarvest }),
    );
    assert.equal(cliRes.code, 0, cliRes.stderr);
    const cliParsed = JSON.parse(cliRes.stdout);

    assert.deepEqual(mcpRes.structuredContent, cliParsed);
    assert.equal(mcpRes.structuredContent?.version, 1);
    assert.equal(mcpRes.structuredContent?.command, 'harvest');
    assert.equal(mcpRes.structuredContent?.summary?.processed, 1);
    assert.equal(mcpRes.structuredContent?.summary?.pagesOk, 2);

    const mcpStatus = await callMcpTool('crawl_status', { checkpoint: mcpCheckpoint });
    const cliStatus = await runCliCapture(['status', '--checkpoint', cliCheckpoint]);
    assert.notEqual(mcpStatus.isError, true);
    assert.equal(cliStatus.code, 0);
    assert.deepEqual(mcpStatus.structuredContent?.harvest, JSON.parse(cliStatus.stdout).harvest);
    assert.equal(mcpStatus.structuredContent?.harvest?.eligibleOwnWebsite, 2);
    assert.equal(mcpStatus.structuredContent?.harvest?.harvested, 1);
    assert.equal(mcpStatus.structuredContent?.harvest?.byStatus?.ok, 1);
  });
});

test('get_website_pages supports McpToolDeps.getWebsitePages injection and validates inputs', async () => {
  const recordedOptions = [];
  const spyGetWebsitePages = opts => {
    recordedOptions.push(opts);
    return {
      checkpoint: opts.checkpoint,
      includeText: opts.includeText ?? true,
      maxCharsPerPage: opts.maxCharsPerPage ?? 5000,
      places: opts.providerPlaceIds.map(id => ({ providerPlaceId: id, harvest: null, pages: [] })),
    };
  };

  const ok = await callMcpTool(
    'get_website_pages',
    {
      checkpoint: '/tmp/crawl.db',
      providerPlaceIds: ['place:1', 'place:2'],
      includeText: false,
      maxCharsPerPage: 250,
    },
    { getWebsitePages: spyGetWebsitePages },
  );
  assert.notEqual(ok.isError, true);
  assert.deepEqual(recordedOptions, [
    {
      checkpoint: '/tmp/crawl.db',
      providerPlaceIds: ['place:1', 'place:2'],
      includeText: false,
      maxCharsPerPage: 250,
    },
  ]);
  assert.equal(ok.structuredContent?.places?.length, 2);

  const twentyOneIds = Array.from({ length: 21 }, (_, idx) => `place:${idx + 1}`);
  for (const invalidArgs of [
    { checkpoint: '', providerPlaceIds: ['place:1'] },
    { checkpoint: '/tmp/crawl.db', providerPlaceIds: [] },
    { checkpoint: '/tmp/crawl.db', providerPlaceIds: twentyOneIds },
    { checkpoint: '/tmp/crawl.db', providerPlaceIds: [''] },
    { checkpoint: '/tmp/crawl.db', providerPlaceIds: ['   '] },
    { checkpoint: '/tmp/crawl.db', providerPlaceIds: [123] },
    { checkpoint: '/tmp/crawl.db', providerPlaceIds: 'place:1' },
    { checkpoint: '/tmp/crawl.db', providerPlaceIds: ['place:1'], includeText: 'false' },
    { checkpoint: '/tmp/crawl.db', providerPlaceIds: ['place:1'], maxCharsPerPage: 0 },
    { checkpoint: '/tmp/crawl.db', providerPlaceIds: ['place:1'], maxCharsPerPage: 5001 },
    { checkpoint: '/tmp/crawl.db', providerPlaceIds: ['place:1'], maxCharsPerPage: 10.5 },
    { checkpoint: '/tmp/crawl.db', providerPlaceIds: ['place:1'], unexpected: true },
  ]) {
    const res = await callMcpTool('get_website_pages', invalidArgs, { getWebsitePages: spyGetWebsitePages });
    assert.equal(res.isError, true, `expected rejection for ${JSON.stringify(invalidArgs)}`);
  }
  assert.equal(recordedOptions.length, 1, 'invalid arguments must never invoke getWebsitePages');
});

test('get_website_pages end-to-end projects truncated or omitted cleanText and returns empty entry for unknown/unharvested IDs', async () => {
  await withTempDirAsync(async dir => {
    const checkpoint = await seedVerifiedPlaceCheckpoint(dir);
    await harvestCheckpoint({
      checkpoint,
      insideOnly: true,
      fetcher: createFakeHarvestFetcher(),
      delayMs: 0,
      sleep: async () => {},
    });

    const truncated = await callMcpTool('get_website_pages', {
      checkpoint,
      providerPlaceIds: ['place:alpha', 'place:outside', 'place:does-not-exist'],
      maxCharsPerPage: 25,
    });
    assert.notEqual(truncated.isError, true);
    assert.equal(truncated.structuredContent?.includeText, true);
    assert.equal(truncated.structuredContent?.maxCharsPerPage, 25);

    const places = truncated.structuredContent?.places ?? [];
    assert.equal(places.length, 3);
    assert.equal(places[0].providerPlaceId, 'place:alpha');
    assert.equal(places[0].harvest?.harvestStatus, 'ok');
    assert.equal(places[0].pages.length, 2);
    assert.equal(places[0].pages[0].isHomepage, true);
    assert.equal(places[0].pages[0].cleanText.length, 25);
    assert.equal(places[0].pages[0].cleanTextTruncated, true);

    assert.deepEqual(places[1], { providerPlaceId: 'place:outside', harvest: null, pages: [] });
    assert.deepEqual(places[2], { providerPlaceId: 'place:does-not-exist', harvest: null, pages: [] });

    const omitted = await callMcpTool('get_website_pages', {
      checkpoint,
      providerPlaceIds: ['place:alpha'],
      includeText: false,
    });
    assert.notEqual(omitted.isError, true);
    assert.equal(omitted.structuredContent?.includeText, false);
    assert.equal(omitted.structuredContent?.places?.[0]?.pages?.[0]?.cleanText, null);
    assert.equal(omitted.structuredContent?.places?.[0]?.pages?.[0]?.cleanTextTruncated, false);
  });
});

test('get_website_pages works read-only on v0.5.1 checkpoints without harvest tables', async () => {
  await withTempDirAsync(async dir => {
    const checkpoint = createProviderCheckpoint(dir, [
      [{ id: 'place:legacy', name: 'Legacy Cafe', coordinate: { latitude: 0, longitude: 0 } }],
    ]);

    const db = new DatabaseSync(checkpoint);
    try {
      db.exec('DROP TABLE IF EXISTS website_pages; DROP TABLE IF EXISTS website_harvest;');
    } finally {
      db.close();
    }

    const res = await callMcpTool('get_website_pages', {
      checkpoint,
      providerPlaceIds: ['place:legacy'],
    });
    assert.notEqual(res.isError, true);
    assert.deepEqual(res.structuredContent, {
      checkpoint,
      includeText: true,
      maxCharsPerPage: 5000,
      places: [{ providerPlaceId: 'place:legacy', harvest: null, pages: [] }],
    });

    const verifyDb = new DatabaseSync(checkpoint, { readOnly: true });
    try {
      const tables = verifyDb
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('website_harvest', 'website_pages')")
        .all();
      assert.equal(tables.length, 0, 'get_website_pages must remain read-only on v0.5.1 checkpoints');
    } finally {
      verifyDb.close();
    }
  });
});

test('export_results MCP parity with CLI export includes structured harvest signals and omits cleanText across json, jsonl, and csv', async () => {
  await withTempDirAsync(async dir => {
    const checkpoint = await seedVerifiedPlaceCheckpoint(dir);
    await harvestCheckpoint({
      checkpoint,
      insideOnly: true,
      fetcher: createFakeHarvestFetcher(),
      delayMs: 0,
      sleep: async () => {},
    });

    for (const format of ['json', 'jsonl', 'csv']) {
      const mcpExport = await callMcpTool('export_results', {
        checkpoint,
        format,
        insideOnly: true,
        dedupe: true,
      });
      const cliExport = await runCliCapture([
        'export',
        '--checkpoint', checkpoint,
        '--format', format,
        '--inside-only',
        '--dedupe',
      ]);

      assert.notEqual(mcpExport.isError, true, `MCP export ${format} failed`);
      assert.equal(cliExport.code, 0, `CLI export ${format} failed: ${cliExport.stderr}`);

      const rawMcpText = mcpExport.content[0].text;
      assert.equal(rawMcpText.includes(CLEAN_TEXT_SENTINEL), false, `${format} export must never leak cleanText`);

      if (format === 'json') {
        assert.deepEqual(mcpExport.structuredContent, JSON.parse(cliExport.stdout));
        assert.equal(mcpExport.structuredContent?.status?.harvest?.harvested, 1);
        const firstPlace = mcpExport.structuredContent?.providerPlaceIdGroups?.[0];
        assert.equal(firstPlace?.harvestStatus, 'ok');
        assert.equal(firstPlace?.harvestedPagesCount, 2);
        assert.deepEqual(firstPlace?.harvestedEmails, ['hello@alpha.example', 'sales@alpha.example']);
      } else {
        assert.equal(mcpExport.structuredContent?.format, format);
        assert.equal(mcpExport.structuredContent?.content, cliExport.stdout);
        assert.deepEqual(mcpExport.structuredContent?.summary, JSON.parse(cliExport.stderr));
        assert.equal(mcpExport.structuredContent?.summary?.status?.harvest?.harvested, 1);
        assert.match(mcpExport.structuredContent?.content ?? '', /hello@alpha\.example/);
      }
    }
  });
});

test('harvest_websites propagates lock-refusal error on active-interval / crash-pending checkpoints', async () => {
  await withTempDirAsync(async dir => {
    const checkpoint = createCrashedProviderCheckpoint(dir);
    const res = await callMcpTool('harvest_websites', { checkpoint });
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /active|recovery|interrupt|cancel/i);
  });
});
