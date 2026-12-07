import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { providerNextStep } from '../dist/cli.js';

const DATASET = 'gd_m8ebnr0q2qlklc02fz';

function assertSeedBeforeConfirmation(output) {
 const marker = 'READY: Type yes and press Enter: ';
 const prompt = output.indexOf(marker);
 assert.ok(prompt >= 0, 'confirmation input marker missing');
 assert.equal(output.split(marker).length - 1, 1, 'expected exactly one confirmation input marker');
 for (const field of ['"country": "GB"', '"latitude": 1', '"longitude": 2']) {
  const position = output.indexOf(field);
  assert.ok(position >= 0 && position < prompt, `${field} missing or after confirmation input`);
 }
}

test('preview ordering assertion detects absent, late, and duplicate fields and markers', () => {
 const fields = ['"country": "GB"', '"latitude": 1', '"longitude": 2'];
 const marker = 'READY: Type yes and press Enter: ';
 const good = `${fields.join(' ')} ${marker}`;
 assertSeedBeforeConfirmation(good);
 for (const field of fields) {
  assert.throws(() => assertSeedBeforeConfirmation(good.replace(field, '')));
  assert.throws(() => assertSeedBeforeConfirmation(`${good.replace(field, '')} ${field}`));
 }
 assert.throws(() => assertSeedBeforeConfirmation(fields.join(' ')));
 assert.throws(() => assertSeedBeforeConfirmation(good + marker));
});

function logicalState(path) {
 const db = new DatabaseSync(path, {readOnly:true});
 try {
  return Object.fromEntries(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(({name}) => [name, db.prepare(`SELECT * FROM "${name}"`).all().map(row => Object.fromEntries(Object.entries(row).map(([key,value]) => [key, key === 'payload' ? JSON.parse(value) : value])))]));
 } finally { db.close(); }
}

const startArgs = (checkpoint, { cells = 4, submissions = 3, activeMs = 10000 } = {}) => ['dist/cli.js','start','--provider','bright-data','--checkpoint',checkpoint,'--account','synthetic','--dataset',DATASET,'--zoom','15','--limit-per-input','20','--keyword','pizza','--country','GB','--lat','1','--lon','2','--spacing-m','500','--radius-m','1000','--cells',String(cells),'--submissions',String(submissions),'--active-ms',String(activeMs)];
const preloads = (...names) => names.map(name => `--import ./test/helpers/${name}.mjs`).join(' ');
const requestsOf = calls => readFileSync(calls,'utf8').trim().split('\n').map(JSON.parse);

test('actual CLI affirmative start executes only downstream synthetic fetch', () => {
 const dir = mkdtempSync(join(tmpdir(), 'provider-cli-'));
 try {
  const checkpoint=join(dir,'checkpoint'), calls=join(dir,'calls');
  const args=startArgs(checkpoint);
  const env={...process.env,BRIGHT_DATA_API_KEY:'synthetic-key',SYNTHETIC_CALLS:calls,NODE_OPTIONS:preloads('provider-fetch-preload')};
  const pty=spawnSync('/usr/bin/python3',['test/helpers/provider-cli-pty.py','yes-success',process.execPath,...args],{encoding:'utf8',timeout:15000,env});
  assert.equal(pty.status,0,pty.stderr+pty.stdout);
  assert.match(pty.stdout, /Confirm the displayed seed and provider action/);
  assert.ok(existsSync(checkpoint));
  const requests=requestsOf(calls);
  assert.equal(requests.length,1); assert.match(requests[0].url,/dataset_id=gd_m8ebnr0q2qlklc02fz/);
  assert.equal(requests[0].body.input[0].zoom_level,15); assert.equal(requests[0].body.limit_per_input,20);
  const resume=['dist/cli.js','resume','--provider','bright-data','--checkpoint',checkpoint,'--account','synthetic','--dataset',DATASET,'--submissions','4'];
  const beforeStale=logicalState(checkpoint);
  const stale=spawnSync('/usr/bin/python3',['test/helpers/provider-cli-pty.py','stale-yes',process.execPath,...resume],{encoding:'utf8',timeout:15000,env:{...env,SYNTHETIC_CHECKPOINT:checkpoint}});
  assert.equal(stale.status,0,stale.stderr+stale.stdout); assert.match(stale.stdout,/Provider execution failed; inspect checkpoint locally with status or export\. No automatic resend is safe\./);
  assert.equal(requestsOf(calls).length,1);
  assert.deepEqual(logicalState(checkpoint),beforeStale);
  const resumed=spawnSync('/usr/bin/python3',['test/helpers/provider-cli-pty.py','yes-success',process.execPath,...resume],{encoding:'utf8',timeout:15000,env});
  assert.equal(resumed.status,0,resumed.stderr+resumed.stdout); assert.match(resumed.stdout,/"operation": "resume"/);
  assert.equal(requestsOf(calls).length,1);
 } finally {rmSync(dir,{recursive:true,force:true});}
});

