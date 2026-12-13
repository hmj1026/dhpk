#!/usr/bin/env bash
# pre-commit-python-validation.sh — Python module check core and PreToolUse Bash hook.
#
# Entry points: the PreToolUse wrapper keeps reading Claude's payload, while
# `dhpk check python` calls `py_check_files` with paths from git directly.
#
# Intercepts `git commit*` commands. When the staged diff includes any
# non-vendor `.py` file, runs (per owning project dir, in order):
#
#   1. ruff check          on the staged set
#   2. ruff format --check  on the staged set
#   3. pyright | mypy       project-wide (only when python_typechecker != none)
#
# Any failure exits 2 (Claude Code rejects the bash call). Each tool is silently
# skipped when it is not invokable (no uv/ruff/pyright) — never blocks a project
# that hasn't adopted that tier yet.
#
# Skip mechanisms (priority order):
#   1. Commit message includes `[skip-python-lint]` — emergency hotfix bypass.
#   2. No candidate .py files outside vendor/.venv (plain commits use staged
#      files; non-plain commits also include tracked worktree changes and
#      untracked files). Files created by earlier command segments are not
#      visible at PreToolUse time.
#   3. No resolvable python project dir (no pyproject.toml) — nothing to run.
#
# Overrides accept either plain names or the legacy CLAUDE_PLUGIN_OPTION_ names:
# PYTHON_RUNNER, RUFF_BIN, PYTHON_TYPECHECKER, PYRIGHT_BIN, MYPY_BIN,
# PYTHON_PROJECT_ROOTS.

set -o pipefail

HOOK_DIR="$(cd -P "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$HOOK_DIR/../../../scripts/hooks/_lib/payload.sh"
. "$HOOK_DIR/../../../scripts/hooks/_lib/command-inspect.sh"
. "$HOOK_DIR/../../../scripts/hooks/_lib/portable-timeout.sh"
. "$HOOK_DIR/_lib/python-env.sh"

