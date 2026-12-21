import { parse, NodeType, type HTMLElement, type Node } from 'node-html-parser';

import type { HttpFetchResult } from './http-fetch.js';
import { detectParkedPage, detectWafChallenge } from './website-taxonomy.js';

export const DEFAULT_CLEAN_TEXT_MAX_CHARS = 5_000;
export const DEFAULT_MAX_PAGES_PER_SITE = 6;
export const DEFAULT_NEARBY_TEXT_MAX_CHARS = 180;
export const JS_SHELL_MAX_CLEAN_TEXT_CHARS = 200;

export type HarvestStatus = 'ok' | 'blocked' | 'js_shell' | 'fetch_error';

export type HarvestPageBucket = 'homepage' | 'contact' | 'prospect' | 'offering';

export type SubpageBucket = Exclude<HarvestPageBucket, 'homepage'>;

export type LinkContainerHint = 'nav' | 'header' | 'main' | 'section' | 'footer' | 'unknown';

export type PageMetadata = {
  title: string | null;
  metaDescription: string | null;
};

export type HarvestPageClassification = {
  status: HarvestStatus;
  errorReason: string | null;
};

export type ScoredSubpageLink = {
  url: string;
  bucket: SubpageBucket;
  score: number;
  anchorText: string;
  containerHint: LinkContainerHint;
  nearbyText: string;
};

export type ExtractCleanTextOptions = {
  maxChars?: number;
};

export type ClassifyHarvestPageOptions = {
  cleanText?: string;
  title?: string | null;
};

export type ExtractSubpageLinksOptions = {
  maxPagesPerSite?: number;
};

const STRIPPED_ELEMENT_SELECTOR = 'script, style, noscript, svg, template';

const BLOCK_TAGS: ReadonlySet<string> = new Set([
  'address',
  'article',
  'aside',
  'blockquote',
  'dd',
  'details',
  'dialog',
  'div',
  'dl',
  'dt',
  'fieldset',
  'figcaption',
  'figure',
  'footer',
  'form',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'header',
  'hgroup',
  'hr',
  'li',
  'main',
  'nav',
  'ol',
  'option',
  'p',
  'pre',
  'section',
  'summary',
  'table',
  'tbody',
  'td',
  'tfoot',
  'th',
  'thead',
  'title',
  'tr',
  'ul',
]);

const BLOCKED_HTTP_STATUSES: ReadonlySet<number> = new Set([401, 403, 429, 503]);

const TRACKING_QUERY_PARAMS: ReadonlySet<string> = new Set([
  'gclid',
  'fbclid',
  'msclkid',
  'mc_cid',
  'mc_eid',
]);

const STATIC_OR_BINARY_EXTENSIONS: readonly string[] = [
  '.css',
  '.js',
  '.mjs',
  '.cjs',
  '.map',
  '.json',
  '.xml',
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.svg',
  '.ico',
  '.bmp',
  '.avif',
  '.tiff',
  '.tif',
  '.woff',
  '.woff2',
  '.ttf',
  '.otf',
  '.eot',
  '.pdf',
  '.zip',
  '.tar',
  '.gz',
  '.rar',
  '.7z',
  '.mp4',
  '.webm',
  '.mov',
  '.avi',
  '.mp3',
  '.wav',
  '.ogg',
  '.m4a',
];

const CMS_OR_ASSET_PATH_PATTERNS: readonly string[] = [
  '/wp-content/',
  '/wp-includes/',
  '/assets/',
  '/static/',
  '/media/',
  '/cdn-cgi/',
  '/xmlrpc.php',
];

const NEGATIVE_TOKENS: ReadonlySet<string> = new Set([
  'privacy',
  'terms',
  'policy',
  'cookie',
  'cookies',
  'login',
  'signin',
  'signup',
  'register',
  'cart',
  'checkout',
  'account',
  'tag',
  'category',
  'author',
  'blog',
  'feed',
]);

const BUCKET_PRIORITY: readonly SubpageBucket[] = ['contact', 'prospect', 'offering'];

const BUCKET_CAPS: Readonly<Record<SubpageBucket, number>> = {
  contact: 2,
  prospect: 2,
  offering: 2,
};