test('--confirm runs start and resume without a TTY and issues the same synthetic requests as the terminal path', () => {
 const dir = mkdtempSync(join(tmpdir(), 'provider-cli-confirm-'));
 try {
  const ttyCheckpoint=join(dir,'tty-checkpoint'), ttyCalls=join(dir,'tty-calls');
  const checkpoint=join(dir,'checkpoint'), calls=join(dir,'calls'), reads=join(dir,'reads');
  const base={...process.env,BRIGHT_DATA_API_KEY:'synthetic-key'};
  const tty=spawnSync('/usr/bin/python3',['test/helpers/provider-cli-pty.py','yes-success',process.execPath,...startArgs(ttyCheckpoint)],{encoding:'utf8',timeout:15000,env:{...base,SYNTHETIC_CALLS:ttyCalls,NODE_OPTIONS:preloads('provider-fetch-preload')}});
  assert.equal(tty.status,0,tty.stderr+tty.stdout);
  const env={...base,SYNTHETIC_CALLS:calls,SYNTHETIC_CREDENTIAL_READS:reads,NODE_OPTIONS:preloads('provider-fetch-preload','credential-read-preload')};
  const started=spawnSync(process.execPath,[...startArgs(checkpoint),'--confirm'],{encoding:'utf8',timeout:15000,env,stdio:['ignore','pipe','pipe']});
  assert.equal(started.status,0,started.stderr+started.stdout);
  const result=JSON.parse(started.stdout.trim().split('\n').pop()); assert.equal(result.version,1); assert.equal(result.command,'start');
  assert.equal(result.nextStep, providerNextStep(result.reason));
  assert.ok(typeof result.nextStep === 'string' && result.nextStep.length > 0);
  assert.ok(!result.nextStep.includes(checkpoint));
  assert.doesNotMatch(started.stdout+started.stderr,/synthetic-key/);
  assert.ok(existsSync(checkpoint)); assert.equal(readFileSync(reads,'utf8'),'read\n');
  assert.equal(requestsOf(calls).length,1); assert.deepEqual(requestsOf(calls),requestsOf(ttyCalls));
  const resume=['dist/cli.js','resume','--provider','bright-data','--checkpoint',checkpoint,'--account','synthetic','--dataset',DATASET,'--submissions','4','--confirm'];
  const resumed=spawnSync(process.execPath,resume,{encoding:'utf8',timeout:15000,env,stdio:['ignore','pipe','pipe']});
  assert.equal(resumed.status,0,resumed.stderr+resumed.stdout);
  const resumedResult=JSON.parse(resumed.stdout.trim().split('\n').pop());
  assert.equal(resumedResult.command,'resume');
  assert.equal(resumedResult.nextStep, providerNextStep(resumedResult.reason));
  assert.ok(typeof resumedResult.nextStep === 'string' && resumedResult.nextStep.length > 0);
  assert.ok(!resumedResult.nextStep.includes(checkpoint));
  assert.equal(requestsOf(calls).length,1); assert.equal(readFileSync(reads,'utf8'),'read\nread\n');
 } finally {rmSync(dir,{recursive:true,force:true});}
});

test('--confirm without BRIGHT_DATA_API_KEY fails after validation without checkpoint or network', () => {
 const dir = mkdtempSync(join(tmpdir(), 'provider-cli-nokey-'));
 try {
  const checkpoint=join(dir,'checkpoint'), calls=join(dir,'calls'), reads=join(dir,'reads');
  const env={...process.env,SYNTHETIC_CALLS:calls,SYNTHETIC_CREDENTIAL_READS:reads,NODE_OPTIONS:preloads('provider-fetch-preload','credential-read-preload')}; delete env.BRIGHT_DATA_API_KEY;
  const result=spawnSync(process.execPath,[...startArgs(checkpoint),'--confirm'],{encoding:'utf8',timeout:15000,env,stdio:['ignore','pipe','pipe']});
  assert.equal(result.status,1); assert.match(result.stderr,/Missing BRIGHT_DATA_API_KEY/);
  assert.ok(existsSync(reads),'credential is read only after validation succeeds');
  assert.equal(existsSync(checkpoint),false); assert.equal(existsSync(calls),false);
  const invalid=spawnSync(process.execPath,[...startArgs(checkpoint),'--zoom','nope','--confirm'],{encoding:'utf8',timeout:15000,env:{...env,SYNTHETIC_CREDENTIAL_READS:join(dir,'reads-invalid')},stdio:['ignore','pipe','pipe']});
  assert.equal(invalid.status,1); assert.doesNotMatch(invalid.stderr,/Missing BRIGHT_DATA_API_KEY/); assert.equal(existsSync(join(dir,'reads-invalid')),false);
 } finally {rmSync(dir,{recursive:true,force:true});}
});

