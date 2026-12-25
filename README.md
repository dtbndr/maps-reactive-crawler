# Maps Reactive Crawler

[![npm version](https://img.shields.io/npm/v/maps-reactive-crawler)](https://www.npmjs.com/package/maps-reactive-crawler)
[![CI](https://github.com/dtbndr/maps-reactive-crawler/actions/workflows/ci.yml/badge.svg)](https://github.com/dtbndr/maps-reactive-crawler/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://github.com/dtbndr/maps-reactive-crawler/blob/main/LICENSE)
[![MCP Registry](https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fregistry.modelcontextprotocol.io%2Fv0.1%2Fservers%2Fio.github.dtbndr%252Fmaps-reactive-crawler%2Fversions%2Flatest&query=%24.server.version&prefix=v&label=MCP%20Registry&logo=modelcontextprotocol&color=6E56CF)](https://registry.modelcontextprotocol.io/?q=io.github.dtbndr%2Fmaps-reactive-crawler)
[![Glama MCP server](https://glama.ai/mcp/servers/dtbndr/maps-reactive-crawler/badges/score.svg)](https://glama.ai/mcp/servers/dtbndr/maps-reactive-crawler)

A local, MIT-licensed Google Maps spatial crawler (`v0.8.1`) for discovering businesses inside a city polygon, radius, or bounding box via Bright Data, verifying their websites and harvesting contact/tech signals at `$0` extra API cost, and exporting clean CSV/JSONL/JSON datasets. Ships on npm as a single `npx`-ready CLI and local `stdio` MCP server (`maps-reactive-crawler`) plus an Agent Skill backed by SQLite checkpoints.

Requires **Node `>=24`** (tested on Node 24 LTS and Node 26; uses Node's built-in `node:sqlite`).

## Features

- **Reactive spatial discovery:** Starts from a resolved location or coordinate and expands grid cells only where results appear, bounded by automatic Nominatim administrative polygons, custom GeoJSON (`Polygon`/`MultiPolygon`), a radius, or a bounding box.
- **Cost previews & durable SQLite checkpoints:** Preview estimated max cost and grid size before spending; enforce hard `cells`, `submissions`, and `activeTime` caps; pause and `resume` cleanly across restarts.
- **Free local website verification & signal harvesting:** Verify discovered websites directly from your machine (`enrich --verify-http`) and harvest homepage + top same-origin subpages (`harvest` — emails, phones, socials, JSON-LD, tech fingerprints, and on-demand clean page text), with optional Bright Data SERP fallback (`--web-search`).
- **Ready-to-use exports:** Project results to `csv`, `jsonl`, or `json` with `--inside-only` boundary filtering and `--dedupe` grouping.
- **AI-native interfaces:** 14-tool local `stdio` MCP server (`npx -y maps-reactive-crawler mcp`) plus a repo-root Agent Skill ([SKILL.md](SKILL.md)).

## Quick start: MCP server

Add the local `stdio` MCP server to your MCP client configuration and supply `BRIGHT_DATA_API_KEY` via `env` (`BRIGHT_DATA_SERP_ZONE` is optional and only needed if you opt into paid Bright Data SERP search).

```json
{
  "mcpServers": {
    "maps-reactive-crawler": {
      "command": "npx",
      "args": ["-y", "maps-reactive-crawler", "mcp"],
      "env": {
        "BRIGHT_DATA_API_KEY": "${BRIGHT_DATA_API_KEY}",
        "BRIGHT_DATA_SERP_ZONE": "${BRIGHT_DATA_SERP_ZONE}"
      }
    }
  }
}
```

If your GUI MCP client launches with a minimal `PATH` and cannot find `npx` or Node `>=24`, include Node `>=24`'s `bin` directory in `env.PATH` (for example, `dirname "$(mise which node)"`) or use a shim/wrapper, since `npx` resolves `node` via `PATH`.

**Typical workflow:** `lookup_location` → `preview_start` → `start_crawl` (and `resume_crawl` if needed) → `enrich_places` (`verifyHttp: true`) → host web search via `list_website_candidates` + `record_website_evidence` → `harvest_websites` → `get_website_pages` / `export_results`.

### MCP tools (14)

| Tool | Purpose |
| --- | --- |
| `lookup_location` | Geocode a place via fixture or Nominatim endpoint, fetching its administrative polygon boundary by default (`includeBoundary`, `polygonThreshold`). |
| `preview_start` | Read-only cost, limit, and polygon `areaSummary` (`estimatedGridCells`) preview for a new crawl. |
| `preview_resume` | Read-only preview of remaining work and recovery state for an existing checkpoint. |
| `start_crawl` | Run a bounded Bright Data discovery crawl (`confirm: true` required; supports `radiusMeters`, `bbox`, `polygon`, or `polygonFile`). |
| `resume_crawl` | Continue an existing checkpoint, optionally raising `cells`, `submissions`, or `activeMs` (`confirm: true` required). |
| `crawl_status` | Inspect counters, frontier, gaps, enrichment counts, and harvest counts for a checkpoint. |
| `cancel_crawl` | Cancel local checkpoint state (does not cancel remote provider jobs) or unlock a crashed checkpoint for enrichment/harvesting. |
| `export_results` | Export stored places as `json`, `jsonl`, or `csv` with optional `insideOnly` and `dedupe`. |
| `list_website_candidates` | List unresolved places with suggested queries for your MCP host's built-in web search. |
| `record_website_evidence` | Save host web-search findings into the checkpoint (verifies candidate URLs via direct local HTTP by default). |
| `preview_enrich` | Read-only eligibility and indicative cost preview for website enrichment. |
| `enrich_places` | Run free local HTTP verification (`verifyHttp: true`) and/or opt-in paid Bright Data SERP lookup (`webSearch: true`, `confirm: true`). |
| `harvest_websites` | Free local HTTP crawl of verified websites (homepage + top same-origin subpages) extracting emails, phones, socials, JSON-LD, and tech signals. |
| `get_website_pages` | Read stored clean page text (`1..20` places at a time) from a harvested checkpoint. |

## Quick start: CLI

Export `BRIGHT_DATA_API_KEY` in your shell before running paid commands (`npx -y maps-reactive-crawler --help` lists all commands).

```sh
# 1. Preview a city-polygon crawl (read-only; resolves York's boundary via Nominatim)
npx -y maps-reactive-crawler start \
  --provider bright-data --account acct --dataset gd_m8ebnr0q2qlklc02fz \
  --keyword 'coffee' --country GB --zoom 14 --limit-per-input 20 \
  --checkpoint ./crawl.db \
  --location 'York' \
  --location-endpoint 'https://your-authorized-service.example/search' \
  --location-cache ./location-cache \
  --location-user-agent 'YourApp/1.0 (contact@example.com)' \
  --spacing-m 1000 --cells 5 --submissions 5 --active-ms 120000 \
  --preview

# 2. Execute after reviewing the preview (swap --preview for --confirm --wait)
npx -y maps-reactive-crawler start \
  --provider bright-data --account acct --dataset gd_m8ebnr0q2qlklc02fz \
  --keyword 'coffee' --country GB --zoom 14 --limit-per-input 20 \
  --checkpoint ./crawl.db \
  --location 'York' \
  --location-endpoint 'https://your-authorized-service.example/search' \
  --location-cache ./location-cache \
  --location-user-agent 'YourApp/1.0 (contact@example.com)' \
  --spacing-m 1000 --cells 5 --submissions 5 --active-ms 120000 \
  --confirm --wait

# 3. Verify discovered websites locally ($0 API spend)
npx -y maps-reactive-crawler enrich \
  --checkpoint ./crawl.db --verify-http --inside-only

# 4. Harvest contact & tech signals from verified websites ($0 API spend)
npx -y maps-reactive-crawler harvest \
  --checkpoint ./crawl.db --inside-only --max-places 10

# 5. Export clean, deduplicated CSV (summary JSON is written to stderr)
npx -y maps-reactive-crawler export \
  --checkpoint ./crawl.db --inside-only --dedupe --format csv \
  > ./places.csv 2> ./export-summary.json
```

**Nominatim usage policy (`--location-endpoint`):** Point `--location-endpoint` at your own authorized/self-hosted Nominatim instance, or at public Nominatim (`https://nominatim.openstreetmap.org/search`) for low-volume lookups under OpenStreetMap's 1 req/s usage policy (no heavy bulk geocoding). Always pass `--location-user-agent` with an identifying app name and contact per OSM policy, and pass `--location-cache` to reuse cached results.

**Common CLI variations:**
- **Explicit area:** Replace `--location*` with `--lat LAT --lon LON` and one of `--radius-m N`, `--bbox S,N,W,E`, `--polygon-file PATH`, or `--polygon-json JSON` (or pass `--no-boundary` with `--location`).
- **Resume / inspect / cancel:** Run `npx -y maps-reactive-crawler resume --checkpoint ./crawl.db --provider bright-data --account acct --dataset gd_m8ebnr0q2qlklc02fz --cells 10 --submissions 10 --confirm --wait`, `status --checkpoint ./crawl.db`, or `cancel --checkpoint ./crawl.db`.
- **Optional paid SERP fallback:** Add `--web-search --preview` (then `--confirm`, with `BRIGHT_DATA_SERP_ZONE` or `--serp-zone`) to `enrich` to search for missing websites.
- **Coding agents:** Point CLI-capable AI agents at [SKILL.md](SKILL.md) for the complete command workflow.

### Sample CSV output (synthetic)

`export --inside-only --dedupe --format csv` emits 38 columns covering discovery metadata, website verification, harvest signals, and dedupe provenance. Below is a readable 10-column subset with verbatim header names and synthetic values:

```csv
providerPlaceId,name,category,rating,reviewsCount,websiteStatus,verifiedWebsite,harvestStatus,harvestedEmails,harvestedTechSignals
place:synthetic-001,Example Roasters,Coffee shop,4.8,142,own_website,https://example-roasters.example,ok,hello@example-roasters.example,ga4;shopify
place:synthetic-002,Example Bakehouse,Bakery,4.6,89,no_website_found,,,,
```

## Developing from source

Requires Node `>=24` (Node 24 LTS or Node 26) or [mise](https://mise.jdx.dev/) (pins Node 26 via `mise.toml`):

```sh
git clone https://github.com/dtbndr/maps-reactive-crawler.git
cd maps-reactive-crawler
mise trust
mise install
mise exec -- npm ci
mise exec -- npm run check
```

Run from a local build via `mise exec -- node dist/cli.js <command>` (or `mise exec -- node dist/cli.js mcp` for the local `stdio` MCP server).

## Good to know & license

- **Bring your own credentials:** Pass `BRIGHT_DATA_API_KEY` (and optional `BRIGHT_DATA_SERP_ZONE`) via environment variables; never commit keys or checkpoints.
- **Approval-gated spend:** Paid operations (`start`, `resume`, `enrich --web-search`) support read-only `--preview` and require explicit `--confirm` / `confirm: true` (or interactive TTY `yes`).
- **Best-effort spatial coverage:** Grid discovery is heuristic rather than exhaustive; `--dedupe` groups by provider `place_id`.
- **License & contributing:** Licensed under [MIT](LICENSE) (code only; collected data rights remain the operator's responsibility). See [CONTRIBUTING.md](CONTRIBUTING.md), [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md), and [SECURITY.md](SECURITY.md).
