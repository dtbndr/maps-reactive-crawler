# Milestone 4 — Release readiness

Status: **offline release-readiness deliverables complete for `v0.1.0` (`"private": true` local/Git-only checkout); owner acceptance, public Git hosting, any package publication, and live multi-cell validation remain separately gated.**

- **Documentation (complete):** Finalized [README.md](../../README.md), [CONTRIBUTING.md](../../CONTRIBUTING.md), [SECURITY.md](../../SECURITY.md), and [roadmap.md](../roadmap.md) with local/Git installation, `bin` CLI usage, `src/index.ts` library exports, runnable offline fixture commands, safety/coverage caveats, and reporting guidance.
- **Verification & offline audit (complete):** Verified `mise exec -- npm run check` (`typecheck`, `build` setting `0o755` on `dist/cli.js`, and offline `node --test` suite) and `npm pack --dry-run`; audited secrets/history, zero runtime dependencies (dev-only `MIT`/`Apache-2.0`), MIT licensing, preserved Nominatim attribution and Bright Data notice, and collected-data restrictions.
- **Metadata & publication gates (configured locally; publication gated):** Confirmed `package.json` metadata (`name`, `version: 0.1.0`, `bin`, `exports`, `license: MIT`, `repository`, `private: true`). Public Git hosting, tagging/pushing, and any future package publication require separate explicit operator approval. Live multi-cell traversal, live recovery, and returned-place filtering remain unvalidated beyond the single bounded one-cell run in [bounded-live-discovery-observation.md](../research/bounded-live-discovery-observation.md).
- **CI action runtime follow-up (non-blocking):** Bump `actions/checkout` and `actions/setup-node` in [ci.yml](../../.github/workflows/ci.yml) off the deprecated Node.js 20 action runtime (currently forced onto Node.js 24 by GitHub Actions runners) before tagging or publishing.

**Exit:** owner accepts a reproducible first release and separately authorizes any public Git hosting or package publication.
