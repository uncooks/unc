//! The launch snapshot — what this agent's CLI was actually started with,
//! written somewhere it can still be read after the process is gone.
//!
//! # Storage and lifetime
//!
//! The runtime writes launch diagnostics under `<repos_dir>/runtime/<agent_id>/spawn/`.
//! Every spawn replaces the snapshot. The directory remains after process exit
//! so `ExportAgentSession` can include it, and workspace teardown removes it.
//!
//! # Redaction
//!
//! The zip is downloaded to somebody's laptop, so no secret may enter it. Env
//! values and MCP header values are replaced wholesale — the KEYS are what a
//! reader needs ("was `ANTHROPIC_API_KEY` set at all?"), never the values.
//!
//! Argv is the subtle one. Codex materialises MCP config as
//! `-c mcp_servers.<name>.http_headers.<k>="<value>"` flags, so the agent's
//! session JWT is sitting in `args`. Masking those by searching for the raw
//! header value would be wrong: the value in argv is TOML-escaped, so a header
//! containing `"` or `\` no longer matches its own needle and would ship in the
//! clear. Argv is therefore masked STRUCTURALLY, by key path, with a needle
//! sweep left in behind it as a backstop for adapters that inline a secret some
//! other way.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use serde_json::{json, Value};

use crate::types::{McpConfig, SpawnConfig};

/// Subdirectory of the private runtime dir holding the snapshot. Also the zip member
/// prefix — [`crate::engine::session_export`] reads it by this name.
pub const SNAPSHOT_DIR_NAME: &str = "spawn";

const CONFIG_FILE_NAME: &str = "config.json";
const PROMPT_FILE_NAME: &str = "prompt.md";

/// What a redacted value is replaced with. Deliberately not the empty string:
/// "this was set and we removed it" and "this was unset" are different facts.
const REDACTED: &str = "<redacted>";

/// Minimum length for an env value to be used as an argv needle. Short values
/// are common words (`TERM=xterm`, `CI=1`) that would mangle unrelated argv
/// elements while protecting nothing.
const MIN_NEEDLE_LEN: usize = 16;

/// Everything one snapshot records, borrowed from the spawn that is happening.
pub struct SpawnSnapshot<'a> {
    pub agent_id: &'a str,
    pub adapter: &'a str,
    pub spawn: &'a SpawnConfig,
    pub mcp: &'a McpConfig,
    pub program: &'a str,
    pub args: &'a [String],
    /// The env as assembled for the launch: `spawn.env` plus the adapter's own,
    /// playwright's, and `DOCKER_HOST`.
    pub env: &'a [(String, crate::kbs::SecretString)],
    pub scratch_dir: &'a Path,
    pub session_id: Option<&'a str>,
    pub initial_prompt: Option<&'a str>,
    /// RFC 3339 timestamp of the spawn.
    pub captured_at: String,
}

/// Write the snapshot under `<runtime_dir>/spawn/`.
/// Diagnostics are best-effort. A write failure is logged and does not stop
/// the agent from launching.
pub async fn write_spawn_snapshot(artifacts_dir: Option<&Path>, snapshot: SpawnSnapshot<'_>) {
    let Some(artifacts_dir) = artifacts_dir else {
        return;
    };
    let dir = artifacts_dir.join(SNAPSHOT_DIR_NAME);
    if let Err(e) = tokio::fs::create_dir_all(&dir).await {
        tracing::warn!(path = %dir.display(), "spawn snapshot dir: {e}");
        return;
    }

    let config = render_config(&snapshot);
    match serde_json::to_vec_pretty(&config) {
        Ok(bytes) => write_file(&dir.join(CONFIG_FILE_NAME), &bytes).await,
        Err(e) => tracing::warn!("spawn snapshot: serialise config: {e}"),
    }

    // No prompt is a real state, not a failure: a resumed session carries its
    // prompt in the provider's own transcript and is spawned without one. An
    // absent `prompt.md` says exactly that.
    if let Some(prompt) = snapshot.initial_prompt {
        write_file(&dir.join(PROMPT_FILE_NAME), prompt.as_bytes()).await;
    } else {
        // A stale prompt from the previous launch would be read as this one's.
        let stale = dir.join(PROMPT_FILE_NAME);
        if let Err(e) = tokio::fs::remove_file(&stale).await {
            if e.kind() != std::io::ErrorKind::NotFound {
                tracing::warn!(path = %stale.display(), "spawn snapshot: remove stale prompt: {e}");
            }
        }
    }
}

