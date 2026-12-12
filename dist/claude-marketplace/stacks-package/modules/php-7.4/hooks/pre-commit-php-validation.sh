#!/usr/bin/env bash
# pre-commit-php-validation.sh — PHP module check core and PreToolUse Bash hook.
#
# Entry points: the PreToolUse wrapper keeps reading Claude's payload, while
# `dhpk check php-7.4` calls `php_check_files` with paths from git directly.
#
# Intercepts `git commit*` commands. When the staged diff includes any
# non-vendor `.php` file, runs (in order):
#
#   1. vendor/bin/php-cs-fixer fix --dry-run on the staged set
#   2. vendor/bin/phpstan analyse        (only if phpstan.neon[.dist] present)
#   3. vendor/bin/psalm                  (only if psalm.xml[.dist] present)
#
# Any failure exits 2 (Claude Code rejects the bash call). Each tool is
# silently skipped when its binary OR its config file is missing — never
# blocks a project that hasn't adopted that tier yet.
#
# Skip mechanisms (in priority order):
#   1. Commit message includes `[skip-php-lint]` — emergency hotfix bypass.
#   2. No candidate .php files outside vendor/ (plain commits use staged
#      files; non-plain commits also include tracked worktree changes and
#      untracked files). Files created by earlier command segments are not
#      visible at PreToolUse time.
#   3. No php-cs-fixer config AND no phpstan AND no psalm — nothing to run.
#
# Binary overrides, accepted with or without the legacy CLAUDE_PLUGIN_OPTION_ prefix:
#   PHP_CS_FIXER_BIN  (default: vendor/bin/php-cs-fixer)
#   PHPSTAN_BIN       (default: vendor/bin/phpstan)
#   PSALM_BIN         (default: vendor/bin/psalm)

set -o pipefail

HOOK_DIR="$(cd -P "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$HOOK_DIR/../../../scripts/hooks/_lib/payload.sh"
. "$HOOK_DIR/../../../scripts/hooks/_lib/command-inspect.sh"
. "$HOOK_DIR/../../../scripts/hooks/_lib/portable-timeout.sh"

