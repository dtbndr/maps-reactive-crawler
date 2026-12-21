import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  admitNextCell,
  applyDiscoveryResult,
  cancel,
  createTraversal,
  dispatchSubmission,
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
import { projectOperatorStatus } from '../dist/operator.js';
import { runCli } from '../dist/cli.js';

const CLI_PATH = new URL('../dist/cli.js', import.meta.url).pathname;
const FIXTURE_IDENTITY = 'b'.repeat(64);
const GEOMETRY = validateGeometry({
  seed: { latitude: 0, longitude: 0 },
  spacing: 100,
  area: { type: 'bbox', south: -1, north: 1, west: -1, east: 1 },
});

const CLEAN_TEXT_SENTINEL = 'UNIQUE_CLEAN_TEXT_SENTINEL_DO_NOT_EXPORT_98765';

const EXPECTED_NON_DEDUPED_CSV_HEADER =
  'candidateId,name,latitude,longitude,classification,address,url,category,rating,reviewsCount,phoneNumber,website,permanentlyClosed,temporarilyClosed,isClaimed,allCategories,cid,reservationLink,description,servicesProvided,websiteStatus,websiteEvidenceSource,verifiedWebsite,httpStatus,httpReason,websiteCheckedAt,harvestStatus,harvestedPagesCount,harvestedEmails,harvestedPhones,harvestedSocials,harvestedTechSignals,harvestedAt,sourceCell,workId,attemptId,observationId,occurrence,verifiedCanonicalKey';

const EXPECTED_DEDUPED_CSV_HEADER =
  'grouping,verifiedIdentity,providerPlaceId,name,latitude,longitude,classification,address,url,category,rating,reviewsCount,phoneNumber,website,permanentlyClosed,temporarilyClosed,isClaimed,allCategories,cid,reservationLink,description,servicesProvided,websiteStatus,websiteEvidenceSource,verifiedWebsite,httpStatus,httpReason,websiteCheckedAt,harvestStatus,harvestedPagesCount,harvestedEmails,harvestedPhones,harvestedSocials,harvestedTechSignals,harvestedAt,observationCount,sourceCells,observationIds';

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

