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
- `src/cli.ts`, `src/operator.ts`, `src/synthetic-bright-data-operator.ts`: preview, confirmation and execution guard seams; trace related evidence validation before changing.
- `src/bright-data-http-candidate.ts`, `src/bright-data-handoff.ts`, `src/durable-bright-data-submission.ts`, `src/traversal.ts`: provider lifecycle, bounded waits, durable IDs and recovery.
- `test/provider-preview.test.mjs`, `test/provider-resume-preview.test.mjs`, `test/provider-cli-preview.test.mjs`, `test/provider-cli-production.test.mjs`, `test/synthetic-bright-data-operator.test.mjs`: guard and fake-provider coverage; expand based on actual seams.
- `README.md`, `docs/happy-path.md`, `docs/milestones/03-provider-integrations.md`, `docs/research/bright-data-mcp.md`, earlier discovery and polling safety workstreams: current guidance and evidence; preserve history while clearly identifying supersession.
- `docs/research/legacy-reactive-crawl.md`: historical context, not proof of current behavior.

## Architecture invariant
One operator-supplied coordinate and explicit geography, keyword and country feed bounded discovery using the operator's own credentials. Technical/pricing checks, fresh affirmative confirmation of each effective invocation, durable known-ID handling and independent explicit live-call and spend approvals remain mandatory. Rights attestation is not a gate on this path; this specifically supersedes the rights evidence requirements in prior discovery and milestone guidance, not other contracts or operator responsibilities. No automatic resend of unknown submissions, no secret or raw payload logging, and no claim local timeout cancels remote work. Fixtures and fake transport cannot establish live behavior.

## Assumptions and design decisions
- Current provider technical documentation and account-specific pricing must be reconciled against actual request, snapshot, progress, retrieval, response and stop semantics. Capture sources, dates, assumptions, relevant field availability and discrepancies; account entitlement, billing units, minimums, failures, taxes, ongoing jobs and cancellation cannot be inferred from public prices. Historical rich snapshot observations are not a present schema guarantee. Choose a small useful set of discovery fields and a structural evidence record (such as field presence/types and counts), without raw payload or sensitive values. If a useful safe inspection cannot be specified or contracts differ materially, stop for operator decision rather than inventing behavior.
- Explicit operator decision removes rights attestation from preview/execution, tests and current guidance for this path; prior historical requirements are superseded, not silently erased. Operator owns the rights relationship. Reject retaining a checkbox or replacing it with an equivalent rights-evidence gate. Do not remove technical/pricing evidence or confirmation; verify rejected/missing remaining evidence and declined confirmation still prevent credential access, mutation and network.
- Default one cell and one submission. Before a live proposal specify concrete total progress observations and retrieval attempts across every invocation and resume, provider-supported cadence including retry instructions, per-request timeout and total elapsed deadline across resumes, plus explicit geography, result cap and other existing limits. Account for all attempts, including failures and interrupted invocations; inability to prove the remaining aggregate budget or timing means stop. Stop at first 429, provider error, unsupported instruction or ambiguous acknowledgment; preserve any known snapshot ID, never automatically resend an unknown submission, and report possible continuing remote work and billing uncertainty. An estimated $1.50/1000 is neither approval nor a currency cap. Obtain account-specific estimate and state if cost cannot be bounded.
- A documented manual operational workaround is acceptable only if fixture rehearsal demonstrates it actually enforces aggregate counts, cadence and elapsed limits across process resumes, including interruption and uncertainty, with a clear fail-closed procedure; otherwise add the minimum tested guard necessary. Do not assume current per-invocation limits are aggregate. If no provider-supported cadence or reliable enforcement can be established, document a blocker. Do not invent an interval or silently widen scope; material new policy or changes to an approved contract return to the operator.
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
- [ ] Select useful discovery fields and safe structural observations without raw payloads; distinguish current documentation from historical snapshots. Specify concrete proposed one-cell/submission bounds, aggregate observation and retrieval counts, cadence, per-request and across-resume elapsed deadlines, stop rules and a practical auditable procedure; if evidence or enforceability is missing, document the blocker rather than selecting arbitrary values.
- [ ] Assess the current implementation and existing fixture tests against the procedure, priority filter and guard changes; identify precise seams and smallest safe workaround or tested correction. Run relevant focused checks and full project check, record results and commit only verified slice changes.

