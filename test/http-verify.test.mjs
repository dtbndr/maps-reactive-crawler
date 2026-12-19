import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { verifyWebsiteHttp } from '../dist/http-verify.js';

function createFakeRequest(handler) {
  return (url, options, onResponse) => {
    const req = new EventEmitter();
    req.destroyed = false;
    req.destroy = (err) => {
      if (req.destroyed) return req;
      req.destroyed = true;
      if (err) req.emit('error', err);
      req.emit('close');
      return req;
    };
    req.end = () => {
      queueMicrotask(() => handler(url, options, req, onResponse));
      return req;
    };
    return req;
  };
}

function createFakeResponse(statusCode, headers = {}) {
  const res = new PassThrough();
  res.statusCode = statusCode;
  res.headers = headers;
  return res;
}

const PUBLIC_DNS = async () => [{ address: '93.184.216.34', family: 4 }];

test('verifyWebsiteHttp positive control: 200 OK non-social page returns own_website and sends Accept-Encoding: identity', async () => {
  let capturedHeaders = null;
  let requestCount = 0;

  const result = await verifyWebsiteHttp('https://acmecafe.example/', {
    deps: {
      dnsLookup: PUBLIC_DNS,
      request: createFakeRequest((_url, options, _req, onResponse) => {
        requestCount += 1;
        capturedHeaders = options.headers;
        const res = createFakeResponse(200, { 'content-type': 'text/html' });
        onResponse(res);
        res.end('<html><head><title>Acme Cafe</title></head><body>Fresh coffee daily</body></html>');
      }),
    },
  });

  assert.equal(requestCount, 1);
  assert.equal(capturedHeaders['Accept-Encoding'], 'identity');
  assert.deepEqual(result, {
    websiteStatus: 'own_website',
    websiteEvidenceSource: 'http_verify',
    verifiedWebsite: 'https://acmecafe.example/',
    httpStatus: 200,
    httpReason: 'ok',
    pageTitle: 'Acme Cafe',
  });
});

test('verifyWebsiteHttp rejects non-http(s) schemes and invalid URLs before DNS or network', async () => {
  let dnsCalls = 0;
  let reqCalls = 0;
  const deps = {
    dnsLookup: async () => {
      dnsCalls += 1;
      return [{ address: '93.184.216.34', family: 4 }];
    },
    request: createFakeRequest(() => {
      reqCalls += 1;
    }),
  };

  for (const badUrl of ['ftp://example.com/file', 'file:///etc/passwd', 'javascript:alert(1)', 'not a url']) {
    const result = await verifyWebsiteHttp(badUrl, { deps });
    assert.deepEqual(result, {
      websiteStatus: 'broken_or_parked',
      websiteEvidenceSource: 'http_verify',
      verifiedWebsite: null,
      httpStatus: null,
      httpReason: 'invalid_url',
      pageTitle: null,
    });
  }
  assert.equal(dnsCalls, 0);
  assert.equal(reqCalls, 0);
});

test('verifyWebsiteHttp short-circuits social/directory initial URLs before DNS or network', async () => {
  let dnsCalls = 0;
  let reqCalls = 0;
  const result = await verifyWebsiteHttp('https://www.instagram.com/acmecafe', {
    deps: {
      dnsLookup: async () => {
        dnsCalls += 1;
        return [{ address: '93.184.216.34', family: 4 }];
      },
      request: createFakeRequest(() => {
        reqCalls += 1;
      }),
    },
  });

  assert.equal(dnsCalls, 0);
  assert.equal(reqCalls, 0);
  assert.deepEqual(result, {
    websiteStatus: 'social_or_directory',
    websiteEvidenceSource: 'http_verify',
    verifiedWebsite: null,
    httpStatus: null,
    httpReason: 'social_or_directory',
    pageTitle: null,
  });
});

test('verifyWebsiteHttp blocks raw private/reserved IP literals (including bracketed IPv6) before DNS', async () => {
  let dnsCalls = 0;
  let reqCalls = 0;
  const deps = {
    dnsLookup: async () => {
      dnsCalls += 1;
      return [{ address: '93.184.216.34', family: 4 }];
    },
    request: createFakeRequest(() => {
      reqCalls += 1;
    }),
  };

  for (const url of [
    'http://127.0.0.1/',
    'http://169.254.169.254/latest/meta-data/',
    'http://[::1]/',
    'http://[64:ff9b::1]/',
    'http://[::ffff:127.0.0.1]/',
    'http://[fe80::1]/',
  ]) {
    const result = await verifyWebsiteHttp(url, { deps });
    assert.deepEqual(
      result,
      {
        websiteStatus: 'unverified',
        websiteEvidenceSource: 'http_verify',
        verifiedWebsite: null,
        httpStatus: null,
        httpReason: 'ssrf_blocked',
        pageTitle: null,
      },
      `expected ssrf_blocked for ${url}`,
    );
  }
  assert.equal(dnsCalls, 0);
  assert.equal(reqCalls, 0);
});

