import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { DurableState } from '../dist/durable-state.js';
import { recordDurableCleanPause } from '../dist/durable-discovery.js';
import { createTraversal, validateGeometry } from '../dist/index.js';
import * as operator from '../dist/operator.js';
import { projectV2Checkpoint } from '../dist/operator-v2-projection-internal.js';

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
    try { recordDurableCleanPause(state, 'synthetic operator-confirmed clean pause'); } finally { state.close(); }
    const raw = new DatabaseSync(checkpoint);
    raw.prepare('INSERT OR REPLACE INTO owner(id,pid) VALUES(1,?)').run(2147483647);
    raw.close();
    assert.deepEqual(operator.status({ checkpoint }), {
      version: 1, state: 'paused', headline: 'paused', conditions: ['paused'],
      geometry: { seed: { latitude: 0, longitude: 0 }, spacing: 100, area: { type: 'radius', radius: 200 } },
      limits: { cells: 1, submissions: 2, activeTime: 100 },
      counters: { admitted: 1, submissions: 0, activeTime: 0 },
      frontier: { queued: ['0,0'], running: [], parked: [], blocked: [], discoveryExhausted: false },
      discoveryGaps: [], detailGaps: [], pendingDetails: [],
      coverage: { cellCenterEligibility: true, returnedPlacesFiltered: false, exhaustive: false, detailComplete: false },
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
      discoveryGaps: [], detailGaps: [], pendingDetails: [],
      coverage: { cellCenterEligibility: true, returnedPlacesFiltered: false, exhaustive: false, detailComplete: false },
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
      detailGaps: [], pendingDetails: [],
      coverage: { cellCenterEligibility: true, returnedPlacesFiltered: false, exhaustive: false, detailComplete: false },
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
    await operator.start({ checkpoint, fixture: fixturePath, geometry: bbox, limits: { cells: 1, submissions: 1, activeTime: 100 }, onPreflight() {} });
    const document = operator.exportResults({ checkpoint });
    assert.deepEqual(document.verifiedPlaces, [
      { canonicalKey: 'boundary-key', observations: [{ candidateId: 'boundary', name: null, coordinate: { latitude: 1, longitude: 1 }, address: null, url: null, category: null, rating: null, reviewsCount: null, phoneNumber: null, website: null, classification: 'inside', fieldStatus: { name: 'not_present', coordinate: 'present' }, detailState: 'not_attempted', sourceCell: '0,0', workId: 'work:0,0', attemptId: 'work:0,0:attempt:1', observationId: 'work:0,0:attempt:1:observation:1', occurrence: 1 }] },
      { canonicalKey: 'outside-key', observations: [{ candidateId: 'outside', name: null, coordinate: { latitude: 1.000001, longitude: 1 }, address: null, url: null, category: null, rating: null, reviewsCount: null, phoneNumber: null, website: null, classification: 'outside', fieldStatus: { name: 'not_present', coordinate: 'present' }, detailState: 'not_attempted', sourceCell: '0,0', workId: 'work:0,0', attemptId: 'work:0,0:attempt:1', observationId: 'work:0,0:attempt:1:observation:2', occurrence: 2 }] },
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
      discoveryGaps: [], detailGaps: [], pendingDetails: [],
      coverage: { cellCenterEligibility: true, returnedPlacesFiltered: false, exhaustive: false, detailComplete: false },
    });
    const readback = new DatabaseSync(checkpoint, { readOnly: true });
    try {
      assert.equal(readback.prepare('SELECT pid FROM owner WHERE id=1').get().pid, process.pid);
      assert.equal(JSON.parse(readback.prepare('SELECT payload FROM traversal WHERE id=1').get().payload).recoveryPending, false);
    } finally { readback.close(); }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('read-only export rejects duplicate observation IDs without detail work', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'inspection-duplicate-observation-'));
  const checkpoint = join(directory, 'state.db');
  const fixturePath = join(directory, 'fixture.json');
  try {
    writeFileSync(fixturePath, JSON.stringify({ version: 1, discoveries: { 'work:0,0': { id: 'seed', observationId: 'seed' } }, observations: { seed: { result: { status: 'success', candidates: [
      { id: 'first', verifiedCanonicalKey: 'first-key' },
      { id: 'second', verifiedCanonicalKey: 'second-key' },
    ] }, elapsed: 0 } } }));
    await operator.start({ checkpoint, fixture: fixturePath, geometry, limits: { cells: 1, submissions: 1, activeTime: 100 }, onPreflight() {} });
    const db = new DatabaseSync(checkpoint);
    const state = JSON.parse(db.prepare('SELECT payload FROM traversal WHERE id=1').get().payload);
    delete state.detailWork;
    delete state.detailGaps;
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
    await operator.start({ checkpoint, fixture: fixturePath, geometry, limits: { cells: 1, submissions: 1, activeTime: 100 }, onPreflight() {} });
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
        { candidateId: 'inside-one', name: null, coordinate: { latitude: 0, longitude: 0 }, address: null, url: null, category: null, rating: null, reviewsCount: null, phoneNumber: null, website: null, classification: 'inside', fieldStatus: { name: 'not_present', coordinate: 'present' }, detailState: 'not_attempted', sourceCell: '0,0', workId: 'work:0,0', attemptId: 'work:0,0:attempt:1', observationId: 'work:0,0:attempt:1:observation:2', occurrence: 2 },
        { candidateId: 'outside', name: null, coordinate: { latitude: 5, longitude: 6 }, address: null, url: null, category: null, rating: null, reviewsCount: null, phoneNumber: null, website: null, classification: 'outside', fieldStatus: { name: 'not_present', coordinate: 'present' }, detailState: 'not_attempted', sourceCell: '0,0', workId: 'work:0,0', attemptId: 'work:0,0:attempt:1', observationId: 'work:0,0:attempt:1:observation:3', occurrence: 3 },
        { candidateId: 'inside-two', name: null, coordinate: { latitude: 0.0001, longitude: 0.0001 }, address: null, url: null, category: null, rating: null, reviewsCount: null, phoneNumber: null, website: null, classification: 'inside', fieldStatus: { name: 'not_present', coordinate: 'present' }, detailState: 'not_attempted', sourceCell: '0,0', workId: 'work:0,0', attemptId: 'work:0,0:attempt:1', observationId: 'work:0,0:attempt:1:observation:4', occurrence: 4 },
      ] },
      { canonicalKey: 'other-key', observations: [
        { candidateId: 'other', name: null, coordinate: { latitude: 0, longitude: 0 }, address: null, url: null, category: null, rating: null, reviewsCount: null, phoneNumber: null, website: null, classification: 'inside', fieldStatus: { name: 'not_present', coordinate: 'present' }, detailState: 'not_attempted', sourceCell: '0,0', workId: 'work:0,0', attemptId: 'work:0,0:attempt:1', observationId: 'work:0,0:attempt:1:observation:5', occurrence: 5 },
      ] },
    ]);
    assert.deepEqual(document.unverifiedObservations, [{ candidateId: 'unverified', name: null, coordinate: null, address: null, url: null, category: null, rating: null, reviewsCount: null, phoneNumber: null, website: null, classification: 'unverified', fieldStatus: { name: 'not_present', coordinate: 'not_present' }, detailState: 'not_attempted', sourceCell: '0,0', workId: 'work:0,0', attemptId: 'work:0,0:attempt:1', observationId: 'work:0,0:attempt:1:observation:1', occurrence: 1 }]);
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
    await operator.start({ checkpoint, fixture: fixturePath, geometry, limits: { cells: 1, submissions: 1, activeTime: 100 }, onPreflight() {} });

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
