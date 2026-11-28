import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DurableState } from '../dist/durable-state.js';
import { createTraversal } from '../dist/traversal.js';
import { runSyntheticBrightData } from '../dist/durable-bright-data-submission.js';

const binding = { version: 2, mode: 'bright-data', keyword: 'pizza', country: 'GB', zoom: 14, limitPerInput: 10 };
const bounds = () => ({ requestMilliseconds: 1000, activeUntil: Date.now() + 10000, maxObservations: 1, observationDeadline: Date.now() + 10000 });
for (const delay of ['60', '0']) test(`durable retry-after ${delay} resumes safely`, async () => {
 const dir = mkdtempSync(join(tmpdir(), 'retry-after-')); const path = join(dir, 'state.db'); let state;
 try {
  DurableState.createBound(path, binding, createTraversal({ seed: { latitude: 51, longitude: -1 }, spacing: 1000, area: { type: 'radius', radius: 2000 } }, { cells: 1, submissions: 1, activeTime: 10000 }));
  let sends = 0, observations = 0, now = 1000000;
  const clock = { monotonicNow: () => 0, wallNow: () => now };
  const transport = { submit: async () => { sends++; return { status: 202, body: { snapshot_id: 'known' }, retryAfter: delay }; }, observe: async id => { assert.equal(id, 'known'); observations++; return { status: 200, body: { status: 'ready' } }; }, retrieve: async () => ({ status: 200, body: [] }) };
  state = DurableState.openBound(path, binding);
  await runSyntheticBrightData(state, transport, bounds(), clock);
  if (delay === '60') {
   assert.equal(observations, 0); assert.equal(state.readTraversal().attempts[0].knownId, 'known');
   state.close(); state = DurableState.openBound(path, binding);
   now += 30000; assert.equal((await runSyntheticBrightData(state, transport, bounds(), clock)).reason, 'retry-after-pending');
   assert.equal(observations, 0);
   now -= 1; assert.equal((await runSyntheticBrightData(state, transport, bounds(), clock)).reason, 'retry-after-pending');
   now = NaN; assert.equal((await runSyntheticBrightData(state, transport, bounds(), clock)).reason, 'retry-after-pending');
   assert.equal(observations, 0); now = 1030000;
   now += 30000; await runSyntheticBrightData(state, transport, bounds(), clock);
  }
  assert.equal(observations, 1); assert.equal(sends, 1);
 } finally { state?.close(); rmSync(dir, { recursive: true, force: true }); }
});

for (const [label, delay, initial] of [['overflow', '9007199254740991', 1000000], ['invalid-clock', '60', NaN]]) test(`retry-after ${label} preserves ID and fails closed`, async () => {
 const dir = mkdtempSync(join(tmpdir(), 'retry-invalid-')); const path = join(dir, 'state.db'); let state;
 try {
  DurableState.createBound(path, binding, createTraversal({ seed: { latitude: 51, longitude: -1 }, spacing: 1000, area: { type: 'radius', radius: 2000 } }, { cells: 1, submissions: 1, activeTime: 10000 }));
  let sends = 0, observations = 0, now = initial;
  const clock = { monotonicNow: () => 0, wallNow: () => now };
  const transport = { submit: async () => { sends++; return { status: 202, body: { snapshot_id: 'known' }, retryAfter: delay }; }, observe: async () => { observations++; return { status: 200, body: { status: 'ready' } }; }, retrieve: async () => ({ status: 200, body: [] }) };
  state = DurableState.openBound(path, binding);
  assert.equal((await runSyntheticBrightData(state, transport, bounds(), clock)).reason, 'retry-after-pending');
  state.close(); state = DurableState.openBound(path, binding); now = 2000000;
  assert.equal((await runSyntheticBrightData(state, transport, bounds(), clock)).reason, 'retry-after-pending');
  assert.equal(state.readTraversal().attempts[0].knownId, 'known'); assert.equal(sends, 1); assert.equal(observations, 0);
 } finally { state?.close(); rmSync(dir, { recursive: true, force: true }); }
});

