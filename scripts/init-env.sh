#!/bin/sh
# Creates .env from .env.example when it is missing, then generates every
# required secret that is still empty. A secret that already has a value is
# kept: a new LOCAL_KBS_MASTER_KEY or APP_SECRETS_KEYRING makes the
# credentials stored under the old one unreadable.
set -eu
umask 077

cd "$(dirname "$0")/.."

if ! command -v openssl >/dev/null 2>&1; then
  echo "init-env: openssl is required" >&2
  exit 1
fi

if [ ! -f .env ]; then
  cp .env.example .env
  echo "Created .env from .env.example"
fi

fill() {
  name=$1
  value=$2
  if ! grep -q "^$name=" .env; then
    printf '%s=%s\n' "$name" "$value" >>.env
    echo "Generated $name"
  elif grep -q "^$name=\$" .env; then
    tmp=$(mktemp .env.XXXXXX)
    awk -v name="$name" -v value="$value" \
      '$0 == name "=" { print name "=" value; next } { print }' .env >"$tmp"
    mv "$tmp" .env
    echo "Generated $name"
  else
    echo "Kept $name"
  fi
}

fill BETTER_AUTH_SECRET "$(openssl rand -hex 32)"
fill MCP_SESSION_JWT_SECRET "$(openssl rand -hex 32)"
fill LOCAL_KBS_MASTER_KEY "$(openssl rand -hex 32)"
fill APP_SECRETS_KEYRING "key1:$(openssl rand -hex 32)"
fill POSTGRES_PASSWORD "$(openssl rand -hex 32)"
