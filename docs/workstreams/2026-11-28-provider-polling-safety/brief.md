# Provider Polling Safety Workstream Brief

**Scoped supersession:** The approved [bounded live discovery brief](../2026-11-28-bounded-live-discovery/brief.md) removes rights evidence/attestation as a gate for BYOK discovery preview and execution; the operator owns that rights relationship. Historical statements below, including live-readiness reassessment where present, are retained as historical context, not current discovery gate requirements. Technical and account-specific pricing evidence, fresh confirmation, and separate live-call and spend approvals remain required. Other geocoder, publication and data-rights boundaries are unchanged.


**Date**: 2026-11-28
**Status**: Done

## Why
The guarded discovery path can discard an unsupported submission retry instruction or poll running jobs back-to-back. This work makes the unsupported-header block visible and the progress pause visible and resumable, without claiming live-provider validation.

## Happy path and acceptance boundary
- An acknowledged submission with unsupported present `Retry-After` retains its ID and a safe visible reason; restart never observes, retrieves or resends that blocked attempt. Absent and supported numeric values retain existing behavior.
- One successful `starting` or `running` observation pauses nonterminally with the ID retained; a freshly guarded resume can observe it again and retrieve only when ready, without duplicate submission or early admission.
- Synthetic adapter, SQLite-reopen and guarded CLI tests establish these outcomes and preserve existing deadlines, budgets and failure stops; no test contacts a provider.
- No cross-resume spacing or global cost cap is established. A live demo remains blocked until cadence, total observations, provider contract, rights and pricing are verified and separately approved.

## Key decisions
- Fail closed on unsupported present submission headers without retaining raw text — prevent an unintended immediate observation without exposing provider data.
- Pause after ordinary non-ready progress rather than schedule timed polls — no provider-supported interval is established.
- Keep fresh invocation attestation and confirmation — recovery must not bypass existing guards.
- Explicitly include issues #4 and #5 despite P2 grading — the operator approved this bounded scope; acceptance gates remain separate from impact grades.

## Open questions
- None for the approved workstream; live demonstration readiness remains separately gated.

## Final smoke checks
- None. A live demonstration is outside this workstream and requires resolved blockers and separate authorization.

## Pointers
- Slices (agents only): [slices.md](slices.md)
- Log (agents only): [log.md](log.md)
