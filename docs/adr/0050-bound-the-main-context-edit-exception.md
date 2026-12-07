# Bound the main-context edit exception

Status: accepted

Amends [ADR-0043](0043-flow-drive-dispatches-by-task-kind.md) by bounding the
main-context exception in the Flow Drive text it summarizes (single-file edits
stay in the main context).

## Context

Flow Drive's "Dispatch by task kind" text and the execution policy dispatch
table let single-file or small mechanical edits stay in the main context, with no condition. After an
implementation worker had been dispatched, the orchestrator therefore still
applied review findings, CI fixes, and merge-conflict resolutions itself, one
turn at a time, each turn re-reading its whole context. The shared
implementation-dispatch reference already combines a review-fix wave into one
fix-spec, but Flow Drive is self-contained and does not load it.

## Decision

The main-context edit exception holds only while no implementation worker owns
the change.

- Before any implementation dispatch for the task, small known-target lookups
  and single-file edits may stay in the main context.
- After an implementation worker (a sub-agent or a CLI worker) has been
  dispatched for a task or branch, every correction to that change goes to a
  worker as one fix-spec. Corrections are review findings, failed verification
  or CI, and merge conflicts. The worker that owns the change is preferred;
  when it cannot be continued, a fresh `fast-worker` receives the fix-spec with
  file pointers and the verification command.
- The orchestrator keeps deciding, briefing, and checking returned evidence. It
  does not edit the worker-owned change.
- When the Host has no sub-agent tool or the role is unavailable, the existing
  fallback stays: do the step and mark it `inline`.

The wording names roles, not a specific external CLI or product. Which role
handles which task kind is unchanged.

## Consequences

- Flow Drive's "Dispatch by task kind" text and the execution policy "Small
  mechanical edit" row carry the same boundary.
- The orchestrator's context stops growing with per-finding correction turns.
- Handoff ledgers, context-size thresholds, and hooks are separate decisions.
