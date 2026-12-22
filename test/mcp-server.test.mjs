import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import {
  admitNextCell,
  applyDiscoveryResult,
  createTraversal,
  observeKnownId,
  reserveSubmission,
  validateGeometry,
} from '../dist/index.js';
import { DurableState } from '../dist/durable-state.js';
import { listMcpTools } from '../dist/mcp-tools.js';
import { createMcpServer } from '../dist/mcp.js';

const PACKAGE_JSON = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

const PROVIDER_BINDING = {
  version: 2,
  mode: 'bright-data',
  keyword: 'coffee',
  country: 'GB',
  zoom: 14,
  limitPerInput: 20,
};

async function withTempDirAsync(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-server-'));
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

async function runInProcess(messages, options = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  const chunks = [];
  output.setEncoding('utf8');
  output.on('data', chunk => chunks.push(chunk));

  const server = createMcpServer({ input, output, ...options });
  for (const msg of messages) {
    input.write(typeof msg === 'string' ? msg : `${JSON.stringify(msg)}\n`);
  }
  input.end();
  await server.done;
  const raw = chunks.join('');
  const lines = raw === '' ? [] : raw.split('\n').filter(line => line.length > 0);
  return { raw, lines, responses: lines.map(line => JSON.parse(line)) };
}

test('initialize negotiates 2025-06-18, 2025-03-26, 2024-11-05, and falls back to 2025-06-18 for unknown versions', async () => {
  const cases = [
    { requested: '2025-06-18', expected: '2025-06-18' },
    { requested: '2025-03-26', expected: '2025-03-26' },
    { requested: '2024-11-05', expected: '2024-11-05' },
    { requested: '2099-01-01', expected: '2025-06-18' },
  ];

  for (const { requested, expected } of cases) {
    const { responses } = await runInProcess([
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: requested, capabilities: {}, clientInfo: { name: 'test-client', version: '1.0.0' } },
      },
    ]);
    assert.equal(responses.length, 1, `expected 1 response for protocolVersion=${requested}`);
    assert.deepEqual(responses[0], {
      jsonrpc: '2.0',
      id: 1,
      result: {
        protocolVersion: expected,
        capabilities: { tools: {} },
        serverInfo: { name: 'maps-reactive-crawler', version: PACKAGE_JSON.version },
      },
    });
  }
});

test('pre-initialize tools/list is rejected with JSON-RPC error -32002', async () => {
  const { responses } = await runInProcess([{ jsonrpc: '2.0', id: 1, method: 'tools/list' }]);
  assert.equal(responses.length, 1);
  assert.equal(responses[0].id, 1);
  assert.equal(responses[0].error?.code, -32002);
  assert.match(responses[0].error?.message ?? '', /not initialized/i);
});

test('pre-initialize tools/call is rejected with JSON-RPC error -32002', async () => {
  const { responses } = await runInProcess([
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'crawl_status', arguments: { checkpoint: '/tmp/a.db' } } },
  ]);
  assert.equal(responses.length, 1);
  assert.equal(responses[0].id, 2);
  assert.equal(responses[0].error?.code, -32002);
  assert.match(responses[0].error?.message ?? '', /not initialized/i);
});

test('post-initialize tools/list and tools/call succeed before notifications/initialized arrives (pipelined client)', async () => {
  const { responses } = await runInProcess(
    [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'crawl_status', arguments: { checkpoint: '/tmp/a.db' } } },
    ],
    {
      callTool: async () => ({ content: [{ type: 'text', text: '{"ok":true}' }], structuredContent: { ok: true } }),
    },
  );
  assert.equal(responses.length, 3);
  assert.equal(responses[0].id, 1);
  assert.equal(responses[1].id, 2);
  assert.equal(responses[1].result?.tools?.length, 14);
  assert.equal(responses[2].id, 3);
  assert.deepEqual(responses[2].result?.structuredContent, { ok: true });
});

test('ping succeeds before and after initialize including with falsy request id 0', async () => {
  const { responses } = await runInProcess([
    { jsonrpc: '2.0', id: 0, method: 'ping' },
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
    { jsonrpc: '2.0', id: 2, method: 'ping' },
  ]);
  assert.equal(responses.length, 3);
  assert.deepEqual(responses[0], { jsonrpc: '2.0', id: 0, result: {} });
  assert.equal(responses[1].id, 1);
  assert.deepEqual(responses[2], { jsonrpc: '2.0', id: 2, result: {} });
});

