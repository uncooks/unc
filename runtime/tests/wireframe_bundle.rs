use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use axum::body::Body;
use axum::http::{Response, StatusCode};
use axum::{routing::get, Router};
use sha2::{Digest, Sha256};
use unc_runtime::engine::RuntimeEngine;
use unc_runtime::types::Signal;
use unc_runtime::types::{AgentId, Command};
use unc_runtime::wire::{
    signal_to_wire, wire_command_to_command, ControlPlaneMessage, PROTOCOL_VERSION,
};

const GENERATION: u64 = 7;

fn incarnation() -> uuid::Uuid {
    uuid::Uuid::parse_str("11111111-1111-4111-8111-111111111111").unwrap()
}

fn document(width: u32, height: u32) -> Vec<u8> {
    format!(r#"{{"version":1,"title":"Demo","rootId":"form","elements":[{{"id":"form","type":"container","name":"Demo","parent":null,"x":0,"y":0,"w":{width},"h":{height}}}]}}"#).into_bytes()
}

fn png(width: u32, height: u32) -> Vec<u8> {
    let mut bytes = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut bytes, width, height);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        let mut writer = encoder.write_header().unwrap();
        writer
            .write_image_data(&vec![255; width as usize * height as usize * 4])
            .unwrap();
    }
    bytes
}

async fn server(app: Router) -> (String, tokio::task::JoinHandle<()>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let handle = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (format!("http://{address}"), handle)
}

fn response(status: StatusCode, body: Vec<u8>) -> Response<Body> {
    Response::builder()
        .status(status)
        .body(Body::from(body))
        .unwrap()
}

fn command(origin: &str, json: &[u8]) -> Command {
    Command::AttachWireframeBundle {
        agent_id: AgentId::new("agent-1"),
        task_id: "unc://unc/task/638".into(),
        r#ref: "unc://unc/wireframe/12-3".into(),
        json_url: format!("{origin}/json"),
        png_url: format!("{origin}/png"),
        json_sha256: unc_runtime::wire::lowercase_hex(&Sha256::digest(json)),
        json_size_bytes: json.len() as u64,
        png_max_bytes: 1024 * 1024,
        expected_execution_generation: GENERATION,
        expected_spawn_incarnation_id: incarnation(),
    }
}

async fn engine(repos: &std::path::Path) -> RuntimeEngine {
    std::fs::create_dir_all(repos.join("agents/agent-1")).unwrap();
    let engine = RuntimeEngine::new().with_repos_dir(Some(repos.into()));
    engine
        .install_exact_agent_for_test(AgentId::new("agent-1"), GENERATION, incarnation())
        .await;
    engine
}

fn assert_no_publication(
    root: &std::path::Path,
    mut signals: tokio::sync::broadcast::Receiver<Signal>,
) {
    assert!(matches!(
        signals.try_recv(),
        Err(tokio::sync::broadcast::error::TryRecvError::Empty)
    ));
    let mut pending = vec![root.to_path_buf()];
    while let Some(path) = pending.pop() {
        for entry in std::fs::read_dir(path).unwrap() {
            let entry = entry.unwrap();
            let path = entry.path();
            if entry.file_type().unwrap().is_dir() {
                pending.push(path);
            } else if path != root.join(".unc-repo-stores/volume.lock") {
                panic!("unexpected published file: {}", path.display());
            }
        }
    }
}

#[test]
fn present_wireframe_protocol_and_signal_are_correlated() {
    let message: ControlPlaneMessage = serde_json::from_value(serde_json::json!({
        "v": PROTOCOL_VERSION, "kind": "command", "commandId": "present", "command": {
            "type": "PresentWireframe", "agentId": "agent-1", "expectedExecutionGeneration": GENERATION,
            "expectedSpawnIncarnationId": incarnation(),
            "path": "design.json", "presentId": "present-42"
        }
    })).unwrap();
    assert!(matches!(
        wire_command_to_command(message.command).unwrap(),
        Command::PresentWireframe { .. }
    ));
    let signal = Signal::WireframePresented {
        agent_id: AgentId::new("agent-1"),
        execution_generation: Some(GENERATION),
        spawn_incarnation_id: Some(incarnation()),
        present_id: "present-42".into(),
        contents: "{}".into(),
    };
    let value = serde_json::to_value(signal_to_wire(&signal, None)).unwrap();
    assert_eq!(value["type"], "WireframePresented");
    assert_eq!(value["presentId"], "present-42");
    assert_eq!(value["contents"], "{}");
}

