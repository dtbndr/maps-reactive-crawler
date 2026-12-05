# First-release roadmap

Status: **provisional; offline Milestone 1–4 deliverables and one bounded live discovery run ([observation](research/bounded-live-discovery-observation.md)) are complete; owner acceptance, any hosting/publication, and live multi-cell validation remain separately gated**. Use [SDLC priorities](sdlc-priorities.md) to keep work tied to the [happy path](happy-path.md). Milestone labels indicate order, not priority grade or authorization. A milestone may span multiple Solopowers workstreams; a workstream is a separately scoped execution unit.

## Milestones

1. [Verify external contracts and decide boundaries](milestones/01-contracts-and-boundaries.md)
2. [Offline reactive vertical slice](milestones/02-offline-reactive-slice.md)
3. [Provider and location integrations](milestones/03-provider-integrations.md)
4. [Release readiness](milestones/04-release-readiness.md)

## Current setup handoff

See the [legacy reactive-crawl research handoff](research/legacy-reactive-crawl.md) for source-checked legacy behavior, its disconnected batch/reactive paths, and first-release design cautions. The [Bright Data MCP research](research/bright-data-mcp.md) surveys agentic tools, Maps scraper discovery, and outstanding contract questions.

Milestone 1 research workstreams and the three Milestone 2 offline workstreams are complete. Durable offline state and recovery, including synthetic fixture-verified result identity, and the fixture-backed operator CLI/status/export path are implemented and tested with SQLite and fresh-process restart coverage. The guarded direct Bright Data discovery path and standalone location selection with an explicitly selected Nominatim-compatible service are implemented and fixture-tested; one bounded one-cell live run succeeded on 2026-12-05 ([observation](research/bounded-live-discovery-observation.md)), while multi-cell live behavior, live recovery, returned-place filtering, and the complete end-to-end crawler remain unvalidated and unfinished. The completed [polling safety workstream](workstreams/2026-11-28-provider-polling-safety/brief.md) covers #4 and #5 synthetically, not live readiness: cross-resume cadence and an aggregate cost bound remain unestablished. Under [Milestone 4](milestones/04-release-readiness.md), the agent-first CLI ergonomics workstream (`--preview`/`--confirm`/`--wait` on provider `start`/`resume`, and non-TTY/`--json`/`--select` on `location`) and the offline release-readiness workstream (`v0.1.0` `"private": true` local/Git packaging with `bin` entrypoint, clean offline secret/dependency/license/attribution audit, and finalized user-facing docs) are complete; owner acceptance, public Git hosting, any package publication, and live multi-cell validation remain separately gated. Tests establish offline synthetic behavior only—not real-provider identity, lookup, retry/idempotency, billing, cancellation, or exhaustive coverage. Legacy untagged blockers remain fail-closed. Milestone plans are not permission for paid calls.
