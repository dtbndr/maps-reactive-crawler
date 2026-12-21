import assert from 'node:assert/strict';
import test from 'node:test';

import {
  DEFAULT_CLEAN_TEXT_MAX_CHARS,
  classifyHarvestPage,
  detectJsShell,
  extractAndScoreSubpageLinks,
  extractCleanText,
  extractPageMetadata,
} from '../dist/website-harvest-html.js';

function makeOkFetch(overrides = {}) {
  return {
    ok: true,
    finalUrl: 'https://example.com/',
    httpStatus: 200,
    contentType: 'text/html; charset=utf-8',
    body: '<html><head><title>Example Clinic</title></head><body><main><p>' +
      'Welcome to Example Clinic in Austin, TX. We offer comprehensive family care, ' +
      'preventive checkups, same-day urgent visits, and personalized wellness plans ' +
      'for patients of all ages across Central Texas.' +
      '</p></main></body></html>',
    truncated: false,
    ...overrides,
  };
}

function makeFailedFetch(reason, overrides = {}) {
  return {
    ok: false,
    reason,
    httpStatus: null,
    contentType: null,
    finalUrl: null,
    ...overrides,
  };
}

// --- extractCleanText ---

test('extractCleanText removes script, style, noscript, svg, template and collapses whitespace', () => {
  const html = `
    <!doctype html>
    <html>
      <head>
        <title>Acme Bakery</title>
        <style>.hero { color: red; }</style>
        <script>console.log('ignored script');</script>
      </head>
      <body>
        <noscript>Please enable JavaScript</noscript>
        <svg viewBox="0 0 10 10"><title>SVG Title</title><text>SVG Text</text></svg>
        <template><div>Hidden template text</div></template>
        <header><h1>Acme   Bakery &amp; Cafe</h1></header>
        <main>
          <p>Fresh sourdough</p>
          <p>baked   daily<br>in Portland.</p>
        </main>
      </body>
    </html>
  `;

  const text = extractCleanText(html);
  assert.equal(text, 'Acme Bakery Acme Bakery & Cafe Fresh sourdough baked daily in Portland.');
});

test('extractCleanText truncates output to 5,000 chars by default and supports custom maxChars', () => {
  const longWord = 'a'.repeat(6_200);
  const html = `<html><body><p>${longWord}</p></body></html>`;

  const defaultText = extractCleanText(html);
  assert.equal(DEFAULT_CLEAN_TEXT_MAX_CHARS, 5_000);
  assert.equal(defaultText.length, 5_000);

  const customText = extractCleanText(html, { maxChars: 120 });
  assert.equal(customText.length, 120);
});

// --- extractPageMetadata ---

test('extractPageMetadata extracts title and meta name="description"', () => {
  const html = `
    <html>
      <head>
        <title>  Sunrise   Dental &amp; Orthodontics  </title>
        <meta name="DESCRIPTION" content="  Family dental care   in Seattle.  " />
        <meta property="og:description" content="Fallback OG description" />
      </head>
      <body><p>Hello</p></body>
    </html>
  `;

  assert.deepEqual(extractPageMetadata(html), {
    title: 'Sunrise Dental & Orthodontics',
    metaDescription: 'Family dental care in Seattle.',
  });
});

test('extractPageMetadata falls back to meta property="og:description" and returns nulls when absent', () => {
  const ogOnlyHtml = `
    <html>
      <head>
        <title>Roastery</title>
        <meta property="OG:DESCRIPTION" content="Small-batch coffee roasters." />
      </head>
      <body></body>
    </html>
  `;
  assert.deepEqual(extractPageMetadata(ogOnlyHtml), {
    title: 'Roastery',
    metaDescription: 'Small-batch coffee roasters.',
  });

  const emptyHtml = '<html><head></head><body><p>No head tags</p></body></html>';
  assert.deepEqual(extractPageMetadata(emptyHtml), {
    title: null,
    metaDescription: null,
  });
});

// --- detectJsShell ---

