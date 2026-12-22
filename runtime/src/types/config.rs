use crate::kbs::SecretMap;
use std::collections::HashMap;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

use super::GuardrailPolicy;

/// A single model exposed by an adapter, with optional capability metadata.
/// Sent in the runtime handshake so the control plane (and the UI) can
/// display per-model limits and reconcile role assignments against what
/// the runtime actually supports.
///
/// `context_length` and `output_limit` are tokens; `None` means "unknown".
/// Adapter discovery supplies known limits. Missing limits stay unknown.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelEntry {
    /// Wire model identifier (e.g. `"sonnet"`, `"gpt-5.4-pro"`,
    /// `"anthropic/claude-sonnet-4-5"`).
    pub id: String,
    /// Family alias shared by the alias entry and its concrete versions.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub family: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    /// Concrete model selected by a family alias.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolves_to: Option<String>,
    /// Maximum context window in tokens, if known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_length: Option<u32>,
    /// Maximum single-response output tokens, if known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_limit: Option<u32>,
    /// Reasoning-effort levels this model supports, in the adapter's
    /// intended progression order (e.g. `["low", "medium", "high"]`).
    /// Empty means the model has no effort setting. No entry is marked as
    /// the default — "no effort selected" means pass no flag and let the
    /// underlying CLI's own default win. Always present on the wire (not
    /// skipped when empty) so an empty list is an explicit signal.
    pub efforts: Vec<String>,
    /// Capability tier the adapter assigns to this model. A family alias and
    /// its versions share one; `None` means the adapter does not classify it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tier: Option<ModelTier>,
}

/// How capable a model is relative to the adapter's other models. Playbook
/// roles name a tier, and the control plane picks an advertised model of it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ModelTier {
    Frontier,
    Deep,
    Fast,
}

/// MCP endpoints passed from control plane; written to worktree by adapter.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct McpConfig {
    pub servers: HashMap<String, McpServerEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct McpServerEntry {
    pub url: String,
    #[serde(default)]
    pub headers: HashMap<String, String>,
}

/// Project settings for the adapter selected for this spawn. The runtime
/// validates protected values again before the agent process starts.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HarnessSettings {
    #[serde(default)]
    pub env: HashMap<String, String>,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub native: HashMap<String, Value>,
    #[serde(default)]
    pub options: HashMap<String, bool>,
}

impl HarnessSettings {
    pub fn option(&self, key: &str, default: bool) -> bool {
        self.options.get(key).copied().unwrap_or(default)
    }

