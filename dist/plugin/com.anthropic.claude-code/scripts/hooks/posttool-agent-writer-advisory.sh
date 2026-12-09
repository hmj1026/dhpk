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

PAYLOAD="$(dhpk_read_payload)"
WORKTREE="$(extract_top_field cwd "$PAYLOAD")"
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

CONTEXT="[writer-advisory] Writer '$ROLE' returned with $CHANGED_PATHS uncommitted $CHANGED_PATH_LABEL in '$WORKTREE'. Review the diff; commit per this project's policy, then run node scripts/cli-dispatch/verify-handoff.js --require-committed."
emit_additional_context "PostToolUse" "$CONTEXT"
exit 0
