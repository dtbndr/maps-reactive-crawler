# Agent Skill and v0.2.0 Release Readiness Workstream Slices

Agent-facing. The operator does not need to read this file.

## Objective
Complete Milestone 5 (`v0.2.0`) Workstream 3 by authoring and verifying a reusable repo-root Agent Skill (`SKILL.md`), bumping and packaging `v0.2.0` with `"SKILL.md"` included, completing the zero-dependency offline release-readiness audit, and aligning user-facing and milestone documentation with truthful `v0.2.0` behavior and live-validation boundaries.

## Scope
**In scope**
- Repo root `SKILL.md` (`name: maps-reactive-crawler`) authored per `.agents/skills/authoring-skills/SKILL.md` and `references/discovery.md`, encoding the exact safe AI-app workflow, `stderr` `export_summary` capture alongside `stdout` CSV/JSONL redirection, and truthful caveats.
- Automated offline skill verification in `test/skill.test.mjs`, paired with a controller-run lightweight offline RED->GREEN agent-behavior check using a read-only `sp-reviewer` (without `SKILL.md` before Slice A dispatch vs. with `SKILL.md` after Slice A returns; zero paid calls, zero checked-in harness files, never worker-spawned).
- `package.json` and `package-lock.json` version bump to `0.2.0` (both root `version` and `packages[""].version`), `"SKILL.md"` added to `package.json` `files`, `"private": true` preserved, and packaging assertions in `test/operator-cli.test.mjs`.
- Zero-dependency offline release-readiness audit (secrets/credentials across tracked files and commits since `9ec53f5`, dependencies/licenses, Nominatim/Bright Data attribution and collected-data restrictions, `npm pack --dry-run` tarball cleanliness, direct CLI bin negative/positive checks) with P0/P1 fixes (RED first) and P2/P3 findings reported in the worker report for the controller to log in `log.md`.
- Documentation alignment and relative markdown link verification across `SKILL.md`, `README.md`, `docs/happy-path.md` (as needed for consistency), `docs/roadmap.md`, and `docs/milestones/05-ai-app-usability.md`.

**Out of scope**
- Core traversal (`src/traversal.ts`), SQLite persistence (`src/durable-state.ts`), and crash-recovery changes.
- Thin local MCP server wrapper, paid place-detail enrichment, `#13`, `#14`, `#11`, and other deferred P2/P3 backlog issues.
- Edits to `CLAUDE.md`, `AGENTS.md`, or `.memory/`.
- Live or paid provider calls during slices (the optional bounded 1-cell live smoke check is strictly operator-gated in `brief.md` `Final smoke checks` at workstream end).
- `git push`, git tags, npm publication (`"private": false` / `npm publish`), or adding new npm dependencies.

## Key files
- `SKILL.md` (`maps-reactive-crawler`): reusable Agent Skill encoding the safe AI-app workflow, CLI/export contracts, `stderr` `export_summary` capture, and truthful caveats.
- `test/skill.test.mjs` (`maps-reactive-crawler`): offline automated verification of `SKILL.md` frontmatter, word budget, forbidden/removed flags, safety anchors, and synthetic fixture `export --inside-only --dedupe --format csv` `stdout`/`stderr` separation.
- `package.json` (`maps-reactive-crawler`): bump `version` to `"0.2.0"`, add `"SKILL.md"` to `files`, and preserve `"private": true`, `bin`, `exports`, `engines`, and scripts.
- `package-lock.json` (`maps-reactive-crawler`): keep root `"version"` and `packages[""].version` synchronized at `"0.2.0"` with zero runtime dependencies.
- `test/operator-cli.test.mjs` (`maps-reactive-crawler`): verify `0.2.0` version alignment across `package.json` and `package-lock.json`, `"private": true`, and `"SKILL.md"` inclusion in `package.json` `files`.
- `README.md` (`maps-reactive-crawler`): align `v0.2.0` local/Git checkout guidance, add a concise Agent Skill section linking `SKILL.md` (noting `stderr` `export_summary` capture), and state truthful historical vs. `v0.2.0` live-validation status.
- `docs/happy-path.md` (`maps-reactive-crawler`): verify consistency with `v0.2.0` workflow, export contracts, and live-validation boundaries (edit only if needed).
- `docs/roadmap.md`, `docs/milestones/05-ai-app-usability.md` (`maps-reactive-crawler`): update Milestone 5 Workstreams 1–3 offline completion status while keeping optional live smoke check, tagging, and publication separately gated.

