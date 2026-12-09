//! Artifact-only AttachTaskRef mirrors into the receiving agent's directory.
use axum::{http::StatusCode, routing::get, Router};
use std::sync::Arc;
use tokio::sync::RwLock;
use unc_runtime::engine::RuntimeEngine;
use unc_runtime::types::{AgentId, Command, TaskRefSource};

const GENERATION: u64 = 7;
fn incarnation() -> uuid::Uuid {
    uuid::Uuid::parse_str("11111111-1111-4111-8111-111111111111").unwrap()
}
async fn engine_with_agent(repos: &std::path::Path) -> RuntimeEngine {
    std::fs::create_dir_all(repos.join("agents/agent-1")).unwrap();
    let engine = RuntimeEngine::new().with_repos_dir(Some(repos.into()));
    engine
        .install_exact_agent_for_test(AgentId::new("agent-1"), GENERATION, incarnation())
        .await;
    engine
}
fn command(url: String, size_bytes: u64, reference: &str, filename: &str) -> Command {
    Command::AttachTaskRef {
        agent_id: AgentId::new("agent-1"),
        agent_wire_name: "rust_2".into(),
        task_id: "unc://unc/task/638".into(),
        source: TaskRefSource::Artifact {
            r#ref: reference.into(),
            filename: filename.into(),
        },
        url,
        size_bytes,
        expected_execution_generation: GENERATION,
        expected_spawn_incarnation_id: incarnation(),
    }
}
async fn serve_mutable(body: Arc<RwLock<Vec<u8>>>) -> (String, tokio::task::JoinHandle<()>) {
    let app = Router::new().route(
        "/artifact",
        get(move || {
            let body = body.clone();
            async move { (StatusCode::OK, body.read().await.clone()) }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let task = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (format!("http://{addr}/artifact"), task)
}
fn result_path(result: Option<serde_json::Value>) -> std::path::PathBuf {
    result.unwrap()["path"]
        .as_str()
        .map(std::path::PathBuf::from)
        .unwrap()
}
#[tokio::test]
async fn redownloads_and_replaces_the_agent_artifact_file() {
    let body = Arc::new(RwLock::new(b"version A".to_vec()));
    let (url, server) = serve_mutable(body.clone()).await;
    let repos = tempfile::tempdir().unwrap();
    let engine = engine_with_agent(repos.path()).await;
    let first = result_path(
        engine
            .handle_command(command(
                url.clone(),
                9,
                "unc://docs/artifact/41",
                "shot.png",
            ))
            .await
            .unwrap(),
    );
    assert_eq!(
        first,
        repos
            .path()
            .join("agents/agent-1/docs/artifact/41/shot.png")
    );
    assert_eq!(std::fs::read(&first).unwrap(), b"version A");
    *body.write().await = b"version B".to_vec();
    let second = result_path(
        engine
            .handle_command(command(
                url.clone(),
                9,
                "unc://docs/artifact/41",
                "shot.png",
            ))
            .await
            .unwrap(),
    );
    assert_eq!(first, second);
    assert_eq!(std::fs::read(&first).unwrap(), b"version B");
    *body.write().await = b"short".to_vec();
    assert!(engine
        .handle_command(command(url, 9, "unc://docs/artifact/41", "shot.png"))
        .await
        .is_err());
    assert_eq!(std::fs::read(&first).unwrap(), b"version B");
    server.abort();
}
#[tokio::test]
async fn rejects_unsafe_source_and_destination() {
    let repos = tempfile::tempdir().unwrap();
    let engine = engine_with_agent(repos.path()).await;
    for (reference, filename) in [
        ("unc://../artifact/1", "file"),
        ("unc://docs/artifact/1", "../file"),
        ("unc://docs/document/1-1", "file"),
    ] {
        assert!(engine
            .handle_command(command(
                "http://127.0.0.1:1/x".into(),
                1,
                reference,
                filename
            ))
            .await
            .is_err());
    }
    let body = Arc::new(RwLock::new(b"content".to_vec()));
    let (url, server) = serve_mutable(body).await;
    let parent = repos.path().join("agents/agent-1/docs/artifact/1");
    std::fs::create_dir_all(&parent).unwrap();
    std::os::unix::fs::symlink(repos.path(), parent.join("file")).unwrap();
    assert!(engine
        .handle_command(command(url.clone(), 7, "unc://docs/artifact/1", "file"))
        .await
        .is_err());
    std::fs::remove_file(parent.join("file")).unwrap();
    std::fs::create_dir(parent.join("file")).unwrap();
    assert!(engine
        .handle_command(command(url, 7, "unc://docs/artifact/1", "file"))
        .await
        .is_err());
    server.abort();
}
#[test]
fn wire_source_accepts_artifact_only() {
    use unc_runtime::wire::WireTaskRefSource;
    assert!(serde_json::from_value::<WireTaskRefSource>(
        serde_json::json!({"kind":"artifact","ref":"unc://docs/artifact/1","filename":"f"})
    )
    .is_ok());
    assert!(serde_json::from_value::<WireTaskRefSource>(
        serde_json::json!({"kind":"document_revision","ref":"unc://docs/document/1-1"})
    )
    .is_err());
}
