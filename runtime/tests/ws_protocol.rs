use std::sync::Arc;
use std::time::Duration;

use tokio::sync::watch;

use unc_runtime::wire::{
    WireAgentState, WireSignal, PROTOCOL_VERSION, RUNTIME_ALREADY_CONNECTED_CLOSE_CODE,
};
use unc_runtime::ws_client::{
    config::AdapterInfo, DrainOutcome, WsClient, WsClientConfig, DEFAULT_CONNECT_TIMEOUT,
    DEFAULT_PING_INTERVAL,
};
use unc_runtime::RuntimeEngine;

#[path = "support/ws_protocol.rs"]
mod ws_support;
use ws_support::*;

/// Minimal axum handler: always responds 200 OK with a JSON body.
async fn stub_mcp_ok() -> (axum::http::StatusCode, &'static str) {
    (axum::http::StatusCode::OK, r#"{"ok":true}"#)
}

/// Start a tiny HTTP server that accepts all requests and returns 200 OK.
/// Returns `(port, shutdown_tx)`.
async fn start_stub_mcp_server() -> (u16, watch::Sender<bool>) {
    let app = axum::Router::new().fallback(stub_mcp_ok);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    tokio::spawn(async move {
        let mut rx = shutdown_rx;
        axum::serve(listener, app)
            .with_graceful_shutdown(async move {
                let _ = rx.wait_for(|v| *v).await;
            })
            .await
            .ok();
    });
    tokio::time::sleep(Duration::from_millis(50)).await;
    (port, shutdown_tx)
}

/// Like `create_client` but sets `mcp_url` so the WS client will start an
/// MCP proxy for any `SpawnAgent` carrying `UNC_MCP_SESSION_TOKEN`.
fn create_client_with_mcp(
    port: u16,
    mcp_url: url::Url,
    engine: Arc<RuntimeEngine>,
    shutdown_rx: watch::Receiver<bool>,
) -> TestWsClient {
    let guard = fixture_workdir();
    let workdir = guard.path().to_path_buf();
    let config = WsClientConfig {
        url: url::Url::parse(&format!("ws://127.0.0.1:{port}/ws/runtime")).unwrap(),
        runtime_id: "01TEST00000000000000000000".into(),
        api_key: "test-api-key".into(),
        attestation_mode: Default::default(),
        kbs_url: None,
        version: "0.1.0-test".into(),
        adapter_catalog: std::sync::Arc::new(unc_runtime::adapter::AdapterCatalog::new(vec![
            AdapterInfo {
                id: "mock".into(),
                name: "Mock".into(),
                models: vec![unc_runtime::types::ModelEntry {
                    tier: None,
                    family: None,
                    version: None,
                    label: None,
                    resolves_to: None,
                    id: "mock-model".into(),
                    context_length: None,
                    output_limit: None,
                    efforts: vec![],
                }],
            },
        ])),
        supports_opencode_auth: false,
        mcp_url: Some(mcp_url),
        allow_stdio_mcp: false,
        stdio_mcp_launchers: Default::default(),
        upstream_transport: Default::default(),
        codex_home: workdir.join("codex-home"),
        workdir,
        repos_dir: None,
        ping_interval: DEFAULT_PING_INTERVAL,
        connect_timeout: DEFAULT_CONNECT_TIMEOUT,
    };
    fixture_client(WsClient::new(config, engine, shutdown_rx), guard)
}

// -------------------------------------------------------------------------
// Tests
// --------------------------------------------------------------------------

const BASE_CAPABILITIES: &[&str] = &[
    "guarded_feedback_v1",
    "spawn-continue-input-v1",
    "repository-bound-reads-v1",
    "pinned-publication-v1",
    "pinned-merge-v1",
    "pinned-lineage-v1",
    "repository-bound-hooks-v1",
    "repository-editor-reads-v1",
    "pinned_push_v1",
    "gitlab-ci-proof-v2",
    "gitlab-ci-proof-v5",
    "gitlab-ci-proof-v6",
    "settings-branch-proof-v1",
    "repository-bound-branches-v1",
    "pinned-start-branch-check-v1",
    "github-branch-policy-evidence-v1",
    "branch-rule-credentials-v1",
];

#[tokio::test]
async fn handshake_and_active_agents() {
    let mut mock = MockControlPlane::start().await;
    let engine =
        Arc::new(RuntimeEngine::new().with_repos_dir(Some(tempfile::tempdir().unwrap().keep())));
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let client = create_client(mock.port, engine, shutdown_rx);

    let client_handle = tokio::spawn(async move { client.run().await });

    // Expect Handshake signal.
    let sig = mock.recv_signal(T).await.expect("expected Handshake");
    let handshake_connection_id = match sig {
        WireSignal::Handshake {
            connection_id,
            runtime_id,
            admission:
                unc_runtime::kbs::client::HandshakeAdmission::Local {
                    admission_token, ..
                },
            version,
            available_adapters,
            capacity,
            capabilities,
            ..
        } => {
            assert_eq!(runtime_id, "01TEST00000000000000000000");
            assert!(admission_token.split('.').count() == 3);
            assert_eq!(version, "0.1.0-test");
            assert_eq!(capabilities, BASE_CAPABILITIES);
            assert_eq!(available_adapters.len(), 1);
            assert_eq!(available_adapters[0].id, "claude");
            assert_eq!(
                available_adapters[0].models[0].efforts,
                vec!["low".to_string(), "medium".to_string(), "high".to_string()]
            );
            assert!(
                available_adapters[0].models[2].efforts.is_empty(),
                "haiku fixture has no effort setting"
            );
            // Detection should succeed on any real host; guard against a
            // panic rather than asserting Some, since sandboxed CI hosts
            // could plausibly fail `available_parallelism()`.
            if let Some(cap) = capacity {
                assert!(cap.cpu_cores > 0);
            }
            connection_id
        }
        other => panic!("expected Handshake, got {other:?}"),
    };

    // Expect ActiveAgents signal (empty).
    let sig = mock.recv_signal(T).await.expect("expected ActiveAgents");
    match sig {
        WireSignal::ActiveAgents {
            connection_id,
            stream_epoch,
            state_sequence_high_water,
            snapshot_digest,
            agents,
        } => {
            assert_eq!(connection_id, handshake_connection_id);
            assert!(agents.is_empty(), "expected empty active agents");
            assert_eq!(
                snapshot_digest,
                unc_runtime::wire::active_agents_snapshot_digest(
                    &agents,
                    stream_epoch,
                    state_sequence_high_water,
                )
            );
        }
        other => panic!("expected ActiveAgents, got {other:?}"),
    }

    let handshake_envelope = mock
        .recv_signal_envelope(T)
        .await
        .expect("expected Handshake envelope");
    let active_envelope = mock
        .recv_signal_envelope(T)
        .await
        .expect("expected ActiveAgents envelope");
    assert_eq!(envelope_signal_type(&handshake_envelope), "Handshake");
    assert_eq!(envelope_signal_type(&active_envelope), "ActiveAgents");
    let _ = envelope_signal_id(&handshake_envelope);
    let _ = envelope_signal_id(&active_envelope);
    assert_eq!(
        envelope_connection_id(&handshake_envelope),
        envelope_connection_id(&active_envelope)
    );
    let (stream_epoch, high_water) = envelope_stream_barrier(&active_envelope);
    let empty_digest =
        unc_runtime::wire::active_agents_snapshot_digest(&[], stream_epoch, high_water);
    assert_snapshot_digest(&active_envelope, empty_digest.as_str());

    let _ = shutdown_tx.send(true);
    let _ = tokio::time::timeout(Duration::from_secs(3), client_handle).await;
    mock.shutdown().await;
}

#[tokio::test]
async fn spawn_agent_command_flow() {
    let mut mock = MockControlPlane::start().await;
    let engine =
        Arc::new(RuntimeEngine::new().with_repos_dir(Some(tempfile::tempdir().unwrap().keep())));
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let client = create_client(mock.port, engine, shutdown_rx);

    let client_handle = tokio::spawn(async move { client.run().await });

    // Wait for handshake + active agents.
    let _ = mock.recv_signal(T).await; // Handshake
    let _ = mock.recv_signal(T).await; // ActiveAgents

    // Send SpawnAgent command with mock adapter.

    mock.send_command_json(
        serde_json::json!({
            "type": "SpawnAgent", "taskId": "1",
            "agentId": "100",
            "executionGeneration": 7,
            "adapterType": "mock",
            "projectSlug": "unc",
            "files": [],
            "config": {
                "model": "sonnet",
                "extraArgs": [],
                "env": {},
                "sealedEnv": {},
                "guardrailPolicy": {"commandPrefixes": []},
                "inactivityIdleSecs": 3600,
                "autoCompactTokens": 300000
            },
            "mcpConfig": { "servers": {} },
            "initialPrompt": "hello"
        }),
        "cmd-spawn-1",
    );

    // Expect CommandAck (accepted).
    let ack = mock.recv_ack(T).await.expect("expected ack");
    assert!(ack.accepted, "spawn should be accepted: {:?}", ack.error);
    assert_eq!(ack.command_id, "cmd-spawn-1");

    // Expect AgentSpawned signal.
    let mut saw_spawned = false;
    let mut saw_idle = false;
    let deadline = tokio::time::Instant::now() + AGENT_IDLE_TIMEOUT;

    while tokio::time::Instant::now() < deadline {
        match mock.recv_signal(Duration::from_millis(500)).await {
            Some(WireSignal::AgentSpawned {
                agent_id,
                execution_generation,
                pid,
                ..
            }) => {
                assert_eq!(agent_id, "100");
                assert_eq!(execution_generation, Some(7));
                assert!(pid > 0);
                saw_spawned = true;
            }
            Some(WireSignal::AgentStateChanged {
                agent_id,
                execution_generation,
                state,
                ..
            }) => {
                assert_eq!(agent_id, "100");
                assert_eq!(execution_generation, Some(7));
                if matches!(state, WireAgentState::Idle) {
                    saw_idle = true;
                }
            }
            Some(_) => {}
            None => {}
        }
        if saw_spawned && saw_idle {
            break;
        }
    }

    assert!(saw_spawned, "expected AgentSpawned signal");
    assert!(saw_idle, "expected Idle state change");

    let _ = shutdown_tx.send(true);
    let _ = tokio::time::timeout(Duration::from_secs(3), client_handle).await;
    mock.shutdown().await;
}

#[tokio::test]
async fn send_input_command_flow() {
    let mut mock = MockControlPlane::start().await;
    let engine =
        Arc::new(RuntimeEngine::new().with_repos_dir(Some(tempfile::tempdir().unwrap().keep())));
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let client = create_client(mock.port, engine, shutdown_rx);

    let client_handle = tokio::spawn(async move { client.run().await });

    // Wait for handshake + active agents.
    let _ = mock.recv_signal(T).await;
    let _ = mock.recv_signal(T).await;

    // Spawn a mock agent first.

    mock.send_command_json(
        serde_json::json!({
            "type": "SpawnAgent", "taskId": "1",
            "agentId": "200",
            "executionGeneration": 0,
            "spawnIncarnationId": "550e8400-e29b-41d4-a716-446655440200",
            "adapterType": "mock",
            "config": {
                "model": "sonnet",
                "extraArgs": [],
                "env": {},
                "sealedEnv": {},
                "guardrailPolicy": {"commandPrefixes": []},
                "inactivityIdleSecs": 3600,
                "autoCompactTokens": 300000
            },
            "mcpConfig": { "servers": {} },
            "initialPrompt": "hello"
        }),
        "cmd-spawn-2",
    );
    let _ = mock.recv_ack(T).await;

    // Wait for the agent's first debounced Idle signal.
    let deadline = tokio::time::Instant::now() + AGENT_IDLE_TIMEOUT;
    let mut idle = false;
    while tokio::time::Instant::now() < deadline {
        if let Some(WireSignal::AgentStateChanged {
            state: WireAgentState::Idle,
            ..
        }) = mock.recv_signal(Duration::from_millis(500)).await
        {
            idle = true;
            break;
        }
    }
    assert!(idle, "agent should reach idle");

    // Send input.
    mock.send_command_json(
        serde_json::json!({
            "type": "SendInput",
            "agentId": "200",
            "text": "test input",
            "expectedExecutionGeneration": 0,
            "expectedSpawnIncarnationId": "550e8400-e29b-41d4-a716-446655440200"
        }),
        "cmd-input-1",
    );

    let ack = mock.recv_ack(T).await.expect("expected ack for input");
    assert!(ack.accepted);

    // Expect InputSent signal.
    let mut saw_input_sent = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    while tokio::time::Instant::now() < deadline {
        if let Some(WireSignal::InputSent { agent_id, text, .. }) =
            mock.recv_signal(Duration::from_millis(500)).await
        {
            assert_eq!(agent_id, "200");
            assert_eq!(text, "test input");
            saw_input_sent = true;
            break;
        }
    }
    assert!(saw_input_sent, "expected InputSent signal");

    let _ = shutdown_tx.send(true);
    let _ = tokio::time::timeout(Duration::from_secs(3), client_handle).await;
    mock.shutdown().await;
}

#[tokio::test]
async fn stop_agent_command_flow() {
    let mut mock = MockControlPlane::start().await;
    let engine =
        Arc::new(RuntimeEngine::new().with_repos_dir(Some(tempfile::tempdir().unwrap().keep())));
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let client = create_client(mock.port, engine, shutdown_rx);

    let client_handle = tokio::spawn(async move { client.run().await });

    // Handshake.
    assert!(matches!(
        mock.recv_signal(T).await,
        Some(WireSignal::Handshake { .. })
    ));
    assert!(matches!(
        mock.recv_signal(T).await,
        Some(WireSignal::ActiveAgents { .. })
    ));

    // Spawn a mock agent.

    mock.send_command_json(
        serde_json::json!({
            "type": "SpawnAgent", "taskId": "1",
            "agentId": "300",
            "spawnIncarnationId": "550e8400-e29b-41d4-a716-446655440300",
            "adapterType": "mock",
            "config": {
                "model": "sonnet",
                "extraArgs": [],
                "env": {},
                "sealedEnv": {},
                "guardrailPolicy": {"commandPrefixes": []},
                "inactivityIdleSecs": 3600,
                "autoCompactTokens": 300000
            },
            "mcpConfig": { "servers": {} }
        }),
        "cmd-spawn-3",
    );
    let spawn_ack = mock.recv_ack(T).await.expect("expected spawn ACK");
    assert_eq!(spawn_ack.command_id, "cmd-spawn-3");
    assert!(spawn_ack.accepted);

    // Stop an installed process. Idle debounce is a separate supervisor contract.
    tokio::time::timeout(T, async {
        loop {
            if let Some(WireSignal::AgentSpawned { agent_id, .. }) = mock.recv_signal(T).await {
                assert_eq!(agent_id, "300");
                break;
            }
        }
    })
    .await
    .expect("expected AgentSpawned before StopAgent");

    // Stop the agent.
    mock.send_command_json(
        serde_json::json!({
            "type": "StopAgent",
            "agentId": "300",
            "expectedExecutionGeneration": 0,
            "expectedSpawnIncarnationId": "550e8400-e29b-41d4-a716-446655440300"
        }),
        "cmd-stop-1",
    );

    let ack = mock.recv_ack(T).await.expect("expected ack for stop");
    assert_eq!(ack.command_id, "cmd-stop-1");
    assert!(ack.accepted);

    // Expect AgentExited signal.
    let mut saw_exited = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while tokio::time::Instant::now() < deadline {
        if let Some(WireSignal::AgentExited { agent_id, .. }) =
            mock.recv_signal(Duration::from_millis(500)).await
        {
            assert_eq!(agent_id, "300");
            saw_exited = true;
            break;
        }
    }
    assert!(saw_exited, "expected AgentExited signal");

    let _ = shutdown_tx.send(true);
    let _ = tokio::time::timeout(Duration::from_secs(3), client_handle).await;
    mock.shutdown().await;
}

#[tokio::test]
async fn reconnect_with_active_agents() {
    let mut mock = MockControlPlane::start().await;
    let engine =
        Arc::new(RuntimeEngine::new().with_repos_dir(Some(tempfile::tempdir().unwrap().keep())));
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let client = create_client(mock.port, engine.clone(), shutdown_rx);

    let client_handle = tokio::spawn(async move { client.run().await });

    // Handshake.
    let _ = mock.recv_signal(T).await;
    let _ = mock.recv_signal(T).await;

    // Spawn agent.

    mock.send_command_json(
        serde_json::json!({
            "type": "SpawnAgent", "taskId": "1",
            "agentId": "400",
            "adapterType": "mock",
            "config": {
                "model": "sonnet",
                "extraArgs": [],
                "env": {},
                "sealedEnv": {},
                "guardrailPolicy": {"commandPrefixes": []},
                "inactivityIdleSecs": 3600,
                "autoCompactTokens": 300000
            },
            "mcpConfig": { "servers": {} },
            "initialPrompt": "hello"
        }),
        "cmd-spawn-4",
    );
    let _ = mock.recv_ack(T).await;

    // Wait for idle.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while tokio::time::Instant::now() < deadline {
        if let Some(WireSignal::AgentStateChanged {
            state: WireAgentState::Idle,
            ..
        }) = mock.recv_signal(Duration::from_millis(500)).await
        {
            break;
        }
    }

    // Verify engine still has the agent.
    let agents = engine.active_agents().await;
    assert_eq!(agents.len(), 1, "agent should still be running");

    // Shut down the mock server (simulating a disconnect).
    mock.shutdown().await;

    // Give the WS client time to notice the disconnect.
    tokio::time::sleep(Duration::from_millis(500)).await;

    // Start a new mock server on the SAME port (to simulate reconnect).
    // Note: we can't guarantee the same port, so we use a new client instead.
    // Instead, shut down the client and verify it tried to reconnect.
    // For this test, we just verify the client doesn't crash and the agent is still alive.

    let agents = engine.active_agents().await;
    assert_eq!(agents.len(), 1, "agent should survive WS disconnect");

    let _ = shutdown_tx.send(true);
    let _ = tokio::time::timeout(Duration::from_secs(5), client_handle).await;
}

