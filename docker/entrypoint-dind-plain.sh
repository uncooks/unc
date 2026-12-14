#!/bin/bash
# =============================================================================
# unc — docker-in-docker entrypoint (plain containers, no Kata)
# =============================================================================
# Root prepare step run to completion by unc-init. It starts a supervised
# dockerd and prepares socket directories; unc-init starts the workload.
# Guest block devices and proc/sys setup belong to unc-init's kata mode.
#
# REQUIREMENTS
#   * `--privileged` (dockerd needs to mount, manage cgroups and load modules).
#   * A volume on /var/lib/docker. Without one, the data-root lands on the
#     container's own overlayfs, where overlay2 refuses to run and docker falls
#     back to `vfs` — which copies the whole filesystem per layer and will eat
#     the disk. `docker info` reports the driver in use; check it once.
#
# Env:
#   RUN_AS_USER   user to exec the workload as (default: unc).
# =============================================================================
# Pin the system PATH before anything runs. The image PATH ends in store dirs
# the workload user can write (~/.cache/cargo/bin, ~/.cache/go/bin), and this
# script runs as root; unc-init gives the workload the initial image PATH.
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
set -euo pipefail

RUN_AS_USER="${RUN_AS_USER:-unc}"
DOCKERD_SOCK=unix:///run/unc-docker/dockerd.sock

log() { echo "entrypoint-dind-plain: $*" >&2; }
warn() { printf '%s\n' "$*" >>"${UNC_INIT_WARNINGS:?set by unc-init}"; }

# 1. Socket layout. dockerd listens on /run/unc-docker/dockerd.sock (pinned in
#    docker/daemon.json), which leaves the well-known /var/run/docker.sock free
#    for the runtime's own labeling proxy — the thing that stamps `unc.agent-id`
#    onto containers so they can be reclaimed when the agent that started them
#    exits. An agent that ignores its per-agent DOCKER_HOST and reaches for the
#    default path still lands on a proxy and still gets labeled.
#
#    The runtime cannot prepare this itself: it runs as $RUN_AS_USER (uid 1000)
#    and /run is root-owned 0755, so it can neither create a socket there nor
#    chown the path. Root does it here — a directory the workload user owns,
#    plus a symlink at the default path pointing into it. The symlink dangles
#    between dockerd coming up and the runtime binding; a `docker` call in that
#    window fails with "no such file", which beats a socket that silently
#    bypasses labeling.
install -d -m 0750 -o root -g docker /run/unc-docker
install -d -m 0755 -o "$RUN_AS_USER" -g "$RUN_AS_USER" /run/unc-docker-fallback
if [ ! -e /var/run/docker.sock ] && [ ! -L /var/run/docker.sock ]; then
  ln -s /run/unc-docker-fallback/docker.sock /var/run/docker.sock
fi
# The runtime reads UNC_DOCKER_SOCKET to find the real daemon. DOCKER_HOST is
# deliberately NOT exported: every agent inherits the runtime's environment, and
# an agent whose own proxy failed to start would then talk to the daemon
# directly and create containers nobody can attribute. Unset, those agents fall
# through to /var/run/docker.sock, which is the labeling fallback proxy.
export UNC_DOCKER_SOCKET="$DOCKERD_SOCK"

mkdir -p /var/lib/docker
chown "${RUN_AS_USER}:${RUN_AS_USER}" /home/unc 2>/dev/null || true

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

# 2. Supervise dockerd: restart on crash, so a daemon death doesn't leave the
#    runtime up with no engine.
(
  while true; do
    # nice 19: containerd, the shims and every agent container (test
    # databases, compose stacks) inherit the workload tier, below the
    # runtime (0) and the harness CLIs (5). See runtime/src/priority.rs.
    nice -n 19 dockerd >>/var/log/dockerd.log 2>&1 || log "dockerd exited ($?) — restarting"
    sleep 1
  done
) &

# 3. Wait for the daemon before handing control to the workload.
for i in $(seq 1 60); do
  if DOCKER_HOST="$DOCKERD_SOCK" docker info >/dev/null 2>&1; then
    driver="$(DOCKER_HOST="$DOCKERD_SOCK" docker info -f '{{.Driver}}' 2>/dev/null || echo '?')"
    log "dockerd ready after ${i}s (storage driver: ${driver})"
    # `vfs` means /var/lib/docker is on the container's overlayfs with no volume
    # mounted. It works, and it will fill the disk: every layer is a full copy.
    if [ "$driver" = "vfs" ]; then
      warn "storage driver is vfs — mount a volume on /var/lib/docker"
    fi
    break
  fi
  if [ "$i" -eq 60 ]; then
    log "FATAL: dockerd did not become ready within 60s; last lines of its log:"
    tail -n 20 /var/log/dockerd.log >&2 || true
    exit 1
  fi
  sleep 1
done

exit 0
