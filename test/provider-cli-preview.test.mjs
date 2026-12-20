import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { DurableState } from '../dist/durable-state.js';
import { mapDiscoveryRequest } from '../dist/bright-data-mapping.js';
import { createTraversal, admitNextCell, reserveSubmission, markUncertain } from '../dist/traversal.js';

const DATASET = 'gd_m8ebnr0q2qlklc02fz';
const NETWORK_AND_READ_GUARDS = '--import ./test/helpers/provider-fetch-preload.mjs --import ./test/helpers/credential-read-preload.mjs';

// Runs a child with network and credential-read recording. A synthetic key is present by default so any read is observable.
function guardedSpawn(dir, command, args, options = {}, { key = 'synthetic-key' } = {}) {
 const reads = join(dir, 'credential-reads'), calls = join(dir, 'network-calls');
 rmSync(reads, {force:true}); rmSync(calls, {force:true});
 const env = {...process.env, SYNTHETIC_CREDENTIAL_READS:reads, SYNTHETIC_CALLS:calls, NODE_OPTIONS:NETWORK_AND_READ_GUARDS};
 delete env.BRIGHT_DATA_API_KEY; if (key) env.BRIGHT_DATA_API_KEY = key;
 const result = spawnSync(command, args, {encoding:'utf8', timeout:15000, ...options, env});
 return Object.assign(result, {credentialRead:existsSync(reads), networkCalled:existsSync(calls)});
}
const cli = (dir, args, options, guard) => guardedSpawn(dir, process.execPath, args, options, guard);
const pty = (dir, answer, args, guard) => guardedSpawn(dir, '/usr/bin/python3', ['test/helpers/provider-cli-pty.py', answer, process.execPath, ...args], {}, guard);

const startArgs = checkpoint => ['dist/cli.js','start','--provider','bright-data','--checkpoint',checkpoint,'--account','synthetic','--dataset',DATASET,'--zoom','15','--limit-per-input','20','--keyword','pizza','--country','GB','--lat','1','--lon','2','--spacing-m','500','--radius-m','1000','--cells','4','--submissions','3','--active-ms','1000'];
const withFlag = (args, index, ...flags) => [...args.slice(0, index), ...flags, ...args.slice(index)];
const replaceValue = (args, flag, value) => { const copy = [...args]; copy[copy.indexOf(flag) + 1] = value; return copy; };
const untouched = (result, checkpoint) => { assert.equal(result.credentialRead, false, 'credential must not be read'); assert.equal(result.networkCalled, false, 'network must not be called'); assert.equal(existsSync(checkpoint), false, 'checkpoint must not exist'); };

const geometry = { seed:{latitude:51,longitude:-1}, spacing:1000, area:{type:'radius',radius:2000} };
const resumeBinding = {version:2,mode:'bright-data',keyword:'cafe',country:'GB',zoom:15,limitPerInput:20};
// Two submissions used: one uncertain known-ID attempt (in flight) and one already observed (completed).
function createResumeCheckpoint(checkpoint) {
 let state = createTraversal(geometry, { cells:5, submissions:5, activeTime:10000 });
 state = reserveSubmission(admitNextCell(state), '0,0');
 state = {...state, attempts:state.attempts.map(a => ({...a,status:'dispatched'}))};
 state = markUncertain(state, '0,0', 'isolated', 'synthetic-job-id');
 state = {...state, submissions:2, admitted:[...state.admitted,'1,0'], cells:{...state.cells,'1,0':{outcome:'nonempty'}}, attempts:[...state.attempts, {id:'work:1,0:attempt:0',workId:'work:1,0',cellKey:'1,0',status:'observed',knownId:'completed-job-id'}]};
 DurableState.createBound(checkpoint, resumeBinding, state);
}
const tables = checkpoint => { const db = new DatabaseSync(checkpoint, {readOnly:true}); try { return ['checkpoint','operator_binding','traversal','owner'].map(t => db.prepare(`SELECT * FROM ${t}`).all()); } finally { db.close(); } };