const BUCKET_TOKENS: Readonly<Record<SubpageBucket, ReadonlySet<string>>> = {
  contact: new Set([
    'contact',
    'contactus',
    'reach',
    'location',
    'locations',
    'hours',
    'visit',
    'book',
    'booking',
    'appointment',
    'appointments',
    'schedule',
    'reserve',
    'reservation',
    'reservations',
    'quote',
    'estimate',
    'consultation',
    'inquire',
    'inquiry',
    'support',
    'help',
  ]),
  prospect: new Set([
    'about',
    'aboutus',
    'team',
    'staff',
    'people',
    'leadership',
    'founders',
    'story',
    'company',
    'careers',
    'jobs',
    'press',
    'reviews',
    'testimonials',
    'gallery',
    'portfolio',
    'projects',
    'work',
    'faq',
    'faqs',
  ]),
  offering: new Set([
    'services',
    'service',
    'menu',
    'menus',
    'products',
    'product',
    'shop',
    'store',
    'pricing',
    'prices',
    'rates',
    'packages',
    'plans',
    'treatments',
    'specialties',
    'solutions',
    'classes',
    'programs',
    'courses',
    'catering',
    'delivery',
    'order',
    'membership',
    'memberships',
  ]),
};

function collapseWhitespace(input: string): string {
  return input.replace(/\s+/g, ' ').trim();
}

function collectNodeText(
  node: Node,
  out: string[],
  skipOtherAnchorsFor?: HTMLElement,
): void {
  if (node.nodeType === NodeType.TEXT_NODE) {
    const cleaned = node.text.replace(/<!doctype\b[^>]*>/gi, '');
    if (cleaned) {
      out.push(cleaned);
    }
    return;
  }
  if (node.nodeType !== NodeType.ELEMENT_NODE) {
    return;
  }
  const el = node as HTMLElement;
  const tag = el.rawTagName ? el.rawTagName.toLowerCase() : '';
  if (skipOtherAnchorsFor && tag === 'a' && el !== skipOtherAnchorsFor) {
    return;
  }
  if (tag === 'br' || tag === 'hr') {
    out.push(' ');
    return;
  }
  const isBlock = BLOCK_TAGS.has(tag);
  if (isBlock) out.push(' ');
  for (const child of el.childNodes) {
    collectNodeText(child, out, skipOtherAnchorsFor);
  }
  if (isBlock) out.push(' ');
}

function extractNormalizedTextFromNode(
  node: Node,
  skipOtherAnchorsFor?: HTMLElement,
): string {
  const parts: string[] = [];
  collectNodeText(node, parts, skipOtherAnchorsFor);
  return collapseWhitespace(parts.join(''));
}

export function extractCleanText(html: string, options?: ExtractCleanTextOptions): string {
  const maxChars =
    typeof options?.maxChars === 'number' && Number.isFinite(options.maxChars)
      ? Math.max(0, Math.floor(options.maxChars))
      : DEFAULT_CLEAN_TEXT_MAX_CHARS;
  if (maxChars === 0 || !html) {
    return '';
  }

  const root = parse(html);
  for (const el of root.querySelectorAll(STRIPPED_ELEMENT_SELECTOR)) {
    el.remove();
  }

  const clean = extractNormalizedTextFromNode(root);
  return clean.length > maxChars ? clean.slice(0, maxChars) : clean;
}

export function extractPageMetadata(html: string): PageMetadata {
  if (!html) {
    return { title: null, metaDescription: null };
  }

  const root = parse(html);
  const rawTitle = root.querySelector('title')?.text ?? '';
  const title = collapseWhitespace(rawTitle) || null;

  let nameDescription: string | null = null;
  let ogDescription: string | null = null;

  for (const meta of root.querySelectorAll('meta')) {
    const rawContent = meta.getAttribute('content');
    if (!rawContent) continue;
    const normalizedContent = collapseWhitespace(rawContent);
    if (!normalizedContent) continue;

    const nameAttr = meta.getAttribute('name')?.trim().toLowerCase();
    if (nameAttr === 'description' && nameDescription === null) {
      nameDescription = normalizedContent;
      break;
    }

    const propertyAttr = meta.getAttribute('property')?.trim().toLowerCase();
    if (propertyAttr === 'og:description' && ogDescription === null) {
      ogDescription = normalizedContent;
    }
  }

  return {
    title,
    metaDescription: nameDescription ?? ogDescription,
  };
}