test('detectJsShell returns true for sparse HTML with SPA root/app/__next/__NEXT_DATA__/__NUXT__ markers', () => {
  const shells = [
    '<html><body><div id="root"></div><script src="/bundle.js"></script></body></html>',
    '<html><body><div id="app">Loading...</div></body></html>',
    '<html><body><div id="__next"></div></body></html>',
    '<html><body><script id="__NEXT_DATA__" type="application/json">{}</script></body></html>',
    '<html><body><script>window.__NUXT__={};</script></body></html>',
    '<html><body><noscript>You need to enable JavaScript to run this app.</noscript></body></html>',
    '<html><body><noscript>Please ENABLE JS in your browser.</noscript></body></html>',
  ];

  for (const html of shells) {
    assert.equal(detectJsShell(html), true, `Expected JS shell detection for: ${html}`);
  }
});

test('detectJsShell returns false for rich SSR page with __NEXT_DATA__ and >= 200 cleanText chars', () => {
  const sparseShell =
    '<html><body><div id="__next"></div><script id="__NEXT_DATA__">{}</script></body></html>';
  assert.equal(detectJsShell(sparseShell), true);

  const richBody =
    'Harbor Plumbing & Heating has served greater Boston homeowners for over twenty-five years ' +
    'with licensed emergency pipe repair, water heater replacement, radiant floor heating, ' +
    'drain cleaning, and annual boiler inspections backed by transparent upfront pricing.';
  assert.ok(richBody.length >= 200);
  const ssrHtml = `<html><body><div id="__next"><main><p>${richBody}</p></main></div><script id="__NEXT_DATA__">{"page":"/"}</script></body></html>`;

  assert.equal(detectJsShell(ssrHtml), false);
});

test('detectJsShell returns true for script-driven empty-body pages without standard SPA markers', () => {
  const emptyBodyWithMetaAndScript =
    '<html><head><meta name="description" content="Local HVAC services."><script src="https://www.googletagmanager.com/gtm.js?id=GTM-TEST"></script></head><body><div id="custom-mount"></div></body></html>';
  assert.equal(detectJsShell(emptyBodyWithMetaAndScript), true);
  assert.deepEqual(classifyHarvestPage(makeOkFetch({ body: emptyBodyWithMetaAndScript })), {
    status: 'js_shell',
    errorReason: 'js_shell',
  });

  const titledEmptyBodyCustomMount =
    '<html><head><title>Acme HVAC</title></head><body><app-root></app-root><script src="/main.js"></script></body></html>';
  assert.equal(detectJsShell(titledEmptyBodyCustomMount), true);
});

test('detectJsShell returns false for scriptless empty pages, JSON-LD-only empty pages, and short non-empty body pages', () => {
  assert.equal(
    detectJsShell('<html><head><title>Blank</title></head><body></body></html>'),
    false,
  );
  assert.equal(
    detectJsShell(
      '<html><head><script type="application/ld+json">{"@type":"Organization"}</script></head><body></body></html>',
    ),
    false,
  );
  assert.equal(
    detectJsShell(
      '<html><head><script type="application/ld+json; charset=utf-8">{"@type":"LocalBusiness"}</script></head><body></body></html>',
    ),
    false,
  );

  const shortNonEmptyBody =
    '<html><head><title>Contact</title><script src="https://www.googletagmanager.com/gtm.js?id=GTM-TEST"></script></head><body><h1>Call 555-0100</h1></body></html>';
  assert.equal(detectJsShell(shortNonEmptyBody), false);
  assert.deepEqual(classifyHarvestPage(makeOkFetch({ body: shortNonEmptyBody })), {
    status: 'ok',
    errorReason: null,
  });
});

// --- classifyHarvestPage ---

test('classifyHarvestPage classifies clean 2xx HTML as ok', () => {
  const classification = classifyHarvestPage(makeOkFetch());
  assert.deepEqual(classification, {
    status: 'ok',
    errorReason: null,
  });
});

test('classifyHarvestPage classifies HTTP 401/403/429/503 and WAF challenges as blocked', () => {
  for (const httpStatus of [401, 403, 429, 503]) {
    assert.deepEqual(
      classifyHarvestPage(makeFailedFetch('http_status', { httpStatus })),
      { status: 'blocked', errorReason: `http_${httpStatus}` },
    );
  }

  const wafFetch = makeOkFetch({
    body: '<html><head><title>Just a moment...</title></head><body><div class="cf-browser-verification">Checking your browser</div></body></html>',
  });
  assert.deepEqual(classifyHarvestPage(wafFetch), {
    status: 'blocked',
    errorReason: 'waf_challenge',
  });
});

