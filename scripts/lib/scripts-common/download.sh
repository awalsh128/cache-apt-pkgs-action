#!/usr/bin/env bash
# Downloads files over HTTPS only and checks them against a SHA-256 hash, for installers that would otherwise
# pipe curl into a shell. Needs curl, and sha256sum or shasum for the hash checks.
#
# DOWNLOAD_MAX_BYTES    Largest download accepted (default 10485760, 10 MiB).
# DOWNLOAD_MAX_SECONDS  Longest a download may take (default 120).

[[ -n "${_SCRIPTS_COMMON_DOWNLOAD:-}" ]] && return 0
readonly _SCRIPTS_COMMON_DOWNLOAD=1

# shellcheck source=console.sh
source "$(dirname "${BASH_SOURCE[0]}")/console.sh"
# shellcheck source=cmd.sh
source "$(dirname "${BASH_SOURCE[0]}")/cmd.sh"

readonly _DOWNLOAD_MAX_REDIRECTS=5

# Downloads a URL to a file, refusing anything but HTTPS, redirects included. Fails, leaving no file, when the
# download fails or is over DOWNLOAD_MAX_BYTES. Usage: download_file <url> <destination>
function download_file {
  local -r url="$1" destination="$2"
  local -r max_bytes="${DOWNLOAD_MAX_BYTES:-10485760}" max_seconds="${DOWNLOAD_MAX_SECONDS:-120}"
  # --disable must come first: it makes curl ignore ~/.curlrc, so a changed config file cannot weaken the
  # options after it.
  if ! curl --disable \
    --proto '=https' --proto-redir '=https' --tlsv1.2 \
    --fail --silent --show-error \
    --location --max-redirs "$_DOWNLOAD_MAX_REDIRECTS" \
    --max-time "$max_seconds" --max-filesize "$max_bytes" \
    --output "$destination" -- "$url"; then
    rm -f -- "$destination"
    console_error "Download failed: $url"
    return 1
  fi
  # Older curl enforces --max-filesize only when the server sends the size first, so check what arrived.
  local size
  size="$(wc -c <"$destination")"
  if ((size > max_bytes)); then
    rm -f -- "$destination"
    console_error "Download is $((size)) bytes, over the $max_bytes byte limit: $url"
    return 1
  fi
}

# Prints a file's SHA-256 hash in lower-case hex. Usage: download_sha256 <file>
function download_sha256 {
  local -r file="$1"
  local tool hash_line
  if ! tool="$(cmd_first_of sha256sum shasum)"; then
    console_error "sha256sum or shasum is needed to hash $file"
    return 1
  fi
  if [[ "$tool" == "shasum" ]]; then
    hash_line="$(shasum -a 256 -- "$file")"
  else
    hash_line="$(sha256sum -- "$file")"
  fi
  echo "${hash_line%% *}"
}

# Fails unless a file's SHA-256 hash is the expected one, given in hex of either case.
# Usage: download_verify_sha256 <file> <sha256>
function download_verify_sha256 {
  local -r file="$1" expected="${2,,}"
  local actual
  actual="$(download_sha256 "$file")" || return 1
  [[ "$actual" == "$expected" ]] && return 0
  console_error "SHA-256 mismatch for $file: expected $expected, got $actual"
  return 1
}

# Downloads a URL to a file and keeps it only when its SHA-256 hash is the expected one, so a caller never
# sees an unchecked or partial file. Usage: download_verified <url> <destination> <sha256>
function download_verified {
  local -r url="$1" destination="$2" expected="$3"
  if [[ ! "$expected" =~ ^[0-9a-fA-F]{64}$ ]]; then
    console_error "A SHA-256 hash is 64 hex characters, got: $expected"
    return 1
  fi
  download_file "$url" "$destination" || return 1
  download_verify_sha256 "$destination" "$expected" && return 0
  rm -f -- "$destination"
  return 1
}
