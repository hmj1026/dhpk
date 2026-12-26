#!/bin/bash
# host-cli-path.sh — PATH lookup that leaves the project out. Sourced; defines
# functions only, with Bash builtins plus readlink, for Bash 3.2 and later.
# A project can hold untrusted files, so PATH entries inside it are not used.
# skills/change-verdict/scripts/review-cli.sh holds a copy of the functions.

# dhpk_project_root: prints the nearest directory at or above the physical
# working directory that holds `.git`, or else the working directory. Prints an
# empty line, for no project, when there is no `.git` and the home directory is
# the working directory or below it.
dhpk_project_root() {
  local here probe home
  here="$(pwd -P)" || return 1
  probe="$here"
  while :; do
    if [ -e "$probe/.git" ]; then printf '%s\n' "$probe"; return 0; fi
    [ "$probe" = / ] && break
    probe="${probe%/*}"
    [ -n "$probe" ] || probe=/
  done
  if [ -n "${HOME:-}" ] && home="$(CDPATH= cd -P "$HOME" 2>/dev/null && pwd -P)" \
    && dhpk_inside_project "$home" "$here"; then
    printf '\n'
    return 0
  fi
  printf '%s\n' "$here"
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

# dhpk_host_cli <name> <project-root>: prints the PATH spelling of the Host
# CLI. Returns 1 when PATH has none, 3 when a link of it leads into the project.
# Call it after PATH was replaced with dhpk_path_outside_project.
dhpk_host_cli() {
  local name="$1" root="" candidate hop holder target links=0
  if [ -n "$2" ]; then root="$(CDPATH= cd -P "$2" 2>/dev/null && pwd -P)" || return 1; fi
  candidate="$(command -v "$name" 2>/dev/null)" || return 1
  case "$candidate" in /*) ;; *) return 1 ;; esac
  hop="$candidate"
  while :; do
    holder="$(CDPATH= cd -P "${hop%/*}/" 2>/dev/null && pwd -P)" || return 3
    dhpk_inside_project "$holder" "$root" && return 3
    hop="$holder/${hop##*/}"
    [ -L "$hop" ] || break
    links=$((links + 1))
    [ "$links" -le 40 ] || return 3
    target="$(readlink "$hop")" || return 3
    case "$target" in /*) hop="$target" ;; *) hop="$holder/$target" ;; esac
  done
  [ -f "$hop" ] && [ -x "$hop" ] || return 1
  printf '%s\n' "$candidate"
}