test('classifyHarvestPage classifies sparse SPA shell HTML as js_shell', () => {
  const spaFetch = makeOkFetch({
    body: '<html><head><title>App</title></head><body><div id="root"></div><script src="/app.js"></script></body></html>',
  });
  assert.deepEqual(classifyHarvestPage(spaFetch), {
    status: 'js_shell',
    errorReason: 'js_shell',
  });
});

test('classifyHarvestPage classifies transport, SSRF, redirect, non-HTML, parked, and other non-2xx as fetch_error', () => {
  assert.deepEqual(classifyHarvestPage(makeFailedFetch('dns_not_found')), {
    status: 'fetch_error',
    errorReason: 'dns_not_found',
  });
  assert.deepEqual(classifyHarvestPage(makeFailedFetch('tls_error')), {
    status: 'fetch_error',
    errorReason: 'tls_error',
  });
  assert.deepEqual(classifyHarvestPage(makeFailedFetch('timeout')), {
    status: 'fetch_error',
    errorReason: 'timeout',
  });
  assert.deepEqual(classifyHarvestPage(makeFailedFetch('ssrf_blocked')), {
    status: 'fetch_error',
    errorReason: 'ssrf_blocked',
  });
  assert.deepEqual(classifyHarvestPage(makeFailedFetch('redirect_loop')), {
    status: 'fetch_error',
    errorReason: 'redirect_loop',
  });
  assert.deepEqual(classifyHarvestPage(makeFailedFetch('redirect_limit')), {
    status: 'fetch_error',
    errorReason: 'redirect_limit',
  });
  assert.deepEqual(classifyHarvestPage(makeFailedFetch('non_html_content_type')), {
    status: 'fetch_error',
    errorReason: 'non_html_content_type',
  });
  assert.deepEqual(classifyHarvestPage(makeFailedFetch('http_status', { httpStatus: 404 })), {
    status: 'fetch_error',
    errorReason: 'http_404',
  });

  const nonHtmlOkFetch = makeOkFetch({
    contentType: 'application/pdf',
    body: '%PDF-1.7',
  });
  assert.deepEqual(classifyHarvestPage(nonHtmlOkFetch), {
    status: 'fetch_error',
    errorReason: 'non_html_content_type',
  });

  const parkedFetch = makeOkFetch({
    body: '<html><head><title>example.com is for sale</title></head><body><p>Buy this domain today via Sedo domain parking.</p></body></html>',
  });
  assert.deepEqual(classifyHarvestPage(parkedFetch), {
    status: 'fetch_error',
    errorReason: 'parked_page',
  });
});

// --- extractAndScoreSubpageLinks ---

test('extractAndScoreSubpageLinks enforces same-origin with www and 80/443 equivalence and canonicalizes origin', () => {
  const html = `
    <html><body>
      <nav>
        <a href="http://example.com/contact/">Contact Us</a>
        <a href="https://example.com/about">About</a>
        <a href="https://other.example.com/services">Subdomain Services</a>
        <a href="https://external.org/contact">External Contact</a>
        <a href="https://www.example.com:8443/pricing">Different Port Pricing</a>
        <a href="mailto:hello@example.com">Email</a>
        <a href="tel:+15551234567">Call</a>
        <a href="javascript:void(0)">JS</a>
      </nav>
    </body></html>
  `;

  const links = extractAndScoreSubpageLinks(html, 'https://www.example.com/');
  assert.deepEqual(
    links.map((link) => ({ url: link.url, bucket: link.bucket })),
    [
      { url: 'https://www.example.com/about', bucket: 'prospect' },
      { url: 'https://www.example.com/contact', bucket: 'contact' },
    ],
  );
});

test('extractAndScoreSubpageLinks normalizes URLs, strips tracking params, preserves semantic query params, and excludes homepage self-links', () => {
  const html = `
    <html><body>
      <nav>
        <a href="https://user:pass@example.com/?utm_source=nav#top">Contact Home</a>
        <a href="/#contact">Home Anchor</a>
        <a href="/?page_id=161&utm_source=google&gclid=abc&fbclid=def&msclkid=ghi&mc_cid=1&mc_eid=2#form">Contact Us</a>
        <a href="/services/?utm_medium=email&plan=pro">Services</a>
      </nav>
    </body></html>
  `;

  const links = extractAndScoreSubpageLinks(html, 'https://example.com/');
  assert.deepEqual(
    links.map((link) => link.url),
    [
      'https://example.com/?page_id=161',
      'https://example.com/services?plan=pro',
    ],
  );
});

