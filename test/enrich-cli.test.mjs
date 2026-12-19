import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  admitNextCell,
  applyDiscoveryResult,
  cancel,
  createTraversal,
  dispatchSubmission,
  enrichCheckpoint,
  exportResults,
  observeKnownId,
  previewEnrich,
  reserveSubmission,
  resume,
  SerpProviderError,
  start,
  status,
  validateGeometry,
} from '../dist/index.js';
import { DurableState, readOnlyCheckpointSnapshot } from '../dist/durable-state.js';
import { runCli } from '../dist/cli.js';

const CLI_PATH = new URL('../dist/cli.js', import.meta.url).pathname;
const FIXTURE_IDENTITY = 'a'.repeat(64);
const GEOMETRY = validateGeometry({
  seed: { latitude: 0, longitude: 0 },
  spacing: 100,
  area: { type: 'bbox', south: -1, north: 1, west: -1, east: 1 },
});

function createIo() {
  let stdout = '';
  let stderr = '';
  return {
    io: {
      stdout: (text) => { stdout += text; },
      stderr: (text) => { stderr += text; },
    },
    get stdout() { return stdout; },
    get stderr() { return stderr; },
  };
}

function createBaseLibrary(overrides = {}) {
  return {
    start,
    resume,
    cancelCheckpoint: cancel,
    status,
    exportResults,
    ...overrides,
  };
}

