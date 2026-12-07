# Discovery Metadata and AI-Usability Workstream Slices

Agent-facing. The operator does not need to read this file.

## Objective
Make Bright Data discovery outputs immediately useful to CLI-capable AI apps and operators in Milestone 5 (`v0.2.0`) Workstream 1 by retaining 7 optional top-level discovery metadata fields end-to-end (mapping, SQLite durable state, `v2` export) with zero extra paid calls, fixing GitHub issues `#15` and `#16`, adding concise deterministic `nextStep` diagnostics on provider CLI output, and updating documentation truthfully.

## Scope
**In scope**
- Extract 7 optional top-level Bright Data `gd_m8ebnr0q2qlklc02fz` discovery fields (`address`, `url`, `category`, `rating`, `reviews_count` -> `reviewsCount`, `phone_number` -> `phoneNumber`, `open_website` -> `website`) in `mapResultsResponse`.
- Persist all 7 optional fields in SQLite traversal checkpoints from both inline HTTP `200` and async HTTP `202`->retrieve paths with full `v0.1.0` checkpoint backward compatibility and fail-closed validation on corrupt persisted values.
- Project all 7 fields as flat nullable properties on `v2` `Occurrence` records while leaving default `v1` export, synthetic fixture schema, and `v2` `fieldStatus` untouched.
- Fix `#16`: skip `Retry-After` sleep and `activeTime` debit in `--wait` mode when `maxObservations` is already exhausted, returning `observation-pending` while preserving persisted retry state.
- Fix `#15`: validate provider `start` invocation inputs via `previewProviderInvocation` before `validateProviderBinding` so blank `--keyword`/`--country` or invalid `--zoom`/`--limit-per-input` emit `Invalid effective invocation`.
- Add concise, deterministic, secret-free `nextStep` guidance to provider CLI `start`/`resume` JSON stdout and refine the provider execution failure catch message while keeping `OperatorStatus` v1 and fail-closed crash recovery unchanged.
- Update `README.md`, `docs/happy-path.md`, and `docs/research/legacy-reactive-crawl.md` truthfully.

**Out of scope**
- Workstream 2 (`--inside-only`, `--dedupe`, CSV/JSONL export).
- Workstream 3 (`SKILL.md`, `v0.2.0` release and tagging).
- Automated remote-job reconciliation or new crash-recovery state machines.
- Paid place-detail enrichment (`pendingDetails` execution).
- Nested `business_details` parsing.
- Live/paid Bright Data calls, git commits/pushes/tags, npm publish, and `.memory/` edits.

## Key files
- `src/bright-data-mapping.ts`: extracts and validates the 7 optional top-level Bright Data discovery fields onto `Candidate`.
- `test/bright-data-mapping.test.mjs`: unit tests for optional metadata extraction, zero-value retention, best-effort omission, and unknown-field dropping.
- `src/traversal.ts`: extends `CandidateObservation` and `DiscoveryResult` (`status: 'success' | 'partial'`) with the 7 optional metadata properties.
- `src/durable-state.ts`: extends `validateTraversal` to validate the 7 optional fields when present while preserving `v0.1.0` checkpoint compatibility and keeping `validateProviderBinding`/`parseBinding` unchanged.
- `src/durable-bright-data-submission.ts`: shares one internal mapping helper across inline HTTP `200` (`submitDurableBrightData`) and async HTTP `202`->retrieve (`observeDurableBrightData`), and skips `--wait` `Retry-After` sleep when `maxObservations` is exhausted (`#16`).
- `src/operator-v2-projection-internal.ts`: projects the 7 optional fields as flat nullable properties on `v2` `Occurrence` while keeping `fieldStatus: { name, coordinate }` unchanged.
- `src/cli.ts`: runs `previewProviderInvocation` before `validateProviderBinding` on `start` (`#15`), adds deterministic `nextStep` to provider CLI stdout, and refines the provider catch error message.
- `test/durable-bright-data-inline.test.mjs`, `test/durable-bright-data-observation.test.mjs`, `test/durable-state.test.mjs`, `test/operator-v2-projection.test.mjs`, `test/operator-inspection.test.mjs`: persistence, backward compatibility, corruption, and `v2`/`v1` projection coverage.
- `test/durable-bright-data-wait.test.mjs`, `test/durable-bright-data-retry-after.test.mjs`, `test/durable-bright-data-runner.test.mjs`: `--wait` observation-budget exhaustion and retry-after coverage.
- `test/provider-cli-preview.test.mjs`, `test/provider-cli-wait.test.mjs`, `test/provider-cli-production.test.mjs`, `test/provider-cli-preflight.test.mjs`: `#15` validation error, `nextStep` output, and catch-message coverage.
- `README.md`, `docs/happy-path.md`, `docs/research/legacy-reactive-crawl.md`: truthful operator documentation and aggregate structural evidence note.

