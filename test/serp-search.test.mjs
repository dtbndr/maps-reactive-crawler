import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  SerpProviderError,
  validateSerpZone,
  buildSerpQuery,
  createBrightDataSerpClient,
  corroborateSerpResult,
} from '../dist/serp-search.js';

describe('validateSerpZone', () => {
  it('accepts safe non-empty zone names without whitespace or control chars', () => {
    assert.equal(validateSerpZone('serp_api1'), 'serp_api1');
    assert.equal(validateSerpZone('my-serp-zone.v2'), 'my-serp-zone.v2');
  });

  it('rejects empty, whitespace, and control-character zone values', () => {
    for (const invalid of ['', '   ', 'serp zone', 'serp\tzone', 'serp\nzone', 'serp\rzone', 'serp\x00zone', ' serp']) {
      assert.throws(
        () => validateSerpZone(invalid),
        /zone/i,
        `expected zone ${JSON.stringify(invalid)} to be rejected`,
      );
    }
  });
});

describe('buildSerpQuery', () => {
  it('joins trimmed non-empty name and address and omits "official website"', () => {
    const query = buildSerpQuery({
      name: '  Bettys Café Tea Rooms  ',
      address: '  6-8 St Helen’s Square, York YO1 8QP, UK  ',
      phoneNumber: '+44 1904 659142',
      providerPlaceId: 'ChIJ_place_1',
    });
    assert.equal(query, 'Bettys Café Tea Rooms 6-8 St Helen’s Square, York YO1 8QP, UK');
    assert.equal(query.toLowerCase().includes('official website'), false);
  });

  it('returns trimmed name when address is missing', () => {
    assert.equal(buildSerpQuery({ name: '  Acme Bakery  ', address: '   ' }), 'Acme Bakery');
  });

  it('falls back to phoneNumber when name and address are missing', () => {
    assert.equal(
      buildSerpQuery({ name: '', address: null, phoneNumber: ' +44 1904 659142 ', providerPlaceId: 'ChIJ_1' }),
      '+44 1904 659142',
    );
  });

  it('falls back to providerPlaceId when name, address, and phoneNumber are missing', () => {
    assert.equal(
      buildSerpQuery({ name: null, address: '', phoneNumber: '  ', providerPlaceId: ' ChIJ_fallback_123 ' }),
      'ChIJ_fallback_123',
    );
  });
});

