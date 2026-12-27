#!/usr/bin/env bash
# dhpk-stage-ids: resolve-host-and-root, inspect-or-show-config, install-claude-assets
# Portable asset adapter of the harness-setup Skill. It names itself from its path.
# The source artifact is data; only the synchronized writer beside this file
# is executable.
set -u

# A project can hold untrusted files: no program is started from inside it.
# The block is a copy of scripts/lib/host-cli-path.sh; a test compares them.
# >>> host-cli-path
dhpk_project_root() {
  local here probe home="" outermost=""
  here="$(pwd -P)" || return 1
  if [ -n "${HOME:-}" ]; then home="$(CDPATH= cd -P "$HOME" 2>/dev/null && pwd -P)" || home=""; fi
  probe="$here"
  while [ "$probe" != / ]; do
    if { [ -e "$probe/.git" ] || [ -L "$probe/.git" ]; } \
      && ! { [ -n "$home" ] && dhpk_inside_project "$home" "$probe"; }; then
      outermost="$probe"
    fi
    probe="${probe%/*}"
    [ -n "$probe" ] || probe=/
  done
  if [ -z "$outermost" ]; then
    outermost="$here"
    if [ "$here" = / ] || { [ -n "$home" ] && dhpk_inside_project "$home" "$here"; }; then outermost=""; fi
  fi
  printf '%s\n' "$outermost"
}

# dhpk_inside_project <path> <physical-root>: true when <path> or an ancestor
# is the same file-system object as the root.
dhpk_inside_project() {
  local probe="$1" root="$2"
  [ -n "$root" ] || return 1
  while :; do
    [ "$probe" -ef "$root" ] && return 0
    [ "$probe" = / ] && return 1
    probe="${probe%/*}"
    [ -n "$probe" ] || probe=/
  done
}

