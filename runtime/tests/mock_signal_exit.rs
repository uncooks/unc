//! An agent CLI killed by a signal must report WHICH signal.
//!
//! Regression cover for a production incident: the guest's boot-time RLIMIT_NPROC (sized for
//! kata's 512 MiB boot memory, never recomputed after the tier is hotplugged on) was exhausted,
//! agent processes died, and every one of them reported
//! `AgentExited { exit_code: None, signal: None, exit_reason: Error }` — because the supervisor
//! reduced the reaped `ExitStatus` to `.code()`, which is always `None` for a signal death, and
//! then hardcoded `signal: None`. The field, the wire format, the zod validator and the UI were
//! all already in place; only the producer was blank, so the failure was indistinguishable from
//! any other unexplained exit.

use std::time::Duration;

use unc_runtime::engine::RuntimeEngine;
use unc_runtime::types::{AgentId, Command, ExitReason, McpConfig, Signal, SpawnConfig};

/// Drive a mock agent to the point where it has a live pid, then kill it from the outside the
/// way the incident did — with prejudice, giving it no chance to write anything to the PTY.
async fn spawn_and_kill_with(
    sig_name: &str,
    agent: &str,
) -> (Option<i32>, Option<String>, ExitReason) {
    // Held for the whole test: dropping it would delete the agent's working dir underneath it.
    let dir = tempfile::tempdir().unwrap();
    let eng = RuntimeEngine::new().with_repos_dir(Some(dir.path().to_path_buf()));
    let mut signals = eng.subscribe_signals();
    let id = AgentId::new(agent);

    eng.handle_command(Command::SpawnAgent {
        task_id: "1".into(),
        agent_id: id.clone(),
        adapter: "mock".into(),
        spawn: Box::new(SpawnConfig {
            working_dir: dir.path().to_path_buf(),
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
    .expect("spawn");

    let mut pid = 0u32;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    while tokio::time::Instant::now() < deadline && pid == 0 {
        if let Ok(Ok(Signal::AgentSpawned {
            agent_id, pid: p, ..
        })) = tokio::time::timeout(Duration::from_millis(200), signals.recv()).await
        {
            if agent_id == id {
                pid = p;
            }
        }
    }
    assert_ne!(pid, 0, "expected AgentSpawned to carry a pid");

    nix::sys::signal::kill(
        nix::unistd::Pid::from_raw(pid as i32),
        sig_name.parse::<nix::sys::signal::Signal>().unwrap(),
    )
    .expect("kill the agent CLI");

    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    while tokio::time::Instant::now() < deadline {
        if let Ok(Ok(Signal::AgentExited {
            agent_id,
            exit_code,
            signal,
            exit_reason,
            ..
        })) = tokio::time::timeout(Duration::from_millis(200), signals.recv()).await
        {
            if agent_id == id {
                return (exit_code, signal, exit_reason);
            }
        }
    }
    panic!("no AgentExited within 10s of killing the agent");
}

#[tokio::test]
async fn sigkilled_agent_reports_the_signal() {
    let (code, signal, reason) = spawn_and_kill_with("SIGKILL", "sigkill1").await;

    assert_eq!(
        signal.as_deref(),
        Some("SIGKILL"),
        "the signal is the ONLY evidence a killed agent leaves; exit_code is always None here"
    );
    assert_eq!(code, None, "a signal death carries no exit code");
    assert_eq!(reason, ExitReason::Error);
}

/// SIGABRT is what a CLI that cannot spawn a thread does to itself, and SIGKILL is what an
/// external reaper does to it. Collapsing both to "no exit code" is what cost a VM autopsy.
#[tokio::test]
async fn abort_is_distinguishable_from_kill() {
    let (_, signal, reason) = spawn_and_kill_with("SIGABRT", "sigabrt1").await;

    assert_eq!(signal.as_deref(), Some("SIGABRT"));
    assert_eq!(reason, ExitReason::Error);
}
