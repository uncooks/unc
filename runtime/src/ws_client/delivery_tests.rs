//! Session-level tests for the delivery window and the telemetry lane, driven
//! over a real WebSocket against an in-process control plane.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use tokio::net::TcpListener;
use tokio::sync::{mpsc, watch};
use tokio_tungstenite::tungstenite;
use uuid::Uuid;

use super::outbox::{PendingSignal, PendingWindow};
use super::telemetry::TelemetryBuffer;
use super::*;
use crate::adapter::AdapterCatalog;
use crate::blocking::{isolate_test_executors, TestExecutorGuard};
use crate::engine::SignalSender;
use crate::types::{AgentState, ExitReason, TokenUsage};
use delivery::DELIVERY_TASK_SHARE;

const RUNTIME_ID: &str = "01TEST00000000000000000000";
const FRAME_TIMEOUT: Duration = Duration::from_secs(5);
/// Byte cap for the window tests: the 32 MiB production cap would make each
/// test write and validate tens of MiB of outbox entries.
const TEST_WINDOW_BYTES: usize = 32 * 1024;

/// A fetch result with every agent behind `frontier`.
fn fetched(entries: Vec<PendingSignal>, frontier: u64) -> PendingWindow {
    PendingWindow {
        entries,
        agent_frontiers: HashMap::new(),
        default_frontier: frontier,
    }
}

#[allow(dead_code)]
mod test_kbs {
    include!(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/support/kbs.rs"));
}
type Socket = test_kbs::AdmittedSocket;

struct Harness {
    _root: tempfile::TempDir,
    _shutdown: watch::Sender<bool>,
    listener: TcpListener,
    kbs: test_kbs::FakeKbs,
    engine: Arc<RuntimeEngine>,
    durable: Arc<DurableSignalStore>,
    client: WsClient,
    _executors: TestExecutorGuard,
}

impl Harness {
    /// Engine and client sharing one outbox and one telemetry buffer.
    async fn new() -> Self {
        let executors = isolate_test_executors(4, 4);
        let root = tempfile::tempdir().unwrap();
        let durable = Arc::new(
            DurableSignalStore::open(root.path(), RUNTIME_ID)
                .await
                .unwrap(),
        );
        Self::with_store(executors, root, durable).await
    }

    /// A harness whose sessions cap unacknowledged frame bytes at `byte_cap`.
    async fn with_window_bytes(byte_cap: usize) -> Self {
        let mut harness = Self::new().await;
        harness.client = harness.client.clone().with_delivery_window_bytes(byte_cap);
        harness
    }

    /// `executors` isolates the session's blocking lanes from the rest of the
    /// test binary; create it before any setup that touches the store.
    async fn with_store(
        executors: TestExecutorGuard,
        root: tempfile::TempDir,
        durable: Arc<DurableSignalStore>,
    ) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let engine = Arc::new(RuntimeEngine::new().with_repos_dir(Some(root.path().join("repos"))));
        engine
            .install_durable_signal_store(durable.clone())
            .await
            .unwrap();
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let client = WsClient::new(
            WsClientConfig {
                url: url::Url::parse(&format!("ws://127.0.0.1:{port}/ws/runtime")).unwrap(),
                runtime_id: RUNTIME_ID.into(),
                api_key: "test-api-key".into(),
                attestation_mode: Default::default(),
                kbs_url: None,
                version: "test".into(),
                adapter_catalog: Arc::new(AdapterCatalog::empty()),
                supports_opencode_auth: false,
                mcp_url: None,
                allow_stdio_mcp: false,
                stdio_mcp_launchers: Default::default(),
                upstream_transport: Default::default(),
                workdir: root.path().to_path_buf(),
                repos_dir: None,
                codex_home: root.path().join("codex-home"),
                ping_interval: Duration::from_secs(60),
                connect_timeout: DEFAULT_CONNECT_TIMEOUT,
            },
            engine.clone(),
            shutdown_rx,
        );
        engine.install_telemetry_buffer(client.telemetry.clone());
        Self {
            _root: root,
            _shutdown: shutdown_tx,
            listener,
            kbs: test_kbs::FakeKbs::default(),
            engine,
            durable,
            client,
            _executors: executors,
        }
    }

    fn sender(&self) -> SignalSender {
        self.engine.signal_sender()
    }

    /// Start a session and read its Handshake and ActiveAgents.
    async fn connect(
        &self,
        work_tx: &mpsc::Sender<SessionWork>,
    ) -> (tokio::task::JoinHandle<()>, Socket) {
        let client = self.client.clone();
        let durable = self.durable.clone();
        let work_tx = work_tx.clone();
        let session = tokio::spawn(async move {
            let mut signals = client.engine.subscribe_signals();
            let mut persisted = durable.subscribe();
            client
                .connect_and_run_session(
                    &mut signals,
                    &mut persisted,
                    &durable,
                    &work_tx,
                    &mut None,
                )
                .await
                .unwrap();
        });
        let mut socket = test_kbs::accept_from(&self.listener, &self.kbs).await;
        for expected in ["Handshake", "ActiveAgents"] {
            assert_eq!(next_frame(&mut socket).await["signal"]["type"], expected);
        }
        (session, socket)
    }
}

async fn next_frame(socket: &mut Socket) -> serde_json::Value {
    loop {
        let message = tokio::time::timeout(FRAME_TIMEOUT, socket.next())
            .await
            .expect("no frame from the runtime")
            .unwrap()
            .unwrap();
        if let tungstenite::Message::Text(text) = message {
            return serde_json::from_str(&text).unwrap();
        }
    }
}

/// The next frame, or `None` when the runtime stays silent for `wait`.
async fn frame_within(socket: &mut Socket, wait: Duration) -> Option<serde_json::Value> {
    tokio::time::timeout(wait, next_frame(socket)).await.ok()
}

