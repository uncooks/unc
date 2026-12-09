#!/usr/bin/env bats
# Tests for the container-start scripts that touch HOME: docker/runtime-home.sh,
# the toolchain hook runner docker/unc-toolchain.sh and the hooks it ships in
# docker/toolchains.d/. Run on Debian, the runtime image's base:
#
#   bats docker/tests

bats_require_minimum_version 1.5.0 # `run !`, `run -N`

DOCKER_DIR="$BATS_TEST_DIRNAME/.."
RUNTIME_HOME="$DOCKER_DIR/runtime-home.sh"
RUNNER="$DOCKER_DIR/unc-toolchain.sh"
SHIPPED_HOOKS="$DOCKER_DIR/toolchains.d"
HARNESS_INSTALL="$DOCKER_DIR/harness-install.sh"
SYSTEM_PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

setup() {
  export HOME="$BATS_TEST_TMPDIR/home"
  mkdir -p "$HOME"
  unset XDG_CACHE_HOME XDG_CONFIG_HOME UNC_RUNTIME_HOME_DIRS RUSTUP_HOME CARGO_HOME
  export UNC_TOOLCHAINS_DIR="$BATS_TEST_TMPDIR/hooks"
  mkdir -p "$UNC_TOOLCHAINS_DIR"
  MARKER="$BATS_TEST_TMPDIR/planted-ran"
}

# Puts executables named "$@" in DIR that record that they ran.
plant() {
  dir="$1"
  shift
  mkdir -p "$dir"
  for name in "$@"; do
    printf '#!/bin/sh\necho %s >>"%s"\n' "$name" "$MARKER" >"$dir/$name"
    chmod +x "$dir/$name"
  done
}

# Copies a shipped hook into the test hooks dir, pointing VAR at VALUE.
install_hook() {
  name="$1" var="$2" value="$3"
  sed "s|^$var=.*|$var=\"$value\"|" "$SHIPPED_HOOKS/$name.sh" >"$UNC_TOOLCHAINS_DIR/$name.sh"
}

seed() { /bin/sh "$RUNNER" seed; }

# --- runtime-home -------------------------------------------------------------------------------

@test "runtime-home creates the HOME dirs and skips paths outside HOME" {
  UNC_RUNTIME_HOME_DIRS=".gradle /abs ../up a/../../b" run "$RUNTIME_HOME" true
  [ "$status" -eq 0 ]
  for dir in .cache .config .local/share .local/state .gradle; do
    [ -d "$HOME/$dir" ]
  done
  [ ! -e "$HOME/.npm" ] && [ ! -e "$HOME/.cargo" ] && [ ! -e "$HOME/.rustup" ]
  [[ "$output" == *"skipping /abs"* && "$output" == *"skipping ../up"* ]]
  [[ "$output" == *"skipping a/../../b"* ]]
}

@test "runtime-home never runs executables planted in HOME PATH dirs" {
  # A name no system dir has, even on a host with unc installed.
  only_planted=unc-planted-only
  plant "$HOME/.cache/cargo/bin" mkdir env "$only_planted"
  plant "$HOME/.cache/go/bin" mkdir env "$only_planted"

  PATH="$HOME/.cache/cargo/bin:$SYSTEM_PATH:$HOME/.cache/go/bin" run "$RUNTIME_HOME" env
  [ "$status" -eq 0 ]
  PATH="$SYSTEM_PATH:$HOME/.cache/go/bin" run -127 "$RUNTIME_HOME" "$only_planted"
  [[ "$output" == *"$only_planted not found"* ]]
  [ ! -e "$MARKER" ]
}

@test "runtime-home hands the image PATH to the command it execs" {
  image_path="$SYSTEM_PATH:$HOME/.cache/cargo/bin"
  PATH="$image_path" run "$RUNTIME_HOME" sh -c 'echo "$PATH"'
  [ "$status" -eq 0 ]
  [ "$output" = "$image_path" ]
}

