//! Live end-to-end coverage for the `OpencodeAuth` command against a real
//! `opencode` install and a real provider.
//!
//! The whole point is the sequence a user actually walks: an agent fails
//! because its provider has no credential, the UI lists the providers, a key
//! is stored, the model catalog picks up the new provider, and a respawned
//! agent completes a turn. Every step before the last one can pass in
//! isolation while the flow as a whole is broken.
//!
//! The key comes from `UNC_OPENCODE_TEST_KEY_FILE` (default `~/.glk`), is
//! never printed, and everything runs under an isolated `XDG_DATA_HOME` so the
//! host's own `auth.json` is neither read nor written.
//!
//! Run with:
//!   OPENCODE_LIVE=1 cargo test --test opencode_auth_e2e -- --ignored --nocapture

use std::collections::HashMap;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use serde_json::Value;
use unc_runtime::adapter::{AdapterCatalog, AdapterInfo};
use unc_runtime::engine::RuntimeEngine;
use unc_runtime::types::{
    AgentError, AgentErrorKind, AgentId, AgentState, Command, McpConfig, OpencodeAuthOp,
    SessionResumePolicy, Signal, SpawnConfig, WorkingActivity,
};

/// A provider with no declared login method, so this exercises the plain
/// api-key write that 211 of the 221 catalog providers need.
const PROVIDER: &str = "zai-coding-plan";
const MODEL: &str = "zai-coding-plan/glm-4.7";

/// A provider refusal that is about the plan's limits rather than its
/// identity.
fn is_quota_refusal(reason: &str) -> bool {
    let lowered = reason.to_lowercase();
    ["usage limit", "quota", "rate limit"]
        .iter()
        .any(|phrase| lowered.contains(phrase))
}

fn live_enabled() -> bool {
    std::env::var("OPENCODE_LIVE").ok().as_deref() == Some("1")
}

/// The key file, or `None` when the host has no credential to test with.
/// Callers skip rather than fail: this test cannot be made to work on a
/// machine that has no key.
fn test_key() -> Option<String> {
    let path = std::env::var_os("UNC_OPENCODE_TEST_KEY_FILE")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".glk")))?;
    let key = std::fs::read_to_string(&path).ok()?.trim().to_string();
    if key.is_empty() {
        return None;
    }
    Some(key)
}

/// An engine whose credential store, helper private data and repos root all
/// live under `dir`.
fn engine(dir: &Path) -> (RuntimeEngine, Arc<AdapterCatalog>) {
    let catalog = Arc::new(AdapterCatalog::new(vec![AdapterInfo {
        id: "opencode".into(),
        name: "OpenCode".into(),
        models: Vec::new(),
    }]));
    let engine = RuntimeEngine::new()
        .with_repos_dir(Some(dir.join("repos")))
        .with_runtime_id(Some("opencode-auth-e2e".into()))
        .with_adapter_catalog(Arc::clone(&catalog));
    (engine, catalog)
}

/// The env map every `OpencodeAuth` op carries, and the one a spawned agent
/// inherits. `XDG_DATA_HOME` is the whole isolation.
fn isolated_env(dir: &Path) -> unc_runtime::kbs::SecretMap {
    HashMap::from([(
        "XDG_DATA_HOME".to_string(),
        dir.join("data").to_string_lossy().to_string().into(),
    )])
}

fn auth_file(dir: &Path) -> PathBuf {
    dir.join("data/opencode/auth.json")
}

async fn auth(engine: &RuntimeEngine, dir: &Path, op: OpencodeAuthOp) -> Value {
    engine
        .handle_command(Command::OpencodeAuth {
            op,
            env: isolated_env(dir),
        })
        .await
        .expect("OpencodeAuth command")
        .expect("OpencodeAuth returns a result")
}

/// One provider row out of a `List` result.
fn row(list: &Value, provider: &str) -> Value {
    list.get("providers")
        .and_then(Value::as_array)
        .expect("providers array")
        .iter()
        .find(|row| row.get("id").and_then(Value::as_str) == Some(provider))
        .unwrap_or_else(|| panic!("provider {provider} missing from the catalog"))
        .clone()
}

async fn spawn(engine: &RuntimeEngine, dir: &Path, id: &AgentId, prompt: Option<&str>) {
    let working_dir = dir.join(format!("work-{}", id.0));
    std::fs::create_dir_all(&working_dir).expect("create working dir");
    engine
        .handle_command(Command::SpawnAgent {
            task_id: "1".into(),
            agent_id: id.clone(),
            adapter: "opencode".into(),
            spawn: Box::new(SpawnConfig {
                model: MODEL.into(),
                working_dir,
                env: isolated_env(dir),
                inactivity_idle_secs: 600,
                ..Default::default()
            }),
            mcp: McpConfig::default(),
            git: None,
            linked_repos: vec![],
            initial_prompt: prompt.map(String::from),
            session_id: None,
            session_resume_policy: SessionResumePolicy::Required,
            fork_from: None,
            project_slug: "unc".to_string(),
            files: Vec::new(),
        })
        .await
        .expect("spawn opencode");
}

