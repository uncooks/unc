#!/bin/bash
# =============================================================================
# unc — Kata docker-in-guest entrypoint
# =============================================================================
# Root prepare step run to completion by unc-init. Starts dockerd and optional
# maintenance loops after init mounts the store; init starts the workload.
#
# App-agnostic on purpose: tier 1 runs `runtime connect …`, tier 2 (later) runs the
# app/pg stack — both reuse this same base by passing their own command.
#
# Pin the system PATH before anything runs. The image PATH ends in store dirs
# the workload user can write (~/.cache/cargo/bin, ~/.cache/go/bin), and this
# script runs as root; unc-init gives the workload the initial image PATH.
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
set -euo pipefail

# Every function below, and the defaults of the tunables, live in entrypoint-lib.sh so tests can
# load them without running this sequence (docker/tests/entrypoint-lib.bats).
# shellcheck source=entrypoint-lib.sh
. /usr/local/lib/unc/entrypoint-lib.sh

# 2. Anti-fingerprint: replace the k8s-default identifiers
#    (hostname = pod name → leaks the Deployment/ReplicaSet + topology) with OPAQUE
#    values. Rule: **randomize ONCE, then persist in the durable home volume** — so
#    the values are stable across restarts AND redeploys (new pods), never per-boot.
#    Anything that derives identity/auth from these (e.g. Claude Code's `machineID`,
#    which hashes host identifiers only when unset, then persists it) must not churn.
#    Root here (privileged pod); each write is best-effort.
RANDHOST="h$(persist_rand /home/unc/.hostname 6)"
hostname "$RANDHOST" 2>/dev/null || true
printf '%s\n' "$RANDHOST" > /etc/hostname 2>/dev/null || true
MID="$(persist_rand /home/unc/.machine-id 16)"
if [ -n "$MID" ]; then printf '%s\n' "$MID" >/etc/machine-id 2>/dev/null || true; fi
log "opaque IDs (persistent): hostname=${RANDHOST}, machine-id set"

# 3d. Prepare the two socket locations.
#
#     dockerd is relocated to /run/unc-docker/dockerd.sock (see docker/daemon.json), which leaves
#     the well-known /var/run/docker.sock free for the runtime's own labeling proxy. That proxy is
#     what stamps `unc.agent-id` onto containers so they can be cleaned up when the agent that
#     started them exits — an agent that ignores the per-agent DOCKER_HOST and reaches for the
#     default path still gets labeled instead of leaking silently.
#
#     The runtime cannot prepare this itself: it runs as $RUN_AS_USER (uid 1000) and /run is
#     root-owned 0755, so it can neither create a socket there nor chown the path. Root does it
#     here — a directory the workload user owns, plus a symlink at the default path pointing into
#     it. The symlink dangles for the couple of seconds between dockerd coming up and the runtime
#     binding; a `docker` call in that window fails with "no such file", which is preferable to a
#     socket that silently bypasses labeling.
install -d -m 0750 -o root -g docker /run/unc-docker
install -d -m 0755 -o "$RUN_AS_USER" -g "$RUN_AS_USER" /run/unc-docker-fallback
if [ ! -e /var/run/docker.sock ] && [ ! -L /var/run/docker.sock ]; then
  ln -s /run/unc-docker-fallback/docker.sock /var/run/docker.sock
fi
# The runtime reads UNC_DOCKER_SOCKET to find the real daemon. DOCKER_HOST is deliberately NOT
# exported: it is inherited by every agent the runtime spawns, and an agent whose own proxy failed
# to start would then talk to the daemon directly and create containers nobody can attribute. With
# it unset those agents fall back to /var/run/docker.sock, which is the labeling fallback proxy.
# The readiness probe below sets it per-command instead.
export UNC_DOCKER_SOCKET=unix:///run/unc-docker/dockerd.sock
DOCKERD_SOCK=unix:///run/unc-docker/dockerd.sock

# Docker puts every container in a child cgroup of /docker, and cgroup v2
# weighs that group (default cpu.weight 100) against each root-cgroup thread
# (the runtime at nice 0 ~ weight 100, harness CLIs at nice 5 ~ weight 33).
# Process nice alone leaves containers ahead of the harnesses, so the group
# gets weight 1, the cgroup equivalent of nice 19. See runtime/src/priority.rs.
# Best effort: without a delegated cpu controller containers are plain threads
# and the nice 19 below is what orders them.
CGROUP_ROOT=/sys/fs/cgroup
if [ -w "$CGROUP_ROOT/cgroup.subtree_control" ]; then
  echo +cpu >"$CGROUP_ROOT/cgroup.subtree_control" 2>/dev/null || true
  mkdir -p "$CGROUP_ROOT/docker" 2>/dev/null || true
  if echo 1 >"$CGROUP_ROOT/docker/cpu.weight" 2>/dev/null; then
    log "docker cgroup cpu.weight=1 (workload tier)"
  else
    warn "could not set docker cgroup cpu.weight; containers keep the default share"
  fi
fi

