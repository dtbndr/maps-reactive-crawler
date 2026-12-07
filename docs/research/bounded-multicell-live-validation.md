# Bounded multi-cell live validation (2026-12-07)

Operator-authorized live validation runs of the direct Bright Data API path (`--confirm --wait`), checkpoint `resume`, and `export --format v2`. These are bounded single-operator observations, not provider contracts, billing quotes, or coverage guarantees. No raw payloads, snapshot IDs, place names, place IDs, phone numbers, or credentials are recorded here.

## Setup

- Base code: `main` at `b5e3833` (Runs 1–2), followed by the evidenced P1 clean cap-hit expansion fix (Run 3), using the operator's local `BRIGHT_DATA_API_KEY` and dataset `gd_m8ebnr0q2qlklc02fz`.
- Common geometry: seed `(53.959965, -1.087298)` (central York, `GB`), `--spacing-m 1000`, `--radius-m 1100` (5 eligible cells: `0,0` and its 4 cardinal neighbors `0,1`, `0,-1`, `1,0`, `-1,0`; diagonals are ~1,414 m > 1,100 m), `--cells 3`.

## Runs 1–2: Pre-fix live probes and evidenced P1 finding

1. **Run 1 (`bookshop`, `--zoom 15`, `--limit-per-input 25`, `--submissions 1`, `--wait`):**
   - Lifecycle: `POST /datasets/v3/scrape` returned HTTP `202` with a 20-character snapshot ID and `Retry-After: 10`. `--wait` slept through `Retry-After` and polled progress to `ready` in a single invocation (~103 s wall time, `102,253 ms` recorded active time, exit `0`).
   - Counts (`export --format v2`): `25` unverified observations (`25` unique `candidateId`s, `0` verified places); `name` present `25/25`, `coordinate` present `25/25`, `detailState: "not_attempted"` `25/25`.
   - Boundary classification: `24` `inside` (`<= 1,100 m`), `1` `outside` (`1,387 m`; min `196 m`, median `385 m`, max `1,387 m`).
   - Outcome: `25` records equaled `limit_per_input`, recording an isolated `partial` gap and halting without expanding neighbors (`reason: "gap"`, `frontier.queued: []`).

2. **Run 2 (`public library`, `--zoom 16`, `--limit-per-input 25`, `--submissions 1`, `--wait`):**
   - Lifecycle: HTTP `202` with a 21-character snapshot ID and `Retry-After: 10`; `--wait` slept and polled to completion in ~121 s wall time (`121,534 ms` recorded active time, exit `0`).
   - Counts (`export --format v2`): `25` unverified observations (`25` unique `candidateId`s, `0` verified places); `name` present `25/25`, `coordinate` present `25/25`, `detailState: "not_attempted"` `25/25`.
   - Boundary classification: **`5` `inside`, `20` `outside`** (min `177 m`, median `2,621 m`, max **`9,517 m`**).
   - Outcome: even at `zoom 16` with only `5` places inside `1,100 m`, Google Maps / Bright Data broadened radially out to `9.5 km` to fill `limit_per_input: 25`, again recording `partial` and blocking all neighbor expansion.

### Evidenced P1 fix

Live Runs 1–2 (together with the 2026-12-05 run) showed that `body.length >= limit_per_input` is normal Bright Data / Google Maps behavior rather than a rare dense-seed edge case. Blocking neighbor expansion and halting the runner on a clean cap-hit prevented multi-cell crawling on the supported happy path.

Minimal fix implemented and offline-verified (`655/655` tests):
- **Clean cap-hit** (`body.length >= limit_per_input`, `candidates.length > 0`, zero malformed or `'error'` entries): keeps cell outcome `partial` and an isolated `partial` discovery gap (never falsely reporting `complete`), while enabling cardinal neighbor expansion (`expand: true`) and allowing queued cells and `resume` to proceed.
- **Malformed or error-bearing partial response** (`incomplete === true`): records a `global` `partial` discovery gap with `expand: false` and remains fail-closed.