test('notifications without id emit zero responses (verified with trailing ping positive control)', async () => {
  const { responses } = await runInProcess([
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 99 } },
    { jsonrpc: '2.0', method: 'notifications/custom', params: { foo: 'bar' } },
    { jsonrpc: '2.0', id: 'after-notifications', method: 'ping' },
  ]);
  assert.equal(responses.length, 1);
  assert.deepEqual(responses[0], { jsonrpc: '2.0', id: 'after-notifications', result: {} });
});

test('tools/list returns all 14 tools from listMcpTools()', async () => {
  const { responses } = await runInProcess([
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
  ]);
  assert.equal(responses.length, 2);
  assert.deepEqual(responses[1].result, { tools: listMcpTools() });
});

test('tools/call returns successful tool result', async () => {
  const expected = { content: [{ type: 'text', text: '{"state":"idle"}' }], structuredContent: { state: 'idle' } };
  const received = [];
  const { responses } = await runInProcess(
    [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'crawl_status', arguments: { checkpoint: '/tmp/a.db' } } },
    ],
    {
      callTool: async (name, args) => {
        received.push({ name, args });
        return expected;
      },
    },
  );
  assert.equal(responses.length, 2);
  assert.deepEqual(received, [{ name: 'crawl_status', args: { checkpoint: '/tmp/a.db' } }]);
  assert.deepEqual(responses[1], { jsonrpc: '2.0', id: 2, result: expected });
});

test('tools/call returns tool-level isError: true for spend-gate refusal', async () => {
  const { responses } = await runInProcess([
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
    {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'start_crawl',
        arguments: {
          checkpoint: '/tmp/never.db',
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
        },
      },
    },
  ]);
  assert.equal(responses.length, 2);
  assert.equal(responses[1].error, undefined);
  assert.equal(responses[1].result?.isError, true);
  assert.match(responses[1].result?.content?.[0]?.text ?? '', /preview_start/);
});

test('tools/call returns JSON-RPC error -32602 for unknown tool name', async () => {
  const { responses } = await runInProcess([
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'nonexistent_tool', arguments: {} } },
  ]);
  assert.equal(responses.length, 2);
  assert.equal(responses[1].id, 2);
  assert.equal(responses[1].error?.code, -32602);
});

test('tools/call returns JSON-RPC error -32603 Internal error without leaking raw exception message', async () => {
  const { responses } = await runInProcess(
    [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'crawl_status', arguments: { checkpoint: '/tmp/a.db' } } },
    ],
    {
      callTool: async () => {
        throw new Error('unexpected internal boom');
      },
    },
  );
  assert.equal(responses.length, 2);
  assert.equal(responses[1].id, 2);
  assert.deepEqual(responses[1].error, { code: -32603, message: 'Internal error' });
});

test('unexpected throw in listTools does not surface unhandledRejection and server continues serving requests', async () => {
  const unhandled = [];
  const onUnhandled = reason => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    const input = new PassThrough();
    const output = new PassThrough();
    const chunks = [];
    output.setEncoding('utf8');
    output.on('data', chunk => chunks.push(chunk));

    const server = createMcpServer({
      input,
      output,
      listTools: () => {
        throw new Error('listTools exploded');
      },
    });

    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })}\n`);
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`);
    await new Promise(resolve => setImmediate(resolve));
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping' })}\n`);
    input.end();
    await server.done;

    const responses = chunks
      .join('')
      .split('\n')
      .filter(line => line.length > 0)
      .map(line => JSON.parse(line));
    assert.equal(unhandled.length, 0, 'dispatchLine must not emit unhandledRejection');
    assert.equal(responses.some(r => r.id === 3 && r.result !== undefined), true);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('tools/call rejects non-object arguments (null, array, primitive) with -32602 and treats omitted arguments as {}', async () => {
  const receivedArgs = [];
  const { responses } = await runInProcess(
    [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'crawl_status', arguments: null } },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'crawl_status', arguments: ['a'] } },
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'crawl_status', arguments: 'not-an-object' } },
      { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'crawl_status' } },
    ],
    {
      callTool: async (_name, args) => {
        receivedArgs.push(args);
        return { content: [{ type: 'text', text: 'ok' }] };
      },
    },
  );
  assert.equal(responses.length, 5);
  assert.equal(responses[1].error?.code, -32602);
  assert.equal(responses[2].error?.code, -32602);
  assert.equal(responses[3].error?.code, -32602);
  assert.equal(responses[4].error, undefined);
  assert.deepEqual(receivedArgs, [{}]);
});

