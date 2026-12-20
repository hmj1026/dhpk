Claude Code version compared: 2.1.353

Maintainer-only record of review capabilities observed from a running Claude Code session. Built-in text is summarized here and is not copied into this file. Cloud-hosted review commands are outside this matrix.

| Built-in | Observed as | Capability | dhpk counterpart | Status | Evidence | Absorbed in |
| --- | --- | --- | --- | --- | --- | --- |
| /simplify | bundled-skill | Review the current change for duplicated logic and name a behavior-preserving replacement | skills/code-simplify/SKILL.md | covered | `skills/code-simplify/SKILL.md` | |
| /simplify | bundled-skill | Review efficiency and altitude of the resolved change | skills/code-simplify/SKILL.md | covered | `skills/code-simplify/SKILL.md` | |
| /simplify | bundled-skill | Apply behavior-preserving cleanups and leave files unchanged when writes are not allowed | skills/code-simplify/SKILL.md | covered | `skills/code-simplify/SKILL.md` | |
| /simplify | bundled-skill | Skip correctness and security defects and leave them to a review workflow | skills/code-simplify/SKILL.md | covered | `skills/code-simplify/SKILL.md` | |
| /simplify | bundled-skill | When the resolved diff is small, review all four angles in one pass | skills/code-simplify/SKILL.md | gap-absorbed | `skills/code-simplify/SKILL.md` | `skills/code-simplify/SKILL.md` `tests/validate-review-capability-matrix.test.js` |
| /simplify | bundled-skill | After a planned cleanup, name a verification check | skills/code-simplify/SKILL.md | covered | `skills/code-simplify/SKILL.md` | |
| /code-review | bundled-skill | When the fixed point is missing, review the current change | skills/diff-review/SKILL.md | gap-absorbed | `skills/diff-review/SKILL.md` | `skills/diff-review/SKILL.md` `tests/validate-review-capability-matrix.test.js` |
| /code-review | bundled-skill | Report findings with a file, line, severity, and concrete failure scenario | agents/code-reviewer.md | covered | `agents/code-reviewer.md` | |
| /code-review | bundled-skill | Check the change against project conventions when those conventions exist | skills/diff-review/SKILL.md | covered | `skills/diff-review/references/axes.md` | |
| /code-review | bundled-skill | Note missing tests for newly added behavior | skills/change-verdict/SKILL.md | covered | `skills/change-verdict/SKILL.md` | |
| /code-review | bundled-skill | Keep the review read-only and return findings without editing the tree | skills/diff-review/SKILL.md | covered | `skills/diff-review/SKILL.md` | |
| /code-review | bundled-skill | Host effort-level switches on the built-in invocation | skills/diff-review/SKILL.md | not-applicable | | |
| /security-review | bundled-command | Review the branch diff against the default remote head for security defects | skills/change-verdict/SKILL.md | covered | `skills/change-verdict/references/shared/review-workflow.md` | |
| /security-review | bundled-command | Report injection with severity, an exploit scenario, and a parameterized-query fix | agents/security-reviewer.md | covered | `agents/security-reviewer.md` | |
| /security-review | bundled-command | Stay on security findings and leave non-security duplication out of the report | agents/security-reviewer.md | covered | `agents/security-reviewer.md` | |
| /security-review | bundled-command | Stop with a visible error when the default comparison base cannot be resolved | skills/change-verdict/SKILL.md | covered | `skills/change-verdict/references/shared/review-workflow.md` | |
| /review | bundled-command | Run the same read-only change review as the bundled code-review skill | skills/diff-review/SKILL.md | covered | `skills/diff-review/SKILL.md` | |
| /review | bundled-command | When the fixed point is missing, review the current change | skills/diff-review/SKILL.md | gap-absorbed | `skills/diff-review/SKILL.md` | `skills/diff-review/SKILL.md` `tests/validate-review-capability-matrix.test.js` |
