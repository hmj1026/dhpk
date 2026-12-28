#!/usr/bin/env bash
# Purpose: verify the installed dhpk surfaces on this host against the upstream
# release: versions, strict install status and one load probe per platform.
#
# Variables:
#   PROJECT_ROOT  consumer project (default: current directory)
#   SCRATCH       evidence directory (default: PROJECT_ROOT/.scratch/dhpk-verify-<date>)
#   DHPK_PROBE_TIMEOUT_SECONDS  limit for each load probe and each grok command
#                 (default 180); needs timeout or gtimeout
#
# Output: "<STATUS> <check> <observed> <evidence path>" per check, then one
# OVERALL line; the same text is in SCRATCH/00-verify-run.log. In the evidence,
# <name> holds stdout, <name>.stderr stderr and <name>.exit the exit status.
# Claude is read from its installed-plugins file, where a dangling symlink is a
# broken install: FAIL. Codex and AGY, with a legacy AGY copy, are read from the
# install status; a surface that it does not hold or cannot judge is UNAVAILABLE.
# The load probe of a platform that is not installed is SKIP when its CLI is
# missing too, and still runs when the CLI exists.
# The claude, codex and agy load probes show that the CLI starts and answers in
# the project, not that dhpk content was loaded.
# version-grok and load-grok come from one `grok inspect --json`, which sends no
# prompt: SKIP with no grok or no dhpk plugin, UNAVAILABLE when the grok on PATH
# is not Grok Build.
# Evidence of an earlier run is removed first; evidence that cannot be written
# is FAIL.
#
# Exit codes: 0 no FAIL and no UNAVAILABLE, 1 any FAIL, 2 any UNAVAILABLE.
set -u
unset CDPATH
# A reader that closes stdout early makes a report line fail, not the run.
trap : PIPE

PROJECT_ROOT="${PROJECT_ROOT:-$PWD}"
PROJECT_ROOT="$(cd "$PROJECT_ROOT" && pwd)" || exit 1
PROJECT_PHYSICAL="$(cd "$PROJECT_ROOT" && pwd -P)"
SCRATCH="${SCRATCH:-$PROJECT_ROOT/.scratch/dhpk-verify-$(date -u +%Y%m%d)}"
mkdir -p "$SCRATCH" || exit 1
SCRATCH="$(cd "$SCRATCH" && pwd)"
PROBE_LIMIT="${DHPK_PROBE_TIMEOUT_SECONDS:-180}"

SUMMARY="$SCRATCH/00-verify-run.log"
ANY_FAIL=0
ANY_UNAVAILABLE=0
RELEASE=""

evidence_error() { # path
  printf 'FAIL evidence cannot be written %s\nOVERALL FAIL exit=1 evidence=%s\n' "$1" "$SCRATCH"
  exit 1
}

# Remove what an earlier run left, so that it can never decide this one. Only the
# names this script writes.
for name in 00-verify-run.log 01-upstream-release.txt 02-dhpk-cli-version.txt \
  02-version-manifests.txt 03-install-status-all.json 04-codex-sync-update.txt \
  05-install-status-after-fix.json 06-claude-load-probe.txt 07-codex-load-probe.txt \
  08-agy-load-probe.txt 09-grok-version.txt 10-grok-inspect.json; do
  file="$SCRATCH/$name"
  rm -f "$file" "$file.stderr" "$file.exit" "$file.reply" || evidence_error "$file"
done
: >"$SUMMARY" || evidence_error "$SUMMARY"

report() { # status check observed evidence
  local observed
  observed="${3//[$'\r\n\t']/ }"
  printf '%s %s %s %s\n' "$1" "$2" "$observed" "$4" || ANY_FAIL=1
  printf '%s %s %s %s\n' "$1" "$2" "$observed" "$4" >>"$SUMMARY" || ANY_FAIL=1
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
  printf 'OVERALL %s exit=%s evidence=%s\n' "$overall" "$code" "$SCRATCH" | tee -a "$SUMMARY" || code=1
  exit "$code"
}

has() { command -v "$1" >/dev/null 2>&1; }

capture() { # evidence command...
  local out="$1"
  shift
  # Without writable evidence the command does not run and no status is left.
  rm -f "$out.exit" && : >"$out" && : >"$out.stderr" || return 1
  "$@" >"$out" 2>"$out.stderr" </dev/null
  printf '%s\n' "$?" >"$out.exit"
}