php_check_files() {
local ROOT="$1"
shift
cd "$ROOT" || return 0

# Keep non-vendor PHP paths as argv items, including names that begin with `-`.
staged_php=()
for f in "$@"; do
    [ -z "$f" ] && continue
    case "$f" in
        *.php) ;;
        *) continue ;;
    esac
    case "$f" in vendor/*|*/vendor/*) continue ;; esac
    staged_php+=("$f")
done

[ "${#staged_php[@]}" -eq 0 ] && return 0

# Resolve tool binaries (env override → vendor/bin → PATH).
resolve_bin() {
    local env_override="$1" vendor_path="$2" path_name="$3"
    if [ -n "$env_override" ]; then
        if [ -x "$env_override" ]; then printf '%s' "$env_override"; return 0; fi
        if command -v "$env_override" >/dev/null 2>&1; then command -v "$env_override"; return 0; fi
    fi
    if [ -x "$vendor_path" ]; then printf '%s' "$vendor_path"; return 0; fi
    if command -v "$path_name" >/dev/null 2>&1; then command -v "$path_name"; return 0; fi
    printf ''
}

cs_bin="$(resolve_bin "${CLAUDE_PLUGIN_OPTION_PHP_CS_FIXER_BIN:-${PHP_CS_FIXER_BIN:-}}" "vendor/bin/php-cs-fixer" "php-cs-fixer")"
phpstan_bin="$(resolve_bin "${CLAUDE_PLUGIN_OPTION_PHPSTAN_BIN:-${PHPSTAN_BIN:-}}" "vendor/bin/phpstan" "phpstan")"
psalm_bin="$(resolve_bin "${CLAUDE_PLUGIN_OPTION_PSALM_BIN:-${PSALM_BIN:-}}" "vendor/bin/psalm" "psalm")"

# Resolve config files (project must adopt a tool for that tool's gate to fire).
cs_cfg=""
for candidate in .php-cs-fixer.php .php-cs-fixer.dist.php; do
    [ -f "$candidate" ] && cs_cfg="$candidate" && break
done

phpstan_cfg=""
for candidate in phpstan.neon phpstan.neon.dist phpstan.dist.neon; do
    [ -f "$candidate" ] && phpstan_cfg="$candidate" && break
done

psalm_cfg=""
for candidate in psalm.xml psalm.xml.dist; do
    [ -f "$candidate" ] && psalm_cfg="$candidate" && break
done

# Nothing configured → silent exit.
if [ -z "$cs_cfg" ] && [ -z "$phpstan_cfg" ] && [ -z "$psalm_cfg" ]; then
    return 0
fi

echo "[pre-commit-php] ${#staged_php[@]} staged .php file(s) detected; running checks..." >&2

CS_FIXER_TIMEOUT_SECS=60
PHPSTAN_TIMEOUT_SECS=120
PSALM_TIMEOUT_SECS=240
php_incomplete=0

# --- 1. php-cs-fixer (style) ---
if [ -n "$cs_cfg" ] && [ -n "$cs_bin" ]; then
    run_with_timeout "$CS_FIXER_TIMEOUT_SECS" "$cs_bin" fix --dry-run --using-cache=no --no-interaction \
            --path-mode=intersection -- "${staged_php[@]}" >&2
    rc=$?
    if [ "$rc" -ne 0 ]; then
        if [ "$rc" -eq 124 ]; then
            echo "[pre-commit-php] FAIL: php-cs-fixer timed out after ${CS_FIXER_TIMEOUT_SECS}s (possible hang). Investigate or add '[skip-php-lint]' to commit msg." >&2
        elif [ "$rc" -eq 125 ]; then
            echo "[pre-commit-php] FAIL: deadline unavailable; php-cs-fixer was not started." >&2
        else
            echo "[pre-commit-php] FAIL: php-cs-fixer found style issues. Run 'php-cs-fixer fix' or add '[skip-php-lint]' to commit msg." >&2
        fi
        return 2
    fi
elif [ -n "$cs_cfg" ]; then
    echo "[pre-commit-php] WARN: $cs_cfg present but php-cs-fixer binary missing (run 'composer install')" >&2
    php_incomplete=1
fi

# --- 2. phpstan (static analysis) ---
if [ -n "$phpstan_cfg" ] && [ -n "$phpstan_bin" ]; then
    run_with_timeout "$PHPSTAN_TIMEOUT_SECS" "$phpstan_bin" analyse --no-interaction --no-progress \
            -c "$phpstan_cfg" -- "${staged_php[@]}" >&2
    rc=$?
    if [ "$rc" -ne 0 ]; then
        if [ "$rc" -eq 124 ]; then
            echo "[pre-commit-php] FAIL: phpstan analyse timed out after ${PHPSTAN_TIMEOUT_SECS}s (possible hang). Investigate or add '[skip-php-lint]' to commit msg." >&2
        elif [ "$rc" -eq 125 ]; then
            echo "[pre-commit-php] FAIL: deadline unavailable; phpstan was not started." >&2
        else
            echo "[pre-commit-php] FAIL: phpstan analyse failed. Fix errors or add '[skip-php-lint]' to commit msg." >&2
        fi
        return 2
    fi
elif [ -n "$phpstan_cfg" ]; then
    echo "[pre-commit-php] WARN: $phpstan_cfg present but phpstan binary missing (run 'composer install')" >&2
    php_incomplete=1
fi

# --- 3. psalm (static analysis) ---
# Psalm doesn't accept per-file paths cleanly with config; run on the full
# project. Cost is acceptable because psalm uses its own cache by default —
# the 240s ceiling is sized for a cold-cache run, not a typical warm one.
if [ -n "$psalm_cfg" ] && [ -n "$psalm_bin" ]; then
    run_with_timeout "$PSALM_TIMEOUT_SECS" "$psalm_bin" --no-progress --config="$psalm_cfg" >&2
    rc=$?
    if [ "$rc" -ne 0 ]; then
        if [ "$rc" -eq 124 ]; then
            echo "[pre-commit-php] FAIL: psalm timed out after ${PSALM_TIMEOUT_SECS}s (possible hang). Investigate or add '[skip-php-lint]' to commit msg." >&2
        elif [ "$rc" -eq 125 ]; then
            echo "[pre-commit-php] FAIL: deadline unavailable; psalm was not started." >&2
        else
            echo "[pre-commit-php] FAIL: psalm failed. Fix errors or add '[skip-php-lint]' to commit msg." >&2
        fi
        return 2
    fi
elif [ -n "$psalm_cfg" ]; then
    echo "[pre-commit-php] WARN: $psalm_cfg present but psalm binary missing (run 'composer install')" >&2
    php_incomplete=1
fi

if [ "$php_incomplete" -eq 0 ]; then
    echo "[pre-commit-php] OK: all configured checks passed" >&2
else
    echo "[pre-commit-php] WARN: configured checks were skipped; not recorded as a pass" >&2
    dhpk_check_incomplete=1
fi
return 0
}

pretooluse_main() {
    local stdin_data cmd commit_rc=0 php_status=0 ROOT
    local -a files=()
    stdin_data="$(cat 2>/dev/null || true)"
    [ -z "$stdin_data" ] && return 0

    cmd="$(extract_tool_input command "$stdin_data")"
    [ -z "$cmd" ] && return 0

    dhpk_inspect_command "$cmd"
    dhpk_load_commit_roots '[skip-php-lint]' 'pre-commit-php' || commit_rc=$?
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
        php_check_files "$ROOT" "${files[@]}" || php_status=$?
    done
    return "$php_status"
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
    pretooluse_main
    exit $?
fi
