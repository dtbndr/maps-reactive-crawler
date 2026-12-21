import assert from 'node:assert/strict';
import test from 'node:test';

import {
  DEFAULT_MAX_JSONLD_NODES,
  aggregateSiteSignals,
  extractPageSignals,
} from '../dist/website-harvest-signals.js';

// --- Raw HTML pass: mailto: and tel: links ---

test('extractPageSignals extracts and normalizes mailto: and tel: links from raw HTML', () => {
  const html = `
    <html><body>
      <a href="MAILTO:Hello@AcmeDental.com?subject=Booking">Email Us</a>
      <a href="mailto:frontdesk@acmedental.com, noreply@acmedental.com">Desk</a>
      <a href="tel:+1%20(512)%20555-0199;ext=101">Call Main</a>
      <a href="TEL:512-555-0142">Call Alt</a>
    </body></html>
  `;

  const signals = extractPageSignals({
    html,
    cleanText: 'Email Us Desk Call Main Call Alt',
    pageUrl: 'https://www.acmedental.com/contact',
  });

  assert.deepEqual(signals.emails, ['frontdesk@acmedental.com', 'hello@acmedental.com']);
  assert.deepEqual(signals.phones, ['+1 (512) 555-0199', '512-555-0142']);
});

// --- Raw HTML pass: JSON-LD parsing ---

test('extractPageSignals parses JSON-LD single object, array, and @graph, tolerates malformed JSON, and matches SMB subtypes and fallback nodes', () => {
  const html = `
    <html><head>
      <script type="application/ld+json">{ invalid json here !!!</script>
      <script type="application/ld+json">
        {
          "@context": "https://schema.org",
          "@type": "Dentist",
          "name": "Acme Dental Studio",
          "email": "mailto:care@acmedental.com",
          "telephone": "+1-512-555-0100",
          "address": {
            "@type": "PostalAddress",
            "streetAddress": "100 Main St",
            "addressLocality": "Austin",
            "addressRegion": "TX",
            "postalCode": "78701",
            "addressCountry": "US"
          },
          "sameAs": [
            "https://www.facebook.com/acmedental",
            "https://instagram.com/acmedental/"
          ]
        }
      </script>
      <script type="application/ld+json; charset=utf-8">
        [
          {
            "@type": "WebPage",
            "name": "Contact Page",
            "telephone": "+1-512-555-9999"
          },
          {
            "@type": "CustomClinicEntity",
            "name": "Acme Fallback Clinic",
            "email": "fallback@acmedental.com",
            "address": "200 Oak Ave, Austin, TX"
          }
        ]
      </script>
      <script type="application/ld+json">
        {
          "@context": "https://schema.org",
          "@graph": [
            {
              "@type": "BreadcrumbList",
              "name": "Breadcrumbs"
            },
            {
              "@type": "Organization",
              "name": "Acme Dental Group",
              "sameAs": "https://www.linkedin.com/company/acme-dental"
            },
            {
              "@type": ["LocalBusiness", "MedicalClinic"],
              "name": "Acme North Branch",
              "telephone": "512-555-0101"
            }
          ]
        }
      </script>
    </head><body><p>Welcome</p></body></html>
  `;

  const signals = extractPageSignals({
    html,
    cleanText: 'Welcome',
    pageUrl: 'https://www.acmedental.com/',
  });

  assert.equal(DEFAULT_MAX_JSONLD_NODES, 5);
  assert.deepEqual(signals.jsonLd, [
    {
      types: ['Dentist'],
      name: 'Acme Dental Studio',
      email: 'care@acmedental.com',
      telephone: '+1-512-555-0100',
      address: '100 Main St, Austin, TX, 78701, US',
      sameAs: [
        'https://www.facebook.com/acmedental',
        'https://instagram.com/acmedental/',
      ],
    },
    {
      types: ['CustomClinicEntity'],
      name: 'Acme Fallback Clinic',
      email: 'fallback@acmedental.com',
      telephone: null,
      address: '200 Oak Ave, Austin, TX',
      sameAs: [],
    },
    {
      types: ['Organization'],
      name: 'Acme Dental Group',
      email: null,
      telephone: null,
      address: null,
      sameAs: ['https://www.linkedin.com/company/acme-dental'],
    },
    {
      types: ['LocalBusiness', 'MedicalClinic'],
      name: 'Acme North Branch',
      email: null,
      telephone: '512-555-0101',
      address: null,
      sameAs: [],
    },
  ]);

  // JSON-LD emails, phones, and sameAs socials should also populate top-level signals
  assert.deepEqual(signals.emails, ['care@acmedental.com', 'fallback@acmedental.com']);
  assert.deepEqual(signals.phones, ['+1-512-555-0100', '512-555-0101']);
  assert.deepEqual(signals.socials, [
    'https://www.facebook.com/acmedental',
    'https://www.instagram.com/acmedental',
    'https://www.linkedin.com/company/acme-dental',
  ]);
});