test('verifyWebsiteHttp allows raw public IP literal without calling dnsLookup', async () => {
  let dnsCalls = 0;
  let reqCalls = 0;
  const result = await verifyWebsiteHttp('http://93.184.216.34/', {
    deps: {
      dnsLookup: async () => {
        dnsCalls += 1;
        return [];
      },
      request: createFakeRequest((_url, _options, _req, onResponse) => {
        reqCalls += 1;
        const res = createFakeResponse(200);
        onResponse(res);
        res.end('<html><title>Public IP Host</title></html>');
      }),
    },
  });

  assert.equal(dnsCalls, 0);
  assert.equal(reqCalls, 1);
  assert.equal(result.websiteStatus, 'own_website');
  assert.equal(result.httpReason, 'ok');
});

test('verifyWebsiteHttp blocks every required private/reserved IPv4 range resolved via DNS', async () => {
  const blockedIpv4 = [
    '0.0.0.0',
    '0.1.2.3',
    '10.0.0.1',
    '100.64.0.1',
    '100.127.255.254',
    '127.0.0.1',
    '169.254.169.254',
    '172.16.0.1',
    '172.31.255.254',
    '192.0.0.1',
    '192.168.1.1',
    '198.18.0.1',
    '198.19.255.254',
    '224.0.0.1',
    '240.0.0.1',
    '255.255.255.255',
  ];

  let reqCalls = 0;
  for (const ip of blockedIpv4) {
    const result = await verifyWebsiteHttp('https://target.example/', {
      deps: {
        dnsLookup: async () => [{ address: ip, family: 4 }],
        request: createFakeRequest(() => {
          reqCalls += 1;
        }),
      },
    });
    assert.equal(result.websiteStatus, 'unverified', `expected unverified for ${ip}`);
    assert.equal(result.httpReason, 'ssrf_blocked', `expected ssrf_blocked for ${ip}`);
  }
  assert.equal(reqCalls, 0);
});

test('verifyWebsiteHttp blocks every required IPv6 range, zone-indexed IPv6, and IPv4-mapped IPv6 (dotted & hex)', async () => {
  const blockedIpv6 = [
    '::',
    '::1',
    'fc00::1',
    'fd12:3456:789a::1',
    'fe80::1',
    'fe80::1%en0',
    'fec0::1',
    'ff02::1',
    '64:ff9b::1',
    '64:ff9b::192.0.2.1',
    '::0.0.0.1',
    '::192.0.2.1',
    '::ffff:127.0.0.1',
    '::ffff:169.254.169.254',
    '::ffff:7f00:1',
    '::ffff:a9fe:a9fe',
  ];

  let reqCalls = 0;
  for (const ip of blockedIpv6) {
    const result = await verifyWebsiteHttp('https://ipv6-target.example/', {
      deps: {
        dnsLookup: async () => [{ address: ip, family: 6 }],
        request: createFakeRequest(() => {
          reqCalls += 1;
        }),
      },
    });
    assert.equal(result.websiteStatus, 'unverified', `expected unverified for ${ip}`);
    assert.equal(result.httpReason, 'ssrf_blocked', `expected ssrf_blocked for ${ip}`);
  }
  assert.equal(reqCalls, 0);
});

test('verifyWebsiteHttp blocks multi-record DNS when any returned IP is private', async () => {
  let reqCalls = 0;
  const result = await verifyWebsiteHttp('https://dual-homed.example/', {
    deps: {
      dnsLookup: async () => [
        { address: '93.184.216.34', family: 4 },
        { address: '10.0.0.5', family: 4 },
      ],
      request: createFakeRequest(() => {
        reqCalls += 1;
      }),
    },
  });

  assert.equal(reqCalls, 0);
  assert.equal(result.websiteStatus, 'unverified');
  assert.equal(result.httpReason, 'ssrf_blocked');
});