## Architecture invariant
- **100% offline slices & zero secrets:** All automated tests, CLI checks, and agent-behavior checks during Slices A and B must remain strictly offline with zero paid/live network calls and zero secrets, credentials, emails, or real customer data in source, fixtures, docs, or `SKILL.md`.
- **Private Git-only distribution:** `"private": true` remains set in `package.json`. Valid local/Git checkout invocations are `mise exec -- node dist/cli.js <cmd>`, `./dist/cli.js <cmd>`, or `maps-reactive-crawler <cmd>` after `mise exec -- npm link` — never recommend `npx maps-reactive-crawler`.
- **Verified CLI & export contracts (`SKILL.md` and docs must match exactly):**
  - `location`: `--text`, `--country`, `--fixture` OR (`--endpoint`, `--cache`, `--user-agent`), `--json` (1-based `index` list), `--select N` (deterministic selection); always preserves `attribution`; separate from `start` and never constitutes consent to a crawl.
  - Provider `start`: `--provider bright-data --account NAME --dataset gd_m8ebnr0q2qlklc02fz --keyword TEXT --country CODE --zoom 0..21 --limit-per-input 1..200 --checkpoint PATH --lat N --lon N --spacing-m N (--radius-m N | --bbox SOUTH,NORTH,WEST,EAST) --cells N --submissions N --active-ms N (--preview | --confirm) [--wait]`.
  - Provider `resume`: `--provider bright-data --account NAME --dataset gd_m8ebnr0q2qlklc02fz --checkpoint PATH [--cells N] [--submissions N] [--active-ms N] (--preview | --confirm) [--wait]` (strictly increased limits only; rejects `--keyword`, `--country`, `--zoom`, `--limit-per-input`).
  - Preview JSON (`--preview`, exit `0`, zero credentials/network/mutations): `kind: "preview"`, `invocation`, `estimate` (`$1.50/1,000` indicative reference rate — not an account quote or cost cap), `notice` (direct API use; MCP optional; operator owns account/billing/data rights; local abort does not cancel remote jobs), `authorization: "not-authorized"`, `wait` (plus `resume` and optional `gapWarning` on `resume`).
  - Execution JSON (`--confirm`, env `BRIGHT_DATA_API_KEY`): `{ version: 1, command, status, reason, nextStep }`. On fail-closed reasons (`gap`, `unavailable`, `invalid-retry-after`, `unsupported-recovery`, `unsupported-submission-state`), stop and inspect locally — never automatically resend.
  - Local inspection & export (zero credentials, zero network): `status --checkpoint PATH`, `cancel --checkpoint PATH`, `export --checkpoint PATH [--inside-only] [--dedupe] [--format json|jsonl|csv]`.
  - Export stream separation:
    - Default / `--format json` (`version: 2`): full JSON document on `stdout`, empty `stderr`.
    - `--format jsonl` and `--format csv`: pure records on `stdout` (compact JSONL lines or RFC 4180 CSV with header always emitted) and a single JSON `export_summary` object on `stderr` carrying `projection.counts` (`rawObservations`, `insideObservations`, `outsideObservations`, `unverifiedObservations`, `exportedObservations`, plus `uniqueProviderPlaceIds` when `--dedupe`), `projection.dedupe` (`{ mode: "provider_place_id", verifiedIdentity: false, note }` or `null`), `projection.caveats` (`{ exhaustive: false, returnedPlacesFiltered, hasPartialOrUnresolvedGaps }`), and compact `status`.
    - `SKILL.md` MUST include a brief example capturing `stderr` `export_summary` alongside `stdout` CSV/JSONL redirection (e.g., redirecting `stdout` to `./places.csv` and `stderr` to `./export-summary.json`) so agents reliably inspect `projection.counts`, `projection.dedupe` (`verifiedIdentity: false`), and `projection.caveats.hasPartialOrUnresolvedGaps`.
  - 7 flat nullable discovery metadata fields: `address`, `url`, `category`, `rating`, `reviewsCount`, `phoneNumber`, `website` (unverified discovery metadata, not a provider completeness guarantee or data-rights grant).
  - Removed flags (rejected by CLI; must never be recommended in `SKILL.md` or active usage docs): `--evidence`, `--format v1`, `--format v2`.
