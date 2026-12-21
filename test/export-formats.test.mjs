import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  admitNextCell,
  applyDiscoveryResult,
  createTraversal,
  exportResults,
  observeKnownId,
  reserveSubmission,
  status,
  validateGeometry,
} from '../dist/index.js';
import { DurableState } from '../dist/durable-state.js';

const NON_DEDUPED_CSV_HEADER = 'candidateId,name,latitude,longitude,classification,address,url,category,rating,reviewsCount,phoneNumber,website,permanentlyClosed,temporarilyClosed,isClaimed,allCategories,cid,reservationLink,description,servicesProvided,websiteStatus,websiteEvidenceSource,verifiedWebsite,httpStatus,httpReason,websiteCheckedAt,harvestStatus,harvestedPagesCount,harvestedEmails,harvestedPhones,harvestedSocials,harvestedTechSignals,harvestedAt,sourceCell,workId,attemptId,observationId,occurrence,verifiedCanonicalKey';
const DEDUPED_CSV_HEADER = 'grouping,verifiedIdentity,providerPlaceId,name,latitude,longitude,classification,address,url,category,rating,reviewsCount,phoneNumber,website,permanentlyClosed,temporarilyClosed,isClaimed,allCategories,cid,reservationLink,description,servicesProvided,websiteStatus,websiteEvidenceSource,verifiedWebsite,httpStatus,httpReason,websiteCheckedAt,harvestStatus,harvestedPagesCount,harvestedEmails,harvestedPhones,harvestedSocials,harvestedTechSignals,harvestedAt,observationCount,sourceCells,observationIds';

