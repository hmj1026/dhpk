#!/usr/bin/env bash
# session-start.sh — print the fixed core dispatch delta and open ledger pointers (#1297, #1768).
# The delta is the always-read channel for the model/effort rules the main
# session needs at dispatch time (built-in Explore, general-purpose, role
# reassignment); the tier map and escalation rules stay in
# rules/model-economics.md (SSOT). Core SessionStart owns no module activation,
# snapshots, health
# checks, learning, or Docker probes. The delta is static text; the only project
# inspection is a read-only listing of existing batch ledgers, each classified
# as malformed, finished, or open from the ledger text and one local git ref
# listing (no network, no tracker lookup; ledgers are never modified). After /clear,
# scripts/batch-ledger.js names the one ledger that the cleared conversation checked.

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

_session_source=""
case "$(dhpk_read_payload | tr -d ' \t\r\n')" in *'"source":"clear"'*) _session_source="clear" ;; esac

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
[dhpk dispatch] Explore: always pass model: "haiku" and effort: "low" on the Agent call; send it read-only lookups (3 or more grep or read steps in a row, FAIL lines in a test or CI log, issue or PR state checks); never use Explore for review or judgment.
[dhpk dispatch] A skill that only says "dispatch a sub-agent": review → code-reviewer, implementation → fast-worker, docs → docs-writer, DEV QA → qa-executor, search → Explore (haiku, low).
[dhpk dispatch] Omit model and effort for a dhpk role with a Role Default in its frontmatter (flow-guide implementation-dispatch). A general-purpose dispatch must pass an explicit model, and never haiku for file edits. qa-executor and smoke-tester issue verdicts: never pass haiku.
[dhpk dispatch] Before each dispatch: structure decision → architect, root cause during implementation → deep-reasoner; keep the Role Default unless the problem needs a raise (model-economics "Raise effort before changing roles"); ask the user before a 3rd raise in one session.
[dhpk dispatch] Never stash, checkout, reset, or overwrite changes you did not make on your own initiative; on an explicit user request, first say they are not yours and offer a separate worktree, then comply.
[dhpk dispatch] Verify a worker handoff with `node ${CLAUDE_PLUGIN_ROOT}/com.anthropic.claude-code/scripts/cli-dispatch/verify-handoff.js` (per-file sha256 receipt) before accepting it.
[dhpk dispatch] Escalation and low-first rules: rules/model-economics.md (SSOT).
DELTA

