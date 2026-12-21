---
name: maps-reactive-crawler
description: Use when running, previewing, resuming, enriching, harvesting, inspecting, canceling, or exporting bounded Google Maps reactive spatial crawls with local SQLite checkpoints in this repository.
---

# Maps Reactive Crawler

## Invocation

Run via `mise exec -- node dist/cli.js <cmd>`, `./dist/cli.js <cmd>`, or `maps-reactive-crawler <cmd>` (`npm link`).

## Safe Workflow

1. **Resolve seed (optional):** Run `location`, pass `--lat`/`--lon`, or `--location TEXT` on CLI `start` (provider or `--fixture`):
   ```sh
   mise exec -- node dist/cli.js location --text "York" --country GB --endpoint URL --cache ./location-cache --user-agent "app/1.0" --json
   ```
   Use `--select N` or `--fixture PATH` offline; preserve `attribution` (`location` never authorizes a crawl).
   - **Direct `start --location`:** Replaces `--lat`/`--lon` with `--location TEXT` + `--location-fixture` or `--location-endpoint`/`--location-cache`/`--location-user-agent` (optional `--location-select N`). Non-TTY ambiguity fails closed with attribution; TTY selects before preview + `READY`. `resolvedLocation` is display-only.
   - **MCP:** `preview_start` (`openWorldHint: false`) and `start_crawl` take coordinates only; compose `lookup_location` → `preview_start` → `start_crawl`.

2. **Preview (read-only; works without `BRIGHT_DATA_API_KEY`/`BRIGHT_DATA_SERP_ZONE`; zero spend/writes):**
   ```sh
   mise exec -- node dist/cli.js start --provider bright-data --account NAME --dataset gd_m8ebnr0q2qlklc02fz --keyword "coffee" --country GB --zoom 14 --limit-per-input 20 --checkpoint ./crawl.db --lat 53.9591 --lon -1.0815 --spacing-m 500 --radius-m 1000 --cells 3 --submissions 3 --active-ms 60000 --preview
   ```
   Or `--bbox S,N,W,E` (`--zoom` `0..21`, `--limit-per-input` `1..200`). Emits `kind: "preview"`, `estimate` (`$1.50/1,000` indicative), `authorization: "not-authorized"`, `wait` (`pollIntervalMs`, `maxWaitMs`), optional `resolvedLocation`, `resume`/`gapWarning`.

3. **Execute after approval:** Set `BRIGHT_DATA_API_KEY`; swap `--preview` for `--confirm` (optional `--wait`; `--poll-interval-ms`/`--max-wait-ms` require `--wait`).
   - **MCP wait slice:** `wait: true` defaults `maxWaitMs` to `90_000` ms (60 s host timeouts can hit 38–61 s submits). Expiry pauses with `observation-pending`/`retry-after-pending` or `wait-slice-reached`; continue via `resume_crawl`.
   - `resume` raises `--cells`/`--submissions`/`--active-ms` (higher `--cells` promotes `cells`-blocked neighbors FIFO). `resume.recovery`: `"none"`, `"known-snapshot"` (auto-recovers `snapshot_id`, zero resend), `"blocked"` (inspect `recoveryBlock`; fail closed).
   - Emits `{ version: 1, command, status, reason, nextStep }`. On fail-closed reasons (`gap`, `unavailable`, `invalid-retry-after`, `unsupported-recovery`, `unsupported-submission-state`), stop—never auto-resend.

4. **Enrich & harvest websites (optional):**
   - **CLI `enrich`:** Run free `enrich --checkpoint ./crawl.db --verify-http [--inside-only] [--max-places N] [--active-ms N]` first (no credentials/`--confirm`). Opt-in SERP (`--web-search`, `$1.50/1,000`): `--preview`, set `BRIGHT_DATA_SERP_ZONE` (`--serp-zone`), then `--confirm` after approval.
   - **MCP:** Run free `enrich_places` (`verifyHttp: true`), then host web search (`list_website_candidates` → search → `record_website_evidence`); keep SERP (`preview_enrich` → approval → `enrich_places` with `webSearch: true, confirm: true`) opt-in.
   - **Harvest (`$0` local HTTP):** Run `harvest --checkpoint ./crawl.db [--inside-only] [--max-places N] [--max-pages-per-site N] [--active-ms N] [--force]` or `harvest_websites` on `own_website` places to extract signals and clean page text (read via `get_website_pages`; never exported).
   - Crash-pending checkpoints allow read-only `export`/`export_results`; run `cancel`/`cancel_crawl` to abandon discovery and unlock enrichment/harvest.

5. **Inspect, cancel, export (offline):**
   - `status` | `cancel` | `export --checkpoint ./crawl.db [--inside-only] [--dedupe] [--format json|jsonl|csv]` (`jsonl`/`csv` write records to `stdout`, `export_summary` JSON to `stderr`):
     ```sh
     mise exec -- node dist/cli.js export --checkpoint ./crawl.db --inside-only --dedupe --format csv > ./places.csv 2> ./export-summary.json
     ```
     Check `export_summary`: `projection.counts`, `verifiedIdentity: false`, `hasPartialOrUnresolvedGaps`, `status.enrichment`, `status.harvest`.

## Caveats

- `--dedupe` is unverified `provider_place_id` grouping (`verifiedIdentity: false`); `exhaustive: false` always holds. Discovery/website/harvest fields are unverified.
- Pre-ID/ambiguous crashes stay fail-closed; paid `collect_by_url` is unimplemented.
