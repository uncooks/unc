#!/usr/bin/env bats
# shellcheck disable=SC2030,SC2031 # Bats isolates each test; fixture functions run inside it.
# Run with sudo -E unshare -m --propagation private bats docker/tests/unc-init-root.bats.
# Each boot gets another private mount namespace; fixture files live outside /home and /tmp.
bats_require_minimum_version 1.5.0

setup() {
  [ "$(id -u)" -eq 0 ] || skip "root required"
  unshare -m --propagation private true 2>/dev/null || skip "mount namespace unavailable"
  unset UNC_TEST_INITDATA_DEVICE UNC_RUNTIME_API_KEY UNC_KBS_URL UNC_ATTESTATION_MODE UNC_RUNTIME_ID UNC_STORE_DEVICE UNC_STORE_ENCRYPTION UNC_AGENT_ENV_PASSTHROUGH
  export RUN_AS_USER=unc
  id unc >/dev/null 2>&1 || skip "unc user required"
  getent group docker >/dev/null || skip "docker group required"
  bin="${UNC_INIT_BIN:-$BATS_TEST_DIRNAME/../../target/debug/unc-init}"
  [ -x "$bin" ] || skip "unc-init not built"
  FIX=$(mktemp -d /var/tmp/unc-init-test.XXXXXX)
  chmod 0755 "$FIX"
  cp "$bin" "$FIX/unc-init"
  mkdir "$FIX/bin"
  cp "$BATS_TEST_DIRNAME/../runtime-home.sh" "$FIX/bin/runtime-home"
  chmod +x "$FIX/bin/runtime-home"
  cat >"$FIX/boot" <<'SH'
#!/bin/bash
set -euo pipefail
fix=$(dirname "$0")
mount --bind "$fix/bin" /usr/local/bin
if [ -n "${UNC_TEST_FRESH_DEV:-}" ]; then
  # A restarted Kata container: a fresh /dev where the store exists only under
  # its volumeDevice path, never under the kernel's name for that device.
  mount -t tmpfs -o mode=0755 tmpfs /dev
  for node in null:3 zero:5 full:7 random:8 urandom:9; do mknod -m 0666 "/dev/${node%:*}" c 1 "${node#*:}"; done
  ln -s /proc/self/fd /dev/fd
  mknod -m 0660 /dev/unc-store b "${UNC_TEST_FRESH_DEV%:*}" "${UNC_TEST_FRESH_DEV#*:}"
  # No udev manages this /dev, so libdevmapper creates mapper nodes itself.
  export DM_DISABLE_UDEV=1 UNC_STORE_DEVICE=/dev/unc-store
fi
exec "$fix/unc-init" "$@"
SH
  chmod +x "$FIX/boot"
  LOOP=
  OTHER_LOOP=
  MOCK_PID=
  [ ! -e /dev/mapper/unc-store ] || skip "unc-store mapper already in use"
}

teardown() {
  if [ -n "${MOCK_PID:-}" ]; then kill "$MOCK_PID" 2>/dev/null || true; wait "$MOCK_PID" 2>/dev/null || true; fi
  if [ -n "${LOOP:-}" ]; then
    cryptsetup close unc-store >/dev/null 2>&1 || true
    losetup -d "$LOOP"
  fi
  if [ -n "${OTHER_LOOP:-}" ]; then losetup -d "$OTHER_LOOP"; fi
  [ -z "${FIX:-}" ] || rm -rf "$FIX"
}

boot() {
  local result=0
  unshare -m --propagation private "$FIX/boot" "$@" || result=$?
  # Device-mapper survives the boot namespace, just as with a Kata container restart.
  return "$result"
}

