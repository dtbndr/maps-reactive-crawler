# Agent CLI Ergonomics Workstream Brief

**Date**: 2026-12-05
**Status**: Approved

## Why
Milestone 3 proved one bounded live run, but the CLI still needs a ~4 KB `--evidence` JSON that repeats the whole invocation, TTY-only prompts for `location` and provider runs, and manual re-runs across `Retry-After` and polling. This makes the CLI usable by an AI agent acting for the operator, without weakening fail-closed approval for direct terminal use.

## Happy path and acceptance boundary
- Provider `start`/`resume` need no `--evidence` (only `--account`, `--dataset`); `--preview` prints deterministic JSON with an indicative cost estimate, exit 0, with zero credential read, network call or checkpoint write.
- `--confirm` runs a provider `start`/`resume` without a TTY after preview; with neither flag the interactive TTY `yes` prompt stays the default and non-TTY fails closed.
- `location` on non-TTY or `--json` prints numbered candidates plus attribution and never selects; `--select N` emits the chosen coordinate; interactive TTY selection stays default.
- Optional `--wait` sleeps through numeric `Retry-After` and polls `starting`/`running` within `--active-ms` and observation limits; default stays single-step.
- README, happy-path and roadmap reflect the workflow; deferred P2 UX items are filed as labeled GitHub issues.
- Boundary: synthetic tests only (no live or paid calls); no `--location` on `start`, no `--poll-interval-ms`, offline `--fixture` CLI unchanged, no multi-cell live validation.

## Key decisions
- Remove `--evidence`; preview computes an indicative estimate from the observed $1.50/1k rate and remaining submissions x limit-per-input — removes the 4 KB boilerplate while keeping direct-API notice and not-a-quote disclaimer.
- `--preview` and `--confirm` are mutually exclusive provider flags; TTY prompt remains default — gives agents a two-step contract without PTY hacks and stays fail-closed.
- `--confirm` is an explicit caller assertion of operator approval, not CLI-enforced binding to a prior `--preview` — keeps LCM low with no approval ledger; the caller/agent must pass the invocation the operator approved, and TTY stays fail-closed by default.
- `location` never auto-selects; JSON lists 1-based candidates and always carries attribution — prevents silent disambiguation and keeps OSM attribution.
- `--wait` sleeps only through a valid numeric `Retry-After` or `starting`/`running`, capped by active time and max observations, with no open active interval while sleeping — fails closed on gaps, 429, invalid retry, failed or canceled.
- Defer `--location` on `start` and a poll-interval flag as P2 issues — keeps CLI surface and LCM small.

## Open questions
- None

## Final smoke checks
- None

## Pointers
- Slices (agents only): [slices.md](slices.md)
- Log (agents only): [log.md](log.md)
