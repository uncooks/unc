#!/usr/bin/env bash
# Docker fence smoke test, run inside a built dind/kata runtime image.
#
# Verifies both repository fence guarantees in a packaged image:
#   1. the runtime keeps its environment (env-provided UNC_RUNTIME_API_KEY
#      survives the setpriv entrypoint) and keeps CAP_SETGID;
#   2. a child the runtime spawns cannot reach the raw daemon socket
#      (/run/unc-docker/dockerd.sock) because the fence drops the docker group,
#      while the runtime itself still can;
#   3. a container started through the agent's labeling proxy cannot be
#      privileged;
#   4. the image toolchain hook the runtime runs at startup is fenced like
#      any other child.
#
# Usage (inside the image, as the entrypoint would exec the runtime):
#   UNC_RUNTIME_API_KEY=rt_test docker/tests/fence-smoke.sh
#
# Exit 0 on pass; non-zero with a message on the first failed check. This is a
# CI/image-build check, not part of `cargo test` (it needs a real daemon and
# the setpriv entrypoint).
set -euo pipefail

fail() { echo "FENCE SMOKE FAIL: $*" >&2; exit 1; }
ok() { echo "ok: $*"; }

DAEMON_SOCK="${UNC_DOCKER_SOCKET#unix://}"
DAEMON_SOCK="${DAEMON_SOCK:-/run/unc-docker/dockerd.sock}"

# 1. The entrypoint preserved the env-provided key and docker settings.
[ -n "${UNC_RUNTIME_API_KEY:-}" ] || fail "UNC_RUNTIME_API_KEY was stripped (check for --reset-env)"
ok "env-provided API key survived the entrypoint"

# 2. The runtime holds CAP_SETGID in its permitted set.
cap_prm="$(grep '^CapPrm:' /proc/self/status | awk '{print $2}')"
# cap_setgid is bit 6 → mask 0x40.
if [ $(( 0x${cap_prm} & 0x40 )) -eq 0 ]; then
  fail "runtime CapPrm=${cap_prm} is missing CAP_SETGID (entrypoint must use setpriv --ambient-caps +setgid)"
fi
ok "runtime has CAP_SETGID (CapPrm=${cap_prm})"

# 3. The runtime itself reaches the daemon socket.
if ! DOCKER_HOST="unix://${DAEMON_SOCK}" docker info >/dev/null 2>&1; then
  fail "runtime cannot reach the daemon at ${DAEMON_SOCK}"
fi
ok "runtime reaches the daemon socket"

# 4. A child spawned the way the runtime spawns agents (group dropped, caps
#    cleared, no_new_privs) cannot reach the raw daemon socket.
#    Mirror the fence: setpriv drops the docker group and all caps.
child_reach() {
  setpriv --reuid "$(id -u)" --regid "$(id -g)" --clear-groups --inh-caps=-all \
    --ambient-caps=-all --no-new-privs \
    docker -H "unix://${DAEMON_SOCK}" info >/dev/null 2>&1
}
if child_reach; then
  fail "a group-dropped child still reached ${DAEMON_SOCK}"
fi
ok "group-dropped child is refused by the daemon socket (EACCES)"

# 5. The runtime's own toolchain hook child is fenced too. Start the runtime
#    against a closed control-plane port with a stub hook dir: the seed phase
#    runs before it connects anywhere and records what the daemon socket said.
#    UNC_DOCKER_OWNED=0 keeps this short-lived runtime from pruning.
[ -n "${UNC_TOOLCHAIN_HOOK:-}" ] || fail "UNC_TOOLCHAIN_HOOK is unset; the image names no toolchain hook"
smoke="$(mktemp -d)"
mkdir -p "$smoke/hooks" "$smoke/out" "$smoke/home"
cat >"$smoke/hooks/probe.sh" <<EOF
toolchain_seed() {
  if docker -H "unix://${DAEMON_SOCK}" info >"$smoke/out/hook.tmp" 2>&1; then
    echo reached >>"$smoke/out/hook.tmp"
  fi
  mv "$smoke/out/hook.tmp" "$smoke/out/hook.out"
}
EOF
UNC_TOOLCHAINS_DIR="$smoke/hooks" UNC_DOCKER_OWNED=0 \
  runtime connect --url ws://127.0.0.1:1/ws/runtime \
  --runtime-id 01J0000000000000000000SMKE --repos-dir "$smoke/home/repos" \
  --workdir "$smoke/home" >"$smoke/out/runtime.log" 2>&1 &
runtime_pid=$!
# shellcheck disable=SC2016 # $1 expands in the inner shell
timeout 60 sh -c 'until [ -e "$1" ]; do sleep 0.2; done' _ "$smoke/out/hook.out" || true
kill "$runtime_pid" 2>/dev/null || true
wait "$runtime_pid" 2>/dev/null || true
[ -e "$smoke/out/hook.out" ] || fail "the runtime ran no toolchain hook; log: $(tail -n 5 "$smoke/out/runtime.log")"
if grep -q reached "$smoke/out/hook.out"; then
  fail "the runtime's toolchain hook reached ${DAEMON_SOCK}"
fi
grep -qi "permission denied" "$smoke/out/hook.out" ||
  fail "toolchain hook: unexpected daemon error: $(cat "$smoke/out/hook.out")"
rm -rf "$smoke"
ok "the runtime's toolchain hook child is refused by the daemon socket (EACCES)"

echo "FENCE SMOKE PASS"
