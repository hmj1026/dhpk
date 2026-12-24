#!/usr/bin/env bash
set -euo pipefail

# Executable CI preflight for generated and release-shaped changes.
# Replaces the manual shell recipe that was previously embedded in guidance prose.

usage() {
  cat <<'EOF'
Usage: scripts/maintainer/ci-preflight.sh [--sync-only]

Stages canonical-source verification and writes the CI plan outside the
checkout.

Required environment variables (unless --sync-only is passed):
  DHPK_PREFLIGHT_BASE_SHA             Base commit SHA for B..S
  DHPK_PREFLIGHT_BASE_REF             Base ref used to route the source plan
EOF
}

if [[ "${1:-}" == "--help" || "${1:-}" == "-h" ]]; then
  usage
  exit 0
fi

if [[ "${1:-}" == "--sync-only" ]]; then
  node scripts/ci/sync-skill-resources.js --write
  node scripts/ci/gen-skill-usage.js --write
  node scripts/ci/gen-distribution-inventory.js --check
  node scripts/ci/sync-skill-resources.js --check
  git diff --check
  exit 0
fi

: "${DHPK_PREFLIGHT_BASE_SHA:?Set the base commit SHA for B..S}"
: "${DHPK_PREFLIGHT_BASE_REF:?Set the base ref used to route this source plan}"

node scripts/maintainer/verification-run.js preflight \
  --root "$PWD" --base "$DHPK_PREFLIGHT_BASE_SHA" --base-ref "$DHPK_PREFLIGHT_BASE_REF"

dhpk_source_sha=$(git rev-parse HEAD)
dhpk_preflight_dir=$(mktemp -d /tmp/dhpk-ci-preflight.XXXXXX)
dhpk_preflight_dir=$(cd "$dhpk_preflight_dir" && pwd -P)
dhpk_plan_file="$dhpk_preflight_dir/ci-plan.json"

node scripts/ci/ci-plan.js plan \
  --base-sha "$DHPK_PREFLIGHT_BASE_SHA" \
  --head-sha "$dhpk_source_sha" \
  --checkout-sha "$dhpk_source_sha" \
  --base-ref "$DHPK_PREFLIGHT_BASE_REF" \
  --out "$dhpk_plan_file"

node scripts/ci/ci-plan.js validate \
  --plan "$dhpk_plan_file" \
  --base-sha "$DHPK_PREFLIGHT_BASE_SHA" \
  --head-sha "$dhpk_source_sha" \
  --checkout-sha "$dhpk_source_sha" \
  --base-ref "$DHPK_PREFLIGHT_BASE_REF" \
  --require-clean

echo "preflight_plan=$dhpk_plan_file"
