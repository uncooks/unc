use super::*;
use crate::ws_client::{DrainOutcome, WsClient, WsClientConfig, DEFAULT_PING_INTERVAL};

#[tokio::test]
async fn full_outbox_without_control_plane_reaches_drain_and_stops_client() {
    let _executors = crate::blocking::isolate_test_executors(1, 1);
    let work = tempfile::tempdir().unwrap();
    // Reserve the port without accepting a WebSocket. Every probe times out,
    // so the runtime has no connected control plane capable of acknowledging.
    let absent_cp = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let engine = Arc::new(RuntimeEngine::new());
    let (shutdown, rx) = watch::channel(false);
    let client = WsClient::new(
        WsClientConfig {
            url: format!("ws://{}", absent_cp.local_addr().unwrap())
                .parse()
                .unwrap(),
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
            workdir: work.path().into(),
            repos_dir: None,
            codex_home: work.path().join("codex"),
            ping_interval: DEFAULT_PING_INTERVAL,
            connect_timeout: Duration::from_millis(100),
        },
        engine.clone(),
        rx,
    );
    let runner = client.clone();
    let running = tokio::spawn(async move { runner.run().await });
    let sender = engine.signal_sender();
    let store = tokio::time::timeout(Duration::from_secs(60), async {
        loop {
            if let Some(store) = sender.durable_store() {
                break store;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    sender
        .send(Signal::AuthComplete {
            adapter_type: "retained".into(),
        })
        .await
        .unwrap();
    store.force_count_quota_full().unwrap();

    let (stop_token, stop_rx) = tokio::sync::oneshot::channel();
    let stopped = Arc::new(AtomicBool::new(false));
    engine.dev_servers.write().await.insert(
        AgentId::new("shutdown"),
        crate::dev_server::DevServerHandle {
            dev_server_id: "blocked-stop-record".into(),
            execution_generation: Some(1),
            spawn_incarnation_id: Some(uuid::Uuid::new_v4()),
            port: 12345,
            pgid: i32::MAX,
            stopped: stopped.clone(),
            _stop_token: stop_token,
            reaped: None,
            removal_capacity: Default::default(),
        },
    );
    crate::test_clock::frozen(async {
        let stop_started = tokio::time::Instant::now();
        client.begin_shutdown().await;
        let stop = tokio::task::unconstrained(engine.stop_all_agents());
        tokio::pin!(stop);
        assert!(futures_util::poll!(stop.as_mut()).is_pending());
        assert_eq!(tokio::time::Instant::now(), stop_started);
        assert!(stopped.load(Ordering::SeqCst));
        assert!(
            stop_rx.await.is_err(),
            "dev-server stop token is released before publication"
        );
        // Stop effects precede the final-capture and terminal-publication budget.
        tokio::time::advance(Duration::from_secs(74)).await;
        assert!(futures_util::poll!(stop.as_mut()).is_pending());
        tokio::time::advance(Duration::from_secs(2)).await;
        stop.await;
        let budget = Duration::from_millis(100);
        let drain = tokio::task::unconstrained(client.drain(budget));
        tokio::pin!(drain);
        assert!(futures_util::poll!(drain.as_mut()).is_pending());
        tokio::time::advance(budget / 2).await;
        assert!(futures_util::poll!(drain.as_mut()).is_pending());
        tokio::time::advance(budget * 2).await;
        assert_eq!(drain.await, DrainOutcome::PublicationTimeout);
        assert!(
            store.pending().await.unwrap().is_some(),
            "retained records survive incomplete drain"
        );
    })
    .await;
    shutdown.send(true).unwrap();
    tokio::time::timeout(Duration::from_secs(60), running)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
}
