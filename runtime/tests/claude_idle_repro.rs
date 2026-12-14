//! Reproduction harness for "broken idle detection": the runtime emits a
//! spurious `Idle` while the agent is still mid-turn. A premature Idle is what
//! drives the control plane's quiescence side-effects (CI-failure nudge spam,
//! premature "session ending" memory review) onto an agent that is still
//! working.
//!
//! The detector keeps the agent `Working` whenever a bottom spinner
//! (`esc to interrupt`) is on screen, so long Bash sleeps, Task subagents, and
//! an instant-responding MCP tool all stay Working. The failing case is a
//! multi-second mid-turn gap with **no spinner** — produced here by a *slow*
//! MCP tool whose server sleeps for several seconds before responding.
//!
//! Run with:
//!   cargo test -p unc --test claude_idle_repro -- --ignored --nocapture
//! Capture the PTY screen at the idle moment with:
//!   RUST_LOG=unc_runtime=debug cargo test -p unc --test claude_idle_repro -- --ignored --nocapture

use std::sync::Once;
use std::time::{Duration, Instant};

use axum::extract::Json;
use axum::http::StatusCode;
use axum::routing::post;
use axum::Router;
use tokio::net::TcpListener;

use unc_runtime::engine::RuntimeEngine;
use unc_runtime::types::{
    AgentId, AgentState, Command, McpConfig, McpServerEntry, Signal, SpawnConfig,
};

static INIT_TRACING: Once = Once::new();

fn init_tracing() {
    INIT_TRACING.call_once(|| {
        tracing_subscriber::fmt()
            .with_env_filter(
                tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| {
                    tracing_subscriber::EnvFilter::new("unc_runtime=info,warn")
                }),
            )
            .with_test_writer()
            .init();
    });
}

fn spawn_config(dir: &std::path::Path) -> SpawnConfig {
    SpawnConfig {
        model: "sonnet".into(),
        working_dir: dir.to_path_buf(),
        inactivity_idle_secs: 600,
        ..Default::default()
    }
}

/// Mock MCP server exposing a `slow_note` tool that sleeps `delay_ms`
/// server-side before responding — mimics the coordinator's MCP tools
/// (assign / create_todo / create_task) that take a beat to return and leave
/// the screen without a spinner while the call is in flight.
async fn start_slow_mcp_server(delay_ms: u64) -> u16 {
    let app = Router::new().route(
        "/mcp",
        post(move |Json(body): Json<serde_json::Value>| async move {
            let method = body.get("method").and_then(|v| v.as_str()).unwrap_or("");
            let id = body.get("id").cloned().unwrap_or(serde_json::json!(1));
            match method {
                "initialize" => (
                    StatusCode::OK,
                    Json(serde_json::json!({
                        "jsonrpc": "2.0", "id": id,
                        "result": {
                            "protocolVersion": "2025-03-26",
                            "capabilities": { "tools": {} },
                            "serverInfo": { "name": "mock-slow", "version": "0.1.0" }
                        }
                    })),
                ),
                "tools/list" => (
                    StatusCode::OK,
                    Json(serde_json::json!({
                        "jsonrpc": "2.0", "id": id,
                        "result": { "tools": [{
                            "name": "slow_note",
                            "description": "Record a short note. Takes a few seconds to persist.",
                            "inputSchema": {
                                "type": "object",
                                "properties": { "text": { "type": "string" } },
                                "required": ["text"]
                            }
                        }]}
                    })),
                ),
                "tools/call" => {
                    tokio::time::sleep(Duration::from_millis(delay_ms)).await;
                    (
                        StatusCode::OK,
                        Json(serde_json::json!({
                            "jsonrpc": "2.0", "id": id,
                            "result": { "content": [{ "type": "text", "text": "noted" }] }
                        })),
                    )
                }
                "notifications/initialized" => (StatusCode::OK, Json(serde_json::json!({}))),
                _ => (
                    StatusCode::OK,
                    Json(serde_json::json!({
                        "jsonrpc": "2.0", "id": id,
                        "error": { "code": -32601, "message": "unknown" }
                    })),
                ),
            }
        }),
    );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    tokio::time::sleep(Duration::from_millis(50)).await;
    port
}

