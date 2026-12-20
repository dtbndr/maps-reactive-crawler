import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import {
  DurableState,
  readOnlyCheckpointSnapshot,
} from '../dist/durable-state.js';
import { previewProviderResume } from '../dist/provider-preview.js';
import { runSyntheticBrightData } from '../dist/durable-bright-data-submission.js';
import * as indexExports from '../dist/index.js';
import { SerpProviderError } from '../dist/serp-search.js';
import {
  admitNextCell,
  applyDiscoveryResult,
  cancel as cancelCheckpoint,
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

// ============================================================================
// Slice B: Two-Stage Enrichment Preview, Runner, and Candidate-List Alignment
// ============================================================================

const PROVIDER_BINDING_GB = {
  version: 2,
  mode: 'bright-data',
  keyword: 'cafe',
  country: 'GB',
  zoom: 15,
  limitPerInput: 20,
};

function createBoundCheckpointWithPlaces(candidates, binding, persistedEnrichment = []) {
  const dir = mkdtempSync(join(tmpdir(), 'crawler-enrich-b-'));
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

  DurableState.createBound(checkpoint, binding, state);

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

test('Slice B validation: rejects no stage (/verifyHttp/i), serpZone without webSearch, unsafe serpZone, and missing serpClient upfront before locking', async () => {
  const { checkpoint, cleanup } = createCheckpointWithPlaces([
    { id: 'place-1', name: 'One', coordinate: INSIDE_COORD, website: 'https://one.example' },
  ]);

  try {
    // Neither stage enabled
    assert.throws(() => previewEnrich({ checkpoint, verifyHttp: false, webSearch: false }), /verifyHttp/i);
    await assert.rejects(
      () => enrichCheckpoint({ checkpoint, verifyHttp: false, webSearch: false }),
      /verifyHttp/i,
    );

    // serpZone rejected when webSearch !== true
    assert.throws(
      () => previewEnrich({ checkpoint, verifyHttp: true, serpZone: 'my_serp_zone' }),
      /serpZone|webSearch/i,
    );
    await assert.rejects(
      () => enrichCheckpoint({ checkpoint, verifyHttp: true, serpZone: 'my_serp_zone' }),
      /serpZone|webSearch/i,
    );

    // Unsafe / blank serpZone rejected when webSearch === true
    assert.throws(
      () => previewEnrich({ checkpoint, webSearch: true, serpZone: '   ' }),
      /zone/i,
    );
    assert.throws(
      () => previewEnrich({ checkpoint, webSearch: true, serpZone: 'bad zone\n' }),
      /zone/i,
    );
    await assert.rejects(
      () =>
        enrichCheckpoint({
          checkpoint,
          webSearch: true,
          serpZone: 'bad zone',
          serpClient: { search: async () => ({}) },
        }),
      /zone/i,
    );

    // Missing serpClient rejected upfront BEFORE calling DurableState.openForEnrichment
    // Verify with a nonexistent checkpoint path so openForEnrichment would fail with ENOENT if reached
    await assert.rejects(
      () =>
        enrichCheckpoint({
          checkpoint: join(tmpdir(), 'nonexistent-checkpoint-never-opened.db'),
          webSearch: true,
        }),
      /serpClient/i,
    );
    const snap = readOnlyCheckpointSnapshot(checkpoint);
    assert.equal(snap.ownerPid, null);
  } finally {
    cleanup();
  }
});

test('Slice B previewEnrich({ webSearch: true }): read-only $1.50/CPM estimate, zero env reads, optional serpZone, standalone recommendation, and exact W1 shape preservation', () => {
  const { checkpoint, cleanup } = createCheckpointWithPlaces(
    [
      { id: 'place-unchecked-site', name: 'Unchecked', coordinate: INSIDE_COORD, website: 'https://unchecked.example' },
      { id: 'place-no-site', name: 'No Site', coordinate: INSIDE_COORD },
      { id: 'place-own', name: 'Own', coordinate: INSIDE_COORD, website: 'https://own.example' },
      { id: 'place-none', name: 'None', coordinate: INSIDE_COORD },
      { id: 'place-serp-done', name: 'Serp Done', coordinate: INSIDE_COORD },
      { id: 'place-host-settled', name: 'Host Settled', coordinate: INSIDE_COORD },
      { id: 'place-host-unv', name: 'Host Unv', coordinate: INSIDE_COORD },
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
        providerPlaceId: 'place-serp-done',
        websiteStatus: 'unverified',
        websiteEvidenceSource: 'bright_data_serp',
        candidateUrl: null,
        verifiedWebsite: null,
        httpStatus: null,
        httpReason: 'serp_ambiguous',
        pageTitle: null,
      }),
      makeEnrichmentRecord({
        providerPlaceId: 'place-host-settled',
        websiteStatus: 'social_or_directory',
        websiteEvidenceSource: 'host_web_search',
        candidateUrl: 'https://facebook.com/settled',
        verifiedWebsite: null,
        httpStatus: null,
        httpReason: 'social_or_directory',
        pageTitle: null,
      }),
      makeEnrichmentRecord({
        providerPlaceId: 'place-host-unv',
        websiteStatus: 'unverified',
        websiteEvidenceSource: 'host_web_search',
        candidateUrl: null,
        verifiedWebsite: null,
        httpStatus: null,
        httpReason: null,
        pageTitle: null,
      }),
    ],
  );

  try {
    const beforeMtime = statSync(checkpoint).mtimeMs;

    // 1. W1 backward-compatible verifyHttp-only preview omits all paid/SERP-only fields
    //    and treats bright_data_serp as skippedAlreadyChecked
    const w1Preview = previewEnrich({ checkpoint, verifyHttp: true });
    assert.equal('authorization' in w1Preview, false);
    assert.equal('notice' in w1Preview, false);
    assert.equal('serpZone' in w1Preview, false);
    assert.equal('ratePerThousandRequests' in w1Preview.estimate, false);
    assert.equal('maxPaidRequests' in w1Preview.estimate, false);
    assert.equal('assumptions' in w1Preview.estimate, false);
    assert.equal('disclaimer' in w1Preview.estimate, false);
    assert.deepEqual(w1Preview.stages, { verifyHttp: true, webSearch: false });
    assert.deepEqual(w1Preview.targets, {
      totalUniquePlaces: 7,
      eligiblePlaces: 1, // place-unchecked-site
      alreadyAscertained: 1, // place-own
      skippedNoWebsite: 1, // place-no-site
      skippedAlreadyChecked: 4, // place-none, place-serp-done, place-host-settled, place-host-unv
      willProcess: 1,
      skippedByLimit: 0,
    });

    // 2. Standalone webSearch preview (no serpZone passed -> serpZone omitted)
    const standalone = previewEnrich({ checkpoint, webSearch: true, maxPlaces: 2 });
    assert.equal(standalone.kind, 'enrich_preview');
    assert.equal(standalone.authorization, 'not-authorized');
    assert.equal(typeof standalone.notice, 'string');
    assert.ok(standalone.notice.length > 0);
    assert.equal('serpZone' in standalone, false);
    assert.deepEqual(standalone.stages, { verifyHttp: false, webSearch: true });
    assert.deepEqual(standalone.targets, {
      totalUniquePlaces: 7,
      eligiblePlaces: 3, // place-unchecked-site, place-no-site, place-host-unv
      alreadyAscertained: 1, // place-own
      skippedNoWebsite: 0,
      skippedAlreadyChecked: 3, // place-none, place-serp-done, place-host-settled
      willProcess: 2,
      skippedByLimit: 1,
    });
    assert.equal(standalone.estimate.currency, 'USD');
    assert.equal(standalone.estimate.ratePerThousandRequests, 1.5);
    assert.equal(standalone.estimate.maxPaidRequests, 2);
    assert.equal(standalone.estimate.estimatedMaxAmount, (2 * 1.5) / 1000);
    assert.match(
      `${standalone.estimate.assumptions} ${standalone.estimate.note}`,
      /--verify-http --web-search/,
    );
    assert.equal(typeof standalone.estimate.disclaimer, 'string');
    assert.ok(standalone.estimate.disclaimer.length > 0);

    // 3. Combined verifyHttp + webSearch with explicit serpZone
    const combined = previewEnrich({
      checkpoint,
      verifyHttp: true,
      webSearch: true,
      serpZone: 'serp_api1',
    });
    assert.equal(combined.serpZone, 'serp_api1');
    assert.equal(combined.authorization, 'not-authorized');
    assert.deepEqual(combined.stages, { verifyHttp: true, webSearch: true });
    assert.equal(combined.targets.willProcess, 3);
    assert.equal(combined.estimate.maxPaidRequests, 3);
    assert.equal(combined.estimate.estimatedMaxAmount, (3 * 1.5) / 1000);

    const afterMtime = statSync(checkpoint).mtimeMs;
    assert.equal(afterMtime, beforeMtime);
    assert.equal(readOnlyCheckpointSnapshot(checkpoint).ownerPid, null);
  } finally {
    cleanup();
  }
});

