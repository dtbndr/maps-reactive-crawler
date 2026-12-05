# Release Readiness Workstream Slices

Agent-facing. The operator does not need to read this file.

## Objective
Complete the remaining offline Milestone 4 release-readiness work for v0.1.0: add the CLI `bin` entrypoint and `package.json` metadata, perform an offline release-readiness audit (secrets, dependencies, licenses, attribution, collected-data restrictions) with P0/P1 fixes, and finalize user-facing documentation and links.

## Scope
**In scope**
- `src/cli.ts` shebang (`#!/usr/bin/env node`), symlink-safe `realpathSync` entrypoint guard, and `package.json` metadata (`bin`, `description`, `license`, `repository`, `build` chmod on `dist/cli.js`, and `check` script ordering `typecheck && build && test`) while retaining `"private": true`, `files`, `exports`, and `engines`.
- `.gitignore` update to ignore `.solopowers/`.
- Offline read-only audit of tracked files, fixtures, docs, git history, `package.json`, `package-lock.json`, `LICENSE`, `CODE_OF_CONDUCT.md`, and Nominatim/Bright Data attribution & collected-data restrictions, plus fixes for any evidenced P0/P1 findings.
- Final documentation pass across `README.md`, `CONTRIBUTING.md`, `SECURITY.md`, `docs/roadmap.md`, and `docs/milestones/04-release-readiness.md`.
- Offline verification via `mise exec -- npm run check`, `mise exec -- npm pack --dry-run`, and `mise exec -- node dist/cli.js`.

**Out of scope**
- Live or paid provider calls.
- `git push`, git tags, or npm publication (setting `"private": false` or running `npm publish`).
- Modifying `.memory/` (requires explicit operator approval).
- Adding external audit/lint npm dependencies (e.g., `secretlint`, `license-checker`).
- Multi-cell live traversal, live recovery, or returned-place filtering implementation.

## Key files
- `package.json` (`maps-reactive-crawler`): add `bin`, `description`, `license`, and `repository` metadata, `chmodSync('dist/cli.js', 0o755)` in `build`, and reorder `check` to `typecheck && npm run build && npm test` while preserving `private: true`, `files`, `exports`, and `engines`.
- `src/cli.ts` (`maps-reactive-crawler`): add `#!/usr/bin/env node` shebang at line 1 and resolve `process.argv[1]` with `realpathSync` in the entrypoint guard so symlinked `bin` invocations execute instead of silently exiting.
- `.gitignore` (`maps-reactive-crawler`): ignore `.solopowers/` local workstream artifacts.
- `package-lock.json` (`maps-reactive-crawler`): verify dependency tree and licenses (`typescript` dev-only, zero runtime dependencies).
- `README.md` (`maps-reactive-crawler`): reconcile opening status with 2026-12-05 bounded one-cell live run, add Git-only/local installation, `bin` CLI usage, and `src/index.ts` library usage snippet while preserving safety/coverage/attribution caveats.
- `CONTRIBUTING.md`, `SECURITY.md`, `LICENSE`, `CODE_OF_CONDUCT.md` (`maps-reactive-crawler`): verify consistency, MIT license text, and security/contribution guidance.
- `docs/roadmap.md`, `docs/milestones/04-release-readiness.md` (`maps-reactive-crawler`): update Milestone 4 release-readiness status and exit notes.

## Architecture invariant
- Offline tests and CLI verification must never make live network or paid provider calls and must never require `BRIGHT_DATA_API_KEY`.
- `"private": true` remains set in `package.json`; no external publication, git push, or `.memory/` edits occur in this workstream.
- All documentation claims must strictly match observed code, test coverage, and the 2026-12-05 bounded one-cell live observation without overstating multi-cell live traversal, live recovery, or returned-place filtering.

