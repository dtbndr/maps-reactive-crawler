# Export Ergonomics Workstream Slices

Agent-facing. The operator does not need to read this file.

## Objective
Deliver Milestone 5 (`v0.2.0`) Workstream 2 export ergonomics on top of existing SQLite checkpoints without altering core traversal, persistence, or crash recovery: drop legacy `v1` export so rich `json` is the single default (`--format json | jsonl | csv`), add uniform `projection` metadata with opt-in `--inside-only` filtering and raw-vs-filtered counts, add opt-in provider-`place_id` `--dedupe` explicitly labeled as unverified `provider_place_id` grouping with per-cell provenance, emit pure-record `jsonl` and `csv` on `stdout` paired with a JSON `export_summary` on `stderr`, and update operator documentation truthfully.

## Scope
**In scope**
- Remove legacy `v1` export code and legacy `v1` `OperatorOccurrence`/`OperatorExport` types from `src/operator.ts`, delete `test/types/operator-export-v1-default.test.ts` (and empty `test/types/` directory), and make `format: 'json'` the single default (`ExportFormat = 'json' | 'jsonl' | 'csv'`, rejecting `'v1'`, `'v2'`, and unknown formats with `Error('Unsupported export format')`).
- Retain `version: 2` on the JSON export envelope (`OperatorExport`, `OperatorDedupedExport`) and `ExportSummary`, while keeping `OperatorStatus` (`version: 1`, `coverage.returnedPlacesFiltered: false`) strictly untouched.
- Update `PROVIDER_NEXT_STEPS` and the provider catch message in `src/cli.ts` from `export --format v2` to `export`.
- Always include `projection: ExportProjection` on JSON exports (`OperatorExport` and `OperatorDedupedExport`), carrying `insideOnly`, `dedupe`, `counts`, and `caveats`.
- Implement `--inside-only` filtering (`classification === 'inside'`), dropping empty `verifiedPlaces` groups and reporting raw vs. filtered counts and `hasPartialOrUnresolvedGaps`.
- Implement `--dedupe` (`provider_place_id` grouping with `verifiedIdentity: false`), running after `--inside-only` filtering when both are enabled, with deterministic representative metadata merge and per-cell provenance (`observationCount`, `sourceCells`, `observationIds`, `verifiedCanonicalKeys`, `observations`).
- Add `src/export-formats.ts` implementing `jsonl` and `csv` (`FormattedExport` + `ExportSummary`) on top of the shared projection pipeline, wired through `exportResults` in `src/operator.ts` and re-exported from `src/index.ts`.
- Extend CLI `export` in `src/cli.ts` with `--format <json|jsonl|csv>`, `--inside-only`, and `--dedupe`, strict flag validation, raw `stdout` + JSON `export_summary` `stderr` for `jsonl`/`csv`, and unit + subprocess tests.
- Update `README.md` and `docs/happy-path.md` (including line 14 on returned-place filtering alongside the export section) concisely and truthfully.

**Out of scope**
- Core traversal (`src/traversal.ts`), SQLite schema/persistence (`src/durable-state.ts`), and crash-recovery behavior.
- Workstream 3 (`SKILL.md`, `v0.2.0` release and tagging).
- Thin local MCP server wrapper.
- Paid place-detail enrichment (`pendingDetails` execution).
- Backlog issues `#13`, `#14`, `#11`.
- Automated crash reconciliation.
- Live/paid Bright Data calls, git commits/pushes/tags, npm publish, and `.memory/` edits.

## Key files
- `src/operator-v2-projection-internal.ts`: shared projection pipeline (`projectV2Checkpoint`), defining `OperatorOccurrence`, `OperatorExport`, `OperatorDedupedExport`, `ProviderPlaceIdGroup`, `ExportProjection`, `ExportCounts`, `ExportCaveats`, `ExportDedupeInfo`, `--inside-only` filtering, and `provider_place_id` `--dedupe`.
- `src/export-formats.ts` (new): builds `FormattedExport` (`format: 'jsonl' | 'csv'`, `content`, `summary: ExportSummary`) on top of the shared projection pipeline.
- `src/operator.ts`: defines `ExportFormat = 'json' | 'jsonl' | 'csv'`, removes legacy `v1` export code/types, wires `exportResults` overloads and runtime validation for `'json'` (default), `'jsonl'`, `'csv'`, `insideOnly`, and `dedupe`, leaving `OperatorStatus` (`version: 1`) untouched.
- `src/index.ts`: public type and function re-exports (`ExportFormat`, `OperatorOccurrence`, `OperatorExport`, `OperatorDedupedExport`, `ProviderPlaceIdGroup`, `ExportProjection`, `ExportCounts`, `ExportCaveats`, `ExportDedupeInfo`, `FormattedExport`, `ExportSummary`).
- `src/cli.ts`: CLI `export` option parsing/validation (`--format <json|jsonl|csv>`, `--inside-only`, `--dedupe`), updated `CliLibrary['exportResults']`, `stdout`/`stderr` routing for `json` vs. `jsonl`/`csv`, and updated `PROVIDER_NEXT_STEPS` + provider catch message recommending `export`.
- `test/operator-v2-projection.test.mjs`, `test/operator-inspection.test.mjs`, `test/operator-acceptance.test.mjs`, `test/durable-bright-data-partial.test.mjs`, `test/synthetic-bright-data-operator.test.mjs`, `test/provider-cli-production.test.mjs`: updated existing tests for default `json` export (`version: 2`, `candidateId`, `name`, 7 nullable metadata fields, `fieldStatus`, `detailState`, `projection`), filtering, deduping, and updated `nextStep`/catch assertions; `test/types/operator-export-v1-default.test.ts` deleted.
- `test/export-formats.test.mjs` (new): comprehensive unit coverage for `jsonl` and `csv` serialization, `ExportSummary`, RFC 4180 quoting, zero/null fidelity, and fail-closed corruption handling.
- `test/operator-cli.test.mjs`: `runCli` coverage for `export` flags, validation errors, and `stdout`/`stderr` separation.
- `README.md`, `docs/happy-path.md`: truthful operator documentation for default `json` export, `--inside-only`, `--dedupe`, `--format jsonl`, and `--format csv`.

