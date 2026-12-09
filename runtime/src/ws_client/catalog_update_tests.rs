use super::*;
#[allow(dead_code)]
mod test_kbs {
    include!(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/support/kbs.rs"));
}
use crate::adapter::AdapterInfo;
use futures_util::Sink;
use std::pin::Pin;
use std::task::{Context, Poll};

#[derive(Default)]
struct Socket {
    frames: Vec<serde_json::Value>,
    during_flush: Option<Box<dyn FnOnce() + Send>>,
    fail: bool,
}
impl Sink<tungstenite::Message> for Socket {
    type Error = tungstenite::Error;
    fn poll_ready(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
        Poll::Ready(Ok(()))
    }
    fn start_send(
        mut self: Pin<&mut Self>,
        frame: tungstenite::Message,
    ) -> Result<(), Self::Error> {
        self.frames
            .push(serde_json::from_str(frame.to_text()?).unwrap());
        Ok(())
    }
    fn poll_flush(mut self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
        if let Some(change) = self.during_flush.take() {
            change();
        }
        Poll::Ready(if self.fail {
            Err(tungstenite::Error::ConnectionClosed)
        } else {
            Ok(())
        })
    }
    fn poll_close(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
        Poll::Ready(Ok(()))
    }
}
fn client() -> WsClient {
    let (_, shutdown) = watch::channel(false);
    WsClient::new(
        WsClientConfig {
            url: "ws://127.0.0.1:1".parse().unwrap(),
            runtime_id: "01TEST00000000000000000000".into(),
            api_key: "test-api-key".into(),
            attestation_mode: Default::default(),
            kbs_url: None,
            version: "test".into(),
            adapter_catalog: Arc::new(AdapterCatalog::new(vec![AdapterInfo {
                id: "claude".into(),
                name: "Claude".into(),
                models: vec![],
            }])),
            supports_opencode_auth: false,
            mcp_url: None,
            allow_stdio_mcp: false,
            stdio_mcp_launchers: Default::default(),
            upstream_transport: Default::default(),
            workdir: ".".into(),
            repos_dir: None,
            codex_home: "./codex-test".into(),
            ping_interval: DEFAULT_PING_INTERVAL,
            connect_timeout: DEFAULT_CONNECT_TIMEOUT,
        },
        Arc::new(RuntimeEngine::new()),
        shutdown,
    )
}
fn change(client: &WsClient, id: &str) {
    client.config.adapter_catalog.replace_models(
        "claude",
        vec![crate::types::ModelEntry {
            tier: None,
            id: id.into(),
            family: None,
            version: None,
            label: None,
            resolves_to: None,
            context_length: None,
            output_limit: None,
            efforts: vec![],
        }],
        None,
    );
    client.mark_catalog_dirty();
}
fn model(socket: &Socket, index: usize) -> &str {
    socket.frames[index]["signal"]["adapters"][0]["models"][0]["id"]
        .as_str()
        .unwrap()
}

#[tokio::test]
async fn catalog_change_during_send_remains_dirty_and_coalesces() {
    let client = client();
    change(&client, "first");
    let during = client.clone();
    let mut socket = Socket {
        during_flush: Some(Box::new(move || {
            change(&during, "second");
            change(&during, "newest");
        })),
        ..Default::default()
    };
    client.send_catalog_update(&mut socket).await.unwrap();
    assert_eq!(model(&socket, 0), "first");
    assert!(client.catalog_updates.dirty.load(Ordering::Acquire));
    client.send_catalog_update(&mut socket).await.unwrap();
    client.send_catalog_update(&mut socket).await.unwrap();
    assert_eq!(socket.frames.len(), 2);
    assert_eq!(model(&socket, 1), "newest");
    assert!(!client.catalog_updates.dirty.load(Ordering::Acquire));
}

#[tokio::test]
async fn catalog_failed_send_retries_fresh_snapshot_on_replacement_socket() {
    let client = client();
    change(&client, "stale");
    let mut old_socket = Socket {
        fail: true,
        ..Default::default()
    };
    assert!(client.send_catalog_update(&mut old_socket).await.is_err());
    assert!(client.catalog_updates.dirty.load(Ordering::Acquire));
    change(&client, "current");
    let mut new_socket = Socket::default();
    client.send_catalog_update(&mut new_socket).await.unwrap();
    assert_eq!(model(&new_socket, 0), "current");
    let envelope: wire::SignalEnvelope =
        serde_json::from_value(new_socket.frames[0].clone()).unwrap();
    wire::validate_signal_envelope(&envelope).unwrap();
    assert_ne!(
        old_socket.frames[0]["signalId"],
        new_socket.frames[0]["signalId"]
    );
}

#[tokio::test]
async fn catalog_snapshot_is_runtime_scoped_and_rejected_by_outbox() {
    let work = tempfile::tempdir().unwrap();
    let store = DurableSignalStore::open(work.path(), "01TEST00000000000000000000")
        .await
        .unwrap();
    let signal = Signal::AdapterCatalogUpdated { adapters: vec![] };
    assert!(signal.execution_key().is_none());
    signal.validate_durable_execution_identity().unwrap();
    assert!(store.persist(signal).await.is_err());
    assert!(store.pending().await.unwrap().is_none());
    assert_eq!(
        client().drain(Duration::from_secs(1)).await,
        DrainOutcome::NotReady
    );
}

#[tokio::test]
async fn catalog_dirty_notification_reaches_live_socket_without_outbox_entry() {
    let root = tempfile::tempdir().unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mut client = client();
    client.config.url = format!("ws://{}", listener.local_addr().unwrap())
        .parse()
        .unwrap();
    client.config.workdir = root.path().into();
    client.config.codex_home = root.path().join("codex-home");
    let (shutdown, rx) = watch::channel(false);
    client.shutdown = rx;
    let runner = client.clone();
    let task = tokio::spawn(async move { runner.run().await });
    let mut socket = test_kbs::accept_from(&listener, &test_kbs::FakeKbs::default()).await;
    for expected in ["Handshake", "ActiveAgents"] {
        let message = tokio::time::timeout(Duration::from_secs(5), socket.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        let value: serde_json::Value = serde_json::from_str(message.to_text().unwrap()).unwrap();
        assert_eq!(value["signal"]["type"], expected);
    }
    change(&client, "current");
    let message = tokio::time::timeout(Duration::from_secs(5), socket.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let value: serde_json::Value = serde_json::from_str(message.to_text().unwrap()).unwrap();
    assert_eq!(value["signal"]["type"], "AdapterCatalogUpdated");
    assert_eq!(value["signal"]["adapters"][0]["models"][0]["id"], "current");
    let outbox = root
        .path()
        .join(".unc/runtime-signal-outbox-v6/01TEST00000000000000000000");
    let files: Vec<_> = std::fs::read_dir(outbox)
        .unwrap()
        .map(|p| p.unwrap().file_name())
        .collect();
    assert!(!files
        .iter()
        .any(|name| name.to_string_lossy().ends_with(".json") && name != "meta.json"));
    shutdown.send_replace(true);
    tokio::time::timeout(Duration::from_secs(5), task)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
}
