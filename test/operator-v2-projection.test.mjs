import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createTraversal, validateGeometry, admitNextCell, reserveSubmission, observeKnownId, applyDiscoveryResult } from '../dist/index.js';
import { DurableState } from '../dist/durable-state.js';
import { exportResults, status } from '../dist/operator.js';
import { projectV2Checkpoint } from '../dist/operator-v2-projection-internal.js';

function fixture(fn, candidates = [
  { id: 'same', name: 'First', coordinate: { latitude: 0, longitude: 0 }, verifiedCanonicalKey: 'place:a' },
  { id: 'same', verifiedCanonicalKey: 'place:a' },
  { id: 'same', name: 'Third', coordinate: null },
  { id: 'same' },
  { id: 'other', verifiedCanonicalKey: 'place:Z' },
]) {
  const dir = mkdtempSync(join(tmpdir(), 'projection-'));
  const checkpoint = join(dir, 'state.db');
  try {
    let state = createTraversal(validateGeometry({ seed: { latitude: 0, longitude: 0 }, spacing: 100, area: { type: 'bbox', south: -1, north: 1, west: -1, east: 1 } }), { cells: 5, submissions: 1, activeTime: 100 });
    const key = state.queue[0];
    state = reserveSubmission(admitNextCell(state), key);
    state = { ...state, attempts: state.attempts.map(a => ({ ...a, status: 'dispatched', knownId: 'synthetic' })) };
    state = observeKnownId(state, key, 'synthetic', 0);
    state = applyDiscoveryResult(state, key, { status: 'success', candidates });
    DurableState.createBound(checkpoint, 'a'.repeat(64), state);
    fn({ checkpoint, state });
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('v2 projects stored fields, identity, provenance and work association', () => fixture(({ checkpoint, state }) => {
  const result = projectV2Checkpoint({ checkpoint });
  const candidate = state.candidates[0];
  assert.deepEqual(result, {
    version: 2, status: status({ checkpoint }),
    projection: {
      insideOnly: false,
      dedupe: null,
      counts: {
        rawObservations: 5,
        insideObservations: 1,
        outsideObservations: 0,
        unverifiedObservations: 4,
        exportedObservations: 5,
      },
      caveats: {
        exhaustive: false,
        returnedPlacesFiltered: false,
        hasPartialOrUnresolvedGaps: false,
      },
    },
    verifiedPlaces: [
      { canonicalKey: 'place:Z', observations: [occurrence(state.candidates[4], state)] },
      { canonicalKey: 'place:a', observations: [occurrence(candidate, state), occurrence(state.candidates[1], state)] },
    ],
    unverifiedObservations: [occurrence(state.candidates[2], state), occurrence(state.candidates[3], state)],
  });
  assert.deepEqual(projectV2Checkpoint({ checkpoint }), result);
}));

function occurrence(c, state) {
  return { candidateId: c.id, name: c.name ?? null, coordinate: c.coordinate ?? null,
    address: c.address ?? null, url: c.url ?? null, category: c.category ?? null, rating: c.rating ?? null, reviewsCount: c.reviewsCount ?? null, phoneNumber: c.phoneNumber ?? null, website: c.website ?? null,
    openHours: c.openHours ?? null, permanentlyClosed: c.permanentlyClosed ?? null, temporarilyClosed: c.temporarilyClosed ?? null, isClaimed: c.isClaimed ?? null, allCategories: c.allCategories ?? null, cid: c.cid ?? null, reservationLink: c.reservationLink ?? null, webResults: c.webResults ?? null, description: c.description ?? null, about: c.about ?? null, servicesProvided: c.servicesProvided ?? null,
    websiteStatus: 'unverified', websiteEvidenceSource: 'none', verifiedWebsite: null, httpStatus: null, httpReason: null, websiteCheckedAt: null,
    harvestStatus: null, harvestedPagesCount: null, harvestedEmails: null, harvestedPhones: null, harvestedSocials: null, harvestedTechSignals: null, harvestJsonLd: null, harvestedAt: null,
    classification: c.classification,
    fieldStatus: { name: c.name == null ? 'not_present' : 'present', coordinate: c.coordinate == null ? 'not_present' : 'present' },
    sourceCell: c.sourceCell, workId: state.attempts.find(a => a.id === c.attemptId).workId, attemptId: c.attemptId, observationId: c.observationId, occurrence: c.occurrence };
}

test('owner metadata is identical to status and inspection remains read-only', () => fixture(({ checkpoint }) => {
  for (const pid of [process.pid, 2147483647]) {
    const db = new DatabaseSync(checkpoint);
    db.prepare('INSERT OR REPLACE INTO owner(id,pid) VALUES(1,?)').run(pid); db.close();
    const before = readFileSync(checkpoint);
    assert.deepEqual(projectV2Checkpoint({ checkpoint }).status, status({ checkpoint }));
    assert.equal(projectV2Checkpoint({ checkpoint }).status.state, 'potentially_interrupted');
    assert.deepEqual(readFileSync(checkpoint), before);
  }
}));

test('clean-pause owner liveness parity distinguishes live (potentially_interrupted) vs stale (paused) owner', () => fixture(({ checkpoint, state }) => {
  const cleanPaused = {
    ...state,
    paused: true,
    recoveryPending: false,
    activeInterval: false,
    cleanPauseEvidence: { evidence: 'operator-clean-pause' },
  };
  const durable = DurableState.openBound(checkpoint, 'a'.repeat(64));
  durable.writeTraversal(cleanPaused);
  durable.close();

  const deadChild = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { encoding: 'utf8' });
  assert.equal(deadChild.status, 0);
  const deadPid = deadChild.pid;

  // Live owner -> potentially_interrupted
  {
    const db = new DatabaseSync(checkpoint);
    try { db.prepare('INSERT OR REPLACE INTO owner(id,pid) VALUES(1,?)').run(process.pid); } finally { db.close(); }
    const before = readFileSync(checkpoint);
    const projected = projectV2Checkpoint({ checkpoint }).status;
    const direct = status({ checkpoint });
    assert.deepEqual(projected, direct);
    assert.equal(projected.state, 'potentially_interrupted');
    assert.equal(projected.headline, 'recovery_pending');
    assert.ok(projected.conditions.includes('recovery_pending'));
    assert.deepEqual(readFileSync(checkpoint), before);
  }

  // Stale (dead) owner with cleanPauseEvidence -> paused
  {
    const db = new DatabaseSync(checkpoint);
    try { db.prepare('INSERT OR REPLACE INTO owner(id,pid) VALUES(1,?)').run(deadPid); } finally { db.close(); }
    const before = readFileSync(checkpoint);
    const projected = projectV2Checkpoint({ checkpoint }).status;
    const direct = status({ checkpoint });
    assert.deepEqual(projected, direct);
    assert.equal(projected.state, 'paused');
    assert.equal(projected.headline, 'paused');
    assert.equal(projected.conditions.includes('recovery_pending'), false);
    assert.deepEqual(readFileSync(checkpoint), before);
  }
}));

test('invalid or unsupported checkpoints fail closed without repair', () => fixture(({ checkpoint, state }) => {
  const db = new DatabaseSync(checkpoint);
  const update = db.prepare('UPDATE traversal SET payload = ? WHERE id = 1');
  const original = JSON.stringify(state);
  for (const mutate of [
    s => { s.submissions = 999; },
    s => { s.candidates[0].attemptId = 'missing'; },
  ]) {
    const corrupt = structuredClone(state); mutate(corrupt); update.run(JSON.stringify(corrupt));
    assert.throws(() => projectV2Checkpoint({ checkpoint }));
    assert.equal(db.prepare('SELECT payload FROM traversal WHERE id = 1').get().payload, JSON.stringify(corrupt));
    update.run(original);
  }
  db.prepare('UPDATE checkpoint SET version=99 WHERE id=1').run();
  assert.throws(() => projectV2Checkpoint({ checkpoint }));
  assert.equal(db.prepare('SELECT version FROM checkpoint WHERE id=1').get().version, 99);
  db.close();
}));

test('ordering follows code units independently of checkpoint order', () => fixture(({ checkpoint, state }) => {
  state.candidates.reverse();
  const durable = DurableState.openBound(checkpoint, 'a'.repeat(64)); durable.writeTraversal(state); durable.close();
  const result = projectV2Checkpoint({ checkpoint });
  assert.deepEqual(result.verifiedPlaces.map(p => p.canonicalKey), ['place:Z', 'place:a']);
  assert.deepEqual(result.verifiedPlaces[1].observations.map(o => o.occurrence), [1, 2]);
  assert.deepEqual(result.unverifiedObservations.map(o => o.occurrence), [3, 4]);
  assert.deepEqual(projectV2Checkpoint({ checkpoint }), result);
}));

test('both observation collections use lexical IDs rather than numeric ordinals', () => fixture(({ checkpoint, state }) => {
  const result = projectV2Checkpoint({ checkpoint });
  const verified = result.verifiedPlaces[0].observations;
  const unverified = result.unverifiedObservations;
  assert.deepEqual(verified.map(o => o.occurrence), [1, 11, 3, 5, 7, 9]);
  assert.deepEqual(unverified.map(o => o.occurrence), [10, 12, 2, 4, 6, 8]);
  assert.deepEqual(verified.map(o => o.observationId), [1, 11, 3, 5, 7, 9].map(n => state.candidates[n - 1].observationId));
  assert.deepEqual(unverified.map(o => o.observationId), [10, 12, 2, 4, 6, 8].map(n => state.candidates[n - 1].observationId));
}, Array.from({ length: 12 }, (_, index) => index % 2 === 0
  ? { id: 'same', verifiedCanonicalKey: 'place:shared' }
  : { id: 'same' })));


test('public export preserves representative internal projection and fails closed', () => fixture(({ checkpoint, state }) => {
  const before = readFileSync(checkpoint);
  const result = exportResults({ checkpoint });
  assert.deepEqual(result, projectV2Checkpoint({ checkpoint }));
  assert.deepEqual(exportResults({ checkpoint, format: 'json' }), result);
  assert.deepEqual(readFileSync(checkpoint), before);
  const corrupt = structuredClone(state);
  corrupt.submissions = 999;
  const db = new DatabaseSync(checkpoint);
  db.prepare('UPDATE traversal SET payload = ? WHERE id = 1').run(JSON.stringify(corrupt)); db.close();
  const damaged = readFileSync(checkpoint);
  assert.throws(() => exportResults({ checkpoint }), /Corrupt traversal checkpoint/);
  assert.deepEqual(readFileSync(checkpoint), damaged);
}));

test('export projects populated, zero, and absent optional metadata as flat nullable properties while keeping fieldStatus unchanged', () => fixture(({ checkpoint }) => {
  const exported = exportResults({ checkpoint });
  assert.equal(exported.version, 2);
  const [full, zero, absent] = exported.unverifiedObservations;
  assert.equal(full.address, '789 Projection Ave');
  assert.equal(full.url, 'https://maps.example.test/proj');
  assert.equal(full.category, 'Restaurant');
  assert.equal(full.rating, 4.2);
  assert.equal(full.reviewsCount, 37);
  assert.equal(full.phoneNumber, '+1 555-0199');
  assert.equal(full.website, 'https://proj.example.test');
  assert.deepEqual(full.fieldStatus, { name: 'present', coordinate: 'present' });

  assert.equal(zero.rating, 0);
  assert.equal(zero.reviewsCount, 0);
  assert.equal(zero.address, null);
  assert.equal(zero.url, null);
  assert.equal(zero.category, null);
  assert.equal(zero.phoneNumber, null);
  assert.equal(zero.website, null);
  assert.deepEqual(zero.fieldStatus, { name: 'present', coordinate: 'not_present' });

  for (const field of ['address', 'url', 'category', 'rating', 'reviewsCount', 'phoneNumber', 'website']) {
    assert.equal(absent[field], null, `expected absent ${field} to project as null`);
  }
  assert.deepEqual(absent.fieldStatus, { name: 'not_present', coordinate: 'not_present' });
}, [
  {
    id: 'p-full',
    name: 'Full',
    coordinate: { latitude: 0, longitude: 0 },
    address: '789 Projection Ave',
    url: 'https://maps.example.test/proj',
    category: 'Restaurant',
    rating: 4.2,
    reviewsCount: 37,
    phoneNumber: '+1 555-0199',
    website: 'https://proj.example.test',
  },
  { id: 'p-zero', name: 'Zero', rating: 0, reviewsCount: 0 },
  { id: 'p-absent' },
]));

function multiCellFixture(fn, cellCandidates) {
  const dir = mkdtempSync(join(tmpdir(), 'projection-multi-'));
  const checkpoint = join(dir, 'state.db');
  try {
    let state = createTraversal(
      validateGeometry({ seed: { latitude: 0, longitude: 0 }, spacing: 100, area: { type: 'bbox', south: -1, north: 1, west: -1, east: 1 } }),
      { cells: Math.max(5, cellCandidates.length + 2), submissions: cellCandidates.length, activeTime: 100 },
    );
    for (let index = 0; index < cellCandidates.length; index++) {
      const key = state.queue[0];
      state = reserveSubmission(admitNextCell(state), key);
      const id = `synthetic-${index + 1}`;
      state = { ...state, attempts: state.attempts.map(a => a.cellKey === key && a.status === 'reserved' ? { ...a, status: 'dispatched', knownId: id } : a) };
      state = observeKnownId(state, key, id, 0);
      state = applyDiscoveryResult(state, key, { status: 'success', candidates: cellCandidates[index] });
    }
    DurableState.createBound(checkpoint, 'a'.repeat(64), state);
    fn({ checkpoint, state });
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('default export attaches uniform projection metadata and omits uniqueProviderPlaceIds', () => fixture(({ checkpoint }) => {
  const result = projectV2Checkpoint({ checkpoint });
  assert.deepEqual(result.projection, {
    insideOnly: false,
    dedupe: null,
    counts: {
      rawObservations: 3,
      insideObservations: 1,
      outsideObservations: 1,
      unverifiedObservations: 1,
      exportedObservations: 3,
    },
    caveats: {
      exhaustive: false,
      returnedPlacesFiltered: false,
      hasPartialOrUnresolvedGaps: false,
    },
  });
  assert.equal(Object.hasOwn(result.projection.counts, 'uniqueProviderPlaceIds'), false);
}, [
  { id: 'inside-1', coordinate: { latitude: 0, longitude: 0 }, verifiedCanonicalKey: 'place:in' },
  { id: 'outside-1', coordinate: { latitude: 5, longitude: 5 }, verifiedCanonicalKey: 'place:out' },
  { id: 'unverified-1' },
]));

test('insideOnly filters strictly to inside observations and drops empty verifiedPlaces groups', () => fixture(({ checkpoint }) => {
  const result = projectV2Checkpoint({ checkpoint, insideOnly: true });
  assert.deepEqual(result.projection, {
    insideOnly: true,
    dedupe: null,
    counts: {
      rawObservations: 5,
      insideObservations: 2,
      outsideObservations: 2,
      unverifiedObservations: 1,
      exportedObservations: 2,
    },
    caveats: {
      exhaustive: false,
      returnedPlacesFiltered: true,
      hasPartialOrUnresolvedGaps: false,
    },
  });
  assert.equal(Object.hasOwn(result.projection.counts, 'uniqueProviderPlaceIds'), false);
  assert.deepEqual(result.verifiedPlaces.map(g => g.canonicalKey), ['place:mixed']);
  assert.deepEqual(result.verifiedPlaces[0].observations.map(o => o.candidateId), ['inside-verified']);
  assert.deepEqual(result.unverifiedObservations.map(o => o.candidateId), ['inside-unverified']);
}, [
  { id: 'inside-verified', coordinate: { latitude: 0, longitude: 0 }, verifiedCanonicalKey: 'place:mixed' },
  { id: 'outside-verified', coordinate: { latitude: 5, longitude: 5 }, verifiedCanonicalKey: 'place:mixed' },
  { id: 'outside-only-group', coordinate: { latitude: 6, longitude: 6 }, verifiedCanonicalKey: 'place:drop-me' },
  { id: 'inside-unverified', coordinate: { latitude: 0.5, longitude: 0.5 } },
  { id: 'no-coord-unverified' },
]));

test('dedupe groups by provider_place_id in code-unit order with explicit unverified-identity label', () => fixture(({ checkpoint }) => {
  const result = projectV2Checkpoint({ checkpoint, dedupe: true });
  assert.equal(result.version, 2);
  assert.equal('verifiedPlaces' in result, false);
  assert.equal('unverifiedObservations' in result, false);
  assert.deepEqual(result.projection, {
    insideOnly: false,
    dedupe: {
      mode: 'provider_place_id',
      verifiedIdentity: false,
      note: 'Grouped by provider-reported place_id (candidateId); not independently verified canonical identity.',
    },
    counts: {
      rawObservations: 3,
      insideObservations: 1,
      outsideObservations: 1,
      unverifiedObservations: 1,
      exportedObservations: 3,
      uniqueProviderPlaceIds: 2,
    },
    caveats: {
      exhaustive: false,
      returnedPlacesFiltered: false,
      hasPartialOrUnresolvedGaps: false,
    },
  });
  assert.deepEqual(result.providerPlaceIdGroups.map(g => g.providerPlaceId), ['place:Z', 'place:a']);
  assert.equal(result.providerPlaceIdGroups[0].grouping, 'provider_place_id');
  assert.equal(result.providerPlaceIdGroups[0].verifiedIdentity, false);
}, [
  { id: 'place:a', coordinate: { latitude: 0, longitude: 0 }, verifiedCanonicalKey: 'vk:1' },
  { id: 'place:a', coordinate: { latitude: 5, longitude: 5 } },
  { id: 'place:Z' },
]));

test('dedupe representative merge preserves numeric zero, pairs coordinate and classification, and sorts provenance', () => multiCellFixture(({ checkpoint }) => {
  const result = projectV2Checkpoint({ checkpoint, dedupe: true });
  assert.deepEqual(result.providerPlaceIdGroups?.map(g => g.providerPlaceId), ['p-all-null', 'p-merged']);

  const allNull = result.providerPlaceIdGroups[0];
  assert.equal(allNull.coordinate, null);
  assert.equal(allNull.classification, 'unverified');
  assert.equal(allNull.name, null);
  assert.deepEqual(allNull.verifiedCanonicalKeys, []);
  assert.equal(allNull.observationCount, 2);

  const merged = result.providerPlaceIdGroups[1];
  assert.equal(merged.name, 'Later Name');
  assert.equal(merged.rating, 0);
  assert.equal(merged.reviewsCount, 0);
  assert.equal(merged.address, '123 Main St');
  assert.equal(merged.url, 'https://maps.example.test/p');
  assert.equal(merged.category, 'Cafe');
  assert.equal(merged.phoneNumber, '+1 555-0100');
  assert.equal(merged.website, 'https://cafe.example.test');
  assert.deepEqual(merged.coordinate, { latitude: 5, longitude: 5 });
  assert.equal(merged.classification, 'outside');
  assert.equal(merged.observationCount, 3);
  assert.deepEqual(merged.sourceCells, ['0,0', '0,1']);
  assert.deepEqual(merged.verifiedCanonicalKeys, ['vk:B', 'vk:a']);
  assert.equal(merged.observationIds.length, 3);
  assert.deepEqual(merged.observations.map(o => o.observationId), merged.observationIds);
}, [
  [
    { id: 'p-merged', rating: 0, reviewsCount: 0, verifiedCanonicalKey: 'vk:a' },
    { id: 'p-merged', name: 'Later Name', coordinate: { latitude: 5, longitude: 5 }, address: '123 Main St', rating: 4.5, reviewsCount: 99, verifiedCanonicalKey: 'vk:B' },
    { id: 'p-all-null' },
  ],
  [
    { id: 'p-merged', name: 'Ignored Name', coordinate: { latitude: 0, longitude: 0 }, url: 'https://maps.example.test/p', category: 'Cafe', phoneNumber: '+1 555-0100', website: 'https://cafe.example.test', verifiedCanonicalKey: 'vk:a' },
    { id: 'p-all-null' },
  ],
]));

test('insideOnly runs strictly before dedupe so every group and provenance entry is inside', () => multiCellFixture(({ checkpoint }) => {
  const result = projectV2Checkpoint({ checkpoint, insideOnly: true, dedupe: true });
  assert.deepEqual(result.projection?.counts, {
    rawObservations: 4,
    insideObservations: 2,
    outsideObservations: 1,
    unverifiedObservations: 1,
    exportedObservations: 2,
    uniqueProviderPlaceIds: 1,
  });
  assert.equal(result.projection.insideOnly, true);
  assert.equal(result.projection.caveats.returnedPlacesFiltered, true);
  assert.deepEqual(result.providerPlaceIdGroups.map(g => g.providerPlaceId), ['p-mixed']);
  const group = result.providerPlaceIdGroups[0];
  assert.equal(group.classification, 'inside');
  assert.deepEqual(group.coordinate, { latitude: 0, longitude: 0 });
  assert.equal(group.observationCount, 2);
  assert.deepEqual(group.sourceCells, ['0,0', '0,1']);
  assert.equal(group.observations.every(o => o.classification === 'inside'), true);
}, [
  [
    { id: 'p-mixed', coordinate: { latitude: 5, longitude: 5 }, name: 'Outside First' },
    { id: 'p-mixed', coordinate: { latitude: 0, longitude: 0 }, name: 'Inside Cell 0' },
    { id: 'p-outside-only', coordinate: null },
  ],
  [
    { id: 'p-mixed', coordinate: { latitude: 0.1, longitude: 0.1 }, name: 'Inside Cell 1' },
  ],
]));

test('hasPartialOrUnresolvedGaps distinguishes unresolved, legacy null, and detail gaps from resolved or skipped', () => fixture(({ checkpoint, state }) => {
  const write = next => {
    const durable = DurableState.openBound(checkpoint, 'a'.repeat(64));
    durable.writeTraversal(next);
    durable.close();
  };

  // Baseline: no gaps -> false
  assert.equal(projectV2Checkpoint({ checkpoint }).projection?.caveats?.hasPartialOrUnresolvedGaps, false);

  // Resolved and skipped discovery gaps only -> false
  write({
    ...state,
    gaps: [
      { id: 'g1', cellKey: '0,0', cause: 'failed', scope: 'isolated', status: 'resolved' },
      { id: 'g2', cellKey: '0,1', cause: 'failed', scope: 'isolated', status: 'skipped' },
    ],
  });
  assert.equal(projectV2Checkpoint({ checkpoint }).projection?.caveats?.hasPartialOrUnresolvedGaps, false);

  // Unresolved discovery gap -> true
  write({
    ...state,
    gaps: [{ id: 'g3', cellKey: '0,0', cause: 'failed', scope: 'isolated', status: 'unresolved' }],
  });
  assert.equal(projectV2Checkpoint({ checkpoint }).projection?.caveats?.hasPartialOrUnresolvedGaps, true);

  // Legacy null status (e.g. isolated partial cap-hit gap without explicit status) -> true
  write({
    ...state,
    gaps: [{ cellKey: '0,0', cause: 'partial', scope: 'isolated' }],
  });
  assert.equal(projectV2Checkpoint({ checkpoint }).projection?.caveats?.hasPartialOrUnresolvedGaps, true);
}));

test('v2 projects 11 discovery detail fields and 6 website-ascertainment fields on both occurrences and deduped groups', () => multiCellFixture(({ checkpoint }) => {
  const handle = DurableState.openForEnrichment(checkpoint);
  try {
    handle.upsertPlaceEnrichment({
      providerPlaceId: 'p-enriched',
      websiteStatus: 'own_website',
      websiteEvidenceSource: 'http_verify',
      candidateUrl: 'https://enriched.example',
      verifiedWebsite: 'https://enriched.example/',
      httpStatus: 200,
      httpReason: 'ok',
      pageTitle: 'Enriched',
      note: null,
      checkedAt: '2026-12-19T05:00:00.000Z',
    });
    handle.releaseOwner();
  } finally {
    handle.close();
  }

  const nonDeduped = projectV2Checkpoint({ checkpoint });
  const enrichedObs = nonDeduped.unverifiedObservations.filter(o => o.candidateId === 'p-enriched');
  assert.equal(enrichedObs.length, 2);
  assert.equal(enrichedObs[0].permanentlyClosed, false);
  assert.equal(enrichedObs[0].cid, null);
  assert.equal(enrichedObs[1].cid, 'cid-999');
  assert.deepEqual(enrichedObs[1].openHours, { Tue: '10-18' });
  for (const obs of enrichedObs) {
    assert.equal(obs.websiteStatus, 'own_website');
    assert.equal(obs.websiteEvidenceSource, 'http_verify');
    assert.equal(obs.verifiedWebsite, 'https://enriched.example/');
    assert.equal(obs.httpStatus, 200);
    assert.equal(obs.httpReason, 'ok');
    assert.equal(obs.websiteCheckedAt, '2026-12-19T05:00:00.000Z');
  }

  const baselineSocial = nonDeduped.unverifiedObservations.find(o => o.candidateId === 'p-social');
  assert.equal(baselineSocial.websiteStatus, 'social_or_directory');
  assert.equal(baselineSocial.websiteEvidenceSource, 'maps_discovery');
  assert.equal(baselineSocial.verifiedWebsite, null);
  assert.equal(baselineSocial.httpStatus, null);
  assert.equal(baselineSocial.httpReason, 'social_or_directory');
  assert.equal(baselineSocial.websiteCheckedAt, null);

  const deduped = projectV2Checkpoint({ checkpoint, dedupe: true });
  const groupEnriched = deduped.providerPlaceIdGroups.find(g => g.providerPlaceId === 'p-enriched');
  assert.equal(groupEnriched.permanentlyClosed, false);
  assert.equal(groupEnriched.temporarilyClosed, false);
  assert.equal(groupEnriched.isClaimed, true);
  assert.deepEqual(groupEnriched.allCategories, ['Cafe', 'Roastery']);
  assert.equal(groupEnriched.cid, 'cid-999');
  assert.equal(groupEnriched.reservationLink, 'https://book.example');
  assert.deepEqual(groupEnriched.openHours, { Tue: '10-18' });
  assert.deepEqual(groupEnriched.webResults, [{ title: 'T', link: 'https://enriched.example' }]);
  assert.equal(groupEnriched.description, 'Desc');
  assert.deepEqual(groupEnriched.about, [{ id: 'a1' }]);
  assert.deepEqual(groupEnriched.servicesProvided, ['Takeout']);
  assert.equal(groupEnriched.websiteStatus, 'own_website');
  assert.equal(groupEnriched.websiteEvidenceSource, 'http_verify');
  assert.equal(groupEnriched.verifiedWebsite, 'https://enriched.example/');
  assert.equal(groupEnriched.httpStatus, 200);
  assert.equal(groupEnriched.httpReason, 'ok');
  assert.equal(groupEnriched.websiteCheckedAt, '2026-12-19T05:00:00.000Z');

  const groupSocial = deduped.providerPlaceIdGroups.find(g => g.providerPlaceId === 'p-social');
  assert.equal(groupSocial.websiteStatus, 'social_or_directory');
  assert.equal(groupSocial.websiteEvidenceSource, 'maps_discovery');
  assert.equal(groupSocial.verifiedWebsite, null);
  assert.equal(groupSocial.httpStatus, null);
  assert.equal(groupSocial.httpReason, 'social_or_directory');
  assert.equal(groupSocial.websiteCheckedAt, null);
}, [
  [
    {
      id: 'p-enriched',
      coordinate: { latitude: 0, longitude: 0 },
      website: 'https://enriched.example',
      permanentlyClosed: false,
      temporarilyClosed: false,
      isClaimed: true,
    },
    {
      id: 'p-social',
      coordinate: { latitude: 0, longitude: 0 },
      website: 'https://facebook.com/social',
    },
  ],
  [
    {
      id: 'p-enriched',
      coordinate: { latitude: 0, longitude: 0 },
      permanentlyClosed: true,
      openHours: { Tue: '10-18' },
      allCategories: ['Cafe', 'Roastery'],
      cid: 'cid-999',
      reservationLink: 'https://book.example',
      webResults: [{ title: 'T', link: 'https://enriched.example' }],
      description: 'Desc',
      about: [{ id: 'a1' }],
      servicesProvided: ['Takeout'],
    },
  ],
]));
