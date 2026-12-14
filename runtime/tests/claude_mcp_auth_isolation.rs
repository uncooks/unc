//! One Claude agent's MCP auth rejection must not reach other Claude agents
//! on the same runtime.
//! This raw-CLI custom-server contract bypasses unc, whose rejected token fails at prewarm.
//!
//! Every Claude CLI on a runtime shares one config dir. Claude Code writes
//! `mcp-needs-auth-cache.json` there, keyed by server name, when an HTTP MCP
//! server without a configured `Authorization` header answers 401/403. Any
//! Claude CLI started in the next 15 minutes then skips that server and gets
//! only its `authenticate` stub. The runtime gives every proxied entry the
//! proxy's bearer from `McpProxy::agent_facing_headers`, which keeps Claude
//! off that path.
//!
//! Agent A's control-plane token is rejected with 403, the way a deleted
//! agent's is. Agent B starts while A is still running, shares A's config dir
//! and server alias, and must still connect.
//!
//! The shared config dir is a temporary one, seeded with only one credential
//! and the settings that let Claude start unattended, so a regression cannot write into the operator's real
//! `~/.claude`.
//!
//! Requires the `claude` binary on PATH and either a Claude login in
//! `~/.claude/.credentials.json` or `ANTHROPIC_API_KEY`.
//!
//! Run with:
//!   cargo test -p unc --test claude_mcp_auth_isolation -- --ignored --nocapture

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::body::Body;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::IntoResponse;
use axum::Router;
use serde_json::{json, Value};
use tokio::net::TcpListener;

use unc_runtime::engine::RuntimeEngine;
use unc_runtime::mcp_proxy::{local_proxy_url, McpProxy, McpProxyConfig};
use unc_runtime::types::{
    AgentId, AgentState, Command, McpConfig, McpServerEntry, SessionResumePolicy, Signal,
    SpawnConfig,
};

const DELETED_TOKEN: &str = "token-of-a-deleted-agent";
const LIVE_TOKEN: &str = "token-of-a-live-agent";
const ALIAS: &str = "auth-isolation-probe";

/// One request the mock control plane saw: whose token, which JSON-RPC
/// method, and the status it answered with.
#[derive(Debug, Clone)]
struct Seen {
    token: String,
    method: String,
    status: u16,
}

type SeenLog = Arc<Mutex<Vec<Seen>>>;

/// Control plane stand-in: 403 `agent_not_found` for the deleted agent's
/// token, a minimal MCP server for the live one.
async fn control_plane(
    State(seen): State<SeenLog>,
    headers: HeaderMap,
    body: Body,
) -> impl IntoResponse {
    let bytes = axum::body::to_bytes(body, 1024 * 1024)
        .await
        .unwrap_or_default();
    let token = headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .unwrap_or("")
        .to_string();
    let rpc: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    let method = rpc["method"].as_str().unwrap_or("").to_string();
    let id = rpc.get("id").cloned().unwrap_or(Value::Null);

    let (status, reply) = if token != LIVE_TOKEN {
        (StatusCode::FORBIDDEN, json!({ "error": "agent_not_found" }))
    } else {
        match method.as_str() {
            "initialize" => (
                StatusCode::OK,
                json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": {
                        "protocolVersion": "2025-03-26",
                        "capabilities": { "tools": {} },
                        "serverInfo": { "name": "mock-unc", "version": "0.1.0" }
                    }
                }),
            ),
            "tools/list" => (
                StatusCode::OK,
                json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": {
                        "tools": [{
                            "name": "ping",
                            "description": "Ping.",
                            "inputSchema": { "type": "object", "properties": {} }
                        }]
                    }
                }),
            ),
            m if m.starts_with("notifications/") => (StatusCode::ACCEPTED, json!({})),
            _ => (
                StatusCode::OK,
                json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "error": { "code": -32601, "message": format!("unknown method: {method}") }
                }),
            ),
        }
    };
    seen.lock().unwrap().push(Seen {
        token,
        method,
        status: status.as_u16(),
    });
    (
        status,
        [("content-type", "application/json")],
        reply.to_string(),
    )
}

