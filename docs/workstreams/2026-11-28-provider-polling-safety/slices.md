# Provider Polling Safety Workstream Slices

Agent-facing. The operator does not need to read this file.

## Objective
Correct two synthetic-tested safety gaps on the guarded direct discovery path without asserting live provider behavior or authorizing live execution.

## Scope
**In scope**
- Issue #4: classify acknowledged-submission `Retry-After` presence safely, persist an actionable blocked reason with the known ID, and project it to the operator.
- Issue #5: pause visibly after one successful non-ready progress observation and support fresh guarded recovery of the same ID.
- Synthetic fake HTTP through the real adapter, durable SQLite reopen, and guarded CLI outcomes, including positive and failure controls.

**Out of scope**
- Generic 429 retry policy, HTTP-date parsing, invented provider intervals, timed persistent scheduling, global observation budgets, cross-resume pacing, provider contract verification or live calls.
- Detail execution, unrelated issues, publishing, account changes, and changing issue state.

## Key files
- `src/bright-data-http-candidate.ts`, `src/bright-data-mapping.ts`, `src/bright-data-handoff.ts`: HTTP response classification and submission mapping.
- `src/durable-bright-data-submission.ts`, `src/traversal.ts`, `src/durable-state.ts`: attempt state, recovery, retry clocks, runner and observation behavior; inspect serialization/validation and compatibility before adding durable state.
- `src/synthetic-bright-data-operator.ts`, `src/operator.ts`, `src/cli.ts`: guarded invocation and operator-visible status/reason projection.
- `test/bright-data-http-candidate.test.mjs`, `test/durable-bright-data-retry-after.test.mjs`, `test/durable-bright-data-observation.test.mjs`, `test/durable-bright-data-observation-failures.test.mjs`, `test/durable-bright-data-runner.test.mjs`, `test/synthetic-bright-data-operator.test.mjs`, `test/provider-cli-preview.test.mjs`: relevant regression seams; add focused tests as needed.

## Architecture invariant
The supported scenario is one operator-confirmed coordinate seed, explicit bounds and a guarded direct discovery invocation. Preserve exact invocation evidence attestation, fresh affirmative CLI confirmation, durable known-ID recovery, ownership and local stop semantics. Never automatically resend a dispatched uncertain attempt, admit another cell while an acknowledged attempt is outstanding, disclose credentials/raw header values, or claim that stopping cancels remote work. Automated tests use only synthetic fixtures and fake fetch, never provider access.

## Assumptions and design decisions
- #4 and #5 are P2 issues with a workaround or limited first-release impact, but the operator explicitly placed both in scope; milestone live readiness separately requires their resolution or an approved evidence-backed workaround. Acceptance and required review/check gates are not changed by the grade. Evidence: the adapter discards non-decimal present values, and the observer immediately continues on `starting`/`running`. Reapply the priority filter at design review, preflight and fix dispatch: assess supported scenario, harm and smallest safe change; stop for operator adjudication if cost or scope materially grows or an approved contract must change.
- For acknowledged submission only, distinguish absent, supported short decimal numeric (including zero), and unsupported present values at the adapter/mapping boundary. Represent unsupported presence with a safe classification, never the raw value, in persistence, errors, CLI or logs. An HTTP date is valid HTTP syntax but unsupported here: do not parse it. Retain the known ID and a specific durable, inspectable invalid/unsupported retry reason; prevent observe, retrieve and resend even after reopen and fresh guarded resume. Existing generic uncertainty alone is not sufficiently visible. Preserve absent/zero/valid numeric behavior and fail-closed persisted deadline and backwards/invalid wall clock checks. Reopen design if this cannot be expressed compatibly with existing durable state.
- On a successful `starting` or `running` observation, stop this invocation immediately as a visible nonterminal pending outcome, retain its known ID and release active ownership cleanly. It is not a provider failure, exhausted traversal, or an instruction to retrieve or admit work. A later freshly guarded resume may observe the same ID, with ready proceeding to bounded retrieval. When a supported prior observation cutoff left a stopped attempt and its isolated uncertainty gap, a successful non-ready observation must transition that stale cutoff gap so it no longer masks pending or prevents a subsequent guarded resume of the same ID. Limit this transition to that attempt and its corresponding cutoff gap; do not clear unrelated or unsupported-header gaps or alter other failure handling. Preserve other cutoff, failure, ownership recovery and budget behavior. Do not turn initial retry delay into a recurring interval.
- A persisted timed scheduler was rejected: there is no evidence-backed minimum interval or agreed restart, clock and budget semantics. Workaround-only was rejected for this approved scope: merely documenting back-to-back automatic polling leaves the observed issue unchanged. The proposed pause avoids automatic tight loops but does not impose spacing across separately confirmed resumes; do not recommend rapid manual resumes. Reopen design if cross-resume enforcement or timed polling is required.
- Per-observer `maxObservations` and other numeric local limits are not a demo-wide observation ceiling, remote cancellation, or currency cost cap. Live demonstration remains blocked absent verified cadence and a total observation ceiling across invocations, verified applicable provider contract/rights/pricing and separate explicit approvals. Present cost uncertainty and residual remote-job exposure before any later approval request. Planning and tests authorize no credentials, provider/paid calls, publication or external account changes.
- Oracle assessment approved drafting direction, not this final plan or implementation. Mandatory internal document review is pending; external review is opted in and follows internal approval. Only operator approval of `brief.md` authorizes transition to implementation, subject to all gates.