## Architecture invariant
- **SDLC priority discipline:** Follow `docs/sdlc-priorities.md` (solo developer, smallest safe solution, low lifecycle maintenance). No new state machines, no remote-job reconciliation, no parallel test harnesses, and no speculative P2/P3 hardening.
- **Zero extra paid calls:** All 7 metadata fields come strictly from the existing Bright Data discovery response (`gd_m8ebnr0q2qlklc02fz`).
- **Backward compatibility:** Existing `v0.1.0` SQLite checkpoints without the 7 metadata fields MUST load and export cleanly; default `v1` export (`exportResults({ checkpoint })`), offline synthetic fixture schema (`parseSyntheticFixture` / `validateDiscoveryResult` in `src/operator.ts`), and `OperatorStatus` (`version: 1`) MUST remain unchanged.
- **Fail-closed safety:** Corrupt persisted metadata in SQLite MUST fail closed with `Corrupt traversal checkpoint`; `recovery_pending` / `gap` crash-recovery semantics MUST remain fail-closed; `nextStep` MUST never leak credentials, filesystem paths, or raw provider payloads.
- **Single source of mapping truth:** Inline HTTP `200` and async HTTP `202`->retrieve paths in `src/durable-bright-data-submission.ts` MUST share one internal candidate-mapping helper so the two paths cannot drift.

## Assumptions and design decisions

### 1. Retain 7 optional top-level Bright Data discovery fields (no `business_details` parsing)
- **Settled decision:** In `src/bright-data-mapping.ts` (`mapResultsResponse`), extract 7 optional top-level fields from Bright Data `gd_m8ebnr0q2qlklc02fz` records onto camelCase optional properties on `Candidate`:
  - `address` -> `address`: non-empty string after trimming whitespace (stored trimmed).
  - `url` -> `url`: non-empty string after trimming whitespace (Google Maps listing URL).
  - `category` -> `category`: non-empty string after trimming whitespace.
  - `rating` -> `rating`: finite number in the inclusive range `0` to `5` (floats such as `4.5` and `0` are valid).
  - `reviews_count` -> `reviewsCount`: non-negative safe integer (`0` is valid).
  - `phone_number` -> `phoneNumber`: non-empty string after trimming whitespace.
  - `open_website` -> `website`: non-empty string after trimming whitespace.
  Extraction is best-effort: absent, `null`, empty/whitespace strings, wrong types, or out-of-range numbers on these 7 optional fields are silently omitted on `Candidate` and NEVER drop the candidate or set `incomplete = true`. Existing strictness for `name`, `place_id`, error items, and paired `lat`/`lon` remains unchanged. Unmapped extra fields (such as `business_details`, `description`, or arbitrary keys) remain dropped.
- **Why / evidence:** Read-only aggregate structural inspection across 14,474 valid place records in 162 archived Bright Data snapshots (`gm_*.json` in the legacy reference repo; counts only, zero raw values or PII) verified 100% 1-to-1 correspondence: `phone_number` (13,514) equals `business_details` `call` (13,470) + `phone` (44) with 0 nested-only and 0 top-level-only; `open_website` (13,450) equals `business_details` `public` (13,409) + `authority` (41) with 0 nested-only and 0 top-level-only; `rating` spans `0` to `5` (3,998 non-integers); `reviews_count` spans `0` to `10927` (0 non-integers); `url` and `category` appear on 14,474/14,474 records; `address` appears on 13,726/14,474 (`748` undefined).
- **Rejected alternative:** Parsing nested `business_details` entries (`call`/`phone`, `public`/`authority`) — couples parsing to fragile Maps UI icon names for 0% observed gain.
- **Relied-on assumption:** Bright Data continues normalizing contact rows into top-level `phone_number` and `open_website`.
- **What would reopen it:** A future operator-authorized live observation showing Bright Data populating `business_details` while omitting top-level `phone_number` or `open_website`.

