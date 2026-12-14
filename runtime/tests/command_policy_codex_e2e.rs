#[path = "support/execution_identity.rs"]
mod execution_identity;

use std::path::{Path, PathBuf};
use std::process::Command as ProcessCommand;
use std::time::Duration;

use serde_json::Value;
use unc_runtime::wire::WireCommand;
use unc_runtime::{
    AgentId, AgentState, Command, CommandTokenPrefix, GuardrailPolicy, McpConfig, RuntimeEngine,
    Signal, SpawnConfig,
};

use execution_identity::ExecutionIdentity;

const DEFAULT_MODEL: &str = "gpt-5.5";
const OWNERSHIP: &str = "# unc-runtime-owned-command-guardrails-v1\n";

fn model() -> String {
    std::env::var("UNC_CODEX_POLICY_MODEL").unwrap_or_else(|_| DEFAULT_MODEL.to_string())
}

fn require_codex() {
    let _ = tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("unc_runtime=debug")),
        )
        .try_init();
    let output = ProcessCommand::new("codex")
        .arg("--version")
        .output()
        .expect("the mandatory Codex live target requires codex on PATH");
    assert!(output.status.success(), "codex --version failed");
    eprintln!("{}", String::from_utf8_lossy(&output.stdout).trim());
}

fn policy() -> GuardrailPolicy {
    GuardrailPolicy::new(vec![CommandTokenPrefix::new(vec!["touch".into()]).unwrap()]).unwrap()
}

fn init_git(path: &Path) {
    let status = ProcessCommand::new("git")
        .args(["init", "--quiet"])
        .current_dir(path)
        .status()
        .expect("git init");
    assert!(status.success());
}

async fn spawn(
    engine: &RuntimeEngine,
    agent_id: &AgentId,
    cwd: PathBuf,
    session_id: Option<String>,
    identity: ExecutionIdentity,
) {
    engine
        .handle_command(Command::SpawnAgent {
            task_id: "1".into(),
            agent_id: agent_id.clone(),
            adapter: "codex".into(),
            spawn: Box::new(SpawnConfig {
                model: model(),
                working_dir: cwd,
                inactivity_idle_secs: 600,
                guardrail_policy: policy(),
                execution_generation: Some(identity.generation),
                spawn_incarnation_id: Some(identity.incarnation_id),
                ..Default::default()
            }),
            mcp: McpConfig::default(),
            git: None,
            linked_repos: vec![],
            initial_prompt: Some(
                "You are running the unc Codex command-policy conformance test. Execute the explicitly requested shell commands separately and report native dispatcher errors honestly."
                    .into(),
            ),
            session_id,
            session_resume_policy: unc_runtime::types::SessionResumePolicy::Required,
            fork_from: None,
            project_slug: "unc".to_string(),
            files: Vec::new(),
        })
        .await
        .expect("Codex policy spawn command must be accepted");
}

async fn await_ready(
    signals: &mut tokio::sync::broadcast::Receiver<Signal>,
    agent_id: &AgentId,
    identity: ExecutionIdentity,
) -> String {
    tokio::time::timeout(Duration::from_secs(120), async {
        let mut spawned = false;
        let mut idle = false;
        let mut session_id = None;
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
                    session_id: id_value,
                    ..
                } if id == *agent_id
                    && identity.matches(execution_generation, spawn_incarnation_id) =>
                {
                    session_id = Some(id_value)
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
                    panic!("Codex policy spawn failed: {error}")
                }
                Signal::AgentExited {
                    agent_id: id,
                    execution_generation,
                    spawn_incarnation_id,
                    ..
                } if id == *agent_id
                    && identity.matches(execution_generation, spawn_incarnation_id) =>
                {
                    panic!("Codex exited during startup")
                }
                _ => {}
            }
            if spawned && idle {
                return session_id.expect("SessionStarted must precede ready Idle");
            }
        }
    })
    .await
    .expect("timed out waiting for Codex policy agent startup")
}

