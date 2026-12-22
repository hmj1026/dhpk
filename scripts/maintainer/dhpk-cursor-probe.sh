#!/usr/bin/env bash
# Purpose: repeatable dhpk Cursor / Grok Build consumer load probe. Two paths,
# one success is enough: the legacy cursor-agent (date build) through
# scripts/release/cursor-agent-probe.js, and grok -p with --plugin-dir.
#
# Variables:
#   SCRATCH       evidence directory (default: ./.scratch/dhpk-cursor-probe-<time>)
#   DHPK_ROOT     dhpk checkout with the probe script (default: this script's checkout)
#   DHPK_AGENT, DHPK_CURSOR_PKG    plugin package directories
#   DHPK_CURSOR_PROBE_TIMEOUT_MS   limit for the official probe (default 60000)
#   DHPK_PROBE_TIMEOUT_SECONDS     limit for grok (default 180); needs timeout or gtimeout
#
# Exit codes: 0 one path succeeded, 1 at least one path ran and none succeeded,
# 2 a plugin package directory is missing, 3 both paths unavailable (none ran).
set -u
unset CDPATH

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DHPK_ROOT="${DHPK_ROOT:-$(cd "$SCRIPT_DIR/../.." && pwd)}"
DHPK_AGENT="${DHPK_AGENT:-$HOME/.cursor/plugins/local/dhpk-agent}"
DHPK_CURSOR_PKG="${DHPK_CURSOR_PKG:-$HOME/.cursor/plugins/local/dhpk-cursor}"
PROBE_TIMEOUT_MS="${DHPK_CURSOR_PROBE_TIMEOUT_MS:-60000}"
GROK_LIMIT="${DHPK_PROBE_TIMEOUT_SECONDS:-180}"
SCRATCH="${SCRATCH:-$PWD/.scratch/dhpk-cursor-probe-$(date -u +%Y%m%dT%H%M%SZ)}"

mkdir -p "$SCRATCH" || exit 1
LOG="$SCRATCH/run.log"

log() {
  printf '%s\n' "$*" | tee -a "$LOG"
}

# Newest version directory (names are dates) that holds an executable.
legacy_cursor_bin() {
  local dir found=""
  for dir in "$HOME/.local/share/cursor-agent/versions"/*; do
    [ -f "$dir/cursor-agent" ] && [ -x "$dir/cursor-agent" ] && found="$dir/cursor-agent"
  done
  [ -n "$found" ] && printf '%s' "$found"
}

TIMEOUT_BIN=""
if command -v timeout >/dev/null 2>&1; then
  TIMEOUT_BIN="timeout"
elif command -v gtimeout >/dev/null 2>&1; then
  TIMEOUT_BIN="gtimeout"
fi

OFFICIAL_OK=0
GROK_OK=0
ANY_RAN=0

log "=== dhpk-cursor-probe ==="
log "started: $(date -u +%Y-%m-%dT%H:%M:%SZ)"
log "scratch: $SCRATCH"
log "dhpk_root: $DHPK_ROOT"
log "agent_package: $DHPK_AGENT"
log "cursor_package: $DHPK_CURSOR_PKG"

if [ ! -d "$DHPK_AGENT" ] || [ ! -d "$DHPK_CURSOR_PKG" ]; then
  log "ERROR: missing plugin package directory (install dhpk cursor surface first)"
  exit 2
fi

PROBE_JS="$DHPK_ROOT/scripts/release/cursor-agent-probe.js"
LEGACY_BIN="$(legacy_cursor_bin)"

if [ ! -f "$PROBE_JS" ]; then
  OFFICIAL_NOTE="unavailable (missing $PROBE_JS; set DHPK_ROOT)"
elif [ -z "$LEGACY_BIN" ]; then
  OFFICIAL_NOTE="unavailable (no legacy cursor-agent under $HOME/.local/share/cursor-agent/versions)"
else
  log ""
  log "--- official launch-scoped probe (legacy Cursor CLI) ---"
  log "executable: $LEGACY_BIN"
  PROBE_OUT="$SCRATCH/official-probe.json"
  ANY_RAN=1
  PATH="$(dirname "$LEGACY_BIN"):$PATH" node "$PROBE_JS" \
    --agent-package "$DHPK_AGENT" \
    --cursor-package "$DHPK_CURSOR_PKG" \
    --timeout-ms "$PROBE_TIMEOUT_MS" \
    --max-output-bytes 262144 \
    >"$PROBE_OUT" 2>"$PROBE_OUT.stderr" </dev/null
  PROBE_EC=$?
  log "probe_exit=$PROBE_EC"
  cat "$PROBE_OUT" "$PROBE_OUT.stderr" >>"$LOG"
  if [ "$PROBE_EC" -eq 0 ] && jq -s -e 'length == 1 and (.[0]
      | .status == "PASS" and (.reason_code // .reasonCode) == "READY")' \
    "$PROBE_OUT" >/dev/null 2>&1; then
    OFFICIAL_OK=1
    OFFICIAL_NOTE="PASS/READY"
  else
    OFFICIAL_NOTE="failed (probe_exit=$PROBE_EC, see $PROBE_OUT)"
  fi
fi

if ! command -v grok >/dev/null 2>&1; then
  GROK_NOTE="unavailable (grok not on PATH)"
elif [ -z "$TIMEOUT_BIN" ]; then
  GROK_NOTE="unavailable (neither timeout nor gtimeout on PATH)"
else
  log ""
  log "--- Grok Build smoke (grok --plugin-dir) ---"
  GROK_OUT="$SCRATCH/grok-smoke.txt"
  ANY_RAN=1
  # The prompt never contains the marker, so an echoed prompt cannot pass.
  "$TIMEOUT_BIN" -k 5 "$GROK_LIMIT" grok \
    -p 'Reply with one line: the words DHPK CURSOR SMOKE OK joined by underscores.' \
    --plugin-dir "$DHPK_AGENT" \
    --plugin-dir "$DHPK_CURSOR_PKG" \
    >"$GROK_OUT" 2>"$GROK_OUT.stderr" </dev/null
  GROK_EC=$?
  log "grok_exit=$GROK_EC"
  cat "$GROK_OUT" "$GROK_OUT.stderr" >>"$LOG"
  if [ "$GROK_EC" -eq 124 ] || [ "$GROK_EC" -eq 137 ]; then
    GROK_NOTE="failed (timed out after ${GROK_LIMIT}s)"
  elif [ "$GROK_EC" -eq 0 ] && grep -Fq DHPK_CURSOR_SMOKE_OK "$GROK_OUT"; then
    GROK_OK=1
    GROK_NOTE="smoke OK"
  else
    GROK_NOTE="failed (grok_exit=$GROK_EC)"
  fi
fi

log ""
log "=== summary ==="
log "official_probe: $OFFICIAL_NOTE"
log "grok_smoke: $GROK_NOTE"
log "log_file: $LOG"

if [ "$OFFICIAL_OK" -eq 1 ] || [ "$GROK_OK" -eq 1 ]; then
  log "overall: OK (at least one probe path succeeded)"
  exit 0
fi

if [ "$ANY_RAN" -eq 0 ]; then
  log "overall: UNAVAILABLE (neither probe path could run)"
  exit 3
fi

log "overall: FAIL (neither official READY nor grok smoke succeeded)"
exit 1
