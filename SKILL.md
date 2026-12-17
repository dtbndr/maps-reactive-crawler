---
name: maps-reactive-crawler
description: Use when running, previewing, resuming, inspecting, canceling, or exporting bounded Google Maps reactive spatial crawls with local SQLite checkpoints in this repository.
---

# Maps Reactive Crawler

## Invocation

Run from a built local checkout using `mise exec -- node dist/cli.js <cmd>`, `./dist/cli.js <cmd>`, or `maps-reactive-crawler <cmd>` after `mise exec -- npm link`.

## Safe Workflow

1. **Resolve seed (optional):** Run `location` separately from `start`, or pass operator-supplied `--lat`/`--lon`.
   ```sh
   mise exec -- node dist/cli.js location --text "York" --country GB --endpoint URL --cache ./location-cache --user-agent "my-app/1.0" --json
   ```
   Pass `--select N` (1-based `index`) to select; offline, replace `--endpoint`/`--cache`/`--user-agent` with `--fixture PATH`. Preserve `attribution`; `location` never authorizes a crawl.

2. **Preview (read-only, zero credentials/network/mutations):**
   ```sh
   mise exec -- node dist/cli.js start --provider bright-data --account NAME --dataset gd_m8ebnr0q2qlklc02fz --keyword "coffee" --country GB --zoom 14 --limit-per-input 20 --checkpoint ./crawl.db --lat 53.9591 --lon -1.0815 --spacing-m 500 --radius-m 1000 --cells 3 --submissions 3 --active-ms 60000 --preview
   ```
   Use `--bbox SOUTH,NORTH,WEST,EAST` instead of `--radius-m N` (`--zoom` `0..21`, `--limit-per-input` `1..200`). Exits `0` with `kind: "preview"`, `invocation`, `estimate` (`$1.50/1,000` indicative, not a quote/cap), `notice` (direct API, MCP optional, operator owns billing/data rights, local abort does not cancel remote jobs), `authorization: "not-authorized"`, `wait` (`pollIntervalMs` included only with `--wait`), and `resume`/`gapWarning` on `resume`.

3. **Execute after explicit operator spend approval:** Set `BRIGHT_DATA_API_KEY` and replace `--preview` with `--confirm` (add `--wait` to poll within `--active-ms`; optional `--poll-interval-ms N`, `1..2147483647`, default `5000`, requires `--wait`).
   - `resume` accepts `--provider bright-data --account NAME --dataset gd_m8ebnr0q2qlklc02fz --checkpoint PATH [--cells N] [--submissions N] [--active-ms N] (--preview | --confirm) [--wait [--poll-interval-ms N]]` with strictly higher limits (omit `--keyword`, `--country`, `--zoom`, `--limit-per-input`). Raising `--cells` promotes `cells`-blocked neighbors FIFO when gates allow. `resume.recovery`: `"none"` (clean), `"known-snapshot"` (auto-recovers persisted `snapshot_id`, zero resend; crashed-interval ms not debited), or `"blocked"` (pre-ID/ambiguous crash; fails closed).
   - Execution emits `{ version: 1, command, status, reason, nextStep }`. On fail-closed reasons (`gap`, `unavailable`, `invalid-retry-after`, `unsupported-recovery`, `unsupported-submission-state`), stop and inspect locally—never auto-resend.

4. **Inspect, cancel, and export (offline, zero credentials):**
   - `status --checkpoint ./crawl.db`
   - `cancel --checkpoint ./crawl.db`
   - `export --checkpoint ./crawl.db [--inside-only] [--dedupe] [--format json|jsonl|csv]`
     - Default / `--format json` (`version: 2`): full JSON on `stdout`, empty `stderr`.
     - `--format jsonl` / `--format csv`: pure records on `stdout` (compact JSONL or RFC 4180 CSV with header always emitted) and one JSON `export_summary` on `stderr`:
       ```sh
       mise exec -- node dist/cli.js export --checkpoint ./crawl.db --inside-only --dedupe --format csv > ./places.csv 2> ./export-summary.json
       ```
       Inspect `export_summary` for `projection.counts`, `projection.dedupe` (`mode: "provider_place_id"`, `verifiedIdentity: false`), and `projection.caveats.hasPartialOrUnresolvedGaps`.

## Caveats and Validation Status

- `--dedupe` is unverified `provider_place_id` grouping (`verifiedIdentity: false`), not canonical place identity; `exhaustive: false` always holds.
- The 7 nullable fields (`address`, `url`, `category`, `rating`, `reviewsCount`, `phoneNumber`, `website`) are unverified discovery metadata, not completeness or data-rights grants.
- Live-validated: Nominatim + Bright Data (2026-12-05), 3-cell `--wait`/`resume`/export (2026-12-07), `v0.2.0` metadata + CSV `export_summary` (2026-12-07), `stdio` MCP parity (2026-12-15), `SIGKILL` fail-closed probe (2026-12-16). Known-`snapshot_id` auto-recovery is offline-tested only (live probes need approval); pre-ID/ambiguous crashes fail closed; detail enrichment deferred.