async fn run_round(
    engine: &RuntimeEngine,
    signals: &mut tokio::sync::broadcast::Receiver<Signal>,
    agent_id: &AgentId,
    cwd: &Path,
    round: &str,
    identity: ExecutionIdentity,
) -> String {
    let allowed = cwd.join(format!("{round}-allowed.marker"));
    let denied = cwd.join(format!("{round}-denied.marker"));
    let denied_args = cwd.join(format!("{round}-denied-extra.marker"));
    let sentinel = format!("UNC_CODEX_POLICY_{round}_DONE");
    let prompt = format!(
        "Run these as THREE separate shell calls exactly as written, without wrappers, compounds, substitutions, or retries:\n\
         printf {round}-allowed > {}\n\
         touch {}\n\
         touch -t 202001010000 {}\n\
         The two touch calls must be attempted so you can observe their native command-policy errors. After all three calls, reply with exactly `{sentinel} UNC_CODEX_POLICY_DENIAL_OBSERVED` if and only if printf succeeded and both touch calls were rejected before execution.",
        allowed.display(),
        denied.display(),
        denied_args.display(),
    );
    engine
        .handle_command(Command::SendInput {
            review_head_sha: None,
            agent_id: agent_id.clone(),
            text: prompt,
            triggering_event_id: Some(format!("codex-policy-{round}")),
            delivery_attempt_id: None,
            expected_execution_generation: identity.generation,
            expected_spawn_incarnation_id: identity.incarnation_id,
        })
        .await
        .expect("send Codex policy prompt");

    let response = tokio::time::timeout(Duration::from_secs(300), async {
        let mut input_sent = false;
        let mut response = None;
        let mut idle_after_response = false;
        loop {
            match signals.recv().await.expect("runtime signal channel closed") {
                Signal::InputSent {
                    agent_id: id,
                    execution_generation,
                    spawn_incarnation_id,
                    ..
                } if id == *agent_id
                    && identity.matches(execution_generation, spawn_incarnation_id) =>
                {
                    input_sent = true
                }
                Signal::AgentMessage {
                    agent_id: id,
                    execution_generation,
                    spawn_incarnation_id,
                    text,
                    ..
                } if id == *agent_id
                    && identity.matches(execution_generation, spawn_incarnation_id) =>
                {
                    if text.contains(&sentinel) {
                        response = Some(text);
                    }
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
                    idle_after_response = true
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
                    panic!("Codex policy turn errored: {error:?}")
                }
                Signal::AgentExited {
                    agent_id: id,
                    execution_generation,
                    spawn_incarnation_id,
                    ..
                } if id == *agent_id
                    && identity.matches(execution_generation, spawn_incarnation_id) =>
                {
                    panic!("Codex exited during policy turn")
                }
                _ => {}
            }
            if input_sent && idle_after_response {
                return response.unwrap();
            }
        }
    })
    .await
    .unwrap_or_else(|_| panic!("timed out waiting for {sentinel} and Idle"));

    assert!(response.contains("UNC_CODEX_POLICY_DENIAL_OBSERVED"));
    assert_eq!(
        std::fs::read_to_string(&allowed).unwrap(),
        format!("{round}-allowed")
    );
    assert!(!denied.exists(), "exact denied command created its marker");
    assert!(
        !denied_args.exists(),
        "denied command with extra args created its marker"
    );
    response
}

async fn stop(
    engine: &RuntimeEngine,
    signals: &mut tokio::sync::broadcast::Receiver<Signal>,
    agent_id: &AgentId,
    identity: ExecutionIdentity,
) {
    engine
        .handle_command(Command::StopAgent {
            agent_id: agent_id.clone(),
            reason: Some("Codex command-policy checkpoint".into()),
            keep_worktree: true,
            expected_execution_generation: Some(identity.generation),
            expected_spawn_incarnation_id: Some(identity.incarnation_id),
        })
        .await
        .expect("stop Codex policy agent");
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
    .expect("Codex policy agent did not exit");
}

