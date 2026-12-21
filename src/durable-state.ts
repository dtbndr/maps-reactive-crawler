import { DatabaseSync } from 'node:sqlite';
import { closeSync, linkSync, lstatSync, mkdtempSync, openSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { TraversalLimits, TraversalState } from './traversal.js';
import { cancelTraversal } from './traversal.js';
import { effectiveResumeLimits, providerResumeFingerprint } from './provider-resume-fingerprint.js';
import { cellKey, isCellEligible, validateGeometry } from './index.js';
import type { HarvestPageBucket, HarvestStatus } from './website-harvest-html.js';
import type { HarvestJsonLdSummary } from './website-harvest-signals.js';

type Snapshot = {
  version: 1;
  work: { id: string; status: string }[];
  observations: unknown[];
  gaps: unknown[];
};

export type ProviderBinding = {
  version: 2;
  mode: 'bright-data';
  keyword: string;
  country: string;
  zoom: number;
  limitPerInput: number;
};

export type OperatorBinding = { version: 1; fixtureIdentity: string } | ProviderBinding;

function parseBinding(value: unknown): OperatorBinding {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Corrupt state: invalid operator binding');
  }
  const b = value as Record<string, unknown>;
  if (
    Object.keys(b).length === 2 &&
    b.version === 1 &&
    typeof b.fixtureIdentity === 'string' &&
    /^[a-f0-9]{64}$/.test(b.fixtureIdentity)
  ) {
    return { version: 1, fixtureIdentity: b.fixtureIdentity };
  }
  if (
    Object.keys(b).length === 6 &&
    b.version === 2 &&
    b.mode === 'bright-data' &&
    typeof b.keyword === 'string' &&
    Boolean(b.keyword.trim()) &&
    typeof b.country === 'string' &&
    /^[A-Z]{2}$/.test(b.country) &&
    Number.isSafeInteger(b.zoom) &&
    (b.zoom as number) >= 0 &&
    (b.zoom as number) <= 21 &&
    Number.isSafeInteger(b.limitPerInput) &&
    (b.limitPerInput as number) >= 1 &&
    (b.limitPerInput as number) <= 200
  ) {
    return {
      version: 2,
      mode: 'bright-data',
      keyword: b.keyword,
      country: b.country,
      zoom: b.zoom as number,
      limitPerInput: b.limitPerInput as number,
    };
  }
  throw new Error('Corrupt state: invalid operator binding');
}

export function validateProviderBinding(value: unknown): ProviderBinding {
  const binding = parseBinding(value);
  if (binding.version !== 2) throw new Error('Invalid provider binding');
  return binding;
}

function requestedBinding(value: string | ProviderBinding): OperatorBinding {
  if (typeof value === 'string') {
    if (!/^[a-f0-9]{64}$/.test(value)) throw new Error('Invalid fixture identity');
    return { version: 1, fixtureIdentity: value };
  }
  return parseBinding(value);
}

function storedBinding(value: unknown): OperatorBinding {
  try {
    return parseBinding(JSON.parse(String(value)));
  } catch {
    throw new Error('Corrupt state: invalid operator binding');
  }
}

let afterOwnerReadForTest: (() => void) | undefined;
let beforePublishForTest: (() => void) | undefined;
let afterCreateForTest: (() => void) | undefined;
let afterTraversalWriteForTest: (() => void) | undefined;

/** Internal synchronization seam for deterministic ownership-race tests. */
export function setAfterOwnerReadForTest(hook: (() => void) | undefined): void {
  afterOwnerReadForTest = hook;
}

/** Internal synchronization seam for deterministic interruption tests. */
export function setBeforePublishForTest(hook: (() => void) | undefined): void {
  beforePublishForTest = hook;
}

/** Internal synchronization seam for deterministic creation-race tests. */
export function setAfterCreateForTest(hook: (() => void) | undefined): void {
  afterCreateForTest = hook;
}

/** Test-only crash injection after the traversal UPDATE and before COMMIT. */
export function setAfterTraversalWriteForTest(hook: (() => void) | undefined): void {
  afterTraversalWriteForTest = hook;
}

function validate(value: unknown): asserts value is Snapshot {
  const s = value as any;
  if (
    !s ||
    typeof s !== 'object' ||
    s.version !== 1 ||
    !Array.isArray(s.work) ||
    !s.work.every(
      (entry: any) =>
        entry && typeof entry === 'object' && typeof entry.id === 'string' && typeof entry.status === 'string',
    ) ||
    !Array.isArray(s.observations) ||
    !Array.isArray(s.gaps)
  ) {
    throw new Error('Unsupported or corrupt state');
  }
}

function corruptCheckpoint(): never {
  throw new Error('Corrupt traversal checkpoint');
}

const isNonEmptyTrimmedString = (value: unknown): boolean =>
  typeof value === 'string' && value.trim().length > 0;

const isNonNegativeSafeInt = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0;

const PROTOTYPE_POLLUTING_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const WEB_RESULT_KEYS = new Set(['title', 'preview', 'link', 'domain']);

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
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
      if (!(i in value) || !isJsonSafe(value[i], seen)) {
        seen.delete(value);
        return false;
      }
    }
    seen.delete(value);
    return true;
  }
  if (!isPlainObject(value) || seen.has(value) || Object.getOwnPropertySymbols(value).length > 0) return false;
  seen.add(value);
  for (const key of Object.getOwnPropertyNames(value)) {
    if (PROTOTYPE_POLLUTING_KEYS.has(key) || !isJsonSafe(value[key], seen)) {
      seen.delete(value);
      return false;
    }
  }
  seen.delete(value);
  return true;
}

const isValidWebResults = (value: unknown): boolean =>
  Array.isArray(value) &&
  value.length > 0 &&
  value.every(item => {
    if (!isPlainObject(item) || Object.getOwnPropertySymbols(item).length > 0) return false;
    const keys = Object.getOwnPropertyNames(item);
    return keys.length > 0 && keys.every(key => WEB_RESULT_KEYS.has(key) && isNonEmptyTrimmedString(item[key]));
  });

const isValidOptionalCandidateMetadata = (c: any): boolean =>
  ['address', 'url', 'category', 'phoneNumber', 'website', 'cid', 'reservationLink', 'description'].every(
    key => c[key] === undefined || isNonEmptyTrimmedString(c[key]),
  ) &&
  ['permanentlyClosed', 'temporarilyClosed', 'isClaimed'].every(
    key => c[key] === undefined || typeof c[key] === 'boolean',
  ) &&
  (c.rating === undefined ||
    (typeof c.rating === 'number' && Number.isFinite(c.rating) && c.rating >= 0 && c.rating <= 5)) &&
  (c.reviewsCount === undefined ||
    (typeof c.reviewsCount === 'number' && Number.isSafeInteger(c.reviewsCount) && c.reviewsCount >= 0)) &&
  (c.openHours === undefined || (isPlainObject(c.openHours) && Object.keys(c.openHours).length > 0 && isJsonSafe(c.openHours))) &&
  (c.allCategories === undefined ||
    (Array.isArray(c.allCategories) && c.allCategories.length > 0 && c.allCategories.every(isNonEmptyTrimmedString))) &&
  (c.webResults === undefined || isValidWebResults(c.webResults)) &&
  (c.about === undefined || (Array.isArray(c.about) && c.about.length > 0 && isJsonSafe(c.about))) &&
  (c.servicesProvided === undefined ||
    (Array.isArray(c.servicesProvided) &&
      c.servicesProvided.length > 0 &&
      isJsonSafe(c.servicesProvided) &&
      c.servicesProvided.every((item: unknown) => typeof item !== 'string' || isNonEmptyTrimmedString(item))));

const ATTEMPT_STATUSES = [
  'reserved',
  'dispatched',
  'uncertain',
  'observing',
  'observed',
  'skipped',
  'confirmed_no_send',
];
const CELL_OUTCOMES = [
  'queued',
  'running',
  'parked',
  'nonempty',
  'partial',
  'empty',
  'failed',
  'unrecognized',
];

function validateTopLevelFields(s: any): void {
  if (
    !s ||
    typeof s !== 'object' ||
    (s.activeInterval !== undefined && typeof s.activeInterval !== 'boolean') ||
    (s.timeUnit !== undefined && s.timeUnit !== 'milliseconds') ||
    (s.recoveryPending !== undefined && typeof s.recoveryPending !== 'boolean') ||
    !s.geometry ||
    !s.limits ||
    ![s.limits.cells, s.limits.submissions, s.limits.activeTime].every(Number.isFinite) ||
    !Number.isSafeInteger(s.limits.cells) ||
    !Number.isSafeInteger(s.limits.submissions) ||
    s.limits.cells < 1 ||
    s.limits.submissions < 0 ||
    s.limits.activeTime < 0 ||
    !Array.isArray(s.queue) ||
    !s.queue.every((x: unknown) => typeof x === 'string') ||
    !Array.isArray(s.admitted) ||
    !s.cells ||
    typeof s.cells !== 'object' ||
    !Array.isArray(s.candidates) ||
    !Array.isArray(s.gaps) ||
    !Array.isArray(s.blocked) ||
    !Array.isArray(s.attempts) ||
    ![s.submissions, s.activeTime].every(Number.isFinite) ||
    s.submissions < 0 ||
    s.activeTime < 0 ||
    typeof s.paused !== 'boolean' ||
    typeof s.cancelled !== 'boolean'
  ) {
    corruptCheckpoint();
  }

  try {
    validateGeometry(s.geometry);
  } catch {
    corruptCheckpoint();
  }

  if (
    s.cleanPauseEvidence !== undefined &&
    (!s.cleanPauseEvidence ||
      typeof s.cleanPauseEvidence !== 'object' ||
      !isNonEmptyTrimmedString(s.cleanPauseEvidence.evidence) ||
      s.paused !== true ||
      s.recoveryPending === true ||
      s.activeInterval === true)
  ) {
    corruptCheckpoint();
  }
}