test('--preview shows the computed estimate for start with no credential read, network call or checkpoint', () => {
 const dir = mkdtempSync(join(tmpdir(), 'cli-preview-'));
 try {
  const checkpoint = join(dir, 'checkpoint');
  const result = cli(dir, withFlag(startArgs(checkpoint), 2, '--preview'));
  assert.equal(result.status, 0, result.stderr); assert.equal(result.stderr, '');
  untouched(result, checkpoint);
  const shown = JSON.parse(result.stdout);
  assert.equal(shown.kind, 'preview'); assert.equal(shown.authorization, 'not-authorized');
  const mapped = mapDiscoveryRequest({country:'GB',keyword:'pizza',lat:1,lon:2,zoom:15,limit:20});
  assert.equal(shown.invocation.operation, 'start'); assert.equal(shown.invocation.dataset, mapped.query.dataset_id);
  assert.equal(shown.invocation.zoom, mapped.body.input[0].zoom_level); assert.equal(shown.invocation.limitPerInput, mapped.body.limit_per_input);
  assert.deepEqual(shown.invocation.limits, {cells:4,submissions:3,activeTime:1000});
  assert.equal(shown.estimate.currency, 'USD'); assert.equal(shown.estimate.ratePerThousandRecords, 1.5);
  assert.equal(shown.estimate.remainingNewSubmissions, 3); assert.equal(shown.estimate.maxNewRecords, 60); assert.equal(shown.estimate.estimatedMaxAmount, 0.09);
  assert.equal(shown.estimate.inFlightObservations, 0);
  assert.match(shown.notice, /Direct API/); assert.ok(!('resume' in shown));
  assert.doesNotMatch(result.stdout, /synthetic-key/);
 } finally { rmSync(dir, {recursive:true, force:true}); }
});

test('--preview on resume shows effective limits, in-flight count and gap warning without changing the checkpoint', () => {
 const dir = mkdtempSync(join(tmpdir(), 'cli-resume-preview-'));
 try {
  const checkpoint = join(dir, 'checkpoint.db'); createResumeCheckpoint(checkpoint);
  const before = tables(checkpoint);
  const result = cli(dir, ['dist/cli.js','resume','--provider','bright-data','--checkpoint',checkpoint,'--account','synthetic','--dataset',DATASET,'--submissions','9','--preview']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.credentialRead, false); assert.equal(result.networkCalled, false);
  assert.deepEqual(tables(checkpoint), before);
  const shown = JSON.parse(result.stdout);
  assert.equal(shown.kind, 'preview'); assert.equal(shown.invocation.operation, 'resume');
  assert.deepEqual(shown.invocation.limits, {cells:5,submissions:9,activeTime:10000});
  assert.equal(shown.estimate.remainingNewSubmissions, 7); assert.equal(shown.estimate.maxNewRecords, 140); assert.equal(shown.estimate.estimatedMaxAmount, 0.21);
  assert.equal(shown.estimate.inFlightObservations, 1);
  assert.equal(shown.resume.submissionsUsed, 2); assert.equal(shown.resume.inFlightObservations, 1);
  assert.equal(shown.resume.knownIds.length, 2); assert.match(shown.resume.fingerprint, /^[a-f0-9]{64}$/);
  assert.match(shown.gapWarning, /Gaps are keyed by cell and cause, not attempt/);
 } finally { rmSync(dir, {recursive:true, force:true}); }
});

test('--preview with --confirm is rejected before any read, network call or checkpoint', () => {
 const dir = mkdtempSync(join(tmpdir(), 'cli-exclusive-'));
 try {
  const checkpoint = join(dir, 'checkpoint');
  for (const flags of [['--preview','--confirm'],['--confirm','--preview']]) {
   const result = cli(dir, withFlag(startArgs(checkpoint), 2, ...flags));
   assert.equal(result.status, 1); assert.equal(result.stdout, '');
   assert.match(result.stderr, /--preview.*--confirm|--confirm.*--preview/);
   untouched(result, checkpoint);
  }
 } finally { rmSync(dir, {recursive:true, force:true}); }
});

