#!/usr/bin/env bash
# Writes whole files with a given owner and mode, creating parent directories.

[[ -n "${_SCRIPTS_COMMON_FILE:-}" ]] && return 0
readonly _SCRIPTS_COMMON_FILE=1

# shellcheck source=user.sh
source "$(dirname "${BASH_SOURCE[0]}")/user.sh"

# Installs content at a path as root, passing the remaining arguments to install as options. Returns install's
# status. Usage: _file_install <path> <content> [install options...]
function _file_install {
  local -r path="$1" content="$2"
  shift 2
  local tmp status=0
  tmp="$(mktemp)"
  printf '%s' "$content" >"$tmp"
  user_run_root install -D "$@" "$tmp" "$path" || status=$?
  rm -f "$tmp"
  return "$status"
}

# Writes content to a root-owned file. Usage: file_write_root <path> <mode> <content>
function file_write_root {
  local -r path="$1" mode="$2" content="$3"
  _file_install "$path" "$content" -m "$mode"
}

# Writes content to a file owned by a user and that user's group.
# Usage: file_write_user <user> <path> <mode> <content>
function file_write_user {
  local -r target_user="$1" path="$2" mode="$3" content="$4"
  _file_install "$path" "$content" -o "$target_user" -g "$target_user" -m "$mode"
}
