# Separate Bright Data webhook implementation

This documents static code in `bttrld-prspct-lst-bldr`, not a current provider contract or live validation. No provider calls were made. It concerns newer non-Maps collectors, not the legacy Maps discovery path, which uses polling; see [Maps snapshot lifecycle](legacy-maps-snapshot-lifecycle.md) and [legacy reactive crawl](legacy-reactive-crawl.md). Source paths below are relative to that reference repository.

## Trigger and routing

The worker constructs a POST to `/datasets/v3/trigger` with `dataset_id`, `notify=true`, and an `endpoint` whose value is URL-encoded from the configured webhook base plus `/api/webhooks/brightdata/{collector}?batch_id={batchId}`. It also sets `include_errors=true`, `format=json` and `uncompressed_webhook=true`, sends an array of URL inputs, authenticates the outgoing request with a bearer token and reads `snapshot_id` (`packages/workers/src/clients/brightdata.ts:45–82`). Its collector-specific functions cover web crawling and social collectors rather than Maps (`packages/workers/src/clients/brightdata.ts:85–165`). This is an implementation's syntax, not a promise that the provider currently accepts it for any collector.

The backend mounts the webhook router at `/api/webhooks` after session middleware and before protected routers (`packages/backend/src/index.ts:15–30`). The router accepts `POST /brightdata/:collector` with a 50 MB JSON limit and uses the `batch_id` query parameter to look up batch items (`packages/backend/src/routes/webhooks.ts:137–157`). No signature, shared-secret or caller-authentication check is visible in the inspected mount and handler. This is not an audit of middleware, network or proxy protections, nor a claim about provider authentication capabilities.

## Processing and limits

The processor wraps a single item as an array, resolves self-described identity first, or matches an item URL against stored batch-item URLs (`packages/pipeline/src/utils/brightdata-webhook-processor.ts:23–65`). The handler records unmatched items and can fail submitted items when none match (`packages/backend/src/routes/webhooks.ts:39–63,159–163`). It reconciles ready items before executing effects, suppresses certain effects for previously ready items, and returns 200 on success or 500 on exception (`packages/backend/src/routes/webhooks.ts:103–132,165–197`). This is local duplicate handling, not proof of transactional atomicity or exactly-once delivery; identity matching and unauthenticated-looking routing warrant security review before reuse.

The code does not establish provider webhook support for Maps, callback authenticity, delivery schema, retries or ordering. External deployment configuration and live behavior were not inspected or validated.
