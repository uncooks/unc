# shellcheck shell=sh
# pnpm toolchain hook (see docker/unc-toolchain.sh). pnpm has no system-wide
# config and ignores npmrc for its store, so seed pins the content store and
# the metadata cache under ~/.cache in the user's pnpm config. A key already
# set there is kept.

toolchain_seed() {
  config="${XDG_CONFIG_HOME:-$HOME/.config}/pnpm/config.yaml"
  mkdir -p "${config%/*}"
  touch "$config"
  # Appending after a final line without a newline would merge two keys.
  if [ -s "$config" ] && [ -n "$(tail -c 1 "$config")" ]; then
    echo >>"$config"
  fi
  if ! grep -q '^storeDir:' "$config"; then
    echo "storeDir: $HOME/.cache/pnpm/store" >>"$config"
  fi
  if ! grep -q '^cacheDir:' "$config"; then
    echo "cacheDir: $HOME/.cache/pnpm/cache" >>"$config"
  fi
}

toolchain_gc() {
  command -v pnpm >/dev/null 2>&1 || return 0
  store="$(pnpm store path)"
  [ -d "$store" ] || return 0
  pnpm store prune
}
