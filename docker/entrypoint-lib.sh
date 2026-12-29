# shellcheck shell=bash
# =============================================================================
# unc — Kata docker-in-guest entrypoint library
# =============================================================================
# The functions entrypoint-dind.sh runs, kept apart from its top-to-bottom
# sequence so tests can load them without formatting a disk, mounting anything
# or starting dockerd (docker/tests/entrypoint-lib.bats).
#
# Sourced, never executed: it sets no shell options and runs nothing when
# loaded, beyond giving the tunables below their defaults.
#
# Every /proc and /sys read or write goes through PROC_ROOT / SYS_ROOT so a
# test can point them at sample files. The entrypoint leaves both at the real
# paths. PAGE_SIZE overrides `getconf PAGESIZE` for the same reason.
# =============================================================================

PROC_ROOT="${PROC_ROOT:-/proc}"
SYS_ROOT="${SYS_ROOT:-/sys}"
RUN_AS_USER="${RUN_AS_USER:-unc}"

# Page-cache reclaim (entrypoint step 6).
CACHE_RECLAIM_INTERVAL="${CACHE_RECLAIM_INTERVAL:-0}"
CACHE_RECLAIM_MIN_MIB="${CACHE_RECLAIM_MIN_MIB:-1024}"

# Idle compaction (entrypoint step 6b).
COMPACT_CHECK_INTERVAL="${COMPACT_CHECK_INTERVAL:-0}"
COMPACT_MIN_INTERVAL="${COMPACT_MIN_INTERVAL:-600}"
COMPACT_MAX_INTERVAL="${COMPACT_MAX_INTERVAL:-21600}"
COMPACT_STRANDED_MIN_MIB="${COMPACT_STRANDED_MIN_MIB:-512}"
COMPACT_STRANDED_MIN_PCT="${COMPACT_STRANDED_MIN_PCT:-10}"
COMPACT_IDLE_LOAD="${COMPACT_IDLE_LOAD:-1.0}"
# shellcheck disable=SC2034 # read by entrypoint-dind.sh, not by anything in here
PAGE_REPORTING_ORDER_PARAM="$SYS_ROOT/module/page_reporting/parameters/page_reporting_order"

log() { echo "entrypoint-dind: $*" >&2; }

warn() { printf '%s\n' "$*" >>"${UNC_INIT_WARNINGS:?set by unc-init}"; }

# trim_store <dir> — discard the store filesystem's free blocks, so a thin-provisioned device
# behind it (a zvol, a sparse image) gives them back.
#
# The store is mounted without `discard`, so a block the guest frees stays allocated in the
# backing volume until something trims it: one 42G filesystem sat on 297G of zvol. Those blocks
# cost host storage, and a block-level copy of the volume (zfs send, to move it) carries them
# as data. Trimming once per boot bounds that to what was freed since the last restart.
#
# The entrypoint backgrounds it, so it never delays the boot or a stop. ext4 trims every free
# range on the first fstrim after a mount, which takes a while on a large store. Never fatal: a
# guest with untrimmed space still works.
trim_store() {
  local out
  if out=$(fstrim -v "$1" 2>&1); then
    log "trim: $out"
  else
    warn "fstrim $1 failed: $out"
  fi
}

# persist_rand <home-file> <nbytes> — echoes a random hex value that is generated
# once and then read back from <home-file> forever, so it is stable across
# restarts and redeploys. Best-effort: each write may fail.
persist_rand() {
  if [ ! -s "$1" ]; then
    head -c"$2" /dev/urandom 2>/dev/null | od -An -tx1 | tr -d ' \n' >"$1" 2>/dev/null
    chown "${RUN_AS_USER}:${RUN_AS_USER}" "$1" 2>/dev/null || true
  fi
  cat "$1" 2>/dev/null
}

# is_uint <value> — true only for a non-empty run of digits. Guards every arithmetic comparison:
# `ulimit -Hu` legitimately prints `unlimited`, and `[ unlimited -lt 5 ]` makes bash fail with
# "integer expression expected", which inside an `if` does NOT trip `set -e`. Without this a step
# would silently no-op.
is_uint() { case "${1:-}" in '' | *[!0-9]*) return 1 ;; *) return 0 ;; esac; }

# meminfo_mib <field> — a /proc/meminfo field in MiB (e.g. MemTotal, Cached).
meminfo_mib() {
  awk -v f="$1:" '$1 == f { print int($2 / 1024); exit }' "$PROC_ROOT/meminfo"
}

# default_route_mtu — the MTU of the interface that carries the IPv4 default route. Returns
# non-zero when there is no such route or its MTU cannot be read. Reads /proc because the image
# ships no `ip`.
default_route_mtu() {
  local iface
  iface="$(awk '$2 == "00000000" && $8 == "00000000" { print $1; exit }' "$PROC_ROOT/net/route" 2>/dev/null)"
  [ -n "$iface" ] || return 1
  cat "$SYS_ROOT/class/net/$iface/mtu" 2>/dev/null
}