#### Watch out
Public pricing is not account pricing or a hard spend limit; no output may contain credentials, raw payloads or customer data. Evidence gathering is not authorization for live execution.
#### Verification
`mise exec -- npm run build`; relevant focused tests identified from actual seams; `mise exec -- npm run check`; `git diff --check`.
#### Carry-forward
Evidence-backed field and budget proposal or explicit blockers; identified guard and rehearsal seams.

### Slice B: Remove discovery rights attestation

**Goal**: Make the selected operator-owned rights boundary effective without weakening the other gates.

#### Tasks
- [ ] Trace preview and start/resume execution validation and current documentation; establish meaningful behavioral RED for removing the rights requirement before editing. Update only this discovery path and current guidance, explicitly marking prior rights-evidence guidance superseded while preserving historical context.
- [ ] With synthetic credentials and fake transport, test start and resume without rights attestation; test missing remaining technical/pricing evidence and missing, declined or unavailable fresh confirmation prevent credential lookup, checkpoint mutation and network. Include affirmative positive controls and preserve existing fixture contracts.
- [ ] Run focused and full checks, record RED/GREEN and actual results, then commit verified slice changes.

#### Watch out
Do not conflate an operator-owned rights relationship with permission to drop technical/pricing validation or fresh confirmation; no other API contract change is authorized.
#### Verification
`mise exec -- npm run build`; `mise exec -- node --test test/provider-preview.test.mjs test/provider-resume-preview.test.mjs test/provider-cli-preview.test.mjs test/provider-cli-production.test.mjs test/synthetic-bright-data-operator.test.mjs`; `mise exec -- npm run check`; `git diff --check`.
#### Carry-forward
Discovery rights gate removed, other authorization boundaries regression-tested and current guidance reconciled.

### Slice C: Rehearse and close evidenced safety gaps

**Goal**: Exercise the proposed operating procedure across fixture-backed starts, stops and resumes; implement only evidenced P1 corrections if manual controls are inadequate.

#### Tasks
- [ ] Rehearse one cell and submission, pending/ready/retrieval, across-resume aggregate accounting, cadence, deadlines, 429/error stops, unknown acknowledgment, known-ID recovery and late responses using synthetic fixtures and fake transport. Verify no duplicate send, no observation/retrieval after a stop or exhausted aggregate budget, and safe structural evidence without payload logging. Characterize before/after behavior and record concrete commands.
- [ ] If rehearsal exposes a P1 gap, first assess a proven fail-closed manual workaround; otherwise establish meaningful RED and implement the minimum tested guard within approved scope. Reopen with the operator if necessary policy, cost or scope grows materially. Do not infer a safe cadence or invent provider guarantees. If neither workaround nor guard can establish safety, record the blocker.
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
- [ ] Reconcile current evidence and rehearsal results; present exact work and aggregate stop limits, estimate and assumptions, potential unbounded charges, remote-job exposure, fields and safe evidence plan. If any required condition fails, document why no safe run is possible.
- [ ] Obtain separate explicit approval for the live call and paid spend before any provider request. If approved, run only within the agreed bounds and record safe structural observations, stop reason, actual cost if known and remaining billing/remote uncertainty; never log raw payloads. Stop at the first unexpected condition and do not automatically resend an unknown submission.
- [ ] Record that a single cell does not prove traversal, restart safety or exhaustive coverage; run full required offline verification and commit verified documentation only. No approval means blocker, not live success.

#### Watch out
Brief approval and fixture success are not live or spending approval; no provider activity is implicit in this slice.
#### Verification
`mise exec -- npm run build`; `mise exec -- npm run check`; `git diff --check`; separately approved live smoke only if all conditions are satisfied.
#### Carry-forward
A bounded observation with explicit limitations, or a documented blocker, never a claim of comprehensive live validation.
