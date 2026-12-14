#!/bin/sh
# Toolchain hook runner: unc-toolchain <phases|seed|gc|configure|install>.
#
# The runtime runs `$UNC_TOOLCHAIN_HOOK seed` at startup, waits for it, then
# starts `$UNC_TOOLCHAIN_HOOK gc` in the background. It probes `phases` for
# support for updating the global mise config from stdin (`configure`) and
# installing the selected tools (`install`). The runtime runs each phase in
# the tool sandbox, so it reaches what an agent reaches and nothing more.
#
# Each toolchain ships one POSIX sh file in $UNC_TOOLCHAINS_DIR (default
# /etc/unc/toolchains.d), named <name>.sh. Files are sourced in lexical order,
# each in its own subshell under `set -eu`, and may define:
#
#   toolchain_seed   link or copy image-baked state into the shared caches,
#                    and short cache maintenance that needs no agent running
#                    (seed runs before admission)
#   toolchain_gc     run the tool's own cache garbage collection
#
# A hook that fails is reported as `unc-toolchain: <name>: ...` and the others
# still run. Hooks cannot set the environment of the runtime or of agents; use
# image ENV or a config file the hook writes.
#
# Helper available to hooks:
#
#   unc_link_tree SRC DST
#     Make DST a real directory, symlink every non-dot entry of SRC missing from
#     DST, and drop symlinks in DST that point into SRC and dangle. Real entries
#     in DST are left alone; dot-entries (tool metadata) are never linked.
#     Its variables are prefixed _ult_, so hooks keep their own names.

set -u

# shellcheck disable=SC2317 # called by the hooks
unc_link_tree() {
  _ult_src="$1"
  _ult_dst="$2"
  [ -d "$_ult_src" ] || return 0
  if [ -L "$_ult_dst" ]; then
    rm -f "$_ult_dst"
  fi
  mkdir -p "$_ult_dst"
  for _ult_entry in "$_ult_dst"/* "$_ult_dst"/.[!.]* "$_ult_dst"/..?*; do
    [ -L "$_ult_entry" ] || continue
    [ -e "$_ult_entry" ] && continue
    case "$(readlink "$_ult_entry")" in
      "$_ult_src"/*) rm -f "$_ult_entry" ;;
    esac
  done
  for _ult_entry in "$_ult_src"/*; do
    [ -e "$_ult_entry" ] || continue
    _ult_name="${_ult_entry##*/}"
    if [ ! -e "$_ult_dst/$_ult_name" ] && [ ! -L "$_ult_dst/$_ult_name" ]; then
      ln -s "$_ult_entry" "$_ult_dst/$_ult_name"
    fi
  done
}

phase="${1:-}"
case "$phase" in
  phases) printf '%s\n' 'seed gc configure install'; exit ;;
  configure)
    case "${HOME:-}" in
      /*) ;;
      *) echo 'unc-toolchain: configure requires an absolute HOME' >&2; exit 2 ;;
    esac
    config_dir="${HOME%/}/.config/mise"
    mkdir -p -- "$config_dir" || exit 1
    temp=$(mktemp -- "$config_dir/.config.toml.XXXXXX") || exit 1
    trap 'rm -f -- "$temp"' 0
    trap 'exit 1' HUP INT TERM
    cat >"$temp" || exit 1
    mv -fT -- "$temp" "$config_dir/config.toml"
    exit
    ;;
  install) cd / && exec mise install; exit 1 ;;
  seed | gc) ;;
  *)
    echo "usage: unc-toolchain <phases|seed|gc|configure|install>" >&2
    exit 2
    ;;
esac

# Resolve mise tools without consulting any project config.
cd / || exit 1

hooks_dir="${UNC_TOOLCHAINS_DIR:-/etc/unc/toolchains.d}"
if [ -e "$hooks_dir" ] && { [ ! -r "$hooks_dir" ] || [ ! -x "$hooks_dir" ]; }; then
  echo "unc-toolchain: cannot read $hooks_dir" >&2
  exit 1
fi
failed=0
for hook in "$hooks_dir"/*.sh; do
  [ -f "$hook" ] || continue
  name="${hook##*/}"
  name="${name%.sh}"
  (
    set -eu
    # shellcheck disable=SC2317 # defaults the hook may replace
    toolchain_seed() { :; }
    # shellcheck disable=SC2317
    toolchain_gc() { :; }
    # shellcheck source=/dev/null
    . "$hook"
    "toolchain_$phase"
  )
  status=$?
  if [ "$status" -ne 0 ]; then
    echo "unc-toolchain: $name: $phase failed (exit $status)" >&2
    failed=1
  fi
done
exit "$failed"
