#!/usr/bin/env bash
# posttool-agent-writer-advisory.sh — coordinator advice for dirty writer worktrees.
#
# Cost: one Git status call; this hook has a five-second PostToolUse timeout.
# Advisory output is attached to the coordinator's completed Agent/Task call.

set -o pipefail

_HOOK_DIR="$(cd "$(dirname "$0")" 2>/dev/null && pwd -P)" || exit 0
. "$_HOOK_DIR/_lib/session-env.sh"
. "$_HOOK_DIR/_lib/payload.sh"
. "$_HOOK_DIR/_lib/json-out.sh"

extract_tool_response_worktree() {
    local payload="$1" out=""
    [ -z "$payload" ] && return 0
    if command -v jq >/dev/null 2>&1; then
        out="$(printf '%s' "$payload" | jq -r '
            .tool_response as $response
            | if ($response | type) != "object" then empty
              elif ($response.worktreePath | type) == "string" and ($response.worktreePath | length) > 0 then $response.worktreePath
              elif ($response.worktree_path | type) == "string" and ($response.worktree_path | length) > 0 then $response.worktree_path
              else empty
              end
        ' 2>/dev/null || true)"
    fi
    if [ -z "$out" ] && command -v python3 >/dev/null 2>&1; then
        out="$(printf '%s' "$payload" | python3 -I -S -c '
import json, sys
try:
    response = json.load(sys.stdin).get("tool_response", {})
    if isinstance(response, dict):
        path = response.get("worktreePath")
        if not isinstance(path, str) or not path:
            path = response.get("worktree_path")
        if isinstance(path, str):
            print(path)
except Exception:
    pass
' 2>/dev/null || true)"
    fi
    printf '%s' "$out"
    return 0
}

PAYLOAD="$(dhpk_read_payload)"
BACKGROUND="$(extract_tool_input run_in_background "$PAYLOAD")"
case "$BACKGROUND" in
    true|True) exit 0 ;;
esac
WORKTREE="$(extract_tool_response_worktree "$PAYLOAD")"
[ -n "$WORKTREE" ] || WORKTREE="$(extract_top_field cwd "$PAYLOAD")"
[ -n "$WORKTREE" ] || exit 0
# shellcheck disable=SC2034  # consumed by the sourced project-config loader
ROOT="$(dhpk_root)"
. "$_HOOK_DIR/_lib/load-project-config.sh"

[ "$(dhpk_config_profile)" != "minimal" ] || exit 0

ROLE="$(extract_tool_input subagent_type "$PAYLOAD")"
[ -n "$ROLE" ] || exit 0

ROLE_FILE="$_HOOK_DIR/_lib/writer-roles.txt"
[ -r "$ROLE_FILE" ] || exit 0
IS_WRITER=0
while IFS= read -r WRITER_ROLE || [ -n "$WRITER_ROLE" ]; do
    WRITER_ROLE="${WRITER_ROLE%$'\r'}"
    WRITER_ROLE="${WRITER_ROLE#"${WRITER_ROLE%%[![:space:]]*}"}"
    WRITER_ROLE="${WRITER_ROLE%"${WRITER_ROLE##*[![:space:]]}"}"
    [ -n "$WRITER_ROLE" ] || continue
    case "$WRITER_ROLE" in
        \#*) continue ;;
    esac
    if [ "$ROLE" = "$WRITER_ROLE" ]; then
        IS_WRITER=1
        break
    fi
done < "$ROLE_FILE"
[ "$IS_WRITER" = "1" ] || exit 0

command -v git >/dev/null 2>&1 || exit 0
STATUS="$(GIT_OPTIONAL_LOCKS=0 git -C "$WORKTREE" status --porcelain=v1 --untracked-files=all 2>/dev/null)" || exit 0
[ -n "$STATUS" ] || exit 0

CHANGED_PATHS=0
while IFS= read -r STATUS_LINE; do
    [ -n "$STATUS_LINE" ] && CHANGED_PATHS=$((CHANGED_PATHS + 1))
done <<< "$STATUS"
[ "$CHANGED_PATHS" -gt 0 ] || exit 0
CHANGED_PATH_LABEL=paths
[ "$CHANGED_PATHS" -eq 1 ] && CHANGED_PATH_LABEL=path

CONTEXT="[writer-advisory] Worktree '$WORKTREE' has $CHANGED_PATHS uncommitted $CHANGED_PATH_LABEL after writer '$ROLE' returned (changes may predate the writer). Review the diff; commit per this project's policy, then run node scripts/cli-dispatch/verify-handoff.js --require-committed."
emit_additional_context "PostToolUse" "$CONTEXT"
exit 0
