# Milestone 5 — AI-app usability (`v0.2.0`)

Status: **planned (`v0.1.0` shipped at `9ec53f5`); each workstream requires its own scoped brief before implementation; no paid calls, tagging, or publication are authorized by this plan.**

**Goal:** Deliver the first usable version for CLI-capable AI apps (Gemini, Claude, ChatGPT / coding agents) without expanding core crawl or crash-recovery machinery beyond what basic operator usability requires. Apply [SDLC priorities](../sdlc-priorities.md) (smallest safe solution, low LCM) throughout.

## Ordered workstreams

### Workstream 1 — Zero-cost discovery metadata & AI-usability fixes (`#15`, `#16`)

- Retain a small, safe subset of optional fields already returned by Bright Data's discovery snapshot (e.g., `address`, `url`, `category`, `rating`, `reviews_count` — `null`/omitted when absent, verified against actual discovery field shapes without adding paid detail calls) through mapping, SQLite checkpoints, and export.
- Fix [#15](https://github.com/dtbndr/maps-reactive-crawler/issues/15) (emit a clear invocation validation error for blank `--keyword`/`--country` on `start` instead of `"Corrupt state: invalid operator binding"`) and [#16](https://github.com/dtbndr/maps-reactive-crawler/issues/16) (skip `Retry-After` sleep in `--wait` when `maxObservations` is already exhausted).
- Keep the current fail-closed crash-recovery design (`recovery_pending` / `gap`) with concise, agent-readable next-step diagnostics rather than adding automated remote-job reconciliation.

### Workstream 2 — Export ergonomics (`--inside-only`, `place_id` dedupe, CSV/JSONL)

- Add opt-in export flags and projections on top of existing checkpoints without altering core traversal or SQLite persistence:
  - `--inside-only`: filter returned observations to `inside` the configured geographic area while reporting raw vs. filtered counts.
  - Provider-`place_id` deduplicated view (e.g., `--dedupe`): group repeated cross-cell observations by provider-reported `place_id`, explicitly labeled as `provider_place_id` grouping (not independently verified identity), retaining per-cell provenance and honest partial-gap/non-exhaustive caveats.
  - Tabular/streaming output formats (`csv` / `jsonl`) alongside existing v1/v2 JSON exports for direct AI-app and operator consumption.

### Workstream 3 — Reusable Agent Skill (`SKILL.md`) & `v0.2.0` readiness

- Add a concise, reusable `SKILL.md` (and update [README.md](../../README.md)) encoding the safe AI-app workflow: pass `--lat`/`--lon` directly for well-known places (confirming coordinates in the preview) or chain `location --json` / `--select N` for specific or ambiguous addresses → read-only `start --preview` → explicit operator spend approval → `start --confirm --wait` / `resume --confirm --wait` → `status` → filtered/deduped `export`.
- Verify `mise exec -- npm run check`, offline packaging/audit, and an optional operator-authorized bounded smoke check before owner acceptance of `v0.2.0`.

## Explicitly deferred (post-`v0.2.0`)

- **Thin local MCP server wrapper:** Fast-follow after `v0.2.0` for non-shell chat apps (Claude Desktop, ChatGPT, Gemini MCP clients).
- **Paid place-detail enrichment:** Executing `pendingDetails` remains deferred until Bright Data detail datasets and pricing are ascertained.
- **Automated mid-dispatch crash reconciliation:** Keep fail-closed (`recovery_pending` / `gap`) to prevent blind duplicate spend.
- **P2/P3 backlog issues kept out of `v0.2.0`:** `#13` (`--location` directly on `start`), `#14` (configurable `--wait` poll interval), `#11` (Geoapify geocoding), and `#1`–`#3`, `#6`–`#8`, `#10`, `#12`, `#17`.

**Exit:** Offline suite passes with new coverage, `SKILL.md` and `v0.2.0` export/metadata/fixes are verified, and the owner approves tagging `v0.2.0`.