test('--confirm on resume still rejects state changed after the read-only preview', () => {
 const dir = mkdtempSync(join(tmpdir(), 'provider-cli-confirm-stale-'));
 try {
  const checkpoint=join(dir,'checkpoint'), calls=join(dir,'calls');
  const env={...process.env,BRIGHT_DATA_API_KEY:'synthetic-key',SYNTHETIC_CALLS:calls,NODE_OPTIONS:preloads('provider-fetch-preload')};
  const started=spawnSync(process.execPath,[...startArgs(checkpoint),'--confirm'],{encoding:'utf8',timeout:15000,env,stdio:['ignore','pipe','pipe']});
  assert.equal(started.status,0,started.stderr+started.stdout);
  const before=logicalState(checkpoint), count=requestsOf(calls).length;
  const resume=['dist/cli.js','resume','--provider','bright-data','--checkpoint',checkpoint,'--account','synthetic','--dataset',DATASET,'--submissions','4','--confirm'];
  const stale=spawnSync(process.execPath,resume,{encoding:'utf8',timeout:15000,env:{...env,SYNTHETIC_STALE_CHECKPOINT:checkpoint,NODE_OPTIONS:preloads('provider-fetch-preload','stale-on-credential-read-preload')},stdio:['ignore','pipe','pipe']});
  assert.equal(stale.status,1,stale.stderr+stale.stdout); assert.match(stale.stderr,/Provider execution failed; inspect checkpoint locally with status or export\. No automatic resend is safe\./);
  assert.equal(requestsOf(calls).length,count); assert.deepEqual(logicalState(checkpoint),before);
 } finally {rmSync(dir,{recursive:true,force:true});}
});

test('actual CLI resumes a bounded known-ID stop without resubmitting', () => {
 const dir=mkdtempSync(join(tmpdir(),'provider-cli-recovery-'));
 try {
  const checkpoint=join(dir,'checkpoint'), calls=join(dir,'calls');
  const env={...process.env,BRIGHT_DATA_API_KEY:'synthetic-key',SYNTHETIC_CALLS:calls,SYNTHETIC_SCENARIO:'known-id',NODE_OPTIONS:preloads('provider-fetch-preload')};
  const run=(args,phase)=>spawnSync('/usr/bin/python3',['test/helpers/provider-cli-pty.py','yes-success',process.execPath,'dist/cli.js',...args],{encoding:'utf8',timeout:15000,env:{...env,SYNTHETIC_PHASE:phase}});
  const common=['--provider','bright-data','--checkpoint',checkpoint,'--account','synthetic','--dataset',DATASET];
  const started=run(['start',...common,'--zoom','15','--limit-per-input','20','--keyword','pizza','--country','GB','--lat','1','--lon','2','--spacing-m','500','--radius-m','1000','--cells','1','--submissions','1','--active-ms','2000'],'start');
  assert.equal(started.status,0,started.stderr+started.stdout);
  const stopped=logicalState(checkpoint).traversal[0].payload;
  assert.equal(stopped.attempts[0].knownId,'synthetic-id'); assert.equal(stopped.attempts[0].observationDisposition,'stopped');
  assert.ok(stopped.gaps.some(g=>g.status==='unresolved' && g.cause==='uncertain' && g.scope==='isolated'));
  const pending=run(['resume',...common,'--active-ms','10000'],'pending');
  assert.equal(pending.status,0,pending.stderr+pending.stdout); assert.match(pending.stdout,/"reason":"observation-pending"/);
  assert.match(pending.stdout,/"inFlightObservations": 1/);
  const intermediate=logicalState(checkpoint).traversal[0].payload;
  assert.equal(intermediate.attempts[0].knownId,'synthetic-id'); assert.equal(intermediate.attempts[0].status,'observing'); assert.equal(intermediate.activeInterval,false);
  assert.equal(intermediate.gaps.filter(g=>g.status==='unresolved').length,0); assert.equal(intermediate.candidates.length,0); assert.equal(intermediate.attempts.length,1);
  const resumed=run(['resume',...common],'resume');
  assert.equal(resumed.status,0,resumed.stderr+resumed.stdout); assert.match(resumed.stdout,/synthetic-id/); assert.match(resumed.stdout,/"operation": "resume"/);
  const final=logicalState(checkpoint).traversal[0].payload;
  assert.equal(final.attempts.length,1); assert.equal(final.attempts[0].knownId,'synthetic-id'); assert.equal(final.attempts[0].status,'observed');
  assert.ok(final.candidates.some(c=>c.id==='synthetic-place' && c.sourceCell==='0,0' && c.attemptId===final.attempts[0].id));
  assert.ok(final.detailWork.some(w=>final.candidates.some(c=>w.observationIds.includes(c.observationId))));
  assert.ok(!final.gaps.some(g=>g.status==='unresolved'));
  assert.deepEqual(requestsOf(calls).map(r=>[r.method,new URL(r.url).pathname]),[['POST','/datasets/v3/scrape'],['GET','/datasets/v3/progress/synthetic-id'],['GET','/datasets/v3/progress/synthetic-id'],['GET','/datasets/v3/progress/synthetic-id'],['GET','/datasets/v3/snapshot/synthetic-id']]);
 } finally {rmSync(dir,{recursive:true,force:true});}
});

