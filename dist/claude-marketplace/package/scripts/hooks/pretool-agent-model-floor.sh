#!/usr/bin/env bash
# pretool-agent-model-floor.sh — refuse a floored role dispatched on a model outside its allowed set.
#
# Cost: one payload parse; this hook has a five-second PreToolUse timeout.
# Fails open: any payload it cannot read passes, and so does a model that is not a JSON string
# (null, false, true, a number, an object, an array). A cost and quality guard, not a security boundary.
# The prose floor in rules/model-economics.md still serves minimal profile and hosts without
# PreToolUse Agent matching.

set -o pipefail

# Floored roles: one owner. tests/pretool-agent-model-floor.test.js checks it against the tier map.
FLOORED_ROLES="fast-worker qa-executor smoke-tester tdd-guide doc-updater refactor-cleaner build-resolver"
ALLOWED_MODELS="sonnet opus fable"

_HOOK_DIR="$(cd "$(dirname "$0")" 2>/dev/null && pwd -P)" || exit 0
. "$_HOOK_DIR/_lib/session-env.sh"
. "$_HOOK_DIR/_lib/payload.sh"

# tool_input.<field> when it is a JSON string, else empty. The shared extract_tool_input renders
# null, false, numbers, and objects as text (python3 prints None, False), so this guard reads its
# own. python3 runs only when jq is not installed; an empty jq result is a verdict, not a miss.
string_tool_input() {
    local field="$1" payload="$2"
    [ -n "$payload" ] || return 0
    if command -v jq >/dev/null 2>&1; then
        printf '%s' "$payload" | jq -r --arg f "$field" '.tool_input[$f] | strings' 2>/dev/null || true
    elif command -v python3 >/dev/null 2>&1; then
        printf '%s' "$payload" | FIELD="$field" python3 -I -S -c '
import sys, os, json
try:
    value = json.load(sys.stdin).get("tool_input", {}).get(os.environ.get("FIELD", ""))
    if isinstance(value, str):
        sys.stdout.write(value)
except Exception:
    pass
' 2>/dev/null || true
    fi
    return 0
}

PAYLOAD="$(dhpk_read_payload)"
MODEL="$(string_tool_input model "$PAYLOAD")"
[ -n "$MODEL" ] || exit 0
ROLE="$(string_tool_input subagent_type "$PAYLOAD")"
ROLE="${ROLE##*:}"
[ -n "$ROLE" ] || exit 0

FLOORED=0
for FLOORED_ROLE in $FLOORED_ROLES; do
    [ "$ROLE" = "$FLOORED_ROLE" ] && FLOORED=1
done
[ "$FLOORED" = "1" ] || exit 0

for ALLOWED_MODEL in $ALLOWED_MODELS; do
    [ "$MODEL" = "$ALLOWED_MODEL" ] && exit 0
done

# shellcheck disable=SC2034  # consumed by the sourced project-config loader
ROOT="$(dhpk_root)"
. "$_HOOK_DIR/_lib/load-project-config.sh"
[ "$(dhpk_config_profile)" != "minimal" ] || exit 0

echo "[model-floor] blocked: '$ROLE' was dispatched with model '$MODEL'; allowed models: ${ALLOWED_MODELS// /, }. Omit model to use the role default, or pass one of the allowed models." >&2
exit 2
