#!/usr/bin/env bats
# Opt-in n1 gate: set UNC_TEST_LIVE_{CP_URL,KBS_URL,RUNTIME_ID,API_KEY,ACCOUNT_ID,IMAGE_DIGEST},
# then run sudo -E unshare -m --propagation private bats <this file>.
bats_require_minimum_version 1.5.0
setup() {
  [ -n "${UNC_TEST_LIVE_CP_URL:-}" ] && [ -n "${UNC_TEST_LIVE_RUNTIME_ID:-}" ] && [ -n "${UNC_TEST_LIVE_API_KEY:-}" ] || skip "live CP/runtime credentials not configured"
  [ -n "${UNC_TEST_LIVE_KBS_URL:-}" ] || skip "live KBS URL not configured"
  [ -n "${UNC_TEST_LIVE_ACCOUNT_ID:-}" ] && [ -n "${UNC_TEST_LIVE_IMAGE_DIGEST:-}" ] || skip "live account id/image digest not configured"
  [ "$(id -u)" -eq 0 ] || skip "root required"
  unshare -m --propagation private true 2>/dev/null || skip "mount namespace unavailable"
  id unc >/dev/null 2>&1 || skip "unc user required"
  getent group docker >/dev/null || skip "docker group required"
  INIT="${UNC_INIT_BIN:-$BATS_TEST_DIRNAME/../../target/debug/unc-init}"
  RUNTIME="${UNC_RUNTIME_BIN:-$BATS_TEST_DIRNAME/../../target/debug/runtime}"
  [ -x "$INIT" ] && [ -x "$RUNTIME" ] || skip "debug binaries required"
  [ ! -e /dev/mapper/unc-store ] || skip "unc-store mapper already in use"
  FIX=$(mktemp -d /var/tmp/unc-init-live.XXXXXX)
  chmod 0755 "$FIX"
  cp "$INIT" "$FIX/unc-init"
  mkdir "$FIX/bin"
  cp "$RUNTIME" "$FIX/bin/runtime"
  cp "$BATS_TEST_DIRNAME/../runtime-home.sh" "$FIX/bin/runtime-home"
  chmod +x "$FIX/bin/runtime-home"
  LOOP=
  INIT_LOOP=
  BOOT_PID=
}
teardown() {
  if [ -n "${BOOT_PID:-}" ]; then kill -- -"$BOOT_PID" 2>/dev/null || true; wait "$BOOT_PID" 2>/dev/null || true; fi
  cryptsetup close unc-store >/dev/null 2>&1 || true
  [ -z "${LOOP:-}" ] || losetup -d "$LOOP"
  [ -z "${INIT_LOOP:-}" ] || losetup -d "$INIT_LOOP"
  [ -z "${FIX:-}" ] || rm -rf "$FIX"
}
@test "live Trustee unlocks LUKS, admits and refreshes beyond five minutes" {
  python3 - "$FIX/initdata" <<'PYTHON'
import gzip, json, os, struct, sys
values = {'unc.account':os.environ['UNC_TEST_LIVE_ACCOUNT_ID'], 'unc.runtime_id':os.environ['UNC_TEST_LIVE_RUNTIME_ID'], 'unc.runtime_image':os.environ['UNC_TEST_LIVE_IMAGE_DIGEST'], 'unc.toolchain':os.environ['UNC_TEST_LIVE_IMAGE_DIGEST'], 'unc.kbs_url':os.environ['UNC_TEST_LIVE_KBS_URL']}
raw = 'version = "0.1.0"\nalgorithm = "sha256"\n[data]\n' + ''.join(json.dumps(k)+' = '+json.dumps(v)+'\n' for k,v in values.items())
z = gzip.compress(raw.encode())
b = b'initdata' + struct.pack('<Q',len(z)) + z
open(sys.argv[1],'wb').write(b + bytes((-len(b)) % 512))
PYTHON
  INIT_LOOP=$(losetup --find --show "$FIX/initdata")
  truncate -s 256M "$FIX/store"
  LOOP=$(losetup --find --show "$FIX/store")
  export UNC_STORE_DEVICE="$LOOP" UNC_TEST_INITDATA_DEVICE="$INIT_LOOP"
  export UNC_RUNTIME_API_KEY="$UNC_TEST_LIVE_API_KEY" RUN_AS_USER=unc
  cat >"$FIX/boot" <<'SH'
#!/bin/bash
set -euo pipefail
fix=$(dirname "$0")
mount --bind "$fix/bin" /usr/local/bin
url=${UNC_TEST_LIVE_CP_URL/https:/wss:}
url=${url/http:/ws:}
case "$url" in */ws/runtime) ;; *) url="${url%/}/ws/runtime" ;; esac
exec "$fix/unc-init" --mode kata -- runtime connect --url "$url" --runtime-id "$UNC_TEST_LIVE_RUNTIME_ID" --repos-dir /home/unc/repos
SH
  chmod +x "$FIX/boot"
  install -m 0600 /dev/null "$FIX/log"
  setsid unshare -m --propagation private "$FIX/boot" >"$FIX/log" 2>&1 &
  BOOT_PID=$!
  # Keep logs private: they contain identity metadata from the live environment.
  for _ in $(seq 90); do
    kill -0 "$BOOT_PID" || { tail -30 "$FIX/log" >&2; return 1; }
    cryptsetup status unc-store >/dev/null 2>&1 && grep -q 'trustee admission established' "$FIX/log" && break
    sleep 2
  done
  cryptsetup status unc-store
  grep -q 'trustee admission established' "$FIX/log"
  sleep 305
  kill -0 "$BOOT_PID"
  local before after
  before=$(grep -c 'token refresh acknowledged' "$FIX/log" || true)
  for _ in $(seq 150); do
    kill -0 "$BOOT_PID"
    after=$(grep -c 'token refresh acknowledged' "$FIX/log" || true)
    [ "$after" -le "$before" ] || break
    sleep 2
  done
  [ "$after" -gt "$before" ]
}