#[tokio::test]
async fn protocol_and_valid_bundle_publish_two_exact_files() {
    let json = document(2, 3);
    let preview = png(2, 3);
    let app = Router::new()
        .route(
            "/json",
            get({
                let json = json.clone();
                move || {
                    let json = json.clone();
                    async move { response(StatusCode::OK, json) }
                }
            }),
        )
        .route(
            "/png",
            get({
                let preview = preview.clone();
                move || {
                    let preview = preview.clone();
                    async move { response(StatusCode::OK, preview) }
                }
            }),
        );
    let (origin, server) = server(app).await;
    let envelope: ControlPlaneMessage = serde_json::from_value(serde_json::json!({
        "v": PROTOCOL_VERSION, "kind": "command", "commandId": "bundle", "command": {
            "type": "AttachWireframeBundle", "agentId": "agent-1", "taskId": "unc://unc/task/638",
            "ref": "unc://unc/wireframe/12-3", "jsonUrl": format!("{origin}/json"),
            "pngUrl": format!("{origin}/png"), "jsonSha256": unc_runtime::wire::lowercase_hex(&Sha256::digest(&json)),
            "jsonSizeBytes": json.len(), "pngMaxBytes": 1048576,
            "expectedExecutionGeneration": GENERATION, "expectedSpawnIncarnationId": incarnation()
        }
    }))
    .unwrap();
    let repos = tempfile::tempdir().unwrap();
    let result = engine(repos.path())
        .await
        .handle_command(wire_command_to_command(envelope.command).unwrap())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(result["ref"], "unc://unc/wireframe/12-3");
    let path = std::path::Path::new(result["path"].as_str().unwrap());
    let preview_path = std::path::Path::new(result["preview_path"].as_str().unwrap());
    assert!(path.is_absolute());
    assert_eq!(path.parent(), preview_path.parent());
    assert_eq!(path.file_name().unwrap(), "12-3.wireframe.json");
    assert_eq!(
        path.parent().unwrap(),
        repos.path().join("agents/agent-1/unc/wireframe")
    );
    assert_eq!(preview_path.file_name().unwrap(), "12-3.png");
    assert_eq!(std::fs::read(path).unwrap(), json);
    assert_eq!(std::fs::read(preview_path).unwrap(), preview);
    server.abort();
}

#[tokio::test]
async fn wrong_hash_malformed_png_and_wrong_dimensions_publish_nothing() {
    let truncated = png(2, 3);
    for preview in [
        b"not a png".to_vec(),
        truncated[..truncated.len() / 2].to_vec(),
        png(3, 2),
    ] {
        let json = document(2, 3);
        let app = Router::new()
            .route(
                "/json",
                get({
                    let json = json.clone();
                    move || {
                        let json = json.clone();
                        async move { response(StatusCode::OK, json) }
                    }
                }),
            )
            .route(
                "/png",
                get({
                    let preview = preview.clone();
                    move || {
                        let preview = preview.clone();
                        async move { response(StatusCode::OK, preview) }
                    }
                }),
            );
        let (origin, server) = server(app).await;
        let repos = tempfile::tempdir().unwrap();
        let engine = engine(repos.path()).await;
        let signals = engine.subscribe_signals();
        let mut bad_hash = command(&origin, &json);
        if let Command::AttachWireframeBundle { json_sha256, .. } = &mut bad_hash {
            *json_sha256 = "0".repeat(64);
        }
        assert!(engine
            .handle_command(bad_hash)
            .await
            .unwrap_err()
            .to_string()
            .contains("SHA-256"));
        assert!(engine
            .handle_command(command(&origin, &json))
            .await
            .is_err());
        assert_no_publication(repos.path(), signals);
        server.abort();
    }
}