- **Truthful live-validation status:** Bounded 1-cell Nominatim + Bright Data run (2026-12-05, `docs/research/bounded-live-discovery-observation.md`) and bounded 3-cell Bright Data run (`--wait`, reactive expansion, `resume`, `v0.1.0` `export --format v2`, 2026-12-07, `docs/research/bounded-multicell-live-validation.md`) succeeded; `v0.2.0` discovery metadata extraction and `--inside-only`/`--dedupe`/`jsonl`/`csv` export are offline fixture-tested (not yet observed live unless the optional operator-gated smoke check runs); live mid-flight crash recovery, live detail enrichment, and exhaustive coverage remain unvalidated/unclaimed.

## Assumptions and design decisions
- **Skill location & packaging (Operator selected Option A)**:
  - Settled decision: place the reusable Agent Skill at repo root `SKILL.md` (`name: maps-reactive-crawler`) and add `"SKILL.md"` to `package.json` `files` (`["dist/**/*.js", "dist/**/*.d.ts", "README.md", "LICENSE", "SKILL.md"]`).
  - Why: matches the single-skill repo layout and Milestone 5 wording, keeps folder name matching `name` when cloned as `maps-reactive-crawler/`, avoids duplicating a second copy, and ships cleanly in local tarballs (`npm pack --dry-run`).
  - Rejected alternatives: `skills/maps-reactive-crawler/SKILL.md` (nested directory for a single skill), excluding `SKILL.md` from `package.json` `files`, or maintaining two copies (LCM drift).
  - Relied-on assumption: single-skill repo consumers and `npm pack` tarballs read root `SKILL.md`.
  - Reopened if: repo later adds multiple distinct skills.
- **Optional operator-gated bounded live smoke check (Operator selected Option B)**:
  - Settled decision: record one optional operator-gated 1-cell bounded live Bright Data smoke check in `brief.md` `Final smoke checks` (`--submissions 1 --limit-per-input 10 --wait`, indicative max `$0.015` USD; strictly gated on explicit operator approval after reviewing `--preview`), followed by local `export --inside-only --dedupe --format csv` + `stderr` `export_summary` inspection.
  - Why: the 2026-12-05 (1-cell) and 2026-12-07 (3-cell) live runs predated Workstreams 1–2, so `v0.2.0`'s 7 flat discovery metadata fields and filtered/deduped CSV/JSONL exports have only been verified offline (and against archived records), not on a fresh live Bright Data checkpoint.
  - Rejected alternative: omitting live smoke from `Final smoke checks` (leaving `v0.2.0` metadata/export live observation outside the workstream closeout).
  - Relied-on assumption: operator holds `BRIGHT_DATA_API_KEY` and explicitly approves or skips the smoke check at workstream end; slices remain 100% offline.
  - Reopened if: operator elects to skip the live check at workstream end.
