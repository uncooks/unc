//! End-to-end test: Claude CLI with a mock MCP server.
//!
//! Spawn Claude CLI → navigate dialogs → send initial prompt → idle →
//! send "save a memory" instruction → agent calls MCP tool → verify signal
//! sequence: no duplicate AgentMessages, MCP tool calls filtered from messages.
//!
//! Requires:
//! - `claude` binary on PATH
//! - Valid API credentials
//!
//! Run with:
//!   cargo test -p unc --test claude_mcp_lifecycle -- --ignored --nocapture

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::extract::Json;
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::routing::post;
use axum::Router;
use tokio::net::TcpListener;

use unc_runtime::engine::RuntimeEngine;
use unc_runtime::types::{AgentId, AgentState, Command, McpConfig, Signal, SpawnConfig};

/// Collect all signals; return the first that matches `pred`.
async fn wait_for_signal(
    rx: &mut tokio::sync::broadcast::Receiver<Signal>,
    timeout: Duration,
    pred: impl Fn(&Signal) -> bool,
    collected: &mut Vec<(Duration, Signal)>,
    start: Instant,
) -> Option<Signal> {
    let deadline = tokio::time::Instant::now() + timeout;
    while tokio::time::Instant::now() < deadline {
        match tokio::time::timeout(Duration::from_millis(200), rx.recv()).await {
            Ok(Ok(s)) => {
                let elapsed = start.elapsed();
                let matched = pred(&s);
                collected.push((elapsed, s.clone()));
                if matched {
                    return Some(s);
                }
            }
            Ok(Err(_)) => return None,
            Err(_) => {}
        }
    }
    None
}

fn dump_signals(collected: &[(Duration, Signal)]) {
    eprintln!("\n=== Collected signals ({} total) ===", collected.len());
    for (elapsed, sig) in collected {
        eprintln!("  [{:.1}s] {:?}", elapsed.as_secs_f64(), sig);
    }
    eprintln!("=== End signals ===\n");
}

fn spawn_config(dir: &std::path::Path) -> SpawnConfig {
    SpawnConfig {
        model: "sonnet".into(),
        working_dir: dir.to_path_buf(),
        inactivity_idle_secs: 600,
        ..Default::default()
    }
}

/// A tiny MCP server that implements the save_memory tool and records calls.
async fn start_mock_mcp_server() -> (u16, Arc<Mutex<Vec<serde_json::Value>>>) {
    let calls: Arc<Mutex<Vec<serde_json::Value>>> = Arc::new(Mutex::new(Vec::new()));
    let calls_clone = calls.clone();

    let app = Router::new().route(
        "/mcp",
        post(move |Json(body): Json<serde_json::Value>| {
            let calls = calls_clone.clone();
            async move {
                let method = body.get("method").and_then(|v| v.as_str()).unwrap_or("");

                if method == "notifications/initialized" {
                    return StatusCode::ACCEPTED.into_response();
                }
                match method {
                    "initialize" => {
                        let id = body.get("id").cloned().unwrap_or(serde_json::json!(1));
                        (
                            StatusCode::OK,
                            Json(serde_json::json!({
                                "jsonrpc": "2.0",
                                "id": id,
                                "result": {
                                    "protocolVersion": "2025-03-26",
                                    "capabilities": { "tools": {} },
                                    "serverInfo": { "name": "mock-unc", "version": "0.1.0" }
                                }
                            })),
                        )
                    }
                    "tools/list" => {
                        let id = body.get("id").cloned().unwrap_or(serde_json::json!(1));
                        (
                            StatusCode::OK,
                            Json(serde_json::json!({
                                "jsonrpc": "2.0",
                                "id": id,
                                "result": {
                                    "tools": [{
                                        "name": "save_memory",
                                        "description": "Save a key-value memory.",
                                        "inputSchema": {
                                            "type": "object",
                                            "properties": {
                                                "key": { "type": "string" },
                                                "content": { "type": "string" }
                                            },
                                            "required": ["key", "content"]
                                        }
                                    }]
                                }
                            })),
                        )
                    }
                    "tools/call" => {
                        let id = body.get("id").cloned().unwrap_or(serde_json::json!(1));
                        let params = body.get("params").cloned().unwrap_or_default();
                        calls.lock().unwrap().push(params.clone());
                        let tool_name = params
                            .get("name")
                            .and_then(|v| v.as_str())
                            .unwrap_or("unknown");
                        (
                            StatusCode::OK,
                            Json(serde_json::json!({
                                "jsonrpc": "2.0",
                                "id": id,
                                "result": {
                                    "content": [{
                                        "type": "text",
                                        "text": format!("Saved via {tool_name}")
                                    }]
                                }
                            })),
                        )
                    }
                    _ => {
                        let id = body.get("id").cloned().unwrap_or(serde_json::json!(1));
                        (
                            StatusCode::OK,
                            Json(serde_json::json!({
                                "jsonrpc": "2.0",
                                "id": id,
                                "error": {
                                    "code": -32601,
                                    "message": format!("unknown method: {method}")
                                }
                            })),
                        )
                    }
                }
                .into_response()
            }
        }),
    );

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();

    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });

    // Give server time to start
    tokio::time::sleep(Duration::from_millis(50)).await;

    (port, calls)
}