#[tokio::test]
async fn redirect_and_partial_response_fail_without_publication() {
    let json = document(2, 3);
    let app = Router::new()
        .route(
            "/json",
            get({
                let json = json.clone();
                move || {
                    let json = json.clone();
                    async move { response(StatusCode::OK, json) }
                }
            }),
        )
        .route(
            "/png",
            get(|| async {
                Response::builder()
                    .status(StatusCode::TEMPORARY_REDIRECT)
                    .header("Location", "/elsewhere")
                    .body(Body::empty())
                    .unwrap()
            }),
        )
        .route(
            "/elsewhere",
            get(|| async { response(StatusCode::OK, png(2, 3)) }),
        );
    let (origin, server) = server(app).await;
    let repos = tempfile::tempdir().unwrap();
    let engine = engine(repos.path()).await;
    let signals = engine.subscribe_signals();
    assert!(engine
        .handle_command(command(&origin, &json))
        .await
        .is_err());
    assert_no_publication(repos.path(), signals);
    server.abort();
}

#[tokio::test]
async fn admission_retry_is_bounded_and_exhaustion_leaves_no_bundle() {
    let json = document(2, 3);
    let attempts = Arc::new(AtomicUsize::new(0));
    let app = Router::new()
        .route(
            "/json",
            get({
                let json = json.clone();
                move || {
                    let json = json.clone();
                    async move { response(StatusCode::OK, json) }
                }
            }),
        )
        .route(
            "/png",
            get({
                let attempts = attempts.clone();
                move || {
                    let attempts = attempts.clone();
                    async move {
                        attempts.fetch_add(1, Ordering::SeqCst);
                        Response::builder()
                            .status(StatusCode::SERVICE_UNAVAILABLE)
                            .header("Retry-After", "1")
                            .body(Body::empty())
                            .unwrap()
                    }
                }
            }),
        );
    let (origin, server) = server(app).await;
    let repos = tempfile::tempdir().unwrap();
    let engine = engine(repos.path()).await;
    let signals = engine.subscribe_signals();
    assert!(engine
        .handle_command(command(&origin, &json))
        .await
        .is_err());
    assert_eq!(attempts.load(Ordering::SeqCst), 3);
    assert_no_publication(repos.path(), signals);
    server.abort();
}

#[tokio::test]
async fn a_429_retries_once_then_publishes_the_complete_pair() {
    let json = document(2, 3);
    let preview = png(2, 3);
    let attempts = Arc::new(AtomicUsize::new(0));
    let app = Router::new()
        .route(
            "/json",
            get({
                let json = json.clone();
                move || {
                    let json = json.clone();
                    async move { response(StatusCode::OK, json) }
                }
            }),
        )
        .route(
            "/png",
            get({
                let attempts = attempts.clone();
                move || {
                    let attempts = attempts.clone();
                    let preview = preview.clone();
                    async move {
                        if attempts.fetch_add(1, Ordering::SeqCst) == 0 {
                            Response::builder()
                                .status(StatusCode::TOO_MANY_REQUESTS)
                                .header("Retry-After", "1")
                                .body(Body::empty())
                                .unwrap()
                        } else {
                            response(StatusCode::OK, preview)
                        }
                    }
                }
            }),
        );
    let (origin, server) = server(app).await;
    let repos = tempfile::tempdir().unwrap();
    let result = engine(repos.path())
        .await
        .handle_command(command(&origin, &json))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(attempts.load(Ordering::SeqCst), 2);
    assert_eq!(
        std::fs::read(result["preview_path"].as_str().unwrap()).unwrap(),
        png(2, 3)
    );
    server.abort();
}

