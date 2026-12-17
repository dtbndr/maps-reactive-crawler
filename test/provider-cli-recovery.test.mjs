import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { DurableState } from '../dist/durable-state.js';
import { createTraversal } from '../dist/traversal.js';

const DATASET = 'gd_m8ebnr0q2qlklc02fz';
const DEAD_PID = 2147483647;
const geometry = { seed: { latitude: 51, longitude: -1 }, spacing: 500, area: { type: 'radius', radius: 1000 } };
const binding = { version: 2, mode: 'bright-data', keyword: 'coffee', country: 'GB', zoom: 14, limitPerInput: 20 };

const preloads = (...names) => names.map(name => `--import ./test/helpers/${name}.mjs`).join(' ');
const requestsOf = calls => (existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : []);

function logicalState(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return Object.fromEntries(
      db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
        .all()
        .map(({ name }) => [
          name,
          db
            .prepare(`SELECT * FROM "${name}"`)
            .all()
            .map(row => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, k === 'payload' ? JSON.parse(v) : v]))),
        ]),
    );
  } finally {
    db.close();
  }
}

function createCrashedCheckpoint(dir, attempt, { limits = { cells: 3, submissions: 2, activeTime: 10000 } } = {}) {
  const checkpoint = join(dir, 'checkpoint.db');
  const base = createTraversal(geometry, limits);
  const state = {
    ...base,
    queue: [],
    admitted: ['0,0'],
    submissions: 1,
    activeInterval: true,
    cells: { '0,0': { outcome: 'running' } },
    attempts: [attempt],
  };
  DurableState.createBound(checkpoint, binding, state);
  const db = new DatabaseSync(checkpoint);
  try {
    db.prepare('INSERT INTO owner VALUES(1, ?)').run(DEAD_PID);
  } finally {
    db.close();
  }
  return checkpoint;
}

const resumeBaseArgs = checkpoint => [
  'dist/cli.js',
  'resume',
  '--provider', 'bright-data',
  '--checkpoint', checkpoint,
  '--account', 'synthetic',
  '--dataset', DATASET,
];