test('--evidence is removed and points to --preview and --confirm', () => {
 const dir = mkdtempSync(join(tmpdir(), 'cli-evidence-'));
 try {
  const checkpoint = join(dir, 'checkpoint'); const evidence = join(dir, 'evidence.json'); writeFileSync(evidence, '{}');
  for (const flags of [['--evidence', evidence], ['--evidence']]) {
   const args = flags.length === 2 ? withFlag(startArgs(checkpoint), 2, ...flags, '--preview') : [...startArgs(checkpoint), '--preview', ...flags];
   const result = cli(dir, args);
   assert.equal(result.status, 1); assert.equal(result.stdout, '');
   assert.match(result.stderr, /--evidence/); assert.match(result.stderr, /--preview/); assert.match(result.stderr, /--confirm/);
   untouched(result, checkpoint);
  }
 } finally { rmSync(dir, {recursive:true, force:true}); }
});

test('boolean provider flags never consume the next token and are rejected when duplicated or followed by a positional', () => {
 const dir = mkdtempSync(join(tmpdir(), 'cli-boolean-'));
 try {
  const checkpoint = join(dir, 'checkpoint'); const args = startArgs(checkpoint);
  for (const placed of [withFlag(args, 2, '--preview'), withFlag(args, args.indexOf('--account'), '--preview'), withFlag(args, args.length - 2, '--preview'), [...args, '--preview']]) {
   const result = cli(dir, placed);
   assert.equal(result.status, 0, result.stderr + placed.join(' ')); assert.equal(JSON.parse(result.stdout).kind, 'preview');
  }
  for (const rejected of [[...args, '--preview', '--preview'], [...args, '--preview', 'stray'], withFlag(args, 2, '--preview', 'yes')]) {
   const result = cli(dir, rejected); assert.equal(result.status, 1, rejected.join(' ')); assert.equal(result.stdout, '');
   untouched(result, checkpoint);
  }
  assert.equal(cli(dir, [...args, '--confirm', '--confirm']).status, 1);
  assert.equal(cli(dir, [...args, '--fixture', 'unused', '--preview']).status, 1);
 } finally { rmSync(dir, {recursive:true, force:true}); }
});

test('--wait is a boolean flag and rejects a stray value', () => {
 const dir = mkdtempSync(join(tmpdir(), 'cli-wait-'));
 try {
  const checkpoint = join(dir, 'checkpoint');
  for (const args of [[...startArgs(checkpoint), '--preview', '--wait', '5'], withFlag(startArgs(checkpoint), 2, '--preview', '--wait', '5')]) {
   const result = cli(dir, args);
   assert.equal(result.status, 1); assert.equal(result.stdout, ''); assert.match(result.stderr, /--wait/);
   untouched(result, checkpoint);
  }
 } finally { rmSync(dir, {recursive:true, force:true}); }
});

test('--preview and --confirm are rejected on status, export, cancel and fixture start and resume', () => {
 const dir = mkdtempSync(join(tmpdir(), 'cli-nonprovider-'));
 try {
  const checkpoint = join(dir, 'checkpoint');
  const fixtureStart = ['start','--fixture','unused','--checkpoint',checkpoint,'--lat','1','--lon','2','--spacing-m','500','--radius-m','1000','--cells','4','--submissions','3','--active-ms','1000'];
  const commands = [['status','--checkpoint',checkpoint], ['export','--checkpoint',checkpoint], ['cancel','--checkpoint',checkpoint], fixtureStart, ['resume','--fixture','unused','--checkpoint',checkpoint]];
  for (const command of commands) for (const flag of ['--preview','--confirm']) {
   const result = cli(dir, ['dist/cli.js', ...command, flag]);
   assert.equal(result.status, 1, `${command[0]} ${flag}`); assert.equal(result.stdout, '');
   assert.match(result.stderr, new RegExp(`Unknown option: ${flag}`));
   untouched(result, checkpoint);
  }
 } finally { rmSync(dir, {recursive:true, force:true}); }
});

test('default non-TTY run fails closed with guidance naming --preview and --confirm', () => {
 const dir = mkdtempSync(join(tmpdir(), 'cli-default-'));
 try {
  const checkpoint = join(dir, 'checkpoint');
  const result = cli(dir, startArgs(checkpoint), {input:'yes\n'});
  assert.equal(result.status, 1); assert.equal(result.stdout, '');
  assert.match(result.stderr, /declined or unavailable/); assert.match(result.stderr, /--preview/); assert.match(result.stderr, /--confirm/); assert.match(result.stderr, /confirmation.*terminal/i);
  untouched(result, checkpoint);
 } finally { rmSync(dir, {recursive:true, force:true}); }
});