# Docker networks take the uplink's MTU. dockerd defaults to 1500 whatever the uplink has, and a
# container on a larger MTU advertises a TCP segment size the uplink cannot carry: large downloads
# then depend on the sender acting on ICMP "fragmentation needed", and hang when it does not.
# --mtu covers the default bridge only; the network option covers networks created later.
DOCKERD_MTU_ARGS=()
if mtu="$(default_route_mtu)" && is_uint "$mtu"; then
  DOCKERD_MTU_ARGS=(--mtu="$mtu" --default-network-opt="bridge=com.docker.network.driver.mtu=$mtu")
  log "docker network MTU: $mtu"
else
  warn "could not read the default route's MTU; docker networks keep MTU 1500"
fi

# 4. Supervise dockerd: restart on crash so a daemon death doesn't silently
#    leave the runtime up with no engine (the readiness/liveness probes also
#    gate on `docker info` — with no DOCKER_HOST in the pod env those probes now
#    reach the daemon through the runtime's fallback proxy, which answers only
#    once the runtime is up; that is the right readiness semantics anyway).
(
  while true; do
    # nice 19: containerd, the shims and every agent container (test
    # databases, compose stacks) inherit the workload tier, below the
    # runtime (0) and the harness CLIs (5). See runtime/src/priority.rs.
    nice -n 19 dockerd "${DOCKERD_MTU_ARGS[@]}" >>/var/log/dockerd.log 2>&1 || log "dockerd exited ($?) — restarting"
    sleep 1
  done
) &

# 5. Wait for the socket before handing control to the workload.
for i in $(seq 1 60); do
  if DOCKER_HOST="$DOCKERD_SOCK" docker info >/dev/null 2>&1; then
    log "dockerd ready after ${i}s"
    break
  fi
  if [ "$i" -eq 60 ]; then
    log "FATAL: dockerd did not become ready within 60s"
    exit 1
  fi
  sleep 1
done

trim_store /var/lib/docker &

# 6. Return idle page cache to the host. A VM guest fills RAM with page cache and never
#    releases it on its own, so the hypervisor's host-side footprint ratchets up to the VM's
#    full size and stays there even when the workload is idle. Dropping CLEAN page cache turns
#    it back into free pages, which virtio-balloon free-page reporting hands to the host
#    (free-page reporting never sees cache, only free pages — hence this loop).
#
#    Costs a re-read of whatever was evicted (docker layers, git objects), so it is OPT-IN:
#    disabled unless CACHE_RECLAIM_INTERVAL is set to a positive number of seconds (300 is a
#    reasonable value). Leave it off where the host cannot reclaim the freed pages anyway —
#    e.g. confidential guests, whose memory is pinned and encrypted, so this would be pure cost.
#    Backgrounded before prepare exits, so it survives as a child of unc-init.
if [ "${CACHE_RECLAIM_INTERVAL}" -gt 0 ] 2>/dev/null; then
  (
    while true; do
      sleep "$CACHE_RECLAIM_INTERVAL"
      reclaim_cache_once || true
    done
  ) &
  log "page-cache reclaim: every ${CACHE_RECLAIM_INTERVAL}s once cached >= ${CACHE_RECLAIM_MIN_MIB}MiB"
fi

# 6b. Compact guest memory while idle. Free-page reporting only hands back free blocks of
#     page_reporting_order or larger, so free memory fragmented below that stays backed on the
#     host for as long as the guest lives: host footprint == guest in use + guest free below the
#     order. Short-lived agent processes fragment it fast, and the kernel's own proactive
#     compaction measures fragmentation as a share of ALL free memory at 2 MiB, so a guest with
#     a few large free blocks never trips it — a 40 GiB guest on s0 sat on ~20 GiB this way for
#     a whole idle night, and one compaction handed back 11.5 GiB in 30s.
#
#     Every COMPACT_CHECK_INTERVAL seconds, once the current wait has passed, run compact_once:
#     when the guest is idle and enough is stranded it drops caches and compacts. Both cost the
#     workload — re-reading evicted files, re-walking virtio-fs metadata, faults on migrated
#     pages — which is why it waits for idle. A run that recovers less than a quarter of what was
#     stranded doubles the wait before the next one, up to COMPACT_MAX_INTERVAL; a run that pays
#     off resets it to COMPACT_MIN_INTERVAL.
#
#     Opt-in like the reclaim loop above (COMPACT_CHECK_INTERVAL unset or 0 disables), for the
#     same reason: where the host cannot reclaim freed pages this is pure cost.
if [ "${COMPACT_CHECK_INTERVAL}" -gt 0 ] 2>/dev/null; then
  if [ ! -r "$PAGE_REPORTING_ORDER_PARAM" ]; then
    log "idle compaction: disabled, this kernel has no free-page reporting"
  else
    (
      order="$(cat "$PAGE_REPORTING_ORDER_PARAM")"
      wait_s="$COMPACT_MIN_INTERVAL"
      last=0
      while true; do
        sleep "$COMPACT_CHECK_INTERVAL"
        [ $(($(date +%s) - last)) -ge "$wait_s" ] || continue
        if next="$(compact_once "$order" "$wait_s")"; then
          wait_s="$next"
          last="$(date +%s)"
        fi
      done
    ) &
    log "idle compaction: every ${COMPACT_CHECK_INTERVAL}s when load <= ${COMPACT_IDLE_LOAD}" \
      "and free below the reporting order >= max(${COMPACT_STRANDED_MIN_MIB}MiB, ${COMPACT_STRANDED_MIN_PCT}% of used)"
  fi
fi


exit 0
