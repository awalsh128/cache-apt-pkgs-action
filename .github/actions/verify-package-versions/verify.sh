#!/usr/bin/env bash
# Checks a package version list output of the action (e.g. `rolldice=1.16-1build3,xdot=1.3-1`).
#
# The package names and their order must equal EXPECTED_NAMES (space separated). Each version must be
# the one dpkg reports as installed, so an Ubuntu package update does not fail the check.
#
# Environment: ACTUAL_LIST is the action output, EXPECTED_NAMES the names in the order expected.
set -euo pipefail

# Prints the installed version of a package, which may carry an architecture (e.g. `libc6:i386`).
function installed_version {
  local -r package="$1"
  local version

  # dpkg-query fails for an unknown package and prints an empty version for a removed one.
  version="$(dpkg-query --show --showformat='${Version}' "$package" 2>/dev/null)" || version=""
  echo "${version:-<not installed>}"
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
  local -r actual="${ACTUAL_LIST-}"
  local expected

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
