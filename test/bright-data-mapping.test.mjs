import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mapDiscoveryRequest, mapSubmitResponse, mapProgressResponse, mapResultsResponse } from '../dist/bright-data-mapping.js';

const input = { country: 'GB', keyword: 'pizza', lat: 51.5, lon: -0.1, zoom: 14, limit: 2 };
test('maps the documented single input request envelope', () => {
  assert.deepEqual(mapDiscoveryRequest(input), { method: 'POST', path: '/datasets/v3/scrape', query: { dataset_id: 'gd_m8ebnr0q2qlklc02fz', format: 'json', notify: 'false', include_errors: 'true', type: 'discover_new', discover_by: 'location' }, body: { input: [{ country: 'GB', keyword: 'pizza', lat: 51.5, long: -0.1, zoom_level: 14 }], limit_per_input: 2 } });
});
test('maps a 202 snapshot and retry-after', () => {
  assert.deepEqual(mapSubmitResponse(202, { snapshot_id: 's_123' }, '10'), { kind: 'pending', snapshotId: 's_123', retryAfterSeconds: 10 });
});
test('malformed retry-after preserves acknowledged snapshot and marks invalid hint', () => {
  for (const hint of ['', 'invalid', '9007199254740992']) {
    assert.deepEqual(mapSubmitResponse(202, { snapshot_id: 's_123' }, hint), { kind: 'pending', snapshotId: 's_123', retryAfterInvalid: true });
  }
});
test('malformed submit is a gap', () => { assert.equal(mapSubmitResponse(202, {}).kind, 'gap'); });
test('rate limit is classified without exposing body', () => { assert.deepEqual(mapSubmitResponse(429, { error: 'secret' }), { kind: 'gap', reason: 'rate-limited' }); });
test('maps documented progress', () => { assert.deepEqual(mapProgressResponse(200, { status: 'running' }), { kind: 'progress', state: 'running' }); });
test('unknown progress is a gap', () => { assert.equal(mapProgressResponse(200, { status: 'mystery' }).kind, 'gap'); });
test('maps synthetic candidate fields and drops unmapped extra fields', () => { assert.deepEqual(mapResultsResponse(200, [{ name: 'A', place_id: 'p', lat: 1, lon: 2, business_details: { hours: '9-5' }, extra_field: 'ignored' }], 2), { kind: 'results', candidates: [{ name: 'A', placeId: 'p', coordinates: { lat: 1, lon: 2 } }], gap: false, expand: true }); });
test('maps all seven optional discovery metadata fields with trimmed strings', () => {
  assert.deepEqual(
    mapResultsResponse(200, [{
      name: 'A',
      place_id: 'p',
      address: '  123 Main St  ',
      url: ' https://maps.example/p1 ',
      category: ' Coffee shop ',
      rating: 4.5,
      reviews_count: 128,
      phone_number: ' +1-555-0100 ',
      open_website: ' https://example.test ',
      business_details: { raw: true },
    }], 2),
    {
      kind: 'results',
      candidates: [{
        name: 'A',
        placeId: 'p',
        address: '123 Main St',
        url: 'https://maps.example/p1',
        category: 'Coffee shop',
        rating: 4.5,
        reviewsCount: 128,
        phoneNumber: '+1-555-0100',
        website: 'https://example.test',
      }],
      gap: false,
      expand: true,
    },
  );
});
test('retains zero values for rating and reviews_count', () => {
  assert.deepEqual(
    mapResultsResponse(200, [{ name: 'A', place_id: 'p', rating: 0, reviews_count: 0 }], 2),
    { kind: 'results', candidates: [{ name: 'A', placeId: 'p', rating: 0, reviewsCount: 0 }], gap: false, expand: true },
  );
});
test('retains boundary rating of 5', () => {
  assert.deepEqual(
    mapResultsResponse(200, [{ name: 'A', place_id: 'p', rating: 5 }], 2),
    { kind: 'results', candidates: [{ name: 'A', placeId: 'p', rating: 5 }], gap: false, expand: true },
  );
});
test('omits null, blank, and wrong-type optional string metadata without marking incomplete', () => {
  assert.deepEqual(
    mapResultsResponse(200, [{
      name: 'A',
      place_id: 'p',
      address: null,
      url: '   ',
      category: '',
      phone_number: 12345,
      open_website: ['https://example.test'],
      rating: 4.2,
    }], 2),
    { kind: 'results', candidates: [{ name: 'A', placeId: 'p', rating: 4.2 }], gap: false, expand: true },
  );
});
test('omits out-of-range, non-finite, and wrong-type rating and reviews_count without marking incomplete', () => {
  for (const rating of [-0.1, 5.1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '4.5', null]) {
    assert.deepEqual(
      mapResultsResponse(200, [{ name: 'A', place_id: 'p', rating, category: 'Cafe' }], 2),
      { kind: 'results', candidates: [{ name: 'A', placeId: 'p', category: 'Cafe' }], gap: false, expand: true },
    );
  }
  for (const reviews_count of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, '10', null]) {
    assert.deepEqual(
      mapResultsResponse(200, [{ name: 'A', place_id: 'p', reviews_count, category: 'Cafe' }], 2),
      { kind: 'results', candidates: [{ name: 'A', placeId: 'p', category: 'Cafe' }], gap: false, expand: true },
    );
  }
});
test('empty results are not expanded', () => { assert.deepEqual(mapResultsResponse(200, [], 2), { kind: 'results', candidates: [], gap: false, expand: false }); });
test('clean cap-hit retains candidates, reports gap, and enables expansion', () => { assert.deepEqual(mapResultsResponse(200, [{ name: 'A', place_id: 'p' }], 1), { kind: 'results', candidates: [{ name: 'A', placeId: 'p' }], gap: true, expand: true }); });
test('mixed error below cap retains candidate as incomplete without expansion', () => {
  assert.deepEqual(mapResultsResponse(200, [{ name: 'A', place_id: 'p' }, { error: 'secret' }], 3), { kind: 'results', candidates: [{ name: 'A', placeId: 'p' }], gap: true, expand: false });
});
test('mixed malformed row at raw cap retains candidate as incomplete without expansion', () => {
  assert.deepEqual(mapResultsResponse(200, [{ name: 'A', place_id: 'p' }, { name: 'B', place_id: 'q', lat: 91, lon: 1 }], 2), { kind: 'results', candidates: [{ name: 'A', placeId: 'p' }], gap: true, expand: false });
});
test('malformed record produces a gap', () => { assert.equal(mapResultsResponse(200, [{ error: 'secret' }], 2).kind, 'gap'); });
test('invalid coordinates produce a gap', () => { assert.equal(mapResultsResponse(200, [{ name: 'A', place_id: 'p', lat: 91, lon: 1 }], 2).kind, 'gap'); });
test('non-array results produce a gap', () => { assert.equal(mapResultsResponse(200, {}, 2).kind, 'gap'); });

test('inline submit returns records for normalization', () => { assert.deepEqual(mapSubmitResponse(200, []), { kind: 'inline', records: [] }); });
test('failed progress is a gap', () => { assert.equal(mapProgressResponse(200, { status: 'failed', error_message: 'secret' }).kind, 'gap'); });
test('invalid input is a gap', () => { assert.equal(mapDiscoveryRequest({ ...input, country: 'gb' }).kind, 'gap'); });
test('retrieval errors are sanitized gaps', () => { assert.deepEqual(mapResultsResponse(500, { error: 'secret' }, 2), { kind: 'gap', reason: 'unrecognized-response' }); });