    pub fn validate(&self, adapter: &str) -> std::result::Result<(), String> {
        let bytes = serde_json::to_vec(self).map_err(|error| error.to_string())?;
        if bytes.len() > 32_768
            || self.env.len() > 64
            || self.args.len() > 64
            || self.native.len() > 128
        {
            return Err("harness settings exceed size limits".into());
        }
        if adapter == "mock" {
            return if self.env.is_empty()
                && self.args.is_empty()
                && self.native.is_empty()
                && self.options.is_empty()
            {
                Ok(())
            } else {
                Err("mock adapter does not accept harness settings".into())
            };
        }
        const RESERVED_ENV: &[&str] = &[
            "ANTHROPIC_API_KEY",
            "ANTHROPIC_BASE_URL",
            "CLAUDE_CONFIG_DIR",
            "CODEX_HOME",
            "HOME",
            "GH_TOKEN",
            "GITHUB_TOKEN",
            "GITLAB_TOKEN",
            "LD_PRELOAD",
            "NODE_OPTIONS",
            "OPENAI_API_KEY",
            "OPENAI_BASE_URL",
            "PATH",
            "OPENCODE_API_KEY",
            "OPENCODE_AUTH_CONTENT",
            "OPENCODE_CONFIG",
            "OPENCODE_CONFIG_CONTENT",
            "OPENCODE_CONFIG_DIR",
            "OPENCODE_DISABLE_PROJECT_CONFIG",
            "OPENCODE_PERMISSION",
            "OPENCODE_AUTO_SHARE",
            "OPENCODE_DISABLE_SHARE",
            "OPENCODE_DISABLE_AUTOCOMPACT",
            "OPENCODE_DISABLE_AUTOUPDATE",
            "OPENCODE_ROUTE",
            "OPENCODE_SERVER_PASSWORD",
            "OPENCODE_SERVER_USERNAME",
            "OPENCODE_TEST_MANAGED_CONFIG_DIR",
            "CLAUDE_CODE_DISABLE_AUTO_MEMORY",
            "CLAUDE_CODE_AUTO_COMPACT_WINDOW",
            "CLAUDE_CODE_DISABLE_REMOTE_CONTROL",
            "CLAUDE_CODE_DISABLE_AGENT_VIEW",
            "CLAUDE_CODE_DISABLE_WORKFLOWS",
            "CLAUDE_CODE_DISABLE_ARTIFACT",
            "CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS",
            "CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION",
            "CLAUDE_CODE_DISABLE_TERMINAL_TITLE",
            "DISABLE_AUTOUPDATER",
        ];
        for (key, value) in &self.env {
            if key.len() > 128
                || value.len() > 4096
                || key.starts_with("UNC_")
                || key.starts_with("GIT_")
                || RESERVED_ENV.contains(&key.as_str())
            {
                return Err(format!(
                    "runtime-owned or oversized harness environment key {key}"
                ));
            }
            if !key.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_')
                || !key.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
            {
                return Err(format!("invalid harness environment key {key}"));
            }
        }
        const RESERVED_ARGS: &[&str] = &[
            "--model",
            "--session-id",
            "--resume",
            "--settings",
            "--mcp-config",
            "--strict-mcp-config",
            "--permission-mode",
            "--dangerously-skip-permissions",
            "--sandbox",
            "--config",
            "--share",
            "--port",
            "--hostname",
            "--listen",
            "--effort",
            "--system-prompt-file",
            "--setting-sources",
            "--disallowed-tools",
            "--bare",
            "--safe-mode",
            "-c",
        ];
        for arg in &self.args {
            if arg.is_empty()
                || arg.len() > 1024
                || arg.starts_with("-c")
                || RESERVED_ARGS
                    .iter()
                    .any(|flag| arg == flag || arg.starts_with(&format!("{flag}=")))
            {
                return Err("runtime-owned or oversized harness argument".into());
            }
        }
        let protected: &[&str] = match adapter {
            "claude" => &[
                "disableRemoteControl",
                "disableAgentView",
                "disableAllHooks",
                "allowManagedHooksOnly",
                "mcpServers",
                "permissions",
                "hooks",
                "model",
                "apiKeyHelper",
                "env",
            ],
            "codex" => &[
                "mcp_servers",
                "model",
                "model_provider",
                "model_providers",
                "profile",
                "profiles",
                "sandbox_mode",
                "approval_policy",
                "model_auto_compact_token_limit",
                "check_for_update_on_startup",
                "memories",
            ],
            "opencode" => &[
                "share",
                "autoshare",
                "mcp",
                "permission",
                "model",
                "provider",
                "agent",
                "snapshot",
                "autoupdate",
            ],
            _ => return Err("unknown harness adapter".into()),
        };
        for key in self.native.keys() {
            if key.is_empty() || key.len() > 128 || protected.contains(&key.as_str()) {
                return Err(format!("runtime-owned or invalid native setting {key}"));
            }
        }
        if adapter == "codex"
            && self
                .native
                .get("features")
                .and_then(Value::as_object)
                .is_some_and(|features| features.contains_key("memories"))
        {
            return Err("Codex memories are runtime-owned".into());
        }
        if adapter == "codex" && self.native.values().any(contains_json_null) {
            return Err("Codex native settings cannot contain null".into());
        }
        let allowed_options: &[&str] = match adapter {
            "claude" => &[
                "autoMemory",
                "remoteControl",
                "agentView",
                "workflows",
                "artifacts",
                "gitInstructions",
                "promptSuggestions",
                "terminalTitle",
                "autoUpdate",
                "commitAttribution",
                "askUserQuestion",
                "bundledSkills",
                "claudeAiSync",
                "sessionTools",
            ],
            "codex" => &[
                "memory",
                "startupUpdateCheck",
                "multiAgent",
                "apps",
                "bundledSkills",
            ],
            "opencode" => &["sharing", "snapshots", "autoUpdate", "externalSkills"],
            _ => unreachable!(),
        };
        if self
            .options
            .keys()
            .any(|key| !allowed_options.contains(&key.as_str()))
        {
            return Err("unknown harness option".into());
        }
        let fixed_off: &[&str] = match adapter {
            "claude" => &["autoMemory", "remoteControl", "agentView"],
            "codex" => &["memory"],
            "opencode" => &["sharing"],
            _ => unreachable!(),
        };
        if fixed_off.iter().any(|key| self.option(key, false)) {
            return Err("a fixed-off harness option cannot be enabled".into());
        }
        Ok(())
    }
}