test('extractPageSignals caps JSON-LD summaries at 5 nodes per page', () => {
  const nodes = Array.from({ length: 8 }, (_, idx) => ({
    '@type': 'Restaurant',
    name: `Branch ${idx + 1}`,
  }));
  const html = `<html><head><script type="application/ld+json">${JSON.stringify(nodes)}</script></head><body></body></html>`;

  const signals = extractPageSignals({
    html,
    cleanText: '',
    pageUrl: 'https://example-bistro.com/',
  });

  assert.equal(signals.jsonLd.length, 5);
  assert.deepEqual(
    signals.jsonLd.map((node) => node.name),
    ['Branch 1', 'Branch 2', 'Branch 3', 'Branch 4', 'Branch 5'],
  );
});

// --- Raw HTML pass: social profile extraction & normalization ---

test('extractPageSignals extracts and normalizes social profiles, unwraps Facebook redirectors, and rejects share/post/reel/status/intent URLs', () => {
  const html = `
    <html><body>
      <a href="https://l.facebook.com/l.php?u=https%3A%2F%2Fwww.instagram.com%2Facmebakery%2F%3Figsh%3D123">IG via FB</a>
      <a href="https://lm.facebook.com/l.php?u=https%3A%2F%2Fm.facebook.com%2Facmebakery%2F%3Fref%3Dpage">FB via LM</a>
      <a href="https://twitter.com/AcmeBakery?s=20">Twitter</a>
      <a href="https://x.com/acmebakery/">X Duplicate</a>
      <a href="https://uk.linkedin.com/company/acme-bakery/?trk=footer">LinkedIn</a>
      <a href="https://m.youtube.com/@acmebakery?si=abc">YouTube</a>
      <a href="https://www.tiktok.com/@acmebakery/">TikTok</a>
      <a href="https://www.pinterest.com/acmebakery/">Pinterest</a>

      <!-- Rejected non-profile URLs -->
      <a href="https://www.facebook.com/acmebakery/posts/12345">FB Post</a>
      <a href="https://www.facebook.com/reel/98765">FB Reel</a>
      <a href="https://www.instagram.com/reels/abc123/">IG Reels</a>
      <a href="https://www.instagram.com/stories/acmebakery/111/">IG Story</a>
      <a href="https://www.facebook.com/sharer.php?u=https://acmebakery.com">FB Sharer</a>
      <a href="https://www.linkedin.com/shareArticle?mini=true">LI Share</a>
      <a href="https://www.facebook.com/share/p/123">FB Share</a>
      <a href="https://www.instagram.com/p/CxYz123/">IG Post</a>
      <a href="https://x.com/acmebakery/status/1234567890">X Status</a>
      <a href="https://twitter.com/intent/tweet?text=hi">X Intent</a>
      <a href="https://www.facebook.com/">FB Root</a>
    </body></html>
  `;

  const signals = extractPageSignals({
    html,
    cleanText: '',
    pageUrl: 'https://acmebakery.com/',
  });

  assert.deepEqual(signals.socials, [
    'https://www.facebook.com/acmebakery',
    'https://www.instagram.com/acmebakery',
    'https://www.linkedin.com/company/acme-bakery',
    'https://www.pinterest.com/acmebakery',
    'https://www.tiktok.com/@acmebakery',
    'https://www.youtube.com/@acmebakery',
    'https://x.com/acmebakery',
  ]);
});

// --- Raw HTML pass: tech fingerprints ---

