#![allow(dead_code)]
#[path = "kbs.rs"]
pub(crate) mod test_kbs;

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use tokio::net::TcpListener;
use tokio::sync::{mpsc, watch};
use tokio_tungstenite::tungstenite;

use unc_runtime::adapter::AdapterInfo;
use unc_runtime::wire::{CommandAckMessage, SignalEnvelope, WireSignal, PROTOCOL_VERSION};
use unc_runtime::ws_client::{
    WsClient, WsClientConfig, DEFAULT_CONNECT_TIMEOUT, DEFAULT_PING_INTERVAL,
};
use unc_runtime::RuntimeEngine;

// ---------------------------------------------------------------------------
// Mock control plane WebSocket server
// ---------------------------------------------------------------------------

pub(crate) struct MockControlPlane {
    pub(crate) port: u16,
    pub(crate) kbs: test_kbs::FakeKbs,
    connected_rx: mpsc::UnboundedReceiver<()>,
    /// Send commands to the runtime.
    pub(crate) cmd_tx: mpsc::UnboundedSender<String>,
    /// Receive signals from the runtime.
    signal_rx: mpsc::UnboundedReceiver<WireSignal>,
    /// Receive the complete signal envelopes, including protocol metadata.
    signal_envelope_rx: mpsc::UnboundedReceiver<serde_json::Value>,
    /// Receive acks from the runtime.
    ack_rx: mpsc::UnboundedReceiver<CommandAckMessage>,
    /// Send a protocol Ping and observe the runtime's Pong while command work
    /// is blocked off the socket reader.
    ping_tx: mpsc::UnboundedSender<Vec<u8>>,
    pong_rx: mpsc::UnboundedReceiver<Vec<u8>>,
    received_ping_rx: mpsc::UnboundedReceiver<Vec<u8>>,
    /// Shut down the mock server.
    shutdown_tx: watch::Sender<bool>,
    /// Close the current WS connection without shutting the server down.
    /// The server loops back to `accept()`, ready for the next reconnect.
    disconnect_tx: mpsc::UnboundedSender<()>,
    /// Silence the current WS connection: park its socket (keeping the FD open,
    /// so the peer sees a half-open connection with no `Close`) and loop back to
    /// `accept()` for the next reconnect. Simulates a network partition / dead
    /// peer that the runtime can only detect via a liveness ping timeout.
    silence_tx: mpsc::UnboundedSender<()>,
    /// Close the current WS connection with a specific close code and reason,
    /// then loop back to `accept()` for the next reconnect.
    close_with_tx: mpsc::UnboundedSender<(u16, String)>,
    /// Test hook: abort the next session immediately after reading its fresh
    /// ActiveAgents snapshot, before reading any buffered signal.
    abort_after_active: Arc<AtomicBool>,
    auto_ack: Arc<AtomicBool>,
}

impl MockControlPlane {
    pub(crate) async fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let (connected_tx, connected_rx) = mpsc::unbounded_channel();

        let (cmd_tx, mut cmd_rx) = mpsc::unbounded_channel::<String>();
        let (signal_tx, signal_rx) = mpsc::unbounded_channel::<WireSignal>();
        let (signal_envelope_tx, signal_envelope_rx) =
            mpsc::unbounded_channel::<serde_json::Value>();
        let (ack_tx, ack_rx) = mpsc::unbounded_channel::<CommandAckMessage>();
        let (ping_tx, mut ping_rx) = mpsc::unbounded_channel::<Vec<u8>>();
        let (pong_tx, pong_rx) = mpsc::unbounded_channel::<Vec<u8>>();
        let (received_ping_tx, received_ping_rx) = mpsc::unbounded_channel::<Vec<u8>>();
        let (shutdown_tx, mut shutdown_rx) = watch::channel(false);
        let (disconnect_tx, mut disconnect_rx) = mpsc::unbounded_channel::<()>();
        let (silence_tx, mut silence_rx) = mpsc::unbounded_channel::<()>();
        let (close_with_tx, mut close_with_rx) = mpsc::unbounded_channel::<(u16, String)>();
        let abort_after_active = Arc::new(AtomicBool::new(false));
        let abort_after_active_server = abort_after_active.clone();
        let auto_ack = Arc::new(AtomicBool::new(true));
        let auto_ack_server = auto_ack.clone();

