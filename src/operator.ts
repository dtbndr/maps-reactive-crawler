import {
  projectV2Checkpoint,
  type ExportCaveats,
  type ExportCounts,
  type ExportDedupeInfo,
  type ExportProjection,
  type OperatorDedupedExport,
  type OperatorExport,
  type OperatorOccurrence,
  type ProviderPlaceIdGroup,
} from './operator-v2-projection-internal.js';
import { formatExport, type ExportSummary, type FormattedExport } from './export-formats.js';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DurableState, readOnlyCheckpointSnapshot } from './durable-state.js';
import { DurableStopError, executeDurableDiscovery, type SyntheticObserve, type SyntheticSend } from './durable-discovery.js';
import { validateGeometry, type GeometryInput } from './index.js';
import { classifyOperatorEligibility, projectOperatorStatus, type OperatorEligibility, type OperatorStatus } from './operator-status.js';
import { createTraversal, promoteCellsBlocked, type DiscoveryResult, type TraversalLimits } from './traversal.js';

export { classifyOperatorEligibility, projectOperatorStatus, type OperatorEligibility, type OperatorStatus };

export type OperatorConfig = { geometry: GeometryInput; limits: TraversalLimits };
export type SyntheticFixture = {
  version: 1;
  discoveries: Record<string, { id: string; observationId: string }>;
  observations: Record<string, { result: DiscoveryResult; elapsed: number }>;
};
export type ParsedSyntheticFixture = SyntheticFixture & { identity: string };

/** Check a selected submission fixture entry only after eligibility permits a new submission. */
export function precheckOperatorFixture(decision: OperatorEligibility, hasDiscovery: (workId: string) => boolean): string | undefined {
  if (decision.kind !== 'submit' || !decision.workId) return undefined;
  if (!hasDiscovery(decision.workId)) throw new Error(`Missing fixture discovery for ${decision.workId}`);
  return decision.workId;
}

function exactObject(value: unknown, keys: string[], label: string): asserts value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`Invalid ${label}`);
  const actual = Object.keys(value);
  if (actual.length !== keys.length || keys.some(key => !Object.hasOwn(value, key))) throw new Error(`Invalid ${label} fields`);
}

export function validateOperatorConfig(config: OperatorConfig): OperatorConfig {
  exactObject(config, ['geometry', 'limits'], 'operator configuration');
  exactObject(config.geometry, ['seed', 'spacing', 'area'], 'geometry');
  exactObject(config.geometry.seed, ['latitude', 'longitude'], 'seed coordinate');
  if (config.geometry.area?.type === 'bbox') exactObject(config.geometry.area, ['type', 'south', 'north', 'west', 'east'], 'bbox');
  else if (config.geometry.area?.type === 'radius') exactObject(config.geometry.area, ['type', 'radius'], 'radius');
  else if (config.geometry.area?.type === 'polygon') exactObject(config.geometry.area, ['type', 'polygon'], 'polygon');
  else throw new Error('Invalid area');
  exactObject(config.limits, ['cells', 'submissions', 'activeTime'], 'limits');
  const normalizedGeometry = validateGeometry(config.geometry);
  createTraversal(normalizedGeometry, config.limits);
  return { geometry: normalizedGeometry, limits: config.limits };
}

type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

