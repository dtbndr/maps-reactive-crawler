# Agent guidance

This repository is an early-stage public, MIT-licensed, operator-run Google Maps reactive spatial crawler. The offline bounded traversal core, synthetic SQLite durable recovery/result-identity behavior, fixture-backed operator CLI and guarded direct-provider discovery path are implemented and fixture-tested; one bounded one-cell live Nominatim plus Bright Data run succeeded on 2026-12-05 (`docs/research/bounded-live-discovery-observation.md`); multi-cell live traversal and the complete end-to-end crawler remain unvalidated. Synthetic identity tests do not establish live-provider identity or behavior.

## Start here

1. Read `README.md`, `docs/happy-path.md`, `docs/roadmap.md`, and `docs/sdlc-priorities.md` before planning or development.
2. If `.memory/MEMORY.md` exists, read it as a supplemental index and open relevant notes; verify memory against current repository evidence. Follow applicable user-level memory conventions and approval requirements before reading or changing memory. If it is absent, continue without creating it.
3. Apply `docs/sdlc-priorities.md` across planning, design, document review, pre-flight, implementation, tests, code review, and documentation, and use `.memory/priority-grounding.md` verbatim for `[SEVERITY_DEFINITIONS]` in all Solopowers slice and code reviews. Focus on evidence-backed P0/P1 items advancing the first-release happy path for a solo-developer local CLI; log P2/P3 rather than expanding scope. Document reviewers (including `workstream-document-reviewer`) MUST grade findings P0–P3 per `docs/sdlc-priorities.md`, flag over-engineering and unnecessary Lifecycle Maintenance (LCM) bloat, and never block a brief or slice on speculative P2/P3 edge cases. Trigger the complexity circuit breaker—stop and escalate to the operator—if a safeguard or fix materially grows code/test footprint, adds new state machines/parallel harnesses, or spawns meta-planning layers. Do not invent offline-proof barriers to block a bounded live probe once the operator has approved it. Separate release-impact grades from explicit operator approval gates (paid calls, publishing, external account changes); never bypass an approval gate. Include the supported scenario, priority filter, and authorization boundaries in delegated tasks. Use Phase/Workstream labels, not P-grades, for sequencing. When there’s a clear, meaningful next step, briefly recommend it and explain why.
4. For evidence about reference-repository reactive crawling, geometry, provider flow, persistence, or recovery, consult `docs/research/legacy-reactive-crawl.md` and relevant `docs/research/` handoffs first. Scan reference repositories only when the documented evidence does not answer the specific question, needs verification for the task, or may be stale; record useful verified findings in the appropriate existing handoff or a new research document.

## Boundaries

- Operator provides Bright Data credentials; never put secrets or real customer data into source, fixtures, logs, agent output, checkpoints intended for sharing, or memory.
- A crawl begins at one operator-provided coordinate or resolved location, with explicit radius or bounding box and independent work limits. The connected reactive flow and its coverage limitations must be tested.
- Bright Data MCP is for agentic support; direct API use is permitted with notice. Verify current provider contracts before implementation. Obtain operator approval before paid calls, publishing, or external account changes.
- Use synthetic fixtures for automated tests. Do not treat the legacy unconnected reactive loop as a validated production implementation.
- The standard MIT license covers this project's code; review dependencies and data rights separately.

## Validation and memory

Use `mise install`, then `mise exec -- npm ci` and `mise exec -- npm run check`. Do not add new memory facts without explicit approval. Never put secrets, email addresses, or absolute home paths in memory. Preserve applicable user-level memory conventions.
