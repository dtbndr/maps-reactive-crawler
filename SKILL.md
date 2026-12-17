---
name: maps-reactive-crawler
description: Use when running, previewing, resuming, inspecting, canceling, or exporting bounded Google Maps reactive spatial crawls with local SQLite checkpoints in this repository.
---

# Maps Reactive Crawler

## Invocation

Run via `mise exec -- node dist/cli.js <cmd>`, `./dist/cli.js <cmd>`, or `maps-reactive-crawler <cmd>` after `mise exec -- npm link`.

## Safe Workflow

1. **Resolve seed (optional):** Run `location`, pass `--lat`/`--lon`, or pass `--location TEXT` on CLI `start` (provider or offline `--fixture`):
   ```sh
   mise exec -- node dist/cli.js location --text "York" --country GB --endpoint URL --cache ./location-cache --user-agent "my-app/1.0" --json
   ```
   Use `--select N` or `--fixture PATH` offline. Preserve `attribution`; `location` never authorizes a crawl.
   - **Direct `start --location`:** Replaces `--lat`/`--lon` with `--location TEXT`, `--location-fixture PATH` or `--location-endpoint URL --location-cache DIR --location-user-agent STRING`, and optional `--location-select N` (`--country` required with `--location` on offline `start`, rejected without; `--location*` rejected on other commands). Ambiguous matches fail closed in non-TTY (`--preview`, `--confirm`, piped stdin, offline `start`) with attribution and `--location-select N`; TTY provider `start` selects before preview + `READY`. `resolvedLocation` is display-only (never persisted to checkpoints/`export`).
   - **MCP:** `preview_start` (`openWorldHint: false`) and `start_crawl` stay coordinates-only (`lat`/`lon`); compose `lookup_location` → `preview_start` → `start_crawl`.

2. **Preview (read-only, zero provider spend/checkpoint writes):**
   ```sh
   mise exec -- node dist/cli.js start --provider bright-data --account NAME --dataset gd_m8ebnr0q2qlklc02fz --keyword "coffee" --country GB --zoom 14 --limit-per-input 20 --checkpoint ./crawl.db --lat 53.9591 --lon -1.0815 --spacing-m 500 --radius-m 1000 --cells 3 --submissions 3 --active-ms 60000 --preview
   ```
   Or `--bbox SOUTH,NORTH,WEST,EAST` (`--zoom` `0..21`, `--limit-per-input` `1..200`). Coordinate-only `--preview` uses zero credentials/network/disk; `--preview --location` resolves via fixture or Nominatim + `--location-cache` (warming cache for `--confirm`) with zero Bright Data reads/calls/writes. Emits `kind: "preview"`, `invocation`, `estimate` (`$1.50/1,000` indicative), `notice`, `authorization: "not-authorized"`, `wait` (`pollIntervalMs` with `--wait`), optional `resolvedLocation`, and `resume`/`gapWarning` on `resume`.

3. **Execute after explicit operator approval:** Set `BRIGHT_DATA_API_KEY`; replace `--preview` with `--confirm` (optional `--wait`, `--poll-interval-ms N` `1..2147483647`, default `5000`).
   - `resume` takes `--provider bright-data --account NAME --dataset gd_m8ebnr0q2qlklc02fz --checkpoint PATH [--cells N] [--submissions N] [--active-ms N] (--preview | --confirm) [--wait [--poll-interval-ms N]]` with strictly higher limits. Raising `--cells` promotes `cells`-blocked neighbors FIFO when gates allow. `resume.recovery`: `"none"`, `"known-snapshot"` (auto-recovers persisted `snapshot_id`, zero resend), or `"blocked"` (pre-ID/ambiguous crash; fails closed).
   - Emits `{ version: 1, command, status, reason, nextStep }`. On fail-closed reasons (`gap`, `unavailable`, `invalid-retry-after`, `unsupported-recovery`, `unsupported-submission-state`), stop and inspect locally—never auto-resend.

4. **Inspect, cancel, export (offline):**
   - `status --checkpoint ./crawl.db` | `cancel --checkpoint ./crawl.db`
   - `export --checkpoint ./crawl.db [--inside-only] [--dedupe] [--format json|jsonl|csv]`
     - `--format json` (`version: 2`): JSON on `stdout`, empty `stderr`.
     - `--format jsonl|csv`: pure records on `stdout`, `export_summary` JSON on `stderr`:
       ```sh
       mise exec -- node dist/cli.js export --checkpoint ./crawl.db --inside-only --dedupe --format csv > ./places.csv 2> ./export-summary.json
       ```
       Inspect `export_summary` for `projection.counts`, `verifiedIdentity: false`, `hasPartialOrUnresolvedGaps`.

## Caveats

- `--dedupe` is unverified `provider_place_id` grouping (`verifiedIdentity: false`); `exhaustive: false` always holds. The 7 nullable discovery fields are unverified.
- Live-validated: Nominatim+Bright Data (2026-12-05), 3-cell `--wait`/`resume`/export (2026-12-07), `v0.2.0` metadata+CSV (2026-12-07), `stdio` MCP (2026-12-15), pre-ID `SIGKILL` (2026-12-16), `start --location`, known-`snapshot_id` recovery, and `--cells` promotion (2026-12-17). Pre-ID/ambiguous crashes stay fail-closed; detail enrichment deferred.
