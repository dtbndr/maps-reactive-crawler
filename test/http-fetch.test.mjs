import test from 'node:test';
import assert from 'node:assert/strict';
import * as http from 'node:http';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import {
  DEFAULT_HTTP_FETCH_MAX_BYTES,
  DEFAULT_HTTP_FETCH_MAX_REDIRECTS,
  DEFAULT_HTTP_FETCH_TIMEOUT_MS,
  fetchHttpUrl,
} from '../dist/http-fetch.js';

const PUBLIC_DNS = async () => [{ address: '93.184.216.34', family: 4 }];

async function withLocalServer(handler, fn) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;

  const createServerDeps = (overrides = {}) => ({
    dnsLookup: PUBLIC_DNS,
    request: (url, options, onResponse) => {
      const target = new URL(`http://127.0.0.1:${port}${url.pathname}${url.search}`);
      const headers = { ...options.headers, host: url.host };
      return http.request(target, { method: options.method, headers }, onResponse);
    },
    ...overrides,
  });

  try {
    return await fn({ port, createServerDeps });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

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

test('fetchHttpUrl positive control: local HTTP server returns 200 HTML body, finalUrl, contentType, and sends Accept-Encoding: identity', async () => {
  let seenAcceptEncoding = null;
  let requestCount = 0;

  await withLocalServer(
    (req, res) => {
      requestCount += 1;
      seenAcceptEncoding = req.headers['accept-encoding'];
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<html><head><title>Local Biz</title></head><body>Hello</body></html>');
    },
    async ({ createServerDeps }) => {
      const result = await fetchHttpUrl('https://localbiz.example/', {
        deps: createServerDeps(),
      });

      assert.equal(result.ok, true);
      assert.equal(requestCount, 1);
      assert.equal(seenAcceptEncoding, 'identity');
      assert.equal(result.finalUrl, 'https://localbiz.example/');
      assert.equal(result.httpStatus, 200);
      assert.equal(result.contentType, 'text/html; charset=utf-8');
      assert.equal(result.truncated, false);
      assert.equal(
        result.body,
        '<html><head><title>Local Biz</title></head><body>Hello</body></html>',
      );
    },
  );
});

test('fetchHttpUrl defaults maxBytes to 524288 (512 KiB), allowing >32 KiB bodies intact and cleanly truncating oversized bodies', async () => {
  assert.equal(DEFAULT_HTTP_FETCH_MAX_BYTES, 524_288);
  assert.equal(DEFAULT_HTTP_FETCH_TIMEOUT_MS, 10_000);
  assert.equal(DEFAULT_HTTP_FETCH_MAX_REDIRECTS, 5);

  const mediumBody = 'A'.repeat(40_000);
  const oversizedBody = 'B'.repeat(600_000);

  await withLocalServer(
    (req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      if (req.url === '/medium') {
        res.end(mediumBody);
        return;
      }
      res.end(oversizedBody);
    },
    async ({ createServerDeps }) => {
      const medium = await fetchHttpUrl('https://sized.example/medium', {
        deps: createServerDeps(),
      });
      assert.equal(medium.ok, true);
      assert.equal(medium.truncated, false);
      assert.equal(medium.body.length, 40_000);

      const oversized = await fetchHttpUrl('https://sized.example/oversized', {
        deps: createServerDeps(),
      });
      assert.equal(oversized.ok, true);
      assert.equal(oversized.truncated, true);
      assert.equal(Buffer.byteLength(oversized.body, 'utf8'), 524_288);
    },
  );
});

test('fetchHttpUrl configurable maxBytes truncates cleanly on multi-byte UTF-8 boundary without throwing or emitting replacement characters', async () => {
  // 'Hi ' (3 bytes) + '😀' (4 bytes: F0 9F 98 80) + '!' (1 byte) = 8 bytes total
  // Truncating at 5 bytes cuts '😀' in half; safe UTF-8 decoding should yield 'Hi ' without U+FFFD
  const payload = Buffer.from('Hi 😀!', 'utf8');

  await withLocalServer(
    (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(payload);
    },
    async ({ createServerDeps }) => {
      const result = await fetchHttpUrl('https://utf8.example/', {
        maxBytes: 5,
        deps: createServerDeps(),
      });

      assert.equal(result.ok, true);
      assert.equal(result.truncated, true);
      assert.equal(result.body, 'Hi ');
      assert.equal(result.body.includes('\uFFFD'), false);
    },
  );
});

test('fetchHttpUrl enforces wall-clock timeoutMs across trickling reads', async () => {
  let clock = 1000;
  let destroyed = false;

  const result = await fetchHttpUrl('https://slow.example/', {
    timeoutMs: 4000,
    deps: {
      now: () => clock,
      dnsLookup: PUBLIC_DNS,
      request: createFakeRequest((_url, _options, req, onResponse) => {
        const res = createFakeResponse(200, { 'content-type': 'text/html' });
        const origDestroy = res.destroy.bind(res);
        res.destroy = (...args) => {
          destroyed = true;
          return origDestroy(...args);
        };
        onResponse(res);
        clock += 2500;
        res.write('<html>');
        clock += 2000; // elapsed 4500ms > 4000ms
        res.write('<body>still trickling</body>');
        if (!req.destroyed) {
          res.end('</html>');
        }
      }),
    },
  });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'timeout');
  assert.equal(destroyed, true);
});

