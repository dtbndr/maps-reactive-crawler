import { parse } from 'node-html-parser';

import type { HarvestStatus } from './website-harvest-html.js';

export const DEFAULT_MAX_JSONLD_NODES = 5;

export type HarvestJsonLdSummary = {
  types: string[];
  name: string | null;
  email: string | null;
  telephone: string | null;
  address: string | null;
  sameAs: string[];
};

export type HarvestPageSignals = {
  emails: string[];
  phones: string[];
  socials: string[];
  jsonLd: HarvestJsonLdSummary[];
  techSignals: string[];
};

export type ExtractPageSignalsInput = {
  html: string;
  cleanText: string;
  pageUrl: string;
  siteHost?: string;
};

export type HarvestPageForAggregation = {
  status: HarvestStatus;
  finalUrl: string | null;
  signals: HarvestPageSignals;
};

export type HarvestSiteSignals = {
  emails: string[];
  phones: string[];
  socials: string[];
  jsonLd: HarvestJsonLdSummary[];
  techSignals: string[];
};

export type AggregateSiteSignalsOptions = {
  maxJsonLdNodes?: number;
};

// --- Shared constants ---

const TRACKING_QUERY_PARAMS: ReadonlySet<string> = new Set([
  'gclid',
  'fbclid',
  'msclkid',
  'mc_cid',
  'mc_eid',
]);

const TWO_PART_CCTLDS: ReadonlySet<string> = new Set([
  'co.uk',
  'org.uk',
  'ac.uk',
  'gov.uk',
  'me.uk',
  'net.uk',
  'com.au',
  'net.au',
  'org.au',
  'edu.au',
  'gov.au',
  'co.nz',
  'org.nz',
  'net.nz',
  'co.jp',
  'or.jp',
  'ne.jp',
  'co.za',
  'org.za',
  'com.br',
  'org.br',
  'net.br',
  'com.mx',
  'org.mx',
  'com.sg',
  'com.hk',
  'co.in',
  'org.in',
  'net.in',
  'co.kr',
  'co.il',
  'com.tr',
  'com.ar',
  'com.co',
  'com.pe',
  'com.my',
  'com.ph',
  'com.tw',
  'co.id',
  'co.th',
  'com.vn',
  'com.cn',
  'com.ua',
  'co.ke',
  'com.ng',
  'com.eg',
  'com.sa',
  'com.pk',
]);

const FREE_EMAIL_DOMAINS: ReadonlySet<string> = new Set([
  'gmail.com',
  'googlemail.com',
  'yahoo.com',
  'yahoo.co.uk',
  'yahoo.ca',
  'yahoo.com.au',
  'outlook.com',
  'hotmail.com',
  'hotmail.co.uk',
  'live.com',
  'msn.com',
  'icloud.com',
  'me.com',
  'mac.com',
  'aol.com',
  'protonmail.com',
  'proton.me',
  'pm.me',
  'zoho.com',
  'fastmail.com',
  'gmx.com',
  'gmx.de',
  'gmx.net',
  'mail.com',
  'yandex.com',
  'yandex.ru',
  'comcast.net',
  'verizon.net',
  'att.net',
  'sbcglobal.net',
  'bellsouth.net',
  'cox.net',
  'charter.net',
  'earthlink.net',
  'btinternet.com',
  'sky.com',
  'virginmedia.com',
  'telus.net',
  'shaw.ca',
  'rogers.com',
  'optusnet.com.au',
  'bigpond.com',
  'bigpond.net.au',
]);

const PLACEHOLDER_EMAIL_DOMAINS: ReadonlySet<string> = new Set([
  'example.com',
  'example.org',
  'example.net',
  'test.com',
  'domain.com',
  'yourdomain.com',
  'yoursite.com',
  'email.com',
  'sentry.io',
  'wixpress.com',
  'localhost',
]);

