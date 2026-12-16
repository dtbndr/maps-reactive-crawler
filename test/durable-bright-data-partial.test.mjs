import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DurableState } from '../dist/durable-state.js';
import { status, exportResults } from '../dist/operator.js';
import { createTraversal } from '../dist/traversal.js';
import { submitDurableBrightData, observeDurableBrightData, runSyntheticBrightData } from '../dist/durable-bright-data-submission.js';

async function resumeSynthetic(checkpoint, binding, limits, bounds, transport) {
  const resumedState = DurableState.openBound(checkpoint, binding);
  try {
    const current = resumedState.readTraversal();
    resumedState.writeTraversal({ ...current, limits: { ...current.limits, ...limits } });
    const outcome = await runSyntheticBrightData(resumedState, transport, bounds);
    resumedState.releaseOwner();
    return outcome;
  } finally { resumedState.close(); }
}

test('durably retains clean cap-hit candidates, records isolated partial gap, expands neighbors, and resumes queued cells', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'partial-cap-')); const path = join(dir, 'state.db');
  const records = [{ name: 'One', place_id: 'p1', lat: 51, lon: -1 }, { name: 'Two', place_id: 'p2' }];
  const binding = { version: 2, mode: 'bright-data', keyword: 'pizza', country: 'GB', zoom: 14, limitPerInput: 2 };
  const bounds = () => ({ requestMilliseconds: 1000, activeUntil: Date.now() + 10000 });
  let state;
  try {
    DurableState.createBound(path, binding, createTraversal({ seed: { latitude: 51, longitude: -1 }, spacing: 1000, area: { type: 'radius', radius: 1100 } }, { cells: 3, submissions: 1, activeTime: 10000 }));
    state = DurableState.openBound(path, binding);
    await submitDurableBrightData(state, { submit: async () => ({ status: 202, body: { snapshot_id: 'id-seed' } }) }, bounds());
    await observeDurableBrightData(state, { observe: async () => ({ status: 200, body: { status: 'ready' } }), retrieve: async () => ({ status: 200, body: records }) }, { ...bounds(), maxObservations: 1, observationDeadline: Date.now() + 5000 });
    state.close(); state = undefined;
    const db = new DatabaseSync(path, { readOnly: true });
    let raw; try { raw = JSON.parse(db.prepare('SELECT payload FROM traversal WHERE id=1').get().payload); } finally { db.close(); }
    state = DurableState.openBound(path, binding); const s = state.readTraversal();
    assert.deepEqual(s, raw);
    assert.equal(s.cells['0,0'].outcome, 'partial');
    assert.deepEqual(s.queue, ['0,1', '0,-1']);
    assert.equal(s.admitted.length, 3);
    assert.deepEqual(s.blocked, ['1,0', '-1,0']);
    assert.ok(s.gaps.some(g => g.cause === 'partial' && g.scope === 'isolated' && g.status === 'unresolved'));
    assert.deepEqual(s.candidates.map(c => [c.id, c.name]), [['p1', 'One'], ['p2', 'Two']]);
    assert.deepEqual(s.candidates.map(c => c.occurrence), [1, 2]);
    for (const [index, c] of s.candidates.entries()) {
      const record = records[index];
      assert.deepEqual(c.coordinate, record.lat === undefined ? undefined : { latitude: record.lat, longitude: record.lon });
      assert.equal(c.sourceCell, '0,0');
      assert.equal(c.attemptId, s.attempts[0].id);
      assert.equal(c.observationId, `${s.attempts[0].id}:observation:${index + 1}`);
      assert.ok(s.detailWork.some(w => w.status === 'pending' && w.observationIds.includes(c.observationId)));
    }
    state.close(); state = undefined;
    const inspected = status({ checkpoint: path });
    assert.ok(inspected.discoveryGaps.some(gap => gap.cause === 'partial' && gap.scope === 'isolated'));
    const exported = exportResults({ checkpoint: path });
    assert.deepEqual(exported.status, inspected);
    assert.deepEqual(exported.unverifiedObservations.map(item => [item.candidateId, item.name, item.sourceCell, item.attemptId, item.observationId, item.occurrence, item.detailState]), s.candidates.map(item => [item.id, item.name, item.sourceCell, item.attemptId, item.observationId, item.occurrence, 'not_attempted']));
    const submitted = [];
    const resumed = await resumeSynthetic(path, binding, { submissions: 3 }, { ...bounds(), maxObservations: 1, observationDeadline: Date.now() + 5000 }, {
      submit: async request => { submitted.push(request.body.input[0]); return { status: 202, body: { snapshot_id: `id-n-${submitted.length}` } }; },
      observe: async () => ({ status: 200, body: { status: 'ready' } }),
      retrieve: async id => ({ status: 200, body: id === 'id-n-1' ? [{ name: 'North', place_id: 'p3', lat: 51.009, lon: -1 }] : [] }),
    });
    assert.equal(resumed.reason, 'submission-limit');
    assert.equal(submitted.length, 2);
    assert.ok(submitted.every(item => item.lat !== 51), 'must not replay seed cell 0,0');
    const after = exportResults({ checkpoint: path });
    assert.equal(after.unverifiedObservations.length, 3);
    assert.ok(after.status.discoveryGaps.some(gap => gap.cellKey === '0,0' && gap.cause === 'partial' && gap.scope === 'isolated'));
    state = DurableState.openBound(path, binding);
    assert.equal(state.readTraversal().cells['0,0'].outcome, 'partial');
    assert.equal(state.readTraversal().cells['0,1'].outcome, 'nonempty');
    assert.equal(state.readTraversal().cells['0,-1'].outcome, 'empty');
  } finally { state?.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('durably retains mixed-error partial candidates as global gap without expansion and blocks resume', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'partial-err-')); const path = join(dir, 'state.db');
  const records = [{ name: 'One', place_id: 'p1', lat: 51, lon: -1 }, { error: 'synthetic error' }];
  const binding = { version: 2, mode: 'bright-data', keyword: 'pizza', country: 'GB', zoom: 14, limitPerInput: 10 };
  const bounds = () => ({ requestMilliseconds: 1000, activeUntil: Date.now() + 10000 });
  let state;
  try {
    DurableState.createBound(path, binding, createTraversal({ seed: { latitude: 51, longitude: -1 }, spacing: 1000, area: { type: 'radius', radius: 2000 } }, { cells: 5, submissions: 5, activeTime: 10000 }));
    state = DurableState.openBound(path, binding);
    await submitDurableBrightData(state, { submit: async () => ({ status: 202, body: { snapshot_id: 'id' } }) }, bounds());
    await observeDurableBrightData(state, { observe: async () => ({ status: 200, body: { status: 'ready' } }), retrieve: async () => ({ status: 200, body: records }) }, { ...bounds(), maxObservations: 1, observationDeadline: Date.now() + 5000 });
    state.close(); state = undefined;
    const db = new DatabaseSync(path, { readOnly: true });
    let raw; try { raw = JSON.parse(db.prepare('SELECT payload FROM traversal WHERE id=1').get().payload); } finally { db.close(); }
    state = DurableState.openBound(path, binding); const s = state.readTraversal();
    assert.deepEqual(s, raw);
    assert.equal(s.cells['0,0'].outcome, 'partial');
    assert.deepEqual(s.queue, []); assert.equal(s.admitted.length, 1);
    assert.ok(s.gaps.some(g => g.cause === 'partial' && g.scope === 'global' && g.status === 'unresolved'));
    assert.deepEqual(s.candidates.map(c => [c.id, c.name]), [['p1', 'One']]);
    state.close(); state = undefined;
    const inspected = status({ checkpoint: path });
    assert.ok(inspected.discoveryGaps.some(gap => gap.cause === 'partial' && gap.scope === 'global'));
    const exported = exportResults({ checkpoint: path });
    assert.deepEqual(exported.status, inspected);
    let calls = 0;
    const noReplay = async () => { calls++; throw new Error('unexpected provider request'); };
    const resumed = await resumeSynthetic(path, binding, { cells: 6, submissions: 6 }, { ...bounds(), maxObservations: 1, observationDeadline: Date.now() + 5000 }, { submit: noReplay, observe: noReplay, retrieve: noReplay });
    assert.equal(resumed.reason, 'gap');
    assert.equal(calls, 0);
    const after = exportResults({ checkpoint: path });
    assert.deepEqual(after.unverifiedObservations, exported.unverifiedObservations);
    assert.deepEqual(after.status.discoveryGaps, exported.status.discoveryGaps);
    state = DurableState.openBound(path, binding);
    assert.equal(state.readTraversal().cells['0,0'].outcome, 'partial');
  } finally { state?.close(); rmSync(dir, { recursive: true, force: true }); }
});
