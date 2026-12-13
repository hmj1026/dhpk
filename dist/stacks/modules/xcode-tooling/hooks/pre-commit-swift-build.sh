#!/usr/bin/env bash
# pre-commit-swift-build.sh — xcode-tooling module check core and PreToolUse Bash hook.
#
# Entry points: the PreToolUse wrapper keeps reading Claude's payload, while
# `dhpk check xcode-tooling` calls `swift_check_files` with paths from git directly.
#
# Intercepts `git commit*`. When the staged diff includes .swift files, runs a
# build (and tests unless skipped) so a broken build can't be committed. Failure
# exits 2 (Claude Code rejects the command). Mirrors the same gate that should
# run in CI.
#
# Skip mechanisms (priority order):
#   1. Commit message includes `[skip-swift-build]` (emergency; needs justification).
#      The marker reads only `-m` / `--message` values; `-F` / `--file` is not inspected.
#   2. No candidate .swift files (plain commits use staged files; non-plain
#      commits also include tracked worktree changes and untracked files).
#      Files created by earlier command segments are not visible at PreToolUse time.
#   3. A configured Pass Receipt matches the staged tree, the command is a plain commit, and no tracked file has an unstaged change.
#   4. Neither xcodebuild nor swift available, or no buildable unit found
#      (fail-soft: warn + exit 0 — never break a machine without the toolchain).
#
# Destination handling: the *build* step uses a device-name-free
# `generic/platform=iOS Simulator`, so it never breaks when a named default
# simulator (e.g. "iPhone 16") is missing on a newer Xcode. The *test* step needs
# a real simulator; it uses the configured destination, and auto-falls back to the
# first available iOS simulator when that one isn't installed (warn + skip tests if
# none exist — the build already gated the commit).
#
# Config is accepted with or without the legacy CLAUDE_PLUGIN_OPTION_ prefix:
#   XCODE_SCHEME ("")  empty → xcodebuild path skipped (no guessing)
#   XCODE_DESTINATION ("")  test destination; empty → auto-pick an available simulator
#   SWIFT_BUILD_SKIP_TESTS ("false") build only, no tests
#   SWIFT_TEST_ONLY ("")  comma-separated test identifiers to run
#   SWIFT_TEST_SKIP ("")  comma-separated test identifiers to skip
#   SWIFT_BUILD_RECEIPT ("")  consumer Pass Receipt JSON path; relative to commit root
#   SWIFT_BUILD_TIMEOUT_SECS ("360")  build phase ceiling (xcodebuild build / swift build)
#   SWIFT_TEST_TIMEOUT_SECS ("480")  test phase ceiling (xcodebuild test / swift test)

set -o pipefail

HOOK_DIR="$(cd -P "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$HOOK_DIR/../../../scripts/hooks/_lib/payload.sh"
. "$HOOK_DIR/../../../scripts/hooks/_lib/command-inspect.sh"
. "$HOOK_DIR/../../../scripts/hooks/_lib/portable-timeout.sh"

swift_check_files() {
local ROOT="$1"
shift
cd "$ROOT" || return 0

# NUL records from git are split by the caller; each argv path remains intact.
has_swift=0
for f in "$@"; do
    [ -z "$f" ] && continue
    case "$f" in *.swift) has_swift=1; break ;; esac
done
[ "$has_swift" -eq 1 ] || return 0
. "$HOOK_DIR/../../../scripts/hooks/_lib/load-project-config.sh"

SCHEME="${CLAUDE_PLUGIN_OPTION_XCODE_SCHEME:-${XCODE_SCHEME:-}}"
DEST="${CLAUDE_PLUGIN_OPTION_XCODE_DESTINATION:-${XCODE_DESTINATION:-}}"          # test destination (named sim); empty → auto-pick
BUILD_DEST="generic/platform=iOS Simulator"                 # build needs no booted device → never goes stale
SKIP_TESTS="${CLAUDE_PLUGIN_OPTION_SWIFT_BUILD_SKIP_TESTS:-${SWIFT_BUILD_SKIP_TESTS:-false}}"
TEST_ONLY="${CLAUDE_PLUGIN_OPTION_SWIFT_TEST_ONLY:-${SWIFT_TEST_ONLY:-}}"
TEST_SKIP="${CLAUDE_PLUGIN_OPTION_SWIFT_TEST_SKIP:-${SWIFT_TEST_SKIP:-}}"
BUILD_TIMEOUT_SECS="${CLAUDE_PLUGIN_OPTION_SWIFT_BUILD_TIMEOUT_SECS:-${SWIFT_BUILD_TIMEOUT_SECS:-360}}"
TEST_TIMEOUT_SECS="${CLAUDE_PLUGIN_OPTION_SWIFT_TEST_TIMEOUT_SECS:-${SWIFT_TEST_TIMEOUT_SECS:-480}}"
SWIFT_BUILD_RECEIPT="${CLAUDE_PLUGIN_OPTION_SWIFT_BUILD_RECEIPT:-${SWIFT_BUILD_RECEIPT:-}}"

