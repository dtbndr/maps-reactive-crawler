# Milestone 5 — AI-app usability (`v0.2.0`)

Status: **workstreams 1–3 and the optional 1-cell live smoke check complete (`v0.1.0` shipped at `9ec53f5`); owner acceptance, tagging/pushing, and publication remain separately gated.**

**Goal:** Deliver the first usable version for CLI-capable AI apps (Gemini, Claude, ChatGPT / coding agents) without expanding core crawl or crash-recovery machinery beyond what basic operator usability requires. Apply [SDLC priorities](../sdlc-priorities.md) (smallest safe solution, low LCM) throughout.

## Ordered workstreams

### Workstream 1 — Zero-cost discovery metadata & AI-usability fixes (`#15`, `#16`) — complete (offline fixture-tested)

- Retain a small, safe subset of optional fields already returned by Bright Data's discovery snapshot (`address`, `url`, `category`, `rating`, `reviewsCount`, `phoneNumber`, `website` — flat nullable properties when absent, verified against fixture discovery field shapes without adding paid detail calls) through mapping, SQLite checkpoints, and export.
- Fix [#15](https://github.com/dtbndr/maps-reactive-crawler/issues/15) (emit a clear invocation validation error for blank `--keyword`/`--country` on `start` instead of `"Corrupt state: invalid operator binding"`) and [#16](https://github.com/dtbndr/maps-reactive-crawler/issues/16) (skip `Retry-After` sleep in `--wait` when `maxObservations` is already exhausted).
- Keep the current fail-closed crash-recovery design (`recovery_pending` / `gap`) with concise, agent-readable next-step diagnostics rather than adding automated remote-job reconciliation.

### Workstream 2 — Export ergonomics (`--inside-only`, `place_id` dedupe, CSV/JSONL) — complete (offline fixture-tested)

- Add opt-in export flags and projections on top of existing checkpoints without altering core traversal or SQLite persistence:
  - `--inside-only`: filter returned observations to `inside` the configured geographic area while reporting raw vs. filtered counts.
  - Provider-`place_id` deduplicated view (`--dedupe`): group repeated cross-cell observations by provider-reported `place_id`, explicitly labeled as `provider_place_id` grouping (`verifiedIdentity: false`, not independently verified identity), retaining per-cell provenance and honest partial-gap/non-exhaustive caveats.
  - Tabular/streaming output formats (`--format csv` / `--format jsonl` with `stdout` pure records and `stderr` JSON `export_summary`) alongside default `--format json` (rich `version: 2` projection, which replaced the removed legacy `v1`/`v2` format split) for direct AI-app and operator consumption.

### Workstream 3 — Reusable Agent Skill (`SKILL.md`) & `v0.2.0` readiness — complete (1-cell live smoke passed; tagging separately gated)

- Add a concise, reusable repo-root [SKILL.md](../../SKILL.md) (packaged in `package.json` `files` and linked from [README.md](../../README.md)) encoding the safe AI-app workflow: pass `--lat`/`--lon` directly for well-known places (confirming coordinates in the preview) or chain `location --json` / `--select N` for specific or ambiguous addresses → read-only `start --preview` → explicit operator spend approval → `start --confirm --wait` / `resume --confirm --wait` → `status` / `cancel` → filtered/deduped `export`.
- Complete `v0.2.0` local/Git packaging (`"private": true`), `mise exec -- npm run check`, offline packaging/audit (`npm pack --dry-run`, secret/dependency/license/attribution/CLI bin/link checks), and the optional operator-authorized 1-cell live smoke check ([observation](../research/v020-live-smoke-observation.md)); keep git tagging/pushing and any publication separately gated before owner acceptance of `v0.2.0`.

## Explicitly deferred (post-`v0.2.0`)

- **Thin local MCP server wrapper:** Fast-follow after `v0.2.0` for non-shell chat apps (Claude Desktop, ChatGPT, Gemini MCP clients).
- **Paid place-detail enrichment:** Executing `pendingDetails` remains deferred until Bright Data detail datasets and pricing are ascertained.
- **Automated mid-dispatch crash reconciliation:** Keep fail-closed (`recovery_pending` / `gap`) to prevent blind duplicate spend.
- **P2/P3 backlog issues kept out of `v0.2.0`:** `#13` (`--location` directly on `start`), `#14` (configurable `--wait` poll interval), `#11` (Geoapify geocoding), and `#1`–`#3`, `#6`–`#8`, `#10`, `#12`, `#17`.

**Exit:** Offline suite passes with new coverage, `SKILL.md` and `v0.2.0` export/metadata/fixes are verified offline and observed in a 1-cell live smoke ([observation](../research/v020-live-smoke-observation.md)), and the owner approves tagging `v0.2.0`.
