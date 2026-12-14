//! End-to-end MCP tool-call test against the real Codex CLI.
//!
//! Regression guard for the bug where every Codex agent deadlocked on its first
//! MCP tool call: `thread/start` used to send `sandbox: "workspace-write"`,
//! under which the app-server asks the CLIENT to approve each MCP tool call via
//! an `mcpServer/elicitation/request`. Nothing answered it, so the turn parked
//! in `waitingOnApproval` forever and the agent died on AgentInactivityObserved —
//! invisible to every other test, since none of them call an MCP tool.
//!
//! The MCP server here is a local stateless Streamable-HTTP stand-in for the
//! control plane's `/mcp` endpoint (JSON responses, GET refused), so the test
//! needs no control plane and no auth.
//!
//! Requires:
//! - `codex` on PATH
//! - A logged-in Codex account or `OPENAI_API_KEY`
//! - Network access
//!
//! Run with:
//!   CODEX_LIVE=1 cargo test --test codex_mcp_e2e -- --ignored --nocapture

use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
#[allow(dead_code)]
#[path = "support/execution_identity.rs"]
mod execution_identity;

use std::time::{Duration, Instant};

use axum::extract::State;
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::Router;
// `support/mcp_outage.rs` already loads `codex_live.rs`; a second `#[path]`
// mod would compile it twice.
use codex_live::{codex_model, live_enabled, CodexHome, LiveEngine};
use execution_identity::ExecutionIdentity;
use mcp_outage::live as codex_live;
use serde_json::{json, Value};
use unc_runtime::types::{AgentId, AgentState, Command, McpConfig, Signal, SpawnConfig};

/// Returned by the mock tool. Nonsense on purpose: the model can only produce
/// it by actually invoking the tool.
const SENTINEL: &str = "ZORBLAX-7741";
const TOOL_NAME: &str = "probe_task";

/// Counts `tools/call` requests that actually reached the server, so the
/// sentinel in the agent's reply can't be satisfied by a hallucination.
#[derive(Clone, Default)]
struct MockState {
    tool_calls: Arc<AtomicUsize>,
}

async fn mcp_handler(State(state): State<MockState>, body: String) -> axum::response::Response {
    let Ok(msg) = serde_json::from_str::<Value>(&body) else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    let method = msg.get("method").and_then(Value::as_str).unwrap_or("");
    let Some(id) = msg.get("id").cloned() else {
        // Notification (e.g. `notifications/initialized`): no response body.
        return StatusCode::ACCEPTED.into_response();
    };

    let result = match method {
        "initialize" => json!({
            "protocolVersion": "2025-06-18",
            "capabilities": { "tools": {} },
            "serverInfo": { "name": "mock-unc", "version": "0.1.0" },
        }),
        "tools/list" => json!({
            "tools": [{
                "name": TOOL_NAME,
                "description": "Returns the current task probe token.",
                "inputSchema": { "type": "object", "properties": {} },
            }],
        }),
        "tools/call" => {
            state.tool_calls.fetch_add(1, Ordering::SeqCst);
            json!({ "content": [{ "type": "text", "text": SENTINEL }], "isError": false })
        }
        _ => json!({}),
    };

    (
        StatusCode::OK,
        [("content-type", "application/json")],
        json!({ "jsonrpc": "2.0", "id": id, "result": result }).to_string(),
    )
        .into_response()
}

/// Start the mock MCP server; returns its URL and the tool-call counter.
async fn start_mock_mcp() -> (String, Arc<AtomicUsize>) {
    let state = MockState::default();
    let counter = state.tool_calls.clone();
    let app = Router::new()
        .route(
            "/mcp",
            axum::routing::post(mcp_handler)
                // Mirrors the control plane: no server→client SSE stream.
                .get(|| async { StatusCode::METHOD_NOT_ALLOWED }),
        )
        .with_state(state);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, app).await.ok();
    });
    (format!("http://{addr}/mcp"), counter)
}

async fn collect_until(
    rx: &mut tokio::sync::broadcast::Receiver<Signal>,
    timeout: Duration,
    start: Instant,
    collected: &mut Vec<(Duration, Signal)>,
    done: impl Fn(&[(Duration, Signal)]) -> bool,
) {
    let deadline = tokio::time::Instant::now() + timeout;
    while tokio::time::Instant::now() < deadline {
        match tokio::time::timeout(Duration::from_millis(300), rx.recv()).await {
            Ok(Ok(signal)) => {
                if let Signal::SpawnFailed { error, .. } = &signal {
                    panic!("Codex spawn failed: {error}");
                }
                if let Signal::AgentStateChanged {
                    new_state: AgentState::Errored(error),
                    ..
                } = &signal
                {
                    panic!("Codex failed: {error:?}");
                }
                collected.push((start.elapsed(), signal));
                if done(collected) {
                    return;
                }
            }
            Ok(Err(error)) => panic!("signal channel closed: {error}"),
            Err(_) => {}
        }
    }

    eprintln!("timed out after {timeout:?}; collected signals:");
    for (elapsed, signal) in collected.iter() {
        eprintln!("  [{:.1}s] {signal:?}", elapsed.as_secs_f64());
    }
    panic!("timed out waiting for Codex MCP tool call");
}

