# Export Ergonomics Workstream Log

Opt-ins: playback=off, external review=off
Isolation: branch — branch ws/export-ergonomics
Pre-flight: clean
Smoke: skipped (agent-verified)
Final review: clean (at e58994b)
P2/P3:
- Slice B: P3: src/operator-v2-projection-internal.ts:108,148,174 — minor consistency nit between verifiedCanonicalKey ?? null (dedupe branch) and truthiness check (non-dedupe branch); non-blocking because valid canonical keys are non-empty strings.
- Slice C: P3: test/export-formats.test.mjs:161-222 — CSV row assertions do not populate/assert non-null values for url, category, website, workId, attemptId, or occurrence (nor address..website in deduped CSV); column order in src/export-formats.ts:93-113,132-150 is verified 1-to-1 against headers.
- Final: P3: src/cli.ts:220-224 — isFormattedExport checks summary !== undefined rather than typeof summary === 'object' && summary !== null; cannot occur with real exportResults.
- Final: P3: test/export-formats.test.mjs:59-95 & test/operator-inspection.test.mjs:426-462 — parseCsv test helper is duplicated verbatim across both test files.
