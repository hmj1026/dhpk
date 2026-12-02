#!/usr/bin/env bash
set -euo pipefail

# validate-portable-core.sh [package-dir]
# Validates the Portable Core package with both host CLIs. A missing CLI is a
# failure, never a pass. AGY_BIN names the agy executable (absolute path in CI,
# so the agy install directory never has to join PATH and cannot shadow
# `claude`); it defaults to `agy` on PATH.

package_dir="${1:-dist/plugin}"
agy_bin="${AGY_BIN:-agy}"
status=0

for cli in claude "$agy_bin"; do
  if ! command -v "$cli" > /dev/null 2>&1; then
    echo "UNAVAILABLE: $cli"
    status=1
    continue
  fi
  if ! "$cli" plugin validate --strict "$package_dir"; then
    echo "FAILED: $cli plugin validate --strict $package_dir" >&2
    status=1
  fi
done

exit "$status"