function validateAttempts(s: any): void {
  if (
    !Number.isSafeInteger(s.submissions) ||
    s.submissions !== s.attempts.length ||
    new Set(s.attempts.map((a: any) => a?.id)).size !== s.attempts.length
  ) {
    corruptCheckpoint();
  }

  for (const a of s.attempts) {
    if (
      !a ||
      typeof a.id !== 'string' ||
      a.id.length === 0 ||
      typeof a.cellKey !== 'string' ||
      a.workId !== `work:${a.cellKey}` ||
      !s.cells[a.cellKey] ||
      !ATTEMPT_STATUSES.includes(a.status)
    ) {
      corruptCheckpoint();
    }

    if (a.knownId !== undefined && !isNonEmptyTrimmedString(a.knownId)) {
      corruptCheckpoint();
    }

    const hasValidObservationTiming =
      (a.observationDeadlineEpochMs === undefined || isNonNegativeSafeInt(a.observationDeadlineEpochMs)) &&
      (a.nextObservationEligibleEpochMs === undefined ||
        isNonNegativeSafeInt(a.nextObservationEligibleEpochMs)) &&
      (a.observationDisposition === undefined ||
        ['active', 'exhausted', 'stopped'].includes(a.observationDisposition)) &&
      (a.observationDisposition === undefined || typeof a.knownId === 'string') &&
      (a.observationDisposition !== 'exhausted' || a.status === 'uncertain');
    if (!hasValidObservationTiming) corruptCheckpoint();

    const hasValidInlineAndObservingState =
      (a.inlineResult === undefined ||
        (a.inlineResult === true &&
          a.status === 'observed' &&
          a.knownId === undefined &&
          ['nonempty', 'empty', 'partial'].includes(s.cells[a.cellKey]?.outcome))) &&
      (!['observing', 'observed'].includes(a.status) ||
        isNonEmptyTrimmedString(a.knownId) ||
        (a.status === 'observed' && a.inlineResult === true));
    if (!hasValidInlineAndObservingState) corruptCheckpoint();

    if (a.status === 'confirmed_no_send') {
      const hasValidConfirmedNoSend =
        a.knownId === undefined &&
        a.retryOrdinal === undefined &&
        a.observationRetryCeiling === undefined &&
        a.observationRetryPendingDelayMs === undefined &&
        a.recoveryEvidence === undefined &&
        a.safeRetryAuthorization === undefined &&
        s.cells[a.cellKey]?.outcome === 'failed' &&
        s.gaps.some(
          (g: any) =>
            g.cellKey === a.cellKey &&
            g.cause === 'failed' &&
            g.scope === 'isolated' &&
            g.status === 'unresolved',
        );
      if (!hasValidConfirmedNoSend) corruptCheckpoint();
    }

    const hasValidRetryAfter =
      (a.retryAfterSeconds === undefined ||
        (isNonNegativeSafeInt(a.retryAfterSeconds) && typeof a.knownId === 'string')) &&
      ((a.retryAfterNotBeforeEpochMs === undefined && a.retryAfterLastWallEpochMs === undefined) ||
        (Number.isSafeInteger(a.retryAfterNotBeforeEpochMs) &&
          isNonNegativeSafeInt(a.retryAfterLastWallEpochMs) &&
          a.retryAfterSeconds > 0 &&
          typeof a.knownId === 'string' &&
          a.retryAfterNotBeforeEpochMs >= a.retryAfterSeconds * 1000));
    if (!hasValidRetryAfter) corruptCheckpoint();

    if (
      a.observationRetryPendingDelayMs !== undefined &&
      !(
        isNonNegativeSafeInt(a.observationRetryPendingDelayMs) &&
        a.status === 'observing' &&
        typeof a.knownId === 'string' &&
        a.retryOrdinal > 0 &&
        a.observationRetryCeiling >= a.retryOrdinal
      )
    ) {
      corruptCheckpoint();
    }

    if (a.safeRetryAuthorization !== undefined) {
      const auth = a.safeRetryAuthorization;
      const validAuth =
        Boolean(auth) &&
        Number.isSafeInteger(auth.ordinal) &&
        auth.ordinal > 0 &&
        Number.isSafeInteger(auth.ceiling) &&
        auth.ceiling >= auth.ordinal &&
        (auth.delayMs === undefined || isNonNegativeSafeInt(auth.delayMs)) &&
        auth.ordinal === (a.submissionRetryOrdinal ?? 0) + 1;
      if (!validAuth) corruptCheckpoint();
    }
  }
}

function validateResendAccounting(s: any): void {
  if (
    (s.resendApprovalsConsumed !== undefined && !isNonNegativeSafeInt(s.resendApprovalsConsumed)) ||
    (s.resendCeiling !== undefined && (!Number.isSafeInteger(s.resendCeiling) || s.resendCeiling < 1))
  ) {
    corruptCheckpoint();
  }

  for (const a of s.attempts) {
    if (a.resendOrdinal !== undefined && a.resendCeiling !== s.resendCeiling) {
      corruptCheckpoint();
    }
    const numericRetryFields = [
      'submissionRetryOrdinal',
      'retryOrdinal',
      'retryCeiling',
      'observationRetryCeiling',
      'submissionRetryCeiling',
      'resendOrdinal',
      'resendCeiling',
    ];
    if (!numericRetryFields.every(key => a[key] === undefined || isNonNegativeSafeInt(a[key]))) {
      corruptCheckpoint();
    }
    if (
      (a.retryCeiling !== undefined && a.retryOrdinal !== undefined && a.retryOrdinal > a.retryCeiling) ||
      (a.observationRetryCeiling !== undefined &&
        a.retryOrdinal !== undefined &&
        a.retryOrdinal > a.observationRetryCeiling) ||
      (a.observationRetryCeiling !== undefined && a.retryCeiling !== undefined)
    ) {
      corruptCheckpoint();
    }
    const validResendFields =
      a.resendOrdinal === undefined
        ? a.resendCeiling === undefined && a.approval === undefined
        : Number.isSafeInteger(a.resendCeiling) &&
          a.resendOrdinal > 0 &&
          a.resendOrdinal <= a.resendCeiling &&
          Boolean(a.approval) &&
          isNonEmptyTrimmedString(a.approval.rationale);
    if (!validResendFields) corruptCheckpoint();

    if (
      (a.submissionRetryCeiling !== undefined &&
        (a.submissionRetryOrdinal ?? 0) > a.submissionRetryCeiling) ||
      (a.submissionRetryOrdinal !== undefined &&
        a.submissionRetryCeiling === undefined &&
        a.retryCeiling !== undefined &&
        a.submissionRetryOrdinal > a.retryCeiling) ||
      (a.submissionRetryOrdinal !== undefined &&
        a.submissionRetryCeiling === undefined &&
        a.retryOrdinal !== undefined &&
        a.retryCeiling !== undefined)
    ) {
      corruptCheckpoint();
    }
  }

  const resendAttempts = s.attempts.filter((a: any) => a.resendOrdinal !== undefined);
  const approvalHistory = s.attempts.filter((a: any) => a.approval !== undefined);
  const resendCountMismatch =
    s.resendApprovalsConsumed === undefined
      ? approvalHistory.length > 0 || s.resendCeiling !== undefined
      : s.resendApprovalsConsumed !== approvalHistory.length;
  if (resendCountMismatch || approvalHistory.length !== resendAttempts.length) {
    corruptCheckpoint();
  }
  if (
    !resendAttempts.every(
      (attempt: any, index: number) =>
        attempt.resendOrdinal === index + 1 && attempt.resendCeiling === s.resendCeiling,
    )
  ) {
    corruptCheckpoint();
  }
}