@test "plain mode drops identity and caps, filters env, keeps telemetry and prints banner" {
  export UNC_RUNTIME_API_KEY=secret-should-not-leak
  export UNC_AGENT_ENV_PASSTHROUGH=EXTRA,UNC_RUNTIME_API_KEY
  export EXTRA=kept UNLISTED=dropped HYPERDX_API_KEY=telemetry
  # shellcheck disable=SC2016 # Expansion happens in the workload child.
  run boot --mode plain -- /bin/bash -c 'set -e; id; awk '"'"'/^Cap(Eff|Prm|Amb):/ {if ($2 != "0000000000000040") exit 1; n++} END {if(n != 3) exit 1}'"'"' /proc/self/status; env | sort'
  [ "$status" -eq 0 ]
  [[ "$output" == *"mode=plain store=none"* ]]
  [[ "$output" == *"uid=$(id -u unc)"* ]]
  [[ "$output" == *"docker"* ]]
  [[ "$output" == *"HOME=$(getent passwd unc | cut -d: -f6)"* ]]
  [[ "$output" == *"USER=unc"* && "$output" == *"LOGNAME=unc"* ]]
  [[ "$output" == *"PATH=$PATH"* ]]
  [[ "$output" == *"EXTRA=kept"* && "$output" == *"HYPERDX_API_KEY=telemetry"* ]]
  [[ "$output" != *"secret-should-not-leak"* && "$output" != *"UNLISTED=dropped"* ]]
}

@test "prepare completes and its orphan is adopted and reaped" {
  cat >"$FIX/prepare" <<SH
#!/bin/bash
( sleep 0.1; echo done > '$FIX/done'; echo 'late prepare warning' >> "\$UNC_INIT_WARNINGS" ) &
echo \$! > '$FIX/pid'
echo prepared > '$FIX/prepared'
SH
  chmod +x "$FIX/prepare"
  run boot --mode plain --prepare "$FIX/prepare" -- /bin/bash -c "set -e; test -e '$FIX/prepared'; sleep 0.4; test -e '$FIX/done'; test ! -e /proc/\$(cat '$FIX/pid')"
  [ "$status" -eq 0 ]
  [[ "$output" == *"unc-init: warning: late prepare warning"* ]]
}

@test "failed prepare is fatal" {
  printf '#!/bin/sh\nexit 3\n' >"$FIX/prepare"
  chmod +x "$FIX/prepare"
  run boot --mode plain --prepare "$FIX/prepare" -- /bin/true
  [ "$status" -eq 1 ]
  [[ "$output" == *"prepare failed"* ]]
}

@test "plain loop store mounts, wipes tmp, binds home and grows online" {
  command -v losetup >/dev/null || skip "losetup unavailable"
  truncate -s 128M "$FIX/store"
  LOOP=$(losetup --find --show "$FIX/store" 2>/dev/null) || skip "loop devices unavailable"
  export UNC_STORE_DEVICE="$LOOP"
  # shellcheck disable=SC2016 # Expansion happens in the workload child.
  run boot --mode kata -- /bin/bash -c 'set -e; test "$(ulimit -u)" = "$(( $(cat /proc/sys/kernel/threads-max) / 2 ))"; test -w /home/unc; test "$(stat -c %a /tmp)" = 1777; touch /tmp/old-scratch; touch /home/unc/sentinel; ulimit -u; stat -f -c %b /home'
  [ "$status" -eq 0 ]
  [[ "$output" == *"mode=kata store=plain"* ]]
  blocks_before=$(dumpe2fs -h "$LOOP" 2>/dev/null | awk '/^Block count:/ {print $3}')
  truncate -s 192M "$FIX/store"
  losetup -c "$LOOP"
  # shellcheck disable=SC2016 # Expansion happens in the workload child.
  run boot --mode kata -- /bin/bash -c 'set -e; test ! -e /tmp/old-scratch; test -e /home/unc/sentinel'
  [ "$status" -eq 0 ]
  blocks_after=$(dumpe2fs -h "$LOOP" 2>/dev/null | awk '/^Block count:/ {print $3}')
  [ "$blocks_after" -gt "$blocks_before" ]
}


