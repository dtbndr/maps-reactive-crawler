# Maps Reactive Crawler

An early-stage operator-run, open-source Google Maps spatial crawler. The bounded traversal and SQLite recovery path have an operator CLI and an offline-tested guarded direct-provider path; live-provider behavior and location resolution remain unverified. Synthetic fixture identity tests do not establish live-provider identity or behavior. The intended first release starts from one location and expands to neighboring cells based on results, within explicit geographic and work limits.

## First-release direction

- A TypeScript library and CLI with local SQLite checkpoints.
- Operator supplies a coordinate or human-readable location, a keyword, and an explicit radius or bounding box.
- Bright Data infrastructure, with each operator supplying their own API key. Bright Data MCP supports agentic workflows; direct API use is permitted with notice.
- A bounded, resumable crawl with deduplicated results and clear status, errors and coverage limitations.

See the [happy path](docs/happy-path.md), [roadmap](docs/roadmap.md), and [SDLC priorities](docs/sdlc-priorities.md). Coverage is heuristic, not exhaustive; provider behavior and terms still need verification.

## Development setup

Install [mise](https://mise.jdx.dev/), then:

```sh
mise trust
mise install
mise exec -- npm ci
mise exec -- npm run check
```

`mise.toml` pins Node 26.13.1, the latest LTS release verified at setup. Run commands under `mise exec --` or enable the mise shell integration. Tests are offline and require no Bright Data credentials. They cover geometry, traversal, work limits, and synthetic SQLite durable recovery and result identity across fresh-process restarts. They do not validate a live provider or its identity, retry, billing, lookup, or cancellation contracts.

## Offline operator CLI

Build the CLI and run it with a local versioned synthetic fixture and checkpoint:

```sh
mise exec -- npm run build
mise exec -- node dist/cli.js start --checkpoint ./crawl.db --fixture ./fixture.json --lat 37.77 --lon -122.42 --spacing-m 500 --radius-m 1000 --cells 20 --submissions 20 --active-ms 60000
mise exec -- node dist/cli.js status --checkpoint ./crawl.db
mise exec -- node dist/cli.js resume --checkpoint ./crawl.db --fixture ./fixture.json --submissions 40
mise exec -- node dist/cli.js export --checkpoint ./crawl.db
```

`start` requires one coordinate, spacing, exactly one radius or bounding box, and independent cell, submission and active-time limits. `resume` requires the same fixture and only accepts explicitly increased limits; it does not change geometry. `status` and `export` inspect an existing checkpoint. This fixture path is offline: no provider or geocoder is called. Keep fixture and checkpoint files local and synthetic.

Coverage is heuristic, not exhaustive. In status, `cells` means neighbors were blocked when results were expanded; it does not necessarily mean the cell limit was reached. Raising a limit does not promote neighbors blocked at expansion. Pending detail work is recorded but is not executed by this path. Export preserves source provenance and separates unverified observations from fixture-verified identity groups; this is not a claim about real-provider identity. See [the happy path](docs/happy-path.md) for further boundaries.

Provider `start` and supported `resume` use the direct Bright Data API (Bright Data MCP is optional). Set `BRIGHT_DATA_API_KEY` securely in the process environment for execution; never put credentials in commands, logs, or checkpoints. A real run may incur charges and requires explicit operator approval; implementation and offline tests do not authorize one. Local `status` and `export` inspect provider-bound checkpoints without provider access or credentials.

Pass `--provider bright-data --account NAME --dataset gd_m8ebnr0q2qlklc02fz`, and on `start` also `--keyword TEXT --country CODE --zoom INTEGER --limit-per-input INTEGER` (zoom `0`–`21`, per-input limit `1`–`200`) with the usual geometry and limits. `resume` reads its query, request settings, and geometry from the checkpoint, accepts only increased limits (`--cells`, `--submissions`, `--active-ms`), and rejects stale checkpoint state on acquisition. The legacy `--evidence` option was removed and is rejected.

Agent-first preview and confirmation workflow:

- `--preview` (read-only, exit `0`): validates arguments and prints deterministic JSON (`kind: "preview"`, `invocation`, `estimate`, `notice`, `authorization: "not-authorized"`, `wait`, plus `resume` and optional `gapWarning` on `resume`). It performs zero credential reads (`BRIGHT_DATA_API_KEY` is not required), zero network calls, and zero checkpoint mutations. The computed estimate uses an indicative reference rate of `$1.50` per `1,000` records (`currency: "USD"`, `ratePerThousandRecords: 1.5`, `remainingNewSubmissions`, `maxNewRecords`, `estimatedMaxAmount`, `inFlightObservations`, `assumptions`, `disclaimer`) observed in one run ([observation](docs/research/bounded-live-discovery-observation.md)). This estimate is **not** an account quote or a cost cap; actual charges may differ.
- `--confirm` (non-TTY execution): explicit caller/agent assertion of operator approval for non-interactive execution after reviewing `--preview`. Mutually exclusive with `--preview`. The CLI does not cryptographically or statefully bind `--confirm` to a prior `--preview`; the caller is responsible for ensuring the executed invocation matches what the operator approved.
- Interactive TTY default (neither `--preview` nor `--confirm`): uses an internal terminal-prompt primitive requiring TTY stdin/stdout and `/usr/bin/python3` with POSIX `termios.tcflush`. It displays the preview and prompt, flushes pending terminal input, prints `READY`, and accepts only `yes` followed by Enter; non-TTY or missing terminal support fails closed.
- `--wait` (optional): by default, provider `start` and `resume` stay single-step for async agent control (pausing with `retry-after-pending` or `observation-pending`). With `--wait`, the CLI sleeps through valid numeric `Retry-After` delays and polls `starting`/`running` snapshots every `5,000` ms within the remaining `--active-ms` budget and `20`-observation cap, keeping `activeInterval: false` during sleep, debiting sleep duration against `activeTime`, and failing closed on gaps, HTTP `429`, invalid `Retry-After`, or delays exceeding remaining budget. Passing `--preview --wait` sets `wait: true` in the preview JSON.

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
- Dense seeds may be capped (`limit_per_input`) and cannot establish complete coverage; returned places are not strictly filtered to the requested area.
- One bounded one-cell live run succeeded on 2026-12-05 ([observation](docs/research/bounded-live-discovery-observation.md)); multi-cell live traversal, live recovery, and the complete end-to-end crawler remain unvalidated.
- All automated tests are offline and use synthetic fixtures/transports (no live or paid provider calls). Polling safety is fixture-tested across single-step pauses and bounded `--wait` sleep/poll loops; cross-resume spacing, aggregate cost bounds, provider cadence, contracts, rights, and account pricing remain live-readiness questions requiring separate operator authorization. See the [polling safety workstream](docs/workstreams/2026-11-28-provider-polling-safety/brief.md).

The example environment file contains a placeholder, not a working integration. Never commit credentials, provider data or checkpoint files. Live provider calls may incur charges and require explicit operator approval.

## Contributing and license

Contributions are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md), [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) and [SECURITY.md](SECURITY.md). Licensed under [MIT](LICENSE). The license does not itself grant rights to redistribute collected data.

### Optional v2 result export

The default `exportResults({ checkpoint })` and `export --checkpoint PATH` remain v1. Opt in with `exportResults({ checkpoint, format: 'v2' })` or `export --checkpoint PATH --format v2`. V2 projects stored fields, not new detail requests: missing names and coordinates are null with `not_present` field status. Candidate IDs themselves remain unverified, even when a separate explicitly fixture-verified canonical key was persisted to group occurrences; only verified keys are grouped. Each occurrence retains provenance. Its detail state reflects associated persisted work, with pending mapped to `not_attempted` and legacy absent metadata to `unknown`; it does not prove an occurrence was requested. Discovery gaps can include detail-origin blockers also in detail gaps. Coverage remains non-exhaustive and returned places are not strictly filtered to the requested area.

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
