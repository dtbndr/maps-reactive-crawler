import type {
  WebsiteStatus,
  WebsiteEvidenceSource,
  PlaceEnrichmentRecord,
  WebsiteStatusCounts,
} from './durable-state.js';

export type {
  WebsiteStatus,
  WebsiteEvidenceSource,
  PlaceEnrichmentRecord,
  WebsiteStatusCounts,
};

export type BaselineWebsiteClassification = {
  websiteStatus: WebsiteStatus;
  websiteEvidenceSource: WebsiteEvidenceSource;
  httpReason: string | null;
};

const SOCIAL_OR_DIRECTORY_DOMAINS: ReadonlySet<string> = new Set([
  // Major social networks
  'facebook.com',
  'fb.com',
  'fb.me',
  'm.me',
  'instagram.com',
  'instagr.am',
  'twitter.com',
  'x.com',
  't.co',
  'tiktok.com',
  'linkedin.com',
  'lnkd.in',
  'youtube.com',
  'youtu.be',
  'pinterest.com',
  'pin.it',
  'snapchat.com',
  'threads.net',
  'threads.com',
  'whatsapp.com',
  'wa.me',
  't.me',
  'telegram.me',
  'telegram.org',
  'reddit.com',
  'tumblr.com',
  'vk.com',
  'wechat.com',
  'weixin.qq.com',
  'line.me',
  'bsky.app',
  'nextdoor.com',
  // Link-in-bio services
  'linktr.ee',
  'linktree.com',
  'bio.link',
  'biolinks.io',
  'beacons.ai',
  'campsite.bio',
  'carrd.co',
  'taplink.cc',
  'lnk.bio',
  'hoo.be',
  'stan.store',
  'milkshake.app',
  'msha.ke',
  'solo.to',
  'allmylinks.com',
  'snipfeed.co',
  'linkin.bio',
  // Major directories, review portals, maps, and third-party marketplaces
  'yelp.com',
  'yelp.co.uk',
  'yelp.ca',
  'yelp.de',
  'yelp.fr',
  'yelp.com.au',
  'tripadvisor.com',
  'tripadvisor.co.uk',
  'tripadvisor.ca',
  'tripadvisor.de',
  'tripadvisor.fr',
  'tripadvisor.com.au',
  'foursquare.com',
  'yellowpages.com',
  'yp.com',
  'yell.com',
  'pagesjaunes.fr',
  'gelbeseiten.de',
  'paginegialle.it',
  'paginasamarillas.es',
  'truelocal.com.au',
  'whitepages.com',
  'superpages.com',
  'bbb.org',
  'trustpilot.com',
  'angi.com',
  'angieslist.com',
  'homeadvisor.com',
  'thumbtack.com',
  'houzz.com',
  'bark.com',
  'mapquest.com',
  'maps.google.com',
  'maps.app.goo.gl',
  'maps.apple.com',
  'g.page',
  'goo.gl',
  'business.site',
  'opentable.com',
  'resy.com',
  'booksy.com',
  'fresha.com',
  'vagaro.com',
  'mindbodyonline.com',
  'ubereats.com',
  'doordash.com',
  'grubhub.com',
  'seamless.com',
  'postmates.com',
  'deliveroo.com',
  'deliveroo.co.uk',
  'just-eat.co.uk',
  'just-eat.com',
  'takeaway.com',
  'lieferando.de',
  'zomato.com',
  'swiggy.com',
  'manta.com',
  'hotfrog.com',
  'chamberofcommerce.com',
  'alignable.com',
  'merchantcircle.com',
  'local.yahoo.com',
  'kompass.com',
  'crunchbase.com',
  'glassdoor.com',
  'indeed.com',
  'booking.com',
  'airbnb.com',
  'expedia.com',
  'hotels.com',
  'vrbo.com',
  'agoda.com',
  'zocdoc.com',
  'healthgrades.com',
  'vitals.com',
  'psychologytoday.com',
  'avvo.com',
  'justia.com',
  'findlaw.com',
  'zillow.com',
  'realtor.com',
  'redfin.com',
]);

function extractNormalizedHostname(hostnameOrUrl: string): string | null {
  const trimmed = hostnameOrUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed.includes('://') ? trimmed : `https://${trimmed}`);
    const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
    return host || null;
  } catch {
    return null;
  }
}

export function isSocialOrDirectoryHost(hostnameOrUrl: string): boolean {
  const host = extractNormalizedHostname(hostnameOrUrl);
  if (!host) return false;
  if (SOCIAL_OR_DIRECTORY_DOMAINS.has(host)) return true;
  let dot = host.indexOf('.');
  while (dot !== -1) {
    const suffix = host.slice(dot + 1);
    if (SOCIAL_OR_DIRECTORY_DOMAINS.has(suffix)) return true;
    dot = host.indexOf('.', dot + 1);
  }
  return false;
}