const SPA_ROOT_ID_PATTERN = /\bid\s*=\s*["'](?:root|app|__next)["']/i;
const NOSCRIPT_BLOCK_PATTERN = /<noscript\b[^>]*>([\s\S]*?)<\/noscript>/gi;
const JS_REQUIRED_TEXT_PATTERN = /(?:javascript|enable\s+js)/i;
const SCRIPT_TAG_PATTERN = /<script\b([^>]*)>/gi;
const NON_EXECUTABLE_SCRIPT_TYPE_PATTERN =
  /\btype\s*=\s*(?:["']\s*application\/(?:ld\+json|json)(?:\s*;[^"']*)?\s*["']|application\/(?:ld\+json|json)(?=[\s/>]|$))/i;

function hasJsRequiredNoscript(html: string): boolean {
  for (const match of html.matchAll(NOSCRIPT_BLOCK_PATTERN)) {
    if (JS_REQUIRED_TEXT_PATTERN.test(match[1])) {
      return true;
    }
  }
  return false;
}

function hasExecutableScriptTag(html: string): boolean {
  for (const match of html.matchAll(SCRIPT_TAG_PATTERN)) {
    if (!NON_EXECUTABLE_SCRIPT_TYPE_PATTERN.test(match[1])) {
      return true;
    }
  }
  return false;
}

function hasEmptyBodyText(html: string, cleanText: string): boolean {
  if (cleanText.length === 0) {
    return true;
  }
  const root = parse(html);
  const body = root.querySelector('body');
  if (!body) {
    return false;
  }
  for (const el of body.querySelectorAll(STRIPPED_ELEMENT_SELECTOR)) {
    el.remove();
  }
  return extractNormalizedTextFromNode(body).length === 0;
}

export function detectJsShell(html: string, cleanText?: string): boolean {
  if (!html) return false;
  const text = cleanText !== undefined ? cleanText : extractCleanText(html);
  if (text.length >= JS_SHELL_MAX_CLEAN_TEXT_CHARS) {
    return false;
  }
  return (
    SPA_ROOT_ID_PATTERN.test(html) ||
    html.includes('__NEXT_DATA__') ||
    html.includes('__NUXT__') ||
    hasJsRequiredNoscript(html) ||
    (hasExecutableScriptTag(html) && hasEmptyBodyText(html, text))
  );
}

function isHtmlContentType(contentType: string | null): boolean {
  if (!contentType) return false;
  const mediaType = contentType.split(';', 1)[0].trim().toLowerCase();
  return mediaType === 'text/html' || mediaType === 'application/xhtml+xml';
}

export function classifyHarvestPage(
  fetchResult: HttpFetchResult,
  options?: ClassifyHarvestPageOptions,
): HarvestPageClassification {
  if (!fetchResult.ok) {
    if (fetchResult.reason === 'http_status' && fetchResult.httpStatus !== null) {
      const errorReason = `http_${fetchResult.httpStatus}`;
      if (BLOCKED_HTTP_STATUSES.has(fetchResult.httpStatus)) {
        return { status: 'blocked', errorReason };
      }
      return { status: 'fetch_error', errorReason };
    }
    if (fetchResult.reason === 'before_hop_stopped' && fetchResult.stopReason) {
      return { status: 'fetch_error', errorReason: fetchResult.stopReason };
    }
    return { status: 'fetch_error', errorReason: fetchResult.reason };
  }

  if (fetchResult.httpStatus < 200 || fetchResult.httpStatus >= 300) {
    const errorReason = `http_${fetchResult.httpStatus}`;
    if (BLOCKED_HTTP_STATUSES.has(fetchResult.httpStatus)) {
      return { status: 'blocked', errorReason };
    }
    return { status: 'fetch_error', errorReason };
  }

  if (fetchResult.contentType !== null && !isHtmlContentType(fetchResult.contentType)) {
    return { status: 'fetch_error', errorReason: 'non_html_content_type' };
  }

  const title =
    options?.title !== undefined ? options.title : extractPageMetadata(fetchResult.body).title;

  if (detectWafChallenge(fetchResult.body, title)) {
    return { status: 'blocked', errorReason: 'waf_challenge' };
  }

  if (detectParkedPage(fetchResult.body, title)) {
    return { status: 'fetch_error', errorReason: 'parked_page' };
  }

  const cleanText =
    options?.cleanText !== undefined ? options.cleanText : extractCleanText(fetchResult.body);

  if (detectJsShell(fetchResult.body, cleanText)) {
    return { status: 'js_shell', errorReason: 'js_shell' };
  }

  return { status: 'ok', errorReason: null };
}

function stripWww(hostname: string): string {
  const normalized = hostname.toLowerCase().replace(/\.+$/, '');
  return normalized.startsWith('www.') ? normalized.slice(4) : normalized;
}

function effectivePort(url: URL): string {
  if (url.port) return url.port;
  return url.protocol === 'https:' ? '443' : '80';
}

function isDefaultWebPort(port: string): boolean {
  return port === '80' || port === '443';
}

function isSameOriginEquivalent(candidate: URL, homepage: URL): boolean {
  if (stripWww(candidate.hostname) !== stripWww(homepage.hostname)) {
    return false;
  }
  const candPort = effectivePort(candidate);
  const homePort = effectivePort(homepage);
  return candPort === homePort || (isDefaultWebPort(candPort) && isDefaultWebPort(homePort));
}

function normalizeCandidateUrl(candidate: URL, homepageOrigin: URL): URL {
  const normalized = new URL(candidate.href);
  normalized.protocol = homepageOrigin.protocol;
  normalized.hostname = homepageOrigin.hostname;
  normalized.port = homepageOrigin.port;
  normalized.username = '';
  normalized.password = '';
  normalized.hash = '';

  if (normalized.pathname.length > 1 && normalized.pathname.endsWith('/')) {
    normalized.pathname = normalized.pathname.replace(/\/+$/, '') || '/';
  }

  const keysToDelete: string[] = [];
  for (const key of normalized.searchParams.keys()) {
    const lowerKey = key.toLowerCase();
    if (lowerKey.startsWith('utm_') || TRACKING_QUERY_PARAMS.has(lowerKey)) {
      keysToDelete.push(key);
    }
  }
  for (const key of keysToDelete) {
    normalized.searchParams.delete(key);
  }

  return normalized;
}

function tokenizeLower(input: string): string[] {
  return input.toLowerCase().match(/[a-z0-9]+/g) ?? [];
}

function isFilteredNoiseUrl(normalized: URL, anchorText: string): boolean {
  const lowerPath = normalized.pathname.toLowerCase();

  for (const ext of STATIC_OR_BINARY_EXTENSIONS) {
    if (lowerPath.endsWith(ext)) {
      return true;
    }
  }

  for (const cmsPath of CMS_OR_ASSET_PATH_PATTERNS) {
    if (lowerPath.includes(cmsPath)) {
      return true;
    }
  }

  if (lowerPath.includes('wp-admin')) {
    return true;
  }

  const urlTokens = tokenizeLower(`${normalized.pathname} ${normalized.search}`);
  for (const token of urlTokens) {
    if (NEGATIVE_TOKENS.has(token)) {
      return true;
    }
  }

  const anchorTokens = tokenizeLower(anchorText);
  for (const token of anchorTokens) {
    if (NEGATIVE_TOKENS.has(token)) {
      return true;
    }
  }

  return false;
}

function detectContainerHint(anchor: HTMLElement): LinkContainerHint {
  const closest = anchor.closest('nav, header, main, section, footer');
  const tag = closest?.rawTagName?.toLowerCase();
  if (
    tag === 'nav' ||
    tag === 'header' ||
    tag === 'main' ||
    tag === 'section' ||
    tag === 'footer'
  ) {
    return tag;
  }
  return 'unknown';
}

function extractNearbyText(anchor: HTMLElement, containerHint: LinkContainerHint): string {
  if (containerHint === 'nav' || containerHint === 'footer') {
    return '';
  }
  const parent = anchor.parentNode;
  if (!parent) return '';
  const text = extractNormalizedTextFromNode(parent, anchor);
  return text.length > DEFAULT_NEARBY_TEXT_MAX_CHARS
    ? text.slice(0, DEFAULT_NEARBY_TEXT_MAX_CHARS)
    : text;
}

function scoreBuckets(
  urlPathAndQuery: string,
  anchorText: string,
  nearbyText: string,
  containerHint: LinkContainerHint,
): { bucket: SubpageBucket; score: number } | null {
  const tokens = new Set(tokenizeLower(`${urlPathAndQuery} ${anchorText} ${nearbyText}`));
  const hasPrimaryContainerBonus =
    containerHint === 'nav' || containerHint === 'header' || containerHint === 'main';

  let bestBucket: SubpageBucket | null = null;
  let bestScore = 0;

  for (const bucket of BUCKET_PRIORITY) {
    const lexicon = BUCKET_TOKENS[bucket];
    let matchCount = 0;
    for (const token of tokens) {
      if (lexicon.has(token)) {
        matchCount += 1;
      }
    }
    if (matchCount === 0) continue;

    let score = matchCount * 3;
    if (hasPrimaryContainerBonus) {
      score += 1;
    } else if (containerHint === 'footer' && bucket !== 'contact') {
      score -= 1;
    }

    if (score > bestScore) {
      bestScore = score;
      bestBucket = bucket;
    }
  }

  if (bestBucket === null || bestScore <= 0) {
    return null;
  }
  return { bucket: bestBucket, score: bestScore };
}

function bucketRank(bucket: SubpageBucket): number {
  return BUCKET_PRIORITY.indexOf(bucket);
}

export function extractAndScoreSubpageLinks(
  html: string,
  homepageFinalUrl: string,
  options?: ExtractSubpageLinksOptions,
): ScoredSubpageLink[] {
  if (!html || !homepageFinalUrl) {
    return [];
  }

  const maxPagesPerSite =
    typeof options?.maxPagesPerSite === 'number' && Number.isFinite(options.maxPagesPerSite)
      ? Math.max(0, Math.floor(options.maxPagesPerSite))
      : DEFAULT_MAX_PAGES_PER_SITE;
  const maxSubpages = Math.max(0, maxPagesPerSite - 1);
  if (maxSubpages === 0) {
    return [];
  }

  let homepageUrl: URL;
  try {
    homepageUrl = new URL(homepageFinalUrl.trim());
  } catch {
    return [];
  }
  if ((homepageUrl.protocol !== 'http:' && homepageUrl.protocol !== 'https:') || !homepageUrl.hostname) {
    return [];
  }

  const normalizedHomepageHref = normalizeCandidateUrl(homepageUrl, homepageUrl).href;

  const root = parse(html);
  for (const el of root.querySelectorAll(STRIPPED_ELEMENT_SELECTOR)) {
    el.remove();
  }

  const bestByUrl = new Map<string, ScoredSubpageLink>();

  for (const anchor of root.querySelectorAll('a[href]')) {
    const rawHref = anchor.getAttribute('href')?.trim();
    if (!rawHref) continue;

    let resolved: URL;
    try {
      resolved = new URL(rawHref, homepageUrl);
    } catch {
      continue;
    }

    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') {
      continue;
    }

    if (!isSameOriginEquivalent(resolved, homepageUrl)) {
      continue;
    }

    const normalized = normalizeCandidateUrl(resolved, homepageUrl);
    const normalizedHref = normalized.href;
    if (normalizedHref === normalizedHomepageHref) {
      continue;
    }

    const anchorText = extractNormalizedTextFromNode(anchor);
    if (isFilteredNoiseUrl(normalized, anchorText)) {
      continue;
    }

    const containerHint = detectContainerHint(anchor);
    const nearbyText = extractNearbyText(anchor, containerHint);
    const scored = scoreBuckets(
      `${normalized.pathname} ${normalized.search}`,
      anchorText,
      nearbyText,
      containerHint,
    );
    if (!scored) {
      continue;
    }

    const candidate: ScoredSubpageLink = {
      url: normalizedHref,
      bucket: scored.bucket,
      score: scored.score,
      anchorText,
      containerHint,
      nearbyText,
    };

    const existing = bestByUrl.get(normalizedHref);
    if (
      !existing ||
      candidate.score > existing.score ||
      (candidate.score === existing.score &&
        bucketRank(candidate.bucket) < bucketRank(existing.bucket))
    ) {
      bestByUrl.set(normalizedHref, candidate);
    }
  }

  const sorted = [...bestByUrl.values()].sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.url.length !== b.url.length) return a.url.length - b.url.length;
    return a.url < b.url ? -1 : a.url > b.url ? 1 : 0;
  });

  const selected: ScoredSubpageLink[] = [];
  const counts: Record<SubpageBucket, number> = {
    contact: 0,
    prospect: 0,
    offering: 0,
  };

  for (const item of sorted) {
    if (selected.length >= maxSubpages) break;
    if (counts[item.bucket] >= BUCKET_CAPS[item.bucket]) continue;
    counts[item.bucket] += 1;
    selected.push(item);
  }

  return selected;
}
