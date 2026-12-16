# Maps Reactive Crawler

An early-stage operator-run, open-source Google Maps spatial crawler. The bounded traversal, SQLite recovery path, fixture-backed operator CLI, guarded direct-provider path, standalone location selection, `v0.2.0` discovery metadata extraction, `--inside-only`/`--dedupe`/`jsonl`/`csv` export, repo-root `SKILL.md`, and the `v0.3.0` local `stdio` MCP server (`maps-reactive-crawler-mcp`, validated live end-to-end on 2026-12-15) are implemented and offline fixture-tested. Bounded live runs succeeded on 2026-12-05 (one-cell Nominatim plus Bright Data, [observation](docs/research/bounded-live-discovery-observation.md)), 2026-12-07 (3-cell Bright Data with `--wait`, reactive expansion, live `resume`, and `v0.1.0` `export --format v2`, [observation](docs/research/bounded-multicell-live-validation.md)), 2026-12-07 (1-cell `v0.2.0` smoke observing the 7 discovery metadata fields and `export --inside-only --dedupe --format csv` with `stderr` `export_summary`, [observation](docs/research/v020-live-smoke-observation.md)), 2026-12-15 (local `stdio` MCP end-to-end runs with `wait: true` and `wait: false`, multi-cell `--inside-only`/`--dedupe` `csv`/`jsonl` export, and CLI parity, [observation](docs/research/mcp-multicell-live-validation.md)), and 2026-12-16 (1-cell `SIGKILL` mid-flight fail-closed crash probe confirming SQLite integrity and zero duplicate resend on `resume --confirm`, [observation](docs/research/live-midflight-crash-probe.md)); automatic post-crash recovery, live detail enrichment, and the complete end-to-end crawler remain unimplemented/unvalidated. Synthetic fixture identity tests do not establish live-provider identity or behavior. The intended first release starts from one location and expands to neighboring cells based on results, within explicit geographic and work limits.

## First-release direction

- A TypeScript library and CLI with local SQLite checkpoints.
- Operator supplies a coordinate or human-readable location, a keyword, and an explicit radius or bounding box.
- Bright Data infrastructure, with each operator supplying their own API key. Bright Data MCP supports agentic workflows; direct API use is permitted with notice.
- A bounded, resumable crawl with deduplicated results and clear status, errors and coverage limitations.

See the [happy path](docs/happy-path.md), [roadmap](docs/roadmap.md), and [SDLC priorities](docs/sdlc-priorities.md). Coverage is heuristic, not exhaustive; provider behavior and terms still need verification.

## Installation and setup

`v0.3.0` is packaged for local/Git-only checkout use (`"private": true` in [package.json](package.json); not published to npm—do not use `npx maps-reactive-crawler`).

