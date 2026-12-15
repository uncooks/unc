use std::sync::Arc;
use std::time::Duration;

use tokio::sync::watch;
use unc_runtime::RuntimeEngine;

#[path = "support/ws_protocol.rs"]
mod ws_support;
use ws_support::*;

#[tokio::test]
async fn real_emission_channel_replays_8193_in_order_across_process_and_ws_restart() {
    use std::collections::HashSet;
    use unc_runtime::types::{AgentId, ExitReason, Signal};

    const COUNT: usize = 8_193;
    // Durable entries the runtime keeps written and unacknowledged per session.
    const DELIVERY_WINDOW: usize = 64;
    let workdir = tempfile::tempdir().unwrap();
    let mut mock = MockControlPlane::start().await;

    // First runtime process opens/installs the durable creation path, then its
    // websocket process stops. Producers continue through the real engine
    // SignalSender; the 512-slot observer ring has no reader and is crossed
    // more than sixteen times without becoming a durability dependency.
    let first_engine = Arc::new(RuntimeEngine::new());
    let (first_shutdown_tx, first_shutdown_rx) = watch::channel(false);
    let first_client = create_client_in_workdir(
        mock.port,
        first_engine.clone(),
        first_shutdown_rx,
        workdir.path().to_path_buf(),
    );
    let first_handle = tokio::spawn(async move { first_client.run().await });
    let first_active = recv_session_bootstrap(&mut mock, T).await;
    let (first_epoch, first_high_water) = envelope_stream_barrier(&first_active);
    assert_eq!(first_high_water, 0);
    let _ = first_shutdown_tx.send(true);
    tokio::time::timeout(T, first_handle)
        .await
        .unwrap()
        .unwrap()
        .expect("client startup failed");

    let emission = first_engine.signal_sender();
    for index in 0..COUNT {
        emission
            .send(Signal::AgentExited {
                agent_id: AgentId::new(format!("overflow-{index}")),
                execution_generation: Some(1),
                spawn_incarnation_id: Some(uuid::Uuid::new_v4()),
                exit_code: Some(0),
                signal: None,
                exit_reason: ExitReason::Stopped,
            })
            .await
            .expect("real engine emission must reach the fsynced outbox");
    }
    drop(emission);
    drop(first_engine);

    // A fresh RuntimeEngine/WsClient pair models a complete runtime process
    // restart and reopens the same on-disk outbox. Withhold the first ACK, tear
    // down the socket, and prove reconnect sends byte-stable identity again.
    mock.set_auto_ack(false);
    let second_engine = Arc::new(RuntimeEngine::new());
    let (second_shutdown_tx, second_shutdown_rx) = watch::channel(false);
    let second_client = create_client_in_workdir(
        mock.port,
        second_engine,
        second_shutdown_rx,
        workdir.path().to_path_buf(),
    );
    let second_handle = tokio::spawn(async move { second_client.run().await });
    // Reopening an outbox of 8,193 fsynced entries precedes the Handshake and
    // takes seconds on a loaded CI disk.
    let second_active = recv_session_bootstrap(&mut mock, RESTART_HANDSHAKE_TIMEOUT).await;
    let (restart_epoch, restart_high_water) = envelope_stream_barrier(&second_active);
    assert_eq!(restart_epoch, first_epoch);
    assert_eq!(restart_high_water, COUNT as u64);
    let first_delivery = mock
        .recv_signal_envelope(T)
        .await
        .expect("first durable delivery");
    assert_eq!(first_delivery["signal"]["stateSequence"], 1);

    // The rest of the window is in flight behind the head, in ordinal order,
    // and nothing past it is written while every entry is unacknowledged.
    let mut window = vec![first_delivery];
    for expected_sequence in 2..=DELIVERY_WINDOW {
        let envelope = mock
            .recv_signal_envelope(T)
            .await
            .expect("restart session must fill its delivery window");
        assert_eq!(
            envelope["signal"]["stateSequence"],
            expected_sequence as u64
        );
        window.push(envelope);
    }
    assert!(
        mock.recv_signal_envelope(Duration::from_millis(250))
            .await
            .is_none(),
        "no entry past the delivery window may be written unacknowledged"
    );

    mock.disconnect_current();
    recv_session_bootstrap(&mut mock, Duration::from_secs(10)).await;
    // Reconnect resends the whole unacknowledged window from the head with
    // byte-stable identity, in ordinal order.
    for expected in &window {
        let replayed = mock
            .recv_signal_envelope(T)
            .await
            .expect("unacknowledged window replay");
        assert_eq!(&replayed, expected);
    }

    mock.set_auto_ack(true);
    let mut ids = HashSet::with_capacity(COUNT);
    for envelope in &window {
        let id = envelope_signal_id(envelope);
        mock.send_signal_ack(id);
        assert!(ids.insert(id), "duplicate signalId");
    }
    for expected_sequence in DELIVERY_WINDOW + 1..=COUNT {
        let envelope = mock
            .recv_signal_envelope(Duration::from_secs(30))
            .await
            .unwrap_or_else(|| panic!("missing sequence {expected_sequence}"));
        assert_eq!(envelope_signal_type(&envelope), "AgentExited");
        assert_eq!(
            envelope["signal"]["stateSequence"],
            expected_sequence as u64
        );
        assert_eq!(envelope["signal"]["streamEpoch"], restart_epoch.to_string());
        assert!(
            ids.insert(envelope_signal_id(&envelope)),
            "duplicate signalId"
        );
    }
    assert_eq!(ids.len(), COUNT);

    let _ = second_shutdown_tx.send(true);
    tokio::time::timeout(T, second_handle)
        .await
        .unwrap()
        .unwrap()
        .expect("client startup failed");
    mock.shutdown().await;
}