        let kbs = test_kbs::FakeKbs::default();
        let broker = kbs.clone();
        tokio::spawn(async move {
            // Sockets parked by `silence_current()` are retained here so their
            // file descriptors stay open (half-open peer) instead of being
            // dropped (which would send a Close and let the runtime reconnect
            // immediately, bypassing the liveness-ping path under test).
            let mut parked: Vec<_> = Vec::new();
            loop {
                tokio::select! {
                    accept_result = listener.accept() => {
                        match accept_result {
                            Ok((stream, _)) => {
                                let Some(stream) = broker.route(stream).await else { continue; };
                                if abort_after_active_server.load(Ordering::SeqCst) {
                                    // Make dropping this deliberately aborted
                                    // connection visible as a hard write error
                                    // to the client rather than a graceful FIN.
                                    #[allow(deprecated)]
                                    let _ = stream.set_linger(Some(Duration::ZERO));
                                }
                                let ws_stream = test_kbs::accept(stream, broker.clone()).await.unwrap();
                                let (mut sink, mut stream_ws) = ws_stream.split();
                                let _ = connected_tx.send(());

                                // Handle one connection at a time.
                                loop {
                                    tokio::select! {
                                        // Forward commands from test to runtime.
                                        Some(cmd_json) = cmd_rx.recv() => {
                                            let _ = sink.send(tungstenite::Message::Text(cmd_json.into())).await;
                                        }
                                        Some(payload) = ping_rx.recv() => {
                                            let _ = sink.send(tungstenite::Message::Ping(payload.into())).await;
                                        }
                                        // Receive messages from runtime.
                                        msg = stream_ws.next() => {
                                            match msg {
                                                Some(Ok(tungstenite::Message::Text(text))) => {
                                                    // Try to parse as command ack or signal envelope.
                                                    let parsed: serde_json::Value = serde_json::from_str(&text).unwrap_or_default();
                                                    let kind = parsed.get("kind").and_then(|v| v.as_str()).unwrap_or("");
                                                    if kind == "commandAck" {
                                                        if let Ok(ack) = serde_json::from_str::<CommandAckMessage>(&text) {
                                                            let _ = ack_tx.send(ack);
                                                        }
                                                    } else if kind == "signal" {
                                                        let signal_type = envelope_signal_type(&parsed).to_owned();
                                                        let abort_connection =
                                                            signal_type == "ActiveAgents"
                                                                && abort_after_active_server.swap(false, Ordering::SeqCst);
                                                        let signal_id = parsed
                                                            .get("signalId")
                                                            .and_then(|value| value.as_str())
                                                            .map(str::to_owned);
                                                        let _ = signal_envelope_tx.send(parsed);
                                                        if let Ok(env) = serde_json::from_str::<SignalEnvelope>(&text) {
                                                            let _ = signal_tx.send(env.signal);
                                                        }
                                                        if abort_connection {
                                                            break;
                                                        }
                                                        if auto_ack_server.load(Ordering::SeqCst)
                                                            && !matches!(signal_type.as_str(), "Handshake" | "ActiveAgents" | "PtyOutput" | "AdapterCatalogUpdated" | "ContextLength" | "TokenUsage" | "AgentResponseDelta") {
                                                            if let Some(signal_id) = signal_id {
                                                                let ack = serde_json::json!({
                                                                    "v": PROTOCOL_VERSION,
                                                                    "kind": "signalAck",
                                                                    "signalId": signal_id,
                                                                });
                                                                let _ = sink.send(tungstenite::Message::Text(ack.to_string().into())).await;
                                                            }
                                                        }
                                                    }
                                                }
                                                // Reply to liveness pings so a
                                                // healthy connection stays up.
                                                // (The split sink isn't otherwise
                                                // flushed, so tungstenite's
                                                // auto-pong wouldn't be sent
                                                // promptly — pong explicitly.)
                                                Some(Ok(tungstenite::Message::Ping(payload))) => {
                                                    let _ = received_ping_tx.send(payload.to_vec());
                                                    let _ = sink.send(tungstenite::Message::Pong(payload)).await;
                                                }
                                                Some(Ok(tungstenite::Message::Pong(payload))) => {
                                                    let _ = pong_tx.send(payload.to_vec());
                                                }
                                                Some(Ok(tungstenite::Message::Close(_))) | None => break,
                                                _ => {}
                                            }
                                        }
                                        _ = shutdown_rx.changed() => {
                                            break;
                                        }
                                        // Disconnect the current connection without stopping the server.
                                        // The outer accept loop will pick up the next reconnect.
                                        Some(()) = disconnect_rx.recv() => {
                                            let _ = sink.send(tungstenite::Message::Close(None)).await;
                                            break;
                                        }
                                        Some((code, reason)) = close_with_rx.recv() => {
                                            let frame = tungstenite::protocol::CloseFrame {
                                                code: code.into(),
                                                reason: reason.into(),
                                            };
                                            let _ = sink.send(tungstenite::Message::Close(Some(frame))).await;
                                            break;
                                        }
                                        // Go silent: park the socket halves (FD
                                        // stays open, no Close sent) and resume
                                        // accepting so the runtime's post-timeout
                                        // reconnect is picked up.
                                        Some(()) = silence_rx.recv() => {
                                            parked.push((sink, stream_ws));
                                            break;
                                        }
                                    }
                                }
                            }
                            Err(_) => break,
                        }
                    }
                    _ = shutdown_rx.changed() => {
                        break;
                    }
                }
            }
            drop(parked);
        });

