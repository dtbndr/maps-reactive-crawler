# Legacy Maps snapshot lifecycle

This is static research, not a provider contract or live validation. No provider calls were made. For geometry, reactive-loop reachability and the wider legacy context, see [legacy reactive crawl](legacy-reactive-crawl.md). Paths below are relative to the named local reference repository roots.

## Reachable batch flow

In `bttrld-prspct-bldr`, the Maps service converts grid locations to latitude, longitude, zoom, keyword and country fields and posts a single batch to `/datasets/v3/trigger` with `include_errors=true&type=discover_new&discover_by=location`; it extracts `snapshot_id` from the response (`backend/src/services/maps.js:55–81`). The handler stores that shared handle on grid cells and the search query after the trigger and starts the detached batch processor (`backend/src/controllers/company/search.js:95–125`). A handle is not proof of completion or a per-result identity. A crash after remote acceptance but before persistence can leave work without a locally recorded handle; no trigger idempotency mechanism is visible in this path.

The detached processor merely records polling/pending and returns; its comments delegate polling to the frontend (`backend/src/services/gridCrawler.js:116–140`). Progress checks use `/datasets/v3/progress/{snapshotId}`; ordinary request errors become `building`, while circuit-breaker errors are surfaced as errors. The download method checks progress again and requests `/datasets/v3/snapshot/{snapshotId}?format=json` when ready (`backend/src/services/maps.js:94–125`). A best-effort local archive and result insertion follow. This is polling, not a Maps webhook registration.

A significant static readiness hazard: the download method returns an empty data array for non-ready status (`backend/src/services/maps.js:117–120`), while the fetch handler checks only that data is an array before processing (`backend/src/controllers/company/searchQueries.js:326–340`). An early fetch can therefore proceed as though results were ready. Record duplicate suppression does not establish atomic result processing or exactly-once triggering.

The separate `bttrld-prspct-lst-bldr` legacy Maps service uses the same trigger shape and polling pattern, including the non-ready empty array (`packages/backend-legacy/src/services/maps.ts:83–99,127–158`). Its separate reactive-cell loop should not be confused with the reachable batch flow; see the existing handoff for its wiring and limitations.

## Boundaries

Neither inspected Maps trigger supplies notification parameters. This observation does not rule out external configuration or other integrations. Provider acceptance on timeout, current snapshot semantics, retry behavior and recovery across crashes remain unverified. The separate newer non-Maps callback code is described in [Bright Data webhook implementation](bright-data-webhook-implementation.md); it does not establish Maps callback support.