test('verifyWebsiteHttp pinned-IP lookup supports both { all: true } and single-address callback modes', async () => {
  const resolved = [
    { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
    { address: '93.184.216.34', family: 4 },
  ];
  let allResult = null;
  let singleEmptyResult = null;
  let singleFalseResult = null;

  const result = await verifyWebsiteHttp('https://happy-eyeballs.example/', {
    deps: {
      dnsLookup: async () => resolved,
      request: createFakeRequest((_url, options, _req, onResponse) => {
        options.lookup('happy-eyeballs.example', { all: true }, (err, addresses) => {
          allResult = { err, addresses };
        });
        options.lookup('happy-eyeballs.example', {}, (err, address, family) => {
          singleEmptyResult = { err, address, family };
        });
        options.lookup('happy-eyeballs.example', { all: false }, (err, address, family) => {
          singleFalseResult = { err, address, family };
        });
        const res = createFakeResponse(200);
        onResponse(res);
        res.end('<html><title>Happy Eyeballs</title></html>');
      }),
    },
  });

  assert.equal(result.websiteStatus, 'own_website');
  assert.deepEqual(allResult, { err: null, addresses: resolved });
  assert.deepEqual(singleEmptyResult, { err: null, address: resolved[0].address, family: resolved[0].family });
  assert.deepEqual(singleFalseResult, { err: null, address: resolved[0].address, family: resolved[0].family });
});

test('verifyWebsiteHttp enforces 32768-byte cap cleanly and classifies 2xx from buffered prefix', async () => {
  let responseDestroyed = false;
  const result = await verifyWebsiteHttp('https://large-page.example/', {
    deps: {
      dnsLookup: PUBLIC_DNS,
      request: createFakeRequest((_url, _options, _req, onResponse) => {
        const res = createFakeResponse(200);
        const origDestroy = res.destroy.bind(res);
        res.destroy = (...args) => {
          responseDestroyed = true;
          return origDestroy(...args);
        };
        onResponse(res);
        res.write('<html><head><title>Big Business Site</title></head><body>');
        res.write('A'.repeat(40000));
        // Even if server would keep sending, cap should have destroyed stream
      }),
    },
  });

  assert.equal(responseDestroyed, true);
  assert.equal(result.websiteStatus, 'own_website');
  assert.equal(result.httpReason, 'ok');
  assert.equal(result.pageTitle, 'Big Business Site');
});

test('verifyWebsiteHttp enforces wall-clock elapsed timeoutMs across trickling body reads', async () => {
  let clock = 1000;
  let destroyed = false;

  const result = await verifyWebsiteHttp('https://trickle.example/', {
    timeoutMs: 6000,
    deps: {
      now: () => clock,
      dnsLookup: PUBLIC_DNS,
      request: createFakeRequest((_url, _options, req, onResponse) => {
        const res = createFakeResponse(200);
        const origDestroy = res.destroy.bind(res);
        res.destroy = (...args) => {
          destroyed = true;
          return origDestroy(...args);
        };
        onResponse(res);
        clock += 3000;
        res.write('<html><head>');
        clock += 3500; // elapsed = 6500ms > 6000ms
        res.write('<title>Still trickling</title>');
        if (!req.destroyed) {
          res.end('</body></html>');
        }
      }),
    },
  });

  assert.equal(destroyed, true);
  assert.deepEqual(result, {
    websiteStatus: 'unverified',
    websiteEvidenceSource: 'http_verify',
    verifiedWebsite: null,
    httpStatus: null,
    httpReason: 'timeout',
    pageTitle: null,
  });
});

test('verifyWebsiteHttp follows relative and absolute redirects up to maxRedirects and returns normalized final URL', async () => {
  const seenUrls = [];
  const result = await verifyWebsiteHttp('http://acmecafe.example/start', {
    deps: {
      dnsLookup: PUBLIC_DNS,
      request: createFakeRequest((url, _options, _req, onResponse) => {
        seenUrls.push(url.href);
        if (url.href === 'http://acmecafe.example/start') {
          const res = createFakeResponse(301, { location: 'https://www.acmecafe.example/home' });
          onResponse(res);
          res.end();
          return;
        }
        if (url.href === 'https://www.acmecafe.example/home') {
          const res = createFakeResponse(302, { location: '/menu?ref=1' });
          onResponse(res);
          res.end();
          return;
        }
        const res = createFakeResponse(200);
        onResponse(res);
        res.end('<html><title>Acme Menu</title></html>');
      }),
    },
  });

  assert.deepEqual(seenUrls, [
    'http://acmecafe.example/start',
    'https://www.acmecafe.example/home',
    'https://www.acmecafe.example/menu?ref=1',
  ]);
  assert.equal(result.websiteStatus, 'own_website');
  assert.equal(result.verifiedWebsite, 'https://www.acmecafe.example/menu?ref=1');
  assert.equal(result.pageTitle, 'Acme Menu');
});

test('verifyWebsiteHttp detects redirect_loop and returns unverified', async () => {
  const result = await verifyWebsiteHttp('https://loop.example/a', {
    deps: {
      dnsLookup: PUBLIC_DNS,
      request: createFakeRequest((url, _options, _req, onResponse) => {
        const next = url.pathname === '/a' ? '/b' : '/a';
        const res = createFakeResponse(302, { location: next });
        onResponse(res);
        res.end();
      }),
    },
  });

  assert.equal(result.websiteStatus, 'unverified');
  assert.equal(result.httpReason, 'redirect_loop');
  assert.equal(result.verifiedWebsite, null);
});

test('verifyWebsiteHttp enforces maxRedirects limit and returns unverified redirect_limit', async () => {
  let hop = 0;
  const result = await verifyWebsiteHttp('https://chain.example/0', {
    maxRedirects: 5,
    deps: {
      dnsLookup: PUBLIC_DNS,
      request: createFakeRequest((_url, _options, _req, onResponse) => {
        hop += 1;
        const res = createFakeResponse(302, { location: `/${hop}` });
        onResponse(res);
        res.end();
      }),
    },
  });

  assert.equal(hop, 6);
  assert.equal(result.websiteStatus, 'unverified');
  assert.equal(result.httpReason, 'redirect_limit');
  assert.equal(result.verifiedWebsite, null);
});

test('verifyWebsiteHttp treats 3xx with missing or empty Location as unverified', async () => {
  for (const headers of [{}, { location: '   ' }]) {
    const result = await verifyWebsiteHttp('https://noloc.example/', {
      deps: {
        dnsLookup: PUBLIC_DNS,
        request: createFakeRequest((_url, _options, _req, onResponse) => {
          const res = createFakeResponse(302, headers);
          onResponse(res);
          res.end();
        }),
      },
    });
    assert.equal(result.websiteStatus, 'unverified');
    assert.equal(result.httpStatus, 302);
    assert.equal(result.verifiedWebsite, null);
  }
});

test('verifyWebsiteHttp blocks redirect to SSRF IP without fetching target', async () => {
  const requestedHosts = [];
  const result = await verifyWebsiteHttp('https://public.example/', {
    deps: {
      dnsLookup: async (host) => {
        if (host === 'public.example') return [{ address: '93.184.216.34', family: 4 }];
        return [{ address: '169.254.169.254', family: 4 }];
      },
      request: createFakeRequest((url, _options, _req, onResponse) => {
        requestedHosts.push(url.hostname);
        const res = createFakeResponse(302, { location: 'http://internal.example/secret' });
        onResponse(res);
        res.end();
      }),
    },
  });

  assert.deepEqual(requestedHosts, ['public.example']);
  assert.equal(result.websiteStatus, 'unverified');
  assert.equal(result.httpReason, 'ssrf_blocked');
  assert.equal(result.verifiedWebsite, null);
});

test('verifyWebsiteHttp short-circuits redirect to social/directory host before DNS or fetching target', async () => {
  const dnsHosts = [];
  const requestedHosts = [];
  const result = await verifyWebsiteHttp('https://redirect-to-social.example/', {
    deps: {
      dnsLookup: async (host) => {
        dnsHosts.push(host);
        return [{ address: '93.184.216.34', family: 4 }];
      },
      request: createFakeRequest((url, _options, _req, onResponse) => {
        requestedHosts.push(url.hostname);
        const res = createFakeResponse(301, { location: 'https://m.facebook.com/acmecafe' });
        onResponse(res);
        res.end();
      }),
    },
  });

  assert.deepEqual(dnsHosts, ['redirect-to-social.example']);
  assert.deepEqual(requestedHosts, ['redirect-to-social.example']);
  assert.equal(result.websiteStatus, 'social_or_directory');
  assert.equal(result.httpReason, 'social_or_directory');
  assert.equal(result.verifiedWebsite, null);
});

test('verifyWebsiteHttp maps 2xx WAF challenge page to unverified waf_challenge with verifiedWebsite null', async () => {
  const result = await verifyWebsiteHttp('https://waf.example/', {
    deps: {
      dnsLookup: PUBLIC_DNS,
      request: createFakeRequest((_url, _options, _req, onResponse) => {
        const res = createFakeResponse(200);
        onResponse(res);
        res.end('<html><head><title>Just a moment...</title></head><body><script>window._cf_chl_opt={};</script></body></html>');
      }),
    },
  });

  assert.equal(result.websiteStatus, 'unverified');
  assert.equal(result.httpReason, 'waf_challenge');
  assert.equal(result.verifiedWebsite, null);
  assert.equal(result.httpStatus, 200);
});

test('verifyWebsiteHttp maps 2xx parked page to broken_or_parked parked_page', async () => {
  const result = await verifyWebsiteHttp('https://parked.example/', {
    deps: {
      dnsLookup: PUBLIC_DNS,
      request: createFakeRequest((_url, _options, _req, onResponse) => {
        const res = createFakeResponse(200);
        onResponse(res);
        res.end('<html><head><title>parked.example is for sale</title></head><body>Buy this domain!</body></html>');
      }),
    },
  });

  assert.equal(result.websiteStatus, 'broken_or_parked');
  assert.equal(result.httpReason, 'parked_page');
  assert.equal(result.verifiedWebsite, null);
  assert.equal(result.httpStatus, 200);
});

test('verifyWebsiteHttp maps 404 and 410 to broken_or_parked', async () => {
  for (const code of [404, 410]) {
    const result = await verifyWebsiteHttp('https://gone.example/', {
      deps: {
        dnsLookup: PUBLIC_DNS,
        request: createFakeRequest((_url, _options, _req, onResponse) => {
          const res = createFakeResponse(code);
          onResponse(res);
          res.end('Not found');
        }),
      },
    });
    assert.equal(result.websiteStatus, 'broken_or_parked');
    assert.equal(result.httpStatus, code);
    assert.equal(result.verifiedWebsite, null);
  }
});

test('verifyWebsiteHttp maps DNS ENOTFOUND, EAI_NONAME, and empty dnsLookup to broken_or_parked dns_not_found', async () => {
  for (const dnsLookup of [
    async () => {
      const err = new Error('not found');
      err.code = 'ENOTFOUND';
      throw err;
    },
    async () => {
      const err = new Error('no name');
      err.code = 'EAI_NONAME';
      throw err;
    },
    async () => [],
  ]) {
    const result = await verifyWebsiteHttp('https://missing.example/', {
      deps: {
        dnsLookup,
        request: createFakeRequest(() => {
          throw new Error('should not be called');
        }),
      },
    });
    assert.equal(result.websiteStatus, 'broken_or_parked');
    assert.equal(result.httpReason, 'dns_not_found');
    assert.equal(result.verifiedWebsite, null);
    assert.equal(result.httpStatus, null);
  }
});

test('verifyWebsiteHttp maps 403, 429, 503, and other 5xx to unverified', async () => {
  for (const code of [403, 429, 500, 502, 503]) {
    const result = await verifyWebsiteHttp('https://transient.example/', {
      deps: {
        dnsLookup: PUBLIC_DNS,
        request: createFakeRequest((_url, _options, _req, onResponse) => {
          const res = createFakeResponse(code);
          onResponse(res);
          res.end();
        }),
      },
    });
    assert.equal(result.websiteStatus, 'unverified', `expected unverified for ${code}`);
    assert.equal(result.httpStatus, code);
    assert.equal(result.verifiedWebsite, null);
  }
});

test('verifyWebsiteHttp normalizes out-of-range HTTP status codes to httpStatus null and unverified', async () => {
  const result = await verifyWebsiteHttp('https://weird-status.example/', {
    deps: {
      dnsLookup: PUBLIC_DNS,
      request: createFakeRequest((_url, _options, _req, onResponse) => {
        const res = createFakeResponse(999);
        onResponse(res);
        res.end();
      }),
    },
  });

  assert.equal(result.websiteStatus, 'unverified');
  assert.equal(result.httpStatus, null);
  assert.equal(result.verifiedWebsite, null);
});

test('verifyWebsiteHttp maps TLS and transient network errors to unverified', async () => {
  for (const code of ['DEPTH_ZERO_SELF_SIGNED_CERT', 'ECONNRESET']) {
    const result = await verifyWebsiteHttp('https://broken-net.example/', {
      deps: {
        dnsLookup: PUBLIC_DNS,
        request: createFakeRequest((_url, _options, req) => {
          const err = new Error(`failure ${code}`);
          err.code = code;
          req.emit('error', err);
        }),
      },
    });
    assert.equal(result.websiteStatus, 'unverified');
    assert.equal(result.httpStatus, null);
    assert.equal(result.verifiedWebsite, null);
  }
});