test('fetchHttpUrl follows relative and absolute redirects and returns normalized finalUrl', async () => {
  const seenPaths = [];

  await withLocalServer(
    (req, res) => {
      seenPaths.push(`${req.headers.host}${req.url}`);
      if (req.url === '/start') {
        res.writeHead(301, { Location: 'https://www.redirect.example/step2' });
        res.end();
        return;
      }
      if (req.url === '/step2') {
        res.writeHead(302, { Location: '/final?ok=1' });
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html><body>Arrived</body></html>');
    },
    async ({ createServerDeps }) => {
      const result = await fetchHttpUrl('http://redirect.example/start', {
        deps: createServerDeps(),
      });

      assert.equal(result.ok, true);
      assert.equal(result.finalUrl, 'https://www.redirect.example/final?ok=1');
      assert.equal(result.httpStatus, 200);
      assert.equal(result.body, '<html><body>Arrived</body></html>');
      assert.deepEqual(seenPaths, [
        'redirect.example/start',
        'www.redirect.example/step2',
        'www.redirect.example/final?ok=1',
      ]);
    },
  );
});

test('fetchHttpUrl enforces configurable maxRedirects and returns redirect_limit', async () => {
  let hop = 0;

  await withLocalServer(
    (_req, res) => {
      hop += 1;
      res.writeHead(302, { Location: `/hop-${hop}` });
      res.end();
    },
    async ({ createServerDeps }) => {
      const result = await fetchHttpUrl('https://chain.example/hop-0', {
        maxRedirects: 2,
        deps: createServerDeps(),
      });

      assert.equal(result.ok, false);
      assert.equal(result.reason, 'redirect_limit');
      assert.equal(result.httpStatus, 302);
      assert.equal(hop, 3);
    },
  );
});

test('fetchHttpUrl detects redirect_loop and returns redirect_loop', async () => {
  await withLocalServer(
    (req, res) => {
      const next = req.url === '/a' ? '/b' : '/a';
      res.writeHead(302, { Location: next });
      res.end();
    },
    async ({ createServerDeps }) => {
      const result = await fetchHttpUrl('https://loop.example/a', {
        deps: createServerDeps(),
      });

      assert.equal(result.ok, false);
      assert.equal(result.reason, 'redirect_loop');
      assert.equal(result.httpStatus, 302);
    },
  );
});

test('fetchHttpUrl requireHtmlContentType: true accepts text/html and application/xhtml+xml case-insensitively before semicolon', async () => {
  const headersByPath = {
    '/html': 'TEXT/HTML; charset=UTF-8',
    '/xhtml': 'Application/XHTML+XML;charset=utf-8',
    '/bare': 'text/html',
  };

  await withLocalServer(
    (req, res) => {
      res.writeHead(200, { 'Content-Type': headersByPath[req.url] });
      res.end('<html><body>ok</body></html>');
    },
    async ({ createServerDeps }) => {
      for (const path of Object.keys(headersByPath)) {
        const result = await fetchHttpUrl(`https://html-ct.example${path}`, {
          requireHtmlContentType: true,
          deps: createServerDeps(),
        });
        assert.equal(result.ok, true, `expected ok for ${path}`);
        assert.equal(result.contentType, headersByPath[path]);
      }
    },
  );
});

test('fetchHttpUrl requireHtmlContentType: true rejects non-HTML Content-Type with non_html_content_type', async () => {
  const rejectedTypes = ['application/pdf', 'application/json; charset=utf-8', 'text/plain'];

  await withLocalServer(
    (req, res) => {
      const idx = Number.parseInt(req.url.slice(1), 10);
      res.writeHead(200, { 'Content-Type': rejectedTypes[idx] });
      res.end('not html payload');
    },
    async ({ createServerDeps }) => {
      for (let i = 0; i < rejectedTypes.length; i += 1) {
        const result = await fetchHttpUrl(`https://non-html.example/${i}`, {
          requireHtmlContentType: true,
          deps: createServerDeps(),
        });
        assert.equal(result.ok, false);
        assert.equal(result.reason, 'non_html_content_type');
        assert.equal(result.httpStatus, 200);
        assert.equal(result.contentType, rejectedTypes[i]);
        assert.equal(result.finalUrl, `https://non-html.example/${i}`);
      }
    },
  );
});

test('fetchHttpUrl requireHtmlContentType: true rejects missing Content-Type header', async () => {
  const result = await fetchHttpUrl('https://missing-ct.example/', {
    requireHtmlContentType: true,
    deps: {
      dnsLookup: PUBLIC_DNS,
      request: createFakeRequest((_url, _options, _req, onResponse) => {
        const res = createFakeResponse(200, {});
        onResponse(res);
        res.end('<html><body>no header</body></html>');
      }),
    },
  });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'non_html_content_type');
  assert.equal(result.httpStatus, 200);
  assert.equal(result.contentType, null);
});