test('CLI status reports potentially_interrupted/recovery_pending and resume --preview reports known-snapshot without credentials, network, or mutations', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cli-recovery-preview-known-'));
  try {
    const checkpoint = createCrashedCheckpoint(dir, {
      id: 'work:0,0:attempt:0',
      workId: 'work:0,0',
      cellKey: '0,0',
      status: 'observing',
      knownId: 'snap-0-0',
    });
    const calls = join(dir, 'calls');
    const reads = join(dir, 'reads');
    const env = {
      ...process.env,
      SYNTHETIC_CALLS: calls,
      SYNTHETIC_CREDENTIAL_READS: reads,
      SYNTHETIC_SCENARIO: 'known-snapshot-multicell',
      NODE_OPTIONS: preloads('provider-fetch-preload', 'credential-read-preload'),
    };
    delete env.BRIGHT_DATA_API_KEY;

    const statusOut = spawnSync(process.execPath, ['dist/cli.js', 'status', '--checkpoint', checkpoint], { encoding: 'utf8', env });
    assert.equal(statusOut.status, 0, statusOut.stderr + statusOut.stdout);
    const parsedStatus = JSON.parse(statusOut.stdout);
    assert.equal(parsedStatus.state, 'potentially_interrupted');
    assert.ok(parsedStatus.conditions.includes('recovery_pending'));

    const before = logicalState(checkpoint);
    const previewOut = spawnSync(process.execPath, [...resumeBaseArgs(checkpoint), '--preview', '--wait'], { encoding: 'utf8', env });
    assert.equal(previewOut.status, 0, previewOut.stderr + previewOut.stdout);
    const parsedPreview = JSON.parse(previewOut.stdout);
    assert.equal(parsedPreview.kind, 'preview');
    assert.equal(parsedPreview.resume.recovery, 'known-snapshot');
    assert.deepEqual(logicalState(checkpoint), before);
    assert.equal(existsSync(reads), false);
    assert.equal(existsSync(calls), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI resume --confirm --wait recovers known-snapshot crash without resending cell 0,0, continues to queued neighbor, and leaves status idle', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cli-recovery-confirm-known-'));
  try {
    const checkpoint = createCrashedCheckpoint(dir, {
      id: 'work:0,0:attempt:0',
      workId: 'work:0,0',
      cellKey: '0,0',
      status: 'observing',
      knownId: 'snap-0-0',
    });
    const calls = join(dir, 'calls');
    const env = {
      ...process.env,
      BRIGHT_DATA_API_KEY: 'synthetic-key',
      SYNTHETIC_CALLS: calls,
      SYNTHETIC_SCENARIO: 'known-snapshot-multicell',
      NODE_OPTIONS: preloads('provider-fetch-preload'),
    };

    const resumed = spawnSync(process.execPath, [...resumeBaseArgs(checkpoint), '--confirm', '--wait'], {
      encoding: 'utf8',
      timeout: 15000,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    assert.equal(resumed.status, 0, resumed.stderr + resumed.stdout);
    const result = JSON.parse(resumed.stdout.trim());
    assert.equal(result.command, 'resume');
    assert.equal(result.reason, 'submission-limit');
    assert.equal(result.status.state, 'idle');
    assert.equal(result.status.conditions.includes('recovery_pending'), false);

    const requests = requestsOf(calls);
    assert.deepEqual(
      requests.map(r => [r.method, new URL(r.url).pathname]),
      [
        ['GET', '/datasets/v3/progress/snap-0-0'],
        ['GET', '/datasets/v3/snapshot/snap-0-0'],
        ['POST', '/datasets/v3/scrape'],
        ['GET', '/datasets/v3/progress/snap-neighbor-1'],
        ['GET', '/datasets/v3/snapshot/snap-neighbor-1'],
      ],
    );

    const finalState = logicalState(checkpoint).traversal[0].payload;
    assert.equal(finalState.recoveryPending, false);
    assert.equal(finalState.activeInterval, false);
    assert.equal(finalState.attempts.filter(a => a.cellKey === '0,0').length, 1);
    assert.equal(finalState.attempts[0].knownId, 'snap-0-0');
    assert.equal(finalState.attempts[0].status, 'observed');
    assert.equal(finalState.attempts.length, 2);
    assert.notEqual(finalState.attempts[1].cellKey, '0,0');
    assert.equal(finalState.attempts[1].status, 'observed');

    const statusOut = spawnSync(process.execPath, ['dist/cli.js', 'status', '--checkpoint', checkpoint], { encoding: 'utf8', env });
    assert.equal(statusOut.status, 0, statusOut.stderr + statusOut.stdout);
    const parsedStatus = JSON.parse(statusOut.stdout);
    assert.equal(parsedStatus.state, 'idle');
    assert.equal(parsedStatus.conditions.includes('recovery_pending'), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI pre-ID crash reports resume.recovery blocked on --preview without credentials, network, or mutations', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cli-recovery-preview-preid-'));
  try {
    const checkpoint = createCrashedCheckpoint(dir, {
      id: 'work:0,0:attempt:0',
      workId: 'work:0,0',
      cellKey: '0,0',
      status: 'dispatched',
    });
    const calls = join(dir, 'calls');
    const reads = join(dir, 'reads');
    const env = {
      ...process.env,
      SYNTHETIC_CALLS: calls,
      SYNTHETIC_CREDENTIAL_READS: reads,
      SYNTHETIC_SCENARIO: 'known-snapshot-multicell',
      NODE_OPTIONS: preloads('provider-fetch-preload', 'credential-read-preload'),
    };
    delete env.BRIGHT_DATA_API_KEY;

    const before = logicalState(checkpoint);
    const previewOut = spawnSync(process.execPath, [...resumeBaseArgs(checkpoint), '--preview', '--wait'], { encoding: 'utf8', env });
    assert.equal(previewOut.status, 0, previewOut.stderr + previewOut.stdout);
    const parsedPreview = JSON.parse(previewOut.stdout);
    assert.equal(parsedPreview.resume.recovery, 'blocked');
    assert.deepEqual(logicalState(checkpoint), before);
    assert.equal(existsSync(reads), false);
    assert.equal(existsSync(calls), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI pre-ID crash fails closed on resume --confirm --wait with reason unavailable, recoveryPending true, and zero network calls', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cli-recovery-confirm-preid-'));
  try {
    const checkpoint = createCrashedCheckpoint(dir, {
      id: 'work:0,0:attempt:0',
      workId: 'work:0,0',
      cellKey: '0,0',
      status: 'dispatched',
    });
    const calls = join(dir, 'calls');
    const env = {
      ...process.env,
      BRIGHT_DATA_API_KEY: 'synthetic-key',
      SYNTHETIC_CALLS: calls,
      SYNTHETIC_SCENARIO: 'known-snapshot-multicell',
      NODE_OPTIONS: preloads('provider-fetch-preload'),
    };

    const resumed = spawnSync(process.execPath, [...resumeBaseArgs(checkpoint), '--confirm', '--wait'], {
      encoding: 'utf8',
      timeout: 15000,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    assert.equal(resumed.status, 0, resumed.stderr + resumed.stdout);
    const result = JSON.parse(resumed.stdout.trim());
    assert.equal(result.command, 'resume');
    assert.equal(result.reason, 'unavailable');
    assert.equal(result.status.state, 'potentially_interrupted');
    assert.ok(result.status.conditions.includes('recovery_pending'));
    assert.equal(requestsOf(calls).length, 0);

    const finalState = logicalState(checkpoint).traversal[0].payload;
    assert.equal(finalState.recoveryPending, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI resume --confirm --wait --cells --submissions recovers known-snapshot crash, promotes cellsBlocked FIFO ahead of newly expanded neighbors, and completes with zero resend', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cli-recovery-promote-'));
  try {
    const checkpoint = join(dir, 'checkpoint.db');
    const base = createTraversal(geometry, { cells: 2, submissions: 2, activeTime: 10000 });
    const state = {
      ...base,
      queue: [],
      admitted: ['0,0', '0,1'],
      blocked: ['0,-1', '1,0', '-1,0'],
      cellsBlocked: ['0,-1', '1,0', '-1,0'],
      submissions: 2,
      activeInterval: true,
      cells: { '0,0': { outcome: 'nonempty' }, '0,1': { outcome: 'running' } },
      attempts: [
        { id: 'work:0,0:attempt:1', workId: 'work:0,0', cellKey: '0,0', status: 'observed', knownId: 'snap-seed' },
        { id: 'work:0,1:attempt:1', workId: 'work:0,1', cellKey: '0,1', status: 'observing', knownId: 'snap-0-0' },
      ],
    };
    DurableState.createBound(checkpoint, binding, state);
    const db = new DatabaseSync(checkpoint);
    try {
      db.prepare('INSERT INTO owner VALUES(1, ?)').run(DEAD_PID);
    } finally {
      db.close();
    }

    const calls = join(dir, 'calls');
    const env = {
      ...process.env,
      BRIGHT_DATA_API_KEY: 'synthetic-key',
      SYNTHETIC_CALLS: calls,
      SYNTHETIC_SCENARIO: 'known-snapshot-multicell',
      NODE_OPTIONS: preloads('provider-fetch-preload'),
    };

    const resumed = spawnSync(
      process.execPath,
      [...resumeBaseArgs(checkpoint), '--confirm', '--wait', '--cells', '3', '--submissions', '3'],
      { encoding: 'utf8', timeout: 15000, env, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    assert.equal(resumed.status, 0, resumed.stderr + resumed.stdout);
    const result = JSON.parse(resumed.stdout.trim());
    assert.equal(result.command, 'resume');
    assert.equal(result.reason, 'submission-limit');
    assert.equal(result.status.state, 'idle');
    assert.equal(result.status.counters.admitted, 3);
    assert.equal(result.status.counters.submissions, 3);

    const finalState = logicalState(checkpoint).traversal[0].payload;
    assert.deepEqual(finalState.admitted, ['0,0', '0,1', '0,-1']);
    assert.equal(finalState.attempts.filter(a => a.cellKey === '0,1').length, 1);
    assert.equal(finalState.attempts.filter(a => a.cellKey === '0,-1').length, 1);
    assert.deepEqual(
      requestsOf(calls).map(r => [r.method, new URL(r.url).pathname]),
      [
        ['GET', '/datasets/v3/progress/snap-0-0'],
        ['GET', '/datasets/v3/snapshot/snap-0-0'],
        ['POST', '/datasets/v3/scrape'],
        ['GET', '/datasets/v3/progress/snap-neighbor-1'],
        ['GET', '/datasets/v3/snapshot/snap-neighbor-1'],
      ],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI resume --confirm --cells alone at submission cap promotes cellsBlocked into queue and stops with submission-limit without network calls', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cli-promote-subcap-'));
  try {
    const checkpoint = join(dir, 'checkpoint.db');
    const base = createTraversal(geometry, { cells: 1, submissions: 1, activeTime: 10000 });
    const state = {
      ...base,
      queue: [],
      admitted: ['0,0'],
      blocked: ['0,1', '0,-1', '1,0', '-1,0'],
      cellsBlocked: ['0,1', '0,-1', '1,0', '-1,0'],
      submissions: 1,
      cells: { '0,0': { outcome: 'nonempty' } },
      attempts: [{ id: 'work:0,0:attempt:1', workId: 'work:0,0', cellKey: '0,0', status: 'observed', knownId: 'snap-seed' }],
    };
    DurableState.createBound(checkpoint, binding, state);

    const calls = join(dir, 'calls');
    const env = {
      ...process.env,
      BRIGHT_DATA_API_KEY: 'synthetic-key',
      SYNTHETIC_CALLS: calls,
      SYNTHETIC_SCENARIO: 'known-snapshot-multicell',
      NODE_OPTIONS: preloads('provider-fetch-preload'),
    };

    const resumed = spawnSync(
      process.execPath,
      [...resumeBaseArgs(checkpoint), '--confirm', '--cells', '2'],
      { encoding: 'utf8', timeout: 15000, env, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    assert.equal(resumed.status, 0, resumed.stderr + resumed.stdout);
    const result = JSON.parse(resumed.stdout.trim());
    assert.equal(result.command, 'resume');
    assert.equal(result.reason, 'submission-limit');
    assert.equal(result.status.counters.admitted, 2);
    assert.equal(result.status.counters.submissions, 1);
    assert.deepEqual(result.status.frontier.queued, ['0,1']);
    assert.equal(requestsOf(calls).length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
