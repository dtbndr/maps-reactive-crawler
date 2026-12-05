# Agent CLI Ergonomics Workstream Slices

Agent-facing. The operator does not need to read this file.

## Objective
Make the operator CLI agent-first for pre-release polish (Milestone 4, workstream 1): remove the `--evidence` file, add `--preview` and `--confirm` to provider `start`/`resume`, add machine-readable `location` output with `--select N`, add an optional bounded `--wait`, update docs and file P2 issues for deferred UX items. Direct terminal use stays safe and fail-closed.

## Scope
**In scope**
- Provider `start`/`resume` flags: `--preview`, `--confirm`, `--wait`; removal of `--evidence`.
- Indicative cost estimate computed in `src/provider-preview.ts`.
- `location`: non-TTY JSON listing, `--json`, `--select N`.
- Bounded wait/poll inside the provider runner.
- README, `docs/happy-path.md`, `docs/roadmap.md` updates; P2 GitHub issues.

**Out of scope**
- `--location` on `start`; `--poll-interval-ms` CLI flag.
- Any live or paid call in automated tests; any change to offline `--fixture` start/resume/status/export/cancel semantics.
- New MCP server, multi-cell live validation, detail requests, cost caps, account-verified pricing.

## Key files
- `src/provider-preview.ts`: invocation validation, indicative estimate, resume preview (read-only).
- `src/cli.ts`: provider flag parsing, preview/confirm/prompt flow, `location` command, `--wait` plumbing.
- `src/location-input.ts`: shared candidate lookup and validation.
- `src/durable-bright-data-submission.ts`: `runSyntheticBrightData` wait option.
- Tests to update or replace: `test/provider-preview.test.mjs`, `test/provider-resume-preview.test.mjs`, `test/provider-cli-preview.test.mjs`, `test/provider-cli-production.test.mjs`, `test/provider-cli-preflight.test.mjs`, `test/provider-cli-notice.test.mjs`, `test/location-connected-acceptance.test.mjs`, `test/synthetic-confirmed-operator.test.mjs`, `test/support/synthetic-confirmed-operator.mjs`, `test/location-input.test.mjs`, `test/location-cli-live.test.mjs`, `test/durable-bright-data-retry-after.test.mjs` (or a new `test/durable-bright-data-wait.test.mjs`), `test/helpers/provider-fetch-preload.mjs`, `test/helpers/provider-cli-pty.py`.
- `README.md`, `docs/happy-path.md`, `docs/roadmap.md`: user-facing docs.

## Architecture invariant
- `--preview`, any validation failure, and a declined or unavailable confirmation never read `BRIGHT_DATA_API_KEY`, never call the network, and never create or modify a checkpoint (including owner state).
- Confirmation stays fail-closed: with neither `--preview` nor `--confirm`, the existing `terminalPrompt` (TTY, fresh `yes`) is the only way to proceed; non-TTY exits 1 with guidance naming `--preview` and `--confirm`.
- `--confirm` is an explicit caller/agent assertion of operator approval, not CLI-enforced preview-to-confirm binding; the caller is responsible for passing the exact invocation the operator approved. On `resume`, the existing read-only fingerprint remains a concurrent-modification guard during checkpoint open, not consent.
- `location` never silently selects a candidate and never treats piped stdin as confirmation; attribution is emitted for fresh and cached results.
- `--wait` never sleeps or retries past a gap, 429, `invalid-retry-after`, failed/canceled, or the remaining active-time or observation budget, and never holds `activeInterval` true while sleeping.
- Credentials never appear in any output, preview or checkpoint.
- Apply `docs/sdlc-priorities.md` and `.memory/priority-grounding.md`: smallest safe solution, low LCM; stop and escalate (circuit breaker) if a slice grows new state machines or abstractions.

## Assumptions and design decisions

