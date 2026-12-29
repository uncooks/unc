#!/usr/bin/env bats
# Unit tests for docker/entrypoint-lib.sh, the functions the Kata entrypoint runs.
#
# Every /proc and /sys path is pointed at a temp dir seeded from fixtures/, which are real samples
# from a 40 GiB s0 guest (2026-10-17). Expected values are computed from those files independently
# of the awk under test. Run on Debian with mawk, the awk the runtime image ships:
#
#   bats docker/tests

bats_require_minimum_version 1.5.0 # `run !`

LIB="$BATS_TEST_DIRNAME/../entrypoint-lib.sh"
FIXTURES="$BATS_TEST_DIRNAME/fixtures"

setup() {
  PROC_ROOT="$BATS_TEST_TMPDIR/proc"
  SYS_ROOT="$BATS_TEST_TMPDIR/sys"
  mkdir -p "$PROC_ROOT/sys/vm" "$PROC_ROOT/sys/kernel" "$SYS_ROOT"
  cp "$FIXTURES/buddyinfo" "$FIXTURES/pagetypeinfo" "$FIXTURES/meminfo" "$PROC_ROOT/"
  echo "0.00 0.01 0.05 1/300 1234" >"$PROC_ROOT/loadavg"
  PAGE_SIZE=4096
  # shellcheck source=../entrypoint-lib.sh
  UNC_INIT_WARNINGS="$BATS_TEST_TMPDIR/warnings"
  export UNC_INIT_WARNINGS
  . "$LIB"
}

# --- is_uint ------------------------------------------------------------------------------------

@test "is_uint accepts digits only" {
  is_uint 0
  is_uint 131072
  run ! is_uint ""
  run ! is_uint unlimited
  run ! is_uint -1
  run ! is_uint 1.5
  run ! is_uint " 5"
}

# --- meminfo_mib --------------------------------------------------------------------------------

@test "meminfo_mib reads a field in MiB" {
  [ "$(meminfo_mib MemTotal)" = 40851 ]
  [ "$(meminfo_mib Cached)" = 1182 ]
}

@test "meminfo_mib matches the whole field name, not a prefix" {
  # SwapCached and Cached both exist; a /Cached/ match would take whichever comes first.
  printf 'SwapCached:     2048 kB\nCached:      1048576 kB\n' >"$PROC_ROOT/meminfo"
  [ "$(meminfo_mib Cached)" = 1024 ]
}

 # --- identity ------------------------------------------------------------------------------

@test "persist_rand generates once and then returns the stored value" {
  f="$BATS_TEST_TMPDIR/.machine-id"
  first="$(persist_rand "$f" 16)"
  [[ "$first" =~ ^[0-9a-f]{32}$ ]]
  [ "$(persist_rand "$f" 16)" = "$first" ]
}

@test "persist_rand keeps an existing value" {
  f="$BATS_TEST_TMPDIR/.hostname"
  echo -n abc123 >"$f"
  [ "$(persist_rand "$f" 6)" = abc123 ]
}

# --- storage ------------------------------------------------------------------------------------

# shim_fstrim <stdout> [exit-code] — fstrim records its arguments and answers with <stdout>.
shim_fstrim() {
  mkdir -p "$BATS_TEST_TMPDIR/bin"
  printf '#!/bin/sh\necho "$@" >>"%s/fstrim.calls"\necho "%s"\nexit %s\n' "$BATS_TEST_TMPDIR" "$1" "${2:-0}" >"$BATS_TEST_TMPDIR/bin/fstrim"
  chmod +x "$BATS_TEST_TMPDIR/bin/fstrim"
  PATH="$BATS_TEST_TMPDIR/bin:$PATH"
}

@test "trim_store trims the store and logs what it freed" {
  shim_fstrim "/var/lib/docker: 120 GiB (128849018880 bytes) trimmed"
  run trim_store /var/lib/docker
  [ "$status" -eq 0 ]
  [ "$(cat "$BATS_TEST_TMPDIR/fstrim.calls")" = "-v /var/lib/docker" ]
  [[ "$output" == *"trim: /var/lib/docker: 120 GiB (128849018880 bytes) trimmed"* ]]
}

