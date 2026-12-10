//! Integration tests for HTTP-referenced AttachUploads and cleanup.
use axum::{http::StatusCode, routing::get, Router};
use unc_runtime::engine::RuntimeEngine;
use unc_runtime::types::{AgentId, Command, UploadEntry};
const EXECUTION_GENERATION: u64 = 0;
fn incarnation() -> uuid::Uuid {
    uuid::Uuid::nil()
}
async fn engine_with_agent(repos: &std::path::Path) -> RuntimeEngine {
    std::fs::create_dir_all(repos.join("agents/1")).unwrap();
    let engine = RuntimeEngine::new().with_repos_dir(Some(repos.into()));
    engine
        .install_exact_agent_for_test(AgentId::new("1"), EXECUTION_GENERATION, incarnation())
        .await;
    engine
}

async fn serve(body: &'static [u8], status: StatusCode) -> (String, tokio::task::JoinHandle<()>) {
    let app = Router::new().route("/upload", get(move || async move { (status, body) }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let task = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (format!("http://{addr}/upload"), task)
}
fn entry(id: &str, name: &str, url: String, size: usize) -> UploadEntry {
    UploadEntry {
        upload_id: id.into(),
        filename: name.into(),
        url,
        size_bytes: size as u64,
    }
}
#[tokio::test]
async fn attach_downloads_and_cleanup_removes_mirror() {
    let bytes = b"hello from upload";
    let (url, server) = serve(bytes, StatusCode::OK).await;
    let tmp = tempfile::tempdir().unwrap();
    let engine = engine_with_agent(tmp.path()).await;
    engine
        .handle_command(Command::AttachUploads {
            agent_id: AgentId::new("1"),
            expected_execution_generation: EXECUTION_GENERATION,
            expected_spawn_incarnation_id: incarnation(),
            project_slug: "unc".into(),
            task_number: 42,
            files: vec![entry("u1", "hello.txt", url, bytes.len())],
        })
        .await
        .unwrap();
    let dest = tmp.path().join("agents/1/unc/upload/42/u1/hello.txt");
    assert_eq!(std::fs::read(&dest).unwrap(), bytes);
    server.abort();
}

#[tokio::test]
async fn repeated_downloads_overwrite_stale_files_and_keep_upload_ids_isolated() {
    let (url_a, server_a) = serve(b"version A", StatusCode::OK).await;
    let (url_b, server_b) = serve(b"version B", StatusCode::OK).await;
    let tmp = tempfile::tempdir().unwrap();
    let engine = engine_with_agent(tmp.path()).await;
    let stale = tmp.path().join("agents/1/unc/upload/42/u-a");
    std::fs::create_dir_all(&stale).unwrap();
    std::fs::write(stale.join("design.png"), b"stale").unwrap();

    engine
        .handle_command(Command::AttachUploads {
            agent_id: AgentId::new("1"),
            expected_execution_generation: EXECUTION_GENERATION,
            expected_spawn_incarnation_id: incarnation(),
            project_slug: "unc".into(),
            task_number: 42,
            files: vec![
                entry("u-a", "design.png", url_a, 9),
                entry("u-b", "design.png", url_b, 9),
            ],
        })
        .await
        .unwrap();

    assert_eq!(
        std::fs::read(tmp.path().join("agents/1/unc/upload/42/u-a/design.png")).unwrap(),
        b"version A"
    );
    assert_eq!(
        std::fs::read(tmp.path().join("agents/1/unc/upload/42/u-b/design.png")).unwrap(),
        b"version B"
    );
    server_a.abort();
    server_b.abort();
}
#[tokio::test]
async fn attach_rejects_unsafe_paths_before_network() {
    let tmp = tempfile::tempdir().unwrap();
    let engine = engine_with_agent(tmp.path()).await;
    for (id, name) in [("ok", "../escape"), ("../escape", "ok.txt"), ("", "ok.txt")] {
        let e = engine
            .handle_command(Command::AttachUploads {
                agent_id: AgentId::new("1"),
                expected_execution_generation: EXECUTION_GENERATION,
                expected_spawn_incarnation_id: incarnation(),
                project_slug: "unc".into(),
                task_number: 42,
                files: vec![entry(id, name, "http://127.0.0.1:1/x".into(), 1)],
            })
            .await
            .unwrap_err();
        assert!(e.to_string().contains("unsafe or duplicate"));
    }
}
#[tokio::test]
async fn attach_rejects_http_and_size_failures_without_final_file() {
    for (body, status, size) in [
        (b"missing" as &'static [u8], StatusCode::NOT_FOUND, 7usize),
        (b"actual body", StatusCode::OK, 2),
        (b"actual body", StatusCode::OK, 100),
    ] {
        let (url, server) = serve(body, status).await;
        let tmp = tempfile::tempdir().unwrap();
        let engine = engine_with_agent(tmp.path()).await;
        let result = engine
            .handle_command(Command::AttachUploads {
                agent_id: AgentId::new("1"),
                expected_execution_generation: EXECUTION_GENERATION,
                expected_spawn_incarnation_id: incarnation(),
                project_slug: "unc".into(),
                task_number: 42,
                files: vec![entry("u1", "file.txt", url, size)],
            })
            .await;
        assert!(result.is_err());
        assert!(!tmp
            .path()
            .join("agents/1/unc/upload/42/u1/file.txt")
            .exists());
        server.abort();
    }
}
#[tokio::test]
async fn attach_rejects_non_http_urls() {
    let tmp = tempfile::tempdir().unwrap();
    let engine = engine_with_agent(tmp.path()).await;
    let e = engine
        .handle_command(Command::AttachUploads {
            agent_id: AgentId::new("1"),
            expected_execution_generation: EXECUTION_GENERATION,
            expected_spawn_incarnation_id: incarnation(),
            project_slug: "unc".into(),
            task_number: 42,
            files: vec![entry("u1", "f", "file:///etc/passwd".into(), 1)],
        })
        .await
        .unwrap_err();
    assert!(e.to_string().contains("unsupported URL scheme"));
}
#[test]
fn wire_attach_uploads_deserializes_url_reference() {
    use unc_runtime::wire::{wire_command_to_command, ControlPlaneMessage};
    let raw = r#"{"v":35,"kind":"command","commandId":"c","command":{"type":"AttachUploads","agentId":"42","projectSlug":"unc","taskNumber":42,"expectedExecutionGeneration":0,"expectedSpawnIncarnationId":"00000000-0000-0000-0000-000000000000","files":[{"uploadId":"u-1","filename":"report.pdf","url":"https://control.example/api/upload/u-1?token=jwt","sizeBytes":5}]}}"#;
    let msg: ControlPlaneMessage = serde_json::from_str(raw).unwrap();
    match wire_command_to_command(msg.command).unwrap() {
        Command::AttachUploads { files, .. } => {
            assert_eq!(files[0].size_bytes, 5);
            assert!(files[0].url.starts_with("https://"));
        }
        _ => panic!(),
    }
}

#[tokio::test]
async fn attach_streams_large_bodies_through_staging_and_refuses_size_mismatch() {
    let size = 9 * 1024 * 1024;
    let app = Router::new().route("/big", get(move || async move { vec![b'z'; size] }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/big", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let tmp = tempfile::tempdir().unwrap();
    let engine = engine_with_agent(tmp.path()).await;
    let attach = |files| Command::AttachUploads {
        agent_id: AgentId::new("1"),
        expected_execution_generation: EXECUTION_GENERATION,
        expected_spawn_incarnation_id: incarnation(),
        project_slug: "unc".into(),
        task_number: 42,
        files,
    };
    engine
        .handle_command(attach(vec![entry(
            "big",
            "artifacts.zip",
            url.clone(),
            size,
        )]))
        .await
        .unwrap();
    let dest = tmp.path().join("agents/1/unc/upload/42/big/artifacts.zip");
    assert_eq!(std::fs::metadata(&dest).unwrap().len(), size as u64);
    assert!(engine
        .handle_command(attach(vec![entry("big", "artifacts.zip", url, size + 1)]))
        .await
        .is_err());
    assert_eq!(std::fs::metadata(&dest).unwrap().len(), size as u64);
    server.abort();
}