### 2. SQLite persistence, backward compatibility, and `v2` export contract (`v1` unchanged)
- **Settled decision:** Extend `CandidateObservation` and `DiscoveryResult` (`status: 'success' | 'partial'`) in `src/traversal.ts` with optional `address`, `url`, `category`, `rating`, `reviewsCount`, `phoneNumber`, and `website`. Propagate all 7 optional fields identically on both inline HTTP `200` (`submitDurableBrightData`) and async HTTP `202`->retrieve (`observeDurableBrightData`) via one shared internal helper in `src/durable-bright-data-submission.ts`. Extend `validateTraversal` in `src/durable-state.ts` to validate each of the 7 fields only when defined (using the exact type/range rules from Decision 1), failing closed with `Corrupt traversal checkpoint` on malformed persisted values while preserving 100% compatibility with existing `v0.1.0` checkpoints. Keep `parseSyntheticFixture` / `validateDiscoveryResult` in `src/operator.ts` and default `v1` export (`exportResults({ checkpoint })`) strictly unchanged. Extend `v2` `Occurrence` in `src/operator-v2-projection-internal.ts` with 7 flat nullable properties (`address`, `url`, `category`, `rating`, `reviewsCount`, `phoneNumber`, `website`, defaulting to `null` when absent), keeping `fieldStatus` as `{ name, coordinate }` unchanged.
- **Why / evidence:** Preserves all existing `v0.1.0` checkpoints and `v1` consumers, prevents inline/async divergence, and gives Workstream 2 (`--inside-only`, `--dedupe`, CSV/JSONL) flat nullable columns without redundant status flags.
- **Rejected alternatives:** Mutating `v1` export (breaks `v1` contracts/tests), nesting metadata under a sub-object (awkward for Workstream 2 CSV flattening), or expanding `fieldStatus` with 7 redundant flags (unnecessary JSON and test bloat).
- **Relied-on assumption:** `null` vs non-`null` on flat `v2` properties cleanly conveys presence for operators and AI apps without per-field status enums.
- **What would reopen it:** A concrete Workstream 2 or downstream consumer requirement that distinguishes provider-omitted vs invalid optional metadata separately from `null`.

### 3. Fix `#15` — clear invocation validation error on provider `start`
- **Settled decision:** On provider `start` in `src/cli.ts`, pass raw parsed invocation inputs (`keyword`, `country`, `zoom`, `limitPerInput`) to `previewProviderInvocation` BEFORE calling `validateProviderBinding`, and construct/validate `ProviderBinding` only after `preview.kind === 'preview'`. Blank `--keyword`, blank/invalid `--country`, invalid `--zoom`, or invalid `--limit-per-input` on `start` then emit `Invalid effective invocation` (exit 1, zero credential read, zero network call, zero checkpoint write). Keep `validateProviderBinding` and `parseBinding` in `src/durable-state.ts` unchanged so corrupt persisted checkpoints and `resume` continue to fail closed as `Corrupt state: invalid operator binding`.
- **Why / evidence:** Previously, `validateProviderBinding` ran first on `start` and misreported user CLI typos as checkpoint corruption (`Corrupt state: invalid operator binding`), confusing operators and AI agents.
- **Rejected alternative:** Relaxing `validateProviderBinding` or renaming its error globally (would weaken or blur corrupt-checkpoint diagnostics on `resume`).
- **Relied-on assumption:** `previewProviderInvocation` already validates all effective invocation inputs deterministically before side effects.
- **What would reopen it:** Adding a binding-only CLI flag on `start` that `previewProviderInvocation` does not validate.

### 4. Fix `#16` — skip `--wait` `Retry-After` sleep when `maxObservations` is exhausted
- **Settled decision:** In `runSyntheticBrightData` (`src/durable-bright-data-submission.ts`), inside the single-outstanding-submission branch, check whether `--wait` is active and `observations` has already reached or exceeded `bounds.maxObservations` BEFORE checking `retryReady`. When exhausted, return reason `observation-pending` immediately with zero sleep, zero `activeTime` debit, and zero `observe` call, leaving persisted `knownId` and `retryAfterNotBeforeEpochMs` intact for a later `resume`. Keep non-`--wait` single-step `retry-after-pending` behavior and fail-closed `invalid-retry-after` handling unchanged.
- **Why / evidence:** Previously, a newly submitted cell returning HTTP `202` + `Retry-After` after earlier cells exhausted `maxObservations` still slept through `Retry-After` and debited `activeTime` even though no observation could be performed afterward.
- **Rejected alternative:** Clearing `retryAfterNotBeforeEpochMs` or skipping submission early (would alter submission-budget semantics or lose retry pacing on `resume`).
- **Relied-on assumption:** `invalid-retry-after` is already enforced at loop top and immediately after submit before reaching the `retryReady` check.
- **What would reopen it:** A change to how `bounds.maxObservations` or `invalid-retry-after` is accounted across multi-submission runners.

