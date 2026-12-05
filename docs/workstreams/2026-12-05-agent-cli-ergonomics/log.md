# Agent CLI Ergonomics Workstream Log

Opt-ins: playback=off, external review=on
Isolation: branch — branch ws/agent-cli-ergonomics
Pre-flight: clean
Smoke: skipped (agent-verified)
Final review: clean (at 6cef305)
P2/P3:
- Slice A: P2: blank --keyword/--country on start emits 'Corrupt state: invalid operator binding' (binding validation runs before preview) instead of 'Invalid effective invocation'; still fails closed pre-prompt.
- Slice A: P3: trailing valueless unknown flag (e.g. --wait) gives 'Invalid option' rather than 'Unknown option'; both reject before side effects.
- Slice A: P3: unused writeFileSync import and stray indentation in test/location-connected-acceptance.test.mjs.
- Slice B: P3: out-of-range --select message says "1 candidates" when count is 1.
- Slice C: P2: if maxObservations is already exhausted on earlier ready cells, a newly submitted cell with Retry-After sleeps through Retry-After before returning observation-pending.
- Slice C: P2: test/provider-cli-wait.test.mjs subprocess tests cover status/fixture start and start --confirm --wait (omitting export/cancel/fixture resume and resume --confirm --wait, though shared code paths cover them).
- Slice C: P3: previewProviderInvocation coerces wait: null to false via ?? instead of blocking as non-boolean.
- Slice D: P3: README.md:3 pre-existing opening sentence ('live-provider behavior and location resolution remain unverified') slightly contrasts with README.md:68 (one bounded one-cell live run succeeded on 2026-12-05).