        // Give the server time to bind.
        tokio::time::sleep(Duration::from_millis(50)).await;

        Self {
            port,
            kbs,
            connected_rx,
            cmd_tx,
            signal_rx,
            signal_envelope_rx,
            ack_rx,
            ping_tx,
            pong_rx,
            received_ping_rx,
            shutdown_tx,
            disconnect_tx,
            silence_tx,
            close_with_tx,
            abort_after_active,
            auto_ack,
        }
    }

    pub(crate) async fn recv_connection(&mut self, timeout: Duration) -> bool {
        tokio::time::timeout(timeout, self.connected_rx.recv())
            .await
            .ok()
            .flatten()
            .is_some()
    }

    pub(crate) async fn recv_signal(&mut self, timeout: Duration) -> Option<WireSignal> {
        tokio::time::timeout(timeout, self.signal_rx.recv())
            .await
            .ok()
            .flatten()
    }

    pub(crate) async fn recv_signal_envelope(
        &mut self,
        timeout: Duration,
    ) -> Option<serde_json::Value> {
        tokio::time::timeout(timeout, self.signal_envelope_rx.recv())
            .await
            .ok()
            .flatten()
    }

    pub(crate) async fn recv_ack(&mut self, timeout: Duration) -> Option<CommandAckMessage> {
        tokio::time::timeout(timeout, self.ack_rx.recv())
            .await
            .ok()
            .flatten()
    }

    pub(crate) fn send_ping(&self, payload: &[u8]) {
        let _ = self.ping_tx.send(payload.to_vec());
    }

    pub(crate) async fn recv_ping(&mut self, timeout: Duration) -> Option<Vec<u8>> {
        tokio::time::timeout(timeout, self.received_ping_rx.recv())
            .await
            .ok()
            .flatten()
    }

    pub(crate) async fn recv_pong(&mut self, timeout: Duration) -> Option<Vec<u8>> {
        tokio::time::timeout(timeout, self.pong_rx.recv())
            .await
            .ok()
            .flatten()
    }

    pub(crate) async fn shutdown(self) {
        let _ = self.shutdown_tx.send(true);
    }

    /// Send a WS Close frame to the currently-connected client, causing it
    /// to reconnect.  The mock server itself stays alive and will accept the
    /// next connection — use this to simulate a CP restart.
    pub(crate) fn disconnect_current(&self) {
        let _ = self.disconnect_tx.send(());
    }

    /// Silence the current connection: the mock parks the socket (keeping it
    /// half-open, no `Close`) and stops responding. The runtime can only notice
    /// via its liveness-ping timeout, after which it reconnects and the mock
    /// accepts the new connection.
    pub(crate) fn silence_current(&self) {
        let _ = self.silence_tx.send(());
    }

    /// Close the current connection with `code` and `reason`, the way the
    /// control plane refuses a handshake.
    pub(crate) fn close_current_with(&self, code: u16, reason: &str) {
        let _ = self.close_with_tx.send((code, reason.to_string()));
    }

    pub(crate) fn abort_after_next_active_agents(&self) {
        self.abort_after_active.store(true, Ordering::SeqCst);
    }

    pub(crate) fn set_auto_ack(&self, enabled: bool) {
        self.auto_ack.store(enabled, Ordering::SeqCst);
    }

    pub(crate) fn send_signal_ack(&self, signal_id: uuid::Uuid) {
        let _ = self.cmd_tx.send(
            serde_json::json!({
                "v": PROTOCOL_VERSION,
                "kind": "signalAck",
                "signalId": signal_id,
            })
            .to_string(),
        );
    }
}

