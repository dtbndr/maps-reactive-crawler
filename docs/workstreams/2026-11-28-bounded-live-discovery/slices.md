# Bounded Live Discovery Workstream Slices

Agent-facing. The operator does not need to read this file.

## Objective
Prepare and fixture-rehearse a useful BYOK coordinate discovery with an honestly bounded operational procedure, then seek separate approval for a live test only if evidence and controls permit it; otherwise record a specific blocker.

## Scope
**In scope**
- Reconcile current technical contracts, applicable account-specific pricing, safe field inspection and structural evidence; do not log raw payloads or secrets.
- Remove rights attestation from discovery preview/execution guards, their tests and current guidance; explicitly supersede the former rights-evidence requirement for this path.
- Rehearse the supported path using fixtures; correct only evidenced first-release P1 gaps within the approved boundaries, using a proven manual workaround where adequate or the smallest tested guard otherwise.
- Prepare a concrete bounded live proposal or document blockers; perform a live test only with separate explicit approval of both the call and spending.

**Out of scope**
- Geocoding, publication, per-URL detail probes or integration, enrichment, account changes, other contract changes and unapproved paid or live calls. No real customer data or credentials in artifacts.

## Key files
- `src/cli.ts`, `src/operator.ts`, `src/provider-preview.ts`, `src/synthetic-bright-data-operator.ts`: preview, confirmation and execution guard seams; trace related evidence validation and CLI error messages before changing.
- `src/bright-data-http-candidate.ts`, `src/bright-data-handoff.ts`, `src/durable-bright-data-submission.ts`, `src/traversal.ts`: provider lifecycle, bounded waits, durable IDs and recovery.
- `test/provider-preview.test.mjs`, `test/provider-resume-preview.test.mjs`, `test/provider-cli-preview.test.mjs`, `test/provider-cli-production.test.mjs`, `test/synthetic-bright-data-operator.test.mjs`, `test/synthetic-confirmed-operator.test.mjs`: guard and fake-provider coverage; expand based on actual seams.
- `README.md`, `docs/happy-path.md`, `docs/milestones/03-provider-integrations.md`, `docs/research/bright-data-mcp.md`, earlier discovery and polling safety workstreams: current guidance and evidence; preserve history while clearly identifying supersession.
- `docs/research/legacy-reactive-crawl.md`: historical context, not proof of current behavior.

## Architecture invariant
One operator-supplied coordinate and explicit geography, keyword and country feed bounded discovery using the operator's own credentials. Technical/pricing checks, fresh affirmative confirmation of each effective invocation, durable known-ID handling and independent explicit live-call and spend approvals remain mandatory. Rights attestation is not a gate on this path; this specifically supersedes the rights evidence requirements in prior discovery and milestone guidance, not other contracts or operator responsibilities. No automatic resend of unknown submissions, no secret or raw payload logging, and no claim local timeout cancels remote work. Fixtures and fake transport cannot establish live behavior.