async fn start_control_plane() -> (String, SeenLog) {
    let seen: SeenLog = Arc::new(Mutex::new(Vec::new()));
    let app = Router::new()
        .fallback(control_plane)
        .with_state(seen.clone());
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    (origin, seen)
}

/// A temporary Claude config dir holding only what Claude needs to start
/// unattended: one credential, a completed onboarding flag and the
/// bypass-mode prompt skip.
///
/// The credential is the operator's `claudeAiOauth` login when
/// `~/.claude/.credentials.json` has one. Otherwise an inherited
/// `ANTHROPIC_API_KEY` is used, pre-approved in `.claude.json` so Claude does
/// not ask about it. With neither, the test cannot run.
fn seeded_config_dir() -> tempfile::TempDir {
    let home = std::env::var("HOME").expect("HOME must be set");
    let source = Path::new(&home).join(".claude/.credentials.json");
    let oauth = std::fs::read(&source)
        .ok()
        .and_then(|raw| serde_json::from_slice::<Value>(&raw).ok())
        .and_then(|credentials| credentials.get("claudeAiOauth").cloned());
    let api_key = std::env::var("ANTHROPIC_API_KEY")
        .ok()
        .filter(|key| !key.is_empty());

    let dir = tempfile::tempdir().unwrap();
    let mut global_config = json!({ "hasCompletedOnboarding": true, "theme": "dark" });
    match (oauth, api_key) {
        (Some(oauth), _) => write_private(
            &dir.path().join(".credentials.json"),
            &json!({ "claudeAiOauth": oauth }),
        ),
        (None, Some(key)) => {
            // Claude records an approved key by its last 20 characters.
            let suffix: String = key
                .chars()
                .rev()
                .take(20)
                .collect::<Vec<_>>()
                .into_iter()
                .rev()
                .collect();
            global_config["customApiKeyResponses"] =
                json!({ "approved": [suffix], "rejected": [] });
        }
        (None, None) => panic!(
            "this test needs a Claude credential: {} has no claudeAiOauth entry and ANTHROPIC_API_KEY is unset",
            source.display()
        ),
    }
    write_private(&dir.path().join(".claude.json"), &global_config);
    // The runtime launches Claude with `--permission-mode bypassPermissions`,
    // whose acceptance dialog the operator's own settings already skip.
    write_private(
        &dir.path().join("settings.json"),
        &json!({ "skipDangerousModePermissionPrompt": true }),
    );
    dir
}

fn write_private(path: &Path, value: &Value) {
    use std::os::unix::fs::PermissionsExt;
    std::fs::write(path, serde_json::to_vec_pretty(value).unwrap()).unwrap();
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600)).unwrap();
}

fn read_json(path: &Path) -> Value {
    match std::fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes).unwrap_or(Value::Null),
        Err(_) => Value::Null,
    }
}

/// Describe any auth state the shared config dir holds for `ALIAS`.
fn shared_auth_state(config_dir: &Path) -> Option<String> {
    let cache = read_json(&config_dir.join("mcp-needs-auth-cache.json"));
    if cache.get(ALIAS).is_some() {
        return Some(format!(
            "needs-auth cache has an entry for {ALIAS:?}: {cache}"
        ));
    }
    let credentials = read_json(&config_dir.join(".credentials.json"));
    let oauth_keys: Vec<&String> = credentials
        .get("mcpOAuth")
        .and_then(Value::as_object)
        .map(|entries| {
            entries
                .keys()
                .filter(|key| key.starts_with(&format!("{ALIAS}|")))
                .collect()
        })
        .unwrap_or_default();
    (!oauth_keys.is_empty()).then(|| format!("mcpOAuth entries for {ALIAS:?}: {oauth_keys:?}"))
}