### Implementation discretion
Internal helper decomposition, exact safe reason wording, local types, fixture data and compatible durable representation are implementer choices provided the observable and restart contracts above hold. Do not decide a new polling policy by implementation convenience.

### Unresolved design blockers
None for the scoped synthetic implementation; live demonstration blockers and review/approval gates above remain.

## Final verification
Run `mise install`, `mise exec -- npm ci`, and `mise exec -- npm run check`; record exact results. The project check runs typecheck, tests and build; there are no separate configured lint or formatter scripts. Run `git diff --check`. Every applicable required final check must pass; failures block completion.

## Slices

### Slice A: Preserve unsupported submission retry instructions

**Goal**: Fail closed on unsupported present submission retry headers while preserving acknowledged IDs and existing supported behavior.

#### Tasks
- [ ] Establish meaningful RED before implementation using synthetic fake `fetch` through `createBrightDataHttpCandidate` and real durable flow: acknowledged 202 with unsupported present header produces a specific safe visible reason and retained ID; close/reopen SQLite and run guarded resume, asserting zero observation/retrieval and no second POST. Include an HTTP-date-shaped and another unsupported value; assert raw values do not appear in persisted state or operator output.
- [ ] Implement the safe classification across transport, mapping, handoff, durable state and status/CLI projection as necessary. Ensure blocked attempts cannot become resumable via the ordinary stopped-observation recovery path. Explicitly cover `classifyOperatorEligibility` and `projectOperatorStatus`: the blocked known ID must never project `observe-known-id` or a `ready` headline, and the safe specific reason must remain visible from standalone `status` after reopen, not just a runner return. Preserve the v1 `OperatorStatus` contract and existing persisted checkpoint compatibility; fail closed on unsupported state.
- [ ] Add positive controls through the actual adapter for absent, numeric zero and valid positive values, including reopen and not-before enforcement. Preserve existing numeric response shapes, including the adapter's non-202 `{ status: 401, body: null, retryAfter: '10' }` control and direct mock-transport numeric mapping. Retain the direct mock-transport overflow (`'9007199254740991'` → `retry-after-pending`), invalid/backwards clock and invalid deadline fail-closed controls across reopen; do not conflate them with unsupported-header classification. Keep existing submission cutoff, uncertain acknowledgment and failure behavior distinct.
- [ ] Exercise guarded CLI synthetic outcomes, including invocation attestation and fresh confirmation; use fake HTTP and synthetic credentials only, not a real network. Verify status/response exposes a safe specific reason and no raw header.
- [ ] Extend the real `runCli` provider guard exercised by `test/provider-cli-preview.test.mjs` and its `test/helpers/provider-cli-pty.py` seam, reusing the existing `test/helpers/credential-read-preload.mjs` synthetic credential-access sentinel as exercised by `test/provider-cli-production.test.mjs`. For start and resume, assert zero credential lookups when attestation is rejected and when confirmation is declined or unavailable; also assert no network and no checkpoint creation or logical/ownership change. Include an affirmative-confirmation positive control proving the sentinel detects credential access. Do not replace the guard with a test double or use secrets.
- [ ] Run focused tests and the full required project suite; record commands and actual outcomes, distinguishing verified unchanged baseline failures. Commit only slice changes after required slice verification.