test('extractAndScoreSubpageLinks filters static assets, CMS paths, and negative path/token matches', () => {
  const html = `
    <html><body>
      <nav>
        <a href="/contact">Contact</a>
        <a href="/contact.pdf">Contact PDF</a>
        <a href="/menu.jpg">Menu Image</a>
        <a href="/assets/services.js">Services JS</a>
        <a href="/wp-content/uploads/pricing">WP Upload Pricing</a>
        <a href="/wp-includes/about">WP Includes</a>
        <a href="/static/contact">Static Contact</a>
        <a href="/media/gallery">Media Gallery</a>
        <a href="/cdn-cgi/l/email-protection">Cloudflare</a>
        <a href="/xmlrpc.php">XMLRPC</a>
        <a href="/privacy-policy">Privacy Policy</a>
        <a href="/terms-of-service">Terms</a>
        <a href="/cookie-policy">Cookie Policy</a>
        <a href="/login">Login</a>
        <a href="/signin">Sign In</a>
        <a href="/signup">Sign Up</a>
        <a href="/register">Register</a>
        <a href="/cart">Cart</a>
        <a href="/checkout">Checkout</a>
        <a href="/account">Account</a>
        <a href="/tag/services">Tag Services</a>
        <a href="/category/menu">Category Menu</a>
        <a href="/author/team">Author Team</a>
        <a href="/blog/about-us">Blog About</a>
        <a href="/feed">Feed</a>
        <a href="/wp-admin/settings">WP Admin</a>
      </nav>
    </body></html>
  `;

  const links = extractAndScoreSubpageLinks(html, 'https://example.com/');
  assert.deepEqual(
    links.map((link) => link.url),
    ['https://example.com/contact'],
  );
});

test('extractAndScoreSubpageLinks captures containerHint, omits nearbyText in nav/footer, and caps nearbyText at 180 chars', () => {
  const longContext = 'Schedule your dental appointment today. ' + 'Detailed clinic info. '.repeat(12);
  const html = `
    <html><body>
      <header><nav><a href="/contact">Contact</a> Nav noise text</nav></header>
      <main>
        <div><a href="/p1">${'Details'}</a> ${longContext}</div>
      </main>
      <section>
        <p><a href="/services">Services</a> Full service catalog</p>
      </section>
      <footer>
        <p><a href="/about">About</a> Footer copyright text</p>
      </footer>
    </body></html>
  `;

  const links = extractAndScoreSubpageLinks(html, 'https://example.com/');
  const byUrl = new Map(links.map((l) => [l.url, l]));

  assert.equal(byUrl.get('https://example.com/contact')?.containerHint, 'nav');
  assert.equal(byUrl.get('https://example.com/contact')?.nearbyText, '');

  const mainLink = byUrl.get('https://example.com/p1');
  assert.ok(mainLink, 'Expected /p1 to match via nearbyText "appointment"');
  assert.equal(mainLink.containerHint, 'main');
  assert.equal(mainLink.bucket, 'contact');
  assert.ok(mainLink.nearbyText.length > 0 && mainLink.nearbyText.length <= 180);

  const sectionLink = byUrl.get('https://example.com/services');
  assert.equal(sectionLink?.containerHint, 'section');
  assert.ok(sectionLink?.nearbyText.includes('Full service catalog'));

  const footerLink = byUrl.get('https://example.com/about');
  assert.equal(footerLink?.containerHint, 'footer');
  assert.equal(footerLink?.nearbyText, '');
});