test('Slice B combined verifyHttp + webSearch: Stage 1 own_website skips SERP, derives gl from provider binding, excludes only broken_or_parked URLs, and counts one final record per place', async () => {
  const { checkpoint, cleanup } = createBoundCheckpointWithPlaces(
    [
      {
        id: 'p1-own',
        name: 'Own Bakery',
        address: '10 High St, York YO1 8QP',
        coordinate: INSIDE_COORD,
        website: 'https://ownbakery.example',
      },
      {
        id: 'p2-broken-stage1',
        name: 'Broken Cafe',
        address: '20 High St, York YO1 8QP',
        cid: '222',
        coordinate: INSIDE_COORD,
        website: 'https://old-broken.example',
      },
      {
        id: 'p3-waf-stage1',
        name: 'Waf Bistro',
        address: '30 High St, York YO1 8QP',
        cid: '333',
        coordinate: INSIDE_COORD,
        website: 'https://waf-bistro.example',
      },
      {
        id: 'p4-prior-broken',
        name: 'Prior Broken Tea',
        address: '40 High St, York YO1 8QP',
        cid: '444',
        coordinate: INSIDE_COORD,
        website: 'https://prior-broken.example',
      },
    ],
    PROVIDER_BINDING_GB,
    [
      makeEnrichmentRecord({
        providerPlaceId: 'p4-prior-broken',
        websiteStatus: 'broken_or_parked',
        websiteEvidenceSource: 'http_verify',
        candidateUrl: 'https://prior-broken.example',
        verifiedWebsite: null,
        httpStatus: 404,
        httpReason: 'http_404',
        pageTitle: null,
      }),
    ],
  );

  const serpCalls = [];
  const verifiedUrls = [];
  let clock = 10_000.4; // fractional clock to test integer timeout clamping

  try {
    const result = await enrichCheckpoint({
      checkpoint,
      verifyHttp: true,
      webSearch: true,
      activeMs: 5000.7,
      now: () => {
        clock += 100.3;
        return clock;
      },
      verifier: async (url) => {
        verifiedUrls.push(url);
        if (url === 'https://ownbakery.example') {
          return makeVerifyResult({
            websiteStatus: 'own_website',
            verifiedWebsite: 'https://ownbakery.example/',
          });
        }
        if (url === 'https://old-broken.example') {
          return makeVerifyResult({
            websiteStatus: 'broken_or_parked',
            verifiedWebsite: null,
            httpStatus: 404,
            httpReason: 'http_404',
            pageTitle: null,
          });
        }
        if (url === 'https://waf-bistro.example') {
          return makeVerifyResult({
            websiteStatus: 'unverified',
            verifiedWebsite: null,
            httpStatus: 403,
            httpReason: 'waf_challenge',
            pageTitle: null,
          });
        }
        if (url === 'https://new-brokencafe.example') {
          return makeVerifyResult({
            websiteStatus: 'own_website',
            verifiedWebsite: 'https://new-brokencafe.example/',
            pageTitle: 'Broken Cafe Official',
          });
        }
        return makeVerifyResult({ verifiedWebsite: `${url}/` });
      },
      serpClient: {
        search: async (req) => {
          serpCalls.push(req);
          if (req.query.includes('Broken Cafe')) {
            // Returns both the Stage-1-broken URL (must be excluded!) and the new URL
            return {
              snack_pack: [
                { cid: '222', site: 'https://old-broken.example' },
                { cid: '222', site: 'https://new-brokencafe.example' },
              ],
            };
          }
          if (req.query.includes('Waf Bistro')) {
            // Returns the Stage-1-unverified URL (must NOT be excluded!)
            return {
              snack_pack: [{ cid: '333', site: 'https://waf-bistro.example' }],
            };
          }
          if (req.query.includes('Prior Broken Tea')) {
            // Returns ONLY the prior persisted broken_or_parked URL -> excluded -> no_match
            return {
              snack_pack: [{ cid: '444', site: 'https://prior-broken.example' }],
            };
          }
          return {};
        },
      },
    });

    // p1-own skipped SERP; p2, p3, p4 called SERP
    assert.equal(serpCalls.length, 3);
    for (const call of serpCalls) {
      assert.equal(call.country, 'GB');
      assert.equal(Number.isSafeInteger(call.timeoutMs), true);
      assert.ok(call.timeoutMs >= 1 && call.timeoutMs <= 5000);
    }

    // One final record per processed place (4 places -> 4 records)
    assert.equal(result.records.length, 4);
    assert.equal(result.summary.processed, 4);
    assert.equal(result.summary.serpRequests, 3);
    assert.equal(result.summary.stoppedByLimit, 'none');
    assert.equal('providerError' in result.summary, false);

    const byId = Object.fromEntries(result.records.map((r) => [r.providerPlaceId, r]));
    // p1-own: Stage 1 own_website, 0 SERP calls
    assert.equal(byId['p1-own'].websiteStatus, 'own_website');
    assert.equal(byId['p1-own'].websiteEvidenceSource, 'http_verify');

    // p2-broken-stage1: Stage 1 broken excluded -> SERP found new URL -> verified as own_website
    assert.equal(byId['p2-broken-stage1'].websiteStatus, 'own_website');
    assert.equal(byId['p2-broken-stage1'].websiteEvidenceSource, 'bright_data_serp');
    assert.equal(byId['p2-broken-stage1'].candidateUrl, 'https://new-brokencafe.example');

    // p3-waf-stage1: Stage 1 unverified NOT excluded -> SERP returned same URL -> verified
    assert.equal(byId['p3-waf-stage1'].websiteStatus, 'unverified');
    assert.equal(byId['p3-waf-stage1'].websiteEvidenceSource, 'bright_data_serp');
    assert.equal(byId['p3-waf-stage1'].candidateUrl, 'https://waf-bistro.example');

    // p4-prior-broken: prior broken URL excluded -> no_match -> preserves broken_or_parked
    assert.equal(byId['p4-prior-broken'].websiteStatus, 'broken_or_parked');
    assert.equal(byId['p4-prior-broken'].websiteEvidenceSource, 'bright_data_serp');
    assert.equal(byId['p4-prior-broken'].candidateUrl, 'https://prior-broken.example');
    assert.equal(byId['p4-prior-broken'].httpStatus, 404);
    assert.equal(byId['p4-prior-broken'].httpReason, 'http_404');
    assert.equal(byId['p4-prior-broken'].note, 'serp_no_own_website_found');

    assert.deepEqual(result.summary.countsByStatus, {
      own_website: 2,
      social_or_directory: 0,
      broken_or_parked: 1,
      no_website_found: 0,
      unverified: 1,
    });
  } finally {
    cleanup();
  }
});

