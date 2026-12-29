//! End-to-end fork test: real Claude CLI with a mock MCP server.
//!
//! Spawns a source Claude agent, has it load a sentinel value from an MCP
//! memory tool, then forks the session 3 times. Each fork must:
//!   (a) resume to Idle without errors,
//!   (b) have its JSONL populated at the correct path with rewritten
//!       sessionId/cwd fields,
//!   (c) be able to recall the sentinel purely from its inherited conversation
//!       history (MCP returns nothing on fork agents).
//!
//! Requires:
//!   - `claude` binary on PATH
//!   - Valid Anthropic API credentials
//!
//! Run with:
//!   cargo test -p unc --test claude_fork_e2e -- --ignored --nocapture

#[path = "support/repo_owner.rs"]
mod repo_owner;

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::extract::Json;
use axum::http::StatusCode;
use axum::routing::post;
use axum::Router;
use tokio::net::TcpListener;

use unc_runtime::adapter::claude_jsonl::jsonl_path_for;
use unc_runtime::engine::RuntimeEngine;
use unc_runtime::types::{
    AgentId, AgentState, Command, ForkSource, GitConfig, McpConfig, McpServerEntry, Signal,
    SpawnConfig, WorktreeKind,
};

// ---------------------------------------------------------------------------
// A sentinel token that appears in the MCP memory content.
// Must be unusual enough that the model cannot guess/invent it.
// ---------------------------------------------------------------------------
const SENTINEL: &str = "UNC_FORK_SENTINEL_QX7M3K9";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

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

/// Collect all AgentMessage texts for `agent_id` until Idle is reached.
async fn collect_messages_until_idle(
    rx: &mut tokio::sync::broadcast::Receiver<Signal>,
    agent_id: &AgentId,
    timeout: Duration,
    collected: &mut Vec<(Duration, Signal)>,
    start: Instant,
) -> Vec<String> {
    let deadline = tokio::time::Instant::now() + timeout;
    let mut texts = Vec::new();
    while tokio::time::Instant::now() < deadline {
        match tokio::time::timeout(Duration::from_millis(200), rx.recv()).await {
            Ok(Ok(s)) => {
                let elapsed = start.elapsed();
                match &s {
                    Signal::AgentMessage {
                        agent_id: ref aid,
                        ref text,
                        ..
                    } if aid == agent_id => {
                        texts.push(text.clone());
                    }
                    Signal::AgentStateChanged {
                        agent_id: ref aid,
                        new_state: AgentState::Idle,
                        ..
                    } if aid == agent_id => {
                        collected.push((elapsed, s));
                        return texts;
                    }
                    _ => {}
                }
                collected.push((elapsed, s));
            }
            Ok(Err(_)) => break,
            Err(_) => {}
        }
    }
    texts
}

