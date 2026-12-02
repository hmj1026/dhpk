#!/usr/bin/env bash
set -euo pipefail

# validate-portable-core.sh
# Validates the Portable Core package with both host CLIs. A missing CLI is a
# failure, never a pass.

package_dir="${1:-dist/plugin}"
status=0

for cli in claude agy; do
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
