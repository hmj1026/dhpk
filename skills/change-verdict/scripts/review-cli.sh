#!/usr/bin/env bash
# Run the Codex CLI backend for change-verdict.
set -euo pipefail

BASE_BRANCH=""
TITLE=""
CUSTOM_PROMPT=""
BACKEND="cli"
SCOPE="diff"
DEPTH="fast"

# A builtin, because PATH is not filtered yet when the arguments are read.
usage() {
  printf '%s\n' \
    'Usage:' \
    '  review.sh [--backend cli] [--scope diff|branch|doc|security|tests]' \
    '            [--depth fast|full] [--base <branch>] [--title <text>]' \
    '            [--prompt <text>]'
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --backend) BACKEND="${2:-}"; shift 2 ;;
    --scope) SCOPE="${2:-}"; shift 2 ;;
    --depth) DEPTH="${2:-}"; shift 2 ;;
    --base) BASE_BRANCH="${2:-}"; shift 2 ;;
    --title) TITLE="${2:-}"; shift 2 ;;
    --prompt) CUSTOM_PROMPT="${2:-}"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown arg: $1" >&2; usage; exit 2 ;;
  esac
done

if [[ "$BACKEND" != "cli" ]]; then
  echo "review.sh: only the cli backend is implemented by this wrapper" >&2
  exit 2
fi
if [[ ! "$SCOPE" =~ ^(diff|branch|doc|security|tests)$ ]]; then
  echo "review.sh: scope must be diff, branch, doc, security, or tests" >&2
  exit 2
fi
if [[ ! "$DEPTH" =~ ^(fast|full)$ ]]; then
  echo "review.sh: depth must be fast or full" >&2
  exit 2
fi
if [[ "$SCOPE" == "branch" && -z "$BASE_BRANCH" ]]; then
  echo "review.sh: --scope branch requires --base <branch>" >&2
  exit 2
fi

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

CALLER_CODEX="$(type -P codex || true)"
if ! PROJECT_ROOT="$(dhpk_project_root)" \
  || ! FILTERED_PATH="$(dhpk_path_outside_working_directory "$PROJECT_ROOT")"; then
  echo "[ERROR] cannot resolve the project root; nothing was run." >&2
  exit 1
fi
# An empty PATH would mean the working directory.
export PATH="${FILTERED_PATH:-/dev/null}"

CODEX_STATUS=0
CODEX_BIN="$(dhpk_host_cli codex "$PROJECT_ROOT")" || CODEX_STATUS=$?
if [[ $CODEX_STATUS -eq 1 && -z "$CALLER_CODEX" ]]; then
  echo "[ERROR] codex CLI not found. Install: npm install -g @openai/codex" >&2
  exit 127
fi
if [[ $CODEX_STATUS -eq 5 ]]; then
  echo "[ERROR] codex on PATH is a shim of a version manager (Volta, mise or asdf); it was not run. Put the directory of the real codex on PATH before the shims." >&2
  exit 126
fi
# The message names the project only when the place of the codex is known.
if [[ $CODEX_STATUS -eq 3 ]] \
  || { [[ $CODEX_STATUS -ne 0 ]] && dhpk_found_inside_project "$CALLER_CODEX" "$PROJECT_ROOT"; }; then
  echo "[ERROR] codex on PATH is inside the project; it was not run." >&2
  exit 126
fi
if [[ $CODEX_STATUS -ne 0 ]]; then
  echo "[ERROR] codex was not run: relative or empty PATH entries are not used, and no other codex on PATH outside the project could be used." >&2
  exit 126
fi
if ! git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  echo "[ERROR] Not inside a git repository." >&2
  exit 2
fi

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"

# Pin the review to a non-empty merge-base. A moving branch name or an empty
# base makes a later re-review incomparable and can silently hide changes.
if [[ -n "$BASE_BRANCH" ]]; then
  MERGE_BASE="$(git merge-base "$BASE_BRANCH" HEAD 2>/dev/null || true)"
else
  MERGE_BASE="$(git rev-parse HEAD 2>/dev/null || true)"
fi
if [[ -z "$MERGE_BASE" ]]; then
  echo "review.sh: unable to resolve a non-empty merge base" >&2
  exit 2
fi

if [[ -z "$BASE_BRANCH" ]]; then
  CHANGES="$(git status --porcelain 2>/dev/null)"
  if [[ -z "$CHANGES" ]]; then
    echo "[INFO] No uncommitted changes to review." >&2
    exit 0
  fi
  echo "=== CODEX CLI REVIEW (Uncommitted Changes) ==="
else
  CHANGES="$(git diff --name-only "$MERGE_BASE"..HEAD 2>/dev/null)"
  if [[ -z "$CHANGES" ]]; then
    echo "[INFO] No changes compared to $BASE_BRANCH." >&2
    exit 0
  fi
  echo "=== CODEX CLI REVIEW (vs $BASE_BRANCH; merge-base $MERGE_BASE) ==="
fi

echo ""
echo "Changed files:"
if [[ -z "$BASE_BRANCH" ]]; then
  git status --short
else
  git diff --name-only "$MERGE_BASE"..HEAD | head -20
fi
echo ""

CMD=(codex review)
if [[ -z "$BASE_BRANCH" ]]; then
  CMD+=(--uncommitted)
else
  CMD+=(--base "$MERGE_BASE")
fi
if [[ -n "$TITLE" ]]; then
  CMD+=(--title "$TITLE")
fi
CMD+=(-c 'sandbox_permissions=["disk-full-read-access"]')

# Scope and depth are review workflow metadata.  Keep them in the prompt rather
# than interpolating them into a shell command so hostile values remain literal.
WORKFLOW_PROMPT="$(printf 'Review scope: %s\nReview depth: %s\nPinned merge base: %s\nReview both Standards and Spec axes.' "$SCOPE" "$DEPTH" "$MERGE_BASE")"
if [[ -n "$CUSTOM_PROMPT" ]]; then
  CUSTOM_PROMPT="$(printf '%s\n%s' "$WORKFLOW_PROMPT" "$CUSTOM_PROMPT")"
else
  CUSTOM_PROMPT="$WORKFLOW_PROMPT"
fi

echo "[INFO] Running: ${CMD[*]}"
echo ""
CMD[0]="$CODEX_BIN"

set +e
printf '%s\n' "$CUSTOM_PROMPT" | "${CMD[@]}" -
CODE=$?
set -e

echo ""
if [[ $CODE -ne 0 ]]; then
  echo "[ERROR] codex review failed (exit=$CODE)." >&2
  exit "$CODE"
fi
echo "=== END ==="