test('malformed JSON returns -32700 Parse error with id: null', async () => {
  const { responses } = await runInProcess(['{not-valid-json\n']);
  assert.equal(responses.length, 1);
  assert.equal(responses[0].jsonrpc, '2.0');
  assert.equal(responses[0].id, null);
  assert.equal(responses[0].error?.code, -32700);
});

test('invalid JSON-RPC request returns -32600 Invalid Request', async () => {
  const { responses } = await runInProcess([
    { jsonrpc: '1.0', id: 10, method: 'ping' },
    { jsonrpc: '2.0', id: 11 },
    '42\n',
  ]);
  assert.equal(responses.length, 3);
  assert.equal(responses[0].id, 10);
  assert.equal(responses[0].error?.code, -32600);
  assert.equal(responses[1].id, 11);
  assert.equal(responses[1].error?.code, -32600);
  assert.equal(responses[2].id, null);
  assert.equal(responses[2].error?.code, -32600);
});

test('unknown method returns -32601 Method not found', async () => {
  const { responses } = await runInProcess([{ jsonrpc: '2.0', id: 7, method: 'resources/list' }]);
  assert.equal(responses.length, 1);
  assert.equal(responses[0].id, 7);
  assert.equal(responses[0].error?.code, -32601);
});

test('framing handles chunked mid-line splits (including split multi-byte UTF-8), multiple messages per chunk, CRLF/LF, and empty lines', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const chunks = [];
  output.setEncoding('utf8');
  output.on('data', chunk => chunks.push(chunk));

  const receivedTexts = [];
  const server = createMcpServer({
    input,
    output,
    callTool: async (_name, args) => {
      receivedTexts.push(args.text);
      return { content: [{ type: 'text', text: String(args.text) }] };
    },
  });

  const initMsg = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
  const utf8Msg = Buffer.from(
    `${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'lookup_location', arguments: { text: 'Café ☕ York' } } })}\r\n`,
    'utf8',
  );
  // Split right inside the multi-byte '☕' sequence (3 bytes in UTF-8)
  const coffeeIdx = utf8Msg.indexOf(Buffer.from('☕', 'utf8'));
  assert.ok(coffeeIdx > 0);

  input.write('\n\r\n');
  input.write(initMsg.slice(0, 15));
  input.write(`${initMsg.slice(15)}\r\n${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping' })}\n\n`);
  input.write(utf8Msg.subarray(0, coffeeIdx + 1));
  input.write(utf8Msg.subarray(coffeeIdx + 1));
  input.end();

  await server.done;
  const responses = chunks
    .join('')
    .split('\n')
    .filter(line => line.length > 0)
    .map(line => JSON.parse(line));

  assert.equal(responses.length, 3);
  const byId = new Map(responses.map(r => [r.id, r]));
  assert.equal(byId.get(1)?.result?.protocolVersion, '2025-06-18');
  assert.deepEqual(byId.get(3)?.result, {});
  assert.deepEqual(receivedTexts, ['Café ☕ York']);
  assert.equal(byId.get(2)?.result?.content?.[0]?.text, 'Café ☕ York');
});

test('graceful EOF drain waits for in-flight async tool call to settle and flush response before done resolves', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const chunks = [];
  output.setEncoding('utf8');
  output.on('data', chunk => chunks.push(chunk));

  let releaseTool;
  let toolStarted;
  let toolWasStarted = false;
  const toolStartedPromise = new Promise(resolve => {
    toolStarted = () => {
      toolWasStarted = true;
      resolve();
    };
  });
  let toolFinished = false;

  const server = createMcpServer({
    input,
    output,
    callTool: async () => {
      toolStarted();
      await new Promise(resolve => {
        releaseTool = resolve;
      });
      toolFinished = true;
      return { content: [{ type: 'text', text: 'drained-ok' }] };
    },
  });

  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })}\n`);
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'crawl_status', arguments: {} } })}\n`);
  await Promise.race([toolStartedPromise, new Promise(resolve => setTimeout(resolve, 50))]);
  assert.equal(toolWasStarted, true, 'expected in-flight tool call to start');

  let doneResolved = false;
  const donePromise = server.done.then(() => {
    doneResolved = true;
  });

  input.end();
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(doneResolved, false, 'server.done must not resolve while tool call is still in-flight');
  assert.equal(toolFinished, false);

  releaseTool();
  await donePromise;
  assert.equal(doneResolved, true);
  assert.equal(toolFinished, true);

  const lines = chunks
    .join('')
    .split('\n')
    .filter(line => line.length > 0);
  assert.equal(lines.length, 2);
  const responses = lines.map(line => JSON.parse(line));
  assert.equal(responses[1].id, 2);
  assert.equal(responses[1].result?.content?.[0]?.text, 'drained-ok');
});

