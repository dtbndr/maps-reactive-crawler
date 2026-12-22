import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  admitNextCell,
  applyDiscoveryResult,
  createTraversal,
  observeKnownId,
  reserveSubmission,
  validateGeometry,
} from '../dist/index.js';
import { DurableState } from '../dist/durable-state.js';

const SKILL_PATH = resolve('SKILL.md');
const CLI_PATH = resolve('dist/cli.js');

const DEDUPED_CSV_HEADER = [
  'grouping',
  'verifiedIdentity',
  'providerPlaceId',
  'name',
  'latitude',
  'longitude',
  'classification',
  'address',
  'url',
  'category',
  'rating',
  'reviewsCount',
  'phoneNumber',
  'website',
  'permanentlyClosed',
  'temporarilyClosed',
  'isClaimed',
  'allCategories',
  'cid',
  'reservationLink',
  'description',
  'servicesProvided',
  'websiteStatus',
  'websiteEvidenceSource',
  'verifiedWebsite',
  'httpStatus',
  'httpReason',
  'websiteCheckedAt',
  'harvestStatus',
  'harvestedPagesCount',
  'harvestedEmails',
  'harvestedPhones',
  'harvestedSocials',
  'harvestedTechSignals',
  'harvestedAt',
  'observationCount',
  'sourceCells',
  'observationIds',
].join(',');

function readSkillSafe() {
  return existsSync(SKILL_PATH) ? readFileSync(SKILL_PATH, 'utf8') : '';
}

function parseFrontmatter(text) {
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) return null;
  const rawBlock = match[0].slice(0, match[0].length - match[2].length);
  const fields = {};
  for (const line of match[1].split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const sep = line.indexOf(':');
    if (sep === -1) return null;
    const key = line.slice(0, sep).trim();
    const rawValue = line.slice(sep + 1).trim();
    const unquoted =
      (rawValue.startsWith('"') && rawValue.endsWith('"')) ||
      (rawValue.startsWith("'") && rawValue.endsWith("'"))
        ? rawValue.slice(1, -1)
        : rawValue;
    fields[key] = unquoted;
  }
  return { rawBlock, fields, body: match[2] };
}