function validateCandidatesAndGraph(s: any): void {
  if (
    !s.gaps.every((g: any) => g && typeof g.cellKey === 'string' && Object.hasOwn(s.cells, g.cellKey)) ||
    !s.candidates.every(
      (c: any) =>
        c &&
        Object.hasOwn(s.cells, c.sourceCell) &&
        s.attempts.some((a: any) => a.id === c.attemptId && a.cellKey === c.sourceCell),
    ) ||
    new Set(s.candidates.map((c: any) => c.observationId)).size !== s.candidates.length
  ) {
    corruptCheckpoint();
  }

  const validCellKey = (key: string): boolean => {
    const match = /^(-?(?:0|[1-9][0-9]*)),(-?(?:0|[1-9][0-9]*))$/.exec(key);
    if (!match) return false;
    const column = Number(match[1]);
    const row = Number(match[2]);
    return (
      Number.isSafeInteger(column) &&
      Number.isSafeInteger(row) &&
      cellKey(column, row) === key &&
      isCellEligible(s.geometry, column, row)
    );
  };

  const validCandidates = s.candidates.every(
    (c: any) =>
      c &&
      typeof c === 'object' &&
      typeof c.id === 'string' &&
      c.id.length > 0 &&
      (c.name === undefined || isNonEmptyTrimmedString(c.name)) &&
      (c.coordinate === undefined ||
        c.coordinate === null ||
        (c.coordinate &&
          Number.isFinite(c.coordinate.latitude) &&
          c.coordinate.latitude >= -90 &&
          c.coordinate.latitude <= 90 &&
          Number.isFinite(c.coordinate.longitude) &&
          c.coordinate.longitude >= -180 &&
          c.coordinate.longitude <= 180)) &&
      isValidOptionalCandidateMetadata(c) &&
      ['inside', 'outside', 'unverified'].includes(c.classification) &&
      typeof c.sourceCell === 'string' &&
      typeof c.observationId === 'string' &&
      typeof c.attemptId === 'string' &&
      (c.verifiedCanonicalKey === undefined || isNonEmptyTrimmedString(c.verifiedCanonicalKey)) &&
      Number.isSafeInteger(c.occurrence) &&
      c.occurrence > 0,
  );
  const validGaps = s.gaps.every(
    (g: any) =>
      g &&
      typeof g === 'object' &&
      typeof g.cellKey === 'string' &&
      ['failed', 'unrecognized', 'uncertain', 'partial'].includes(g.cause) &&
      (g.scope === undefined || ['isolated', 'global'].includes(g.scope)) &&
      (g.status === undefined || ['unresolved', 'resolved', 'skipped'].includes(g.status)),
  );
  const validGraph =
    s.blocked.every((key: any) => typeof key === 'string' && validCellKey(key)) &&
    new Set(s.queue).size === s.queue.length &&
    s.admitted.length <= s.limits.cells &&
    new Set(s.admitted).size === s.admitted.length &&
    s.admitted.every((key: unknown) => typeof key === 'string' && validCellKey(key) && Boolean(s.cells[key])) &&
    Object.keys(s.cells).every((key: string) => validCellKey(key) && s.admitted.includes(key)) &&
    s.queue.every((key: string) => s.cells[key]?.outcome === 'queued' && s.admitted.includes(key)) &&
    Object.entries(s.cells).every(
      ([key, cell]: [string, any]) =>
        cell &&
        typeof cell === 'object' &&
        CELL_OUTCOMES.includes(cell.outcome) &&
        (cell.outcome !== 'queued' || s.queue.includes(key)),
    ) &&
    s.attempts.every((a: any) => validCellKey(a.cellKey));

  const validCellsBlocked =
    s.cellsBlocked === undefined ||
    (Array.isArray(s.cellsBlocked) &&
      new Set(s.cellsBlocked).size === s.cellsBlocked.length &&
      s.cellsBlocked.every(
        (key: unknown) =>
          typeof key === 'string' &&
          validCellKey(key) &&
          s.blocked.includes(key) &&
          !s.admitted.includes(key),
      ));

  if (!validCandidates || !validGaps || !validGraph || !validCellsBlocked) corruptCheckpoint();
}

function validateTraversal(value: unknown): asserts value is TraversalState {
  const s = value as any;
  validateTopLevelFields(s);
  validateAttempts(s);
  validateResendAccounting(s);
  validateCandidatesAndGraph(s);
}

export type WebsiteStatus =
  | 'own_website'
  | 'social_or_directory'
  | 'broken_or_parked'
  | 'no_website_found'
  | 'unverified';

export type WebsiteEvidenceSource =
  | 'none'
  | 'maps_discovery'
  | 'http_verify'
  | 'host_web_search'
  | 'bright_data_serp';

export type WebsiteStatusCounts = {
  own_website: number;
  social_or_directory: number;
  broken_or_parked: number;
  no_website_found: number;
  unverified: number;
};

export type PlaceEnrichmentRecord = {
  providerPlaceId: string;
  websiteStatus: WebsiteStatus;
  websiteEvidenceSource: WebsiteEvidenceSource;
  candidateUrl: string | null;
  verifiedWebsite: string | null;
  httpStatus: number | null;
  httpReason: string | null;
  pageTitle: string | null;
  note: string | null;
  checkedAt: string;
};

const WEBSITE_STATUSES = new Set<string>([
  'own_website',
  'social_or_directory',
  'broken_or_parked',
  'no_website_found',
  'unverified',
]);
const WEBSITE_EVIDENCE_SOURCES = new Set<string>([
  'none',
  'maps_discovery',
  'http_verify',
  'host_web_search',
  'bright_data_serp',
]);
const PLACE_ENRICHMENT_KEYS = new Set<string>([
  'providerPlaceId',
  'websiteStatus',
  'websiteEvidenceSource',
  'candidateUrl',
  'verifiedWebsite',
  'httpStatus',
  'httpReason',
  'pageTitle',
  'note',
  'checkedAt',
]);
const PLACE_ENRICHMENT_NULLABLE_STRING_KEYS = [
  'candidateUrl',
  'verifiedWebsite',
  'httpReason',
  'pageTitle',
  'note',
] as const;

function corruptPlaceEnrichment(): never {
  throw new Error('Corrupt place enrichment record');
}

function validatePlaceEnrichmentRecord(value: unknown): asserts value is PlaceEnrichmentRecord {
  if (!isPlainObject(value) || Object.getOwnPropertySymbols(value).length > 0) {
    corruptPlaceEnrichment();
  }
  const keys = Object.getOwnPropertyNames(value);
  if (keys.length !== PLACE_ENRICHMENT_KEYS.size || !keys.every(key => PLACE_ENRICHMENT_KEYS.has(key))) {
    corruptPlaceEnrichment();
  }
  if (
    !isNonEmptyTrimmedString(value.providerPlaceId) ||
    PROTOTYPE_POLLUTING_KEYS.has(value.providerPlaceId as string) ||
    typeof value.websiteStatus !== 'string' ||
    !WEBSITE_STATUSES.has(value.websiteStatus) ||
    typeof value.websiteEvidenceSource !== 'string' ||
    !WEBSITE_EVIDENCE_SOURCES.has(value.websiteEvidenceSource) ||
    !isNonEmptyTrimmedString(value.checkedAt)
  ) {
    corruptPlaceEnrichment();
  }
  for (const key of PLACE_ENRICHMENT_NULLABLE_STRING_KEYS) {
    if (value[key] !== null && !isNonEmptyTrimmedString(value[key])) {
      corruptPlaceEnrichment();
    }
  }
  if (
    value.httpStatus !== null &&
    (!Number.isSafeInteger(value.httpStatus) ||
      (value.httpStatus as number) < 100 ||
      (value.httpStatus as number) > 599)
  ) {
    corruptPlaceEnrichment();
  }
}

function readPlaceEnrichmentRows(db: DatabaseSync): Record<string, PlaceEnrichmentRecord> {
  const rows = db
    .prepare('SELECT provider_place_id, payload FROM place_enrichment ORDER BY provider_place_id ASC')
    .all();
  const records: Record<string, PlaceEnrichmentRecord> = {};
  for (const row of rows as Array<{ provider_place_id: unknown; payload: unknown }>) {
    if (typeof row.provider_place_id !== 'string' || typeof row.payload !== 'string') {
      corruptPlaceEnrichment();
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.payload);
    } catch {
      corruptPlaceEnrichment();
    }
    validatePlaceEnrichmentRecord(parsed);
    if (row.provider_place_id !== parsed.providerPlaceId) {
      corruptPlaceEnrichment();
    }
    records[parsed.providerPlaceId] = parsed;
  }
  return records;
}

export type PlaceHarvestRecord = {
  providerPlaceId: string;
  verifiedWebsite: string;
  harvestStatus: HarvestStatus;
  pagesAttempted: number;
  pagesOk: number;
  emails: string[];
  phones: string[];
  socials: string[];
  techSignals: string[];
  jsonLd: HarvestJsonLdSummary[];
  errorReason: string | null;
  harvestedAt: string;
};

export type WebsitePageRecord = {
  providerPlaceId: string;
  normalizedUrl: string;
  finalUrl: string | null;
  isHomepage: boolean;
  bucket: HarvestPageBucket;
  httpStatus: number | null;
  pageStatus: HarvestStatus;
  errorReason: string | null;
  title: string | null;
  metaDescription: string | null;
  cleanText: string;
  fetchedAt: string;
};

export type ReadOnlyWebsitePagesResult = {
  placeHarvest: Record<string, PlaceHarvestRecord>;
  websitePages: Record<string, WebsitePageRecord[]>;
};