## Assumptions and design decisions
- Current provider technical documentation and account-specific pricing must be reconciled against actual request, snapshot, progress, retrieval, response and stop semantics. Capture sources, dates, assumptions, relevant field availability and discrepancies; account entitlement, billing units, minimums, failures, taxes, ongoing jobs and cancellation cannot be inferred from public prices. Historical rich snapshot observations are not a present schema guarantee. Choose a small useful set of discovery fields and a structural evidence record (such as field presence/types and counts), without raw payload or sensitive values. If a useful safe inspection cannot be specified or contracts differ materially, stop for operator decision rather than inventing behavior.
- Explicit operator decision removes rights attestation from preview/execution, tests and current guidance for this path; prior historical requirements are superseded, not silently erased. Operator owns the rights relationship. Reject retaining a checkbox or replacing it with an equivalent rights-evidence gate. Do not remove technical/pricing evidence or confirmation; verify rejected/missing remaining evidence and declined confirmation still prevent credential access, mutation and network.
- Default one cell and one submission. Before a live proposal specify concrete total progress observations and retrieval attempts across every invocation and resume, provider-supported cadence including retry instructions, per-request timeout and total elapsed deadline across resumes, plus explicit geography, result cap and other existing limits. Account for all attempts, including failures and interrupted invocations; inability to prove the remaining aggregate budget or timing means stop. Stop at first 429, provider error, unsupported instruction or ambiguous acknowledgment; preserve any known snapshot ID, never automatically resend an unknown submission, and report possible continuing remote work and billing uncertainty. An estimated $1.50/1000 is neither approval nor a currency cap. Obtain account-specific estimate and state if cost cannot be bounded.
- A documented manual operational workaround is acceptable only if fixture rehearsal demonstrates it actually enforces aggregate counts, cadence and elapsed limits across process resumes, including interruption and uncertainty, with a clear fail-closed procedure; otherwise add the minimum tested guard necessary. The across-resume elapsed cutoff must remain effective while awaiting fresh interactive confirmation and through dispatch: an admission check before the prompt alone is insufficient. Prove that confirmation arriving at or after the cutoff cannot initiate provider I/O, using an effective manual control or the smallest tested guard; otherwise block live execution. Do not assume current per-invocation limits are aggregate. If no provider-supported cadence or reliable enforcement can be established, document a blocker. Do not invent an interval or silently widen scope; material new policy or changes to an approved contract return to the operator.
- Reapply the first-release priority filter at preflight and fix dispatch: identify supported scenario, evidence of P1 harm, smallest safe solution or workaround and impact on gates; unrelated lower-priority items remain out of scope. The oracle signed off on the design; this folder remains a draft until operator approval, and approval does not itself authorize implementation, a live call or spend.

### Implementation discretion
Local names, helper decomposition, synthetic values, wording and compatible test organization are incidental; do not select provider policy or aggregate budget values without evidence and operator approval.

### Unresolved design blockers
Current technical/pricing evidence, concrete bounded parameters and safely inspectable fields are not yet established. If evidence or a workable enforcement procedure is unavailable, document the blocker; do not execute live. Material scope or contract decisions require operator adjudication.

## Final verification
After separately authorized implementation, run `mise install`, `mise exec -- npm ci`, `mise exec -- npm run build`, `mise exec -- npm run check` and `git diff --check`; record actual results. Build before focused RED/GREEN runs because tests import `dist/`. Every required final check must pass; no provider calls in automated tests. Internal review and opted-in external review, playback and operator approval gates remain applicable. Live approval is separate.

## Slices

### Slice A: Reconcile provider evidence and bounded procedure

**Goal**: Establish a current evidence-backed proposal or precise blocker without a provider call.

#### Tasks
- [ ] Review current technical and pricing sources and account-specific information available without secrets or account changes; record sources, dates, assumptions, discrepancies, unknowns and estimates, including unknown currency ceiling and remote/billing uncertainty. No paid call is authorized by research.
- [ ] Compare the [historical discovery snapshot observation](../2026-11-27-bright-data-discovery/slices.md) (name, place ID, coordinates, business details and phone categories) with `mapResultsResponse` in `src/bright-data-mapping.ts`: identify useful fields already retained, those inspectable only structurally through a specified safe path, and those unknown. Distinguish that single historical observation from current documentation; select useful fields and presence/type/count evidence without raw payload logging, detail requests or an implied export-schema change. If the current path cannot safely produce the selected evidence, document a blocker or the smallest in-scope tested correction.
- [ ] Reconcile applicable `Retry-After` instructions separately for submission, progress and retrieval, by response state and supported header form, against current provider evidence and the actual transport and handoff. Identify which instructions are observable and enforceable, which require a tested correction, and which remain unknown; do not assume a header applies or is absent. An applicable instruction that cannot be observed or enforced blocks the proposal.
- [ ] Specify concrete proposed one-cell/submission bounds, aggregate observation and retrieval counts, cadence, per-request and across-resume elapsed deadlines and stop rules. Hand off exact executable start/resume commands and the maximum submission, observation and retrieval requests each invocation can issue, including failures and late responses; admit an invocation only when its entire possible request envelope and timing fit the remaining aggregate limits. Include an auditable per-request trace and a fail-closed rule for interruption or uncertain counts/timing: do not resume unless the remaining allowance and cadence/deadline can be proven conservatively. If evidence or enforceability is missing, document the blocker rather than selecting arbitrary values.
- [ ] Assess the current implementation and existing fixture tests against the procedure, priority filter and guard changes; identify precise seams and smallest safe workaround or tested correction. In particular, trace the interactive confirmation wait through the executor's dispatch cutoff: `terminalPrompt` waits for input without a timeout, while handoff bounds are supplied by the caller, so neither alone proves the aggregate deadline survives that wait. Specify how the original across-resume cutoff remains enforceable after confirmation; do not rely on an earlier admission check or an unproven operator reaction. Run relevant focused checks and full project check, record results and commit only verified slice changes.