// Durable frames remain on disk until the mock returns a matching signalAck.
// These integration tests prove session ordering and resend after a genuine
// failed pre-send; the 8,193-entry unit test additionally pins process-restart
// identity, FIFO replay, and constant-memory draining.
#[tokio::test]
async fn disconnected_spawn_failure_is_buffered_with_session_identity() {
    use unc_runtime::types::{AgentId, Command, McpConfig, SpawnConfig};

    let mut mock = MockControlPlane::start().await;
    let repos = tempfile::tempdir().unwrap();
    let engine = Arc::new(RuntimeEngine::new().with_repos_dir(Some(repos.path().to_path_buf())));

    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let client = create_client(mock.port, engine.clone(), shutdown_rx);
    let client_handle = tokio::spawn(async move { client.run().await });

    let first_handshake = mock
        .recv_signal_envelope(T)
        .await
        .expect("expected initial Handshake");
    let first_active = mock
        .recv_signal_envelope(T)
        .await
        .expect("expected initial ActiveAgents");
    assert_eq!(envelope_signal_type(&first_handshake), "Handshake");
    assert_eq!(envelope_signal_type(&first_active), "ActiveAgents");
    let first_connection_id = envelope_connection_id(&first_handshake);
    assert_eq!(
        first_connection_id,
        envelope_connection_id(&first_active),
        "Handshake and ActiveAgents must share a session connectionId"
    );
    let (first_stream_epoch, first_high_water) = envelope_stream_barrier(&first_active);
    assert_eq!(first_high_water, 0);

    // Close this session, then emit a deterministic asynchronous SpawnFailed
    // while the persistent signal receiver is draining into the outbox.
    mock.disconnect_current();
    tokio::time::sleep(Duration::from_millis(100)).await;
    engine
        .handle_command(Command::SpawnAgent {
            task_id: "1".into(),
            agent_id: AgentId::new("buffered-failure"),
            adapter: "mock".into(),
            spawn: Box::new(SpawnConfig {
                execution_generation: Some(0),
                spawn_incarnation_id: Some(uuid::Uuid::new_v4()),
                ..SpawnConfig::default()
            }),
            mcp: McpConfig::default(),
            git: None,
            initial_prompt: None,
            session_id: None,
            session_resume_policy: unc_runtime::types::SessionResumePolicy::Required,
            fork_from: None,
            // `scratch` is a directory, so provisioning this file fails after
            // the roots are admitted and before the child launches.
            project_slug: "unc".to_string(),
            files: vec![unc_runtime::types::SpawnFile {
                path: "scratch".into(),
                content: "x".into(),
            }],
            linked_repos: Vec::new(),
        })
        .await
        .expect("spawn request should be accepted before asynchronous failure");

    let deadline = tokio::time::Instant::now() + T;
    while tokio::time::Instant::now() < deadline && !engine.active_agents().await.is_empty() {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(
        engine.active_agents().await.is_empty(),
        "failed spawn reservation should be removed before reconnect snapshot"
    );

    let second_handshake = mock
        .recv_signal_envelope(T)
        .await
        .expect("expected reconnect Handshake");
    let second_active = mock
        .recv_signal_envelope(T)
        .await
        .expect("expected reconnect ActiveAgents");
    let buffered_failure = mock
        .recv_signal_envelope(T)
        .await
        .expect("expected buffered SpawnFailed");

    assert_eq!(envelope_signal_type(&second_handshake), "Handshake");
    assert_eq!(envelope_signal_type(&second_active), "ActiveAgents");
    assert_eq!(envelope_signal_type(&buffered_failure), "SpawnFailed");
    assert_eq!(buffered_failure["signal"]["agentId"], "buffered-failure");
    let buffered_signal_id = envelope_signal_id(&buffered_failure);
    assert_eq!(buffered_failure["signalId"], buffered_signal_id.to_string());

    let second_connection_id = envelope_connection_id(&second_handshake);
    assert_ne!(second_connection_id, first_connection_id);
    assert_eq!(
        second_connection_id,
        envelope_connection_id(&second_active),
        "fresh Handshake and ActiveAgents must share the reconnect connectionId"
    );
    let (stream_epoch, high_water) = envelope_stream_barrier(&second_active);
    assert_eq!(
        stream_epoch, first_stream_epoch,
        "reconnect must retain process epoch"
    );
    let failure_epoch = uuid::Uuid::parse_str(
        buffered_failure["signal"]["streamEpoch"]
            .as_str()
            .expect("buffered streamEpoch"),
    )
    .unwrap();
    let failure_sequence = buffered_failure["signal"]["stateSequence"]
        .as_u64()
        .expect("buffered stateSequence");
    assert_eq!(failure_epoch, stream_epoch);
    assert!(failure_sequence > first_high_water);
    assert!(
        failure_sequence <= high_water,
        "snapshot high-water must cover state buffered before inventory capture"
    );
    let empty_digest =
        unc_runtime::wire::active_agents_snapshot_digest(&[], stream_epoch, high_water);
    assert_snapshot_digest(&second_active, empty_digest.as_str());

    let _ = shutdown_tx.send(true);
    let _ = tokio::time::timeout(Duration::from_secs(3), client_handle).await;
    mock.shutdown().await;
}

#[tokio::test]
async fn failed_buffer_flush_is_requeued_and_observed_exactly_once() {
    use unc_runtime::types::Command;

    let mut mock = MockControlPlane::start().await;
    let engine =
        Arc::new(RuntimeEngine::new().with_repos_dir(Some(tempfile::tempdir().unwrap().keep())));
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let client = create_client(mock.port, engine.clone(), shutdown_rx);
    let client_handle = tokio::spawn(async move { client.run().await });

    let initial_handshake = mock
        .recv_signal_envelope(T)
        .await
        .expect("expected initial Handshake");
    let initial_active = mock
        .recv_signal_envelope(T)
        .await
        .expect("expected initial ActiveAgents");
    assert_eq!(envelope_signal_type(&initial_handshake), "Handshake");
    assert_eq!(envelope_signal_type(&initial_active), "ActiveAgents");

    mock.disconnect_current();
    mock.abort_after_next_active_agents();
    tokio::time::sleep(Duration::from_millis(100)).await;

    // AuthFailed is emitted synchronously and durably spooled while the
    // control plane is disconnected. Its deliberately large identity also
    // exercises replay without retaining an in-memory queue of envelopes.
    let large_adapter_type = "x".repeat(8 * 1024 * 1024);
    engine
        .handle_command(Command::AuthenticateCLI {
            adapter_type: large_adapter_type.clone(),
            credentials: None,
        })
        .await
        .expect("unsupported adapter auth should emit AuthFailed");

    let failed_session_handshake = mock
        .recv_signal_envelope(T)
        .await
        .expect("expected failed-session Handshake");
    let failed_session_active = mock
        .recv_signal_envelope(T)
        .await
        .expect("expected failed-session ActiveAgents");
    assert_eq!(envelope_signal_type(&failed_session_handshake), "Handshake");
    assert_eq!(envelope_signal_type(&failed_session_active), "ActiveAgents");

    let healthy_handshake = mock
        .recv_signal_envelope(Duration::from_secs(10))
        .await
        .expect("expected next healthy Handshake");
    let healthy_active = mock
        .recv_signal_envelope(T)
        .await
        .expect("expected next healthy ActiveAgents");
    let delivered = mock
        .recv_signal_envelope(Duration::from_secs(10))
        .await
        .expect("expected requeued AuthFailed");
    assert_eq!(envelope_signal_type(&healthy_handshake), "Handshake");
    assert_eq!(envelope_signal_type(&healthy_active), "ActiveAgents");
    assert_eq!(envelope_signal_type(&delivered), "AuthFailed");
    assert_eq!(
        delivered["signal"]["adapterType"]
            .as_str()
            .expect("AuthFailed adapterType"),
        large_adapter_type
    );
    let _ = envelope_signal_id(&delivered);

    // The aborted session observed only Handshake + ActiveAgents. The next
    // session observes the logical AuthFailed once, proving the failed flush
    // neither dropped it nor emitted a second frame with a freshly minted id.
    assert!(
        mock.recv_signal_envelope(Duration::from_millis(300))
            .await
            .is_none(),
        "fake control plane must observe the buffered logical signal exactly once"
    );

    let _ = shutdown_tx.send(true);
    let _ = tokio::time::timeout(Duration::from_secs(3), client_handle).await;
    mock.shutdown().await;
}

#[tokio::test]
async fn mismatched_versions_are_rejected_before_payload_validation_or_dispatch() {
    let mut mock = MockControlPlane::start().await;
    let engine =
        Arc::new(RuntimeEngine::new().with_repos_dir(Some(tempfile::tempdir().unwrap().keep())));
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let client = create_client(mock.port, engine.clone(), shutdown_rx);
    let client_handle = tokio::spawn(async move { client.run().await });

    let _ = mock.recv_signal(T).await; // Handshake
    let _ = mock.recv_signal(T).await; // ActiveAgents

    let old_command = serde_json::json!({
        "v": 8,
        "kind": "command",
        "commandId": "old-v8-spawn",
        "command": {
            "type": "SpawnAgent", "taskId": "1",
            "agentId": "must-not-spawn",
            "adapterType": "mock",
            "projectSlug": "unc",
            "files": [],
            "config": {
                "model": "sonnet",
                "extraArgs": [],
                "env": {},
                "inactivityIdleSecs": 3600,
                "autoCompactTokens": 300000
            },
            "mcpConfig": { "servers": {} }
        }
    });
    let mut previous_command = old_command.clone();
    previous_command["v"] = (PROTOCOL_VERSION - 1).into();
    previous_command["commandId"] = "previous-version-spawn".into();
    previous_command["command"]["executionGeneration"] = 0.into();
    previous_command["command"]["spawnIncarnationId"] = uuid::Uuid::new_v4().to_string().into();
    previous_command["command"]["config"]["sealedEnv"] = serde_json::json!({});
    previous_command["command"]["config"]["guardrailPolicy"] =
        serde_json::json!({"commandPrefixes": []});
    previous_command["command"]["mcpConfig"]["mcpConfigRevision"] = 1.into();
    let future_command = serde_json::json!({
        "v": PROTOCOL_VERSION + 1,
        "kind":"command", "commandId":"future-command", "command":{"type":"FutureVariant"}
    });
    for command in [old_command.clone(), previous_command, future_command] {
        let _ = mock.cmd_tx.send(serde_json::to_string(&command).unwrap());
        let ack = mock.recv_ack(T).await.expect("expected rejection ack");
        assert_eq!(ack.command_id, command["commandId"].as_str().unwrap());
        assert!(!ack.accepted);
        let error = ack
            .error
            .expect("version rejection should explain mismatch");
        assert!(
            error.contains(&format!("v{}", command["v"])),
            "unexpected rejection: {error}"
        );
        assert!(
            error.contains(&format!("v{PROTOCOL_VERSION}")),
            "unexpected rejection: {error}"
        );
    }
    // Exact version equality is necessary but not sufficient: the same
    // malformed body claiming the current version must still fail serde.
    let mut invalid_current = old_command;
    invalid_current["v"] = PROTOCOL_VERSION.into();
    invalid_current["commandId"] = "malformed-current".into();
    let _ = mock
        .cmd_tx
        .send(serde_json::to_string(&invalid_current).unwrap());
    let ack = mock
        .recv_ack(T)
        .await
        .expect("expected malformed command rejection");
    assert_eq!(ack.command_id, "malformed-current");
    assert!(!ack.accepted);
    assert_eq!(ack.error.as_deref(), Some("invalid command"));
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(engine.active_agents().await.is_empty());
    assert!(
        mock.recv_signal(Duration::from_millis(200)).await.is_none(),
        "rejected command must not emit spawn lifecycle signals"
    );

    let _ = shutdown_tx.send(true);
    let _ = tokio::time::timeout(Duration::from_secs(3), client_handle).await;
    mock.shutdown().await;
}

/// Regression test: MCP proxies must survive a control-plane WS restart.
///
/// Before the fix, `mcp_proxies` was session-local in `connect_and_run_session`
/// and got dropped on every disconnect.  After the fix, proxies live in
/// `RuntimeEngine` and are only torn down at genuine agent lifecycle events.
#[tokio::test]
async fn mcp_proxy_survives_ws_reconnect() {
    use unc_runtime::types::AgentId;

    // ── 1. Stub MCP HTTP endpoint the proxy will forward to ───────────────
    let (stub_port, stub_shutdown_tx) = start_stub_mcp_server().await;
    let stub_mcp_url = url::Url::parse(&format!("http://127.0.0.1:{stub_port}")).unwrap();

    // ── 2. Mock CP + WS client configured with mcp_url ───────────────────
    let mut mock = MockControlPlane::start().await;
    let engine =
        Arc::new(RuntimeEngine::new().with_repos_dir(Some(tempfile::tempdir().unwrap().keep())));
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let client = create_client_with_mcp(mock.port, stub_mcp_url, engine.clone(), shutdown_rx);
    let client_handle = tokio::spawn(async move { client.run().await });

    // ── 3. Drain initial Handshake + ActiveAgents ─────────────────────────
    let _ = mock.recv_signal(T).await; // Handshake
    let _ = mock.recv_signal(T).await; // ActiveAgents

    // ── 4. Spawn agent with UNC_MCP_SESSION_TOKEN ────────────────────────
    mock.send_command_json(
        serde_json::json!({
            "type": "SpawnAgent", "taskId": "1",
            "agentId": "500",
            "spawnIncarnationId": "550e8400-e29b-41d4-a716-446655440500",
            "adapterType": "mock",
            "config": {
                "model": "mock-model",
                "extraArgs": [],
                "env": {"UNC_MCP_SESSION_TOKEN": "test-token-xyz"},
                "sealedEnv": {},
                "guardrailPolicy": {"commandPrefixes": []},
                "inactivityIdleSecs": 3600,
                "autoCompactTokens": 300000
            },
            "mcpConfig": {
                "servers": {
                    "unc": {"url": "http://127.0.0.1:1/mcp", "headers": null}
                }
            }
        }),
        "cmd-spawn-500",
    );
    let ack = mock.recv_ack(T).await.expect("expected ack for spawn");
    assert!(ack.accepted, "spawn should be accepted: {:?}", ack.error);

    // Wait for agent to reach Idle.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while tokio::time::Instant::now() < deadline {
        if let Some(WireSignal::AgentStateChanged {
            state: WireAgentState::Idle,
            ..
        }) = mock.recv_signal(Duration::from_millis(200)).await
        {
            break;
        }
    }

    // ── 5. Verify the proxy was registered ────────────────────────────────
    let agent_id = AgentId::new("500");
    let proxy_port_before = engine
        .mcp_proxy_port(&agent_id)
        .await
        .expect("proxy should be registered after SpawnAgent with UNC_MCP_SESSION_TOKEN");

    // ── 6. Simulate CP restart: close the WS session ──────────────────────
    // The server keeps listening; the client reconnects after its 1 s backoff.
    mock.disconnect_current();

    // ── 7. Wait for the client to reconnect (Handshake arrives on reconnect)
    let reconnect_timeout = Duration::from_secs(5);
    let reconnect_sig = mock.recv_signal(reconnect_timeout).await;
    assert!(
        matches!(reconnect_sig, Some(WireSignal::Handshake { .. })),
        "expected Handshake after reconnect, got {reconnect_sig:?}"
    );
    let _ = mock.recv_signal(T).await; // ActiveAgents (with agent 500 still alive)

    // ── 8. Proxy must still exist with the SAME port ──────────────────────
    let proxy_port_after = engine
        .mcp_proxy_port(&agent_id)
        .await
        .expect("proxy must still be alive after WS reconnect");
    assert_eq!(
        proxy_port_before, proxy_port_after,
        "proxy port must not change across a WS reconnect"
    );

    // ── 9. Proxy still forwards requests to the stub ──────────────────────
    let http = reqwest::Client::builder()
        .timeout(Duration::from_secs(2))
        .build()
        .unwrap();
    let proxy_token = engine
        .mcp_proxy_agent_token(&agent_id)
        .await
        .expect("proxy token after WS reconnect");
    let resp = http
        .post(format!("http://127.0.0.1:{proxy_port_after}/mcp"))
        .header("authorization", format!("Bearer {proxy_token}"))
        .header("content-type", "application/json")
        .body("{}")
        .send()
        .await
        .expect("proxy should be reachable after WS reconnect");
    assert_eq!(
        resp.status().as_u16(),
        200,
        "proxy should still forward requests to stub MCP endpoint"
    );

    // ── 10. StopAgent tears down the proxy ────────────────────────────────
    mock.send_command_json(
        serde_json::json!({
            "type": "StopAgent",
            "agentId": "500",
            "expectedExecutionGeneration": 0,
            "expectedSpawnIncarnationId": "550e8400-e29b-41d4-a716-446655440500"
        }),
        "cmd-stop-500",
    );
    let _ = mock.recv_ack(T).await;

    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while tokio::time::Instant::now() < deadline {
        if let Some(WireSignal::AgentExited {
            agent_id: ref id, ..
        }) = mock.recv_signal(Duration::from_millis(200)).await
        {
            if id == "500" {
                break;
            }
        }
    }

    // Give the async shutdown task a moment to fully close the proxy port.
    tokio::time::sleep(Duration::from_millis(200)).await;

    let proxy_gone = engine.mcp_proxy_port(&agent_id).await;
    assert!(
        proxy_gone.is_none(),
        "proxy should be removed from engine after agent stop"
    );

    let port_closed = http
        .post(format!("http://127.0.0.1:{proxy_port_after}/mcp"))
        .body("{}")
        .send()
        .await;
    assert!(
        port_closed.is_err(),
        "proxy port should be closed after agent stop"
    );

    // ── Teardown ──────────────────────────────────────────────────────────
    let _ = shutdown_tx.send(true);
    let _ = tokio::time::timeout(Duration::from_secs(5), client_handle).await;
    mock.shutdown().await;
    let _ = stub_shutdown_tx.send(true);
}

