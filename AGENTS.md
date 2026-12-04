<!-- gitnexus:start -->
# GitNexus — Code Intelligence

Indexed as **dhpk**. Refresh with `node .gitnexus/run.cjs analyze --skip-agents-md --skip-skills` (bootstrap via `bunx`/`pnpm dlx`, not `npx` #1939).

- **Pre-edit:** run `impact({target, direction: "upstream"})` (or `node .gitnexus/run.cjs impact "<sym>" --direction upstream --repo .`) before editing any function, class, or method. Warn on HIGH/CRITICAL risk; never use `riskSharedAxes` to waive it. Treat `risk: UNKNOWN` as unresolved and confirm with text search. Prose/guidance files have no call-graph symbol — use `detect_changes` pre-commit.
- **Pre-commit:** run `detect_changes({scope: "all"})` (or `--scope compare --base-ref main`). Re-run if `partial: true` or `truncated: true`.
- **Explore & rename:** use `query`/`context`/`impact` before text search; use `rename` instead of find-and-replace; use `explain` for security taint review. Recovery steps: [docs/agent-guidance/gitnexus.md](docs/agent-guidance/gitnexus.md#recovery).
<!-- gitnexus:end -->

- **Developing dhpk:** follow [dhpk project conventions](rules/dhpk-project-conventions.md) (branch `feat|fix|docs|refactor/*` → `develop`, changelog fragments, closeout, zsh habits) and [CODING_STANDARDS.md](CODING_STANDARDS.md) for reviewer judgment.
- **Editing plugin sources, rules, or guidance:** load only the matching topic in [docs/agent-guidance/README.md](docs/agent-guidance/README.md), [codex/guidance.md](codex/guidance.md), or [cursor/guidance.md](cursor/guidance.md). Document storage taxonomy: [docs/README.md](docs/README.md).
- **Generated surfaces:** edit canonical sources (never `codex/supporting/` or `dist/`), then run `npm run gen:fixpoint` and `npm run check:generated`. Surface ownership: [docs/distribution-surfaces.md](docs/distribution-surfaces.md).
- **Orchestration & releasing:** execution policy is [rules/execution-policy.md](rules/execution-policy.md) (parallel worktrees: [docs/agent-guidance/parallel-worktree-workers.md](docs/agent-guidance/parallel-worktree-workers.md)). Releasing follows [RELEASE.md](RELEASE.md) (human merge commit only).
- **Domain & issues:** single-context domain vocabulary lives in [GLOSSARY.md](GLOSSARY.md) and active [docs/adr/](docs/adr/); flag ADR conflicts explicitly. GitHub Issues workflow (`gh`, `Closes #N` on `develop` vs `main`, wayfinder): [docs/agents/issue-tracker.md](docs/agents/issue-tracker.md); labels come from `gh label list`.
- **Worktree & git discipline:** work in your own worktree and re-check the active branch before any Git write; run `git` as the first command word (`git -C <path>`), name explicit paths, and stage files individually.
- **Workflow defaults:** Agent-First and Plan Mode are task-fit recommendations; apply coverage targets only when task/runner acceptance requires them ([docs/testing-governance.md](docs/testing-governance.md)).
- **Repeat mistakes:** promote recurring failures into code, types, validators, or tests rather than adding prose.
- **Entrypoint ownership:** `AGENTS.md` is the sole root instruction source; `CLAUDE.md`, `codex/AGENTS.md`, and `cursor/AGENTS.md` are relative symlinks enforced by `npm run validate:agent-guidance`.