function parseCsvRows(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else if (ch !== '\r') {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

function createCheckpointFixture(cellBatches, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'harvest-cli-export-'));
  const checkpoint = join(dir, 'state.db');

  let state = createTraversal(GEOMETRY, {
    cells: options.cells ?? Math.max(5, cellBatches.length + 2),
    submissions: options.submissions ?? Math.max(1, cellBatches.length),
    activeTime: options.activeTime ?? 10_000,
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

  DurableState.createBound(checkpoint, options.identity ?? FIXTURE_IDENTITY, state);
  return {
    dir,
    checkpoint,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function seedEnrichment(checkpoint, records) {
  const handle = DurableState.openForEnrichment(checkpoint);
  try {
    for (const record of records) {
      handle.upsertPlaceEnrichment(record);
    }
    handle.releaseOwner();
  } finally {
    handle.close();
  }
}

function seedHarvest(checkpoint, entries) {
  const handle = DurableState.openForEnrichment(checkpoint);
  try {
    for (const { record, pages } of entries) {
      handle.upsertPlaceHarvest(record, pages);
    }
    handle.releaseOwner();
  } finally {
    handle.close();
  }
}

function makeRichHtml(origin, extraLinks = '') {
  return `<!doctype html>
<html>
<head>
  <title>Acme Bakery</title>
  <meta name="description" content="Fresh bread daily">
  <script type="application/ld+json">
  {"@context":"https://schema.org","@type":"Bakery","name":"Acme Bakery","telephone":"+1 555-234-5678","email":"hello@acmebakery.example","sameAs":["https://instagram.com/acmebakery"]}
  </script>
  <script src="https://www.googletagmanager.com/gtag/js?id=G-TEST123"></script>
</head>
<body>
  <h1>Acme Bakery</h1>
  <p>${CLEAN_TEXT_SENTINEL} Welcome to Acme Bakery. Email us at info@acmebakery.example or call (555) 234-5678.</p>
  <a href="${origin}/contact">Contact Us</a>
  <a href="${origin}/about">About Us</a>
  ${extraLinks}
</body>
</html>`;
}

function makeSubpageHtml(title, email) {
  return `<!doctype html>
<html>
<head><title>${title}</title></head>
<body>
  <p>${CLEAN_TEXT_SENTINEL} Reach us at ${email} and follow https://facebook.com/acmebakery</p>
</body>
</html>`;
}

function createFakeFetcher(routes) {
  const calls = [];
  const fetcher = async (url) => {
    calls.push(url);
    const handler = routes[url];
    if (!handler) {
      return {
        ok: false,
        finalUrl: url,
        httpStatus: 404,
        contentType: 'text/html',
        body: '',
        errorReason: 'http_404',
      };
    }
    return typeof handler === 'function' ? handler(url) : handler;
  };
  return { fetcher, calls };
}

function seedMixedCheckpoint() {
  const fixture = createCheckpointFixture([[
    {
      id: 'p-ok',
      name: 'Acme Bakery',
      coordinate: { latitude: 0, longitude: 0 },
      website: 'https://acmebakery.example/',
    },
    {
      id: 'p-empty-signals',
      name: 'Minimal Cafe',
      coordinate: { latitude: 0, longitude: 0 },
      website: 'https://minimalcafe.example/',
    },
    {
      id: 'p-blocked',
      name: 'Blocked Bistro',
      coordinate: { latitude: 0, longitude: 0 },
      website: 'https://blockedbistro.example/',
    },
    {
      id: 'p-unharvested-own',
      name: 'Unharvested Diner',
      coordinate: { latitude: 0, longitude: 0 },
      website: 'https://unharvested.example/',
    },
    {
      id: 'p-social',
      name: 'Social Shop',
      coordinate: { latitude: 0, longitude: 0 },
      website: 'https://instagram.com/socialshop',
    },
    {
      id: 'p-outside',
      name: 'Outside Place',
      coordinate: { latitude: 5, longitude: 5 },
      website: 'https://outside.example/',
    },
  ]]);

  const checkedAt = '2026-12-20T00:00:00.000Z';
  seedEnrichment(fixture.checkpoint, [
    {
      providerPlaceId: 'p-ok',
      websiteStatus: 'own_website',
      websiteEvidenceSource: 'http_verify',
      candidateUrl: 'https://acmebakery.example/',
      verifiedWebsite: 'https://acmebakery.example/',
      httpStatus: 200,
      httpReason: null,
      pageTitle: 'Acme Bakery',
      note: null,
      checkedAt,
    },
    {
      providerPlaceId: 'p-empty-signals',
      websiteStatus: 'own_website',
      websiteEvidenceSource: 'http_verify',
      candidateUrl: 'https://minimalcafe.example/',
      verifiedWebsite: 'https://minimalcafe.example/',
      httpStatus: 200,
      httpReason: null,
      pageTitle: 'Minimal Cafe',
      note: null,
      checkedAt,
    },
    {
      providerPlaceId: 'p-blocked',
      websiteStatus: 'own_website',
      websiteEvidenceSource: 'http_verify',
      candidateUrl: 'https://blockedbistro.example/',
      verifiedWebsite: 'https://blockedbistro.example/',
      httpStatus: 200,
      httpReason: null,
      pageTitle: 'Blocked Bistro',
      note: null,
      checkedAt,
    },
    {
      providerPlaceId: 'p-unharvested-own',
      websiteStatus: 'own_website',
      websiteEvidenceSource: 'http_verify',
      candidateUrl: 'https://unharvested.example/',
      verifiedWebsite: 'https://unharvested.example/',
      httpStatus: 200,
      httpReason: null,
      pageTitle: 'Unharvested Diner',
      note: null,
      checkedAt,
    },
    {
      providerPlaceId: 'p-social',
      websiteStatus: 'social_or_directory',
      websiteEvidenceSource: 'http_verify',
      candidateUrl: 'https://instagram.com/socialshop',
      verifiedWebsite: null,
      httpStatus: null,
      httpReason: 'social_or_directory',
      pageTitle: null,
      note: null,
      checkedAt,
    },
    {
      providerPlaceId: 'p-outside',
      websiteStatus: 'own_website',
      websiteEvidenceSource: 'http_verify',
      candidateUrl: 'https://outside.example/',
      verifiedWebsite: 'https://outside.example/',
      httpStatus: 200,
      httpReason: null,
      pageTitle: 'Outside Place',
      note: null,
      checkedAt,
    },
  ]);

  const harvestedAt = '2026-12-21T01:02:03.000Z';
  seedHarvest(fixture.checkpoint, [
    {
      record: {
        providerPlaceId: 'p-ok',
        verifiedWebsite: 'https://acmebakery.example/',
        harvestStatus: 'ok',
        pagesAttempted: 3,
        pagesOk: 2,
        emails: ['hello@acmebakery.example', 'info@acmebakery.example'],
        phones: ['+15552345678'],
        socials: ['https://facebook.com/acmebakery', 'https://instagram.com/acmebakery'],
        techSignals: ['ga4', 'shopify'],
        jsonLd: [
          {
            types: ['Bakery'],
            name: 'Acme Bakery',
            email: 'hello@acmebakery.example',
            telephone: '+1 555-234-5678',
            address: null,
            sameAs: ['https://instagram.com/acmebakery'],
          },
        ],
        errorReason: null,
        harvestedAt,
      },
      pages: [
        {
          providerPlaceId: 'p-ok',
          normalizedUrl: 'https://acmebakery.example/',
          finalUrl: 'https://acmebakery.example/',
          isHomepage: true,
          bucket: 'homepage',
          httpStatus: 200,
          pageStatus: 'ok',
          errorReason: null,
          title: 'Acme Bakery',
          metaDescription: 'Fresh bread daily',
          cleanText: `${CLEAN_TEXT_SENTINEL} homepage body`,
          fetchedAt: harvestedAt,
        },
      ],
    },
    {
      record: {
        providerPlaceId: 'p-empty-signals',
        verifiedWebsite: 'https://minimalcafe.example/',
        harvestStatus: 'ok',
        pagesAttempted: 1,
        pagesOk: 1,
        emails: [],
        phones: [],
        socials: [],
        techSignals: [],
        jsonLd: [],
        errorReason: null,
        harvestedAt,
      },
      pages: [
        {
          providerPlaceId: 'p-empty-signals',
          normalizedUrl: 'https://minimalcafe.example/',
          finalUrl: 'https://minimalcafe.example/',
          isHomepage: true,
          bucket: 'homepage',
          httpStatus: 200,
          pageStatus: 'ok',
          errorReason: null,
          title: 'Minimal Cafe',
          metaDescription: null,
          cleanText: `${CLEAN_TEXT_SENTINEL} minimal body`,
          fetchedAt: harvestedAt,
        },
      ],
    },
    {
      record: {
        providerPlaceId: 'p-blocked',
        verifiedWebsite: 'https://blockedbistro.example/',
        harvestStatus: 'blocked',
        pagesAttempted: 1,
        pagesOk: 0,
        emails: [],
        phones: [],
        socials: [],
        techSignals: [],
        jsonLd: [],
        errorReason: 'http_403_cloudflare',
        harvestedAt,
      },
      pages: [
        {
          providerPlaceId: 'p-blocked',
          normalizedUrl: 'https://blockedbistro.example/',
          finalUrl: 'https://blockedbistro.example/',
          isHomepage: true,
          bucket: 'homepage',
          httpStatus: 403,
          pageStatus: 'blocked',
          errorReason: 'http_403_cloudflare',
          title: null,
          metaDescription: null,
          cleanText: '',
          fetchedAt: harvestedAt,
        },
      ],
    },
  ]);

  return fixture;
}

// ---------------------------------------------------------------------------
// 1. CLI harvest happy path, option forwarding, idempotency, --force, limits
// ---------------------------------------------------------------------------

test('CLI harvest returns { version: 1, command: "harvest", summary, status } envelope and forwards flags', async () => {
  const { checkpoint, cleanup } = createCheckpointFixture([[
    { id: 'p-1', name: 'One', coordinate: { latitude: 0, longitude: 0 }, website: 'https://one.example/' },
  ]]);
  try {
    let capturedOptions;
    const ioHarness = createIo();
    const code = await runCli(
      [
        'harvest',
        '--checkpoint', checkpoint,
        '--inside-only',
        '--max-places', '3',
        '--active-ms', '5000',
        '--max-pages-per-site', '4',
        '--force',
      ],
      createBaseLibrary({
        harvestCheckpoint: async (opts) => {
          capturedOptions = opts;
          return {
            summary: {
              processed: 1,
              skippedAlreadyHarvested: 0,
              skippedNotOwnWebsite: 0,
              pagesAttempted: 2,
              pagesOk: 2,
              stoppedByLimit: 'none',
              countsByStatus: { ok: 1, blocked: 0, js_shell: 0, fetch_error: 0 },
            },
            records: [],
            status: status({ checkpoint }),
          };
        },
      }),
      ioHarness.io,
    );

    assert.equal(code, 0, `expected exit 0, stderr=${ioHarness.stderr}`);
    assert.equal(ioHarness.stderr, '');
    assert.deepEqual(capturedOptions, {
      checkpoint,
      insideOnly: true,
      maxPlaces: 3,
      activeMs: 5000,
      maxPagesPerSite: 4,
      force: true,
    });
    const parsed = JSON.parse(ioHarness.stdout);
    assert.equal(parsed.version, 1);
    assert.equal(parsed.command, 'harvest');
    assert.equal(parsed.summary.processed, 1);
    assert.equal(parsed.summary.pagesOk, 2);
    assert.ok(parsed.status && typeof parsed.status === 'object');
    assert.ok(parsed.status.harvest && typeof parsed.status.harvest === 'object');
  } finally {
    cleanup();
  }
});

test('CLI harvest end-to-end: harvests, is idempotent on re-run, re-harvests with --force, respects --max-places and --max-pages-per-site', async () => {
  const { checkpoint, cleanup } = createCheckpointFixture([[
    { id: 'p-1', name: 'Acme', coordinate: { latitude: 0, longitude: 0 }, website: 'https://acme.example/' },
    { id: 'p-2', name: 'Beta', coordinate: { latitude: 0, longitude: 0 }, website: 'https://beta.example/' },
  ]]);
  try {
    const checkedAt = '2026-12-20T00:00:00.000Z';
    seedEnrichment(checkpoint, [
      {
        providerPlaceId: 'p-1',
        websiteStatus: 'own_website',
        websiteEvidenceSource: 'http_verify',
        candidateUrl: 'https://acme.example/',
        verifiedWebsite: 'https://acme.example/',
        httpStatus: 200,
        httpReason: null,
        pageTitle: 'Acme',
        note: null,
        checkedAt,
      },
      {
        providerPlaceId: 'p-2',
        websiteStatus: 'own_website',
        websiteEvidenceSource: 'http_verify',
        candidateUrl: 'https://beta.example/',
        verifiedWebsite: 'https://beta.example/',
        httpStatus: 200,
        httpReason: null,
        pageTitle: 'Beta',
        note: null,
        checkedAt,
      },
    ]);

    const { fetcher } = createFakeFetcher({
      'https://acme.example/': {
        ok: true,
        finalUrl: 'https://acme.example/',
        httpStatus: 200,
        contentType: 'text/html; charset=utf-8',
        body: makeRichHtml('https://acme.example'),
      },
      'https://acme.example/contact': {
        ok: true,
        finalUrl: 'https://acme.example/contact',
        httpStatus: 200,
        contentType: 'text/html; charset=utf-8',
        body: makeSubpageHtml('Contact', 'contact@acme.example'),
      },
      'https://acme.example/about': {
        ok: true,
        finalUrl: 'https://acme.example/about',
        httpStatus: 200,
        contentType: 'text/html; charset=utf-8',
        body: makeSubpageHtml('About', 'about@acme.example'),
      },
      'https://beta.example/': {
        ok: true,
        finalUrl: 'https://beta.example/',
        httpStatus: 200,
        contentType: 'text/html; charset=utf-8',
        body: makeRichHtml('https://beta.example'),
      },
      'https://beta.example/contact': {
        ok: true,
        finalUrl: 'https://beta.example/contact',
        httpStatus: 200,
        contentType: 'text/html; charset=utf-8',
        body: makeSubpageHtml('Contact', 'contact@beta.example'),
      },
    });

    const lib = createBaseLibrary({
      harvestCheckpoint: (opts) => harvestCheckpoint({ ...opts, fetcher, delayMs: 0 }),
    });

    // Run 1: --max-places 1 --max-pages-per-site 1
    const run1 = createIo();
    assert.equal(
      await runCli(['harvest', '--checkpoint', checkpoint, '--max-places', '1', '--max-pages-per-site', '1'], lib, run1.io),
      0,
      run1.stderr,
    );
    const out1 = JSON.parse(run1.stdout);
    assert.equal(out1.summary.processed, 1);
    assert.equal(out1.summary.pagesAttempted, 1);
    assert.equal(out1.summary.stoppedByLimit, 'max_places');
    assert.deepEqual(out1.status.harvest, {
      eligibleOwnWebsite: 2,
      harvested: 1,
      byStatus: { ok: 1, blocked: 0, js_shell: 0, fetch_error: 0 },
    });

    // Run 2: remaining place without limit
    const run2 = createIo();
    assert.equal(await runCli(['harvest', '--checkpoint', checkpoint], lib, run2.io), 0, run2.stderr);
    const out2 = JSON.parse(run2.stdout);
    assert.equal(out2.summary.processed, 1);
    assert.equal(out2.summary.skippedAlreadyHarvested, 1);
    assert.deepEqual(out2.status.harvest, {
      eligibleOwnWebsite: 2,
      harvested: 2,
      byStatus: { ok: 2, blocked: 0, js_shell: 0, fetch_error: 0 },
    });

    // Run 3: idempotent re-run
    const run3 = createIo();
    assert.equal(await runCli(['harvest', '--checkpoint', checkpoint], lib, run3.io), 0, run3.stderr);
    const out3 = JSON.parse(run3.stdout);
    assert.equal(out3.summary.processed, 0);
    assert.equal(out3.summary.skippedAlreadyHarvested, 2);

    // Run 4: --force re-harvests both
    const run4 = createIo();
    assert.equal(await runCli(['harvest', '--checkpoint', checkpoint, '--force'], lib, run4.io), 0, run4.stderr);
    const out4 = JSON.parse(run4.stdout);
    assert.equal(out4.summary.processed, 2);
    assert.equal(out4.summary.skippedAlreadyHarvested, 0);
  } finally {
    cleanup();
  }
});

test('CLI binary dist/cli.js wires harvest command with $0 no-network execution on settled checkpoint', () => {
  const { checkpoint, cleanup } = createCheckpointFixture([[
    { id: 'p-none', name: 'No Site', coordinate: { latitude: 0, longitude: 0 } },
  ]]);
  try {
    const proc = spawnSync(
      process.execPath,
      [CLI_PATH, 'harvest', '--checkpoint', checkpoint],
      { encoding: 'utf8', env: { PATH: process.env.PATH ?? '' } },
    );
    assert.equal(proc.status, 0, `stderr=${proc.stderr}`);
    assert.equal(proc.stderr, '');
    const parsed = JSON.parse(proc.stdout);
    assert.equal(parsed.version, 1);
    assert.equal(parsed.command, 'harvest');
    assert.equal(parsed.summary.processed, 0);
    assert.equal(parsed.summary.skippedNotOwnWebsite, 1);
    assert.deepEqual(parsed.status.harvest, {
      eligibleOwnWebsite: 0,
      harvested: 0,
      byStatus: { ok: 0, blocked: 0, js_shell: 0, fetch_error: 0 },
    });
  } finally {
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// 2. CLI harvest flag rejection (fail-closed)
// ---------------------------------------------------------------------------

test('CLI harvest rejects --preview, --confirm, missing --checkpoint, invalid numeric flags, duplicates, and unknown flags', async () => {
  const { checkpoint, cleanup } = createCheckpointFixture([[
    { id: 'p-1', name: 'One', coordinate: { latitude: 0, longitude: 0 } },
  ]]);
  try {
    const cases = [
      {
        name: '--preview rejected',
        args: ['harvest', '--checkpoint', checkpoint, '--preview'],
        pattern: /--preview|Unknown option/i,
      },
      {
        name: '--confirm rejected',
        args: ['harvest', '--checkpoint', checkpoint, '--confirm'],
        pattern: /--confirm|Unknown option/i,
      },
      {
        name: 'missing --checkpoint rejected',
        args: ['harvest'],
        pattern: /Missing required option --checkpoint/i,
      },
      {
        name: '--max-places 0 rejected',
        args: ['harvest', '--checkpoint', checkpoint, '--max-places', '0'],
        pattern: /Invalid --max-places/i,
      },
      {
        name: '--max-places non-integer rejected',
        args: ['harvest', '--checkpoint', checkpoint, '--max-places', '1.5'],
        pattern: /Invalid --max-places/i,
      },
      {
        name: '--active-ms 0 rejected',
        args: ['harvest', '--checkpoint', checkpoint, '--active-ms', '0'],
        pattern: /Invalid --active-ms/i,
      },
      {
        name: '--active-ms negative rejected',
        args: ['harvest', '--checkpoint', checkpoint, '--active-ms', '-10'],
        pattern: /Invalid --active-ms/i,
      },
      {
        name: '--max-pages-per-site 0 rejected',
        args: ['harvest', '--checkpoint', checkpoint, '--max-pages-per-site', '0'],
        pattern: /Invalid --max-pages-per-site/i,
      },
      {
        name: '--max-pages-per-site 11 rejected (above 10)',
        args: ['harvest', '--checkpoint', checkpoint, '--max-pages-per-site', '11'],
        pattern: /Invalid --max-pages-per-site/i,
      },
      {
        name: 'duplicate --force rejected',
        args: ['harvest', '--checkpoint', checkpoint, '--force', '--force'],
        pattern: /Duplicate option: --force/i,
      },
      {
        name: 'duplicate --max-places rejected',
        args: ['harvest', '--checkpoint', checkpoint, '--max-places', '1', '--max-places', '2'],
        pattern: /Duplicate option: --max-places/i,
      },
      {
        name: 'unknown flag rejected',
        args: ['harvest', '--checkpoint', checkpoint, '--verify-http'],
        pattern: /Unknown option: --verify-http/i,
      },
      {
        name: 'boolean flag with value rejected',
        args: ['harvest', '--checkpoint', checkpoint, '--force', 'true'],
        pattern: /Boolean option --force does not take a value/i,
      },
    ];

    let called = false;
    const lib = createBaseLibrary({
      harvestCheckpoint: async () => {
        called = true;
        throw new Error('should not be called');
      },
    });

    for (const tc of cases) {
      const ioHarness = createIo();
      const code = await runCli(tc.args, lib, ioHarness.io);
      assert.equal(code, 1, `${tc.name}: expected exit 1`);
      assert.equal(ioHarness.stdout, '', `${tc.name}: expected empty stdout`);
      assert.match(ioHarness.stderr, tc.pattern, `${tc.name}: unexpected stderr "${ioHarness.stderr}"`);
    }
    assert.equal(called, false, 'harvestCheckpoint must not be invoked on rejected flags');
  } finally {
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// 3. status.harvest accuracy across ALL callers & v0.5.1 backward compatibility
// ---------------------------------------------------------------------------

test('status.harvest reports total eligibleOwnWebsite (not remaining) and accurate counts across status, enrich, harvest, export, cancel, and resume', async () => {
  const fixture = seedMixedCheckpoint();
  try {
    // 5 own_website with non-null verifiedWebsite: p-ok, p-empty-signals, p-blocked, p-unharvested-own, p-outside
    // 3 harvested: p-ok (ok), p-empty-signals (ok), p-blocked (blocked)
    const expectedHarvest = {
      eligibleOwnWebsite: 5,
      harvested: 3,
      byStatus: { ok: 2, blocked: 1, js_shell: 0, fetch_error: 0 },
    };

    // 1. status()
    const st = status({ checkpoint: fixture.checkpoint });
    assert.deepEqual(st.harvest, expectedHarvest);

    // 2. exportResults (json, jsonl, csv)
    const jsonExp = exportResults({ checkpoint: fixture.checkpoint, format: 'json' });
    assert.deepEqual(jsonExp.status.harvest, expectedHarvest);

    const jsonlExp = exportResults({ checkpoint: fixture.checkpoint, format: 'jsonl' });
    assert.deepEqual(jsonlExp.summary.status.harvest, expectedHarvest);

    const csvExp = exportResults({ checkpoint: fixture.checkpoint, format: 'csv', dedupe: true });
    assert.deepEqual(csvExp.summary.status.harvest, expectedHarvest);

    // 3. enrichCheckpoint() preserves accurate non-zero status.harvest
    const enriched = await enrichCheckpoint({
      checkpoint: fixture.checkpoint,
      verifyHttp: true,
      verifier: async () => {
        throw new Error('should not be called for already checked places');
      },
    });
    assert.deepEqual(enriched.status.harvest, expectedHarvest);

    // 4. harvestCheckpoint() (with maxPlaces: 1 on remaining p-outside or p-unharvested-own -> 4 harvested)
    const { fetcher } = createFakeFetcher({
      'https://outside.example/': {
        ok: true,
        finalUrl: 'https://outside.example/',
        httpStatus: 200,
        contentType: 'text/html',
        body: '<html><head><title>Out</title></head><body><p>Hello world outside place content here.</p></body></html>',
      },
      'https://unharvested.example/': {
        ok: true,
        finalUrl: 'https://unharvested.example/',
        httpStatus: 200,
        contentType: 'text/html',
        body: '<html><head><title>Unharvested</title></head><body><p>Hello world unharvested place content here.</p></body></html>',
      },
    });
    const harvested = await harvestCheckpoint({
      checkpoint: fixture.checkpoint,
      maxPlaces: 1,
      fetcher,
      delayMs: 0,
    });
    const expectedAfterOneMore = {
      eligibleOwnWebsite: 5,
      harvested: 4,
      byStatus: { ok: 3, blocked: 1, js_shell: 0, fetch_error: 0 },
    };
    assert.deepEqual(harvested.status.harvest, expectedAfterOneMore);

    // 5. resume() via synthetic fixture preserves accurate non-zero status.harvest
    const synthFixture = {
      version: 1,
      discoveries: {},
      observations: {},
    };
    const synthFixturePath = join(fixture.dir, 'fixture.json');
    const synthBytes = Buffer.from(JSON.stringify(synthFixture), 'utf8');
    writeFileSync(synthFixturePath, synthBytes);
    // Rebind identity so resume() accepts the synthetic fixture (or create a fresh fixture with matching identity)
    // Instead, test cancel() on this checkpoint and test resume() on a matching-identity checkpoint below.
    const cancelled = cancel({ checkpoint: fixture.checkpoint });
    assert.deepEqual(cancelled.status.harvest, expectedAfterOneMore);
  } finally {
    fixture.cleanup();
  }
});

test('resume() reports accurate non-zero status.harvest on an already-harvested checkpoint', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'harvest-resume-'));
  try {
    const synthFixture = {
      version: 1,
      discoveries: {
        'work:0,0': { id: 'obs-0', observationId: 'obs-0' },
      },
      observations: {
        'obs-0': {
          result: {
            status: 'success',
            candidates: [{ id: 'p-1', coordinate: { latitude: 0, longitude: 0 } }],
          },
          elapsed: 10,
        },
      },
    };
    const fixturePath = join(dir, 'fixture.json');
    writeFileSync(fixturePath, JSON.stringify(synthFixture));
    const checkpoint = join(dir, 'state.db');

    await start({
      checkpoint,
      fixture: fixturePath,
      geometry: GEOMETRY,
      limits: { cells: 1, submissions: 1, activeTime: 10_000 },
      onPreflight: () => {},
    });

    const checkedAt = '2026-12-20T00:00:00.000Z';
    seedEnrichment(checkpoint, [{
      providerPlaceId: 'p-1',
      websiteStatus: 'own_website',
      websiteEvidenceSource: 'http_verify',
      candidateUrl: 'https://p1.example/',
      verifiedWebsite: 'https://p1.example/',
      httpStatus: 200,
      httpReason: null,
      pageTitle: 'P1',
      note: null,
      checkedAt,
    }]);
    seedHarvest(checkpoint, [{
      record: {
        providerPlaceId: 'p-1',
        verifiedWebsite: 'https://p1.example/',
        harvestStatus: 'js_shell',
        pagesAttempted: 1,
        pagesOk: 0,
        emails: [],
        phones: [],
        socials: [],
        techSignals: [],
        jsonLd: [],
        errorReason: 'js_shell_suspected',
        harvestedAt: checkedAt,
      },
      pages: [],
    }]);

    const resumed = await resume({ checkpoint, fixture: fixturePath });
    assert.deepEqual(resumed.status.harvest, {
      eligibleOwnWebsite: 1,
      harvested: 1,
      byStatus: { ok: 0, blocked: 0, js_shell: 1, fetch_error: 0 },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pre-harvest v0.5.1 checkpoint lacking website_harvest table succeeds with zeroed status.harvest', async () => {
  const { checkpoint, cleanup } = createCheckpointFixture([[
    { id: 'p-own', name: 'Own', coordinate: { latitude: 0, longitude: 0 }, website: 'https://own.example/' },
  ]]);
  try {
    seedEnrichment(checkpoint, [{
      providerPlaceId: 'p-own',
      websiteStatus: 'own_website',
      websiteEvidenceSource: 'http_verify',
      candidateUrl: 'https://own.example/',
      verifiedWebsite: 'https://own.example/',
      httpStatus: 200,
      httpReason: null,
      pageTitle: 'Own',
      note: null,
      checkedAt: '2026-12-20T00:00:00.000Z',
    }]);

    // Simulate pre-harvest v0.5.1 checkpoint by dropping harvest tables
    const db = new DatabaseSync(checkpoint);
    try {
      db.exec('DROP TABLE IF EXISTS website_pages; DROP TABLE IF EXISTS website_harvest;');
    } finally {
      db.close();
    }

    const expected = {
      eligibleOwnWebsite: 1,
      harvested: 0,
      byStatus: { ok: 0, blocked: 0, js_shell: 0, fetch_error: 0 },
    };

    assert.deepEqual(status({ checkpoint }).harvest, expected);
    assert.deepEqual(exportResults({ checkpoint, format: 'json' }).status.harvest, expected);
    assert.deepEqual(exportResults({ checkpoint, format: 'csv' }).summary.status.harvest, expected);

    const enriched = await enrichCheckpoint({
      checkpoint,
      verifyHttp: true,
      verifier: async () => { throw new Error('unexpected'); },
    });
    assert.deepEqual(enriched.status.harvest, expected);

    const cancelled = cancel({ checkpoint });
    assert.deepEqual(cancelled.status.harvest, expected);
  } finally {
    cleanup();
  }
});

test('projectOperatorStatus counts eligibleOwnWebsite only for unique discovered places with own_website and non-null verifiedWebsite', () => {
  let state = createTraversal(GEOMETRY, { cells: 5, submissions: 1, activeTime: 10_000 });
  const key = state.queue[0];
  state = admitNextCell(state);
  state = reserveSubmission(state, key);
  state = dispatchSubmission(state, key);
  state = observeKnownId(state, key, 'snap-1', 10);
  state = applyDiscoveryResult(state, key, {
    status: 'success',
    candidates: [
      { id: 'p-a', name: 'A', coordinate: { latitude: 0, longitude: 0 }, website: 'https://a.example/' },
      { id: 'p-b', name: 'B', coordinate: { latitude: 0, longitude: 0 }, website: 'https://b.example/' },
    ],
  });

  const enrichment = {
    'p-a': {
      providerPlaceId: 'p-a',
      websiteStatus: 'own_website',
      websiteEvidenceSource: 'http_verify',
      candidateUrl: 'https://a.example/',
      verifiedWebsite: 'https://a.example/',
      httpStatus: 200,
      httpReason: null,
      pageTitle: 'A',
      note: null,
      checkedAt: '2026-12-20T00:00:00.000Z',
    },
    'p-b': {
      providerPlaceId: 'p-b',
      websiteStatus: 'own_website',
      websiteEvidenceSource: 'http_verify',
      candidateUrl: 'https://b.example/',
      verifiedWebsite: null,
      httpStatus: 200,
      httpReason: null,
      pageTitle: 'B',
      note: null,
      checkedAt: '2026-12-20T00:00:00.000Z',
    },
  };
  const harvest = {
    'p-a': {
      providerPlaceId: 'p-a',
      verifiedWebsite: 'https://a.example/',
      harvestStatus: 'fetch_error',
      pagesAttempted: 1,
      pagesOk: 0,
      emails: [],
      phones: [],
      socials: [],
      techSignals: [],
      jsonLd: [],
      errorReason: 'timeout',
      harvestedAt: '2026-12-21T00:00:00.000Z',
    },
  };

  const projected = projectOperatorStatus(state, undefined, enrichment, harvest);
  assert.deepEqual(projected.harvest, {
    eligibleOwnWebsite: 1,
    harvested: 1,
    byStatus: { ok: 0, blocked: 0, js_shell: 0, fetch_error: 1 },
  });
});

// ---------------------------------------------------------------------------
// 4. export (json, jsonl, csv) signal projection & cleanText exclusion
// ---------------------------------------------------------------------------

test('export json and jsonl project all 8 harvest fields on occurrences and --dedupe groups with exact nullability', () => {
  const fixture = seedMixedCheckpoint();
  try {
    // Non-deduped JSON
    const jsonExp = exportResults({ checkpoint: fixture.checkpoint, format: 'json' });
    const byId = new Map(jsonExp.unverifiedObservations.map((o) => [o.candidateId, o]));

    const okObs = byId.get('p-ok');
    assert.equal(okObs.harvestStatus, 'ok');
    assert.equal(okObs.harvestedPagesCount, 2); // equal to record.pagesOk, NOT pagesAttempted (3)
    assert.deepEqual(okObs.harvestedEmails, ['hello@acmebakery.example', 'info@acmebakery.example']);
    assert.deepEqual(okObs.harvestedPhones, ['+15552345678']);
    assert.deepEqual(okObs.harvestedSocials, ['https://facebook.com/acmebakery', 'https://instagram.com/acmebakery']);
    assert.deepEqual(okObs.harvestedTechSignals, ['ga4', 'shopify']);
    assert.deepEqual(okObs.harvestJsonLd, [
      {
        types: ['Bakery'],
        name: 'Acme Bakery',
        email: 'hello@acmebakery.example',
        telephone: '+1 555-234-5678',
        address: null,
        sameAs: ['https://instagram.com/acmebakery'],
      },
    ]);
    assert.equal(okObs.harvestedAt, '2026-12-21T01:02:03.000Z');

    // Harvested with empty signal arrays emits [] (not null)
    const emptyObs = byId.get('p-empty-signals');
    assert.equal(emptyObs.harvestStatus, 'ok');
    assert.equal(emptyObs.harvestedPagesCount, 1);
    assert.deepEqual(emptyObs.harvestedEmails, []);
    assert.deepEqual(emptyObs.harvestedPhones, []);
    assert.deepEqual(emptyObs.harvestedSocials, []);
    assert.deepEqual(emptyObs.harvestedTechSignals, []);
    assert.deepEqual(emptyObs.harvestJsonLd, []);
    assert.equal(emptyObs.harvestedAt, '2026-12-21T01:02:03.000Z');

    // Harvested blocked emits pagesOk=0 and [] arrays
    const blockedObs = byId.get('p-blocked');
    assert.equal(blockedObs.harvestStatus, 'blocked');
    assert.equal(blockedObs.harvestedPagesCount, 0);
    assert.deepEqual(blockedObs.harvestedEmails, []);
    assert.deepEqual(blockedObs.harvestJsonLd, []);

    // Unharvested place emits null for all 8 harvest fields
    const unharvestedObs = byId.get('p-unharvested-own');
    assert.equal(unharvestedObs.harvestStatus, null);
    assert.equal(unharvestedObs.harvestedPagesCount, null);
    assert.equal(unharvestedObs.harvestedEmails, null);
    assert.equal(unharvestedObs.harvestedPhones, null);
    assert.equal(unharvestedObs.harvestedSocials, null);
    assert.equal(unharvestedObs.harvestedTechSignals, null);
    assert.equal(unharvestedObs.harvestJsonLd, null);
    assert.equal(unharvestedObs.harvestedAt, null);

    // Deduped JSONL
    const dedupedJsonl = exportResults({ checkpoint: fixture.checkpoint, format: 'jsonl', dedupe: true });
    const dedupedRows = dedupedJsonl.content.trim().split('\n').map((line) => JSON.parse(line));
    const dedupedById = new Map(dedupedRows.map((r) => [r.providerPlaceId, r]));

    assert.equal(dedupedById.get('p-ok').harvestedPagesCount, 2);
    assert.deepEqual(dedupedById.get('p-ok').harvestJsonLd, okObs.harvestJsonLd);
    assert.deepEqual(dedupedById.get('p-empty-signals').harvestedEmails, []);
    assert.equal(dedupedById.get('p-unharvested-own').harvestStatus, null);
    assert.equal(dedupedById.get('p-unharvested-own').harvestJsonLd, null);
  } finally {
    fixture.cleanup();
  }
});

test('export csv (occurrence and --dedupe) places 7 flat harvest columns immediately after websiteCheckedAt, omits harvestJsonLd, and ;-joins arrays', () => {
  const fixture = seedMixedCheckpoint();
  try {
    // Non-deduped CSV
    const csvNonDeduped = exportResults({ checkpoint: fixture.checkpoint, format: 'csv' });
    const rows = parseCsvRows(csvNonDeduped.content.trimEnd());
    assert.equal(rows[0].join(','), EXPECTED_NON_DEDUPED_CSV_HEADER);
    assert.equal(rows[0].includes('harvestJsonLd'), false);

    const col = (name) => rows[0].indexOf(name);
    const byId = new Map(rows.slice(1).map((r) => [r[col('candidateId')], r]));

    const okRow = byId.get('p-ok');
    assert.equal(okRow[col('harvestStatus')], 'ok');
    assert.equal(okRow[col('harvestedPagesCount')], '2');
    assert.equal(okRow[col('harvestedEmails')], 'hello@acmebakery.example;info@acmebakery.example');
    assert.equal(okRow[col('harvestedPhones')], '+15552345678');
    assert.equal(okRow[col('harvestedSocials')], 'https://facebook.com/acmebakery;https://instagram.com/acmebakery');
    assert.equal(okRow[col('harvestedTechSignals')], 'ga4;shopify');
    assert.equal(okRow[col('harvestedAt')], '2026-12-21T01:02:03.000Z');

    const emptyRow = byId.get('p-empty-signals');
    assert.equal(emptyRow[col('harvestStatus')], 'ok');
    assert.equal(emptyRow[col('harvestedPagesCount')], '1');
    assert.equal(emptyRow[col('harvestedEmails')], '');
    assert.equal(emptyRow[col('harvestedPhones')], '');
    assert.equal(emptyRow[col('harvestedSocials')], '');
    assert.equal(emptyRow[col('harvestedTechSignals')], '');

    const blockedRow = byId.get('p-blocked');
    assert.equal(blockedRow[col('harvestStatus')], 'blocked');
    assert.equal(blockedRow[col('harvestedPagesCount')], '0');

    const unharvestedRow = byId.get('p-unharvested-own');
    assert.equal(unharvestedRow[col('harvestStatus')], '');
    assert.equal(unharvestedRow[col('harvestedPagesCount')], '');
    assert.equal(unharvestedRow[col('harvestedEmails')], '');
    assert.equal(unharvestedRow[col('harvestedPhones')], '');
    assert.equal(unharvestedRow[col('harvestedSocials')], '');
    assert.equal(unharvestedRow[col('harvestedTechSignals')], '');
    assert.equal(unharvestedRow[col('harvestedAt')], '');

    // Deduped CSV
    const csvDeduped = exportResults({ checkpoint: fixture.checkpoint, format: 'csv', dedupe: true });
    const dRows = parseCsvRows(csvDeduped.content.trimEnd());
    assert.equal(dRows[0].join(','), EXPECTED_DEDUPED_CSV_HEADER);
    assert.equal(dRows[0].includes('harvestJsonLd'), false);

    const dCol = (name) => dRows[0].indexOf(name);
    const dById = new Map(dRows.slice(1).map((r) => [r[dCol('providerPlaceId')], r]));
    assert.equal(dById.get('p-ok')[dCol('harvestedEmails')], 'hello@acmebakery.example;info@acmebakery.example');
    assert.equal(dById.get('p-unharvested-own')[dCol('harvestStatus')], '');
  } finally {
    fixture.cleanup();
  }
});

test('export NEVER includes cleanText in json, jsonl, or csv (occurrence or --dedupe) while exporting structured signals', () => {
  const fixture = seedMixedCheckpoint();
  try {
    const outputs = [
      JSON.stringify(exportResults({ checkpoint: fixture.checkpoint, format: 'json' })),
      JSON.stringify(exportResults({ checkpoint: fixture.checkpoint, format: 'json', dedupe: true })),
      exportResults({ checkpoint: fixture.checkpoint, format: 'jsonl' }).content,
      exportResults({ checkpoint: fixture.checkpoint, format: 'jsonl', dedupe: true }).content,
      exportResults({ checkpoint: fixture.checkpoint, format: 'csv' }).content,
      exportResults({ checkpoint: fixture.checkpoint, format: 'csv', dedupe: true }).content,
    ];

    for (const serialized of outputs) {
      // Positive control: structured harvest signals ARE present
      assert.ok(serialized.includes('hello@acmebakery.example'), 'expected harvested email in export');
      // Negative contract: cleanText never leaks
      assert.equal(serialized.includes('cleanText'), false, 'cleanText key must never appear in export');
      assert.equal(serialized.includes(CLEAN_TEXT_SENTINEL), false, 'cleanText body must never appear in export');
    }
  } finally {
    fixture.cleanup();
  }
});
