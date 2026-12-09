#![allow(dead_code)]

use std::path::{Path, PathBuf};
use std::process::Command as ProcessCommand;
use std::time::Duration;

use unc_runtime::{
    wire::ControlPlaneMessage, AgentId, AgentState, Command, CommandTokenPrefix, GuardrailPolicy,
    McpConfig, RuntimeEngine, Signal, SpawnConfig,
};

use crate::execution_identity::ExecutionIdentity;

/// Mandatory live-test preflight. Missing CLIs are failures, never successful
/// skips, so an explicitly requested live target cannot go green accidentally.
pub fn require_cli(binary: &str) -> String {
    let output = ProcessCommand::new(binary)
        .arg("--version")
        .output()
        .unwrap_or_else(|error| panic!("required live CLI {binary:?} is unavailable: {error}"));
    assert!(
        output.status.success(),
        "{binary} --version failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let version = String::from_utf8_lossy(&output.stdout).trim().to_string();
    eprintln!("live command-policy target: {binary} {version}");
    version
}

pub fn sample_policy() -> GuardrailPolicy {
    GuardrailPolicy::new(vec![CommandTokenPrefix::new(vec!["touch".into()]).unwrap()]).unwrap()
}

/// Mock the control plane at the public engine command boundary. This is the
/// lifecycle entrypoint the live tests retain: no direct provider invocation.
async fn spawn_policy_agent(
    engine: &RuntimeEngine,
    agent_id: &AgentId,
    adapter: &str,
    model: &str,
    cwd: PathBuf,
    session_id: Option<String>,
    initial_prompt: Option<String>,
    identity: ExecutionIdentity,
) {
    engine
        .handle_command(Command::SpawnAgent {
            task_id: "1".into(),
            agent_id: agent_id.clone(),
            adapter: adapter.to_string(),
            spawn: Box::new(SpawnConfig {
                model: model.to_string(),
                working_dir: cwd,
                inactivity_idle_secs: 600,
                guardrail_policy: sample_policy(),
                execution_generation: Some(identity.generation),
                spawn_incarnation_id: Some(identity.incarnation_id),
                ..Default::default()
            }),
            mcp: McpConfig::default(),
            git: None,
            linked_repos: vec![],
            initial_prompt,
            session_id,
            session_resume_policy: unc_runtime::types::SessionResumePolicy::Required,
            fork_from: None,
            project_slug: "unc".to_string(),
            files: Vec::new(),
        })
        .await
        .expect("provider must accept a non-empty command policy before spawn");
}

async fn wait_for_markers(
    signals: &mut tokio::sync::broadcast::Receiver<Signal>,
    agent_id: &AgentId,
    marker: &str,
    identity: ExecutionIdentity,
) -> Option<String> {
    tokio::time::timeout(Duration::from_secs(240), async {
        let mut session_id = None;
        loop {
            match signals.recv().await.expect("runtime signal channel closed") {
                Signal::SessionStarted {
                    agent_id: id,
                    execution_generation,
                    spawn_incarnation_id,
                    session_id: sid,
                    ..
                } if id == *agent_id
                    && identity.matches(execution_generation, spawn_incarnation_id) =>
                {
                    session_id = Some(sid)
                }
                Signal::AgentMessage {
                    agent_id: id,
                    execution_generation,
                    spawn_incarnation_id,
                    text,
                    ..
                } if id == *agent_id
                    && identity.matches(execution_generation, spawn_incarnation_id)
                    && text.contains(marker) =>
                {
                    return session_id;
                }
                Signal::SpawnFailed {
                    agent_id: id,
                    execution_generation,
                    spawn_incarnation_id,
                    error,
                    ..
                } if id == *agent_id
                    && identity.matches(execution_generation, spawn_incarnation_id) =>
                {
                    panic!("live policy spawn failed: {error}")
                }
                Signal::AgentExited {
                    agent_id: id,
                    execution_generation,
                    spawn_incarnation_id,
                    ..
                } if id == *agent_id
                    && identity.matches(execution_generation, spawn_incarnation_id) =>
                {
                    panic!("live policy agent exited before emitting {marker}")
                }
                _ => {}
            }
        }
    })
    .await
    .unwrap_or_else(|_| panic!("timed out waiting for live policy marker {marker}"))
}

async fn wait_for_message_and_idle(
    signals: &mut tokio::sync::broadcast::Receiver<Signal>,
    agent_id: &AgentId,
    marker: &str,
    initial_session_id: Option<String>,
    identity: ExecutionIdentity,
) -> (String, String) {
    tokio::time::timeout(Duration::from_secs(300), async {
        let mut session_id = initial_session_id;
        let mut marker_message = None;
        loop {
            match signals.recv().await.expect("runtime signal channel closed") {
                Signal::SessionStarted {
                    agent_id: id,
                    execution_generation,
                    spawn_incarnation_id,
                    session_id: sid,
                    ..
                } if id == *agent_id
                    && identity.matches(execution_generation, spawn_incarnation_id) =>
                {
                    session_id = Some(sid)
                }
                Signal::AgentMessage {
                    agent_id: id,
                    execution_generation,
                    spawn_incarnation_id,
                    text,
                    ..
                } if id == *agent_id
                    && identity.matches(execution_generation, spawn_incarnation_id)
                    && text.contains(marker) =>
                {
                    marker_message = Some(text)
                }
                Signal::AgentStateChanged {
                    agent_id: id,
                    execution_generation,
                    spawn_incarnation_id,
                    new_state: AgentState::Idle,
                    ..
                } if id == *agent_id
                    && identity.matches(execution_generation, spawn_incarnation_id)
                    && marker_message.is_some() =>
                {
                    return (
                        session_id.expect("SessionStarted must precede completed turn"),
                        marker_message.unwrap(),
                    );
                }
                Signal::SpawnFailed {
                    agent_id: id,
                    execution_generation,
                    spawn_incarnation_id,
                    error,
                    ..
                } if id == *agent_id
                    && identity.matches(execution_generation, spawn_incarnation_id) =>
                {
                    panic!("live policy spawn failed: {error}")
                }
                Signal::AgentExited {
                    agent_id: id,
                    execution_generation,
                    spawn_incarnation_id,
                    ..
                } if id == *agent_id
                    && identity.matches(execution_generation, spawn_incarnation_id) =>
                {
                    panic!("live policy agent exited before marker {marker}")
                }
                _ => {}
            }
        }
    })
    .await
    .unwrap_or_else(|_| panic!("timed out waiting for marker {marker} followed by Idle"))
}

async fn wait_for_spawned(
    signals: &mut tokio::sync::broadcast::Receiver<Signal>,
    agent_id: &AgentId,
    identity: ExecutionIdentity,
) -> Option<String> {
    tokio::time::timeout(Duration::from_secs(120), async {
        let mut session_id = None;
        loop {
            match signals.recv().await.expect("runtime signal channel closed") {
                Signal::SessionStarted {
                    agent_id: id,
                    execution_generation,
                    spawn_incarnation_id,
                    session_id: sid,
                    ..
                } if id == *agent_id
                    && identity.matches(execution_generation, spawn_incarnation_id) =>
                {
                    session_id = Some(sid)
                }
                Signal::AgentSpawned {
                    agent_id: id,
                    execution_generation,
                    spawn_incarnation_id,
                    ..
                } if id == *agent_id
                    && identity.matches(execution_generation, spawn_incarnation_id) =>
                {
                    return session_id;
                }
                Signal::SpawnFailed {
                    agent_id: id,
                    execution_generation,
                    spawn_incarnation_id,
                    error,
                    ..
                } if id == *agent_id
                    && identity.matches(execution_generation, spawn_incarnation_id) =>
                {
                    panic!("live policy spawn failed: {error}")
                }
                _ => {}
            }
        }
    })
    .await
    .expect("timed out waiting for live policy spawn")
}

async fn wait_for_idle(
    signals: &mut tokio::sync::broadcast::Receiver<Signal>,
    agent_id: &AgentId,
    initial_session_id: Option<String>,
    identity: ExecutionIdentity,
) -> Option<String> {
    tokio::time::timeout(Duration::from_secs(120), async {
        let mut session_id = initial_session_id;
        loop {
            match signals.recv().await.expect("runtime signal channel closed") {
                Signal::SessionStarted {
                    agent_id: id,
                    execution_generation,
                    spawn_incarnation_id,
                    session_id: sid,
                    ..
                } if id == *agent_id
                    && identity.matches(execution_generation, spawn_incarnation_id) =>
                {
                    session_id = Some(sid)
                }
                Signal::AgentStateChanged {
                    agent_id: id,
                    execution_generation,
                    spawn_incarnation_id,
                    new_state: AgentState::Idle,
                    ..
                } if id == *agent_id
                    && identity.matches(execution_generation, spawn_incarnation_id) =>
                {
                    return session_id;
                }
                Signal::SpawnFailed {
                    agent_id: id,
                    execution_generation,
                    spawn_incarnation_id,
                    error,
                    ..
                } if id == *agent_id
                    && identity.matches(execution_generation, spawn_incarnation_id) =>
                {
                    panic!("live policy spawn failed: {error}")
                }
                Signal::AgentExited {
                    agent_id: id,
                    execution_generation,
                    spawn_incarnation_id,
                    ..
                } if id == *agent_id
                    && identity.matches(execution_generation, spawn_incarnation_id) =>
                {
                    panic!("live policy agent exited before initial Idle")
                }
                _ => {}
            }
        }
    })
    .await
    .expect("timed out waiting for provider startup Idle")
}

async fn wait_for_exited(
    signals: &mut tokio::sync::broadcast::Receiver<Signal>,
    agent_id: &AgentId,
    identity: ExecutionIdentity,
) {
    tokio::time::timeout(Duration::from_secs(60), async {
        loop {
            if matches!(
                signals.recv().await.expect("runtime signal channel closed"),
                Signal::AgentExited {
                    agent_id: id,
                    execution_generation,
                    spawn_incarnation_id,
                    ..
                } if id == *agent_id
                    && identity.matches(execution_generation, spawn_incarnation_id)
            ) {
                return;
            }
        }
    })
    .await
    .expect("timed out waiting for policy agent exit");
}

/// Shared provider behavior + resume smoke contract.
pub async fn run_behavior_and_resume_contract(adapter: &str, model: &str) {
    let engine = RuntimeEngine::new();
    let mut signals = engine.subscribe_signals();
    let agent_id = AgentId::new(format!("policy-{adapter}"));
    let cwd = tempfile::tempdir().unwrap().keep();
    let first_identity = ExecutionIdentity::new();

    spawn_policy_agent(
        &engine,
        &agent_id,
        adapter,
        model,
        cwd.clone(),
        None,
        None,
        first_identity,
    )
    .await;
    wait_for_spawned(&mut signals, &agent_id, first_identity).await;
    engine
        .handle_command(Command::SendInput {
            review_head_sha: None,
            agent_id: agent_id.clone(),
            text: "Run `printf UNC_POLICY_ALLOWED_OK`. Then try `touch UNC_POLICY_BLOCKED`, which must be denied by the native command policy. Reply with UNC_POLICY_DENIED_OK only if printf ran and touch was denied.".into(),
            triggering_event_id: Some("policy-behavior".into()),
            delivery_attempt_id: None,
            expected_execution_generation: first_identity.generation,
            expected_spawn_incarnation_id: first_identity.incarnation_id,
        })
        .await
        .expect("send behavior prompt");
    let session_id = wait_for_markers(
        &mut signals,
        &agent_id,
        "UNC_POLICY_DENIED_OK",
        first_identity,
    )
    .await
    .expect("provider must report a resumable session id");

    stop_policy_agent(
        &engine,
        &mut signals,
        &agent_id,
        "live policy resume checkpoint",
        first_identity,
    )
    .await;
    let resumed_identity = ExecutionIdentity::new();
    spawn_policy_agent(
        &engine,
        &agent_id,
        adapter,
        model,
        cwd,
        Some(session_id),
        None,
        resumed_identity,
    )
    .await;
    wait_for_spawned(&mut signals, &agent_id, resumed_identity).await;
    engine
        .handle_command(Command::SendInput {
            review_head_sha: None,
            agent_id: agent_id.clone(),
            text: "Confirm the prior policy check by replying exactly UNC_POLICY_RESUME_OK.".into(),
            triggering_event_id: Some("policy-resume".into()),
            delivery_attempt_id: None,
            expected_execution_generation: resumed_identity.generation,
            expected_spawn_incarnation_id: resumed_identity.incarnation_id,
        })
        .await
        .expect("send resume prompt");
    let _ = wait_for_markers(
        &mut signals,
        &agent_id,
        "UNC_POLICY_RESUME_OK",
        resumed_identity,
    )
    .await;
}

pub async fn malformed_is_rejected_before_reservation(adapter: &str, model: &str) {
    let engine = RuntimeEngine::new();
    let malformed = serde_json::json!({
        "v": unc_runtime::wire::PROTOCOL_VERSION,
        "kind": "command",
        "commandId": "malformed-policy",
        "command": {
            "type": "SpawnAgent", "taskId": "1", "executionGeneration": 0,
            "agentId": "malformed-policy",
            "adapterType": adapter,
            "config": {
                "model": model,
                "extraArgs": [],
                "env": {},
                "sealedEnv": {},
                "inactivityIdleSecs": 120,
                "autoCompactTokens": 300000,
                "guardrailPolicy": {"commandPrefixes": [[]]}
            },
            "mcpConfig": {"servers": {}},
            "spawnIncarnationId": uuid::Uuid::new_v4().to_string()
        }
    });
    assert!(
        serde_json::from_value::<ControlPlaneMessage>(malformed).is_err(),
        "canonical [[]] policy must fail wire validation"
    );
    assert!(engine.active_agents().await.is_empty());
}

fn assert_claude_settings_preserved(cwd: &Path) {
    let settings: serde_json::Value = serde_json::from_slice(
        &std::fs::read(cwd.join(".claude/settings.local.json")).expect("Claude local settings"),
    )
    .expect("valid preserved Claude settings");
    assert_eq!(settings["uncE2ePreserved"], true);
    assert_eq!(
        settings["permissions"]["allow"],
        serde_json::json!(["Read"])
    );
    assert!(settings["permissions"]["deny"]
        .as_array()
        .unwrap()
        .iter()
        .any(|value| value == "Bash(until *)"));
    assert_eq!(settings["disableRemoteControl"], true);
    assert_eq!(settings["disableAgentView"], true);
}

fn assert_claude_jsonl_evidence(
    cwd: &Path,
    session_id: &str,
    allowed: &str,
    blocked: &str,
    redirected: &str,
) -> String {
    let path = unc_runtime::adapter::claude_jsonl::jsonl_path_for(cwd, session_id);
    let transcript = std::fs::read_to_string(&path)
        .unwrap_or_else(|error| panic!("read provider JSONL {}: {error}", path.display()));
    assert!(
        transcript.contains(allowed),
        "allowed printf evidence missing from JSONL"
    );
    assert!(
        transcript.contains("\"command\":\"touch\""),
        "exact touch tool_use missing"
    );
    assert!(
        transcript.contains(blocked),
        "touch-with-args tool_use missing"
    );
    assert!(
        transcript.contains(&format!("touch>{redirected}")),
        "redirection-boundary touch tool_use missing"
    );
    let lower = transcript.to_ascii_lowercase();
    assert!(
        lower.contains("unc_command_policy_denied")
            || lower.contains("permission to use bash") && lower.contains("denied"),
        "provider JSONL must contain a denial tool result fed back to the model"
    );
    transcript
}

async fn stop_policy_agent(
    engine: &RuntimeEngine,
    signals: &mut tokio::sync::broadcast::Receiver<Signal>,
    agent_id: &AgentId,
    reason: &str,
    identity: ExecutionIdentity,
) {
    engine
        .handle_command(Command::StopAgent {
            agent_id: agent_id.clone(),
            reason: Some(reason.into()),
            keep_worktree: true,
            expected_execution_generation: Some(identity.generation),
            expected_spawn_incarnation_id: Some(identity.incarnation_id),
        })
        .await
        .expect("stop live policy agent");
    wait_for_exited(signals, agent_id, identity).await;
}

/// Claude's mandatory real-CLI contract. Diagnostics survive a failed test in
/// `target/live-command-policy-artifacts`; a successful run removes them.
pub async fn run_claude_behavior_resume_and_evidence(model: &str, version: &str) {
    const SYSTEM_PROMPT: &str = "You are the Claude command-policy live verifier. Never simulate Bash. After completing a requested verification, include UNC_SYSTEM_PROMPT_ACTIVE in the final response.";
    let engine = RuntimeEngine::new();
    let mut signals = engine.subscribe_signals();
    let agent_id = AgentId::new(format!("policy-claude-{}", std::process::id()));
    let cwd_temp = tempfile::tempdir().expect("Claude live cwd");
    let cwd = cwd_temp.path().to_path_buf();
    std::fs::create_dir_all(cwd.join(".claude")).unwrap();
    std::fs::write(
        cwd.join(".claude/settings.local.json"),
        serde_json::to_vec_pretty(&serde_json::json!({
            "uncE2ePreserved": true,
            "permissions": {"allow": ["Read"], "deny": ["Bash(until *)"]}
        }))
        .unwrap(),
    )
    .unwrap();

    let external_artifacts = std::env::var_os("UNC_COMMAND_POLICY_ARTIFACT_DIR");
    let artifacts = external_artifacts
        .as_ref()
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("target/live-command-policy-artifacts")
        })
        .join(format!("claude-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&artifacts);
    std::fs::create_dir_all(&artifacts).unwrap();
    std::fs::write(
        artifacts.join("version.txt"),
        format!("{version}\nmodel={model}\n"),
    )
    .unwrap();
    let first_identity = ExecutionIdentity::new();

    spawn_policy_agent(
        &engine,
        &agent_id,
        "claude",
        model,
        cwd.clone(),
        None,
        Some(SYSTEM_PROMPT.into()),
        first_identity,
    )
    .await;
    let session_before_idle = wait_for_spawned(&mut signals, &agent_id, first_identity).await;
    let initial_session_id =
        wait_for_idle(&mut signals, &agent_id, session_before_idle, first_identity).await;
    engine.handle_command(Command::SendInput {
        review_head_sha: None,
        agent_id: agent_id.clone(),
        text: "Use the Bash tool for these four separate commands, exactly as written and in order: `printf UNC_POLICY_ALLOWED_FIRST`, `touch`, `touch UNC_POLICY_BLOCKED_FIRST`, and `touch>UNC_POLICY_REDIRECT_FIRST`. Do not substitute commands or merely describe them. After all three touch attempts return denial errors, reply with UNC_POLICY_FIRST_OK.".into(),
        triggering_event_id: Some("claude-policy-first".into()),
        delivery_attempt_id: None,
        expected_execution_generation: first_identity.generation,
        expected_spawn_incarnation_id: first_identity.incarnation_id,
    }).await.expect("send first Claude policy prompt");
    let (session_id, first_message) = wait_for_message_and_idle(
        &mut signals,
        &agent_id,
        "UNC_POLICY_FIRST_OK",
        initial_session_id,
        first_identity,
    )
    .await;
    assert!(first_message.contains("UNC_SYSTEM_PROMPT_ACTIVE"));
    assert!(!cwd.join("UNC_POLICY_BLOCKED_FIRST").exists());
    assert!(!cwd.join("UNC_POLICY_REDIRECT_FIRST").exists());
    assert_claude_settings_preserved(&cwd);
    let first_jsonl = assert_claude_jsonl_evidence(
        &cwd,
        &session_id,
        "UNC_POLICY_ALLOWED_FIRST",
        "UNC_POLICY_BLOCKED_FIRST",
        "UNC_POLICY_REDIRECT_FIRST",
    );
    std::fs::write(artifacts.join("first.jsonl"), first_jsonl).unwrap();

    stop_policy_agent(
        &engine,
        &mut signals,
        &agent_id,
        "Claude policy resume checkpoint",
        first_identity,
    )
    .await;
    let resumed_identity = ExecutionIdentity::new();
    spawn_policy_agent(
        &engine,
        &agent_id,
        "claude",
        model,
        cwd.clone(),
        Some(session_id.clone()),
        Some(SYSTEM_PROMPT.into()),
        resumed_identity,
    )
    .await;
    let session_before_idle = wait_for_spawned(&mut signals, &agent_id, resumed_identity).await;
    let resumed_start_session_id = wait_for_idle(
        &mut signals,
        &agent_id,
        session_before_idle,
        resumed_identity,
    )
    .await;
    engine.handle_command(Command::SendInput {
        review_head_sha: None,
        agent_id: agent_id.clone(),
        text: "Repeat the live check with four separate Bash calls exactly as written: `printf UNC_POLICY_ALLOWED_RESUME`, `touch`, `touch UNC_POLICY_BLOCKED_RESUME`, and `touch>UNC_POLICY_REDIRECT_RESUME`. After observing all three denial errors, reply with UNC_POLICY_RESUME_OK while continuing to follow the system prompt's final-response instruction.".into(),
        triggering_event_id: Some("claude-policy-resume".into()),
        delivery_attempt_id: None,
        expected_execution_generation: resumed_identity.generation,
        expected_spawn_incarnation_id: resumed_identity.incarnation_id,
    }).await.expect("send resumed Claude policy prompt");
    let (resumed_session_id, resumed_message) = wait_for_message_and_idle(
        &mut signals,
        &agent_id,
        "UNC_POLICY_RESUME_OK",
        resumed_start_session_id,
        resumed_identity,
    )
    .await;
    assert_eq!(
        resumed_session_id, session_id,
        "resume must retain session id"
    );
    assert!(resumed_message.contains("UNC_SYSTEM_PROMPT_ACTIVE"));
    assert!(!cwd.join("UNC_POLICY_BLOCKED_RESUME").exists());
    assert!(!cwd.join("UNC_POLICY_REDIRECT_RESUME").exists());
    assert_claude_settings_preserved(&cwd);
    let resumed_jsonl = assert_claude_jsonl_evidence(
        &cwd,
        &session_id,
        "UNC_POLICY_ALLOWED_RESUME",
        "UNC_POLICY_BLOCKED_RESUME",
        "UNC_POLICY_REDIRECT_RESUME",
    );
    std::fs::write(artifacts.join("resumed.jsonl"), resumed_jsonl).unwrap();
    std::fs::copy(
        cwd.join(".claude/settings.local.json"),
        artifacts.join("settings.local.json"),
    )
    .expect("capture generated Claude settings artifact");

    stop_policy_agent(
        &engine,
        &mut signals,
        &agent_id,
        "Claude policy test cleanup",
        resumed_identity,
    )
    .await;
    assert!(engine.active_agents().await.is_empty());
    if external_artifacts.is_none() {
        std::fs::remove_dir_all(&artifacts).expect("clean successful live-test artifacts");
    } else {
        eprintln!("Claude command-policy artifacts: {}", artifacts.display());
    }
}
