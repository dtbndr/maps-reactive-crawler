# Release Readiness Workstream Log

Opt-ins: playback=off, external review=on

Isolation: branch — branch ws/release-readiness
Pre-flight: clean
Smoke: skipped (agent-verified)
Final review: clean (at f72fde9)
P2/P3:
- Slice A: P2: `src/cli.ts:251` `realpathSync(process.argv[1])` unguarded at module load if `argv[1]` is a non-existent path (`node -e` with synthetic arg); `src/index.ts` does not import `cli.ts`.
- Slice A: P3: `.gitignore:3` `.solopowers/` omits leading `/` used by adjacent `/.memory/` and `/.worktrees/`.
- Slice B: P2: 4 already-tracked historical log/report files (`.solopowers/wsd/location-input-live-acceptance/report-B1.md` and 3 evidence `red*.log` files under `docs/workstreams/2026-11-27-bright-data-discovery/evidence/`) contain local test-runner `file:///` stack traces (no credentials; history rewrite not warranted).
- Slice B: P3: `package-lock.json` root `license` field is `undefined` after Slice A added `license` to `package.json` (cosmetic; no effect on `npm ci`/`check`/`pack`).
- Slice B: P3: `src/location-terminal.ts:30` spawns `/usr/bin/python3 -I` inheriting `process.env` rather than `env: {}` like `src/terminal-prompt.ts:28` (`location` never uses `BRIGHT_DATA_API_KEY`).
- Slice B: P3: Git commit history metadata uses maintainer email address (history rewrite not warranted).
- Slice C: P3: `README.md:130` `### Provider CLI (Bright Data)` is nested under `## TypeScript library usage` instead of sitting at `##` level.
