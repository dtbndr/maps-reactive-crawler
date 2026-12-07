# Agent Skill and v0.2.0 Release Readiness Workstream Brief

**Date**: 2026-12-07
**Status**: Approved

## Why
Complete Milestone 5 (`v0.2.0`) by adding a reusable `SKILL.md` that teaches CLI-capable AI apps the safe crawl-and-export workflow, and by verifying `v0.2.0` offline packaging, release audit, and documentation alignment. The operator gets a verified, truthful `v0.2.0` local/Git release candidate with an optional operator-gated bounded live smoke check before tagging.

## Happy path and acceptance boundary
- Repo root `SKILL.md` (`name: maps-reactive-crawler`) encodes the safe AI-app workflow, `stderr` `export_summary` capture alongside `stdout` CSV/JSONL redirection, and strictly truthful caveats, verified by `test/skill.test.mjs` and a lightweight offline RED->GREEN agent-behavior check.
- `package.json` and `package-lock.json` are bumped to `0.2.0` (`"private": true` preserved), `"SKILL.md"` is included in `package.json` `files`, `mise exec -- npm run check` and `mise exec -- npm pack --dry-run` are clean, and the zero-dependency offline secret/dependency/license/attribution audit passes.
- `README.md`, `docs/happy-path.md` (as needed for consistency), `docs/roadmap.md`, and `docs/milestones/05-ai-app-usability.md` accurately align with `v0.2.0` and live-validation boundaries.
- Boundary: excludes core traversal (`src/traversal.ts`), SQLite persistence (`src/durable-state.ts`), crash-recovery changes, MCP server wrapper, paid place-detail enrichment, `#13`/`#14`/`#11` and other deferred P2/P3 backlog issues, `CLAUDE.md`/`AGENTS.md`, `.memory/` edits, paid calls during slices, `git push`, git tags, and npm publication.

## Key decisions
- Place the reusable Agent Skill at repo root `SKILL.md` (`name: maps-reactive-crawler`) and include `"SKILL.md"` in `package.json` `files` — matches single-skill repo layout and Milestone 5 without duplicate files or tarball drift.
- Include one optional operator-gated 1-cell bounded live Bright Data smoke check in `Final smoke checks` — observes `v0.2.0` discovery metadata and filtered/deduped export on a fresh live checkpoint while keeping slices 100% offline.
- Sequence into two slices (`Slice A`: `SKILL.md` + verification, `Slice B`: `v0.2.0` packaging, offline audit, and docs) — separates independent contracts with clean file ownership and avoids unnecessary ceremony.
- Verify `SKILL.md` with offline `test/skill.test.mjs` plus one lightweight read-only subagent RED->GREEN behavior check — meets `authoring-skills` discipline without adding dependencies or an eval harness.
- Bump `package.json` and `package-lock.json` to `0.2.0` while keeping `"private": true` and Git-only local checkout distribution — keeps `npm ci` reproducible while npm publication remains separately gated.
- Run the offline release audit with `git`, `rg`, `package-lock.json`, `npm pack --dry-run`, and Node built-ins — zero new dev dependencies, keeping LCM minimal.
- Keep core traversal, SQLite persistence, crash recovery, `CLAUDE.md`/`AGENTS.md`, `.memory/`, and post-`v0.2.0` items (`#13`/`#14`/`#11`, MCP wrapper, paid place-detail enrichment) out of scope — preserves Milestone 5 focus.

## Open questions
- None

## Final smoke checks
- Optional operator-authorized 1-cell bounded live Bright Data smoke check (`--submissions 1 --limit-per-input 10 --wait`, indicative max `$0.015` USD at `$1.50/1,000` reference rate; requires explicit operator approval after inspecting `--preview` before any paid call) followed by local `export --inside-only --dedupe --format csv` and `stderr` `export_summary` inspection to observe `v0.2.0` discovery metadata and filtered/deduped output on a live checkpoint before owner acceptance/tagging of `v0.2.0`.

## Pointers
- Slices (agents only): [slices.md](slices.md)
- Log (agents only): [log.md](log.md)