test('Slice B fixture-bound checkpoint omits gl/country, and verifySerpCandidates: false skips local verifier', async () => {
  const { checkpoint, cleanup } = createCheckpointWithPlaces([
    {
      id: 'p1',
      name: 'Fixture Shop',
      address: '1 Main St, York YO1 8QP',
      cid: '101',
      coordinate: INSIDE_COORD,
    },
  ]);

  const serpCalls = [];
  let verifierCalls = 0;

  try {
    const result = await enrichCheckpoint({
      checkpoint,
      webSearch: true,
      verifySerpCandidates: false,
      verifier: async () => {
        verifierCalls += 1;
        return makeVerifyResult();
      },
      serpClient: {
        search: async (req) => {
          serpCalls.push(req);
          return { snack_pack: [{ cid: '101', site: 'https://fixtureshop.example' }] };
        },
      },
    });

    assert.equal(verifierCalls, 0);
    assert.equal(serpCalls.length, 1);
    assert.equal(serpCalls[0].country, undefined);
    assert.equal(result.records.length, 1);
    assert.equal(result.records[0].websiteStatus, 'unverified');
    assert.equal(result.records[0].websiteEvidenceSource, 'bright_data_serp');
    assert.equal(result.records[0].candidateUrl, 'https://fixtureshop.example');
    assert.equal(result.records[0].verifiedWebsite, null);
    assert.equal(result.records[0].httpReason, 'not_verified');
  } finally {
    cleanup();
  }
});

