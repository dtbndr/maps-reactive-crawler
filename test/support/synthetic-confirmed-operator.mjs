// Internal test orchestration only. Neither this confirmation nor its transport authorizes HTTP.
import { DurableState } from '../../dist/durable-state.js';
import { previewProviderInvocation, previewProviderResume } from '../../dist/provider-preview.js';
import { runSyntheticBrightData } from '../../dist/durable-bright-data-submission.js';
import { projectOperatorStatus } from '../../dist/operator.js';
import { createTraversal } from '../../dist/traversal.js';

export async function runConfirmedSyntheticOperator(command, input, affirm, transport) {
  // Capture all inputs before displaying anything; the callback cannot change what is run.
  const options = structuredClone(input);
  const resume = command === 'resume' ? previewProviderResume(options.checkpoint, options.limits) : undefined;
  const binding = resume?.binding ?? options.binding;
  if (JSON.stringify(binding) !== JSON.stringify(options.binding)) throw new Error('Checkpoint binding mismatch');
  const geometry = resume?.geometry ?? options.geometry;
  const limits = resume?.limits ?? options.limits;
  const invocation = { operation: command, query: { keyword: binding.keyword, country: binding.country }, geometry, limits, account: options.account, dataset: options.dataset, zoom: binding.zoom, limitPerInput: binding.limitPerInput };
  const counts = { submissionsUsed: resume?.submissionsUsed ?? 0, inFlightObservations: resume?.inFlightObservations ?? 0 };
  const preview = previewProviderInvocation({ invocation, ...counts });
  if (preview.kind === 'blocked') throw new Error(preview.reason);
  if (await affirm(structuredClone(preview)) !== true) throw new Error('Synthetic confirmation declined');
  // Revalidate the invocation immediately before any checkpoint mutation.
  const checked = previewProviderInvocation({ invocation, ...counts });
  if (checked.kind === 'blocked') throw new Error(checked.reason);
  if (command === 'start') DurableState.createBound(options.checkpoint, binding, createTraversal(preview.invocation.geometry, preview.invocation.limits));
  const state = resume
    ? DurableState.openProviderGuarded(options.checkpoint, binding, options.limits ?? {}, resume.fingerprint)
    : DurableState.openBound(options.checkpoint, binding);
  try {
    if (resume && Object.keys(options.limits ?? {}).length) state.writeTraversal({ ...state.readTraversal(), limits: preview.invocation.limits });
    await runSyntheticBrightData(state, transport, options.bounds);
    state.releaseOwner();
    return { version: 1, command, status: projectOperatorStatus(state.readTraversalSnapshot(), undefined, state.readPlaceEnrichment(), state.readPlaceHarvest()) };
  } finally { state.close(); }
}
