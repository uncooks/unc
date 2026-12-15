//! End-to-end tests against real Claude CLI.
//!
//! Requires:
//! - `claude` binary on PATH
//! - Valid API credentials (Claude Max subscription or API key)
//! - Network access
//!
//! Run with:
//!   cargo test -p unc --test claude_e2e -- --ignored --nocapture

#[path = "support/repo_owner.rs"]
mod repo_owner;

use std::sync::Once;
use std::time::{Duration, Instant};

use unc_runtime::engine::RuntimeEngine;
use unc_runtime::types::{
    AgentId, AgentState, Command, GitConfig, McpConfig, QuestionAnswer, Signal, SpawnConfig,
    WorkingActivity, WorktreeKind,
};

static INIT_TRACING: Once = Once::new();

fn init_tracing() {
    INIT_TRACING.call_once(|| {
        tracing_subscriber::fmt()
            .with_env_filter(
                tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| {
                    tracing_subscriber::EnvFilter::new("unc_runtime=debug,warn")
                }),
            )
            .with_test_writer()
            .init();
    });
}

/// Collect all signals with timestamps; return the first that matches `pred`.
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

/// Dump all collected signals on failure for debugging.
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
        execution_generation: Some(0),
        spawn_incarnation_id: Some(uuid::Uuid::nil()),
        ..Default::default()
    }
}