test('Slice B SERP candidate activeMs re-check: skips HTTP GET when activeMs exhausted after SERP call and persists unverified', async () => {
  const { checkpoint, cleanup } = createCheckpointWithPlaces([
    {
      id: 'p1',
      name: 'Slow Serp Place',
      address: '1 Main St, York YO1 8QP',
      cid: '101',
      coordinate: INSIDE_COORD,
    },
    {
      id: 'p2',
      name: 'Second Place',
      address: '2 Main St, York YO1 8QP',
      cid: '102',
      coordinate: INSIDE_COORD,
    },
  ]);

  let clock = 1000;
  let verifierCalls = 0;

  try {
    const result = await enrichCheckpoint({
      checkpoint,
      webSearch: true,
      activeMs: 500,
      now: () => clock,
      verifier: async () => {
        verifierCalls += 1;
        return makeVerifyResult();
      },
      serpClient: {
        search: async () => {
          clock += 600; // exhaust activeMs during SERP call
          return { snack_pack: [{ cid: '101', site: 'https://slowserp.example' }] };
        },
      },
    });

    assert.equal(verifierCalls, 0);
    assert.equal(result.summary.processed, 1);
    assert.equal(result.summary.serpRequests, 1);
    assert.equal(result.summary.stoppedByLimit, 'active_ms');
    assert.equal(result.records[0].providerPlaceId, 'p1');
    assert.equal(result.records[0].websiteStatus, 'unverified');
    assert.equal(result.records[0].websiteEvidenceSource, 'bright_data_serp');
    assert.equal(result.records[0].candidateUrl, 'https://slowserp.example');
    assert.equal(result.records[0].verifiedWebsite, null);
    assert.equal(result.records[0].httpStatus, null);
    assert.equal(result.records[0].httpReason, 'not_verified');
    assert.equal(result.records[0].pageTitle, null);
    assert.equal(result.records[0].note, 'serp_active_ms_exceeded_before_http_verify');
  } finally {
    cleanup();
  }
});

