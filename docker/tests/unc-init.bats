#!/usr/bin/env bats
# Tests for unc-init, the PID 1 of the Kata runtime images
# (runtime/src/bin/unc_init.rs). They run the built binary:
#
#   cargo build --bin unc-init && bats docker/tests/unc-init.bats
#
# UNC_INIT_BIN overrides the binary path. Without a built binary the tests skip,
# so the shell-only entrypoint job can keep running `bats docker/tests`.

bats_require_minimum_version 1.5.0 # `run -N`

UNC_INIT="${UNC_INIT_BIN:-$BATS_TEST_DIRNAME/../../target/debug/unc-init}"

setup() {
  [ -x "$UNC_INIT" ] || skip "unc-init not built (cargo build --bin unc-init, or set UNC_INIT_BIN)"
}

# Polls until file $1 exists (up to ~5s).
await_file() {
  for _ in $(seq 100); do
    [ -e "$1" ] && return 0
    sleep 0.05
  done
  echo "timed out waiting for $1" >&2
  return 1
}

# Prints the SigCgt (caught signals) mask of pid $1 once it has bit (signal $2 - 1)
# set, polling up to ~5s; fails if it never does.
await_caught() {
  mask=0
  for _ in $(seq 100); do
    mask="$(awk '/^SigCgt:/ { print $2 }' "/proc/$1/status" 2>/dev/null)"
    if [ -n "$mask" ] && (((0x$mask >> ($2 - 1)) & 1)); then
      echo "$mask"
      return 0
    fi
    sleep 0.05
  done
  echo "signal $2 never caught by $1 (SigCgt: $mask)" >&2
  return 1
}

@test "unc-init catches SIGTERM and SIGINT, so kata-agent does not escalate to SIGKILL" {
  "$UNC_INIT" -- sleep 30 &
  pid=$!
  status=0
  # SIGTERM is 15 and SIGINT is 2.
  await_caught "$pid" 15 && await_caught "$pid" 2 || status=$?
  kill -TERM "$pid"
  wait "$pid" || true
  [ "$status" -eq 0 ]
}

@test "a SIGTERM sent to unc-init reaches the child, and the child's status is returned" {
  ready="$BATS_TEST_TMPDIR/ready"
  got="$BATS_TEST_TMPDIR/got"
  "$UNC_INIT" -- bash -c '
    trap "echo term >\"$2\"; exit 5" TERM
    echo ready >"$1"
    while :; do sleep 0.05; done
  ' child "$ready" "$got" &
  pid=$!
  await_file "$ready"
  kill -TERM "$pid"
  status=0
  wait "$pid" || status=$?
  [ "$status" -eq 5 ]
  [ "$(cat "$got")" = term ]
}

@test "the child's exit code is unc-init's exit code" {
  run -7 "$UNC_INIT" -- sh -c 'exit 7'
  run -0 "$UNC_INIT" true
}

@test "a child killed by a signal exits unc-init with 128 + signal" {
  run -137 "$UNC_INIT" -- sh -c 'kill -KILL $$'
}

@test "an orphaned grandchild is reaped while the child keeps running" {
  export ORPHAN_PID_FILE="$BATS_TEST_TMPDIR/orphan"
  export DONE_FILE="$BATS_TEST_TMPDIR/done"
  child="$BATS_TEST_TMPDIR/child.sh"
  cat >"$child" <<'EOF'
#!/bin/sh
# The subshell exits at once, so the backgrounded sh is orphaned to unc-init.
( sh -c 'echo $$ >"$ORPHAN_PID_FILE"' & )
while [ ! -e "$DONE_FILE" ]; do sleep 0.05; done
EOF
  chmod +x "$child"
  "$UNC_INIT" -- "$child" &
  pid=$!
  await_file "$ORPHAN_PID_FILE"
  orphan=""
  for _ in $(seq 100); do
    orphan="$(cat "$ORPHAN_PID_FILE")"
    [ -n "$orphan" ] && break
    sleep 0.05
  done
  reaped=no
  for _ in $(seq 100); do
    if [ ! -e "/proc/$orphan" ]; then
      reaped=yes
      break
    fi
    sleep 0.05
  done
  touch "$DONE_FILE"
  wait "$pid"
  [ "$reaped" = yes ]
}

@test "a missing command exits 127" {
  run -127 "$UNC_INIT" -- /nonexistent/unc-init-test-command
}

@test "the child starts with no blocked signals" {
  # Not a shell: a shell can reset its own mask and hide an inherited block.
  run -0 "$UNC_INIT" -- grep '^SigBlk:' /proc/self/status
  [ "$output" = "$(printf 'SigBlk:\t0000000000000000')" ]
}
