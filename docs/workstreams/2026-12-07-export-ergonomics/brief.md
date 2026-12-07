# Export Ergonomics Workstream Brief

**Date**: 2026-12-07
**Status**: Approved

## Why
Operators and CLI-capable AI apps currently hit a bare `export` default (`v1`) that drops `name` and all 7 discovery metadata fields, lacks `--inside-only` filtering and cross-cell deduplication, and offers no tabular or streaming output. Milestone 5 Workstream 2 drops legacy `v1` export, makes rich `json` the single default (`--format json | jsonl | csv`), and adds opt-in `--inside-only` and provider-`place_id` `--dedupe` with zero changes to core traversal or SQLite persistence.

## Happy path and acceptance boundary
- Legacy `v1` export is removed; `export` defaults to `json` (`--format json | jsonl | csv`, rejecting `v1`/`v2`/unknown), always includes `projection` (raw vs. filtered counts, dedupe metadata, non-exhaustive/gap caveats), and keeps `OperatorStatus` (`version: 1`) untouched.
- `--inside-only` filters strictly to `classification === 'inside'` across all formats (`json`, `jsonl`, `csv`), dropping empty `verifiedPlaces` groups and reporting raw vs. filtered counts.
- `--dedupe` groups post-filter observations by provider-reported `place_id` (`candidateId`), explicitly labeled `provider_place_id` (`verifiedIdentity: false`), with deterministic representative metadata merge and full per-cell provenance (`sourceCells`, `observationIds`, `observationCount`).
- `--format jsonl` and `--format csv` emit pure-record streams to `stdout` (compact JSONL lines or RFC 4180 CSV with header always emitted) and a JSON `export_summary` object (projection + status summary) to `stderr`, with truthful `README.md` and `docs/happy-path.md` updates.
- Boundary: excludes core traversal/SQLite/crash-recovery changes, Workstream 3 (`SKILL.md`, `v0.2.0` release/tagging), MCP server wrapper, paid place-detail enrichment, `#13`/`#14`/`#11`, and live/paid Bright Data calls.

## Key decisions
- Drop legacy `v1` export and make `json` the single default (`--format json | jsonl | csv`) while retaining `version: 2` on the JSON envelope and keeping `OperatorStatus` v1 untouched — eliminates an unreleased format split that hid `name` and metadata behind `--format v2` and removes permanent LCM burden.
- Always include `projection` on JSON exports and filter `--inside-only` (`classification === 'inside'`) before deduping — prevents `outside`/`unverified` provenance from leaking into filtered groups and keeps raw vs. filtered counts exact.
- Expose boolean `--dedupe` as `provider_place_id` grouping (`verifiedIdentity: false`) replacing `verifiedPlaces`/`unverifiedObservations` on deduped JSON with `providerPlaceIdGroups` — avoids doubling AI token volume while honestly signaling unverified provider identity.
- Emit pure-record `jsonl`/`csv` on `stdout` and JSON `export_summary` on `stderr` — keeps `stdout` directly consumable by `jq`, `pandas`, and RFC 4180 CSV parsers while preserving counts and gap caveats on `stderr`.
- Validate CLI `export` flags strictly (reject duplicates, boolean flag values, and unsupported formats including `v1`/`v2`) and update `PROVIDER_NEXT_STEPS`, `README.md`, and `docs/happy-path.md` — fails closed on bad invocations and keeps agent/operator guidance accurate.

## Open questions
- None

## Final smoke checks
- None

## Pointers
- Slices (agents only): [slices.md](slices.md)
- Log (agents only): [log.md](log.md)
