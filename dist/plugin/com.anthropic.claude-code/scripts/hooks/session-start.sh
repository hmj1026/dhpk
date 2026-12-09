#!/usr/bin/env bash
# session-start.sh — print the fixed core dispatch delta and open ledger pointers (#1297, #1768).
# The delta is the always-read channel for the model/effort rules the main
# session needs at dispatch time (built-in Explore, general-purpose, role
# reassignment); the tier map and escalation rules stay in
# rules/model-economics.md (SSOT). Core SessionStart owns no module activation,
# snapshots, health
# checks, learning, or Docker probes. The delta is static text; the only project
# inspection is a read-only listing of existing batch ledgers.

set -o pipefail

# Physical script dir; see _lib/plugin-root.sh (ADR 0038).
_dhpk_self="$0"
while [ -L "$_dhpk_self" ]; do
    _dhpk_link="$(readlink "$_dhpk_self")"
    case "$_dhpk_link" in /*) _dhpk_self="$_dhpk_link" ;; *) _dhpk_self="$(dirname "$_dhpk_self")/$_dhpk_link" ;; esac
done
_dhpk_hooks_dir="$(cd -P "$(dirname "$_dhpk_self")" 2>/dev/null && pwd)" || exit 1
. "$_dhpk_hooks_dir/_lib/plugin-root.sh"
dhpk_plugin_root "$_dhpk_hooks_dir" || exit 1
. "$PLUGIN_ROOT/scripts/hooks/_lib/session-env.sh"
. "$PLUGIN_ROOT/scripts/hooks/_lib/load-project-config.sh"

# The report script owns the trigger. It reads project, global, and environment
# layers, including legacy *_model keys, and stays silent when every value is
# the default. Forcing the flag here would hide that predicate.
if command -v node >/dev/null 2>&1; then
    SESS="$(dhpk_sessions_dir)"
    node "$PLUGIN_ROOT/scripts/dispatch-config-report.js" --summary --full-out "$SESS/dispatch-config.json" 2>/dev/null | while IFS= read -r report; do
        echo "[session-start] dispatch config: $report"
    done
fi

# Fixed dispatch delta: 4-7 lines, differences only, plus the SSOT pointer.
cat <<'DELTA'
[dhpk dispatch] Explore: always pass model: "haiku" and effort: "low" on the Agent call; never use Explore for review or judgment.
[dhpk dispatch] A skill that only says "dispatch a sub-agent": review → code-reviewer, implementation → fast-worker, docs → docs-writer, DEV QA → qa-executor, search → Explore (haiku, low).
[dhpk dispatch] Any other general-purpose dispatch must pass an explicit model, and never haiku for file edits; never haiku for qa-executor, smoke-tester, or reviewers (they issue verdicts).
[dhpk dispatch] Before each dispatch: structure decision → architect, root cause during implementation → deep-reasoner; keep the Role Default unless the problem needs a raise (model-economics "Raise effort before changing roles"); ask the user before a 3rd raise in one session.
[dhpk dispatch] Never stash, checkout, reset, or overwrite changes you did not make on your own initiative; on an explicit user request, first say they are not yours and offer a separate worktree, then comply.
[dhpk dispatch] Verify a worker handoff with `node ${CLAUDE_PLUGIN_ROOT}/com.anthropic.claude-code/scripts/cli-dispatch/verify-handoff.js` (per-file sha256 receipt) before accepting it.
[dhpk dispatch] Escalation and low-first rules: rules/model-economics.md (SSOT).
DELTA

_ledger_root="$(dhpk_root)"
_ledger_dir="$_ledger_root/.claude/artifacts/checkpoints"
for _ledger_path in "$_ledger_dir"/batch-ledger-*.md; do
    [ -f "$_ledger_path" ] || continue
    printf '[dhpk dispatch] Batch Ledger: %s\n' "$_ledger_path"
done

exit 0