## Architecture invariant
- **SDLC priority discipline:** Follow `docs/sdlc-priorities.md` (solo developer, smallest safe solution, low LCM). No legacy `v1` shims, no conditional omission branches for `projection`, no new state machines, and no parallel test harnesses.
- **Core untouched:** Do NOT modify `src/traversal.ts`, `src/durable-state.ts`, or crash-recovery behavior.
- **Read-only and fail-closed:** Every export path (`json`, `jsonl`, `csv`) MUST read checkpoints strictly via `readOnlyCheckpointSnapshot`, never mutating or repairing SQLite files and failing closed on corrupt or unsupported checkpoints.
- **Single projection pipeline:** `src/export-formats.ts` MUST build `jsonl` and `csv` outputs on top of the shared projection pipeline in `src/operator-v2-projection-internal.ts` rather than duplicating checkpoint reading, filtering, or deduping logic.
- **Honest caveats and identity labeling:** `OperatorStatus` (`version: 1`, `coverage.returnedPlacesFiltered: false`) MUST remain untouched; `projection.caveats.exhaustive` is always `false`; `--inside-only` filtering MUST run before `--dedupe`; `provider_place_id` dedupe MUST always declare `verifiedIdentity: false`.

## Assumptions and design decisions

### 1. Drop `v1` export; make `json` the single default (`--format json | jsonl | csv`)
- **Settled decision:** Remove the legacy `v1` export code path and legacy `v1` `OperatorOccurrence`/`OperatorExport` types from `src/operator.ts`, and delete the stale unmaintained `test/types/operator-export-v1-default.test.ts` file (and empty `test/types/` directory if applicable). Define `ExportFormat = 'json' | 'jsonl' | 'csv'`; omitting `--format` / `format` defaults to `'json'`. Passing `'v1'`, `'v2'`, or any other unsupported value fails closed with `Error('Unsupported export format')`. `--inside-only` and `--dedupe` work uniformly across ALL formats (`json` [default or explicit], `jsonl`, and `csv`) with no format-gating error needed. Retain `version: 2` on the JSON export envelope (`OperatorExport`, `OperatorDedupedExport`) and `ExportSummary` (distinguishing the rich projection schema from `OperatorStatus` `version: 1` without unnecessary assertion churn). Export clean, non-`v2`-prefixed public types from `src/index.ts`: `ExportFormat`, `OperatorOccurrence` (with `coordinate: Coordinate | null`, `candidateId`, `name`, 7 nullable metadata fields, `classification`, `fieldStatus`, `detailState`, `sourceCell`, `workId`, `attemptId`, `observationId`, `occurrence`), `OperatorExport`, `OperatorDedupedExport`, `ProviderPlaceIdGroup`, `ExportProjection`, `ExportCounts`, `ExportCaveats`, `ExportDedupeInfo`, `FormattedExport`, `ExportSummary`. Update `PROVIDER_NEXT_STEPS` and the provider catch error message in `src/cli.ts` to recommend `export` instead of `export --format v2` (updating the two matching regex assertions in `test/provider-cli-production.test.mjs`). Keep `OperatorStatus` (`version: 1`, `coverage.returnedPlacesFiltered: false`) strictly untouched.
- **Why / evidence:** Preserving legacy `v1` as the default forces operators and AI apps to pass `--format v2` because bare `export` drops `name` and all 7 discovery metadata fields. This tool is not publicly distributed yet, so dropping `v1` now removes permanent dual-schema LCM cost and makes bare `export` immediately useful.
- **Rejected alternative:** Preserving legacy `v1` as the default alongside `--format v2` (adds permanent LCM and confuses operators/AI agents with a bare default that hides `name` and metadata).
- **Relied-on assumption:** No external downstream consumer depends on the unreleased `v1` export shape.
- **What would reopen it:** Discovery of a committed external consumer requiring the `v1` export envelope.

### 2. Uniform `projection` + `--inside-only` filtering and raw vs. filtered counts
- **Settled decision:** Every JSON export (`OperatorExport` and `OperatorDedupedExport`) always includes `projection: ExportProjection` (no conditional omission branch). `--inside-only` filters persisted observations strictly to `classification === 'inside'` (excluding both `'outside'` and `'unverified'` observations without valid coordinates) and drops any `verifiedPlaces` group left empty after filtering.
  - `ExportCounts`: `{ rawObservations, insideObservations, outsideObservations, unverifiedObservations, exportedObservations, uniqueProviderPlaceIds? }`.
    - `uniqueProviderPlaceIds` is present ONLY when `dedupe` is true.
    - Invariant: `rawObservations === insideObservations + outsideObservations + unverifiedObservations`.
    - `exportedObservations` equals `insideObservations` when `insideOnly` is true, else `rawObservations`.
  - `ExportCaveats`: `{ exhaustive: false, returnedPlacesFiltered: boolean, hasPartialOrUnresolvedGaps: boolean }`.
    - `returnedPlacesFiltered` equals `insideOnly`.
    - `hasPartialOrUnresolvedGaps` is `true` iff any `status.discoveryGaps` entry has `status !== 'resolved' && status !== 'skipped'` (covering `'unresolved'` and legacy `null` gaps, including isolated `'partial'` cap-hit gaps) OR any `status.detailGaps` entry has `status === 'unresolved'`.
  - `ExportProjection`: `{ insideOnly: boolean, dedupe: ExportDedupeInfo | null, counts: ExportCounts, caveats: ExportCaveats }`.
  - When both `insideOnly` and `dedupe` are enabled, filtering runs BEFORE deduping so every emitted group and provenance entry strictly satisfies `classification === 'inside'`.