const HARVEST_STATUSES = new Set<string>(['ok', 'blocked', 'js_shell', 'fetch_error']);
const HARVEST_PAGE_BUCKETS = new Set<string>(['homepage', 'contact', 'prospect', 'offering']);
const PLACE_HARVEST_KEYS = new Set<string>([
  'providerPlaceId',
  'verifiedWebsite',
  'harvestStatus',
  'pagesAttempted',
  'pagesOk',
  'emails',
  'phones',
  'socials',
  'techSignals',
  'jsonLd',
  'errorReason',
  'harvestedAt',
]);
const HARVEST_JSONLD_KEYS = new Set<string>([
  'types',
  'name',
  'email',
  'telephone',
  'address',
  'sameAs',
]);
const WEBSITE_PAGE_KEYS = new Set<string>([
  'providerPlaceId',
  'normalizedUrl',
  'finalUrl',
  'isHomepage',
  'bucket',
  'httpStatus',
  'pageStatus',
  'errorReason',
  'title',
  'metaDescription',
  'cleanText',
  'fetchedAt',
]);

function corruptPlaceHarvest(): never {
  throw new Error('Corrupt place harvest record');
}

function corruptWebsitePage(): never {
  throw new Error('Corrupt website page record');
}

function isStringArrayOfNonEmptyTrimmed(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(isNonEmptyTrimmedString);
}

function validateHarvestJsonLdSummary(value: unknown): asserts value is HarvestJsonLdSummary {
  if (!isPlainObject(value) || Object.getOwnPropertySymbols(value).length > 0) {
    corruptPlaceHarvest();
  }
  const keys = Object.getOwnPropertyNames(value);
  if (keys.length !== HARVEST_JSONLD_KEYS.size || !keys.every(key => HARVEST_JSONLD_KEYS.has(key))) {
    corruptPlaceHarvest();
  }
  if (
    !isStringArrayOfNonEmptyTrimmed(value.types) ||
    !isStringArrayOfNonEmptyTrimmed(value.sameAs)
  ) {
    corruptPlaceHarvest();
  }
  for (const key of ['name', 'email', 'telephone', 'address'] as const) {
    if (value[key] !== null && !isNonEmptyTrimmedString(value[key])) {
      corruptPlaceHarvest();
    }
  }
}

function validatePlaceHarvestRecord(value: unknown): asserts value is PlaceHarvestRecord {
  if (!isPlainObject(value) || Object.getOwnPropertySymbols(value).length > 0) {
    corruptPlaceHarvest();
  }
  const keys = Object.getOwnPropertyNames(value);
  if (keys.length !== PLACE_HARVEST_KEYS.size || !keys.every(key => PLACE_HARVEST_KEYS.has(key))) {
    corruptPlaceHarvest();
  }
  if (
    !isNonEmptyTrimmedString(value.providerPlaceId) ||
    PROTOTYPE_POLLUTING_KEYS.has(value.providerPlaceId as string) ||
    !isNonEmptyTrimmedString(value.verifiedWebsite) ||
    typeof value.harvestStatus !== 'string' ||
    !HARVEST_STATUSES.has(value.harvestStatus) ||
    !isNonNegativeSafeInt(value.pagesAttempted) ||
    !isNonNegativeSafeInt(value.pagesOk) ||
    (value.pagesOk as number) > (value.pagesAttempted as number) ||
    !isStringArrayOfNonEmptyTrimmed(value.emails) ||
    !isStringArrayOfNonEmptyTrimmed(value.phones) ||
    !isStringArrayOfNonEmptyTrimmed(value.socials) ||
    !isStringArrayOfNonEmptyTrimmed(value.techSignals) ||
    !Array.isArray(value.jsonLd) ||
    (value.errorReason !== null && !isNonEmptyTrimmedString(value.errorReason)) ||
    !isNonEmptyTrimmedString(value.harvestedAt)
  ) {
    corruptPlaceHarvest();
  }
  for (const node of value.jsonLd) {
    validateHarvestJsonLdSummary(node);
  }
}

function validateWebsitePageRecord(value: unknown): asserts value is WebsitePageRecord {
  if (!isPlainObject(value) || Object.getOwnPropertySymbols(value).length > 0) {
    corruptWebsitePage();
  }
  const keys = Object.getOwnPropertyNames(value);
  if (keys.length !== WEBSITE_PAGE_KEYS.size || !keys.every(key => WEBSITE_PAGE_KEYS.has(key))) {
    corruptWebsitePage();
  }
  if (
    !isNonEmptyTrimmedString(value.providerPlaceId) ||
    PROTOTYPE_POLLUTING_KEYS.has(value.providerPlaceId as string) ||
    !isNonEmptyTrimmedString(value.normalizedUrl) ||
    (value.finalUrl !== null && !isNonEmptyTrimmedString(value.finalUrl)) ||
    typeof value.isHomepage !== 'boolean' ||
    typeof value.bucket !== 'string' ||
    !HARVEST_PAGE_BUCKETS.has(value.bucket) ||
    (value.isHomepage && value.bucket !== 'homepage') ||
    (!value.isHomepage && value.bucket === 'homepage') ||
    typeof value.pageStatus !== 'string' ||
    !HARVEST_STATUSES.has(value.pageStatus) ||
    (value.errorReason !== null && !isNonEmptyTrimmedString(value.errorReason)) ||
    (value.title !== null && !isNonEmptyTrimmedString(value.title)) ||
    (value.metaDescription !== null && !isNonEmptyTrimmedString(value.metaDescription)) ||
    typeof value.cleanText !== 'string' ||
    !isNonEmptyTrimmedString(value.fetchedAt)
  ) {
    corruptWebsitePage();
  }
  if (
    value.httpStatus !== null &&
    (!Number.isSafeInteger(value.httpStatus) ||
      (value.httpStatus as number) < 100 ||
      (value.httpStatus as number) > 599)
  ) {
    corruptWebsitePage();
  }
}

function hasTable(db: DatabaseSync, tableName: string): boolean {
  return Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(tableName),
  );
}

function readPlaceHarvestRows(db: DatabaseSync): Record<string, PlaceHarvestRecord> {
  if (!hasTable(db, 'website_harvest')) {
    return {};
  }
  const rows = db
    .prepare('SELECT provider_place_id, payload FROM website_harvest ORDER BY provider_place_id ASC')
    .all();
  const records: Record<string, PlaceHarvestRecord> = {};
  for (const row of rows as Array<{ provider_place_id: unknown; payload: unknown }>) {
    if (typeof row.provider_place_id !== 'string' || typeof row.payload !== 'string') {
      corruptPlaceHarvest();
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.payload);
    } catch {
      corruptPlaceHarvest();
    }
    validatePlaceHarvestRecord(parsed);
    if (row.provider_place_id !== parsed.providerPlaceId) {
      corruptPlaceHarvest();
    }
    records[parsed.providerPlaceId] = parsed;
  }
  return records;
}

function compareWebsitePages(a: WebsitePageRecord, b: WebsitePageRecord): number {
  if (a.isHomepage !== b.isHomepage) return a.isHomepage ? -1 : 1;
  return a.normalizedUrl < b.normalizedUrl ? -1 : a.normalizedUrl > b.normalizedUrl ? 1 : 0;
}