#### Watch out
Public pricing is not account pricing or a hard spend limit; no output may contain credentials, raw payloads or customer data. Evidence gathering is not authorization for live execution. `--active-ms` cannot be lowered on resume and excludes prompt and inter-resume waits; the request timeout is currently hardcoded to 75 seconds. Do not treat these as configurable wall-clock controls. Non-retained fields cannot be reconstructed from the checkpoint or export: selected safe structural evidence must be captured before mapping discards them. Inspect the transport and mappings for retry headers discarded outside 202 submission acknowledgments.
#### Verification
`mise exec -- npm run build`; relevant focused tests identified from actual seams; `mise exec -- npm run check`; `git diff --check`.
#### Carry-forward
Evidence-backed field mapping, operation/state retry matrix and exact commands, request envelopes, trace and admission/interrupt procedure, or explicit blockers; identified guard and rehearsal seams.

### Slice B: Remove discovery rights attestation

**Goal**: Make the selected operator-owned rights boundary effective without weakening the other gates.

#### Tasks
- [ ] Trace preview and start/resume execution validation and current documentation; establish meaningful behavioral RED for removing the rights requirement before editing. Update only this discovery path and current guidance, explicitly marking prior rights-evidence guidance superseded while preserving historical context. Check the specific conflicting statements in [the prior discovery brief](../2026-11-27-bright-data-discovery/brief.md), [the polling-safety brief](../2026-11-28-provider-polling-safety/brief.md), and [the integration milestone](../../milestones/03-provider-integrations.md), including its live-readiness reassessment; record a scoped supersession check for each, not just runtime and README. Preserve historical findings and unrelated geocoder, publication and other rights boundaries.
- [ ] With synthetic credentials and fake transport, test start and resume without rights attestation; test missing remaining technical/pricing evidence and missing, declined or unavailable fresh confirmation prevent credential lookup, checkpoint mutation and network. Include affirmative positive controls and preserve existing fixture contracts.
- [ ] Run focused and full checks, record RED/GREEN and actual results, then commit verified slice changes.

#### Watch out
Do not conflate an operator-owned rights relationship with permission to drop technical/pricing validation or fresh confirmation; no other API contract change is authorized. Preserve pricing's existing attestation fields even where it shares a type with the removed rights record, and update rights-related CLI error strings.
#### Verification
`mise exec -- npm run build`; `mise exec -- node --test test/provider-preview.test.mjs test/provider-resume-preview.test.mjs test/provider-cli-preview.test.mjs test/provider-cli-production.test.mjs test/synthetic-bright-data-operator.test.mjs test/synthetic-confirmed-operator.test.mjs`; `mise exec -- npm run check`; `git diff --check`.
#### Carry-forward
Discovery rights gate removed, other authorization boundaries regression-tested and current guidance reconciled.

### Slice C: Rehearse and close evidenced safety gaps

**Goal**: Exercise the proposed operating procedure across fixture-backed starts, stops and resumes; implement only evidenced P1 corrections if manual controls are inadequate.

