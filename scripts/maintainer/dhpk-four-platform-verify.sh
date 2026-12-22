#!/usr/bin/env bash
# Purpose: verify the installed dhpk surfaces on this host against the upstream
# release: versions, strict install status and one load probe per platform.
#
# Variables:
#   PROJECT_ROOT  consumer project (default: current directory)
#   SCRATCH       evidence directory (default: PROJECT_ROOT/.scratch/dhpk-verify-<date>)
#   DHPK_ROOT     dhpk checkout for the Cursor probe (default: this script's checkout)
#   APPLY_FIX     1 runs the codex-sync update; the later status then decides
#   DHPK_PROBE_TIMEOUT_SECONDS  limit for each load probe (default 180);
#                 needs timeout or gtimeout
#   DHPK_AGENT, DHPK_CURSOR_PKG  Cursor package directories
#
# Output: "<STATUS> <check> <observed> <evidence path>" per check, then one
# OVERALL line; the same text is in SCRATCH/00-verify-run.log. In the evidence,
# <name> holds stdout, <name>.stderr stderr and <name>.exit the exit status.
# A platform with no version file is not installed: its load probe is SKIP when
# its CLI is missing too, and still runs when the CLI exists. Cursor is SKIP only
# when neither package directory exists, and UNAVAILABLE when neither of its CLI
# paths could run (probe exit 3).
#
# Exit codes: 0 no FAIL and no UNAVAILABLE, 1 any FAIL, 2 any UNAVAILABLE.
set -u
unset CDPATH

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DHPK_ROOT="${DHPK_ROOT:-$(cd "$SCRIPT_DIR/../.." && pwd)}"
PROJECT_ROOT="${PROJECT_ROOT:-$PWD}"
PROJECT_ROOT="$(cd "$PROJECT_ROOT" && pwd)" || exit 1
PROJECT_PHYSICAL="$(cd "$PROJECT_ROOT" && pwd -P)"
SCRATCH="${SCRATCH:-$PROJECT_ROOT/.scratch/dhpk-verify-$(date -u +%Y%m%d)}"
mkdir -p "$SCRATCH/09-cursor-probe" || exit 1
SCRATCH="$(cd "$SCRATCH" && pwd)"
APPLY_FIX="${APPLY_FIX:-0}"
PROBE_LIMIT="${DHPK_PROBE_TIMEOUT_SECONDS:-180}"
DHPK_AGENT="${DHPK_AGENT:-$HOME/.cursor/plugins/local/dhpk-agent}"
DHPK_CURSOR_PKG="${DHPK_CURSOR_PKG:-$HOME/.cursor/plugins/local/dhpk-cursor}"

SUMMARY="$SCRATCH/00-verify-run.log"
: >"$SUMMARY"
ANY_FAIL=0
ANY_UNAVAILABLE=0
RELEASE=""

report() { # status check observed evidence
  local observed
  observed="$(printf '%s' "$3" | tr '\r\n\t' '   ')"
  printf '%s %s %s %s\n' "$1" "$2" "$observed" "$4" | tee -a "$SUMMARY"
  case "$1" in
    FAIL) ANY_FAIL=1 ;;
    UNAVAILABLE) ANY_UNAVAILABLE=1 ;;
  esac
}

finish() {
  local overall=PASS code=0
  if [ "$ANY_FAIL" = 1 ]; then
    overall=FAIL code=1
  elif [ "$ANY_UNAVAILABLE" = 1 ]; then
    overall=UNAVAILABLE code=2
  fi
  printf 'OVERALL %s exit=%s evidence=%s\n' "$overall" "$code" "$SCRATCH" | tee -a "$SUMMARY"
  exit "$code"
}

has() { command -v "$1" >/dev/null 2>&1; }

capture() { # evidence command...
  local out="$1"
  shift
  "$@" >"$out" 2>"$out.stderr" </dev/null
  printf '%s\n' "$?" >"$out.exit"
}

# shellcheck disable=SC2329 # passed to capture by name
in_project() (
  cd "$PROJECT_ROOT" && "$@"
)

is_version() {
  local pattern='^[0-9]+\.[0-9]+\.[0-9]+([-+][0-9A-Za-z.+-]+)?$'
  [[ "$1" =~ $pattern ]]
}

judge_versions() { # check evidence "label|version" lines
  local status=PASS observed="" label version note
  while IFS='|' read -r label version; do
    if ! is_version "$version"; then
      status=FAIL
      note="no readable version"
    elif [ -z "$RELEASE" ]; then
      [ "$status" = FAIL ] || status=UNAVAILABLE
      note="installed $version, release unknown"
    elif [ "$version" != "$RELEASE" ]; then
      status=FAIL
      note="installed $version != release $RELEASE"
    else
      note="$version"
    fi
    [ -z "$label" ] || note="$note ($label)"
    observed="${observed:+$observed; }$note"
  done <<<"$3"
  report "$status" "$1" "$observed" "$2"
}