/// Liveness ping: a silently half-open connection (no `Close` frame, nothing to
/// send) must be detected via the unanswered ping and trigger a reconnect.
///
/// Regression guard for the failure mode where the session loop parked on
/// `stream.next()` forever and never reconnected.
#[tokio::test]
async fn reconnects_after_missed_pongs() {
    let mut mock = MockControlPlane::start().await;
    let engine =
        Arc::new(RuntimeEngine::new().with_repos_dir(Some(tempfile::tempdir().unwrap().keep())));
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    // Short ping interval so detection (up to 2 intervals) + the 1s reconnect
    // backoff complete well within the assertion timeout.
    let client =
        create_client_with_ping(mock.port, engine, shutdown_rx, Duration::from_millis(200));

    let client_handle = tokio::spawn(async move { client.run().await });

    // Drain the first session's Handshake + ActiveAgents.
    let sig = mock.recv_signal(T).await.expect("expected Handshake");
    assert!(matches!(sig, WireSignal::Handshake { .. }), "got {sig:?}");
    let _ = mock.recv_signal(T).await; // ActiveAgents

    // Kill the connection silently — the mock parks the socket (half-open, no
    // Close). The runtime can only notice via its ping timeout.
    mock.silence_current();

    // A second Handshake proves the runtime detected the dead peer and
    // reconnected. Allow for: up to 2 ping intervals to detect + 1s backoff.
    let reconnect_sig = mock.recv_signal(Duration::from_secs(5)).await;
    assert!(
        matches!(reconnect_sig, Some(WireSignal::Handshake { .. })),
        "expected a Handshake from a liveness-triggered reconnect, got {reconnect_sig:?}"
    );

    let _ = shutdown_tx.send(true);
    let _ = tokio::time::timeout(Duration::from_secs(5), client_handle).await;
    mock.shutdown().await;
}

