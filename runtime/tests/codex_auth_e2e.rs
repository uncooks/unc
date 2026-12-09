//! End-to-end authentication coverage for the real Codex CLI.
//!
//! The test first proves that the host's existing Codex login, copied into a
//! temporary `CODEX_HOME`, can complete a turn. It then switches the test process to an isolated `CODEX_HOME`
//! containing a deliberately invalid API key and verifies that the runtime
//! classifies the rejected request as `AgentErrorKind::AuthFailure`.
//!
//! The real Codex home is never modified.
//!
//! Run with:
//!   CODEX_LIVE=1 cargo test --test codex_auth_e2e -- --ignored --nocapture

#[path = "support/codex_live.rs"]
mod codex_live;
#[allow(dead_code)]
#[path = "support/execution_identity.rs"]
mod execution_identity;

use std::ffi::OsString;
use std::io::Write;
use std::process::{Command as ProcessCommand, Stdio};
use std::time::Duration;

use codex_live::{codex_model, live_enabled, CodexHome, LiveEngine};
use execution_identity::ExecutionIdentity;
use unc_runtime::engine::RuntimeEngine;
use unc_runtime::types::{
    AgentError, AgentErrorKind, AgentId, AgentState, Command, McpConfig, Signal, SpawnConfig,
};

struct EnvGuard {
    saved: Vec<(&'static str, Option<OsString>)>,
}

impl EnvGuard {
    fn isolated_codex_home(path: &std::path::Path) -> Self {
        let keys = ["CODEX_HOME", "OPENAI_API_KEY", "CODEX_API_KEY"];
        let saved = keys
            .into_iter()
            .map(|key| (key, std::env::var_os(key)))
            .collect();

        std::env::set_var("CODEX_HOME", path);
        std::env::remove_var("OPENAI_API_KEY");
        std::env::remove_var("CODEX_API_KEY");
        Self { saved }
    }
}

impl Drop for EnvGuard {
    fn drop(&mut self) {
        for (key, value) in self.saved.drain(..) {
            match value {
                Some(value) => std::env::set_var(key, value),
                None => std::env::remove_var(key),
            }
        }
    }
}

fn install_invalid_api_key(codex_home: &std::path::Path) {
    let mut child = ProcessCommand::new("codex")
        .args(["login", "--with-api-key"])
        .env("CODEX_HOME", codex_home)
        .env_remove("OPENAI_API_KEY")
        .env_remove("CODEX_API_KEY")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("start `codex login --with-api-key`");

    child
        .stdin
        .take()
        .expect("Codex login stdin")
        .write_all(b"sk-intentionally-invalid-for-unc-e2e\n")
        .expect("write invalid test API key");

    let output = child.wait_with_output().expect("wait for Codex login");
    assert!(
        output.status.success(),
        "Codex CLI refused the isolated test credential: {}",
        String::from_utf8_lossy(&output.stderr)
    );
}

async fn spawn_codex(engine: &RuntimeEngine, agent_id: &AgentId, identity: ExecutionIdentity) {
    engine
        .handle_command(Command::SpawnAgent {
            task_id: "1".into(),
            agent_id: agent_id.clone(),
            adapter: "codex".into(),
            spawn: Box::new(SpawnConfig {
                model: codex_model(),
                execution_generation: Some(identity.generation),
                spawn_incarnation_id: Some(identity.incarnation_id),
                working_dir: "/tmp".into(),
                inactivity_idle_secs: 600,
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
        .expect("spawn Codex");
}

async fn wait_for(
    signals: &mut tokio::sync::broadcast::Receiver<Signal>,
    timeout: Duration,
    description: &str,
    matches: impl Fn(&Signal) -> bool,
) -> Signal {
    let deadline = tokio::time::Instant::now() + timeout;
    let mut collected = Vec::new();
    while tokio::time::Instant::now() < deadline {
        match tokio::time::timeout(Duration::from_millis(300), signals.recv()).await {
            Ok(Ok(signal)) => {
                if let Signal::SpawnFailed { error, .. } = &signal {
                    panic!("Codex spawn failed while waiting for {description}: {error}");
                }
                let matched = matches(&signal);
                collected.push(signal.clone());
                if matched {
                    return signal;
                }
            }
            Ok(Err(error)) => panic!("signal channel closed: {error}"),
            Err(_) => {}
        }
    }
    panic!("timed out waiting for {description}; signals: {collected:#?}");
}

async fn stop_codex(engine: &RuntimeEngine, agent_id: &AgentId, identity: ExecutionIdentity) {
    engine
        .handle_command(Command::StopAgent {
            agent_id: agent_id.clone(),
            reason: Some("Codex auth E2E cleanup".into()),
            keep_worktree: false,
            expected_execution_generation: Some(identity.generation),
            expected_spawn_incarnation_id: Some(identity.incarnation_id),
        })
        .await
        .expect("stop Codex");
}

#[tokio::test]
#[ignore = "requires real Codex CLI, existing credentials, and network access"]
async fn authorized_session_and_invalid_key_auth_failure() {
    if !live_enabled() {
        eprintln!("skip: CODEX_LIVE!=1");
        return;
    }

    // Phase 1: the host's current Codex authentication completes a real turn.
    let authorized_home = CodexHome::isolated().await;
    let authorized_engine = LiveEngine::new(authorized_home.path()).await;
    let authorized_identity = ExecutionIdentity::new();
    let mut authorized_signals = authorized_engine.subscribe_signals();
    let authorized_id = AgentId::new("codex-auth-valid");
    spawn_codex(&authorized_engine, &authorized_id, authorized_identity).await;

    wait_for(
        &mut authorized_signals,
        Duration::from_secs(60),
        "authorized Codex idle state",
        |signal| {
            matches!(
                signal,
                Signal::AgentStateChanged {
                    agent_id,
                    new_state: AgentState::Idle,
                    ..
                } if agent_id == &authorized_id
            )
        },
    )
    .await;

    authorized_engine
        .handle_command(Command::SendInput {
            agent_id: authorized_id.clone(),
            text: "Reply with the single word: authenticated".into(),
            triggering_event_id: None,
            delivery_attempt_id: None,
            expected_execution_generation: authorized_identity.generation,
            expected_spawn_incarnation_id: authorized_identity.incarnation_id,
            review_head_sha: None,
        })
        .await
        .expect("send authorized prompt");

    wait_for(
        &mut authorized_signals,
        Duration::from_secs(30),
        "authorized Codex working state",
        |signal| {
            matches!(
                signal,
                Signal::AgentStateChanged {
                    agent_id,
                    new_state: AgentState::Working(_),
                    ..
                } if agent_id == &authorized_id
            )
        },
    )
    .await;

    wait_for(
        &mut authorized_signals,
        Duration::from_secs(120),
        "authorized Codex response",
        |signal| {
            matches!(
                signal,
                Signal::AgentMessage { agent_id, text, .. }
                    if agent_id == &authorized_id
                        && text.to_lowercase().contains("authenticated")
            )
        },
    )
    .await;
    stop_codex(&authorized_engine, &authorized_id, authorized_identity).await;

    // Phase 2: an empty isolated home must start the real browser auth flow and
    // surface the URL before any credential is entered.
    {
        let empty_home = tempfile::tempdir().expect("create empty CODEX_HOME");
        let _env = EnvGuard::isolated_codex_home(empty_home.path());
        let auth_engine = RuntimeEngine::new();
        let mut auth_signals = auth_engine.subscribe_signals();
        auth_engine
            .handle_command(Command::AuthenticateCLI {
                adapter_type: "codex".into(),
                credentials: None,
            })
            .await
            .expect("start Codex browser auth");

        let auth_required = wait_for(
            &mut auth_signals,
            Duration::from_secs(60),
            "Codex AuthRequired URL",
            |signal| {
                matches!(
                    signal,
                    Signal::AuthRequired {
                        adapter_type,
                        url: Some(_),
                        needs_code: false,
                        code: None,
                    } if adapter_type == "codex"
                )
            },
        )
        .await;
        match auth_required {
            Signal::AuthRequired { url: Some(url), .. } => {
                assert!(url.starts_with("http"), "unexpected auth URL: {url}");
            }
            other => panic!("expected AuthRequired with URL, got {other:?}"),
        }

        auth_engine
            .handle_command(Command::ProvideAuthInput {
                adapter_type: "codex".into(),
                input: "cancel".into(),
            })
            .await
            .expect("cancel Codex browser auth");
        wait_for(
            &mut auth_signals,
            Duration::from_secs(5),
            "cancelled Codex AuthFailed",
            |signal| {
                matches!(
                    signal,
                    Signal::AuthFailed {
                        adapter_type,
                        error,
                    } if adapter_type == "codex" && error.contains("cancelled")
                )
            },
        )
        .await;
    }

    // Phase 3: an isolated home with a fake key must surface the auth-specific
    // runtime state used by the Codex recovery UI.
    let isolated_home = tempfile::tempdir().expect("create isolated CODEX_HOME");
    install_invalid_api_key(isolated_home.path());
    let _env = EnvGuard::isolated_codex_home(isolated_home.path());

    // Built after the switch: the engine root, the CLI and the durable store
    // all use the invalid-key home.
    let invalid_engine = LiveEngine::new(isolated_home.path()).await;
    let invalid_identity = ExecutionIdentity::new();
    let mut invalid_signals = invalid_engine.subscribe_signals();
    let invalid_id = AgentId::new("codex-auth-invalid");
    spawn_codex(&invalid_engine, &invalid_id, invalid_identity).await;

    wait_for(
        &mut invalid_signals,
        Duration::from_secs(60),
        "invalid-key Codex idle state",
        |signal| {
            matches!(
                signal,
                Signal::AgentStateChanged {
                    agent_id,
                    new_state: AgentState::Idle,
                    ..
                } if agent_id == &invalid_id
            )
        },
    )
    .await;

    invalid_engine
        .handle_command(Command::SendInput {
            agent_id: invalid_id.clone(),
            text: "Reply with hello.".into(),
            triggering_event_id: None,
            delivery_attempt_id: None,
            expected_execution_generation: invalid_identity.generation,
            expected_spawn_incarnation_id: invalid_identity.incarnation_id,
            review_head_sha: None,
        })
        .await
        .expect("send invalid-key prompt");

    wait_for(
        &mut invalid_signals,
        Duration::from_secs(30),
        "invalid-key Codex working state",
        |signal| {
            matches!(
                signal,
                Signal::AgentStateChanged {
                    agent_id,
                    new_state: AgentState::Working(_),
                    ..
                } if agent_id == &invalid_id
            )
        },
    )
    .await;

    wait_for(
        &mut invalid_signals,
        Duration::from_secs(60),
        "AgentStateChanged::Errored(AuthFailure)",
        |signal| {
            matches!(
                signal,
                Signal::AgentStateChanged {
                    agent_id,
                    new_state: AgentState::Errored(AgentError { kind: AgentErrorKind::AuthFailure, .. }),
                    ..
                } if agent_id == &invalid_id
            )
        },
    )
    .await;
    stop_codex(&invalid_engine, &invalid_id, invalid_identity).await;
}
