<!-- gitnexus:start -->
# GitNexus — Code Intelligence

This project is indexed by GitNexus as **dhpk**.

> Index stale? Run `node .gitnexus/run.cjs analyze --skip-agents-md --skip-skills` from the project root to refresh the index while preserving repository guidance and the user-level GitNexus skills. Check `analyze --help` before using version-specific options. No `.gitnexus/run.cjs` yet? Bootstrap with `npx`, `bunx`, or `pnpm dlx` — e.g. `bunx gitnexus@latest analyze --skip-agents-md --skip-skills` (npm 11 npx crash; #1939).

## Always Do

- **MUST run impact before editing a function, class, or method.** Use `impact({target: "symbolName", direction: "upstream"})` or `node .gitnexus/run.cjs impact "symbolName" --direction upstream --repo .`; report callers, processes, and risk. Never substitute grep for graph analysis. Prose, skill, and guidance files have no call-graph symbol: use `detect_changes` before commit. A target-not-found impact is not a gate for those files.
- **MUST analyze graph changes before committing.** Use `detect_changes({scope: "all"})` (MCP) or `node .gitnexus/run.cjs detect-changes --scope all --repo .` (CLI fallback). `partial: true` or `truncated: true` is not a clean check — a zero means unseen, not unaffected; re-run it. For regression review: `detect_changes({scope: "compare", base_ref: "main"})` or `node .gitnexus/run.cjs detect-changes --scope compare --base-ref "main" --repo .`.
- MUST warn on HIGH/CRITICAL `risk` pre-edit; never use `riskSharedAxes` to waive a HIGH/CRITICAL `risk` warning. Compare File/symbol: MCP File omits axes; Graph-RAG expands File.
- **MUST treat `risk: UNKNOWN` as unresolved, not as low.** An empty caller set is not evidence the symbol is unused — it can also mean the callers are not resolvable by the index (plain-object property access, dynamic dispatch, cross-language calls). `impact` pairs `UNKNOWN` with a `riskNote` saying so. Confirm with a text search before treating the symbol as safe to change or delete; do not proceed on the strength of a zero.
- **MUST use `query({query: "concept"})` for concepts/flows, `context({name: "symbolName"})` for a named symbol, or `impact` for blast radius, on read-only callers, dependencies, imports, or execution flow.** Graph first; text search only for empty/`UNKNOWN`/literals.
- For security review, `explain({target: "fileOrSymbol"})` lists taint findings (source→sink flows; needs `analyze --pdg`).

## Never Do

- Never rename symbols with find-and-replace — use `rename`, which understands the call graph.

## Resources

| Resource | Use for |
| --- | --- |
| `gitnexus://repo/dhpk/context` | Codebase overview, check index freshness |
| `gitnexus://repo/dhpk/clusters` | All functional areas |
| `gitnexus://repo/dhpk/processes` | All execution flows |
| `gitnexus://repo/dhpk/process/{name}` | Step-by-step execution trace |

## CLI

| Task | Read this skill file |
| --- | --- |
| Understand architecture / "How does X work?" | `docs/agent-guidance/gitnexus.md` |
| Blast radius / "What breaks if I change X?" | `docs/agent-guidance/gitnexus.md` |
| Trace bugs / "Why is X failing?" | `docs/agent-guidance/gitnexus.md` |
| Rename / extract / split / refactor | `docs/agent-guidance/gitnexus.md` |
| Tools, resources, schema reference | `docs/agent-guidance/gitnexus.md` |
| Index, status, clean, wiki CLI commands | `docs/agent-guidance/gitnexus.md` |
<!-- gitnexus:end -->

- **GitNexus `impact` or `context` returns not found, `UNKNOWN`, or a version error:** follow [GitNexus recovery](docs/agent-guidance/gitnexus.md#recovery) before falling back to text search.
- **Editing plugin sources, skills, agents, rules, or guidance:** load the matching page from the [agent guidance index](docs/agent-guidance/README.md), including [plugin development](docs/agent-guidance/plugin-development.md) and [writing for agents](docs/agent-guidance/writing-for-agents.md); Codex projection rules live in [Codex guidance](codex/guidance.md). For specifications and development records, follow [document storage by type](docs/README.md) and [OpenSpec authoring](docs/agent-guidance/openspec-authoring.md), including superpowers workflows.
- **Changing skill or guidance prose that ships in a package:** follow [daily skill prose](docs/agent-guidance/plugin-development.md#daily-skill-prose): edit the canonical file, refresh the marketplace companion, commit that clean tree, then generate surfaces outside the checkout. Release-shaped output still uses the [generated-output preflight](docs/agent-guidance/plugin-development.md#ci-preflight-for-generated-and-release-shaped-changes). Surface ownership stays in [distribution surfaces](docs/distribution-surfaces.md).
- **Orchestrating implementation:** follow the canonical [execution policy](rules/execution-policy.md) — record decision state, run the read-only reasoner before a writer when required, keep planner/review/CI/archive/PR checkpoints, and leave external `/opsx:apply` unchanged. When several workers run in parallel worktrees, follow [parallel worktree workers](docs/agent-guidance/parallel-worktree-workers.md).
- **Releasing dhpk:** follow [RELEASE.md](RELEASE.md) ([release candidate preparation](RELEASE.md#release-candidate-preparation), [merge and publish](RELEASE.md#merge-and-publish)); the merge is always human and must be a merge commit.
- **Developing dhpk:** follow the repository's [Project Convention](rules/dhpk-project-conventions.md) for branches, changelog, applicable OpenSpec delivery, closeout, and shell habits. Consumer projects supply their own conventions.
- **Project workflow defaults:** Agent-First and multi-file Plan Mode are task-fit recommendations; use them when ownership, uncertainty, risk, or coordination supports them. Apply an 80% coverage target only when project/task acceptance or runner configuration makes it applicable; do not invent a universal threshold. See the [execution policy](rules/execution-policy.md) and [testing governance](docs/testing-governance.md). They do not override stronger current-session instructions or change user-global settings.

## Agent skills

### Issue tracker

GitHub Issues 是本專案的 issue tracker。依 `docs/agents/issue-tracker.md` 使用 `gh`。

### Triage labels

使用 `needs-triage`、`needs-info`、`ready-for-agent`、`ready-for-human`、`wontfix`。詳見 `docs/agents/triage-labels.md`。

### Domain docs

本專案採 single-context。讀取根目錄的 `GLOSSARY.md` 和相關 `docs/adr/`。詳見 `docs/agents/domain.md`。

## Repeat-mistake rules

Each rule pairs with what enforces it. When a correction repeats a listed rule, move its enforcement up a level instead of adding prose.

| Rule | Enforced by |
| --- | --- |
| Edit canonical sources, never the `codex/supporting/` copies. | `npm run gen:fixpoint` writes them; `tests/codex-skill-metadata.test.js` fails on drift. |
| Run `npm run gen:fixpoint` after an OpenSpec archive or spec sync. | `tests/format-openspec-specs.test.js` fails on heading spacing. |
| Run `npm run gen:fixpoint` after editing skills, `distribution.yaml`, rules, or merging `develop`. | `npm run check:generated` (and `npm run ci`) fails on `dist/plugin`, `dist/stacks`, or `manifests/` drift, naming `npm run gen:fixpoint`. |
| Work in your own worktree; another session may switch the shared main checkout, so re-check the branch before any git write. | Judgment; docs only (a blocking hook is deferred). |
| Run `git` as the first word (`git -C <path>`), name explicit paths, and add files one by one. | bash-guard hooks block the other shapes. |
| A merge into `develop` leaves `Closes #N` issues open; close them per [issue tracker](docs/agents/issue-tracker.md) only when the task says so. | Judgment; docs only. |

## Guidance ownership

`AGENTS.md` is the only repository instruction entrypoint source. Edit it directly; `CLAUDE.md`, `codex/AGENTS.md`, and `cursor/AGENTS.md` are relative symlinks to this file. Resolve reference links from the repository root. Load [Codex guidance](codex/guidance.md) for Codex work and [Cursor guidance](cursor/guidance.md) for Cursor work; these are topic references, not separate instruction entrypoints.
