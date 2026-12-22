import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { DurableState } from '../dist/durable-state.js';
import {
  admitNextCell,
  applyDiscoveryResult,
  createTraversal,
  observeKnownId,
  reserveSubmission,
  validateGeometry,
} from '../dist/index.js';
import * as operator from '../dist/operator.js';
import { projectV2Checkpoint } from '../dist/operator-v2-projection-internal.js';

const EMPTY_ENRICHMENT = {
  totalUniquePlaces: 0,
  ascertainedOwnWebsite: 0,
  byStatus: {
    own_website: 0,
    social_or_directory: 0,
    broken_or_parked: 0,
    no_website_found: 0,
    unverified: 0,
  },
};
const EMPTY_HARVEST = {
  eligibleOwnWebsite: 0,
  harvested: 0,
  byStatus: {
    ok: 0,
    blocked: 0,
    js_shell: 0,
    fetch_error: 0,
  },
};
const NULL_DETAILS_AND_BASELINE_WEBSITE = {
  openHours: null,
  permanentlyClosed: null,
  temporarilyClosed: null,
  isClaimed: null,
  allCategories: null,
  cid: null,
  reservationLink: null,
  webResults: null,
  description: null,
  about: null,
  servicesProvided: null,
  websiteStatus: 'unverified',
  websiteEvidenceSource: 'none',
  verifiedWebsite: null,
  httpStatus: null,
  httpReason: null,
  websiteCheckedAt: null,
  harvestStatus: null,
  harvestedPagesCount: null,
  harvestedEmails: null,
  harvestedPhones: null,
  harvestedSocials: null,
  harvestedTechSignals: null,
  harvestJsonLd: null,
  harvestedAt: null,
};
const cli = new URL('../dist/cli.js', import.meta.url);
const geometry = { seed: { latitude: 0, longitude: 0 }, spacing: 100, area: { type: 'radius', radius: 200 } };