async fn write_file(path: &Path, bytes: &[u8]) {
    let output = path.to_owned();
    let bytes = bytes.to_owned();
    let result = crate::blocking::run_blocking(move || {
        let root = crate::safe_remove::PinnedRoot::admit(
            output.parent().expect("snapshot file has a parent"),
            false,
        )?;
        root.write_regular_atomic(
            Path::new(output.file_name().expect("snapshot file name")),
            &bytes,
        )
    })
    .await;
    match result {
        Ok(Ok(())) => {}
        Ok(Err(error)) => tracing::warn!(path = %path.display(), "spawn snapshot: write: {error}"),
        Err(error) => tracing::warn!(path = %path.display(), "spawn snapshot task: {error}"),
    }
}

/// Build the JSON body. Pure, so the redaction is unit-testable without a disk.
pub fn render_config(snapshot: &SpawnSnapshot<'_>) -> Value {
    let needles = needles(snapshot);

    // BTreeMap for a stable key order: two snapshots of the same launch should
    // diff clean.
    let env: BTreeMap<&str, &str> = snapshot
        .env
        .iter()
        .map(|(k, _)| (k.as_str(), REDACTED))
        .collect();

    let mcp_servers: BTreeMap<&str, Value> = snapshot
        .mcp
        .servers
        .iter()
        .map(|(name, entry)| {
            let headers: BTreeMap<&str, &str> = entry
                .headers
                .keys()
                .map(|k| (k.as_str(), REDACTED))
                .collect();
            (
                name.as_str(),
                json!({ "url": entry.url, "headers": headers }),
            )
        })
        .collect();

    let args: Vec<String> = snapshot
        .args
        .iter()
        .map(|arg| redact_arg(arg, &needles))
        .collect();

    // Claude, Codex, and OpenCode append `extra_args` to argv. Sweep both representations
    // so a value redacted in one snapshot field cannot leak through the other.
    let extra_args: Vec<String> = snapshot
        .spawn
        .extra_args
        .iter()
        .map(|arg| redact_arg(arg, &needles))
        .collect();

    let guardrail_prefixes: Vec<Vec<String>> = snapshot
        .spawn
        .guardrail_policy
        .command_prefixes()
        .iter()
        .map(|prefix| prefix.tokens().to_vec())
        .collect();

    json!({
        "capturedAt": snapshot.captured_at,
        "runtimeVersion": env!("CARGO_PKG_VERSION"),
        "agentId": snapshot.agent_id,
        "adapter": snapshot.adapter,
        "executionGeneration": snapshot.spawn.execution_generation,
        "spawnIncarnationId": snapshot.spawn.spawn_incarnation_id.map(|id| id.to_string()),
        "sessionId": snapshot.session_id,
        "resumed": snapshot.session_id.is_some(),
        "model": snapshot.spawn.model,
        "effort": snapshot.spawn.effort,
        "workingDir": snapshot.spawn.working_dir.display().to_string(),
        "scratchDir": snapshot.scratch_dir.display().to_string(),
        "program": snapshot.program,
        "args": args,
        "env": env,
        "extraArgs": extra_args,
        "inactivityIdleSecs": snapshot.spawn.inactivity_idle_secs,
        "autoCompactTokens": snapshot.spawn.auto_compact_tokens,
        "mcpServers": mcp_servers,
        "guardrailCommandPrefixes": guardrail_prefixes,
        "guardrailCommandLabels": snapshot.spawn.guardrail_policy.command_labels(),
        "promptFile": snapshot.initial_prompt.map(|_| PROMPT_FILE_NAME),
    })
}

/// Secret strings worth hunting for in argv, as a backstop behind the
/// structural mask. Short values are excluded — see [`MIN_NEEDLE_LEN`].
fn needles(snapshot: &SpawnSnapshot<'_>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for entry in snapshot.mcp.servers.values() {
        for value in entry.headers.values() {
            if value.len() >= MIN_NEEDLE_LEN {
                out.push(value.to_string());
            }
        }
    }
    for (_, value) in snapshot.env {
        if value.len() >= MIN_NEEDLE_LEN {
            out.push(value.to_string());
        }
    }
    // Longest first: masking a superstring before its substring keeps the
    // result from containing a half-masked remnant.
    out.sort_by(|a, b| b.len().cmp(&a.len()).then_with(|| a.cmp(b)));
    out.dedup();
    out
}

/// Mask one argv element.
///
/// Structural first: a `key="value"` element whose key path names an MCP header
/// or URL is rewritten to `key="<redacted>"` regardless of what the value looks
/// like. Then the needle sweep, for anything an adapter inlined some other way.
fn redact_arg(arg: &str, needles: &[String]) -> String {
    if let Some(masked) = mask_config_override(arg) {
        return masked;
    }
    let mut out = arg.to_string();
    for needle in needles {
        if out.contains(needle.as_str()) {
            out = out.replace(needle.as_str(), REDACTED);
        }
    }
    out
}

