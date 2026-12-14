# shellcheck shell=sh
# Playwright toolchain hook (see docker/unc-toolchain.sh). The image bakes
# browsers into /opt/ms-playwright; the shared browsers dir on the store gets a
# symlink per baked revision, so nothing is downloaded and a revision an agent
# installs on top lands on the store.
#
# .links is Playwright's registry of installations (one file per playwright-core
# package, naming its path). Playwright writes it on every install, so it stays
# a real directory on the store and is seeded with copies of the baked entries.

PLAYWRIGHT_BAKED=/opt/ms-playwright
PLAYWRIGHT_SHARED="${XDG_CACHE_HOME:-$HOME/.cache}/ms-playwright"

toolchain_seed() {
  [ -d "$PLAYWRIGHT_BAKED" ] || return 0
  unc_link_tree "$PLAYWRIGHT_BAKED" "$PLAYWRIGHT_SHARED"
  links="$PLAYWRIGHT_SHARED/.links"
  if [ -L "$links" ]; then
    rm -f "$links"
  fi
  mkdir -p "$links"
  for link in "$PLAYWRIGHT_BAKED"/.links/*; do
    [ -f "$link" ] || continue
    if [ ! -e "$links/${link##*/}" ]; then
      cp "$link" "$links/"
    fi
  done
}

# `playwright install` removes browsers no live installation references. With
# the seeded revisions in place it downloads nothing.
toolchain_gc() {
  command -v playwright >/dev/null 2>&1 || return 0
  [ -d "$PLAYWRIGHT_SHARED" ] || return 0
  PLAYWRIGHT_BROWSERS_PATH="$PLAYWRIGHT_SHARED" playwright install chromium
}
