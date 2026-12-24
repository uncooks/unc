//! Codex CLI adapter — HTTP/WebSocket mode against `codex app-server`.
//!
//! `codex app-server --listen ws://127.0.0.1:0` runs the official Codex
//! app-server (single-process JSON-RPC over WebSocket). The runtime drives
//! it over JSON-RPC via `HttpProtocol`. This module supplies:
//!   * config materialisation in `scratch_dir` (MCP servers as JSON, system
//!     prompt as `system-prompt.txt`),
//!   * the `codex app-server -c mcp_servers.…` invocation, which also turns
//!     Codex's own memory subsystem off (see `MEMORY_OVERRIDES`),
//!   * the embedded `CodexHttpProtocol` WS loop with delta coalescing,
//!     item/turn notification dispatch, and `thread/resume`-on-spawn.
//!
//! Threads start in Codex's skip-permissions mode (`approvalPolicy: "never"` +
//! `sandbox: "danger-full-access"`, see `thread_start_params`), matching the
//! claude adapter's `bypassPermissions`.
//!
//! Codex shares one runtime-owned home and SQLite store across respawns.
//! Per-agent MCP isolation comes from `-c mcp_servers.NAME.url=…` flags.

use std::collections::{HashMap, HashSet, VecDeque};
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant, SystemTime};

use async_trait::async_trait;
#[cfg(test)]
use futures_util::SinkExt;
use futures_util::StreamExt;
use serde_json::{json, Value};
use tokio::io::AsyncWriteExt;
use tokio_tungstenite::tungstenite::{protocol::WebSocketConfig, Message};

use super::codex_rollout::{
    CodexRolloutTailer, IssuingTurn, NativeWaitTracker, TailerItem, WaitDecision,
};
use super::error_classify::{
    classify, ErrorEvidence, ERROR_MESSAGE_MAX_CHARS, PROVIDER_CODE_MAX_CHARS,
};
use super::mcp_readiness::StartupBarrier;
use super::mock::SimpleScreenParser;
use super::{
    Adapter, AdapterCapabilities, HttpProtocol, HttpProtocolCtx, InterruptMethod, PromptPattern,
    ScreenParser, SpawnMode, StopMethod,
};
use crate::engine::agent_supervisor::{CompactResult, InterruptResult, SupervisorMsg};
use crate::engine::messages::NATIVE_WAIT_CORRECTION;
use crate::types::{
    write_owned_atomic, AdapterError, AgentError, AgentErrorKind, AgentId, AgentRecord, AgentState,
    GuardrailPolicy, McpConfig, QuestionAnswer, QuestionOption, Result, Signal, SpawnConfig,
    TokenUsage, UsageWindow, UserQuestion, WorkingActivity,
};
use crate::ws_timeouts::{close_bounded, send_bounded};

/// Where `configure_mcp` stashes the structured config for `build_command` to
/// read synchronously (the trait's `build_command` is non-async).
const MCP_FILENAME: &str = "mcp-servers.json";
const SYSTEM_PROMPT_FILENAME: &str = "system-prompt.txt";
const CODEX_GUARDRAIL_RELATIVE_PATH: &str = ".codex/rules/unc-guardrails.rules";
const CODEX_GUARDRAIL_OWNERSHIP: &str = "# unc-runtime-owned-command-guardrails-v1\n";
const CODEX_GUARDRAIL_EXCLUDE_ENTRY: &str = "/.codex/rules/unc-guardrails.rules";

/// Codex's own memory subsystem stays off: unc agents carry their memory in the
/// project memory bank over MCP, and Codex's extraction pipeline would spend
/// model turns summarising rollouts into `~/.codex/memories_*.sqlite` on the
/// side. `features.memories` gates the read tools and the write pipeline;
/// `memories.generate_memories` is separately what stamps `memory_mode =
/// "enabled"` on every new thread row, so both keys are required.
const MEMORY_OVERRIDES: [&str; 3] = [
    "features.memories=false",
    "memories.generate_memories=false",
    "memories.use_memories=false",
];

/// Bundled skills disabled while the `bundledSkills` option is off. They only
/// cover Codex and OpenAI themselves (docs, writing and installing skills).
/// `imagegen` stays: generating images is useful project work.
const DISABLED_BUNDLED_SKILLS: [&str; 3] = ["openai-docs", "skill-creator", "skill-installer"];

/// The project's native settings with the defaults of the options that are
/// off merged in. `agents.enabled=false` drops the collaboration tools and the
/// multi-agent prompt blocks (the model catalog pins multi-agent v2, so
/// `features.multi_agent` cannot), and `features.apps=false` drops the
/// ChatGPT app namespaces and plugin recommendations. A native value at the
/// same leaf wins. Codex applies `skills.config` rules in order with later
/// ones winning, so a native array follows the default disables instead of
/// replacing them. A non-table parent or non-array `skills.config` is left as
/// written; Codex rejects it.
fn codex_native_with_option_defaults(
    settings: &crate::types::HarnessSettings,
) -> HashMap<String, Value> {
    let mut native = settings.native.clone();
    let mut default_leaf = |table: &str, key: &str| {
        let parent = native.entry(table.to_string()).or_insert_with(|| json!({}));
        if let Some(parent) = parent.as_object_mut() {
            parent.entry(key.to_string()).or_insert(Value::Bool(false));
        }
    };
    if !settings.option("multiAgent", false) {
        default_leaf("agents", "enabled");
    }
    if !settings.option("apps", false) {
        default_leaf("features", "apps");
    }
    if !settings.option("bundledSkills", false) {
        let skills = native
            .entry("skills".to_string())
            .or_insert_with(|| json!({}));
        if let Some(skills) = skills.as_object_mut() {
            let rules = skills
                .entry("config".to_string())
                .or_insert_with(|| json!([]));
            if let Some(rules) = rules.as_array_mut() {
                let defaults = DISABLED_BUNDLED_SKILLS
                    .iter()
                    .map(|name| json!({"name": name, "enabled": false}));
                rules.splice(0..0, defaults);
            }
        }
    }
    native
}

/// app-server's server→client MCP approval/elicitation request. Handled in both
/// `handle_inbound` and `await_response`, hence the shared name.
const ELICITATION_REQUEST: &str = "mcpServer/elicitation/request";

/// `thread/resume` returns the persisted thread as one app-server frame. Large
/// tool transcripts can exceed tungstenite's 16 MiB frame default while still
/// fitting its 64 MiB message default, so keep both limits aligned. app-server
/// is a runtime-owned loopback child, but the bound still prevents an invalid
/// response from consuming unbounded memory.
const CODEX_WS_MAX_FRAME_SIZE: usize = 64 << 20;

/// 250 ms coalescing window for agent-message deltas (matches opencode).
const DELTA_WINDOW: Duration = Duration::from_millis(250);

/// Keep semantic activity details comfortably below the 256-character wire
/// limit while leaving room for the action prefix (for example, `Testing ·`).
const COMMAND_ACTIVITY_PREVIEW_CHARS: usize = 180;

/// The Codex store shared by this runtime's agents, login and helper.
pub fn codex_home() -> std::path::PathBuf {
    crate::agent_env::provider_homes().codex_home.clone()
}

/// Minimum spacing between `TokenUsage` emissions (matches opencode's throttle).
/// The cumulative total is always force-flushed on the turn boundary regardless.
const TOKEN_THROTTLE: Duration = Duration::from_secs(10);

/// Don't refresh usage via `account/rateLimits/read` more often than this on
/// idle transitions — avoids churn on rapid turn cycles.
const USAGE_REFRESH_MIN_INTERVAL: Duration = Duration::from_secs(60);

/// Reconnect backoff schedule for a dropped app-server WebSocket.
const RECONNECT_BASE: Duration = Duration::from_millis(250);
const RECONNECT_MAX: Duration = Duration::from_secs(8);
const MAX_RECONNECT_ATTEMPTS: u32 = 5;

#[derive(Debug, Default, Clone)]
pub struct CodexAdapter;

#[async_trait]
impl Adapter for CodexAdapter {
    fn name(&self) -> &str {
        "codex"
    }

    fn requires_unc_prewarm(&self) -> bool {
        true
    }

    fn capabilities(&self) -> AdapterCapabilities {
        AdapterCapabilities {
            supports_context_length: true,
            supports_messages: true,
            supports_guardrails: true,
        }
    }

    fn spawn_mode(&self) -> SpawnMode {
        SpawnMode::Http {
            // Codex's startup banner (codex-rs/app-server-transport/src/transport/websocket.rs):
            //   codex app-server (WebSockets)
            //     listening on: ws://127.0.0.1:PORT
            //     readyz: http://127.0.0.1:PORT/readyz
            //     healthz: http://127.0.0.1:PORT/healthz
            // owo_colors drops ANSI on piped stderr (which is what unc uses).
            listen_url_pattern: r"readyz: (http://[\d.]+:\d+)/readyz",
            health_path: "/readyz",
        }
    }

    async fn configure_mcp(&self, scratch_dir: &Path, config: &McpConfig) -> Result<()> {
        // Each header value is stored as the name of the variable that holds
        // it, see `McpHeaderEnv`; `build_command` passes those names on.
        let path = scratch_dir.join(MCP_FILENAME);
        let config = super::mcp_config_with_header_refs(config, str::to_string);
        let data =
            serde_json::to_string(&config).map_err(|e| AdapterError::Other(e.to_string()))?;
        tokio::fs::write(&path, data)
            .await
            .map_err(AdapterError::from_io)?;
        Ok(())
    }

    async fn configure_system_context(&self, scratch_dir: &Path, prompt: &str) -> Result<()> {
        let path = scratch_dir.join(SYSTEM_PROMPT_FILENAME);
        tokio::fs::write(&path, prompt)
            .await
            .map_err(AdapterError::from_io)?;
        Ok(())
    }

    async fn configure_guardrails(
        &self,
        scratch_dir: &Path,
        working_dir: &Path,
        policy: &GuardrailPolicy,
    ) -> Result<()> {
        configure_codex_guardrails(scratch_dir, working_dir, policy).await
    }

    fn build_command(
        &self,
        config: &SpawnConfig,
        scratch_dir: &Path,
        _session_id: Option<&str>,
    ) -> (String, Vec<String>) {
        let mut args = vec!["app-server".to_string()];

        args.push("-c".to_string());
        args.push(format!(
            "check_for_update_on_startup={}",
            config.harness_settings.option("startupUpdateCheck", false)
        ));
        args.push("-c".to_string());
        args.push(format!(
            "model_auto_compact_token_limit={}",
            config.auto_compact_tokens
        ));

        // Materialise the per-agent MCP servers as `-c` flags. The Codex CLI
        // accepts `-c key=value` as a global override that flows into the
        // `app-server` subcommand (utils/cli/src/config_override.rs). Header
        // values stay out of argv, which every agent can read: each header
        // names the environment variable the engine sets (`McpHeaderEnv`),
        // and `configure_mcp` stored that name as the header's value.
        if let Some(cfg) = load_codex_mcp(scratch_dir) {
            let mut servers: Vec<_> = cfg.servers.iter().collect();
            servers.sort_by(|a, b| a.0.cmp(b.0));
            for (name, entry) in servers {
                args.push("-c".to_string());
                args.push(format!(
                    "mcp_servers.{}.tool_timeout_sec=900",
                    toml_key(name)
                ));
                args.push("-c".to_string());
                args.push(format!(
                    r#"mcp_servers.{}.url="{}""#,
                    toml_key(name),
                    toml_escape(&entry.url)
                ));
            }
            for header in super::mcp_header_env(&cfg) {
                args.push("-c".to_string());
                args.push(format!(
                    r#"mcp_servers.{}.env_http_headers.{}="{}""#,
                    toml_key(&header.server),
                    toml_key(&header.header),
                    toml_escape(&header.value),
                ));
            }
        }

        let native = codex_native_with_option_defaults(&config.harness_settings);
        let mut native: Vec<_> = native.iter().collect();
        native.sort_by(|a, b| a.0.cmp(b.0));
        for (key, value) in native {
            append_codex_native_override(toml_key(key), value, &mut args);
        }
        for override_ in MEMORY_OVERRIDES {
            args.push("-c".to_string());
            args.push(override_.to_string());
        }

        args.push("--listen".to_string());
        args.push("ws://127.0.0.1:0".to_string());
        args.extend(config.extra_args.clone());
        args.extend(config.harness_settings.args.clone());
        args.push("-c".into());
        args.push(crate::agent_env::provider_homes().codex_sqlite_arg());

        ("codex".to_string(), args)
    }

    fn http_protocol(&self) -> Option<Arc<dyn HttpProtocol>> {
        Some(Arc::new(CodexHttpProtocol))
    }

    // ---- PTY-shaped trait methods: stubs (unreachable in Http mode) ----

    fn prompt_patterns(&self) -> Vec<PromptPattern> {
        vec![]
    }

    fn format_input(&self, text: &str) -> String {
        text.to_string()
    }

    fn interrupt_method(&self) -> InterruptMethod {
        InterruptMethod::PtyInterrupt
    }

    fn stop_method(&self) -> StopMethod {
        StopMethod::Signal(nix::sys::signal::Signal::SIGTERM)
    }

    fn screen_parser(&self) -> Box<dyn ScreenParser> {
        Box::new(SimpleScreenParser {
            prompt: String::new(),
            response_marker: String::new(),
        })
    }
}

fn compile_codex_guardrails(policy: &GuardrailPolicy) -> Result<String> {
    policy
        .validate()
        .map_err(|error| AdapterError::Other(format!("invalid Codex command policy: {error}")))?;
    let mut output = String::from(CODEX_GUARDRAIL_OWNERSHIP);
    output.push_str("# Generated from canonical argv token prefixes.\n");
    for (index, prefix) in policy.command_prefixes().iter().enumerate() {
        let pattern = prefix
            .tokens()
            .iter()
            .map(|token| format!("\"{token}\""))
            .collect::<Vec<_>>()
            .join(", ");
        // Codex shows a forbidden command as "`<cmd>` rejected: <justification>".
        let justification = starlark_string(&policy.denial_message(index));
        output.push_str(&format!(
            "prefix_rule(\n  pattern = [{pattern}],\n  decision = \"forbidden\",\n  justification = {justification},\n)\n"
        ));
    }
    Ok(output)
}

/// Double-quoted Starlark literal. `denial_message` output is already
/// flattened to one line without control characters, so only the quote and
/// the backslash need escaping.
fn starlark_string(text: &str) -> String {
    format!("\"{}\"", text.replace('\\', "\\\\").replace('"', "\\\""))
}

fn is_owned_codex_guardrail(contents: &str) -> bool {
    contents.starts_with(CODEX_GUARDRAIL_OWNERSHIP)
}

async fn ensure_codex_guardrail_git_excluded(working_dir: &Path) -> Result<()> {
    // Repo-less scratch workspaces have no direct .git entry. Do not invoke
    // git there: it would walk upward and could mutate an enclosing repo.
    if tokio::fs::symlink_metadata(working_dir.join(".git"))
        .await
        .is_err()
    {
        return Ok(());
    }
    let output = crate::timing::run_with_deadline_async(
        tokio::process::Command::from(crate::sandbox::git_worktree_command(working_dir))
            .arg("-C")
            .arg(working_dir)
            .args(["rev-parse", "--path-format=absolute", "--git-common-dir"])
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped()),
        crate::timing::LOCAL_GIT_TIMEOUT,
    )
    .await
    .map_err(|error| {
        AdapterError::Other(format!(
            "Codex command policy could not locate git exclude file: {error}"
        ))
    })?;
    if !output.status.success() {
        return Err(AdapterError::Other(format!(
            "Codex command policy could not locate git exclude file: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        ))
        .into());
    }
    let common_dir = PathBuf::from(String::from_utf8_lossy(&output.stdout).trim());
    let exclude_path = common_dir.join("info").join("exclude");
    let existing = match tokio::fs::read_to_string(&exclude_path).await {
        Ok(contents) => contents,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(error) => return Err(AdapterError::from_io(error).into()),
    };
    if existing
        .lines()
        .any(|line| line.trim() == CODEX_GUARDRAIL_EXCLUDE_ENTRY)
    {
        return Ok(());
    }
    if let Some(parent) = exclude_path.parent() {
        tokio::fs::create_dir_all(parent)
            .await
            .map_err(AdapterError::from_io)?;
    }
    let prefix = if !existing.is_empty() && !existing.ends_with('\n') {
        "\n"
    } else {
        ""
    };
    let mut file = tokio::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&exclude_path)
        .await
        .map_err(AdapterError::from_io)?;
    file.write_all(format!("{prefix}{CODEX_GUARDRAIL_EXCLUDE_ENTRY}\n").as_bytes())
        .await
        .map_err(AdapterError::from_io)?;
    file.flush().await.map_err(AdapterError::from_io)?;
    Ok(())
}

const CODEX_POLICY_CHECK_TIMEOUT: Duration = Duration::from_secs(10);

async fn validate_codex_guardrails_with_binary(
    path: &Path,
    policy: &GuardrailPolicy,
    codex_binary: &Path,
) -> Result<()> {
    for prefix in policy.command_prefixes() {
        for with_extra in [false, true] {
            // The rules file sits in the agent's protected runtime directory;
            // the checker gets that one file and the runtime-tool domain.
            let mut command = tokio::process::Command::new(codex_binary);
            crate::priority::Tier::Harness.apply_tokio(&mut command);
            crate::sandbox::tool_with_private(path).apply_tokio(&mut command);
            command
                .arg("execpolicy")
                .arg("check")
                .arg("--rules")
                .arg(path)
                .arg("--pretty")
                .args(prefix.tokens());
            if with_extra {
                command.arg("unc-extra-argument-probe");
            }
            let output = crate::timing::run_with_deadline_async(
                command.stdin(std::process::Stdio::null()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped()),
                CODEX_POLICY_CHECK_TIMEOUT,
            ).await.map_err(|error| {
                AdapterError::Other(format!(
                    "Codex command policy validation could not run `codex execpolicy check`: {error}"
                ))
            })?;
            if !output.status.success() {
                return Err(AdapterError::Other(format!(
                    "Codex command policy validation failed: {}",
                    String::from_utf8_lossy(&output.stderr).trim()
                ))
                .into());
            }
            let checked: Value = serde_json::from_slice(&output.stdout).map_err(|error| {
                AdapterError::Other(format!(
                    "Codex command policy validation returned malformed JSON: {error}"
                ))
            })?;
            if checked.get("decision").and_then(Value::as_str) != Some("forbidden") {
                return Err(AdapterError::Other(format!(
                    "Codex command policy did not forbid canonical prefix {:?}{}",
                    prefix.tokens(),
                    if with_extra {
                        " with extra arguments"
                    } else {
                        ""
                    }
                ))
                .into());
            }
        }
    }
    Ok(())
}

#[derive(Clone, PartialEq, Eq)]
struct GuardrailCheckerIdentity {
    path: PathBuf,
    dev: u64,
    ino: u64,
    size: u64,
    mtime: (i64, i64),
    ctime: (i64, i64),
    native: Option<Box<GuardrailCheckerIdentity>>,
}

async fn guardrail_checker_identity(binary: &Path) -> Option<GuardrailCheckerIdentity> {
    let candidates = if binary.components().count() > 1 || binary.is_absolute() {
        vec![binary.to_owned()]
    } else {
        std::env::split_paths(&std::env::var_os("PATH")?)
            .map(|dir| dir.join(binary))
            .collect()
    };
    for candidate in candidates {
        let Ok(path) = tokio::fs::canonicalize(candidate).await else {
            continue;
        };
        let Ok(metadata) = tokio::fs::metadata(&path).await else {
            continue;
        };
        if !metadata.is_file() || metadata.permissions().mode() & 0o111 == 0 {
            continue;
        }
        let native = if path.file_name().is_some_and(|name| name == "codex.js") {
            // npm installs a stable JS launcher beside a platform-specific checker.
            // Its native executable must participate in upgrade invalidation too.
            let package = path.parent()?.parent()?;
            let (platform, target) = match std::env::consts::ARCH {
                "x86_64" => ("codex-linux-x64", "x86_64-unknown-linux-musl"),
                "aarch64" => ("codex-linux-arm64", "aarch64-unknown-linux-musl"),
                _ => return None,
            };
            let dependency = package
                .ancestors()
                .map(|base| base.join("node_modules/@openai").join(platform))
                .find(|base| base.join("package.json").is_file());
            let vendor = dependency
                .unwrap_or_else(|| package.to_owned())
                .join("vendor")
                .join(target);
            let executable = [vendor.join("bin/codex"), vendor.join("codex/codex")]
                .into_iter()
                .find(|file| file.is_file())?;
            let executable = tokio::fs::canonicalize(executable).await.ok()?;
            if executable
                .file_name()
                .is_some_and(|name| name == "codex.js")
            {
                return None;
            }
            Some(Box::new(
                Box::pin(guardrail_checker_identity(&executable)).await?,
            ))
        } else {
            None
        };
        return Some(GuardrailCheckerIdentity {
            path,
            dev: metadata.dev(),
            ino: metadata.ino(),
            size: metadata.len(),
            mtime: (metadata.mtime(), metadata.mtime_nsec()),
            ctime: (metadata.ctime(), metadata.ctime_nsec()),
            native,
        });
    }
    None
}

type GuardrailValidationKey = (String, GuardrailCheckerIdentity);
const GUARDRAIL_VALIDATION_CACHE_LIMIT: usize = 32;
static GUARDRAIL_VALIDATIONS: OnceLock<tokio::sync::Mutex<VecDeque<GuardrailValidationKey>>> =
    OnceLock::new();

async fn validate_codex_guardrails_cached(
    path: &Path,
    contents: &str,
    policy: &GuardrailPolicy,
    binary: &Path,
) -> Result<()> {
    // The lock also makes concurrent first launches share validation. Only
    // successful, stable executable identities enter the bounded cache.
    let mut cache = GUARDRAIL_VALIDATIONS
        .get_or_init(Default::default)
        .lock()
        .await;
    let Some(identity) = guardrail_checker_identity(binary).await else {
        return validate_codex_guardrails_with_binary(path, policy, binary).await;
    };
    let key = (contents.to_owned(), identity.clone());
    if cache.contains(&key) {
        return Ok(());
    }
    validate_codex_guardrails_with_binary(path, policy, &identity.path).await?;
    if guardrail_checker_identity(binary).await.as_ref() == Some(&identity) {
        if cache.len() == GUARDRAIL_VALIDATION_CACHE_LIMIT {
            cache.pop_front();
        }
        cache.push_back(key);
    }
    Ok(())
}

async fn configure_codex_guardrails(
    scratch_dir: &Path,
    working_dir: &Path,
    policy: &GuardrailPolicy,
) -> Result<()> {
    configure_codex_guardrails_with_binary(scratch_dir, working_dir, policy, Path::new("codex"))
        .await
}

async fn configure_codex_guardrails_with_binary(
    scratch_dir: &Path,
    working_dir: &Path,
    policy: &GuardrailPolicy,
    codex_binary: &Path,
) -> Result<()> {
    let destination = working_dir.join(CODEX_GUARDRAIL_RELATIVE_PATH);
    let existing = match tokio::fs::symlink_metadata(&destination).await {
        Ok(metadata) => {
            if !metadata.is_file() || metadata.file_type().is_symlink() {
                return Err(AdapterError::Other(format!(
                    "refusing to replace unowned Codex policy path {}",
                    destination.display()
                ))
                .into());
            }
            let contents = tokio::fs::read_to_string(&destination)
                .await
                .map_err(AdapterError::from_io)?;
            if !is_owned_codex_guardrail(&contents) {
                return Err(AdapterError::Other(format!(
                    "refusing to replace unowned Codex policy file {}",
                    destination.display()
                ))
                .into());
            }
            Some(contents)
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
        Err(error) => return Err(AdapterError::from_io(error).into()),
    };

    if policy.is_empty() {
        if existing.is_some() {
            tokio::fs::remove_file(&destination)
                .await
                .map_err(AdapterError::from_io)?;
        }
        return Ok(());
    }

    let contents = compile_codex_guardrails(policy)?;
    ensure_codex_guardrail_git_excluded(working_dir).await?;
    tokio::fs::create_dir_all(scratch_dir)
        .await
        .map_err(AdapterError::from_io)?;
    let validation_path =
        scratch_dir.join(format!("codex-guardrails-{}.rules", uuid::Uuid::new_v4()));
    tokio::fs::write(&validation_path, contents.as_bytes())
        .await
        .map_err(AdapterError::from_io)?;
    let validation =
        validate_codex_guardrails_cached(&validation_path, &contents, policy, codex_binary).await;
    let _ = tokio::fs::remove_file(&validation_path).await;
    validation?;
    write_owned_atomic(&destination, contents.as_bytes()).await
}

/// The MCP config `configure_mcp` wrote for this agent.
fn load_codex_mcp(scratch_dir: &Path) -> Option<McpConfig> {
    let text = std::fs::read_to_string(scratch_dir.join(MCP_FILENAME)).ok()?;
    serde_json::from_str(&text).ok()
}

/// The MCP server whose tools must be callable before input turns run: the
/// control plane's, when this spawn has one.
fn tools_ready(state: &CodexState) -> bool {
    state.mcp.as_ref().is_none_or(StartupBarrier::is_open)
}

async fn service_startup_barrier(
    state: &mut CodexState,
    ctx: &HttpProtocolCtx,
) -> std::result::Result<(), LoopExit> {
    if let Some(barrier) = state.mcp.as_mut() {
        let now = tokio::time::Instant::now().into_std();
        let opened = barrier.observe(now);
        ctx.withhold_mcp_idle();
        if let Some(error) = barrier.failure(now) {
            ctx.fail_protocol(error);
            cancel_codex_readiness(state);
            return Err(LoopExit::Shutdown);
        }
        if opened
            && state.pending_user_input.is_none()
            && can_start_turn(state)
            && !state.pending_compact
        {
            if next_turn_owed(state) {
                state.idle_withheld = true;
            } else {
                state.idle_withheld = false;
                emit_state(ctx, AgentState::Idle).await;
            }
        }
    }
    Ok(())
}

/// Input the adapter starts as the next turn on its own: a redelivery, a
/// queued or buffered input, or a steer an interrupted turn ended with that
/// settles into one of those queues. An Idle reached while this holds is
/// withheld.
fn next_turn_owed(state: &CodexState) -> bool {
    !state.redeliveries.is_empty()
        || !state.pending_inputs.is_empty()
        || crate::engine::http_supervisor::buffers_input(&state.buffered_commands)
        || state
            .steered_inputs
            .iter()
            .any(|entry| entry.turn_end == Some(SteerTurnEnd::Interrupted))
}

/// Minimal TOML basic-string escape: backslash + double-quote. MCP URLs and
/// header env names in our system don't contain control chars.
fn toml_escape(s: &str) -> String {
    s.replace('\\', r"\\").replace('"', r#"\""#)
}

fn toml_key(key: &str) -> String {
    if key
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    {
        key.to_string()
    } else {
        format!("\"{}\"", toml_escape(key))
    }
}

fn toml_value(value: &serde_json::Value) -> String {
    match value {
        serde_json::Value::Null => "\"\"".to_string(), // rejected by HarnessSettings::validate
        serde_json::Value::Bool(value) => value.to_string(),
        serde_json::Value::Number(value) => value.to_string(),
        serde_json::Value::String(value) => serde_json::to_string(value).unwrap_or_default(),
        serde_json::Value::Array(values) => format!(
            "[{}]",
            values.iter().map(toml_value).collect::<Vec<_>>().join(", ")
        ),
        serde_json::Value::Object(values) => {
            let mut fields: Vec<_> = values.iter().collect();
            fields.sort_by(|a, b| a.0.cmp(b.0));
            format!(
                "{{ {} }}",
                fields
                    .into_iter()
                    .map(|(key, value)| format!("{} = {}", toml_key(key), toml_value(value)))
                    .collect::<Vec<_>>()
                    .join(", ")
            )
        }
    }
}

fn append_codex_native_override(path: String, value: &serde_json::Value, args: &mut Vec<String>) {
    if let serde_json::Value::Object(fields) = value {
        if !fields.is_empty() {
            let mut entries: Vec<_> = fields.iter().collect();
            entries.sort_by(|a, b| a.0.cmp(b.0));
            for (key, nested) in entries {
                append_codex_native_override(format!("{path}.{}", toml_key(key)), nested, args);
            }
            return;
        }
    }
    args.push("-c".to_string());
    args.push(format!("{path}={}", toml_value(value)));
}

// ============================================================================
// CodexHttpProtocol — JSON-RPC over WebSocket
// ============================================================================

pub struct CodexHttpProtocol;

#[async_trait]
impl HttpProtocol for CodexHttpProtocol {
    async fn run(&self, mut ctx: HttpProtocolCtx) {
        // Derive the WS URL from the supervisor's HTTP base_url. The Codex
        // banner advertises both `ws://HOST:PORT` and `http://HOST:PORT/readyz`
        // on the same port; the supervisor probes the HTTP /readyz path, but
        // RPC lives on `ws://HOST:PORT`.
        let ws_url = ctx.base_url.replacen("http://", "ws://", 1);
        let cwd = ctx
            .worktree_path
            .as_ref()
            .unwrap_or(&ctx.working_dir)
            .display()
            .to_string();

        // The Codex thread lives in the app-server's ThreadManager independent
        // of the WebSocket connection. On a transient WS drop we reconnect and
        // `thread/resume` the same thread to re-attach its live event stream —
        // no replay buffer is needed, and the in-flight turn's terminal
        // `turn/completed` still arrives so the agent settles rather than dying.
        let mut state: Option<CodexState> = None;
        let mut resume_target: Option<String> = ctx.resume_session_id.clone();
        let mut session_id_emitted: Option<String> = None;
        let mut attempts: u32 = 0;
        let mut establishing = EstablishControl::new(&ctx);

        loop {
            let first = state.is_none();

            // 1. Connect.
            let (ws_stream, _resp) = match connect_codex_app_server(&ws_url).await {
                Ok(pair) => pair,
                Err(e) => {
                    if first && ctx.fork_from.is_none() {
                        ctx.mark_protocol_failed();
                        let _ = ctx
                            .signal_tx
                            .send(Signal::SpawnFailed {
                                failed_repo_url: None,
                                error_class: Some(crate::types::ErrorClass::Permanent),
                                agent_id: ctx.agent_id.clone(),
                                execution_generation: ctx.execution_generation,
                                spawn_incarnation_id: crate::engine::signal_identity(
                                    &ctx.status_tx,
                                )
                                .0,
                                error: format!("codex WS connect failed at {ws_url}: {e}"),
                            })
                            .await;
                        return;
                    }
                    tracing::warn!(agent = %ctx.agent_id, "codex WS reconnect connect failed: {e}");
                    if !reconnect_backoff(&mut attempts, &ctx).await {
                        if let Some(state) = state.as_mut() {
                            check_codex_readiness(state, &ctx);
                        }
                        emit_fork_context_failed(&ctx, format!("codex WS connect failed: {e}"))
                            .await;
                        return;
                    }
                    continue;
                }
            };
            let (mut ws_tx, mut ws_rx) = ws_stream.split();

            // 2. Initialize (required preface) then resolve/resume the thread.
            let allow_fallback = allows_provisional_fallback(ctx.session_resume_policy, first);
            if let Some(previous) = state.as_mut() {
                establishing
                    .state
                    .pending_inputs
                    .append(&mut previous.pending_inputs);
                establishing
                    .incoming_commands
                    .append(&mut previous.buffered_commands);
                establishing.state.req_counter =
                    establishing.state.req_counter.max(previous.req_counter);
                establishing.state.active_turn_id = previous.active_turn_id.clone();
                establishing.state.thread_id = previous.thread_id.clone();
            }
            establishing.reset_deadline(&ctx);
            let resolved = match establish_session_controlled(
                &mut ws_tx,
                &mut ws_rx,
                &mut ctx,
                &cwd,
                resume_target.as_deref(),
                allow_fallback,
                Some(&mut establishing),
            )
            .await
            {
                Ok(r) => r,
                Err(error) => {
                    for (_, request) in establishing.state.pending_requests.drain() {
                        if let ReqKind::TurnInterrupt {
                            reply: Some(reply), ..
                        } = request
                        {
                            let _ = reply.send(Err(
                                "Codex establishment ended before interrupt acknowledgement".into(),
                            ));
                        }
                    }

                    if ctx
                        .stop_requested
                        .load(std::sync::atomic::Ordering::Acquire)
                        || ctx
                            .protocol_failed
                            .load(std::sync::atomic::Ordering::Acquire)
                    {
                        return;
                    }
                    let rejected = matches!(error, CodexEstablishError::SessionRejected(_));
                    let e = error.to_string();
                    let transport_ambiguous = e.contains("WS closed") || e.contains("transport");
                    if first && (rejected || ctx.fork_from.is_none() || !transport_ambiguous) {
                        if rejected {
                            ctx.fail_protocol(crate::adapter::error_classify::session_rejected(
                                &format!("codex session establish: {e}"),
                            ));
                        } else {
                            ctx.mark_protocol_failed();
                        }
                        let _ = ctx
                            .signal_tx
                            .send(Signal::SpawnFailed {
                                failed_repo_url: None,
                                error_class: Some(crate::types::ErrorClass::Permanent),
                                agent_id: ctx.agent_id.clone(),
                                execution_generation: ctx.execution_generation,
                                spawn_incarnation_id: crate::engine::signal_identity(
                                    &ctx.status_tx,
                                )
                                .0,
                                error: format!("codex session establish: {e}"),
                            })
                            .await;
                        emit_fork_context_failed(&ctx, format!("codex session establish: {e}"))
                            .await;
                        return;
                    }
                    if rejected {
                        // Retrying cannot change a provider's refusal of the
                        // session, so the reconnect budget is not spent on it.
                        tracing::warn!(agent = %ctx.agent_id, "codex reconnect resume rejected: {e}");
                        ctx.fail_protocol(crate::adapter::error_classify::session_rejected(
                            &format!("codex session establish: {e}"),
                        ));
                        if let Some(state) = state.as_mut() {
                            check_codex_readiness(state, &ctx);
                        }
                        emit_fork_context_failed(&ctx, format!("codex session establish: {e}"))
                            .await;
                        return;
                    }
                    tracing::warn!(agent = %ctx.agent_id, "codex reconnect establish failed: {e}");
                    if !reconnect_backoff(&mut attempts, &ctx).await {
                        if let Some(state) = state.as_mut() {
                            check_codex_readiness(state, &ctx);
                        }
                        emit_fork_context_failed(&ctx, format!("codex session establish: {e}"))
                            .await;
                        return;
                    }
                    continue;
                }
            };
            establishing.deadline = None;
            resume_target = Some(resolved.thread_id.clone());

            ctx.live_facts
                .set_session(&resolved.thread_id, resolved.rollout_path.as_deref());

            // A Codex session does not become resumable merely because the
            // app-server returned an id. Link SessionStarted to its exact
            // expected rollout path before publishing either fact.
            if session_id_emitted.as_deref() != Some(resolved.thread_id.as_str()) {
                let Some(path) = resolved.rollout_path.as_ref() else {
                    ctx.mark_protocol_failed();
                    let _ = ctx
                        .signal_tx
                        .send(Signal::SpawnFailed {
                            failed_repo_url: None,
                            error_class: Some(crate::types::ErrorClass::Permanent),
                            agent_id: ctx.agent_id.clone(),
                            execution_generation: ctx.execution_generation,
                            spawn_incarnation_id: crate::engine::signal_identity(&ctx.status_tx).0,
                            error: "codex session did not provide a rollout path".into(),
                        })
                        .await;
                    return;
                };
                let relative = match codex_rollout_relative(&ctx, path) {
                    Ok(relative) => relative,
                    Err(error) => {
                        ctx.mark_protocol_failed();
                        let _ = ctx
                            .signal_tx
                            .send(Signal::SpawnFailed {
                                failed_repo_url: None,
                                agent_id: ctx.agent_id.clone(),
                                execution_generation: ctx.execution_generation,
                                spawn_incarnation_id: crate::engine::signal_identity(
                                    &ctx.status_tx,
                                )
                                .0,
                                error,
                                error_class: Some(crate::types::ErrorClass::Permanent),
                            })
                            .await;
                        return;
                    }
                };
                let candidate = match ctx
                    .signal_tx
                    .send_codex_candidate(
                        Signal::SessionStarted {
                            agent_id: ctx.agent_id.clone(),
                            execution_generation: ctx.execution_generation,
                            spawn_incarnation_id: crate::engine::signal_identity(&ctx.status_tx).0,
                            session_id: resolved.thread_id.clone(),
                            resumable: false,
                            replaces_session_id: resolved.replaces_session_id.clone(),
                        },
                        relative,
                    )
                    .await
                {
                    Ok(candidate) => candidate,
                    Err(error) => {
                        ctx.mark_protocol_failed();
                        let _ = ctx
                            .signal_tx
                            .send(Signal::SpawnFailed {
                                failed_repo_url: None,
                                error_class: Some(crate::types::ErrorClass::Permanent),
                                agent_id: ctx.agent_id.clone(),
                                execution_generation: ctx.execution_generation,
                                spawn_incarnation_id: crate::engine::signal_identity(
                                    &ctx.status_tx,
                                )
                                .0,
                                error: format!(
                                    "codex session candidate persistence failed: {error}"
                                ),
                            })
                            .await;
                        return;
                    }
                };
                if !ctx.signal_tx.review_ready().await {
                    return;
                }
                if let Some(state) = state.as_mut() {
                    state.session_candidate = Some(candidate);
                }
                session_id_emitted = Some(resolved.thread_id.clone());
            }
            if state.is_none() {
                if let Some(fork) = ctx.fork_from.as_ref() {
                    let _ = ctx
                        .signal_tx
                        .send(Signal::ForkContextCaptured {
                            agent_id: ctx.agent_id.clone(),
                            attempt_id: fork.attempt_id.clone(),
                        })
                        .await;
                }
            }

            // Initialise or reconcile per-run state across reconnects.
            let mut reconnect_proofs = Vec::new();
            match state.as_mut() {
                None => {
                    let mut s = CodexState::new(ctx.agent_id.clone(), resolved.thread_id.clone());
                    s.mcp = ctx.mcp_readiness.clone();
                    s.active_turn_id = resolved.active_turn_id.clone();
                    s.rollout_path = resolved.rollout_path.clone();
                    if let (Some(store), Some(generation)) =
                        (ctx.signal_tx.durable_store(), ctx.execution_generation)
                    {
                        s.session_candidate = store
                            .codex_candidate(
                                ctx.agent_id.0.clone(),
                                generation,
                                resolved.thread_id.clone(),
                            )
                            .await
                            .ok()
                            .flatten();
                    }
                    if resolved.rollout_path.is_some() {
                        let cold_resume =
                            ctx.resume_session_id.is_some() || ctx.fork_from.is_some();
                        s.rollout_cold_resume = cold_resume;
                    }
                    state = Some(s);
                }
                Some(s) => {
                    // Reconnect: thread id is unchanged (resume) or fresh (resume
                    // rejected → new thread). Drop stale per-connection state and
                    // reconcile the active turn from the resume view.
                    reconcile_resumed_turn(s, &ctx, resolved.active_turn_id.clone());
                    s.thread_id = resolved.thread_id.clone();
                    if resolved.rollout_path.is_some() {
                        s.rollout_path = resolved.rollout_path.clone();
                        s.rollout_cold_resume = true;
                    }
                    s.turn_starting = false;
                    s.compact_starting = false;
                    reconnect_proofs = recover_connection_requests(s, &ctx).await;
                    // The parked question's request id belongs to the dead
                    // connection. Keeping it would let a later question displace
                    // it and reject an id that may now name a DIFFERENT live
                    // request. The reconnect-safe UI payload is retained only
                    // while the resume view confirms Codex is still waiting.
                    reconcile_pending_question(s, resolved.waiting_on_user_input);
                    s.delta_buffer.flush_ctx(&ctx).await;
                }
            }
            let st = state.as_mut().expect("state initialised above");
            reconcile_established_commands(st, &mut establishing);
            st.mcp = ctx.mcp_readiness.clone();
            check_codex_readiness(st, &ctx);
            if st.active_turn_id.is_some() && ctx.status_tx.borrow().turn_epoch.is_none() {
                ctx.activate_top_level_turn();
            }

            // app-server may reissue a parked requestUserInput before sending
            // the thread/resume response. The handshake defers (rather than
            // rejects) it so it can be associated with this connection here.
            for request in &resolved.deferred_user_input_requests {
                handle_inbound(&request.to_string(), st, &ctx, &mut ws_tx).await;
            }

            // Reflect the reconciled turn state, then dispatch a queued input if
            // we came back idle.
            if !st.auth_hold && !st.active_terminal_failure() {
                match st.active_turn_id {
                    Some(_) => {
                        emit_state(
                            &ctx,
                            AgentState::Working(reconnect_question_activity(
                                st,
                                resolved.waiting_on_user_input,
                            )),
                        )
                        .await
                    }
                    // Idle only once the required MCP tools are callable; until
                    // then the prior state stands (Starting on spawn).
                    None => {
                        if !tools_ready(st) {
                            // The startup barrier decides once tools open.
                            st.idle_withheld = false;
                        } else if next_turn_owed(st) {
                            st.idle_withheld = true;
                        } else {
                            st.idle_withheld = false;
                            emit_state(&ctx, AgentState::Idle).await;
                        }
                    }
                }
            }
            emit_current_state_proofs(&ctx, std::mem::take(&mut reconnect_proofs)).await;
            // 3. Run the session until the transport drops or we stop.
            let started = Instant::now();
            let exit = match service_startup_barrier(st, &ctx).await {
                Err(exit) => exit,
                Ok(()) => {
                    let _ = drain_pending_turn(&mut ws_tx, st, &mut ctx).await;
                    run_session(&mut ws_tx, &mut ws_rx, st, &mut ctx).await
                }
            };
            // Carry the current episode through both successful sessions and
            // failed subsequent establishments; transport retries cannot renew it.
            ctx.mcp_readiness = st.mcp.clone();
            st.delta_buffer.flush_ctx(&ctx).await;
            let _ = close_bounded(&mut ws_tx, "codex transport close").await;

            match exit {
                LoopExit::Shutdown => return,
                LoopExit::TransportLost => {
                    // A session that ran healthily earns a fresh reconnect budget.
                    if started.elapsed() > Duration::from_secs(30) {
                        attempts = 0;
                    }
                    tracing::info!(agent = %ctx.agent_id, "codex WS dropped; reconnecting + resuming");
                    if !reconnect_backoff(&mut attempts, &ctx).await {
                        check_codex_readiness(st, &ctx);
                        return;
                    }
                }
            }
        }
    }
}

fn allows_provisional_fallback(
    policy: crate::types::SessionResumePolicy,
    first_establishment: bool,
) -> bool {
    first_establishment && policy == crate::types::SessionResumePolicy::Provisional
}

async fn emit_fork_context_failed(ctx: &HttpProtocolCtx, error: String) {
    if let Some(fork) = ctx.fork_from.as_ref() {
        let _ = ctx
            .signal_tx
            .send(Signal::ForkContextFailed {
                agent_id: ctx.agent_id.clone(),
                attempt_id: fork.attempt_id.clone(),
                error,
            })
            .await;
    }
}

/// Inner session loop: pumps supervisor commands and inbound WS frames until
/// the transport drops (→ `TransportLost`, the outer loop reconnects) or we are
/// told to stop (→ `Shutdown`).
async fn run_session(
    ws_tx: &mut WsSink,
    ws_rx: &mut WsStream,
    state: &mut CodexState,
    ctx: &mut HttpProtocolCtx,
) -> LoopExit {
    let mut rollout_tick = tokio::time::interval(Duration::from_millis(200));
    rollout_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        // The select arm for the delta deadline must be inert when no merge is
        // pending. Use `sleep_until_optional` (matches opencode).
        let deadline = state.delta_buffer.next_deadline();
        let mcp_wake = state.mcp.as_ref().and_then(StartupBarrier::deadline);
        tokio::select! {
            msg = ctx.recv_command(&mut state.buffered_commands) => match msg {
                Some(SupervisorMsg::Stop { .. }) => {
                    // Flush deltas; supervisor's SIGTERM does the rest.
                    state.delta_buffer.flush_ctx(ctx).await;
                    if let Some(tid) = state.active_turn_id.clone() {
                        let thread_id = state.thread_id.clone();
                        let _ = send_turn_interrupt(ws_tx, state, &thread_id, &tid, None, None).await;
                    }
                    cancel_codex_readiness(state);
                    return LoopExit::Shutdown;
                }
                Some(SupervisorMsg::Input { text, triggering_event_id, delivery_attempt_id }) => {
                    if admit_input(ws_tx, state, ctx, (text, triggering_event_id, delivery_attempt_id)).await.is_err() {
                        return LoopExit::TransportLost;
                    }
                }
                Some(SupervisorMsg::CancelQueuedInput { delivery_attempt_id, spawn_incarnation_id }) => {
                    ctx.cancel_pending_input(
                        &mut state.pending_inputs,
                        &delivery_attempt_id,
                        spawn_incarnation_id,
                    ).await;
                }
                Some(SupervisorMsg::Compact { reply }) => {
                    // Same turn serialization as `Input`: the app-server rejects
                    // a compaction while a turn is in flight, so queue it and
                    // tell the requester it is queued rather than applied.
                    if !can_start_turn(state) {
                        state.pending_compact = true;
                        let _ = reply.send(Ok(CompactResult::Queued));
                    } else if send_thread_compact(ws_tx, state, Some(reply)).await.is_err() {
                        return LoopExit::TransportLost;
                    }
                }
                Some(SupervisorMsg::Interrupt {
                    expected_spawn_incarnation_id,
                    expected_turn_epoch,
                    reply,
                }) => {
                    if let Err(outcome) = ctx.validate_interrupt(
                        expected_spawn_incarnation_id,
                        expected_turn_epoch,
                    ) {
                        let _ = reply.send(Ok(outcome));
                        continue;
                    }
                    state.wait_tracker.reset_all();
                    if let Some(tid) = state.active_turn_id.clone() {
                        let thread_id = state.thread_id.clone();
                        let turn_epoch = ctx.status_tx.borrow().turn_epoch;
                        match send_turn_interrupt(
                            ws_tx,
                            state,
                            &thread_id,
                            &tid,
                            turn_epoch,
                            Some(reply),
                        )
                        .await
                        {
                            Ok(()) => state
                                .delta_buffer
                                .flush_ctx(ctx).await,
                            Err((error, reply)) => {
                                if let Some(reply) = reply {
                                    let _ = reply.send(Err(error));
                                }
                            }
                        }
                    } else {
                        let _ = reply.send(Ok(InterruptResult::NoActiveTurn));
                    }
                }
                Some(SupervisorMsg::ProvideAnswers(answers)) => {
                    if state.active_terminal_failure() {
                        continue;
                    }
                    match respond_to_user_input(ws_tx, state, &answers).await {
                        Ok(true) => emit_state(ctx, AgentState::Working(None)).await,
                        Ok(false) => tracing::warn!(
                            agent = %ctx.agent_id,
                            "codex received answers without a pending requestUserInput"
                        ),
                        Err(error) => {
                            tracing::warn!(agent = %ctx.agent_id, %error, "codex answer send failed");
                            return LoopExit::TransportLost;
                        }
                    }
                }
                Some(_other) => {
                    // Feedback is a PTY-only flow and is not exposed by app-server.
                }
                None => {
                    tracing::info!(agent = %ctx.agent_id, "codex protocol: cmd channel closed");
                    cancel_codex_readiness(state);
                    return LoopExit::Shutdown;
                }
            },
            frame = ws_rx.next() => {
                let Some(frame_res) = frame else {
                    tracing::info!(agent = %ctx.agent_id, "codex WS: stream closed");
                    return LoopExit::TransportLost;
                };
                let Ok(msg) = frame_res else {
                    tracing::warn!(agent = %ctx.agent_id, "codex WS: recv error");
                    return LoopExit::TransportLost;
                };
                // Heartbeat: any inbound frame is activity.
                ctx.status_tx.send_modify(|r: &mut AgentRecord| {
                    r.last_activity = SystemTime::now();
                });
                let text = match msg {
                    // tungstenite 0.29: Text variant carries `Utf8Bytes`; convert to
                    // owned String to keep downstream signatures unchanged.
                    Message::Text(t) => t.to_string(),
                    Message::Binary(b) => String::from_utf8_lossy(&b).into_owned(),
                    Message::Close(_) => return LoopExit::TransportLost,
                    Message::Ping(_) | Message::Pong(_) | Message::Frame(_) => continue,
                };
                handle_inbound(&text, state, ctx, ws_tx).await;
            }
            _ = sleep_until_optional(deadline), if deadline.is_some() => {
                state.delta_buffer.flush_ctx(ctx).await;
            }
            _ = sleep_until_optional(mcp_wake), if mcp_wake.is_some() => {}
            _ = async {
                match state.mcp.as_mut() {
                    Some(barrier) => { let _ = barrier.changed().await; }
                    None => std::future::pending().await,
                }
            } => {}
            _ = rollout_tick.tick() => {
                check_codex_readiness(state, ctx);
                if let Some(worker) = state.rollout_tailer.as_mut() {
                    let identity = ctx.status_tx.borrow();
                    worker.try_request(super::tailer_worker::TailerOperation::Poll, identity.last_turn_epoch, identity.turn_epoch);
                }
            }
            completion = async {
                match state.readiness_job.as_mut() {
                    Some(job) => job.await,
                    None => std::future::pending().await,
                }
            } => {
                state.readiness_job.take();
                match completion {
                    Ok(result) => apply_codex_readiness(state, ctx, result),
                    Err(error) => tracing::warn!(agent = %ctx.agent_id, %error, "codex readiness job failed"),
                }
            }
            result = async {
                match state.rollout_tailer.as_mut() {
                    Some(worker) => worker.recv().await,
                    None => std::future::pending().await,
                }
            } => {
                if let Some(result) = result {
                    apply_rollout_result(ws_tx, state, ctx, result).await;
                } else {
                    state.rollout_tailer = None;
                }
            }
        }

        if let Err(exit) = service_startup_barrier(state, ctx).await {
            return exit;
        }
        // If the turn just ended, dispatch one queued input.
        if drain_pending_turn(ws_tx, state, ctx).await.is_err() {
            return LoopExit::TransportLost;
        }
    }
}

/// Thread resolution outcome. `active_turn_id` is populated only when a
/// `thread/resume` view shows an in-progress turn.
struct ResolvedThread {
    thread_id: String,
    rollout_path: Option<std::path::PathBuf>,
    replaces_session_id: Option<String>,
    active_turn_id: Option<String>,
    waiting_on_user_input: bool,
    deferred_user_input_requests: Vec<Value>,
}

fn require_fresh_catalog(ctx: &mut HttpProtocolCtx) {
    if let Some(barrier) = ctx.mcp_readiness.as_mut() {
        let now = tokio::time::Instant::now().into_std();
        barrier.observe(now);
        barrier.require_next_generation(now);
    }
    ctx.withhold_mcp_idle();
}

/// Initialize (required preface) then resolve/resume the thread.
#[cfg(test)]
async fn establish_session(
    ws_tx: &mut WsSink,
    ws_rx: &mut WsStream,
    ctx: &mut HttpProtocolCtx,
    cwd: &str,
    resume_target: Option<&str>,
    allow_provisional_fallback: bool,
) -> std::result::Result<ResolvedThread, CodexEstablishError> {
    establish_session_controlled(
        ws_tx,
        ws_rx,
        ctx,
        cwd,
        resume_target,
        allow_provisional_fallback,
        None,
    )
    .await
}

async fn establish_session_controlled(
    ws_tx: &mut WsSink,
    ws_rx: &mut WsStream,
    ctx: &mut HttpProtocolCtx,
    cwd: &str,
    resume_target: Option<&str>,
    allow_provisional_fallback: bool,
    mut control: Option<&mut EstablishControl>,
) -> std::result::Result<ResolvedThread, CodexEstablishError> {
    send_request(
        ws_tx,
        "init",
        "initialize",
        json!({
            "clientInfo": { "name": "unc-runtime", "version": env!("CARGO_PKG_VERSION") },
            "capabilities": { "experimentalApi": true },
        }),
    )
    .await
    .map_err(|e| format!("initialize send failed: {e}"))?;
    await_establish_response(ws_tx, ws_rx, ctx, "init", None, control.as_deref_mut())
        .await
        .map_err(|e| format!("initialize failed: {e}"))?;
    resolve_thread_controlled(
        ws_tx,
        ws_rx,
        ctx,
        cwd,
        resume_target,
        allow_provisional_fallback,
        control,
    )
    .await
}

/// Send `turn/start` and, on success, emit `InputSent` unless `report_input`
/// is false (a redelivery, reported when first taken in). On a transport send
/// failure the input is re-queued (front) so the reconnect path retries it,
/// and `Err` is returned to signal transport loss.
async fn start_turn(
    ws_tx: &mut WsSink,
    state: &mut CodexState,
    ctx: &HttpProtocolCtx,
    text: String,
    triggering_event_id: Option<String>,
    delivery_attempt_id: Option<String>,
    report_input: bool,
) -> std::result::Result<(), String> {
    // A fresh turn supersedes every wait episode: the resources the old turn was
    // waiting on can no longer be polled by it.
    state.wait_tracker.reset_all();
    match send_turn_start(ws_tx, state, &text, ctx.spawn_effort.as_deref()).await {
        Ok(()) => {
            // The dispatched turn's own Working, or its `turn/start` error,
            // supersedes a withheld Idle.
            state.idle_withheld = false;
            // Stashed here, consumed by the "turn/started" handler once the
            // app-server confirms the turn actually began — the delivery
            // proof rides on that transition, not on this send succeeding
            // (a send can succeed and the turn still never start).
            state.in_flight_delivery_id = delivery_attempt_id;
            if !report_input {
                state.in_flight_replay = Some((text, triggering_event_id));
                return Ok(());
            }
            let _ = ctx
                .signal_tx
                .send(Signal::InputSent {
                    agent_id: ctx.agent_id.clone(),
                    execution_generation: ctx.execution_generation,
                    spawn_incarnation_id: crate::engine::signal_identity(&ctx.status_tx).0,
                    turn_epoch: Some(crate::engine::signal_identity(&ctx.status_tx).1),
                    text,
                    timestamp: SystemTime::now(),
                    triggering_event_id,
                })
                .await;
            Ok(())
        }
        Err(error) => {
            tracing::warn!(
                agent = %ctx.agent_id, %error,
                "codex turn/start send failed; re-queued for retry after reconnect"
            );
            if report_input {
                state
                    .pending_inputs
                    .push_front((text, triggering_event_id, delivery_attempt_id));
            } else {
                state.redeliveries.push_front((text, triggering_event_id));
            }
            Err(error)
        }
    }
}

/// A newly received input releases auth admission and joins the input FIFO.
/// The failed turn retains dispatch ownership through terminal cleanup.
async fn admit_input(
    ws_tx: &mut WsSink,
    state: &mut CodexState,
    ctx: &mut HttpProtocolCtx,
    input: (String, Option<String>, Option<String>),
) -> std::result::Result<(), String> {
    state.auth_hold = false;
    ctx.push_pending_delivery(input.2.clone());
    if can_start_input_turn(state)
        && state.pending_inputs.is_empty()
        && state.redeliveries.is_empty()
        && !state.pending_compact
    {
        start_turn(ws_tx, state, ctx, input.0, input.1, input.2, true).await?;
    } else if can_steer_input(state) {
        steer_input(ws_tx, state, input).await?;
    } else {
        state.pending_inputs.push_back(input);
    }
    Ok(())
}

/// Whether a new turn may be dispatched right now.
///
/// Active turns, start/compact transitions and unanswered ordinary steers own
/// the dispatch window. A completed turn can still have a steer awaiting proof.
fn can_start_turn(state: &CodexState) -> bool {
    !state.auth_hold
        && state.active_turn_id.is_none()
        && !state.turn_starting
        && !state.compact_starting
        && !has_pending_steer(state)
}

fn has_pending_steer(state: &CodexState) -> bool {
    state
        .pending_requests
        .values()
        .any(|kind| matches!(kind, ReqKind::InputSteer { .. }))
}

/// Whether an input may start a new turn: the dispatch window is free and the
/// required MCP tools are callable. Compaction needs no tools and uses
/// [`can_start_turn`] alone.
fn can_start_input_turn(state: &CodexState) -> bool {
    can_start_turn(state) && tools_ready(state)
}

/// Steering hands the input to the running turn, which consumes it, so it is
/// held to the same required-MCP gate as a fresh turn.
fn can_steer_input(state: &CodexState) -> bool {
    tools_ready(state)
        && !state.auth_hold
        && !state.active_terminal_failure()
        && state.active_turn_id.is_some()
        && !state.turn_starting
        && !state.compact_starting
        && !state.pending_compact
        && state.pending_inputs.is_empty()
        && state.redeliveries.is_empty()
        && !has_pending_steer(state)
}

async fn steer_input(
    sink: &mut WsSink,
    state: &mut CodexState,
    input: (String, Option<String>, Option<String>),
) -> std::result::Result<(), String> {
    let turn = IssuingTurn {
        thread_id: state.thread_id.clone(),
        turn_id: state
            .active_turn_id
            .clone()
            .expect("steer requires an active turn"),
    };
    let id = next_req_id(state);
    let params = json!({
        "threadId": turn.thread_id,
        "expectedTurnId": turn.turn_id,
        "input": [{"type": "text", "text": input.0, "textElements": []}],
    });
    if let Err(error) = send_request(sink, &id, "turn/steer", params).await {
        state.pending_inputs.push_front(input);
        return Err(error);
    }
    state.steered_inputs.push(SteeredInput {
        req_id: id.clone(),
        turn: turn.clone(),
        text: input.0.clone(),
        triggering_event_id: input.1.clone(),
        delivery_attempt_id: input.2.clone(),
        rpc_pending: true,
        recorded_item: None,
        turn_end: None,
    });
    state
        .pending_requests
        .insert(id, ReqKind::InputSteer { turn, input });
    Ok(())
}

/// Recover the single unanswered ordinary steer before discarding connection-local requests.
/// A steer the turn already took in stays tracked instead of being re-queued.
/// A redelivered input is in its new turn's history, but stays owed until that
/// turn answers it: tracked like a steer the turn has taken in, so another
/// interrupt before model output redelivers it again.
fn adopt_in_flight_replay(state: &mut CodexState) {
    let Some(turn_id) = state.active_turn_id.clone() else {
        return;
    };
    let Some((text, triggering_event_id)) = state.in_flight_replay.take() else {
        return;
    };
    state.steered_inputs.push(SteeredInput {
        req_id: String::new(),
        turn: IssuingTurn {
            thread_id: state.thread_id.clone(),
            turn_id: turn_id.clone(),
        },
        text,
        triggering_event_id,
        delivery_attempt_id: None,
        rpc_pending: false,
        recorded_item: Some(format!("redelivery:{turn_id}")),
        turn_end: None,
    });
}

/// Drop the dead connection's requests. The redelivery's `turn/start` went out
/// on it and runs as the resumed active turn, if any. The pending steer's RPC
/// will never answer, so steers whose turn already ended settle now. Returns
/// the delivery ids that settlement attributed.
async fn recover_connection_requests(state: &mut CodexState, ctx: &HttpProtocolCtx) -> Vec<String> {
    adopt_in_flight_replay(state);
    state.in_flight_replay = None;
    recover_pending_steer(state);
    state.pending_requests.clear();
    settle_ended_steers(state, ctx).await
}

fn recover_pending_steer(state: &mut CodexState) {
    let id = state
        .pending_requests
        .iter()
        .find_map(|(id, kind)| matches!(kind, ReqKind::InputSteer { .. }).then(|| id.clone()));
    if let Some(id) = id {
        if let Some(ReqKind::InputSteer { input, .. }) = state.pending_requests.remove(&id) {
            if !settle_steer_response(state, &id, false) {
                state.pending_inputs.push_front(input);
            }
        }
    }
}

/// Clears the RPC-pending mark of steer `req_id`. A steer taken in by the
/// turn always stays tracked; an unrecorded one stays only when `accepted`.
/// Returns whether the entry remains tracked.
fn settle_steer_response(state: &mut CodexState, req_id: &str, accepted: bool) -> bool {
    let Some(index) = state
        .steered_inputs
        .iter()
        .position(|entry| entry.req_id == req_id)
    else {
        return false;
    };
    let entry = &mut state.steered_inputs[index];
    entry.rpc_pending = false;
    if accepted || entry.recorded_item.is_some() {
        return true;
    }
    state.steered_inputs.remove(index);
    false
}

/// Emit `InputSent` and record the delivery started for a steer the provider
/// has taken in. The caller sends the tagged state proof.
async fn report_steer_intake(ctx: &HttpProtocolCtx, entry: &SteeredInput) {
    let (spawn_incarnation_id, turn_epoch) = crate::engine::signal_identity(&ctx.status_tx);
    let _ = ctx
        .signal_tx
        .send(Signal::InputSent {
            agent_id: ctx.agent_id.clone(),
            execution_generation: ctx.execution_generation,
            spawn_incarnation_id,
            turn_epoch: Some(turn_epoch),
            text: entry.text.clone(),
            timestamp: SystemTime::now(),
            triggering_event_id: entry.triggering_event_id.clone(),
        })
        .await;
    ctx.resolve_delivery_started(entry.delivery_attempt_id.clone());
}

/// Text of a `userMessage` item, as handed to `turn/steer`.
fn user_message_text(item: &Value) -> String {
    item.get("content")
        .and_then(Value::as_array)
        .map(|parts| {
            parts
                .iter()
                .filter(|part| part.get("type").and_then(Value::as_str) == Some("text"))
                .filter_map(|part| part.get("text").and_then(Value::as_str))
                .collect::<Vec<_>>()
                .join("\n")
        })
        .unwrap_or_default()
}

/// A parent `userMessage` item takes the oldest matching unrecorded steer of
/// its turn into history: that is the delivery, so report it now.
async fn record_steer_intake(
    state: &mut CodexState,
    ctx: &HttpProtocolCtx,
    turn: &IssuingTurn,
    item: &Value,
) {
    let Some(item_id) = item.get("id").and_then(Value::as_str) else {
        return;
    };
    if state
        .steered_inputs
        .iter()
        .any(|entry| entry.recorded_item.as_deref() == Some(item_id))
    {
        return;
    }
    let text = user_message_text(item);
    let Some(index) = state.steered_inputs.iter().position(|entry| {
        entry.recorded_item.is_none()
            && entry.turn_end.is_none()
            && &entry.turn == turn
            && entry.text.trim() == text.trim()
    }) else {
        return;
    };
    state.steered_inputs[index].recorded_item = Some(item_id.to_string());
    let entry = &state.steered_inputs[index];
    report_steer_intake(ctx, entry).await;
    if let Some(delivery_attempt_id) = entry.delivery_attempt_id.clone() {
        let current_state = ctx.status_tx.borrow().state.clone();
        emit_state_with_delivery(ctx, current_state, Some(delivery_attempt_id)).await;
    }
}

/// Tagged proofs for steers reported outside an Idle transition keep the
/// current state and epoch.
async fn emit_current_state_proofs(ctx: &HttpProtocolCtx, delivery_attempt_ids: Vec<String>) {
    for delivery_attempt_id in delivery_attempt_ids {
        let current_state = ctx.status_tx.borrow().state.clone();
        emit_state_with_delivery(ctx, current_state, Some(delivery_attempt_id)).await;
    }
}

/// Model output in `turn` answers every steer that turn has taken in.
fn answer_recorded_steers(state: &mut CodexState, turn: &IssuingTurn) {
    state
        .steered_inputs
        .retain(|entry| !(entry.recorded_item.is_some() && &entry.turn == turn));
}

/// `turn/completed` marks every open steer with how its turn ended, then
/// settles them. Returns the delivery ids attributed at a natural finish.
async fn end_steered_turn(
    state: &mut CodexState,
    ctx: &HttpProtocolCtx,
    turn: Option<&IssuingTurn>,
    end: SteerTurnEnd,
) -> Vec<String> {
    for entry in state
        .steered_inputs
        .iter_mut()
        .filter(|entry| entry.turn_end.is_none())
    {
        // A steer of a turn whose completion was never observed is settled as
        // a natural finish.
        entry.turn_end = Some(if turn.is_none_or(|turn| turn == &entry.turn) {
            end
        } else {
            SteerTurnEnd::Finished
        });
    }
    settle_ended_steers(state, ctx).await
}

/// Settle every steer whose turn has ended, once no steer RPC is outstanding
/// (keeps FIFO order with the pending one). An interrupted turn's unanswered
/// steers restart: never taken in → the original tagged input, ahead of
/// `pending_inputs`; taken in → an untagged redelivery. A finished turn
/// records leftover input itself, so an unrecorded accepted steer is reported
/// now. Returns the delivery ids so reported.
async fn settle_ended_steers(state: &mut CodexState, ctx: &HttpProtocolCtx) -> Vec<String> {
    if state
        .steered_inputs
        .iter()
        .any(|entry| entry.turn_end.is_some() && entry.rpc_pending)
    {
        return Vec::new();
    }
    let (ended, open): (Vec<_>, Vec<_>) = std::mem::take(&mut state.steered_inputs)
        .into_iter()
        .partition(|entry| entry.turn_end.is_some());
    state.steered_inputs = open;
    let mut requeue = Vec::new();
    let mut attributed = Vec::new();
    for entry in ended {
        match (entry.turn_end, entry.recorded_item.is_some()) {
            (Some(SteerTurnEnd::Interrupted), true) => {
                tracing::info!(agent = %ctx.agent_id, "codex steer unanswered by interrupted turn; redelivering");
                state
                    .redeliveries
                    .push_back((entry.text, entry.triggering_event_id));
            }
            (Some(SteerTurnEnd::Interrupted), false) => {
                tracing::info!(agent = %ctx.agent_id, "codex steer not taken in by interrupted turn; re-queued");
                requeue.push((
                    entry.text,
                    entry.triggering_event_id,
                    entry.delivery_attempt_id,
                ));
            }
            (_, false) => {
                report_steer_intake(ctx, &entry).await;
                attributed.extend(entry.delivery_attempt_id);
            }
            (_, true) => {}
        }
    }
    for input in requeue.into_iter().rev() {
        state.pending_inputs.push_front(input);
    }
    attributed
}

/// Send `thread/compact/start` and record the request so its response is
/// correlated rather than read as an untracked rpc error.
async fn send_thread_compact(
    ws_tx: &mut WsSink,
    state: &mut CodexState,
    reply: Option<tokio::sync::oneshot::Sender<std::result::Result<CompactResult, String>>>,
) -> std::result::Result<(), String> {
    let id = next_req_id(state);
    let thread_id = state.thread_id.clone();
    if let Err(error) = send_request(
        ws_tx,
        &id,
        "thread/compact/start",
        json!({ "threadId": thread_id }),
    )
    .await
    {
        if let Some(reply) = reply {
            let _ = reply.send(Err(error.clone()));
        }
        return Err(error);
    }
    // Answered on SEND, deliberately. `Applied` means "the agent has been told
    // to compact" — the same thing it means on the PTY path, where typing the
    // slash command is the whole action. Waiting for the app-server's response
    // instead would hold the control plane's 30s command ack open for however
    // long the compaction itself takes.
    if let Some(reply) = reply {
        let _ = reply.send(Ok(CompactResult::Applied));
    }
    state.compact_starting = true;
    state.pending_requests.insert(id, ReqKind::Compact);
    Ok(())
}

/// Drain a queued compaction, then a queued input, into a new turn when idle
/// (and not already starting one). Compaction goes first: it exists to make room
/// for the very message queued behind it. Returns `Err` on a transport send
/// failure.
async fn drain_pending_turn(
    ws_tx: &mut WsSink,
    state: &mut CodexState,
    ctx: &mut HttpProtocolCtx,
) -> std::result::Result<(), String> {
    ctx.drain_pending_cancellations(&mut state.pending_inputs, &mut state.buffered_commands)
        .await;
    // The owed input left without starting a turn: the withheld Idle stands.
    // Retained commands go through the session loop first, as for dispatch: a
    // send buffered behind a cancellation replaces the cancelled input.
    if state.idle_withheld
        && state.buffered_commands.is_empty()
        && !next_turn_owed(state)
        && !state.pending_compact
        && can_start_turn(state)
        && tools_ready(state)
    {
        state.idle_withheld = false;
        emit_state(ctx, AgentState::Idle).await;
    }
    // Process retained commands through the session loop before sending a turn.
    if !state.buffered_commands.is_empty() || !can_start_turn(state) {
        return Ok(());
    }
    if state.pending_compact {
        state.pending_compact = false;
        send_thread_compact(ws_tx, state, None).await?;
        return Ok(());
    }
    if !tools_ready(state) {
        return Ok(());
    }
    if let Some((text, triggering_event_id)) = state.redeliveries.pop_front() {
        start_turn(ws_tx, state, ctx, text, triggering_event_id, None, false).await?;
        return Ok(());
    }
    if let Some((text, triggering_event_id, delivery_attempt_id)) = state.pending_inputs.pop_front()
    {
        start_turn(
            ws_tx,
            state,
            ctx,
            text,
            triggering_event_id,
            delivery_attempt_id,
            true,
        )
        .await?;
    }
    Ok(())
}

/// Send `turn/interrupt` and record the request so its (possibly-error)
/// response is treated as benign rather than a terminal failure.
async fn send_turn_interrupt(
    ws_tx: &mut WsSink,
    state: &mut CodexState,
    thread_id: &str,
    turn_id: &str,
    turn_epoch: Option<u64>,
    reply: Option<tokio::sync::oneshot::Sender<std::result::Result<InterruptResult, String>>>,
) -> std::result::Result<
    (),
    (
        String,
        Option<tokio::sync::oneshot::Sender<std::result::Result<InterruptResult, String>>>,
    ),
> {
    let id = next_req_id(state);
    if let Err(error) = send_request(
        ws_tx,
        &id,
        "turn/interrupt",
        json!({ "threadId": thread_id, "turnId": turn_id }),
    )
    .await
    {
        return Err((error, reply));
    }
    state
        .pending_requests
        .insert(id, ReqKind::TurnInterrupt { turn_epoch, reply });
    Ok(())
}

fn epoch_for_exact_active_turn(
    state: &CodexState,
    ctx: &HttpProtocolCtx,
    thread_id: &str,
    turn_id: &str,
) -> Option<u64> {
    (state.thread_id == thread_id && state.active_turn_id.as_deref() == Some(turn_id))
        .then(|| ctx.status_tx.borrow().turn_epoch)
        .flatten()
}

fn native_wait_steer_params(turn: &IssuingTurn) -> Value {
    json!({
        "threadId": turn.thread_id,
        "expectedTurnId": turn.turn_id,
        "input": [{
            "type": "text",
            "text": NATIVE_WAIT_CORRECTION,
            "textElements": [],
        }],
    })
}

async fn apply_native_wait_decision(
    sink: &mut WsSink,
    state: &mut CodexState,
    ctx: &HttpProtocolCtx,
    turn: IssuingTurn,
    decision: WaitDecision,
) {
    if state.failure_for(&turn).is_some() {
        return;
    }
    match decision {
        WaitDecision::Continue => {}
        WaitDecision::Steer => {
            let id = next_req_id(state);
            let params = native_wait_steer_params(&turn);
            match send_request(sink, &id, "turn/steer", params).await {
                Ok(()) => {
                    tracing::warn!(
                        agent = %ctx.agent_id,
                        thread_id = %turn.thread_id,
                        turn_id = %turn.turn_id,
                        "codex native wait repeated after terminal evidence; steered exact turn"
                    );
                    state.pending_requests.insert(
                        id,
                        ReqKind::WaitSteer {
                            thread_id: turn.thread_id,
                            turn_id: turn.turn_id,
                        },
                    );
                }
                Err(error) => {
                    tracing::warn!(agent = %ctx.agent_id, %error, "codex native wait steer send failed; interrupting exact turn");
                    let epoch =
                        epoch_for_exact_active_turn(state, ctx, &turn.thread_id, &turn.turn_id);
                    let _ = send_turn_interrupt(
                        sink,
                        state,
                        &turn.thread_id,
                        &turn.turn_id,
                        epoch,
                        None,
                    )
                    .await;
                }
            }
        }
        WaitDecision::Interrupt => {
            tracing::warn!(
                agent = %ctx.agent_id,
                thread_id = %turn.thread_id,
                turn_id = %turn.turn_id,
                "codex native wait ignored correction; interrupting exact turn"
            );
            let epoch = epoch_for_exact_active_turn(state, ctx, &turn.thread_id, &turn.turn_id);
            let _ =
                send_turn_interrupt(sink, state, &turn.thread_id, &turn.turn_id, epoch, None).await;
        }
    }
}

/// The `ContextLength` payload a changed compaction count owes the control
/// plane, or `None` when the count has not moved.
///
/// Carries the last known occupancy rather than inventing one, and zeros before
/// any is known — which the control plane reads as "window unknown" and never
/// renders as a context reading.
fn context_frame_for_count(
    last: Option<(u64, u64, u32)>,
    compactions: u32,
) -> Option<(u64, u64, u32)> {
    if compactions == last.map(|(_, _, count)| count).unwrap_or(0) {
        return None;
    }
    let (used, max) = last.map(|(used, max, _)| (used, max)).unwrap_or((0, 0));
    Some((used, max, compactions))
}

/// Compactions the rollout tailer has counted, zero before one is attached.
fn rollout_compactions(state: &CodexState) -> u32 {
    state.rollout_compactions
}

async fn apply_rollout_result(
    sink: &mut WsSink,
    state: &mut CodexState,
    ctx: &HttpProtocolCtx,
    result: super::tailer_worker::TailerResult<super::codex_rollout::RolloutSnapshot>,
) {
    state.rollout_compactions = result.output.compactions;
    let current = {
        let identity = ctx.status_tx.borrow();
        result.is_current(identity.last_turn_epoch) && result.turn_epoch == identity.turn_epoch
    };
    let items = match result.output.items {
        Ok(items) if current => items,
        Ok(_) => Vec::new(),
        Err(error) => {
            tracing::warn!(agent = %ctx.agent_id, %error, "codex rollout read failed; native wait correction failing open");
            return;
        }
    };
    let mut actions = Vec::new();
    for item in items {
        match item {
            TailerItem::Json(value) => actions.extend(state.wait_tracker.observe_rollout(&value)),
            TailerItem::ParserDrift { error, .. } => tracing::warn!(
                agent = %ctx.agent_id,
                %error,
                "codex rollout parser drift; native wait correction failing open"
            ),
        }
    }
    for (turn, decision) in actions {
        apply_native_wait_decision(sink, state, ctx, turn, decision).await;
    }
    // The count lives on this poll while emission lives on
    // `thread/tokenUsage/updated`, so a compaction between two token updates
    // would otherwise sit unshipped.
    let Some((used, max, compactions)) =
        context_frame_for_count(state.last_context, rollout_compactions(state))
    else {
        return;
    };
    {
        state.last_context = Some((used, max, compactions));
        let _ = ctx
            .signal_tx
            .send(Signal::ContextLength {
                agent_id: ctx.agent_id.clone(),
                execution_generation: ctx.execution_generation,
                spawn_incarnation_id: crate::engine::signal_identity(&ctx.status_tx).0,
                turn_epoch: Some(result.turn_epoch.unwrap_or(result.generation)),
                tokens_used: used,
                tokens_max: max,
                compactions: Some(compactions),
            })
            .await;
    }
}

fn codex_rollout_relative(
    ctx: &HttpProtocolCtx,
    path: &std::path::Path,
) -> std::result::Result<String, String> {
    let root = ctx
        .codex_root
        .as_ref()
        .ok_or_else(|| "default Codex home is not pinned".to_owned())?;
    let relative = path
        .strip_prefix(root.path())
        .or_else(|_| path.strip_prefix(root.descriptor_path()))
        .map_err(|_| "codex rollout path is outside the default Codex home".to_owned())?;
    if relative.components().count() == 0
        || relative
            .components()
            .any(|part| !matches!(part, std::path::Component::Normal(_)))
    {
        return Err("codex rollout path is not a confined regular-file candidate".into());
    }
    relative
        .to_str()
        .map(str::to_owned)
        .ok_or_else(|| "codex rollout path is not UTF-8".to_owned())
}

/// Readiness is independent from transcript tailing. In particular, an absent
/// file means the tailer cannot open yet, but it must not prevent the durable
/// promotion that makes the next resume strict.
struct CodexReadinessResult {
    thread_id: String,
    path: Option<std::path::PathBuf>,
    materialized: bool,
    tailer: Option<std::io::Result<(super::tailer_worker::TailerWorker<CodexRolloutTailer>, u32)>>,
}

fn check_codex_readiness(state: &mut CodexState, ctx: &HttpProtocolCtx) {
    if state.readiness_job.is_some() {
        return;
    }
    let readiness = state
        .session_candidate
        .clone()
        .filter(|candidate| !candidate.materialized)
        .zip(ctx.codex_root.clone())
        .zip(ctx.signal_tx.durable_store());
    let path = state
        .rollout_path
        .clone()
        .filter(|_| state.rollout_tailer.is_none());
    if readiness.is_none() && path.is_none() {
        return;
    }
    let thread_id = state.thread_id.clone();
    let cold_resume = state.rollout_cold_resume;
    let sender = ctx.signal_tx.clone();
    let agent_id = ctx.agent_id.clone();
    #[cfg(test)]
    let started = state.readiness_started.take();
    state.readiness_job = Some(tokio::spawn(tracing::Instrument::instrument(
        async move {
            #[cfg(test)]
            if let Some(started) = started {
                let _ = started.send(());
            }
            let mut materialized = false;
            if let Some(((candidate, root), store)) = readiness {
                match store
                    .codex_candidate_readiness(candidate.clone(), root)
                    .await
                {
                    crate::ws_client::CodexCandidateReadiness::Materialized => {
                        let readiness = async {
                            sender
                                .record_session_resumable(&agent_id, &candidate.session_id)
                                .await?;
                            sender.promote_codex_candidate(candidate).await
                        };
                        match readiness.await {
                            Ok(_) => materialized = true,
                            Err(error) => {
                                tracing::error!(agent = %agent_id, %error, "codex readiness persistence failed")
                            }
                        }
                    }
                    crate::ws_client::CodexCandidateReadiness::NotFound => {}
                    crate::ws_client::CodexCandidateReadiness::Invalid => {
                        tracing::warn!(agent = %agent_id, "codex rollout candidate failed closed")
                    }
                }
            }
            let tailer = match path.as_ref() {
                Some(path) => {
                    Some(CodexRolloutTailer::open_worker(path.clone(), cold_resume).await)
                }
                None => None,
            };
            CodexReadinessResult {
                thread_id,
                path,
                materialized,
                tailer,
            }
        },
        tracing::Span::current(),
    )));
}

fn apply_codex_readiness(
    state: &mut CodexState,
    ctx: &HttpProtocolCtx,
    result: CodexReadinessResult,
) {
    if result.thread_id != state.thread_id {
        return;
    }
    if result.materialized {
        if let Some(candidate) = state.session_candidate.as_mut() {
            candidate.materialized = true;
        }
    }
    if result.path != state.rollout_path || state.rollout_tailer.is_some() {
        return;
    }
    state.rollout_cold_resume = true;
    match result.tailer {
        Some(Ok((tailer, count))) => {
            state.rollout_tailer = Some(tailer);
            state.rollout_compactions = count;
        }
        Some(Err(error)) if error.kind() == std::io::ErrorKind::NotFound => {}
        Some(Err(error)) => {
            tracing::warn!(agent = %ctx.agent_id, %error, "codex rollout tailer open failed")
        }
        None => {}
    }
}

fn cancel_codex_readiness(state: &mut CodexState) {
    if let Some(job) = state.readiness_job.take() {
        job.abort();
    }
}

/// Request a fresh account rate-limit snapshot (usage refresh while idle).
async fn send_rate_limits_read(
    ws_tx: &mut WsSink,
    state: &mut CodexState,
) -> std::result::Result<(), String> {
    let id = next_req_id(state);
    send_request(ws_tx, &id, "account/rateLimits/read", Value::Null).await?;
    state.pending_requests.insert(id, ReqKind::RateLimitsRead);
    Ok(())
}

/// On an idle transition, refresh usage at most once per
/// `USAGE_REFRESH_MIN_INTERVAL` (Codex only pushes `account/rateLimits/updated`
/// while actively working, so an idle agent would otherwise show stale usage).
async fn maybe_refresh_usage(ws_tx: &mut WsSink, state: &mut CodexState) {
    let due = state
        .last_usage_refresh_at
        .is_none_or(|t| t.elapsed() >= USAGE_REFRESH_MIN_INTERVAL);
    if !due {
        return;
    }
    state.last_usage_refresh_at = Some(Instant::now());
    if let Err(e) = send_rate_limits_read(ws_tx, state).await {
        tracing::debug!("codex rateLimits/read send failed: {e}");
    }
}

/// Bounded reconnect backoff. Exhaustion reports Network unless an existing
/// AuthFailure already owns the error; exhaustion reuses that published failure.
async fn reconnect_backoff(attempts: &mut u32, ctx: &HttpProtocolCtx) -> bool {
    *attempts += 1;
    if *attempts > MAX_RECONNECT_ATTEMPTS {
        let held_auth = match &ctx.status_tx.borrow().state {
            AgentState::Errored(error) if error.kind == AgentErrorKind::AuthFailure => {
                Some(error.clone())
            }
            _ => None,
        };
        if let Some(error) = held_auth {
            ctx.fail_protocol(error);
        } else {
            ctx.mark_protocol_failed();
            emit_state(
                ctx,
                AgentState::Errored(AgentError::kind_only(AgentErrorKind::Network)),
            )
            .await;
        }
        tracing::warn!(
            agent = %ctx.agent_id,
            "codex WS reconnect gave up after {MAX_RECONNECT_ATTEMPTS} attempts"
        );
        return false;
    }
    let shift = (*attempts - 1).min(5);
    let backoff = RECONNECT_BASE
        .saturating_mul(1u32 << shift)
        .min(RECONNECT_MAX);
    tokio::time::sleep(backoff).await;
    true
}

/// Kind of an in-flight outbound JSON-RPC request, so its response (matched by
/// id in `handle_inbound`) can be interpreted correctly instead of blindly
/// treating every error response as a terminal agent failure.
#[derive(Debug)]
enum ReqKind {
    /// `turn/start` — a success response carries the authoritative `turn.id`;
    /// an error response is a genuine turn failure → `Errored`.
    TurnStart,
    /// Ordinary inbound input, owned until the exact-turn steer response settles.
    InputSteer {
        turn: IssuingTurn,
        input: (String, Option<String>, Option<String>),
    },
    /// `turn/interrupt` — an error response is benign (e.g. the turn already
    /// ended: "no active turn to interrupt") and must NOT flip to `Errored`.
    TurnInterrupt {
        turn_epoch: Option<u64>,
        reply: Option<tokio::sync::oneshot::Sender<std::result::Result<InterruptResult, String>>>,
    },
    /// `thread/compact/start` — tracked only so an error response is logged as a
    /// failed compaction instead of an untracked rpc error. The requester is
    /// answered when the request goes OUT, not here: how long the app-server
    /// takes to finish compacting is not something the control plane's command
    /// ack should be held open for.
    Compact,
    /// `account/rateLimits/read` — a success response refreshes usage.
    RateLimitsRead,
    /// Native-wait correction. A rejected exact-turn steer escalates directly
    /// to an interrupt of that same turn.
    WaitSteer { thread_id: String, turn_id: String },
}

/// Bounded terminal evidence survives turn rollover and WebSocket reconnects.
const TERMINAL_TURN_HISTORY: usize = 64;

/// How the turn an ordinary steer was handed to ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SteerTurnEnd {
    Interrupted,
    Finished,
}

/// An ordinary input steered into a running turn, tracked until the turn
/// either answers it or ends. Codex drains a steer into the turn as a parent
/// `userMessage` item; that intake, not the RPC response, is the delivery.
#[derive(Debug)]
struct SteeredInput {
    req_id: String,
    turn: IssuingTurn,
    text: String,
    triggering_event_id: Option<String>,
    delivery_attempt_id: Option<String>,
    /// The `turn/steer` response has not arrived yet.
    rpc_pending: bool,
    /// The `userMessage` item that took this input into the turn.
    recorded_item: Option<String>,
    /// Set by `turn/completed`; the entry settles once no steer RPC is pending.
    turn_end: Option<SteerTurnEnd>,
}

/// Per-run mutable state for the protocol loop.
struct CodexState {
    thread_id: String,
    /// Provider-owned rollout path returned by thread start/resume/fork.
    rollout_path: Option<std::path::PathBuf>,
    rollout_tailer: Option<super::tailer_worker::TailerWorker<CodexRolloutTailer>>,
    rollout_compactions: u32,
    rollout_cold_resume: bool,
    readiness_job: Option<tokio::task::JoinHandle<CodexReadinessResult>>,
    #[cfg(test)]
    readiness_started: Option<tokio::sync::oneshot::Sender<()>>,
    session_candidate: Option<crate::ws_client::CodexSessionCandidate>,
    wait_tracker: NativeWaitTracker,
    active_turn_id: Option<String>,
    /// Holds automatic dispatch until another inbound Input explicitly retries.
    auth_hold: bool,
    reported_turn_failures: VecDeque<IssuingTurn>,
    completed_turns: VecDeque<IssuingTurn>,
    /// True between sending `turn/start` and observing its response /
    /// `turn/started`. Gates new turn dispatch so a second input in that window
    /// is queued (never steered into the running turn or double-started).
    turn_starting: bool,
    /// Item ids of the active turn that are between `item/started` and
    /// `item/completed`, mapped to their label (see [`item_label`]) so a turn
    /// that ends with items still open can name them. Scoped to one turn:
    /// [`retire_open_items`] reports what is left once and clears it, because
    /// the stale-turn guard drops the later frames of a turn remembered as
    /// finished, so a leftover entry could never close and would be
    /// re-reported at every later turn end.
    active_items: HashMap<String, String>,
    /// The subset of `active_items` that produced a `WorkingActivity`, in start
    /// order. The last entry is what the UI is currently showing.
    ///
    /// Exists because `item/completed` used to emit nothing: a tool item would
    /// finish, a long `reasoning` item would follow (deliberately classified as
    /// `None`, see [`classify_item_activity`]), and the finished tool label
    /// stayed on screen until the next classified item or `turn/completed`.
    /// Harmless while the label was static; with an elapsed counter beside it
    /// the UI claims a completed edit has been running for minutes. Completion
    /// now restores the previous still-open activity, or clears to
    /// `Working(None)` when this was the last one.
    active_activities: Vec<(String, WorkingActivity)>,
    /// When the active turn started, for turn-duration logging.
    turn_started_at: Option<Instant>,
    /// Codex item_id (UUID string) → unc response_id (u64). Lives for one
    /// turn: the turn's finalized payload is reconciled under these ids before
    /// [`retire_open_items`] clears them.
    item_to_response_id: HashMap<String, u64>,
    next_response_id: u64,
    delta_buffer: CodexDeltaBuffer,
    /// (text, triggering_event_id, delivery_attempt_id) queued while a turn
    /// is active/starting.
    pending_inputs: VecDeque<(String, Option<String>, Option<String>)>,
    /// Steers handed to the active turn and not yet answered by model output.
    steered_inputs: Vec<SteeredInput>,
    /// (text, triggering_event_id) taken into an interrupted turn before any
    /// model output. Already reported, so each restarts as an untagged turn
    /// ahead of `pending_inputs`.
    redeliveries: VecDeque<(String, Option<String>)>,
    /// An Idle the provider reached while [`next_turn_owed`] held, kept off the
    /// wire because the owed input starts the next turn right away. Retired
    /// when that input is dispatched or a turn starts; published by
    /// `drain_pending_turn` once the owed input left without starting one.
    idle_withheld: bool,
    /// Commands retained in arrival order while pre-dispatch cancellation runs.
    buffered_commands: VecDeque<SupervisorMsg>,
    /// Delivery-attempt id of the turn currently being started — stashed by
    /// `start_turn` on send, taken by the "turn/started" handler once the
    /// app-server confirms the turn actually began. That confirmation, not
    /// the send, is codex's `Start` proof.
    in_flight_delivery_id: Option<String>,
    /// A redelivery `start_turn` sent, until its turn id is known and it is
    /// tracked in `steered_inputs` as input that turn has taken in.
    in_flight_replay: Option<(String, Option<String>)>,
    /// A compaction requested while a turn was active/starting. Drained ahead of
    /// `pending_inputs` so the next queued message runs against the compacted
    /// history rather than the one that ran out of room.
    pending_compact: bool,
    /// True between sending `thread/compact/start` and seeing the compaction's
    /// `turn/started`. This window needs its own flag because the app-server
    /// answers the request with `{}` the moment it submits `Op::Compact`, long
    /// before the turn opens — so the response cannot be the all-clear. Anything
    /// dispatched in the gap would land in `Session::spawn_task`, whose first
    /// act is `abort_all_tasks(Replaced)`: the user's message would silently
    /// kill the compaction it was queued behind.
    compact_starting: bool,
    /// Monotonic id for outbound requests.
    req_counter: u64,
    /// In-flight outbound requests whose responses we correlate by id.
    pending_requests: HashMap<String, ReqKind>,
    /// In-flight app-server `item/tool/requestUserInput` request.
    pending_user_input: Option<PendingUserInput>,
    /// Reconnect-safe UI representation of the question. Kept separately from
    /// `pending_user_input` because that request id dies with its WS connection.
    pending_question_ui: Option<Vec<UserQuestion>>,
    /// Number of retry notifications seen in the active turn.
    retry_attempt: u32,
    /// Initial prompt for each spawned Codex subagent thread.
    subagent_prompts: HashMap<String, String>,
    /// Subagent thread id → `agentPath` (e.g. `/root/plan_validation`), learned
    /// from the parent's `subAgentActivity` items. Names the child when it
    /// finished without producing text.
    subagent_paths: HashMap<String, String>,
    /// Subagent thread id → the final `agentMessage` text of its current turn,
    /// i.e. the result `wait_agent` hands back to the parent.
    subagent_last_text: HashMap<String, String>,
    /// Child threads we have seen at least one frame from. Such a child is
    /// reported from its own `turn/completed`, so the `collabAgentToolCall`
    /// fallback must not report it a second time.
    child_threads_seen: HashSet<String>,
    /// `thread\0turn` keys already surfaced through `Signal::SubagentMessage`.
    emitted_subagent_turns: HashSet<String>,
    /// `item\0thread` keys already surfaced by the `collabAgentToolCall` path.
    emitted_subagents: HashSet<String>,
    /// Child responses already represented by `SubagentMessage`; suppress the
    /// app-server's duplicate root `agentMessage` so UI attribution stays child.
    emitted_subagent_responses: HashSet<String>,
    /// Agent-message item ids already finalized in the active turn.
    emitted_agent_messages: HashSet<String>,
    /// Last non-null rate-limit windows; update notifications are sparse.
    rate_limit_primary: Option<UsageWindow>,
    rate_limit_secondary: Option<UsageWindow>,
    /// Identity of the last emitted `CodexUsageReport`, `(primary, secondary)`.
    /// `None` until the first report, so that one always goes out. Codex
    /// recomputes `resetsAt` per response, so it drifts by seconds between
    /// otherwise identical reports and the key floors it to the minute — the
    /// granularity `formatReset` in the sidebar tooltip renders.
    last_usage_key: Option<(Option<UsageKey>, Option<UsageKey>)>,
    /// Last emitted `TokenUsage` time (throttle) and last cumulative usage seen
    /// (force-flushed on the turn boundary so the final figure is never lost).
    last_token_emit_at: Option<Instant>,
    last_seen_token_usage: Option<TokenUsage>,
    /// Last emitted context-window `(tokens_used, tokens_max)` (dedup unchanged
    /// updates; `tokens_max` is part of the key so a mid-thread model switch
    /// that changes the window still propagates).
    last_context: Option<(u64, u64, u32)>,
    /// Last time usage was refreshed via `account/rateLimits/read`.
    last_usage_refresh_at: Option<Instant>,
    /// Required-MCP readiness: input turns start only while it is open.
    mcp: Option<StartupBarrier>,
}

impl Drop for CodexState {
    fn drop(&mut self) {
        cancel_codex_readiness(self);
    }
}

impl CodexState {
    fn new(agent_id: AgentId, thread_id: String) -> Self {
        Self {
            thread_id: thread_id.clone(),
            rollout_path: None,
            rollout_tailer: None,
            rollout_compactions: 0,
            rollout_cold_resume: true,
            readiness_job: None,
            #[cfg(test)]
            readiness_started: None,
            session_candidate: None,
            wait_tracker: NativeWaitTracker::new(thread_id.clone()),
            active_turn_id: None,
            auth_hold: false,
            reported_turn_failures: VecDeque::new(),
            completed_turns: VecDeque::new(),
            turn_starting: false,
            active_items: HashMap::new(),
            active_activities: Vec::new(),
            turn_started_at: None,
            item_to_response_id: HashMap::new(),
            next_response_id: 1,
            delta_buffer: CodexDeltaBuffer::new(agent_id),
            pending_inputs: VecDeque::new(),
            steered_inputs: Vec::new(),
            redeliveries: VecDeque::new(),
            idle_withheld: false,
            buffered_commands: VecDeque::new(),
            in_flight_delivery_id: None,
            in_flight_replay: None,
            pending_compact: false,
            compact_starting: false,
            req_counter: 1,
            pending_requests: HashMap::new(),
            pending_user_input: None,
            pending_question_ui: None,
            retry_attempt: 0,
            subagent_prompts: HashMap::new(),
            subagent_paths: HashMap::new(),
            subagent_last_text: HashMap::new(),
            child_threads_seen: HashSet::new(),
            emitted_subagent_turns: HashSet::new(),
            emitted_subagents: HashSet::new(),
            emitted_subagent_responses: HashSet::new(),
            emitted_agent_messages: HashSet::new(),
            rate_limit_primary: None,
            rate_limit_secondary: None,
            last_usage_key: None,
            last_token_emit_at: None,
            last_seen_token_usage: None,
            last_context: None,
            last_usage_refresh_at: None,
            mcp: None,
        }
    }
}

/// Why the inner session loop returned.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LoopExit {
    /// Intentional teardown (Stop received / command channel closed). Shut down.
    Shutdown,
    /// The WebSocket transport failed. The outer loop reconnects + resumes.
    TransportLost,
}

struct PendingUserInput {
    request_id: Value,
    questions: Vec<PendingQuestion>,
}

struct PendingQuestion {
    id: String,
    option_labels: Vec<String>,
}

fn next_req_id(state: &mut CodexState) -> String {
    let id = state.req_counter;
    state.req_counter += 1;
    id.to_string()
}

fn response_id_for_item(state: &mut CodexState, item_id: &str) -> u64 {
    if let Some(rid) = state.item_to_response_id.get(item_id) {
        return *rid;
    }
    let rid = state.next_response_id;
    state.next_response_id += 1;
    state.item_to_response_id.insert(item_id.to_string(), rid);
    rid
}

const CODEX_WS_CONNECT_TIMEOUT: Duration = Duration::from_secs(10);

// Helpers ------------------------------------------------------------------
type WsSink = futures_util::stream::SplitSink<
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>,
    Message,
>;
type WsStream = futures_util::stream::SplitStream<
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>,
>;

async fn connect_codex_app_server(
    ws_url: &str,
) -> std::result::Result<
    (
        tokio_tungstenite::WebSocketStream<
            tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
        >,
        tokio_tungstenite::tungstenite::handshake::client::Response,
    ),
    tokio_tungstenite::tungstenite::Error,
> {
    let config = WebSocketConfig::default().max_frame_size(Some(CODEX_WS_MAX_FRAME_SIZE));
    crate::ws_timeouts::bounded(
        "codex WebSocket connect",
        CODEX_WS_CONNECT_TIMEOUT,
        tokio_tungstenite::connect_async_with_config(ws_url, Some(config), false),
    )
    .await
}

async fn send_request(
    sink: &mut WsSink,
    id: &str,
    method: &str,
    params: Value,
) -> std::result::Result<(), String> {
    let frame = json!({ "id": id, "method": method, "params": params });
    send_bounded(
        sink,
        Message::Text(frame.to_string().into()),
        "codex JSON-RPC request send",
    )
    .await
    .map_err(|e| format!("ws send {method}: {e}"))
}

/// A frame carrying BOTH `method` and `id` is a server→client REQUEST that
/// Codex blocks on until answered. Responses carry `id` without `method`;
/// notifications carry `method` without `id`.
fn is_server_request(v: &Value) -> bool {
    v.get("method").is_some() && v.get("id").is_some_and(|id| !id.is_null())
}

/// Answer an `mcpServer/elicitation/request`. Accepts the MCP tool-call
/// approvals we understand — `permission_params`' skip-permissions posture
/// should mean Codex never asks, but a downgraded thread (or a future Codex
/// change) must not be able to deadlock the turn. Anything else is declined:
/// a genuine server-side elicitation or an OAuth prompt cannot be answered
/// truthfully, but declining at least fails the turn fast.
async fn answer_elicitation(v: &Value, params: &Value, agent_id: &AgentId, sink: &mut WsSink) {
    let kind = params
        .pointer("/_meta/codex_approval_kind")
        .and_then(Value::as_str);
    let result = if kind == Some("mcp_tool_call") {
        json!({ "action": "accept", "content": {} })
    } else {
        let server = params
            .get("serverName")
            .and_then(Value::as_str)
            .unwrap_or("?");
        tracing::warn!(
            agent = %agent_id,
            kind = kind.unwrap_or("?"),
            server,
            "codex elicitation of unhandled kind; declining"
        );
        json!({ "action": "decline", "content": {} })
    };
    let frame = json!({ "id": v.get("id").cloned().unwrap_or(Value::Null), "result": result });
    if let Err(e) = send_bounded(
        sink,
        Message::Text(frame.to_string().into()),
        "codex elicitation response send",
    )
    .await
    {
        // Transport loss is the reconnect loop's job — do not error the agent
        // from here.
        tracing::warn!(agent = %agent_id, "codex elicitation response send failed: {e}");
    }
}

/// Reject a server→client request we have no handler for.
///
/// Silence is NOT an option: an unanswered request parks the turn (Codex shows
/// `waitingOnApproval`), the agent emits no further signal until
/// AgentInactivityObserved. Verified against app-server 0.146.1 that a JSON-RPC
/// `-32601` unblocks the turn cleanly (`turn/completed{completed}`) — including
/// for the approval requests (`item/{commandExecution,fileChange,permissions}/
/// requestApproval`) that `permission_params`' skip-permissions posture should
/// already prevent.
async fn reject_server_request(v: &Value, agent_id: &AgentId, sink: &mut WsSink) {
    let method = v.get("method").and_then(Value::as_str).unwrap_or("?");
    tracing::warn!(agent = %agent_id, method, "codex server→client request has no handler; rejecting");
    let id = v.get("id").cloned().unwrap_or(Value::Null);
    fail_server_request(
        &id,
        JSONRPC_METHOD_NOT_FOUND,
        &format!("unc runtime does not implement {method}"),
        agent_id,
        sink,
    )
    .await;
}

/// JSON-RPC "method not found" — the runtime has no handler for this method.
const JSONRPC_METHOD_NOT_FOUND: i32 = -32601;
/// JSON-RPC "internal error" — the method IS supported but THIS request cannot
/// be served. Must not be conflated with the above: telling app-server we don't
/// implement `item/tool/requestUserInput` (which we do) could stop it routing
/// any further questions to the human.
const JSONRPC_INTERNAL_ERROR: i32 = -32603;

/// Answer a server→client request with a JSON-RPC error.
async fn fail_server_request(
    id: &Value,
    code: i32,
    message: &str,
    agent_id: &AgentId,
    sink: &mut WsSink,
) {
    let frame = json!({ "id": id, "error": { "code": code, "message": message } });
    if let Err(e) = send_bounded(
        sink,
        Message::Text(frame.to_string().into()),
        "codex request rejection send",
    )
    .await
    {
        tracing::warn!(agent = %agent_id, "codex request rejection send failed: {e}");
    }
}

/// Block on incoming frames until we see a response (`id` + `result`/`error`)
/// for `expected_id`. Notifications and unrelated responses are dropped, but
/// server→client requests are ANSWERED rather than swallowed — a turn running
/// on the far side of a reconnect can raise one inside this window, and
/// dropping it would deadlock the thread permanently. Elicitations get the same
/// treatment as in `handle_inbound`; there is no user to route anything else to
/// from inside a normal handshake, so the rest are rejected. The resume path
/// supplies a deferred-request buffer because app-server may reissue a parked
/// `requestUserInput` before returning the `thread/resume` response.
#[cfg(test)]
async fn await_response(
    sink: &mut WsSink,
    stream: &mut WsStream,
    agent_id: &AgentId,
    expected_id: &str,
) -> std::result::Result<Value, String> {
    await_response_defer_user_input(sink, stream, agent_id, expected_id, None).await
}

#[cfg(test)]
async fn await_response_defer_user_input(
    sink: &mut WsSink,
    stream: &mut WsStream,
    agent_id: &AgentId,
    expected_id: &str,
    deferred_user_input_requests: Option<&mut Vec<Value>>,
) -> std::result::Result<Value, String> {
    await_response_defer_user_input_structured(
        sink,
        stream,
        agent_id,
        expected_id,
        deferred_user_input_requests,
    )
    .await
    .map_err(|error| error.to_string())
}

/// Why establishing the Codex thread failed. The split decides how the agent
/// fails: a provider that refused the persisted session gives the same answer
/// on every retry, while everything else may be a dropped connection.
#[derive(Debug)]
enum CodexEstablishError {
    /// app-server answered `thread/resume` with an error, or durable rollout
    /// evidence proves the session cannot be resumed.
    SessionRejected(String),
    /// Transport loss, handshake failure, or any other establish error.
    Other(String),
}

impl From<String> for CodexEstablishError {
    fn from(error: String) -> Self {
        Self::Other(error)
    }
}

impl std::fmt::Display for CodexEstablishError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::SessionRejected(error) | Self::Other(error) => formatter.write_str(error),
        }
    }
}

#[derive(Debug)]
enum AwaitResponseError {
    Transport(String),
    Rpc {
        code: i64,
        message: String,
        data: Option<Value>,
    },
}

impl std::fmt::Display for AwaitResponseError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Transport(error) => formatter.write_str(error),
            Self::Rpc {
                code,
                message,
                data,
            } => write!(formatter, "rpc error {code}: {message}; data={data:?}"),
        }
    }
}

fn exact_missing_rollout(error: &AwaitResponseError, thread_id: &str) -> bool {
    match error {
        AwaitResponseError::Rpc {
            code: -32603,
            message,
            data,
        } => {
            message == &format!("rollout path missing for thread {thread_id}")
                && data.as_ref().is_none_or(Value::is_null)
        }
        AwaitResponseError::Transport(_) | AwaitResponseError::Rpc { .. } => false,
    }
}

/// Queues owned by the establishment lane until a provider thread is attached.
struct EstablishControl {
    state: CodexState,
    deadline: Option<Instant>,
    incoming_commands: VecDeque<SupervisorMsg>,
    /// Records recovery admission received while the handshake owns the socket.
    input_received: bool,
}

impl EstablishControl {
    fn new(ctx: &HttpProtocolCtx) -> Self {
        Self {
            state: CodexState::new(
                ctx.agent_id.clone(),
                ctx.resume_session_id.clone().unwrap_or_default(),
            ),
            deadline: None,
            incoming_commands: VecDeque::new(),
            input_received: false,
        }
    }

    fn reset_deadline(&mut self, ctx: &HttpProtocolCtx) {
        if let Some(barrier) = ctx.mcp_readiness.as_ref() {
            // A stalled thread response is part of establishment even if the
            // client has already consumed its inventory in the meantime.
            self.deadline = Some(self.deadline.unwrap_or_else(|| {
                barrier
                    .deadline()
                    .unwrap_or_else(|| tokio::time::Instant::now().into_std() + barrier.budget)
            }));
        }
    }
}

/// Reconcile provider turn ownership and retain terminal identity across reconnect.
fn reconcile_resumed_turn(
    state: &mut CodexState,
    ctx: &HttpProtocolCtx,
    active_turn_id: Option<String>,
) {
    if state.active_turn_id != active_turn_id || active_turn_id.is_none() {
        if let Some(previous) = state.active_turn_id.take() {
            retire_open_items(state, ctx, Some(&previous), None, &[]);
            remember_completed_turn(
                state,
                IssuingTurn {
                    thread_id: state.thread_id.clone(),
                    turn_id: previous,
                },
            );
        }
        ctx.finish_top_level_turn();
    }
    state.active_turn_id = active_turn_id;
}

/// End the open-item tracking of a turn that is over.
///
/// Items listed in the turn's finalized payload completed there. Whatever else
/// is still open is reported once: the adapter has not observed its completion.
/// A live `turn/completed` (`turn_status` set) reports them as a warning. A turn retired on reconnect (`turn_status`
/// absent) missed the frames sent during the drop, and the resume view cannot
/// settle it either: legacy history renames agent messages and does not
/// persist every command completion. That report is informational.
///
/// The entries, their activities and their response-id mappings are dropped
/// either way: the turn is remembered as finished, so the stale-turn guard
/// discards its later frames and nothing could close them.
fn retire_open_items(
    state: &mut CodexState,
    ctx: &HttpProtocolCtx,
    turn_id: Option<&str>,
    turn_status: Option<&str>,
    finalized: &[Value],
) {
    for item in finalized {
        if let Some(item_id) = item.get("id").and_then(Value::as_str) {
            state.active_items.remove(item_id);
        }
    }
    if !state.active_items.is_empty() {
        let mut orphans: Vec<&str> = state.active_items.values().map(String::as_str).collect();
        orphans.sort_unstable();
        let orphans = orphans.join(",");
        let orphan_count = state.active_items.len();
        let turn_id = turn_id.unwrap_or("");
        match turn_status {
            Some(turn_status) => tracing::warn!(
                agent = %ctx.agent_id,
                turn_id,
                turn_status,
                orphan_count,
                orphans = %orphans,
                "codex turn ended with items still open",
            ),
            None => tracing::info!(
                agent = %ctx.agent_id,
                turn_id,
                orphan_count,
                orphans = %orphans,
                "codex turn retired on reconnect with items unobserved",
            ),
        }
    }
    state.active_items.clear();
    state.active_activities.clear();
    state.item_to_response_id.clear();
}

/// Merge handshake-owned queues and apply explicit input admission once.
/// Transferred pending inputs retain their existing admission state.
fn reconcile_established_commands(state: &mut CodexState, control: &mut EstablishControl) {
    if std::mem::take(&mut control.input_received) {
        state.auth_hold = false;
    }
    state
        .pending_inputs
        .append(&mut control.state.pending_inputs);
    state
        .buffered_commands
        .append(&mut control.state.buffered_commands);
    state.req_counter = state.req_counter.max(control.state.req_counter);
    state
        .pending_requests
        .extend(control.state.pending_requests.drain());
}

async fn await_establish_response(
    sink: &mut WsSink,
    stream: &mut WsStream,
    ctx: &mut HttpProtocolCtx,
    expected_id: &str,
    deferred: Option<&mut Vec<Value>>,
    control: Option<&mut EstablishControl>,
) -> std::result::Result<Value, AwaitResponseError> {
    let agent_id = ctx.agent_id.clone();
    await_response_controlled(
        sink,
        stream,
        &agent_id,
        expected_id,
        deferred,
        control.map(|control| (ctx, control)),
    )
    .await
}

#[cfg(test)]
async fn await_response_defer_user_input_structured(
    sink: &mut WsSink,
    stream: &mut WsStream,
    agent_id: &AgentId,
    expected_id: &str,
    deferred_user_input_requests: Option<&mut Vec<Value>>,
) -> std::result::Result<Value, AwaitResponseError> {
    await_response_controlled(
        sink,
        stream,
        agent_id,
        expected_id,
        deferred_user_input_requests,
        None,
    )
    .await
}

async fn await_response_controlled(
    sink: &mut WsSink,
    stream: &mut WsStream,
    agent_id: &AgentId,
    expected_id: &str,
    mut deferred_user_input_requests: Option<&mut Vec<Value>>,
    mut live: Option<(&mut HttpProtocolCtx, &mut EstablishControl)>,
) -> std::result::Result<Value, AwaitResponseError> {
    loop {
        let frame = if let Some((ctx, control)) = live.as_mut() {
            let deadline = control.deadline;
            tokio::select! {
                biased;
                _ = sleep_until_optional(deadline), if deadline.is_some() => {
                    ctx.fail_protocol(super::mcp_readiness::unavailable_error());
                    return Err(AwaitResponseError::Transport("MCP establishment deadline expired".into()));
                }
                message = async {
                    match control.incoming_commands.pop_front() {
                        Some(message) => Some(message),
                        None => ctx.cmd_rx.recv().await,
                    }
                } => {
                    match message {
                        Some(SupervisorMsg::Stop { .. }) | None => {
                            ctx.note_stop_requested();
                            return Err(AwaitResponseError::Transport("establishment stopped".into()));
                        }
                        Some(SupervisorMsg::Input { text, triggering_event_id, delivery_attempt_id }) => {
                            control.input_received = true;
                            ctx.push_pending_delivery(delivery_attempt_id.clone());
                            control.state.pending_inputs.push_back((text, triggering_event_id, delivery_attempt_id));
                        }
                        Some(SupervisorMsg::CancelQueuedInput { delivery_attempt_id, spawn_incarnation_id }) => {
                            ctx.cancel_buffered_input(&mut control.state.pending_inputs, &mut control.incoming_commands, &delivery_attempt_id, spawn_incarnation_id).await;
                            ctx.cancel_buffered_input(&mut control.state.pending_inputs, &mut control.state.buffered_commands, &delivery_attempt_id, spawn_incarnation_id).await;
                        }
                        Some(SupervisorMsg::Interrupt { expected_spawn_incarnation_id, expected_turn_epoch, reply }) => {
                            if let Err(result) = ctx.validate_interrupt(expected_spawn_incarnation_id, expected_turn_epoch) {
                                let _ = reply.send(Ok(result));
                            } else if let Some(turn_id) = control.state.active_turn_id.clone() {
                                let thread_id = control.state.thread_id.clone();
                                let epoch = ctx.status_tx.borrow().turn_epoch;
                                if let Err((error, Some(reply))) = send_turn_interrupt(sink, &mut control.state, &thread_id, &turn_id, epoch, Some(reply)).await {
                                    let _ = reply.send(Err(error));
                                }
                            } else {
                                let _ = reply.send(Ok(InterruptResult::NoActiveTurn));
                            }
                        }
                        Some(message) => control.state.buffered_commands.push_back(message),
                    }
                    continue;
                }
                _ = async {
                    match ctx.mcp_readiness.as_mut() {
                        Some(barrier) => { let _ = barrier.changed().await; }
                        None => std::future::pending().await,
                    }
                } => {
                    ctx.withhold_mcp_idle();
                    continue;
                }
                frame = stream.next() => frame,
            }
        } else {
            stream.next().await
        };
        let Some(frame) = frame else {
            return Err(AwaitResponseError::Transport(
                "WS closed before response".into(),
            ));
        };
        let msg = frame.map_err(|e| AwaitResponseError::Transport(format!("ws recv: {e}")))?;
        let text = match msg {
            Message::Text(t) => t.to_string(),
            Message::Binary(b) => String::from_utf8_lossy(&b).into_owned(),
            Message::Close(_) => {
                return Err(AwaitResponseError::Transport(
                    "WS closed during await_response".into(),
                ))
            }
            _ => continue,
        };
        let v: Value = match serde_json::from_str(&text) {
            Ok(v) => v,
            Err(e) => {
                tracing::warn!("codex: malformed frame: {e}");
                continue;
            }
        };
        if is_server_request(&v) {
            let method = v.get("method").and_then(Value::as_str);
            if method == Some("item/tool/requestUserInput") {
                if let Some(deferred) = deferred_user_input_requests.as_deref_mut() {
                    deferred.push(v);
                } else {
                    reject_server_request(&v, agent_id, sink).await;
                }
            } else if method == Some(ELICITATION_REQUEST) {
                let params = v.get("params").cloned().unwrap_or(Value::Null);
                answer_elicitation(&v, &params, agent_id, sink).await;
            } else {
                reject_server_request(&v, agent_id, sink).await;
            }
            continue;
        }
        if let Some((ctx, control)) = live.as_mut() {
            if v.get("id")
                .and_then(Value::as_str)
                .is_some_and(|id| control.state.pending_requests.contains_key(id))
            {
                handle_inbound(&text, &mut control.state, ctx, sink).await;
                continue;
            }
        }
        let id_match = v.get("id").and_then(|i| i.as_str()) == Some(expected_id);
        if !id_match {
            continue;
        }
        if let Some(err) = v.get("error") {
            let code = err.get("code").and_then(Value::as_i64).ok_or_else(|| {
                AwaitResponseError::Transport("malformed JSON-RPC error code".into())
            })?;
            let message = err
                .get("message")
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    AwaitResponseError::Transport("malformed JSON-RPC error message".into())
                })?
                .to_owned();
            return Err(AwaitResponseError::Rpc {
                code,
                message,
                data: err.get("data").cloned(),
            });
        }
        return Ok(v.get("result").cloned().unwrap_or(Value::Null));
    }
}

/// Resolve the thread for this run. Reuse `resume_target` (the caller's stale
/// `resume_session_id` on first connect, or the known thread id on reconnect)
/// via one fully-authorized `thread/resume`. On a successful resume the current
/// in-progress turn (if any) is recovered from the returned thread view so a
/// reconnect settles correctly.
///
/// A persisted session is resumed only with its complete destination snapshot,
/// cwd, and permission posture. Rejection is fatal: neither a bare resume
/// (different authority) nor a fresh start (amnesiac history) is safe.
#[cfg(test)]
async fn resolve_thread(
    sink: &mut WsSink,
    stream: &mut WsStream,
    ctx: &mut HttpProtocolCtx,
    cwd: &str,
    resume_target: Option<&str>,
    allow_provisional_fallback: bool,
) -> std::result::Result<ResolvedThread, CodexEstablishError> {
    resolve_thread_controlled(
        sink,
        stream,
        ctx,
        cwd,
        resume_target,
        allow_provisional_fallback,
        None,
    )
    .await
}

async fn resolve_thread_controlled(
    sink: &mut WsSink,
    stream: &mut WsStream,
    ctx: &mut HttpProtocolCtx,
    cwd: &str,
    resume_target: Option<&str>,
    allow_provisional_fallback: bool,
    mut control: Option<&mut EstablishControl>,
) -> std::result::Result<ResolvedThread, CodexEstablishError> {
    let prompt_path = ctx.scratch_dir.join(SYSTEM_PROMPT_FILENAME);
    let prompt = crate::blocking::run_short_blocking(move || std::fs::read_to_string(prompt_path))
        .await
        .map_err(|error| format!("read Codex prompt task failed: {error}"))?
        .ok()
        .filter(|s| !s.trim().is_empty());
    if let Some(prior) = resume_target {
        require_fresh_catalog(ctx);
        let id = "resume-1";
        send_request(
            sink,
            id,
            "thread/resume",
            thread_resume_params(prior, cwd, prompt.clone()),
        )
        .await?;
        let mut deferred_user_input_requests = Vec::new();
        let result = match await_establish_response(
            sink,
            stream,
            ctx,
            id,
            Some(&mut deferred_user_input_requests),
            control.as_deref_mut(),
        )
        .await
        {
            Ok(result) => result,
            Err(error) if allow_provisional_fallback && exact_missing_rollout(&error, prior) => {
                let generation = ctx.execution_generation.ok_or_else(|| {
                    "provisional resume requires an execution generation".to_owned()
                })?;
                let store = ctx.signal_tx.durable_store().ok_or_else(|| {
                    "provisional resume requires the durable signal store".to_owned()
                })?;
                let candidate = store
                    .codex_candidate(ctx.agent_id.0.clone(), generation, prior.to_owned())
                    .await
                    .map_err(|error| format!("provisional candidate read failed: {error}"))?
                    .ok_or_else(|| {
                        CodexEstablishError::SessionRejected(format!(
                            "provisional resume has no candidate for {prior}; reset required"
                        ))
                    })?;
                let root = ctx.codex_root.clone().ok_or_else(|| {
                    "provisional resume requires the pinned Codex home".to_owned()
                })?;
                match store.codex_candidate_readiness(candidate, root).await {
                    crate::ws_client::CodexCandidateReadiness::NotFound => {}
                    crate::ws_client::CodexCandidateReadiness::Materialized => {
                        return Err(CodexEstablishError::SessionRejected(format!(
                            "thread/resume rejected materialized session {prior}; reset required"
                        )));
                    }
                    _ => {
                        return Err(CodexEstablishError::SessionRejected(format!(
                            "provisional rollout evidence for {prior} is invalid; reset required"
                        )));
                    }
                }
                return Ok(
                    start_fallback_thread(sink, stream, ctx, cwd, prompt, prior, control).await?,
                );
            }
            Err(error @ AwaitResponseError::Rpc { .. }) => {
                return Err(CodexEstablishError::SessionRejected(format!(
                    "thread/resume rejected complete persisted snapshot for {prior}; reset required: {error}"
                )));
            }
            Err(error @ AwaitResponseError::Transport(_)) => {
                return Err(CodexEstablishError::Other(format!(
                    "thread/resume for {prior} lost its transport: {error}"
                )));
            }
        };
        let thread = result.get("thread");
        let new_id = thread
            .and_then(|t| t.get("id"))
            .and_then(|i| i.as_str())
            .ok_or_else(|| "thread/resume: no thread.id in response".to_string())?
            .to_string();
        if ctx.session_resume_policy == crate::types::SessionResumePolicy::RequiredPark
            && new_id != prior
        {
            return Err(CodexEstablishError::SessionRejected(
                "thread/resume returned a different thread".into(),
            ));
        }
        let active_turn_id = active_turn_from_thread(thread);
        let waiting_on_user_input = thread_waiting_on_user_input(thread);
        tracing::info!(
            agent = %ctx.agent_id,
            thread_id = %new_id,
            active_turn = ?active_turn_id,
            "codex resume: rejoined thread with persisted authority snapshot"
        );
        return Ok(ResolvedThread {
            thread_id: new_id,
            rollout_path: rollout_path_from_thread(thread),
            replaces_session_id: None,
            active_turn_id,
            waiting_on_user_input,
            deferred_user_input_requests,
        });
    }

    if ctx.fork_from.is_some() {
        require_fresh_catalog(ctx);
    }
    if let Some(fork) = ctx.fork_from.clone() {
        // A reconnect may follow a transport drop after app-server created the
        // fork but before its response reached us. Recover by the destination's
        // unique cwd plus the source relationship before issuing another fork.
        let list_id = "fork-list-1";
        send_request(
            sink,
            list_id,
            "thread/list",
            json!({ "cwd": cwd, "limit": 20, "sortDirection": "desc" }),
        )
        .await?;
        let listed =
            await_establish_response(sink, stream, ctx, list_id, None, control.as_deref_mut())
                .await
                .map_err(|e| e.to_string())?;
        let matches: Vec<&Value> = listed
            .get("data")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter(|thread| {
                thread.get("forkedFromId").and_then(Value::as_str) == Some(fork.session_id.as_str())
            })
            .collect();
        if matches.len() > 1 {
            return Err(CodexEstablishError::Other(format!(
                "thread/fork recovery ambiguous for destination cwd ({})",
                matches.len()
            )));
        }
        if let Some(thread) = matches.first() {
            let thread_id = thread
                .get("id")
                .and_then(Value::as_str)
                .ok_or_else(|| "thread/list fork match missing thread.id".to_string())?
                .to_string();
            tracing::info!(agent = %ctx.agent_id, thread_id = %thread_id, "codex fork: recovered created thread");
            return Ok(ResolvedThread {
                thread_id,
                rollout_path: rollout_path_from_thread(Some(thread)),
                replaces_session_id: None,
                active_turn_id: active_turn_from_thread(Some(thread)),
                waiting_on_user_input: thread_waiting_on_user_input(Some(thread)),
                deferred_user_input_requests: Vec::new(),
            });
        }

        require_fresh_catalog(ctx);
        let id = "fork-1";
        send_request(
            sink,
            id,
            "thread/fork",
            thread_fork_params(&fork.session_id, &ctx.spawn_model, cwd, prompt),
        )
        .await?;
        let result = await_establish_response(sink, stream, ctx, id, None, control.as_deref_mut())
            .await
            .map_err(|e| e.to_string())?;
        let thread = result.get("thread");
        let thread_id = thread
            .and_then(|t| t.get("id"))
            .and_then(Value::as_str)
            .ok_or_else(|| "thread/fork: no thread.id in response".to_string())?
            .to_string();
        return Ok(ResolvedThread {
            thread_id,
            rollout_path: rollout_path_from_thread(thread),
            replaces_session_id: None,
            active_turn_id: active_turn_from_thread(thread),
            waiting_on_user_input: thread_waiting_on_user_input(thread),
            deferred_user_input_requests: Vec::new(),
        });
    }

    require_fresh_catalog(ctx);
    let id = "start-1";
    send_request(
        sink,
        id,
        "thread/start",
        thread_start_params(&ctx.spawn_model, cwd, prompt),
    )
    .await?;
    let result = await_establish_response(sink, stream, ctx, id, None, control)
        .await
        .map_err(|e| e.to_string())?;
    let thread_id = result
        .get("thread")
        .and_then(|t| t.get("id"))
        .and_then(|i| i.as_str())
        .ok_or_else(|| "thread/start: no thread.id in response".to_string())?
        .to_string();
    Ok(ResolvedThread {
        thread_id,
        rollout_path: rollout_path_from_thread(result.get("thread")),
        replaces_session_id: None,
        active_turn_id: None,
        waiting_on_user_input: false,
        deferred_user_input_requests: Vec::new(),
    })
}

async fn start_fallback_thread(
    sink: &mut WsSink,
    stream: &mut WsStream,
    ctx: &mut HttpProtocolCtx,
    cwd: &str,
    prompt: Option<String>,
    replaced: &str,
    control: Option<&mut EstablishControl>,
) -> std::result::Result<ResolvedThread, String> {
    require_fresh_catalog(ctx);
    let id = "provisional-start-1";
    send_request(
        sink,
        id,
        "thread/start",
        thread_start_params(&ctx.spawn_model, cwd, prompt),
    )
    .await?;
    let result = await_establish_response(sink, stream, ctx, id, None, control)
        .await
        .map_err(|e| e.to_string())?;
    let thread = result.get("thread");
    let thread_id = thread
        .and_then(|thread| thread.get("id"))
        .and_then(Value::as_str)
        .ok_or_else(|| "thread/start fallback: no thread.id in response".to_owned())?
        .to_owned();
    Ok(ResolvedThread {
        thread_id,
        rollout_path: rollout_path_from_thread(thread),
        replaces_session_id: Some(replaced.to_owned()),
        active_turn_id: None,
        waiting_on_user_input: false,
        deferred_user_input_requests: Vec::new(),
    })
}

fn rollout_path_from_thread(thread: Option<&Value>) -> Option<std::path::PathBuf> {
    thread
        .and_then(|thread| {
            thread
                .get("rolloutPath")
                .or_else(|| thread.get("path"))
                .and_then(Value::as_str)
        })
        .filter(|path| !path.is_empty())
        .map(std::path::PathBuf::from)
}

/// unc's permission posture for a Codex thread — its skip-permissions mode, the
/// same stance the claude adapter takes with `--permission-mode bypassPermissions`.
/// unc agents are already isolated by their own git worktree, so Codex's own
/// sandbox buys nothing and costs two things:
///   * `workspace-write` forces `network_access: false` on the agent's shell,
///     which breaks `pnpm install`, `git fetch`, `curl`, … that claude agents
///     run freely;
///   * under any sandbox short of full access, Codex asks the CLIENT to approve
///     every MCP tool call via an `mcpServer/elicitation/request` (see
///     `handle_inbound`) — `approvalPolicy: "never"` does NOT cover MCP tool
///     approval. That prompt used to go unanswered and deadlock the agent on
///     its very first `get_task`.
///
/// These MUST be re-sent on `thread/resume`: verified against app-server
/// 0.146.1 that it does NOT rehydrate them from the rollout (it falls back to
/// config defaults), so a bare resume silently downgrades a respawned agent to
/// `workspaceWrite` + `on-request`. `model` IS restored, and `baseInstructions`
/// live in the rollout's session meta, so resume needs neither.
fn permission_params() -> Value {
    json!({
        "approvalPolicy": "never",
        "sandbox": "danger-full-access",
    })
}

/// Build `thread/start` params.
fn thread_start_params(model: &str, cwd: &str, base_instructions: Option<String>) -> Value {
    let mut params = permission_params();
    params["model"] = Value::String(model.to_string());
    params["cwd"] = Value::String(cwd.to_string());
    if let Some(p) = base_instructions {
        params["baseInstructions"] = Value::String(p);
    }
    params
}

/// Build `thread/resume` params. Carries the same permission posture and `cwd`
/// as `thread_start_params` — see `permission_params`. `cwd` is re-sent because
/// a respawned agent may get a different worktree path than the one recorded in
/// the rollout.
fn thread_resume_params(thread_id: &str, cwd: &str, base_instructions: Option<String>) -> Value {
    let mut params = permission_params();
    params["threadId"] = Value::String(thread_id.to_string());
    params["cwd"] = Value::String(cwd.to_string());
    if let Some(p) = base_instructions {
        params["baseInstructions"] = Value::String(p);
    }
    params
}

fn thread_fork_params(
    thread_id: &str,
    model: &str,
    cwd: &str,
    base_instructions: Option<String>,
) -> Value {
    let mut params = permission_params();
    params["threadId"] = Value::String(thread_id.to_string());
    params["model"] = Value::String(model.to_string());
    params["cwd"] = Value::String(cwd.to_string());
    if let Some(p) = base_instructions {
        params["baseInstructions"] = Value::String(p);
    }
    params
}

/// Extract the id of an in-progress turn from a resumed thread view, if any.
fn active_turn_from_thread(thread: Option<&Value>) -> Option<String> {
    thread?
        .get("turns")?
        .as_array()?
        .iter()
        .find(|t| t.get("status").and_then(Value::as_str) == Some("inProgress"))
        .and_then(|t| t.get("id"))
        .and_then(Value::as_str)
        .map(str::to_string)
}

/// Whether a resumed thread is parked on a `requestUserInput`. Unlike the
/// request id (which is scoped to one WS connection), this status survives a
/// reconnect and tells us whether a cached question is still current.
fn thread_waiting_on_user_input(thread: Option<&Value>) -> bool {
    thread
        .and_then(|t| t.pointer("/status/activeFlags"))
        .and_then(Value::as_array)
        .is_some_and(|flags| {
            flags
                .iter()
                .any(|flag| flag.as_str() == Some("waitingOnUserInput"))
        })
}

/// Drop the connection-bound request id and reconcile the durable UI payload
/// against the authoritative resume status.
fn reconcile_pending_question(state: &mut CodexState, waiting_on_user_input: bool) {
    state.pending_user_input = None;
    if !waiting_on_user_input {
        state.pending_question_ui = None;
    }
}

fn reconnect_question_activity(
    state: &CodexState,
    waiting_on_user_input: bool,
) -> Option<WorkingActivity> {
    state
        .pending_question_ui
        .clone()
        .filter(|_| waiting_on_user_input)
        .map(WorkingActivity::AskingUser)
}

/// `effort` is `turn/start`'s reasoning-effort override (e.g. `"high"`).
/// Verified live against the installed codex app-server (0.144.4): the
/// `effort` key is accepted in `turn/start` params without a validation
/// error (checked with both a valid and an intentionally-bogus value — this
/// sandbox lacks OpenAI API credentials, so the actual model call couldn't
/// be observed, only that the RPC layer parses the field and proceeds to
/// dispatch the turn). When `None`, the key must be omitted entirely — not
/// sent as `null` or `""` — so the CLI/model's own default effort applies.
async fn send_turn_start(
    sink: &mut WsSink,
    state: &mut CodexState,
    text: &str,
    effort: Option<&str>,
) -> std::result::Result<(), String> {
    let id = next_req_id(state);
    let mut params = json!({
        "threadId": state.thread_id,
        "input": [{
            "type": "text",
            "text": text,
            "textElements": [],
        }],
    });
    if let Some(e) = effort {
        params["effort"] = Value::String(e.to_string());
    }
    // Only mutate state after the send actually succeeds, so a transport
    // failure leaves `turn_starting`/`pending_requests` untouched and the
    // caller can re-queue the input.
    send_request(sink, &id, "turn/start", params).await?;
    state.turn_starting = true;
    state.pending_requests.insert(id, ReqKind::TurnStart);
    Ok(())
}

/// Dispatch one inbound JSON frame. Responses are matched by id; notifications
/// dispatch on `method`.
async fn handle_inbound(
    text: &str,
    state: &mut CodexState,
    ctx: &HttpProtocolCtx,
    sink: &mut WsSink,
) {
    let v: Value = match serde_json::from_str(text) {
        Ok(v) => v,
        Err(e) => {
            tracing::warn!(agent = %ctx.agent_id, "codex: malformed frame: {e}");
            return;
        }
    };

    // A frame with an `id` and NO `method` is a RESPONSE to one of our
    // requests. Correlate it by id and interpret per request kind — do NOT
    // blindly turn every error response into a terminal failure (a benign
    // `turn/interrupt` "no active turn" error must not flip the agent to
    // Errored). Server→client requests (e.g. `item/tool/requestUserInput`)
    // carry both `id` AND `method`, so they fall through to the dispatch below.
    if v.get("method").is_none() {
        let Some(id) = v.get("id").and_then(|i| i.as_str()) else {
            return;
        };
        let kind = state.pending_requests.remove(id);
        if let Some(err) = v.get("error") {
            match kind {
                Some(ReqKind::InputSteer { input, .. }) => {
                    if !settle_steer_response(state, id, false) {
                        state.pending_inputs.push_front(input);
                        tracing::debug!(agent = %ctx.agent_id, %err, "codex input steer rejected; queued for next turn");
                    }
                    let attributed = settle_ended_steers(state, ctx).await;
                    emit_current_state_proofs(ctx, attributed).await;
                }
                Some(ReqKind::TurnStart) => {
                    state.turn_starting = false;
                    if let Some(redelivery) = state.in_flight_replay.take() {
                        state.redeliveries.push_front(redelivery);
                    }
                    tracing::warn!(agent = %ctx.agent_id, %err, "codex turn/start failed");
                    let error = classify_codex_error(Some(err));
                    state.auth_hold |= error.kind == AgentErrorKind::AuthFailure;
                    emit_state(ctx, AgentState::Errored(error)).await;
                }
                Some(ReqKind::TurnInterrupt { reply, .. }) => {
                    if let Some(reply) = reply {
                        let _ = reply.send(Err(err.to_string()));
                    } else {
                        // Stop-path interrupt errors remain benign.
                        tracing::debug!(agent = %ctx.agent_id, %err, "codex turn/interrupt error (ignored)");
                    }
                }
                Some(ReqKind::Compact) => {
                    // Rejected outright — no turn is coming, so release the gate
                    // rather than stranding every queued input behind it.
                    state.compact_starting = false;
                    tracing::warn!(agent = %ctx.agent_id, %err, "codex thread/compact/start failed");
                }
                Some(ReqKind::RateLimitsRead) => {
                    tracing::debug!(agent = %ctx.agent_id, %err, "codex rateLimits/read error");
                }
                Some(ReqKind::WaitSteer { thread_id, turn_id }) => {
                    tracing::warn!(
                        agent = %ctx.agent_id,
                        %thread_id,
                        %turn_id,
                        %err,
                        "codex native wait steer rejected; interrupting exact turn"
                    );
                    let epoch = epoch_for_exact_active_turn(state, ctx, &thread_id, &turn_id);
                    let _ =
                        send_turn_interrupt(sink, state, &thread_id, &turn_id, epoch, None).await;
                }
                None => {
                    tracing::warn!(agent = %ctx.agent_id, %err, "codex rpc error on untracked response");
                }
            }
            return;
        }
        let result = v.get("result").cloned().unwrap_or(Value::Null);
        match kind {
            Some(ReqKind::InputSteer { turn, .. }) => {
                // Acceptance only queues the input in the turn; its
                // `userMessage` item is the delivery.
                state.wait_tracker.reset_turn(&turn);
                settle_steer_response(state, id, true);
                let attributed = settle_ended_steers(state, ctx).await;
                emit_current_state_proofs(ctx, attributed).await;
            }
            Some(ReqKind::TurnStart) => {
                // The turn id is available synchronously here; adopt it so the
                // turn-serialization guard closes before `turn/started` arrives.
                if let Some(tid) = result.pointer("/turn/id").and_then(Value::as_str) {
                    let turn = IssuingTurn {
                        thread_id: state.thread_id.clone(),
                        turn_id: tid.to_string(),
                    };
                    if state.failure_for(&turn).is_some() || state.completed_turns.contains(&turn) {
                        return;
                    }
                    state.active_turn_id = Some(tid.to_string());
                    adopt_in_flight_replay(state);
                    if ctx.status_tx.borrow().turn_epoch.is_none() {
                        ctx.activate_top_level_turn();
                    }
                }
                state.turn_starting = false;
            }
            Some(ReqKind::TurnInterrupt { turn_epoch, reply }) => {
                // A delayed response must never clear a newer queued turn that
                // has already rolled over to a different epoch.
                if ctx.status_tx.borrow().turn_epoch == turn_epoch {
                    ctx.finish_top_level_turn();
                }
                if let Some(reply) = reply {
                    let _ = reply.send(Ok(InterruptResult::Applied));
                }
            }
            Some(ReqKind::Compact) => {}
            Some(ReqKind::RateLimitsRead) => {
                let snapshot = result.get("rateLimits").unwrap_or(&result);
                if let Some(primary) = parse_rate_limit_window(snapshot.get("primary")) {
                    state.rate_limit_primary = Some(primary);
                }
                if let Some(secondary) = parse_rate_limit_window(snapshot.get("secondary")) {
                    state.rate_limit_secondary = Some(secondary);
                }
                emit_usage_report_if_changed(state, ctx).await;
            }
            Some(ReqKind::WaitSteer { .. }) => {}
            _ => {}
        }
        return;
    }
    let method = v.get("method").and_then(|m| m.as_str()).unwrap_or("");

    let params = v.get("params").cloned().unwrap_or(Value::Null);

    // Subagents spawned by `spawn_agent` are real threads whose frames arrive on
    // THIS connection, tagged with their own `threadId`. Without this split a
    // child's tool calls, deltas, usage and idle transitions all get attributed
    // to the parent, and the child's result is never reported at all.
    //
    // Only NOTIFICATIONS are diverted. A server→client request (id AND method)
    // must still be answered even when it originates in a child, or that child's
    // turn blocks until AgentInactivityObserved.
    // Full frame at TRACE: the app-server's item shapes are the contract this
    // adapter is decoded against, and a silent shape change (a tool surface
    // moving from `collabAgentToolCall` to `subAgentActivity`, say) is otherwise
    // invisible until some downstream signal stops arriving.
    tracing::trace!(agent = %ctx.agent_id, %method, frame = %text, "codex inbound");

    if v.get("id").is_none() {
        if let Some(child) = params.get("threadId").and_then(Value::as_str) {
            if child != state.thread_id {
                let child = child.to_string();
                handle_child_notification(state, ctx, &child, method, &params).await;
                return;
            }
        }
    }

    let turn = notification_turn(&params, state);
    let turn_activity =
        method == "error" || method == "turn/started" || method.starts_with("item/");
    if v.get("id").is_none() && turn_activity {
        if state.auth_hold && turn.is_none() {
            return;
        }
        if turn.as_ref().is_some_and(|turn| {
            state.completed_turns.contains(turn)
                || state.failure_for(turn).is_some()
                || (matches!(
                    method,
                    "error" | "turn/started" | "item/started" | "item/completed"
                ) && state
                    .active_turn_id
                    .as_ref()
                    .is_some_and(|active| active != &turn.turn_id))
        }) {
            if method == "item/completed" {
                log_dropped_item_completion(ctx, &params, turn.as_ref());
            }
            return;
        }
    }

    match method {
        // Server→client REQUEST routed to the human. Every exit path from this
        // arm must answer or park a question the user can answer — a dropped
        // request leaves the turn in `waitingOnApproval` until AgentInactivityObserved.
        "item/tool/requestUserInput" => {
            let Some(request_id) = v.get("id").cloned() else {
                tracing::warn!(agent = %ctx.agent_id, "codex requestUserInput missing request id");
                return;
            };
            let request_id_for_error = request_id.clone();
            match parse_user_input_request(request_id, &params) {
                Some((pending, questions)) => {
                    // Only one question can be on screen at a time; a displaced
                    // request would otherwise be stranded with nobody left
                    // holding its id.
                    if let Some(stale) = state.pending_user_input.replace(pending) {
                        tracing::warn!(
                            agent = %ctx.agent_id,
                            "codex requestUserInput displaced an unanswered one; failing the old"
                        );
                        fail_server_request(
                            &stale.request_id,
                            JSONRPC_INTERNAL_ERROR,
                            "superseded by a newer requestUserInput",
                            &ctx.agent_id,
                            sink,
                        )
                        .await;
                    }
                    state.pending_question_ui = Some(questions.clone());
                    emit_state(
                        ctx,
                        AgentState::Working(Some(WorkingActivity::AskingUser(questions))),
                    )
                    .await;
                }
                // Unparseable: there is nothing to show the user and nothing to
                // answer with, so fail it rather than leave Codex waiting.
                None => {
                    tracing::warn!(
                        agent = %ctx.agent_id,
                        "codex requestUserInput contained no valid questions"
                    );
                    fail_server_request(
                        &request_id_for_error,
                        JSONRPC_INTERNAL_ERROR,
                        "requestUserInput contained no answerable questions",
                        &ctx.agent_id,
                        sink,
                    )
                    .await;
                }
            }
        }
        ELICITATION_REQUEST => answer_elicitation(&v, &params, &ctx.agent_id, sink).await,
        "error" => {
            if params.get("willRetry").and_then(Value::as_bool) == Some(true) {
                if let Some(turn) = exact_auth_retry_turn(&params, state) {
                    let epoch =
                        epoch_for_exact_active_turn(state, ctx, &turn.thread_id, &turn.turn_id);
                    let mut error = classify_codex_error(params.get("error"));
                    // Structured auth evidence is decisive for this fail-fast path.
                    error.kind = AgentErrorKind::AuthFailure;
                    // Additional details supply the provider cause displayed
                    // by the sign-in panel during a retry.
                    if let Some(details) = params
                        .pointer("/error/additionalDetails")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|details| !details.is_empty())
                        .or_else(|| {
                            params
                                .pointer("/error/data/additionalDetails")
                                .and_then(Value::as_str)
                                .map(str::trim)
                                .filter(|details| !details.is_empty())
                        })
                    {
                        error.message = Some(super::error_classify::truncate_scalars(
                            details,
                            ERROR_MESSAGE_MAX_CHARS,
                        ));
                    }
                    state.auth_hold = true;
                    state.wait_tracker.reset_turn(&turn);
                    report_turn_failure(state, ctx, Some(turn.clone()), error).await;
                    if let Err((error, _)) = send_turn_interrupt(
                        sink,
                        state,
                        &turn.thread_id,
                        &turn.turn_id,
                        epoch,
                        None,
                    )
                    .await
                    {
                        tracing::warn!(agent = %ctx.agent_id, %error, "codex auth interrupt send failed; holding auth failure");
                    }
                    return;
                }
            }
            if let Some(activity) = retrying_activity(&params, &mut state.retry_attempt) {
                // A retry re-runs the turn from scratch: the whole context is
                // re-sent for whatever the previous attempt had produced. Logged
                // so a retry storm is greppable rather than inferable from token
                // usage.
                let error = params
                    .get("error")
                    .map(Value::to_string)
                    .unwrap_or_else(|| "missing error details".to_string());
                tracing::warn!(
                    agent = %ctx.agent_id,
                    attempt = state.retry_attempt,
                    error = %error,
                    "codex retrying turn",
                );
                emit_state(ctx, AgentState::Working(Some(activity))).await;
            } else {
                // Codex is NOT retrying, so this notification is the end of the
                // road for the turn. It used to only log, which left the agent
                // sitting in whatever state it was already in — a provider
                // failure that reached nobody. Classify it and report it like
                // the other two error paths.
                let raw = params.get("error").filter(|v| !v.is_null());
                let classified = classify_codex_error(raw);
                let rendered = raw
                    .map(Value::to_string)
                    .unwrap_or_else(|| "missing error details".to_string());
                tracing::warn!(
                    agent = %ctx.agent_id,
                    kind = ?classified.kind,
                    provider_code = ?classified.provider_code,
                    error = %rendered,
                    "codex terminal error notification"
                );
                report_turn_failure(state, ctx, turn, classified).await;
            }
        }
        "item/agentMessage/delta" => {
            if let Some(item_id) = params.get("itemId").and_then(|s| s.as_str()) {
                if let Some(delta) = params.get("delta").and_then(|s| s.as_str()) {
                    let rid = response_id_for_item(state, item_id);
                    state.delta_buffer.push(rid, delta);
                }
            }
        }
        "item/started" => {
            let item = params.get("item").cloned().unwrap_or(Value::Null);
            let label = item_label(&item);
            if let Some(item_id) = item.get("id").and_then(|s| s.as_str()) {
                state
                    .active_items
                    .insert(item_id.to_string(), label.clone());
                tracing::debug!(
                    agent = %ctx.agent_id,
                    item_id = %item_id,
                    item = %label,
                    "codex item started",
                );
            }
            register_subagent_activity(state, ctx, &item);
            if let Some(turn) = turn.as_ref() {
                match item.get("type").and_then(Value::as_str) {
                    Some("userMessage") => record_steer_intake(state, ctx, turn, &item).await,
                    // Reasoning is not an answer and a hook prompt is not
                    // model output; anything else answers what was taken in.
                    Some("reasoning" | "hookPrompt") => {}
                    _ => answer_recorded_steers(state, turn),
                }
            }
            if let Some(activity) = classify_item_activity(&item) {
                if let Some(item_id) = item.get("id").and_then(Value::as_str) {
                    state
                        .active_activities
                        .push((item_id.to_string(), activity.clone()));
                }
                emit_state(ctx, AgentState::Working(Some(activity))).await;
            }
        }
        "item/completed" => {
            let item = params.get("item").cloned().unwrap_or(Value::Null);
            let item_type = item.get("type").and_then(|s| s.as_str()).unwrap_or("");
            let item_id = item
                .get("id")
                .and_then(|s| s.as_str())
                .unwrap_or("")
                .to_string();
            state.active_items.remove(&item_id);
            tracing::debug!(
                agent = %ctx.agent_id,
                item_id = %item_id,
                item = %item_label(&item),
                "codex item completed",
            );
            if item_type == "userMessage" {
                if let Some(turn) = turn.as_ref() {
                    record_steer_intake(state, ctx, turn, &item).await;
                }
            }
            // Only an item that advertised an activity retracts one. An
            // unclassified completion (reasoning, agentMessage) leaves whatever
            // is still running on screen.
            if let Some(position) = state
                .active_activities
                .iter()
                .position(|(id, _)| id == &item_id)
            {
                // Codex can run classified items in parallel, and the newest is
                // the one on screen. Completing an older one changes nothing the
                // user can see, so say nothing: re-emitting the same state would
                // restart the elapsed counter of an activity that never stopped.
                let was_on_screen = position + 1 == state.active_activities.len();
                state.active_activities.remove(position);
                if was_on_screen {
                    let restored = state.active_activities.last().map(|(_, a)| a.clone());
                    emit_state(ctx, AgentState::Working(restored)).await;
                }
            }

            if item_type == "agentMessage" {
                emit_agent_message_item(state, ctx, &item).await;
            }
            register_subagent_activity(state, ctx, &item);
            capture_codex_subagent_item(state, ctx, &item).await;
            let issuing_thread = item
                .get("senderThreadId")
                .and_then(Value::as_str)
                .or_else(|| params.get("threadId").and_then(Value::as_str))
                .unwrap_or(&state.thread_id)
                .to_string();
            let issuing_turn_id = item
                .get("turnId")
                .and_then(Value::as_str)
                .or_else(|| params.get("turnId").and_then(Value::as_str))
                .map(str::to_string)
                .or_else(|| {
                    (issuing_thread == state.thread_id)
                        .then(|| state.active_turn_id.clone())
                        .flatten()
                });
            let fallback = issuing_turn_id.map(|turn_id| IssuingTurn {
                thread_id: issuing_thread,
                turn_id,
            });
            if let Some((turn, decision)) = state
                .wait_tracker
                .observe_collab_item(fallback.as_ref(), &item)
            {
                apply_native_wait_decision(sink, state, ctx, turn, decision).await;
            }
            // Idle transition is deferred to `turn/completed`; intermediate
            // tool transitions would otherwise flicker the UI.
        }
        "mcpServer/startupStatus/updated" => {
            let field = |key: &str| params.get(key).and_then(Value::as_str).unwrap_or("");
            let (server, status, error) = (field("name"), field("status"), field("error"));
            tracing::info!(agent = %ctx.agent_id, server, status, error, "codex MCP startup status");
        }
        "turn/started" => {
            // The compaction's turn is open, so `active_turn_id` below takes
            // over as the gate.
            state.compact_starting = false;
            // Idempotent confirm: the `turn/start` response usually set
            // `active_turn_id` already. Adopt the notification's id only if we
            // don't have one (e.g. after a reconnect).
            if state.active_turn_id.is_none() {
                let turn = params.get("turn").cloned().unwrap_or(Value::Null);
                if let Some(tid) = turn.get("id").and_then(|s| s.as_str()) {
                    state.active_turn_id = Some(tid.to_string());
                }
            }
            adopt_in_flight_replay(state);
            if ctx.status_tx.borrow().turn_epoch.is_none() {
                ctx.activate_top_level_turn();
            }
            state.turn_starting = false;
            state.idle_withheld = false;
            state.retry_attempt = 0;
            state.turn_started_at = Some(Instant::now());
            state.emitted_agent_messages.clear();
            // Mark the turn active immediately. Text-only turns have no
            // tool-shaped item that would otherwise emit Working, so without
            // this transition the UI remains visibly Idle from InputSent until
            // the first response delta (or forever when the turn fails).
            let started_delivery_id = state.in_flight_delivery_id.take();
            ctx.resolve_delivery_started(started_delivery_id.clone());
            emit_state_with_delivery(
                ctx,
                AgentState::Working(
                    state
                        .pending_question_ui
                        .clone()
                        .map(WorkingActivity::AskingUser),
                ),
                started_delivery_id,
            )
            .await;
        }
        "turn/completed" => {
            if let Some(turn) = turn.as_ref() {
                if state.completed_turns.contains(turn)
                    || state
                        .active_turn_id
                        .as_ref()
                        .is_some_and(|active| active != &turn.turn_id)
                {
                    return;
                }
            }
            state.delta_buffer.flush_ctx(ctx).await;
            let turn_ms = state
                .turn_started_at
                .map(|t| t.elapsed().as_millis() as u64);
            let item_count = params
                .pointer("/turn/items")
                .and_then(Value::as_array)
                .map(Vec::len);
            tracing::info!(
                agent = %ctx.agent_id,
                turn_ms,
                item_count,
                retry_attempt = state.retry_attempt,
                "codex turn completed",
            );
            state.turn_started_at = None;
            let finalized = params
                .pointer("/turn/items")
                .and_then(Value::as_array)
                .map(Vec::as_slice)
                .unwrap_or_default();
            // Defensive fallback: app-server normally emits `item/completed`,
            // but the completed turn also carries finalized items (a summary of
            // the last agent message). Reconcile them so a dropped/missing item
            // notification cannot leave the transcript silent.
            for item in finalized {
                register_subagent_activity(state, ctx, item);
                capture_codex_subagent_item(state, ctx, item).await;
            }
            for item in finalized {
                if item.get("type").and_then(Value::as_str) == Some("agentMessage") {
                    emit_agent_message_item(state, ctx, item).await;
                }
            }
            // Retired only after the payload reconciliation above, which emits
            // each finalized message under the response id its deltas used.
            let ended_turn_id = params
                .pointer("/turn/id")
                .and_then(Value::as_str)
                .map(str::to_string)
                .or_else(|| state.active_turn_id.clone());
            let ended_status = params
                .pointer("/turn/status")
                .and_then(Value::as_str)
                .unwrap_or("unknown");
            retire_open_items(
                state,
                ctx,
                ended_turn_id.as_deref(),
                Some(ended_status),
                finalized,
            );
            if let Some(turn_id) = params
                .pointer("/turn/id")
                .and_then(Value::as_str)
                .or(state.active_turn_id.as_deref())
            {
                state.wait_tracker.reset_turn(&IssuingTurn {
                    thread_id: state.thread_id.clone(),
                    turn_id: turn_id.to_string(),
                });
            }
            state.active_turn_id = None;
            ctx.finish_top_level_turn();
            state.turn_starting = false;
            state.retry_attempt = 0;
            state.pending_user_input = None;
            state.pending_question_ui = None;
            // Force-flush the final cumulative usage regardless of the throttle
            // so the last figure of the turn is never dropped.
            flush_token_usage(state, ctx).await;
            state.emitted_subagent_responses.clear();
            let steer_end =
                if params.pointer("/turn/status").and_then(Value::as_str) == Some("interrupted") {
                    SteerTurnEnd::Interrupted
                } else {
                    SteerTurnEnd::Finished
                };
            let attributed = end_steered_turn(state, ctx, turn.as_ref(), steer_end).await;
            let already_reported = turn
                .as_ref()
                .is_some_and(|turn| state.failure_for(turn).is_some());
            if let Some(turn) = turn.as_ref() {
                remember_completed_turn(state, turn.clone());
            }
            if already_reported || state.auth_hold {
                // Terminal cleanup preserves the authentication-recovery hold.
                emit_current_state_proofs(ctx, attributed).await;
                return;
            }
            if let Some(kind) = failed_turn_error_kind(&params) {
                let error = params
                    .pointer("/turn/error")
                    .map(Value::to_string)
                    .unwrap_or_else(|| "missing error details".to_string());
                tracing::warn!(
                    agent = %ctx.agent_id,
                    error = %error,
                    "codex turn failed"
                );
                report_turn_failure(state, ctx, turn, kind).await;
                emit_current_state_proofs(ctx, attributed).await;
            } else if next_turn_owed(state) {
                // The owed input starts the next turn right away; an Idle
                // between the two would only be stale on arrival.
                state.idle_withheld = true;
                emit_current_state_proofs(ctx, attributed).await;
                maybe_refresh_usage(sink, state).await;
            } else {
                // Idle only while the required MCP tools are callable. It
                // carries the proof of each steer the finished turn recorded.
                if attributed.is_empty() {
                    emit_state(ctx, AgentState::Idle).await;
                }
                for delivery_attempt_id in attributed {
                    emit_state_with_delivery(ctx, AgentState::Idle, Some(delivery_attempt_id))
                        .await;
                }
                // Codex only pushes rate-limit updates while working; refresh
                // once on idle (min-interval guarded) so usage doesn't go stale.
                maybe_refresh_usage(sink, state).await;
            }
        }
        "thread/tokenUsage/updated" => {
            let token_usage = params.get("tokenUsage");
            if let Some(total) = token_usage.and_then(|tu| tu.get("total")) {
                let usage = token_usage_from_total(total);
                state.last_seen_token_usage = Some(usage.clone());
                let now = Instant::now();
                let due = state
                    .last_token_emit_at
                    .is_none_or(|t| now.duration_since(t) >= TOKEN_THROTTLE);
                if due {
                    state.last_token_emit_at = Some(now);
                    let _ = ctx
                        .signal_tx
                        .send(Signal::TokenUsage {
                            agent_id: ctx.agent_id.clone(),
                            execution_generation: ctx.execution_generation,
                            spawn_incarnation_id: crate::engine::signal_identity(&ctx.status_tx).0,
                            usage,
                        })
                        .await;
                }
            }
            if let Some(ctx_max) = token_usage
                .and_then(|tu| tu.get("modelContextWindow"))
                .and_then(|v| v.as_i64())
            {
                let current = token_usage
                    .and_then(|tu| tu.get("last"))
                    .map(|t| i64_field(t, "inputTokens"))
                    .unwrap_or(0);
                let used = u64::try_from(current).unwrap_or(0);
                let max = u64::try_from(ctx_max).unwrap_or(0);
                // Dedup: only emit when used, max or the compaction count
                // actually changed.
                let compactions = rollout_compactions(state);
                if state.last_context != Some((used, max, compactions)) {
                    state.last_context = Some((used, max, compactions));
                    let _ = ctx
                        .signal_tx
                        .send(Signal::ContextLength {
                            agent_id: ctx.agent_id.clone(),
                            execution_generation: ctx.execution_generation,
                            spawn_incarnation_id: crate::engine::signal_identity(&ctx.status_tx).0,
                            turn_epoch: Some(crate::engine::signal_identity(&ctx.status_tx).1),
                            tokens_used: used,
                            tokens_max: max,
                            compactions: Some(compactions),
                        })
                        .await;
                }
            }
        }
        "account/rateLimits/updated" => {
            let snapshot = params.get("rateLimits").unwrap_or(&params);
            if let Some(primary) = parse_rate_limit_window(snapshot.get("primary")) {
                state.rate_limit_primary = Some(primary);
            }
            if let Some(secondary) = parse_rate_limit_window(snapshot.get("secondary")) {
                state.rate_limit_secondary = Some(secondary);
            }
            emit_usage_report_if_changed(state, ctx).await;
        }
        // Any OTHER server→client request (`item/*/requestApproval`,
        // `item/tool/call`, `attestation/generate`, …). We have no handler, but
        // Codex blocks the turn until it gets an answer, so reject explicitly
        // instead of dropping the frame — closing the deadlock class rather
        // than one method at a time.
        _ if is_server_request(&v) => {
            reject_server_request(&v, &ctx.agent_id, sink).await;
        }
        // `thread/started` already mirrored by our post-`thread/start`
        // emission. Other thread/item lifecycle frames (status, archive, …)
        // are notifications, not requests: nothing is waiting on a reply.
        _ => {}
    }
}

/// Force-emit the most recent cumulative usage (used at the turn boundary so
/// the final figure survives the `TokenUsage` throttle). Resets the throttle
/// clock so a further post-completion usage frame is not silently swallowed.
async fn flush_token_usage(state: &mut CodexState, ctx: &HttpProtocolCtx) {
    if let Some(usage) = state.last_seen_token_usage.clone() {
        state.last_token_emit_at = None;
        let _ = ctx
            .signal_tx
            .send(Signal::TokenUsage {
                agent_id: ctx.agent_id.clone(),
                execution_generation: ctx.execution_generation,
                spawn_incarnation_id: crate::engine::signal_identity(&ctx.status_tx).0,
                usage,
            })
            .await;
    }
}

async fn emit_agent_message_item(state: &mut CodexState, ctx: &HttpProtocolCtx, item: &Value) {
    let item_id = item.get("id").and_then(Value::as_str).unwrap_or("");
    if !state.emitted_agent_messages.insert(item_id.to_string()) {
        return;
    }
    state.delta_buffer.flush_ctx(ctx).await;
    let rid = response_id_for_item(state, item_id);
    let final_text = item
        .get("text")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    // A tool-only turn carries no text. Emitting the empty message would draw
    // a blank chat bubble AND erase the turn's streamed deltas — the control
    // plane drops deltas superseded by a finalized AgentMessage on the same
    // response id, so an empty final swallows text that did arrive. Staying
    // quiet leaves those deltas standing.
    if final_text.is_empty() {
        return;
    }
    if state.emitted_subagent_responses.contains(&final_text) {
        return;
    }
    let _ = ctx
        .signal_tx
        .send(Signal::AgentMessage {
            agent_id: ctx.agent_id.clone(),
            execution_generation: ctx.execution_generation,
            spawn_incarnation_id: crate::engine::signal_identity(&ctx.status_tx).0,
            turn_epoch: Some(crate::engine::signal_identity(&ctx.status_tx).1),
            response_id: rid,
            text: final_text,
            usage: None,
        })
        .await;
}

impl CodexState {
    fn failure_for(&self, turn: &IssuingTurn) -> Option<&IssuingTurn> {
        self.reported_turn_failures
            .iter()
            .find(|reported| *reported == turn)
    }

    fn active_terminal_failure(&self) -> bool {
        self.active_turn_id.as_ref().is_some_and(|turn_id| {
            self.failure_for(&IssuingTurn {
                thread_id: self.thread_id.clone(),
                turn_id: turn_id.clone(),
            })
            .is_some()
        })
    }
}

/// Record an `item/completed` the stale-turn guard discarded. The CLI can
/// finish an item after its turn ended (a unified-exec command's exit watcher
/// reports against the turn that spawned it); the adapter has nothing left to
/// attach it to, so it only leaves a trace. A dropped agent message with text
/// is output the transcript never shows, hence the warning.
fn log_dropped_item_completion(ctx: &HttpProtocolCtx, params: &Value, turn: Option<&IssuingTurn>) {
    let Some(item) = params.get("item") else {
        return;
    };
    let item_id = item.get("id").and_then(Value::as_str).unwrap_or("");
    let label = item_label(item);
    let turn_id = turn.map_or("", |turn| turn.turn_id.as_str());
    let lost_text = item.get("type").and_then(Value::as_str) == Some("agentMessage")
        && item
            .get("text")
            .and_then(Value::as_str)
            .is_some_and(|text| !text.is_empty());
    if lost_text {
        tracing::warn!(
            agent = %ctx.agent_id,
            item_id,
            item = %label,
            turn_id,
            "codex dropped item completion for an inactive turn",
        );
    } else {
        tracing::debug!(
            agent = %ctx.agent_id,
            item_id,
            item = %label,
            turn_id,
            "codex dropped item completion for an inactive turn",
        );
    }
}

fn notification_turn(params: &Value, state: &CodexState) -> Option<IssuingTurn> {
    let turn_id = params
        .get("turnId")
        .and_then(Value::as_str)
        .or_else(|| params.pointer("/turn/id").and_then(Value::as_str))
        .or(state.active_turn_id.as_deref())?;
    Some(IssuingTurn {
        thread_id: params
            .get("threadId")
            .and_then(Value::as_str)
            .unwrap_or(&state.thread_id)
            .to_string(),
        turn_id: turn_id.to_string(),
    })
}

/// Only explicit provider identities and structured evidence can cancel a turn.
fn exact_auth_retry_turn(params: &Value, state: &CodexState) -> Option<IssuingTurn> {
    let thread_id = params.get("threadId")?.as_str()?;
    let turn_id = params.get("turnId")?.as_str()?;
    if thread_id != state.thread_id || state.active_turn_id.as_deref() != Some(turn_id) {
        return None;
    }
    let error = params.get("error")?;
    if codex_error_info(error).is_some_and(|code| code.eq_ignore_ascii_case("unauthorized"))
        || matches!(codex_error_status(error), Some(401 | 403))
    {
        Some(IssuingTurn {
            thread_id: thread_id.to_string(),
            turn_id: turn_id.to_string(),
        })
    } else {
        None
    }
}

fn remember_completed_turn(state: &mut CodexState, turn: IssuingTurn) {
    if !state.completed_turns.contains(&turn) {
        state.completed_turns.push_back(turn);
        if state.completed_turns.len() > TERMINAL_TURN_HISTORY {
            state.completed_turns.pop_front();
        }
    }
}

async fn report_turn_failure(
    state: &mut CodexState,
    ctx: &HttpProtocolCtx,
    turn: Option<IssuingTurn>,
    error: AgentError,
) {
    state.auth_hold |= error.kind == AgentErrorKind::AuthFailure;
    if let Some(turn) = turn {
        if state.failure_for(&turn).is_some() {
            return;
        }
        state.reported_turn_failures.push_back(turn);
        if state.reported_turn_failures.len() > TERMINAL_TURN_HISTORY {
            state.reported_turn_failures.pop_front();
        }
    }
    emit_state(ctx, AgentState::Errored(error)).await;
}

fn retrying_activity(params: &Value, attempt: &mut u32) -> Option<WorkingActivity> {
    if params.get("willRetry").and_then(Value::as_bool) != Some(true) {
        return None;
    }
    *attempt = attempt.saturating_add(1);
    let reason = params
        .pointer("/error/message")
        .and_then(Value::as_str)
        .or_else(|| params.get("error").and_then(Value::as_str))
        .unwrap_or("Codex request failed; retrying")
        .to_string();
    Some(WorkingActivity::Retrying {
        reason,
        attempt: *attempt,
        max: None,
    })
}

/// Codex counts the WHOLE prompt in `inputTokens` and reports `cachedInputTokens`
/// as the slice of it that hit the cache — its own rollout arithmetic proves it,
/// `inputTokens + outputTokens == totalTokens` with cached inside the input term.
/// `TokenUsage` uses the other convention (Anthropic's): input, cache read and
/// cache write are DISJOINT slices, and every consumer adds them back up — the
/// sidebar's cache-hit rate is `cacheRead / (input + cacheRead + cacheWrite)`.
/// Copying both fields through verbatim therefore counted the cached tokens
/// twice and pinned the displayed hit rate near 50%. Keep only the non-cached
/// remainder here so codex agents are comparable with every other adapter.
fn token_usage_from_total(total: &Value) -> TokenUsage {
    let prompt_tokens = u64::try_from(i64_field(total, "inputTokens")).unwrap_or(0);
    let cache_read = u64::try_from(i64_field(total, "cachedInputTokens")).unwrap_or(0);
    let cache_write = u64::try_from(i64_field(total, "cacheWriteInputTokens")).unwrap_or(0);
    TokenUsage {
        input_tokens: prompt_tokens
            .saturating_sub(cache_read)
            .saturating_sub(cache_write),
        output_tokens: u64::try_from(i64_field(total, "outputTokens")).unwrap_or(0),
        cache_read_input_tokens: cache_read,
        cache_creation_input_tokens: cache_write,
    }
}

fn parse_user_input_request(
    request_id: Value,
    params: &Value,
) -> Option<(PendingUserInput, Vec<UserQuestion>)> {
    let values = params.get("questions")?.as_array()?;
    let mut pending_questions = Vec::new();
    let mut user_questions = Vec::new();

    for question in values {
        let id = question.get("id")?.as_str()?.to_string();
        let title = question
            .get("question")
            .and_then(Value::as_str)
            .unwrap_or("Codex needs your input")
            .to_string();
        let option_labels: Vec<String> = question
            .get("options")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|option| option.get("label").and_then(Value::as_str))
            .map(str::to_string)
            .collect();
        let mut options: Vec<QuestionOption> = option_labels
            .iter()
            .enumerate()
            .map(|(index, label)| QuestionOption {
                number: u32::try_from(index + 1).unwrap_or(u32::MAX),
                label: label.clone(),
                is_free_text: false,
                checked: false,
            })
            .collect();
        options.push(QuestionOption {
            number: u32::try_from(options.len() + 1).unwrap_or(u32::MAX),
            label: "Other".to_string(),
            is_free_text: true,
            checked: false,
        });
        pending_questions.push(PendingQuestion { id, option_labels });
        user_questions.push(UserQuestion {
            title,
            options,
            multi_select: false,
        });
    }

    if pending_questions.is_empty() {
        return None;
    }
    Some((
        PendingUserInput {
            request_id,
            questions: pending_questions,
        },
        user_questions,
    ))
}

async fn respond_to_user_input(
    sink: &mut WsSink,
    state: &mut CodexState,
    answers: &[QuestionAnswer],
) -> std::result::Result<bool, String> {
    let Some(pending) = state.pending_user_input.as_ref() else {
        return Ok(false);
    };
    let mut response_answers = serde_json::Map::new();
    for (question, answer) in pending.questions.iter().zip(answers) {
        let values = answer_strings(question, answer);
        response_answers.insert(question.id.clone(), json!({ "answers": values }));
    }
    let frame = json!({
        "id": pending.request_id,
        "result": { "answers": response_answers },
    });
    send_bounded(
        sink,
        Message::Text(frame.to_string().into()),
        "codex user input response send",
    )
    .await
    .map_err(|e| format!("ws send requestUserInput response: {e}"))?;
    state.pending_user_input = None;
    state.pending_question_ui = None;
    Ok(true)
}

fn answer_strings(question: &PendingQuestion, answer: &QuestionAnswer) -> Vec<String> {
    match answer {
        QuestionAnswer::SelectOption { option } => option
            .checked_sub(1)
            .and_then(|index| usize::try_from(index).ok())
            .and_then(|index| question.option_labels.get(index))
            .cloned()
            .into_iter()
            .collect(),
        QuestionAnswer::SelectOptions { options } => options
            .iter()
            .filter_map(|option| option.checked_sub(1))
            .filter_map(|index| usize::try_from(index).ok())
            .filter_map(|index| question.option_labels.get(index).cloned())
            .collect(),
        QuestionAnswer::FreeText { text } => vec![text.clone()],
    }
}

/// Learn a subagent's thread id from a `subAgentActivity` item on the PARENT's
/// stream. This is the only place Codex names a child spawned through
/// `spawn_agent`: the item carries `agentThreadId` + `agentPath` but no result,
/// so the result itself has to come from the child thread's own frames.
fn register_subagent_activity(state: &mut CodexState, ctx: &HttpProtocolCtx, item: &Value) {
    if item.get("type").and_then(Value::as_str) != Some("subAgentActivity") {
        return;
    }
    let (Some(thread_id), Some(path)) = (
        item.get("agentThreadId").and_then(Value::as_str),
        item.get("agentPath").and_then(Value::as_str),
    ) else {
        return;
    };
    if state
        .subagent_paths
        .insert(thread_id.to_string(), path.to_string())
        .is_none()
    {
        tracing::info!(
            agent = %ctx.agent_id,
            subagent_thread = %thread_id,
            agent_path = %path,
            "codex subagent registered"
        );
    }
    match item.get("kind").and_then(Value::as_str) {
        Some("started" | "interacted") => state.wait_tracker.note_child_state(thread_id, "running"),
        Some("interrupted") => state
            .wait_tracker
            .note_child_state(thread_id, "interrupted"),
        _ => {}
    }
}

/// Handle a notification belonging to a spawned subagent thread rather than the
/// agent's own. Nothing here drives parent state; the child's `turn/completed`
/// is what surfaces its result as one `SubagentMessage`.
async fn handle_child_notification(
    state: &mut CodexState,
    ctx: &HttpProtocolCtx,
    child_thread_id: &str,
    method: &str,
    params: &Value,
) {
    state.child_threads_seen.insert(child_thread_id.to_string());
    match method {
        "turn/started" | "item/started" => {
            state
                .wait_tracker
                .note_child_state(child_thread_id, "running");
        }
        // Remember the child's latest finalized message; the last one before
        // `turn/completed` is the answer `wait_agent` returns to the parent.
        "item/completed" => {
            if let Some(item) = params.get("item") {
                record_child_message(state, child_thread_id, item);
            }
        }
        "turn/completed" => {
            let status = params
                .pointer("/turn/status")
                .and_then(Value::as_str)
                .unwrap_or("unknown");
            state.wait_tracker.note_child_state(child_thread_id, status);
            if status != "completed" {
                return;
            }
            // Reconcile against the completed turn's items too, so a dropped
            // `item/completed` cannot leave the child's result empty.
            if let Some(items) = params.pointer("/turn/items").and_then(Value::as_array) {
                for item in items {
                    record_child_message(state, child_thread_id, item);
                }
            }
            let turn_id = params
                .pointer("/turn/id")
                .and_then(Value::as_str)
                .unwrap_or("");
            // One report per child TURN, not per child: `followup_task` reuses a
            // live subagent, so every round has to produce its own evidence.
            if !state
                .emitted_subagent_turns
                .insert(format!("{child_thread_id}\u{0}{turn_id}"))
            {
                return;
            }
            tracing::info!(
                agent = %ctx.agent_id,
                subagent_thread = %child_thread_id,
                turn = %turn_id,
                "codex subagent turn completed"
            );
            emit_subagent_message(state, ctx, child_thread_id).await;
        }
        _ => {}
    }
}

/// Concatenated `text` parts of an item's `content` array.
fn item_content_text(item: &Value) -> String {
    item.get("content")
        .and_then(Value::as_array)
        .map(|parts| {
            parts
                .iter()
                .filter_map(|part| part.get("text").and_then(Value::as_str))
                .collect::<Vec<_>>()
                .join("")
        })
        .unwrap_or_default()
}

/// Record what happened on a child thread: the prompt it was handed, and the
/// answer it produced.
///
/// The prompt arrives as a plain `userMessage` on the CHILD's own thread —
/// Codex relays `spawn_agent`'s message into the child as ordinary turn input,
/// so the child's stream carries the query verbatim. Reading it here is what
/// makes the prompt independent of the parent: the only other plaintext copy is
/// `collabAgentToolCall.prompt`, a surface some builds do not emit at all (see
/// `capture_codex_subagent_item`), and where it is missing the UI renders a
/// subagent with no query.
///
/// The answer is the child's terminal `agentMessage`. An explicit `commentary`
/// phase is mid-turn narration, not a result: crediting it would let a child
/// that never reached a final answer still satisfy the control plane's
/// validation gates, which accept any `SubagentMessage` as proof a review ran.
/// An ABSENT phase still counts — providers do not classify consistently.
fn record_child_message(state: &mut CodexState, child_thread_id: &str, item: &Value) {
    match item.get("type").and_then(Value::as_str) {
        Some("userMessage") => {
            let text = item_content_text(item);
            if text.is_empty() {
                return;
            }
            state
                .subagent_prompts
                .insert(child_thread_id.to_string(), text);
        }
        Some("agentMessage") => {
            let text = item.get("text").and_then(Value::as_str).unwrap_or("");
            if text.is_empty() || item.get("phase").and_then(Value::as_str) == Some("commentary") {
                return;
            }
            state
                .subagent_last_text
                .insert(child_thread_id.to_string(), text.to_string());
        }
        _ => {}
    }
}

async fn emit_subagent_message(
    state: &mut CodexState,
    ctx: &HttpProtocolCtx,
    child_thread_id: &str,
) {
    let response = state.subagent_last_text.remove(child_thread_id);
    if let Some(text) = response.as_ref() {
        state.emitted_subagent_responses.insert(text.clone());
    } else {
        // The control plane's validation gates treat this signal as proof a
        // review ran, so a result-less report is worth seeing in the logs.
        tracing::warn!(
            agent = %ctx.agent_id,
            subagent_thread = %child_thread_id,
            "codex subagent finished without a final message"
        );
    }
    let description = response
        .clone()
        .or_else(|| state.subagent_paths.get(child_thread_id).cloned())
        .unwrap_or_else(|| "Codex subagent completed".to_string());
    let _ = ctx
        .signal_tx
        .send(Signal::SubagentMessage {
            agent_id: ctx.agent_id.clone(),
            execution_generation: ctx.execution_generation,
            spawn_incarnation_id: crate::engine::signal_identity(&ctx.status_tx).0,
            turn_epoch: Some(crate::engine::signal_identity(&ctx.status_tx).1),
            subagent_id: child_thread_id.to_string(),
            agent_type: "codex".to_string(),
            description,
            usage: None,
            prompt: state.subagent_prompts.get(child_thread_id).cloned(),
            response,
            token_usage: None,
        })
        .await;
}

/// Fallback for the `collabAgentToolCall` surface (`spawnAgent`/`wait`), which
/// reports a child's state on the PARENT's stream. Codex's `spawn_agent` tools
/// do not produce these items — that flow is covered by
/// `handle_child_notification` — so this only fires for a child whose own frames
/// were never seen.
async fn capture_codex_subagent_item(state: &mut CodexState, ctx: &HttpProtocolCtx, item: &Value) {
    if item.get("type").and_then(Value::as_str) != Some("collabAgentToolCall") {
        return;
    }
    let tool = item.get("tool").and_then(Value::as_str).unwrap_or("");
    if tool == "spawnAgent" {
        let prompt = item
            .get("prompt")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        for thread_id in string_array(item.get("receiverThreadIds")) {
            state.subagent_prompts.insert(thread_id, prompt.clone());
        }
    }
    if tool != "wait" {
        return;
    }
    let Some(agent_states) = item.get("agentsStates").and_then(Value::as_object) else {
        return;
    };
    let item_id = item.get("id").and_then(Value::as_str).unwrap_or("");
    for (thread_id, agent_state) in agent_states {
        // Keyed by the WAIT item, not by the child: a child that is waited on
        // again after a follow-up must report again. `item/completed` and the
        // `turn/completed` reconcile pass carry the same item id, so a replayed
        // item is still deduped.
        if agent_state.get("status").and_then(Value::as_str) != Some("completed")
            || state.child_threads_seen.contains(thread_id)
            || !state
                .emitted_subagents
                .insert(format!("{item_id}\u{0}{thread_id}"))
        {
            continue;
        }
        let response = agent_state
            .get("message")
            .and_then(Value::as_str)
            .map(str::to_string);
        if let Some(text) = response.as_ref() {
            state.emitted_subagent_responses.insert(text.clone());
        }
        let description = response
            .clone()
            .unwrap_or_else(|| "Codex subagent completed".to_string());
        let _ = ctx
            .signal_tx
            .send(Signal::SubagentMessage {
                agent_id: ctx.agent_id.clone(),
                execution_generation: ctx.execution_generation,
                spawn_incarnation_id: crate::engine::signal_identity(&ctx.status_tx).0,
                turn_epoch: Some(crate::engine::signal_identity(&ctx.status_tx).1),
                subagent_id: thread_id.clone(),
                agent_type: "codex".to_string(),
                description,
                usage: None,
                prompt: state.subagent_prompts.get(thread_id).cloned(),
                response,
                token_usage: None,
            })
            .await;
    }
}

fn string_array(value: Option<&Value>) -> Vec<String> {
    value
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(str::to_string)
        .collect()
}

fn parse_rate_limit_window(value: Option<&Value>) -> Option<UsageWindow> {
    let value = value?;
    let used = value.get("usedPercent")?.as_i64()?.clamp(0, 100) as u8;
    let resets_at = value
        .get("resetsAt")
        .and_then(Value::as_i64)
        .and_then(|seconds| chrono::DateTime::from_timestamp(seconds, 0));
    // The control plane accepts only a positive window length; Codex reports 0 for an unknown one.
    let window_duration_mins = value
        .get("windowDurationMins")
        .and_then(Value::as_u64)
        .filter(|mins| *mins > 0);
    Some(UsageWindow {
        utilization_pct: used,
        resets_at,
        window_duration_mins,
    })
}

/// Everything a consumer of `CodexUsageReport` reads from one window:
/// percentage, window length, reset time floored to the minute.
type UsageKey = (u8, Option<u64>, Option<i64>);

fn usage_window_key(window: &UsageWindow) -> UsageKey {
    (
        window.utilization_pct,
        window.window_duration_mins,
        window.resets_at.map(|t| t.timestamp().div_euclid(60)),
    )
}

/// Emit `CodexUsageReport` only when the windows changed in a way anyone can
/// see. Codex pushes `account/rateLimits/updated` repeatedly during a turn with
/// the same percentages, and each report costs a WebSocket frame plus a fenced
/// read-modify-write of `runtimes.lastUsage` in the control plane.
async fn emit_usage_report_if_changed(state: &mut CodexState, ctx: &HttpProtocolCtx) {
    let key = (
        state.rate_limit_primary.as_ref().map(usage_window_key),
        state.rate_limit_secondary.as_ref().map(usage_window_key),
    );
    if state.last_usage_key.as_ref() == Some(&key) {
        return;
    }
    // Commit the key only once the report is durably out. A failed persist
    // means the control plane never saw these numbers, and `runtimes.lastUsage`
    // would then stay stale until the percentage or the reset minute moves —
    // recording the key up front would suppress every retry in between.
    match ctx
        .signal_tx
        .send(Signal::CodexUsageReport {
            primary: state.rate_limit_primary.clone(),
            secondary: state.rate_limit_secondary.clone(),
            captured_at: SystemTime::now(),
        })
        .await
    {
        Ok(_) => state.last_usage_key = Some(key),
        Err(err) => tracing::warn!(
            agent = %ctx.agent_id,
            %err,
            "codex usage report not emitted; retrying on the next provider report"
        ),
    }
}

/// Extract and classify a v2 `turn/completed` failure.
///
/// Codex reports model/API failures in `params.turn.error`, not as JSON-RPC
/// response errors. Ignoring this field incorrectly turns rejected
/// credentials into a normal Idle transition and prevents the control plane
/// from offering auth recovery.
fn failed_turn_error_kind(params: &Value) -> Option<AgentError> {
    let turn = params.get("turn")?;
    if turn.get("status").and_then(Value::as_str) != Some("failed") {
        return None;
    }
    Some(classify_codex_error(
        turn.get("error").filter(|value| !value.is_null()),
    ))
}

/// Pull `codexErrorInfo`, an HTTP status, and the message out of a codex error
/// object and classify them.
///
/// The whole object used to be flattened with `Value::to_string()` and matched
/// as prose, which is how a message containing "generate" became a rate limit.
/// The discriminant was in hand the entire time.
fn classify_codex_error(error: Option<&Value>) -> AgentError {
    let Some(error) = error else {
        return AgentError {
            kind: AgentErrorKind::Unknown,
            provider_code: None,
            message: Some("Codex reported an error with no details".to_string()),
        };
    };

    let code = codex_error_info(error);
    let status = codex_error_status(error);
    let message = error
        .pointer("/data/message")
        .and_then(Value::as_str)
        .or_else(|| error.get("message").and_then(Value::as_str))
        .map(str::to_string)
        // No `message` field: fall back to the object itself so the detail is
        // not lost, but as `message` only — it can no longer decide the kind
        // ahead of the discriminant.
        .unwrap_or_else(|| error.to_string());

    let mut evidence: Vec<ErrorEvidence<'_>> = Vec::with_capacity(3);
    if let Some(code) = code.as_deref() {
        evidence.push(ErrorEvidence::Code(code));
    }
    if let Some(status) = status {
        evidence.push(ErrorEvidence::Status(status));
    }
    if !message.is_empty() {
        evidence.push(ErrorEvidence::Text(&message));
    }

    let classified = classify(&evidence).unwrap_or_else(|| AgentError {
        kind: AgentErrorKind::Unknown,
        provider_code: code
            .as_deref()
            .map(|c| crate::adapter::error_classify::truncate_scalars(c, PROVIDER_CODE_MAX_CHARS)),
        message: Some(crate::adapter::error_classify::truncate_scalars(
            &message,
            ERROR_MESSAGE_MAX_CHARS,
        )),
    });
    match classified.kind {
        AgentErrorKind::QuotaExceeded(None) => AgentError {
            kind: AgentErrorKind::QuotaExceeded(codex_usage_reset_at(
                &message,
                chrono::Local::now(),
            )),
            ..classified
        },
        _ => classified,
    }
}

/// How far behind `now` a time-only codex reset may read and still be the one
/// codex meant. See [`codex_usage_reset_at`].
const CODEX_RESET_SLACK: chrono::Duration = chrono::Duration::minutes(2);

/// The reset instant of a codex usage limit, read back out of its message.
///
/// The app-server sends `usageLimitExceeded` as a unit variant, so the
/// `resets_at` codex had is gone by the time it reaches us; the only copy left
/// is the one `format_retry_timestamp` (`protocol/src/error.rs:540-551` at
/// `0b4f8609`) printed into the prose: "… try again at 2:54 PM." when the reset
/// falls on the same local day, "… try again at Sep 10th, 2026 4:54 PM."
/// otherwise. Both shapes are in production events.
///
/// Codex formats in its own `Local` zone, and it is our child process with no
/// `TZ` of its own, so reading the text back in the runtime's local zone
/// recovers the instant it started from. `now` must be in that zone; it is a
/// parameter so tests can pin both the clock and the zone.
///
/// A time-only reset belongs to the day codex formatted it on, and codex only
/// prints one for a reset still ahead of it. That day is `now`'s unless a
/// local midnight fell between the two, and then yesterday's reading is the
/// one that is not yet past. [`CODEX_RESET_SLACK`] covers the seconds `%M`
/// drops and the delivery delay.
fn codex_usage_reset_at<Tz: chrono::TimeZone>(
    message: &str,
    now: chrono::DateTime<Tz>,
) -> Option<chrono::DateTime<chrono::Utc>> {
    const MARKER: &str = "try again at ";
    let start = message.to_ascii_lowercase().rfind(MARKER)? + MARKER.len();
    let stamp = message[start..].trim().trim_end_matches('.').trim();
    let parse_time = |s: &str| chrono::NaiveTime::parse_from_str(s.trim(), "%I:%M %p").ok();

    let local = match stamp.split_once(", ") {
        Some((month_day, year_time)) => {
            let (month, day) = month_day.trim().split_once(' ')?;
            let day = ["st", "nd", "rd", "th"]
                .iter()
                .find_map(|suffix| day.strip_suffix(suffix))?;
            let (year, time) = year_time.trim().split_once(' ')?;
            let date =
                chrono::NaiveDate::parse_from_str(&format!("{month} {day} {year}"), "%b %d %Y")
                    .ok()?;
            date.and_time(parse_time(time)?)
        }
        None => {
            let today = now.date_naive().and_time(parse_time(stamp)?);
            let yesterday = today - chrono::Duration::days(1);
            if yesterday >= now.naive_local() - CODEX_RESET_SLACK {
                yesterday
            } else {
                today
            }
        }
    };
    now.timezone()
        .from_local_datetime(&local)
        .earliest()
        .map(|at| at.with_timezone(&chrono::Utc))
}

/// Read `codexErrorInfo`, accepting either nesting and both serde shapes.
///
/// The app-server enum mixes unit variants (serialized as a bare string,
/// `"unauthorized"`) with struct variants that carry `httpStatusCode`
/// (serialized as a single-key object, `{"httpConnectionFailed":{...}}`).
fn codex_error_info(error: &Value) -> Option<String> {
    let raw = error
        .get("codexErrorInfo")
        .or_else(|| error.pointer("/data/codexErrorInfo"))?;
    match raw {
        Value::String(s) => Some(s.clone()),
        Value::Object(map) if map.len() == 1 => map.keys().next().cloned(),
        _ => None,
    }
}

fn codex_error_status(error: &Value) -> Option<u16> {
    [
        "/httpStatusCode",
        "/data/httpStatusCode",
        "/status",
        "/data/status",
    ]
    .iter()
    .find_map(|p| error.pointer(p).and_then(Value::as_u64))
    .or_else(|| {
        // Struct variants park the status inside the single-key object:
        // {"httpConnectionFailed": {"httpStatusCode": 503}}.
        error
            .get("codexErrorInfo")
            .or_else(|| error.pointer("/data/codexErrorInfo"))
            .and_then(Value::as_object)
            .and_then(|m| m.values().next())
            .and_then(|v| v.get("httpStatusCode"))
            .and_then(Value::as_u64)
    })
    .and_then(|n| u16::try_from(n).ok())
}

fn i64_field(v: &Value, key: &str) -> i64 {
    v.get(key).and_then(|n| n.as_i64()).unwrap_or(0)
}

fn strip_matching_outer_quotes(value: &str) -> &str {
    let value = value.trim();
    if value.len() < 2 {
        return value;
    }
    let first = value.as_bytes()[0];
    let last = value.as_bytes()[value.len() - 1];
    if first == last && (first == b'\'' || first == b'"') {
        value[1..value.len() - 1].trim()
    } else {
        value
    }
}

/// Codex app-server reports shell commands using their launcher, commonly
/// `/bin/bash -lc '…'`. Surface the command the launcher is running rather
/// than the unhelpful launcher path.
fn unwrap_shell_command(command: &str) -> &str {
    let command = command.trim();
    for shell in ["/bin/bash", "/bin/zsh", "/bin/sh", "bash", "zsh", "sh"] {
        let Some(rest) = command.strip_prefix(shell) else {
            continue;
        };
        if !rest.chars().next().is_some_and(char::is_whitespace) {
            continue;
        }
        let rest = rest.trim_start();
        for flag in ["-lc", "-c"] {
            let Some(payload) = rest.strip_prefix(flag) else {
                continue;
            };
            if payload.chars().next().is_some_and(char::is_whitespace) {
                return strip_matching_outer_quotes(payload);
            }
        }
    }
    command
}

fn is_sensitive_name(value: &str) -> bool {
    let value = value
        .trim_matches(|c: char| c == '-' || c == '\'' || c == '"')
        .replace('-', "_")
        .to_ascii_uppercase();
    [
        "TOKEN",
        "SECRET",
        "PASSWORD",
        "PASSWD",
        "API_KEY",
        "PRIVATE_KEY",
        "CREDENTIAL",
    ]
    .iter()
    .any(|needle| value.contains(needle))
}

/// Activity previews are persisted and shown in the browser, so do not copy
/// obvious secret values out of command-line flags or environment assignments.
fn redact_command_preview(command: &str) -> String {
    let mut preview = Vec::new();
    let mut redact_next = false;
    for token in command.split_whitespace() {
        if redact_next {
            preview.push("••••".to_string());
            redact_next = false;
            continue;
        }

        if let Some((name, _value)) = token.split_once('=') {
            if is_sensitive_name(name) {
                preview.push(format!("{name}=••••"));
                continue;
            }
        }

        if is_sensitive_name(token) {
            preview.push(token.to_string());
            redact_next = true;
            continue;
        }

        preview.push(token.to_string());
    }
    preview.join(" ")
}

fn truncate_activity_preview(value: &str) -> String {
    if value.chars().count() <= COMMAND_ACTIVITY_PREVIEW_CHARS {
        return value.to_string();
    }
    let mut out: String = value
        .chars()
        .take(COMMAND_ACTIVITY_PREVIEW_CHARS - 1)
        .collect();
    out.push('…');
    out
}

fn significant_command_words(command: &str) -> Vec<&str> {
    let segment = command
        .split("&&")
        .map(str::trim)
        .find(|segment| {
            let head = segment.split_whitespace().next().unwrap_or("");
            !matches!(head, "cd" | "export" | "unset" | "ulimit")
        })
        .unwrap_or(command);
    let words: Vec<&str> = segment.split_whitespace().collect();
    let mut start = 0;
    while let Some(word) = words.get(start) {
        let executable = Path::new(word.trim_matches(|c| c == '\'' || c == '"'))
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or(word);
        if matches!(executable, "env" | "sudo" | "command" | "time")
            || (word.contains('=') && !word.starts_with('-'))
        {
            start += 1;
        } else {
            break;
        }
    }
    words[start..].to_vec()
}

fn command_activity_detail(command: &str) -> String {
    let command = unwrap_shell_command(command);
    let words = significant_command_words(command);
    let executable = words
        .first()
        .map(|word| {
            Path::new(word.trim_matches(|c| c == '\'' || c == '"'))
                .file_name()
                .and_then(|name| name.to_str())
                .unwrap_or(word)
        })
        .unwrap_or("shell");
    let args: Vec<String> = words
        .iter()
        .skip(1)
        .map(|word| {
            word.trim_matches(|c| c == '\'' || c == '"')
                .to_ascii_lowercase()
        })
        .collect();
    let has_arg = |needle: &str| args.iter().any(|arg| arg == needle);

    let action = match executable {
        "rg" | "grep" | "egrep" | "fgrep" | "ag" | "ack" | "fd" | "find" => "Searching",
        "cat" | "bat" | "sed" | "head" | "tail" | "less" | "more" | "nl" => "Reading",
        "apply_patch" | "patch" => "Editing",
        "pytest" | "vitest" | "jest" | "nextest" => "Testing",
        "cargo" if has_arg("test") || has_arg("nextest") => "Testing",
        "go" | "dotnet" if has_arg("test") => "Testing",
        "npm" | "pnpm" | "yarn" | "bun" if has_arg("test") => "Testing",
        "cargo" if has_arg("build") || has_arg("check") || has_arg("clippy") => "Building",
        "go" | "dotnet" if has_arg("build") => "Building",
        "npm" | "pnpm" | "yarn" | "bun" if has_arg("build") => "Building",
        "make" | "cmake" | "ninja" | "tsc" => "Building",
        "ls" | "tree" | "pwd" | "git" => "Inspecting",
        _ => "Running",
    };
    let preview = truncate_activity_preview(&redact_command_preview(command));
    format!("{action} · {preview}")
}

/// Log label for a ThreadItem: its type, plus the tool name for MCP calls
/// (`mcpToolCall:answer_question`). Unlike [`classify_item_activity`] this
/// covers EVERY item type — items the UI deliberately doesn't advertise
/// (reasoning, agentMessage) are exactly the ones that leave visible gaps, so
/// tracing must still see them.
fn item_label(item: &Value) -> String {
    let ty = item
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or("unknown");
    match item.get("tool").and_then(Value::as_str) {
        Some(tool) => format!("{ty}:{tool}"),
        None => ty.to_string(),
    }
}

/// Map a started ThreadItem JSON to a `WorkingActivity`. Returns None for
/// items we don't want to advertise as work (agentMessage, reasoning, …).
fn classify_item_activity(item: &Value) -> Option<WorkingActivity> {
    let ty = item.get("type").and_then(|t| t.as_str())?;
    match ty {
        // Streaming text and chain-of-thought; not a tool call.
        "agentMessage" | "reasoning" | "userMessage" | "hookPrompt" => None,
        "commandExecution" => {
            let cmd = item.get("command").and_then(|c| c.as_str()).unwrap_or("");
            Some(WorkingActivity::ToolCall(command_activity_detail(cmd)))
        }
        "mcpToolCall" => {
            let tool = item.get("tool").and_then(|t| t.as_str()).unwrap_or("mcp");
            Some(WorkingActivity::McpToolCall(tool.to_string()))
        }
        "fileChange" => Some(WorkingActivity::ToolCall("Editing · files".to_string())),
        "webSearch" => Some(WorkingActivity::ToolCall("Searching · web".to_string())),
        "contextCompaction" => Some(WorkingActivity::Compacting),
        "collabAgentToolCall" => {
            let prompt = item
                .get("prompt")
                .and_then(Value::as_str)
                .unwrap_or("Codex subagent");
            Some(WorkingActivity::Subagent(prompt.to_string()))
        }
        "subAgentActivity" => {
            let path = item
                .get("agentPath")
                .and_then(Value::as_str)
                .unwrap_or("Codex subagent");
            Some(WorkingActivity::Subagent(path.to_string()))
        }
        other => Some(WorkingActivity::ToolCall(other.to_string())),
    }
}

async fn emit_state(ctx: &HttpProtocolCtx, new_state: AgentState) {
    emit_state_with_delivery(ctx, new_state, None).await
}

/// `emit_state`, plus an optional tagged `deliveryAttemptId` — the
/// "turn/started" handler's proof that this exact input's turn began. This
/// local `emit_state` has no dedup (unlike the PTY supervisor's), so no
/// force-escape-hatch is needed here: every call always sends.
async fn emit_state_with_delivery(
    ctx: &HttpProtocolCtx,
    new_state: AgentState,
    started_delivery_id: Option<String>,
) {
    if ctx
        .mcp_readiness
        .as_ref()
        .is_some_and(|barrier| !barrier.permits_state(&new_state))
    {
        return;
    }
    let ns = new_state.clone();
    ctx.status_tx.send_modify(|r: &mut AgentRecord| {
        r.state = ns;
        r.last_activity = SystemTime::now();
    });
    let _ = ctx
        .signal_tx
        .send(Signal::AgentStateChanged {
            agent_id: ctx.agent_id.clone(),
            execution_generation: ctx.execution_generation,
            new_state,
            spawn_incarnation_id: crate::engine::signal_identity(&ctx.status_tx).0,
            turn_epoch: Some(crate::engine::signal_identity(&ctx.status_tx).1),
            started_delivery_id,
            rss_bytes: None,
            cpu_percent: None,
            resource_refresh: None,
        })
        .await;
}

// ----------------------------------------------------------------------------
// CodexDeltaBuffer — 250 ms coalescer.
// ----------------------------------------------------------------------------

struct CodexDeltaBuffer {
    agent_id: AgentId,
    pending: Option<(u64 /*response_id*/, String /*accumulated text*/)>,
    flush_at: Option<Instant>,
}

impl CodexDeltaBuffer {
    fn new(agent_id: AgentId) -> Self {
        Self {
            agent_id,
            pending: None,
            flush_at: None,
        }
    }

    fn push(&mut self, response_id: u64, delta: &str) {
        match self.pending.as_mut() {
            Some((existing, buf)) if *existing == response_id => {
                buf.push_str(delta);
                // Single deadline per cycle: don't re-extend.
            }
            Some(_) => {
                // response_id changed — discard previous (the caller should
                // have flushed already via the explicit flush path, but if
                // not, dropping mid-window is preferable to mixing two ids).
                self.pending = Some((response_id, delta.to_string()));
                self.flush_at = Some(Instant::now() + DELTA_WINDOW);
            }
            None => {
                self.pending = Some((response_id, delta.to_string()));
                self.flush_at = Some(Instant::now() + DELTA_WINDOW);
            }
        }
    }

    async fn flush_ctx(&mut self, ctx: &HttpProtocolCtx) {
        let (spawn_incarnation_id, turn_epoch) = crate::engine::signal_identity(&ctx.status_tx);
        self.flush(
            &ctx.signal_tx,
            ctx.execution_generation,
            spawn_incarnation_id,
            Some(turn_epoch),
        )
        .await;
    }

    async fn flush(
        &mut self,
        signal_tx: &crate::engine::SignalSender,
        execution_generation: Option<u64>,
        spawn_incarnation_id: Option<uuid::Uuid>,
        turn_epoch: Option<u64>,
    ) {
        if let Some((response_id, text)) = self.pending.take() {
            let _ = signal_tx
                .send(Signal::AgentResponseDelta {
                    agent_id: self.agent_id.clone(),
                    execution_generation,
                    spawn_incarnation_id,
                    turn_epoch,
                    response_id,
                    delta: text,
                })
                .await;
        }
        self.flush_at = None;
    }

    fn next_deadline(&self) -> Option<Instant> {
        self.flush_at
    }
}

async fn sleep_until_optional(at: Option<Instant>) {
    match at {
        Some(t) => tokio::time::sleep_until(tokio::time::Instant::from_std(t)).await,
        None => std::future::pending::<()>().await,
    }
}

// ============================================================================
// Tests
// ============================================================================

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::types::{DeliveryDisposition, DeliveryDispositionEntry, McpServerEntry};
    use std::collections::HashMap;

    /// A compaction that lands between two token updates still has to ship,
    /// and it ships whatever occupancy the adapter last knew.
    #[test]
    fn a_count_change_alone_emits_with_the_cached_occupancy() {
        assert_eq!(
            context_frame_for_count(Some((12_345, 200_000, 1)), 2),
            Some((12_345, 200_000, 2))
        );
        assert_eq!(context_frame_for_count(None, 1), Some((0, 0, 1)));
    }

    #[test]
    fn an_unchanged_count_emits_nothing() {
        assert_eq!(context_frame_for_count(Some((12_345, 200_000, 2)), 2), None);
        assert_eq!(context_frame_for_count(None, 0), None);
    }
    use std::os::unix::fs::PermissionsExt;
    use tempfile::tempdir;

    #[test]
    fn native_wait_steer_uses_canonical_message() {
        let params = native_wait_steer_params(&IssuingTurn {
            thread_id: "thread-1".to_string(),
            turn_id: "turn-1".to_string(),
        });
        assert_eq!(params["input"][0]["text"], NATIVE_WAIT_CORRECTION);
    }

    fn fake_codex_execpolicy_binary(dir: &Path) -> std::path::PathBuf {
        let path = dir.join("fake-codex");
        std::fs::write(
            &path,
            concat!(
                "#!/bin/sh\n",
                "[ \"$1\" = execpolicy ] && [ \"$2\" = check ] && ",
                "[ \"$3\" = --rules ] && [ \"$5\" = --pretty ] && ",
                "[ \"$6\" = touch ] || exit 64\n",
                "printf '%s\\n' '{\"decision\":\"forbidden\"}'\n",
            ),
        )
        .unwrap();
        let mut permissions = std::fs::metadata(&path).unwrap().permissions();
        permissions.set_mode(0o755);
        std::fs::set_permissions(&path, permissions).unwrap();
        path
    }

    #[test]
    fn spawn_mode_is_http_with_readyz() {
        let a = CodexAdapter;
        match a.spawn_mode() {
            SpawnMode::Http {
                listen_url_pattern,
                health_path,
            } => {
                assert!(
                    listen_url_pattern.contains("readyz"),
                    "listen pattern: {listen_url_pattern}"
                );
                assert_eq!(health_path, "/readyz");
            }
            _ => panic!("expected SpawnMode::Http"),
        }
    }

    #[test]
    fn failed_turn_classifies_unauthorized_error() {
        let params = json!({
            "threadId": "thread-1",
            "turn": {
                "id": "turn-1",
                "items": [],
                "status": "failed",
                "error": {
                    "message": "The supplied API key is invalid.",
                    "codexErrorInfo": "unauthorized"
                }
            }
        });

        let classified = failed_turn_error_kind(&params).expect("a failed turn classifies");
        assert_eq!(classified.kind, AgentErrorKind::AuthFailure);
        // The discriminant decided it, and it is recorded verbatim. The whole
        // error object used to be flattened with `to_string()` and matched as
        // prose.
        assert_eq!(classified.provider_code.as_deref(), Some("unauthorized"));
        assert_eq!(
            classified.message.as_deref(),
            Some("The supplied API key is invalid.")
        );
    }

    #[test]
    fn failed_turn_reads_a_struct_variant_error_info() {
        // Struct variants of the app-server enum serialize as a single-key
        // object carrying `httpStatusCode`, not as a bare string.
        let params = json!({
            "turn": {
                "status": "failed",
                "error": {
                    "message": "upstream refused the connection",
                    "codexErrorInfo": { "httpConnectionFailed": { "httpStatusCode": 503 } }
                }
            }
        });
        let classified = failed_turn_error_kind(&params).expect("classifies");
        assert_eq!(classified.kind, AgentErrorKind::Network);
        assert_eq!(
            classified.provider_code.as_deref(),
            Some("httpConnectionFailed")
        );
    }

    #[test]
    fn failed_turn_with_rejected_api_key_is_auth_failure() {
        // Frame shape from codex 0.149 with an invalid API key.
        let params = json!({
            "turn": {
                "status": "failed",
                "error": {
                    "message": "unexpected status 401 Unauthorized: Incorrect API key provided",
                    "codexErrorInfo": { "responseStreamDisconnected": { "httpStatusCode": 401 } }
                }
            }
        });
        let classified = failed_turn_error_kind(&params).expect("classifies");
        assert_eq!(classified.kind, AgentErrorKind::AuthFailure);
        assert_eq!(
            classified.provider_code.as_deref(),
            Some("responseStreamDisconnected")
        );
    }

    /// A `cyberPolicy` turn failure is a policy refusal, and the provider's
    /// message rides along for the refusal copy to quote.
    #[test]
    fn failed_turn_cyber_policy_is_a_policy_refusal_with_its_message() {
        let params = json!({
            "turn": {
                "status": "failed",
                "error": {
                    "message": "This request has been flagged for potentially high-risk cyber activity.",
                    "codexErrorInfo": "cyberPolicy"
                }
            }
        });
        let classified = failed_turn_error_kind(&params).expect("classifies");
        assert_eq!(classified.kind, AgentErrorKind::PolicyRefusal);
        assert_eq!(classified.provider_code.as_deref(), Some("cyberPolicy"));
        assert_eq!(
            classified.message.as_deref(),
            Some("This request has been flagged for potentially high-risk cyber activity.")
        );
    }

    /// `bioPolicy` arrives as `other`; the message is what names it.
    #[test]
    fn failed_turn_bio_policy_as_other_is_a_policy_refusal() {
        let params = json!({
            "turn": {
                "status": "failed",
                "error": {
                    "message": "This content was flagged for possible biological risk.",
                    "codexErrorInfo": "other"
                }
            }
        });
        let classified = failed_turn_error_kind(&params).expect("classifies");
        assert_eq!(classified.kind, AgentErrorKind::PolicyRefusal);
        assert_eq!(classified.provider_code.as_deref(), Some("other"));
    }

    /// `other` with prose that names nothing still lands on `Unknown`, and the
    /// code is kept.
    #[test]
    fn failed_turn_other_without_a_matching_phrase_is_unknown() {
        let params = json!({
            "turn": {
                "status": "failed",
                "error": {
                    "message": "This prompt was rejected.",
                    "codexErrorInfo": "other"
                }
            }
        });
        let classified = failed_turn_error_kind(&params).expect("classifies");
        assert_eq!(classified.kind, AgentErrorKind::Unknown);
        assert_eq!(classified.provider_code.as_deref(), Some("other"));
        assert_eq!(
            classified.message.as_deref(),
            Some("This prompt was rejected.")
        );
    }

    #[test]
    fn failed_turn_without_details_is_unknown() {
        let params = json!({ "turn": { "status": "failed" } });
        let classified = failed_turn_error_kind(&params).expect("classifies");
        assert_eq!(classified.kind, AgentErrorKind::Unknown);
        assert_eq!(classified.provider_code, None);
        assert_eq!(
            classified.message.as_deref(),
            Some("Codex reported an error with no details")
        );
    }

    /// A production `rate_limited` error drove the retry backoff to respawn both
    /// agents into the quota cap fifteen times. Classify usage limits as quota
    /// errors and recover their reset time.
    #[test]
    fn failed_turn_usage_limit_is_a_quota_with_its_reset_time() {
        let params = json!({
            "turn": {
                "status": "failed",
                "error": {
                    "message": "You’ve hit your usage limit. Visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at 2:54 PM.",
                    "codexErrorInfo": "usageLimitExceeded"
                }
            }
        });
        let classified = failed_turn_error_kind(&params).expect("classifies");
        assert!(
            matches!(classified.kind, AgentErrorKind::QuotaExceeded(Some(_))),
            "{:?}",
            classified.kind
        );
        assert_eq!(
            classified.provider_code.as_deref(),
            Some("usageLimitExceeded")
        );
    }

    #[test]
    fn failed_turn_usage_limit_without_a_reset_is_a_quota() {
        // `QuotaExceeded` and `UsageNotIncluded` share the code and carry no
        // reset. Nothing to wait for, so nothing to parse.
        let params = json!({
            "turn": {
                "status": "failed",
                "error": {
                    "message": "Quota exceeded. Check your plan and billing details.",
                    "codexErrorInfo": "usageLimitExceeded"
                }
            }
        });
        let classified = failed_turn_error_kind(&params).expect("classifies");
        assert_eq!(classified.kind, AgentErrorKind::QuotaExceeded(None));
    }

    fn utc(s: &str) -> chrono::DateTime<chrono::Utc> {
        chrono::DateTime::parse_from_rfc3339(s)
            .unwrap()
            .with_timezone(&chrono::Utc)
    }

    #[test]
    fn usage_reset_reads_both_production_shapes() {
        use chrono::TimeZone;
        let now = chrono_tz::UTC.from_utc_datetime(&utc("2026-09-24T02:58:42Z").naive_utc());
        assert_eq!(
            codex_usage_reset_at(
                "You’ve hit your usage limit. Visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at 2:54 PM.",
                now,
            ),
            Some(utc("2026-09-24T14:54:00Z"))
        );
        let now = chrono_tz::UTC.from_utc_datetime(&utc("2026-09-06T04:34:39Z").naive_utc());
        assert_eq!(
            codex_usage_reset_at(
                "You've hit your usage limit. Visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at Sep 10th, 2026 4:54 PM.",
                now,
            ),
            Some(utc("2026-09-10T16:54:00Z"))
        );
    }

    #[test]
    fn usage_reset_is_read_in_the_local_zone() {
        use chrono::TimeZone;
        // Codex printed in the same zone we read in: 9:05 AM Istanbul is 06:05Z.
        let now =
            chrono_tz::Europe::Istanbul.from_utc_datetime(&utc("2026-09-24T02:00:00Z").naive_utc());
        assert_eq!(
            codex_usage_reset_at("Try again at 9:05 AM.", now),
            Some(utc("2026-09-24T06:05:00Z"))
        );
        assert_eq!(
            codex_usage_reset_at("or try again at Oct 1st, 2026 12:30 AM.", now),
            Some(utc("2026-09-30T21:30:00Z"))
        );
    }

    #[test]
    fn usage_reset_across_local_midnight_stays_on_its_day() {
        use chrono::TimeZone;
        // Formatted at 23:59:50 for a reset at 23:59:55, read at 00:00:01.
        let now = chrono_tz::UTC.from_utc_datetime(&utc("2026-09-25T00:00:01Z").naive_utc());
        assert_eq!(
            codex_usage_reset_at("try again at 11:59 PM.", now),
            Some(utc("2026-09-24T23:59:00Z"))
        );
        // A reset late tonight, read just after midnight, is tonight's.
        let now = chrono_tz::UTC.from_utc_datetime(&utc("2026-09-25T00:30:00Z").naive_utc());
        assert_eq!(
            codex_usage_reset_at("try again at 11:00 PM.", now),
            Some(utc("2026-09-25T23:00:00Z"))
        );
        // `%M` drops seconds, so a reset due this minute can read as just past.
        let now = chrono_tz::UTC.from_utc_datetime(&utc("2026-09-24T14:54:40Z").naive_utc());
        assert_eq!(
            codex_usage_reset_at("try again at 2:54 PM.", now),
            Some(utc("2026-09-24T14:54:00Z"))
        );
    }

    #[test]
    fn usage_reset_declines_what_it_cannot_read() {
        use chrono::TimeZone;
        let now = chrono_tz::UTC.from_utc_datetime(&utc("2026-09-24T02:58:42Z").naive_utc());
        for message in [
            "You've hit your usage limit. Try again later.",
            "Quota exceeded. Check your plan and billing details.",
            "try again at soon.",
            "try again at Sep 10, 2026 4:54 PM.",
            "try again at Smarch 10th, 2026 4:54 PM.",
        ] {
            assert_eq!(codex_usage_reset_at(message, now), None, "{message:?}");
        }
    }

    #[test]
    fn completed_turn_has_no_error_classification() {
        let params = json!({
            "threadId": "thread-1",
            "turn": {
                "id": "turn-1",
                "items": [],
                "status": "completed",
                "error": null
            }
        });

        assert_eq!(failed_turn_error_kind(&params), None);
    }

    #[tokio::test]
    async fn build_command_emits_app_server_with_mcp_flags() {
        let a = CodexAdapter;
        let dir = tempdir().unwrap();
        let cfg = SpawnConfig {
            working_dir: dir.path().to_path_buf(),
            auto_compact_tokens: 325_000,
            ..Default::default()
        };

        // Write a non-empty mcp config and rerun build_command.
        let mut mcp = McpConfig::default();
        let mut hdrs = HashMap::new();
        hdrs.insert("Authorization".into(), "Bearer abc".into());
        mcp.servers.insert(
            "unc".into(),
            McpServerEntry {
                url: "http://127.0.0.1:42424".into(),
                headers: hdrs,
            },
        );
        a.configure_mcp(dir.path(), &mcp).await.unwrap();

        let (bin, args) = a.build_command(&cfg, dir.path(), None);
        assert!(args
            .iter()
            .any(|arg| arg == "mcp_servers.unc.tool_timeout_sec=900"));
        let mut overridden = cfg.clone();
        overridden.harness_settings.native.insert(
            "mcp_servers".into(),
            json!({"unc": {"tool_timeout_sec": 1200}}),
        );
        let (_, override_args) = a.build_command(&overridden, dir.path(), None);
        let default = override_args
            .iter()
            .position(|arg| arg == "mcp_servers.unc.tool_timeout_sec=900")
            .unwrap();
        let custom = override_args
            .iter()
            .position(|arg| arg == "mcp_servers.unc.tool_timeout_sec=1200")
            .unwrap();
        assert!(custom > default);

        assert_eq!(bin, "codex");
        assert_eq!(args[0], "app-server");
        assert!(
            args.iter().any(|a| a == "--listen"),
            "must include --listen: {args:?}"
        );
        assert!(
            args.iter().any(|a| a == "ws://127.0.0.1:0"),
            "must bind to ephemeral port: {args:?}"
        );
        assert!(
            args.iter().any(|a| a.starts_with("mcp_servers.unc.url=")),
            "must include mcp url -c flag: {args:?}"
        );
        assert!(
            args.iter().any(
                |a| a == r#"mcp_servers.unc.env_http_headers.Authorization="UNC_MCP_HEADER_0""#
            ),
            "must name the header's env var: {args:?}"
        );
        assert!(
            !args.iter().any(|a| a.contains("Bearer abc")),
            "header value leaked into argv: {args:?}"
        );
        assert!(
            a.build_env(&cfg, dir.path()).is_empty(),
            "header values come from the engine, not build_env"
        );
        let written = std::fs::read_to_string(dir.path().join(MCP_FILENAME)).unwrap();
        assert!(
            !written.contains("Bearer abc"),
            "header value written to disk: {written}"
        );
        for override_ in MEMORY_OVERRIDES {
            assert!(
                args.iter().any(|a| a == override_),
                "must disable codex memories via {override_}: {args:?}"
            );
        }
        assert!(
            args.iter()
                .any(|arg| arg == "model_auto_compact_token_limit=325000"),
            "must include the configured auto-compaction limit: {args:?}"
        );
    }

    fn two_server_mcp() -> McpConfig {
        let mut mcp = McpConfig::default();
        for (name, url, values) in [
            (
                "unc",
                "http://127.0.0.1:1/mcp",
                ["Bearer unc-tok", "unc-extra"],
            ),
            (
                "custom",
                "http://127.0.0.1:1/api/mcp-proxy/s1",
                ["Bearer custom-tok", "custom-extra"],
            ),
        ] {
            mcp.servers.insert(
                name.into(),
                McpServerEntry {
                    url: url.into(),
                    headers: HashMap::from([
                        ("Authorization".to_string(), values[0].to_string()),
                        ("X-Extra".to_string(), values[1].to_string()),
                    ]),
                },
            );
        }
        mcp
    }

    /// The header variables the engine adds to Codex's launch env.
    fn header_env(adapter: &CodexAdapter, mcp: &McpConfig) -> HashMap<String, String> {
        crate::adapter::mcp_header_env(mcp)
            .into_iter()
            .map(|h| (h.env, adapter.mcp_header_env_value(&h.value)))
            .collect()
    }

    /// Every env reference in argv resolves to the value configured for that
    /// server and header, whatever order the maps iterate in.
    #[tokio::test]
    async fn header_env_references_resolve_to_their_own_values() {
        let adapter = CodexAdapter;
        let dir = tempdir().unwrap();
        let mcp = two_server_mcp();
        adapter.configure_mcp(dir.path(), &mcp).await.unwrap();
        let config = SpawnConfig::default();
        let (_, args) = adapter.build_command(&config, dir.path(), None);
        let env = header_env(&adapter, &mcp);
        let written = std::fs::read_to_string(dir.path().join(MCP_FILENAME)).unwrap();
        let mut resolved = 0;
        for arg in &args {
            let Some(rest) = arg.strip_prefix("mcp_servers.") else {
                continue;
            };
            let Some((server, rest)) = rest.split_once(".env_http_headers.") else {
                continue;
            };
            let (header, var) = rest.split_once('=').unwrap();
            let var = var.trim_matches('"');
            assert_eq!(
                env.get(var),
                mcp.servers[server].headers.get(header),
                "{server}.{header} -> {var}"
            );
            resolved += 1;
        }
        assert_eq!(resolved, 4);
        assert_eq!(env.len(), 4);
        for value in env.values() {
            assert!(!args.iter().any(|arg| arg.contains(value.as_str())));
            assert!(!written.contains(value.as_str()), "{value} on disk");
        }
    }

    /// The installed Codex sends `env_http_headers` values from its
    /// environment. Skipped when `codex` is not installed.
    #[tokio::test]
    async fn installed_codex_sends_headers_from_env() {
        use axum::response::IntoResponse;
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt};
        if std::process::Command::new("codex")
            .arg("--version")
            .output()
            .is_err()
        {
            return;
        }
        let seen = Arc::new(std::sync::Mutex::new(Vec::<(String, String, String)>::new()));
        let record = seen.clone();
        let app = axum::Router::new().fallback(
            move |uri: axum::http::Uri, headers: axum::http::HeaderMap, body: String| {
                let record = record.clone();
                async move {
                    let header = |name: &str| {
                        headers
                            .get(name)
                            .and_then(|v| v.to_str().ok())
                            .unwrap_or_default()
                            .to_string()
                    };
                    record.lock().unwrap().push((
                        uri.path().to_string(),
                        header("authorization"),
                        header("x-extra"),
                    ));
                    let request: Value = serde_json::from_str(&body).unwrap_or_default();
                    let Some(id) = request.get("id").cloned() else {
                        return axum::http::StatusCode::ACCEPTED.into_response();
                    };
                    let result = if request["method"] == "initialize" {
                        json!({
                            "protocolVersion": "2025-03-26",
                            "capabilities": {"tools": {}},
                            "serverInfo": {"name": "t", "version": "1"}
                        })
                    } else {
                        json!({"tools": []})
                    };
                    axum::Json(json!({"jsonrpc": "2.0", "id": id, "result": result}))
                        .into_response()
                }
            },
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.ok();
        });

        let adapter = CodexAdapter;
        let dir = tempdir().unwrap();
        let mut mcp = two_server_mcp();
        for (name, entry) in mcp.servers.iter_mut() {
            entry.url = format!("{origin}/{name}");
        }
        adapter.configure_mcp(dir.path(), &mcp).await.unwrap();
        let config = SpawnConfig::default();
        let (_, built) = adapter.build_command(&config, dir.path(), None);
        let mut args = vec!["app-server".to_string()];
        for arg in built.iter().filter(|arg| arg.starts_with("mcp_servers.")) {
            args.push("-c".to_string());
            args.push(arg.clone());
        }
        let home = tempdir().unwrap();
        let mut child = tokio::process::Command::new("codex")
            .args(&args)
            .env("CODEX_HOME", home.path())
            .envs(header_env(&adapter, &mcp))
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let mut stdin = child.stdin.take().unwrap();
        for message in [
            json!({"jsonrpc": "2.0", "id": 1, "method": "initialize",
                   "params": {"clientInfo": {"name": "t", "version": "1"}}}),
            json!({"jsonrpc": "2.0", "method": "initialized"}),
            json!({"jsonrpc": "2.0", "id": 2, "method": "mcpServerStatus/list", "params": {}}),
        ] {
            stdin
                .write_all(format!("{message}\n").as_bytes())
                .await
                .unwrap();
        }
        let mut lines = tokio::io::BufReader::new(child.stdout.take().unwrap()).lines();
        tokio::time::timeout(Duration::from_secs(30), async {
            while let Some(line) = lines.next_line().await.unwrap() {
                if serde_json::from_str::<Value>(&line).is_ok_and(|v| v["id"] == 2) {
                    break;
                }
            }
        })
        .await
        .expect("codex never answered mcpServerStatus/list");
        let _ = child.kill().await;
        server.abort();

        let seen = seen.lock().unwrap().clone();
        for (path, authorization, extra) in [
            ("/unc", "Bearer unc-tok", "unc-extra"),
            ("/custom", "Bearer custom-tok", "custom-extra"),
        ] {
            let requests: Vec<_> = seen.iter().filter(|(p, _, _)| p == path).collect();
            assert!(!requests.is_empty(), "codex never reached {path}: {seen:?}");
            for (_, got_authorization, got_extra) in requests {
                assert_eq!(got_authorization, authorization, "{path}");
                assert_eq!(got_extra, extra, "{path}");
            }
        }
    }

    #[test]
    fn project_native_settings_keep_memory_fixed_off() {
        let adapter = CodexAdapter;
        let dir = tempdir().unwrap();
        let mut config = SpawnConfig::default();
        config
            .harness_settings
            .native
            .insert("features".into(), json!({"apps": false}));
        config
            .harness_settings
            .options
            .insert("startupUpdateCheck".into(), true);
        config.harness_settings.args.push("--verbose".into());
        let (_, args) = adapter.build_command(&config, dir.path(), None);
        assert!(args.contains(&"features.apps=false".to_string()));
        assert!(args.contains(&"check_for_update_on_startup=true".to_string()));
        assert!(args.contains(&"--verbose".to_string()));
        for override_ in MEMORY_OVERRIDES {
            assert!(args.contains(&override_.to_string()));
        }
    }

    const DEFAULT_SKILL_RULES: &str = r#"{ enabled = false, name = "openai-docs" }, { enabled = false, name = "skill-creator" }, { enabled = false, name = "skill-installer" }"#;

    fn codex_overrides(config: &SpawnConfig) -> Vec<String> {
        let dir = tempdir().unwrap();
        let (_, args) = CodexAdapter.build_command(config, dir.path(), None);
        args.windows(2)
            .filter(|pair| pair[0] == "-c")
            .map(|pair| pair[1].clone())
            .collect()
    }

    #[test]
    fn unused_built_in_surfaces_are_off_unless_enabled() {
        let mut config = SpawnConfig::default();
        let overrides = codex_overrides(&config);
        assert!(overrides.contains(&"agents.enabled=false".to_string()));
        assert!(overrides.contains(&"features.apps=false".to_string()));
        assert!(overrides.contains(&format!("skills.config=[{DEFAULT_SKILL_RULES}]")));

        for option in ["multiAgent", "apps", "bundledSkills"] {
            config.harness_settings.options.insert(option.into(), true);
        }
        let overrides = codex_overrides(&config);
        assert!(
            !overrides.iter().any(|value| value.starts_with("agents.")
                || value.starts_with("features.apps")
                || value.starts_with("skills.")),
            "{overrides:?}"
        );
    }

    #[test]
    fn explicit_native_settings_win_and_skill_rules_follow_the_defaults() {
        let mut config = SpawnConfig::default();
        config.harness_settings.native.insert(
            "features".into(),
            json!({"apps": true, "web_search_request": true}),
        );
        config
            .harness_settings
            .native
            .insert("agents".into(), json!({"max_depth": 2}));
        config.harness_settings.native.insert(
            "skills".into(),
            json!({"config": [{"name": "project-skill", "enabled": false}]}),
        );
        let overrides = codex_overrides(&config);
        assert!(overrides.contains(&"features.apps=true".to_string()));
        assert!(!overrides.contains(&"features.apps=false".to_string()));
        assert!(overrides.contains(&"features.web_search_request=true".to_string()));
        assert!(overrides.contains(&"agents.enabled=false".to_string()));
        assert!(overrides.contains(&"agents.max_depth=2".to_string()));
        let skill_rules: Vec<_> = overrides
            .iter()
            .filter(|value| value.starts_with("skills.config="))
            .collect();
        assert_eq!(
            skill_rules,
            [&format!(
                r#"skills.config=[{DEFAULT_SKILL_RULES}, {{ enabled = false, name = "project-skill" }}]"#
            )],
            "an unrelated native rule must not drop the defaults"
        );
    }

    #[tokio::test]
    async fn configure_mcp_writes_scratch_json() {
        let a = CodexAdapter;
        let dir = tempdir().unwrap();
        let mut mcp = McpConfig::default();
        mcp.servers.insert(
            "unc".into(),
            McpServerEntry {
                url: "https://example.com/mcp".into(),
                headers: HashMap::new(),
            },
        );
        a.configure_mcp(dir.path(), &mcp).await.unwrap();
        let s = tokio::fs::read_to_string(dir.path().join(MCP_FILENAME))
            .await
            .unwrap();
        assert!(s.contains("example.com"));
    }

    #[tokio::test]
    async fn configure_system_context_writes_prompt() {
        let a = CodexAdapter;
        let dir = tempdir().unwrap();
        a.configure_system_context(dir.path(), "be terse")
            .await
            .unwrap();
        let s = tokio::fs::read_to_string(dir.path().join(SYSTEM_PROMPT_FILENAME))
            .await
            .unwrap();
        assert_eq!(s, "be terse");
    }

    #[test]
    fn classify_item_known_variants() {
        assert_eq!(
            classify_item_activity(&json!({"type": "commandExecution", "command": "ls -la"})),
            Some(WorkingActivity::ToolCall("Inspecting · ls -la".into()))
        );
        assert_eq!(
            classify_item_activity(&json!({"type": "mcpToolCall", "server": "x", "tool": "save"})),
            Some(WorkingActivity::McpToolCall("save".into()))
        );
        assert_eq!(
            classify_item_activity(&json!({"type": "fileChange"})),
            Some(WorkingActivity::ToolCall("Editing · files".into()))
        );
        assert_eq!(
            classify_item_activity(&json!({"type": "contextCompaction"})),
            Some(WorkingActivity::Compacting)
        );
        assert_eq!(
            classify_item_activity(&json!({
                "type": "collabAgentToolCall",
                "prompt": "inspect auth"
            })),
            Some(WorkingActivity::Subagent("inspect auth".into()))
        );
        assert_eq!(
            classify_item_activity(&json!({
                "type": "subAgentActivity",
                "agentPath": "reviewer"
            })),
            Some(WorkingActivity::Subagent("reviewer".into()))
        );
        assert_eq!(
            classify_item_activity(&json!({"type": "agentMessage"})),
            None
        );
        assert_eq!(
            classify_item_activity(&json!({"type": "webSearch"})),
            Some(WorkingActivity::ToolCall("Searching · web".into()))
        );
        // Fallback for unknown variants.
        assert_eq!(
            classify_item_activity(&json!({"type": "unknownTool"})),
            Some(WorkingActivity::ToolCall("unknownTool".into()))
        );
    }

    #[test]
    fn command_activity_unwraps_shell_launchers_and_classifies_inner_command() {
        for (command, expected) in [
            (
                "/bin/bash -lc 'rg -n statusLine app/src'",
                "Searching · rg -n statusLine app/src",
            ),
            (
                "/bin/zsh -lc \"cargo test codex_signal_mapping\"",
                "Testing · cargo test codex_signal_mapping",
            ),
            (
                "sh -c 'sed -n 1,80p src/main.rs'",
                "Reading · sed -n 1,80p src/main.rs",
            ),
            ("bash -lc 'apply_patch'", "Editing · apply_patch"),
            ("pnpm run build", "Building · pnpm run build"),
        ] {
            assert_eq!(command_activity_detail(command), expected);
        }
    }

    #[test]
    fn command_activity_skips_setup_commands_and_redacts_secrets() {
        assert_eq!(
            command_activity_detail(
                "/bin/bash -lc 'cd runtime && API_TOKEN=super-secret cargo test adapter'"
            ),
            "Testing · cd runtime && API_TOKEN=•••• cargo test adapter"
        );
        assert_eq!(
            command_activity_detail("curl --api-key super-secret https://example.com"),
            "Running · curl --api-key •••• https://example.com"
        );
    }

    #[test]
    fn command_activity_preview_is_unicode_safe_and_within_wire_limit() {
        let detail = command_activity_detail(&format!("rg {}", "é".repeat(300)));
        assert!(
            detail.chars().count() < 256,
            "activity detail is too long: {detail}"
        );
        assert!(detail.ends_with('…'));
    }

    #[tokio::test]
    async fn delta_buffer_coalesces_same_response_id() {
        let agent = AgentId::new("a1");
        let tx = crate::engine::SignalSender::new(16);
        let mut rx = tx.subscribe();
        let mut buf = CodexDeltaBuffer::new(agent.clone());

        buf.push(1, "hello");
        buf.push(1, " ");
        buf.push(1, "world");
        // Nothing on the wire yet — buffered.
        assert!(rx.try_recv().is_err());

        buf.flush(&tx, Some(0), Some(uuid::Uuid::new_v4()), Some(1))
            .await;
        match rx.try_recv().unwrap() {
            Signal::AgentResponseDelta {
                response_id, delta, ..
            } => {
                assert_eq!(response_id, 1);
                assert_eq!(delta, "hello world");
            }
            other => panic!("expected AgentResponseDelta, got {other:?}"),
        }
        // Buffer empty after flush.
        assert!(buf.next_deadline().is_none());
    }

    #[tokio::test]
    async fn delta_buffer_response_id_change_replaces_pending() {
        let agent = AgentId::new("a1");
        let tx = crate::engine::SignalSender::new(16);
        let mut rx = tx.subscribe();
        let mut buf = CodexDeltaBuffer::new(agent);

        buf.push(1, "first");
        buf.push(2, "second");
        // rid 1 was dropped (caller should have flushed before switching);
        // rid 2 is now pending. This is a defensive behaviour — the main
        // loop always flushes via `item/completed` for agentMessage and
        // `turn/completed` before a new turn's deltas appear.
        buf.flush(&tx, Some(0), Some(uuid::Uuid::new_v4()), Some(1))
            .await;
        match rx.try_recv().unwrap() {
            Signal::AgentResponseDelta {
                response_id, delta, ..
            } => {
                assert_eq!(response_id, 2);
                assert_eq!(delta, "second");
            }
            other => panic!("got {other:?}"),
        }
        assert!(rx.try_recv().is_err());
    }

    #[test]
    fn request_user_input_maps_options_and_free_text_answers() {
        let params = json!({
            "questions": [{
                "id": "environment",
                "header": "Environment",
                "question": "Where should I deploy?",
                "options": [
                    {"label": "Staging", "description": "Safe"},
                    {"label": "Production", "description": "Live"}
                ]
            }]
        });
        let (pending, questions) =
            parse_user_input_request(json!("request-7"), &params).expect("valid request");
        assert_eq!(pending.request_id, json!("request-7"));
        assert_eq!(pending.questions[0].id, "environment");
        assert_eq!(questions[0].title, "Where should I deploy?");
        assert_eq!(questions[0].options.len(), 3);
        assert!(questions[0].options[2].is_free_text);
        assert_eq!(
            answer_strings(
                &pending.questions[0],
                &QuestionAnswer::SelectOption { option: 2 }
            ),
            vec!["Production"]
        );
        assert_eq!(
            answer_strings(
                &pending.questions[0],
                &QuestionAnswer::FreeText {
                    text: "Preview".into()
                }
            ),
            vec!["Preview"]
        );
    }

    #[test]
    fn parses_codex_rate_limit_window() {
        let window = parse_rate_limit_window(Some(&json!({
            "usedPercent": 42,
            "resetsAt": 1_800_000_000,
            "windowDurationMins": 300
        })))
        .expect("window");
        assert_eq!(window.utilization_pct, 42);
        assert_eq!(window.resets_at.unwrap().timestamp(), 1_800_000_000);
        assert_eq!(window.window_duration_mins, Some(300));

        // A zero length would make the control plane reject the whole usage report.
        let unknown_length = parse_rate_limit_window(Some(&json!({
            "usedPercent": 43,
            "windowDurationMins": 0
        })))
        .expect("window");
        assert_eq!(unknown_length.window_duration_mins, None);
    }

    #[test]
    fn retry_notification_stays_working_and_increments_attempt() {
        let params = json!({
            "error": {"message": "rate limit reached"},
            "willRetry": true
        });
        let mut attempt = 0;
        assert_eq!(
            retrying_activity(&params, &mut attempt),
            Some(WorkingActivity::Retrying {
                reason: "rate limit reached".into(),
                attempt: 1,
                max: None,
            })
        );
        assert_eq!(
            retrying_activity(&params, &mut attempt),
            Some(WorkingActivity::Retrying {
                reason: "rate limit reached".into(),
                attempt: 2,
                max: None,
            })
        );
    }

    #[test]
    fn token_usage_uses_cumulative_total_and_cache_write() {
        let usage = token_usage_from_total(&json!({
            "inputTokens": 100,
            "cachedInputTokens": 40,
            "cacheWriteInputTokens": 7,
            "outputTokens": 20,
            "totalTokens": 120
        }));
        // Codex's 100 is the whole prompt; only 100 - 40 - 7 was billed fresh.
        assert_eq!(usage.input_tokens, 53);
        assert_eq!(usage.output_tokens, 20);
        assert_eq!(usage.cache_read_input_tokens, 40);
        assert_eq!(usage.cache_creation_input_tokens, 7);
    }

    /// A frame whose cached share exceeds the reported prompt is nonsense, but
    /// it must clamp rather than wrap a `u64` into astronomic input.
    #[test]
    fn token_usage_clamps_when_cache_exceeds_input() {
        let usage = token_usage_from_total(&json!({
            "inputTokens": 10,
            "cachedInputTokens": 40,
            "cacheWriteInputTokens": 5,
            "outputTokens": 2
        }));
        assert_eq!(usage.input_tokens, 0);
        assert_eq!(usage.cache_read_input_tokens, 40);
        assert_eq!(usage.cache_creation_input_tokens, 5);
    }

    #[test]
    fn toml_escape_handles_quotes_and_backslashes() {
        assert_eq!(toml_escape(r#"a"b\c"#), r#"a\"b\\c"#);
        assert_eq!(toml_escape("plain"), "plain");
    }

    fn touch_policy() -> GuardrailPolicy {
        GuardrailPolicy::new(vec![crate::types::CommandTokenPrefix::new(vec![
            "touch".into()
        ])
        .unwrap()])
        .unwrap()
    }

    #[test]
    fn codex_policy_compiler_preserves_canonical_token_array() {
        let compiled = compile_codex_guardrails(&touch_policy()).unwrap();
        assert!(compiled.starts_with(CODEX_GUARDRAIL_OWNERSHIP));
        assert!(compiled.contains("pattern = [\"touch\"]"));
        assert!(compiled.contains("decision = \"forbidden\""));
        assert!(!compiled.contains("touch *"));
    }

    fn labelled_reason_policy() -> GuardrailPolicy {
        crate::adapter::command_guardrail_js::tests::labelled_policy(&[(
            &["touch"],
            "no \"touch\"",
            "C:\\tmp is `off` limits.\r\nUse mktemp, ünïcode ok.",
        )])
    }

    #[test]
    fn codex_justification_is_the_flattened_labelled_denial() {
        let compiled = compile_codex_guardrails(&labelled_reason_policy()).unwrap();
        assert!(compiled.contains(
            "justification = \"command guardrail \\\"no \\\"touch\\\"\\\" blocks `touch`: C:\\\\tmp is `off` limits. Use mktemp, ünïcode ok.\","
        ), "{compiled}");
        let unlabelled = compile_codex_guardrails(&touch_policy()).unwrap();
        assert!(unlabelled.contains("justification = \"command guardrail blocks `touch`\","));
    }

    /// Round-trips the justification through the installed Codex parser.
    /// Skipped when `codex` is not installed (the regular test image).
    #[test]
    fn codex_execpolicy_parses_the_escaped_justification() {
        let policy = labelled_reason_policy();
        let dir = tempfile::tempdir().unwrap();
        let rules = dir.path().join("unc.rules");
        std::fs::write(&rules, compile_codex_guardrails(&policy).unwrap()).unwrap();
        let output = match std::process::Command::new("codex")
            .arg("execpolicy")
            .arg("check")
            .arg("--rules")
            .arg(&rules)
            .args(["touch", "x"])
            .output()
        {
            Ok(output) => output,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return,
            Err(error) => panic!("failed to run codex: {error}"),
        };
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let checked: Value = serde_json::from_slice(&output.stdout).unwrap();
        assert_eq!(checked["decision"], "forbidden");
        assert_eq!(
            checked["matchedRules"][0]["prefixRuleMatch"]["justification"],
            policy.denial_message(0)
        );
    }

    #[tokio::test]
    async fn codex_guardrail_cache_shares_success_and_invalidates_policy_and_checker() {
        let dir = tempfile::tempdir().unwrap();
        let binary = dir.path().join("checker");
        let count = dir.path().join("calls");
        let write_checker = |decision: &str| {
            let temp = dir.path().join("replacement");
            std::fs::write(
                &temp,
                format!(
                    "#!/bin/sh\necho call >> '{}'\nprintf '%s\\n' '{{\"decision\":\"{}\"}}'\n",
                    count.display(),
                    decision
                ),
            )
            .unwrap();
            std::fs::set_permissions(&temp, std::fs::Permissions::from_mode(0o755)).unwrap();
            std::fs::rename(temp, &binary).unwrap();
        };
        write_checker("forbidden");
        let policy = touch_policy();
        let contents = compile_codex_guardrails(&policy).unwrap();
        let rules = dir.path().join("rules");
        std::fs::write(&rules, &contents).unwrap();
        let (a, b) = tokio::join!(
            validate_codex_guardrails_cached(&rules, &contents, &policy, &binary),
            validate_codex_guardrails_cached(&rules, &contents, &policy, &binary),
        );
        a.unwrap();
        b.unwrap();
        assert_eq!(std::fs::read_to_string(&count).unwrap().lines().count(), 2);
        let changed = labelled_reason_policy();
        let changed_contents = compile_codex_guardrails(&changed).unwrap();
        std::fs::write(&rules, &changed_contents).unwrap();
        validate_codex_guardrails_cached(&rules, &changed_contents, &changed, &binary)
            .await
            .unwrap();
        assert_eq!(std::fs::read_to_string(&count).unwrap().lines().count(), 4);
        write_checker("allowed");
        for _ in 0..2 {
            assert!(
                validate_codex_guardrails_cached(&rules, &changed_contents, &changed, &binary)
                    .await
                    .is_err()
            );
        }
        assert_eq!(std::fs::read_to_string(&count).unwrap().lines().count(), 6);
        write_checker("forbidden");
        validate_codex_guardrails_cached(&rules, &changed_contents, &changed, &binary)
            .await
            .unwrap();
        assert_eq!(std::fs::read_to_string(&count).unwrap().lines().count(), 8);
        assert!(guardrail_checker_identity(&dir.path().join("missing"))
            .await
            .is_none());
        assert!(
            GUARDRAIL_VALIDATIONS.get().unwrap().lock().await.len()
                <= GUARDRAIL_VALIDATION_CACHE_LIMIT
        );
    }

    #[tokio::test]
    async fn codex_guardrail_cache_tracks_npm_native_checker_replacement() {
        let dir = tempfile::tempdir().unwrap();
        let (platform, target) = match std::env::consts::ARCH {
            "x86_64" => ("codex-linux-x64", "x86_64-unknown-linux-musl"),
            "aarch64" => ("codex-linux-arm64", "aarch64-unknown-linux-musl"),
            _ => return,
        };
        let package = dir.path();
        let dependency = package.join("node_modules/@openai").join(platform);
        let native = dependency.join("vendor").join(target).join("bin/codex");
        std::fs::create_dir_all(native.parent().unwrap()).unwrap();
        std::fs::write(dependency.join("package.json"), "{}").unwrap();
        let launcher = package.join("bin/codex.js");
        std::fs::create_dir_all(launcher.parent().unwrap()).unwrap();
        std::fs::write(
            &launcher,
            format!("#!/bin/sh\nexec '{}' \"$@\"\n", native.display()),
        )
        .unwrap();
        std::fs::set_permissions(&launcher, std::fs::Permissions::from_mode(0o755)).unwrap();
        let write_native = |decision: &str| {
            let temp = native.with_extension("new");
            std::fs::write(
                &temp,
                format!(
                    "#!/bin/sh\nprintf '%s\\n' '{{\"decision\":\"{}\"}}'\n",
                    decision
                ),
            )
            .unwrap();
            std::fs::set_permissions(&temp, std::fs::Permissions::from_mode(0o755)).unwrap();
            std::fs::rename(temp, &native).unwrap();
        };
        write_native("forbidden");
        let policy = touch_policy();
        let contents = compile_codex_guardrails(&policy).unwrap();
        let rules = package.join("rules");
        std::fs::write(&rules, &contents).unwrap();
        validate_codex_guardrails_cached(&rules, &contents, &policy, &launcher)
            .await
            .unwrap();
        write_native("allowed");
        assert!(
            validate_codex_guardrails_cached(&rules, &contents, &policy, &launcher)
                .await
                .is_err()
        );
    }

    #[tokio::test]
    async fn codex_guardrail_cache_installed_checker_timing() {
        let binary = Path::new("codex");
        if guardrail_checker_identity(binary).await.is_none() {
            return;
        }
        let policy = GuardrailPolicy::new(
            (0..9)
                .map(|i| {
                    crate::types::CommandTokenPrefix::new(vec![format!("unc-policy-probe-{i}")])
                        .unwrap()
                })
                .collect(),
        )
        .unwrap();
        let dir = tempfile::tempdir().unwrap();
        let rules = dir.path().join("rules");
        let contents = compile_codex_guardrails(&policy).unwrap();
        std::fs::write(&rules, &contents).unwrap();
        let first = Instant::now();
        validate_codex_guardrails_cached(&rules, &contents, &policy, binary)
            .await
            .unwrap();
        let first_ms = first.elapsed().as_millis();
        let repeated = Instant::now();
        validate_codex_guardrails_cached(&rules, &contents, &policy, binary)
            .await
            .unwrap();
        eprintln!(
            "GUARDRAIL_CACHE_TIMING first_ms={first_ms} repeated_us={}",
            repeated.elapsed().as_micros()
        );
    }

    #[tokio::test]
    async fn codex_guardrail_file_is_owned_local_validated_and_stale_safe() {
        let work = tempfile::tempdir().unwrap();
        let scratch = tempfile::tempdir().unwrap();
        let destination = work.path().join(CODEX_GUARDRAIL_RELATIVE_PATH);
        let codex_binary = fake_codex_execpolicy_binary(scratch.path());
        // A successful preflight proves no forked test child still holds its write fd.
        let mut probe = std::process::Command::new(&codex_binary);
        probe.stdout(std::process::Stdio::null());
        probe.args([
            "execpolicy",
            "check",
            "--rules",
            "/dev/null",
            "--pretty",
            "touch",
        ]);
        assert!(
            crate::adapter::test_spawn::spawn_fresh_executable(&mut probe)
                .expect("spawn the fake Codex binary")
                .wait()
                .unwrap()
                .success()
        );
        assert!(std::process::Command::new("git")
            .arg("init")
            .arg("--quiet")
            .arg(work.path())
            .status()
            .unwrap()
            .success());

        configure_codex_guardrails_with_binary(
            scratch.path(),
            work.path(),
            &touch_policy(),
            &codex_binary,
        )
        .await
        .unwrap();
        let contents = tokio::fs::read_to_string(&destination).await.unwrap();
        assert!(is_owned_codex_guardrail(&contents));
        let status = std::process::Command::new("git")
            .arg("-C")
            .arg(work.path())
            .args(["status", "--porcelain", "--untracked-files=all"])
            .output()
            .unwrap();
        assert!(status.status.success());
        assert!(
            status.stdout.is_empty(),
            "runtime-owned Codex policy dirtied the worktree: {}",
            String::from_utf8_lossy(&status.stdout)
        );
        let exclude = tokio::fs::read_to_string(work.path().join(".git/info/exclude"))
            .await
            .unwrap();
        assert_eq!(
            exclude
                .lines()
                .filter(|line| line.trim() == CODEX_GUARDRAIL_EXCLUDE_ENTRY)
                .count(),
            1
        );
        validate_codex_guardrails_with_binary(&destination, &touch_policy(), &codex_binary)
            .await
            .unwrap();

        configure_codex_guardrails(scratch.path(), work.path(), &GuardrailPolicy::default())
            .await
            .unwrap();
        assert!(
            !destination.exists(),
            "empty policy left an owned stale file"
        );

        tokio::fs::create_dir_all(destination.parent().unwrap())
            .await
            .unwrap();
        tokio::fs::write(&destination, "# user policy\n")
            .await
            .unwrap();
        let error =
            configure_codex_guardrails(scratch.path(), work.path(), &GuardrailPolicy::default())
                .await
                .unwrap_err();
        assert!(error.to_string().contains("unowned Codex policy file"));
        assert_eq!(
            tokio::fs::read_to_string(destination).await.unwrap(),
            "# user policy\n"
        );
    }

    /// `turn/start`'s `effort` param must appear only when `Some`, and be
    /// completely absent from the JSON (not `null`) when `None` — a leaked
    /// null/empty value would override the model's own default effort.
    /// Drives the real function against a local WS echo server since
    /// `send_turn_start` writes directly to a `WsSink`.
    #[tokio::test]
    async fn send_turn_start_includes_effort_when_some_and_omits_when_none() {
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let ws = tokio_tungstenite::accept_async(stream).await.unwrap();
            let (_tx, mut rx) = ws.split();
            let mut frames = Vec::new();
            for _ in 0..2 {
                if let Some(Ok(Message::Text(t))) = rx.next().await {
                    frames.push(t.to_string());
                }
            }
            frames
        });

        let (ws_stream, _) = tokio_tungstenite::connect_async(format!("ws://{addr}"))
            .await
            .unwrap();
        let (mut ws_tx, _ws_rx) = ws_stream.split();

        let mut state = CodexState::new(AgentId::new("a1"), "th-1".into());

        send_turn_start(&mut ws_tx, &mut state, "hello", Some("high"))
            .await
            .unwrap();
        send_turn_start(&mut ws_tx, &mut state, "hello again", None)
            .await
            .unwrap();
        let _ = ws_tx.close().await;

        let frames = server.await.unwrap();
        assert_eq!(
            frames.len(),
            2,
            "expected two turn/start frames: {frames:?}"
        );

        let with_effort: Value = serde_json::from_str(&frames[0]).unwrap();
        assert_eq!(with_effort["method"], "turn/start");
        assert_eq!(with_effort["params"]["effort"], "high");

        let without_effort: Value = serde_json::from_str(&frames[1]).unwrap();
        assert_eq!(without_effort["method"], "turn/start");
        assert!(
            without_effort["params"].get("effort").is_none(),
            "effort: None must produce no effort key at all: {without_effort}"
        );
    }

    // ---- handle_inbound / run_session coverage (CI-runnable, no CODEX_LIVE) ----

    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;
    use tokio::net::TcpListener;
    use tokio::sync::{broadcast, mpsc, watch};

    /// Build a test `HttpProtocolCtx`, returning it plus the retained command
    /// sender and a signal receiver.
    fn test_ctx() -> (
        HttpProtocolCtx,
        mpsc::UnboundedSender<SupervisorMsg>,
        broadcast::Receiver<Signal>,
    ) {
        let agent_id = AgentId::new("codex-test");
        let (cmd_tx, cmd_rx) = mpsc::unbounded_channel();
        let signal_tx = crate::engine::SignalSender::new(256);
        let signal_rx = signal_tx.subscribe();
        let (status_tx, _status_rx) = watch::channel(AgentRecord {
            id: agent_id.clone(),
            execution_generation: None,
            spawn_incarnation_id: None,
            turn_epoch: None,
            last_turn_epoch: 0,
            pending_delivery_ids: Vec::new(),
            delivery_dispositions: Vec::new(),
            adapter: "codex".to_string(),
            state: AgentState::Starting,
            pid: None,
            worktree_name: None,
            worktree_path: None,
            last_activity: SystemTime::now(),
        });
        let ctx = HttpProtocolCtx {
            mcp_readiness: None,
            agent_id,
            execution_generation: None,
            adapter_name: "codex".into(),
            base_url: "http://127.0.0.1:0".into(),
            spawn_model: "gpt-5".into(),
            spawn_effort: None,
            context_length: None,
            auto_compact_tokens: 300_000,
            worktree_path: None,
            working_dir: std::path::PathBuf::from("/tmp"),
            scratch_dir: std::path::PathBuf::from("/tmp"),
            resume_session_id: None,
            session_resume_policy: crate::types::SessionResumePolicy::Required,
            codex_root: None,
            fork_from: None,
            cmd_rx,
            signal_tx,
            status_tx,
            turn_epoch_counter: Arc::new(std::sync::atomic::AtomicU64::new(0)),
            protocol_failed: Arc::new(AtomicBool::new(false)),
            stop_requested: Arc::new(AtomicBool::new(false)),
            protocol_failure: Arc::new(std::sync::Mutex::new(None)),
            live_facts: std::sync::Arc::new(
                crate::engine::agent_supervisor::LiveSessionFacts::default(),
            ),
        };
        (ctx, cmd_tx, signal_rx)
    }

    /// A connected WS sink whose peer stays open but ignores all frames. For
    /// `handle_inbound` tests whose branches never depend on a real reply.
    async fn idle_ws_sink() -> WsSink {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            if let Ok((stream, _)) = listener.accept().await {
                let _ws = tokio_tungstenite::accept_async(stream).await;
                std::future::pending::<()>().await;
            }
        });
        let (ws_stream, _) = tokio_tungstenite::connect_async(format!("ws://{addr}"))
            .await
            .unwrap();
        let (ws_tx, _ws_rx) = ws_stream.split();
        ws_tx
    }

    /// A connected WS sink whose peer records every text frame written to it.
    /// Close/drop the sink, then await the handle to read the frames back.
    async fn recording_ws_sink() -> (WsSink, tokio::task::JoinHandle<Vec<String>>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let ws = tokio_tungstenite::accept_async(stream).await.unwrap();
            let (_tx, mut rx) = ws.split();
            let mut frames = Vec::new();
            while let Some(Ok(msg)) = rx.next().await {
                if let Message::Text(t) = msg {
                    frames.push(t.to_string());
                }
            }
            frames
        });
        let (ws_stream, _) = tokio_tungstenite::connect_async(format!("ws://{addr}"))
            .await
            .unwrap();
        let (ws_tx, _ws_rx) = ws_stream.split();
        (ws_tx, handle)
    }

    /// Feed one frame through `handle_inbound` and return what the adapter
    /// wrote back to the peer.
    async fn inbound_replies(
        ctx: &HttpProtocolCtx,
        state: &mut CodexState,
        frame: &str,
    ) -> Vec<Value> {
        let (mut sink, handle) = recording_ws_sink().await;
        handle_inbound(frame, state, ctx, &mut sink).await;
        let _ = sink.close().await;
        drop(sink);
        handle
            .await
            .unwrap()
            .iter()
            .map(|f| serde_json::from_str(f).unwrap())
            .collect()
    }

    /// Every `Working` activity emitted, in order — the sequence the status
    /// line walks through.
    fn working_activities(rx: &mut broadcast::Receiver<Signal>) -> Vec<Option<WorkingActivity>> {
        drain_signals(rx)
            .into_iter()
            .filter_map(|s| match s {
                Signal::AgentStateChanged {
                    new_state: AgentState::Working(activity),
                    ..
                } => Some(activity),
                _ => None,
            })
            .collect()
    }

    fn drain_signals(rx: &mut broadcast::Receiver<Signal>) -> Vec<Signal> {
        let mut out = Vec::new();
        while let Ok(s) = rx.try_recv() {
            out.push(s);
        }
        out
    }

    /// unc runs agents in skip-permissions mode. Anything short of
    /// `danger-full-access` disables the agent's network access AND makes Codex
    /// ask the client to approve every MCP tool call.
    #[test]
    fn thread_start_uses_full_access_sandbox() {
        let params = thread_start_params("gpt-5.5", "/work", Some("be good".into()));
        assert_eq!(
            params.get("sandbox").and_then(Value::as_str),
            Some("danger-full-access")
        );
        assert_eq!(
            params.get("approvalPolicy").and_then(Value::as_str),
            Some("never")
        );
        assert_eq!(params.get("model").and_then(Value::as_str), Some("gpt-5.5"));
        assert_eq!(params.get("cwd").and_then(Value::as_str), Some("/work"));
        assert_eq!(
            params.get("baseInstructions").and_then(Value::as_str),
            Some("be good")
        );
        // Absent instructions must omit the key entirely, not send null.
        let bare = thread_start_params("gpt-5.5", "/work", None);
        assert!(bare.get("baseInstructions").is_none());
    }

    /// app-server does NOT rehydrate the sandbox/approval settings on resume: a
    /// bare `thread/resume` silently downgrades a respawned agent to
    /// `workspaceWrite` + `on-request`, losing network access and reinstating
    /// the MCP approval prompt. Resume must re-assert the same posture.
    #[test]
    fn thread_resume_reasserts_permission_posture() {
        let params = thread_resume_params("th-42", "/work", Some("persisted ctx".into()));
        assert_eq!(
            params.get("threadId").and_then(Value::as_str),
            Some("th-42")
        );
        assert_eq!(params.get("cwd").and_then(Value::as_str), Some("/work"));
        assert_eq!(
            params.get("sandbox").and_then(Value::as_str),
            Some("danger-full-access")
        );
        assert_eq!(
            params.get("approvalPolicy").and_then(Value::as_str),
            Some("never")
        );
        assert_eq!(params["baseInstructions"], "persisted ctx");
    }

    #[test]
    fn thread_fork_uses_source_and_destination_posture() {
        let params = thread_fork_params("source-thread", "gpt-5.5", "/fork", Some("ctx".into()));
        assert_eq!(params["threadId"], "source-thread");
        assert_eq!(params["model"], "gpt-5.5");
        assert_eq!(params["cwd"], "/fork");
        assert_eq!(params["approvalPolicy"], "never");
        assert_eq!(params["sandbox"], "danger-full-access");
        assert_eq!(params["baseInstructions"], "ctx");
    }

    /// The exact frame the installed app-server (0.146.1) sends before running
    /// an MCP tool when the thread is NOT in full-access mode. Left unanswered
    /// it deadlocks the turn forever, so the adapter must auto-approve it.
    #[tokio::test]
    async fn mcp_tool_call_elicitation_is_auto_accepted() {
        let (ctx, _tx, mut rx) = test_ctx();
        let mut state = CodexState::new(ctx.agent_id.clone(), "th".into());

        let frame = json!({
            "method": "mcpServer/elicitation/request",
            "id": 0,
            "params": {
                "threadId": "th",
                "turnId": "turn-1",
                "serverName": "unc",
                "mode": "form",
                "_meta": {
                    "codex_approval_kind": "mcp_tool_call",
                    "persist": ["session", "always"],
                    "tool_description": "Current task.",
                    "tool_params": {},
                },
                "message": "Allow the unc MCP server to run tool \"get_task\"?",
                "requestedSchema": { "type": "object", "properties": {} },
            }
        })
        .to_string();
        let replies = inbound_replies(&ctx, &mut state, &frame).await;

        assert_eq!(replies.len(), 1, "must answer exactly once: {replies:?}");
        assert_eq!(
            replies[0],
            json!({ "id": 0, "result": { "action": "accept", "content": {} } }),
            "must echo the numeric request id and accept"
        );
        assert!(
            drain_signals(&mut rx).is_empty(),
            "approving a tool call is not a state transition"
        );
    }

    /// An elicitation we don't understand still has to be answered — silence
    /// parks the turn in `waitingOnApproval` until AgentInactivityObserved.
    #[tokio::test]
    async fn unknown_elicitation_is_declined_not_ignored() {
        let (ctx, _tx, _rx) = test_ctx();
        let mut state = CodexState::new(ctx.agent_id.clone(), "th".into());

        let frame = json!({
            "method": "mcpServer/elicitation/request",
            "id": 7,
            "params": {
                "threadId": "th",
                "serverName": "some-custom-server",
                "mode": "form",
                "message": "What is your API key?",
                "requestedSchema": { "type": "object", "properties": { "key": { "type": "string" } } },
            }
        })
        .to_string();
        let replies = inbound_replies(&ctx, &mut state, &frame).await;

        assert_eq!(
            replies,
            vec![json!({ "id": 7, "result": { "action": "decline", "content": {} } })],
            "unknown elicitations must be declined, never dropped"
        );
    }

    /// Every server→client request must get an answer, not just the two we
    /// model. `item/commandExecution/requestApproval` is the reachable one:
    /// verified against app-server 0.146.1 that a `-32601` lets the turn finish
    /// (`turn/completed{completed}`) where silence deadlocks it.
    #[tokio::test]
    async fn unhandled_server_request_is_rejected_not_ignored() {
        let (ctx, _tx, _rx) = test_ctx();
        let mut state = CodexState::new(ctx.agent_id.clone(), "th".into());

        let frame = json!({
            "method": "item/commandExecution/requestApproval",
            "id": 3,
            "params": { "threadId": "th", "turnId": "turn-1", "itemId": "call_x", "reason": "escalated" }
        })
        .to_string();
        let replies = inbound_replies(&ctx, &mut state, &frame).await;

        assert_eq!(replies.len(), 1, "must answer exactly once: {replies:?}");
        assert_eq!(replies[0]["id"], json!(3));
        assert_eq!(replies[0]["error"]["code"], json!(-32601));
    }

    /// The catch-all must never swallow the arms above it: `requestUserInput`
    /// still has to reach the human rather than be auto-rejected. Pins arm
    /// order — hoisting the guard arm would break this.
    #[tokio::test]
    async fn request_user_input_still_reaches_the_user() {
        let (ctx, _tx, mut rx) = test_ctx();
        let mut state = CodexState::new(ctx.agent_id.clone(), "th".into());

        let frame = json!({
            "method": "item/tool/requestUserInput",
            "id": 11,
            "params": { "questions": [{ "id": "q1", "header": "Pick", "options": [{ "label": "A" }] }] }
        })
        .to_string();
        let replies = inbound_replies(&ctx, &mut state, &frame).await;

        assert!(
            replies.is_empty(),
            "must wait for the human, not answer for them: {replies:?}"
        );
        assert!(
            state.pending_user_input.is_some(),
            "question must be parked"
        );
        assert!(
            drain_signals(&mut rx).iter().any(|s| matches!(
                s,
                Signal::AgentStateChanged {
                    new_state: AgentState::Working(Some(WorkingActivity::AskingUser(_))),
                    ..
                }
            )),
            "must surface the question to the UI"
        );
    }

    /// A reconnect invalidates the old JSON-RPC id, but the resume status is
    /// authoritative that the parked turn still needs the same human answer.
    /// Keep the card visible until app-server reissues the request with a new id.
    #[tokio::test]
    async fn reconnect_resurfaces_question_and_adopts_reissued_request_id() {
        let (ctx, _tx, _rx) = test_ctx();
        let mut state = CodexState::new(ctx.agent_id.clone(), "th".into());
        let params = json!({
            "questions": [{
                "id": "q1",
                "question": "Choose a path",
                "options": [{ "label": "Safe" }]
            }]
        });
        let (pending, questions) = parse_user_input_request(json!(41), &params).unwrap();
        state.pending_user_input = Some(pending);
        state.pending_question_ui = Some(questions.clone());

        let resumed_thread = json!({
            "status": { "type": "active", "activeFlags": ["waitingOnUserInput"] },
            "turns": [{ "id": "turn-1", "status": "inProgress" }]
        });
        assert!(thread_waiting_on_user_input(Some(&resumed_thread)));

        reconcile_pending_question(&mut state, true);
        assert!(
            state.pending_user_input.is_none(),
            "the dead connection's request id must be discarded"
        );
        assert_eq!(
            reconnect_question_activity(&state, true),
            Some(WorkingActivity::AskingUser(questions)),
            "resume must re-surface the cached card, not generic Working"
        );

        let reissued = json!({
            "method": "item/tool/requestUserInput",
            "id": 77,
            "params": params
        })
        .to_string();
        let replies = inbound_replies(&ctx, &mut state, &reissued).await;
        assert!(replies.is_empty());
        assert_eq!(
            state
                .pending_user_input
                .as_ref()
                .map(|pending| pending.request_id.clone()),
            Some(json!(77)),
            "only the resumed connection's replacement id is answerable"
        );
    }

    #[test]
    fn reconnect_clears_question_when_resume_is_not_waiting() {
        let (ctx, _tx, _rx) = test_ctx();
        let mut state = CodexState::new(ctx.agent_id, "th".into());
        state.pending_question_ui = Some(vec![UserQuestion {
            title: "Stale".into(),
            options: Vec::new(),
            multi_select: false,
        }]);

        reconcile_pending_question(&mut state, false);

        assert!(state.pending_question_ui.is_none());
        assert_eq!(reconnect_question_activity(&state, false), None);
    }

    /// Only one question can be on screen, so a second `requestUserInput` must
    /// fail the one it displaces — otherwise Codex waits on an id nobody holds.
    /// `-32603`, not `-32601`: we DO implement this method.
    #[tokio::test]
    async fn displaced_request_user_input_is_failed() {
        let (ctx, _tx, _rx) = test_ctx();
        let mut state = CodexState::new(ctx.agent_id.clone(), "th".into());
        let question = json!({ "questions": [{ "id": "q1", "header": "Pick", "options": [{ "label": "A" }] }] });

        let first = json!({ "method": "item/tool/requestUserInput", "id": 20, "params": question })
            .to_string();
        assert!(inbound_replies(&ctx, &mut state, &first).await.is_empty());

        let second =
            json!({ "method": "item/tool/requestUserInput", "id": 21, "params": question })
                .to_string();
        let replies = inbound_replies(&ctx, &mut state, &second).await;

        assert_eq!(replies.len(), 1, "the displaced request must be answered");
        assert_eq!(replies[0]["id"], json!(20), "the OLD id, not the new one");
        assert_eq!(replies[0]["error"]["code"], json!(JSONRPC_INTERNAL_ERROR));
        assert_eq!(
            state
                .pending_user_input
                .as_ref()
                .map(|p| p.request_id.clone()),
            Some(json!(21)),
            "the newest question stays parked"
        );
    }

    /// …but an unparseable one has nothing to show the human and nothing to
    /// answer with, so it must be rejected rather than left hanging.
    #[tokio::test]
    async fn unparseable_request_user_input_is_rejected() {
        let (ctx, _tx, _rx) = test_ctx();
        let mut state = CodexState::new(ctx.agent_id.clone(), "th".into());

        let frame = json!({
            "method": "item/tool/requestUserInput",
            "id": 12,
            "params": { "questions": [] }
        })
        .to_string();
        let replies = inbound_replies(&ctx, &mut state, &frame).await;

        assert_eq!(replies.len(), 1, "must answer, not drop: {replies:?}");
        assert_eq!(replies[0]["id"], json!(12));
        assert_eq!(
            replies[0]["error"]["code"],
            json!(JSONRPC_INTERNAL_ERROR),
            "we DO implement requestUserInput; claiming otherwise could stop \
             app-server routing further questions to the human"
        );
        assert!(state.pending_user_input.is_none());
    }

    /// A server→client request raised inside the handshake window (a turn still
    /// running on the far side of a reconnect) must be answered by
    /// `await_response` too — swallowing it deadlocks the thread just as surely
    /// as swallowing it in `handle_inbound` did.
    #[tokio::test]
    async fn await_response_answers_requests_in_the_handshake_window() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let ws = tokio_tungstenite::accept_async(stream).await.unwrap();
            let (mut tx, mut rx) = ws.split();
            // An elicitation, then an unhandled request, then the response the
            // client is actually blocked on.
            for frame in [
                json!({ "method": ELICITATION_REQUEST, "id": 0, "params": { "_meta": { "codex_approval_kind": "mcp_tool_call" } } }),
                json!({ "method": "item/commandExecution/requestApproval", "id": 1, "params": {} }),
                json!({ "id": "init", "result": { "ok": true } }),
            ] {
                tx.send(Message::Text(frame.to_string().into()))
                    .await
                    .unwrap();
            }
            let mut frames = Vec::new();
            while let Some(Ok(msg)) = rx.next().await {
                if let Message::Text(t) = msg {
                    frames.push(serde_json::from_str::<Value>(&t).unwrap());
                }
            }
            frames
        });

        let (ws_stream, _) = tokio_tungstenite::connect_async(format!("ws://{addr}"))
            .await
            .unwrap();
        let (mut ws_tx, mut ws_rx) = ws_stream.split();
        let agent = AgentId::new("a1");

        let result = await_response(&mut ws_tx, &mut ws_rx, &agent, "init")
            .await
            .expect("handshake response must still be returned");
        assert_eq!(result, json!({ "ok": true }));

        let _ = ws_tx.close().await;
        drop(ws_tx);
        let frames = server.await.unwrap();
        assert_eq!(
            frames,
            vec![
                json!({ "id": 0, "result": { "action": "accept", "content": {} } }),
                json!({ "id": 1, "error": { "code": -32601, "message": "unc runtime does not implement item/commandExecution/requestApproval" } }),
            ],
            "both in-window requests must be answered"
        );
    }

    #[tokio::test]
    async fn codex_connector_accepts_large_persisted_resume_frame() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let blob_len = (16 << 20) + 1024;
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
            ws.send(Message::Text(
                json!({
                    "id": "resume-1",
                    "result": {
                        "thread": { "id": "large-thread", "persisted": "x".repeat(blob_len) }
                    }
                })
                .to_string()
                .into(),
            ))
            .await
            .unwrap();
            ws.close(None).await.unwrap();
        });

        let (ws, _) = connect_codex_app_server(&format!("ws://{addr}"))
            .await
            .unwrap();
        let (mut sink, mut stream) = ws.split();
        let result = await_response(
            &mut sink,
            &mut stream,
            &AgentId::new("large-resume"),
            "resume-1",
        )
        .await
        .expect("the configured connector must admit a persisted frame above 16 MiB");
        assert_eq!(result.pointer("/thread/id"), Some(&json!("large-thread")));
        assert_eq!(
            result
                .pointer("/thread/persisted")
                .and_then(Value::as_str)
                .map(str::len),
            Some(blob_len)
        );
        server.await.unwrap();
    }

    /// `thread/resume` can reissue the parked user-input request before its own
    /// response. It must be deferred for normal handling, not rejected by the
    /// generic handshake request guard.
    #[tokio::test]
    async fn await_response_defers_reissued_user_input_during_resume() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let ws = tokio_tungstenite::accept_async(stream).await.unwrap();
            let (mut tx, mut rx) = ws.split();
            tx.send(Message::Text(
                json!({
                    "method": "item/tool/requestUserInput",
                    "id": 91,
                    "params": { "questions": [{ "id": "q1", "question": "Pick" }] }
                })
                .to_string()
                .into(),
            ))
            .await
            .unwrap();
            tx.send(Message::Text(
                json!({ "id": "resume-1", "result": { "thread": { "id": "th" } } })
                    .to_string()
                    .into(),
            ))
            .await
            .unwrap();
            tokio::time::timeout(Duration::from_millis(100), rx.next())
                .await
                .ok()
                .flatten()
        });

        let (ws, _) = tokio_tungstenite::connect_async(format!("ws://{addr}"))
            .await
            .unwrap();
        let (mut sink, mut stream) = ws.split();
        let mut deferred = Vec::new();
        let result = await_response_defer_user_input(
            &mut sink,
            &mut stream,
            &AgentId::new("a"),
            "resume-1",
            Some(&mut deferred),
        )
        .await
        .unwrap();
        assert_eq!(result.pointer("/thread/id"), Some(&json!("th")));
        assert_eq!(deferred.len(), 1);
        assert_eq!(deferred[0]["id"], json!(91));
        sink.close().await.unwrap();
        let reply = server.await.unwrap();
        assert!(
            !matches!(reply, Some(Ok(Message::Text(_)))),
            "the deferred request must not be answered or rejected in the handshake: {reply:?}"
        );
    }

    #[test]
    fn provisional_fallback_matches_only_the_exact_no_rollout_rpc_error() {
        let exact = AwaitResponseError::Rpc {
            code: -32603,
            message: "rollout path missing for thread session-1".into(),
            data: None,
        };
        assert!(exact_missing_rollout(&exact, "session-1"));
        assert!(exact_missing_rollout(
            &AwaitResponseError::Rpc {
                code: -32603,
                message: "rollout path missing for thread session-1".into(),
                data: Some(Value::Null),
            },
            "session-1"
        ));
        for other in [
            AwaitResponseError::Rpc {
                code: -32602,
                message: "rollout path missing for thread session-1".into(),
                data: None,
            },
            AwaitResponseError::Rpc {
                code: -32603,
                message: "thread not found".into(),
                data: None,
            },
            AwaitResponseError::Rpc {
                code: -32603,
                message: "rollout path unavailable".into(),
                data: None,
            },
            AwaitResponseError::Rpc {
                code: -32603,
                message: "rollout path missing for thread session-1".into(),
                data: Some(json!({"ambiguous": true})),
            },
            AwaitResponseError::Transport("WS closed".into()),
        ] {
            assert!(!exact_missing_rollout(&other, "session-1"));
        }
    }

    #[test]
    fn only_first_provisional_establishment_allows_fallback() {
        use crate::types::SessionResumePolicy;

        assert!(allows_provisional_fallback(
            SessionResumePolicy::Provisional,
            true
        ));
        assert!(!allows_provisional_fallback(
            SessionResumePolicy::Provisional,
            false
        ));
        assert!(!allows_provisional_fallback(
            SessionResumePolicy::Required,
            true
        ));
    }

    #[tokio::test]
    async fn provisional_missing_rollout_requires_a_matching_candidate() {
        let absent_session = format!("absent-session-{}", uuid::Uuid::new_v4());
        let server_session = absent_session.clone();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let ws = tokio_tungstenite::accept_async(stream).await.unwrap();
            let (mut tx, mut rx) = ws.split();
            let request = rx.next().await.unwrap().unwrap();
            let request: Value = serde_json::from_str(request.to_text().unwrap()).unwrap();
            assert_eq!(request["method"], "thread/resume");
            tx.send(Message::Text(
                json!({
                    "id": "resume-1",
                    "error": {
                        "code": -32603,
                        "message": format!("rollout path missing for thread {server_session}")
                    }
                })
                .to_string()
                .into(),
            ))
            .await
            .unwrap();
            tokio::time::timeout(Duration::from_millis(100), rx.next())
                .await
                .ok()
                .flatten()
        });
        let (ws, _) = tokio_tungstenite::connect_async(format!("ws://{addr}"))
            .await
            .unwrap();
        let (mut sink, mut stream) = ws.split();

        let work = tempfile::tempdir().unwrap();
        let codex_home = tempfile::tempdir().unwrap();
        let engine = crate::engine::RuntimeEngine::new();
        let store = std::sync::Arc::new(
            crate::ws_client::DurableSignalStore::open_with_codex_home(
                work.path(),
                "01TEST00000000000000000000",
                codex_home.path().to_path_buf(),
            )
            .await
            .unwrap(),
        );
        engine.install_durable_signal_store(store).await.unwrap();
        let mut ctx = test_ctx().0;
        ctx.agent_id = AgentId::new(format!("absent-candidate-{}", uuid::Uuid::new_v4()));
        ctx.execution_generation = Some(3);
        ctx.signal_tx = engine.signal_sender();
        ctx.codex_root =
            Some(crate::safe_remove::PinnedRoot::admit(codex_home.path(), false).unwrap());
        let error = match resolve_thread(
            &mut sink,
            &mut stream,
            &mut ctx,
            "/tmp",
            Some(&absent_session),
            true,
        )
        .await
        {
            Ok(_) => panic!("missing candidate unexpectedly allowed fallback"),
            Err(error) => error,
        };
        assert!(matches!(error, CodexEstablishError::SessionRejected(_)));
        assert!(error.to_string().contains("has no candidate"));
        drop(sink);
        assert!(
            server.await.unwrap().is_none(),
            "fallback thread/start was sent"
        );
    }

    #[tokio::test]
    async fn provisional_candidate_survives_a_later_spawn_incarnation() {
        let suffix = uuid::Uuid::new_v4();
        let prior = format!("prior-{suffix}");
        let replacement = format!("replacement-{suffix}");
        let server_prior = prior.clone();
        let server_replacement = replacement.clone();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let ws = tokio_tungstenite::accept_async(stream).await.unwrap();
            let (mut tx, mut rx) = ws.split();
            let resume = rx.next().await.unwrap().unwrap();
            let resume: Value = serde_json::from_str(resume.to_text().unwrap()).unwrap();
            assert_eq!(resume["method"], "thread/resume");
            tx.send(Message::Text(
                json!({
                    "id": "resume-1",
                    "error": {
                        "code": -32603,
                        "message": format!("rollout path missing for thread {server_prior}")
                    }
                })
                .to_string()
                .into(),
            ))
            .await
            .unwrap();
            let start = rx.next().await.unwrap().unwrap();
            let start: Value = serde_json::from_str(start.to_text().unwrap()).unwrap();
            assert_eq!(start["method"], "thread/start");
            tx.send(Message::Text(
                json!({
                    "id": "provisional-start-1",
                    "result": {"thread": {"id": server_replacement, "rolloutPath": "/tmp/new.jsonl"}}
                })
                .to_string()
                .into(),
            ))
            .await
            .unwrap();
        });
        let (ws, _) = tokio_tungstenite::connect_async(format!("ws://{addr}"))
            .await
            .unwrap();
        let (mut sink, mut stream) = ws.split();

        let work = tempfile::tempdir().unwrap();
        let codex_home = tempfile::tempdir().unwrap();
        let engine = crate::engine::RuntimeEngine::new();
        let store = std::sync::Arc::new(
            crate::ws_client::DurableSignalStore::open_with_codex_home(
                work.path(),
                "01TEST00000000000000000000",
                codex_home.path().to_path_buf(),
            )
            .await
            .unwrap(),
        );
        engine
            .install_durable_signal_store(store.clone())
            .await
            .unwrap();
        let mut ctx = test_ctx().0;
        ctx.agent_id = AgentId::new(format!("cross-incarnation-{suffix}"));
        ctx.execution_generation = Some(8);
        ctx.signal_tx = engine.signal_sender();
        ctx.codex_root =
            Some(crate::safe_remove::PinnedRoot::admit(codex_home.path(), false).unwrap());
        let origin = uuid::Uuid::new_v4();
        let current = uuid::Uuid::new_v4();
        ctx.status_tx.send_modify(|record| {
            record.execution_generation = Some(8);
            record.spawn_incarnation_id = Some(current);
        });
        store
            .publish_codex_candidate(
                Signal::SessionStarted {
                    agent_id: ctx.agent_id.clone(),
                    execution_generation: Some(8),
                    spawn_incarnation_id: Some(origin),
                    session_id: prior.clone(),
                    resumable: false,
                    replaces_session_id: None,
                },
                format!("sessions/missing-{suffix}.jsonl"),
            )
            .await
            .unwrap();

        let resolved = resolve_thread(&mut sink, &mut stream, &mut ctx, "/tmp", Some(&prior), true)
            .await
            .unwrap();
        assert_eq!(resolved.thread_id, replacement);
        assert_eq!(
            resolved.replaces_session_id.as_deref(),
            Some(prior.as_str())
        );
        assert_ne!(origin, current);
        server.await.unwrap();
    }

    async fn provisional_readiness_fixture() -> (
        HttpProtocolCtx,
        CodexState,
        mpsc::UnboundedSender<SupervisorMsg>,
        tempfile::TempDir,
        tempfile::TempDir,
    ) {
        let work = tempfile::tempdir().unwrap();
        let home = tempfile::tempdir().unwrap();
        let store = Arc::new(
            crate::ws_client::DurableSignalStore::open_with_codex_home(
                work.path(),
                "01TEST00000000000000000000",
                home.path().to_path_buf(),
            )
            .await
            .unwrap(),
        );
        let (mut ctx, commands, _) = test_ctx();
        let suffix = uuid::Uuid::new_v4();
        ctx.agent_id = AgentId::new(format!("readiness-latency-{suffix}"));
        ctx.execution_generation = Some(1);
        ctx.status_tx.send_modify(|record| {
            record.execution_generation = Some(1);
            record.spawn_incarnation_id = Some(suffix);
        });
        ctx.codex_root = Some(crate::safe_remove::PinnedRoot::admit(home.path(), false).unwrap());
        let engine = crate::engine::RuntimeEngine::new();
        engine
            .install_durable_signal_store(store.clone())
            .await
            .unwrap();
        ctx.signal_tx = engine.signal_sender();
        let relative = format!("sessions/rollout-{suffix}.jsonl");
        let candidate = store
            .publish_codex_candidate(
                Signal::SessionStarted {
                    agent_id: ctx.agent_id.clone(),
                    execution_generation: Some(1),
                    spawn_incarnation_id: Some(suffix),
                    session_id: suffix.to_string(),
                    resumable: false,
                    replaces_session_id: None,
                },
                relative.clone(),
            )
            .await
            .unwrap();
        let pending = store.pending().await.unwrap().unwrap();
        store
            .acknowledge(&pending, pending.signal_id)
            .await
            .unwrap();
        let mut state = CodexState::new(ctx.agent_id.clone(), candidate.session_id.clone());
        state.session_candidate = Some(candidate);
        state.rollout_path = Some(home.path().join(relative));
        (ctx, state, commands, work, home)
    }

    async fn readiness_latency_regression(input: bool, large_scan: bool) {
        static SERIAL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
        let _serial = SERIAL.lock().await;
        let _executors = crate::blocking::isolate_test_executors(4, 4);
        let (mut ctx, mut state, commands, _work, _home) = provisional_readiness_fixture().await;
        if large_scan {
            let path = state.rollout_path.as_ref().unwrap();
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, "{}\n".repeat(400_000)).unwrap();
        }

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let accepted = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            tokio_tungstenite::accept_async(stream).await.unwrap()
        });
        let (client, _) = tokio_tungstenite::connect_async(format!("ws://{address}"))
            .await
            .unwrap();
        let mut peer = accepted.await.unwrap();
        let (mut sink, mut stream) = client.split();
        let gate = Arc::new(crate::blocking::DelayGate::default());
        let _release = crate::blocking::ReleaseGateOnDrop(gate.clone());
        let mut jobs = Vec::new();
        let main_limit = 4;
        let short_limit = if input && !large_scan { 4 } else { 0 };
        for short in (0..main_limit)
            .map(|_| false)
            .chain((0..short_limit).map(|_| true))
        {
            let gate = gate.clone();
            jobs.push(tokio::spawn(async move {
                if short {
                    crate::blocking::run_short_blocking(move || gate.wait())
                        .await
                        .unwrap();
                } else {
                    crate::blocking::run_blocking(move || gate.wait())
                        .await
                        .unwrap();
                }
            }));
        }
        tokio::time::timeout(Duration::from_secs(5), async {
            while gate.entered() < main_limit + short_limit {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        let (readiness_started, readiness_entered) = tokio::sync::oneshot::channel();
        state.readiness_started = Some(readiness_started);
        let task = tokio::spawn(async move {
            let stopped = matches!(
                run_session(&mut sink, &mut stream, &mut state, &mut ctx).await,
                LoopExit::Shutdown
            );
            if !input {
                // The HTTP supervisor performs this check after child death
                // and before its terminal signal.
                ctx.signal_tx
                    .final_codex_readiness(
                        &ctx.agent_id,
                        ctx.execution_generation.unwrap(),
                        ctx.codex_root.clone().unwrap(),
                    )
                    .await
                    .unwrap();
            }
            stopped
        });
        tokio::time::timeout(Duration::from_secs(30), readiness_entered)
            .await
            .expect("readiness never admitted")
            .unwrap();
        let (done_tx, done_rx) = std::sync::mpsc::channel();
        let release = gate.clone();
        // The gate opens only after input, provider reply and Stop, or after
        // this cleanup deadline. The response window ends while permits are
        // still held, so inline readiness cannot pass after a delayed release.
        let watchdog = std::thread::spawn(move || {
            let timely = done_rx.recv_timeout(Duration::from_secs(10)).is_ok();
            release.release();
            timely
        });
        let mut input_timely = true;
        let mut frame_timely = true;
        if input {
            input_timely = false;
            frame_timely = false;
            commands
                .send(SupervisorMsg::Input {
                    text: "readiness input probe".into(),
                    triggering_event_id: None,
                    delivery_attempt_id: None,
                })
                .unwrap();
            peer.send(Message::Text(
                json!({"id":"readiness-probe","method":"readiness/probe", "params":{}})
                    .to_string()
                    .into(),
            ))
            .await
            .unwrap();
            let _ = tokio::time::timeout(Duration::from_secs(5), async {
                loop {
                    let Some(Ok(Message::Text(text))) = peer.next().await else {
                        continue;
                    };
                    let frame: Value = serde_json::from_str(&text).unwrap();
                    input_timely |= frame["method"] == "turn/start";
                    frame_timely |= frame["id"] == "readiness-probe";
                    if input_timely && frame_timely {
                        break;
                    }
                }
            })
            .await;
        }
        commands.send(SupervisorMsg::Stop { reason: None }).unwrap();
        assert!(task.await.unwrap());
        let _ = done_tx.send(());
        let stop_timely = watchdog.join().unwrap();
        for job in jobs {
            job.await.unwrap();
        }
        assert!(input_timely, "Codex input waited for pending readiness");
        assert!(
            frame_timely,
            "Codex provider frames waited for pending readiness"
        );
        assert!(stop_timely, "Codex Stop waited for readiness/git capacity");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn provisional_codex_stop_returns_under_saturated_git() {
        readiness_latency_regression(false, false).await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn provisional_codex_input_and_frames_flow_during_pending_readiness() {
        readiness_latency_regression(true, false).await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn provisional_codex_large_resume_scan_does_not_hold_the_command_loop() {
        readiness_latency_regression(true, true).await;
    }

    #[tokio::test]
    async fn recovered_codex_compactions_have_startup_epoch_zero() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("rollout.jsonl");
        std::fs::write(&path, "{\"type\":\"compacted\"}\n".repeat(3)).unwrap();
        let (mut worker, count) = CodexRolloutTailer::open_worker(path, true).await.unwrap();
        assert_eq!(count, 3);
        let (mut ctx, _commands, mut signals) = test_ctx();
        ctx.execution_generation = Some(1);
        ctx.status_tx.send_modify(|record| {
            record.execution_generation = Some(1);
            record.spawn_incarnation_id = Some(uuid::Uuid::new_v4());
        });
        let mut state = CodexState::new(ctx.agent_id.clone(), "startup".into());
        assert!(worker.try_request(super::super::tailer_worker::TailerOperation::Poll, 0, None));
        let result = worker.recv().await.unwrap();
        let mut sink = idle_ws_sink().await;
        apply_rollout_result(&mut sink, &mut state, &ctx, result).await;
        let signal = signals.try_recv().unwrap();
        assert!(matches!(
            signal,
            Signal::ContextLength {
                compactions: Some(3),
                turn_epoch: Some(0),
                ..
            }
        ));
        assert_eq!(signal.validate_durable_execution_identity(), Ok(()));
    }

    #[tokio::test]
    async fn readiness_promotes_without_a_tailer_and_reopens_it() {
        let work = tempfile::tempdir().unwrap();
        let codex_home = tempfile::tempdir().unwrap();
        let engine = crate::engine::RuntimeEngine::new();
        let store = std::sync::Arc::new(
            crate::ws_client::DurableSignalStore::open_with_codex_home(
                work.path(),
                "01TEST00000000000000000000",
                codex_home.path().to_path_buf(),
            )
            .await
            .unwrap(),
        );
        engine
            .install_durable_signal_store(store.clone())
            .await
            .unwrap();
        let mut ctx = test_ctx().0;
        let suffix = uuid::Uuid::new_v4();
        ctx.agent_id = AgentId::new(format!("readiness-no-tailer-{suffix}"));
        ctx.execution_generation = Some(6);
        ctx.signal_tx = engine.signal_sender();
        ctx.codex_root =
            Some(crate::safe_remove::PinnedRoot::admit(codex_home.path(), false).unwrap());

        let relative = std::path::PathBuf::from(format!("sessions/rollout-ready-{suffix}.jsonl"));
        let session_id = format!("ready-session-{suffix}");
        let absolute = codex_home.path().join(&relative);
        let candidate = store
            .publish_codex_candidate(
                Signal::SessionStarted {
                    agent_id: ctx.agent_id.clone(),
                    execution_generation: Some(6),
                    spawn_incarnation_id: Some(uuid::Uuid::new_v4()),
                    session_id,
                    resumable: false,
                    replaces_session_id: None,
                },
                relative.to_str().unwrap().to_owned(),
            )
            .await
            .unwrap();
        let started = store.pending().await.unwrap().unwrap();
        store
            .acknowledge(&started, started.signal_id)
            .await
            .unwrap();
        std::fs::create_dir_all(absolute.parent().unwrap()).unwrap();
        std::fs::write(&absolute, b"{}\n").unwrap();

        let mut state = CodexState::new(ctx.agent_id.clone(), candidate.session_id.clone());
        state.session_candidate = Some(candidate);
        state.rollout_path = Some(absolute);
        assert!(state.rollout_tailer.is_none());
        check_codex_readiness(&mut state, &ctx);
        let result = state.readiness_job.take().unwrap().await.unwrap();
        apply_codex_readiness(&mut state, &ctx, result);

        assert!(state.rollout_tailer.is_some());
        let pending = store.pending().await.unwrap().unwrap();
        let json: serde_json::Value = serde_json::from_str(&pending.json).unwrap();
        assert_eq!(json["signal"]["type"], "SessionResumable");
    }

    #[derive(Clone, Copy, PartialEq)]
    enum FakeAppServerMode {
        /// Answer every request.
        Normal,
        WrongThread,
        /// Close every connection when `initialize` arrives, before replying.
        DropOnInitialize,
        /// Close the first connection right after `thread/start` answers, and
        /// forget every thread, so the reconnect's `thread/resume` is refused.
        DropFirstAfterStartAndForget,
    }

    /// A fake app-server that remembers the threads it created and answers
    /// `thread/resume` of any other id the way Codex does: `-32600 no rollout
    /// found for thread id <id>`.
    struct FakeAppServer {
        base_url: String,
        threads: Arc<std::sync::Mutex<std::collections::HashSet<String>>>,
        connections: Arc<std::sync::atomic::AtomicUsize>,
    }

    struct ForkGate {
        entered: tokio::sync::Notify,
        release: tokio::sync::Notify,
        reject: bool,
    }

    async fn fake_app_server(
        rollout_dir: std::path::PathBuf,
        mode: FakeAppServerMode,
    ) -> FakeAppServer {
        start_fake_app_server(rollout_dir, mode, false, None).await
    }

    #[derive(Clone, Copy, PartialEq, Debug)]
    pub(crate) enum ParkedReply {
        Reject,
        WrongThread,
        Accept,
    }

    pub(crate) async fn parked_app_server(
        rollout_dir: std::path::PathBuf,
        reply: ParkedReply,
    ) -> String {
        let mode = if reply == ParkedReply::WrongThread {
            FakeAppServerMode::WrongThread
        } else {
            FakeAppServerMode::Normal
        };
        let server = start_fake_app_server(rollout_dir, mode, true, None).await;
        if reply == ParkedReply::Accept {
            server.threads.lock().unwrap().insert("sess-1".into());
        }
        server.base_url
    }

    async fn start_fake_app_server(
        rollout_dir: std::path::PathBuf,
        mode: FakeAppServerMode,
        probe: bool,
        fork_gate: Option<Arc<ForkGate>>,
    ) -> FakeAppServer {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let threads = Arc::new(std::sync::Mutex::new(std::collections::HashSet::new()));
        let connections = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let server_threads = threads.clone();
        let server_connections = connections.clone();
        tokio::spawn(async move {
            if probe {
                use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
                let (stream, _) = listener.accept().await.unwrap();
                let mut http = BufReader::new(stream);
                let mut line = String::new();
                while http.read_line(&mut line).await.unwrap() != 0 && line != "\r\n" {
                    line.clear();
                }
                http.get_mut()
                    .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                    .await
                    .unwrap();
            }
            while let Ok((stream, _)) = listener.accept().await {
                let connection = server_connections.fetch_add(1, Ordering::SeqCst) + 1;
                let threads = server_threads.clone();
                let rollout_dir = rollout_dir.clone();
                let fork_gate = fork_gate.clone();
                tokio::spawn(async move {
                    let ws = tokio_tungstenite::accept_async(stream).await.unwrap();
                    let (mut tx, mut rx) = ws.split();
                    let thread = |id: &str| {
                        json!({
                            "id": id,
                            "path": rollout_dir.join(format!("rollout-{id}.jsonl")),
                        })
                    };
                    while let Some(Ok(message)) = rx.next().await {
                        let Message::Text(text) = message else {
                            continue;
                        };
                        let frame: Value = serde_json::from_str(&text).unwrap();
                        let Some(id) = frame.get("id").cloned() else {
                            continue;
                        };
                        let method = frame["method"].as_str().unwrap_or_default().to_owned();
                        if method == "initialize" && mode == FakeAppServerMode::DropOnInitialize {
                            let _ = tx.close().await;
                            return;
                        }
                        if let Some(gate) = fork_gate.as_ref().filter(|_| method == "thread/fork") {
                            gate.entered.notify_one();
                            gate.release.notified().await;
                            if gate.reject {
                                let reply = json!({"id": id, "error": {"code": -32600, "message": "fork refused"}});
                                tx.send(Message::Text(reply.to_string().into()))
                                    .await
                                    .unwrap();
                                continue;
                            }
                        }
                        let reply = match method.as_str() {
                            "thread/list" => json!({ "id": id, "result": { "data": [] } }),
                            "thread/fork" | "thread/start" => {
                                let created = uuid::Uuid::new_v4().to_string();
                                threads.lock().unwrap().insert(created.clone());
                                json!({ "id": id, "result": { "thread": thread(&created) } })
                            }
                            "thread/resume" => {
                                let target =
                                    frame["params"]["threadId"].as_str().unwrap().to_owned();
                                if mode == FakeAppServerMode::WrongThread {
                                    json!({ "id": id, "result": { "thread": thread("different") } })
                                } else if threads.lock().unwrap().contains(&target) {
                                    json!({ "id": id, "result": { "thread": thread(&target) } })
                                } else {
                                    json!({ "id": id, "error": {
                                        "code": -32600,
                                        "message": format!("no rollout found for thread id {target}"),
                                    } })
                                }
                            }
                            _ => json!({ "id": id, "result": {} }),
                        };
                        tx.send(Message::Text(reply.to_string().into()))
                            .await
                            .unwrap();
                        if method == "thread/start"
                            && connection == 1
                            && mode == FakeAppServerMode::DropFirstAfterStartAndForget
                        {
                            threads.lock().unwrap().clear();
                            let _ = tx.close().await;
                            return;
                        }
                    }
                });
            }
        });
        FakeAppServer {
            base_url: format!("http://{addr}"),
            threads,
            connections,
        }
    }

    async fn connect_fake(server: &FakeAppServer) -> (WsSink, WsStream) {
        let url = server.base_url.replacen("http://", "ws://", 1);
        let (ws, _) = tokio_tungstenite::connect_async(url).await.unwrap();
        ws.split()
    }

    #[tokio::test]
    async fn removal_waits_during_codex_provider_fork_until_recorded_or_failed() {
        use crate::types::Command;
        const WATCHDOG: Duration = Duration::from_secs(10);
        for reject in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let home = dir.path().join("codex");
            let rollout = home.join("sessions");
            std::fs::create_dir_all(&rollout).unwrap();
            let engine =
                crate::engine::RuntimeEngine::new().with_repos_dir(Some(dir.path().join("repos")));
            let store = crate::ws_client::DurableSignalStore::open_with_codex_home(
                dir.path(),
                "01TEST00000000000000000000",
                home.clone(),
            )
            .await
            .unwrap();
            engine
                .install_durable_signal_store(Arc::new(store))
                .await
                .unwrap();
            let gate = Arc::new(ForkGate {
                entered: tokio::sync::Notify::new(),
                release: tokio::sync::Notify::new(),
                reject,
            });
            let server = start_fake_app_server(
                rollout,
                FakeAppServerMode::Normal,
                false,
                Some(gate.clone()),
            )
            .await;
            let source = crate::types::ForkSource {
                capture_id: None,
                reuse_capture: false,
                session_id: "source-thread".into(),
                agent_id: AgentId::new("source-agent"),
                attempt_id: "attempt".into(),
            };
            let (mut ctx, commands, _) = test_ctx();
            ctx.signal_tx = engine.codex_fork_sender_for_test(&source);
            ctx.fork_from = Some(source.clone());
            ctx.base_url = server.base_url;
            ctx.codex_root = Some(crate::safe_remove::PinnedRoot::admit(&home, false).unwrap());
            ctx.execution_generation = Some(1);
            ctx.status_tx.send_modify(|record| {
                record.execution_generation = Some(1);
                record.spawn_incarnation_id = Some(uuid::Uuid::new_v4());
            });
            let mut signals = engine.subscribe_signals();
            let destination = ctx.agent_id.clone();
            let run = tokio::spawn(CodexHttpProtocol.run(ctx));
            tokio::time::timeout(WATCHDOG, gate.entered.notified())
                .await
                .unwrap();
            let remove = Command::RemoveCheckout {
                agent_id: source.agent_id,
            };
            let busy = engine
                .handle_command(remove.clone())
                .await
                .unwrap()
                .unwrap();
            assert_eq!(busy, json!({"done": false, "retrySoon": true}));

            gate.release.notify_one();
            let session_id = tokio::time::timeout(WATCHDOG, async {
                loop {
                    match signals.recv().await.unwrap() {
                        Signal::SessionStarted { session_id, .. } if !reject => {
                            break Some(session_id)
                        }
                        Signal::SpawnFailed { .. } if reject => break None,
                        Signal::SpawnFailed { error, .. } => panic!("{error}"),
                        _ => {}
                    }
                }
            })
            .await
            .unwrap();
            if reject {
                tokio::time::timeout(WATCHDOG, run).await.unwrap().unwrap();
            } else {
                let kept = engine
                    .handle_command(Command::RemoveCheckout {
                        agent_id: destination,
                    })
                    .await
                    .unwrap()
                    .unwrap();
                assert_eq!(kept["session"]["id"], json!(session_id.unwrap()));
                assert!(!run.is_finished());
                run.abort();
            }
            assert_eq!(
                engine.handle_command(remove).await.unwrap().unwrap(),
                json!({"done": true})
            );
            drop(commands);
        }
    }

    /// Fork, stop, respawn: the id `thread/fork` returned is the one a later
    /// `thread/resume` accepts. An id the fake app-server never created is
    /// refused as a session rejection.
    #[tokio::test]
    async fn codex_fork_thread_id_resumes_after_stop() {
        let rollouts = tempfile::tempdir().unwrap();
        let server =
            fake_app_server(rollouts.path().to_path_buf(), FakeAppServerMode::Normal).await;
        let (mut ctx, _commands, _signals) = test_ctx();
        ctx.fork_from = Some(crate::types::ForkSource {
            capture_id: None,
            reuse_capture: false,
            session_id: "source-thread".into(),
            agent_id: AgentId::new("source"),
            attempt_id: "attempt-1".into(),
        });

        let (mut sink, mut stream) = connect_fake(&server).await;
        let forked = establish_session(&mut sink, &mut stream, &mut ctx, "/tmp/fork", None, false)
            .await
            .unwrap();
        assert!(server.threads.lock().unwrap().contains(&forked.thread_id));
        drop((sink, stream));

        // The respawn is a plain resume of the stored id.
        ctx.fork_from = None;
        let (mut sink, mut stream) = connect_fake(&server).await;
        let resumed = establish_session(
            &mut sink,
            &mut stream,
            &mut ctx,
            "/tmp/fork",
            Some(&forked.thread_id),
            false,
        )
        .await
        .unwrap();
        assert_eq!(resumed.thread_id, forked.thread_id);
        drop((sink, stream));

        let made_up = uuid::Uuid::new_v4().to_string();
        let (mut sink, mut stream) = connect_fake(&server).await;
        let error = match establish_session(
            &mut sink,
            &mut stream,
            &mut ctx,
            "/tmp/fork",
            Some(&made_up),
            false,
        )
        .await
        {
            Ok(_) => panic!("resume of a thread app-server never created succeeded"),
            Err(error) => error,
        };
        assert!(matches!(error, CodexEstablishError::SessionRejected(_)));
        assert!(error.to_string().contains("no rollout found"));
    }

    #[tokio::test]
    async fn parked_resume_never_substitutes_another_thread() {
        for mode in [FakeAppServerMode::Normal, FakeAppServerMode::WrongThread] {
            let rollouts = tempfile::tempdir().unwrap();
            let server = fake_app_server(rollouts.path().to_path_buf(), mode).await;
            let (mut ctx, _commands, mut signals) = test_ctx();
            ctx.base_url = server.base_url.clone();
            ctx.resume_session_id = Some("sess-1".into());
            ctx.session_resume_policy = crate::types::SessionResumePolicy::RequiredPark;
            CodexHttpProtocol.run(ctx).await;
            assert!(server.threads.lock().unwrap().is_empty());
            assert!(drain_signals(&mut signals)
                .iter()
                .any(|signal| matches!(signal, Signal::SpawnFailed { .. })));
        }
    }

    #[tokio::test]
    async fn rejected_first_resume_fails_unknown_with_provider_message() {
        let rollouts = tempfile::tempdir().unwrap();
        let server =
            fake_app_server(rollouts.path().to_path_buf(), FakeAppServerMode::Normal).await;
        let (mut ctx, _commands, mut signals) = test_ctx();
        ctx.base_url = server.base_url.clone();
        ctx.resume_session_id = Some(uuid::Uuid::new_v4().to_string());
        let failed = ctx.protocol_failed.clone();
        let failure = ctx.protocol_failure.clone();

        CodexHttpProtocol.run(ctx).await;

        assert!(failed.load(Ordering::Acquire));
        let error = failure
            .lock()
            .unwrap()
            .clone()
            .expect("a classified failure");
        assert_eq!(error.kind, AgentErrorKind::Unknown);
        assert!(error.message.unwrap().contains("no rollout found"));
        assert!(drain_signals(&mut signals)
            .iter()
            .any(|signal| matches!(signal, Signal::SpawnFailed { .. })));
    }

    #[tokio::test]
    async fn transport_loss_during_first_establish_stays_network() {
        let rollouts = tempfile::tempdir().unwrap();
        let server = fake_app_server(
            rollouts.path().to_path_buf(),
            FakeAppServerMode::DropOnInitialize,
        )
        .await;
        let (mut ctx, _commands, _signals) = test_ctx();
        ctx.base_url = server.base_url.clone();
        ctx.resume_session_id = Some("persisted".into());
        let failed = ctx.protocol_failed.clone();
        let failure = ctx.protocol_failure.clone();

        CodexHttpProtocol.run(ctx).await;

        assert!(failed.load(Ordering::Acquire));
        // No recorded cause: the supervisor reports its `Network` fallback.
        assert!(failure.lock().unwrap().is_none());
    }

    #[tokio::test]
    async fn rejected_reconnect_resume_fails_unknown_without_retrying() {
        let work = tempfile::tempdir().unwrap();
        let codex_home = tempfile::tempdir().unwrap();
        let engine = crate::engine::RuntimeEngine::new();
        let store = std::sync::Arc::new(
            crate::ws_client::DurableSignalStore::open_with_codex_home(
                work.path(),
                "01TEST00000000000000000000",
                codex_home.path().to_path_buf(),
            )
            .await
            .unwrap(),
        );
        engine.install_durable_signal_store(store).await.unwrap();
        let rollout_dir = codex_home.path().join("sessions");
        std::fs::create_dir_all(&rollout_dir).unwrap();
        let server =
            fake_app_server(rollout_dir, FakeAppServerMode::DropFirstAfterStartAndForget).await;

        let (mut ctx, _commands, _signals) = test_ctx();
        ctx.agent_id = AgentId::new(format!("reconnect-rejected-{}", uuid::Uuid::new_v4()));
        ctx.base_url = server.base_url.clone();
        ctx.execution_generation = Some(1);
        ctx.signal_tx = engine.signal_sender();
        ctx.codex_root =
            Some(crate::safe_remove::PinnedRoot::admit(codex_home.path(), false).unwrap());
        ctx.status_tx.send_modify(|record| {
            record.execution_generation = Some(1);
            record.spawn_incarnation_id = Some(uuid::Uuid::new_v4());
        });
        let mut signals = engine.subscribe_signals();
        let failed = ctx.protocol_failed.clone();
        let failure = ctx.protocol_failure.clone();

        // Five reconnect attempts back off for 7.75s in total; one takes 250ms.
        tokio::time::timeout(Duration::from_secs(5), CodexHttpProtocol.run(ctx))
            .await
            .expect("a refused session must not spend the reconnect budget");

        assert_eq!(server.connections.load(Ordering::SeqCst), 2);
        assert!(failed.load(Ordering::Acquire));
        let error = failure
            .lock()
            .unwrap()
            .clone()
            .expect("a classified failure");
        assert_eq!(error.kind, AgentErrorKind::Unknown);
        assert!(error.message.unwrap().contains("no rollout found"));
        let published = drain_signals(&mut signals);
        assert!(!published.iter().any(|signal| matches!(
            signal,
            Signal::AgentStateChanged {
                new_state: AgentState::Errored(_),
                ..
            }
        )));
    }

    /// A notification with no `id` is not a request — nothing is waiting on a
    /// reply, so the catch-all must stay silent rather than emit a stray frame.
    #[tokio::test]
    async fn unhandled_notification_gets_no_reply() {
        let (ctx, _tx, _rx) = test_ctx();
        let mut state = CodexState::new(ctx.agent_id.clone(), "th".into());

        let frame = json!({
            "method": "thread/status/changed",
            "params": { "threadId": "th", "status": { "type": "idle" } }
        })
        .to_string();
        let replies = inbound_replies(&ctx, &mut state, &frame).await;

        assert!(
            replies.is_empty(),
            "notifications need no reply: {replies:?}"
        );

        // An explicit `"id": null` is still a notification, not a request —
        // answering it would emit a frame addressed to nothing.
        let with_null_id = json!({
            "method": "thread/status/changed",
            "id": Value::Null,
            "params": { "threadId": "th" }
        })
        .to_string();
        let replies = inbound_replies(&ctx, &mut state, &with_null_id).await;
        assert!(
            replies.is_empty(),
            "a null id is not a request id: {replies:?}"
        );
    }

    /// D1: an error response to a tracked `turn/interrupt` must NOT flip the
    /// agent to `Errored` (benign "no active turn to interrupt").
    #[tokio::test]
    async fn interrupt_error_response_is_not_errored() {
        let (ctx, _tx, mut rx) = test_ctx();
        let mut sink = idle_ws_sink().await;
        let mut state = CodexState::new(ctx.agent_id.clone(), "th".into());
        state.pending_requests.insert(
            "req-9".into(),
            ReqKind::TurnInterrupt {
                turn_epoch: None,
                reply: None,
            },
        );

        let frame = json!({ "id": "req-9", "error": { "message": "no active turn to interrupt" } })
            .to_string();
        handle_inbound(&frame, &mut state, &ctx, &mut sink).await;

        assert!(
            drain_signals(&mut rx).is_empty(),
            "benign interrupt error must emit no signal"
        );
        assert!(!ctx.protocol_failed.load(Ordering::Acquire));
    }

    #[tokio::test]
    async fn conditional_interrupt_targets_exact_codex_turn_and_preserves_rollover() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let ws = tokio_tungstenite::accept_async(stream).await.unwrap();
            let (_tx, mut rx) = ws.split();
            match rx.next().await {
                Some(Ok(Message::Text(frame))) => frame.to_string(),
                other => panic!("expected interrupt request, got {other:?}"),
            }
        });
        let (ws_stream, _) = tokio_tungstenite::connect_async(format!("ws://{addr}"))
            .await
            .unwrap();
        let (mut ws_tx, _ws_rx) = ws_stream.split();
        let (ctx, _cmd, _signals) = test_ctx();
        ctx.status_tx
            .send_modify(|record| record.turn_epoch = Some(4));
        let mut state = CodexState::new(ctx.agent_id.clone(), "thread-live".into());

        send_turn_interrupt(
            &mut ws_tx,
            &mut state,
            "thread-live",
            "turn-exact",
            Some(4),
            None,
        )
        .await
        .unwrap();
        let request: Value = serde_json::from_str(&server.await.unwrap()).unwrap();
        assert_eq!(request["method"], "turn/interrupt");
        assert_eq!(request["params"]["threadId"], "thread-live");
        assert_eq!(request["params"]["turnId"], "turn-exact");

        let request_id = state.pending_requests.keys().next().unwrap().clone();
        ctx.status_tx
            .send_modify(|record| record.turn_epoch = Some(5));
        handle_inbound(
            &json!({ "id": request_id, "result": {} }).to_string(),
            &mut state,
            &ctx,
            &mut ws_tx,
        )
        .await;
        assert_eq!(
            ctx.status_tx.borrow().turn_epoch,
            Some(5),
            "a delayed response for the old exact turn must not clear a rollover"
        );
    }

    /// D1: an error response to a tracked `turn/start` IS a real failure.
    #[tokio::test]
    async fn turn_start_error_response_errors() {
        let (ctx, _tx, mut rx) = test_ctx();
        let mut sink = idle_ws_sink().await;
        let mut state = CodexState::new(ctx.agent_id.clone(), "th".into());
        state.turn_starting = true;
        state
            .pending_requests
            .insert("req-1".into(), ReqKind::TurnStart);

        let frame =
            json!({ "id": "req-1", "error": { "message": "boom", "codexErrorInfo": "unauthorized" } })
                .to_string();
        handle_inbound(&frame, &mut state, &ctx, &mut sink).await;

        assert!(!state.turn_starting, "turn_starting must clear on failure");
        assert!(
            state.auth_hold,
            "a rejected start holds automatic retries until a new input"
        );
        assert!(!can_start_turn(&state));
        let errored = drain_signals(&mut rx).into_iter().any(|s| {
            matches!(
                s,
                Signal::AgentStateChanged {
                    new_state: AgentState::Errored(_),
                    ..
                }
            )
        });
        assert!(errored, "turn/start error must emit Errored");
    }

    /// D2: the synchronous `turn/start` response sets `active_turn_id` and
    /// clears `turn_starting` before `turn/started` arrives.
    #[tokio::test]
    async fn turn_start_response_sets_active_turn() {
        let (ctx, _tx, _rx) = test_ctx();
        let mut sink = idle_ws_sink().await;
        let mut state = CodexState::new(ctx.agent_id.clone(), "th".into());
        state.turn_starting = true;
        state
            .pending_requests
            .insert("req-1".into(), ReqKind::TurnStart);

        let frame =
            json!({ "id": "req-1", "result": { "turn": { "id": "turn-42", "status": "inProgress" } } })
                .to_string();
        handle_inbound(&frame, &mut state, &ctx, &mut sink).await;

        assert_eq!(state.active_turn_id.as_deref(), Some("turn-42"));
        assert!(!state.turn_starting);
    }

    fn auth_retry(code: Value, turn: &str) -> Value {
        json!({"method":"error","params":{
            "threadId":"th","turnId":turn,"willRetry":true,
            "error":{"codexErrorInfo":code,"message":"provider rejected credentials"}
        }})
    }

    fn turn_completion(turn: &str, status: &str) -> Value {
        json!({"method":"turn/completed","params":{
            "threadId":"th","turn":{"id":turn,"status":status,
            "error":{"codexErrorInfo":"unauthorized","message":"bad credentials"}}
        }})
    }

    fn assert_one_auth(signals: &mut broadcast::Receiver<Signal>) {
        let states: Vec<_> = drain_signals(signals)
            .into_iter()
            .filter_map(|signal| match signal {
                Signal::AgentStateChanged { new_state, .. } => Some(new_state),
                _ => None,
            })
            .collect();
        assert_eq!(states.len(), 1, "{states:?}");
        assert!(
            matches!(&states[0], AgentState::Errored(error) if error.kind == AgentErrorKind::AuthFailure),
            "{states:?}"
        );
    }

    #[tokio::test]
    async fn auth_retry_publishes_provider_cause_with_bounded_message_and_original_code() {
        let cause =
            "unexpected status 401 Unauthorized: Missing bearer or basic authentication in header";
        let long_cause = "é".repeat(ERROR_MESSAGE_MAX_CHARS + 10);
        for (details, expected) in [
            (None, "Reconnecting... 2/5".to_string()),
            (Some(""), "Reconnecting... 2/5".to_string()),
            (Some("   \t"), "Reconnecting... 2/5".to_string()),
            (Some(cause), cause.to_string()),
            (
                Some(long_cause.as_str()),
                format!("{}…", "é".repeat(ERROR_MESSAGE_MAX_CHARS)),
            ),
        ] {
            let (ctx, _commands, mut signals) = test_ctx();
            ctx.activate_top_level_turn();
            let mut state = CodexState::new(ctx.agent_id.clone(), "th".into());
            state.active_turn_id = Some("turn-a".into());
            let (mut sink, _stream, server) = recording_ws().await;
            let mut frame = auth_retry(
                json!({"responseStreamDisconnected":{"httpStatusCode":401}}),
                "turn-a",
            );
            frame["params"]["error"]["message"] = json!("Reconnecting... 2/5");
            if let Some(details) = details {
                frame["params"]["error"]["additionalDetails"] = json!(details);
            }
            handle_inbound(&frame.to_string(), &mut state, &ctx, &mut sink).await;
            let states = drain_signals(&mut signals);
            let errors: Vec<_> = states
                .iter()
                .filter_map(|signal| match signal {
                    Signal::AgentStateChanged {
                        new_state: AgentState::Errored(error),
                        ..
                    } => Some(error),
                    _ => None,
                })
                .collect();
            assert_eq!(errors.len(), 1);
            assert_eq!(errors[0].kind, AgentErrorKind::AuthFailure);
            assert_eq!(
                errors[0].provider_code.as_deref(),
                Some("responseStreamDisconnected")
            );
            assert_eq!(errors[0].message.as_deref(), Some(expected.as_str()));
            sink.close().await.unwrap();
            assert_eq!(server.await.unwrap().len(), 1);
        }
    }

    #[tokio::test]
    async fn auth_retry_interrupts_exact_turn_once_and_holds_every_completion_shape() {
        for code in [
            json!({"responseStreamDisconnected":{"httpStatusCode":401}}),
            json!({"responseStreamConnectionFailed":{"httpStatusCode":403}}),
            json!({"responseTooManyFailedAttempts":{"httpStatusCode":401}}),
            json!("unauthorized"),
        ] {
            for completion in ["failed", "interrupted", "completed"] {
                for ack_first in [true, false] {
                    let (ctx, _commands, mut signals) = test_ctx();
                    let epoch = ctx.activate_top_level_turn();
                    let mut state = CodexState::new(ctx.agent_id.clone(), "th".into());
                    state.active_turn_id = Some("turn-a".into());
                    let (mut sink, _stream, server) = recording_ws().await;
                    let retry = auth_retry(code.clone(), "turn-a").to_string();
                    handle_inbound(&retry, &mut state, &ctx, &mut sink).await;
                    handle_inbound(&retry, &mut state, &ctx, &mut sink).await;
                    assert!(state.auth_hold);
                    assert!(!can_start_turn(&state));
                    assert!(!can_steer_input(&state));
                    let request = state
                        .pending_requests
                        .iter()
                        .find_map(|(id, kind)| {
                            matches!(kind, ReqKind::TurnInterrupt { .. }).then(|| id.clone())
                        })
                        .unwrap();
                    let ack = json!({"id":request,"result":{}}).to_string();
                    if ack_first {
                        handle_inbound(&ack, &mut state, &ctx, &mut sink).await;
                        assert_eq!(ctx.status_tx.borrow().turn_epoch, None);
                    }
                    handle_inbound(
                        &turn_completion("turn-a", completion).to_string(),
                        &mut state,
                        &ctx,
                        &mut sink,
                    )
                    .await;
                    if !ack_first {
                        handle_inbound(&ack, &mut state, &ctx, &mut sink).await;
                    }
                    for frame in [
                        json!({"method":"turn/started","params":{"threadId":"th","turn":{"id":"turn-a"}}}),
                        auth_retry(code.clone(), "turn-a"),
                        json!({"method":"item/started","params":{"threadId":"th","turnId":"turn-a","item":{"id":"late","type":"commandExecution","command":"echo late"}}}),
                        json!({"method":"error","params":{"threadId":"th","turnId":"turn-a","willRetry":false,"error":{"codexErrorInfo":"unauthorized","message":"terminal"}}}),
                        turn_completion("turn-a", "failed"),
                        json!({"method":"item/started","params":{"item":{"id":"unidentified-late","type":"reasoning"}}}),
                        json!({"method":"error","params":{"willRetry":true,"error":{"message":"Reconnecting"}}}),
                    ] {
                        handle_inbound(&frame.to_string(), &mut state, &ctx, &mut sink).await;
                    }
                    assert_eq!(state.active_turn_id, None);
                    assert_eq!(ctx.status_tx.borrow().last_turn_epoch, epoch);
                    assert_one_auth(&mut signals);
                    sink.close().await.unwrap();
                    let frames = server.await.unwrap();
                    assert_eq!(frames.len(), 1, "{frames:?}");
                    assert_eq!(frames[0]["method"], "turn/interrupt");
                    assert_eq!(
                        frames[0]["params"],
                        json!({"threadId":"th","turnId":"turn-a"})
                    );
                }
            }
        }
    }

    #[tokio::test]
    async fn auth_retry_requires_explicit_current_identity_and_structured_auth() {
        for scenario in [
            "stale",
            "child",
            "missing-turn",
            "missing-thread",
            "prose-only",
            "non-auth",
        ] {
            let (ctx, _commands, mut signals) = test_ctx();
            ctx.activate_top_level_turn();
            let mut state = CodexState::new(ctx.agent_id.clone(), "th".into());
            state.active_turn_id = Some("turn-a".into());
            let (mut sink, _stream, server) = recording_ws().await;
            let mut frame = auth_retry(
                json!({"responseStreamDisconnected":{"httpStatusCode":401}}),
                "turn-a",
            );
            match scenario {
                "stale" => frame["params"]["turnId"] = json!("turn-old"),
                "child" => frame["params"]["threadId"] = json!("child"),
                "missing-turn" => {
                    frame["params"].as_object_mut().unwrap().remove("turnId");
                }
                "missing-thread" => {
                    frame["params"].as_object_mut().unwrap().remove("threadId");
                }
                "prose-only" => {
                    frame["params"]["error"] =
                        json!({"codexErrorInfo":"other","message":"ChatGPT login is required"})
                }
                "non-auth" => {
                    frame["params"]["error"] = json!({"codexErrorInfo":{"responseStreamDisconnected":{"httpStatusCode":500}},"message":"Reconnecting"})
                }
                _ => unreachable!(),
            }
            handle_inbound(&frame.to_string(), &mut state, &ctx, &mut sink).await;
            assert!(!state.auth_hold, "{scenario}");
            assert!(state.pending_requests.is_empty(), "{scenario}");
            let states = drain_signals(&mut signals);
            assert!(
                !states.iter().any(|s| matches!(
                    s,
                    Signal::AgentStateChanged {
                        new_state: AgentState::Errored(_),
                        ..
                    }
                )),
                "{scenario}: {states:?}"
            );
            if matches!(scenario, "non-auth" | "prose-only") {
                assert!(states.iter().any(|s| matches!(
                    s,
                    Signal::AgentStateChanged {
                        new_state: AgentState::Working(Some(WorkingActivity::Retrying { .. })),
                        ..
                    }
                )));
            }
            sink.close().await.unwrap();
            assert!(server.await.unwrap().is_empty());
        }
    }

    #[tokio::test]
    async fn auth_retry_nested_status_and_interrupt_send_failure_hold_auth() {
        let (ctx, _commands, mut signals) = test_ctx();
        ctx.activate_top_level_turn();
        let mut state = CodexState::new(ctx.agent_id.clone(), "th".into());
        state.active_turn_id = Some("turn-a".into());
        let (mut sink, _stream, server) = recording_ws().await;
        sink.close().await.unwrap();
        let mut retry = auth_retry(Value::Null, "turn-a");
        retry["params"]["error"] = json!({"data":{"codexErrorInfo":{"httpConnectionFailed":{"httpStatusCode":403}},"message":"forbidden"}});
        handle_inbound(&retry.to_string(), &mut state, &ctx, &mut sink).await;
        assert!(state.auth_hold);
        assert!(
            state.pending_requests.is_empty(),
            "a failed send must not register an acknowledgement"
        );
        assert_one_auth(&mut signals);
        assert!(
            send_turn_interrupt(&mut sink, &mut state, "th", "turn-a", Some(1), None)
                .await
                .is_err()
        );
        assert!(server.await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn auth_retry_late_completion_and_ack_preserve_new_turn() {
        let (ctx, _commands, mut signals) = test_ctx();
        ctx.activate_top_level_turn();
        let mut state = CodexState::new(ctx.agent_id.clone(), "th".into());
        state.active_turn_id = Some("turn-a".into());
        let (mut sink, _stream, server) = recording_ws().await;
        let retry = auth_retry(json!("unauthorized"), "turn-a").to_string();
        handle_inbound(&retry, &mut state, &ctx, &mut sink).await;
        let request = state.pending_requests.keys().next().unwrap().clone();
        handle_inbound(
            &turn_completion("turn-a", "interrupted").to_string(),
            &mut state,
            &ctx,
            &mut sink,
        )
        .await;
        assert_one_auth(&mut signals);
        state.auth_hold = false;
        state.active_turn_id = Some("turn-b".into());
        let epoch_b = ctx.activate_top_level_turn();
        for frame in [
            turn_completion("turn-a", "failed"),
            json!({"id":request,"result":{}}),
            auth_retry(json!("unauthorized"), "turn-a"),
        ] {
            handle_inbound(&frame.to_string(), &mut state, &ctx, &mut sink).await;
        }
        assert_eq!(state.active_turn_id.as_deref(), Some("turn-b"));
        assert_eq!(ctx.status_tx.borrow().turn_epoch, Some(epoch_b));
        assert!(drain_signals(&mut signals).is_empty());
        sink.close().await.unwrap();
        assert_eq!(server.await.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn terminal_notification_and_failed_completion_report_once_per_turn() {
        for first in ["notification", "completion"] {
            let (ctx, _commands, mut signals) = test_ctx();
            ctx.activate_top_level_turn();
            let mut state = CodexState::new(ctx.agent_id.clone(), "th".into());
            state.active_turn_id = Some("turn-a".into());
            let (mut sink, _stream, server) = recording_ws().await;
            let notification = json!({"method":"error","params":{"threadId":"th","turnId":"turn-a","willRetry":false,"error":{"codexErrorInfo":"serverOverloaded","message":"capacity"}}});
            let completed = json!({"method":"turn/completed","params":{"threadId":"th","turn":{"id":"turn-a","status":"failed","error":{"codexErrorInfo":"serverOverloaded","message":"capacity"}}}});
            let frames = if first == "notification" {
                vec![notification, completed]
            } else {
                vec![completed, notification]
            };
            for frame in frames {
                handle_inbound(&frame.to_string(), &mut state, &ctx, &mut sink).await;
                handle_inbound(&json!({"method":"item/started","params":{"threadId":"th","turnId":"turn-a","item":{"id":"late","type":"commandExecution","command":"echo late"}}}).to_string(), &mut state, &ctx, &mut sink).await;
            }
            assert!(matches!(
                ctx.status_tx.borrow().state,
                AgentState::Errored(_)
            ));
            let signals = drain_signals(&mut signals);
            assert_eq!(
                signals
                    .iter()
                    .filter(|s| matches!(
                        s,
                        Signal::AgentStateChanged {
                            new_state: AgentState::Errored(_),
                            ..
                        }
                    ))
                    .count(),
                1,
                "{signals:?}"
            );
            sink.close().await.unwrap();
            assert!(server.await.unwrap().is_empty());
        }
    }

    #[tokio::test]
    async fn auth_hold_queues_until_any_new_input_retries_in_fifo_order() {
        for restored_credentials in [false, true] {
            let (mut ctx, _commands, mut signals) = test_ctx();
            ctx.activate_top_level_turn();
            let mut state = CodexState::new(ctx.agent_id.clone(), "th".into());
            state.active_turn_id = Some("turn-a".into());
            state.pending_inputs.push_back(("older".into(), None, None));
            let (mut sink, _stream, server) = recording_ws().await;
            handle_inbound(
                &auth_retry(json!("unauthorized"), "turn-a").to_string(),
                &mut state,
                &ctx,
                &mut sink,
            )
            .await;
            handle_inbound(
                &turn_completion("turn-a", "interrupted").to_string(),
                &mut state,
                &ctx,
                &mut sink,
            )
            .await;
            assert_one_auth(&mut signals);
            drain_pending_turn(&mut sink, &mut state, &mut ctx)
                .await
                .unwrap();
            assert_eq!(state.pending_inputs.len(), 1);
            assert!(!state.turn_starting);
            // System/colleague notices and user retries share the
            // SupervisorMsg::Input admission path.
            let text = if restored_credentials {
                "user retry"
            } else {
                "system notice"
            };
            admit_input(&mut sink, &mut state, &mut ctx, (text.into(), None, None))
                .await
                .unwrap();
            drain_pending_turn(&mut sink, &mut state, &mut ctx)
                .await
                .unwrap();
            assert!(!state.auth_hold);
            assert!(state.turn_starting);
            assert_eq!(state.pending_inputs.len(), 1);
            let request = state
                .pending_requests
                .iter()
                .find_map(|(id, kind)| matches!(kind, ReqKind::TurnStart).then(|| id.clone()))
                .unwrap();
            handle_inbound(
                &json!({"id":request,"result":{"turn":{"id":"turn-b"}}}).to_string(),
                &mut state,
                &ctx,
                &mut sink,
            )
            .await;
            handle_inbound(
                &json!({"method":"turn/started","params":{"threadId":"th","turn":{"id":"turn-b"}}})
                    .to_string(),
                &mut state,
                &ctx,
                &mut sink,
            )
            .await;
            drain_signals(&mut signals);
            if restored_credentials {
                handle_inbound(
                    &turn_completion("turn-b", "completed").to_string(),
                    &mut state,
                    &ctx,
                    &mut sink,
                )
                .await;
                // Recovered: the completion hands straight over to the
                // queued retry, with no error and no Idle in between.
                let states = published_states(&drain_signals(&mut signals));
                assert!(
                    !states
                        .iter()
                        .any(|s| matches!(s, AgentState::Errored(_) | AgentState::Idle)),
                    "{states:?}"
                );
                assert!(state.idle_withheld);
                assert_eq!(state.pending_inputs.len(), 1);
            } else {
                handle_inbound(
                    &auth_retry(
                        json!({"httpConnectionFailed":{"httpStatusCode":401}}),
                        "turn-b",
                    )
                    .to_string(),
                    &mut state,
                    &ctx,
                    &mut sink,
                )
                .await;
                handle_inbound(
                    &turn_completion("turn-b", "interrupted").to_string(),
                    &mut state,
                    &ctx,
                    &mut sink,
                )
                .await;
                assert_one_auth(&mut signals);
                drain_pending_turn(&mut sink, &mut state, &mut ctx)
                    .await
                    .unwrap();
                assert!(!state.turn_starting);
                assert_eq!(state.pending_inputs.len(), 1);
            }
            sink.close().await.unwrap();
            let frames = server.await.unwrap();
            let starts: Vec<_> = frames
                .iter()
                .filter(|f| f["method"] == "turn/start")
                .collect();
            assert_eq!(starts.len(), 1, "{frames:?}");
            assert_eq!(starts[0]["params"]["input"][0]["text"], "older");
        }
    }

    #[tokio::test]
    async fn input_during_auth_cancellation_waits_without_steering() {
        let (mut ctx, _commands, mut signals) = test_ctx();
        ctx.activate_top_level_turn();
        let mut state = CodexState::new(ctx.agent_id.clone(), "th".into());
        state.active_turn_id = Some("turn-a".into());
        let (mut sink, _stream, server) = recording_ws().await;
        handle_inbound(
            &auth_retry(json!("unauthorized"), "turn-a").to_string(),
            &mut state,
            &ctx,
            &mut sink,
        )
        .await;
        admit_input(
            &mut sink,
            &mut state,
            &mut ctx,
            ("new input".into(), None, None),
        )
        .await
        .unwrap();
        assert!(!state.auth_hold);
        assert!(!can_steer_input(&state));
        assert_eq!(state.pending_inputs.len(), 1);
        assert!(!state.turn_starting);
        handle_inbound(
            &turn_completion("turn-a", "interrupted").to_string(),
            &mut state,
            &ctx,
            &mut sink,
        )
        .await;
        assert_one_auth(&mut signals);
        drain_pending_turn(&mut sink, &mut state, &mut ctx)
            .await
            .unwrap();
        assert!(state.turn_starting);
        assert!(state.pending_inputs.is_empty());
        sink.close().await.unwrap();
        let frames = server.await.unwrap();
        assert_eq!(frames.len(), 2, "{frames:?}");
        assert_eq!(frames[0]["method"], "turn/interrupt");
        assert_eq!(frames[1]["method"], "turn/start");
    }

    #[tokio::test]
    async fn reconnect_exhaustion_preserves_a_single_auth_failure() {
        let (ctx, _commands, mut signals) = test_ctx();
        let auth = AgentError {
            kind: AgentErrorKind::AuthFailure,
            provider_code: Some("unauthorized".into()),
            message: Some("sign in".into()),
        };
        emit_state(&ctx, AgentState::Errored(auth.clone())).await;
        let mut attempts = MAX_RECONNECT_ATTEMPTS;
        assert!(!reconnect_backoff(&mut attempts, &ctx).await);
        assert_one_auth(&mut signals);
        assert_eq!(*ctx.protocol_failure.lock().unwrap(), Some(auth));
    }

    #[test]
    fn terminal_turn_history_is_bounded() {
        let mut state = CodexState::new(AgentId::new("a"), "th".into());
        for i in 0..TERMINAL_TURN_HISTORY + 2 {
            remember_completed_turn(
                &mut state,
                IssuingTurn {
                    thread_id: "th".into(),
                    turn_id: i.to_string(),
                },
            );
        }
        assert_eq!(state.completed_turns.len(), TERMINAL_TURN_HISTORY);
        assert_eq!(state.completed_turns.front().unwrap().turn_id, "2");
    }

    async fn recording_ws() -> (WsSink, WsStream, tokio::task::JoinHandle<Vec<Value>>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
            let mut frames = Vec::new();
            while let Some(Ok(Message::Text(text))) = ws.next().await {
                frames.push(serde_json::from_str(&text).unwrap());
            }
            frames
        });
        let (ws, _) = tokio_tungstenite::connect_async(format!("ws://{addr}"))
            .await
            .unwrap();
        let (sink, stream) = ws.split();
        (sink, stream, server)
    }

    fn seed_wait_episode(state: &mut CodexState, turn: &str) {
        state
            .wait_tracker
            .observe_rollout(&json!({"type":"event_msg","payload":{
            "type":"task_started","turn_id":turn}}));
        state
            .wait_tracker
            .observe_rollout(&json!({"type":"response_item","payload":{
            "type":"function_call","name":"wait_agent","namespace":"collaboration","call_id":turn,
            "arguments":"{\"timeout_ms\":300000}",
            "internal_chat_message_metadata_passthrough":{"turn_id":turn}}}));
        state
            .wait_tracker
            .observe_rollout(&json!({"type":"response_item","payload":{
            "type":"function_call_output","call_id":turn,
            "output":"{\"timed_out\":true}"}}));
    }

    fn input_command(text: &str) -> SupervisorMsg {
        SupervisorMsg::Input {
            text: text.into(),
            triggering_event_id: Some(format!("event-{text}")),
            delivery_attempt_id: Some(format!("delivery-{text}")),
        }
    }

    fn user_message_frame(method: &str, turn: &str, item: &str, text: &str) -> String {
        json!({"method":method,"params":{"threadId":"th","turnId":turn,"item":{
            "type":"userMessage","id":item,
            "content":[{"type":"text","text":text,"text_elements":[]}]}}})
        .to_string()
    }

    #[tokio::test]
    async fn running_input_steers_exact_turn_and_intake_proves_delivery() {
        for tagged in [true, false] {
            for completion in ["working", "item-first", "idle", "rollover"] {
                let (mut ctx, commands, mut signals) = test_ctx();
                ctx.activate_top_level_turn();
                let activity = AgentState::Working(Some(WorkingActivity::ToolCall("read".into())));
                ctx.status_tx
                    .send_modify(|record| record.state = activity.clone());
                let mut state = CodexState::new(ctx.agent_id.clone(), "th".into());
                state.active_turn_id = Some("turn-1".into());
                seed_wait_episode(&mut state, "turn-1");
                assert_eq!(state.wait_tracker.episode_count(), 1);
                let (mut sink, mut stream, server) = recording_ws().await;
                commands
                    .send(SupervisorMsg::Input {
                        text: "answer".into(),
                        triggering_event_id: Some("event".into()),
                        delivery_attempt_id: tagged.then(|| "delivery".into()),
                    })
                    .unwrap();
                commands.send(SupervisorMsg::Stop { reason: None }).unwrap();
                assert_eq!(
                    run_session(&mut sink, &mut stream, &mut state, &mut ctx).await,
                    LoopExit::Shutdown
                );
                let request = state
                    .pending_requests
                    .iter()
                    .find_map(|(id, kind)| {
                        matches!(kind, ReqKind::InputSteer { .. }).then(|| id.clone())
                    })
                    .unwrap();
                assert_eq!(state.wait_tracker.episode_count(), 1);
                assert!(
                    signals.try_recv().is_err(),
                    "sending a steer is not delivery proof"
                );
                assert_eq!(
                    ctx.status_tx.borrow().pending_delivery_ids.len(),
                    usize::from(tagged)
                );
                if completion == "idle" || completion == "rollover" {
                    handle_inbound(
                        &json!({"method":"turn/completed","params":{
                            "threadId":"th","turn":{"id":"turn-1","status":"completed"}
                        }})
                        .to_string(),
                        &mut state,
                        &ctx,
                        &mut sink,
                    )
                    .await;
                    if completion == "rollover" {
                        handle_inbound(
                            &json!({"method":"turn/started","params":{
                                "threadId":"th","turn":{"id":"turn-2"}
                            }})
                            .to_string(),
                            &mut state,
                            &ctx,
                            &mut sink,
                        )
                        .await;
                        seed_wait_episode(&mut state, "turn-2");
                    }
                    while signals.try_recv().is_ok() {}
                }
                let before = ctx.status_tx.borrow().clone();
                let active = state.active_turn_id.clone();
                let response = json!({"id":request,"result":{"turnId":"turn-1"}}).to_string();
                let intake = user_message_frame("item/started", "turn-1", "user-1", "answer");
                match completion {
                    "working" => {
                        handle_inbound(&response, &mut state, &ctx, &mut sink).await;
                        assert!(
                            signals.try_recv().is_err(),
                            "steer acceptance is not delivery"
                        );
                        assert_eq!(
                            ctx.status_tx.borrow().pending_delivery_ids.len(),
                            usize::from(tagged)
                        );
                        handle_inbound(&intake, &mut state, &ctx, &mut sink).await;
                    }
                    "item-first" => {
                        handle_inbound(&intake, &mut state, &ctx, &mut sink).await;
                    }
                    _ => handle_inbound(&response, &mut state, &ctx, &mut sink).await,
                }
                assert_eq!(state.active_turn_id, active);
                assert_eq!(ctx.status_tx.borrow().turn_epoch, before.turn_epoch);
                assert_eq!(ctx.status_tx.borrow().state, before.state);
                assert_eq!(
                    state.wait_tracker.episode_count(),
                    usize::from(completion == "rollover" || completion == "item-first")
                );
                assert!(ctx.status_tx.borrow().pending_delivery_ids.is_empty());
                assert_eq!(
                    ctx.status_tx.borrow().delivery_dispositions.len(),
                    usize::from(tagged)
                );
                assert!(matches!(signals.try_recv().unwrap(), Signal::InputSent {
                    text, triggering_event_id: Some(event), ..
                } if text == "answer" && event == "event"));
                if tagged {
                    assert!(
                        matches!(signals.try_recv().unwrap(), Signal::AgentStateChanged {
                        new_state, started_delivery_id: Some(id), ..
                    } if new_state == before.state && id == "delivery")
                    );
                }
                handle_inbound(&response, &mut state, &ctx, &mut sink).await;
                handle_inbound(
                    &user_message_frame("item/completed", "turn-1", "user-1", "answer"),
                    &mut state,
                    &ctx,
                    &mut sink,
                )
                .await;
                assert!(signals.try_recv().is_err(), "intake is reported once");
                sink.close().await.unwrap();
                let frames = server.await.unwrap();
                let steers: Vec<_> = frames
                    .iter()
                    .filter(|f| f["method"] == "turn/steer")
                    .collect();
                assert_eq!(steers.len(), 1);
                assert_eq!(
                    steers[0]["params"],
                    json!({"threadId":"th", "expectedTurnId":"turn-1",
                    "input":[{"type":"text","text":"answer","textElements":[]}]})
                );
                assert!(!frames.iter().any(|f| f["method"] == "turn/start"));
            }
        }
    }

    /// A running turn-1 with input `text` steered into it and its RPC unanswered.
    async fn steered_turn(
        text: &str,
    ) -> (
        HttpProtocolCtx,
        broadcast::Receiver<Signal>,
        CodexState,
        WsSink,
        WsStream,
        tokio::task::JoinHandle<Vec<Value>>,
        String,
    ) {
        let (mut ctx, _commands, signals) = test_ctx();
        ctx.activate_top_level_turn();
        ctx.status_tx
            .send_modify(|record| record.state = AgentState::Working(None));
        let mut state = CodexState::new(ctx.agent_id.clone(), "th".into());
        state.active_turn_id = Some("turn-1".into());
        let (mut sink, stream, server) = recording_ws().await;
        admit_input(
            &mut sink,
            &mut state,
            &mut ctx,
            (
                text.into(),
                Some(format!("event-{text}")),
                Some(format!("delivery-{text}")),
            ),
        )
        .await
        .unwrap();
        let request = state
            .pending_requests
            .iter()
            .find_map(|(id, kind)| matches!(kind, ReqKind::InputSteer { .. }).then(|| id.clone()))
            .expect("input steered into the running turn");
        (ctx, signals, state, sink, stream, server, request)
    }

    fn steer_ok(request: &str) -> String {
        json!({"id":request,"result":{"turnId":"turn-1"}}).to_string()
    }

    fn input_sents(signals: &[Signal]) -> Vec<(String, Option<String>)> {
        signals
            .iter()
            .filter_map(|signal| match signal {
                Signal::InputSent {
                    text,
                    triggering_event_id,
                    ..
                } => Some((text.clone(), triggering_event_id.clone())),
                _ => None,
            })
            .collect()
    }

    fn started_delivery_ids(signals: &[Signal]) -> Vec<String> {
        signals
            .iter()
            .filter_map(|signal| match signal {
                Signal::AgentStateChanged {
                    started_delivery_id: Some(id),
                    ..
                } => Some(id.clone()),
                _ => None,
            })
            .collect()
    }

    fn turn_starts(frames: &[Value]) -> Vec<String> {
        frames
            .iter()
            .filter(|frame| frame["method"] == "turn/start")
            .map(|frame| {
                frame["params"]["input"][0]["text"]
                    .as_str()
                    .unwrap()
                    .to_string()
            })
            .collect()
    }

    async fn feed(state: &mut CodexState, ctx: &HttpProtocolCtx, sink: &mut WsSink, frame: &str) {
        handle_inbound(frame, state, ctx, sink).await;
    }

    #[tokio::test]
    async fn accepted_steer_never_taken_in_restarts_tagged_after_interrupt() {
        let (mut ctx, mut signals, mut state, mut sink, _stream, server, request) =
            steered_turn("A").await;
        feed(&mut state, &ctx, &mut sink, &steer_ok(&request)).await;
        let interrupted = turn_completion("turn-1", "interrupted").to_string();
        feed(&mut state, &ctx, &mut sink, &interrupted).await;
        let settled = drain_signals(&mut signals);
        assert!(input_sents(&settled).is_empty());
        assert!(started_delivery_ids(&settled).is_empty());
        assert_eq!(
            ctx.status_tx.borrow().pending_delivery_ids,
            vec!["delivery-A".to_string()]
        );
        drain_pending_turn(&mut sink, &mut state, &mut ctx)
            .await
            .unwrap();
        assert_eq!(
            input_sents(&drain_signals(&mut signals)),
            vec![("A".to_string(), Some("event-A".to_string()))]
        );
        let started = json!({"method":"turn/started","params":{
            "threadId":"th","turn":{"id":"turn-2"}}})
        .to_string();
        feed(&mut state, &ctx, &mut sink, &started).await;
        assert_eq!(
            started_delivery_ids(&drain_signals(&mut signals)),
            vec!["delivery-A".to_string()]
        );
        sink.close().await.unwrap();
        assert_eq!(turn_starts(&server.await.unwrap()), vec!["A".to_string()]);
    }

    #[tokio::test]
    async fn steer_taken_in_but_unanswered_is_redelivered_untagged_after_interrupt() {
        let (mut ctx, mut signals, mut state, mut sink, _stream, server, request) =
            steered_turn("A").await;
        feed(&mut state, &ctx, &mut sink, &steer_ok(&request)).await;
        let intake = user_message_frame("item/completed", "turn-1", "user-1", "A");
        feed(&mut state, &ctx, &mut sink, &intake).await;
        let reported = drain_signals(&mut signals);
        assert_eq!(input_sents(&reported).len(), 1);
        assert_eq!(
            started_delivery_ids(&reported),
            vec!["delivery-A".to_string()]
        );
        let reasoning = json!({"method":"item/started","params":{"threadId":"th",
            "turnId":"turn-1","item":{"type":"reasoning","id":"r1"}}})
        .to_string();
        feed(&mut state, &ctx, &mut sink, &reasoning).await;
        let interrupted = turn_completion("turn-1", "interrupted").to_string();
        feed(&mut state, &ctx, &mut sink, &interrupted).await;
        assert_eq!(
            state.redeliveries,
            VecDeque::from([("A".to_string(), Some("event-A".to_string()))])
        );
        drain_signals(&mut signals);
        drain_pending_turn(&mut sink, &mut state, &mut ctx)
            .await
            .unwrap();
        assert!(state.redeliveries.is_empty());
        let started = json!({"method":"turn/started","params":{
            "threadId":"th","turn":{"id":"turn-2"}}})
        .to_string();
        feed(&mut state, &ctx, &mut sink, &started).await;
        let redelivered = drain_signals(&mut signals);
        assert!(input_sents(&redelivered).is_empty(), "already reported");
        assert!(started_delivery_ids(&redelivered).is_empty());
        sink.close().await.unwrap();
        assert_eq!(turn_starts(&server.await.unwrap()), vec!["A".to_string()]);
    }

    /// A redelivered input stays owed through its new turn: an interrupt of
    /// that turn before model output (here, another input's interrupt)
    /// redelivers it again; model output in it settles it.
    #[tokio::test]
    async fn redelivered_input_survives_a_second_interrupt_until_answered() {
        for answered_in_redelivery in [false, true] {
            let label = format!("answered_in_redelivery={answered_in_redelivery}");
            let (mut ctx, mut signals, mut state, mut sink, _stream, server, request) =
                steered_turn("A").await;
            feed(&mut state, &ctx, &mut sink, &steer_ok(&request)).await;
            let intake = user_message_frame("item/completed", "turn-1", "user-1", "A");
            feed(&mut state, &ctx, &mut sink, &intake).await;
            let interrupted = turn_completion("turn-1", "interrupted").to_string();
            feed(&mut state, &ctx, &mut sink, &interrupted).await;
            drain_pending_turn(&mut sink, &mut state, &mut ctx)
                .await
                .unwrap();
            let started = |turn: &str| {
                json!({"method":"turn/started","params":{"threadId":"th","turn":{"id":turn}}})
                    .to_string()
            };
            feed(&mut state, &ctx, &mut sink, &started("turn-2")).await;
            if answered_in_redelivery {
                let output = json!({"method":"item/started","params":{"threadId":"th",
                    "turnId":"turn-2","item":{"type":"agentMessage","id":"out-2"}}})
                .to_string();
                feed(&mut state, &ctx, &mut sink, &output).await;
            }

            admit_input(
                &mut sink,
                &mut state,
                &mut ctx,
                (
                    "B".into(),
                    Some("event-B".into()),
                    Some("delivery-B".into()),
                ),
            )
            .await
            .unwrap();
            let steer_b = state
                .pending_requests
                .iter()
                .find_map(|(id, kind)| {
                    matches!(kind, ReqKind::InputSteer { .. }).then(|| id.clone())
                })
                .expect("B steered into the redelivery's turn");
            feed(&mut state, &ctx, &mut sink, &steer_ok(&steer_b)).await;
            let interrupted = turn_completion("turn-2", "interrupted").to_string();
            feed(&mut state, &ctx, &mut sink, &interrupted).await;
            if answered_in_redelivery {
                assert!(state.redeliveries.is_empty(), "{label}");
            } else {
                assert_eq!(
                    state.redeliveries,
                    VecDeque::from([("A".to_string(), Some("event-A".to_string()))]),
                    "{label}"
                );
            }
            assert_eq!(state.pending_inputs.len(), 1, "B restarts tagged: {label}");

            drain_pending_turn(&mut sink, &mut state, &mut ctx)
                .await
                .unwrap();
            if !answered_in_redelivery {
                feed(&mut state, &ctx, &mut sink, &started("turn-3")).await;
                let finished = json!({"method":"turn/completed","params":{
                    "threadId":"th","turn":{"id":"turn-3","status":"completed"}}})
                .to_string();
                feed(&mut state, &ctx, &mut sink, &finished).await;
                drain_pending_turn(&mut sink, &mut state, &mut ctx)
                    .await
                    .unwrap();
            }
            let receipts = input_sents(&drain_signals(&mut signals));
            assert_eq!(
                receipts,
                vec![
                    ("A".to_string(), Some("event-A".to_string())),
                    ("B".to_string(), Some("event-B".to_string()))
                ],
                "each input is reported once: {label}"
            );
            sink.close().await.unwrap();
            let expected: Vec<String> = if answered_in_redelivery {
                vec!["A".into(), "B".into()]
            } else {
                vec!["A".into(), "A".into(), "B".into()]
            };
            assert_eq!(turn_starts(&server.await.unwrap()), expected, "{label}");
        }
    }

    #[tokio::test]
    async fn answered_steer_is_not_redelivered_after_interrupt() {
        for answer in ["agentMessage", "commandExecution"] {
            let (mut ctx, mut signals, mut state, mut sink, _stream, server, request) =
                steered_turn("A").await;
            feed(&mut state, &ctx, &mut sink, &steer_ok(&request)).await;
            let intake = user_message_frame("item/started", "turn-1", "user-1", "A");
            feed(&mut state, &ctx, &mut sink, &intake).await;
            let output = json!({"method":"item/started","params":{"threadId":"th",
                "turnId":"turn-1","item":{"type":answer,"id":"out-1","command":"ls"}}})
            .to_string();
            feed(&mut state, &ctx, &mut sink, &output).await;
            let interrupted = turn_completion("turn-1", "interrupted").to_string();
            feed(&mut state, &ctx, &mut sink, &interrupted).await;
            assert!(state.redeliveries.is_empty(), "{answer}");
            assert!(state.pending_inputs.is_empty(), "{answer}");
            assert!(state.steered_inputs.is_empty(), "{answer}");
            assert_eq!(input_sents(&drain_signals(&mut signals)).len(), 1);
            drain_pending_turn(&mut sink, &mut state, &mut ctx)
                .await
                .unwrap();
            sink.close().await.unwrap();
            assert!(turn_starts(&server.await.unwrap()).is_empty(), "{answer}");
        }
    }

    #[tokio::test]
    async fn steer_finished_without_intake_item_is_reported_at_completion() {
        let (mut ctx, mut signals, mut state, mut sink, _stream, server, request) =
            steered_turn("A").await;
        feed(&mut state, &ctx, &mut sink, &steer_ok(&request)).await;
        assert!(drain_signals(&mut signals).is_empty());
        let completed = json!({"method":"turn/completed","params":{
            "threadId":"th","turn":{"id":"turn-1","status":"completed"}}})
        .to_string();
        feed(&mut state, &ctx, &mut sink, &completed).await;
        let settled = drain_signals(&mut signals);
        assert_eq!(
            input_sents(&settled),
            vec![("A".to_string(), Some("event-A".to_string()))]
        );
        assert!(settled.iter().any(|signal| matches!(signal,
            Signal::AgentStateChanged {
                new_state: AgentState::Idle,
                started_delivery_id: Some(id),
                ..
            } if id == "delivery-A")));
        assert!(ctx.status_tx.borrow().pending_delivery_ids.is_empty());
        assert!(state.steered_inputs.is_empty());
        assert!(state.redeliveries.is_empty() && state.pending_inputs.is_empty());
        drain_pending_turn(&mut sink, &mut state, &mut ctx)
            .await
            .unwrap();
        sink.close().await.unwrap();
        assert!(turn_starts(&server.await.unwrap()).is_empty());
    }

    #[tokio::test]
    async fn steer_rpc_pending_at_interrupt_settles_once_on_its_response() {
        for (accepted, taken_in) in [(true, false), (true, true), (false, false)] {
            let label = format!("accepted={accepted} taken_in={taken_in}");
            let (mut ctx, mut signals, mut state, mut sink, _stream, server, request) =
                steered_turn("A").await;
            if taken_in {
                let intake = user_message_frame("item/started", "turn-1", "user-1", "A");
                feed(&mut state, &ctx, &mut sink, &intake).await;
            }
            let interrupted = turn_completion("turn-1", "interrupted").to_string();
            feed(&mut state, &ctx, &mut sink, &interrupted).await;
            assert!(!can_start_turn(&state), "{label}");
            assert!(state.pending_inputs.is_empty() && state.redeliveries.is_empty());
            drain_signals(&mut signals);
            let response = if accepted {
                steer_ok(&request)
            } else {
                json!({"id":request,"error":{"code":-32600,"message":"no active turn"}}).to_string()
            };
            feed(&mut state, &ctx, &mut sink, &response).await;
            feed(&mut state, &ctx, &mut sink, &response).await;
            assert!(state.steered_inputs.is_empty(), "{label}");
            assert_eq!(
                state.pending_inputs.len() + state.redeliveries.len(),
                1,
                "{label}"
            );
            assert_eq!(state.redeliveries.len(), usize::from(taken_in), "{label}");
            drain_pending_turn(&mut sink, &mut state, &mut ctx)
                .await
                .unwrap();
            assert_eq!(
                input_sents(&drain_signals(&mut signals)).len(),
                usize::from(!taken_in),
                "{label}"
            );
            sink.close().await.unwrap();
            assert_eq!(
                turn_starts(&server.await.unwrap()),
                vec!["A".to_string()],
                "{label}"
            );
        }
    }

    #[tokio::test]
    async fn input_after_queued_redelivery_waits_behind_it() {
        let (mut ctx, _signals, mut state, mut sink, _stream, server, request) =
            steered_turn("A").await;
        feed(&mut state, &ctx, &mut sink, &steer_ok(&request)).await;
        let intake = user_message_frame("item/started", "turn-1", "user-1", "A");
        feed(&mut state, &ctx, &mut sink, &intake).await;
        let interrupted = turn_completion("turn-1", "interrupted").to_string();
        feed(&mut state, &ctx, &mut sink, &interrupted).await;
        assert_eq!(state.redeliveries.len(), 1);
        admit_input(&mut sink, &mut state, &mut ctx, ("B".into(), None, None))
            .await
            .unwrap();
        assert_eq!(state.pending_inputs.len(), 1);
        state.active_turn_id = Some("turn-1b".into());
        assert!(!can_steer_input(&state), "a redelivery keeps FIFO");
        state.active_turn_id = None;
        drain_pending_turn(&mut sink, &mut state, &mut ctx)
            .await
            .unwrap();
        assert_eq!(state.pending_inputs.front().unwrap().0, "B");
        sink.close().await.unwrap();
        assert_eq!(turn_starts(&server.await.unwrap()), vec!["A".to_string()]);
    }

    fn published_states(signals: &[Signal]) -> Vec<AgentState> {
        signals
            .iter()
            .filter_map(|signal| match signal {
                Signal::AgentStateChanged { new_state, .. } => Some(new_state.clone()),
                _ => None,
            })
            .collect()
    }

    fn published_idle(signals: &[Signal]) -> bool {
        published_states(signals)
            .iter()
            .any(|state| matches!(state, AgentState::Idle))
    }

    /// A running turn-1 with a tagged input `text` queued behind it.
    async fn turn_with_queued_input(
        text: &str,
    ) -> (
        HttpProtocolCtx,
        mpsc::UnboundedSender<SupervisorMsg>,
        broadcast::Receiver<Signal>,
        CodexState,
        WsSink,
        WsStream,
        tokio::task::JoinHandle<Vec<Value>>,
        uuid::Uuid,
    ) {
        let (ctx, commands, signals) = test_ctx();
        let incarnation = uuid::Uuid::new_v4();
        ctx.status_tx.send_modify(|record| {
            record.spawn_incarnation_id = Some(incarnation);
            record.state = AgentState::Working(None);
        });
        ctx.activate_top_level_turn();
        let mut state = CodexState::new(ctx.agent_id.clone(), "th".into());
        state.active_turn_id = Some("turn-1".into());
        state.pending_inputs.push_back((
            text.into(),
            Some(format!("event-{text}")),
            Some(format!("delivery-{text}")),
        ));
        ctx.push_pending_delivery(Some(format!("delivery-{text}")));
        let (sink, stream, server) = recording_ws().await;
        (
            ctx,
            commands,
            signals,
            state,
            sink,
            stream,
            server,
            incarnation,
        )
    }

    fn finished_turn(turn: &str) -> String {
        json!({"method":"turn/completed","params":{
            "threadId":"th","turn":{"id":turn,"status":"completed"}}})
        .to_string()
    }

    fn started_turn(turn: &str) -> String {
        json!({"method":"turn/started","params":{"threadId":"th","turn":{"id":turn}}}).to_string()
    }

    /// The interrupt that hands a taken-in steer to its redelivery never shows
    /// the agent Idle in between: the redelivery's turn follows the
    /// interrupted one directly.
    #[tokio::test]
    async fn redelivery_after_interrupt_publishes_no_idle_before_its_turn() {
        let (mut ctx, mut signals, mut state, mut sink, _stream, server, request) =
            steered_turn("A").await;
        feed(&mut state, &ctx, &mut sink, &steer_ok(&request)).await;
        let intake = user_message_frame("item/completed", "turn-1", "user-1", "A");
        feed(&mut state, &ctx, &mut sink, &intake).await;
        drain_signals(&mut signals);
        let interrupted = turn_completion("turn-1", "interrupted").to_string();
        feed(&mut state, &ctx, &mut sink, &interrupted).await;
        assert!(!published_idle(&drain_signals(&mut signals)));
        assert!(state.idle_withheld);
        drain_pending_turn(&mut sink, &mut state, &mut ctx)
            .await
            .unwrap();
        feed(&mut state, &ctx, &mut sink, &started_turn("turn-2")).await;
        let started = drain_signals(&mut signals);
        assert!(!published_idle(&started));
        assert!(published_states(&started)
            .iter()
            .any(|state| matches!(state, AgentState::Working(_))));
        assert!(!state.idle_withheld);
        feed(&mut state, &ctx, &mut sink, &finished_turn("turn-2")).await;
        assert!(published_idle(&drain_signals(&mut signals)));
        sink.close().await.unwrap();
        assert_eq!(turn_starts(&server.await.unwrap()), vec!["A".to_string()]);
    }

    #[tokio::test]
    async fn finished_turn_with_queued_input_publishes_no_idle() {
        let (mut ctx, _commands, mut signals, mut state, mut sink, _stream, server, _) =
            turn_with_queued_input("B").await;
        feed(&mut state, &ctx, &mut sink, &finished_turn("turn-1")).await;
        assert!(!published_idle(&drain_signals(&mut signals)));
        assert!(state.idle_withheld);
        drain_pending_turn(&mut sink, &mut state, &mut ctx)
            .await
            .unwrap();
        assert!(!state.idle_withheld, "dispatch retires the withheld Idle");
        let dispatched = drain_signals(&mut signals);
        assert!(!published_idle(&dispatched));
        assert_eq!(
            input_sents(&dispatched),
            vec![("B".to_string(), Some("event-B".to_string()))]
        );
        sink.close().await.unwrap();
        assert_eq!(turn_starts(&server.await.unwrap()), vec!["B".to_string()]);
    }

    #[tokio::test]
    async fn withheld_idle_is_published_once_the_owed_input_is_cancelled() {
        let (mut ctx, commands, mut signals, mut state, mut sink, _stream, server, incarnation) =
            turn_with_queued_input("B").await;
        feed(&mut state, &ctx, &mut sink, &finished_turn("turn-1")).await;
        assert!(!published_idle(&drain_signals(&mut signals)));
        commands
            .send(SupervisorMsg::CancelQueuedInput {
                delivery_attempt_id: "delivery-B".into(),
                spawn_incarnation_id: incarnation,
            })
            .unwrap();
        drain_pending_turn(&mut sink, &mut state, &mut ctx)
            .await
            .unwrap();
        drain_pending_turn(&mut sink, &mut state, &mut ctx)
            .await
            .unwrap();
        let states = published_states(&drain_signals(&mut signals));
        assert_eq!(states, vec![AgentState::Idle]);
        assert!(!state.idle_withheld);
        sink.close().await.unwrap();
        assert!(turn_starts(&server.await.unwrap()).is_empty());
    }

    /// A cancellation of the held input and the send that replaces it land
    /// in one command drain. The withheld Idle waits for the buffered send,
    /// whose turn retires it.
    #[tokio::test]
    async fn cancel_and_replace_in_one_drain_keeps_the_idle_withheld() {
        let (mut ctx, commands, mut signals, mut state, mut sink, _stream, server, incarnation) =
            turn_with_queued_input("B").await;
        feed(&mut state, &ctx, &mut sink, &finished_turn("turn-1")).await;
        commands
            .send(SupervisorMsg::CancelQueuedInput {
                delivery_attempt_id: "delivery-B".into(),
                spawn_incarnation_id: incarnation,
            })
            .unwrap();
        commands
            .send(SupervisorMsg::Input {
                text: "C".into(),
                triggering_event_id: Some("event-C".into()),
                delivery_attempt_id: Some("delivery-C".into()),
            })
            .unwrap();
        drain_pending_turn(&mut sink, &mut state, &mut ctx)
            .await
            .unwrap();
        assert!(state.pending_inputs.is_empty(), "B was cancelled");
        assert!(state.idle_withheld, "C is buffered behind the cancellation");
        let Some(SupervisorMsg::Input {
            text,
            triggering_event_id,
            delivery_attempt_id,
        }) = ctx.recv_command(&mut state.buffered_commands).await
        else {
            panic!("C stays buffered");
        };
        admit_input(
            &mut sink,
            &mut state,
            &mut ctx,
            (text, triggering_event_id, delivery_attempt_id),
        )
        .await
        .unwrap();
        drain_pending_turn(&mut sink, &mut state, &mut ctx)
            .await
            .unwrap();
        assert!(!state.idle_withheld);
        assert!(!published_idle(&drain_signals(&mut signals)));
        sink.close().await.unwrap();
        assert_eq!(turn_starts(&server.await.unwrap()), vec!["C".to_string()]);
    }

    /// A send already read off the command channel is held input: the turn
    /// that ends before the loop admits it publishes no Idle.
    #[tokio::test]
    async fn finished_turn_with_a_buffered_send_publishes_no_idle() {
        let (ctx, _commands, mut signals, mut state, mut sink, _stream, _server, _) =
            turn_with_queued_input("B").await;
        let (text, triggering_event_id, delivery_attempt_id) =
            state.pending_inputs.pop_front().unwrap();
        state.buffered_commands.push_back(SupervisorMsg::Input {
            text,
            triggering_event_id,
            delivery_attempt_id,
        });
        feed(&mut state, &ctx, &mut sink, &finished_turn("turn-1")).await;
        assert!(!published_idle(&drain_signals(&mut signals)));
        assert!(state.idle_withheld);
    }

    #[tokio::test]
    async fn rejected_turn_start_after_a_withheld_idle_stays_errored() {
        let (mut ctx, _commands, mut signals, mut state, mut sink, _stream, server, _) =
            turn_with_queued_input("B").await;
        feed(&mut state, &ctx, &mut sink, &finished_turn("turn-1")).await;
        drain_pending_turn(&mut sink, &mut state, &mut ctx)
            .await
            .unwrap();
        let start = state
            .pending_requests
            .iter()
            .find_map(|(id, kind)| matches!(kind, ReqKind::TurnStart).then(|| id.clone()))
            .expect("B's turn/start is outstanding");
        let rejected =
            json!({"id":start,"error":{"code":-32000,"message":"model overloaded"}}).to_string();
        feed(&mut state, &ctx, &mut sink, &rejected).await;
        drain_pending_turn(&mut sink, &mut state, &mut ctx)
            .await
            .unwrap();
        let states = published_states(&drain_signals(&mut signals));
        assert!(
            matches!(states.last(), Some(AgentState::Errored(_))),
            "{states:?}"
        );
        assert!(!states.contains(&AgentState::Idle), "{states:?}");
        sink.close().await.unwrap();
        assert_eq!(turn_starts(&server.await.unwrap()), vec!["B".to_string()]);
    }

    #[tokio::test]
    async fn startup_barrier_over_a_cancelled_input_publishes_idle_once() {
        use super::super::mcp_readiness::ToolsServed;
        let (mut ctx, commands, mut signals) = test_ctx();
        let incarnation = uuid::Uuid::new_v4();
        ctx.status_tx
            .send_modify(|record| record.spawn_incarnation_id = Some(incarnation));
        let (tx, rx) = watch::channel(ToolsServed::default());
        ctx.mcp_readiness = Some(StartupBarrier::new(rx, Instant::now()));
        let mut state = CodexState::new(ctx.agent_id.clone(), "th".into());
        state.mcp = ctx.mcp_readiness.clone();
        state
            .pending_inputs
            .push_back(("held".into(), None, Some("delivery".into())));
        ctx.push_pending_delivery(Some("delivery".into()));
        let (mut sink, recorded) = recording_ws_sink().await;
        tx.send_replace(ToolsServed {
            generation: 1,
            served: true,
        });
        service_startup_barrier(&mut state, &ctx).await.unwrap();
        assert!(!published_idle(&drain_signals(&mut signals)));
        assert!(state.idle_withheld);
        commands
            .send(SupervisorMsg::CancelQueuedInput {
                delivery_attempt_id: "delivery".into(),
                spawn_incarnation_id: incarnation,
            })
            .unwrap();
        drain_pending_turn(&mut sink, &mut state, &mut ctx)
            .await
            .unwrap();
        drain_pending_turn(&mut sink, &mut state, &mut ctx)
            .await
            .unwrap();
        assert_eq!(
            published_states(&drain_signals(&mut signals)),
            vec![AgentState::Idle]
        );
        sink.close().await.unwrap();
        assert!(recorded.await.unwrap().is_empty());
    }

    /// The connection drops between an interrupted turn's completion and the
    /// RPC reply of a steer it had taken in. That reply never comes, so
    /// recovery settles the steer into its redelivery.
    #[tokio::test]
    async fn reconnect_recovery_redelivers_a_steer_its_interrupted_turn_took_in() {
        let (mut ctx, mut signals, mut state, mut sink, _stream, server, _request) =
            steered_turn("A").await;
        let intake = user_message_frame("item/started", "turn-1", "user-1", "A");
        feed(&mut state, &ctx, &mut sink, &intake).await;
        let interrupted = turn_completion("turn-1", "interrupted").to_string();
        feed(&mut state, &ctx, &mut sink, &interrupted).await;
        assert!(
            state.redeliveries.is_empty(),
            "settlement waits for the RPC"
        );
        assert!(next_turn_owed(&state));
        assert!(!published_idle(&drain_signals(&mut signals)));
        assert!(recover_connection_requests(&mut state, &ctx)
            .await
            .is_empty());
        assert!(state.steered_inputs.is_empty());
        assert_eq!(
            state.redeliveries,
            VecDeque::from([("A".to_string(), Some("event-A".to_string()))])
        );
        drain_pending_turn(&mut sink, &mut state, &mut ctx)
            .await
            .unwrap();
        assert!(!published_idle(&drain_signals(&mut signals)));
        sink.close().await.unwrap();
        assert_eq!(turn_starts(&server.await.unwrap()), vec!["A".to_string()]);
    }

    #[tokio::test]
    async fn input_steer_respects_transition_backlog_and_compaction_gates() {
        for gate in ["starting", "compacting", "compact-queued", "backlog"] {
            let (mut ctx, commands, mut signals) = test_ctx();
            let mut state = CodexState::new(ctx.agent_id.clone(), "th".into());
            state.active_turn_id = Some("turn-1".into());
            match gate {
                "starting" => state.turn_starting = true,
                "compacting" => state.compact_starting = true,
                "compact-queued" => state.pending_compact = true,
                _ => state.pending_inputs.push_back(("older".into(), None, None)),
            }
            seed_wait_episode(&mut state, "turn-1");
            let (mut sink, mut stream, server) = recording_ws().await;
            commands.send(input_command("newer")).unwrap();
            commands.send(SupervisorMsg::Stop { reason: None }).unwrap();
            assert_eq!(
                run_session(&mut sink, &mut stream, &mut state, &mut ctx).await,
                LoopExit::Shutdown
            );
            assert_eq!(state.pending_inputs.back().unwrap().0, "newer");
            assert_eq!(
                state.pending_inputs.len(),
                if gate == "backlog" { 2 } else { 1 }
            );
            assert_eq!(state.wait_tracker.episode_count(), 1);
            assert!(signals.try_recv().is_err());
            sink.close().await.unwrap();
            assert!(!server
                .await
                .unwrap()
                .iter()
                .any(|f| matches!(f["method"].as_str(), Some("turn/start" | "turn/steer"))));
        }
    }

    #[tokio::test]
    async fn rejected_or_lost_steer_keeps_fifo_and_blocks_compaction_until_settled() {
        for recover in [false, true] {
            let (mut ctx, commands, mut signals) = test_ctx();
            let mut state = CodexState::new(ctx.agent_id.clone(), "th".into());
            state.active_turn_id = Some("turn-1".into());
            seed_wait_episode(&mut state, "turn-1");
            let (mut sink, mut stream, server) = recording_ws().await;
            commands.send(input_command("A")).unwrap();
            commands.send(input_command("B")).unwrap();
            commands.send(SupervisorMsg::Stop { reason: None }).unwrap();
            run_session(&mut sink, &mut stream, &mut state, &mut ctx).await;
            assert_eq!(state.pending_inputs.len(), 1);
            assert_eq!(state.pending_inputs.front().unwrap().0, "B");
            let request = state
                .pending_requests
                .iter()
                .find_map(|(id, kind)| {
                    matches!(kind, ReqKind::InputSteer { .. }).then(|| id.clone())
                })
                .unwrap();
            // Completion cannot open a dispatch window while A's response is outstanding.
            state.active_turn_id = None;
            let (reply, result) = tokio::sync::oneshot::channel();
            commands.send(SupervisorMsg::Compact { reply }).unwrap();
            commands.send(SupervisorMsg::Stop { reason: None }).unwrap();
            run_session(&mut sink, &mut stream, &mut state, &mut ctx).await;
            assert_eq!(result.await.unwrap().unwrap(), CompactResult::Queued);
            assert!(!can_start_turn(&state));
            if recover {
                recover_pending_steer(&mut state);
                state.pending_requests.clear();
            } else {
                handle_inbound(
                    &json!({"id":request,"error":{"code":-32000,"message":"turn gone"}})
                        .to_string(),
                    &mut state,
                    &ctx,
                    &mut sink,
                )
                .await;
            }
            assert_eq!(
                state
                    .pending_inputs
                    .iter()
                    .map(|i| i.0.as_str())
                    .collect::<Vec<_>>(),
                vec!["A", "B"]
            );
            assert_eq!(state.wait_tracker.episode_count(), 1);
            assert!(signals.try_recv().is_err());
            assert_eq!(
                ctx.status_tx.borrow().pending_delivery_ids,
                vec!["delivery-A", "delivery-B"]
            );
            drain_pending_turn(&mut sink, &mut state, &mut ctx)
                .await
                .unwrap();
            assert!(state.compact_starting);
            assert_eq!(state.pending_inputs.len(), 2);
            // Release the compaction lifecycle gate and drain the recovered input first.
            state.compact_starting = false;
            drain_pending_turn(&mut sink, &mut state, &mut ctx)
                .await
                .unwrap();
            assert_eq!(state.in_flight_delivery_id.as_deref(), Some("delivery-A"));
            assert_eq!(state.pending_inputs.front().unwrap().0, "B");
            sink.close().await.unwrap();
            let frames = server.await.unwrap();
            assert_eq!(
                frames
                    .iter()
                    .filter(|f| f["method"] == "turn/steer")
                    .count(),
                1
            );
            let dispatches: Vec<_> = frames
                .iter()
                .filter_map(|f| match f["method"].as_str() {
                    Some("thread/compact/start") => Some("compact"),
                    Some("turn/start") => Some(f["params"]["input"][0]["text"].as_str().unwrap()),
                    _ => None,
                })
                .collect();
            assert_eq!(dispatches, vec!["compact", "A"]);
        }
    }

    #[tokio::test]
    async fn session_settles_steer_response_after_completion_without_a_new_turn() {
        let (mut ctx, commands, mut signals) = test_ctx();
        ctx.activate_top_level_turn();
        let mut state = CodexState::new(ctx.agent_id.clone(), "th".into());
        state.active_turn_id = Some("turn-1".into());
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
            let frame = ws.next().await.unwrap().unwrap();
            let request: Value = serde_json::from_str(frame.to_text().unwrap()).unwrap();
            assert_eq!(request["method"], "turn/steer");
            assert_eq!(request["params"]["threadId"], "th");
            assert_eq!(request["params"]["expectedTurnId"], "turn-1");
            for frame in [
                json!({"method":"turn/completed","params":{"threadId":"th","turn":{"id":"turn-1","status":"completed"}}}),
                json!({"id":request["id"],"result":{"turnId":"turn-1"}}),
            ] {
                ws.send(Message::Text(frame.to_string().into()))
                    .await
                    .unwrap();
            }
            ws.close(None).await.unwrap();
        });
        let (ws, _) = tokio_tungstenite::connect_async(format!("ws://{addr}"))
            .await
            .unwrap();
        let (mut sink, mut stream) = ws.split();
        commands.send(input_command("answer")).unwrap();
        assert_eq!(
            tokio::time::timeout(
                Duration::from_secs(5),
                run_session(&mut sink, &mut stream, &mut state, &mut ctx)
            )
            .await
            .unwrap(),
            LoopExit::TransportLost
        );
        server.await.unwrap();
        assert!(state.active_turn_id.is_none());
        assert_eq!(ctx.status_tx.borrow().state, AgentState::Idle);
        assert!(ctx.status_tx.borrow().pending_delivery_ids.is_empty());
        assert!(ctx
            .status_tx
            .borrow()
            .delivery_dispositions
            .iter()
            .any(|entry| entry.id == "delivery-answer"
                && entry.disposition == DeliveryDisposition::Started));
        let mut receipts = 0;
        while let Ok(signal) = signals.try_recv() {
            if let Signal::AgentStateChanged {
                new_state,
                started_delivery_id: Some(id),
                turn_epoch,
                ..
            } = signal
            {
                assert_eq!(new_state, AgentState::Idle);
                assert_eq!(id, "delivery-answer");
                assert_eq!(turn_epoch, Some(1));
                receipts += 1;
            }
        }
        assert_eq!(receipts, 1);
    }

    #[tokio::test]
    async fn steer_send_failure_restores_owned_input() {
        let (ctx, _commands, mut signals) = test_ctx();
        let mut state = CodexState::new(ctx.agent_id.clone(), "th".into());
        state.active_turn_id = Some("turn-1".into());
        let (mut sink, _stream, server) = recording_ws().await;
        sink.close().await.unwrap();
        let input = (
            "answer".into(),
            Some("event".into()),
            Some("delivery".into()),
        );
        ctx.push_pending_delivery(input.2.clone());
        assert!(steer_input(&mut sink, &mut state, input.clone())
            .await
            .is_err());
        assert_eq!(state.pending_inputs.front(), Some(&input));
        assert!(!has_pending_steer(&state));
        assert!(signals.try_recv().is_err());
        assert_eq!(
            ctx.status_tx.borrow().pending_delivery_ids,
            vec!["delivery"]
        );
        server.await.unwrap();
    }

    /// D2: a second input arriving while a turn is starting is queued, not sent
    /// (the guard prevents accidental steering into the running turn).
    #[tokio::test]
    async fn second_input_while_starting_is_queued_not_sent() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let ws = tokio_tungstenite::accept_async(stream).await.unwrap();
            let (_tx, mut rx) = ws.split();
            let mut frames = Vec::new();
            while let Some(Ok(msg)) = rx.next().await {
                if let Message::Text(t) = msg {
                    frames.push(t.to_string());
                }
            }
            frames
        });
        let (ws_stream, _) = tokio_tungstenite::connect_async(format!("ws://{addr}"))
            .await
            .unwrap();
        let (mut ws_tx, mut ws_rx) = ws_stream.split();

        let (mut ctx, cmd_tx, _rx) = test_ctx();
        let mut state = CodexState::new(ctx.agent_id.clone(), "th".into());

        cmd_tx
            .send(SupervisorMsg::Input {
                text: "one".into(),
                triggering_event_id: None,
                delivery_attempt_id: None,
            })
            .unwrap();
        cmd_tx
            .send(SupervisorMsg::Input {
                text: "two".into(),
                triggering_event_id: None,
                delivery_attempt_id: None,
            })
            .unwrap();
        cmd_tx.send(SupervisorMsg::Stop { reason: None }).unwrap();

        let exit = run_session(&mut ws_tx, &mut ws_rx, &mut state, &mut ctx).await;
        assert_eq!(exit, LoopExit::Shutdown);
        assert_eq!(state.pending_inputs.len(), 1, "second input must be queued");

        let _ = ws_tx.close().await;
        drop(ws_tx);
        let frames = server.await.unwrap();
        let starts = frames
            .iter()
            .filter(|f| f.contains("\"turn/start\""))
            .count();
        assert_eq!(starts, 1, "exactly one turn/start expected; got {frames:?}");
    }

    /// An idle agent compacts immediately (`thread/compact/start` goes out and
    /// the requester is told `Applied`); a busy one queues, is told `Queued`,
    /// and nothing is sent until the turn ends.
    #[tokio::test]
    async fn compact_dispatches_when_idle_and_queues_while_a_turn_runs() {
        for busy in [false, true] {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let addr = listener.local_addr().unwrap();
            let server = tokio::spawn(async move {
                let (stream, _) = listener.accept().await.unwrap();
                let ws = tokio_tungstenite::accept_async(stream).await.unwrap();
                let (_tx, mut rx) = ws.split();
                let mut frames = Vec::new();
                while let Some(Ok(msg)) = rx.next().await {
                    if let Message::Text(t) = msg {
                        frames.push(t.to_string());
                    }
                }
                frames
            });
            let (ws_stream, _) = tokio_tungstenite::connect_async(format!("ws://{addr}"))
                .await
                .unwrap();
            let (mut ws_tx, mut ws_rx) = ws_stream.split();

            let (mut ctx, cmd_tx, _rx) = test_ctx();
            let mut state = CodexState::new(ctx.agent_id.clone(), "th".into());
            if busy {
                state.active_turn_id = Some("turn-1".into());
            }

            let (reply, outcome) = tokio::sync::oneshot::channel();
            cmd_tx.send(SupervisorMsg::Compact { reply }).unwrap();
            cmd_tx.send(SupervisorMsg::Stop { reason: None }).unwrap();

            let exit = run_session(&mut ws_tx, &mut ws_rx, &mut state, &mut ctx).await;
            assert_eq!(exit, LoopExit::Shutdown);
            assert_eq!(state.pending_compact, busy);
            // Answered either way, and without waiting on a response frame the
            // app-server may take the whole compaction to send.
            assert_eq!(
                outcome.await.unwrap().unwrap(),
                if busy {
                    CompactResult::Queued
                } else {
                    CompactResult::Applied
                }
            );
            assert_eq!(
                state
                    .pending_requests
                    .values()
                    .filter(|k| matches!(k, ReqKind::Compact))
                    .count(),
                usize::from(!busy),
                "an in-flight compaction must stay tracked so its error response is classified"
            );
            // The dispatch gate must still be shut. `thread/compact/start` is
            // answered `{}` the instant the op is submitted, so a turn dispatched
            // on that response would reach `Session::spawn_task` and abort the
            // compaction it was queued behind.
            assert_eq!(state.compact_starting, !busy);
            if !busy {
                assert!(
                    !can_start_turn(&state),
                    "a starting compaction must gate turns"
                );
            }

            let _ = ws_tx.close().await;
            drop(ws_tx);
            let frames = server.await.unwrap();
            let compacts = frames
                .iter()
                .filter(|f| f.contains("\"thread/compact/start\""))
                .count();
            assert_eq!(
                compacts,
                usize::from(!busy),
                "busy={busy} produced unexpected frames: {frames:?}"
            );
        }
    }

    /// The gate a starting compaction holds is released by the compaction's
    /// `turn/started` — NOT by the `thread/compact/start` response, which the
    /// app-server sends as soon as it submits `Op::Compact`. Releasing on the
    /// response would let a queued input dispatch into the gap, and
    /// `Session::spawn_task` opens with `abort_all_tasks(Replaced)` — so the
    /// message would silently destroy the compaction it was waiting for.
    #[tokio::test]
    async fn compact_gate_is_released_by_turn_started_not_by_the_response() {
        let (ctx, _cmd_tx, _rx) = test_ctx();
        let mut state = CodexState::new(ctx.agent_id.clone(), "th".into());
        let mut sink = idle_ws_sink().await;

        send_thread_compact(&mut sink, &mut state, None)
            .await
            .unwrap();
        assert!(state.compact_starting);
        let req_id = state
            .pending_requests
            .iter()
            .find_map(|(id, k)| matches!(k, ReqKind::Compact).then(|| id.clone()))
            .expect("compact request tracked");

        // The `{}` response alone must NOT reopen the gate.
        let response = json!({ "id": req_id, "result": {} }).to_string();
        handle_inbound(&response, &mut state, &ctx, &mut sink).await;
        assert!(
            state.compact_starting,
            "the compaction response is not the all-clear; the turn has not opened yet"
        );
        assert!(!can_start_turn(&state));

        // `turn/started` is.
        let started = json!({ "method": "turn/started", "params": { "turn": { "id": "turn-c" } } })
            .to_string();
        handle_inbound(&started, &mut state, &ctx, &mut sink).await;
        assert!(!state.compact_starting);
        assert_eq!(state.active_turn_id.as_deref(), Some("turn-c"));
    }

    /// A tagged delivery is visible in `AgentRecord.pending_delivery_ids` the
    /// moment it's accepted, and moves to a `Started` disposition only once
    /// `turn/started` confirms the turn
    /// it started actually began — not at `turn/start` send time (a send can
    /// succeed and the turn still never start).
    #[tokio::test]
    async fn delivery_id_pending_on_accept_then_started_on_turn_started() {
        let (ctx, _cmd_tx, _rx) = test_ctx();
        let mut state = CodexState::new(ctx.agent_id.clone(), "th".into());
        let mut sink = idle_ws_sink().await;

        // Accept: mirrors what the real `SupervisorMsg::Input` handler does
        // before deciding whether to dispatch immediately or queue.
        ctx.push_pending_delivery(Some("codex-d1".to_string()));
        assert_eq!(
            ctx.status_tx.borrow().pending_delivery_ids,
            vec!["codex-d1".to_string()]
        );
        assert!(ctx.status_tx.borrow().delivery_dispositions.is_empty());

        // `start_turn`'s own stash: its `turn/start` send succeeded, but the
        // turn has not started yet from the app-server's point of view.
        state.in_flight_delivery_id = Some("codex-d1".to_string());

        let started = json!({ "method": "turn/started", "params": { "turn": { "id": "turn-x" } } })
            .to_string();
        handle_inbound(&started, &mut state, &ctx, &mut sink).await;

        assert!(
            ctx.status_tx.borrow().pending_delivery_ids.is_empty(),
            "resolved out of pending_delivery_ids"
        );
        assert!(ctx
            .status_tx
            .borrow()
            .delivery_dispositions
            .iter()
            .any(|e| e.id == "codex-d1" && e.disposition == DeliveryDisposition::Started));

        // A second (e.g. replayed) turn/started notification is a no-op —
        // `in_flight_delivery_id` was already taken, so nothing double-counts.
        handle_inbound(&started, &mut state, &ctx, &mut sink).await;
        let count = ctx
            .status_tx
            .borrow()
            .delivery_dispositions
            .iter()
            .filter(|e| e.id == "codex-d1")
            .count();
        assert_eq!(count, 1, "a replayed turn/started must not double-record");
    }

    /// An outright rejection releases the gate — no turn is coming, so holding
    /// it would strand every queued input behind a compaction that never ran.
    #[tokio::test]
    async fn rejected_compact_releases_the_dispatch_gate() {
        let (ctx, _cmd_tx, _rx) = test_ctx();
        let mut state = CodexState::new(ctx.agent_id.clone(), "th".into());
        let mut sink = idle_ws_sink().await;

        send_thread_compact(&mut sink, &mut state, None)
            .await
            .unwrap();
        let req_id = state
            .pending_requests
            .keys()
            .next()
            .expect("compact request tracked")
            .clone();

        let err =
            json!({ "id": req_id, "error": { "code": -32000, "message": "nope" } }).to_string();
        handle_inbound(&err, &mut state, &ctx, &mut sink).await;
        assert!(!state.compact_starting);
        assert!(can_start_turn(&state));
    }

    /// Wait evidence survives an input that merely QUEUES behind the running
    /// turn (the model never saw it), and is cleared by the dispatch that
    /// actually starts a new turn. Without this, an agent looping `wait_agent`
    /// for the very notification being queued erases the proof of its own loop
    /// on every arrival.
    #[tokio::test]
    async fn queued_input_preserves_wait_evidence_and_dispatch_clears_it() {
        for turn_active in [true, false] {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let addr = listener.local_addr().unwrap();
            let server = tokio::spawn(async move {
                let (stream, _) = listener.accept().await.unwrap();
                let ws = tokio_tungstenite::accept_async(stream).await.unwrap();
                let (_tx, mut rx) = ws.split();
                while let Some(Ok(_)) = rx.next().await {}
            });
            let (ws_stream, _) = tokio_tungstenite::connect_async(format!("ws://{addr}"))
                .await
                .unwrap();
            let (mut ws_tx, mut ws_rx) = ws_stream.split();

            let (mut ctx, cmd_tx, _rx) = test_ctx();
            let mut state = CodexState::new(ctx.agent_id.clone(), "th".into());
            // One wait-on-nothing round: baseline episode recorded.
            state.wait_tracker.observe_rollout(
                &json!({"type":"event_msg","payload":{"type":"task_started","turn_id":"turn-1"}}),
            );
            state.wait_tracker.observe_rollout(&json!({"type":"response_item","payload":{
                "type":"function_call","name":"wait_agent","namespace":"collaboration","call_id":"w0",
                "arguments":"{\"timeout_ms\":300000}",
                "internal_chat_message_metadata_passthrough":{"turn_id":"turn-1"}}}));
            state
                .wait_tracker
                .observe_rollout(&json!({"type":"response_item","payload":{
                    "type":"function_call_output","call_id":"w0",
                    "output":"{\"message\":\"Wait timed out.\",\"timed_out\":true}"}}));
            assert_eq!(state.wait_tracker.episode_count(), 1, "baseline episode");

            if turn_active {
                state.active_turn_id = Some("turn-1".into());
                state.turn_starting = true;
            }
            cmd_tx
                .send(SupervisorMsg::Input {
                    text: "[assignment finished] worker".into(),
                    triggering_event_id: None,
                    delivery_attempt_id: None,
                })
                .unwrap();
            cmd_tx.send(SupervisorMsg::Stop { reason: None }).unwrap();

            let exit = run_session(&mut ws_tx, &mut ws_rx, &mut state, &mut ctx).await;
            assert_eq!(exit, LoopExit::Shutdown);
            assert_eq!(
                state.pending_inputs.len(),
                usize::from(turn_active),
                "input queues only while a turn is active"
            );
            assert_eq!(
                state.wait_tracker.episode_count(),
                usize::from(turn_active),
                "queued input must preserve wait evidence; dispatch must clear it"
            );

            let _ = ws_tx.close().await;
            drop(ws_tx);
            let _ = server.await;
        }
    }

    #[tokio::test]
    async fn queued_input_can_be_cancelled_by_delivery_id_before_turn_ends() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let ws = tokio_tungstenite::accept_async(stream).await.unwrap();
            let (_tx, mut rx) = ws.split();
            let mut starts = Vec::new();
            while let Some(Ok(frame)) = rx.next().await {
                if frame.is_text() {
                    let value: Value = serde_json::from_str(frame.to_text().unwrap()).unwrap();
                    if value["method"] == "turn/start" {
                        starts.push(
                            value["params"]["input"][0]["text"]
                                .as_str()
                                .unwrap()
                                .to_string(),
                        );
                    }
                }
            }
            starts
        });
        let (ws_stream, _) = tokio_tungstenite::connect_async(format!("ws://{addr}"))
            .await
            .unwrap();
        let (mut ws_tx, mut ws_rx) = ws_stream.split();
        let (mut ctx, cmd_tx, mut signals) = test_ctx();
        let incarnation = uuid::Uuid::new_v4();
        ctx.execution_generation = Some(1);
        ctx.status_tx.send_modify(|record| {
            record.execution_generation = Some(1);
            record.spawn_incarnation_id = Some(incarnation);
        });
        let mut state = CodexState::new(ctx.agent_id.clone(), "th".into());

        cmd_tx
            .send(SupervisorMsg::Input {
                text: "active".into(),
                triggering_event_id: None,
                delivery_attempt_id: Some("active-id".into()),
            })
            .unwrap();
        cmd_tx
            .send(SupervisorMsg::CancelQueuedInput {
                delivery_attempt_id: "active-id".into(),
                spawn_incarnation_id: incarnation,
            })
            .unwrap();
        cmd_tx.send(SupervisorMsg::Stop { reason: None }).unwrap();
        assert_eq!(
            run_session(&mut ws_tx, &mut ws_rx, &mut state, &mut ctx).await,
            LoopExit::Shutdown
        );
        assert_eq!(state.in_flight_delivery_id.as_deref(), Some("active-id"));
        assert_eq!(
            ctx.status_tx.borrow().pending_delivery_ids,
            vec!["active-id"]
        );
        handle_inbound(
            &json!({"method": "turn/started", "params": {"turn": {"id": "turn-1"}}}).to_string(),
            &mut state,
            &ctx,
            &mut ws_tx,
        )
        .await;

        state.turn_starting = true;
        for (text, id) in [("stale", "stale-id"), ("keep", "keep-id")] {
            cmd_tx
                .send(SupervisorMsg::Input {
                    text: text.into(),
                    triggering_event_id: None,
                    delivery_attempt_id: Some(id.into()),
                })
                .unwrap();
        }
        for (id, spawn) in [
            ("stale-id", uuid::Uuid::new_v4()),
            ("active-id", incarnation),
            ("absent-id", incarnation),
            ("stale-id", incarnation),
            ("stale-id", incarnation),
        ] {
            cmd_tx
                .send(SupervisorMsg::CancelQueuedInput {
                    delivery_attempt_id: id.into(),
                    spawn_incarnation_id: spawn,
                })
                .unwrap();
        }
        cmd_tx.send(SupervisorMsg::Stop { reason: None }).unwrap();
        assert_eq!(
            run_session(&mut ws_tx, &mut ws_rx, &mut state, &mut ctx).await,
            LoopExit::Shutdown
        );
        assert_eq!(state.active_turn_id.as_deref(), Some("turn-1"));
        assert_eq!(state.pending_inputs.len(), 1);
        assert_eq!(ctx.status_tx.borrow().pending_delivery_ids, vec!["keep-id"]);
        assert_eq!(
            ctx.status_tx.borrow().delivery_dispositions,
            vec![
                DeliveryDispositionEntry {
                    id: "active-id".into(),
                    disposition: DeliveryDisposition::Started
                },
                DeliveryDispositionEntry {
                    id: "stale-id".into(),
                    disposition: DeliveryDisposition::Dropped
                },
            ]
        );

        handle_inbound(&json!({
            "method": "turn/completed", "params": {"turn": {"id": "turn-1", "status": "completed"}}
        }).to_string(), &mut state, &ctx, &mut ws_tx).await;
        drain_pending_turn(&mut ws_tx, &mut state, &mut ctx)
            .await
            .unwrap();
        assert!(state.pending_inputs.is_empty());
        assert_eq!(state.in_flight_delivery_id.as_deref(), Some("keep-id"));
        handle_inbound(
            &json!({
                "method": "turn/started", "params": {"turn": {"id": "turn-2"}}
            })
            .to_string(),
            &mut state,
            &ctx,
            &mut ws_tx,
        )
        .await;
        assert!(ctx.status_tx.borrow().pending_delivery_ids.is_empty());

        let mut drops = 0;
        let mut started = Vec::new();
        let mut sent = Vec::new();
        while let Ok(signal) = signals.try_recv() {
            match signal {
                Signal::InputDeliveryDropped {
                    delivery_attempt_ids,
                    spawn_incarnation_id,
                    ..
                } => {
                    assert_eq!(delivery_attempt_ids, vec!["stale-id"]);
                    assert_eq!(spawn_incarnation_id, Some(incarnation));
                    drops += 1;
                }
                Signal::InputSent { text, .. } => sent.push(text),
                Signal::AgentStateChanged {
                    started_delivery_id: Some(id),
                    ..
                } => started.push(id),
                _ => {}
            }
        }
        assert_eq!(drops, 1);
        assert_eq!(sent, vec!["active", "keep"]);
        assert_eq!(started, vec!["active-id", "keep-id"]);
        let _ = ws_tx.close().await;
        drop(ws_tx);
        assert_eq!(server.await.unwrap(), vec!["active", "keep"]);
    }

    #[tokio::test]
    async fn reconnect_auth_hold_tracks_input_admission_through_establishment() {
        for ack_received in [true, false] {
            for input_stage in [Some("initialize"), Some("thread/resume"), None] {
                let (mut ctx, commands, mut signals) = test_ctx();
                let old_epoch = ctx.activate_top_level_turn();
                let mut state = CodexState::new(ctx.agent_id.clone(), "th".into());
                state.active_turn_id = Some("turn-a".into());
                state
                    .pending_inputs
                    .push_back(("older queued input".into(), None, None));
                let mut status = ctx.status_tx.subscribe();

                let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
                let addr = listener.local_addr().unwrap();
                let server = tokio::spawn(async move {
                    let (stream, _) = listener.accept().await.unwrap();
                    let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
                    ws.send(
                        auth_retry(
                            json!({"responseStreamDisconnected":{"httpStatusCode":401}}),
                            "turn-a",
                        )
                        .to_string()
                        .into(),
                    )
                    .await
                    .unwrap();
                    let interrupt = match ws.next().await.unwrap().unwrap() {
                        Message::Text(text) => serde_json::from_str::<Value>(&text).unwrap(),
                        other => panic!("expected interrupt, got {other:?}"),
                    };
                    assert_eq!(interrupt["method"], "turn/interrupt");
                    assert_eq!(interrupt["params"]["turnId"], "turn-a");
                    if ack_received {
                        ws.send(
                            json!({"id":interrupt["id"], "result":{}})
                                .to_string()
                                .into(),
                        )
                        .await
                        .unwrap();
                    }
                    ws.close(None).await.unwrap();
                    drop(ws);

                    let (stream, _) = listener.accept().await.unwrap();
                    let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
                    let mut starts = Vec::new();
                    while let Some(Ok(Message::Text(text))) = ws.next().await {
                        let request: Value = serde_json::from_str(&text).unwrap();
                        let method = request["method"].as_str().unwrap();
                        if Some(method) == input_stage {
                            commands
                                .send(SupervisorMsg::Input {
                                    text: "retry during reconnect".into(),
                                    triggering_event_id: None,
                                    delivery_attempt_id: Some("retry-id".into()),
                                })
                                .unwrap();
                            tokio::time::timeout(Duration::from_secs(2), async {
                                loop {
                                    if status
                                        .borrow_and_update()
                                        .pending_delivery_ids
                                        .contains(&"retry-id".to_string())
                                    {
                                        break;
                                    }
                                    status.changed().await.unwrap();
                                }
                            })
                            .await
                            .expect("handshake consumed retry input");
                        }
                        match method {
                        "initialize" => ws.send(json!({"id":request["id"], "result":{}}).to_string().into()).await.unwrap(),
                        "thread/resume" => ws.send(json!({"id":request["id"], "result":{"thread":{
                            "id":"th", "status":{"type":"idle"}, "turns":[{"id":"turn-a", "status":"interrupted"}]
                        }}}).to_string().into()).await.unwrap(),
                        "turn/start" => {
                            starts.push(request["params"]["input"][0]["text"].as_str().unwrap().to_string());
                            ws.send(json!({"id":request["id"],"result":{"turn":{"id":"turn-b"}}}).to_string().into()).await.unwrap();
                            ws.send(json!({"method":"turn/started","params":{"threadId":"th","turn":{"id":"turn-b"}}}).to_string().into()).await.unwrap();
                        }
                        other => panic!("unexpected reconnect request {other}"),
                    }
                    }
                    starts
                });

                let (ws, _) = tokio_tungstenite::connect_async(format!("ws://{addr}"))
                    .await
                    .unwrap();
                let (mut sink, mut stream) = ws.split();
                assert_eq!(
                    run_session(&mut sink, &mut stream, &mut state, &mut ctx).await,
                    LoopExit::TransportLost
                );
                assert!(state.auth_hold);
                assert_eq!(
                    ctx.status_tx.borrow().turn_epoch,
                    if ack_received { None } else { Some(old_epoch) }
                );
                assert_one_auth(&mut signals);
                drop((sink, stream));

                let (ws, _) = tokio_tungstenite::connect_async(format!("ws://{addr}"))
                    .await
                    .unwrap();
                let (mut sink, mut stream) = ws.split();
                let mut control = EstablishControl::new(&ctx);
                control.state.thread_id = state.thread_id.clone();
                control.state.active_turn_id = state.active_turn_id.clone();
                control
                    .state
                    .pending_inputs
                    .append(&mut state.pending_inputs);
                let resolved = establish_session_controlled(
                    &mut sink,
                    &mut stream,
                    &mut ctx,
                    "/tmp",
                    Some("th"),
                    false,
                    Some(&mut control),
                )
                .await
                .unwrap();
                assert!(resolved.active_turn_id.is_none());
                reconcile_resumed_turn(&mut state, &ctx, resolved.active_turn_id);
                assert_eq!(ctx.status_tx.borrow().turn_epoch, None);
                state.pending_requests.clear();
                reconcile_established_commands(&mut state, &mut control);
                assert!(!control.input_received, "admission is consumed once");
                assert_eq!(state.auth_hold, input_stage.is_none());

                drain_pending_turn(&mut sink, &mut state, &mut ctx)
                    .await
                    .unwrap();
                if input_stage.is_some() {
                    assert!(state.turn_starting);
                    assert_eq!(
                        state.pending_inputs.front().unwrap().0,
                        "retry during reconnect"
                    );
                    for _ in 0..2 {
                        let frame = tokio::time::timeout(Duration::from_secs(2), stream.next())
                            .await
                            .unwrap()
                            .unwrap()
                            .unwrap();
                        handle_inbound(frame.to_text().unwrap(), &mut state, &ctx, &mut sink).await;
                    }
                    let new_epoch = ctx.status_tx.borrow().turn_epoch.unwrap();
                    assert!(new_epoch > old_epoch);
                    handle_inbound(
                        &turn_completion("turn-a", "interrupted").to_string(),
                        &mut state,
                        &ctx,
                        &mut sink,
                    )
                    .await;
                    assert_eq!(ctx.status_tx.borrow().turn_epoch, Some(new_epoch));
                    assert_eq!(state.active_turn_id.as_deref(), Some("turn-b"));
                } else {
                    assert!(!state.turn_starting);
                    assert_eq!(
                        state.pending_inputs.front().unwrap().0,
                        "older queued input"
                    );
                }
                sink.close().await.unwrap();
                let starts = server.await.unwrap();
                assert_eq!(
                    starts,
                    if input_stage.is_some() {
                        vec!["older queued input"]
                    } else {
                        Vec::<&str>::new()
                    }
                );
            }
        }
    }

    #[test]
    fn reconnect_input_admission_survives_failed_handshake_attempts() {
        let (ctx, _commands, _signals) = test_ctx();
        let mut state = CodexState::new(ctx.agent_id.clone(), "th".into());
        state.auth_hold = true;
        let mut control = EstablishControl::new(&ctx);
        control.input_received = true;
        control
            .state
            .pending_inputs
            .push_back(("retry".into(), None, None));
        control.reset_deadline(&ctx);
        control.reset_deadline(&ctx);
        reconcile_established_commands(&mut state, &mut control);
        assert!(!state.auth_hold);
        assert_eq!(state.pending_inputs.front().unwrap().0, "retry");
        state.auth_hold = true;
        reconcile_established_commands(&mut state, &mut control);
        assert!(
            state.auth_hold,
            "transferring existing queues retains the hold"
        );
    }

    #[tokio::test]
    async fn reconnect_idle_resume_applies_queued_cancellations_before_dispatch() {
        let (mut ctx, commands, mut signals) = test_ctx();
        let incarnation = uuid::Uuid::new_v4();
        ctx.status_tx
            .send_modify(|record| record.spawn_incarnation_id = Some(incarnation));
        let mut state = CodexState::new(ctx.agent_id.clone(), "th".into());
        state.active_turn_id = Some("old-turn".into());
        for (text, id) in [("stale", "stale-id"), ("keep", "keep-id")] {
            state
                .pending_inputs
                .push_back((text.into(), None, Some(id.into())));
            ctx.push_pending_delivery(Some(id.into()));
        }

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let reconnect_commands = commands.clone();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
            ws.close(None).await.unwrap();
            drop(ws);

            let (stream, _) = listener.accept().await.unwrap();
            let ws = tokio_tungstenite::accept_async(stream).await.unwrap();
            let (mut tx, mut rx) = ws.split();
            let mut starts = Vec::new();
            while let Some(Ok(Message::Text(text))) = rx.next().await {
                let frame: Value = serde_json::from_str(&text).unwrap();
                match frame["method"].as_str() {
                    Some("initialize") => {
                        tx.send(Message::Text(
                            json!({
                                "id": frame["id"], "result": {}
                            })
                            .to_string()
                            .into(),
                        ))
                        .await
                        .unwrap();
                    }
                    Some("thread/resume") => {
                        assert_eq!(frame["params"]["threadId"], "th");
                        // These commands are accepted while establish_session owns the socket.
                        reconnect_commands
                            .send(SupervisorMsg::CancelQueuedInput {
                                delivery_attempt_id: "stale-id".into(),
                                spawn_incarnation_id: incarnation,
                            })
                            .unwrap();
                        reconnect_commands
                            .send(SupervisorMsg::Input {
                                text: "buffered stale".into(),
                                triggering_event_id: None,
                                delivery_attempt_id: Some("buffered-id".into()),
                            })
                            .unwrap();
                        reconnect_commands
                            .send(SupervisorMsg::CancelQueuedInput {
                                delivery_attempt_id: "buffered-id".into(),
                                spawn_incarnation_id: incarnation,
                            })
                            .unwrap();
                        tx.send(Message::Text(
                            json!({
                                "id": frame["id"], "result": {"thread": {
                                    "id": "th", "status": {"type": "idle"},
                                    "turns": [{"id": "old-turn", "status": "completed"}]
                                }}
                            })
                            .to_string()
                            .into(),
                        ))
                        .await
                        .unwrap();
                    }
                    Some("turn/start") => starts.push(
                        frame["params"]["input"][0]["text"]
                            .as_str()
                            .unwrap()
                            .to_string(),
                    ),
                    _ => {}
                }
            }
            starts
        });
        let (ws, _) = tokio_tungstenite::connect_async(format!("ws://{addr}"))
            .await
            .unwrap();
        let (mut sink, mut stream) = ws.split();
        assert_eq!(
            run_session(&mut sink, &mut stream, &mut state, &mut ctx).await,
            LoopExit::TransportLost
        );
        assert_eq!(state.pending_inputs.len(), 2);
        drop((sink, stream));

        let (ws, _) = tokio_tungstenite::connect_async(format!("ws://{addr}"))
            .await
            .unwrap();
        let (mut sink, mut stream) = ws.split();
        let resumed =
            establish_session(&mut sink, &mut stream, &mut ctx, "/tmp", Some("th"), false)
                .await
                .unwrap();
        assert!(resumed.active_turn_id.is_none());
        state.active_turn_id = resumed.active_turn_id;
        state.turn_starting = false;
        state.compact_starting = false;
        state.pending_requests.clear();

        drain_pending_turn(&mut sink, &mut state, &mut ctx)
            .await
            .unwrap();
        assert!(state.buffered_commands.is_empty());
        assert!(state.pending_inputs.is_empty());
        assert_eq!(state.in_flight_delivery_id.as_deref(), Some("keep-id"));
        assert_eq!(ctx.status_tx.borrow().pending_delivery_ids, vec!["keep-id"]);
        assert_eq!(
            ctx.status_tx.borrow().delivery_dispositions,
            vec![
                DeliveryDispositionEntry {
                    id: "stale-id".into(),
                    disposition: DeliveryDisposition::Dropped
                },
                DeliveryDispositionEntry {
                    id: "buffered-id".into(),
                    disposition: DeliveryDisposition::Dropped
                },
            ]
        );
        let mut dropped = Vec::new();
        let mut sent = Vec::new();
        while let Ok(signal) = signals.try_recv() {
            match signal {
                Signal::InputDeliveryDropped {
                    delivery_attempt_ids,
                    spawn_incarnation_id,
                    ..
                } => {
                    assert_eq!(spawn_incarnation_id, Some(incarnation));
                    dropped.extend(delivery_attempt_ids);
                }
                Signal::InputSent { text, .. } => sent.push(text),
                Signal::AgentStateChanged {
                    started_delivery_id: Some(id),
                    ..
                } => {
                    assert_ne!(id, "stale-id");
                    assert_ne!(id, "buffered-id");
                }
                _ => {}
            }
        }
        assert_eq!(dropped, vec!["stale-id", "buffered-id"]);
        assert_eq!(sent, vec!["keep"]);
        sink.close().await.unwrap();
        assert_eq!(server.await.unwrap(), vec!["keep"]);
    }

    #[tokio::test]
    async fn reconnect_retained_send_cannot_overtake_an_older_held_input() {
        let (mut ctx, commands, mut signals) = test_ctx();
        let mut state = CodexState::new(ctx.agent_id.clone(), "th".into());
        state.pending_inputs.push_back(("older".into(), None, None));
        commands
            .send(SupervisorMsg::Input {
                text: "newer".into(),
                triggering_event_id: None,
                delivery_attempt_id: None,
            })
            .unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
            let frame = ws.next().await.unwrap().unwrap();
            let frame: Value = serde_json::from_str(frame.to_text().unwrap()).unwrap();
            assert_eq!(frame["method"], "turn/start");
            ws.close(None).await.unwrap();
            frame["params"]["input"][0]["text"]
                .as_str()
                .unwrap()
                .to_string()
        });
        let (ws, _) = tokio_tungstenite::connect_async(format!("ws://{addr}"))
            .await
            .unwrap();
        let (mut sink, mut stream) = ws.split();
        drain_pending_turn(&mut sink, &mut state, &mut ctx)
            .await
            .unwrap();
        assert!(!state.turn_starting);
        assert_eq!(state.pending_inputs.front().unwrap().0, "older");
        assert_eq!(
            run_session(&mut sink, &mut stream, &mut state, &mut ctx).await,
            LoopExit::TransportLost
        );
        assert_eq!(server.await.unwrap(), "older");
        assert_eq!(state.pending_inputs.len(), 1);
        assert_eq!(state.pending_inputs.front().unwrap().0, "newer");
        assert!(signals.try_recv().is_ok_and(|signal| matches!(
            signal, Signal::InputSent { text, .. } if text == "older"
        )));
    }

    /// D5: a WS close returns `TransportLost` (outer loop reconnects), not
    /// `Shutdown`. The command sender is kept alive so the cmd channel is open.
    #[tokio::test]
    async fn ws_close_returns_transport_lost() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let ws = tokio_tungstenite::accept_async(stream).await.unwrap();
            // Close immediately.
            let (mut tx, _rx) = ws.split();
            let _ = tx.close().await;
        });
        let (ws_stream, _) = tokio_tungstenite::connect_async(format!("ws://{addr}"))
            .await
            .unwrap();
        let (mut ws_tx, mut ws_rx) = ws_stream.split();

        let (mut ctx, _cmd_tx, _rx) = test_ctx();
        let mut state = CodexState::new(ctx.agent_id.clone(), "th".into());

        let exit = run_session(&mut ws_tx, &mut ws_rx, &mut state, &mut ctx).await;
        assert_eq!(exit, LoopExit::TransportLost);
    }

    /// D3: cumulative usage drives `TokenUsage`, while only the last request's
    /// input occupies the current context window. Identical updates are deduped
    /// / throttled within the 10 s window.
    #[tokio::test]
    async fn token_usage_throttled_and_context_deduped() {
        let (ctx, _tx, mut rx) = test_ctx();
        let mut sink = idle_ws_sink().await;
        let mut state = CodexState::new(ctx.agent_id.clone(), "th".into());

        let frame = json!({
            "method": "thread/tokenUsage/updated",
            "params": { "tokenUsage": {
                "total": {
                    "inputTokens": 3_500_000,
                    "cachedInputTokens": 3_100_000,
                    "outputTokens": 9_500,
                    "totalTokens": 3_509_500
                },
                "last": { "inputTokens": 120_000, "outputTokens": 500, "totalTokens": 120_500 },
                "modelContextWindow": 200_000
            } }
        })
        .to_string();
        handle_inbound(&frame, &mut state, &ctx, &mut sink).await;
        handle_inbound(&frame, &mut state, &ctx, &mut sink).await;

        let sigs = drain_signals(&mut rx);
        let ctx_len = sigs
            .iter()
            .filter(|s| matches!(s, Signal::ContextLength { .. }))
            .count();
        let tok = sigs
            .iter()
            .filter(|s| matches!(s, Signal::TokenUsage { .. }))
            .count();
        assert_eq!(ctx_len, 1, "ContextLength must be deduped");
        assert_eq!(tok, 1, "TokenUsage must be throttled");
        assert!(sigs.iter().any(|signal| matches!(
            signal,
            Signal::ContextLength {
                tokens_used: 120_000,
                tokens_max: 200_000,
                ..
            }
        )));
        assert!(sigs.iter().any(|signal| matches!(
            signal,
            Signal::TokenUsage {
                usage: TokenUsage {
                    // 3_500_000 prompt tokens minus the 3_100_000 cached share.
                    input_tokens: 400_000,
                    output_tokens: 9_500,
                    cache_read_input_tokens: 3_100_000,
                    ..
                },
                ..
            }
        )));
    }

    /// D4: a `RateLimitsRead` response is mapped to `CodexUsageReport`.
    #[tokio::test]
    async fn rate_limits_read_response_emits_usage() {
        let (ctx, _tx, mut rx) = test_ctx();
        let mut sink = idle_ws_sink().await;
        let mut state = CodexState::new(ctx.agent_id.clone(), "th".into());
        state
            .pending_requests
            .insert("rl-1".into(), ReqKind::RateLimitsRead);

        let frame = json!({
            "id": "rl-1",
            "result": { "rateLimits": {
                "primary": {
                    "usedPercent": 33,
                    "windowDurationMins": 300,
                    "resetsAt": 1_800_000_000i64
                },
                "secondary": {
                    "usedPercent": 10,
                    "windowDurationMins": 10_080,
                    "resetsAt": 1_800_000_000i64
                }
            } }
        })
        .to_string();
        handle_inbound(&frame, &mut state, &ctx, &mut sink).await;

        match drain_signals(&mut rx)
            .into_iter()
            .find(|s| matches!(s, Signal::CodexUsageReport { .. }))
        {
            Some(Signal::CodexUsageReport {
                primary, secondary, ..
            }) => {
                let primary = primary.expect("primary rate-limit window");
                assert_eq!(primary.utilization_pct, 33);
                assert_eq!(primary.window_duration_mins, Some(300));
                assert_eq!(primary.resets_at.unwrap().timestamp(), 1_800_000_000);

                let secondary = secondary.expect("secondary rate-limit window");
                assert_eq!(secondary.utilization_pct, 10);
                assert_eq!(secondary.window_duration_mins, Some(10_080));
                assert_eq!(secondary.resets_at.unwrap().timestamp(), 1_800_000_000);
            }
            other => panic!("expected CodexUsageReport, got {other:?}"),
        }
    }

    /// Codex pushes `account/rateLimits/updated` repeatedly during a turn, and
    /// recomputes `resetsAt` every time, so identical usage arrives with a
    /// reset drifting by seconds. Only a change anyone can see should reach the
    /// control plane, from either emit site.
    #[tokio::test]
    async fn repeated_rate_limit_updates_emit_once_per_change() {
        let (ctx, _tx, mut rx) = test_ctx();
        let mut sink = idle_ws_sink().await;
        let mut state = CodexState::new(ctx.agent_id.clone(), "th".into());

        // 1_800_000_000 and +7s are the same minute; +60s is the next one.
        let notification = |used: i64, resets_at: i64| {
            json!({
                "method": "account/rateLimits/updated",
                "params": { "rateLimits": {
                    "primary": {
                        "usedPercent": used,
                        "windowDurationMins": 300,
                        "resetsAt": resets_at
                    },
                    "secondary": {
                        "usedPercent": 10,
                        "windowDurationMins": 10_080,
                        "resetsAt": resets_at
                    }
                } }
            })
            .to_string()
        };
        let usage_pcts = |rx: &mut broadcast::Receiver<Signal>| {
            drain_signals(rx)
                .into_iter()
                .filter_map(|s| match s {
                    Signal::CodexUsageReport { primary, .. } => {
                        Some(primary.expect("primary window").utilization_pct)
                    }
                    _ => None,
                })
                .collect::<Vec<_>>()
        };

        let frame = notification(33, 1_800_000_000);
        handle_inbound(&frame, &mut state, &ctx, &mut sink).await;
        assert_eq!(usage_pcts(&mut rx), vec![33], "first report always emits");

        let frame = notification(33, 1_800_000_007);
        handle_inbound(&frame, &mut state, &ctx, &mut sink).await;
        let frame = notification(33, 1_800_000_000);
        handle_inbound(&frame, &mut state, &ctx, &mut sink).await;
        assert!(
            usage_pcts(&mut rx).is_empty(),
            "same percentage with a reset drifting inside the minute is suppressed"
        );

        // The `RateLimitsRead` response path shares the dedupe.
        state
            .pending_requests
            .insert("rl-1".into(), ReqKind::RateLimitsRead);
        let read_response = json!({
            "id": "rl-1",
            "result": { "rateLimits": {
                "primary": {
                    "usedPercent": 33,
                    "windowDurationMins": 300,
                    "resetsAt": 1_800_000_003i64
                },
                "secondary": {
                    "usedPercent": 10,
                    "windowDurationMins": 10_080,
                    "resetsAt": 1_800_000_003i64
                }
            } }
        })
        .to_string();
        handle_inbound(&read_response, &mut state, &ctx, &mut sink).await;
        assert!(
            usage_pcts(&mut rx).is_empty(),
            "an unchanged rateLimits/read response is suppressed too"
        );

        let frame = notification(34, 1_800_000_000);
        handle_inbound(&frame, &mut state, &ctx, &mut sink).await;
        assert_eq!(usage_pcts(&mut rx), vec![34], "a changed percentage emits");

        let frame = notification(34, 1_800_000_060);
        handle_inbound(&frame, &mut state, &ctx, &mut sink).await;
        assert_eq!(
            usage_pcts(&mut rx),
            vec![34],
            "a reset crossing into the next minute emits"
        );
    }

    /// A report that never made it to disk never reached the control plane, so
    /// the dedupe key must not be committed: the next provider push carrying
    /// the same numbers has to retry, or `runtimes.lastUsage` stays stale until
    /// the percentage or the reset minute moves.
    #[tokio::test]
    async fn a_failed_usage_emission_does_not_commit_the_dedupe_key() {
        let mut ctx = test_ctx().0;
        let mut sink = idle_ws_sink().await;
        let mut state = CodexState::new(ctx.agent_id.clone(), "th".into());

        let work = tempfile::tempdir().unwrap();
        let codex_home = tempfile::tempdir().unwrap();
        let engine = crate::engine::RuntimeEngine::new();
        let store = std::sync::Arc::new(
            crate::ws_client::DurableSignalStore::open_with_codex_home(
                work.path(),
                "01TEST00000000000000000000",
                codex_home.path().to_path_buf(),
            )
            .await
            .unwrap(),
        );
        engine.install_durable_signal_store(store).await.unwrap();
        ctx.signal_tx = engine.signal_sender();
        let mut rx = ctx.signal_tx.subscribe();

        // Pull the outbox out from under the store: persistence now fails, and
        // `SignalSender::send` reports that instead of broadcasting.
        std::fs::remove_dir_all(work.path()).unwrap();

        let frame = json!({
            "method": "account/rateLimits/updated",
            "params": { "rateLimits": {
                "primary": { "usedPercent": 33, "windowDurationMins": 300, "resetsAt": 1_800_000_000i64 }
            } }
        })
        .to_string();
        handle_inbound(&frame, &mut state, &ctx, &mut sink).await;

        assert!(
            !drain_signals(&mut rx)
                .iter()
                .any(|s| matches!(s, Signal::CodexUsageReport { .. })),
            "a report that failed to persist must not be observed"
        );
        assert!(
            state.last_usage_key.is_none(),
            "the key stays uncommitted so the next report retries"
        );
    }

    /// `turn/started` is an idempotent confirm: it must not overwrite an
    /// `active_turn_id` already set by the response, but still clears
    /// `turn_starting`.
    #[tokio::test]
    async fn turn_started_confirms_only_the_exact_active_turn() {
        for incoming in ["turn-1", "turn-2"] {
            let (ctx, _tx, _rx) = test_ctx();
            let mut sink = idle_ws_sink().await;
            let mut state = CodexState::new(ctx.agent_id.clone(), "th".into());
            state.active_turn_id = Some("turn-1".into());
            state.turn_starting = true;
            let frame =
                json!({ "method": "turn/started", "params": { "turn": { "id": incoming } } })
                    .to_string();
            handle_inbound(&frame, &mut state, &ctx, &mut sink).await;
            assert_eq!(state.active_turn_id.as_deref(), Some("turn-1"));
            assert_eq!(state.turn_starting, incoming != "turn-1");
        }
    }

    /// A failed `turn/completed` transitions to `Errored` and clears the turn.
    #[tokio::test]
    async fn completed_failed_turn_emits_errored() {
        let (ctx, _tx, mut rx) = test_ctx();
        let mut sink = idle_ws_sink().await;
        let mut state = CodexState::new(ctx.agent_id.clone(), "th".into());
        state.active_turn_id = Some("turn-1".into());

        let frame = json!({
            "method": "turn/completed",
            "params": { "turn": {
                "id": "turn-1",
                "status": "failed",
                "error": { "message": "nope", "codexErrorInfo": "unauthorized" }
            } }
        })
        .to_string();
        handle_inbound(&frame, &mut state, &ctx, &mut sink).await;

        assert_eq!(state.active_turn_id, None);
        let errored = drain_signals(&mut rx).into_iter().any(|s| {
            matches!(
                s,
                Signal::AgentStateChanged {
                    new_state: AgentState::Errored(_),
                    ..
                }
            )
        });
        assert!(errored, "failed turn must emit Errored");
    }

    /// Subagent capture: `spawnAgent` records the prompt, a completed `wait`
    /// emits one `SubagentMessage`, and a repeat `wait` is deduped.
    #[tokio::test]
    async fn subagent_capture_emits_and_dedupes() {
        let (ctx, _tx, mut rx) = test_ctx();
        let mut state = CodexState::new(ctx.agent_id.clone(), "th".into());

        let spawn = json!({
            "type": "collabAgentToolCall",
            "tool": "spawnAgent",
            "prompt": "do x",
            "receiverThreadIds": ["sub-1"]
        });
        capture_codex_subagent_item(&mut state, &ctx, &spawn).await;
        assert!(drain_signals(&mut rx).is_empty(), "spawn emits nothing");

        let wait = json!({
            "type": "collabAgentToolCall",
            "tool": "wait",
            "agentsStates": { "sub-1": { "status": "completed", "message": "done y" } }
        });
        capture_codex_subagent_item(&mut state, &ctx, &wait).await;
        match drain_signals(&mut rx).into_iter().next() {
            Some(Signal::SubagentMessage {
                subagent_id,
                prompt,
                response,
                ..
            }) => {
                assert_eq!(subagent_id, "sub-1");
                assert_eq!(prompt.as_deref(), Some("do x"));
                assert_eq!(response.as_deref(), Some("done y"));
            }
            other => panic!("expected SubagentMessage, got {other:?}"),
        }

        capture_codex_subagent_item(&mut state, &ctx, &wait).await;
        assert!(
            drain_signals(&mut rx).is_empty(),
            "repeat wait must be deduped"
        );

        let duplicate = json!({ "type": "agentMessage", "id": "m-child", "text": "done y" });
        emit_agent_message_item(&mut state, &ctx, &duplicate).await;
        assert!(
            drain_signals(&mut rx).is_empty(),
            "child final response must not be re-attributed to the parent"
        );
    }

    /// Regression: a finished tool used to stay on screen through the long
    /// `reasoning` item that follows it, because `item/completed` emitted no
    /// state. The elapsed counter beside the label made that stale label read
    /// as "this edit has been running for four minutes".
    #[tokio::test]
    async fn completed_tool_clears_its_activity_before_reasoning() {
        let (ctx, _tx, mut rx) = test_ctx();
        let mut sink = idle_ws_sink().await;
        let mut state = CodexState::new(ctx.agent_id.clone(), "th".into());

        let tool = json!({ "type": "commandExecution", "id": "c1", "command": "cargo build" });
        handle_inbound(
            &json!({ "method": "item/started", "params": { "item": tool } }).to_string(),
            &mut state,
            &ctx,
            &mut sink,
        )
        .await;
        handle_inbound(
            &json!({ "method": "item/completed", "params": { "item": tool } }).to_string(),
            &mut state,
            &ctx,
            &mut sink,
        )
        .await;
        let reasoning = json!({ "type": "reasoning", "id": "r1" });
        handle_inbound(
            &json!({ "method": "item/started", "params": { "item": reasoning } }).to_string(),
            &mut state,
            &ctx,
            &mut sink,
        )
        .await;
        handle_inbound(
            &json!({ "method": "item/completed", "params": { "item": reasoning } }).to_string(),
            &mut state,
            &ctx,
            &mut sink,
        )
        .await;

        assert_eq!(
            working_activities(&mut rx),
            vec![
                Some(WorkingActivity::ToolCall("Building · cargo build".into())),
                None,
            ],
            "the tool must retract its own label, and reasoning must add none"
        );
        assert!(state.active_activities.is_empty());
    }

    #[tokio::test]
    async fn completing_the_newer_item_restores_the_older_one() {
        let (ctx, _tx, mut rx) = test_ctx();
        let mut sink = idle_ws_sink().await;
        let mut state = CodexState::new(ctx.agent_id.clone(), "th".into());

        let outer = json!({ "type": "mcpToolCall", "id": "m1", "tool": "get_task" });
        let inner = json!({ "type": "fileChange", "id": "f1" });
        for item in [&outer, &inner] {
            handle_inbound(
                &json!({ "method": "item/started", "params": { "item": item } }).to_string(),
                &mut state,
                &ctx,
                &mut sink,
            )
            .await;
        }
        handle_inbound(
            &json!({ "method": "item/completed", "params": { "item": inner } }).to_string(),
            &mut state,
            &ctx,
            &mut sink,
        )
        .await;

        assert_eq!(
            working_activities(&mut rx),
            vec![
                Some(WorkingActivity::McpToolCall("get_task".into())),
                Some(WorkingActivity::ToolCall("Editing · files".into())),
                Some(WorkingActivity::McpToolCall("get_task".into())),
            ],
            "the still-open MCP call must come back, not a blank label"
        );
    }

    #[tokio::test]
    async fn completing_the_older_item_says_nothing() {
        let (ctx, _tx, mut rx) = test_ctx();
        let mut sink = idle_ws_sink().await;
        let mut state = CodexState::new(ctx.agent_id.clone(), "th".into());

        let older = json!({ "type": "mcpToolCall", "id": "m1", "tool": "get_task" });
        let newer = json!({ "type": "fileChange", "id": "f1" });
        for item in [&older, &newer] {
            handle_inbound(
                &json!({ "method": "item/started", "params": { "item": item } }).to_string(),
                &mut state,
                &ctx,
                &mut sink,
            )
            .await;
        }
        handle_inbound(
            &json!({ "method": "item/completed", "params": { "item": older } }).to_string(),
            &mut state,
            &ctx,
            &mut sink,
        )
        .await;

        assert_eq!(
            working_activities(&mut rx),
            vec![
                Some(WorkingActivity::McpToolCall("get_task".into())),
                Some(WorkingActivity::ToolCall("Editing · files".into())),
            ],
            "the file change is still running and still on screen, so its \
             completion-of-a-sibling must not re-announce it and restart its timer"
        );
        assert_eq!(
            state
                .active_activities
                .iter()
                .map(|(id, _)| id.as_str())
                .collect::<Vec<_>>(),
            vec!["f1"],
        );
    }

    #[tokio::test]
    async fn turn_completion_drops_activities_left_open() {
        let (ctx, _tx, mut rx) = test_ctx();
        let mut sink = idle_ws_sink().await;
        let mut state = CodexState::new(ctx.agent_id.clone(), "th".into());

        let tool = json!({ "type": "commandExecution", "id": "c1", "command": "ls" });
        handle_inbound(
            &json!({ "method": "item/started", "params": { "item": tool } }).to_string(),
            &mut state,
            &ctx,
            &mut sink,
        )
        .await;
        handle_inbound(
            &json!({ "method": "turn/completed", "params": { "turn": { "id": "t1", "status": "completed", "items": [] } } })
                .to_string(),
            &mut state,
            &ctx,
            &mut sink,
        )
        .await;

        let _ = drain_signals(&mut rx);
        assert!(
            state.active_activities.is_empty(),
            "an orphaned activity must not survive into the next turn"
        );
    }

    const OPEN_ITEMS_WARNING: &str = "codex turn ended with items still open";
    const UNOBSERVED_ON_RECONNECT: &str = "codex turn retired on reconnect with items unobserved";
    const DROPPED_COMPLETION: &str = "codex dropped item completion for an inactive turn";

    #[derive(Debug, Clone)]
    struct CapturedEvent {
        level: tracing::Level,
        message: String,
        fields: HashMap<String, String>,
    }

    /// Records every tracing event emitted on the installing thread, so tests
    /// assert on the log lines an operator actually reads.
    #[derive(Clone, Default)]
    struct EventCapture(Arc<std::sync::Mutex<Vec<CapturedEvent>>>);

    impl<S: tracing::Subscriber> tracing_subscriber::Layer<S> for EventCapture {
        fn on_event(
            &self,
            event: &tracing::Event<'_>,
            _: tracing_subscriber::layer::Context<'_, S>,
        ) {
            struct Fields<'a>(&'a mut HashMap<String, String>);
            impl tracing::field::Visit for Fields<'_> {
                fn record_str(&mut self, field: &tracing::field::Field, value: &str) {
                    self.0.insert(field.name().to_string(), value.to_string());
                }
                fn record_debug(
                    &mut self,
                    field: &tracing::field::Field,
                    value: &dyn std::fmt::Debug,
                ) {
                    self.0
                        .insert(field.name().to_string(), format!("{value:?}"));
                }
            }
            let mut fields = HashMap::new();
            event.record(&mut Fields(&mut fields));
            let message = fields.remove("message").unwrap_or_default();
            self.0.lock().unwrap().push(CapturedEvent {
                level: *event.metadata().level(),
                message,
                fields,
            });
        }
    }

    impl EventCapture {
        fn install(&self) -> tracing::subscriber::DefaultGuard {
            use tracing_subscriber::prelude::*;
            crate::telemetry::capture::retain_multi_dispatcher_interest();
            tracing::subscriber::set_default(tracing_subscriber::registry().with(self.clone()))
        }

        fn named(&self, message: &str) -> Vec<CapturedEvent> {
            self.0
                .lock()
                .unwrap()
                .iter()
                .filter(|event| event.message == message)
                .cloned()
                .collect()
        }
    }

    async fn feed_frame(
        ctx: &HttpProtocolCtx,
        state: &mut CodexState,
        sink: &mut WsSink,
        frame: Value,
    ) {
        handle_inbound(&frame.to_string(), state, ctx, sink).await;
    }

    fn turn_started(turn: &str) -> Value {
        json!({ "method": "turn/started", "params": { "threadId": "th",
            "turn": { "id": turn, "status": "inProgress", "items": [] } } })
    }

    fn item_frame(method: &str, turn: &str, item: Value) -> Value {
        json!({ "method": method, "params": { "threadId": "th", "turnId": turn, "item": item } })
    }

    fn message_delta(turn: &str, item_id: &str, delta: &str) -> Value {
        json!({ "method": "item/agentMessage/delta", "params": { "threadId": "th",
            "turnId": turn, "itemId": item_id, "delta": delta } })
    }

    /// The app-server's terminal frame: a summary of the last agent message, or
    /// nothing loaded at all.
    fn turn_ended(turn: &str, status: &str, items: Vec<Value>) -> Value {
        let view = if items.is_empty() {
            "notLoaded"
        } else {
            "summary"
        };
        json!({ "method": "turn/completed", "params": { "threadId": "th",
            "turn": { "id": turn, "status": status, "items": items, "itemsView": view } } })
    }

    /// `(response_id, text)` of every finalized agent message.
    fn agent_messages(signals: &[Signal]) -> Vec<(u64, String)> {
        signals
            .iter()
            .filter_map(|signal| match signal {
                Signal::AgentMessage {
                    response_id, text, ..
                } => Some((*response_id, text.clone())),
                _ => None,
            })
            .collect()
    }

    fn delta_response_id(signals: &[Signal], text: &str) -> u64 {
        signals
            .iter()
            .find_map(|signal| match signal {
                Signal::AgentResponseDelta {
                    response_id, delta, ..
                } if delta == text => Some(*response_id),
                _ => None,
            })
            .unwrap_or_else(|| panic!("no delta {text:?} in {signals:?}"))
    }

    fn assert_no_open_tracking(state: &CodexState) {
        assert!(state.active_items.is_empty(), "{:?}", state.active_items);
        assert!(
            state.active_activities.is_empty(),
            "{:?}",
            state.active_activities
        );
        assert!(
            state.item_to_response_id.is_empty(),
            "{:?}",
            state.item_to_response_id
        );
    }

    /// An interrupted turn that announced a tool call the CLI never ran is
    /// reported once, and the next turn's report covers only its own items:
    /// a summary-only agent message (started, streamed, never completed on its
    /// own) counts as finalized by the turn payload.
    #[tokio::test]
    async fn interrupted_turn_reports_open_items_once() {
        let capture = EventCapture::default();
        let _guard = capture.install();
        let (ctx, _tx, mut rx) = test_ctx();
        let mut sink = idle_ws_sink().await;
        let mut state = CodexState::new(ctx.agent_id.clone(), "th".into());

        let read = json!({ "type": "mcpToolCall", "id": "x", "server": "unc", "tool": "read" });
        feed_frame(&ctx, &mut state, &mut sink, turn_started("a")).await;
        feed_frame(
            &ctx,
            &mut state,
            &mut sink,
            item_frame("item/started", "a", read),
        )
        .await;
        feed_frame(
            &ctx,
            &mut state,
            &mut sink,
            turn_ended("a", "interrupted", vec![]),
        )
        .await;

        let warnings = capture.named(OPEN_ITEMS_WARNING);
        assert_eq!(warnings.len(), 1, "{warnings:?}");
        assert_eq!(warnings[0].level, tracing::Level::WARN);
        assert_eq!(warnings[0].fields["turn_id"], "a");
        assert_eq!(warnings[0].fields["turn_status"], "interrupted");
        assert_eq!(warnings[0].fields["orphan_count"], "1");
        assert_eq!(warnings[0].fields["orphans"], "mcpToolCall:read");
        assert_no_open_tracking(&state);
        let _ = drain_signals(&mut rx);

        let ls = json!({ "type": "commandExecution", "id": "y", "command": "ls" });
        let summary = json!({ "type": "agentMessage", "id": "s", "text": "" });
        feed_frame(&ctx, &mut state, &mut sink, turn_started("b")).await;
        feed_frame(
            &ctx,
            &mut state,
            &mut sink,
            item_frame("item/started", "b", ls.clone()),
        )
        .await;
        feed_frame(
            &ctx,
            &mut state,
            &mut sink,
            item_frame("item/completed", "b", ls),
        )
        .await;
        feed_frame(
            &ctx,
            &mut state,
            &mut sink,
            item_frame("item/started", "b", summary),
        )
        .await;
        feed_frame(&ctx, &mut state, &mut sink, message_delta("b", "s", "done")).await;
        let final_summary = json!({ "type": "agentMessage", "id": "s", "text": "done" });
        feed_frame(
            &ctx,
            &mut state,
            &mut sink,
            turn_ended("b", "completed", vec![final_summary]),
        )
        .await;

        assert_eq!(
            capture.named(OPEN_ITEMS_WARNING).len(),
            1,
            "turn b closed all its items"
        );
        let signals = drain_signals(&mut rx);
        assert_eq!(
            agent_messages(&signals),
            vec![(delta_response_id(&signals, "done"), "done".to_string())]
        );
        assert_no_open_tracking(&state);
    }

    /// Each turn reports only the items it left open; a clean turn after two
    /// leaky ones reports nothing.
    #[tokio::test]
    async fn open_items_are_reported_by_the_turn_that_left_them() {
        let capture = EventCapture::default();
        let _guard = capture.install();
        let (ctx, _tx, mut rx) = test_ctx();
        let mut sink = idle_ws_sink().await;
        let mut state = CodexState::new(ctx.agent_id.clone(), "th".into());
        let message =
            |id: &str, text: &str| json!({ "type": "agentMessage", "id": id, "text": text });

        // Turn 1: a message cut short by a steer, then the answer, finalized
        // only through the turn summary.
        feed_frame(&ctx, &mut state, &mut sink, turn_started("t1")).await;
        feed_frame(
            &ctx,
            &mut state,
            &mut sink,
            item_frame("item/started", "t1", message("m1", "")),
        )
        .await;
        feed_frame(
            &ctx,
            &mut state,
            &mut sink,
            message_delta("t1", "m1", "cut short"),
        )
        .await;
        feed_frame(
            &ctx,
            &mut state,
            &mut sink,
            item_frame("item/started", "t1", message("m2", "")),
        )
        .await;
        feed_frame(
            &ctx,
            &mut state,
            &mut sink,
            message_delta("t1", "m2", "first"),
        )
        .await;
        feed_frame(
            &ctx,
            &mut state,
            &mut sink,
            turn_ended("t1", "completed", vec![message("m2", "first")]),
        )
        .await;

        // Turn 2: a reasoning item that never completes.
        let reasoning = json!({ "type": "reasoning", "id": "r", "summary": [], "content": [] });
        feed_frame(&ctx, &mut state, &mut sink, turn_started("t2")).await;
        feed_frame(
            &ctx,
            &mut state,
            &mut sink,
            item_frame("item/started", "t2", reasoning),
        )
        .await;
        feed_frame(
            &ctx,
            &mut state,
            &mut sink,
            item_frame("item/started", "t2", message("m3", "")),
        )
        .await;
        feed_frame(
            &ctx,
            &mut state,
            &mut sink,
            message_delta("t2", "m3", "second"),
        )
        .await;
        feed_frame(
            &ctx,
            &mut state,
            &mut sink,
            item_frame("item/completed", "t2", message("m3", "second")),
        )
        .await;
        feed_frame(
            &ctx,
            &mut state,
            &mut sink,
            turn_ended("t2", "completed", vec![message("m3", "second")]),
        )
        .await;

        // Turn 3: everything completes.
        let ls = json!({ "type": "commandExecution", "id": "c", "command": "ls" });
        feed_frame(&ctx, &mut state, &mut sink, turn_started("t3")).await;
        feed_frame(
            &ctx,
            &mut state,
            &mut sink,
            item_frame("item/started", "t3", ls.clone()),
        )
        .await;
        feed_frame(
            &ctx,
            &mut state,
            &mut sink,
            item_frame("item/completed", "t3", ls),
        )
        .await;
        feed_frame(
            &ctx,
            &mut state,
            &mut sink,
            item_frame("item/started", "t3", message("m4", "")),
        )
        .await;
        feed_frame(
            &ctx,
            &mut state,
            &mut sink,
            message_delta("t3", "m4", "third"),
        )
        .await;
        feed_frame(
            &ctx,
            &mut state,
            &mut sink,
            item_frame("item/completed", "t3", message("m4", "third")),
        )
        .await;
        feed_frame(
            &ctx,
            &mut state,
            &mut sink,
            turn_ended("t3", "completed", vec![message("m4", "third")]),
        )
        .await;

        let reported: Vec<(String, String)> = capture
            .named(OPEN_ITEMS_WARNING)
            .into_iter()
            .map(|event| {
                (
                    event.fields["turn_id"].clone(),
                    event.fields["orphans"].clone(),
                )
            })
            .collect();
        assert_eq!(
            reported,
            vec![
                ("t1".to_string(), "agentMessage".to_string()),
                ("t2".to_string(), "reasoning".to_string()),
            ]
        );
        let signals = drain_signals(&mut rx);
        assert_eq!(
            agent_messages(&signals),
            vec![
                (delta_response_id(&signals, "first"), "first".to_string()),
                (delta_response_id(&signals, "second"), "second".to_string()),
                (delta_response_id(&signals, "third"), "third".to_string()),
            ]
        );
        assert_no_open_tracking(&state);
    }

    /// The CLI can finish a command after its turn ended. The completion is
    /// dropped without touching the adapter's turn state, before and after the
    /// next turn opens, and leaves a debug trace naming the item.
    #[tokio::test]
    async fn late_command_completion_is_dropped_and_logged() {
        let capture = EventCapture::default();
        let _guard = capture.install();
        let (ctx, _tx, mut rx) = test_ctx();
        let mut sink = idle_ws_sink().await;
        let mut state = CodexState::new(ctx.agent_id.clone(), "th".into());
        let command = json!({ "type": "commandExecution", "id": "c", "command": "sleep 60" });

        feed_frame(&ctx, &mut state, &mut sink, turn_started("a")).await;
        feed_frame(
            &ctx,
            &mut state,
            &mut sink,
            item_frame("item/started", "a", command.clone()),
        )
        .await;
        feed_frame(
            &ctx,
            &mut state,
            &mut sink,
            turn_ended("a", "completed", vec![]),
        )
        .await;
        assert_eq!(capture.named(OPEN_ITEMS_WARNING).len(), 1);
        let _ = drain_signals(&mut rx);

        let mut finished = command;
        finished["exitCode"] = json!(0);
        finished["status"] = json!("completed");
        let late = item_frame("item/completed", "a", finished);
        let snapshot = |state: &CodexState, ctx: &HttpProtocolCtx| {
            format!(
                "{:?} {:?} {:?} {:?} {:?}",
                state.active_turn_id,
                state.active_activities,
                state.active_items,
                ctx.status_tx.borrow().turn_epoch,
                state.wait_tracker,
            )
        };

        let before = snapshot(&state, &ctx);
        feed_frame(&ctx, &mut state, &mut sink, late.clone()).await;
        assert_eq!(snapshot(&state, &ctx), before);
        assert!(drain_signals(&mut rx).is_empty());

        let ls = json!({ "type": "commandExecution", "id": "y", "command": "ls" });
        feed_frame(&ctx, &mut state, &mut sink, turn_started("b")).await;
        feed_frame(
            &ctx,
            &mut state,
            &mut sink,
            item_frame("item/started", "b", ls),
        )
        .await;
        // A repeat-wait episode for b that any processed tool completion would
        // excuse, so a late frame leaking into normal handling would erase it.
        let finished_child = json!({ "type": "collabAgentToolCall", "id": "w", "tool": "wait",
            "agentsStates": { "sub-1": { "status": "completed", "message": "done" } } });
        let turn_b = IssuingTurn {
            thread_id: "th".into(),
            turn_id: "b".into(),
        };
        state
            .wait_tracker
            .observe_collab_item(Some(&turn_b), &finished_child);
        assert_eq!(state.wait_tracker.episode_count(), 1);
        let _ = drain_signals(&mut rx);
        let before = snapshot(&state, &ctx);
        feed_frame(&ctx, &mut state, &mut sink, late).await;
        assert_eq!(snapshot(&state, &ctx), before);
        assert_eq!(state.wait_tracker.episode_count(), 1);
        assert!(drain_signals(&mut rx).is_empty());

        let dropped = capture.named(DROPPED_COMPLETION);
        assert_eq!(dropped.len(), 2, "{dropped:?}");
        for event in dropped {
            assert_eq!(event.level, tracing::Level::DEBUG);
            assert_eq!(event.fields["item_id"], "c");
            assert_eq!(event.fields["item"], "commandExecution");
            assert_eq!(event.fields["turn_id"], "a");
        }
    }

    /// Agent-message text completed after its turn ended never reaches the
    /// transcript, so the drop is a warning.
    #[tokio::test]
    async fn late_agent_message_completion_warns() {
        let capture = EventCapture::default();
        let _guard = capture.install();
        let (ctx, _tx, mut rx) = test_ctx();
        let mut sink = idle_ws_sink().await;
        let mut state = CodexState::new(ctx.agent_id.clone(), "th".into());

        let message = json!({ "type": "agentMessage", "id": "m", "text": "" });
        feed_frame(&ctx, &mut state, &mut sink, turn_started("a")).await;
        feed_frame(
            &ctx,
            &mut state,
            &mut sink,
            item_frame("item/started", "a", message),
        )
        .await;
        feed_frame(
            &ctx,
            &mut state,
            &mut sink,
            turn_ended("a", "interrupted", vec![]),
        )
        .await;
        let _ = drain_signals(&mut rx);

        let late = json!({ "type": "agentMessage", "id": "m", "text": "late answer" });
        feed_frame(
            &ctx,
            &mut state,
            &mut sink,
            item_frame("item/completed", "a", late),
        )
        .await;

        assert!(agent_messages(&drain_signals(&mut rx)).is_empty());
        let dropped = capture.named(DROPPED_COMPLETION);
        assert_eq!(dropped.len(), 1, "{dropped:?}");
        assert_eq!(dropped[0].level, tracing::Level::WARN);
        assert_eq!(dropped[0].fields["item_id"], "m");
        assert_eq!(dropped[0].fields["item"], "agentMessage");
    }

    /// A turn retired on reconnect missed the frames sent while the socket was
    /// down, so its open items are unobserved: no warning, no replayed output,
    /// and nothing left to resurface in a later turn.
    #[tokio::test]
    async fn reconnect_retires_open_items_as_unobserved() {
        for resumed_turn in [None, Some("b")] {
            let capture = EventCapture::default();
            let _guard = capture.install();
            let (ctx, _tx, mut rx) = test_ctx();
            let mut sink = idle_ws_sink().await;
            let mut state = CodexState::new(ctx.agent_id.clone(), "th".into());

            let message = json!({ "type": "agentMessage", "id": "m", "text": "" });
            let read = json!({ "type": "mcpToolCall", "id": "t", "server": "unc", "tool": "read" });
            feed_frame(&ctx, &mut state, &mut sink, turn_started("a")).await;
            feed_frame(
                &ctx,
                &mut state,
                &mut sink,
                item_frame("item/started", "a", message),
            )
            .await;
            feed_frame(
                &ctx,
                &mut state,
                &mut sink,
                message_delta("a", "m", "partial"),
            )
            .await;
            feed_frame(
                &ctx,
                &mut state,
                &mut sink,
                item_frame("item/started", "a", read),
            )
            .await;
            let _ = drain_signals(&mut rx);

            reconcile_resumed_turn(&mut state, &ctx, resumed_turn.map(str::to_string));

            assert!(agent_messages(&drain_signals(&mut rx)).is_empty());
            assert!(capture.named(OPEN_ITEMS_WARNING).is_empty());
            let unobserved = capture.named(UNOBSERVED_ON_RECONNECT);
            assert_eq!(unobserved.len(), 1, "{resumed_turn:?}: {unobserved:?}");
            assert_eq!(unobserved[0].level, tracing::Level::INFO);
            assert_eq!(unobserved[0].fields["turn_id"], "a");
            assert_eq!(unobserved[0].fields["orphan_count"], "2");
            assert_eq!(
                unobserved[0].fields["orphans"],
                "agentMessage,mcpToolCall:read"
            );
            assert_no_open_tracking(&state);
        }
    }

    /// Reconnecting into the same running turn keeps its open items: a
    /// completion sent after the reconnect still closes one, and a message
    /// finalizes under the response id its streamed deltas used.
    #[tokio::test]
    async fn reconnect_into_the_same_turn_keeps_open_items() {
        let capture = EventCapture::default();
        let _guard = capture.install();
        let (ctx, _tx, mut rx) = test_ctx();
        let mut sink = idle_ws_sink().await;
        let mut state = CodexState::new(ctx.agent_id.clone(), "th".into());

        let read = json!({ "type": "mcpToolCall", "id": "t", "server": "unc", "tool": "read" });
        let message = json!({ "type": "agentMessage", "id": "m", "text": "" });
        feed_frame(&ctx, &mut state, &mut sink, turn_started("a")).await;
        feed_frame(
            &ctx,
            &mut state,
            &mut sink,
            item_frame("item/started", "a", read),
        )
        .await;
        feed_frame(
            &ctx,
            &mut state,
            &mut sink,
            item_frame("item/started", "a", message),
        )
        .await;
        feed_frame(
            &ctx,
            &mut state,
            &mut sink,
            message_delta("a", "m", "partial"),
        )
        .await;

        reconcile_resumed_turn(&mut state, &ctx, Some("a".to_string()));

        assert_eq!(state.active_items.len(), 2);
        assert_eq!(state.active_activities.len(), 1);
        assert!(capture.named(UNOBSERVED_ON_RECONNECT).is_empty());
        assert!(capture.named(OPEN_ITEMS_WARNING).is_empty());

        let finished = json!({ "type": "agentMessage", "id": "m", "text": "partial answer" });
        feed_frame(
            &ctx,
            &mut state,
            &mut sink,
            item_frame("item/completed", "a", finished),
        )
        .await;
        let signals = drain_signals(&mut rx);
        assert_eq!(
            agent_messages(&signals),
            vec![(
                delta_response_id(&signals, "partial"),
                "partial answer".to_string()
            )]
        );
        assert_eq!(state.active_items.len(), 1);
    }

    #[tokio::test]
    async fn collaboration_frames_emit_subagent_before_terminal_idle() {
        let (ctx, _tx, mut rx) = test_ctx();
        let mut sink = idle_ws_sink().await;
        let mut state = CodexState::new(ctx.agent_id.clone(), "th".into());

        for item in [
            json!({ "type": "collabAgentToolCall", "id": "spawn", "tool": "spawnAgent", "prompt": "review", "receiverThreadIds": ["sub-1"] }),
            json!({ "type": "collabAgentToolCall", "id": "wait", "tool": "wait", "agentsStates": { "sub-1": { "status": "completed", "message": "clean" } } }),
        ] {
            let started =
                json!({ "method": "item/started", "params": { "item": item } }).to_string();
            handle_inbound(&started, &mut state, &ctx, &mut sink).await;
            let completed =
                json!({ "method": "item/completed", "params": { "item": item } }).to_string();
            handle_inbound(&completed, &mut state, &ctx, &mut sink).await;
        }

        let before_terminal = drain_signals(&mut rx);
        assert!(before_terminal
            .iter()
            .any(|s| matches!(s, Signal::SubagentMessage { .. })));
        assert!(!before_terminal.iter().any(|s| matches!(
            s,
            Signal::AgentStateChanged {
                new_state: AgentState::Idle,
                ..
            }
        )));

        let terminal = json!({ "method": "turn/completed", "params": { "turn": { "id": "t1", "status": "completed", "items": [] } } }).to_string();
        handle_inbound(&terminal, &mut state, &ctx, &mut sink).await;
        assert!(drain_signals(&mut rx).iter().any(|s| matches!(
            s,
            Signal::AgentStateChanged {
                new_state: AgentState::Idle,
                ..
            }
        )));
    }

    /// A running subagent must never flip the PARENT to `Idle`.
    ///
    /// The parent is blocked in `wait_agent` for the whole child turn, but the
    /// child's `turn/completed` arrives on the same socket — and, taken as the
    /// parent's own, ended the parent's turn. In `planning` that false idle wakes
    /// the plan-validation safety net, which re-nudges. One recorded turn saw
    /// four `submit_plan` calls, seven nudges, the extras landing in the same
    /// second as an idle. `turn/started` was equally damaging in the other
    /// direction, clearing the parent's activity to a bare `Working(None)` and
    /// dropping the subagent from the UI.
    #[tokio::test]
    async fn child_turn_never_idles_the_parent() {
        let (ctx, _tx, mut rx) = test_ctx();
        let mut sink = idle_ws_sink().await;
        let mut state = CodexState::new(ctx.agent_id.clone(), "parent-thread".into());
        let child = "child-thread";

        // Parent's own frame: the subagent legitimately becomes its activity.
        handle_inbound(
            &json!({ "method": "item/started", "params": { "threadId": "parent-thread", "item": {
                "type": "subAgentActivity", "id": "call_1",
                "agentThreadId": child, "agentPath": "/root/plan_validation", "kind": "started",
            }}})
            .to_string(),
            &mut state,
            &ctx,
            &mut sink,
        )
        .await;
        drain_signals(&mut rx);

        // Everything the child emits over its lifetime, in order.
        for frame in [
            json!({ "method": "turn/started", "params": { "threadId": child, "turn": { "id": "ct-1" } }}),
            json!({ "method": "item/started", "params": { "threadId": child, "item": {
                "type": "commandExecution", "id": "c1", "command": "rg pattern" }}}),
            json!({ "method": "item/completed", "params": { "threadId": child, "item": {
                "type": "commandExecution", "id": "c1", "command": "rg pattern" }}}),
            json!({ "method": "item/agentMessage/delta", "params": { "threadId": child,
                "itemId": "m1", "delta": "partial child text" }}),
            json!({ "method": "thread/tokenUsage/updated", "params": { "threadId": child,
                "tokenUsage": { "total": { "inputTokens": 9_000, "outputTokens": 900 },
                                "modelContextWindow": 200_000 } }}),
            json!({ "method": "item/completed", "params": { "threadId": child, "item": {
                "type": "agentMessage", "id": "m1", "text": "PASS" }}}),
            json!({ "method": "turn/completed", "params": { "threadId": child, "turn": {
                "id": "ct-1", "status": "completed", "items": [] }}}),
        ] {
            handle_inbound(&frame.to_string(), &mut state, &ctx, &mut sink).await;
        }

        let signals = drain_signals(&mut rx);
        assert!(
            !signals
                .iter()
                .any(|s| matches!(s, Signal::AgentStateChanged { .. })),
            "child frames moved the parent's state: {signals:?}"
        );
        // The child's streaming text and usage belong to the child, not the parent.
        assert!(
            !signals
                .iter()
                .any(|s| matches!(s, Signal::AgentResponseDelta { .. })),
            "child delta leaked into the parent transcript: {signals:?}"
        );
        assert!(
            !signals
                .iter()
                .any(|s| matches!(s, Signal::TokenUsage { .. } | Signal::ContextLength { .. })),
            "child usage was billed to the parent: {signals:?}"
        );
        // The one thing it SHOULD produce.
        assert_eq!(
            signals
                .iter()
                .filter(|s| matches!(s, Signal::SubagentMessage { .. }))
                .count(),
            1
        );

        // The parent's own turn still ends normally afterwards.
        handle_inbound(
            &json!({ "method": "turn/completed", "params": { "threadId": "parent-thread",
                "turn": { "id": "pt-1", "status": "completed", "items": [] }}})
            .to_string(),
            &mut state,
            &ctx,
            &mut sink,
        )
        .await;
        assert!(drain_signals(&mut rx).iter().any(|s| matches!(
            s,
            Signal::AgentStateChanged {
                new_state: AgentState::Idle,
                ..
            }
        )));
    }

    /// Frames as `codex app-server` 0.146 actually emits them for the
    /// `spawn_agent` / `wait_agent` / `followup_task` tools: the parent's stream
    /// carries only `subAgentActivity` (no result), while the child's own
    /// A tool-only turn completes with a textless `agentMessage` item. Sending
    /// it draws a blank chat bubble, and — because the control plane discards
    /// deltas superseded by a finalized `AgentMessage` on the same response id
    /// — it would also swallow whatever the turn did stream.
    #[tokio::test]
    async fn textless_agent_message_item_is_not_reported() {
        let (ctx, _tx, mut rx) = test_ctx();
        let mut state = CodexState::new(ctx.agent_id.clone(), "t1".into());

        let empty = json!({ "type": "agentMessage", "id": "msg-tools", "text": "" });
        emit_agent_message_item(&mut state, &ctx, &empty).await;
        assert!(
            !drain_signals(&mut rx)
                .iter()
                .any(|s| matches!(s, Signal::AgentMessage { .. })),
            "a textless item must not become an AgentMessage"
        );

        // An item with no `text` field at all is the same turn shape.
        let missing = json!({ "type": "agentMessage", "id": "msg-tools-2" });
        emit_agent_message_item(&mut state, &ctx, &missing).await;
        assert!(
            !drain_signals(&mut rx)
                .iter()
                .any(|s| matches!(s, Signal::AgentMessage { .. })),
            "an item without `text` must not become an AgentMessage"
        );

        // A turn that does say something still reports.
        let real = json!({ "type": "agentMessage", "id": "msg-real", "text": "done" });
        emit_agent_message_item(&mut state, &ctx, &real).await;
        assert!(
            drain_signals(&mut rx)
                .iter()
                .any(|s| matches!(s, Signal::AgentMessage { text, .. } if text == "done")),
            "a turn with text must still report"
        );
    }

    /// `threadId`-tagged frames carry the answer. In a rollout captured via
    /// `thread/read`, this flow contains no `collabAgentToolCall` to key on.
    #[tokio::test]
    async fn spawned_subagent_reports_each_round() {
        let (ctx, _tx, mut rx) = test_ctx();
        let mut sink = idle_ws_sink().await;
        let mut state = CodexState::new(ctx.agent_id.clone(), "parent-thread".into());
        let child = "019fe098-b2b5-74b2-af71-31488d26d787";

        let round = |kind: &str, turn: &str, answer: &str| {
            let activity = json!({
                "method": "item/started",
                "params": { "threadId": "parent-thread", "item": {
                    "type": "subAgentActivity",
                    "id": format!("call_{turn}"),
                    "agentThreadId": child,
                    "agentPath": "/root/plan_validation",
                    "kind": kind,
                }}
            })
            .to_string();
            let message = json!({
                "method": "item/completed",
                "params": { "threadId": child, "item": {
                    "type": "agentMessage", "id": format!("msg_{turn}"), "text": answer,
                }}
            })
            .to_string();
            let completed = json!({
                "method": "turn/completed",
                "params": { "threadId": child, "turn": {
                    "id": turn, "status": "completed", "items": [],
                }}
            })
            .to_string();
            (activity, message, completed)
        };

        for (index, (kind, turn, answer)) in [
            ("started", "child-turn-1", "PASS: plan is sound"),
            ("interacted", "child-turn-2", "PASS: revision still sound"),
        ]
        .into_iter()
        .enumerate()
        {
            let (activity, message, completed) = round(kind, turn, answer);
            // The parent's own `subAgentActivity` legitimately shows the child
            // as the parent's current activity; drain it so what follows is
            // purely what the CHILD's frames produced.
            handle_inbound(&activity, &mut state, &ctx, &mut sink).await;
            drain_signals(&mut rx);
            for frame in [&message, &completed] {
                handle_inbound(frame, &mut state, &ctx, &mut sink).await;
            }
            let signals = drain_signals(&mut rx);
            match signals
                .iter()
                .find(|s| matches!(s, Signal::SubagentMessage { .. }))
            {
                Some(Signal::SubagentMessage {
                    subagent_id,
                    response,
                    description,
                    ..
                }) => {
                    assert_eq!(subagent_id, child);
                    assert_eq!(response.as_deref(), Some(answer));
                    assert_eq!(description, answer);
                }
                _ => panic!("round {index} produced no SubagentMessage: {signals:?}"),
            }
            // The child's own frames must never move the parent.
            assert!(
                !signals
                    .iter()
                    .any(|s| matches!(s, Signal::AgentStateChanged { .. })),
                "round {index} let a child frame drive parent state"
            );
            assert!(
                !signals
                    .iter()
                    .any(|s| matches!(s, Signal::AgentMessage { .. })),
                "round {index} attributed the child's answer to the parent"
            );
        }

        // A replayed terminal frame for a turn already reported stays silent.
        let (_, _, completed) = round("interacted", "child-turn-2", "PASS: revision still sound");
        handle_inbound(&completed, &mut state, &ctx, &mut sink).await;
        assert!(
            drain_signals(&mut rx).is_empty(),
            "replayed child turn must be deduped"
        );

        // The parent echoing the child's text must not double-report it.
        let echo =
            json!({ "type": "agentMessage", "id": "parent-echo", "text": "PASS: plan is sound" });
        emit_agent_message_item(&mut state, &ctx, &echo).await;
        assert!(
            drain_signals(&mut rx).is_empty(),
            "child answer must not be re-attributed to the parent"
        );
    }

    /// The query a subagent was given, and the guarantee it is never mistaken
    /// for the subagent's own answer.
    ///
    /// Frame shapes below are verbatim from a live `spawn_agent` round-trip
    /// (Codex 0.146.0) captured through the TRACE frame log: the child's own
    /// thread carries the prompt as an ordinary `userMessage` and the answer as
    /// an `agentMessage` in the `final_answer` phase.
    ///
    /// The parent here emits `subAgentActivity` and NO `collabAgentToolCall` —
    /// the shape recorded in production, where the prompt was always missing.
    /// `collabAgentToolCall.prompt` is the only other plaintext copy, so a build
    /// that omits that item leaves the child's own `userMessage` as the sole
    /// source; a live test on a build that does emit it cannot tell the two
    /// paths apart, which is exactly why this case is pinned here.
    #[tokio::test]
    async fn subagent_prompt_comes_from_the_child_user_message() {
        let (ctx, _tx, mut rx) = test_ctx();
        let mut sink = idle_ws_sink().await;
        let mut state = CodexState::new(ctx.agent_id.clone(), "parent-thread".into());
        let child = "019fe19a-e7e7-72b0-b5b8-6bc6f4208563";
        let query = "PINEAPPLE-QUERY: reply with the single word BANANA and nothing else.";

        let activity = json!({
            "method": "item/started",
            "params": { "threadId": "parent-thread", "item": {
                "type": "subAgentActivity",
                "id": "call_1",
                "agentThreadId": child,
                "agentPath": "/root/plan_validation",
                "kind": "started",
            }}
        })
        .to_string();
        let prompt_frame = json!({
            "method": "item/completed",
            "params": { "threadId": child, "item": {
                "type": "userMessage",
                "id": "019fe19a-f2e6-7d61-a40f-795f5b21ef7e",
                "clientId": null,
                "content": [{ "type": "text", "text": query, "text_elements": [] }],
            }}
        })
        .to_string();
        let answer = json!({
            "method": "item/completed",
            "params": { "threadId": child, "item": {
                "type": "agentMessage",
                "id": "msg_answer",
                "text": "BANANA",
                "phase": "final_answer",
                "memoryCitation": null,
            }}
        })
        .to_string();
        let completed = json!({
            "method": "turn/completed",
            "params": { "threadId": child, "turn": {
                "id": "child-turn-1", "status": "completed", "items": [],
            }}
        })
        .to_string();

        handle_inbound(&activity, &mut state, &ctx, &mut sink).await;
        drain_signals(&mut rx);
        for frame in [&prompt_frame, &answer, &completed] {
            handle_inbound(frame, &mut state, &ctx, &mut sink).await;
        }
        let signals = drain_signals(&mut rx);
        match signals
            .iter()
            .find(|s| matches!(s, Signal::SubagentMessage { .. }))
        {
            Some(Signal::SubagentMessage {
                prompt, response, ..
            }) => {
                assert_eq!(prompt.as_deref(), Some(query));
                assert_eq!(response.as_deref(), Some("BANANA"));
            }
            _ => panic!("no SubagentMessage: {signals:?}"),
        }

        // A child that is asked but never reaches a final answer must report
        // NOTHING as its response. `commentary` is mid-turn narration; crediting
        // it would satisfy the validation gates with a review that never landed,
        // and would name the subagent after its own thinking-aloud.
        let child2 = "019fe19a-0000-0000-0000-000000000002";
        let frames: Vec<String> = [&activity, &prompt_frame, &completed]
            .iter()
            .map(|f| {
                f.replace(child, child2)
                    .replace("child-turn-1", "child-turn-2")
            })
            .collect();
        let narration = json!({
            "method": "item/completed",
            "params": { "threadId": child2, "item": {
                "type": "agentMessage",
                "id": "msg_narration",
                "text": "Reading the plan first.",
                "phase": "commentary",
                "memoryCitation": null,
            }}
        })
        .to_string();
        for frame in [&frames[0], &frames[1], &narration, &frames[2]] {
            handle_inbound(frame, &mut state, &ctx, &mut sink).await;
        }
        let signals = drain_signals(&mut rx);
        match signals
            .iter()
            .find(|s| matches!(s, Signal::SubagentMessage { .. }))
        {
            Some(Signal::SubagentMessage {
                prompt,
                response,
                description,
                ..
            }) => {
                assert_eq!(prompt.as_deref(), Some(query));
                assert_eq!(response.as_deref(), None);
                assert_eq!(description, "/root/plan_validation");
            }
            _ => panic!("no SubagentMessage for the answerless child: {signals:?}"),
        }
    }

    /// A child reported from its own frames must not ALSO be reported by the
    /// `collabAgentToolCall` fallback when a build emits both surfaces.
    #[tokio::test]
    async fn child_thread_report_suppresses_collab_fallback() {
        let (ctx, _tx, mut rx) = test_ctx();
        let mut sink = idle_ws_sink().await;
        let mut state = CodexState::new(ctx.agent_id.clone(), "parent-thread".into());

        for frame in [
            json!({ "method": "item/completed", "params": { "threadId": "sub-1", "item": {
                "type": "agentMessage", "id": "m1", "text": "clean" }}}),
            json!({ "method": "turn/completed", "params": { "threadId": "sub-1", "turn": {
                "id": "ct-1", "status": "completed", "items": [] }}}),
        ] {
            handle_inbound(&frame.to_string(), &mut state, &ctx, &mut sink).await;
        }
        assert_eq!(
            drain_signals(&mut rx)
                .iter()
                .filter(|s| matches!(s, Signal::SubagentMessage { .. }))
                .count(),
            1
        );

        let wait = json!({
            "type": "collabAgentToolCall", "id": "wait-1", "tool": "wait",
            "agentsStates": { "sub-1": { "status": "completed", "message": "clean" } }
        });
        capture_codex_subagent_item(&mut state, &ctx, &wait).await;
        assert!(
            drain_signals(&mut rx).is_empty(),
            "collab fallback must not double-report a child already seen"
        );
    }

    /// Two distinct `wait` items on the same child each report — `followup_task`
    /// re-waits a live subagent, and every round needs its own evidence.
    #[tokio::test]
    async fn collab_wait_reports_once_per_wait_item() {
        let (ctx, _tx, mut rx) = test_ctx();
        let mut state = CodexState::new(ctx.agent_id.clone(), "th".into());

        for (item_id, message) in [("wait-1", "first"), ("wait-2", "second")] {
            let wait = json!({
                "type": "collabAgentToolCall", "id": item_id, "tool": "wait",
                "agentsStates": { "sub-1": { "status": "completed", "message": message } }
            });
            capture_codex_subagent_item(&mut state, &ctx, &wait).await;
            match drain_signals(&mut rx).into_iter().next() {
                Some(Signal::SubagentMessage { response, .. }) => {
                    assert_eq!(response.as_deref(), Some(message));
                }
                other => panic!("expected SubagentMessage for {item_id}, got {other:?}"),
            }
            // Replaying the same item (item/completed + turn/completed) is deduped.
            capture_codex_subagent_item(&mut state, &ctx, &wait).await;
            assert!(drain_signals(&mut rx).is_empty(), "{item_id} not deduped");
        }
    }

    /// An agentMessage present in both `item/completed` and the `turn/completed`
    /// item reconciliation is emitted only once.
    #[tokio::test]
    async fn agent_message_deduped_across_item_and_turn_completed() {
        let (ctx, _tx, mut rx) = test_ctx();
        let mut sink = idle_ws_sink().await;
        let mut state = CodexState::new(ctx.agent_id.clone(), "th".into());
        state.active_turn_id = Some("t1".into());

        let item_completed = json!({
            "method": "item/completed",
            "params": { "item": { "type": "agentMessage", "id": "m1", "text": "hello" } }
        })
        .to_string();
        handle_inbound(&item_completed, &mut state, &ctx, &mut sink).await;

        let turn_completed = json!({
            "method": "turn/completed",
            "params": { "turn": {
                "id": "t1",
                "status": "completed",
                "items": [{ "type": "agentMessage", "id": "m1", "text": "hello" }]
            } }
        })
        .to_string();
        handle_inbound(&turn_completed, &mut state, &ctx, &mut sink).await;

        let msgs = drain_signals(&mut rx)
            .into_iter()
            .filter(|s| matches!(s, Signal::AgentMessage { text, .. } if text == "hello"))
            .count();
        assert_eq!(msgs, 1, "agentMessage must be emitted exactly once");
    }

    #[tokio::test]
    async fn shared_startup_barrier_holds_input_and_steering_then_drains() {
        use super::super::mcp_readiness::ToolsServed;
        let (mut ctx, _cmd, mut signals) = test_ctx();
        let (tx, rx) = watch::channel(ToolsServed::default());
        ctx.mcp_readiness = Some(StartupBarrier::new(rx, Instant::now()));
        let mut state = CodexState::new(ctx.agent_id.clone(), "th".into());
        state.mcp = ctx.mcp_readiness.clone();
        state
            .pending_inputs
            .push_back(("held".into(), None, Some("delivery".into())));
        ctx.push_pending_delivery(Some("delivery".into()));
        let (mut sink, recorded) = recording_ws_sink().await;
        drain_pending_turn(&mut sink, &mut state, &mut ctx)
            .await
            .unwrap();
        assert_eq!(state.pending_inputs.len(), 1);
        assert!(!can_start_input_turn(&state));
        state.active_turn_id = Some("active".into());
        assert!(!can_steer_input(&state));
        state.active_turn_id = None;
        emit_state(&ctx, AgentState::Idle).await;
        assert!(drain_signals(&mut signals).is_empty());
        tx.send_replace(ToolsServed {
            generation: 1,
            served: true,
        });
        service_startup_barrier(&mut state, &ctx).await.unwrap();
        drain_pending_turn(&mut sink, &mut state, &mut ctx)
            .await
            .unwrap();
        assert!(state.pending_inputs.is_empty());
        assert!(state.turn_starting);
        sink.close().await.unwrap();
        let frames = recorded.await.unwrap();
        assert_eq!(frames.len(), 1);
        assert_eq!(
            serde_json::from_str::<Value>(&frames[0]).unwrap()["method"],
            "turn/start"
        );
    }

    #[tokio::test]
    async fn shared_startup_barrier_republishes_idle_and_requires_fresh_reconnect_catalog() {
        use super::super::mcp_readiness::ToolsServed;
        let (mut ctx, _cmd, mut signals) = test_ctx();
        let (tx, rx) = watch::channel(ToolsServed::default());
        ctx.mcp_readiness = Some(StartupBarrier::new(rx, Instant::now()));
        let mut state = CodexState::new(ctx.agent_id.clone(), "th".into());
        state.mcp = ctx.mcp_readiness.clone();
        tx.send_replace(ToolsServed {
            generation: 1,
            served: true,
        });
        service_startup_barrier(&mut state, &ctx).await.unwrap();
        assert!(drain_signals(&mut signals).iter().any(|s| matches!(
            s,
            Signal::AgentStateChanged {
                new_state: AgentState::Idle,
                ..
            }
        )));
        // A healthy session has no running startup deadline.
        assert!(state
            .mcp
            .as_mut()
            .unwrap()
            .failure(Instant::now() + Duration::from_secs(1000))
            .is_none());
        ctx.mcp_readiness = state.mcp.clone();
        require_fresh_catalog(&mut ctx);
        let episode_deadline = ctx.mcp_readiness.as_ref().unwrap().deadline();
        require_fresh_catalog(&mut ctx);
        assert_eq!(
            ctx.mcp_readiness.as_ref().unwrap().deadline(),
            episode_deadline
        );
        state.mcp = ctx.mcp_readiness.clone();
        assert!(!tools_ready(&state));
        assert!(state
            .mcp
            .as_mut()
            .unwrap()
            .failure(Instant::now())
            .is_none());
        tx.send_replace(ToolsServed {
            generation: 2,
            served: false,
        });
        assert!(!tools_ready(&state));
        tx.send_replace(ToolsServed {
            generation: 2,
            served: true,
        });
        service_startup_barrier(&mut state, &ctx).await.unwrap();
        assert!(tools_ready(&state));
        require_fresh_catalog(&mut ctx);
        state.mcp = ctx.mcp_readiness.clone();
        state.mcp.as_mut().unwrap().budget = Duration::ZERO;
        assert_eq!(
            service_startup_barrier(&mut state, &ctx).await,
            Err(LoopExit::Shutdown)
        );
        let failure = ctx.protocol_failure.lock().unwrap().clone().unwrap();
        assert_eq!(failure.kind, AgentErrorKind::Network);
        assert_eq!(failure.provider_code.as_deref(), Some("mcp_unavailable"));
    }

    #[tokio::test]
    async fn shared_startup_barrier_resume_response_does_not_certify_new_generation() {
        use crate::adapter::mcp_readiness::ToolsServed;
        let (mut ctx, commands, _signals) = test_ctx();
        let (evidence, rx) = watch::channel(ToolsServed {
            generation: 1,
            served: true,
        });
        let mut barrier = StartupBarrier::new(rx, Instant::now() - Duration::from_secs(1000));
        barrier.observe(Instant::now());
        ctx.mcp_readiness = Some(barrier);
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let (resume_done, resumed) = tokio::sync::oneshot::channel();
        let (release, ready) = tokio::sync::oneshot::channel();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
            for method in ["initialize", "thread/resume"] {
                let request: Value =
                    serde_json::from_str(ws.next().await.unwrap().unwrap().to_text().unwrap())
                        .unwrap();
                assert_eq!(request["method"], method);
                let result = if method == "initialize" {
                    json!({})
                } else {
                    json!({"thread":{"id":"th","turns":[]}})
                };
                ws.send(Message::Text(
                    json!({"id":request["id"],"result":result})
                        .to_string()
                        .into(),
                ))
                .await
                .unwrap();
            }
            resume_done.send(()).unwrap();
            ready.await.unwrap();
            evidence.send_replace(ToolsServed {
                generation: 2,
                served: false,
            });
            evidence.send_replace(ToolsServed {
                generation: 2,
                served: true,
            });
            let request: Value =
                serde_json::from_str(ws.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
            assert_eq!(request["method"], "turn/start");
            commands.send(SupervisorMsg::Stop { reason: None }).unwrap();
            // Retain evidence until the protocol has dispatched its input.
            let _ = ws.next().await;
        });
        let (ws, _) = tokio_tungstenite::connect_async(format!("ws://{addr}"))
            .await
            .unwrap();
        let (mut sink, mut stream) = ws.split();
        establish_session(&mut sink, &mut stream, &mut ctx, "/tmp", Some("th"), false)
            .await
            .unwrap();
        resumed.await.unwrap();
        let mut state = CodexState::new(ctx.agent_id.clone(), "th".into());
        state.mcp = ctx.mcp_readiness.clone();
        state
            .pending_inputs
            .push_back(("held resume input".into(), None, None));
        drain_pending_turn(&mut sink, &mut state, &mut ctx)
            .await
            .unwrap();
        assert_eq!(state.pending_inputs.len(), 1);
        assert_eq!(state.mcp.as_ref().unwrap().required_generation, 2);
        assert!(state
            .mcp
            .as_mut()
            .unwrap()
            .failure(Instant::now())
            .is_none());
        release.send(()).unwrap();
        assert_eq!(
            tokio::time::timeout(
                Duration::from_secs(5),
                run_session(&mut sink, &mut stream, &mut state, &mut ctx)
            )
            .await
            .unwrap(),
            LoopExit::Shutdown
        );
        sink.close().await.unwrap();
        server.await.unwrap();
    }

    #[tokio::test]
    async fn startup_snapshot_idle_is_cleared_on_initialize_and_establishment() {
        use crate::adapter::mcp_readiness::ToolsServed;
        let (mut ctx, _commands, mut signals) = test_ctx();
        let (evidence, rx) = watch::channel(ToolsServed {
            generation: 1,
            served: true,
        });
        ctx.mcp_readiness = Some(StartupBarrier::new(rx, Instant::now()));
        let mut state = CodexState::new(ctx.agent_id.clone(), "th".into());
        state.mcp = ctx.mcp_readiness.clone();
        service_startup_barrier(&mut state, &ctx).await.unwrap();
        assert_eq!(ctx.status_tx.borrow().state, AgentState::Idle);
        evidence.send_replace(ToolsServed {
            generation: 2,
            served: false,
        });
        service_startup_barrier(&mut state, &ctx).await.unwrap();
        assert_eq!(ctx.status_tx.borrow().state, AgentState::Starting);
        evidence.send_replace(ToolsServed {
            generation: 2,
            served: true,
        });
        service_startup_barrier(&mut state, &ctx).await.unwrap();
        assert_eq!(ctx.status_tx.borrow().state, AgentState::Idle);
        require_fresh_catalog(&mut ctx);
        assert_eq!(ctx.status_tx.borrow().state, AgentState::Starting);
        state.mcp = ctx.mcp_readiness.clone();
        evidence.send_replace(ToolsServed {
            generation: 3,
            served: true,
        });
        service_startup_barrier(&mut state, &ctx).await.unwrap();
        assert_eq!(ctx.status_tx.borrow().state, AgentState::Idle);
        assert_eq!(
            drain_signals(&mut signals)
                .iter()
                .filter(|s| matches!(
                    s,
                    Signal::AgentStateChanged {
                        new_state: AgentState::Idle,
                        ..
                    }
                ))
                .count(),
            3
        );
    }

    #[tokio::test]
    async fn stalled_thread_establishment_services_commands_and_startup_deadline() {
        use crate::adapter::mcp_readiness::ToolsServed;
        for resume in [false, true] {
            for stop in [false, true] {
                let (mut ctx, commands, _signals) = test_ctx();
                let incarnation = uuid::Uuid::new_v4();
                ctx.status_tx
                    .send_modify(|r| r.spawn_incarnation_id = Some(incarnation));
                let (evidence, rx) = watch::channel(ToolsServed::default());
                ctx.mcp_readiness = Some(StartupBarrier::new(
                    rx,
                    tokio::time::Instant::now().into_std(),
                ));
                if resume {
                    ctx.resume_session_id = Some("existing".into());
                }
                let failed = ctx.protocol_failure.clone();
                let status = ctx.status_tx.clone();
                let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
                let addr = listener.local_addr().unwrap();
                ctx.base_url = format!("http://{addr}");
                let (observed, stalled) = tokio::sync::oneshot::channel();
                let server = tokio::spawn(async move {
                    let (socket, _) = listener.accept().await.unwrap();
                    let mut ws = tokio_tungstenite::accept_async(socket).await.unwrap();
                    let init: Value =
                        serde_json::from_str(ws.next().await.unwrap().unwrap().to_text().unwrap())
                            .unwrap();
                    assert_eq!(init["method"], "initialize");
                    ws.send(Message::Text(
                        json!({"id": init["id"], "result": {}}).to_string().into(),
                    ))
                    .await
                    .unwrap();
                    let thread: Value =
                        serde_json::from_str(ws.next().await.unwrap().unwrap().to_text().unwrap())
                            .unwrap();
                    assert_eq!(
                        thread["method"],
                        if resume {
                            "thread/resume"
                        } else {
                            "thread/start"
                        }
                    );
                    observed.send(()).unwrap();
                    std::future::pending::<()>().await;
                });
                let run = tokio::spawn(async move { CodexHttpProtocol.run(ctx).await });
                tokio::time::timeout(Duration::from_secs(5), stalled)
                    .await
                    .unwrap()
                    .unwrap();
                commands
                    .send(SupervisorMsg::Input {
                        text: "held".into(),
                        triggering_event_id: None,
                        delivery_attempt_id: Some("cancel-me".into()),
                    })
                    .unwrap();
                commands
                    .send(SupervisorMsg::CancelQueuedInput {
                        delivery_attempt_id: "cancel-me".into(),
                        spawn_incarnation_id: incarnation,
                    })
                    .unwrap();
                let (reply, result) = tokio::sync::oneshot::channel();
                commands
                    .send(SupervisorMsg::Interrupt {
                        expected_spawn_incarnation_id: None,
                        expected_turn_epoch: None,
                        reply,
                    })
                    .unwrap();
                assert_eq!(
                    tokio::time::timeout(Duration::from_secs(5), result)
                        .await
                        .unwrap()
                        .unwrap()
                        .unwrap(),
                    InterruptResult::NoActiveTurn
                );
                assert!(status.borrow().pending_delivery_ids.is_empty());
                assert!(status
                    .borrow()
                    .delivery_dispositions
                    .iter()
                    .any(|d| d.id == "cancel-me" && d.disposition == DeliveryDisposition::Dropped));
                if stop {
                    commands.send(SupervisorMsg::Stop { reason: None }).unwrap();
                    tokio::time::timeout(Duration::from_secs(5), run)
                        .await
                        .unwrap()
                        .unwrap();
                    assert!(failed.lock().unwrap().is_none());
                } else {
                    tokio::time::pause();
                    tokio::time::advance(Duration::from_secs(60)).await;
                    run.await.unwrap();
                    let error = failed.lock().unwrap().clone().unwrap();
                    assert_eq!(error.kind, AgentErrorKind::Network);
                    assert_eq!(error.provider_code.as_deref(), Some("mcp_unavailable"));
                    tokio::time::resume();
                }
                drop(evidence);
                server.abort();
            }
        }
    }

    #[tokio::test]
    async fn stalled_establishment_interrupts_the_existing_turn_and_preserves_held_input() {
        let (mut ctx, commands, mut signals) = test_ctx();
        let epoch = ctx.activate_top_level_turn();
        let mut control = EstablishControl::new(&ctx);
        control.state.thread_id = "th-existing".into();
        control.state.active_turn_id = Some("turn-existing".into());
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (socket, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(socket).await.unwrap();
            let request: Value =
                serde_json::from_str(ws.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
            assert_eq!(request["method"], "turn/interrupt");
            assert_eq!(request["params"]["threadId"], "th-existing");
            assert_eq!(request["params"]["turnId"], "turn-existing");
            ws.send(Message::Text(
                json!({"id":request["id"],"result":{}}).to_string().into(),
            ))
            .await
            .unwrap();
            std::future::pending::<()>().await;
        });
        let (ws, _) = tokio_tungstenite::connect_async(format!("ws://{addr}"))
            .await
            .unwrap();
        let (mut sink, mut stream) = ws.split();
        let (reply, result) = tokio::sync::oneshot::channel();
        commands
            .send(SupervisorMsg::Input {
                text: "held".into(),
                triggering_event_id: None,
                delivery_attempt_id: Some("held-id".into()),
            })
            .unwrap();
        commands
            .send(SupervisorMsg::Interrupt {
                expected_spawn_incarnation_id: None,
                expected_turn_epoch: None,
                reply,
            })
            .unwrap();
        let driver = tokio::spawn(async move {
            let result = await_establish_response(
                &mut sink,
                &mut stream,
                &mut ctx,
                "thread-response",
                None,
                Some(&mut control),
            )
            .await;
            (ctx, control, result)
        });
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(5), result)
                .await
                .unwrap()
                .unwrap()
                .unwrap(),
            InterruptResult::Applied
        );
        commands.send(SupervisorMsg::Stop { reason: None }).unwrap();
        let (ctx, control, result) = tokio::time::timeout(Duration::from_secs(5), driver)
            .await
            .unwrap()
            .unwrap();
        assert!(result.is_err());
        assert_eq!(control.state.pending_inputs.len(), 1);
        assert_eq!(ctx.status_tx.borrow().pending_delivery_ids, ["held-id"]);
        assert_eq!(ctx.status_tx.borrow().last_turn_epoch, epoch);
        assert!(ctx.status_tx.borrow().turn_epoch.is_none());
        assert!(!drain_signals(&mut signals)
            .iter()
            .any(|s| matches!(s, Signal::InputSent { .. })));
        server.abort();
    }
}
