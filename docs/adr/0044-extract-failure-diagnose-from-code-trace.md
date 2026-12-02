# Extract failure-diagnose from code-trace as an evidence-gated Method

Status: accepted

Amends the classification table of
[ADR-0028](0028-public-workflow-method-and-project-convention.md). Reverses the
0.52.0 consolidation that folded `bug-investigation` into `code-trace` as its
`diagnose` mode.

## Context

`code-trace` is a read-only Method. Its `diagnose` mode asked for "the smallest
symptom-specific reproduction that is available" and allowed a diagnosis to
continue when none was. In practice a diagnosis could rank hypotheses and name
a root cause from static reading alone. Building a check that actually goes red
on the symptom often needs to run commands, write a throwaway harness, add
temporary instrumentation, or write a failing test. A read-only skill cannot do
any of that.

## Decision

`failure-diagnose` becomes its own Method skill with `workspace-write` authority, and
`code-trace` keeps `explore`, `history`, and `select-tool`. The name follows the
noun-verb shape of `code-trace` and `repo-verify`; a bare `diagnose` would be
implicitly matched by every "diagnose this" request, including CI, install, and
dispatch problems that other roles own, and would collide with the removed mode
name in older documents.

- **Hard gate.** No root cause and no hypothesis list without a
  **Reproduction Check** (see [`GLOSSARY.md`](../../GLOSSARY.md#support-and-evidence))
  that has already run and gone red on the user's exact symptom. Without one
  the result is `BLOCKED`, listing what was tried and asking for environment
  access, a redacted artifact, or permission for temporary instrumentation.
  Production data problems take the artifact route and become a replay check;
  there is no evidence-only exception.
- **Bounded writes.** Throwaway harnesses outside the tracked tree, tagged
  `[DEBUG-xxxx]` instrumentation that is removed before return with a zero-hit
  grep as proof, and one uncommitted failing test. No production fix, no
  commit, no shared-database write; destructive actions need authorization.
- **Method, not Public Workflow.** `failure-diagnose` hands over the confirmed cause,
  the Reproduction Check, and a seam verdict. The fix belongs to `tdd-workflow`
  (which takes the check as its RED start) or `flow-drive`.
- Static tracing tools (data-flow, call, flow-diagram, and query search
  scripts) stay with `code-trace explore`; `failure-diagnose` consults them there.

## Considered Options

- Keep `diagnose` as a `code-trace` mode and tighten its wording. Rejected: the
  mode cannot gain write authority without making all of `code-trace`
  write-capable.
- A write-capable Public Workflow that also fixes the bug. Rejected: it
  duplicates `flow-drive`'s outcome and breaks ADR-0028's one-way calls.
- A soft gate that allows an `unconfirmed` evidence-only diagnosis. Rejected:
  it reproduces the failure this change removes.

## Consequences

`code-trace --mode diagnose` is removed without a shim. The legacy alias
`bug-investigation` resolves to `failure-diagnose`. The execution policy routes "Bug
Fix (unknown root cause)" to `failure-diagnose`, and `flow-drive` applies it before an
edit that depends on an unknown cause. `deep-reasoner` keeps its role of
reasoning about a cause during implementation; it is read-only and cannot run a
Reproduction Check, so `failure-diagnose` does not dispatch it.
