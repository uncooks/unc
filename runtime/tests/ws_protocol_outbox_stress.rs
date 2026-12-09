use std::sync::Arc;
use std::time::Duration;

use tokio::sync::watch;
use unc_runtime::RuntimeEngine;

#[path = "support/ws_protocol.rs"]
mod ws_support;
use ws_support::*;

#[tokio::test(flavor = "current_thread")]
async fn full_outbox_inline_emission_keeps_socket_reader_live() {
    use unc_runtime::types::Signal;

    // Durable entries the runtime keeps written and unacknowledged per
    // session for one delivery key. Every filler is agent-less, so all of
    // them share the runtime's key.
    const DELIVERY_WINDOW: usize = 16;
    // This pins the production count limit. Keeping the records tiny makes the
    // count quota, rather than the byte quota, the admission constraint.
    const OUTBOX_COUNT_LIMIT: usize = 16_384;
    // The disk writer group-commits up to this many queued appends in one
    // directory fsync. Sending one record at a time pays one fsync per record,
    // 16,384 in all; batches of this size pay one per batch.
    const APPEND_BATCH: usize = 64;
    // Turns a deadlock into a failed assertion rather than a hung run.
    const FILL_TIMEOUT: Duration = Duration::from_secs(600);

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
    let client_handle = tokio::spawn(async move { client.run().await });

    let _ = mock.recv_signal_envelope(T).await; // Handshake
    let _ = mock.recv_signal_envelope(T).await; // ActiveAgents

    let emission = engine.signal_sender();
    let fill = |index: usize| {
        let emission = emission.clone();
        async move {
            emission
                .send(Signal::AuthRequired {
                    adapter_type: format!("quota-fill-{index}"),
                    url: None,
                    needs_code: false,
                    code: None,
                })
                .await
                .expect("quota filler must persist");
        }
    };
    tokio::time::timeout(FILL_TIMEOUT, async {
        // The delivery window's order is asserted below, so it is written one
        // record at a time. The rest is only counted, so it goes in concurrent
        // batches the writer can group-commit.
        for index in 0..DELIVERY_WINDOW {
            fill(index).await;
        }
        for start in (DELIVERY_WINDOW..OUTBOX_COUNT_LIMIT).step_by(APPEND_BATCH) {
            let end = (start + APPEND_BATCH).min(OUTBOX_COUNT_LIMIT);
            futures_util::future::join_all((start..end).map(fill)).await;
        }
    })
    .await
    .expect("filling the count quota must not deadlock the runtime");

    let head = mock
        .recv_signal_envelope(T)
        .await
        .expect("full outbox head must be in flight");
    assert_eq!(envelope_signal_type(&head), "AuthRequired");
    assert_eq!(head["signal"]["adapterType"], "quota-fill-0");
    let head_id = envelope_signal_id(&head);

    // The rest of the old session's delivery window is in flight behind the
    // head, in ordinal order, and nothing past the window is written.
    let mut old_window = vec![head.clone()];
    for index in 1..DELIVERY_WINDOW {
        let envelope = mock
            .recv_signal_envelope(T)
            .await
            .expect("old session must fill its delivery window");
        assert_eq!(
            envelope["signal"]["adapterType"],
            format!("quota-fill-{index}")
        );
        old_window.push(envelope);
    }
    assert!(
        mock.recv_signal_envelope(Duration::from_millis(250))
            .await
            .is_none(),
        "no entry past the delivery window may be written unacknowledged"
    );

    // Unsupported authentication emits AuthFailed synchronously from the
    // engine handler. At full quota that emission waits for capacity.
    mock.send_command_json(
        serde_json::json!({
            "type": "AuthenticateCLI",
            "adapterType": "claude",
            "credentials": null,
        }),
        "cmd-stale-session",
    );
    assert!(
        mock.recv_ack(Duration::from_millis(250)).await.is_none(),
        "command must remain pending until capacity is released"
    );

    // The command is blocked, but the socket reader remains independently
    // scheduled and must answer control frames before any capacity exists.
    mock.send_ping(b"reader-live");
    assert_eq!(
        mock.recv_pong(T).await.as_deref(),
        Some(b"reader-live".as_slice())
    );

    // A Close must also remain readable. The reconnect-loop actor retains the
    // already-admitted command, but its ACK remains bound to this old session.
    mock.disconnect_current();
    let handshake = mock
        .recv_signal_envelope(Duration::from_secs(10))
        .await
        .expect("reconnect Handshake");
    assert_eq!(envelope_signal_type(&handshake), "Handshake");
    let active_agents = mock
        .recv_signal_envelope(T)
        .await
        .expect("reconnect ActiveAgents");
    assert_eq!(envelope_signal_type(&active_agents), "ActiveAgents");
    // The replacement session resends the whole unacknowledged window from
    // the head, byte-identical and in ordinal order.
    for expected in &old_window {
        let replayed = mock
            .recv_signal_envelope(T)
            .await
            .expect("reconnect must replay the unacknowledged window");
        assert_eq!(&replayed, expected);
    }

    // Releasing the head lets the old command finish exactly once, but its ACK
    // receiver disappeared with the old socket and must never leak onto this
    // replacement connection.
    mock.set_auto_ack(true);
    mock.send_signal_ack(head_id);
    assert!(
        mock.recv_ack(Duration::from_millis(300)).await.is_none(),
        "obsolete session ACK must not publish on the replacement socket"
    );

    // The replacement session retries the exact same command. The process-
    // lifetime ordered executor replays its completed result without emitting
    // a second AuthFailed or returning a misleading duplicate-side-effect
    // error.
    mock.send_command_json(
        serde_json::json!({
            "type": "AuthenticateCLI",
            "adapterType": "claude",
            "credentials": null,
        }),
        "cmd-stale-session",
    );
    let replayed_ack = mock
        .recv_ack(T)
        .await
        .expect("replacement retry must receive recorded ACK");
    assert_eq!(replayed_ack.command_id, "cmd-stale-session");
    assert!(replayed_ack.accepted);

    // The same bounded actor remains live for replacement-session work.
    mock.send_command_json(
        serde_json::json!({
            "type": "SendInput",
            "agentId": "replacement-missing",
            "text": "replacement responsiveness probe",
            "expectedExecutionGeneration": 0,
            "expectedSpawnIncarnationId": "550e8400-e29b-41d4-a716-446655440200"
        }),
        "cmd-replacement-responsive",
    );
    let command_ack = mock
        .recv_ack(T)
        .await
        .expect("replacement session command must be processed");
    assert_eq!(command_ack.command_id, "cmd-replacement-responsive");
    assert!(!command_ack.accepted, "unknown agent must reject");
    assert!(
        mock.recv_ack(Duration::from_millis(300)).await.is_none(),
        "command must be acknowledged exactly once"
    );

    // The off-reader worker keeps one FIFO lane per agent. Two immediately
    // adjacent commands for one agent keep their command and ACK order even
    // while the durable backlog drains.
    for (command_id, agent_id) in [("ordered-1", "missing-1"), ("ordered-2", "missing-1")] {
        mock.send_command_json(
            serde_json::json!({
                    "type": "SendInput",
                    "agentId": agent_id,
                    "text": "ordering probe",
            "expectedExecutionGeneration": 0,
                "expectedSpawnIncarnationId": "550e8400-e29b-41d4-a716-446655440200"
            }),
            command_id,
        );
    }
    for expected in ["ordered-1", "ordered-2"] {
        let ack = mock.recv_ack(T).await.expect("ordered command ack");
        assert_eq!(ack.command_id, expected);
    }

    // The released slot contains the command's AuthFailed signal at the FIFO
    // tail. Drain the retained fillers and prove exactly one logical emission.
    // The 16 replayed fillers were read above; 16,368 fillers and the
    // AuthFailed remain.
    let mut auth_failed = 0;
    for _ in 0..OUTBOX_COUNT_LIMIT - DELIVERY_WINDOW + 1 {
        let envelope = mock
            .recv_signal_envelope(Duration::from_secs(30))
            .await
            .expect("durable FIFO must drain through command emission");
        match envelope_signal_type(&envelope) {
            "AuthRequired" => {}
            "AuthFailed" => {
                auth_failed += 1;
                assert_eq!(envelope["signal"]["adapterType"], "claude");
            }
            other => panic!("unexpected durable signal {other}"),
        }
    }
    assert_eq!(auth_failed, 1, "command must emit exactly once");
    assert!(
        mock.recv_signal_envelope(Duration::from_millis(300))
            .await
            .is_none(),
        "durable command signal must not be duplicated"
    );

    let _ = shutdown_tx.send(true);
    tokio::time::timeout(T, client_handle)
        .await
        .expect("client shutdown")
        .expect("client task")
        .expect("client startup failed");
    mock.shutdown().await;
}