fn contains_json_null(value: &Value) -> bool {
    match value {
        Value::Null => true,
        Value::Array(values) => values.iter().any(contains_json_null),
        Value::Object(values) => values.values().any(contains_json_null),
        _ => false,
    }
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LocalBranch {
    pub branch: String,
    pub head_sha: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ParkedSibling {
    pub agent_id: String,
    pub execution_generation: u64,
    #[serde(deserialize_with = "crate::wire::canonical_uuid")]
    pub spawn_incarnation_id: Uuid,
    pub worktree_path: PathBuf,
    pub branch: String,
    pub head_sha: String,
}

/// Frozen predecessor supplied by a matched, authorized resume.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LegacyPark {
    pub frozen_repo_url: String,
    pub runtime_id: String,
    pub execution_generation: u64,
    #[serde(deserialize_with = "crate::wire::canonical_uuid")]
    pub spawn_incarnation_id: Uuid,
    pub worktree_path: PathBuf,
    pub published_heads: Vec<String>,
    pub wake_generation: Option<u64>,
    pub local_branch: Option<LocalBranch>,
    #[serde(default)]
    pub siblings: Vec<ParkedSibling>,
}

impl LegacyPark {
    fn matches_generation(&self, generation: u64) -> bool {
        match self.wake_generation {
            None => self.execution_generation == generation,
            Some(wake) => {
                self.local_branch.is_some()
                    && self.execution_generation.checked_add(1) == Some(wake)
                    && generation == wake
            }
        }
    }

    pub(crate) fn valid(&self, generation: u64) -> bool {
        let sha = |s: &str| {
            s.len() == 40
                && s.bytes()
                    .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
        };
        let branch = |s: &str| {
            !s.is_empty()
                && !s.contains('\0')
                && s.len() <= 512
                && git2::Reference::is_valid_name(&format!("refs/heads/{s}"))
        };
        self.matches_generation(generation)
            && !self.spawn_incarnation_id.is_nil()
            && self.worktree_path.is_absolute()
            && self.published_heads.len() <= 4096
            && self.published_heads.iter().all(|s| sha(s))
            && self
                .local_branch
                .as_ref()
                .is_none_or(|b| branch(&b.branch) && b.head_sha.as_deref().is_none_or(sha))
            && (self.siblings.is_empty() || self.local_branch.is_some())
            && self.siblings.len() <= 128
            && self.siblings.iter().all(|s| {
                !s.spawn_incarnation_id.is_nil()
                    && s.worktree_path.is_absolute()
                    && s.agent_id
                        .parse::<u32>()
                        .is_ok_and(|n| n != 0 && n.to_string() == s.agent_id)
                    && branch(&s.branch)
                    && sha(&s.head_sha)
            })
    }
}

/// Parameters needed to spawn a CLI in a PTY.
#[derive(Clone)]
pub struct SpawnConfig {
    pub legacy_park: Option<LegacyPark>,
    pub assigned_branch_only: bool,
    pub model: String,
    /// Control-plane execution incarnation. Returned on terminal signals so a
    /// delayed old supervisor cannot clobber a replacement.
    pub execution_generation: Option<u64>,
    /// Reasoning-effort level requested for this spawn, if any. `None` means
    /// no effort was selected — the adapter must pass no effort flag/config
    /// and let the underlying CLI's own default apply.
    pub effort: Option<String>,
    pub working_dir: PathBuf,
    pub extra_args: Vec<String>,
    pub env: SecretMap,
    pub harness_settings: HarnessSettings,
    /// Seconds without output before `AgentInactivityObserved` (default in engine).
    pub inactivity_idle_secs: u64,
    /// Context occupancy that triggers adapter compaction.
    pub auto_compact_tokens: u32,
    /// Validated immutable native-command policy. Empty imposes no restrictions.
    pub guardrail_policy: GuardrailPolicy,
    /// Control-plane-minted identity for this concrete spawn. It remains
    /// stable across runtime reconnects but changes for a replacement spawn.
    pub spawn_incarnation_id: Option<Uuid>,
    /// Input this process writes as its first prompt once its CLI accepts
    /// input: the `continue` that resumes a turn the previous process failed.
    /// It belongs to this spawn alone and dies with the process.
    pub continue_input: Option<ContinueInput>,
}

/// A spawn's first prompt, correlated like a `SendInput` carrying only a
/// triggering event.
#[derive(Clone, PartialEq, Eq)]
pub struct ContinueInput {
    pub text: String,
    /// Echoed on `Signal::InputSent`.
    pub triggering_event_id: String,
}

impl std::fmt::Debug for ContinueInput {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ContinueInput")
            .field("text_len", &self.text.len())
            .field("triggering_event_id", &self.triggering_event_id)
            .finish()
    }
}