test('blank account, keyword or country fails validation before any prompt, credential read or network call', () => {
 const dir = mkdtempSync(join(tmpdir(), 'cli-blank-'));
 try {
  const checkpoint = join(dir, 'checkpoint');
  for (const flag of ['--account','--keyword','--country']) for (const mode of ['--confirm','--preview']) {
   const result = cli(dir, [...replaceValue(startArgs(checkpoint), flag, '   '), mode]);
   assert.equal(result.status, 1, `${flag} ${mode}`); assert.equal(result.stdout, '');
   assert.match(result.stderr, /Invalid effective invocation/);
   assert.doesNotMatch(result.stderr, /invalid operator binding/i);
   untouched(result, checkpoint);
  }
  const prompted = pty(dir, 'expect-blocked', replaceValue(startArgs(checkpoint), '--account', '   '));
  assert.equal(prompted.status, 0, prompted.stderr + prompted.stdout); assert.doesNotMatch(prompted.stdout, /READY: Type yes/); untouched(prompted, checkpoint);
 } finally { rmSync(dir, {recursive:true, force:true}); }
});

test('out-of-range zoom or limit-per-input on start fails with Invalid effective invocation before any prompt, credential read or network call', () => {
 const dir = mkdtempSync(join(tmpdir(), 'cli-range-'));
 try {
  const checkpoint = join(dir, 'checkpoint');
  for (const [flag, badValue] of [['--zoom', '22'], ['--limit-per-input', '201']]) for (const mode of ['--confirm', '--preview']) {
   const result = cli(dir, [...replaceValue(startArgs(checkpoint), flag, badValue), mode]);
   assert.equal(result.status, 1, `${flag}=${badValue} ${mode}`); assert.equal(result.stdout, '');
   assert.match(result.stderr, /Invalid effective invocation/);
   assert.doesNotMatch(result.stderr, /invalid operator binding/i);
   untouched(result, checkpoint);
  }
 } finally { rmSync(dir, {recursive:true, force:true}); }
});

test('child PTY start shows the estimate before confirmation and only a fresh yes reads the credential', () => {
 const dir = mkdtempSync(join(tmpdir(), 'cli-pty-start-'));
 try {
  const checkpoint = join(dir, 'checkpoint'); const args = startArgs(checkpoint);
  const mismatch = pty(dir, 'expect-blocked', replaceValue(args, '--dataset', 'other'));
  assert.equal(mismatch.status, 0, mismatch.stderr + mismatch.stdout); assert.match(mismatch.stdout, /unsupported maps dataset/i); assert.doesNotMatch(mismatch.stdout, /READY: Type yes/); untouched(mismatch, checkpoint);
  const mapped = mapDiscoveryRequest({country:'GB',keyword:'pizza',lat:1,lon:2,zoom:15,limit:20});
  for (const answer of ['yes', 'no']) {
   const result = pty(dir, answer, args, {key:null});
   assert.equal(result.status, 0, result.stderr + result.stdout);
   assert.ok(result.stdout.indexOf('"estimatedMaxAmount": 0.09') >= 0 && result.stdout.indexOf('"estimatedMaxAmount": 0.09') < result.stdout.indexOf('READY: Type yes'));
   assert.match(result.stdout, /"submissions": 3/); assert.match(result.stdout, /Direct API/);
   assert.match(result.stdout, new RegExp(`"dataset": "${mapped.query.dataset_id}"`)); assert.match(result.stdout, new RegExp(`"zoom": ${mapped.body.input[0].zoom_level}`)); assert.match(result.stdout, new RegExp(`"limitPerInput": ${mapped.body.limit_per_input}`));
   assert.match(result.stdout, answer === 'yes' ? /Missing BRIGHT_DATA_API_KEY/i : /declined or unavailable/i);
   assert.equal(result.credentialRead, answer === 'yes'); assert.equal(result.networkCalled, false); assert.equal(existsSync(checkpoint), false);
  }
 } finally { rmSync(dir, {recursive:true, force:true}); }
});