test('Slice B zero-match and abstention persistence across Maps baseline, Stage 1 unverified, and no-website places', async () => {
  const { checkpoint, cleanup } = createCheckpointWithPlaces([
    // 1. Standalone webSearch + no_match(original_empty) on Maps baseline social_or_directory
    {
      id: 'p1-social-baseline',
      name: 'Social Place',
      address: '1 Main St, York YO1 8QP',
      coordinate: INSIDE_COORD,
      website: 'https://facebook.com/socialplace',
    },
    // 2. Standalone webSearch + no_match(no_corroborated_candidate) on unchecked non-social Maps website -> preserve unverified!
    {
      id: 'p2-unverified-baseline',
      name: 'Unchecked Site Place',
      address: '2 Main St, York YO1 8QP',
      coordinate: INSIDE_COORD,
      website: 'https://unchecked-site.example',
    },
    // 3. No website + no_match(original_empty) -> no_website_found with note serp_original_empty
    {
      id: 'p3-no-site-empty',
      name: 'Empty Place',
      address: '3 Main St, York YO1 8QP',
      coordinate: INSIDE_COORD,
    },
    // 4. No website + no_match(no_corroborated_candidate) -> no_website_found with note serp_no_match
    {
      id: 'p4-no-site-nomatch',
      name: 'No Match Place',
      address: '4 Main St, York YO1 8QP',
      coordinate: INSIDE_COORD,
    },
    // 5. Ambiguous (conflicting_domains) on Maps baseline social_or_directory -> preserves social_or_directory
    {
      id: 'p5-social-ambig',
      name: 'Blue Anchor Bakery',
      address: '5 Main St, York YO1 8QP',
      coordinate: INSIDE_COORD,
      website: 'https://instagram.com/blueanchor',
    },
    // 6. Ambiguous (insufficient_metadata) on no-website place -> unverified / serp_ambiguous / null candidateUrl
    {
      id: 'p6-insufficient-nosite',
      name: 'Cafe',
      coordinate: INSIDE_COORD,
    },
    // 7. Ambiguous (insufficient_metadata) on unchecked non-social Maps website -> unverified / serp_ambiguous preserving candidateUrl
    {
      id: 'p7-insufficient-withsite',
      name: 'Bistro',
      coordinate: INSIDE_COORD,
      website: 'https://bistro-candidate.example',
    },
  ]);

  try {
    const result = await enrichCheckpoint({
      checkpoint,
      webSearch: true,
      serpClient: {
        search: async (req) => {
          if (req.query.includes('Social Place') || req.query.includes('Empty Place')) {
            return { general: { original_empty: true } };
          }
          if (req.query.includes('Blue Anchor Bakery')) {
            return {
              organic: [
                {
                  link: 'https://blueanchor-one.example',
                  title: 'Blue Anchor Bakery York',
                  description: '5 Main St, York YO1 8QP',
                },
                {
                  link: 'https://blueanchor-two.example',
                  title: 'Blue Anchor Bakery York',
                  description: '5 Main St, York YO1 8QP',
                },
              ],
            };
          }
          return { organic: [] };
        },
      },
    });

    const byId = Object.fromEntries(result.records.map((r) => [r.providerPlaceId, r]));

    // p1: preserves social_or_directory from Maps baseline
    assert.equal(byId['p1-social-baseline'].websiteStatus, 'social_or_directory');
    assert.equal(byId['p1-social-baseline'].websiteEvidenceSource, 'bright_data_serp');
    assert.equal(byId['p1-social-baseline'].candidateUrl, 'https://facebook.com/socialplace');
    assert.equal(byId['p1-social-baseline'].httpReason, 'social_or_directory');
    assert.equal(byId['p1-social-baseline'].note, 'serp_original_empty_no_own_website');

    // p2: preserves unverified + candidateUrl (never falsely downgraded to no_website_found)
    assert.equal(byId['p2-unverified-baseline'].websiteStatus, 'unverified');
    assert.equal(byId['p2-unverified-baseline'].websiteEvidenceSource, 'bright_data_serp');
    assert.equal(byId['p2-unverified-baseline'].candidateUrl, 'https://unchecked-site.example');
    assert.equal(byId['p2-unverified-baseline'].note, 'serp_no_own_website_found');

    // p3: no_website_found / serp_original_empty
    assert.equal(byId['p3-no-site-empty'].websiteStatus, 'no_website_found');
    assert.equal(byId['p3-no-site-empty'].websiteEvidenceSource, 'bright_data_serp');
    assert.equal(byId['p3-no-site-empty'].candidateUrl, null);
    assert.equal(byId['p3-no-site-empty'].note, 'serp_original_empty');

    // p4: no_website_found / serp_no_match
    assert.equal(byId['p4-no-site-nomatch'].websiteStatus, 'no_website_found');
    assert.equal(byId['p4-no-site-nomatch'].websiteEvidenceSource, 'bright_data_serp');
    assert.equal(byId['p4-no-site-nomatch'].candidateUrl, null);
    assert.equal(byId['p4-no-site-nomatch'].note, 'serp_no_match');

    // p5: ambiguous preserves social_or_directory
    assert.equal(byId['p5-social-ambig'].websiteStatus, 'social_or_directory');
    assert.equal(byId['p5-social-ambig'].websiteEvidenceSource, 'bright_data_serp');
    assert.equal(byId['p5-social-ambig'].candidateUrl, 'https://instagram.com/blueanchor');
    assert.equal(byId['p5-social-ambig'].note, 'serp_ambiguous_conflicting_domains');

    // p6: ambiguous with no prior candidate -> unverified / serp_ambiguous / null
    assert.equal(byId['p6-insufficient-nosite'].websiteStatus, 'unverified');
    assert.equal(byId['p6-insufficient-nosite'].websiteEvidenceSource, 'bright_data_serp');
    assert.equal(byId['p6-insufficient-nosite'].candidateUrl, null);
    assert.equal(byId['p6-insufficient-nosite'].httpReason, 'serp_ambiguous');
    assert.equal(byId['p6-insufficient-nosite'].note, 'serp_ambiguous_insufficient_metadata');

    // p7: ambiguous with prior unverified candidate -> preserves candidateUrl
    assert.equal(byId['p7-insufficient-withsite'].websiteStatus, 'unverified');
    assert.equal(byId['p7-insufficient-withsite'].websiteEvidenceSource, 'bright_data_serp');
    assert.equal(byId['p7-insufficient-withsite'].candidateUrl, 'https://bistro-candidate.example');
    assert.equal(byId['p7-insufficient-withsite'].httpReason, 'serp_ambiguous');
    assert.equal(byId['p7-insufficient-withsite'].note, 'serp_ambiguous_insufficient_metadata');

    // Repeat webSearch skips all 7 (all now have websiteEvidenceSource: 'bright_data_serp')
    const repeatPreview = previewEnrich({ checkpoint, webSearch: true });
    assert.equal(repeatPreview.targets.eligiblePlaces, 0);
    assert.equal(repeatPreview.targets.skippedAlreadyChecked, 7);

    // listWebsiteCandidates skips settled bright_data_serp (p1, p3, p4, p5)
    // and keeps unverified bright_data_serp (p2, p6, p7)
    const candidates = listWebsiteCandidates({ checkpoint });
    assert.deepEqual(
      candidates.candidates.map((c) => c.providerPlaceId),
      ['p2-unverified-baseline', 'p6-insufficient-nosite', 'p7-insufficient-withsite'],
    );
  } finally {
    cleanup();
  }
});