test('fetchHttpUrl requireHtmlContentType: false (and default) allows missing Content-Type header', async () => {
  const result = await fetchHttpUrl('https://headerless.example/', {
    requireHtmlContentType: false,
    deps: {
      dnsLookup: PUBLIC_DNS,
      request: createFakeRequest((_url, _options, _req, onResponse) => {
        const res = createFakeResponse(200, {});
        onResponse(res);
        res.end('<html><title>Headerless</title></html>');
      }),
    },
  });

  assert.equal(result.ok, true);
  assert.equal(result.contentType, null);
  assert.equal(result.body, '<html><title>Headerless</title></html>');
});

test('fetchHttpUrl evaluates beforeHop before DNS or request on the initial URL', async () => {
  let dnsCalls = 0;
  let reqCalls = 0;
  const seenUrls = [];

  const result = await fetchHttpUrl('https://blocked-by-hook.example/page', {
    beforeHop: (url) => {
      seenUrls.push(url.href);
      return { stop: true, reason: 'social_or_directory' };
    },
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

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'before_hop_stopped');
  assert.equal(result.stopReason, 'social_or_directory');
  assert.equal(result.finalUrl, 'https://blocked-by-hook.example/page');
  assert.deepEqual(seenUrls, ['https://blocked-by-hook.example/page']);
  assert.equal(dnsCalls, 0);
  assert.equal(reqCalls, 0);
});

test('fetchHttpUrl evaluates beforeHop before DNS or request on redirect hops', async () => {
  const dnsHosts = [];
  const requestedHosts = [];

  const result = await fetchHttpUrl('https://start.example/', {
    beforeHop: (url) =>
      url.hostname === 'stop-here.example'
        ? { stop: true, reason: 'custom_redirect_stop' }
        : undefined,
    deps: {
      dnsLookup: async (host) => {
        dnsHosts.push(host);
        return [{ address: '93.184.216.34', family: 4 }];
      },
      request: createFakeRequest((url, _options, _req, onResponse) => {
        requestedHosts.push(url.hostname);
        const res = createFakeResponse(302, { location: 'https://stop-here.example/target' });
        onResponse(res);
        res.end();
      }),
    },
  });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'before_hop_stopped');
  assert.equal(result.stopReason, 'custom_redirect_stop');
  assert.equal(result.finalUrl, 'https://stop-here.example/target');
  assert.deepEqual(dnsHosts, ['start.example']);
  assert.deepEqual(requestedHosts, ['start.example']);
});