const ASSET_EMAIL_EXTENSIONS: ReadonlySet<string> = new Set([
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'svg',
  'ico',
  'bmp',
  'avif',
  'tiff',
  'tif',
  'css',
  'js',
  'mjs',
  'cjs',
  'map',
  'woff',
  'woff2',
  'ttf',
  'otf',
  'eot',
  'pdf',
  'zip',
  'mp4',
  'mp3',
  'webm',
]);

const NOREPLY_LOCAL_PATTERN = /^(?:no[-_.]?reply|do[-_.]?not[-_.]?reply|mailer[-_.]?daemon)(?:[+._-]|$)/i;

const TARGET_JSONLD_TYPES: ReadonlySet<string> = new Set([
  'Organization',
  'LocalBusiness',
  'Restaurant',
  'Dentist',
  'Plumber',
  'Electrician',
  'AutoRepair',
  'MedicalClinic',
  'LegalService',
  'FinancialService',
  'RealEstateAgent',
  'Store',
  'HomeAndConstructionBusiness',
  'ProfessionalService',
  'HealthAndBeautyBusiness',
  'LodgingBusiness',
  'FoodEstablishment',
]);

const EXCLUDED_FALLBACK_JSONLD_TYPES: ReadonlySet<string> = new Set([
  'WebPage',
  'WebSite',
  'BreadcrumbList',
  'Offer',
  'Review',
]);

const REJECTED_SOCIAL_PATH_PATTERNS: readonly RegExp[] = [
  /\/posts(?:\/|$)/i,
  /\/reels?(?:\/|$)/i,
  /\/stories(?:\/|$)/i,
  /\/sharer(?:\.php|\/|$)/i,
  /\/share(?:\/|\.php|article|$)/i,
  /\/p(?:\/|$)/i,
  /\/status(?:\/|$)/i,
  /\/intent(?:\/|$)/i,
];

const REJECTED_SOCIAL_EXACT_PATHS: ReadonlySet<string> = new Set([
  '/',
  '/home',
  '/login',
  '/signup',
  '/watch',
  '/explore',
  '/hashtag',
]);

type TechRule = {
  id: string;
  patterns: readonly RegExp[];
};

