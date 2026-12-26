#!/usr/bin/env bash
# statusline.sh — dhpk plugin statusline (project-side)
#
# This script is NOT wired automatically (Claude Code plugin spec has no
# statusline component). Projects opt in by adding to their settings.json:
#   "statusLine": {
#     "type": "command",
#     "command": "bash ${CLAUDE_PLUGIN_ROOT}/com.anthropic.claude-code/scripts/statusline/statusline.sh"
#   }
#
# Output: prepends a dhpk line, then calls the global ~/.claude/statusline.sh
# (with cwd removed so it skips its own git section).

set -o pipefail

. "$(dirname "$0")/../hooks/_lib/payload.sh"
. "$(dirname "$0")/../hooks/_lib/runtime-config.sh"

input="$(cat 2>/dev/null || true)"

# Global statusline (rich: model, tokens, effort, rate limit).
base_line=""
if [ -x "$HOME/.claude/statusline.sh" ]; then
    # Normalize the payload before handing it to the global statusline:
    #   - strip .cwd so the global script skips its own git/dir section
    #   - for 1M-context models (model id carries a "[1m]" suffix, e.g.
    #     "claude-opus-4-8[1m]"), set context_window_size=1000000 so the global
    #     script computes its usage percentage against the real ceiling instead
    #     of its 200000 default — otherwise ~192k tokens reads as 96%, not ~19%.
    if command -v jq >/dev/null 2>&1; then
        base_line="$(printf '%s' "$input" | jq -c '
            del(.cwd)
            | if ((.model.id // "") | test("\\[1m\\]"))
              then .context_window.context_window_size = 1000000
              else .
              end
          ' 2>/dev/null | bash "$HOME/.claude/statusline.sh" 2>/dev/null)"
    elif command -v python3 >/dev/null 2>&1; then
        base_line="$(printf '%s' "$input" | python3 -I -S -c '
import sys, json
raw = sys.stdin.read()
try:
    d = json.loads(raw)
    d.pop("cwd", None)
    if "[1m]" in ((d.get("model") or {}).get("id") or ""):
        if not isinstance(d.get("context_window"), dict):
            d["context_window"] = {}
        d["context_window"]["context_window_size"] = 1000000
    sys.stdout.write(json.dumps(d))
except Exception:
    sys.stdout.write(raw)
' 2>/dev/null | bash "$HOME/.claude/statusline.sh" 2>/dev/null)"
    else
        base_line="$(printf '%s' "$input" | bash "$HOME/.claude/statusline.sh" 2>/dev/null)"
    fi
fi

PROFILE="$(dhpk_config_profile)"

BRANCH="(detached)"
STAGED=0
MODIFIED=0
if _status="$(LC_ALL=C GIT_OPTIONAL_LOCKS=0 git status --porcelain=v1 --branch --untracked-files=no 2>/dev/null)"; then
    while IFS= read -r _line; do
        case "${_line:0:2}" in
            '##')
                _head="${_line#\#\# }"
                _head="${_head#No commits yet on }"
                _head="${_head#Initial commit on }"
                if [ "$_head" != "HEAD (no branch)" ]; then
                    BRANCH="${_head%%...*}"
                fi
                ;;
            ''|'??'|'!!') ;;
            AU|UD|AA|UU)
                STAGED=$((STAGED + 1))
                MODIFIED=$((MODIFIED + 2))
                ;;
            *)
                [ "${_line:0:1}" = ' ' ] || STAGED=$((STAGED + 1))
                [ "${_line:1:1}" = ' ' ] || MODIFIED=$((MODIFIED + 1))
                ;;
        esac
    done <<< "$_status"
fi

# Docker (only if containers configured).
DOCKER_STR=""
if [ -n "${CLAUDE_PLUGIN_OPTION_DOCKER_CONTAINERS:-}" ] && command -v docker >/dev/null 2>&1; then
    NAMES="$(docker ps --format '{{.Names}}' 2>/dev/null || true)"
    IFS=',' read -r -a _containers <<< "${CLAUDE_PLUGIN_OPTION_DOCKER_CONTAINERS}"
    _ok=0
    _total=0
    for _c in "${_containers[@]}"; do
        _c="${_c#"${_c%%[![:space:]]*}"}"
        _c="${_c%"${_c##*[![:space:]]}"}"
        [ -z "$_c" ] && continue
        _total=$((_total + 1))
        case $'\n'"$NAMES"$'\n' in
            *$'\n'"$_c"$'\n'*) _ok=$((_ok + 1)) ;;
        esac
    done
    if [ "$_total" -gt 0 ]; then
        if [ "$_ok" -eq "$_total" ]; then
            DOCKER_STR=" | docker:ok"
        elif [ "$_ok" -eq 0 ]; then
            DOCKER_STR=" | docker:down"
        else
            DOCKER_STR=" | docker:${_ok}/${_total}"
        fi
    fi
fi

# Modules.
MODULES_STR=""
if [ -n "${DHPK_ACTIVE_MODULES:-}" ]; then
    MODULES_STR=" | mod=${DHPK_ACTIVE_MODULES}"
fi

prefix="[$BRANCH] +$STAGED ~$MODIFIED${DOCKER_STR} | profile=${PROFILE}${MODULES_STR}"
if [ -n "$base_line" ]; then
    printf '%s\n%s' "$prefix" "$base_line"
else
    printf '%s' "$prefix"
fi