### 5. Fail-closed crash recovery + concise agent-readable `nextStep` diagnostics
- **Settled decision:** Keep `OperatorStatus` (`version: 1`) untouched and do NOT add automated remote-job reconciliation or new crash-recovery state machines. Add a concise deterministic `nextStep` string field to provider CLI `start`/`resume` JSON stdout (`{ version: 1, command, status, reason, nextStep }`) computed by a small pure helper mapping `outcome.reason` (`exhausted`, `submission-limit`, `active-or-observation-limit`, `retry-after-pending`, `observation-pending`, `gap`, `unavailable`, `invalid-retry-after`, `unsupported-recovery`, `unsupported-submission-state`, plus default fallback). Never embed credentials, filesystem paths, or raw provider payloads in `nextStep`. Refine the provider CLI catch message in `src/cli.ts` to preserve the `Provider execution failed` prefix while directing operators/agents to local `status` and `export --format v2` without auto-resending (`Provider execution failed; inspect checkpoint locally with status or export --format v2. No automatic resend is safe.`).
- **Why / evidence:** Preserves all strict `deepEqual` contracts in `test/operator-inspection.test.mjs` and `test/operator-response.test.mjs`, avoids P2/P3 state-machine bloat, and gives CLI-capable AI apps actionable next-step guidance.
- **Rejected alternative:** Extending `OperatorStatus` v1 or building remote-job reconciliation (breaks strict inspection tests and triggers the complexity circuit breaker).
- **Relied-on assumption:** CLI-capable AI apps parse provider CLI stdout JSON and stderr messages directly.
- **What would reopen it:** A future breaking `OperatorStatus` v2 design that requires structured recovery advice in `status` output itself.

### 6. Truthful operator and research documentation
- **Settled decision:** Update `README.md` and `docs/happy-path.md` concisely to document the 7 optional discovery fields in `v2` export (`null` when absent, zero extra detail calls, unverified discovery metadata — not a provider completeness guarantee or data-rights grant) and provider CLI `nextStep` diagnostics. Add a concise 1–2 sentence aggregate-counts-only note to `docs/research/legacy-reactive-crawl.md` (extending line 32) recording the verified 1-to-1 top-level vs `business_details` structural counts with zero raw values or PII.
- **Why / evidence:** Keeps repo docs strictly aligned with verified behavior without overclaiming live-provider completeness, data rights, or unimplemented Workstream 2/3 features.
- **Rejected alternative:** Leaving docs stale until Workstream 3 or recording raw sample records from archived snapshots (violates truthfulness and no-customer-data boundaries).
- **Relied-on assumption:** Workstream 3 will build `SKILL.md` on top of these accurate README and happy-path contracts.
- **What would reopen it:** Any change to the exported field list or CLI output shape during implementation.

### Implementation discretion
Intentionally left to `workstream-driven-development`:
- Exact internal helper names (e.g., for optional field extraction, candidate mapping, and `nextStep` reason lookup)
- Exact wording of `nextStep` strings per reason (subject to being concise, deterministic, accurate, and free of secrets, filesystem paths, and raw provider payloads)
- Local type annotations and import mechanics where no public or inter-slice contract is affected
- Synthetic fixture values and test helper structure

### Unresolved design blockers
None.

## Final verification
Run all applicable commands before final handoff and record exact commands/results. Every required final verification command must pass.
- [ ] Tests + Type check + Build (all-in-one): `mise exec -- npm run check` (runs `tsc --noEmit`, compiles `dist/` and chmods `dist/cli.js` to `0o755`, and runs `node --test test/*.test.mjs`)
- [ ] Linter: None configured in `package.json`
- [ ] Formatter: None configured in `package.json`

---

## Slices

### Slice A: Bright Data discovery metadata mapping