# reclaim_cache_once — drop clean page cache when at least CACHE_RECLAIM_MIN_MIB of it is cached.
# Returns non-zero when there was too little to bother.
reclaim_cache_once() {
  local cached
  cached="$(meminfo_mib Cached 2>/dev/null || echo 0)"
  [ "${cached:-0}" -ge "$CACHE_RECLAIM_MIN_MIB" ] || return 1
  sync
  # 1 = page cache only (leaves dentries/inodes alone).
  echo 1 >"$PROC_ROOT/sys/vm/drop_caches" 2>/dev/null || true
}

page_kb() { echo $((${PAGE_SIZE:-$(getconf PAGESIZE)} / 1024)); }

# stranded_mib <order> — MiB of free memory in blocks below <order>, every zone, from the
# buddy allocator's free lists.
stranded_mib() {
  awk -v ord="$1" -v kb="$(page_kb)" '
    $3 == "zone" { for (o = 0; o < ord; o++) s += $(5 + o) * kb * 2 ^ o }
    END { printf "%d", s / 1024 }' "$PROC_ROOT/buddyinfo"
}

# stranded_by_type <order> — the same split by migratetype, for the log. pagetypeinfo prints
# counts above 100000 as ">100000", so these are lower bounds; stranded_mib is the exact total.
stranded_by_type() {
  awk -v ord="$1" -v kb="$(page_kb)" '
    $5 == "type" {
      for (o = 0; o < ord; o++) { n = $(7 + o); sub(/^>/, "", n); s[$6] += n * kb * 2 ^ o }
    }
    END {
      printf "movable>=%dMiB unmovable>=%dMiB reclaimable>=%dMiB",
        s["Movable"] / 1024, s["Unmovable"] / 1024, s["Reclaimable"] / 1024
    }' "$PROC_ROOT/pagetypeinfo"
}

# compaction_backoff <before-mib> <after-mib> <wait-s> — the wait before the next compaction. A
# run that recovered at least a quarter of what was stranded resets it to COMPACT_MIN_INTERVAL;
# one that did not doubles it, capped at COMPACT_MAX_INTERVAL.
compaction_backoff() {
  local before=$1 after=$2 wait_s=$3
  if [ $(((before - after) * 4)) -ge "$before" ]; then
    echo "$COMPACT_MIN_INTERVAL"
  else
    wait_s=$((wait_s * 2))
    [ "$wait_s" -le "$COMPACT_MAX_INTERVAL" ] || wait_s="$COMPACT_MAX_INTERVAL"
    echo "$wait_s"
  fi
}

# compact_once <order> <wait-s> — one idle-compaction pass. When the 1-minute load is at most
# COMPACT_IDLE_LOAD and free memory below <order> is at least
# max(COMPACT_STRANDED_MIN_MIB, COMPACT_STRANDED_MIN_PCT% of used RAM): drop page cache AND
# dentries/inodes (their slab pins kernel blocks that compaction cannot move), run a full
# compaction, log the result and print the next wait (compaction_backoff). Otherwise returns
# non-zero having touched nothing.
#
# Used RAM is MemTotal - MemFree. MemTotal is the plugged virtio-mem size, which memd keeps far
# above demand as allocation headroom, so a share of it would put the bar well above what an idle
# guest can ever strand.
compact_once() {
  local order=$1 wait_s=$2 load total_mib free_mib min_mib before after by_type start end
  load="$(cut -d' ' -f1 "$PROC_ROOT/loadavg")"
  awk -v l="$load" -v max="$COMPACT_IDLE_LOAD" 'BEGIN { exit !(l <= max) }' || return 1
  total_mib="$(meminfo_mib MemTotal 2>/dev/null || echo 0)"
  free_mib="$(meminfo_mib MemFree 2>/dev/null || echo 0)"
  min_mib=$(((${total_mib:-0} - ${free_mib:-0}) * COMPACT_STRANDED_MIN_PCT / 100))
  [ "$min_mib" -ge "$COMPACT_STRANDED_MIN_MIB" ] || min_mib="$COMPACT_STRANDED_MIN_MIB"
  before="$(stranded_mib "$order" || echo 0)"
  [ "${before:-0}" -ge "$min_mib" ] || return 1
  by_type="$(stranded_by_type "$order" || true)"
  start="$(date +%s)"
  sync
  # 3 = page cache + dentries/inodes.
  echo 3 >"$PROC_ROOT/sys/vm/drop_caches" 2>/dev/null || true
  echo 1 >"$PROC_ROOT/sys/vm/compact_memory" 2>/dev/null || true
  after="$(stranded_mib "$order" || echo "$before")"
  end="$(date +%s)"
  wait_s="$(compaction_backoff "$before" "$after" "$wait_s")"
  log "idle compaction: below order ${order} ${before}MiB -> ${after}MiB in $((end - start))s" \
    "(load ${load}; before: ${by_type}); next no sooner than ${wait_s}s"
  echo "$wait_s"
}