test('end-to-end offline subprocess test spawning node dist/cli.js mcp over real stdio pipes', async () => {
  await withTempDirAsync(async dir => {
    const fixturePath = createLocationFixture(dir);
    const checkpointPath = createProviderCheckpoint(dir, [
      [
        { id: 'place:in', name: 'Inside Cafe', coordinate: { latitude: 0, longitude: 0 } },
        { id: 'place:in', name: 'Inside Cafe Dup', coordinate: { latitude: 0.0001, longitude: 0.0001 } },
        { id: 'place:out', name: 'Outside Cafe', coordinate: { latitude: 5, longitude: 5 } },
      ],
    ]);

    const childEnv = { ...process.env };
    delete childEnv.BRIGHT_DATA_API_KEY;
    delete childEnv.BRIGHT_DATA_SERP_ZONE;

    const child = spawn(process.execPath, ['dist/cli.js', 'mcp'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: childEnv,
    });

    const stdoutChunks = [];
    const stderrChunks = [];
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => stdoutChunks.push(chunk));
    child.stderr.on('data', chunk => stderrChunks.push(chunk));

    const requests = [
      { jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 1, method: 'ping' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'lookup_location',
          arguments: { text: 'York', country: 'GB', fixture: fixturePath, select: 1 },
        },
      },
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'preview_start',
          arguments: {
            checkpoint: join(dir, 'preview-only.db'),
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
          },
        },
      },
      {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: {
          name: 'start_crawl',
          arguments: {
            checkpoint: join(dir, 'blocked.db'),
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
          },
        },
      },
      {
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: {
          name: 'preview_enrich',
          arguments: { checkpoint: checkpointPath, verifyHttp: true, webSearch: true, insideOnly: true },
        },
      },
      {
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: {
          name: 'list_website_candidates',
          arguments: { checkpoint: checkpointPath, insideOnly: true },
        },
      },
      {
        jsonrpc: '2.0',
        id: 8,
        method: 'tools/call',
        params: {
          name: 'record_website_evidence',
          arguments: {
            checkpoint: checkpointPath,
            entries: [
              {
                providerPlaceId: 'place:in',
                verdict: 'candidate_url',
                url: 'https://insidecafe.example',
                note: 'Host-assisted search',
              },
            ],
            verifyHttp: false,
          },
        },
      },
      {
        jsonrpc: '2.0',
        id: 9,
        method: 'tools/call',
        params: {
          name: 'enrich_places',
          arguments: { checkpoint: checkpointPath, webSearch: true },
        },
      },
      {
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: { name: 'crawl_status', arguments: { checkpoint: checkpointPath } },
      },
      {
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: {
          name: 'export_results',
          arguments: { checkpoint: checkpointPath, format: 'csv', insideOnly: true, dedupe: true },
        },
      },
    ];

    for (const req of requests) {
      child.stdin.write(`${JSON.stringify(req)}\n`);
    }
    child.stdin.end();

    const exitCode = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', code => resolve(code));
    });

    assert.equal(exitCode, 0);
    assert.equal(stderrChunks.join(''), '');

    const rawStdout = stdoutChunks.join('');
    const lines = rawStdout.split('\n').filter(line => line.length > 0);
    assert.equal(lines.length, 12, `expected 12 JSON-RPC responses (13 messages minus 1 notification), got ${lines.length}`);
    const responses = lines.map(line => JSON.parse(line));
    const byId = new Map(responses.map(r => [r.id, r]));

    assert.equal(byId.get(0)?.result?.protocolVersion, '2025-06-18');
    assert.equal(byId.get(0)?.result?.serverInfo?.version, PACKAGE_JSON.version);
    assert.deepEqual(byId.get(1)?.result, {});
    assert.equal(byId.get(2)?.result?.tools?.length, 14);

    const loc = byId.get(3)?.result;
    assert.notEqual(loc?.isError, true);
    assert.equal(loc?.structuredContent?.label, 'York, England');

    const preview = byId.get(4)?.result;
    assert.notEqual(preview?.isError, true);
    assert.equal(preview?.structuredContent?.kind, 'preview');
    assert.equal(preview?.structuredContent?.authorization, 'not-authorized');

    const blockedStart = byId.get(5)?.result;
    assert.equal(blockedStart?.isError, true);
    assert.match(blockedStart?.content?.[0]?.text ?? '', /preview_start/);

    const previewEnrichRes = byId.get(6)?.result;
    assert.notEqual(previewEnrichRes?.isError, true);
    assert.equal(previewEnrichRes?.structuredContent?.kind, 'enrich_preview');
    assert.equal(previewEnrichRes?.structuredContent?.stages?.webSearch, true);
    assert.equal(previewEnrichRes?.structuredContent?.authorization, 'not-authorized');

    const listCandRes = byId.get(7)?.result;
    assert.notEqual(listCandRes?.isError, true);
    assert.equal(listCandRes?.structuredContent?.returnedCount, 1);
    assert.equal(listCandRes?.structuredContent?.candidates?.[0]?.providerPlaceId, 'place:in');

    const recordRes = byId.get(8)?.result;
    assert.notEqual(recordRes?.isError, true);
    assert.equal(recordRes?.structuredContent?.recorded, 1);
    assert.equal(recordRes?.structuredContent?.records?.[0]?.websiteEvidenceSource, 'host_web_search');

    const blockedEnrich = byId.get(9)?.result;
    assert.equal(blockedEnrich?.isError, true);
    assert.match(blockedEnrich?.content?.[0]?.text ?? '', /preview_enrich/);
    assert.match(blockedEnrich?.content?.[0]?.text ?? '', /\$1\.50\/1,000/);
    assert.match(blockedEnrich?.content?.[0]?.text ?? '', /confirm:\s*true/);

    const statusRes = byId.get(10)?.result;
    assert.notEqual(statusRes?.isError, true);
    assert.equal(statusRes?.structuredContent?.version, 1);
    assert.equal(statusRes?.structuredContent?.enrichment?.totalUniquePlaces, 2);
    assert.equal(statusRes?.structuredContent?.enrichment?.byStatus?.unverified, 2);

    const exportRes = byId.get(11)?.result;
    assert.notEqual(exportRes?.isError, true);
    assert.equal(exportRes?.structuredContent?.format, 'csv');
    assert.match(exportRes?.structuredContent?.content ?? '', /place:in/);
    assert.match(exportRes?.structuredContent?.content ?? '', /host_web_search/);
    assert.doesNotMatch(exportRes?.structuredContent?.content ?? '', /place:out/);
    assert.equal(exportRes?.structuredContent?.summary?.type, 'export_summary');
    assert.equal(exportRes?.structuredContent?.summary?.projection?.dedupe?.verifiedIdentity, false);
    assert.equal(exportRes?.structuredContent?.summary?.status?.enrichment?.totalUniquePlaces, 2);
  });
});