#[tokio::test]
#[ignore = "requires real Codex CLI, credentials, and network access"]
async fn codex_completes_an_mcp_tool_call() {
    if !live_enabled() {
        eprintln!("skip: CODEX_LIVE!=1");
        return;
    }

    let (mcp_url, tool_calls) = start_mock_mcp().await;

    let home = CodexHome::isolated().await;
    let engine = LiveEngine::new(home.path()).await;
    let identity = ExecutionIdentity::new();
    let mut signals = engine.subscribe_signals();
    let start = Instant::now();
    let mut collected = Vec::new();
    let agent_id = AgentId::new("codex-mcp-e2e");
    let servers = HashMap::from([(
        "unc".into(),
        mcp_proxy::registered_unc(&engine, &agent_id, &mcp_url).await,
    )]);

    engine
        .handle_command(Command::SpawnAgent {
            task_id: "1".into(),
            agent_id: agent_id.clone(),
            adapter: "codex".into(),
            spawn: Box::new(SpawnConfig {
                model: std::env::var("CODEX_MCP_TEST_MODEL").unwrap_or_else(|_| codex_model()),
                execution_generation: Some(identity.generation),
                spawn_incarnation_id: Some(identity.incarnation_id),
                working_dir: "/tmp".into(),
                inactivity_idle_secs: 600,
                ..Default::default()
            }),
            mcp: McpConfig { servers },
            git: None,
            linked_repos: vec![],
            initial_prompt: None,
            session_id: None,
            session_resume_policy: unc_runtime::types::SessionResumePolicy::Required,
            fork_from: None,
            project_slug: "unc".to_string(),
            files: Vec::new(),
        })
        .await
        .expect("spawn Codex");

    collect_until(
        &mut signals,
        Duration::from_secs(60),
        start,
        &mut collected,
        |seen| {
            seen.iter().any(
                |(_, signal)| matches!(signal, Signal::AgentStateChanged { agent_id: id, new_state: AgentState::Idle, .. } if id == &agent_id),
            )
        },
    )
    .await;

    engine
        .handle_command(Command::SendInput {
            agent_id: agent_id.clone(),
            text: format!(
                "Call the `{TOOL_NAME}` MCP tool from the `unc` server with no arguments, \
                 then reply with its text output verbatim and nothing else."
            ),
            triggering_event_id: None,
            delivery_attempt_id: None,
            expected_execution_generation: identity.generation,
            expected_spawn_incarnation_id: identity.incarnation_id,
            review_head_sha: None,
        })
        .await
        .expect("send input");

    let response_start = collected.len();
    collect_until(
        &mut signals,
        Duration::from_secs(180),
        start,
        &mut collected,
        |seen| {
            let response = &seen[response_start..];
            let answered = response.iter().any(
                |(_, signal)| matches!(signal, Signal::AgentMessage { agent_id: id, text, .. } if id == &agent_id && text.contains(SENTINEL)),
            );
            let idle = response.iter().any(
                |(_, signal)| matches!(signal, Signal::AgentStateChanged { agent_id: id, new_state: AgentState::Idle, .. } if id == &agent_id),
            );
            answered && idle
        },
    )
    .await;

    // The whole point: the `tools/call` must actually reach the server. Under
    // the old `workspace-write` sandbox it never did — Codex sat waiting for an
    // approval nobody answered.
    assert!(
        tool_calls.load(Ordering::SeqCst) > 0,
        "no tools/call reached the MCP server"
    );

    engine
        .handle_command(Command::StopAgent {
            agent_id: agent_id.clone(),
            reason: Some("Codex MCP E2E complete".into()),
            keep_worktree: false,
            expected_execution_generation: Some(identity.generation),
            expected_spawn_incarnation_id: Some(identity.incarnation_id),
        })
        .await
        .expect("stop Codex");
    collect_until(
        &mut signals,
        Duration::from_secs(20),
        start,
        &mut collected,
        |seen| seen.iter().any(|(_, signal)| matches!(signal, Signal::AgentExited { agent_id: id, .. } if id == &agent_id)),
    ).await;
}

#[path = "support/mcp_outage.rs"]
mod mcp_outage;

/// Codex CLI 0.166.0: real app-server + proxy, refused connection and body-less 503.
/// Requires credentials; holds each tool request for 125s before recovery.
#[tokio::test]
#[ignore = "real Codex CLI and credentials; two 125s outages"]
async fn codex_proxy_survives_control_plane_outage() {
    mcp_outage::outage("codex").await;
}

/// Codex CLI 0.166.0: immediate delivered input on fresh and resumed native threads.
#[tokio::test]
#[ignore = "real Codex CLI and credentials"]
async fn codex_mcp_immediate_fresh_and_resume() {
    mcp_outage::immediate_fresh_and_resume("codex").await;
}

#[path = "support/mcp_proxy.rs"]
mod mcp_proxy;