/// An unanswered HTTP upgrade reaches `connect_timeout` and the client makes
/// another connection attempt after the reconnect backoff.
#[tokio::test]
async fn reconnects_after_stalled_connect() {
    // Accepts TCP connections and never answers the upgrade request. Accepted
    // sockets remain open until server teardown.
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let (accepted_tx, mut accepted_rx) = tokio::sync::mpsc::unbounded_channel::<()>();
    let server = tokio::spawn(async move {
        let mut held = Vec::new();
        let kbs = ws_support::test_kbs::FakeKbs::default();
        while let Ok((stream, _)) = listener.accept().await {
            let Some(stream) = kbs.route(stream).await else {
                continue;
            };
            held.push(stream);
            let _ = accepted_tx.send(());
        }
    });

    let engine =
        Arc::new(RuntimeEngine::new().with_repos_dir(Some(tempfile::tempdir().unwrap().keep())));
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let client = create_client_with_timeouts(
        port,
        engine,
        shutdown_rx,
        DEFAULT_PING_INTERVAL,
        Duration::from_millis(200),
    );
    let client_handle = tokio::spawn(async move { client.run().await });

    tokio::time::timeout(T, accepted_rx.recv())
        .await
        .expect("first connect attempt")
        .expect("listener alive");
    // A second attempt proves the first one timed out and went through the
    // backoff: 200ms timeout + 1s backoff, well inside the window.
    tokio::time::timeout(T, accepted_rx.recv())
        .await
        .expect("a stalled connect must time out and retry")
        .expect("listener alive");

    let _ = shutdown_tx.send(true);
    let _ = tokio::time::timeout(Duration::from_secs(5), client_handle).await;
    server.abort();
}