// JSON.parse does not expose duplicate object keys, so parse containers explicitly
// while delegating primitive/string decoding to its strict JSON grammar.
function parseUniqueJson(source: string): JsonValue {
  let offset = 0;
  const whitespace = (): void => { while (offset < source.length && /[ \t\n\r]/.test(source[offset]!)) offset++; };
  const string = (): string => {
    const start = offset++;
    while (offset < source.length) {
      if (source[offset] === '\\') { offset += 2; continue; }
      if (source[offset++] === '"') return JSON.parse(source.slice(start, offset)) as string;
    }
    throw new Error('Malformed JSON string');
  };
  const value = (): JsonValue => {
    whitespace();
    if (source[offset] === '{') {
      offset++; whitespace(); const object: { [key: string]: JsonValue } = Object.create(null) as { [key: string]: JsonValue };
      if (source[offset] === '}') { offset++; return object; }
      for (;;) {
        whitespace(); if (source[offset] !== '"') throw new Error('Malformed JSON object key');
        const key = string(); if (Object.hasOwn(object, key)) throw new Error(`Duplicate JSON key: ${key}`);
        whitespace(); if (source[offset++] !== ':') throw new Error('Malformed JSON object');
        object[key] = value(); whitespace();
        const separator = source[offset++]; if (separator === '}') return object;
        if (separator !== ',') throw new Error('Malformed JSON object');
      }
    }
    if (source[offset] === '[') {
      offset++; whitespace(); const array: JsonValue[] = [];
      if (source[offset] === ']') { offset++; return array; }
      for (;;) { array.push(value()); whitespace(); const separator = source[offset++]; if (separator === ']') return array; if (separator !== ',') throw new Error('Malformed JSON array'); }
    }
    if (source[offset] === '"') return string();
    const start = offset;
    while (offset < source.length && !/[ \t\n\r,}\]]/.test(source[offset]!)) offset++;
    if (start === offset) throw new Error('Malformed JSON value');
    return JSON.parse(source.slice(start, offset)) as JsonValue;
  };
  const result = value(); whitespace();
  if (offset !== source.length) throw new Error('Trailing JSON data');
  return result;
}

function validateDiscoveryResult(result: unknown): asserts result is DiscoveryResult {
  if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error('Invalid discovery result');
  const item = result as Record<string, unknown>;
  if (item.status === 'empty' || item.status === 'unrecognized') {
    exactObject(item, ['status'], 'discovery result'); return;
  }
  if (item.status === 'failed') {
  if (Object.keys(item).some(key => !['status', 'cause', 'scope'].includes(key)) || typeof item.scope !== 'string' || !['isolated', 'global'].includes(item.scope) || (item.cause !== undefined && typeof item.cause !== 'string')) throw new Error('Invalid failed discovery result');
    return;
  }
  if (item.status !== 'success' || Object.keys(item).some(key => !['status', 'candidates'].includes(key)) || !Array.isArray(item.candidates)) throw new Error('Invalid discovery result');
  for (const candidate of item.candidates) {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) throw new Error('Invalid discovery candidate');
    const value = candidate as Record<string, unknown>;
    if (Object.keys(value).some(key => !['id', 'coordinate', 'verifiedCanonicalKey'].includes(key)) || typeof value.id !== 'string' || !value.id.trim()) throw new Error('Invalid discovery candidate');
    if (value.coordinate !== undefined && value.coordinate !== null) {
      const coordinate = value.coordinate as Record<string, unknown>;
      if (!coordinate || typeof coordinate !== 'object' || Array.isArray(coordinate)) throw new Error('Invalid candidate coordinate');
      exactObject(coordinate, ['latitude', 'longitude'], 'candidate coordinate');
      const { latitude, longitude } = coordinate;
      if (typeof latitude !== 'number' || !Number.isFinite(latitude) || latitude < -90 || latitude > 90 || typeof longitude !== 'number' || !Number.isFinite(longitude) || longitude < -180 || longitude > 180) throw new Error('Invalid candidate coordinate');
    }
    if (value.verifiedCanonicalKey !== undefined && (typeof value.verifiedCanonicalKey !== 'string' || !value.verifiedCanonicalKey.trim())) throw new Error('Invalid verified candidate key');
  }
}