impl MockControlPlane {
    pub(crate) fn send_signal_reject(&self, signal_id: uuid::Uuid, code: &str, reason: &str) {
        let _ = self.cmd_tx.send(
            serde_json::json!({
                "v": PROTOCOL_VERSION,
                "kind": "signalReject",
                "signalId": signal_id,
                "code": code,
                "reason": reason,
            })
            .to_string(),
        );
    }

    pub(crate) fn send_command_json(&self, mut command_json: serde_json::Value, command_id: &str) {
        if command_json["type"] == "SpawnAgent" {
            let command = command_json.as_object_mut().expect("command object");
            command
                .entry("projectSlug")
                .or_insert_with(|| serde_json::json!("unc"));
            command
                .entry("taskId")
                .or_insert_with(|| serde_json::json!("1"));
            command
                .entry("files")
                .or_insert_with(|| serde_json::json!([]));
            command
                .entry("executionGeneration")
                .or_insert_with(|| serde_json::json!(0));
            command
                .entry("spawnIncarnationId")
                .or_insert_with(|| serde_json::json!(uuid::Uuid::new_v4().to_string()));
        }
        let msg = serde_json::json!({
            "v": PROTOCOL_VERSION,
            "kind": "command",
            "commandId": command_id,
            "command": command_json,
        });
        let _ = self.cmd_tx.send(serde_json::to_string(&msg).unwrap());
    }
}

#[derive(Clone)]
pub(crate) struct TestWsClient {
    client: WsClient,
    _workdir: Arc<tempfile::TempDir>,
}

impl std::ops::Deref for TestWsClient {
    type Target = WsClient;
    fn deref(&self) -> &WsClient {
        &self.client
    }
}

impl TestWsClient {
    pub(crate) fn workdir_path(&self) -> std::path::PathBuf {
        self._workdir.path().to_path_buf()
    }

    pub(crate) async fn run(self) -> Result<(), unc_runtime::ws_client::WsClientError> {
        let result = self.client.run().await;
        drop(self._workdir);
        result
    }