/// A healthy connection whose pings are answered must NOT be torn down: no
/// spurious reconnect across many ping intervals.
#[tokio::test]
async fn stays_connected_while_ponged() {
    let mut mock = MockControlPlane::start().await;
    let engine =
        Arc::new(RuntimeEngine::new().with_repos_dir(Some(tempfile::tempdir().unwrap().keep())));
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let client =
        create_client_with_ping(mock.port, engine, shutdown_rx, Duration::from_millis(200));

    let client_handle = tokio::spawn(async move { client.run().await });

    // Drain Handshake + ActiveAgents from the single expected session.
    let sig = mock.recv_signal(T).await.expect("expected Handshake");
    assert!(matches!(sig, WireSignal::Handshake { .. }), "got {sig:?}");
    let _ = mock.recv_signal(T).await; // ActiveAgents

    // Over ~1.5s (≈7 ping intervals) the mock pongs every ping, so the session
    // must stay up. No agents are running, so a healthy connection emits no
    // further signals — any signal here would be a reconnect Handshake.
    let spurious = mock.recv_signal(Duration::from_millis(1500)).await;
    assert!(
        spurious.is_none(),
        "connection should stay up while pinged/ponged, but saw {spurious:?}"
    );

    let _ = shutdown_tx.send(true);
    let _ = tokio::time::timeout(Duration::from_secs(5), client_handle).await;
    mock.shutdown().await;
}

/// The control plane refuses a second runtime process with close code 4409.
/// The refused process retries with growing backoff because short sessions
/// do not qualify as healthy. Every reconnect of one process carries the
/// same `instanceId`, which lets that process take over its own stale session.
#[tokio::test]
async fn refused_duplicate_keeps_instance_id_and_grows_backoff() {
    let mut mock = MockControlPlane::start().await;
    let engine =
        Arc::new(RuntimeEngine::new().with_repos_dir(Some(tempfile::tempdir().unwrap().keep())));
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let client = create_client(mock.port, engine, shutdown_rx);
    let client_handle = tokio::spawn(async move { client.run().await });

    let mut instance_ids = Vec::new();
    let mut handshake_at = Vec::new();
    for attempt in 0..4 {
        let sig = mock
            .recv_signal(Duration::from_secs(6))
            .await
            .unwrap_or_else(|| panic!("expected Handshake on attempt {attempt}"));
        handshake_at.push(tokio::time::Instant::now());
        match sig {
            WireSignal::Handshake { instance_id, .. } => instance_ids.push(instance_id),
            other => panic!("expected Handshake on attempt {attempt}, got {other:?}"),
        }
        let _ = mock.recv_signal(T).await; // ActiveAgents
        if attempt < 3 {
            mock.close_current_with(
                RUNTIME_ALREADY_CONNECTED_CLOSE_CODE,
                "runtime already connected",
            );
        }
    }

    let first = instance_ids[0].expect("Handshake must carry instanceId");
    assert!(
        instance_ids.iter().all(|id| *id == Some(first)),
        "instanceId must be stable across reconnects, got {instance_ids:?}"
    );
    // The short sessions retain jittered backoff steps: [0.5s, 1s],
    // [1s, 2s], then [2s, 4s].
    let third_gap = handshake_at[3] - handshake_at[2];
    assert!(
        third_gap >= Duration::from_millis(1800),
        "third refusal must wait the grown backoff, waited {third_gap:?}"
    );

    let _ = shutdown_tx.send(true);
    let _ = tokio::time::timeout(Duration::from_secs(5), client_handle).await;
    mock.shutdown().await;
}

/// Every command is dispatched off the socket reader. Commands for one agent
/// share a lane, so ACK order matches admission order while both ACKs still
/// carry their exact engine outcomes.
#[tokio::test]
async fn ordered_worker_delivers_command_acks_in_fifo_order() {
    let mut mock = MockControlPlane::start().await;
    let engine =
        Arc::new(RuntimeEngine::new().with_repos_dir(Some(tempfile::tempdir().unwrap().keep())));
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    // The slow command's path is outside the admitted workspace roots.
    let client = create_client(mock.port, engine, shutdown_rx);

    let client_handle = tokio::spawn(async move { client.run().await });

    let _ = mock.recv_signal(T).await; // Handshake
    let _ = mock.recv_signal(T).await; // ActiveAgents

    // A filesystem command followed immediately by an interactive command for
    // the same agent. Both execute on that agent's lane in the ordered worker.
    mock.send_command_json(
        serde_json::json!({
            "type": "RemoveWorktree",
            "worktreePath": "/nonexistent/wt",
            "expectedAgentId": "no-such-agent",
            "expectedExecutionGeneration": 0,
        }),
        "cmd-slow",
    );
    mock.send_command_json(
        serde_json::json!({
            "type": "SendInput",
            "agentId": "no-such-agent",
            "text": "hi",
            "expectedExecutionGeneration": 0,
            "expectedSpawnIncarnationId": "550e8400-e29b-41d4-a716-446655440200"
        }),
        "cmd-fast",
    );

    let slow = mock.recv_ack(T).await.expect("slow-command ack missing");
    let fast = mock.recv_ack(T).await.expect("fast-command ack missing");
    assert_eq!(slow.command_id, "cmd-slow");
    assert_eq!(fast.command_id, "cmd-fast");
    assert!(!slow.accepted, "RemoveWorktree outside roots should reject");
    assert!(
        slow.error
            .as_deref()
            .unwrap_or_default()
            .contains("outside pinned workspace roots"),
        "unexpected slow error: {:?}",
        slow.error
    );

    assert!(!fast.accepted, "SendInput to unknown agent should reject");
    assert!(
        fast.error
            .as_deref()
            .unwrap_or_default()
            .contains("unknown agent"),
        "unexpected fast error: {:?}",
        fast.error
    );

    let _ = shutdown_tx.send(true);
    let _ = tokio::time::timeout(Duration::from_secs(3), client_handle).await;
    mock.shutdown().await;
}