# dhpk_path_outside_project <project-root>: prints PATH without its empty and
# relative entries and without the entries inside the project root.
dhpk_path_outside_project() {
  local root="" entry physical kept="" old_ifs="$IFS" noglob=0
  if [ -n "$1" ]; then root="$(CDPATH= cd -P "$1" 2>/dev/null && pwd -P)" || return 1; fi
  case "$-" in *f*) noglob=1 ;; esac
  set -f
  IFS=:
  for entry in $PATH; do
    case "$entry" in /*) ;; *) continue ;; esac
    physical="$(CDPATH= cd -P "$entry" 2>/dev/null && pwd -P)" || continue
    dhpk_inside_project "$entry" "$root" && continue
    dhpk_inside_project "$physical" "$root" && continue
    kept="${kept:+$kept:}$entry"
  done
  IFS="$old_ifs"
  [ "$noglob" -eq 1 ] || set +f
  printf '%s' "$kept"
}

# dhpk_written_project <path>: prints the outermost repository around the path
# as written: made absolute, `.` and `..` removed as text, no link resolved.
dhpk_written_project() {
  local written="$1" home="" probe="" part outermost="" old_ifs="$IFS" noglob=0
  case "$written" in /*) ;; *) written="$PWD/$written" ;; esac
  if [ -n "${HOME:-}" ]; then home="$(CDPATH= cd -P "$HOME" 2>/dev/null && pwd -P)" || home=""; fi
  case "$-" in *f*) noglob=1 ;; esac
  set -f
  IFS=/
  for part in $written; do
    case "$part" in
      ''|.) ;;
      ..) probe="${probe%/*}" ;;
      *) probe="$probe/$part" ;;
    esac
  done
  IFS="$old_ifs"
  [ "$noglob" -eq 1 ] || set +f
  while [ -n "$probe" ]; do
    if { [ -e "$probe/.git" ] || [ -L "$probe/.git" ]; } \
      && ! { [ -n "$home" ] && dhpk_inside_project "$home" "$probe"; }; then
      outermost="$probe"
    fi
    probe="${probe%/*}"
  done
  printf '%s' "$outermost"
}

# dhpk_path_outside_working_directory <project-root>: prints PATH without the
# entries inside the project root and inside the repository around the working
# directory as the shell spells it, which a link of that spelling can leave.
# A PWD that does not name the working directory adds nothing.
dhpk_path_outside_working_directory() {
  local kept written=""
  kept="$(dhpk_path_outside_project "$1")" || return 1
  case "${PWD:-}" in
    /*) if [ "$PWD" -ef . ]; then written="$(dhpk_written_project "$PWD")" || return 1; fi ;;
  esac
  if [ -n "$written" ]; then kept="$(PATH="$kept"; dhpk_path_outside_project "$written")" || return 1; fi
  printf '%s' "$kept"
}

# dhpk_physical_outside_project <absolute-path> <physical-root>: walks the path
# one name at a time, follows each link itself and prints the physical path.
# Returns 3 when a link on the way or the result is inside the root, and 4 when
# a link cannot be followed.
dhpk_physical_outside_project() {
  local pending="${1#/}" root="$2" current="" name target links=0
  while [ -n "$pending" ]; do
    name="${pending%%/*}"
    case "$pending" in */*) pending="${pending#*/}" ;; *) pending="" ;; esac
    case "$name" in
      ''|.) continue ;;
      ..) current="${current%/*}"; continue ;;
    esac
    if [ ! -L "$current/$name" ]; then current="$current/$name"; continue; fi
    dhpk_inside_project "${current:-/}" "$root" && return 3
    links=$((links + 1))
    [ "$links" -le 40 ] || return 4
    target="$(readlink "$current/$name")" || return 4
    case "$target" in /*) current=""; target="${target#/}" ;; esac
    pending="$target${pending:+/$pending}"
  done
  dhpk_inside_project "${current:-/}" "$root" && return 3
  printf '%s\n' "${current:-/}"
}

# dhpk_found_inside_project <found> <physical-root>: true when the place of a
# program that `type -P` found is known to be inside the root.
dhpk_found_inside_project() {
  local found="$1" root="$2" holder
  case "$found" in /*) ;; *) return 1 ;; esac
  dhpk_inside_project "$found" "$root" && return 0
  holder="$(CDPATH= cd -P "${found%/*}/" 2>/dev/null && pwd -P)" || return 1
  dhpk_inside_project "$holder" "$root"
}

# dhpk_version_manager_shim <candidate> <physical-file>: true when the program
# is a shim of a version manager (Volta, mise, asdf): a link to their one
# program, or a script of theirs, read with builtins up to 64 lines after `#!`
# and at most 16 KiB. The rule is the one of scripts/lib/host-executable.js.
dhpk_version_manager_shim() {
  local current="$1" physical="$2" target links=0
  while [ -L "$current" ] && [ "$links" -lt 40 ]; do
    links=$((links + 1))
    target="$(readlink "$current")" || break
    case "$target" in /*) current="$target" ;; *) current="${current%/*}/$target" ;; esac
    case "${current##*/}" in volta-shim|mise|mise-*|mise.*) return 0 ;; esac
  done
  case "${physical##*/}" in volta-shim|mise|mise-*|mise.*) return 0 ;; esac
  [ -f "$physical" ] || return 1
  (
    LC_ALL=C
    line="" left=16384 count=0
    IFS= read -r -n "$left" line || [ -n "$line" ] || exit 1
    case "$line" in '#!'*) ;; *) exit 1 ;; esac
    left=$((left - ${#line} - 1))
    while [ "$count" -lt 64 ] && [ "$left" -gt 0 ]; do
      line=""
      IFS= read -r -n "$left" line || [ -n "$line" ] || exit 1
      count=$((count + 1)) left=$((left - ${#line} - 1))
      line="${line%$'\r'}"
      case "$line" in
        '# asdf-plugin: '*|'# mise generated shim'|'exec mise x -- '*|'volta run '*) exit 0 ;;
        'exec '*) case "$line" in *[\ /\"\']'asdf exec '*) exit 0 ;; esac ;;
      esac
    done
    exit 1
  ) < "$physical" 2>/dev/null
}

# dhpk_host_cli <name> <project-root>: prints the PATH spelling of the program.
# Returns 1 when PATH has none, 3 when its path leads into the project, 4 when
# a link of it cannot be followed, and 5 when a Host CLI (claude, codex, grok,
# agy) is a shim of a version manager; `node` through such a shim is accepted.
# Call it after PATH was replaced with dhpk_path_outside_project.
dhpk_host_cli() {
  local name="$1" root="" candidate physical
  if [ -n "$2" ]; then root="$(CDPATH= cd -P "$2" 2>/dev/null && pwd -P)" || return 1; fi
  candidate="$(type -P "$name")" || return 1
  case "$candidate" in /*) ;; *) return 1 ;; esac
  physical="$(dhpk_physical_outside_project "$candidate" "$root")" || return $?
  [ -f "$physical" ] && [ -x "$physical" ] || return 1
  case "$name" in
    claude|codex|grok|agy) if dhpk_version_manager_shim "$candidate" "$physical"; then return 5; fi ;;
  esac
  printf '%s\n' "$candidate"
}
# <<< host-cli-path

if ! PROJECT_ROOT="$(dhpk_project_root)" \
  || ! FILTERED_PATH="$(dhpk_path_outside_working_directory "$PROJECT_ROOT")"; then
    echo "[install-assets] BLOCKED: cannot resolve the project root; nothing was run." >&2
    exit 1
fi
# An empty PATH would mean the working directory.
export PATH="${FILTERED_PATH:-/dev/null}"

# The target can be in another project than the working directory: leave that
# one out too, with builtins only, before the first program starts. The nearest
# existing directory at or above the target stands for it. The repository around
# the target as written counts too: a link of the path can leave it.

dhpk_path_outside_target() {
  local argument named="" root written kept="$PATH" take=0
  for argument in "$@"; do
    if [ "$take" -eq 1 ]; then
      named="$argument"
      take=0
    else
      case "$argument" in
        --target) take=1; continue ;;
        --target=*) named="${argument#*=}" ;;
        *) continue ;;
      esac
    fi
    [ -n "$named" ] || continue
    written="$(dhpk_written_project "$named")" || return 1
    while [ -n "$named" ] && [ ! -d "$named" ]; do
      case "$named" in
        */*) named="${named%/*}"; [ -n "$named" ] || named=/ ;;
        .) named="" ;;
        *) named=. ;;
      esac
    done
    root=""
    if [ -n "$named" ]; then
      root="$(CDPATH= cd -P -- "$named" 2>/dev/null && dhpk_project_root)" || root=""
    fi
    for root in "$root" "$written"; do
      [ -n "$root" ] || continue
      kept="$(PATH="$kept"; dhpk_path_outside_project "$root")" || return 1
    done
  done
  printf '%s' "$kept"
}
if ! FILTERED_PATH="$(dhpk_path_outside_target "$@")"; then
    echo "[install-assets] BLOCKED: cannot resolve the project of the target; nothing was run." >&2
    exit 1