exit_of() { # evidence; fails when no exit status was written
  local code=""
  [ -r "$1.exit" ] && read -r code <"$1.exit"
  [ -n "$code" ] && printf '%s' "$code"
}

# The only way to read a version file or reply: jq must succeed on exactly one
# JSON document that is an object. The filter is always a literal of this script.
read_json() { # file filter [jq options...]
  local file="$1" filter="$2"
  shift 2
  jq -r -s "$@" "if length == 1 and (.[0] | type) == \"object\" then .[0] | $filter
    else error(\"not one JSON object\") end" "$file" 2>/dev/null
}

# True for a dangling symlink at the path or at one of its parent directories.
broken_link() {
  local path="$1"
  while [ -n "$path" ]; do
    [ -L "$path" ] && [ ! -e "$path" ] && return 0
    case "$path" in
      */*) path="${path%/*}" ;;
      *) return 1 ;;
    esac
  done
  return 1
}

# A broken installation is still an installation.
present() {
  [ -e "$1" ] || broken_link "$1"
}

# Reports and succeeds when there is no file to read.
nothing_to_read() { # check file
  if broken_link "$2"; then
    report FAIL "$1" "broken symlink" "$2"
  elif [ ! -e "$2" ]; then
    report SKIP "$1" "not installed" "$2"
  else
    return 1
  fi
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

check_release() {
  local out="$SCRATCH/01-upstream-release.txt" code tag
  local pattern='^[0-9]+\.[0-9]+\.[0-9]+$'
  if ! has gh; then
    report UNAVAILABLE release "gh not on PATH" -
    return
  fi
  capture "$out" gh release view --repo hmj1026/dhpk --json tagName,publishedAt,url
  if ! code="$(exit_of "$out")"; then
    report FAIL release "exit status not written" "$out"
    return
  fi
  if [ "$code" != 0 ]; then
    report UNAVAILABLE release "gh exit $code" "$out"
    return
  fi
  tag="$(read_json "$out" '.tagName | strings')" || tag=""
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
  if ! code="$(exit_of "$out")"; then
    report FAIL version-cli "exit status not written" "$out"
    return
  fi
  if [ "$code" != 0 ]; then
    report FAIL version-cli "dhpk exit $code" "$out"
    return
  fi
  judge_versions version-cli "$out" "|$(cat "$out")"
}

CLAUDE_INSTALLED=0
check_claude_version() {
  local file="$HOME/.claude/plugins/installed_plugins.json" records
  if nothing_to_read version-claude "$file"; then
    present "$file" && CLAUDE_INSTALLED=1
    return
  fi
  # One line per dhpk record that applies to this project.
  # shellcheck disable=SC2016 # $root and $physical are jq variables
  if ! records="$(read_json "$file" '
      if (.plugins | type) != "object" then error("no plugins object") else .plugins end
      | if has("dhpk@dhpk") then .["dhpk@dhpk"] else [] end
      | if type != "array" then error("records are not a list") else .[] end
      | select(.scope == "user" or .projectPath == $root or .projectPath == $physical)
      | "\(.scope)|\(.version // "")"' \
    --arg root "$PROJECT_ROOT" --arg physical "$PROJECT_PHYSICAL")"; then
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
  if ! has dhpk-install; then
    report UNAVAILABLE install-status "dhpk-install not on PATH" -
    return
  fi
  if ! code="$(exit_of "$out")"; then
    report FAIL install-status "exit status not written" "$out"
  elif ! read_json "$out" 'if (.surfaces | type) == "object" then empty else error("no surfaces") end'; then
    report FAIL install-status "no surfaces object in output, exit $code" "$out"
  elif [ "$code" != 0 ]; then
    report FAIL install-status "exit $code" "$out"
  else
    report PASS install-status "exit 0" "$out"
  fi
}

# jq functions for the install status. A drift finding can hide that the Codex
# client gave no answer, so "unknown" also reads the state of that probe. A
# record is one "label|version" line of judge_versions, so neither part may hold
# a line break.
# shellcheck disable=SC2016 # $tag and $name are jq variables
STATUS_FILTERS='
  def text: (strings | select(test("[\r\n]") | not)) // "";
  def record($tag): "\($tag | gsub("[\r\n|]"; " "))|\(text)";
  def unknown: .state == "UNAVAILABLE" or .state == "BLOCKED"
    or (.cli.status | . == "PROBE_TIMEOUT" or . == "PROBE_FAILED" or . == "NOT_RUN");
  def surface($name; judge):
    (.surfaces // {}) | .[$name]
    | if . == null then "unavailable"
      elif (.installed | type) != "boolean" then error("no installed flag")
      elif (.installed | not) and unknown then "unavailable"
      else judge end;'

# One record for each installed scope.
# shellcheck disable=SC2016 # $scope is a jq variable
SCOPE_RECORDS='
  if .installed | not then "absent" else
    [.scopes | objects | to_entries[] | select(.value.installed == true)
      | .key as $scope | .value.installedVersion | record($scope)]
    | if length == 0 then "user|" else .[] end
  end'

# One record for each legacy copy. The status holds the version of a copy that
# is not the native package only when it is the only install.
# shellcheck disable=SC2016 # $all and $copy are jq variables
LEGACY_RECORDS='
  if (.candidates | type) != "array" then "unavailable" else
    . as $all
    | [.candidates[] | select(.installed == true)] as $copies
    | [$copies[] | select(.role | startswith("legacy")) | . as $copy
        | (if $copy.native then $copy.native.version
            elif ($copies | length) == 1 then $all.scopes.user.installedVersion
            else null end)
        | record($copy.role)]
    | if length == 0 then "absent" else .[] end
  end'

# Reports one line from the stored install status. Fails only when the status
# says that there is no install, so an unknown state never counts as absent.
judge_status() { # check surface records-filter
  local out="$SCRATCH/03-install-status-all.json" records
  if ! has dhpk-install; then
    report UNAVAILABLE "$1" "dhpk-install not on PATH" -
  elif ! exit_of "$out" >/dev/null; then
    report FAIL "$1" "exit status not written" "$out"
  elif ! records="$(read_json "$out" "$STATUS_FILTERS surface(\"$2\"; $3)")"; then
    report FAIL "$1" "unreadable install status" "$out"
  elif [ "$records" = unavailable ]; then
    report UNAVAILABLE "$1" "not known from the install status" "$out"
  elif [ "$records" = absent ]; then
    report SKIP "$1" "not installed" "$out"
    return 1
  else
    judge_versions "$1" "$out" "$records"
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
  if ! code="$(exit_of "$out")"; then
    report FAIL "$check" "exit status not written" "$out"
  elif [ "$code" = 124 ] || [ "$code" = 137 ]; then
    report FAIL "$check" "timed out after ${PROBE_LIMIT}s" "$out"
  elif [ "$code" != 0 ]; then
    report FAIL "$check" "exit $code" "$out"
  elif ! grep -Fq "$marker" "$reply" 2>/dev/null; then
    report FAIL "$check" "smoke marker missing from reply" "$out"
  else
    report PASS "$check" "smoke reply" "$out"
  fi
}

# Reports both lines of Grok Build with one status.
report_grok() { # status observed evidence
  report "$1" version-grok "$2" "$3"
  report "$1" load-grok "$2" "$3"
}

# Succeeds when the captured grok command ended with status 0.
grok_answered() { # evidence command-label
  local code
  if ! code="$(exit_of "$1")"; then
    report_grok FAIL "exit status not written" "$1"
  elif [ "$code" = 124 ] || [ "$code" = 137 ]; then
    report_grok FAIL "$2 timed out after ${PROBE_LIMIT}s" "$1"
  elif [ "$code" != 0 ]; then
    report_grok FAIL "$2 exit $code" "$1"
  else
    return 0
  fi
  return 1
}

# The answer of Grok Build is only data: it is never evaluated, and only the
# manifest below the reported path is read.
check_grok() {
  local version_out="$SCRATCH/09-grok-version.txt" out="$SCRATCH/10-grok-inspect.json"
  local pattern='^grok [0-9]+\.[0-9]+\.[0-9]+' entry plugin_path manifest version=""
  if ! has grok; then
    report_grok SKIP "not installed" -
    return
  fi
  if [ -z "$TIMEOUT_BIN" ]; then
    report_grok UNAVAILABLE "neither timeout nor gtimeout on PATH" -
    return
  fi
  capture "$version_out" in_project "$TIMEOUT_BIN" -k 5 "$PROBE_LIMIT" grok --version
  grok_answered "$version_out" "grok --version" || return
  if [[ ! "$(cat "$version_out")" =~ $pattern ]]; then
    report_grok UNAVAILABLE "grok on PATH is not Grok Build" "$version_out"
    return
  fi
  capture "$out" in_project "$TIMEOUT_BIN" -k 5 "$PROBE_LIMIT" grok inspect --json
  grok_answered "$out" "grok inspect" || return
  if ! entry="$(read_json "$out" '
      if (.plugins | type) != "array" then error("no plugins list")
      else [.plugins[] | objects | select(.name == "dhpk")][0] end
      | if . == null then "absent" else "\(.enabled == true) \(.trusted == true)" end')"; then
    report_grok FAIL "no plugins list in output" "$out"
    return
  fi
  if [ "$entry" = absent ]; then
    report_grok SKIP "not installed" "$out"
    return
  fi
  plugin_path="$(read_json "$out" '[.plugins[] | objects | select(.name == "dhpk")][0].path | strings')"
  manifest="$plugin_path/.grok-plugin/plugin.json"
  if [[ "$plugin_path" == /* ]] && [ -f "$manifest" ]; then
    # A line break would split the version into two records of judge_versions.
    version="$(read_json "$manifest" '.version | strings | select(test("\n") | not)')" || version=""
  fi
  judge_versions version-grok "$out" "|$version"
  case "$entry" in
    "true true") report PASS load-grok "listed, enabled, trusted" "$out" ;;
    "false "*) report FAIL load-grok "disabled" "$out" ;;
    *) report FAIL load-grok "not trusted" "$out" ;;
  esac
}

if ! has jq; then
  report UNAVAILABLE jq "jq not on PATH" -
  finish
fi

TIMEOUT_BIN=""
if has timeout; then
  TIMEOUT_BIN="timeout"
elif has gtimeout; then
  TIMEOUT_BIN="gtimeout"
fi

check_release
check_cli_version
check_claude_version
check_install_status
CODEX_INSTALLED=1
judge_status version-codex codex-native "$SCOPE_RECORDS" || CODEX_INSTALLED=0
check_grok
AGY_INSTALLED=1
judge_status version-agy agy-plugin "$SCOPE_RECORDS" || AGY_INSTALLED=0
judge_status version-agy-legacy agy-plugin "$LEGACY_RECORDS"
grep '^[A-Z]* version-' "$SUMMARY" >"$SCRATCH/02-version-manifests.txt" ||
  report FAIL evidence "cannot be written" "$SCRATCH/02-version-manifests.txt"

CLAUDE_OUT="$SCRATCH/06-claude-load-probe.txt"
CODEX_OUT="$SCRATCH/07-codex-load-probe.txt"
AGY_OUT="$SCRATCH/08-agy-load-probe.txt"

# The prompts never contain the marker, so an echoed prompt cannot pass.
if [ -n "$TIMEOUT_BIN" ]; then
  has claude && capture "$CLAUDE_OUT" in_project "$TIMEOUT_BIN" -k 5 "$PROBE_LIMIT" claude \
    -p "Reply with one line: the words DHPK CLAUDE SMOKE OK joined by underscores." \
    --output-format text &
  has codex && capture "$CODEX_OUT" in_project "$TIMEOUT_BIN" -k 5 "$PROBE_LIMIT" codex exec \
    --output-last-message "$CODEX_OUT.reply" \
    "Reply with one line: the words DHPK CODEX SMOKE OK joined by underscores." &
  has agy && capture "$AGY_OUT" in_project "$TIMEOUT_BIN" -k 5 "$PROBE_LIMIT" agy \
    -p "Reply with one line: the words DHPK AGY SMOKE OK joined by underscores." &
fi
wait

judge_probe load-claude claude "$CLAUDE_INSTALLED" DHPK_CLAUDE_SMOKE_OK "$CLAUDE_OUT" "$CLAUDE_OUT"
judge_probe load-codex codex "$CODEX_INSTALLED" DHPK_CODEX_SMOKE_OK "$CODEX_OUT" "$CODEX_OUT.reply"
judge_probe load-agy agy "$AGY_INSTALLED" DHPK_AGY_SMOKE_OK "$AGY_OUT" "$AGY_OUT"

finish