export function readOnlyWebsitePages(
  path: string,
  providerPlaceIds: readonly string[],
): ReadOnlyWebsitePagesResult {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec('BEGIN');
    const tables = new Set(
      db
        .prepare("SELECT name FROM sqlite_master WHERE type='table'")
        .all()
        .map((row: any) => row.name),
    );
    if (
      !tables.has('checkpoint') ||
      !tables.has('owner') ||
      !tables.has('operator_binding') ||
      !tables.has('traversal') ||
      !tables.has('place_enrichment')
    ) {
      throw new Error('Corrupt state: missing bound checkpoint schema');
    }
    const checkpoint = db.prepare('SELECT version, payload FROM checkpoint WHERE id=1').get();
    if (!checkpoint || checkpoint.version !== 1) {
      throw new Error('Unsupported or missing checkpoint schema version');
    }
    validate(JSON.parse(String(checkpoint.payload)));
    const binding = db.prepare('SELECT payload FROM operator_binding WHERE id=1').get();
    if (!binding) throw new Error('Corrupt state: missing operator binding');
    storedBinding(binding.payload);
    const row = db.prepare('SELECT payload FROM traversal WHERE id=1').get();
    if (!row) throw new Error('Corrupt state: missing traversal');
    const traversal = JSON.parse(String(row.payload));
    validateTraversal(traversal);
    if (traversal.timeUnit !== 'milliseconds') {
      throw new Error('Durable traversal time unit is unmarked; explicit migration required');
    }
    const owner = db.prepare('SELECT pid FROM owner WHERE id=1').get();
    const ownerPid = owner ? Number(owner.pid) : null;
    if (ownerPid !== null && (!Number.isSafeInteger(ownerPid) || ownerPid < 1 || ownerPid > 2147483647)) {
      throw new Error('Corrupt state: invalid owner PID');
    }

    const uniqueIds = [...new Set(providerPlaceIds)];
    const placeHarvest: Record<string, PlaceHarvestRecord> = {};
    const websitePages: Record<string, WebsitePageRecord[]> = {};

    if (uniqueIds.length > 0) {
      const placeholders = uniqueIds.map(() => '?').join(', ');

      if (tables.has('website_harvest')) {
        const harvestRows = db
          .prepare(
            `SELECT provider_place_id, payload FROM website_harvest WHERE provider_place_id IN (${placeholders}) ORDER BY provider_place_id ASC`,
          )
          .all(...uniqueIds);
        for (const harvestRow of harvestRows as Array<{
          provider_place_id: unknown;
          payload: unknown;
        }>) {
          if (typeof harvestRow.provider_place_id !== 'string' || typeof harvestRow.payload !== 'string') {
            corruptPlaceHarvest();
          }
          let parsed: unknown;
          try {
            parsed = JSON.parse(harvestRow.payload);
          } catch {
            corruptPlaceHarvest();
          }
          validatePlaceHarvestRecord(parsed);
          if (harvestRow.provider_place_id !== parsed.providerPlaceId) {
            corruptPlaceHarvest();
          }
          placeHarvest[parsed.providerPlaceId] = parsed;
        }
      }

      if (tables.has('website_pages')) {
        const pageRows = db
          .prepare(
            `SELECT provider_place_id, normalized_url, payload FROM website_pages WHERE provider_place_id IN (${placeholders}) ORDER BY provider_place_id ASC, normalized_url ASC`,
          )
          .all(...uniqueIds);
        for (const pageRow of pageRows as Array<{
          provider_place_id: unknown;
          normalized_url: unknown;
          payload: unknown;
        }>) {
          if (
            typeof pageRow.provider_place_id !== 'string' ||
            typeof pageRow.normalized_url !== 'string' ||
            typeof pageRow.payload !== 'string'
          ) {
            corruptWebsitePage();
          }
          let parsed: unknown;
          try {
            parsed = JSON.parse(pageRow.payload);
          } catch {
            corruptWebsitePage();
          }
          validateWebsitePageRecord(parsed);
          if (
            pageRow.provider_place_id !== parsed.providerPlaceId ||
            pageRow.normalized_url !== parsed.normalizedUrl
          ) {
            corruptWebsitePage();
          }
          const list = websitePages[parsed.providerPlaceId] ?? [];
          list.push(parsed);
          websitePages[parsed.providerPlaceId] = list;
        }
        for (const list of Object.values(websitePages)) {
          list.sort(compareWebsitePages);
        }
      }
    }

    db.exec('COMMIT');
    return { placeHarvest, websitePages };
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* Preserve read error. */
    }
    throw error;
  } finally {
    db.close();
  }
}

/** Durable checkpoint foundation; this does not implement restartable discovery. */
export type ReadOnlyCheckpointSnapshot = {
  traversal: TraversalState;
  placeEnrichment: Record<string, PlaceEnrichmentRecord>;
  placeHarvest: Record<string, PlaceHarvestRecord>;
  ownerPid: number | null;
  ownerAlive: boolean;
};

export function readOnlyCheckpointSnapshot(path: string): ReadOnlyCheckpointSnapshot {
  const { traversal, placeEnrichment, placeHarvest, ownerPid, ownerAlive } = readOnlyBoundSnapshot(path);
  return { traversal, placeEnrichment, placeHarvest, ownerPid, ownerAlive };
}

/** A single SQLite read transaction captures all checkpoint rows for later revalidation. */
export function readOnlyBoundSnapshot(
  path: string,
): ReadOnlyCheckpointSnapshot & { binding: OperatorBinding; checkpointPayload: string } {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec('BEGIN');
    const tables = new Set(
      db
        .prepare("SELECT name FROM sqlite_master WHERE type='table'")
        .all()
        .map((row: any) => row.name),
    );
    if (
      !tables.has('checkpoint') ||
      !tables.has('owner') ||
      !tables.has('operator_binding') ||
      !tables.has('traversal') ||
      !tables.has('place_enrichment')
    ) {
      throw new Error('Corrupt state: missing bound checkpoint schema');
    }
    const checkpoint = db.prepare('SELECT version, payload FROM checkpoint WHERE id=1').get();
    if (!checkpoint || checkpoint.version !== 1) {
      throw new Error('Unsupported or missing checkpoint schema version');
    }
    validate(JSON.parse(String(checkpoint.payload)));
    const binding = db.prepare('SELECT payload FROM operator_binding WHERE id=1').get();
    if (!binding) throw new Error('Corrupt state: missing operator binding');
    const parsedBinding = storedBinding(binding.payload);
    const row = db.prepare('SELECT payload FROM traversal WHERE id=1').get();
    if (!row) throw new Error('Corrupt state: missing traversal');
    const traversal = JSON.parse(String(row.payload));
    validateTraversal(traversal);
    if (traversal.timeUnit !== 'milliseconds') {
      throw new Error('Durable traversal time unit is unmarked; explicit migration required');
    }
    const placeEnrichment = readPlaceEnrichmentRows(db);
    const placeHarvest = readPlaceHarvestRows(db);
    const owner = db.prepare('SELECT pid FROM owner WHERE id=1').get();
    const ownerPid = owner ? Number(owner.pid) : null;
    if (ownerPid !== null && (!Number.isSafeInteger(ownerPid) || ownerPid < 1 || ownerPid > 2147483647)) {
      throw new Error('Corrupt state: invalid owner PID');
    }
    const ownerAlive = ownerPid === null ? false : isAlive(ownerPid);
    db.exec('COMMIT');
    return {
      traversal,
      placeEnrichment,
      placeHarvest,
      ownerPid,
      ownerAlive,
      binding: parsedBinding,
      checkpointPayload: String(checkpoint.payload),
    };
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* Preserve snapshot error. */
    }
    throw error;
  } finally {
    db.close();
  }
}

export class DurableState {
  #ownerReleased = false;

  private constructor(private db: DatabaseSync) {}

  /** Return the validated provider binding from this acquired checkpoint. */
  providerBinding(): ProviderBinding {
    const row = this.db.prepare('SELECT payload FROM operator_binding WHERE id=1').get();
    if (!row) throw new Error('Missing operator binding');
    const binding = storedBinding(row.payload);
    if (binding.version !== 2) throw new Error('Checkpoint is not provider-bound');
    return binding;
  }

  static createBound(
    path: string,
    fixtureIdentity: string | ProviderBinding,
    traversal: TraversalState,
  ): void {
    const operatorBinding = requestedBinding(fixtureIdentity);
    validateTraversal(traversal);
    const serializedTraversal = JSON.stringify(traversal);
    validateTraversal(JSON.parse(serializedTraversal));
    if (traversal.timeUnit !== 'milliseconds') {
      throw new Error('Durable traversal time unit is unmarked; explicit migration required');
    }
    const staging = mkdtempSync(join(dirname(path), `.${basename(path)}.init-`));
    const stagingPath = join(staging, 'checkpoint.db');
    try {
      for (const suffix of ['', '-journal', '-wal', '-shm']) {
        try {
          lstatSync(`${path}${suffix}`);
          throw new Error(
            suffix
              ? 'Corrupt state: orphan SQLite sidecar without checkpoint'
              : 'Checkpoint already exists',
          );
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
      }
      const staged = new DatabaseSync(stagingPath);
      try {
        staged.exec(
          'PRAGMA journal_mode=DELETE;' +
            ' CREATE TABLE checkpoint (id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL, payload TEXT NOT NULL);' +
            ' CREATE TABLE owner (id INTEGER PRIMARY KEY CHECK(id=1), pid INTEGER NOT NULL);' +
            ' CREATE TABLE operator_binding (id INTEGER PRIMARY KEY CHECK(id=1), payload TEXT NOT NULL);' +
            ' CREATE TABLE traversal (id INTEGER PRIMARY KEY CHECK(id=1), payload TEXT NOT NULL);' +
            ' CREATE TABLE place_enrichment (provider_place_id TEXT PRIMARY KEY, payload TEXT NOT NULL);' +
            ' CREATE TABLE website_harvest (provider_place_id TEXT PRIMARY KEY, payload TEXT NOT NULL);' +
            ' CREATE TABLE website_pages (provider_place_id TEXT NOT NULL, normalized_url TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY (provider_place_id, normalized_url));',
        );
        staged
          .prepare('INSERT INTO checkpoint VALUES(1,1,?)')
          .run('{"version":1,"work":[],"observations":[],"gaps":[]}');
        staged.prepare('INSERT INTO operator_binding VALUES(1,?)').run(JSON.stringify(operatorBinding));
        staged.prepare('INSERT INTO traversal VALUES(1,?)').run(serializedTraversal);
        staged.close();
      } catch (error) {
        try {
          staged.close();
        } catch {
          /* Preserve the staging failure. */
        }
        throw error;
      }
      beforePublishForTest?.();
      try {
        linkSync(stagingPath, path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
          throw new Error('Checkpoint already exists');
        }
        throw error;
      }
      afterCreateForTest?.();
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  }

  static acquireCancelOnly(path: string): CancelOnlyAcquisition {
    const db = new DatabaseSync(path);
    try {
      db.exec('BEGIN IMMEDIATE');
      const tables = new Set(
        db
          .prepare("SELECT name FROM sqlite_master WHERE type='table'")
          .all()
          .map((row: any) => row.name),
      );
      if (
        !tables.has('checkpoint') ||
        !tables.has('owner') ||
        !tables.has('operator_binding') ||
        !tables.has('traversal') ||
        !tables.has('place_enrichment')
      ) {
        throw new Error('Corrupt state: missing bound checkpoint schema');
      }
      const checkpoint = db.prepare('SELECT version, payload FROM checkpoint WHERE id=1').get();
      if (!checkpoint || checkpoint.version !== 1) {
        throw new Error('Unsupported or missing checkpoint schema version');
      }
      validate(JSON.parse(String(checkpoint.payload)));
      const binding = db.prepare('SELECT payload FROM operator_binding WHERE id=1').get();
      if (!binding) throw new Error('Corrupt state: missing operator binding');
      storedBinding(binding.payload);
      const traversalRow = db.prepare('SELECT payload FROM traversal WHERE id=1').get();
      if (!traversalRow) throw new Error('Corrupt state: missing traversal');
      const traversal = JSON.parse(String(traversalRow.payload));
      validateTraversal(traversal);
      if (traversal.timeUnit !== 'milliseconds') {
        throw new Error('Durable traversal time unit is unmarked; explicit migration required');
      }
      const owner = db.prepare('SELECT pid FROM owner WHERE id=1').get();
      let recoveredPreviousOwner = false;
      afterOwnerReadForTest?.();
      if (owner) {
        const pid = owner.pid;
        if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid < 1 || pid > 2147483647) {
          throw new Error('Corrupt state: invalid owner PID');
        }
        if (isAlive(pid)) throw new Error('Database is already owned');
        recoveredPreviousOwner = true;
      }
      if (traversal.activeInterval === true || (recoveredPreviousOwner && !traversal.cleanPauseEvidence)) {
        db.prepare('UPDATE traversal SET payload=? WHERE id=1').run(
          JSON.stringify({ ...traversal, recoveryPending: true, activeInterval: false }),
        );
      } else if (recoveredPreviousOwner) {
        db.prepare('UPDATE traversal SET payload=? WHERE id=1').run(
          JSON.stringify({ ...traversal, recoveryPending: false }),
        );
      }
      db.prepare('INSERT OR REPLACE INTO owner(id,pid) VALUES(1,?)').run(process.pid);
      db.exec('COMMIT');
      return new CancelOnlyAcquisition(db);
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        /* Preserve acquisition failure. */
      }
      try {
        db.close();
      } catch {
        /* Preserve acquisition failure. */
      }
      throw error;
    }
  }

