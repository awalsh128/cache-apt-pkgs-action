#!/usr/bin/env bash
# Checks a package version list output of the action (e.g. `rolldice=1.16-1build3,xdot=1.3-1`).
#
# The package names and their order must equal EXPECTED_NAMES (space separated). Each version must be
# the one dpkg reports as installed, so an Ubuntu package update does not fail the check.
#
# A dependency the runner image already had is listed only when apt had to upgrade it, which depends on
# how far the image is behind the archive. With INSTALLED_BEFORE set, such packages may be listed too.
#
# Usage: `verify.sh --snapshot` prints the installed packages, to save before the action runs.
# `verify.sh` checks ACTUAL_LIST (the action output) against EXPECTED_NAMES; INSTALLED_BEFORE is the
# optional path of a saved snapshot.
set -euo pipefail

# Prints the installed version of a package, which may carry an architecture (e.g. `libc6:i386`).
function installed_version {
  local -r package="$1"
  local version

  # dpkg-query fails for an unknown package and prints an empty version for a removed one.
  version="$(dpkg-query --show --showformat='${Version}' "$package" 2>/dev/null)" || version=""
  echo "${version:-<not installed>}"
}

# Prints `name=version` for every package dpkg knows, one per line, sorted.
function installed_packages {
  dpkg-query --show --showformat='${Package}=${Version}\n' | LC_ALL=C sort
}

# Prints `name=version` for each package in the snapshot that has another version now.
function upgraded_packages {
  local -r installed_before="$1"
  local pair

  while read -r pair; do
    if grep --quiet "^${pair%%=*}=" "$installed_before"; then echo "$pair"; fi
  done < <(LC_ALL=C comm -13 "$installed_before" <(installed_packages))
}

# Prints the actual list without the upgraded packages that are not among the expected names.
function without_unexpected_upgrades {
  local -r actual="$1" installed_before="$2"
  local -a pairs kept=()
  local pair upgraded

  upgraded="$(upgraded_packages "$installed_before")"
  IFS=, read -ra pairs <<<"$actual"
  for pair in "${pairs[@]}"; do
    if [[ " $EXPECTED_NAMES " == *" ${pair%%=*} "* ]] || ! grep -qxF "$pair" <<<"$upgraded"; then
      kept+=("$pair")
      continue
    fi
    echo "Allowing ${pair}: the runner image had it and apt upgraded it." >&2
  done
  (
    IFS=,
    echo "${kept[*]}"
  )
}

# Prints the list the action should output: each expected name with its installed version.
function expected_list {
  local -a names pairs=()
  local name

  read -ra names <<<"$EXPECTED_NAMES"
  for name in "${names[@]}"; do
    pairs+=("${name}=$(installed_version "$name")")
  done
  (
    IFS=,
    echo "${pairs[*]}"
  )
}

function main {
  if [[ "${1-}" == "--snapshot" ]]; then
    installed_packages
    return 0
  fi

  local actual="${ACTUAL_LIST-}"
  local expected

  if [[ -n "${INSTALLED_BEFORE-}" ]]; then
    actual="$(without_unexpected_upgrades "$actual" "$INSTALLED_BEFORE")"
  fi
  expected="$(expected_list)"
  if [[ "$actual" == "$expected" ]]; then
    echo "Matches the ${EXPECTED_NAMES// /, } versions dpkg has installed."
    return 0
  fi

  echo "The package version list differs from the expected names with their installed versions:"
  diff --unified --label expected --label actual \
    <(tr ',' '\n' <<<"$expected") <(tr ',' '\n' <<<"$actual") || true
  return 1
}

if [[ "${BASH_SOURCE[0]}" == "${0}" ]]; then main "$@"; fi
