# Mode: intake

Read this file only when the first argument is `intake`. It does not require any other mode to have run and does not invoke another mode.

Tracker rules and label meanings: `docs/maintainer/issue-tracker.md`.

## Without an issue number

- **Input**: none.
- **Result**: an attention queue, oldest first, of open issues that are unlabelled, labelled `needs-triage`, or labelled `needs-info` with reporter activity since the last notes (a reporter comment after the most recent mode comment or label change).
- **Label applied**: none.
- **Confirmation**: none. This form is read-only; it posts nothing and changes nothing.

List each entry as `#<n> <title> — <why it needs attention>`. Pull requests are not part of the queue.

## With an issue number

- **Input**: one issue.
- **Result**: a report with the redundancy check, the claim verification, and a recommended category and state. No comment is posted.
- **Label applied**: only labels. Exactly one of `bug` or `enhancement`, and exactly one of the five state labels (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). Other existing labels are neither added, removed, nor treated as a conflict. The previous state label is removed when a new one is set.
- **Confirmation**: list the exact label change (added and removed) and apply it only after the maintainer confirms. An instruction that already names the issue and the target state counts as confirmation. There is no draft-only parameter.

Steps:

1. Read the body and every comment (`gh issue view <n> --json title,body,labels,comments`). An "Agent Brief" comment supersedes the body.
2. If two or more state labels are present, stop and ask the maintainer which one holds. Do not change labels until they decide.
3. Redundancy check: search the code for an existing implementation by domain concept (use `GLOSSARY.md` terms) and report where you looked. Search issues labelled `wontfix` (`gh issue list --label wontfix --state all --search <terms>`) for an earlier rejection and cite the issue.
4. Verify the claim. Reproduce a bug where possible and record the command and result; for an enhancement, confirm the stated current behavior against the code.
5. Recommend a category and a state. Allowed transitions: unlabelled, `needs-triage`, then `needs-info`, `ready-for-agent`, `ready-for-human`, or `wontfix`; `needs-info` returns to `needs-triage` after the reporter replies.
6. Change a label on its own only to set `needs-triage`, or when the maintainer names the target state directly. Otherwise report the recommendation and leave the comment mode (`clarify`, `brief`, `decline`) to the caller.

Report shape: `Redundancy`, `Verification`, `Recommended category`, `Recommended state`, `Label change` (exact), `Applied: yes | no`.
