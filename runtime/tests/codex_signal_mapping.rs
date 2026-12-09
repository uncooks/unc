//! Live signal-mapping test for the Codex adapter.
//!
//! Drives a prompt that provably triggers a shell tool call and asserts the
//! emitted `Signal` sequence covers Working(ToolCall) → AgentResponseDelta →
//! AgentMessage → TokenUsage → Idle.
//!
//! ```sh
//! CODEX_LIVE=1 cargo test --manifest-path runtime/Cargo.toml \
//!     --test codex_signal_mapping -- --ignored
//! ```
//!
//! Prerequisite: `codex` on PATH, logged-in account, the model must be
//! permitted to execute shell commands (`approvalPolicy: "never"` is set by
//! the adapter, but the model itself must choose to call the tool — Codex
//! gpt-5-codex does this for simple shell prompts).

#[path = "support/codex_live.rs"]
mod codex_live;
#[allow(dead_code)]
#[path = "support/execution_identity.rs"]
mod execution_identity;

use std::time::Duration;

use codex_live::{codex_model, live_enabled, CodexHome, LiveEngine};
use execution_identity::ExecutionIdentity;
use unc_runtime::types::{
    AgentId, AgentState, Command, McpConfig, Signal, SpawnConfig, WorkingActivity,
};

async fn collect_until<F>(
    rx: &mut tokio::sync::broadcast::Receiver<Signal>,
    deadline: Duration,
    mut done: F,
) -> Vec<Signal>
where
    F: FnMut(&[Signal]) -> bool,
{
    let stop = tokio::time::Instant::now() + deadline;
    let mut out: Vec<Signal> = Vec::new();
    while tokio::time::Instant::now() < stop {
        match tokio::time::timeout(Duration::from_millis(300), rx.recv()).await {
            Ok(Ok(sig)) => {
                out.push(sig);
                if done(&out) {
                    return out;
                }
            }
            Ok(Err(_)) => return out,
            Err(_) => {}
        }
    }
    out
}

#[tokio::test]
#[ignore]
async fn tool_call_emits_full_signal_chain() {
    if !live_enabled() {
        eprintln!("skip: CODEX_LIVE!=1");
        return;
    }
    let home = CodexHome::isolated().await;
    let eng = LiveEngine::new(home.path()).await;
    let identity = ExecutionIdentity::new();
    let mut rx = eng.subscribe_signals();

    eng.handle_command(Command::SpawnAgent {
        task_id: "1".into(),
        agent_id: AgentId::new("codex-sig-1"),
        adapter: "codex".into(),
        spawn: Box::new(SpawnConfig {
            model: codex_model(),
            execution_generation: Some(identity.generation),
            spawn_incarnation_id: Some(identity.incarnation_id),
            working_dir: "/tmp".into(),
            inactivity_idle_secs: 3600,
            ..Default::default()
        }),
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
    .expect("spawn codex");

    // Wait until Idle before sending the prompt.
    let _ = collect_until(&mut rx, Duration::from_secs(60), |s| {
        s.iter().any(|sig| {
            matches!(
                sig,
                Signal::AgentStateChanged {
                    new_state: AgentState::Idle,
                    ..
                }
            )
        })
    })
    .await;

    eng.handle_command(Command::SendInput {
        agent_id: AgentId::new("codex-sig-1"),
        text: "Run `echo hello-from-codex` in the shell and tell me the exact output.".into(),
        triggering_event_id: None,
        delivery_attempt_id: None,
        expected_execution_generation: identity.generation,
        expected_spawn_incarnation_id: identity.incarnation_id,
        review_head_sha: None,
    })
    .await
    .expect("send input");

    // Collect everything until we see the full chain.
    let snap = collect_until(&mut rx, Duration::from_secs(120), |s| {
        let saw_tool_working = s.iter().any(|sig| {
            matches!(
                sig,
                Signal::AgentStateChanged {
                    new_state: AgentState::Working(Some(WorkingActivity::ToolCall(_))),
                    ..
                }
            )
        });
        let saw_delta = s
            .iter()
            .any(|sig| matches!(sig, Signal::AgentResponseDelta { .. }));
        let saw_message = s
            .iter()
            .any(|sig| matches!(sig, Signal::AgentMessage { .. }));
        let saw_usage = s.iter().any(|sig| matches!(sig, Signal::TokenUsage { .. }));
        let saw_idle_again = s
            .iter()
            .filter(|sig| {
                matches!(
                    sig,
                    Signal::AgentStateChanged {
                        new_state: AgentState::Idle,
                        ..
                    }
                )
            })
            .count()
            >= 1;
        saw_tool_working && saw_delta && saw_message && saw_usage && saw_idle_again
    })
    .await;

    let working_tool: Vec<_> = snap
        .iter()
        .filter_map(|s| match s {
            Signal::AgentStateChanged {
                new_state: AgentState::Working(Some(WorkingActivity::ToolCall(t))),
                ..
            } => Some(t.clone()),
            _ => None,
        })
        .collect();
    assert!(
        !working_tool.is_empty(),
        "expected at least one Working(ToolCall(_)) signal; got {snap:#?}"
    );

    let usage = snap
        .iter()
        .find_map(|s| match s {
            Signal::TokenUsage { usage, .. } => Some(usage.clone()),
            _ => None,
        })
        .expect("no TokenUsage signal emitted");
    assert!(
        usage.input_tokens > 0 && usage.output_tokens > 0,
        "TokenUsage totals must be non-zero; got {usage:?}"
    );

    eng.handle_command(Command::StopAgent {
        agent_id: AgentId::new("codex-sig-1"),
        reason: None,
        keep_worktree: false,
        expected_execution_generation: Some(identity.generation),
        expected_spawn_incarnation_id: Some(identity.incarnation_id),
    })
    .await
    .ok();
}