export function classifyBaselineWebsite(
  website: string | null | undefined,
): BaselineWebsiteClassification {
  if (website === null || website === undefined) {
    return {
      websiteStatus: 'unverified',
      websiteEvidenceSource: 'none',
      httpReason: null,
    };
  }
  const trimmed = website.trim();
  if (!trimmed) {
    return {
      websiteStatus: 'unverified',
      websiteEvidenceSource: 'none',
      httpReason: null,
    };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      websiteStatus: 'broken_or_parked',
      websiteEvidenceSource: 'maps_discovery',
      httpReason: 'invalid_url',
    };
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) {
    return {
      websiteStatus: 'broken_or_parked',
      websiteEvidenceSource: 'maps_discovery',
      httpReason: 'invalid_url',
    };
  }
  if (isSocialOrDirectoryHost(parsed.hostname)) {
    return {
      websiteStatus: 'social_or_directory',
      websiteEvidenceSource: 'maps_discovery',
      httpReason: 'social_or_directory',
    };
  }
  return {
    websiteStatus: 'unverified',
    websiteEvidenceSource: 'maps_discovery',
    httpReason: null,
  };
}

const NAMED_HTML_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  copy: '©',
  reg: '®',
  trade: '™',
  hellip: '…',
};

function decodeHtmlEntities(input: string): string {
  return input.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z][a-zA-Z0-9]+);/g, (match, entity: string) => {
    if (entity.startsWith('#x') || entity.startsWith('#X')) {
      const code = Number.parseInt(entity.slice(2), 16);
      if (Number.isInteger(code) && code >= 0 && code <= 0x10ffff) {
        return String.fromCodePoint(code);
      }
      return match;
    }
    if (entity.startsWith('#')) {
      const code = Number.parseInt(entity.slice(1), 10);
      if (Number.isInteger(code) && code >= 0 && code <= 0x10ffff) {
        return String.fromCodePoint(code);
      }
      return match;
    }
    const named = NAMED_HTML_ENTITIES[entity.toLowerCase()];
    return named !== undefined ? named : match;
  });
}

export function extractHtmlTitle(html: string): string | null {
  const match = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  if (!match) return null;
  const decoded = decodeHtmlEntities(match[1]);
  const normalized = decoded.replace(/\s+/g, ' ').trim();
  return normalized.length > 0 ? normalized : null;
}

const PARKED_PAGE_PATTERNS: readonly RegExp[] = [
  /\b(?:this\s+)?domain(?:\s+name)?\s+(?:is\s+for\s+sale|may\s+be\s+for\s+sale|has\s+expired|is\s+parked)\b/i,
  /\bbuy\s+this\s+domain\b/i,
  /\binquire\s+about\s+this\s+domain\b/i,
  /\b(?:web\s*page|website|domain)\s+is\s+parked(?:\s+free)?\b/i,
  /\bparked\s+free,?\s+courtesy\s+of\b/i,
  /\bsedo\s+domain\s+parking\b/i,
  /\bsedoparking\.com\b/i,
  /\bparkingcrew\.net\b/i,
  /\bgodaddy\s+domain\s+parking\b/i,
  /\bnamecheap\s+parking\b/i,
  /\bafternic\.com\b/i,
  /\bhugedomains\.com\b/i,
  /\bdan\.com\/buy-domain\b/i,
  /\bdomain\s+name\s+has\s+been\s+registered\b/i,
  /\bfuture\s+home\s+of\s+something\s+quite\s+cool\b/i,
];

const PARKED_TITLE_PATTERNS: readonly RegExp[] = [
  /\bdomain\s+(?:is\s+)?for\s+sale\b/i,
  /\bis\s+for\s+sale\b/i,
  /\bparked\s+domain\b/i,
  /\bdomain\s+parked\b/i,
];

export function detectParkedPage(html: string, title?: string | null): boolean {
  const resolvedTitle = title !== undefined ? title : extractHtmlTitle(html);
  if (resolvedTitle) {
    for (const pattern of PARKED_TITLE_PATTERNS) {
      if (pattern.test(resolvedTitle)) return true;
    }
  }
  const combined = resolvedTitle ? `${resolvedTitle}\n${html}` : html;
  for (const pattern of PARKED_PAGE_PATTERNS) {
    if (pattern.test(combined)) return true;
  }
  return false;
}

export function detectWafChallenge(html: string, title?: string | null): boolean {
  const resolvedTitle = title !== undefined ? title : extractHtmlTitle(html);
  const normalizedTitle = resolvedTitle ? resolvedTitle.trim().toLowerCase() : '';
  if (
    normalizedTitle === 'just a moment...' ||
    normalizedTitle === 'attention required! | cloudflare'
  ) {
    return true;
  }
  return (
    html.includes('cf-browser-verification') ||
    html.includes('_cf_chl_opt') ||
    html.includes('challenge-platform/h/')
  );
}