export function parseSyntheticFixture(bytes: Uint8Array): ParsedSyntheticFixture {
  if (!(bytes instanceof Uint8Array)) throw new Error('Fixture must be bytes');
  const source = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const parsed = parseUniqueJson(source);
  exactObject(parsed, ['version', 'discoveries', 'observations'], 'fixture');
  if (parsed.version !== 1) throw new Error('Unsupported fixture version');
  if (!parsed.discoveries || typeof parsed.discoveries !== 'object' || Array.isArray(parsed.discoveries) || !parsed.observations || typeof parsed.observations !== 'object' || Array.isArray(parsed.observations)) throw new Error('Invalid fixture mappings');
  const discoveries = parsed.discoveries as Record<string, unknown>;
  const observations = parsed.observations as Record<string, unknown>;
  const idsByWork = new Map<string, Set<string>>();
  for (const [workId, value] of Object.entries(discoveries)) {
    const coordinates = workId.startsWith('work:') ? workId.slice('work:'.length).split(',') : [];
    if (coordinates.length !== 2 || coordinates.some(coordinate => !Number.isInteger(Number(coordinate)) || String(Number(coordinate)) !== coordinate)) throw new Error('Invalid work ID');
    exactObject(value, ['id', 'observationId'], 'discovery');
    const { id, observationId } = value;
    if (typeof id !== 'string' || !id.trim() || typeof observationId !== 'string' || !observationId.trim() || id !== observationId || !Object.hasOwn(observations, observationId)) throw new Error('Invalid discovery observation reference');
    const ids = idsByWork.get(workId) ?? new Set<string>();
    if (ids.has(id)) throw new Error('Duplicate ID for work');
    ids.add(id); idsByWork.set(workId, ids);
  }
  for (const [observationId, value] of Object.entries(observations)) {
    exactObject(value, ['result', 'elapsed'], 'observation');
    if (!Number.isFinite(value.elapsed) || (value.elapsed as number) < 0) throw new Error('Invalid observation elapsed time');
    validateDiscoveryResult(value.result);
    if (typeof observationId !== 'string') throw new Error('Invalid observation ID');
  }
  return { version: 1, discoveries: discoveries as SyntheticFixture['discoveries'], observations: observations as SyntheticFixture['observations'], identity: createHash('sha256').update(bytes).digest('hex') };
}

export type OperatorBlockReason = 'cancelled' | 'paused' | 'recovery-pending' | 'global-gap' | 'parked-only-uncertainty' | 'refuse-unknown-id' | 'refuse-safe-retry' | 'active-time-limit';
export type OperatorRunResult = { version: 1; command: 'start' | 'resume'; status: OperatorStatus };
type InternalRunResult = { kind: 'completed' | 'partial'; state: import('./traversal.js').TraversalState } | { kind: 'blocked'; reason: OperatorBlockReason; state: import('./traversal.js').TraversalState };
export type OperatorStartOptions = OperatorConfig & { checkpoint: string; fixture: string; onPreflight: (configuration: OperatorConfig) => void; signal?: AbortSignal };
export type OperatorResumeOptions = { checkpoint: string; fixture: string; limits?: Partial<TraversalLimits>; signal?: AbortSignal };

export type OperatorDiscoveryDependencies = { send: SyntheticSend; observe: SyntheticObserve; onPreflight: (configuration: OperatorConfig) => void };

async function executeOperatorDiscovery(state: DurableState, fixture: ParsedSyntheticFixture, dependencies: OperatorDiscoveryDependencies, signal?: AbortSignal): Promise<InternalRunResult> {
  let partial = state.readTraversal().gaps.some(gap => ['failed', 'unrecognized'].includes(gap.cause) && gap.status !== 'resolved' && gap.status !== 'skipped');
  for (;;) {
    let current = state.readTraversal();
    if (signal?.aborted) return { kind: 'blocked', reason: 'cancelled', state: current };
    let decision = classifyOperatorEligibility(current);
    if (['cancelled', 'paused', 'recovery-pending', 'global-gap', 'parked-only-uncertainty', 'refuse-unknown-id', 'refuse-safe-retry'].includes(decision.kind)) {
      return { kind: 'blocked', reason: decision.kind as OperatorBlockReason, state: current };
    }
    if (!['submit', 'observe-known-id', 'submission-cap', 'active-time-cap', 'exhausted'].includes(decision.kind)) {
      return { kind: 'blocked', reason: 'recovery-pending', state: current };
    }
    if (current.cellsBlocked?.length && current.admitted.length < current.limits.cells && current.activeTime < current.limits.activeTime) {
      state.transitionTraversal(promoteCellsBlocked);
      current = state.readTraversal();
      decision = classifyOperatorEligibility(current);
    }
    if (['submission-cap', 'active-time-cap', 'exhausted'].includes(decision.kind)) return { kind: partial ? 'partial' : 'completed', state: current };
    if (decision.kind !== 'submit' && decision.kind !== 'observe-known-id') return { kind: 'blocked', reason: 'recovery-pending', state: current };

    if (decision.kind === 'submit') {
      precheckOperatorFixture(decision, workId => Object.hasOwn(fixture.discoveries, workId));
      const discovery = fixture.discoveries[decision.workId!];
      if (!fixture.observations[discovery.observationId]) throw new Error(`Missing fixture observation for ${discovery.observationId}`);
    } else {
      const attempt = current.attempts.find(item => item.id === decision.attemptId);
      if (!attempt?.knownId) return { kind: 'blocked', reason: 'refuse-unknown-id', state: current };
      if (!fixture.observations[attempt.knownId]) throw new Error(`Missing fixture observation for ${attempt.knownId}`);
    }

    try {
      const next = executeDurableDiscovery(state, dependencies.send, dependencies.observe, 'isolated');
      if (next.gaps.some(gap => gap.cause === 'failed' || gap.cause === 'unrecognized')) partial = true;
    } catch (error) {
      if (error instanceof DurableStopError) return { kind: 'blocked', reason: error.reason === 'active-time-limit' ? 'active-time-limit' : 'recovery-pending', state: state.readTraversal() };
      throw error;
    }
    // Let zero-delay timers scheduled by this invocation abort before another operation.
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    if (signal?.aborted) return { kind: 'blocked', reason: 'cancelled', state: state.readTraversal() };
  }
}

