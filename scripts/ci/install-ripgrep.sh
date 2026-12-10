#!/usr/bin/env bash
set -euo pipefail

# install-ripgrep.sh
# Installs ripgrep with apt for CI and the tag release rerun. A transient apt
# failure (for example "Unable to locate package ripgrep" right after the
# index update) repeats the whole update-and-install attempt.
#
# Environment:
#   INSTALL_RIPGREP_WAIT_SECONDS  wait between attempts (default 10; tests use 0)

max_attempts=3
wait_seconds="${INSTALL_RIPGREP_WAIT_SECONDS:-10}"

if command -v rg > /dev/null 2>&1; then
  echo "ripgrep already installed: $(command -v rg)"
  exit 0
fi

last_failed=""
attempt=1
while [ "$attempt" -le "$max_attempts" ]; do
  if ! sudo apt-get update; then
    last_failed="sudo apt-get update"
  elif ! sudo apt-get install -y ripgrep; then
    last_failed="sudo apt-get install -y ripgrep"
  else
    exit 0
  fi
  echo "ripgrep install attempt $attempt of $max_attempts failed: $last_failed" >&2
  if [ "$attempt" -lt "$max_attempts" ]; then
    sleep "$wait_seconds"
  fi
  attempt=$((attempt + 1))
done

echo "ripgrep installation failed after $max_attempts attempts; last failing command: $last_failed" >&2
exit 1