test('provider confirmation gates credential reads, checkpoint and dispatch', () => {
 const dir=mkdtempSync(join(tmpdir(),'provider-cli-gates-'));
 try {
  const checkpoint=join(dir,'checkpoint'), calls=join(dir,'calls'), reads=join(dir,'reads');
  const args=startArgs(checkpoint);
  const env={...process.env,BRIGHT_DATA_API_KEY:'synthetic-key',SYNTHETIC_CALLS:calls,SYNTHETIC_CREDENTIAL_READS:reads,NODE_OPTIONS:preloads('provider-fetch-preload','credential-read-preload')};
  const blocked=spawnSync(process.execPath,args.map(a=>a===DATASET?'other':a),{encoding:'utf8',timeout:15000,env,input:'yes\n'});
  assert.equal(blocked.status,1); assert.match(blocked.stderr,/unsupported maps dataset/i);
  assert.equal(existsSync(reads),false); assert.equal(existsSync(checkpoint),false); assert.equal(existsSync(calls),false);
  const declined=spawnSync('/usr/bin/python3',['test/helpers/provider-cli-pty.py','no',process.execPath,...args],{encoding:'utf8',timeout:15000,env});
  assert.equal(declined.status,0,declined.stderr+declined.stdout);
  assertSeedBeforeConfirmation(declined.stdout);
  assert.match(declined.stdout,/declined or unavailable/);
  assert.equal(existsSync(reads),false); assert.equal(existsSync(checkpoint),false); assert.equal(existsSync(calls),false);
  const unavailable=spawnSync(process.execPath,args,{encoding:'utf8',timeout:15000,env,input:'yes\n'});
  assert.equal(unavailable.status,1); assert.match(unavailable.stderr,/declined or unavailable/);
  assert.equal(existsSync(reads),false); assert.equal(existsSync(checkpoint),false); assert.equal(existsSync(calls),false);
  const accepted=spawnSync('/usr/bin/python3',['test/helpers/provider-cli-pty.py','yes-success',process.execPath,...args],{encoding:'utf8',timeout:15000,env});
  assert.equal(accepted.status,0,accepted.stderr+accepted.stdout);
  assert.equal(readFileSync(reads,'utf8'),'read\n'); assert.ok(existsSync(checkpoint)); assert.ok(existsSync(calls));
  const resumeArgs=['dist/cli.js','resume','--provider','bright-data','--checkpoint',checkpoint,'--account','synthetic','--dataset',DATASET,'--submissions','4'];
  const before=logicalState(checkpoint), beforeCalls=readFileSync(calls,'utf8'), beforeReads=readFileSync(reads,'utf8');
  for (const mode of ['no','unavailable']) {
   const result=mode==='no' ? spawnSync('/usr/bin/python3',['test/helpers/provider-cli-pty.py','no',process.execPath,...resumeArgs],{encoding:'utf8',timeout:15000,env}) : spawnSync(process.execPath,resumeArgs,{encoding:'utf8',timeout:15000,env,input:'yes\n'});
   assert.match(result.stdout+result.stderr,/declined or unavailable/);
   assert.deepEqual(logicalState(checkpoint),before); assert.equal(readFileSync(calls,'utf8'),beforeCalls); assert.equal(readFileSync(reads,'utf8'),beforeReads);
  }
 } finally {rmSync(dir,{recursive:true,force:true});}
});