test('Slice B SerpProviderError fail-closed: preserves Stage 1 record, leaves failed place untouched for retry, aborts immediately, and releases owner', async () => {
  const { checkpoint, cleanup } = createCheckpointWithPlaces([
    {
      id: 'p1-ok',
      name: 'First Place',
      address: '1 Main St, York YO1 8QP',
      cid: '111',
      coordinate: INSIDE_COORD,
    },
    {
      id: 'p2-stage1-then-fail',
      name: 'Second Place',
      address: '2 Main St, York YO1 8QP',
      cid: '222',
      coordinate: INSIDE_COORD,
      website: 'https://broken-p2.example',
    },
    {
      id: 'p3-never-reached',
      name: 'Third Place',
      address: '3 Main St, York YO1 8QP',
      cid: '333',
      coordinate: INSIDE_COORD,
    },
  ]);

  let serpCallCount = 0;

  try {
    const firstRun = await enrichCheckpoint({
      checkpoint,
      verifyHttp: true,
      webSearch: true,
      verifier: async (url) => {
        if (url === 'https://broken-p2.example') {
          return makeVerifyResult({
            websiteStatus: 'broken_or_parked',
            verifiedWebsite: null,
            httpStatus: 404,
            httpReason: 'http_404',
            pageTitle: null,
          });
        }
        return makeVerifyResult({
          websiteStatus: 'own_website',
          verifiedWebsite: `${url}/`,
        });
      },
      serpClient: {
        search: async (req) => {
          serpCallCount += 1;
          if (req.query.includes('First Place')) {
            return { snack_pack: [{ cid: '111', site: 'https://firstplace.example' }] };
          }
          throw new SerpProviderError(
            'serp_rate_limited',
            'Bright Data SERP request rate limited (HTTP 429)',
            429,
          );
        },
      },
    });

    assert.equal(serpCallCount, 2);
    assert.equal(firstRun.summary.serpRequests, 2);
    assert.equal(firstRun.summary.stoppedByLimit, 'provider_error');
    assert.deepEqual(firstRun.summary.providerError, {
      code: 'serp_rate_limited',
      httpStatus: 429,
      message: 'Bright Data SERP request rate limited (HTTP 429)',
    });
    // p1-ok (bright_data_serp) + p2-stage1-then-fail (retained Stage 1 http_verify record)
    assert.equal(firstRun.summary.processed, 2);
    assert.equal(firstRun.records.length, 2);
    assert.equal(firstRun.records[0].providerPlaceId, 'p1-ok');
    assert.equal(firstRun.records[0].websiteEvidenceSource, 'bright_data_serp');
    assert.equal(firstRun.records[1].providerPlaceId, 'p2-stage1-then-fail');
    assert.equal(firstRun.records[1].websiteStatus, 'broken_or_parked');
    assert.equal(firstRun.records[1].websiteEvidenceSource, 'http_verify');

    // SQLite owner released cleanly and p3 untouched
    const snap = readOnlyCheckpointSnapshot(checkpoint);
    assert.equal(snap.ownerPid, null);
    assert.equal(snap.placeEnrichment['p1-ok'].websiteStatus, 'own_website');
    assert.equal(snap.placeEnrichment['p2-stage1-then-fail'].websiteEvidenceSource, 'http_verify');
    assert.equal(snap.placeEnrichment['p3-never-reached'], undefined);

    // Retry cleanly picks up p2 and p3 (skipping already-ascertained p1)
    const retryQueries = [];
    const retryRun = await enrichCheckpoint({
      checkpoint,
      verifyHttp: true,
      webSearch: true,
      verifier: async (url) => makeVerifyResult({ verifiedWebsite: `${url}/` }),
      serpClient: {
        search: async (req) => {
          retryQueries.push(req.query);
          if (req.query.includes('Second Place')) {
            return { snack_pack: [{ cid: '222', site: 'https://secondplace.example' }] };
          }
          return { snack_pack: [{ cid: '333', site: 'https://thirdplace.example' }] };
        },
      },
    });

    assert.equal(retryQueries.length, 2);
    assert.equal(retryRun.summary.skippedAlreadyAscertained, 1);
    assert.equal(retryRun.summary.processed, 2);
    assert.equal(retryRun.summary.stoppedByLimit, 'none');
    assert.equal('providerError' in retryRun.summary, false);
  } finally {
    cleanup();
  }
});

