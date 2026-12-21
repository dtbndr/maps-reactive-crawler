import { readOnlyBoundSnapshot, validateProviderBinding, type ProviderBinding } from './durable-state.js';
import { MAPS_DATASET } from './bright-data-mapping.js';
import {
  classifyProviderRecovery,
  describeProviderRecoveryBlock,
  DEFAULT_WAIT_POLL_INTERVAL_MS,
  MAX_TIMER_MILLISECONDS,
  type ProviderRecoveryBlock,
  type ProviderRecoveryMode,
} from './durable-bright-data-submission.js';
export type { ProviderRecoveryBlock } from './durable-bright-data-submission.js';
import { isAssignedIsoCountry } from './iso-country.js';
import type { ResolvedLocation } from './location.js';
import { validateOperatorConfig, type OperatorConfig } from './operator.js';
import { PolygonValidationError, summarizePolygonArea, type PolygonAreaSummary } from './polygon.js';
import { effectiveResumeLimits, providerResumeFingerprint } from './provider-resume-fingerprint.js';
export { effectiveResumeLimits } from './provider-resume-fingerprint.js';
import type { TraversalLimits, TraversalState } from './traversal.js';

type Invocation = OperatorConfig & { operation: 'start' | 'resume'; query: { keyword: string; country: string }; account: string; dataset: string; zoom: number; limitPerInput: number };
type Estimate = {
  currency: 'USD'; ratePerThousandRecords: number; remainingNewSubmissions: number; maxNewRecords: number; estimatedMaxAmount: number;
  inFlightObservations: number; assumptions: string; disclaimer: string;
};
export type ProviderPreview = { kind: 'blocked'; reason: string } | { kind: 'preview'; invocation: Invocation; estimate: Estimate; notice: string; authorization: 'not-authorized'; wait: boolean; pollIntervalMs?: number; maxWaitMs?: number; resolvedLocation?: ResolvedLocation; areaSummary?: PolygonAreaSummary };

// Observed in docs/research/bounded-live-discovery-observation.md; indicative only, not an account quote.
const REFERENCE_RATE_USD_PER_THOUSAND_RECORDS = 1.5;
const NOTICE = 'Direct API use; MCP is optional. The operator owns the account, billing and data rights. Local abort does not cancel remote work. Observations are not automatically spaced across resumes. This preview implies no authorization.';
const WAIT_NOTICE = ' With --wait this process stays running through Retry-After and polling, bounded by the active-ms limit.';