#### Tasks
- [ ] Rehearse Slice A’s exact commands and admission procedure with synthetic fixtures and fake transport: one cell and submission, pending/ready/retrieval, across-resume aggregate accounting, cadence, deadlines, 429/error stops, unknown acknowledgment, known-ID recovery and late responses. Capture an exact request trace, including attempts and conservative interruption uncertainty, and verify each invocation’s maximum envelope and the aggregate counts and timing against the proposed limits before admission. Demonstrate fail-closed behavior when interruption makes counts or timing unprovable; no duplicate send or observation/retrieval after a stop or exhausted budget. Rehearse the selected safe structural evidence path without raw payload logging or detail requests; characterize before/after behavior and record concrete commands.
- [ ] With fake transport and controlled timing, delay fresh affirmative confirmation until at or after the aggregate elapsed cutoff for both start and resume. Demonstrate zero submission, progress and retrieval calls after late confirmation, including the handoff from prompt to dispatch, under the actual proposed manual control or the smallest tested guard. Also include a timely-confirmation positive control. If the control cannot prove this fail-closed behavior, record a blocker.
- [ ] Using fake transport, exercise the Slice A retry matrix for submission, progress and retrieval and relevant response states, including supported, unsupported and absent instructions as applicable. Prove the required wait or stop is observable and enforced; where applicable instructions are discarded, cannot be enforced or remain unresolved, record a blocker unless the smallest approved in-scope correction is tested.
- [ ] If rehearsal exposes a P1 gap, first assess a proven fail-closed manual workaround; otherwise establish meaningful RED and implement the minimum tested guard within approved scope. Reopen with the operator if necessary policy, cost or scope grows materially. Do not infer a safe cadence or invent provider guarantees. If neither workaround nor guard can establish safety, record the blocker.
- [ ] After all corrections, finalize the exact executable start/resume commands and admission, timing and interruption procedure; rerun an end-to-end fixture rehearsal of that final procedure and capture its matching request trace and confirmation-cutoff evidence. Earlier traces or commands superseded by a correction do not establish readiness; if the final procedure cannot be rehearsed, record a blocker.
- [ ] Run focused and full checks, document results and commit verified changes only. Preserve ID and report remote and billing uncertainty; tests do not establish live restart safety.

#### Watch out
Manual tracking must survive interrupted invocations and account for failed requests; per-invocation limits alone are insufficient. Never treat an unknown send as permission to retry.
#### Verification
`mise exec -- npm run build`; focused durable, HTTP and CLI tests covering the rehearsed seams; `mise exec -- npm run check`; `git diff --check`.
#### Carry-forward
Fixture evidence for the bounded procedure or a specific blocker, with no live claims.

### Slice D: Live readiness decision and reporting

**Goal**: Present a precise approval request only if the evidence and controls support it, or document the blocker.

#### Tasks
- [ ] Reconcile current evidence and rehearsal results, including the final exact start/resume commands and matching end-to-end request trace after all corrections, interruption admission proof, confirmation-through-dispatch elapsed cutoff proof and operation/state retry handling; present exact work and aggregate stop limits, estimate and assumptions, potential unbounded charges, remote-job exposure, fields and safe evidence plan. Reject superseded commands, procedures or traces as evidence for live approval. A missing or failed final rehearsal, unproven aggregate enforcement (including late confirmation) or applicable retry handling is a blocker; if any required condition fails, document why no safe run is possible.
- [ ] Bind the separate explicit approvals for the live call and paid spend to the final rehearsed start/resume commands and admission, timing, interruption and stop procedure. In the approval request, identify the permitted fixture-to-live substitutions explicitly: the fake-transport preload and PTY harness used for fixture rehearsal versus the real transport, operator-supplied live configuration and credentials supplied securely, and applicable evidence and local artifact paths (the CLI uses `--provider bright-data` in both cases), without recording secrets or raw payloads. Identify their exact nonsecret values or scope and show that these substitutions do not alter the rehearsed request envelopes, aggregate limits or controls. Any other material change to commands or procedure requires stopping, re-rehearsing the changed final procedure and obtaining renewed separate approval for both the live call and spend before dispatch.
- [ ] Before any provider request, verify that both approvals cover the commands and procedure to be dispatched, including only the identified substitutions. If approved, run only within the agreed bounds and record safe structural observations, stop reason, actual cost if known and remaining billing/remote uncertainty; never log raw payloads. Stop at the first unexpected condition and do not automatically resend an unknown submission.
- [ ] Record that a single cell does not prove traversal, restart safety or exhaustive coverage; run full required offline verification and commit verified documentation only. No approval means blocker, not live success.

#### Watch out
Brief approval and fixture success are not live or spending approval; no provider activity is implicit in this slice.
#### Verification
`mise exec -- npm run build`; `mise exec -- npm run check`; `git diff --check`; separately approved live smoke only if all conditions are satisfied.
#### Carry-forward
A bounded observation with explicit limitations, or a documented blocker, never a claim of comprehensive live validation.
