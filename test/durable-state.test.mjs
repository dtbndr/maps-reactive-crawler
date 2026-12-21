import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { spawn, spawnSync } from 'node:child_process';
import { DurableState, readOnlyBoundSnapshot, readOnlyCheckpointSnapshot, setAfterCreateForTest, setAfterOwnerReadForTest, setAfterTraversalWriteForTest, setBeforePublishForTest } from '../dist/durable-state.js';
import { effectiveResumeLimits, providerResumeFingerprint } from '../dist/provider-resume-fingerprint.js';
import { createTraversal, validateGeometry, admitNextCell, reserveSubmission, dispatchSubmission, observeKnownId, applyDiscoveryResult } from '../dist/index.js';
import { projectOperatorStatus } from '../dist/operator-status.js';
import { executeDurableDiscovery, setDurableDiscoveryBoundaryHookForTest } from '../dist/durable-discovery.js';

const temp = () => { const dir = mkdtempSync(join(tmpdir(), 'crawler-state-')); return { dir, path: join(dir, 'state.db') }; };
test('public DurableState.open rejects bound checkpoints before application mutation', () => {
  const {dir,path}=temp();
  try {
    const db=new DatabaseSync(path);
    db.exec('CREATE TABLE checkpoint (id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL, payload TEXT NOT NULL); CREATE TABLE owner (id INTEGER PRIMARY KEY CHECK(id=1), pid INTEGER NOT NULL); CREATE TABLE operator_binding (id INTEGER PRIMARY KEY CHECK(id=1), payload TEXT NOT NULL);');
    db.prepare('INSERT INTO checkpoint VALUES(1,1,?)').run(JSON.stringify({version:1,work:[],observations:[],gaps:[]}));
    db.prepare("INSERT INTO operator_binding VALUES(1,'bound')").run();
    db.close();
    assert.throws(() => DurableState.open(path), /operator-bound|bound checkpoint/i);
    const verify=new DatabaseSync(path);
    try {
      assert.equal(verify.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='traversal'").get(), undefined);
      assert.equal(verify.prepare('SELECT pid FROM owner WHERE id=1').get(), undefined);
    } finally { verify.close(); }
  } finally { rmSync(dir,{recursive:true,force:true}); }
});

test('durable state persists atomic transitions and can be reopened', () => {
  const {dir,path}=temp();
  try { const state=DurableState.open(path); assert.deepEqual(state.read(), {version:1,work:[],observations:[],gaps:[]}); state.transition(s=>({...s,work:[{id:'work-1',status:'pending'}]})); state.close(); const reopened=DurableState.open(path); assert.equal(reopened.read().work[0].status,'pending'); reopened.close(); }
  finally { rmSync(dir,{recursive:true,force:true}); }
});
test('ownership remains exclusive when a contender opens after the owner read', () => {
  const {dir,path}=temp();
  try {
    let contenderError;
    setAfterOwnerReadForTest(() => {
      setAfterOwnerReadForTest(undefined);
      try { const contender=DurableState.open(path); contender.close(); }
      catch (error) { contenderError=error; }
    });
    const owner=DurableState.open(path);
    setAfterOwnerReadForTest(undefined);
    assert.match(String(contenderError),/locked|busy|owned/i);
    assert.throws(()=>DurableState.open(path),/owned/);
    owner.close();
  } finally { setAfterOwnerReadForTest(undefined); rmSync(dir,{recursive:true,force:true}); }
});
test('SQLite writer-claim failure is distinct from application owner refusal', () => {
  const {dir,path}=temp();
  try {
    const state=DurableState.open(path);
    const writer=new DatabaseSync(path);
    writer.exec('BEGIN IMMEDIATE');
    try {
      assert.throws(() => DurableState.open(path), error => {
        assert.match(String(error), /locked|busy/i);
        assert.doesNotMatch(String(error), /already owned/i);
        return true;
      });
    } finally { writer.exec('ROLLBACK'); writer.close(); }
    assert.throws(() => DurableState.open(path), /already owned/i);
    state.close();
  } finally { rmSync(dir,{recursive:true,force:true}); }
});
test('exclusive ownership rejects simultaneous contention and permits reacquisition after close', () => {
  const {dir,path}=temp();
  try { const owner=DurableState.open(path); assert.throws(()=>DurableState.open(path),/owned/); owner.close(); const reopened=DurableState.open(path); reopened.close(); }
  finally { rmSync(dir,{recursive:true,force:true}); }
});
test('concurrent first opens initialize one checkpoint and grant ownership to one contender', async () => {
  const {dir,path}=temp();
  const release=join(dir,'release');
  const script=`import { existsSync, writeFileSync } from 'node:fs'; import { DurableState } from ${JSON.stringify(new URL('../dist/durable-state.js', import.meta.url).href)}; const [path,result,release]=process.argv.slice(1); try { const state=DurableState.open(path); writeFileSync(result,'owned'); while (!existsSync(release)) await new Promise(r=>setTimeout(r,1)); state.close(); } catch (e) { if (/owned|busy|locked/i.test(e.message)) writeFileSync(result,'rejected'); else throw e; }`;
  const children=[0,1].map(index=>spawn(process.execPath,['--input-type=module','-e',script,path,join(dir,`result-${index}`),release],{stdio:['ignore','pipe','pipe']}));
  try {
    const outcomesPromise=Promise.all(children.map(child=>new Promise((resolve,reject)=>{let out='',err=''; child.stdout.on('data',x=>out+=x); child.stderr.on('data',x=>err+=x); child.on('exit',code=>code===0?resolve(out.trim()):reject(new Error(err||`contender exited ${code}`)));})));
    const deadline=Date.now()+5000;
    while ((!existsSync(join(dir,'result-0')) || !existsSync(join(dir,'result-1'))) && Date.now()<deadline) await new Promise(r=>setTimeout(r,10));
    assert.ok(existsSync(join(dir,'result-0')) && existsSync(join(dir,'result-1')),'contenders did not report in time');
    writeFileSync(release,'go');
    await Promise.race([outcomesPromise, new Promise((_, reject) => setTimeout(() => reject(new Error('contenders did not exit within 5s after release')), 5000))]);
    const outcomes=[0,1].map(index=>readFileSync(join(dir,`result-${index}`),'utf8'));
    assert.ok(outcomes.filter(x=>x==='owned').length <= 1,JSON.stringify(outcomes));
    const recovered=DurableState.open(path); assert.deepEqual(recovered.read(),{version:1,work:[],observations:[],gaps:[]}); recovered.close();
  } finally {
    for (const child of children) if (child.exitCode===null) child.kill('SIGKILL');
    await Promise.all(children.map(child=>child.exitCode!==null ? Promise.resolve() : new Promise(resolve=>{ const timer=setTimeout(resolve,2000); child.once('exit',()=>{clearTimeout(timer);resolve();}); })));
    rmSync(dir,{recursive:true,force:true});
  }
});
test('rejects structurally corrupt work and missing ownership metadata', () => {
  const {dir,path}=temp();
  try {
    let state=DurableState.open(path); state.close();
    let db=new DatabaseSync(path); db.prepare('UPDATE checkpoint SET payload=?').run(JSON.stringify({version:1,work:[null],observations:[],gaps:[]})); db.close();
    assert.throws(()=>DurableState.open(path),/corrupt/i);
    db=new DatabaseSync(path); db.exec('DROP TABLE owner'); db.close();
    assert.throws(()=>DurableState.open(path),/missing required table/);
  } finally { rmSync(dir,{recursive:true,force:true}); }
});
test('fails closed for existing empty databases and malformed owner PIDs', () => {
  const {dir,path}=temp();
  try {
    writeFileSync(path, '');
    assert.throws(()=>DurableState.open(path),/corrupt|missing|required/i);
    const fresh=join(dir,'fresh.db'); const state=DurableState.open(fresh); state.close();
    const db=new DatabaseSync(fresh); db.prepare('INSERT INTO owner(id,pid) VALUES(1,?)').run(2147483648); db.close();
    assert.throws(()=>DurableState.open(fresh),/invalid owner PID/);
  } finally { rmSync(dir,{recursive:true,force:true}); }
});
test('rejects unsupported schema and corrupt persisted payload', () => {
  const {dir,path}=temp();
  try {
    let db=new DatabaseSync(path); db.exec("CREATE TABLE checkpoint(id INTEGER PRIMARY KEY, version INTEGER, payload TEXT); CREATE TABLE owner(id INTEGER PRIMARY KEY, pid INTEGER); INSERT INTO checkpoint VALUES(1,2,'{}')"); db.close();
    assert.throws(()=>DurableState.open(path),/schema version/);
    db=new DatabaseSync(path); db.exec("UPDATE checkpoint SET version=1,payload='not-json'"); db.close();
    assert.throws(()=>DurableState.open(path));
  } finally { rmSync(dir,{recursive:true,force:true}); }
});
test('fails closed for orphan SQLite sidecars without a checkpoint', () => {
  const {dir,path}=temp();
  try {
    writeFileSync(`${path}-journal`, 'orphan');
    assert.throws(() => DurableState.open(path), /orphan SQLite sidecar/);
    assert.equal(readFileSync(`${path}-journal`, 'utf8'), 'orphan');
  } finally { rmSync(dir,{recursive:true,force:true}); }
});
test('fails closed for empty database with stale initialization marker', () => {
  const {dir,path}=temp();
  try {
    writeFileSync(path, '');
    writeFileSync(`${path}.initializing`, '');
    assert.throws(()=>DurableState.open(path),/corrupt|missing|required/i);
  } finally { rmSync(dir,{recursive:true,force:true}); }
});
test('rejects empty database substituted after atomic publication', () => {
  const {dir,path}=temp();
  try {
    setAfterCreateForTest(() => { setAfterCreateForTest(undefined); rmSync(path, { force: true }); writeFileSync(path, ''); });
    assert.throws(() => DurableState.open(path), /corrupt|missing|required|identity/i);
  } finally { setAfterCreateForTest(undefined); rmSync(dir,{recursive:true,force:true}); }
});
test('process death before publication leaves no final checkpoint and initializes safely afterward', () => {
  const {dir,path}=temp();
  try {
    const child=spawnSync(process.execPath,['--input-type=module','-e',`import {existsSync} from 'node:fs'; import {DurableState,setBeforePublishForTest} from ${JSON.stringify(new URL('../dist/durable-state.js', import.meta.url).href)}; setBeforePublishForTest(()=>{ if(existsSync(${JSON.stringify(path)})) throw Error('checkpoint published too early'); process.exit(78); }); DurableState.open(${JSON.stringify(path)});`],{encoding:'utf8'});
    assert.equal(child.status,78,child.stderr);
    assert.equal(existsSync(path),false,'interrupted initialization exposed a final checkpoint');
    const recovered=DurableState.open(path);
    assert.deepEqual(recovered.read(),{version:1,work:[],observations:[],gaps:[]});
    recovered.close();
  } finally { rmSync(dir,{recursive:true,force:true}); }
});
test('process death after publication reopens the same checkpoint', () => {
  const {dir,path}=temp();
  try {
    const child=spawnSync(process.execPath,['--input-type=module','-e',`import {existsSync,writeFileSync} from 'node:fs'; import {DatabaseSync} from 'node:sqlite'; import {DurableState,setAfterCreateForTest} from ${JSON.stringify(new URL('../dist/durable-state.js', import.meta.url).href)}; setAfterCreateForTest(()=>{ if(!existsSync(${JSON.stringify(path)})) throw Error('not published'); const db=new DatabaseSync(${JSON.stringify(path)}); db.prepare('UPDATE checkpoint SET payload=?').run(JSON.stringify({version:1,work:[{id:'survived',status:'pending'}],observations:[],gaps:[]})); db.close(); process.exit(77); }); DurableState.open(${JSON.stringify(path)});`],{encoding:'utf8'});
    assert.equal(child.status,77,child.stderr);
    assert.equal(existsSync(path),true);
    const recovered=DurableState.open(path); assert.deepEqual(recovered.read().work,[{id:'survived',status:'pending'}]); recovered.close();
  } finally { rmSync(dir,{recursive:true,force:true}); }
});
test('reacquires ownership after abrupt owner process death', () => {
  const {dir,path}=temp();
  try {
    const child=spawnSync(process.execPath,['--input-type=module','-e',`import {DurableState} from ${JSON.stringify(new URL('../dist/durable-state.js', import.meta.url).href)}; DurableState.open(${JSON.stringify(path)}); process.exit(0);`],{encoding:'utf8'});
    assert.equal(child.status,0,child.stderr);
    const recovered=DurableState.open(path); recovered.close();
  } finally { rmSync(dir,{recursive:true,force:true}); }
});

function createTraversalWithCandidates(candidates) {
  let state = createTraversal(validateGeometry({ seed: { latitude: 0, longitude: 0 }, spacing: 100, area: { type: 'bbox', south: -1, north: 1, west: -1, east: 1 } }), { cells: 5, submissions: 1, activeTime: 100 });
  const key = state.queue[0];
  state = reserveSubmission(admitNextCell(state), key);
  state = { ...state, attempts: state.attempts.map(a => ({ ...a, status: 'dispatched', knownId: 'synthetic' })) };
  state = observeKnownId(state, key, 'synthetic', 0);
  return applyDiscoveryResult(state, key, { status: 'success', candidates });
}

test('v0.1.0 legacy checkpoint without optional candidate metadata opens cleanly alongside valid optional metadata', () => {
  const { dir, path } = temp();
  const identity = 'a'.repeat(64);
  try {
    const state = createTraversalWithCandidates([
      { id: 'legacy', name: 'Legacy Place', coordinate: { latitude: 0, longitude: 0 } },
      {
        id: 'enriched',
        name: 'Enriched Place',
        address: '10 Test Way',
        url: 'https://maps.example.test/enriched',
        category: 'Coffee Shop',
        rating: 0,
        reviewsCount: 0,
        phoneNumber: '+1 555-0100',
        website: 'https://enriched.example.test',
      },
    ]);
    DurableState.createBound(path, identity, state);
    const snapshot = readOnlyCheckpointSnapshot(path);
    assert.equal(snapshot.traversal.candidates[0].id, 'legacy');
    assert.equal(Object.hasOwn(snapshot.traversal.candidates[0], 'address'), false);
    assert.equal(snapshot.traversal.candidates[1].rating, 0);
    assert.equal(snapshot.traversal.candidates[1].reviewsCount, 0);
    const reopened = DurableState.openBound(path, identity);
    reopened.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('fails closed with Corrupt traversal checkpoint on malformed persisted optional candidate metadata', () => {
  const { dir, path } = temp();
  const identity = 'b'.repeat(64);
  try {
    const baseState = createTraversalWithCandidates([{ id: 'p1', name: 'Place One' }]);
    DurableState.createBound(path, identity, baseState);
    const malformedCases = [
      ['address null', { address: null }],
      ['address empty', { address: '' }],
      ['address whitespace', { address: '   ' }],
      ['address number', { address: 42 }],
      ['url empty', { url: '' }],
      ['url null', { url: null }],
      ['category whitespace', { category: '\t\n' }],
      ['phoneNumber number', { phoneNumber: 12345 }],
      ['website boolean', { website: true }],
      ['rating null', { rating: null }],
      ['rating negative', { rating: -0.1 }],
      ['rating above 5', { rating: 5.1 }],
      ['rating string', { rating: '4.5' }],
      ['reviewsCount null', { reviewsCount: null }],
      ['reviewsCount negative', { reviewsCount: -1 }],
      ['reviewsCount float', { reviewsCount: 1.5 }],
      ['reviewsCount unsafe integer', { reviewsCount: Number.MAX_SAFE_INTEGER + 1 }],
      ['reviewsCount string', { reviewsCount: '10' }],
    ];
    const db = new DatabaseSync(path);
    const update = db.prepare('UPDATE traversal SET payload = ? WHERE id = 1');
    try {
      for (const [label, patch] of malformedCases) {
        const corrupt = structuredClone(baseState);
        Object.assign(corrupt.candidates[0], patch);
        update.run(JSON.stringify(corrupt));
        assert.throws(() => readOnlyCheckpointSnapshot(path), /Corrupt traversal checkpoint/, `readOnlyCheckpointSnapshot should reject ${label}`);
        assert.throws(() => DurableState.openBound(path, identity), /Corrupt traversal checkpoint/, `openBound should reject ${label}`);
      }
    } finally { db.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('round-trips all 11 optional curated Maps detail fields in durable checkpoints', () => {
  const { dir, path } = temp();
  const identity = 'c'.repeat(64);
  try {
    const state = createTraversalWithCandidates([
      {
        id: 'p-detail',
        name: 'Detailed Place',
        openHours: { Monday: ['09:00-17:00'] },
        permanentlyClosed: false,
        temporarilyClosed: true,
        isClaimed: false,
        allCategories: ['Cafe', 'Bakery'],
        cid: '123456',
        reservationLink: 'https://reserve.example.test',
        webResults: [{ title: 'Home', preview: 'Cafe', link: 'https://example.test', domain: 'example.test' }],
        description: 'Great coffee',
        about: [{ id: 'wifi', enabled: true }],
        servicesProvided: ['Dine-in', { name: 'Takeout' }],
      },
    ]);
    DurableState.createBound(path, identity, state);
    const snapshot = readOnlyCheckpointSnapshot(path);
    const c = snapshot.traversal.candidates[0];
    assert.deepEqual(c.openHours, { Monday: ['09:00-17:00'] });
    assert.equal(c.permanentlyClosed, false);
    assert.equal(c.temporarilyClosed, true);
    assert.equal(c.isClaimed, false);
    assert.deepEqual(c.allCategories, ['Cafe', 'Bakery']);
    assert.equal(c.cid, '123456');
    assert.equal(c.reservationLink, 'https://reserve.example.test');
    assert.deepEqual(c.webResults, [{ title: 'Home', preview: 'Cafe', link: 'https://example.test', domain: 'example.test' }]);
    assert.equal(c.description, 'Great coffee');
    assert.deepEqual(c.about, [{ id: 'wifi', enabled: true }]);
    assert.deepEqual(c.servicesProvided, ['Dine-in', { name: 'Takeout' }]);
    const reopened = DurableState.openBound(path, identity);
    reopened.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('fails closed with Corrupt traversal checkpoint on malformed persisted values for the 11 curated Maps detail fields', () => {
  const { dir, path } = temp();
  const identity = 'd'.repeat(64);
  try {
    const baseState = createTraversalWithCandidates([{ id: 'p1', name: 'Place One' }]);
    DurableState.createBound(path, identity, baseState);
    const malformedCases = [
      ['openHours empty object', { openHours: {} }],
      ['openHours array', { openHours: ['Mon'] }],
      ['openHours null', { openHours: null }],
      ['openHours proto key', { openHours: JSON.parse('{"__proto__":{"a":1},"Mon":["9-5"]}') }],
      ['openHours constructor key', { openHours: { constructor: 'bad' } }],
      ['openHours prototype key', { openHours: { prototype: 'bad' } }],
      ['permanentlyClosed string', { permanentlyClosed: 'false' }],
      ['permanentlyClosed null', { permanentlyClosed: null }],
      ['temporarilyClosed number', { temporarilyClosed: 1 }],
      ['isClaimed null', { isClaimed: null }],
      ['allCategories empty', { allCategories: [] }],
      ['allCategories blank string', { allCategories: ['Cafe', '   '] }],
      ['allCategories non-string', { allCategories: ['Cafe', 42] }],
      ['cid blank', { cid: '   ' }],
      ['cid number', { cid: 123 }],
      ['reservationLink empty', { reservationLink: '' }],
      ['reservationLink null', { reservationLink: null }],
      ['webResults empty', { webResults: [] }],
      ['webResults non-object item', { webResults: ['not-an-object'] }],
      ['webResults empty object item', { webResults: [{}] }],
      ['webResults blank field', { webResults: [{ title: '   ' }] }],
      ['webResults unknown key', { webResults: [{ title: 'Ok', extra: 'bad' }] }],
      ['description empty', { description: '' }],
      ['description null', { description: null }],
      ['about empty', { about: [] }],
      ['about object', { about: { a: 1 } }],
      ['about proto key', { about: [JSON.parse('{"__proto__":{"a":1}}')] }],
      ['servicesProvided empty', { servicesProvided: [] }],
      ['servicesProvided blank string', { servicesProvided: ['   '] }],
      ['servicesProvided prototype key', { servicesProvided: [{ prototype: 'bad' }] }],
    ];
    const db = new DatabaseSync(path);
    const update = db.prepare('UPDATE traversal SET payload = ? WHERE id = 1');
    try {
      for (const [label, patch] of malformedCases) {
        const corrupt = structuredClone(baseState);
        Object.assign(corrupt.candidates[0], patch);
        update.run(JSON.stringify(corrupt));
        assert.throws(() => readOnlyCheckpointSnapshot(path), /Corrupt traversal checkpoint/, `readOnlyCheckpointSnapshot should reject ${label}`);
        assert.throws(() => DurableState.openBound(path, identity), /Corrupt traversal checkpoint/, `openBound should reject ${label}`);
      }
      update.run(JSON.stringify(baseState));
    } finally { db.close(); }
    const opened = DurableState.openBound(path, identity);
    try {
      for (const [label, patch] of [
        ['openHours NaN', { openHours: { Monday: Number.NaN } }],
        ['about Infinity', { about: [Number.POSITIVE_INFINITY] }],
        ['servicesProvided function', { servicesProvided: [() => {}] }],
        ['servicesProvided symbol', { servicesProvided: [Symbol('x')] }],
      ]) {
        const bad = structuredClone(baseState);
        Object.assign(bad.candidates[0], patch);
        assert.throws(() => opened.writeTraversal(bad), /Corrupt traversal checkpoint/, `writeTraversal should reject ${label}`);
      }
    } finally { opened.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

const activeIntervalGeometry = validateGeometry({ seed: { latitude: 0, longitude: 0 }, spacing: 10, area: { type: 'bbox', south: -1, north: 1, west: -1, east: 1 } });

test('active interval settles once and end clears marker; invalid elapsed is rejected', () => {
  const dir = mkdtempSync(join(tmpdir(), 'active-interval-'));
  const state = DurableState.open(join(dir, 'state.db'));
  state.writeTraversal(createTraversal(activeIntervalGeometry, { cells: 1, submissions: 1, activeTime: 100 }));
  try {
    assert.equal(state.readTraversal().activeInterval, undefined);
    state.beginActiveInterval();
    assert.equal(state.readTraversal().activeInterval, true);
    assert.throws(() => state.beginActiveInterval(), /interval/i);
    for (const elapsed of [-1, NaN, Infinity]) assert.throws(() => state.settleActiveInterval(elapsed), /elapsed/i);
    state.settleActiveInterval(3.5);
    assert.equal(state.readTraversal().activeTime, 3.5);
    assert.equal(state.readTraversal().activeInterval, true);
    state.endActiveInterval();
    assert.equal(state.readTraversal().activeInterval, false);
    assert.equal(state.readTraversal().activeTime, 3.5);
  } finally { state.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('active interval rejects in-place cancellation mutations', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cancel-mutation-'));
  const db = DurableState.open(join(dir, 's.db'));
  try {
    db.writeTraversal(createTraversal(activeIntervalGeometry, { cells: 1, submissions: 1, activeTime: 100 }));
    db.beginActiveInterval();
    for (const mutateInterval of [false, true]) {
      const before = db.readTraversal();
      assert.throws(() => db.transitionTraversal(s => { s.cancelled = true; if (mutateInterval) s.activeInterval = false; return s; }), /active interval/);
      assert.deepEqual(db.readTraversal(), before);
    }
    db.endActiveInterval();
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

const applyRecoveryDebit = (state, elapsed, evidence) => state.transitionTraversal(v => ({ ...v, activeTime: v.activeTime + elapsed, recoveryPending: false, activeInterval: false, cleanPauseEvidence: undefined, recoveryDebitEvidence: { elapsed, evidence } }));

test('fresh process fails closed after crash; finite debit resolves', () => {
  const dir = mkdtempSync(join(tmpdir(), 'recovery-time-')); const path = join(dir, 'state.db');
  try {
    const init = `import {DurableState} from './dist/durable-state.js';import {createTraversal} from './dist/traversal.js';const d=DurableState.open(${JSON.stringify(path)});d.writeTraversal(createTraversal(${JSON.stringify(activeIntervalGeometry)},{cells:1,submissions:1,activeTime:10}));process.exit(0)`;
    assert.equal(spawnSync(process.execPath, ['--input-type=module', '-e', init], { encoding: 'utf8' }).status, 0);
    const state = DurableState.open(path); assert.equal(state.readTraversal().recoveryPending, true);
    assert.throws(() => executeDurableDiscovery(state, () => ({ id: 'bad' }), () => ({ result: { status: 'empty' }, elapsed: 1 })));
    applyRecoveryDebit(state, 2, 'bounded conservative interval'); assert.equal(state.readTraversal().activeTime, 2); assert.equal(state.readTraversal().recoveryPending, false); state.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('orderly close preserves active interval evidence for explicit debit before queued work', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orderly-active-interval-')); const path = join(dir, 'state.db');
  try {
    const first = DurableState.open(path); first.writeTraversal({ ...createTraversal(activeIntervalGeometry, { cells: 1, submissions: 1, activeTime: 10 }), activeInterval: true }); first.close();
    const reopened = DurableState.open(path); assert.equal(reopened.readTraversal().recoveryPending, true); let sends = 0;
    assert.throws(() => executeDurableDiscovery(reopened, () => { sends++; return { id: 'x' }; }, () => ({ result: { status: 'empty' }, elapsed: 1 })), /Recovery accounting is unresolved/); assert.equal(sends, 0);
    applyRecoveryDebit(reopened, 2, 'bounded interval debit'); assert.equal(reopened.readTraversal().activeTime, 2);
    executeDurableDiscovery(reopened, () => { sends++; return { id: 'x' }; }, () => ({ result: { status: 'empty' }, elapsed: 1 }), 'global', undefined, { monotonicNow: () => 1 }); assert.equal(sends, 1); reopened.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

for (const status of ['reserved', 'dispatched']) {
  test(`${status} attempt survives settlement confirmation failure, close, and recovery debit without resend`, () => {
    const dir = mkdtempSync(join(tmpdir(), `settlement-${status}-`)); const path = join(dir, 'state.db'); let writes = 0, sends = 0;
    try {
      const state = DurableState.open(path); state.writeTraversal(createTraversal(activeIntervalGeometry, { cells: 1, submissions: 1, activeTime: 10 }));
      let clock = 0, armed = false;
      setDurableDiscoveryBoundaryHookForTest(boundary => { if (boundary === status) { clock = 10; armed = true; } });
      setAfterTraversalWriteForTest(() => { if (armed && ++writes === 2) throw Error('injected persistence failure'); });
      assert.throws(() => executeDurableDiscovery(state, () => { sends++; return { id: 'provider-id' }; }, () => ({ result: { status: 'empty' }, elapsed: 1 }), 'global', undefined, { monotonicNow: () => clock }), /injected persistence failure/);
      setDurableDiscoveryBoundaryHookForTest(undefined);
      setAfterTraversalWriteForTest(undefined); assert.equal(sends, 0);
      const persisted = state.readTraversal().attempts.at(-1); assert.equal(persisted.status, status); state.close();
      const reopened = DurableState.open(path); assert.equal(reopened.readTraversal().recoveryPending, true); assert.equal(reopened.readTraversal().attempts.at(-1).status, status);
      assert.throws(() => executeDurableDiscovery(reopened, () => { sends++; return { id: 'duplicate' }; }, () => ({ result: { status: 'empty' }, elapsed: 1 })), /Recovery accounting is unresolved/); assert.equal(sends, 0);
      applyRecoveryDebit(reopened, 1, 'bounded interval debit'); assert.equal(reopened.readTraversal().activeTime, 11); assert.equal(reopened.readTraversal().recoveryPending, false);
      assert.throws(() => executeDurableDiscovery(reopened, () => { sends++; return { id: 'duplicate' }; }, () => ({ result: { status: 'empty' }, elapsed: 1 }))); assert.equal(sends, 0); reopened.close();
    } finally { setDurableDiscoveryBoundaryHookForTest(undefined); setAfterTraversalWriteForTest(undefined); rmSync(dir, { recursive: true, force: true }); }
  });
}

test('invalid initial clock sample leaves marker recoverable after reopen', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bad-initial-clock-')); const path = join(dir, 'state.db'); let sends = 0;
  try {
    const state = DurableState.open(path); state.writeTraversal(createTraversal(activeIntervalGeometry, { cells: 1, submissions: 1, activeTime: 10 }));
    assert.throws(() => executeDurableDiscovery(state, () => { sends++; return { id: 'x' }; }, () => ({ result: { status: 'empty' }, elapsed: 1 }), 'global', undefined, { monotonicNow: () => NaN }), /Invalid monotonic clock sample/);
    assert.equal(sends, 0); state.close();
    const reopened = DurableState.open(path); assert.equal(reopened.readTraversal().recoveryPending, true);
    applyRecoveryDebit(reopened, 1, 'bad-clock conservative debit'); assert.equal(reopened.readTraversal().recoveryPending, false); reopened.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('malformed clean-pause marker after abrupt death fails closed without sending', () => {
  const dir = mkdtempSync(join(tmpdir(), 'malformed-clean-pause-')); const path = join(dir, 'state.db');
  try {
    const child = `import {DurableState} from './dist/durable-state.js';import {DatabaseSync} from 'node:sqlite';import {createTraversal} from './dist/traversal.js';const d=DurableState.open(${JSON.stringify(path)});d.writeTraversal(createTraversal(${JSON.stringify(activeIntervalGeometry)},{cells:1,submissions:1,activeTime:10}));const raw=new DatabaseSync(${JSON.stringify(path)});raw.prepare('UPDATE traversal SET payload=?').run(JSON.stringify({...d.readTraversal(),cleanPauseEvidence:{}}));raw.close();process.exit(0)`;
    assert.equal(spawnSync(process.execPath, ['--input-type=module', '-e', child], { encoding: 'utf8' }).status, 0);
    assert.throws(() => DurableState.open(path), /Corrupt traversal checkpoint/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('valid clean pause before abrupt death does not demand debit', () => {
  const dir = mkdtempSync(join(tmpdir(), 'clean-pause-crash-')); const path = join(dir, 'state.db');
  try {
    const child = `import {DurableState} from './dist/durable-state.js';import {createTraversal} from './dist/traversal.js';const d=DurableState.open(${JSON.stringify(path)});d.writeTraversal(createTraversal(${JSON.stringify(activeIntervalGeometry)},{cells:1,submissions:1,activeTime:10}));d.transitionTraversal(v=>({...v,paused:true,recoveryPending:false,cleanPauseEvidence:{evidence:'operator paused before exit'}}));process.exit(0)`;
    assert.equal(spawnSync(process.execPath, ['--input-type=module', '-e', child], { encoding: 'utf8' }).status, 0);
    const reopened = DurableState.open(path); const state = reopened.readTraversal(); assert.equal(state.recoveryPending, false); assert.equal(state.paused, true); assert.equal(state.cleanPauseEvidence.evidence, 'operator paused before exit'); reopened.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('legacy checkpoint without recoveryPending opens normally, and stale-owner recovery marks it pending', () => {
  const dir = mkdtempSync(join(tmpdir(), 'legacy-recovery-marker-')); const path = join(dir, 'state.db');
  try {
    const child = `import {DurableState} from './dist/durable-state.js';import {DatabaseSync} from 'node:sqlite';import {createTraversal} from './dist/traversal.js';const d=DurableState.open(${JSON.stringify(path)});d.writeTraversal(createTraversal(${JSON.stringify(activeIntervalGeometry)},{cells:1,submissions:1,activeTime:10}));const db=new DatabaseSync(${JSON.stringify(path)});const s=JSON.parse(db.prepare('SELECT payload FROM traversal WHERE id=1').get().payload);delete s.recoveryPending;db.prepare('UPDATE traversal SET payload=?').run(JSON.stringify(s));db.close();process.exit(0)`;
    assert.equal(spawnSync(process.execPath, ['--input-type=module', '-e', child], { encoding: 'utf8' }).status, 0);
    const recovered = DurableState.open(path); assert.equal(recovered.readTraversal().recoveryPending, true); recovered.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('unresolved crash accounting blocks admission and dispatch', () => {
  let state = createTraversal(activeIntervalGeometry, { cells: 3, submissions: 3, activeTime: 100 });
  state = { ...state, queue: ['0,0'], recoveryPending: true };
  assert.throws(() => admitNextCell(state), /recovery/i);
  state = { ...state, cells: { '0,0': { outcome: 'running' } } };
  state = { ...state, attempts: [{ id: 'a', workId: 'work:0,0', cellKey: '0,0', status: 'reserved' }], submissions: 1 };
  assert.throws(() => dispatchSubmission(state, '0,0'), /recovery/i);
});

test('ordinary traversal writes cannot overwrite unmarked recovery-pending checkpoints', () => {
  const dir = mkdtempSync(join(tmpdir(), 'time-unit-')); const path = join(dir, 'state.db');
  try {
    const d = DurableState.open(path);
    const marked = createTraversal(activeIntervalGeometry, { cells: 1, submissions: 1, activeTime: 10 });
    d.writeTraversal(marked);
    const legacy = { ...marked, timeUnit: undefined, recoveryPending: true };
    const raw = new DatabaseSync(path);
    raw.prepare('UPDATE traversal SET payload=?').run(JSON.stringify(legacy));
    raw.close();
    assert.throws(() => d.writeTraversal(marked), /unmarked/);
    const check = new DatabaseSync(path);
    const unchanged = JSON.parse(check.prepare('SELECT payload FROM traversal').get().payload);
    check.close();
    assert.equal(unchanged.timeUnit, undefined);
    assert.equal(unchanged.recoveryPending, true);
    assert.throws(() => d.transitionTraversal(() => marked), /unmarked/);
    d.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('serialized traversal writes and transitions must retain validated time marker', () => {
  const dir = mkdtempSync(join(tmpdir(), 'time-unit-')); const path = join(dir, 'state.db');
  try {
    const d = DurableState.open(path);
    const marked = createTraversal(activeIntervalGeometry, { cells: 1, submissions: 1, activeTime: 10 });
    const adversarial = { ...marked, toJSON() { return { ...marked, timeUnit: undefined }; } };
    assert.throws(() => d.writeTraversal(adversarial), /unmarked/);
    d.writeTraversal(marked);
    assert.throws(() => d.transitionTraversal(() => ({ ...marked, toJSON() { return { ...marked, timeUnit: undefined }; } })), /unmarked/);
    assert.equal(d.readTraversal().timeUnit, 'milliseconds');
    d.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('DurableState accepts valid cellsBlocked subset of blocked and omitted cellsBlocked', () => {
  const { dir, path } = temp();
  try {
    const d = DurableState.open(path);
    const base = createTraversal(activeIntervalGeometry, { cells: 1, submissions: 1, activeTime: 10 });
    const withValid = { ...base, blocked: ['0,1', '0,-1'], cellsBlocked: ['0,1'] };
    d.writeTraversal(withValid);
    assert.deepEqual(d.readTraversal().cellsBlocked, ['0,1']);

    const omitted = { ...base, blocked: ['0,1'] };
    delete omitted.cellsBlocked;
    d.writeTraversal(omitted);
    assert.equal(d.readTraversal().cellsBlocked, undefined);
    d.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

for (const [label, mutate] of [
  ['non-array cellsBlocked', s => ({ ...s, blocked: ['0,1'], cellsBlocked: '0,1' })],
  ['duplicate keys in cellsBlocked', s => ({ ...s, blocked: ['0,1'], cellsBlocked: ['0,1', '0,1'] })],
  ['invalid cell key in cellsBlocked', s => ({ ...s, blocked: ['0,1'], cellsBlocked: ['not-a-cell'] })],
  ['cellsBlocked key not in blocked', s => ({ ...s, blocked: ['0,1'], cellsBlocked: ['0,-1'] })],
  ['cellsBlocked key already in admitted', s => ({ ...s, blocked: ['0,0'], cellsBlocked: ['0,0'] })],
]) {
  test(`DurableState rejects ${label}`, () => {
    const { dir, path } = temp();
    try {
      const d = DurableState.open(path);
      const base = createTraversal(activeIntervalGeometry, { cells: 1, submissions: 1, activeTime: 10 });
      assert.throws(() => d.writeTraversal(mutate(base)), /Corrupt traversal checkpoint/);
      d.close();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
}

function makePlaceEnrichmentRecord(overrides = {}) {
  return {
    providerPlaceId: 'place-1',
    websiteStatus: 'own_website',
    websiteEvidenceSource: 'http_verify',
    candidateUrl: 'https://coffee.example.test',
    verifiedWebsite: 'https://coffee.example.test/',
    httpStatus: 200,
    httpReason: 'OK',
    pageTitle: 'Coffee Shop',
    note: 'Verified directly',
    checkedAt: '2026-12-19T12:00:00.000Z',
    ...overrides,
  };
}

const sampleProviderBinding = {
  version: 2,
  mode: 'bright-data',
  keyword: 'coffee',
  country: 'US',
  zoom: 14,
  limitPerInput: 20,
};

function getDeadPid() {
  const child = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { encoding: 'utf8' });
  assert.equal(child.status, 0);
  assert.ok(Number.isSafeInteger(child.pid) && child.pid > 0);
  return child.pid;
}

test('openForEnrichment round-trips place_enrichment on fixture-bound checkpoint, reads traversal under lock, and releases owner cleanly', () => {
  const { dir, path } = temp();
  const identity = 'e'.repeat(64);
  try {
    const state = createTraversalWithCandidates([{ id: 'place-1', name: 'Coffee Shop' }]);
    DurableState.createBound(path, identity, state);
    const handle = DurableState.openForEnrichment(path);
    try {
      assert.equal(readOnlyCheckpointSnapshot(path).ownerPid, process.pid);
      assert.deepEqual(handle.readTraversal(), state);
      const first = makePlaceEnrichmentRecord();
      handle.upsertPlaceEnrichment(first);
      assert.deepEqual(handle.readPlaceEnrichment(), { 'place-1': first });

      const updated = makePlaceEnrichmentRecord({
        websiteStatus: 'broken_or_parked',
        verifiedWebsite: null,
        httpStatus: 404,
        httpReason: 'Not Found',
        pageTitle: null,
        note: '404 on retry',
        checkedAt: '2026-12-19T12:05:00.000Z',
      });
      handle.upsertPlaceEnrichment(updated);
      assert.deepEqual(handle.readPlaceEnrichment(), { 'place-1': updated });

      handle.releaseOwner();
      assert.equal(readOnlyCheckpointSnapshot(path).ownerPid, null);
    } finally {
      handle.close();
    }

    const reopened = DurableState.openForEnrichment(path);
    try {
      assert.equal(readOnlyCheckpointSnapshot(path).ownerPid, process.pid);
      assert.equal(reopened.readPlaceEnrichment()['place-1']?.websiteStatus, 'broken_or_parked');
    } finally {
      reopened.close();
    }
    assert.equal(readOnlyCheckpointSnapshot(path).ownerPid, null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('openForEnrichment round-trips place_enrichment on provider-bound checkpoint without requiring binding', () => {
  const { dir, path } = temp();
  try {
    const state = createTraversalWithCandidates([{ id: 'place-p1', name: 'Provider Place' }]);
    DurableState.createBound(path, sampleProviderBinding, state);
    const record = makePlaceEnrichmentRecord({
      providerPlaceId: 'place-p1',
      websiteStatus: 'social_or_directory',
      websiteEvidenceSource: 'maps_discovery',
      candidateUrl: 'https://instagram.com/providerplace',
      verifiedWebsite: null,
      httpStatus: null,
      httpReason: null,
      pageTitle: null,
      note: null,
    });
    const handle = DurableState.openForEnrichment(path);
    try {
      assert.deepEqual(handle.readTraversal(), state);
      handle.upsertPlaceEnrichment(record);
      assert.deepEqual(handle.readPlaceEnrichment(), { 'place-p1': record });
    } finally {
      handle.close();
    }
    assert.equal(readOnlyCheckpointSnapshot(path).ownerPid, null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('readOnlyCheckpointSnapshot and readOnlyBoundSnapshot atomically include placeEnrichment', () => {
  const { dir, path } = temp();
  const identity = 'f'.repeat(64);
  try {
    const state = createTraversalWithCandidates([
      { id: 'place-1', name: 'Place One' },
      { id: 'place-2', name: 'Place Two' },
    ]);
    DurableState.createBound(path, identity, state);
    const r1 = makePlaceEnrichmentRecord({ providerPlaceId: 'place-1' });
    const r2 = makePlaceEnrichmentRecord({
      providerPlaceId: 'place-2',
      websiteStatus: 'no_website_found',
      websiteEvidenceSource: 'host_web_search',
      candidateUrl: null,
      verifiedWebsite: null,
      httpStatus: null,
      httpReason: null,
      pageTitle: null,
      note: 'No web presence found',
    });
    const handle = DurableState.openForEnrichment(path);
    try {
      handle.upsertPlaceEnrichment(r1);
      handle.upsertPlaceEnrichment(r2);
    } finally {
      handle.close();
    }
    const ro = readOnlyCheckpointSnapshot(path);
    assert.deepEqual(ro.placeEnrichment, { 'place-1': r1, 'place-2': r2 });
    const bound = readOnlyBoundSnapshot(path);
    assert.deepEqual(bound.placeEnrichment, { 'place-1': r1, 'place-2': r2 });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('readPlaceEnrichment works on unbound DurableState.open, bound DurableState.openBound, and CancelOnlyAcquisition', () => {
  const { dir, path: boundPath } = temp();
  const unboundPath = join(dir, 'unbound.db');
  const identity = '1'.repeat(64);
  try {
    const unbound = DurableState.open(unboundPath);
    try {
      const raw = new DatabaseSync(unboundPath);
      try {
        const table = raw.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='place_enrichment'").get();
        assert.equal(table?.name, 'place_enrichment');
        const rec = makePlaceEnrichmentRecord({ providerPlaceId: 'unbound-place' });
        raw.prepare('INSERT INTO place_enrichment(provider_place_id, payload) VALUES(?, ?)').run(rec.providerPlaceId, JSON.stringify(rec));
      } finally {
        raw.close();
      }
      assert.equal(unbound.readPlaceEnrichment()['unbound-place']?.websiteStatus, 'own_website');
    } finally {
      unbound.close();
    }

    const state = createTraversalWithCandidates([{ id: 'place-1', name: 'Place One' }]);
    DurableState.createBound(boundPath, identity, state);
    const rec = makePlaceEnrichmentRecord();
    const enrich = DurableState.openForEnrichment(boundPath);
    try {
      enrich.upsertPlaceEnrichment(rec);
    } finally {
      enrich.close();
    }

    const bound = DurableState.openBound(boundPath, identity);
    try {
      assert.deepEqual(bound.readPlaceEnrichment(), { 'place-1': rec });
    } finally {
      bound.close();
    }

    const cancelHandle = DurableState.acquireCancelOnly(boundPath);
    try {
      assert.deepEqual(cancelHandle.readPlaceEnrichment(), { 'place-1': rec });
    } finally {
      cancelHandle.close();
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('bound-checkpoint schema checks fail closed when place_enrichment table is missing', () => {
  const { dir, path } = temp();
  const identity = '2'.repeat(64);
  try {
    const state = createTraversalWithCandidates([{ id: 'place-1', name: 'Place One' }]);
    DurableState.createBound(path, identity, state);
    const raw = new DatabaseSync(path);
    try {
      raw.exec('DROP TABLE IF EXISTS place_enrichment');
    } finally {
      raw.close();
    }
    assert.throws(() => readOnlyBoundSnapshot(path), /missing bound checkpoint schema/i);
    assert.throws(() => readOnlyCheckpointSnapshot(path), /missing bound checkpoint schema/i);
    assert.throws(() => DurableState.openBound(path, identity), /missing bound checkpoint schema/i);
    assert.throws(() => DurableState.acquireCancelOnly(path), /missing bound checkpoint schema/i);
    assert.throws(() => DurableState.openForEnrichment(path), /missing bound checkpoint schema/i);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('upsertPlaceEnrichment strictly rejects malformed PlaceEnrichmentRecord values', () => {
  const { dir, path } = temp();
  const identity = '3'.repeat(64);
  try {
    const state = createTraversalWithCandidates([{ id: 'place-1', name: 'Place One' }]);
    DurableState.createBound(path, identity, state);
    const handle = DurableState.openForEnrichment(path);
    try {
      const malformedCases = [
        ['null record', null],
        ['array record', []],
        ['missing field', (() => { const r = makePlaceEnrichmentRecord(); delete r.note; return r; })()],
        ['unknown extra key', { ...makePlaceEnrichmentRecord(), extra: 'nope' }],
        ['empty providerPlaceId', makePlaceEnrichmentRecord({ providerPlaceId: '' })],
        ['whitespace providerPlaceId', makePlaceEnrichmentRecord({ providerPlaceId: '   ' })],
        ['prototype-polluting providerPlaceId', makePlaceEnrichmentRecord({ providerPlaceId: '__proto__' })],
        ['invalid websiteStatus', makePlaceEnrichmentRecord({ websiteStatus: 'unknown_status' })],
        ['invalid websiteEvidenceSource', makePlaceEnrichmentRecord({ websiteEvidenceSource: 'google_scrape' })],
        ['empty checkedAt', makePlaceEnrichmentRecord({ checkedAt: '  ' })],
        ['non-string checkedAt', makePlaceEnrichmentRecord({ checkedAt: 12345 })],
        ['blank candidateUrl', makePlaceEnrichmentRecord({ candidateUrl: '   ' })],
        ['undefined candidateUrl', makePlaceEnrichmentRecord({ candidateUrl: undefined })],
        ['blank verifiedWebsite', makePlaceEnrichmentRecord({ verifiedWebsite: '' })],
        ['non-string httpReason', makePlaceEnrichmentRecord({ httpReason: 200 })],
        ['blank pageTitle', makePlaceEnrichmentRecord({ pageTitle: '\t' })],
        ['blank note', makePlaceEnrichmentRecord({ note: '' })],
        ['float httpStatus', makePlaceEnrichmentRecord({ httpStatus: 200.5 })],
        ['string httpStatus', makePlaceEnrichmentRecord({ httpStatus: '200' })],
        ['negative httpStatus', makePlaceEnrichmentRecord({ httpStatus: -1 })],
        ['out-of-range low httpStatus', makePlaceEnrichmentRecord({ httpStatus: 99 })],
        ['out-of-range high httpStatus', makePlaceEnrichmentRecord({ httpStatus: 600 })],
        ['NaN httpStatus', makePlaceEnrichmentRecord({ httpStatus: Number.NaN })],
        ['adversarial toJSON', { ...makePlaceEnrichmentRecord(), toJSON() { return { ...makePlaceEnrichmentRecord(), websiteStatus: 'bad' }; } }],
      ];
      for (const [label, bad] of malformedCases) {
        assert.throws(() => handle.upsertPlaceEnrichment(bad), /Corrupt place enrichment record/i, `upsertPlaceEnrichment should reject ${label}`);
      }
      assert.deepEqual(handle.readPlaceEnrichment(), {});
    } finally {
      handle.close();
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('read paths strictly reject malformed place_enrichment rows and key/payload drift', () => {
  const { dir, path } = temp();
  const identity = '4'.repeat(64);
  try {
    const state = createTraversalWithCandidates([{ id: 'place-1', name: 'Place One' }]);
    DurableState.createBound(path, identity, state);
    const badRows = [
      ['invalid JSON', 'place-1', '{not-json'],
      ['invalid websiteStatus', 'place-1', JSON.stringify(makePlaceEnrichmentRecord({ websiteStatus: 'invalid' }))],
      ['unknown extra key', 'place-1', JSON.stringify({ ...makePlaceEnrichmentRecord(), extra: true })],
      ['key/payload drift', 'place-other', JSON.stringify(makePlaceEnrichmentRecord({ providerPlaceId: 'place-1' }))],
    ];
    for (const [label, key, payload] of badRows) {
      const raw = new DatabaseSync(path);
      try {
        raw.exec('CREATE TABLE IF NOT EXISTS place_enrichment (provider_place_id TEXT PRIMARY KEY, payload TEXT NOT NULL); DELETE FROM place_enrichment');
        raw.prepare('INSERT INTO place_enrichment(provider_place_id, payload) VALUES(?, ?)').run(key, payload);
      } finally {
        raw.close();
      }
      assert.throws(() => readOnlyCheckpointSnapshot(path), /Corrupt place enrichment record/i, `readOnlyCheckpointSnapshot should reject ${label}`);
      assert.throws(() => readOnlyBoundSnapshot(path), /Corrupt place enrichment record/i, `readOnlyBoundSnapshot should reject ${label}`);
      const bound = DurableState.openBound(path, identity);
      try {
        assert.throws(() => bound.readPlaceEnrichment(), /Corrupt place enrichment record/i, `DurableState.readPlaceEnrichment should reject ${label}`);
      } finally {
        bound.close();
      }
      const cancel = DurableState.acquireCancelOnly(path);
      try {
        assert.throws(() => cancel.readPlaceEnrichment(), /Corrupt place enrichment record/i, `CancelOnlyAcquisition.readPlaceEnrichment should reject ${label}`);
      } finally {
        cancel.close();
      }
      const enrich = DurableState.openForEnrichment(path);
      try {
        assert.throws(() => enrich.readPlaceEnrichment(), /Corrupt place enrichment record/i, `EnrichmentAcquisition.readPlaceEnrichment should reject ${label}`);
      } finally {
        enrich.close();
      }
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('openForEnrichment fails closed on missing checkpoint path without creating a 0-byte file', () => {
  const { dir } = temp();
  const missingPath = join(dir, 'does-not-exist.db');
  try {
    assert.throws(() => DurableState.openForEnrichment(missingPath), /does not exist/i);
    assert.equal(existsSync(missingPath), false, 'openForEnrichment must not create a file on missing path');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('openForEnrichment fails closed when owner holds a live PID', () => {
  const { dir, path } = temp();
  const identity = '5'.repeat(64);
  try {
    const state = createTraversalWithCandidates([{ id: 'place-1', name: 'Place One' }]);
    DurableState.createBound(path, identity, state);
    const active = DurableState.openBound(path, identity);
    try {
      assert.throws(() => DurableState.openForEnrichment(path), /already owned/i);
      assert.equal(readOnlyCheckpointSnapshot(path).ownerPid, process.pid);
    } finally {
      active.close();
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('openForEnrichment fails closed when traversal.activeInterval is true', () => {
  const { dir, path } = temp();
  const identity = '6'.repeat(64);
  try {
    const state = { ...createTraversalWithCandidates([{ id: 'place-1', name: 'Place One' }]), activeInterval: true };
    DurableState.createBound(path, identity, state);
    assert.throws(() => DurableState.openForEnrichment(path), /active.*interval/i);
    const snap = readOnlyCheckpointSnapshot(path);
    assert.equal(snap.traversal.activeInterval, true);
    assert.equal(snap.ownerPid, null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('openForEnrichment fails closed on stale dead PID without cleanPauseEvidence and preserves crash evidence', () => {
  const { dir, path } = temp();
  const identity = '7'.repeat(64);
  try {
    const deadPid = getDeadPid();
    const state = createTraversalWithCandidates([{ id: 'place-1', name: 'Place One' }]);
    DurableState.createBound(path, identity, state);
    const raw = new DatabaseSync(path);
    try {
      raw.prepare('INSERT INTO owner(id, pid) VALUES(1, ?)').run(deadPid);
    } finally {
      raw.close();
    }
    const beforeTraversal = new DatabaseSync(path, { readOnly: true });
    const rawBefore = beforeTraversal.prepare('SELECT payload FROM traversal WHERE id=1').get().payload;
    beforeTraversal.close();

    assert.throws(() => DurableState.openForEnrichment(path), /crash|recovery|stale/i);

    const snap = readOnlyCheckpointSnapshot(path);
    assert.equal(snap.ownerPid, deadPid, 'stale dead PID must not be cleared');
    const afterTraversal = new DatabaseSync(path, { readOnly: true });
    const rawAfter = afterTraversal.prepare('SELECT payload FROM traversal WHERE id=1').get().payload;
    afterTraversal.close();
    assert.equal(rawAfter, rawBefore);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('openForEnrichment allows stale dead PID when cleanPauseEvidence is present without mutating traversal', () => {
  const { dir, path } = temp();
  const identity = '8'.repeat(64);
  try {
    const deadPid = getDeadPid();
    const state = {
      ...createTraversalWithCandidates([{ id: 'place-1', name: 'Place One' }]),
      paused: true,
      recoveryPending: false,
      cleanPauseEvidence: { evidence: 'operator paused cleanly' },
    };
    DurableState.createBound(path, identity, state);
    const raw = new DatabaseSync(path);
    try {
      raw.prepare('INSERT INTO owner(id, pid) VALUES(1, ?)').run(deadPid);
    } finally {
      raw.close();
    }
    const handle = DurableState.openForEnrichment(path);
    try {
      handle.upsertPlaceEnrichment(makePlaceEnrichmentRecord());
    } finally {
      handle.close();
    }
    const snap = readOnlyCheckpointSnapshot(path);
    assert.equal(snap.ownerPid, null);
    assert.deepEqual(snap.traversal, state);
    assert.equal(snap.placeEnrichment['place-1']?.websiteStatus, 'own_website');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('openForEnrichment writes do not mutate traversal JSON or invalidate providerResumeFingerprint', () => {
  const { dir, path } = temp();
  try {
    const state = createTraversalWithCandidates([{ id: 'place-1', name: 'Place One' }]);
    DurableState.createBound(path, sampleProviderBinding, state);
    const beforeSnap = readOnlyBoundSnapshot(path);
    const rawBefore = (() => {
      const db = new DatabaseSync(path, { readOnly: true });
      try { return String(db.prepare('SELECT payload FROM traversal WHERE id=1').get().payload); }
      finally { db.close(); }
    })();
    const requested = { cells: 6 };
    const limits = effectiveResumeLimits(beforeSnap.traversal, requested);
    const beforeFingerprint = providerResumeFingerprint(
      beforeSnap.binding,
      beforeSnap.traversal,
      beforeSnap.checkpointPayload,
      beforeSnap.ownerPid,
      limits,
    );

    const handle = DurableState.openForEnrichment(path);
    try {
      handle.upsertPlaceEnrichment(makePlaceEnrichmentRecord());
    } finally {
      handle.close();
    }

    const afterSnap = readOnlyBoundSnapshot(path);
    const rawAfter = (() => {
      const db = new DatabaseSync(path, { readOnly: true });
      try { return String(db.prepare('SELECT payload FROM traversal WHERE id=1').get().payload); }
      finally { db.close(); }
    })();
    assert.equal(rawAfter, rawBefore);
    assert.equal(afterSnap.checkpointPayload, beforeSnap.checkpointPayload);
    assert.equal(afterSnap.ownerPid, null);
    assert.equal(afterSnap.placeEnrichment['place-1']?.websiteStatus, 'own_website');
    const afterFingerprint = providerResumeFingerprint(
      afterSnap.binding,
      afterSnap.traversal,
      afterSnap.checkpointPayload,
      afterSnap.ownerPid,
      limits,
    );
    assert.equal(afterFingerprint, beforeFingerprint);

    const guarded = DurableState.openProviderGuarded(path, sampleProviderBinding, requested, beforeFingerprint);
    guarded.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('openForEnrichment errors preserve prefixes and include actionable export/resume/cancel hints without mutating checkpoint', () => {
  // 1. Unresolved crash recovery (stale dead PID without cleanPauseEvidence)
  {
    const { dir, path } = temp();
    try {
      const deadPid = getDeadPid();
      const state = createTraversalWithCandidates([{ id: 'place-1', name: 'Place One' }]);
      DurableState.createBound(path, '9'.repeat(64), state);
      const raw = new DatabaseSync(path);
      try { raw.prepare('INSERT INTO owner(id, pid) VALUES(1, ?)').run(deadPid); } finally { raw.close(); }
      const before = readOnlyCheckpointSnapshot(path);

      assert.throws(
        () => DurableState.openForEnrichment(path),
        err => {
          assert.ok(err instanceof Error);
          assert.ok(err.message.startsWith('Checkpoint has unresolved crash recovery; cannot open for enrichment'));
          assert.match(err.message, /export\/export_results/);
          assert.match(err.message, /resume.*known-snapshot|known-snapshot.*resume/);
          assert.match(err.message, /cancel\/cancel_crawl/);
          return true;
        },
      );
      assert.deepEqual(readOnlyCheckpointSnapshot(path), before);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }

  // 2. Active discovery interval
  {
    const { dir, path } = temp();
    try {
      const state = { ...createTraversalWithCandidates([{ id: 'place-1', name: 'Place One' }]), activeInterval: true };
      DurableState.createBound(path, 'a'.repeat(64), state);
      const before = readOnlyCheckpointSnapshot(path);

      assert.throws(
        () => DurableState.openForEnrichment(path),
        err => {
          assert.ok(err instanceof Error);
          assert.ok(err.message.startsWith('Checkpoint has an active discovery interval; cannot open for enrichment'));
          assert.match(err.message, /export\/export_results/);
          assert.match(err.message, /resume.*known-snapshot|known-snapshot.*resume/);
          assert.match(err.message, /cancel\/cancel_crawl/);
          return true;
        },
      );
      assert.deepEqual(readOnlyCheckpointSnapshot(path), before);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});

test('zero-migration SQLite round-trip persists polygon area in traversal.payload, deep-clones status, and fails closed on corrupt polygon', () => {
  const { dir, path } = temp();
  const identity = 'b'.repeat(64);
  const polygon = {
    type: 'Polygon',
    coordinates: [[
      [-0.01, -0.01],
      [0.01, -0.01],
      [0.01, 0.01],
      [-0.01, 0.01],
      [-0.01, -0.01],
    ]],
  };
  const polygonGeometry = validateGeometry({
    seed: { latitude: 0, longitude: 0 },
    spacing: 250,
    area: { type: 'polygon', polygon },
  });
  const limits = { cells: 4, submissions: 2, activeTime: 1000 };
  try {
    DurableState.createBound(path, identity, createTraversal(polygonGeometry, limits));

    // Verify polygon is stored inside traversal.payload with zero new DDL tables.
    const raw = new DatabaseSync(path);
    try {
      const tables = raw.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map(r => r.name);
      assert.deepEqual(tables, ['checkpoint', 'operator_binding', 'owner', 'place_enrichment', 'traversal', 'website_harvest', 'website_pages']);
      const row = raw.prepare('SELECT payload FROM traversal WHERE id=1').get();
      const persisted = JSON.parse(row.payload);
      assert.deepEqual(persisted.geometry.area, { type: 'polygon', polygon });
    } finally { raw.close(); }

    // Reopen via DurableState and readOnlyCheckpointSnapshot.
    const reopened = DurableState.openBound(path, identity);
    try {
      const state = reopened.readTraversal();
      assert.deepEqual(state.geometry, polygonGeometry);

      // projectOperatorStatus returns deep-cloned polygon and cellCenterEligibility: true.
      const projected = projectOperatorStatus(state);
      assert.deepEqual(projected.geometry, polygonGeometry);
      assert.equal(projected.coverage.cellCenterEligibility, true);
      projected.geometry.area.polygon.coordinates[0][0][0] = 99;
      assert.equal(state.geometry.area.polygon.coordinates[0][0][0], -0.01);

      state.geometry.area.polygon.coordinates[0][0][0] = -0.009;
      const projectedAgain = projectOperatorStatus(state);
      assert.equal(projectedAgain.geometry.area.polygon.coordinates[0][0][0], -0.009);
      state.geometry.area.polygon.coordinates[0][0][0] = -0.01;
      assert.equal(projectedAgain.geometry.area.polygon.coordinates[0][0][0], -0.009);

      reopened.releaseOwner();
    } finally { reopened.close(); }

    const ro = readOnlyCheckpointSnapshot(path);
    assert.deepEqual(ro.traversal.geometry, polygonGeometry);

    // Corrupt polygon (open ring) fails closed on load via validateGeometry.
    const corruptDb = new DatabaseSync(path);
    try {
      const row = corruptDb.prepare('SELECT payload FROM traversal WHERE id=1').get();
      const parsed = JSON.parse(row.payload);
      parsed.geometry.area.polygon.coordinates[0][4] = [0.005, 0.005];
      corruptDb.prepare('UPDATE traversal SET payload=? WHERE id=1').run(JSON.stringify(parsed));
    } finally { corruptDb.close(); }
    assert.throws(() => DurableState.openBound(path, identity), /Corrupt traversal checkpoint/);
    assert.throws(() => readOnlyCheckpointSnapshot(path), /Corrupt traversal checkpoint/);

    // Corrupt polygon (seed outside polygon) also fails closed on load.
    const outsideDb = new DatabaseSync(path);
    try {
      const row = outsideDb.prepare('SELECT payload FROM traversal WHERE id=1').get();
      const parsed = JSON.parse(row.payload);
      parsed.geometry.area.polygon = {
        type: 'Polygon',
        coordinates: [[[1, 1], [2, 1], [2, 2], [1, 2], [1, 1]]],
      };
      outsideDb.prepare('UPDATE traversal SET payload=? WHERE id=1').run(JSON.stringify(parsed));
    } finally { outsideDb.close(); }
    assert.throws(() => DurableState.openBound(path, identity), /Corrupt traversal checkpoint/);

    // Existing radius and bbox checkpoints continue to load untouched.
    for (const [suffix, area] of [
      ['radius', { type: 'radius', radius: 500 }],
      ['bbox', { type: 'bbox', south: -0.01, north: 0.01, west: -0.01, east: 0.01 }],
    ]) {
      const legacyPath = join(dir, `legacy-${suffix}.db`);
      const legacyGeom = validateGeometry({ seed: { latitude: 0, longitude: 0 }, spacing: 250, area });
      DurableState.createBound(legacyPath, identity, createTraversal(legacyGeom, limits));
      const legacyRo = readOnlyCheckpointSnapshot(legacyPath);
      assert.deepEqual(legacyRo.traversal.geometry, legacyGeom);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