test('extractPageSignals detects all 18 ad/tracking/booking/CMS tech fingerprints deterministically', () => {
  const html = `
    <html>
      <head>
        <meta name="generator" content="WordPress 6.6" />
        <script src="https://www.googletagmanager.com/gtm.js?id=GTM-ABC1234"></script>
        <script src="https://www.googletagmanager.com/gtag/js?id=G-9XYZ1234AB"></script>
        <script>
          gtag('config', 'AW-123456789');
          fbq('init', '999888777');
        </script>
        <script src="https://cdn.callrail.com/companies/12345/swap.js"></script>
        <script src="https://cdn.shopify.com/s/files/theme.js"></script>
        <script src="https://static.wixstatic.com/media/hero.js"></script>
        <script src="https://static1.squarespace.com/static/site.js"></script>
      </head>
      <body>
        <a href="https://calendly.com/acme/intro">Calendly</a>
        <a href="https://book.servicetitan.com/acme">ServiceTitan</a>
        <a href="https://book.housecallpro.com/book/acme">Housecall Pro</a>
        <a href="https://app.acuityscheduling.com/schedule.php?owner=1">Acuity</a>
        <a href="https://squareup.com/appointments/book/acme">Square Appointments</a>
        <a href="https://www.opentable.com/r/acme-bistro">OpenTable</a>
        <a href="https://resy.com/cities/ny/acme-bistro">Resy</a>
        <a href="https://order.toasttab.com/online/acme-bistro">Toast</a>
        <a href="https://clients.mindbodyonline.com/classic/ws?studioid=1">Mindbody</a>
      </body>
    </html>
  `;

  const signals = extractPageSignals({
    html,
    cleanText: '',
    pageUrl: 'https://acme-bistro.com/',
  });

  assert.deepEqual(signals.techSignals, [
    'acuity',
    'calendly',
    'callrail',
    'ga4',
    'google_ads',
    'gtm',
    'housecall_pro',
    'meta_pixel',
    'mindbody',
    'opentable',
    'resy',
    'servicetitan',
    'shopify',
    'square_appointments',
    'squarespace',
    'toast',
    'wix',
    'wordpress',
  ]);
});

// --- Visible-text pass: emails ---

test('extractPageSignals extracts emails matching site apex (with www and 2-part ccTLDs) or free-email allowlist, and drops placeholders, noreply, third-party, and asset extensions', () => {
  const cleanText = `
    Contact us at Sales@HarborPlumbing.co.uk or emergency@mail.harborplumbing.co.uk.
    Owner direct: harbor.plumbing@gmail.com.
    Ignore icon@2x.png, hero@3x.webp, noreply@harborplumbing.co.uk, no-reply@harborplumbing.co.uk,
    info@example.com, and vendor@random-saas-agency.com.
  `;

  const signals = extractPageSignals({
    html: '<html><body><p>text</p></body></html>',
    cleanText,
    pageUrl: 'https://www.shop.harborplumbing.co.uk/contact',
  });

  assert.deepEqual(signals.emails, [
    'emergency@mail.harborplumbing.co.uk',
    'harbor.plumbing@gmail.com',
    'sales@harborplumbing.co.uk',
  ]);

  // Also verify .com.au 2-part ccTLD matching
  const auSignals = extractPageSignals({
    html: '<html><body></body></html>',
    cleanText: 'Email hello@sydneycafe.com.au or other@notours.com.au',
    pageUrl: 'https://www.sydneycafe.com.au/',
  });

  assert.deepEqual(auSignals.emails, ['hello@sydneycafe.com.au']);
});

// --- Visible-text pass: phones ---

test('extractPageSignals extracts phones ONLY from tel:, cleanText, and JSON-LD — never raw HTML scripts, styles, or attributes', () => {
  const html = `
    <html>
      <head>
        <style>/* 555-111-2222 */</style>
        <script>const trackingId = "+1 555-333-4444";</script>
      </head>
      <body>
        <div data-phone="555-666-7777" aria-label="555-888-9999">
          <p>Call us at (512) 555-0188 for appointments.</p>
        </div>
      </body>
    </html>
  `;

  const signals = extractPageSignals({
    html,
    cleanText: 'Call us at (512) 555-0188 for appointments.',
    pageUrl: 'https://acmeclinic.com/',
  });

  // Positive control: visible cleanText phone IS extracted, while raw-HTML-only numbers are NOT
  assert.deepEqual(signals.phones, ['(512) 555-0188']);
});

test('extractPageSignals enforces horizontal whitespace only, rejects dates, copyright year ranges, version numbers, and deduplicates phones after digit normalization', () => {
  const cleanText = [
    'Line break split: 512-555',
    '0199 should not bridge.',
    'Tab and NBSP allowed: 512-555\t0177 and +44\u00A020\u00A07946\u00A00958.',
    'Duplicate formats: (512) 555-0177 and 512.555.0177.',
    'Rejected dates: 2025-03-15, 15.03.2025, 2026.12.21.',
    'Rejected copyright years: 2020-2025 and 1998–2026.',
    'Rejected versions/IPs: v1.2.3.456, 10.0.19045.1, 192.168.1.100.',
    'Rejected bare digits without separator or +: 1234567890.',
  ].join('\n');

  const signals = extractPageSignals({
    html: '<html><body></body></html>',
    cleanText,
    pageUrl: 'https://acmeclinic.com/',
  });

  assert.deepEqual(signals.phones, [
    '+44 20 7946 0958',
    '512-555 0177',
  ]);
});