**Goal**: Extract and validate the 7 optional top-level Bright Data discovery fields (`address`, `url`, `category`, `rating`, `reviews_count` -> `reviewsCount`, `phone_number` -> `phoneNumber`, `open_website` -> `website`) in `mapResultsResponse` with zero extra paid calls, omitting absent/null/blank/wrong-type/out-of-range optional fields without dropping candidates or marking cells incomplete.

#### Tasks

**`src/bright-data-mapping.ts` and `test/bright-data-mapping.test.mjs`**
- [ ] Establish behavioral RED in `test/bright-data-mapping.test.mjs` before editing `src/bright-data-mapping.ts`: add tests asserting extraction of all 7 optional fields (including `rating: 0`, float `rating` like `4.5`, and `reviews_count: 0`), trimming of non-empty string fields, best-effort omission of absent/null/blank/wrong-type/out-of-range optional fields without dropping the candidate or setting `incomplete = true`, and dropping of unmapped extra fields (replacing the old `phone_number: 'ignored'` test case with an unmapped key such as `business_details` or `extra_field`).
- [ ] Run focused check (`mise exec -- npm run build && mise exec -- node --test test/bright-data-mapping.test.mjs`) and record RED command/output.
- [ ] Implement the 7 optional fields on `Candidate` and best-effort extraction in `mapResultsResponse` in `src/bright-data-mapping.ts` with minimum scope, then rerun the focused check and record GREEN output.
- [ ] Before reporting slice DONE, run `mise exec -- npm run check` and report actual results.
- [ ] Commit the slice changes only after implementation and required slice verification are complete (subject to operator approval policy).

#### Watch out
- Replace the existing `phone_number: 'ignored'` assertion in `test/bright-data-mapping.test.mjs` with an unmapped extra field (e.g., `business_details` or `extra_field`) so unknown-field dropping remains tested alongside explicit extraction of `phone_number` and `open_website`.
- Preserve `rating` equal to `0` and `reviews_count` equal to `0` as valid retained numbers (do not treat falsy `0` as absent).
- Reject `NaN`, `Infinity`, negative `rating`, `rating > 5`, negative `reviews_count`, and non-integer `reviews_count` by omitting only the invalid optional field.
- Never mark `incomplete = true` for invalid optional metadata; keep strict rejection for `name`, `place_id`, error items, and paired `lat`/`lon`.

#### Verification
- Focused: `mise exec -- npm run build && mise exec -- node --test test/bright-data-mapping.test.mjs`
- Full suite: `mise exec -- npm run check`

#### Carry-forward
- `Candidate` in `src/bright-data-mapping.ts` exposes optional `address`, `url`, `category`, `rating`, `reviewsCount`, `phoneNumber`, and `website` for Slice B.

### Slice B: Durable metadata persistence and `v2` export projection

**Goal**: Persist all 7 optional discovery metadata fields from both inline HTTP `200` and async HTTP `202`->retrieve paths into SQLite checkpoints with full backward compatibility for existing `v0.1.0` checkpoints, and project them as flat nullable fields in `export --format v2` while keeping `v1` export and `v2` `fieldStatus` unchanged.

#### Tasks

**`src/traversal.ts`, `src/durable-state.ts`, `src/durable-bright-data-submission.ts`, `src/operator-v2-projection-internal.ts`, and tests (`test/durable-bright-data-inline.test.mjs`, `test/durable-bright-data-observation.test.mjs`, `test/durable-state.test.mjs`, `test/operator-v2-projection.test.mjs`)**
- [ ] Establish behavioral RED before editing implementation: add tests covering persistence of all 7 optional fields on inline HTTP `200` (`test/durable-bright-data-inline.test.mjs`) and async HTTP `202`->retrieve (`test/durable-bright-data-observation.test.mjs`), `v0.1.0` legacy checkpoint compatibility and fail-closed `Corrupt traversal checkpoint` rejection on malformed persisted optional fields (`test/durable-state.test.mjs`), and `v2` projection of populated and absent (`null`) optional fields with unchanged `fieldStatus` (`test/operator-v2-projection.test.mjs`).
- [ ] Run focused checks and record RED commands/results.
- [ ] Implement the changes with minimum scope:
  - Add optional `address`, `url`, `category`, `rating`, `reviewsCount`, `phoneNumber`, and `website` to `CandidateObservation` and `DiscoveryResult` (`status: 'success' | 'partial'`) in `src/traversal.ts`.
  - Introduce one shared internal helper in `src/durable-bright-data-submission.ts` used by both `submitDurableBrightData` (inline HTTP `200`) and `observeDurableBrightData` (async HTTP `202`->retrieve) to propagate all 7 optional fields identically.
  - Extend `validateTraversal` in `src/durable-state.ts` to validate each of the 7 fields only when defined (matching Decision 1 type/range rules) and fail closed with `Corrupt traversal checkpoint` on malformed values.
  - Extend `v2` `Occurrence` in `src/operator-v2-projection-internal.ts` with the 7 flat nullable properties (defaulting to `null` when absent), keeping `fieldStatus: { name, coordinate }` unchanged.
  - Update the `occurrence(...)` helper in `test/operator-v2-projection.test.mjs` for the 7 nullable fields.