test('broken pipe EPIPE error on output does not throw and subsequent send calls safely no-op', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const chunks = [];
  output.setEncoding('utf8');
  output.on('data', chunk => chunks.push(chunk));

  const server = createMcpServer({ input, output });

  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })}\n`);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(chunks.length, 1);

  let writesAfterError = 0;
  const origWrite = output.write.bind(output);
  output.write = (...args) => {
    writesAfterError++;
    return origWrite(...args);
  };

  // Emit EPIPE directly on output without any external error listener; createMcpServer must handle it.
  const epipe = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
  assert.doesNotThrow(() => {
    output.emit('error', epipe);
  });

  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' })}\n`);
  input.end();
  await server.done;
  assert.equal(writesAfterError, 0, 'send must safely no-op after output broken-pipe error');
});

test('send safely no-ops when output is already destroyed or writableEnded', async () => {
  for (const mode of ['destroyed', 'ended']) {
    const input = new PassThrough();
    const output = new PassThrough();
    let releaseTool;
    const toolStarted = new Promise(resolve => {
      const server = createMcpServer({
        input,
        output,
        callTool: async () => {
          resolve();
          await new Promise(r => {
            releaseTool = r;
          });
          return { content: [{ type: 'text', text: 'late-result' }] };
        },
      });
      // Attach server reference so we can await done outside
      input._testServer = server;
    });

    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })}\n`);
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'crawl_status', arguments: {} } })}\n`);
    await toolStarted;

    if (mode === 'destroyed') {
      output.destroy();
    } else {
      output.end();
    }

    let writeCalls = 0;
    output.write = () => {
      writeCalls++;
      throw new Error(`output.write must not be called when output is ${mode}`);
    };

    releaseTool();
    input.end();
    await input._testServer.done;
    assert.equal(writeCalls, 0, `send must no-op when output is ${mode}`);
  }
});