- **Two sequential slices (`Slice A` -> `Slice B`)**:
  - Settled decision: `Slice A` (`Reusable Agent Skill (SKILL.md) and verification`) followed by `Slice B` (`v0.2.0 packaging, offline audit, and documentation alignment`).
  - Why: separates two independent contracts with clean file ownership (`Slice A`: `SKILL.md` + `test/skill.test.mjs`; `Slice B`: `package.json` + `package-lock.json` + `test/operator-cli.test.mjs` + offline audit + docs) and avoids unnecessary 3–4 slice ceremony since `bin`/shebang/metadata were already wired in `v0.1.0`.
  - Rejected alternatives: single combined slice (mixes skill authoring and release packaging/audit RED evidence) or 3–4 micro-slices (disproportionate ceremony).
  - Relied-on assumption: `SKILL.md` exists on disk before `Slice B` adds `"SKILL.md"` to `package.json` `files` and verifies `npm pack --dry-run`.
  - Reopened if: offline audit uncovers a P0/P1 defect requiring a separate fix slice.
- **Proportional skill verification (RED -> GREEN -> REFACTOR without heavy harnesses)**:
  - Settled decision: combine (a) an offline automated test `test/skill.test.mjs` run by Slice A's `sp-worker` establishing behavioral RED before creating `SKILL.md` (frontmatter budget, word budget, zero secrets, real CLI flags only, safety/caveat anchors, and a synthetic fixture checkpoint `export --inside-only --dedupe --format csv` characterization check) and (b) a controller-run lightweight offline RED -> GREEN agent-behavior check using a read-only `sp-reviewer` WITHOUT `SKILL.md` before Slice A dispatch (passing observed baseline omissions into Slice A's worker context) vs. WITH `SKILL.md` after Slice A returns (feeding any loophole into Slice A's fix loop; zero paid calls, zero checked-in harness files, never worker-spawned).
  - Why: satisfies `.agents/skills/authoring-skills/SKILL.md` (RED -> GREEN -> REFACTOR and `references/discovery.md` frontmatter/token-budget rules) while respecting `docs/sdlc-priorities.md` (low LCM, zero new dependencies, no parallel eval harness) and keeping `sp-worker` free of nested subagent spawns.
  - Rejected alternatives: skipping RED/behavior verification (violates `authoring-skills`), spawning child subagents inside `sp-worker`, or building a multi-rep automated LLM eval harness (violates `docs/sdlc-priorities.md` circuit breaker).
  - Relied-on assumption: offline synthetic checkpoint tests + one controller-run read-only `sp-reviewer` baseline/with-skill pass catch workflow and caveat omissions.
  - Reopened if: agents repeatedly misapply the skill in practice.
- **Keep `"private": true` and Git-only local checkout distribution for `v0.2.0`**:
  - Settled decision: bump `version` to `"0.2.0"` in `package.json` and both `"version"` entries in `package-lock.json` (`version` and `packages[""].version`) while keeping `"private": true`, `bin`, `exports`, `engines`, and zero runtime dependencies; never recommend `npx maps-reactive-crawler`.
  - Why: npm publication requires separate operator approval; `package.json` and `package-lock.json` must stay synchronized so `mise exec -- npm ci` remains reproducible.
  - Rejected alternatives: setting `"private": false` or leaving `package-lock.json` at `0.1.0`.
  - Relied-on assumption: operators install from local/Git checkout via `mise install && mise exec -- npm ci && mise exec -- npm run check`.
  - Reopened if: operator separately approves npm publication.
- **Zero new npm dependencies for offline release audit**:
  - Settled decision: run the offline release audit using `git`, `rg`, `package-lock.json` inspection, `mise exec -- npm pack --dry-run`, and Node built-ins (same approach as `v0.1.0`).
  - Why: aligns with `docs/sdlc-priorities.md` smallest-safe-solution and low-LCM rules; the repo has zero runtime dependencies and only `typescript` + `@types/node` in `devDependencies`.
  - Rejected alternative: adding external secret/license scanner packages.
  - Relied-on assumption: repo stays zero-runtime-dependency.
  - Reopened if: runtime dependencies are added later.
- **Strict post-`v0.2.0` boundary & no core/SQLite/agent-doc drift**:
  - Settled decision: do not modify `src/traversal.ts`, `src/durable-state.ts`, crash-recovery logic, `CLAUDE.md`/`AGENTS.md`, or `.memory/`, and keep MCP server wrapper, paid place-detail enrichment, `#13`/`#14`/`#11`, and other P2/P3 backlog issues out of scope.
  - Why: preserves Milestone 5's focused AI-app usability scope and avoids unrelated churn.
  - Rejected alternative: folding post-`v0.2.0` features or `CLAUDE.md` edits into Workstream 3.

### Implementation discretion
Intentionally left to `workstream-driven-development`:
- Exact section ordering and prose phrasing inside `SKILL.md` (within the < 500-word budget and frontmatter/contract rules).
- Specific synthetic fixture checkpoint scenario and test helper structure in `test/skill.test.mjs`.
- Exact realistic offline crawl+export prompt wording used for the controller-run read-only `sp-reviewer` baseline/with-skill check.
- Ordering of read-only audit commands and markdown link-check script/one-liner in Slice B.
- Exact wording of `README.md`, `docs/roadmap.md`, and `docs/milestones/05-ai-app-usability.md` updates, provided all contract facts and caveats remain strictly accurate.

### Unresolved design blockers
None

## Final verification
Run all applicable commands before final handoff and record exact commands/results. Every required final verification command must pass. Any failing required check blocks completion.
- [ ] Type check, build, and full offline test suite: `mise exec -- npm run check`
- [ ] Package tarball dry-run: `mise exec -- npm pack --dry-run` (verifies clean tarball containing `SKILL.md`, `README.md`, `LICENSE`, `package.json`, `dist/**/*.js`, `dist/**/*.d.ts` only)
- [ ] Direct CLI bin check: negative (`mise exec -- node dist/cli.js` exits `1` with missing-command diagnostic) and positive (executable/symlinked `mise exec -- ./dist/cli.js`, or `mise`-activated `PATH`, exits `0` on offline synthetic fixture so `#!/usr/bin/env node` resolves to pinned Node `26.13.1`)
- [ ] Markdown link check across `SKILL.md`, `README.md`, `docs/happy-path.md`, `docs/roadmap.md`, and `docs/milestones/05-ai-app-usability.md`

---

## Slices

### Slice A: Reusable Agent Skill (SKILL.md) and verification

**Goal**: Author a concise, accurate repo-root `SKILL.md` (`name: maps-reactive-crawler`) following `.agents/skills/authoring-skills/SKILL.md` and `references/discovery.md`, addressing controller-supplied offline baseline omissions and verified by offline automated tests in `test/skill.test.mjs` plus a controller-run offline RED->GREEN read-only `sp-reviewer` behavior check.

#### Tasks

**Controller pre-dispatch & post-slice check (read-only `sp-reviewer`, never worker-spawned)**
- [ ] Before dispatching Slice A, the controller runs one lightweight offline baseline prompt with a read-only `sp-reviewer` WITHOUT `SKILL.md` on a realistic crawl+export scenario (zero paid calls, zero checked-in harness files) and passes the observed baseline omissions (e.g., skipping `--preview`, misstating `export_summary` on `stderr`, or overclaiming verified identity/exhaustiveness) into Slice A's worker context.
- [ ] After Slice A returns, the controller runs the same offline prompt with a read-only `sp-reviewer` WITH `SKILL.md` to confirm compliance, feeds any remaining loophole back into Slice A's fix loop, and records the RED->GREEN comparison in controller/review records.

**`SKILL.md`, `test/skill.test.mjs` (Slice A `sp-worker` — no nested/child subagents)**
- [ ] Establish meaningful behavioral RED before creating `SKILL.md`: write `test/skill.test.mjs` reading `SKILL.md` safely (`existsSync` check with empty fallback when absent so RED produces behavioral `AssertionError`s rather than an unhandled `ENOENT` crash) and asserting:
  - repo root `SKILL.md` exists;
  - valid YAML frontmatter with total frontmatter <= 1024 chars, `name: maps-reactive-crawler`, and a third-person `description` starting with `Use when`, < 500 chars, passing a simple non-brittle workflow-summary check (e.g., rejecting CLI flags or step arrows in `description`);
  - body length < 500 words;
  - zero secrets/credentials;
  - only real CLI commands/flags (explicitly rejecting `npx maps-reactive-crawler`, `--evidence`, `--format v1`, and `--format v2`);
  - required safety/caveat anchors (`--preview`, `--confirm`, `export_summary`, `verifiedIdentity`, `hasPartialOrUnresolvedGaps`);
  - an offline synthetic fixture checkpoint subtest characterizing existing CLI behavior by verifying `export --inside-only --dedupe --format csv` emits pure RFC 4180 CSV on `stdout` and a valid JSON `export_summary` object on `stderr` carrying `projection.counts`, `projection.dedupe`, and `projection.caveats` (expected green on RED since it characterizes existing CLI export behavior).
- [ ] Run focused test (`mise exec -- node --test test/skill.test.mjs`) and record behavioral RED output before creating `SKILL.md`.
- [ ] Author concise repo-root `SKILL.md` following `.agents/skills/authoring-skills/SKILL.md` and `references/discovery.md`, addressing both the verified CLI/export contracts and the controller-supplied baseline omissions:
  - positive-only invocation guidance stating only valid local/Git checkout invocations (`mise exec -- node dist/cli.js`, `./dist/cli.js`, or linked `maps-reactive-crawler`) and valid flags, omitting `npx maps-reactive-crawler`, `--evidence`, `--format v1`, and `--format v2` completely rather than quoting them in a "never use X" list;
  - safe workflow: direct `--lat`/`--lon` (confirmed in preview) or `location --json` / `--select N` (separate from `start`, preserves `attribution`, not crawl consent) -> read-only `start --preview` -> explicit operator spend approval (quoting indicative `$1.50/1,000` reference rate, not a quote/cap) -> `start --confirm --wait` / `resume --confirm --wait` (strictly increased limits only) -> `status` -> `export`;
  - fail-closed stop rules on `gap`, `unavailable`, `invalid-retry-after`, `unsupported-recovery`, `unsupported-submission-state` (stop and inspect locally; never auto-resend);
  - brief shell redirection example capturing `stderr` `export_summary` alongside `stdout` CSV/JSONL output (e.g., redirecting `stdout` to `./places.csv` and `stderr` to `./export-summary.json`) and inspecting `projection.counts`, `projection.dedupe` (`verifiedIdentity: false`), and `projection.caveats.hasPartialOrUnresolvedGaps`;
  - truthful caveats: 7 nullable discovery metadata fields are unverified discovery metadata (not completeness or data-rights grants), `exhaustive: false`, live mid-flight crash recovery and paid place-detail enrichment are unvalidated/deferred.
- [ ] Re-run `mise exec -- node --test test/skill.test.mjs` and confirm GREEN.
- [ ] Run full verification (`mise exec -- npm run check`) and record actual results.
- [ ] Commit Slice A changes only after implementation and required verification pass (commit steps apply ONLY during `workstream-driven-development` after operator approval of `brief.md`).

#### Watch out
- Slice A's `sp-worker` must NOT spawn nested/child subagents; the offline RED (without `SKILL.md`) and GREEN (with `SKILL.md`) read-only `sp-reviewer` checks are strictly controller-run, read-only, offline, and ephemeral (no checked-in eval harness or extra test dependencies).
- Ensure `test/skill.test.mjs` uses an `existsSync` check with an empty fallback when `SKILL.md` is absent so RED fails with behavioral `AssertionError`s rather than an unhandled `ENOENT` crash; remember the synthetic fixture CSV/JSONL export subtest characterizes existing CLI behavior and is expected green during RED.
- Follow `references/discovery.md` frontmatter budgets strictly: total YAML frontmatter <= 1024 chars, `description` < 500 chars (third-person, starts with `Use when`), describing triggering conditions only with a simple non-brittle check (e.g., rejecting CLI flags or step arrows in `description`).
- Keep `SKILL.md` body under 500 words and use positive-only invocation prose (omit `npx maps-reactive-crawler`, `--evidence`, `--format v1`, and `--format v2` completely rather than quoting them in a prohibition list so negative assertions in `test/skill.test.mjs` never conflict with `SKILL.md` text and guidance follows `authoring-skills` positive-recipe rules).

#### Verification
- Worker: `mise exec -- node --test test/skill.test.mjs` (behavioral RED before `SKILL.md`, GREEN after) and `mise exec -- npm run check`
- Controller: read-only `sp-reviewer` offline RED (without `SKILL.md`, pre-dispatch) -> GREEN (with `SKILL.md`, post-slice) comparison recorded in controller/review records

#### Carry-forward
- Verified repo-root `SKILL.md` and passing `test/skill.test.mjs` are on disk, ready for Slice B `package.json` `files` inclusion, `npm pack --dry-run` check, and documentation linking.

---

### Slice B: v0.2.0 packaging, offline audit, and documentation alignment

**Goal**: Bump `package.json` and `package-lock.json` to `0.2.0`, package `SKILL.md` in `package.json` `files` while preserving `"private": true`, complete the zero-dependency offline release-readiness audit (fixing any evidenced P0/P1 findings with RED first), and align `README.md`, `docs/happy-path.md`, `docs/roadmap.md`, and `docs/milestones/05-ai-app-usability.md` with verified relative links.

#### Tasks

**`package.json`, `package-lock.json`, `test/operator-cli.test.mjs`, `README.md`, `docs/happy-path.md`, `docs/roadmap.md`, `docs/milestones/05-ai-app-usability.md`**
- [ ] Establish meaningful RED before editing `package.json`/`package-lock.json`: add assertions in `test/operator-cli.test.mjs` verifying `package.json` `version === '0.2.0'`, `package-lock.json` root `version === '0.2.0'` and `packages[''].version === '0.2.0'`, `private === true`, and `package.json` `files` includes `'SKILL.md'` alongside `'dist/**/*.js'`, `'dist/**/*.d.ts'`, `'README.md'`, and `'LICENSE'`.
- [ ] Run focused test (`mise exec -- node --test test/operator-cli.test.mjs`) and record RED output.
- [ ] Bump `version` to `"0.2.0"` in `package.json` and both `"version"` entries (`version` and `packages[""].version`) in `package-lock.json`; add `"SKILL.md"` to `package.json` `files`; preserve `"private": true`, `bin`, `exports`, `engines`, `scripts`, and zero runtime dependencies.
- [ ] Run the zero-dependency offline release-readiness audit:
  - secret/credential scan across tracked files, `SKILL.md`, fixtures, docs, `.env.example`, `.gitignore`, and commits since `9ec53f5` using `git` and `rg` (without copying sensitive matches into logs or rewriting history);
  - dependency/license check on `package.json`, `package-lock.json`, and `LICENSE` (zero runtime dependencies, dev-only `typescript` + `@types/node`, MIT license);
  - Nominatim/Bright Data attribution and collected-data restriction check across `SKILL.md`, `README.md`, and `docs/`;
  - clean tarball check via `mise exec -- npm pack --dry-run` (ONLY `LICENSE`, `README.md`, `SKILL.md`, `dist/**/*.js`, `dist/**/*.d.ts`, `package.json`);
  - direct CLI bin check: negative (`mise exec -- node dist/cli.js` exits `1` with missing-command diagnostic) and positive (executable/symlinked `mise exec -- ./dist/cli.js`, or `mise`-activated `PATH`, exits `0` on an offline synthetic fixture so `#!/usr/bin/env node` resolves to pinned Node `26.13.1`).
  - Fix any evidenced P0/P1 finding (with RED first) and report any P2/P3 audit findings in the worker report for the controller to log in `log.md` (do not edit `log.md` directly; `log.md` is controller-owned).
- [ ] Update documentation for `v0.2.0`:
  - `README.md`: update `v0.2.0` local/Git checkout line, add a concise Agent Skill section linking `SKILL.md` with the `stderr` `export_summary` capture note, and ensure truthful historical (2026-12-05 1-cell, 2026-12-07 3-cell `v0.1.0`) vs. `v0.2.0` offline-verified live-validation wording;
  - `docs/happy-path.md`: verify consistency with `v0.2.0` contracts and live-validation boundaries (update only if wording drifts);
  - `docs/roadmap.md` and `docs/milestones/05-ai-app-usability.md`: mark Workstreams 1–3 offline work complete while keeping the optional bounded live smoke check, git tagging, and publication separately gated.
- [ ] Verify all relative markdown links in `SKILL.md`, `README.md`, `docs/happy-path.md`, `docs/roadmap.md`, and `docs/milestones/05-ai-app-usability.md` resolve to existing files and anchors.
- [ ] Run full verification: `mise exec -- npm run check`, `mise exec -- npm pack --dry-run`, and direct CLI bin negative/positive checks.
- [ ] Commit Slice B changes only after implementation and required verification pass (commit steps apply ONLY during `workstream-driven-development` after operator approval of `brief.md`).

#### Watch out
- Keep `package.json` and both `package-lock.json` version fields strictly in sync at `"0.2.0"` so `mise exec -- npm ci` stays reproducible.
- Keep `"private": true` untouched; do not run `npm publish`, `git tag`, or `git push`, and do not edit `CLAUDE.md`, `AGENTS.md`, or `.memory/`.
- Ensure `npm pack --dry-run` excludes `.solopowers/`, `.env`, `*.db`/`*.sqlite`, `test/`, `docs/`, and scratch files, containing ONLY `LICENSE`, `README.md`, `SKILL.md`, `package.json`, `dist/**/*.js`, and `dist/**/*.d.ts`.
- Do not overstate live validation: explicitly distinguish the completed 2026-12-05 (1-cell) and 2026-12-07 (3-cell `v0.1.0`) live runs from `v0.2.0` discovery metadata and filtered/deduped CSV/JSONL export (offline fixture-tested until the optional operator-gated smoke check runs).

#### Verification
- `mise exec -- node --test test/operator-cli.test.mjs`
- `mise exec -- npm run check`
- `mise exec -- npm pack --dry-run`
- Direct CLI bin negative (`mise exec -- node dist/cli.js` exits `1`) and positive (executable/symlinked `mise exec -- ./dist/cli.js`, or `mise`-activated `PATH`, exits `0` on offline synthetic fixture)
- Zero-dependency offline audit (`git`/`rg` secret scan since `9ec53f5`, `package-lock.json` dependency/license check, attribution check) and relative markdown link check across `SKILL.md`, `README.md`, `docs/happy-path.md`, `docs/roadmap.md`, and `docs/milestones/05-ai-app-usability.md`

#### Carry-forward
- Offline-verified `v0.2.0` release candidate with root `SKILL.md`, synchronized `0.2.0` packaging, clean `npm pack --dry-run`, and aligned documentation, ready for final review and optional operator-gated 1-cell bounded live smoke check before owner acceptance/tagging of `v0.2.0`.
