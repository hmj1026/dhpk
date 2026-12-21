# Maintainer issue tracker

dhpk maintainers only; not shipped to consumers. GitHub Issues is the tracker; use `gh` (repo inferred from the clone).

## Rules

- See [Agent identity](agent-identity.md) for GitHub App setup and verification.
- Create or comment with `--body-file -` and stream the body through a single-quoted heredoc. Keep shell-sensitive Markdown out of `--body`.
- For feature PRs into `develop`, the delivery gate requires a passing trusted Agent Brief for every issue the PR body closes in this repository unless a dated exemption applies.
- A merge into `develop` leaves `Closes #N` issues open. Close each delivered issue right after its PR merges; no separate instruction is needed. Move leftover work to a linked follow-up issue first. The merge commit on `develop` is the evidence of a merge, not a comment that claims one; keep the issue open while that commit or its CI evidence cannot be read.
- Close in two steps: stream the closing evidence as a comment (`gh issue comment <n> --body-file -`), then `gh issue close <n> --reason completed` with no inline comment.
- PRs are not a triage surface; "publish to the issue tracker" means a GitHub issue.
- Read with `gh issue view <n> --json comments --jq '.comments[].body'`. Read an "Agent Brief" comment before the body; it supersedes it. Write one with [`issue-analyze brief`](../../skills/issue-analyze/references/intake-modes.md#brief). Check it before posting with `node scripts/maintainer/check-agent-brief.js --file <path>` ([script](../../scripts/maintainer/check-agent-brief.js)).
- Delivering several `ready-for-agent` issues as one batch: [batch issue delivery](batch-issue-delivery.md).
- Durable full snapshot: `node scripts/maintainer/issue-snapshot.js --repo OWNER/REPO --issue N --out <absolute path>`.

## Agent Brief fields

Every `## Agent Brief: correction` must include `**Acceptance criteria, removed:**` with one bullet per removed criterion or a single `- none`. Each removal must match a still-open checkbox from the original brief or an earlier correction.

Action fields must hold for every supported environment, so they name repository-relative paths and the official install layout with an override option, and machine-specific observations belong in Current behavior evidence.

```markdown
**Category:**
**Summary:**
**Current behavior:**
**Desired behavior:**
**Failure modes:**

- absent: <expected outcome or n/a - reason>
- invalid: <expected outcome or n/a - reason>
- unavailable: <expected outcome or n/a - reason>
- untrusted: <expected outcome or n/a - reason>

**Key interfaces:**
**Acceptance criteria:**
**Out of scope:**
**Stop conditions:**
```

## Triage labels

Labels record state. Modes of `issue-analyze` set them: [`intake`](../../skills/issue-analyze/references/intake-modes.md#intake) (`needs-triage`), [`clarify`](../../skills/issue-analyze/references/intake-modes.md#clarify) (`needs-info`), [`brief`](../../skills/issue-analyze/references/intake-modes.md#brief) (`ready-for-agent`, `ready-for-human`), [`decline`](../../skills/issue-analyze/references/intake-modes.md#decline) (`wontfix`). They grant no authorization for implementation, external writes, shared-data changes, deploy, merge, or release.

| Label | Meaning |
| --- | --- |
| `needs-triage` | A maintainer must evaluate the issue. Clear after evaluation. |
| `needs-info` | Waiting on the reporter after a specific question. Keep only while outstanding. |
| `ready-for-agent` | Target, scope, acceptance evidence, inputs, and stop conditions are specified for unattended work. |
| `ready-for-human` | A person must implement it; record the reason. |
| `wontfix` | Will not be worked on; record the reason. Does not close the issue by itself. |

## Wayfinder

- Map: one issue labelled `wayfinder:map` (Notes, Decisions-so-far, Fog).
- Child: a sub-issue of the map, labelled `wayfinder:<research|prototype|grilling|task>`. Without sub-issues, list it in the map body and start the child body with `Part of #<map>`.
- `blocked_by`: `gh api --method POST repos/<owner>/<repo>/issues/<child>/dependencies/blocked_by -F issue_id=<blocker-db-id>` (database id from `gh api repos/<owner>/<repo>/issues/<n> --jq .id`). Fallback: a `Blocked by: #<n>` line atop the child. Unblocked when every blocker is closed.
- Frontier: open children with no open blocker and no assignee, in map order. Claim with `gh issue edit <n> --add-assignee @me`.
- Resolve: comment the answer, close the child, then append a pointer to the map's Decisions-so-far.