/// The ordered worker path must also carry a successful accepted-with-result ACK.
/// `ListWorktrees` runs its blocking directory walk on the blocking pool and
/// returns a result payload; the ack routed back through the channel must be
/// `accepted` and carry that result.
#[tokio::test]
async fn ordered_worker_delivers_accepted_result_ack() {
    let repos = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(repos.path().join("worktrees")).unwrap();

    let mut mock = MockControlPlane::start().await;
    // The engine (not the WS client config) owns `repos_dir` for FS/git
    // commands, so configure it here.
    let engine = Arc::new(RuntimeEngine::new().with_repos_dir(Some(repos.path().to_path_buf())));
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let client = create_client(mock.port, engine, shutdown_rx);

    let client_handle = tokio::spawn(async move { client.run().await });

    let _ = mock.recv_signal(T).await; // Handshake
    let _ = mock.recv_signal(T).await; // ActiveAgents

    mock.send_command_json(
        serde_json::json!({
            "type": "ListWorktrees",
            "includeSizes": false,
            "pageSize": 512,
        }),
        "cmd-list",
    );

    let ack = mock.recv_ack(T).await.expect("expected ListWorktrees ack");
    assert_eq!(ack.command_id, "cmd-list");
    assert!(
        ack.accepted,
        "ListWorktrees should be accepted: {:?}",
        ack.error
    );
    assert!(
        ack.result.is_some(),
        "ListWorktrees ack should carry a result payload"
    );
    let result = ack.result.unwrap();
    assert_eq!(result["entries"].as_array().unwrap().len(), 0);
    assert_eq!(result["unparsed"].as_array().unwrap().len(), 0);
    assert!(result.get("nextCursor").is_some());
    assert!(result["nextCursor"].is_null());

    let _ = shutdown_tx.send(true);
    let _ = tokio::time::timeout(Duration::from_secs(3), client_handle).await;
    mock.shutdown().await;
}

/// A durable-emitting lifecycle command must never occupy the sole socket
/// reader while waiting for outbox capacity. The reader must still answer
/// Ping and consume the SignalAck that releases capacity; the ordered command
/// worker then completes the command and emits exactly one durable result.

#[tokio::test]
async fn the_opencode_auth_capability_follows_what_the_host_can_actually_do() {
    async fn capabilities_of(supports_opencode_auth: bool, with_repos_dir: bool) -> Vec<String> {
        let mut mock = MockControlPlane::start().await;
        let repos = tempfile::tempdir().unwrap();
        let repos_dir = with_repos_dir.then(|| repos.path().to_path_buf());
        let engine = Arc::new(RuntimeEngine::new().with_repos_dir(repos_dir.clone()));
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let guard = fixture_workdir();
        let workdir = guard.path().to_path_buf();
        let client = fixture_client(
            WsClient::new(
                WsClientConfig {
                    url: url::Url::parse(&format!("ws://127.0.0.1:{}/ws/runtime", mock.port))
                        .unwrap(),
                    runtime_id: "01TEST00000000000000000000".into(),
                    api_key: "test-api-key".into(),
                    attestation_mode: Default::default(),
                    kbs_url: None,
                    version: "0.1.0-test".into(),
                    adapter_catalog: std::sync::Arc::new(
                        unc_runtime::adapter::AdapterCatalog::empty(),
                    ),
                    supports_opencode_auth,
                    mcp_url: None,
                    allow_stdio_mcp: false,
                    stdio_mcp_launchers: Default::default(),
                    upstream_transport: Default::default(),
                    codex_home: workdir.join("codex-home"),
                    workdir,
                    repos_dir,
                    ping_interval: DEFAULT_PING_INTERVAL,
                    connect_timeout: DEFAULT_CONNECT_TIMEOUT,
                },
                engine,
                shutdown_rx,
            ),
            guard,
        );
        let handle = tokio::spawn(async move { client.run().await });
        let capabilities = loop {
            match mock.recv_signal(T).await.expect("expected Handshake") {
                WireSignal::Handshake { capabilities, .. } => break capabilities,
                _ => continue,
            }
        };
        stop_runtime(mock, shutdown_tx, handle).await;
        capabilities
    }

    let mut expected = BASE_CAPABILITIES.to_vec();
    expected.push("opencode-auth-v1");
    assert_eq!(capabilities_of(true, false).await, expected);
    assert_eq!(capabilities_of(false, false).await, BASE_CAPABILITIES);

    let with_repo_capabilities = ["retained_metadata_v1", "prune_branches_v1"];
    assert_eq!(
        capabilities_of(false, true).await,
        [with_repo_capabilities.as_slice(), BASE_CAPABILITIES].concat(),
    );
    assert_eq!(
        capabilities_of(true, true).await,
        [with_repo_capabilities.as_slice(), expected.as_slice()].concat(),
    );
}

#[cfg(feature = "test-support")]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn persist_delay_keeps_socket_ack_ping_and_command_live() {
    use unc_runtime::types::Signal;
    use unc_runtime::ws_client::OutboxPersistGate;

    let mut mock = MockControlPlane::start().await;
    mock.set_auto_ack(false);
    let roots = tempfile::tempdir().unwrap();
    let engine = Arc::new(RuntimeEngine::new().with_repos_dir(Some(roots.path().join("repos"))));
    let sender = engine.signal_sender();
    let gate = Arc::new(OutboxPersistGate::default());
    struct ReleaseGate(Arc<OutboxPersistGate>);
    impl Drop for ReleaseGate {
        fn drop(&mut self) {
            self.0.delay.release();
        }
    }
    let _release = ReleaseGate(gate.clone());
    let guard = Duration::from_secs(60);
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let client = create_client(mock.port, engine, shutdown_rx).with_persist_gate(gate.clone());
    let runner = client.clone();
    let client_handle = tokio::spawn(async move { runner.run().await });
    for _ in 0..2 {
        mock.recv_signal_envelope(guard).await.unwrap();
    }
    sender
        .send(Signal::AuthComplete {
            adapter_type: "signal-a".into(),
        })
        .await
        .unwrap();
    let a = mock.recv_signal_envelope(guard).await.unwrap();
    let signal_id = uuid::Uuid::parse_str(a["signalId"].as_str().unwrap()).unwrap();
    assert_eq!(a["signal"]["adapterType"], "signal-a");
    // This independent guard releases even if inline persistence parks Tokio.
    let (progress_tx, progress_rx) = std::sync::mpsc::channel();
    let watchdog_gate = gate.clone();
    let watchdog = std::thread::spawn(move || {
        let progressed_while_held = progress_rx.recv_timeout(Duration::from_secs(60)).is_ok();
        watchdog_gate.delay.release();
        progressed_while_held
    });
    gate.arm();
    let persist = tokio::spawn(async move {
        sender
            .send(Signal::AuthComplete {
                adapter_type: "signal-b".into(),
            })
            .await
    });
    tokio::time::timeout(guard, gate.delay.wait_for_entries(1))
        .await
        .expect("signal-b must reach held persistence");

    // ACK and command use the same FIFO. Command admission proves the ACK
    // frame reached the reader; durable ACK settlement follows gate release.
    mock.send_signal_ack(signal_id);
    mock.send_ping(b"persist-held");
    mock.send_command_json(
        serde_json::json!({
            "type": "ListWorktrees", "includeSizes": false, "pageSize": 512,
        }),
        "while-persist-held",
    );
    let pong = mock.recv_pong(guard).await;
    let ack = mock.recv_ack(guard).await;
    let progressed = pong.as_deref() == Some(b"persist-held".as_slice())
        && ack
            .as_ref()
            .is_some_and(|ack| ack.command_id == "while-persist-held" && ack.accepted);
    if progressed {
        progress_tx.send(()).ok();
    }
    drop(progress_tx);
    let progressed_while_held = watchdog.join().unwrap();
    tokio::time::timeout(guard, persist)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let b = mock
        .recv_signal_envelope(guard)
        .await
        .expect("persisted signal-b");
    assert_eq!(b["signal"]["adapterType"], "signal-b");
    assert_ne!(a["signalId"], b["signalId"]);
    mock.send_signal_ack(b["signalId"].as_str().unwrap().parse().unwrap());
    // Both A and B must settle durably. Pong alone cannot prove settlement.
    assert_eq!(
        tokio::time::timeout(guard, client.drain(guard))
            .await
            .unwrap(),
        DrainOutcome::Complete
    );
    stop_runtime(mock, shutdown_tx, client_handle).await;
    assert!(
        progressed_while_held,
        "Pong and accepted command waited for persist release: pong={pong:?}, ack={ack:?}"
    );
}

