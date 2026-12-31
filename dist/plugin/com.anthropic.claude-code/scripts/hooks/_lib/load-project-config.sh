#!/usr/bin/env bash
# load-project-config.sh — overlay project pluginConfigs onto CLAUDE_PLUGIN_OPTION_* env.
# Source-only — never execute directly. No side effects on sourcing beyond env exports.
#
# Why this exists
# ---------------
# Claude Code injects userConfig into hooks via CLAUDE_PLUGIN_OPTION_* env vars,
# but only resolves the *global* `~/.claude/settings.json` pluginConfigs entry.
# Project-level `.claude/settings.local.json` pluginConfigs are NOT merged into
# the env vars hooks receive. The result is that a developer with multiple
# projects on the same machine (e.g. one Yii 1.1 + one Laravel library) sees
# whichever stack their global config names — even when the project explicitly
# overrides `pluginConfigs.dhpk@dhpk.options.modules`.
#
# This loader closes the gap. It reads the project settings file (local first,
# then non-local fallback) and overrides each CLAUDE_PLUGIN_OPTION_* env var
# that has a corresponding project pluginConfigs key. Keys absent from the
# project override are left alone, so the global value still wins for
# unspecified options (least-surprise: project overrides only what it states).
#
# Precedence — high to low:
#   project pluginConfigs > global pluginConfigs > userConfig defaults
#
# Usage:
#   . "$(dirname "$0")/_lib/load-project-config.sh"
# (Optionally export ROOT first; otherwise the loader uses `git rev-parse` /
# falls back to PWD.)

# Determine project root if not already set by caller — canonical resolution
# from the sibling session-env.sh (CLAUDE_PROJECT_DIR first).
if [ -z "${ROOT:-}" ]; then
    . "${BASH_SOURCE[0]%/*}/session-env.sh"
    ROOT="$(dhpk_root)"
fi

# Preserve the consumer's global SSH policy before project options overlay the
# compatibility environment; the Bash gate unions these two scopes.
if [ "${DHPK_GLOBAL_OPTION_PRODUCTION_SSH_HOSTS+x}" != x ] && [ "${CLAUDE_PLUGIN_OPTION_PRODUCTION_SSH_HOSTS+x}" = x ]; then
    export DHPK_GLOBAL_OPTION_PRODUCTION_SSH_HOSTS="$CLAUDE_PLUGIN_OPTION_PRODUCTION_SSH_HOSTS"
fi

# Prefer settings.local.json (gitignored, per-developer) over settings.json.
_dhpk_settings=""
if [ -e "$ROOT/.claude/settings.local.json" ] || [ -L "$ROOT/.claude/settings.local.json" ]; then
    _dhpk_settings="$ROOT/.claude/settings.local.json"
elif [ -e "$ROOT/.claude/settings.json" ] || [ -L "$ROOT/.claude/settings.json" ]; then
    _dhpk_settings="$ROOT/.claude/settings.json"
fi

# 憑證讀取政策不能因設定損壞而靜默失效；旗標只交給安全閘判斷，
# 其他 advisory hook 仍可繼續載入並沿用原有預設行為。
if [ -n "$_dhpk_settings" ] && command -v python3 >/dev/null 2>&1; then
    _dhpk_load_project_config_exports() {
        python3 -I -S - "$1" <<'PY' 2>/dev/null
import json, shlex, sys
try:
    with open(sys.argv[1]) as f:
        cfg = json.load(f)
except Exception:
    sys.exit(1)
# dhpk-stacks owns `modules` and the module tool keys. Its project options
# overlay the core plugin's, so a project that still carries `modules` under
# `dhpk@dhpk` keeps working until it moves the value.
plugin_configs = cfg.get("pluginConfigs", {}) if isinstance(cfg, dict) else None
if not isinstance(plugin_configs, dict):
    sys.exit(1)
opts = {}
for plugin in ("dhpk@dhpk", "dhpk-stacks@dhpk"):
    entry = plugin_configs.get(plugin, {})
    entry = entry.get("options", {}) if isinstance(entry, dict) else None
    if not isinstance(entry, dict):
        sys.exit(1)
    opts.update(entry)
# Known userConfig keys (mirrors .claude-plugin/plugin.json userConfig, e.g.
# hook_profile, modules, review_agents, orchestration_dispatch, cross_provider,
# worker_target, reasoner_target, planner_target, reviewer_target,
# preference_order, fallback_allow, codex_timeout_secs,
# codex_worker_timeout_secs, codex_reasoner_timeout_secs,
# codex_reviewer_timeout_secs, and the same four keys with grok_).
# Unknown keys are still exported so plugin.json
# additions Just Work without requiring a loader update.
for key, val in opts.items():
    if not isinstance(key, str) or not key.replace("_", "").isalnum():
        continue
    # Path rules and production SSH host lists are JSON-shaped policies.
    # Preserve native arrays and invalid types for their fail-closed validators.
    if key in ("credential_read_paths", "production_ssh_hosts") and not isinstance(val, str):
        val = json.dumps(val, ensure_ascii=True, separators=(',', ':'))
    elif isinstance(val, list):
        val = ",".join(str(v) for v in val)
    elif isinstance(val, bool):
        val = "true" if val else "false"
    elif val is None:
        continue
    env = "CLAUDE_PLUGIN_OPTION_" + key.upper()
    quoted = shlex.quote(str(val))
    print(f"export {env}={quoted}")
    # Keep project-key presence separate from the merged compatibility env.
    # Readers of DHPK_PROJECT_OPTION_* must distinguish project scope from
    # global scope, including an explicitly configured empty value.
    project_env = "DHPK_PROJECT_OPTION_" + key.upper()
    print(f"export {project_env}={quoted}")
PY
    }
    if _dhpk_exports="$(_dhpk_load_project_config_exports "$_dhpk_settings")"; then
        if [ -n "$_dhpk_exports" ]; then
            eval "$_dhpk_exports"
        fi
    else
        export DHPK_CREDENTIAL_CONFIG_ERROR=1
        export DHPK_PRODUCTION_SSH_CONFIG_ERROR=1
    fi
    unset -f _dhpk_load_project_config_exports
    unset _dhpk_exports
elif [ -n "$_dhpk_settings" ]; then
    export DHPK_CREDENTIAL_CONFIG_ERROR=1
    export DHPK_PRODUCTION_SSH_CONFIG_ERROR=1
fi
unset _dhpk_settings

if [ "${CLAUDE_PLUGIN_OPTION_CREDENTIAL_READ_PATHS+x}" != x ]; then
    export CLAUDE_PLUGIN_OPTION_CREDENTIAL_READ_PATHS='[]'
fi

# One-shot env override for the hook profile (highest precedence). Lets a
# single session switch verbosity (DHPK_HOOK_PROFILE=minimal claude ...)
# without touching any settings file.
if [ -n "${DHPK_HOOK_PROFILE:-}" ]; then
    export CLAUDE_PLUGIN_OPTION_HOOK_PROFILE="$DHPK_HOOK_PROFILE"
fi

# Make the normalized accessor seam available to every existing loader caller.
# The library performs no I/O and is safe to source more than once.
_dhpk_runtime_config_lib="${BASH_SOURCE[0]%/*}/runtime-config.sh"
if [ -f "$_dhpk_runtime_config_lib" ]; then
    # shellcheck source=runtime-config.sh
    . "$_dhpk_runtime_config_lib"
fi
unset _dhpk_runtime_config_lib