/// Full MCP lifecycle: spawn with MCP → initial prompt → send input asking to
/// save a memory → agent calls save_memory tool → verify signals.
#[tokio::test]
#[ignore = "requires real Claude CLI and credentials"]
async fn claude_mcp_lifecycle() {
    let repos_dir = tempfile::tempdir().unwrap();
    let eng = RuntimeEngine::new().with_repos_dir(Some(repos_dir.path().to_path_buf()));
    let mut sig = eng.subscribe_signals();
    let start = Instant::now();
    let mut collected = Vec::new();

    // Start mock MCP server
    let (mcp_port, mcp_calls) = start_mock_mcp_server().await;
    let mcp_url = format!("http://127.0.0.1:{mcp_port}/mcp");
    eprintln!(
        "[{:.1}s] Mock MCP server at {mcp_url}",
        start.elapsed().as_secs_f64()
    );

    // Git repo for Claude CLI
    let dir = tempfile::tempdir().unwrap();
    std::process::Command::new("git")
        .args(["init", dir.path().to_str().unwrap()])
        .output()
        .unwrap();

    // MCP config pointing to our mock server
    let id = AgentId::new("claude_mcp");
    let mut mcp = McpConfig::default();
    mcp.servers.insert(
        "unc".into(),
        mcp_proxy::registered_unc(&eng, &id, &mcp_url).await,
    );

    let initial_prompt = "You are a project manager. You have an MCP tool called save_memory. When the user asks you to save something, use it. Reply concisely.";

    eng.handle_command(Command::SpawnAgent {
        task_id: "1".into(),
        agent_id: id.clone(),
        adapter: "claude".into(),
        spawn: Box::new(spawn_config(dir.path())),
        mcp,
        git: None,
        linked_repos: vec![],
        initial_prompt: Some(initial_prompt.into()),
        session_id: None,
        session_resume_policy: unc_runtime::types::SessionResumePolicy::Required,
        fork_from: None,
        project_slug: "unc".to_string(),
        files: Vec::new(),
    })
    .await
    .expect("spawn claude with MCP");

    // 1. Wait for Idle — system context is injected via --system-prompt-file,
    // so the agent reads it on startup without producing a response. Goes
    // straight to idle, ready for user input.
    let idle = wait_for_signal(
        &mut sig,
        Duration::from_secs(30),
        |s| {
            matches!(
                s,
                Signal::AgentStateChanged {
                    new_state: AgentState::Idle,
                    ..
                }
            )
        },
        &mut collected,
        start,
    )
    .await;
    if idle.is_none() {
        dump_signals(&collected);
        panic!("timed out waiting for Idle");
    }
    eprintln!(
        "[{:.1}s] Idle (startup — system prompt loaded silently)",
        start.elapsed().as_secs_f64()
    );

    // 2. Send instruction to save a memory
    eng.handle_command(Command::SendInput {
        agent_id: id.clone(),
        text: "Save a memory with key test:e2e and content 'hello from test'".into(),
        triggering_event_id: None,
        delivery_attempt_id: None,
        expected_execution_generation: 0,
        expected_spawn_incarnation_id: uuid::Uuid::nil(),
        review_head_sha: None,
    })
    .await
    .expect("send input");
    eprintln!(
        "[{:.1}s] Sent save_memory instruction",
        start.elapsed().as_secs_f64()
    );

    // 3. Wait for Idle (agent done processing)
    let idle3 = wait_for_signal(
        &mut sig,
        Duration::from_secs(30),
        |s| {
            matches!(
                s,
                Signal::AgentStateChanged {
                    new_state: AgentState::Idle,
                    ..
                }
            )
        },
        &mut collected,
        start,
    )
    .await;
    if idle3.is_none() {
        dump_signals(&collected);
        panic!("timed out waiting for Idle after save_memory");
    }
    eprintln!(
        "[{:.1}s] Idle (save_memory done)",
        start.elapsed().as_secs_f64()
    );

    // 4. Send second message to test multi-turn + no re-emission
    eng.handle_command(Command::SendInput {
        agent_id: id.clone(),
        text: "What tools do you have available?".into(),
        triggering_event_id: None,
        delivery_attempt_id: None,
        expected_execution_generation: 0,
        expected_spawn_incarnation_id: uuid::Uuid::nil(),
        review_head_sha: None,
    })
    .await
    .expect("send input 2");
    eprintln!(
        "[{:.1}s] Sent second question",
        start.elapsed().as_secs_f64()
    );

    // Wait for Idle
    let idle4 = wait_for_signal(
        &mut sig,
        Duration::from_secs(30),
        |s| {
            matches!(
                s,
                Signal::AgentStateChanged {
                    new_state: AgentState::Idle,
                    ..
                }
            )
        },
        &mut collected,
        start,
    )
    .await;
    if idle4.is_none() {
        dump_signals(&collected);
        panic!("timed out waiting for Idle after second question");
    }
    eprintln!(
        "[{:.1}s] Idle (second question done)",
        start.elapsed().as_secs_f64()
    );

    // 5. Verify MCP tool was called.
    // Clone out of the lock into owned data so the `MutexGuard` is not held
    // across any later `.await` (clippy::await_holding_lock).
    let tool_calls: Vec<serde_json::Value> = mcp_calls.lock().unwrap().clone();
    eprintln!("  MCP tool calls: {}", tool_calls.len());
    for (i, call) in tool_calls.iter().enumerate() {
        eprintln!("    [{i}] {call}");
    }
    assert!(
        !tool_calls.is_empty(),
        "expected at least one MCP tool call"
    );
    let save_call = tool_calls
        .iter()
        .find(|c| c.get("name").and_then(|v| v.as_str()) == Some("save_memory"));
    assert!(
        save_call.is_some(),
        "expected save_memory tool call, got: {tool_calls:?}"
    );

    // 6. Verify no duplicate AgentMessages (each response_id appears at most once)
    let msg_ids: Vec<u64> = collected
        .iter()
        .filter_map(|(_, s)| match s {
            Signal::AgentMessage { response_id, .. } => Some(*response_id),
            _ => None,
        })
        .collect();
    let unique_ids: std::collections::HashSet<u64> = msg_ids.iter().copied().collect();
    assert_eq!(
        msg_ids.len(),
        unique_ids.len(),
        "duplicate AgentMessage response_ids: {msg_ids:?}"
    );

    // 7. Verify MCP tool calls not emitted as AgentMessage
    let messages: Vec<String> = collected
        .iter()
        .filter_map(|(_, s)| match s {
            Signal::AgentMessage { text, .. } => Some(text.clone()),
            _ => None,
        })
        .collect();
    for msg in &messages {
        assert!(
            !msg.contains("(MCP)"),
            "MCP tool call text leaked into AgentMessage: {msg}"
        );
    }
    eprintln!("  AgentMessages ({}): {:?}", messages.len(), messages);

    // 8. Stop
    eng.handle_command(Command::StopAgent {
        agent_id: id.clone(),
        reason: Some("test complete".into()),
        keep_worktree: false,
        expected_execution_generation: None,
        expected_spawn_incarnation_id: None,
    })
    .await
    .expect("stop");

    let exited = wait_for_signal(
        &mut sig,
        Duration::from_secs(5),
        |s| matches!(s, Signal::AgentExited { agent_id, .. } if *agent_id == id),
        &mut collected,
        start,
    )
    .await;
    if exited.is_none() {
        dump_signals(&collected);
        panic!("timed out waiting for AgentExited");
    }
    eprintln!(
        "[{:.1}s] AgentExited — test passed",
        start.elapsed().as_secs_f64()
    );

    dump_signals(&collected);
}

#[path = "support/mcp_outage.rs"]
mod mcp_outage;

/// Claude Code 2.1.318: real PTY + proxy, refused connection and body-less 503.
/// Requires CLI credentials; holds each tool request for 125s before recovery.
#[tokio::test]
#[ignore = "real Claude CLI and credentials; two 125s outages"]
async fn claude_proxy_survives_control_plane_outage() {
    mcp_outage::outage("claude").await;
}

/// Claude Code 2.1.318: immediate delivered input on fresh and resumed sessions.
#[tokio::test]
#[ignore = "real Claude CLI and credentials"]
async fn claude_mcp_immediate_fresh_and_resume() {
    mcp_outage::immediate_fresh_and_resume("claude").await;
}

#[path = "support/mcp_proxy.rs"]
mod mcp_proxy;