## Run 3: Multi-cell reactive expansion + live `resume` (post-fix)

Query: `bookshop`, `GB`, `--zoom 15`, `--limit-per-input 10`, `--cells 3`, `--active-ms 240000` (Stage 1) → `600000` (Stage 2).

### Observed lifecycle

1. **Stage 1 (`start --submissions 1 --wait --confirm`):**
   - Cell `0,0` completed in ~60 s wall time (`59,980 ms` recorded active time, exit `0`) via an **inline HTTP `200`** response (`inlineResult: true`, no snapshot ID).
   - Retained `10` candidates with an isolated `partial` gap on `0,0`, reactively admitted and queued `["0,-1", "0,1"]` (`admitted: 3`), recorded `blocked: ["-1,0", "1,0"]` at `--cells 3`, and stopped cleanly at `reason: "submission-limit"` (`headline: "submissions"`, `conditions: ["cells", "submissions"]`).
2. **Checkpoint boundary (`resume --preview`, read-only):**
   - Verified `submissionsUsed: 1`, `inFlightObservations: 0`, `remainingNewSubmissions: 2`, `maxNewRecords: 20`, indicative max `$0.03` USD, and `gapWarning` with zero mutations or network calls.
3. **Stage 2 (`resume --submissions 3 --active-ms 600000 --wait --confirm`):**
   - Loaded the live SQLite checkpoint without replaying `0,0`, ran both queued neighbors in ~126 s wall time (cumulative recorded active time `185,551 ms`, exit `0`):
     - Cell `0,1`: **inline HTTP `200`** (`inlineResult: true`), `10` records, isolated `partial` gap.
     - Cell `0,-1`: **HTTP `202`** with 21-character snapshot ID and `Retry-After: 10`; `--wait` slept and polled progress to `ready`, retrieved `10` records, isolated `partial` gap.
   - Ended with `counters: { admitted: 3, submissions: 3 }`, `frontier: { queued: [], running: [], parked: [], blocked: ["-1,0", "1,0"], discoveryExhausted: false }`, `reason: "submission-limit"`.

### Structural evidence (`export --format v2`, counts only)

- Total observations: `30` unverified (`10` from `0,0`, `10` from `0,1`, `10` from `0,-1`), `0` verified places.
- Cross-cell overlap (`candidateId` / `place_id`): `13` unique `candidateId`s across `30` observations (`3` seen in 1 cell, `3` seen in 2 cells, `7` seen in all 3 cells; `10` unique `candidateId`s observed across multiple cells, each occurrence preserved with distinct `sourceCell`, `attemptId`, `observationId`, and `occurrence`).
- Field presence: `name` present `30/30`, `coordinate` present `30/30`, `detailState: "not_attempted"` `30/30`.
- Boundary classification (Run 3): `30/30` `inside` (`<= 1,100 m`; min `196 m`, median `321 m`, max `517 m`).
- CLI `status` and `export --format v2` both exited `0` locally against the provider-bound checkpoint without credentials or network access.

## Cost and limits of this evidence

- Indicative records across all three 2026-12-07 runs: `25 + 25 + 30 = 80` records (indicative ~$0.12 USD total at `$1.50 / 1,000` records; Run 3 alone was `30` records ≈ `$0.045` USD). This is an indicative reference calculation, not an account quote or cap.
- What is now observed live: both inline HTTP `200` and async HTTP `202` + `Retry-After: 10` + `--wait` polling; reactive multi-cell expansion and `--cells` blocking; live `resume` across a SQLite checkpoint boundary; cross-cell repeated observations; and `inside`/`outside` coordinate classification on returned places.
- What remains unvalidated live: live mid-flight crash recovery, live `detail` lookup/enrichment, returned-place filtering policy, provider billing/account quotes, HTTP `429` / error-response handling, and exhaustive coverage.
