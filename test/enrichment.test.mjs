import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DurableState,
  readOnlyCheckpointSnapshot,
} from '../dist/durable-state.js';
import {
  admitNextCell,
  applyDiscoveryResult,
  createTraversal,
  dispatchSubmission,
  enrichCheckpoint,
  listWebsiteCandidates,
  observeKnownId,
  previewEnrich,
  recordWebsiteEvidence,
  reserveSubmission,
  validateGeometry,
} from '../dist/index.js';

const FIXTURE_IDENTITY = 'a'.repeat(64);
const GEOMETRY = validateGeometry({
  seed: { latitude: 37.7749, longitude: -122.4194 },
  spacing: 1000,
  area: { type: 'radius', radius: 2000 },
});
const INSIDE_COORD = { latitude: 37.7749, longitude: -122.4194 };
const OUTSIDE_COORD = { latitude: 37.9, longitude: -122.4194 };

function createCheckpointWithPlaces(candidates, persistedEnrichment = []) {
  const dir = mkdtempSync(join(tmpdir(), 'crawler-enrich-'));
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

function makeEnrichmentRecord(overrides) {
  return {
    providerPlaceId: 'place-1',
    websiteStatus: 'own_website',
    websiteEvidenceSource: 'http_verify',
    candidateUrl: 'https://example.com',
    verifiedWebsite: 'https://example.com/',
    httpStatus: 200,
    httpReason: 'ok',
    pageTitle: 'Example',
    note: null,
    checkedAt: '2026-12-19T00:00:00.000Z',
    ...overrides,
  };
}

function makeVerifyResult(overrides = {}) {
  return {
    websiteStatus: 'own_website',
    websiteEvidenceSource: 'http_verify',
    verifiedWebsite: 'https://example.com/',
    httpStatus: 200,
    httpReason: 'ok',
    pageTitle: 'Example Site',
    ...overrides,
  };
}

test('previewEnrich fails closed when verifyHttp !== true or limits are invalid', () => {
  const { checkpoint, cleanup } = createCheckpointWithPlaces([
    { id: 'place-1', name: 'One', coordinate: INSIDE_COORD, website: 'https://one.example' },
  ]);
  try {
    assert.throws(() => previewEnrich({ checkpoint }), /verifyHttp/i);
    assert.throws(() => previewEnrich({ checkpoint, verifyHttp: false }), /verifyHttp/i);
    assert.throws(() => previewEnrich({ checkpoint, verifyHttp: true, maxPlaces: 0 }), /maxPlaces/i);
    assert.throws(() => previewEnrich({ checkpoint, verifyHttp: true, maxPlaces: 1.5 }), /maxPlaces/i);
    assert.throws(() => previewEnrich({ checkpoint, verifyHttp: true, activeMs: 0 }), /activeMs/i);
    assert.throws(() => previewEnrich({ checkpoint, verifyHttp: true, activeMs: -5 }), /activeMs/i);
    assert.throws(() => previewEnrich({ checkpoint, verifyHttp: true, activeMs: Number.NaN }), /activeMs/i);
  } finally {
    cleanup();
  }
});

test('previewEnrich is read-only, deduplicates, applies mutually exclusive Stage 1 skip order, and returns exact shape', () => {
  const { checkpoint, cleanup } = createCheckpointWithPlaces(
    [
      // Duplicate observations for place-eligible: first has no website, second has website
      { id: 'place-eligible', name: 'Eligible', coordinate: INSIDE_COORD },
      { id: 'place-eligible', name: 'Eligible', coordinate: INSIDE_COORD, website: 'https://eligible.example' },
      // Already ascertained own_website
      { id: 'place-own', name: 'Own', coordinate: INSIDE_COORD, website: 'https://own.example' },
      // Persisted no_website_found (even with a website present, rule 2 beats rule 3/4)
      { id: 'place-none-persisted', name: 'None Persisted', coordinate: INSIDE_COORD },
      // Persisted social_or_directory
      { id: 'place-social', name: 'Social', coordinate: INSIDE_COORD, website: 'https://facebook.com/biz' },
      // Persisted broken_or_parked
      { id: 'place-broken', name: 'Broken', coordinate: INSIDE_COORD, website: 'https://broken.example' },
      // Persisted unverified from http_verify -> skippedAlreadyChecked
      { id: 'place-http-unv', name: 'Http Unv', coordinate: INSIDE_COORD, website: 'https://waf.example' },
      // Persisted unverified from host_web_search -> skippedAlreadyChecked
      { id: 'place-host-unv', name: 'Host Unv', coordinate: INSIDE_COORD, website: 'https://host.example' },
      // No website in Maps (and has webResults which must NOT make it eligible)
      {
        id: 'place-no-site',
        name: 'No Site',
        coordinate: INSIDE_COORD,
        webResults: [{ link: 'https://webresult.example', title: 'Result' }],
      },
      // Persisted unverified from maps_discovery with website -> eligible
      { id: 'place-maps-unv', name: 'Maps Unv', coordinate: INSIDE_COORD, website: 'https://maps-unv.example' },
    ],
    [
      makeEnrichmentRecord({ providerPlaceId: 'place-own', websiteStatus: 'own_website' }),
      makeEnrichmentRecord({
        providerPlaceId: 'place-none-persisted',
        websiteStatus: 'no_website_found',
        websiteEvidenceSource: 'host_web_search',
        candidateUrl: null,
        verifiedWebsite: null,
        httpStatus: null,
        httpReason: null,
        pageTitle: null,
      }),
      makeEnrichmentRecord({
        providerPlaceId: 'place-social',
        websiteStatus: 'social_or_directory',
        websiteEvidenceSource: 'maps_discovery',
        verifiedWebsite: null,
        httpStatus: null,
        httpReason: 'social_or_directory',
        pageTitle: null,
      }),
      makeEnrichmentRecord({
        providerPlaceId: 'place-broken',
        websiteStatus: 'broken_or_parked',
        websiteEvidenceSource: 'http_verify',
        verifiedWebsite: null,
        httpStatus: 404,
        httpReason: 'http_404',
        pageTitle: null,
      }),
      makeEnrichmentRecord({
        providerPlaceId: 'place-http-unv',
        websiteStatus: 'unverified',
        websiteEvidenceSource: 'http_verify',
        verifiedWebsite: null,
        httpStatus: 403,
        httpReason: 'waf_challenge',
        pageTitle: null,
      }),
      makeEnrichmentRecord({
        providerPlaceId: 'place-host-unv',
        websiteStatus: 'unverified',
        websiteEvidenceSource: 'host_web_search',
        verifiedWebsite: null,
        httpStatus: null,
        httpReason: 'not_verified',
        pageTitle: null,
      }),
      makeEnrichmentRecord({
        providerPlaceId: 'place-maps-unv',
        websiteStatus: 'unverified',
        websiteEvidenceSource: 'maps_discovery',
        verifiedWebsite: null,
        httpStatus: null,
        httpReason: null,
        pageTitle: null,
      }),
    ],
  );

  try {
    const beforeMtime = statSync(checkpoint).mtimeMs;
    const preview = previewEnrich({ checkpoint, verifyHttp: true });
    const afterMtime = statSync(checkpoint).mtimeMs;
    const snap = readOnlyCheckpointSnapshot(checkpoint);

    assert.equal(afterMtime, beforeMtime);
    assert.equal(snap.ownerPid, null);
    assert.equal(preview.kind, 'enrich_preview');
    assert.equal(preview.checkpoint, checkpoint);
    assert.deepEqual(preview.stages, { verifyHttp: true, webSearch: false });
    assert.deepEqual(preview.filters, { insideOnly: false });
    assert.deepEqual(preview.limits, { maxPlaces: null, activeMs: null });
    assert.deepEqual(preview.targets, {
      totalUniquePlaces: 9,
      eligiblePlaces: 2,
      alreadyAscertained: 1,
      skippedNoWebsite: 1,
      skippedAlreadyChecked: 5,
      willProcess: 2,
      skippedByLimit: 0,
    });
    assert.equal(
      preview.targets.totalUniquePlaces,
      preview.targets.eligiblePlaces +
        preview.targets.alreadyAscertained +
        preview.targets.skippedAlreadyChecked +
        preview.targets.skippedNoWebsite,
    );
    assert.equal(preview.estimate.currency, 'USD');
    assert.equal(preview.estimate.estimatedMaxAmount, 0);
    assert.equal(typeof preview.estimate.note, 'string');
    assert.ok(preview.estimate.note.length > 0);
  } finally {
    cleanup();
  }
});

test('previewEnrich respects insideOnly filter and computes willProcess/skippedByLimit with limits', () => {
  const { checkpoint, cleanup } = createCheckpointWithPlaces([
    { id: 'place-1', name: 'In 1', coordinate: INSIDE_COORD, website: 'https://in1.example' },
    { id: 'place-2', name: 'In 2', coordinate: INSIDE_COORD, website: 'https://in2.example' },
    { id: 'place-3', name: 'In 3', coordinate: INSIDE_COORD, website: 'https://in3.example' },
    { id: 'place-4', name: 'Out 1', coordinate: OUTSIDE_COORD, website: 'https://out1.example' },
  ]);

  try {
    const preview = previewEnrich({
      checkpoint,
      verifyHttp: true,
      insideOnly: true,
      maxPlaces: 2,
      activeMs: 5000,
    });

    assert.deepEqual(preview.filters, { insideOnly: true });
    assert.deepEqual(preview.limits, { maxPlaces: 2, activeMs: 5000 });
    assert.deepEqual(preview.targets, {
      totalUniquePlaces: 3,
      eligiblePlaces: 3,
      alreadyAscertained: 0,
      skippedNoWebsite: 0,
      skippedAlreadyChecked: 0,
      willProcess: 2,
      skippedByLimit: 1,
    });
  } finally {
    cleanup();
  }
});

test('enrichCheckpoint fails closed when verifyHttp !== true or limits are invalid before locking', async () => {
  const { checkpoint, cleanup } = createCheckpointWithPlaces([
    { id: 'place-1', name: 'One', coordinate: INSIDE_COORD, website: 'https://one.example' },
  ]);

  try {
    await assert.rejects(() => enrichCheckpoint({ checkpoint }), /verifyHttp/i);
    await assert.rejects(() => enrichCheckpoint({ checkpoint, verifyHttp: false }), /verifyHttp/i);
    await assert.rejects(
      () => enrichCheckpoint({ checkpoint, verifyHttp: true, maxPlaces: 0 }),
      /maxPlaces/i,
    );
    await assert.rejects(
      () => enrichCheckpoint({ checkpoint, verifyHttp: true, activeMs: -1 }),
      /activeMs/i,
    );
    const snap = readOnlyCheckpointSnapshot(checkpoint);
    assert.equal(snap.ownerPid, null);
  } finally {
    cleanup();
  }
});

test('enrichCheckpoint deduplicates, verifies only Maps website (never webResults), persists records, releases owner before status, and returns exact summary', async () => {
  const { checkpoint, cleanup } = createCheckpointWithPlaces([
    { id: 'place-b', name: 'B', coordinate: INSIDE_COORD, website: 'https://b.example' },
    { id: 'place-a', name: 'A obs1', coordinate: INSIDE_COORD },
    { id: 'place-a', name: 'A obs2', coordinate: INSIDE_COORD, website: 'https://a.example' },
    {
      id: 'place-c',
      name: 'C no website',
      coordinate: INSIDE_COORD,
      webResults: [{ link: 'https://should-not-be-verified.example', title: 'Web Result' }],
    },
  ]);

  const verifiedUrls = [];
  let clock = 1_700_000_000_000;
  const now = () => {
    clock += 1000;
    return clock;
  };

  try {
    const result = await enrichCheckpoint({
      checkpoint,
      verifyHttp: true,
      now,
      verifier: async (url) => {
        verifiedUrls.push(url);
        if (url === 'https://a.example') {
          return makeVerifyResult({
            websiteStatus: 'own_website',
            verifiedWebsite: 'https://a.example/',
            httpStatus: 200,
            httpReason: 'ok',
            pageTitle: 'Site A',
          });
        }
        return makeVerifyResult({
          websiteStatus: 'broken_or_parked',
          verifiedWebsite: null,
          httpStatus: 404,
          httpReason: 'http_404',
          pageTitle: null,
        });
      },
    });

    assert.deepEqual(verifiedUrls, ['https://a.example', 'https://b.example']);
    assert.deepEqual(result.summary, {
      processed: 2,
      skippedAlreadyAscertained: 0,
      skippedNoWebsite: 1,
      skippedAlreadyChecked: 0,
      stoppedByLimit: 'none',
      countsByStatus: {
        own_website: 1,
        social_or_directory: 0,
        broken_or_parked: 1,
        no_website_found: 0,
        unverified: 0,
      },
    });
    assert.equal(result.records.length, 2);
    assert.equal(result.records[0].providerPlaceId, 'place-a');
    assert.equal(result.records[0].websiteEvidenceSource, 'http_verify');
    assert.equal(result.records[0].candidateUrl, 'https://a.example');
    assert.equal(result.records[0].note, null);
    assert.equal(result.records[1].providerPlaceId, 'place-b');
    assert.equal(result.records[1].websiteStatus, 'broken_or_parked');

    // Status was projected after releaseOwner() -> not potentially_interrupted
    assert.equal(result.status.state, 'idle');

    // Persisted durably and owner released
    const snap = readOnlyCheckpointSnapshot(checkpoint);
    assert.equal(snap.ownerPid, null);
    assert.deepEqual(Object.keys(snap.placeEnrichment).sort(), ['place-a', 'place-b']);
  } finally {
    cleanup();
  }
});

test('enrichCheckpoint advances past Place 1 after Place 1 settles as social_or_directory, broken_or_parked, or http_verify unverified across maxPlaces=1 runs', async () => {
  const { checkpoint, cleanup } = createCheckpointWithPlaces([
    { id: 'place-1', name: 'P1', coordinate: INSIDE_COORD, website: 'https://facebook.com/p1' },
    { id: 'place-2', name: 'P2', coordinate: INSIDE_COORD, website: 'https://broken.example' },
    { id: 'place-3', name: 'P3', coordinate: INSIDE_COORD, website: 'https://waf.example' },
    { id: 'place-4', name: 'P4', coordinate: INSIDE_COORD, website: 'https://good.example' },
  ]);

  const outcomes = {
    'https://facebook.com/p1': makeVerifyResult({
      websiteStatus: 'social_or_directory',
      verifiedWebsite: null,
      httpStatus: null,
      httpReason: 'social_or_directory',
      pageTitle: null,
    }),
    'https://broken.example': makeVerifyResult({
      websiteStatus: 'broken_or_parked',
      verifiedWebsite: null,
      httpStatus: 404,
      httpReason: 'http_404',
      pageTitle: null,
    }),
    'https://waf.example': makeVerifyResult({
      websiteStatus: 'unverified',
      verifiedWebsite: null,
      httpStatus: 403,
      httpReason: 'waf_challenge',
      pageTitle: null,
    }),
    'https://good.example': makeVerifyResult({
      websiteStatus: 'own_website',
      verifiedWebsite: 'https://good.example/',
      httpStatus: 200,
      httpReason: 'ok',
      pageTitle: 'Good',
    }),
  };

  try {
    const visited = [];
    const verifier = async (url) => {
      visited.push(url);
      return outcomes[url];
    };

    const r1 = await enrichCheckpoint({ checkpoint, verifyHttp: true, maxPlaces: 1, verifier });
    assert.equal(r1.records.length, 1);
    assert.equal(r1.records[0].providerPlaceId, 'place-1');
    assert.equal(r1.summary.stoppedByLimit, 'max_places');

    const r2 = await enrichCheckpoint({ checkpoint, verifyHttp: true, maxPlaces: 1, verifier });
    assert.equal(r2.records.length, 1);
    assert.equal(r2.records[0].providerPlaceId, 'place-2');
    assert.equal(r2.summary.skippedAlreadyChecked, 1);
    assert.equal(r2.summary.stoppedByLimit, 'max_places');

    const r3 = await enrichCheckpoint({ checkpoint, verifyHttp: true, maxPlaces: 1, verifier });
    assert.equal(r3.records.length, 1);
    assert.equal(r3.records[0].providerPlaceId, 'place-3');
    assert.equal(r3.summary.skippedAlreadyChecked, 2);
    assert.equal(r3.summary.stoppedByLimit, 'max_places');

    const r4 = await enrichCheckpoint({ checkpoint, verifyHttp: true, maxPlaces: 1, verifier });
    assert.equal(r4.records.length, 1);
    assert.equal(r4.records[0].providerPlaceId, 'place-4');
    assert.equal(r4.summary.skippedAlreadyChecked, 3);
    assert.equal(r4.summary.stoppedByLimit, 'none');

    assert.deepEqual(visited, [
      'https://facebook.com/p1',
      'https://broken.example',
      'https://waf.example',
      'https://good.example',
    ]);
  } finally {
    cleanup();
  }
});

test('enrichCheckpoint never overwrites persisted no_website_found or host_web_search unverified entries', async () => {
  const noSiteRecord = makeEnrichmentRecord({
    providerPlaceId: 'place-1',
    websiteStatus: 'no_website_found',
    websiteEvidenceSource: 'host_web_search',
    candidateUrl: null,
    verifiedWebsite: null,
    httpStatus: null,
    httpReason: null,
    pageTitle: null,
    note: 'confirmed no site',
  });
  const hostUnverifiedRecord = makeEnrichmentRecord({
    providerPlaceId: 'place-2',
    websiteStatus: 'unverified',
    websiteEvidenceSource: 'host_web_search',
    candidateUrl: 'https://candidate.example',
    verifiedWebsite: null,
    httpStatus: null,
    httpReason: 'not_verified',
    pageTitle: null,
    note: 'unverified host search',
  });

  const { checkpoint, cleanup } = createCheckpointWithPlaces(
    [
      { id: 'place-1', name: 'P1', coordinate: INSIDE_COORD, website: 'https://p1.example' },
      { id: 'place-2', name: 'P2', coordinate: INSIDE_COORD, website: 'https://p2.example' },
      { id: 'place-3', name: 'P3', coordinate: INSIDE_COORD, website: 'https://p3.example' },
    ],
    [noSiteRecord, hostUnverifiedRecord],
  );

  const visited = [];
  try {
    const result = await enrichCheckpoint({
      checkpoint,
      verifyHttp: true,
      verifier: async (url) => {
        visited.push(url);
        return makeVerifyResult({ verifiedWebsite: `${url}/` });
      },
    });

    assert.deepEqual(visited, ['https://p3.example']);
    assert.equal(result.summary.processed, 1);
    assert.equal(result.summary.skippedAlreadyChecked, 2);

    const snap = readOnlyCheckpointSnapshot(checkpoint);
    assert.deepEqual(snap.placeEnrichment['place-1'], noSiteRecord);
    assert.deepEqual(snap.placeEnrichment['place-2'], hostUnverifiedRecord);
    assert.equal(snap.placeEnrichment['place-3'].websiteStatus, 'own_website');
  } finally {
    cleanup();
  }
});

test('enrichCheckpoint enforces activeMs bound and sets stoppedByLimit to active_ms', async () => {
  const { checkpoint, cleanup } = createCheckpointWithPlaces([
    { id: 'place-1', name: 'P1', coordinate: INSIDE_COORD, website: 'https://p1.example' },
    { id: 'place-2', name: 'P2', coordinate: INSIDE_COORD, website: 'https://p2.example' },
  ]);

  let clock = 1000;
  try {
    const result = await enrichCheckpoint({
      checkpoint,
      verifyHttp: true,
      activeMs: 500,
      now: () => clock,
      verifier: async (url) => {
        clock += 600;
        return makeVerifyResult({ verifiedWebsite: `${url}/` });
      },
    });

    assert.equal(result.summary.processed, 1);
    assert.equal(result.summary.stoppedByLimit, 'active_ms');
    assert.equal(result.records[0].providerPlaceId, 'place-1');
  } finally {
    cleanup();
  }
});

test('enrichCheckpoint persists each place durably as it completes so interruption after place 1 resumes cleanly on place 2', async () => {
  const { checkpoint, cleanup } = createCheckpointWithPlaces([
    { id: 'place-1', name: 'P1', coordinate: INSIDE_COORD, website: 'https://p1.example' },
    { id: 'place-2', name: 'P2', coordinate: INSIDE_COORD, website: 'https://p2.example' },
  ]);

  try {
    await assert.rejects(
      () =>
        enrichCheckpoint({
          checkpoint,
          verifyHttp: true,
          verifier: async (url) => {
            if (url === 'https://p2.example') {
              throw new Error('simulated crash on place 2');
            }
            return makeVerifyResult({ verifiedWebsite: 'https://p1.example/' });
          },
        }),
      /simulated crash on place 2/,
    );

    const midSnap = readOnlyCheckpointSnapshot(checkpoint);
    assert.equal(midSnap.ownerPid, null);
    assert.equal(midSnap.placeEnrichment['place-1'].websiteStatus, 'own_website');
    assert.equal(midSnap.placeEnrichment['place-2'], undefined);

    const visitedOnResume = [];
    const resumed = await enrichCheckpoint({
      checkpoint,
      verifyHttp: true,
      verifier: async (url) => {
        visitedOnResume.push(url);
        return makeVerifyResult({ verifiedWebsite: 'https://p2.example/' });
      },
    });

    assert.deepEqual(visitedOnResume, ['https://p2.example']);
    assert.equal(resumed.summary.processed, 1);
    assert.equal(resumed.summary.skippedAlreadyAscertained, 1);
    assert.equal(resumed.records[0].providerPlaceId, 'place-2');
  } finally {
    cleanup();
  }
});

test('enrichCheckpoint respects insideOnly filter', async () => {
  const { checkpoint, cleanup } = createCheckpointWithPlaces([
    { id: 'place-in', name: 'In', coordinate: INSIDE_COORD, website: 'https://in.example' },
    { id: 'place-out', name: 'Out', coordinate: OUTSIDE_COORD, website: 'https://out.example' },
  ]);

  const visited = [];
  try {
    const result = await enrichCheckpoint({
      checkpoint,
      verifyHttp: true,
      insideOnly: true,
      verifier: async (url) => {
        visited.push(url);
        return makeVerifyResult({ verifiedWebsite: `${url}/` });
      },
    });

    assert.deepEqual(visited, ['https://in.example']);
    assert.equal(result.summary.processed, 1);
    assert.equal(result.records[0].providerPlaceId, 'place-in');
  } finally {
    cleanup();
  }
});

test('listWebsiteCandidates is read-only, deduplicates, excludes own_website and no_website_found, sorts deterministically, and returns candidate fields with suggestedQuery', () => {
  const { checkpoint, cleanup } = createCheckpointWithPlaces(
    [
      { id: 'place-c', name: 'Cafe C', address: '300 Oak Ave', phoneNumber: '+1-555-0003', cid: '333', coordinate: INSIDE_COORD },
      { id: 'place-a', name: 'Alpha', coordinate: INSIDE_COORD },
      {
        id: 'place-a',
        name: 'Alpha Duplicate',
        address: '100 Main St',
        phoneNumber: '+1-555-0001',
        cid: '111',
        website: 'https://facebook.com/alpha',
        coordinate: INSIDE_COORD,
      },
      { id: 'place-own', name: 'Own Biz', coordinate: INSIDE_COORD, website: 'https://own.example' },
      { id: 'place-none', name: 'No Site Biz', coordinate: INSIDE_COORD },
      { id: 'place-b', name: 'Beta', address: '200 Pine St', coordinate: INSIDE_COORD, website: 'https://beta.example' },
    ],
    [
      makeEnrichmentRecord({ providerPlaceId: 'place-own', websiteStatus: 'own_website' }),
      makeEnrichmentRecord({
        providerPlaceId: 'place-none',
        websiteStatus: 'no_website_found',
        websiteEvidenceSource: 'host_web_search',
        candidateUrl: null,
        verifiedWebsite: null,
        httpStatus: null,
        httpReason: null,
        pageTitle: null,
      }),
      makeEnrichmentRecord({
        providerPlaceId: 'place-b',
        websiteStatus: 'broken_or_parked',
        websiteEvidenceSource: 'http_verify',
        verifiedWebsite: null,
        httpStatus: 404,
        httpReason: 'http_404',
        pageTitle: null,
      }),
    ],
  );

  try {
    const beforeMtime = statSync(checkpoint).mtimeMs;
    const result = listWebsiteCandidates({ checkpoint });
    const afterMtime = statSync(checkpoint).mtimeMs;

    assert.equal(afterMtime, beforeMtime);
    assert.equal(result.totalEligible, 3);
    assert.equal(result.returnedCount, 3);
    assert.deepEqual(
      result.candidates.map((c) => c.providerPlaceId),
      ['place-a', 'place-b', 'place-c'],
    );

    const [a, b, c] = result.candidates;
    // place-a: first-non-null metadata across observations, baseline classified as social_or_directory
    assert.equal(a.name, 'Alpha');
    assert.equal(a.address, '100 Main St');
    assert.equal(a.phoneNumber, '+1-555-0001');
    assert.equal(a.cid, '111');
    assert.equal(a.website, 'https://facebook.com/alpha');
    assert.equal(a.websiteStatus, 'social_or_directory');
    assert.equal(a.websiteEvidenceSource, 'maps_discovery');
    assert.match(a.suggestedQuery, /Alpha/);
    assert.match(a.suggestedQuery, /100 Main St/);

    // place-b: uses persisted placeEnrichment status/source
    assert.equal(b.websiteStatus, 'broken_or_parked');
    assert.equal(b.websiteEvidenceSource, 'http_verify');

    // place-c: no website -> baseline unverified / none
    assert.equal(c.website, null);
    assert.equal(c.websiteStatus, 'unverified');
    assert.equal(c.websiteEvidenceSource, 'none');
    assert.match(c.suggestedQuery, /Cafe C/);
  } finally {
    cleanup();
  }
});

test('listWebsiteCandidates defaults maxPlaces to 20, supports custom maxPlaces and insideOnly, and rejects invalid maxPlaces', () => {
  const candidates = [];
  for (let i = 1; i <= 25; i += 1) {
    candidates.push({
      id: `place-${String(i).padStart(2, '0')}`,
      name: `Place ${i}`,
      coordinate: i <= 22 ? INSIDE_COORD : OUTSIDE_COORD,
    });
  }
  const { checkpoint, cleanup } = createCheckpointWithPlaces(candidates);

  try {
    const defaultResult = listWebsiteCandidates({ checkpoint });
    assert.equal(defaultResult.totalEligible, 25);
    assert.equal(defaultResult.returnedCount, 20);
    assert.equal(defaultResult.candidates.length, 20);

    const cappedInside = listWebsiteCandidates({ checkpoint, insideOnly: true, maxPlaces: 5 });
    assert.equal(cappedInside.totalEligible, 22);
    assert.equal(cappedInside.returnedCount, 5);
    assert.deepEqual(
      cappedInside.candidates.map((c) => c.providerPlaceId),
      ['place-01', 'place-02', 'place-03', 'place-04', 'place-05'],
    );

    assert.throws(() => listWebsiteCandidates({ checkpoint, maxPlaces: 0 }), /maxPlaces/i);
    assert.throws(() => listWebsiteCandidates({ checkpoint, maxPlaces: -2 }), /maxPlaces/i);
    assert.throws(() => listWebsiteCandidates({ checkpoint, maxPlaces: 2.5 }), /maxPlaces/i);
  } finally {
    cleanup();
  }
});

test('recordWebsiteEvidence rejects invalid batches fail-closed without writing partial records', async () => {
  const { checkpoint, cleanup } = createCheckpointWithPlaces([
    { id: 'place-1', name: 'P1', coordinate: INSIDE_COORD },
    { id: 'place-2', name: 'P2', coordinate: INSIDE_COORD },
  ]);

  try {
    await assert.rejects(() => recordWebsiteEvidence({ checkpoint, entries: [] }), /entries/i);
    await assert.rejects(
      () =>
        recordWebsiteEvidence({
          checkpoint,
          entries: [
            { providerPlaceId: 'place-1', verdict: 'no_website_found' },
            { providerPlaceId: 'place-1', verdict: 'unverified' },
          ],
        }),
      /duplicate/i,
    );
    await assert.rejects(
      () =>
        recordWebsiteEvidence({
          checkpoint,
          entries: [
            { providerPlaceId: 'place-1', verdict: 'no_website_found' },
            { providerPlaceId: 'unknown-id', verdict: 'no_website_found' },
          ],
        }),
      /unknown/i,
    );
    await assert.rejects(
      () =>
        recordWebsiteEvidence({
          checkpoint,
          entries: [{ providerPlaceId: 'place-1', verdict: 'candidate_url', url: '   ' }],
        }),
      /url/i,
    );
    await assert.rejects(
      () =>
        recordWebsiteEvidence({
          checkpoint,
          entries: [{ providerPlaceId: 'place-1', verdict: 'no_website_found', url: 'https://x.example' }],
        }),
      /url/i,
    );
    await assert.rejects(
      () =>
        recordWebsiteEvidence({
          checkpoint,
          entries: [{ providerPlaceId: 'place-1', verdict: 'unverified', url: 'https://x.example' }],
        }),
      /url/i,
    );

    // Zero partial writes and owner released
    const snap = readOnlyCheckpointSnapshot(checkpoint);
    assert.equal(snap.ownerPid, null);
    assert.deepEqual(snap.placeEnrichment, {});
  } finally {
    cleanup();
  }
});

test('recordWebsiteEvidence verdict candidate_url with verifyHttp: false classifies locally with host_web_search without calling verifier', async () => {
  const { checkpoint, cleanup } = createCheckpointWithPlaces([
    { id: 'place-1', name: 'P1', coordinate: INSIDE_COORD },
    { id: 'place-2', name: 'P2', coordinate: INSIDE_COORD },
    { id: 'place-3', name: 'P3', coordinate: INSIDE_COORD },
  ]);

  let verifierCalls = 0;
  const fixedNow = () => Date.parse('2026-12-19T12:00:00.000Z');

  try {
    const result = await recordWebsiteEvidence({
      checkpoint,
      verifyHttp: false,
      now: fixedNow,
      verifier: async () => {
        verifierCalls += 1;
        return makeVerifyResult();
      },
      entries: [
        { providerPlaceId: 'place-1', verdict: 'candidate_url', url: '  https://instagram.com/p1  ', note: '  social link  ' },
        { providerPlaceId: 'place-2', verdict: 'candidate_url', url: 'not-a-valid-url', note: '   ' },
        { providerPlaceId: 'place-3', verdict: 'candidate_url', url: 'https://p3.example' },
      ],
    });

    assert.equal(verifierCalls, 0);
    assert.equal(result.recorded, 3);
    assert.deepEqual(result.countsByStatus, {
      own_website: 0,
      social_or_directory: 1,
      broken_or_parked: 1,
      no_website_found: 0,
      unverified: 1,
    });

    assert.deepEqual(result.records[0], {
      providerPlaceId: 'place-1',
      websiteStatus: 'social_or_directory',
      websiteEvidenceSource: 'host_web_search',
      candidateUrl: 'https://instagram.com/p1',
      verifiedWebsite: null,
      httpStatus: null,
      httpReason: 'social_or_directory',
      pageTitle: null,
      note: 'social link',
      checkedAt: '2026-12-19T12:00:00.000Z',
    });
    assert.deepEqual(result.records[1], {
      providerPlaceId: 'place-2',
      websiteStatus: 'broken_or_parked',
      websiteEvidenceSource: 'host_web_search',
      candidateUrl: 'not-a-valid-url',
      verifiedWebsite: null,
      httpStatus: null,
      httpReason: 'invalid_url',
      pageTitle: null,
      note: null,
      checkedAt: '2026-12-19T12:00:00.000Z',
    });
    assert.deepEqual(result.records[2], {
      providerPlaceId: 'place-3',
      websiteStatus: 'unverified',
      websiteEvidenceSource: 'host_web_search',
      candidateUrl: 'https://p3.example',
      verifiedWebsite: null,
      httpStatus: null,
      httpReason: 'not_verified',
      pageTitle: null,
      note: null,
      checkedAt: '2026-12-19T12:00:00.000Z',
    });
  } finally {
    cleanup();
  }
});

test('recordWebsiteEvidence verdict candidate_url defaults verifyHttp to true, runs verifier, and persists with host_web_search', async () => {
  const { checkpoint, cleanup } = createCheckpointWithPlaces([
    { id: 'place-1', name: 'P1', coordinate: INSIDE_COORD },
  ]);

  const calledUrls = [];
  const fixedNow = () => Date.parse('2026-12-19T13:00:00.000Z');

  try {
    const result = await recordWebsiteEvidence({
      checkpoint,
      now: fixedNow,
      verifier: async (url) => {
        calledUrls.push(url);
        return makeVerifyResult({
          websiteStatus: 'own_website',
          verifiedWebsite: 'https://p1.example/home',
          httpStatus: 200,
          httpReason: 'ok',
          pageTitle: 'P1 Home',
        });
      },
      entries: [
        { providerPlaceId: 'place-1', verdict: 'candidate_url', url: ' https://p1.example ', note: 'found via web search' },
      ],
    });

    assert.deepEqual(calledUrls, ['https://p1.example']);
    assert.equal(result.recorded, 1);
    assert.deepEqual(result.countsByStatus, {
      own_website: 1,
      social_or_directory: 0,
      broken_or_parked: 0,
      no_website_found: 0,
      unverified: 0,
    });
    assert.deepEqual(result.records[0], {
      providerPlaceId: 'place-1',
      websiteStatus: 'own_website',
      websiteEvidenceSource: 'host_web_search',
      candidateUrl: 'https://p1.example',
      verifiedWebsite: 'https://p1.example/home',
      httpStatus: 200,
      httpReason: 'ok',
      pageTitle: 'P1 Home',
      note: 'found via web search',
      checkedAt: '2026-12-19T13:00:00.000Z',
    });
  } finally {
    cleanup();
  }
});

test('recordWebsiteEvidence persists no_website_found and unverified verdicts with normalized notes and exact return shape', async () => {
  const { checkpoint, cleanup } = createCheckpointWithPlaces([
    { id: 'place-1', name: 'P1', coordinate: INSIDE_COORD },
    { id: 'place-2', name: 'P2', coordinate: INSIDE_COORD },
  ]);

  const fixedNow = () => Date.parse('2026-12-19T14:00:00.000Z');

  try {
    const result = await recordWebsiteEvidence({
      checkpoint,
      now: fixedNow,
      entries: [
        { providerPlaceId: 'place-1', verdict: 'no_website_found', note: '  checked web search  ' },
        { providerPlaceId: 'place-2', verdict: 'unverified', note: '   ' },
      ],
    });

    assert.equal(result.recorded, 2);
    assert.deepEqual(result.countsByStatus, {
      own_website: 0,
      social_or_directory: 0,
      broken_or_parked: 0,
      no_website_found: 1,
      unverified: 1,
    });
    assert.deepEqual(result.records, [
      {
        providerPlaceId: 'place-1',
        websiteStatus: 'no_website_found',
        websiteEvidenceSource: 'host_web_search',
        candidateUrl: null,
        verifiedWebsite: null,
        httpStatus: null,
        httpReason: null,
        pageTitle: null,
        note: 'checked web search',
        checkedAt: '2026-12-19T14:00:00.000Z',
      },
      {
        providerPlaceId: 'place-2',
        websiteStatus: 'unverified',
        websiteEvidenceSource: 'host_web_search',
        candidateUrl: null,
        verifiedWebsite: null,
        httpStatus: null,
        httpReason: null,
        pageTitle: null,
        note: null,
        checkedAt: '2026-12-19T14:00:00.000Z',
      },
    ]);

    const snap = readOnlyCheckpointSnapshot(checkpoint);
    assert.equal(snap.ownerPid, null);
    assert.deepEqual(snap.placeEnrichment['place-1'], result.records[0]);
    assert.deepEqual(snap.placeEnrichment['place-2'], result.records[1]);
  } finally {
    cleanup();
  }
});
