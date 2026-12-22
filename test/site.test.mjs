import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const SITE_DIR = resolve('site');
const INDEX_PATH = resolve(SITE_DIR, 'index.html');
const STYLES_PATH = resolve(SITE_DIR, 'styles.css');
const FAVICON_PATH = resolve(SITE_DIR, 'favicon.svg');
const HEADERS_PATH = resolve(SITE_DIR, '_headers');

const REQUIRED_SITE_FILES = [
  ['site/index.html', INDEX_PATH],
  ['site/styles.css', STYLES_PATH],
  ['site/favicon.svg', FAVICON_PATH],
  ['site/_headers', HEADERS_PATH],
];

const EXPECTED_CSP =
  "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'";

const EXPECTED_OUTBOUND_URLS = [
  'https://github.com/dtbndr/maps-reactive-crawler',
  'https://github.com/dtbndr/maps-reactive-crawler#readme',
  'https://github.com/dtbndr/maps-reactive-crawler/blob/main/SKILL.md',
  'https://www.npmjs.com/package/maps-reactive-crawler',
  'https://github.com/dtbndr/maps-reactive-crawler/blob/main/LICENSE',
];

const EXPECTED_CSV_HEADER =
  'providerPlaceId,name,category,rating,reviewsCount,websiteStatus,verifiedWebsite,harvestStatus,harvestedEmails,harvestedTechSignals';

function readFileSafe(filePath) {
  return existsSync(filePath) ? readFileSync(filePath, 'utf8') : '';
}

function decodeBasicEntities(text) {
  return text
    .replaceAll('&gt;', '>')
    .replaceAll('&lt;', '<')
    .replaceAll('&amp;', '&')
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'");
}

function isRfc2606Domain(domain) {
  const normalized = domain.toLowerCase().replace(/\.$/, '');
  return (
    normalized === 'example' ||
    normalized.endsWith('.example') ||
    normalized === 'example.com' ||
    normalized === 'example.org' ||
    normalized === 'example.net' ||
    normalized.endsWith('.example.com') ||
    normalized.endsWith('.example.org') ||
    normalized.endsWith('.example.net')
  );
}

test('required static site files exist and are non-empty', () => {
  for (const [label, filePath] of REQUIRED_SITE_FILES) {
    assert.equal(existsSync(filePath), true, `expected ${label} to exist`);
    assert.ok(readFileSafe(filePath).trim().length > 0, `expected ${label} to be non-empty`);
  }
});

