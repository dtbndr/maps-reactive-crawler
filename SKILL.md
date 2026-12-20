---
name: maps-reactive-crawler
description: Use when running, previewing, resuming, enriching, inspecting, canceling, or exporting bounded Google Maps reactive spatial crawls with local SQLite checkpoints in this repository.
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
   - **Direct `start --location`:** Replaces `--lat`/`--lon` with `--location TEXT`, `--location-fixture PATH` or `--location-endpoint URL --location-cache DIR --location-user-agent STRING`, optional `--location-select N`. Ambiguity fails closed in non-TTY with attribution and `--location-select N`; TTY provider `start` selects before preview + `READY`. `resolvedLocation` is display-only.
   - **MCP:** `preview_start` (`openWorldHint: false`) and `start_crawl` stay coordinates-only (`lat`/`lon`); compose `lookup_location` → `preview_start` → `start_crawl`.

2. **Preview (read-only, zero provider spend/checkpoint writes):**
   ```sh
   mise exec -- node dist/cli.js start --provider bright-data --account NAME --dataset gd_m8ebnr0q2qlklc02fz --keyword "coffee" --country GB --zoom 14 --limit-per-input 20 --checkpoint ./crawl.db --lat 53.9591 --lon -1.0815 --spacing-m 500 --radius-m 1000 --cells 3 --submissions 3 --active-ms 60000 --preview
   ```
   Or `--bbox S,N,W,E` (`--zoom` `0..21`, `--limit-per-input` `1..200`). Emits `kind: "preview"`, `estimate` (`$1.50/1,000` indicative), `authorization: "not-authorized"`, `wait` (`pollIntervalMs`), optional `resolvedLocation`, and `resume`/`gapWarning` on `resume`.

3. **Execute after explicit operator approval:** Set `BRIGHT_DATA_API_KEY`; replace `--preview` with `--confirm` (optional `--wait`, `--poll-interval-ms N`).
   - `resume` takes strictly higher `--cells`/`--submissions`/`--active-ms`. Raising `--cells` promotes `cells`-blocked neighbors FIFO when gates allow. `resume.recovery`: `"none"`, `"known-snapshot"` (auto-recovers persisted `snapshot_id`, zero resend), or `"blocked"` (pre-ID/ambiguous crash; fails closed).
   - Emits `{ version: 1, command, status, reason, nextStep }`. On fail-closed reasons (`gap`, `unavailable`, `invalid-retry-after`, `unsupported-recovery`, `unsupported-submission-state`), stop and inspect locally—never auto-resend.

4. **Enrich websites (optional):**
   - **CLI `enrich`:** Run free local HTTP checks first: `enrich --checkpoint ./crawl.db --verify-http [--inside-only] [--max-places N] [--active-ms N]` (no credentials/`--confirm`). For opt-in paid Bright Data SERP (`--web-search`, `$1.50/1,000`), set `BRIGHT_DATA_SERP_ZONE` (or `--serp-zone NAME`), run `--preview`, then `--confirm` after approval.
   - **Chat-app / MCP default:** Run free local `enrich_places` (`verifyHttp: true`), then default to the host chat app's built-in web search (`list_website_candidates` → host web search → `record_website_evidence`). Keep Bright Data SERP (`preview_enrich` → approval → `enrich_places` with `webSearch: true, confirm: true`) as opt-in fallback for unattended batches or explicit operator request.

5. **Inspect, cancel, export (offline):**
   - `status --checkpoint ./crawl.db` | `cancel --checkpoint ./crawl.db`
   - `export --checkpoint ./crawl.db [--inside-only] [--dedupe] [--format json|jsonl|csv]` (`json` on `stdout`, empty `stderr`; `jsonl`/`csv` emit records on `stdout` and `export_summary` JSON on `stderr`):
     ```sh
     mise exec -- node dist/cli.js export --checkpoint ./crawl.db --inside-only --dedupe --format csv > ./places.csv 2> ./export-summary.json
     ```
     Check `export_summary` for `projection.counts`, `verifiedIdentity: false`, `hasPartialOrUnresolvedGaps`, `status.enrichment`.

## Caveats

- `--dedupe` is unverified `provider_place_id` grouping (`verifiedIdentity: false`); `exhaustive: false` always holds. Discovery detail and website fields are unverified.
- Pre-ID/ambiguous crashes stay fail-closed; paid `collect_by_url` detail lookup remains unimplemented.
