# shellcheck shell=sh
# npm toolchain hook (see docker/unc-toolchain.sh). The cache location is the
# image's mise [env] (`npm_config_cache=/home/unc/.cache/npm`); gc checks it and drops
# unreferenced content.

toolchain_gc() {
  command -v npm >/dev/null 2>&1 || return 0
  npm cache verify
}
