# Save Phase

Save creates a resumable handoff from the live worktree. It does not require a
commit, and it never reverts, deletes, or stashes uncommitted files.

## Package and path contract

`$SKILL_DIR` denotes the physical directory containing the selected `SKILL.md`;
it is path notation, not an ambient environment variable or repository-root
lookup. Resolve it before invoking helpers from an arbitrary consumer cwd.

Use the package-local `"$SKILL_DIR/scripts/"` helpers:

- `detect-phase.sh` (not shipped in the Directory Plugin) — phase token before entering Save.
- `extract-compact.sh` (not shipped in the Directory Plugin) — family-owned compact extractor.
- `post-obs.sh` (not shipped in the Directory Plugin) — family-owned optional observation client.
- `set-handoff-state.sh` (not shipped in the Directory Plugin) — recoverable `saved|consuming|consumed` transition.
- `write-handoff.sh` (not shipped in the Directory Plugin) — atomically writes the complete handoff payload from
  stdin to one explicit path; it requires the `python3` capability.

Resolve `HANDOFF_PATH` as `.scratch/<change-id>/apply-resume.md` on every Host, using the `change-id` selected in step 5 (Identify the change); resolve the path before the first helper call and stop `BLOCKED` when no change can be selected.
Pass that path explicitly
as the helper's trailing handoff-path argument (for example,
`detect-phase.sh` (not shipped in the Directory Plugin) or
`set-handoff-state.sh` (not shipped in the Directory Plugin)); never
let a helper infer it from the current directory. Call
`write-handoff.sh` (not shipped in the Directory Plugin) with the complete
handoff bytes on stdin after the Save content is assembled. Missing package assets are
`BLOCKED_RESOURCE_MISSING`; an unavailable `python3` writer capability is
`BLOCKED` and does not permit a shell fallback.

## Steps

1. **Optional commit gate.** Commit only after a separate explicit request.
   List unstaged changes and ask whether to include them. If skipped or the
   optional `smart-commit` capability is unavailable, record
   `commit: SKIPPED` or `commit: UNAVAILABLE` and continue from the live tree.
2. **Optional precommit gate.** Run `precommit --fast` only when the operator or
   project enables it. `PASS` continues. `FAIL` reports details and asks
   whether to save; a confirmed continuation records `precommit: FAILED`.
   A refusal stops without writing a handoff.
3. **Optional compact provider.** If `compact-save` is installed and enabled,
   invoke it and verify the newest `compact-notes/compact-*.json` exists. No
   file records `compact: UNAVAILABLE` and the embedded summary remains the
   source. A file is recorded as `COMPACT_JSON_PATH`; use the package-local
   `extract-compact.sh` (not shipped in the Directory Plugin) to read `L0`, `session_goal`, `completed`, `in_progress`,
   `key_decisions`, and `failed_approaches`.
4. **Optional memory provider.** When enabled and permitted, follow
   [post-observation](post-observation.md) to build the payload and launch the
   post without waiting. Preserve its PID/result path while Steps 5–6 run.
   Codex may use a native provider with the same collection contract; memory
   service availability is optional.
5. **Identify the change.** Select `change-id` in this order: command
   argument, most recent visible `openspec-apply-change <name>` (or its
   OpenSpec 1.x `/opsx:*` command), then the Host's native
   selection prompt. Announce the selected name. Read only unchecked and
   in-progress tasks:

   ```bash
   grep -E '^- \[[ ~]\]' openspec/changes/<change-id>/tasks.md
   ```

   A missing tasks file is `BLOCKED`; do not guess a renamed or archived
   change. Count `[ ]` and `[~]`, classify actionable steps versus completion
   criteria, and preserve the live worktree as truth.
6. **Non-blocking snapshot.** Record the current `change-verdict` risk level
   (`low|medium|high|critical`) when available. Set `model_suggestion` from
   the current Host/Role Default for the Role already implied by the next
   action, when that Role and default source are available. Otherwise write
   `unavailable`; do not infer a model from task count, task type, or vendor
   tiers, and do not require a dhpk catalog or a resource from another
   repository. The suggestion is advisory and never changes the active model.
7. **Collect and write the handoff.** First collect any pending observation
   through [post-observation](post-observation.md#collect-before-writing).
   Record its integer ID or `null` and the actual memory provider state; a null
   result does not prove observation persistence. Then create the host artifact
   directory and assemble the
   handoff payload with frontmatter containing:

   ```text
   change_id, saved_at, state: saved, model_suggestion, risk_level,
   precommit, commit, compact, remaining_tasks_count, compact_json_path,
   claude_mem_obs_id, claude_mem_tags, memory
   ```

   Embed `## Compact Summary`, `### Completed`, `### In Progress`,
   `## Next Actions`, and `## Completion Criteria`. Use `(未取得)` or an
   explicit unavailable marker when an optional provider supplied no data.
   Add a `## Verification Evidence` section before the context sections. Keep
   static rules and required checks first; put `### In Progress` and
   `### Latest Failed Evidence` at the end. Each check uses this shared shape:

   ```text
   - check: <exact command or named check>
     status: PASS | FAIL | NOT_RUN
     exit_code: <integer when run, otherwise N/A>
     evidence: <redacted output or repository-relative evidence path>
     reason: <why it passed, failed, or was not run>
   ```

   Redact credentials and private output before saving. A missing tool is
   `NOT_RUN` with the tool and reason recorded; it must never become `PASS`.
   A failed or unrun check does not prevent a truthful Save: preserve the
   atomic handoff and make the failed check the latest-failure entry when
   applicable. Do not invent an exit code or evidence path.
   Pipe the complete payload to the package-local
   `write-handoff.sh` (not shipped in the Directory Plugin) helper; its `python3` prerequisite must be available before
   Save can pass.
8. **Recommend the session boundary.** Continue in the current session when
   the next phase needs the discussion or decisions as its primary source and
   there is room to continue. A separate session can use Claude's `/fork` when
   the full discussion still matters, or `/new` when the saved summary and
   evidence pointers carry what is needed. Use a portable handoff when work
   moves to another Host, repository, directory, or person. If uncommitted
   changes matter, name the same live worktree; the handoff records context
   but does not carry the working tree. If an unresolved human decision can
   change scope or route, make that decision the next action. Base the
   recommendation on next-phase relevance, portability, live-worktree
   dependence, and open decisions, never the remaining-task count. Codex
   describes a current or new turn/session and never emits a required Claude
   command. If commit was skipped or unavailable, state that uncommitted files
   remain in the live worktree and the same worktree must be retained.

## Output and verification

Return the handoff path, change, remaining count, risk, precommit/commit/
compact/memory states, verification evidence, and one next action. Verify the file exists, has
`state: saved`, contains the required sections, and leaves unrelated files
untouched. A successful Save is evidence of a resumable snapshot, not an
OpenSpec implementation or commit.
