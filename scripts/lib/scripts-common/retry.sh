#!/usr/bin/env bash
# Polls a command until it succeeds or a time limit passes.

[[ -n "${_SCRIPTS_COMMON_RETRY:-}" ]] && return 0
readonly _SCRIPTS_COMMON_RETRY=1

# Converts a non-negative decimal number of seconds ("5", "0.25") to whole microseconds.
function _retry_to_usec {
  local -r seconds="$1"
  local whole="${seconds%%.*}" fraction=""
  [[ "$seconds" == *.* ]] && fraction="${seconds#*.}"
  fraction="${fraction}000000"
  echo $((10#${whole:-0} * 1000000 + 10#${fraction:0:6}))
}

# Prints the current time in microseconds. EPOCHREALTIME's separator follows the locale.
function _retry_now_usec {
  echo $((10#${EPOCHREALTIME/[.,]/}))
}

# Runs a command every <interval> seconds until it succeeds (returns 0) or <timeout> seconds have passed
# (returns 1). Both take fractions such as 0.5. The command always runs at least once. Returns 2 on a bad
# timeout or interval. Usage: retry_until <timeout> <interval> <command>...
function retry_until {
  local -r timeout="$1" interval="$2"
  shift 2
  local -r number='^[0-9]+(\.[0-9]+)?$'
  if [[ ! "$timeout" =~ $number || ! "$interval" =~ $number ]]; then
    echo "retry_until: timeout and interval must be seconds, such as 5 or 0.5: '$timeout' '$interval'" >&2
    return 2
  fi
  local interval_usec deadline_usec
  interval_usec="$(_retry_to_usec "$interval")"
  deadline_usec=$(($(_retry_now_usec) + $(_retry_to_usec "$timeout")))
  while true; do
    "$@" && return 0
    (($(_retry_now_usec) + interval_usec <= deadline_usec)) || return 1
    sleep "$interval"
  done
}