fi
export PATH="${FILTERED_PATH:-/dev/null}"

SCRIPT_NAME="$(basename -- "${BASH_SOURCE[0]}")"
ADAPTER_NAME="${SCRIPT_NAME%.sh}"
SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")" 2>/dev/null && pwd -P)" || {
    printf '[%s] BLOCKED_RESOURCE_MISSING: cannot resolve Skill directory\n' "$ADAPTER_NAME" >&2
    exit 1
}
SKILL_ROOT="$(CDPATH= cd -- "$SCRIPT_DIR/.." 2>/dev/null && pwd -P)" || {
    printf '[%s] BLOCKED_RESOURCE_MISSING: cannot resolve Skill root\n' "$ADAPTER_NAME" >&2
    exit 1
}
SKILL_NAME="$(basename -- "$SKILL_ROOT")"
ADAPTER_NAME="$SKILL_NAME/${SCRIPT_NAME%.sh}"
WRITER="$SCRIPT_DIR/lib/install-assets-writer.sh"

SOURCE_ARTIFACT=""
TARGET=""
INSTALL=""
DRY_RUN=0
FORCE=0
VENDOR=0
HELP=0

usage() {
    cat <<EOF
Usage: $SCRIPT_NAME --source-artifact DIR --target DIR --install hooks|rules|scripts|all [--dry-run] [--force] [--vendor]

Copies selected assets from the explicit distribution artifact into TARGET.
The artifact is read as data; only the Skill-local writer is executed.
Default --install rules writes a project-delta stub; --vendor restores the
discouraged verbatim copy of upstream rules.
EOF
}