const RESTART_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(60);

/// Next envelope that is neither session bootstrap nor catalog/telemetry.
async fn recv_durable_envelope(
    mock: &mut MockControlPlane,
    timeout: Duration,
) -> Option<serde_json::Value> {
    loop {
        let envelope = mock.recv_signal_envelope(timeout).await?;
        if !matches!(
            envelope_signal_type(&envelope),
            "Handshake" | "ActiveAgents" | "AdapterCatalogUpdated"
        ) {
            return Some(envelope);
        }
    }
}

/// The next session's Handshake and ActiveAgents; returns ActiveAgents.
///
/// `handshake_timeout` covers the client's startup before its Handshake, which
/// includes reopening the durable outbox.
async fn recv_session_bootstrap(
    mock: &mut MockControlPlane,
    handshake_timeout: Duration,
) -> serde_json::Value {
    let handshake = mock
        .recv_signal_envelope(handshake_timeout)
        .await
        .expect("Handshake");
    assert_eq!(envelope_signal_type(&handshake), "Handshake");
    let active = mock.recv_signal_envelope(T).await.expect("ActiveAgents");
    assert_eq!(envelope_signal_type(&active), "ActiveAgents");
    active
}

/// The incident shape: the control plane commits the receipts of an ordered
/// and a compat-ordered signal, the runtime process dies before the ACKs, and
/// the restarted process replays them. The first session negotiated
/// repository ordering with a barrier WorktreeStatus; the restarted one never
/// does. The replay must still carry the exact stored identity, because the
/// control plane binds its receipt to it.
#[tokio::test]
async fn crash_before_ack_replays_ordered_and_compat_ordered_signals_with_stored_identity() {
    use unc_runtime::types::{AgentId, AgentState, Signal};

    let workdir = tempfile::tempdir().unwrap();
    let mut mock = MockControlPlane::start().await;
    mock.set_auto_ack(false);

    let first_engine = Arc::new(RuntimeEngine::new());
    let (first_shutdown_tx, first_shutdown_rx) = watch::channel(false);
    let first_client = create_client_in_workdir(
        mock.port,
        first_engine.clone(),
        first_shutdown_rx,
        workdir.path().to_path_buf(),
    );
    let first_handle = tokio::spawn(async move { first_client.run().await });
    recv_session_bootstrap(&mut mock, T).await;
    let incarnation = uuid::Uuid::new_v4();
    mock.send_command_json(
        serde_json::json!({
            "type": "WorktreeStatus",
            "agentId": "4573",
            "expectedExecutionGeneration": 1,
            "expectedSpawnIncarnationId": incarnation,
            "includeStreamBarrier": true,
        }),
        "barrier-probe",
    );
    mock.recv_ack(T).await.expect("WorktreeStatus answered");

    let emission = first_engine.signal_sender();
    emission
        .send(Signal::AgentStateChanged {
            agent_id: AgentId::new("4573"),
            execution_generation: Some(1),
            new_state: AgentState::Idle,
            spawn_incarnation_id: Some(incarnation),
            turn_epoch: Some(1),
            started_delivery_id: None,
            rss_bytes: None,
            cpu_percent: None,
            resource_refresh: None,
        })
        .await
        .expect("ordered signal persisted");
    emission
        .send(Signal::WorktreeChanged {
            agent_id: AgentId::new("4573"),
            execution_generation: Some(1),
            spawn_incarnation_id: Some(incarnation),
            observed_at: std::time::SystemTime::now(),
            dirty: true,
            changed_files: Vec::new(),
            summary_only: false,
            assigned_branch: Some("unc/ts-4/worker".into()),
            assigned_branch_head: Some("0123456789abcdef0123456789abcdef01234567".into()),
        })
        .await
        .expect("compat-ordered signal persisted");
    drop(emission);

    let mut first_delivery = Vec::new();
    for expected in ["AgentStateChanged", "WorktreeChanged"] {
        let envelope = recv_durable_envelope(&mut mock, T)
            .await
            .unwrap_or_else(|| panic!("first delivery of {expected}"));
        assert_eq!(envelope_signal_type(&envelope), expected);
        for field in ["streamEpoch", "stateSequence"] {
            assert!(
                envelope["signal"].get(field).is_some(),
                "first {expected} delivery carries {field}"
            );
        }
        first_delivery.push(envelope);
    }
    assert!(first_delivery[1]["signal"].get("observedAt").is_some());

    // Crash before either ACK: the process and its engine go away.
    let _ = first_shutdown_tx.send(true);
    tokio::time::timeout(T, first_handle)
        .await
        .unwrap()
        .unwrap()
        .expect("first client stopped");
    drop(first_engine);

    let second_engine = Arc::new(RuntimeEngine::new());
    let (second_shutdown_tx, second_shutdown_rx) = watch::channel(false);
    let second_client = create_client_in_workdir(
        mock.port,
        second_engine,
        second_shutdown_rx,
        workdir.path().to_path_buf(),
    );
    let second_handle = tokio::spawn(async move { second_client.run().await });
    recv_session_bootstrap(&mut mock, T).await;
    for expected in &first_delivery {
        let replayed = recv_durable_envelope(&mut mock, T)
            .await
            .expect("unacknowledged entry replayed after restart");
        assert_eq!(&replayed, expected, "replay keeps the stored identity");
        for field in ["streamEpoch", "stateSequence"] {
            assert!(replayed["signal"].get(field).is_some());
        }
        mock.send_signal_ack(envelope_signal_id(&replayed));
    }
    assert!(
        recv_durable_envelope(&mut mock, Duration::from_millis(250))
            .await
            .is_none(),
        "nothing else is pending"
    );

    let _ = second_shutdown_tx.send(true);
    tokio::time::timeout(T, second_handle)
        .await
        .unwrap()
        .unwrap()
        .expect("second client stopped");
    mock.shutdown().await;
}