describe('createBrightDataSerpClient', () => {
  it('rejects empty or whitespace-only apiKey without leaking input', () => {
    assert.throws(() => createBrightDataSerpClient({ apiKey: '', zone: 'serp_api1' }), /apiKey/i);
    assert.throws(() => createBrightDataSerpClient({ apiKey: '   ', zone: 'serp_api1' }), /apiKey/i);
  });

  it('rejects unsafe zone values at client creation', () => {
    assert.throws(() => createBrightDataSerpClient({ apiKey: 'key_123', zone: 'bad zone' }), /zone/i);
    assert.throws(() => createBrightDataSerpClient({ apiKey: 'key_123', zone: 'bad\nzone' }), /zone/i);
  });

  it('rejects non-positive, non-finite, non-integer, or >2_147_483_647 timeoutMs', () => {
    for (const badTimeout of [0, -100, Number.NaN, Number.POSITIVE_INFINITY, 12.5, 2_147_483_648]) {
      assert.throws(
        () => createBrightDataSerpClient({ apiKey: 'key_123', zone: 'serp_api1', timeoutMs: badTimeout }),
        /timeoutMs/i,
        `expected timeoutMs=${String(badTimeout)} to be rejected`,
      );
    }
  });

  it('posts expected Bright Data Direct API request with brd_json=1, gl, redirect:error, and parses JSON', async () => {
    const calls = [];
    const client = createBrightDataSerpClient({
      apiKey: '  secret-api-key-999  ',
      zone: 'serp_api1',
      fetchImpl: async (url, init) => {
        calls.push({ url, init });
        return new Response(JSON.stringify({ general: { original_empty: false }, snack_pack: [], organic: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });

    const payload = await client.search({ query: 'Bettys York', country: 'GB' });
    assert.deepEqual(payload, { general: { original_empty: false }, snack_pack: [], organic: [] });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://api.brightdata.com/request');
    assert.equal(calls[0].init.method, 'POST');
    assert.equal(calls[0].init.redirect, 'error');
    assert.equal(calls[0].init.headers.Authorization, 'Bearer secret-api-key-999');
    assert.equal(calls[0].init.headers['Content-Type'], 'application/json');
    const body = JSON.parse(calls[0].init.body);
    assert.equal(body.zone, 'serp_api1');
    assert.equal(body.format, 'raw');
    assert.equal(body.data_format, 'parsed');
    const parsedSearchUrl = new URL(body.url);
    assert.equal(parsedSearchUrl.origin, 'https://www.google.com');
    assert.equal(parsedSearchUrl.pathname, '/search');
    assert.equal(parsedSearchUrl.searchParams.get('q'), 'Bettys York');
    assert.equal(parsedSearchUrl.searchParams.get('brd_json'), '1');
    assert.equal(parsedSearchUrl.searchParams.get('gl'), 'gb');
  });

  it('omits gl parameter when country is omitted or blank', async () => {
    let capturedBody = null;
    const client = createBrightDataSerpClient({
      apiKey: 'key_123',
      zone: 'serp_api1',
      fetchImpl: async (_url, init) => {
        capturedBody = JSON.parse(init.body);
        return new Response(JSON.stringify({ organic: [] }), { status: 200 });
      },
    });

    await client.search({ query: 'Acme Bakery', country: '   ' });
    assert.ok(capturedBody, 'expected fetchImpl to be called with JSON body');
    const parsedSearchUrl = new URL(capturedBody.url);
    assert.equal(parsedSearchUrl.searchParams.has('gl'), false);
    assert.equal(parsedSearchUrl.searchParams.get('brd_json'), '1');
  });

  it('clamps per-request timeoutMs down to remaining budget and aborts with serp_timeout', async () => {
    const client = createBrightDataSerpClient({
      apiKey: 'key_123',
      zone: 'serp_api1',
      timeoutMs: 5000,
      fetchImpl: (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => {
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          });
        }),
    });

    const start = Date.now();
    await assert.rejects(
      () => client.search({ query: 'Slow Place', timeoutMs: 40 }),
      (err) => {
        assert.ok(err instanceof SerpProviderError);
        assert.equal(err.code, 'serp_timeout');
        assert.equal(err.httpStatus, null);
        return true;
      },
    );
    assert.ok(Date.now() - start < 1000, 'request should abort promptly near 40ms');
  });

  it('caps per-request timeoutMs at clientTimeoutMs so large activeMs does not stretch a single call', async () => {
    const client = createBrightDataSerpClient({
      apiKey: 'key_123',
      zone: 'serp_api1',
      timeoutMs: 40,
      fetchImpl: (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => {
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          });
        }),
    });

    const start = Date.now();
    await assert.rejects(
      () => client.search({ query: 'Stalled Place', timeoutMs: 60_000 }),
      (err) => err instanceof SerpProviderError && err.code === 'serp_timeout',
    );
    assert.ok(Date.now() - start < 1000, 'request should cap at clientTimeoutMs (40ms)');
  });

  it('keeps AbortController timeout active until response.text() finishes', async () => {
    const client = createBrightDataSerpClient({
      apiKey: 'key_123',
      zone: 'serp_api1',
      timeoutMs: 40,
      fetchImpl: async (_url, init) => ({
        status: 200,
        body: { cancel: async () => {} },
        text: () =>
          new Promise((_resolve, reject) => {
            init.signal.addEventListener('abort', () => {
              const err = new Error('body read aborted');
              err.name = 'AbortError';
              reject(err);
            });
          }),
      }),
    });

    await assert.rejects(
      () => client.search({ query: 'Stalled Body' }),
      (err) => err instanceof SerpProviderError && err.code === 'serp_timeout',
    );
  });

  it('maps HTTP 429 to serp_rate_limited', async () => {
    const client = createBrightDataSerpClient({
      apiKey: 'key_123',
      zone: 'serp_api1',
      fetchImpl: async () => new Response('Rate limit exceeded for account xyz', { status: 429 }),
    });

    await assert.rejects(
      () => client.search({ query: 'Place' }),
      (err) => err instanceof SerpProviderError && err.code === 'serp_rate_limited' && err.httpStatus === 429,
    );
  });

  it('maps HTTP 401 and 403 to serp_auth_error', async () => {
    for (const status of [401, 403]) {
      const client = createBrightDataSerpClient({
        apiKey: 'key_123',
        zone: 'serp_api1',
        fetchImpl: async () => new Response('Unauthorized secret detail', { status }),
      });

      await assert.rejects(
        () => client.search({ query: 'Place' }),
        (err) => err instanceof SerpProviderError && err.code === 'serp_auth_error' && err.httpStatus === status,
      );
    }
  });

  it('maps other non-200 HTTP statuses to serp_http_error', async () => {
    const client = createBrightDataSerpClient({
      apiKey: 'key_123',
      zone: 'serp_api1',
      fetchImpl: async () => new Response('Internal error details', { status: 500 }),
    });

    await assert.rejects(
      () => client.search({ query: 'Place' }),
      (err) => err instanceof SerpProviderError && err.code === 'serp_http_error' && err.httpStatus === 500,
    );
  });

  it('maps fetch rejection to serp_network_error', async () => {
    const client = createBrightDataSerpClient({
      apiKey: 'key_123',
      zone: 'serp_api1',
      fetchImpl: async () => {
        throw new TypeError('ECONNRESET with Bearer key_123');
      },
    });

    await assert.rejects(
      () => client.search({ query: 'Place' }),
      (err) => err instanceof SerpProviderError && err.code === 'serp_network_error' && err.httpStatus === null,
    );
  });

  it('maps non-JSON and non-object JSON responses to serp_invalid_response', async () => {
    for (const body of ['<html>not json</html>', '["array"]', 'null', '"string"', '42']) {
      const client = createBrightDataSerpClient({
        apiKey: 'key_123',
        zone: 'serp_api1',
        fetchImpl: async () => new Response(body, { status: 200 }),
      });

      await assert.rejects(
        () => client.search({ query: 'Place' }),
        (err) => err instanceof SerpProviderError && err.code === 'serp_invalid_response',
      );
    }
  });

  it('never leaks apiKey, Authorization header, or raw provider error body in SerpProviderError', async () => {
    const secretKey = 'super-secret-brightdata-key-777';
    const rawProviderBody = 'RAW_PROVIDER_BODY_TOKEN_XYZ_DO_NOT_LEAK';
    const httpClient = createBrightDataSerpClient({
      apiKey: secretKey,
      zone: 'serp_api1',
      fetchImpl: async () => new Response(`${rawProviderBody} Authorization: Bearer ${secretKey}`, { status: 403 }),
    });

    let caughtHttp = null;
    try {
      await httpClient.search({ query: 'Place' });
    } catch (err) {
      caughtHttp = err;
    }
    assert.ok(caughtHttp instanceof SerpProviderError);
    const serializedHttp = JSON.stringify({
      message: caughtHttp.message,
      stack: caughtHttp.stack,
      cause: caughtHttp.cause,
      code: caughtHttp.code,
    });
    assert.equal(serializedHttp.includes(secretKey), false);
    assert.equal(serializedHttp.includes('Authorization'), false);
    assert.equal(serializedHttp.includes(rawProviderBody), false);
    assert.equal(caughtHttp.cause, undefined);

    const netClient = createBrightDataSerpClient({
      apiKey: secretKey,
      zone: 'serp_api1',
      fetchImpl: async () => {
        throw new Error(`fetch failed with Authorization: Bearer ${secretKey}`);
      },
    });

    let caughtNet = null;
    try {
      await netClient.search({ query: 'Place' });
    } catch (err) {
      caughtNet = err;
    }
    assert.ok(caughtNet instanceof SerpProviderError);
    assert.equal(caughtNet.code, 'serp_network_error');
    assert.equal(caughtNet.message.includes(secretKey), false);
    assert.equal(caughtNet.message.includes('Authorization'), false);
    assert.equal(caughtNet.cause, undefined);
  });
});

