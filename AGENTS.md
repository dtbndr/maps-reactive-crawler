# Agent guidance

This repository is an early-stage public, MIT-licensed, operator-run Google Maps reactive spatial crawler (`v0.3.0`). The offline bounded traversal core, synthetic SQLite durable recovery/result-identity behavior, fixture-backed operator CLI, guarded direct-provider discovery path, `v0.2.0` discovery metadata extraction, `--inside-only`/`--dedupe`/`jsonl`/`csv` export, repo-root `SKILL.md`, and the `v0.3.0` thin local `stdio` MCP server (`maps-reactive-crawler-mcp` / `dist/mcp.js`, validated live end-to-end on 2026-12-15) are implemented and offline fixture-tested. Bounded live validations have succeeded for discovery, multi-cell `--wait` polling and `resume`, `v0.2.0` metadata and tabular export, end-to-end local `stdio` MCP runs, and a mid-flight `SIGKILL` fail-closed crash probe; automatic post-crash recovery, live detail enrichment, and the complete end-to-end crawler remain unimplemented/unvalidated. Synthetic identity tests do not establish live-provider identity or behavior.

## Start here

Read `README.md` before planning or development.

## Boundaries

- Operator provides Bright Data credentials; never put secrets or real customer data into source, fixtures, logs, agent output, or checkpoints intended for sharing.
- A crawl begins at one operator-provided coordinate or resolved location, with explicit radius or bounding box and independent work limits. The connected reactive flow and its coverage limitations must be tested.
- Bright Data MCP is for agentic support; direct API use is permitted with notice. Verify current provider contracts before implementation. Obtain operator approval before paid calls, publishing, or external account changes.
- Use synthetic fixtures for automated tests. Do not treat legacy unconnected reactive loops as validated production implementations.
- The standard MIT license covers this project's code; review dependencies and data rights separately.

## Validation

Use `mise install`, then `mise exec -- npm ci` and `mise exec -- npm run check`.
