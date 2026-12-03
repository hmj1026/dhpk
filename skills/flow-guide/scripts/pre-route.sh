#!/usr/bin/env bash
# pre-route.sh — skill-local deterministic matcher for flow-guide.
# dhpk-stage-ids: pre-route
#
# Match a free-text request against references/route-table.json (typed
# targets) and report the first hit. Always exits 0.
#
# Usage:
#   pre-route.sh "<query text>"        # query as args
#   echo "<query>" | pre-route.sh      # or on stdin (when no args given)
#
# Output (exactly one line, tab-separated):
#   MATCH<TAB><id><TAB><label>[<TAB><skillAction>]   first matching route
#   NO_MATCH                     nothing matched (caller should classify deliberately)
#   NO_QUERY                     no query text supplied
#
# Override the table path with DHPK_ROUTE_TABLE (used by tests).

set -o pipefail

SKILL_ROOT="$(cd "$(dirname "$0")/.." && pwd -P)"
ROUTE_TABLE="${DHPK_ROUTE_TABLE:-$SKILL_ROOT/references/route-table.json}"

# Query: prefer positional args; fall back to stdin only when no args are
# given, so an explicit empty argument never blocks on an inherited stdin.
QUERY="$*"
if [ "$#" -eq 0 ] && [ ! -t 0 ]; then
    QUERY="$(cat 2>/dev/null || true)"
fi
if [ -z "${QUERY//[[:space:]]/}" ]; then
    echo "NO_QUERY"
    exit 0
fi

if [ ! -f "$ROUTE_TABLE" ] || ! command -v python3 >/dev/null 2>&1; then
    echo "NO_MATCH"
    exit 0
fi

QUERY="$QUERY" ROUTE_TABLE="$ROUTE_TABLE" python3 -I -S -c '
import json, os, re, sys

q = os.environ.get("QUERY", "")
try:
    with open(os.environ["ROUTE_TABLE"], encoding="utf-8") as f:
        table = json.load(f)
except Exception:
    print("NO_MATCH")
    sys.exit(0)

for rule in table.get("rules", []):
    pat = rule.get("pattern")
    target = rule.get("target") if isinstance(rule.get("target"), dict) else {}
    ident = target.get("id")
    kind = target.get("kind")
    label = rule.get("label") or ident
    if not pat or not ident:
        continue
    _ = kind
    try:
        if re.search(pat, q, re.IGNORECASE):
            action = target.get("skillAction")
            if "skillAction" in target:
                if kind != "skill" or not isinstance(action, str) or not re.fullmatch(r"[a-z0-9]+(?:-[a-z0-9]+)*", action):
                    print("NO_MATCH")
                    sys.exit(0)
                print("MATCH\t" + ident + "\t" + label + "\t" + action)
            else:
                print("MATCH\t" + ident + "\t" + label)
            sys.exit(0)
    except re.error:
        continue
print("NO_MATCH")
' 2>/dev/null || echo "NO_MATCH"

exit 0
