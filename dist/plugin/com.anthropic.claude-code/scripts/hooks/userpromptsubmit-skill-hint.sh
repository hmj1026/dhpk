#!/usr/bin/env bash
# userpromptsubmit-skill-hint.sh — UserPromptSubmit hook (advisory only)
#
# Reads the incoming user prompt and, when it strongly matches a known
# workflow pattern, injects a one-line additionalContext hint suggesting the
# relevant dhpk command (exit-0 stderr is inert — see _lib/json-out.sh). Helps
# Claude surface workflows without the user memorising all 70 commands.
#
# Matching is delegated to skills/flow-guide/scripts/pre-route.sh (the same matcher
# behind the flow-drive Smart Router), so the skill-local route-table.json stays
# the single source of truth for both surfaces. This hook only owns the
# UserPromptSubmit-specific gating + the stderr formatting.
#
# PERFORMANCE CONTRACT (see docs/hook-extension.md "Hook performance convention"):
#   Cheap pure-bash gates (profile / opt-out, using the CLAUDE_PLUGIN_OPTION_*
#   env Claude Code injects plus the DHPK_* one-shot overrides) run FIRST, before
#   any subprocess. The stdin read is bounded (read -t) so a held-open stdin can't
#   consume the hooks.json timeout. The prompt-shape gates (slash-prefix, <8
#   chars) run in bash after a single jq-preferred extraction, ahead of any
#   python3. Only AFTER those gates — i.e. for a non-trivial, non-opted-out prompt
#   that is actually going to be matched — is load-project-config.sh sourced (it
#   forks python3 only when a project settings file exists) to apply project-level
#   pluginConfigs overrides; the opt-out checks are then re-evaluated against the
#   overlaid values. Net: a trivial or opted-out prompt forks zero python3; the
#   hinting path forks at most one (excluding pre-route.sh's own shared matcher).
#
# Suppressed when:
#   * profile=minimal (env CLAUDE_PLUGIN_OPTION_HOOK_PROFILE / one-shot DHPK_HOOK_PROFILE
#     / project settings.local.json hook_profile)
#   * env DHPK_DISABLE_SKILL_HINT=1
#   * userConfig.skill_hint_enabled=false (CLAUDE_PLUGIN_OPTION_SKILL_HINT_ENABLED,
#     global env or project settings overlay)
#   * prompt starts with "/" (user already invoked a specific command)
#   * prompt shorter than 8 chars (noise floor)
#   * neither jq nor python3 available (cannot parse the JSON payload)
#
# Trigger: UserPromptSubmit event (wired once in hooks/hooks.json, timeout 5s).
# Always exits 0; never blocks the prompt.

set -o pipefail

# Pure-env opt-out first: no bootstrap fork for a disabled hint.
[ "${DHPK_DISABLE_SKILL_HINT:-0}" = "1" ] && exit 0