@test "trim_store logs a failed trim and is not fatal" {
  shim_fstrim "fstrim: /var/lib/docker: the discard operation is not supported" 1
  run trim_store /var/lib/docker
  [ "$status" -eq 0 ]
  [[ "$(cat "$UNC_INIT_WARNINGS")" == *"fstrim /var/lib/docker failed: fstrim: /var/lib/docker: the discard operation is not supported"* ]]
}

# --- docker network MTU -------------------------------------------------------------------------

# seed_route <iface> <destination> <mask> — append a /proc/net/route row.
seed_route() {
  mkdir -p "$PROC_ROOT/net"
  printf '%s\t%s\t0101FEA9\t0003\t0\t0\t0\t%s\t0\t0\t0\n' "$1" "$2" "$3" >>"$PROC_ROOT/net/route"
}

# seed_mtu <iface> <mtu>
seed_mtu() {
  mkdir -p "$SYS_ROOT/class/net/$1"
  echo "$2" >"$SYS_ROOT/class/net/$1/mtu"
}

@test "default_route_mtu reads the default route's interface, not another one" {
  seed_route docker0 000011AC 0000FFFF
  seed_route eth0 00000000 00000000
  seed_mtu docker0 1500
  seed_mtu eth0 1350
  [ "$(default_route_mtu)" = 1350 ]
}

@test "default_route_mtu fails without a default route or a readable MTU" {
  run ! default_route_mtu
  seed_route docker0 000011AC 0000FFFF
  seed_mtu docker0 1500
  run ! default_route_mtu
  seed_route eth0 00000000 00000000
  run ! default_route_mtu
}

# --- page-cache reclaim -------------------------------------------------------------------------

@test "reclaim_cache_once drops page cache only above the minimum" {
  CACHE_RECLAIM_MIN_MIB=1024 # fixture has 1182 MiB cached
  reclaim_cache_once
  [ "$(cat "$PROC_ROOT/sys/vm/drop_caches")" = 1 ]
}

@test "reclaim_cache_once does nothing below the minimum" {
  CACHE_RECLAIM_MIN_MIB=2048
  run ! reclaim_cache_once
  [ ! -e "$PROC_ROOT/sys/vm/drop_caches" ]
}

# --- stranded memory ----------------------------------------------------------------------------

@test "stranded_mib sums free blocks below the order across every zone" {
  [ "$(stranded_mib 0)" = 0 ]
  [ "$(stranded_mib 3)" = 5367 ]
  [ "$(stranded_mib 5)" = 13761 ]
  [ "$(stranded_mib 9)" = 26998 ]
}

@test "stranded_mib scales with the page size" {
  PAGE_SIZE=16384
  [ "$(stranded_mib 5)" = 55047 ]
}

@test "stranded_by_type splits by migratetype and reads >100000 as 100000" {
  # The fixture's Normal/Movable line has ">100000" at orders 1-3.
  [ "$(stranded_by_type 5)" = "movable>=9754MiB unmovable>=443MiB reclaimable>=192MiB" ]
}

# --- compaction backoff -------------------------------------------------------------------------

@test "compaction_backoff resets after a run that recovered a quarter or more" {
  COMPACT_MIN_INTERVAL=600 COMPACT_MAX_INTERVAL=21600
  [ "$(compaction_backoff 1000 750 4800)" = 600 ] # exactly 25%
  [ "$(compaction_backoff 1000 0 4800)" = 600 ]
}

@test "compaction_backoff doubles after a run that did not pay off, up to the cap" {
  COMPACT_MIN_INTERVAL=600 COMPACT_MAX_INTERVAL=21600
  [ "$(compaction_backoff 1000 751 600)" = 1200 ] # just under 25%
  [ "$(compaction_backoff 1000 1000 1200)" = 2400 ]
  [ "$(compaction_backoff 1000 1000 19200)" = 21600 ]
  [ "$(compaction_backoff 1000 1000 21600)" = 21600 ]
}

