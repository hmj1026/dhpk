#!/bin/bash
# Adapter for the contained external-CLI transport.
#
# Usage: run-grok.sh <read-only|workspace-write> <workdir> <prompt-file> <model> [effort]
#
# An attested context file is required in DHPK_CLI_TRANSPORT_CONTEXT. This adapter owns only Grok argv
# construction; the Python runner owns execution, timeout classification,
# redaction, scope observation, and contained receipts.
set -euo pipefail
# Without its own trap, bash ignores a SIGINT that ends no child, and the CLI would start.
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
PATH=/usr/bin:/bin
export PATH
SYSTEM_PYTHON3=/usr/bin/python3

SCRIPT_DIR="${BASH_SOURCE[0]%/*}"
[ "$SCRIPT_DIR" = "${BASH_SOURCE[0]}" ] && SCRIPT_DIR=.
SCRIPT_DIR="$(CDPATH= cd "$SCRIPT_DIR" 2>/dev/null && pwd -P)" || exit 78
PREPARE="$SCRIPT_DIR/../transport/prepare-cli-request.py"
RUNNER="$SCRIPT_DIR/../transport/run-cli-transport.py"

usage() {
  cat <<'EOF'
Usage:
  run-grok.sh <read-only|workspace-write> <workdir> <prompt-file> <model> [effort]
  The caller must provide DHPK_CLI_TRANSPORT_CONTEXT pointing to its 0600
  dhpk.cli.context.v1 file. A legacy call without that attestation is BLOCKED.
EOF
}

if [ "$#" -lt 4 ] || [ "$#" -gt 5 ]; then
  echo "run-grok.sh: expected 4-5 arguments, got $#" >&2
  usage >&2
  exit 2
fi
MODE="$1"; WORKDIR="$2"; PROMPT_FILE="$3"; MODEL="$4"; EFFORT="${5:-}"
case "$MODE" in
  read-only|workspace-write) ;;
  *) echo "run-grok.sh: invalid mode '$MODE' (expected read-only or workspace-write)" >&2; exit 2 ;;
esac
WORKDIR_ABS="$(cd "$WORKDIR" 2>/dev/null && pwd)" || true
if [ -z "$WORKDIR_ABS" ]; then
  echo "run-grok.sh: workdir does not exist or is not a directory: $WORKDIR" >&2
  exit 2
fi
if [ ! -f "$PROMPT_FILE" ]; then
  echo "run-grok.sh: prompt file not found: $PROMPT_FILE" >&2
  exit 2
fi
if [ -z "$MODEL" ]; then
  echo "run-grok.sh: model argument is required (see 'grok models')" >&2
  exit 2
fi
if [ -z "${DHPK_CLI_TRANSPORT_CONTEXT:-}" ]; then
  echo "run-grok.sh: BLOCKED: attested DHPK_CLI_TRANSPORT_CONTEXT is required; legacy authority is never inferred." >&2
  exit 65
fi
if [ ! -x "$SYSTEM_PYTHON3" ]; then
  echo "run-grok.sh: BLOCKED: the fixed system python3 transport runtime is unavailable." >&2
  exit 65
fi
if [ ! -f "$PREPARE" ] || [ ! -f "$RUNNER" ]; then
  echo "run-grok.sh: BLOCKED: cli transport runtime is unavailable." >&2
  exit 65
fi

umask 077
REQUEST_FILE="$(mktemp "${TMPDIR:-/tmp}/dhpk-grok-request.XXXXXX")"
trap 'rm -f "$REQUEST_FILE"' EXIT

PREPARE_ARGS=(--context "$DHPK_CLI_TRANSPORT_CONTEXT" --provider grok --mode "$MODE"
  --workdir "$WORKDIR_ABS" --prompt-file "$PROMPT_FILE" --model "$MODEL" --effort "$EFFORT")
if ! "$SYSTEM_PYTHON3" -I "$PREPARE" --bootstrap-python "$SYSTEM_PYTHON3" "${PREPARE_ARGS[@]}" > "$REQUEST_FILE"; then
  exit 65
fi
# exec discards the EXIT trap above, so the runner removes the request file
# itself (--consume-request) right after reading it; exit codes and signals
# reach the caller unchanged because no wrapper shell stays in between.
exec "$SYSTEM_PYTHON3" -I "$RUNNER" --request "$REQUEST_FILE" --consume-request
