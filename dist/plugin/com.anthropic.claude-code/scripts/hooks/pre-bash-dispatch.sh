#!/usr/bin/env bash
# pre-bash-dispatch.sh — Core PreToolUse (Bash) dispatcher.
#
# Runs the core security guard and Git branch-safety gate first (any non-zero
# exit aborts the Bash call). Then, if modules are active, runs their
# pre-bash-* and pre-commit-* hooks synchronously.

set -o pipefail

# Physical script dir; see _lib/plugin-root.sh (ADR 0038).
_dhpk_self="$0"
while [ -L "$_dhpk_self" ]; do
    _dhpk_link="$(readlink "$_dhpk_self")"
    case "$_dhpk_link" in /*) _dhpk_self="$_dhpk_link" ;; *) _dhpk_self="$(dirname "$_dhpk_self")/$_dhpk_link" ;; esac
done
_dhpk_hooks_dir="$(cd -P "$(dirname "$_dhpk_self")" 2>/dev/null && pwd)" || {
    echo "[pre-bash-dispatch] cannot resolve dhpk package root; blocking" >&2
    exit 2
}
. "$_dhpk_hooks_dir/_lib/plugin-root.sh"
dhpk_plugin_root "$_dhpk_hooks_dir" || {
    echo "[pre-bash-dispatch] cannot resolve dhpk package root; blocking" >&2
    exit 2
}

. "$PLUGIN_ROOT/scripts/hooks/_lib/session-env.sh"
payload="$(dhpk_read_payload)"

# Overlay project pluginConfigs so module selection respects per-project settings.
. "$PLUGIN_ROOT/scripts/hooks/_lib/load-project-config.sh"
export DHPK_PROJECT_CONFIG_LOADED=1
. "$PLUGIN_ROOT/scripts/hooks/_lib/modules.sh"
: "${DHPK_ACTIVE_MODULES:=$(dhpk_config_modules)}"
export DHPK_ACTIVE_MODULES
DHPK_BRANCH_SAFETY="$(dhpk_config_get branch_safety warn DHPK_BRANCH_SAFETY)"
export DHPK_BRANCH_SAFETY

unset DHPK_GATE_ENVELOPE DHPK_GATE_CACHE_CMD DHPK_GATE_CACHE_CWD
. "$PLUGIN_ROOT/scripts/hooks/_lib/payload.sh"
. "$PLUGIN_ROOT/scripts/hooks/_lib/command-inspect.sh"

_cmd="$(extract_tool_input command "$payload")"
_gate_py="$PLUGIN_ROOT/scripts/hooks/_lib/command_gate.py"

# Zero-fork trivial command fast-path: only when dependencies and policy config are verified clean
# and payload carries a JSON string `command`.
_fast_ok=0
_str_cmd_re='"command"[[:space:]]*:[[:space:]]*"'
if [ -n "$_cmd" ] && \
   [[ "$payload" =~ $_str_cmd_re ]] && \
   [ "${DHPK_CREDENTIAL_CONFIG_ERROR:-0}" != "1" ] && \
   [ "${DHPK_PRODUCTION_SSH_CONFIG_ERROR:-0}" != "1" ] && \
   [ "${CLAUDE_PLUGIN_OPTION_CREDENTIAL_READ_PATHS:-[]}" = "[]" ] && \
   command -v python3 >/dev/null 2>&1 && \
   [ -f "$_gate_py" ] && \
   dhpk_command_is_trivial "$_cmd"; then
    _fast_ok=1
fi

if [ "$_fast_ok" -eq 1 ]; then
    export DHPK_GATE_ENVELOPE="dhpk-gate-v1|0||0|||0|"
else
    if ! command -v python3 >/dev/null 2>&1 || [ ! -f "$_gate_py" ]; then
        echo "[bash-guard] blocked: credential inspection failure: internal; use controlled extraction or provide non-secret information." >&2
        exit 2
    fi
    # -I (isolated) so PYTHON* variables cannot change the guard's imports (#1703); no -B so
    # bytecode is cached in _lib/__pycache__ (-I does not imply -B); see ADR 0047.
    _env_out="$(printf '%s' "$payload" | python3 -I -S "$_gate_py" --mode dispatch)"
    _gate_rc=$?
    if [ "$_gate_rc" -ne 0 ] || [ -z "$_env_out" ]; then
        exit 2
    fi
    export DHPK_GATE_ENVELOPE="$_env_out"
fi
export DHPK_GATE_CACHE_CMD="$_cmd"
export DHPK_GATE_CACHE_CWD="$PWD"

if [ "$_fast_ok" -eq 1 ]; then
    :
elif [ -n "$_cmd" ] && dhpk_gate_parse_envelope "$_cmd"; then
    # The two hooks below would only read this envelope back, so no process is started.
    dhpk_gate_replay_guard || exit 2
    dhpk_gate_replay_git || exit 2
else
    printf '%s' "$payload" | bash "$PLUGIN_ROOT/scripts/hooks/pre-bash-guard.sh"
    rc=${PIPESTATUS[1]}
    [ "$rc" -ne 0 ] && exit 2

    printf '%s' "$payload" | bash "$PLUGIN_ROOT/scripts/hooks/pretool-git-gate.sh"
    rc=${PIPESTATUS[1]}
    [ "$rc" -ne 0 ] && exit 2
fi

if [ -n "${DHPK_ACTIVE_MODULES:-}" ]; then
    _is_commit=0
    if [ "$_fast_ok" -eq 0 ]; then
        dhpk_inspect_command "$_cmd"
        commit_rc=0
        dhpk_command_has_commit || commit_rc=$?
        case "$commit_rc" in
            0) _is_commit=1 ;;
            1) ;;
            *) exit 2 ;;
        esac
    fi

    # Claude Code 2.1.295+ reads timeout 1800 and onFailure block from the
    # Bash PreToolUse entry in hooks.json. That ceiling covers one commit
    # root each for JS, Python, Swift, and PHP, one Python group, and Swift
    # build/test settings no higher than 360/480 seconds. Inner deadlines
    # plus one second of grace are JS 212, Python 255, Swift 842, and PHP
    # 423 (1732 seconds); 68 seconds remain for preparation and cleanup.
    # Extra roots, groups, a larger Swift override, or any run that reaches
    # the ceiling can be interrupted. An interrupted check is not PASS.
    # Do not raise the inner deadlines. An unobserved host is not evidence
    # that this ceiling blocked the command.
    while IFS= read -r _m; do
        for _h in "$PLUGIN_ROOT/modules/$_m/hooks/"pre-bash-*.sh \
                  "$PLUGIN_ROOT/modules/$_m/hooks/"pre-commit-*.sh; do
            [ -f "$_h" ] || continue
            # Guard: avoid executing heavy module commit gates on non-commit commands.
            case "$(basename "$_h")" in
                pre-commit-*) [ "$_is_commit" -eq 1 ] || continue ;;
            esac
            printf '%s' "$payload" | bash "$_h"
            rc=${PIPESTATUS[1]}
            [ "$rc" -ne 0 ] && exit 2
        done
    done < <(active_modules_list)
fi

exit 0
