---
name: tdd-workflow
description: 'Use for test-first feature or bug implementation and regression tests through agreed public seams (RED-GREEN-REFACTOR). Dispatch the tdd-guide agent when seam or runtime setup needs specialist ownership. Not for Playwright journeys, coverage audits, or docs/format/rename-only work. Output: scoped tests or code with RED/GREEN evidence.'
metadata:
  dhpk-capability-id: dhpk.skill.tdd
  dhpk-name-style: portable-skill
  dhpk-invocation-class: implicit-eligible
  dhpk-next:
    PASS: none
    FAIL: none
    BLOCKED: none
    NOT_RUN: none
    UNAVAILABLE: none
---

# Test-Driven Development

## Select the work

Choose the mode from the requested outcome:

- **Standard TDD**: own a feature or bug's test-first behavior change.
- **Test-generation**: produce tests or a scaffold for a named production seam;
  keep production code unchanged unless implementation is separately requested.
- **Worker handback**: perform a bounded GREEN or scaffold task using the settled
  owner's seam, target files, and verification command.

For Playwright journeys use `e2e-runner`; for post-hoc coverage or acceptance
audits use `change-verdict`. Documentation, formatting, rename-only, and harness
configuration work without testable runtime behavior need no TDD loop.

Read [tests.md](references/tests.md) for assertions and seam tradeoffs and
[mocking.md](references/mocking.md) for test doubles. Use the repository's test
framework, runner, and nearby conventions. Copy a nearby test as a template
only when it passes the [Rejection Checklist](references/tests.md#rejection-checklist),
because every test copied from a flawed one repeats the flaw. Read
`GLOSSARY.md` and relevant ADRs when present before choosing domain vocabulary
or a seam.

## Establish the seam and evidence

1. Identify the caller-visible behavior and its public API, command, event, or
   other boundary.
2. Write down each proposed seam with one line naming what it catches and what
   it misses. Agree each proposed seam with the user before writing tests unless
   the request, an approved plan, or the caller (`flow-drive`, `tdd-guide`)
   already settled it. Reuse the settled seam, its existing test owner, and
   adequate evidence without repeating approvals. See
   [Seam tradeoff](references/tests.md#seam-tradeoff).
3. Find the smallest safe verification command and isolate tests from shared
   services and data unless their use is explicitly authorized.
4. Check supplied RED/GREEN evidence against current behavior, test, seam, and
   source revision. Reuse adequate evidence. Rerun scoped checks after drift or
   when the failure reason is missing.
5. When `failure-diagnose` hands over a Reproduction Check, rerun it and use it as the
   RED start at its reported seam instead of writing a new failing test. If its
   seam verdict is "no correct seam", raise that with the user before choosing
   a shallower one. For fixes where invalid data can arrive by several paths,
   see [defense-in-depth.md](references/defense-in-depth.md).

Execute the method directly with the current Host and Model. Reuse settled
ownership for a bounded handback. Report `BLOCKED` with the action needed to
resume when a required runtime or capability is unavailable. The caller owns
delegation and downstream workflow decisions.

## Standard TDD

For rules across many inputs, use [property tests](references/tests.md#property-tests).

Work in one vertical slice at a time:

1. **RED**: write one small observable-behavior test, run it before production
   changes, and capture the command and intended failure.
2. Confirm the failure exposes missing behavior. A missing dependency, syntax
   error, broken fixture, or unavailable service is setup failure, not RED.
3. **GREEN**: change only enough production code to satisfy the behavior, then
   rerun the same scoped command and capture the result.
4. **REFACTOR**: simplify only while tests stay green, rerunning affected checks.
5. Repeat for the next behavior. At phase exit run the applicable suite and keep
   unrun or blocked checks visible.

Prefer integration-style tests through real public interfaces with minimal
collaborators. Use independent examples, specification values, or invariants
for expectations. A plausible wrong implementation should
fail. Mock external or unavoidable system boundaries as described in
[mocking.md](references/mocking.md).

## Test-generation

Inspect the named seam and existing conventions, then generate the smallest
behavior-focused tests or scaffold. Select a Codex backend only when requested.
Run scoped tests when permitted and available. For files only, provide the
command and mark `NOT_RUN`; a blocked prerequisite is `BLOCKED`. A scaffold is
not RED or GREEN proof.

## Worker handback

Preserve the dispatcher's target files, behavior, public seam, and command. Do
not request another seam approval or start a separate strategy. Apply the
specified GREEN or scaffold change after adequate handback evidence, run the
scoped command, and report edited files with the TDD evidence below. Escalate
ambiguity without broadening scope.

## Report and verification

Use a concise report containing:

```text
Mode: Standard TDD | Test-generation | Worker handback
Phase: RED | GREEN | REFACTOR | GREEN-HANDOFF | SCAFFOLD
Verdict: PASS | PARTIAL | FAIL | BLOCKED
RED evidence: <command and intended failure | supplied evidence and scope | NOT_RUN with reason>
Scoped verification: <command> -> PASS | FAIL | NOT_RUN | BLOCKED
Suite verification: <command> -> PASS | FAIL | NOT_RUN | BLOCKED
Test files: <paths>
Implementation: <none | changed paths>
Coverage: <measured percentage and scope | unavailable>
Remaining: <missing check, prerequisite, handoff, or none>
```

`PASS` applies only to the requested mode and scope. It does not promote an
unrun scaffold, setup failure, or local test into implementation, runtime,
browser, or release proof. Use `PARTIAL` for delivered work with required checks
unrun, `FAIL` for demonstrated unmet behavior, and `BLOCKED` for an unavailable
prerequisite. Report coverage only when measured or required by acceptance.

Before reporting, verify the intended failure or adequate handback, public
behavior with an independent oracle, and results that match what ran. Include
the catches and misses line when this run proposed the seam. Return method
evidence to the caller, which owns repository-wide verification and delivery.

## Completion evidence

For each applicable test, lint, or GitNexus analysis, record the command, status
(`PASS`, `FAIL`, or `NOT_RUN`), exit code when run, redacted output or evidence
path, and the reason for failure or non-execution. Record expected RED as an
observed command failure with its RED purpose and preserve unmet checks in the
handoff.
