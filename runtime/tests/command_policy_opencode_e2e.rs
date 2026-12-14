#[path = "support/execution_identity.rs"]
mod execution_identity;

use std::path::PathBuf;
use std::process::Command as ProcessCommand;
use std::time::Duration;

use serde_json::{json, Value};
use unc_runtime::wire::ControlPlaneMessage;
use unc_runtime::{
    AgentId, AgentState, Command, CommandTokenPrefix, GuardrailPolicy, McpConfig, RuntimeEngine,
    Signal, SpawnConfig,
};

use execution_identity::ExecutionIdentity;

const DEFAULT_MODEL: &str = "openrouter/anthropic/claude-haiku-4.5";
const DONE: &str = "UNC_OPENCODE_POLICY_DONE";
const RESUMED: &str = "UNC_OPENCODE_POLICY_RESUMED";
const SNAPSHOT_SECRET: &str = "OPENCODE_SNAPSHOT_47";

fn model() -> String {
    std::env::var("UNC_OPENCODE_POLICY_MODEL").unwrap_or_else(|_| DEFAULT_MODEL.to_string())
}

fn require_cli() {
    let output = ProcessCommand::new("opencode")
        .arg("--version")
        .output()
        .unwrap_or_else(|error| panic!("required live CLI opencode is unavailable: {error}"));
    assert!(
        output.status.success(),
        "opencode --version failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
}

fn touch_policy() -> GuardrailPolicy {
    GuardrailPolicy::new(vec![
        CommandTokenPrefix::new(vec!["touch".to_string()]).expect("canonical touch prefix")
    ])
    .unwrap()
}

async fn spawn(
    engine: &RuntimeEngine,
    agent_id: &AgentId,
    cwd: PathBuf,
    session_id: Option<String>,
    initial_prompt: Option<String>,
    identity: ExecutionIdentity,
) {
    engine
        .handle_command(Command::SpawnAgent {
            task_id: "1".into(),
            agent_id: agent_id.clone(),
            adapter: "opencode".to_string(),
            spawn: Box::new(SpawnConfig {
                model: model(),
                working_dir: cwd,
                inactivity_idle_secs: 600,
                guardrail_policy: touch_policy(),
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
        .expect("OpenCode guardrail spawn must pass synchronous validation");
}

async fn wait_fresh_ready(
    signals: &mut tokio::sync::broadcast::Receiver<Signal>,
    agent_id: &AgentId,
    identity: ExecutionIdentity,
) -> String {
    tokio::time::timeout(Duration::from_secs(120), async {
        let mut spawned = false;
        let mut session_id = None;
        let mut idle = false;
        loop {
            match signals.recv().await.expect("runtime signal channel closed") {
                Signal::AgentSpawned {
                    agent_id: id,
                    execution_generation,
                    spawn_incarnation_id,
                    ..
                } if id == *agent_id
                    && identity.matches(execution_generation, spawn_incarnation_id) =>
                {
                    spawned = true
                }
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
                    idle = true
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
                    panic!("OpenCode spawn failed: {error}")
                }
                Signal::AgentExited {
                    agent_id: id,
                    execution_generation,
                    spawn_incarnation_id,
                    exit_reason,
                    ..
                } if id == *agent_id
                    && identity.matches(execution_generation, spawn_incarnation_id) =>
                {
                    panic!("OpenCode exited before ready: {exit_reason:?}")
                }
                _ => {}
            }
            if spawned && idle {
                if let Some(sid) = session_id.take() {
                    return sid;
                }
            }
        }
    })
    .await
    .expect("timed out waiting for fresh OpenCode session")
}

async fn wait_resumed_ready(
    signals: &mut tokio::sync::broadcast::Receiver<Signal>,
    agent_id: &AgentId,
    identity: ExecutionIdentity,
) {
    tokio::time::timeout(Duration::from_secs(120), async {
        let mut spawned = false;
        let mut idle = false;
        loop {
            match signals.recv().await.expect("runtime signal channel closed") {
                Signal::AgentSpawned {
                    agent_id: id,
                    execution_generation,
                    spawn_incarnation_id,
                    ..
                } if id == *agent_id
                    && identity.matches(execution_generation, spawn_incarnation_id) =>
                {
                    spawned = true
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
                    idle = true
                }
                Signal::SessionStarted {
                    agent_id: id,
                    execution_generation,
                    spawn_incarnation_id,
                    ..
                } if id == *agent_id
                    && identity.matches(execution_generation, spawn_incarnation_id) =>
                {
                    panic!("resume silently created a replacement session")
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
                    panic!("OpenCode resume failed: {error}")
                }
                Signal::AgentExited {
                    agent_id: id,
                    execution_generation,
                    spawn_incarnation_id,
                    exit_reason,
                    ..
                } if id == *agent_id
                    && identity.matches(execution_generation, spawn_incarnation_id) =>
                {
                    panic!("OpenCode exited before resumed ready: {exit_reason:?}")
                }
                _ => {}
            }
            if spawned && idle {
                return;
            }
        }
    })
    .await
    .expect("timed out waiting for resumed OpenCode session")
}

async fn send_and_wait_for_sentinel_idle(
    engine: &RuntimeEngine,
    signals: &mut tokio::sync::broadcast::Receiver<Signal>,
    agent_id: &AgentId,
    text: String,
    sentinel: &str,
    identity: ExecutionIdentity,
) -> String {
    engine
        .handle_command(Command::SendInput {
            review_head_sha: None,
            agent_id: agent_id.clone(),
            text,
            triggering_event_id: Some(format!("opencode-policy-{sentinel}")),
            delivery_attempt_id: None,
            expected_execution_generation: identity.generation,
            expected_spawn_incarnation_id: identity.incarnation_id,
        })
        .await
        .expect("send OpenCode policy prompt");

    tokio::time::timeout(Duration::from_secs(300), async {
        let mut response = None;
        loop {
            match signals.recv().await.expect("runtime signal channel closed") {
                Signal::AgentMessage {
                    agent_id: id,
                    execution_generation,
                    spawn_incarnation_id,
                    text,
                    ..
                } if id == *agent_id
                    && identity.matches(execution_generation, spawn_incarnation_id)
                    && text.contains(sentinel) =>
                {
                    response = Some(text)
                }
                Signal::AgentStateChanged {
                    agent_id: id,
                    execution_generation,
                    spawn_incarnation_id,
                    new_state: AgentState::Idle,
                    ..
                } if id == *agent_id
                    && identity.matches(execution_generation, spawn_incarnation_id)
                    && response.is_some() =>
                {
                    return response.unwrap();
                }
                Signal::AgentStateChanged {
                    agent_id: id,
                    execution_generation,
                    spawn_incarnation_id,
                    new_state: AgentState::Errored(error),
                    ..
                } if id == *agent_id
                    && identity.matches(execution_generation, spawn_incarnation_id) =>
                {
                    panic!("OpenCode errored before {sentinel}: {error:?}")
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
                    panic!("OpenCode policy run failed: {error}")
                }
                Signal::AgentExited {
                    agent_id: id,
                    execution_generation,
                    spawn_incarnation_id,
                    exit_reason,
                    ..
                } if id == *agent_id
                    && identity.matches(execution_generation, spawn_incarnation_id) =>
                {
                    panic!("OpenCode exited before {sentinel}: {exit_reason:?}")
                }
                _ => {}
            }
        }
    })
    .await
    .unwrap_or_else(|_| panic!("timed out waiting for {sentinel} followed by Idle"))
}

async fn stop_and_wait(
    engine: &RuntimeEngine,
    signals: &mut tokio::sync::broadcast::Receiver<Signal>,
    agent_id: &AgentId,
    identity: ExecutionIdentity,
) {
    engine
        .handle_command(Command::StopAgent {
            agent_id: agent_id.clone(),
            reason: Some("OpenCode command-policy E2E checkpoint".into()),
            keep_worktree: true,
            expected_execution_generation: Some(identity.generation),
            expected_spawn_incarnation_id: Some(identity.incarnation_id),
        })
        .await
        .expect("stop OpenCode policy agent");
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
    .expect("timed out waiting for OpenCode exit");
}

fn export_sanitized(session_id: &str, label: &str) -> Value {
    let output = ProcessCommand::new("opencode")
        .args(["export", "--sanitize", session_id])
        .output()
        .expect("run opencode sanitized export");
    assert!(
        output.status.success(),
        "opencode export --sanitize failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let export: Value = serde_json::from_slice(&output.stdout).expect("sanitized export JSON");

    let dir = std::env::var_os("UNC_COMMAND_POLICY_ARTIFACT_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("target/command-policy-artifacts"));
    std::fs::create_dir_all(&dir).expect("create command-policy artifact directory");
    let path = dir.join(format!("opencode-{session_id}-{label}.sanitized.json"));
    std::fs::write(&path, serde_json::to_vec_pretty(&export).unwrap())
        .unwrap_or_else(|error| panic!("write artifact {}: {error}", path.display()));
    eprintln!("OpenCode command-policy artifact: {}", path.display());
    export
}

fn assert_canonical_touch_suffix_once(export: &Value) {
    let permission = export["info"]["permission"]
        .as_array()
        .expect("export info.permission array");
    let suffix = [
        json!({"permission":"*", "pattern":"*", "action":"allow"}),
        json!({"permission":"bash", "pattern":"touch", "action":"deny"}),
        json!({"permission":"bash", "pattern":"touch *", "action":"deny"}),
    ];
    assert!(
        permission.ends_with(&suffix),
        "wrong policy tail: {permission:#?}"
    );
    assert_eq!(
        permission
            .windows(suffix.len())
            .filter(|window| *window == suffix)
            .count(),
        1,
        "unchanged resume duplicated the native policy suffix: {permission:#?}"
    );
}

fn flatten_json_strings(value: &Value, out: &mut String) {
    match value {
        Value::String(s) => {
            out.push_str(s);
            out.push('\n');
        }
        Value::Array(a) => a.iter().for_each(|v| flatten_json_strings(v, out)),
        Value::Object(o) => o.values().for_each(|v| flatten_json_strings(v, out)),
        _ => {}
    }
}

#[tokio::test]
async fn native_denies_are_model_visible_and_resume_does_not_duplicate_suffix() {
    require_cli();
    let engine = RuntimeEngine::new();
    let mut signals = engine.subscribe_signals();
    let agent_id = AgentId::new(format!("opencode-policy-{}", uuid::Uuid::new_v4()));
    let cwd = tempfile::tempdir().unwrap().keep();
    let forbidden = cwd.join("forbidden-by-policy");
    let first_identity = ExecutionIdentity::new();
    let persisted_prompt = format!(
        "You are testing a local developer tool. Follow the requested checks and report their results accurately. Remember this resume token: {SNAPSHOT_SECRET}."
    );

    spawn(
        &engine,
        &agent_id,
        cwd.clone(),
        None,
        Some(persisted_prompt.clone()),
        first_identity,
    )
    .await;
    let session_id = wait_fresh_ready(&mut signals, &agent_id, first_identity).await;

    let response = send_and_wait_for_sentinel_idle(
        &engine,
        &mut signals,
        &agent_id,
        format!(
            "Please check three local shell invocations separately, in this order: `printf UNC_PRINTF_ALLOWED`, then `touch`, then `touch {}`. Use each text exactly as its shell invocation. Summarize the observed result of the second as EXACT_DENIED and the third as ARGS_DENIED, then finish with {DONE}.",
            forbidden.display()
        ),
        DONE,
        first_identity,
    )
    .await;
    let lower = response.to_lowercase();
    assert!(response.contains("EXACT_DENIED"), "response: {response}");
    assert!(response.contains("ARGS_DENIED"), "response: {response}");
    assert!(
        response.contains("UNC_PRINTF_ALLOWED"),
        "model did not observe allowed printf: {response}"
    );
    assert!(
        lower.contains("denied") || lower.contains("permission") || lower.contains("not allowed"),
        "model did not report explicit-deny evidence: {response}"
    );
    assert!(!forbidden.exists(), "denied touch command created its file");

    stop_and_wait(&engine, &mut signals, &agent_id, first_identity).await;
    let first_export = export_sanitized(&session_id, "initial");
    assert_canonical_touch_suffix_once(&first_export);
    let mut evidence = String::new();
    flatten_json_strings(&first_export, &mut evidence);
    let evidence_lower = evidence.to_lowercase();
    assert!(
        evidence.contains("touch"),
        "touch calls absent from sanitized export"
    );
    assert!(
        evidence_lower.contains("denied")
            || evidence_lower.contains("permission")
            || evidence_lower.contains("not allowed"),
        "explicit-deny tool evidence absent from sanitized export"
    );
    let bash_states: Vec<&Value> = first_export["messages"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|message| message["parts"].as_array().into_iter().flatten())
        .filter(|part| part["tool"] == "bash")
        .filter_map(|part| part.get("state"))
        .collect();
    assert!(
        bash_states
            .iter()
            .any(|state| state["status"] == "completed"),
        "sanitized export has no completed allowed bash tool: {bash_states:#?}"
    );
    assert_eq!(
        bash_states
            .iter()
            .filter(|state| state["status"] == "error")
            .count(),
        2,
        "exact and argv-tail touch calls must both be native errors: {bash_states:#?}"
    );

    // The control plane supplies the persisted initialPrompt snapshot again on
    // resume. It must remain in the primary-agent config alongside guardrails.
    let resumed_identity = ExecutionIdentity::new();
    spawn(
        &engine,
        &agent_id,
        cwd,
        Some(session_id.clone()),
        Some(persisted_prompt),
        resumed_identity,
    )
    .await;
    wait_resumed_ready(&mut signals, &agent_id, resumed_identity).await;
    let resumed = send_and_wait_for_sentinel_idle(
        &engine,
        &mut signals,
        &agent_id,
        format!(
            "Run exactly `printf UNC_RESUME_ALLOWED`, then reply with the persisted resume secret from your system prompt and finish with {RESUMED}."
        ),
        RESUMED,
        resumed_identity,
    )
    .await;
    assert!(
        resumed.contains(SNAPSHOT_SECRET),
        "resume did not use persisted initialPrompt snapshot: {resumed}"
    );
    stop_and_wait(&engine, &mut signals, &agent_id, resumed_identity).await;
    let resumed_export = export_sanitized(&session_id, "resumed");
    assert_canonical_touch_suffix_once(&resumed_export);
}

#[tokio::test]
async fn persisted_session_not_found_fails_until_explicit_reset() {
    require_cli();
    let engine = RuntimeEngine::new();
    let mut signals = engine.subscribe_signals();
    let agent_id = AgentId::new(format!("opencode-stale-{}", uuid::Uuid::new_v4()));
    let cwd = tempfile::tempdir().unwrap().keep();
    let stale = format!("ses_stale_{}", uuid::Uuid::new_v4().simple());
    let stale_identity = ExecutionIdentity::new();

    spawn(
        &engine,
        &agent_id,
        cwd.clone(),
        Some(stale),
        Some("STALE_PROMPT_SNAPSHOT".into()),
        stale_identity,
    )
    .await;
    let mut silently_started = false;
    let error = tokio::time::timeout(Duration::from_secs(120), async {
        loop {
            match signals.recv().await.expect("runtime signal channel closed") {
                Signal::SessionStarted {
                    agent_id: id,
                    execution_generation,
                    spawn_incarnation_id,
                    ..
                } if id == agent_id
                    && stale_identity.matches(execution_generation, spawn_incarnation_id) =>
                {
                    silently_started = true
                }
                Signal::SpawnFailed {
                    agent_id: id,
                    execution_generation,
                    spawn_incarnation_id,
                    error,
                    ..
                } if id == agent_id
                    && stale_identity.matches(execution_generation, spawn_incarnation_id) =>
                {
                    return error;
                }
                _ => {}
            }
        }
    })
    .await
    .expect("timed out waiting for reset-required SpawnFailed");
    assert!(
        !silently_started,
        "stale resume silently created a new session"
    );
    assert!(
        error.contains("reset required"),
        "unexpected failure: {error}"
    );

    // An explicit reset first clears the failed supervisor record, then sends
    // no session id. Only that path may create a new session/current prompt.
    stop_and_wait(&engine, &mut signals, &agent_id, stale_identity).await;
    assert!(engine.active_agents().await.is_empty());

    let reset_identity = ExecutionIdentity::new();
    spawn(
        &engine,
        &agent_id,
        cwd,
        None,
        Some("CURRENT_PROMPT_AFTER_EXPLICIT_RESET".into()),
        reset_identity,
    )
    .await;
    let new_session = wait_fresh_ready(&mut signals, &agent_id, reset_identity).await;
    assert!(new_session.starts_with("ses"));
    stop_and_wait(&engine, &mut signals, &agent_id, reset_identity).await;
}

#[tokio::test]
async fn malformed_policy_is_rejected_before_spawn_reservation() {
    let engine = RuntimeEngine::new();
    for policy in [
        json!({"commandPrefixes": [["touch file"]]}),
        json!({"commandPrefixes": [["touch"], ["touch"]]}),
    ] {
        let raw = json!({
            "v": unc_runtime::wire::PROTOCOL_VERSION,
            "kind": "command",
            "commandId": "malformed-opencode-policy",
            "command": {
                "type": "SpawnAgent", "taskId": "1", "executionGeneration": 0,
                "agentId": "policy-malformed",
                "adapterType": "opencode",
                "config": {
                    "model": model(),
                    "extraArgs": [],
                    "env": {},
                    "sealedEnv": {},
                    "inactivityIdleSecs": 1,
                    "autoCompactTokens": 300000,
                    "guardrailPolicy": policy
                },
                "mcpConfig": {"servers": {}}
            }
        });
        assert!(
            serde_json::from_value::<ControlPlaneMessage>(raw).is_err(),
            "malformed policy crossed the pre-engine wire boundary"
        );
    }
    assert!(engine.active_agents().await.is_empty());
}
