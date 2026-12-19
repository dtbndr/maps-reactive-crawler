import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
  start,
  status,
  validateGeometry,
} from '../dist/index.js';
import { DurableState } from '../dist/durable-state.js';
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

test('CLI enrich fails closed on missing --checkpoint, missing stage flag, W2 flags, and invalid/duplicate options', async () => {
  const { checkpoint, cleanup } = createCheckpointFixture([[
    { id: 'p-1', name: 'One', coordinate: { latitude: 0, longitude: 0 }, website: 'https://one.example' },
  ]]);
  try {
    const cases = [
      { name: 'missing --checkpoint', args: ['enrich', '--verify-http'], pattern: /Missing required option --checkpoint/i },
      { name: 'missing stage flag', args: ['enrich', '--checkpoint', checkpoint], pattern: /--verify-http/i },
      { name: 'unimplemented --web-search', args: ['enrich', '--checkpoint', checkpoint, '--verify-http', '--web-search'], pattern: /--web-search/i },
      { name: 'unimplemented --serp-zone', args: ['enrich', '--checkpoint', checkpoint, '--verify-http', '--serp-zone', 'serp1'], pattern: /--serp-zone/i },
      { name: 'unsupported --confirm', args: ['enrich', '--checkpoint', checkpoint, '--verify-http', '--confirm'], pattern: /--confirm/i },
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
