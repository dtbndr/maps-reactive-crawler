// Pure mapping only: no credentials, network, scheduling or provider identity claims.
import { cellCenter, cellKey, isCellEligible } from './index.js';
import type { Attempt, TraversalState, WebResult } from './traversal.js';
import type { ProviderBinding } from './durable-state.js';

/** Maps a persisted dispatched attempt, not a work-ID-derived coordinate. No transport is performed. */
export function mapAdmittedDiscoveryRequest(state: TraversalState, attempt: Attempt, binding: ProviderBinding) {
  const persisted = state.attempts.find(item => item.id === attempt.id);
  const key = attempt.cellKey;
  const match = /^(-?\d+),(-?\d+)$/.exec(key);
  if (!persisted || persisted.cellKey !== key || persisted.status !== 'dispatched' || !state.admitted.includes(key) || state.cells[key]?.outcome !== 'running' || !match) throw new Error('Attempt is not for an admitted eligible running cell');
  const column = Number(match[1]), row = Number(match[2]);
  if (!Number.isSafeInteger(column) || !Number.isSafeInteger(row) || cellKey(column, row) !== key || !isCellEligible(state.geometry, column, row)) throw new Error('Attempt is not for an admitted eligible cell');
  const center = cellCenter(state.geometry, column, row);
  return mapDiscoveryRequest({ country: binding.country, keyword: binding.keyword, zoom: binding.zoom, limit: binding.limitPerInput, lat: center.latitude, lon: center.longitude });
}
type RecordValue = Record<string, unknown>;
type Gap = { kind: 'gap'; reason: string };
export type Candidate = {
  name: string;
  placeId: string;
  coordinates?: { lat: number; lon: number };
  address?: string;
  url?: string;
  category?: string;
  rating?: number;
  reviewsCount?: number;
  phoneNumber?: string;
  website?: string;
  openHours?: Record<string, unknown>;
  permanentlyClosed?: boolean;
  temporarilyClosed?: boolean;
  isClaimed?: boolean;
  allCategories?: string[];
  cid?: string;
  reservationLink?: string;
  webResults?: WebResult[];
  description?: string;
  about?: unknown[];
  servicesProvided?: unknown[];
};
type Results = Gap | { kind: 'results'; candidates: Candidate[]; gap: boolean; expand: boolean };
const gap = (reason = 'unrecognized-response'): Gap => ({ kind: 'gap', reason });
const record = (value: unknown): value is RecordValue => typeof value === 'object' && value !== null && !Array.isArray(value);
const PROTOTYPE_POLLUTING_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const isPlainObject = (value: unknown): value is RecordValue => {
  if (!record(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};
function isJsonSafe(value: unknown, seen = new Set<unknown>()): boolean {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) {
    if (seen.has(value)) return false;
    seen.add(value);
    for (let i = 0; i < value.length; i++) {
      if (!(i in value) || !isJsonSafe(value[i], seen)) { seen.delete(value); return false; }
    }
    seen.delete(value);
    return true;
  }
  if (!isPlainObject(value) || seen.has(value) || Object.getOwnPropertySymbols(value).length > 0) return false;
  seen.add(value);
  for (const key of Object.getOwnPropertyNames(value)) {
    if (PROTOTYPE_POLLUTING_KEYS.has(key) || !isJsonSafe(value[key], seen)) { seen.delete(value); return false; }
  }
  seen.delete(value);
  return true;
}
const text = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
const trimmedText = (value: unknown): string | undefined => (typeof value === 'string' ? value.trim() || undefined : undefined);
const optionalBoolean = (value: unknown): boolean | undefined => (typeof value === 'boolean' ? value : undefined);
const optionalRating = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 5 ? (value === 0 ? 0 : value) : undefined);
const optionalReviewsCount = (value: unknown): number | undefined => (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? (value === 0 ? 0 : value) : undefined);
const optionalOpenHours = (value: unknown): Record<string, unknown> | undefined =>
  isPlainObject(value) && Object.keys(value).length > 0 && isJsonSafe(value) ? value : undefined;
function optionalAllCategories(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  for (const item of value) {
    const trimmed = trimmedText(item);
    if (trimmed !== undefined) out.push(trimmed);
  }
  return out.length > 0 ? out : undefined;
}
function optionalWebResults(value: unknown): WebResult[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: WebResult[] = [];
  for (const item of value) {
    if (!isPlainObject(item)) continue;
    const entry: WebResult = {};
    const title = trimmedText(item.title);
    if (title !== undefined) entry.title = title;
    const preview = trimmedText(item.preview);
    if (preview !== undefined) entry.preview = preview;
    const link = trimmedText(item.link);
    if (link !== undefined) entry.link = link;
    const domain = trimmedText(item.domain);
    if (domain !== undefined) entry.domain = domain;
    if (Object.keys(entry).length > 0) out.push(entry);
  }
  return out.length > 0 ? out : undefined;
}
const optionalAbout = (value: unknown): unknown[] | undefined =>
  Array.isArray(value) && value.length > 0 && isJsonSafe(value) ? value : undefined;
function optionalServicesProvided(value: unknown): unknown[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: unknown[] = [];
  for (let i = 0; i < value.length; i++) {
    if (!(i in value)) return undefined;
    const item = value[i];
    if (typeof item === 'string') {
      const trimmed = item.trim();
      if (trimmed.length > 0) out.push(trimmed);
    } else if (isJsonSafe(item)) {
      out.push(item);
    } else {
      return undefined;
    }
  }
  return out.length > 0 ? out : undefined;
}