## Assumptions and design decisions
- **Binary name (`maps-reactive-crawler` -> `./dist/cli.js`)**:
  - Settled decision: expose `"bin": { "maps-reactive-crawler": "./dist/cli.js" }` in `package.json` and add `#!/usr/bin/env node` to `src/cli.ts`.
  - Why: matches the package name cleanly and avoids binary name collisions in global/local `node_modules/.bin` installs.
  - Rejected alternative: adding a shorter alias like `mrc` without operator confirmation.
  - Relied-on assumption: `tsc` preserves the leading `#!/usr/bin/env node` directive in `dist/cli.js` (to be verified in Slice A).
  - Reopened if: operator requests a shorter alias during `brief.md` review.
- **Git-only v0.1.0 publication scope**:
  - Settled decision: keep `"private": true` in `package.json` and document Git-only/local installation in `README.md`.
  - Why: Milestone 4 separates reproducible release readiness from separate operator approval for public Git hosting or npm publication.
  - Rejected alternative: setting `"private": false` or preparing npm publish credentials now.
  - Relied-on assumption: operators install from the local/Git checkout using `mise` and `npm ci`.
  - Reopened if: operator explicitly approves npm publication in a separate decision.
- **Package metadata**:
  - Settled decision: add `description`, `"license": "MIT"`, and `"repository": "git+https://github.com/dtbndr/maps-reactive-crawler.git"` to `package.json` while preserving existing `files`, `exports`, and `engines` (`">=26 <27"`).
  - Why: provides complete, accurate npm/Git package metadata matching `LICENSE` and the repo remote.
  - Reopened if: repository URL or license changes.
- **Offline audit tooling (zero new dependencies)**:
  - Settled decision: perform secret and license/dependency audits using `git`, `rg`, `package-lock.json` inspection, and Node built-ins.
  - Why: adheres to `docs/sdlc-priorities.md` smallest-safe-solution and low-LCM rules; the repo has zero runtime dependencies and only `typescript` + `@types/node` in `devDependencies`.
  - Rejected alternative: adding `secretlint`, `license-checker`, or similar audit packages.
  - Reopened if: runtime dependencies are introduced later.
- **Three sequential slices (A -> B -> C)**:
  - Settled decision: Slice A (package metadata & `bin`), Slice B (offline audit & P0/P1 fixes), Slice C (final documentation pass).
  - Why: packaging/ignore rules must be settled before `npm pack --dry-run` and audit checks, and documentation in Slice C should reflect the finalized CLI `bin` and audit outcomes.

### Implementation discretion
- Exact wording of `package.json` `description` (concise, matching `README.md` scope).
- Exact phrasing of `README.md` library usage snippet (must match actual `src/index.ts` exports).
- Test structure for verifying `dist/cli.js` shebang / `bin` invocation if added to existing CLI tests.
- Ordering of read-only audit commands in Slice B.

### Unresolved design blockers
None (open questions in `brief.md` are confirmation items for the operator at brief approval).

## Final verification
Run all applicable commands before final handoff and record exact commands/results. Every required final verification command must pass. Any failing required check blocks completion.
- [ ] Type check, build, and tests: `mise exec -- npm run check` (runs `tsc --noEmit`, `npm run build`, and `node --test test/*.test.mjs`)
- [ ] Package tarball dry-run: `mise exec -- npm pack --dry-run`
- [ ] Direct CLI bin entrypoint: negative check (`mise exec -- node dist/cli.js` exits `1` with missing-command diagnostic) and positive check (symlinked executable `./dist/cli.js` exits `0` on an offline synthetic fixture invocation such as `location --fixture`)

---

## Slices

### Slice A: Package metadata and CLI bin entry

**Goal**: Make the built CLI directly executable via `package.json` `bin` (including symlinked `bin` invocations), fix `npm run check` build-before-test ordering for clean Git checkouts, populate required `package.json` metadata (`description`, `license`, `repository`) while keeping `"private": true`, and ignore `.solopowers/` in `.gitignore`.

#### Tasks

