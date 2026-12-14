use std::time::Duration;

use unc_runtime::adapter::{Adapter, MockAdapter};
use unc_runtime::engine::RuntimeEngine;
use unc_runtime::types::{AgentId, AgentState, Command, McpConfig, Signal, SpawnConfig};

#[tokio::test]
async fn mock_spawn_state_transitions() {
    let dir = tempfile::tempdir().unwrap();
    let eng = RuntimeEngine::new().with_repos_dir(Some(dir.path().to_path_buf()));
    let mut sig = eng.subscribe_signals();
    eng.handle_command(Command::SpawnAgent {
        task_id: "1".into(),
        agent_id: AgentId::new("m1"),
        adapter: "mock".into(),
        spawn: Box::new(SpawnConfig {
            working_dir: dir.path().to_path_buf(),
            inactivity_idle_secs: 3600,
            ..Default::default()
        }),
        mcp: McpConfig::default(),
        git: None,
        linked_repos: vec![],
        initial_prompt: Some("ping".into()),
        session_id: None,
        session_resume_policy: unc_runtime::types::SessionResumePolicy::Required,
        fork_from: None,
        project_slug: "unc".to_string(),
        files: Vec::new(),
    })
    .await
    .expect("spawn");

    let mut saw_spawn = false;
    let mut saw_working = false;
    let mut saw_idle = false;

    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while tokio::time::Instant::now() < deadline {
        match tokio::time::timeout(Duration::from_millis(200), sig.recv()).await {
            Ok(Ok(Signal::AgentSpawned { .. })) => saw_spawn = true,
            Ok(Ok(Signal::AgentStateChanged { new_state, .. })) => {
                if matches!(new_state, AgentState::Working(_)) {
                    saw_working = true;
                }
                if matches!(new_state, AgentState::Idle) {
                    saw_idle = true;
                }
            }
            Ok(Ok(_)) => {}
            Ok(Err(_)) => break,
            Err(_) => {}
        }
        if saw_spawn && saw_working && saw_idle {
            break;
        }
    }

    assert!(saw_spawn, "expected AgentSpawned");
    assert!(saw_working, "expected Working");
    assert!(saw_idle, "expected Idle after prompt");

    eng.handle_command(Command::StopAgent {
        agent_id: AgentId::new("m1"),
        reason: None,
        keep_worktree: false,
        expected_execution_generation: None,
        expected_spawn_incarnation_id: None,
    })
    .await
    .ok();
}

#[test]
fn mock_adapter_script_has_prompt() {
    let m = MockAdapter;
    assert!(m
        .prompt_patterns()
        .iter()
        .any(|p| p.line_substring.contains("ready")));
}

/// A mock agent whose PTY or stdin closes must exit, not spin on a failing
/// `read`: an orphaned spinner outlives its test and starves the CI runner.
#[test]
fn mock_adapter_script_exits_on_eof() {
    use std::io::{Read, Write};
    use std::process::{Command as Process, Stdio};

    let scratch = tempfile::tempdir().unwrap();
    let (program, args) = MockAdapter.build_command(&SpawnConfig::default(), scratch.path(), None);
    let mut child = Process::new(program)
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .expect("spawn mock script");
    let mut stdin = child.stdin.take().unwrap();
    stdin.write_all(b"one\ntwo").unwrap();
    drop(stdin);

    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    let status = loop {
        if let Some(status) = child.try_wait().unwrap() {
            break status;
        }
        if std::time::Instant::now() >= deadline {
            child.kill().ok();
            panic!("mock script kept running after stdin EOF");
        }
        std::thread::sleep(Duration::from_millis(20));
    };
    assert!(status.success(), "mock script exited with {status}");
    let mut stdout = String::new();
    child
        .stdout
        .take()
        .unwrap()
        .read_to_string(&mut stdout)
        .unwrap();
    assert!(stdout.contains("working: one"), "stdout: {stdout}");
    assert!(
        stdout.contains("working: two"),
        "a final unterminated line must still run: {stdout}"
    );
}
