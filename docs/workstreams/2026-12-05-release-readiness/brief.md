# Release Readiness Workstream Brief

**Date**: 2026-12-05
**Status**: Planned

## Why
Complete Milestone 4 offline release readiness for a reproducible v0.1.0 Git release: wire the CLI `bin` entry and package metadata, audit secrets/dependencies/licenses/attribution with P0/P1 fixes, and bring user-facing docs into alignment with implemented behavior and the 2026-12-05 bounded live observation.

## Happy path and acceptance boundary
- `package.json` exposes `"bin": { "maps-reactive-crawler": "./dist/cli.js" }`, `"description"`, `"license": "MIT"`, and `"repository"`, and `dist/cli.js` has `#!/usr/bin/env node` and executes cleanly.
- `mise exec -- npm pack --dry-run` includes only intended package files (`dist/**/*.js`, `dist/**/*.d.ts`, `README.md`, `LICENSE`) with zero secrets, checkpoints, or scratch artifacts.
- Offline secret, dependency/license, and Nominatim/Bright Data attribution & collected-data audits pass with any evidenced P0/P1 issues fixed and P2/P3 items logged.
- `README.md`, `CONTRIBUTING.md`, `SECURITY.md`, `docs/roadmap.md`, and `docs/milestones/04-release-readiness.md` accurately reflect Git-only v0.1.0 install/CLI/library usage and honest live-readiness boundaries.
- Boundary: no live/paid provider calls, no `git push`, no git tags, no npm publish, and no `.memory/` edits.

## Key decisions
- Keep `"private": true` for Git-only v0.1.0 — npm publication requires separate operator approval.
- Use `maps-reactive-crawler` as the sole `bin` name — matches package name and avoids short-alias collisions.
- Add `.solopowers/` to `.gitignore` — prevents accidental commits of local brainstorming/dispatch artifacts.
- Audit secrets/licenses with `git`, `rg`, and `package-lock.json` — zero new dev dependencies, keeping LCM minimal.
- Sequence into three sequential slices (A: packaging/bin, B: audit/fixes, C: docs) — keeps each reviewable and independently verifiable.

## Open questions
- Confirm `bin` name `maps-reactive-crawler` -> `./dist/cli.js` (no shorter alias like `mrc`).
- Confirm Git-only v0.1.0 scope (`"private": true` retained; no npm publication in this workstream).
- Confirm `package.json` metadata (`description`, `license: "MIT"`, `repository: "git+https://github.com/dtbndr/maps-reactive-crawler.git"`).

## Final smoke checks
- None

## Pointers
- Slices (agents only): [slices.md](slices.md)
- Log (agents only): [log.md](log.md)