# start_mock [account-id]: defaults to fixture-account.
start_mock() {
  local account="${1:-fixture-account}"
  local mock="${KBS_MOCK_BIN:-$BATS_TEST_DIRNAME/../../target/debug/examples/kbs_mock}"
  [ -x "$mock" ] || skip "kbs_mock example not built"
  command -v python3 >/dev/null || skip "python3 workload probe unavailable"
  "$mock" --account-id "$account" >"$FIX/mock-url" 2>"$FIX/mock-log" &
  MOCK_PID=$!
  for _ in $(seq 100); do
    [ ! -s "$FIX/mock-url" ] || break
    kill -0 "$MOCK_PID" 2>/dev/null || { cat "$FIX/mock-log" >&2; return 1; }
    sleep 0.05
  done
  [ -s "$FIX/mock-url" ]
  MOCK_URL=$(head -n1 "$FIX/mock-url")
  export UNC_RUNTIME_API_KEY=test-api-key
  printf '%s\n' "$account" >"$FIX/bin/unc-expect"
  cat >"$FIX/bin/runtime" <<'PYTHON'
#!/usr/bin/python3
import fcntl, json, os, sys
assert 'UNC_RUNTIME_API_KEY' not in os.environ
assert b'UNC_RUNTIME_API_KEY=' not in open('/proc/self/environ', 'rb').read()
fd = int(os.environ.pop('UNC_BOOTSTRAP_FD'))
assert fcntl.fcntl(fd, fcntl.F_GET_SEALS) == (fcntl.F_SEAL_WRITE | fcntl.F_SEAL_GROW | fcntl.F_SEAL_SHRINK | fcntl.F_SEAL_SEAL)
raw = os.read(fd, 65537)
os.close(fd)
assert len(raw) <= 65536
payload = json.loads(raw)
account = open(os.path.join(os.path.dirname(os.path.realpath(__file__)), 'unc-expect')).read().strip()
assert payload['v'] == 3 and payload['admission']['kind'] == 'local' and payload['runtimeId'] == 'root-test'
assert payload['apiKey'] == 'test-api-key'
assert payload['accountId'] == account and 'accounts' not in payload
assert 'ownerType' not in payload and 'ownerType' not in payload['admission']
assert all(k['accountId'] == account for k in payload['accountKeys'])
assert sum(k['status'] == 'active' for k in payload['accountKeys']) == 1
assert payload['store']['encrypted'] == (payload['store']['tokenKid'] is not None)
print('store kid=' + str(payload['store']['tokenKid']))
print('sealed bootstrap accepted')
if '--version' in sys.argv:
    action = sys.argv[sys.argv.index('--version') + 1]
    if action == 'write':
        open('/home/unc/sentinel', 'w').write('retained')
    elif action == 'read':
        assert open('/home/unc/sentinel').read() == 'retained'
    print('filesystem blocks=' + str(os.statvfs('/home').f_blocks))
PYTHON
  chmod +x "$FIX/bin/runtime"
}

loop_device() {
  command -v cryptsetup >/dev/null || skip "cryptsetup unavailable"
  truncate -s 128M "$FIX/store"
  LOOP=$(losetup --find --show "$FIX/store" 2>/dev/null) || skip "loop devices unavailable"
  export UNC_STORE_DEVICE="$LOOP"
  # Qualify the kernel separately; a regression in unc-init must FAIL, not skip.
  printf 'fixture-key' | cryptsetup luksFormat --type luks2 --batch-mode --pbkdf pbkdf2 --pbkdf-force-iterations 1000 --key-file - "$LOOP"
  if ! printf 'fixture-key' | cryptsetup open --key-file - "$LOOP" unc-store; then skip "kernel device-mapper/crypt target unusable"; fi
  cryptsetup close unc-store
  wipefs --all "$LOOP"
}

connect_boot() {
  boot --mode kata -- runtime connect --url "${MOCK_URL/http:/ws:}/ws/runtime" --runtime-id root-test --repos-dir /home/unc/repos --version "$1"
}