test('extractAndScoreSubpageLinks scores buckets, penalizes non-contact footer links, dedupes keeping highest score, enforces bucket caps and deterministic ordering, and caps to maxPagesPerSite - 1', () => {
  const html = `
    <html><body>
      <header>
        <a href="/contact">Contact</a>
        <a href="/locations">Locations</a>
        <a href="/book">Book</a>
        <a href="/about">About</a>
        <a href="/team">Team</a>
        <a href="/careers">Careers</a>
        <a href="/services">Services</a>
        <a href="/pricing">Pricing</a>
        <a href="/menu">Menu</a>
        <a href="/unrelated-page">Random</a>
      </header>
      <footer>
        <a href="/contact">Contact</a>
        <a href="/about">About</a>
        <a href="/faq">FAQ</a>
      </footer>
    </body></html>
  `;

  // Default maxPagesPerSite = 6 -> up to 5 subpages, max 2 per bucket.
  const links = extractAndScoreSubpageLinks(html, 'https://example.com/');
  assert.equal(links.length, 5);

  // Unrelated link must be dropped (score <= 0).
  assert.equal(links.some((l) => l.url.endsWith('/unrelated-page')), false);

  // Deduped /contact must keep the higher header score (4) over footer score (3).
  const contact = links.find((l) => l.url === 'https://example.com/contact');
  assert.ok(contact);
  assert.equal(contact.score, 4);
  assert.equal(contact.containerHint, 'header');

  // Bucket caps: at most 2 per bucket.
  const bucketCounts = { contact: 0, prospect: 0, offering: 0 };
  for (const link of links) {
    bucketCounts[link.bucket] += 1;
  }
  assert.ok(bucketCounts.contact <= 2);
  assert.ok(bucketCounts.prospect <= 2);
  assert.ok(bucketCounts.offering <= 2);

  // Deterministic tie-break: score desc -> url length asc -> lexical url.
  // All header 1-token matches have score = 4:
  // /book (len 24, contact), /menu (len 24, offering), /team (len 24, prospect),
  // /about (len 25, prospect), /contact (len 27, contact)
  assert.deepEqual(
    links.map((l) => l.url),
    [
      'https://example.com/book',
      'https://example.com/menu',
      'https://example.com/team',
      'https://example.com/about',
      'https://example.com/contact',
    ],
  );

  // Custom maxPagesPerSite = 3 -> up to 2 subpages.
  const capped = extractAndScoreSubpageLinks(html, 'https://example.com/', { maxPagesPerSite: 3 });
  assert.equal(capped.length, 2);

  // Verify footer penalty: footer non-contact (/faq, score 3-1=2) < footer contact (/contact-footer, score 3)
  const footerOnlyHtml = `
    <html><body>
      <footer>
        <a href="/faq">FAQ</a>
        <a href="/contact-us">Contact</a>
      </footer>
    </body></html>
  `;
  const footerLinks = extractAndScoreSubpageLinks(footerOnlyHtml, 'https://example.com/');
  assert.deepEqual(
    footerLinks.map((l) => ({ url: l.url, bucket: l.bucket, score: l.score })),
    [
      { url: 'https://example.com/contact-us', bucket: 'contact', score: 3 },
      { url: 'https://example.com/faq', bucket: 'prospect', score: 2 },
    ],
  );
});

test('extractAndScoreSubpageLinks ignores bucket keywords in the homepage hostname when scoring links', () => {
  const html = `
    <html><body>
      <nav>
        <a href="/unrelated">Random</a>
        <a href="/about">About</a>
        <a href="/team">Team</a>
        <a href="/contact">Contact</a>
      </nav>
    </body></html>
  `;

  const links = extractAndScoreSubpageLinks(html, 'https://acme-support.com/');
  assert.deepEqual(
    links.map((l) => ({ url: l.url, bucket: l.bucket, score: l.score })),
    [
      { url: 'https://acme-support.com/team', bucket: 'prospect', score: 4 },
      { url: 'https://acme-support.com/about', bucket: 'prospect', score: 4 },
      { url: 'https://acme-support.com/contact', bucket: 'contact', score: 4 },
    ],
  );
});

test('detectJsShell does not match across separate noscript blocks separated by script type="text/javascript"', () => {
  const conciseValidHtml = `
    <html>
      <head><title>Contact</title></head>
      <body>
        <noscript><iframe src="https://www.googletagmanager.com/ns.html?id=GTM-123"></iframe></noscript>
        <script type="text/javascript">window.init = true;</script>
        <noscript><img src="/logo.png" alt="Logo" /></noscript>
        <main><p>Call us at 555-0100 or visit 123 Main St.</p></main>
      </body>
    </html>
  `;
  assert.ok(extractCleanText(conciseValidHtml).length < 200);
  assert.equal(detectJsShell(conciseValidHtml), false);
  assert.deepEqual(classifyHarvestPage(makeOkFetch({ body: conciseValidHtml })), {
    status: 'ok',
    errorReason: null,
  });

  // Positive control: a single noscript block mentioning JavaScript still triggers js_shell.
  const realNoscriptShell =
    '<html><body><noscript>Please enable JavaScript to continue.</noscript></body></html>';
  assert.equal(detectJsShell(realNoscriptShell), true);
});