/// A head entry the control plane can never accept is released by
/// `signalReject` into `quarantine/` with its reason, the entries behind it are
/// delivered, and a restarted process does not replay it.
#[tokio::test]
async fn rejected_head_entry_is_quarantined_and_frames_behind_it_are_delivered() {
    use unc_runtime::types::{AgentId, ExitReason, Signal};

    let workdir = tempfile::tempdir().unwrap();
    let mut mock = MockControlPlane::start().await;
    mock.set_auto_ack(false);
    let engine = Arc::new(RuntimeEngine::new());
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let client = create_client_in_workdir(
        mock.port,
        engine.clone(),
        shutdown_rx,
        workdir.path().to_path_buf(),
    );
    let handle = tokio::spawn(async move { client.run().await });
    let handshake = mock.recv_signal_envelope(T).await.expect("Handshake");
    assert_eq!(handshake["v"], unc_runtime::wire::PROTOCOL_VERSION);
    let active = mock.recv_signal_envelope(T).await.expect("ActiveAgents");
    assert_eq!(envelope_signal_type(&active), "ActiveAgents");

    let emission = engine.signal_sender();
    for index in 0..3 {
        emission
            .send(Signal::AgentExited {
                agent_id: AgentId::new(format!("poison-{index}")),
                execution_generation: Some(1),
                spawn_incarnation_id: Some(uuid::Uuid::new_v4()),
                exit_code: Some(0),
                signal: None,
                exit_reason: ExitReason::Stopped,
            })
            .await
            .expect("persisted");
    }
    drop(emission);
    let mut window = Vec::new();
    for _ in 0..3 {
        window.push(
            recv_durable_envelope(&mut mock, T)
                .await
                .expect("window delivery"),
        );
    }
    let head = envelope_signal_id(&window[0]);
    mock.send_signal_reject(
        head,
        "receipt_identity_conflict",
        "signalId was reused with a different canonical envelope identity",
    );
    for envelope in &window[1..] {
        mock.send_signal_ack(envelope_signal_id(envelope));
    }

    let quarantine = workdir
        .path()
        .join(".unc/runtime-signal-outbox-v6/01TEST00000000000000000000/quarantine");
    let deadline = tokio::time::Instant::now() + T;
    let (envelope_file, reason_file) = loop {
        let names: Vec<String> = std::fs::read_dir(&quarantine)
            .map(|entries| {
                entries
                    .filter_map(Result::ok)
                    .map(|entry| entry.file_name().to_string_lossy().into_owned())
                    .collect()
            })
            .unwrap_or_default();
        let envelope = names
            .iter()
            .find(|name| {
                name.starts_with(&format!("rejected-{head}-")) && !name.ends_with(".reason.json")
            })
            .cloned();
        let reason = names
            .iter()
            .find(|name| {
                name.starts_with(&format!("rejected-{head}-")) && name.ends_with(".reason.json")
            })
            .cloned();
        if let (Some(envelope), Some(reason)) = (envelope, reason) {
            break (envelope, reason);
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "rejected entry quarantined"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    };
    let stored: serde_json::Value =
        serde_json::from_slice(&std::fs::read(quarantine.join(&envelope_file)).unwrap()).unwrap();
    assert_eq!(envelope_signal_id(&stored), head);
    let reason: serde_json::Value =
        serde_json::from_slice(&std::fs::read(quarantine.join(&reason_file)).unwrap()).unwrap();
    assert_eq!(reason["code"], "receipt_identity_conflict");

    // Delivery continues past the released entry.
    let emission = engine.signal_sender();
    emission
        .send(Signal::AgentExited {
            agent_id: AgentId::new("after-poison"),
            execution_generation: Some(1),
            spawn_incarnation_id: Some(uuid::Uuid::new_v4()),
            exit_code: Some(0),
            signal: None,
            exit_reason: ExitReason::Stopped,
        })
        .await
        .expect("persisted");
    drop(emission);
    let next = recv_durable_envelope(&mut mock, T)
        .await
        .expect("frame behind the rejected one");
    assert_eq!(next["signal"]["agentId"], "after-poison");

    // Wait for the ACK batches to commit: only the newest entry is retained.
    let outbox = quarantine.parent().unwrap().to_path_buf();
    let retained_entry = format!("{:020}.json", next["ordinal"].as_u64().unwrap());
    let deadline = tokio::time::Instant::now() + T;
    loop {
        let entries: Vec<String> = std::fs::read_dir(&outbox)
            .unwrap()
            .filter_map(Result::ok)
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .filter(|name| name.len() == 25 && name.ends_with(".json"))
            .collect();
        if entries == [retained_entry.clone()] {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "ACKed entries removed, got {entries:?}"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    // A restarted process replays only what is still unacknowledged.
    let _ = shutdown_tx.send(true);
    tokio::time::timeout(T, handle)
        .await
        .unwrap()
        .unwrap()
        .expect("client stopped");
    drop(engine);
    let (second_shutdown_tx, second_shutdown_rx) = watch::channel(false);
    let second = create_client_in_workdir(
        mock.port,
        Arc::new(RuntimeEngine::new()),
        second_shutdown_rx,
        workdir.path().to_path_buf(),
    );
    let second_handle = tokio::spawn(async move { second.run().await });
    recv_session_bootstrap(&mut mock, T).await;
    let replayed = recv_durable_envelope(&mut mock, T)
        .await
        .expect("unacknowledged frame replayed");
    assert_eq!(replayed, next);
    assert!(
        recv_durable_envelope(&mut mock, Duration::from_millis(250))
            .await
            .is_none(),
        "the rejected entry is never replayed"
    );
    let _ = second_shutdown_tx.send(true);
    tokio::time::timeout(T, second_handle)
        .await
        .unwrap()
        .unwrap()
        .expect("second client stopped");
    mock.shutdown().await;
}