function withCheckpoint(fn, cellCandidates = [
  [
    { id: 'place:a', name: 'Alpha', coordinate: { latitude: 0, longitude: 0 }, verifiedCanonicalKey: 'vk:a' },
    { id: 'place:b', name: 'Beta', coordinate: { latitude: 0.2, longitude: -0.2 } },
    { id: 'place:Z', name: 'Zeta', coordinate: { latitude: 5, longitude: 5 }, verifiedCanonicalKey: 'vk:Z' },
  ],
]) {
  const dir = mkdtempSync(join(tmpdir(), 'export-formats-'));
  const checkpoint = join(dir, 'state.db');
  try {
    let state = createTraversal(
      validateGeometry({
        seed: { latitude: 0, longitude: 0 },
        spacing: 100,
        area: { type: 'bbox', south: -1, north: 1, west: -1, east: 1 },
      }),
      { cells: Math.max(5, cellCandidates.length + 2), submissions: Math.max(1, cellCandidates.length), activeTime: 100 },
    );
    for (let index = 0; index < cellCandidates.length; index++) {
      const key = state.queue[0];
      state = reserveSubmission(admitNextCell(state), key);
      const id = `synthetic-${index + 1}`;
      state = {
        ...state,
        attempts: state.attempts.map(a => a.cellKey === key && a.status === 'reserved' ? { ...a, status: 'dispatched', knownId: id } : a),
      };
      state = observeKnownId(state, key, id, 0);
      state = applyDiscoveryResult(state, key, { status: 'success', candidates: cellCandidates[index] });
    }
    DurableState.createBound(checkpoint, 'a'.repeat(64), state);
    fn({ checkpoint, state });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Minimal RFC 4180 CSV parser (LF-terminated records) for test verification. */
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

test('jsonl non-deduped emits compact flat rows merging verified and unverified sorted by observationId', () => withCheckpoint(({ checkpoint, state }) => {
  const result = exportResults({ checkpoint, format: 'jsonl' });
  assert.equal(result.format, 'jsonl');
  assert.equal(result.content.endsWith('\n'), true);
  const lines = result.content.slice(0, -1).split('\n');
  assert.equal(lines.length, 12);
  const rows = lines.map(line => JSON.parse(line));

  // No meta header lines
  assert.equal(rows.some(row => row.type === 'meta'), false);

  // Code-unit lexical order by observationId (1, 10, 11, 12, 2, 3, ...)
  const expectedOrder = [...state.candidates]
    .sort((a, b) => (a.observationId < b.observationId ? -1 : a.observationId > b.observationId ? 1 : 0));
  assert.deepEqual(rows.map(r => r.observationId), expectedOrder.map(c => c.observationId));

  // Each row has flat OperatorOccurrence fields + verifiedCanonicalKey
  const firstVerified = rows.find(r => r.verifiedCanonicalKey === 'vk:shared');
  const firstUnverified = rows.find(r => r.verifiedCanonicalKey === null);
  assert.ok(firstVerified);
  assert.ok(firstUnverified);
  assert.equal(firstVerified.candidateId, 'same');
  assert.deepEqual(firstVerified.fieldStatus, { name: 'present', coordinate: 'present' });
  assert.equal(firstUnverified.verifiedCanonicalKey, null);
  assert.equal(typeof firstUnverified.workId, 'string');
  assert.equal(typeof firstUnverified.attemptId, 'string');
  assert.equal(typeof firstUnverified.occurrence, 'number');
}, [
  Array.from({ length: 12 }, (_, index) => index % 2 === 0
    ? { id: 'same', name: `V-${index + 1}`, coordinate: { latitude: 0, longitude: 0 }, verifiedCanonicalKey: 'vk:shared' }
    : { id: 'same', name: `U-${index + 1}` }),
]));

test('jsonl deduped emits flat ProviderPlaceIdGroup rows omitting nested observations sorted by providerPlaceId', () => withCheckpoint(({ checkpoint }) => {
  const result = exportResults({ checkpoint, format: 'jsonl', dedupe: true });
  assert.equal(result.format, 'jsonl');
  assert.equal(result.content.endsWith('\n'), true);
  const rows = result.content.slice(0, -1).split('\n').map(line => JSON.parse(line));

  assert.deepEqual(rows.map(r => r.providerPlaceId), ['place:Z', 'place:a']);
  for (const row of rows) {
    assert.equal(Object.hasOwn(row, 'observations'), false, 'deduped jsonl row must omit nested observations array');
    assert.equal(row.grouping, 'provider_place_id');
    assert.equal(row.verifiedIdentity, false);
  }
  const groupA = rows[1];
  assert.equal(groupA.observationCount, 2);
  assert.deepEqual(groupA.sourceCells, ['0,0', '0,1']);
  assert.equal(groupA.observationIds.length, 2);
  assert.deepEqual(groupA.verifiedCanonicalKeys, ['vk:1']);
  assert.equal(groupA.name, 'Alpha');
  assert.deepEqual(groupA.coordinate, { latitude: 0, longitude: 0 });
  assert.equal(groupA.classification, 'inside');
}, [
  [
    { id: 'place:a', name: 'Alpha', coordinate: { latitude: 0, longitude: 0 }, verifiedCanonicalKey: 'vk:1' },
    { id: 'place:Z', name: 'Zeta' },
  ],
  [
    { id: 'place:a', name: 'Alpha 2', coordinate: { latitude: 0.1, longitude: 0.1 } },
  ],
]));

test('csv non-deduped emits exact 39-column header and flat rows sorted by observationId without comment lines', () => withCheckpoint(({ checkpoint, state }) => {
  const result = exportResults({ checkpoint, format: 'csv' });
  assert.equal(result.format, 'csv');
  assert.equal(result.content.startsWith('#'), false);
  assert.equal(result.content.endsWith('\n'), true);
  const rows = parseCsv(result.content);
  assert.equal(rows[0].join(','), NON_DEDUPED_CSV_HEADER);
  assert.equal(rows[0].length, 39);
  assert.equal(rows.length, 4);

  const expectedOrder = [...state.candidates]
    .sort((a, b) => (a.observationId < b.observationId ? -1 : a.observationId > b.observationId ? 1 : 0));
  assert.deepEqual(rows.slice(1).map(r => r[36]), expectedOrder.map(c => c.observationId));

  // Verify columns for first row (place:a at 0,0 with vk:a)
  const alphaRow = rows.slice(1).find(r => r[0] === 'place:a');
  assert.ok(alphaRow);
  assert.equal(alphaRow[1], 'Alpha');
  assert.equal(alphaRow[2], '0');
  assert.equal(alphaRow[3], '0');
  assert.equal(alphaRow[4], 'inside');
  assert.equal(alphaRow[33], '0,0');
  assert.equal(alphaRow[38], 'vk:a');

  // Unverified row has empty verifiedCanonicalKey
  const betaRow = rows.slice(1).find(r => r[0] === 'place:b');
  assert.ok(betaRow);
  assert.equal(betaRow[38], '');
}));

test('csv deduped emits exact 38-column header with semicolon-joined provenance and omits verifiedCanonicalKeys', () => withCheckpoint(({ checkpoint }) => {
  const result = exportResults({ checkpoint, format: 'csv', dedupe: true });
  assert.equal(result.format, 'csv');
  assert.equal(result.content.endsWith('\n'), true);
  const rows = parseCsv(result.content);
  assert.equal(rows[0].join(','), DEDUPED_CSV_HEADER);
  assert.equal(rows[0].length, 38);
  assert.equal(rows[0].includes('verifiedCanonicalKeys'), false);
  assert.equal(rows.length, 3);

  assert.deepEqual(rows.slice(1).map(r => r[2]), ['place:Z', 'place:a']);
  const groupA = rows[2];
  assert.equal(groupA[0], 'provider_place_id');
  assert.equal(groupA[1], 'false');
  assert.equal(groupA[2], 'place:a');
  assert.equal(groupA[3], 'Alpha');
  assert.equal(groupA[4], '0');
  assert.equal(groupA[5], '0');
  assert.equal(groupA[6], 'inside');
  assert.equal(groupA[35], '2');
  assert.equal(groupA[36], '0,0;0,1');
  assert.equal(groupA[37].split(';').length, 2);
}, [
  [
    { id: 'place:a', name: 'Alpha', coordinate: { latitude: 0, longitude: 0 }, verifiedCanonicalKey: 'vk:1' },
    { id: 'place:Z', name: 'Zeta' },
  ],
  [
    { id: 'place:a', name: 'Alpha 2', coordinate: { latitude: 0.1, longitude: 0.1 } },
  ],
]));

test('insideOnly combined with dedupe filters before grouping for both jsonl and csv', () => withCheckpoint(({ checkpoint }) => {
  const jsonl = exportResults({ checkpoint, format: 'jsonl', insideOnly: true, dedupe: true });
  const jsonlRows = jsonl.content.slice(0, -1).split('\n').map(line => JSON.parse(line));
  assert.deepEqual(jsonlRows.map(r => r.providerPlaceId), ['p-mixed']);
  assert.equal(jsonlRows[0].classification, 'inside');
  assert.equal(jsonlRows[0].observationCount, 2);
  assert.deepEqual(jsonlRows[0].sourceCells, ['0,0', '0,1']);
  assert.equal(jsonl.summary.projection.insideOnly, true);
  assert.equal(jsonl.summary.projection.caveats.returnedPlacesFiltered, true);
  assert.deepEqual(jsonl.summary.projection.counts, {
    rawObservations: 4,
    insideObservations: 2,
    outsideObservations: 1,
    unverifiedObservations: 1,
    exportedObservations: 2,
    uniqueProviderPlaceIds: 1,
  });

  const csv = exportResults({ checkpoint, format: 'csv', insideOnly: true, dedupe: true });
  const csvRows = parseCsv(csv.content);
  assert.equal(csvRows.length, 2);
  assert.equal(csvRows[1][2], 'p-mixed');
  assert.equal(csvRows[1][6], 'inside');
  assert.equal(csvRows[1][35], '2');
  assert.equal(csvRows[1][36], '0,0;0,1');
  assert.deepEqual(csv.summary.projection, jsonl.summary.projection);
}, [
  [
    { id: 'p-mixed', coordinate: { latitude: 5, longitude: 5 }, name: 'Outside First' },
    { id: 'p-mixed', coordinate: { latitude: 0, longitude: 0 }, name: 'Inside Cell 0' },
    { id: 'p-unverified', coordinate: null },
  ],
  [
    { id: 'p-mixed', coordinate: { latitude: 0.1, longitude: 0.1 }, name: 'Inside Cell 1' },
  ],
]));

test('zero-row exports emit empty string for jsonl and header-only line for csv', () => withCheckpoint(({ checkpoint }) => {
  // Empty checkpoint (0 observations)
  assert.equal(exportResults({ checkpoint, format: 'jsonl' }).content, '');
  assert.equal(exportResults({ checkpoint, format: 'jsonl', dedupe: true }).content, '');
  assert.equal(exportResults({ checkpoint, format: 'csv' }).content, `${NON_DEDUPED_CSV_HEADER}\n`);
  assert.equal(exportResults({ checkpoint, format: 'csv', dedupe: true }).content, `${DEDUPED_CSV_HEADER}\n`);
}, [[]]));

test('insideOnly filtering out all rows emits empty string for jsonl and header-only line for csv', () => withCheckpoint(({ checkpoint }) => {
  assert.equal(exportResults({ checkpoint, format: 'jsonl', insideOnly: true }).content, '');
  assert.equal(exportResults({ checkpoint, format: 'jsonl', insideOnly: true, dedupe: true }).content, '');
  assert.equal(exportResults({ checkpoint, format: 'csv', insideOnly: true }).content, `${NON_DEDUPED_CSV_HEADER}\n`);
  assert.equal(exportResults({ checkpoint, format: 'csv', insideOnly: true, dedupe: true }).content, `${DEDUPED_CSV_HEADER}\n`);
}, [[
  { id: 'out-1', coordinate: { latitude: 5, longitude: 5 } },
  { id: 'unv-1' },
]]));

test('zero numeric metadata vs null fidelity in jsonl and csv', () => withCheckpoint(({ checkpoint }) => {
  const jsonl = exportResults({ checkpoint, format: 'jsonl' });
  const jsonlRows = jsonl.content.slice(0, -1).split('\n').map(line => JSON.parse(line));
  const zeroRow = jsonlRows.find(r => r.candidateId === 'p-zero');
  const nullRow = jsonlRows.find(r => r.candidateId === 'p-null');
  assert.equal(zeroRow.rating, 0);
  assert.equal(zeroRow.reviewsCount, 0);
  assert.equal(zeroRow.address, null);
  assert.equal(nullRow.rating, null);
  assert.equal(nullRow.reviewsCount, null);

  const csv = exportResults({ checkpoint, format: 'csv' });
  const csvRows = parseCsv(csv.content);
  const csvZero = csvRows.slice(1).find(r => r[0] === 'p-zero');
  const csvNull = csvRows.slice(1).find(r => r[0] === 'p-null');
  // rating is col 8, reviewsCount is col 9, address is col 5
  assert.equal(csvZero[8], '0');
  assert.equal(csvZero[9], '0');
  assert.equal(csvZero[5], '');
  assert.equal(csvNull[8], '');
  assert.equal(csvNull[9], '');

  // Ensure null cells are unquoted in raw CSV text (adjacent commas)
  const rawLines = csv.content.slice(0, -1).split('\n');
  const rawNullLine = rawLines.find(line => line.startsWith('p-null,'));
  assert.ok(rawNullLine.includes(',,,'), 'expected unquoted empty cells for null values');
}, [[
  { id: 'p-zero', name: 'Zero', coordinate: { latitude: 0, longitude: 0 }, rating: 0, reviewsCount: 0 },
  { id: 'p-null' },
]]));

test('csv applies RFC 4180 quoting with LF endings and no spreadsheet formula apostrophe escaping', () => withCheckpoint(({ checkpoint }) => {
  const result = exportResults({ checkpoint, format: 'csv' });
  assert.equal(result.content.endsWith('\n'), true);
  // Raw line endings must be LF, not CRLF (note embedded \r inside quoted field is preserved)
  assert.equal(result.content.endsWith('\r\n'), false);

  // Raw CSV preserves negative longitude and + phone without apostrophe prefix
  assert.equal(result.content.includes(',-1.087298,'), true);
  assert.equal(result.content.includes(',+1 555-0199,'), true);
  assert.equal(result.content.includes("'-1.087298"), false);
  assert.equal(result.content.includes("'+1 555-0199"), false);
  // Comma-containing cell key 0,0 is quoted
  assert.equal(result.content.includes(',"0,0",'), true);
  // Double quotes are doubled inside quoted field
  assert.equal(result.content.includes('"Cafe ""Quoted"", Inc."'), true);

  const rows = parseCsv(result.content);
  assert.equal(rows.length, 2);
  const row = rows[1];
  assert.equal(row[1], 'Cafe "Quoted", Inc.');
  assert.equal(row[2], '51.5074');
  assert.equal(row[3], '-1.087298');
  assert.equal(row[5], 'Line 1\nLine 2\rLine 3');
  assert.equal(row[10], '+1 555-0199');
  assert.equal(row[33], '0,0');
}, [[
  {
    id: 'p-quote',
    name: 'Cafe "Quoted", Inc.',
    coordinate: { latitude: 51.5074, longitude: -1.087298 },
    address: 'Line 1\nLine 2\rLine 3',
    phoneNumber: '+1 555-0199',
  },
]]));

test('ExportSummary matches exact shape including discoveryGapCount and discoveryExhausted', () => withCheckpoint(({ checkpoint, state }) => {
  state.gaps = [
    { id: 'g-resolved', cellKey: '0,0', cause: 'failed', scope: 'isolated', status: 'resolved' },
    { id: 'g-skipped', cellKey: '0,1', cause: 'failed', scope: 'isolated', status: 'skipped' },
    { id: 'g-unresolved', cellKey: '1,0', cause: 'failed', scope: 'isolated', status: 'unresolved' },
    { cellKey: '-1,0', cause: 'partial', scope: 'isolated' },
  ];
  const durable = DurableState.openBound(checkpoint, 'a'.repeat(64));
  durable.writeTraversal(state);
  durable.close();

  const expectedStatus = status({ checkpoint });
  for (const format of ['jsonl', 'csv']) {
    const result = exportResults({ checkpoint, format });
    assert.deepEqual(result.summary, {
      version: 2,
      type: 'export_summary',
      format,
      projection: {
        insideOnly: false,
        dedupe: null,
        counts: {
          rawObservations: 3,
          insideObservations: 2,
          outsideObservations: 1,
          unverifiedObservations: 0,
          exportedObservations: 3,
        },
        caveats: {
          exhaustive: false,
          returnedPlacesFiltered: false,
          hasPartialOrUnresolvedGaps: true,
        },
      },
      status: {
        state: expectedStatus.state,
        headline: expectedStatus.headline,
        conditions: expectedStatus.conditions,
        discoveryGapCount: 2,
        discoveryExhausted: expectedStatus.frontier.discoveryExhausted,
        enrichment: expectedStatus.enrichment,
        harvest: expectedStatus.harvest,
      },
    });
    assert.equal(Object.hasOwn(result.summary.status, 'detailGapCount'), false);
  }
}));

test('formatted exports preserve read-only checkpoint invariant and fail closed on corrupt checkpoints', () => withCheckpoint(({ checkpoint, state }) => {
  const before = readFileSync(checkpoint);
  const jsonl = exportResults({ checkpoint, format: 'jsonl' });
  const csv = exportResults({ checkpoint, format: 'csv' });
  assert.equal(jsonl.format, 'jsonl');
  assert.equal(csv.format, 'csv');
  assert.deepEqual(readFileSync(checkpoint), before);

  const corrupt = structuredClone(state);
  corrupt.submissions = 999;
  const db = new DatabaseSync(checkpoint);
  db.prepare('UPDATE traversal SET payload = ? WHERE id = 1').run(JSON.stringify(corrupt));
  db.close();
  const damaged = readFileSync(checkpoint);
  assert.throws(() => exportResults({ checkpoint, format: 'jsonl' }), /Corrupt traversal checkpoint/);
  assert.throws(() => exportResults({ checkpoint, format: 'csv' }), /Corrupt traversal checkpoint/);
  assert.deepEqual(readFileSync(checkpoint), damaged);
}));

test('jsonl emits all 11 discovery detail + 6 website fields while csv emits flat scalar columns with RFC 4180 escaping', () => withCheckpoint(({ checkpoint }) => {
  const enrichHandle = DurableState.openForEnrichment(checkpoint);
  try {
    enrichHandle.upsertPlaceEnrichment({
      providerPlaceId: 'p-rich',
      websiteStatus: 'own_website',
      websiteEvidenceSource: 'http_verify',
      candidateUrl: 'https://rich.example',
      verifiedWebsite: 'https://rich.example/path?a=1,2&b="q"',
      httpStatus: 200,
      httpReason: 'ok',
      pageTitle: 'Rich',
      note: null,
      checkedAt: '2026-12-19T01:02:03.000Z',
    });
    enrichHandle.releaseOwner();
  } finally {
    enrichHandle.close();
  }

  for (const dedupe of [false, true]) {
    const jsonl = exportResults({ checkpoint, format: 'jsonl', dedupe });
    const jsonlRows = jsonl.content.slice(0, -1).split('\n').map(line => JSON.parse(line));
    const rich = jsonlRows.find(r => (dedupe ? r.providerPlaceId : r.candidateId) === 'p-rich');
    const objServices = jsonlRows.find(r => (dedupe ? r.providerPlaceId : r.candidateId) === 'p-obj-services');
    assert.ok(rich);
    assert.ok(objServices);

    // Nested fields present in JSONL
    assert.deepEqual(rich.openHours, { Monday: '09:00-17:00' });
    assert.deepEqual(rich.about, [{ id: 'wifi', name: 'Free Wi-Fi' }]);
    assert.deepEqual(rich.webResults, [{ title: 'Rich', link: 'https://rich.example', domain: 'rich.example' }]);
    assert.equal(rich.permanentlyClosed, false);
    assert.equal(rich.temporarilyClosed, false);
    assert.equal(rich.isClaimed, true);
    assert.deepEqual(rich.allCategories, ['Coffee shop', 'Bakery, Artisan']);
    assert.equal(rich.cid, '1234567890');
    assert.equal(rich.reservationLink, 'https://reserve.example/rich');
    assert.equal(rich.description, 'Best "espresso",\nfresh daily');
    assert.deepEqual(rich.servicesProvided, ['Dine-in', 'Takeout']);
    assert.equal(rich.websiteStatus, 'own_website');
    assert.equal(rich.websiteEvidenceSource, 'http_verify');
    assert.equal(rich.verifiedWebsite, 'https://rich.example/path?a=1,2&b="q"');
    assert.equal(rich.httpStatus, 200);
    assert.equal(rich.httpReason, 'ok');
    assert.equal(rich.websiteCheckedAt, '2026-12-19T01:02:03.000Z');

    // Baseline unenriched social website on p-obj-services
    assert.equal(objServices.websiteStatus, 'social_or_directory');
    assert.equal(objServices.websiteEvidenceSource, 'maps_discovery');
    assert.equal(objServices.verifiedWebsite, null);
    assert.equal(objServices.httpStatus, null);
    assert.equal(objServices.httpReason, 'social_or_directory');
    assert.equal(objServices.websiteCheckedAt, null);

    // CSV omits nested fields and escapes scalar columns
    const csv = exportResults({ checkpoint, format: 'csv', dedupe });
    const rows = parseCsv(csv.content);
    const header = rows[0];
    assert.equal(header.includes('openHours'), false);
    assert.equal(header.includes('about'), false);
    assert.equal(header.includes('webResults'), false);

    const col = name => header.indexOf(name);
    const csvRich = rows.slice(1).find(r => r[dedupe ? 2 : 0] === 'p-rich');
    const csvObj = rows.slice(1).find(r => r[dedupe ? 2 : 0] === 'p-obj-services');
    assert.equal(csvRich[col('permanentlyClosed')], 'false');
    assert.equal(csvRich[col('temporarilyClosed')], 'false');
    assert.equal(csvRich[col('isClaimed')], 'true');
    assert.equal(csvRich[col('allCategories')], 'Coffee shop;Bakery, Artisan');
    assert.equal(csvRich[col('cid')], '1234567890');
    assert.equal(csvRich[col('reservationLink')], 'https://reserve.example/rich');
    assert.equal(csvRich[col('description')], 'Best "espresso",\nfresh daily');
    assert.equal(csvRich[col('servicesProvided')], 'Dine-in;Takeout');
    assert.equal(csvRich[col('websiteStatus')], 'own_website');
    assert.equal(csvRich[col('websiteEvidenceSource')], 'http_verify');
    assert.equal(csvRich[col('verifiedWebsite')], 'https://rich.example/path?a=1,2&b="q"');
    assert.equal(csvRich[col('httpStatus')], '200');
    assert.equal(csvRich[col('httpReason')], 'ok');
    assert.equal(csvRich[col('websiteCheckedAt')], '2026-12-19T01:02:03.000Z');

    assert.equal(csvObj[col('servicesProvided')], JSON.stringify([{ name: 'Delivery', available: true }]));
    assert.equal(csvObj[col('websiteStatus')], 'social_or_directory');
    assert.equal(csvObj[col('websiteEvidenceSource')], 'maps_discovery');
    assert.equal(csvObj[col('verifiedWebsite')], '');
    assert.equal(csvObj[col('httpStatus')], '');
    assert.equal(csvObj[col('httpReason')], 'social_or_directory');
    assert.equal(csvObj[col('websiteCheckedAt')], '');
  }
}, [[
  {
    id: 'p-rich',
    name: 'Rich Cafe',
    coordinate: { latitude: 0, longitude: 0 },
    website: 'https://rich.example',
    openHours: { Monday: '09:00-17:00' },
    permanentlyClosed: false,
    temporarilyClosed: false,
    isClaimed: true,
    allCategories: ['Coffee shop', 'Bakery, Artisan'],
    cid: '1234567890',
    reservationLink: 'https://reserve.example/rich',
    webResults: [{ title: 'Rich', link: 'https://rich.example', domain: 'rich.example' }],
    description: 'Best "espresso",\nfresh daily',
    about: [{ id: 'wifi', name: 'Free Wi-Fi' }],
    servicesProvided: ['Dine-in', 'Takeout'],
  },
  {
    id: 'p-obj-services',
    name: 'Obj Services',
    coordinate: { latitude: 0, longitude: 0 },
    website: 'https://instagram.com/obj',
    servicesProvided: [{ name: 'Delivery', available: true }],
  },
]]));
