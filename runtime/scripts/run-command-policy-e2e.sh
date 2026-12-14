#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
RUNTIME_DIR="$(cd -- "$SCRIPT_DIR/.." && pwd)"
REPO_DIR="$(cd -- "$RUNTIME_DIR/.." && pwd)"

CLAUDE_MODEL="${UNC_CLAUDE_POLICY_MODEL:-haiku}"
CODEX_MODEL="${UNC_CODEX_POLICY_MODEL:-gpt-5.5}"
OPENCODE_MODEL="${UNC_OPENCODE_POLICY_MODEL:-openrouter/anthropic/claude-haiku-4.5}"

for command in cargo claude codex opencode git timeout; do
  command -v "$command" >/dev/null 2>&1 || {
    printf 'required command is not installed: %s\n' "$command" >&2
    exit 1
  }
done

for model in "$CLAUDE_MODEL" "$CODEX_MODEL" "$OPENCODE_MODEL"; do
  if ! grep -Eq '^[A-Za-z0-9._:/+-]+$' <<<"$model"; then
    printf 'invalid command-policy E2E model override: %q\n' "$model" >&2
    exit 1
  fi
done

revision="$(git -C "$REPO_DIR" rev-parse HEAD)"
timestamp="$(date -u +%Y%m%dT%H%M%SZ)"
artifact_base="${UNC_COMMAND_POLICY_ARTIFACT_DIR:-$RUNTIME_DIR/target/command-policy-e2e-artifacts}"
artifact_root="$artifact_base/${timestamp}-${revision:0:12}-$$"
mkdir -p "$artifact_root"

version_of() {
  "$1" --version 2>&1 | head -n 1 | tr -d '\r'
}

CLAUDE_VERSION="$(version_of claude)"
CODEX_VERSION="$(version_of codex)"
OPENCODE_VERSION="$(version_of opencode)"

claude_auth="$(claude auth status 2>/dev/null)" || {
  printf 'Claude authentication check failed\n' >&2
  exit 1
}
grep -Eq '"loggedIn"[[:space:]]*:[[:space:]]*true' <<<"$claude_auth" || {
  printf 'Claude is not logged in\n' >&2
  exit 1
}

codex login status >/dev/null 2>&1 || {
  printf 'Codex authentication check failed\n' >&2
  exit 1
}

opencode_auth="$(NO_COLOR=1 opencode auth list 2>&1)" || {
  printf 'OpenCode authentication check failed\n' >&2
  exit 1
}
opencode_provider="${OPENCODE_MODEL%%/*}"
provider_env="$(tr '[:lower:]-' '[:upper:]_' <<<"$opencode_provider")_API_KEY"
if [[ -z "${!provider_env:-}" ]] && ! grep -Fqi -- "$opencode_provider" <<<"$opencode_auth"; then
  printf 'OpenCode has no credential for provider %s\n' "$opencode_provider" >&2
  exit 1
fi

cat >"$artifact_root/run.txt" <<EOF
revision=$revision
started_at=$timestamp
claude_version=$CLAUDE_VERSION
claude_model=$CLAUDE_MODEL
claude_auth=verified
codex_version=$CODEX_VERSION
codex_model=$CODEX_MODEL
codex_auth=verified
opencode_version=$OPENCODE_VERSION
opencode_model=$OPENCODE_MODEL
opencode_auth=verified
EOF

printf 'command-policy E2E artifacts: %s\n' "$artifact_root"

run_provider() {
  local provider="$1"
  local target="$2"
  local model_env="$3"
  local model="$4"
  local version="$5"
  local provider_dir="$artifact_root/$provider"
  local started_at finished_at status exit_code

  mkdir -p "$provider_dir/provider-artifacts"
  started_at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  printf '\n==> %s (%s, model %s)\n' "$provider" "$version" "$model"

  set +e
  timeout --kill-after=20s 480s \
    env "$model_env=$model" \
      UNC_COMMAND_POLICY_ARTIFACT_DIR="$provider_dir/provider-artifacts" \
      cargo test \
        --manifest-path "$RUNTIME_DIR/Cargo.toml" \
        --features live-command-policy-e2e \
        --test "$target" \
        -- --nocapture --test-threads=1 \
    2>&1 | tee "$provider_dir/cargo.log"
  exit_code=${PIPESTATUS[0]}
  set -e

  finished_at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  status="failed"
  [[ $exit_code -eq 0 ]] && status="passed"
  cat >"$provider_dir/result.json" <<EOF
{"provider":"$provider","target":"$target","model":"$model","version":"$version","revision":"$revision","startedAt":"$started_at","finishedAt":"$finished_at","status":"$status","exitCode":$exit_code}
EOF
  return "$exit_code"
}

run_provider \
  claude command_policy_claude_e2e UNC_CLAUDE_POLICY_MODEL \
  "$CLAUDE_MODEL" "$CLAUDE_VERSION"
run_provider \
  codex command_policy_codex_e2e UNC_CODEX_POLICY_MODEL \
  "$CODEX_MODEL" "$CODEX_VERSION"
run_provider \
  opencode command_policy_opencode_e2e UNC_OPENCODE_POLICY_MODEL \
  "$OPENCODE_MODEL" "$OPENCODE_VERSION"

printf '\nAll command-policy E2E targets passed. Artifacts: %s\n' "$artifact_root"