#[tokio::test]
async fn denied_or_invalid_retry_header_does_not_retry() {
    let json = document(2, 3);
    for status in [
        StatusCode::UNAUTHORIZED,
        StatusCode::FORBIDDEN,
        StatusCode::SERVICE_UNAVAILABLE,
    ] {
        let attempts = Arc::new(AtomicUsize::new(0));
        let app = Router::new()
            .route(
                "/json",
                get({
                    let json = json.clone();
                    move || {
                        let json = json.clone();
                        async move { response(StatusCode::OK, json) }
                    }
                }),
            )
            .route(
                "/png",
                get({
                    let attempts = attempts.clone();
                    move || {
                        let attempts = attempts.clone();
                        async move {
                            attempts.fetch_add(1, Ordering::SeqCst);
                            Response::builder()
                                .status(status)
                                .header("Retry-After", "6")
                                .body(Body::empty())
                                .unwrap()
                        }
                    }
                }),
            );
        let (origin, server) = server(app).await;
        let repos = tempfile::tempdir().unwrap();
        let engine = engine(repos.path()).await;
        let signals = engine.subscribe_signals();
        assert!(engine
            .handle_command(command(&origin, &json))
            .await
            .is_err());
        assert_eq!(attempts.load(Ordering::SeqCst), 1);
        assert_no_publication(repos.path(), signals);
        server.abort();
    }
}

#[tokio::test]
async fn retry_stops_after_execution_is_replaced() {
    let json = document(2, 3);
    let attempts = Arc::new(AtomicUsize::new(0));
    let first_request = Arc::new(tokio::sync::Notify::new());
    let app = Router::new()
        .route(
            "/json",
            get({
                let json = json.clone();
                move || {
                    let json = json.clone();
                    async move { response(StatusCode::OK, json) }
                }
            }),
        )
        .route(
            "/png",
            get({
                let attempts = attempts.clone();
                let first_request = first_request.clone();
                move || {
                    let attempts = attempts.clone();
                    let first_request = first_request.clone();
                    async move {
                        attempts.fetch_add(1, Ordering::SeqCst);
                        first_request.notify_one();
                        Response::builder()
                            .status(StatusCode::SERVICE_UNAVAILABLE)
                            .header("Retry-After", "1")
                            .body(Body::empty())
                            .unwrap()
                    }
                }
            }),
        );
    let (origin, server) = server(app).await;
    let repos = tempfile::tempdir().unwrap();
    let engine = engine(repos.path()).await;
    let signals = engine.subscribe_signals();
    let future = {
        let engine = engine.clone();
        let command = command(&origin, &json);
        tokio::spawn(async move { engine.handle_command(command).await })
    };
    first_request.notified().await;
    engine
        .install_exact_agent_for_test(
            AgentId::new("agent-1"),
            GENERATION + 1,
            uuid::Uuid::new_v4(),
        )
        .await;
    assert!(future.await.unwrap().is_err());
    assert_eq!(attempts.load(Ordering::SeqCst), 1);
    assert_no_publication(repos.path(), signals);
    server.abort();
}

#[tokio::test]
async fn stale_identity_ref_and_source_origin_fail_before_fetch() {
    let repos = tempfile::tempdir().unwrap();
    let engine = engine(repos.path()).await;
    let json = document(2, 3);
    let mut stale = command("http://127.0.0.1:1", &json);
    if let Command::AttachWireframeBundle {
        expected_execution_generation,
        ..
    } = &mut stale
    {
        *expected_execution_generation = 6;
    }
    assert!(engine.handle_command(stale).await.is_err());
    let mut bare = command("http://127.0.0.1:1", &json);
    if let Command::AttachWireframeBundle { r#ref, .. } = &mut bare {
        *r#ref = "unc://unc/wireframe/12".into();
    }
    assert!(engine.handle_command(bare).await.is_err());
    let mut cross_origin = command("http://127.0.0.1:1", &json);
    if let Command::AttachWireframeBundle { png_url, .. } = &mut cross_origin {
        *png_url = "http://127.0.0.1:2/png".into();
    }
    assert!(engine.handle_command(cross_origin).await.is_err());
}