py_check_files() {
local ROOT="$1"
shift

# Keep non-vendor .py paths as argv items; names are never joined into a command.
staged_py=()
for f in "$@"; do
    [ -z "$f" ] && continue
    case "$f" in *.py) ;; *) continue ;; esac
    case "$f" in vendor/*|*/vendor/*|.venv/*|*/.venv/*|*/site-packages/*) continue ;; esac
    staged_py+=("$ROOT/$f")
done

[ "${#staged_py[@]}" -eq 0 ] && return 0

# The old prefix remains authoritative when both spellings are present.
if [ -z "${CLAUDE_PLUGIN_OPTION_PYTHON_RUNNER+x}" ]; then
    CLAUDE_PLUGIN_OPTION_PYTHON_RUNNER="${PYTHON_RUNNER-uv run}"
fi
export CLAUDE_PLUGIN_OPTION_PYTHON_RUNNER
CLAUDE_PLUGIN_OPTION_PYTHON_PROJECT_ROOTS="${CLAUDE_PLUGIN_OPTION_PYTHON_PROJECT_ROOTS:-${PYTHON_PROJECT_ROOTS:-}}"
export CLAUDE_PLUGIN_OPTION_PYTHON_PROJECT_ROOTS

RUFF_BIN="${CLAUDE_PLUGIN_OPTION_RUFF_BIN:-${RUFF_BIN:-ruff}}"
PREFIX="$(py_runner_prefix)"
prefix_rc=$?
if [ "$prefix_rc" -eq 2 ]; then
    echo "[pre-commit-py] FAIL: PYTHON_RUNNER contains shell syntax and was not executed." >&2
    return 2
fi
TC="${CLAUDE_PLUGIN_OPTION_PYTHON_TYPECHECKER:-${PYTHON_TYPECHECKER:-pyright}}"
RUFF_TIMEOUT_SECS=60
TYPECHECK_TIMEOUT_SECS=120

# Group by the full project directory. A comma or space in that path is data.
pdirs=()
for f in "${staged_py[@]}"; do
    pdir="$(py_project_dir "$f" "$ROOT")"
    [ -n "$pdir" ] || continue
    seen=0
    for existing in "${pdirs[@]}"; do
        [ "$existing" = "$pdir" ] && seen=1 && break
    done
    [ "$seen" -eq 0 ] && pdirs+=("$pdir")
done
[ "${#pdirs[@]}" -gt 0 ] && echo "[pre-commit-py] ${#staged_py[@]} staged .py file(s) detected; running checks..." >&2

# run_tool <project_dir> <tool_bin> <timeout_secs> <argv...>
#   Each path and runner word is one argument. The deadline helper owns the
#   clock; a missing deadline mechanism returns 125 and does not start the tool.
run_tool() {
    local pdir="$1" tool="$2" tsec="$3"
    shift 3
    local -a cmd
    cmd=()
    if [ -n "$PREFIX" ]; then
        py_runner_words "$PREFIX" || return 2
        cmd+=("${PY_RUNNER_WORDS[@]}")
    fi
    cmd+=("$tool" "$@")
    ( cd "$pdir" && run_with_timeout "$tsec" "${cmd[@]}" ) >&2
}

status=0
incomplete=0
for pdir in "${pdirs[@]}"; do
    files=()
    for f in "${staged_py[@]}"; do
        [ "$(py_project_dir "$f" "$ROOT")" = "$pdir" ] && files+=("$f")
    done
    [ "${#files[@]}" -eq 0 ] && continue

    # 1 + 2. ruff check + format --check. ruff exit codes: 0 = clean, 1 = findings
    # (block the commit), >=2 = internal/config error (WARN only — a broken
    # pyproject.toml or corrupt venv must not masquerade as a lint failure).
    py_tool_ok "$pdir" "$PREFIX" "$RUFF_BIN"
    probe=$?
    if [ "$probe" -eq 125 ]; then
        echo "[pre-commit-py] FAIL: deadline unavailable; ruff was not started." >&2
        status=2
    elif [ "$probe" -eq 124 ]; then
        echo "[pre-commit-py] FAIL: ruff version probe timed out after ${PY_TOOL_PROBE_SECS}s (possible hang)." >&2
        status=2
    elif [ "$probe" -ne 0 ]; then
        echo "[pre-commit-py] WARN: ruff not invokable under ${pdir#$ROOT/} (runner='${PREFIX:-PATH}') — style gate skipped" >&2
        dhpk_check_incomplete=1
        incomplete=1
    else
        run_tool "$pdir" "$RUFF_BIN" "$RUFF_TIMEOUT_SECS" check "${files[@]}"; rc=$?
        if [ "$rc" -eq 1 ]; then
            echo "[pre-commit-py] FAIL: ruff check found issues. Run 'ruff check --fix', or add '[skip-python-lint]' to commit msg." >&2
            status=2
        elif [ "$rc" -eq 124 ]; then
            echo "[pre-commit-py] FAIL: ruff check timed out after ${RUFF_TIMEOUT_SECS}s (possible hang). Investigate or add '[skip-python-lint]'." >&2
            status=2
        elif [ "$rc" -eq 125 ]; then
            echo "[pre-commit-py] FAIL: deadline unavailable; ruff check was not started." >&2
            status=2
        elif [ "$rc" -ge 2 ]; then
            echo "[pre-commit-py] WARN: ruff check exited $rc (internal/config error) — not blocking; fix your ruff config." >&2
            incomplete=1
        fi
        run_tool "$pdir" "$RUFF_BIN" "$RUFF_TIMEOUT_SECS" format --check "${files[@]}"; rc=$?
        if [ "$rc" -eq 1 ]; then
            echo "[pre-commit-py] FAIL: ruff format --check failed. Run 'ruff format .' or add '[skip-python-lint]'." >&2
            status=2
        elif [ "$rc" -eq 124 ]; then
            echo "[pre-commit-py] FAIL: ruff format --check timed out after ${RUFF_TIMEOUT_SECS}s (possible hang). Investigate or add '[skip-python-lint]'." >&2
            status=2
        elif [ "$rc" -eq 125 ]; then
            echo "[pre-commit-py] FAIL: deadline unavailable; ruff format was not started." >&2
            status=2
        elif [ "$rc" -ge 2 ]; then
            echo "[pre-commit-py] WARN: ruff format exited $rc (internal/config error) — not blocking." >&2
            incomplete=1
        fi
    fi

    # 3. type checker (project-wide)
    if [ "$TC" != "none" ]; then
        case "$TC" in
            pyright) tcbin="${CLAUDE_PLUGIN_OPTION_PYRIGHT_BIN:-${PYRIGHT_BIN:-pyright}}" ;;
            mypy)    tcbin="${CLAUDE_PLUGIN_OPTION_MYPY_BIN:-${MYPY_BIN:-mypy}}" ;;
            *)       tcbin="" ;;
        esac
        if [ -n "$tcbin" ]; then
        py_tool_ok "$pdir" "$PREFIX" "$tcbin"
        probe=$?
        if [ "$probe" -eq 125 ]; then
            echo "[pre-commit-py] FAIL: deadline unavailable; $TC was not started." >&2
            status=2
        elif [ "$probe" -eq 124 ]; then
            echo "[pre-commit-py] FAIL: $TC version probe timed out after ${PY_TOOL_PROBE_SECS}s (possible hang)." >&2
            status=2
        elif [ "$probe" -ne 0 ]; then
            echo "[pre-commit-py] WARN: $TC not invokable — type check skipped" >&2
            dhpk_check_incomplete=1
            incomplete=1
        else
            run_tool "$pdir" "$tcbin" "$TYPECHECK_TIMEOUT_SECS" .; rc=$?
            if [ "$rc" -eq 124 ]; then
                echo "[pre-commit-py] FAIL: $TC timed out after ${TYPECHECK_TIMEOUT_SECS}s (possible hang). Investigate or add '[skip-python-lint]'." >&2
                status=2
            elif [ "$rc" -eq 125 ]; then
                echo "[pre-commit-py] FAIL: deadline unavailable; $TC was not started." >&2
                status=2
            elif [ "$rc" -ne 0 ]; then
                echo "[pre-commit-py] FAIL: $TC reported type errors. Fix them or add '[skip-python-lint]'." >&2
                status=2
            fi
        fi
        fi
    fi
done

if [ "$status" -eq 0 ] && [ "$incomplete" -eq 0 ]; then
    echo "[pre-commit-py] OK: all configured checks passed" >&2
elif [ "$status" -eq 0 ]; then
    echo "[pre-commit-py] WARN: configured checks were skipped or reported an internal error; not recorded as a pass" >&2
fi
return "$status"
}

pretooluse_main() {
    local stdin_data cmd commit_rc=0 py_status=0 ROOT
    local -a files=()
    stdin_data="$(cat 2>/dev/null || true)"
    [ -z "$stdin_data" ] && return 0

    cmd="$(extract_tool_input command "$stdin_data")"
    [ -z "$cmd" ] && return 0

    dhpk_inspect_command "$cmd"
    dhpk_load_commit_roots '[skip-python-lint]' 'pre-commit-py' || commit_rc=$?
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
        py_check_files "$ROOT" "${files[@]}" || py_status=$?
    done
    return "$py_status"
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
    pretooluse_main
    exit $?
fi