test('status and export reject a missing checkpoint without creating it', () => {
  const directory = mkdtempSync(join(tmpdir(), 'inspection-'));
  const checkpoint = join(directory, 'missing.db');
  try {
    assert.throws(() => operator.status({ checkpoint }));
    assert.throws(() => operator.exportResults({ checkpoint }));
    assert.equal(existsSync(checkpoint), false);
    assert.deepEqual(readdirSync(directory), []);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('CLI exposes status and export and rejects missing checkpoints with empty stdout', () => {
  const directory = mkdtempSync(join(tmpdir(), 'inspection-cli-'));
  try {
    for (const command of ['status', 'export']) {
      const result = spawnSync(process.execPath, [new URL(cli).pathname, command, '--checkpoint', join(directory, 'missing.db')], { encoding: 'utf8' });
      assert.equal(result.status, 1);
      assert.equal(result.stdout, '');
      assert.match(result.stderr, /unable to open database file/i);
    }
    assert.deepEqual(readdirSync(directory), []);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('read-only status reports the exact document for a stale owner with genuine clean-pause evidence', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'inspection-stale-pause-'));
  const checkpoint = join(directory, 'state.db');
  const fixtureBytes = Buffer.from('synthetic fixture identity');
  try {
    const fixtureIdentity = createHash('sha256').update(fixtureBytes).digest('hex');
    DurableState.createBound(checkpoint, fixtureIdentity, createTraversal(validateGeometry(geometry), { cells: 1, submissions: 2, activeTime: 100 }));
    const state = DurableState.openBound(checkpoint, fixtureIdentity);
    try { state.transitionTraversal(v => ({ ...v, paused: true, recoveryPending: false, cleanPauseEvidence: { evidence: 'synthetic operator-confirmed clean pause' } })); } finally { state.close(); }
    const raw = new DatabaseSync(checkpoint);
    raw.prepare('INSERT OR REPLACE INTO owner(id,pid) VALUES(1,?)').run(2147483647);
    raw.close();
    assert.deepEqual(operator.status({ checkpoint }), {
      version: 1, state: 'paused', headline: 'paused', conditions: ['paused'],
      geometry: { seed: { latitude: 0, longitude: 0 }, spacing: 100, area: { type: 'radius', radius: 200 } },
      limits: { cells: 1, submissions: 2, activeTime: 100 },
      counters: { admitted: 1, submissions: 0, activeTime: 0 },
      frontier: { queued: ['0,0'], running: [], parked: [], blocked: [], discoveryExhausted: false },
      discoveryGaps: [],
      coverage: { cellCenterEligibility: true, returnedPlacesFiltered: false, exhaustive: false },
      enrichment: EMPTY_ENRICHMENT,
      harvest: EMPTY_HARVEST,
    });
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('CLI emits successful status and export documents for an existing checkpoint', () => {
  const directory = mkdtempSync(join(tmpdir(), 'inspection-cli-success-'));
  const checkpoint = join(directory, 'state.db');
  const fixtureIdentity = createHash('sha256').update('synthetic fixture identity').digest('hex');
  try {
    DurableState.createBound(checkpoint, fixtureIdentity, createTraversal(validateGeometry(geometry), { cells: 1, submissions: 2, activeTime: 100 }));
    const expectedStatus = {
      version: 1, state: 'idle', headline: 'ready', conditions: [],
      geometry: { seed: { latitude: 0, longitude: 0 }, spacing: 100, area: { type: 'radius', radius: 200 } },
      limits: { cells: 1, submissions: 2, activeTime: 100 },
      counters: { admitted: 1, submissions: 0, activeTime: 0 },
      frontier: { queued: ['0,0'], running: [], parked: [], blocked: [], discoveryExhausted: false },
      discoveryGaps: [],
      coverage: { cellCenterEligibility: true, returnedPlacesFiltered: false, exhaustive: false },
      enrichment: EMPTY_ENRICHMENT,
      harvest: EMPTY_HARVEST,
    };
    const expectedExport = {
      version: 2,
      status: expectedStatus,
      projection: {
        insideOnly: false,
        dedupe: null,
        counts: {
          rawObservations: 0,
          insideObservations: 0,
          outsideObservations: 0,
          unverifiedObservations: 0,
          exportedObservations: 0,
        },
        caveats: {
          exhaustive: false,
          returnedPlacesFiltered: false,
          hasPartialOrUnresolvedGaps: false,
        },
      },
      verifiedPlaces: [],
      unverifiedObservations: [],
    };
    const libraryExport = operator.exportResults({ checkpoint });
    assert.deepEqual(libraryExport, expectedExport);
    assert.equal(libraryExport.version, 2);
    for (const command of ['status', 'export']) {
      const result = spawnSync(process.execPath, [new URL(cli).pathname, command, '--checkpoint', checkpoint], { encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stderr, '');
      const document = JSON.parse(result.stdout);
      if (command === 'status') assert.deepEqual(document, expectedStatus);
      else {
        assert.deepEqual(document, expectedExport);
        assert.equal(result.stdout, `${JSON.stringify(expectedExport)}\n`);
      }
    }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('default and json library export select the rich version 2 projection', () => {
  const directory = mkdtempSync(join(tmpdir(), 'inspection-json-'));
  const checkpoint = join(directory, 'state.db');
  try {
    DurableState.createBound(checkpoint, createHash('sha256').update('fixture').digest('hex'), createTraversal(validateGeometry(geometry), { cells: 1, submissions: 2, activeTime: 100 }));
    const projected = projectV2Checkpoint({ checkpoint });
    const bare = operator.exportResults({ checkpoint });
    assert.equal(bare.version, 2);
    assert.deepEqual(bare, projected);
    const explicit = operator.exportResults({ checkpoint, format: 'json' });
    assert.equal(explicit.version, 2);
    assert.deepEqual(explicit, projected);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('library export rejects v1, v2, and unknown formats', () => {
  const directory = mkdtempSync(join(tmpdir(), 'inspection-reject-format-'));
  const checkpoint = join(directory, 'state.db');
  try {
    DurableState.createBound(checkpoint, createHash('sha256').update('fixture').digest('hex'), createTraversal(validateGeometry(geometry), { cells: 1, submissions: 2, activeTime: 100 }));
    for (const format of ['v1', 'v2', 'unknown']) {
      assert.throws(() => operator.exportResults({ checkpoint, format }), /Unsupported export format/);
    }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('CLI defaults to version 2 json export and rejects v1, v2, unknown, and repeated formats', () => {
  const directory = mkdtempSync(join(tmpdir(), 'inspection-json-cli-'));
  const checkpoint = join(directory, 'state.db');
  try {
    DurableState.createBound(checkpoint, createHash('sha256').update('fixture').digest('hex'), createTraversal(validateGeometry(geometry), { cells: 1, submissions: 2, activeTime: 100 }));
    const invoke = (...args) => spawnSync(process.execPath, [new URL(cli).pathname, 'export', '--checkpoint', checkpoint, ...args], { encoding: 'utf8' });
    const bare = invoke();
    assert.equal(bare.status, 0, bare.stderr);
    assert.equal(JSON.parse(bare.stdout).version, 2);
    const explicit = invoke('--format', 'json');
    assert.equal(explicit.status, 0, explicit.stderr);
    assert.equal(JSON.parse(explicit.stdout).version, 2);
    assert.deepEqual(JSON.parse(explicit.stdout), JSON.parse(bare.stdout));
    for (const format of ['v1', 'v2', 'unknown']) {
      const rejected = invoke('--format', format);
      assert.notEqual(rejected.status, 0);
      assert.equal(rejected.stdout, '');
      assert.match(rejected.stderr, /Unsupported export format/);
    }
    assert.notEqual(invoke('--format', 'json', '--format', 'json').status, 0);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('read-only inspection rejects unsupported and corrupt checkpoints without repairing them', () => {
  const directory = mkdtempSync(join(tmpdir(), 'inspection-corrupt-'));
  const checkpoint = join(directory, 'state.db');
  const fixtureIdentity = createHash('sha256').update('synthetic fixture identity').digest('hex');
  try {
    DurableState.createBound(checkpoint, fixtureIdentity, createTraversal(validateGeometry(geometry), { cells: 1, submissions: 2, activeTime: 100 }));
    const db = new DatabaseSync(checkpoint);
    try {
      db.prepare('UPDATE checkpoint SET version=99 WHERE id=1').run();
      assert.throws(() => operator.status({ checkpoint }), /Unsupported or missing checkpoint schema version/);
      assert.equal(db.prepare('SELECT version FROM checkpoint WHERE id=1').get().version, 99);
      db.prepare('UPDATE checkpoint SET version=1 WHERE id=1').run();
      db.prepare('UPDATE traversal SET payload=? WHERE id=1').run('{');
      assert.throws(() => operator.exportResults({ checkpoint }));
      assert.equal(db.prepare('SELECT payload FROM traversal WHERE id=1').get().payload, '{');
    } finally { db.close(); }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('status reports every simultaneous v1 condition with the required headline precedence', () => {
  const directory = mkdtempSync(join(tmpdir(), 'inspection-conditions-'));
  const checkpoint = join(directory, 'state.db');
  const fixtureIdentity = createHash('sha256').update('synthetic fixture identity').digest('hex');
  try {
    DurableState.createBound(checkpoint, fixtureIdentity, createTraversal(validateGeometry(geometry), { cells: 1, submissions: 2, activeTime: 100 }));
    const db = new DatabaseSync(checkpoint);
    const state = JSON.parse(db.prepare('SELECT payload FROM traversal WHERE id=1').get().payload);
    state.limits.submissions = 0;
    state.limits.activeTime = 0;
    Object.assign(state, { submissions: 0, activeTime: 0, activeInterval: true, recoveryPending: true, paused: true, cancelled: true, blocked: ['1,0'] });
    state.gaps.push({ cellKey: '0,0', cause: 'uncertain', scope: 'global', status: 'unresolved' });
    db.prepare('UPDATE traversal SET payload=? WHERE id=1').run(JSON.stringify(state));
    db.close();
    const result = spawnSync(process.execPath, [new URL(cli).pathname, 'status', '--checkpoint', checkpoint], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, '');
    const actual = JSON.parse(result.stdout);
    assert.deepEqual(actual, {
      version: 1, state: 'potentially_interrupted', headline: 'recovery_pending',
      conditions: ['active_time', 'cancelled', 'cells', 'global_gap', 'paused', 'recovery_pending', 'submissions'],
      geometry: { seed: { latitude: 0, longitude: 0 }, spacing: 100, area: { type: 'radius', radius: 200 } },
      limits: { cells: 1, submissions: 0, activeTime: 0 },
      counters: { admitted: 1, submissions: 0, activeTime: 0 },
      frontier: { queued: ['0,0'], running: [], parked: [], blocked: ['1,0'], discoveryExhausted: false },
      discoveryGaps: [{ id: null, cellKey: '0,0', cause: 'uncertain', scope: 'global', status: 'unresolved' }],
      coverage: { cellCenterEligibility: true, returnedPlacesFiltered: false, exhaustive: false },
      enrichment: EMPTY_ENRICHMENT,
      harvest: EMPTY_HARVEST,
    });
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('export retains exact bbox-boundary and outside occurrences without filtering', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'inspection-boundary-'));
  const checkpoint = join(directory, 'state.db');
  const fixturePath = join(directory, 'fixture.json');
  const bbox = { seed: { latitude: 0, longitude: 0 }, spacing: 100, area: { type: 'bbox', south: 0, north: 1, west: 0, east: 1 } };
  try {
    writeFileSync(fixturePath, JSON.stringify({ version: 1, discoveries: { 'work:0,0': { id: 'seed', observationId: 'seed' } }, observations: { seed: { result: { status: 'success', candidates: [
      { id: 'boundary', coordinate: { latitude: 1, longitude: 1 }, verifiedCanonicalKey: 'boundary-key' },
      { id: 'outside', coordinate: { latitude: 1.000001, longitude: 1 }, verifiedCanonicalKey: 'outside-key' },
    ] }, elapsed: 0 } } }));
    await operator.start({ checkpoint, fixture: fixturePath, geometry: bbox, limits: { cells: 1, submissions: 1, activeTime: 5000 }, onPreflight() {} });
    const document = operator.exportResults({ checkpoint });
    assert.deepEqual(document.verifiedPlaces, [
      { canonicalKey: 'boundary-key', observations: [{ candidateId: 'boundary', name: null, coordinate: { latitude: 1, longitude: 1 }, address: null, url: null, category: null, rating: null, reviewsCount: null, phoneNumber: null, website: null, ...NULL_DETAILS_AND_BASELINE_WEBSITE, classification: 'inside', fieldStatus: { name: 'not_present', coordinate: 'present' }, sourceCell: '0,0', workId: 'work:0,0', attemptId: 'work:0,0:attempt:1', observationId: 'work:0,0:attempt:1:observation:1', occurrence: 1 }] },
      { canonicalKey: 'outside-key', observations: [{ candidateId: 'outside', name: null, coordinate: { latitude: 1.000001, longitude: 1 }, address: null, url: null, category: null, rating: null, reviewsCount: null, phoneNumber: null, website: null, ...NULL_DETAILS_AND_BASELINE_WEBSITE, classification: 'outside', fieldStatus: { name: 'not_present', coordinate: 'present' }, sourceCell: '0,0', workId: 'work:0,0', attemptId: 'work:0,0:attempt:1', observationId: 'work:0,0:attempt:1:observation:2', occurrence: 2 }] },
    ]);
    assert.equal(document.status.geometry.area.type, 'bbox');
    assert.equal(document.status.coverage.returnedPlacesFiltered, false);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('status reports an exact live-owner interrupted snapshot without recovery mutation', () => {
  const directory = mkdtempSync(join(tmpdir(), 'inspection-live-owner-'));
  const checkpoint = join(directory, 'state.db');
  const fixtureIdentity = createHash('sha256').update('synthetic fixture identity').digest('hex');
  try {
    DurableState.createBound(checkpoint, fixtureIdentity, createTraversal(validateGeometry(geometry), { cells: 1, submissions: 2, activeTime: 100 }));
    const db = new DatabaseSync(checkpoint);
    db.prepare('INSERT INTO owner(id,pid) VALUES(1,?)').run(process.pid);
    const state = JSON.parse(db.prepare('SELECT payload FROM traversal WHERE id=1').get().payload);
    state.activeInterval = true;
    db.prepare('UPDATE traversal SET payload=? WHERE id=1').run(JSON.stringify(state));
    db.close();
    const result = spawnSync(process.execPath, [new URL(cli).pathname, 'status', '--checkpoint', checkpoint], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), {
      version: 1, state: 'potentially_interrupted', headline: 'recovery_pending', conditions: ['recovery_pending'],
      geometry: { seed: { latitude: 0, longitude: 0 }, spacing: 100, area: { type: 'radius', radius: 200 } },
      limits: { cells: 1, submissions: 2, activeTime: 100 }, counters: { admitted: 1, submissions: 0, activeTime: 0 },
      frontier: { queued: ['0,0'], running: [], parked: [], blocked: [], discoveryExhausted: false },
      discoveryGaps: [],
      coverage: { cellCenterEligibility: true, returnedPlacesFiltered: false, exhaustive: false },
      enrichment: EMPTY_ENRICHMENT,
      harvest: EMPTY_HARVEST,
    });
    const readback = new DatabaseSync(checkpoint, { readOnly: true });
    try {
      assert.equal(readback.prepare('SELECT pid FROM owner WHERE id=1').get().pid, process.pid);
      assert.equal(JSON.parse(readback.prepare('SELECT payload FROM traversal WHERE id=1').get().payload).recoveryPending, false);
    } finally { readback.close(); }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('read-only export rejects duplicate observation IDs', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'inspection-duplicate-observation-'));
  const checkpoint = join(directory, 'state.db');
  const fixturePath = join(directory, 'fixture.json');
  try {
    writeFileSync(fixturePath, JSON.stringify({ version: 1, discoveries: { 'work:0,0': { id: 'seed', observationId: 'seed' } }, observations: { seed: { result: { status: 'success', candidates: [
      { id: 'first', verifiedCanonicalKey: 'first-key' },
      { id: 'second', verifiedCanonicalKey: 'second-key' },
    ] }, elapsed: 0 } } }));
    await operator.start({ checkpoint, fixture: fixturePath, geometry, limits: { cells: 1, submissions: 1, activeTime: 5000 }, onPreflight() {} });
    const db = new DatabaseSync(checkpoint);
    const state = JSON.parse(db.prepare('SELECT payload FROM traversal WHERE id=1').get().payload);
    state.candidates[1].observationId = state.candidates[0].observationId;
    db.prepare('UPDATE traversal SET payload=? WHERE id=1').run(JSON.stringify(state));
    db.close();
    assert.throws(() => operator.exportResults({ checkpoint }), /Corrupt traversal checkpoint/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('read-only export preserves occurrence provenance and classifies a live-appearing owner', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'inspection-export-'));
  const checkpoint = join(directory, 'state.db');
  const fixturePath = join(directory, 'fixture.json');
  try {
    writeFileSync(fixturePath, JSON.stringify({ version: 1, discoveries: { 'work:0,0': { id: 'seed', observationId: 'seed' } }, observations: { seed: { result: { status: 'success', candidates: [
      { id: 'unverified' },
      { id: 'inside-one', coordinate: { latitude: 0, longitude: 0 }, verifiedCanonicalKey: 'canonical' },
      { id: 'outside', coordinate: { latitude: 5, longitude: 6 }, verifiedCanonicalKey: 'canonical' },
      { id: 'inside-two', coordinate: { latitude: 0.0001, longitude: 0.0001 }, verifiedCanonicalKey: 'canonical' },
      { id: 'other', coordinate: { latitude: 0, longitude: 0 }, verifiedCanonicalKey: 'other-key' },
    ] }, elapsed: 0 } } }));
    await operator.start({ checkpoint, fixture: fixturePath, geometry, limits: { cells: 1, submissions: 1, activeTime: 5000 }, onPreflight() {} });
    const db = new DatabaseSync(checkpoint);
    db.prepare('INSERT INTO owner(id,pid) VALUES(1,?)').run(process.pid); db.close();
    const before = new DatabaseSync(checkpoint, { readOnly: true });
    let beforeTraversal; let beforeOwner;
    try {
      beforeTraversal = before.prepare('SELECT payload FROM traversal WHERE id=1').get().payload;
      beforeOwner = before.prepare('SELECT pid FROM owner WHERE id=1').get().pid;
    } finally { before.close(); }
    const document = operator.exportResults({ checkpoint });
    assert.deepEqual(document.verifiedPlaces, [
      { canonicalKey: 'canonical', observations: [
        { candidateId: 'inside-one', name: null, coordinate: { latitude: 0, longitude: 0 }, address: null, url: null, category: null, rating: null, reviewsCount: null, phoneNumber: null, website: null, ...NULL_DETAILS_AND_BASELINE_WEBSITE, classification: 'inside', fieldStatus: { name: 'not_present', coordinate: 'present' }, sourceCell: '0,0', workId: 'work:0,0', attemptId: 'work:0,0:attempt:1', observationId: 'work:0,0:attempt:1:observation:2', occurrence: 2 },
        { candidateId: 'outside', name: null, coordinate: { latitude: 5, longitude: 6 }, address: null, url: null, category: null, rating: null, reviewsCount: null, phoneNumber: null, website: null, ...NULL_DETAILS_AND_BASELINE_WEBSITE, classification: 'outside', fieldStatus: { name: 'not_present', coordinate: 'present' }, sourceCell: '0,0', workId: 'work:0,0', attemptId: 'work:0,0:attempt:1', observationId: 'work:0,0:attempt:1:observation:3', occurrence: 3 },
        { candidateId: 'inside-two', name: null, coordinate: { latitude: 0.0001, longitude: 0.0001 }, address: null, url: null, category: null, rating: null, reviewsCount: null, phoneNumber: null, website: null, ...NULL_DETAILS_AND_BASELINE_WEBSITE, classification: 'inside', fieldStatus: { name: 'not_present', coordinate: 'present' }, sourceCell: '0,0', workId: 'work:0,0', attemptId: 'work:0,0:attempt:1', observationId: 'work:0,0:attempt:1:observation:4', occurrence: 4 },
      ] },
      { canonicalKey: 'other-key', observations: [
        { candidateId: 'other', name: null, coordinate: { latitude: 0, longitude: 0 }, address: null, url: null, category: null, rating: null, reviewsCount: null, phoneNumber: null, website: null, ...NULL_DETAILS_AND_BASELINE_WEBSITE, classification: 'inside', fieldStatus: { name: 'not_present', coordinate: 'present' }, sourceCell: '0,0', workId: 'work:0,0', attemptId: 'work:0,0:attempt:1', observationId: 'work:0,0:attempt:1:observation:5', occurrence: 5 },
      ] },
    ]);
    assert.deepEqual(document.unverifiedObservations, [{ candidateId: 'unverified', name: null, coordinate: null, address: null, url: null, category: null, rating: null, reviewsCount: null, phoneNumber: null, website: null, ...NULL_DETAILS_AND_BASELINE_WEBSITE, classification: 'unverified', fieldStatus: { name: 'not_present', coordinate: 'not_present' }, sourceCell: '0,0', workId: 'work:0,0', attemptId: 'work:0,0:attempt:1', observationId: 'work:0,0:attempt:1:observation:1', occurrence: 1 }]);
    assert.equal(document.status.state, 'potentially_interrupted');
    assert.deepEqual(document.status.conditions, ['cells', 'recovery_pending', 'submissions']);
    const after = new DatabaseSync(checkpoint, { readOnly: true });
    try {
      assert.equal(after.prepare('SELECT pid FROM owner WHERE id=1').get().pid, beforeOwner);
      assert.equal(after.prepare('SELECT payload FROM traversal WHERE id=1').get().payload, beforeTraversal);
      assert.equal(document.status.state, 'potentially_interrupted');
      assert.deepEqual(operator.status({ checkpoint }), document.status);
    } finally { after.close(); }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('exportResults supports insideOnly and dedupe directly on default json export without altering OperatorStatus', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'inspection-projection-flags-'));
  const checkpoint = join(directory, 'state.db');
  const fixturePath = join(directory, 'fixture.json');
  try {
    writeFileSync(fixturePath, JSON.stringify({ version: 1, discoveries: { 'work:0,0': { id: 'seed', observationId: 'seed' } }, observations: { seed: { result: { status: 'success', candidates: [
      { id: 'dup', coordinate: { latitude: 0, longitude: 0 }, verifiedCanonicalKey: 'vk:dup' },
      { id: 'dup', coordinate: { latitude: 5, longitude: 5 } },
      { id: 'out', coordinate: { latitude: 6, longitude: 6 }, verifiedCanonicalKey: 'vk:out' },
    ] }, elapsed: 0 } } }));
    await operator.start({ checkpoint, fixture: fixturePath, geometry, limits: { cells: 1, submissions: 1, activeTime: 5000 }, onPreflight() {} });

    const insideOnly = operator.exportResults({ checkpoint, insideOnly: true });
    assert.equal(insideOnly.version, 2);
    assert.equal(insideOnly.projection?.insideOnly, true);
    assert.equal(insideOnly.projection?.caveats?.returnedPlacesFiltered, true);
    assert.equal(insideOnly.projection?.counts?.exportedObservations, 1);
    assert.equal(insideOnly.status.version, 1);
    assert.equal(insideOnly.status.coverage.returnedPlacesFiltered, false);

    const deduped = operator.exportResults({ checkpoint, dedupe: true });
    assert.equal(deduped.version, 2);
    assert.equal(deduped.projection?.dedupe?.mode, 'provider_place_id');
    assert.equal(deduped.projection?.dedupe?.verifiedIdentity, false);
    assert.equal(deduped.projection?.counts?.uniqueProviderPlaceIds, 2);
    assert.deepEqual(deduped.providerPlaceIdGroups?.map(g => g.providerPlaceId), ['dup', 'out']);
    assert.equal(deduped.status.version, 1);
    assert.equal(deduped.status.coverage.returnedPlacesFiltered, false);

    const statusDoc = operator.status({ checkpoint });
    assert.equal(statusDoc.version, 1);
    assert.equal(statusDoc.coverage.returnedPlacesFiltered, false);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

function withMulticellPartialCheckpoint(fn) {
  const directory = mkdtempSync(join(tmpdir(), 'inspection-cli-multicell-'));
  const checkpoint = join(directory, 'state.db');
  try {
    let state = createTraversal(
      validateGeometry({
        seed: { latitude: 0, longitude: 0 },
        spacing: 100,
        area: { type: 'bbox', south: -1, north: 1, west: -1, east: 1 },
      }),
      { cells: 5, submissions: 2, activeTime: 100 },
    );
    const applyCell = (id, result) => {
      const key = state.queue[0];
      state = reserveSubmission(admitNextCell(state), key);
      state = {
        ...state,
        attempts: state.attempts.map(a => a.cellKey === key && a.status === 'reserved' ? { ...a, status: 'dispatched', knownId: id } : a),
      };
      state = observeKnownId(state, key, id, 0);
      state = applyDiscoveryResult(state, key, result);
    };
    applyCell('obs-1', {
      status: 'partial',
      expand: true,
      gapScope: 'isolated',
      candidates: [
        { id: 'place:shared', name: 'Cafe "Shared", One', coordinate: { latitude: 0, longitude: 0 }, address: '123 Main St', phoneNumber: '+1 555-0100' },
        { id: 'place:outside-only', name: 'Far Place', coordinate: { latitude: 5, longitude: 5 } },
        { id: 'place:unverified-only', name: 'No Coords' },
      ],
    });
    applyCell('obs-2', {
      status: 'success',
      candidates: [
        { id: 'place:shared', name: 'Cafe Shared Two', coordinate: { latitude: 0.1, longitude: 0.1 }, website: 'https://shared.example' },
        { id: 'place:shared', name: 'Cafe Shared Out', coordinate: { latitude: 6, longitude: 6 } },
        { id: 'place:inside-single', name: 'Solo Spot', coordinate: { latitude: -0.1, longitude: 0.2 }, rating: 0, reviewsCount: 0 },
      ],
    });
    DurableState.createBound(checkpoint, 'b'.repeat(64), state);
    fn(checkpoint);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function parseCsv(text) {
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
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  assert.equal(inQuotes, false, 'unterminated quoted field');
  assert.equal(field, '', 'expected trailing newline');
  assert.equal(row.length, 0, 'expected trailing newline');
  return rows;
}

test('CLI bare export --inside-only --dedupe projects multi-cell dedupe and partial gap on stdout with empty stderr', () => withMulticellPartialCheckpoint(checkpoint => {
  const result = spawnSync(process.execPath, [new URL(cli).pathname, 'export', '--checkpoint', checkpoint, '--inside-only', '--dedupe'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  const doc = JSON.parse(result.stdout);
  assert.equal(doc.version, 2);
  assert.deepEqual(doc.projection, {
    insideOnly: true,
    dedupe: {
      mode: 'provider_place_id',
      verifiedIdentity: false,
      note: 'Grouped by provider-reported place_id (candidateId); not independently verified canonical identity.',
    },
    counts: {
      rawObservations: 6,
      insideObservations: 3,
      outsideObservations: 2,
      unverifiedObservations: 1,
      exportedObservations: 3,
      uniqueProviderPlaceIds: 2,
    },
    caveats: {
      exhaustive: false,
      returnedPlacesFiltered: true,
      hasPartialOrUnresolvedGaps: true,
    },
  });
  assert.deepEqual(doc.providerPlaceIdGroups.map(g => g.providerPlaceId), ['place:inside-single', 'place:shared']);
  const shared = doc.providerPlaceIdGroups[1];
  assert.equal(shared.grouping, 'provider_place_id');
  assert.equal(shared.verifiedIdentity, false);
  assert.equal(shared.observationCount, 2);
  assert.deepEqual(shared.sourceCells, ['0,0', '0,1']);
}));

test('CLI export --format json --inside-only --dedupe matches bare export with empty stderr', () => withMulticellPartialCheckpoint(checkpoint => {
  const bare = spawnSync(process.execPath, [new URL(cli).pathname, 'export', '--checkpoint', checkpoint, '--inside-only', '--dedupe'], { encoding: 'utf8' });
  const explicit = spawnSync(process.execPath, [new URL(cli).pathname, 'export', '--checkpoint', checkpoint, '--format', 'json', '--inside-only', '--dedupe'], { encoding: 'utf8' });
  assert.equal(bare.status, 0, bare.stderr);
  assert.equal(explicit.status, 0, explicit.stderr);
  assert.equal(explicit.stderr, '');
  assert.equal(explicit.stdout, bare.stdout);
}));

test('CLI export --format jsonl --inside-only --dedupe emits parseable JSONL on stdout and export_summary on stderr', () => withMulticellPartialCheckpoint(checkpoint => {
  const result = spawnSync(process.execPath, [new URL(cli).pathname, 'export', '--checkpoint', checkpoint, '--format', 'jsonl', '--inside-only', '--dedupe'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.endsWith('\n'), true);
  const rows = result.stdout.slice(0, -1).split('\n').map(line => JSON.parse(line));
  assert.deepEqual(rows.map(r => r.providerPlaceId), ['place:inside-single', 'place:shared']);
  assert.equal(rows[0].rating, 0);
  assert.equal(rows[0].reviewsCount, 0);
  assert.equal(rows[1].grouping, 'provider_place_id');
  assert.equal(rows[1].verifiedIdentity, false);
  assert.equal(Object.hasOwn(rows[1], 'observations'), false);
  assert.equal(rows[1].observationCount, 2);
  assert.deepEqual(rows[1].sourceCells, ['0,0', '0,1']);

  const summary = JSON.parse(result.stderr);
  assert.equal(summary.version, 2);
  assert.equal(summary.type, 'export_summary');
  assert.equal(summary.format, 'jsonl');
  assert.equal(summary.projection.insideOnly, true);
  assert.deepEqual(summary.projection.dedupe, {
    mode: 'provider_place_id',
    verifiedIdentity: false,
    note: 'Grouped by provider-reported place_id (candidateId); not independently verified canonical identity.',
  });
  assert.equal(summary.projection.caveats.hasPartialOrUnresolvedGaps, true);
  assert.equal(summary.projection.caveats.returnedPlacesFiltered, true);
  assert.deepEqual(summary.projection.counts, {
    rawObservations: 6,
    insideObservations: 3,
    outsideObservations: 2,
    unverifiedObservations: 1,
    exportedObservations: 3,
    uniqueProviderPlaceIds: 2,
  });
  assert.equal(summary.status.discoveryGapCount, 1);
}));

test('CLI export --format csv --inside-only --dedupe emits RFC 4180 CSV on stdout and export_summary on stderr', () => withMulticellPartialCheckpoint(checkpoint => {
  const result = spawnSync(process.execPath, [new URL(cli).pathname, 'export', '--checkpoint', checkpoint, '--format', 'csv', '--inside-only', '--dedupe'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.endsWith('\n'), true);
  const rows = parseCsv(result.stdout);
  assert.equal(rows[0].join(','), 'grouping,verifiedIdentity,providerPlaceId,name,latitude,longitude,classification,address,url,category,rating,reviewsCount,phoneNumber,website,permanentlyClosed,temporarilyClosed,isClaimed,allCategories,cid,reservationLink,description,servicesProvided,websiteStatus,websiteEvidenceSource,verifiedWebsite,httpStatus,httpReason,websiteCheckedAt,harvestStatus,harvestedPagesCount,harvestedEmails,harvestedPhones,harvestedSocials,harvestedTechSignals,harvestedAt,observationCount,sourceCells,observationIds');
  assert.equal(rows.length, 3);
  assert.equal(rows[1][2], 'place:inside-single');
  assert.equal(rows[1][10], '0');
  assert.equal(rows[1][11], '0');
  assert.equal(rows[2][0], 'provider_place_id');
  assert.equal(rows[2][1], 'false');
  assert.equal(rows[2][2], 'place:shared');
  assert.equal(rows[2][3], 'Cafe "Shared", One');
  assert.equal(rows[2][12], '+1 555-0100');
  assert.equal(rows[2][35], '2');
  assert.equal(rows[2][36], '0,0;0,1');

  const summary = JSON.parse(result.stderr);
  assert.equal(summary.version, 2);
  assert.equal(summary.type, 'export_summary');
  assert.equal(summary.format, 'csv');
  assert.equal(summary.projection.insideOnly, true);
  assert.equal(summary.projection.caveats.hasPartialOrUnresolvedGaps, true);
  assert.equal(summary.projection.caveats.returnedPlacesFiltered, true);
  assert.deepEqual(summary.projection.counts, {
    rawObservations: 6,
    insideObservations: 3,
    outsideObservations: 2,
    unverifiedObservations: 1,
    exportedObservations: 3,
    uniqueProviderPlaceIds: 2,
  });
  assert.equal(summary.status.discoveryGapCount, 1);
}));