@test "sealed memfd handoff works without storage in plain mode" {
  start_mock
  run boot --mode plain -- runtime connect --url "${MOCK_URL/http:/ws:}/ws/runtime" --runtime-id root-test --repos-dir /home/unc/repos
  [ "$status" -eq 0 ]
  [[ "$output" == *"sealed bootstrap accepted"* ]]
  [[ "$output" != *"test-api-key"* ]]
}

@test "LUKS format, same-sandbox reopen and online grow preserve a sentinel" {
  start_mock
  loop_device
  run connect_boot write
  [ "$status" -eq 0 ]
  [[ "$output" == *"store=luks2 formatted"* ]]
  before=$(printf '%s\n' "$output" | sed -n 's/^filesystem blocks=//p')
  cryptsetup luksDump --dump-json-metadata "$LOOP" | grep -q 'unc-hpke-dek'
  cryptsetup status unc-store
  # Discards pass through the mapping, persisted in the header for every open.
  cryptsetup luksDump "$LOOP" | grep -Eq '^Flags:.*allow-discards'
  cryptsetup status unc-store | grep -Eq '^ *flags:.*discards'
  [ "$(lsblk -dbno DISC-MAX /dev/mapper/unc-store)" -gt 0 ]
  ln -s "$LOOP" "$FIX/store-alias"
  export UNC_STORE_DEVICE="$FIX/store-alias"
  printf '#!/bin/sh\nset -e\nfstrim -v /var/lib/docker\n' >"$FIX/prepare"
  chmod +x "$FIX/prepare"
  run boot --mode kata --prepare "$FIX/prepare" -- runtime connect --url "${MOCK_URL/http:/ws:}/ws/runtime" --runtime-id root-test --repos-dir /home/unc/repos --version read
  [ "$status" -eq 0 ]
  [[ "$output" == *"store=luks2 opened kid=fixture-key-0"* ]]
  [[ "$output" == *"/var/lib/docker: "*" trimmed"* ]]
  cryptsetup status unc-store | grep -Eq '^ *flags:.*discards'
  truncate -s 192M "$FIX/store"
  losetup -c "$LOOP"
  run connect_boot read
  [ "$status" -eq 0 ]
  after=$(printf '%s\n' "$output" | sed -n 's/^filesystem blocks=//p')
  [ "$after" -gt "$before" ]
}

@test "LUKS token re-wrap survives retirement and preserves the sentinel" {
  start_mock
  loop_device
  run connect_boot write
  [ "$status" -eq 0 ]
  curl --fail --silent -X POST "$MOCK_URL/rotate"
  run connect_boot read
  [ "$status" -eq 0 ]
  [[ "$output" != *"re-wrap unverified"* ]]
  [[ "$output" == *"store kid=fixture-key-1"* ]]
  cryptsetup luksDump --dump-json-metadata "$LOOP" | python3 -c 'import json,sys; tokens=json.load(sys.stdin)["tokens"]; assert tokens["0"]["kid"]=="fixture-key-1"; assert tokens["0"]["keyslots"]==["0"]'
  curl --fail --silent -X POST "$MOCK_URL/retire"
  run connect_boot read
  [ "$status" -eq 0 ]
  [[ "$output" == *"store=luks2 opened kid=fixture-key-1"* ]]
}

@test "a container restart reopens a mapping whose backing device has only its volume name" {
  start_mock
  loop_device
  run connect_boot write
  [ "$status" -eq 0 ]
  [[ "$output" == *"store=luks2 formatted"* ]]
  cryptsetup status unc-store
  UNC_TEST_FRESH_DEV="$((16#$(stat -c %t "$LOOP"))):$((16#$(stat -c %T "$LOOP")))"
  export UNC_TEST_FRESH_DEV
  run connect_boot read
  [ "$status" -eq 0 ]
  [[ "$output" == *"store=luks2 opened kid=fixture-key-0"* ]]
  unset UNC_TEST_FRESH_DEV
  cryptsetup status unc-store | awk -v expected="$LOOP" '$1 == "device:" { found = ($2 == expected) } END { exit !found }'
}

