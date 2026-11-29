#!/usr/bin/env bash
# pre-bash-guard.sh — PreToolUse (Bash) hook
# Block dangerous bash patterns, credential reads, and hook bypasses. Exit 2 rejects the call.

set -o pipefail

_SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
_HOOK_LIB="$_SELF_DIR/_lib"
_GATE_PY="$_HOOK_LIB/command_gate.py"

. "$_HOOK_LIB/session-env.sh"
. "$_HOOK_LIB/payload.sh"
. "$_HOOK_LIB/command-inspect.sh"

payload="$(dhpk_read_payload)"
[ -z "$payload" ] && exit 0

if [ "${DHPK_PROJECT_CONFIG_LOADED:-0}" != "1" ]; then
    . "$_HOOK_LIB/load-project-config.sh"
fi

_cmd="$(extract_tool_input command "$payload")"

# Fast hit when pre-bash-dispatch.sh already ran command_gate.py for exact (_cmd, $PWD).
if [ -n "$_cmd" ] && dhpk_gate_parse_envelope "$_cmd"; then
    if [ "${DHPK_GATE_GUARD_RC:-0}" != "0" ]; then
        dhpk_decode_octal "${DHPK_GATE_GUARD_ERR:-}" >&2
        exit 2
    fi
    exit 0
fi

# Standalone / cache miss: fail-closed Python gate owns credential + destructive verdicts.
if ! command -v python3 >/dev/null 2>&1 || [ ! -f "$_GATE_PY" ]; then
    echo "[bash-guard] blocked: credential inspection unavailable; use controlled extraction or provide non-secret information." >&2
    exit 2
fi

printf '%s' "$payload" | python3 -B "$_GATE_PY" --mode guard
rc=$?
[ "$rc" -ne 0 ] && exit 2
exit 0