async fn start_proxy(origin: &str, agent: &str, token: &str) -> McpProxy {
    McpProxy::start(McpProxyConfig {
        direct: None,
        upstream_origin: origin.to_string(),
        session_token: token.to_string(),
        agent_id: AgentId::new(agent),
        agent_root: None,
        materialization: None,
        created_agent_root: false,
        repository_flush: None,
    })
    .await
    .unwrap()
}

/// The MCP config `ws_client` hands the adapter for a proxied `unc` server.
fn proxied_mcp_config(proxy: &McpProxy) -> McpConfig {
    let local_base = format!("http://127.0.0.1:{}", proxy.port);
    let mut mcp = McpConfig::default();
    mcp.servers.insert(
        ALIAS.to_string(),
        McpServerEntry {
            url: local_proxy_url("https://unc.example.com/mcp", &local_base).unwrap(),
            headers: proxy.agent_facing_headers(),
        },
    );
    mcp
}

fn git_dir() -> tempfile::TempDir {
    let dir = tempfile::tempdir().unwrap();
    std::process::Command::new("git")
        .args(["init", dir.path().to_str().unwrap()])
        .output()
        .unwrap();
    dir
}

async fn spawn(
    engine: &RuntimeEngine,
    id: &AgentId,
    dir: &Path,
    config_dir: &Path,
    mcp: McpConfig,
) {
    let spawn = SpawnConfig {
        model: "haiku".into(),
        working_dir: dir.to_path_buf(),
        inactivity_idle_secs: 600,
        env: HashMap::from([(
            "CLAUDE_CONFIG_DIR".to_string(),
            config_dir.display().to_string().into(),
        )]),
        ..Default::default()
    };
    engine
        .handle_command(Command::SpawnAgent {
            task_id: "1".into(),
            agent_id: id.clone(),
            adapter: "claude".into(),
            spawn: Box::new(spawn),
            mcp,
            git: None,
            linked_repos: vec![],
            initial_prompt: None,
            session_id: None,
            session_resume_policy: SessionResumePolicy::Required,
            fork_from: None,
            project_slug: "unc".to_string(),
            files: Vec::new(),
        })
        .await
        .expect("spawn claude");
}

/// Agents the signal stream has reported Idle or exited.
#[derive(Default)]
struct Lifecycle {
    idle: Vec<AgentId>,
    exited: Vec<AgentId>,
}