/// Spawn Claude, wait for idle REPL, then stop.
/// Tests: dialog navigation, startup detection, idle detection, clean shutdown.
#[tokio::test]
#[ignore = "requires real Claude CLI and credentials"]
async fn claude_spawn_reaches_idle() {
    let repos_dir = tempfile::tempdir().unwrap();
    let eng = RuntimeEngine::new().with_repos_dir(Some(repos_dir.path().to_path_buf()));
    let mut sig = eng.subscribe_signals();
    let start = Instant::now();
    let mut collected = Vec::new();

    // Use a real git repo (Claude CLI expects one).
    let dir = tempfile::tempdir().unwrap();
    std::process::Command::new("git")
        .args(["init", dir.path().to_str().unwrap()])
        .output()
        .unwrap();

    let id = AgentId::new("claude_idle");
    eng.handle_command(Command::SpawnAgent {
        task_id: "1".into(),
        agent_id: id.clone(),
        adapter: "claude".into(),
        spawn: Box::new(spawn_config(dir.path())),
        mcp: McpConfig::default(),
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

    // 1. AgentSpawned
    let spawned = wait_for_signal(
        &mut sig,
        Duration::from_secs(5),
        |s| matches!(s, Signal::AgentSpawned { .. }),
        &mut collected,
        start,
    )
    .await;
    if spawned.is_none() {
        dump_signals(&collected);
        panic!("timed out waiting for AgentSpawned");
    }
    eprintln!("[{:.1}s] AgentSpawned", start.elapsed().as_secs_f64());

    // 2. Idle (after dialog navigation + startup)
    let idle = wait_for_signal(
        &mut sig,
        Duration::from_secs(20),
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
        panic!("timed out waiting for Idle — dialog navigation may have failed");
    }
    eprintln!("[{:.1}s] Idle", start.elapsed().as_secs_f64());

    // 3. Stop
    eng.handle_command(Command::StopAgent {
        agent_id: id.clone(),
        reason: Some("test complete".into()),
        keep_worktree: false,
        expected_execution_generation: None,
        expected_spawn_incarnation_id: Some(uuid::Uuid::nil()),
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
}

/// Full lifecycle: spawn → idle → send input → working → idle → message → stop → exit.
#[tokio::test]
#[ignore = "requires real Claude CLI and credentials"]
async fn claude_full_lifecycle() {
    let repos_dir = tempfile::tempdir().unwrap();
    let eng = RuntimeEngine::new().with_repos_dir(Some(repos_dir.path().to_path_buf()));
    let mut sig = eng.subscribe_signals();
    let start = Instant::now();
    let mut collected = Vec::new();

    let dir = tempfile::tempdir().unwrap();
    std::process::Command::new("git")
        .args(["init", dir.path().to_str().unwrap()])
        .output()
        .unwrap();

    let id = AgentId::new("claude_full");
    eng.handle_command(Command::SpawnAgent {
        task_id: "1".into(),
        agent_id: id.clone(),
        adapter: "claude".into(),
        spawn: Box::new(spawn_config(dir.path())),
        mcp: McpConfig::default(),
        git: None,
        linked_repos: vec![],
        initial_prompt: Some("answer \"red\" when user asks what color a cucumber is".into()),
        session_id: None,
        session_resume_policy: unc_runtime::types::SessionResumePolicy::Required,
        fork_from: None,
        project_slug: "unc".to_string(),
        files: Vec::new(),
    })
    .await
    .expect("spawn claude");

    // 1. Wait for Idle (startup + dialog navigation)
    let idle = wait_for_signal(
        &mut sig,
        Duration::from_secs(20),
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
        panic!("timed out waiting for initial Idle");
    }
    eprintln!(
        "[{:.1}s] Idle (startup complete)",
        start.elapsed().as_secs_f64()
    );

    // 2. Send input
    eng.handle_command(Command::SendInput {
        agent_id: id.clone(),
        text: "what color a cucumber is?".into(),
        triggering_event_id: None,
        delivery_attempt_id: None,
        expected_execution_generation: 0,
        expected_spawn_incarnation_id: uuid::Uuid::nil(),
        review_head_sha: None,
    })
    .await
    .expect("send input");

    // 3. Wait for InputSent (Working fires before InputSent, so skip explicit Working check)
    let input_sent = wait_for_signal(
        &mut sig,
        Duration::from_secs(3),
        |s| matches!(s, Signal::InputSent { .. }),
        &mut collected,
        start,
    )
    .await;
    if input_sent.is_none() {
        dump_signals(&collected);
        panic!("timed out waiting for InputSent");
    }
    eprintln!("[{:.1}s] InputSent", start.elapsed().as_secs_f64());

    // 4. Wait for Idle (response complete)
    let idle2 = wait_for_signal(
        &mut sig,
        Duration::from_secs(20),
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
    if idle2.is_none() {
        dump_signals(&collected);
        panic!("timed out waiting for Idle after response");
    }
    eprintln!(
        "[{:.1}s] Idle (response complete)",
        start.elapsed().as_secs_f64()
    );

    // 5. SessionStarted — JSONL file should exist after assistant response
    let session_started = collected
        .iter()
        .find(|(_, s)| matches!(s, Signal::SessionStarted { .. }));
    if let Some((elapsed, Signal::SessionStarted { session_id, .. })) = session_started {
        eprintln!(
            "[{:.1}s] SessionStarted: {session_id}",
            elapsed.as_secs_f64()
        );
        assert!(!session_id.is_empty(), "session_id should be non-empty");
    } else {
        // Tailer polls on 200ms ticks — wait a bit if not yet seen.
        let session = wait_for_signal(
            &mut sig,
            Duration::from_secs(3),
            |s| matches!(s, Signal::SessionStarted { .. }),
            &mut collected,
            start,
        )
        .await;
        if let Some(Signal::SessionStarted { session_id, .. }) = session {
            eprintln!(
                "[{:.1}s] SessionStarted (delayed): {session_id}",
                start.elapsed().as_secs_f64()
            );
            assert!(!session_id.is_empty(), "session_id should be non-empty");
        } else {
            dump_signals(&collected);
            panic!("SessionStarted signal not emitted — session ID detection may be broken");
        }
    }

    // 6. Stop
    eng.handle_command(Command::StopAgent {
        agent_id: id.clone(),
        reason: Some("test complete".into()),
        keep_worktree: false,
        expected_execution_generation: None,
        expected_spawn_incarnation_id: Some(uuid::Uuid::nil()),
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

    // Check AgentMessage was captured with expected response.
    let messages: Vec<_> = collected
        .iter()
        .filter_map(|(_, s)| match s {
            Signal::AgentMessage { text, .. } => Some(text.clone()),
            _ => None,
        })
        .collect();
    if !messages.is_empty() {
        eprintln!("  AgentMessage: {:?}", messages);
        assert!(
            messages.iter().any(|m| m.to_lowercase().contains("red")),
            "expected 'red' in agent messages, got: {messages:?}"
        );
    }

    dump_signals(&collected);
}

/// Phase 11: worktree e2e — spawn with worktree, send input, verify WorktreeChanged,
/// second input cycle, stop.
#[tokio::test]
#[ignore = "requires real Claude CLI and credentials"]
async fn claude_worktree_lifecycle() {
    let repos_dir = tempfile::tempdir().unwrap();
    let eng = RuntimeEngine::new().with_repos_dir(Some(repos_dir.path().to_path_buf()));
    let mut sig = eng.subscribe_signals();
    let start = Instant::now();
    let mut collected = Vec::new();

    // Create a git repo with one commit.
    let repo_dir = tempfile::tempdir().unwrap();
    std::process::Command::new("git")
        .args(["init", repo_dir.path().to_str().unwrap()])
        .output()
        .unwrap();
    std::process::Command::new("git")
        .arg("-C")
        .arg(repo_dir.path())
        .args(["config", "user.email", "t@t.c"])
        .output()
        .unwrap();
    std::process::Command::new("git")
        .arg("-C")
        .arg(repo_dir.path())
        .args(["config", "user.name", "t"])
        .output()
        .unwrap();
    // Override any global commit.gpgsign — parallel gpg signing fails under load.
    for key in ["commit.gpgsign", "tag.gpgsign"] {
        std::process::Command::new("git")
            .arg("-C")
            .arg(repo_dir.path())
            .args(["config", key, "false"])
            .output()
            .unwrap();
    }
    std::fs::write(repo_dir.path().join("main.rs"), "fn main() {}\n").unwrap();
    std::process::Command::new("git")
        .arg("-C")
        .arg(repo_dir.path())
        .args(["add", "."])
        .output()
        .unwrap();
    std::process::Command::new("git")
        .arg("-C")
        .arg(repo_dir.path())
        .args(["commit", "-m", "initial"])
        .output()
        .unwrap();

    let repo_url = repo_dir.path().to_str().unwrap().to_string();

    let id = AgentId::new("claude_wt");
    eng.handle_command(Command::SpawnAgent {
        task_id: "1".into(),
        agent_id: id.clone(),
        adapter: "claude".into(),
        spawn: Box::new(spawn_config(repo_dir.path())),
        mcp: McpConfig::default(),
        git: Some(GitConfig {
            repo_url: repo_url.clone(),
            verified_owner: repo_owner::local(),
            git_token: Default::default(),
            auth_scheme: None,
            worktree: WorktreeKind::Branch {
                parent_branch: "master".into(),
                branch: "agent-work".into(),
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
        session_id: None,
        session_resume_policy: unc_runtime::types::SessionResumePolicy::Required,
        fork_from: None,
        project_slug: "unc".to_string(),
        files: Vec::new(),
    })
    .await
    .expect("spawn with worktree");

    // Resolve the worktree path the engine created.
    let wt_path = unc_runtime::repo::worktree_dir_for(repos_dir.path(), &repo_url, "claude_wt");

    // 1. Wait for Idle
    let idle = wait_for_signal(
        &mut sig,
        Duration::from_secs(20),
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
        panic!("timed out waiting for initial Idle");
    }
    eprintln!("[{:.1}s] Idle (startup)", start.elapsed().as_secs_f64());

    // 2. First work cycle: create README.md
    eng.handle_command(Command::SendInput {
        agent_id: id.clone(),
        text: "Create a one-line README.md that says: # Test Project".into(),
        triggering_event_id: None,
        delivery_attempt_id: None,
        expected_execution_generation: 0,
        expected_spawn_incarnation_id: uuid::Uuid::nil(),
        review_head_sha: None,
    })
    .await
    .expect("send input 1");

    // Wait for WorktreeChanged showing README.md as dirty
    let wc1 = wait_for_signal(
        &mut sig,
        Duration::from_secs(20),
        |s| {
            matches!(s, Signal::WorktreeChanged { changed_files, .. }
            if changed_files.iter().any(|f| f.path.file_name().is_some_and(|n| n == "README.md")))
        },
        &mut collected,
        start,
    )
    .await;
    if wc1.is_none() {
        dump_signals(&collected);
        panic!("timed out waiting for WorktreeChanged (README.md)");
    }
    eprintln!(
        "[{:.1}s] WorktreeChanged: README.md",
        start.elapsed().as_secs_f64()
    );

    // Wait for Idle after first cycle
    let idle2 = wait_for_signal(
        &mut sig,
        Duration::from_secs(20),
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
    if idle2.is_none() {
        dump_signals(&collected);
        panic!("timed out waiting for Idle after first input");
    }
    eprintln!(
        "[{:.1}s] Idle (first cycle done)",
        start.elapsed().as_secs_f64()
    );

    // 3. Second work cycle: create .gitignore
    eng.handle_command(Command::SendInput {
        agent_id: id.clone(),
        text: "Create a .gitignore with one line: /target".into(),
        triggering_event_id: None,
        delivery_attempt_id: None,
        expected_execution_generation: 0,
        expected_spawn_incarnation_id: uuid::Uuid::nil(),
        review_head_sha: None,
    })
    .await
    .expect("send input 2");

    // Wait for WorktreeChanged showing .gitignore as dirty
    let wc2 = wait_for_signal(
        &mut sig,
        Duration::from_secs(20),
        |s| {
            matches!(s, Signal::WorktreeChanged { changed_files, .. }
            if changed_files.iter().any(|f| f.path.file_name().is_some_and(|n| n == ".gitignore")))
        },
        &mut collected,
        start,
    )
    .await;
    if wc2.is_none() {
        dump_signals(&collected);
        panic!("timed out waiting for WorktreeChanged (.gitignore)");
    }
    eprintln!(
        "[{:.1}s] WorktreeChanged: .gitignore",
        start.elapsed().as_secs_f64()
    );

    // Wait for Idle after second cycle (longer timeout — agent may still be
    // generating response text after the file write completes)
    let idle3 = wait_for_signal(
        &mut sig,
        Duration::from_secs(20),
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
        panic!("timed out waiting for Idle after second input");
    }
    eprintln!(
        "[{:.1}s] Idle (second cycle done)",
        start.elapsed().as_secs_f64()
    );

    // 4. Verify files exist in worktree
    assert!(
        wt_path.join("README.md").exists(),
        "README.md should exist in worktree"
    );
    assert!(
        wt_path.join(".gitignore").exists(),
        ".gitignore should exist in worktree"
    );

    // 5. Verify no duplicate messages (each response_id should appear at most once)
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

    // 6. Stop
    eng.handle_command(Command::StopAgent {
        agent_id: id.clone(),
        reason: Some("test complete".into()),
        keep_worktree: false,
        expected_execution_generation: None,
        expected_spawn_incarnation_id: Some(uuid::Uuid::nil()),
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

/// AskUserQuestion lifecycle: spawn → idle → prompt to use AskUserQuestion →
/// detect AskingUser state → ProvideAnswers → back to Working → Idle.
#[tokio::test]
#[ignore = "requires real Claude CLI and credentials"]
async fn claude_ask_user_question() {
    init_tracing();
    let repos_dir = tempfile::tempdir().unwrap();
    let eng = RuntimeEngine::new().with_repos_dir(Some(repos_dir.path().to_path_buf()));
    let mut sig = eng.subscribe_signals();
    let start = Instant::now();
    let mut collected = Vec::new();

    let dir = tempfile::tempdir().unwrap();
    std::process::Command::new("git")
        .args(["init", dir.path().to_str().unwrap()])
        .output()
        .unwrap();

    let id = AgentId::new("claude_askuser");
    eng.handle_command(Command::SpawnAgent {
        task_id: "1".into(),
        agent_id: id.clone(),
        adapter: "claude".into(),
        spawn: Box::new(spawn_config(dir.path())),
        mcp: McpConfig::default(),
        git: None,
        linked_repos: vec![],
        initial_prompt: Some(
            "When the user says 'go', use the AskUserQuestion tool to ask exactly 1 question \
             with 3 short options (one word each). Do not ask multiple questions. \
             Do not use any other tools."
                .into(),
        ),
        session_id: None,
        session_resume_policy: unc_runtime::types::SessionResumePolicy::Required,
        fork_from: None,
        project_slug: "unc".to_string(),
        files: Vec::new(),
    })
    .await
    .expect("spawn claude");

    // 1. Wait for Idle (startup complete)
    let idle = wait_for_signal(
        &mut sig,
        Duration::from_secs(20),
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
        panic!("timed out waiting for initial Idle");
    }
    eprintln!(
        "[{:.1}s] Idle (startup complete)",
        start.elapsed().as_secs_f64()
    );

    // 2. Send input to trigger AskUserQuestion
    eng.handle_command(Command::SendInput {
        agent_id: id.clone(),
        text: "go".into(),
        triggering_event_id: None,
        delivery_attempt_id: None,
        expected_execution_generation: 0,
        expected_spawn_incarnation_id: uuid::Uuid::nil(),
        review_head_sha: None,
    })
    .await
    .expect("send input");

    // 3. Wait for AskingUser state
    let asking = wait_for_signal(
        &mut sig,
        Duration::from_secs(30),
        |s| {
            matches!(
                s,
                Signal::AgentStateChanged {
                    new_state: AgentState::Working(Some(WorkingActivity::AskingUser(_))),
                    ..
                }
            )
        },
        &mut collected,
        start,
    )
    .await;
    if asking.is_none() {
        dump_signals(&collected);
        panic!(
            "timed out waiting for AskingUser state — AskUserQuestion dialog may not have appeared"
        );
    }

    // Extract questions for logging
    if let Some(Signal::AgentStateChanged {
        new_state: AgentState::Working(Some(WorkingActivity::AskingUser(ref questions))),
        ..
    }) = asking
    {
        eprintln!(
            "[{:.1}s] AskingUser detected — {} question(s):",
            start.elapsed().as_secs_f64(),
            questions.len()
        );
        for q in questions {
            eprintln!("  Q: {:?}", q.title);
            for o in &q.options {
                eprintln!(
                    "    {}. {} (free_text={})",
                    o.number, o.label, o.is_free_text
                );
            }
        }
    }

    // 4. Provide an answer: select option 1
    eng.handle_command(Command::ProvideAnswers {
        agent_id: id.clone(),
        expected_execution_generation: 0,
        expected_spawn_incarnation_id: uuid::Uuid::nil(),
        answers: vec![QuestionAnswer::SelectOption { option: 1 }],
    })
    .await
    .expect("provide answers");
    eprintln!(
        "[{:.1}s] ProvideAnswers sent (option 1)",
        start.elapsed().as_secs_f64()
    );

    // 5. Wait for Idle (response complete after answering)
    let idle2 = wait_for_signal(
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
    if idle2.is_none() {
        dump_signals(&collected);
        panic!("timed out waiting for Idle after ProvideAnswers");
    }
    eprintln!(
        "[{:.1}s] Idle (response after answering)",
        start.elapsed().as_secs_f64()
    );

    // 6. Stop
    eng.handle_command(Command::StopAgent {
        agent_id: id.clone(),
        reason: Some("test complete".into()),
        keep_worktree: false,
        expected_execution_generation: None,
        expected_spawn_incarnation_id: Some(uuid::Uuid::nil()),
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

/// AskUserQuestion with 3 questions: select option for Q1 and Q3, free text for Q2.
/// Verifies the agent receives and processes all answers including free-text input.
#[tokio::test]
#[ignore = "requires real Claude CLI and credentials"]
async fn claude_ask_user_three_questions_with_free_text() {
    init_tracing();
    let repos_dir = tempfile::tempdir().unwrap();
    let eng = RuntimeEngine::new().with_repos_dir(Some(repos_dir.path().to_path_buf()));
    let mut sig = eng.subscribe_signals();
    let start = Instant::now();
    let mut collected = Vec::new();

    let dir = tempfile::tempdir().unwrap();
    std::process::Command::new("git")
        .args(["init", dir.path().to_str().unwrap()])
        .output()
        .unwrap();

    let id = AgentId::new("claude_askuser3");
    eng.handle_command(Command::SpawnAgent {
        task_id: "1".into(),
        agent_id: id.clone(),
        adapter: "claude".into(),
        spawn: Box::new(spawn_config(dir.path())),
        mcp: McpConfig::default(),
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

    // 1. Wait for Idle, then send the prompt
    let idle = wait_for_signal(
        &mut sig,
        Duration::from_secs(20),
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
        panic!("timed out waiting for initial Idle");
    }

    eng.handle_command(Command::SendInput {
        agent_id: id.clone(),
        text: "Use the AskUserQuestion tool to ask exactly 3 questions. \
               Each question must have exactly 3 options (each option 3-6 words). \
               The questions should be: \
               1) 'Language' — which programming language to learn next, options: \
                  'Rust for systems programming', 'Haskell for type theory', 'Elixir for concurrency' \
               2) 'Project' — what kind of side project to build, options: \
                  'CLI tool for developers', 'Real-time multiplayer game', 'Personal finance tracker' \
               3) 'Environment' — preferred development setup, options: \
                  'Terminal with neovim', 'VS Code with extensions', 'JetBrains full IDE suite' \
               After the user answers, repeat back each answer verbatim in the format: \
               'Language=<answer>, Project=<answer>, Environment=<answer>'. Do not use any other tools."
            .into(),
        triggering_event_id: None, delivery_attempt_id: None, expected_execution_generation: 0, expected_spawn_incarnation_id: uuid::Uuid::nil(),
        review_head_sha: None,
    })
    .await
    .expect("send input");

    // 2. Wait for AskingUser state
    let asking = wait_for_signal(
        &mut sig,
        Duration::from_secs(30),
        |s| {
            matches!(
                s,
                Signal::AgentStateChanged {
                    new_state: AgentState::Working(Some(WorkingActivity::AskingUser(_))),
                    ..
                }
            )
        },
        &mut collected,
        start,
    )
    .await;
    if asking.is_none() {
        dump_signals(&collected);
        panic!("timed out waiting for AskingUser state");
    }

    let questions = match &asking {
        Some(Signal::AgentStateChanged {
            new_state: AgentState::Working(Some(WorkingActivity::AskingUser(qs))),
            ..
        }) => qs.clone(),
        _ => vec![],
    };
    eprintln!(
        "[{:.1}s] AskingUser detected — {} question(s):",
        start.elapsed().as_secs_f64(),
        questions.len()
    );
    for q in &questions {
        eprintln!("  Q: {:?}", q.title);
        for o in &q.options {
            eprintln!(
                "    {}. {} (free_text={})",
                o.number, o.label, o.is_free_text
            );
        }
    }

    // Wait for the full discovery signal (all 3 questions with options).
    // The supervisor auto-navigates tabs, so a second AskingUser signal
    // with 3 questions should follow the initial single-question one.
    let full_asking = if questions.len() < 3 {
        wait_for_signal(
            &mut sig,
            Duration::from_secs(10),
            |s| {
                matches!(
                    s,
                    Signal::AgentStateChanged {
                        new_state: AgentState::Working(Some(WorkingActivity::AskingUser(qs))),
                        ..
                    } if qs.len() == 3
                )
            },
            &mut collected,
            start,
        )
        .await
    } else {
        asking.clone()
    };
    let all_questions = match &full_asking {
        Some(Signal::AgentStateChanged {
            new_state: AgentState::Working(Some(WorkingActivity::AskingUser(qs))),
            ..
        }) => qs.clone(),
        _ => {
            dump_signals(&collected);
            panic!("timed out waiting for full AskingUser discovery (3 questions)");
        }
    };
    eprintln!(
        "[{:.1}s] Full AskingUser — {} question(s):",
        start.elapsed().as_secs_f64(),
        all_questions.len()
    );
    assert_eq!(
        all_questions.len(),
        3,
        "expected 3 questions after tab discovery"
    );
    for q in &all_questions {
        eprintln!("  Q: {:?} ({} options)", q.title, q.options.len());
        assert!(
            !q.options.is_empty(),
            "question '{}' must have options",
            q.title
        );
    }

    // 4. Provide all answers at once: option 1, free text, option 3.
    let free_text = "I want to build a distributed task queue with persistent storage and retry semantics.\n\
                      It should support priority-based scheduling, dead-letter queues for failed jobs,\n\
                      and a web dashboard showing throughput metrics and error rates per queue.";
    eng.handle_command(Command::ProvideAnswers {
        agent_id: id.clone(),
        expected_execution_generation: 0,
        expected_spawn_incarnation_id: uuid::Uuid::nil(),
        answers: vec![
            QuestionAnswer::SelectOption { option: 1 },
            QuestionAnswer::FreeText {
                text: free_text.into(),
            },
            QuestionAnswer::SelectOption { option: 3 },
        ],
    })
    .await
    .expect("provide answers");
    eprintln!(
        "[{:.1}s] ProvideAnswers sent (option 1, free text, option 3)",
        start.elapsed().as_secs_f64()
    );

    // 5. Wait for Idle
    let idle2 = wait_for_signal(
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
    if idle2.is_none() {
        dump_signals(&collected);
        panic!("timed out waiting for Idle after ProvideAnswers");
    }
    eprintln!(
        "[{:.1}s] Idle (response complete)",
        start.elapsed().as_secs_f64()
    );

    // 6. Verify the agent response mentions the free-text answer (flattened)
    let messages: Vec<String> = collected
        .iter()
        .filter_map(|(_, s)| match s {
            Signal::AgentMessage { text, .. } => Some(text.clone()),
            _ => None,
        })
        .collect();
    eprintln!("  AgentMessages: {messages:?}");
    assert!(
        messages
            .iter()
            .any(|m| m.to_lowercase().contains("distributed task queue")),
        "expected 'distributed task queue' (free-text answer) in agent messages, got: {messages:?}"
    );

    // 7. Stop
    eng.handle_command(Command::StopAgent {
        agent_id: id.clone(),
        reason: Some("test complete".into()),
        keep_worktree: false,
        expected_execution_generation: None,
        expected_spawn_incarnation_id: Some(uuid::Uuid::nil()),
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
        "[{:.1}s] AgentExited — claude_ask_user_three_questions passed",
        start.elapsed().as_secs_f64()
    );

    dump_signals(&collected);
}

/// Validate the ESC-only interrupt approach: the control plane sends the next
/// user message text to the PTY input field (via SendInput) while Claude is
/// mid-turn, then sends InterruptAgent. With ESC-only interrupt, the queued
/// message text is preserved and submitted as the next user turn once the
/// running turn is cancelled. With the old Ctrl-C + ESC approach the ESC
/// would have cleared the queued text, so BANANA would never appear.
///
/// Decision gate: if BANANA never appears the ESC-only interrupt is clearing
/// the queued text. Stop and report to the coordinator rather than switching
/// to Ctrl-C unilaterally.
#[tokio::test]
#[ignore = "requires real Claude CLI and credentials"]
async fn claude_interrupt_queues_next_message() {
    init_tracing();
    let repos_dir = tempfile::tempdir().unwrap();
    let eng = RuntimeEngine::new().with_repos_dir(Some(repos_dir.path().to_path_buf()));
    let mut sig = eng.subscribe_signals();
    let start = Instant::now();
    let mut collected = Vec::new();

    let dir = tempfile::tempdir().unwrap();
    std::process::Command::new("git")
        .args(["init", dir.path().to_str().unwrap()])
        .output()
        .unwrap();

    let id = AgentId::new("claude_interrupt_queue");
    eng.handle_command(Command::SpawnAgent {
        task_id: "1".into(),
        agent_id: id.clone(),
        adapter: "claude".into(),
        spawn: Box::new(spawn_config(dir.path())),
        mcp: McpConfig::default(),
        git: None,
        linked_repos: vec![],
        // System prompt: (a) count slowly with one number per line,
        // (b) when told "reply BANANA" respond with exactly the word BANANA.
        initial_prompt: Some(
            "You are a helpful assistant. When the user asks you to count, output each \
             number on its own line, pausing briefly between numbers. When the user says \
             'reply BANANA', respond with exactly one word: BANANA"
                .into(),
        ),
        session_id: None,
        session_resume_policy: unc_runtime::types::SessionResumePolicy::Required,
        fork_from: None,
        project_slug: "unc".to_string(),
        files: Vec::new(),
    })
    .await
    .expect("spawn claude");

    // 1. Wait for initial Idle (startup + dialog navigation).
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
        panic!("timed out waiting for initial Idle");
    }
    eprintln!(
        "[{:.1}s] Idle (startup complete)",
        start.elapsed().as_secs_f64()
    );

    // 2. Send a long-running prompt that produces many output lines.
    //    Counting to 50 gives ample time for the interrupt to arrive mid-turn.
    eng.handle_command(Command::SendInput {
        agent_id: id.clone(),
        text: "Count to 50, one number per line.".into(),
        triggering_event_id: None,
        delivery_attempt_id: None,
        expected_execution_generation: 0,
        expected_spawn_incarnation_id: uuid::Uuid::nil(),
        review_head_sha: None,
    })
    .await
    .expect("send count input");

    // 3. Wait for Working state (Claude is now generating output).
    let working = wait_for_signal(
        &mut sig,
        Duration::from_secs(15),
        |s| {
            matches!(
                s,
                Signal::AgentStateChanged {
                    new_state: AgentState::Working(_),
                    ..
                }
            )
        },
        &mut collected,
        start,
    )
    .await;
    if working.is_none() {
        dump_signals(&collected);
        panic!("timed out waiting for Working state after count prompt");
    }
    eprintln!("[{:.1}s] Working (counting)", start.elapsed().as_secs_f64());

    // 4. While Working: write the queued message text into the PTY input field.
    //    Claude's TUI accepts keystrokes into its input area while the assistant
    //    is generating. The text sits there until submitted.
    eng.handle_command(Command::SendInput {
        agent_id: id.clone(),
        text: "reply BANANA".into(),
        triggering_event_id: None,
        delivery_attempt_id: None,
        expected_execution_generation: 0,
        expected_spawn_incarnation_id: uuid::Uuid::nil(),
        review_head_sha: None,
    })
    .await
    .expect("send queued BANANA message while working");
    eprintln!(
        "[{:.1}s] SendInput('reply BANANA') sent while Working",
        start.elapsed().as_secs_f64()
    );

    // Small pause to let the keystrokes land in the input buffer before the
    // interrupt fires. This is not about timing correctness (the mpsc channel
    // guarantees order) but about giving the PTY driver a moment to flush the
    // input bytes into Claude's stdin before the ESC arrives.
    tokio::time::sleep(Duration::from_millis(200)).await;

    // 5. Interrupt: ESC-only (see claude adapter interrupt_method). This
    //    cancels the running turn WITHOUT clearing the input field. The queued
    //    "reply BANANA" text is preserved and will be submitted by the runtime
    //    once Claude returns to idle (the supervisor polls with \r).
    eng.handle_command(Command::InterruptAgent {
        agent_id: id.clone(),
        expected_execution_generation: None,
        expected_spawn_incarnation_id: None,
        expected_turn_epoch: None,
    })
    .await
    .expect("interrupt");
    eprintln!(
        "[{:.1}s] InterruptAgent (ESC-only) sent",
        start.elapsed().as_secs_f64()
    );

    // 6. Wait for BANANA in the agent's reply.
    //
    //    Empirical note: when ESC-only interrupt works correctly, BANANA is
    //    processed as part of the interrupted counting session — the "reply
    //    BANANA\r" was already in Claude's input buffer when ESC arrived, so
    //    Claude processed it immediately. After an interrupt Claude may not
    //    write a final AgentMessage for the reply, so accept BANANA in either
    //    the message or the screen's `Responding` preview. It may appear before or during the
    //    Working→Idle transition, so we wait for it directly rather than for a
    //    specific Working→Idle sequence.
    //
    //    DECISION GATE: if BANANA never appears here, the ESC-only interrupt
    //    cleared the queued text. Report to coordinator; do not switch to
    //    Ctrl-C unilaterally.
    let banana_msg = wait_for_signal(
        &mut sig,
        Duration::from_secs(30),
        |s| {
            matches!(
                s,
                Signal::AgentMessage { text: t, .. }
                    | Signal::AgentStateChanged {
                        new_state: AgentState::Working(Some(WorkingActivity::Responding(t))),
                        ..
                    }
                    if t.to_uppercase().contains("BANANA")
            )
        },
        &mut collected,
        start,
    )
    .await;
    if banana_msg.is_none() {
        dump_signals(&collected);
        panic!(
            "DECISION GATE: BANANA not found — queued message was not processed. \
             The ESC-only interrupt may be clearing the input field. \
             Report to coordinator before switching interrupt method."
        );
    }
    eprintln!(
        "[{:.1}s] AgentMessage with BANANA received — ESC interrupt preserved queued text",
        start.elapsed().as_secs_f64()
    );

    // 7. Wait for the final Idle before stopping.
    let idle2 = wait_for_signal(
        &mut sig,
        Duration::from_secs(15),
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
    if idle2.is_none() {
        dump_signals(&collected);
        panic!("timed out waiting for Idle after BANANA response");
    }
    eprintln!(
        "[{:.1}s] Idle (session complete)",
        start.elapsed().as_secs_f64()
    );

    // 8. Stop
    eng.handle_command(Command::StopAgent {
        agent_id: id.clone(),
        reason: Some("test complete".into()),
        keep_worktree: false,
        expected_execution_generation: None,
        expected_spawn_incarnation_id: Some(uuid::Uuid::nil()),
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

/// Input sent while a tool runs waits in Claude's native queue. An interrupt
/// of that turn must not lose it: the input still gets its reply, reported
/// delivered exactly once.
#[tokio::test]
#[ignore = "requires real Claude CLI and credentials"]
async fn claude_input_queued_mid_tool_survives_interrupt() {
    init_tracing();
    let repos_dir = tempfile::tempdir().unwrap();
    let eng = RuntimeEngine::new().with_repos_dir(Some(repos_dir.path().to_path_buf()));
    let mut sig = eng.subscribe_signals();
    let start = Instant::now();
    let mut collected = Vec::new();

    let dir = tempfile::tempdir().unwrap();
    std::process::Command::new("git")
        .args(["init", dir.path().to_str().unwrap()])
        .output()
        .unwrap();

    let id = AgentId::new("claude_mid_tool_interrupt");
    eng.handle_command(Command::SpawnAgent {
        task_id: "1".into(),
        agent_id: id.clone(),
        adapter: "claude".into(),
        spawn: Box::new(spawn_config(dir.path())),
        mcp: McpConfig::default(),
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
    let idle = |s: &Signal| {
        matches!(
            s,
            Signal::AgentStateChanged {
                new_state: AgentState::Idle,
                ..
            }
        )
    };
    if wait_for_signal(
        &mut sig,
        Duration::from_secs(30),
        idle,
        &mut collected,
        start,
    )
    .await
    .is_none()
    {
        dump_signals(&collected);
        panic!("timed out waiting for initial Idle");
    }

    let send = |text: &str, tag: Option<&str>| Command::SendInput {
        agent_id: id.clone(),
        text: text.into(),
        triggering_event_id: tag.map(|tag| format!("{tag}-event")),
        delivery_attempt_id: tag.map(str::to_string),
        expected_execution_generation: 0,
        expected_spawn_incarnation_id: uuid::Uuid::nil(),
        review_head_sha: None,
    };
    eng.handle_command(send(
        "Use the Bash tool to run `python3 -c 'import time; time.sleep(60)'` in the foreground, then reply with the single word DONE.",
        None,
    ))
    .await
    .expect("send tool prompt");
    let in_tool = wait_for_signal(
        &mut sig,
        Duration::from_secs(60),
        |s| {
            matches!(
                s,
                Signal::AgentStateChanged {
                    new_state: AgentState::Working(Some(WorkingActivity::ToolCall(_))),
                    ..
                }
            )
        },
        &mut collected,
        start,
    )
    .await;
    if in_tool.is_none() {
        dump_signals(&collected);
        panic!("timed out waiting for the Bash tool to start");
    }

    eng.handle_command(send(
        "Stop what you are doing and reply with exactly one word: BANANA",
        Some("banana"),
    ))
    .await
    .expect("send queued input");
    // Let the runtime submit it into the native queue before the interrupt.
    tokio::time::sleep(Duration::from_secs(3)).await;
    eng.handle_command(Command::InterruptAgent {
        agent_id: id.clone(),
        expected_execution_generation: None,
        expected_spawn_incarnation_id: None,
        expected_turn_epoch: None,
    })
    .await
    .expect("interrupt");

    let banana = wait_for_signal(
        &mut sig,
        Duration::from_secs(90),
        |s| {
            matches!(
                s,
                Signal::AgentMessage { text: t, .. }
                    | Signal::AgentStateChanged {
                        new_state: AgentState::Working(Some(WorkingActivity::Responding(t))),
                        ..
                    }
                    if t.to_uppercase().contains("BANANA")
            )
        },
        &mut collected,
        start,
    )
    .await;
    if banana.is_none() {
        dump_signals(&collected);
        panic!("the input queued before the interrupt was never answered");
    }
    // The reply's turn ends in Idle, not a turn stranded by the interrupted one.
    if wait_for_signal(
        &mut sig,
        Duration::from_secs(60),
        idle,
        &mut collected,
        start,
    )
    .await
    .is_none()
    {
        dump_signals(&collected);
        panic!("the reply's turn never settled to Idle");
    }
    let receipts = collected
        .iter()
        .filter(|(_, s)| {
            matches!(s, Signal::InputSent { triggering_event_id: Some(event), .. } if event == "banana-event")
        })
        .count();
    let started = collected.iter().any(|(_, s)| {
        matches!(s, Signal::AgentStateChanged { started_delivery_id: Some(d), .. } if d == "banana")
    });
    if receipts != 1 || !started {
        dump_signals(&collected);
    }
    assert_eq!(receipts, 1, "the queued input is reported delivered once");
    assert!(started, "the queued input's delivery resolves");

    eng.handle_command(Command::StopAgent {
        agent_id: id.clone(),
        reason: Some("test complete".into()),
        keep_worktree: false,
        expected_execution_generation: None,
        expected_spawn_incarnation_id: Some(uuid::Uuid::nil()),
    })
    .await
    .expect("stop");
}

/// Validate the idle-case interrupt hardening (`resubmit_input_after_interrupt`).
///
/// When the agent is IDLE, `SendInput` submits the message and Claude *starts
/// running it*. A following ESC (`InterruptAgent`) cancels that just-started
/// turn and restores the message text to the input field, unsent — the reported
/// "the message enters the prompt but never sends" bug. With the fix, after the
/// ESC the supervisor re-checks the input field (`confirm_enter_submitted`) and
/// presses `\r` to resubmit the bounced-back message, so it still runs.
///
/// Decision gate: if BANANA never appears the idle-interrupt swallowed the
/// message — the post-ESC resubmit is not firing (or ESC is clearing the field
/// instead of restoring it).
#[tokio::test]
#[ignore = "requires real Claude CLI and credentials"]
async fn claude_interrupt_resubmits_when_idle() {
    init_tracing();
    let repos_dir = tempfile::tempdir().unwrap();
    let eng = RuntimeEngine::new().with_repos_dir(Some(repos_dir.path().to_path_buf()));
    let mut sig = eng.subscribe_signals();
    let start = Instant::now();
    let mut collected = Vec::new();

    let dir = tempfile::tempdir().unwrap();
    std::process::Command::new("git")
        .args(["init", dir.path().to_str().unwrap()])
        .output()
        .unwrap();

    let id = AgentId::new("claude_interrupt_idle");
    eng.handle_command(Command::SpawnAgent {
        task_id: "1".into(),
        agent_id: id.clone(),
        adapter: "claude".into(),
        spawn: Box::new(spawn_config(dir.path())),
        mcp: McpConfig::default(),
        git: None,
        linked_repos: vec![],
        initial_prompt: Some(
            "You are a helpful assistant. When asked to reply BANANA, respond with \
             exactly one word: BANANA"
                .into(),
        ),
        session_id: None,
        session_resume_policy: unc_runtime::types::SessionResumePolicy::Required,
        fork_from: None,
        project_slug: "unc".to_string(),
        files: Vec::new(),
    })
    .await
    .expect("spawn claude");

    // 1. Wait for initial Idle (startup + dialog navigation).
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
        panic!("timed out waiting for initial Idle");
    }
    eprintln!(
        "[{:.1}s] Idle (startup complete)",
        start.elapsed().as_secs_f64()
    );

    // 2. While IDLE, submit a message. SendInput appends `\r`, so Claude begins
    //    processing it immediately (it becomes the running turn — NOT a queued
    //    message). The interrupt below then cancels this turn.
    eng.handle_command(Command::SendInput {
        agent_id: id.clone(),
        text: "reply BANANA".into(),
        triggering_event_id: None,
        delivery_attempt_id: None,
        expected_execution_generation: 0,
        expected_spawn_incarnation_id: uuid::Uuid::nil(),
        review_head_sha: None,
    })
    .await
    .expect("send idle message");
    eprintln!(
        "[{:.1}s] SendInput sent while Idle (becomes the running turn)",
        start.elapsed().as_secs_f64()
    );

    // 3. Wait until Claude is actually Working on it.
    let working = wait_for_signal(
        &mut sig,
        Duration::from_secs(15),
        |s| {
            matches!(
                s,
                Signal::AgentStateChanged {
                    new_state: AgentState::Working(_),
                    ..
                }
            )
        },
        &mut collected,
        start,
    )
    .await;
    if working.is_none() {
        dump_signals(&collected);
        panic!("timed out waiting for Working after idle SendInput");
    }
    eprintln!(
        "[{:.1}s] Working (running the idle-submitted message)",
        start.elapsed().as_secs_f64()
    );

    // 4. Interrupt mid-turn. ESC cancels the running turn; because the message
    //    was NOT queued, Claude restores its text to the input field, unsent.
    //    The supervisor's post-ESC re-check then presses `\r` to resubmit it.
    eng.handle_command(Command::InterruptAgent {
        agent_id: id.clone(),
        expected_execution_generation: None,
        expected_spawn_incarnation_id: None,
        expected_turn_epoch: None,
    })
    .await
    .expect("interrupt");
    eprintln!(
        "[{:.1}s] InterruptAgent (ESC-only) sent",
        start.elapsed().as_secs_f64()
    );

    // 5. The resubmitted message runs and produces BANANA. Its appearance proves
    //    the idle-interrupt did not swallow it. After an interrupt+resubmit Claude
    //    may not write a final AgentMessage for the reply, so accept BANANA in
    //    either the message or the screen's `Responding` preview.
    let banana_msg = wait_for_signal(
        &mut sig,
        Duration::from_secs(60),
        |s| {
            matches!(
                s,
                Signal::AgentMessage { text: t, .. }
                    | Signal::AgentStateChanged {
                        new_state: AgentState::Working(Some(WorkingActivity::Responding(t))),
                        ..
                    }
                    if t.to_uppercase().contains("BANANA")
            )
        },
        &mut collected,
        start,
    )
    .await;
    if banana_msg.is_none() {
        dump_signals(&collected);
        panic!(
            "DECISION GATE: BANANA not found — idle-interrupt swallowed the message. \
             The post-ESC resubmit (resubmit_input_after_interrupt) is not firing."
        );
    }
    eprintln!(
        "[{:.1}s] AgentMessage with BANANA received — idle-interrupt resubmit worked",
        start.elapsed().as_secs_f64()
    );

    // 6. Stop.
    eng.handle_command(Command::StopAgent {
        agent_id: id.clone(),
        reason: Some("test complete".into()),
        keep_worktree: false,
        expected_execution_generation: None,
        expected_spawn_incarnation_id: Some(uuid::Uuid::nil()),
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
        "[{:.1}s] AgentExited — idle-interrupt test passed",
        start.elapsed().as_secs_f64()
    );

    dump_signals(&collected);
}

/// A signed-out Claude (fresh `CLAUDE_CONFIG_DIR`, no credentials) shows the
/// `/usage` panel without quota. The empty probe reports `access_missing` in
/// under 8s, and Claude exits on Esc and the double Ctrl-C.
///
/// Needs the real `claude` binary but no credentials, and no Anthropic
/// credentials in the environment.
#[tokio::test]
#[ignore = "requires real Claude CLI"]
async fn claude_usage_probe_signed_out_ends_promptly() {
    init_tracing();
    let dir = tempfile::tempdir().unwrap();
    std::process::Command::new("git")
        .args(["init", dir.path().to_str().unwrap()])
        .output()
        .unwrap();
    let config_dir = tempfile::tempdir().unwrap();
    let env = unc_runtime::kbs::SecretMap::from([(
        "CLAUDE_CONFIG_DIR".to_string(),
        config_dir.path().display().to_string().into(),
    )]);

    let start = Instant::now();
    let outcome = unc_runtime::adapter::claude_usage_probe::run_probe_with_env(dir.path(), &env)
        .await
        .expect("probe runs");
    let elapsed = start.elapsed();

    let diagnostic = outcome.empty_diagnostic();
    assert!(outcome.parsed.is_empty(), "{diagnostic}");
    assert!(diagnostic.contains("(SignedOut,"), "{diagnostic}");
    assert!(diagnostic.contains("teardown=exited"), "{diagnostic}");
    assert_eq!(
        outcome.failure_cause(),
        unc_runtime::types::RuntimeFailureCause::AccessMissing
    );
    assert!(
        elapsed < Duration::from_secs(8),
        "{elapsed:?}: {diagnostic}"
    );
}

/// A freshly provisioned runtime: `CLAUDE_CONFIG_DIR` is empty and Claude has
/// never been logged in. Claude's first-run screens (theme picker, login
/// method, security notes), the workspace-trust menu and the Bypass
/// Permissions warning must not appear, so the spawn reaches an idle prompt on
/// its own. The missing login then surfaces as `Errored(AuthFailure)` on the
/// first message instead of a silent startup stall.
///
/// Needs the real `claude` binary but no credentials, and no Anthropic
/// credentials in the environment.
#[tokio::test]
#[ignore = "requires real Claude CLI"]
async fn claude_unauthenticated_fresh_config_surfaces_auth_failure() {
    init_tracing();
    let repos_dir = tempfile::tempdir().unwrap();
    let eng = RuntimeEngine::new().with_repos_dir(Some(repos_dir.path().to_path_buf()));
    let mut sig = eng.subscribe_signals();
    let start = Instant::now();
    let mut collected = Vec::new();

    let dir = tempfile::tempdir().unwrap();
    std::process::Command::new("git")
        .args(["init", dir.path().to_str().unwrap()])
        .output()
        .unwrap();
    let config_dir = tempfile::tempdir().unwrap();
    // A runtime reads Claude's session logs from its own `CLAUDE_CONFIG_DIR`,
    // as a provisioned runtime pod does. Without it the session-log `Start`
    // that confirms the prompt late is never seen.
    std::env::set_var("CLAUDE_CONFIG_DIR", config_dir.path());

    let mut spawn = spawn_config(dir.path());
    spawn.env.insert(
        "CLAUDE_CONFIG_DIR".to_string(),
        config_dir.path().display().to_string().into(),
    );

    let id = AgentId::new("claude_unauthenticated");
    eng.handle_command(Command::SpawnAgent {
        task_id: "1".into(),
        agent_id: id.clone(),
        adapter: "claude".into(),
        spawn: Box::new(spawn),
        mcp: McpConfig::default(),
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

    // No handler answers the theme picker or the Bypass Permissions warning,
    // so reaching Idle proves neither was shown.
    let idle = wait_for_signal(
        &mut sig,
        Duration::from_secs(20),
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
        panic!("timed out waiting for Idle — a first-run dialog is still blocking startup");
    }
    eprintln!("[{:.1}s] Idle", start.elapsed().as_secs_f64());

    let config: serde_json::Value = serde_json::from_slice(
        &std::fs::read(config_dir.path().join(".claude.json")).expect("global config seeded"),
    )
    .unwrap();
    assert_eq!(config["hasCompletedOnboarding"], serde_json::json!(true));
    // The engine runs a repo-less agent in its own scratch workspace, so look
    // the workspace up rather than assume `dir`.
    let projects = config["projects"].as_object().expect("projects map");
    assert_eq!(
        projects.len(),
        1,
        "exactly the spawn workspace: {projects:?}"
    );
    let (workspace, entry) = projects.iter().next().unwrap();
    assert_eq!(
        entry["hasTrustDialogAccepted"],
        serde_json::json!(true),
        "workspace {workspace} must be trusted"
    );

    // Tagged like an outbox delivery: the session log's `Start` for this prompt
    // lands after the auth error it caused and must settle on the error.
    eng.handle_command(Command::SendInput {
        agent_id: id.clone(),
        text: "hi".into(),
        triggering_event_id: None,
        delivery_attempt_id: Some("unauthenticated-delivery".into()),
        expected_execution_generation: 0,
        expected_spawn_incarnation_id: uuid::Uuid::nil(),
        review_head_sha: None,
    })
    .await
    .expect("send input");

    let errored = wait_for_signal(
        &mut sig,
        Duration::from_secs(30),
        |s| {
            matches!(
                s,
                Signal::AgentStateChanged {
                    new_state: AgentState::Errored(_),
                    ..
                }
            )
        },
        &mut collected,
        start,
    )
    .await;
    match errored {
        Some(Signal::AgentStateChanged {
            new_state: AgentState::Errored(error),
            ..
        }) => {
            assert_eq!(
                error.kind,
                unc_runtime::types::AgentErrorKind::AuthFailure,
                "not-logged-in must surface as AuthFailure, got {error:?}"
            );
            eprintln!(
                "[{:.1}s] Errored(AuthFailure): {:?}",
                start.elapsed().as_secs_f64(),
                error.message
            );
        }
        _ => {
            dump_signals(&collected);
            panic!("timed out waiting for Errored(AuthFailure)");
        }
    }

    // The prompt that caused the error is confirmed afterwards (session-log
    // `Start`). That confirmation answers the error, it is not a recovery: the
    // agent must stay errored, the tagged delivery must still settle, and no
    // Working may follow.
    let errored_at = collected.len();
    let _ = wait_for_signal(
        &mut sig,
        Duration::from_secs(20),
        |_| false,
        &mut collected,
        start,
    )
    .await;
    let after: Vec<_> = collected[errored_at..].iter().map(|(_, s)| s).collect();
    if after.iter().any(|s| {
        matches!(
            s,
            Signal::AgentStateChanged {
                new_state: AgentState::Working(_),
                ..
            }
        )
    }) {
        dump_signals(&collected);
        panic!("a Working frame followed the auth failure");
    }
    let settled = collected.iter().any(|(_, s)| {
        matches!(
            s,
            Signal::AgentStateChanged {
                new_state: AgentState::Errored(error),
                started_delivery_id: Some(id),
                ..
            } if id == "unauthenticated-delivery"
                && error.kind == unc_runtime::types::AgentErrorKind::AuthFailure
        )
    });
    if !settled {
        dump_signals(&collected);
        panic!("the tagged delivery never settled on an auth-failure frame");
    }

    eng.handle_command(Command::StopAgent {
        agent_id: id.clone(),
        reason: Some("test complete".into()),
        keep_worktree: false,
        expected_execution_generation: None,
        expected_spawn_incarnation_id: Some(uuid::Uuid::nil()),
    })
    .await
    .expect("stop");
}
