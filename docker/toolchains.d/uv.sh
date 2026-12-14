# shellcheck shell=sh
# uv toolchain hook (see docker/unc-toolchain.sh). The cache location is the
# image's system uv config (`cache-dir` in /etc/uv/uv.toml, i.e.
# /home/unc/.cache/uv); seed drops unused cache entries.
#
# `uv cache prune` needs the cache lock to itself, and a running uv or uvx
# process using this cache holds a shared lock on it until it exits; a uvx
# stdio MCP server holds it for as long as the server runs. So the prune runs
# in seed, before any agent is admitted. A lock still held after
# UV_PRUNE_LOCK_TIMEOUT seconds skips this start's prune. uv below 0.9.16
# ignores the bound for prune and waits up to the runtime's seed deadline.

UV_PRUNE_LOCK_TIMEOUT=5

toolchain_seed() {
  command -v uv >/dev/null 2>&1 || return 0
  status=0
  { err=$(UV_LOCK_TIMEOUT="$UV_PRUNE_LOCK_TIMEOUT" uv cache prune 2>&1 >&3 3>&-); } 3>&1 || status=$?
  case "$status:$err" in
    0:*) ;;
    *'when waiting for lock'*)
      echo 'cache in use by another uv process; prune skipped'
      return 0
      ;;
  esac
  if [ -n "$err" ]; then
    printf '%s\n' "$err" >&2
  fi
  return "$status"
}
