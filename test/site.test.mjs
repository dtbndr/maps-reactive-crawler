import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { CRAWL_STEPS, getStepState, nextStepIndex, initSite } from '../site/app.js';

const SITE_DIR = resolve('site');
const INDEX_PATH = resolve(SITE_DIR, 'index.html');
const STYLES_PATH = resolve(SITE_DIR, 'styles.css');
const APP_PATH = resolve(SITE_DIR, 'app.js');
const FAVICON_PATH = resolve(SITE_DIR, 'favicon.svg');
const HEADERS_PATH = resolve(SITE_DIR, '_headers');

const REQUIRED_SITE_FILES = [
  ['site/index.html', INDEX_PATH],
  ['site/styles.css', STYLES_PATH],
  ['site/app.js', APP_PATH],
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

test('site/index.html includes verbatim v0.8.1 npx anchors, sample CSV, caveats, and exact outbound URLs', () => {
  const html = readFileSafe(INDEX_PATH);
  assert.ok(html.length > 0, 'expected non-empty site/index.html');
  const decoded = decodeBasicEntities(html);

  for (const anchor of [
    'maps-reactive-crawler',
    'v0.8.1',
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

// ---------------------------------------------------------------------------
// Slice B: Progressive-enhancement interactivity (site/app.js)
// ---------------------------------------------------------------------------

const ALL_SITE_CELLS = [
  ['cell-0-0', 'seed'],
  ['cell-0-1', 'populated'],
  ['cell-1-0', 'populated'],
  ['cell--1-0', 'populated'],
  ['cell-0--1', 'populated'],
  ['cell-1-1', 'populated'],
  ['cell-2-0', 'empty'],
  ['cell--1--1', 'empty'],
  ['cell-0-2', 'clipped'],
  ['cell--2-0', 'clipped'],
  ['cell-2-1', 'clipped'],
];

function createStubElement(tagName, attrs = {}, textContent = '') {
  const attributes = new Map(Object.entries(attrs).map(([k, v]) => [k, String(v)]));
  const listeners = new Map();
  let focused = false;

  const el = {
    tagName: tagName.toUpperCase(),
    textContent,
    value: '',
    hidden: false,
    children: [],
    get id() {
      return attributes.get('id') ?? '';
    },
    get focused() {
      return focused;
    },
    focus() {
      focused = true;
    },
    select() {},
    getAttribute(name) {
      return attributes.has(name) ? attributes.get(name) : null;
    },
    setAttribute(name, value) {
      attributes.set(name, String(value));
    },
    removeAttribute(name) {
      attributes.delete(name);
    },
    hasAttribute(name) {
      return attributes.has(name);
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(event) {
      const ev = {
        type: event.type,
        key: event.key,
        target: el,
        currentTarget: el,
        defaultPrevented: false,
        preventDefault() {
          this.defaultPrevented = true;
        },
      };
      for (const fn of [...(listeners.get(event.type) ?? [])]) {
        fn(ev);
      }
      return !ev.defaultPrevented;
    },
    click() {
      return el.dispatchEvent({ type: 'click' });
    },
    appendChild(child) {
      el.children.push(child);
      return child;
    },
    removeChild(child) {
      const idx = el.children.indexOf(child);
      if (idx !== -1) el.children.splice(idx, 1);
      return child;
    },
    listenerCount(type) {
      return listeners.get(type)?.size ?? 0;
    },
  };
  return el;
}

function createStubEnvironment({
  reducedMotion = false,
  clipboard = undefined,
  execCommandResult = true,
} = {}) {
  const svg = createStubElement('svg', { 'data-crawl-svg': '' });
  const cells = ALL_SITE_CELLS.map(([id, kind]) =>
    createStubElement('g', {
      'data-crawl-cell': id,
      'data-cell-kind': kind,
      'data-cell-state': kind,
    }),
  );
  const stepBtn = createStubElement('button', { 'data-crawl-step-btn': '' }, 'Step');
  const playBtn = createStubElement('button', { 'data-crawl-play-btn': '' }, 'Play');
  const resetBtn = createStubElement('button', { 'data-crawl-reset-btn': '' }, 'Reset');
  const crawlStatus = createStubElement(
    'p',
    { 'data-crawl-status': '', 'aria-live': 'polite' },
    'Completed synthetic survey',
  );

  const tabMcp = createStubElement(
    'button',
    { id: 'tab-mcp', role: 'tab', 'data-tab': 'mcp', 'aria-selected': 'true' },
    'MCP server (14 tools)',
  );
  const tabCli = createStubElement(
    'button',
    { id: 'tab-cli', role: 'tab', 'data-tab': 'cli', 'aria-selected': 'false' },
    'CLI workflow',
  );
  const panelMcp = createStubElement('div', { id: 'panel-mcp', 'data-tab-panel': 'mcp' });
  const panelCli = createStubElement('div', { id: 'panel-cli', 'data-tab-panel': 'cli' });

  const copyStatus = createStubElement('span', { 'data-copy-status': '', 'aria-live': 'polite' }, '');
  const copyMcpBtn = createStubElement('button', { 'data-copy-target': 'code-mcp-config' }, 'Copy');
  const copyCsvBtn = createStubElement('button', { 'data-copy-target': 'code-sample-csv' }, 'Copy');
  const codeMcp = createStubElement('code', { id: 'code-mcp-config' }, '{"mcpServers":{}}');
  const codeCsv = createStubElement('code', { id: 'code-sample-csv' }, 'providerPlaceId,name\nplace:1,Example');

  const viewTableBtn = createStubElement(
    'button',
    { 'data-sample-view': 'table', 'aria-pressed': 'true' },
    'Table',
  );
  const viewCsvBtn = createStubElement(
    'button',
    { 'data-sample-view': 'csv', 'aria-pressed': 'false' },
    'Raw CSV',
  );
  const sampleTablePanel = createStubElement('div', { 'data-sample-panel': 'table' });
  const sampleCsvPanel = createStubElement('div', { 'data-sample-panel': 'csv' });

  const byId = new Map([
    ['tab-mcp', tabMcp],
    ['tab-cli', tabCli],
    ['panel-mcp', panelMcp],
    ['panel-cli', panelCli],
    ['code-mcp-config', codeMcp],
    ['code-sample-csv', codeCsv],
  ]);

  const body = createStubElement('body');
  const execCalls = [];

  const doc = {
    body,
    getElementById(id) {
      return byId.get(id) ?? null;
    },
    querySelector(selector) {
      const map = {
        '[data-crawl-svg]': svg,
        '[data-crawl-step-btn]': stepBtn,
        '[data-crawl-play-btn]': playBtn,
        '[data-crawl-reset-btn]': resetBtn,
        '[data-crawl-status]': crawlStatus,
        '[data-copy-status]': copyStatus,
      };
      return map[selector] ?? null;
    },
    querySelectorAll(selector) {
      const map = {
        '[data-crawl-cell]': cells,
        '[data-tab]': [tabMcp, tabCli],
        '[data-tab-panel]': [panelMcp, panelCli],
        '[data-copy-target]': [copyMcpBtn, copyCsvBtn],
        '[data-sample-view]': [viewTableBtn, viewCsvBtn],
        '[data-sample-panel]': [sampleTablePanel, sampleCsvPanel],
      };
      return map[selector] ?? [];
    },
    createElement(tag) {
      return createStubElement(tag);
    },
    execCommand(cmd) {
      execCalls.push(cmd);
      return execCommandResult;
    },
  };

  let nextTimerId = 1;
  const activeIntervals = new Map();
  const activeTimeouts = new Map();
  let intervalCalls = 0;

  const win = {
    navigator: clipboard !== undefined ? { clipboard } : {},
    matchMedia(query) {
      return {
        media: query,
        matches: query.includes('prefers-reduced-motion') ? reducedMotion : false,
      };
    },
    setInterval(fn, ms) {
      intervalCalls += 1;
      const id = nextTimerId++;
      activeIntervals.set(id, { fn, ms });
      return id;
    },
    clearInterval(id) {
      activeIntervals.delete(id);
    },
    setTimeout(fn, ms) {
      const id = nextTimerId++;
      activeTimeouts.set(id, { fn, ms });
      return id;
    },
    clearTimeout(id) {
      activeTimeouts.delete(id);
    },
  };

  return {
    doc,
    win,
    elements: {
      svg,
      cells: new Map(cells.map(c => [c.getAttribute('data-crawl-cell'), c])),
      stepBtn,
      playBtn,
      resetBtn,
      crawlStatus,
      tabMcp,
      tabCli,
      panelMcp,
      panelCli,
      copyStatus,
      copyMcpBtn,
      copyCsvBtn,
      codeMcp,
      codeCsv,
      viewTableBtn,
      viewCsvBtn,
      sampleTablePanel,
      sampleCsvPanel,
    },
    timers: {
      activeIntervals,
      activeTimeouts,
      get intervalCalls() {
        return intervalCalls;
      },
      tickIntervals() {
        for (const [, entry] of [...activeIntervals]) {
          entry.fn();
        }
      },
      flushTimeouts() {
        for (const [id, entry] of [...activeTimeouts]) {
          activeTimeouts.delete(id);
          entry.fn();
        }
      },
    },
    execCalls,
  };
}

test('site/index.html references <script type="module" src="./app.js"></script> and site/app.js avoids inline style mutations', () => {
  const html = readFileSafe(INDEX_PATH);
  const appJs = readFileSafe(APP_PATH);

  assert.match(
    html,
    /<script\s+type="module"\s+src="\.\/app\.js"\s*><\/script>/i,
    'expected site/index.html to load <script type="module" src="./app.js"></script>',
  );
  assert.doesNotMatch(
    appJs,
    /\.style\b|setAttribute\(\s*['"]style['"]/i,
    'site/app.js must not mutate element.style.* or style attributes under strict CSP',
  );
});

test('CRAWL_STEPS defines an ordered deterministic sequence from seed through reactive expansion, clip, and 5-cell cap stop', () => {
  assert.ok(Array.isArray(CRAWL_STEPS), 'expected CRAWL_STEPS to be an array');
  assert.ok(
    CRAWL_STEPS.length >= 4,
    `expected at least 4 ordered crawl steps (seed -> expansion -> clip -> cap stop), got ${CRAWL_STEPS.length}`,
  );

  // Step 0 starts with seed only
  assert.deepEqual(CRAWL_STEPS[0].revealed, ['cell-0-0']);

  // Revealed sets grow monotonically
  for (let i = 1; i < CRAWL_STEPS.length; i++) {
    const prev = new Set(CRAWL_STEPS[i - 1].revealed);
    const curr = new Set(CRAWL_STEPS[i].revealed);
    assert.ok(curr.size >= prev.size, `step ${i} revealed count must not shrink`);
    for (const id of prev) {
      assert.equal(curr.has(id), true, `step ${i} must retain previously revealed cell ${id}`);
    }
  }

  // Cardinal N/S/E/W neighbors appear in step 1
  const step1Revealed = new Set(CRAWL_STEPS[1].revealed);
  for (const cardinalId of ['cell-0-1', 'cell-1-0', 'cell--1-0', 'cell-0--1']) {
    assert.equal(step1Revealed.has(cardinalId), true, `expected cardinal neighbor ${cardinalId} in step 1`);
  }

  // Final step reveals all 11 cells and mentions cap / completion
  const lastStep = CRAWL_STEPS[CRAWL_STEPS.length - 1];
  assert.equal(lastStep.revealed.length, ALL_SITE_CELLS.length);
  assert.match(lastStep.status, /cap|completed/i);
});

test('getStepState(index) and nextStepIndex(current) clamp bounds and advance deterministically', () => {
  const first = getStepState(0);
  assert.notEqual(first, null, 'expected getStepState(0) to return a step state object');
  assert.equal(first.index, 0);
  assert.equal(first.total, CRAWL_STEPS.length);
  assert.equal(first.isComplete, false);
  assert.deepEqual(first.revealed, ['cell-0-0']);

  const clampedLow = getStepState(-10);
  assert.notEqual(clampedLow, null);
  assert.equal(clampedLow.index, 0);

  const clampedHigh = getStepState(999);
  assert.notEqual(clampedHigh, null);
  assert.equal(clampedHigh.index, CRAWL_STEPS.length - 1);
  assert.equal(clampedHigh.isComplete, true);

  assert.equal(nextStepIndex(0), 1);
  assert.equal(nextStepIndex(-1), 0);
  assert.equal(nextStepIndex(CRAWL_STEPS.length - 1), 0);
});

test('every cell ID referenced in CRAWL_STEPS exists as data-crawl-cell in site/index.html', () => {
  const html = readFileSafe(INDEX_PATH);
  const htmlCellIds = new Set([...html.matchAll(/\bdata-crawl-cell="([^"]+)"/g)].map(m => m[1]));
  assert.ok(CRAWL_STEPS.length > 0, 'expected non-empty CRAWL_STEPS');

  for (const step of CRAWL_STEPS) {
    for (const id of [...step.revealed, ...(step.active ?? [])]) {
      assert.equal(
        htmlCellIds.has(id),
        true,
        `CRAWL_STEPS step "${step.id}" references unknown data-crawl-cell="${id}"`,
      );
    }
  }

  const finalRevealed = new Set(CRAWL_STEPS[CRAWL_STEPS.length - 1].revealed);
  for (const id of htmlCellIds) {
    assert.equal(
      finalRevealed.has(id),
      true,
      `site/index.html cell "${id}" is missing from final CRAWL_STEPS state`,
    );
  }
});

test('initSite progressively hides inactive cli tab panel and csv sample panel on load', () => {
  const env = createStubEnvironment();
  const handle = initSite(env.doc, env.win);
  try {
    assert.equal(env.elements.panelMcp.hidden, false);
    assert.equal(env.elements.panelCli.hidden, true);
    assert.equal(env.elements.sampleTablePanel.hidden, false);
    assert.equal(env.elements.sampleCsvPanel.hidden, true);
  } finally {
    handle.destroy();
  }
});

test('initSite honors prefers-reduced-motion: reduce with zero auto-play timer while manual Step and Reset work', () => {
  const env = createStubEnvironment({ reducedMotion: true });
  const handle = initSite(env.doc, env.win);
  try {
    // No auto-play timer on init; completed state remains statically rendered
    assert.equal(env.timers.intervalCalls, 0);
    assert.equal(env.timers.activeIntervals.size, 0);
    assert.equal(env.elements.cells.get('cell-0-0').getAttribute('data-cell-state'), 'seed');
    assert.equal(env.elements.cells.get('cell-2-1').getAttribute('data-cell-state'), 'clipped');

    // Manual Reset jumps to step 0 (only seed revealed; others pending)
    env.elements.resetBtn.click();
    assert.equal(env.elements.cells.get('cell-0-0').getAttribute('data-cell-state'), 'seed');
    assert.equal(env.elements.cells.get('cell-0-1').getAttribute('data-cell-state'), 'pending');
    assert.equal(env.elements.cells.get('cell-2-1').getAttribute('data-cell-state'), 'pending');
    assert.equal(env.elements.crawlStatus.textContent, CRAWL_STEPS[0].status);

    // Manual Step advances to step 1 (cardinal expansion)
    env.elements.stepBtn.click();
    assert.equal(env.elements.cells.get('cell-0-1').getAttribute('data-cell-state'), 'populated');
    assert.equal(env.elements.cells.get('cell-1-0').getAttribute('data-cell-state'), 'populated');
    assert.equal(env.elements.crawlStatus.textContent, CRAWL_STEPS[1].status);
  } finally {
    handle.destroy();
  }
});

test('initSite Play schedules timers via win.setInterval, stops at completion, and destroy() leaks zero handles', () => {
  const env = createStubEnvironment({ reducedMotion: false });
  const handle = initSite(env.doc, env.win);
  try {
    // Clicking Play from completed state restarts at step 0 and schedules an interval
    env.elements.playBtn.click();
    assert.equal(env.timers.activeIntervals.size, 1);
    assert.equal(env.elements.playBtn.getAttribute('aria-pressed'), 'true');
    assert.equal(env.elements.cells.get('cell-0-1').getAttribute('data-cell-state'), 'pending');

    // Advance through remaining steps until completion
    for (let i = 1; i < CRAWL_STEPS.length; i++) {
      env.timers.tickIntervals();
    }
    assert.equal(env.timers.activeIntervals.size, 0, 'expected Play interval to stop at final step');
    assert.equal(env.elements.playBtn.getAttribute('aria-pressed'), 'false');
    assert.equal(env.elements.cells.get('cell-2-1').getAttribute('data-cell-state'), 'clipped');

    // Start playing again and verify destroy() clears active interval
    env.elements.playBtn.click();
    assert.equal(env.timers.activeIntervals.size, 1);
  } finally {
    handle.destroy();
  }
  assert.equal(env.timers.activeIntervals.size, 0, 'expected destroy() to clear all intervals');
  assert.equal(env.timers.activeTimeouts.size, 0, 'expected destroy() to clear all timeouts');
});

test('initSite switches MCP and CLI quickstart tabs via click and ArrowLeft/ArrowRight keys', () => {
  const env = createStubEnvironment();
  const handle = initSite(env.doc, env.win);
  try {
    env.elements.tabCli.click();
    assert.equal(env.elements.tabCli.getAttribute('aria-selected'), 'true');
    assert.equal(env.elements.tabMcp.getAttribute('aria-selected'), 'false');
    assert.equal(env.elements.panelCli.hidden, false);
    assert.equal(env.elements.panelMcp.hidden, true);

    env.elements.tabCli.dispatchEvent({ type: 'keydown', key: 'ArrowLeft' });
    assert.equal(env.elements.tabMcp.getAttribute('aria-selected'), 'true');
    assert.equal(env.elements.tabCli.getAttribute('aria-selected'), 'false');
    assert.equal(env.elements.panelMcp.hidden, false);
    assert.equal(env.elements.panelCli.hidden, true);
    assert.equal(env.elements.tabMcp.focused, true);

    env.elements.tabMcp.dispatchEvent({ type: 'keydown', key: 'ArrowRight' });
    assert.equal(env.elements.tabCli.getAttribute('aria-selected'), 'true');
    assert.equal(env.elements.panelCli.hidden, false);
    assert.equal(env.elements.tabCli.focused, true);
  } finally {
    handle.destroy();
  }
});

test('initSite copies code via navigator.clipboard.writeText with fallback and timed Copied feedback', async () => {
  // Path 1: navigator.clipboard.writeText
  const written = [];
  const env = createStubEnvironment({
    clipboard: {
      async writeText(text) {
        written.push(text);
      },
    },
  });
  const handle = initSite(env.doc, env.win);
  try {
    env.elements.copyMcpBtn.click();
    await Promise.resolve();
    assert.deepEqual(written, ['{"mcpServers":{}}']);
    assert.equal(env.elements.copyMcpBtn.textContent, 'Copied');
    assert.match(env.elements.copyStatus.textContent, /copied/i);
    assert.equal(env.timers.activeTimeouts.size, 1);

    env.timers.flushTimeouts();
    assert.equal(env.elements.copyMcpBtn.textContent, 'Copy');
    assert.equal(env.timers.activeTimeouts.size, 0);
  } finally {
    handle.destroy();
  }

  // Path 2: fallback without navigator.clipboard (execCommand) + destroy() clears pending timeout
  const fallbackEnv = createStubEnvironment({ clipboard: undefined, execCommandResult: true });
  const fallbackHandle = initSite(fallbackEnv.doc, fallbackEnv.win);
  try {
    fallbackEnv.elements.copyCsvBtn.click();
    await Promise.resolve();
    assert.deepEqual(fallbackEnv.execCalls, ['copy']);
    assert.equal(fallbackEnv.elements.copyCsvBtn.textContent, 'Copied');
    assert.match(fallbackEnv.elements.copyStatus.textContent, /copied/i);
    assert.equal(fallbackEnv.timers.activeTimeouts.size, 1);
  } finally {
    fallbackHandle.destroy();
  }
  assert.equal(fallbackEnv.timers.activeTimeouts.size, 0);
  assert.equal(fallbackEnv.elements.copyCsvBtn.textContent, 'Copy');
});

test('initSite toggles Table and Raw CSV sample views with aria-pressed and hidden', () => {
  const env = createStubEnvironment();
  const handle = initSite(env.doc, env.win);
  try {
    env.elements.viewCsvBtn.click();
    assert.equal(env.elements.viewCsvBtn.getAttribute('aria-pressed'), 'true');
    assert.equal(env.elements.viewTableBtn.getAttribute('aria-pressed'), 'false');
    assert.equal(env.elements.sampleCsvPanel.hidden, false);
    assert.equal(env.elements.sampleTablePanel.hidden, true);

    env.elements.viewTableBtn.click();
    assert.equal(env.elements.viewTableBtn.getAttribute('aria-pressed'), 'true');
    assert.equal(env.elements.viewCsvBtn.getAttribute('aria-pressed'), 'false');
    assert.equal(env.elements.sampleTablePanel.hidden, false);
    assert.equal(env.elements.sampleCsvPanel.hidden, true);
  } finally {
    handle.destroy();
  }
});