for (const header of ['Wed, 21 Oct 2015 07:28:00 GMT', 'unsupported-value']) test(`unsupported submission Retry-After is durably blocked: ${header}`, async () => {
 const { createBrightDataHttpCandidate } = await import('../dist/bright-data-http-candidate.js');
 const dir = mkdtempSync(join(tmpdir(), 'retry-unsupported-')); const path = join(dir, 'state.db'); let state;
 try {
  DurableState.createBound(path, binding, createTraversal({ seed: { latitude: 51, longitude: -1 }, spacing: 1000, area: { type: 'radius', radius: 2000 } }, { cells: 1, submissions: 1, activeTime: 10000 }));
  const calls = [];
  const transport = createBrightDataHttpCandidate('synthetic-key', 1000, async (url, init) => {
   calls.push([String(url), init.method]);
   return new Response(JSON.stringify({ snapshot_id: 'known' }), { status: 202, headers: { 'retry-after': header } });
  });
  state = DurableState.openBound(path, binding);
  const first = await runSyntheticBrightData(state, transport, bounds());
  assert.equal(first.reason, 'invalid-retry-after');
  assert.equal(state.readTraversal().attempts[0].knownId, 'known');
  assert.ok(!JSON.stringify(state.readTraversal()).includes(header));
  state.close(); state = DurableState.openBound(path, binding);
  assert.equal((await runSyntheticBrightData(state, transport, bounds())).reason, 'invalid-retry-after');
  assert.equal(calls.length, 1);
 } finally { state?.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('persisted unsupported retry block prevents all provider actions after reopen', async () => {
 const { admitNextCell, reserveSubmission, dispatchSubmission, markUncertain } = await import('../dist/traversal.js');
 const dir = mkdtempSync(join(tmpdir(), 'retry-block-reopen-')); const path = join(dir, 'state.db'); let state;
 try {
  DurableState.createBound(path, binding, createTraversal({ seed: { latitude: 51, longitude: -1 }, spacing: 1000, area: { type: 'radius', radius: 2000 } }, { cells: 2, submissions: 2, activeTime: 10000 }));
  state = DurableState.openBound(path, binding);
  state.transitionTraversal(s => { s = admitNextCell(s); const key = Object.keys(s.cells).find(k => s.cells[k].outcome === 'running'); s = reserveSubmission(s, key); s = dispatchSubmission(s, key); s = markUncertain(s, key, 'isolated', 'known'); return {...s, attempts:s.attempts.map(a => ({...a, observationDisposition:'stopped', submissionBlockReason:'invalid-retry-after'}))}; });
  state.close(); state = DurableState.openBound(path, binding);
  const calls = []; const transport = { submit: async () => { calls.push('submit'); throw Error('unexpected submit'); }, observe: async () => { calls.push('observe'); throw Error('unexpected observe'); }, retrieve: async () => { calls.push('retrieve'); throw Error('unexpected retrieve'); } };
  await runSyntheticBrightData(state, transport, bounds());
  assert.deepEqual(calls, []);
  const { observeDurableBrightData, submitDurableBrightData } = await import('../dist/durable-bright-data-submission.js');
  await assert.rejects(observeDurableBrightData(state, transport, bounds()), /blocked/);
  await assert.rejects(submitDurableBrightData(state, transport, bounds()), /blocked/);
  assert.deepEqual(calls, []);
 } finally { state?.close(); rmSync(dir, { recursive: true, force: true }); }
});

for (const delay of [undefined, '0', '60']) test(`actual HTTP adapter retry-after ${delay ?? 'absent'} preserves supported behavior`, async () => {
 const { createBrightDataHttpCandidate } = await import('../dist/bright-data-http-candidate.js');
 const dir = mkdtempSync(join(tmpdir(), 'retry-adapter-control-')); const path = join(dir, 'state.db'); let state;
 try {
  DurableState.createBound(path, binding, createTraversal({seed:{latitude:51,longitude:-1},spacing:1000,area:{type:'radius',radius:2000}}, {cells:1,submissions:1,activeTime:10000}));
  let now = 1000000; const calls = [];
  const clock = {monotonicNow:() => 0, wallNow:() => now};
  const transport = createBrightDataHttpCandidate('synthetic-key', 1000, async (url, init) => {
   calls.push([new URL(url).pathname,init.method]);
   const response = init.method === 'POST' ? {snapshot_id:'known'} : String(url).includes('/progress/') ? {status:'ready'} : [];
   return new Response(JSON.stringify(response), {status:init.method === 'POST' ? 202 : 200, headers: init.method === 'POST' && delay !== undefined ? {'retry-after':delay} : {}});
  });
  state = DurableState.openBound(path, binding); await runSyntheticBrightData(state, transport, bounds(), clock);
  state.close(); state = DurableState.openBound(path, binding);
  if (delay === '60') {
   assert.equal(calls.length,1); now += 30000;
   assert.equal((await runSyntheticBrightData(state, transport, bounds(), clock)).reason,'retry-after-pending');
   assert.equal(calls.length,1); now += 30000;
   await runSyntheticBrightData(state, transport, bounds(), clock);
  }
  assert.deepEqual(calls.map(c => c[1]), ['POST','GET','GET']);
 } finally {state?.close(); rmSync(dir,{recursive:true,force:true});}
});

test('missing retry deadline remains pending after reopen without provider calls', async () => {
 const dir=mkdtempSync(join(tmpdir(),'retry-missing-deadline-')); const path=join(dir,'state.db'); let state;
 try {
  DurableState.createBound(path,binding,createTraversal({seed:{latitude:51,longitude:-1},spacing:1000,area:{type:'radius',radius:2000}},{cells:1,submissions:1,activeTime:10000}));
  const calls=[]; const transport={submit:async()=>{calls.push('submit'); return {status:202,body:{snapshot_id:'known'},retryAfter:'60'};},observe:async()=>{calls.push('observe'); throw Error('unexpected');},retrieve:async()=>{calls.push('retrieve'); throw Error('unexpected');}};
  state=DurableState.openBound(path,binding); await runSyntheticBrightData(state,transport,bounds(),{monotonicNow:()=>0,wallNow:()=>NaN});
  state.close(); state=DurableState.openBound(path,binding);
  assert.equal((await runSyntheticBrightData(state,transport,bounds(),{monotonicNow:()=>0,wallNow:()=>2000000})).reason,'retry-after-pending');
  assert.deepEqual(calls,['submit']);
 } finally {state?.close(); rmSync(dir,{recursive:true,force:true});}
});