validate_test_targets() {
    local value="$1"
    local option="$2"
    if [ -z "$value" ]; then
        return 0
    fi
    if [[ ! "$value" =~ ^[A-Za-z0-9_./-]+(,[A-Za-z0-9_./-]+)*$ ]] || [[ "$value" == -* || "$value" == *,-* ]]; then
        echo "[pre-commit-swift] FAIL: invalid $option; use comma-separated identifiers with letters, digits, _, ., /, or -, and do not start an identifier with -" >&2
        return 1
    fi
}

if ! validate_test_targets "$TEST_ONLY" swift_test_only || ! validate_test_targets "$TEST_SKIP" swift_test_skip; then
    return 2
fi

local -a XCODE_TEST_FILTER_ARGS=()
local -a SWIFT_TEST_FILTER_ARGS=()
local -a test_targets=()
local test_target
if [ -n "$TEST_ONLY" ]; then
    IFS=, read -r -a test_targets <<< "$TEST_ONLY"
    for test_target in "${test_targets[@]}"; do
        XCODE_TEST_FILTER_ARGS+=("-only-testing:$test_target")
        SWIFT_TEST_FILTER_ARGS+=(--filter "$test_target")
    done
fi
if [ -n "$TEST_SKIP" ]; then
    test_targets=()
    IFS=, read -r -a test_targets <<< "$TEST_SKIP"
    for test_target in "${test_targets[@]}"; do
        XCODE_TEST_FILTER_ARGS+=("-skip-testing:$test_target")
        SWIFT_TEST_FILTER_ARGS+=(--skip "$test_target")
    done
fi

RECEIPT_FAIL_HINT=""
if [ -n "$SWIFT_BUILD_RECEIPT" ]; then
    RECEIPT_FAIL_HINT=" [skip-swift-build] is read only from -m / --message."
    receipt_result="malformed"
    if command -v python3 >/dev/null 2>&1; then
        if ! IFS= read -r receipt_result < <(python3 -I -S - "$SWIFT_BUILD_RECEIPT" 2>/dev/null <<'PY'
import json
import subprocess
import sys

try:
    with open(sys.argv[1], encoding="utf-8") as stream:
        receipt = json.load(stream)
except FileNotFoundError:
    print("missing")
except (OSError, UnicodeError, json.JSONDecodeError):
    print("malformed")
else:
    if (
        not isinstance(receipt, dict)
        or receipt.get("schema") != "dhpk.swift-build-receipt.v1"
        or not isinstance(receipt.get("tree"), str)
    ):
        print("malformed")
    elif receipt.get("verdict") != "PASS":
        print("verdict")
    else:
        try:
            tree_result = subprocess.run(
                ["git", "write-tree"],
                capture_output=True,
                text=True,
                check=False,
            )
        except OSError:
            print("unmerged")
        else:
            if tree_result.returncode != 0:
                print("unmerged")
            elif receipt["tree"] != tree_result.stdout.rstrip("\n"):
                print("tree-mismatch")
            else:
                print("match")
PY
        ); then
            receipt_result="malformed"
        fi
    fi

    # A matching tree is trusted only when the commit records the index as it is now.
    if [ "$receipt_result" = "match" ]; then
        if ! dhpk_commit_is_plain 2>/dev/null; then
            receipt_result="not-plain-commit"
        elif ! git -C "$ROOT" diff --quiet 2>/dev/null; then
            receipt_result="unstaged"
        fi
    fi

    case "$receipt_result" in
        match)
            echo "[pre-commit-swift] SKIPPED (receipt $SWIFT_BUILD_RECEIPT)" >&2
            return 0
            ;;
        missing|verdict|tree-mismatch|unmerged|not-plain-commit|unstaged)
            echo "[pre-commit-swift] receipt not used ($receipt_result): $SWIFT_BUILD_RECEIPT" >&2
            ;;
        *)
            echo "[pre-commit-swift] receipt not used (malformed): $SWIFT_BUILD_RECEIPT" >&2
            ;;
    esac
