#!/usr/bin/env bash
# check-plugin-version.sh — SessionStart advisory: compare the running dhpk
# version against the project's verified-version pin file. Advisory only —
# never blocks; silent no-op when the project has no pin file.
#
# Pin file: <project>/.claude/dhpk-versions.json (version-controlled; template
# ships at templates/dhpk-versions.json). Schema:
#   { "verified":     [ { "range": "0.10.x", "note": "..." } ],
#     "incompatible": [ { "range": "0.3",    "note": "..." } ] }
# Range matching is prefix-based: "0.10" / "0.10.x" match 0.10.0, 0.10.1, ...
# Major bumps therefore require a deliberate pin-file update.
#
# Version source: <owning package>/.claude-plugin/plugin.json (the package that
# contains this script; CLAUDE_PLUGIN_ROOT is ignored, ADR 0038). Fallback: scan the marketplace
# cache directory names (covers mid-upgrade states where multiple versions are
# present; all detected versions are validated).
#
# Caller: scripts/hooks/session-start.sh (non-minimal profiles).
# Next step when flagged: scripts/version-diff.sh does the deliberate-update
# legwork (pluginConfigs schema diff + CHANGELOG excerpt since last verified)
# and prints a draft pin-file entry — still requires a human/AI decision to
# actually mark the version verified.
# Exit code: always 0.

set -o pipefail

# Physical script dir; see _lib/plugin-root.sh (ADR 0038).
_dhpk_self="$0"
while [ -L "$_dhpk_self" ]; do
    _dhpk_link="$(readlink "$_dhpk_self")"
    case "$_dhpk_link" in /*) _dhpk_self="$_dhpk_link" ;; *) _dhpk_self="$(dirname "$_dhpk_self")/$_dhpk_link" ;; esac
done
_dhpk_hooks_dir="$(cd -P "$(dirname "$_dhpk_self")" 2>/dev/null && pwd)" || exit 0
. "$_dhpk_hooks_dir/_lib/session-env.sh"
. "$_dhpk_hooks_dir/_lib/plugin-root.sh"
ROOT="$(dhpk_root)"
command -v node >/dev/null 2>&1 || exit 0
dhpk_plugin_root "$_dhpk_hooks_dir" 2>/dev/null || exit 0
[ -f "$ROOT/.claude/dhpk-versions.json" ] || exit 0
result="$(node "$PLUGIN_ROOT/scripts/lib/host-registry-state.js" --mode check-pins --project-root "$ROOT" \
    --plugin-root "$PLUGIN_ROOT" --cache-dir "$HOME/.claude/plugins/cache/dhpk/dhpk" 2>/dev/null)" || exit 0

if [ -n "$result" ]; then
    echo "[session-start] dhpk version advisory: $result — review .claude/dhpk-versions.json (or run scripts/version-diff.sh for a config/CHANGELOG diff); if the pin file is a symlink, Write to its realpath (realpath .claude/dhpk-versions.json) — the Write tool refuses symlinks"
fi

exit 0