path_has_symlink() {
    local candidate="$1" current rest component
    case "$candidate" in
        /*) current="/"; rest="${candidate#/}" ;;
        *) current="$PWD"; rest="$candidate" ;;
    esac
    while [ -n "$rest" ]; do
        component="${rest%%/*}"
        if [ "$rest" = "$component" ]; then rest=""; else rest="${rest#*/}"; fi
        if [ -z "$component" ] || [ "$component" = "." ]; then continue; fi
        if [ "$component" = ".." ]; then current="$(dirname -- "$current")"; continue; fi
        [ -L "$current/$component" ] && return 0
        current="$current/$component"
    done
    return 1
}

absolute_path() {
    case "$1" in
        /*) printf '%s' "$1" ;;
        *) printf '%s/%s' "$PWD" "$1" ;;
    esac
}

json_escape() {
    local value="$1"
    value="${value//\\/\\\\}"
    value="${value//\"/\\\"}"
    value="${value//$'\n'/\\n}"
    value="${value//$'\r'/\\r}"
    value="${value//$'\t'/\\t}"
    printf '%s' "$value"
}

json_value() {
    if [ "$1" = "null" ]; then printf 'null'; else printf '"%s"' "$(json_escape "$1")"; fi
}

emit_result() {
    local status="$1" code="$2" source="$3" target="$4" operation="$5"
    printf '{"status":"%s","code":"%s","source_artifact":%s,"target":%s,"operation":"%s","writer":"%s"}\n' \
        "$(json_escape "$status")" "$(json_escape "$code")" "$(json_value "$source")" \
        "$(json_value "$target")" "$(json_escape "$operation")" "$(json_escape "$WRITER")"
}

operation_value() {
    local operation="install=$INSTALL"
    [ "$DRY_RUN" -eq 1 ] && operation="$operation dry-run=true"
    [ "$FORCE" -eq 1 ] && operation="$operation force=true"
    [ "$VENDOR" -eq 1 ] && operation="$operation vendor=true"
    printf '%s' "$operation"
}

fail_result() {
    local code="$1" message="$2" exit_code="${3:-1}"
    printf '[%s] %s\n' "$ADAPTER_NAME" "$message" >&2
    emit_result BLOCKED "$code" "${SOURCE_ARTIFACT:-null}" "${TARGET:-null}" \
        "$(operation_value)"
    exit "$exit_code"
}

require_writer() {
    if [ ! -f "$WRITER" ] || [ -L "$WRITER" ] || path_has_symlink "$WRITER"; then
        fail_result BLOCKED_RESOURCE_MISSING 'Skill-local install-assets writer is missing or not physical'
    fi
    case "$WRITER" in
        "$SKILL_ROOT"/*) ;;
        *) fail_result BLOCKED_RESOURCE_MISSING 'install-assets writer escapes the Skill root' ;;
    esac
}

valid_payload() {
    case "$INSTALL" in
        hooks)
            [ -f "$SOURCE_ARTIFACT/hooks/hooks.json" ] &&
              [ ! -L "$SOURCE_ARTIFACT/hooks/hooks.json" ] &&
              [ -d "$SOURCE_ARTIFACT/scripts/hooks" ] ;;
        rules) [ -d "$SOURCE_ARTIFACT/rules" ] ;;
        scripts)
            [ -d "$SOURCE_ARTIFACT/scripts" ] &&
              [ -d "$SOURCE_ARTIFACT/skills/precommit/scripts" ] &&
              [ -d "$SOURCE_ARTIFACT/skills/repo-verify/scripts" ] ;;
        all)
            [ -f "$SOURCE_ARTIFACT/hooks/hooks.json" ] &&
              [ ! -L "$SOURCE_ARTIFACT/hooks/hooks.json" ] &&
              [ -d "$SOURCE_ARTIFACT/scripts/hooks" ] &&
              [ -d "$SOURCE_ARTIFACT/rules" ] &&
              [ -d "$SOURCE_ARTIFACT/scripts" ] &&
              [ -d "$SOURCE_ARTIFACT/skills/precommit/scripts" ] &&
              [ -d "$SOURCE_ARTIFACT/skills/repo-verify/scripts" ] ;;
        *) return 1 ;;
    esac
}

while [ "$#" -gt 0 ]; do
    case "$1" in
        --source-artifact)
            [ "$#" -ge 2 ] || { usage >&2; exit 64; }
            SOURCE_ARTIFACT="$2"; shift 2 ;;
        --source-artifact=*) SOURCE_ARTIFACT="${1#--source-artifact=}"; shift ;;
        --target)
            [ "$#" -ge 2 ] || { usage >&2; exit 64; }
            TARGET="$2"; shift 2 ;;
        --target=*) TARGET="${1#--target=}"; shift ;;
        --install)
            [ "$#" -ge 2 ] || { usage >&2; exit 64; }
            INSTALL="$2"; shift 2 ;;
        --install=*) INSTALL="${1#--install=}"; shift ;;
        --dry-run) DRY_RUN=1; shift ;;
        --force) FORCE=1; shift ;;
        --vendor) VENDOR=1; shift ;;
        -h|--help) HELP=1; shift ;;
        *) printf '[%s] unknown argument: %s\n' "$ADAPTER_NAME" "$1" >&2; usage >&2; exit 64 ;;
    esac
done

if [ "$HELP" -eq 1 ]; then usage; exit 0; fi
require_writer
[ -n "$SOURCE_ARTIFACT" ] || fail_result SOURCE_ARTIFACT_REQUIRED '--source-artifact is required'
[ -n "$TARGET" ] || fail_result SOURCE_ARTIFACT_INVALID '--target is required'
case "$INSTALL" in hooks|rules|scripts|all) ;; *) fail_result SOURCE_ARTIFACT_INVALID '--install must be hooks, rules, scripts, or all' 64 ;; esac

if [ ! -d "$SOURCE_ARTIFACT" ] || [ -L "$SOURCE_ARTIFACT" ] || path_has_symlink "$SOURCE_ARTIFACT"; then
    fail_result SOURCE_ARTIFACT_INVALID 'source artifact must be an existing physical directory'
fi
SOURCE_ARTIFACT="$(CDPATH= cd -- "$SOURCE_ARTIFACT" && pwd -P)" ||
    fail_result SOURCE_ARTIFACT_INVALID 'source artifact cannot be resolved'
TARGET="$(absolute_path "$TARGET")"
valid_payload ||
    fail_result SOURCE_ARTIFACT_INVALID "selected '$INSTALL' payload is missing or invalid"

stdout_file="$(mktemp "${TMPDIR:-/tmp}/dhpk-$SKILL_NAME-assets.XXXXXX")" ||
    fail_result WRITER_FAILED 'cannot allocate writer output buffer'
stderr_file="$(mktemp "${TMPDIR:-/tmp}/dhpk-$SKILL_NAME-assets.XXXXXX")" || {
    rm -f "$stdout_file"
    fail_result WRITER_FAILED 'cannot allocate writer error buffer'
}
cleanup() { rm -f "$stdout_file" "$stderr_file"; }
trap cleanup EXIT

writer_args=(--source "$SOURCE_ARTIFACT" --target "$TARGET" --install "$INSTALL")
[ "$DRY_RUN" -eq 1 ] && writer_args+=(--dry-run)
[ "$FORCE" -eq 1 ] && writer_args+=(--force)
[ "$VENDOR" -eq 1 ] && writer_args+=(--vendor)
"$WRITER" "${writer_args[@]}" >"$stdout_file" 2>"$stderr_file"
writer_status="$?"
cat "$stdout_file"
cat "$stderr_file" >&2

case "$writer_status" in
    0) result_status=PASS; result_code=OK ;;
    2) result_status=UNAVAILABLE; result_code=WRITER_CAPABILITY_UNAVAILABLE ;;
    *) result_status=BLOCKED; result_code=WRITER_FAILED ;;
esac
emit_result "$result_status" "$result_code" "$SOURCE_ARTIFACT" "$TARGET" "$(operation_value)"
exit "$writer_status"