test('child PTY resume previews effective checkpoint and never changes logical state or ownership', () => {
 const dir = mkdtempSync(join(tmpdir(), 'cli-resume-'));
 try {
  const checkpoint = join(dir, 'checkpoint.db'); createResumeCheckpoint(checkpoint);
  const before = tables(checkpoint);
  const args = ['dist/cli.js','resume','--provider','bright-data','--checkpoint',checkpoint,'--account','synthetic','--dataset',DATASET,'--submissions','9'];
  for (const answer of ['yes','no','buffered-yes-then-no']) {
   const result = pty(dir, answer, args, {key:null});
   assert.equal(result.status, 0, result.stderr + result.stdout);
   assert.match(result.stdout, /"submissions": 9/); assert.match(result.stdout, /"cells": 5/); assert.match(result.stdout, /"activeTime": 10000/);
   assert.match(result.stdout, /synthetic-job-id/); assert.match(result.stdout, /"inFlightObservations": 1/); assert.match(result.stdout, /"estimatedMaxAmount": 0.21/);
   assert.match(result.stdout, /Gaps are keyed by cell and cause, not attempt/);
   for (const shown of ['Gaps are keyed by cell', 'synthetic-job-id', '"estimatedMaxAmount"']) assert.ok(result.stdout.indexOf(shown) < result.stdout.indexOf('READY: Type yes'), shown);
   assert.match(result.stdout, answer === 'yes' ? /Missing BRIGHT_DATA_API_KEY/i : /declined or unavailable/i);
   assert.equal(result.networkCalled, false); assert.deepEqual(tables(checkpoint), before);
  }
  const nonTty = cli(dir, args, {input:'yes\n'});
  assert.equal(nonTty.status, 1); assert.match(nonTty.stderr, /confirmation.*terminal/i); assert.match(nonTty.stderr, /--preview/); assert.match(nonTty.stderr, /--confirm/);
  assert.equal(nonTty.credentialRead, false); assert.equal(nonTty.networkCalled, false); assert.deepEqual(tables(checkpoint), before);
 } finally { rmSync(dir, {recursive:true, force:true}); }
});

test('--poll-interval-ms is rejected on status, export, cancel and fixture start and resume', () => {
 const dir = mkdtempSync(join(tmpdir(), 'cli-poll-nonprovider-'));
 try {
  const checkpoint = join(dir, 'checkpoint');
  const fixtureStart = ['start','--fixture','unused','--checkpoint',checkpoint,'--lat','1','--lon','2','--spacing-m','500','--radius-m','1000','--cells','4','--submissions','3','--active-ms','1000'];
  const commands = [['status','--checkpoint',checkpoint], ['export','--checkpoint',checkpoint], ['cancel','--checkpoint',checkpoint], fixtureStart, ['resume','--fixture','unused','--checkpoint',checkpoint]];
  for (const command of commands) {
   const result = cli(dir, ['dist/cli.js', ...command, '--poll-interval-ms', '250']);
   assert.equal(result.status, 1, `${command[0]} --poll-interval-ms`); assert.equal(result.stdout, '');
   assert.match(result.stderr, /Unknown option: --poll-interval-ms/);
   untouched(result, checkpoint);
  }
 } finally { rmSync(dir, {recursive:true, force:true}); }
});

test('--preview --wait --poll-interval-ms 250 on resume echoes pollIntervalMs without mutating checkpoint', () => {
 const dir = mkdtempSync(join(tmpdir(), 'cli-resume-preview-poll-'));
 try {
  const checkpoint = join(dir, 'checkpoint.db'); createResumeCheckpoint(checkpoint);
  const before = tables(checkpoint);
  const result = cli(dir, ['dist/cli.js','resume','--provider','bright-data','--checkpoint',checkpoint,'--account','synthetic','--dataset',DATASET,'--preview','--wait','--poll-interval-ms','250']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.credentialRead, false); assert.equal(result.networkCalled, false);
  assert.deepEqual(tables(checkpoint), before);
  const shown = JSON.parse(result.stdout);
  assert.equal(shown.kind, 'preview');
  assert.equal(shown.wait, true);
  assert.equal(shown.pollIntervalMs, 250);
  assert.equal(Object.hasOwn(shown, 'maxWaitMs'), false);
 } finally { rmSync(dir, {recursive:true, force:true}); }
});