    #[cfg(feature = "test-support")]
    pub(crate) fn with_persist_gate(
        mut self,
        gate: Arc<unc_runtime::ws_client::OutboxPersistGate>,
    ) -> Self {
        self.client = self.client.with_persist_gate(gate);
        self
    }

    #[cfg(feature = "test-support")]
    pub(crate) fn with_boot_executor(
        mut self,
        executor: Option<unc_runtime::blocking::BlockingExecutor>,
    ) -> Self {
        self.client = self.client.with_boot_executor(executor);
        self
    }
}

pub(crate) fn fixture_workdir() -> tempfile::TempDir {
    // Protocol fixtures isolate cold outbox I/O on tmpfs where available.
    // Hosts without writable tmpfs use the normal temporary directory.
    #[cfg(target_os = "linux")]
    if let Ok(root) = tempfile::Builder::new()
        .prefix("unc-ws-")
        .tempdir_in("/dev/shm")
    {
        return root;
    }
    tempfile::tempdir().unwrap()
}

pub(crate) fn fixture_client(client: WsClient, workdir: tempfile::TempDir) -> TestWsClient {
    let workdir = Arc::new(workdir);
    #[cfg(feature = "test-support")]
    let client = client
        .with_boot_executor(Some(unc_runtime::blocking::BlockingExecutor::named(
            "custom", 1,
        )))
        .with_boot_guard(workdir.clone());
    TestWsClient {
        client,
        _workdir: workdir,
    }
}

/// Create a WsClient connected to the mock server.
pub(crate) fn create_client(
    port: u16,
    engine: Arc<RuntimeEngine>,
    shutdown_rx: watch::Receiver<bool>,
) -> TestWsClient {
    create_client_with_ping(port, engine, shutdown_rx, DEFAULT_PING_INTERVAL)
}

/// Like `create_client` but with an explicit liveness `ping_interval` so tests
/// can drive the ping / reconnect path deterministically without waiting the
/// production default.
pub(crate) fn create_client_with_ping(
    port: u16,
    engine: Arc<RuntimeEngine>,
    shutdown_rx: watch::Receiver<bool>,
    ping_interval: Duration,
) -> TestWsClient {
    create_client_with_timeouts(
        port,
        engine,
        shutdown_rx,
        ping_interval,
        DEFAULT_CONNECT_TIMEOUT,
    )
}

/// Like `create_client_with_ping` but also with an explicit `connect_timeout`
/// so tests can drive a stalled connect into the reconnect backoff.
pub(crate) fn create_client_with_timeouts(
    port: u16,
    engine: Arc<RuntimeEngine>,
    shutdown_rx: watch::Receiver<bool>,
    ping_interval: Duration,
    connect_timeout: Duration,
) -> TestWsClient {
    let guard = fixture_workdir();
    let workdir = guard.path().to_path_buf();
    let config = WsClientConfig {
        url: url::Url::parse(&format!("ws://127.0.0.1:{port}/ws/runtime")).unwrap(),
        runtime_id: "01TEST00000000000000000000".into(),
        api_key: "test-api-key".into(),
        kbs_url: None,
        version: "0.1.0-test".into(),
        adapter_catalog: std::sync::Arc::new(unc_runtime::adapter::AdapterCatalog::new(vec![
            AdapterInfo {
                id: "claude".into(),
                name: "Claude".into(),
                models: vec![
                    unc_runtime::types::ModelEntry {
                        tier: None,
                        family: None,
                        version: None,
                        label: None,
                        resolves_to: None,
                        id: "opus".into(),
                        context_length: Some(1_000_000),
                        output_limit: Some(128_000),
                        efforts: vec!["low".into(), "medium".into(), "high".into()],
                    },
                    unc_runtime::types::ModelEntry {
                        tier: None,
                        family: None,
                        version: None,
                        label: None,
                        resolves_to: None,
                        id: "sonnet".into(),
                        context_length: Some(1_000_000),
                        output_limit: Some(128_000),
                        efforts: vec!["low".into(), "medium".into(), "high".into()],
                    },
                    unc_runtime::types::ModelEntry {
                        tier: None,
                        family: None,
                        version: None,
                        label: None,
                        resolves_to: None,
                        id: "haiku".into(),
                        context_length: Some(200_000),
                        output_limit: Some(64_000),
                        efforts: vec![],
                    },
                ],
            },
        ])),
        supports_opencode_auth: false,
        mcp_url: None,
        allow_stdio_mcp: false,
        stdio_mcp_launchers: Default::default(),
        upstream_transport: Default::default(),
        codex_home: workdir.join("codex-home"),
        workdir,
        repos_dir: None,
        ping_interval,
        connect_timeout,
    };
    fixture_client(WsClient::new(config, engine, shutdown_rx), guard)
}