function response<T extends 'start' | 'resume' | 'cancel'>(
  command: T,
  snapshot: import('./traversal.js').TraversalState,
  placeEnrichment?: Readonly<Record<string, import('./durable-state.js').PlaceEnrichmentRecord>>,
  placeHarvest?: Readonly<Record<string, import('./durable-state.js').PlaceHarvestRecord>>,
): { version: 1; command: T; status: OperatorStatus } {
  return { version: 1, command, status: projectOperatorStatus(snapshot, undefined, placeEnrichment, placeHarvest) };
}

export function status(options: { checkpoint: string }): OperatorStatus {
  const snapshot = readOnlyCheckpointSnapshot(options.checkpoint);
  return projectOperatorStatus(snapshot.traversal, { pid: snapshot.ownerPid, alive: snapshot.ownerAlive }, snapshot.placeEnrichment, snapshot.placeHarvest);
}

export type ExportFormat = 'json' | 'jsonl' | 'csv';
export type {
  ExportCaveats,
  ExportCounts,
  ExportDedupeInfo,
  ExportProjection,
  ExportSummary,
  FormattedExport,
  OperatorDedupedExport,
  OperatorExport,
  OperatorOccurrence,
  ProviderPlaceIdGroup,
};
export function exportResults(options: { checkpoint: string; format?: 'json'; insideOnly?: boolean; dedupe: true }): OperatorDedupedExport;
export function exportResults(options: { checkpoint: string; format?: 'json'; insideOnly?: boolean; dedupe?: false }): OperatorExport;
export function exportResults(options: { checkpoint: string; format?: 'json'; insideOnly?: boolean; dedupe?: boolean }): OperatorExport | OperatorDedupedExport;
export function exportResults(options: { checkpoint: string; format: 'jsonl' | 'csv'; insideOnly?: boolean; dedupe?: boolean }): FormattedExport;
export function exportResults(options: { checkpoint: string; format?: ExportFormat; insideOnly?: boolean; dedupe?: boolean }): OperatorExport | OperatorDedupedExport | FormattedExport;
export function exportResults(options: { checkpoint: string; format?: ExportFormat; insideOnly?: boolean; dedupe?: boolean }): OperatorExport | OperatorDedupedExport | FormattedExport {
  if (options.format === 'jsonl' || options.format === 'csv') {
    return formatExport({
      checkpoint: options.checkpoint,
      format: options.format,
      ...(options.insideOnly !== undefined ? { insideOnly: options.insideOnly } : {}),
      ...(options.dedupe !== undefined ? { dedupe: options.dedupe } : {}),
    });
  }
  if (options.format !== undefined && options.format !== 'json') throw new Error('Unsupported export format');
  return projectV2Checkpoint({
    checkpoint: options.checkpoint,
    ...(options.insideOnly !== undefined ? { insideOnly: options.insideOnly } : {}),
    ...(options.dedupe !== undefined ? { dedupe: options.dedupe } : {}),
  });
}