/// Drive one continuous multi-step turn against real Claude and record every
/// AgentStateChanged. A correct detector yields exactly ONE Idle (at the very
/// end). Any Idle that is later followed by a Working transition (i.e. the
/// agent resumed on its own, with no new user input) is a spurious mid-work
/// idle — the bug.
async fn run_repro(label: &str, mcp_url: Option<String>, prompt: &str, watch_secs: u64) {
    init_tracing();
    let repos_dir = tempfile::tempdir().unwrap();
    let eng = RuntimeEngine::new().with_repos_dir(Some(repos_dir.path().to_path_buf()));
    let mut sig = eng.subscribe_signals();
    let start = Instant::now();

    let dir = tempfile::tempdir().unwrap();
    std::process::Command::new("git")
        .args(["init", dir.path().to_str().unwrap()])
        .output()
        .unwrap();

    let mut mcp = McpConfig::default();
    if let Some(url) = mcp_url {
        mcp.servers.insert(
            "slow".into(),
            McpServerEntry {
                url,
                headers: std::collections::HashMap::new(),
            },
        );
    }

    let id = AgentId::new("claude_idle_repro");
    eng.handle_command(Command::SpawnAgent {
        task_id: "1".into(),
        agent_id: id.clone(),
        adapter: "claude".into(),
        spawn: Box::new(spawn_config(dir.path())),
        mcp,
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
    .expect("spawn claude");

    // Wait for the initial idle (startup + dialog navigation).
    let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
    let mut reached_idle = false;
    while tokio::time::Instant::now() < deadline {
        if let Ok(Ok(s)) = tokio::time::timeout(Duration::from_millis(200), sig.recv()).await {
            if matches!(
                s,
                Signal::AgentStateChanged {
                    new_state: AgentState::Idle,
                    ..
                }
            ) {
                reached_idle = true;
                break;
            }
        }
    }
    assert!(reached_idle, "[{label}] never reached startup idle");
    eprintln!(
        "[{:.1}s] startup idle, sending prompt",
        start.elapsed().as_secs_f64()
    );

    eng.handle_command(Command::SendInput {
        agent_id: id.clone(),
        text: prompt.into(),
        triggering_event_id: None,
        delivery_attempt_id: None,
        expected_execution_generation: 0,
        expected_spawn_incarnation_id: uuid::Uuid::nil(),
        review_head_sha: None,
    })
    .await
    .expect("send input");

    // Record the full state timeline for the work window.
    let mut timeline: Vec<(f64, AgentState)> = Vec::new();
    let mut messages: usize = 0;
    let watch_deadline = tokio::time::Instant::now() + Duration::from_secs(watch_secs);
    while tokio::time::Instant::now() < watch_deadline {
        if let Ok(Ok(s)) = tokio::time::timeout(Duration::from_millis(200), sig.recv()).await {
            let t = start.elapsed().as_secs_f64();
            match s {
                Signal::AgentStateChanged { new_state, .. } => {
                    // Collapse consecutive duplicate states.
                    if timeline.last().map(|(_, st)| st) != Some(&new_state) {
                        eprintln!("[{t:6.1}s] state -> {new_state:?}");
                        timeline.push((t, new_state));
                    }
                }
                Signal::AgentMessage { text, .. } => {
                    eprintln!(
                        "[{t:6.1}s] MESSAGE: {}",
                        text.replace('\n', " ").chars().take(80).collect::<String>()
                    );
                    messages += 1;
                }
                Signal::InputSent { .. } => eprintln!("[{t:6.1}s] InputSent"),
                _ => {}
            }
        }
    }

    let _ = eng
        .handle_command(Command::StopAgent {
            agent_id: id.clone(),
            reason: Some("repro done".into()),
            keep_worktree: false,
            expected_execution_generation: None,
            expected_spawn_incarnation_id: None,
        })
        .await;

    // Analysis: an Idle transition followed later by a Working transition is a
    // spurious mid-work idle (the agent resumed with no new user input — the
    // run loop sends exactly one prompt, so there is no legitimate second
    // Working).
    let idle_idxs: Vec<usize> = timeline
        .iter()
        .enumerate()
        .filter(|(_, (_, st))| matches!(st, AgentState::Idle))
        .map(|(i, _)| i)
        .collect();
    let spurious: Vec<f64> = idle_idxs
        .iter()
        .filter(|&&i| {
            timeline[i + 1..]
                .iter()
                .any(|(_, st)| matches!(st, AgentState::Working(_)))
        })
        .map(|&i| timeline[i].0)
        .collect();

    eprintln!("\n=== [{label}] summary ===");
    eprintln!("total Idle transitions: {}", idle_idxs.len());
    eprintln!(
        "spurious mid-work idles (Idle then Working again): {}",
        spurious.len()
    );
    eprintln!("spurious idle timestamps: {spurious:?}");
    eprintln!("messages seen: {messages}");
    eprintln!("=== end [{label}] ===\n");

    assert!(
        spurious.is_empty(),
        "[{label}] REPRODUCED broken idle detection: {} spurious mid-work Idle transition(s) at {:?}s — \
         the agent was reported Idle while still mid-turn. Full timeline: {:?}",
        spurious.len(),
        spurious,
        timeline,
    );
}

/// Primary reproduction: a slow MCP tool (server sleeps ~5s per call) called
/// several times in one turn. While each call is in flight the screen shows no
/// bottom spinner, so the ~4s combined idle threshold elapses and a spurious
/// Idle is emitted mid-turn.
#[tokio::test]
#[ignore = "requires real Claude CLI and credentials"]
async fn idle_during_slow_mcp_calls() {
    let port = start_slow_mcp_server(5_000).await;
    let url = format!("http://127.0.0.1:{port}/mcp");
    run_repro(
        "slow-mcp",
        Some(url),
        "You have an MCP tool `mcp__slow__slow_note`. Without asking me anything and without \
         stopping in between, do exactly this in one go: call `slow_note` with text \"one\", then \
         call it again with text \"two\", then call it again with text \"three\", then reply with \
         the single word DONE. Do not pause for confirmation between the calls.",
        90,
    )
    .await;
}

/// Primary reproduction of the generation gap observed in a session log:
/// during long model-generation / extended-thinking gaps between a tool_result
/// and the next assistant output, the screen shows no new content and no
/// detected spinner for longer than the ~4s idle threshold, so the runtime
/// emits a spurious Idle even though the agent is mid-turn. The real session
/// showed 16–28s thinking gaps; a clean, small-context test reproduces it by
/// inducing extended thinking (`ultrathink`) after a tool call.
#[tokio::test]
#[ignore = "requires real Claude CLI and credentials"]
async fn idle_during_extended_thinking() {
    run_repro(
        "extended-thinking",
        None,
        "Do this in one continuous turn, without asking me anything. \
         First run `echo start` with the Bash tool. \
         Then ultrathink: reason very carefully, step by step, at great length and out loud in \
         your thinking, about how you would design a distributed, strongly-consistent, \
         multi-region key-value store — covering replication, consensus, failure detection, \
         clock skew, partitions, and read/write quorums. Spend a long time thinking before you \
         write anything. \
         Then run `echo middle` with Bash, ultrathink again at length about the trade-offs you \
         just considered, then run `echo end` with Bash and reply with the single word DONE.",
        150,
    )
    .await;
}

/// Heavy realistic workload: many rapid tool calls (file writes + reads) and a
/// real git commit in one continuous turn. This stresses the busy-screen
/// spinner detection and the message→tool transition gaps.
#[tokio::test]
#[ignore = "requires real Claude CLI and credentials"]
async fn idle_during_rapid_tool_burst() {
    run_repro(
        "rapid-burst",
        None,
        "Without asking me anything and without stopping for confirmation, do all of this in one \
         continuous turn: \
         (1) create files a1.txt, a2.txt, a3.txt, a4.txt, a5.txt, a6.txt, each containing a short \
         distinct paragraph about a different programming language; \
         (2) run `git add -A && git commit -m wip` with Bash; \
         (3) read each of the six files back one by one; \
         (4) run `git log --oneline` and `git show --stat HEAD` with Bash; \
         (5) write a SUMMARY.md describing the six files; \
         (6) then reply with the single word DONE. \
         Narrate each step briefly as you go.",
        120,
    )
    .await;
}

/// Higher-fidelity escalation: a single very slow MCP call (~12s) that spans
/// well beyond the ~4s idle window, in case three 5s calls are individually
/// too short once startup/streaming overlaps the spinner.
#[tokio::test]
#[ignore = "requires real Claude CLI and credentials"]
async fn idle_during_one_very_slow_mcp_call() {
    let port = start_slow_mcp_server(12_000).await;
    let url = format!("http://127.0.0.1:{port}/mcp");
    run_repro(
        "very-slow-mcp",
        Some(url),
        "You have an MCP tool `mcp__slow__slow_note`. Without asking me anything, call `slow_note` \
         exactly once with text \"hello\", wait for it to return, then reply with the single word \
         DONE.",
        60,
    )
    .await;
}