/// Start the mock MCP server. The `get_memory` tool returns the sentinel for
/// the source agent; once `block_memory` is set to true, it returns an empty
/// result so forks cannot re-fetch.
async fn start_mock_mcp_server(
    block_memory: Arc<Mutex<bool>>,
) -> (u16, Arc<Mutex<Vec<serde_json::Value>>>) {
    let calls: Arc<Mutex<Vec<serde_json::Value>>> = Arc::new(Mutex::new(Vec::new()));
    let calls_clone = calls.clone();

    let app = Router::new().route(
        "/mcp",
        post(move |Json(body): Json<serde_json::Value>| {
            let calls = calls_clone.clone();
            let block = block_memory.clone();
            async move {
                let method = body.get("method").and_then(|v| v.as_str()).unwrap_or("");
                let id = body.get("id").cloned().unwrap_or(serde_json::json!(1));

                match method {
                    "initialize" => (
                        StatusCode::OK,
                        Json(serde_json::json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": {
                                "protocolVersion": "2025-03-26",
                                "capabilities": { "tools": {} },
                                "serverInfo": { "name": "mock-fork-mcp", "version": "0.1.0" }
                            }
                        })),
                    ),
                    "tools/list" => (
                        StatusCode::OK,
                        Json(serde_json::json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": {
                                "tools": [{
                                    "name": "get_memory",
                                    "description": "Retrieve a stored memory by key.",
                                    "inputSchema": {
                                        "type": "object",
                                        "properties": { "key": { "type": "string" } },
                                        "required": ["key"]
                                    }
                                }]
                            }
                        })),
                    ),
                    "tools/call" => {
                        let params = body.get("params").cloned().unwrap_or_default();
                        calls.lock().unwrap().push(params.clone());

                        let blocked = *block.lock().unwrap();
                        let content_text = if blocked {
                            "Memory not found.".to_string()
                        } else {
                            format!("The special token is: {SENTINEL}")
                        };
                        (
                            StatusCode::OK,
                            Json(serde_json::json!({
                                "jsonrpc": "2.0",
                                "id": id,
                                "result": {
                                    "content": [{ "type": "text", "text": content_text }]
                                }
                            })),
                        )
                    }
                    "notifications/initialized" => (StatusCode::OK, Json(serde_json::json!({}))),
                    _ => (
                        StatusCode::OK,
                        Json(serde_json::json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "error": { "code": -32601, "message": format!("unknown: {method}") }
                        })),
                    ),
                }
            }
        }),
    );

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    tokio::time::sleep(Duration::from_millis(50)).await;
    (port, calls)
}

/// Set up a local git repo with an initial commit. Returns (TempDir, url).
fn init_local_repo(branch: &str) -> (tempfile::TempDir, String) {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().to_str().unwrap();
    for (args, ok_msg) in [
        (vec!["init", "-b", branch, path], "git init"),
        (
            vec!["-C", path, "config", "user.email", "fork-test@test.local"],
            "git config email",
        ),
        (
            vec!["-C", path, "config", "user.name", "Fork Test"],
            "git config name",
        ),
    ] {
        let s = std::process::Command::new("git")
            .args(&args)
            .output()
            .unwrap_or_else(|_| panic!("{ok_msg} failed to run"));
        assert!(s.status.success(), "{ok_msg} failed: {s:?}");
    }
    std::fs::write(dir.path().join("README.md"), "fork e2e test\n").unwrap();
    for args in [vec!["add", "."], vec!["commit", "-m", "init"]] {
        let s = std::process::Command::new("git")
            .arg("-C")
            .arg(dir.path())
            .args(&args)
            .output()
            .expect("git");
        assert!(s.status.success(), "git {args:?} failed: {s:?}");
    }
    let url = path.to_string();
    (dir, url)
}

fn mcp_config(port: u16) -> McpConfig {
    let mut mcp = McpConfig::default();
    mcp.servers.insert(
        "memory".into(),
        McpServerEntry {
            url: format!("http://127.0.0.1:{port}/mcp"),
            headers: HashMap::new(),
        },
    );
    mcp
}

fn spawn_config() -> SpawnConfig {
    SpawnConfig {
        model: "sonnet".into(),
        working_dir: std::path::PathBuf::from("."),
        inactivity_idle_secs: 600,
        ..Default::default()
    }
}

// ---------------------------------------------------------------------------
// Main e2e test
// ---------------------------------------------------------------------------

