# Discovery Metadata and AI-Usability Workstream Brief

**Date**: 2026-12-07
**Status**: Approved

## Why
Bright Data discovery records already include rich place metadata that `mapResultsResponse` currently drops, forcing operators and CLI-capable AI apps to work with bare names and coordinates. Milestone 5 Workstream 1 retains those 7 optional fields through SQLite and `v2` export with zero extra paid calls, fixes `#15` and `#16`, and adds concise fail-closed `nextStep` diagnostics.

## Happy path and acceptance boundary
- `mapResultsResponse` extracts 7 optional top-level fields (`address`, `url`, `category`, `rating`, `reviewsCount`, `phoneNumber`, `website`) best-effort without dropping candidates or marking cells incomplete.
- Both inline HTTP `200` and async HTTP `202`→retrieve persist these fields into SQLite (backward-compatible with `v0.1.0` checkpoints) and project them as flat nullable fields in `export --format v2` while leaving `v1` export and `v2` `fieldStatus` unchanged.
- Provider `start` with blank `--keyword`/`--country` or invalid `--zoom`/`--limit-per-input` fails closed with `Invalid effective invocation` (`#15`), and `--wait` exits with `observation-pending` without sleeping when `maxObservations` is already exhausted (`#16`).
- Provider CLI `start`/`resume` output includes deterministic, secret-free `nextStep` guidance while keeping `OperatorStatus` v1 and fail-closed crash recovery unchanged, and docs stay truthful.
- Boundary: excludes Workstream 2 (`--inside-only`, `--dedupe`, CSV/JSONL), Workstream 3 (`SKILL.md`, `v0.2.0` release), automated remote-job reconciliation, paid detail enrichment, nested `business_details` parsing, and live/paid calls.

## Key decisions
- Extract 7 top-level Bright Data discovery fields only (no `business_details` parsing) — aggregate inspection of 14,474 archived records showed 100% 1-to-1 top-level correspondence with zero nested-only gain.
- Best-effort optional field extraction on `Candidate` — malformed or absent optional fields are omitted rather than dropping valid candidates or triggering `incomplete = true`.
- Extend `v2` `Occurrence` with 7 flat nullable properties while keeping `v1` export and `v2` `fieldStatus` unchanged — preserves backward compatibility, avoids redundant flags, and fits Workstream 2 tabular export cleanly.
- Validate `v0.1.0`-compatible optional fields on SQLite load via shared inline/async mapping helper — prevents path drift while failing closed on corrupt persisted metadata.
- Preview provider `start` inputs before `validateProviderBinding` (`#15`) — surfaces `Invalid effective invocation` for CLI errors while keeping `Corrupt state: invalid operator binding` for stored checkpoints and `resume`.
- Check `maxObservations` exhaustion before `retryReady` in `--wait` mode (`#16`) — avoids pointless `Retry-After` sleep and `activeTime` debit while preserving persisted retry state for `resume`.
- Keep fail-closed crash recovery and `OperatorStatus` v1 untouched, adding `nextStep` to provider CLI output only — guides AI agents safely without new state machines or breaking inspection contracts.
- Update `README.md`, `docs/happy-path.md`, and `docs/research/legacy-reactive-crawl.md` truthfully — documents nullable `v2` metadata, `nextStep`, and aggregate-only structural counts without overclaiming.

## Open questions
- None

## Final smoke checks
- None

## Pointers
- Slices (agents only): [slices.md](slices.md)
- Log (agents only): [log.md](log.md)
