#!/usr/bin/env bash
set -euo pipefail

# Installs one pinned ripgrep release for CI and the tag release rerun. A
# download with a hash check takes about a second; apt took 13 seconds in each
# test shard and depended on the archive sources of the runner image (#1833).

version="15.1.0"
sha256="1c9297be4a084eea7ecaedf93eb03d058d6faae29bbc57ecdaf5063921491599"

if command -v rg > /dev/null 2>&1; then
  echo "ripgrep already installed: $(command -v rg)"
  exit 0
fi

name="ripgrep-${version}-x86_64-unknown-linux-musl"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

curl -fsSL --retry 3 --retry-all-errors --max-time 60 -o "$work/$name.tar.gz" \
  "https://github.com/BurntSushi/ripgrep/releases/download/${version}/$name.tar.gz"
echo "${sha256}  $work/$name.tar.gz" | sha256sum -c -
tar -xzf "$work/$name.tar.gz" -C "$work"
sudo install -m 0755 "$work/$name/rg" /usr/local/bin/rg

installed="$(rg --version)"
if [[ "$installed" != "ripgrep $version "* ]]; then
  echo "expected ripgrep $version, but rg reports: $installed" >&2
  exit 1
fi