test('site/index.html local asset references resolve and contain zero external runtime assets', () => {
  const html = readFileSafe(INDEX_PATH);
  assert.ok(html.length > 0, 'expected non-empty site/index.html');

  const css = readFileSafe(STYLES_PATH);
  assert.ok(css.length > 0, 'expected non-empty site/styles.css');

  // Check stylesheet and icon links
  const linkTags = [...html.matchAll(/<link\b[^>]*>/gi)].map(m => m[0]);
  assert.ok(linkTags.length >= 2, 'expected stylesheet and icon <link> tags in site/index.html');

  for (const tag of linkTags) {
    const hrefMatch = tag.match(/\bhref\s*=\s*["']([^"']+)["']/i);
    assert.ok(hrefMatch, `expected href on <link> tag: ${tag}`);
    const href = hrefMatch[1];
    assert.doesNotMatch(
      href,
      /^https?:\/\//i,
      `external runtime asset forbidden in <link>: ${href}`,
    );
    assert.doesNotMatch(href, /^\/\//, `protocol-relative asset forbidden in <link>: ${href}`);
    if (!href.startsWith('data:')) {
      const target = resolve(dirname(INDEX_PATH), href);
      assert.equal(existsSync(target), true, `expected local <link> asset to exist: ${href}`);
    }
  }

  // Check src attributes on any media/script elements
  for (const match of html.matchAll(/\bsrc\s*=\s*["']([^"']+)["']/gi)) {
    const src = match[1];
    assert.doesNotMatch(src, /^https?:\/\//i, `external runtime asset forbidden in src: ${src}`);
    assert.doesNotMatch(src, /^\/\//, `protocol-relative asset forbidden in src: ${src}`);
    if (!src.startsWith('data:')) {
      const target = resolve(dirname(INDEX_PATH), src);
      assert.equal(existsSync(target), true, `expected local src asset to exist: ${src}`);
    }
  }

  // Check CSS @import and url()
  assert.doesNotMatch(css, /@import\b/i, 'CSS @import is forbidden in site/styles.css');
  for (const match of css.matchAll(/url\(\s*['"]?([^'")]+)['"]?\s*\)/gi)) {
    const ref = match[1].trim();
    assert.doesNotMatch(ref, /^https?:\/\//i, `external CSS url() forbidden: ${ref}`);
    assert.doesNotMatch(ref, /^\/\//, `protocol-relative CSS url() forbidden: ${ref}`);
    if (!ref.startsWith('data:') && !ref.startsWith('#')) {
      const target = resolve(dirname(STYLES_PATH), ref);
      assert.equal(existsSync(target), true, `expected local CSS url() asset to exist: ${ref}`);
    }
  }
});

test('site/index.html obeys strict CSP hygiene (zero inline script, style tag, style attr, or on* handler)', () => {
  const html = readFileSafe(INDEX_PATH);
  assert.ok(html.length > 0, 'expected non-empty site/index.html');

  // No inline <script> blocks (external <script src="./..."></script> is allowed in Slice B, but no body)
  for (const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    const attrs = match[1];
    const body = match[2].trim();
    assert.match(attrs, /\bsrc\s*=/i, 'inline <script> without src is forbidden');
    assert.equal(body, '', 'inline <script> body is forbidden');
  }

  assert.doesNotMatch(html, /<style\b/i, 'inline <style> tag is forbidden in site/index.html');
  assert.doesNotMatch(
    html,
    /\sstyle\s*=\s*["']/i,
    'inline style="..." attribute is forbidden in site/index.html (including SVG elements)',
  );
  assert.doesNotMatch(
    html,
    /\son[a-z]+\s*=\s*["']/i,
    'inline on*= event handler attribute is forbidden in site/index.html',
  );
});

test('site/_headers uses Cloudflare Pages route-block syntax with required security headers', () => {
  const raw = readFileSafe(HEADERS_PATH);
  assert.ok(raw.length > 0, 'expected non-empty site/_headers');

  const lines = raw.split(/\r?\n/);
  const routeIndex = lines.findIndex(line => line.trim() === '/*');
  assert.notEqual(routeIndex, -1, 'expected Cloudflare Pages route block starting with "/*"');
  assert.equal(lines[routeIndex], '/*', 'expected "/*" route line to be unindented');

  const headerMap = new Map();
  for (let i = routeIndex + 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim() || line.trim().startsWith('#')) continue;
    if (!/^\s+/.test(line)) break;
    assert.match(line, /^ {2}\S/, `expected 2-space indented header line: ${line}`);
    const colon = line.indexOf(':');
    assert.notEqual(colon, -1, `expected "Header: value" line: ${line}`);
    const name = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();
    headerMap.set(name, value);
  }

  assert.equal(headerMap.get('Content-Security-Policy'), EXPECTED_CSP);
  assert.equal(headerMap.get('X-Content-Type-Options'), 'nosniff');
  assert.equal(headerMap.get('Referrer-Policy'), 'strict-origin-when-cross-origin');
  assert.equal(headerMap.get('X-Frame-Options'), 'DENY');
});

test('site/index.html includes verbatim v0.8.0 npx anchors, sample CSV, caveats, and exact outbound URLs', () => {
  const html = readFileSafe(INDEX_PATH);
  assert.ok(html.length > 0, 'expected non-empty site/index.html');
  const decoded = decodeBasicEntities(html);

  for (const anchor of [
    'maps-reactive-crawler',
    'v0.8.0',
    'Node >=24',
    'MIT',
    'SQLite',
    '"command": "npx"',
    '"args": ["-y", "maps-reactive-crawler", "mcp"]',
    'BRIGHT_DATA_API_KEY',
    '14',
    'npx -y maps-reactive-crawler start',
    '--preview',
    '--confirm --wait',
    'npx -y maps-reactive-crawler enrich',
    '--verify-http --inside-only',
    'npx -y maps-reactive-crawler harvest',
    'npx -y maps-reactive-crawler export',
    '--inside-only --dedupe --format csv',
    'exhaustive: false',
    'verifiedIdentity: false',
    EXPECTED_CSV_HEADER,
    'place:synthetic-001',
    'Example Roasters',
    'own_website',
    'place:synthetic-002',
    'Example Bakehouse',
    'no_website_found',
    '38',
  ]) {
    assert.ok(decoded.includes(anchor), `expected site/index.html to include anchor: ${anchor}`);
  }

  for (const url of EXPECTED_OUTBOUND_URLS) {
    assert.ok(
      html.includes(`href="${url}"`),
      `expected exact outbound URL href="${url}" in site/index.html`,
    );
  }
});

test('site files contain zero secrets, real PII, home paths, or non-RFC-2606 emails', () => {
  for (const [label, filePath] of REQUIRED_SITE_FILES) {
    const raw = readFileSafe(filePath);
    assert.ok(raw.length > 0, `expected non-empty ${label} for hygiene scan`);

    for (const [kind, pattern] of [
      ['bearer token', /Bearer\s+[A-Za-z0-9._-]{12,}/i],
      ['assigned API key', /BRIGHT_DATA_API_KEY\s*=\s*['"]?[A-Za-z0-9._-]{8,}/],
      ['private key block', /BEGIN [A-Z ]*PRIVATE KEY/],
      ['absolute home path', /\/(?:Users|home)\/[^\s/"']+/],
    ]) {
      assert.doesNotMatch(raw, pattern, `${label} must not contain ${kind}`);
    }

    for (const match of raw.matchAll(/[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g)) {
      const email = match[0];
      const domain = match[1];
      assert.equal(
        isRfc2606Domain(domain),
        true,
        `${label} contains non-RFC-2606 email address: ${email}`,
      );
    }
  }
});

test('site/index.html provides required stable DOM hooks for Slice B and stays readable without JS', () => {
  const html = readFileSafe(INDEX_PATH);
  assert.ok(html.length > 0, 'expected non-empty site/index.html');

  // Inline SVG polygon crawl hooks
  assert.match(html, /<svg\b[^>]*\bdata-crawl-svg\b/i, 'expected inline <svg data-crawl-svg>');
  const cellMatches = [...html.matchAll(/\bdata-crawl-cell="([^"]+)"/g)].map(m => m[1]);
  assert.ok(
    cellMatches.length >= 4,
    `expected at least 4 data-crawl-cell elements (seed, populated, empty, clipped), got ${cellMatches.length}`,
  );
  assert.equal(
    new Set(cellMatches).size,
    cellMatches.length,
    'expected unique data-crawl-cell IDs',
  );

  for (const attr of [
    'data-crawl-step-btn',
    'data-crawl-play-btn',
    'data-crawl-reset-btn',
    'data-crawl-status',
    'role="tablist"',
    'data-tab="mcp"',
    'data-tab="cli"',
    'data-tab-panel="mcp"',
    'data-tab-panel="cli"',
    'data-copy-status',
    'data-sample-view="table"',
    'data-sample-view="csv"',
    'data-sample-panel="table"',
    'data-sample-panel="csv"',
  ]) {
    assert.ok(html.includes(attr), `expected required DOM hook: ${attr}`);
  }

  // Status readout must have aria-live="polite"
  assert.match(
    html,
    /<[^>]*data-crawl-status[^>]*aria-live="polite"|<[^>]*aria-live="polite"[^>]*data-crawl-status/i,
    'expected data-crawl-status element to include aria-live="polite"',
  );

  // Every data-copy-target must point to a real element id in site/index.html
  const copyTargets = [...html.matchAll(/\bdata-copy-target="([^"]+)"/g)].map(m => m[1]);
  assert.ok(copyTargets.length >= 2, 'expected at least 2 data-copy-target buttons (MCP and CLI)');
  for (const targetId of copyTargets) {
    assert.ok(
      html.includes(`id="${targetId}"`),
      `expected element with id="${targetId}" for data-copy-target`,
    );
  }

  // Panels must NOT hardcode hidden attribute so both views remain readable without JS
  for (const panelAttr of [
    'data-tab-panel="mcp"',
    'data-tab-panel="cli"',
    'data-sample-panel="table"',
    'data-sample-panel="csv"',
  ]) {
    const escaped = panelAttr.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const tagMatch = html.match(new RegExp(`<[^>]*${escaped}[^>]*>`, 'i'));
    assert.ok(tagMatch, `expected opening tag for ${panelAttr}`);
    assert.doesNotMatch(
      tagMatch[0],
      /\bhidden\b/i,
      `panel ${panelAttr} must not hardcode hidden in static HTML (progressive enhancement)`,
    );
  }
});

test('site/index.html sample CSV and table use canonical 5-state websiteStatus values and keep social_or_directory verifiedWebsite empty', () => {
  const html = readFileSafe(INDEX_PATH);
  assert.ok(html.length > 0, 'expected non-empty site/index.html');

  const CANONICAL_WEBSITE_STATUSES = new Set([
    'own_website',
    'social_or_directory',
    'broken_or_parked',
    'no_website_found',
    'unverified',
  ]);

  // Verify raw sample CSV block (#code-sample-csv)
  const csvMatch = html.match(/<code\s+id="code-sample-csv">([\s\S]*?)<\/code>/i);
  assert.ok(csvMatch, 'expected <code id="code-sample-csv"> block in site/index.html');
  const csvLines = decodeBasicEntities(csvMatch[1]).trim().split(/\r?\n/);
  assert.ok(csvLines.length >= 2, 'expected CSV header and at least one data row');
  const headers = csvLines[0].split(',');
  const statusIdx = headers.indexOf('websiteStatus');
  const verifiedIdx = headers.indexOf('verifiedWebsite');
  assert.notEqual(statusIdx, -1, 'expected websiteStatus column in sample CSV');
  assert.notEqual(verifiedIdx, -1, 'expected verifiedWebsite column in sample CSV');

  for (let i = 1; i < csvLines.length; i++) {
    const cols = csvLines[i].split(',');
    assert.equal(cols.length, headers.length, `expected ${headers.length} columns in CSV row ${i}`);
    const status = cols[statusIdx];
    const verifiedWebsite = cols[verifiedIdx];
    assert.equal(
      CANONICAL_WEBSITE_STATUSES.has(status),
      true,
      `sample CSV row ${i} has non-canonical websiteStatus "${status}"`,
    );
    if (status === 'social_or_directory') {
      assert.equal(
        verifiedWebsite,
        '',
        `sample CSV row ${i} with websiteStatus "social_or_directory" must have empty verifiedWebsite, got "${verifiedWebsite}"`,
      );
    }
  }

  // Verify sample HTML table (.sample-table tbody)
  const tbodyMatch = html.match(/<table\s+class="sample-table">[\s\S]*?<tbody>([\s\S]*?)<\/tbody>/i);
  assert.ok(tbodyMatch, 'expected <table class="sample-table"><tbody> in site/index.html');
  const rowMatches = [...tbodyMatch[1].matchAll(/<tr>([\s\S]*?)<\/tr>/gi)];
  assert.equal(
    rowMatches.length,
    csvLines.length - 1,
    'expected sample HTML table row count to match sample CSV data row count',
  );

  for (let i = 0; i < rowMatches.length; i++) {
    const cells = [...rowMatches[i][1].matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map(m =>
      decodeBasicEntities(m[1].replace(/<[^>]+>/g, '')).trim(),
    );
    assert.equal(cells.length, headers.length, `expected ${headers.length} cells in table row ${i + 1}`);
    const status = cells[statusIdx];
    const verifiedWebsite = cells[verifiedIdx];
    assert.equal(
      CANONICAL_WEBSITE_STATUSES.has(status),
      true,
      `sample table row ${i + 1} has non-canonical websiteStatus "${status}"`,
    );
    if (status === 'social_or_directory') {
      assert.equal(
        verifiedWebsite,
        '—',
        `sample table row ${i + 1} with websiteStatus "social_or_directory" must display "—" in verifiedWebsite, got "${verifiedWebsite}"`,
      );
    }
  }
});