function createCheckpointFixture(cellBatches) {
  const dir = mkdtempSync(join(tmpdir(), 'enrich-cli-'));
  const checkpoint = join(dir, 'state.db');

  let state = createTraversal(GEOMETRY, {
    cells: Math.max(5, cellBatches.length + 2),
    submissions: Math.max(1, cellBatches.length),
    activeTime: 10_000,
  });

  for (let index = 0; index < cellBatches.length; index++) {
    const key = state.queue[0];
    state = admitNextCell(state);
    state = reserveSubmission(state, key);
    state = dispatchSubmission(state, key);
    state = observeKnownId(state, key, `snap-${index + 1}`, 10);
    state = applyDiscoveryResult(state, key, {
      status: 'success',
      candidates: cellBatches[index],
    });
  }

  DurableState.createBound(checkpoint, FIXTURE_IDENTITY, state);
  return {
    dir,
    checkpoint,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

test('CLI enrich --verify-http --preview prints exact previewEnrich JSON read-only without credentials or --confirm', () => {
  const { checkpoint, cleanup } = createCheckpointFixture([[
    { id: 'p-own', name: 'Own', coordinate: { latitude: 0, longitude: 0 }, website: 'https://own.example' },
    { id: 'p-social', name: 'Social', coordinate: { latitude: 0, longitude: 0 }, website: 'https://instagram.com/social' },
    { id: 'p-none', name: 'None', coordinate: { latitude: 0, longitude: 0 } },
    { id: 'p-outside', name: 'Outside', coordinate: { latitude: 5, longitude: 5 }, website: 'https://outside.example' },
  ]]);
  try {
    const before = readFileSync(checkpoint);
    const proc = spawnSync(
      process.execPath,
      [
        CLI_PATH,
        'enrich',
        '--checkpoint', checkpoint,
        '--verify-http',
        '--preview',
        '--inside-only',
        '--max-places', '1',
        '--active-ms', '5000',
      ],
      { encoding: 'utf8', env: { PATH: process.env.PATH ?? '' } },
    );
    assert.equal(proc.status, 0, proc.stderr);
    assert.equal(proc.stderr, '');
    const actual = JSON.parse(proc.stdout);
    const expected = previewEnrich({
      checkpoint,
      verifyHttp: true,
      insideOnly: true,
      maxPlaces: 1,
      activeMs: 5000,
    });
    assert.deepEqual(actual, expected);
    assert.deepEqual(readFileSync(checkpoint), before);
  } finally {
    cleanup();
  }
});

test('CLI enrich --verify-http executes with injected offline verifier and prints { version: 1, command: "enrich", summary, status }', async () => {
  const { checkpoint, cleanup } = createCheckpointFixture([[
    { id: 'p-own', name: 'Own', coordinate: { latitude: 0, longitude: 0 }, website: 'https://own.example' },
    { id: 'p-parked', name: 'Parked', coordinate: { latitude: 0, longitude: 0 }, website: 'https://parked.example' },
    { id: 'p-outside', name: 'Outside', coordinate: { latitude: 5, longitude: 5 }, website: 'https://outside.example' },
  ]]);
  try {
    const receivedOptions = [];
    const verifier = async (url) => {
      if (url === 'https://own.example') {
        return {
          websiteStatus: 'own_website',
          websiteEvidenceSource: 'http_verify',
          verifiedWebsite: 'https://own.example/',
          httpStatus: 200,
          httpReason: 'ok',
          pageTitle: 'Own Site',
        };
      }
      return {
        websiteStatus: 'broken_or_parked',
        websiteEvidenceSource: 'http_verify',
        verifiedWebsite: null,
        httpStatus: 404,
        httpReason: 'http_4xx',
        pageTitle: null,
      };
    };

    const captured = createIo();
    const code = await runCli(
      [
        'enrich',
        '--checkpoint', checkpoint,
        '--verify-http',
        '--inside-only',
        '--max-places', '2',
        '--active-ms', '5000',
      ],
      createBaseLibrary({
        enrichCheckpoint: (opts) => {
          receivedOptions.push(opts);
          return enrichCheckpoint({ ...opts, verifier, now: () => Date.parse('2026-12-19T12:00:00.000Z') });
        },
      }),
      captured.io,
    );

    assert.equal(code, 0, captured.stderr);
    assert.equal(captured.stderr, '');
    assert.deepEqual(receivedOptions, [{
      checkpoint,
      verifyHttp: true,
      insideOnly: true,
      maxPlaces: 2,
      activeMs: 5000,
    }]);

    const output = JSON.parse(captured.stdout);
    assert.equal(output.version, 1);
    assert.equal(output.command, 'enrich');
    assert.equal(output.summary.processed, 2);
    assert.equal(output.summary.countsByStatus.own_website, 1);
    assert.equal(output.summary.countsByStatus.broken_or_parked, 1);
    assert.deepEqual(output.status.enrichment, {
      totalUniquePlaces: 3,
      ascertainedOwnWebsite: 1,
      byStatus: {
        own_website: 1,
        social_or_directory: 0,
        broken_or_parked: 1,
        no_website_found: 0,
        unverified: 1,
      },
    });
    assert.deepEqual(output.status, status({ checkpoint }));
  } finally {
    cleanup();
  }
});

test('CLI enrich fails closed on missing --checkpoint, missing stage flag, and invalid/duplicate options', async () => {
  const { checkpoint, cleanup } = createCheckpointFixture([[
    { id: 'p-1', name: 'One', coordinate: { latitude: 0, longitude: 0 }, website: 'https://one.example' },
  ]]);
  try {
    const cases = [
      { name: 'missing --checkpoint', args: ['enrich', '--verify-http'], pattern: /Missing required option --checkpoint/i },
      { name: 'missing stage flag', args: ['enrich', '--checkpoint', checkpoint], pattern: /--verify-http/i },
      { name: 'unsupported --confirm', args: ['enrich', '--checkpoint', checkpoint, '--verify-http', '--confirm'], pattern: /Option --confirm is not supported for local --verify-http enrichment/ },
      { name: 'duplicate --verify-http', args: ['enrich', '--checkpoint', checkpoint, '--verify-http', '--verify-http'], pattern: /Duplicate option: --verify-http/i },
      { name: 'duplicate --checkpoint', args: ['enrich', '--checkpoint', checkpoint, '--checkpoint', checkpoint, '--verify-http'], pattern: /Duplicate option: --checkpoint/i },
      { name: 'boolean option with value', args: ['enrich', '--checkpoint', checkpoint, '--verify-http', 'true'], pattern: /Boolean option --verify-http does not take a value/i },
      { name: 'unknown option', args: ['enrich', '--checkpoint', checkpoint, '--verify-http', '--bogus'], pattern: /Unknown option: --bogus/i },
      { name: 'invalid --max-places zero', args: ['enrich', '--checkpoint', checkpoint, '--verify-http', '--max-places', '0'], pattern: /--max-places/i },
      { name: 'invalid --max-places float', args: ['enrich', '--checkpoint', checkpoint, '--verify-http', '--max-places', '1.5'], pattern: /--max-places/i },
      { name: 'invalid --active-ms zero', args: ['enrich', '--checkpoint', checkpoint, '--verify-http', '--active-ms', '0'], pattern: /--active-ms/i },
      { name: 'invalid --active-ms non-number', args: ['enrich', '--checkpoint', checkpoint, '--verify-http', '--active-ms', 'abc'], pattern: /--active-ms/i },
      { name: 'missing value for --max-places', args: ['enrich', '--checkpoint', checkpoint, '--verify-http', '--max-places'], pattern: /Missing value for --max-places/i },
    ];

    for (const item of cases) {
      const captured = createIo();
      const code = await runCli(item.args, createBaseLibrary(), captured.io);
      assert.equal(code, 1, `${item.name}: expected exit 1`);
      assert.equal(captured.stdout, '', `${item.name}: expected empty stdout`);
      assert.match(captured.stderr, item.pattern, `${item.name}: stderr mismatch`);
    }
  } finally {
    cleanup();
  }
});

test('CliLibrary remains backward-compatible when enrich methods are omitted (e.g. MCP DEFAULT_LIBRARY)', async () => {
  const { checkpoint, cleanup } = createCheckpointFixture([[
    { id: 'p-1', name: 'One', coordinate: { latitude: 0, longitude: 0 }, website: 'https://one.example' },
  ]]);
  try {
    const captured = createIo();
    // Library without previewEnrich or enrichCheckpoint properties
    const code = await runCli(
      ['enrich', '--checkpoint', checkpoint, '--verify-http', '--preview'],
      createBaseLibrary(),
      captured.io,
    );
    assert.equal(code, 0, captured.stderr);
    assert.equal(captured.stderr, '');
    assert.equal(JSON.parse(captured.stdout).kind, 'enrich_preview');
  } finally {
    cleanup();
  }
});

test('projectOperatorStatus deduplicates multi-observation places with firstNonNull baseline website sorted by observationId', () => {
  const { checkpoint, cleanup } = createCheckpointFixture([
    [
      // First observation for p-multi has no website; second observation in cell 2 has social URL
      { id: 'p-multi', name: 'Multi', coordinate: { latitude: 0, longitude: 0 } },
      { id: 'p-invalid', name: 'Bad URL', coordinate: { latitude: 0, longitude: 0 }, website: 'not-a-url' },
      { id: 'p-unverified', name: 'Plain', coordinate: { latitude: 0, longitude: 0 }, website: 'https://plain.example' },
      { id: 'p-none', name: 'None', coordinate: { latitude: 0, longitude: 0 } },
    ],
    [
      { id: 'p-multi', name: 'Multi 2', coordinate: { latitude: 0.1, longitude: 0.1 }, website: 'https://facebook.com/multi' },
    ],
  ]);
  try {
    const statusDoc = status({ checkpoint });
    assert.deepEqual(statusDoc.enrichment, {
      totalUniquePlaces: 4,
      ascertainedOwnWebsite: 0,
      byStatus: {
        own_website: 0,
        social_or_directory: 1,
        broken_or_parked: 1,
        no_website_found: 0,
        unverified: 2,
      },
    });
  } finally {
    cleanup();
  }
});

test('start -> enrich --verify-http -> resume and cancel report identical OperatorStatus.enrichment as status and export', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'enrich-lifecycle-'));
  const checkpoint = join(dir, 'state.db');
  const fixturePath = join(dir, 'fixture.json');
  try {
    const fixtureData = {
      version: 1,
      discoveries: {
        'work:0,0': { id: 'obs-0', observationId: 'obs-0' },
        'work:0,1': { id: 'obs-1', observationId: 'obs-1' },
      },
      observations: {
        'obs-0': {
          result: {
            status: 'success',
            candidates: [
              { id: 'place-own', coordinate: { latitude: 0, longitude: 0 } },
              { id: 'place-social', coordinate: { latitude: 0, longitude: 0 } },
            ],
          },
          elapsed: 10,
        },
        'obs-1': {
          result: { status: 'empty' },
          elapsed: 10,
        },
      },
    };
    writeFileSync(fixturePath, JSON.stringify(fixtureData));

    // 1. start with submissions=1 (leaves cell 0,1 queued for resume)
    const startResult = await start({
      checkpoint,
      fixture: fixturePath,
      geometry: GEOMETRY,
      limits: { cells: 5, submissions: 1, activeTime: 10_000 },
      onPreflight() {},
    });
    assert.deepEqual(startResult.status.enrichment, {
      totalUniquePlaces: 2,
      ascertainedOwnWebsite: 0,
      byStatus: {
        own_website: 0,
        social_or_directory: 0,
        broken_or_parked: 0,
        no_website_found: 0,
        unverified: 2,
      },
    });

    // Add websites to persisted candidates so enrich --verify-http can verify them
    const fixtureIdentity = createHash('sha256').update(readFileSync(fixturePath)).digest('hex');
    const durable = DurableState.openBound(checkpoint, fixtureIdentity);
    try {
      const current = durable.readTraversal();
      durable.writeTraversal({
        ...current,
        candidates: current.candidates.map((c) =>
          c.id === 'place-own'
            ? { ...c, website: 'https://own.example' }
            : { ...c, website: 'https://instagram.com/place' },
        ),
      });
    } finally {
      durable.close();
    }

    // 2. enrich --verify-http via CLI
    const verifier = async (url) => {
      if (url === 'https://own.example') {
        return {
          websiteStatus: 'own_website',
          websiteEvidenceSource: 'http_verify',
          verifiedWebsite: 'https://own.example/',
          httpStatus: 200,
          httpReason: 'ok',
          pageTitle: 'Own Place',
        };
      }
      return {
        websiteStatus: 'social_or_directory',
        websiteEvidenceSource: 'http_verify',
        verifiedWebsite: null,
        httpStatus: null,
        httpReason: 'social_or_directory',
        pageTitle: null,
      };
    };

    const captured = createIo();
    const enrichCode = await runCli(
      ['enrich', '--checkpoint', checkpoint, '--verify-http'],
      createBaseLibrary({
        enrichCheckpoint: (opts) =>
          enrichCheckpoint({ ...opts, verifier, now: () => Date.parse('2026-12-19T12:00:00.000Z') }),
      }),
      captured.io,
    );
    assert.equal(enrichCode, 0, captured.stderr);
    const enrichOutput = JSON.parse(captured.stdout);

    const expectedEnrichment = {
      totalUniquePlaces: 2,
      ascertainedOwnWebsite: 1,
      byStatus: {
        own_website: 1,
        social_or_directory: 1,
        broken_or_parked: 0,
        no_website_found: 0,
        unverified: 0,
      },
    };

    assert.deepEqual(enrichOutput.status.enrichment, expectedEnrichment);

    // 3. status and export (json, jsonl, csv) all match
    const statusAfterEnrich = status({ checkpoint });
    assert.deepEqual(statusAfterEnrich.enrichment, expectedEnrichment);
    assert.deepEqual(exportResults({ checkpoint }).status.enrichment, expectedEnrichment);
    assert.deepEqual(exportResults({ checkpoint, format: 'jsonl' }).summary.status.enrichment, expectedEnrichment);
    assert.deepEqual(exportResults({ checkpoint, format: 'csv' }).summary.status.enrichment, expectedEnrichment);

    // 4. resume returns persisted enrichment counts (not stale baseline)
    const resumeResult = await resume({
      checkpoint,
      fixture: fixturePath,
      limits: { submissions: 2 },
    });
    assert.deepEqual(resumeResult.status.enrichment, expectedEnrichment);

    // 5. cancel returns persisted enrichment counts (not stale baseline)
    const cancelResult = cancel({ checkpoint });
    assert.deepEqual(cancelResult.status.enrichment, expectedEnrichment);
    assert.deepEqual(cancelResult.status, status({ checkpoint }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function withEnv(vars, fn) {
  const previous = new Map();
  for (const [key, value] of Object.entries(vars)) {
    previous.set(key, Object.hasOwn(process.env, key) ? process.env[key] : undefined);
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const [key, value] of previous.entries()) {
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      }
    });
}

test('CLI enrich rejects --preview with --confirm before env read, SQLite open, prompt, or network', async () => {
  const { checkpoint, cleanup } = createCheckpointFixture([[
    { id: 'p-1', name: 'One', coordinate: { latitude: 0, longitude: 0 } },
  ]]);
  try {
    let previewCalled = false;
    let promptCalled = false;
    let clientCalled = false;
    let enrichCalled = false;
    const captured = createIo();
    const code = await runCli(
      ['enrich', '--checkpoint', checkpoint, '--web-search', '--preview', '--confirm'],
      createBaseLibrary({
        previewEnrich: () => { previewCalled = true; throw new Error('should not preview'); },
        terminalPrompt: async () => { promptCalled = true; return true; },
        createSerpClient: () => { clientCalled = true; throw new Error('should not create client'); },
        enrichCheckpoint: async () => { enrichCalled = true; throw new Error('should not enrich'); },
      }),
      captured.io,
    );
    assert.equal(code, 1);
    assert.equal(captured.stdout, '');
    assert.match(captured.stderr, /--preview and --confirm are mutually exclusive/i);
    assert.equal(previewCalled, false);
    assert.equal(promptCalled, false);
    assert.equal(clientCalled, false);
    assert.equal(enrichCalled, false);
  } finally {
    cleanup();
  }
});

test('CLI enrich rejects --serp-zone without --web-search before env read, SQLite open, prompt, or network', async () => {
  const { checkpoint, cleanup } = createCheckpointFixture([[
    { id: 'p-1', name: 'One', coordinate: { latitude: 0, longitude: 0 }, website: 'https://one.example' },
  ]]);
  try {
    let previewCalled = false;
    let enrichCalled = false;
    const captured = createIo();
    const code = await runCli(
      ['enrich', '--checkpoint', checkpoint, '--verify-http', '--serp-zone', 'serp1'],
      createBaseLibrary({
        previewEnrich: () => { previewCalled = true; throw new Error('should not preview'); },
        enrichCheckpoint: async () => { enrichCalled = true; throw new Error('should not enrich'); },
      }),
      captured.io,
    );
    assert.equal(code, 1);
    assert.equal(captured.stdout, '');
    assert.match(captured.stderr, /--serp-zone requires --web-search/i);
    assert.equal(previewCalled, false);
    assert.equal(enrichCalled, false);
  } finally {
    cleanup();
  }
});

test('CLI enrich --web-search --preview prints $1.50/CPM preview JSON with zero env vars and leaves SQLite untouched', () => {
  const { checkpoint, cleanup } = createCheckpointFixture([[
    { id: 'p-none', name: 'Bakery', address: '1 High St', coordinate: { latitude: 0, longitude: 0 } },
    { id: 'p-social', name: 'Cafe', address: '2 High St', coordinate: { latitude: 0, longitude: 0 }, website: 'https://instagram.com/cafe' },
    { id: 'p-outside', name: 'Outside', coordinate: { latitude: 5, longitude: 5 } },
  ]]);
  try {
    const beforeBytes = readFileSync(checkpoint);
    const beforeMtimeMs = statSync(checkpoint).mtimeMs;
    const proc = spawnSync(
      process.execPath,
      [
        CLI_PATH,
        'enrich',
        '--checkpoint', checkpoint,
        '--web-search',
        '--serp-zone', 'serp_preview_zone',
        '--preview',
        '--inside-only',
        '--max-places', '2',
        '--active-ms', '5000',
      ],
      { encoding: 'utf8', env: { PATH: process.env.PATH ?? '' } },
    );
    assert.equal(proc.status, 0, proc.stderr);
    assert.equal(proc.stderr, '');
    const actual = JSON.parse(proc.stdout);
    const expected = previewEnrich({
      checkpoint,
      webSearch: true,
      serpZone: 'serp_preview_zone',
      insideOnly: true,
      maxPlaces: 2,
      activeMs: 5000,
    });
    assert.deepEqual(actual, expected);
    assert.equal(actual.authorization, 'not-authorized');
    assert.equal(actual.estimate.ratePerThousandRequests, 1.5);
    assert.deepEqual(readFileSync(checkpoint), beforeBytes);
    assert.equal(statSync(checkpoint).mtimeMs, beforeMtimeMs);
    assert.equal(readOnlyCheckpointSnapshot(checkpoint).ownerPid, null);
  } finally {
    cleanup();
  }
});

test('CLI enrich --web-search in non-TTY without --confirm fails closed before env read, network, or SQLite writes', () => {
  const { checkpoint, cleanup } = createCheckpointFixture([[
    { id: 'p-none', name: 'Bakery', address: '1 High St', coordinate: { latitude: 0, longitude: 0 } },
  ]]);
  try {
    const beforeBytes = readFileSync(checkpoint);
    const proc = spawnSync(
      process.execPath,
      [CLI_PATH, 'enrich', '--checkpoint', checkpoint, '--web-search'],
      { encoding: 'utf8', env: { PATH: process.env.PATH ?? '' } },
    );
    assert.equal(proc.status, 1);
    assert.equal(proc.stdout, '');
    assert.match(proc.stderr, /Confirmation requires fresh affirmative terminal input/i);
    assert.deepEqual(readFileSync(checkpoint), beforeBytes);
    assert.equal(readOnlyCheckpointSnapshot(checkpoint).ownerPid, null);
  } finally {
    cleanup();
  }
});

test('CLI enrich --web-search with injected terminalPrompt receives preview JSON and aborts on false without reading credentials or writing SQLite', async () => {
  const { checkpoint, cleanup } = createCheckpointFixture([[
    { id: 'p-none', name: 'Bakery', address: '1 High St', coordinate: { latitude: 0, longitude: 0 } },
  ]]);
  try {
    const beforeBytes = readFileSync(checkpoint);
    const promptsReceived = [];
    let clientCalled = false;
    let enrichCalled = false;

    await withEnv({ BRIGHT_DATA_API_KEY: undefined, BRIGHT_DATA_SERP_ZONE: undefined }, async () => {
      const captured = createIo();
      const code = await runCli(
        ['enrich', '--checkpoint', checkpoint, '--web-search'],
        createBaseLibrary({
          terminalPrompt: async (previewText) => {
            promptsReceived.push(previewText);
            return false;
          },
          createSerpClient: () => {
            clientCalled = true;
            throw new Error('should not instantiate client');
          },
          enrichCheckpoint: async () => {
            enrichCalled = true;
            throw new Error('should not enrich');
          },
        }),
        captured.io,
      );
      assert.equal(code, 1);
      assert.equal(captured.stdout, '');
      assert.match(captured.stderr, /Confirmation requires fresh affirmative terminal input/i);
    });

    const expectedPreview = previewEnrich({ checkpoint, webSearch: true });
    assert.deepEqual(promptsReceived, [JSON.stringify(expectedPreview, null, 2)]);
    assert.equal(clientCalled, false);
    assert.equal(enrichCalled, false);
    assert.deepEqual(readFileSync(checkpoint), beforeBytes);
  } finally {
    cleanup();
  }
});

test('CLI enrich --web-search with injected terminalPrompt returning true proceeds after confirmation', async () => {
  const { checkpoint, cleanup } = createCheckpointFixture([[
    { id: 'p-none', name: 'Alpha Bakery', address: '10 High St, London', coordinate: { latitude: 0, longitude: 0 } },
  ]]);
  try {
    const promptsReceived = [];
    const clientConfigs = [];
    const fakeSerpClient = {
      search: async () => ({
        general: { original_empty: false },
        organic: [
          {
            title: 'Alpha Bakery Official',
            link: 'https://alphabakery.example/',
            description: 'Visit Alpha Bakery at 10 High St, London',
          },
        ],
      }),
    };
    const verifier = async (url) => ({
      websiteStatus: 'own_website',
      websiteEvidenceSource: 'http_verify',
      verifiedWebsite: url,
      httpStatus: 200,
      httpReason: 'ok',
      pageTitle: 'Alpha Bakery',
    });

    await withEnv({ BRIGHT_DATA_API_KEY: 'test-api-key', BRIGHT_DATA_SERP_ZONE: 'env_serp_zone' }, async () => {
      const captured = createIo();
      const code = await runCli(
        ['enrich', '--checkpoint', checkpoint, '--web-search'],
        createBaseLibrary({
          terminalPrompt: async (previewText) => {
            promptsReceived.push(previewText);
            return true;
          },
          createSerpClient: (opts) => {
            clientConfigs.push(opts);
            return fakeSerpClient;
          },
          enrichCheckpoint: (opts) =>
            enrichCheckpoint({ ...opts, verifier, now: () => Date.parse('2026-12-19T12:00:00.000Z') }),
        }),
        captured.io,
      );
      assert.equal(code, 0, captured.stderr);
      assert.equal(captured.stderr, '');
      const output = JSON.parse(captured.stdout);
      assert.equal(output.version, 1);
      assert.equal(output.command, 'enrich');
      assert.equal(output.summary.processed, 1);
      assert.equal(output.summary.countsByStatus.own_website, 1);
      assert.deepEqual(output.status, status({ checkpoint }));
    });

    assert.equal(promptsReceived.length, 1);
    assert.deepEqual(clientConfigs, [{ apiKey: 'test-api-key', zone: 'env_serp_zone' }]);
  } finally {
    cleanup();
  }
});

test('CLI enrich --web-search --confirm fails closed on missing/blank API key or missing/blank/invalid zone with zero SQLite writes', async () => {
  const { checkpoint, cleanup } = createCheckpointFixture([[
    { id: 'p-none', name: 'Bakery', address: '1 High St', coordinate: { latitude: 0, longitude: 0 } },
  ]]);
  try {
    const beforeBytes = readFileSync(checkpoint);
    const cases = [
      {
        name: 'missing BRIGHT_DATA_API_KEY',
        args: ['enrich', '--checkpoint', checkpoint, '--web-search', '--confirm'],
        env: { BRIGHT_DATA_API_KEY: undefined, BRIGHT_DATA_SERP_ZONE: 'serp1' },
        pattern: /BRIGHT_DATA_API_KEY/i,
      },
      {
        name: 'blank BRIGHT_DATA_API_KEY',
        args: ['enrich', '--checkpoint', checkpoint, '--web-search', '--confirm'],
        env: { BRIGHT_DATA_API_KEY: '   ', BRIGHT_DATA_SERP_ZONE: 'serp1' },
        pattern: /BRIGHT_DATA_API_KEY/i,
      },
      {
        name: 'missing zone (no --serp-zone and no BRIGHT_DATA_SERP_ZONE)',
        args: ['enrich', '--checkpoint', checkpoint, '--web-search', '--confirm'],
        env: { BRIGHT_DATA_API_KEY: 'key-1', BRIGHT_DATA_SERP_ZONE: undefined },
        pattern: /SERP zone/i,
      },
      {
        name: 'blank BRIGHT_DATA_SERP_ZONE',
        args: ['enrich', '--checkpoint', checkpoint, '--web-search', '--confirm'],
        env: { BRIGHT_DATA_API_KEY: 'key-1', BRIGHT_DATA_SERP_ZONE: '   ' },
        pattern: /SERP zone/i,
      },
      {
        name: 'invalid BRIGHT_DATA_SERP_ZONE with whitespace even when createSerpClient is mocked',
        args: ['enrich', '--checkpoint', checkpoint, '--web-search', '--confirm'],
        env: { BRIGHT_DATA_API_KEY: 'key-1', BRIGHT_DATA_SERP_ZONE: 'bad zone' },
        pattern: /Invalid Bright Data SERP zone/i,
      },
    ];

    for (const item of cases) {
      let clientCalled = false;
      let enrichCalled = false;
      await withEnv(item.env, async () => {
        const captured = createIo();
        const code = await runCli(
          item.args,
          createBaseLibrary({
            createSerpClient: () => {
              clientCalled = true;
              return { search: async () => ({}) };
            },
            enrichCheckpoint: async () => {
              enrichCalled = true;
              throw new Error('should not enrich');
            },
          }),
          captured.io,
        );
        assert.equal(code, 1, `${item.name}: expected exit 1`);
        assert.equal(captured.stdout, '', `${item.name}: expected empty stdout`);
        assert.match(captured.stderr, item.pattern, `${item.name}: stderr mismatch`);
      });
      assert.equal(clientCalled, false, `${item.name}: createSerpClient should not be called`);
      assert.equal(enrichCalled, false, `${item.name}: enrichCheckpoint should not be called`);
      assert.deepEqual(readFileSync(checkpoint), beforeBytes, `${item.name}: checkpoint should be unchanged`);
    }
  } finally {
    cleanup();
  }
});

test('CLI enrich --web-search --confirm resolves --serp-zone overriding BRIGHT_DATA_SERP_ZONE and passes { apiKey, zone } to createSerpClient', async () => {
  const { checkpoint, cleanup } = createCheckpointFixture([[
    { id: 'p-none', name: 'Alpha Bakery', address: '10 High St', coordinate: { latitude: 0, longitude: 0 } },
  ]]);
  try {
    const clientConfigs = [];
    const fakeSerpClient = {
      search: async () => ({
        general: { original_empty: false },
        organic: [],
      }),
    };

    await withEnv({ BRIGHT_DATA_API_KEY: 'test-key-override', BRIGHT_DATA_SERP_ZONE: 'env_zone' }, async () => {
      const captured = createIo();
      const code = await runCli(
        ['enrich', '--checkpoint', checkpoint, '--web-search', '--serp-zone', 'cli_zone', '--confirm'],
        createBaseLibrary({
          createSerpClient: (opts) => {
            clientConfigs.push(opts);
            return fakeSerpClient;
          },
          enrichCheckpoint: (opts) =>
            enrichCheckpoint({ ...opts, now: () => Date.parse('2026-12-19T12:00:00.000Z') }),
        }),
        captured.io,
      );
      assert.equal(code, 0, captured.stderr);
      assert.equal(captured.stderr, '');
      const output = JSON.parse(captured.stdout);
      assert.equal(output.version, 1);
      assert.equal(output.command, 'enrich');
      assert.equal(output.summary.processed, 1);
      assert.equal(output.summary.countsByStatus.no_website_found, 1);
    });

    assert.deepEqual(clientConfigs, [{ apiKey: 'test-key-override', zone: 'cli_zone' }]);
  } finally {
    cleanup();
  }
});

test('CLI enrich --verify-http --web-search --confirm runs combined two-stage flow and exits 0 with empty stderr', async () => {
  const { checkpoint, cleanup } = createCheckpointFixture([[
    { id: 'p-own', name: 'Own Cafe', coordinate: { latitude: 0, longitude: 0 }, website: 'https://owncafe.example' },
    { id: 'p-none', name: 'Hidden Bakery', address: '22 Baker St, London', coordinate: { latitude: 0, longitude: 0 } },
  ]]);
  try {
    const verifier = async (url) => ({
      websiteStatus: 'own_website',
      websiteEvidenceSource: 'http_verify',
      verifiedWebsite: url.endsWith('/') ? url : `${url}/`,
      httpStatus: 200,
      httpReason: 'ok',
      pageTitle: 'Verified Site',
    });
    const fakeSerpClient = {
      search: async () => ({
        general: { original_empty: false },
        organic: [
          {
            title: 'Hidden Bakery',
            link: 'https://hiddenbakery.example/',
            description: 'Hidden Bakery at 22 Baker St, London',
          },
        ],
      }),
    };

    await withEnv({ BRIGHT_DATA_API_KEY: 'combined-key', BRIGHT_DATA_SERP_ZONE: 'combined_zone' }, async () => {
      const captured = createIo();
      const code = await runCli(
        ['enrich', '--checkpoint', checkpoint, '--verify-http', '--web-search', '--confirm'],
        createBaseLibrary({
          createSerpClient: () => fakeSerpClient,
          enrichCheckpoint: (opts) =>
            enrichCheckpoint({ ...opts, verifier, now: () => Date.parse('2026-12-19T12:00:00.000Z') }),
        }),
        captured.io,
      );
      assert.equal(code, 0, captured.stderr);
      assert.equal(captured.stderr, '');
      const output = JSON.parse(captured.stdout);
      assert.equal(output.version, 1);
      assert.equal(output.command, 'enrich');
      assert.equal(output.summary.stoppedByLimit, 'none');
      assert.equal(output.summary.processed, 2);
      assert.equal(output.summary.serpRequests, 1);
      assert.equal(output.summary.countsByStatus.own_website, 2);
      assert.deepEqual(output.status, status({ checkpoint }));
    });
  } finally {
    cleanup();
  }
});

test('CLI enrich --web-search --confirm emits durable partial JSON to stdout, secret-free diagnostic to stderr, and exits 1 on provider_error', async () => {
  const { checkpoint, cleanup } = createCheckpointFixture([[
    { id: 'p-1', name: 'First Bakery', address: '1 High St', coordinate: { latitude: 0, longitude: 0 } },
    { id: 'p-2', name: 'Second Bakery', address: '2 High St', coordinate: { latitude: 0, longitude: 0 } },
  ]]);
  try {
    const secretKey = 'super-secret-api-key-987654';
    let calls = 0;
    const fakeSerpClient = {
      search: async () => {
        calls += 1;
        if (calls === 1) {
          return { general: { original_empty: false }, organic: [] };
        }
        throw new SerpProviderError(
          'serp_rate_limited',
          'Bright Data SERP request rate limited (HTTP 429)',
          429,
        );
      },
    };

    await withEnv({ BRIGHT_DATA_API_KEY: secretKey, BRIGHT_DATA_SERP_ZONE: 'serp_zone' }, async () => {
      const captured = createIo();
      const code = await runCli(
        ['enrich', '--checkpoint', checkpoint, '--web-search', '--confirm'],
        createBaseLibrary({
          createSerpClient: () => fakeSerpClient,
          enrichCheckpoint: (opts) =>
            enrichCheckpoint({ ...opts, now: () => Date.parse('2026-12-19T12:00:00.000Z') }),
        }),
        captured.io,
      );
      assert.equal(code, 1);
      assert.notEqual(captured.stderr.trim(), '');
      assert.match(captured.stderr, /serp_rate_limited/i);
      assert.equal(captured.stderr.includes(secretKey), false);
      assert.equal(captured.stdout.includes(secretKey), false);

      const output = JSON.parse(captured.stdout);
      assert.equal(output.version, 1);
      assert.equal(output.command, 'enrich');
      assert.equal(output.summary.stoppedByLimit, 'provider_error');
      assert.equal(output.summary.processed, 1);
      assert.deepEqual(output.summary.providerError, {
        code: 'serp_rate_limited',
        httpStatus: 429,
        message: 'Bright Data SERP request rate limited (HTTP 429)',
      });
      assert.deepEqual(output.status, status({ checkpoint }));
    });
  } finally {
    cleanup();
  }
});

test('.env.example includes optional BRIGHT_DATA_SERP_ZONE placeholder for enrich --web-search', () => {
  const envExample = readFileSync(new URL('../.env.example', import.meta.url), 'utf8');
  assert.match(envExample, /# Optional: Bright Data SERP zone for opt-in enrich --web-search/);
  assert.match(envExample, /^BRIGHT_DATA_SERP_ZONE=$/m);
});
