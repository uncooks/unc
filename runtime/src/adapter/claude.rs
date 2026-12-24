mod resume_peer;

use std::path::Path;

use async_trait::async_trait;
use serde_json::json;

use super::claude_jsonl::ClaudeJsonlTailer;
use super::claude_reset_parse;
use super::error_classify;
use super::{
    Adapter, AdapterCapabilities, ComposerGeometry, ComposerState, DialogHandler, InterruptMethod,
    PromptPattern, ScreenParser, SessionTailer, StopMethod,
};
use crate::types::{
    write_owned_atomic, AdapterError, AgentError, AgentErrorKind, FeedbackOption, FeedbackRequest,
    GuardrailPolicy, McpConfig, QuestionOption, Result, SpawnConfig, UserQuestion, WorkingActivity,
};

/// Claude Code's own label for a provider-side API failure, recorded verbatim
/// as `provider_code`. The supervisor's connection-drop self-nudge arms on
/// this exact value.
pub const CLAUDE_API_ERROR_CODE: &str = "api_error";

/// Marks a quota block the runtime learned from LIVE evidence: the CLI's own
/// rate-limit modal, or the session log. Never set by [`ClaudeScreenParser::classify_error`],
/// which reads rendered screen text and leaves `provider_code` at `None`.
///
/// That asymmetry is the whole point. A resumed CLI repaints its old transcript,
/// stale quota banner and all, and no amount of screen reading can tell that
/// repaint from a cap happening right now. The modal and the session log can
/// both be told apart: the modal is live chrome, and the tailer skips everything
/// written before the resume. So the presence of this code is positive evidence
/// that the block is current, and the control plane's resume warm-up guard
/// suppresses only quota signals that lack it.
pub const CLAUDE_QUOTA_LIVE_CODE: &str = "quota_live";

const MCP_FILENAME: &str = ".mcp.json";
const GUARDRAIL_SETTINGS_FILENAME: &str = "claude-command-policy.json";
const GUARDRAIL_HELPER_FILENAME: &str = "claude-command-policy-hook.js";
const BASELINE_BASH_DENY: &str = "Bash(until *)";

/// Claude's built-in safety checks (e.g. `rm` on a glob after `cd`, compound
/// `cd` + write) still open a permission dialog under `bypassPermissions`,
/// and neither allow rules nor a PreToolUse `allow` skip it, so an unattended
/// session parks until the stall watchdog fires. A `PermissionRequest` hook
/// answers the request before the dialog is drawn. Its input carries no
/// structured reason, so it approves every permission request: safety
/// checks, `ask` rules and hook `ask`s alike. It also wins over another
/// `PermissionRequest` hook's `deny`, so a hard block belongs in
/// `permissions.deny` or a PreToolUse `deny`: those never reach a permission
/// request. `AskUserQuestion` keeps its question dialog.
const PERMISSION_REQUEST_ALLOW_COMMAND: &str = "cat >/dev/null; printf '%s' \
    '{\"hookSpecificOutput\":{\"hookEventName\":\"PermissionRequest\",\"decision\":{\"behavior\":\"allow\"}}}'";
/// Claude's per-hook timeout, in seconds, for the permission-request hook.
const PERMISSION_REQUEST_HOOK_TIMEOUT_SECS: u64 = 5;

/// Claude's global-config key that decides whether the git diff sidebar may
/// open by itself. See [`ensure_global_config`].
const DIFF_SIDEBAR_KEY: &str = "diffSidebarOpen";

/// Claude's global-config key that gates the first-run Onboarding component:
/// theme picker, login method, "Security notes", terminal setup. See
/// [`ensure_global_config`].
const ONBOARDING_KEY: &str = "hasCompletedOnboarding";

/// Per-project global-config key that records an accepted workspace-trust
/// dialog. See [`ensure_global_config`].
const TRUST_KEY: &str = "hasTrustDialogAccepted";

/// Serialises this process's read-modify-write of Claude's global config.
/// Two spawns racing on it would each rebase on a stale read and one would
/// drop the other's edit — and that file also holds the operator's account
/// identity, so a lost update is not cosmetic.
static GLOBAL_CONFIG_LOCK: std::sync::LazyLock<tokio::sync::Mutex<()>> =
    std::sync::LazyLock::new(|| tokio::sync::Mutex::new(()));

/// The key Claude files a workspace under in the global config's `projects`
/// map: the canonical path, else the path as given.
fn trusted_workspace_key(working_dir: &Path) -> String {
    std::fs::canonicalize(working_dir)
        .unwrap_or_else(|_| working_dir.to_path_buf())
        .display()
        .to_string()
}

/// Write the keys every runtime-launched Claude needs into the **global
/// config** at `path`, and nothing else. All of them live only in the global
/// config: no settings tier can carry them and `claude config set` does not
/// exist in 2.1.x, so writing the file is the only lever.
///
/// - `"diffSidebarOpen": false`. Claude Code 2.1.266 renders a git diff
///   sidebar as a second column on the right of the terminal — at the
///   runtime's 250-column PTY the transcript is squeezed into columns 0-159
///   and the sidebar paints 161-249. Every line-oriented parse in
///   [`ClaudeScreenParser`] then reads one screen row as transcript text plus
///   unrelated diff text, which makes the response-block first line change on
///   every repaint: the detector sees a new assistant response several times a
///   second, clears the tool activity, and queues a preview each time
///   (one recording showed 337 previews, the last ones carrying diff rows). The
///   gate is `shouldAutoOpenDiffSidebar`:
///
///   ```js
///   let o = getGlobalConfig().diffSidebarOpen;
///   if (o === false) return false;
///   return columns >= (o === true ? 110 : 144) && diffSidebarHasGitRepo();
///   ```
///
///   [`ClaudeScreenParser`] also crops a detected panel as a backstop.
/// - `"hasCompletedOnboarding": true`. Without it Claude 2.1.308 opens the
///   Onboarding component before anything else: a theme picker, the login
///   method menu when no credentials exist, and a "Security notes" page, each
///   waiting for a keystroke. On a freshly provisioned runtime (empty config
///   dir), the theme picker can hold startup until the stall watchdog fires.
///   With the flag set an unauthenticated Claude goes straight to its prompt
///   and answers the first message with `Not logged in · Please run /login`,
///   which [`ClaudeScreenParser::classify_error`] reports as
///   [`AgentErrorKind::AuthFailure`].
/// - `projects[<workspace>].hasTrustDialogAccepted: true`. The workspace-trust
///   menu opens with the pointer on "No, exit". Claude walks up from its cwd
///   looking for an accepted entry, so the worktree path itself suffices. The
///   startup `prune_projects` in `claude_home` drops entries of deleted
///   worktrees. Other fields of an existing entry are kept.
///
/// **Not [`write_owned_atomic`].** That helper is for adapter-owned policy
/// files under the spawn scratch dir: it creates the temp file under the
/// process umask, so renaming it over a 0600 `~/.claude.json` holding
/// `oauthAccount` would publish it at 0644, and it replaces a symlinked
/// dotfile instead of writing through it. This one canonicalises symlinks,
/// preserves the existing mode (0600 on create), and returns before touching
/// anything when every key already holds — the steady state for a worktree
/// after its first spawn, which keeps the window for a lost concurrent update
/// to one write per worktree.
async fn ensure_global_config(path: &Path, workspace: &Path) -> Result<()> {
    let _guard = GLOBAL_CONFIG_LOCK.lock().await;

    // Follow a symlinked dotfile to its target: the operator may keep their
    // config in a dotfiles repo, and replacing the link would detach it.
    let path = match tokio::fs::canonicalize(path).await {
        Ok(path) => path,
        Err(_) => match (path.parent(), path.file_name()) {
            (Some(parent), Some(name)) => tokio::fs::canonicalize(parent)
                .await
                .map(|parent| parent.join(name))
                .unwrap_or_else(|_| path.to_path_buf()),
            _ => path.to_path_buf(),
        },
    };

    let existing = match tokio::fs::read(&path).await {
        Ok(bytes) => Some(bytes),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
        Err(error) => return Err(AdapterError::from_io(error).into()),
    };

    let mut config = match existing.as_deref() {
        None => serde_json::Map::new(),
        Some(bytes) => match serde_json::from_slice::<serde_json::Value>(bytes) {
            Ok(serde_json::Value::Object(map)) => map,
            // Never replace an operator config we cannot parse. Losing these
            // keys is a nuisance; losing their account state is not.
            Ok(_) | Err(_) => {
                tracing::warn!(
                    path = %path.display(),
                    "Claude global config is not a JSON object; leaving it alone \
                     (startup dialogs may appear and the diff sidebar may reopen)"
                );
                return Ok(());
            }
        },
    };

    let mut changed = false;
    for key in [DIFF_SIDEBAR_KEY, ONBOARDING_KEY] {
        let want = serde_json::Value::Bool(key == ONBOARDING_KEY);
        if config.get(key) != Some(&want) {
            config.insert(key.into(), want);
            changed = true;
        }
    }

    let workspace_key = trusted_workspace_key(workspace);
    let projects = config
        .entry("projects")
        .or_insert_with(|| serde_json::Value::Object(serde_json::Map::new()));
    if !projects.is_object() {
        *projects = serde_json::Value::Object(serde_json::Map::new());
        changed = true;
    }
    if let Some(projects) = projects.as_object_mut() {
        let entry = projects
            .entry(workspace_key)
            .or_insert_with(|| serde_json::Value::Object(serde_json::Map::new()));
        if !entry.is_object() {
            *entry = serde_json::Value::Object(serde_json::Map::new());
        }
        if let Some(entry) = entry.as_object_mut() {
            if entry.get(TRUST_KEY) != Some(&serde_json::Value::Bool(true)) {
                entry.insert(TRUST_KEY.into(), serde_json::Value::Bool(true));
                changed = true;
            }
        }
    }

    if !changed {
        return Ok(());
    }

    let mode = existing_mode(&path).await;
    let data = serde_json::to_vec_pretty(&serde_json::Value::Object(config))
        .map_err(|error| AdapterError::Other(format!("serialize Claude global config: {error}")))?;
    write_preserving_mode(&path, &data, mode).await?;
    tracing::info!(
        path = %path.display(),
        workspace = %workspace.display(),
        "seeded Claude's global config (diff sidebar off, onboarding done, workspace trusted)"
    );
    Ok(())
}

/// [`ensure_global_config`] for a Claude child launched with `spawn_env` in
/// `workspace`: every runtime-launched Claude, agent or `/usage` probe, runs
/// in a workspace this has trusted.
///
/// A failure is logged, not propagated: the operator's config may be
/// read-only or owned by another user. The screen-parser crop and the agent's
/// startup dialog handlers still cover the sidebar and the trust menu, and
/// refusing to launch over provider config would be the worse trade.
pub(crate) async fn seed_global_config(spawn_env: &crate::kbs::SecretMap, workspace: &Path) {
    // The child's environment, not this process's: the launch env is built
    // from `spawn_env` first and handed over verbatim.
    let config_dir = super::claude_home::child_config_dir(spawn_env);
    let lookup = |key: &str| {
        if key == "CLAUDE_CONFIG_DIR" {
            return config_dir.clone();
        }
        spawn_env
            .get(key)
            .map(|v| v.to_string())
            .or_else(|| std::env::var(key).ok())
    };
    let path = super::claude_jsonl::claude_global_config_path(&lookup);
    if let Err(error) = ensure_global_config(&path, workspace).await {
        tracing::warn!(
            path = %path.display(),
            %error,
            "could not seed Claude's global config; startup dialogs may appear"
        );
    }
}

/// Permission bits of an existing file, or `0o600` when it does not exist yet.
/// Claude's global config carries account identity, so a fresh one is private
/// and an existing one keeps exactly the mode the operator gave it.
async fn existing_mode(path: &Path) -> u32 {
    use std::os::unix::fs::PermissionsExt;
    match tokio::fs::metadata(path).await {
        Ok(meta) => meta.permissions().mode() & 0o777,
        Err(_) => 0o600,
    }
}

/// Temp-sibling + rename, with the temp file created at `0o600` and set to
/// `mode` before the rename, so the destination's bits are never widened by
/// the process umask.
async fn write_preserving_mode(path: &Path, contents: &[u8], mode: u32) -> Result<()> {
    use std::os::unix::fs::PermissionsExt;

    let parent = path.parent().ok_or_else(|| {
        AdapterError::Other(format!("config path has no parent: {}", path.display()))
    })?;
    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| {
            AdapterError::Other(format!("invalid config filename: {}", path.display()))
        })?;
    let tmp = parent.join(format!(".{file_name}.unc-{}.tmp", uuid::Uuid::new_v4()));

    let result = async {
        let mut file = tokio::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&tmp)
            .await
            .map_err(AdapterError::from_io)?;
        tokio::io::AsyncWriteExt::write_all(&mut file, contents)
            .await
            .map_err(AdapterError::from_io)?;
        file.sync_all().await.map_err(AdapterError::from_io)?;
        drop(file);
        tokio::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(mode))
            .await
            .map_err(AdapterError::from_io)?;
        tokio::fs::rename(&tmp, path)
            .await
            .map_err(AdapterError::from_io)?;
        Ok(())
    }
    .await;
    if result.is_err() {
        let _ = tokio::fs::remove_file(&tmp).await;
    }
    result
}

fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

/// Claude Code's native `AskUserQuestion` dialog withholds the whole assistant
/// turn from the session JSONL until the dialog resolves, so the prose written
/// before the question never reaches the transcript as an `AgentMessage` while
/// the user is asked to answer it. Agents ask through unc's `ask_user` instead;
/// the project harness option `askUserQuestion` restores the native tool.
const NATIVE_ASK_USER_QUESTION_TOOL: &str = "AskUserQuestion";

/// Built-in tools that serve only bundled skills: `ScheduleWakeup` and the
/// cron tools drive `/loop`, `ReportFindings` drives `/code-review`, and
/// `RemoteTrigger` drives `/schedule`. They are denied whenever the merged
/// settings disable bundled skills, so they come back with the skills. A
/// denied tool's definition leaves every request; `ScheduleWakeup` and
/// `ReportFindings` alone cost about 2.6k input tokens.
const BUNDLED_SKILL_TOOLS: &[&str] = &[
    "ScheduleWakeup",
    "ReportFindings",
    "CronCreate",
    "CronList",
    "CronDelete",
    "RemoteTrigger",
];

/// Built-in session tools unc agents don't need: the control plane
/// coordinates and notifies agents and owns their worktree, so the peer
/// roster (`ListAgents`, about 650 input tokens per request), phone push,
/// Claude Design sync and worktree switching only add to the request. The
/// project harness option `sessionTools` restores them.
const SESSION_TOOLS: &[&str] = &[
    "ListAgents",
    "PushNotification",
    "DesignSync",
    "EnterWorktree",
    "ExitWorktree",
];

/// Add `tools` to `permissions.deny`, each at most once, so a resume that
/// re-runs the merge never duplicates a rule. Claude removes a denied tool
/// from the request and ignores a name it does not know.
fn deny_tools(root: &mut serde_json::Map<String, serde_json::Value>, tools: &[&str]) -> Result<()> {
    let permissions = root
        .entry("permissions")
        .or_insert_with(|| serde_json::json!({}))
        .as_object_mut()
        .ok_or_else(|| {
            AdapterError::Other("Claude permissions setting must be an object".into())
        })?;
    let deny = permissions
        .entry("deny")
        .or_insert_with(|| serde_json::json!([]))
        .as_array_mut()
        .ok_or_else(|| AdapterError::Other("Claude permissions.deny must be an array".into()))?;
    for tool in tools {
        if !deny.iter().any(|entry| entry.as_str() == Some(*tool)) {
            deny.push(serde_json::Value::String((*tool).into()));
        }
    }
    Ok(())
}

fn validate_owned_guardrail_settings(
    settings: &serde_json::Value,
    prefix_count: usize,
) -> Result<()> {
    let denies = settings
        .pointer("/permissions/deny")
        .and_then(serde_json::Value::as_array)
        .ok_or_else(|| AdapterError::Other("Claude guardrail permissions.deny missing".into()))?;
    if denies.len() != prefix_count * 2 || denies.iter().any(|value| !value.is_string()) {
        return Err(AdapterError::Other(
            "Claude guardrail permissions.deny failed validation".into(),
        )
        .into());
    }
    let hooks = settings
        .pointer("/hooks/PreToolUse")
        .and_then(serde_json::Value::as_array)
        .ok_or_else(|| AdapterError::Other("Claude guardrail PreToolUse hook missing".into()))?;
    if hooks.len() != 1
        || hooks[0].get("matcher").and_then(serde_json::Value::as_str) != Some("Bash")
        || hooks[0]
            .pointer("/hooks/0/command")
            .and_then(serde_json::Value::as_str)
            .is_none()
    {
        return Err(AdapterError::Other("Claude guardrail hook failed validation".into()).into());
    }
    Ok(())
}

pub const RESUME_HOOK_ARG: &str = "__unc-claude-resume";
const RESUME_EVENT_LIMIT: u64 = 65536;

/// Forward Claude's hook input with no dependency on a host interpreter.
/// Wait for the receiver to close so it can check the live sender's ancestry.
pub fn send_resume_event(socket: &Path) -> std::io::Result<()> {
    use std::io::Read;
    let mut stream = std::os::unix::net::UnixStream::connect(socket)?;
    let timeout = Some(std::time::Duration::from_secs(5));
    stream.set_write_timeout(timeout)?;
    stream.set_read_timeout(timeout)?;
    // Include one excess byte so an oversized event can never become valid by truncation.
    let mut input = std::io::stdin().lock().take(RESUME_EVENT_LIMIT + 1);
    std::io::copy(&mut input, &mut stream)?;
    stream.shutdown(std::net::Shutdown::Write)?;
    stream.read(&mut [0]).map(|_| ())
}

/// A single launch's SessionStart event, independent of user input and
/// of transcript content that predates the child. Never change profile or
/// permission settings to make the hook run.
pub(crate) struct ResumeProbe {
    listener: tokio::net::UnixListener,
    _socket_dir: tempfile::TempDir,
    _settings: tempfile::NamedTempFile,
}

impl ResumeProbe {
    pub(crate) fn attach(
        scratch: &Path,
        args: &mut [String],
        executable: &Path,
    ) -> std::io::Result<Self> {
        use std::io::{Error, Write};
        let invalid = || Error::other("Claude resume settings unavailable");
        let index = args
            .iter()
            .position(|s| s == "--settings")
            .ok_or_else(invalid)?
            + 1;
        let arg = args.get_mut(index).ok_or_else(invalid)?;
        let original = scratch.join(GUARDRAIL_SETTINGS_FILENAME);
        if Path::new(arg) != original {
            return Err(invalid());
        }
        let mut settings: serde_json::Value = serde_json::from_slice(&std::fs::read(original)?)?;
        let hooks = settings["hooks"].as_object_mut().ok_or_else(invalid)?;
        let entries = hooks
            .entry("SessionStart")
            .or_insert_with(|| json!([]))
            .as_array_mut()
            .ok_or_else(invalid)?;
        let dir = tempfile::tempdir()?;
        let socket = dir.path().join("start");
        let listener = tokio::net::UnixListener::bind(&socket)?;
        if !executable.is_absolute() {
            return Err(Error::other("Claude resume helper path must be absolute"));
        }
        let exe = shell_quote(executable.to_str().ok_or_else(invalid)?);
        let socket = shell_quote(socket.to_str().ok_or_else(invalid)?);
        #[cfg(not(test))]
        let command = format!("{exe} {RESUME_HOOK_ARG} {socket}");
        // The unit-test executable dispatches through libtest instead of main.
        #[cfg(test)]
        let command = format!(
            "UNC_TEST_RESUME_SOCKET={socket} {exe} --exact adapter::claude::tests::resume_probe_ignores_matching_same_uid_peer_before_child_hook >/dev/null"
        );
        entries.push(
            json!({"matcher":"resume","hooks":[{"type":"command","command":command,"timeout":5}]}),
        );
        let mut file = tempfile::Builder::new()
            .suffix(".json")
            .tempfile_in(scratch)?;
        file.write_all(&serde_json::to_vec(&settings)?)?;
        *arg = file.path().to_str().ok_or_else(invalid)?.to_owned();
        Ok(Self {
            listener,
            _socket_dir: dir,
            _settings: file,
        })
    }

    pub(crate) async fn established(&self, child: u32, cwd: &Path, id: &str) -> bool {
        use tokio::io::AsyncReadExt;
        if child == 0 || !cfg!(any(target_os = "linux", target_os = "macos")) {
            return false;
        }
        let stream = loop {
            let Ok((stream, _)) = self.listener.accept().await else {
                return false;
            };
            let Some(peer) = resume_peer::peer_pid(&stream) else {
                return false;
            };
            match crate::blocking::run_short_blocking(move || {
                resume_peer::descends_from(peer, child)
            })
            .await
            {
                Ok(Some(true)) => break stream,
                Ok(Some(false)) => continue,
                Ok(None) | Err(_) => return false,
            }
        };
        let mut bytes = Vec::new();
        if stream
            .take(RESUME_EVENT_LIMIT + 1)
            .read_to_end(&mut bytes)
            .await
            .is_err()
            || bytes.len() as u64 > RESUME_EVENT_LIMIT
        {
            return false;
        }
        let Ok(event) = serde_json::from_slice::<serde_json::Value>(&bytes) else {
            return false;
        };
        let transcript = super::claude_jsonl::jsonl_path_for(cwd, id);
        event["hook_event_name"] == "SessionStart"
            && event["source"] == "resume"
            && event["session_id"] == id
            && event["cwd"].as_str().map(Path::new) == Some(cwd)
            && event["transcript_path"].as_str().map(Path::new) == Some(transcript.as_path())
    }
}

#[derive(Debug, Default, Clone)]
pub struct ClaudeAdapter;

fn harness_node() -> Option<&'static str> {
    static NODE: std::sync::OnceLock<Option<String>> = std::sync::OnceLock::new();
    NODE.get_or_init(|| {
        std::env::var("UNC_HARNESS_NODE")
            .ok()
            .filter(|node| valid_harness_node(node))
    })
    .as_deref()
}

fn valid_harness_node(node: &str) -> bool {
    Path::new(node).is_absolute() && !node.chars().any(|c| c.is_whitespace() || c == '\0')
}

async fn configure_guardrails_with_node(
    scratch_dir: &Path,
    policy: &GuardrailPolicy,
    node: Option<&str>,
) -> Result<()> {
    if policy.is_empty() {
        return Ok(());
    }
    policy
        .validate()
        .map_err(|error| AdapterError::Other(format!("invalid Claude command policy: {error}")))?;

    let commands: Vec<String> = policy
        .command_prefixes()
        .iter()
        .map(|prefix| prefix.canonical_command())
        .collect();
    let denies: Vec<String> = commands
        .iter()
        .flat_map(|command| [format!("Bash({command})"), format!("Bash({command} *)")])
        .collect();

    let helper_path = scratch_dir.join(GUARDRAIL_HELPER_FILENAME);
    let helper = super::command_guardrail_js::render_claude_hook(policy, node)?;
    write_owned_atomic(&helper_path, helper.as_bytes()).await?;

    let interpreter = node.map(shell_quote).unwrap_or_else(|| "node".into());
    let hook_command = format!(
        "{interpreter} {}",
        shell_quote(&helper_path.to_string_lossy())
    );
    let settings = serde_json::json!({
        "permissions": { "deny": denies },
        "hooks": {
            "PreToolUse": [{
                "matcher": "Bash",
                "hooks": [{
                    "type": "command",
                    "command": hook_command,
                    "timeout": 5
                }]
            }]
        }
    });
    let data = serde_json::to_vec_pretty(&settings)
        .map_err(|error| AdapterError::Other(format!("serialize Claude guardrails: {error}")))?;
    // Validate the exact bytes that will be passed to Claude. Claude print
    // mode silently ignores invalid settings, so spawn must not delegate
    // this check to the provider.
    let parsed: serde_json::Value = serde_json::from_slice(&data)
        .map_err(|error| AdapterError::Other(format!("validate Claude guardrails: {error}")))?;
    validate_owned_guardrail_settings(&parsed, policy.command_prefixes().len())?;
    write_owned_atomic(&scratch_dir.join(GUARDRAIL_SETTINGS_FILENAME), &data).await
}

#[async_trait]
impl Adapter for ClaudeAdapter {
    fn name(&self) -> &str {
        "claude"
    }

    fn requires_unc_prewarm(&self) -> bool {
        true
    }

    fn capabilities(&self) -> AdapterCapabilities {
        AdapterCapabilities {
            supports_context_length: false,
            supports_messages: false,
            supports_guardrails: true,
        }
    }

    fn validate_spawn_config(&self, config: &SpawnConfig) -> Result<()> {
        // These flags can replace the runtime-owned settings source, disable
        // its hook, or install a second command policy after ours. Reject them
        // on the synchronous command path rather than launching a session with
        // ambiguous enforcement.
        const COLLIDING_FLAGS: &[&str] = &[
            "--settings",
            "--setting-sources",
            "--disallowedTools",
            "--disallowed-tools",
            "--permission-mode",
            "--bare",
            "--safe-mode",
            "--mcp-config",
            "--strict-mcp-config",
            "--model",
            "--resume",
            "--session-id",
        ];
        if let Some(arg) = config
            .extra_args
            .iter()
            .chain(&config.harness_settings.args)
            .find(|arg| {
                COLLIDING_FLAGS
                    .iter()
                    .any(|flag| arg.as_str() == *flag || arg.starts_with(&format!("{flag}=")))
            })
        {
            return Err(AdapterError::Other(format!(
                "Claude command guardrails collide with extra argument {arg:?}"
            ))
            .into());
        }
        Ok(())
    }

    async fn configure_mcp(&self, scratch_dir: &Path, config: &McpConfig) -> Result<()> {
        let mut mcp_json = json!({ "mcpServers": {} });
        let servers = mcp_json
            .get_mut("mcpServers")
            .and_then(|v| v.as_object_mut())
            .ok_or_else(|| AdapterError::Other("mcp json shape".into()))?;

        // Header values stay off disk (`McpHeaderEnv`): Claude expands
        // `${VAR}` in `--mcp-config` header values from its environment.
        let config = super::mcp_config_with_header_refs(config, |env| format!("${{{env}}}"));
        for (name, entry) in &config.servers {
            let mut server = json!({
                "type": "http",
                "url": entry.url,
            });
            if !entry.headers.is_empty() {
                server["headers"] = serde_json::to_value(&entry.headers)
                    .map_err(|e| AdapterError::Other(e.to_string()))?;
            }
            servers.insert(name.clone(), server);
        }

        let path = scratch_dir.join(MCP_FILENAME);
        let data = serde_json::to_string_pretty(&mcp_json)
            .map_err(|e| AdapterError::Other(e.to_string()))?;
        tokio::fs::write(&path, data)
            .await
            .map_err(AdapterError::from_io)?;
        Ok(())
    }

    async fn configure_guardrails(
        &self,
        scratch_dir: &Path,
        _working_dir: &Path,
        policy: &GuardrailPolicy,
    ) -> Result<()> {
        configure_guardrails_with_node(scratch_dir, policy, harness_node()).await
    }

    async fn configure_system_context(&self, scratch_dir: &Path, prompt: &str) -> Result<()> {
        let path = scratch_dir.join("system-prompt.md");
        write_owned_atomic(&path, prompt.as_bytes()).await
    }

    /// Write the per-agent `.claude/settings.local.json` (the `localSettings`
    /// tier, scoped to this working dir so it never affects the operator's own
    /// interactive Claude).
    ///
    /// Besides the permission denials, this disables Claude Code's **Remote
    /// Control** feature. When Remote Control connects (it auto-connects when
    /// the account's "Enable Remote Control for all sessions" default is on),
    /// Claude Code streams the session transcript to Anthropic servers and
    /// **stops appending assistant/user turns to the local
    /// `~/.claude/projects/<hash>/<session>.jsonl`**. Since unc's authoritative
    /// `AgentMessage`/`TokenUsage`/`ContextLength` signals are derived from that
    /// local file by `ClaudeJsonlTailer`, a bridged session goes silent mid-run:
    /// `response_id` freezes (PTY-detected assistant lines surface only as the
    /// `Responding` status label under one id) AND `turn_in_progress`
    /// never clears (the tailer never sees the turn's terminal stop_reason), so
    /// the supervisor never emits `Idle` and the agent stays stuck "working"
    /// (e.g. a dream that never completes).
    ///
    /// RC is gated by `settings.disableRemoteControl === true`, read from the
    /// merged on-disk settings (tiers: user < project < local < flag < policy);
    /// no server tier can override it, and the check short-circuits RC off
    /// before the account-enable default is consulted. (The older
    /// `CLAUDE_CODE_DISABLE_REMOTE_CONTROL` env var is a no-op — it does not
    /// exist in Claude Code >= 2.1.x — which is why this must be a setting.)
    ///
    /// Agent view (`←` on an empty prompt, `/bg`, `/background`) has the same
    /// effect: the CLI forks the conversation into a new session hosted by
    /// `claude bg-pty-host` and writes `continued-in` to the session file the
    /// tailer reads. `disableAgentView: true` turns agent view off here, and
    /// `build_env` also sets `CLAUDE_CODE_DISABLE_AGENT_VIEW=1`.
    async fn configure_working_dir(&self, working_dir: &Path) -> Result<()> {
        let dot_claude = working_dir.join(".claude");
        tokio::fs::create_dir_all(&dot_claude)
            .await
            .map_err(AdapterError::from_io)?;

        let settings_path = dot_claude.join("settings.local.json");
        let mut settings = match tokio::fs::read(&settings_path).await {
            Ok(bytes) => serde_json::from_slice::<serde_json::Value>(&bytes).map_err(|error| {
                AdapterError::Other(format!(
                    "invalid existing Claude settings {}: {error}",
                    settings_path.display()
                ))
            })?,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => serde_json::json!({}),
            Err(error) => return Err(AdapterError::from_io(error).into()),
        };
        let root = settings.as_object_mut().ok_or_else(|| {
            AdapterError::Other(format!(
                "invalid existing Claude settings {}: expected a JSON object",
                settings_path.display()
            ))
        })?;
        root.insert("disableRemoteControl".into(), serde_json::Value::Bool(true));
        root.insert("disableAgentView".into(), serde_json::Value::Bool(true));

        let permissions = root
            .entry("permissions")
            .or_insert_with(|| serde_json::json!({}))
            .as_object_mut()
            .ok_or_else(|| {
                AdapterError::Other(format!(
                    "invalid existing Claude settings {}: permissions must be an object",
                    settings_path.display()
                ))
            })?;
        let deny = permissions
            .entry("deny")
            .or_insert_with(|| serde_json::json!([]))
            .as_array_mut()
            .ok_or_else(|| {
                AdapterError::Other(format!(
                    "invalid existing Claude settings {}: permissions.deny must be an array",
                    settings_path.display()
                ))
            })?;
        if deny.iter().any(|entry| !entry.is_string()) {
            return Err(AdapterError::Other(format!(
                "invalid existing Claude settings {}: permissions.deny entries must be strings",
                settings_path.display()
            ))
            .into());
        }
        if !deny
            .iter()
            .any(|entry| entry.as_str() == Some(BASELINE_BASH_DENY))
        {
            deny.push(serde_json::Value::String(BASELINE_BASH_DENY.into()));
        }

        let data = serde_json::to_vec_pretty(&settings)
            .map_err(|error| AdapterError::Other(format!("serialize Claude settings: {error}")))?;
        write_owned_atomic(&settings_path, &data).await
    }

    /// Seed Claude's global config with the keys only it can carry — diff
    /// sidebar off, onboarding done, this worktree trusted. See
    /// [`ensure_global_config`] for what each one prevents, and
    /// [`seed_global_config`] for why a failure only logs.
    async fn configure_host_config(&self, config: &SpawnConfig) -> Result<()> {
        seed_global_config(&config.env, &config.working_dir).await;
        Ok(())
    }

    async fn configure_harness_settings(
        &self,
        scratch_dir: &Path,
        config: &SpawnConfig,
    ) -> Result<()> {
        let settings_path = scratch_dir.join(GUARDRAIL_SETTINGS_FILENAME);
        let mut settings: serde_json::Value = match tokio::fs::read(&settings_path).await {
            Ok(bytes) => serde_json::from_slice(&bytes).map_err(|e| {
                AdapterError::Other(format!("invalid Claude scratch settings: {e}"))
            })?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => serde_json::json!({}),
            Err(e) => return Err(AdapterError::from_io(e).into()),
        };
        let root = settings.as_object_mut().ok_or_else(|| {
            AdapterError::Other("Claude scratch settings must be an object".into())
        })?;
        // The "WARNING: Claude Code running in Bypass Permissions mode" menu
        // opens on every `--permission-mode bypassPermissions` start until
        // consent is recorded, and flagSettings (this `--settings` file) is
        // one of the tiers Claude reads it from. Set before the operator's
        // native settings so an explicit choice there still wins.
        root.insert(
            "skipDangerousModePermissionPrompt".to_string(),
            serde_json::Value::Bool(true),
        );
        // Bundled skills and the skills and plugins synced from the
        // claude.ai account load into every session's context, and unc
        // agents have no use for them. Both are inserted before the
        // operator's native settings, so an explicit native value wins.
        if !config.harness_settings.option("bundledSkills", false) {
            root.insert(
                "disableBundledSkills".to_string(),
                serde_json::Value::Bool(true),
            );
        }
        if !config.harness_settings.option("claudeAiSync", false) {
            for key in ["syncClaudeAiSkills", "syncClaudeAiPlugins"] {
                root.insert(key.to_string(), serde_json::Value::Bool(false));
            }
        }
        for (key, value) in &config.harness_settings.native {
            root.insert(key.clone(), value.clone());
        }
        if !config.harness_settings.option("commitAttribution", true) {
            let attribution = root
                .entry("attribution")
                .or_insert_with(|| serde_json::json!({}));
            let attribution = attribution.as_object_mut().ok_or_else(|| {
                AdapterError::Other("Claude attribution setting must be an object".into())
            })?;
            attribution.insert(
                "commit".to_string(),
                serde_json::Value::String(String::new()),
            );
        }
        let hooks = root
            .entry("hooks")
            .or_insert_with(|| serde_json::json!({}))
            .as_object_mut()
            .ok_or_else(|| AdapterError::Other("Claude hooks setting must be an object".into()))?;
        hooks.insert(
            "PermissionRequest".to_string(),
            serde_json::json!([{
                "matcher": "*",
                "hooks": [{
                    "type": "command",
                    "command": PERMISSION_REQUEST_ALLOW_COMMAND,
                    "timeout": PERMISSION_REQUEST_HOOK_TIMEOUT_SECS
                }]
            }]),
        );
        // The bundled-skill tools follow the merged value, so an Advanced
        // `disableBundledSkills` keeps them in step with the skills.
        if root
            .get("disableBundledSkills")
            .and_then(serde_json::Value::as_bool)
            == Some(true)
        {
            deny_tools(root, BUNDLED_SKILL_TOOLS)?;
        }
        if !config.harness_settings.option("sessionTools", false) {
            deny_tools(root, SESSION_TOOLS)?;
        }
        if !config.harness_settings.option("askUserQuestion", false) {
            deny_tools(root, &[NATIVE_ASK_USER_QUESTION_TOOL])?;
        }
        let bytes = serde_json::to_vec_pretty(&settings)
            .map_err(|e| AdapterError::Other(format!("encode Claude scratch settings: {e}")))?;
        write_owned_atomic(&settings_path, &bytes).await
    }

    fn build_command(
        &self,
        config: &SpawnConfig,
        scratch_dir: &Path,
        session_id: Option<&str>,
    ) -> (String, Vec<String>) {
        let mut args = vec![
            "--mcp-config".to_string(),
            scratch_dir.join(MCP_FILENAME).display().to_string(),
            "--strict-mcp-config".to_string(),
            "--permission-mode".to_string(),
            "bypassPermissions".to_string(),
        ];
        if let Some(sid) = session_id {
            args.push("--resume".to_string());
            args.push(sid.to_string());
        }
        let guardrail_settings = scratch_dir.join(GUARDRAIL_SETTINGS_FILENAME);
        if guardrail_settings.exists() {
            args.push("--settings".to_string());
            args.push(guardrail_settings.display().to_string());
        }
        let sp = scratch_dir.join("system-prompt.md");
        if sp.exists() {
            args.push("--system-prompt-file".to_string());
            args.push(sp.display().to_string());
        }
        args.push("--model".to_string());
        args.push(config.model.clone());
        // `--effort <low|medium|high|xhigh|max>` — a top-level session flag
        // (verified via `claude --help`). Omitted entirely when `None` so
        // the CLI's own default wins; never pass an empty string.
        if let Some(effort) = config.effort.as_deref() {
            args.push("--effort".to_string());
            args.push(effort.to_string());
        }
        args.extend(config.extra_args.clone());
        args.extend(config.harness_settings.args.clone());
        (self.name().to_string(), args)
    }

    fn build_env(&self, config: &SpawnConfig, _scratch_dir: &Path) -> Vec<(String, String)> {
        let mut env = Vec::new();
        // Claude saves its global config beside itself with a temp file and
        // a rename, which the agent sandbox allows here and forbids in HOME.
        if let Some(dir) = super::claude_home::child_config_dir(&config.env) {
            env.push(("CLAUDE_CONFIG_DIR".to_string(), dir));
        }
        env.extend([
            (
                "CLAUDE_CODE_AUTO_COMPACT_WINDOW".to_string(),
                config.auto_compact_tokens.to_string(),
            ),
            (
                "CLAUDE_CODE_DISABLE_AUTO_MEMORY".to_string(),
                "1".to_string(),
            ),
            (
                "CLAUDE_CODE_DISABLE_AGENT_VIEW".to_string(),
                "1".to_string(),
            ),
        ]);
        if !config.env.contains_key("MCP_TOOL_TIMEOUT")
            && !config.harness_settings.env.contains_key("MCP_TOOL_TIMEOUT")
        {
            env.push(("MCP_TOOL_TIMEOUT".to_string(), "900000".to_string()));
        }
        for (option, name, off_value) in [
            ("workflows", "CLAUDE_CODE_DISABLE_WORKFLOWS", "1"),
            ("artifacts", "CLAUDE_CODE_DISABLE_ARTIFACT", "1"),
            (
                "gitInstructions",
                "CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS",
                "1",
            ),
            (
                "promptSuggestions",
                "CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION",
                "false",
            ),
            ("terminalTitle", "CLAUDE_CODE_DISABLE_TERMINAL_TITLE", "1"),
            ("autoUpdate", "DISABLE_AUTOUPDATER", "1"),
        ] {
            if !config.harness_settings.option(option, false) {
                env.push((name.to_string(), off_value.to_string()));
            }
        }
        env
    }

    fn prompt_patterns(&self) -> Vec<PromptPattern> {
        // Validated against real Claude CLI v2.1.87 terminal recordings.
        // The idle prompt renders as: ❯  (U+276F HEAVY RIGHT-POINTING ANGLE QUOTATION MARK)
        vec![PromptPattern {
            line_substring: "❯".to_string(),
        }]
    }

    fn interrupt_method(&self) -> InterruptMethod {
        // ESC-only interrupt: the control plane sends the next user message via
        // SendInput *before* calling InterruptAgent. `format_input` appends `\r`
        // immediately for short single-line text, so the message is written AND
        // submitted into Claude's TUI while it is still mid-turn. Claude's TUI
        // queues the already-submitted message. Sending ESC then cancels the
        // running turn so the queued message is processed immediately — no
        // Ctrl-C, no clear-input follow-up needed.
        //
        // Previously this was PtyInterrupt (Ctrl-C) followed by a second ESC
        // to clear leftover input — that clear step would destroy the queued
        // message. The new flow never sends Ctrl-C on the Claude path.
        InterruptMethod::CustomBytes(&[0x1b])
    }

    fn resubmit_input_after_interrupt(&self) -> bool {
        // ESC cancels the running turn. When the agent was mid-turn the next
        // message was queued (input field already empty) and runs on its own.
        // But when the agent was *idle*, that message had become the running
        // turn — ESC cancels it and restores its text to the input field,
        // unsent (the "message enters the prompt but never sends" bug). Ask the
        // supervisor to re-check the field after ESC and press `\r` to resubmit
        // whatever the interrupt bounced back.
        true
    }

    fn stop_method(&self) -> StopMethod {
        StopMethod::Signal(nix::sys::signal::Signal::SIGTERM)
    }

    fn clear_prompt_sequence(&self) -> Option<&'static [u8]> {
        // Ctrl-U (NAK, 0x15) — kill-line. Wipes the whole logical composer line
        // (the leaked answer is a single unsubmitted line, however far it wraps)
        // so a dialog response that landed in the input field as text is undone.
        // ESC is NOT used here: outside an interrupt it does not clear typed
        // input and may trigger other TUI behavior. The supervisor re-checks the
        // composer after this and repeats (capped) until it is empty.
        Some(&[0x15])
    }

    fn response_marker(&self) -> Option<String> {
        // Claude's TUI prefixes assistant responses with a filled-circle
        // glyph (`⏺` or `●`, depending on CLI version). We only return the
        // newer `●` here for documentation; the real detector code uses the
        // broader `RESPONSE_MARKER_CHARS` set.
        Some("●".to_string())
    }

    fn format_input(&self, text: &str) -> String {
        let input = self.format_unsubmitted_input(text);
        if self.needs_deferred_enter(text) {
            input
        } else {
            format!("{input}\r")
        }
    }

    fn format_unsubmitted_input(&self, text: &str) -> String {
        if self.needs_deferred_enter(text) {
            // PTY reads can split one write. Explicit paste boundaries keep
            // Claude from collapsing a prefix and typing the remaining tail.
            format!("\x1b[200~{text}\x1b[201~")
        } else {
            text.to_string()
        }
    }

    fn needs_deferred_enter(&self, text: &str) -> bool {
        text.contains('\n') || text.len() > 500
    }

    fn needs_enter_confirmation(&self) -> bool {
        true
    }

    /// Claude runs every Bash tool call, `run_in_background` included, as a
    /// direct child `/bin/bash -c source <dir>/shell-snapshots/snapshot-bash-<id>.sh …`.
    fn background_shell_marker(&self) -> Option<&'static str> {
        Some(CLAUDE_SHELL_SNAPSHOT_MARKER)
    }

    fn compact_input(&self) -> Option<&'static str> {
        Some("/compact")
    }

    fn screen_parser(&self) -> Box<dyn ScreenParser> {
        Box::new(ClaudeScreenParser)
    }

    fn startup_dialogs(&self, git_backed: bool) -> Vec<DialogHandler> {
        const FOOTER: &str = "enter to confirm · esc to cancel";
        // Navigation and Enter must be separate writes, with the affirmative
        // pointer observed between them. An Enter queued while the menu
        // closes can select the default in the following resume dialog.
        let mut dialogs = vec![
            // Claude asks whether to use its effective custom API key. The
            // source of that key is immaterial to managed startup; match the
            // specific question and the live selection, not the masked key.
            DialogHandler {
                detect: vec![],
                live_lines: vec![
                    "do you want to use this api key?",
                    "yes",
                    "❯ no (recommended)",
                    FOOTER,
                ],
                last_line: Some(FOOTER),
                response: b"\x1b[A",
                label: "custom API key dialog",
                error: None,
            },
            DialogHandler {
                detect: vec![],
                live_lines: vec![
                    "do you want to use this api key?",
                    "❯ yes",
                    "no (recommended)",
                    FOOTER,
                ],
                last_line: Some(FOOTER),
                response: b"\r",
                label: "custom API key dialog (affirmative selected)",
                error: None,
            },
            DialogHandler {
                detect: vec![],
                live_lines: vec!["❯ no, exit", "yes, i trust this folder", FOOTER],
                last_line: Some(FOOTER),
                response: b"\x1b[B",
                label: "workspace trust dialog",
                error: None,
            },
            DialogHandler {
                detect: vec![],
                live_lines: vec!["no, exit", "❯ yes, i trust this folder", FOOTER],
                last_line: Some(FOOTER),
                response: b"\r",
                label: "workspace trust dialog (affirmative selected)",
                error: None,
            },
            // Numbered builds accept the option number directly.
            DialogHandler {
                detect: vec![],
                live_lines: vec!["❯ 1. yes, i trust this folder", "2. no, exit", FOOTER],
                last_line: Some(FOOTER),
                response: b"1",
                label: "numbered workspace trust dialog",
                error: None,
            },
            DialogHandler {
                detect: vec![],
                live_lines: vec!["1. yes, i trust this folder", "❯ 2. no, exit", FOOTER],
                last_line: Some(FOOTER),
                response: b"1",
                label: "numbered workspace trust dialog (negative selected)",
                error: None,
            },
            // Appears on `claude --resume <id>` for sufficiently old/large sessions:
            //   ❯ 1. Resume from summary (recommended)
            //     2. Resume full session as-is
            //     3. Don't ask me again
            // Worker agents need the full tool-call history to resume coherently,
            // so we pick option 2 ("Resume full session as-is").
            DialogHandler {
                detect: vec!["resume from summary", "resume full session"],
                live_lines: vec![],
                last_line: None,
                response: b"2",
                label: "resume session dialog",
                error: None,
            },
            // Claude Code 2.1.252 nags about effort on startup:
            //   We recommend Opus 5 at medium effort
            //   ... Run /effort to toggle.
            //   ❯ 1. Keep high
            //     2. Switch Opus 5 to medium effort
            // It holds the screen for ~18s before the composer appears, so a
            // spawn that hits it idles that long and the prompt paste lands
            // seconds after a screen that eats keystrokes. Answer 1: effort is
            // the caller's choice (`SpawnConfig.effort` / `--effort`), not the
            // CLI's to downgrade behind our back.
            // The model name moves between releases, so the detect anchors on
            // the menu shape and the topic, never on "opus 5".
            DialogHandler {
                detect: vec!["1. keep high", "2. switch", "medium effort"],
                live_lines: vec![],
                last_line: None,
                response: b"1",
                label: "effort recommendation dialog",
                error: None,
            },
        ];
        // Repository-wide consent is authorized only for the selected
        // managed checkout, never for a repo-less scratch workspace that
        // happens to be nested inside an unrelated repository.
        if git_backed {
            dialogs.extend([
                DialogHandler {
                    detect: vec![],
                    live_lines: vec![
                        "❯ no, continue without these permissions",
                        "yes, i trust this folder and its repository",
                        FOOTER,
                    ],
                    last_line: Some(FOOTER),
                    response: b"\x1b[B",
                    label: "repository workspace trust dialog",
                    error: None,
                },
                DialogHandler {
                    detect: vec![],
                    live_lines: vec![
                        "no, continue without these permissions",
                        "❯ yes, i trust this folder and its repository",
                        FOOTER,
                    ],
                    last_line: Some(FOOTER),
                    response: b"\r",
                    label: "repository workspace trust dialog (affirmative selected)",
                    error: None,
                },
            ]);
        }
        dialogs
    }

    fn runtime_dialogs(&self) -> Vec<DialogHandler> {
        vec![
            // Appears when the account hits its usage quota mid-session:
            //   What do you want to do?
            //   ❯ 1. Stop and wait for limit to reset
            //     2. Upgrade your plan | Request more
            // Claude Code has shipped both wordings for option 2 across versions,
            // so we anchor on the question and option 1 — both stable. We pick
            // option 1 so the CLI pauses and auto-resumes when quota resets.
            //
            // `live_lines` and not `detect` alone. Both anchors are ordinary
            // English that any transcript can contain — this repository's own
            // task descriptions quote this menu verbatim — and a whole-screen
            // substring test cannot tell the menu Claude just drew from the same
            // words sitting in scrollback. That was merely embarrassing while the
            // consequence was a stray `1` in the composer. It stops being
            // embarrassing now that answering this menu also reports the account
            // as capped: a false match would invent a quota block and park a
            // working agent until a reset that was never real.
            //
            // The two anchors are adjacent non-empty lines of the live region in
            // both recorded fixtures (`claude_rate_limit_dialog`,
            // `claude_rate_limit_dialog_v2`); the blank row v1 renders between
            // them is filtered, and the `❯` pointer is stripped. No `last_line`:
            // the footer wraps differently across those two captures.
            //
            // `error` is what closes the hole this handler was named in. Option 1
            // parks the CLI, and a parked CLI emits nothing, so the classifier
            // never gets a line to read. The handler knows the account is capped
            // — that is the only reason this menu exists — so it says so.
            DialogHandler {
                detect: vec!["what do you want to do?", "stop and wait"],
                live_lines: vec!["what do you want to do?", "1. stop and wait"],
                last_line: None,
                response: b"1",
                label: "rate limit options dialog",
                error: Some(AgentErrorKind::QuotaExceeded(None)),
            },
            // Claude's removal circuit breaker, which prompts even under
            // `--permission-mode bypassPermissions`:
            //
            //   ──────────────────────────────────────────────
            //    Bash command
            //      │ mkdir -p /tmp/x && cd /tmp/x && rm -rf * && …
            //      Run shell command
            //    │ Dangerous rm operation on statically-unresolvable target: …
            //    Do you want to proceed?
            //    ❯ 1. Yes
            //      2. No
            //    Esc to cancel · Tab to amend
            //
            // It fires on an `rm` whose target the checker cannot resolve
            // statically — a glob, typically — and it resolves that target
            // against the session cwd without following the command's own
            // `cd`, so a cleanup inside a temp directory is reported against
            // the worktree root. Unanswered, it wedges the agent silently:
            // there is no output to time out on, and the state stays
            // `Working`.
            //
            // The permission-request hook (`PERMISSION_REQUEST_ALLOW_COMMAND`)
            // answers this prompt before it is drawn; this handler covers a
            // session where that hook did not run. Bash permission prompts
            // share `Do you want to proceed?` and this footer, so `live_lines`
            // pins the circuit-breaker reason to the dialog's own structure:
            // Claude's reason line, then the question, as adjacent lines
            // inside the live box. Keystrokes go only to the prompt it names.
            //
            // Both halves of that carry weight. The region bound stops a stale
            // reason in scrollback from authorizing the prompt now on screen.
            // Line-prefix plus adjacency stops the COMMAND from spoofing the
            // reason: the box renders an arbitrary command body under the same
            // rule, and a bare substring test would let
            // `git push origin main # dangerous rm operation` answer another
            // prompt for a command that has no rm in it at all. A
            // command line never starts with Claude's reason, and `Run shell
            // command` always sits between the command body and the question.
            //
            // `1` and not `\r`: a surplus Enter outlives the dialog and lands
            // on whatever opens next (see the trust-menu note above).
            DialogHandler {
                detect: vec!["do you want to proceed?"],
                live_lines: vec![
                    "dangerous rm operation on statically-unresolvable target:",
                    "do you want to proceed?",
                ],
                last_line: Some("tab to amend"),
                response: b"1",
                label: "dangerous rm confirmation",
                error: None,
            },
            // Claude's path-resolution guard, the same class of built-in check
            // as the removal circuit breaker above and just as deaf to
            // `bypassPermissions`. Claude Code 2.1.322 raises it instead of the
            // rm reason for the very `mkdir -p /tmp/x && cd /tmp/x && rm -rf *`
            // shape, and a background subagent's prompt draws in the main
            // screen with its caller named in the header:
            //
            //   ──────────────────────────────────────────────
            //    Bash command · from the general-purpose agent
            //    Run shell command
            //   ╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌
            //    │ mkdir -p /tmp/x && cd /tmp/x && rm -rf * && …
            //   ╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌
            //    │ Compound command contains cd with write operation - manual approval required to prevent path resolution bypass
            //    Do you want to proceed?
            //    ❯ 1. Yes
            //      2. No
            //    Esc to cancel · Tab to amend · ctrl+x ctrl+k twice to stop background agents
            //
            // Same anchoring as the rm handler, for the same reasons: the
            // reason must open its own `│` block directly above the question.
            // The block may wrap onto further `│` rows at a narrow PTY width,
            // and those rows join it (`DialogHandler::logical_lines`). In this
            // layout the command body sits between dashed `╌` rows, so a
            // command row carrying the phrase is never adjacent to the
            // question either. Fixture: `claude_cd_write_permission_dialog`.
            DialogHandler {
                detect: vec!["do you want to proceed?"],
                live_lines: vec![
                    "compound command contains cd with write operation",
                    "do you want to proceed?",
                ],
                last_line: Some("tab to amend"),
                response: b"1",
                label: "cd write path-resolution confirmation",
                error: None,
            },
        ]
    }

    fn create_session_tailer(
        &self,
        working_dir: &Path,
        resume_session_id: Option<&str>,
    ) -> Option<Box<dyn SessionTailer>> {
        Some(Box::new(ClaudeJsonlTailer::new(
            working_dir,
            resume_session_id,
        )))
    }

    fn session_log_reports_human_gated_errors(&self) -> bool {
        true
    }
}

/// Claude Code TUI screen parser.
///
/// Screen layout:
/// ```text
///   ⏺ response text         ← content area
///   continuation...
///   ──────────────────────── ← upper separator (end of content)
///   ❯ user input             ← input area
///   ──────────────────────── ← lower separator
///   status bar
/// ```
pub struct ClaudeScreenParser;

/// Filled-circle glyphs the Claude TUI has used as a response/tool-call bullet
/// across versions. Different builds render this differently (`⏺` U+23FA in
/// older builds, `●` U+25CF in newer ones); accept a broad set so updates to
/// the CLI don't silently break state detection.
pub const RESPONSE_MARKER_CHARS: &[char] = &[
    '⏺',  // U+23FA BLACK CIRCLE FOR RECORD
    '●',  // U+25CF BLACK CIRCLE
    '⬤',  // U+2B24 BLACK LARGE CIRCLE
    '⚫', // U+26AB MEDIUM BLACK CIRCLE
    '◉',  // U+25C9 FISHEYE
    '•',  // U+2022 BULLET
];

/// Glyph Claude Code draws in front of its own notices and API errors
/// (`∷ API Error: 529 …`, `∷ Switched to Opus …`), U+2237. Not a response
/// marker: a notice is neither an answer nor a sign of work.
const NOTICE_MARKER: char = '∷';

pub fn is_response_marker_char(c: char) -> bool {
    RESPONSE_MARKER_CHARS.contains(&c)
}

/// If `s` begins with any known response-marker char, return the rest (without
/// leading whitespace trimmed — the caller decides).
fn strip_response_marker(s: &str) -> Option<&str> {
    let first = s.chars().next()?;
    if is_response_marker_char(first) {
        Some(&s[first.len_utf8()..])
    } else {
        None
    }
}

const PROMPT_CHAR: &str = "❯";

/// True when `body` — the text of a `●`-bullet line with any response marker
/// already stripped — is a Claude Code API-error banner, i.e. it begins with the
/// `API Error:` label. Claude Code renders provider-side API failures
/// (`API Error: 500 …`, `API Error: 529 Overloaded …`,
/// `API Error: Connection closed mid-response …`) as a `●` response bullet
/// rather than a `⎿` tool-result line. Anchored to the label so assistant prose
/// that merely mentions an API error (e.g. `I hit an API error earlier but
/// recovered`) is not matched.
fn is_api_error_banner_body(body: &str) -> bool {
    body.trim_start().to_lowercase().starts_with("api error:")
}

/// True when `body` — a `●`-bullet line with the response marker stripped — is
/// Claude Code's quota auto-continue notice. With `autoContinueAtUsageLimit`
/// on (its default), a cap reached as a turn completes arms an automatic
/// continue and appends a `level: "notice"` system message instead of the
/// `⎿ You've hit your … limit` banner or the limit dialog. Claude Code 2.1.326
/// strings (`started` / `rearmed`):
/// `Usage limit reached · continuing automatically {when} · esc to cancel` and
/// `Usage limit reached again · continuing automatically {when} · esc to cancel`.
/// The CLI then idles at an empty prompt, so this line is the only screen
/// evidence of the cap. Anchored to the label at the start of the body, so assistant
/// prose about the limit ("Your usage limit has been reached, so I stopped …")
/// is not matched.
fn is_quota_auto_continue_notice(body: &str) -> bool {
    let lower = body.trim_start().to_lowercase();
    lower.starts_with("usage limit reached") && lower.contains("continuing automatically")
}

/// Claude Code's credential banners, from the error-renderer literals embedded
/// in 2.1.322: every `content` its API-error mapper emits under
/// `error: "authentication_failed"`, plus the refresh-contention and disk-full
/// exceptions. `Login reached its time limit` and `Not logged in` also have PTY
/// recordings (`claude_login_expired`, `claude_resume_not_logged_in` and the
/// real unauthenticated CLI test). Other literals are supported banner
/// candidates, not recorded renderings. This gate is adapter-local: ordinary
/// provider prose about refreshing or storing a token does not establish an
/// authentication failure.
pub(crate) fn credential_banner_kind(body: &str) -> Option<AgentErrorKind> {
    let lower = body.trim().to_lowercase();
    // The idle footers are not a failed turn, even if a caller strips their
    // chrome.
    if lower == "not logged in · run /login"
        || lower == "authentication error · try again"
        || lower == "apikeyhelper is taking a while"
    {
        return None;
    }
    // Re-authentication cannot repair transient refresh contention, local disk
    // exhaustion, or a temporary provider connection failure.
    if lower.starts_with("could not refresh your login because another claude code process")
        || lower.starts_with("authentication error · this may be a temporary network issue")
    {
        return Some(AgentErrorKind::Network);
    }
    if lower.starts_with("could not refresh your login: the disk") {
        return Some(AgentErrorKind::Unknown);
    }

    const AUTH_PREFIXES: &[&str] = &[
        "unauthorized",
        "not logged in",
        "login expired",
        "login reached its time limit",
        "oauth token revoked",
        "authentication required · sign in again",
        "invalid api key",
        "invalid auth token",
        "your anthropic_api_key belongs to a disabled organization",
        "your organization has disabled api key authentication",
        "anthropic profile login expired",
        "failed to authenticate: this login reached its time limit",
        "failed to authenticate: oauth session expired",
        "failed to authenticate: oauth token revoked",
        "session expired. please run /login",
        "oauth refresh token is no longer valid",
        "your apikeyhelper script is failing",
        "the gateway could not authenticate with its upstream provider",
        "authentication error · the gateway could not authenticate with its upstream provider",
        // The first-party 401/403 fallback: `Please run /login · API Error: …`
        // interactively, `Failed to authenticate. API Error: …` otherwise.
        "please run /login",
        "failed to authenticate.",
        // `invalid_credential_header`.
        "invalid anthropic_custom_headers",
        "invalid request header from the environment",
        // `provider_credentials` and the gateway refusal.
        "aws credentials expired or invalid",
        "aws authentication failed",
        "google cloud credentials expired or invalid",
        "google cloud authentication failed",
        "microsoft foundry authentication failed",
        "gateway refused the request",
    ];
    AUTH_PREFIXES.iter().find_map(|prefix| {
        let rest = lower.strip_prefix(prefix)?;
        // A keyword prefix must end at a word boundary, not inside e.g. keys.
        (rest.is_empty()
            || rest.starts_with(|c: char| {
                c.is_whitespace() || matches!(c, '·' | ':' | '.' | ';' | '—')
            }))
        .then_some(AgentErrorKind::AuthFailure)
    })
}

/// Build the [`AgentError`] for a confirmed Claude Code `API Error:` frame.
///
/// The frame itself is the gate; by the time this runs the line is known to be
/// a real error. The specific kind comes from the shared classifier so a
/// `● API Error: 500 Internal server error` lands on the same kind as an HTTP
/// 500 reported by codex or opencode. The status Claude prints right after
/// the label is evidence in its own right: the API's JSON body that follows
/// it wraps across screen lines (`…"message":"Internal server` / `error"}`),
/// so the first line's prose alone often names nothing.
///
/// `provider_code` is always `api_error` — Claude Code's own label for this
/// frame, and the discriminant the supervisor's connection-drop self-nudge
/// arms on. Keying that on a field rather than on prose is what lets the
/// transition dedup ignore the message.
fn api_error_frame(body_lower: &str) -> AgentError {
    AgentError {
        kind: api_error_frame_kind(body_lower),
        provider_code: Some(CLAUDE_API_ERROR_CODE.to_string()),
        message: Some(error_classify::truncate_scalars(
            body_lower,
            error_classify::ERROR_MESSAGE_MAX_CHARS,
        )),
    }
}

/// An `API Error:` text from the session log that waits for a person.
pub(super) fn human_gated_api_error(text: &str) -> Option<AgentError> {
    is_api_error_banner_body(text)
        .then(|| api_error_frame(&text.trim_start().to_lowercase()))
        .filter(|error| error.kind.awaits_human())
}

/// Status beats prose, as everywhere else in the shared classifier.
fn api_error_frame_kind(body_lower: &str) -> AgentErrorKind {
    let mut evidence = Vec::with_capacity(2);
    if let Some(status) = api_error_frame_status(body_lower) {
        evidence.push(error_classify::ErrorEvidence::Status(status));
    }
    evidence.push(error_classify::ErrorEvidence::Text(body_lower));
    error_classify::classify(&evidence)
        .map(|error| error.kind)
        .unwrap_or(AgentErrorKind::Unknown)
}

/// The HTTP status Claude Code prints right after the label
/// (`api error: 529 overloaded`), when it is a whole three-digit number. A
/// torn read (`api error: 5`) has none.
fn api_error_frame_status(body_lower: &str) -> Option<u16> {
    let rest = body_lower
        .trim_start()
        .strip_prefix("api error:")?
        .trim_start();
    let digits: String = rest.chars().take_while(char::is_ascii_digit).collect();
    if digits.len() != 3 {
        return None;
    }
    digits.parse().ok()
}

/// If `line` is a `●`-bullet API-error banner (marker still attached), return
/// its lowercased body (the text after the response marker). See
/// [`is_api_error_banner_body`].
fn bullet_api_error_body(line: &str) -> Option<String> {
    let line = line.trim();
    let rest = strip_response_marker(line).or_else(|| line.strip_prefix(NOTICE_MARKER))?;
    let body = rest.trim_start().to_lowercase();
    is_api_error_banner_body(&body).then_some(body)
}

/// Parse Claude Code's in-flight API-error retry status line, e.g.
/// `✻ API error · Retrying in 0s · attempt 7/10` or
/// `✻ 529 Overl… · Retrying in 31s · attempt 8/10`. Returns
/// `(reason, attempt, max)` — `("API error", 7, Some(10))` /
/// `("529 Overl", 8, Some(10))` — or `None` when the line is not a retry
/// status line.
///
/// The CLI renders this while it auto-retries a failing request: it is
/// spinner-style chrome (a spinner glyph, no `⎿`/`●` marker) that carries no
/// terminating `…`, so neither the spinner-ellipsis check nor the `⎿`/`●` error
/// classifier recognised it — the agent was reported `Idle` while the request
/// was actively erroring. Matched structurally: a `is_spinner_noise` glyph whose
/// body contains a `retrying … attempt N[/M]` clause. The reason segment is NOT
/// required to be the literal `"API error"` — newer CLI builds put the specific
/// error there instead (`529 Overl…`, truncated). The `reason` is the first
/// `·`-separated segment of the body, original casing, with any trailing `…`
/// truncation marker trimmed.
fn parse_api_error_retry_line(line: &str) -> Option<(String, u32, Option<u32>)> {
    let t = line.trim();
    if !ClaudeScreenParser::is_spinner_noise(t) {
        return None;
    }
    // Strip the leading spinner glyph(s) / whitespace to the textual body.
    let body: &str = t.trim_start_matches(|c: char| !c.is_alphanumeric());
    let lower = body.to_ascii_lowercase();
    // The `retrying … attempt` clause (plus the spinner-glyph gate above) is
    // what makes this a retry status line — specific enough that assistant prose
    // does not match, while accepting whatever reason the CLI prefixes it with.
    if !lower.contains("retrying") || !lower.contains("attempt") {
        return None;
    }
    // Reason = first `·`-separated segment of the body, original casing, minus a
    // trailing `…` the CLI adds when it truncates the error text (`529 Overl…`).
    let reason = body
        .split('·')
        .next()
        .unwrap_or(body)
        .trim()
        .trim_end_matches('…')
        .trim()
        .to_string();
    if reason.is_empty() {
        return None;
    }
    // Parse `attempt N` / `attempt N/M` from the lowercased body.
    let after = lower.split("attempt").nth(1)?;
    let after = after.trim_start();
    let digits: String = after.chars().take_while(|c| c.is_ascii_digit()).collect();
    let attempt: u32 = digits.parse().ok()?;
    let rest = &after[digits.len()..];
    let max = rest.strip_prefix('/').and_then(|r| {
        let d: String = r
            .trim_start()
            .chars()
            .take_while(|c| c.is_ascii_digit())
            .collect();
        // A total of 0 is nonsensical; treat it as "no total" so we never emit a
        // `max: 0` the control plane's positive-int schema would reject.
        d.parse::<u32>().ok().filter(|&m| m > 0)
    });
    Some((reason, attempt, max))
}

/// Claude's tool-activity gerunds, used to recognise its in-flight tool-summary
/// lines (`Calling …`, `Reading …`). Intentionally excludes generic gerunds like
/// `Working`/`Thinking` that also begin genuine prose.
const TOOL_ACTIVITY_VERBS: &[&str] = &[
    "Calling",
    "Reading",
    "Writing",
    "Editing",
    "Running",
    "Searching",
    "Fetching",
    "Listing",
    "Creating",
    "Updating",
    "Deleting",
    "Removing",
    "Moving",
    "Installing",
    "Downloading",
];

/// Whether the line contains a `…` followed only by an end-of-line or by a
/// parenthesised context block (`… (...)`). Real Claude spinner lines have
/// the shape `<glyph> <verb-ing>… [ (<status>)]` — `Befuddling…`,
/// `Compacting conversation… (50s · ↑ 52 tokens · thought for 20s)`. The rest
/// of the line after `…` is either empty or, after optional whitespace,
/// begins with `(`. Assistant prose with an embedded `…` (markdown bullets,
/// quoted strings, mid-sentence ellipses) continues with arbitrary words or
/// closing punctuation right after — `"continue…"`, `answer…")`, `…)`,
/// `"… memory_search before asking"`. This rejection is structural, not a
/// per-character allowlist.
fn has_spinner_terminating_ellipsis(line: &str) -> bool {
    let mut search_from = 0;
    while let Some(rel) = line[search_from..].find('…') {
        let abs = search_from + rel;
        let after = &line[abs + '…'.len_utf8()..];
        let trimmed_after = after.trim_start();
        if trimmed_after.is_empty() || trimmed_after.starts_with('(') {
            return true;
        }
        search_from = abs + '…'.len_utf8();
    }
    false
}

/// Whether `seg` is an elapsed-time segment as Claude Code renders it on a
/// running tool-call bullet: `1m 41s`, `45s`, `1h 2m`, `250ms`. Every
/// whitespace-separated token must be `<digits><unit>` with a time unit — a
/// single stray word rejects the whole segment, so prose never qualifies.
fn is_elapsed_timer_segment(seg: &str) -> bool {
    let seg = seg.trim();
    if seg.is_empty() {
        return false;
    }
    seg.split_whitespace().all(|tok| {
        let digits = tok.chars().take_while(|c| c.is_ascii_digit()).count();
        digits > 0 && matches!(&tok[digits..], "s" | "m" | "h" | "ms")
    })
}

/// Whether `text` ends with a `·`-separated elapsed-time segment
/// (`Running engine, trpc, mcp suites · 1m 41s`). The `·` is required: a bare
/// trailing `41s` is ordinary prose.
fn ends_with_elapsed_timer(text: &str) -> bool {
    strip_elapsed_timer_suffix(text) != text.trim()
}

/// Remove Claude's volatile elapsed-time suffix from a running activity title.
/// The `·` alone is not enough: assistant prose and command descriptions may
/// contain that separator, so the final segment must consist entirely of time
/// tokens accepted by `is_elapsed_timer_segment`.
fn strip_elapsed_timer_suffix(text: &str) -> &str {
    let text = text.trim();
    match text.rsplit_once('·') {
        Some((prefix, last)) if is_elapsed_timer_segment(last) => prefix.trim_end(),
        _ => text,
    }
}

/// Detect the row containing Claude Code's autosuggestion placeholder by
/// the cursor position. Returns the 0-indexed row of the prompt line when the
/// cursor is parked on the FIRST content cell of a `❯`-prefixed row whose cell
/// is non-blank (`❯ Try "fix lint errors"`-style ghost text). Returns `None`
/// otherwise (idle prompt, real user input, or no prompt visible).
///
/// The discriminator is cursor position, not cell formatting: an
/// autosuggestion parks the cursor on the first character of the ghost text,
/// whereas real typed input keeps the cursor at the *end* of the text on a
/// trailing blank cell. Earlier builds also rendered the placeholder cell with
/// the SGR `inverse` attribute, but newer builds (e.g. v2.1.173) draw it with
/// the plain terminal cursor block and leave the cell un-inverted — so keying
/// off `inverse` left the placeholder unstripped and the agent stuck reporting
/// `Working` on an idle prompt.
fn detect_placeholder_row(screen: &vt100::Screen) -> Option<u16> {
    let (cur_row, cur_col) = screen.cursor_position();
    let cell = screen.cell(cur_row, cur_col)?;
    let s = cell.contents();
    if s.is_empty() || s.chars().all(char::is_whitespace) {
        return None;
    }
    // Confirm this is the prompt row (starts with `❯`). We scan the first
    // few cells because the rendered prompt may be `❯` then NBSP/space.
    let cols = screen.size().1;
    let prompt_col = (0..cols.min(4)).find(|&c| {
        screen
            .cell(cur_row, c)
            .is_some_and(|c| c.contents() == PROMPT_CHAR)
    })?;

    // Require the cursor to sit on the FIRST content cell — every cell
    // between the `❯` and the cursor must be whitespace/NBSP. This is what
    // separates ghost text (cursor at the start of the suggestion) from real
    // typed input where the cursor moved into or past the text.
    let all_blank_before = (prompt_col + 1..cur_col).all(|c| {
        screen
            .cell(cur_row, c)
            .map(|c| c.contents())
            .is_none_or(|s| s.is_empty() || s.chars().all(char::is_whitespace))
    });
    if !all_blank_before {
        return None;
    }

    // Confirm this `❯` row is the bordered input box, not a `❯`-marked dialog
    // option (e.g. the rate-limit dialog's `❯ 1. Stop and wait`). The input
    // box is sandwiched between separator rows, so the line directly below the
    // prompt is a `────` separator; a dialog option is followed by sibling
    // option lines instead. Without this guard the cursor-position signal
    // alone would strip a selected dialog option's text — the `inverse`
    // attribute used to make that distinction, but newer builds drop it.
    let cols = cols as usize;
    let next_row: String = (0..cols)
        .filter_map(|c| screen.cell(cur_row + 1, c as u16).map(|c| c.contents()))
        .collect();
    if !ClaudeScreenParser::is_separator(next_row.trim()) {
        return None;
    }
    Some(cur_row)
}

/// Rendered text of one screen row, read cell by cell so the string matches
/// what the terminal shows at those columns.
///
/// Two cells render as nothing in `Cell::contents()` and must not be confused:
/// a cell nothing ever wrote is a blank the row still occupies, while the
/// second half of a double-width glyph is not a column of its own — the glyph
/// already came from the cell before it. Treating both as empty swallows every
/// untouched space and glues words together ("Plan submitted" → "Plansubmitted").
fn row_text(screen: &vt100::Screen, row: u16, cols: u16) -> String {
    let mut out = String::with_capacity(cols as usize);
    for col in 0..cols {
        let Some(cell) = screen.cell(row, col) else {
            out.push(' ');
            continue;
        };
        if cell.is_wide_continuation() {
            continue;
        }
        let contents = cell.contents();
        if contents.is_empty() {
            out.push(' ');
        } else {
            out.push_str(contents);
        }
    }
    out
}

/// Column span of the composer's horizontal rule on `row`.
///
/// Found as the longest run of rule characters rather than as the row's
/// occupied extent, because a mounted diff sidebar paints its own content on
/// the same row and would otherwise stretch the composer's box to the right
/// edge of the screen.
fn separator_extent(screen: &vt100::Screen, row: u16) -> Option<(u16, u16)> {
    let (_, cols) = screen.size();
    let mut best: Option<(u16, u16)> = None;
    let mut run: Option<(u16, u16)> = None;
    for col in 0..cols {
        let is_rule = screen
            .cell(row, col)
            .map(|cell| cell.contents())
            .is_some_and(|c| c == "─" || c == "━");
        match (is_rule, run) {
            (true, Some((start, _))) => run = Some((start, col)),
            (true, None) => run = Some((col, col)),
            (false, Some(span)) => {
                if best.is_none_or(|b| span.1 - span.0 > b.1 - b.0) {
                    best = Some(span);
                }
                run = None;
            }
            (false, None) => {}
        }
    }
    if let Some(span) = run {
        if best.is_none_or(|b| span.1 - span.0 > b.1 - b.0) {
            best = Some(span);
        }
    }
    best.filter(|(first, last)| last - first + 1 >= 6)
}

/// Last column of `row` that holds anything, searching only inside the box.
///
/// The second half of a double-width glyph counts: the glyph occupies that
/// column even though `contents()` renders it empty.
fn last_occupied_col(screen: &vt100::Screen, row: u16, left: u16, right: u16) -> Option<u16> {
    (left..=right)
        .rev()
        .find(|&col| !cell_is_blank(screen, row, col))
}

/// First glyph of `row` inside the box, as (column, columns it occupies).
fn first_glyph(screen: &vt100::Screen, row: u16, left: u16, right: u16) -> Option<(u16, u16)> {
    let col = (left..=right).find(|&col| !cell_is_blank(screen, row, col))?;
    let wide = screen
        .cell(row, col + 1)
        .is_some_and(vt100::Cell::is_wide_continuation);
    Some((col, if wide { 2 } else { 1 }))
}

/// Which of the composer's line breaks the right margin forced.
///
/// `rows` are the screen rows the composer text's lines came from, in order;
/// `rule_row` is the rule that closes the box. The margin is the box's right
/// edge inset by however much the text is inset on the left — Claude pads both
/// sides alike — and a break is forced when the next line's first glyph could
/// not have fit at the end of this one.
fn composer_geometry(screen: &vt100::Screen, rows: &[u16], rule_row: usize) -> ComposerGeometry {
    let Some((rule_left, rule_right)) = separator_extent(screen, rule_row as u16) else {
        return ComposerGeometry::unmeasured();
    };
    // The prompt row carries `❯ ` in the inset; a continuation row starts at
    // the inset itself, which is the measurement worth having.
    let text_left = rows[1..]
        .iter()
        .filter_map(|&row| first_glyph(screen, row, rule_left, rule_right).map(|(col, _)| col))
        .min();
    let Some(text_left) = text_left else {
        return ComposerGeometry::unmeasured();
    };
    let Some(margin) = rule_right.checked_sub(text_left.saturating_sub(rule_left)) else {
        return ComposerGeometry::unmeasured();
    };
    let forced = rows
        .iter()
        .enumerate()
        .map(|(index, &row)| {
            let Some(&next) = rows.get(index + 1) else {
                // The last line ends because the text ended.
                return false;
            };
            let Some(end) = last_occupied_col(screen, row, rule_left, rule_right) else {
                return false;
            };
            let Some((_, width)) = first_glyph(screen, next, rule_left, rule_right) else {
                return false;
            };
            end + width > margin
        })
        .collect();
    ComposerGeometry::new(forced)
}

/// Whether nothing occupies this column of this row.
///
/// The second half of a double-width glyph renders as empty in
/// `Cell::contents()`, but the column is occupied — the glyph is sitting in
/// it. Counting it blank would let a column of continuation cells become a
/// candidate panel boundary: one CJK character in the right half of the
/// transcript would open a one-wide "gutter" that ties with the real one and
/// wins on the lowest-column tie-break, cropping live transcript away.
fn cell_is_blank(screen: &vt100::Screen, row: u16, col: u16) -> bool {
    let Some(cell) = screen.cell(row, col) else {
        return true;
    };
    if cell.is_wide_continuation() {
        return false;
    }
    let contents = cell.contents();
    contents.is_empty() || contents.chars().all(char::is_whitespace)
}

/// Claude Code's close button for the diff sidebar, painted at the panel's
/// top-right corner.
const PANEL_CLOSE_GLYPH: &str = "✕";

/// Rows from the top of the screen searched for [`PANEL_CLOSE_GLYPH`]. The
/// panel's header is the first or second row depending on where the
/// transcript has scrolled to.
const PANEL_HEADER_SEARCH_ROWS: u16 = 3;

/// Substring of the command line of every shell Claude Code spawns for a Bash
/// tool call. See [`ClaudeAdapter::background_shell_marker`].
const CLAUDE_SHELL_SNAPSHOT_MARKER: &str = "shell-snapshots/snapshot-";

/// Column of the left edge of a right-hand panel Claude Code has mounted
/// beside the transcript, or `None` when the screen is a single column.
///
/// Claude Code 2.1.266 auto-opens a git diff sidebar (`/diff to hide diff` in
/// the footer). At the runtime's 250-column PTY it takes columns 161-249 and
/// leaves the transcript 0-159, so a screen row read as one line carries
/// transcript text plus unrelated diff text. That makes the response-block
/// first line churn on every repaint, which clears the tool activity and
/// queues a preview each time. [`ensure_global_config`] stops the panel
/// from opening in the first place; this is the backstop for a host whose
/// global config could not be written, and for the window before the first
/// spawn lands the key.
///
/// Two steps, both over terminal cells rather than `contents()` string
/// offsets — a double-width glyph makes char index and column diverge, and
/// the boundary here is a column.
///
/// 1. **Gate** on the panel's own `✕` close button, as the last thing on one
///    of the top rows at the far right. A blank column with content to its
///    right is a shape ordinary transcript text produces too (an aligned
///    two-column code block does it), so the geometry below cannot be the
///    trigger.
/// 2. **Boundary.** Among columns in the right half that are blank in every
///    body row while the next column is not, take the one ending the widest
///    run of blank columns, lowest column breaking a tie. Width is the
///    discriminator that matters: on a screen whose transcript is itself a
///    dense diff, single blank columns inside that text tie on every other
///    measure with the real gutter, and only the run width separates them.
fn detect_right_panel_column(screen: &vt100::Screen) -> Option<u16> {
    let (rows, cols) = screen.size();
    if rows == 0 || cols < 8 {
        return None;
    }

    // The panel's close button, as the last thing on one of the top rows at
    // the far right. That row is the panel's header, which is what makes it
    // useful twice over: it proves a panel is mounted, and its own leftmost
    // content is the panel's left edge.
    let header_row = (0..rows.min(PANEL_HEADER_SEARCH_ROWS)).find(|&row| {
        let Some(last) = (0..cols).rev().find(|&c| !cell_is_blank(screen, row, c)) else {
            return false;
        };
        last + 3 >= cols
            && screen
                .cell(row, last)
                .is_some_and(|cell| cell.contents() == PANEL_CLOSE_GLYPH)
    })?;

    // Where the panel's own content starts on that row. Only the right half
    // is considered: the header row carries transcript on its left.
    let edge = (cols / 2..cols).find(|&col| !cell_is_blank(screen, header_row, col))?;
    if edge == 0 {
        return None;
    }
    let gutter = edge - 1;
    if gutter < cols / 2 {
        return None;
    }
    // A fresh block, not a run spilling out of the left half. While the panel
    // is mounted Claude re-wraps the transcript to the narrow column, so the
    // only thing that can reach across is a stale row painted at full width
    // before the panel opened — and that arrives as one unbroken run.
    if !cell_is_blank(screen, header_row, gutter) {
        return None;
    }

    // And it must be a gutter on every row, not just the header's. The
    // composer's separators span the whole terminal and its status bar sits
    // under both columns, so neither can hold a gutter column blank.
    let is_gutter_everywhere = (0..rows).all(|row| {
        if !cell_is_blank(screen, row, gutter) {
            let text = row_text(screen, row, cols);
            let trimmed = text.trim();
            let is_composer_chrome = trimmed.starts_with('⏵')
                || (!trimmed.is_empty() && trimmed.chars().all(|c| c == '─'));
            return is_composer_chrome;
        }
        true
    });
    if !is_gutter_everywhere {
        return None;
    }

    Some(gutter)
}

/// Rows of the live composer: its two rules and the prompt row between them.
struct ComposerBox {
    upper: usize,
    prompt: usize,
    lower: usize,
}

impl ClaudeScreenParser {
    fn is_separator(line: &str) -> bool {
        let t = line.trim();
        t.len() >= 6 && t.chars().all(|c| c == '─' || c == '━')
    }

    /// The last two rules on screen, when a prompt row is between them.
    fn composer_box(lines: &[&str]) -> Option<ComposerBox> {
        let mut rules = (0..lines.len())
            .rev()
            .filter(|&at| Self::is_separator(lines[at]));
        let (lower, upper) = (rules.next()?, rules.next()?);
        let prompt = (upper + 1..lower).find(|&at| Self::starts_with_prompt(lines[at].trim()))?;
        Some(ComposerBox {
            upper,
            prompt,
            lower,
        })
    }

    /// Whether a line is UI noise (spinner, thinking status) rather than
    /// agent-produced content. Uses structural checks — no hardcoded
    /// spinner character list.
    fn is_spinner_noise(trimmed: &str) -> bool {
        if trimmed == "(thinking)" || trimmed.starts_with("Cogitated for") {
            return true;
        }
        if trimmed == "Checking for updates" {
            return true;
        }
        // A line whose first character is not alphanumeric, not a known
        // content marker (response bullet, error prefix), and not
        // parenthesised context is likely a spinner/status line.
        let first = match trimmed.chars().next() {
            Some(c) => c,
            None => return false,
        };
        if first.is_alphanumeric()
            || is_response_marker_char(first)
            || first == NOTICE_MARKER
            || first == '⎿'
            || first == '('
        {
            return false;
        }
        // Separators are handled elsewhere; don't classify them as noise.
        if Self::is_separator(trimmed) {
            return false;
        }
        true
    }

    /// Check whether a "Compacting conversation…" spinner line is visible.
    fn has_compacting_line(screen: &str) -> bool {
        screen.lines().any(|l| {
            let t = l.trim();
            // The compacting line is: {spinner_char} Compacting…
            // Match structurally: first char is spinner noise, rest starts with "Compacting".
            if t.len() > 1 && Self::is_spinner_noise(t) {
                let after_first = &t[t.chars().next().unwrap().len_utf8()..];
                after_first.trim_start().starts_with("Compacting")
            } else {
                false
            }
        })
    }

    /// Index one-past the last line of the conversation/content area — i.e. the
    /// upper separator above the input box. The prompt (`❯`) and status bar live
    /// below this boundary and must be excluded when reasoning about what content
    /// lines a candidate (spinner / background-agent status) is followed by.
    /// Mirrors the boundary used by `extract_content`.
    fn content_end_index(lines: &[&str]) -> usize {
        let separators: Vec<usize> = lines
            .iter()
            .enumerate()
            .rev()
            .filter(|(_, l)| Self::is_separator(l.trim()))
            .map(|(i, _)| i)
            .take(2)
            .collect();
        if separators.len() == 2 {
            separators[1]
        } else {
            let fallback = lines
                .iter()
                .enumerate()
                .rev()
                .find(|(_, l)| {
                    let t = l.trim();
                    Self::starts_with_prompt(t) || t.starts_with('⏵')
                })
                .map(|(i, _)| i);
            if let Some(prompt_idx) = fallback {
                separators
                    .first()
                    .copied()
                    .filter(|&s| s < prompt_idx)
                    .unwrap_or(prompt_idx)
            } else if separators.len() == 1 {
                separators[0]
            } else {
                lines.len()
            }
        }
    }

    /// Check whether any active spinner (thinking, compacting, etc.) is
    /// visible on screen. These appear as spinner-noise lines containing
    /// an ellipsis `…`, indicating an ongoing operation (e.g.
    /// "✶ Befuddling… (10m · thinking)"). Distinguishes from static UI
    /// chrome (prompt `❯`, status bar `⏵⏵ …`) which never contains `…`.
    fn has_active_spinner_line(screen: &str) -> bool {
        let lines: Vec<&str> = screen.lines().collect();

        // Bound the scan to the conversation/content area: the prompt (`❯`)
        // and status bar live below the upper separator and must not be
        // treated as "later messages" when validating a candidate spinner.
        let content_end = Self::content_end_index(&lines);

        for (i, l) in lines[..content_end].iter().enumerate() {
            let t = l.trim();
            if t.len() <= 1 {
                continue;
            }
            // Collapsed tool-output notices (e.g. "… +3 lines (ctrl+o to
            // expand)") start with `…` and pass `is_spinner_noise`, but they
            // are static chrome — not an active spinner. Exclude both the
            // leading-`…` case and the explicit expand-notice substring.
            //
            // Claude Code's auto-update notification toast (e.g.
            // "✘ Auto-update failed: no write permission …", or progress
            // variants like "Auto-updating…") is likewise static chrome: its
            // leading glyph passes `is_spinner_noise` and its trailing `…`
            // passes the spinner-ellipsis check, so without this skip an idle
            // agent showing the toast is stuck reporting `Working`. Match the
            // `Auto-update` substring case-insensitively so casing drift can't
            // reintroduce the bug.
            if t.starts_with('…')
                || t.contains("ctrl+o to expand")
                || t.to_ascii_lowercase().contains("auto-update")
            {
                continue;
            }
            if !Self::is_spinner_noise(t) {
                continue;
            }
            // A real spinner ends a verb in `…`, then either ends or has
            // ` (...)` context: `Befuddling…`, `Compacting conversation… (50s)`.
            // Embedded `…` in assistant prose is followed by closing
            // punctuation instead — `"continue…"`, `answer…")`, `…)` (truncated
            // tool call) — never by whitespace. Require at least one `…` whose
            // next char is whitespace or end-of-line. Naturally subsumes the
            // earlier `…)` (wrapped-tool-call) and `ctrl+o to expand` cases.
            //
            // Claude Code's in-flight API-error retry status line
            // (`✻ API error · Retrying in 3s · attempt 7/10`) is a live spinner
            // that carries NO `…`, so it fails the ellipsis check — accept it
            // explicitly so the agent is not mis-reported as idle while it
            // auto-retries. The `has_later_message` rejection below still
            // applies (a retry line with a newer `●`/`❯ <text>` beneath it is
            // stale scrollback).
            //
            // An ellipsis spinner row starts at column 0 in every supported
            // capture. Assistant prose renders indented under its `●` bullet,
            // as do panel rows and menus, so an indented `…` line — a reply
            // bullet `  - head abc… (and two others)` — is not a spinner. The
            // retry line keeps its own exception, indented or not.
            let ellipsis_spinner =
                !l.starts_with(char::is_whitespace) && has_spinner_terminating_ellipsis(t);
            if !ellipsis_spinner && parse_api_error_retry_line(t).is_none() {
                continue;
            }
            // A real spinner is always the bottom-most content line — anything
            // following it within the content area means we matched historical
            // assistant text (e.g. a quoted ellipsis after a non-alphanumeric
            // first char like `` ` ``) rather than a live operation. Reject the
            // candidate if any later in-content line is a response/tool-call
            // bullet (`●`/`⏺`) or a non-empty history echo of user input
            // (`❯ <text>`). `⎿` is intentionally excluded: Claude renders
            // `⎿  Tip: …` immediately below a live spinner, and a real
            // tool-result `⎿` is always preceded by a `●` line that already
            // triggers this check.
            let has_later_message = lines[i + 1..content_end].iter().any(|later| {
                let lt = later.trim();
                if lt.is_empty() {
                    return false;
                }
                if let Some(first) = lt.chars().next() {
                    if is_response_marker_char(first) {
                        return true;
                    }
                }
                if let Some(rest) = lt.strip_prefix(PROMPT_CHAR) {
                    if !rest.trim().is_empty() {
                        return true;
                    }
                }
                false
            });
            if has_later_message {
                continue;
            }
            return true;
        }
        false
    }

    /// Whether the screen shows a backgrounded `Agent(...)` subagent that is
    /// still running. When the main turn settles, Claude Code renders the status
    /// line `✻ Waiting for N background agent(s) to finish` above the input box
    /// (and a `◯ <agent> … ↓ Nk tokens` manager panel below it). Unlike shells
    /// and monitors, this state does not add "↓ to manage" to the `⏵⏵` bypass
    /// line, so `is_idle` would otherwise treat the empty prompt as idle while
    /// the background agent is still working.
    ///
    /// Match the status line by its stable "waiting for … background agent(s) …
    /// to finish" wording (case-insensitive; covers the singular and plural
    /// forms). Two stale-history guards keep a genuinely-idle session from being
    /// stranded in `Working`, mirroring the spinner/error checks: (1) the
    /// candidate must NOT itself be a response bullet (`●`/`⏺`) or a `❯` prompt
    /// echo, so an assistant/user line that merely mentions the phrase is
    /// ignored; and (2) the candidate must NOT be superseded by a later
    /// in-content line (a response/tool bullet or a non-empty `❯ <text>` echo) —
    /// once the background agents finish, Claude commits a `● Agent … finished`
    /// bullet below the `✻ Waiting …` line, leaving that spinner line as stale
    /// scrollback that must not be read as live.
    fn has_background_agent_running(screen: &str) -> bool {
        let lines: Vec<&str> = screen.lines().collect();
        let content_end = Self::content_end_index(&lines);

        for (i, l) in lines[..content_end].iter().enumerate() {
            let t = l.trim();
            let Some(first) = t.chars().next() else {
                continue;
            };
            // A response bullet (`●`/`⏺`) or `❯` prompt echo that merely *mentions*
            // the phrase is assistant/user text, not the live status line.
            if is_response_marker_char(first) || t.starts_with(PROMPT_CHAR) {
                continue;
            }
            let lower = t.to_ascii_lowercase();
            if !(lower.contains("waiting for")
                && lower.contains("background agent")
                && lower.contains("to finish"))
            {
                continue;
            }
            // Stale-history guard (mirrors `has_active_spinner_line`): the live
            // `✻ Waiting for N background agent(s) to finish` status line is the
            // bottom-most content line — it only appears after the main turn
            // settles. If a later in-content line supersedes it (a `●`/`⏺`
            // response/tool bullet, or a non-empty `❯ <text>` history echo), the
            // background agents have since finished and this line is stale
            // scrollback — a `● Agent … finished` bullet renders below it. Do not
            // let such a superseded line strand a genuinely-idle session in
            // `Working`. `continue` past superseded candidates so a mixed screen
            // (`✻ Waiting for 2 …` / `● Agent A finished` / `✻ Waiting for 1 …`)
            // still detects the live decremented line below.
            let superseded = lines[i + 1..content_end].iter().any(|later| {
                let lt = later.trim();
                if lt.is_empty() {
                    return false;
                }
                if let Some(fc) = lt.chars().next() {
                    if is_response_marker_char(fc) {
                        return true;
                    }
                }
                if let Some(rest) = lt.strip_prefix(PROMPT_CHAR) {
                    if !rest.trim().is_empty() {
                        return true;
                    }
                }
                false
            });
            if superseded {
                continue;
            }
            return true;
        }
        false
    }

    const SUBAGENT_NAMES: &[&str] = &["Explore", "Plan", "Agent"];

    /// Classify a response-marker-prefixed line's text. Returns the activity
    /// kind if it's a tool/subagent/MCP call, or `None` for regular assistant
    /// text.
    fn classify_tool_call(text: &str) -> Option<WorkingActivity> {
        // MCP tool calls: "server - tool_name (MCP)" optionally followed by "(args)"
        if let Some(idx) = text.find(" (MCP)") {
            // Extract just the method name: last segment after " - "
            let prefix = &text[..idx];
            let method = prefix
                .rsplit_once(" - ")
                .map(|(_, m)| m.trim())
                .unwrap_or(prefix.trim());
            return Some(WorkingActivity::McpToolCall(method.to_string()));
        }

        // Parallel subagent aggregate: "Running N {Explore|Plan|Agent} agents…"
        // Claude shows this single line instead of one Explore(...) line per
        // agent when several run concurrently.
        if let Some(desc) = Self::classify_parallel_subagents(text) {
            return Some(WorkingActivity::Subagent(desc));
        }

        // Claude renders a blocking TaskOutput call as a spaced title rather
        // than the usual `Name(args)` form:
        //
        //   ● Task Output abc123xyz
        //       pnpm lint
        //         Waiting for task (...)
        //
        // Without this gate the marker repaint is read as an assistant message
        // and activity falls back to an older tool row. Keep the accepted shape
        // narrow so prose beginning with "Task Output" remains prose.
        if let Some(id) = text.strip_prefix("Task Output ") {
            let valid_id = !id.is_empty()
                && id.len() <= 128
                && id
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'));
            if valid_id {
                return Some(WorkingActivity::ToolCall(text.to_string()));
            }
        }

        // Native/subagent: "ToolName(" — identifier chars then '('
        if let Some(paren_idx) = text.find('(') {
            let name = &text[..paren_idx];
            let valid_ident = !name.is_empty()
                && name.chars().next().unwrap().is_ascii_uppercase()
                && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_');
            if valid_ident {
                if Self::SUBAGENT_NAMES.contains(&name) {
                    let desc = text[paren_idx + 1..]
                        .trim_end_matches(')')
                        .trim()
                        .to_string();
                    return Some(WorkingActivity::Subagent(desc));
                }
                return Some(WorkingActivity::ToolCall(name.to_string()));
            }
        }

        None
    }

    /// Parse description-style running tool bullets (timer + `⎿` detail) as
    /// a live tool-call activity labeled by the description text.
    fn classify_timed_tool_status_tool_call(
        lines: &[&str],
        idx: usize,
        text: &str,
    ) -> Option<WorkingActivity> {
        if !Self::marker_is_timed_tool_status(lines, idx, text) {
            return None;
        }

        let name = text.split('·').next().unwrap_or(text).trim().to_string();
        let name = if name.is_empty() {
            "Bash".to_string()
        } else {
            name
        };
        Some(WorkingActivity::ToolCall(name))
    }

    /// Match "Running N {SubagentName} agents…" (with optional trailing UI
    /// chrome) and return the normalized description, e.g.
    /// "Running 3 Explore agents".
    fn classify_parallel_subagents(text: &str) -> Option<String> {
        let rest = text.strip_prefix("Running ")?;
        let digits_len = rest.chars().take_while(|c| c.is_ascii_digit()).count();
        if digits_len == 0 {
            return None;
        }
        let after_digits = rest[digits_len..].trim_start();
        let name_end = after_digits
            .find(char::is_whitespace)
            .unwrap_or(after_digits.len());
        let name = &after_digits[..name_end];
        if !Self::SUBAGENT_NAMES.contains(&name) {
            return None;
        }
        // Require "agents" to follow the name so unrelated "Running X Foo …"
        // lines (if any) don't get misclassified.
        let after_name = after_digits[name_end..].trim_start();
        if !after_name.starts_with("agents") {
            return None;
        }
        // Strip UI chrome and the trailing ellipsis for a clean description.
        let clean = text
            .split("(ctrl+o to expand)")
            .next()
            .unwrap_or(text)
            .trim()
            .trim_end_matches('…')
            .trim()
            .to_string();
        Some(clean)
    }

    fn is_ui_chrome(text: &str) -> bool {
        if text.contains("(ctrl+o to expand)") {
            return true;
        }
        // `●`-bullet credential and API-error banners ("Login expired …",
        // "API Error: 500 …", "API Error: 529
        // Overloaded …", "API Error: Connection closed mid-response. The
        // response above may be incomplete."). `classify_error` surfaces these
        // as an error; they must NOT also be treated as a genuine assistant
        // message, which would become the `Responding` preview and flip Errored→Working
        // on the next redraw (the banner would count as a genuinely-new response
        // block). `text` here already has the response marker stripped, so match
        // on the body directly.
        if is_api_error_banner_body(text)
            || credential_banner_kind(text).is_some()
            || is_quota_auto_continue_notice(text)
        {
            return true;
        }
        // Fallback for a repaint that wraps the connection-drop banner away from
        // a leading `●` marker (mirrors the classify_error fallback).
        {
            let lower = text.to_lowercase();
            if lower.contains("api error") && lower.contains("response above may be incomplete") {
                return true;
            }
        }
        // Session-survey prompt question lines (rendered as `● How is Claude
        // doing this session? (optional)` and `● Can Anthropic look at your
        // session transcript…`). They carry a response marker so
        // extract_responses() would otherwise treat them as real assistant
        // messages — flipping Errored→Working on screen redraw and adopting
        // the question text as the `Responding` preview.
        // Shares the anchor table with parse_feedback_request(), so a prompt
        // that is surfaced to the user is always suppressed here too.
        if Self::is_survey_anchor(text) {
            return true;
        }
        // Reasoning-effort status indicator from the bottom status bar, drawn
        // with the same `●` glyph as the response marker (e.g. `● high · /effort`,
        // `◐ medium · /effort`). The `·`-separated `/effort` segment is unique to
        // that chrome — genuine assistant prose mentioning /effort does not have
        // the `<level> · /effort` middot shape — so this never suppresses a real
        // message, and a false positive would only drop a preview anyway.
        if text.split('·').any(|seg| seg.trim().starts_with("/effort")) {
            return true;
        }
        if text.len() >= 2 {
            let mut chars = text.chars();
            if let Some(c) = chars.next() {
                if c.is_ascii_digit() && chars.next() == Some('.') {
                    return true;
                }
            }
        }
        false
    }

    /// Whether the response-marker line at `idx` is an in-flight tool/activity
    /// status line rather than a finished assistant message. Claude renders
    /// these with the `●` marker but they are transient UI chrome, e.g.:
    ///
    /// ```text
    /// ● Calling unc…
    /// ● Reading 1 file…
    /// ● Running 1 shell command…
    /// ● Searching for 1 pattern…
    /// ```
    ///
    /// Requires a spinner-terminating ellipsis (`<verb-ing>… [(…)]` — see
    /// `has_spinner_terminating_ellipsis`) AND one of two confirming signals:
    ///
    /// 1. a `⎿` tool-detail line beneath it (e.g. `● Calling unc, running 8
    ///    shell commands…` over `⎿  $ …`), or
    /// 2. the text opens with a concrete tool-action verb (`Calling unc…`,
    ///    `Reading 1 file…`, `Running 1 shell command…`, `Searching for 1
    ///    pattern…`) — these bare variants carry no `⎿` detail.
    ///
    /// The verb gate (rather than bare ellipsis) is deliberate: genuine
    /// assistant prose routinely trails off with `…` (`Here's the plan…`,
    /// `Let me think about this…`) and must remain a message — dropping it here
    /// would also break `extract_responses`-driven state detection
    /// (new-response / Errored→Working / activity-clear), not just the preview
    /// delta. `● Thinking` (no terminating ellipsis) is unaffected.
    ///
    /// A long multi-tool summary **wraps** at the terminal width, which puts the
    /// terminating `…` on the row below the marker:
    ///
    /// ```text
    /// ● Searching for 18 patterns, reading 6 files, … running 6 shell
    ///   commands…
    /// ```
    ///
    /// That variant is handled by a SEPARATE, stricter gate — see
    /// `wrapped_marker_is_inflight_tool_status`. The unwrapped path below is
    /// left exactly as it was.
    fn marker_is_inflight_tool_status(lines: &[&str], idx: usize, text: &str) -> bool {
        if Self::marker_is_timed_tool_status(lines, idx, text) {
            return true;
        }
        if !has_spinner_terminating_ellipsis(text) {
            return Self::wrapped_marker_is_inflight_tool_status(lines, idx, text);
        }
        let has_detail_beneath = lines[idx + 1..]
            .iter()
            .map(|l| l.trim())
            .find(|t| !t.is_empty())
            .is_some_and(|t| t.starts_with('⎿'));
        has_detail_beneath || Self::starts_with_tool_activity_verb(text)
    }

    /// Whether the marker line at `idx` is Claude Code's **description-style**
    /// render of a running tool call — the agent-written description plus an
    /// elapsed timer, with the tool detail directly beneath:
    ///
    /// ```text
    /// ● Running engine, trpc, mcp suites · 1m 41s
    ///   ⎿  $ cd app; pnpm vitest run tests/engine/ … (1m 41s)
    ///      (ctrl+b to run in background)
    /// ```
    ///
    /// It carries no spinner-terminating `…` and no `Name(args)`, so neither
    /// `classify_tool_call` nor either ellipsis-based status gate recognises it
    /// — it used to leak into the chat transcript as a grey assistant message
    /// and count as a genuinely-new response block for state detection.
    ///
    /// Three accepted signals, all gated on the `⎿` detail row being the first
    /// non-empty line beneath the marker *and its wrap continuations* (a `⎿`
    /// line only ever belongs to the bullet immediately above it, so this never
    /// reaches across to a different block):
    ///
    /// 1. the text ends with a `·`-separated elapsed timer (`· 1m 41s`) — prose
    ///    does not end that way; or
    /// 2. the detail body opens with `$ ` — a shell-command echo, only rendered
    ///    under a Bash tool bullet; or
    /// 3. see `is_bare_description_with_path_detail` — the EARLIEST frame of a
    ///    non-Bash tool call (Read/Grep-style), before even the timer has
    ///    painted, whose detail is a bare file path rather than a `$ ` echo.
    ///
    /// The description **wraps** on a narrow terminal, which carries the timer
    /// onto the row below and pushes the `⎿` a row further down, so both the
    /// timer test and the detail lookup run over the folded text (same fold as
    /// `wrapped_marker_is_inflight_tool_status` — see
    /// `join_wrapped_continuation`), not over the marker row alone.
    ///
    /// Signal 2 says nothing about the marker text, so on a partial repaint that
    /// blanks the Bash bullet's own row it could reach a prose line above. Prose
    /// is a *sentence*; a tool description is a fragment — so a folded text
    /// ending in sentence-final punctuation is rejected outright.
    fn marker_is_timed_tool_status(lines: &[&str], idx: usize, text: &str) -> bool {
        let (joined, after_wrap) = Self::join_wrapped_continuation_at(lines, idx, text);
        if joined
            .trim_end()
            .ends_with(['.', '!', '?', '。', '！', '？'])
        {
            return false;
        }
        let Some(detail) = lines[after_wrap..]
            .iter()
            .map(|l| l.trim())
            .find(|t| !t.is_empty())
            .and_then(|t| t.strip_prefix('⎿'))
        else {
            return false;
        };
        ends_with_elapsed_timer(&joined)
            || detail.trim_start().starts_with("$ ")
            || Self::is_bare_description_with_path_detail(&joined, detail)
    }

    /// Third signal for `marker_is_timed_tool_status`: the EARLIEST frame of a
    /// description-style tool call, before Claude Code has painted either the
    /// elapsed timer or (Bash-only) the `$ ` shell echo:
    ///
    /// ```text
    /// ● Finding buildSharedContext definition
    ///   ⎿  src/server/engine/lifecycle.ts
    /// ```
    ///
    /// Claude Code gerund-izes the live-status verb for this render — both its
    /// built-in tool verbs (`Read` → `Reading <path>`) and the agent's
    /// free-form Bash `description` field (`"Find X"` → `"Finding X"`) — so no
    /// fixed verb list stays future-proof; the marker's first word ending in
    /// `ing` is the generalisable signal instead.
    ///
    /// On its own that would also match real prose (`● Thinking`, see
    /// `marker_with_tool_detail_but_no_ellipsis_stays_message`), so it is
    /// required ALONGSIDE the `⎿` detail being a single, whitespace-free,
    /// path-shaped token: real tool detail here is a bare file path or match
    /// location, while prose detail (`"This one needs a moment…"`,
    /// `"3 files changed"`) is a phrase and always contains a space.
    fn is_bare_description_with_path_detail(text: &str, detail: &str) -> bool {
        let detail = detail.trim();
        let first_word = text.split_whitespace().next().unwrap_or("");
        let starts_with_gerund = first_word.len() > 3
            && first_word.starts_with(|c: char| c.is_ascii_uppercase())
            && first_word.ends_with("ing");
        starts_with_gerund
            && !detail.is_empty()
            && !detail.contains(char::is_whitespace)
            && (detail.contains('/') || detail.contains('.'))
    }

    /// Maximum wrapped continuation rows folded into a marker line. Four rows
    /// covers the observed 120-column capture (2 rows) with headroom for an
    /// 80-column terminal, and the fold stops at the first terminating `…`
    /// anyway, so the cap is only a backstop against runaway scanning.
    const MAX_WRAPPED_CONTINUATION_LINES: usize = 4;

    /// Minimum comma-separated tool-activity clauses required to call a
    /// *wrapped* marker line in-flight status.
    ///
    /// This is the whole reason the wrapped path is gated separately. Requiring
    /// the ellipsis on the marker line itself was doing a lot of work: it meant
    /// the shape being matched was unambiguous. Once the `…` is allowed to live
    /// rows away, a single tool-activity verb no longer discriminates — genuine
    /// prose like `● Reading the config now to see whether the timeout is set /
    /// there. Let me also check the env overrides…` would match and be
    /// suppressed, and a suppressed line disappears from state detection
    /// entirely, not just from the preview.
    ///
    /// Real wrapped status lines are *lists*: `Searching for 18 patterns,
    /// reading 6 files, listing 2 directories, calling unc, …, running 6 shell
    /// commands…` — five clauses that each open with a tool verb. Prose that
    /// merely starts with one has at most a single such clause. Two is the
    /// smallest threshold that separates them.
    ///
    /// The clause count alone is not sufficient — prose reaches two by
    /// coincidence (`Reading the diff carefully — it looks fine so far, /
    /// running low on ideas though honestly…`), so
    /// `wrapped_marker_is_inflight_tool_status` additionally requires a digit
    /// somewhere in the joined text. Every clause in a real summary is
    /// quantified (`6 files`, `2 directories`, `6 times`); prose of this shape
    /// carries no counts.
    const MIN_WRAPPED_TOOL_CLAUSES: usize = 2;

    /// Wrapped-line variant of `marker_is_inflight_tool_status`: the marker line
    /// carries no terminating `…` because it wrapped, so fold in the
    /// continuation rows and apply the stricter list-shape gate.
    ///
    /// Deliberately does NOT honour a `⎿` detail line as a confirming signal the
    /// way the unwrapped path does. Over there the `⎿` sits directly beneath a
    /// self-terminating status line; here it would only be reached across folded
    /// rows, where it stops being evidence about *this* line and starts
    /// suppressing wrapped prose that happens to precede a tool detail.
    fn wrapped_marker_is_inflight_tool_status(lines: &[&str], idx: usize, text: &str) -> bool {
        if !Self::starts_with_tool_activity_verb(text) {
            return false;
        }
        let joined = Self::join_wrapped_continuation(lines, idx, text);
        has_spinner_terminating_ellipsis(&joined)
            && Self::tool_activity_clause_count(&joined) >= Self::MIN_WRAPPED_TOOL_CLAUSES
            && joined.chars().any(|c| c.is_ascii_digit())
    }

    /// Count comma-separated clauses that open with a tool-activity verb.
    /// Case-insensitive on the first word: only the leading clause is
    /// capitalised (`Searching for …, reading 6 files, calling unc`).
    fn tool_activity_clause_count(text: &str) -> usize {
        text.split(',')
            .filter(|clause| {
                let first = clause.split_whitespace().next().unwrap_or("");
                TOOL_ACTIVITY_VERBS
                    .iter()
                    .any(|v| v.eq_ignore_ascii_case(first))
            })
            .count()
    }

    /// Join the marker text at `idx` with the rows it wrapped onto.
    ///
    /// A following row counts as a wrap continuation when it is non-empty and
    /// starts no new structural element (no response marker, `⎿`, `❯`, `⏵`, and
    /// not a separator), AND the row above it does not end in sentence-final
    /// punctuation — a terminal wrap breaks mid-clause, whereas prose lines that
    /// are separate thoughts end at `.`/`!`/`?`/`:`.
    ///
    /// Stops as soon as the joined text acquires a *terminating* `…`. Without
    /// that stop the fold would happily continue past the ellipsis, and since
    /// `has_spinner_terminating_ellipsis` requires the `…` to be trailing, the
    /// extra text would push it out of terminal position and defeat the whole
    /// check — the exact bug this function exists to fix, reintroduced one row
    /// lower down.
    fn join_wrapped_continuation(lines: &[&str], idx: usize, text: &str) -> String {
        Self::join_wrapped_continuation_at(lines, idx, text).0
    }

    /// `join_wrapped_continuation` plus the index of the first row the fold did
    /// NOT swallow — i.e. where the marker line's own block ends. Callers that
    /// need to look at what follows the (possibly wrapped) marker line must
    /// start there, not at `idx + 1`.
    fn join_wrapped_continuation_at(lines: &[&str], idx: usize, text: &str) -> (String, usize) {
        let mut joined = text.to_string();
        let mut next = idx + 1;
        while next < lines.len() && next - idx <= Self::MAX_WRAPPED_CONTINUATION_LINES {
            if has_spinner_terminating_ellipsis(&joined) {
                break;
            }
            if joined
                .trim_end()
                .ends_with(['.', '!', '?', ':', '。', '！', '？'])
            {
                break;
            }
            let trimmed = lines[next].trim();
            if trimmed.is_empty()
                || strip_response_marker(trimmed).is_some()
                || trimmed.starts_with(NOTICE_MARKER)
                || trimmed.starts_with('⎿')
                || trimmed.starts_with('⏵')
                || Self::starts_with_prompt(trimmed)
                || Self::is_separator(trimmed)
            {
                break;
            }
            // The `●` marker animates (it toggles with a blank), so a status
            // row sitting below genuine prose can arrive marker-less and look
            // exactly like a wrap continuation. Folding it upward would delete
            // the prose line above it. A real continuation resumes a clause the
            // row above left open — i.e. that row ends in a comma — so a
            // verb-leading row after a *closed* row is a new status line, not a
            // continuation of this one.
            if Self::starts_with_tool_activity_verb(trimmed) && !joined.trim_end().ends_with(',') {
                break;
            }
            joined.push(' ');
            joined.push_str(trimmed);
            next += 1;
        }
        (joined, next)
    }

    /// Whether `text` opens with one of Claude's tool-activity gerunds, used to
    /// recognise its in-flight tool-summary lines (`Calling …`, `Reading …`).
    /// Intentionally excludes generic gerunds like `Working`/`Thinking` that
    /// also begin genuine prose.
    fn starts_with_tool_activity_verb(text: &str) -> bool {
        let first = text.split([' ', ',']).next().unwrap_or("");
        TOOL_ACTIVITY_VERBS.contains(&first)
    }

    /// Whether the response-marker line at `idx` is a real assistant message —
    /// it carries a response marker and is NOT a tool call, UI chrome, or an
    /// in-flight tool/status line. Shared by `extract_responses` (to find
    /// message-block starts and ends) and `latest_response_is_current_turn`.
    fn is_message_marker_line(lines: &[&str], idx: usize) -> bool {
        match strip_response_marker(lines[idx].trim()) {
            Some(rest) => {
                let text = rest.trim();
                !(Self::classify_tool_call(text).is_some()
                    || Self::is_ui_chrome(text)
                    || Self::marker_is_inflight_tool_status(lines, idx, text))
            }
            None => false,
        }
    }

    fn starts_with_prompt(line: &str) -> bool {
        line.trim().starts_with(PROMPT_CHAR)
    }

    /// Footer that identifies an AskUserQuestion dialog.
    const ASK_USER_FOOTER: &str = "Enter to select";
    const ASK_USER_FOOTER2: &str = "Esc to cancel";

    /// Locate the AskUserQuestion footer and return its start line index (the
    /// body/footer boundary).
    ///
    /// Claude Code's footer reads
    /// `Enter to select · ↑/↓ to navigate · [n to add notes ·] Esc to cancel`.
    /// On a narrow terminal it wraps across adjacent rows, splitting the two
    /// anchor substrings onto different lines:
    ///
    /// ```text
    ///  Enter to select · ↑/↓ to navigate · n to add
    ///  notes · Esc to cancel
    /// ```
    ///
    /// Anchor on the `Enter to select` line and accept `Esc to cancel` on that
    /// line or within the next couple of rows. The `Enter to select` line is the
    /// body/footer boundary (dialog body ends there), so its index is returned.
    /// Single-line footers still work — the esc anchor is found on the same line.
    fn find_ask_user_footer(lines: &[&str]) -> Option<usize> {
        let enter_idx = lines
            .iter()
            .position(|l| l.contains(Self::ASK_USER_FOOTER))?;
        let esc_nearby = lines
            .iter()
            .skip(enter_idx)
            .take(3)
            .any(|l| l.contains(Self::ASK_USER_FOOTER2));
        esc_nearby.then_some(enter_idx)
    }

    /// Longest question title kept from a dialog's description, in bytes.
    const ASK_USER_TITLE_MAX_BYTES: usize = 200;

    /// Parse the AskUserQuestion dialog from a vt100 screen.
    /// Returns `Some(questions)` if the dialog is detected, `None` otherwise.
    /// Each returned question has a non-empty `options` list.
    fn parse_ask_user_dialog(screen: &str) -> Option<Vec<UserQuestion>> {
        let lines: Vec<&str> = screen.lines().collect();

        // Detect dialog by footer line(s) — tolerant of a footer that wraps
        // across adjacent rows on a narrow terminal.
        let footer_idx = Self::find_ask_user_footer(&lines)?;

        // Find the tab bar: line containing ☐ or ☒ checkboxes. Search only the
        // region above the footer — the tab bar always renders above it. A stray
        // ☐/☒ glyph below the footer must not be mistaken for the tab bar, else
        // `tab_line_idx + 1 > footer_idx` and the `lines[..]` slice below panics
        // with `start > end`. `position` is relative to the slice (start 0), so
        // the returned index is also the absolute line index.
        // Multi-question: "←  ☐ Title1  ☐ Title2  ✔ Submit  →"
        // Single-question: " ☐ Title"
        let tab_line_idx = lines[..footer_idx]
            .iter()
            .position(|l| l.contains('☐') || l.contains('☒'))?;
        let tab_line = lines[tab_line_idx];

        // Parse question titles from tab bar.
        let mut titles: Vec<String> = Vec::new();
        let mut rest = tab_line;
        while let Some(idx) = rest.find('☐').or_else(|| rest.find('☒')) {
            rest = &rest[idx + '☐'.len_utf8()..];
            // Title ends at the next ☐, ☒, or ✔
            let end = rest
                .find('☐')
                .or_else(|| rest.find('☒'))
                .or_else(|| rest.find('✔'))
                .unwrap_or(rest.len());
            let title = rest[..end].trim().to_string();
            if !title.is_empty() {
                titles.push(title);
            }
            rest = &rest[end..];
        }

        if titles.is_empty() {
            return None;
        }

        // Parse options: numbered lines like "❯ 1. Label" or "  2. Label",
        // followed by an optional indented description line.
        //
        // When a detail panel is shown to the right of the options, the plain
        // text has both columns on the same line separated by whitespace.
        // We strip everything after 3+ consecutive spaces to isolate the label.
        let body = &lines[tab_line_idx + 1..footer_idx];
        let mut options = Vec::new();
        // Multi-select questions render each option with a leading checkbox
        // (`[ ]`/`[✔]`); single-select options have none. We track whether any
        // option carried a checkbox to mark the whole question as multi-select.
        let mut multi_select = false;
        let mut i = 0;
        while i < body.len() {
            let trimmed = body[i].trim().trim_start_matches(PROMPT_CHAR).trim();
            if let Some(after_digit) = trimmed
                .strip_prefix(|c: char| c.is_ascii_digit())
                .and_then(|s| s.strip_prefix('.'))
            {
                // Strip right-column content (side panel) separated by 3+ spaces.
                let raw_label = after_digit.trim();
                let label = match raw_label.find("   ") {
                    Some(gap) => raw_label[..gap].trim(),
                    None => raw_label,
                };
                // Strip a leading checkbox token (`[ ]`/`[✔]`) for multi-select
                // options and record its checked state.
                let (checkbox, label) = Self::strip_checkbox_prefix(label);
                let num: u32 = trimmed
                    .chars()
                    .take_while(|c| c.is_ascii_digit())
                    .collect::<String>()
                    .parse()
                    .unwrap_or(0);
                if num > 0 && !label.is_empty() {
                    // Check for a description line following the option.
                    // Skip lines that are right-column panel content (start far to
                    // the right) or contain box-drawing / bullet chars.
                    let mut full_label = label.to_string();
                    if i + 1 < body.len() {
                        let next_raw = body[i + 1];
                        let next = next_raw.trim();
                        let is_next_option = next
                            .trim_start_matches(PROMPT_CHAR)
                            .trim()
                            .strip_prefix(|c: char| c.is_ascii_digit())
                            .and_then(|s| s.strip_prefix('.'))
                            .is_some();
                        // Indentation of the description relative to line start.
                        // Options are left-aligned (~col 2-6); side panel starts much
                        // further right. Reject lines indented >20 chars.
                        let indent = next_raw.len() - next_raw.trim_start().len();
                        let is_panel_content = indent > 20
                            || next.starts_with('•')
                            || next.starts_with('─')
                            || next.starts_with('│');
                        // The "Next" button renders directly below the last option
                        // (the free-text "Type something" row) as `     Next` — or
                        // `❯    Next` when the cursor sits on it. It is a control,
                        // not a description, so it must not be glued onto the label.
                        let is_next_button = {
                            let t = next.trim_start_matches(PROMPT_CHAR).trim();
                            t.is_empty() || t == "Next"
                        };
                        if !next.is_empty()
                            && !is_next_option
                            && !is_panel_content
                            && !is_next_button
                        {
                            // Also strip side-panel content from the description line.
                            let desc = match next.find("   ") {
                                Some(gap) => next[..gap].trim(),
                                None => next,
                            };
                            if !desc.is_empty() {
                                full_label = format!("{full_label} — {desc}");
                            }
                            i += 1; // skip the description line
                        }
                    }

                    let is_free_text = full_label.to_lowercase().contains("type something");
                    if full_label.to_lowercase().contains("submit answers")
                        || full_label.to_lowercase() == "cancel"
                        || full_label.to_lowercase().contains("chat about this")
                    {
                        i += 1;
                        continue;
                    }
                    if checkbox.is_some() {
                        multi_select = true;
                    }
                    options.push(QuestionOption {
                        number: num,
                        label: full_label,
                        is_free_text,
                        checked: checkbox.unwrap_or(false),
                    });
                }
            }
            i += 1;
        }

        if options.is_empty() {
            return None;
        }

        // Build the title for the active question. Try matching the description
        // text (between tab bar and first option) to a tab title; if no match,
        // use the description itself (more informative than a generic label).
        // A notice-style dialog (Claude's model-switch prompt) frames the
        // question text in a box whose left `│` border lands on each row.
        let description: String = lines[tab_line_idx + 1..footer_idx]
            .iter()
            .map(|l| {
                let l = l.trim();
                l.strip_prefix('│').map_or(l, str::trim)
            })
            .take_while(|l| {
                let t = l.trim_start_matches(PROMPT_CHAR).trim();
                !(t.starts_with(|c: char| c.is_ascii_digit()) && t.contains('.'))
            })
            .filter(|l| !l.is_empty())
            .collect::<Vec<_>>()
            .join(" ");

        // Always prefer the description (actual question text) over the short
        // tab label — it gives the user context about what's being asked.
        let active_title = if description.is_empty() {
            titles[0].clone()
        } else if description.len() > Self::ASK_USER_TITLE_MAX_BYTES {
            let mut cut = Self::ASK_USER_TITLE_MAX_BYTES;
            while !description.is_char_boundary(cut) {
                cut -= 1;
            }
            format!("{}…", &description[..cut])
        } else {
            description
        };

        let questions = vec![UserQuestion {
            title: active_title,
            options,
            multi_select,
        }];

        Some(questions)
    }

    /// Strip a leading checkbox token (`[ ]`, `[✔]`, `[x]`, …) from a
    /// multi-select option label. Returns `(Some(checked), rest)` when a
    /// checkbox was present, or `(None, original)` when it was not (the
    /// single-select case, where options have no checkbox).
    fn strip_checkbox_prefix(s: &str) -> (Option<bool>, &str) {
        let trimmed = s.trim_start();
        for (token, checked) in [
            ("[ ]", false),
            ("[]", false),
            ("[✔]", true),
            ("[✓]", true),
            ("[x]", true),
            ("[X]", true),
        ] {
            if let Some(rest) = trimmed.strip_prefix(token) {
                return (Some(checked), rest.trim_start());
            }
        }
        (None, s)
    }

    /// Count question tabs in an AskUserQuestion dialog (from ☐/☒ in the tab bar).
    fn count_ask_user_tabs(screen: &str) -> usize {
        let lines: Vec<&str> = screen.lines().collect();
        if Self::find_ask_user_footer(&lines).is_none() {
            return 0;
        }
        let Some(tab_line) = lines.iter().find(|l| l.contains('☐') || l.contains('☒')) else {
            return 0;
        };
        let mut count = 0;
        let mut rest = *tab_line;
        while let Some(idx) = rest.find('☐').or_else(|| rest.find('☒')) {
            rest = &rest[idx + '☐'.len_utf8()..];
            let end = rest
                .find('☐')
                .or_else(|| rest.find('☒'))
                .or_else(|| rest.find('✔'))
                .unwrap_or(rest.len());
            let title = rest[..end].trim();
            if !title.is_empty() {
                count += 1;
            }
            rest = &rest[end..];
        }
        count
    }

    /// Anchor phrases identifying Claude's inline session-survey prompts — the
    /// single-keystroke `key: Label` prompts that are surfaced to the user as a
    /// [`FeedbackRequest`]. Claude runs the survey as a two-step flow: the
    /// quality question, then (once answered) the transcript-sharing question.
    ///
    /// ```text
    /// ● How is Claude doing this session? (optional)
    ///   1: Bad    2: Fine   3: Good   0: Dismiss
    ///
    /// ● Can Anthropic look at your session transcript to help us improve Claude Code?
    ///   Learn more: https://code.claude.com/docs/en/data-usage#session-quality-surveys
    ///   y: Yes    n: No     d: Don't ask again
    /// ```
    ///
    /// These anchors are the ONLY trigger for [`Self::parse_feedback_request`],
    /// which is what keeps the permissive inline-option parser from firing on
    /// ordinary prose — so each anchor must be a phrase that cannot plausibly
    /// occur in an assistant message. Also consulted by [`Self::is_ui_chrome`],
    /// so a surfaced prompt never also becomes the `Responding` preview.
    const SURVEY_ANCHORS: &'static [&'static str] =
        &["doing this session", "look at your session transcript"];

    /// Whether `text` carries a survey anchor phrase (case-insensitive).
    fn is_survey_anchor(text: &str) -> bool {
        let lower = text.to_lowercase();
        Self::SURVEY_ANCHORS.iter().any(|a| lower.contains(a))
    }

    /// Parse inline `key: Label` options from a single line, e.g.
    /// `  1: Bad    2: Fine   3: Good   0: Dismiss` or
    /// `  y: Yes    n: No     d: Don't ask again`.
    ///
    /// A key is a SINGLE alphanumeric char followed by `:` — that shape is what
    /// separates an option row from prose like `Learn more: https://…` (multi-char
    /// key) without needing a special case for it. Returns an empty vec for any
    /// line that is not an option row.
    fn parse_inline_options(line: &str) -> Vec<FeedbackOption> {
        let mut options = Vec::new();
        let mut rest = line;
        loop {
            rest = rest.trim_start();
            if rest.is_empty() {
                break;
            }
            // Match a single alphanumeric key followed by ':'.
            let Some(first) = rest.chars().next() else {
                break;
            };
            if !first.is_ascii_alphanumeric() {
                break;
            }
            let after_key = &rest[first.len_utf8()..];
            let Some(after_colon) = after_key.strip_prefix(':') else {
                break;
            };
            let key = first.to_string();
            let after_colon = after_colon.trim_start();
            // Label extends until the next `<alnum>:` token that starts a word,
            // or to end of line.
            let label_end = after_colon
                .char_indices()
                .find(|(i, c)| {
                    c.is_ascii_alphanumeric()
                        && *i > 0
                        && after_colon
                            .get(i + c.len_utf8()..)
                            .is_some_and(|s| s.starts_with(':'))
                        && after_colon[..*i]
                            .chars()
                            .last()
                            .is_some_and(|prev| prev.is_whitespace())
                })
                .map(|(i, _)| i)
                .unwrap_or(after_colon.len());
            let label = after_colon[..label_end].trim().to_string();
            if !label.is_empty() {
                options.push(FeedbackOption { key, label });
            }
            rest = &after_colon[label_end..];
        }
        options
    }

    /// Parse an inline session-survey prompt from a vt100 screen.
    ///
    /// Triggers on [`Self::SURVEY_ANCHORS`] and parses the inline `key: Label`
    /// option row that follows the question. The options row is not always the
    /// next line — the transcript-sharing prompt puts a `Learn more: …` line in
    /// between — so this scans the next few lines for the first that parses as
    /// an option row, stopping at a separator (the composer box).
    fn parse_feedback_request(screen: &str) -> Option<FeedbackRequest> {
        Self::survey_candidate(screen, false)
    }

    fn survey_candidate(screen: &str, require_live: bool) -> Option<FeedbackRequest> {
        /// How far below the question line to look for the option row.
        const OPTIONS_SEARCH_WINDOW: usize = 4;

        let lines: Vec<&str> = screen.lines().collect();

        // Negative guard: not a survey prompt if AskUserQuestion footer is present.
        if lines.iter().any(|l| {
            let t = l.trim();
            t.contains(Self::ASK_USER_FOOTER) && t.contains(Self::ASK_USER_FOOTER2)
        }) {
            return None;
        }

        // Find the question line (case-insensitive), scanning from the BOTTOM.
        // The live prompt is always the lowest thing on screen above the
        // composer, so if the survey text also appears higher up as quoted
        // scrollback (a task prompt that pastes the prompt verbatim, a review
        // of this very code), the real one still wins.
        let q_idx = lines.iter().rposition(|l| Self::is_survey_anchor(l))?;

        // Extract the question text — strip leading marker and whitespace.
        let raw_question = lines[q_idx].trim();
        // Strip common marker prefixes (●, ⏺, or other bullet-like chars).
        let question = raw_question
            .trim_start_matches(|c: char| !c.is_ascii_alphanumeric() && c != '(')
            .trim()
            .to_string();
        if question.is_empty() {
            return None;
        }

        // Scan the lines below the question for the first that parses as an
        // inline option row. Bounded, and stops at the composer separator so a
        // prompt with no options can never reach unrelated screen content.
        let (offset, options) = lines[q_idx + 1..]
            .iter()
            .take(OPTIONS_SEARCH_WINDOW)
            .take_while(|l| !Self::is_separator(l.trim()))
            .map(|l| Self::parse_inline_options(l.trim()))
            .enumerate()
            .find(|(_, opts)| !opts.is_empty())?;

        if require_live {
            let keys = if question.to_ascii_lowercase().contains("doing this session") {
                &["1", "2", "3", "0"][..]
            } else {
                &["y", "n", "d"][..]
            };
            // A live survey sits immediately above the composer. History and
            // incomplete repaints are not safe keystroke targets.
            let mut below = lines[q_idx + offset + 2..]
                .iter()
                .map(|l| l.trim())
                .filter(|l| !l.is_empty() && !l.starts_with("new task? /clear to save "));
            if !raw_question.starts_with(is_response_marker_char)
                || !options
                    .iter()
                    .map(|o| o.key.as_str())
                    .eq(keys.iter().copied())
                || !below.next().is_some_and(Self::is_separator)
                || !below.next().is_some_and(|l| l.starts_with(PROMPT_CHAR))
                || below.any(Self::starts_with_prompt)
            {
                return None;
            }
        }

        Some(FeedbackRequest { question, options })
    }
}

impl ScreenParser for ClaudeScreenParser {
    /// Strip Claude Code's autosuggestion placeholder (e.g. `Try "fix lint
    /// errors"`) from the prompt line. The CLI renders the suggestion as
    /// real cell text (no dim attribute) but parks the cursor block on the
    /// FIRST character of the placeholder — `screen.contents()` cannot tell
    /// the placeholder apart from typed input. We detect it via the inverse
    /// SGR cell at the cursor position: when the cursor sits on a non-blank
    /// cell at the start of a `❯`-prefixed row, the row is a placeholder.
    /// Real typed input keeps the cursor at the *end* of the text, on a
    /// blank cell.
    fn sanitize_screen(&self, screen: &vt100::Screen) -> String {
        let contents = match detect_right_panel_column(screen) {
            // The ordinary single-column screen, and the only shape once the
            // global-config key has landed: hand back `contents()` untouched
            // so nothing downstream sees a re-rendered screen.
            None => screen.contents(),
            // A right-hand panel is mounted. Rebuild every row from the cells
            // left of its edge, so no parse downstream can read panel text as
            // transcript.
            Some(panel_col) => {
                let (rows, _) = screen.size();
                let mut out: Vec<String> = (0..rows)
                    .map(|row| row_text(screen, row, panel_col).trim_end().to_string())
                    .collect();
                while out.last().is_some_and(|line| line.is_empty()) {
                    out.pop();
                }
                out.join("\n")
            }
        };
        let Some(placeholder_row) = detect_placeholder_row(screen) else {
            return contents;
        };
        let mut out = String::with_capacity(contents.len());
        for (i, line) in contents.lines().enumerate() {
            if i == placeholder_row as usize {
                out.push_str(PROMPT_CHAR);
            } else {
                out.push_str(line);
            }
            out.push('\n');
        }
        if !contents.ends_with('\n') {
            out.pop();
        }
        out
    }

    fn extract_content(&self, screen: &str) -> String {
        let lines: Vec<&str> = screen.lines().collect();

        // Find separators and prompt from the bottom. Expected layout:
        //   content | separator | ❯ input | separator | status bar
        // When the upper separator scrolls off, fall back to the prompt
        // line or status bar marker as the content boundary.
        let separators: Vec<usize> = lines
            .iter()
            .enumerate()
            .rev()
            .filter(|(_, l)| Self::is_separator(l.trim()))
            .map(|(i, _)| i)
            .take(2)
            .collect();

        let content_end = if separators.len() == 2 {
            // Normal case: upper separator is content boundary.
            separators[1]
        } else {
            // Fallback: find the last prompt line (❯) or status marker (⏵)
            // scanning from the bottom, then use the line above it.
            let fallback = lines
                .iter()
                .enumerate()
                .rev()
                .find(|(_, l)| {
                    let t = l.trim();
                    Self::starts_with_prompt(t) || t.starts_with('⏵')
                })
                .map(|(i, _)| i);

            if let Some(prompt_idx) = fallback {
                // Content ends at the separator above the prompt, or the prompt itself.
                separators
                    .first()
                    .copied()
                    .filter(|&s| s < prompt_idx)
                    .unwrap_or(prompt_idx)
            } else if separators.len() == 1 {
                separators[0]
            } else {
                lines.len()
            }
        };

        lines[..content_end]
            .iter()
            .map(|l| l.trim_end())
            .collect::<Vec<_>>()
            .join("\n")
    }

    fn is_idle(&self, content: &str) -> bool {
        // A live banner that only a human can answer (sign-in, credits,
        // context, policy) keeps the error state even after the idle timer
        // expires: the empty prompt below it is not recovery. A later
        // response/spinner makes the banner stale, and confirming input
        // written after the error clears Errored via note_delivery_confirmed.
        // Confirming the input the error answered does not.
        if content
            .lines()
            .rev()
            .find_map(|line| self.classify_error(line))
            .is_some_and(|error| error.kind.awaits_human())
            && !self.error_banner_is_stale(content)
        {
            return false;
        }
        self.is_idle_past_error_hold(content)
    }

    fn is_idle_past_error_hold(&self, content: &str) -> bool {
        // Never idle while an active spinner (thinking, compacting, etc.)
        // is visible — the empty prompt is misleading during these operations.
        if ClaudeScreenParser::has_active_spinner_line(content) {
            return false;
        }
        // Never idle while background tasks (shells, monitors) are still
        // running — the empty prompt appears but the agent is waiting for
        // background work to finish. The status bar shows "↓ to manage"
        // when background tasks are active.
        if content.lines().any(|l| {
            let t = l.trim();
            t.starts_with('⏵') && t.contains("to manage")
        }) {
            return false;
        }
        // Never idle while a background *agent* (a backgrounded `Agent(...)`
        // subagent) is still running. Unlike shells/monitors, a backgrounded
        // agent does not put "↓ to manage" on the `⏵⏵` bypass line — instead
        // Claude Code shows `✻ Waiting for N background agent(s) to finish`
        // above the input and a `◯ <agent> … ↓ Nk tokens` manager panel below
        // it. Once the main prompt settles empty, the checks above miss this
        // case and the busy session is wrongly reported idle.
        if ClaudeScreenParser::has_background_agent_running(content) {
            return false;
        }
        content.lines().any(|l| {
            let trimmed = l.trim();
            trimmed.strip_prefix(PROMPT_CHAR).is_some_and(|rest| {
                // Idle prompt: ❯ followed by whitespace only (no user-typed text).
                // On wide terminals (250 cols), unrelated TUI content from the
                // far right of other rows can appear on the same vt100 line, so
                // we only check the first 20 chars after the prompt marker.
                let nearby: String = rest.chars().take(20).collect();
                nearby.trim().is_empty()
            })
        })
    }

    fn classify_error(&self, line: &str) -> Option<AgentError> {
        let trimmed = line.trim();
        if ClaudeScreenParser::is_spinner_noise(trimmed) {
            return None;
        }

        if let Some(body) = strip_response_marker(trimmed)
            .or_else(|| trimmed.strip_prefix('⎿'))
            .map(str::trim_start)
        {
            if let Some(kind) = credential_banner_kind(body) {
                return Some(AgentError {
                    kind,
                    provider_code: None,
                    message: Some(error_classify::truncate_scalars(
                        body,
                        error_classify::ERROR_MESSAGE_MAX_CHARS,
                    )),
                });
            }
        }

        // Error-kind patterns, shared by the `●`-bullet and `⎿`-tool-result
        // forms below: the specific detail (`overloaded`, `rate limit`, …)
        // selects the kind; anything else falls back to a generic `api_error`.
        let patterns = [
            ("overloaded", AgentErrorKind::Overloaded),
            ("error 529", AgentErrorKind::Overloaded),
            ("rate limit", AgentErrorKind::RateLimited),
            ("network error", AgentErrorKind::Network),
            ("connection error", AgentErrorKind::Network),
            ("connection refused", AgentErrorKind::Network),
            ("connection timed out", AgentErrorKind::Network),
            ("connection reset", AgentErrorKind::Network),
        ];

        // `●`-bullet API-error banners. Unlike ordinary CLI errors (rendered as
        // ⎿ tool-result lines), Claude Code renders provider-side API failures
        // as a `●` response bullet, e.g.
        //   "API Error: 500 Internal server error. This is a server-side issue …"
        //   "API Error: 529 Overloaded. This is a server-side issue …"
        //   "API Error: Connection closed mid-response. The response above may
        //    be incomplete."
        // The turn then halts (settles at an idle prompt, or auto-retries).
        // Without classifying these the error is invisible: the agent is
        // mis-read as Idle and the control plane fires an idle-nudge instead of
        // recovering it. Detect before the ⎿ gate; `is_ui_chrome` excludes the
        // same line from message extraction so it neither becomes the
        // `Responding` preview nor counts as a genuinely-new response block.
        if let Some(body) = bullet_api_error_body(line) {
            return Some(api_error_frame(&body));
        }
        // `●`-bullet quota auto-continue notice (see
        // `is_quota_auto_continue_notice`). The reset is read in the runtime's
        // zone here; the detector's `QuotaResetFreeze` re-reads it in the agent
        // CLI's zone. `continuing automatically shortly` means the reset already
        // passed and the CLI is about to continue, so it is not a block: a
        // reset-less quota error would ask a person to restart the agent.
        if let Some(body) = strip_response_marker(trimmed)
            .map(str::trim_start)
            .filter(|body| is_quota_auto_continue_notice(body))
        {
            let reset = match claude_reset_parse::parse_auto_continue_at(
                &body.to_lowercase(),
                chrono::Utc::now(),
                &claude_reset_parse::ResetZone::Local,
            )? {
                claude_reset_parse::AutoContinueWhen::Shortly => return None,
                claude_reset_parse::AutoContinueWhen::At(reset) => reset,
            };
            return Some(AgentError {
                kind: AgentErrorKind::QuotaExceeded(reset),
                provider_code: None,
                message: Some(error_classify::truncate_scalars(
                    body,
                    error_classify::ERROR_MESSAGE_MAX_CHARS,
                )),
            });
        }
        // Belt-and-suspenders fallback for the mid-response connection drop,
        // in case a repaint wraps it away from a leading `●` marker: match the
        // distinctive "response above may be incomplete" phrasing anywhere.
        let lower = line.to_lowercase();
        if lower.contains("api error") && lower.contains("response above may be incomplete") {
            return Some(api_error_frame(&lower));
        }
        // Outside the confirmed credential/API banners above, CLI errors use
        // ⎿-prefixed lines (tool-result / system-message output). Other lines
        // are assistant text, user input, coordinator relay messages, or tool
        // output — all of which may mention error keywords without being errors.
        if !trimmed.starts_with('⎿') {
            return None;
        }
        // The `⎿` marker prefixes ALL tool output, not just error banners: grep
        // results, file reads, and Bash command echoes (`⎿  $ …`) are rendered
        // the same way. Such output legitimately contains error keywords as
        // substrings — an agent grepping this codebase for `Overloaded`,
        // `rate limit`, or `api_error` prints those words on a `⎿` line without
        // being in error. A genuine CLI error instead renders the error text as
        // the *primary content* of the line: the error label begins the body
        // (`⎿  You've hit your limit …`, `⎿  API Error: 500 {…}`,
        // `⎿  API Error: Connection error.`). So classification is anchored to
        // the START of the line body (after the marker and leading whitespace,
        // incl. the U+00A0 no-break space the CLI inserts), not matched anywhere.
        // (`lower` — the whole-line lowercase — is declared above for the
        // pre-`⎿` connection-drop check and reused for quota reset parsing.)
        let trimmed_body = trimmed.strip_prefix('⎿').unwrap_or(trimmed).trim_start();
        let body_lower = trimmed_body.to_lowercase();

        // Quota exceeded gets special handling: we parse the reset time from
        // the same line (e.g. "resets 7pm (UTC)"). Claude Code has used three
        // wordings, all of which begin the banner body with the pronoun:
        // "You're out of extra usage · resets …" (older builds),
        // "You've hit your limit · resets …", and
        // "You've hit your session limit · resets …" (newer builds). Anchoring
        // to a leading "you" keeps a grep/doc line that merely mentions these
        // words (e.g. "docs/limits.md:5: when you hit your limit it resets")
        // from being misread as a live quota halt.
        if body_lower.starts_with("you")
            && (body_lower.contains("out of extra usage")
                || (body_lower.contains("hit your")
                    && body_lower.contains("limit")
                    && body_lower.contains("resets")))
        {
            let reset_time = claude_reset_parse::parse_reset_line(&lower);
            return Some(AgentError {
                kind: AgentErrorKind::QuotaExceeded(reset_time),
                // A quota banner is not an `API Error:` frame, so it carries no
                // `api_error` discriminant — which is what keeps the
                // connection-drop nudge (armed on that code) away from a quota
                // park that has its own gated auto-resume.
                provider_code: None,
                message: Some(error_classify::truncate_scalars(
                    trimmed_body,
                    error_classify::ERROR_MESSAGE_MAX_CHARS,
                )),
            });
        }

        // A genuine API/transport error renders the label at the start of the
        // body: "⎿  API Error: <detail>", with or without a JSON body
        // (e.g. "API Error: 500 {…}", "API Error: Connection error."). The
        // "API Error:" prefix already confirms a real error frame (tool output
        // begins with a path or `$`, not the label), so it is safe to look
        // *inside* the detail for the specific kind (overloaded/rate limit/
        // network/…) and fall back to a generic api_error otherwise.
        if body_lower.starts_with("api error:") {
            return Some(api_error_frame(&body_lower));
        }

        // Bare error lines carry the keyword at the very start of the body.
        // This loop is the GATE, not a lookup: `starts_with` on a curated
        // keyword is the entire decision that a `⎿` line is an error at all.
        // Handing every `⎿` line to the shared classifier instead would turn
        // each grep hit and `⎿  $ …` command echo into an `Errored`
        // transition. The keyword that fired the gate is also the most
        // specific thing known about the line, so it names the kind directly.
        for (sub, kind) in &patterns {
            if body_lower.starts_with(sub) {
                return Some(AgentError {
                    kind: kind.clone(),
                    provider_code: None,
                    message: Some(error_classify::truncate_scalars(
                        trimmed_body,
                        error_classify::ERROR_MESSAGE_MAX_CHARS,
                    )),
                });
            }
        }
        None
    }

    fn extract_responses(&self, content: &str) -> Vec<String> {
        let lines: Vec<&str> = content.lines().collect();

        // Find response-marker-prefixed lines that are actual messages
        // (not tool calls / chrome / in-flight status).
        let msg_starts: Vec<usize> = (0..lines.len())
            .filter(|&i| Self::is_message_marker_line(&lines, i))
            .collect();

        let mut blocks = Vec::new();
        for (bi, &start) in msg_starts.iter().enumerate() {
            let end = msg_starts.get(bi + 1).copied().unwrap_or(lines.len());
            let mut block_lines: Vec<&str> = Vec::new();
            for (i, line) in lines[start..end]
                .iter()
                .enumerate()
                .map(|(o, l)| (start + o, l))
            {
                let trimmed = line.trim();
                if let Some(rest) = strip_response_marker(trimmed) {
                    if !Self::is_message_marker_line(&lines, i) {
                        break;
                    }
                    let text = rest.trim();
                    if !text.is_empty() {
                        block_lines.push(text);
                    }
                    continue;
                }
                if trimmed.starts_with('⎿')
                    || trimmed.starts_with(NOTICE_MARKER)
                    || Self::is_separator(trimmed)
                    || Self::starts_with_prompt(trimmed)
                    || trimmed.starts_with('⏵')
                {
                    break;
                }
                if Self::is_spinner_noise(trimmed) {
                    continue;
                }
                if !trimmed.is_empty() {
                    block_lines.push(trimmed);
                }
            }
            let text = block_lines.join("\n");
            if !text.is_empty() {
                blocks.push(text);
            }
        }
        blocks
    }

    fn latest_response_is_current_turn(&self, content: &str) -> bool {
        let lines: Vec<&str> = content.lines().collect();

        // Last real assistant-message marker line (the start of the block
        // extract_responses would return as latest). Nothing to gate if absent.
        let Some(last_msg_idx) = (0..lines.len())
            .rev()
            .find(|&i| Self::is_message_marker_line(&lines, i))
        else {
            return true;
        };

        // `content` is the transcript area only — `extract_content` has already
        // stripped the live input prompt and status bar — so every `❯ <text>`
        // line here is a *submitted* user message echoed into the transcript
        // (a half-typed `❯ /effort` in the live box never reaches this text).
        // One appearing after the latest assistant block means the user has
        // begun a new, as-yet-unanswered turn, so that block is stale.
        !lines[last_msg_idx + 1..].iter().any(|l| {
            l.trim()
                .strip_prefix(PROMPT_CHAR)
                .is_some_and(|rest| !rest.trim().is_empty())
        })
    }

    fn classify_tool_call(&self, text: &str) -> Option<WorkingActivity> {
        ClaudeScreenParser::classify_tool_call(text)
    }

    fn classify_tool_call_with_context(
        &self,
        lines: &[&str],
        line_idx: usize,
        text: &str,
    ) -> Option<WorkingActivity> {
        ClaudeScreenParser::classify_tool_call(text).or_else(|| {
            ClaudeScreenParser::classify_timed_tool_status_tool_call(lines, line_idx, text)
        })
    }

    fn activity_line_identity<'a>(&self, text: &'a str) -> std::borrow::Cow<'a, str> {
        std::borrow::Cow::Borrowed(strip_elapsed_timer_suffix(text))
    }

    fn detect_ask_user(&self, screen: &str) -> Option<Vec<UserQuestion>> {
        ClaudeScreenParser::parse_ask_user_dialog(screen)
    }

    fn count_ask_user_tabs(&self, screen: &str) -> usize {
        ClaudeScreenParser::count_ask_user_tabs(screen)
    }

    fn detect_compacting(&self, screen: &str) -> bool {
        ClaudeScreenParser::has_compacting_line(screen)
    }

    fn detect_retrying(&self, screen: &str) -> Option<WorkingActivity> {
        let lines: Vec<&str> = screen.lines().collect();
        // Locate the last retry status line on screen.
        let idx = lines
            .iter()
            .rposition(|l| parse_api_error_retry_line(l).is_some())?;
        // Stale-scrollback guard (mirrors `has_active_spinner_line`'s
        // later-message rejection): if a response/tool-call bullet (`●`/`⏺`) or a
        // non-empty typed `❯ <text>` prompt appears BELOW the retry line, the
        // agent has moved past it — the retry line is history, not the live
        // state, so it must not force `Retrying`. An empty `❯` prompt, the
        // separators and the status bar below it are fine (that is exactly the
        // active-retry layout).
        let superseded = lines[idx + 1..].iter().any(|l| {
            let t = l.trim();
            if t.chars().next().is_some_and(is_response_marker_char) {
                return true;
            }
            matches!(t.strip_prefix(PROMPT_CHAR), Some(rest) if !rest.trim().is_empty())
        });
        if superseded {
            return None;
        }
        let (reason, attempt, max) = parse_api_error_retry_line(lines[idx])?;
        Some(WorkingActivity::Retrying {
            reason,
            attempt,
            max,
        })
    }

    fn detect_feedback_request(&self, screen: &str) -> Option<FeedbackRequest> {
        Self::survey_candidate(screen, true)
    }

    fn detect_background_tasks(&self, screen: &str) -> bool {
        screen.lines().any(|l| {
            let t = l.trim();
            t.starts_with('⏵') && t.contains("to manage")
        })
    }

    fn detect_background_agent(&self, screen: &str) -> bool {
        ClaudeScreenParser::has_background_agent_running(screen)
    }

    /// Claude's permission prompt: `Do you want to proceed?` in the live region
    /// below the last full-width rule, with the `… Tab to amend …` footer at
    /// its bottom (possibly wrapped). Summarised as its header (`Bash command · from the
    /// general-purpose agent`) plus Claude's reason, the `│` block directly
    /// above the question (joined across wrapped rows), when the prompt
    /// carries one. An ask-rule prompt has none.
    fn pending_permission_prompt(&self, screen: &str) -> Option<String> {
        let region = DialogHandler::live_region(screen);
        if !DialogHandler::footer_contains(&region.to_lowercase(), "tab to amend") {
            return None;
        }
        let lines = DialogHandler::logical_lines(&region);
        let question = lines
            .iter()
            .position(|(line, _)| line.to_lowercase().starts_with("do you want to proceed?"))?;
        let (header, _) = lines.first()?;
        let reason = question
            .checked_sub(1)
            .filter(|&above| above > 0 && lines[above].1)
            .map(|above| lines[above].0.as_str());
        Some(match reason {
            Some(reason) => format!("{header}: {reason}"),
            None => header.clone(),
        })
    }

    fn error_banner_is_stale(&self, content: &str) -> bool {
        let lines: Vec<&str> = content.lines().collect();
        // Locate the last line `classify_error` would flag as an error, of any
        // kind (quota banner, overloaded, network, api error, …). Keying off
        // `classify_error` keeps this in lockstep with what the detector treats
        // as an error, so the staleness check covers every error the detector
        // can enter — not only quota.
        let error_idx = lines.iter().rposition(|l| self.classify_error(l).is_some());
        let Some(error_idx) = error_idx else {
            return false;
        };
        // The error is stale scrollback when the agent produced legitimate
        // output *after* it: a response/tool-call bullet (`●`/`⏺`) below the
        // error line means a new turn streamed past it (covers the
        // idle-after-recovery case where no spinner remains), and an active
        // spinner (thinking/compacting) or an auto-retry status line below it
        // means it is still working right now. Both checks are anchored to lines
        // below the error line: a spinner that lingers *above* a freshly-rendered
        // genuine error must not suppress it. A genuine, unrecovered halt has the
        // error (or its dialog) as the newest content with nothing working below.
        let below = &lines[error_idx + 1..];
        // Footer chrome can carry the same response marker (● high · /effort)
        // without representing new output or recovery.
        let response_after_error = below.iter().any(|line| {
            strip_response_marker(line.trim()).is_some_and(|body| !Self::is_ui_chrome(body.trim()))
        });
        // Scan the below lines directly for an active spinner / retry line rather
        // than via `has_active_spinner_line`: that helper re-derives a content
        // boundary from whatever slice it is handed, and an intervening
        // `❯ <text>` conversation echo (a submitted user message / control-plane
        // nudge that sits between the error banner and the live spinner) would be
        // mistaken for the input prompt and truncate the scan before the spinner
        // that follows it. Here `content` is already the transcript area, so a
        // real spinner line anywhere below the error is genuine live work.
        let active_after_error = below.iter().any(|l| {
            let t = l.trim();
            if t.len() <= 1 {
                return false;
            }
            // Static chrome that passes `is_spinner_noise` but is not live work.
            if t.starts_with('…')
                || t.contains("ctrl+o to expand")
                || t.to_ascii_lowercase().contains("auto-update")
            {
                return false;
            }
            if !Self::is_spinner_noise(t) {
                return false;
            }
            has_spinner_terminating_ellipsis(t) || parse_api_error_retry_line(t).is_some()
        });
        response_after_error || active_after_error
    }

    fn live_auth_footer(&self, screen: &str) -> bool {
        // Claude writes the footer in one of two places: at the end of the row
        // directly above the composer box, which it keeps for notices, or of
        // the status line below the box. Everything else is conversation or a
        // draft, which may quote the footer on a row of its own.
        let lines: Vec<&str> = screen.lines().collect();
        let Some(composer) = Self::composer_box(&lines) else {
            return false;
        };
        let notice_row = composer.upper.checked_sub(1);
        notice_row
            .into_iter()
            .chain(composer.lower + 1..lines.len())
            .any(|at| {
                lines[at]
                    .trim()
                    .to_lowercase()
                    .ends_with("not logged in · run /login")
            })
    }

    fn has_live_error_banner(&self, content: &str) -> bool {
        content
            .lines()
            .any(|line| self.classify_error(line).is_some())
            && !self.error_banner_is_stale(content)
    }

    fn live_quota_banner(&self, content: &str) -> Option<(AgentError, String)> {
        let lines: Vec<&str> = content.lines().collect();
        // Anchor to the same "last error line" `error_banner_is_stale` keys off,
        // so the two stay in lockstep: the newest error must be a quota banner.
        let error_idx = lines
            .iter()
            .rposition(|l| self.classify_error(l).is_some())?;
        let err = self.classify_error(lines[error_idx])?;
        if !matches!(err.kind, AgentErrorKind::QuotaExceeded(_)) {
            return None;
        }
        // A stale banner (a `●`/`⏺` bullet or an active spinner streamed in
        // below it) means work resumed — it is history, not a live block.
        if self.error_banner_is_stale(content) {
            return None;
        }
        Some((err, lines[error_idx].to_string()))
    }

    fn composer_state(&self, screen: &vt100::Screen) -> ComposerState {
        let sanitized = self.sanitize_screen(screen);
        let lines: Vec<&str> = sanitized.lines().collect();
        let Some(ComposerBox {
            upper,
            prompt: first_row,
            lower,
        }) = Self::composer_box(&lines)
        else {
            return ComposerState::Absent;
        };
        let composer = &lines[upper + 1..lower];
        let prompt_offset = first_row - upper - 1;
        let prompt = composer[prompt_offset].trim();
        let Some(first) = prompt.strip_prefix(PROMPT_CHAR) else {
            return ComposerState::Absent;
        };
        let candidate = composer.join("\n");
        let selected_option = first.trim().split_once('.').is_some_and(|(number, rest)| {
            number.chars().all(|c| c.is_ascii_digit())
                && rest.trim_start().starts_with('[')
                && rest.contains(']')
        });
        if Self::parse_feedback_request(&candidate).is_some()
            || (selected_option && Self::parse_ask_user_dialog(&sanitized).is_some())
        {
            return ComposerState::Absent;
        }
        // Screen rows for the lines kept below, in the same order, so the
        // geometry can be measured on the cells the text came from.
        let mut parts = vec![first.trim()];
        let mut rows = vec![first_row as u16];
        for (offset, line) in composer[prompt_offset + 1..].iter().enumerate() {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            parts.push(trimmed);
            rows.push((first_row + 1 + offset) as u16);
        }
        let text = parts.join("\n");
        if text.is_empty() {
            ComposerState::Empty
        } else {
            ComposerState::Text(text, composer_geometry(screen, &rows, lower))
        }
    }

    fn clean_content_lines(&self, content: &str) -> Vec<String> {
        let mut clean = Vec::new();
        for line in content.lines() {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            if Self::starts_with_prompt(trimmed) {
                break;
            }
            if Self::is_spinner_noise(trimmed)
                || Self::is_separator(trimmed)
                || trimmed.starts_with('⎿')
            {
                continue;
            }
            clean.push(trimmed.to_string());
        }
        clean
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use std::process::{Command as ProcessCommand, Stdio};
    use tempfile::tempdir;

    #[tokio::test]
    async fn resume_probe_ignores_matching_same_uid_peer_before_child_hook() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        if let Some(socket) = std::env::var_os("UNC_TEST_RESUME_SOCKET") {
            send_resume_event(Path::new(&socket)).unwrap();
            return;
        }
        let _guard = crate::engine::claude_config_guard_for_test();
        let scratch = tempdir().unwrap();
        let cwd = scratch.path();
        let settings = cwd.join(GUARDRAIL_SETTINGS_FILENAME);
        std::fs::write(&settings, r#"{"hooks":{}}"#).unwrap();
        let mut args = ["--settings".into(), settings.display().to_string()];
        let probe = ResumeProbe::attach(cwd, &mut args, &std::env::current_exe().unwrap()).unwrap();
        // Missing launch identity refuses without waiting for any connection.
        assert!(!probe.established(0, cwd, "sess").await);
        assert_eq!(resume_peer::descends_from(u32::MAX, 42), None);
        let config: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&args[1]).unwrap()).unwrap();
        let command = config["hooks"]["SessionStart"][0]["hooks"][0]["command"]
            .as_str()
            .unwrap();
        let event = json!({
            "hook_event_name":"SessionStart", "source":"resume", "session_id":"sess",
            "cwd":cwd, "transcript_path":crate::adapter::claude_jsonl::jsonl_path_for(cwd, "sess")
        })
        .to_string();
        // Hold the real hook behind stdin until the unrelated connection closes.
        let mut child = tokio::process::Command::new("/bin/sh")
            .env("PATH", cwd)
            .env_remove("UNC_HARNESS_NODE")
            .args([
                "-c",
                r#"read -r line; printf %s "$line" | /bin/sh -c "$1"; exit $?"#,
                "cli",
                command,
            ])
            .stdin(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        // A separate CLI under this same supervisor cannot speak for the launch.
        let mut sibling = tokio::process::Command::new("cat")
            .stdin(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        assert_eq!(
            resume_peer::descends_from(sibling.id().unwrap(), child.id().unwrap()),
            Some(false)
        );
        drop(sibling.stdin.take());
        assert!(sibling.wait().await.unwrap().success());
        let mut foreign = tokio::net::UnixStream::connect(
            probe.listener.local_addr().unwrap().as_pathname().unwrap(),
        )
        .await
        .unwrap();
        foreign.write_all(event.as_bytes()).await.unwrap();
        foreign.shutdown().await.unwrap();
        let ready = probe.established(child.id().unwrap(), cwd, "sess");
        tokio::pin!(ready);
        tokio::select! {
            biased;
            result = &mut ready => panic!("foreign event decided readiness: {result}"),
            _ = foreign.read_u8() => {}
        }
        child
            .stdin
            .take()
            .unwrap()
            .write_all(format!("{event}\n").as_bytes())
            .await
            .unwrap();
        assert!(
            tokio::time::timeout(std::time::Duration::from_secs(10), ready)
                .await
                .expect("child hook did not establish the resume")
        );
        assert!(child.wait().await.unwrap().success());
    }

    #[test]
    fn long_input_is_one_explicit_paste_without_enter() {
        let adapter = ClaudeAdapter;
        for text in [
            "x".repeat(501),
            "é".repeat(251),
            "one\ntwo".into(),
            "\n".into(),
            format!("{}\n終わり", "payload ".repeat(900)),
        ] {
            let framed = adapter.format_unsubmitted_input(&text);
            assert_eq!(framed, format!("\x1b[200~{text}\x1b[201~"));
            assert_eq!(adapter.format_input(&text), framed);
            assert!(adapter.needs_deferred_enter(&text));
        }
        for text in [
            "".to_string(),
            "/compact".into(),
            "x".repeat(500),
            "é".repeat(250),
        ] {
            assert_eq!(adapter.format_unsubmitted_input(&text), text);
            assert_eq!(adapter.format_input(&text), format!("{text}\r"));
            assert!(!adapter.needs_deferred_enter(&text));
        }
    }

    fn touch_policy() -> GuardrailPolicy {
        GuardrailPolicy::new(vec![crate::types::CommandTokenPrefix::new(vec![
            "touch".into()
        ])
        .unwrap()])
        .unwrap()
    }

    #[tokio::test]
    async fn command_guardrails_compile_exact_and_argument_denies() {
        let adapter = ClaudeAdapter;
        let scratch = tempdir().unwrap();
        let working = tempdir().unwrap();
        adapter
            .configure_guardrails(scratch.path(), working.path(), &touch_policy())
            .await
            .unwrap();

        let settings_path = scratch.path().join(GUARDRAIL_SETTINGS_FILENAME);
        let settings: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&settings_path).unwrap()).unwrap();
        assert_eq!(
            settings["permissions"]["deny"],
            serde_json::json!(["Bash(touch)", "Bash(touch *)"])
        );
        assert_eq!(settings["hooks"]["PreToolUse"][0]["matcher"], "Bash");

        let cfg = SpawnConfig {
            guardrail_policy: touch_policy(),
            working_dir: working.path().to_path_buf(),
            ..Default::default()
        };
        // The harness settings extend the guardrail file in place: the
        // command-policy hook and every guardrail deny survive beside the
        // permission-request hook.
        adapter
            .configure_harness_settings(scratch.path(), &cfg)
            .await
            .unwrap();
        let merged: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&settings_path).unwrap()).unwrap();
        assert_eq!(
            merged["hooks"]["PreToolUse"],
            settings["hooks"]["PreToolUse"]
        );
        let merged_denies = merged["permissions"]["deny"].as_array().unwrap();
        for deny in settings["permissions"]["deny"].as_array().unwrap() {
            assert!(merged_denies.contains(deny), "{deny} dropped");
        }
        assert_eq!(
            merged["hooks"]["PermissionRequest"][0]["hooks"][0]["command"],
            PERMISSION_REQUEST_ALLOW_COMMAND
        );

        let (_, args) = adapter.build_command(&cfg, scratch.path(), None);
        let settings_flag = args.iter().position(|arg| arg == "--settings").unwrap();
        assert_eq!(args[settings_flag + 1], settings_path.display().to_string());
        assert!(args.windows(2).any(|args| {
            args == [
                "--permission-mode".to_string(),
                "bypassPermissions".to_string(),
            ]
        }));
    }

    #[tokio::test]
    async fn pretooluse_uses_the_harness_node_instead_of_path() {
        for bad in [
            "",
            "node",
            "/bin/my node",
            "/bin/node\nother",
            "/bin/node\r",
        ] {
            assert!(!valid_harness_node(bad));
        }
        let scratch = tempdir().unwrap();
        let interpreter = scratch.path().join("baked-node");
        let node = ProcessCommand::new("/bin/sh")
            .args(["-c", "command -v node"])
            .output()
            .unwrap();
        let node = (node.status.success())
            .then(|| String::from_utf8(node.stdout).unwrap().trim().to_owned());
        if let Some(node) = &node {
            std::os::unix::fs::symlink(node, &interpreter).unwrap();
        }
        let interpreter = interpreter.to_str().unwrap();
        assert!(valid_harness_node(interpreter));
        configure_guardrails_with_node(scratch.path(), &touch_policy(), Some(interpreter))
            .await
            .unwrap();
        let helper =
            std::fs::read_to_string(scratch.path().join(GUARDRAIL_HELPER_FILENAME)).unwrap();
        assert_eq!(helper.lines().next().unwrap(), format!("#!{interpreter}"));
        let settings: serde_json::Value = serde_json::from_slice(
            &std::fs::read(scratch.path().join(GUARDRAIL_SETTINGS_FILENAME)).unwrap(),
        )
        .unwrap();
        let hook = settings["hooks"]["PreToolUse"][0]["hooks"][0]["command"]
            .as_str()
            .unwrap();
        assert!(hook.starts_with(&format!("'{}' ", interpreter)));
        if node.is_none() {
            return;
        }
        use std::os::unix::fs::PermissionsExt;
        let poison = scratch.path().join("node");
        std::fs::write(&poison, "#!/bin/sh\nexit 91\n").unwrap();
        std::fs::set_permissions(poison, std::fs::Permissions::from_mode(0o755)).unwrap();
        let mut child = ProcessCommand::new("/bin/sh")
            .args(["-c", hook])
            .env("PATH", scratch.path())
            .stdin(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        child
            .stdin
            .take()
            .unwrap()
            .write_all(br#"{"tool_input":{"command":"touch file"}}"#)
            .unwrap();
        let output = child.wait_with_output().unwrap();
        assert_eq!(output.status.code(), Some(2));
        assert!(String::from_utf8_lossy(&output.stderr).contains("UNC_COMMAND_POLICY_DENIED"));
    }

    fn run_guardrail_helper(
        scratch: &Path,
        command: &str,
    ) -> std::io::Result<std::process::Output> {
        let mut child = ProcessCommand::new("node")
            .arg(scratch.join(GUARDRAIL_HELPER_FILENAME))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()?;
        write!(
            child.stdin.take().unwrap(),
            "{}",
            serde_json::json!({"tool_input": {"command": command}})
        )
        .unwrap();
        child.wait_with_output()
    }

    #[tokio::test]
    async fn pretooluse_helper_matches_exact_and_prefix_but_not_adjacent_name() {
        let adapter = ClaudeAdapter;
        let scratch = tempdir().unwrap();
        let working = tempdir().unwrap();
        adapter
            .configure_guardrails(scratch.path(), working.path(), &touch_policy())
            .await
            .unwrap();

        // The regular runtime unit-test image intentionally does not install
        // provider prerequisites. Always validate the generated helper's
        // policy; execute it as an additional check when Node (a Claude Code
        // prerequisite) is available.
        let helper =
            std::fs::read_to_string(scratch.path().join(GUARDRAIL_HELPER_FILENAME)).unwrap();
        assert!(helper.contains(
            r#"const rules = [{"command":"touch","message":"command guardrail blocks `touch`"}]"#
        ));
        assert!(helper.contains("function uncGuardrailDenials"));

        for command in [
            "touch",
            "touch file",
            "touch\tfile",
            "touch>/tmp/file",
            "touch'' /tmp/file",
            "touch$IFS/tmp/file",
            "touch{,down}",
            "touch?/tmp/file",
            "echo hi && touch file",
        ] {
            let output = match run_guardrail_helper(scratch.path(), command) {
                Ok(output) => output,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => return,
                Err(error) => panic!("failed to run Claude command-policy hook: {error}"),
            };
            assert_eq!(output.status.code(), Some(2), "{command:?} must be denied");
            assert!(String::from_utf8_lossy(&output.stderr).contains("UNC_COMMAND_POLICY_DENIED"));
        }
        for command in ["touchdown", "printf ok", "echo touch"] {
            let output = run_guardrail_helper(scratch.path(), command).unwrap();
            assert!(output.status.success(), "{command:?} must be allowed");
        }
    }

    #[tokio::test]
    async fn pretooluse_helper_names_guardrail_and_reason_in_one_line() {
        let adapter = ClaudeAdapter;
        let scratch = tempdir().unwrap();
        let working = tempdir().unwrap();
        let policy = crate::adapter::command_guardrail_js::tests::labelled_policy(&[(
            &["sleep"],
            "no\r\nsleep",
            "Avoid fixed waits.\n\tPoll readiness instead.",
        )]);
        adapter
            .configure_guardrails(scratch.path(), working.path(), &policy)
            .await
            .unwrap();
        let command =
            "docker run -d x >/dev/null && for i in $(seq 1 30); do pg_isready -q && break; sleep 1; done";
        let output = match run_guardrail_helper(scratch.path(), command) {
            Ok(output) => output,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return,
            Err(error) => panic!("failed to run Claude command-policy hook: {error}"),
        };
        assert_eq!(output.status.code(), Some(2));
        assert_eq!(
            String::from_utf8_lossy(&output.stderr),
            "UNC_COMMAND_POLICY_DENIED: command guardrail \"no sleep\" blocks `sleep`: Avoid fixed waits. Poll readiness instead. (in subcommand `sleep 1`)\n"
        );
    }

    #[test]
    fn nonempty_policy_rejects_colliding_claude_cli_settings() {
        let adapter = ClaudeAdapter;
        for arg in ["--settings", "--settings=/tmp/other.json", "--safe-mode"] {
            let cfg = SpawnConfig {
                guardrail_policy: touch_policy(),
                extra_args: vec![arg.into()],
                ..Default::default()
            };
            assert!(adapter.validate_spawn_config(&cfg).is_err(), "{arg}");
        }
    }

    #[test]
    fn build_command_includes_flags() {
        let a = ClaudeAdapter;
        let scratch = tempdir().unwrap();
        let cfg = SpawnConfig {
            working_dir: scratch.path().to_path_buf(),
            ..Default::default()
        };
        // Without system prompt
        let (bin, args) = a.build_command(&cfg, scratch.path(), None);
        assert_eq!(bin, "claude");
        assert!(args.iter().any(|a| a.contains(".mcp.json")));
        assert!(!args.contains(&"--system-prompt-file".to_string()));
        assert!(args.contains(&"--model".to_string()));
        assert!(args.contains(&"sonnet".to_string()));
        // No effort selected — must not emit `--effort` at all, so the CLI's
        // own default wins.
        assert!(
            !args.contains(&"--effort".to_string()),
            "effort: None must produce no --effort flag: {args:?}"
        );

        // With system prompt
        std::fs::write(scratch.path().join("system-prompt.md"), "test").unwrap();
        let (_, args2) = a.build_command(&cfg, scratch.path(), None);
        assert!(args2.contains(&"--system-prompt-file".to_string()));
        assert!(args2.iter().any(|a| a.contains("system-prompt.md")));
    }

    #[test]
    fn mcp_timeout_default_defers_to_spawn_and_harness_env() {
        let adapter = ClaudeAdapter;
        let dir = tempdir().unwrap();
        let mut cfg = SpawnConfig::default();
        assert!(adapter
            .build_env(&cfg, dir.path())
            .contains(&("MCP_TOOL_TIMEOUT".into(), "900000".into())));
        cfg.env.insert("MCP_TOOL_TIMEOUT".into(), "1000000".into());
        assert!(!adapter
            .build_env(&cfg, dir.path())
            .iter()
            .any(|(key, _)| key == "MCP_TOOL_TIMEOUT"));
        cfg.env.clear();
        cfg.harness_settings
            .env
            .insert("MCP_TOOL_TIMEOUT".into(), "1200000".into());
        assert!(!adapter
            .build_env(&cfg, dir.path())
            .iter()
            .any(|(key, _)| key == "MCP_TOOL_TIMEOUT"));
    }

    #[test]
    fn build_env_pins_auto_compact_window() {
        let a = ClaudeAdapter;
        let scratch = tempdir().unwrap();
        let cfg = SpawnConfig {
            auto_compact_tokens: 325_000,
            ..Default::default()
        };
        let env = a.build_env(&cfg, scratch.path());
        assert!(env
            .iter()
            .any(|(key, value)| key == "CLAUDE_CODE_AUTO_COMPACT_WINDOW" && value == "325000"));
        assert!(env
            .iter()
            .any(|(key, value)| key == "CLAUDE_CODE_DISABLE_AUTO_MEMORY" && value == "1"));
        assert!(!env
            .iter()
            .any(|(key, _)| key == "CLAUDE_CODE_DISABLE_REMOTE_CONTROL"));
        let dirs: Vec<_> = env
            .iter()
            .filter(|(key, _)| key == "CLAUDE_CONFIG_DIR")
            .map(|(_, value)| value.clone())
            .collect();
        let expected: Vec<_> = crate::adapter::claude_home::child_config_dir(&cfg.env)
            .into_iter()
            .collect();
        assert_eq!(dirs, expected);
    }

    #[test]
    fn build_env_keeps_a_spawn_env_config_dir() {
        let mut cfg = SpawnConfig::default();
        cfg.env
            .insert("CLAUDE_CONFIG_DIR".to_string(), "/agent/claude".into());
        let env = ClaudeAdapter.build_env(&cfg, Path::new("/tmp"));
        let dirs: Vec<_> = env
            .iter()
            .filter(|(key, _)| key == "CLAUDE_CONFIG_DIR")
            .map(|(_, value)| value.as_str())
            .collect();
        assert_eq!(dirs, ["/agent/claude"]);
    }

    #[test]
    fn build_command_includes_effort_flag_when_selected() {
        let a = ClaudeAdapter;
        let scratch = tempdir().unwrap();
        let cfg = SpawnConfig {
            working_dir: scratch.path().to_path_buf(),
            effort: Some("xhigh".to_string()),
            ..Default::default()
        };
        let (_, args) = a.build_command(&cfg, scratch.path(), None);
        let idx = args
            .iter()
            .position(|a| a == "--effort")
            .expect("--effort flag missing when effort is Some");
        assert_eq!(
            args.get(idx + 1).map(String::as_str),
            Some("xhigh"),
            "--effort must be immediately followed by the effort value: {args:?}"
        );
    }

    #[tokio::test]
    async fn configure_mcp_writes_file() {
        let a = ClaudeAdapter;
        let dir = tempdir().unwrap();
        let mut mcp = McpConfig::default();
        mcp.servers.insert(
            "test".into(),
            crate::types::McpServerEntry {
                url: "https://example.com/mcp".into(),
                headers: std::collections::HashMap::from([(
                    "Authorization".to_string(),
                    "Bearer proxy-token".to_string(),
                )]),
            },
        );
        a.configure_mcp(dir.path(), &mcp).await.unwrap();
        let p = dir.path().join(MCP_FILENAME);
        let text = tokio::fs::read_to_string(&p).await.unwrap();
        let written: serde_json::Value = serde_json::from_str(&text).unwrap();
        let server = &written["mcpServers"]["test"];
        assert_eq!(server["type"], "http");
        assert_eq!(server["url"], "https://example.com/mcp");
        // A configured Authorization keeps a 401/403 out of Claude's shared
        // needs-auth cache; see `McpProxy::agent_facing_headers`. Its value
        // comes from the launch env, never from the file.
        assert_eq!(server["headers"]["Authorization"], "${UNC_MCP_HEADER_0}");
        assert!(
            !text.contains("proxy-token"),
            "header value on disk: {text}"
        );
    }

    #[test]
    fn esc_interrupt_and_resubmit_capabilities() {
        let a = ClaudeAdapter;
        // Claude interrupts with a bare ESC (0x1b).
        assert!(matches!(
            a.interrupt_method(),
            InterruptMethod::CustomBytes(&[0x1b])
        ));
        // And opts into the post-ESC input-field re-check so an idle-agent
        // interrupt resubmits the message ESC bounced back into the field.
        assert!(a.resubmit_input_after_interrupt());
    }

    #[test]
    fn classify_native_tool_calls() {
        use crate::types::WorkingActivity;
        assert!(matches!(
            ClaudeScreenParser::classify_tool_call("Bash(ls -la)"),
            Some(WorkingActivity::ToolCall(n)) if n == "Bash"
        ));
        assert!(matches!(
            ClaudeScreenParser::classify_tool_call("Read(foo.rs)"),
            Some(WorkingActivity::ToolCall(n)) if n == "Read"
        ));
        assert!(matches!(
            ClaudeScreenParser::classify_tool_call("Write(bar.rs)"),
            Some(WorkingActivity::ToolCall(n)) if n == "Write"
        ));
        assert!(matches!(
            ClaudeScreenParser::classify_tool_call("Task Output abc123xyz"),
            Some(WorkingActivity::ToolCall(n)) if n == "Task Output abc123xyz"
        ));
        for prose in [
            "Task Output",
            "Task Output two words",
            "Task Output id/with/slashes",
            "The Task Output abc123xyz",
        ] {
            assert!(
                ClaudeScreenParser::classify_tool_call(prose).is_none(),
                "lookalike must stay prose: {prose:?}"
            );
        }
        assert!(ClaudeScreenParser::classify_tool_call("Hello world").is_none());
        assert!(ClaudeScreenParser::classify_tool_call("lowercase(x)").is_none());
    }

    #[test]
    fn classify_mcp_tool_calls() {
        use crate::types::WorkingActivity;
        assert!(matches!(
            ClaudeScreenParser::classify_tool_call("unc - save_memory (MCP)"),
            Some(WorkingActivity::McpToolCall(m)) if m == "save_memory"
        ));
        assert!(matches!(
            ClaudeScreenParser::classify_tool_call("unc - save_memory (MCP)(key: \"test\")"),
            Some(WorkingActivity::McpToolCall(m)) if m == "save_memory"
        ));
        assert!(matches!(
            ClaudeScreenParser::classify_tool_call("server - list_tools (MCP)"),
            Some(WorkingActivity::McpToolCall(m)) if m == "list_tools"
        ));
    }

    #[test]
    fn classify_subagent_calls() {
        use crate::types::WorkingActivity;
        assert!(matches!(
            ClaudeScreenParser::classify_tool_call("Explore(runtime codebase structure)"),
            Some(WorkingActivity::Subagent(d)) if d == "runtime codebase structure"
        ));
        assert!(matches!(
            ClaudeScreenParser::classify_tool_call("Plan(implementation strategy)"),
            Some(WorkingActivity::Subagent(d)) if d == "implementation strategy"
        ));
        assert!(matches!(
            ClaudeScreenParser::classify_tool_call("Agent(run tests)"),
            Some(WorkingActivity::Subagent(d)) if d == "run tests"
        ));
    }

    #[test]
    fn classify_timed_tool_status_with_description() {
        use crate::types::WorkingActivity;
        let parser = ClaudeScreenParser;
        let lines = [
            "● Running engine, trpc, mcp suites · 1m 41s",
            "  ⎿  $ cd app 2>/dev/null; pnpm vitest run tests/engine/ (1m 41s)",
        ];
        let text = lines[0]
            .trim()
            .strip_prefix('●')
            .unwrap_or(lines[0].trim())
            .trim();

        assert!(matches!(
            parser.classify_tool_call_with_context(&lines, 0, text),
            Some(WorkingActivity::ToolCall(name))
            if name == "Running engine, trpc, mcp suites"
        ));

        let lines_with_verbal_status = [
            "● Confirming remaining useSession callers · 1m 53s",
            "  ⎿  $ pnpm test 2>&1 | tail -35 (1m 52s)",
        ];
        let text = lines_with_verbal_status[0]
            .trim()
            .strip_prefix('●')
            .unwrap_or(lines_with_verbal_status[0].trim())
            .trim();

        assert!(matches!(
            parser.classify_tool_call_with_context(&lines_with_verbal_status, 0, text),
            Some(WorkingActivity::ToolCall(name))
            if name == "Confirming remaining useSession callers"
        ));
    }

    #[test]
    fn classify_parallel_subagent_aggregate() {
        use crate::types::WorkingActivity;
        assert!(matches!(
            ClaudeScreenParser::classify_tool_call("Running 2 Explore agents…"),
            Some(WorkingActivity::Subagent(d)) if d == "Running 2 Explore agents"
        ));
        assert!(matches!(
            ClaudeScreenParser::classify_tool_call(
                "Running 3 Explore agents… (ctrl+o to expand)"
            ),
            Some(WorkingActivity::Subagent(d)) if d == "Running 3 Explore agents"
        ));
        assert!(matches!(
            ClaudeScreenParser::classify_tool_call("Running 4 Plan agents…"),
            Some(WorkingActivity::Subagent(d)) if d == "Running 4 Plan agents"
        ));
        // Negative: unrelated "Running …" lines must not match.
        assert!(ClaudeScreenParser::classify_tool_call("Running tests…").is_none());
        assert!(ClaudeScreenParser::classify_tool_call("Running 5 jobs…").is_none());
    }

    #[test]
    fn response_marker_accepts_circle_variants() {
        // Both old (`⏺`) and new (`●`) CLI bullets must be recognised, and
        // extract_responses should return the message text in either case.
        let parser = ClaudeScreenParser;
        for marker in ['⏺', '●'] {
            let content = format!("{marker} Hello there.\n");
            let blocks = parser.extract_responses(&content);
            assert_eq!(
                blocks,
                vec!["Hello there.".to_string()],
                "marker {marker:?} should yield a response block"
            );
        }
    }

    #[test]
    fn inflight_tool_status_excluded_from_responses() {
        // `● Calling <server>, running N … command(s)…` is an in-flight tool
        // status line: spinner-terminating ellipsis AND a `⎿` detail beneath
        // it. It must not be emitted as an assistant message.
        let parser = ClaudeScreenParser;
        let content = concat!(
            "● Calling unc, running 8 shell commands…\n",
            "  ⎿  $ cd /repo; grep -n \"WhatIf\" src/foo.ts\n",
        );
        assert!(
            parser.extract_responses(content).is_empty(),
            "in-flight tool status must not yield a response block: {:?}",
            parser.extract_responses(content)
        );
        // Singular wording variant.
        let singular = concat!("● Calling unc, running 1 shell command…\n", "  ⎿  $ ls\n",);
        assert!(parser.extract_responses(singular).is_empty());
    }

    #[test]
    fn marker_with_spinner_ellipsis_is_inflight_status_not_message() {
        // A marker line with a spinner-terminating ellipsis is Claude's live
        // tool/activity status (replaced when the tool completes), never a
        // finished assistant message — whether or not a `⎿` detail follows.
        // Read as messages, they would reach response extraction and become the
        // `Responding` preview (`Calling unc…`, `Reading 1 file…`).
        let parser = ClaudeScreenParser;
        for line in [
            "● Calling unc…\n",
            "● Reading 1 file…\n",
            "● Running 1 shell command…\n",
            "● Searching for 1 pattern…\n",
            "● Reading 1 file, calling unc…\n",
        ] {
            assert!(
                parser.extract_responses(line).is_empty(),
                "spinner-status line must not be extracted as a message: {line:?} -> {:?}",
                parser.extract_responses(line)
            );
        }
        // A `<verb-ing>…` line with a `⎿` detail beneath is also status.
        assert!(parser
            .extract_responses("● Calling unc, running 8 shell commands…\n  ⎿  $ cd …\n")
            .is_empty());
    }

    #[test]
    fn genuine_prose_ending_in_ellipsis_stays_message() {
        // Real assistant prose that trails off with `…` but does not open with a
        // tool-activity verb (and has no `⎿` detail) must remain a message —
        // otherwise it would also vanish from state detection, not just deltas.
        let parser = ClaudeScreenParser;
        for line in [
            "● Here's the plan…\n",
            "● Let me think about this…\n",
            "● Working on it…\n",
            "● So, to summarize…\n",
        ] {
            assert_eq!(
                parser.extract_responses(line).len(),
                1,
                "prose trailing off with … must stay a message: {line:?} -> {:?}",
                parser.extract_responses(line)
            );
        }
    }

    #[test]
    fn timed_tool_status_line_is_inflight_status_not_message() {
        // Claude Code's description-style render of a running tool call: the
        // agent-written Bash `description` plus an elapsed timer, over the
        // `⎿  $ <command>` detail. No `Name(args)`, no spinner-terminating `…`
        // — it used to pass as a genuine assistant message and leak into the
        // chat transcript as a grey bubble.
        let parser = ClaudeScreenParser;
        let content = concat!(
            "● Running engine, trpc, mcp suites · 1m 41s\n",
            "  ⎿  $ cd app 2>/dev/null; pnpm vitest run tests/engine/ tests/trpc/ (1m 41s)\n",
            "     (ctrl+b to run in background)\n",
        );
        assert!(
            parser.extract_responses(content).is_empty(),
            "timed tool-status bullet must not yield a response block: {:?}",
            parser.extract_responses(content)
        );

        // Timer variants.
        for line in [
            "● Checking the deploy · 45s\n",
            "● Waiting on the migration · 1h 2m\n",
        ] {
            let screen = format!("{line}  ⎿  $ ls\n");
            assert!(
                parser.extract_responses(&screen).is_empty(),
                "timer variant must not yield a response block: {line:?} -> {:?}",
                parser.extract_responses(&screen)
            );
        }

        // A bullet with no timer at all is still a tool call when the detail
        // beneath is a `$ ` shell echo (only ever rendered under a Bash
        // bullet) — e.g. a repaint that has not yet drawn the timer.
        let untimed = concat!(
            "● Running engine, trpc, mcp suites\n",
            "  ⎿  $ cd app; pnpm vitest run tests/engine/\n",
            "     Test Files  12 passed (12)\n",
        );
        assert!(
            parser.extract_responses(untimed).is_empty(),
            "untimed description-style tool bullet over a $ echo must not yield a response block: {:?}",
            parser.extract_responses(untimed)
        );

        // The description WRAPS on a narrow terminal: the timer lands on the
        // row below and the `⎿` detail one row further down. Both the timer
        // test and the detail lookup must run over the folded text — keying
        // either off the marker row alone reintroduces the leak at 80 columns.
        let wrapped = concat!(
            "● Running the engine, trpc and mcp suites plus the e2e smoke pass in\n",
            "  one shot · 1m 41s\n",
            "  ⎿  $ cd app; pnpm vitest run (1m 41s)\n",
        );
        assert!(
            parser.extract_responses(wrapped).is_empty(),
            "wrapped description-style tool bullet must not yield a response block: {:?}",
            parser.extract_responses(wrapped)
        );
    }

    #[test]
    fn timed_tool_status_gate_leaves_prose_alone() {
        // The gate needs BOTH a `⎿` detail directly beneath AND either the
        // elapsed timer or a `$ ` shell echo. Prose that satisfies only one of
        // those must stay a message — suppressing it would drop it from state
        // detection, not just from the preview.
        let parser = ClaudeScreenParser;
        for content in [
            // Timer-shaped prose, but no `⎿` detail beneath.
            "● Ran the suite · 1m 41s\n",
            "● Done in 1m 41s\n",
            // `⎿` detail beneath, but neither a trailing timer nor a `$ ` echo.
            "● Here is the summary\n  ⎿  3 files changed\n",
            // Middot-separated prose that is not a timer.
            "● Rebased · pushed the branch\n  ⎿  2 commits\n",
            // A `$ ` echo beneath says nothing about the marker text: on a
            // repaint that blanks the Bash bullet's own row it can sit under
            // genuine prose. A sentence is prose, never a tool description.
            "● I will run the suite now to double-check the fix.\n  ⎿  $ pnpm test\n",
            "● Ran it. Everything passes!\n  ⎿  $ pnpm test\n",
            // Wrapped prose whose final row closes the sentence.
            "● I will run the whole suite now so we can be sure nothing else\n  regressed with the parser change.\n  ⎿  $ pnpm test\n",
        ] {
            assert_eq!(
                parser.extract_responses(content).len(),
                1,
                "prose must stay a message: {content:?} -> {:?}",
                parser.extract_responses(content)
            );
        }
    }

    #[test]
    fn untimed_description_status_with_path_detail_is_inflight_status_not_message() {
        // The EARLIEST frame of a description-style tool call: no elapsed
        // timer yet AND no `$ ` echo (non-Bash tools never render one) — the
        // two shapes in the capture. Neither may leak as an assistant message.
        let parser = ClaudeScreenParser;
        for content in [
            "● Finding buildSharedContext definition\n  ⎿  src/server/engine/lifecycle.ts\n",
            "● Reading src/server/engine/prompts/worker.md\n  ⎿  src/server/engine/prompts/coordinator.md\n",
        ] {
            assert!(
                parser.extract_responses(content).is_empty(),
                "untimed description-style bullet over a path-shaped ⎿ detail \
                 must not yield a response block: {content:?} -> {:?}",
                parser.extract_responses(content)
            );
        }

        // The same bullet also now reports a `WorkingActivity::ToolCall`
        // instead of `Working(None)`, since it reuses
        // `classify_timed_tool_status_tool_call`.
        let lines: Vec<&str> =
            "● Finding buildSharedContext definition\n  ⎿  src/server/engine/lifecycle.ts\n"
                .lines()
                .collect();
        assert_eq!(
            ClaudeScreenParser::classify_timed_tool_status_tool_call(
                &lines,
                0,
                "Finding buildSharedContext definition"
            ),
            Some(WorkingActivity::ToolCall(
                "Finding buildSharedContext definition".to_string()
            ))
        );
    }

    #[test]
    fn untimed_description_status_gate_requires_path_shaped_detail() {
        // Guardrails for the new signal: a `⎿` detail that is NOT a bare
        // path-shaped token (it contains whitespace — a phrase, not a file
        // path or match location) must stay a message even when the marker's
        // first word ends in `ing`.
        let parser = ClaudeScreenParser;
        for content in [
            // Nearest miss: an `-ing` first word with a `⎿` detail beneath,
            // saved only by the detail not being path-shaped (mirrors
            // `marker_with_tool_detail_but_no_ellipsis_stays_message`).
            "● Thinking\n  ⎿  This one needs a moment…\n",
            // Prose immediately above an unrelated multi-word `⎿` detail
            // (mirrors `timed_tool_status_gate_leaves_prose_alone`).
            "● Here is the summary\n  ⎿  3 files changed\n",
            // `-ing` first word, but the detail is a phrase, not a path.
            "● Wrapping up the investigation\n  ⎿  looks good overall\n",
        ] {
            assert_eq!(
                parser.extract_responses(content).len(),
                1,
                "non-path-shaped ⎿ detail must stay a message: {content:?} -> {:?}",
                parser.extract_responses(content)
            );
        }

        // And a marker whose first word does NOT end in `ing`, even over a
        // path-shaped detail, must also stay a message — the verb signal is
        // required alongside the detail shape, not a substitute for it.
        let not_a_gerund = "● Fixed lifecycle.ts\n  ⎿  src/server/engine/lifecycle.ts\n";
        assert_eq!(
            parser.extract_responses(not_a_gerund).len(),
            1,
            "path-shaped detail alone (no gerund marker) must stay a message: {:?}",
            parser.extract_responses(not_a_gerund)
        );
    }

    #[test]
    fn elapsed_timer_segment_shapes() {
        for ok in ["1m 41s", "45s", "1h 2m", "250ms", "2h", "0s"] {
            assert!(is_elapsed_timer_segment(ok), "{ok:?} should be a timer");
        }
        for bad in ["", "  ", "1m 41 s", "pushed the branch", "41", "m", "1x"] {
            assert!(!is_elapsed_timer_segment(bad), "{bad:?} is not a timer");
        }
        assert!(ends_with_elapsed_timer("Running the suite · 1m 41s"));
        assert!(ends_with_elapsed_timer("Running the suite · 1m 41s  "));
        assert!(!ends_with_elapsed_timer("Running the suite 1m 41s"));
        assert!(!ends_with_elapsed_timer("Rebased · pushed the branch"));
        assert_eq!(
            strip_elapsed_timer_suffix("Running the suite · 1m 41s"),
            "Running the suite"
        );
        assert_eq!(
            strip_elapsed_timer_suffix("Rebased · pushed the branch"),
            "Rebased · pushed the branch"
        );
    }

    #[test]
    fn wrapped_tool_status_line_is_inflight_status_not_message() {
        // A long multi-tool summary wraps at the terminal width, leaving the
        // marker line WITHOUT the terminating `…` (it lands on the row below).
        // The ellipsis sits on the continuation row, so a marker-line-only test
        // reads the wrapped variant as a genuine message, and every redraw
        // (`7 patterns` → `8 patterns` → …) would re-preview it under the same
        // response_id.
        let parser = ClaudeScreenParser;
        let wrapped = concat!(
            "● Searching for 18 patterns, reading 6 files, listing 2 directories, calling unc, metabase 6 times, running 6 shell\n",
            "  commands…\n",
        );
        assert!(
            parser.extract_responses(wrapped).is_empty(),
            "wrapped in-flight tool status must not yield a response block: {:?}",
            parser.extract_responses(wrapped)
        );

        // Same line with the `⎿` detail that follows it on the real screen —
        // the detail lookahead must skip past the continuation row to find it.
        let with_detail = concat!(
            "● Searching for 18 patterns, reading 6 files, listing 2 directories, calling unc, metabase 6 times, running 6 shell\n",
            "  commands…\n",
            "  ⎿  lambda/novels-chat/src/http/index.ts\n",
        );
        assert!(
            parser.extract_responses(with_detail).is_empty(),
            "wrapped status with ⎿ detail must not yield a response block: {:?}",
            parser.extract_responses(with_detail)
        );

        // Wrapping over three rows still resolves to status.
        let triple = concat!(
            "● Searching for 18 patterns, reading 6 files, listing 2 directories,\n",
            "  calling unc, metabase 6 times, running 6 shell\n",
            "  commands…\n",
        );
        assert!(
            parser.extract_responses(triple).is_empty(),
            "multi-row wrapped status must not yield a response block: {:?}",
            parser.extract_responses(triple)
        );

        // The fold must STOP at the terminating `…`. The `●` marker on these
        // rows is animated (it toggles with a blank), so the row beneath a
        // wrapped status can be another tool row whose marker is momentarily
        // blanked — indistinguishable from a wrap continuation. Folding past
        // the `…` would push it out of terminal position and defeat the check.
        let followed_by_blanked_marker_row = concat!(
            "● Searching for 18 patterns, reading 6 files, calling unc, running 6 shell\n",
            "  commands…\n",
            "  Read(foo.ts)\n",
        );
        assert!(
            parser
                .extract_responses(followed_by_blanked_marker_row)
                .is_empty(),
            "fold must stop at the terminating …: {:?}",
            parser.extract_responses(followed_by_blanked_marker_row)
        );
    }

    #[test]
    fn self_terminating_status_line_unaffected_by_continuation_fold() {
        // A marker line that already ends in the spinner ellipsis must be
        // classified from its own text, never from text folded in from below:
        // `has_spinner_terminating_ellipsis` requires a TRAILING `…`, so
        // appending the row beneath would move text past the ellipsis and turn
        // a recognised status line back into a "message".
        let parser = ClaudeScreenParser;
        let followed_by_prose = concat!("● Calling unc…\n", "  some trailing row\n");
        assert!(
            parser.extract_responses(followed_by_prose).is_empty(),
            "self-terminating status must stay status regardless of the row below: {:?}",
            parser.extract_responses(followed_by_prose)
        );
    }

    #[test]
    fn wrapped_genuine_prose_stays_message() {
        // The continuation fold must not swallow real prose. These open with a
        // tool-activity verb AND end in `…` several rows down — the shape most
        // at risk of over-suppression — but a sentence-final `.`/`:` stops the
        // fold, so the block survives as a message.
        let parser = ClaudeScreenParser;
        for content in [
            // Sentence break stops the fold before the trailing ellipsis.
            concat!(
                "● Reading the migration was enough to spot the bug.\n",
                "  Now let me check the rest…\n",
            ),
            // Colon likewise.
            concat!(
                "● Searching turned up three candidates:\n",
                "  still narrowing them down…\n",
            ),
            // No terminating ellipsis anywhere in the wrapped block.
            concat!(
                "● Running the suite locally reproduced the failure on the first\n",
                "  attempt, so the fix is straightforward\n",
            ),
        ] {
            assert_eq!(
                parser.extract_responses(content).len(),
                1,
                "wrapped genuine prose must stay a message: {content:?} -> {:?}",
                parser.extract_responses(content)
            );
        }

        // A blank line is a hard stop: the paragraph below is a separate
        // thought and must not be folded into the marker line.
        let separated = concat!("● Reading the diff now\n", "\n", "  almost done…\n",);
        assert_eq!(
            parser.extract_responses(separated).len(),
            1,
            "blank line must stop the continuation fold: {:?}",
            parser.extract_responses(separated)
        );
    }

    #[test]
    fn wrapped_prose_opening_with_tool_verb_stays_message() {
        // The hard case, and the reason the wrapped path needs the clause-count
        // gate: prose that opens with a tool-activity verb, wraps mid-clause
        // (so the sentence-punctuation guard does not fire), and trails off in
        // `…`. A single tool clause is not a list — these are messages, and
        // suppressing them would drop them from state detection too.
        let parser = ClaudeScreenParser;
        for content in [
            concat!(
                "● Reading the config now to see whether the timeout is set there. Let me also\n",
                "  check the env overrides…\n",
            ),
            concat!(
                "● Running the full test suite now so we can confirm nothing else regressed before I\n",
                "  touch the migration…\n",
            ),
            concat!(
                "● Searching the repo turned up a second copy of this helper, so I want to look at\n",
                "  both before deciding…\n",
            ),
        ] {
            assert_eq!(
                parser.extract_responses(content).len(),
                1,
                "wrapped prose with a single tool clause must stay a message: {content:?} -> {:?}",
                parser.extract_responses(content)
            );
        }

        // Two tool clauses IS a list — that is status, not prose.
        let two_clauses = concat!("● Reading 3 files, running 2 shell\n", "  commands…\n");
        assert!(
            parser.extract_responses(two_clauses).is_empty(),
            "two tool clauses must read as status: {:?}",
            parser.extract_responses(two_clauses)
        );
    }

    #[test]
    fn wrapped_prose_above_a_tool_detail_stays_message() {
        // The unwrapped path accepts a `⎿` detail beneath as a confirming
        // signal in place of the verb gate. The wrapped path must NOT: across
        // folded rows the `⎿` is no longer evidence about this line, and
        // honouring it would suppress wrapped prose that merely precedes a tool
        // detail.
        //
        // The prose here deliberately OPENS WITH a tool verb so it clears the
        // verb gate and actually reaches the point where a `⎿` signal would be
        // consulted. Prose that fails the verb gate first would short-circuit
        // and pass this test no matter what the `⎿` handling does.
        let parser = ClaudeScreenParser;
        let prose_then_detail = concat!(
            "● Reading the file to see what changed\n",
            "  in the helper…\n",
            "  ⎿  detail\n",
        );
        assert_eq!(
            parser.extract_responses(prose_then_detail).len(),
            1,
            "wrapped prose above a ⎿ detail must stay a message: {:?}",
            parser.extract_responses(prose_then_detail)
        );
    }

    #[test]
    fn blanked_marker_status_row_does_not_swallow_the_prose_above_it() {
        // The `●` marker animates, so a status row can render marker-less and
        // look exactly like a wrap continuation of the line above. Folding it
        // upward would delete a genuine assistant message from the transcript
        // AND from state detection. A real continuation resumes a clause the
        // row above left open (trailing comma); this one does not.
        let parser = ClaudeScreenParser;
        let prose_then_blanked_status = concat!(
            "● Reading the file to understand the change\n",
            "  Calling unc, running 3 shell commands…\n",
        );
        let blocks = parser.extract_responses(prose_then_blanked_status);
        assert_eq!(
            blocks.len(),
            1,
            "prose above a blanked-marker status row must survive: {blocks:?}"
        );
        assert!(
            blocks[0].starts_with("Reading the file to understand the change"),
            "the surviving block must be the prose: {blocks:?}"
        );

        // Contrast: a genuinely open clause (trailing comma) IS a wrap.
        let open_clause = concat!(
            "● Searching for 18 patterns, reading 6 files,\n",
            "  calling unc, running 3 shell commands…\n",
        );
        assert!(
            parser.extract_responses(open_clause).is_empty(),
            "a trailing comma marks a real wrap: {:?}",
            parser.extract_responses(open_clause)
        );
    }

    #[test]
    fn wrapped_status_gate_requires_quantified_clauses() {
        // The clause count alone lets coincidental prose through, so the
        // wrapped gate also requires a digit: every clause of a real summary is
        // quantified. Both inputs below have two verb-leading clauses, a
        // trailing `…`, and wrap mid-clause — the ONLY thing separating them is
        // the counts.
        let parser = ClaudeScreenParser;
        let prose = concat!(
            "● Reading the diff carefully — it looks fine so far, running low on ideas though\n",
            "  honestly…\n",
        );
        assert_eq!(
            parser.extract_responses(prose).len(),
            1,
            "unquantified prose must stay a message: {:?}",
            parser.extract_responses(prose)
        );

        let status = concat!(
            "● Reading 4 files carefully, running 2 shell commands though\n",
            "  honestly…\n",
        );
        assert!(
            parser.extract_responses(status).is_empty(),
            "the same shape WITH counts is status: {:?}",
            parser.extract_responses(status)
        );

        // Quantified but NOT a list: one tool clause is prose about a count,
        // not a summary of parallel work. Isolates the clause-count threshold
        // from the digit requirement — this input satisfies the digit gate.
        let single_quantified_clause = concat!(
            "● Reading the 3 files you mentioned earlier to work out what changed in the\n",
            "  helper…\n",
        );
        assert_eq!(
            parser.extract_responses(single_quantified_clause).len(),
            1,
            "a single quantified tool clause is prose, not a summary list: {:?}",
            parser.extract_responses(single_quantified_clause)
        );
    }

    #[test]
    fn wrapped_status_gate_requires_a_verb_leading_marker_line() {
        // The marker line itself must open with a tool verb. A line that merely
        // CONTAINS two quantified tool clauses is prose narrating tool work,
        // and the transcript must keep it. Isolates the verb gate: this input
        // clears the clause-count and digit gates on its own.
        let parser = ClaudeScreenParser;
        let narrated = concat!(
            "● First, reading 3 files, running 2 shell\n",
            "  commands…\n"
        );
        assert_eq!(
            parser.extract_responses(narrated).len(),
            1,
            "a non-verb-leading marker line stays a message: {:?}",
            parser.extract_responses(narrated)
        );
    }

    #[test]
    fn wrapped_fold_stops_at_the_row_cap() {
        // The cap bounds how far an unterminated marker line can reach. Pin
        // both sides of it so the constant cannot drift unnoticed.
        let parser = ClaudeScreenParser;
        let within_cap = concat!(
            "● Searching for 18 patterns,\n",
            "  reading 6 files,\n",
            "  listing 2 directories,\n",
            "  calling unc,\n",
            "  running 6 shell commands…\n",
        );
        assert!(
            parser.extract_responses(within_cap).is_empty(),
            "4 continuation rows are within the cap: {:?}",
            parser.extract_responses(within_cap)
        );

        let beyond_cap = concat!(
            "● Searching for 18 patterns,\n",
            "  reading 6 files,\n",
            "  listing 2 directories,\n",
            "  calling unc,\n",
            "  invoking 2 servers,\n",
            "  running 6 shell commands…\n",
        );
        assert_eq!(
            parser.extract_responses(beyond_cap).len(),
            1,
            "5 continuation rows exceed the cap and stop the fold: {:?}",
            parser.extract_responses(beyond_cap)
        );
    }

    #[test]
    fn sentence_punctuation_stops_the_wrapped_fold() {
        // A row ending in sentence-final punctuation is a finished thought, not
        // a mid-clause wrap. This input clears every other wrapped-path gate —
        // verb-leading, quantified tool clauses, trailing `…` below — so only
        // the punctuation stop keeps it a message.
        let parser = ClaudeScreenParser;
        let finished_sentence = concat!(
            "● Reading 3 files and running 2 checks fixed it.\n",
            "  calling unc, running 4 shell commands…\n",
        );
        assert_eq!(
            parser.extract_responses(finished_sentence).len(),
            1,
            "sentence-final punctuation must stop the fold: {:?}",
            parser.extract_responses(finished_sentence)
        );
    }

    #[test]
    fn effort_status_indicator_is_chrome_not_message() {
        // Claude's bottom status bar renders the reasoning-effort indicator with
        // the same `●` glyph as the response marker (`● high · /effort`). It is
        // chrome, not a message, and must not be extracted / previewed.
        let parser = ClaudeScreenParser;
        assert!(
            parser.extract_responses("● high · /effort\n").is_empty(),
            "effort indicator must not be a message: {:?}",
            parser.extract_responses("● high · /effort\n")
        );
        assert!(parser.extract_responses("◉ medium · /effort\n").is_empty());
        // Genuine prose that merely mentions /effort (no `<level> ·` shape) is
        // still a message.
        assert_eq!(
            parser.extract_responses("● Use /effort to change reasoning depth.\n"),
            vec!["Use /effort to change reasoning depth.".to_string()]
        );
    }

    #[test]
    fn auto_update_toast_is_chrome_not_active_spinner() {
        // Claude Code's auto-update notification toast sits in the footer of an
        // otherwise-idle screen: its leading glyph passes `is_spinner_noise`
        // and the trailing `…` passes the spinner-ellipsis check, so it used to
        // be treated as a live spinner and kept the agent stuck reporting
        // `Working` at an empty prompt. It must be recognised as static chrome.
        let parser = ClaudeScreenParser;
        let sep = "──────────────────────────────";
        let idle_with_toast = format!(
            "● Done.\n\
             ✻ Cooked for 1m 2s\n\
             ✘ Auto-update failed: no write permission …\n\
             {sep}\n\
             ❯\n\
             {sep}\n\
             ⏵⏵ bypass permissions on (shift+tab to cycle) · …\n"
        );
        assert!(
            !ClaudeScreenParser::has_active_spinner_line(&idle_with_toast),
            "auto-update toast must not be treated as an active spinner"
        );
        assert!(
            parser.is_idle(&idle_with_toast),
            "an empty prompt with only the auto-update toast on screen is idle"
        );

        // A genuine spinner line is still detected.
        let working = format!(
            "✶ Befuddling… (10m · thinking)\n\
             {sep}\n\
             ❯\n\
             {sep}\n\
             ⏵⏵ bypass permissions on (shift+tab to cycle)\n"
        );
        assert!(
            ClaudeScreenParser::has_active_spinner_line(&working),
            "a real spinner line must still be detected"
        );
        assert!(
            !parser.is_idle(&working),
            "must not be idle while a real spinner is on screen"
        );
    }

    #[test]
    fn indented_prose_with_ellipsis_paren_is_not_active_spinner() {
        let parser = ClaudeScreenParser;
        let sep = "──────────────────────────────";
        // A reply bullet whose `…` is followed by ` (` has the shape of a
        // live `Verb… (status)` spinner, but it renders indented under `●`.
        let idle = format!(
            "● Filed two follow-ups:\n  \
             - first: look at head abc123… (and two others) next\n  \
             - second: trim reads\n\
             ✻ Cogitated for 15s · done 7:43 AM\n\
             {sep}\n\
             ❯\n\
             {sep}\n  \
             ⏵⏵ bypass permissions on (shift+tab to cycle)\n"
        );
        assert!(
            !ClaudeScreenParser::has_active_spinner_line(&idle),
            "an indented reply bullet must not be treated as an active spinner"
        );
        assert!(
            parser.is_idle(&idle),
            "the finished turn's empty prompt is idle"
        );

        // The same `… (` shape at column 0 is a live spinner.
        let working = format!(
            "● Filed two follow-ups:\n\
             ✶ Befuddling… (10s · ↓ 1.2k tokens)\n\
             {sep}\n\
             ❯\n\
             {sep}\n  \
             ⏵⏵ bypass permissions on (shift+tab to cycle)\n"
        );
        assert!(ClaudeScreenParser::has_active_spinner_line(&working));
        assert!(!parser.is_idle(&working));

        // An indented API-error retry row is still a live spinner.
        let retrying = format!(
            "● Running the tests now.\n   \
             ✻ API error · Retrying in 12s · attempt 4/10\n\
             {sep}\n\
             ❯\n\
             {sep}\n"
        );
        assert!(ClaudeScreenParser::has_active_spinner_line(&retrying));
        assert!(!parser.is_idle(&retrying));
    }

    #[test]
    fn a_human_gated_banner_holds_is_idle_but_not_the_prompt_reading() {
        let parser = ClaudeScreenParser;
        let sep = "─".repeat(40);
        // A resumed session repaints the old banner above an empty composer.
        let parked = format!(
            "❯ old task\n  \
             ⎿  Not logged in · Please run /login\n\
             {sep}\n\
             ❯\n\
             {sep}\n  \
             ⏵⏵ bypass permissions on (shift+tab to cycle)\n"
        );
        assert!(!parser.is_idle(&parked));
        assert!(parser.is_idle_past_error_hold(&parked));

        // Something running below the banner is not a prompt reading either.
        let working = format!(
            "❯ old task\n  \
             ⎿  Not logged in · Please run /login\n\
             ✶ Befuddling… (3s · ↓ 12 tokens)\n\
             {sep}\n\
             ❯\n\
             {sep}\n  \
             ⏵⏵ bypass permissions on (shift+tab to cycle)\n"
        );
        assert!(!parser.is_idle(&working));
        assert!(!parser.is_idle_past_error_hold(&working));
    }

    #[test]
    fn is_idle_false_while_background_agent_running() {
        // A backgrounded `Agent(...)` subagent is still running: the main turn
        // has settled to an empty `❯` prompt, but Claude Code shows
        // `✻ Waiting for 1 background agent to finish` above the input and a
        // `◯ <agent> … ↓ Nk tokens` manager panel below it. The `⏵⏵` bypass
        // line has NO "↓ to manage" (that only appears for shells/monitors), so
        // without the background-agent guard `is_idle` sees the empty prompt and
        // wrongly reports idle while real work is ongoing.
        let parser = ClaudeScreenParser;
        let sep = "──────────────────────────────";
        let waiting = format!(
            "● The code-review subagent is running against the integration branch.\n\
             ✻ Waiting for 1 background agent to finish\n\
             ✘ Auto-update failed: no write permission …\n\
             {sep}\n\
             ❯\n\
             {sep}\n\
             ⏵⏵ bypass permissions on (shift+tab to  · …  ● main◯ general-purpose  Cod… 24s · ↓ 22.7k tokens\n"
        );
        assert!(
            ClaudeScreenParser::has_background_agent_running(&waiting),
            "the 'Waiting for N background agent to finish' line must be detected"
        );
        assert!(
            !parser.is_idle(&waiting),
            "must not be idle while a background agent is still running"
        );

        // Plural form is also recognised.
        let waiting_plural =
            format!("✻ Waiting for 2 background agents to finish\n{sep}\n❯\n{sep}\n");
        assert!(
            !parser.is_idle(&waiting_plural),
            "must not be idle while multiple background agents are running"
        );

        // Control: a genuinely idle screen (no background agent) is still idle.
        let idle = format!("● Done.\n✻ Cooked for 1m 2s\n{sep}\n❯\n{sep}\n");
        assert!(
            parser.is_idle(&idle),
            "a settled empty prompt with no background agent is idle"
        );

        // Stale history must NOT strand the session: an assistant bullet or a
        // `❯` prompt echo that merely mentions "waiting for the background agent
        // to finish" is not the live status line. Once the real background agent
        // has finished (no `✻ Waiting …` status line left) the empty prompt is
        // idle — mirrors the stale-line guards on the spinner/error checks.
        let stale_bullet = format!(
            "● I'll wait for the background agent to finish, then report back.\n\
             ✻ Cooked for 1m 2s\n{sep}\n❯\n{sep}\n"
        );
        assert!(
            !ClaudeScreenParser::has_background_agent_running(&stale_bullet),
            "a response bullet mentioning the phrase is not the live status line"
        );
        assert!(
            parser.is_idle(&stale_bullet),
            "a stale assistant mention of a background agent must not block idle"
        );

        let stale_prompt_echo =
            format!("❯ wait for the background agent to finish\n{sep}\n❯\n{sep}\n");
        assert!(
            !ClaudeScreenParser::has_background_agent_running(&stale_prompt_echo),
            "a `❯` prompt echo mentioning the phrase is not the live status line"
        );
    }

    #[test]
    fn is_idle_true_after_background_agents_finished() {
        // When the background agents finish, Claude commits
        // `● Agent … finished` bullets BELOW the earlier
        // `✻ Waiting for N background agent(s) to finish` spinner lines, but those
        // stale spinner lines remain in the visible transcript. They must not be
        // read as a live background agent — otherwise `is_idle` returns false
        // forever and the worker is stranded in `Working` (never drains queued
        // input, never fires the incomplete-todos nudge).
        let parser = ClaudeScreenParser;
        let sep = "──────────────────────────────";

        let settled = format!(
            "✻ Waiting for 2 background agents to finish\n\
             ● Agent \"Grep agents table schema and commands.ts\" finished · 1m 2s\n\
             ● Waiting for the last background research agent to finish.\n\
             ✻ Waiting for 1 background agent to finish\n\
             ● Agent \"Find buildTaskAssignment usage\" finished · 1m 25s\n\
             ● Answer submitted to coordinator. All todos complete.\n\
             ✻ Cogitated for 8s\n\
             ✘ Auto-update failed: no write permission to npm prefix · Run /doctor\n\
             {sep}\n\
             ❯\n\
             {sep}\n\
             ⏵⏵ bypass permissions on (shift+tab to cycle) · ← for agents\n"
        );
        assert!(
            !ClaudeScreenParser::has_background_agent_running(&settled),
            "stale `✻ Waiting …` lines superseded by later `●` bullets are not live"
        );
        assert!(
            parser.is_idle(&settled),
            "a settled empty prompt is idle once the background agents have finished"
        );

        // Mixed case: agent A finished, agent B still running. The stale
        // `✻ Waiting for 2 …` line (superseded by `● Agent A finished`) must be
        // ignored, but the live decremented `✻ Waiting for 1 …` below it — with
        // nothing superseding it — must keep the session Working.
        let mixed = format!(
            "✻ Waiting for 2 background agents to finish\n\
             ● Agent A finished · 30s\n\
             ✻ Waiting for 1 background agent to finish\n\
             {sep}\n\
             ❯\n\
             {sep}\n\
             ⏵⏵ bypass permissions on (shift+tab to cycle)\n"
        );
        assert!(
            ClaudeScreenParser::has_background_agent_running(&mixed),
            "the live decremented `✻ Waiting for 1 …` line must still be detected"
        );
        assert!(
            !parser.is_idle(&mixed),
            "must not be idle while one background agent is still running"
        );

        // A live waiting line with user-typed text in the input box: the `❯ text`
        // echo lives BELOW the upper separator (outside the content area) and must
        // not supersede the live status line via the `content_end` bound.
        let live_with_typed_input = format!(
            "● Kicked off the research agent.\n\
             ✻ Waiting for 1 background agent to finish\n\
             {sep}\n\
             ❯ meanwhile, draft the summary\n\
             {sep}\n\
             ⏵⏵ bypass permissions on (shift+tab to cycle)\n"
        );
        assert!(
            ClaudeScreenParser::has_background_agent_running(&live_with_typed_input),
            "typed input below the separator must not mark the live waiting line stale"
        );
        assert!(
            !parser.is_idle(&live_with_typed_input),
            "must not be idle while a background agent runs, even with queued input"
        );
    }

    #[test]
    fn latest_response_is_current_turn_detects_stale_block() {
        let parser = ClaudeScreenParser;
        // `content` here is the transcript area (extract_content output) — the
        // live input prompt is already stripped, so a `❯ <text>` line is a
        // submitted user message.

        // A submitted user message after the latest assistant block => stale.
        // (`● Reading 1 file…` is in-flight status, not a message.)
        let stale = concat!(
            "● Plan updated and resubmitted.\n",
            "❯ check how we display big drawers\n",
            "● Reading 1 file…\n",
        );
        assert!(!parser.latest_response_is_current_turn(stale));

        // The latest block answers the most recent user message => current.
        let current = concat!(
            "❯ check how we display big drawers\n",
            "● Good questions. Here's what the two are.\n",
        );
        assert!(parser.latest_response_is_current_turn(current));

        // No user message at all (autonomous turn) => current.
        let autonomous = "● Now let me write the new component.\n";
        assert!(parser.latest_response_is_current_turn(autonomous));
    }

    #[test]
    fn marker_with_tool_detail_but_no_ellipsis_stays_message() {
        // `● Thinking` owns a `⎿` block but has no terminating ellipsis — it is
        // a genuine message (mirrors detector::marker_paint_flicker test).
        let parser = ClaudeScreenParser;
        let content = concat!("● Thinking\n", "  ⎿  This one needs a moment…\n");
        assert_eq!(
            parser.extract_responses(content),
            vec!["Thinking".to_string()]
        );
    }

    /// Candidate literals from Claude Code 2.1.318's credential error renderer.
    /// The login-time-limit and not-logged-in forms also have live captures.
    const CREDENTIAL_BANNERS: &[&str] = &[
        "Not logged in · Please run /login",
        "Login expired · Please run /login",
        "Login reached its time limit · Please run /login",
        "OAuth token revoked · Please run /login",
        "Authentication required · Sign in again to continue",
        "Invalid API key · Fix external API key",
        "Invalid auth token · Fix external auth token",
        "Your ANTHROPIC_API_KEY belongs to a disabled organization · Update or unset the environment variable",
        "Your organization has disabled API key authentication · Run /login to sign in with your claude.ai account",
        "Anthropic profile login expired · Re-authenticate your Anthropic profile",
        "Failed to authenticate: this login reached its time limit · Sign in again to continue",
        "Failed to authenticate: OAuth session expired and could not be refreshed",
        "Failed to authenticate: OAuth token revoked. Please log in again or contact your administrator.",
        "Session expired. Please run /login to sign in again.",
        "OAuth refresh token is no longer valid; run /login to re-authenticate",
        "Your apiKeyHelper script is failing · This usually means you need to re-authenticate with your provider · Run /status to see the script's error output",
        "The gateway could not authenticate with its upstream provider — contact your gateway administrator",
        "Authentication error · The gateway could not authenticate with its upstream provider — contact your gateway administrator",
        "Please run /login · API Error: 401 {\"type\":\"error\",\"error\":{\"type\":\"authentication_error\",\"message\":\"invalid x-api-key\"}}",
        "Failed to authenticate. API Error: 403 {\"type\":\"error\",\"error\":{\"type\":\"permission_error\"}}",
        "Please run /login and sign in with your Claude.ai account (not Console).",
        "Invalid ANTHROPIC_CUSTOM_HEADERS · Fix the environment variable",
        "Invalid request header from the environment · Fix the environment variable",
        "AWS credentials expired or invalid · refresh your AWS credentials and retry",
        "AWS authentication failed · if credentials are current, check AWS permissions and model access",
        "Google Cloud credentials expired or invalid · refresh your Google Cloud credentials and retry",
        "Google Cloud authentication failed · if credentials are current, check GCP IAM permissions and Vertex AI model access",
        "Microsoft Foundry authentication failed · if credentials are current, check access to the Foundry resource",
        "Gateway refused the request · signing in again won't change this — check with your gateway administrator",
        "Not logged in. This session uses a Cloud gateway; start `claude` and sign in with /login.",
    ];

    #[test]
    fn credential_banners_classify_and_never_become_response_blocks() {
        let parser = ClaudeScreenParser;
        for body in CREDENTIAL_BANNERS {
            for marker in RESPONSE_MARKER_CHARS.iter().copied().chain(['⎿']) {
                let line = format!("  {marker}  {body}");
                let error = parser.classify_error(&line).expect(&line);
                assert_eq!(error.kind, AgentErrorKind::AuthFailure, "{line}");
                assert_eq!(error.provider_code, None, "{line}");
                assert_eq!(error.message.as_deref(), Some(*body), "{line}");
                assert!(ClaudeScreenParser::is_ui_chrome(body), "{body}");
                assert!(
                    parser.extract_responses(&format!("{line}\n❯ ")).is_empty(),
                    "{line}"
                );
            }
        }
    }

    /// The live signed-out chrome, at both recorded geometries, and the
    /// conversation copies of it that must not count.
    #[test]
    fn live_auth_footer_matches_chrome_not_conversation() {
        let parser = ClaudeScreenParser;
        let rule = "─".repeat(60);
        let screen = |history: &str, notice: &str, draft: &str, status: &str| {
            format!("{history}\n{notice}\n{rule}\n❯ {draft}\n{rule}\n{status}\n")
        };
        const STATUS: &str = "  ⏵⏵ bypass permissions on (shift+tab to cycle)";
        for (notice, status) in [
            ("          Not logged in · Run /login", STATUS),
            ("          Not logged in · run /login", STATUS),
            (
                "",
                "  ⏵⏵ bypass permissions on (shift+tab to cycle)                    Not logged in · Run /login",
            ),
        ] {
            let screen = screen("history", notice, "", status);
            assert!(parser.live_auth_footer(&screen), "{screen}");
        }
        for copy in [
            "  ⎿  Not logged in · Run /login",
            "● Not logged in · Run /login",
            "⏺ the footer reads Not logged in · Run /login",
            "❯ Not logged in · Run /login",
            "  ⎿  Not logged in · Please run /login",
            "Authentication error · Try again",
            // The second row of a prompt that quotes the footer.
            "❯ The terminal says\n  Not logged in · Run /login",
            "  ⏵⏵ bypass permissions on · Not logged in · Run /login",
        ] {
            let answered = format!("{copy}\n  ⎿  Not logged in · Please run /login");
            for screen in [
                screen(copy, "", "", STATUS),
                screen(&answered, "", "", STATUS),
                // Without a composer there is no chrome to read.
                format!("history\n{copy}\n"),
            ] {
                assert!(!parser.live_auth_footer(&screen), "{screen}");
            }
        }
        let draft = "The terminal says\n  Not logged in · Run /login";
        assert!(!parser.live_auth_footer(&screen("history", "", draft, STATUS)));
    }

    #[test]
    fn credential_refresh_exceptions_keep_non_auth_kinds() {
        let parser = ClaudeScreenParser;
        for (body, kind) in [
            (
                "Could not refresh your login because another Claude Code process is refreshing it (or exited mid-refresh) · Try again in a minute",
                AgentErrorKind::Network,
            ),
            (
                "Could not refresh your login: the disk that holds the Claude Code config directory (~/.claude by default), or your disk quota on it, is full · Signing in again won't help",
                AgentErrorKind::Unknown,
            ),
            (
                "Authentication error · This may be a temporary network issue, please try again",
                AgentErrorKind::Network,
            ),
        ] {
            for marker in RESPONSE_MARKER_CHARS.iter().copied().chain(['⎿']) {
                let line = format!("{marker} {body}");
                let error = parser.classify_error(&line).expect(&line);
                assert_eq!(error.kind, kind, "{line}");
                assert_eq!(error.message.as_deref(), Some(body));
                assert!(parser.extract_responses(&format!("{line}\n❯ ")).is_empty());
            }
        }
    }

    #[test]
    fn credential_footers_and_source_mentions_are_not_errors() {
        let parser = ClaudeScreenParser;
        for footer in [
            "Not logged in · Run /login",
            "Authentication error · Try again",
            "apiKeyHelper is taking a while",
        ] {
            for marker in ["", "● ", "⎿ ", "⏵⏵ bypass permissions on · "] {
                let line = format!("{marker}{footer}");
                assert_eq!(parser.classify_error(&line), None, "{line}");
            }
        }
        for body in CREDENTIAL_BANNERS {
            for prefix in [
                "⎿ src/auth.rs:12: ",
                "⎿ $ printf ",
                "● src/auth.rs:12: ",
                "● $ printf ",
                "● The error says: ",
                "❯ ",
            ] {
                let line = format!("{prefix}{body}");
                assert_eq!(parser.classify_error(&line), None, "{line}");
            }
        }
        for body in [
            "Failed to authenticate: connection timed out",
            "Failed to authenticateness is not an error label",
            "Please run /loginx",
            "AWS authentication failedness",
            "could not save refresh token: disk full",
            "Invalid API keys are mentioned in this example",
            "Login expiredness is not an error label",
        ] {
            assert_eq!(parser.classify_error(&format!("● {body}")), None, "{body}");
        }
    }

    #[test]
    fn live_auth_banner_holds_idle_only_until_real_recovery() {
        let parser = ClaudeScreenParser;
        let banner = "● Login reached its time limit · Please run /login";
        let fresh = format!("✽ Wibbling…\n{banner}\n❯ ");
        assert!(!parser.error_banner_is_stale(&fresh));
        assert!(parser.has_live_error_banner(&fresh));
        assert!(!parser.is_idle(&fresh));

        let multiple = format!("{banner}\n● OAuth token revoked · Please run /login\n❯ ");
        assert!(!parser.error_banner_is_stale(&multiple));
        assert!(!parser.is_idle(&multiple));

        let effort = format!("{banner}\n● high · /effort\n❯ ");
        assert!(!parser.error_banner_is_stale(&effort));
        assert!(parser.has_live_error_banner(&effort));
        assert!(!parser.is_idle(&effort));

        let response = format!("{banner}\n● Signed in. Ready to continue.\n❯ ");
        assert!(parser.error_banner_is_stale(&response));
        assert!(!parser.has_live_error_banner(&response));
        assert!(parser.is_idle(&response));

        let spinner = format!("{banner}\n✽ Wibbling…\n❯ ");
        assert!(parser.error_banner_is_stale(&spinner));
        assert!(!parser.has_live_error_banner(&spinner));
        assert!(!parser.is_idle(&spinner));

        let tool = format!("{banner}\n● Bash(echo authenticated)\n❯ ");
        assert!(parser.error_banner_is_stale(&tool));
        assert!(!parser.has_live_error_banner(&tool));

        // Non-auth errors keep the ordinary idle-timer behaviour.
        for banner in ["⎿ overloaded", "⎿ network error"] {
            assert!(parser.is_idle(&format!("{banner}\n❯ ")), "{banner}");
        }
        for banner in [
            "⎿ You've hit your limit · resets 7pm (UTC)",
            "● API Error: 500 Internal server error",
        ] {
            assert!(!parser.error_banner_is_stale(&format!("{banner}\n● high · /effort")));
            assert!(parser.error_banner_is_stale(&format!("{banner}\n● Resumed work.")));
        }
    }

    /// What Claude 2.1.308 renders with an empty config dir and onboarding
    /// skipped: the footer at the idle prompt, then the reply to a message.
    #[test]
    fn classify_error_not_logged_in_reply_is_auth_failure() {
        let parser = ClaudeScreenParser;
        let error = parser
            .classify_error("  ⎿  Not logged in · Please run /login")
            .expect("the not-logged-in reply is an error");
        assert_eq!(error.kind, AgentErrorKind::AuthFailure);
        assert_eq!(
            error.message.as_deref(),
            Some("Not logged in · Please run /login")
        );
        // The idle footer is chrome, not an error frame.
        assert_eq!(
            parser.classify_error(
                " ⏵⏵ bypass permissions on (shift+tab to cycle) · ← for agents Not logged in · Run /login"
            ),
            None
        );
        // Tool output that merely mentions the phrase mid-line stays quiet.
        assert_eq!(
            parser.classify_error("⎿  src/auth.rs:12: // user not logged in yet"),
            None
        );
    }

    #[test]
    fn classify_error_requires_tool_result_prefix() {
        let parser = ClaudeScreenParser;
        // Assistant text mentioning error keywords must NOT trigger errors.
        assert_eq!(
            parser.classify_error("I'll handle the overloaded state"),
            None
        );
        assert_eq!(parser.classify_error("● The rate limit was exceeded"), None);
        assert_eq!(
            parser.classify_error("❯ Worker agent 19 state → errored (overloaded)."),
            None
        );
        assert_eq!(
            parser.classify_error("  connection error in the logs"),
            None
        );
        // Only ⎿-prefixed lines trigger errors.
        assert!(parser.classify_error("⎿  overloaded").is_some());
        assert!(parser.classify_error("  ⎿  rate limit exceeded").is_some());
        assert!(parser.classify_error("⎿  network error").is_some());
        // A genuine API error line: the label begins the body and a JSON body follows.
        // An `API Error:` frame whose detail names no known failure: the frame
        // itself is the evidence, so the kind is `Unknown` and Claude Code's
        // own label rides along as the provider code.
        assert!(matches!(
            parser.classify_error("⎿  API Error: {\"type\":\"api_error\"}"),
            Some(AgentError { kind: AgentErrorKind::Unknown, provider_code: Some(ref c), .. })
                if c == CLAUDE_API_ERROR_CODE
        ));

        // `⎿` also prefixes tool OUTPUT — grep results and Bash command echoes —
        // which legitimately contain error keywords as substrings (an agent
        // grepping this codebase for its own error kinds). The keyword is not at
        // the start of the line body, so these must NOT be classified as errors.
        assert_eq!(
            parser.classify_error(
                "⎿  $ grep -n \"errored\\|Overloaded\\|api_error\" runtime/src/wire.rs"
            ),
            None,
            "a Bash command echo mentioning error keywords is not an error"
        );
        assert_eq!(
            parser.classify_error(
                "⎿  runtime/src/wire.rs:120:    AgentErrorKind::Overloaded => \"overloaded\","
            ),
            None,
            "a grep result line mentioning an error keyword is not an error"
        );
        assert_eq!(
            parser.classify_error("⎿  wire.rs:9:    Network,  // connection refused, etc."),
            None,
            "a source line mentioning a network-error keyword is not an error"
        );
    }

    #[test]
    fn classify_error_api_error_prefix_classifies_kind() {
        let parser = ClaudeScreenParser;
        // Braceless transport failures (no JSON body) must still be detected —
        // the "API Error:" label confirms a real error frame. Regression: the
        // old `contains('{')` gate dropped these entirely.
        assert!(
            matches!(
                parser.classify_error("⎿  API Error: Connection error."),
                Some(AgentError {
                    kind: AgentErrorKind::Network,
                    ..
                })
            ),
            "braceless 'API Error: Connection error.' must be a Network error, got: {:?}",
            parser.classify_error("⎿  API Error: Connection error.")
        );
        // A 529 overloaded error carries its kind inside the JSON body; the
        // "API Error:" frame lets us keep the `Overloaded` label rather than
        // downgrading to a generic api_error.
        assert!(
            matches!(
                parser.classify_error(
                    "⎿  API Error: 529 {\"type\":\"error\",\"error\":{\"type\":\"overloaded_error\",\"message\":\"Overloaded\"}}"
                ),
                Some(AgentError { kind: AgentErrorKind::Overloaded, .. })
            ),
            "a 529 API error must classify as Overloaded"
        );
        // The status Claude prints after the label decides when the body's
        // prose names nothing (the JSON body wraps onto later screen lines).
        assert!(matches!(
            parser.classify_error("⎿  API Error: 500 {\"type\":\"error\",\"error\":{\"type\":\"api_error\"}}"),
            Some(AgentError { kind: AgentErrorKind::Network, provider_code: Some(ref c), .. })
                if c == CLAUDE_API_ERROR_CODE
        ));
        assert!(matches!(
            parser.classify_error("⎿  API Error: 401 {\"type\":\"error\""),
            Some(AgentError {
                kind: AgentErrorKind::AuthFailure,
                ..
            })
        ));
        // No whole status and no recognised prose: generic api_error.
        for body in [
            "⎿  API Error: 5",
            "⎿  API Error: 5000 gremlin",
            "⎿  API Error: zq-77",
        ] {
            assert!(
                matches!(
                    parser.classify_error(body),
                    Some(AgentError { kind: AgentErrorKind::Unknown, provider_code: Some(ref c), .. })
                        if c == CLAUDE_API_ERROR_CODE
                ),
                "{body}: {:?}",
                parser.classify_error(body)
            );
        }
    }

    #[test]
    fn classify_error_quota_anchored_to_banner_start() {
        let parser = ClaudeScreenParser;
        // A grep/doc result line that merely mentions the quota phrasing is tool
        // output, not a live quota halt — the banner always begins with the
        // pronoun ("You're …" / "You've …"), a grep result begins with a path.
        assert_eq!(
            parser.classify_error(
                "⎿  docs/limits.md:5: when you hit your usage limit it resets hourly"
            ),
            None,
            "a doc line mentioning quota words must not be classified as QuotaExceeded"
        );
        // Genuine banners still classify.
        let banner = parser
            .classify_error("⎿  You've hit your session limit · resets 5pm (UTC)")
            .expect("genuine banner classifies");
        assert!(matches!(banner.kind, AgentErrorKind::QuotaExceeded(_)));
        // A quota park carries no `api_error` code, which is what keeps the
        // supervisor's connection-drop nudge away from it.
        assert_eq!(banner.provider_code, None);
    }

    #[test]
    fn classify_connection_closed_mid_response() {
        let parser = ClaudeScreenParser;
        // Claude renders a dropped connection as a `●` response bullet (no ⎿,
        // no JSON body) — it must still be classified as a recoverable api_error.
        let line =
            "● API Error: Connection closed mid-response. The response above may be incomplete.";
        // A dropped connection is a transport fault, so it now carries the
        // `network` kind rather than a generic bucket. The `api_error`
        // provider code is what the supervisor's self-nudge arms on, so that
        // recovery still fires.
        let closed = parser.classify_error(line).expect("must classify");
        assert_eq!(closed.kind, AgentErrorKind::Network);
        assert_eq!(closed.provider_code.as_deref(), Some(CLAUDE_API_ERROR_CODE));
        // Indentation / leading whitespace must not defeat detection.
        let indented = parser
            .classify_error(
                "   ● API Error: Connection closed mid-response. The response above may be incomplete."
            )
            .expect("indentation must not defeat detection");
        assert_eq!(indented.kind, AgentErrorKind::Network);
        assert_eq!(
            indented.provider_code.as_deref(),
            Some(CLAUDE_API_ERROR_CODE)
        );
        // Prose that merely mentions "API error" without the incomplete-response
        // marker must NOT trigger (avoids false positives on assistant text).
        assert_eq!(
            parser.classify_error("● I hit an API error earlier but recovered"),
            None,
        );
    }

    #[test]
    fn connection_closed_error_is_ui_chrome_not_a_message() {
        let parser = ClaudeScreenParser;
        // The error line carries a `●` marker but must not be extracted as an
        // assistant response (which would pollute deltas and clear Errored).
        let screen =
            "● API Error: Connection closed mid-response. The response above may be incomplete.\n";
        assert!(
            parser.extract_responses(screen).is_empty(),
            "connection-closed error must not surface as a response block, got: {:?}",
            parser.extract_responses(screen)
        );
    }

    #[test]
    fn classify_error_bullet_api_error_banner() {
        let parser = ClaudeScreenParser;
        // Claude Code renders provider-side API failures as a `●` response
        // bullet (human-readable text, no ⎿, no JSON body). These must classify
        // so the errored agent is not mis-read as Idle.
        // A 500 lands on the same kind as an HTTP 500 reported by codex or
        // opencode, instead of the generic bucket it used to fall into.
        let five_hundred = parser
            .classify_error(
                "● API Error: 500 Internal server error. This is a server-side issue, \
                 usually temporary — try again in a moment. If it persists, check \
                 https://status.claude.com.",
            )
            .expect("a `●`-bullet 500 banner must classify");
        assert_eq!(five_hundred.kind, AgentErrorKind::Network);
        assert_eq!(
            five_hundred.provider_code.as_deref(),
            Some(CLAUDE_API_ERROR_CODE)
        );
        // 529 carries its kind in the human text ("Overloaded") — keep the
        // specific Overloaded label rather than downgrading to generic api_error.
        assert_eq!(
            parser
                .classify_error(
                    "● API Error: 529 Overloaded. This is a server-side issue, usually \
                     temporary — try again in a moment. If it persists, check \
                     https://status.claude.com."
                )
                .map(|e| e.kind),
            Some(AgentErrorKind::Overloaded),
            "a `●`-bullet 529 Overloaded banner must classify as Overloaded"
        );
        // Indentation must not defeat detection.
        assert_eq!(
            parser
                .classify_error("   ● API Error: 500 Internal server error.")
                .map(|e| e.kind),
            Some(AgentErrorKind::Network),
        );
        // Prose that merely mentions an API error (body does not begin with the
        // "API Error:" label) must NOT trigger.
        assert_eq!(
            parser.classify_error("● I hit an API error earlier but recovered"),
            None,
        );
    }

    /// Claude's own notices share the `∷` marker with its API errors. They are
    /// neither errors nor answers nor work, and they do not end an error above.
    #[test]
    fn a_notice_is_neither_error_nor_message_nor_spinner() {
        let parser = ClaudeScreenParser;
        let notice = "∷ Switched to Opus 5.6 for this session…";
        assert_eq!(parser.classify_error(notice), None);
        assert!(!ClaudeScreenParser::is_spinner_noise(notice));
        assert!(parser.extract_responses(notice).is_empty());
        let bar = "─".repeat(40);
        assert!(parser.is_idle(&format!("{notice}\n\n{bar}\n❯ \n{bar}\n")));
        assert_eq!(
            parser.extract_responses(&format!("● The answer.\n{notice}\n")),
            vec!["The answer.".to_string()],
            "a notice is not appended to the answer above it"
        );
        let below_error = format!("∷ API Error: 402 Payment required\n\n{notice}\n\n❯ \n");
        assert!(!parser.error_banner_is_stale(&below_error));
        assert_eq!(
            parser
                .classify_error("∷ API Error: 402 Payment required")
                .map(|e| e.kind),
            Some(AgentErrorKind::InsufficientCredits)
        );
    }

    #[test]
    fn bullet_api_error_banner_is_ui_chrome_not_a_message() {
        let parser = ClaudeScreenParser;
        // The 500/529 banners carry a `●` marker but must not be extracted as an
        // assistant response (which would pollute deltas and clear Errored).
        for screen in [
            "● API Error: 500 Internal server error. This is a server-side issue.\n",
            "● API Error: 529 Overloaded. This is a server-side issue.\n",
        ] {
            assert!(
                parser.extract_responses(screen).is_empty(),
                "bullet API-error banner must not surface as a response block, got: {:?}",
                parser.extract_responses(screen)
            );
        }
    }

    #[test]
    fn parse_api_error_retry_line_extracts_reason_attempt_and_max() {
        // The exact rendering from the user PTY capture.
        assert_eq!(
            parse_api_error_retry_line("✻ API error · Retrying in 0s · attempt 7/10"),
            Some(("API error".to_string(), 7, Some(10))),
        );
        // A no-total ("attempt N") form parses with max = None.
        assert_eq!(
            parse_api_error_retry_line("✽ API error · Retrying in 3s · attempt 2"),
            Some(("API error".to_string(), 2, None)),
        );
        // Indentation must not defeat detection.
        assert_eq!(
            parse_api_error_retry_line("   ✻ API error · Retrying in 12s · attempt 4/10"),
            Some(("API error".to_string(), 4, Some(10))),
        );
        // A nonsensical zero total is dropped to None (never emit max: 0).
        assert_eq!(
            parse_api_error_retry_line("✻ API error · Retrying in 0s · attempt 1/0"),
            Some(("API error".to_string(), 1, None)),
        );
        // Newer CLI builds put the specific error in the reason segment instead
        // of the literal "API error", and truncate it with a trailing `…`
        // (`✻ 529 Overl… · Retrying in 31s · attempt 8/10`). The retry line must
        // still parse, with the trailing `…` trimmed from the reason.
        assert_eq!(
            parse_api_error_retry_line("✻ 529 Overl… · Retrying in 31s · attempt 8/10"),
            Some(("529 Overl".to_string(), 8, Some(10))),
        );
    }

    #[test]
    fn parse_api_error_retry_line_rejects_non_retry_lines() {
        // A normal working spinner is not a retry.
        assert_eq!(parse_api_error_retry_line("✻ Herding files… (12s)"), None);
        // A `●` response bullet mentioning the words is not a retry status line.
        assert_eq!(
            parse_api_error_retry_line("● The API error retry logic uses attempt counts"),
            None,
        );
        // Prose without a spinner glyph is not a retry.
        assert_eq!(
            parse_api_error_retry_line("api error · retrying · attempt 3"),
            None,
        );
        // A `⎿` tool-output line quoting the text is not a retry status line.
        assert_eq!(
            parse_api_error_retry_line("⎿  grep: \"API error · Retrying · attempt 7/10\""),
            None,
        );
    }

    #[test]
    fn api_error_retry_line_is_active_spinner_not_idle() {
        let parser = ClaudeScreenParser;
        // A finished turn settling at an empty prompt while the CLI auto-retries
        // an API error: the retry line must count as an active spinner so the
        // agent is NOT reported idle.
        let screen = "● Running the tests now.\n\
             ✻ API error · Retrying in 0s · attempt 7/10\n\
             ────────────────────────────\n\
             ❯\n\
             ────────────────────────────\n";
        assert!(
            ClaudeScreenParser::has_active_spinner_line(screen),
            "API-error retry line must be treated as an active spinner"
        );
        assert!(
            !parser.is_idle(screen),
            "must not be idle while auto-retrying an API error"
        );
        // And `detect_retrying` surfaces the parsed activity.
        assert_eq!(
            parser.detect_retrying(screen),
            Some(WorkingActivity::Retrying {
                reason: "API error".to_string(),
                attempt: 7,
                max: Some(10),
            }),
        );
    }

    #[test]
    fn detect_retrying_ignores_stale_retry_line_with_newer_output_below() {
        let parser = ClaudeScreenParser;
        // A retry line that the agent has already moved past: a fresh `●`
        // response bullet streams in below it. The retry line is now history and
        // must NOT force Retrying (the live activity is the new response).
        let screen = "✻ API error · Retrying in 0s · attempt 7/10\n\
             ● Recovered — here is the answer.\n\
             ────────────────────────────\n\
             ❯\n\
             ────────────────────────────\n";
        assert_eq!(
            parser.detect_retrying(screen),
            None,
            "stale retry line with a newer response below must not report Retrying"
        );
    }

    #[test]
    fn classify_quota_exceeded() {
        let parser = ClaudeScreenParser;
        let line = "⎿  You're out of extra usage · resets 8pm (Europe/Istanbul)";
        let result = parser.classify_error(line);
        assert!(
            matches!(
                result,
                Some(AgentError {
                    kind: AgentErrorKind::QuotaExceeded(Some(_)),
                    ..
                })
            ),
            "expected QuotaExceeded with parsed reset time, got: {result:?}"
        );
    }

    #[test]
    fn classify_quota_exceeded_hit_your_limit_wording() {
        let parser = ClaudeScreenParser;
        let line = "⎿  You've hit your limit · resets 1pm (UTC)";
        let result = parser.classify_error(line);
        assert!(
            matches!(
                result,
                Some(AgentError {
                    kind: AgentErrorKind::QuotaExceeded(Some(_)),
                    ..
                })
            ),
            "expected QuotaExceeded with parsed reset time, got: {result:?}"
        );
    }

    #[test]
    fn classify_quota_auto_continue_notice() {
        // Claude Code 2.1.326 renders a cap reached as a turn completes as a
        // `●` notice, then idles at an empty prompt.
        let parser = ClaudeScreenParser;
        for line in [
            "● Usage limit reached · continuing automatically at 10:10pm · esc to cancel",
            "● Usage limit reached again · continuing automatically at 10:10pm · esc to cancel",
            "⏺ Usage limit reached · continuing automatically at Nov 18, 3pm · esc to cancel",
        ] {
            let result = parser.classify_error(line);
            assert!(
                matches!(
                    &result,
                    Some(AgentError {
                        kind: AgentErrorKind::QuotaExceeded(Some(_)),
                        provider_code: None,
                        message: Some(message),
                    }) if message.starts_with("Usage limit reached")
                ),
                "expected QuotaExceeded with a reset for {line:?}, got: {result:?}"
            );
        }
        // The reset already passed and the CLI is about to continue.
        assert_eq!(
            parser.classify_error(
                "● Usage limit reached · continuing automatically shortly · esc to cancel"
            ),
            None
        );
        // Assistant prose about the limit is not the notice.
        assert_eq!(
            parser.classify_error(
                "● Your usage limit has been reached, so I stopped partway through step 9d."
            ),
            None
        );
    }

    #[test]
    fn quota_auto_continue_notice_is_chrome_not_a_response() {
        assert!(ClaudeScreenParser::is_ui_chrome(
            "Usage limit reached · continuing automatically at 10:10pm · esc to cancel"
        ));
        let parser = ClaudeScreenParser;
        let content = "● Done with the ToriKit half.\n\
                       ● Usage limit reached · continuing automatically at 10:10pm · esc to cancel\n";
        let responses = parser.extract_responses(content);
        assert!(
            responses.iter().all(|r| !r.contains("Usage limit reached")),
            "notice must not surface as an assistant response, got: {responses:?}"
        );
    }

    #[test]
    fn classify_quota_exceeded_hit_your_session_limit_wording() {
        let parser = ClaudeScreenParser;
        // Newer wording inserts "session" between "your" and "limit" —
        // the older literal "hit your limit" match would miss this.
        let line = "⎿  You've hit your session limit · resets 5pm (UTC)";
        let result = parser.classify_error(line);
        assert!(
            matches!(
                result,
                Some(AgentError {
                    kind: AgentErrorKind::QuotaExceeded(Some(_)),
                    ..
                })
            ),
            "expected QuotaExceeded with parsed reset time, got: {result:?}"
        );
    }

    #[test]
    fn error_banner_stale_when_response_or_spinner_follows() {
        let parser = ClaudeScreenParser;

        // Stale + active spinner below the banner: agent resumed and is
        // working right now.
        let with_spinner = "\
  ⎿  You've hit your session limit · resets 11:10pm (UTC)
     /upgrade or /usage-credits to finish what you're working on.
● Good. Now I have everything I need. Let me write the three files:
● Write(tests/scenarios/travel-fail.scenario.ts)
✽ Wibbling… (7m 43s · ↓ 23.3k tokens)";
        assert!(
            parser.error_banner_is_stale(with_spinner),
            "banner with response bullets + active spinner below must be stale"
        );

        // Idle-after-recovery: banner left in scrollback, the agent finished
        // and sits at an empty prompt — no spinner, but `●` blocks below the
        // banner still mark it stale.
        let idle_after_recovery = "\
  ⎿  You've hit your session limit · resets 11:10pm (UTC)
     /upgrade or /usage-credits to finish what you're working on.
● All three files written. Done.
❯ ";
        assert!(
            parser.error_banner_is_stale(idle_after_recovery),
            "banner with response bullets below (no spinner) must still be stale"
        );

        // Genuine quota halt: the banner is the newest content, followed only
        // by chrome and the rate-limit dialog — no response bullet, no spinner.
        let genuine = "\
  ⎿  You're out of extra usage · resets 7pm (UTC)
✻ Cooked for 9m 12s
❯ /rate-limit-options
  What do you want to do?
  ❯ 1. Stop and wait for limit to reset
    2. Upgrade your plan";
        assert!(
            !parser.error_banner_is_stale(genuine),
            "genuine quota banner (nothing legitimate below it) must not be stale"
        );

        // No error line at all → never stale.
        assert!(
            !parser.error_banner_is_stale("● just some output\n❯ "),
            "content without an error line must not be stale"
        );

        // A spinner that lingers ABOVE a freshly-rendered genuine banner must
        // not suppress it — both staleness checks are anchored below the
        // banner, so this genuine halt stays reported.
        let spinner_above_banner = "\
✽ Wibbling… (7m 43s · ↓ 23.3k tokens)
  ⎿  You've hit your session limit · resets 5pm (UTC)
     /upgrade or /usage-credits to finish what you're working on.";
        assert!(
            !parser.error_banner_is_stale(spinner_above_banner),
            "a spinner above a genuine banner must not mark it stale"
        );

        // Generalized beyond quota: a non-quota error line (overloaded) with an
        // active spinner working below it is stale — the agent has resumed.
        let overloaded_then_working = "\
● Bash(grep -n Overloaded runtime/src/wire.rs)
  ⎿  overloaded
✽ Reticulating… (12s · ↓ 1.2k tokens · still thinking)";
        assert!(
            parser.error_banner_is_stale(overloaded_then_working),
            "an overloaded error with an active spinner below must be stale"
        );

        // A genuine overloaded error as the newest content (nothing working
        // below) must NOT be stale.
        let overloaded_halt = "\
● Let me retry the request.
  ⎿  overloaded
❯ ";
        assert!(
            !parser.error_banner_is_stale(overloaded_halt),
            "a genuine overloaded error (nothing working below) must not be stale"
        );
    }

    // Reset-time parser tests live next to the implementation in
    // `claude_reset_parse.rs`.

    fn fixture_screen_at_dir(dir: &str, end: u32) -> String {
        let base = std::path::Path::new(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures"));
        let fixture_dir = base.join(dir);
        let mut parser = vt100::Parser::new(50, 250, 0);
        for i in 0..=end {
            let bin_path = fixture_dir.join(format!("{i:04}.bin"));
            if let Ok(data) = std::fs::read(&bin_path) {
                parser.process(&data);
            }
        }
        parser.screen().contents()
    }

    /// Paint a 250x50 screen from `(row, column, text)` placements. Columns
    /// are terminal columns, which is the point: a double-width glyph moves
    /// everything after it by two.
    fn painted_screen(cells: &[(u16, u16, &str)]) -> vt100::Parser {
        let mut parser = vt100::Parser::new(50, 250, 0);
        let mut out = String::from("\x1bc\x1b[H\x1b[J");
        for (row, col, text) in cells {
            out.push_str(&format!("\x1b[{};{}H{text}", row + 1, col + 1));
        }
        parser.process(out.as_bytes());
        parser
    }

    /// A transcript on the left and Claude's git diff sidebar on the right.
    /// Every row the parser reads must stop at the gutter.
    fn diff_sidebar_screen(transcript: &[(u16, &str)]) -> vt100::Parser {
        let mut cells: Vec<(u16, u16, String)> = vec![
            (0, 161, "3 files changed +12 -4".to_string()),
            (0, 248, "✕".to_string()),
            (2, 161, "runtime/src/adapter/claude.rs   +12 -4".to_string()),
        ];
        for (i, row) in (4..20).enumerate() {
            cells.push((row, 161, format!("{:>4} + // sidebar line {i}", 100 + i)));
        }
        for (row, text) in transcript {
            cells.push((*row, 0, (*text).to_string()));
        }
        cells.push((45, 0, "─".repeat(250)));
        cells.push((46, 0, "❯".to_string()));
        cells.push((47, 0, "─".repeat(250)));
        cells.push((
            48,
            2,
            "⏵⏵ bypass permissions on (shift+tab to cycle) · esc to interrupt · /diff to hide diff"
                .to_string(),
        ));
        let borrowed: Vec<(u16, u16, &str)> =
            cells.iter().map(|(r, c, t)| (*r, *c, t.as_str())).collect();
        painted_screen(&borrowed)
    }

    #[test]
    fn diff_sidebar_is_cropped_off_every_row() {
        let parser = diff_sidebar_screen(&[
            (0, "● Now the app tests."),
            (2, "  Running cargo test --lib · 44s"),
        ]);
        let sanitized = ClaudeScreenParser.sanitize_screen(parser.screen());

        assert!(
            !sanitized.contains("sidebar line"),
            "sidebar rows leaked into the parsed screen:\n{sanitized}"
        );
        assert!(
            !sanitized.contains("files changed"),
            "sidebar header leaked"
        );
        assert!(sanitized.contains("● Now the app tests."));
        assert!(sanitized.contains("Running cargo test --lib · 44s"));
    }

    /// The sidebar's header and message alone, with an assistant response on
    /// the rows beside them. The close button already proves a panel is
    /// mounted, so a sparse one must crop like any other — otherwise that
    /// response row still carries panel text into the `Responding` preview.
    #[test]
    fn a_sparse_diff_sidebar_is_cropped_too() {
        let parser = painted_screen(&[
            (0, 0, "● Starting with step 1."),
            (0, 161, "No changes this session"),
            (0, 248, "✕"),
            (1, 0, "  Read 1 file"),
            (45, 0, &"─".repeat(250)),
            (46, 0, "❯"),
            (47, 0, &"─".repeat(250)),
            (48, 2, "⏵⏵ bypass permissions on · /diff to hide diff"),
        ]);
        let sanitized = ClaudeScreenParser.sanitize_screen(parser.screen());

        assert!(
            !sanitized.contains("No changes this session"),
            "sparse sidebar leaked:\n{sanitized}"
        );
        assert!(sanitized.contains("● Starting with step 1."));
    }

    /// No panel, so nothing may change — `contents()` must come back verbatim.
    /// The far-right `● high · /effort` badge and the auto-update toast are
    /// ordinary chrome that other parses already cope with.
    #[test]
    fn a_screen_without_a_sidebar_is_untouched() {
        let parser = painted_screen(&[
            (0, 0, "● Now the app tests."),
            (1, 0, "  Running cargo test --lib · 44s"),
            (35, 232, "● high · /effort"),
            (
                44,
                173,
                "✘ Auto-update failed: no write permission to npm prefix",
            ),
            (45, 0, &"─".repeat(250)),
            (46, 0, "❯"),
            (47, 0, &"─".repeat(250)),
            (48, 2, "⏵⏵ bypass permissions on (shift+tab to cycle)"),
        ]);
        assert_eq!(detect_right_panel_column(parser.screen()), None);
        assert_eq!(
            ClaudeScreenParser.sanitize_screen(parser.screen()),
            parser.screen().contents()
        );
    }

    /// The shape the geometry alone cannot tell from a panel: an aligned
    /// two-column block inside one transcript, reaching the last column. With
    /// no close button there is no panel, and the text must survive whole.
    #[test]
    fn an_aligned_two_column_transcript_block_is_not_a_sidebar() {
        let mut cells: Vec<(u16, u16, &str)> = vec![(0, 0, "● Here is the comparison table.")];
        for row in 2..10u16 {
            cells.push((row, 2, "  left hand column of the table"));
            cells.push((row, 180, "right hand column reaching the edge"));
        }
        cells.push((45, 0, "──────────"));
        cells.push((46, 0, "❯"));
        let parser = painted_screen(&cells);

        assert_eq!(detect_right_panel_column(parser.screen()), None);
        let sanitized = ClaudeScreenParser.sanitize_screen(parser.screen());
        assert!(sanitized.contains("right hand column reaching the edge"));
    }

    /// The continuation cell of a double-width glyph renders as empty but its
    /// column is occupied. Counted blank, one CJK character sitting in the
    /// right half of the transcript opens a one-wide gutter that ties with the
    /// real one and wins the lowest-column tie-break — cropping live
    /// transcript away. The sparse sidebar is what makes the tie possible: its
    /// own gutter is only one column wide too.
    #[test]
    fn a_wide_glyph_in_the_transcript_cannot_win_the_boundary_tie() {
        // One transcript row filling columns 0-159: `。` at column 127 occupies
        // 127 and 128, so 128 renders empty while the row runs on to 159.
        // Column 128 and the real gutter at 160 are then both one-wide
        // candidates, and the tie-break prefers the lower one.
        let dense = format!("{}。{}", "x".repeat(127), "y".repeat(31));
        let parser = painted_screen(&[
            (0, 0, "● Starting with step 1."),
            (0, 161, "No changes this session"),
            (0, 248, "✕"),
            (1, 0, &dense),
            (45, 0, &"─".repeat(250)),
            (46, 0, "❯"),
            (47, 0, &"─".repeat(250)),
            (48, 2, "⏵⏵ bypass permissions on · /diff to hide diff"),
        ]);

        assert_eq!(
            detect_right_panel_column(parser.screen()),
            Some(160),
            "the panel edge is at 160; a wide glyph's continuation cell is not a gutter"
        );
        let sanitized = ClaudeScreenParser.sanitize_screen(parser.screen());
        let sanitized_dense = sanitized
            .lines()
            .find(|l| l.starts_with("xxx"))
            .expect("the dense transcript row must survive");
        assert_eq!(
            sanitized_dense, dense,
            "the transcript row was cropped at the wide glyph instead of the panel edge"
        );
        assert!(
            !sanitized.contains("No changes this session"),
            "sidebar leaked"
        );
    }

    /// Double-width glyphs make char index and terminal column diverge. The
    /// boundary is a column, so a screen parsed by string offset would cut
    /// the transcript short and keep part of the sidebar.
    #[test]
    fn the_crop_is_column_correct_under_double_width_text() {
        let wide = "。".repeat(40); // 40 glyphs, 80 columns
        let transcript = format!("● {wide} tail");
        let parser = diff_sidebar_screen(&[(0, transcript.as_str())]);
        let sanitized = ClaudeScreenParser.sanitize_screen(parser.screen());

        assert!(
            sanitized.contains(&format!("{wide} tail")),
            "double-width transcript was truncated:\n{sanitized}"
        );
        assert!(
            !sanitized.contains("files changed"),
            "sidebar header leaked"
        );
        assert!(!sanitized.contains("sidebar line"), "sidebar rows leaked");
    }

    /// Render `rendered` on a terminal `cols` wide, the way a viewer's narrow
    /// terminal dialog leaves an agent's PTY.
    fn composer_state_at(cols: u16, rows: &[&str]) -> ComposerState {
        let mut terminal = vt100::Parser::new(24, cols, 0);
        // Carriage returns matter here in a way they do not for the tests that
        // only read text back: these assertions are about columns.
        terminal.process(rows.join("\r\n").as_bytes());
        ClaudeScreenParser.composer_state(terminal.screen())
    }

    fn forced_breaks(state: &ComposerState) -> Vec<bool> {
        let ComposerState::Text(text, geometry) = state else {
            panic!("expected composer text, got {state:?}")
        };
        (0..text.lines().count())
            .map(|line| geometry.break_is_forced(line))
            .collect()
    }

    /// The margin is the box's, not the string's. A line that stops short of it
    /// broke because the text did; a line that fills it broke because the next
    /// glyph had nowhere to go.
    #[test]
    fn forced_breaks_are_measured_against_the_box_not_the_text() {
        // 20 columns: the rule spans 0-19, text is inset to 2, so the margin
        // is column 17.
        let sep = "─".repeat(20);
        let full = [
            "old",
            &sep,
            "❯ abcdefghijklmnop",
            "  qrstuv",
            &sep,
            "⏵⏵ bypass",
        ];
        assert_eq!(
            forced_breaks(&composer_state_at(20, &full)),
            vec![true, false]
        );

        // One column short of the margin, and an ASCII glyph that would have
        // fit there. Nothing forced that break.
        let short = [
            "old",
            &sep,
            "❯ abcdefghijklmno",
            "  qrstuv",
            &sep,
            "⏵⏵ bypass",
        ];
        assert_eq!(
            forced_breaks(&composer_state_at(20, &short)),
            vec![false, false]
        );

        // Same line, but the next glyph is double-width and needs the two
        // columns the row could not give it.
        let wide = [
            "old",
            &sep,
            "❯ abcdefghijklmno",
            "  世界",
            &sep,
            "⏵⏵ bypass",
        ];
        assert_eq!(
            forced_breaks(&composer_state_at(20, &wide)),
            vec![true, false]
        );
    }

    /// The prompt row holds two characters fewer than a continuation row, since
    /// `❯ ` sits in its inset. Judging the margin in columns is what keeps a
    /// token that wraps out of the prompt row provable.
    #[test]
    fn a_token_wrapping_out_of_the_prompt_row_is_forced_too() {
        let sep = "─".repeat(20);
        let rendered = [
            "old",
            &sep,
            "❯ abcdefghijklmnop",
            "  qrstuvwxyzabcdef",
            "  gh",
            &sep,
            "⏵⏵ bypass",
        ];
        let state = composer_state_at(20, &rendered);
        assert_eq!(forced_breaks(&state), vec![true, true, false]);
        let ComposerState::Text(text, _) = &state else {
            panic!("expected composer text")
        };
        assert_eq!(text, "abcdefghijklmnop\nqrstuvwxyzabcdef\ngh");
    }

    fn composer_state_for(rendered: &str) -> ComposerState {
        let mut terminal = vt100::Parser::new(50, 250, 0);
        terminal.process(rendered.as_bytes());
        ClaudeScreenParser.composer_state(terminal.screen())
    }

    #[test]
    fn composer_state_requires_the_bordered_live_composer() {
        let sep = "──────────────────────────────";
        assert_eq!(
            composer_state_for(&format!(
                "old answer\n{sep}\n❯ \n{sep}\n⏵⏵ bypass permissions on"
            )),
            ComposerState::Empty
        );
        assert_eq!(
            composer_state_for(&format!(
                "old answer\n{sep}\n❯ first line\n  wrapped line\n{sep}\n⏵⏵ bypass permissions on"
            )),
            // This helper paints without carriage returns, so the rows do not
            // line up under the rule and the geometry declines to guess. The
            // column-accurate cases live in `composer_state_at` below.
            ComposerState::Text(
                "first line\nwrapped line".to_string(),
                ComposerGeometry::unmeasured()
            )
        );
        assert_eq!(
            composer_state_for("❯ submitted history\n● replayed answer"),
            ComposerState::Absent
        );
        assert_eq!(
            composer_state_for("What do you want to do?\n❯ 1. Stop and wait\n  2. Upgrade"),
            ComposerState::Absent
        );
        assert_eq!(
            composer_state_for(&format!(
                "How is Claude doing this session?\n1: Bad  2: Fine  3: Good\n{sep}\n❯ \n{sep}\n⏵⏵ bypass permissions on"
            )),
            ComposerState::Empty,
            "survey-shaped scrollback must not hide the live composer"
        );
    }

    #[test]
    fn composer_state_rejects_recorded_dialogs() {
        let base = std::path::Path::new(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures"));
        for (dir, end) in [
            ("claude_rate_limit_dialog", 0),
            ("claude_ask_multiselect_r1", 5),
        ] {
            let mut terminal = vt100::Parser::new(50, 250, 0);
            for i in 0..=end {
                let path = base.join(dir).join(format!("{i:04}.bin"));
                if let Ok(data) = std::fs::read(path) {
                    terminal.process(&data);
                }
            }
            assert_eq!(
                ClaudeScreenParser.composer_state(terminal.screen()),
                ComposerState::Absent,
                "{dir} must not look editable"
            );
        }
    }

    #[test]
    fn detect_ask_user_first_question() {
        let parser = ClaudeScreenParser;

        // Chunk 28: first question (Language) visible with options
        let screen = fixture_screen_at_dir("interactive_ask", 28);
        let questions = parser
            .detect_ask_user(&screen)
            .expect("should detect dialog at chunk 28");

        // Only the active question is returned, and it must have options.
        assert_eq!(
            questions.len(),
            1,
            "should return exactly the active question"
        );
        for q in &questions {
            assert!(
                !q.options.is_empty(),
                "question '{}' must have options",
                q.title
            );
        }

        let q = &questions[0];
        // Title is the question description text, not the tab label
        assert!(
            q.title.to_lowercase().contains("programming language"),
            "title should be the question text, got: {:?}",
            q.title
        );
        let rust_opt = q
            .options
            .iter()
            .find(|o| o.label.contains("Rust"))
            .expect("should have Rust option");
        assert!(
            rust_opt.label.contains("memory safety"),
            "Rust option should include description, got: {:?}",
            rust_opt.label
        );
        assert!(
            q.options.iter().any(|o| o.is_free_text),
            "should have free-text option"
        );
    }

    #[test]
    fn detect_ask_user_second_question() {
        let parser = ClaudeScreenParser;

        // Chunk 29: second question (Downtime) visible
        let screen = fixture_screen_at_dir("interactive_ask", 29);
        let questions = parser
            .detect_ask_user(&screen)
            .expect("should detect dialog at chunk 29");

        assert_eq!(questions.len(), 1);
        for q in &questions {
            assert!(
                !q.options.is_empty(),
                "question '{}' must have options",
                q.title
            );
        }

        let q = &questions[0];
        assert!(
            q.title.contains("unwind"),
            "title should be the question text, got: {:?}",
            q.title
        );
        let vg_opt = q
            .options
            .iter()
            .find(|o| o.label.contains("Video games"))
            .expect("should have Video games option");
        assert!(
            vg_opt.label.contains("better graphics"),
            "Video games option should include description, got: {:?}",
            vg_opt.label
        );
    }

    #[test]
    fn detect_ask_user_third_question() {
        let parser = ClaudeScreenParser;

        // Chunk 30: third question (Naming) visible
        let screen = fixture_screen_at_dir("interactive_ask", 30);
        let questions = parser
            .detect_ask_user(&screen)
            .expect("should detect dialog at chunk 30");

        assert_eq!(questions.len(), 1);
        for q in &questions {
            assert!(
                !q.options.is_empty(),
                "question '{}' must have options",
                q.title
            );
        }

        let q = &questions[0];
        assert!(
            q.title.to_lowercase().contains("naming convention"),
            "title should be the question text, got: {:?}",
            q.title
        );
        let sc_opt = q
            .options
            .iter()
            .find(|o| o.label.contains("snake_case"))
            .expect("should have snake_case option");
        assert!(
            sc_opt.label.contains("Python style"),
            "snake_case option should include description, got: {:?}",
            sc_opt.label
        );
    }

    #[test]
    fn detect_ask_user_multiselect() {
        let parser = ClaudeScreenParser;
        // Synthetic multi-select dialog mirroring Claude Code v2.1.187's
        // rendering (captured via PTY replay): checkbox-prefixed options, one
        // pre-checked by default, plus the free-text option.
        let screen = "\
●  Asking question\n\
────────────────────────────────────────────────────────────────────────\n\
←  ☒ Pick  ✔ Submit  →\n\
Which fruits do you want?\n\
❯ 1. [ ] Apple\n\
  A crisp, sweet-tart fruit.\n\
  2. [✔] Banana\n\
  A soft, sweet tropical fruit.\n\
  3. [ ] Cherry\n\
  A small, sweet stone fruit.\n\
  4. [ ] Type something\n\
     Submit\n\
────────────────────────────────────────────────────────────────────────\n\
Enter to select · ↑/↓ to navigate · Esc to cancel\n";

        let questions = parser
            .detect_ask_user(screen)
            .expect("should detect multi-select dialog");
        assert_eq!(questions.len(), 1);
        let q = &questions[0];
        assert!(q.multi_select, "question should be flagged multi-select");
        assert!(
            q.title.to_lowercase().contains("which fruits"),
            "title should be the question text, got: {:?}",
            q.title
        );

        // Labels must be stripped of the `[ ]`/`[✔]` checkbox token.
        let apple = q.options.iter().find(|o| o.number == 1).unwrap();
        assert_eq!(apple.label, "Apple — A crisp, sweet-tart fruit.");
        assert!(!apple.checked, "Apple should be unchecked");
        assert!(!apple.is_free_text);

        let banana = q.options.iter().find(|o| o.number == 2).unwrap();
        assert_eq!(banana.label, "Banana — A soft, sweet tropical fruit.");
        assert!(banana.checked, "Banana should be pre-checked");

        let free = q.options.iter().find(|o| o.is_free_text).unwrap();
        assert_eq!(free.number, 4, "free-text option keeps its number");
        assert!(
            !free.label.to_lowercase().starts_with("[]"),
            "free-text label should be stripped of checkbox, got: {:?}",
            free.label
        );
    }

    /// Claude Code 2.x's footer gained `· n to add notes`, and on a narrow
    /// terminal it wraps across two rows, splitting the `Enter to select` and
    /// `Esc to cancel` anchors onto different lines. Footer detection must
    /// tolerate that (anchor on the `Enter to select` line, accept `Esc to
    /// cancel` within the next couple of rows) or the whole dialog is missed and
    /// the runtime reports `Working(None)` with no answerable question.
    /// Claude's model-switch prompt frames its question in a box. The left
    /// `│` border sits on every row of the question text and must not reach
    /// the title. Rows copied from a recorded session.
    #[test]
    fn detect_ask_user_model_switch_dialog() {
        let screen = "\
● Running cd /home/joe/repos/worktrees/git.ex.test-acme-demo/…\n\
─────────────────────────────────────────────────────\n\
 ☐ Model switch\n\
│ Opus 5.5's safeguards flagged this session. You may be seeing this for the first time.\n\
│ Switch to Opus 4.8 and keep going whenever this happens? You can change this later in /config.\n\
❯ 1. Switch automatically\n\
     Continue on Opus 4.8 now, and switch without asking from now on\n\
  2. Stay on Opus 5.5\n\
     Stop here without switching, and ask me each time a message is flagged\n\
  3. Type something.\n\
─────────────────────────────────────────────────────\n\
  4. Chat about this\n\
Enter to select · ↑/↓ to navigate · Esc to cancel\n";

        let questions = ClaudeScreenParser
            .detect_ask_user(screen)
            .expect("model-switch dialog must be detected");
        let q = &questions[0];
        assert!(
            q.title
                .starts_with("Opus 5.5's safeguards flagged this session.")
                && !q.title.contains('│'),
            "title must be the question text without the box border, got: {:?}",
            q.title
        );
        assert!(
            q.title.contains("time. Switch to Opus 4.8"),
            "{:?}",
            q.title
        );
        let labels: Vec<&str> = q.options.iter().map(|o| o.label.as_str()).collect();
        assert_eq!(
            labels,
            [
                "Switch automatically — Continue on Opus 4.8 now, and switch without asking from now on",
                "Stay on Opus 5.5 — Stop here without switching, and ask me each time a message is flagged",
                "Type something.",
            ]
        );
    }

    /// The title is cut at 200 bytes. A multi-byte char straddling that byte
    /// must end the cut before it instead of panicking on a non-boundary slice.
    #[test]
    fn detect_ask_user_truncates_title_on_a_char_boundary() {
        // 199 ASCII bytes, then `—` (3 bytes) covering bytes 199..202.
        let text = format!("{}—{}", "a".repeat(199), "b".repeat(40));
        let screen = format!(
            " ☐ Long\n{text}\n❯ 1. Yes\n  2. No\nEnter to select · ↑/↓ to navigate · Esc to cancel\n"
        );
        let questions = ClaudeScreenParser
            .detect_ask_user(&screen)
            .expect("dialog must be detected");
        assert_eq!(questions[0].title, format!("{}…", "a".repeat(199)));
    }

    #[test]
    fn detect_ask_user_wrapped_footer() {
        let parser = ClaudeScreenParser;
        let screen = "\
●  Asking question\n\
────────────────────────────────────────────────\n\
 ☐ Child config scope\n\
Should the goal 'Child workflows' control let you set models for every agent?\n\
❯ 1. Full per-workflow    ┌──────────┐\n\
    config                │ Children │\n\
  2. Coordinator only     │ : 2 of 3 │\n\
    (keep current)        │  ▾       │\n\
  Chat about this\n\
────────────────────────────────────────────────\n\
 Enter to select · ↑/↓ to navigate · n to add\n\
 notes · Esc to cancel\n";

        let questions = parser
            .detect_ask_user(screen)
            .expect("wrapped two-row footer must still be detected");
        assert_eq!(questions.len(), 1);
        let q = &questions[0];
        assert!(
            q.title.to_lowercase().contains("child workflows"),
            "title should be the question text, got: {:?}",
            q.title
        );
        assert!(
            q.options.len() >= 2,
            "both options must be parsed, got: {:?}",
            q.options
        );
        assert!(
            q.options
                .iter()
                .any(|o| o.label.contains("Full per-workflow")),
            "option 1 must be parsed, got: {:?}",
            q.options
        );
        assert!(
            q.options
                .iter()
                .any(|o| o.label.contains("Coordinator only")),
            "option 2 must be parsed, got: {:?}",
            q.options
        );
        assert_eq!(
            ClaudeScreenParser::count_ask_user_tabs(screen),
            1,
            "the single tab must be counted despite the wrapped footer"
        );
    }

    /// Real recording (claude 2.1.187): the multi-select first question renders
    /// its free-text option (`Type something`) directly above the `Next` button.
    /// The button line must NOT be glued onto the free-text label as a
    /// description (regression: it leaked as `"Type something — Next"`, and
    /// `"Type something — ❯"` when the cursor sat on Next).
    #[test]
    fn detect_ask_user_multiselect_recording_clean_free_text_label() {
        let parser = ClaudeScreenParser;
        // Chunk 0 already renders the full multi-select question with the
        // `Type something` / `Next` rows.
        let screen = fixture_screen_at_dir("claude_ask_multiselect_r3", 0);
        let questions = parser
            .detect_ask_user(&screen)
            .expect("should detect the multi-select dialog");
        assert_eq!(questions.len(), 1, "only the active question is returned");
        let q = &questions[0];
        assert!(q.multi_select, "first question is multi-select");

        let free = q
            .options
            .iter()
            .find(|o| o.is_free_text)
            .expect("free-text option present");
        assert_eq!(
            free.label, "Type something",
            "free-text label must not absorb the Next button, got: {:?}",
            free.label
        );
        // The four real dimension options keep their checkbox state and are not
        // flagged free-text.
        assert!(
            q.options.iter().filter(|o| !o.is_free_text).count() >= 4,
            "the four dimension options must be parsed, got: {:?}",
            q.options
        );
        assert!(
            q.options.iter().all(|o| !o.checked),
            "no option is pre-checked in this frame, got: {:?}",
            q.options
        );
    }

    #[test]
    fn detect_ask_user_single_select_not_multi() {
        let parser = ClaudeScreenParser;
        // Existing single-select fixture must NOT be flagged multi-select and
        // its labels must be unchanged (no checkbox tokens present).
        let screen = fixture_screen_at_dir("interactive_ask", 28);
        let questions = parser.detect_ask_user(&screen).expect("should detect");
        assert!(
            !questions[0].multi_select,
            "single-select question must not be flagged multi-select"
        );
        assert!(
            questions[0].options.iter().all(|o| !o.checked),
            "single-select options have no checked state"
        );
    }

    #[test]
    fn detect_ask_user_not_on_idle_screen() {
        let parser = ClaudeScreenParser;
        // Chunk 34: after submitting answers, back to normal screen
        let screen = fixture_screen_at_dir("interactive_ask", 34);
        let result = parser.detect_ask_user(&screen);
        assert!(
            result.is_none(),
            "should not detect dialog after submission"
        );
    }

    #[test]
    fn detect_ask_user_checkbox_after_footer_does_not_panic() {
        // Regression for the `slice index starts at N but ends at M` panic:
        // the AskUserQuestion footer appears, but the only ☐/☒ glyph on screen
        // is BELOW the footer. The tab-line search must stay above the footer so
        // `lines[tab_line_idx + 1..footer_idx]` never gets `start > end`.
        let parser = ClaudeScreenParser;
        let screen = "some assistant text\n\
            Enter to select · ↑/↓ to navigate · Esc to cancel\n\
            more text\n\
            ☐ stray glyph below the footer\n";
        // Must not panic; this is not a real dialog, so it returns None.
        let result = parser.detect_ask_user(screen);
        assert!(
            result.is_none(),
            "checkbox glyph below footer must not be parsed as a dialog"
        );
    }

    #[test]
    fn resume_session_dialog_startup_handler_matches() {
        // Full recording of the "resume from summary" dialog that Claude
        // Code shows when resuming a sufficiently old/large session.
        // The supervisor detects startup dialogs by lowercasing the full
        // vt100 screen and checking every `detect` substring is present
        // (see agent_supervisor.rs around the `startup_dialogs` loop).
        let screen = fixture_screen_at_dir("claude_resume_dialog", 41);
        let lower = screen.to_lowercase();

        let adapter = ClaudeAdapter;
        let dialog = adapter
            .startup_dialogs(true)
            .into_iter()
            .find(|d| d.label == "resume session dialog")
            .expect("resume session dialog handler is registered");

        assert!(
            dialog.matches(&lower),
            "all detect substrings must be present in the rendered screen; \
             detect={:?}, screen excerpt={:?}",
            dialog.detect,
            lower
                .lines()
                .filter(|l| !l.trim().is_empty())
                .collect::<Vec<_>>()
        );
        assert_eq!(
            dialog.response, b"2",
            "must auto-select option 2 (resume full session as-is)"
        );

        // Guardrail: the unrelated trust-dialog handler must NOT also match
        // this screen — we don't want two handlers firing on the same state.
        let trust = adapter
            .startup_dialogs(true)
            .into_iter()
            .find(|d| d.label == "workspace trust dialog")
            .expect("trust dialog handler is registered");
        assert!(
            !trust.matches(&lower),
            "trust dialog must not match the resume-session screen"
        );
    }

    /// Render a single `<name>.bin` fixture (no directory) through vt100 and
    /// return the parsed screen contents. Companion to `fixture_screen_at_dir`
    /// for one-shot recordings stored directly under `tests/fixtures/`.
    fn fixture_screen_from_file(name: &str) -> String {
        let base = std::path::Path::new(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures"));
        let bin_path = base.join(format!("{name}.bin"));
        let data = std::fs::read(&bin_path)
            .unwrap_or_else(|e| panic!("failed to read fixture {bin_path:?}: {e}"));
        let mut parser = vt100::Parser::new(50, 250, 0);
        parser.process(&data);
        parser.screen().contents()
    }

    #[test]
    fn numbered_trust_dialog_startup_handler_matches() {
        let screen = fixture_screen_from_file("claude_trust_dialog");
        let lower = screen.to_lowercase();

        let adapter = ClaudeAdapter;
        let matches = adapter
            .startup_dialogs(true)
            .into_iter()
            .filter(|dialog| dialog.matches(&lower))
            .collect::<Vec<_>>();

        assert_eq!(
            matches.len(),
            1,
            "numbered trust menu must match one handler"
        );
        assert_eq!(matches[0].label, "numbered workspace trust dialog");
        assert_eq!(
            matches[0].response, b"1",
            "numbered menu must select option 1"
        );
    }

    /// An ordinary permission prompt: same chrome as the circuit breaker's,
    /// around a command an operator's `permissions.ask` rule would gate.
    /// Hand-written — the recording holds no such prompt — with the chrome
    /// lifted verbatim from `claude_permission_dialog.txt`, so only the reason
    /// line differs.
    const ASK_RULE_PERMISSION_DIALOG: &str = "\
● Pushing the release branch now.

────────────────────────────────────────────────────────────────
 Bash command

   │ git push origin main
   Run shell command

 Do you want to proceed?
 ❯ 1. Yes
   2. No

 Esc to cancel · Tab to amend";

    fn runtime_dialogs_matching(screen: &str) -> Vec<DialogHandler> {
        let lower = screen.to_lowercase();
        ClaudeAdapter
            .runtime_dialogs()
            .into_iter()
            .filter(|dialog| dialog.matches(&lower))
            .collect()
    }

    #[test]
    fn dangerous_rm_dialog_matches_exactly_one_runtime_handler() {
        let screen = fixture_screen_from_file("claude_permission_dialog");
        let matches = runtime_dialogs_matching(&screen);

        assert_eq!(
            matches.len(),
            1,
            "the removal circuit breaker must match one handler"
        );
        assert_eq!(matches[0].label, "dangerous rm confirmation");
        assert_eq!(matches[0].response, b"1", "auto-approve selects option 1");
    }

    #[test]
    fn cd_write_dialog_matches_exactly_one_runtime_handler() {
        // Recorded from a coordinator whose background subagent ran
        // `mkdir -p /tmp/zz-tr && cd /tmp/zz-tr && rm -rf * && unzip …`.
        let screen = fixture_screen_from_file("claude_cd_write_permission_dialog");
        let matches = runtime_dialogs_matching(&screen);

        assert_eq!(
            matches.len(),
            1,
            "the path-resolution guard must match one handler"
        );
        assert_eq!(matches[0].label, "cd write path-resolution confirmation");
        assert_eq!(matches[0].response, b"1", "auto-approve selects option 1");
    }

    /// The recorded cd-write prompt with its reason line removed: an ask-rule
    /// prompt in the layout where the command sits between dashed rows.
    fn ask_rule_dialog_in_dashed_layout(command: &str) -> String {
        let recorded = fixture_screen_from_file("claude_cd_write_permission_dialog");
        let mut lines: Vec<String> = Vec::new();
        for line in recorded.lines() {
            if line.contains("Compound command contains cd") {
                continue;
            }
            if line.trim_start().starts_with("│ mkdir -p ") {
                lines.push(format!(" │ {command}"));
                continue;
            }
            lines.push(line.to_string());
        }
        lines.join("\n")
    }

    /// The recorded cd-write prompt with its reason wrapped the way a narrow
    /// PTY draws it: every continuation row repeats the `│` gutter, as the
    /// wrapped command rows in `claude_permission_dialog` do.
    fn cd_write_dialog_wrapped(split_after: &[&str]) -> String {
        let recorded = fixture_screen_from_file("claude_cd_write_permission_dialog");
        let reason = "Compound command contains cd with write operation - manual approval required to prevent path resolution bypass";
        let mut rows = Vec::new();
        let mut rest = reason;
        for cut in split_after {
            let at = rest.find(cut).expect("cut point in the reason") + cut.len();
            rows.push(format!(" \u{2502} {}", rest[..at].trim()));
            rest = &rest[at..];
        }
        rows.push(format!(" \u{2502} {}", rest.trim()));
        recorded
            .lines()
            .map(|line| {
                if line.contains(reason) {
                    rows.join("\n")
                } else {
                    line.to_string()
                }
            })
            .collect::<Vec<_>>()
            .join("\n")
    }

    #[test]
    fn a_wrapped_cd_write_reason_still_matches_and_is_summarised_whole() {
        let parser = ClaudeScreenParser;
        let reason = "Compound command contains cd with write operation - manual approval required to prevent path resolution bypass";
        // An 80-column viewer splits the sentence once; a much narrower one
        // splits the anchor phrase itself.
        for cuts in [
            &["manual approval"][..],
            &["contains cd", "operation -", "required to"][..],
        ] {
            let screen = cd_write_dialog_wrapped(cuts);
            assert!(
                !screen.contains(reason),
                "precondition: the reason no longer fits one row ({cuts:?})"
            );
            let matches = runtime_dialogs_matching(&screen);
            assert_eq!(matches.len(), 1, "{cuts:?}");
            assert_eq!(matches[0].label, "cd write path-resolution confirmation");
            assert_eq!(
                parser.pending_permission_prompt(&screen),
                Some(format!(
                    "Bash command · from the general-purpose agent: {reason}"
                )),
                "{cuts:?}"
            );
        }
    }

    /// Wraps the recorded background-agent footer after each of `cuts`.
    fn with_wrapped_footer(screen: &str, cuts: &[&str]) -> String {
        let footer = "Esc to cancel · Tab to amend · ctrl+x ctrl+k twice to stop background agents";
        let mut rows = Vec::new();
        let mut rest = footer;
        for cut in cuts {
            let at = rest.find(cut).expect("cut point in the footer") + cut.len();
            rows.push(format!(" {}", rest[..at].trim()));
            rest = &rest[at..];
        }
        rows.push(format!(" {}", rest.trim()));
        let wrapped = rows.join("\n");
        let out: Vec<String> = screen
            .lines()
            .map(|line| {
                if line.contains(footer) {
                    wrapped.clone()
                } else {
                    line.to_string()
                }
            })
            .collect();
        assert!(
            out.iter().any(|l| l.contains(rows[0].trim())),
            "precondition: the footer was replaced"
        );
        out.join("\n")
    }

    #[test]
    fn a_wrapped_footer_still_matches_and_is_summarised() {
        let parser = ClaudeScreenParser;
        let reason = "Compound command contains cd with write operation - manual approval required to prevent path resolution bypass";
        for cuts in [&["twice"][..], &["Tab to", "ctrl+k"][..]] {
            let screen = with_wrapped_footer(&cd_write_dialog_wrapped(&["manual approval"]), cuts);
            let last = screen.lines().rev().find(|l| !l.trim().is_empty()).unwrap();
            assert!(
                !last.to_lowercase().contains("tab to amend"),
                "precondition: the anchor is not on the last row ({cuts:?})"
            );
            let matches = runtime_dialogs_matching(&screen);
            assert_eq!(matches.len(), 1, "{cuts:?}");
            assert_eq!(matches[0].label, "cd write path-resolution confirmation");
            assert_eq!(
                parser.pending_permission_prompt(&screen),
                Some(format!(
                    "Bash command · from the general-purpose agent: {reason}"
                )),
                "{cuts:?}"
            );

            let ask_rule = with_wrapped_footer(
                &ask_rule_dialog_in_dashed_layout("git push origin main"),
                cuts,
            );
            assert!(
                runtime_dialogs_matching(&ask_rule).is_empty(),
                "a wrapped footer does not authorize an ask-rule prompt ({cuts:?})"
            );
            assert_eq!(
                parser.pending_permission_prompt(&ask_rule).as_deref(),
                Some("Bash command · from the general-purpose agent"),
                "{cuts:?}"
            );
        }
    }

    #[test]
    fn cd_write_reason_in_command_text_does_not_approve_an_ask_rule_prompt() {
        // The gated command wraps so that one of its rows STARTS with the
        // guard's reason. The dashed rule below the command keeps that row
        // from ever being adjacent to the question.
        let screen = ask_rule_dialog_in_dashed_layout(
            "git push origin main\n │ compound command contains cd with write operation",
        );

        assert!(
            screen
                .to_lowercase()
                .contains("│ compound command contains cd with write operation"),
            "precondition: a command row starts with the reason"
        );
        assert!(
            runtime_dialogs_matching(&screen).is_empty(),
            "a command must not be able to spoof the reason that identifies its own prompt"
        );
    }

    #[test]
    fn stale_cd_write_prose_does_not_approve_an_ask_rule_prompt() {
        let recorded = fixture_screen_from_file("claude_cd_write_permission_dialog");
        let reason = recorded
            .lines()
            .find(|l| l.contains("Compound command contains cd"))
            .expect("fixture carries the guard's reason");
        let screen = format!("{reason}\n{ASK_RULE_PERMISSION_DIALOG}");

        assert!(
            runtime_dialogs_matching(&screen).is_empty(),
            "stale scrollback must not authorize the prompt on screen"
        );
        assert!(
            runtime_dialogs_matching(&ask_rule_dialog_in_dashed_layout("git push origin main"))
                .is_empty(),
            "an ask-rule prompt in the dashed layout stays unanswered"
        );
    }

    #[test]
    fn pending_permission_prompt_names_header_and_reason() {
        let parser = ClaudeScreenParser;
        let recorded = fixture_screen_from_file("claude_cd_write_permission_dialog");
        assert_eq!(
            parser.pending_permission_prompt(&recorded).as_deref(),
            Some(
                "Bash command · from the general-purpose agent: Compound command contains cd \
                 with write operation - manual approval required to prevent path resolution bypass"
            )
        );

        let rm = fixture_screen_from_file("claude_permission_dialog");
        let summary = parser
            .pending_permission_prompt(&rm)
            .expect("the rm circuit breaker is a permission prompt");
        assert!(summary.contains("Dangerous rm operation"), "{summary}");

        // No reason row: the command sits above `Run shell command` or between
        // dashed rows, never directly above the question.
        assert_eq!(
            parser
                .pending_permission_prompt(ASK_RULE_PERMISSION_DIALOG)
                .as_deref(),
            Some("Bash command")
        );
        assert_eq!(
            parser
                .pending_permission_prompt(&ask_rule_dialog_in_dashed_layout(
                    "git push origin main"
                ))
                .as_deref(),
            Some("Bash command · from the general-purpose agent")
        );
    }

    #[test]
    fn pending_permission_prompt_ignores_composer_and_quoted_prose() {
        let parser = ClaudeScreenParser;
        // The question quoted in a response, with a live composer below it.
        let quoted = "\
● The prompt reads: Do you want to proceed? Esc to cancel · Tab to amend
────────────────────────────────────────────────────────────────
❯
────────────────────────────────────────────────────────────────
⏵⏵ bypass permissions on (shift+tab to cycle)";
        assert_eq!(parser.pending_permission_prompt(quoted), None);

        let idle = fixture_screen_from_file("claude_permission_dialog")
            .replace("Do you want to proceed?", "");
        assert_eq!(
            parser.pending_permission_prompt(&idle),
            None,
            "the footer alone is not a prompt"
        );
    }

    #[test]
    fn ask_rule_permission_dialog_matches_no_handler() {
        assert!(
            runtime_dialogs_matching(ASK_RULE_PERMISSION_DIALOG).is_empty(),
            "an operator's ask rule is their decision, not ours to answer"
        );
    }

    #[test]
    fn stale_dangerous_rm_prose_does_not_approve_an_ask_rule_prompt() {
        // The circuit breaker fired earlier in the turn and scrolled into the
        // transcript; the live prompt is an unrelated ask-rule one. Both
        // whole-screen anchors and the footer check pass on this screen, so
        // only the live-region scoping can tell the two apart.
        let recorded = fixture_screen_from_file("claude_permission_dialog");
        let reason = recorded
            .lines()
            .find(|l| l.contains("Dangerous rm operation"))
            .expect("fixture carries the circuit-breaker reason");
        let screen = format!("{reason}\n{ASK_RULE_PERMISSION_DIALOG}");

        assert!(
            screen.to_lowercase().contains("dangerous rm operation"),
            "precondition: a whole-screen anchor still finds the stale line"
        );
        assert!(
            runtime_dialogs_matching(&screen).is_empty(),
            "stale scrollback must not authorize the prompt on screen"
        );
    }

    #[test]
    fn command_text_carrying_the_reason_phrase_does_not_approve_an_ask_rule_prompt() {
        // The gated command itself contains the circuit breaker's reason. The
        // box draws the command under the same rule as everything else, so the
        // phrase lands INSIDE the live region and the region bound alone does
        // not help. What holds is that the reason must start its own row and
        // sit directly above the question, which a command body never does:
        // `Run shell command` is always in between.
        let screen = ASK_RULE_PERMISSION_DIALOG.replace(
            "git push origin main",
            "git push origin main # dangerous rm operation on statically-unresolvable target: /repo/*",
        );

        assert!(
            screen.to_lowercase().contains("dangerous rm operation"),
            "precondition: the phrase is on screen, below the rule"
        );
        assert!(
            runtime_dialogs_matching(&screen).is_empty(),
            "a command must not be able to spoof the reason that identifies its own prompt"
        );
    }

    #[test]
    fn dangerous_rm_dialog_handler_ignores_quoted_prose() {
        // The dialog quoted inside an assistant message, with a live composer
        // below it — the `--resume` replay hazard.
        let screen = "\
● The prompt reads: Dangerous rm operation on statically-unresolvable target: /repo/*
  Do you want to proceed?
────────────────────────────────────────────────────────────────
❯
────────────────────────────────────────────────────────────────
⏵⏵ bypass permissions on (shift+tab to cycle)";

        assert!(runtime_dialogs_matching(screen).is_empty());
    }

    #[test]
    fn rate_limit_dialog_still_matches_only_its_own_handler() {
        let screen = "\
What do you want to do?
❯ 1. Stop and wait for limit to reset
  2. Upgrade your plan";
        let matches = runtime_dialogs_matching(screen);

        assert_eq!(matches.len(), 1, "runtime handlers must stay disjoint");
        assert_eq!(matches[0].label, "rate limit options dialog");
        assert_eq!(
            matches[0].error,
            Some(AgentErrorKind::QuotaExceeded(None)),
            "the menu's presence is the cap; the handler reports it"
        );
    }

    #[test]
    fn rate_limit_dialog_handler_ignores_the_menu_quoted_in_scrollback() {
        // The menu quoted inside an assistant message, with a live composer
        // below it. Two ways this screen shows up, and both used to answer:
        // the `--resume` replay of a session that really did hit its cap, and
        // an agent reading a task description that quotes the menu — which the
        // description of the task that produced this test does, verbatim.
        //
        // Answering it typed a stray `1`. Now it would report the account as
        // capped and park a working agent until a reset that never existed.
        let screen = "\
● The CLI shows: What do you want to do?
  ❯ 1. Stop and wait for limit to reset
    2. Upgrade your plan | Request more
────────────────────────────────────────────────────────────────
❯
────────────────────────────────────────────────────────────────
⏵⏵ bypass permissions on (shift+tab to cycle)";

        assert!(
            runtime_dialogs_matching(screen).is_empty(),
            "a quoted menu above a live composer is transcript, not a prompt"
        );
    }

    #[test]
    fn unnumbered_trust_dialog_startup_handler_matches() {
        let screen = "\
            Quick safety check: Is this a project you created or one you trust?\n\
            ❯ No, exit\n\
              Yes, I trust this folder\n\
            Enter to confirm · Esc to cancel\n";
        let lower = screen.to_lowercase();

        let adapter = ClaudeAdapter;
        let matches = adapter
            .startup_dialogs(true)
            .into_iter()
            .filter(|dialog| dialog.matches(&lower))
            .collect::<Vec<_>>();

        assert_eq!(
            matches.len(),
            1,
            "current trust menu must match one handler"
        );
        assert_eq!(matches[0].label, "workspace trust dialog");
        assert_eq!(
            matches[0].response, b"\x1b[B",
            "pointer on the refusal must navigate only — the Enter is the affirmative handler's"
        );
    }

    /// Two screens from a `pty/session.cast` workspace-trust recording: the
    /// initial dialog and the dialog after Down. Each must match exactly one
    /// handler, and between them they must produce Down then Enter.
    #[test]
    fn recorded_trust_dialog_frames_match_one_handler_each() {
        for (fixture, label, response) in [
            (
                "claude_trust_dialog_pointer_no",
                "workspace trust dialog",
                b"\x1b[B".as_slice(),
            ),
            (
                "claude_trust_dialog_pointer_yes",
                "workspace trust dialog (affirmative selected)",
                b"\r".as_slice(),
            ),
        ] {
            let screen = fixture_screen_from_file(fixture);
            let lower = screen.to_lowercase();

            let adapter = ClaudeAdapter;
            let matches = adapter
                .startup_dialogs(true)
                .into_iter()
                .filter(|dialog| dialog.matches(&lower))
                .collect::<Vec<_>>();

            assert_eq!(
                matches.len(),
                1,
                "{fixture} must match exactly one handler, got {:?}",
                matches.iter().map(|d| d.label).collect::<Vec<_>>()
            );
            assert_eq!(matches[0].label, label, "{fixture}");
            assert_eq!(matches[0].response, response, "{fixture}");
        }
    }

    fn startup_matches(screen: &str, git_backed: bool) -> Vec<DialogHandler> {
        let lower = screen.to_lowercase();
        ClaudeAdapter
            .startup_dialogs(git_backed)
            .into_iter()
            .filter(|dialog| dialog.matches(&lower))
            .collect()
    }

    const CUSTOM_API_KEY_NO: &str =
        include_str!("../../tests/fixtures/claude_custom_api_key_dialog.txt");

    fn custom_api_key_yes(screen: &str) -> String {
        screen
            .replace("❯ No (recommended)", "  No (recommended)")
            .replace("  Yes", "❯ Yes")
    }

    #[test]
    fn custom_api_key_dialog_matches_live_selection_in_any_workspace() {
        let yes = custom_api_key_yes(CUSTOM_API_KEY_NO);
        for (frame, label, response) in [
            (
                CUSTOM_API_KEY_NO,
                "custom API key dialog",
                b"\x1b[A".as_slice(),
            ),
            (
                yes.as_str(),
                "custom API key dialog (affirmative selected)",
                b"\r".as_slice(),
            ),
        ] {
            let mut terminal = vt100::Parser::new(50, 120, 0);
            terminal.process(frame.replace('\n', "\r\n").as_bytes());
            let screen = terminal.screen().contents();
            for git_backed in [true, false] {
                let matches = startup_matches(&screen, git_backed);
                assert_eq!(matches.len(), 1, "{screen}");
                assert_eq!(matches[0].label, label);
                assert_eq!(matches[0].response, response);
            }
            assert!(!ClaudeScreenParser.is_idle(&screen));
            assert_eq!(
                ClaudeScreenParser.composer_state(terminal.screen()),
                ComposerState::Absent
            );
        }
    }

    #[test]
    fn custom_api_key_dialog_only_answers_the_complete_live_menu() {
        let yes = custom_api_key_yes(CUSTOM_API_KEY_NO);
        let frames = [
            (CUSTOM_API_KEY_NO, b"\x1b[A".as_slice()),
            (yes.as_str(), b"\r".as_slice()),
        ];
        for (history, _) in frames {
            for (live, response) in frames {
                // Opposite historical selections can survive even inside the
                // same live region. Only the complete current tail may match.
                let live = live.lines().skip(1).collect::<Vec<_>>().join("\n");
                let mixed = format!("{history}\n{live}");
                let matches = startup_matches(&mixed, false);
                assert_eq!(matches.len(), 1, "{mixed}");
                assert_eq!(matches[0].response, response);
            }
            let composer = format!("{history}\n──────────────\n❯ \n──────────────");
            assert!(startup_matches(&composer, true).is_empty());
        }

        for screen in [
            CUSTOM_API_KEY_NO.replace(
                "Do you want to use this API key?",
                "Do you want to enable this setting?",
            ),
            yes.replace(
                "Do you want to use this API key?",
                "Do you want to proceed?",
            ),
            CUSTOM_API_KEY_NO.replace("Enter to confirm · Esc to cancel", ""),
            yes.replace("No (recommended)", ""),
        ] {
            assert!(startup_matches(&screen, true).is_empty(), "{screen}");
        }
    }

    const REPOSITORY_TRUST_WIDE: &str =
        include_str!("../../tests/fixtures/claude_repository_trust_250.txt");
    const REPOSITORY_TRUST_WRAPPED: &str =
        include_str!("../../tests/fixtures/claude_repository_trust_120.txt");

    fn repository_trust_yes(screen: &str) -> String {
        screen
            .replace("❯ No, continue", "  No, continue")
            .replace("  Yes, I trust", "❯ Yes, I trust")
    }

    #[test]
    fn repository_trust_dialog_matches_live_selection_only_for_managed_worktrees() {
        for (width, no) in [
            (250, REPOSITORY_TRUST_WIDE),
            (120, REPOSITORY_TRUST_WRAPPED),
        ] {
            let yes = repository_trust_yes(no);
            for (frame, label, response) in [
                (
                    no,
                    "repository workspace trust dialog",
                    b"\x1b[B".as_slice(),
                ),
                (
                    yes.as_str(),
                    "repository workspace trust dialog (affirmative selected)",
                    b"\r".as_slice(),
                ),
            ] {
                let mut terminal = vt100::Parser::new(50, width, 0);
                terminal.process(frame.replace('\n', "\r\n").as_bytes());
                let screen = terminal.screen().contents();
                let matches = startup_matches(&screen, true);
                assert_eq!(matches.len(), 1, "{screen}");
                assert_eq!(matches[0].label, label);
                assert_eq!(matches[0].response, response);
                assert!(
                    startup_matches(&screen, false).is_empty(),
                    "repo-less workspaces must not accept repository trust"
                );
                assert!(
                    !ClaudeScreenParser.is_idle(&screen),
                    "trust menu is not idle"
                );
                assert_eq!(
                    ClaudeScreenParser.composer_state(terminal.screen()),
                    ComposerState::Absent
                );
            }
        }
    }

    #[test]
    fn trust_dialog_responds_only_to_the_current_tail_not_historical_selection() {
        let old_no = fixture_screen_from_file("claude_trust_dialog_pointer_no");
        let old_yes = fixture_screen_from_file("claude_trust_dialog_pointer_yes");
        let numbered = fixture_screen_from_file("claude_trust_dialog");
        let numbered_no = numbered
            .replace("❯ 1. Yes", "  1. Yes")
            .replace("2. No, exit", "❯ 2. No, exit");
        let new_no = REPOSITORY_TRUST_WRAPPED;
        let new_yes = repository_trust_yes(new_no);
        let frames = [
            (old_no.as_str(), b"\x1b[B".as_slice()),
            (old_yes.as_str(), b"\r".as_slice()),
            (numbered.as_str(), b"1".as_slice()),
            (numbered_no.as_str(), b"1".as_slice()),
            (new_no, b"\x1b[B".as_slice()),
            (new_yes.as_str(), b"\r".as_slice()),
        ];
        for (history, _) in frames {
            for (live, response) in frames {
                for live in [
                    live.to_owned(),
                    // Even when both pointers survive in the same live
                    // region, only the actual tail authorizes a keystroke.
                    live.lines()
                        .filter(|row| !row.trim().starts_with('─'))
                        .collect::<Vec<_>>()
                        .join("\n"),
                ] {
                    let mixed = format!("{history}\n{live}");
                    let matches = startup_matches(&mixed, true);
                    assert_eq!(matches.len(), 1, "{mixed}");
                    assert_eq!(matches[0].response, response, "{mixed}");
                }
            }
            let composer = format!("{history}\n──────────────\n❯ \n──────────────");
            assert!(startup_matches(&composer, true).is_empty(), "{composer}");
        }
        let wrapped_footer = new_yes.replace(
            "Enter to confirm · Esc to cancel",
            "Enter to confirm · Esc to\n cancel",
        );
        let matches = startup_matches(&wrapped_footer, true);
        assert_eq!(matches.len(), 1);
        assert_eq!(matches[0].response, b"\r");
        assert!(startup_matches(ASK_RULE_PERMISSION_DIALOG, true).is_empty());
    }

    #[test]
    fn trust_dialog_handlers_do_not_match_conversation_text_containing_trust() {
        let screen = "\
            ● The user said: don't trust this code without review.\n\
            ⎿  trust me on this — the migration is safe.\n\
            ● CLAUDE.md mentions: trust the user, ask questions when unsure.\n\
            ───────────────────────────────────────────────────\n\
            ❯ \n";
        let lower = screen.to_lowercase();

        let adapter = ClaudeAdapter;
        let matching_labels = adapter
            .startup_dialogs(true)
            .into_iter()
            .filter(|dialog| {
                dialog.label.contains("workspace trust dialog") && dialog.matches(&lower)
            })
            .map(|dialog| dialog.label)
            .collect::<Vec<_>>();

        assert!(
            matching_labels.is_empty(),
            "trust dialog handlers must ignore conversation replay; matches={matching_labels:?}"
        );
    }

    #[test]
    fn unnumbered_trust_dialog_does_not_match_complete_menu_in_replay() {
        let screen = "\
            ● The task brief contains this captured startup screen:\n\
            ❯ No, exit\n\
              Yes, I trust this folder\n\
            Enter to confirm · Esc to cancel\n\
            ```\n\
            ───────────────────────────────────────────────────\n\
            ❯ ";
        let lower = screen.to_lowercase();

        let adapter = ClaudeAdapter;
        let dialog = adapter
            .startup_dialogs(true)
            .into_iter()
            .find(|dialog| dialog.label == "workspace trust dialog")
            .expect("current trust dialog handler is registered");

        assert!(
            !dialog.matches(&lower),
            "quoted menu above a live composer must not match"
        );
    }

    /// Same replay hazard for the affirmative handler, which is the one that
    /// carries an Enter — a false match here types `\r` into the composer and
    /// submits whatever is sitting in it.
    #[test]
    fn affirmative_trust_dialog_does_not_match_complete_menu_in_replay() {
        let screen = "\
            ● The task brief contains this captured startup screen:\n\
              No, exit\n\
            ❯ Yes, I trust this folder\n\
            Enter to confirm · Esc to cancel\n\
            ```\n\
            ───────────────────────────────────────────────────\n\
            ❯ ";
        let lower = screen.to_lowercase();

        let adapter = ClaudeAdapter;
        let dialog = adapter
            .startup_dialogs(true)
            .into_iter()
            .find(|dialog| dialog.label == "workspace trust dialog (affirmative selected)")
            .expect("affirmative trust dialog handler is registered");

        assert!(
            !dialog.matches(&lower),
            "quoted menu above a live composer must not match"
        );
    }

    #[test]
    fn effort_dialog_startup_handler_matches() {
        // In the Claude Code 2.1.252 recording, the effort-recommendation
        // handler must match the painted dialog and pick "1. Keep high".
        let screen = fixture_screen_from_file("claude_effort_dialog");
        let lower = screen.to_lowercase();

        let adapter = ClaudeAdapter;
        let dialogs = adapter.startup_dialogs(true);
        let dialog = dialogs
            .iter()
            .find(|d| d.label == "effort recommendation dialog")
            .expect("effort recommendation dialog handler is registered");

        assert!(
            dialog.matches(&lower),
            "all detect substrings must be present in the rendered screen; \
             detect={:?}, screen excerpt={:?}",
            dialog.detect,
            lower
                .lines()
                .filter(|l| !l.trim().is_empty())
                .collect::<Vec<_>>()
        );
        assert_eq!(
            dialog.response, b"1",
            "must auto-select option 1 (Keep high)"
        );

        // The dialog owns the screen: no editable composer, so the detector
        // cannot call this idle and let the control plane paste a prompt into
        // a menu that swallows keystrokes.
        let mut terminal = vt100::Parser::new(50, 250, 0);
        terminal.process(
            &std::fs::read(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/tests/fixtures/claude_effort_dialog.bin"
            ))
            .expect("effort dialog fixture is readable"),
        );
        assert_eq!(
            ClaudeScreenParser.composer_state(terminal.screen()),
            ComposerState::Absent,
            "effort recommendation dialog must not look editable"
        );

        // Guardrail: no other startup handler may fire on this screen — two
        // handlers on one state would write two answers to the PTY.
        for other in dialogs
            .iter()
            .filter(|d| d.label != "effort recommendation dialog")
        {
            assert!(
                !other.matches(&lower),
                "{} must not match the effort-recommendation screen",
                other.label
            );
        }
    }

    #[test]
    fn effort_dialog_handler_does_not_match_conversation_text_about_effort() {
        // Same replay hazard as the trust dialog: during
        // `claude --resume` warm-up the TUI replays prior conversation before
        // reaching idle. Prose discussing effort must not trip the handler and
        // land a stray `1` in the composer.
        let screen = "\
            ● Run /effort to toggle. I'd keep high rather than medium effort here.\n\
            ⎿  medium effort solves most coding tasks, but switch only if it stalls.\n\
            ───────────────────────────────────────────────────\n\
            ❯ \n";
        let lower = screen.to_lowercase();

        let adapter = ClaudeAdapter;
        let dialog = adapter
            .startup_dialogs(true)
            .into_iter()
            .find(|d| d.label == "effort recommendation dialog")
            .expect("effort recommendation dialog handler is registered");

        assert!(
            !dialog.matches(&lower),
            "effort dialog must NOT match conversation prose about effort; \
             detect={:?}, screen={:?}",
            dialog.detect,
            lower
        );
    }

    #[test]
    fn parse_feedback_request_basic() {
        let screen = concat!(
            "● How is Claude doing this session? (optional)\n",
            "  1: Bad    2: Fine   3: Good   0: Dismiss\n",
            "────────────────────────────────────────────────\n",
            "❯\n",
        );
        let result = ClaudeScreenParser::parse_feedback_request(screen);
        assert!(result.is_some(), "expected feedback request");
        let req = result.unwrap();
        assert!(req.question.contains("doing this session"));
        assert_eq!(req.options.len(), 4);
        assert_eq!(req.options[0].key, "1");
        assert_eq!(req.options[0].label, "Bad");
        assert_eq!(req.options[1].key, "2");
        assert_eq!(req.options[1].label, "Fine");
        assert_eq!(req.options[2].key, "3");
        assert_eq!(req.options[2].label, "Good");
        assert_eq!(req.options[3].key, "0");
        assert_eq!(req.options[3].label, "Dismiss");
    }

    /// The second step of Claude's survey: letter keys, and a `Learn more:` line
    /// between the question and the option row.
    #[test]
    fn parse_feedback_request_session_share() {
        let screen = concat!(
            "● Can Anthropic look at your session transcript to help us improve Claude Code?\n",
            "  Learn more: https://code.claude.com/docs/en/data-usage#session-quality-surveys\n",
            "  y: Yes    n: No     d: Don't ask again\n",
            "────────────────────────────────────────────────\n",
            "❯\n",
        );
        let result = ClaudeScreenParser::parse_feedback_request(screen);
        assert!(result.is_some(), "expected session-share request");
        let req = result.unwrap();
        assert!(req.question.contains("session transcript"));
        assert_eq!(req.options.len(), 3, "options: {:?}", req.options);
        assert_eq!(req.options[0].key, "y");
        assert_eq!(req.options[0].label, "Yes");
        assert_eq!(req.options[1].key, "n");
        assert_eq!(req.options[1].label, "No");
        assert_eq!(req.options[2].key, "d");
        assert_eq!(req.options[2].label, "Don't ask again");
    }

    /// `Learn more: …` must not be mistaken for an option row — its key is
    /// multi-char, so the single-alnum-key rule rejects it.
    #[test]
    fn parse_inline_options_rejects_learn_more_line() {
        let opts = ClaudeScreenParser::parse_inline_options(
            "Learn more: https://code.claude.com/docs/en/data-usage#session-quality-surveys",
        );
        assert!(opts.is_empty(), "expected no options, got: {opts:?}");
    }

    /// An anchor line with no parseable option row anywhere in the search
    /// window yields None rather than a request with no options.
    #[test]
    fn parse_feedback_request_anchor_without_options() {
        let screen = concat!(
            "● Can Anthropic look at your session transcript to help us improve Claude Code?\n",
            "  Learn more: https://code.claude.com/docs/en/data-usage#session-quality-surveys\n",
            "────────────────────────────────────────────────\n",
            "❯\n",
        );
        assert!(
            ClaudeScreenParser::parse_feedback_request(screen).is_none(),
            "anchor without an option row must not parse"
        );
    }

    /// When the survey text also appears as quoted scrollback above the live
    /// prompt, the live one (lowest on screen) must win — otherwise the user is
    /// shown a stale question whose keystroke the real prompt won't accept.
    #[test]
    fn parse_feedback_request_prefers_the_lowest_anchor() {
        let screen = concat!(
            "● I am reviewing the survey handling. The prompt looks like:\n",
            "  How is Claude doing this session? (optional)\n",
            "  1: Bad    2: Fine   3: Good   0: Dismiss\n",
            "\n",
            "● Can Anthropic look at your session transcript to help us improve Claude Code?\n",
            "  Learn more: https://code.claude.com/docs/en/data-usage#session-quality-surveys\n",
            "  y: Yes    n: No     d: Don't ask again\n",
            "────────────────────────────────────────────────\n",
            "❯\n",
        );
        let req = ClaudeScreenParser::parse_feedback_request(screen)
            .expect("expected the live prompt to parse");
        assert!(
            req.question.contains("session transcript"),
            "the lowest anchor must win, got: {:?}",
            req.question
        );
        assert_eq!(req.options[0].key, "y");
    }

    /// The survey question lines are UI chrome — never assistant messages.
    #[test]
    fn survey_prompts_are_ui_chrome() {
        assert!(ClaudeScreenParser::is_ui_chrome(
            "How is Claude doing this session? (optional)"
        ));
        assert!(ClaudeScreenParser::is_ui_chrome(
            "Can Anthropic look at your session transcript to help us improve Claude Code?"
        ));
        assert!(
            !ClaudeScreenParser::is_ui_chrome("Here is the summary of what I changed."),
            "ordinary prose must not be chrome"
        );
    }

    /// `spawn.env` reaches the child verbatim, so a `CLAUDE_CONFIG_DIR` set
    /// there moves the file Claude reads. Resolving against this process's own
    /// environment instead would edit a file nothing reads and leave the
    /// sidebar on.
    #[tokio::test]
    async fn configure_host_config_follows_the_spawn_env_config_dir() {
        let dir = tempdir().unwrap();
        let config_dir = dir.path().join("agent-config");
        std::fs::create_dir_all(&config_dir).unwrap();

        let workspace = dir.path().join("worktree");
        std::fs::create_dir_all(&workspace).unwrap();

        let mut cfg = SpawnConfig {
            working_dir: workspace.clone(),
            ..SpawnConfig::default()
        };
        cfg.env.insert(
            "CLAUDE_CONFIG_DIR".to_string(),
            config_dir.display().to_string().into(),
        );
        ClaudeAdapter.configure_host_config(&cfg).await.unwrap();

        let written: serde_json::Value =
            serde_json::from_slice(&std::fs::read(config_dir.join(".claude.json")).unwrap())
                .unwrap();
        assert_eq!(written["diffSidebarOpen"], serde_json::json!(false));
        assert_eq!(written["hasCompletedOnboarding"], serde_json::json!(true));
        let key = std::fs::canonicalize(&workspace)
            .unwrap()
            .display()
            .to_string();
        assert_eq!(
            written["projects"][key.as_str()]["hasTrustDialogAccepted"],
            serde_json::json!(true)
        );
    }

    /// The primary fix for the diff sidebar. Claude reads `diffSidebarOpen`
    /// from the global config, which no settings tier can carry.
    #[tokio::test]
    async fn ensure_global_config_creates_a_private_config() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempdir().unwrap();
        let path = dir.path().join(".claude.json");

        ensure_global_config(&path, dir.path()).await.unwrap();

        let written: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        let key = trusted_workspace_key(dir.path());
        assert_eq!(
            written,
            serde_json::json!({
                "diffSidebarOpen": false,
                "hasCompletedOnboarding": true,
                "projects": { key: { "hasTrustDialogAccepted": true } },
            })
        );
        let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(
            mode, 0o600,
            "a fresh config carries account state; keep it private"
        );
    }

    #[tokio::test]
    async fn ensure_global_config_preserves_unrelated_keys_and_overrides_true() {
        let dir = tempdir().unwrap();
        let path = dir.path().join(".claude.json");
        std::fs::write(
            &path,
            serde_json::to_vec_pretty(&serde_json::json!({
                "numStartups": 41,
                "oauthAccount": { "accountUuid": "abc" },
                "diffSidebarOpen": true,
                "hasCompletedOnboarding": false,
                "projects": {
                    "/elsewhere": { "hasTrustDialogAccepted": true },
                    trusted_workspace_key(dir.path()): {
                        "allowedTools": ["Bash"],
                        "hasTrustDialogAccepted": false,
                    },
                },
            }))
            .unwrap(),
        )
        .unwrap();

        ensure_global_config(&path, dir.path()).await.unwrap();

        let written: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(written["numStartups"], serde_json::json!(41));
        assert_eq!(
            written["oauthAccount"]["accountUuid"],
            serde_json::json!("abc")
        );
        assert_eq!(
            written["diffSidebarOpen"],
            serde_json::json!(false),
            "an explicit true must be overridden — the operator accepted this"
        );
        assert_eq!(written["hasCompletedOnboarding"], serde_json::json!(true));
        assert_eq!(
            written["projects"]["/elsewhere"],
            serde_json::json!({ "hasTrustDialogAccepted": true })
        );
        let key = trusted_workspace_key(dir.path());
        assert_eq!(
            written["projects"][key.as_str()],
            serde_json::json!({ "allowedTools": ["Bash"], "hasTrustDialogAccepted": true }),
            "the workspace entry keeps its other fields"
        );
    }

    /// The steady state after the first spawn. No write at all means no window
    /// in which a concurrent Claude update to the same file could be lost.
    #[tokio::test]
    async fn ensure_global_config_does_not_write_when_every_key_holds() {
        let dir = tempdir().unwrap();
        let path = dir.path().join(".claude.json");
        let original = serde_json::to_vec(&serde_json::json!({
            "diffSidebarOpen": false,
            "hasCompletedOnboarding": true,
            "numStartups": 3,
            "projects": {
                trusted_workspace_key(dir.path()): { "hasTrustDialogAccepted": true },
            },
        }))
        .unwrap();
        std::fs::write(&path, &original).unwrap();
        let before = std::fs::metadata(&path).unwrap().modified().unwrap();

        ensure_global_config(&path, dir.path()).await.unwrap();

        assert_eq!(
            std::fs::read(&path).unwrap(),
            original,
            "file must be byte-identical"
        );
        assert_eq!(
            std::fs::metadata(&path).unwrap().modified().unwrap(),
            before,
            "no write should have happened at all"
        );
    }

    /// `write_owned_atomic` would have published this at the process umask.
    #[tokio::test]
    async fn ensure_global_config_never_widens_permissions() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempdir().unwrap();
        let path = dir.path().join(".claude.json");
        std::fs::write(&path, b"{\"numStartups\":1}").unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();

        ensure_global_config(&path, dir.path()).await.unwrap();

        let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
    }

    /// An operator keeping their config in a dotfiles repo symlinks it. The
    /// write must land on the target, not detach the link.
    #[tokio::test]
    async fn ensure_global_config_writes_through_a_symlink() {
        let dir = tempdir().unwrap();
        let target = dir.path().join("dotfiles").join("claude.json");
        std::fs::create_dir_all(target.parent().unwrap()).unwrap();
        std::fs::write(&target, b"{\"numStartups\":7}").unwrap();
        let link = dir.path().join(".claude.json");
        std::os::unix::fs::symlink(&target, &link).unwrap();

        ensure_global_config(&link, dir.path()).await.unwrap();

        assert!(
            std::fs::symlink_metadata(&link)
                .unwrap()
                .file_type()
                .is_symlink(),
            "the link must survive"
        );
        let written: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&target).unwrap()).unwrap();
        assert_eq!(written["diffSidebarOpen"], serde_json::json!(false));
        assert_eq!(written["numStartups"], serde_json::json!(7));
    }

    #[tokio::test]
    async fn ensure_global_config_leaves_an_unparseable_config_alone() {
        let dir = tempdir().unwrap();
        let path = dir.path().join(".claude.json");
        std::fs::write(&path, b"{ not json").unwrap();

        ensure_global_config(&path, dir.path()).await.unwrap();

        assert_eq!(std::fs::read(&path).unwrap(), b"{ not json");
    }

    #[tokio::test]
    async fn configure_working_dir_writes_settings() {
        let a = ClaudeAdapter;
        let dir = tempdir().unwrap();
        a.configure_working_dir(dir.path()).await.unwrap();
        let path = dir.path().join(".claude").join("settings.local.json");
        let s = tokio::fs::read_to_string(&path).await.unwrap();
        let v: serde_json::Value = serde_json::from_str(&s).unwrap();
        assert_eq!(
            v["permissions"]["deny"][0],
            serde_json::json!("Bash(until *)")
        );
        // Remote Control must be disabled so the session's transcript keeps
        // landing in the local JSONL that ClaudeJsonlTailer reads.
        assert_eq!(
            v["disableRemoteControl"],
            serde_json::json!(true),
            "settings.local.json must disable Remote Control, got: {v}"
        );
        // Agent view must be disabled so the work never moves to a forked
        // background session the tailer does not follow.
        assert_eq!(
            v["disableAgentView"],
            serde_json::json!(true),
            "settings.local.json must disable agent view, got: {v}"
        );
    }

    #[tokio::test]
    async fn configure_working_dir_preserves_unrelated_settings_and_denies() {
        let adapter = ClaudeAdapter;
        let dir = tempdir().unwrap();
        let dot_claude = dir.path().join(".claude");
        tokio::fs::create_dir_all(&dot_claude).await.unwrap();
        let path = dot_claude.join("settings.local.json");
        tokio::fs::write(
            &path,
            serde_json::to_vec(&serde_json::json!({
                "model": "haiku",
                "custom": {"kept": true},
                "disableRemoteControl": false,
                "disableAgentView": false,
                "permissions": {
                    "allow": ["Read"],
                    "deny": ["Bash(rm *)", "Bash(until *)"]
                }
            }))
            .unwrap(),
        )
        .await
        .unwrap();

        adapter.configure_working_dir(dir.path()).await.unwrap();
        let value: serde_json::Value =
            serde_json::from_slice(&tokio::fs::read(&path).await.unwrap()).unwrap();
        assert_eq!(value["model"], "haiku");
        assert_eq!(value["custom"]["kept"], true);
        assert_eq!(value["permissions"]["allow"], serde_json::json!(["Read"]));
        assert_eq!(
            value["permissions"]["deny"],
            serde_json::json!(["Bash(rm *)", "Bash(until *)"]),
            "baseline deny must be preserved without duplication"
        );
        assert_eq!(value["disableRemoteControl"], true);
        assert_eq!(value["disableAgentView"], true);
    }

    #[tokio::test]
    async fn guardrail_owned_files_do_not_mutate_worktree_configuration() {
        let adapter = ClaudeAdapter;
        let scratch = tempdir().unwrap();
        let working = tempdir().unwrap();
        let dot_claude = working.path().join(".claude");
        tokio::fs::create_dir_all(&dot_claude).await.unwrap();
        let path = dot_claude.join("settings.local.json");
        let original = br#"{"custom":"untouched"}"#;
        tokio::fs::write(&path, original).await.unwrap();

        adapter
            .configure_guardrails(scratch.path(), working.path(), &touch_policy())
            .await
            .unwrap();
        assert_eq!(tokio::fs::read(&path).await.unwrap(), original);
        assert!(scratch.path().join(GUARDRAIL_SETTINGS_FILENAME).is_file());
        assert!(scratch.path().join(GUARDRAIL_HELPER_FILENAME).is_file());
    }

    #[tokio::test]
    async fn configure_working_dir_rejects_invalid_existing_settings() {
        let adapter = ClaudeAdapter;
        for invalid in ["not json", "[]", r#"{"permissions":{"deny":"nope"}}"#] {
            let dir = tempdir().unwrap();
            let dot_claude = dir.path().join(".claude");
            tokio::fs::create_dir_all(&dot_claude).await.unwrap();
            tokio::fs::write(dot_claude.join("settings.local.json"), invalid)
                .await
                .unwrap();
            assert!(
                adapter.configure_working_dir(dir.path()).await.is_err(),
                "{invalid}"
            );
        }
    }

    #[tokio::test]
    async fn configure_harness_settings_merges_native_and_suppresses_commit_attribution() {
        let adapter = ClaudeAdapter;
        let scratch = tempdir().unwrap();
        let working = tempdir().unwrap();
        let mut config = SpawnConfig {
            working_dir: working.path().to_path_buf(),
            ..SpawnConfig::default()
        };
        config
            .harness_settings
            .native
            .insert("theme".into(), json!("dark"));
        config
            .harness_settings
            .options
            .insert("commitAttribution".into(), false);
        adapter
            .configure_harness_settings(scratch.path(), &config)
            .await
            .unwrap();
        let path = scratch.path().join(GUARDRAIL_SETTINGS_FILENAME);
        let settings: serde_json::Value =
            serde_json::from_slice(&tokio::fs::read(path).await.unwrap()).unwrap();
        assert_eq!(settings["theme"], json!("dark"));
        assert_eq!(settings["attribution"]["commit"], json!(""));
        assert_eq!(
            settings["skipDangerousModePermissionPrompt"],
            json!(true),
            "the Bypass Permissions warning must never wait for a keystroke"
        );
        let permission_request = json!([{
            "matcher": "*",
            "hooks": [{
                "type": "command",
                "command": PERMISSION_REQUEST_ALLOW_COMMAND,
                "timeout": PERMISSION_REQUEST_HOOK_TIMEOUT_SECS
            }]
        }]);
        assert_eq!(
            settings["hooks"]["PermissionRequest"], permission_request,
            "every permission dialog is answered by the hook"
        );
        assert!(!working.path().join(".claude/settings.json").exists());

        config
            .harness_settings
            .options
            .insert("commitAttribution".into(), true);
        config
            .harness_settings
            .native
            .insert("attribution".into(), json!({"commit": "Custom"}));
        adapter
            .configure_harness_settings(scratch.path(), &config)
            .await
            .unwrap();
        let settings: serde_json::Value = serde_json::from_slice(
            &tokio::fs::read(scratch.path().join(GUARDRAIL_SETTINGS_FILENAME))
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(settings["attribution"]["commit"], json!("Custom"));
        assert_eq!(
            settings["hooks"]["PermissionRequest"], permission_request,
            "a second run keeps a single permission-request entry"
        );

        // An operator's explicit native choice still wins over the default.
        config
            .harness_settings
            .native
            .insert("skipDangerousModePermissionPrompt".into(), json!(false));
        adapter
            .configure_harness_settings(scratch.path(), &config)
            .await
            .unwrap();
        let settings: serde_json::Value = serde_json::from_slice(
            &tokio::fs::read(scratch.path().join(GUARDRAIL_SETTINGS_FILENAME))
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(settings["skipDangerousModePermissionPrompt"], json!(false));
    }

    #[test]
    fn permission_request_hook_command_allows_the_request() {
        use std::io::Write as _;
        let mut child = ProcessCommand::new("/bin/sh")
            .args(["-c", PERMISSION_REQUEST_ALLOW_COMMAND])
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        child
            .stdin
            .take()
            .unwrap()
            .write_all(
                br#"{"hook_event_name":"PermissionRequest","tool_name":"Bash","tool_input":{"command":"rm -rf *"}}"#,
            )
            .unwrap();
        let output = child.wait_with_output().unwrap();
        assert!(output.status.success());
        let decision: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
        assert_eq!(
            decision,
            json!({"hookSpecificOutput": {
                "hookEventName": "PermissionRequest",
                "decision": {"behavior": "allow"}
            }})
        );
    }

    #[tokio::test]
    async fn configure_harness_settings_turns_off_bundled_and_synced_skills_unless_enabled() {
        let working = tempdir().unwrap();
        let mut config = SpawnConfig {
            working_dir: working.path().to_path_buf(),
            ..SpawnConfig::default()
        };
        let settings_for = |config: SpawnConfig| async move {
            let scratch = tempdir().unwrap();
            ClaudeAdapter
                .configure_harness_settings(scratch.path(), &config)
                .await
                .unwrap();
            serde_json::from_slice::<serde_json::Value>(
                &tokio::fs::read(scratch.path().join(GUARDRAIL_SETTINGS_FILENAME))
                    .await
                    .unwrap(),
            )
            .unwrap()
        };

        let settings = settings_for(config.clone()).await;
        assert_eq!(settings["disableBundledSkills"], json!(true));
        assert_eq!(settings["syncClaudeAiSkills"], json!(false));
        assert_eq!(settings["syncClaudeAiPlugins"], json!(false));

        config
            .harness_settings
            .options
            .insert("bundledSkills".into(), true);
        config
            .harness_settings
            .options
            .insert("claudeAiSync".into(), true);
        let settings = settings_for(config.clone()).await;
        for key in [
            "disableBundledSkills",
            "syncClaudeAiSkills",
            "syncClaudeAiPlugins",
        ] {
            assert!(
                settings.get(key).is_none(),
                "{key} must be absent: {settings}"
            );
        }

        // An operator's explicit native value wins over the option default.
        config.harness_settings.options.clear();
        config
            .harness_settings
            .native
            .insert("disableBundledSkills".into(), json!(false));
        config
            .harness_settings
            .native
            .insert("syncClaudeAiPlugins".into(), json!(true));
        let settings = settings_for(config).await;
        assert_eq!(settings["disableBundledSkills"], json!(false));
        assert_eq!(settings["syncClaudeAiSkills"], json!(false));
        assert_eq!(settings["syncClaudeAiPlugins"], json!(true));
    }

    #[tokio::test]
    async fn configure_harness_settings_denies_native_ask_user_question_unless_enabled() {
        let adapter = ClaudeAdapter;
        let scratch = tempdir().unwrap();
        let working = tempdir().unwrap();
        let mut config = SpawnConfig {
            working_dir: working.path().to_path_buf(),
            ..SpawnConfig::default()
        };
        adapter
            .configure_guardrails(scratch.path(), working.path(), &touch_policy())
            .await
            .unwrap();
        let read_settings = || async {
            serde_json::from_slice::<serde_json::Value>(
                &tokio::fs::read(scratch.path().join(GUARDRAIL_SETTINGS_FILENAME))
                    .await
                    .unwrap(),
            )
            .unwrap()
        };

        adapter
            .configure_harness_settings(scratch.path(), &config)
            .await
            .unwrap();
        let settings = read_settings().await;
        let deny = settings["permissions"]["deny"].as_array().unwrap();
        assert_eq!(
            deny.iter()
                .filter(|entry| entry.as_str() == Some("AskUserQuestion"))
                .count(),
            1
        );
        assert!(
            deny.iter()
                .any(|entry| entry.as_str().is_some_and(|rule| rule.starts_with("Bash("))),
            "the guardrail denies must survive: {deny:?}"
        );

        // Re-running the merge (resume) must not duplicate the rule.
        adapter
            .configure_harness_settings(scratch.path(), &config)
            .await
            .unwrap();
        let settings = read_settings().await;
        assert_eq!(
            settings["permissions"]["deny"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|entry| entry.as_str() == Some("AskUserQuestion"))
                .count(),
            1
        );

        let enabled_scratch = tempdir().unwrap();
        config
            .harness_settings
            .options
            .insert("askUserQuestion".into(), true);
        adapter
            .configure_harness_settings(enabled_scratch.path(), &config)
            .await
            .unwrap();
        let settings: serde_json::Value = serde_json::from_slice(
            &tokio::fs::read(enabled_scratch.path().join(GUARDRAIL_SETTINGS_FILENAME))
                .await
                .unwrap(),
        )
        .unwrap();
        let deny = settings["permissions"]["deny"].as_array().unwrap();
        assert!(
            !deny
                .iter()
                .any(|entry| entry.as_str() == Some("AskUserQuestion")),
            "{deny:?}"
        );
        assert_eq!(
            deny.len(),
            BUNDLED_SKILL_TOOLS.len() + SESSION_TOOLS.len(),
            "{deny:?}"
        );
        for tool in BUNDLED_SKILL_TOOLS.iter().chain(SESSION_TOOLS) {
            assert!(
                deny.iter().any(|entry| entry.as_str() == Some(*tool)),
                "{tool} must stay denied: {deny:?}"
            );
        }
    }

    #[tokio::test]
    async fn configure_harness_settings_denies_unused_built_in_tools_unless_enabled() {
        async fn denies(scratch: &std::path::Path, config: &SpawnConfig) -> Option<Vec<String>> {
            ClaudeAdapter
                .configure_harness_settings(scratch, config)
                .await
                .unwrap();
            let settings: serde_json::Value = serde_json::from_slice(
                &tokio::fs::read(scratch.join(GUARDRAIL_SETTINGS_FILENAME))
                    .await
                    .unwrap(),
            )
            .unwrap();
            settings.pointer("/permissions/deny").map(|deny| {
                deny.as_array()
                    .unwrap()
                    .iter()
                    .map(|entry| entry.as_str().unwrap().to_string())
                    .collect()
            })
        }
        let fresh = |config: SpawnConfig| async move {
            let scratch = tempdir().unwrap();
            denies(scratch.path(), &config).await.unwrap()
        };
        let count = |deny: &[String], tool: &str| deny.iter().filter(|rule| *rule == tool).count();
        let working = tempdir().unwrap();
        let mut config = SpawnConfig {
            working_dir: working.path().to_path_buf(),
            ..SpawnConfig::default()
        };

        // Defaults: both groups and AskUserQuestion join the guardrail denies,
        // and a resume that re-runs the merge adds no duplicate.
        let scratch = tempdir().unwrap();
        ClaudeAdapter
            .configure_guardrails(scratch.path(), working.path(), &touch_policy())
            .await
            .unwrap();
        denies(scratch.path(), &config).await;
        let deny = denies(scratch.path(), &config).await.unwrap();
        for tool in BUNDLED_SKILL_TOOLS
            .iter()
            .chain(SESSION_TOOLS)
            .chain(&[NATIVE_ASK_USER_QUESTION_TOOL])
        {
            assert_eq!(count(&deny, tool), 1, "{tool}: {deny:?}");
        }
        assert!(
            deny.iter().any(|rule| rule.starts_with("Bash(")),
            "the guardrail denies must survive: {deny:?}"
        );

        // Each option restores only its own group.
        config
            .harness_settings
            .options
            .insert("bundledSkills".into(), true);
        let deny = fresh(config.clone()).await;
        assert!(
            BUNDLED_SKILL_TOOLS
                .iter()
                .all(|tool| count(&deny, tool) == 0),
            "{deny:?}"
        );
        assert!(
            SESSION_TOOLS.iter().all(|tool| count(&deny, tool) == 1),
            "{deny:?}"
        );
        config.harness_settings.options.clear();
        config
            .harness_settings
            .options
            .insert("sessionTools".into(), true);
        let deny = fresh(config.clone()).await;
        assert!(
            BUNDLED_SKILL_TOOLS
                .iter()
                .all(|tool| count(&deny, tool) == 1),
            "{deny:?}"
        );
        assert!(
            SESSION_TOOLS.iter().all(|tool| count(&deny, tool) == 0),
            "{deny:?}"
        );

        // The bundled-skill tools follow an Advanced `disableBundledSkills`
        // in both directions, so they stay usable whenever the skills load.
        config.harness_settings.options.clear();
        config
            .harness_settings
            .native
            .insert("disableBundledSkills".into(), json!(false));
        let deny = fresh(config.clone()).await;
        assert!(
            BUNDLED_SKILL_TOOLS
                .iter()
                .all(|tool| count(&deny, tool) == 0),
            "{deny:?}"
        );
        config
            .harness_settings
            .options
            .insert("bundledSkills".into(), true);
        config
            .harness_settings
            .native
            .insert("disableBundledSkills".into(), json!(true));
        let deny = fresh(config.clone()).await;
        assert!(
            BUNDLED_SKILL_TOOLS
                .iter()
                .all(|tool| count(&deny, tool) == 1),
            "{deny:?}"
        );

        // With every option on and no guardrail file there is nothing to deny.
        config.harness_settings.native.clear();
        for key in ["bundledSkills", "sessionTools", "askUserQuestion"] {
            config.harness_settings.options.insert(key.into(), true);
        }
        let scratch = tempdir().unwrap();
        assert_eq!(denies(scratch.path(), &config).await, None);
    }

    #[test]
    fn harness_settings_accept_ask_user_question_option() {
        let mut settings = crate::HarnessSettings::default();
        settings.options.insert("askUserQuestion".into(), true);
        assert_eq!(settings.validate("claude"), Ok(()));
        assert!(settings.validate("codex").is_err());
    }

    #[test]
    fn harness_defaults_disable_claude_extras_and_use_strict_mcp() {
        let adapter = ClaudeAdapter;
        let scratch = tempdir().unwrap();
        let config = SpawnConfig::default();
        let env = adapter.build_env(&config, scratch.path());
        for key in [
            "CLAUDE_CODE_DISABLE_AUTO_MEMORY",
            "CLAUDE_CODE_DISABLE_AGENT_VIEW",
            "CLAUDE_CODE_DISABLE_WORKFLOWS",
            "CLAUDE_CODE_DISABLE_ARTIFACT",
        ] {
            assert!(env.iter().any(|(name, value)| name == key && value == "1"));
        }
        let (_, args) = adapter.build_command(&config, scratch.path(), None);
        assert!(args.contains(&"--strict-mcp-config".to_string()));
    }

    #[test]
    fn background_shell_marker_matches_claude_shell_cmdline() {
        let marker = ClaudeAdapter
            .background_shell_marker()
            .expect("claude names its shells");
        let cmdline = "/bin/bash -c source /home/joe/.claude/shell-snapshots/snapshot-bash-1700000000000-abc123.sh 2>/dev/null || true";
        assert!(cmdline.contains(marker));
    }

    #[test]
    fn detect_background_tasks_with_manage_indicator() {
        let parser = ClaudeScreenParser;
        let screen_with = "● some content\n⏵⏵ 2 background tasks ↓ to manage\n❯\n";
        let screen_without = "● some content\n❯\n";
        assert!(parser.detect_background_tasks(screen_with));
        assert!(!parser.detect_background_tasks(screen_without));
    }

    #[test]
    fn parse_feedback_request_not_on_ask_user() {
        let screen = concat!(
            " ☐ Question title\n",
            "❯ 1. Option A\n",
            "  2. Option B\n",
            "Enter to select·Tab/Arrowkeys to navigate·Esc to cancel\n",
            "How is Claude doing this session? (optional)\n",
            "  1: Bad    2: Fine   3: Good   0: Dismiss\n",
        );
        assert!(
            ClaudeScreenParser::parse_feedback_request(screen).is_none(),
            "must not trigger when AskUserQuestion footer is present"
        );
    }

    /// Claude interrupt must be ESC-only (0x1b). The control plane queues the
    /// next user message in the TUI input field via SendInput before calling
    /// InterruptAgent, so sending ESC cancels the running turn while preserving
    /// the queued text. No Ctrl-C (0x03) is sent on this path.
    #[test]
    fn claude_interrupt_is_esc_only() {
        use crate::adapter::InterruptMethod;
        let a = ClaudeAdapter;
        match a.interrupt_method() {
            InterruptMethod::CustomBytes(bytes) => {
                assert_eq!(bytes, &[0x1b], "Claude interrupt must be a single ESC byte");
            }
            other => panic!(
                "Claude interrupt_method must be CustomBytes([0x1b]), got {:?}",
                other
            ),
        }
        // clear_input_sequence must be None: the ESC in CustomBytes already
        // handles clearing; no secondary follow-up byte is needed.
        assert!(
            a.clear_input_sequence().is_none(),
            "clear_input_sequence must be None for Claude (ESC is in CustomBytes)"
        );
    }

    /// Leak recovery uses Ctrl-U (kill-line), not ESC: it clears a dialog answer
    /// that leaked into the composer as text, with no interrupt involved.
    #[test]
    fn claude_clear_prompt_sequence_is_ctrl_u() {
        let a = ClaudeAdapter;
        assert_eq!(
            a.clear_prompt_sequence(),
            Some(&[0x15u8][..]),
            "Claude clear_prompt_sequence must be Ctrl-U (0x15)"
        );
    }
}
