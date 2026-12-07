# First-release roadmap

Status: **Milestones 1–4 shipped as `v0.1.0` (`9ec53f5`, CI green with zero warnings); Milestone 5 (`v0.2.0` — AI-app usability) is planned; paid calls, tagging, and any package publication remain separately gated**. Use [SDLC priorities](sdlc-priorities.md) to keep work tied to the [happy path](happy-path.md). Milestone labels indicate order, not priority grade or authorization. A milestone may span multiple Solopowers workstreams; a workstream is a separately scoped execution unit.

## Milestones

1. [Verify external contracts and decide boundaries](milestones/01-contracts-and-boundaries.md)
2. [Offline reactive vertical slice](milestones/02-offline-reactive-slice.md)
3. [Provider and location integrations](milestones/03-provider-integrations.md)
4. [Release readiness](milestones/04-release-readiness.md)
5. [AI-app usability (`v0.2.0`)](milestones/05-ai-app-usability.md)

## Current setup handoff

See the [legacy reactive-crawl research handoff](research/legacy-reactive-crawl.md) for source-checked legacy behavior, its disconnected batch/reactive paths, and first-release design cautions. The [Bright Data MCP research](research/bright-data-mcp.md) surveys agentic tools, Maps scraper discovery, and outstanding contract questions.

Milestone 1 research workstreams and the three Milestone 2 offline workstreams are complete. Durable offline state and recovery, including synthetic fixture-verified result identity, and the fixture-backed operator CLI/status/export path are implemented and tested with SQLite and fresh-process restart coverage. The guarded direct Bright Data discovery path and standalone location selection with an explicitly selected Nominatim-compatible service are implemented and fixture-tested; bounded live runs succeeded on 2026-12-05 (1-cell Nominatim + Bright Data, [observation](research/bounded-live-discovery-observation.md)) and 2026-12-07 (3-cell reactive expansion, `--wait` polling, live `resume`, and `export --format v2`, [observation](research/bounded-multicell-live-validation.md)), while live crash recovery, live detail lookup, returned-place filtering, and the complete end-to-end crawler remain unvalidated and unfinished. The completed [polling safety workstream](workstreams/2026-11-28-provider-polling-safety/brief.md) covers #4 and #5 synthetically, not live readiness: cross-resume cadence and an aggregate cost bound remain unestablished. Under [Milestone 4](milestones/04-release-readiness.md), the agent-first CLI ergonomics workstream (`--preview`/`--confirm`/`--wait` on provider `start`/`resume`, and non-TTY/`--json`/`--select` on `location`), the offline release-readiness workstream (`v0.1.0` `"private": true` local/Git packaging with `bin` entrypoint, clean offline secret/dependency/license/attribution audit, and finalized user-facing docs), the bounded 3-cell live validation, and the CI Node.js 24 action runtime bump are complete; owner acceptance, tagging/pushing, and any package publication remain separately gated. Tests establish offline synthetic behavior only—not real-provider identity, lookup, retry/idempotency, billing, cancellation, or exhaustive coverage. Legacy untagged blockers remain fail-closed. Milestone plans are not permission for paid calls.

## Next phase: `v0.2.0` (Milestone 5)

With `v0.1.0` tagged at `9ec53f5` (CI green on Node.js 24 actions), [Milestone 5](milestones/05-ai-app-usability.md) targets the first usable version from CLI-capable AI apps (Gemini, Claude, ChatGPT / coding agents) without expanding core crawl or crash-recovery machinery: zero-cost discovery metadata retention, AI-usability fixes (`#15`, `#16`), opt-in export ergonomics (`--inside-only`, provider-`place_id` deduplication, CSV/JSONL), and a reusable `SKILL.md`. A thin local MCP server (for non-shell chat apps) and paid place-detail enrichment (pending Bright Data dataset/pricing verification) are deferred as post-`v0.2.0` fast-follows; `#13`, `#14`, `#11`, and `#1`–`#3`, `#6`–`#8`, `#10`, `#12`, `#17` remain in the P2/P3 backlog.