# Physical script dir; see _lib/plugin-root.sh (ADR 0038).
_dhpk_self="$0"
while [ -L "$_dhpk_self" ]; do
    _dhpk_link="$(readlink "$_dhpk_self")"
    case "$_dhpk_link" in /*) _dhpk_self="$_dhpk_link" ;; *) _dhpk_self="$(dirname "$_dhpk_self")/$_dhpk_link" ;; esac
done
_dhpk_hooks_dir="$(cd -P "$(dirname "$_dhpk_self")" 2>/dev/null && pwd)" || exit 1
. "$_dhpk_hooks_dir/_lib/plugin-root.sh"
. "$_dhpk_hooks_dir/_lib/json-out.sh"
. "$_dhpk_hooks_dir/_lib/runtime-config.sh"

# ---- Pure-bash fast-exit gates (NO subprocess) ----
# DHPK_HOOK_PROFILE is the documented one-shot profile override (mirrors the
# pure-bash mapping load-project-config.sh applies); honour it here so an
# opted-down session exits before any fork.
PROFILE="$(dhpk_config_profile)"
[ "$PROFILE" = "minimal" ] && exit 0
[ "$(dhpk_config_bool skill_hint_enabled true)" = "false" ] && exit 0
dhpk_plugin_root "$_dhpk_hooks_dir" || exit 1
SKILLS_ROOT="$(dhpk_skills_root "$PLUGIN_ROOT")" || SKILLS_ROOT="$PLUGIN_ROOT/skills"
PRE_ROUTE="$SKILLS_ROOT/flow-guide/scripts/pre-route.sh"
[ -f "$PRE_ROUTE" ] || exit 0

# ---- Bounded stdin read (portable; degrades instead of hanging) ----
# read -d '' consumes all of stdin; -t 3 caps the wait well under the 5s
# hooks.json timeout so a stdin opened-but-not-closed exits here, not there.
# read returns non-zero at EOF (no NUL delimiter seen) — expected; ignore it.
PAYLOAD=""
IFS= read -r -d '' -t 3 PAYLOAD 2>/dev/null
[ -z "$PAYLOAD" ] && exit 0

# ---- Single-subprocess prompt extraction (jq preferred, python3 fallback) ----
# First TRUTHY value among prompt / user_prompt / message.content wins, then only
# if it is a string — mirroring the old python `d.get("prompt") or
# d.get("user_prompt") or message.content` chain followed by its isinstance(str)
# check (so a present-but-non-string .prompt yields no prompt, same as before).
PROMPT=""
if command -v jq >/dev/null 2>&1; then
    PROMPT="$(printf '%s' "$PAYLOAD" | jq -r '[.prompt, .user_prompt, (.message.content?)] | map(select(. != null and . != false and . != "" and . != 0)) | (.[0] // null) | if type == "string" then . else "" end' 2>/dev/null || true)"
elif command -v python3 >/dev/null 2>&1; then
    PROMPT="$(printf '%s' "$PAYLOAD" | python3 -I -S -c '
import json, sys
try:
    d = json.load(sys.stdin)
except Exception:
    sys.exit(0)
p = d.get("prompt") or d.get("user_prompt") or ""
if not p:
    m = d.get("message")
    if isinstance(m, dict):
        p = m.get("content") or ""
if isinstance(p, str):
    sys.stdout.write(p)
' 2>/dev/null || true)"
else
    exit 0
fi
[ -z "$PROMPT" ] && exit 0

# ---- Bash-only prompt-shape gates (slash-prefix, <8 chars) ----
# Trim surrounding whitespace, then apply the same gates the python block used.
_s="${PROMPT#"${PROMPT%%[![:space:]]*}"}"   # ltrim
_s="${_s%"${_s##*[![:space:]]}"}"           # rtrim
[ -z "$_s" ] && exit 0
case "$_s" in /*) exit 0 ;; esac
# System-generated turns (task notifications, system reminders) must never
# trigger workflow-routing hints — they are not user intent.
case "$_s" in
    *'[SYSTEM NOTIFICATION]'*|*'<task-notification>'*) exit 0 ;;
esac
# ${#_s} counts codepoints under a UTF-8 locale (the normal hook environment),
# matching the old python len(). Under a non-UTF-8 locale it counts bytes, which
# can only OVER-include a short multibyte prompt (never suppress one that should
# hint) — so behaviour parity's "no new false-skips" holds either way.
[ "${#_s}" -lt 8 ] && exit 0

# ---- Project-config overlay (only reached by a real, to-be-matched prompt) ----
# Applies project .claude/settings.local.json pluginConfigs (forks python3 only
# when such a file exists) + the DHPK_HOOK_PROFILE one-shot, then re-checks the
# opt-outs so a project that disabled the hint via settings is still honoured.
. "$_dhpk_hooks_dir/_lib/load-project-config.sh"
PROFILE="$(dhpk_config_profile)"
[ "$PROFILE" = "minimal" ] && exit 0
[ "$(dhpk_config_bool skill_hint_enabled true)" = "false" ] && exit 0

_dhpk_resolve_skill_action_command() {
    node - "$1" "$2" "$3" "$4" <<'NODE' 2>/dev/null
'use strict';
const [modulePath, prompt, tablePath, skillAction] = process.argv.slice(2);
const { createRouteResult, validateRouteResult } = require(modulePath);
const result = createRouteResult({
  argv: [prompt],
  ...(tablePath ? { routeTablePath: tablePath } : {}),
});
validateRouteResult(result);
if (result.target && result.target.skillAction === skillAction
  && result.disposition !== 'blocked' && result.disposition !== 'unavailable'
  && result.target.command.startsWith('$')) {
  process.stdout.write('/dhpk:' + result.target.command.slice(1));
}
NODE
}

# ---- Delegate the actual pattern match to the shared router ----
HINT="$(bash "$PRE_ROUTE" "$PROMPT" 2>/dev/null || true)"
case "$HINT" in
    MATCH$'\t'*)
        skill="$(printf '%s' "$HINT" | cut -f2)"
        label="$(printf '%s' "$HINT" | cut -f3)"
        skill_action="$(printf '%s' "$HINT" | cut -s -f4)"
        [ -z "$label" ] && label="$skill"
        if [ -n "$skill" ]; then
            # MATCH field 2 is target.id (kebab, no dhpk:/agent: prefix). Resolve
            # skill/command ids as-is, then retry agent:<id> so e2e-runner still
            # maps to the agent invocation class.
            invocation_class="$(node "$PLUGIN_ROOT/scripts/lib/resolve-invocation-class.js" "$skill" 2>/dev/null || true)"
            if [ -z "$invocation_class" ]; then
                invocation_class="$(node "$PLUGIN_ROOT/scripts/lib/resolve-invocation-class.js" "agent:$skill" 2>/dev/null || true)"
            fi
            bare_skill="${skill#dhpk:}"
            routed_command="/dhpk:$bare_skill"
            if [ -n "$skill_action" ]; then
                routed_command="$(_dhpk_resolve_skill_action_command "$SKILLS_ROOT/flow-guide/scripts/route-result.js" "$PROMPT" "${DHPK_ROUTE_TABLE:-}" "$skill_action")"
                [ -z "$routed_command" ] && exit 0
            fi
            case "$invocation_class" in
                explicit-only)
                    emit_additional_context "UserPromptSubmit" \
                        "[skill-hint] This prompt looks like a $label task — run $routed_command directly; do not call the generic Skill tool."
                    ;;
                agent)
                    emit_additional_context "UserPromptSubmit" \
                        "[skill-hint] This prompt looks like a $label task — dispatch agent:$bare_skill when available; if that capability is unavailable, report UNAVAILABLE and do not remap it to another workflow."
                    ;;
                implicit-eligible)
                    emit_additional_context "UserPromptSubmit" \
                        "[skill-hint] This prompt looks like a $label task — the $routed_command workflow may fit. Suggest it (or run it) if appropriate."
                    ;;
                *)
                    # Missing or malformed canonical metadata fails closed. The
                    # invocation-policy validator remains the diagnostic source.
                    ;;
            esac
        fi
        ;;
esac

exit 0