test('fetchHttpUrl blocks private/loopback IP literals and DNS-resolved private IPs with ssrf_blocked', async () => {
  let reqCalls = 0;

  for (const literalUrl of ['http://127.0.0.1/', 'http://[::1]/', 'http://[::ffff:127.0.0.1]/']) {
    const result = await fetchHttpUrl(literalUrl, {
      deps: {
        dnsLookup: PUBLIC_DNS,
        request: createFakeRequest(() => {
          reqCalls += 1;
        }),
      },
    });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'ssrf_blocked', `expected ssrf_blocked for ${literalUrl}`);
  }

  for (const ip of ['127.0.0.1', '10.0.0.1', '169.254.169.254', '::1']) {
    const result = await fetchHttpUrl('https://private-dns.example/', {
      deps: {
        dnsLookup: async () => [{ address: ip, family: ip.includes(':') ? 6 : 4 }],
        request: createFakeRequest(() => {
          reqCalls += 1;
        }),
      },
    });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'ssrf_blocked', `expected ssrf_blocked for DNS ${ip}`);
  }

  assert.equal(reqCalls, 0);
});

test('fetchHttpUrl blocks redirect hop resolving to private/loopback IP with ssrf_blocked', async () => {
  const requestedHosts = [];

  const result = await fetchHttpUrl('https://public-entry.example/', {
    deps: {
      dnsLookup: async (host) =>
        host === 'public-entry.example'
          ? [{ address: '93.184.216.34', family: 4 }]
          : [{ address: '127.0.0.1', family: 4 }],
      request: createFakeRequest((url, _options, _req, onResponse) => {
        requestedHosts.push(url.hostname);
        const res = createFakeResponse(302, { location: 'http://loopback.example/admin' });
        onResponse(res);
        res.end();
      }),
    },
  });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'ssrf_blocked');
  assert.deepEqual(requestedHosts, ['public-entry.example']);
});

test('fetchHttpUrl returns structured http_status failure for non-2xx responses', async () => {
  await withLocalServer(
    (req, res) => {
      const code = req.url === '/404' ? 404 : 503;
      res.writeHead(code, { 'Content-Type': 'text/html' });
      res.end('error');
    },
    async ({ createServerDeps }) => {
      const notFound = await fetchHttpUrl('https://status.example/404', {
        deps: createServerDeps(),
      });
      assert.equal(notFound.ok, false);
      assert.equal(notFound.reason, 'http_status');
      assert.equal(notFound.httpStatus, 404);

      const unavailable = await fetchHttpUrl('https://status.example/503', {
        deps: createServerDeps(),
      });
      assert.equal(unavailable.ok, false);
      assert.equal(unavailable.reason, 'http_status');
      assert.equal(unavailable.httpStatus, 503);
    },
  );
});

test('fetchHttpUrl returns dns_not_found when DNS lookup throws ENOTFOUND', async () => {
  const result = await fetchHttpUrl('https://nonexistent.example/', {
    deps: {
      dnsLookup: async () => {
        const err = new Error('ENOTFOUND');
        err.code = 'ENOTFOUND';
        throw err;
      },
      request: createFakeRequest(() => {
        throw new Error('should not be called');
      }),
    },
  });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'dns_not_found');
  assert.equal(result.httpStatus, null);
});

test('fetchHttpUrl rejects invalid or non-http(s) URLs with invalid_url before DNS or network', async () => {
  let dnsCalls = 0;
  let reqCalls = 0;

  for (const badUrl of ['ftp://example.com/a', 'file:///etc/passwd', 'not a url']) {
    const result = await fetchHttpUrl(badUrl, {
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
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'invalid_url');
    assert.equal(result.httpStatus, null);
  }

  assert.equal(dnsCalls, 0);
  assert.equal(reqCalls, 0);
});