#[tokio::test]
async fn resource_ping_has_versioned_fixed_width_payload() {
    assert_eq!(DEFAULT_PING_INTERVAL, Duration::from_secs(30));
    let mut mock = MockControlPlane::start().await;
    let engine = Arc::new(RuntimeEngine::new());
    let (shutdown, rx) = watch::channel(false);
    let client = create_client_with_ping(mock.port, engine, rx, Duration::from_millis(100));
    let task = tokio::spawn(async move { client.run().await });
    assert!(matches!(
        mock.recv_signal(T).await,
        Some(WireSignal::Handshake { .. })
    ));
    assert!(matches!(
        mock.recv_signal(T).await,
        Some(WireSignal::ActiveAgents { .. })
    ));
    let ping = mock.recv_ping(T).await.expect("resource ping");
    assert_eq!(ping.len(), 42);
    assert_eq!(ping[0], 2);
    // This fixture has no repos-dir, so disk observations are unavailable.
    assert_eq!(&ping[17..33], &[255; 16]);
    let needles = u32::from_be_bytes(ping[33..37].try_into().unwrap());
    let bytes = u32::from_be_bytes(ping[37..41].try_into().unwrap());
    assert!(needles <= unc_runtime::redaction::MAX_NEEDLES as u32);
    assert!(bytes <= unc_runtime::redaction::MAX_NEEDLE_BYTES as u32);
    assert!(ping[41] <= 1);
    shutdown.send(true).unwrap();
    tokio::time::timeout(T, task)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    mock.shutdown().await;
}

#[tokio::test]
async fn shutdown_drain_waits_for_all_durable_acks_before_close() {
    let guard = Duration::from_secs(60);
    let mut mock = MockControlPlane::start().await;
    mock.set_auto_ack(false);
    let engine = Arc::new(RuntimeEngine::new());
    let (shutdown, rx) = watch::channel(false);
    let client = create_client(mock.port, engine.clone(), rx);
    let runner = client.clone();
    let task = tokio::spawn(async move { runner.run().await });
    for _ in 0..2 {
        mock.recv_signal_envelope(guard).await.unwrap();
    }
    for adapter in ["first", "last"] {
        engine
            .signal_sender()
            .send(unc_runtime::types::Signal::AuthComplete {
                adapter_type: adapter.into(),
            })
            .await
            .unwrap();
    }
    let first = mock.recv_signal_envelope(guard).await.unwrap();
    let last = mock.recv_signal_envelope(guard).await.unwrap();
    client.begin_shutdown().await;
    engine.stop_all_agents().await;
    assert_eq!(first["signal"]["adapterType"], "first");
    assert_eq!(last["signal"]["adapterType"], "last");
    assert_ne!(first["signalId"], last["signalId"]);
    let drain = tokio::task::unconstrained(client.drain(guard));
    tokio::pin!(drain);
    assert!(
        futures_util::poll!(drain.as_mut()).is_pending(),
        "drain is pending before ACK submission"
    );
    mock.send_signal_ack(first["signalId"].as_str().unwrap().parse().unwrap());
    mock.send_signal_ack(last["signalId"].as_str().unwrap().parse().unwrap());
    assert_eq!(
        tokio::time::timeout(guard, drain).await.unwrap(),
        DrainOutcome::Complete
    );
    // This probe checks socket liveness after completed durable drain.
    mock.send_ping(b"after-drain");
    assert_eq!(
        mock.recv_pong(guard).await.as_deref(),
        Some(b"after-drain".as_slice())
    );
    shutdown.send(true).unwrap();
    tokio::time::timeout(guard, task)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    mock.shutdown().await;
}

#[tokio::test]
async fn shutdown_drain_retains_pending_signal_until_ack() {
    let guard = Duration::from_secs(60);
    let mut mock = MockControlPlane::start().await;
    mock.set_auto_ack(false);
    let engine = Arc::new(RuntimeEngine::new());
    let (shutdown, rx) = watch::channel(false);
    let client = create_client(mock.port, engine.clone(), rx);
    let runner = client.clone();
    let task = tokio::spawn(async move { runner.run().await });
    for _ in 0..2 {
        mock.recv_signal_envelope(guard).await.unwrap();
    }
    engine
        .signal_sender()
        .send(unc_runtime::types::Signal::AuthComplete {
            adapter_type: "last".into(),
        })
        .await
        .unwrap();
    let last = mock.recv_signal_envelope(guard).await.unwrap();
    assert_eq!(last["signal"]["adapterType"], "last");
    let drain = tokio::task::unconstrained(client.drain(guard));
    tokio::pin!(drain);
    assert!(
        futures_util::poll!(drain.as_mut()).is_pending(),
        "drain is pending before matching ACK submission"
    );
    mock.send_signal_ack(last["signalId"].as_str().unwrap().parse().unwrap());
    assert_eq!(
        tokio::time::timeout(guard, drain).await.unwrap(),
        DrainOutcome::Complete
    );
    shutdown.send(true).unwrap();
    tokio::time::timeout(guard, task)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    mock.shutdown().await;
}

#[tokio::test]
async fn shutdown_drain_not_ready_and_empty_store_complete() {
    let mut mock = MockControlPlane::start().await;
    let engine = Arc::new(RuntimeEngine::new());
    let (shutdown, rx) = watch::channel(false);
    let client = create_client(mock.port, engine, rx);
    assert_eq!(client.drain(T).await, DrainOutcome::NotReady);
    let runner = client.clone();
    let task = tokio::spawn(async move { runner.run().await });
    for _ in 0..2 {
        mock.recv_signal_envelope(T).await.unwrap();
    }
    client.begin_shutdown().await;
    assert_eq!(client.drain(T).await, DrainOutcome::Complete);
    mock.send_command_json(
        serde_json::json!({"type": "ListWorktrees"}),
        "shutdown-command",
    );
    assert!(
        mock.recv_ack(Duration::from_millis(100)).await.is_none(),
        "shutdown stops command admission without making a definitive execution claim"
    );
    shutdown.send(true).unwrap();
    tokio::time::timeout(T, task)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    mock.shutdown().await;
}

async fn stop_runtime(
    mock: MockControlPlane,
    shutdown_tx: watch::Sender<bool>,
    handle: tokio::task::JoinHandle<Result<(), unc_runtime::ws_client::WsClientError>>,
) {
    let _ = shutdown_tx.send(true);
    let _ = tokio::time::timeout(Duration::from_secs(3), handle).await;
    mock.shutdown().await;
}

async fn assert_admission_reconnect(close: Option<u16>, near_expiry: bool, refresh: bool) {
    let mut mock = MockControlPlane::start().await;
    if near_expiry {
        mock.kbs.token_lifetime(3599);
    }
    let engine =
        Arc::new(RuntimeEngine::new().with_repos_dir(Some(tempfile::tempdir().unwrap().keep())));
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let client = create_client(mock.port, engine, shutdown_rx);
    let handle = tokio::spawn(async move { client.run().await });
    let first = mock.recv_signal(T).await.expect("first Handshake");
    assert!(matches!(
        mock.recv_signal(T).await,
        Some(WireSignal::ActiveAgents { .. })
    ));
    assert_eq!(mock.kbs.counts(), (1, 1));
    if close == Some(4001) {
        mock.kbs.rotate();
    }
    if let Some(code) = close {
        mock.close_current_with(code, "admission test");
    } else {
        mock.disconnect_current();
    }
    let second = mock.recv_signal(T).await.expect("reconnect Handshake");
    let admission = |signal| match signal {
        WireSignal::Handshake {
            admission:
                unc_runtime::kbs::client::HandshakeAdmission::Local {
                    admission_token,
                    runtime_public_key,
                },
            ..
        } => (admission_token, runtime_public_key),
        other => panic!("expected Handshake, got {other:?}"),
    };
    let first = admission(first);
    let second = admission(second);
    if refresh {
        assert_ne!(first.0, second.0, "re-attest replaces token");
        assert_ne!(first.1, second.1, "re-attest generates a fresh keypair");
        assert_eq!(mock.kbs.counts(), (2, 2));
    } else {
        assert_eq!(first, second, "transport reconnect retains admission");
        assert_eq!(mock.kbs.counts(), (1, 1), "reconnect must not release keys");
    }
    let _ = shutdown_tx.send(true);
    tokio::time::timeout(T, handle)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    mock.shutdown().await;
}

