---
name: dhpk-agents-index
description: 'Reference index for the agents shipped by the dhpk plugin.'
---

# Agents Index (dhpk plugin)

<!-- dhpk-agent-roster-counts: {"schema":"dhpk.agent-roster-counts.v1","total":34,"root":33,"module":1} -->

> The roster is registered in `.claude-plugin/plugin.json` and discovered as `dhpk:<name>` after install.

## Agent contract

Each role states its scope, entitlements, completion evidence, and next-role
handoff in its own file. This index owns roster and trigger navigation; the
frontmatter and `rules/execution-policy.md` remain the SSOT for registration,
precedence, and dispatch behavior.

## Advisory reviewer dispatch (7 reviewer roles: 5 default triggers, 2 opt-in)

Roster and trigger navigation only. Reviewer dispatch is recommended, not
enforced; the advisory dispatch rules live in `rules/execution-policy.md`. Do not restate those tables
here.

| Agent | Model | When it fires |
|-------|-------|----------------|
| [database-reviewer](database-reviewer.md) | sonnet | SQL / schema / migration / Repository edits |
| [security-reviewer](security-reviewer.md) | sonnet | Auth / authz / crypto / file-upload edits |
| [frontend-reviewer](frontend-reviewer.md) | sonnet | JS/TS edits when the `js` module is active; template-embedded `<script>` blocks (AI-judgment backfill) |
| [code-reviewer](code-reviewer.md) | sonnet | **Recommended for a completed implementation wave** |
| [doc-reviewer](doc-reviewer.md) | haiku | Edits under `.claude/{agents,rules,commands,skills,manifests}/`, `docs/`, `openspec/`, or top-level `CLAUDE.md` / `AGENTS.md` / `README*.md` — covers both frontmatter schema (name/model/tools) for `.md` DSL artifacts AND cross-file SSOT / link-validity checks |

Agent names are overridable via `userConfig.review_agents` — a project can point reviewer dispatch at its own `code-reviewer-<project>` and friends instead of the plugin defaults. All seven reviewer roles are available by default; reduce or replace the list through configuration.