describe('corroborateSerpResult', () => {
  it('Step 1: accepts exact snack_pack[].cid match immediately even when general.original_empty is true', () => {
    const result = corroborateSerpResult(
      {
        name: 'Bettys Café Tea Rooms',
        address: '6-8 St Helen’s Square, York YO1 8QP, UK',
        cid: '12345678901234567890',
      },
      {
        general: { original_empty: true },
        snack_pack: [
          {
            cid: ' 12345678901234567890 ',
            site: 'https://www.bettys.co.uk/',
            name: 'Bettys Cafe Tea Rooms',
          },
        ],
      },
    );
    assert.deepEqual(result, {
      outcome: 'candidate',
      url: 'https://www.bettys.co.uk/',
      matchReason: 'cid',
    });
  });

  it('Step 1: falls through when matching snack_pack[].cid has social/directory or excluded site', () => {
    const resultSocial = corroborateSerpResult(
      {
        name: 'Bettys Café Tea Rooms',
        address: '6-8 St Helen’s Square, York YO1 8QP, UK',
        cid: '999',
      },
      {
        snack_pack: [{ cid: '999', site: 'https://www.facebook.com/bettysyork', name: 'Bettys' }],
        organic: [
          {
            link: 'https://www.bettys.co.uk/york',
            title: 'Bettys Cafe Tea Rooms - York',
            description: 'Visit us at 6-8 St Helens Square, York YO1 8QP.',
          },
        ],
      },
    );
    assert.deepEqual(resultSocial, {
      outcome: 'candidate',
      url: 'https://www.bettys.co.uk/york',
      matchReason: 'name_and_corroboration',
    });

    const resultExcluded = corroborateSerpResult(
      {
        name: 'Bettys Café Tea Rooms',
        address: '6-8 St Helen’s Square, York YO1 8QP, UK',
        cid: '999',
      },
      {
        general: { original_empty: true },
        snack_pack: [{ cid: '999', site: 'https://old-parked.example.com/', name: 'Bettys' }],
      },
      { excludedUrls: ['https://old-parked.example.com'] },
    );
    assert.deepEqual(resultExcluded, {
      outcome: 'no_match',
      reason: 'original_empty',
    });
  });

  it('Step 2: rejects broadened results when general.original_empty is true and Step 1 found no eligible site', () => {
    const result = corroborateSerpResult(
      {
        name: 'Bettys Café Tea Rooms',
        address: '6-8 St Helen’s Square, York YO1 8QP, UK',
        cid: '111',
      },
      {
        general: { original_empty: true },
        organic: [
          {
            link: 'https://www.bettys.co.uk/',
            title: 'Bettys Cafe Tea Rooms',
            description: '6-8 St Helens Square, York YO1 8QP',
          },
        ],
      },
    );
    assert.deepEqual(result, {
      outcome: 'no_match',
      reason: 'original_empty',
    });
  });

  it('URL eligibility: excludes non-http(s), social/directory hosts, and trailing-slash-normalized excludedUrls', () => {
    const result = corroborateSerpResult(
      {
        name: 'Northgate Dental Practice',
        address: '42 Northgate, York YO1 7LX, UK',
      },
      {
        organic: [
          {
            link: 'javascript:alert(1)',
            title: 'Northgate Dental Practice',
            description: '42 Northgate, York YO1 7LX',
          },
          {
            link: 'https://www.yelp.com/biz/northgate-dental-york',
            title: 'Northgate Dental Practice',
            description: '42 Northgate, York YO1 7LX',
          },
          {
            link: 'https://broken-site.example.com/',
            title: 'Northgate Dental Practice',
            description: '42 Northgate, York YO1 7LX',
          },
          {
            link: 'https://northgatedental.co.uk/',
            title: 'Northgate Dental Practice',
            description: '42 Northgate, York YO1 7LX',
          },
        ],
      },
      { excludedUrls: ['https://broken-site.example.com'] },
    );
    assert.deepEqual(result, {
      outcome: 'candidate',
      url: 'https://northgatedental.co.uk/',
      matchReason: 'name_and_corroboration',
    });
  });

  it('Step 3: normalizes diacritics, legal suffixes, and stop words and corroborates via postcode', () => {
    const result = corroborateSerpResult(
      {
        name: 'The Café & Roastery Ltd',
        address: '10 Fossgate, York YO1 9TA, UK',
      },
      {
        organic: [
          {
            link: 'https://caferoastery.co.uk/',
            title: 'Cafe Roastery - Artisan Coffee',
            description: 'Find us in York, postcode YO1 9TA.',
          },
        ],
      },
    );
    assert.deepEqual(result, {
      outcome: 'candidate',
      url: 'https://caferoastery.co.uk/',
      matchReason: 'name_and_corroboration',
    });
  });

  it('Step 3: corroborates via normalized phoneNumber last >=7 digits across formatting differences', () => {
    const result = corroborateSerpResult(
      {
        name: 'Harbour View Veterinary Clinic',
        phoneNumber: '+44 1904 654321',
      },
      {
        organic: [
          {
            link: 'https://harbourviewvets.co.uk/',
            title: 'Harbour View Veterinary Clinic',
            description: 'Call reception on (01904) 654-321 for appointments.',
          },
        ],
      },
    );
    assert.deepEqual(result, {
      outcome: 'candidate',
      url: 'https://harbourviewvets.co.uk/',
      matchReason: 'name_and_corroboration',
    });
  });

  it('Step 3: corroborates via street number + street token from address', () => {
    const result = corroborateSerpResult(
      {
        name: 'Shambles Bookshop',
        address: '42 Shambles, York',
      },
      {
        organic: [
          {
            link: 'https://shamblesbookshop.co.uk/',
            title: 'Shambles Bookshop',
            description: 'Independent bookseller at 42 The Shambles.',
          },
        ],
      },
    );
    assert.deepEqual(result, {
      outcome: 'candidate',
      url: 'https://shamblesbookshop.co.uk/',
      matchReason: 'name_and_corroboration',
    });
  });

  it('Step 3: allows locality corroboration when name has >= 2 distinctive non-locality tokens', () => {
    const result = corroborateSerpResult(
      {
        name: 'Minster Heritage Bakery',
        address: 'York, UK',
      },
      {
        organic: [
          {
            link: 'https://minsterheritagebakery.co.uk/',
            title: 'Minster Heritage Bakery | Fresh Sourdough in York',
            description: 'Award-winning bakery.',
          },
        ],
      },
    );
    assert.deepEqual(result, {
      outcome: 'candidate',
      url: 'https://minsterheritagebakery.co.uk/',
      matchReason: 'name_and_corroboration',
    });
  });

  it('Step 3: requires all tokens of a multi-word locality segment to match (rejects partial unigram like "new" for "New York")', () => {
    const place = {
      name: 'Apex Coffee Roasters',
      address: '123 Broadway, New York, NY 10001, USA',
    };

    const unrelated = corroborateSerpResult(place, {
      organic: [
        {
          link: 'https://apexcoffeeroasters-seattle.example.com/',
          title: 'Apex Coffee Roasters',
          description: 'Try our new seasonal menu today.',
        },
      ],
    });
    assert.deepEqual(unrelated, {
      outcome: 'no_match',
      reason: 'no_corroborated_candidate',
    });

    const positiveControl = corroborateSerpResult(place, {
      organic: [
        {
          link: 'https://apexcoffeeroasters-nyc.example.com/',
          title: 'Apex Coffee Roasters',
          description: 'Specialty espresso bar in New York.',
        },
      ],
    });
    assert.deepEqual(positiveControl, {
      outcome: 'candidate',
      url: 'https://apexcoffeeroasters-nyc.example.com/',
      matchReason: 'name_and_corroboration',
    });
  });

  it('Step 3: generic-name guard blocks locality-only corroboration when < 2 distinctive non-locality tokens remain', () => {
    const insufficient = corroborateSerpResult(
      {
        name: 'York Plumbers',
        address: 'York, UK',
      },
      {
        organic: [
          {
            link: 'https://yorkplumbers.co.uk/',
            title: 'York Plumbers - Emergency Plumbing in York',
            description: 'Fast local service in York.',
          },
        ],
      },
    );
    assert.deepEqual(insufficient, {
      outcome: 'ambiguous',
      reason: 'insufficient_metadata',
    });

    const localityOnlyRejected = corroborateSerpResult(
      {
        name: 'York Plumbers',
        address: '42 Shambles, York YO1 7LX, UK',
      },
      {
        organic: [
          {
            link: 'https://yorkplumbers.co.uk/',
            title: 'York Plumbers - York',
            description: 'Serving all of York with 24/7 plumbing.',
          },
        ],
      },
    );
    assert.deepEqual(localityOnlyRejected, {
      outcome: 'no_match',
      reason: 'no_corroborated_candidate',
    });
  });

  it('Step 3: skips snack_pack item with conflicting non-empty cid even when name and postcode overlap', () => {
    const result = corroborateSerpResult(
      {
        name: 'Minster Dental Clinic',
        address: '12 High Petergate, York YO1 7EH, UK',
        cid: '11111111111111111111',
      },
      {
        snack_pack: [
          {
            cid: '22222222222222222222',
            site: 'https://wrong-clinic-same-postcode.co.uk/',
            name: 'Minster Dental Clinic',
            address: '12 High Petergate, York YO1 7EH, UK',
          },
        ],
      },
    );
    assert.deepEqual(result, {
      outcome: 'no_match',
      reason: 'no_corroborated_candidate',
    });
  });

  it('Step 3: abstains with insufficient_metadata when name has no distinctive tokens or no independent signals exist', () => {
    const noName = corroborateSerpResult(
      {
        name: 'The & Co Ltd',
        address: '42 Shambles, York YO1 7LX, UK',
      },
      {
        organic: [
          {
            link: 'https://example.co.uk/',
            title: 'The & Co Ltd',
            description: '42 Shambles, York YO1 7LX',
          },
        ],
      },
    );
    assert.deepEqual(noName, {
      outcome: 'ambiguous',
      reason: 'insufficient_metadata',
    });

    const noSignals = corroborateSerpResult(
      {
        name: 'Minster Heritage Bakery',
        phoneNumber: '12345',
      },
      {
        organic: [
          {
            link: 'https://minsterheritagebakery.co.uk/',
            title: 'Minster Heritage Bakery',
            description: 'Fresh bread daily.',
          },
        ],
      },
    );
    assert.deepEqual(noSignals, {
      outcome: 'ambiguous',
      reason: 'insufficient_metadata',
    });
  });

  it('Step 3: rejects domain-token-only overlap without independent non-name corroboration', () => {
    const result = corroborateSerpResult(
      {
        name: 'Minster Heritage Bakery',
        address: '42 Shambles, York YO1 7LX, UK',
        phoneNumber: '+44 1904 654321',
      },
      {
        organic: [
          {
            link: 'https://minsterheritagebakery.co.uk/',
            title: 'Minster Heritage Bakery',
            description: 'Artisan sourdough and pastries.',
            display_link: 'https://minsterheritagebakery.co.uk',
          },
        ],
      },
    );
    assert.deepEqual(result, {
      outcome: 'no_match',
      reason: 'no_corroborated_candidate',
    });
  });

  it('Step 4: collapses www. and subdomains of the same domain and prefers shorter/root-path URL', () => {
    const result = corroborateSerpResult(
      {
        name: 'Bettys Café Tea Rooms',
        address: '6-8 St Helen’s Square, York YO1 8QP, UK',
      },
      {
        organic: [
          {
            link: 'https://shop.bettys.co.uk/york-tea-rooms',
            title: 'Bettys Cafe Tea Rooms Shop',
            description: 'Visit York YO1 8QP.',
          },
          {
            link: 'https://www.bettys.co.uk/locations/york',
            title: 'Bettys Cafe Tea Rooms York',
            description: '6-8 St Helens Square YO1 8QP.',
          },
          {
            link: 'https://bettys.co.uk/',
            title: 'Bettys Cafe Tea Rooms',
            description: '6-8 St Helens Square, York YO1 8QP.',
          },
        ],
      },
    );
    assert.deepEqual(result, {
      outcome: 'candidate',
      url: 'https://bettys.co.uk/',
      matchReason: 'name_and_corroboration',
    });
  });

  it('Step 4: abstains with conflicting_domains and candidateDomains when >= 2 distinct domains corroborate', () => {
    const result = corroborateSerpResult(
      {
        name: 'Minster Heritage Bakery',
        address: '42 Shambles, York YO1 7LX, UK',
      },
      {
        organic: [
          {
            link: 'https://www.minsterheritagebakery.co.uk/',
            title: 'Minster Heritage Bakery',
            description: '42 Shambles, York YO1 7LX.',
          },
          {
            link: 'https://yorkfoodguide.example.org/minster-heritage-bakery',
            title: 'Minster Heritage Bakery Review',
            description: 'Located at 42 Shambles, York YO1 7LX.',
          },
        ],
      },
    );
    assert.equal(result.outcome, 'ambiguous');
    assert.equal(result.reason, 'conflicting_domains');
    assert.deepEqual(result.candidateDomains, [
      'minsterheritagebakery.co.uk',
      'yorkfoodguide.example.org',
    ]);
  });
});