**1. Evidence removal and indicative estimate.** Settled: `--evidence` is removed and rejected with an explicit message pointing to `--preview`/`--confirm`. The estimate is computed, not attested: reference rate 1.50 USD per 1,000 records (source: `docs/research/bounded-live-discovery-observation.md`), `remainingNewSubmissions` = max(0, submissions limit − submissions already used), `maxNewRecords` = remainingNewSubmissions × `limitPerInput`, `estimatedMaxAmount` = maxNewRecords × rate / 1000. Preview output also carries `currency`, the rate, `inFlightObservations` (already-submitted snapshots on resume, whose cost is not recounted), `assumptions`, a `disclaimer` (indicative rate, not an account quote or cap, may differ) and a `notice` (direct API use with MCP optional; operator owns account, billing and data rights; local abort does not cancel remote work; observations are not spaced automatically across resumes; no authorization implied). `authorization` stays `not-authorized`. `ProviderResumePreview` gains `submissionsUsed` and an in-flight count derived from the persisted traversal; existing fields are unchanged. The in-flight count includes only unresolved known-ID attempts (known ID present and status not `observed`); do not use the length of `knownIds`, which also includes completed attempts. `previewProviderInvocation` no longer accepts evidence; it takes the invocation plus the two counts (the optional `wait` reporting is added together with `--wait` in Slice C), still validates dataset (must equal the mapped Maps dataset), binding, geometry and limits, and non-empty trimmed account, keyword and country. `--confirm` is a bare boolean: an explicit caller/agent assertion that the operator approved the invocation, not a CLI-enforced binding to a prior preview. Rejected: a slimmed evidence file or a preview-to-confirm token/hash handshake (more LCM and caller friction; matching the operator's approved invocation stays the caller/agent's responsibility). Relied on: the provider rate is one observation, so the estimate is explicitly indicative. Reopen if the account rate or billing units are verified to differ.

**2. Provider flags.** `--preview`, `--confirm` and `--wait` are boolean flags; the provider token parser must advance by one for these and by two for value flags. Slice A adds only `--preview` and `--confirm`; `--wait` parsing, `wait` reporting in preview and execution are all added together in Slice C, so `--wait` stays rejected as unknown until then. Reject duplicates, unknown flags, stray positionals, `--fixture` together with `--provider`, and `--preview` together with `--confirm`. Once Slice C lands, `--preview` together with `--wait` is allowed and reports `wait: true`. Check for `--evidence` before the missing-value check so both `--evidence PATH` and a trailing `--evidence` yield the explicit removal error. `--account` and `--dataset` remain required. The three new flags are rejected on non-provider commands (the existing unknown-option rule covers `status`, `export`, `cancel` and fixture `start`/`resume`). Update the stale "execution is not implemented" wording in `src/cli.ts` (the missing-option error and the unreachable provider branch in `parseArgs`) and its tests. `--preview` writes the preview JSON (plus resume details and gap warning when resuming) to stdout, exit 0. `--confirm` skips the prompt, reads the credential only after validation succeeds, then runs the existing guarded start/resume path. Default path: unchanged prompt; failure message mentions `--preview` and `--confirm`.

**3. Machine-readable `location`.** Add a shared lookup in `src/location-input.ts` holding all existing validation (assigned ISO country, non-empty text, 403/429 classification, attribution and candidate validation, country match, non-empty candidates); `resolveLocation` reuses it. New `location` flags: `--select N` (positive integer, validated before any resolver call so an invalid value causes no lookup) and boolean `--json`. `--select N` prints `country`, `latitude`, `longitude`, `label`, `attribution` and exits 0 (fails exit 1 when N exceeds the candidate count). Without `--select`, if `--json` is passed or stdin/stdout is not a TTY, print `country`, `attribution` and candidates numbered from 1 (`index`, `label`, `country`, `latitude`, `longitude`), exit 0, no selection. Otherwise (interactive TTY, or unit tests that inject a resolver/select pair without `--json`/`--select`) behavior is unchanged and prints the existing `country`, `latitude`, `longitude` object. Existing test `production standalone synthetic fixture validates and denies nonterminal selection` in `test/location-input.test.mjs` encodes the old non-TTY failure and must be rewritten. Rejected: `--location` on `start` (couples geocoding to the paid preflight; deferred P2).

**4. Bounded `--wait`.** Default is unchanged. `runSyntheticBrightData` bounds gain an optional wait setting with a poll interval defaulting to 5,000 ms and an injectable sleep for tests; the CLI only passes the boolean (no interval flag). During sleep `activeInterval` stays false so Ctrl-C or a crash leaves a clean checkpoint; sleep time is measured with the injected monotonic clock and debited to `activeTime`. For `retry-after-pending`: wait only when the persisted not-before and last-wall timestamps are present and the wall clock is valid and not backwards; compute the delay from the persisted not-before minus the injected wall clock; if the delay is greater than or equal to the remaining budget (min of persisted remaining active time, `activeUntil` and `observationDeadline` relative to real `Date.now()`), the budget is not finite, or the delay exceeds the 32-bit timer limit of 2,147,483,647 ms, return `retry-after-pending` without sleeping. Existing retry-after tests use a fake 1970 wall clock alongside real deadlines, so the delay must come from the injected wall clock while budgets come from `Date.now()`. For `observation-pending` (a successful `starting`/`running` observation): sleep one poll interval and observe again until `maxObservations` observations have been made in this invocation or the poll interval is greater than or equal to the remaining budget. `maxObservations` is one invocation-wide budget across snapshot and cell boundaries: it must not reset when a ready result advances traversal to another cell. The poll interval, when supplied, must be finite, greater than 0 and at most 2,147,483,647 ms. Every other stop reason (gaps, `invalid-retry-after`, rate limit, failed/canceled, submission limit, exhausted, active-or-observation limit) returns immediately. Rejected: a `--poll-interval-ms` flag (deferred P2). The CLI `maxObservations` is currently 20; keep it.