**Opt-in triggers, not opt-in roles:** [polyfill-reviewer](../modules/library-author/agents/polyfill-reviewer.md) (module-shipped, below) and [migration-reviewer](migration-reviewer.md) are available roles whose recommendation depends on a separately configured trigger (polyfill: `library-author` module trigger; migration: a project's `module.yaml` `migration:` trigger or `review_trigger_extra_paths` `mig:`). See [migration-reviewer](migration-reviewer.md) and the Module-shipped agents section below for detail.

**Documentation role (always-on):** `doc-reviewer` covers both frontmatter schema validation and cross-file SSOT / link-validity checks in one review; no separate artifact slot is needed.

## Implementation workers

Not a post-edit hook. Implement-phase routing is owned by
`rules/execution-policy.md` `## Orchestration & dispatch` (SSOT). This table is
roster navigation for the shipped worker/reasoner roles.

| Agent | Model (default) | Role |
|-------|-------|----------------|
| [tdd-guide](tdd-guide.md) | sonnet | Test-first unit/integration specialist (pre-edit): owns test seam, acceptance design, RED, and scoped runs; hands production GREEN to the configured implementation role by default, with TDD-owned GREEN only for an explicitly authorized minimal slice |
| [deep-reasoner](deep-reasoner.md) | opus | Read-only reasoning worker — root-cause analysis, algorithm design, complex debugging, design synthesis. Returns a conclusion contract (conclusion + `file:line` evidence + next actions); defers DDD/cross-module design to `architect` |
| [cli-reasoner](cli-reasoner.md) | sonnet + codex or grok CLI | **codex or grok CLI available** — canonical `deep-reasoner` backend on the CLI that the request names, selected by `reasoner_target=<codex-cli or cursor>/<model>[:<effort>]` or an explicit request, with a read-only sandbox, dispatcher-attested runtime/deadline, and the same conclusion contract |
| [codex-reasoner](codex-reasoner.md) | sonnet + codex CLI | Deprecated alias of `cli-reasoner` with the CLI pinned to codex |
| [fast-worker](fast-worker.md) | sonnet | Write-capable mechanical implementer — executes a precise task spec (files + change intent + verification command), surgical edits only, reports pass/fail + edited-file list, escalates on ambiguous specs |
| [quick-worker](quick-worker.md) | haiku | Literal-sweep tier below fast-worker — only for a spec that names every target file and the exact edit (rename, docblock or anchor text, format-only, literal fix-spec) with one deterministic verification; one attempt, then `BLOCKED` (`needs judgment`) so fast-worker takes over |
| [cli-worker](cli-worker.md) | sonnet + codex, agy or grok CLI | **codex, agy or grok CLI available** — canonical `fast-worker` backend on the CLI that the request names (GPT-6 defaults for codex; all defaults in `manifests/host-profiles.json`), with dispatcher-attested runtime/deadline and the same task-spec, verification, and edited-file accounting contract |
| [codex-worker](codex-worker.md) | sonnet + codex CLI | Deprecated alias of `cli-worker` with the CLI pinned to codex |
| [agy-worker](agy-worker.md) | sonnet + agy CLI | Deprecated alias of `cli-worker` with the CLI pinned to agy |
| [cli-reviewer](cli-reviewer.md) | sonnet + codex or grok CLI | Internal shared-runner read-only reviewer on the CLI that the request names; capability-gated and not a native Codex dispatch target; routes through the canonical launcher only when the capability is available |
| [codex-reviewer](codex-reviewer.md) | sonnet + codex CLI | Deprecated alias of `cli-reviewer` with the CLI pinned to codex |

Role models are configurable per project via `userConfig.reasoner_target` / `userConfig.worker_target` (see `rules/execution-policy.md` `## Orchestration & dispatch`) — frontmatter above shows the shipped default, not necessarily the effective value.

Worker target selection is owned by `scripts/fast-worker-selector.js`. This index only lists the shipped roles above.

## Situational

| Agent | Model | When to invoke |
|-------|-------|----------------|
| [architect](architect.md) | fable | Cross-module design, DDD layering, tech-debt analysis (highest per-token Claude tier, see rules/model-economics.md; up-only escalation for HIGH-risk designs) |
| [planner](planner.md) | opus | Requested plan consultant for critique / blind-sketch / dual-plan and manual warm or cold review. Caller-provided scope is `auto\|bounded\|discovery`, distinct from work mode; bounded permits ≤4 named-source reads and 0 children, discovery ≤12 reads and ≤2 read-only children, and warm review ≤4 new reads. Pre-implementation verdicts remain `ENDORSE\|AMEND\|REPLACE`; review verdicts remain `SHIP\|FIX-THEN-SHIP\|RECONSULT`; actual reads, children, and blockers fit the existing VERDICT-first + `END` telegraphic protocol. Neither `architect` (DDD/cross-module design) nor `deep-reasoner` (implement-phase conclusion contract) carries this verdict/critique contract or dual-role warm review. |
| [refactor-cleaner](refactor-cleaner.md) | sonnet | Dead-code removal, dedup, splitting large files |
| [ui-ux-verifier](ui-ux-verifier.md) | sonnet | UI vs spec audit, screenshot diffs |
| [performance-analyzer](performance-analyzer.md) | sonnet | N+1 queries, EXPLAIN, index/perf audits |
| [doc-updater](doc-updater.md) | sonnet | Doc / codemap updates after a structural change makes docs stale |
| [docs-writer](docs-writer.md) | sonnet | Write or revise assigned documentation (QA manuals, guides, docblock prose) from confirmed sources; reports sources and unresolved facts. Distinct from doc-updater (stale-doc refresh after a structural change) |
| [docs-lookup](docs-lookup.md) | haiku | Library / framework / API doc lookup (Context7) |
| [harness-reviser](harness-reviser.md) | sonnet | Scoped harness configuration review and fixes |
| [migration-reviewer](migration-reviewer.md) | sonnet | DB migration up/down symmetry, multi-tenant FK/index collision, online-DDL safety on high-volume tables |
| [version-matrix-impact-reviewer](version-matrix-impact-reviewer.md) | sonnet | Per-change blast radius across a CI version matrix (PHP × Laravel/Symfony, Yii 1×2); recommends the minimum testsuite subset |
| [build-resolver](build-resolver.md) | sonnet | Python / Swift / Rust build-error resolution with language-specific guides — 3-attempt-then-escalate, re-runs the exact failed command |
| [silent-failure-hunter](silent-failure-hunter.md) | sonnet | Deep error-handling audit — empty catch / swallowed exceptions / error-hiding fallbacks / lost stack traces / missing rollback. Situational delegate of code-reviewer (not an unconditional post-edit role) |
| [type-design-analyzer](type-design-analyzer.md) | sonnet | Score a type's design on encapsulation / invariant expression / usefulness / enforcement ("make illegal states unrepresentable"). Read-only |
| [e2e-runner](e2e-runner.md) | sonnet | Author / run / stabilize Playwright journeys, helpers, fixtures, and artifacts. Application-code failures return a fast-worker-ready fix-spec; after the fix, this agent re-runs the originating journey as acceptance. Distinct from ui-ux-verifier (page-vs-spec audit) |
| [smoke-tester](smoke-tester.md) | sonnet | Read-only live-runtime probe: drives the real running system with one orchestrator-supplied concrete scenario and asserts on observed values (`Verdict:`-first-line contract). No MCP tools: the caller owns DB and server-log checks. Distinct from e2e-runner (authors/runs Playwright specs, write-capable, web-scoped) and the feature-verify skill (main-context P0-P5, not a dispatchable isolated agent) |
| [qa-executor](qa-executor.md) | sonnet | Live manual QA executor: runs assigned QA-manual cases through a browser skill, writes one verdict per case with observed evidence into one assigned results file; live-data writes only inside an explicit authorized fixture scope. No MCP tools: the caller owns DB and server-log checks. Distinct from smoke-tester (one scenario, no Skill tool), e2e-runner (authors specs), and ui-ux-verifier (page-vs-spec audit) |

> **How situational agents are reached** (none are unconditional post-edit roles).
> The semantic review back-stops are in `## Post-implementation review gate` of
> `${CLAUDE_PLUGIN_ROOT}/rules/execution-policy.md`. This list is navigation
> only:
> - `architect` ← `flow-guide` classification / architecture handoff
> - `code-simplify` ← `/simplify` (Simplification Pass counterpart; `refactor-cleaner` remains the back-stop for >800-line splits / cross-file dedup / multi-module dead-code sweep)
> - `silent-failure-hunter`, `type-design-analyzer` ← `code-reviewer` Delegate table (both also have an execution-policy back-stop: silent failure swallowing and domain invariants) — so they ride the code review in `change-verdict` and confirmed implementation workflows
> - `doc-updater` ← a structural change that makes docs stale (it runs `/dhpk:doc-maintain codemap` + `/dhpk:doc-maintain update`)
> - `docs-lookup` ← a question about current library/API docs (Context7)
> - `tdd-guide` / `tdd-workflow` ← unit/integration post-development routes; the TDD capability is `UNAVAILABLE` when its configured test stack or dispatch backend is absent, and must not be silently remapped.
> - `e2e-runner` ← Playwright route-table entry (`agent:e2e-runner`); report `UNAVAILABLE` when the Playwright agent capability is absent, without substituting another route.
> - `smoke-tester`, `qa-executor`, `docs-writer` ← the `general-purpose` reassignment paragraph in `## Plan sufficiency and planner selection` of `skills/flow-guide/references/implementation-dispatch.md`
> - `build-resolver`, `version-matrix-impact-reviewer` ← their own descriptions; Python and Swift require their active language module, while Cargo is eligible without a Rust module

## Module-shipped agents

| Agent | Ships with | When it fires |
|-------|-----------|----------------|
| [polyfill-reviewer](../modules/library-author/agents/polyfill-reviewer.md) | `library-author` module | Recommended after editing `.php` files with multi-major-version runtime guards (`version_compare`, `class_exists`, `PHP_VERSION_ID`, …). Only available when the `library-author` module is enabled. |

## Models

- **opus**: deep-reasoner (may be raised to fable per dispatch for multi-question policy adjudication, see rules/model-economics.md), planner (low-frequency, high-impact, deep reasoning)
- **sonnet**: reviewers, doc-updater (edits files), qa-executor (issues verdicts), tdd-guide, refactor, ui-ux, harness, docs-writer, fast-worker, cli-worker, cli-reasoner, cli-reviewer (and their deprecated aliases codex-worker, agy-worker, codex-reasoner, codex-reviewer) (daily-driver; the CLI-backed roles run their work on an external codex/agy/grok backend — `cli-reasoner` reasons read-only on codex or grok)
- **haiku**: docs-lookup, doc-reviewer (high-frequency, templated, cost-first; read-only lookup and lint), quick-worker (literal mechanical sweeps only; admission gate in `quick-worker.md`)
- **fable**: architect, plus per-dispatch deep-reasoner raises for multi-question policy adjudication; highest per-token Claude tier, with up-only escalation for HIGH-risk designs via the configured-role override (see rules/model-economics.md)

## Language-module context

Generic agents (code-reviewer, security-reviewer, database-reviewer, architect, tdd-guide, refactor-cleaner, performance-analyzer, migration-reviewer, silent-failure-hunter) ship a **stack-neutral** description + a language-agnostic baseline, then **load only the matching stack's trap sheet on demand** from `agent-traps/<agent>/<stack>.md`. Shared detection order lives in `agent-traps/_common/trap-sheet-loader.md` (`$DHPK_ACTIVE_MODULES`, then project-root manifests). Agent-specific extras and remaps stay in that agent's trap-sheet section. Enabling a `dhpk` module additionally surfaces that module's deeper skills/references under `modules/<name>/`. See README's "Module enablement" walkthrough.