**`src/cli.ts`, `package.json`, `.gitignore`, `test/operator-cli.test.mjs`**
- [ ] Establish meaningful RED before editing: add a test in `test/operator-cli.test.mjs` verifying `package.json` `bin` (`maps-reactive-crawler` -> `./dist/cli.js`), `description`, `license`, `repository`, `dist/cli.js` starting with `#!/usr/bin/env node`, and CLI execution when invoked via a symlink to `dist/cli.js` (fails before edits).
- [ ] Run focused check (`mise exec -- npm run build && mise exec -- node --test test/operator-cli.test.mjs`) and record RED output.
- [ ] Add `#!/usr/bin/env node` as line 1 of `src/cli.ts`, and update the entrypoint guard in `src/cli.ts` to resolve `process.argv[1]` with `realpathSync` before comparing against `import.meta.url` so symlinked `bin` calls execute.
- [ ] Update `package.json` to add `"description"`, `"license": "MIT"`, `"repository": "git+https://github.com/dtbndr/maps-reactive-crawler.git"`, `"bin": { "maps-reactive-crawler": "./dist/cli.js" }`, `chmodSync('dist/cli.js', 0o755)` in `build`, and reorder `"check"` to `"npm run typecheck && npm run build && npm test"` while keeping `"private": true`, `"files"`, `"exports"`, and `"engines"`. Do not regenerate `package-lock.json` for metadata-only edits.
- [ ] Add `.solopowers/` to `.gitignore` if not already ignored.
- [ ] Run `mise exec -- npm run check`, `mise exec -- npm pack --dry-run`, verify bare `mise exec -- node dist/cli.js` exits `1` with its missing-command diagnostic (do not add a help feature just to exit `0`), and verify the executable/symlinked `dist/cli.js` exits `0` on an offline synthetic fixture invocation (e.g. `location --fixture`).
- [ ] Commit Slice A changes only after implementation and verification pass.

#### Watch out
- Verify `tsc` preserves `#!/usr/bin/env node` at line 1 of `dist/cli.js` after `npm run build` and `dist/cli.js` has executable mode `0o755`.
- Ensure `npm pack --dry-run` contains only `dist/**/*.js`, `dist/**/*.d.ts`, `README.md`, `LICENSE`, and `package.json` — no `.env`, `*.db`/`*.sqlite`, `.solopowers/`, or scratch files.
- Keep `"private": true` untouched.

#### Verification
- `mise exec -- npm run check` (runs `typecheck`, then `build`, then `test`)
- `mise exec -- npm pack --dry-run`
- Negative check: `mise exec -- node dist/cli.js` exits `1` with missing-command diagnostic; positive check: executable/symlinked `dist/cli.js` exits `0` on an offline synthetic fixture invocation.

#### Carry-forward
- `package.json` metadata, `bin` entry (`maps-reactive-crawler`), `dist/cli.js` shebang, and `.gitignore` entry for `.solopowers/` are in place for Slice B audit and Slice C docs.

---

### Slice B: Offline release-readiness audit and P0/P1 fixes

**Goal**: Audit tracked files, fixtures, docs, git history/config, dependencies/licenses, and provider attribution/data restrictions offline; fix any evidenced P0/P1 findings and record any P2/P3 findings in `log.md`.

#### Tasks

