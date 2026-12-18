# Reference load map

Per-action reference loads for `flow-guide`. Listing a reference does not load it.

## `rules`

Load `references/deterministic-first.md`,
`references/dispatch-and-gates.md`, `references/execution-bundle/skills/flow-guide/references/implementation-dispatch.md`,
`references/testing-policy.md`, or `references/component-addition-policy.md`
only for the matching policy question; use
`references/invocation-classification.md` or `references/codex-mode.md` only
when invocation or Codex delegation is the disputed boundary.

## `next`

After classification, choose at most one of
`references/workflow-analysis.md`, `references/workflow-bugfix.md`,
`references/workflow-feature-delivery.md`, or
`references/workflow-lightweight.md`. Load
`references/task-modes.md`, `references/premise-verification.md`,
`references/work-item-and-gates.md`, `references/delivery-core.md`, or
`references/delivery-loop-gate.md` only when that selected branch points to
it. Project overrides use `references/profile-and-project-overrides.md` and
`references/projects-generic.md`.

## `close`

Use `references/output-shape.md`, `references/anti-loop.md`, and
`references/squash-merge-hygiene.md` only for their named closeout checks.

## Conditional and fallback detail

`references/workflow-checklists.md`, `references/script-operations.md`, and
`references/manual-procedure.md` remain conditional/fallback detail, not initial context.

## Legacy deterministic helpers

Legacy deterministic helpers `openspec_gate_check.py` (not shipped in the Directory Plugin),
`prepare_dev_scope.py` (not shipped in the Directory Plugin), `prepare_workflow_profile.py` (not shipped in the Directory Plugin), and
`workflow_gate_check.py` (not shipped in the Directory Plugin) are run only when a selected rule or next
branch explicitly requires their existing input/output contract. They are not
pre-approved; an unlisted command uses the host's normal permission flow.
