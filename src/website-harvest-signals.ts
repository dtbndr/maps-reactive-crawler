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

export function extractPageSignals(_input: ExtractPageSignalsInput): HarvestPageSignals {
  return {
    emails: [],
    phones: [],
    socials: [],
    jsonLd: [],
    techSignals: [],
  };
}

export function aggregateSiteSignals(
  _pages: readonly HarvestPageForAggregation[],
  _options?: AggregateSiteSignalsOptions,
): HarvestSiteSignals {
  return {
    emails: [],
    phones: [],
    socials: [],
    jsonLd: [],
    techSignals: [],
  };
}
