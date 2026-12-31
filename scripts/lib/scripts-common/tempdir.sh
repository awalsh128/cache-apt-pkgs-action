#!/usr/bin/env bash
# Temporary directories and files removed when the script exits.

[[ -n "${_SCRIPTS_COMMON_TEMPDIR:-}" ]] && return 0
readonly _SCRIPTS_COMMON_TEMPDIR=1

_tempdir_paths=()

# Removes every tracked path. Runs from the EXIT trap.
function _tempdir_cleanup {
  local path
  for path in "${_tempdir_paths[@]}"; do rm -rf -- "$path"; done
}

# Adds a path to remove on exit. The EXIT trap is chained onto any EXIT trap set earlier instead of replacing
# it.
function _tempdir_track {
  if [[ ${#_tempdir_paths[@]} -eq 0 ]]; then
    # trap -p prints the earlier trap as a shell-quoted "trap -- '<command>' EXIT", so eval splits it back into
    # words exactly, including commands that hold quotes or newlines.
    local -a prev_trap=()
    eval "prev_trap=($(trap -p EXIT))"
    local -r prev_command="${prev_trap[2]:-}"
    # shellcheck disable=SC2064
    trap "_tempdir_cleanup${prev_command:+; $prev_command}" EXIT
  fi
  _tempdir_paths+=("$1")
}

# Creates a temp directory and stores its path in the variable named by $1 (default TMP_DIR). The locals carry
# the module prefix so they cannot shadow the caller's variable, such as one named dir.
function tempdir_make {
  local -r _tempdir_var="${1:-TMP_DIR}"
  local _tempdir_new
  _tempdir_new="$(mktemp -d)"
  _tempdir_track "$_tempdir_new"
  printf -v "$_tempdir_var" '%s' "$_tempdir_new"
}

# Creates an empty temp file and stores its path in the variable named by $1 (default TMP_FILE).
function tempdir_make_file {
  local -r _tempdir_var="${1:-TMP_FILE}"
  local _tempdir_new
  _tempdir_new="$(mktemp)"
  _tempdir_track "$_tempdir_new"
  printf -v "$_tempdir_var" '%s' "$_tempdir_new"
}