file_version() { # check file jq-field
  if [ ! -e "$2" ]; then
    report SKIP "$1" "not installed" "$2"
    return
  fi
  judge_versions "$1" "$2" "|$(jq -r "$3 | strings" "$2" 2>/dev/null)"
}

check_release() {
  local out="$SCRATCH/01-upstream-release.txt" code tag
  local pattern='^[0-9]+\.[0-9]+\.[0-9]+$'
  if ! has gh; then
    report UNAVAILABLE release "gh not on PATH" -
    return
  fi
  capture "$out" gh release view --repo hmj1026/dhpk --json tagName,publishedAt,url
  code="$(cat "$out.exit")"
  if [ "$code" != 0 ]; then
    report UNAVAILABLE release "gh exit $code" "$out"
    return
  fi
  tag="$(jq -r '.tagName | strings' "$out" 2>/dev/null)"
  tag="${tag#v}"
  if [[ ! "$tag" =~ $pattern ]]; then
    report FAIL release "unparseable reply" "$out"
    return
  fi
  RELEASE="$tag"
  report PASS release "$RELEASE" "$out"
}

check_cli_version() {
  local out="$SCRATCH/02-dhpk-cli-version.txt" code
  if ! has dhpk; then
    report UNAVAILABLE version-cli "dhpk not on PATH" -
    return
  fi
  capture "$out" dhpk --version
  code="$(cat "$out.exit")"
  if [ "$code" != 0 ]; then
    report FAIL version-cli "dhpk exit $code" "$out"
    return
  fi
  judge_versions version-cli "$out" "|$(cat "$out")"
}