@test "software admission supplies the account for fresh LUKS storage" {
  start_mock custom-account
  loop_device
  run connect_boot write
  [ "$status" -eq 0 ]
  [[ "$output" == *"store=luks2 formatted account=custom-account attestation=software"* ]]
  cryptsetup luksDump --dump-json-metadata "$LOOP" | grep -q 'unc-hpke-dek'
  run connect_boot read
  [ "$status" -eq 0 ]
  [[ "$output" == *"store=luks2 opened kid=fixture-key-0 account=custom-account attestation=software"* ]]
}

@test "unc's own interrupted tokenless LUKS2 format is reformatted before first use" {
  start_mock
  loop_device
  printf 'lost-key' | cryptsetup luksFormat --type luks2 --label unc-store --subsystem unc --batch-mode --pbkdf pbkdf2 --pbkdf-force-iterations 1000 --key-file - "$LOOP"
  run connect_boot write
  [ "$status" -eq 0 ]
  [[ "$output" == *"store=luks2 formatted"* ]]
  [ "$(blkid -p -s LABEL -o value "$LOOP")" = unc-store ]
}

@test "a tokenless LUKS2 volume without the unc marker is refused and left intact" {
  start_mock
  loop_device
  printf 'foreign-key' | cryptsetup luksFormat --type luks2 --batch-mode --pbkdf pbkdf2 --pbkdf-force-iterations 1000 --key-file - "$LOOP"
  local uuid
  uuid=$(cryptsetup luksUUID "$LOOP")
  run connect_boot write
  [ "$status" -eq 1 ]
  [[ "$output" == *"refusing to wipe it"* ]]
  [ "$(cryptsetup luksUUID "$LOOP")" = "$uuid" ]
  printf 'foreign-key' | cryptsetup open --test-passphrase --key-file - "$LOOP"
}

@test "a token imported before mkfs is followed by a post-open filesystem probe" {
  start_mock
  loop_device
  printf '#!/bin/sh\nexit 74\n' >"$FIX/bin/mkfs.ext4"
  chmod +x "$FIX/bin/mkfs.ext4"
  run connect_boot write
  [ "$status" -eq 1 ]
  run cryptsetup status unc-store
  [ "$status" -eq 4 ]
  cryptsetup luksDump --dump-json-metadata "$LOOP" | grep -q 'unc-hpke-dek'
  rm "$FIX/bin/mkfs.ext4"
  run connect_boot write
  [ "$status" -eq 0 ]
  [[ "$output" == *"store=luks2 opened kid=fixture-key-0"* ]]
}

@test "an ext4 store is refused when encryption is required and boots plain on opt-out" {
  start_mock
  loop_device
  mkfs.ext4 -F "$LOOP"
  run connect_boot write
  [ "$status" -eq 1 ]
  [[ "$output" == *"plain ext4 store while encryption is required"* ]]
  [ "$(blkid -p -s TYPE -o value "$LOOP")" = ext4 ]
  export UNC_STORE_ENCRYPTION=plain
  run connect_boot write
  [ "$status" -eq 0 ]
  [[ "$output" == *"store=plain"* ]]
}

@test "a token referencing an unreleased kid is fatal without reformatting" {
  start_mock
  loop_device
  run connect_boot write
  [ "$status" -eq 0 ]
  export UNC_STORE_ENCRYPTION=plain
  run boot --mode kata -- /bin/true
  [ "$status" -eq 1 ]
  [[ "$output" == *"encrypted store requires account admission"* ]]
  cryptsetup isLuks "$LOOP"
  cryptsetup token export --token-id 0 "$LOOP" >"$FIX/token"
  python3 -c 'import json,sys; p=json.load(open(sys.argv[1])); p["kid"]="unreleased"; print(json.dumps(p))' "$FIX/token" | cryptsetup token import --token-id 0 --token-replace --json-file - "$LOOP"
  run connect_boot read
  [ "$status" -eq 1 ]
  [[ "$output" == *"kid not released"* ]]
  cryptsetup isLuks "$LOOP"
}

