#!/bin/sh
# Usage: sh scripts/git-hooks/install.sh install|uninstall
# install sets this tracked runner as the repository's local core.hooksPath and
# chains an executable pre-commit hook already selected by core.hooksPath or
# stored in git's hooks directory. uninstall restores the previous local value
# or removes the local override so a previous global value is effective again.

set -eu

usage() {
  printf '%s\n' 'Usage: install.sh install|uninstall' >&2
  exit 2
}

[ "$#" -eq 1 ] || usage
command=$1
case "$command" in
  install|uninstall) ;;
  *) usage ;;
esac

repo_root=$(git rev-parse --show-toplevel 2>/dev/null && printf '.') || {
  printf '%s\n' 'agent-safety hook installer: run inside a git repository' >&2
  exit 1
}
repo_root=${repo_root%.}
repo_root=${repo_root%?}

case "$0" in
  */*) script_path=${0%/*} ;;
  *) script_path=. ;;
esac
[ -n "$script_path" ] || script_path=/
script_dir=$(CDPATH='' cd -P "$script_path" && pwd -P && printf '.') || {
  printf '%s\n' 'agent-safety hook installer: cannot resolve the runner directory' >&2
  exit 1
}
script_dir=${script_dir%.}
script_dir=${script_dir%?}
cd "$repo_root"
runner=$script_dir/pre-commit
[ -x "$runner" ] || {
  printf "agent-safety hook installer: runner is missing or not executable: '%s'\n" "$runner" >&2
  exit 1
}

get_local() {
  git config --local --get "$1" 2>/dev/null
}

get_global() {
  git config --global --get "$1" 2>/dev/null
}

unset_key() {
  git config --local --unset-all "$1" 2>/dev/null || :
}

hooks_path_has_newline() {
  git config "$1" --null --get core.hooksPath 2>/dev/null | od -An -tx1 | grep -q '0a'
}

resolve_directory() {
  resolved=$(CDPATH='' cd -P "$1" 2>/dev/null && pwd -P && printf '.') || return 1
  resolved=${resolved%.}
  resolved=${resolved%?}
  printf '%s' "$resolved"
}

if [ "$command" = uninstall ]; then
  managed=$(get_local agentsafety.installedHooksPath || :)
  saved_local=$(get_local agentsafety.previousCoreHooksPathSet || :)
  if [ -n "$managed" ]; then
    if [ "$saved_local" = true ]; then
      previous=$(get_local agentsafety.previousCoreHooksPath || :)
      git config --local --replace-all core.hooksPath "$previous"
      printf "Restored local core.hooksPath to '%s'.\n" "$previous"
    else
      unset_key core.hooksPath
      printf '%s\n' 'Removed the local core.hooksPath override.'
    fi
  else
    printf '%s\n' 'No managed agent-safety hook installation found.'
  fi
  unset_key agentsafety.chainedPreCommit
  unset_key agentsafety.previousCoreHooksPath
  unset_key agentsafety.previousCoreHooksPathSet
  unset_key agentsafety.installedHooksPath
  exit 0
fi

managed=$(get_local agentsafety.installedHooksPath || :)
if git config --local --get core.hooksPath >/dev/null 2>&1; then
  if hooks_path_has_newline --local; then
    printf '%s\n' 'agent-safety hook installer: core.hooksPath contains a newline; refusing to install' >&2
    exit 1
  fi
elif git config --global --get core.hooksPath >/dev/null 2>&1 && hooks_path_has_newline --global; then
  printf '%s\n' 'agent-safety hook installer: core.hooksPath contains a newline; refusing to install' >&2
  exit 1
fi
current_local=$(get_local core.hooksPath || :)
if [ "$managed" = "$script_dir" ] && [ "$current_local" = "$script_dir" ]; then
  printf "Agent-safety git hook is already installed at '%s'.\n" "$script_dir"
  exit 0
fi

if [ -n "$managed" ]; then
  # A prior managed installation owns the saved settings and chained hook.
  # Moving the checkout updates the runner path without chaining the old runner.
  git config --local --replace-all core.hooksPath "$script_dir"
  git config --local --replace-all agentsafety.installedHooksPath "$script_dir"
  printf "Updated agent-safety core.hooksPath to '%s'.\n" "$script_dir"
  exit 0
fi

if git config --local --get core.hooksPath >/dev/null 2>&1; then
  previous_local=$(get_local core.hooksPath)
  effective_hooks_path=$previous_local
  hooks_path_description="local core.hooksPath '$previous_local'"
  git config --local --replace-all agentsafety.previousCoreHooksPathSet true
  git config --local --replace-all agentsafety.previousCoreHooksPath "$previous_local"
elif git config --global --get core.hooksPath >/dev/null 2>&1; then
  effective_hooks_path=$(get_global core.hooksPath)
  hooks_path_description="global core.hooksPath '$effective_hooks_path'"
  git config --local --replace-all agentsafety.previousCoreHooksPathSet false
  unset_key agentsafety.previousCoreHooksPath
else
  effective_hooks_path=
  hooks_path_description='git default hooks directory'
  git config --local --replace-all agentsafety.previousCoreHooksPathSet false
  unset_key agentsafety.previousCoreHooksPath
fi

if [ -n "$effective_hooks_path" ]; then
  case "$effective_hooks_path" in
    /*) hooks_dir=$effective_hooks_path ;;
    *) hooks_dir=$repo_root/$effective_hooks_path ;;
  esac
else
  hooks_dir=$(git rev-parse --git-path hooks)
  case "$hooks_dir" in
    /*) ;;
    *) hooks_dir=$repo_root/$hooks_dir ;;
  esac
fi

previous_hook=$hooks_dir/pre-commit
physical_hooks_dir=$(resolve_directory "$hooks_dir") || physical_hooks_dir=
if [ "$physical_hooks_dir" != "$script_dir" ] && [ -f "$previous_hook" ] && [ -x "$previous_hook" ]; then
  git config --local --replace-all agentsafety.chainedPreCommit "$previous_hook"
  chain_message="chained executable pre-commit hook '$previous_hook'"
else
  unset_key agentsafety.chainedPreCommit
  chain_message="no executable pre-commit hook found in $hooks_path_description"
fi

git config --local --replace-all core.hooksPath "$script_dir"
git config --local --replace-all agentsafety.installedHooksPath "$script_dir"
printf "Installed agent-safety git hook at '%s'; replaced %s and %s.\n" \
  "$script_dir" "$hooks_path_description" "$chain_message"
