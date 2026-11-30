#!/usr/bin/env bash
# pretool-git-gate.sh — PreToolUse branch-safety gate for git mutating commands.

set -o pipefail

_SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
_HOOK_LIB="$_SELF_DIR/_lib"
_GATE_PY="$_HOOK_LIB/command_gate.py"

. "$_HOOK_LIB/session-env.sh"
if [ "${DHPK_PROJECT_CONFIG_LOADED:-}" != "1" ]; then
    . "$_HOOK_LIB/load-project-config.sh"
fi
. "$_HOOK_LIB/payload.sh"
. "$_HOOK_LIB/command-inspect.sh"

BRANCH_MODE="$(dhpk_config_get branch_safety warn DHPK_BRANCH_SAFETY)"
export DHPK_BRANCH_SAFETY="$BRANCH_MODE"

payload="$(dhpk_read_payload)"
[ -z "$payload" ] && exit 0

_cmd="$(extract_tool_input command "$payload")"
[ -z "$_cmd" ] && exit 0

# Fast hit when pre-bash-dispatch.sh already ran command_gate.py for exact (_cmd, $PWD).
if dhpk_gate_parse_envelope "$_cmd"; then
    [ -n "${DHPK_GATE_GIT_ERR:-}" ] && dhpk_decode_octal "$DHPK_GATE_GIT_ERR" >&2
    [ -n "${DHPK_GATE_GIT_OUT:-}" ] && dhpk_decode_octal "$DHPK_GATE_GIT_OUT"
    if [ "${DHPK_GATE_GIT_RC:-0}" != "0" ]; then
        exit 2
    fi
    exit 0
fi

# Standalone / cache miss: fail-closed Python gate owns protected branch verdict.
if ! command -v python3 >/dev/null 2>&1 || [ ! -f "$_GATE_PY" ]; then
    echo "[branch-safety] BLOCKED: command_gate.py unavailable." >&2
    exit 2
fi

printf '%s' "$payload" | python3 -B "$_GATE_PY" --mode git-gate
rc=$?
[ "$rc" -ne 0 ] && exit 2
exit 0