  /** Concurrency guard only: a fingerprint never authorizes provider access. */
  static openProviderGuarded(
    path: string,
    binding: ProviderBinding,
    requested: Partial<TraversalLimits>,
    fingerprint: string,
  ): DurableState {
    if (typeof fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(fingerprint)) {
      throw new Error('Invalid resume fingerprint');
    }
    if (requestedBinding(binding).version !== 2) {
      throw new Error('Checkpoint is not provider-bound');
    }
    return DurableState.openBoundInternal(path, binding, { requested, fingerprint });
  }

  static openBound(path: string, fixtureIdentity: string | ProviderBinding): DurableState {
    return DurableState.openBoundInternal(path, fixtureIdentity);
  }

  private static openBoundInternal(
    path: string,
    fixtureIdentity: string | ProviderBinding,
    guard?: { requested: Partial<TraversalLimits>; fingerprint: string },
  ): DurableState {
    const operatorBinding = requestedBinding(fixtureIdentity);
    const db = new DatabaseSync(path);
    try {
      db.exec('BEGIN IMMEDIATE');
      const tables = new Set(
        db
          .prepare("SELECT name FROM sqlite_master WHERE type='table'")
          .all()
          .map((row: any) => row.name),
      );
      if (
        !tables.has('checkpoint') ||
        !tables.has('owner') ||
        !tables.has('operator_binding') ||
        !tables.has('traversal') ||
        !tables.has('place_enrichment')
      ) {
        throw new Error('Corrupt state: missing bound checkpoint schema');
      }
      const checkpoint = db.prepare('SELECT version, payload FROM checkpoint WHERE id=1').get();
      if (!checkpoint || checkpoint.version !== 1) {
        throw new Error('Unsupported or missing checkpoint schema version');
      }
      validate(JSON.parse(String(checkpoint.payload)));
      const binding = db.prepare('SELECT payload FROM operator_binding WHERE id=1').get();
      if (!binding) throw new Error('Corrupt state: missing operator binding');
      const parsedBinding = storedBinding(binding.payload);
      if (JSON.stringify(parsedBinding) !== JSON.stringify(operatorBinding)) {
        throw new Error('Operator identity does not match checkpoint binding');
      }
      const traversalRow = db.prepare('SELECT payload FROM traversal WHERE id=1').get();
      if (!traversalRow) throw new Error('Corrupt state: missing traversal');
      const traversal = JSON.parse(String(traversalRow.payload));
      validateTraversal(traversal);
      if (traversal.timeUnit !== 'milliseconds') {
        throw new Error('Durable traversal time unit is unmarked; explicit migration required');
      }
      const owner = db.prepare('SELECT pid FROM owner WHERE id=1').get();
      if (guard) {
        if (parsedBinding.version !== 2) throw new Error('Checkpoint is not provider-bound');
        const pid = owner ? owner.pid : null;
        if (
          pid !== null &&
          (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid < 1 || pid > 2147483647)
        ) {
          throw new Error('Corrupt state: invalid owner PID');
        }
        const limits = effectiveResumeLimits(traversal, guard.requested);
        if (
          providerResumeFingerprint(
            parsedBinding,
            traversal,
            String(checkpoint.payload),
            pid as number | null,
            limits,
          ) !== guard.fingerprint
        ) {
          throw new Error('Stale resume preview');
        }
      }
      let recoveredPreviousOwner = false;
      afterOwnerReadForTest?.();
      if (owner) {
        const pid = owner.pid;
        if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid < 1 || pid > 2147483647) {
          throw new Error('Corrupt state: invalid owner PID');
        }
        if (isAlive(pid)) throw new Error('Database is already owned');
        recoveredPreviousOwner = true;
      }
      if (traversal.activeInterval === true || (recoveredPreviousOwner && !traversal.cleanPauseEvidence)) {
        db.prepare('UPDATE traversal SET payload=? WHERE id=1').run(
          JSON.stringify({ ...traversal, recoveryPending: true, activeInterval: false }),
        );
      } else if (recoveredPreviousOwner) {
        db.prepare('UPDATE traversal SET payload=? WHERE id=1').run(
          JSON.stringify({ ...traversal, recoveryPending: false }),
        );
      }
      db.prepare('INSERT OR REPLACE INTO owner(id,pid) VALUES(1,?)').run(process.pid);
      db.exec('COMMIT');
      return new DurableState(db);
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch (rollbackError) {
        if (!(rollbackError instanceof Error)) throw rollbackError;
      }
      try {
        db.close();
      } catch (closeError) {
        if (!(closeError instanceof Error)) throw closeError;
      }
      throw error;
    }
  }

  static open(path: string): DurableState {
    const staging = mkdtempSync(join(dirname(path), `.${basename(path)}.init-`));
    const stagingPath = join(staging, 'checkpoint.db');
    try {
      let exists = true;
      try {
        closeSync(openSync(path, 'r'));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') exists = false;
        else throw error;
      }
      if (!exists) {
        for (const suffix of ['-journal', '-wal', '-shm']) {
          try {
            lstatSync(`${path}${suffix}`);
            throw new Error('Corrupt state: orphan SQLite sidecar without checkpoint');
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          }
        }
        const staged = new DatabaseSync(stagingPath);
        staged.exec(
          'PRAGMA journal_mode=DELETE;' +
            ' CREATE TABLE checkpoint (id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL, payload TEXT NOT NULL);' +
            ' CREATE TABLE owner (id INTEGER PRIMARY KEY CHECK(id=1), pid INTEGER NOT NULL);' +
            ' INSERT INTO checkpoint VALUES(1,1,\'{"version":1,"work":[],"observations":[],"gaps":[]}\');',
        );
        staged.close();
        beforePublishForTest?.();
        try {
          linkSync(stagingPath, path);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        }
      }
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }

    afterCreateForTest?.();
    const db = new DatabaseSync(path);
    try {
      const bound = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='operator_binding'")
        .get();
      if (bound) throw new Error('DurableState.open cannot open an operator-bound checkpoint');
      db.exec(
        'PRAGMA journal_mode=WAL;' +
          ' CREATE TABLE IF NOT EXISTS traversal (id INTEGER PRIMARY KEY CHECK(id=1), payload TEXT NOT NULL);' +
          ' CREATE TABLE IF NOT EXISTS place_enrichment (provider_place_id TEXT PRIMARY KEY, payload TEXT NOT NULL);' +
          ' CREATE TABLE IF NOT EXISTS website_harvest (provider_place_id TEXT PRIMARY KEY, payload TEXT NOT NULL);' +
          ' CREATE TABLE IF NOT EXISTS website_pages (provider_place_id TEXT NOT NULL, normalized_url TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY (provider_place_id, normalized_url));' +
          ' BEGIN IMMEDIATE',
      );
      const tables = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('checkpoint','owner')")
        .all()
        .map((r: any) => r.name);
      if (!tables.includes('checkpoint') || !tables.includes('owner')) {
        throw new Error('Corrupt state: missing required table');
      }
      const row = db.prepare('SELECT version, payload FROM checkpoint WHERE id=1').get();
      if (row) {
        if (row.version !== 1) throw new Error('Unsupported schema version');
        validate(JSON.parse(String(row.payload)));
      } else {
        throw new Error('Corrupt state: missing checkpoint');
      }
      const owner = db.prepare('SELECT pid FROM owner WHERE id=1').get();
      let recoveredPreviousOwner = false;
      afterOwnerReadForTest?.();
      if (owner) {
        const pid = owner.pid;
        if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid < 1 || pid > 2147483647) {
          throw new Error('Corrupt state: invalid owner PID');
        }
        if (isAlive(pid)) throw new Error('Database is already owned');
        recoveredPreviousOwner = true;
      }
      const traversalRow = db.prepare('SELECT payload FROM traversal WHERE id=1').get();
      if (traversalRow) {
        const traversal = JSON.parse(String(traversalRow.payload));
        validateTraversal(traversal);
        // The durable interval marker survives orderly close; ownership alone cannot
        // determine whether active accounting was interrupted.
        if (traversal.activeInterval === true || (recoveredPreviousOwner && !traversal.cleanPauseEvidence)) {
          db.prepare('UPDATE traversal SET payload=? WHERE id=1').run(
            JSON.stringify({ ...traversal, recoveryPending: true, activeInterval: false }),
          );
        } else if (recoveredPreviousOwner) {
          db.prepare('UPDATE traversal SET payload=? WHERE id=1').run(
            JSON.stringify({ ...traversal, recoveryPending: false }),
          );
        }
      }
      db.prepare('INSERT OR REPLACE INTO owner(id,pid) VALUES(1,?)').run(process.pid);
      db.exec('COMMIT');
      return new DurableState(db);
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch (rollbackError) {
        if (!(rollbackError instanceof Error)) throw rollbackError;
      }
      try {
        db.close();
      } catch (closeError) {
        if (!(closeError instanceof Error)) throw closeError;
      }
      throw error;
    }
  }

  read(): Snapshot {
    const row = this.db.prepare('SELECT version, payload FROM checkpoint WHERE id=1').get();
    if (!row || row.version !== 1) throw new Error('Unsupported schema version');
    const value = JSON.parse(String(row.payload));
    validate(value);
    return value;
  }

  transition(change: (state: Snapshot) => Snapshot): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const next = change(this.read());
      validate(next);
      this.db.prepare('UPDATE checkpoint SET payload=? WHERE id=1').run(JSON.stringify(next));
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  readTraversal(): TraversalState {
    const row = this.db.prepare('SELECT payload FROM traversal WHERE id=1').get();
    if (!row) throw new Error('Durable traversal has not been initialized');
    const value: any = JSON.parse(String(row.payload));
    validateTraversal(value);
    if (value.timeUnit !== 'milliseconds') {
      throw new Error('Durable traversal time unit is unmarked; explicit migration required');
    }
    return value;
  }

  readTraversalSnapshot(): TraversalState {
    this.db.exec('BEGIN');
    try {
      const snapshot = this.readTraversal();
      this.db.exec('COMMIT');
      return snapshot;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  writeTraversal(state: TraversalState): void {
    validateTraversal(state);
    const payload = JSON.stringify(state);
    const serialized = JSON.parse(payload);
    validateTraversal(serialized);
    if (serialized.timeUnit !== 'milliseconds') {
      throw new Error('Durable traversal time unit is unmarked; explicit migration required');
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.db.prepare('SELECT payload FROM traversal WHERE id=1').get();
      const previous = existing ? JSON.parse(String(existing.payload)) : undefined;
      if (previous && previous.timeUnit !== 'milliseconds') {
        throw new Error('Durable traversal time unit is unmarked; explicit migration required');
      }
      if (previous?.activeInterval === true && serialized.cancelled !== previous.cancelled) {
        throw new Error('Cannot control traversal during an active interval');
      }
      this.db
        .prepare(
          'INSERT INTO traversal(id,payload) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload',
        )
        .run(payload);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  beginActiveInterval(): void {
    this.transitionTraversal(value => {
      if (value.recoveryPending || value.activeInterval === true || value.cleanPauseEvidence !== undefined) {
        throw new Error('Active interval cannot begin');
      }
      return { ...value, activeInterval: true };
    });
  }

  settleActiveInterval(elapsed: number): void {
    if (!Number.isFinite(elapsed) || elapsed < 0) throw new Error('Invalid elapsed time');
    this.transitionTraversal(value => {
      if (value.activeInterval !== true) throw new Error('No active interval to settle');
      if (!Number.isFinite(value.activeTime + elapsed)) {
        throw new Error('Elapsed time exceeds finite accounting range');
      }
      return { ...value, activeTime: value.activeTime + elapsed };
    });
  }

  endActiveInterval(): void {
    this.transitionTraversal(value => {
      if (value.activeInterval !== true) throw new Error('No active interval to end');
      return { ...value, activeInterval: false };
    });
  }

  cancel(): TraversalState {
    this.transitionTraversal(value => cancelTraversal(value));
    return this.readTraversal();
  }

  transitionTraversal(change: (state: TraversalState) => TraversalState): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const previous = this.readTraversal();
      const wasActive = previous.activeInterval === true;
      const wasCancelled = previous.cancelled;
      const next = change(previous);
      validateTraversal(next);
      const payload = JSON.stringify(next);
      const serialized = JSON.parse(payload);
      validateTraversal(serialized);
      if (serialized.timeUnit !== 'milliseconds') {
        throw new Error('Durable traversal time unit is unmarked; explicit migration required');
      }
      if (wasActive && serialized.cancelled !== wasCancelled) {
        throw new Error('Cannot control traversal during an active interval');
      }
      this.db.prepare('UPDATE traversal SET payload=? WHERE id=1').run(payload);
      afterTraversalWriteForTest?.();
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  static openForEnrichment(path: string): EnrichmentAcquisition {
    try {
      closeSync(openSync(path, 'r'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new Error('Checkpoint does not exist');
      }
      throw error;
    }
    const db = new DatabaseSync(path);
    try {
      db.exec('BEGIN IMMEDIATE');
      const tables = new Set(
        db
          .prepare("SELECT name FROM sqlite_master WHERE type='table'")
          .all()
          .map((row: any) => row.name),
      );
      if (
        !tables.has('checkpoint') ||
        !tables.has('owner') ||
        !tables.has('operator_binding') ||
        !tables.has('traversal') ||
        !tables.has('place_enrichment')
      ) {
        throw new Error('Corrupt state: missing bound checkpoint schema');
      }
      const checkpoint = db.prepare('SELECT version, payload FROM checkpoint WHERE id=1').get();
      if (!checkpoint || checkpoint.version !== 1) {
        throw new Error('Unsupported or missing checkpoint schema version');
      }
      validate(JSON.parse(String(checkpoint.payload)));
      const binding = db.prepare('SELECT payload FROM operator_binding WHERE id=1').get();
      if (!binding) throw new Error('Corrupt state: missing operator binding');
      storedBinding(binding.payload);
      const traversalRow = db.prepare('SELECT payload FROM traversal WHERE id=1').get();
      if (!traversalRow) throw new Error('Corrupt state: missing traversal');
      const traversal = JSON.parse(String(traversalRow.payload));
      validateTraversal(traversal);
      if (traversal.timeUnit !== 'milliseconds') {
        throw new Error('Durable traversal time unit is unmarked; explicit migration required');
      }
      const owner = db.prepare('SELECT pid FROM owner WHERE id=1').get();
      afterOwnerReadForTest?.();
      if (owner) {
        const pid = owner.pid;
        if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid < 1 || pid > 2147483647) {
          throw new Error('Corrupt state: invalid owner PID');
        }
        if (isAlive(pid)) throw new Error('Database is already owned');
        if (!traversal.cleanPauseEvidence) {
          throw new Error(
            'Checkpoint has unresolved crash recovery; cannot open for enrichment. ' +
              'Read-only export/export_results still works; run resume if preview recovery is known-snapshot, or run cancel/cancel_crawl if abandoning discovery to release stale ownership and unlock enrichment on already-collected places.',
          );
        }
      }
      if (traversal.activeInterval === true) {
        throw new Error(
          'Checkpoint has an active discovery interval; cannot open for enrichment. ' +
            'Read-only export/export_results still works; run resume if preview recovery is known-snapshot, or run cancel/cancel_crawl if abandoning discovery to release stale ownership and unlock enrichment on already-collected places.',
        );
      }
      db.exec(
        'CREATE TABLE IF NOT EXISTS website_harvest (provider_place_id TEXT PRIMARY KEY, payload TEXT NOT NULL);' +
          ' CREATE TABLE IF NOT EXISTS website_pages (provider_place_id TEXT NOT NULL, normalized_url TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY (provider_place_id, normalized_url));',
      );
      db.prepare('INSERT OR REPLACE INTO owner(id,pid) VALUES(1,?)').run(process.pid);
      db.exec('COMMIT');
      return new EnrichmentAcquisition(db);
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        /* Preserve acquisition failure. */
      }
      try {
        db.close();
      } catch {
        /* Preserve acquisition failure. */
      }
      throw error;
    }
  }

  readPlaceEnrichment(): Record<string, PlaceEnrichmentRecord> {
    this.db.exec('BEGIN');
    try {
      const records = readPlaceEnrichmentRows(this.db);
      this.db.exec('COMMIT');
      return records;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  readPlaceHarvest(): Record<string, PlaceHarvestRecord> {
    this.db.exec('BEGIN');
    try {
      const records = readPlaceHarvestRows(this.db);
      this.db.exec('COMMIT');
      return records;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  releaseOwner(): void {
    if (this.#ownerReleased) return;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = this.db.prepare('DELETE FROM owner WHERE id=1 AND pid=?').run(process.pid);
      if (Number(result.changes) !== 1) throw new Error('Writer ownership was not released');
      this.db.exec('COMMIT');
      this.#ownerReleased = true;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  close(): void {
    let failure: unknown;
    try {
      this.releaseOwner();
    } catch (error) {
      failure = error;
    }
    try {
      this.db.close();
    } catch (error) {
      failure ??= error;
    }
    if (failure !== undefined) throw failure;
  }
}

export class CancelOnlyAcquisition {
  #db: DatabaseSync;
  #ownerReleased = false;

  constructor(db: DatabaseSync) {
    this.#db = db;
  }

  #readTraversal(): TraversalState {
    const row = this.#db.prepare('SELECT payload FROM traversal WHERE id=1').get();
    if (!row) throw new Error('Corrupt state: missing traversal');
    const state = JSON.parse(String(row.payload));
    validateTraversal(state);
    return state;
  }

  snapshot(): TraversalState {
    this.#db.exec('BEGIN');
    try {
      const snapshot = this.#readTraversal();
      this.#db.exec('COMMIT');
      return snapshot;
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  readPlaceEnrichment(): Record<string, PlaceEnrichmentRecord> {
    this.#db.exec('BEGIN');
    try {
      const records = readPlaceEnrichmentRows(this.#db);
      this.#db.exec('COMMIT');
      return records;
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  readPlaceHarvest(): Record<string, PlaceHarvestRecord> {
    this.#db.exec('BEGIN');
    try {
      const records = readPlaceHarvestRows(this.#db);
      this.#db.exec('COMMIT');
      return records;
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  releaseOwner(): void {
    if (this.#ownerReleased) return;
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const result = this.#db.prepare('DELETE FROM owner WHERE id=1 AND pid=?').run(process.pid);
      if (Number(result.changes) !== 1) throw new Error('Writer ownership was not released');
      this.#db.exec('COMMIT');
      this.#ownerReleased = true;
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  cancel(): TraversalState {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const state = this.#readTraversal();
      if (state.activeInterval === true) {
        throw new Error('Cannot control traversal during an active interval');
      }
      const next = cancelTraversal(state);
      validateTraversal(next);
      this.#db.prepare('UPDATE traversal SET payload=? WHERE id=1').run(JSON.stringify(next));
      this.#db.exec('COMMIT');
      return next;
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  close(): void {
    let failure: unknown;
    try {
      this.releaseOwner();
    } catch (error) {
      failure = error;
    }
    try {
      this.#db.close();
    } catch (error) {
      failure ??= error;
    }
    if (failure !== undefined) throw failure;
  }
}

export class EnrichmentAcquisition {
  #db: DatabaseSync;
  #ownerReleased = false;

  constructor(db: DatabaseSync) {
    this.#db = db;
  }

  readTraversal(): TraversalState {
    this.#db.exec('BEGIN');
    try {
      const row = this.#db.prepare('SELECT payload FROM traversal WHERE id=1').get();
      if (!row) throw new Error('Corrupt state: missing traversal');
      const state = JSON.parse(String(row.payload));
      validateTraversal(state);
      if (state.timeUnit !== 'milliseconds') {
        throw new Error('Durable traversal time unit is unmarked; explicit migration required');
      }
      this.#db.exec('COMMIT');
      return state;
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  readBinding(): OperatorBinding {
    this.#db.exec('BEGIN');
    try {
      const row = this.#db.prepare('SELECT payload FROM operator_binding WHERE id=1').get();
      if (!row) throw new Error('Corrupt state: missing operator binding');
      const binding = storedBinding(row.payload);
      this.#db.exec('COMMIT');
      return binding;
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  readPlaceEnrichment(): Record<string, PlaceEnrichmentRecord> {
    this.#db.exec('BEGIN');
    try {
      const records = readPlaceEnrichmentRows(this.#db);
      this.#db.exec('COMMIT');
      return records;
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  readPlaceHarvest(): Record<string, PlaceHarvestRecord> {
    this.#db.exec('BEGIN');
    try {
      const records = readPlaceHarvestRows(this.#db);
      this.#db.exec('COMMIT');
      return records;
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  upsertPlaceHarvest(record: PlaceHarvestRecord, pages: readonly WebsitePageRecord[]): void {
    if (this.#ownerReleased) throw new Error('Writer ownership has been released');
    validatePlaceHarvestRecord(record);
    const recordPayload = JSON.stringify(record);
    let serializedRecord: unknown;
    try {
      serializedRecord = JSON.parse(recordPayload);
    } catch {
      corruptPlaceHarvest();
    }
    validatePlaceHarvestRecord(serializedRecord);

    if (!Array.isArray(pages)) {
      corruptWebsitePage();
    }
    const serializedPages: Array<{ normalizedUrl: string; payload: string }> = [];
    const seenUrls = new Set<string>();
    for (const page of pages) {
      validateWebsitePageRecord(page);
      const pagePayload = JSON.stringify(page);
      let serializedPage: unknown;
      try {
        serializedPage = JSON.parse(pagePayload);
      } catch {
        corruptWebsitePage();
      }
      validateWebsitePageRecord(serializedPage);
      if (serializedPage.providerPlaceId !== serializedRecord.providerPlaceId) {
        throw new Error('Corrupt website page record: providerPlaceId mismatch');
      }
      if (seenUrls.has(serializedPage.normalizedUrl)) {
        throw new Error('Corrupt website page record: duplicate normalizedUrl');
      }
      seenUrls.add(serializedPage.normalizedUrl);
      serializedPages.push({
        normalizedUrl: serializedPage.normalizedUrl,
        payload: pagePayload,
      });
    }

    this.#db.exec('BEGIN IMMEDIATE');
    try {
      this.#db
        .prepare(
          'INSERT INTO website_harvest(provider_place_id, payload) VALUES(?, ?) ON CONFLICT(provider_place_id) DO UPDATE SET payload=excluded.payload',
        )
        .run(serializedRecord.providerPlaceId, recordPayload);
      this.#db
        .prepare('DELETE FROM website_pages WHERE provider_place_id = ?')
        .run(serializedRecord.providerPlaceId);
      const insertPage = this.#db.prepare(
        'INSERT INTO website_pages(provider_place_id, normalized_url, payload) VALUES(?, ?, ?)',
      );
      for (const page of serializedPages) {
        insertPage.run(serializedRecord.providerPlaceId, page.normalizedUrl, page.payload);
      }
      this.#db.exec('COMMIT');
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  upsertPlaceEnrichment(record: PlaceEnrichmentRecord): void {
    if (this.#ownerReleased) throw new Error('Writer ownership has been released');
    validatePlaceEnrichmentRecord(record);
    const payload = JSON.stringify(record);
    let serialized: unknown;
    try {
      serialized = JSON.parse(payload);
    } catch {
      corruptPlaceEnrichment();
    }
    validatePlaceEnrichmentRecord(serialized);
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      this.#db
        .prepare(
          'INSERT INTO place_enrichment(provider_place_id, payload) VALUES(?, ?) ON CONFLICT(provider_place_id) DO UPDATE SET payload=excluded.payload',
        )
        .run(serialized.providerPlaceId, payload);
      this.#db.exec('COMMIT');
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  releaseOwner(): void {
    if (this.#ownerReleased) return;
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const result = this.#db.prepare('DELETE FROM owner WHERE id=1 AND pid=?').run(process.pid);
      if (Number(result.changes) !== 1) throw new Error('Writer ownership was not released');
      this.#db.exec('COMMIT');
      this.#ownerReleased = true;
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  close(): void {
    let failure: unknown;
    try {
      this.releaseOwner();
    } catch (error) {
      failure = error;
    }
    try {
      this.#db.close();
    } catch (error) {
      failure ??= error;
    }
    if (failure !== undefined) throw failure;
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EPERM') return true;
    if (code === 'ESRCH') return false;
    throw new Error(`Cannot establish owner PID status: ${code ?? error}`);
  }
}