test('Slice B listWebsiteCandidates excludes settled host_web_search and bright_data_serp while retaining unverified', () => {
  const { checkpoint, cleanup } = createCheckpointWithPlaces(
    [
      { id: 'p-host-social', name: 'Host Social', coordinate: INSIDE_COORD },
      { id: 'p-host-broken', name: 'Host Broken', coordinate: INSIDE_COORD },
      { id: 'p-host-unv', name: 'Host Unv', coordinate: INSIDE_COORD },
      { id: 'p-serp-social', name: 'Serp Social', coordinate: INSIDE_COORD },
      { id: 'p-serp-unv', name: 'Serp Unv', coordinate: INSIDE_COORD },
    ],
    [
      makeEnrichmentRecord({
        providerPlaceId: 'p-host-social',
        websiteStatus: 'social_or_directory',
        websiteEvidenceSource: 'host_web_search',
        verifiedWebsite: null,
        httpStatus: null,
        httpReason: 'social_or_directory',
        pageTitle: null,
      }),
      makeEnrichmentRecord({
        providerPlaceId: 'p-host-broken',
        websiteStatus: 'broken_or_parked',
        websiteEvidenceSource: 'host_web_search',
        verifiedWebsite: null,
        httpStatus: 404,
        httpReason: 'http_404',
        pageTitle: null,
      }),
      makeEnrichmentRecord({
        providerPlaceId: 'p-host-unv',
        websiteStatus: 'unverified',
        websiteEvidenceSource: 'host_web_search',
        verifiedWebsite: null,
        httpStatus: null,
        httpReason: 'not_verified',
        pageTitle: null,
      }),
      makeEnrichmentRecord({
        providerPlaceId: 'p-serp-social',
        websiteStatus: 'social_or_directory',
        websiteEvidenceSource: 'bright_data_serp',
        verifiedWebsite: null,
        httpStatus: null,
        httpReason: 'social_or_directory',
        pageTitle: null,
      }),
      makeEnrichmentRecord({
        providerPlaceId: 'p-serp-unv',
        websiteStatus: 'unverified',
        websiteEvidenceSource: 'bright_data_serp',
        candidateUrl: null,
        verifiedWebsite: null,
        httpStatus: null,
        httpReason: 'serp_ambiguous',
        pageTitle: null,
      }),
    ],
  );

  try {
    const result = listWebsiteCandidates({ checkpoint });
    assert.deepEqual(
      result.candidates.map((c) => c.providerPlaceId),
      ['p-host-unv', 'p-serp-unv'],
    );
  } finally {
    cleanup();
  }
});

test('Slice B prototype-safe Object.hasOwn lookups for constructor (read-only) and toString (read+write)', async () => {
  const { checkpoint: roCheckpoint, cleanup: roCleanup } = createCheckpointWithPlaces([
    {
      id: 'constructor',
      name: 'Constructor Cafe',
      coordinate: INSIDE_COORD,
      website: 'https://constructor.example',
    },
  ]);

  const { checkpoint: rwCheckpoint, cleanup: rwCleanup } = createCheckpointWithPlaces([
    {
      id: 'toString',
      name: 'ToString Bakery',
      address: '10 Main St, York YO1 8QP',
      cid: '999',
      coordinate: INSIDE_COORD,
      website: 'https://tostring.example',
    },
  ]);

  try {
    const preview = previewEnrich({ checkpoint: roCheckpoint, verifyHttp: true });
    assert.equal(preview.targets.eligiblePlaces, 1);

    const candidates = listWebsiteCandidates({ checkpoint: roCheckpoint });
    assert.equal(candidates.totalEligible, 1);
    assert.equal(candidates.candidates[0].providerPlaceId, 'constructor');
    assert.equal(candidates.candidates[0].websiteStatus, 'unverified');
    assert.equal(candidates.candidates[0].websiteEvidenceSource, 'maps_discovery');

    const enriched = await enrichCheckpoint({
      checkpoint: rwCheckpoint,
      verifyHttp: true,
      verifier: async () =>
        makeVerifyResult({
          websiteStatus: 'own_website',
          verifiedWebsite: 'https://tostring.example/',
        }),
    });
    assert.equal(enriched.summary.processed, 1);
    assert.equal(enriched.records[0].providerPlaceId, 'toString');
    assert.equal(enriched.records[0].websiteStatus, 'own_website');
  } finally {
    roCleanup();
    rwCleanup();
  }
});

test('Slice B public index re-exports SERP search helpers and EnrichmentAcquisition exposes readBinding()', () => {
  assert.equal(typeof indexExports.validateSerpZone, 'function');
  assert.equal(typeof indexExports.buildSerpQuery, 'function');
  assert.equal(typeof indexExports.createBrightDataSerpClient, 'function');
  assert.equal(typeof indexExports.corroborateSerpResult, 'function');
  assert.equal(typeof indexExports.SerpProviderError, 'function');

  const { checkpoint, cleanup } = createBoundCheckpointWithPlaces(
    [{ id: 'p1', name: 'P1', coordinate: INSIDE_COORD }],
    PROVIDER_BINDING_GB,
  );
  try {
    const handle = DurableState.openForEnrichment(checkpoint);
    try {
      assert.deepEqual(handle.readBinding(), PROVIDER_BINDING_GB);
      handle.releaseOwner();
    } finally {
      handle.close();
    }
  } finally {
    cleanup();
  }
});

