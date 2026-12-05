# Bounded live discovery: first observed run (2026-12-05)

One operator-run, separately approved live run of the connected path: Nominatim location lookup, then Bright Data submit, resume and export. This is a single observation, not a provider contract, guarantee or coverage claim. No raw payloads, snapshot IDs, place names, place IDs, phone numbers or credentials are recorded here.

## Setup

- Code: `ws/bounded-live-discovery` at `bdfeb3a`, run from the operator's terminal with their own `BRIGHT_DATA_API_KEY`.
- Location: text `Leeds`, country `GB`. Nominatim (`https://nominatim.openstreetmap.org/search`) returned three `GB` candidates; the operator picked and confirmed the first (West Yorkshire, LS1 6AL).
- Request: keyword `pub`, dataset `gd_m8ebnr0q2qlklc02fz`, zoom 15, `limit_per_input` 10, spacing 1000 m, radius 500 m, limits 1 cell, 1 submission, 180,000 ms active time.

## Observed lifecycle

1. **Submit** (`POST /datasets/v3/scrape`): the call was held open about 61 s (61,143 ms of recorded active time), then returned HTTP 202 with a 21-character snapshot ID and `Retry-After: 10` (decimal seconds). The CLI persisted the ID and the not-before time, then stopped with `retry-after-pending`: exit code 0, no early poll, no resubmit.
2. **Resume** (progress check, then snapshot download), run several minutes after start with fresh confirmation: it completed in about 2.0 s (cumulative active time 63,135 ms). The snapshot was ready, 10 records were downloaded and persisted, and the cell finished with `discoveryExhausted: true` and 1 submission. The exact number of progress requests was not recorded.
3. **Gap:** an isolated `partial` discovery gap was recorded because 10 records equals `limit_per_input`, so the cell may be capped and is not expanded. This is the designed behavior, not a failure.

## Structural evidence (`export --format v2`, counts only)

- Observations: 10 unverified, 0 verified places.
- `name` present 10/10; `place_id` present and unique 10/10; `lat`/`lon` present 10/10.
- Detail state `not_attempted` 10/10 (no detail requests were made).
- Other response fields (for example `business_details`, `phone_number`) were not inspected: the mapping discards them and no structural observer exists. This remains an unknown.

## Cost and limits of this evidence

- Cost: the Bright Data dashboard shows 10 records for this run. Recorded as $0.015, estimated at $1.50 per 1,000 records. The dashboard did not yet show a charge at the time of recording; this is an estimate, not an account quote or a cap.
- One cell does not demonstrate multi-cell traversal, crash recovery against the live provider, exhaustive coverage, returned-place boundary filtering or account billing limits.
- `Retry-After: 10` on a 202 submission is one observation; cadence for repeated polling is still unknown.

## Observed gaps (not blocking; track as issues if wanted)

- P2: `location` is a separate command, not a `start` option, and needs a real terminal on stdout.
- P2: the `--evidence` JSON repeats the full invocation for every `start` and `resume`.
- P2: there is no built-in wait loop across `retry-after-pending`; the operator re-runs `resume`.
- P3: `test/bright-data-deadline-abort.test.mjs` uses 50 ms deadlines and failed once under parallel load; it passed on rerun and alone.