CLAUDE_INSTALLED=0
check_claude_version() {
  local file="$HOME/.claude/plugins/installed_plugins.json" records
  if [ ! -e "$file" ]; then
    report SKIP version-claude "not installed" "$file"
    return
  fi
  # One line per dhpk record that applies to this project.
  if ! records="$(jq -r -s --arg root "$PROJECT_ROOT" --arg physical "$PROJECT_PHYSICAL" '
      if length != 1 then error("not one JSON document") else .[0] end
      | (.plugins["dhpk@dhpk"] // [])[]
      | select(.scope == "user" or .projectPath == $root or .projectPath == $physical)
      | "\(.scope)|\(.version // "")"' "$file" 2>/dev/null)"; then
    CLAUDE_INSTALLED=1
    report FAIL version-claude "unreadable file" "$file"
    return
  fi
  if [ -z "$records" ]; then
    report SKIP version-claude "not installed" "$file"
    return
  fi
  CLAUDE_INSTALLED=1
  judge_versions version-claude "$file" "$records"
}

check_install_status() {
  local out="$SCRATCH/03-install-status-all.json" code
  if has dhpk-install; then
    capture "$out" dhpk-install status --all --project-root "$PROJECT_ROOT" --strict --json
  fi
  if [ "$APPLY_FIX" = 1 ]; then
    capture "$SCRATCH/04-codex-sync-update.txt" \
      dhpk install codex-sync update --project-root "$PROJECT_ROOT" --yes
  fi
  if ! has dhpk-install; then
    report UNAVAILABLE install-status "dhpk-install not on PATH" -
    return
  fi
  if [ "$APPLY_FIX" = 1 ]; then
    out="$SCRATCH/05-install-status-after-fix.json"
    capture "$out" dhpk-install status --all --project-root "$PROJECT_ROOT" --strict --json
  fi
  code="$(cat "$out.exit")"
  if ! jq -s -e 'length == 1' "$out" >/dev/null 2>&1; then
    report FAIL install-status "unparseable output, exit $code" "$out"
  elif [ "$code" != 0 ]; then
    report FAIL install-status "exit $code" "$out"
  else
    report PASS install-status "exit 0" "$out"
  fi
}

judge_probe() { # check cli installed marker evidence reply-file
  local check="$1" cli="$2" installed="$3" marker="$4" out="$5" reply="$6" code
  if ! has "$cli"; then
    if [ "$installed" = 1 ]; then
      report UNAVAILABLE "$check" "$cli not on PATH" -
    else
      report SKIP "$check" "not installed" -
    fi
    return
  fi
  if [ -z "$TIMEOUT_BIN" ]; then
    report UNAVAILABLE "$check" "neither timeout nor gtimeout on PATH" -
    return
  fi
  code="$(cat "$out.exit")"
  if [ "$code" = 124 ] || [ "$code" = 137 ]; then
    report FAIL "$check" "timed out after ${PROBE_LIMIT}s" "$out"
  elif [ "$code" != 0 ]; then
    report FAIL "$check" "exit $code" "$out"
  elif ! grep -Fq "$marker" "$reply" 2>/dev/null; then
    report FAIL "$check" "smoke marker missing from reply" "$out"
  else
    report PASS "$check" "smoke reply" "$out"
  fi
}

if ! has jq; then
  report UNAVAILABLE jq "jq not on PATH" -
  finish
fi

check_release
check_cli_version
check_claude_version
file_version version-codex "$PROJECT_ROOT/.codex/.dhpk-installed.json" .plugin_version
file_version version-cursor-sync "$PROJECT_ROOT/.cursor/.dhpk-installed.json" .plugin_version
file_version version-cursor-agent "$DHPK_AGENT/plugin.json" .version
file_version version-cursor-package "$DHPK_CURSOR_PKG/.cursor-plugin/plugin.json" .version
# Canonical and legacy AGY paths, as in scripts/lib/agy-path-contract.js.
AGY_CANONICAL="$HOME/.gemini/config/plugins/dhpk/plugin.json"
AGY_LEGACY="$HOME/.gemini/antigravity-cli/plugins/dhpk/plugin.json"
file_version version-agy "$AGY_CANONICAL" .version
file_version version-agy-legacy "$AGY_LEGACY" .version
grep '^[A-Z]* version-' "$SUMMARY" >"$SCRATCH/02-version-manifests.txt"
check_install_status

CODEX_INSTALLED=0
[ -e "$PROJECT_ROOT/.codex/.dhpk-installed.json" ] && CODEX_INSTALLED=1
AGY_INSTALLED=0
if [ -e "$AGY_CANONICAL" ] || [ -e "$AGY_LEGACY" ]; then
  AGY_INSTALLED=1
fi

TIMEOUT_BIN=""
if has timeout; then
  TIMEOUT_BIN="timeout"
elif has gtimeout; then
  TIMEOUT_BIN="gtimeout"
fi

CLAUDE_OUT="$SCRATCH/06-claude-load-probe.txt"
CODEX_OUT="$SCRATCH/07-codex-load-probe.txt"
AGY_OUT="$SCRATCH/08-agy-load-probe.txt"
CURSOR_DIR="$SCRATCH/09-cursor-probe"
rm -f "$CODEX_OUT.reply"

# The prompts never contain the marker, so an echoed prompt cannot pass.
if [ -n "$TIMEOUT_BIN" ]; then
  has claude && capture "$CLAUDE_OUT" "$TIMEOUT_BIN" -k 5 "$PROBE_LIMIT" claude \
    -p "Reply with one line: the words DHPK CLAUDE SMOKE OK joined by underscores." \
    --output-format text &
  has codex && capture "$CODEX_OUT" in_project "$TIMEOUT_BIN" -k 5 "$PROBE_LIMIT" codex exec \
    --output-last-message "$CODEX_OUT.reply" \
    "Reply with one line: the words DHPK CODEX SMOKE OK joined by underscores." &
  has agy && capture "$AGY_OUT" "$TIMEOUT_BIN" -k 5 "$PROBE_LIMIT" agy \
    -p "Reply with one line: the words DHPK AGY SMOKE OK joined by underscores." &
fi
(
  export SCRATCH="$CURSOR_DIR" DHPK_ROOT DHPK_AGENT DHPK_CURSOR_PKG
  capture "$CURSOR_DIR/probe.txt" "$BASH" "$SCRIPT_DIR/dhpk-cursor-probe.sh"
) &
wait

judge_probe load-claude claude "$CLAUDE_INSTALLED" DHPK_CLAUDE_SMOKE_OK "$CLAUDE_OUT" "$CLAUDE_OUT"
judge_probe load-codex codex "$CODEX_INSTALLED" DHPK_CODEX_SMOKE_OK "$CODEX_OUT" "$CODEX_OUT.reply"
judge_probe load-agy agy "$AGY_INSTALLED" DHPK_AGY_SMOKE_OK "$AGY_OUT" "$AGY_OUT"

CURSOR_EXIT="$(cat "$CURSOR_DIR/probe.txt.exit")"
if [ "$CURSOR_EXIT" = 0 ]; then
  report PASS load-cursor "probe OK" "$CURSOR_DIR"
elif [ "$CURSOR_EXIT" = 2 ] && [ ! -d "$DHPK_AGENT" ] && [ ! -d "$DHPK_CURSOR_PKG" ]; then
  report SKIP load-cursor "not installed" "$CURSOR_DIR"
elif [ "$CURSOR_EXIT" = 3 ]; then
  report UNAVAILABLE load-cursor "no Cursor CLI path could run" "$CURSOR_DIR"
else
  report FAIL load-cursor "probe exit $CURSOR_EXIT" "$CURSOR_DIR"
fi

finish
