# Configuration Reference

> **Languages**: **English** · [繁體中文](./configuration.zh-TW.md)

dhpk exposes **21 `userConfig` knobs** on the `dhpk` plugin and **22** on `dhpk-stacks`. This page documents every knob: where you set it, what values it accepts, and what it actually changes. For platform installation routes and support status, see the [platform installation SSOT](./platform-installation.md). For the day-to-day command flow (install, common workflows, review cycle), see [`docs/basic-operations.md`](./basic-operations.md) and the [Skill & Slash Command quick reference](./skill-command-cheat-sheet.md).

The `common` collection in `manifests/install-profiles.json` is the sole main
installation default. Former `minimal`, `full`, and `compat-v1` selections are
historical receipt metadata, not publication choices. Module presets remain
separate. See [`docs/platform-installation.md`](./platform-installation.md) for
host-specific selection and receipt rules.

The Codex Public Plugin is built from the Portable Core under `dist/plugin/`.
This publication identity does not add a user-selectable installation profile
or change the `common` default.

## Where to set a value

There are three places a knob's value can come from, in increasing precedence:

1. **Plugin default** — baked into `.claude-plugin/plugin.json`, applies if you never touch the knob.
2. **Install-time `--config`** — set once at install, stored as the plugin's global config:
   ```bash
   claude plugin install dhpk@dhpk --config hook_profile=standard
   claude plugin install dhpk-stacks@dhpk \
     --config modules=php-8.x,laravel-11,phpunit-11,library-author
   ```
   `modules` and the module tool settings belong to the separate `dhpk-stacks` plugin (see [Stack modules](#stack-modules)); every other knob stays on `dhpk`.
   Multi-value knobs (`multiple: true` below) take a comma-separated list.
3. **Project-level override** — a consuming project's `.claude/settings.local.json` (or `settings.json`) can override specific knobs per-project via:
   ```json
   {
     "pluginConfigs": {
       "dhpk-stacks@dhpk": {
         "options": {
           "modules": ["php-7.4", "laravel-10"]
         }
       }
     }
   }
   ```
   This is documented and confirmed for `modules` (lets one dev machine run different stacks per project) — the same `pluginConfigs.<plugin>@dhpk.options.<key>` path applies to any knob since it's a general plugin-config override mechanism, not a `modules`-specific special case.

Reconfigure or inspect the effective config at any time from inside Claude Code:

```text
/dhpk:harness-setup           # rerun the same install questions
/dhpk:harness-setup --show    # print current effective config
```

A handful of boolean/mode knobs additionally support a **one-shot environment-variable override** for a single session — see the "Env override" column below.

Persistent dispatch-config resolution uses project > global > environment.
Within the same layer, `auto`
takes its effective target from the known Host Profile `role_defaults` for
that Role. Shared delegated-dispatch settings govern only entrypoints that
support those dispatch roles; Flow Drive itself accepts task input and
read-only `--help`, with no worker, reasoner, planner, or provider selectors.

### Provider-neutral dispatch settings

For how to use dispatch and why it works as it does, see the [dispatch guide](./dispatch-guide.md). This section is the reference of the settings.

The canonical dispatch settings use separate Current Host, Target Agent,
Provider, Model, Role, Effort, logical Route, and physical Transport concepts.
The public target format is `agent/model[:effort]`; a bare model name is not
sufficient. During migration, the older `provider/model[:effort]` spelling may
be accepted only at the input compatibility boundary and is translated before
capability lookup.

`auto` uses the current Host/Role default `(target, effort)` pair, followed by
the explicitly ordered fallback pairs after a confirmed availability failure
before side effects. A different-vendor Model may still use the current Host's
`native` route. `headless-cli` is reserved for a cross-Agent call. The
`claude-code` and `codex-cli` names may be written as `claude` and `codex` in
the public target; these are target-Agent aliases, not Model or Provider names.

| Key | Type | Default | Purpose |
|-----|------|---------|---------|
| `worker_target` | string | `auto` | Target-Agent/model for the canonical `worker` Role. |
| `reasoner_target` | string | `auto` | Target-Agent/model for the canonical `reasoner` Role. |
| `planner_target` | string | `auto` | Target-Agent/model for the canonical `planner` Role. |
| `reviewer_target` | string | `auto` | Target-Agent/model for the canonical `reviewer` Role. |
| `preference_order` | string[] | `[]` | Legacy compatibility order only; it does not replace the Host Profile's declared fallback pairs. |
| `fallback_allow` | boolean | `true` | Permit only the Host Profile's declared fallback pairs after confirmed pre-side-effect availability failure. |

For a native Claude Code `Agent` dispatch, `worker_target` is a Role setting
shown in the SessionStart summary. The Host decides the effective effort: an
explicit `effort` on the Agent call, otherwise the agent's frontmatter. Example:
the summary shows `sonnet:high`, the call omits `effort`, and the Host records
`medium` from the `fast-worker` frontmatter. To check one dispatch, run
`node ${CLAUDE_PLUGIN_ROOT}/scripts/dispatch-telemetry-report.js --dispatch <toolUseId>`.
Automatic effort fill-in is tracked separately.

The dispatch resolver layers are project > global > environment. `auto` uses the known Host/Role profile defaults. Invalid fields are
reported as `BLOCKED` without invalidating unrelated settings. Diagnostics keep
catalog support, Host access, runtime availability, and fallback permission
separate; static catalog membership or package discovery is never runtime proof.
The dispatch Roles are `planner`, `reasoner`, `worker`, and `reviewer`.
`orchestrator` maps to `planner`, `architect`/`deep-reasoner` to
`reasoner`, `cli-worker` and its deprecated aliases to `worker`, and
`doc-reviewer`/`code-reviewer`/`security-reviewer` to `reviewer`. These policy
aliases/subroles do not create additional default sets. Static
catalog capability uses `SUPPORTED`/`UNSUPPORTED`; current access/runtime
evidence uses `AVAILABLE`/`UNAVAILABLE`/`BLOCKED`/`NOT_RUN`.
The public `:effort` suffix uses canonical `low`, `medium`, `high`, or `max`;
values such as `xhigh` remain Provider-specific compatibility values and are
translated inside the Adapter.
The legacy `fast_worker_*`, `*_model`, `*_effort`, and provider-specific model
keys are removed (see [Removed in 0.69.0](#removed-in-0690)); the `<role>_target`
keys are the only public Role authority.
`scripts/hooks/session-start.sh` emits a conditional config report only when
an explicit non-default canonical target is set, or when
`DHPK_DISPATCH_CONFIG_REPORT=1`. It does not apply a native Agent model
override. Without diagnostics the report is a one-line summary of at most 300
characters, and the full JSON is written to
`.claude/artifacts/sessions/dispatch-config.json`; with diagnostics the full
JSON is printed.

Former skill-bundle selections, including `compat-v1`, remain only as historical
receipt metadata. The current main installation default is the `common`
collection in `manifests/install-profiles.json`. These skill-installation
selections are independent from Model default/fallback pairs.

## Core dispatch & review

Planner consult scope belongs to a requested planner handoff. The orchestrator
uses the named evidence in its brief to choose `auto`, `bounded`, or
`discovery`; Flow Drive has no planner option. Scope selection does not change
the configured planner model, effort, or work mode. See [Basic Operations](./basic-operations.md)
for the scope budgets and [execution policy](../rules/execution-policy.md#planner-consult-scope)
for the selection rule.

| Key | Type | Default | Options | Purpose |
|-----|------|---------|---------|---------|
| `credential_read_paths` | string | `[]` | JSON array of path-pattern strings | Adds paths to the default Claude Bash credential-read policy. Project settings also accept a native array; invalid values block the gate. See [matching and extraction](./hook-extension.md#credential-read-protection). |
| `hook_profile` | string | `standard` | `minimal` \| `standard` \| `strict` | Verbosity of active deterministic hook output. Retired Stop reminders are not default-wired. |
| `context_reset_advisory_tokens` | integer | `400000` | integer `>= 0`; `0` disables | Main-session prompt proxy threshold for the Context Reset advisory. Invalid values fall back to `400000`; the advisory runs under `standard` and `strict` profiles. |
| `validation_failure_mode` | string | `advisory` | `advisory` \| `block` | After repeated failures, `block` denies Edit/Write/MultiEdit while retaining reads until correlated targeted read-only recovery records premise, observation, proposed change, and the original target rerun plan. A pass of the same target also resumes editing; failing retries, unrelated reads, and other targets do not clear the latch. Bash is not gated, so a shell write is neither blocked nor a way to clear the latch. |
| `review_agents` | string[] | `["code-reviewer","database-reviewer","security-reviewer","frontend-reviewer","doc-reviewer","polyfill-reviewer","migration-reviewer"]` | any 7 agent names | Reviewer names used by advisory reviewer dispatch, in role order. Override to point at project-specific agents; shorter overrides are padded with defaults. |
| `codex_worker_timeout_secs` | string | none | integer seconds `>= 0`; `0` disables | Role-specific dispatcher deadline for `cli-worker` with the CLI `codex`, also under its deprecated alias `codex-worker`. It wins over the shared value in the same scope; project values win over global values. 360 seconds apply when no time-out key is set. |
| `codex_reasoner_timeout_secs` | string | none | integer seconds `>= 0`; `0` disables | Role-specific dispatcher deadline for `cli-reasoner` with the CLI `codex`, also under its deprecated alias `codex-reasoner`. It wins over the shared value in the same scope; project values win over global values. Invalid values fail closed at dispatch time. 360 seconds apply when no time-out key is set. |
| `codex_reviewer_timeout_secs` | string | none | integer seconds `>= 0`; `0` disables | Role-specific dispatcher deadline for `cli-reviewer` with the CLI `codex`, also under its deprecated alias `codex-reviewer`. It wins over the shared value in the same scope; project values win over global values. 360 seconds apply when no time-out key is set. |
| `codex_timeout_secs` | string | none | integer seconds `>= 0`; `0` disables | Shared dispatcher deadline for all Codex CLI roles. Precedence is project role-specific > project shared > global role-specific > global shared > built-in default; 360 seconds apply when no time-out key is set; malformed values fail closed before dispatch. The resolved value is copied into the immutable transport context, never read by a wrapper from its environment. |
| `grok_worker_timeout_secs` | string | none | integer seconds `>= 0`; `0` disables | Role-specific dispatcher deadline for `cli-worker` with the CLI `grok`. It wins over the shared value in the same scope; project values win over global values. 360 seconds apply when no time-out key is set. |
| `grok_reasoner_timeout_secs` | string | none | integer seconds `>= 0`; `0` disables | Role-specific dispatcher deadline for `cli-reasoner` with the CLI `grok`. It wins over the shared value in the same scope; project values win over global values. 360 seconds apply when no time-out key is set. |
| `grok_reviewer_timeout_secs` | string | none | integer seconds `>= 0`; `0` disables | Role-specific dispatcher deadline for `cli-reviewer` with the CLI `grok`. It wins over the shared value in the same scope; project values win over global values. 360 seconds apply when no time-out key is set. |
| `grok_timeout_secs` | string | none | integer seconds `>= 0`; `0` disables | Shared dispatcher deadline for all roles with the CLI `grok`. Its precedence and checks are those of `codex_timeout_secs`. |
| `orchestration_dispatch` | string | `on` | `on` \| `off` | Kill switch for delegated implementation routing in the Implementation dispatch table. `on` routes applicable implement-phase delegation through the decision table and prohibits `general-purpose` for implementation. `off` restores inline implementation and removes the dispatch directive; applicable verification gates remain active, and planner applicability follows missing outcomes or an explicit consult request rather than task count. Flow Drive's native task entry does not expose a dispatch mode. |
| `cross_provider` | boolean | `false` | `true` \| `false` | Opt-in for cross-Agent candidates during automatic worker selection. `false` keeps `auto` on the current Host's native/default path; `true` allows declared cross-Agent fallback candidates to be checked. An explicit `--target <agent>/<model>` remains directional and does not open other target Agents. |

### Cross-provider opt-in

To opt in for a project, add the setting under
`pluginConfigs.dhpk@dhpk.options` in `.claude/settings.local.json` (or the
project `settings.json`). The shared automatic selection policy applies only
to supported delegated-dispatch callers. It does not change Flow Drive's
task-only native entry or replace the persistent project > global >
environment resolver for other dispatch settings. Setting the project value to `false` rolls
back to native-only automatic selection; removing the project override instead
re-exposes the installed-user value, so verify that value is also unset or
`false` before treating removal as a rollback. The retired `CODEX=on` and
`--codex` flags are not migration aliases.

The shared CLI dispatcher validates the resolved deadline as unsigned decimal
seconds before it creates the `0600` immutable transport context. Empty,
fractional, negative, or otherwise malformed values block the dispatch
instead of silently falling back to `360`; set `0` deliberately only when no
CLI transport deadline is required. Its Python transport enforces the
attested deadline and writes a contained terminal receipt. The separate agy
setting is likewise an attested dispatch input.

The dispatch launcher reads the targets (`worker_target`, `reasoner_target`,
`planner_target`, `reviewer_target`) and the Codex and Grok time-out keys that you set in
`pluginConfigs["dhpk@dhpk"].options`: first `settings.json` in `CLAUDE_CONFIG_DIR` (when it is set and not empty, else `~/.claude`), then the
project's `.claude/settings.local.json`, or `.claude/settings.json` when there
is no local file. `--config-layer` files come after them, in the order given.
The project is `CLAUDE_PROJECT_DIR`; without it, the main checkout of the work
directory's repository, or the work directory itself outside a repository. A
`CLAUDE_PROJECT_DIR` that is set and not empty must be the absolute path of a
directory that can be inspected, else the dispatch is blocked. Only
values written in these files count: a `userConfig` default or a
`CLAUDE_PLUGIN_OPTION_*` variable is not read. A settings file that exists and
cannot be read or parsed blocks the dispatch, and so does a removed key.

A later layer wins over an earlier one, and within a layer the role-specific key
wins over the shared key of the CLI, `codex_timeout_secs` or `grok_timeout_secs`. With neither key
in any layer, a Codex or Grok role gets `360`. The context records the timeout source as `global:<key>` or
`project:<key>` for a settings file, the key name for a `--config-layer` file, or
`default`. A shared key applies to its own CLI only, and never to an agy dispatch.

## Removed in 0.69.0

The keys below no longer configure dispatch. A removed key found in project,
global, or environment config is reported as `BLOCKED` in the SessionStart
`[session-start] dispatch config:` summary (layer, key, replacement), and its
value is not applied. A canonical key in the same config still resolves
normally. Source of truth: `REMOVED_KEYS` in `scripts/lib/dispatch-config.js`.

| Removed key | Use instead |
|---|---|
| `fast_worker_backend` | `worker_target` |
| `fast_worker_backend_order` | `preference_order` |
| `fast_worker_fallback` | `fallback_allow` |
| `fast_worker_model` | `worker_target` |
| `fast_worker_effort` | `worker_target` |
| `deep_reasoner_model` | `reasoner_target` |
| `deep_reasoner_effort` | `reasoner_target` |
| `planner_model` | `planner_target` |
| `planner_effort` | `planner_target` |
| `reviewer_model` | `reviewer_target` |
| `reviewer_effort` | `reviewer_target` |
| `codex_worker_model` | `worker_target` |
| `codex_fast_worker_model` | `worker_target` |
| `codex_worker_effort` | `worker_target` |
| `codex_fast_worker_effort` | `worker_target` |
| `agy_worker_model` | `worker_target` |
| `agy_fast_worker_model` | `worker_target` |
| `codex_reasoner_model` | `reasoner_target` |
| `codex_reasoner_effort` | `reasoner_target` |
| `codex_deep_reasoner_model` | `reasoner_target` |
| `codex_deep_reasoner_effort` | `reasoner_target` |
| `codex_reviewer_model` | `reviewer_target` |
| `codex_reviewer_effort` | `reviewer_target` |
| `codex_fast_worker_timeout_secs` | `codex_worker_timeout_secs` |
| `codex_deep_reasoner_timeout_secs` | `codex_reasoner_timeout_secs` |
| `codex_bridge_timeout_secs` | `codex_reviewer_timeout_secs` |
| `architect_model` | `reasoner_target` |
| `architect_effort` | `reasoner_target` |

`architect_model` and `architect_effort` never had a dispatch effect; they map
to `reasoner_target` only as a migration hint. For Codex, agy and Grok Role Agents,
the model and effort come from the matching `<role>_target` when its target
Agent is that CLI; only the `codex_*_timeout_secs` and `grok_*_timeout_secs` keys are role-specific.
Worker selection follows the Host's `role_defaults`; the per-invocation
selector is `--target`, and an undetectable Host is `BLOCKED`.

<a id="codex-mcp-dependency-not-a-userconfig-knob"></a>

## Codex integrations and retired MCP history (not a `userConfig` knob)

Current dhpk capabilities run with the in-process model or an explicit CLI
backend. No active skill or command requires a Codex MCP server. The current
CLI-only review path is `change-verdict --mode code --backend cli`;
its sibling CLI roles are `cli-worker`, `cli-reasoner`, and `cli-reviewer`
with `codex`. These roles use the shared CLI-dispatch support closure.
Flow Drive does not expose those role selectors. Use the supported delegated
dispatch route or an explicit `codex exec` second opinion when a Codex CLI
transport is wanted.

### Historical: Codex MCP server (retired)

The Codex CLI once exposed a stdio Model Context Protocol server through
`codex mcp-server`. Claude Code surfaced its two tools as
`mcp__codex__codex` and `mcp__codex__codex-reply`. A historical registration
used `claude mcp add --transport stdio codex -- codex mcp-server`; `/mcp` and
`claude mcp list` were then used to inspect the connection. This paragraph and
the command are retained for migration diagnosis only. The server is retired,
is not required or recommended for any current dhpk skill or command, and must
not be added as a hidden fallback.

The former MCP path could preserve a reply thread between calls. The migrated
owners instead use the current model, isolated reviewers, or explicitly chosen
`codex exec`; the [capability-parity matrix](./codex-mcp-capability-parity.md)
records the continuity difference, verification evidence, and rollback for each
capability. For rollback, pin the last compatible release carrying the MCP
grant; do not reintroduce that transport in the current release.

### Current external app-server plugin

`openai/codex-plugin-cc` (installed via `/plugin install codex@openai-codex`)
is a separate, optional integration. It drives the Codex CLI's `app-server`
subcommand through its own broker scripts and provides `/codex:*` commands,
`codex-rescue`, background polling, resume/transfer, and an optional Stop-hook
gate. It does not register the retired MCP server and is not required for any
dhpk capability.

The supported current surfaces are independent:

| Surface | How it is obtained | What it provides | dhpk dependency |
|---|---|---|---|
| Codex CLI | Install and authenticate the `codex` binary | `codex exec`, CLI-backed roles, and `change-verdict --mode code --backend cli` | Optional; no MCP server |
| `openai/codex-plugin-cc` | `/plugin install codex@openai-codex` | `/codex:*` commands and app-server collaboration | Optional external plugin |
| Retired Codex MCP | Historical `codex mcp-server` registration | `mcp__codex__codex` / `mcp__codex__codex-reply` | None; retained only as historical context |

The native Codex plugin (see
[`docs/basic-operations.md`](./basic-operations.md)) is also independent of
the retired MCP mechanism and needs no server registration.

The `CODEX=on` and `/dhpk:do --codex` flags were legacy per-session MCP-peer
interfaces. They are removed, are not persisted `userConfig` values, and are
not silently reinterpreted as `codex exec`, a `worker_target` or
`reasoner_target` value, or the external plugin. Use `$flow-drive` for
current-Host task execution, select a CLI role through `worker_target` or
`reasoner_target` when needed, and request a second opinion by its named
`codex exec` opt-in.

### Codex agent roles

This is about the Codex subagent files that the `$dhpk-setup` skill writes (`codex/agents/` → `~/.codex/agents/`, or a project `.codex/agents/`), not the retired MCP mechanism. Every `codex/agents/*.toml` file must declare non-empty `name`, `description`, `model_reasoning_effort`, and `developer_instructions`, and none sets `model`, so every agent runs on the default model you configure in Codex; Codex agent definitions use TOML only. `$dhpk-setup` writes them as physical files into Codex's documented discovery path, after you approve its plan. The 16 generated roles (`architect`, `code-reviewer`, `security-reviewer`, `database-reviewer`, `tdd-guide`, `deep-reasoner`, `doc-reviewer`, `planner`, `frontend-reviewer`, `migration-reviewer`, `e2e-runner`, `qa-executor`, `docs-writer`, `quick-worker`, and the Codex-only `ui-verifier` and `scoped-worker`) are produced by `scripts/gen-codex-agents.js` from `agents/<name>.md` or `codex/agent-sources/<name>.md`, joining 4 hand-maintained generic roles (`explorer`, `worker`, `monitor`, `bug-investigator`) for a total of 20 direct roles.

`config.toml.example` declares no `[agents.<name>]` block, because Codex finds the role files in its agents directory by itself. A block for an installed role without a `config_file` makes Codex ignore the role file. Such a block is not a workaround for a runtime registry failure. The supported top-level concurrency setting is `max_concurrent_threads_per_session`; the example also records the effective default subagent model and reasoning effort. Static metadata, a physical TOML, or built-in `explorer` success does not prove custom-role callability; require an observed non-built-in spawn and targeted wait. See [`codex/guidance.md`](../codex/guidance.md) for diagnostics and [`platform-installation.md`](platform-installation.md) for the evidence boundary.

## Stack modules

Stack modules and the stack skills (`swift`, `php`, `laravel`, `yii1`, `js-static-checks`, `python`, `react`, `nextjs`) ship in the `dhpk-stacks` plugin, which requires the core `dhpk` plugin (Claude Code installs core for you). Core works without `dhpk-stacks`; install it to get the stack skills. `dhpk-stacks` owns `modules` and every module tool setting in this section and the language sections below (`js_*`, `python_*`, `ruff_bin`, `pyright_bin`, `mypy_bin`, `xcode_*`, `swift_build_receipt`, `swift_build_skip_tests`, `swift_test_only`, `swift_test_skip`, `php_cs_fixer_bin`, `phpstan_bin`, `psalm_bin`); set them under `pluginConfigs["dhpk-stacks@dhpk"].options`.

**Migrating from dhpk 0.78 or earlier:** run `/plugin install dhpk-stacks@dhpk`, then move your `modules` value (and module tool settings) from the `dhpk` plugin config to `dhpk-stacks`. A leftover `pluginConfigs["dhpk@dhpk"].options.modules` in a project is still read as a fallback, and the `dhpk-stacks` value wins when both exist. `/dhpk:harness-setup` detects your stack and tells you when `dhpk-stacks` is missing.

| Key | Type | Default | Options | Purpose |
|-----|------|---------|---------|---------|
| `modules` | string[] | `[]` | any shipped module — see [`docs/basic-operations.md`](./basic-operations.md) or `manifests/module-catalog.json` | Stack modules to activate. The dhpk-stacks SessionStart hook validates `requires:` and reports enabled modules; module selection influences reviewer triggers and combined Bash/pre-commit gates. Post-edit lint/format/Stop work is not default-wired. **Precedence**: project `.claude/settings.local.json` `pluginConfigs["dhpk-stacks@dhpk"].options.modules` overrides the global value. |

## Review triggers & risk heuristics

| Key | Type | Default | Options | Purpose |
|-----|------|---------|---------|---------|
| `review_trigger_extra_paths` | string[] | `[]` | `<slot>:<prefix>`, slot ∈ `code\|db\|sec\|fe\|doc\|mig` | Extra path prefixes per reviewer slot, e.g. `code:protected/`, `fe:resources/views/`, `mig:db/migrate/`. |

## Git safety gates

| Key | Type | Default | Options | Env override | Purpose |
|-----|------|---------|---------|--------------|---------|
| `branch_safety` | string | `warn` | `warn` \| `block` \| `off` | `DHPK_BRANCH_SAFETY` | Behavior when a history-mutating git verb (`commit/merge/rebase/cherry-pick/reset/push`) runs on a protected branch. |
| `protected_branches` | string[] | `["main","master","develop","release/*","hotfix/*"]` | branch name(s) / bash `case` globs | — | Branches the `branch_safety` gate checks against. Set to `[]` to disable per-branch gating without setting `branch_safety=off`. |

## `js` module

| Key | Type | Default | Purpose |
|-----|------|---------|---------|
| `js_lint_script` | string | `"lint"` | npm script invoked by the `js` module's pre-commit gate. Override for non-standard names (e.g. `lint:strict`). |
| `js_typecheck_script` | string | `"typecheck"` | npm script invoked by the `js` module's pre-commit gate. |
| `js_check_path` | string | `"js/"` | Path scanned by `/dhpk:js-static-checks status` for `// @ts-check` rollout progress. Override for projects laying out JS under `src/` or `app/javascript/`. |
| `js_frontend_roots` | string[] | `[]` | Project override for the `js` module's tier detection — root dirs scanned for first-party JS/TS. Empty falls back to `modules/js/module.yaml` (default `[js, src]`). |
| `js_core_files` | string[] | `[]` | Project override — basenames at a frontend root that are first-party entry bundles (linted) rather than vendor, e.g. `["app.js","main.js"]`. Empty falls back to `module.yaml`. |
| `js_vendor_globs` | string[] | `[]` | Project override — glob path prefixes treated as vendored (lint-skipped at any depth), e.g. `js/ckeditor/`, `js/jquery-*`. Globs must not contain commas. Empty falls back to `module.yaml`. |

## `python` module

| Key | Type | Default | Options | Purpose |
|-----|------|---------|---------|---------|
| `python_project_roots` | string[] | `[]` | subdir path(s), e.g. `backend` | Subdirs holding a `pyproject.toml` that the python module's hooks should lint. Default empty — hooks walk up from the edited file to the nearest `pyproject.toml` (already handles monorepo backends). Set this only to **restrict** linting to specific subtrees. |
| `python_runner` | string | `"uv run"` | e.g. `"poetry run"`, `""` | Command prefix used to invoke ruff / pyright / mypy inside the project env. `""` runs tools straight off PATH (already-activated venv). Falls back to bare PATH tools when the runner binary is absent, then self-skips if those are missing too. |
| `ruff_bin` | string | `"ruff"` | — | ruff executable for an explicitly registered lint workflow and applicable pre-commit validation. |
| `python_typechecker` | string | `"pyright"` | `pyright` \| `mypy` \| `none` | Type checker the pre-commit gate runs on staged `.py` files. `none` skips type-checking entirely. |
| `pyright_bin` | string | `"pyright"` | — | pyright executable, used when `python_typechecker=pyright`. |
| `mypy_bin` | string | `"mypy"` | — | mypy executable, used when `python_typechecker=mypy`. |

## `php-5.6` / `php-7.4` modules

| Key | Type | Default | Purpose |
|-----|------|---------|---------|
| `php_cs_fixer_bin` | string | `"vendor/bin/php-cs-fixer"` | Binary for an explicitly registered `php-7.4` formatter workflow and its applicable pre-commit gate. |
| `phpstan_bin` | string | `"vendor/bin/phpstan"` | PHPStan binary for the `php-7.4` module's pre-commit gate; only invoked when `phpstan.neon[.dist]` is present. |
| `psalm_bin` | string | `"vendor/bin/psalm"` | Psalm binary for the `php-7.4` module's pre-commit gate; only invoked when `psalm.xml[.dist]` is present. |

## iOS / Swift suite (`xcode-tooling` module)

| Key | Type | Default | Options | Purpose |
|-----|------|---------|---------|---------|
| `xcode_scheme` | string | `""` | scheme name, e.g. `babylon` | Scheme for the `xcode-tooling` pre-commit build gate. Empty skips the gate entirely (no scheme guessing). |
| `swift_build_receipt` | string | `""` | relative or absolute JSON path | Optional consumer-written Pass Receipt. The hook skips build and tests only for a plain `git commit` with no unstaged tracked change, when schema is `dhpk.swift-build-receipt.v1`, verdict is `PASS`, and `tree` matches `git write-tree` in the commit root. Relative paths resolve from that root. |
| `xcode_destination` | string | `""` | e.g. `platform=iOS Simulator,name=iPhone 17` | `-destination` for the *test* step of the pre-commit gate. The *build* step always uses a device-name-free generic destination so it never goes stale. Empty auto-picks the first available simulator. |
| `swift_build_skip_tests` | boolean | `false` | — | When `true`, the Swift pre-commit gate builds only (no `xcodebuild test` / `swift test`). |
| `swift_test_only` | string | `""` | comma-separated test identifiers | Run only these targets in the Swift pre-commit test phase. |
| `swift_test_skip` | string | `""` | comma-separated test identifiers | Skip these targets in the Swift pre-commit test phase. Each identifier uses letters, digits, `_`, `.`, `/`, or `-` and cannot start with `-`. |

## Worked examples

```bash
# Plain install with defaults (7-slot reviewer dispatch on the default agent names).
claude plugin install dhpk@dhpk

# Legacy PHP/Yii + JS fullstack project.
claude plugin install dhpk-stacks@dhpk --config modules=php-5.6,yii-1.1,phpunit-5.7,js
claude plugin install dhpk@dhpk \
  --config review_agents=code-reviewer-myproj,db-reviewer-myproj,sec-reviewer-myproj,fe-reviewer-myproj,doc-reviewer-myproj

# Modern Laravel package library spanning Laravel 6-11 (with polyfill review).
claude plugin install dhpk-stacks@dhpk \
  --config modules=php-7.4,php-8.x,laravel-6,laravel-11,phpunit-9,library-author

# Python/FastAPI project using Poetry instead of uv, mypy instead of pyright.
claude plugin install dhpk-stacks@dhpk \
  --config modules=python,fastapi,pytest \
  --config python_runner="poetry run" \
  --config python_typechecker=mypy
```

See `manifests/install-profiles.json` for curated module bundles and `manifests/module-catalog.json` for the full stack/version catalog (SSOT).

Shared delegated-dispatch settings govern their supported callers only;
Flow Drive accepts task input and read-only `--help`, and does not expose
worker, reasoner, cross-provider, planner, architect, or runner options.
Delegated external targets still require current Host grants before external
probes or launches. The standalone bridge was retired in 0.66.2.
