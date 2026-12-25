# dhpk Codex projection

> **Languages**: **English** · [繁體中文](./README.zh-TW.md)

Claude Code **does not** load anything under this `codex/` directory. The content here mirrors the plugin's Claude-side skills and agents in Codex CLI format, so projects using both Claude Code and the Codex CLI can keep their assistant configurations in sync without maintaining a separate repo.

For the native Public Plugin route and the other distribution surfaces, see the [platform installation SSOT](../docs/platform-installation.md).

> **Layout note**: every entry under `codex/skills/` is an in-repo relative
> symlink to its flat canonical package at `../../skills/<public-name>/`. There
> are no physical skill copies in this projection. The Codex Public Plugin is
> built from `dist/plugin/` outside this checkout. See `guidance.md` for the
> canonical mapping and maintenance rule.

## Install

The native route is the only install route:

```bash
codex plugin marketplace add hmj1026/dhpk
codex plugin add dhpk@dhpk
```

Then start a new Codex session and run the skill `$dhpk-setup`. The project sync
into `.codex/` is removed (ADR-0045).

## Invoke a skill

Skill invocation is chat syntax, not a plugin-management command — `codex
plugin list` / `codex plugin add` only install or report status; they never
execute a skill. Every skill carries its public trigger in
`agents/openai.yaml`. The four general capability families use unprefixed names
(`flow-guide`, `flow-drive`, `change-verdict`, `code-trace`); other first-party skills retain the `dhpk-` prefix. Failure diagnosis is the
standalone `$failure-diagnose <symptom>` skill, not a `code-trace` mode. Do not
write `$dhpk:<name>` or a retired predecessor name. Confirm that the selected
family or `dhpk-*` trigger resolves.

The explicit main-flow Codex entry is `$flow-drive <task>` when that family is
discovered; use `$flow-guide route <task>` for classification only.
Codex has no `/dhpk:do` command. If `$flow-drive` is not discovered, give the
task to the current session or use explicit `openspec-*` skills where they are
installed; do not invent a callable `/dhpk:do`.

## Agent roles

`codex/agents/` ships 20 direct roles: 4 hand-maintained generic roles (`explorer`, `worker`, `monitor`, `bug-investigator`) plus 16 roles generated from the canonical agents (`architect`, `code-reviewer`, `security-reviewer`, `database-reviewer`, `tdd-guide`, `deep-reasoner`, `doc-reviewer`, `planner`, `frontend-reviewer`, `migration-reviewer`, `e2e-runner`, `qa-executor`, `ui-verifier`, `docs-writer`, `scoped-worker`, `quick-worker`). See `guidance.md` and [`agent-role-map.json`](agent-role-map.json) for the complete role map and manual/capability-gated outcomes.

Every `codex/agents/*.toml` file must declare non-empty `name`, `description`, `model_reasoning_effort`, and `developer_instructions` for Codex's documented project-local discovery path. No agent file sets `model`: every dhpk agent runs on the default model you configure for Codex (top-level `model` or `[agents]` defaults in your own `config.toml`), and the `validate_codex` gate rejects a `model` key. Agent definitions use TOML only; the plugin's `validate_codex` gate enforces the static metadata contract.

Codex loads a project's `.codex/` layers only when you trust the project ([Codex configuration documentation](https://developers.openai.com/codex/config-advanced)), so do not expect project roles in an untrusted one. The page does not name the role files.

Static validation and a current receipt do not prove callability. Start a fresh
Codex session and dispatch a non-built-in custom role; built-in `explorer`
cannot serve as the custom-registry canary. Until an actual spawn and targeted
wait succeed, record named-role runtime as `NOT_RUN`, `UNAVAILABLE`, or the
observed failure. An exact-ID `unknown agent_type` is a registry failure, not
evidence to rename the role or replace its GPT-6 family model; see
[`guidance.md`](guidance.md#role-discovery).

The 16 generated roles come from `scripts/gen-codex-agents.js`, run as:

```bash
node scripts/gen-codex-agents.js
```

The generator is deterministic — a re-run with no source change produces no diff. It leaves the 4 hand-maintained roles untouched.

The generator also applies the Codex handoff boundary: generated instructions
may reference only roles that are present in `codex/agents/`. The complete
canonical-agent coverage matrix is maintained in `agent-role-map.json`; roles
that are merged, skill/manual-fallback, capability-gated, or intentionally
unavailable must be explicit there rather than silently dropped. The status
definitions and dispatch guidance live in `guidance.md`.

## Uninstall

To remove the native plugin, run `$dhpk-setup uninstall` in a session, then follow the [native Codex steps](../docs/platform-installation.md#native-codex). For a leftover project sync, see [the last release with the uninstall](../docs/platform-installation.md#last-release-with-uninstall). Do not remove the whole `.codex` directory when it contains project-owned assets.