- [ ] Rerun focused checks, then run `mise exec -- npm run check` before reporting slice DONE.
- [ ] Commit the slice changes only after implementation and required slice verification are complete (subject to operator approval policy).

#### Watch out
- Inline HTTP `200` and async HTTP `202`->retrieve MUST share one internal mapping helper in `src/durable-bright-data-submission.ts` so they cannot diverge.
- In `validateTraversal` (`src/durable-state.ts`), validate optional fields only when defined (preserving `v0.1.0` checkpoints where keys are absent), while rejecting `null`, empty/whitespace strings, `rating < 0` or `> 5` or non-finite, negative or non-safe-integer `reviewsCount`, and wrong types.
- Keep `v1` export (`src/operator.ts`), `parseSyntheticFixture` / `validateDiscoveryResult`, and `v2` `fieldStatus: { name, coordinate }` strictly unchanged.

#### Verification
- Focused: `mise exec -- npm run build && mise exec -- node --test test/durable-bright-data-inline.test.mjs test/durable-bright-data-observation.test.mjs test/durable-state.test.mjs test/operator-v2-projection.test.mjs test/operator-inspection.test.mjs`
- Full suite: `mise exec -- npm run check`

#### Carry-forward
- Both inline and async provider paths persist all 7 optional fields; `v2` export emits 7 flat nullable metadata properties ready for Workstream 2; `src/durable-bright-data-submission.ts` is clean for Slice C.

### Slice C: Skip `--wait` `Retry-After` sleep when `maxObservations` is exhausted (`#16`)

**Goal**: Prevent `runSyntheticBrightData` in `--wait` mode from sleeping through `Retry-After` (and debiting `activeTime`) when the invocation-wide `maxObservations` budget is already exhausted.

#### Tasks

**`src/durable-bright-data-submission.ts` and `test/durable-bright-data-wait.test.mjs`**
- [ ] Establish behavioral RED in `test/durable-bright-data-wait.test.mjs` before editing `src/durable-bright-data-submission.ts`: add a test where earlier cell(s) exhaust `maxObservations`, a subsequent cell submits and returns HTTP `202` with `Retry-After`, and `--wait` must return reason `observation-pending` with zero sleep, zero `activeTime` debit, zero `observe` call, and persisted `knownId` plus `retryAfterNotBeforeEpochMs` intact for a later `resume`.
- [ ] Run focused checks and record RED command/output.
- [ ] Implement the guard in `runSyntheticBrightData` (`src/durable-bright-data-submission.ts`) inside the single-outstanding-submission branch: when `--wait` is active and `observations` has reached or exceeded `bounds.maxObservations`, return `observation-pending` before checking `retryReady`.
- [ ] Rerun focused checks, then run `mise exec -- npm run check` before reporting slice DONE.
- [ ] Commit the slice changes only after implementation and required slice verification are complete (subject to operator approval policy).

#### Watch out
- Place the `maxObservations` exhaustion check inside the single-outstanding-submission branch strictly before the `retryReady` check.
- Do not alter non-`--wait` single-step `retry-after-pending` behavior.
- Do not alter fail-closed `invalid-retry-after` handling (already enforced at loop top and immediately after submit).
- Verify persisted `knownId` and `retryAfterNotBeforeEpochMs` remain intact in SQLite so a subsequent `resume` honors retry pacing.

#### Verification
- Focused: `mise exec -- npm run build && mise exec -- node --test test/durable-bright-data-wait.test.mjs test/durable-bright-data-retry-after.test.mjs test/durable-bright-data-runner.test.mjs`
- Full suite: `mise exec -- npm run check`

#### Carry-forward
- `--wait` runner exits cleanly with `observation-pending` without wasted sleep or `activeTime` debit when `maxObservations` is exhausted.