fi

# Emit `platform=iOS Simulator,name=<first available iPhone sim>`, or nothing.
first_available_ios_sim() {
    local name
    name="$(xcrun simctl list devices available 2>/dev/null \
        | grep -E '^[[:space:]]+iPhone ' \
        | head -1 \
        | sed -E 's/^[[:space:]]+//; s/ \([0-9A-Fa-f]{8}-([0-9A-Fa-f]{4}-){3}[0-9A-Fa-f]{12}\).*$//')"
    [ -n "$name" ] && printf 'platform=iOS Simulator,name=%s' "$name"
}

# True when a `…,name=X` destination names an installed simulator.
destination_available() {
    case "$1" in
        *name=*) ;;
        *) return 1 ;;
    esac
    local want="${1##*name=}"; want="${want%%,*}"
    # Escape ERE metacharacters — device names contain parens, e.g. "iPhone SE (3rd generation)".
    local escaped; escaped="$(printf '%s' "$want" | sed 's/[][\.*^$(){}+?|]/\\&/g')"
    grep -qE "^[[:space:]]+${escaped} \(" < <(xcrun simctl list devices available 2>/dev/null)
}

# Decide build unit: prefer xcodebuild when an Xcode project/workspace + scheme
# exist; else SwiftPM when a Package.swift is present.
has_xcode_project=0
ls "$ROOT"/*.xcworkspace >/dev/null 2>&1 && has_xcode_project=1
ls "$ROOT"/*.xcodeproj  >/dev/null 2>&1 && has_xcode_project=1

if command -v xcodebuild >/dev/null 2>&1 && [ "$has_xcode_project" -eq 1 ]; then
    if [ -z "$SCHEME" ]; then
        echo "[pre-commit-swift] WARN: xcode project present but xcode_scheme unset; skipping build gate (set pluginConfigs.dhpk@dhpk.options.xcode_scheme to enable)" >&2
        return 0
    fi
    echo "[pre-commit-swift] staged .swift detected; xcodebuild build (scheme=$SCHEME, dest=$BUILD_DEST)..." >&2
    run_with_timeout "$BUILD_TIMEOUT_SECS" xcodebuild build -scheme "$SCHEME" -destination "$BUILD_DEST" -quiet >&2
    rc=$?
    if [ "$rc" -ne 0 ]; then
        if [ "$rc" -eq 124 ]; then
            echo "[pre-commit-swift] FAIL: xcodebuild build timed out after ${BUILD_TIMEOUT_SECS}s (possible hang — stuck code-signing prompt, corrupt DerivedData — or a genuinely large cold build; raise swift_build_timeout_secs if the latter). Investigate or add '[skip-swift-build]' to the commit msg.${RECEIPT_FAIL_HINT}" >&2
        elif [ "$rc" -eq 125 ]; then
            echo "[pre-commit-swift] FAIL: deadline unavailable; xcodebuild build was not started.${RECEIPT_FAIL_HINT}" >&2
        else
            echo "[pre-commit-swift] FAIL: build failed. Fix or add '[skip-swift-build]' to the commit msg.${RECEIPT_FAIL_HINT}" >&2
        fi
        return 2
    fi
    if [ "$SKIP_TESTS" != "true" ]; then
        test_dest="$DEST"
        if [ -z "$test_dest" ] || ! destination_available "$test_dest"; then
            fallback="$(first_available_ios_sim)"
            if [ -n "$fallback" ]; then
                [ -n "$test_dest" ] && echo "[pre-commit-swift] WARN: test destination '$test_dest' unavailable; falling back to '$fallback' (run 'xcrun simctl list devices available' to see installed sims)" >&2
                test_dest="$fallback"
            else
                echo "[pre-commit-swift] WARN: no iOS simulator available; skipping tests (build passed)" >&2
                dhpk_check_incomplete=1
                test_dest=""
            fi
        fi
        if [ -n "$test_dest" ]; then
            echo "[pre-commit-swift] xcodebuild test (scheme=$SCHEME, dest=$test_dest, filters: only=${TEST_ONLY:-all}, skip=${TEST_SKIP:-none})..." >&2
            run_with_timeout "$TEST_TIMEOUT_SECS" xcodebuild test -scheme "$SCHEME" -destination "$test_dest" -quiet "${XCODE_TEST_FILTER_ARGS[@]}" >&2
            rc=$?
            if [ "$rc" -ne 0 ]; then
                if [ "$rc" -eq 124 ]; then
                    echo "[pre-commit-swift] FAIL: xcodebuild test timed out after ${TEST_TIMEOUT_SECS}s (possible hang — simulator boot stall, deadlocked test — or a genuinely large cold test run; raise swift_test_timeout_secs if the latter). Investigate or add '[skip-swift-build]' to the commit msg.${RECEIPT_FAIL_HINT}" >&2
                elif [ "$rc" -eq 125 ]; then
                    echo "[pre-commit-swift] FAIL: deadline unavailable; xcodebuild test was not started.${RECEIPT_FAIL_HINT}" >&2
                else
                    echo "[pre-commit-swift] FAIL: tests failed. Fix or add '[skip-swift-build]' to the commit msg.${RECEIPT_FAIL_HINT}" >&2
                fi
                return 2
            fi
            echo "[pre-commit-swift] OK: build + tests passed" >&2
            return 0
        fi
    fi
    echo "[pre-commit-swift] WARN: build passed; tests were not run" >&2
    return 0
fi

if command -v swift >/dev/null 2>&1 && [ -f "$ROOT/Package.swift" ]; then
    echo "[pre-commit-swift] staged .swift detected; swift build..." >&2
    run_with_timeout "$BUILD_TIMEOUT_SECS" swift build >&2
    rc=$?
    if [ "$rc" -ne 0 ]; then
        if [ "$rc" -eq 124 ]; then
            echo "[pre-commit-swift] FAIL: swift build timed out after ${BUILD_TIMEOUT_SECS}s (possible hang or a genuinely large cold build; raise swift_build_timeout_secs if the latter). Investigate or add '[skip-swift-build]' to the commit msg.${RECEIPT_FAIL_HINT}" >&2
        elif [ "$rc" -eq 125 ]; then
            echo "[pre-commit-swift] FAIL: deadline unavailable; swift build was not started.${RECEIPT_FAIL_HINT}" >&2
        else
            echo "[pre-commit-swift] FAIL: swift build failed. Fix or add '[skip-swift-build]' to the commit msg.${RECEIPT_FAIL_HINT}" >&2
        fi
        return 2
    fi
    if [ "$SKIP_TESTS" != "true" ]; then
        echo "[pre-commit-swift] swift test (filters: only=${TEST_ONLY:-all}, skip=${TEST_SKIP:-none})..." >&2
        run_with_timeout "$TEST_TIMEOUT_SECS" swift test "${SWIFT_TEST_FILTER_ARGS[@]}" >&2
        rc=$?
        if [ "$rc" -ne 0 ]; then
            if [ "$rc" -eq 124 ]; then
                echo "[pre-commit-swift] FAIL: swift test timed out after ${TEST_TIMEOUT_SECS}s (possible hang or a genuinely large test run; raise swift_test_timeout_secs if the latter). Investigate or add '[skip-swift-build]' to the commit msg.${RECEIPT_FAIL_HINT}" >&2
            elif [ "$rc" -eq 125 ]; then
                echo "[pre-commit-swift] FAIL: deadline unavailable; swift test was not started.${RECEIPT_FAIL_HINT}" >&2
            else
                echo "[pre-commit-swift] FAIL: swift test failed. Fix or add '[skip-swift-build]' to the commit msg.${RECEIPT_FAIL_HINT}" >&2
            fi
            return 2
        fi
        echo "[pre-commit-swift] OK: swift build and tests passed" >&2
        return 0
    fi
    echo "[pre-commit-swift] WARN: swift build passed; tests were not run" >&2
    return 0
fi

echo "[pre-commit-swift] WARN: no xcodebuild+scheme or swift+Package.swift found; skipping build gate" >&2
if [ -f "$ROOT/Package.swift" ] || { [ "$has_xcode_project" -eq 1 ] && [ -n "$SCHEME" ]; }; then
    dhpk_check_incomplete=1
fi
return 0
}

pretooluse_main() {
    local stdin_data cmd commit_rc=0 swift_status=0 ROOT
    local -a files=()
    stdin_data="$(cat 2>/dev/null || true)"
    [ -z "$stdin_data" ] && return 0

    cmd="$(extract_tool_input command "$stdin_data")"
    [ -z "$cmd" ] && return 0

    dhpk_inspect_command "$cmd"
    dhpk_load_commit_roots '[skip-swift-build]' 'pre-commit-swift' || commit_rc=$?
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
        swift_check_files "$ROOT" "${files[@]}" || swift_status=$?
    done
    return "$swift_status"
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
    pretooluse_main
    exit $?
fi