test('end-to-end blocked pre-ID crash: preview recoveryBlock -> openForEnrichment hint -> cancelCheckpoint -> enrichCheckpoint succeeds while resume stays blocked', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'crawler-e2e-preid-'));
  const checkpoint = join(dir, 'state.db');
  const providerBinding = {
    version: 2,
    mode: 'bright-data',
    keyword: 'coffee',
    country: 'US',
    zoom: 14,
    limitPerInput: 20,
  };
  try {
    // Cell 0,0 collects places with historical knownId; cell 0,1 crashes pre-ID (work:0,1:attempt:1)
    let state = createTraversal(GEOMETRY, { cells: 3, submissions: 3, activeTime: 10_000 });
    state = admitNextCell(state);
    state = reserveSubmission(state, '0,0');
    state = dispatchSubmission(state, '0,0');
    state = observeKnownId(state, '0,0', 'snap-cell-00', 100);
    state = applyDiscoveryResult(state, '0,0', {
      status: 'success',
      candidates: [
        { id: 'place-c00', name: 'Cell 0,0 Coffee', coordinate: INSIDE_COORD, website: 'https://cell00.example' },
      ],
    });
    state = admitNextCell(state);
    assert.equal(state.cells['0,1']?.outcome, 'running');
    state = reserveSubmission(state, '0,1');
    state = dispatchSubmission(state, '0,1');
    state = { ...state, activeInterval: true };
    DurableState.createBound(checkpoint, providerBinding, state);

    // Simulate crashed dead owner PID
    const deadChild = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { encoding: 'utf8' });
    assert.equal(deadChild.status, 0);
    const raw = new DatabaseSync(checkpoint);
    try {
      raw.prepare('INSERT INTO owner(id, pid) VALUES(1, ?)').run(deadChild.pid);
    } finally {
      raw.close();
    }

    // 1. previewProviderResume reports blocked with pre-id-attempt naming work:0,1:attempt:1
    const preview = previewProviderResume(checkpoint);
    assert.equal(preview.recovery, 'blocked');
    assert.deepEqual(preview.knownIds, [{ attemptId: 'work:0,0:attempt:1', id: 'snap-cell-00' }]);
    assert.equal(preview.recoveryBlock?.reason, 'pre-id-attempt');
    assert.deepEqual(preview.recoveryBlock?.blockingAttempts, [
      { attemptId: 'work:0,1:attempt:1', cellKey: '0,1', status: 'dispatched', hasKnownId: false },
    ]);
    assert.match(preview.recoveryBlock.summary, /work:0,1:attempt:1/);
    assert.doesNotMatch(preview.recoveryBlock.summary, /snap-cell-00/);

    // 2. openForEnrichment fails closed with actionable hint
    assert.throws(
      () => DurableState.openForEnrichment(checkpoint),
      err => {
        assert.ok(err instanceof Error);
        assert.ok(err.message.startsWith('Checkpoint has unresolved crash recovery; cannot open for enrichment'));
        assert.match(err.message, /cancel\/cancel_crawl/);
        assert.match(err.message, /export\/export_results/);
        return true;
      },
    );

    // 3. cancelCheckpoint succeeds and releases stale ownership / activeInterval
    const cancelled = cancelCheckpoint({ checkpoint });
    assert.equal(cancelled.command, 'cancel');
    assert.ok(cancelled.status.conditions.includes('cancelled'));
    const afterCancelSnap = readOnlyCheckpointSnapshot(checkpoint);
    assert.equal(afterCancelSnap.traversal.cancelled, true);
    assert.equal(afterCancelSnap.ownerPid, null);

    // 4. enrichCheckpoint succeeds on cell 0,0 places
    const enriched = await enrichCheckpoint({
      checkpoint,
      verifyHttp: true,
      verifier: async () =>
        makeVerifyResult({
          websiteStatus: 'own_website',
          verifiedWebsite: 'https://cell00.example/',
        }),
    });
    assert.equal(enriched.summary.processed, 1);
    assert.equal(enriched.records[0].providerPlaceId, 'place-c00');
    assert.equal(enriched.records[0].websiteStatus, 'own_website');

    // 5. resume remains blocked (preview shows blocked; runner returns unavailable with zero transport calls)
    const afterCancelPreview = previewProviderResume(checkpoint);
    assert.equal(afterCancelPreview.recovery, 'blocked');
    assert.equal(afterCancelPreview.recoveryBlock?.reason, 'paused-or-cancelled');
    const reopened = DurableState.openBound(checkpoint, providerBinding);
    try {
      let calls = 0;
      const runResult = await runSyntheticBrightData(
        reopened,
        {
          submit: async () => { calls++; throw new Error('unexpected submit'); },
          observe: async () => { calls++; throw new Error('unexpected observe'); },
          retrieve: async () => { calls++; throw new Error('unexpected retrieve'); },
        },
        {
          requestMilliseconds: 1000,
          activeUntil: Date.now() + 10_000,
          maxObservations: 2,
          observationDeadline: Date.now() + 10_000,
        },
      );
      assert.equal(runResult.reason, 'unavailable');
      assert.equal(calls, 0);
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
