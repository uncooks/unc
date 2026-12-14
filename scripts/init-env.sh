#!/bin/sh
# Creates the env file from .env.example when it is missing, then generates
# every required secret that is still empty, and the Web Push key pair. A
# secret that already has a value is kept: a new LOCAL_KBS_MASTER_KEY or
# APP_SECRETS_KEYRING makes the credentials stored under the old one
# unreadable, and a new VAPID key pair drops every device's push subscription.
#
# The last NAME= line is the effective one, as Compose reads it, with an
# optional export prefix, blanks around the name and "=", and CRLF line endings
# allowed. It is empty when its value is blank, "" or '', optionally followed by
# a # comment.
#
# Usage: init-env.sh [env-file]
# The env file defaults to .env at the repository root. A relative path
# resolves from the current directory.
set -eu
umask 077

root=$(cd "$(dirname "$0")/.." && pwd)
env_file=${1:-$root/.env}

if ! command -v openssl >/dev/null 2>&1; then
  echo "init-env: openssl is required" >&2
  exit 1
fi

if [ ! -f "$env_file" ]; then
  cp "$root/.env.example" "$env_file"
  echo "Created $env_file from .env.example"
fi

# One assignment matcher for reads and writes.
assignment='
function assigns(line, name) {
  sub(/\r$/, "", line)
  return line ~ ("^[ \t]*(export[ \t]+)?" name "[ \t]*=")
}
function blank(line) {
  sub(/\r$/, "", line)
  sub(/^[^=]*=/, "", line)
  return line ~ "^[ \t]*((\"\"|\047\047)[ \t]*(#.*)?|([ \t]+#.*)?)$"
}'

has_value() {
  awk -v name="$1" "$assignment"'
    assigns($0, name) { set = !blank($0) }
    END { exit !set }
  ' "$env_file"
}

# Sets each NAME=VALUE pair in one rename: the last NAME= line is replaced,
# or the entry is appended. awk ends every line with a newline, so a final
# line without one is never joined to an appended entry.
write_env() {
  tmp=$(mktemp "$env_file.XXXXXX")
  cp "$env_file" "$tmp"
  names=""
  while [ $# -gt 0 ]; do
    awk -v name="$1" -v value="$2" "$assignment"'
      NR == FNR { if (assigns($0, name)) last = FNR; next }
      FNR == last { print name "=" value; next }
      { print }
      END { if (!last) print name "=" value }
    ' "$tmp" "$tmp" >"$tmp.next"
    mv "$tmp.next" "$tmp"
    names="$names $1"
    shift 2
  done
  mv "$tmp" "$env_file"
  for name in $names; do
    echo "Generated $name"
  done
}

fill() {
  if has_value "$1"; then
    echo "Kept $1"
  else
    write_env "$1" "$2"
  fi
}

b64url() {
  openssl base64 -A | tr '+/' '-_' | tr -d '='
}

# VAPID keys are a P-256 pair in base64url: the 65-byte uncompressed public
# point and the 32-byte private scalar. Both are generated together or not at
# all, so an existing key never gets an unrelated partner.
fill_vapid() {
  if has_value VAPID_PUBLIC_KEY && has_value VAPID_PRIVATE_KEY; then
    echo "Kept VAPID_PUBLIC_KEY"
    echo "Kept VAPID_PRIVATE_KEY"
    return
  fi
  if has_value VAPID_PUBLIC_KEY || has_value VAPID_PRIVATE_KEY; then
    echo "init-env: VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY must be set together; left both unchanged" >&2
    return
  fi
  key=$(openssl ecparam -name prime256v1 -genkey -noout)
  # SEC1 DER of a P-256 key: a fixed 7-byte header, then the 32-byte scalar.
  header=$(printf '%s\n' "$key" | openssl ec -outform DER 2>/dev/null | head -c 7 | od -An -tx1 | tr -d ' \n')
  if [ "$header" != 30770201010420 ]; then
    echo "init-env: unexpected EC key encoding from openssl; VAPID keys not generated" >&2
    exit 1
  fi
  private=$(printf '%s\n' "$key" | openssl ec -outform DER 2>/dev/null | head -c 39 | tail -c 32 | b64url)
  public=$(printf '%s\n' "$key" | openssl ec -pubout -outform DER 2>/dev/null | tail -c 65 | b64url)
  if [ ${#private} -ne 43 ] || [ ${#public} -ne 87 ]; then
    echo "init-env: unexpected VAPID key length from openssl; VAPID keys not generated" >&2
    exit 1
  fi
  write_env VAPID_PUBLIC_KEY "$public" VAPID_PRIVATE_KEY "$private"
}

fill BETTER_AUTH_SECRET "$(openssl rand -hex 32)"
fill MCP_SESSION_JWT_SECRET "$(openssl rand -hex 32)"
fill LOCAL_KBS_MASTER_KEY "$(openssl rand -hex 32)"
fill APP_SECRETS_KEYRING "key1:$(openssl rand -hex 32)"
fill POSTGRES_PASSWORD "$(openssl rand -hex 32)"
fill_vapid
