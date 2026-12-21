# Maps Reactive Crawler

An early-stage, MIT-licensed, operator-run Google Maps spatial crawler (`v0.7.0`) built as a TypeScript library, CLI, Agent Skill, and local `stdio` MCP server with SQLite checkpoints. A crawl starts from one operator-supplied coordinate or resolved location and reactively expands to neighboring cells based on results, within explicit geographic and work limits.

**Contents**

- [Status and boundaries](#status-and-boundaries)
- [Installation and setup](#installation-and-setup)
- [Quick start (offline synthetic CLI)](#quick-start-offline-synthetic-cli)
- [Provider CLI (Bright Data)](#provider-cli-bright-data)
- [Standalone location selection](#standalone-location-selection)
- [Website enrichment (`enrich`)](#website-enrichment-enrich)
- [Website harvesting (`harvest`)](#website-harvesting-harvest)
- [Result export](#result-export)
- [Agent Skill](#agent-skill)
- [Local MCP server (stdio)](#local-mcp-server-stdio)
- [TypeScript library usage](#typescript-library-usage)
- [Contributing and license](#contributing-and-license)

---

## Status and boundaries

> [!IMPORTANT]
> - **Coverage is heuristic, not exhaustive.** Returned places may fall outside the requested area.
> - **Operator-owned provider usage:** You supply your own Bright Data API key and own all credentials, billing, and collected-data rights. Discovery does not establish usage or redistribution rights.
> - **Approval-gated paid calls:** Real provider runs may incur charges and require explicit operator approval. All automated tests are offline and synthetic.

### Implemented & offline fixture-tested

- Bounded spatial traversal core (`radius`, `bbox`, or GeoJSON `Polygon`/`MultiPolygon` containment plus independent `cells`, `submissions`, and `activeTime` limits), including gate-respecting FIFO promotion of strictly `cells`-blocked neighbors when `--cells` is raised on `resume`.
- SQLite durable recovery and synthetic result-identity tracking across fresh-process restarts.
- Fixture-backed offline CLI and guarded direct-provider Bright Data discovery CLI (`--preview`, `--confirm`, `--wait`, optional `--poll-interval-ms` and `--max-wait-ms`, interactive TTY confirmation), including direct `--location` resolution on CLI `start` and known-`snapshot_id` post-crash auto-recovery on `resume` (`resume.recovery` preview indicator: `none` / `known-snapshot` / `blocked` with structured `resume.recoveryBlock` diagnostics when blocked, continuation within previewed limits, zero resend of acknowledged attempts; both bounded live-validated 2026-12-17).
- Standalone location selection (`--fixture` or explicitly configured Nominatim-compatible endpoint).
- Discovery metadata extraction (7 core discovery fields plus 11 curated discovery detail fields captured free during `discover_by_location`) and tabular export (`json`, `jsonl`, `csv`, `--inside-only`, `--dedupe`).
- Website ascertainment and enrichment (`enrich` CLI with free direct local HTTP verification `--verify-http` and opt-in paid Bright Data SERP `--web-search`, canonical 5-state `websiteStatus` + `websiteEvidenceSource` model, plus host-assisted candidate listing and evidence recording).
- Website subpage and signal harvesting (`harvest` CLI and `harvestCheckpoint` / `getWebsitePages` library helpers: free direct local HTTP fetching of the homepage plus top scored 1-hop same-origin subpages for verified `own_website` places with per-hop SSRF guard, structured business signal extraction for emails/phones/socials/JSON-LD/tech fingerprints, and bounded SQLite `cleanText` served on demand via `get_website_pages`).
- Repo-root Agent Skill ([SKILL.md](SKILL.md)) and thin local `stdio` MCP server (`maps-reactive-crawler-mcp` / `dist/mcp.js`, 14 tools; single allowlisted MIT runtime dependency `node-html-parser`).

### Not yet implemented / unvalidated

- Automatic recovery for pre-ID crashes and all ambiguous/paused/blocked interrupted states (intentionally kept strictly fail-closed: `resume.recovery: "blocked"`).
- Paid `collect_by_url` live detail lookup.
- Complete end-to-end production crawler validation.
- Synthetic fixture identity tests do **not** establish live-provider identity, retry, billing, lookup, or cancellation contracts.

### Bounded live validations

| Date | Scope validated |
| --- | --- |
| 2026-12-05 | 1-cell Nominatim + Bright Data discovery |
| 2026-12-07 | 3-cell Bright Data reactive expansion, inline `200` and async `202`/`Retry-After` `--wait` polling, live `resume`, and `v0.1.0` export |
| 2026-12-07 | 1-cell `v0.2.0` smoke observing the 7 discovery metadata fields and `export --inside-only --dedupe --format csv` with `stderr` `export_summary` |
| 2026-12-15 | Local `stdio` MCP end-to-end multi-cell runs (`wait: true` and `wait: false`), `--inside-only`/`--dedupe` `csv`/`jsonl` export, and CLI parity (plus 2026-12-14 read-only `preview_start` chat-app smoke check) |
| 2026-12-16 | 1-cell `SIGKILL` mid-flight fail-closed crash probe confirming SQLite integrity and zero duplicate resend on `resume --confirm` |
| 2026-12-17 | 1-cell direct `start --location` with live Nominatim ambiguity fail-closed, warm `--location-cache` `--preview` → `--confirm`, `--wait --poll-interval-ms`, and `export --inside-only --dedupe --format csv` |
| 2026-12-17 | 2-cell `SIGKILL` known-`snapshot_id` post-crash auto-recovery (`resume.recovery: "known-snapshot"`, zero resend, no retroactive downtime debit) and gate-respecting FIFO `resume --cells` promotion with `--wait --poll-interval-ms` |
| 2026-12-20 | Bounded Bright Data SERP `--web-search` live probe (empty-env `--preview`, non-TTY fail-closed check, combined `--verify-http --web-search --confirm --max-places 3` + 1-place live `--web-search` against a real `discover_by_location` snapshot, repeat-preview idempotency, and CSV export) |
| 2026-12-20 | Bounded `$0`-Bright-Data-spend local `stdio` MCP enrichment chat-app probe over `dist/mcp.js` (12 tools, empty-env `preview_enrich`, blocked `enrich_places(webSearch: true)`, live `enrich_places(verifyHttp: true)`, `list_website_candidates` → host web search → `record_website_evidence` with default live `verifyHttp: true`, `crawl_status`, `export_results`, and settled idempotency) |
| 2026-12-20 | Claude Desktop `v0.5.1` local `stdio` MCP dogfooding probe (`$0` `preview_start` echoing default `maxWaitMs: 90000`, blocked `preview_resume` `recoveryBlock` diagnostics on a pre-ID crash, `openForEnrichment` hint + `cancel_crawl` enrichment unlock; plus a 2-cell bounded live crawl exercising `wait-slice-reached` between cells, `observation-pending` at the 90 s slice, zero-resend `resume_crawl` completion, and `insideOnly`/`dedupe` CSV export) |
| 2026-12-21 | Bounded `$0`-spend live `harvest --max-places 3` probe on a simulated `v0.5.1` SQLite checkpoint (Stage 1 `enrich --verify-http`, `12/12` live HTTPS pages `ok` across 2 verified UK sites, idempotent repeat `harvest`, CSV/JSONL export without `cleanText` leakage, and 14-tool `stdio` MCP `crawl_status` + `get_website_pages`) |
| 2026-12-21 | Claude Desktop `v0.6.0` `$0`-spend live harvest dogfooding probe on a pre-`v0.5.1` (`v0.5.0`) checkpoint (`11/11` inside `own_website` places harvested in ~44 s, `0%` WAF blocking, `38/40` pages `ok`; identified empty-body script-driven `js_shell` classifier gap fixed in `v0.7.0`) |
| 2026-12-21 | Bounded `$0`-spend live Nominatim CLI smoke and Claude Desktop `v0.7.0` MCP polygon boundary dogfooding probe (`York, GB`: default `polygon_geojson=1&polygon_threshold=0.001` returning 161-vertex `Polygon` + `areaSummary` `271.09 km²` / `68` estimated grid cells, per-candidate point fallback, verbatim `Seed outside polygon` fail-closed guard, `includeBoundary: false` cache isolation, and `polygonThreshold: 0.005` ~39-point tolerance tuning) |

---

## Installation and setup

> [!NOTE]
> `v0.7.0` is packaged for local/Git checkout use only (`"private": true` in [package.json](package.json); not published to npm—do not run `npx maps-reactive-crawler`).

Install [mise](https://mise.jdx.dev/) (`mise.toml` pins Node `26.13.1`, `engines.node: ">=26 <27"`), then install and verify:

```sh
mise trust
mise install
mise exec -- npm ci
mise exec -- npm run check
```

`npm run check` runs `npm run typecheck && npm run build && npm test`, compiling `dist/` and marking `dist/cli.js` and `dist/mcp.js` executable (`0o755`). All automated tests are offline and require no Bright Data credentials.

### Invoking the CLI and MCP binaries

After building, invoke the CLI via any of:

- `mise exec -- node dist/cli.js <command> ...`
- `./dist/cli.js <command> ...` *(when Node 26 is active on `PATH`, e.g., via mise shell activation)*
- `mise exec -- npm link`, then `maps-reactive-crawler <command> ...` *(also exposes `maps-reactive-crawler-mcp` locally)*

---

## Quick start (offline synthetic CLI)

Run a complete offline `start` → `status` → `resume` → `export` loop against a local synthetic fixture (no provider or geocoder calls):

<details>
<summary>Create sample <code>./fixture.json</code> (click to expand)</summary>

```sh
cat <<'EOF' > ./fixture.json
{
  "version": 1,
  "discoveries": {
    "work:0,0": { "id": "obs-0-0", "observationId": "obs-0-0" },
    "work:0,1": { "id": "obs-0-1", "observationId": "obs-0-1" },
    "work:0,-1": { "id": "obs-0--1", "observationId": "obs-0--1" },
    "work:1,0": { "id": "obs-1-0", "observationId": "obs-1-0" },
    "work:-1,0": { "id": "obs--1-0", "observationId": "obs--1-0" }
  },
  "observations": {
    "obs-0-0": {
      "elapsed": 10,
      "result": {
        "status": "success",
        "candidates": [
          {
            "id": "fixture-place-1",
            "coordinate": { "latitude": 37.77, "longitude": -122.42 },
            "verifiedCanonicalKey": "place-key-1"
          }
        ]
      }
    },
    "obs-0-1": { "elapsed": 5, "result": { "status": "empty" } },
    "obs-0--1": { "elapsed": 5, "result": { "status": "empty" } },
    "obs-1-0": { "elapsed": 5, "result": { "status": "empty" } },
    "obs--1-0": { "elapsed": 5, "result": { "status": "empty" } }
  }
}
EOF
```

</details>

```sh
mise exec -- node dist/cli.js start \
  --checkpoint ./crawl.db \
  --fixture ./fixture.json \
  --lat 37.77 --lon -122.42 \
  --spacing-m 500 --radius-m 550 \
  --cells 5 --submissions 1 --active-ms 60000

mise exec -- node dist/cli.js status --checkpoint ./crawl.db

mise exec -- node dist/cli.js resume \
  --checkpoint ./crawl.db \
  --fixture ./fixture.json \
  --submissions 5

mise exec -- node dist/cli.js export --checkpoint ./crawl.db
mise exec -- node dist/cli.js export --checkpoint ./crawl.db --inside-only --dedupe --format csv
```

### Offline CLI rules & caveats

- **`start`** requires `--checkpoint`, `--fixture`, either `--lat` + `--lon` or `--location TEXT --country CODE` (with `--location-fixture PATH` or `--location-endpoint URL --location-cache DIR --location-user-agent STRING`, optional `--location-select N`, `--no-boundary`, `--polygon-threshold`), `--spacing-m`, an area specification (`--radius-m`, `--bbox SOUTH,NORTH,WEST,EAST`, `--polygon-file PATH`, or `--polygon-json JSON`; optional when `--location` provides a candidate boundary unless `--no-boundary` is set), and independent `--cells`, `--submissions`, and `--active-ms` limits. `--location*` is mutually exclusive with `--lat`/`--lon`; `--country` is rejected on offline `--fixture` `start` when `--location` is absent. Ambiguous offline `--location` matches always fail closed with attribution, numbered candidates, and `--location-select N` guidance; resolved metadata (`resolvedLocation`) is emitted only on `stderr` `preflight` JSON and is never persisted to SQLite checkpoints or `export`.
- **`resume`** requires the same `--fixture` and only accepts strictly increased `--cells`, `--submissions`, or `--active-ms` limits; it does not change geometry and rejects `--location*` flags.
- **`status`**, **`export`**, and **`cancel --checkpoint ./crawl.db`** inspect or cancel an existing checkpoint.
- In `status`, `cells` indicates neighbors were blocked during expansion (not necessarily that the cell cap was hit). Raising `--cells` on `resume` promotes strictly `cells`-blocked neighbors FIFO when gates allow (out-of-area, already-admitted, or fail-closed states are never promoted).
- Export preserves source provenance and separates unverified observations from fixture-verified identity groups. Keep fixture and checkpoint files local and synthetic.

---

## Provider CLI (Bright Data)

Provider `start` and `resume` use the direct Bright Data API (Bright Data MCP is optional; direct API use is permitted with notice, shown in every preview).

- Set `BRIGHT_DATA_API_KEY` in the process environment for execution; **never** embed credentials in commands, logs, or checkpoints.
- [.env.example](.env.example) is a placeholder, not a working integration. Never commit credentials, provider data, location caches, or checkpoint files.
- Local `status` and `export` inspect provider-bound checkpoints without network access or credentials.

### Required provider options

- **Both `start` and `resume`:** `--provider bright-data --account NAME --dataset gd_m8ebnr0q2qlklc02fz`
- **Additional on `start`:** `--keyword TEXT --country CODE --zoom INTEGER --limit-per-input INTEGER` (zoom `0`–`21`, per-input limit `1`–`200`), either `--lat` + `--lon` or `--location TEXT` (with `--location-fixture PATH` or `--location-endpoint URL --location-cache DIR --location-user-agent STRING`, optional `--location-select N`, `--no-boundary`, `--polygon-threshold`; mutually exclusive with `--lat`/`--lon`), plus standard geometry (`--radius-m`, `--bbox`, `--polygon-file`, or `--polygon-json`; defaults to the resolved candidate boundary when `--location` is used without an explicit area flag) and limits.
- **`resume`:** Reads query, request settings, and geometry from the checkpoint, accepts only increased limits (`--cells`, `--submissions`, `--active-ms`), rejects `--location*` flags, and rejects stale checkpoint state on acquisition. The legacy `--evidence` flag was removed and is rejected.

### Preview, approval, and polling workflow

| Mode / Flag | Behavior |
| --- | --- |
| `--preview` | Read-only (exit `0`). Validates arguments and prints deterministic JSON (`kind: "preview"`, `invocation`, `estimate`, `notice`, `authorization: "not-authorized"`, `wait`, optional `areaSummary` with `bbox`, `areaKm2`, `estimatedGridCells`, `ringCount`, and `vertexCount` for polygon crawls, optional `resolvedLocation` when `--location` is used, plus `resume` and optional `gapWarning` on `resume`). Coordinate-only `--preview` performs **zero** credential reads, network calls, or checkpoint writes. `--preview --location` resolves via `--location-fixture` or authorized Nominatim + `--location-cache` (warming the cache for subsequent `--confirm`) while still performing **zero** Bright Data credential reads, **zero** paid provider calls, and **zero** checkpoint writes. Uses an indicative reference rate of `$1.50` / `1,000` records (`currency: "USD"`, `ratePerThousandRecords: 1.5`, `remainingNewSubmissions`, `maxNewRecords`, `estimatedMaxAmount`, `inFlightObservations`, `assumptions`, `disclaimer`) observed in one bounded live run—**not** an account quote or cost cap. |
| `--confirm` | Non-TTY execution. Explicit caller/agent assertion of operator approval after reviewing `--preview` (mutually exclusive with `--preview`). The CLI does not cryptographically bind `--confirm` to a prior `--preview`; the caller must ensure the executed invocation matches what was approved. Ambiguous `--location` matches fail closed in non-TTY (`--preview`, `--confirm`, or piped stdin) with attribution, numbered candidates, and `--location-select N` guidance. |
| Interactive TTY *(default)* | Used when neither `--preview` nor `--confirm` is passed. Requires TTY stdin/stdout and `/usr/bin/python3` with POSIX `termios.tcflush`. When `--location` is ambiguous, prompts for numbered candidate selection before displaying the preview (including `resolvedLocation`), flushes pending terminal input, prints `READY`, and accepts only `yes` + Enter; non-TTY or missing terminal support fails closed. |
| `--wait`, `--poll-interval-ms`, & `--max-wait-ms` *(optional)* | By default, `start`/`resume` run single-step (pausing with `retry-after-pending` or `observation-pending`). With `--wait`, the CLI sleeps through valid numeric `Retry-After` delays and polls `starting`/`running` snapshots every `5,000` ms (or `--poll-interval-ms N`, integer `1`–`2147483647`) within remaining `--active-ms` budget and a `20`-observation cap—keeping `activeInterval: false` during sleep, debiting sleep against `activeTime`, and failing closed on gaps, HTTP `429`, invalid `Retry-After`, or delays exceeding remaining budget. Optional `--max-wait-ms N` (CLI opt-in, integer `1`–`2147483647`) bounds a single `--wait` invocation without exhausting `--active-ms`: if an in-flight 1–30 minute snapshot outlasts the slice, it pauses cleanly with `reason: "observation-pending"` or `"retry-after-pending"`; between cells before dispatching the next submission, it pauses cleanly with `reason: "wait-slice-reached"`. Callers continue cleanly via `resume` in all three cases (zero resend, zero gap, zero off-process budget debit). Both `--poll-interval-ms` and `--max-wait-ms` require `--wait` and fail closed on invalid/duplicate values before credential reads, prompts, network calls, or checkpoint opens. `--preview --wait` echoes `wait: true`, `pollIntervalMs` (`5000` or custom), and `maxWaitMs` (when provided) in preview JSON; non-`--wait` previews omit `pollIntervalMs` and `maxWaitMs`. |
| Execution JSON output | Prints `{ version: 1, command, status, reason, nextStep }` where `nextStep` is a deterministic, secret-free diagnostic string mapped from `reason`. |

### Example invocation

```sh
# 1. Read-only preview (no credentials, network calls, or checkpoint writes)
mise exec -- node dist/cli.js start \
  --provider bright-data --account acct --dataset gd_m8ebnr0q2qlklc02fz \
  --keyword 'coffee' --country US --zoom 14 --limit-per-input 20 \
  --checkpoint ./crawl.db \
  --lat 37.77 --lon -122.42 --spacing-m 500 --radius-m 1000 \
  --cells 5 --submissions 5 --active-ms 120000 \
  --preview

# 2. Non-TTY execution after explicit operator approval (optional --wait)
mise exec -- node dist/cli.js start \
  --provider bright-data --account acct --dataset gd_m8ebnr0q2qlklc02fz \
  --keyword 'coffee' --country US --zoom 14 --limit-per-input 20 \
  --checkpoint ./crawl.db \
  --lat 37.77 --lon -122.42 --spacing-m 500 --radius-m 1000 \
  --cells 5 --submissions 5 --active-ms 120000 \
  --confirm --wait
```

### Provider safety caveats

- **Post-crash recovery:** When a provider run crashes after persisting a remote `snapshot_id`, `resume --preview` reports `resume.recovery: "known-snapshot"` and `resume --confirm` polls/completes that snapshot without resending and continues queued cells within previewed limits (un-settled milliseconds from the crashed active interval are not retroactively debited against `activeTime`; bounded live-validated 2026-12-17). Pre-ID crashes and all ambiguous, paused, live-owner, `invalid-retry-after`, or global-gap states report `resume.recovery: "blocked"` with structured `resume.recoveryBlock` diagnostics (`reason`, secret-free `summary`, `blockingAttempts`) and remain strictly fail-closed with zero resend: `invalid-retry-after` returns `reason: "invalid-retry-after"`, live-owner checkpoints are rejected at acquisition before runner return, and other blocked interrupted states return `reason: "unavailable"` with `recoveryPending: true`. On crash-pending checkpoints, read-only `export`/`export_results` still works; if abandoning discovery, run `cancel`/`cancel_crawl` to release stale ownership and unlock `enrich`/`enrich_places` on already-collected places.
- **Remote cancellation:** A local stop or abort does **not** cancel a remote Bright Data job. Preserve known IDs and unresolved gaps for manual inspection rather than resending uncertain work.
- **Partial responses:** Clean cap-hit cells (`limit_per_input` reached with no malformed/error entries) record an isolated `partial` gap and still expand eligible cardinal neighbors; malformed or error-bearing partial responses fail closed as global gaps without expansion.
- **Polling & live-readiness limits:** Single-step pauses and bounded `--wait` sleep/poll loops are offline fixture-tested; cross-resume spacing, aggregate cost bounds, provider cadence, contracts, rights, and account pricing remain live-readiness questions requiring separate operator authorization.

---

## Standalone location selection

`location` is a separate read-only command from `start`—pass the chosen coordinates and country to `start`. Selection never implies consent to a crawler provider call.

Alternatively, CLI `start` (both Bright Data provider and offline `--fixture` modes) accepts `--location TEXT` directly alongside `--location-fixture PATH` or `--location-endpoint URL --location-cache DIR --location-user-agent STRING` (plus optional `--location-select N`, `--no-boundary`, and `--polygon-threshold` in `(0, 1]`; mutually exclusive with `--lat`/`--lon`; `--location*` flags are rejected on `resume`, `status`, `cancel`, `export`, and `location`). By default, Nominatim lookups fetch simplified administrative boundary polygons (`polygon_geojson=1`, `polygon_threshold=0.001`) and `start --location` automatically uses the resolved polygon boundary when no explicit area flag (`--radius-m`, `--bbox`, `--polygon-file`, `--polygon-json`) is provided; pass `--no-boundary` with an explicit area flag to opt out, or pass `--polygon-file PATH` / `--polygon-json JSON` directly with `--lat`/`--lon`. Non-TTY `--preview`, `--confirm`, piped stdin, and all offline `--fixture` `start` runs fail closed on ambiguous matches with attribution, numbered candidates, and `--location-select N` guidance; interactive TTY provider `start` prompts for selection before showing the preview and `READY` (`yes`). Unambiguous matches surface display-only `resolvedLocation` (`text`, `label`, `country`, `latitude`, `longitude`, `attribution`) in provider preview JSON, interactive TTY display, or offline `stderr` `preflight` JSON—**never** persisted into SQLite checkpoints or `export` output.

### Synthetic fixture mode

Fixture JSON shape:

```json
{
  "attribution": "Synthetic source",
  "candidates": [
    { "label": "Synthetic place", "country": "GB", "latitude": 51.1, "longitude": -0.1 }
  ]
}
```

```sh
# Interactive TTY selection
mise exec -- node dist/cli.js location \
  --text 'Synthetic place' --country GB --fixture synthetic-locations.json

# Non-interactive JSON listing and deterministic 1-based selection
mise exec -- node dist/cli.js location \
  --text 'Synthetic place' --country GB --fixture synthetic-locations.json --json

mise exec -- node dist/cli.js location \
  --text 'Synthetic place' --country GB --fixture synthetic-locations.json --select 1
```

| Mode | Behavior |
| --- | --- |
| Interactive TTY *(default)* | Displays country, attribution, and numbered candidates; prompts for candidate number and explicit `yes` confirmation; outputs confirmed selection as JSON. |
| Non-TTY or `--json` | Outputs `{"country", "attribution", "candidates": [{"index": 1, "label", "country", "latitude", "longitude", "boundingbox"?, "boundary"?, "boundaryError"?}]}` (boundary fields included by default; pass `--no-boundary` to omit or `--polygon-threshold N` in `(0, 1]` to tune Nominatim simplification). Never auto-selects or treats piped stdin as confirmation. |
| `--select N` | Positive 1-based integer `N`; outputs `{"country", "latitude", "longitude", "label", "attribution", "boundingbox"?, "boundary"?, "boundaryError"?}`, failing if `N` is invalid or out of range. Always preserves `attribution` (fresh and cached). |

### Authorized Nominatim-compatible endpoint

Configure all three options explicitly (there is no default endpoint, cache directory, or User-Agent, and they cannot be combined with `--fixture`):

```sh
mise exec -- node dist/cli.js location \
  --text 'Example' --country GB \
  --endpoint 'https://your-authorized-service.example/search' \
  --cache ./location-cache \
  --user-agent 'YourApplication/1.0 (operator contact)'
```

- `--endpoint` must be the complete Search URL without query parameters or credentials.
- Identify your application and contact in `--user-agent`, ensure authorization, avoid sensitive queries, and comply with the service's usage policy, rate limits, and attribution terms. Public Nominatim has its own strict limits; this local cache/spacing cannot coordinate other applications or hosts and does not establish policy compliance.

### Cache and lock recovery

- Treat `--cache` as potentially sensitive (it stores queries, results, and coordination metadata). To delete cached data, stop all `location` commands using that directory first, then delete the directory.
- Locks (`<hash>.lock`, `attempt.lock`) are **not** automatically broken after a crash. Before removing a stale lock directory, verify **all** processes using the shared cache directory have terminated and no request remains in flight.
- Preserve `attempt-time.json` when recovering a lock so request spacing stays enforced. Do not share a cache directory across hosts where process termination cannot be verified.

---

## Website enrichment (`enrich`)

`enrich --checkpoint PATH` ascertains and verifies business websites for discovered places stored in a local SQLite checkpoint using a canonical 5-state `websiteStatus` (`own_website`, `social_or_directory`, `broken_or_parked`, `no_website_found`, `unverified`) and `websiteEvidenceSource` (`none`, `maps_discovery`, `http_verify`, `host_web_search`, `bright_data_serp`). If a checkpoint has unresolved crash recovery or an active discovery interval, enrichment refuses to open it: read-only `export`/`export_results` still works, or run `resume` when `resume.recovery` is `"known-snapshot"`, or run `cancel`/`cancel_crawl` if abandoning discovery to release stale ownership and unlock enrichment on already-collected places.

### Free local HTTP verification (`--verify-http`)

- Verifies existing non-social candidate URLs directly from the local machine with a per-hop SSRF guard (blocks private/loopback/link-local targets on initial requests and redirects).
- Requires **zero** Bright Data credentials and **no** `--confirm` flag (passing `--confirm` without `--web-search` is rejected).
- Supports `--inside-only`, `--max-places N`, and `--active-ms N`.

### Opt-in paid Bright Data SERP web search (`--web-search`)

- Searches for unresolved places without a verified website via Bright Data SERP Direct API (`$1.50/1,000` indicative rate).
- Requires `BRIGHT_DATA_API_KEY` and `BRIGHT_DATA_SERP_ZONE` (or `--serp-zone NAME`) at execution time.
- **`--preview`** is read-only (zero credentials, zero network calls, zero checkpoint writes) and reports eligible counts and indicative cost (`estimatedMaxAmount`).
- Execution requires explicit `--confirm` (non-TTY) or interactive TTY `yes` confirmation, supports `--max-places N`, `--active-ms N`, and `--inside-only`, and fails closed with `stoppedByLimit: "provider_error"` on upstream provider errors without overwriting prior evidence.

```sh
# 1. Free direct local HTTP verification (no credentials or --confirm)
mise exec -- node dist/cli.js enrich \
  --checkpoint ./crawl.db --verify-http --inside-only

# 2. Read-only preview for opt-in paid Bright Data SERP fallback
mise exec -- node dist/cli.js enrich \
  --checkpoint ./crawl.db --verify-http --web-search --inside-only --max-places 10 --preview

# 3. Execute after explicit operator approval (requires BRIGHT_DATA_API_KEY and BRIGHT_DATA_SERP_ZONE or --serp-zone)
mise exec -- node dist/cli.js enrich \
  --checkpoint ./crawl.db --verify-http --web-search --inside-only --max-places 10 --confirm
```

---

## Website harvesting (`harvest`)

`harvest --checkpoint PATH` deterministically fetches the homepage plus top scored 1-hop same-origin subpages over free direct local HTTP (`$0` API spend, no Bright Data credentials or `--confirm` gate) for already-verified (`websiteStatus === 'own_website'` with non-null `verifiedWebsite`) places in a local SQLite checkpoint. It reuses the per-hop DNS/IP SSRF guard from `enrich --verify-http`, extracts structured business signals (emails, phones, social profiles, JSON-LD `LocalBusiness`/`Organization` metadata, and ad/tracking/booking/CMS tech fingerprints), and persists bounded clean page text (`cleanText`, capped at `5,000` chars/page) in SQLite for on-demand inspection via `getWebsitePages` / MCP `get_website_pages`.

- Supports `--inside-only`, `--max-places N` (`>= 1`), `--max-pages-per-site N` (`1..10`, default `6`), `--active-ms N` (`> 0`), and `--force` (re-harvest already harvested places).
- Refuses to open checkpoints with an active discovery interval or unresolved crash recovery (identical lock rules to `enrich`; read-only `export` and `get_website_pages` still work, or run `cancel` if abandoning discovery to unlock harvesting).
- Emits `{ version: 1, command: "harvest", summary, status }` including `status.harvest` (`eligibleOwnWebsite`, `harvested`, `byStatus`: `ok`, `blocked`, `js_shell`, `fetch_error`).

```sh
mise exec -- node dist/cli.js harvest \
  --checkpoint ./crawl.db --inside-only --max-places 10 --max-pages-per-site 6
```

---

## Result export

`export --checkpoint PATH` and `exportResults({ checkpoint })` project stored checkpoint fields with zero extra detail requests (default `--format json`, emitting the `version: 2` JSON projection; legacy `v1`/`v2` format flags were removed).

| Format | `stdout` | `stderr` |
| --- | --- | --- |
| `--format json` *(default)* | Full `version: 2` JSON projection document | Empty on success |
| `--format jsonl` | Pure compact JSON records (one per line) | One JSON `export_summary` object (`projection` counts/caveats + `hasPartialOrUnresolvedGaps` + compact `status`) |
| `--format csv` | Pure RFC 4180 CSV with header row | One JSON `export_summary` object (same shape as `jsonl`) |

### Export options and metadata

- **Boundary filtering (`--inside-only` / `insideOnly: true`):** Default export retains all returned places (`returnedPlacesFiltered: false`). `--inside-only` filters rows to `classification === 'inside'` (excluding `outside` and `unverified`), reports `rawObservations`, `insideObservations`, `outsideObservations`, `unverifiedObservations`, and `exportedObservations` in `projection.counts`, and sets `projection.caveats.returnedPlacesFiltered: true`. Raw checkpoint rows and `OperatorStatus` remain unchanged.
- **Provider place-ID grouping (`--dedupe` / `dedupe: true`):** Groups rows by provider-reported `place_id` (`candidateId`), labeled `mode: "provider_place_id"` with `verifiedIdentity: false` and per-cell provenance (`observationCount`, `sourceCells`, `observationIds`). This is a convenience grouping, not verified canonical identity.
- **Discovery metadata & curated detail fields:** Missing names and coordinates export as `null` with `not_present` field status. Seven core discovery fields (`address`, `url`, `category`, `rating`, `reviewsCount`, `phoneNumber`, `website`) plus 11 curated discovery detail fields captured free during `discover_by_location` (`openHours`, `permanentlyClosed`, `temporarilyClosed`, `isClaimed`, `allCategories`, `cid`, `reservationLink`, `webResults`, `description`, `about`, `servicesProvided`) are projected as unverified discovery metadata (not a completeness guarantee or rights grant). Scalar and serialized list fields appear as CSV columns, while nested structured fields (`openHours`, `about`, `webResults`) are emitted in JSON and JSONL only.
- **Website enrichment & harvest fields & summary:** Exported places include canonical website-ascertainment fields (`websiteStatus`, `websiteEvidenceSource`, `verifiedWebsite`, `httpStatus`, `httpReason`, `websiteCheckedAt`) and flat website-harvest signal fields (`harvestStatus`, `harvestedPagesCount`, `harvestedEmails`, `harvestedPhones`, `harvestedSocials`, `harvestedTechSignals`, `harvestedAt`, plus `harvestJsonLd` in JSON/JSONL only). Persisted page `cleanText` is **never** exported and is served on demand via `getWebsitePages` / MCP `get_website_pages`. Both `status` (`status.enrichment`, `status.harvest`) and tabular `export_summary` (`export_summary.status.enrichment`, `export_summary.status.harvest`) report per-status counts.
- **Provenance & detail state:** Each occurrence retains provenance, and its detail state reflects persisted work (`pending` → `not_attempted`, legacy absent metadata → `unknown`; paid `collect_by_url` detail lookup is not implemented). Discovery gaps can include detail-origin blockers also listed in detail gaps.

---

## Agent Skill

CLI-capable AI coding agents can load the repo-root Agent Skill in [SKILL.md](SKILL.md) (included in `package.json` `files`). It encodes:

- The approval-gated operator workflow: `location` (or direct `--location` on CLI `start`) → read-only `start --preview` → explicit operator spend approval → `start --confirm --wait` / `resume --confirm --wait` → `status` / `cancel` → `export`.
- Fail-closed recovery rules.
- Stream-separated tabular export—capture both streams and inspect `export_summary` for counts, `verifiedIdentity: false`, and partial/unresolved gap caveats:

```sh
mise exec -- node dist/cli.js export \
  --checkpoint ./crawl.db --inside-only --dedupe --format csv \
  > ./places.csv 2> ./export-summary.json
```

---

## Local MCP server (stdio)

For non-shell MCP-enabled AI chat apps, the package ships a thin local `stdio` MCP server (`maps-reactive-crawler-mcp` at `dist/mcp.js`, with only the single allowlisted MIT runtime dependency `node-html-parser` for HTML harvesting) wrapping the CLI workflow in-process.

### Starting the server

- `mise exec -- node dist/mcp.js`
- `./dist/mcp.js` *(when Node 26 is active on `PATH`)*
- `maps-reactive-crawler-mcp` *(after `mise exec -- npm link`)*

### Client configuration

Pass `BRIGHT_DATA_API_KEY` via client `env` (never in tool arguments or checkpoints). `BRIGHT_DATA_SERP_ZONE` is optional and required **only** if you use the opt-in paid Bright Data SERP fallback (`webSearch: true` on `enrich_places`); it is not needed for free local HTTP verification (`verifyHttp: true`) or host-assisted web search. If a GUI client launches with a minimal `PATH` that omits `mise`'s Node 26, set `"command"` to the full path from `mise which node`:

```json
{
  "mcpServers": {
    "maps-reactive-crawler": {
      "command": "node",
      "args": ["/absolute/path/to/maps-reactive-crawler/dist/mcp.js"],
      "env": {
        "BRIGHT_DATA_API_KEY": "${BRIGHT_DATA_API_KEY}",
        "BRIGHT_DATA_SERP_ZONE": "${BRIGHT_DATA_SERP_ZONE}"
      }
    }
  }
}
```

### Exposed tools (14 total)

| Tool | Access | Description |
| --- | --- | --- |
| `lookup_location` | Read-only | Standalone location lookup (`--json` / `--select`) via fixture or explicitly configured Nominatim-compatible endpoint. Fetches GeoJSON administrative boundaries by default (`includeBoundary: true`, optional `polygonThreshold` in `(0, 1]`), returning `boundary`, `boundingbox`, or `boundaryError` when present. Compose resolved `latitude`/`longitude` and `boundary` (`polygon`) into `preview_start` and then `start_crawl`. |
| `preview_start` | Read-only | Coordinates-only (`lat`/`lon` required) cost/limit preview (`--preview`, exactly one of `radiusMeters`, `bbox`, `polygon`, or `polygonFile`; optional `wait`, `pollIntervalMs` `1`–`2147483647`, and `maxWaitMs` defaulting to `90_000` ms when `wait: true`); `openWorldHint: false` with zero credential reads, network calls, or checkpoint writes. Polygon previews return `areaSummary` (including `areaSummary.estimatedGridCells` for budgeting). Resolve text locations first with `lookup_location`. |
| `preview_resume` | Read-only | Resume cost/limit preview (`--preview`, optional `wait`, `pollIntervalMs`, and `maxWaitMs` defaulting to `90_000` ms when `wait: true`) against an existing checkpoint. Reports `resume.recovery` (`none` / `known-snapshot` / `blocked`) and structured `resume.recoveryBlock` diagnostics (`reason`, secret-free `summary`, `blockingAttempts`) when blocked. |
| `start_crawl` | Paid / mutating | Coordinates-only (`lat`/`lon` required) provider `start` (`--confirm`, exactly one of `radiusMeters`, `bbox`, `polygon`, or `polygonFile`; optional `wait: true` with `maxWaitMs` defaulting to a `90_000` ms bounded wait slice and optional `pollIntervalMs` `1`–`2147483647`, or `wait: false` for step-by-step polling). Note: MCP hosts with a 60 s tool-call timeout can still time out during an initial 38–61 s Bright Data submit. When a wait slice expires, in-flight 1–30 min snapshots pause cleanly with `observation-pending` / `retry-after-pending` and multi-cell pauses between submissions return `wait-slice-reached`; continue cleanly via `resume_crawl` in all three cases. Resolve text locations first with `lookup_location` (passing `candidate.boundary` as `polygon` when available); gated on explicit `confirm: true` after `preview_start` and operator approval. |
| `resume_crawl` | Paid / mutating | Runs provider `resume` (`--confirm`, optional `wait: true`/`false`, `pollIntervalMs`, and `maxWaitMs` defaulting to `90_000` ms when `wait: true` to continue across `observation-pending` / `retry-after-pending` on 1–30 min snapshots and `wait-slice-reached` between cells; raising `cells` promotes strictly `cells`-blocked neighbors FIFO when gates allow). Gated on explicit `confirm: true`. |
| `crawl_status` | Read-only | Local checkpoint status inspection including counters, frontier, gaps, website enrichment summary (`status.enrichment`), and website harvest summary (`status.harvest`). |
| `cancel_crawl` | Local mutating | Cancels local checkpoint state only; does **not** cancel already-submitted remote provider jobs. Also releases stale ownership on abandoned crash-pending checkpoints to unlock enrichment and harvesting on already-collected places (read-only `export_results` and `get_website_pages` work without cancelling). |
| `export_results` | Read-only | Local export supporting `json`, `jsonl`, and `csv` (with `insideOnly`, `dedupe`), including curated discovery detail fields, website enrichment fields, and flat harvest signal fields (never `cleanText`, which is served on demand via `get_website_pages`). For `jsonl` and `csv`, returns `{ format, content, summary }` with both records and parsed `export_summary` (including `export_summary.status.enrichment` and `export_summary.status.harvest`). |
| `list_website_candidates` | Read-only | Lists unresolved discovered places from a local checkpoint with suggested search queries for host-assisted web search (`openWorldHint: false`, zero network/credentials/writes). |
| `record_website_evidence` | Local mutating / HTTP | Persists host-assisted web search verdicts (`candidate_url`, `no_website_found`, `unverified`) into a local checkpoint; verifies `candidate_url` via direct local HTTP by default (`verifyHttp: true`, set `false` to skip). |
| `preview_enrich` | Read-only | Cost and eligibility preview for `verifyHttp` and/or opt-in paid Bright Data SERP `webSearch` (`$1.50/1,000` indicative); `openWorldHint: false` with zero credentials, network calls, or checkpoint writes. |
| `enrich_places` | Local HTTP / paid | Runs free local HTTP verification (`verifyHttp: true`, rejects `confirm`) and/or opt-in paid Bright Data SERP web search (`webSearch: true`, gated on `preview_enrich`, operator approval, and `confirm: true`). |
| `harvest_websites` | Local mutating / HTTP | Deterministically fetches the homepage plus top scored 1-hop same-origin subpages over free direct local HTTP (`$0` API spend, no `confirm` gate) for verified `own_website` places, extracting structured signals and persisting bounded `cleanText` in SQLite. |
| `get_website_pages` | Read-only | Reads persisted website harvest records and bounded `cleanText` (`includeText`, `maxCharsPerPage` `1..5000`) for `1..20` `providerPlaceIds` from a local checkpoint (`openWorldHint: false`, zero network/credentials/writes; works read-only on `v0.5.1` checkpoints). |

**Chat-app default search guidance:** In MCP chat apps (such as Claude Desktop), run free local `enrich_places` (`verifyHttp: true`) first, then **default to the host chat app's own built-in web search** via `list_website_candidates` → host web search → `record_website_evidence`. Keep Bright Data SERP (`preview_enrich` → operator approval → `enrich_places` with `webSearch: true, confirm: true`) as an opt-in fallback for unattended batches or explicit operator request. Once `own_website` places are verified, run free `harvest_websites` and inspect page text on demand with `get_website_pages`.

**Boundaries:** Local `stdio`-only (no HTTP/SSE listener, no hosted/multi-tenant mode; uses only the single allowlisted MIT runtime dependency `node-html-parser`). MCP `preview_start` and `start_crawl` stay coordinates-only (`lookup_location` → `preview_start` → `start_crawl`) so `preview_start` preserves `openWorldHint: false` and strict zero-network/zero-disk behavior. Paid calls remain gated on explicit `confirm: true` and operator approval.

---

## TypeScript library usage

[package.json](package.json) exports `./dist/index.js` (with `./dist/index.d.ts` types). After `npm link` (or importing `./dist/index.js` in a local checkout), call the offline operator functions and geometry helpers from [src/index.ts](src/index.ts):

```ts
import {
  start,
  resume,
  status,
  exportResults,
  cancel,
  validateGeometry,
  cellCenter,
  isCellEligible,
  classifyCandidate,
  type OperatorConfig,
} from 'maps-reactive-crawler';

const config: OperatorConfig = {
  geometry: validateGeometry({
    seed: { latitude: 37.77, longitude: -122.42 },
    spacing: 500,
    area: { type: 'radius', radius: 550 },
  }),
  limits: { cells: 5, submissions: 1, activeTime: 60_000 },
};

const northNeighbor = cellCenter(config.geometry, 0, 1);
const eligible = isCellEligible(config.geometry, 0, 1);
const classification = classifyCandidate(config.geometry, northNeighbor);

await start({
  ...config,
  checkpoint: './crawl.db',
  fixture: './fixture.json',
  onPreflight: preflight => console.error('preflight', preflight),
});

const currentStatus = status({ checkpoint: './crawl.db' });
await resume({ checkpoint: './crawl.db', fixture: './fixture.json', limits: { submissions: 5 } });
const exported = exportResults({ checkpoint: './crawl.db' });
const exportedCsv = exportResults({ checkpoint: './crawl.db', format: 'csv', insideOnly: true, dedupe: true });
const cancelled = cancel({ checkpoint: './crawl.db' });
```

[src/index.ts](src/index.ts) also exports `validateOperatorConfig`, `parseSyntheticFixture`, `cellKey`, `neighbors`, `haversineDistance`, low-level traversal helpers (`createTraversal`, `admitNextCell`, `applyDiscoveryResult`, `reportTraversal`, etc.), website-enrichment helpers (`previewEnrich`, `enrichCheckpoint`, `listWebsiteCandidates`, `recordWebsiteEvidence`, `validateSerpZone`, `buildSerpQuery`, `createBrightDataSerpClient`, `corroborateSerpResult`), and website-harvesting helpers (`harvestCheckpoint`, `getWebsitePages`). Library `start` and `resume` operate on synthetic fixture files only; guarded Bright Data direct-API execution runs through the CLI (`--provider bright-data`).

---

## Contributing and license

Contributions are welcome—see [CONTRIBUTING.md](CONTRIBUTING.md), [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md), and [SECURITY.md](SECURITY.md).

Licensed under [MIT](LICENSE). The license covers this project's code only and does not grant rights to redistribute collected data.