const object = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** Read-only preview of an effective invocation; never grants authority or performs I/O. The estimate is computed, not attested. */
export function previewProviderInvocation(input: unknown): ProviderPreview {
  const blocked = (reason: string): ProviderPreview => ({ kind: 'blocked', reason });
  if (!object(input) || !object(input.invocation)) return blocked('Invalid effective invocation');
  const invocation = input.invocation;
  if ((invocation.operation !== 'start' && invocation.operation !== 'resume') || !object(invocation.query) || !text(invocation.query.keyword) || !text(invocation.query.country) || !text(invocation.account) || !text(invocation.dataset)) return blocked('Invalid effective invocation');
  let normalizedConfig: OperatorConfig;
  try {
    if (invocation.dataset !== MAPS_DATASET) return blocked('Invalid effective invocation');
    validateProviderBinding({ version: 2, mode: 'bright-data', keyword: invocation.query.keyword, country: invocation.query.country, zoom: invocation.zoom, limitPerInput: invocation.limitPerInput });
    normalizedConfig = validateOperatorConfig({ geometry: invocation.geometry, limits: invocation.limits } as OperatorConfig);
  }
  catch (error) {
    if (error instanceof PolygonValidationError) return blocked(error.message);
    return blocked('Invalid effective invocation');
  }
  const wait = input.wait ?? false;
  if (typeof wait !== 'boolean') return blocked('Invalid wait setting');
  const rawPollIntervalMs = input.pollIntervalMs;
  if (rawPollIntervalMs !== undefined) {
    if (!wait) return blocked('pollIntervalMs requires wait: true');
    if (typeof rawPollIntervalMs !== 'number' || !Number.isSafeInteger(rawPollIntervalMs) || rawPollIntervalMs < 1 || rawPollIntervalMs > MAX_TIMER_MILLISECONDS) {
      return blocked(`Invalid pollIntervalMs setting: expected integer between 1 and ${MAX_TIMER_MILLISECONDS}`);
    }
  }
  const rawMaxWaitMs = input.maxWaitMs;
  if (rawMaxWaitMs !== undefined) {
    if (!wait) return blocked('maxWaitMs requires wait: true');
    if (typeof rawMaxWaitMs !== 'number' || !Number.isSafeInteger(rawMaxWaitMs) || rawMaxWaitMs < 1 || rawMaxWaitMs > MAX_TIMER_MILLISECONDS) {
      return blocked(`Invalid maxWaitMs setting: expected integer between 1 and ${MAX_TIMER_MILLISECONDS}`);
    }
  }
  const submissionsUsed = input.submissionsUsed ?? 0; const inFlightObservations = input.inFlightObservations ?? 0;
  if (!count(submissionsUsed) || !count(inFlightObservations)) return blocked('Invalid submission or in-flight count');
  let resolvedLocation: ResolvedLocation | undefined;
  if (input.resolvedLocation !== undefined) {
    const raw = input.resolvedLocation;
    if (
      !object(raw) ||
      !text(raw.text) ||
      !text(raw.label) ||
      !text(raw.attribution) ||
      typeof raw.country !== 'string' ||
      !isAssignedIsoCountry(raw.country) ||
      typeof raw.latitude !== 'number' ||
      !Number.isFinite(raw.latitude) ||
      Math.abs(raw.latitude) > 90 ||
      typeof raw.longitude !== 'number' ||
      !Number.isFinite(raw.longitude) ||
      Math.abs(raw.longitude) > 180
    ) {
      return blocked('Invalid resolvedLocation');
    }
    resolvedLocation = {
      text: raw.text,
      label: raw.label,
      country: raw.country,
      latitude: raw.latitude,
      longitude: raw.longitude,
      attribution: raw.attribution,
    };
  }
  const normalizedInvocation: Invocation = {
    ...(invocation as Invocation),
    geometry: normalizedConfig.geometry,
    limits: normalizedConfig.limits,
  };
  const areaSummary = normalizedConfig.geometry.area.type === 'polygon'
    ? summarizePolygonArea(normalizedConfig.geometry.area.polygon, normalizedConfig.geometry.spacing)
    : undefined;
  const { limits, limitPerInput } = normalizedInvocation;
  const remainingNewSubmissions = Math.max(0, limits.submissions - submissionsUsed);
  const maxNewRecords = remainingNewSubmissions * limitPerInput;
  // Snapshot the displayed values; later caller mutation cannot change the preview.
  return structuredClone({
    kind: 'preview', invocation: normalizedInvocation, notice: wait ? NOTICE + WAIT_NOTICE : NOTICE, authorization: 'not-authorized', wait,
    ...(wait ? { pollIntervalMs: rawPollIntervalMs ?? DEFAULT_WAIT_POLL_INTERVAL_MS } : {}),
    ...(rawMaxWaitMs !== undefined ? { maxWaitMs: rawMaxWaitMs } : {}),
    ...(resolvedLocation !== undefined ? { resolvedLocation } : {}),
    ...(areaSummary !== undefined ? { areaSummary } : {}),
    estimate: {
      currency: 'USD', ratePerThousandRecords: REFERENCE_RATE_USD_PER_THOUSAND_RECORDS, remainingNewSubmissions, maxNewRecords, estimatedMaxAmount: maxNewRecords * REFERENCE_RATE_USD_PER_THOUSAND_RECORDS / 1000, inFlightObservations,
      assumptions: 'Upper bound: every remaining new submission returns the full limit-per-input records. Already-submitted (in-flight) observations are not recounted; later retrievals are not priced separately.',
      disclaimer: 'Indicative reference rate observed in one run, not an account quote or cap; actual charges may differ.',
    },
  });
}

export type ProviderResumePreview = {
  binding: ProviderBinding;
  geometry: TraversalState['geometry'];
  limits: TraversalLimits;
  knownIds: { attemptId: string; id: string }[];
  submissionsUsed: number;
  inFlightObservations: number;
  gaps: TraversalState['gaps'];
  recovery: ProviderRecoveryMode;
  recoveryBlock?: ProviderRecoveryBlock;
  fingerprint: string;
  authorization: 'not-authorized';
};

/** Read only; the fingerprint is a stale-state detector, not consent or authentication. */
export function previewProviderResume(path: string, requested: Partial<TraversalLimits> = {}): ProviderResumePreview {
  const snapshot = readOnlyBoundSnapshot(path);
  if (snapshot.binding.version !== 2) throw new Error('Checkpoint is not provider-bound');
  const limits = effectiveResumeLimits(snapshot.traversal, requested);
  const owner = { pid: snapshot.ownerPid, alive: snapshot.ownerAlive };
  const recovery = classifyProviderRecovery(snapshot.traversal, owner);
  const recoveryBlock = recovery === 'blocked' ? describeProviderRecoveryBlock(snapshot.traversal, owner) : undefined;
  const fingerprint = providerResumeFingerprint(snapshot.binding, snapshot.traversal, snapshot.checkpointPayload, snapshot.ownerPid, limits);
  return {
    binding: snapshot.binding,
    geometry: snapshot.traversal.geometry,
    limits,
    knownIds: snapshot.traversal.attempts.filter(a => a.knownId !== undefined).map(a => ({ attemptId: a.id, id: a.knownId! })),
    submissionsUsed: snapshot.traversal.submissions,
    inFlightObservations: snapshot.traversal.attempts.filter(a => a.knownId !== undefined && a.status !== 'observed').length,
    gaps: snapshot.traversal.gaps,
    recovery,
    ...(recoveryBlock !== undefined ? { recoveryBlock } : {}),
    fingerprint,
    authorization: 'not-authorized',
  };
}