async fn stop(engine: &RuntimeEngine, id: &AgentId) {
    engine
        .handle_command(Command::StopAgent {
            agent_id: id.clone(),
            reason: Some("opencode auth e2e cleanup".into()),
            keep_worktree: false,
            expected_execution_generation: None,
            expected_spawn_incarnation_id: None,
        })
        .await
        .expect("stop opencode");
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
                    panic!("spawn failed while waiting for {description}: {error}");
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

#[tokio::test]
#[ignore = "needs a real opencode install, a provider key and network access"]
async fn credential_recovery_from_auth_failure_to_a_completed_turn() {
    if !live_enabled() {
        eprintln!("skip: OPENCODE_LIVE!=1");
        return;
    }
    let Some(key) = test_key() else {
        eprintln!("skip: no key file (set UNC_OPENCODE_TEST_KEY_FILE or create ~/.glk)");
        return;
    };

    let dir = tempfile::tempdir().expect("create isolated XDG_DATA_HOME");
    let dir = dir.path();
    let (engine, catalog) = engine(dir);
    let mut signals = engine.subscribe_signals();

    // 1. The agent fails because its provider has no credential. This is the
    //    reclassified error: opencode says "Model not found", and without the
    //    aggregator override the recovery panel would never appear.
    let failing = AgentId::new("opencode-auth-missing");
    spawn(&engine, dir, &failing, None).await;
    // The provider is missing from the provider map, so nothing fails until a
    // prompt actually tries to resolve the model.
    wait_for(
        &mut signals,
        Duration::from_secs(120),
        "Idle before the first prompt",
        |signal| {
            matches!(
                signal,
                Signal::AgentStateChanged {
                    agent_id,
                    new_state: AgentState::Idle,
                    ..
                } if agent_id == &failing
            )
        },
    )
    .await;
    engine
        .handle_command(Command::SendInput {
            agent_id: failing.clone(),
            text: "Reply with the word ready.".into(),
            triggering_event_id: None,
            delivery_attempt_id: None,
            expected_execution_generation: 0,
            expected_spawn_incarnation_id: uuid::Uuid::nil(),
            review_head_sha: None,
        })
        .await
        .expect("send prompt to the uncredentialed agent");
    wait_for(
        &mut signals,
        Duration::from_secs(120),
        "Errored(AuthFailure) for a provider with no credential",
        |signal| {
            matches!(
                signal,
                Signal::AgentStateChanged {
                    agent_id,
                    new_state: AgentState::Errored(AgentError {
                        kind: AgentErrorKind::AuthFailure,
                        ..
                    }),
                    ..
                } if agent_id == &failing
            )
        },
    )
    .await;

    // The agent has to STAY alive and errored: the recovery panel attaches to
    // a live agent, and an `AgentExited` here would make the control plane
    // clear `errorType` and read the whole thing as a crash.
    let quiet = tokio::time::Instant::now() + Duration::from_secs(5);
    while tokio::time::Instant::now() < quiet {
        if let Ok(Ok(Signal::AgentExited { agent_id, .. })) =
            tokio::time::timeout(Duration::from_millis(200), signals.recv()).await
        {
            assert_ne!(
                agent_id, failing,
                "a missing credential must not tear the agent down"
            );
        }
    }
    stop(&engine, &failing).await;

    // 2. The provider is in the catalog, unconnected, with nothing to log in
    //    with.
    let list = auth(&engine, dir, OpencodeAuthOp::List).await;
    assert_eq!(list.get("status").and_then(Value::as_str), Some("ok"));
    assert_eq!(list.get("authContent"), Some(&Value::Null));
    let before = row(&list, PROVIDER);
    assert_eq!(
        before.get("connected").and_then(Value::as_bool),
        Some(false)
    );
    assert_eq!(before.get("source").and_then(Value::as_str), Some("none"));
    assert_eq!(
        before
            .get("methods")
            .and_then(Value::as_array)
            .map(Vec::len),
        Some(0),
        "{PROVIDER} declares no login method, so the UI shows the bare key form"
    );

    // 3. Storing the key writes one 0600 entry and flips the provider to
    //    connected on the SAME helper process.
    let stored = auth(
        &engine,
        dir,
        OpencodeAuthOp::SetApiKey {
            provider: PROVIDER.into(),
            key: key.clone().into(),
            metadata: HashMap::new(),
        },
    )
    .await;
    assert_eq!(
        stored.get("status").and_then(Value::as_str),
        Some("ok"),
        "SetApiKey was refused: {stored}"
    );

    let path = auth_file(dir);
    let mode = std::fs::metadata(&path)
        .expect("auth.json exists")
        .permissions()
        .mode()
        & 0o777;
    assert_eq!(mode, 0o600, "auth.json must stay owner-only");
    let on_disk: Value =
        serde_json::from_str(&std::fs::read_to_string(&path).expect("read auth.json"))
            .expect("auth.json parses");
    let entries = on_disk.as_object().expect("auth.json is an object");
    assert_eq!(
        entries.keys().collect::<Vec<_>>(),
        vec![PROVIDER],
        "only the provider just written may be present"
    );
    assert_eq!(
        entries[PROVIDER].get("type").and_then(Value::as_str),
        Some("api")
    );

    let list = auth(&engine, dir, OpencodeAuthOp::List).await;
    let after = row(&list, PROVIDER);
    assert_eq!(after.get("connected").and_then(Value::as_bool), Some(true));
    assert_eq!(after.get("source").and_then(Value::as_str), Some("file"));
    assert_eq!(
        after.get("credentialType").and_then(Value::as_str),
        Some("api")
    );

    // 4. The models reach the shared catalog, which is what the handshake and
    //    the next spawn read.
    let refreshed = auth(
        &engine,
        dir,
        OpencodeAuthOp::RefreshModels {
            changed_provider: Some(PROVIDER.into()),
        },
    )
    .await;
    let summary = refreshed.get("models").expect("models summary");
    let ids: Vec<&str> = summary
        .get("entries")
        .and_then(Value::as_array)
        .expect("model entries")
        .iter()
        .filter_map(|entry| entry.get("id").and_then(Value::as_str))
        .collect();
    assert!(
        ids.contains(&MODEL),
        "{MODEL} missing from the refreshed models: {ids:?}"
    );
    assert!(
        catalog.context_length("opencode", MODEL).is_some(),
        "the engine catalog must resolve the new model's context length"
    );

    // 5. A respawned agent uses the credential and finishes a turn. The
    //    original process could not: `Provider.list()` is cached per process.
    let working = AgentId::new("opencode-auth-recovered");
    spawn(&engine, dir, &working, None).await;
    wait_for(
        &mut signals,
        Duration::from_secs(120),
        "Idle after the credential was stored",
        |signal| {
            matches!(
                signal,
                Signal::AgentStateChanged {
                    agent_id,
                    new_state: AgentState::Idle,
                    ..
                } if agent_id == &working
            )
        },
    )
    .await;
    engine
        .handle_command(Command::SendInput {
            agent_id: working.clone(),
            text: "Reply with the single word: authenticated".into(),
            triggering_event_id: None,
            delivery_attempt_id: None,
            expected_execution_generation: 0,
            expected_spawn_incarnation_id: uuid::Uuid::nil(),
            review_head_sha: None,
        })
        .await
        .expect("send prompt");
    // Either outcome proves the stored credential was accepted. A quota or
    // usage-limit reply comes back only from an AUTHENTICATED request: a bad
    // key answers 401, which the runtime reports as `AuthFailure` instead. So
    // a coding plan that has hit its window still exercises the whole flow,
    // and the test does not depend on the plan having quota left.
    let outcome = wait_for(
        &mut signals,
        Duration::from_secs(180),
        "a reply, or a quota refusal that only an authenticated request earns",
        |signal| match signal {
            Signal::AgentMessage { agent_id, text, .. } => {
                agent_id == &working && text.to_lowercase().contains("authenticated")
            }
            Signal::AgentStateChanged {
                agent_id,
                new_state: AgentState::Working(Some(WorkingActivity::Retrying { reason, .. })),
                ..
            } => agent_id == &working && is_quota_refusal(reason),
            _ => false,
        },
    )
    .await;
    if let Signal::AgentStateChanged { .. } = &outcome {
        eprintln!(
            "note: the provider answered with a quota limit, which still proves the \
             credential authenticated"
        );
    }
    stop(&engine, &working).await;

    // 6. Logout removes the entry, and the provider goes back to unconnected.
    let out = auth(
        &engine,
        dir,
        OpencodeAuthOp::Logout {
            provider: PROVIDER.into(),
        },
    )
    .await;
    assert_eq!(
        out.get("status").and_then(Value::as_str),
        Some("ok"),
        "Logout was refused: {out}"
    );
    let on_disk: Value =
        serde_json::from_str(&std::fs::read_to_string(&path).expect("read auth.json"))
            .expect("auth.json parses");
    assert!(
        on_disk.get(PROVIDER).is_none(),
        "the entry must be gone after logout"
    );
    let list = auth(&engine, dir, OpencodeAuthOp::List).await;
    let gone = row(&list, PROVIDER);
    assert_eq!(gone.get("connected").and_then(Value::as_bool), Some(false));
    assert_eq!(gone.get("source").and_then(Value::as_str), Some("none"));
    assert!(
        !std::fs::read_to_string(&path)
            .unwrap_or_default()
            .contains(&key),
        "the key must not survive logout"
    );

    // Takes the auth helper's process group with it. Without this a green run
    // still leaves an `opencode serve` holding a copy of the store: the
    // launcher's parent-death signal does not reach the worker it hands off
    // to.
    engine.stop_all_agents().await;
}