**5. Docs and deferred issues.** Update README (replace the evidence paragraph and the TTY-only location wording), happy-path and roadmap. File P2 issues with labels consistent with existing issues (`priority: P2` plus `enhancement`): wire `--location` onto `start`; configurable poll interval for `--wait`. Do not claim live multi-cell validation, exhaustive coverage or account-verified pricing.

### Implementation discretion
Intentionally left to `workstream-driven-development`:
- Variable naming, log message wording, helper decomposition.
- Local type annotations and import mechanics (where no architecture boundary is affected).
- Fixture construction, test data, and whether wait tests live in the existing retry-after test file or a new file.
- Exact wording of notice, disclaimer and error text, provided the required elements above appear.

### Unresolved design blockers
None.

## Final verification
Run all applicable commands before final handoff and record exact commands and results. Every required command must pass.
- [ ] Tests: `mise exec -- npm test`
- [ ] Type check: `mise exec -- npm run typecheck`
- [ ] Full check: `mise exec -- npm run check`
- [ ] Linter / formatter: none configured in `package.json`

---

## Slices

### Slice A: Replace evidence with preview and confirm on provider start and resume

**Goal**: Provider `start`/`resume` work without `--evidence`, with `--preview` (read-only) and `--confirm` (non-TTY execution), keeping the TTY prompt as default.

#### Tasks

**`src/provider-preview.ts`, `src/cli.ts`**
- [ ] Establish meaningful RED before editing: new tests for preview output with computed estimate (start and resume), `--preview` zero credential read/network/checkpoint mutation, `--confirm` executing without a TTY, `--preview` with `--confirm` rejected, `--evidence` rejected with a clear message, boolean-flag parsing, and default non-TTY failure message naming `--preview`/`--confirm`.
- [ ] Rewrite the evidence-dependent tests listed in Key files (preview, resume preview, CLI preview/production/preflight/notice, connected acceptance, synthetic confirmed operator and its support helper) to the new contract; remove obsolete evidence-category matrices instead of porting them.
- [ ] Implement with minimum scope; update stale "not implemented" wording.
- [ ] Run focused checks, then the full `mise exec -- npm run check`; fix regressions.
- [ ] Commit after required verification passes.

#### Watch out
- Provider token parsing mixes boolean and value flags; a boolean flag must not consume the next token.
- Existing credential-read and fetch preload helpers prove zero reads/calls; reuse them.
- Resume must still use the read-only effective preview and fingerprint guard; do not weaken stale-state rejection.
- Preserve the PTY confirmation tests that still apply (declined, buffered input, stale state).
- Parse only `--preview` and `--confirm` in this slice; `--wait` stays rejected as unknown until Slice C.
- Check `--evidence` before the missing-value check so a trailing `--evidence` also yields the removal error; blank account, keyword or country and invalid counts must fail in the preview function before any prompt or credential access.
- Derive the in-flight count from unresolved known-ID attempts only, not from the length of `knownIds`.

#### Verification
- `mise exec -- npm run check`
- Focused: `mise exec -- node --test test/provider-preview.test.mjs test/provider-resume-preview.test.mjs test/provider-cli-preview.test.mjs test/provider-cli-production.test.mjs test/provider-cli-preflight.test.mjs test/provider-cli-notice.test.mjs test/location-connected-acceptance.test.mjs test/synthetic-confirmed-operator.test.mjs` (after build).

#### Carry-forward
- Updated preview function and resume preview shape; provider parser accepts the boolean flags `--preview` and `--confirm`.

### Slice B: Machine-readable location output and select

**Goal**: `location` is usable by an agent on non-TTY and with `--json`/`--select N`, without ever auto-selecting, and unchanged on an interactive TTY.

#### Tasks