@test "a stale mapping on another backing device is refused and left intact" {
  start_mock
  loop_device
  truncate -s 128M "$FIX/other-store"
  OTHER_LOOP=$(losetup --find --show "$FIX/other-store")
  printf 'other-key' | cryptsetup luksFormat --type luks2 --batch-mode --pbkdf pbkdf2 --pbkdf-force-iterations 1000 --key-file - "$OTHER_LOOP"
  printf 'other-key' | cryptsetup open --key-file - "$OTHER_LOOP" unc-store
  local old_mapping
  old_mapping=$(stat -c %t:%T /dev/mapper/unc-store)
  run connect_boot write
  [ "$status" -eq 1 ]
  [[ "$output" == *"store mapping mismatch"* ]]
  [ "$(stat -c %t:%T /dev/mapper/unc-store)" = "$old_mapping" ]
  cryptsetup status unc-store | awk -v expected="$OTHER_LOOP" '$1 == "device:" { found = ($2 == expected) } END { exit !found }'
  run ! cryptsetup isLuks "$LOOP"
}

@test "failed prepare after encrypted open unmounts and closes the mapping" {
  start_mock
  loop_device
  run connect_boot write
  [ "$status" -eq 0 ]
  cryptsetup status unc-store
  printf '#!/bin/sh\nexit 3\n' >"$FIX/prepare"
  chmod +x "$FIX/prepare"
  run boot --mode kata --prepare "$FIX/prepare" -- runtime connect --url "${MOCK_URL/http:/ws:}/ws/runtime" --runtime-id root-test --repos-dir /home/unc/repos --version read
  [ "$status" -eq 1 ]
  [[ "$output" == *"prepare failed"* ]]
  [[ "$output" != *"store cleanup"* ]]
  run cryptsetup status unc-store
  [ "$status" -eq 4 ]
  run connect_boot read
  [ "$status" -eq 0 ]
}

@test "failed workload spawn after encrypted open unmounts and closes the mapping" {
  start_mock
  loop_device
  printf '#!/missing-interpreter\n' >"$FIX/bin/runtime-home"
  chmod +x "$FIX/bin/runtime-home"
  run -127 connect_boot write
  [ "$status" -eq 127 ]
  [[ "$output" == *"cannot run workload"* ]]
  [[ "$output" != *"store cleanup"* ]]
  run cryptsetup status unc-store
  [ "$status" -eq 4 ]
}

# Keep the fixture build on the caller's toolchain when this suite runs under sudo.
ensure_trustee_mock() {
  local mock="$1" cargo
  [ ! -x "$mock" ] || return 0
  if [ "${TRUSTEE_MOCK_BIN+x}" = x ]; then
    echo "TRUSTEE_MOCK_BIN is not executable: $mock" >&2
    return 1
  fi
  cargo=$(command -v cargo) || { echo "trustee_mock is missing and cargo is unavailable" >&2; return 1; }
  local -a build=("$cargo" build --manifest-path "$BATS_TEST_DIRNAME/../../runtime/Cargo.toml" --example trustee_mock)
  if [ "$(id -u)" -eq 0 ] && [ -n "${SUDO_USER:-}" ] && [ "$SUDO_USER" != root ]; then
    local -a build_env=("PATH=$PATH")
    [ -z "${CARGO_HOME:-}" ] || build_env+=("CARGO_HOME=$CARGO_HOME")
    [ -z "${RUSTUP_HOME:-}" ] || build_env+=("RUSTUP_HOME=$RUSTUP_HOME")
    [ -z "${CARGO_TARGET_DIR:-}" ] || build_env+=("CARGO_TARGET_DIR=$CARGO_TARGET_DIR")
    build=(sudo -H -u "$SUDO_USER" -- env "${build_env[@]}" "${build[@]}")
  fi
  "${build[@]}" >&2 || return 1
  [ -x "$mock" ] || { echo "cargo did not produce trustee_mock at $mock" >&2; return 1; }
}