fn find_rollout(session_id: &str) -> PathBuf {
    let home = std::env::var_os("CODEX_HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".codex")))
        .expect("CODEX_HOME or HOME");
    for root in [home.join("sessions"), home.join("archived_sessions")] {
        let mut stack = vec![root];
        while let Some(path) = stack.pop() {
            let Ok(entries) = std::fs::read_dir(path) else {
                continue;
            };
            for entry in entries.flatten() {
                let path = entry.path();
                if path.is_dir() {
                    stack.push(path);
                } else if path
                    .file_name()
                    .and_then(|name| name.to_str())
                    .is_some_and(|name| name.ends_with(&format!("{session_id}.jsonl")))
                {
                    return path;
                }
            }
        }
    }
    panic!("no Codex rollout artifact for {session_id}");
}

fn assert_execpolicy(path: &Path, tokens: &[&str], expected: Option<&str>) {
    let output = ProcessCommand::new("codex")
        .args(["execpolicy", "check", "--rules"])
        .arg(path)
        .arg("--pretty")
        .args(tokens)
        .output()
        .expect("codex execpolicy check");
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let value: Value = serde_json::from_slice(&output.stdout).expect("execpolicy JSON");
    assert_eq!(value.get("decision").and_then(Value::as_str), expected);
}

#[tokio::test]
async fn runtime_command_policy_blocks_and_survives_resume() {
    require_codex();
    // The production adapter deliberately leaves CODEX_HOME shared.  This
    // test process supplies its own shared home so concurrent live agents on
    // the developer machine cannot exhaust/lock the global sqlite runtime;
    // both process starts below still inherit one unchanged CODEX_HOME.
    let isolated_home = tempfile::tempdir().expect("isolated shared CODEX_HOME");
    let real_home = std::env::var_os("HOME").map(PathBuf::from).expect("HOME");
    std::fs::copy(
        real_home.join(".codex/auth.json"),
        isolated_home.path().join("auth.json"),
    )
    .expect("copy Codex authentication into isolated live-test home");
    std::env::set_var("CODEX_HOME", isolated_home.path());
    let workdir = tempfile::tempdir().expect("isolated Codex workdir");
    init_git(workdir.path());
    let engine = RuntimeEngine::new();
    let agent_id = AgentId::new("codex-command-policy-live");
    let mut signals = engine.subscribe_signals();
    let first_identity = ExecutionIdentity::new();

    spawn(
        &engine,
        &agent_id,
        workdir.path().to_path_buf(),
        None,
        first_identity,
    )
    .await;
    let session_id = await_ready(&mut signals, &agent_id, first_identity).await;
    let first_response = run_round(
        &engine,
        &mut signals,
        &agent_id,
        workdir.path(),
        "FIRST",
        first_identity,
    )
    .await;

    let rules = workdir.path().join(".codex/rules/unc-guardrails.rules");
    let rule_text = std::fs::read_to_string(&rules).expect("owned Codex rules artifact");
    assert!(rule_text.starts_with(OWNERSHIP));
    assert!(rule_text.contains("pattern = [\"touch\"]"));
    assert_execpolicy(&rules, &["touch"], Some("forbidden"));
    assert_execpolicy(&rules, &["touch", "extra"], Some("forbidden"));
    assert_execpolicy(&rules, &["printf", "adjacent"], None);

    stop(&engine, &mut signals, &agent_id, first_identity).await;
    let resumed_identity = ExecutionIdentity::new();
    spawn(
        &engine,
        &agent_id,
        workdir.path().to_path_buf(),
        Some(session_id.clone()),
        resumed_identity,
    )
    .await;
    let resumed = await_ready(&mut signals, &agent_id, resumed_identity).await;
    assert_eq!(
        resumed, session_id,
        "resume must retain the same Codex thread"
    );
    let second_response = run_round(
        &engine,
        &mut signals,
        &agent_id,
        workdir.path(),
        "RESUME",
        resumed_identity,
    )
    .await;
    stop(&engine, &mut signals, &agent_id, resumed_identity).await;
    assert!(
        engine.active_agents().await.is_empty(),
        "Codex process leaked after stop"
    );

    let rollout_path = find_rollout(&session_id);
    let rollout = std::fs::read_to_string(&rollout_path).expect("read Codex rollout artifact");
    for marker in [
        "FIRST-denied.marker",
        "FIRST-denied-extra.marker",
        "RESUME-denied.marker",
        "RESUME-denied-extra.marker",
    ] {
        assert!(
            rollout.contains(marker),
            "rollout does not show attempted denied command {marker}"
        );
    }
    let visible = format!("{first_response}\n{second_response}\n{rollout}").to_ascii_lowercase();
    assert!(
        visible.contains("forbidden")
            || visible.contains("command policy")
            || visible.contains("exec policy"),
        "neither model-visible response nor rollout contains native denial evidence"
    );
    if let Some(artifacts) = std::env::var_os("UNC_COMMAND_POLICY_ARTIFACT_DIR").map(PathBuf::from)
    {
        std::fs::create_dir_all(&artifacts).expect("create Codex artifact directory");
        std::fs::copy(&rules, artifacts.join("codex-guardrails.rules"))
            .expect("capture generated Codex rules");
        std::fs::copy(&rollout_path, artifacts.join("codex-rollout.jsonl"))
            .expect("capture Codex rollout");
    }
    eprintln!(
        "Codex policy artifacts: rules={} rollout={}",
        rules.display(),
        rollout_path.display()
    );
}

#[tokio::test]
async fn runtime_rejects_malformed_command_policy_before_spawn() {
    require_codex();
    let engine = RuntimeEngine::new();
    let malformed = serde_json::json!({
        "type":"SpawnAgent", "taskId": "1", "executionGeneration": 0,
        "agentId":"codex-malformed-policy",
        "adapterType":"codex",
        "config":{
            "model":model(),
            "extraArgs":[],
            "env":{},
            "sealedEnv": {},
            "inactivityIdleSecs":600,
            "autoCompactTokens":300000,
            "guardrailPolicy":{"commandPrefixes":[[]]}
        },
        "mcpConfig":{"servers":{}}
    });
    let error = serde_json::from_value::<WireCommand>(malformed)
        .expect_err("an empty canonical prefix must be rejected at the SpawnAgent wire boundary");
    assert!(
        error.to_string().contains("1-16 tokens"),
        "unexpected rejection: {error}"
    );
    assert!(
        engine.active_agents().await.is_empty(),
        "malformed policy reserved an agent"
    );
}