- **Why / evidence:** Operators and AI apps need to drop out-of-bounds places returned by Google Maps' viewport bias while still seeing how many raw, inside, outside, and unverified observations existed and whether discovery gaps affect completeness. Uniform `projection` avoids conditional omission branches on an unreleased schema.
- **Rejected alternatives:** Conditional omission of `projection` on JSON exports (unnecessary branching); deduping before filtering (leaks `outside`/`unverified` provenance into `--inside-only` groups or skews raw-vs-filtered counts).
- **Relied-on assumption:** Persisted `CandidateObservation.classification` (`'inside' | 'outside' | 'unverified'`) is already computed deterministically against checkpoint geometry at observation time.
- **What would reopen it:** A future requirement to re-classify observations against a different post-hoc geometry than the checkpoint's stored area.

### 3. Provider-`place_id` deduplication (`--dedupe`)
- **Settled decision:** Expose boolean CLI flag `--dedupe` and boolean library option `dedupe?: boolean`. Group all post-filter observations (both verified-key and unverified) by `occurrence.candidateId` (which stores Bright Data's `place_id`), sorted in code-unit lexical order (`a < b ? -1 : a > b ? 1 : 0`). Explicitly label the grouping everywhere as `provider_place_id` and NOT independently verified identity:
  - `ExportDedupeInfo`: `{ mode: 'provider_place_id', verifiedIdentity: false, note: 'Grouped by provider-reported place_id (candidateId); not independently verified canonical identity.' }`.
  - `projection.dedupe` is `null` when not deduped, or `ExportDedupeInfo` when deduped.
  - `OperatorDedupedExport`: `{ version: 2, status: OperatorStatus, projection: ExportProjection, providerPlaceIdGroups: ProviderPlaceIdGroup[] }` (replaces `verifiedPlaces`/`unverifiedObservations` on deduped JSON export so AI token volume is not doubled).
  - `ProviderPlaceIdGroup`: `{ grouping: 'provider_place_id', verifiedIdentity: false, providerPlaceId: string, name: string | null, coordinate: Coordinate | null, classification: CandidateObservation['classification'], address: string | null, url: string | null, category: string | null, rating: number | null, reviewsCount: number | null, phoneNumber: string | null, website: string | null, observationCount: number, sourceCells: string[], observationIds: string[], verifiedCanonicalKeys: string[], observations: OperatorOccurrence[] }`.
  - Deterministic representative merge over each group's `observationId`-sorted observations:
    - Each nullable metadata field (`name`, `address`, `url`, `category`, `rating`, `reviewsCount`, `phoneNumber`, `website`): first `!== null` value (strictly preserving numeric `0` for `rating`/`reviewsCount`), else `null`.
    - `coordinate` and `classification`: take BOTH from the first observation in lexical `observationId` order with `coordinate !== null`; if all observations in the group have `coordinate === null`, emit `coordinate: null` and `classification: 'unverified'` (guarantees `coordinate` and `classification` never contradict).
    - Provenance: `observationCount` = `observations.length`; `sourceCells` = deduplicated sorted `sourceCell` strings (code-unit lexical order); `observationIds` = sorted `observationId` strings; `verifiedCanonicalKeys` = deduplicated sorted non-null `verifiedCanonicalKey` strings (`[]` when none); `observations` = full `OperatorOccurrence[]` array in lexical `observationId` order.
- **Why / evidence:** Overlapping spatial cells frequently return the same `place_id`; collapsing duplicates reduces noise and AI token volume while preserving full cell provenance and avoiding false claims of independently verified canonical identity.
- **Rejected alternatives:** Duplicating raw `verifiedPlaces`/`unverifiedObservations` alongside `providerPlaceIdGroups` on deduped JSON export (doubles payload size for AI apps); requiring a verbose `--dedupe provider_place_id` CLI arg when only one mode exists.
- **Relied-on assumption:** `candidateId` is non-empty on every valid persisted observation (enforced by `validateTraversal` in `src/durable-state.ts`).
- **What would reopen it:** Introduction of a second deduplication mode (e.g., independently verified canonical identity once detail enrichment exists).

### 4. Pure-record `jsonl` and `csv` formats on `stdout` + JSON `export_summary` on `stderr`
- **Settled decision:** Add dedicated module `src/export-formats.ts` building `FormattedExport = { format: 'jsonl' | 'csv', content: string, summary: ExportSummary }` on top of the shared projection pipeline in `src/operator-v2-projection-internal.ts` (preserving read-only checkpoint snapshot and fail-closed corruption checks).
  - `ExportSummary`: `{ version: 2, type: 'export_summary', format: 'jsonl' | 'csv', projection: ExportProjection, status: { state: OperatorStatus['state'], headline: string, conditions: string[], discoveryGapCount: number, detailGapCount: number, discoveryExhausted: boolean } }`.
    - `discoveryGapCount` = count of `status.discoveryGaps` entries with `status !== 'resolved' && status !== 'skipped'`.
    - `detailGapCount` = count of `status.detailGaps` entries with `status === 'unresolved'`.
    - `discoveryExhausted` = `status.frontier.discoveryExhausted`.
  - `jsonl`:
    - One compact `JSON.stringify(row)` per line terminated by `\n`; empty string `""` when 0 rows.
    - Non-deduped rows: flat `OperatorOccurrence` fields + `verifiedCanonicalKey: string | null`, combining verified and unverified observations into one flat sequence sorted in code-unit lexical order by `observationId`.
    - Deduped rows: flat `ProviderPlaceIdGroup` fields omitting the nested `observations` array (`grouping`, `verifiedIdentity`, `providerPlaceId`, `name`, `coordinate`, `classification`, `address`, `url`, `category`, `rating`, `reviewsCount`, `phoneNumber`, `website`, `observationCount`, `sourceCells`, `observationIds`, `verifiedCanonicalKeys`), sorted in code-unit lexical order by `providerPlaceId`.
  - `csv`:
    - Standard RFC 4180 CSV with LF (`\n`) line endings; quote any field containing `,`, `"`, `\n`, or `\r` (doubling internal `"` as `""`); serialize `null` as empty unquoted cell; serialize numeric `0` as `"0"`; ALWAYS emit the header row followed by `\n` even on 0 rows; NO spreadsheet-formula apostrophe escaping (preserves negative longitudes like `-1.087298` and `+` phone numbers like `+1 555-0199`).
    - Non-deduped columns (19): `candidateId,name,latitude,longitude,classification,address,url,category,rating,reviewsCount,phoneNumber,website,detailState,sourceCell,workId,attemptId,observationId,occurrence,verifiedCanonicalKey` (`latitude` = `coordinate?.latitude ?? null`, `longitude` = `coordinate?.longitude ?? null`).
    - Deduped columns (17): `grouping,verifiedIdentity,providerPlaceId,name,latitude,longitude,classification,address,url,category,rating,reviewsCount,phoneNumber,website,observationCount,sourceCells,observationIds` (`grouping` = `'provider_place_id'`, `verifiedIdentity` = `'false'`, `sourceCells` = `group.sourceCells.join(';')`, `observationIds` = `group.observationIds.join(';')`; `;` never appears in cell keys or observation IDs, and RFC 4180 automatically quotes comma-containing cell keys).
  - `exportResults` TypeScript overloads in `src/operator.ts`: exact overloads for default/`'json'` (`dedupe?: false` -> `OperatorExport`, `dedupe: true` -> `OperatorDedupedExport`, `dedupe?: boolean` -> `OperatorExport | OperatorDedupedExport`), `'jsonl' | 'csv'` -> `FormattedExport`, AND a final dynamic-`format` union overload `{ checkpoint: string; format?: ExportFormat; insideOnly?: boolean; dedupe?: boolean } -> OperatorExport | OperatorDedupedExport | FormattedExport` so dynamic library callers get accurate union inference.
- **Why / evidence:** Pure-record `stdout` pipes cleanly into `jq`, `pandas.read_json(..., lines=True)`, RFC 4180 CSV parsers, and spreadsheets, while JSON `export_summary` on `stderr` preserves counts, dedupe caveats, and gap status without corrupting the data stream.
- **Rejected alternatives:** Heterogeneous `{ type: 'meta' }` first line in `jsonl` (breaks uniform-row parsers); `#` comment lines in `csv` (violates RFC 4180); apostrophe formula escaping (corrupts negative longitudes and `+` phone numbers).
- **Relied-on assumption:** Cell keys (`col,row`) and observation IDs (`work:col,row:attempt:N:observation:M`) never contain `;`.
- **What would reopen it:** A future format change introducing `;` inside cell keys or observation IDs, or an operator requirement for a separate `--summary-file` flag.

### 5. CLI `export` flags, `stderr` summary, and truthful docs
- **Settled decision:** In `src/cli.ts`, `export` accepts `--checkpoint <path>` (required), `--format <json|jsonl|csv>` (optional, default `json`), `--inside-only` (boolean), and `--dedupe` (boolean).
  - Reject duplicate flags (`Duplicate option: --inside-only`, `Duplicate option: --dedupe`, `Duplicate option: --format`, etc.).
  - Reject values attached to boolean flags (`Boolean option --inside-only does not take a value: <val>` / `Boolean option --dedupe does not take a value: <val>`, matching `src/cli.ts:145`).
  - Reject unsupported `--format` values including `v1` and `v2` (`Unsupported export format`).
  - Update `CliLibrary['exportResults']` to accept `{ checkpoint: string; format?: ExportFormat; insideOnly?: boolean; dedupe?: boolean }`.
  - CLI `stdout`/`stderr` contract:
    - `json` (default or `--format json`): write `${JSON.stringify(result)}\n` to `stdout`, write nothing to `stderr` (`stderr` remains empty).
    - `jsonl` and `csv`: write `result.content` directly to `stdout` (raw JSONL lines or raw CSV text, NOT JSON-stringified) and write `${JSON.stringify(result.summary)}\n` to `stderr` (matching the existing `start` preflight `stderr` convention in `src/cli.ts:263`).
  - Update `README.md` and `docs/happy-path.md` (including line 14 of `docs/happy-path.md` alongside the export section) concisely and truthfully to document default `json` export (no `v1`/`v2` split), `--inside-only`, `--dedupe` (`provider_place_id` unverified-identity caveat), and `--format jsonl|csv` (`stdout` records + `stderr` `export_summary`), leaving `SKILL.md` and `v0.2.0` release work to Workstream 3.
- **Why / evidence:** Matches existing CLI parsing conventions (`src/cli.ts:145` for boolean options, `src/cli.ts:263` for structured JSON metadata on `stderr`), fails closed on malformed invocations, and keeps user-facing docs accurate for Workstream 3 (`SKILL.md`).
- **Rejected alternative:** JSON-stringifying `jsonl`/`csv` payloads on `stdout` or printing human-prose summaries to `stderr` (breaks both streaming data consumers and machine-readable AI-agent parsing).
- **Relied-on assumption:** CLI-capable AI apps and shell pipelines redirect `stdout` to files/parsers and read `stderr` separately for structured status/summary JSON.
- **What would reopen it:** A CLI-wide flag-parsing refactor or a requirement to emit `export_summary` to a dedicated file path.

### Implementation discretion
Intentionally left to `workstream-driven-development`:
- Internal helper decomposition and naming inside `src/operator-v2-projection-internal.ts` and `src/export-formats.ts` (e.g., internal shared row-collection helper vs. projecting from `OperatorExport` / `OperatorDedupedExport`)
- Local type annotations and import mechanics where no public or inter-slice contract is affected
- Synthetic fixture construction and test helper structure

### Unresolved design blockers
None.

## Final verification
Run all applicable commands before final handoff and record exact commands/results. Every required final verification command must pass.
- [ ] Tests + Type check + Build (all-in-one): `mise exec -- npm run check` (runs `tsc --noEmit`, compiles `dist/` and chmods `dist/cli.js` to `0o755`, and runs `node --test test/*.test.mjs`)
- [ ] Linter: None configured in `package.json`
- [ ] Formatter: None configured in `package.json`

---

## Slices

### Slice A: Drop `v1` export and make `json` the single default (`--format json`)

**Goal**: Remove the legacy `v1` export code path and types, make the rich projection (`version: 2`) the single default (`format?: 'json'`, rejecting `'v1'`, `'v2'`, and unknown formats with `Unsupported export format`), export clean non-`v2`-prefixed `OperatorOccurrence` and `OperatorExport` types, update `PROVIDER_NEXT_STEPS` + provider catch message in `src/cli.ts` to recommend `export`, update the 6 affected existing test files cleanly, and delete `test/types/operator-export-v1-default.test.ts`.

#### Tasks

**`src/operator-v2-projection-internal.ts`, `src/operator.ts`, `src/index.ts`, `src/cli.ts`, `test/operator-v2-projection.test.mjs`, `test/operator-inspection.test.mjs`, `test/operator-acceptance.test.mjs`, `test/durable-bright-data-partial.test.mjs`, `test/synthetic-bright-data-operator.test.mjs`, `test/provider-cli-production.test.mjs`, delete `test/types/operator-export-v1-default.test.ts`**
- [ ] Establish behavioral RED before editing implementation:
  - In `test/operator-inspection.test.mjs`: update assertions so bare `exportResults({ checkpoint })` and bare CLI `export --checkpoint ...` expect `version: 2` (matching `projectV2Checkpoint({ checkpoint })`), `--format json` succeeds with `version: 2`, and `--format v1`, `--format v2`, and `--format unknown` fail closed with `Unsupported export format` (both library and CLI).
  - In `test/provider-cli-production.test.mjs`: update the two catch-message regex assertions (`lines 63, 126`) to expect `Provider execution failed; inspect checkpoint locally with status or export. No automatic resend is safe.` (without `--format v2`).
- [ ] Run focused check (`mise exec -- npm run build && mise exec -- node --test test/operator-inspection.test.mjs test/provider-cli-production.test.mjs`) and record RED command/output.
- [ ] Implement the changes with minimum scope:
  - In `src/operator-v2-projection-internal.ts`: export `OperatorOccurrence` (typing `coordinate: Coordinate | null`, `candidateId`, `name`, 7 nullable metadata fields, `classification`, `fieldStatus`, `detailState`, `sourceCell`, `workId`, `attemptId`, `observationId`, `occurrence`) and `OperatorExport` (`version: 2`, `status: OperatorStatus`, `verifiedPlaces`, `unverifiedObservations`).
  - In `src/operator.ts`: remove the legacy `v1` export implementation and legacy `v1` `OperatorOccurrence`/`OperatorExport` types; re-export `OperatorOccurrence` and `OperatorExport`; type `exportResults` as `(options: { checkpoint: string; format?: 'json' }): OperatorExport`, defaulting `format` to `'json'` (delegating to `projectV2Checkpoint`) and throwing `Error('Unsupported export format')` at runtime whenever `options.format !== undefined && options.format !== 'json'` (Slice C will define `ExportFormat = 'json' | 'jsonl' | 'csv'` and add `'jsonl'`/`'csv'` overloads). Keep `OperatorStatus` (`version: 1`) untouched.
  - In `src/index.ts`: export `OperatorOccurrence` and `OperatorExport`.
  - In `src/cli.ts`: update `parseArgs` for `export` to accept optional `--format json` (rejecting `'v1'`, `'v2'`, or unknown with `Unsupported export format`), keep `CliLibrary['exportResults']` typed as `{ checkpoint: string; format?: 'json' }` (so `src/cli.ts:278` remains type-assignable across Slices A, B, and C until Slice D widens it to `ExportFormat`), and update `PROVIDER_NEXT_STEPS` and the provider catch message to recommend `export` instead of `export --format v2`.
  - Delete `test/types/operator-export-v1-default.test.ts` (and empty `test/types/` directory).
  - Update the remaining existing test files (`test/operator-v2-projection.test.mjs`, `test/operator-inspection.test.mjs`, `test/operator-acceptance.test.mjs`, `test/durable-bright-data-partial.test.mjs`, `test/synthetic-bright-data-operator.test.mjs`) to drop `--format v2` / `format: 'v2'` calls and assert the unified `version: 2` `OperatorExport` (`candidateId`, `name`, 7 nullable metadata fields, `fieldStatus`, `detailState`) as the default; in `test/operator-v2-projection.test.mjs:182`, also match `/Corrupt traversal checkpoint/` so the test proves corruption rejection rather than format rejection.
- [ ] Rerun focused checks on all 6 test files, then run `mise exec -- npm run check` before reporting slice DONE.
- [ ] Commit the slice changes only after implementation and required slice verification are complete (subject to operator approval policy).

#### Watch out
- Keep `OperatorStatus` (`version: 1`, `coverage.returnedPlacesFiltered: false`) strictly untouched.
- Retain `version: 2` on `OperatorExport` (do NOT change it to `version: 1`).
- Ensure `exportResults({ checkpoint, format: 'v1' })` and `exportResults({ checkpoint, format: 'v2' })` both throw `Error('Unsupported export format')` at runtime (not silently falling through to default `'json'`).
- Check every occurrence of `export --format v2` in `src/cli.ts` (`PROVIDER_NEXT_STEPS`, `DEFAULT_PROVIDER_NEXT_STEP`, and catch block at line 202).
- Remove `test/types/operator-export-v1-default.test.ts` (and the empty `test/types/` directory) to remove stale unmaintained `v1` type assertions (note `tsconfig.json` includes `src/**/*.ts` only).

#### Verification
- Focused: `mise exec -- npm run build && mise exec -- node --test test/operator-v2-projection.test.mjs test/operator-inspection.test.mjs test/operator-acceptance.test.mjs test/durable-bright-data-partial.test.mjs test/synthetic-bright-data-operator.test.mjs test/provider-cli-production.test.mjs`
- Full suite: `mise exec -- npm run check`

#### Carry-forward
- Legacy `v1` export is gone; bare `export` / `exportResults({ checkpoint })` and `format: 'json'` use the single rich `version: 2` `OperatorExport` projection, ready for Slice B's `projection`, `insideOnly`, and `dedupe`.

### Slice B: Projection metadata, `--inside-only` filtering, and `provider_place_id` `--dedupe` on JSON export

**Goal**: Add uniform `projection: ExportProjection` to JSON exports, implement `--inside-only` geographic filtering and `provider_place_id` `--dedupe` (`verifiedIdentity: false`) in `src/operator-v2-projection-internal.ts`, wire clean overloads into `exportResults` in `src/operator.ts`, and re-export all projection/dedupe types from `src/index.ts`.

#### Tasks

**`src/operator-v2-projection-internal.ts`, `src/operator.ts`, `src/index.ts`, `test/operator-v2-projection.test.mjs`, `test/operator-inspection.test.mjs`**
- [ ] Establish behavioral RED before editing implementation:
  - In `test/operator-v2-projection.test.mjs`: add tests asserting uniform `projection` on `OperatorExport` (raw/inside/outside/unverified/exported counts, `dedupe: null`, `caveats: { exhaustive: false, returnedPlacesFiltered: false, hasPartialOrUnresolvedGaps }`), `insideOnly: true` filtering strictly to `classification === 'inside'` (excluding `'outside'` and `'unverified'`, dropping empty `verifiedPlaces` groups, setting `returnedPlacesFiltered: true` and `exportedObservations === insideObservations`), `dedupe: true` (`OperatorDedupedExport` with `providerPlaceIdGroups`, `projection.dedupe` with `mode: 'provider_place_id'`, `verifiedIdentity: false`, `uniqueProviderPlaceIds`, deterministic representative merge preserving numeric `0` for `rating`/`reviewsCount` and pairing `coordinate` + `classification` from the first non-null coordinate or `coordinate: null` + `'unverified'`, sorted deduplicated `sourceCells`, `observationIds`, `verifiedCanonicalKeys`, and full `observations`), combined `insideOnly: true` + `dedupe: true` (filter strictly before dedupe), and `hasPartialOrUnresolvedGaps` for `'unresolved'`, legacy `null` (including isolated `'partial'` cap-hit), and unresolved `detailGaps` vs. `'resolved'`/`'skipped'`.
  - In `test/operator-inspection.test.mjs`: verify `exportResults({ checkpoint, insideOnly: true })` and `exportResults({ checkpoint, dedupe: true })` work directly on the default `json` export (no format-gating error), while `OperatorStatus` (`version: 1`, `coverage.returnedPlacesFiltered: false`) remains untouched.
- [ ] Run focused check (`mise exec -- npm run build && mise exec -- node --test test/operator-v2-projection.test.mjs test/operator-inspection.test.mjs`) and record RED command/output.
- [ ] Implement the changes with minimum scope:
  - In `src/operator-v2-projection-internal.ts`: define and export `ExportDedupeInfo`, `ExportCounts`, `ExportCaveats`, `ExportProjection`, `ProviderPlaceIdGroup`, `OperatorDedupedExport`, and add `projection: ExportProjection` to `OperatorExport`; extend `projectV2Checkpoint` to accept `{ checkpoint: string; insideOnly?: boolean; dedupe?: boolean }` with clean overloads (`dedupe: true` -> `OperatorDedupedExport`, `dedupe?: false` -> `OperatorExport`, `dedupe?: boolean` -> `OperatorExport | OperatorDedupedExport`); always compute and attach `projection`; filter strictly before deduping; preserve read-only snapshot and fail-closed corruption checks.
  - In `src/operator.ts`: add `exportResults` overloads for default/`'json'` (`dedupe?: false` -> `OperatorExport`, `dedupe: true` -> `OperatorDedupedExport`, `dedupe?: boolean` -> `OperatorExport | OperatorDedupedExport`) forwarding `insideOnly` and `dedupe` to `projectV2Checkpoint`.
  - In `src/index.ts`: re-export types `OperatorDedupedExport`, `ProviderPlaceIdGroup`, `ExportProjection`, `ExportCounts`, `ExportCaveats`, `ExportDedupeInfo`.
  - Update any exact-`deepEqual` assertion in `test/operator-v2-projection.test.mjs` / `test/operator-inspection.test.mjs` to include `projection`.
- [ ] Rerun focused checks, then run `mise exec -- npm run check` before reporting slice DONE.
- [ ] Commit the slice changes only after implementation and required slice verification are complete (subject to operator approval policy).

#### Watch out
- Always attach `projection` on JSON exports with no conditional omission branch.
- Keep `OperatorStatus` (`version: 1`, `coverage.returnedPlacesFiltered: false`) strictly untouched.
- In `ExportCounts`, omit `uniqueProviderPlaceIds` completely (do not set to `undefined`) when `dedupe` is false/omitted; include it only when `dedupe` is true.
- In representative merge, check `!== null` (never truthiness) so numeric `0` for `rating` and `reviewsCount` is preserved; pair `coordinate` and `classification` from the same first observation with `coordinate !== null`, falling back to `coordinate: null` and `classification: 'unverified'`.
- Use code-unit lexical ordering (`a < b ? -1 : a > b ? 1 : 0`), never `localeCompare`.

#### Verification
- Focused: `mise exec -- npm run build && mise exec -- node --test test/operator-v2-projection.test.mjs test/operator-inspection.test.mjs`
- Full suite: `mise exec -- npm run check`

#### Carry-forward
- `src/operator-v2-projection-internal.ts` exposes the shared projection pipeline and all projection/dedupe types; `src/index.ts` re-exports them; `src/operator.ts` supports `insideOnly` and `dedupe` on default/`'json'` exports, ready for Slice C's `jsonl` and `csv`.

### Slice C: Tabular and streaming export formats (`jsonl` and `csv`) in library

**Goal**: Implement `jsonl` and `csv` export formatting (`FormattedExport` and `ExportSummary`) in a dedicated `src/export-formats.ts` module built on top of the shared projection pipeline, define `ExportFormat = 'json' | 'jsonl' | 'csv'` and wire `format: 'jsonl' | 'csv'` (including the dynamic `ExportFormat` union overload) into `exportResults` in `src/operator.ts`, and re-export `ExportFormat`, `FormattedExport`, and `ExportSummary` from `src/index.ts`.

#### Tasks

**`src/export-formats.ts` (new), `src/operator.ts`, `src/index.ts`, `test/export-formats.test.mjs` (new)**
- [ ] Establish behavioral RED before editing implementation:
  - Create `test/export-formats.test.mjs` importing `exportResults` from `../dist/index.js` (NOT importing `../dist/export-formats.js` directly, so pre-implementation RED fails behaviorally with `Unsupported export format` rather than module-not-found) covering:
    - `format: 'jsonl'` non-deduped (compact single-line JSON rows terminated by `\n`, combining verified and unverified observations sorted by `observationId` in code-unit lexical order, each row carrying flat `OperatorOccurrence` fields + `verifiedCanonicalKey: string | null`) and deduped (flat `ProviderPlaceIdGroup` fields omitting nested `observations`, sorted by `providerPlaceId`).
    - `format: 'csv'` non-deduped (exact 19-column header `candidateId,name,latitude,longitude,classification,address,url,category,rating,reviewsCount,phoneNumber,website,detailState,sourceCell,workId,attemptId,observationId,occurrence,verifiedCanonicalKey`) and deduped (exact 17-column header `grouping,verifiedIdentity,providerPlaceId,name,latitude,longitude,classification,address,url,category,rating,reviewsCount,phoneNumber,website,observationCount,sourceCells,observationIds` with `;`-joined `sourceCells` and `observationIds`).
    - Combined `insideOnly: true` + `dedupe: true` for both `jsonl` and `csv`.
    - 0-row outputs (empty checkpoint or `--inside-only` filtering out all rows): `jsonl` `content === ""`, `csv` `content === "<header>\n"`.
    - `0` vs. `null` metadata fidelity (`rating: 0`, `reviewsCount: 0` serialize as `0` in JSONL and `"0"` in CSV; `null` serializes as `null` in JSONL and empty unquoted cell in CSV).
    - RFC 4180 CSV quoting for commas (including comma-containing cell keys like `0,0`), double quotes (doubled as `""`), `\n`, and `\r`, with LF (`\n`) line endings and NO apostrophe escaping (negative longitudes like `-1.087298` and international phone numbers like `+1 555-0199` remain unmangled).
    - `ExportSummary` exact shape (`version: 2`, `type: 'export_summary'`, `format`, `projection`, `status: { state, headline, conditions, discoveryGapCount, detailGapCount, discoveryExhausted }`), including partial-gap and unresolved-detail-gap counts.
    - Read-only checkpoint invariant (checkpoint bytes unchanged before/after export) and fail-closed behavior on corrupt/unsupported checkpoints.
- [ ] Run focused check (`mise exec -- npm run build && mise exec -- node --test test/export-formats.test.mjs`) and record behavioral RED output (`Unsupported export format`).
- [ ] Implement the changes with minimum scope:
  - Create `src/export-formats.ts` exporting `ExportSummary`, `FormattedExport`, and formatting function(s) built on top of the shared projection pipeline in `src/operator-v2-projection-internal.ts`.
  - Define and export `ExportFormat = 'json' | 'jsonl' | 'csv'` and wire `format: 'jsonl' | 'csv'` into `exportResults` in `src/operator.ts` with exact TypeScript overloads: default/`'json'` (`dedupe?: false` -> `OperatorExport`, `dedupe: true` -> `OperatorDedupedExport`, `dedupe?: boolean` -> `OperatorExport | OperatorDedupedExport`), `'jsonl' | 'csv'` -> `FormattedExport`, and a final dynamic-`format` union overload `{ checkpoint: string; format?: ExportFormat; insideOnly?: boolean; dedupe?: boolean } -> OperatorExport | OperatorDedupedExport | FormattedExport`.
  - Re-export `ExportFormat`, `FormattedExport`, and `ExportSummary` from `src/index.ts`.
- [ ] Rerun focused checks, then run `mise exec -- npm run check` before reporting slice DONE.
- [ ] Commit the slice changes only after implementation and required slice verification are complete (subject to operator approval policy).

#### Watch out
- Import `exportResults` from `../dist/index.js` in `test/export-formats.test.mjs` so pre-implementation RED fails behaviorally (`Unsupported export format`) rather than throwing `ERR_MODULE_NOT_FOUND` on `../dist/export-formats.js`.
- Do NOT duplicate SQLite reading, filtering, or deduping logic in `src/export-formats.ts`; reuse the shared projection pipeline in `src/operator-v2-projection-internal.ts`.
- In non-deduped `jsonl` and `csv`, rows MUST include both verified and unverified observations merged into one flat sequence sorted in code-unit lexical order by `observationId`, with `verifiedCanonicalKey` set to the string key or `null`.
- In deduped `jsonl`, omit the nested `observations` array from each row; include `verifiedCanonicalKeys`.
- In deduped `csv`, follow the exact 17-column header (note `verifiedCanonicalKeys` is NOT a CSV column, and `grouping`/`verifiedIdentity` are `'provider_place_id'` / `'false'`).
- Never emit `#` comment lines in `csv` or `{ type: 'meta' }` header lines in `jsonl`; never add spreadsheet-formula apostrophe prefixes.

#### Verification
- Focused: `mise exec -- npm run build && mise exec -- node --test test/export-formats.test.mjs test/operator-v2-projection.test.mjs test/operator-inspection.test.mjs`
- Full suite: `mise exec -- npm run check`

#### Carry-forward
- `exportResults` supports `format?: 'json' | 'jsonl' | 'csv'` with `insideOnly` and `dedupe`, returning `FormattedExport` (`{ format, content, summary }`) for `jsonl`/`csv`, ready for CLI wiring in Slice D.

### Slice D: CLI `export` flags (`--inside-only`, `--dedupe`, `--format json|jsonl|csv`), `stderr` summary, and truthful docs

**Goal**: Wire `--inside-only`, `--dedupe`, and `--format <json|jsonl|csv>` into `src/cli.ts` with strict fail-closed validation and `stdout`/`stderr` separation for `jsonl`/`csv`, verify via `runCli` and subprocess `spawnSync` tests against multi-cell and partial-gap checkpoints, and update `README.md` and `docs/happy-path.md` truthfully.

#### Tasks

**`src/cli.ts`, `test/operator-cli.test.mjs`, `test/operator-inspection.test.mjs`, `README.md`, `docs/happy-path.md`**
- [ ] Establish behavioral RED before editing `src/cli.ts`:
  - In `test/operator-cli.test.mjs`: add `runCli` tests covering `export` option routing (omitted `--format` default, `--format json|jsonl|csv`, `--inside-only`, `--dedupe`, including `--inside-only` and `--dedupe` with omitted `--format`), rejecting duplicate flags (`Duplicate option: --inside-only`, `Duplicate option: --dedupe`, `Duplicate option: --format`), rejecting attached values on boolean flags (`Boolean option --inside-only does not take a value: ...`, `Boolean option --dedupe does not take a value: ...`), rejecting unsupported `--format` including `v1` and `v2` (`Unsupported export format`), verifying `json` (default or explicit) writes `${JSON.stringify(result)}\n` to `stdout` with empty `stderr`, and verifying `jsonl`/`csv` write raw `result.content` to `stdout` (NOT JSON-stringified) and `${JSON.stringify(result.summary)}\n` to `stderr`.
  - In `test/operator-inspection.test.mjs`: add subprocess `spawnSync` tests executing `dist/cli.js export` against real synthetic SQLite checkpoints constructed via `DurableState.createBound` + `applyDiscoveryResult` (covering multi-cell cross-cell duplicate `place_id`, inside/outside/unverified coordinates, and partial-gap checkpoints) for bare `export --inside-only --dedupe`, `--format json --inside-only --dedupe`, `--format jsonl --inside-only --dedupe`, and `--format csv --inside-only --dedupe`, asserting exact `stdout` parseability (`JSON.parse` per line for `jsonl`, RFC 4180 CSV rows for `csv`) and JSON `export_summary` on `stderr` with `hasPartialOrUnresolvedGaps: true` and honest counts.
- [ ] Run focused check (`mise exec -- npm run build && mise exec -- node --test test/operator-cli.test.mjs test/operator-inspection.test.mjs`) and record RED command/output.
- [ ] Implement the changes in `src/cli.ts` with minimum scope:
  - Update `CliLibrary['exportResults']` to `{ checkpoint: string; format?: ExportFormat; insideOnly?: boolean; dedupe?: boolean }`.
  - Update `ParsedCommand` and `parseArgs` for `export`: accept `--checkpoint` (required), `--format <json|jsonl|csv>` (optional, default `json`), `--inside-only` (boolean), `--dedupe` (boolean); enforce duplicate-flag rejection, boolean-value rejection (`Boolean option ${token} does not take a value: ${next}`), and unsupported format rejection (`Unsupported export format`, including `v1` and `v2`).
  - Route `export` in `runCli`: for `jsonl` and `csv`, write `result.content` directly to `io.stdout` and `${JSON.stringify(result.summary)}\n` to `io.stderr`; for `json` (default or explicit), write `${JSON.stringify(result)}\n` to `io.stdout` and leave `stderr` empty.
- [ ] Update documentation truthfully:
  - `README.md` (lines 75–76, 123–124, 142, 167–169, while preserving the historical 2026-12-07 live-validation observation notes on lines 3 and 158 accurately) and `docs/happy-path.md` (explicitly updating line 14 of `docs/happy-path.md` on returned-place filtering alongside the export section): concisely document default `json` export (no `v1`/`v2` split), `--inside-only` (filters to `classification === 'inside'` while reporting raw vs. filtered counts), `--dedupe` (explicitly noting `provider_place_id` grouping with `verifiedIdentity: false` and per-cell provenance), and `stdout` pure-record output + `stderr` JSON `export_summary` for `--format jsonl` and `--format csv`. Do NOT add `SKILL.md` or claim Workstream 3 / `v0.2.0` release completion.
- [ ] Rerun focused checks, then run `mise exec -- npm run check` before reporting slice DONE.
- [ ] Commit the slice changes only after implementation and required slice verification are complete (subject to operator approval policy).

#### Watch out
- Ensure `parseArgs` handles boolean flags (`--inside-only`, `--dedupe`) ONLY on `export` (do not accept them on `start`, `resume`, `cancel`, or `status`).
- Match the exact boolean-option error format already used in `src/cli.ts:145`: `Boolean option ${flag} does not take a value: ${next}`.
- Do NOT `JSON.stringify` `result.content` for `jsonl` or `csv`; write `result.content` verbatim to `io.stdout` (for 0-row `jsonl`, `result.content` is `""`, so `stdout` is empty while `stderr` still receives `${JSON.stringify(result.summary)}\n`).
- Keep `json` (default or `--format json`) `stderr` completely empty on success so existing tests in `test/operator-inspection.test.mjs` (`assert.equal(result.stderr, '')`) continue passing unchanged.
- Keep `README.md` and `docs/happy-path.md` strictly truthful: no claims of independently verified identity, exhaustive coverage, live multi-cell validation, or Workstream 3 (`SKILL.md`).

#### Verification
- Focused: `mise exec -- npm run build && mise exec -- node --test test/operator-cli.test.mjs test/operator-inspection.test.mjs test/export-formats.test.mjs`
- Full suite: `mise exec -- npm run check`

#### Carry-forward
- Milestone 5 Workstream 2 is complete and ready for Workstream 3 (`SKILL.md` and `v0.2.0` readiness) on top of the verified default `json`, `--inside-only`, `--dedupe`, `jsonl`, and `csv` export contracts.
