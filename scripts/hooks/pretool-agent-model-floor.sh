#!/usr/bin/env bash
# pretool-agent-model-floor.sh — refuse a floored role dispatched on a model outside its allowed set.
#
# Cost: one payload parse; this hook has a five-second PreToolUse timeout.
# Fails open: any payload it cannot read passes. A cost and quality guard, not a security boundary.
# The prose floor in rules/model-economics.md still serves minimal profile and hosts without
# PreToolUse Agent matching.

set -o pipefail

# Floored roles: one owner. tests/pretool-agent-model-floor.test.js checks it against the tier map.
FLOORED_ROLES="fast-worker qa-executor smoke-tester"
ALLOWED_MODELS="sonnet opus fable"

_HOOK_DIR="$(cd "$(dirname "$0")" 2>/dev/null && pwd -P)" || exit 0
. "$_HOOK_DIR/_lib/session-env.sh"
. "$_HOOK_DIR/_lib/payload.sh"

PAYLOAD="$(dhpk_read_payload)"
MODEL="$(extract_tool_input model "$PAYLOAD")"
[ -n "$MODEL" ] || exit 0
ROLE="$(extract_tool_input subagent_type "$PAYLOAD")"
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