async fn ack(socket: &mut Socket, signal_id: &serde_json::Value) {
    socket
        .send(tungstenite::Message::Text(
            serde_json::json!({
                "v": wire::PROTOCOL_VERSION, "kind": "signalAck", "signalId": signal_id,
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
}

async fn close(socket: &mut Socket, session: tokio::task::JoinHandle<()>) {
    socket
        .send(tungstenite::Message::Close(None))
        .await
        .unwrap();
    tokio::time::timeout(FRAME_TIMEOUT, session)
        .await
        .expect("session did not end on close")
        .unwrap();
}

async fn wait_pending(durable: &DurableSignalStore, expected: usize) {
    tokio::time::timeout(FRAME_TIMEOUT, async {
        while durable.pending_count().unwrap() != expected {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap_or_else(|_| {
        panic!(
            "outbox holds {} entries, expected {expected}",
            durable.pending_count().unwrap()
        )
    });
}

fn auth(index: usize) -> Signal {
    Signal::AuthComplete {
        adapter_type: format!("a{index}"),
    }
}

fn agent_text(agent: &str, text: &str) -> Signal {
    Signal::AgentMessage {
        agent_id: AgentId::new(agent),
        execution_generation: Some(1),
        spawn_incarnation_id: Some(Uuid::nil()),
        turn_epoch: Some(1),
        response_id: 1,
        text: text.into(),
        usage: None,
    }
}

fn text(frame: &serde_json::Value) -> &str {
    frame["signal"]["text"].as_str().unwrap()
}

fn adapter(frame: &serde_json::Value) -> &str {
    frame["signal"]["adapterType"].as_str().unwrap()
}

fn agent_relative(agent: &str) -> DurableRelativePath {
    DurableRelativePath {
        relative: agent.into(),
        root_device: 1,
        root_inode: 2,
        target_device: 0,
        target_inode: 0,
    }
}

fn exit_record(agent: &str, incarnation: Uuid) -> ExitedAgentRecord {
    ExitedAgentRecord {
        review_reservation: false,
        physical_cleanup_complete: false,
        installed_checkout: false,
        version: 2,
        agent_id: agent.into(),
        execution_generation: Some(7),
        spawn_incarnation_id: Some(incarnation),
        terminal_kind: ExitedAgentTerminalKind::AgentExited,
        phase: ExitedAgentPhase::Owned,
        signal_id: None,
        stream_epoch: None,
        state_sequence: None,
        ordinal: None,
        envelope_json: None,
        keep_worktree: true,
        service_disposition: ExitedAgentDisposition::Pending,
        worktree_disposition: ExitedAgentDisposition::Retained,
        worktree: None,
        bare_repo: None,
        runtime_private: Some(agent_relative(agent)),
        agent_dir: Some(agent_relative(agent)),
        live_session_facts: DurableLiveSessionFacts::default(),
        superseded: Vec::new(),
    }
}

fn exit_signal(agent: &str, incarnation: Uuid) -> Signal {
    Signal::AgentExited {
        agent_id: AgentId::new(agent),
        execution_generation: Some(7),
        spawn_incarnation_id: Some(incarnation),
        exit_code: Some(0),
        signal: None,
        exit_reason: ExitReason::Stopped,
    }
}

/// Publish an exit through the exited-agent record path, as the engine does.
async fn publish_exit(durable: &DurableSignalStore, agent: &str) -> Uuid {
    let incarnation = Uuid::new_v4();
    let prepared = durable
        .prepare_exited_agent(
            exit_record(agent, incarnation),
            exit_signal(agent, incarnation),
        )
        .await
        .unwrap();
    durable.publish_exited_agent(&prepared).await.unwrap();
    incarnation
}

async fn exit_phase(
    durable: &DurableSignalStore,
    agent: &str,
    incarnation: Uuid,
) -> ExitedAgentPhase {
    durable
        .exited_agent((agent.into(), Some(7), Some(incarnation)))
        .await
        .unwrap()
        .expect("exit record exists")
        .phase
}

#[tokio::test]
async fn window_keeps_64_unacked_accepts_any_ack_and_replays_from_head() {
    // One entry per unregistered agent, so no key reaches its share.
    let harness = Harness::new().await;
    let sender = harness.sender();
    for index in 0..70 {
        sender
            .send(agent_text(&format!("a{index}"), &format!("a{index}")))
            .await
            .unwrap();
    }
    let (work_tx, _work_rx) = mpsc::channel(SESSION_WORK_CAPACITY);
    let (session, mut socket) = harness.connect(&work_tx).await;
    let mut frames = Vec::new();
    for _ in 0..DELIVERY_WINDOW {
        frames.push(next_frame(&mut socket).await);
    }
    let sent: Vec<_> = frames.iter().map(text).collect();
    let expected: Vec<_> = (0..64).map(|index| format!("a{index}")).collect();
    assert_eq!(sent, expected);
    assert!(
        frame_within(&mut socket, Duration::from_millis(200))
            .await
            .is_none(),
        "a full window sends nothing more"
    );

    // An out-of-order ACK, its duplicate and an unknown id.
    ack(&mut socket, &frames[1]["signalId"]).await;
    ack(&mut socket, &frames[1]["signalId"]).await;
    ack(&mut socket, &serde_json::json!(Uuid::new_v4())).await;
    let refill = next_frame(&mut socket).await;
    assert_eq!(text(&refill), "a64");
    wait_pending(&harness.durable, 69).await;
    assert!(frame_within(&mut socket, Duration::from_millis(200))
        .await
        .is_none());
    close(&mut socket, session).await;

    let (session, mut socket) = harness.connect(&work_tx).await;
    let mut replayed = Vec::new();
    for _ in 0..DELIVERY_WINDOW {
        let frame = next_frame(&mut socket).await;
        let original = frames
            .iter()
            .chain(std::iter::once(&refill))
            .find(|original| original["signalId"] == frame["signalId"])
            .unwrap();
        assert!(frame["emittedAt"].is_u64());
        assert!(frame["ordinal"].is_u64());
        assert_eq!(frame["emittedAt"], original["emittedAt"]);
        assert_eq!(frame["ordinal"], original["ordinal"]);
        replayed.push(text(&frame).to_owned());
    }
    let expected: Vec<_> = (0..65)
        .filter(|index| *index != 1)
        .map(|index| format!("a{index}"))
        .collect();
    assert_eq!(
        replayed, expected,
        "reconnect resends the unacked FIFO from head"
    );
    close(&mut socket, session).await;
}

#[tokio::test]
async fn per_agent_flush_confirms_within_budget_while_other_agents_stay_unacked() {
    let harness = Harness::new().await;
    harness.engine.set_control_plane_connected(true);
    let own_id = crate::types::AgentId::new("submitting");
    let mut requests = harness
        .engine
        .install_repository_flush_for_test(own_id.clone())
        .await;
    let sender = harness.sender();
    let started = |agent: &str, session: &str| Signal::SessionStarted {
        agent_id: crate::types::AgentId::new(agent),
        execution_generation: Some(7),
        spawn_incarnation_id: Some(Uuid::new_v4()),
        session_id: session.into(),
        resumable: true,
        replaces_session_id: None,
    };
    sender.send(started("other", "before")).await.unwrap();
    sender.send(started("submitting", "own")).await.unwrap();
    let barrier = sender.barrier().await.unwrap();
    let (work_tx, _work_rx) = mpsc::channel(SESSION_WORK_CAPACITY);
    let (session, mut socket) = harness.connect(&work_tx).await;
    let other = next_frame(&mut socket).await;
    let own = next_frame(&mut socket).await;
    assert_eq!(other["signal"]["agentId"], "other");
    assert_eq!(own["signal"]["agentId"], "submitting");
    let hook = super::repository_flush_hook(Arc::downgrade(&harness.engine), own_id);
    let flush = tokio::spawn(async move {
        crate::mcp_proxy::await_repository_flush(&hook, crate::mcp_proxy::REPOSITORY_FLUSH_TIMEOUT)
            .await
    });
    requests.recv().await.unwrap().answer(Some(barrier));
    tokio::time::sleep(Duration::from_millis(25)).await;
    assert!(!flush.is_finished(), "own entry must be ACKed");
    let traffic = tokio::spawn({
        let sender = sender.clone();
        async move {
            for index in 0..24 {
                sender
                    .send(started("other", &format!("chatty-{index}")))
                    .await
                    .unwrap();
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        }
    });
    let began = tokio::time::Instant::now();
    ack(&mut socket, &own["signalId"]).await;
    assert!(tokio::time::timeout(Duration::from_secs(2), flush)
        .await
        .unwrap()
        .unwrap());
    assert!(began.elapsed() < Duration::from_secs(2));
    traffic.await.unwrap();
    let remaining = harness.durable.pending_after(None, 64).await.unwrap();
    assert!(remaining
        .iter()
        .any(|entry| entry.signal_id.to_string() == other["signalId"].as_str().unwrap()));
    assert!(remaining.len() >= 25);
    close(&mut socket, session).await;
}

#[tokio::test]
async fn prepared_exit_reservation_blocks_later_entries_in_the_window() {
    let harness = Harness::new().await;
    let incarnation = Uuid::new_v4();
    let prepared = harness
        .durable
        .prepare_exited_agent(
            exit_record("reserved", incarnation),
            exit_signal("reserved", incarnation),
        )
        .await
        .unwrap();
    harness.sender().send(auth(0)).await.unwrap();
    let (work_tx, _work_rx) = mpsc::channel(SESSION_WORK_CAPACITY);
    let (session, mut socket) = harness.connect(&work_tx).await;
    assert!(
        frame_within(&mut socket, Duration::from_millis(300))
            .await
            .is_none(),
        "an entry behind a Prepared reservation stays unsent"
    );
    harness
        .durable
        .publish_exited_agent(&prepared)
        .await
        .unwrap();
    assert_eq!(
        next_frame(&mut socket).await["signal"]["type"],
        "AgentExited"
    );
    assert_eq!(adapter(&next_frame(&mut socket).await), "a0");
    close(&mut socket, session).await;
}

#[tokio::test]
async fn every_acked_exit_in_a_batch_dispatches_its_teardown() {
    let harness = Harness::new().await;
    let agents = ["exit-a", "exit-b", "exit-c"];
    let mut incarnations = Vec::new();
    for agent in agents {
        incarnations.push(publish_exit(&harness.durable, agent).await);
    }
    let (work_tx, mut work_rx) = mpsc::channel(SESSION_WORK_CAPACITY);
    let (session, mut socket) = harness.connect(&work_tx).await;
    let mut frames = Vec::new();
    for _ in agents {
        frames.push(next_frame(&mut socket).await);
    }
    for frame in frames.iter().rev() {
        ack(&mut socket, &frame["signalId"]).await;
    }
    let mut torn_down = Vec::new();
    while torn_down.len() < agents.len() {
        match tokio::time::timeout(FRAME_TIMEOUT, work_rx.recv())
            .await
            .expect("teardown not dispatched")
            .unwrap()
        {
            SessionWork::TeardownAgentServices {
                agent_id,
                execution_generation,
                spawn_incarnation_id,
                ..
            } => torn_down.push((agent_id, execution_generation, spawn_incarnation_id)),
            SessionWork::Command { .. } => panic!("unexpected command"),
        }
    }
    torn_down.sort();
    let expected: Vec<_> = agents
        .iter()
        .zip(&incarnations)
        .map(|(agent, incarnation)| (agent.to_string(), Some(7), Some(*incarnation)))
        .collect();
    assert_eq!(torn_down, expected);
    for (agent, incarnation) in agents.iter().zip(&incarnations) {
        assert_eq!(
            exit_phase(&harness.durable, agent, *incarnation).await,
            ExitedAgentPhase::AckObserved
        );
    }
    close(&mut socket, session).await;
}

#[tokio::test]
async fn full_work_queue_leaves_the_exit_unacked_without_ending_the_session() {
    let harness = Harness::new().await;
    let incarnation = publish_exit(&harness.durable, "queued-exit").await;
    harness.sender().send(auth(0)).await.unwrap();
    let (work_tx, mut work_rx) = mpsc::channel(SESSION_WORK_CAPACITY);
    for _ in 0..SESSION_WORK_CAPACITY {
        work_tx
            .try_send(SessionWork::TeardownAgentServices {
                agent_id: "filler".into(),
                execution_generation: None,
                spawn_incarnation_id: None,
                superseded: Vec::new(),
            })
            .unwrap();
    }
    let (session, mut socket) = harness.connect(&work_tx).await;
    let exit = next_frame(&mut socket).await;
    assert_eq!(exit["signal"]["type"], "AgentExited");
    let later = next_frame(&mut socket).await;
    ack(&mut socket, &exit["signalId"]).await;
    ack(&mut socket, &later["signalId"]).await;
    wait_pending(&harness.durable, 1).await;
    assert_eq!(
        exit_phase(&harness.durable, "queued-exit", incarnation).await,
        ExitedAgentPhase::PublishedPendingAck,
        "the exit waits for a teardown slot"
    );
    assert!(
        !session.is_finished(),
        "a full work queue does not end the session"
    );

    work_rx.recv().await.unwrap();
    wait_pending(&harness.durable, 0).await;
    assert_eq!(
        exit_phase(&harness.durable, "queued-exit", incarnation).await,
        ExitedAgentPhase::AckObserved
    );
    let mut queued = Vec::new();
    while let Ok(work) = work_rx.try_recv() {
        if let SessionWork::TeardownAgentServices { agent_id, .. } = work {
            queued.push(agent_id);
        }
    }
    assert_eq!(queued.len(), SESSION_WORK_CAPACITY);
    assert_eq!(queued.last().map(String::as_str), Some("queued-exit"));
    close(&mut socket, session).await;
}

struct Execution {
    agent: String,
    incarnation: Uuid,
}

impl Execution {
    fn new(agent: impl Into<String>) -> Self {
        Self {
            agent: agent.into(),
            incarnation: Uuid::new_v4(),
        }
    }

    fn id(&self) -> AgentId {
        AgentId::new(self.agent.clone())
    }

    fn fact(&self) -> Signal {
        Signal::AgentStateChanged {
            agent_id: self.id(),
            execution_generation: Some(1),
            new_state: AgentState::Working(None),
            spawn_incarnation_id: Some(self.incarnation),
            turn_epoch: Some(1),
            started_delivery_id: None,
            rss_bytes: None,
            cpu_percent: None,
            resource_refresh: None,
        }
    }

    fn delta(&self, response_id: u64, text: &str) -> Signal {
        Signal::AgentResponseDelta {
            agent_id: self.id(),
            execution_generation: Some(1),
            spawn_incarnation_id: Some(self.incarnation),
            turn_epoch: Some(1),
            response_id,
            delta: text.into(),
        }
    }

    fn message(&self, response_id: u64) -> Signal {
        Signal::AgentMessage {
            agent_id: self.id(),
            execution_generation: Some(1),
            spawn_incarnation_id: Some(self.incarnation),
            turn_epoch: Some(1),
            response_id,
            text: "final".into(),
            usage: None,
        }
    }

    fn context(&self, used: u64, max: u64) -> Signal {
        Signal::ContextLength {
            agent_id: self.id(),
            execution_generation: Some(1),
            spawn_incarnation_id: Some(self.incarnation),
            turn_epoch: Some(1),
            tokens_used: used,
            tokens_max: max,
            compactions: None,
        }
    }

    fn usage(&self, input: u64) -> Signal {
        Signal::TokenUsage {
            agent_id: self.id(),
            execution_generation: Some(1),
            spawn_incarnation_id: Some(self.incarnation),
            usage: TokenUsage {
                input_tokens: input,
                ..TokenUsage::default()
            },
        }
    }

    fn exited(&self) -> Signal {
        Signal::AgentExited {
            agent_id: self.id(),
            execution_generation: Some(1),
            spawn_incarnation_id: Some(self.incarnation),
            exit_code: Some(0),
            signal: None,
            exit_reason: ExitReason::Stopped,
        }
    }
}

fn is_telemetry_frame(frame: &serde_json::Value) -> bool {
    matches!(
        frame["signal"]["type"].as_str(),
        Some("ContextLength" | "TokenUsage" | "AgentResponseDelta")
    )
}

#[tokio::test]
async fn backlog_of_ten_executions_keeps_order_and_bounds_telemetry() {
    const EXECUTIONS: usize = 10;
    const FACTS: u64 = 20;
    let harness = Harness::new().await;
    let sender = harness.sender();
    let executions: Vec<_> = (0..EXECUTIONS)
        .map(|index| Execution::new(format!("backlog-{index}")))
        .collect();
    for fact in 0..FACTS {
        for execution in &executions {
            sender.send(execution.delta(fact, "x")).await.unwrap();
            sender.send(execution.context(fact, 100)).await.unwrap();
            sender.send(execution.context(fact, 0)).await.unwrap();
            sender.send(execution.usage(fact)).await.unwrap();
            sender.send(execution.fact()).await.unwrap();
        }
    }
    assert_eq!(
        harness.durable.pending_count().unwrap(),
        EXECUTIONS * FACTS as usize,
        "telemetry never enters the outbox"
    );

    let (work_tx, _work_rx) = mpsc::channel(SESSION_WORK_CAPACITY);
    let (session, mut socket) = harness.connect(&work_tx).await;
    let mut facts_seen: HashMap<String, u64> = HashMap::new();
    let mut telemetry: HashMap<String, Vec<serde_json::Value>> = HashMap::new();
    let mut last_sequence = 0;
    let mut facts = 0;
    while facts < EXECUTIONS * FACTS as usize {
        let frame = next_frame(&mut socket).await;
        let signal = &frame["signal"];
        let agent = signal["agentId"].as_str().unwrap().to_owned();
        if is_telemetry_frame(&frame) {
            let seen = facts_seen.get(&agent).copied().unwrap_or(0);
            match signal["type"].as_str().unwrap() {
                "AgentResponseDelta" => assert_eq!(
                    signal["responseId"].as_u64().unwrap(),
                    seen,
                    "delta {} of {agent} arrives between facts {} and {}",
                    signal["responseId"],
                    seen.saturating_sub(1),
                    seen
                ),
                _ => assert_eq!(seen, FACTS - 1, "gauges follow the last fact before them"),
            }
            telemetry.entry(agent).or_default().push(frame);
            continue;
        }
        assert_eq!(signal["type"], "AgentStateChanged");
        let sequence = signal["stateSequence"].as_u64().unwrap();
        assert!(sequence > last_sequence, "durable frames keep global order");
        last_sequence = sequence;
        *facts_seen.entry(agent).or_default() += 1;
        facts += 1;
        ack(&mut socket, &frame["signalId"]).await;
    }
    while let Some(frame) = frame_within(&mut socket, Duration::from_millis(200)).await {
        assert!(is_telemetry_frame(&frame));
        let agent = frame["signal"]["agentId"].as_str().unwrap().to_owned();
        telemetry.entry(agent).or_default().push(frame);
    }
    assert_eq!(telemetry.len(), EXECUTIONS);
    for (agent, frames) in &telemetry {
        assert!(
            frames.len() <= 11,
            "{agent} sent {} telemetry frames",
            frames.len()
        );
        let types: Vec<_> = frames
            .iter()
            .map(|frame| frame["signal"]["type"].as_str().unwrap())
            .collect();
        assert_eq!(
            types
                .iter()
                .filter(|kind| **kind == "AgentResponseDelta")
                .count(),
            8
        );
        let contexts: Vec<_> = frames
            .iter()
            .filter(|frame| frame["signal"]["type"] == "ContextLength")
            .map(|frame| frame["signal"]["tokensMax"].as_u64().unwrap())
            .collect();
        assert_eq!(contexts, [100, 0], "positive window first, then count-only");
        assert_eq!(
            types.iter().filter(|kind| **kind == "TokenUsage").count(),
            1
        );
    }
    close(&mut socket, session).await;
}

#[tokio::test]
async fn deltas_superseded_by_their_message_are_never_sent() {
    let harness = Harness::new().await;
    let sender = harness.sender();
    let execution = Execution::new("superseded");
    for _ in 0..100 {
        sender.send(execution.delta(5, "chunk")).await.unwrap();
        sender.send(execution.fact()).await.unwrap();
    }
    sender.send(execution.message(5)).await.unwrap();

    let (work_tx, _work_rx) = mpsc::channel(SESSION_WORK_CAPACITY);
    let (session, mut socket) = harness.connect(&work_tx).await;
    let mut durable = 0;
    while durable < 101 {
        let frame = next_frame(&mut socket).await;
        assert_ne!(frame["signal"]["type"], "AgentResponseDelta");
        durable += 1;
        ack(&mut socket, &frame["signalId"]).await;
    }
    assert!(frame_within(&mut socket, Duration::from_millis(200))
        .await
        .is_none());
    close(&mut socket, session).await;
}

#[tokio::test]
async fn gauges_precede_the_exit_and_unsent_telemetry_survives_reconnect() {
    let harness = Harness::new().await;
    let sender = harness.sender().ordered_publisher();
    let execution = Execution::new("exiting");
    sender.send(execution.fact()).await.unwrap();
    sender.send(execution.usage(41)).await.unwrap();
    sender.send(execution.context(10, 100)).await.unwrap();
    sender.send(execution.exited()).await.unwrap();
    // The exit's publication is awaited, so everything before it is published.

    let (work_tx, _work_rx) = mpsc::channel(SESSION_WORK_CAPACITY);
    let (session, mut socket) = harness.connect(&work_tx).await;
    let mut received = Vec::new();
    for _ in 0..4 {
        let frame = next_frame(&mut socket).await;
        received.push(frame["signal"]["type"].as_str().unwrap().to_owned());
    }
    assert_eq!(
        received,
        [
            "AgentStateChanged",
            "TokenUsage",
            "ContextLength",
            "AgentExited"
        ]
    );
    close(&mut socket, session).await;

    // Emitted while no session is connected.
    let other = Execution::new("between-sessions");
    harness.sender().send(other.usage(7)).await.unwrap();
    harness.sender().send(other.context(3, 0)).await.unwrap();
    assert_eq!(harness.durable.pending_count().unwrap(), 2);
    let (session, mut socket) = harness.connect(&work_tx).await;
    let mut replay = Vec::new();
    while let Some(frame) = frame_within(&mut socket, Duration::from_millis(300)).await {
        replay.push(frame["signal"]["type"].as_str().unwrap().to_owned());
    }
    assert_eq!(
        replay,
        [
            "AgentStateChanged",
            "AgentExited",
            "TokenUsage",
            "ContextLength"
        ],
        "durable entries replay, telemetry that was sent is not resent, new telemetry arrives"
    );
    close(&mut socket, session).await;
}

#[tokio::test]
async fn codex_promotion_orders_the_telemetry_emitted_around_it() {
    // Delimit content so credential prefixes cannot span the ordering markers.
    crate::redaction::register(b"refresh-token").unwrap();
    let executors = isolate_test_executors(4, 4);
    let root = tempfile::tempdir().unwrap();
    let durable = Arc::new(
        DurableSignalStore::open_with_codex_home(
            root.path(),
            RUNTIME_ID,
            root.path().join("codex-home"),
        )
        .await
        .unwrap(),
    );
    let harness = Harness::with_store(executors, root, durable).await;
    let sender = harness.sender().ordered_publisher();
    let execution = Execution::new("codex-promoted");
    let candidate = sender
        .send_codex_candidate(
            Signal::SessionStarted {
                agent_id: execution.id(),
                execution_generation: Some(1),
                spawn_incarnation_id: Some(execution.incarnation),
                session_id: "session-1".into(),
                resumable: false,
                replaces_session_id: None,
            },
            "sessions/rollout-1.jsonl".into(),
        )
        .await
        .unwrap();
    sender.send(execution.delta(1, "before.")).await.unwrap();
    assert!(sender.promote_codex_candidate(candidate).await.unwrap());
    sender.send(execution.delta(1, "after.")).await.unwrap();
    sender.send(execution.usage(5)).await.unwrap();
    sender.barrier().await;

    let (work_tx, _work_rx) = mpsc::channel(SESSION_WORK_CAPACITY);
    let (session, mut socket) = harness.connect(&work_tx).await;
    let mut received = Vec::new();
    while let Some(frame) = frame_within(&mut socket, Duration::from_millis(300)).await {
        let signal = &frame["signal"];
        received.push(match signal["type"].as_str().unwrap() {
            "AgentResponseDelta" => format!("delta {}", signal["delta"].as_str().unwrap()),
            other => other.to_owned(),
        });
    }
    assert_eq!(
        received,
        [
            "SessionStarted",
            "delta before.",
            "SessionResumable",
            "delta after.",
            "TokenUsage"
        ]
    );
    close(&mut socket, session).await;
}

#[tokio::test]
async fn exit_teardown_of_an_in_flight_batch_survives_socket_close() {
    let harness = Harness::new().await;
    harness.sender().send(auth(0)).await.unwrap();
    let agents = ["gated-a", "gated-b"];
    let mut incarnations = Vec::new();
    for agent in agents {
        incarnations.push(publish_exit(&harness.durable, agent).await);
    }
    let (work_tx, mut work_rx) = mpsc::channel(SESSION_WORK_CAPACITY);
    let (session, mut socket) = harness.connect(&work_tx).await;
    let auth_frame = next_frame(&mut socket).await;
    let exits = [next_frame(&mut socket).await, next_frame(&mut socket).await];

    // Hold the writer so the AuthComplete batch stays in flight while both
    // exit ACKs queue up behind it and then form one batch.
    let pause = |gate: Arc<crate::blocking::DelayGate>| {
        let durable = harness.durable.clone();
        tokio::spawn(async move { durable.pause_writer_for_test(gate).await })
    };
    wait_idle(&harness.durable).await;
    let first = Arc::new(crate::blocking::DelayGate::default());
    let first_hold = pause(first.clone());
    while first.entered() == 0 {
        tokio::task::yield_now().await;
    }
    ack(&mut socket, &auth_frame["signalId"]).await;
    wait_queued(&harness.durable, 1).await;
    for exit in &exits {
        ack(&mut socket, &exit["signalId"]).await;
    }
    // The session handles frames in order, so its Pong proves it queued both
    // exit ACKs behind the in-flight batch.
    socket
        .send(tungstenite::Message::Ping(tungstenite::Bytes::new()))
        .await
        .unwrap();
    loop {
        let message = tokio::time::timeout(FRAME_TIMEOUT, socket.next())
            .await
            .expect("no pong")
            .unwrap()
            .unwrap();
        if matches!(message, tungstenite::Message::Pong(_)) {
            break;
        }
    }
    let second = Arc::new(crate::blocking::DelayGate::default());
    let second_hold = pause(second.clone());
    wait_queued(&harness.durable, 2).await;
    first.release();
    first_hold.await.unwrap();
    while second.entered() == 0 {
        tokio::task::yield_now().await;
    }
    // The exit batch and the window refill are queued behind the second hold.
    wait_queued(&harness.durable, 2).await;
    close(&mut socket, session).await;
    assert!(
        work_rx.try_recv().is_err(),
        "nothing is torn down before commit"
    );

    second.release();
    second_hold.await.unwrap();
    let mut torn_down = Vec::new();
    while torn_down.len() < agents.len() {
        match tokio::time::timeout(FRAME_TIMEOUT, work_rx.recv())
            .await
            .expect("teardown of a committed exit was lost with the session")
            .unwrap()
        {
            SessionWork::TeardownAgentServices {
                agent_id,
                spawn_incarnation_id,
                ..
            } => torn_down.push((agent_id, spawn_incarnation_id)),
            SessionWork::Command { .. } => panic!("unexpected command"),
        }
    }
    torn_down.sort();
    let expected: Vec<_> = agents
        .iter()
        .zip(&incarnations)
        .map(|(agent, incarnation)| (agent.to_string(), Some(*incarnation)))
        .collect();
    assert_eq!(torn_down, expected);
}

async fn wait_queued(durable: &DurableSignalStore, expected: usize) {
    tokio::time::timeout(FRAME_TIMEOUT, async {
        while durable.queued_requests_for_test() < expected {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("writer request was not queued");
}

async fn wait_idle(durable: &DurableSignalStore) {
    tokio::time::timeout(FRAME_TIMEOUT, async {
        while durable.queued_requests_for_test() > 0 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("writer did not go idle");
}

/// The next text frame with its size on the wire.
async fn next_sized_frame(socket: &mut Socket) -> (serde_json::Value, usize) {
    loop {
        let message = tokio::time::timeout(FRAME_TIMEOUT, socket.next())
            .await
            .expect("no frame from the runtime")
            .unwrap()
            .unwrap();
        if let tungstenite::Message::Text(text) = message {
            return (serde_json::from_str(&text).unwrap(), text.len());
        }
    }
}

#[tokio::test]
async fn window_bytes_stay_under_the_cap_and_refill_in_order_after_acks() {
    // Three entries of different agents fit under the cap with room for
    // frame overhead; a fourth crosses it. The small fifth entry is of the
    // fourth's agent, so it waits behind it.
    const ENTRY_PAYLOAD: usize = 10_000;
    let harness = Harness::with_window_bytes(TEST_WINDOW_BYTES).await;
    let sender = harness.sender();
    let names: Vec<String> = (0..5)
        .map(|index| {
            let pad = if index == 4 { 0 } else { ENTRY_PAYLOAD };
            format!("a{index}-{}", "x".repeat(pad))
        })
        .collect();
    for (index, name) in names.iter().enumerate() {
        sender
            .send(agent_text(&format!("a{}", index.min(3)), name))
            .await
            .unwrap();
    }
    let (work_tx, _work_rx) = mpsc::channel(SESSION_WORK_CAPACITY);
    let (session, mut socket) = harness.connect(&work_tx).await;

    let mut unacked: Vec<(serde_json::Value, usize)> = Vec::new();
    let mut received = Vec::new();
    for _ in 0..3 {
        let frame = next_sized_frame(&mut socket).await;
        received.push(text(&frame.0).to_owned());
        unacked.push(frame);
    }
    let unacked_bytes = |frames: &[(serde_json::Value, usize)]| -> usize {
        frames.iter().map(|(_, len)| len).sum()
    };
    assert!(unacked_bytes(&unacked) <= TEST_WINDOW_BYTES);
    assert!(
        frame_within(&mut socket, Duration::from_millis(300))
            .await
            .is_none(),
        "a fourth 10 kB frame would cross the byte cap"
    );

    // One ACK frees 10 kB: the held entry and the small one behind it go out.
    let (first, _) = unacked.remove(0);
    ack(&mut socket, &first["signalId"]).await;
    for _ in 0..2 {
        let frame = next_sized_frame(&mut socket).await;
        received.push(text(&frame.0).to_owned());
        unacked.push(frame);
        assert!(unacked_bytes(&unacked) <= TEST_WINDOW_BYTES);
    }
    for (frame, _) in unacked.drain(..) {
        ack(&mut socket, &frame["signalId"]).await;
    }
    wait_pending(&harness.durable, 0).await;
    assert_eq!(received, names, "every entry delivered once, in order");
    close(&mut socket, session).await;
}

#[tokio::test]
async fn an_empty_window_admits_one_frame_larger_than_the_byte_cap() {
    let telemetry = TelemetryBuffer::new();
    let mut window = DeliveryWindow::with_byte_cap(TEST_WINDOW_BYTES);
    let entry = |ordinal: u64, len: usize| PendingSignal {
        ordinal,
        signal_id: Uuid::new_v4(),
        json: format!("\"{}\"", "x".repeat(len)),
        agent_exit: None,
        agent_id: None,
    };
    window.extend(fetched(
        vec![entry(0, TEST_WINDOW_BYTES + 1), entry(1, 16)],
        2,
    ));
    let mut sink = Vec::<tungstenite::Message>::new()
        .sink_map_err(|never: std::convert::Infallible| -> tungstenite::Error { match never {} });
    window.flush(&mut sink, &telemetry).await.unwrap();
    let sent = sink.get_ref();
    assert_eq!(
        sent.len(),
        1,
        "the next frame waits while the window holds the cap"
    );
    assert_eq!(sent[0].len(), TEST_WINDOW_BYTES + 3);
}

#[tokio::test(start_paused = true)]
async fn stalled_delivery_write_errors_and_keeps_entry_replayable() {
    let telemetry = TelemetryBuffer::new();
    let mut window = DeliveryWindow::with_byte_cap(TEST_WINDOW_BYTES);
    let json =
        serde_json::json!({"signal": {"type": "AuthComplete", "adapterType": "codex"}}).to_string();
    window.extend(fetched(
        vec![PendingSignal {
            ordinal: 0,
            signal_id: Uuid::new_v4(),
            json: json.clone(),
            agent_exit: None,
            agent_id: None,
        }],
        1,
    ));
    let mut stalled = Box::pin(futures_util::sink::unfold(
        (),
        |(), _: tungstenite::Message| async {
            std::future::pending::<Result<(), tungstenite::Error>>().await
        },
    ));
    let start = tokio::time::Instant::now();
    let error = window.flush(&mut stalled, &telemetry).await.unwrap_err();
    assert!(error
        .to_string()
        .contains("control-plane durable delivery send"));
    assert_eq!(start.elapsed(), crate::ws_timeouts::WS_WRITE_TIMEOUT);
    let mut sink = Vec::<tungstenite::Message>::new()
        .sink_map_err(|never: std::convert::Infallible| -> tungstenite::Error { match never {} });
    window.flush(&mut sink, &telemetry).await.unwrap();
    assert_eq!(sink.get_ref().len(), 1);
    assert_eq!(sink.get_ref()[0].to_text().unwrap(), json);
}

#[tokio::test]
async fn flush_sends_repository_signals_in_their_stored_ordered_shape() {
    // The stored envelope is the receipt identity the control plane binds to
    // its signalId. A session must never rewrite it, whatever was negotiated
    // before: a replay in another shape is an identity conflict.
    let telemetry = TelemetryBuffer::new();
    let mut window = DeliveryWindow::with_byte_cap(TEST_WINDOW_BYTES);
    let epoch = Uuid::new_v4();
    let stored = |ordinal: u64, signal: crate::types::Signal| {
        let signal_id = Uuid::new_v4();
        let order = crate::types::StateStreamOrder {
            stream_epoch: epoch,
            state_sequence: ordinal + 7,
        };
        PendingSignal {
            ordinal,
            signal_id,
            json: serde_json::to_string(
                &crate::wire::signal_to_wire(&signal, Some(order)).into_envelope(signal_id),
            )
            .unwrap(),
            agent_exit: None,
            agent_id: None,
        }
    };
    let entries = vec![
        stored(
            0,
            crate::types::Signal::WorktreeChanged {
                agent_id: crate::types::AgentId::new("1"),
                execution_generation: Some(1),
                spawn_incarnation_id: Some(Uuid::nil()),
                observed_at: std::time::SystemTime::UNIX_EPOCH,
                dirty: true,
                changed_files: Vec::new(),
                summary_only: false,
                assigned_branch: Some("unc/t-1/coordinator".into()),
                assigned_branch_head: Some("a".repeat(40)),
            },
        ),
        stored(
            1,
            crate::types::Signal::CommitDetected {
                agent_id: crate::types::AgentId::new("1"),
                execution_generation: Some(1),
                spawn_incarnation_id: Some(Uuid::nil()),
                observed_at: std::time::SystemTime::UNIX_EPOCH,
                sha: "abc1234".into(),
                branch: "main".into(),
                message: "commit".into(),
                changed_files: Vec::new(),

                patch_id: None,
            },
        ),
    ];
    let expected: Vec<serde_json::Value> = entries
        .iter()
        .map(|entry| serde_json::from_str(&entry.json).unwrap())
        .collect();
    window.extend(fetched(entries, 2));
    let mut sink = Vec::<tungstenite::Message>::new()
        .sink_map_err(|never: std::convert::Infallible| -> tungstenite::Error { match never {} });
    window.flush(&mut sink, &telemetry).await.unwrap();
    let sent: Vec<serde_json::Value> = sink
        .get_ref()
        .iter()
        .map(|message| serde_json::from_str(message.to_text().unwrap()).unwrap())
        .collect();
    assert_eq!(sent, expected);
    for frame in &sent {
        assert!(frame.pointer("/signal/streamEpoch").is_some());
        assert!(frame.pointer("/signal/stateSequence").is_some());
        assert!(frame.pointer("/signal/observedAt").is_some());
    }
}

#[tokio::test]
async fn repo_fetch_hints_bypass_the_durable_outbox() {
    let harness = Harness::new().await;
    let sender = harness.sender();
    let incarnation = Uuid::new_v4();
    for _ in 0..100 {
        sender
            .send(Signal::RepoFetchDue {
                agent_id: AgentId::new("repo-hint"),
                execution_generation: 7,
                spawn_incarnation_id: incarnation,
            })
            .await
            .unwrap();
    }
    assert_eq!(harness.durable.pending_count().unwrap(), 0);
    let buffer = &harness.client.telemetry;
    assert_eq!(
        buffer.frames_for_test(&("repo-hint".into(), Some(7), Some(incarnation))),
        1
    );
}

fn padded(label: &str, pad: usize) -> String {
    format!("{label}-{}", "x".repeat(pad))
}

fn label(frame: &serde_json::Value) -> &str {
    text(frame).split('-').next().unwrap()
}

async fn next_fetch(
    fetches: &mut mpsc::UnboundedReceiver<(usize, tokio::sync::oneshot::Sender<()>)>,
) -> (usize, tokio::sync::oneshot::Sender<()>) {
    tokio::time::timeout(FRAME_TIMEOUT, fetches.recv())
        .await
        .expect("the session fetches")
        .unwrap()
}

async fn wait_agent_acked(durable: &DurableSignalStore, agent: &str, barrier: u64) {
    tokio::time::timeout(
        FRAME_TIMEOUT,
        durable.wait_agent_acked_below(agent, barrier, |_| {}),
    )
    .await
    .expect("agent entries ACKed")
    .unwrap();
}

#[tokio::test]
async fn one_tasks_backlog_does_not_delay_another_tasks_flush_ack() {
    const BACKLOG: usize = 2_000;
    let harness = Harness::new().await;
    harness
        .durable
        .register_agent_task("a", "t1")
        .await
        .unwrap();
    harness
        .durable
        .register_agent_task("b", "t2")
        .await
        .unwrap();
    let sender = harness.sender();
    futures_util::future::join_all(
        (0..BACKLOG).map(|index| sender.send(agent_text("a", &format!("a{index}")))),
    )
    .await
    .into_iter()
    .for_each(|sent| {
        sent.unwrap();
    });
    sender.send(agent_text("b", "b0")).await.unwrap();
    let barrier = sender.barrier().await.unwrap();
    assert_eq!(harness.durable.pending_count().unwrap(), BACKLOG + 1);

    let (work_tx, _work_rx) = mpsc::channel(SESSION_WORK_CAPACITY);
    let (session, mut socket) = harness.connect(&work_tx).await;
    let mut frames = Vec::new();
    for _ in 0..=DELIVERY_TASK_SHARE {
        frames.push(next_frame(&mut socket).await);
    }
    assert!(
        frame_within(&mut socket, Duration::from_millis(200))
            .await
            .is_none(),
        "t1 holds its share and t2 has nothing more"
    );
    let own: Vec<_> = frames
        .iter()
        .filter(|frame| frame["signal"]["agentId"] == "b")
        .collect();
    assert_eq!(own.len(), 1, "b's frame is in the first window");
    assert_eq!(text(own[0]), "b0");

    ack(&mut socket, &own[0]["signalId"]).await;
    wait_agent_acked(&harness.durable, "b", barrier).await;
    assert_eq!(harness.durable.pending_count().unwrap(), BACKLOG);
    close(&mut socket, session).await;
}

#[tokio::test]
async fn ack_completing_during_an_empty_fetch_still_refills_the_window() {
    let harness = Harness::new().await;
    harness
        .durable
        .register_agent_task("a", "t1")
        .await
        .unwrap();
    let sender = harness.sender();
    for index in 0..20 {
        sender
            .send(agent_text("a", &format!("a{index}")))
            .await
            .unwrap();
    }
    let (hook, mut fetches) = mpsc::unbounded_channel();
    harness.durable.fetch_hook.set(hook).unwrap();
    // Pruned by the session once an ACK batch moves the head past ordinal 0.
    let probe: super::telemetry::ExecutionKey = ("probe".into(), None, None);
    harness.client.telemetry.record_ordinal(probe.clone(), 0);

    let (work_tx, _work_rx) = mpsc::channel(SESSION_WORK_CAPACITY);
    let (session, mut socket) = harness.connect(&work_tx).await;
    let (fetched, release) = next_fetch(&mut fetches).await;
    assert_eq!(fetched, DELIVERY_TASK_SHARE);
    release.send(()).unwrap();
    let mut frames = Vec::new();
    for _ in 0..DELIVERY_TASK_SHARE {
        frames.push(next_frame(&mut socket).await);
    }
    // The follow-up fetch finds t1 at its share and stays in flight.
    let (fetched, held) = next_fetch(&mut fetches).await;
    assert_eq!(fetched, 0);

    ack(&mut socket, &frames[0]["signalId"]).await;
    tokio::time::timeout(FRAME_TIMEOUT, async {
        while harness.client.telemetry.ordinal_for_test(&probe).is_some() {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("the ACK batch completed while the fetch was in flight");
    held.send(()).unwrap();

    // No new append: the completed ACK alone makes the session fetch again.
    let (fetched, release) = next_fetch(&mut fetches).await;
    assert_eq!(fetched, 1);
    release.send(()).unwrap();
    assert_eq!(text(&next_frame(&mut socket).await), "a16");
    close(&mut socket, session).await;
}

#[tokio::test]
async fn a_byte_blocked_task_does_not_hold_back_another_tasks_frame() {
    // Two 7 kB frames fill most of t1's half of the cap; the third waits.
    const PAD: usize = 7_000;
    let harness = Harness::with_window_bytes(TEST_WINDOW_BYTES).await;
    harness
        .durable
        .register_agent_task("a", "t1")
        .await
        .unwrap();
    harness
        .durable
        .register_agent_task("b", "t2")
        .await
        .unwrap();
    let sender = harness.sender();
    for index in 0..3 {
        sender
            .send(agent_text("a", &padded(&format!("a{index}"), PAD)))
            .await
            .unwrap();
    }
    let (work_tx, _work_rx) = mpsc::channel(SESSION_WORK_CAPACITY);
    let (session, mut socket) = harness.connect(&work_tx).await;
    assert_eq!(label(&next_frame(&mut socket).await), "a0");
    assert_eq!(label(&next_frame(&mut socket).await), "a1");
    assert!(
        frame_within(&mut socket, Duration::from_millis(300))
            .await
            .is_none(),
        "a2 would take t1 past half the byte cap"
    );

    sender.send(agent_text("b", "b0")).await.unwrap();
    let barrier = sender.barrier().await.unwrap();
    let own = next_frame(&mut socket).await;
    assert_eq!(text(&own), "b0");
    ack(&mut socket, &own["signalId"]).await;
    wait_agent_acked(&harness.durable, "b", barrier).await;
    assert_eq!(harness.durable.pending_count().unwrap(), 3);
    close(&mut socket, session).await;
}

#[tokio::test]
async fn a_globally_byte_blocked_frame_waits_only_for_frames_in_flight() {
    // Four tasks' 7.5 kB frames nearly fill the 32 KiB cap. A fifth task's
    // 12 kB frame needs two of them ACKed; each task has another 7.5 kB frame
    // that would fit as soon as one is.
    const SMALL: usize = 7_500;
    const BIG: usize = 12_000;
    let harness = Harness::with_window_bytes(TEST_WINDOW_BYTES).await;
    for index in 1..=5 {
        harness
            .durable
            .register_agent_task(&format!("a{index}"), &format!("t{index}"))
            .await
            .unwrap();
    }
    let sender = harness.sender();
    sender
        .send(agent_text("a1", &padded("a1n0", SMALL)))
        .await
        .unwrap();
    let first_acked = sender.barrier().await.unwrap();
    for index in 2..=4 {
        sender
            .send(agent_text(
                &format!("a{index}"),
                &padded(&format!("a{index}n0"), SMALL),
            ))
            .await
            .unwrap();
    }
    for index in 1..=4 {
        sender
            .send(agent_text(
                &format!("a{index}"),
                &padded(&format!("a{index}n1"), SMALL),
            ))
            .await
            .unwrap();
    }
    sender
        .send(agent_text("a5", &padded("big", BIG)))
        .await
        .unwrap();
    let (work_tx, _work_rx) = mpsc::channel(SESSION_WORK_CAPACITY);
    let (session, mut socket) = harness.connect(&work_tx).await;
    let mut in_flight = Vec::new();
    for expected in ["a1n0", "a2n0", "a3n0", "a4n0"] {
        let frame = next_frame(&mut socket).await;
        assert_eq!(label(&frame), expected);
        in_flight.push(frame);
    }

    // One ACK frees too little for the big frame, and its bytes stay
    // reserved for it instead of going to a1's next frame.
    ack(&mut socket, &in_flight[0]["signalId"]).await;
    wait_agent_acked(&harness.durable, "a1", first_acked).await;
    ack(&mut socket, &in_flight[1]["signalId"]).await;
    assert_eq!(label(&next_frame(&mut socket).await), "big");
    close(&mut socket, session).await;
}

#[tokio::test]
async fn registration_moving_a_byte_blocked_agent_to_its_task_keeps_its_order() {
    const PAD: usize = 10_000;
    let harness = Harness::with_window_bytes(TEST_WINDOW_BYTES).await;
    let sender = harness.sender();
    // A backlog from before the agent had a task: keyed by the agent.
    for index in 0..2 {
        sender
            .send(agent_text("x", &padded(&format!("x{index}"), PAD)))
            .await
            .unwrap();
    }
    let (work_tx, _work_rx) = mpsc::channel(SESSION_WORK_CAPACITY);
    let (session, mut socket) = harness.connect(&work_tx).await;
    let first = next_frame(&mut socket).await;
    assert_eq!(label(&first), "x0");
    assert!(
        frame_within(&mut socket, Duration::from_millis(300))
            .await
            .is_none(),
        "x1 would take the agent past half the byte cap"
    );

    // SpawnAgent registers the agent; its next entry is fetched under the
    // task while x1 is still waiting.
    harness
        .durable
        .register_agent_task("x", "t1")
        .await
        .unwrap();
    sender.send(agent_text("x", "x2")).await.unwrap();
    assert!(
        frame_within(&mut socket, Duration::from_millis(300))
            .await
            .is_none(),
        "x2 waits behind x1"
    );

    ack(&mut socket, &first["signalId"]).await;
    assert_eq!(label(&next_frame(&mut socket).await), "x1");
    assert_eq!(label(&next_frame(&mut socket).await), "x2");
    close(&mut socket, session).await;
}

#[tokio::test]
async fn telemetry_waits_only_for_its_own_agents_earlier_entries() {
    let telemetry = TelemetryBuffer::new();
    let mut window = DeliveryWindow::with_byte_cap(TEST_WINDOW_BYTES);
    let delta = |agent: &str, text: &str| Signal::AgentResponseDelta {
        agent_id: AgentId::new(agent),
        execution_generation: Some(1),
        spawn_incarnation_id: Some(Uuid::nil()),
        turn_epoch: Some(1),
        response_id: 1,
        delta: text.into(),
    };
    let key = |agent: &str| -> super::telemetry::ExecutionKey {
        (agent.into(), Some(1), Some(Uuid::nil()))
    };
    // a's backlog from ordinal 5 is not fetched; b's entry at 50 is.
    telemetry.record_ordinal(key("a"), 10);
    telemetry.record_ordinal(key("b"), 50);
    assert!(telemetry.push(delta("a", "after a10")));
    assert!(telemetry.push(delta("b", "after b50")));
    window.extend(PendingWindow {
        entries: vec![PendingSignal {
            ordinal: 50,
            signal_id: Uuid::new_v4(),
            json: serde_json::to_string(
                &crate::wire::signal_to_wire(&agent_text("b", "b50"), None)
                    .into_envelope(Uuid::new_v4()),
            )
            .unwrap(),
            agent_exit: None,
            agent_id: Some("b".into()),
        }],
        agent_frontiers: HashMap::from([("a".to_string(), 5)]),
        default_frontier: 51,
    });
    let mut sink = Vec::<tungstenite::Message>::new()
        .sink_map_err(|never: std::convert::Infallible| -> tungstenite::Error { match never {} });
    window.flush(&mut sink, &telemetry).await.unwrap();
    let sent: Vec<serde_json::Value> = sink
        .get_ref()
        .iter()
        .map(|message| serde_json::from_str(message.to_text().unwrap()).unwrap())
        .collect();
    assert_eq!(sent.len(), 2);
    assert_eq!(sent[0]["signal"]["text"], "b50");
    assert_eq!(sent[1]["signal"]["delta"], "after b50");
    assert_eq!(telemetry.frames_for_test(&key("a")), 1);
    assert_eq!(telemetry.frames_for_test(&key("b")), 0);
}