#[tokio::test]
async fn reconnect_reuses_admission_without_releasing_keys() {
    assert_admission_reconnect(None, false, false).await;
}
#[tokio::test]
async fn stale_4001_reattests_with_a_fresh_keypair() {
    assert_admission_reconnect(Some(4001), false, true).await;
}
#[tokio::test]
async fn lease_conflict_4409_does_not_reattest() {
    assert_admission_reconnect(Some(4409), false, false).await;
}
#[tokio::test]
async fn policy_1008_does_not_reattest() {
    assert_admission_reconnect(Some(1008), false, false).await;
}
#[tokio::test]
async fn token_with_less_than_one_hour_left_reattests_on_reconnect() {
    assert_admission_reconnect(None, true, true).await;
}

#[tokio::test]
async fn readmission_during_shutdown_preserves_draining_handshake() {
    let mut mock = MockControlPlane::start().await;
    let engine =
        Arc::new(RuntimeEngine::new().with_repos_dir(Some(tempfile::tempdir().unwrap().keep())));
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let client = create_client(mock.port, engine, shutdown_rx);
    let controller = (*client).clone();
    let handle = tokio::spawn(async move { client.run().await });
    assert!(matches!(
        mock.recv_signal(T).await,
        Some(WireSignal::Handshake {
            draining: false,
            ..
        })
    ));
    assert!(matches!(
        mock.recv_signal(T).await,
        Some(WireSignal::ActiveAgents { .. })
    ));

    controller.begin_shutdown().await;
    assert!(matches!(
        mock.recv_signal(T).await,
        Some(WireSignal::RuntimeDraining {})
    ));
    mock.kbs.rotate();
    mock.close_current_with(4001, "readmit");
    assert!(
        matches!(
            mock.recv_signal(T).await,
            Some(WireSignal::Handshake { draining: true, .. })
        ),
        "re-attestation must not reopen command admission during shutdown"
    );
    assert_eq!(mock.kbs.counts(), (2, 2));

    let _ = shutdown_tx.send(true);
    tokio::time::timeout(T, handle)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    mock.shutdown().await;
}

#[path = "support/trustee.rs"]
mod trustee_fixture;

/// Real RCAR refresh runs while the socket remains readable; 4001 retains its TEE key.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn trustee_admission_refresh_and_4001_never_use_software() {
    use futures_util::{SinkExt, StreamExt};
    use serde_json::{json, Value};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio_tungstenite::tungstenite::{
        protocol::frame::coding::CloseCode, protocol::CloseFrame, Message,
    };
    use unc_runtime::kbs::{
        bootstrap::ConnectTarget,
        envelope,
        trustee::{self as runtime_trustee, TrusteeIdentity},
    };
    const ID: &str = "01TEST00000000000000000000";
    let fake = trustee_fixture::FakeTrustee::default();
    fake.token_lifetime
        .store(65, std::sync::atomic::Ordering::SeqCst);
    let (kbs_url, kbs_server) = fake.start().await;
    fake.seed_account_key("account", "fixture", &[42; 32]);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let (events_tx, mut events) = tokio::sync::mpsc::unbounded_channel::<Value>();
    let signer = fake.clone();
    let server = tokio::spawn(async move {
        loop {
            let (mut stream, _) = listener.accept().await.unwrap();
            let signer = signer.clone();
            let events = events_tx.clone();
            tokio::spawn(async move {
                let mut prefix = [0; 4];
                if stream.peek(&mut prefix).await.unwrap() == 0 {
                    return;
                }
                if &prefix == b"POST" {
                    let mut bytes = Vec::new();
                    let mut buf = [0; 2048];
                    let body = loop {
                        let n = stream.read(&mut buf).await.unwrap();
                        if n == 0 {
                            return;
                        }
                        bytes.extend_from_slice(&buf[..n]);
                        if let Some(end) = bytes.windows(4).position(|b| b == b"\r\n\r\n") {
                            let header = String::from_utf8_lossy(&bytes[..end]);
                            assert!(
                                header.starts_with("POST /api/kbs/v0/launch-statement "),
                                "software downgrade"
                            );
                            let len = header
                                .lines()
                                .find_map(|line| {
                                    let (k, v) = line.split_once(':')?;
                                    k.eq_ignore_ascii_case("content-length")
                                        .then(|| v.trim().parse::<usize>().unwrap())
                                })
                                .unwrap();
                            if bytes.len() >= end + 4 + len {
                                break serde_json::from_slice::<Value>(
                                    &bytes[end + 4..end + 4 + len],
                                )
                                .unwrap();
                            }
                        }
                    };
                    use base64::Engine;
                    assert_eq!(body["apiKey"], "test-api-key");
                    let report = base64::engine::general_purpose::STANDARD
                        .decode(body["reportData"].as_str().unwrap())
                        .unwrap();
                    let response=serde_json::to_vec(&json!({"evidence":trustee_fixture::make_quote(&signer.launch_key,&report,body["initData"].as_str().unwrap().as_bytes())})).unwrap();
                    stream.write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",response.len()).as_bytes()).await.unwrap();
                    stream.write_all(&response).await.unwrap();
                    return;
                }
                let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
                let handshake: Value =
                    serde_json::from_str(ws.next().await.unwrap().unwrap().to_text().unwrap())
                        .unwrap();
                let signal = &handshake["signal"];
                assert_eq!(signal["admission"]["kind"], "trustee");
                let key = signal["admission"]["teePublicKey"].clone();
                events.send(handshake.clone()).unwrap();
                let jwe = trustee_fixture::encrypt_resource(&key, &[9; 32]).unwrap();
                let ack = json!({"v":PROTOCOL_VERSION,"kind":"handshakeAck","connectionId":signal["connectionId"],"maxAgentFileBytes":1073741824u64,"popChallengeJwe":jwe});
                ws.send(Message::Text(ack.to_string().into()))
                    .await
                    .unwrap();
                let proof: Value =
                    serde_json::from_str(ws.next().await.unwrap().unwrap().to_text().unwrap())
                        .unwrap();
                assert_eq!(proof["pop"], envelope::encode(&[9; 32]));
                ws.send(Message::Ping(vec![1].into())).await.unwrap();
                while let Some(Ok(message)) = ws.next().await {
                    if let Message::Text(text) = message {
                        let value: Value = serde_json::from_str(&text).unwrap();
                        if value["kind"] == "tokenRefresh" {
                            let payload = value["admissionToken"]
                                .as_str()
                                .unwrap()
                                .split('.')
                                .nth(1)
                                .unwrap();
                            let claims: Value =
                                serde_json::from_slice(&envelope::decode(payload).unwrap())
                                    .unwrap();
                            let mut bound = claims["submods"]["cpu0"]
                                ["ear.veraison.annotated-evidence"]["runtime_data_claims"]
                                ["tee-pubkey"]
                                .clone();
                            bound.as_object_mut().unwrap().remove("alg");
                            assert_eq!(bound, key);
                            events.send(value).unwrap();
                            ws.send(Message::Text(json!({"v":PROTOCOL_VERSION,"kind":"tokenRefreshAck","exp":claims["exp"]}).to_string().into())).await.unwrap();
                            // Close after the refresh acknowledgement, forcing full release with the held key.
                            ws.send(Message::Close(Some(CloseFrame {
                                code: CloseCode::Library(4001),
                                reason: "reattest".into(),
                            })))
                            .await
                            .unwrap();
                            break;
                        }
                    }
                }
            });
        }
    });
    let init=format!("version='0.1.0'\nalgorithm='sha256'\n[data]\n'unc.account'='account'\n'unc.runtime_id'='{ID}'\n'unc.runtime_image'='digest'\n'unc.toolchain'='digest'\n'unc.kbs_url'='{kbs_url}'");
    let identity = TrusteeIdentity::new(init.into()).unwrap();
    let target = ConnectTarget::new(
        &format!("ws://127.0.0.1:{port}/ws/runtime"),
        ID.into(),
        None,
    )
    .unwrap();
    let admitted = runtime_trustee::fetch(&target, &"test-api-key".into(), &identity)
        .await
        .unwrap();
    let engine =
        Arc::new(RuntimeEngine::new().with_repos_dir(Some(tempfile::tempdir().unwrap().keep())));
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let client = create_client(port, engine, shutdown_rx);
    client.install_admission(admitted).await;
    let handle = tokio::spawn(async move { client.run().await });
    let timeout = Duration::from_secs(20);
    let first = tokio::time::timeout(timeout, events.recv())
        .await
        .unwrap()
        .unwrap();
    let refresh = tokio::time::timeout(timeout, events.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(refresh["kind"], "tokenRefresh");
    let second = tokio::time::timeout(timeout, events.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        first["signal"]["admission"]["teePublicKey"],
        second["signal"]["admission"]["teePublicKey"]
    );
    assert_eq!(
        fake.resource_count
            .load(std::sync::atomic::Ordering::SeqCst),
        4,
        "initial admission and 4001 readmission each fetch the index and slot"
    );
    shutdown_tx.send(true).unwrap();
    tokio::time::timeout(timeout, handle)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    server.abort();
    kbs_server.abort();
}