# --- compact_once -------------------------------------------------------------------------------

@test "compact_once on an idle guest with enough stranded drops caches and compacts" {
  COMPACT_IDLE_LOAD=1.0 COMPACT_STRANDED_MIN_MIB=1024 COMPACT_STRANDED_MIN_PCT=10
  COMPACT_MIN_INTERVAL=600 COMPACT_MAX_INTERVAL=21600
  next="$(compact_once 5 600 2>"$BATS_TEST_TMPDIR/log")"
  [ "$(cat "$PROC_ROOT/sys/vm/drop_caches")" = 3 ]
  [ "$(cat "$PROC_ROOT/sys/vm/compact_memory")" = 1 ]
  # The fixture does not change, so nothing was recovered and the wait doubles.
  [ "$next" = 1200 ]
  log_line="$(cat "$BATS_TEST_TMPDIR/log")"
  [[ "$log_line" == *"idle compaction: below order 5 13761MiB -> 13761MiB in "* ]]
  [[ "$log_line" == *"(load 0.00; before: movable>=9754MiB unmovable>=443MiB reclaimable>=192MiB)"* ]]
  [[ "$log_line" == *"next no sooner than 1200s"* ]]
}

@test "compact_once skips a busy guest without touching anything" {
  COMPACT_IDLE_LOAD=1.0
  echo "1.01 0.50 0.20 2/300 1234" >"$PROC_ROOT/loadavg"
  run ! compact_once 5 600
  [ ! -e "$PROC_ROOT/sys/vm/drop_caches" ]
  [ ! -e "$PROC_ROOT/sys/vm/compact_memory" ]
}

@test "compact_once compares load as a decimal" {
  COMPACT_IDLE_LOAD=1.0 COMPACT_STRANDED_MIN_MIB=1024 COMPACT_STRANDED_MIN_PCT=10
  echo "1.00 0.50 0.20 2/300 1234" >"$PROC_ROOT/loadavg"
  compact_once 5 600 >/dev/null 2>&1
  [ "$(cat "$PROC_ROOT/sys/vm/compact_memory")" = 1 ]
}

@test "compact_once takes the RAM share of used memory, not MemTotal" {
  COMPACT_IDLE_LOAD=1.0
  # 13761 MiB stranded on a 40851 MiB guest with 33493 MiB free, so 7358 MiB used. 34% of
  # MemTotal (13889 MiB) would refuse; 34% of used is 2501 MiB, so it runs.
  COMPACT_STRANDED_MIN_MIB=1024 COMPACT_STRANDED_MIN_PCT=34
  compact_once 5 600 >/dev/null 2>&1
  [ "$(cat "$PROC_ROOT/sys/vm/compact_memory")" = 1 ]
}

@test "compact_once threshold is the larger of the MiB floor and the RAM share" {
  COMPACT_IDLE_LOAD=1.0
  # 13761 MiB stranded with nothing free: used is all 40851 MiB, and 34% of it is 13889 MiB, too
  # much to ask.
  sed 's/^MemFree: .*/MemFree:               0 kB/' "$FIXTURES/meminfo" >"$PROC_ROOT/meminfo"
  COMPACT_STRANDED_MIN_MIB=1024 COMPACT_STRANDED_MIN_PCT=34
  run ! compact_once 5 600
  [ ! -e "$PROC_ROOT/sys/vm/compact_memory" ]
  # A floor above what is stranded wins over a small share.
  COMPACT_STRANDED_MIN_MIB=13762 COMPACT_STRANDED_MIN_PCT=10
  run ! compact_once 5 600
  [ ! -e "$PROC_ROOT/sys/vm/compact_memory" ]
  # Exactly at the threshold runs.
  COMPACT_STRANDED_MIN_MIB=13761 COMPACT_STRANDED_MIN_PCT=10
  compact_once 5 600 >/dev/null 2>&1
  [ "$(cat "$PROC_ROOT/sys/vm/compact_memory")" = 1 ]
}
