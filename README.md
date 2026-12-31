# dhpk — Dev Harness Plugin Kit for Claude Code

> **Languages**: **English** · [繁體中文](./README.zh-TW.md)
>
> Skill-platform upgrade: [English](./docs/skill-platform-migration.md) · [繁體中文](./docs/skill-platform-migration.zh-TW.md)
>
> Platform installation SSOT: [English](./docs/platform-installation.md) · [繁體中文](./docs/platform-installation.zh-TW.md)

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE) [![Version](https://img.shields.io/github/v/tag/hmj1026/dhpk?label=version&sort=semver)](https://github.com/hmj1026/dhpk/tags) [![CI](https://img.shields.io/github/actions/workflow/status/hmj1026/dhpk/ci.yml?branch=main&label=CI)](https://github.com/hmj1026/dhpk/actions/workflows/ci.yml) [![Claude Code Plugin](https://img.shields.io/badge/Claude%20Code-plugin-8A63D2)](https://docs.claude.com/en/docs/claude-code/plugins)[![Supported native route: Codex, AGY and Grok Build](https://img.shields.io/badge/native%20routes-Codex%20%7C%20AGY%20%7C%20Grok%20Build-brightgreen)](./docs/platform-installation.md#native-codex)

A generic, install-and-go Claude Code harness. It ships a **role-based agent roster** (root-level agents plus one module-scoped reviewer; see [`agents/INDEX.md`](./agents/INDEX.md)), skills invoked as `/dhpk:<skill-name>`, task-shaped portable capability families, a cross-session learning DB (opt-in), advisory reviewer dispatch (code / db / sec / frontend / doc / polyfill / migration), statusline, harness scripts, and **31 opt-in stack modules** across PHP, Yii, PHPUnit, Laravel, JavaScript, Vue, Laravel Mix, Next.js, React, Python, and iOS/Swift. Modules contribute hooks at runtime via the **wrapper-dispatch** model (see [`docs/hook-extension.md`](./docs/hook-extension.md)). A curated Codex CLI projection is included for dual-assistant projects.

> **Harness engineering over prompt engineering.** dhpk treats the agent's operating environment — hooks, reviewer dispatch, routing rules, and stack-aware modules — as the unit of leverage. Rather than hand-tuning one-off prompts, you install a reusable harness that makes the right checks fire automatically and keeps the model on the rails across sessions.

OpenSpec is an **optional external integration** — install the [OpenSpec plugin](https://github.com/Fission-AI/OpenSpec) separately if you want OpenSpec workflow commands. dhpk retains only its own value-add helper `opsx-apply-resume` (long-running OpenSpec session context handoff); the 10 generic OpenSpec wrapper skills/commands were unbundled in v0.2.1 since OpenSpec ships them upstream.

If you are not sure which skill or command to start with, use the **[Skill & Slash Command cheat sheet](./docs/skill-command-cheat-sheet.md)** first.

## Prerequisites

| Tool | Status | Why |
|------|--------|-----|
| `bash` | Required | All hook and helper scripts |
| `node` | Required for the dhpk CLI | `bin/dhpk`, validators, and installers; Node 24 or newer (the CI baseline is Node 26) |
| `git` | Required | Artifact path resolution; `git rev-parse --show-toplevel` |
| `python3` | Required for the Claude Bash gate | Inspects credential reads and parses `module.yaml` for opt-in module activation and routing |
| `jq` | Optional (python3 fallback exists) | Faster JSON payload extraction |
| `docker` | Optional | Used only by an explicitly registered consumer Docker workflow (see `docs/docker-setup.md`) |
| Codex CLI binary | Optional | Required only for CLI-backed roles/reviews, `codex exec` second opinions, or the native Codex plugin |
| `cx` CLI | Optional | Semantic code navigation. Primary tool in `rules/tool-routing.md` for `cx overview` / `cx definition` / `cx references`. Referenced by the reviewer agents and the `code-trace` family. Missing → falls back to `Grep` / `Read`. |
| `gitnexus` MCP server | Optional | Use MCP or `.gitnexus/run.cjs` directly for impact, query, context, and detect-changes. The six wrapper skills are retired. Missing or unresolved graph evidence stays unresolved and needs source confirmation under project rules. |
| `claude-mem` | Optional | Cross-session memory search (`mem-search`). Referenced by `rules/tool-routing.md` for past-decision lookups. Missing → skip. |

Missing optional tools degrade gracefully (the script no-ops or skips a feature). The Claude Bash gate blocks with exit 2 when `python3` is unavailable. See [credential read protection](./docs/hook-extension.md#credential-read-protection) for its scope and limits.

External code-navigation tools (`cx`, `gitnexus`, `claude-mem`) are **not bundled** by dhpk. Each consuming project decides whether to install them. The shipped rules and agents are written to degrade gracefully via [`rules/tool-routing.md`](./rules/tool-routing.md).

## Install

Choose the route by Host and installation state. New Claude users receive the
selected default collection; an existing installation should preview migration
before changing its receipt-owned files. The common collection is the sole main
install default in [`manifests/install-profiles.json`](./manifests/install-profiles.json).

| Host | Recommended route | First verification | Evidence boundary |
|---|---|---|---|
| Claude Code | `/plugin marketplace add hmj1026/dhpk`, then `/plugin install dhpk@dhpk`; add `/plugin install dhpk-stacks@dhpk` for stack modules | Start a new session and run `/dhpk:flow-guide help` | The selected default is maintained in the install-profile SSOT; detailed routes and receipt behavior are in the [platform installation guide](./docs/platform-installation.md) |
| Codex CLI | `codex plugin marketplace add hmj1026/dhpk`, `codex plugin add dhpk@dhpk`, then `$dhpk-setup` ([commands](#native-routes-for-codex-agy-and-grok-build)) | `$flow-guide help` | Supported native route for Codex; recorded in `manifests/native-route-evidence.json` |
| Cursor app | No route: its package is retired. Use Grok Build ([steps](./docs/platform-installation.md#grok-build)) | None | Retired ([ADR-0059](./docs/adr/0059-retire-the-cursor-app-form.md)) |
| AGY | `agy plugin install dist/plugin` ([commands](#native-routes-for-codex-agy-and-grok-build)) | Ask a new session for the dhpk agents | Supported native route for AGY; recorded in `manifests/native-route-evidence.json` |
| Grok Build | `grok plugin marketplace add hmj1026/dhpk`, then `grok plugin install dhpk --trust` ([commands](#native-routes-for-codex-agy-and-grok-build)) | `grok inspect` | Supported native route for Grok Build; recorded in `manifests/native-route-evidence.json` |

<a id="native-routes"></a>

### Native routes for Codex, AGY and Grok Build

Run the AGY commands from the root of a checkout (`git clone https://github.com/hmj1026/dhpk`).

```bash
# Codex: install, then run $dhpk-setup in a session
codex plugin marketplace add hmj1026/dhpk
codex plugin add dhpk@dhpk
# Codex: update, then run $dhpk-setup again
codex plugin marketplace upgrade dhpk && codex plugin remove dhpk@dhpk && codex plugin add dhpk@dhpk
# Codex: remove, after $dhpk-setup uninstall
codex plugin remove dhpk@dhpk && codex plugin marketplace remove dhpk

# AGY: install, update, remove
agy plugin install dist/plugin
git pull && agy plugin uninstall dhpk && agy plugin install dist/plugin
agy plugin uninstall dhpk

# Grok Build: install, update, remove
grok plugin marketplace add hmj1026/dhpk
grok plugin install dhpk --trust
grok plugin update dhpk
grok plugin uninstall dhpk
```

If Claude Code already has the `dhpk` marketplace, the first Grok Build command ends
with `Marketplace source already configured`; run the second one. Do not run
`grok plugin marketplace remove dhpk` then: it also breaks the dhpk plugin of
[Claude Code](./docs/platform-installation.md#grok-build).

The Grok Build subagents need a release after 0.107.0. For the stack modules,
`dhpk-stacks`, and the plugin of Claude Code that Grok Build also finds, see
[Grok Build](./docs/platform-installation.md#grok-build).

These are the only supported install routes for Codex, AGY and Grok Build; the Cursor app has none,
and Grok Build replaces it. The project sync and
the custom AGY installer are removed
([ADR-0045](./docs/adr/0045-one-portable-core-with-per-host-extensions.md)). If
you still have one of their installs, see
[the last release with the uninstall](./docs/platform-installation.md#last-release-with-uninstall).

From a checkout, add it once with `claude plugin marketplace add "$PWD"`. Then
`bash scripts/install.sh --dry-run` previews and `bash scripts/install.sh`
installs. For scripted or CI use, the installer also accepts non-interactive flags
(the `claude` CLI is required):

```bash
claude plugin marketplace add "$PWD"
bash scripts/install.sh --dry-run --non-interactive
bash scripts/install.sh --non-interactive --yes
```

`--non-interactive` skips every prompt (no preset, stack, docker, or review-agent
choice) and cannot install without `--yes`; `--hook-profile minimal|standard|strict`
selects the hook profile (default `standard`). Requires the `claude` CLI.

The generic `dhpk-install` lifecycle CLI is read-only for write actions in this
release. `install`, `update`, and `uninstall` return
`BLOCKED/NOT_IMPLEMENTED`; use the named route above. Full
commands, collision handling, optional capability selection, and rollback are
in the [platform installation SSOT](./docs/platform-installation.md). A marketplace-only
install does not put `dhpk-install` on `PATH`; see
[`dhpk-install` on `PATH` after a marketplace install](./docs/platform-installation.md#dhpk-install-on-path).

dhpk follows the standard [Claude Code plugin distribution model](https://docs.claude.com/en/docs/claude-code/plugins). Fastest path (no clone needed):

```bash
claude plugin marketplace add hmj1026/dhpk
claude plugin install dhpk@dhpk --config hook_profile=standard
claude plugin install dhpk-stacks@dhpk --config modules=php-8.x,laravel-11
```

The plugins ship skills and agents with no `commands/` directory; call a skill as
`/dhpk:<skill-name>`. The BREAKING changelog entries map each removed command to its
skill. Stack skills and modules live in `dhpk-stacks`.

**Migrating a marketplace that points at `generated/claude-marketplace/package`:** the
committed directory is now `dist/`. Run `/plugin marketplace update dhpk`, then
`/reload-plugins` or reinstall with `/plugin install dhpk@dhpk`.

The local installs of `dhpk-agent`, `dhpk-cursor`, and `dhpk-agy` are retired
(ADR-0045). Use the native route of [AGY](./docs/platform-installation.md#native-agy)
instead. The Cursor app has no route; use
[Grok Build](./docs/platform-installation.md#grok-build). No release after
0.105.0 attaches their archives. An installed copy keeps working at its version
and gets no update. See
[the last release with the archives](./docs/platform-installation.md#last-release-with-archives).

For detailed Claude installation routes, updates, migration, and receipt
handling, see the [platform installation guide](./docs/platform-installation.md).

**Requirements**: Claude Code 2.x. Current dhpk workflows are Codex-free by default. Optional Codex CLI and external app-server integrations are documented in the [Codex integration surfaces](#codex-integration-surfaces) section and [`docs/configuration.md`](./docs/configuration.md#codex-mcp-dependency-not-a-userconfig-knob).

Reconfigure any time with `/dhpk:harness-setup` (or `/dhpk:harness-setup --show` to print the current config). Full install paths (GitHub vs. local clone), update/uninstall, and troubleshooting live in **[`docs/basic-operations.md`](./docs/basic-operations.md)**. Full `--config` knob reference: **[`docs/configuration.md`](./docs/configuration.md)**.

## What you get

| Component | Count | Notes |
|-----------|------:|-------|
| Agents | Role-based agents | Trigger-table-driven reviewers plus situational architecture, testing, security, documentation, platform, and runtime roles. |
| Slash entries | Skills invoked as `/dhpk:<skill-name>`; no `commands/` directory. | `/dhpk:precommit`, `/dhpk:harness-setup`, `/dhpk:change-verdict pending`, `/dhpk:git-smart-commit`, `/dhpk:opsx-apply-resume`, `/dhpk:ui-ux-verify`, `/dhpk:diff-review` (Standards and Spec review of a commit range; `change-verdict --mode code` wraps it), `/dhpk:lesson-learn` (explicit-only retrospective over agent session logs), etc. |
| Canonical skills | Inventory-owned packages | One named package per capability, rooted at `skills/<public-name>/`; non-family packages retain the `skills/dhpk-*/` contract; portable families provide consolidated interfaces. |
| Stack modules | Opt-in stack modules | PHP, Yii, PHPUnit, Laravel, JavaScript, Vue, Laravel Mix, Next.js, React, Python, `library-author`, and iOS/Swift modules. |
| Hooks | Default lifecycle | PreToolUse (`pretool-agent-model-floor.sh` model floor; `pre-edit-guard.sh` and `validation-diagnostics.js` edit safety; `cli-receipt-gate.js` no direct file writes by the CLI roles; `pre-bash-dispatch.sh` shell and Git branch safety), PostToolUse (`context-reset-advisory.js` Context Reset advisory; `validation-diagnostics.js`), PostToolUseFailure (`validation-diagnostics.js`), SessionStart (`session-start.sh` dispatch guidance), SessionEnd (`context-reset-advisory.js` state cleanup), SubagentStart (`cli-receipt-gate.js` task id for the CLI roles), SubagentStop (`subagent-stop-verify.sh` dispatch record; `validation-diagnostics.js` state cleanup; `cli-receipt-gate.js` CLI receipt check) |
| Hook dispatchers | 1 | `pre-bash-dispatch.sh` combines deterministic shell and Git branch-safety gates |
| Harness scripts | Repository-owned scripts | precommit-runner, verify-runner, codemap generator, dep-audit |
| Codex distribution | Inventory-owned surfaces | The native plugin is the install route; the [distribution surfaces guide](./docs/distribution-surfaces.md) and [platform installation SSOT](./docs/platform-installation.md) document native packages and Host helpers. |

Invocation syntax is surface-specific:

| Surface | Syntax | Example |
|---|---|---|
| Claude plugin skill | `/dhpk:<public-skill-name>` | `/dhpk:flow-guide` |
| Codex skill | `$<public-skill-name>` after discovery | `$flow-guide help` |

Portable capability families use unprefixed public names; other first-party
skills retain the collision-safe `dhpk-` prefix. See the complete migration map in
[`docs/skill-platform-migration.md`](./docs/skill-platform-migration.md).
Lifecycle, public names, and publication surfaces are owned by
`manifests/distribution-inventory.json` rather than this prose.

Codex users do not need to guess parameters. Run `$flow-guide help` for the
available Codex names, or `$flow-guide help <skill>` for one metadata-only usage
card. The generated catalogue is
[`skills/flow-guide/references/codex-usage-catalog.json`](./skills/flow-guide/references/codex-usage-catalog.json);
the human-oriented explanation is [`docs/codex-skill-usage.md`](./docs/codex-skill-usage.md).

## Common workflows

After installation, daily development follows this 5-step standard workflow (using `/dhpk:<name>` in Claude Code, or `$<name>` in Codex):

1. **Inquire and Route**: When uncertain about commands or next steps, consult the guide directly:
   ```text
   /dhpk:flow-guide route how does the login flow work        # deterministic route to code-trace; advice only
   /dhpk:flow-guide route --go how does the login flow work  # one bounded handoff; code-trace is implicit-eligible
   /dhpk:failure-diagnose login redirect loop                        # root-cause failure evidence
   ```
2. **Implement Confirmed Work**: Once requirements and boundaries are settled, invoke implementation (lead test-first via `tdd-workflow`; dispatch `tdd-guide` when seam choice, live test setup, or separate RED ownership is needed, then `fast-worker` for production GREEN):
   ```text
   /dhpk:flow-drive "Fix the receipt total and verify it against the receipt lines."
   /dhpk:flow-drive --help
   ```
3. **Review Changes**: After editing code, dispatch specialized reviewers:
   ```text
   /dhpk:change-verdict pending                       # read-only review of pending changes by code-reviewer
   /dhpk:change-verdict --mode code                  # read-only code verdict (wraps diff-review: Standards and Spec axes)
   /dhpk:diff-review <fixed-point> [spec locator]    # independent Standards and Spec review of a commit range
   ```
4. **Pre-Commit Verification**: Run pre-commit quality gates (lint, typecheck, tests):
   ```text
   /dhpk:precommit                                   # run fast or full local verification pipeline
   /dhpk:repo-verify                                      # run cross-project verification
   ```
5. **Commit and PR**: Deliver safely once all gates pass green:
   ```text
   /dhpk:git-smart-commit                                # cleanly staged atomic commit
   /dhpk:create-pr                                   # create PR targeting develop branch
   ```

`flow-guide` is the read-only owner of help, route, rules, next, and close.
`route` without `--go` is advice; `route --go` can hand off one available
implicit-eligible target and never executes an explicit-only target.
`implement password reset notification email` is outside the high-precision
route table (`NO_MATCH`). A miss stays deliberate classification. `--go` does not hand off a miss.
`flow-drive` is an explicit native task/help entry. It accepts one bounded
task, task-file path, or confirmed specification/change ID and uses the current
Host and Model. A specification that is split into tickets is one outcome: its
tickets run in dependency order. Within the task it dispatches each kind of work (search,
root-cause reasoning, seam/RED test design, implementation, review, verification) to the matching
role when the Host provides one. It has no user-facing worker, reasoner,
provider, planner, or architecture selector. Proposal authoring belongs to the external
`$openspec-propose` skill. See the [OpenSpec authoring handoff](./docs/agent-guidance/openspec-authoring.md)
and [feasibility comparison guidance](./docs/agent-guidance/feasibility-comparison.md).
This 5-step list is the generic cadence, not a required pipeline. File count
does not start it. Skip a step when its evidence already exists and still
applies. Concrete shapes — bug, feature, legacy change, and PR prep — are in
[Task scenarios](./docs/basic-operations.md#task-scenarios)
([繁體中文](./docs/basic-operations.zh-TW.md#task-scenarios)).

Use the [basic operations guide](./docs/basic-operations.md)
for the full inspect → route → implement → review → verify → handoff flow.

---

## userConfig

21 knobs on `dhpk` and 22 on `dhpk-stacks`, all settable at install time with `--config <key>=<value>`, reconfigurable any time via `/dhpk:harness-setup`. Full reference (where to set each one, every option, project-level override syntax): **[`docs/configuration.md`](./docs/configuration.md)**.

```bash
claude plugin install dhpk-stacks@dhpk \
  --config modules=php-7.4,php-8.x,laravel-6,laravel-11,phpunit-9,library-author
claude plugin install dhpk@dhpk --config hook_profile=standard
```

See `manifests/install-profiles.json` for curated module bundles.

The common collection is the sole main installation default. The former
`minimal`, `full`, and `compat-v1` selections remain only as historical receipt
metadata, not publication choices. See the [platform installation guide](./docs/platform-installation.md)
for host-specific support and the [distribution surfaces guide](./docs/distribution-surfaces.md)
for publication ownership. The source tree remains the authoring tree.

## Codex integration surfaces

dhpk's core — hooks, advisory reviewers, the Smart Router, and the workflow
skills — runs without a Codex MCP server. Optional Codex integrations are
separate surfaces with explicit ownership:

| Surface | Names / entrypoint | Requirement | Failure or boundary |
|---------|--------------------|-------------|--------------------|
| CLI-only Codex path | `change-verdict --mode code --backend cli`; sibling roles `cli-worker`, `cli-reasoner`, `cli-reviewer` (with `codex`) | Codex CLI binary and Bash shell-out through the hardened wrapper; no MCP server | Missing `codex` is reported as an unavailable optional backend; the current-model path remains the default |
| Grok Build path | The same three roles with `grok` | Grok Build binary with its own sign-in, and Linux or macOS; no MCP server | Missing `grok` is reported as `BLOCKED`; Grok Build as the Host uses its native roles |
| External app-server plugin | `openai/codex-plugin-cc` and its `/codex:*` commands | Explicitly installed external plugin; it drives `codex app-server` | It is independent of dhpk skills, CLI review, and the retired MCP mechanism |
| Historical retired MCP | `mcp__codex__codex`, `mcp__codex__codex-reply`, and `codex mcp-server` | Retired in this migration; no current dhpk capability requires or recommends it | Historical context only. See the [retirement ledger](./docs/skill-platform-migration.md#alias-free-codex-mcp-retirement-ledger) and [capability-parity matrix](./docs/codex-mcp-capability-parity.md) for each capability's successor |

The historical MCP row is not a setup path. It records the transport that
previously powered the retired Codex-backed routes and why their capabilities
now live in backend-neutral owners. No active dhpk skill or command depends on
that server. The parity matrix records the retained CLI, current-model, or
isolated-review behavior for every migrated capability.

`CODEX=on` and `/dhpk:do --codex` are removed legacy MCP-peer interfaces. They
are not aliases for `codex exec`, a Flow Drive option, or the external
app-server plugin. Use the explicit `/dhpk:flow-drive` path for native
current-Host task execution. Shared Codex CLI roles remain available only
through their supported delegated-dispatch callers; see the
[dispatch guide](./docs/dispatch-guide.md). Use an explicitly named
`codex exec` second opinion where a migrated skill supports it. A deprecated
legacy flag produces a deprecation diagnostic rather than selecting a hidden
backend.

The former `/dhpk:codex-security` command semantics are now covered by the
backend-neutral `change-verdict` security mode; the former review family uses
`change-verdict --mode code --backend cli` where a CLI review is requested.
Neither path reaches the retired MCP server. The migration guide records the
historical nine-identity MCP ledger and the current 21-row 0.54 retirement
wave.

OnePassword authentication is an operator action, not a discoverable skill:
run `op signin` in the operator's terminal when credentials are required, and
keep interactive auth, session tokens, and vault data out of prompts, receipts,
and generated projections.

## External code-navigation tools

`cx`, `gitnexus`, and `claude-mem` are **optional** dependencies — not bundled, not auto-installed. The shipped agents / skills / rules assume they may be missing and provide deterministic fallbacks via [`rules/tool-routing.md`](./rules/tool-routing.md).

| Tool | Used by (selected) | What you lose if missing |
|------|-------------------|--------------------------|
| `cx` CLI | Agents: `code-reviewer`, `doc-reviewer`, `doc-updater`, `frontend-reviewer`, `migration-reviewer`, `refactor-cleaner`. Skills: `code-trace`, `library-author` (`polyfill-audit` mode). Rule: `tool-routing.md` (primary for `cx overview` / `cx definition` / `cx references`). | Sub-200-token file overviews and AST-precise symbol reads — falls back to `Grep` + `Read` (more tokens, less precision). |
| `gitnexus` MCP | Agents and execution/tool-routing rules use external graph tools directly; no bundled wrapper skill. | Cross-file impact, safe rename, and graph change evidence are unavailable. Confirm source under applicable project rules; UNKNOWN is unresolved and find-and-replace rename is forbidden. |
| `claude-mem` | Rule: `tool-routing.md` entry "Past decisions (cross-session)". | Cross-session memory recall — current-session context still works via scrollback. |

Detailed routing tie-breakers live in [`rules/tool-routing.md`](./rules/tool-routing.md); the prose / sub-agent boilerplate version lives in the `code-trace` family (`select-tool` mode).

## Rules (resource layer)

`rules/` ships six plain-markdown files that are **not** registered in `plugin.json` and are opt-in per consuming project. Load them from your project's `CLAUDE.md` with `@${CLAUDE_PLUGIN_ROOT}/rules/<file>.md`. Currently shipped:

- `execution-policy.md` — pre-plan checklist, anti-loop, self-check gates.
- `tool-routing.md` — the `cx` / `gitnexus` / `claude-mem` decision tree referenced above.
- `anti-rationalization.md` — guard against post-hoc justification when checks fail.
- `model-economics.md` — cost/tier SSOT: role→model-tier map, reviewer-escalation rules, and the deep-reasoner/fast-worker effort dials.
- `execution-policy-kernel.md` — the compact kernel of the execution policy.
- `dhpk-project-conventions.md` — conventions for developing dhpk itself; consumer projects supply their own.

## Modules

A **module** is a labeled, version-tagged bundle of skills + references + hooks + trigger contributions, gated by `userConfig.modules`. Modules across the same axis (PHP / Laravel / PHPUnit) are **additive** — a library spanning Laravel 6–11 should enable each version to get cumulative guidance. Currently shipped:

**PHP language baselines** — pick the version(s) your composer `require.php` constraint spans:
- **`php-5.6`** — forbids 7.0+ syntax; polyfill guidance.
- **`php-7.4`** — typed properties, arrow functions, null coalescing assignment, plus php-cs-fixer, pre-commit lint, phpstan, and psalm guidance. Consumers explicitly register any formatter hook.
- **`php-8.x`** — readonly, enums, match, named args, attributes, first-class callable syntax.

**Frameworks**:
- **`yii-1.1`** — Yii 1.1: alias autoload, `CActiveRecord` / `CDbCriteria`, `accessRules`, XSS / CSRF defaults. Requires `php-5.6`.
- **`laravel-5.4`** — Laravel 5.4 (LTS, Feb 2017): Blade components & slots, route model binding, middleware groups, realtime facades, markdown mailables, the Elixir → Mix transition; 5.3 → 5.4 traps. Requires `php-5.6`.
- **`laravel-6`** … **`laravel-11`** — one module per major. Per-version: Eloquent / collection / cast / migration / queue / event / mail / notification / package-discovery deltas; Testbench mapping; deprecation walls.

**Testing**:
- **`phpunit-5.7`** — PHPUnit 5.7 assertion API and patterns. Requires `php-5.6`.
- **`phpunit-9`** / **`phpunit-10`** / **`phpunit-11`** — per-major API deltas (`createMock` vs `createPartialMock`, attribute-based metadata, deprecation surface).

**Frontend**:
- **`js`** — JS / TS tooling. ESLint flat-config tier strategy (Tier 1 strict / 1.5 core-exempt / 1.7 deferred-migration / globals), per-leaf `// @ts-check` rollout, on-demand ESLint feedback, and a pre-commit `npm run <lint> + <typecheck>` gate. Framework-agnostic.
- **`vue-2`** — Vue 2 (Options API era, `^2.5`): `data()` / `computed` / `methods` / `watch` + lifecycle shape, props-down + `$emit` events-up, the Vue 2 reactivity traps (`Vue.set` / array index & length), `@vue/test-utils` 1.x + `vue-jest` 3 SFC testing. Predates the Composition API.
- **`laravel-mix`** — Laravel Mix 5 (`^5.0.9`, webpack 4): `webpack.mix.js` entry/output mapping, `mix()` versioning + manifest, the `dev` / `watch` / `hot` / `prod` script ladder, and the legacy-OpenSSL prod-build flag on newer Node.
- **`nextjs-15.5`** — Next.js 15.5 (stable 15.x line; 15.6 never shipped stable, and patch releases continue after v15.5.19). App Router, `next typegen`, stable typed routes (`typedRoutes`), beta Turbopack production builds (`next build --turbopack`), React 18/19 dual support, and the `next lint` deprecation (removed in 16).
- **`nextjs-16`** — Next.js 16 (current stable major, 16.2.x). Turbopack default for dev + build, async-only Request APIs (`params`/`searchParams`/`cookies`/`headers`), Node.js 20.9+ / TypeScript 5.1+ floors, `next lint` + AMP removed, `next/image` `priority`→`preload`, `next upgrade` CLI (16.1). Supports React 18.2+/19 (React 19 recommended, not required).
- **`react-18`** — React 18 (March 2022). `createRoot`/`hydrateRoot` (`react-dom/client`), automatic batching, opt-in concurrent features (`startTransition`/`useTransition`/`useDeferredValue`), streaming SSR (`renderToPipeableStream`), new hooks (`useId`/`useSyncExternalStore`/`useInsertionEffect`), and StrictMode dev-only effect double-invocation. React 18.2+ is the floor Next.js 16 supports.
- **`react-19`** — React 19 (December 2024). Actions + async transitions, new hooks (`useActionState`/`useOptimistic`/`useFormStatus`, `use()`), `ref` as a prop (no `forwardRef`), `<Context>` as provider, document metadata hoisting, resource preloading (`preload`/`preinit`), stable Server Components. Removes `ReactDOM.render`/`hydrate`, `propTypes`/`defaultProps` on function components, legacy Context, and string refs. Recommended (not required) for Next.js 16.

**Python**:
- **`python`** — Python 3.10+ baseline: type hints, dataclasses / pydantic, async-await discipline, logging, plus a post-edit ruff feedback hook and a pre-commit ruff + type-check (pyright or mypy) gate. Project root is auto-detected from the nearest `pyproject.toml`.
- **`fastapi`** — async web-API guidance: routers and dependency injection, Pydantic schemas, SQLAlchemy 2.0 async sessions, Alembic migration safety. Adds db / sec path triggers. Requires `python`.
- **`pytest`** — pytest + pytest-asyncio strategy, in-memory fixtures, `httpx.AsyncClient` API tests, coverage floors. Requires `python`.

**Cross-cutting**:
- **`library-author`** — Cross-cutting glue for multi-major-version PHP libraries (Laravel 6–11, Monolog 2/3, PHPUnit 8–11, Flysystem 1/3 etc.). Ships the **sixth-color** `polyfill-reviewer` agent (recommended by the reviewer trigger table), the `library-author` skill (`polyfill-audit` and `cell-onboard` modes; `/dhpk:library-author cell-onboard`), an OpenSpec artifact guard, and a dual-testsuite mapping helper. Auto-selects the reviewer on `.php` edits containing runtime version guards (`version_compare`, `class_exists`, `method_exists`, `Composer\InstalledVersions::*`).

**iOS / Swift** (dependency-chained — each `requires: swift`; enable the whole set via the `ios-app` install profile):
- **`swift`** — Swift 6 strict-concurrency baseline + Swift 5.10 / iOS 17 compatibility + Swift 6.2 approachable-concurrency. The foundation the rest of the suite requires.
- **`swiftui`** — MVVM + Coordinator, Observation (`@Observable` / `@Bindable`), `NavigationStack` routing, Combine / UIKit interop. Requires `swift`.
- **`ios-platform`** — health/PHI iOS SDK: Core Data encryption, CryptoKit + Keychain, actor offline store, Vision OCR, LocalAuthentication, UserNotifications, HealthKit, privacy compliance. Requires `swift`.
- **`swift-testing`** — XCTest + Swift Testing, XCUITest, snapshot testing, a 3-layer test taxonomy, protocol-DI host testing. Requires `swift`.
- **`xcode-tooling`** — SwiftLint guidance, xcodebuild/SPM pre-commit build+test gate (generic build destination, simulator auto-fallback, toolchain self-skip), and `ios-icon-gen` skill. Requires `swift`; consumers explicitly register any SwiftLint hook.

When enabled, a module:
- Makes its skills invocable as `dhpk:<skill-name>` (e.g. `dhpk:laravel`, `dhpk:phpunit`, `dhpk:vue-2-notes`). *(Skill **descriptions** are listed for every shipped module regardless of `modules` — see the budget note below.)*
- Contributes path triggers to reviewer dispatch for framework-specific paths.
- May ship optional hook scripts under `modules/<m>/hooks/`; a consumer registers them explicitly. See [`docs/hook-extension.md`](./docs/hook-extension.md).
- Appears in the `dhpk-stacks` SessionStart output as an enabled module.

> **Skill listing is always-on, not module-gated.** Claude Code registers every shipped module's skill *descriptions* from the plugin manifest at load time, so `modules` gates **hooks, path triggers, and the SessionStart activation line — not** the skill listing ([#12](https://github.com/hmj1026/dhpk/issues/12); a plugin-manifest limitation — `skillOverrides` can't hide plugin skills either). On a machine running many stacks this can overflow Claude Code's skill-listing budget and truncate/drop descriptions (visible via `/doctor`). Raise `skillListingBudgetFraction` in `settings.json` (default ~1% of the context window — try `0.02`–`0.03`) to keep all descriptions intact; or install fewer modules / disable the whole plugin with `/plugin` on projects that don't need it.

### Adding a new module

```bash
mkdir -p modules/<stack>-<version>/{skills,references}
cat > modules/<stack>-<version>/module.yaml <<'EOF'
name: <stack>-<version>
display_name: "..."
version: 0.1.0
description: "..."
requires: []
triggers:
  code: { extensions: [], paths: [] }
  db:   { extensions: [], paths: [] }
  sec:  { extensions: [], paths: [] }
provides:
  skills: []
EOF
```

Add at least one `modules/<stack>-<version>/skills/<name>/SKILL.md`. Then register the path in `.claude-plugin/plugin.json`:

```json
"skills": [..., "./modules/<stack>-<version>/skills/"]
```

Bump plugin `version` in the manifest. Run the source checks:

```bash
node scripts/ci/validate-plugin.js
node scripts/ci/validate-skills.js --strict
```

These checks cover repository source. The marketplace uses the generated
physical package at `dist/claude-marketplace/package`, which excludes the
development-only root `CLAUDE.md`. For official Claude CLI evidence, validate
the installed cache directly with:

```bash
claude plugin validate <installed>/.claude-plugin/plugin.json --strict
```

The release consumer gate records the staged check and, when `claude plugin
list --json` reports an `installPath`, also validates that installed cache. A
non-zero result blocks completion. If the CLI omits `installPath`, the gate
records that installed-cache proof was `NOT RUN`, returns `FAIL`, and blocks
completion; no official PASS may be claimed. Document the module in this
README.

Modules may ship hook scripts under `modules/<stack>-<version>/hooks/`. Their activation depends on the hook class:

- `post-edit-*.sh` — register explicitly for advisory post-edit work.
- `pre-bash-*.sh` / `pre-commit-*.sh` — run automatically through the combined
  `PreToolUse(Bash)` dispatcher when that module is active; non-zero status may
  block the Bash call.

See [`docs/hook-extension.md`](./docs/hook-extension.md) for the dispatcher contract and the worked `js` module example.

### External-path placeholders in module references

Module `references/*.md` may contain placeholders for project-specific paths:

- `<framework-source>` — local checkout of the framework source (e.g. Yii framework).
- `<project-root>` — your project root.
- `<container-workdir>` — the `-w` working dir inside the docker container.
- `<docker-bind-mount>` — host path bind-mounted into the container.

Replace these in your project's notes when you reference module content.

## Wire the statusline

The plugin spec has no statusline component; opt in manually by adding to your project's `.claude/settings.json`:

```json
{
  "statusLine": {
    "type": "command",
    "command": "bash ${CLAUDE_PLUGIN_ROOT}/scripts/statusline/statusline.sh"
  }
}
```

The statusline renders `[branch] +staged ~modified | docker:status | profile=<p> | mod=<active>` and falls back to the global `~/.claude/statusline.sh` for tokens/model/rate-limit lines.

## Migrating an existing project

If the project already has its own `.claude/` harness, dhpk supports a phased parallel-install → hook-parity → cutover plan with a rollback gate at each phase. Full 6-phase walkthrough: **[`docs/basic-operations.md`](./docs/basic-operations.md#migrating-an-existing-project)**.

## Repository layout

```
dhpk/
├── .claude-plugin/
│   ├── marketplace.json          # dhpk and dhpk-stacks entries (sources under dist/claude-marketplace/)
│   └── plugin.json               # authoring-tree manifest with userConfig
├── agents/                       # role-based agents (root-level, plus one module-scoped reviewer; INDEX.md is navigation)
├── skills/                       # SSOT: flat canonical packages rooted at skills/<public-name>/ (portable family names are unprefixed; inventory-owned)
├── templates/                    # hook-bootstrap templates (graduation-candidates.md — copied to .claude/artifacts/ on first graduation run)
├── rules/                        # plain-markdown governance rules (execution-policy, tool-routing, anti-rationalization, model-economics, and others) — not in plugin.json; opt-in via ${CLAUDE_PLUGIN_ROOT}/rules/*.md from a consuming project's CLAUDE.md
├── modules/                      # 31 opt-in modules; skills/ entries are relative symlink projections
│   ├── php-5.6/, php-7.4/, php-8.x/        # {module.yaml, references/, hooks/ (php-5.6 and php-7.4 only)}
│   ├── yii-1.1/                            # Yii 1.1 framework
│   ├── phpunit-5.7/, phpunit-9/, phpunit-10/, phpunit-11/
│   ├── laravel-5.4/, laravel-6/ … laravel-11/  # one per major (5.4 requires php-5.6)
│   ├── js/{module.yaml, hooks/, references/}
│   ├── python/{module.yaml, hooks/}, fastapi/, pytest/   # Python baseline + web-API + test strategy
│   ├── vue-2/, laravel-mix/                # frontend: Vue 2 SFC + Laravel Mix 5 asset pipeline
│   ├── nextjs-15.5/, nextjs-16/         # Next.js React framework
│   ├── react-18/, react-19/             # React library (per-major)
│   ├── library-author/{module.yaml, agents/, skills/, references/}
│   └── swift/, swiftui/, ios-platform/, swift-testing/, xcode-tooling/  # iOS/Swift suite (xcode-tooling adds hooks/ + skill scripts)
├── hooks/hooks.json              # PreToolUse / PostToolUse / PostToolUseFailure / SessionStart / SessionEnd / SubagentStop wiring
├── scripts/
│   ├── hooks/                    # core hooks incl. pre-edit-guard.sh, pre-bash-dispatch.sh, session-start.sh, subagent-stop-verify.sh, _lib/{payload,portable-sed,portable-timeout}.sh
│   ├── statusline/statusline.sh
│   ├── codemaps/, lib/, release/, setup/, validate/
│   └── (agy-adapt-agents, dep-audit, install, …)
├── docs/
│   ├── configuration.md, configuration.zh-TW.md      # full userConfig reference
│   ├── basic-operations.md, basic-operations.zh-TW.md # install + workflow lifecycle
│   ├── distribution-surfaces.md, distribution-surfaces.zh-TW.md
│   ├── skill-platform-migration.md, skill-platform-migration.zh-TW.md
│   ├── dispatch-guide.md, dispatch-guide.zh-TW.md    # how to dispatch work to agents and other CLIs, and why
│   ├── hook-extension.md, hook-extension.zh-TW.md
│   ├── recommended-permissions.md
│   ├── docker-setup.md, docker-setup.zh-TW.md, subagent-prompt-template.md
├── codex/                        # Codex CLI projection (Claude Code does NOT auto-load)
│   ├── AGENTS.md                 # Codex-specific guidance
│   ├── README.md, README.zh-TW.md # how to install the Codex plugin
│   ├── skills/                   # relative symlinks to canonical skills
│   ├── agents/, config.toml.example
├── dist/claude-marketplace/      # committed Directory Plugin (package/) and dhpk-stacks (stacks-package/)
├── distribution/                 # hand-authored sources for those two packages
├── .agents/plugins/marketplace.json  # repo-scoped Codex marketplace descriptor
├── manifests/
│   ├── distribution-inventory.json  # lifecycle/name/surface SSOT (schema v2)
│   ├── install-profiles.json         # curated module bundles
│   └── module-catalog.json           # module configuration SSOT
├── docs/                        # versioned guides, ADRs, and contracts (see docs/README.md)
│   ├── design/, evidence/       # ignored local development records
├── openspec/specs/              # versioned accepted behavior specifications
├── README.md, README.zh-TW.md, SECURITY.md, CHANGELOG.md, LICENSE, .gitignore
```

## Development

For iterating on the plugin source itself (no install/reinstall loop), launch Claude Code against the working tree directly:

```bash
git clone https://github.com/hmj1026/dhpk ~/projects/dhpk
claude --plugin-dir ~/projects/dhpk
```

Edits to plugin files take effect after `/reload-plugins` (hooks, MCP, LSP) or session restart (monitors, skill listings).

The marketplace install path (`claude plugin install`) copies the plugin into `~/.claude/plugins/cache/`, so edits to the source repo do NOT take effect there until `claude plugin update dhpk@dhpk`.

### Testing and validation

In a fresh checkout or worktree, install the markdown linter workspace once:

```bash
npm ci --workspace=tools/markdown-lint --ignore-scripts
```

Common local checks (see [AGENTS.md](./AGENTS.md) and [CI test selection](./docs/maintainer/ci-test-selection.md) for the full contract):

```bash
node tests/<name>.test.js                                                                # single test while editing
node tests/run-all.js $(node scripts/maintainer/related-tests.js --base origin/develop)  # heuristic related tests
npm run validate                                                                         # policy, schema, markdown, and link checks
DHPK_TEST_JOBS=2 npm test                                                                # full local suite
npm run gen:fixpoint && npm run check:generated                                          # after editing canonical sources (skills, agents, rules, modules, manifests)
node scripts/ci/validate-changelog-fragments.js                                          # require changelog.d/ fragment or .none marker
```

### Benchmarks

- [Reachability benchmark](./benchmarks/reachability/README.md) — cross-host reachability suite and section coverage anchors (`section-coverage.json`, checked by `tests/reachability-arms.test.js`).
- [Worker context benchmark](./docs/worker-context-benchmark.md) — budget and context-efficiency measurements (`npm run test:research-budgets`).

## Security

Report vulnerabilities privately; do not open a public issue. See the [security policy](./SECURITY.md) for supported versions, the reporting channel, and response targets.

## License

Released under the [MIT License](./LICENSE). Copyright (c) 2026 Paul.

See [CHANGELOG.md](./CHANGELOG.md) for release history.
