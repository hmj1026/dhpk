# Execution Policy

Always-on baseline lives in `${POLICY_BUNDLE_ROOT}/rules/execution-policy-kernel.md`. Code-enforced contracts (`dispatch-engine.js` (not shipped in the Directory Plugin), `dispatch-contract.js` (not shipped in the Directory Plugin), `fast-worker-selector.js` (not shipped in the Directory Plugin), `resolve-review-triggers.js` (not shipped in the Directory Plugin), `hooks/hooks.json`, `agents/INDEX.md`) are authoritative over prose.

## Change classification & test-first reuse

Classify the task before loading heavy references or writing code:

| Scope | Action |
|---|---|
| Tiny localized edit (typo, single-line, docs) | Edit directly; run the affected check. |
| Known-cause bug fix | Reproduce or verify failure seam first; fix + targeted test. |
| Feature or multi-file behavior change | Confirm boundary/spec first; test-first where a public seam exists; dispatch triggered reviewers after edits. |
| Architecture / unresolved root cause | Read-only `architect` or `deep-reasoner` first; see Architect vs deep-reasoner in `rules/model-economics.md`. |

Reuse confirmed seams and valid RED/GREEN evidence on the same snapshot. Material risk signals (schema/migration, auth/security, public API/contract, multi-surface generation, data loss) raise review and verification depth regardless of file count.

## Orchestration & dispatch

Record the dispatch decision (`assigned scope`, `reasoner result`, `verification target`) before delegating writes.

| Work shape | Default role | Notes |
|---|---|---|
| Fast exploration / codebase survey | `Explore` | Read-only. Also takes lookups the orchestrator would otherwise run inline: 3 or more grep or read steps in a row, FAIL lines in a test or CI log, issue or PR state checks. |
| Small mechanical edit | inline `Edit` by the orchestrator while no implementation worker owns the change; otherwise `dhpk-lite:fast-worker` | After a worker is dispatched for a task or branch, corrections (review findings, failed verification or CI, merge conflicts) go back to a worker as one fix-spec; see ADR-0050. A mechanical edit that passes the admission gate in `agents/quick-worker.md` goes to `dhpk-lite:quick-worker` by default; a `quick-worker` `RESULT: BLOCKED` is re-dispatched once to `dhpk-lite:fast-worker` with the same spec plus the failure output. A host without the `quick-worker` role keeps using `fast-worker`. |
| Standard scoped implementation | `fast-worker` | Explicit file ownership; see `${POLICY_BUNDLE_ROOT}/docs/subagent-prompt-template.md`. Applies to production GREEN, fix-specs with a settled seam, and other mechanical slices — not to choosing the seam or first RED (rows below). |
| Test seam choice, acceptance-to-test design, RED evidence | `tdd-guide` | Pre-edit specialist. Default: prove RED, then hand production GREEN to `fast-worker` (or Codex `worker`) via a worker-ready fix-spec. Owns minimal GREEN only when the parent explicitly authorizes a bounded slice. Not Playwright journeys (`e2e-runner`) or full-suite scheduling (orchestrator). Method prose: `skills/tdd-workflow`; invoke the skill in the main context when no separate RED owner is needed. |
| Architecture / boundary design | `architect` | Read-only pre-implementation. |
| Root-cause diagnosis during impl | `deep-reasoner` | Read-only. |
| External CLI execution (when configured) | `codex-worker` / `codex-reasoner` / `agy-worker` | Opt-in via `<role>_target` config; GPT-6 defaults per `manifests/host-profiles.json`. |
| Specialized review | `code-reviewer`, `security-reviewer`, `database-reviewer`, `frontend-reviewer`, `migration-reviewer`, `doc-reviewer`, `silent-failure-hunter` | Read-only; run triggered roles in one parallel wave. |

### Context tiers & writer caps

- Choose `cold` (standalone 5-part packet), `bounded` (scoped files + symbols), or `full` (only when cross-cutting state requires it). Subagents do not inherit parent conversation rules.
- **Long-running writer cap**: bound each writer dispatch to a clear, disjoint file set; never let two parallel writers touch the same file; never run `git checkout`/`git restore` across another writer's scope.
- Never stop an in-flight side-effecting command blindly; wait or reconcile shared state before retrying.
- Always specify the exact diff base (`git diff` uncommitted tree vs `<base>..HEAD`) and re-verify live file state before citing symbols or line numbers.
- If a deferred tool is unavailable in the active turn, fetch it via `ToolSearch` before concluding it is missing.

## Post-implementation review gate

- Run `resolve-review-triggers.js` (not shipped in the Directory Plugin) to determine mechanical reviewer triggers; add semantic back-stops for hot tables, template `<script>` injection, domain invariants, silent failure swallowing, or structural doc drift.
- Keep each domain verdict independent; reviewers are read-only; fix every `CRITICAL` / `BLOCK` finding before completion.

## Edit tool discipline

- Prefer dedicated file-edit tools over shell redirections; preserve symlinks (never overwrite a symlink target unintentionally) and copy CJK/fullwidth strings verbatim in `old_string` matches.

## Anti-loop & verification ceilings

- See Loop limits in `rules/execution-policy-kernel.md`.
- On a fixed post-edit snapshot, read-only reviews and tests may run concurrently. Do not start a second full test suite on an unchanged HEAD when valid local results already exist.
- Apply coverage thresholds only when project or task acceptance requires them; do not invent a universal percentage.
