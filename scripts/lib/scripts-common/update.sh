#!/usr/bin/env bash
# Installs or updates a copy of the scripts-common Bash modules from GitHub.
#
#   update.sh [--check] [--ref <tag|branch|commit>] [--dest <dir>]
#
# --ref defaults to the latest GitHub release, or main when there is none. --dest defaults to the folder this
# script is in, so a vendored copy updates itself. Piped from curl it has no folder, so --dest defaults to the
# copy the current git repo already has, or else to lib/scripts-common in the repo's scripts/, tools/ or bin/
# folder, whichever one exists. The folder's contents are replaced as a whole, and its VERSION file records
# the ref and commit that were installed.
#
# --check installs nothing. It compares the commit in VERSION with the one an update would install and exits
# with 0 when they match (current), 3 when they differ (behind) and any other status when it could not tell: 1
# for an error, 2 for wrong usage.
#
# Needs curl and tar, and git only to find the folder when piped without --dest. Self-contained (sources no
# module) so it can run piped from curl for the first install.

set -o errexit -o nounset -o pipefail

readonly REPO="awalsh128/scripts-common"
readonly API="https://api.github.com/repos/${REPO}"

# The exit status of --check when an update would install another commit. Errors exit with 1 and usage with 2.
readonly STATUS_BEHIND=3

# The folder the new copy is built in. Set by main and removed on exit, so a failure leaves nothing behind.
STAGED_DIR=""

# Prints an error and exits with status 1.
function fail {
  echo "update.sh: error: $*" >&2
  exit 1
}

# Prints the usage line and exits with the given status.
function usage {
  echo "Usage: update.sh [--check] [--ref <tag|branch|commit>] [--dest <dir>]" >&2
  exit "$1"
}