impl Default for SpawnConfig {
    fn default() -> Self {
        Self {
            legacy_park: None,
            assigned_branch_only: false,
            model: "sonnet".to_string(),
            execution_generation: None,
            effort: None,
            working_dir: PathBuf::from("."),
            extra_args: Vec::new(),
            env: HashMap::new(),
            harness_settings: HarnessSettings::default(),
            inactivity_idle_secs: 300,
            auto_compact_tokens: 300_000,
            guardrail_policy: GuardrailPolicy::default(),
            spawn_incarnation_id: None,
            continue_input: None,
        }
    }
}

impl std::fmt::Debug for SpawnConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("SpawnConfig(<redacted>)")
    }
}

#[cfg(test)]
mod tests {
    use super::HarnessSettings;
    use serde_json::json;

    #[test]
    fn model_efforts_require_explicit_list_including_empty() {
        assert!(serde_json::from_value::<super::ModelEntry>(json!({"id":"model"})).is_err());
        let model: super::ModelEntry =
            serde_json::from_value(json!({"id":"model","efforts":[]})).unwrap();
        assert!(model.efforts.is_empty());
        assert_eq!(serde_json::to_value(model).unwrap()["efforts"], json!([]));
    }

    #[test]
    fn fixed_off_and_runtime_owned_settings_fail_launch_validation() {
        let mut settings = HarnessSettings::default();
        settings.options.insert("sharing".into(), true);
        assert!(settings.validate("opencode").is_err());
        settings.options.clear();
        settings.native.insert("share".into(), json!("manual"));
        assert!(settings.validate("opencode").is_err());
        settings.native.clear();
        settings
            .env
            .insert("CLAUDE_CODE_DISABLE_AUTO_MEMORY".into(), "0".into());
        assert!(settings.validate("claude").is_err());
        settings.env.clear();
        settings
            .env
            .insert("GIT_AUTHOR_EMAIL".into(), "other@example.com".into());
        assert!(settings.validate("claude").is_err());
        settings.env.clear();
        settings
            .native
            .insert("features".into(), json!({"memories": true}));
        assert!(settings.validate("codex").is_err());
        settings.native.clear();
        settings
            .native
            .insert("disableAllHooks".into(), json!(true));
        assert!(settings.validate("claude").is_err());
        settings.native.clear();
        settings.args.push("-cfeatures.memories=true".into());
        assert!(settings.validate("codex").is_err());
        settings.args.clear();
        settings.env.insert(
            "OPENCODE_CONFIG_CONTENT".into(),
            r#"{"share":"auto"}"#.into(),
        );
        assert!(settings.validate("opencode").is_err());
        settings.env.clear();
        settings
            .env
            .insert("OPENCODE_AUTH_CONTENT".into(), "credential".into());
        assert!(settings.validate("opencode").is_err());
        settings.env.clear();
        settings.env.insert("LANG_NOTE".into(), "é".repeat(3000));
        assert!(settings.validate("opencode").is_err());
        settings.env.clear();
        settings
            .env
            .insert("CLAUDE_CODE_DISABLE_AGENT_VIEW".into(), "0".into());
        assert!(settings.validate("claude").is_err());
        settings.env.clear();
        settings
            .native
            .insert("disableAgentView".into(), json!(false));
        assert!(settings.validate("claude").is_err());
        settings.native.clear();
        settings.options.insert("agentView".into(), true);
        assert!(settings.validate("claude").is_err());
        settings.options.insert("agentView".into(), false);
        assert!(settings.validate("claude").is_ok());
    }

    #[test]
    fn built_in_surface_options_validate_and_leave_their_switches_to_the_project() {
        for (adapter, keys) in [
            (
                "claude",
                &["bundledSkills", "claudeAiSync", "sessionTools"][..],
            ),
            ("codex", &["multiAgent", "apps", "bundledSkills"][..]),
            ("opencode", &["externalSkills"][..]),
        ] {
            for key in keys {
                let mut settings = HarnessSettings::default();
                settings.options.insert((*key).into(), true);
                assert_eq!(settings.validate(adapter), Ok(()), "{adapter} {key}");
            }
        }
        let mut settings = HarnessSettings::default();
        settings.options.insert("sessionTools".into(), true);
        assert!(settings.validate("codex").is_err());
        assert!(settings.validate("opencode").is_err());
        let mut settings = HarnessSettings::default();
        settings
            .env
            .insert("OPENCODE_DISABLE_EXTERNAL_SKILLS".into(), "1".into());
        assert_eq!(settings.validate("opencode"), Ok(()));
    }

    #[test]
    fn mock_adapter_accepts_only_empty_harness_settings() {
        let mut settings = HarnessSettings::default();
        assert!(settings.validate("mock").is_ok());
        settings.env.insert("EXAMPLE".into(), "value".into());
        assert!(settings.validate("mock").is_err());
    }
}