Install [mise](https://mise.jdx.dev/), then clone and verify locally:

```sh
mise trust
mise install
mise exec -- npm ci
mise exec -- npm run check
```

`mise.toml` pins Node `26.13.1` (`engines.node: ">=26 <27"`). `npm run check` runs `npm run typecheck && npm run build && npm test`, compiling `dist/` and marking `dist/cli.js` and `dist/mcp.js` executable (`0o755`). After building, invoke the CLI using any of:

- `mise exec -- node dist/cli.js <command> ...`
- `./dist/cli.js <command> ...` (when Node 26 is active on `PATH`, e.g., via mise shell activation)
- `mise exec -- npm link`, then `maps-reactive-crawler <command> ...` (also exposes `maps-reactive-crawler-mcp` locally)

Tests are offline and require no Bright Data credentials. They cover geometry, traversal, work limits, CLI argument/preview/polling guards, `v0.2.0` discovery metadata extraction and export ergonomics, the local `stdio` MCP server and tool wrappers, and synthetic SQLite durable recovery and result identity across fresh-process restarts. They do not validate a live provider or its multi-cell traversal, identity, retry, billing, lookup, or cancellation contracts.

## Agent Skill

CLI-capable AI coding agents can load the repo-root Agent Skill in [SKILL.md](SKILL.md) (included in the package `files` list). It encodes the safe, approval-gated operator workflow (`location` → read-only `start --preview` → explicit operator spend approval → `start --confirm --wait` / `resume --confirm --wait` → `status` / `cancel` → `export`), fail-closed recovery rules, and stream-separated tabular export where `--format jsonl` and `--format csv` write pure records to `stdout` and one JSON `export_summary` object to `stderr` (capture both streams, e.g., `export --checkpoint ./crawl.db --inside-only --dedupe --format csv > ./places.csv 2> ./export-summary.json`, and inspect `export_summary` for counts, `verifiedIdentity: false`, and partial/unresolved gap caveats).

## Local MCP server (stdio)

For non-shell MCP-enabled AI chat apps, the package ships a thin, zero-dependency local `stdio` MCP server (`maps-reactive-crawler-mcp` at `dist/mcp.js`) wrapping the existing CLI workflow in-process with zero runtime `dependencies`.

Invoke it directly after building:

- `mise exec -- node dist/mcp.js`
- `./dist/mcp.js` (when Node 26 is active on `PATH`)
- `maps-reactive-crawler-mcp` (after `mise exec -- npm link`)

Generic MCP client JSON configuration snippet (pass `BRIGHT_DATA_API_KEY` via client `env`; never embed credentials in tool arguments or checkpoints; if your GUI client launches with a minimal `PATH` that omits `mise`'s Node 26, set `"command"` to the full path from `mise which node`):

```json
{
  "mcpServers": {
    "maps-reactive-crawler": {
      "command": "node",
      "args": ["/absolute/path/to/maps-reactive-crawler/dist/mcp.js"],
      "env": {
        "BRIGHT_DATA_API_KEY": "${BRIGHT_DATA_API_KEY}"
      }
    }
  }
}
```

Exposed tools (8 total):

- `lookup_location` — standalone read-only location lookup (`--json` / `--select`) using an operator-supplied fixture or explicitly configured Nominatim-compatible endpoint.
- `preview_start` / `preview_resume` — read-only cost/limit preview (`--preview`); performs zero credential reads, zero network calls, and zero checkpoint writes.
- `start_crawl` / `resume_crawl` — executes provider `start` / `resume` (`--confirm`, optional `wait: true`; `wait: true` is recommended for bounded 1–3 cell MCP runs, while `wait: false` remains available for step-by-step async polling), gated on explicit `confirm: true` after the operator reviews the corresponding `preview_*` output.
- `crawl_status` — local read-only checkpoint status inspection.
- `cancel_crawl` — cancels local checkpoint state only; it does **not** cancel already-submitted remote provider jobs.
- `export_results` — local read-only export supporting `json`, `jsonl`, and `csv` (with optional `insideOnly` and `dedupe`). For `jsonl` and `csv`, the tool returns a non-lossy `{ format, content, summary }` payload carrying both the exported records (`content`) and the parsed `export_summary` (`summary`).

Boundaries: this server is local `stdio`-only (no HTTP/SSE listener, no hosted or multi-tenant mode, zero runtime dependencies). Unit and integration tests cover the JSON-RPC `stdio` server and tool wrappers offline; an operator local MCP chat app smoke check passed on 2026-12-14 for read-only `preview_start`, and bounded end-to-end live MCP validation succeeded on 2026-12-15 across both `wait: true` and `wait: false` multi-cell runs plus `--inside-only`/`--dedupe` `csv`/`jsonl` export parity ([observation](docs/research/mcp-multicell-live-validation.md)). Paid provider calls over MCP remain gated on explicit `confirm: true` and operator approval.

## Offline operator CLI

Create a minimal local synthetic fixture matching `parseSyntheticFixture` and run `start`, `status`, `resume`, and `export` against a local SQLite checkpoint:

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

mise exec -- node dist/cli.js start --checkpoint ./crawl.db --fixture ./fixture.json --lat 37.77 --lon -122.42 --spacing-m 500 --radius-m 550 --cells 5 --submissions 1 --active-ms 60000
mise exec -- node dist/cli.js status --checkpoint ./crawl.db
mise exec -- node dist/cli.js resume --checkpoint ./crawl.db --fixture ./fixture.json --submissions 5
mise exec -- node dist/cli.js export --checkpoint ./crawl.db
mise exec -- node dist/cli.js export --checkpoint ./crawl.db --inside-only --dedupe --format csv
```

`start` requires `--checkpoint`, `--fixture`, `--lat`, `--lon`, `--spacing-m`, exactly one of `--radius-m` or `--bbox` (`SOUTH,NORTH,WEST,EAST`), and independent `--cells`, `--submissions`, and `--active-ms` limits. `resume` requires the same `--fixture` and only accepts strictly increased `--cells`, `--submissions`, or `--active-ms` limits; it does not change geometry. `status`, `export`, and `cancel --checkpoint ./crawl.db` inspect or cancel an existing checkpoint. This fixture path is offline: no provider or geocoder is called. Keep fixture and checkpoint files local and synthetic.

Coverage is heuristic, not exhaustive. In status, `cells` means neighbors were blocked when results were expanded; it does not necessarily mean the cell limit was reached. Raising a limit does not promote neighbors blocked at expansion. Pending detail work is recorded but is not executed by this path. Export preserves source provenance and separates unverified observations from fixture-verified identity groups; this is not a claim about real-provider identity. See [the happy path](docs/happy-path.md) for further boundaries.

## TypeScript library usage

[package.json](package.json) exports the library entrypoint from `./dist/index.js` (with `./dist/index.d.ts` types). After `npm link` (or importing `./dist/index.js` inside a local checkout), the offline operator functions and geometry helpers exported by [src/index.ts](src/index.ts) can be called directly from TypeScript/ESM:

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

[src/index.ts](src/index.ts) also exports `validateOperatorConfig`, `parseSyntheticFixture`, `cellKey`, `neighbors`, `haversineDistance`, and low-level traversal state helpers (`createTraversal`, `admitNextCell`, `applyDiscoveryResult`, `reportTraversal`, etc.). Note that `start` and `resume` on the library entrypoint operate on synthetic fixture files; guarded Bright Data direct-API execution runs through the CLI (`--provider bright-data`).

### Provider CLI (Bright Data)

Provider `start` and supported `resume` use the direct Bright Data API (Bright Data MCP is optional). Set `BRIGHT_DATA_API_KEY` securely in the process environment for execution; never put credentials in commands, logs, or checkpoints. A real run may incur charges and requires explicit operator approval; implementation and offline tests do not authorize one. Local `status` and `export` inspect provider-bound checkpoints without provider access or credentials.

Pass `--provider bright-data --account NAME --dataset gd_m8ebnr0q2qlklc02fz`, and on `start` also `--keyword TEXT --country CODE --zoom INTEGER --limit-per-input INTEGER` (zoom `0`–`21`, per-input limit `1`–`200`) with the usual geometry and limits. `resume` reads its query, request settings, and geometry from the checkpoint, accepts only increased limits (`--cells`, `--submissions`, `--active-ms`), and rejects stale checkpoint state on acquisition. The legacy `--evidence` option was removed and is rejected.

Agent-first preview and confirmation workflow:

- `--preview` (read-only, exit `0`): validates arguments and prints deterministic JSON (`kind: "preview"`, `invocation`, `estimate`, `notice`, `authorization: "not-authorized"`, `wait`, plus `resume` and optional `gapWarning` on `resume`). It performs zero credential reads (`BRIGHT_DATA_API_KEY` is not required), zero network calls, and zero checkpoint mutations. The computed estimate uses an indicative reference rate of `$1.50` per `1,000` records (`currency: "USD"`, `ratePerThousandRecords: 1.5`, `remainingNewSubmissions`, `maxNewRecords`, `estimatedMaxAmount`, `inFlightObservations`, `assumptions`, `disclaimer`) observed in one run ([observation](docs/research/bounded-live-discovery-observation.md)). This estimate is **not** an account quote or a cost cap; actual charges may differ.
- `--confirm` (non-TTY execution): explicit caller/agent assertion of operator approval for non-interactive execution after reviewing `--preview`. Mutually exclusive with `--preview`. The CLI does not cryptographically or statefully bind `--confirm` to a prior `--preview`; the caller is responsible for ensuring the executed invocation matches what the operator approved.
- Interactive TTY default (neither `--preview` nor `--confirm`): uses an internal terminal-prompt primitive requiring TTY stdin/stdout and `/usr/bin/python3` with POSIX `termios.tcflush`. It displays the preview and prompt, flushes pending terminal input, prints `READY`, and accepts only `yes` followed by Enter; non-TTY or missing terminal support fails closed.
- `--wait` (optional): by default, provider `start` and `resume` stay single-step for async agent control (pausing with `retry-after-pending` or `observation-pending`). With `--wait`, the CLI sleeps through valid numeric `Retry-After` delays and polls `starting`/`running` snapshots every `5,000` ms within the remaining `--active-ms` budget and `20`-observation cap, keeping `activeInterval: false` during sleep, debiting sleep duration against `activeTime`, and failing closed on gaps, HTTP `429`, invalid `Retry-After`, or delays exceeding remaining budget. Passing `--preview --wait` sets `wait: true` in the preview JSON.
- Execution output: provider `start` and `resume` print JSON `{ version: 1, command, status, reason, nextStep }` where `nextStep` is a concise, deterministic, secret-free diagnostic string mapped from `reason` (guiding local `status`, `export`, or approved `resume`, while preserving fail-closed crash recovery).

```sh
# 1. Read-only preview (no credentials, network calls, or checkpoint writes)
mise exec -- node dist/cli.js start --provider bright-data --account acct --dataset gd_m8ebnr0q2qlklc02fz --keyword 'coffee' --country US --zoom 14 --limit-per-input 20 --checkpoint ./crawl.db --lat 37.77 --lon -122.42 --spacing-m 500 --radius-m 1000 --cells 5 --submissions 5 --active-ms 120000 --preview

# 2. Non-TTY execution after explicit operator approval of the previewed invocation (optional --wait)
mise exec -- node dist/cli.js start --provider bright-data --account acct --dataset gd_m8ebnr0q2qlklc02fz --keyword 'coffee' --country US --zoom 14 --limit-per-input 20 --checkpoint ./crawl.db --lat 37.77 --lon -122.42 --spacing-m 500 --radius-m 1000 --cells 5 --submissions 5 --active-ms 120000 --confirm --wait
```

Boundaries and safety caveats:

- The operator owns the Bright Data account, credentials, billing, and collected-data rights; discovery does not establish usage rights.
- Direct API use is permitted with notice (displayed in every preview).
- A local stop or abort does not cancel a remote provider job; preserve known IDs and unresolved gaps for manual investigation rather than automatically resending uncertain work.
- Clean cap-hit cells (`limit_per_input` reached with no malformed/error entries) record an isolated `partial` gap (cannot establish complete coverage) while still expanding eligible cardinal neighbors; malformed or error-bearing partial responses fail closed as global gaps without expansion. Returned places are not strictly filtered to the requested area and may fall outside it.
- Bounded live runs succeeded on 2026-12-05 (one-cell Nominatim + Bright Data, [observation](docs/research/bounded-live-discovery-observation.md)), 2026-12-07 (3-cell reactive expansion, inline `200` and async `202`/`Retry-After` `--wait` polling, live `resume`, and `v0.1.0` `export --format v2`, [observation](docs/research/bounded-multicell-live-validation.md)), 2026-12-07 (1-cell `v0.2.0` smoke observing the 7 discovery metadata fields and `export --inside-only --dedupe --format csv` with `stderr` `export_summary`, [observation](docs/research/v020-live-smoke-observation.md)), 2026-12-15 (end-to-end local `stdio` MCP runs across `wait: true` and `wait: false`, multi-cell `--inside-only` filtering and `--dedupe` grouping, and CLI export parity, [observation](docs/research/mcp-multicell-live-validation.md)), and 2026-12-16 (1-cell `SIGKILL` mid-flight fail-closed crash probe confirming SQLite integrity and zero duplicate resend on `resume --confirm`, [observation](docs/research/live-midflight-crash-probe.md)); automatic post-crash recovery, live detail lookup, and the complete end-to-end crawler remain unimplemented/unvalidated.
- All automated tests are offline and use synthetic fixtures/transports (no live or paid provider calls). Polling safety is fixture-tested across single-step pauses and bounded `--wait` sleep/poll loops; cross-resume spacing, aggregate cost bounds, provider cadence, contracts, rights, and account pricing remain live-readiness questions requiring separate operator authorization. See the [polling safety workstream](docs/workstreams/2026-11-28-provider-polling-safety/brief.md).

The [.env.example](.env.example) file contains a placeholder, not a working integration. Never commit credentials, provider data, location caches, or checkpoint files. Live provider calls may incur charges and require explicit operator approval.

## Contributing and license

Contributions are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md), [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) and [SECURITY.md](SECURITY.md). Licensed under [MIT](LICENSE). The license does not itself grant rights to redistribute collected data.

### Result export

`exportResults({ checkpoint })` and `export --checkpoint PATH` emit the rich `version: 2` JSON projection by default (`--format json` is equivalent; the legacy `v1`/`v2` format split was removed). Supported formats are `--format json` (default), `--format jsonl`, and `--format csv`. Export projects stored checkpoint fields with zero extra detail requests: missing names and coordinates are `null` with `not_present` field status, while seven optional top-level discovery metadata fields (`address`, `url`, `category`, `rating`, `reviewsCount`, `phoneNumber`, `website`) are projected as flat nullable properties (unverified discovery metadata, not a provider completeness guarantee or data-rights grant).

- **Boundary filtering (`--inside-only` / `insideOnly: true`)**: by default, export retains all returned places (`returnedPlacesFiltered: false`). Opting in with `--inside-only` filters exported rows to `classification === 'inside'` (excluding `outside` and `unverified` coordinates) while reporting raw vs. filtered counts (`rawObservations`, `insideObservations`, `outsideObservations`, `unverifiedObservations`, `exportedObservations`) in `projection.counts` and setting `projection.caveats.returnedPlacesFiltered: true`. Raw checkpoint rows and `OperatorStatus` remain unchanged.
- **Provider place-ID grouping (`--dedupe` / `dedupe: true`)**: groups exported rows by provider-reported `place_id` (`candidateId`), explicitly labeled `mode: "provider_place_id"` with `verifiedIdentity: false` and per-cell provenance (`observationCount`, `sourceCells`, `observationIds`). This is a convenience grouping, not independently verified canonical identity.
- **Stream separation (`--format jsonl` and `--format csv`)**: `stdout` emits pure records (one compact JSON object per line for `jsonl`, RFC 4180 CSV with a header row for `csv`) and `stderr` emits a single JSON `export_summary` object carrying `projection` counts/caveats (including `hasPartialOrUnresolvedGaps`) and compact `status`. For default/explicit `--format json`, `stdout` emits the full JSON document and `stderr` is empty on success.

Each occurrence retains provenance, and its detail state reflects associated persisted work (pending mapped to `not_attempted`, legacy absent metadata to `unknown`; it does not prove an occurrence was requested). Discovery gaps can include detail-origin blockers also in detail gaps. Coverage remains non-exhaustive.

### Standalone location selection

Before a coordinate-start crawl, exercise selection with a **local synthetic fixture**:

```sh
mise exec -- node dist/cli.js location --text 'Synthetic place' --country GB --fixture synthetic-locations.json
```

The JSON fixture has this shape: `{"attribution":"Synthetic source","candidates":[{"label":"Synthetic place","country":"GB","latitude":51.1,"longitude":-0.1}]}`.
`location` remains a separate command from `start` (pass the chosen coordinates and country to `start`; selection is not consent to a crawler provider call):

- **Interactive TTY default** (when stdin and stdout are TTYs and neither `--json` nor `--select` is given): displays country, attribution, and numbered candidates, prompts for a candidate number and explicit `yes` confirmation, and outputs the confirmed selection as JSON.
- **Non-TTY or `--json` listing**: outputs machine-readable JSON `{"country": "...", "attribution": "...", "candidates": [{"index": 1, "label": "...", "country": "...", "latitude": ..., "longitude": ...}]}` with 1-based `index`. It never auto-selects a candidate and never treats piped stdin as confirmation; `attribution` is always emitted for both fresh and cached results.
- **Deterministic `--select N`**: given a positive 1-based integer `N`, selects that candidate and outputs `{"country": "...", "latitude": ..., "longitude": ..., "label": "...", "attribution": "..."}` (preserving `attribution` for both fresh and cached results), failing if `N` is invalid or exceeds the returned candidates.

```sh
# Non-interactive candidate listing and deterministic selection
mise exec -- node dist/cli.js location --text 'Synthetic place' --country GB --fixture synthetic-locations.json --json
mise exec -- node dist/cli.js location --text 'Synthetic place' --country GB --fixture synthetic-locations.json --select 1
```

For an operator-authorized Nominatim-compatible Search service, configure all three options explicitly; there is no default endpoint, cache directory, or identifying User-Agent:

```sh
mise exec -- node dist/cli.js location --text 'Example' --country GB --endpoint 'https://your-authorized-service.example/search' --cache ./location-cache --user-agent 'YourApplication/1.0 (operator contact)'
```

Do not combine these options with `--fixture`. The endpoint is the complete Search URL without query parameters or credentials. The operator must identify the application and contact in the User-Agent, ensure authorization, review and comply with the chosen service's current usage policy, rate limits, attribution and data obligations, and avoid sensitive queries. In particular, the public Nominatim service has its own limits and restrictions; this local cache and spacing cannot coordinate other applications or machines and do not establish policy compliance. No lookup is made until this command is run. Search results and attribution appear for both fresh and cached results. In interactive TTY mode without `--json`/`--select`, selection requires terminal confirmation; non-TTY/`--json`/`--select` modes return structured JSON for operator or agent consumption without starting a crawl or touching crawler credentials or checkpoints.

The cache directory contains location queries/results and coordination metadata; protect it as potentially sensitive. To delete cached data, stop all location commands using that directory and delete the directory. Locks are not automatically broken after a crash. For a held `<hash>.lock` cache lock or `attempt.lock`, first stop and verify termination of **all** processes using the shared directory and ensure no request remains in flight; only then remove the stale lock directory. Preserve `attempt-time.json` when recovering a lock so request spacing remains enforced. Never remove a lock while its owner may still run, and do not share a cache directory across hosts where process termination cannot be verified.