function countWords(text) {
  const trimmed = text.trim();
  return trimmed ? trimmed.split(/\s+/).length : 0;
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

test('repo-root SKILL.md exists and is non-empty', () => {
  assert.equal(existsSync(SKILL_PATH), true, 'expected repo-root SKILL.md to exist');
  assert.ok(readSkillSafe().trim().length > 0, 'expected SKILL.md to be non-empty');
});

test('SKILL.md has valid YAML frontmatter within discovery budgets', () => {
  const parsed = parseFrontmatter(readSkillSafe());
  assert.ok(parsed, 'expected valid YAML frontmatter delimited by ---');
  assert.ok(
    parsed.rawBlock.length <= 1024,
    `expected frontmatter <= 1024 chars, got ${parsed.rawBlock.length}`,
  );
  assert.equal(parsed.fields.name, 'maps-reactive-crawler');
  assert.match(parsed.fields.name, /^[a-z0-9-]+$/);

  const description = parsed.fields.description ?? '';
  assert.ok(
    description.startsWith('Use when'),
    `expected description to start with "Use when", got: ${description}`,
  );
  assert.ok(
    description.length < 500,
    `expected description < 500 chars, got ${description.length}`,
  );
  assert.doesNotMatch(
    description,
    /\b(I|me|my|we|our)\b/i,
    'expected third-person description without first-person pronouns',
  );
  assert.doesNotMatch(
    description,
    /--[a-z0-9-]+|->|→/,
    'expected triggering conditions only in description (no CLI flags or step arrows)',
  );
});

test('SKILL.md body and total word count stay under 500 words', () => {
  const raw = readSkillSafe();
  const parsed = parseFrontmatter(raw);
  assert.ok(parsed, 'expected valid frontmatter before measuring word count');
  const bodyWords = countWords(parsed.body);
  const totalWords = countWords(raw);
  assert.ok(bodyWords > 0 && bodyWords < 500, `expected 0 < body words < 500, got ${bodyWords}`);
  assert.ok(totalWords > 0 && totalWords < 500, `expected 0 < total words < 500, got ${totalWords}`);
});

test('SKILL.md contains zero secrets, credentials, emails, or home paths', () => {
  const raw = readSkillSafe();
  assert.ok(raw.length > 0, 'expected non-empty SKILL.md for secret scan');
  for (const [label, pattern] of [
    ['bearer token', /Bearer\s+[A-Za-z0-9._-]{12,}/i],
    ['assigned API key', /BRIGHT_DATA_API_KEY\s*=\s*['"]?[A-Za-z0-9._-]{8,}/],
    ['private key block', /BEGIN [A-Z ]*PRIVATE KEY/],
    ['email address', /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/],
    ['absolute home path', /\/(?:Users|home)\/[^\s/]+/],
  ]) {
    assert.doesNotMatch(raw, pattern, `SKILL.md must not contain ${label}`);
  }
});

test('SKILL.md uses positive-only valid CLI invocations and omits forbidden strings', () => {
  const raw = readSkillSafe();
  assert.ok(
    raw.includes('npx -y maps-reactive-crawler'),
    'expected npx -y maps-reactive-crawler invocation',
  );
  assert.ok(raw.includes('dist/cli.js'), 'expected local dist/cli.js invocation');
  for (const cmd of ['location', 'start', 'resume', 'status', 'cancel', 'export', 'enrich', 'mcp']) {
    assert.match(raw, new RegExp(`\\b${cmd}\\b`), `expected real CLI subcommand "${cmd}"`);
  }
  for (const forbidden of [
    '--evidence',
    '--format v1',
    '--format v2',
  ]) {
    assert.equal(
      raw.includes(forbidden),
      false,
      `SKILL.md must omit "${forbidden}" completely`,
    );
  }
});

test('SKILL.md documents required safety, export_summary, and fail-closed anchors', () => {
  const raw = readSkillSafe();
  for (const anchor of [
    '--preview',
    '--confirm',
    '--wait',
    'export_summary',
    'verifiedIdentity',
    'hasPartialOrUnresolvedGaps',
    'attribution',
    'nextStep',
    '$1.50/1,000',
    'exhaustive',
    'gap',
    'unavailable',
    'invalid-retry-after',
    'unsupported-recovery',
    'unsupported-submission-state',
    '--verify-http',
    '--web-search',
    'list_website_candidates',
    'record_website_evidence',
    'preview_enrich',
    'enrich_places',
    'BRIGHT_DATA_SERP_ZONE',
    'maxWaitMs',
    'wait-slice-reached',
    'recoveryBlock',
    'cancel_crawl',
    '--no-boundary',
    '--polygon-threshold',
    '--polygon-file',
    '--polygon-json',
    'areaSummary',
  ]) {
    assert.ok(raw.includes(anchor), `expected SKILL.md to include "${anchor}"`);
  }
});

test('CLI export --inside-only --dedupe --format csv emits pure RFC 4180 CSV on stdout and export_summary JSON on stderr', () => {
  const dir = mkdtempSync(join(tmpdir(), 'skill-cli-export-'));
  const checkpoint = join(dir, 'state.db');
  try {
    let state = createTraversal(
      validateGeometry({
        seed: { latitude: 0, longitude: 0 },
        spacing: 100,
        area: { type: 'bbox', south: -1, north: 1, west: -1, east: 1 },
      }),
      { cells: 5, submissions: 2, activeTime: 100 },
    );

    const cellBatches = [
      [
        {
          id: 'place:alpha',
          name: 'Cafe "Alpha", Inc.',
          coordinate: { latitude: 0, longitude: 0 },
          address: '100 Main St',
          category: 'Cafe',
          rating: 4.7,
          reviewsCount: 42,
          phoneNumber: '+1 555-0100',
          website: 'https://example.test/alpha',
          url: 'https://maps.example.test/alpha',
        },
        {
          id: 'place:outside',
          name: 'Outside Place',
          coordinate: { latitude: 5, longitude: 5 },
        },
      ],
      [
        {
          id: 'place:alpha',
          name: 'Cafe "Alpha", Inc.',
          coordinate: { latitude: 0.01, longitude: 0.01 },
        },
      ],
    ];

    for (let index = 0; index < cellBatches.length; index++) {
      const key = state.queue[0];
      state = reserveSubmission(admitNextCell(state), key);
      const id = `synthetic-${index + 1}`;
      state = {
        ...state,
        attempts: state.attempts.map(a =>
          a.cellKey === key && a.status === 'reserved'
            ? { ...a, status: 'dispatched', knownId: id }
            : a,
        ),
      };
      state = observeKnownId(state, key, id, 0);
      state = applyDiscoveryResult(state, key, { status: 'success', candidates: cellBatches[index] });
    }

    DurableState.createBound(checkpoint, 'a'.repeat(64), state);

    const proc = spawnSync(
      process.execPath,
      [CLI_PATH, 'export', '--checkpoint', checkpoint, '--inside-only', '--dedupe', '--format', 'csv'],
      { encoding: 'utf8' },
    );

    assert.equal(proc.status, 0, `expected exit 0, stderr: ${proc.stderr}`);
    assert.equal(proc.stdout.includes('export_summary'), false, 'stdout must remain pure CSV');

    const rows = parseCsv(proc.stdout);
    assert.equal(rows.length, 2, 'expected CSV header plus one deduped inside row');
    assert.equal(rows[0].join(','), DEDUPED_CSV_HEADER);
    assert.equal(rows[1][0], 'provider_place_id');
    assert.equal(rows[1][1], 'false');
    assert.equal(rows[1][2], 'place:alpha');
    assert.equal(rows[1][3], 'Cafe "Alpha", Inc.');
    assert.equal(rows[1][35], '2');

    const summary = JSON.parse(proc.stderr);
    assert.equal(summary.version, 2);
    assert.equal(summary.type, 'export_summary');
    assert.equal(summary.format, 'csv');
    assert.deepEqual(summary.projection.counts, {
      rawObservations: 3,
      insideObservations: 2,
      outsideObservations: 1,
      unverifiedObservations: 0,
      exportedObservations: 2,
      uniqueProviderPlaceIds: 1,
    });
    assert.equal(summary.projection.dedupe.mode, 'provider_place_id');
    assert.equal(summary.projection.dedupe.verifiedIdentity, false);
    assert.equal(typeof summary.projection.dedupe.note, 'string');
    assert.deepEqual(summary.projection.caveats, {
      exhaustive: false,
      returnedPlacesFiltered: true,
      hasPartialOrUnresolvedGaps: false,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