@test "root prepare scripts pin PATH first and leave workload handoff to unc-init" {
  for script in entrypoint-dind.sh entrypoint-dind-plain.sh; do
    # The root interpreter must not be resolved through an inherited PATH.
    [ "$(head -n 1 "$DOCKER_DIR/$script")" = '#!/bin/bash' ]
    commands="$(grep -v -e '^[[:space:]]*#' -e '^[[:space:]]*$' "$DOCKER_DIR/$script")"
    [ "${commands%%$'\n'*}" = "export PATH=$SYSTEM_PATH" ]
    # Only init drops uid/caps and starts runtime-home after prepare returns.
    # Reject absolute paths and command substitutions as well as bare setpriv.
    run ! grep -E '(^|[^[:alnum:]_])setpriv([^[:alnum:]_]|$)' <<<"$commands"
    run ! grep -E '(^|[^[:alnum:]_])exec([^[:alnum:]_]|$)' <<<"$commands"
  done
}

# --- unc-toolchain ------------------------------------------------------------------------------

@test "unc-toolchain sources hooks in order, each isolated, past a failing one" {
  log="$BATS_TEST_TMPDIR/log"
  cat >"$UNC_TOOLCHAINS_DIR/10-a.sh" <<EOF
LEAKED=yes
a_helper() { :; }
toolchain_seed() { echo a >>"$log"; }
toolchain_gc() { echo a-gc >>"$log"; }
EOF
  cat >"$UNC_TOOLCHAINS_DIR/20-b.sh" <<EOF
toolchain_seed() { false; echo b-after-false >>"$log"; }
EOF
  cat >"$UNC_TOOLCHAINS_DIR/30-c.sh" <<EOF
toolchain_seed() {
  helper=absent
  if command -v a_helper >/dev/null; then helper=present; fi
  echo "c leaked=\${LEAKED:-no} helper=\$helper" >>"$log"
}
EOF
  echo 'not a hook' >"$UNC_TOOLCHAINS_DIR/README"

  run -1 seed
  [[ "$output" == *"unc-toolchain: 20-b: seed failed"* ]]
  [ "$(cat "$log")" = "a
c leaked=no helper=absent" ]

  # Hooks without toolchain_gc are fine in the gc phase.
  : >"$log"
  rm "$UNC_TOOLCHAINS_DIR/20-b.sh"
  run -0 /bin/sh "$RUNNER" gc
  [ "$(cat "$log")" = "a-gc" ]
}

@test "unc-toolchain rejects an unknown phase and tolerates an empty hooks dir" {
  run -2 /bin/sh "$RUNNER" prune
  run -0 /bin/sh "$RUNNER" seed
  UNC_TOOLCHAINS_DIR="$BATS_TEST_TMPDIR/missing" run -0 /bin/sh "$RUNNER" seed
}

@test "unc-toolchain advertises the exact phases" {
  run -0 /bin/sh "$RUNNER" phases
  [ "$output" = 'seed gc configure install' ]
}

@test "unc-toolchain configure atomically replaces exact bytes without running drop-ins or install" {
  printf 'touch "%s"\n' "$MARKER" >"$UNC_TOOLCHAINS_DIR/unexpected.sh"
  plant "$BATS_TEST_TMPDIR/bin" mise
  export PATH="$BATS_TEST_TMPDIR/bin:$SYSTEM_PATH"
  config="$HOME/.config/mise/config.toml"
  input="$BATS_TEST_TMPDIR/input"
  printf '[tools]\nnode = "22.23.5"' >"$input"

  run -0 /bin/sh "$RUNNER" configure <"$input"
  cmp "$config" "$input"
  ln "$config" "$BATS_TEST_TMPDIR/old"
  printf '[tools]\n' >"$input"
  run -0 /bin/sh "$RUNNER" configure <"$input"
  cmp "$config" "$input"
  [ "$(cat "$BATS_TEST_TMPDIR/old")" = "$(printf '[tools]\nnode = "22.23.5"')" ]
  [ ! -e "$MARKER" ]
}

@test "unc-toolchain configure requires an absolute HOME" {
  HOME=relative run -2 /bin/sh "$RUNNER" configure </dev/null
}

@test "unc-toolchain configure preserves the old file and cleans up on failed stdin write" {
  config_dir="$HOME/.config/mise"
  mkdir -p "$config_dir" "$BATS_TEST_TMPDIR/bin"
  printf 'old-config\n' >"$config_dir/config.toml"
  printf '#!/bin/sh\nprintf partial\nexit 1\n' >"$BATS_TEST_TMPDIR/bin/cat"
  chmod +x "$BATS_TEST_TMPDIR/bin/cat"
  PATH="$BATS_TEST_TMPDIR/bin:$SYSTEM_PATH" run -1 /bin/sh "$RUNNER" configure </dev/null
  [ "$(cat "$config_dir/config.toml")" = old-config ]
  [ "$(find "$config_dir" -mindepth 1 | wc -l)" -eq 1 ]
}

@test "unc-toolchain configure rejects a directory at the destination without moving into it" {
  config_dir="$HOME/.config/mise"
  mkdir -p "$config_dir/config.toml"
  run -1 /bin/sh "$RUNNER" configure </dev/null
  [ -d "$config_dir/config.toml" ]
  [ "$(find "$config_dir" -mindepth 1 | wc -l)" -eq 1 ]
}

@test "unc-toolchain install execs mise install at /" {
  mkdir -p "$BATS_TEST_TMPDIR/bin"
  printf '#!/bin/sh\nprintf "%%s:%%s:%%s" "$$" "$PWD" "$*"\n' >"$BATS_TEST_TMPDIR/bin/mise"
  chmod +x "$BATS_TEST_TMPDIR/bin/mise"
  cd "$BATS_TEST_TMPDIR"
  PATH="$BATS_TEST_TMPDIR/bin:$SYSTEM_PATH" run -0 /bin/sh -c 'printf "%s\n" "$$"; exec /bin/sh "$1" install' sh "$RUNNER"
  [ "${lines[1]}" = "${lines[0]}:/:install" ]
}

@test "unc-toolchain runs hooks from / even when called from a project" {
  printf '%s\n' 'toolchain_seed() { pwd; }' 'toolchain_gc() { pwd; }' >"$UNC_TOOLCHAINS_DIR/cwd.sh"
  cd "$BATS_TEST_TMPDIR"
  touch .mise.toml
  run -0 seed
  [ "$output" = / ]
  run -0 /bin/sh "$RUNNER" gc
  [ "$output" = / ]
}

@test "unc-toolchain fails on a hooks dir it cannot read" {
  if [ "$(id -u)" -eq 0 ]; then skip "root reads any dir"; fi
  echo 'toolchain_seed() { :; }' >"$UNC_TOOLCHAINS_DIR/a.sh"
  chmod 0644 "$UNC_TOOLCHAINS_DIR"
  run -1 /bin/sh "$RUNNER" seed
  chmod 0755 "$UNC_TOOLCHAINS_DIR"
  [[ "$output" == *"cannot read $UNC_TOOLCHAINS_DIR"* ]]
}

@test "unc_link_tree links missing entries, keeps real ones, drops dangling links into SRC" {
  src="$BATS_TEST_TMPDIR/src" dst="$BATS_TEST_TMPDIR/dst"
  mkdir -p "$src/a" "$src/b" "$src/.meta" "$dst/b"
  touch "$src/file"
  ln -s "$src/gone" "$dst/gone"
  ln -s /nonexistent/elsewhere "$dst/foreign"
  cat >"$UNC_TOOLCHAINS_DIR/link.sh" <<EOF
toolchain_seed() { unc_link_tree "$src" "$dst"; }
EOF

  run -0 seed
  run -0 seed
  [ "$(readlink "$dst/a")" = "$src/a" ]
  [ "$(readlink "$dst/file")" = "$src/file" ]
  [ -d "$dst/b" ] && [ ! -L "$dst/b" ]
  [ ! -e "$dst/.meta" ] && [ ! -L "$dst/.meta" ]
  [ ! -L "$dst/gone" ]
  [ "$(readlink "$dst/foreign")" = /nonexistent/elsewhere ]
  [ "$(find "$dst" -mindepth 1 | wc -l)" -eq 4 ]
}

@test "unc_link_tree replaces a symlinked DST with a real directory" {
  src="$BATS_TEST_TMPDIR/src" dst="$BATS_TEST_TMPDIR/dst"
  mkdir -p "$src/a"
  ln -s "$src" "$dst"
  cat >"$UNC_TOOLCHAINS_DIR/link.sh" <<EOF
toolchain_seed() { unc_link_tree "$src" "$dst"; }
EOF
  run -0 seed
  [ -d "$dst" ] && [ ! -L "$dst" ]
  [ "$(readlink "$dst/a")" = "$src/a" ]
}

# --- shipped hooks: seed ------------------------------------------------------------------------

@test "playwright seed links baked browsers and keeps .links a real writable dir" {
  baked="$BATS_TEST_TMPDIR/opt/ms-playwright"
  mkdir -p "$baked/chromium-1243" "$baked/ffmpeg-1011" "$baked/.links" "$HOME/.cache"
  echo /usr/lib/node_modules/playwright/node_modules/playwright-core >"$baked/.links/7fc63f"
  echo /usr/lib/node_modules/@playwright/cli/node_modules/playwright-core >"$baked/.links/c19037"
  install_hook playwright PLAYWRIGHT_BAKED "$baked"

  run -0 seed
  shared="$HOME/.cache/ms-playwright"
  [ "$(readlink "$shared/chromium-1243")" = "$baked/chromium-1243" ]
  [ "$(readlink "$shared/ffmpeg-1011")" = "$baked/ffmpeg-1011" ]
  [ -d "$shared/.links" ] && [ ! -L "$shared/.links" ]
  [ -f "$shared/.links/7fc63f" ] && [ ! -L "$shared/.links/7fc63f" ]
  cmp "$baked/.links/c19037" "$shared/.links/c19037"
  touch "$shared/.links/project"

  # A symlinked .links is replaced; an entry Playwright rewrote is kept.
  echo /elsewhere >"$shared/.links/7fc63f"
  mv "$shared/.links" "$BATS_TEST_TMPDIR/old-links"
  ln -s "$baked/.links" "$shared/.links"
  run -0 seed
  [ -d "$shared/.links" ] && [ ! -L "$shared/.links" ]
  [ "$(cat "$shared/.links/7fc63f")" = /usr/lib/node_modules/playwright/node_modules/playwright-core ]
  cp "$BATS_TEST_TMPDIR/old-links/7fc63f" "$shared/.links/7fc63f"
  run -0 seed
  [ "$(cat "$shared/.links/7fc63f")" = /elsewhere ]
}

@test "playwright seed does nothing without baked browsers" {
  install_hook playwright PLAYWRIGHT_BAKED "$BATS_TEST_TMPDIR/none"
  run -0 seed
  [ ! -e "$HOME/.cache/ms-playwright" ]
}

# Lays out a store seeded by an image that baked rustup: a copied toolchain, its
# record, the copied settings, and proxy links into the baked CARGO_HOME.
old_store() {
  cargo_baked="$BATS_TEST_TMPDIR/usr/local/cargo"
  export RUSTUP_HOME="$HOME/.cache/rustup" CARGO_HOME="$HOME/.cache/cargo"
  install_hook rustup CARGO_BAKED "$cargo_baked"
  mkdir -p "$RUSTUP_HOME/toolchains/$T1/bin" "$CARGO_HOME/bin"
  echo "$T1" >"$RUSTUP_HOME/.unc-baked"
  cat >"$RUSTUP_HOME/settings.toml" <<TOML
version = "12"
default_toolchain = "$T1"
profile = "default"

[overrides]
TOML
  for proxy in cargo rustc rustup; do
    ln -s "$cargo_baked/bin/$proxy" "$CARGO_HOME/bin/$proxy"
  done
}

T1=1.100.0-x86_64-unknown-linux-gnu

@test "rustup seed drops the baked proxy links and record, keeps toolchains and settings" {
  old_store
  # A baked proxy that still resolves goes too, as does a dot-named one.
  mkdir -p "$cargo_baked/bin"
  touch "$cargo_baked/bin/cargo-fmt"
  ln -s "$cargo_baked/bin/cargo-fmt" "$CARGO_HOME/bin/cargo-fmt"
  ln -s "$cargo_baked/bin/.hidden" "$CARGO_HOME/bin/.hidden"
  # Entries that are not links into the baked CARGO_HOME stay.
  echo 'cargo install binary' >"$CARGO_HOME/bin/ripgrep"
  ln -s /elsewhere/cargo "$CARGO_HOME/bin/cargo-elsewhere"
  ln -s "$CARGO_HOME/bin/rustup-real" "$CARGO_HOME/bin/rustup-local"
  cp "$RUSTUP_HOME/settings.toml" "$BATS_TEST_TMPDIR/settings.before"

  run -0 seed
  for proxy in cargo rustc rustup cargo-fmt .hidden; do
    run ! test -L "$CARGO_HOME/bin/$proxy"
    run ! test -e "$CARGO_HOME/bin/$proxy"
  done
  [ "$(cat "$CARGO_HOME/bin/ripgrep")" = 'cargo install binary' ]
  [ "$(readlink "$CARGO_HOME/bin/cargo-elsewhere")" = /elsewhere/cargo ]
  [ -L "$CARGO_HOME/bin/rustup-local" ]
  [ ! -e "$RUSTUP_HOME/.unc-baked" ]
  [ -d "$RUSTUP_HOME/toolchains/$T1" ]
  cmp "$BATS_TEST_TMPDIR/settings.before" "$RUSTUP_HOME/settings.toml"

  run -0 seed
  [ "$(cat "$CARGO_HOME/bin/ripgrep")" = 'cargo install binary' ]
  [ -d "$RUSTUP_HOME/toolchains/$T1" ]
}

@test "rustup seed keeps a user-chosen profile" {
  old_store
  sed -i 's/^profile = .*/profile = "minimal"/' "$RUSTUP_HOME/settings.toml"
  run -0 seed
  grep -qx 'profile = "minimal"' "$RUSTUP_HOME/settings.toml"
  [ ! -e "$RUSTUP_HOME/.unc-baked" ]
}

@test "rustup seed finishes a store whose old seed stopped before writing settings" {
  old_store
  rm "$RUSTUP_HOME/settings.toml" "$CARGO_HOME/bin"/*
  rmdir "$CARGO_HOME/bin"
  run -0 seed
  [ ! -e "$RUSTUP_HOME/.unc-baked" ]
  [ ! -e "$RUSTUP_HOME/settings.toml" ]
  run -0 seed
}

@test "rustup seed leaves a fresh store untouched and tolerates unset homes" {
  install_hook rustup CARGO_BAKED "$BATS_TEST_TMPDIR/usr/local/cargo"
  run -0 seed
  export RUSTUP_HOME="$HOME/.cache/rustup" CARGO_HOME="$HOME/.cache/cargo"
  run -0 seed
  [ ! -e "$RUSTUP_HOME" ] && [ ! -e "$CARGO_HOME" ]
}

@test "pnpm seed pins the store and cache under ~/.cache, keeping set keys" {
  cp "$SHIPPED_HOOKS/pnpm.sh" "$UNC_TOOLCHAINS_DIR/"
  mkdir -p "$HOME/.config"
  run -0 seed
  config="$HOME/.config/pnpm/config.yaml"
  [ "$(cat "$config")" = "storeDir: $HOME/.cache/pnpm/store
cacheDir: $HOME/.cache/pnpm/cache" ]
  run -0 seed
  [ "$(wc -l <"$config")" -eq 2 ]

  printf 'storeDir: /custom/store' >"$config"
  run -0 seed
  [ "$(cat "$config")" = "storeDir: /custom/store
cacheDir: $HOME/.cache/pnpm/cache" ]

  export XDG_CONFIG_HOME="$BATS_TEST_TMPDIR/xdg"
  run -0 seed
  grep -q "^storeDir: $HOME/.cache/pnpm/store$" "$XDG_CONFIG_HOME/pnpm/config.yaml"
}

# Puts a uv stub first on PATH that logs its arguments and UV_LOCK_TIMEOUT to
# $log, then runs the sh body read from stdin.
uv_stub() {
  stubs="$BATS_TEST_TMPDIR/stubs" log="$BATS_TEST_TMPDIR/log"
  mkdir -p "$stubs"
  {
    printf '#!/bin/sh\necho "uv $* lock=$UV_LOCK_TIMEOUT" >>"%s"\n' "$log"
    cat
  } >"$stubs/uv"
  chmod +x "$stubs/uv"
  export PATH="$stubs:$SYSTEM_PATH"
}

@test "uv seed prunes the cache with a bounded lock wait, keeping both output streams" {
  cp "$SHIPPED_HOOKS/uv.sh" "$UNC_TOOLCHAINS_DIR/"
  uv_stub <<'EOF'
echo prune-stdout
echo prune-stderr >&2
EOF
  run -0 --separate-stderr seed
  [ "$output" = prune-stdout ]
  [ "$stderr" = prune-stderr ]
  [ "$(cat "$log")" = "uv cache prune lock=5" ]
}

@test "uv seed skips the prune while another uv process holds the cache" {
  install_hook uv UV_PRUNE_LOCK_TIMEOUT 0
  uv_stub <<'EOF'
cat >&2 <<'MSG'
Cache is currently in-use, waiting for other uv processes to finish (use `--force` to override)
error: Timeout (0s) when waiting for lock on `/c` at `/c/.lock`, is another uv process running? You can set `UV_LOCK_TIMEOUT` to increase the timeout.
MSG
exit 2
EOF
  run -0 seed
  [ "$output" = "cache in use by another uv process; prune skipped" ]
  [ "$(cat "$log")" = "uv cache prune lock=0" ]
}

@test "uv seed reports other prune failures" {
  cp "$SHIPPED_HOOKS/uv.sh" "$UNC_TOOLCHAINS_DIR/"
  uv_stub <<'EOF'
echo 'error: failed to remove directory `/c/archive-v0/x`: Permission denied' >&2
exit 2
EOF
  run -1 seed
  [[ "$output" == *'error: failed to remove directory `/c/archive-v0/x`: Permission denied'* ]]
  [[ "$output" == *"unc-toolchain: uv: seed failed (exit 2)"* ]]
  [[ "$output" != *"prune skipped"* ]]
}

@test "uv seed does nothing without uv" {
  cp "$SHIPPED_HOOKS/uv.sh" "$UNC_TOOLCHAINS_DIR/"
  mkdir -p "$BATS_TEST_TMPDIR/empty"
  PATH="$BATS_TEST_TMPDIR/empty" run -0 /bin/sh "$RUNNER" seed
  [ -z "$output" ]
}

# --- shipped hooks: gc --------------------------------------------------------------------------

@test "gc runs each tool's own collection" {
  cp "$SHIPPED_HOOKS"/*.sh "$UNC_TOOLCHAINS_DIR/"
  stubs="$BATS_TEST_TMPDIR/stubs" log="$BATS_TEST_TMPDIR/log"
  store="$HOME/.cache/pnpm/store/v11"
  mkdir -p "$stubs" "$store" "$HOME/.cache/ms-playwright"
  printf '#!/bin/sh\necho "npm $*" >>"%s"\n' "$log" >"$stubs/npm"
  printf '#!/bin/sh\nif [ "$*" = "store path" ]; then echo "%s"; else echo "pnpm $*" >>"%s"; fi\n' \
    "$store" "$log" >"$stubs/pnpm"
  printf '#!/bin/sh\necho "playwright $* browsers=$PLAYWRIGHT_BROWSERS_PATH" >>"%s"\n' "$log" >"$stubs/playwright"
  # uv prunes in seed, never in gc, where agents' uv processes hold its cache.
  printf '#!/bin/sh\necho "uv $*" >>"%s"\n' "$log" >"$stubs/uv"
  chmod +x "$stubs"/*

  PATH="$stubs:$SYSTEM_PATH" run -0 /bin/sh "$RUNNER" gc
  [ "$(cat "$log")" = "npm cache verify
playwright install chromium browsers=$HOME/.cache/ms-playwright
pnpm store prune" ]
}

@test "gc skips tools that are not installed" {
  cp "$SHIPPED_HOOKS"/*.sh "$UNC_TOOLCHAINS_DIR/"
  mkdir -p "$BATS_TEST_TMPDIR/empty" "$HOME/.cache/ms-playwright"
  PATH="$BATS_TEST_TMPDIR/empty" run -0 /bin/sh "$RUNNER" gc
  [ -z "$output" ]
}

# --- harness wrappers --------------------------------------------------------------------------

harness_fixture() {
  export UNC_HARNESS_PREFIX="$BATS_TEST_TMPDIR/harness's prefix"
  export UNC_HARNESS_BIN_DIR="$BATS_TEST_TMPDIR/wrappers"
  export UNC_HARNESS_NODE="$BATS_TEST_TMPDIR/baked node"
  export NPM_LOG="$BATS_TEST_TMPDIR/npm.log"
  stubs="$BATS_TEST_TMPDIR/stubs"
  mkdir -p "$UNC_HARNESS_PREFIX/bin" "$UNC_HARNESS_PREFIX/entries" "$stubs"
  cat >"$stubs/npm" <<'EOF'
#!/bin/sh
printf '%s\n' "$PWD" "$@" >"$NPM_LOG"
EOF
  cat >"$UNC_HARNESS_NODE" <<'EOF'
#!/bin/sh
printf 'node entry=%s arg=%s\n' "$1" "$2"
EOF
  chmod +x "$stubs/npm" "$UNC_HARNESS_NODE"
  export PATH="$stubs:$SYSTEM_PATH"
}

harness_entry() {
  target="$UNC_HARNESS_PREFIX/entries/$1"
  case "$2" in
    native) cp /bin/echo "$target" ;;
    node) printf '%s\n' '#!/usr/bin/env node' 'console.log("fixture")' >"$target" ;;
    other) printf '%s\n' '#!/bin/sh' 'exit 0' >"$target" ;;
  esac
  chmod +x "$target"
  ln -s "../entries/$1" "$UNC_HARNESS_PREFIX/bin/$1"
}

@test "harness-install wraps ELF and Node entrypoints and preserves argument boundaries" {
  harness_fixture
  harness_entry claude native
  harness_entry codex node
  harness_entry opencode native
  harness_entry playwright-cli node
  harness_entry playwright node
  run -0 "$HARNESS_INSTALL" playwright@1.63.0
  [ "$(cat "$NPM_LOG")" = "/
install
--global
--prefix
$UNC_HARNESS_PREFIX
--cache
/tmp/unc-npm-build
--allow-scripts=@anthropic-ai/claude-code,opencode-ai
playwright@1.63.0" ]
  run -0 "$HARNESS_INSTALL" --check
  run -0 "$UNC_HARNESS_BIN_DIR/claude" "two words"
  [ "$output" = 'two words' ]
  run -0 "$UNC_HARNESS_BIN_DIR/codex" "two words"
  [ "$output" = "node entry=$UNC_HARNESS_PREFIX/entries/codex arg=two words" ]
}

@test "harness-install rejects unknown entrypoints and --check catches missing wrappers and targets" {
  harness_fixture
  harness_entry claude other
  run -1 "$HARNESS_INSTALL" fixture
  [[ "$output" == *"unsupported entrypoint"* ]]
  [ ! -e "$UNC_HARNESS_BIN_DIR/claude" ]

  rm "$UNC_HARNESS_PREFIX/bin/claude"
  harness_entry claude native
  run -0 "$HARNESS_INSTALL" fixture
  run -1 "$HARNESS_INSTALL" --check
  [[ "$output" == *"missing wrapper:"*"/codex" ]]

  rm "$UNC_HARNESS_PREFIX/entries/claude"
  run -1 "$HARNESS_INSTALL" --check
  [[ "$output" == *"cannot resolve"*"/claude" ]]
}

# --- image inputs -------------------------------------------------------------------------------

@test "runtime image PATH, harness node, and mise settings stay coupled" {
  repo="$DOCKER_DIR/.."
  dockerfile="$repo/Dockerfile.runtime"
  docs="$repo/docs/reference/runtime-images.md"
  image_path="$(sed -n 's/^ENV PATH=//p' "$dockerfile")"
  [ -n "$image_path" ]
  grep -Fxq "$image_path" "$docs"
  grep -Fq 'if [ "$(/usr/bin/id -u)" -ne 0 ]; then' "$dockerfile"
  grep -Fq 'export PATH=\"$PATH\"' "$dockerfile"
  grep -Fq 'UNC_HARNESS_NODE=/usr/local/lib/unc/node' "$dockerfile"
  grep -Fq 'ln -s "$baked/bin/node" /usr/local/lib/unc/node' "$dockerfile"
  grep -Fq '${UNC_HARNESS_NODE:-/usr/local/lib/unc/node}' "$HARNESS_INSTALL"
  grep -Fq '/usr/local/lib/unc/node' "$docs"

  # Rust in a repo's rust-toolchain.toml installs without a mise pin.
  grep -Fxq 'idiomatic_version_file_enable_tools = ["rust"]' "$DOCKER_DIR/mise/runtime.config.toml"
}

@test "the image mise lock matches its config and has both platform checksums" {
  config="$DOCKER_DIR/mise/runtime.config.toml"
  lock="$DOCKER_DIR/mise/runtime.mise.lock"
  pins="$(sed -n '/^\[tools\]/,/^\[env\]/s/^\([a-z]*\) = [^"]*"\([^"]*\)".*/\1 \2/p' "$config")"
  [ -n "$pins" ]
  while read -r tool version; do
    row="$(awk -v tool="$tool" '
      /^\[\[tools\./ { active = ($0 == "[[tools." tool "]]") }
      active { print }
    ' "$lock")"
    grep -Fxq "version = \"$version\"" <<<"$row"
    grep -Fxq "specifiers = [\"$version\"]" <<<"$row"
    for platform in linux-x64 linux-arm64; do
      artifact="$(awk -v tool="$tool" -v platform="$platform" '
        /^\[/ { active = ($0 == "[tools." tool ".\"platforms." platform "\"]") }
        active { print }
      ' <<<"$row")"
      grep -Eq '^checksum = "sha256:[a-f0-9]{64}"$' <<<"$artifact"
      grep -Eq '^url = "https://[^"]+"$' <<<"$artifact"
    done
  done <<<"$pins"
}
