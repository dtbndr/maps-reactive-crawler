# First-release happy path

Status: **target, not implemented end to end**. The offline bounded traversal core, synthetic durable-recovery/result-identity behavior, fixture-backed operator CLI and guarded direct-provider discovery path are implemented and fixture-tested. Standalone location selection supports both interactive TTY confirmation and machine-readable non-TTY/`--json` listing plus `--select N` for synthetic fixtures and an explicitly selected Nominatim-compatible service. Provider `start` and `resume` support read-only `--preview` (deterministic JSON + indicative `$1.50/1,000`-record estimate), explicit non-TTY `--confirm` (or interactive TTY `yes` fallback), optional bounded `--wait` polling alongside the single-step default, and a deterministic, secret-free `nextStep` diagnostic string on execution JSON output. Bounded live runs succeeded on 2026-12-05 (one-cell Nominatim + Bright Data, [observation](research/bounded-live-discovery-observation.md)) and 2026-12-07 (3-cell reactive expansion, `--wait` polling, live `resume`, and `export --format v2`, [observation](research/bounded-multicell-live-validation.md)); live crash recovery, live detail lookup, and returned-place filtering remain unvalidated. Applicable provider contracts, full live result fields, returned-place boundary semantics and the operator's location-service terms remain to be established. See the [offline CLI instructions](../README.md#offline-operator-cli) for the supported coordinate-based fixture path.

1. The operator installs the tool and configures their own Bright Data API key securely.
2. The operator supplies a search keyword, country as required by the verified provider, and either a latitude/longitude pair or a human-readable location. A human-readable location is resolved and displayed; ambiguity must not be silently guessed.
3. The operator explicitly supplies a geographic radius or bounding box and independent bounds on work such as provider calls/cells and elapsed time. Validate inputs and communicate the resolved location and estimated limits before collecting.
4. The crawler begins with **one seed cell**, collects location results, persists state and deduplicates places, and queues eligible north/south/east/west neighbors when raw results are nonempty. It continues until the queue is exhausted or an explicit limit, cancellation or failure stops it.
5. The operator can inspect status, resume an interrupted crawl where supported, and export results with provenance and an honest stop reason. Failures are not treated as empty results. Credentials never appear in output.

## Acceptance boundaries

- Offline tests exercise the bounded traversal and synthetic durable state/recovery behavior, including restart and fixture-declared verified identity. They do not demonstrate an end-to-end crawler or live provider semantics.
- Implemented offline eligibility checks constrain cell centers to the configured geographic bounds. Default export retains all returned places unfiltered; opt-in `--inside-only` filters exported rows to `classification === 'inside'` while reporting raw vs. filtered counts (`rawObservations`, `insideObservations`, `outsideObservations`, `unverifiedObservations`, `exportedObservations`). Unverified/missing coordinates are excluded by `--inside-only`; do not claim strict live place boundaries without reliable provider coordinates.
- Clearly explain that spatial expansion can miss disconnected areas and provider results may be incomplete; it is not exhaustive coverage.
- A real bounded end-to-end run is separately approved by the operator and may incur charges. No paid calls are part of default tests.
- MCP supports agentic workflows; it is not a requirement for an LLM to run the scheduler. Direct API usage is allowed with notice and must be documented.

## Result export

`exportResults({ checkpoint })` and `export --checkpoint PATH` emit the rich `version: 2` JSON projection by default (`--format json` is equivalent; the legacy `v1`/`v2` format split was removed). Supported formats are `--format json` (default), `--format jsonl`, and `--format csv`. Export projects stored checkpoint fields with zero extra detail requests: missing names and coordinates are `null` with `not_present` field status, while seven optional top-level discovery metadata fields (`address`, `url`, `category`, `rating`, `reviewsCount`, `phoneNumber`, `website`) are projected as flat nullable properties (unverified discovery metadata, not a provider completeness guarantee or data-rights grant).

- `--inside-only` (`insideOnly: true`) filters exported rows to `classification === 'inside'` while reporting raw vs. filtered counts in `projection.counts` and setting `projection.caveats.returnedPlacesFiltered: true`; default export retains all returned places unfiltered and `OperatorStatus` remains unchanged.
- `--dedupe` (`dedupe: true`) groups exported rows by provider-reported `place_id` (`candidateId`), explicitly labeled `mode: "provider_place_id"` with `verifiedIdentity: false` and per-cell provenance (`observationCount`, `sourceCells`, `observationIds`); it does not claim independently verified canonical identity.
- `--format jsonl` and `--format csv` emit pure records on `stdout` (one compact JSON object per line for `jsonl`, RFC 4180 CSV with a header row for `csv`) and a JSON `export_summary` object on `stderr` carrying `projection` counts/caveats and compact `status`. Default/explicit `--format json` writes the full JSON document to `stdout` with empty `stderr`.

Each occurrence retains provenance, and its detail state reflects associated persisted work (pending mapped to `not_attempted`, legacy absent metadata to `unknown`; it does not prove an occurrence was requested). Discovery gaps can include detail-origin blockers also in detail gaps. Coverage remains non-exhaustive.

## Out of scope for the first release

Prospecting CRM, enrichment and scoring, web UI, hosted or multi-tenant service, bundled credentials, whole-city batch seeding, an LLM-controlled scheduler and a new MCP server.