// --- Multi-page deterministic site aggregation ---

test('aggregateSiteSignals excludes non-ok pages, deduplicates ok pages by normalized finalUrl, caps jsonLd at 5, and sorts/deduplicates all signals', () => {
  const pages = [
    {
      status: 'ok',
      finalUrl: 'https://www.acme.com/?utm_source=maps#top',
      signals: {
        emails: ['hello@acme.com'],
        phones: ['(512) 555-0100'],
        socials: ['https://www.instagram.com/acme'],
        techSignals: ['wordpress', 'ga4'],
        jsonLd: [
          { types: ['LocalBusiness'], name: 'Acme HQ', email: 'hello@acme.com', telephone: null, address: null, sameAs: [] },
          { types: ['Organization'], name: 'Acme Org', email: null, telephone: null, address: null, sameAs: [] },
        ],
      },
    },
    // Redirected subpage whose finalUrl normalizes to the same homepage URL — MUST be skipped
    {
      status: 'ok',
      finalUrl: 'https://www.acme.com/',
      signals: {
        emails: ['should-not-duplicate@acme.com'],
        phones: ['+1 512-555-9999'],
        socials: ['https://www.tiktok.com/@duplicate'],
        techSignals: ['shopify'],
        jsonLd: [
          { types: ['LocalBusiness'], name: 'Duplicate Page Node', email: null, telephone: null, address: null, sameAs: [] },
        ],
      },
    },
    // Non-ok pages MUST be excluded
    {
      status: 'blocked',
      finalUrl: 'https://www.acme.com/blocked',
      signals: {
        emails: ['blocked@acme.com'],
        phones: ['512-555-0200'],
        socials: ['https://x.com/blocked'],
        techSignals: ['wix'],
        jsonLd: [
          { types: ['LocalBusiness'], name: 'Blocked Node', email: null, telephone: null, address: null, sameAs: [] },
        ],
      },
    },
    {
      status: 'js_shell',
      finalUrl: 'https://www.acme.com/app',
      signals: {
        emails: ['shell@acme.com'],
        phones: [],
        socials: [],
        techSignals: ['gtm'],
        jsonLd: [],
      },
    },
    {
      status: 'fetch_error',
      finalUrl: null,
      signals: {
        emails: ['error@acme.com'],
        phones: [],
        socials: [],
        techSignals: ['callrail'],
        jsonLd: [],
      },
    },
    // Distinct ok subpage with overlapping + new signals and 4 more JSON-LD nodes (total 6 -> capped at 5)
    {
      status: 'ok',
      finalUrl: 'https://www.acme.com/contact/',
      signals: {
        emails: ['care@acme.com', 'hello@acme.com'],
        phones: ['512-555-0100', '+1 512-555-0199'],
        socials: ['https://www.facebook.com/acme', 'https://www.instagram.com/acme'],
        techSignals: ['calendly', 'ga4'],
        jsonLd: [
          { types: ['LocalBusiness'], name: 'Acme HQ', email: 'hello@acme.com', telephone: null, address: null, sameAs: [] },
          { types: ['LocalBusiness'], name: 'Branch 3', email: null, telephone: null, address: null, sameAs: [] },
          { types: ['LocalBusiness'], name: 'Branch 4', email: null, telephone: null, address: null, sameAs: [] },
          { types: ['LocalBusiness'], name: 'Branch 5', email: null, telephone: null, address: null, sameAs: [] },
          { types: ['LocalBusiness'], name: 'Branch 6', email: null, telephone: null, address: null, sameAs: [] },
        ],
      },
    },
  ];

  const aggregated = aggregateSiteSignals(pages);

  assert.deepEqual(aggregated.emails, ['care@acme.com', 'hello@acme.com']);
  assert.deepEqual(aggregated.phones, ['(512) 555-0100', '+1 512-555-0199']);
  assert.deepEqual(aggregated.socials, [
    'https://www.facebook.com/acme',
    'https://www.instagram.com/acme',
  ]);
  assert.deepEqual(aggregated.techSignals, ['calendly', 'ga4', 'wordpress']);
  assert.equal(aggregated.jsonLd.length, 5);
  assert.deepEqual(
    aggregated.jsonLd.map((node) => node.name),
    ['Acme HQ', 'Acme Org', 'Branch 3', 'Branch 4', 'Branch 5'],
  );
});