**Repo-wide read-only audit + targeted P0/P1 fixes (if any)**
- [ ] Run offline secret/credential scan across tracked files (including already-tracked `.solopowers/wsd/` files without copying sensitive matches to `log.md` and without rewriting git history), fixtures, docs, `.env.example`, `.gitignore`, and git history (`git grep` / `rg` / `git log -S` or regex scan for API keys, tokens, private URLs, absolute home paths, emails).
- [ ] Audit `package.json` and `package-lock.json`: confirm zero runtime dependencies, `devDependencies` (`typescript`, `@types/node`) licenses, `LICENSE` (MIT), and `CODE_OF_CONDUCT.md`.
- [ ] Audit Nominatim and Bright Data attribution and collected-data restrictions across `src/` and `docs/` (confirm `attribution` is preserved in `location` output, direct API notice is displayed in `preview`, and docs do not claim redistribution rights). Record what the offline repository audit establishes separately from unresolved operator account/provider rights (`docs/milestones/03-provider-integrations.md`, `README.md`) and the remaining live-use gate; do not treat unresolved account rights as a blocker to the offline code release or as authorization for live use.
- [ ] If any evidenced P0/P1 finding is discovered, write a failing test/repro first (RED), apply the smallest safe fix, and re-verify. Record any P2/P3 findings in `log.md` for operator triage (do not create external GitHub issues without approval).
- [ ] Run `mise exec -- npm run check` and `mise exec -- npm pack --dry-run`, then commit any Slice B fixes (or note clean audit with no code changes needed).

#### Watch out
- Do NOT modify `.memory/`.
- Do NOT make live network/provider calls.
- Apply `docs/sdlc-priorities.md` strictly: do not invent P2/P3 hardening or add audit npm packages.

#### Verification
- `mise exec -- npm run check`
- `mise exec -- npm pack --dry-run`
- Recorded audit summary of secret scan, `package-lock.json` dependency/license check, and attribution/data-restriction check.

#### Carry-forward
- Confirmed clean offline audit (or P0/P1 fixes committed) and any P2/P3 notes ready for Slice C documentation alignment.

---

### Slice C: Final documentation pass

**Goal**: Update `README.md`, `CONTRIBUTING.md`, `SECURITY.md`, `docs/roadmap.md`, and `docs/milestones/04-release-readiness.md` so installation, CLI `bin` usage, `src/index.ts` library usage, caveats, and Milestone 4 status are accurate and internally consistent.

#### Tasks

**`README.md`, `CONTRIBUTING.md`, `SECURITY.md`, `docs/roadmap.md`, `docs/milestones/04-release-readiness.md`**
- [ ] Update `README.md`:
  - Reconcile the opening paragraph with the 2026-12-05 bounded one-cell live Nominatim + Bright Data run (`docs/research/bounded-live-discovery-observation.md`) while explicitly stating multi-cell live traversal, live recovery, and returned-place filtering remain unvalidated.
  - Finalize Git-only/local installation and `bin` CLI usage (`mise exec -- node dist/cli.js`, `./dist/cli.js`, or `npm link` -> `maps-reactive-crawler`; do not document `npx maps-reactive-crawler` for the `"private": true` checkout).
  - Make the documented offline `start`/`resume`/`status`/`export` example runnable from a clean checkout by providing a minimal inline synthetic `./fixture.json` (or pointing to a supplied fixture) and running the exact documented commands.
  - Add a concise TypeScript library usage snippet matching actual `src/index.ts` exports (`start`, `resume`, `status`, `exportResults`, `cancel`, geometry helpers).
  - Preserve all safety, coverage, attribution, and collected-data caveats.
- [ ] Review and update `CONTRIBUTING.md`, `SECURITY.md`, `docs/roadmap.md`, and `docs/milestones/04-release-readiness.md` for accuracy, Milestone 4 exit status, and consistent reporting/contribution guidance.
- [ ] Verify all relative markdown links in updated docs resolve to existing files/anchors.
- [ ] Run `mise exec -- npm run check` and `mise exec -- npm pack --dry-run`, then commit Slice C changes.

#### Watch out
- Every symbol name, CLI flag, and export in `README.md` must match `src/index.ts` and `src/cli.ts` exactly.
- Do not imply npm publication or live multi-cell readiness.

#### Verification
- `mise exec -- npm run check`
- `mise exec -- npm pack --dry-run`
- Markdown link verification across `README.md`, `CONTRIBUTING.md`, `SECURITY.md`, `docs/roadmap.md`, `docs/milestones/04-release-readiness.md`.

#### Carry-forward
- Workstream ready for operator review and separate Git-hosting/publication decision.