**`src/location-input.ts`, `src/cli.ts`**
- [ ] Establish meaningful RED before editing: tests for non-TTY listing, `--json` listing, valid and invalid `--select`, out-of-range select, attribution on fresh and cached results, and no lookup when `--select` is malformed; rewrite the old non-TTY denial test.
- [ ] Implement the shared lookup and the new flags with minimum scope.
- [ ] Run focused checks, then full `mise exec -- npm run check`.
- [ ] Commit after required verification passes.

#### Watch out
- `--json` is boolean; parse it without consuming a value.
- Existing injected-resolver unit tests and PTY tests must keep passing when neither new flag is used.
- Piped stdin such as `1` then `yes` must never select a candidate.
- `--json` and `--select N` bypass an injected `location.select`; `--select N` is validated strictly as a positive safe integer before any resolver call, including an injected one.

#### Verification
- `mise exec -- npm run check`
- Focused: `mise exec -- node --test test/location-input.test.mjs test/location-cli-live.test.mjs test/location-connected-acceptance.test.mjs`.

#### Carry-forward
- Shared lookup export and the documented `location` output shapes.

### Slice C: Bounded wait on provider start and resume

**Goal**: With `--wait`, one invocation sleeps through a valid numeric `Retry-After` and polls non-ready snapshots within the budgets; default remains single-step.

#### Tasks

**`src/durable-bright-data-submission.ts`, `src/cli.ts`**
- [ ] Establish meaningful RED before editing with deterministic fake-clock/fake-sleep tests: sleep then observe after `Retry-After`; poll `running` to `ready`; stop without sleeping when the delay exceeds the budget; cap at `maxObservations`; sleep debited to active time with `activeInterval` false throughout; no sleep on invalid-retry-after, rate limit, gap, failed/canceled or invalid/backwards clock; default behavior unchanged. Add one deterministic runner test with two snapshots across cells (the first becomes ready, a later one needs observation) proving the combined observation count cannot exceed `maxObservations`, reusing the existing runner and injected transport. Add one fast CLI subprocess test using the existing fetch preload with `--confirm --wait` (at most about one second real time) and a `--preview` test showing `wait` true.
- [ ] Add `--wait` to the provider parser and `wait` to the preview output here, together with execution; plumb the boolean from the CLI; implement with minimum scope.
- [ ] Run focused checks, then full `mise exec -- npm run check`.
- [ ] Commit after required verification passes.

#### Watch out
- Existing retry-after tests use a fake wall clock with real deadlines; compute delay from the injected wall clock and budgets from `Date.now()`.
- Do not hold `activeInterval` true while sleeping.
- No slow real-time sleeps in tests beyond the single subprocess smoke test; the CLI poll interval is fixed at 5,000 ms, so the smoke test should use a one-second `Retry-After` then ready scenario added to `test/helpers/provider-fetch-preload.mjs`.
- Stop without sleeping when the delay or poll interval is greater than or equal to the remaining budget, the budget is not finite, or the delay exceeds 2,147,483,647 ms; validate a supplied poll interval; debit sleep time in a `finally` path with `activeInterval` untouched (false).
- `--wait` is rejected on non-provider commands.

#### Verification
- `mise exec -- npm run check`
- Focused: `mise exec -- node --test test/durable-bright-data-retry-after.test.mjs test/durable-bright-data-runner.test.mjs test/provider-cli-production.test.mjs` plus any new wait test file.

#### Carry-forward
- Wait option on the runner bounds and the CLI `--wait` flag; preview `wait` reflects it.

### Slice D: Documentation and deferred P2 issues

**Goal**: Docs describe the agent-first workflow honestly, and deferred UX items are tracked.

#### Tasks

**`README.md`, `docs/happy-path.md`, `docs/roadmap.md`**
- [ ] Replace the evidence paragraph and TTY-only location wording; document `--preview`, `--confirm`, `--wait`, `location --json`/`--select`, the indicative estimate disclaimer and the preserved approval boundaries; note the roadmap's Milestone 4 progress.
- [ ] File the two P2 GitHub issues via `gh issue create` with consistent labels.
- [ ] Run `mise exec -- npm run check`; commit.

#### Watch out
- Do not claim multi-cell live validation, exhaustive coverage or account-verified pricing; keep the live-call and spend approval statements.
- Do not add `.memory/` facts without explicit operator approval.
- `gh issue create` publishes externally to GitHub: obtain explicit operator authorization before running it; review publication and the P2 labels do not authorize it.

#### Verification
- `mise exec -- npm run check`; `gh issue list --state open --limit 20` shows the new issues.

#### Carry-forward
- None; workstream complete.
