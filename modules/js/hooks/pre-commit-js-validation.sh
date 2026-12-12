#!/usr/bin/env bash
# pre-commit-js-validation.sh — JS module check core and PreToolUse Bash hook.
#
# Entry points: the PreToolUse wrapper keeps reading Claude's payload, while
# `dhpk check js` calls `js_check_files` with paths from git directly.
#
# Intercepts `git commit*` commands. When the staged diff includes JS/TS
# files under a configured frontend root, runs `npm run <lint>` and
# `npm run <typecheck>` (script names overridable via userConfig). Failure
# exits 2 (Claude Code rejects the command). The same gate ideally runs in
# CI too; this hook brings the gate forward to commit-time.
#
# Skip mechanisms (in priority order):
#   1. Commit message includes `[skip-js-lint]` (emergency hotfix; needs
#      reviewer justification).
#   2. No candidate JS/TS files (plain commits use staged files; non-plain
#      commits also include tracked worktree changes and untracked files).
#      Files created by earlier command segments are not visible at PreToolUse time.
#   3. `node_modules/` missing (fail-soft warning; user hasn't run `npm i`).
#
# Timeouts: lint 90s / typecheck 120s (project-wide npm scripts) — a timeout
# is a FAIL like any other, same '[skip-js-lint]' hatch applies.
#
# Script names (defaults in parens), accepted with or without the legacy
# CLAUDE_PLUGIN_OPTION_ prefix:
#   JS_LINT_SCRIPT       ("lint")
#   JS_TYPECHECK_SCRIPT  ("typecheck")

set -o pipefail

HOOK_DIR="$(cd -P "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$HOOK_DIR/../../../scripts/hooks/_lib/payload.sh"
. "$HOOK_DIR/../../../scripts/hooks/_lib/command-inspect.sh"
. "$HOOK_DIR/../../../scripts/hooks/_lib/portable-timeout.sh"
. "$HOOK_DIR/_lib/js-tier-detect.sh"

js_check_files() {
local ROOT="$1"
shift
cd "$ROOT" || return 0

# JS tier settings accept the plain names as well as their legacy plugin names.
CLAUDE_PLUGIN_OPTION_JS_FRONTEND_ROOTS="${CLAUDE_PLUGIN_OPTION_JS_FRONTEND_ROOTS:-${JS_FRONTEND_ROOTS:-}}"
CLAUDE_PLUGIN_OPTION_JS_CORE_FILES="${CLAUDE_PLUGIN_OPTION_JS_CORE_FILES:-${JS_CORE_FILES:-}}"
CLAUDE_PLUGIN_OPTION_JS_VENDOR_GLOBS="${CLAUDE_PLUGIN_OPTION_JS_VENDOR_GLOBS:-${JS_VENDOR_GLOBS:-}}"
export CLAUDE_PLUGIN_OPTION_JS_FRONTEND_ROOTS CLAUDE_PLUGIN_OPTION_JS_CORE_FILES CLAUDE_PLUGIN_OPTION_JS_VENDOR_GLOBS

# Only frontend-tier paths open the gate. Each path remains one argv item.
staged_js=()
for f in "$@"; do
    [ -z "$f" ] && continue
    case "$f" in *.js|*.ts|*.jsx|*.tsx|*.mjs|*.cjs|*.vue|*.svelte) ;; *) continue ;; esac
    detect_js_tier "$f"
    if [ "$JS_TIER" = "frontend" ]; then
        staged_js+=("$f")
    fi
done

[ "${#staged_js[@]}" -eq 0 ] && return 0

if [ ! -d node_modules ]; then
    dhpk_check_incomplete=1
    echo "[pre-commit-js] WARN: node_modules missing; skipping lint+typecheck (run 'npm i' to enable gate)" >&2
    return 0
fi

lint_script="${CLAUDE_PLUGIN_OPTION_JS_LINT_SCRIPT:-${JS_LINT_SCRIPT:-lint}}"
typecheck_script="${CLAUDE_PLUGIN_OPTION_JS_TYPECHECK_SCRIPT:-${JS_TYPECHECK_SCRIPT:-typecheck}}"

LINT_TIMEOUT_SECS=90
TYPECHECK_TIMEOUT_SECS=120

echo "[pre-commit-js] staged JS detected; running npm run $lint_script + $typecheck_script..." >&2

run_with_timeout "$LINT_TIMEOUT_SECS" npm run --silent "$lint_script" >&2
rc=$?
if [ "$rc" -ne 0 ]; then
    if [ "$rc" -eq 124 ]; then
        echo "[pre-commit-js] FAIL: npm run $lint_script timed out after ${LINT_TIMEOUT_SECS}s (possible hang). Investigate or add '[skip-js-lint]' to commit msg." >&2
    elif [ "$rc" -eq 125 ]; then
        echo "[pre-commit-js] FAIL: deadline unavailable; npm run $lint_script was not started." >&2
    else
        echo "[pre-commit-js] FAIL: npm run $lint_script failed. Fix errors or add '[skip-js-lint]' to commit msg." >&2
    fi
    return 2
fi

run_with_timeout "$TYPECHECK_TIMEOUT_SECS" npm run --silent "$typecheck_script" >&2
rc=$?
if [ "$rc" -ne 0 ]; then
    if [ "$rc" -eq 124 ]; then
        echo "[pre-commit-js] FAIL: npm run $typecheck_script timed out after ${TYPECHECK_TIMEOUT_SECS}s (possible hang). Investigate or add '[skip-js-lint]' to commit msg." >&2
    elif [ "$rc" -eq 125 ]; then
        echo "[pre-commit-js] FAIL: deadline unavailable; npm run $typecheck_script was not started." >&2
    else
        echo "[pre-commit-js] FAIL: npm run $typecheck_script failed. Fix errors or add '[skip-js-lint]' to commit msg." >&2
    fi
    return 2
fi

echo "[pre-commit-js] OK: $lint_script + $typecheck_script passed" >&2
return 0
}

pretooluse_main() {
    local stdin_data cmd commit_rc=0 js_status=0 ROOT
    local -a files=()
    stdin_data="$(cat 2>/dev/null || true)"
    [ -z "$stdin_data" ] && return 0

    cmd="$(extract_tool_input command "$stdin_data")"
    [ -z "$cmd" ] && return 0

    dhpk_inspect_command "$cmd"
    dhpk_load_commit_roots '[skip-js-lint]' 'pre-commit-js' || commit_rc=$?
    case "$commit_rc" in
        0) ;;
        1) return 0 ;;
        *) return 2 ;;
    esac

    for ROOT in "${DHPK_COMMIT_ROOTS[@]}"; do
        files=()
        while IFS= read -r -d '' f; do
            [ -n "$f" ] && files+=("$f")
        done < <(dhpk_commit_candidate_files "$ROOT")
        js_check_files "$ROOT" "${files[@]}" || js_status=$?
    done
    return "$js_status"
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
    pretooluse_main
    exit $?
fi
