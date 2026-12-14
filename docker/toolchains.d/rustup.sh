# shellcheck shell=sh
# rustup store migration hook (see docker/unc-toolchain.sh). The image bakes no
# Rust: mise installs it into the store (RUSTUP_HOME, CARGO_HOME) on demand.
#
# Stores seeded by earlier images that baked rustup into /usr/local/rustup and
# /usr/local/cargo carry links from $CARGO_HOME/bin into /usr/local/cargo, which
# dangle once that tree is gone. mise's rustup-init then fails writing its
# `rustup` proxy through the dangling link. The seed removes those links and
# the $RUSTUP_HOME/.unc-baked record of the copied toolchains. The copies stay;
# the runtime's mise GC removes one only once mise installed that version for a
# project or the runtime-wide list, it went unused past retention, and it is not
# the rustup default. settings.toml is left alone: the copied one already had
# rustup's `default` profile.
#
# Every step is idempotent, so the seed runs it at each start.

CARGO_BAKED=/usr/local/cargo

toolchain_seed() {
  cargo="${CARGO_HOME:-}"
  if [ -n "$cargo" ] && [ -d "$cargo/bin" ]; then
    for entry in "$cargo"/bin/* "$cargo"/bin/.[!.]* "$cargo"/bin/..?*; do
      [ -L "$entry" ] || continue
      case "$(readlink "$entry")" in
        "$CARGO_BAKED"/*) rm -f "$entry" ;;
      esac
    done
  fi

  home="${RUSTUP_HOME:-}"
  if [ -n "$home" ]; then
    rm -f "$home/.unc-baked"
  fi
}
