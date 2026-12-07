# Bounded 1-cell v0.2.0 live smoke observation (2026-12-07)

Operator-authorized 1-cell bounded live smoke check of `v0.2.0` discovery metadata extraction and local `export --inside-only --dedupe --format csv` (`stdout` CSV + `stderr` `export_summary`). This is a single-operator observation, not a provider contract, billing quote, or coverage guarantee. No raw payloads, snapshot IDs, place names, place IDs, addresses, phone numbers, URLs, or credentials are recorded here.

## Setup

- Code revision: `49d9310` on `ws/agent-skill-v020-readiness` (merged to `main` via `79b688c`), using the operator's local `BRIGHT_DATA_API_KEY` and dataset `gd_m8ebnr0q2qlklc02fz`.
- Command shape: `start --provider bright-data --keyword bookshop --country GB --lat 53.959965 --lon -1.087298 --zoom 15 --limit-per-input 10 --spacing-m 1000 --radius-m 1100 --cells 1 --submissions 1 --active-ms 240000 --account operator --dataset gd_m8ebnr0q2qlklc02fz --confirm --wait` against a temporary SQLite checkpoint outside the repository.
- Pre-run read-only `--preview --wait`: exited `0` (`kind: "preview"`, `authorization: "not-authorized"`, `wait: true`, `estimatedMaxAmount: 0.015` USD at the indicative `$1.50/1,000` reference rate) with no network call or checkpoint creation.

## Observed live `start --confirm --wait`

- Exit code `0`, `73,266 ms` recorded active time, empty `stderr`.
- Output JSON: `version: 1`, `command: "start"`, `reason: "submission-limit"`, `status.state: "idle"`, `headline: "submissions"`, `conditions: ["cells", "submissions"]`, `counters: { admitted: 1, submissions: 1 }`, `discoveryGaps: 1` (isolated cap-hit `partial` gap), `detailGaps: 0`, and a non-empty `nextStep` diagnostic string.

## Observed local `export --inside-only --dedupe --format csv`

- Exit code `0`; `stdout` emitted `17` consistent RFC 4180 CSV columns and `10` data rows.
- All 7 `v0.2.0` nullable discovery metadata columns were present and populated on live data:
  - `address`: `10/10`
  - `url`: `10/10`
  - `category`: `10/10`
  - `rating`: `10/10`
  - `reviewsCount`: `10/10`
  - `website`: `9/10`
  - `phoneNumber`: `7/10`
- `stderr` emitted a single JSON `export_summary` object (`version: 2`, `type: "export_summary"`, `format: "csv"`):
  - `projection.counts`: `rawObservations: 10`, `insideObservations: 10`, `outsideObservations: 0`, `unverifiedObservations: 0`, `exportedObservations: 10`, `uniqueProviderPlaceIds: 10`.
  - `projection.dedupe`: `mode: "provider_place_id"`, `verifiedIdentity: false`.
  - `projection.caveats`: `exhaustive: false`, `returnedPlacesFiltered: true`, `hasPartialOrUnresolvedGaps: true`.
  - `status.state`: `"idle"`.

## Cleanup and what this smoke did not validate

- Temporary checkpoint, CSV, and `export_summary` files were deleted immediately after structural verification.
- Because this was a single-cell run where all 10 returned places fell inside the `1,100 m` radius, it did **not** validate multi-cell cross-cell `v0.2.0` live deduplication/merging, live `--inside-only` filtering out `outside` rows, live mid-flight crash recovery, live detail enrichment, provider field completeness guarantees, billing caps, or exhaustive coverage.
