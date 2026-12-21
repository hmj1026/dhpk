#!/usr/bin/env bash
set -euo pipefail

# install-ripgrep.sh
# Installs ripgrep with apt for CI and the tag release rerun.
#
# Some hosted runners start without an Ubuntu archive apt source
# (actions/runner-images#15501): "apt-get update" succeeds but ripgrep is not in
# the index, so repeating the same commands does not help there. In that case
# the script prints the apt source state, adds one fallback source and tries
# again. If a third-party source breaks the update but ripgrep is indexed,
# warn and try installing immediately without adding a fallback source.
#
# Environment:
#   INSTALL_RIPGREP_WAIT_SECONDS  wait between attempts (default 10; tests use 0)
#   INSTALL_RIPGREP_APT_DIR       apt configuration directory (default /etc/apt; tests only)
#   INSTALL_RIPGREP_OS_RELEASE    os-release file (default /etc/os-release; tests only)

max_attempts=3
wait_seconds="${INSTALL_RIPGREP_WAIT_SECONDS:-10}"
apt_dir="${INSTALL_RIPGREP_APT_DIR:-/etc/apt}"
os_release="${INSTALL_RIPGREP_OS_RELEASE:-/etc/os-release}"
fallback_source="$apt_dir/sources.list.d/dhpk-ubuntu-archive.sources"

report_apt_source_state() {
  {
    echo "apt source state:"
    ls -l "$apt_dir/sources.list.d" "$apt_dir/apt-mirrors.txt" || true
    apt-cache policy || true
  } >&2
}

add_fallback_source() {
  local codename="" key value
  if [ -r "$os_release" ]; then
    while IFS='=' read -r key value; do
      if [ "$key" = "VERSION_CODENAME" ]; then
        codename="${value//\"/}"
      fi
    done < "$os_release"
  fi
  if [ -z "$codename" ]; then
    echo "cannot add the fallback apt source: no VERSION_CODENAME in $os_release" >&2
    return 1
  fi
  printf '%s\n' \
    "Types: deb" \
    "URIs: https://archive.ubuntu.com/ubuntu/" \
    "Suites: $codename $codename-updates $codename-security" \
    "Components: main universe" \
    "Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg" \
    | sudo tee "$fallback_source" > /dev/null || return 1
  echo "::warning::ripgrep was not in the apt package index; added fallback apt source $fallback_source (actions/runner-images#15501)"
}

if command -v rg > /dev/null 2>&1; then
  echo "ripgrep already installed: $(command -v rg)"
  exit 0
fi

fallback_tried=false
attempt=1
while [ "$attempt" -le "$max_attempts" ]; do
  last_failed=""
  update_ok=true
  if ! sudo apt-get update; then
    update_ok=false
    if apt-cache show ripgrep > /dev/null 2>&1; then
      echo "::warning::sudo apt-get update failed; trying ripgrep from the existing package index"
    else
      last_failed="sudo apt-get update"
    fi
  fi
  if [ -z "$last_failed" ]; then
    if sudo apt-get install -y ripgrep; then
      exit 0
    fi
    last_failed="sudo apt-get install -y ripgrep"
  fi
  echo "ripgrep install attempt $attempt of $max_attempts failed: $last_failed" >&2

  if [ "$fallback_tried" = false ] \
    && [ "$update_ok" = true ] \
    && ! apt-cache show ripgrep > /dev/null 2>&1; then
    fallback_tried=true
    echo "ripgrep is not in the apt package index after a successful update: no Ubuntu archive source is in use on this runner" >&2
    report_apt_source_state
    if add_fallback_source; then
      continue
    fi
  fi

  if [ "$attempt" -lt "$max_attempts" ]; then
    sleep "$wait_seconds"
  fi
  attempt=$((attempt + 1))
done

report_apt_source_state
echo "ripgrep installation failed after $max_attempts attempts; last failing command: $last_failed" >&2
if [ "$fallback_tried" = true ]; then
  echo "the fallback apt source $fallback_source did not make ripgrep installable" >&2
fi
exit 1