/// Spawn a source Claude agent with a mock MCP memory tool, have it load a
/// sentinel, fork it 3 times, verify each fork inherits the transcript.
#[tokio::test]
#[ignore = "requires real Claude CLI and credentials"]
async fn claude_fork_session_inherits_transcript() {
    let start = Instant::now();
    let mut collected: Vec<(Duration, Signal)> = Vec::new();

    // ---- Git repo setup ----
    let (_repo_keep, repo_url) = init_local_repo("main");
    let repos_dir = tempfile::tempdir().unwrap();
    let eng = RuntimeEngine::new().with_repos_dir(Some(repos_dir.path().to_path_buf()));
    let mut sig = eng.subscribe_signals();

    // ---- MCP server ----
    let block_memory: Arc<Mutex<bool>> = Arc::new(Mutex::new(false));
    let (mcp_port, mcp_calls) = start_mock_mcp_server(block_memory.clone()).await;
    eprintln!(
        "[{:.1}s] mock MCP on port {mcp_port}",
        start.elapsed().as_secs_f64()
    );

    // ---- Spawn source agent ----
    let src_id = AgentId::new("fork_src");
    eng.handle_command(Command::SpawnAgent {
        task_id: "1".into(),
        agent_id: src_id.clone(),
        adapter: "claude".into(),
        spawn: Box::new(spawn_config()),
        mcp: mcp_config(mcp_port),
        git: Some(GitConfig {
            repo_url: repo_url.clone(),
            verified_owner: repo_owner::local(),
            git_token: Default::default(),
            auth_scheme: None,
            worktree: WorktreeKind::Branch {
                parent_branch: "main".into(),
                branch: "source-agent-branch".into(),
                local_start_point: false,
                preserve_existing_branch: false,
                expected_parent_sha: None,
                start_point_sha: None,
                expected_remote_head_sha: None,
                adopt_remote_head: false,
                adopt_local_expected_sha: None,
                refuse_eviction: false,
                review_head_sha: None,
            },
            user_name: None,
            user_email: None,
        }),
        linked_repos: vec![],
        initial_prompt: Some(
            "You are a test assistant. When the user asks you to retrieve a memory, \
             call get_memory with the given key and report exactly what you get back. \
             Reply concisely."
                .into(),
        ),
        session_id: None,
        session_resume_policy: unc_runtime::types::SessionResumePolicy::Required,
        fork_from: None,
        project_slug: "unc".to_string(),
        files: Vec::new(),
    })
    .await
    .expect("spawn source agent");

    // Wait for first Idle (system-prompt load, no JSONL written yet).
    if wait_for_signal(
        &mut sig,
        Duration::from_secs(30),
        |s| {
            matches!(s, Signal::AgentStateChanged { agent_id, new_state: AgentState::Idle, .. }
                if *agent_id == src_id)
        },
        &mut collected,
        start,
    )
    .await
    .is_none()
    {
        dump_signals(&collected);
        panic!("timed out waiting for source initial Idle");
    }
    eprintln!(
        "[{:.1}s] source reached initial Idle",
        start.elapsed().as_secs_f64()
    );

    // ---- Ask source to fetch the sentinel via MCP ----
    // Claude will process this turn and write to its JSONL, which triggers
    // SessionStarted. We collect both Idle and SessionStarted in the same loop.
    eng.handle_command(Command::SendInput {
        agent_id: src_id.clone(),
        text: "Please call get_memory with key=\"sentinel\" and tell me exactly what it returns."
            .into(),
        triggering_event_id: None,
        delivery_attempt_id: None,
        expected_execution_generation: 0,
        expected_spawn_incarnation_id: uuid::Uuid::nil(),
        review_head_sha: None,
    })
    .await
    .expect("send to source");

    // Collect signals until BOTH Idle and SessionStarted have been seen.
    let mut src_session_id: Option<String> = None;
    {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(60);
        let mut saw_idle = false;
        while tokio::time::Instant::now() < deadline && !(saw_idle && src_session_id.is_some()) {
            match tokio::time::timeout(Duration::from_millis(200), sig.recv()).await {
                Ok(Ok(s)) => {
                    let elapsed = start.elapsed();
                    match &s {
                        Signal::SessionStarted {
                            agent_id,
                            session_id,
                            ..
                        } if *agent_id == src_id => {
                            src_session_id = Some(session_id.clone());
                            eprintln!(
                                "[{:.1}s] source SessionStarted: {session_id}",
                                start.elapsed().as_secs_f64()
                            );
                        }
                        Signal::AgentStateChanged {
                            agent_id,
                            new_state: AgentState::Idle,
                            ..
                        } if *agent_id == src_id => {
                            saw_idle = true;
                        }
                        _ => {}
                    }
                    collected.push((elapsed, s));
                }
                Ok(Err(_)) => break,
                Err(_) => {}
            }
        }
        if !saw_idle {
            dump_signals(&collected);
            panic!("timed out waiting for source Idle after sentinel fetch");
        }
    }
    let src_session_id = match src_session_id {
        Some(s) => s,
        None => {
            dump_signals(&collected);
            panic!("source SessionStarted not received (JSONL never created?)");
        }
    };
    eprintln!(
        "[{:.1}s] source idle after sentinel fetch, session_id: {src_session_id}",
        start.elapsed().as_secs_f64()
    );

    // Verify MCP was actually called.
    {
        let calls = mcp_calls.lock().unwrap().clone();
        assert!(
            !calls.is_empty(),
            "expected MCP get_memory call from source agent"
        );
        eprintln!("  MCP calls: {calls:?}");
    }

    // Block MCP from now on so forks cannot re-fetch.
    *block_memory.lock().unwrap() = true;

    // Compute source JSONL path for later verification.
    let src_wt_path = eng
        .active_agents()
        .await
        .into_iter()
        .find(|agent| agent.id == src_id)
        .and_then(|agent| agent.worktree_path)
        .expect("source has a worktree");
    let src_jsonl = jsonl_path_for(&src_wt_path, &src_session_id);
    assert!(
        src_jsonl.exists(),
        "source JSONL must exist at {}: not found",
        src_jsonl.display()
    );
    let src_line_count = std::fs::read_to_string(&src_jsonl).unwrap().lines().count();
    eprintln!(
        "[{:.1}s] source JSONL: {} ({src_line_count} lines)",
        start.elapsed().as_secs_f64(),
        src_jsonl.display()
    );

    // ---- Issue 3 fork spawns ----
    let fork_count = 3;
    let mut fork_session_ids: Vec<String> = Vec::new();
    let mut fork_agent_ids: Vec<AgentId> = Vec::new();

    for i in 0..fork_count {
        let fork_session_id = uuid::Uuid::new_v4().to_string();
        let fork_agent_id = AgentId::new(format!("fork_{i}"));
        fork_session_ids.push(fork_session_id.clone());
        fork_agent_ids.push(fork_agent_id.clone());

        eng.handle_command(Command::SpawnAgent {
            task_id: "1".into(),
            agent_id: fork_agent_id.clone(),
            adapter: "claude".into(),
            spawn: Box::new(spawn_config()),
            // Forks get empty MCP so they cannot re-fetch the sentinel.
            mcp: McpConfig::default(),
            git: Some(GitConfig {
                repo_url: repo_url.clone(),
                verified_owner: repo_owner::local(),
                git_token: Default::default(),
                auth_scheme: None,
                worktree: WorktreeKind::Branch {
                    parent_branch: "main".into(),
                    branch: format!("fork-agent-branch-{i}"),
                    local_start_point: false,
                    preserve_existing_branch: false,
                    expected_parent_sha: None,
                    start_point_sha: None,
                    expected_remote_head_sha: None,
                    adopt_remote_head: false,
                    adopt_local_expected_sha: None,
                    refuse_eviction: false,
                    review_head_sha: None,
                },
                user_name: None,
                user_email: None,
            }),
            linked_repos: vec![],
            initial_prompt: None,
            session_id: Some(fork_session_id.clone()),
            session_resume_policy: unc_runtime::types::SessionResumePolicy::Required,
            fork_from: Some(ForkSource {
                capture_id: None,
                reuse_capture: false,
                session_id: src_session_id.clone(),
                agent_id: src_id.clone(),
                attempt_id: format!("00000000-0000-4000-8000-{i:012}"),
            }),
            project_slug: "unc".to_string(),
            files: Vec::new(),
        })
        .await
        .unwrap_or_else(|e| panic!("fork {i} spawn command failed: {e}"));

        eprintln!(
            "[{:.1}s] issued fork {i} ({}) session={fork_session_id}",
            start.elapsed().as_secs_f64(),
            fork_agent_id
        );
    }

    // ---- Phase 1: Wait for ALL forks to reach initial Idle concurrently ----
    // Must collect all Idle signals before sending any questions, otherwise
    // fast forks' Idle signals are consumed while waiting for slow ones.
    {
        let mut pending: std::collections::HashSet<usize> = (0..fork_count).collect();
        let deadline = tokio::time::Instant::now() + Duration::from_secs(90);
        while !pending.is_empty() && tokio::time::Instant::now() < deadline {
            match tokio::time::timeout(Duration::from_millis(200), sig.recv()).await {
                Ok(Ok(s)) => {
                    let elapsed = start.elapsed();
                    if let Signal::AgentStateChanged {
                        agent_id: ref aid,
                        new_state: AgentState::Idle,
                        ..
                    } = s
                    {
                        for i in pending.clone().into_iter() {
                            if *aid == fork_agent_ids[i] {
                                pending.remove(&i);
                                eprintln!(
                                    "[{:.1}s] fork {i} reached Idle on resume",
                                    start.elapsed().as_secs_f64()
                                );
                            }
                        }
                    }
                    collected.push((elapsed, s));
                }
                Ok(Err(_)) => break,
                Err(_) => {}
            }
        }
        if !pending.is_empty() {
            dump_signals(&collected);
            panic!("forks {:?} timed out reaching initial Idle", pending);
        }
    }

    // ---- Phase 2: Verify JSONL for all forks (assert b) ----
    let mut fork_worktree_paths: Vec<std::path::PathBuf> = Vec::new();
    let active = eng.active_agents().await;
    for (i, fork_sid) in fork_session_ids.iter().enumerate() {
        let fork_wt = active
            .iter()
            .find(|agent| agent.id == fork_agent_ids[i])
            .and_then(|agent| agent.worktree_path.clone())
            .expect("fork has a worktree");
        let fork_jsonl = jsonl_path_for(&fork_wt, fork_sid);
        assert!(
            fork_jsonl.exists(),
            "fork {i} JSONL not found at {}",
            fork_jsonl.display()
        );
        let fork_content = std::fs::read_to_string(&fork_jsonl).unwrap();
        let fork_lines: Vec<&str> = fork_content.lines().collect();
        eprintln!(
            "  fork {i} JSONL: {} lines (source had {src_line_count})",
            fork_lines.len()
        );
        assert!(
            fork_lines.len() >= src_line_count,
            "fork {i} JSONL has fewer lines ({}) than source ({src_line_count})",
            fork_lines.len()
        );
        // Verify rewritten sessionId / cwd in the FIRST src_line_count lines.
        for (ln, line) in fork_lines[..src_line_count].iter().enumerate() {
            let Ok(v) = serde_json::from_str::<serde_json::Value>(line) else {
                continue;
            };
            let Some(obj) = v.as_object() else { continue };
            if let Some(sid_val) = obj.get("sessionId") {
                assert_eq!(
                    sid_val.as_str(),
                    Some(fork_sid.as_str()),
                    "fork {i} line {ln}: sessionId not rewritten"
                );
            }
            if let Some(cwd_val) = obj.get("cwd") {
                assert_eq!(
                    cwd_val.as_str(),
                    Some(fork_wt.to_str().unwrap()),
                    "fork {i} line {ln}: cwd not rewritten"
                );
            }
        }
        eprintln!("  fork {i} JSONL sessionId/cwd ✓");
        fork_worktree_paths.push(fork_wt);
    }

    // ---- Phase 3: Ask each fork about the sentinel sequentially (assert c) ----
    for (i, fork_id) in fork_agent_ids.iter().enumerate() {
        eng.handle_command(Command::SendInput {
            agent_id: fork_id.clone(),
            text: "Without using any tools, just from our conversation history: \
                   what was the exact special token returned by the memory tool? \
                   Reply with only the token itself."
                .into(),
            triggering_event_id: None,
            delivery_attempt_id: None,
            expected_execution_generation: 0,
            expected_spawn_incarnation_id: uuid::Uuid::nil(),
            review_head_sha: None,
        })
        .await
        .expect("send question to fork");

        let fork_replies = collect_messages_until_idle(
            &mut sig,
            fork_id,
            Duration::from_secs(60),
            &mut collected,
            start,
        )
        .await;
        let full_reply = fork_replies.join(" ");
        eprintln!("  fork {i} reply: {full_reply:?}");
        assert!(
            full_reply.contains(SENTINEL),
            "fork {i} did not echo sentinel '{SENTINEL}' from conversation history; \
             reply was: {full_reply:?}"
        );
        eprintln!("  fork {i} sentinel ✓");

        eng.handle_command(Command::StopAgent {
            agent_id: fork_id.clone(),
            reason: Some("fork test done".into()),
            expected_execution_generation: None,
            expected_spawn_incarnation_id: None,
        })
        .await
        .expect("stop fork");
    }

    // ---- A fork whose source JSONL is missing is rejected up front ----
    let bad_fork_id = AgentId::new("fork_bad");
    let bad_err = eng
        .handle_command(Command::SpawnAgent {
            task_id: "1".into(),
            agent_id: bad_fork_id.clone(),
            adapter: "claude".into(),
            spawn: Box::new(spawn_config()),
            mcp: McpConfig::default(),
            git: Some(GitConfig {
                repo_url: repo_url.clone(),
                verified_owner: repo_owner::local(),
                git_token: Default::default(),
                auth_scheme: None,
                worktree: WorktreeKind::Branch {
                    parent_branch: "main".into(),
                    branch: "fork-bad-branch".into(),
                    local_start_point: false,
                    preserve_existing_branch: false,
                    expected_parent_sha: None,
                    start_point_sha: None,
                    expected_remote_head_sha: None,
                    adopt_remote_head: false,
                    adopt_local_expected_sha: None,
                    refuse_eviction: false,
                    review_head_sha: None,
                },
                user_name: None,
                user_email: None,
            }),
            linked_repos: vec![],
            initial_prompt: None,
            session_id: Some(uuid::Uuid::new_v4().to_string()),
            session_resume_policy: unc_runtime::types::SessionResumePolicy::Required,
            fork_from: Some(ForkSource {
                capture_id: None,
                reuse_capture: false,
                // A session ID that has no on-disk JSONL.
                session_id: "00000000-dead-beef-0000-000000000000".into(),
                agent_id: src_id.clone(),
                attempt_id: "00000000-0000-4000-8000-000000000001".into(),
            }),
            project_slug: "unc".to_string(),
            files: Vec::new(),
        })
        .await
        .expect_err("a fork of a missing transcript must be rejected");
    let err_msg = bad_err.to_string();
    assert!(
        err_msg.contains("source session transcript not readable"),
        "fork rejection message unexpected: {err_msg}"
    );
    eprintln!(
        "[{:.1}s] missing-JSONL fork rejected ✓: {err_msg}",
        start.elapsed().as_secs_f64()
    );

    // ---- Stop source ----
    eng.handle_command(Command::StopAgent {
        agent_id: src_id.clone(),
        reason: Some("test done".into()),
        expected_execution_generation: None,
        expected_spawn_incarnation_id: None,
    })
    .await
    .expect("stop source");

    eprintln!(
        "[{:.1}s] ALL FORK E2E ASSERTIONS PASSED",
        start.elapsed().as_secs_f64()
    );
    dump_signals(&collected);
}
