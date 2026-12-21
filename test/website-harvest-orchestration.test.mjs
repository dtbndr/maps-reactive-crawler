import test from 'node:test';
import assert from 'node:assert/strict';
import * as http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  DurableState,
  readOnlyBoundSnapshot,
  readOnlyCheckpointSnapshot,
  readOnlyWebsitePages,
} from '../dist/durable-state.js';
import {
  admitNextCell,
  applyDiscoveryResult,
  createTraversal,
  dispatchSubmission,
  getWebsitePages,
  harvestCheckpoint,
  observeKnownId,
  reserveSubmission,
  validateGeometry,
} from '../dist/index.js';

const FIXTURE_IDENTITY = 'b'.repeat(64);
const GEOMETRY = validateGeometry({
  seed: { latitude: 37.7749, longitude: -122.4194 },
  spacing: 1000,
  area: { type: 'radius', radius: 2000 },
});
const INSIDE_COORD = { latitude: 37.7749, longitude: -122.4194 };
const OUTSIDE_COORD = { latitude: 37.9, longitude: -122.4194 };
const PUBLIC_DNS = async () => [{ address: '93.184.216.34', family: 4 }];

function createCheckpointWithPlaces(candidates, persistedEnrichment = []) {
  const dir = mkdtempSync(join(tmpdir(), 'crawler-harvest-'));
  const checkpoint = join(dir, 'state.db');

  let state = createTraversal(GEOMETRY, { cells: 1, submissions: 1, activeTime: 10_000 });
  state = admitNextCell(state);
  state = reserveSubmission(state, '0,0');
  state = dispatchSubmission(state, '0,0');
  state = observeKnownId(state, '0,0', 'snap-1', 100);
  state = applyDiscoveryResult(state, '0,0', {
    status: 'success',
    candidates,
  });

  DurableState.createBound(checkpoint, FIXTURE_IDENTITY, state);

  if (persistedEnrichment.length > 0) {
    const handle = DurableState.openForEnrichment(checkpoint);
    try {
      for (const record of persistedEnrichment) {
        handle.upsertPlaceEnrichment(record);
      }
      handle.releaseOwner();
    } finally {
      handle.close();
    }
  }

  return {
    dir,
    checkpoint,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function dropHarvestTablesToSimulateV051(checkpoint) {
  const db = new DatabaseSync(checkpoint);
  try {
    db.exec('DROP TABLE IF EXISTS website_harvest; DROP TABLE IF EXISTS website_pages;');
  } finally {
    db.close();
  }
}

function makeEnrichmentRecord(overrides = {}) {
  return {
    providerPlaceId: 'place-1',
    websiteStatus: 'own_website',
    websiteEvidenceSource: 'http_verify',
    candidateUrl: 'https://acme.example',
    verifiedWebsite: 'https://acme.example/',
    httpStatus: 200,
    httpReason: 'ok',
    pageTitle: 'Acme',
    note: null,
    checkedAt: '2026-12-20T00:00:00.000Z',
    ...overrides,
  };
}

function makeHarvestRecord(overrides = {}) {
  return {
    providerPlaceId: 'place-1',
    verifiedWebsite: 'https://acme.example/',
    harvestStatus: 'ok',
    pagesAttempted: 2,
    pagesOk: 2,
    emails: ['hello@acme.example'],
    phones: ['+1 415-555-0199'],
    socials: ['https://www.instagram.com/acme'],
    techSignals: ['ga4'],
    jsonLd: [
      {
        types: ['LocalBusiness'],
        name: 'Acme Plumbing',
        email: 'hello@acme.example',
        telephone: '+1 415-555-0199',
        address: '123 Main St, San Francisco, CA',
        sameAs: ['https://www.instagram.com/acme'],
      },
    ],
    errorReason: null,
    harvestedAt: '2026-12-21T00:00:00.000Z',
    ...overrides,
  };
}

function makePageRecord(overrides = {}) {
  return {
    providerPlaceId: 'place-1',
    normalizedUrl: 'https://acme.example/',
    finalUrl: 'https://acme.example/',
    isHomepage: true,
    bucket: 'homepage',
    httpStatus: 200,
    pageStatus: 'ok',
    errorReason: null,
    title: 'Acme Plumbing',
    metaDescription: 'Best plumbing in SF',
    cleanText: 'Welcome to Acme Plumbing in San Francisco.',
    fetchedAt: '2026-12-21T00:00:00.000Z',
    ...overrides,
  };
}

async function withLocalServer(handler, fn) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;

  const createServerDeps = (overrides = {}) => ({
    dnsLookup: PUBLIC_DNS,
    request: (url, options, onResponse) => {
      const target = new URL(`http://127.0.0.1:${port}${url.pathname}${url.search}`);
      const headers = { ...options.headers, host: url.host };
      return http.request(target, { method: options.method, headers }, onResponse);
    },
    ...overrides,
  });

  try {
    return await fn({ port, createServerDeps });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function tableNames(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return new Set(
      db
        .prepare("SELECT name FROM sqlite_master WHERE type='table'")
        .all()
        .map((row) => row.name),
    );
  } finally {
    db.close();
  }
}

// --- SQLite schema, persistence, validation & backward compatibility ---

test('DurableState.createBound creates website_harvest and website_pages tables eagerly', () => {
  const { checkpoint, cleanup } = createCheckpointWithPlaces([
    { id: 'place-1', name: 'Acme', coordinate: INSIDE_COORD, website: 'https://acme.example' },
  ]);
  try {
    const tables = tableNames(checkpoint);
    assert.equal(tables.has('website_harvest'), true);
    assert.equal(tables.has('website_pages'), true);
  } finally {
    cleanup();
  }
});

test('DurableState.open lazily creates website_harvest and website_pages tables on unbound checkpoints', () => {
  const dir = mkdtempSync(join(tmpdir(), 'crawler-harvest-open-'));
  const checkpoint = join(dir, 'unbound.db');
  try {
    const state = DurableState.open(checkpoint);
    try {
      assert.deepEqual(state.readPlaceHarvest(), {});
      state.releaseOwner();
    } finally {
      state.close();
    }
    const tables = tableNames(checkpoint);
    assert.equal(tables.has('website_harvest'), true);
    assert.equal(tables.has('website_pages'), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('upsertPlaceHarvest validates PlaceHarvestRecord and WebsitePageRecord and accepts empty cleanText and null finalUrl on failed pages', () => {
  const { checkpoint, cleanup } = createCheckpointWithPlaces([
    { id: 'place-1', name: 'Acme', coordinate: INSIDE_COORD, website: 'https://acme.example' },
  ]);
  try {
    const handle = DurableState.openForEnrichment(checkpoint);
    try {
      const failedRecord = makeHarvestRecord({
        harvestStatus: 'fetch_error',
        pagesAttempted: 1,
        pagesOk: 0,
        emails: [],
        phones: [],
        socials: [],
        techSignals: [],
        jsonLd: [],
        errorReason: 'dns_not_found',
      });
      const failedPage = makePageRecord({
        finalUrl: null,
        httpStatus: null,
        pageStatus: 'fetch_error',
        errorReason: 'dns_not_found',
        title: null,
        metaDescription: null,
        cleanText: '',
      });

      handle.upsertPlaceHarvest(failedRecord, [failedPage]);
      const stored = handle.readPlaceHarvest();
      assert.deepEqual(stored['place-1'], failedRecord);

      assert.throws(
        () =>
          handle.upsertPlaceHarvest(
            makeHarvestRecord({ pagesAttempted: 1, pagesOk: 2 }),
            [makePageRecord()],
          ),
        /corrupt|invalid/i,
      );
      assert.throws(
        () =>
          handle.upsertPlaceHarvest(
            makeHarvestRecord({ harvestStatus: 'unknown_status' }),
            [makePageRecord()],
          ),
        /corrupt|invalid/i,
      );
      assert.throws(
        () =>
          handle.upsertPlaceHarvest(makeHarvestRecord(), [
            makePageRecord({ providerPlaceId: 'place-other' }),
          ]),
        /corrupt|invalid|mismatch/i,
      );
      assert.throws(
        () =>
          handle.upsertPlaceHarvest(makeHarvestRecord(), [
            makePageRecord({ httpStatus: 999 }),
          ]),
        /corrupt|invalid/i,
      );

      handle.releaseOwner();
    } finally {
      handle.close();
    }
  } finally {
    cleanup();
  }
});

test('readPlaceHarvest works across DurableState, CancelOnlyAcquisition, EnrichmentAcquisition, and readOnly snapshots never load website_pages', () => {
  const { checkpoint, cleanup } = createCheckpointWithPlaces([
    { id: 'place-1', name: 'Acme', coordinate: INSIDE_COORD, website: 'https://acme.example' },
  ]);
  try {
    const record = makeHarvestRecord();
    const page = makePageRecord();
    const enrichHandle = DurableState.openForEnrichment(checkpoint);
    try {
      enrichHandle.upsertPlaceHarvest(record, [page]);
      assert.deepEqual(enrichHandle.readPlaceHarvest(), { 'place-1': record });
      enrichHandle.releaseOwner();
    } finally {
      enrichHandle.close();
    }

    // Corrupt a website_pages row directly to prove readOnlyCheckpointSnapshot and readOnlyBoundSnapshot NEVER query website_pages.
    const db = new DatabaseSync(checkpoint);
    try {
      db.prepare('UPDATE website_pages SET payload = ? WHERE provider_place_id = ?').run(
        '{not-valid-json',
        'place-1',
      );
    } finally {
      db.close();
    }

    const snap = readOnlyCheckpointSnapshot(checkpoint);
    assert.deepEqual(snap.placeHarvest, { 'place-1': record });

    const boundSnap = readOnlyBoundSnapshot(checkpoint);
    assert.deepEqual(boundSnap.placeHarvest, { 'place-1': record });

    const boundHandle = DurableState.openBound(checkpoint, FIXTURE_IDENTITY);
    try {
      assert.deepEqual(boundHandle.readPlaceHarvest(), { 'place-1': record });
      boundHandle.releaseOwner();
    } finally {
      boundHandle.close();
    }

    const cancelHandle = DurableState.acquireCancelOnly(checkpoint);
    try {
      assert.deepEqual(cancelHandle.readPlaceHarvest(), { 'place-1': record });
      cancelHandle.releaseOwner();
    } finally {
      cancelHandle.close();
    }
  } finally {
    cleanup();
  }
});

test('v0.5.1 backward compatibility: checkpoints lacking website_harvest and website_pages remain readable, queryable, and directly harvestable', () => {
  const { checkpoint, cleanup } = createCheckpointWithPlaces(
    [{ id: 'place-1', name: 'Acme', coordinate: INSIDE_COORD, website: 'https://acme.example' }],
    [makeEnrichmentRecord()],
  );
  try {
    dropHarvestTablesToSimulateV051(checkpoint);
    assert.equal(tableNames(checkpoint).has('website_harvest'), false);
    assert.equal(tableNames(checkpoint).has('website_pages'), false);

    const snap = readOnlyCheckpointSnapshot(checkpoint);
    assert.deepEqual(snap.placeHarvest, {});

    const boundSnap = readOnlyBoundSnapshot(checkpoint);
    assert.deepEqual(boundSnap.placeHarvest, {});

    const pagesResult = readOnlyWebsitePages(checkpoint, ['place-1']);
    assert.deepEqual(pagesResult, { placeHarvest: {}, websitePages: {} });

    const publicPages = getWebsitePages({ checkpoint, providerPlaceIds: ['place-1'] });
    assert.deepEqual(publicPages, {
      checkpoint,
      includeText: true,
      maxCharsPerPage: 5000,
      places: [{ providerPlaceId: 'place-1', harvest: null, pages: [] }],
    });

    const handle = DurableState.openForEnrichment(checkpoint);
    try {
      assert.deepEqual(handle.readPlaceHarvest(), {});
      const rec = makeHarvestRecord();
      handle.upsertPlaceHarvest(rec, [makePageRecord()]);
      assert.deepEqual(handle.readPlaceHarvest(), { 'place-1': rec });
      handle.releaseOwner();
    } finally {
      handle.close();
    }

    assert.equal(tableNames(checkpoint).has('website_harvest'), true);
    assert.equal(tableNames(checkpoint).has('website_pages'), true);
  } finally {
    cleanup();
  }
});

test('readOnlyWebsitePages queries only requested providerPlaceIds via WHERE IN without bulk-loading other rows', () => {
  const { checkpoint, cleanup } = createCheckpointWithPlaces([
    { id: 'place-1', name: 'Acme', coordinate: INSIDE_COORD, website: 'https://acme.example' },
    { id: 'place-2', name: 'Beta', coordinate: INSIDE_COORD, website: 'https://beta.example' },
  ]);
  try {
    const rec1 = makeHarvestRecord({ providerPlaceId: 'place-1' });
    const page1 = makePageRecord({ providerPlaceId: 'place-1' });
    const rec2 = makeHarvestRecord({
      providerPlaceId: 'place-2',
      verifiedWebsite: 'https://beta.example/',
    });
    const page2 = makePageRecord({
      providerPlaceId: 'place-2',
      normalizedUrl: 'https://beta.example/',
      finalUrl: 'https://beta.example/',
    });

    const handle = DurableState.openForEnrichment(checkpoint);
    try {
      handle.upsertPlaceHarvest(rec1, [page1]);
      handle.upsertPlaceHarvest(rec2, [page2]);
      handle.releaseOwner();
    } finally {
      handle.close();
    }

    // Corrupt place-2's page payload; targeted read for place-1 must still succeed.
    assert.equal(tableNames(checkpoint).has('website_pages'), true);
    const db = new DatabaseSync(checkpoint);
    try {
      db.prepare('UPDATE website_pages SET payload = ? WHERE provider_place_id = ?').run(
        '{corrupt',
        'place-2',
      );
    } finally {
      db.close();
    }

    const result = readOnlyWebsitePages(checkpoint, ['place-1']);
    assert.deepEqual(result.placeHarvest, { 'place-1': rec1 });
    assert.deepEqual(result.websitePages, { 'place-1': [page1] });
  } finally {
    cleanup();
  }
});

test('upsertPlaceHarvest atomically replaces prior pages and avoids PK collision when a subpage redirects to homepage', () => {
  const { checkpoint, cleanup } = createCheckpointWithPlaces([
    { id: 'place-1', name: 'Acme', coordinate: INSIDE_COORD, website: 'https://acme.example' },
  ]);
  try {
    const handle = DurableState.openForEnrichment(checkpoint);
    try {
      const firstRec = makeHarvestRecord({ pagesAttempted: 2, pagesOk: 2 });
      const home = makePageRecord({
        normalizedUrl: 'https://acme.example/',
        finalUrl: 'https://acme.example/',
        isHomepage: true,
        bucket: 'homepage',
      });
      const redirectedSubpage = makePageRecord({
        normalizedUrl: 'https://acme.example/contact',
        finalUrl: 'https://acme.example/',
        isHomepage: false,
        bucket: 'contact',
      });
      handle.upsertPlaceHarvest(firstRec, [home, redirectedSubpage]);

      const afterFirst = readOnlyWebsitePages(checkpoint, ['place-1']);
      assert.equal(afterFirst.websitePages['place-1']?.length, 2);
      assert.equal(afterFirst.websitePages['place-1'][0].normalizedUrl, 'https://acme.example/');
      assert.equal(afterFirst.websitePages['place-1'][1].normalizedUrl, 'https://acme.example/contact');
      assert.equal(afterFirst.websitePages['place-1'][1].finalUrl, 'https://acme.example/');

      // Replace with a single page; old /contact row must be deleted.
      const secondRec = makeHarvestRecord({ pagesAttempted: 1, pagesOk: 1 });
      handle.upsertPlaceHarvest(secondRec, [home]);

      const afterSecond = readOnlyWebsitePages(checkpoint, ['place-1']);
      assert.equal(afterSecond.websitePages['place-1']?.length, 1);
      assert.equal(afterSecond.websitePages['place-1'][0].normalizedUrl, 'https://acme.example/');

      handle.releaseOwner();
    } finally {
      handle.close();
    }
  } finally {
    cleanup();
  }
});

// --- harvestCheckpoint lock reuse & option validation ---

test('harvestCheckpoint reuses openForEnrichment lock semantics and refuses active-interval and crash-pending checkpoints', async () => {
  const { checkpoint, cleanup } = createCheckpointWithPlaces(
    [{ id: 'place-1', name: 'Acme', coordinate: INSIDE_COORD, website: 'https://acme.example' }],
    [makeEnrichmentRecord()],
  );
  try {
    // Active interval
    const db = new DatabaseSync(checkpoint);
    try {
      const row = db.prepare('SELECT payload FROM traversal WHERE id=1').get();
      const state = JSON.parse(String(row.payload));
      db.prepare('UPDATE traversal SET payload=? WHERE id=1').run(
        JSON.stringify({ ...state, activeInterval: true }),
      );
    } finally {
      db.close();
    }

    await assert.rejects(
      () => harvestCheckpoint({ checkpoint, delayMs: 0 }),
      /active discovery interval.*export.*cancel/i,
    );

    // Unresolved crash recovery (stale dead PID without cleanPauseEvidence)
    const db2 = new DatabaseSync(checkpoint);
    try {
      const row = db2.prepare('SELECT payload FROM traversal WHERE id=1').get();
      const state = JSON.parse(String(row.payload));
      db2.prepare('UPDATE traversal SET payload=? WHERE id=1').run(
        JSON.stringify({ ...state, activeInterval: false }),
      );
      db2.prepare('INSERT OR REPLACE INTO owner(id,pid) VALUES(1,?)').run(999_999);
    } finally {
      db2.close();
    }

    await assert.rejects(
      () => harvestCheckpoint({ checkpoint, delayMs: 0 }),
      /unresolved crash recovery.*export.*cancel/i,
    );
  } finally {
    cleanup();
  }
});

test('harvestCheckpoint validates options fail-closed', async () => {
  const { checkpoint, cleanup } = createCheckpointWithPlaces([
    { id: 'place-1', name: 'Acme', coordinate: INSIDE_COORD, website: 'https://acme.example' },
  ]);
  try {
    await assert.rejects(() => harvestCheckpoint({ checkpoint: '' }), /checkpoint/i);
    await assert.rejects(() => harvestCheckpoint({ checkpoint, maxPlaces: 0 }), /maxPlaces/i);
    await assert.rejects(() => harvestCheckpoint({ checkpoint, maxPlaces: 1.5 }), /maxPlaces/i);
    await assert.rejects(() => harvestCheckpoint({ checkpoint, maxPagesPerSite: 0 }), /maxPagesPerSite/i);
    await assert.rejects(() => harvestCheckpoint({ checkpoint, maxPagesPerSite: 11 }), /maxPagesPerSite/i);
    await assert.rejects(() => harvestCheckpoint({ checkpoint, activeMs: 0 }), /activeMs/i);
    await assert.rejects(() => harvestCheckpoint({ checkpoint, activeMs: -10 }), /activeMs/i);
    await assert.rejects(() => harvestCheckpoint({ checkpoint, delayMs: -1 }), /delayMs/i);
  } finally {
    cleanup();
  }
});

// --- harvestCheckpoint orchestration ---

test('harvestCheckpoint fetches homepage and scored 1-hop subpages over local HTTP server, aggregates signals, handles redirect-to-homepage, and returns full result', async () => {
  const { checkpoint, cleanup } = createCheckpointWithPlaces(
    [
      { id: 'place-b', name: 'Beta Outside', coordinate: OUTSIDE_COORD, website: 'https://beta.example' },
      { id: 'place-a', name: 'Acme Plumbing', coordinate: INSIDE_COORD, website: 'https://acme.example' },
      { id: 'place-c', name: 'Gamma Social', coordinate: INSIDE_COORD, website: 'https://facebook.com/gamma' },
    ],
    [
      makeEnrichmentRecord({
        providerPlaceId: 'place-a',
        websiteStatus: 'own_website',
        verifiedWebsite: 'https://acme.example/',
      }),
      makeEnrichmentRecord({
        providerPlaceId: 'place-b',
        websiteStatus: 'own_website',
        verifiedWebsite: 'https://beta.example/',
      }),
      makeEnrichmentRecord({
        providerPlaceId: 'place-c',
        websiteStatus: 'social_or_directory',
        verifiedWebsite: null,
      }),
    ],
  );

  const sleepCalls = [];
  const requestedPaths = [];

  try {
    await withLocalServer(
      (req, res) => {
        requestedPaths.push(`${req.headers.host}${req.url}`);
        if (req.url === '/') {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(`
            <!doctype html>
            <html>
              <head>
                <title>Acme Plumbing Home</title>
                <meta name="description" content="24/7 San Francisco plumbing services">
                <script type="application/ld+json">
                  {"@type":"LocalBusiness","name":"Acme Plumbing","telephone":"+1 415-555-0100"}
                </script>
                <script src="https://www.googletagmanager.com/gtag/js?id=G-ABC12345"></script>
              </head>
              <body>
                <nav>
                  <a href="/contact">Contact Us</a>
                  <a href="/services">Our Services</a>
                  <a href="/about-redirect">About Us</a>
                </nav>
                <main>
                  <h1>Acme Plumbing</h1>
                  <p>Licensed San Francisco plumbers serving residential and commercial buildings for twenty years with emergency repair.</p>
                </main>
              </body>
            </html>
          `);
          return;
        }
        if (req.url === '/contact') {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(`
            <html>
              <head><title>Contact Acme</title></head>
              <body>
                <main>
                  <p>Email us at <a href="mailto:hello@acme.example">hello@acme.example</a> or call +1 415-555-0199.</p>
                  <a href="https://instagram.com/AcmePlumbing">Instagram</a>
                </main>
              </body>
            </html>
          `);
          return;
        }
        if (req.url === '/services') {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(`
            <html>
              <head><title>Services</title></head>
              <body>
                <main>
                  <p>Book online via <a href="https://calendly.com/acme-plumbing">Calendly</a> for drain cleaning and water heaters.</p>
                </main>
              </body>
            </html>
          `);
          return;
        }
        if (req.url === '/about-redirect') {
          res.writeHead(302, { Location: '/' });
          res.end();
          return;
        }
        res.writeHead(404, { 'Content-Type': 'text/html' });
        res.end('<html><body>Not Found</body></html>');
      },
      async ({ createServerDeps }) => {
        const result = await harvestCheckpoint({
          checkpoint,
          insideOnly: true,
          delayMs: 15,
          sleep: async (ms) => {
            sleepCalls.push(ms);
          },
          httpDeps: createServerDeps(),
        });

        assert.equal(result.summary.processed, 1);
        assert.equal(result.summary.skippedAlreadyHarvested, 0);
        assert.equal(result.summary.skippedNotOwnWebsite, 1);
        assert.equal(result.summary.pagesAttempted, 4);
        assert.equal(result.summary.pagesOk, 4);
        assert.equal(result.summary.stoppedByLimit, 'none');
        assert.deepEqual(result.summary.countsByStatus, {
          ok: 1,
          blocked: 0,
          js_shell: 0,
          fetch_error: 0,
        });

        assert.equal(result.records.length, 1);
        const rec = result.records[0];
        assert.equal(rec.providerPlaceId, 'place-a');
        assert.equal(rec.harvestStatus, 'ok');
        assert.deepEqual(rec.emails, ['hello@acme.example']);
        assert.ok(rec.phones.includes('+1 415-555-0100'));
        assert.ok(rec.phones.includes('+1 415-555-0199'));
        assert.deepEqual(rec.socials, ['https://www.instagram.com/acmeplumbing']);
        assert.ok(rec.techSignals.includes('ga4'));
        assert.ok(rec.techSignals.includes('calendly'));
        assert.equal(rec.jsonLd.length, 1);
        assert.equal(rec.jsonLd[0].name, 'Acme Plumbing');
        assert.equal(result.status.version, 1);

        // Politeness delay invoked before each subpage fetch (3 subpages)
        assert.deepEqual(sleepCalls, [15, 15, 15]);

        // Verify persisted pages via getWebsitePages
        const pagesView = getWebsitePages({ checkpoint, providerPlaceIds: ['place-a'] });
        assert.equal(pagesView.places.length, 1);
        assert.equal(pagesView.places[0].pages.length, 4);
        assert.equal(pagesView.places[0].pages[0].isHomepage, true);
        assert.equal(pagesView.places[0].pages[0].normalizedUrl, 'https://acme.example/');
        const redirected = pagesView.places[0].pages.find(
          (p) => p.normalizedUrl === 'https://acme.example/about-redirect',
        );
        assert.ok(redirected);
        assert.equal(redirected.finalUrl, 'https://acme.example/');
      },
    );
  } finally {
    cleanup();
  }
});

test('harvestCheckpoint skips already-harvested places by default and re-harvests when force is true', async () => {
  const { checkpoint, cleanup } = createCheckpointWithPlaces(
    [{ id: 'place-1', name: 'Acme', coordinate: INSIDE_COORD, website: 'https://acme.example' }],
    [makeEnrichmentRecord()],
  );
  let fetchCount = 0;
  const fetcher = async (url) => {
    fetchCount += 1;
    return {
      ok: true,
      finalUrl: url,
      httpStatus: 200,
      contentType: 'text/html',
      body: '<html><head><title>Acme</title></head><body><main>Hello from Acme Plumbing San Francisco services page with plenty of text content here.</main></body></html>',
      truncated: false,
    };
  };

  try {
    const first = await harvestCheckpoint({ checkpoint, delayMs: 0, fetcher });
    assert.equal(first.summary.processed, 1);
    assert.equal(first.summary.skippedAlreadyHarvested, 0);
    assert.equal(fetchCount, 1);

    const second = await harvestCheckpoint({ checkpoint, delayMs: 0, fetcher });
    assert.equal(second.summary.processed, 0);
    assert.equal(second.summary.skippedAlreadyHarvested, 1);
    assert.equal(second.records.length, 0);
    assert.equal(fetchCount, 1);

    const forced = await harvestCheckpoint({ checkpoint, delayMs: 0, force: true, fetcher });
    assert.equal(forced.summary.processed, 1);
    assert.equal(forced.summary.skippedAlreadyHarvested, 0);
    assert.equal(fetchCount, 2);
  } finally {
    cleanup();
  }
});

test('harvestCheckpoint short-circuits with 0 subpages when homepage is blocked, js_shell, or fetch_error', async () => {
  const { checkpoint, cleanup } = createCheckpointWithPlaces(
    [
      { id: 'place-1', name: 'Blocked', coordinate: INSIDE_COORD, website: 'https://blocked.example' },
      { id: 'place-2', name: 'Shell', coordinate: INSIDE_COORD, website: 'https://shell.example' },
      { id: 'place-3', name: 'Dead', coordinate: INSIDE_COORD, website: 'https://dead.example' },
    ],
    [
      makeEnrichmentRecord({ providerPlaceId: 'place-1', verifiedWebsite: 'https://blocked.example/' }),
      makeEnrichmentRecord({ providerPlaceId: 'place-2', verifiedWebsite: 'https://shell.example/' }),
      makeEnrichmentRecord({ providerPlaceId: 'place-3', verifiedWebsite: 'https://dead.example/' }),
    ],
  );

  const fetchedUrls = [];
  const fetcher = async (url) => {
    fetchedUrls.push(url);
    if (url.includes('blocked.example')) {
      return {
        ok: false,
        reason: 'http_status',
        httpStatus: 403,
        contentType: 'text/html',
        finalUrl: url,
      };
    }
    if (url.includes('shell.example')) {
      return {
        ok: true,
        finalUrl: url,
        httpStatus: 200,
        contentType: 'text/html',
        body: '<html><head><title>App</title></head><body><div id="root"></div><a href="/contact">Contact</a></body></html>',
        truncated: false,
      };
    }
    return {
      ok: false,
      reason: 'dns_not_found',
      httpStatus: null,
      contentType: null,
      finalUrl: null,
    };
  };

  try {
    const result = await harvestCheckpoint({ checkpoint, delayMs: 0, fetcher });
    assert.deepEqual(fetchedUrls, [
      'https://blocked.example/',
      'https://shell.example/',
      'https://dead.example/',
    ]);
    assert.equal(result.summary.processed, 3);
    assert.equal(result.summary.pagesAttempted, 3);
    assert.equal(result.summary.pagesOk, 0);
    assert.deepEqual(result.summary.countsByStatus, {
      ok: 0,
      blocked: 1,
      js_shell: 1,
      fetch_error: 1,
    });

    const byId = Object.fromEntries(result.records.map((r) => [r.providerPlaceId, r]));
    assert.equal(byId['place-1'].harvestStatus, 'blocked');
    assert.equal(byId['place-1'].errorReason, 'http_403');
    assert.equal(byId['place-2'].harvestStatus, 'js_shell');
    assert.equal(byId['place-2'].errorReason, 'js_shell');
    assert.equal(byId['place-3'].harvestStatus, 'fetch_error');
    assert.equal(byId['place-3'].errorReason, 'dns_not_found');

    const pages = getWebsitePages({ checkpoint, providerPlaceIds: ['place-3'] });
    assert.equal(pages.places[0].pages[0].finalUrl, null);
    assert.equal(pages.places[0].pages[0].cleanText, '');
  } finally {
    cleanup();
  }
});

test('harvestCheckpoint enforces maxPlaces and maxPagesPerSite limits', async () => {
  const { checkpoint, cleanup } = createCheckpointWithPlaces(
    [
      { id: 'place-1', name: 'One', coordinate: INSIDE_COORD, website: 'https://one.example' },
      { id: 'place-2', name: 'Two', coordinate: INSIDE_COORD, website: 'https://two.example' },
    ],
    [
      makeEnrichmentRecord({ providerPlaceId: 'place-1', verifiedWebsite: 'https://one.example/' }),
      makeEnrichmentRecord({ providerPlaceId: 'place-2', verifiedWebsite: 'https://two.example/' }),
    ],
  );

  const fetched = [];
  const fetcher = async (url) => {
    fetched.push(url);
    return {
      ok: true,
      finalUrl: url,
      httpStatus: 200,
      contentType: 'text/html',
      body: '<html><head><title>Site</title></head><body><nav><a href="/contact">Contact</a><a href="/services">Services</a><a href="/about">About</a></nav><main>Real business content with enough words to pass js shell detection easily.</main></body></html>',
      truncated: false,
    };
  };

  try {
    const result = await harvestCheckpoint({
      checkpoint,
      maxPlaces: 1,
      maxPagesPerSite: 2,
      delayMs: 0,
      fetcher,
    });
    assert.equal(result.summary.processed, 1);
    assert.equal(result.summary.pagesAttempted, 2);
    assert.equal(result.summary.stoppedByLimit, 'max_places');
    assert.equal(fetched.length, 2);
    assert.equal(fetched[0], 'https://one.example/');
  } finally {
    cleanup();
  }
});

test('harvestCheckpoint clamps per-page timeoutMs to remaining activeMs and commits partial ok site on mid-site activeMs expiry', async () => {
  const { checkpoint, cleanup } = createCheckpointWithPlaces(
    [
      { id: 'place-1', name: 'One', coordinate: INSIDE_COORD, website: 'https://one.example' },
      { id: 'place-2', name: 'Two', coordinate: INSIDE_COORD, website: 'https://two.example' },
    ],
    [
      makeEnrichmentRecord({ providerPlaceId: 'place-1', verifiedWebsite: 'https://one.example/' }),
      makeEnrichmentRecord({ providerPlaceId: 'place-2', verifiedWebsite: 'https://two.example/' }),
    ],
  );

  let clock = 1000;
  const observedTimeouts = [];
  const fetcher = async (url, options) => {
    observedTimeouts.push(options?.timeoutMs);
    if (url === 'https://one.example/') {
      clock += 600;
      return {
        ok: true,
        finalUrl: url,
        httpStatus: 200,
        contentType: 'text/html',
        body: '<html><head><title>One</title></head><body><nav><a href="/contact">Contact</a><a href="/services">Services</a></nav><main>Contact info@one.example for service in San Francisco with full description text.</main></body></html>',
        truncated: false,
      };
    }
    // First subpage exhausts the remaining 400ms budget
    clock += 500;
    return {
      ok: true,
      finalUrl: url,
      httpStatus: 200,
      contentType: 'text/html',
      body: '<html><head><title>Contact</title></head><body><main>Call +1 415-555-0123 for appointments.</main></body></html>',
      truncated: false,
    };
  };

  try {
    const result = await harvestCheckpoint({
      checkpoint,
      activeMs: 1000,
      delayMs: 0,
      now: () => clock,
      fetcher,
    });

    assert.equal(result.summary.processed, 1);
    assert.equal(result.summary.pagesAttempted, 2);
    assert.equal(result.summary.pagesOk, 2);
    assert.equal(result.summary.stoppedByLimit, 'active_ms');
    assert.deepEqual(observedTimeouts, [1000, 400]);

    assert.equal(result.records.length, 1);
    assert.equal(result.records[0].harvestStatus, 'ok');
    assert.deepEqual(result.records[0].emails, ['info@one.example']);
    assert.deepEqual(result.records[0].phones, ['+1 415-555-0123']);

    const persisted = readOnlyCheckpointSnapshot(checkpoint).placeHarvest;
    assert.ok(persisted['place-1']);
    assert.equal(persisted['place-2'], undefined);
  } finally {
    cleanup();
  }
});

// --- getWebsitePages validation & projection ---

test('getWebsitePages validates options and projects includeText, maxCharsPerPage, unknown IDs, and homepage-first ordering', () => {
  const { checkpoint, cleanup } = createCheckpointWithPlaces([
    { id: 'place-1', name: 'Acme', coordinate: INSIDE_COORD, website: 'https://acme.example' },
  ]);
  try {
    assert.throws(() => getWebsitePages({ checkpoint: '', providerPlaceIds: ['place-1'] }), /checkpoint/i);
    assert.throws(() => getWebsitePages({ checkpoint, providerPlaceIds: [] }), /providerPlaceIds/i);
    assert.throws(
      () =>
        getWebsitePages({
          checkpoint,
          providerPlaceIds: Array.from({ length: 21 }, (_, i) => `p-${i}`),
        }),
      /providerPlaceIds/i,
    );
    assert.throws(() => getWebsitePages({ checkpoint, providerPlaceIds: [''] }), /providerPlaceIds/i);
    assert.throws(
      () => getWebsitePages({ checkpoint, providerPlaceIds: ['place-1'], maxCharsPerPage: 0 }),
      /maxCharsPerPage/i,
    );
    assert.throws(
      () => getWebsitePages({ checkpoint, providerPlaceIds: ['place-1'], maxCharsPerPage: 5001 }),
      /maxCharsPerPage/i,
    );

    const rec = makeHarvestRecord({ pagesAttempted: 3, pagesOk: 3 });
    const home = makePageRecord({
      normalizedUrl: 'https://acme.example/',
      isHomepage: true,
      bucket: 'homepage',
      cleanText: 'ABCDEFGHIJ',
    });
    const subB = makePageRecord({
      normalizedUrl: 'https://acme.example/services',
      finalUrl: 'https://acme.example/services',
      isHomepage: false,
      bucket: 'offering',
      cleanText: '12345',
    });
    const subA = makePageRecord({
      normalizedUrl: 'https://acme.example/about',
      finalUrl: 'https://acme.example/about',
      isHomepage: false,
      bucket: 'prospect',
      cleanText: 'XYZ',
    });

    const handle = DurableState.openForEnrichment(checkpoint);
    try {
      handle.upsertPlaceHarvest(rec, [subB, subA, home]);
      handle.releaseOwner();
    } finally {
      handle.close();
    }

    const truncated = getWebsitePages({
      checkpoint,
      providerPlaceIds: ['unknown-id', 'place-1', 'unknown-id'],
      includeText: true,
      maxCharsPerPage: 5,
    });
    assert.equal(truncated.checkpoint, checkpoint);
    assert.equal(truncated.includeText, true);
    assert.equal(truncated.maxCharsPerPage, 5);
    assert.equal(truncated.places.length, 2);
    assert.deepEqual(truncated.places[0], {
      providerPlaceId: 'unknown-id',
      harvest: null,
      pages: [],
    });
    assert.equal(truncated.places[1].providerPlaceId, 'place-1');
    assert.deepEqual(truncated.places[1].harvest, rec);
    assert.deepEqual(
      truncated.places[1].pages.map((p) => p.normalizedUrl),
      [
        'https://acme.example/',
        'https://acme.example/about',
        'https://acme.example/services',
      ],
    );
    assert.equal(truncated.places[1].pages[0].cleanText, 'ABCDE');
    assert.equal(truncated.places[1].pages[0].cleanTextTruncated, true);
    assert.equal(truncated.places[1].pages[1].cleanText, 'XYZ');
    assert.equal(truncated.places[1].pages[1].cleanTextTruncated, false);
    assert.equal(truncated.places[1].pages[2].cleanText, '12345');
    assert.equal(truncated.places[1].pages[2].cleanTextTruncated, false);

    const noText = getWebsitePages({
      checkpoint,
      providerPlaceIds: ['place-1'],
      includeText: false,
    });
    assert.equal(noText.includeText, false);
    assert.equal(noText.maxCharsPerPage, 5000);
    for (const page of noText.places[0].pages) {
      assert.equal(page.cleanText, null);
      assert.equal(page.cleanTextTruncated, false);
    }
  } finally {
    cleanup();
  }
});
