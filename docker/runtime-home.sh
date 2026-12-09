#!/bin/sh
# Create the HOME directories toolchains write to, then exec the command.
#
# The runtime's agent sandbox lets agents write inside existing HOME entries
# but never create new ones in HOME itself. HOME is a persistent volume or a
# bind-mounted store, so directories made at build time are hidden or missing
# on existing volumes; this runs at every container start instead.
#
# UNC_RUNTIME_HOME_DIRS adds HOME-relative names, space-separated, for derived
# images with other toolchains, e.g. ENV UNC_RUNTIME_HOME_DIRS=".gradle .m2".
#
# This runs as the workload user before any sandbox exists, and agents can
# write the store dirs that sit on the image PATH (~/.cache/cargo/bin,
# ~/.cache/go/bin). So nothing here resolves through that PATH: its own
# commands and the command it execs come from the system dirs only, and the
# image PATH is handed back to the exec'd command's environment. Toolchain
# seeding is not done here; the runtime runs the image's toolchain hooks in its
# sandbox (see docker/unc-toolchain.sh).
set -eu

: "${HOME:?HOME must be set}"
: "${1:?usage: runtime-home <command> [args...]}"

image_path="${PATH:-}"
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
export PATH

for dir in .cache .config .local/share .local/state ${UNC_RUNTIME_HOME_DIRS:-}; do
  case "$dir" in
    /* | .. | ../* | */.. | */../*)
      echo "runtime-home: skipping $dir, not a HOME-relative path" >&2
      continue
      ;;
  esac
  mkdir -p "$HOME/$dir"
done

cmd=
case "$1" in
  /*) cmd="$1" ;;
  */*) ;;
  *)
    for dir in /usr/local/sbin /usr/local/bin /usr/sbin /usr/bin /sbin /bin; do
      if [ -f "$dir/$1" ] && [ -x "$dir/$1" ]; then
        cmd="$dir/$1"
        break
      fi
    done
    ;;
esac
if [ -z "$cmd" ]; then
  echo "runtime-home: $1 not found in $PATH (give an absolute path for anything else)" >&2
  exit 127
fi
shift

PATH="$image_path"
export PATH
exec "$cmd" "$@"