@test "hardened Trustee attestation releases the LUKS key and sealed v3 handoff" {
  local mock="${TRUSTEE_MOCK_BIN:-$BATS_TEST_DIRNAME/../../target/debug/examples/trustee_mock}"
  ensure_trustee_mock "$mock" || return 1
  command -v python3 >/dev/null || skip "python3 unavailable"
  "$mock" >"$FIX/mock-url" 2>"$FIX/mock-log" &
  MOCK_PID=$!
  for _ in $(seq 100); do
    [ ! -s "$FIX/mock-url" ] || break
    kill -0 "$MOCK_PID" 2>/dev/null || { cat "$FIX/mock-log" >&2; return 1; }
    sleep 0.05
  done
  [ -s "$FIX/mock-url" ]
  MOCK_URL=$(head -n1 "$FIX/mock-url")
  export UNC_RUNTIME_API_KEY=test-api-key
  loop_device
  python3 - "$FIX/initdata" "$MOCK_URL" <<'PYTHON'
import gzip, os, struct, sys
init = 'version = "0.1.0"\nalgorithm = "sha256"\n[data]\n"unc.account" = "fixture-account"\n"unc.runtime_id" = "root-test"\n"unc.runtime_image" = "sha256:' + 'a'*64 + '"\n"unc.toolchain" = "sha256:' + 'a'*64 + '"\n"unc.kbs_url" = "' + sys.argv[2] + '"\n'
z = gzip.compress(init.encode())
b = b'initdata' + struct.pack('<Q', len(z)) + z
open(sys.argv[1], 'wb').write(b + bytes((-len(b)) % 512))
open(os.path.join(os.path.dirname(sys.argv[1]), 'bin', 'unc-initdata'), 'w').write(init)
PYTHON
  OTHER_LOOP=$(losetup --find --show "$FIX/initdata")
  export UNC_TEST_INITDATA_DEVICE="$OTHER_LOOP"
  cat >"$FIX/bin/runtime" <<'PYTHON'
#!/usr/bin/python3
import fcntl, json, os, sys
assert 'UNC_RUNTIME_API_KEY' not in os.environ
fd = int(os.environ.pop('UNC_BOOTSTRAP_FD'))
assert fcntl.fcntl(fd, fcntl.F_GET_SEALS) == 15
raw = os.read(fd, 65537)
os.close(fd)
assert len(raw) <= 65536
p = json.loads(raw)
assert p['v'] == 3 and p['runtimeId'] == 'root-test'
assert p['accountId'] == 'fixture-account' and 'accounts' not in p
assert p['admission']['kind'] == 'trustee'
assert 'ownerType' not in p and 'ownerType' not in p['admission']
assert 'PRIVATE KEY' in p['admission']['teeKeyPem']
assert p['admission']['attestationToken'].count('.') == 2
assert p['admission']['initData'] == open(os.path.join(os.path.dirname(os.path.realpath(__file__)), 'unc-initdata')).read()
assert 'runtimePrivateKey' not in p and 'admissionToken' not in p
assert p['accountKeys'][0]['kid'] == 'fixture-key-0'
if sys.argv[-1] == 'write':
    open('/home/unc/sentinel', 'w').write('trustee')
else:
    assert open('/home/unc/sentinel').read() == 'trustee'
print('sealed trustee bootstrap accepted')
PYTHON
  chmod +x "$FIX/bin/runtime"
  run connect_boot write
  [ "$status" -eq 0 ]
  [[ "$output" == *"sealed trustee bootstrap accepted"* && "$output" == *"store=luks2 formatted"* ]]
  [[ "$output" == *"account=fixture-account attestation=hardened"* ]]
  cryptsetup luksDump --dump-json-metadata "$LOOP" | grep -q 'unc-hpke-dek'
  run connect_boot read
  [ "$status" -eq 0 ]
  [[ "$output" == *"sealed trustee bootstrap accepted"* && "$output" == *"store=luks2 opened kid=fixture-key-0"* ]]
}
