# Maps Reactive Crawler

A local, MIT-licensed Google Maps spatial crawler (`v0.7.0`) for discovering businesses inside a city polygon, radius, or bounding box via Bright Data, verifying their websites and harvesting contact/tech signals at `$0` extra API cost, and exporting clean CSV/JSONL/JSON datasets. Ships as a local `stdio` MCP server, CLI, and Agent Skill backed by SQLite checkpoints.

## Features

- **Reactive spatial discovery:** Starts from a resolved location or coordinate and expands grid cells only where results appear, bounded by automatic Nominatim administrative polygons, custom GeoJSON (`Polygon`/`MultiPolygon`), a radius, or a bounding box.
- **Cost previews & durable SQLite checkpoints:** Preview estimated max cost and grid size before spending; enforce hard `cells`, `submissions`, and `activeTime` caps; pause and `resume` cleanly across restarts.
- **Free local website verification & signal harvesting:** Verify discovered websites directly from your machine (`enrich --verify-http`) and harvest homepage + top same-origin subpages (`harvest` — emails, phones, socials, JSON-LD, tech fingerprints, and on-demand clean page text), with optional Bright Data SERP fallback (`--web-search`).
- **Ready-to-use exports:** Project results to `csv`, `jsonl`, or `json` with `--inside-only` boundary filtering and `--dedupe` grouping.
- **AI-native interfaces:** 14-tool local `stdio` MCP server plus a repo-root Agent Skill ([SKILL.md](SKILL.md)).

## Installation

Requires [mise](https://mise.jdx.dev/) (pins Node 26 via `mise.toml`):

```sh
mise trust
mise install
mise exec -- npm ci
mise exec -- npm run check
```

Run commands via `mise exec -- node dist/cli.js <command>` (or run `mise exec -- npm link` to expose `maps-reactive-crawler` and `maps-reactive-crawler-mcp` locally).

## Quick start: MCP server

Add the local `stdio` server (`dist/mcp.js`) to your MCP client configuration and supply `BRIGHT_DATA_API_KEY` via `env` (`BRIGHT_DATA_SERP_ZONE` is optional and only needed if you opt into paid Bright Data SERP search). If your GUI client uses a minimal `PATH`, set `"command"` to the output of `mise which node`.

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

Export `BRIGHT_DATA_API_KEY` in your shell before running paid commands.

```sh
# 1. Preview a city-polygon crawl (read-only; resolves York's boundary via Nominatim)
mise exec -- node dist/cli.js start \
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
mise exec -- node dist/cli.js start \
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
mise exec -- node dist/cli.js enrich \
  --checkpoint ./crawl.db --verify-http --inside-only

# 4. Harvest contact & tech signals from verified websites ($0 API spend)
mise exec -- node dist/cli.js harvest \
  --checkpoint ./crawl.db --inside-only --max-places 10

# 5. Export clean, deduplicated CSV (summary JSON is written to stderr)
mise exec -- node dist/cli.js export \
  --checkpoint ./crawl.db --inside-only --dedupe --format csv \
  > ./places.csv 2> ./export-summary.json
```

**Common CLI variations:**
- **Explicit area:** Replace `--location*` with `--lat LAT --lon LON` and one of `--radius-m N`, `--bbox S,N,W,E`, `--polygon-file PATH`, or `--polygon-json JSON` (or pass `--no-boundary` with `--location`).
- **Resume / inspect / cancel:** Run `resume --checkpoint ./crawl.db --provider bright-data --account acct --dataset gd_m8ebnr0q2qlklc02fz --cells 10 --submissions 10 --confirm --wait`, `status --checkpoint ./crawl.db`, or `cancel --checkpoint ./crawl.db`.
- **Optional paid SERP fallback:** Add `--web-search --preview` (then `--confirm`, with `BRIGHT_DATA_SERP_ZONE` or `--serp-zone`) to `enrich` to search for missing websites.
- **Coding agents:** Point CLI-capable AI agents at [SKILL.md](SKILL.md) for the complete command workflow.

## Good to know & license

- **Bring your own credentials:** Pass `BRIGHT_DATA_API_KEY` (and optional `BRIGHT_DATA_SERP_ZONE`) via environment variables; never commit keys or checkpoints.
- **Approval-gated spend:** Paid operations (`start`, `resume`, `enrich --web-search`) support read-only `--preview` and require explicit `--confirm` / `confirm: true` (or interactive TTY `yes`).
- **Best-effort spatial coverage:** Grid discovery is heuristic rather than exhaustive; `--dedupe` groups by provider `place_id`.
- **License & contributing:** Licensed under [MIT](LICENSE) (code only; collected data rights remain the operator's responsibility). See [CONTRIBUTING.md](CONTRIBUTING.md), [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md), and [SECURITY.md](SECURITY.md).
