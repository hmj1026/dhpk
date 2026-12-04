#!/usr/bin/env bash
set -euo pipefail

# Executable CI preflight for generated and release-shaped changes.
# Replaces the manual shell recipe previously embedded in
# docs/agent-guidance/plugin-development.md.

usage() {
  cat <<'EOF'
Usage: scripts/maintainer/ci-preflight.sh [--sync-only]

Stages canonical-source verification and provenance-bound platform package
generation outside the checkout.

Required environment variables (unless --sync-only is passed):
  DHPK_PREFLIGHT_BASE_SHA             Base commit SHA for B..S
  DHPK_PREFLIGHT_BASE_REF             Base ref used to route the source plan
  DHPK_PREFLIGHT_CLASSIFICATION_FILE  Reviewed B..S classification JSON path
  DHPK_PACKAGE_VERSION                Package version for generated artifacts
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
: "${DHPK_PREFLIGHT_CLASSIFICATION_FILE:?Set the independently reviewed B..S classification JSON}"
: "${DHPK_PACKAGE_VERSION:?Set the package version for generated artifacts}"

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
  --classification-file "$DHPK_PREFLIGHT_CLASSIFICATION_FILE" \
  --out "$dhpk_plan_file"

dhpk_surfaces_csv=$(node -e 'const fs = require("node:fs"); const plan = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); process.stdout.write(plan.packageSurfaces.join(","));' "$dhpk_plan_file")
dhpk_validate_args=(
  --plan "$dhpk_plan_file"
  --base-sha "$DHPK_PREFLIGHT_BASE_SHA"
  --head-sha "$dhpk_source_sha"
  --checkout-sha "$dhpk_source_sha"
  --base-ref "$DHPK_PREFLIGHT_BASE_REF"
  --classification-file "$DHPK_PREFLIGHT_CLASSIFICATION_FILE"
  --require-clean
)
if [[ -n "$dhpk_surfaces_csv" ]]; then
  dhpk_validate_args+=(--surfaces "$dhpk_surfaces_csv")
fi
node scripts/ci/ci-plan.js validate "${dhpk_validate_args[@]}"

dhpk_packages=$(mktemp -d /tmp/dhpk-packages.XXXXXX)
dhpk_packages=$(cd "$dhpk_packages" && pwd -P)
dhpk_surfaces=()
if [[ -n "$dhpk_surfaces_csv" ]]; then
  IFS=, read -r -a dhpk_surfaces <<< "$dhpk_surfaces_csv"
  for surface in "${dhpk_surfaces[@]}"; do
    bin/dhpk distribution "$surface" generate \
      --output "$dhpk_packages/$surface" --version="$DHPK_PACKAGE_VERSION" --json
  done
fi

echo "preflight_plan=$dhpk_plan_file"
echo "preflight_packages=$dhpk_packages"
echo "preflight_surfaces=$dhpk_surfaces_csv"