export function cancelCheckpoint(options: { checkpoint: string }): { version: 1; command: 'cancel'; status: OperatorStatus } {
  const acquisition = DurableState.acquireCancelOnly(options.checkpoint);
  try {
    acquisition.cancel();
    acquisition.releaseOwner();
    return response('cancel', acquisition.snapshot(), acquisition.readPlaceEnrichment(), acquisition.readPlaceHarvest());
  } finally { acquisition.close(); }
}

export async function runOperatorWithDependencies(command: 'start' | 'resume', options: OperatorStartOptions | OperatorResumeOptions, dependencies: OperatorDiscoveryDependencies, parsedFixture?: ParsedSyntheticFixture): Promise<OperatorRunResult> {
  const fixture = parsedFixture ?? parseSyntheticFixture(readFileSync(options.fixture));
  if (command === 'start') {
    const startOptions = options as OperatorStartOptions;
    const validated = validateOperatorConfig({ geometry: startOptions.geometry, limits: startOptions.limits });
    const config: OperatorConfig = {
      geometry: {
        seed: { ...validated.geometry.seed },
        spacing: validated.geometry.spacing,
        area: structuredClone(validated.geometry.area),
      },
      limits: { ...validated.limits },
    };
    if (typeof dependencies.onPreflight !== 'function') throw new Error('Preflight callback is required');
    dependencies.onPreflight({
      geometry: {
        seed: { ...config.geometry.seed },
        spacing: config.geometry.spacing,
        area: structuredClone(config.geometry.area),
      },
      limits: { ...config.limits },
    });
    DurableState.createBound(startOptions.checkpoint, fixture.identity, createTraversal(config.geometry, config.limits));
  }
  const state = DurableState.openBound(options.checkpoint, fixture.identity);
  try {
    const current = state.readTraversal();
    const requested = command === 'resume' ? (options as OperatorResumeOptions).limits ?? {} : {};
    if (typeof requested !== 'object' || requested === null || Array.isArray(requested)) throw new Error('Invalid resume limits');
    const allowed = ['cells', 'submissions', 'activeTime'];
    if (Object.keys(requested).some(key => !allowed.includes(key))) throw new Error('Invalid resume limit name');
    for (const key of Object.keys(requested) as (keyof TraversalLimits)[]) {
      const value = requested[key];
      if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isSafeInteger(value) || value <= current.limits[key]) throw new Error(`Resume ${key} limit must strictly increase`);
    }
    if (command === 'resume' && Object.keys(requested).length) {
      const limits = { ...current.limits, ...requested };
      validateOperatorConfig({ geometry: current.geometry, limits });
      state.writeTraversal({ ...current, limits });
    }
    const result = await executeOperatorDiscovery(state, fixture, dependencies, options.signal);
    if (result.kind === 'blocked' && result.reason === 'cancelled') state.cancel();
    state.releaseOwner();
    return response(command, state.readTraversalSnapshot(), state.readPlaceEnrichment(), state.readPlaceHarvest());
  } finally { state.close(); }
}

export async function start(options: OperatorStartOptions): Promise<OperatorRunResult> {
  const fixture = parseSyntheticFixture(readFileSync(options.fixture));
  return runOperatorWithDependencies('start', options, {
    send: workId => ({ id: fixture.discoveries[workId]!.id }),
    observe: id => fixture.observations[id]!,
    onPreflight: options.onPreflight,
  }, fixture);
}

export async function resume(options: OperatorResumeOptions): Promise<OperatorRunResult> {
  const fixture = parseSyntheticFixture(readFileSync(options.fixture));
  return runOperatorWithDependencies('resume', options, {
    send: workId => ({ id: fixture.discoveries[workId]!.id }),
    observe: id => fixture.observations[id]!,
    onPreflight: () => {},
  }, fixture);
}