/// Rewrite `mcp_servers.<name>.http_headers.<k>="…"` (and `.url="…"`) to a
/// redacted value, keeping the key path visible. Returns `None` when the
/// element is not one of those, so the caller falls through to the needle
/// sweep.
///
/// The key path — not the value — decides, which is what makes this immune to
/// the escaping codex applies to the value.
fn mask_config_override(arg: &str) -> Option<String> {
    let (key, _) = arg.split_once('=')?;
    let mut parts = key.split('.');
    if parts.next()? != "mcp_servers" {
        return None;
    }
    // `<name>` — servers are named by the control plane, never dotted.
    parts.next()?;
    let field = parts.next()?;
    let is_header = field == "http_headers" && parts.next().is_some();
    // A proxy URL carries no credential today, but it is the other half of the
    // pair and cheap to keep out of a downloaded archive.
    let is_url = field == "url" && parts.next().is_none();
    if !is_header && !is_url {
        return None;
    }
    Some(format!("{key}=\"{REDACTED}\""))
}

/// Path of the snapshot dir under an artifacts dir. Used by the exporter.
pub fn spawn_snapshot_dir_for(artifacts_dir: &Path) -> PathBuf {
    artifacts_dir.join(SNAPSHOT_DIR_NAME)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::McpServerEntry;
    use std::collections::HashMap;

    const JWT: &str = "eyJhbGciOiJIUzI1NiJ9.averylongsessiontokenvalue.signature";

    fn mcp_with_header(value: &str) -> McpConfig {
        let mut headers = HashMap::new();
        headers.insert("Authorization".to_string(), value.to_string());
        let mut servers = HashMap::new();
        servers.insert(
            "unc".to_string(),
            McpServerEntry {
                url: "http://127.0.0.1:3000/mcp".to_string(),
                headers,
            },
        );
        McpConfig { servers }
    }

    fn snapshot<'a>(
        spawn: &'a SpawnConfig,
        mcp: &'a McpConfig,
        args: &'a [String],
        env: &'a [(String, crate::kbs::SecretString)],
        scratch: &'a Path,
        prompt: Option<&'a str>,
    ) -> SpawnSnapshot<'a> {
        SpawnSnapshot {
            agent_id: "42",
            adapter: "codex",
            spawn,
            mcp,
            program: "codex",
            args,
            env,
            scratch_dir: scratch,
            session_id: None,
            initial_prompt: prompt,
            captured_at: "2026-08-24T00:00:00Z".to_string(),
        }
    }

    #[test]
    fn env_and_header_values_never_appear() {
        let spawn = SpawnConfig::default();
        let mcp = mcp_with_header(&format!("Bearer {JWT}"));
        let env = vec![
            (
                "ANTHROPIC_API_KEY".to_string(),
                "sk-ant-secretsecret".into(),
            ),
            ("TERM".to_string(), "xterm".into()),
        ];
        let args: Vec<String> = vec![];
        let cfg = render_config(&snapshot(
            &spawn,
            &mcp,
            &args,
            &env,
            Path::new("/tmp/scratch"),
            None,
        ));
        let text = serde_json::to_string(&cfg).unwrap();

        assert!(!text.contains("sk-ant-secretsecret"));
        assert!(!text.contains(JWT));
        // Keys survive — that is the whole diagnostic value.
        assert!(text.contains("ANTHROPIC_API_KEY"));
        assert!(text.contains("TERM"));
        assert!(text.contains("Authorization"));
        // The proxy URL is not a secret and stays readable.
        assert!(text.contains("127.0.0.1:3000/mcp"));
    }

    /// The reason argv masking is structural: codex TOML-escapes the header
    /// value it puts in argv, so a needle built from the raw value does not
    /// match the argv element that carries it.
    #[test]
    fn codex_header_flag_is_masked_even_when_the_value_was_escaped() {
        let spawn = SpawnConfig::default();
        let raw = format!("Bearer {JWT}\"tail\\end");
        let escaped = raw.replace('\\', "\\\\").replace('"', "\\\"");
        let mcp = mcp_with_header(&raw);
        let args = vec![
            "-c".to_string(),
            format!(r#"mcp_servers.unc.http_headers.Authorization="{escaped}""#),
            "-c".to_string(),
            r#"mcp_servers.unc.url="http://127.0.0.1:54321/mcp""#.to_string(),
            "--listen".to_string(),
            "ws://127.0.0.1:0".to_string(),
        ];
        let cfg = render_config(&snapshot(
            &spawn,
            &mcp,
            &args,
            &[],
            Path::new("/tmp/scratch"),
            None,
        ));
        let rendered = cfg["args"].as_array().unwrap();
        let flags: Vec<&str> = rendered.iter().map(|v| v.as_str().unwrap()).collect();

        assert_eq!(
            flags[1],
            format!(r#"mcp_servers.unc.http_headers.Authorization="{REDACTED}""#)
        );
        assert_eq!(flags[3], format!(r#"mcp_servers.unc.url="{REDACTED}""#));
        // Untouched argv stays readable.
        assert_eq!(flags[4], "--listen");
        assert_eq!(flags[5], "ws://127.0.0.1:0");
        let text = serde_json::to_string(&cfg).unwrap();
        assert!(!text.contains(JWT));
    }

    /// `extra_args` reaches argv verbatim on claude, so it must be swept like
    /// argv — a field that prints what the field beside it redacts is worse
    /// than no field.
    #[test]
    fn extra_args_are_redacted_like_argv() {
        let spawn = SpawnConfig {
            extra_args: vec!["--api-key".to_string(), format!("Bearer {JWT}")],
            ..Default::default()
        };
        let mcp = mcp_with_header(&format!("Bearer {JWT}"));
        let args: Vec<String> = vec![];
        let cfg = render_config(&snapshot(
            &spawn,
            &mcp,
            &args,
            &[],
            Path::new("/tmp/scratch"),
            None,
        ));
        assert_eq!(cfg["extraArgs"][0].as_str().unwrap(), "--api-key");
        assert_eq!(cfg["extraArgs"][1].as_str().unwrap(), REDACTED);
        assert!(!serde_json::to_string(&cfg).unwrap().contains(JWT));
    }

    /// The backstop: a secret an adapter inlined somewhere the key path does
    /// not describe.
    #[test]
    fn needle_sweep_catches_a_secret_outside_a_config_override() {
        let spawn = SpawnConfig::default();
        let mcp = mcp_with_header(&format!("Bearer {JWT}"));
        let args = vec!["--header".to_string(), format!("Bearer {JWT}")];
        let cfg = render_config(&snapshot(
            &spawn,
            &mcp,
            &args,
            &[],
            Path::new("/tmp/scratch"),
            None,
        ));
        let text = serde_json::to_string(&cfg).unwrap();
        assert!(!text.contains(JWT));
        assert!(text.contains(REDACTED));
    }

    /// A short env value must not become a needle — it would mangle unrelated
    /// argv without protecting anything.
    #[test]
    fn short_env_values_are_not_needles() {
        let spawn = SpawnConfig::default();
        let mcp = McpConfig::default();
        let env = vec![("TERM".to_string(), "xterm".into())];
        let args = vec!["--terminal".to_string(), "xterm-256color".to_string()];
        let cfg = render_config(&snapshot(
            &spawn,
            &mcp,
            &args,
            &env,
            Path::new("/tmp/scratch"),
            None,
        ));
        assert_eq!(cfg["args"][1].as_str().unwrap(), "xterm-256color");
    }

    #[tokio::test]
    async fn writes_both_files_and_drops_a_stale_prompt_on_a_resume() {
        let arts = tempfile::tempdir().unwrap();
        let spawn = SpawnConfig::default();
        let mcp = McpConfig::default();
        let args: Vec<String> = vec![];

        write_spawn_snapshot(
            Some(arts.path()),
            snapshot(
                &spawn,
                &mcp,
                &args,
                &[],
                Path::new("/tmp/scratch"),
                Some("you are a worker"),
            ),
        )
        .await;

        let dir = spawn_snapshot_dir_for(arts.path());
        assert_eq!(
            std::fs::read_to_string(dir.join(PROMPT_FILE_NAME)).unwrap(),
            "you are a worker"
        );
        let cfg: Value =
            serde_json::from_slice(&std::fs::read(dir.join(CONFIG_FILE_NAME)).unwrap()).unwrap();
        assert_eq!(cfg["promptFile"].as_str().unwrap(), PROMPT_FILE_NAME);

        // Respawn as a resume: no prompt is sent, and last launch's prompt must
        // not be left behind claiming to be this one's.
        write_spawn_snapshot(
            Some(arts.path()),
            snapshot(&spawn, &mcp, &args, &[], Path::new("/tmp/scratch"), None),
        )
        .await;
        assert!(!dir.join(PROMPT_FILE_NAME).exists());
        let cfg: Value =
            serde_json::from_slice(&std::fs::read(dir.join(CONFIG_FILE_NAME)).unwrap()).unwrap();
        assert!(cfg["promptFile"].is_null());
    }

    #[tokio::test]
    async fn no_artifacts_dir_is_a_no_op() {
        let spawn = SpawnConfig::default();
        let mcp = McpConfig::default();
        let args: Vec<String> = vec![];
        write_spawn_snapshot(
            None,
            snapshot(&spawn, &mcp, &args, &[], Path::new("/tmp/scratch"), None),
        )
        .await;
    }
}