/// Poll `seen` until `pred` holds or `timeout` passes. Also drains signals
/// so the broadcast channel never lags, recording Idle and exited agents.
async fn wait_until(
    seen: &SeenLog,
    signals: &mut tokio::sync::broadcast::Receiver<Signal>,
    lifecycle: &mut Lifecycle,
    timeout: Duration,
    pred: impl Fn(&[Seen], &Lifecycle) -> bool,
) -> bool {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        while let Ok(signal) = signals.try_recv() {
            match signal {
                Signal::AgentStateChanged {
                    agent_id,
                    new_state: AgentState::Idle,
                    ..
                } => lifecycle.idle.push(agent_id),
                Signal::AgentExited { agent_id, .. } => lifecycle.exited.push(agent_id),
                _ => {}
            }
        }
        if pred(&seen.lock().unwrap(), lifecycle) {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    false
}

/// Stop every agent and wait until each has exited, so no Claude process
/// outlives the test or writes to the config dir after the last assertion.
/// The agents were spawned without an incarnation id, so the stop carries
/// none either.
async fn stop_all(
    engine: &RuntimeEngine,
    seen: &SeenLog,
    signals: &mut tokio::sync::broadcast::Receiver<Signal>,
    lifecycle: &mut Lifecycle,
    agents: &[&AgentId],
) {
    for id in agents {
        engine
            .handle_command(Command::StopAgent {
                agent_id: (*id).clone(),
                reason: Some("test complete".into()),
                keep_worktree: false,
                expected_execution_generation: None,
                expected_spawn_incarnation_id: None,
            })
            .await
            .unwrap_or_else(|e| panic!("stop {id:?}: {e}"));
    }
    let exited = wait_until(
        seen,
        signals,
        lifecycle,
        Duration::from_secs(30),
        |_, lifecycle| agents.iter().all(|id| lifecycle.exited.contains(id)),
    )
    .await;
    assert!(exited, "not every agent exited after StopAgent: {agents:?}");
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires real Claude CLI and credentials"]
async fn rejected_agent_does_not_put_other_claude_agents_into_needs_auth() {
    let config_dir = seeded_config_dir();
    let config_path: PathBuf = config_dir.path().to_path_buf();
    // The engine resolves Claude transcripts from this process's env, so it
    // must point at the same dir the CLIs use. This test binary holds only
    // this test, so nothing else reads the variable.
    std::env::set_var("CLAUDE_CONFIG_DIR", &config_path);

    let (origin, seen) = start_control_plane().await;
    let repos_dir = tempfile::tempdir().unwrap();
    let engine = RuntimeEngine::new().with_repos_dir(Some(repos_dir.path().to_path_buf()));
    let mut signals = engine.subscribe_signals();
    let mut lifecycle = Lifecycle::default();

    let proxy_a = start_proxy(&origin, "deleted", DELETED_TOKEN).await;
    let proxy_b = start_proxy(&origin, "live", LIVE_TOKEN).await;
    let dir_a = git_dir();
    let dir_b = git_dir();
    let agent_a = AgentId::new("deleted");
    let agent_b = AgentId::new("live");

    spawn(
        &engine,
        &agent_a,
        dir_a.path(),
        &config_path,
        proxied_mcp_config(&proxy_a),
    )
    .await;
    let rejected = wait_until(
        &seen,
        &mut signals,
        &mut lifecycle,
        Duration::from_secs(60),
        |seen, lifecycle| {
            lifecycle.idle.contains(&AgentId::new("deleted"))
                && seen
                    .iter()
                    .any(|s| s.token == DELETED_TOKEN && s.status == 403)
        },
    )
    .await;
    // Claude writes the needs-auth cache asynchronously after the failure.
    tokio::time::sleep(Duration::from_secs(3)).await;
    let after_rejection = shared_auth_state(&config_path);
    if !rejected || after_rejection.is_some() {
        let log = seen.lock().unwrap().clone();
        stop_all(&engine, &seen, &mut signals, &mut lifecycle, &[&agent_a]).await;
        proxy_a.shutdown().await;
        proxy_b.shutdown().await;
        assert!(
            rejected,
            "agent A never reached Idle with a 403 from the control plane: {log:?}"
        );
        panic!("after agent A's 403: {}", after_rejection.unwrap());
    }

    // Agent A is still running when B starts, as on a busy runtime.
    spawn(
        &engine,
        &agent_b,
        dir_b.path(),
        &config_path,
        proxied_mcp_config(&proxy_b),
    )
    .await;
    let connected = wait_until(
        &seen,
        &mut signals,
        &mut lifecycle,
        Duration::from_secs(60),
        |seen, _| {
            seen.iter()
                .any(|s| s.token == LIVE_TOKEN && s.method == "tools/list" && s.status == 200)
        },
    )
    .await;
    let log = seen.lock().unwrap().clone();
    stop_all(
        &engine,
        &seen,
        &mut signals,
        &mut lifecycle,
        &[&agent_a, &agent_b],
    )
    .await;
    proxy_a.shutdown().await;
    proxy_b.shutdown().await;

    assert!(
        connected,
        "agent B never listed the {ALIAS:?} server's tools after agent A's 403: {log:?}"
    );
    // Both CLIs have exited, so nothing can write after this read.
    if let Some(problem) = shared_auth_state(&config_path) {
        panic!("after both agents exited: {problem}");
    }
}