# Classify a ledger from its own text. Prints "malformed", "empty" (no task row), or "ok" followed by
# one name per line (backticks and spaces removed; each branch cell and every
# suffix after a slash). Branch cells are data only; nothing here evaluates them.
# Rule A: in a Tasks section a pipe may appear only on the first contiguous
# table; any other pipe line (fenced or not) sets unclear. Rule B: any code
# fence line anywhere sets unclear. Rule D: any other spelling of a Tasks heading
# (case, #, trailing # or :, setext) sets unclear. "ok" alone means unclear (the ledger stays open).
_ledger_parse() {
    awk '
        function trim(s) { gsub(/^[ \t\r]+|[ \t\r]+$/, "", s); return s }
        { f = trim($0) }
        {
            k = f; sub(/^#+/, "", k); k = trim(k); sub(/#+$/, "", k); k = trim(k); sub(/:+$/, "", k); k = trim(k)
            if (tolower(k) == "tasks" && !(/^## / && trim(substr($0, 4)) == "Tasks")) unclear = 1
        }
        in_tasks && index($0, "|") && (done_table || substr(f, 1, 1) != "|") && !/^## / { unclear = 1 }
        substr(f, 1, 3) == "```" || substr(f, 1, 3) == "~~~" {
            unclear = 1
            m = substr(f, 1, 1)
            if (!fence) fence = m
            else if (fence == m) fence = ""
            next
        }
        fence != "" { next }
        /^## / {
            h = trim(substr($0, 4))
            if (h == "Tasks" && seen["Tasks"]) unclear = 1
            seen[h] = 1; in_tasks = (h == "Tasks"); next
        }
        in_tasks && done_table { next }
        in_tasks {
            line = trim($0)
            if (substr(line, 1, 1) != "|") { if (in_table) done_table = 1; next }
            sub(/^\|/, "", line); sub(/\|$/, "", line)
            n = split(line, c, "|")
            if (!in_table) {
                in_table = 1
                want[1] = "task"; want[2] = "worker"; want[3] = "branch"; want[4] = "worktree"; want[5] = "next step"
                hdr_ok = (n == 5)
                for (i = 1; hdr_ok && i <= 5; i++) if (trim(c[i]) != want[i]) hdr_ok = 0
                next
            }
            if (line ~ /^[ \t|:-]*$/) next
            rows++
            if (n != 5) { unclear = 1; next }
            b = trim(c[3]); gsub(/`/, "", b); b = trim(b)
            if (b == "") next
            if (b ~ /^[0-9]+$/ || b !~ /^[A-Za-z0-9._\/-]+$/ || b !~ /[A-Za-z0-9]/ || tolower(b) ~ /^(n\/a|na|none|tbd|todo|null)$/) unclear = 1
            branches[++nb] = b
        }
        END {
            if (!seen["Tasks"] || !seen["Open decisions"] || !seen["Resume"] || !in_table || !hdr_ok) { print "malformed"; exit }
            if (!unclear && !rows) { print "empty"; exit }
            print "ok"
            if (unclear) exit
            for (i = 1; i <= nb; i++) {
                s = branches[i]; print s
                while ((k = index(s, "/")) > 0) { s = substr(s, k + 1); if (s != "") print s }
            }
        }
    ' "$1" 2>/dev/null
}

# One local git call for all ledgers: newline-delimited set of branch names
# (local, and remote-tracking with and without the remote prefix).
_ledger_names=""
_ledger_names_state=""
_ledger_load_names() {
    [ -n "$_ledger_names_state" ] && return
    _ledger_names_state=fail
    [ -e "$_ledger_root/.git" ] || return
    local refs ref
    refs="$(git -C "$_ledger_root" for-each-ref --format='%(refname)' refs/heads refs/remotes 2>/dev/null)" || return
    _ledger_names=$'\n'
    while IFS= read -r ref; do
        case "$ref" in
            refs/heads/*) _ledger_names+="${ref#refs/heads/}"$'\n' ;;
            refs/remotes/*/HEAD) ;;
            refs/remotes/*/*)
                ref="${ref#refs/remotes/}"
                _ledger_names+="$ref"$'\n'"${ref#*/}"$'\n' ;;
        esac
    done <<<"$refs"
    _ledger_names_state=ok
}

# Rule C: names compare ignoring letter case (nocasematch, restored on every
# path); the parser already supplies each slash-suffix of a cell as a name.
_ledger_any_branch_exists() {
    local name was_nocase=""
    shopt -q nocasematch && was_nocase=1
    shopt -s nocasematch
    for name in "$@"; do
        case "$_ledger_names" in
            *$'\n'"$name"$'\n'*) [ -n "$was_nocase" ] || shopt -u nocasematch; return 0 ;;
        esac
    done
    [ -n "$was_nocase" ] || shopt -u nocasematch
    return 1
}

_ledger_root="$(dhpk_root)"
_ledger_dir="$_ledger_root/.claude/artifacts/checkpoints"
if [ "$_session_source" = "clear" ] && [ -f "$_ledger_dir/next-ledger.json" ]; then
    _ledger_claimed="$(node "$PLUGIN_ROOT/scripts/batch-ledger.js" claim "$_ledger_dir" 2>/dev/null)"
    if [ -n "$_ledger_claimed" ]; then
        printf '[dhpk dispatch] %s\n' "$_ledger_claimed"
        exit 0
    fi
fi
for _ledger_path in "$_ledger_dir"/batch-ledger-*.md; do
    [ -f "$_ledger_path" ] || continue
    _ledger_state="open"
    _ledger_branches=()
    _ledger_first=1
    while IFS= read -r _ledger_row; do
        if [ -n "$_ledger_first" ]; then
            _ledger_first=""
            [ "$_ledger_row" = "ok" ] || _ledger_state="$_ledger_row"
            continue
        fi
        _ledger_branches+=("$_ledger_row")
    done < <(_ledger_parse "$_ledger_path")
    if [ "$_ledger_state" = "open" ] && [ "${#_ledger_branches[@]}" -gt 0 ]; then
        _ledger_load_names
        if [ "$_ledger_names_state" = "ok" ] && ! _ledger_any_branch_exists "${_ledger_branches[@]}"; then
            _ledger_state="finished"
        fi
    fi
    case "$_ledger_state" in
        malformed) printf '[dhpk dispatch] Batch Ledger: %s malformed: needs level-2 headings Tasks, Open decisions, Resume and a Tasks table with columns task | worker | branch | worktree | next step; fix or delete it\n' "$_ledger_path" ;;
        empty) printf '[dhpk dispatch] Batch Ledger: %s has no task row: add the remaining work, or delete this file when none remains\n' "$_ledger_path" ;;
        finished) printf '[dhpk dispatch] Batch Ledger: %s finished: no listed branch exists; delete this file\n' "$_ledger_path" ;;
        *) printf '[dhpk dispatch] Batch Ledger: %s\n' "$_ledger_path" ;;
    esac
done

exit 0
