#!/bin/sh
# Build-time only: install harnesses out of the active npm prefix and pin JS
# entrypoints to the image's Node rather than the project's Node.
set -eu

prefix="${UNC_HARNESS_PREFIX:-/opt/unc/harness}"
bin_dir="${UNC_HARNESS_BIN_DIR:-/usr/local/bin}"
node="${UNC_HARNESS_NODE:-/usr/local/lib/unc/node}"
cache=/tmp/unc-npm-build

fail() {
  printf 'harness-install: %s\n' "$*" >&2
  exit 1
}

# Quote a literal path for the generated POSIX sh wrapper.
quote_path() {
  printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"
}

render_wrapper() {
  target="$(realpath -e "$1")" || fail "cannot resolve $1"
  if [ ! -f "$target" ] || [ ! -r "$target" ] || [ ! -x "$target" ]; then
    fail "entrypoint is not a readable executable: $target"
  fi

  case "$(od -An -tx1 -N4 "$target")" in
    ' 7f 45 4c 46') interpreter= ;;
    *)
      if head -n 1 "$target" | LC_ALL=C grep -Eq '^#![[:blank:]]*(([^[:blank:]]*/)?env[[:blank:]]+(-S[[:blank:]]+)?|([^[:blank:]]*/)?)node([[:blank:]]|$)'; then
        if [ ! -f "$node" ] || [ ! -r "$node" ] || [ ! -x "$node" ]; then
          fail "missing Node executable: $node"
        fi
        interpreter="$node"
      else
        fail "unsupported entrypoint: $target"
      fi
      ;;
  esac
  printf '#!/bin/sh\nexec '
  if [ -n "$interpreter" ]; then
    quote_path "$interpreter"
    printf ' '
  fi
  quote_path "$target"
  printf ' "$@"\n'
}

cd /
check=false
if [ "${1:-}" = --check ]; then
  [ "$#" -eq 1 ] || fail "usage: harness-install.sh --check"
  check=true
else
  [ "$#" -gt 0 ] || fail "usage: harness-install.sh <npm package specs...>"
  trap 'rm -rf "$cache"' EXIT
  npm install --global --prefix "$prefix" --cache "$cache" \
    --allow-scripts=@anthropic-ai/claude-code,opencode-ai "$@"
  mkdir -p "$bin_dir"
fi

for name in claude codex opencode playwright-cli playwright; do
  entry="$prefix/bin/$name"
  wrapper="$bin_dir/$name"
  if "$check"; then
    if [ ! -f "$wrapper" ] || [ ! -x "$wrapper" ]; then
      fail "missing wrapper: $wrapper"
    fi
    expected="$(render_wrapper "$entry")" || exit 1
    printf '%s\n' "$expected" | cmp -s - "$wrapper" || fail "unexpected wrapper: $wrapper"
  elif [ -e "$entry" ] || [ -L "$entry" ]; then
    contents="$(render_wrapper "$entry")" || exit 1
    printf '%s\n' "$contents" >"$wrapper"
    chmod 0755 "$wrapper"
  fi
done
