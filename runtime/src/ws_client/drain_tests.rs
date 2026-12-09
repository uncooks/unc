use super::*;

fn client(engine: Arc<RuntimeEngine>, workdir: &std::path::Path) -> WsClient {
    WsClient::new(
        WsClientConfig {
            url: "ws://127.0.0.1:1".parse().unwrap(),
            runtime_id: "01TEST00000000000000000000".into(),
            api_key: "test".into(),
            attestation_mode: Default::default(),
            kbs_url: None,
            version: "test".into(),
            adapter_catalog: Arc::new(AdapterCatalog::empty()),
            supports_opencode_auth: false,
            mcp_url: None,
            allow_stdio_mcp: false,
            stdio_mcp_launchers: Default::default(),
            upstream_transport: Default::default(),
            workdir: workdir.into(),
            repos_dir: None,
            codex_home: workdir.join("codex"),
            ping_interval: DEFAULT_PING_INTERVAL,
            connect_timeout: DEFAULT_CONNECT_TIMEOUT,
        },
        engine,
        watch::channel(false).1,
    )
}

#[tokio::test]
async fn drain_waits_for_live_and_closed_per_agent_publisher_queues() {
    for close_publisher in [false, true] {
        crate::test_clock::frozen(async {
            let _executors = crate::blocking::isolate_test_executors(1, 1);
            let dir = tempfile::tempdir().unwrap();
            let store = Arc::new(
                DurableSignalStore::open(dir.path(), "01TEST00000000000000000000")
                    .await
                    .unwrap(),
            );
            let engine = Arc::new(RuntimeEngine::new());
            engine
                .install_durable_signal_store(store.clone())
                .await
                .unwrap();
            let client = client(engine.clone(), dir.path());
            let publisher = engine.signal_sender().ordered_publisher();
            let gate = Arc::new(crate::blocking::DelayGate::default());
            let _release = crate::blocking::ReleaseGateOnDrop(gate.clone());
            let paused = tokio::spawn({
                let store = store.clone();
                let gate = gate.clone();
                async move { store.pause_writer_for_test(gate).await }
            });
            gate.wait_for_entries(1).await;
            for adapter in ["first", "last"] {
                publisher
                    .send(Signal::AuthComplete {
                        adapter_type: adapter.into(),
                    })
                    .await
                    .unwrap();
            }
            let publisher = if close_publisher {
                drop(publisher);
                None
            } else {
                Some(publisher)
            };
            let budget = Duration::from_millis(50);
            let publication = tokio::task::unconstrained(client.drain(budget));
            tokio::pin!(publication);
            assert!(futures_util::poll!(publication.as_mut()).is_pending());
            tokio::time::advance(budget / 2).await;
            assert!(futures_util::poll!(publication.as_mut()).is_pending());
            tokio::time::advance(budget * 2).await;
            assert_eq!(publication.await, DrainOutcome::PublicationTimeout);
            gate.release();
            paused.await.unwrap();

            let ack = tokio::task::unconstrained(client.drain(budget));
            tokio::pin!(ack);
            assert!(futures_util::poll!(ack.as_mut()).is_pending());
            // A later publisher flush orders the per-agent barrier replies.
            assert!(engine.signal_sender().flush_publishers().await);
            assert!(futures_util::poll!(ack.as_mut()).is_pending());
            // A later writer barrier orders the drain's direct publication barrier.
            store.publication_barrier().await.unwrap();
            assert!(futures_util::poll!(ack.as_mut()).is_pending());
            tokio::time::advance(budget / 2).await;
            assert!(futures_util::poll!(ack.as_mut()).is_pending());
            tokio::time::advance(budget * 2).await;
            assert_eq!(ack.await, DrainOutcome::AckTimeout);
            let pending = store.pending_after(None, 2).await.unwrap();
            assert_eq!(pending.len(), 2, "timed-out drain retains both signals");

            let drain = tokio::task::unconstrained(client.drain(budget));
            tokio::pin!(drain);
            assert!(futures_util::poll!(drain.as_mut()).is_pending());
            // A later publisher flush orders the per-agent barrier replies.
            assert!(engine.signal_sender().flush_publishers().await);
            assert!(futures_util::poll!(drain.as_mut()).is_pending());
            // A later writer barrier orders the drain's direct publication barrier.
            store.publication_barrier().await.unwrap();
            assert!(futures_util::poll!(drain.as_mut()).is_pending());
            store
                .acknowledge(&pending[0], pending[0].signal_id)
                .await
                .unwrap();
            assert!(
                futures_util::poll!(drain.as_mut()).is_pending(),
                "final entry remains unacked"
            );
            assert_eq!(
                store.pending().await.unwrap().unwrap().signal_id,
                pending[1].signal_id
            );
            store
                .acknowledge(&pending[1], pending[1].signal_id)
                .await
                .unwrap();
            assert_eq!(drain.await, DrainOutcome::Complete);
            assert!(store.pending().await.unwrap().is_none());
            drop(publisher);
        })
        .await;
    }
}