const TECH_FINGERPRINT_RULES: readonly TechRule[] = [
  {
    id: 'google_ads',
    patterns: [
      /googleadservices\.com\/pagead/i,
      /googlesyndication\.com/i,
      /gtag\s*\(\s*['"]config['"]\s*,\s*['"]AW-\d+/i,
      /\bAW-\d{6,}\b/,
    ],
  },
  {
    id: 'gtm',
    patterns: [
      /googletagmanager\.com\/gtm\.js/i,
      /googletagmanager\.com\/ns\.html/i,
      /\bGTM-[A-Z0-9]{4,}\b/,
    ],
  },
  {
    id: 'ga4',
    patterns: [
      /googletagmanager\.com\/gtag\/js\?[^"'<>]*\bid=G-[A-Z0-9]{6,}/i,
      /gtag\s*\(\s*['"]config['"]\s*,\s*['"]G-[A-Z0-9]{6,}['"]/i,
    ],
  },
  {
    id: 'meta_pixel',
    patterns: [
      /connect\.facebook\.net\/[^"'<>]*fbevents\.js/i,
      /fbq\s*\(\s*['"]init['"]/i,
      /facebook\.com\/tr\?id=/i,
    ],
  },
  {
    id: 'callrail',
    patterns: [/cdn\.callrail\.com/i, /callrail\.com\/companies\//i],
  },
  {
    id: 'calendly',
    patterns: [/calendly\.com\//i, /assets\.calendly\.com/i],
  },
  {
    id: 'servicetitan',
    patterns: [/servicetitan\.com/i, /\bst-widget\b/i],
  },
  {
    id: 'housecall_pro',
    patterns: [/housecallpro\.com/i],
  },
  {
    id: 'acuity',
    patterns: [/acuityscheduling\.com/i],
  },
  {
    id: 'square_appointments',
    patterns: [/squareup\.com\/appointments/i, /square\.site\/book/i],
  },
  {
    id: 'opentable',
    patterns: [/opentable\.com\//i, /opentable\.co\.uk\//i],
  },
  {
    id: 'resy',
    patterns: [/resy\.com\//i, /widgets\.resy\.com/i],
  },
  {
    id: 'toast',
    patterns: [/toasttab\.com/i],
  },
  {
    id: 'mindbody',
    patterns: [/mindbodyonline\.com/i, /healcode\.com/i],
  },
  {
    id: 'shopify',
    patterns: [/cdn\.shopify\.com/i, /\.myshopify\.com/i, /Shopify\.theme\b/, /\bshopify-section\b/i],
  },
  {
    id: 'wordpress',
    patterns: [
      /\/wp-content\//i,
      /\/wp-includes\//i,
      /<meta[^>]+name=["']generator["'][^>]+content=["'][^"']*wordpress/i,
    ],
  },
  {
    id: 'wix',
    patterns: [
      /wixstatic\.com/i,
      /parastorage\.com/i,
      /<meta[^>]+name=["']generator["'][^>]+content=["'][^"']*wix\.com/i,
    ],
  },
  {
    id: 'squarespace',
    patterns: [
      /squarespace\.com/i,
      /squarespace-cdn\.com/i,
      /Static\.SQUARESPACE_CONTEXT\b/,
    ],
  },
];

// --- Helpers ---

function compareLexical(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function extractApexDomain(hostname: string): string | null {
  let clean = hostname.trim().toLowerCase().replace(/\.+$/, '');
  if (!clean) return null;
  if (clean.startsWith('www.')) {
    clean = clean.slice(4);
  }
  const parts = clean.split('.').filter(Boolean);
  if (parts.length < 2) return null;
  const lastTwo = `${parts[parts.length - 2]}.${parts[parts.length - 1]}`;
  if (TWO_PART_CCTLDS.has(lastTwo) && parts.length >= 3) {
    return `${parts[parts.length - 3]}.${lastTwo}`;
  }
  return lastTwo;
}

function resolveSiteApex(pageUrl: string, siteHost?: string): string | null {
  if (siteHost) {
    const trimmed = siteHost.trim();
    if (trimmed) {
      try {
        const parsed = new URL(trimmed.includes('://') ? trimmed : `https://${trimmed}`);
        return extractApexDomain(parsed.hostname);
      } catch {
        return extractApexDomain(trimmed);
      }
    }
  }
  try {
    const parsed = new URL(pageUrl.trim());
    return extractApexDomain(parsed.hostname);
  } catch {
    return null;
  }
}

// --- Email extraction & filtering ---

const EMAIL_PATTERN = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,24}/g;

function normalizeAndFilterEmail(raw: string, siteApex: string | null): string | null {
  const trimmed = raw
    .trim()
    .replace(/^mailto:/i, '')
    .split('?', 1)[0]
    .trim()
    .replace(/^\.+|\.+$/g, '')
    .toLowerCase();

  const atIndex = trimmed.indexOf('@');
  if (atIndex <= 0 || atIndex !== trimmed.lastIndexOf('@')) {
    return null;
  }

  const localPart = trimmed.slice(0, atIndex);
  const domain = trimmed.slice(atIndex + 1).replace(/^\.+|\.+$/g, '');
  if (!localPart || !domain || !domain.includes('.')) {
    return null;
  }

  if (NOREPLY_LOCAL_PATTERN.test(localPart)) {
    return null;
  }

  const tld = domain.slice(domain.lastIndexOf('.') + 1);
  if (ASSET_EMAIL_EXTENSIONS.has(tld)) {
    return null;
  }

  if (PLACEHOLDER_EMAIL_DOMAINS.has(domain)) {
    return null;
  }

  const emailApex = extractApexDomain(domain);
  if (emailApex && PLACEHOLDER_EMAIL_DOMAINS.has(emailApex)) {
    return null;
  }

  if (FREE_EMAIL_DOMAINS.has(domain)) {
    return `${localPart}@${domain}`;
  }

  if (siteApex && emailApex === siteApex) {
    return `${localPart}@${domain}`;
  }

  return null;
}

function extractEmailsFromText(text: string, siteApex: string | null, out: Set<string>): void {
  if (!text) return;
  for (const match of text.matchAll(EMAIL_PATTERN)) {
    const filtered = normalizeAndFilterEmail(match[0], siteApex);
    if (filtered) {
      out.add(filtered);
    }
  }
}

// --- Phone extraction & validation (NEVER run on raw HTML) ---

// Horizontal whitespace ONLY ([\p{Zs}\t]) so candidates never bridge newlines.
const CLEAN_TEXT_PHONE_PATTERN =
  /(?<![\dA-Za-z.])(?:\+[\p{Zs}\t]?)?(?:\(\d{1,5}\)|\d+)(?:[\p{Zs}\t.\-–—()]*\d)+(?![\dA-Za-z])/gu;

const HORIZONTAL_WS_PATTERN = /[\p{Zs}\t]+/gu;
const INTERNAL_SEPARATOR_PATTERN = /[\p{Zs}\t.\-–—()]/u;
const YEAR_RANGE_PATTERN = /^(?:19|20)\d{2}[\p{Zs}\t]*[-–—][\p{Zs}\t]*(?:19|20)\d{2}$/u;
const ISO_DATE_PATTERN = /^(?:19|20)\d{2}[-./](?:0?[1-9]|1[0-2])[-./](?:0?[1-9]|[12]\d|3[01])$/;
const DMY_OR_MDY_DATE_PATTERN =
  /^(?:0?[1-9]|[12]\d|3[01])[-./](?:0?[1-9]|[12]\d|3[01])[-./](?:19|20)\d{2}$/;
const FOUR_PART_DOTTED_PATTERN = /^\d+\.\d+\.\d+\.\d+(?:\.\d+)*$/;
const THREE_PART_VERSION_PATTERN = /^\d{1,2}\.\d{1,3}\.\d{1,5}$/;

function collapseHorizontalWhitespace(input: string): string {
  return input.replace(HORIZONTAL_WS_PATTERN, ' ').trim();
}

function hasBalancedParens(value: string): boolean {
  let depth = 0;
  for (const ch of value) {
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth < 0) return false;
    }
  }
  return depth === 0;
}

function normalizeAndValidatePhone(
  raw: string,
  options: { requirePlusOrSeparator: boolean },
): { display: string; digits: string; hasPlus: boolean } | null {
  const cleaned = collapseHorizontalWhitespace(raw.replace(/^tel:/i, '').split(/[;?]/, 1)[0]);
  if (!cleaned) return null;
  if (/[\r\n]/.test(cleaned)) return null;

  const trimmed = cleaned.replace(/^[\s.,;:]+|[\s.,;:]+$/g, '');
  if (!trimmed || !hasBalancedParens(trimmed)) return null;

  const hasPlus = trimmed.startsWith('+');
  const digits = trimmed.replace(/\D/g, '');
  if (digits.length < 7 || digits.length > 15) {
    return null;
  }

  if (/^0+$/.test(digits)) {
    return null;
  }

  if (options.requirePlusOrSeparator && !hasPlus && !INTERNAL_SEPARATOR_PATTERN.test(trimmed)) {
    return null;
  }

  if (
    YEAR_RANGE_PATTERN.test(trimmed) ||
    ISO_DATE_PATTERN.test(trimmed) ||
    DMY_OR_MDY_DATE_PATTERN.test(trimmed)
  ) {
    return null;
  }

  if (!hasPlus) {
    if (FOUR_PART_DOTTED_PATTERN.test(trimmed)) {
      return null;
    }
    if (THREE_PART_VERSION_PATTERN.test(trimmed)) {
      return null;
    }
  }

  return {
    display: trimmed,
    digits,
    hasPlus,
  };
}

function addPhoneToMap(
  phoneMap: Map<string, { display: string; hasPlus: boolean }>,
  candidate: { display: string; digits: string; hasPlus: boolean },
): void {
  const existing = phoneMap.get(candidate.digits);
  if (!existing) {
    phoneMap.set(candidate.digits, { display: candidate.display, hasPlus: candidate.hasPlus });
    return;
  }
  if (!existing.hasPlus && candidate.hasPlus) {
    phoneMap.set(candidate.digits, { display: candidate.display, hasPlus: true });
  }
}

function extractPhonesFromCleanText(
  cleanText: string,
  phoneMap: Map<string, { display: string; hasPlus: boolean }>,
): void {
  if (!cleanText) return;
  for (const match of cleanText.matchAll(CLEAN_TEXT_PHONE_PATTERN)) {
    const validated = normalizeAndValidatePhone(match[0], { requirePlusOrSeparator: true });
    if (validated) {
      addPhoneToMap(phoneMap, validated);
    }
  }
}

// --- Social profile extraction & normalization ---

function unwrapFacebookRedirector(url: URL): URL | null {
  const host = url.hostname.toLowerCase();
  if (host !== 'l.facebook.com' && host !== 'lm.facebook.com') {
    return url;
  }
  const target = url.searchParams.get('u');
  if (!target) return null;
  try {
    const unwrapped = new URL(target);
    if (unwrapped.protocol !== 'http:' && unwrapped.protocol !== 'https:') {
      return null;
    }
    return unwrapped;
  } catch {
    return null;
  }
}

function resolveCanonicalSocialHost(hostname: string): string | null {
  const host = hostname.toLowerCase().replace(/\.+$/, '');
  if (
    host === 'facebook.com' ||
    host.endsWith('.facebook.com') ||
    host === 'fb.com' ||
    host.endsWith('.fb.com')
  ) {
    if (host === 'l.facebook.com' || host === 'lm.facebook.com') return null;
    return 'www.facebook.com';
  }
  if (host === 'instagram.com' || host.endsWith('.instagram.com')) {
    return 'www.instagram.com';
  }
  if (host === 'linkedin.com' || host.endsWith('.linkedin.com')) {
    return 'www.linkedin.com';
  }
  if (
    host === 'twitter.com' ||
    host.endsWith('.twitter.com') ||
    host === 'x.com' ||
    host.endsWith('.x.com')
  ) {
    return 'x.com';
  }
  if (host === 'youtube.com' || host.endsWith('.youtube.com')) {
    return 'www.youtube.com';
  }
  if (host === 'tiktok.com' || host.endsWith('.tiktok.com')) {
    return 'www.tiktok.com';
  }
  if (host === 'pinterest.com' || host.endsWith('.pinterest.com')) {
    return 'www.pinterest.com';
  }
  return null;
}

function normalizeSocialUrl(rawUrl: string, baseUrl: URL | null): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;

  let parsed: URL;
  try {
    parsed = baseUrl ? new URL(trimmed, baseUrl) : new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }

  const unwrapped = unwrapFacebookRedirector(parsed);
  if (!unwrapped) return null;

  const canonicalHost = resolveCanonicalSocialHost(unwrapped.hostname);
  if (!canonicalHost) return null;

  const pathname = unwrapped.pathname.replace(/\/+$/, '') || '/';
  const lowerPath = pathname.toLowerCase();

  if (REJECTED_SOCIAL_EXACT_PATHS.has(lowerPath)) {
    return null;
  }

  for (const pattern of REJECTED_SOCIAL_PATH_PATTERNS) {
    if (pattern.test(pathname)) {
      return null;
    }
  }

  // Preserve case for YouTube /channel/UC... IDs; lowercase handles elsewhere for deterministic dedupe.
  const normalizedPath =
    canonicalHost === 'www.youtube.com' && lowerPath.startsWith('/channel/')
      ? pathname
      : lowerPath;

  return `https://${canonicalHost}${normalizedPath}`;
}

// --- JSON-LD extraction ---

function normalizeJsonLdType(rawType: string): string {
  return rawType
    .trim()
    .replace(/^https?:\/\/schema\.org\//i, '')
    .replace(/^schema:/i, '')
    .trim();
}

function extractJsonLdTypes(raw: unknown): string[] {
  const values: string[] = [];
  if (typeof raw === 'string') {
    const normalized = normalizeJsonLdType(raw);
    if (normalized) values.push(normalized);
  } else if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === 'string') {
        const normalized = normalizeJsonLdType(item);
        if (normalized && !values.includes(normalized)) {
          values.push(normalized);
        }
      }
    }
  }
  return values;
}

function extractStringList(raw: unknown): string[] {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    return trimmed ? [trimmed] : [];
  }
  if (Array.isArray(raw)) {
    const out: string[] = [];
    for (const item of raw) {
      if (typeof item === 'string') {
        const trimmed = item.trim();
        if (trimmed && !out.includes(trimmed)) {
          out.push(trimmed);
        }
      }
    }
    return out;
  }
  return [];
}

function formatJsonLdAddress(raw: unknown): string | null {
  if (typeof raw === 'string') {
    const trimmed = raw.replace(/\s+/g, ' ').trim();
    return trimmed || null;
  }
  if (Array.isArray(raw)) {
    for (const item of raw) {
      const formatted = formatJsonLdAddress(item);
      if (formatted) return formatted;
    }
    return null;
  }
  if (raw && typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    const parts: string[] = [];
    for (const key of [
      'streetAddress',
      'addressLocality',
      'addressRegion',
      'postalCode',
      'addressCountry',
    ]) {
      const val = obj[key];
      if (typeof val === 'string') {
        const trimmed = val.replace(/\s+/g, ' ').trim();
        if (trimmed) parts.push(trimmed);
      } else if (key === 'addressCountry' && val && typeof val === 'object') {
        const countryName = (val as Record<string, unknown>).name;
        if (typeof countryName === 'string') {
          const trimmed = countryName.replace(/\s+/g, ' ').trim();
          if (trimmed) parts.push(trimmed);
        }
      }
    }
    return parts.length > 0 ? parts.join(', ') : null;
  }
  return null;
}

function collectJsonLdNodes(value: unknown, out: Record<string, unknown>[]): void {
  if (Array.isArray(value)) {
    for (const item of value) {
      collectJsonLdNodes(item, out);
    }
    return;
  }
  if (!value || typeof value !== 'object') {
    return;
  }
  const obj = value as Record<string, unknown>;
  out.push(obj);
  if (Array.isArray(obj['@graph'])) {
    for (const item of obj['@graph']) {
      collectJsonLdNodes(item, out);
    }
  }
}

function jsonLdKey(summary: HarvestJsonLdSummary): string {
  return JSON.stringify(summary);
}

function extractJsonLdSummary(
  node: Record<string, unknown>,
): {
  summary: HarvestJsonLdSummary;
  allEmails: string[];
  allTelephones: string[];
} | null {
  const types = extractJsonLdTypes(node['@type']);
  const name = typeof node.name === 'string' ? node.name.replace(/\s+/g, ' ').trim() || null : null;

  const rawEmails = extractStringList(node.email).map((v) => v.replace(/^mailto:/i, '').trim()).filter(Boolean);
  const rawTelephones = extractStringList(node.telephone).map((v) => v.replace(/^tel:/i, '').trim()).filter(Boolean);
  const address = formatJsonLdAddress(node.address);
  const sameAs = extractStringList(node.sameAs);

  const email = rawEmails[0] ?? null;
  const telephone = rawTelephones[0] ?? null;

  const matchesTargetType = types.some((t) => TARGET_JSONLD_TYPES.has(t));
  const hasExcludedType = types.some((t) => EXCLUDED_FALLBACK_JSONLD_TYPES.has(t));
  const matchesFallback =
    !hasExcludedType && name !== null && (address !== null || telephone !== null || email !== null);

  if (!matchesTargetType && !matchesFallback) {
    return null;
  }

  return {
    summary: {
      types,
      name,
      email,
      telephone,
      address,
      sameAs,
    },
    allEmails: rawEmails,
    allTelephones: rawTelephones,
  };
}

// --- Tech fingerprints ---

function extractTechSignals(html: string): string[] {
  if (!html) return [];
  const found: string[] = [];
  for (const rule of TECH_FINGERPRINT_RULES) {
    if (rule.patterns.some((pattern) => pattern.test(html))) {
      found.push(rule.id);
    }
  }
  return found.sort(compareLexical);
}

// --- Public per-page extraction ---

export function extractPageSignals(input: ExtractPageSignalsInput): HarvestPageSignals {
  const { html, cleanText, pageUrl, siteHost } = input;
  const siteApex = resolveSiteApex(pageUrl, siteHost);

  let baseUrl: URL | null = null;
  try {
    baseUrl = new URL(pageUrl.trim());
  } catch {
    baseUrl = null;
  }

  const emails = new Set<string>();
  const phoneMap = new Map<string, { display: string; hasPlus: boolean }>();
  const socials = new Set<string>();
  const jsonLd: HarvestJsonLdSummary[] = [];
  const seenJsonLd = new Set<string>();

  if (html) {
    const root = parse(html);

    // 1. Raw HTML pass: a[href] for mailto:, tel:, and social profiles
    for (const anchor of root.querySelectorAll('a[href]')) {
      const rawHref = anchor.getAttribute('href')?.trim();
      if (!rawHref) continue;

      if (/^mailto:/i.test(rawHref)) {
        const body = safeDecodeURIComponent(rawHref.slice(7).split('?', 1)[0]);
        for (const part of body.split(/[,;]/)) {
          const filtered = normalizeAndFilterEmail(part, siteApex);
          if (filtered) emails.add(filtered);
        }
        continue;
      }

      if (/^tel:/i.test(rawHref)) {
        const decoded = safeDecodeURIComponent(rawHref.slice(4));
        const validated = normalizeAndValidatePhone(decoded, { requirePlusOrSeparator: false });
        if (validated) {
          addPhoneToMap(phoneMap, validated);
        }
        continue;
      }

      const social = normalizeSocialUrl(rawHref, baseUrl);
      if (social) {
        socials.add(social);
      }
    }

    // 2. Raw HTML pass: JSON-LD scripts
    for (const script of root.querySelectorAll('script')) {
      const rawType = script.getAttribute('type')?.split(';', 1)[0].trim().toLowerCase();
      if (rawType !== 'application/ld+json') continue;
      const content = script.text?.trim();
      if (!content) continue;

      let parsed: unknown;
      try {
        parsed = JSON.parse(content);
      } catch {
        continue;
      }

      const nodes: Record<string, unknown>[] = [];
      collectJsonLdNodes(parsed, nodes);

      for (const node of nodes) {
        const extracted = extractJsonLdSummary(node);
        if (!extracted) continue;

        for (const emailCandidate of extracted.allEmails) {
          const filtered = normalizeAndFilterEmail(emailCandidate, siteApex);
          if (filtered) emails.add(filtered);
        }

        for (const phoneCandidate of extracted.allTelephones) {
          const validated = normalizeAndValidatePhone(phoneCandidate, {
            requirePlusOrSeparator: false,
          });
          if (validated) {
            addPhoneToMap(phoneMap, validated);
          }
        }

        for (const sameAsUrl of extracted.summary.sameAs) {
          const social = normalizeSocialUrl(sameAsUrl, baseUrl);
          if (social) socials.add(social);
        }

        const key = jsonLdKey(extracted.summary);
        if (!seenJsonLd.has(key) && jsonLd.length < DEFAULT_MAX_JSONLD_NODES) {
          seenJsonLd.add(key);
          jsonLd.push(extracted.summary);
        }
      }
    }
  }

  // 3. Visible-text pass: emails & phones ONLY from cleanText (NEVER raw HTML)
  extractEmailsFromText(cleanText, siteApex, emails);
  extractPhonesFromCleanText(cleanText, phoneMap);

  // 4. Raw HTML pass: tech fingerprints
  const techSignals = extractTechSignals(html);

  return {
    emails: [...emails].sort(compareLexical),
    phones: [...phoneMap.values()].map((p) => p.display).sort(compareLexical),
    socials: [...socials].sort(compareLexical),
    jsonLd,
    techSignals,
  };
}

// --- Multi-page deterministic site aggregation ---

function normalizeFinalUrlForDedupe(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  try {
    const parsed = new URL(trimmed);
    parsed.protocol = parsed.protocol.toLowerCase();
    parsed.hostname = parsed.hostname.toLowerCase().replace(/\.+$/, '');
    if (
      (parsed.protocol === 'http:' && parsed.port === '80') ||
      (parsed.protocol === 'https:' && parsed.port === '443')
    ) {
      parsed.port = '';
    }
    parsed.username = '';
    parsed.password = '';
    parsed.hash = '';
    if (parsed.pathname.length > 1 && parsed.pathname.endsWith('/')) {
      parsed.pathname = parsed.pathname.replace(/\/+$/, '') || '/';
    }

    const keysToDelete: string[] = [];
    for (const key of parsed.searchParams.keys()) {
      const lower = key.toLowerCase();
      if (lower.startsWith('utm_') || TRACKING_QUERY_PARAMS.has(lower)) {
        keysToDelete.push(key);
      }
    }
    for (const key of keysToDelete) {
      parsed.searchParams.delete(key);
    }
    parsed.searchParams.sort();
    return parsed.href;
  } catch {
    return trimmed;
  }
}

export function aggregateSiteSignals(
  pages: readonly HarvestPageForAggregation[],
  options?: AggregateSiteSignalsOptions,
): HarvestSiteSignals {
  const maxJsonLdNodes =
    typeof options?.maxJsonLdNodes === 'number' && Number.isFinite(options.maxJsonLdNodes)
      ? Math.max(0, Math.floor(options.maxJsonLdNodes))
      : DEFAULT_MAX_JSONLD_NODES;

  const seenFinalUrls = new Set<string>();
  const emails = new Set<string>();
  const phoneMap = new Map<string, { display: string; hasPlus: boolean }>();
  const socials = new Set<string>();
  const techSignals = new Set<string>();
  const jsonLd: HarvestJsonLdSummary[] = [];
  const seenJsonLd = new Set<string>();

  for (const page of pages) {
    if (page.status !== 'ok') {
      continue;
    }

    if (page.finalUrl !== null && page.finalUrl.trim() !== '') {
      const normalizedUrl = normalizeFinalUrlForDedupe(page.finalUrl);
      if (seenFinalUrls.has(normalizedUrl)) {
        continue;
      }
      seenFinalUrls.add(normalizedUrl);
    }

    for (const email of page.signals.emails) {
      const normalized = email.trim().toLowerCase();
      if (normalized) emails.add(normalized);
    }

    for (const phone of page.signals.phones) {
      const validated = normalizeAndValidatePhone(phone, { requirePlusOrSeparator: false });
      if (validated) {
        addPhoneToMap(phoneMap, validated);
      }
    }

    for (const social of page.signals.socials) {
      const normalized = social.trim();
      if (normalized) socials.add(normalized);
    }

    for (const tech of page.signals.techSignals) {
      const normalized = tech.trim();
      if (normalized) techSignals.add(normalized);
    }

    for (const node of page.signals.jsonLd) {
      if (jsonLd.length >= maxJsonLdNodes) break;
      const key = jsonLdKey(node);
      if (!seenJsonLd.has(key)) {
        seenJsonLd.add(key);
        jsonLd.push(node);
      }
    }
  }

  return {
    emails: [...emails].sort(compareLexical),
    phones: [...phoneMap.values()].map((p) => p.display).sort(compareLexical),
    socials: [...socials].sort(compareLexical),
    jsonLd,
    techSignals: [...techSignals].sort(compareLexical),
  };
}