test('guarded CLI exposes numeric submission retry delay without observing or resubmitting', () => {
 const dir=mkdtempSync(join(tmpdir(),'provider-cli-numeric-retry-'));
 try {
  const checkpoint=join(dir,'checkpoint'), calls=join(dir,'calls');
  const env={...process.env,BRIGHT_DATA_API_KEY:'synthetic-key',SYNTHETIC_CALLS:calls,SYNTHETIC_SCENARIO:'numeric-retry',NODE_OPTIONS:preloads('provider-fetch-preload')};
  const run=args=>spawnSync('/usr/bin/python3',['test/helpers/provider-cli-pty.py','yes-success',process.execPath,'dist/cli.js',...args],{encoding:'utf8',timeout:15000,env});
  const common=['--provider','bright-data','--checkpoint',checkpoint,'--account','synthetic','--dataset',DATASET];
  const started=run(['start',...common,'--zoom','15','--limit-per-input','20','--keyword','pizza','--country','GB','--lat','1','--lon','2','--spacing-m','500','--radius-m','1000','--cells','1','--submissions','1','--active-ms','10000']);
  assert.equal(started.status,0,started.stderr+started.stdout); assert.match(started.stdout,/"reason":"retry-after-pending"/); assert.doesNotMatch(started.stdout,/"reason":"observation-pending"/);
  const stored=logicalState(checkpoint).traversal[0].payload; assert.equal(stored.attempts.length,1); assert.equal(stored.attempts[0].knownId,'synthetic-id');
  const resumed=run(['resume',...common]); assert.equal(resumed.status,0,resumed.stderr+resumed.stdout); assert.match(resumed.stdout,/"reason":"retry-after-pending"/);
  assert.deepEqual(requestsOf(calls).map(r=>[r.method,new URL(r.url).pathname]),[['POST','/datasets/v3/scrape']]);
 } finally {rmSync(dir,{recursive:true,force:true});}
});

test('guarded CLI persists unsupported submission retry instruction without exposing it or resending', () => {
 const dir=mkdtempSync(join(tmpdir(),'provider-cli-unsupported-'));
 try {
  const checkpoint=join(dir,'checkpoint'), calls=join(dir,'calls'), reads=join(dir,'reads');
  const env={...process.env,BRIGHT_DATA_API_KEY:'synthetic-key',SYNTHETIC_CALLS:calls,SYNTHETIC_CREDENTIAL_READS:reads,SYNTHETIC_SCENARIO:'unsupported-retry',NODE_OPTIONS:preloads('provider-fetch-preload','credential-read-preload')};
  const run=args=>spawnSync('/usr/bin/python3',['test/helpers/provider-cli-pty.py','yes-success',process.execPath,'dist/cli.js',...args],{encoding:'utf8',timeout:15000,env});
  const common=['--provider','bright-data','--checkpoint',checkpoint,'--account','synthetic','--dataset',DATASET];
  const started=run(['start',...common,'--zoom','15','--limit-per-input','20','--keyword','pizza','--country','GB','--lat','1','--lon','2','--spacing-m','500','--radius-m','1000','--cells','1','--submissions','1','--active-ms','10000']);
  assert.equal(started.status,0,started.stderr+started.stdout); assert.match(started.stdout,/invalid-retry-after/); assert.doesNotMatch(started.stdout,/Wed, 21 Oct/);
  const stored=logicalState(checkpoint).traversal[0].payload; assert.equal(stored.attempts[0].knownId,'synthetic-id'); assert.ok(!JSON.stringify(stored).includes('Wed, 21 Oct'));
  const status=spawnSync(process.execPath,['dist/cli.js','status','--checkpoint',checkpoint],{encoding:'utf8',env});
  assert.equal(status.status,0,status.stderr); assert.match(status.stdout,/invalid-retry-after/); assert.doesNotMatch(status.stdout,/Wed, 21 Oct/);
  const resumed=run(['resume',...common]); assert.equal(resumed.status,0,resumed.stderr+resumed.stdout); assert.match(resumed.stdout,/invalid-retry-after/); assert.doesNotMatch(resumed.stdout,/Wed, 21 Oct/);
  assert.equal(requestsOf(calls).length,1); assert.equal(readFileSync(reads,'utf8'),'read\nread\n');
 } finally {rmSync(dir,{recursive:true,force:true});}
});

test('providerNextStep recommends bare export without legacy --format v2', () => {
 for (const reason of ['exhausted', 'submission-limit', 'gap', 'unsupported-recovery', 'unsupported-submission-state', 'unknown-future-reason']) {
  const step = providerNextStep(reason);
  assert.match(step, /\bexport\b/, `expected export guidance for ${reason}`);
  assert.doesNotMatch(step, /--format\s+v2/, `legacy --format v2 should not appear for ${reason}`);
 }
});