#[tokio::test]
async fn begin_shutdown_cancels_blocked_command_and_drains_its_accepted_write() {
    crate::test_clock::frozen(async {
        let _executors = crate::blocking::isolate_test_executors(1, 1);
        let dir = tempfile::tempdir().unwrap();
        let engine = Arc::new(RuntimeEngine::new());
        let store = Arc::new(
            DurableSignalStore::open(dir.path(), "01TEST00000000000000000000")
                .await
                .unwrap(),
        );
        engine
            .install_durable_signal_store(store.clone())
            .await
            .unwrap();
        let client = client(engine, dir.path());
        let gate = Arc::new(crate::blocking::DelayGate::default());
        let _release = crate::blocking::ReleaseGateOnDrop(gate.clone());
        let paused = tokio::spawn({
            let store = store.clone();
            let gate = gate.clone();
            async move { store.pause_writer_for_test(gate).await }
        });
        tokio::time::timeout(Duration::from_secs(2), async {
            while gate.entered() == 0 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        let command_client = client.clone();
        let command = tokio::spawn(async move {
            command_client
                .handle_command_message(
                    &serde_json::json!({
                        "v": wire::PROTOCOL_VERSION, "kind": "command", "commandId": "auth",
                        "command": {"type": "AuthenticateCLI", "adapterType": "unsupported"}
                    })
                    .to_string(),
                    None,
                    &Arc::new(std::sync::Mutex::new(TunnelMap::new())),
                    std::time::Duration::ZERO,
                )
                .await
        });
        tokio::time::timeout(Duration::from_secs(2), async {
            while store.queued_requests_for_test() == 0 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        tokio::time::timeout(Duration::from_secs(1), client.begin_shutdown())
            .await
            .unwrap();
        assert!(
            command.await.unwrap().is_none(),
            "cancelled commands have no definitive ACK"
        );
        let budget = Duration::from_millis(50);
        let publication = tokio::task::unconstrained(client.drain(budget));
        tokio::pin!(publication);
        // The first poll submits the drain barrier behind the gated writer job.
        assert!(futures_util::poll!(publication.as_mut()).is_pending());
        // Cross the deadline and Tokio's millisecond timer rounding.
        tokio::time::advance(budget * 2).await;
        assert_eq!(publication.await, DrainOutcome::PublicationTimeout);
        gate.release();
        paused.await.unwrap();
        let ack = tokio::task::unconstrained(client.drain(budget));
        tokio::pin!(ack);
        assert!(futures_util::poll!(ack.as_mut()).is_pending());
        // This FIFO barrier completes after the drain's publication barrier and
        // the cancelled command's accepted write. Poll into ACK waiting before
        // consuming the deadline, regardless of disk or executor scheduling.
        store.publication_barrier().await.unwrap();
        assert!(futures_util::poll!(ack.as_mut()).is_pending());
        // Cross the deadline and Tokio's millisecond timer rounding.
        tokio::time::advance(budget * 2).await;
        assert_eq!(ack.await, DrainOutcome::AckTimeout);
        let pending = store.pending().await.unwrap().unwrap();
        store
            .acknowledge(&pending, pending.signal_id)
            .await
            .unwrap();
        assert_eq!(
            client.drain(Duration::from_secs(1)).await,
            DrainOutcome::Complete
        );
    })
    .await;
}
