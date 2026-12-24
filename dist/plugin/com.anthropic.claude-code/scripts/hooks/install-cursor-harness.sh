#!/usr/bin/env bash
# install-cursor-harness.sh — remove or recover a project's Cursor project sync.
#
# The project sync is retired (ADR-0045). Every form but --uninstall and
# --recover ends with RETIRED_ROUTE (exit 2) and names the native Cursor step;
# `--plan --json` also prints the blocked plan envelope.
#
# Usage:
#   install-cursor-harness.sh --uninstall       remove unchanged owned entries
#   install-cursor-harness.sh --recover         finish an interrupted or incomplete transaction, then stop
#
# This script selects the Cursor Host and hands every option to
# install-codex-skills.sh, which execs the JS installer (project lock,
# Projection Journal, hash-cache drift warnings). Node.js is required.

set -euo pipefail

for arg in "$@"; do
    case "$arg" in
        --help|-h)
            sed -n '2,/^$/{/^$/!p;}' "$0"
            exit 0
            ;;
    esac
done

export DHPK_HARNESS_KIND="${DHPK_HARNESS_KIND:-cursor}"
export DHPK_SRC_REL="${DHPK_SRC_REL:-cursor}"
export DHPK_DEST_REL="${DHPK_DEST_REL:-.cursor}"
export DHPK_SOURCE_KINDS="${DHPK_SOURCE_KINDS:-skills,agents,rules,commands}"
export DHPK_INSTALLER_NAME="${DHPK_INSTALLER_NAME:-install-cursor-harness}"
exec bash "$(cd "$(dirname "$0")" && pwd)/install-codex-skills.sh" "$@"