#### Watch out
`submitOnce` already reports `invalid-retry-after` but the durable runner reduces it to uncertainty. Current eligibility treats a known uncertain ID as observable, and standalone status can misleadingly report ready. A valid HTTP date remains unsupported; do not silently convert it to absent or zero. A known ID is not permission to observe a blocked attempt. Preserve numeric transport shapes and the separate overflow/clock fail-closed behavior.

#### Verification
- `mise exec -- npm run build` followed by `mise exec -- node --test test/bright-data-http-candidate.test.mjs test/durable-bright-data-retry-after.test.mjs test/durable-bright-data-submission-cases.test.mjs test/operator-response.test.mjs test/provider-cli-preview.test.mjs` plus any new focused tests.
- `mise exec -- npm run check`; report actual results and any verified baseline failures, never call a failing suite green.

#### Carry-forward
A safe durable unsupported-header reason remains blocked across restart; supported acknowledged IDs retain normal timing and recovery. Slice B must not weaken these rules.

### Slice B: Pause after non-ready progress

**Goal**: Stop automatic back-to-back progress polling while keeping acknowledged work resumable without duplicate submission.

#### Tasks
- [ ] Establish meaningful RED before implementation for both `starting` and `running`: one successful observation with `maxObservations` greater than one yields visible nonterminal pending, known ID, released active interval, zero retrieval and no new admission or provider failure. Replace the existing two-call exhaustion expectation only after demonstrating its regression seam.
- [ ] Implement a distinct non-ready pending outcome through `runSyntheticBrightData`, `runSyntheticOperator` and operator/CLI projection; do not discard the runner outcome or label it `retry-after-pending`, initial retry delay, failure or exhaustion. Preserve the v1 status contract and current failures and request, observation deadline, active-time, ownership and budget stops. If observation deadline or active time expires during the non-ready observation, the existing cutoff stop takes precedence over pending.
- [ ] Use real adapter with fake HTTP, close/reopen SQLite and a fresh guarded CLI resume: confirm the same ID is observed, no duplicate POST occurs, and ready permits bounded retrieval and normal application. Verify attestation and fresh confirmation are not bypassed. Include ready-first positive control, failure/cutoff controls, and no early retrieval or admission. Assert distinct runner and operator/CLI outcomes for non-ready versus initial `retry-after-pending`; separately simulate observation-deadline and active-time expiry during a non-ready response and assert cutoff precedence, retained ID and no early retrieval/admission. Automated tests must never call the provider.
- [ ] Before implementing, add a meaningful RED regression for a supported prior observation cutoff with known ID and isolated stopped gap → freshly guarded resume returning non-ready → SQLite close/reopen → freshly guarded resume returning ready. Assert the intermediate visible nonterminal pending outcome, correct transition of only the stale cutoff gap, retained eligibility and same ID after reopen, no duplicate POST or early retrieval/admission, then bounded ready retrieval. Add a negative control that Slice A's unsupported-header attempt remains blocked through the same recovery route. Preserve distinct unrelated gaps and failure/cutoff handling.
- [ ] Rerun the real CLI credential-access sentinel coverage from Slice A for rejected attestation and declined or unavailable confirmation on start and resume; no credential lookup, network or checkpoint mutation may occur before approval.
- [ ] Run focused tests and the full required project suite; record commands and actual outcomes, distinguishing verified unchanged baseline failures. Commit only slice changes after required slice verification.

#### Watch out
No automatic spacing exists across resumes, and per-call observation bounds do not limit all invocations. Retain slice A's permanent block for unsupported submission headers. The runner currently labels a still-observing attempt `retry-after-pending`, and the synthetic operator discards its reason; ensure both surfaces distinguish progress pending. Cutoffs that expire during observation take precedence. Do not treat ordinary non-ready progress as uncertainty or exhaustion, or reuse the submission delay as a polling interval.

#### Verification
- `mise exec -- npm run build` followed by `mise exec -- node --test test/durable-bright-data-observation.test.mjs test/durable-bright-data-observation-failures.test.mjs test/durable-bright-data-runner.test.mjs test/synthetic-bright-data-operator.test.mjs test/operator-response.test.mjs test/provider-cli-preview.test.mjs` plus any new focused tests.
- `mise exec -- npm run check`; report actual results and any verified baseline failures, never call a failing suite green.

#### Carry-forward
Synthetic acceptance only; report the no-cross-resume-cadence and no-global-cost-cap limitations and all live-readiness blockers. Final required verification and reviews remain mandatory.