test('--max-wait-ms is rejected on status, export, cancel and fixture start and resume', () => {
 const dir = mkdtempSync(join(tmpdir(), 'cli-maxwait-nonprovider-'));
 try {
  const checkpoint = join(dir, 'checkpoint');
  const fixtureStart = ['start','--fixture','unused','--checkpoint',checkpoint,'--lat','1','--lon','2','--spacing-m','500','--radius-m','1000','--cells','4','--submissions','3','--active-ms','1000'];
  const commands = [['status','--checkpoint',checkpoint], ['export','--checkpoint',checkpoint], ['cancel','--checkpoint',checkpoint], fixtureStart, ['resume','--fixture','unused','--checkpoint',checkpoint]];
  for (const command of commands) {
   const result = cli(dir, ['dist/cli.js', ...command, '--max-wait-ms', '250']);
   assert.equal(result.status, 1, `${command[0]} --max-wait-ms`); assert.equal(result.stdout, '');
   assert.match(result.stderr, /Unknown option: --max-wait-ms/);
   untouched(result, checkpoint);
  }
 } finally { rmSync(dir, {recursive:true, force:true}); }
});

test('--preview --wait --max-wait-ms 250 on resume echoes maxWaitMs without mutating checkpoint', () => {
 const dir = mkdtempSync(join(tmpdir(), 'cli-resume-preview-maxwait-'));
 try {
  const checkpoint = join(dir, 'checkpoint.db'); createResumeCheckpoint(checkpoint);
  const before = tables(checkpoint);
  const result = cli(dir, ['dist/cli.js','resume','--provider','bright-data','--checkpoint',checkpoint,'--account','synthetic','--dataset',DATASET,'--preview','--wait','--max-wait-ms','250']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.credentialRead, false); assert.equal(result.networkCalled, false);
  assert.deepEqual(tables(checkpoint), before);
  const shown = JSON.parse(result.stdout);
  assert.equal(shown.kind, 'preview');
  assert.equal(shown.wait, true);
  assert.equal(shown.maxWaitMs, 250);
  assert.equal(shown.invocation.limits.activeTime, 10000);
 } finally { rmSync(dir, {recursive:true, force:true}); }
});

test('--preview on blocked resume surfaces recoveryBlock without leaking knownIds or API key', () => {
 const dir = mkdtempSync(join(tmpdir(), 'cli-resume-preview-blocked-'));
 try {
  const checkpoint = join(dir, 'checkpoint.db');
  let state = createTraversal(geometry, { cells: 5, submissions: 5, activeTime: 10000 });
  state = reserveSubmission(admitNextCell(state), '0,0');
  state = {
   ...state,
   recoveryPending: true,
   submissions: 2,
   admitted: ['0,0', '0,1'],
   cells: { '0,0': { outcome: 'nonempty' }, '0,1': { outcome: 'running' } },
   attempts: [
    { id: 'work:0,0:attempt:1', workId: 'work:0,0', cellKey: '0,0', status: 'observed', knownId: 'hist-secret-snap-00' },
    { id: 'work:0,1:attempt:1', workId: 'work:0,1', cellKey: '0,1', status: 'dispatched' },
   ],
  };
  DurableState.createBound(checkpoint, resumeBinding, state);
  const before = tables(checkpoint);
  const result = cli(dir, ['dist/cli.js','resume','--provider','bright-data','--checkpoint',checkpoint,'--account','synthetic','--dataset',DATASET,'--preview']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.credentialRead, false); assert.equal(result.networkCalled, false);
  assert.deepEqual(tables(checkpoint), before);
  const shown = JSON.parse(result.stdout);
  assert.equal(shown.resume.recovery, 'blocked');
  assert.deepEqual(shown.resume.knownIds, [{ attemptId: 'work:0,0:attempt:1', id: 'hist-secret-snap-00' }]);
  assert.equal(shown.resume.recoveryBlock?.reason, 'pre-id-attempt');
  assert.deepEqual(shown.resume.recoveryBlock?.blockingAttempts, [
   { attemptId: 'work:0,1:attempt:1', cellKey: '0,1', status: 'dispatched', hasKnownId: false },
  ]);
  assert.match(shown.resume.recoveryBlock.summary, /work:0,1:attempt:1/);
  assert.doesNotMatch(shown.resume.recoveryBlock.summary, /hist-secret-snap-00/);
  assert.doesNotMatch(result.stdout, /synthetic-key/);
 } finally { rmSync(dir, {recursive:true, force:true}); }
});
