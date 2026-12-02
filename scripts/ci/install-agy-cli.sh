#!/usr/bin/env bash
set -euo pipefail

# install-agy-cli.sh <install-dir>
# Installs the latest agy CLI with the official installer. The installer only
# serves the latest release and verifies its own SHA-512, so the version file
# next to this script is a warning baseline, not a pin.

if [ "$#" -ne 1 ] || [ -z "$1" ]; then
  echo "Usage: $0 <install-dir>" >&2
  exit 2
fi

install_dir="$1"
script_dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
baseline_file="$script_dir/agy-cli-version.txt"
installer_url="https://antigravity.google/cli/install.sh"

work_dir=$(mktemp -d)
trap 'rm -rf "$work_dir"' EXIT
installer_file="$work_dir/install.sh"

mkdir -p "$install_dir"
curl -fsSL -o "$installer_file" "$installer_url"
AGY_CLI_DISABLE_AUTO_UPDATE=true bash "$installer_file" --dir "$install_dir"

agy_bin="$install_dir/agy"
if [ ! -x "$agy_bin" ]; then
  agy_bin=$(PATH="$install_dir:$PATH" command -v agy || true)
fi
if [ -z "$agy_bin" ]; then
  echo "agy was not found after installation in $install_dir" >&2
  exit 1
fi

installed_version=$(AGY_CLI_DISABLE_AUTO_UPDATE=true "$agy_bin" --version)
echo "$installed_version"

baseline=$(tr -d '[:space:]' < "$baseline_file")
if [[ "$installed_version" != *"$baseline"* ]]; then
  echo "::warning::agy CLI version differs from baseline $baseline: $installed_version"
fi
