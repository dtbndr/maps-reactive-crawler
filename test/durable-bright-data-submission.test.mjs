import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { DurableState } from '../dist/durable-state.js';
import { status, exportResults } from '../dist/operator.js';
import { createTraversal } from '../dist/traversal.js';
import { submitDurableBrightData, observeDurableBrightData, runSyntheticBrightData } from '../dist/durable-bright-data-submission.js';

const binding = { version: 2, mode: 'bright-data', keyword: 'pizza', country: 'GB', zoom: 14, limitPerInput: 10 };
const bounds = () => ({ requestMilliseconds: 1000, activeUntil: Date.now() + 10000 });
test('durable provider submission persists dispatch before transport and acknowledged ID afterward; binding mismatch sends nothing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'durable-provider-')); const path = join(dir, 'state.db');
  let calls = 0;
  try {
    DurableState.createBound(path, binding, createTraversal({ seed: { latitude: 51, longitude: -1 }, spacing: 1000, area: { type: 'radius', radius: 2000 } }, { cells: 5, submissions: 5, activeTime: 10000 }));
    const transport = { async submit(request) {
      calls++;
      const db = new DatabaseSync(path, { readOnly: true });
      try { const checkpoint = JSON.parse(db.prepare('SELECT payload FROM traversal WHERE id=1').get().payload); assert.equal(checkpoint.attempts.at(-1).status, 'dispatched'); } finally { db.close(); }
      assert.equal(request.body.input[0].keyword, 'pizza'); assert.equal(request.body.input[0].lat, 51);
      return { status: 202, body: { snapshot_id: 'synthetic-id' } };
    } };
    assert.throws(() => DurableState.openBound(path, { ...binding, keyword: 'other' }), /match/);
    assert.equal(calls, 0);
    const state = DurableState.openBound(path, binding);
    try {
      await submitDurableBrightData(state, transport, bounds());
      assert.equal(calls, 1);
      assert.equal(state.readTraversal().attempts.at(-1).knownId, 'synthetic-id');
    } finally { state.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

async function setupSubmissionCase(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'provider-cases-')); const path = join(dir, 's.db');
  try {
    DurableState.createBound(path, binding, createTraversal({ seed: { latitude: 51, longitude: -1 }, spacing: 1000, area: { type: 'radius', radius: 2000 } }, { cells: 5, submissions: 5, activeTime: 10000 }));
    const state = DurableState.openBound(path, binding);
    try { await fn(state); } finally { state.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('unknown dispatched submission is parked and not resent', async () => setupSubmissionCase(async state => {
  let calls = 0; const transport = { async submit() { calls++; throw Error('synthetic'); } };
  await submitDurableBrightData(state, transport, { requestMilliseconds: 1000, activeUntil: Date.now() + 10000 });
  assert.equal(state.readTraversal().attempts[0].status, 'uncertain');
  await assert.rejects(submitDurableBrightData(state, transport, { requestMilliseconds: 1000, activeUntil: Date.now() + 10000 }));
  assert.equal(calls, 1);
}));

test('pre-dispatch cutoff confirms no send', async () => setupSubmissionCase(async state => {
  let calls = 0; await submitDurableBrightData(state, { async submit() { calls++; } }, { requestMilliseconds: 1000, activeUntil: 0 });
  assert.equal(calls, 0); assert.equal(state.readTraversal().attempts[0].status, 'confirmed_no_send');
}));

test('acknowledgement crossing cutoff persists ID and uncertainty gap', async () => setupSubmissionCase(async state => {
  const original = Date.now; let now = original(); Date.now = () => now;
  try {
    await submitDurableBrightData(state, { async submit() { now += 100; return { status: 202, body: { snapshot_id: 'cutoff-id' } }; } }, { requestMilliseconds: 1000, activeUntil: now + 50 });
    const saved = state.readTraversal(); assert.equal(saved.attempts[0].knownId, 'cutoff-id'); assert.equal(saved.attempts[0].status, 'uncertain'); assert.equal(saved.gaps[0].cause, 'uncertain');
  } finally { Date.now = original; }
}));

for (const [label, body, outcome] of [
  ['complete', [{ name: 'One', place_id: 'p1', lat: 51, lon: -1 }], 'nonempty'],
  ['duplicate occurrences', [{ name: 'Repeated', place_id: 'same' }, { name: 'Repeated', place_id: 'same' }], 'nonempty'],
  ['empty', [], 'empty'],
  ['capped', [{ name: 'One', place_id: 'p1' }, { name: 'Two', place_id: 'p2' }], 'partial'],
  ['mixed', [{ name: 'One', place_id: 'p1' }, { error: 'synthetic' }], 'partial'],
  ['unknown', { unexpected: true }, 'parked'],
  ['malformed', [{ error: 'synthetic' }], 'parked'],
]) test(`inline ${label} is durable without snapshot operations`, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'inline-')); const path = join(dir, 'state.db');
  const inlineBinding = { version: 2, mode: 'bright-data', keyword: 'pizza', country: 'GB', zoom: 14, limitPerInput: label === 'capped' ? 2 : 10 };
  let state; let sends = 0, observes = 0, retrieves = 0;
  try {
    DurableState.createBound(path, inlineBinding, createTraversal({ seed: { latitude: 51, longitude: -1 }, spacing: 1000, area: { type: 'radius', radius: 2000 } }, { cells: 5, submissions: 1, activeTime: 10000 }));
    state = DurableState.openBound(path, inlineBinding);
    const transport = { submit: async () => { sends++; return { status: 200, body }; }, observe: async () => { observes++; throw Error('unexpected'); }, retrieve: async () => { retrieves++; throw Error('unexpected'); } };
    const inlineBounds = () => ({ requestMilliseconds: 1000, activeUntil: Date.now() + 10000, maxObservations: 1, observationDeadline: Date.now() + 10000 });
    await runSyntheticBrightData(state, transport, inlineBounds()); state.close(); state = DurableState.openBound(path, inlineBinding);
    const s = state.readTraversal(); assert.equal(s.cells['0,0'].outcome, outcome); assert.equal(s.attempts[0].knownId, undefined);
    assert.equal(sends, 1); assert.equal(observes, 0); assert.equal(retrieves, 0);
    if (outcome === 'nonempty' || label === 'capped') assert.ok(s.queue.length > 0);
    else assert.deepEqual(s.queue, []);
    if (outcome !== 'nonempty' && outcome !== 'empty') assert.ok(s.gaps.some(g => g.status === 'unresolved' && (label !== 'capped' || g.scope === 'isolated') && (label !== 'mixed' || g.scope === 'global')));
    for (const c of s.candidates) { assert.equal(c.sourceCell, '0,0'); assert.equal(c.attemptId, s.attempts[0].id); assert.ok(s.detailWork.some(w => w.observationIds.includes(c.observationId))); }
    if (label === 'duplicate occurrences') {
      assert.deepEqual(s.candidates.map(c => [c.id, c.name, c.occurrence]), [['same', 'Repeated', 1], ['same', 'Repeated', 2]]);
      assert.notEqual(s.candidates[0].observationId, s.candidates[1].observationId);
    }
    if (outcome !== 'parked' && outcome !== 'empty' && label !== 'duplicate occurrences') assert.ok(s.candidates.some(c => c.id === 'p1'));
    if (outcome === 'parked') { await runSyntheticBrightData(state, transport, inlineBounds()); assert.equal(sends, 1); }
  } finally { state?.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('inline 200 persists all 7 optional metadata fields including zero values and omits absent fields', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'inline-metadata-'));
  const path = join(dir, 'state.db');
  const metaBinding = { version: 2, mode: 'bright-data', keyword: 'coffee', country: 'GB', zoom: 14, limitPerInput: 10 };
  let state;
  try {
    DurableState.createBound(path, metaBinding, createTraversal({ seed: { latitude: 51, longitude: -1 }, spacing: 1000, area: { type: 'radius', radius: 2000 } }, { cells: 5, submissions: 1, activeTime: 10000 }));
    state = DurableState.openBound(path, metaBinding);
    const body = [
      {
        name: 'Full Place',
        place_id: 'p-full',
        lat: 51,
        lon: -1,
        address: '  123 Synthetic St  ',
        url: 'https://maps.example.test/full',
        category: 'Cafe',
        rating: 4.5,
        reviews_count: 120,
        phone_number: '+44 20 7946 0000',
        open_website: 'https://full.example.test',
      },
      {
        name: 'Zero Place',
        place_id: 'p-zero',
        rating: 0,
        reviews_count: 0,
      },
    ];
    const transport = {
      submit: async () => ({ status: 200, body }),
      observe: async () => { throw Error('unexpected'); },
      retrieve: async () => { throw Error('unexpected'); },
    };
    await runSyntheticBrightData(state, transport, { requestMilliseconds: 1000, activeUntil: Date.now() + 10000, maxObservations: 1, observationDeadline: Date.now() + 10000 });
    state.close();
    state = DurableState.openBound(path, metaBinding);
    const [full, zero] = state.readTraversal().candidates;
    assert.equal(full.address, '123 Synthetic St');
    assert.equal(full.url, 'https://maps.example.test/full');
    assert.equal(full.category, 'Cafe');
    assert.equal(full.rating, 4.5);
    assert.equal(full.reviewsCount, 120);
    assert.equal(full.phoneNumber, '+44 20 7946 0000');
    assert.equal(full.website, 'https://full.example.test');
    assert.equal(zero.rating, 0);
    assert.equal(zero.reviewsCount, 0);
    for (const field of ['address', 'url', 'category', 'phoneNumber', 'website']) {
      assert.equal(Object.hasOwn(zero, field), false, `expected absent ${field} to be omitted`);
    }
  } finally { state?.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('preserves all 11 curated Maps detail fields through inline 200 and observed snapshot retrieval into durable state', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'curated-detail-fields-'));
  const inlinePath = join(dir, 'inline.db');
  const observedPath = join(dir, 'observed.db');
  const detailBinding = { version: 2, mode: 'bright-data', keyword: 'coffee', country: 'GB', zoom: 14, limitPerInput: 10 };
  const body = [
    {
      name: 'Detailed Place',
      place_id: 'p-detail',
      lat: 51,
      lon: -1,
      open_hours: { Monday: ['08:00-18:00'] },
      permanently_closed: false,
      temporarily_closed: true,
      is_claimed: true,
      all_categories: [' Cafe ', 'Bakery'],
      cid: ' 987654321 ',
      reservation_link: ' https://book.example.test/detail ',
      web_results: [{ title: ' Home ', domain: 'detail.example.test' }],
      description: ' Specialty roaster ',
      about: [{ group: 'Amenities', items: ['Wi-Fi'] }],
      services_provided: [' Dine-in ', '   ', { name: 'Takeout' }],
    },
    {
      name: 'Minimal Place',
      place_id: 'p-min',
    },
  ];
  const verifyCandidates = candidates => {
    const [detailed, minimal] = candidates;
    assert.deepEqual(detailed.openHours, { Monday: ['08:00-18:00'] });
    assert.equal(detailed.permanentlyClosed, false);
    assert.equal(detailed.temporarilyClosed, true);
    assert.equal(detailed.isClaimed, true);
    assert.deepEqual(detailed.allCategories, ['Cafe', 'Bakery']);
    assert.equal(detailed.cid, '987654321');
    assert.equal(detailed.reservationLink, 'https://book.example.test/detail');
    assert.deepEqual(detailed.webResults, [{ title: 'Home', domain: 'detail.example.test' }]);
    assert.equal(detailed.description, 'Specialty roaster');
    assert.deepEqual(detailed.about, [{ group: 'Amenities', items: ['Wi-Fi'] }]);
    assert.deepEqual(detailed.servicesProvided, ['Dine-in', { name: 'Takeout' }]);
    for (const field of [
      'openHours', 'permanentlyClosed', 'temporarilyClosed', 'isClaimed',
      'allCategories', 'cid', 'reservationLink', 'webResults',
      'description', 'about', 'servicesProvided',
    ]) {
      assert.equal(Object.hasOwn(minimal, field), false, `expected absent ${field} to be omitted`);
    }
  };
  let state;
  try {
    DurableState.createBound(inlinePath, detailBinding, createTraversal({ seed: { latitude: 51, longitude: -1 }, spacing: 1000, area: { type: 'radius', radius: 2000 } }, { cells: 5, submissions: 1, activeTime: 10000 }));
    state = DurableState.openBound(inlinePath, detailBinding);
    await runSyntheticBrightData(state, {
      submit: async () => ({ status: 200, body }),
      observe: async () => { throw Error('unexpected'); },
      retrieve: async () => { throw Error('unexpected'); },
    }, { requestMilliseconds: 1000, activeUntil: Date.now() + 10000, maxObservations: 1, observationDeadline: Date.now() + 10000 });
    state.close();
    state = DurableState.openBound(inlinePath, detailBinding);
    verifyCandidates(state.readTraversal().candidates);
    state.close();

    DurableState.createBound(observedPath, detailBinding, createTraversal({ seed: { latitude: 51, longitude: -1 }, spacing: 1000, area: { type: 'radius', radius: 2000 } }, { cells: 5, submissions: 1, activeTime: 10000 }));
    state = DurableState.openBound(observedPath, detailBinding);
    await runSyntheticBrightData(state, {
      submit: async () => ({ status: 202, body: { snapshot_id: 'snap-detail' } }),
      observe: async () => ({ status: 200, body: { status: 'ready' } }),
      retrieve: async () => ({ status: 200, body }),
    }, { requestMilliseconds: 1000, activeUntil: Date.now() + 10000, maxObservations: 1, observationDeadline: Date.now() + 10000 });
    state.close();
    state = DurableState.openBound(observedPath, detailBinding);
    verifyCandidates(state.readTraversal().candidates);
  } finally { state?.close(); rmSync(dir, { recursive: true, force: true }); }
});

async function resumeSynthetic(checkpoint, targetBinding, limits, runBounds, transport) {
  const resumedState = DurableState.openBound(checkpoint, targetBinding);
  try {
    const current = resumedState.readTraversal();
    resumedState.writeTraversal({ ...current, limits: { ...current.limits, ...limits } });
    const outcome = await runSyntheticBrightData(resumedState, transport, runBounds);
    resumedState.releaseOwner();
    return outcome;
  } finally { resumedState.close(); }
}

test('durably retains clean cap-hit candidates, records isolated partial gap, expands neighbors, and resumes queued cells', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'partial-cap-')); const path = join(dir, 'state.db');
  const records = [{ name: 'One', place_id: 'p1', lat: 51, lon: -1 }, { name: 'Two', place_id: 'p2' }];
  const capBinding = { version: 2, mode: 'bright-data', keyword: 'pizza', country: 'GB', zoom: 14, limitPerInput: 2 };
  let state;
  try {
    DurableState.createBound(path, capBinding, createTraversal({ seed: { latitude: 51, longitude: -1 }, spacing: 1000, area: { type: 'radius', radius: 1100 } }, { cells: 3, submissions: 1, activeTime: 10000 }));
    state = DurableState.openBound(path, capBinding);
    await submitDurableBrightData(state, { submit: async () => ({ status: 202, body: { snapshot_id: 'id-seed' } }) }, bounds());
    await observeDurableBrightData(state, { observe: async () => ({ status: 200, body: { status: 'ready' } }), retrieve: async () => ({ status: 200, body: records }) }, { ...bounds(), maxObservations: 1, observationDeadline: Date.now() + 5000 });
    state.close(); state = undefined;
    const db = new DatabaseSync(path, { readOnly: true });
    let raw; try { raw = JSON.parse(db.prepare('SELECT payload FROM traversal WHERE id=1').get().payload); } finally { db.close(); }
    state = DurableState.openBound(path, capBinding); const s = state.readTraversal();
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
    const resumed = await resumeSynthetic(path, capBinding, { submissions: 3 }, { ...bounds(), maxObservations: 1, observationDeadline: Date.now() + 5000 }, {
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
    state = DurableState.openBound(path, capBinding);
    assert.equal(state.readTraversal().cells['0,0'].outcome, 'partial');
    assert.equal(state.readTraversal().cells['0,1'].outcome, 'nonempty');
    assert.equal(state.readTraversal().cells['0,-1'].outcome, 'empty');
  } finally { state?.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('durably retains mixed-error partial candidates as global gap without expansion and blocks resume', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'partial-err-')); const path = join(dir, 'state.db');
  const records = [{ name: 'One', place_id: 'p1', lat: 51, lon: -1 }, { error: 'synthetic error' }];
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

test('interrupted dispatched unknown ID remains a visible gap without another transport call', async () => {
  const crashGeometry = { seed: { latitude: 51, longitude: -1 }, spacing: 1000, area: { type: 'radius', radius: 2000 } };
  const crashLimits = { cells: 1, submissions: 1, activeTime: 10000 };
  const crashBounds = () => ({ requestMilliseconds: 1000, activeUntil: Date.now() + 10000, maxObservations: 1, observationDeadline: Date.now() + 10000 });
  const dir = mkdtempSync(join(tmpdir(), 'provider-crash-'));
  const path = join(dir, 'crash.db'); const controlPath = join(dir, 'control.db');
  let state, control;
  try {
    DurableState.createBound(path, binding, createTraversal(crashGeometry, crashLimits));
    const stateUrl = new URL('../dist/durable-state.js', import.meta.url).href;
    const runnerUrl = new URL('../dist/durable-bright-data-submission.js', import.meta.url).href;
    const child = `import { DurableState } from ${JSON.stringify(stateUrl)}; import { runSyntheticBrightData } from ${JSON.stringify(runnerUrl)}; const state = DurableState.openBound(${JSON.stringify(path)}, ${JSON.stringify(binding)}); await runSyntheticBrightData(state, { submit: async () => process.exit(41), observe: async () => { throw Error('unexpected observe'); }, retrieve: async () => { throw Error('unexpected retrieve'); } }, { requestMilliseconds: 1000, activeUntil: Date.now()+10000, maxObservations: 1, observationDeadline: Date.now()+10000 }); process.exit(42);`;
    const died = spawnSync(process.execPath, ['--input-type=module', '-e', child], { encoding: 'utf8', timeout: 10000 });
    assert.equal(died.status, 41, died.stderr);
    const db = new DatabaseSync(path, { readOnly: true });
    let raw; try { raw = JSON.parse(db.prepare('SELECT payload FROM traversal WHERE id=1').get().payload); } finally { db.close(); }
    assert.equal(raw.activeInterval, true); assert.equal(raw.attempts[0].status, 'dispatched'); assert.equal(raw.attempts[0].knownId, undefined); assert.equal(raw.submissions, 1);
    state = DurableState.openBound(path, binding);
    assert.equal(state.readTraversal().recoveryPending, true);
    let sends = 0, observes = 0, retrieves = 0;
    const transport = { submit: async () => { sends++; return { status: 202, body: { snapshot_id: 'control-id' } }; }, observe: async () => { observes++; return { status: 200, body: { status: 'ready' } }; }, retrieve: async () => { retrieves++; return { status: 200, body: [] }; } };
    assert.equal((await runSyntheticBrightData(state, transport, crashBounds())).reason, 'unavailable');
    state.transitionTraversal(v => ({ ...v, activeTime: v.activeTime + 1, recoveryPending: false, activeInterval: false, cleanPauseEvidence: undefined, recoveryDebitEvidence: { elapsed: 1, evidence: 'synthetic interrupted interval' } }));
    const result = await runSyntheticBrightData(state, transport, crashBounds());
    const recovered = state.readTraversal();
    assert.equal(result.reason, 'gap');
    assert.equal(sends, 0); assert.equal(observes, 0); assert.equal(retrieves, 0);
    assert.equal(recovered.attempts[0].status, 'uncertain'); assert.equal(recovered.attempts[0].knownId, undefined);
    assert.ok(recovered.gaps.some(g => g.cellKey === '0,0' && g.cause === 'uncertain' && g.status === 'unresolved'));
    assert.equal(recovered.cells['0,0'].outcome, 'parked'); assert.equal(recovered.candidates.length, 0); assert.equal(recovered.submissions, 1);
    DurableState.createBound(controlPath, binding, createTraversal(crashGeometry, crashLimits));
    control = DurableState.openBound(controlPath, binding);
    await runSyntheticBrightData(control, transport, crashBounds());
    assert.equal(sends, 1); assert.equal(observes, 1); assert.equal(retrieves, 1);
    assert.equal(control.readTraversal().cells['0,0'].outcome, 'empty');
  } finally { state?.close(); control?.close(); rmSync(dir, { recursive: true, force: true }); }
});