pub(crate) fn create_client_in_workdir(
    port: u16,
    engine: Arc<RuntimeEngine>,
    shutdown_rx: watch::Receiver<bool>,
    workdir: std::path::PathBuf,
) -> WsClient {
    WsClient::new(
        WsClientConfig {
            url: url::Url::parse(&format!("ws://127.0.0.1:{port}/ws/runtime")).unwrap(),
            runtime_id: "01TEST00000000000000000000".into(),
            api_key: "test-api-key".into(),
            kbs_url: None,
            version: "0.1.0-test".into(),
            adapter_catalog: std::sync::Arc::new(unc_runtime::adapter::AdapterCatalog::empty()),
            supports_opencode_auth: false,
            mcp_url: None,
            allow_stdio_mcp: false,
            stdio_mcp_launchers: Default::default(),
            upstream_transport: Default::default(),
            codex_home: workdir.join("codex-home"),
            workdir,
            repos_dir: None,
            ping_interval: DEFAULT_PING_INTERVAL,
            connect_timeout: DEFAULT_CONNECT_TIMEOUT,
        },
        engine,
        shutdown_rx,
    )
}

pub(crate) const T: Duration = Duration::from_secs(5);
pub(crate) const AGENT_IDLE_TIMEOUT: Duration = Duration::from_secs(30);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

pub(crate) fn envelope_signal_type(envelope: &serde_json::Value) -> &str {
    envelope["signal"]["type"]
        .as_str()
        .expect("signal envelope must carry a signal type")
}

pub(crate) fn envelope_signal_id(envelope: &serde_json::Value) -> uuid::Uuid {
    uuid::Uuid::parse_str(
        envelope["signalId"]
            .as_str()
            .expect("signal envelope must carry signalId"),
    )
    .expect("signalId must be a valid UUID")
}

pub(crate) fn envelope_connection_id(envelope: &serde_json::Value) -> uuid::Uuid {
    uuid::Uuid::parse_str(
        envelope["signal"]["connectionId"]
            .as_str()
            .expect("session signal must carry connectionId"),
    )
    .expect("connectionId must be a valid UUID")
}

pub(crate) fn envelope_stream_barrier(envelope: &serde_json::Value) -> (uuid::Uuid, u64) {
    let signal = &envelope["signal"];
    (
        uuid::Uuid::parse_str(signal["streamEpoch"].as_str().expect("streamEpoch")).unwrap(),
        signal["stateSequenceHighWater"]
            .as_u64()
            .expect("stateSequenceHighWater"),
    )
}

pub(crate) fn assert_snapshot_digest(
    envelope: &serde_json::Value,
    expected: unc_runtime::wire::SnapshotDigest,
) {
    let digest = envelope["signal"]["snapshotDigest"]
        .as_str()
        .expect("ActiveAgents must carry snapshotDigest");
    assert_eq!(digest, serde_json::to_value(expected).unwrap());
    assert_eq!(digest.len(), 64);
    assert!(
        digest
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)),
        "snapshotDigest must match ^[0-9a-f]{{64}}$: {digest}"
    );
}
