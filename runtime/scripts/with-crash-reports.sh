#!/usr/bin/env bash
# with-crash-reports.sh <report-dir> <command> [args...]
#
# Runs a runtime test command on Linux CI and exits with its status. When the command
# fails, every core a crashed test process left becomes a gdb text report with the native
# stack of all threads, printed to the job log and written to <report-dir>.
#
# The kernel must write cores to the crashing process's cwd (core_pattern `core`). For
# runtime tests that is runtime/, and with that pattern a second crash replaces the first
# core. The cores themselves hold process memory and must never be archived.
#
# Reporting is best-effort: a failure leaves a note in the log and keeps the exit status.
set -u

if [ "$#" -lt 2 ]; then
  echo "usage: with-crash-reports.sh <report-dir> <command> [args...]" >&2
  exit 2
fi

GDB_INSTALL_TIMEOUT_SECS=180
GDB_TIMEOUT_SECS=300

RUNTIME_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
report_dir="$1"
shift

ensure_gdb() {
  command -v gdb >/dev/null 2>&1 && return 0
  local sudo=""
  [ "$(id -u)" -eq 0 ] || sudo="sudo -n"
  echo "installing gdb"
  timeout "$GDB_INSTALL_TIMEOUT_SECS" $sudo sh -c \
    'apt-get update -qq && apt-get install -y -qq --no-install-recommends gdb' >/dev/null
  command -v gdb >/dev/null 2>&1
}

symbolize() {
  local core="$1" exe
  # The core names its own executable, so no caller has to know which test binary died.
  exe="$(timeout "$GDB_TIMEOUT_SECS" gdb -batch -nx -ex 'set print elements 0' \
    -ex "core-file $core" -ex 'info auxv' 2>/dev/null |
    sed -n 's/.*AT_EXECFN.*"\(.*\)"$/\1/p')"
  if [ ! -f "$exe" ]; then
    echo "executable of $core not found: '$exe'"
    return
  fi
  echo "executable $exe"
  timeout "$GDB_TIMEOUT_SECS" gdb -batch -nx \
    -ex 'bt 64' \
    -ex 'info symbol $pc' \
    -ex 'x/8i $pc' \
    -ex 'info registers' \
    -ex 'thread apply all bt 64' \
    -ex 'info sharedlibrary' \
    "$exe" "$core" 2>&1 || echo "gdb exited with status $?"
}

ulimit -S -c "$(ulimit -H -c)" 2>/dev/null
echo "native crash reports: core limit $(ulimit -S -c), pattern $(cat /proc/sys/kernel/core_pattern 2>/dev/null || echo unknown)"

started="$(mktemp)"
"$@"
status=$?

if [ "$status" -ne 0 ]; then
  cores="$(find "$RUNTIME_DIR" -maxdepth 1 -type f \( -name core -o -name 'core.[0-9]*' \) -newer "$started")"
  if [ -n "$cores" ]; then
    mkdir -p "$report_dir"
    if ensure_gdb; then
      while IFS= read -r core; do
        symbolize "$core" | tee "$report_dir/crash-$(basename "$core").txt"
      done <<<"$cores"
    else
      echo "gdb is unavailable, no report for: $cores" | tee "$report_dir/crash-no-gdb.txt"
    fi
  fi
fi
rm -f "$started"
exit "$status"
