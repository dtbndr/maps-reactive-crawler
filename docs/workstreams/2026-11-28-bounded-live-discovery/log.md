# Bounded Live Discovery Workstream Log

Opt-ins: playback=on, external review=on
Isolation: branch — branch ws/bounded-live-discovery
Pre-flight: clean — no cross-slice conflicts identified; live-provider and pricing evidence remain explicit blockers until resolved.

Purge: 2026-12-05 the operator judged the C1–C3 guard, dispatcher and rehearsal scaffolding over-engineered. The branch was reset to the Slice B commit (`ec4c63a`), keeping only the legacy-flow research, the retry-after research, a prompt environment isolation fix and the revised SDLC priority grading. The earlier tip is preserved as `backup/bounded-live-discovery-pre-purge`. The C1–C3 slices and their per-request envelope and trace requirements are superseded by the operator's decision to observe the provider live instead of proving behavior offline.

Smoke: 2026-12-05 operator-run, one cell, limit 10, Leeds GB `pub` — Nominatim lookup, submit (202 with Retry-After 10 after about 61 s), resume (about 2 s), 10 of 10 records with name, place ID and coordinates, one `partial` cap gap. See [the observation](../../research/bounded-live-discovery-observation.md). Offline `npm run check`: 565 passed.

Outcome: Milestone 3 exit met with limits: one observation only; dashboard shows 10 records, recorded as $0.015 estimated at $1.50/1k (charge not yet visible).

P2/P3: `location` not wired into `start`; evidence JSON repeats the invocation; no wait loop across retry-after; timing-sensitive `bright-data-deadline-abort` test flaked once under load.
