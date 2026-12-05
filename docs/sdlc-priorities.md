# AI SDLC priority grading

This repository is built and maintained by a solo developer using agentic coding. Every line of code, test, abstraction, and process gate carries ongoing Lifecycle Maintenance (LCM) cost. **Over-engineering is a defect, not extra safety.**

Apply this rubric across planning, design, document review, pre-flight, implementation, tests, code review, and documentation. Grade by demonstrated impact on a single operator running the [first-release happy path](happy-path.md), not by technical category or theoretical perfection. State the concrete evidence and affected outcome.

## Severity and release-impact grades (P0–P3)

- **P0 — Critical (blocks shipping or safe use):** Credential or secret exposure, destructive data loss or corruption, security vulnerability, broken required build/check on the supported path, or an unusable core flow.
- **P1 — High (blocks slice or release):** A concrete correctness bug or missing required behavior that a single operator will actually hit on the supported happy path with no reasonable workaround.
- **P2 — Moderate (non-blocking; log as GitHub issue):** A real edge case, maintainability improvement, or missing non-critical test that has a simple workaround or sits outside the primary single-operator flow.
- **P3 — Low (non-blocking; optional):** Cosmetic, style, naming, or speculative/future-facing improvement with little current impact.

### Explicitly NOT P0/P1 (grade P2/P3 or Out of Scope)

- Speculative failure modes outside the single-operator local CLI scenario (e.g., clock rollback during downtime, OS descheduling between clock check and `fetch()`, hostile local users, distributed multi-writer contention).
- Attempting to *prove* live external-API semantics offline (exact headers, billing units, remote cancellation) when a small bounded live call can observe them directly.
- Parallel test launchers, custom packed-tarball harnesses, or container egress proofs built only to work around self-imposed barriers.
- High-LCM hardening, state machines, or abstractions for low-likelihood edge cases when a simpler guard or documented limitation suffices.

## Proportionality, LCM, and circuit breaker

1. **Smallest safe solution:** Before adding a requirement, safeguard, dependency, test matrix, or doc obligation, identify the supported single-operator scenario, concrete evidence of harm, and the smallest safe solution or workaround. Match safeguard complexity to real blast radius (for example, a 10-result BYOK API call costing cents does not justify a distributed reservation ledger).
2. **Complexity circuit breaker:** If a slice, review fix, or safeguard spawns new state machines, parallel test runners, multi-file abstractions, or more than one meta-planning document without explicit operator sign-off, **STOP and escalate to the operator** instead of piling on layers.
3. **Observe live instead of proving offline:** Once the operator approves a small bounded live probe, run it and record observed facts rather than inventing synthetic offline proofs or barriers.
4. **Gates vs. grades:** Keep P0–P3 impact grading separate from explicit operator approval gates (paid calls, publishing, external account changes). A priority grade is not authorization for external side effects. Use Phase/Workstream labels—not P-grades—for sequencing.

## Workflow integration

Every AI-SDLC stage must apply this rubric directly:

| Workflow stage | Priority-grading obligation |
| --- | --- |
| **Brainstorming & Brief** (`workstream-brainstorming`) | Scope strictly to P0/P1 happy-path outcomes; explicitly list out-of-scope items; keep `brief.md` concise (<=40 lines). |
| **Document Review** (`workstream-document-reviewer`) | Grade every finding P0–P3 using this rubric; flag over-engineering and unnecessary LCM burden as defects; never block approval on speculative P2/P3 edge cases. |
| **Pre-flight** (`workstream-driven-development`) | Check proportionality and slice sizing before starting; cut speculative complexity before writing code. |
| **Implementation & TDD** (`implementer`) | Build the smallest safe solution; test real supported contracts and failure modes, not speculative permutations. |
| **Slice & Final Code Review** (`workstream-reviewer`, `dispatching-code-review`) | Inject `.memory/priority-grounding.md` verbatim into `[SEVERITY_DEFINITIONS]`; only evidenced P0/P1 findings block; log P2/P3 as GitHub issues and move on. |
| **Fix Loop** | Fix only evidenced P0/P1 findings; if a fix grows complexity disproportionately, trigger the circuit breaker and escalate to the operator. |