# Prints the latest release tag, or main when the repo has no release yet.
function latest_ref {
  local release tag curl_status=0
  release="$(curl -fsSL "${API}/releases/latest" 2>/dev/null)" || curl_status=$?
  # 22 is an HTTP error, which is how GitHub answers when there is no release. Any other failure says nothing
  # about releases, and taking it for "none" would compare or install the wrong ref.
  [[ "$curl_status" -eq 0 || "$curl_status" -eq 22 ]] ||
    fail "Could not reach GitHub to find the latest release (curl exit status ${curl_status})."
  # sed, not jq, picks the one field out of the JSON, so a first install needs nothing beyond curl and tar.
  tag="$(sed -n 's/^ *"tag_name": *"\([^"]*\)".*/\1/p' <<<"$release")"
  echo "${tag:-main}"
}

# Prints the full commit SHA that a ref points to.
function resolve_commit {
  curl -fsSL -H "Accept: application/vnd.github.sha" "${API}/commits/$1" ||
    fail "Could not resolve ref '$1' in ${REPO}."
}

# Downloads the repo at a commit and copies its bash/lib files into the given folder.
function fetch_lib {
  local -r commit="$1" out="$2"
  local archive_dir
  archive_dir="$(mktemp -d)"
  curl -fsSL "https://codeload.github.com/${REPO}/tar.gz/${commit}" |
    tar -xz -C "$archive_dir" --strip-components=1 ||
    {
      rm -rf "$archive_dir"
      fail "Could not download ${REPO} at ${commit}."
    }
  [[ -f "$archive_dir/bash/lib/all.sh" ]] || {
    rm -rf "$archive_dir"
    fail "${REPO} at ${commit} has no bash/lib/all.sh."
  }
  cp -p "$archive_dir"/bash/lib/* "$out"/
  rm -rf "$archive_dir"
}

# Prints the commit recorded in a copy's VERSION file, or nothing when there is none.
function installed_commit {
  local -r version_file="$1/VERSION"
  [[ ! -f "$version_file" ]] || sed -n 's/^commit=//p' "$version_file"
}

# Succeeds when a folder is a copy this script installed. VERSION tells it from the sources in this repo.
function is_vendored_copy {
  [[ -n "$(installed_commit "$1")" ]] && grep -qF "REPO=\"${REPO}\"" "$1/update.sh" 2>/dev/null
}

# Prints the folder of the one vendored copy in a git repo, or nothing when it has none. Fails on several.
function find_vendored_copy {
  local -r root="$1"
  local version_file folder found=""
  while IFS= read -r -d '' version_file; do
    folder="$(dirname "${root}/${version_file}")"
    # git lists a file in a merge conflict once per side, so the same folder can come up again.
    [[ "$folder" != "$found" ]] || continue
    is_vendored_copy "$folder" || continue
    [[ -z "$found" ]] ||
      fail "Found several copies: ${found} and ${folder}. Pass --dest with the one to use."
    found="$folder"
  done < <(git -C "$root" ls-files -z --cached --others --exclude-standard -- ':(glob)**/VERSION')
  echo "$found"
}

# Prints the folder to install into for the current git repo: its existing copy, or lib/scripts-common in its
# scripts folder. Fails when that leaves no single answer.
function repo_dest {
  command -v git >/dev/null || fail "Finding the scripts folder needs git. Pass --dest <dir> instead."
  local root
  root="$(git rev-parse --show-toplevel 2>/dev/null)" ||
    fail "Not in a git repo, so there is no scripts folder to find. Pass --dest <dir>."

  local copy
  # Exits by hand because errexit is off here: main calls this function in a command substitution.
  copy="$(find_vendored_copy "$root")" || exit
  if [[ -n "$copy" ]]; then
    echo "$copy"
    return
  fi

  local name
  local -a found=()
  for name in scripts tools bin; do
    [[ ! -d "${root}/${name}" ]] || found+=("$name")
  done
  if [[ "${#found[@]}" -eq 0 ]]; then
    fail "Found no scripts/, tools/ or bin/ in ${root}. Pass --dest <scripts folder>/lib/scripts-common."
  fi
  if [[ "${#found[@]}" -gt 1 ]]; then
    fail "Found several scripts folders in ${root}: ${found[*]}. Pass the one to use, for example" \
      "--dest '${root}/${found[0]}/lib/scripts-common'."
  fi

  local -r dest="${root}/${found[0]}/lib/scripts-common"
  # Installing replaces the whole folder, so one that was not chosen with --dest must not hold other files.
  [[ ! -e "$dest" ]] ||
    fail "${dest} exists but is not an installed copy. Pass --dest '${dest}' to replace it."
  echo "$dest"
}

# Reports whether the copy in a folder has the given commit. Exits with STATUS_BEHIND when it does not.
function check_copy {
  local -r dest="$1" ref="$2" commit="$3"
  local installed
  installed="$(installed_commit "$dest")"
  [[ -n "$installed" ]] || fail "No installed commit is recorded in ${dest}/VERSION."
  if [[ "$installed" == "$commit" ]]; then
    echo "update.sh: ${dest} is current with ${REPO} ${ref} (${commit:0:7})"
    return
  fi
  echo "update.sh: ${dest} is behind: it has ${installed:0:7}, and ${REPO} ${ref} is ${commit:0:7}"
  exit "$STATUS_BEHIND"
}

# Prints what to add to a repo after a first install into the given folder.
function print_first_steps {
  local dest
  dest="$(cd "$1" && pwd)"
  # Scripts sit beside the lib folder. Without one, assume they sit beside the copy itself.
  local scripts_dir module
  scripts_dir="$(dirname "$dest")"
  module="$(basename "$dest")/all.sh"
  if [[ "$(basename "$scripts_dir")" == "lib" ]]; then
    scripts_dir="$(dirname "$scripts_dir")"
    module="lib/${module}"
  fi
  # The path from the repo's root, which is what formatter and linter settings take.
  local exclude
  exclude="$(git -C "$dest" rev-parse --show-prefix 2>/dev/null)" || true
  cat <<EOF

Add this to a script in ${scripts_dir} (put ../ before ${module%%/*}/ for each folder further down):

  # shellcheck source=${module}
  source "\$(dirname "\$(readlink -f "\${BASH_SOURCE[0]}")")/${module}"

Exclude this folder from the repo's formatters and linters, since each update replaces it:

  ${exclude:-${dest}/}
EOF
}

function remove_staged_dir {
  [[ -z "$STAGED_DIR" ]] || rm -rf -- "$STAGED_DIR"
}

function main {
  local ref="" dest="" check=false
  while [[ $# -gt 0 ]]; do
    case "$1" in
    --ref) ref="${2:?--ref needs a value}" && shift 2 ;;
    --dest) dest="${2:?--dest needs a value}" && shift 2 ;;
    --check) check=true && shift ;;
    -h | --help) usage 0 ;;
    *) usage 2 ;;
    esac
  done
  if [[ -z "$dest" ]]; then
    if [[ -f "${BASH_SOURCE[0]:-}" ]]; then
      dest="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
    else
      dest="$(repo_dest)"
    fi
  fi
  command -v curl >/dev/null || fail "curl is required."
  "$check" || command -v tar >/dev/null || fail "tar is required."

  [[ -n "$ref" ]] || ref="$(latest_ref)"
  local commit
  commit="$(resolve_commit "$ref")"
  if "$check"; then
    check_copy "$dest" "$ref" "$commit"
    return
  fi

  local first_install=true
  [[ ! -e "$dest/all.sh" ]] || first_install=false

  # Build the new copy beside the old one, then swap folders, so a failed download leaves the old copy intact.
  mkdir -p "$(dirname "$dest")"
  STAGED_DIR="$(mktemp -d "$(dirname "$dest")/.scripts-common.XXXXXX")"
  trap remove_staged_dir EXIT
  fetch_lib "$commit" "$STAGED_DIR"
  printf 'ref=%s\ncommit=%s\n' "$ref" "$commit" >"$STAGED_DIR/VERSION"
  chmod 755 "$STAGED_DIR"
  if [[ -d "$dest" ]]; then
    mv "$dest" "${STAGED_DIR}.old"
    mv "$STAGED_DIR" "$dest"
    rm -rf "${STAGED_DIR}.old"
  else
    mv "$STAGED_DIR" "$dest"
  fi
  echo "update.sh: installed ${REPO} ${ref} (${commit:0:7}) into ${dest}"
  if "$first_install"; then print_first_steps "$dest"; fi
}

# BASH_SOURCE is empty when the script is piped into bash, which counts as being run.
if [[ "${BASH_SOURCE[0]:-$0}" == "$0" ]]; then main "$@"; fi