### Slice D: Clear `start` invocation validation (`#15`), fail-closed `nextStep` diagnostics, and docs

**Goal**: Emit `Invalid effective invocation` for blank `--keyword`/`--country` (and invalid `--zoom`/`--limit-per-input`) on provider `start`, add concise deterministic `nextStep` diagnostics to provider CLI output without altering `OperatorStatus` v1 or fail-closed crash recovery, and update user/research docs truthfully.

#### Tasks

**`src/cli.ts`, CLI tests (`test/provider-cli-preview.test.mjs`, `test/provider-cli-wait.test.mjs`, `test/provider-cli-production.test.mjs`), and docs (`README.md`, `docs/happy-path.md`, `docs/research/legacy-reactive-crawl.md`)**
- [ ] Establish behavioral RED before editing `src/cli.ts`:
  - Update `test/provider-cli-preview.test.mjs` so blank `--keyword` and blank `--country` on provider `start` assert `Invalid effective invocation` (and never `invalid operator binding`), with exit 1, zero credential read, zero network call, and zero checkpoint write.
  - Add/update tests in `test/provider-cli-wait.test.mjs` and `test/provider-cli-production.test.mjs` asserting deterministic, secret-free `nextStep` strings on provider CLI `start`/`resume` JSON stdout across stop reasons and asserting the refined `Provider execution failed` catch message directing agents to local `status` and `export --format v2`.
- [ ] Run focused checks and record RED commands/results.
- [ ] Implement the changes in `src/cli.ts` with minimum scope:
  - On provider `start`, call `previewProviderInvocation` with raw parsed inputs (`keyword`, `country`, `zoom`, `limitPerInput`) BEFORE `validateProviderBinding`, constructing/validating `ProviderBinding` only when `preview.kind === 'preview'`.
  - Add a small pure helper mapping `outcome.reason` (`exhausted`, `submission-limit`, `active-or-observation-limit`, `retry-after-pending`, `observation-pending`, `gap`, `unavailable`, `invalid-retry-after`, `unsupported-recovery`, `unsupported-submission-state`, plus default fallback) to a concise deterministic `nextStep` string, and include `nextStep` in provider CLI `start`/`resume` JSON stdout.
  - Refine the provider CLI catch message to preserve the `Provider execution failed` prefix while guiding local inspection: `Provider execution failed; inspect checkpoint locally with status or export --format v2. No automatic resend is safe.`
- [ ] Update documentation truthfully:
  - `README.md` and `docs/happy-path.md`: document the 7 optional discovery fields in `v2` export (`null` when absent, zero extra detail calls, unverified discovery metadata — not a provider completeness guarantee or data-rights grant) and provider CLI `nextStep` diagnostics.
  - `docs/research/legacy-reactive-crawl.md`: add a concise 1–2 sentence aggregate-counts-only note (extending line 32) recording the verified 1-to-1 top-level vs `business_details` structural counts (zero raw values or PII).
- [ ] Rerun focused checks, then run `mise exec -- npm run check` before reporting slice DONE.
- [ ] Commit the slice changes only after implementation and required slice verification are complete (subject to operator approval policy).

#### Watch out
- Keep `validateProviderBinding` and `parseBinding` in `src/durable-state.ts` unchanged so stored checkpoints and `resume` continue failing closed as `Corrupt state: invalid operator binding`.
- Do NOT modify `OperatorStatus` (`version: 1`) or add automated remote-job reconciliation or new crash-recovery state machines.
- Keep the `Provider execution failed` prefix in `src/cli.ts` so existing assertions pass while adding local `status` / `export --format v2` guidance.
- Ensure `nextStep` never contains credentials, filesystem paths, or raw provider errors.
- Keep documentation updates strictly truthful: no claims of live-provider completeness, data rights, or Workstream 2/3 features, and aggregate counts only in `docs/research/legacy-reactive-crawl.md`.

#### Verification
- Focused: `mise exec -- npm run build && mise exec -- node --test test/provider-cli-preview.test.mjs test/provider-cli-wait.test.mjs test/provider-cli-production.test.mjs test/provider-cli-preflight.test.mjs`
- Full suite: `mise exec -- npm run check`

#### Carry-forward
- Milestone 5 Workstream 1 is complete and ready for Workstream 2 (`--inside-only`, `--dedupe`, CSV/JSONL) on top of the extended `v2` occurrence projection.
