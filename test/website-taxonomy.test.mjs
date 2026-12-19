import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isSocialOrDirectoryHost,
  classifyBaselineWebsite,
  extractHtmlTitle,
  detectParkedPage,
  detectWafChallenge,
} from '../dist/website-taxonomy.js';

test('isSocialOrDirectoryHost matches major social networks including subdomains and URLs', () => {
  for (const input of [
    'facebook.com',
    'm.facebook.com',
    'https://www.instagram.com/mycafe/',
    'http://tiktok.com/@bakery',
    'x.com',
    'www.twitter.com',
    'linkedin.com',
    'www.youtube.com',
    'https://wa.me/15551234567',
    'https://t.me/myshop',
  ]) {
    assert.equal(isSocialOrDirectoryHost(input), true, `expected social host to match: ${input}`);
  }
});

test('isSocialOrDirectoryHost matches link-in-bio and major directory hosts', () => {
  for (const input of [
    'linktr.ee',
    'https://linktr.ee/localcoffee',
    'www.yelp.com',
    'https://www.tripadvisor.com/Restaurant_Review-123',
    'https://maps.google.com/?cid=12345',
    'g.page',
    'www.yellowpages.com',
    'beacons.ai',
    'www.foursquare.com',
    'www.ubereats.com',
  ]) {
    assert.equal(isSocialOrDirectoryHost(input), true, `expected directory/link-in-bio host to match: ${input}`);
  }
});

test('isSocialOrDirectoryHost does not false-match custom business domains', () => {
  for (const input of [
    'joesplumbing.com',
    'https://www.austincoffee.co/',
    'notfacebook.com',
    'facebook-consulting.example.com',
    'my-yelp-guide.org',
    'instagrammer.io',
    'linktree-alternative.dev',
    '',
    '   ',
  ]) {
    assert.equal(isSocialOrDirectoryHost(input), false, `expected custom domain not to match: ${input}`);
  }
});

test('classifyBaselineWebsite classifies social/directory URL as social_or_directory from maps_discovery', () => {
  assert.deepEqual(classifyBaselineWebsite('https://m.facebook.com/acmecafe'), {
    websiteStatus: 'social_or_directory',
    websiteEvidenceSource: 'maps_discovery',
    httpReason: 'social_or_directory',
  });
});

test('classifyBaselineWebsite classifies syntactically invalid or non-http(s) URL as broken_or_parked invalid_url', () => {
  for (const bad of ['not-a-url', 'ftp://example.com/files', 'javascript:alert(1)', 'mailto:hi@example.com']) {
    assert.deepEqual(
      classifyBaselineWebsite(bad),
      {
        websiteStatus: 'broken_or_parked',
        websiteEvidenceSource: 'maps_discovery',
        httpReason: 'invalid_url',
      },
      `expected invalid_url for ${bad}`,
    );
  }
});

test('classifyBaselineWebsite classifies valid non-social URL as unverified from maps_discovery', () => {
  assert.deepEqual(classifyBaselineWebsite('https://acmecafe.example/menu'), {
    websiteStatus: 'unverified',
    websiteEvidenceSource: 'maps_discovery',
    httpReason: null,
  });
});

test('classifyBaselineWebsite classifies absent, null, or blank URL as unverified from none', () => {
  for (const missing of [null, undefined, '', '   ']) {
    assert.deepEqual(classifyBaselineWebsite(missing), {
      websiteStatus: 'unverified',
      websiteEvidenceSource: 'none',
      httpReason: null,
    });
  }
});

test('extractHtmlTitle extracts case-insensitive, whitespace-normalized, HTML-entity-decoded title', () => {
  const html = `
    <html>
      <head>
        <TITLE lang="en">
          Joe&#39;s   Coffee &amp;   Bakery &mdash; Austin&#x21;
        </TITLE>
      </head>
      <body>Hello</body>
    </html>
  `;
  assert.equal(extractHtmlTitle(html), "Joe's Coffee & Bakery — Austin!");
});

test('extractHtmlTitle returns null when title is missing or blank', () => {
  assert.equal(extractHtmlTitle('<html><body>No title here</body></html>'), null);
  assert.equal(extractHtmlTitle('<html><head><title>   \n\t  </title></head></html>'), null);
});

test('detectParkedPage detects domain-for-sale and registrar parking pages', () => {
  assert.equal(
    detectParkedPage('<html><head><title>example.com is for sale</title></head><body>Buy this domain today!</body></html>', 'example.com is for sale'),
    true,
  );
  assert.equal(
    detectParkedPage('<html><body>This web page is parked free, courtesy of GoDaddy.com.</body></html>', 'Parked'),
    true,
  );
  assert.equal(
    detectParkedPage('<html><body>Sedo Domain Parking - Inquire about this domain</body></html>', null),
    true,
  );
});

test('detectParkedPage does not false-trigger on normal business pages', () => {
  assert.equal(
    detectParkedPage(
      '<html><head><title>Domain Street Coffee — Freshly Roasted</title></head><body>Welcome to our family bakery. Free parking behind the shop!</body></html>',
      'Domain Street Coffee — Freshly Roasted',
    ),
    false,
  );
});

test('detectWafChallenge detects explicit Cloudflare interstitial and ignores normal pages', () => {
  assert.equal(
    detectWafChallenge(
      '<html><head><title>Just a moment...</title></head><body><script>window._cf_chl_opt={};</script></body></html>',
      'Just a moment...',
    ),
    true,
  );
  assert.equal(
    detectWafChallenge(
      '<html><head><title>Joe Coffee</title></head><body>Just a moment of your time for great espresso.</body></html>',
      'Joe Coffee',
    ),
    false,
  );
});