export const MAPS_DATASET = 'gd_m8ebnr0q2qlklc02fz';
export interface MappingInput { country: string; keyword: string; lat: number; lon: number; zoom: number; limit: number }
export function mapDiscoveryRequest(input: MappingInput) {
  if (!/^[A-Z]{2}$/.test(input.country) || !text(input.keyword) || !Number.isFinite(input.lat) || Math.abs(input.lat) > 90 || !Number.isFinite(input.lon) || Math.abs(input.lon) > 180 || !Number.isFinite(input.zoom) || !Number.isInteger(input.limit) || input.limit < 1 || input.limit > 200) return gap('invalid-input');
  return { method: 'POST', path: '/datasets/v3/scrape', query: { dataset_id: MAPS_DATASET, format: 'json', notify: 'false', include_errors: 'true', type: 'discover_new', discover_by: 'location' }, body: { input: [{ country: input.country, keyword: input.keyword, lat: input.lat, long: input.lon, zoom_level: input.zoom }], limit_per_input: input.limit } };
}
export function mapSubmitResponse(status: number, body: unknown, retryAfter?: string): Gap | { kind: 'pending'; snapshotId: string; retryAfterSeconds?: number; retryAfterInvalid?: true } | { kind: 'inline'; records: unknown[] } {
  if (status === 429) return gap('rate-limited');
  if (status === 200 && Array.isArray(body)) return { kind: 'inline', records: body };
  if (status !== 202 || !record(body) || !text(body.snapshot_id)) return gap();
  const seconds = retryAfter === undefined ? undefined : Number(retryAfter);
  if (retryAfter !== undefined && (!/^\d+$/.test(retryAfter) || !Number.isSafeInteger(seconds))) return { kind: 'pending', snapshotId: body.snapshot_id, retryAfterInvalid: true };
  return { kind: 'pending', snapshotId: body.snapshot_id, ...(seconds === undefined ? {} : { retryAfterSeconds: seconds }) };
}
export function mapProgressResponse(status: number, body: unknown): Gap | { kind: 'progress'; state: 'starting' | 'running' | 'ready' | 'failed' | 'canceled' } {
  if (status === 429) return gap('rate-limited');
  if (status !== 200 || !record(body)) return gap();
  switch (body.status) {
    case 'starting': case 'running': case 'ready': return { kind: 'progress', state: body.status };
    case 'failed': case 'canceled': return gap(body.status);
    default: return gap();
  }
}
export function mapResultsResponse(status: number, body: unknown, limit: number): Results {
  if (status === 429) return gap('rate-limited');
  if (status !== 200 || !Array.isArray(body) || !Number.isInteger(limit) || limit < 1 || limit > 200) return gap();
  const candidates: Candidate[] = [];
  let incomplete = false;
  for (const item of body) {
    if (!record(item) || !text(item.name) || !text(item.place_id) || 'error' in item) { incomplete = true; continue; }
    const candidate: Candidate = { name: item.name, placeId: item.place_id };
    if (item.lat !== undefined || item.lon !== undefined) {
      if (typeof item.lat !== 'number' || !Number.isFinite(item.lat) || Math.abs(item.lat) > 90 || typeof item.lon !== 'number' || !Number.isFinite(item.lon) || Math.abs(item.lon) > 180) { incomplete = true; continue; }
      candidate.coordinates = { lat: item.lat, lon: item.lon };
    }
    const address = trimmedText(item.address);
    if (address !== undefined) candidate.address = address;
    const url = trimmedText(item.url);
    if (url !== undefined) candidate.url = url;
    const category = trimmedText(item.category);
    if (category !== undefined) candidate.category = category;
    const rating = optionalRating(item.rating);
    if (rating !== undefined) candidate.rating = rating;
    const reviewsCount = optionalReviewsCount(item.reviews_count);
    if (reviewsCount !== undefined) candidate.reviewsCount = reviewsCount;
    const phoneNumber = trimmedText(item.phone_number);
    if (phoneNumber !== undefined) candidate.phoneNumber = phoneNumber;
    const website = trimmedText(item.open_website);
    if (website !== undefined) candidate.website = website;
    const openHours = optionalOpenHours(item.open_hours);
    if (openHours !== undefined) candidate.openHours = openHours;
    const permanentlyClosed = optionalBoolean(item.permanently_closed);
    if (permanentlyClosed !== undefined) candidate.permanentlyClosed = permanentlyClosed;
    const temporarilyClosed = optionalBoolean(item.temporarily_closed);
    if (temporarilyClosed !== undefined) candidate.temporarilyClosed = temporarilyClosed;
    const isClaimed = optionalBoolean(item.is_claimed);
    if (isClaimed !== undefined) candidate.isClaimed = isClaimed;
    const allCategories = optionalAllCategories(item.all_categories);
    if (allCategories !== undefined) candidate.allCategories = allCategories;
    const cid = trimmedText(item.cid);
    if (cid !== undefined) candidate.cid = cid;
    const reservationLink = trimmedText(item.reservation_link);
    if (reservationLink !== undefined) candidate.reservationLink = reservationLink;
    const webResults = optionalWebResults(item.web_results);
    if (webResults !== undefined) candidate.webResults = webResults;
    const description = trimmedText(item.description);
    if (description !== undefined) candidate.description = description;
    const about = optionalAbout(item.about);
    if (about !== undefined) candidate.about = about;
    const servicesProvided = optionalServicesProvided(item.services_provided);
    if (servicesProvided !== undefined) candidate.servicesProvided = servicesProvided;
    candidates.push(candidate);
  }
  if (incomplete && candidates.length === 0) return gap();
  const hasGap = incomplete || body.length >= limit;
  return { kind: 'results', candidates, gap: hasGap, expand: !incomplete && candidates.length > 0 };
}
