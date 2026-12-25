//! `ExportAgentSession` end-to-end: the runtime pulls the event stream, walks
//! whatever transcript the adapter left on disk, zips it, and POSTs it back.
//!
//! The property under test that the old codex-only export could not satisfy:
//! **no live agent is involved**. Nothing is inserted into the engine's agent
//! map here, and the export still finds every file.

use std::sync::{Arc, Mutex};

use axum::body::Bytes;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{get, post};
use axum::Router;
use unc_runtime::engine::RuntimeEngine;
use unc_runtime::types::{AgentId, Command};

/// What the control plane's upload endpoint saw.
#[derive(Default)]
struct Upload {
    body: Vec<u8>,
    error_header: Option<String>,
    received: bool,
}

type Shared = Arc<Mutex<Upload>>;

/// Stand-in control plane: an NDJSON event feed and an upload sink.
async fn serve(events: &'static str, events_status: StatusCode) -> (String, Shared) {
    let shared: Shared = Arc::new(Mutex::new(Upload::default()));
    let app = Router::new()
        .route(
            "/events",
            get(move || async move { (events_status, events) }),
        )
        .route(
            "/upload",
            post(
                |State(state): State<Shared>, headers: HeaderMap, body: Bytes| async move {
                    let mut guard = state.lock().unwrap();
                    guard.body = body.to_vec();
                    guard.error_header = headers
                        .get("X-Unc-Export-Error")
                        .and_then(|v| v.to_str().ok())
                        .map(str::to_string);
                    guard.received = true;
                    StatusCode::NO_CONTENT
                },
            ),
        )
        .with_state(shared.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (format!("http://{addr}"), shared)
}

async fn wait_for_upload(shared: &Shared) -> Upload {
    for _ in 0..200 {
        {
            let guard = shared.lock().unwrap();
            if guard.received {
                return Upload {
                    body: guard.body.clone(),
                    error_header: guard.error_header.clone(),
                    received: true,
                };
            }
        }
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    }
    panic!("the export never POSTed anything back");
}

/// The export removes its staging dir only after the upload POST returns, so
/// the mock server records the upload before cleanup has run. Wait for it.
async fn wait_until_removed(path: &std::path::Path) -> bool {
    for _ in 0..200 {
        if !path.exists() {
            return true;
        }
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    }
    false
}

fn zip_names(bytes: &[u8]) -> Vec<String> {
    let mut archive = zip::ZipArchive::new(std::io::Cursor::new(bytes.to_vec())).unwrap();
    (0..archive.len())
        .map(|i| archive.by_index(i).unwrap().name().to_string())
        .collect()
}

fn zip_entry(bytes: &[u8], name: &str) -> Vec<u8> {
    use std::io::Read as _;
    let mut archive = zip::ZipArchive::new(std::io::Cursor::new(bytes.to_vec())).unwrap();
    let mut out = Vec::new();
    archive
        .by_name(name)
        .unwrap()
        .read_to_end(&mut out)
        .unwrap();
    out
}

/// The full happy path for a repo-less Claude agent that is **not running**:
/// events, the whole cwd-hashed project tree (sidecars included), the PTY
/// recording, and a manifest that merges the control plane's own fields.
#[tokio::test]
async fn exports_a_dead_agents_session_as_one_zip() {
    let repos = tempfile::tempdir().unwrap();
    let claude_home = tempfile::tempdir().unwrap();
    // Process-global, but this binary's other test never reads it.
    std::env::set_var("CLAUDE_CONFIG_DIR", claude_home.path());

    // Pass the exact existing cwd spelling Claude used for its transcript hash.
    let workspace = unc_runtime::repo::scratch_workspace_dir_for(
        &std::fs::canonicalize(repos.path()).unwrap(),
        "55",
    );
    std::fs::create_dir_all(&workspace).unwrap();

    // The transcript Claude would have left behind.
    let project_dir = unc_runtime::adapter::claude_jsonl::project_dir_for(&workspace);
    std::fs::create_dir_all(project_dir.join("sess-1/subagents")).unwrap();
    std::fs::write(project_dir.join("sess-1.jsonl"), b"{\"type\":\"user\"}\n").unwrap();
    std::fs::write(
        project_dir.join("sess-1/subagents/child.jsonl"),
        b"{\"type\":\"assistant\"}\n",
    )
    .unwrap();

    // …and the PTY recording, in the artifacts dir the agent no longer owns.
    let artifacts = unc_runtime::agent_paths::runtime_dir_for(repos.path(), "55");
    std::fs::create_dir_all(&artifacts).unwrap();
    std::fs::write(
        unc_runtime::pty::recorder::pty_recording_path_for(&artifacts),
        b"{\"version\":2}\n[0.5,\"o\",\"hello\"]\n",
    )
    .unwrap();

    // The conversation list the runtime saved while the agent ran.
    let lists = artifacts.parent().unwrap().join(".sessions");
    std::fs::create_dir_all(&lists).unwrap();
    let conversation = serde_json::json!({"provider": "claude", "id": "sess-1"});
    let list = serde_json::json!({
        "entries": [{
            "key": conversation,
            "folder": workspace,
            "resumable": true,
            "replaces": null,
            "found": false,
        }],
        "current": conversation,
    });
    std::fs::write(lists.join("55"), list.to_string()).unwrap();

    let (base, shared) = serve("{\"seq\":1}\n{\"seq\":2}\n", StatusCode::OK).await;
    let engine = RuntimeEngine::new().with_repos_dir(Some(repos.path().to_path_buf()));

    engine
        .handle_command(Command::ExportAgentSession {
            agent_id: AgentId::new("55"),
            adapter: "claude".into(),
            session_id: Some("sess-1".into()),
            repo_url: None,
            verified_owner: None,
            worktree_path: Some(workspace.to_str().unwrap().into()),
            export_id: "01JEXPORTONE".into(),
            events_url: format!("{base}/events"),
            upload_url: format!("{base}/upload"),
            manifest: r#"{"taskId":7,"agentName":"ts"}"#.into(),
        })
        .await
        .expect("the ack only means accepted");

    let upload = wait_for_upload(&shared).await;
    assert!(upload.error_header.is_none(), "export reported a failure");

    let mut names = zip_names(&upload.body);
    names.sort();
    assert_eq!(
        names,
        vec![
            "events.jsonl",
            "manifest.json",
            "pty/session.cast",
            "transcript/claude/sess-1.jsonl",
            "transcript/claude/sess-1/subagents/child.jsonl",
        ]
    );

    assert_eq!(
        zip_entry(&upload.body, "events.jsonl"),
        b"{\"seq\":1}\n{\"seq\":2}\n"
    );

    let manifest: serde_json::Value =
        serde_json::from_slice(&zip_entry(&upload.body, "manifest.json")).unwrap();
    assert_eq!(manifest["taskId"], 7, "control-plane fields must survive");
    assert_eq!(manifest["agentName"], "ts");
    assert!(manifest["warnings"].is_array(), "warnings must always ship");
    assert_eq!(manifest["truncatedPtyRecording"], false);
    assert!(manifest["files"]
        .as_array()
        .unwrap()
        .contains(&serde_json::json!("pty/session.cast")));

    // Nothing was left behind on the runtime's disk.
    assert!(
        wait_until_removed(
            &repos
                .path()
                .join("session-exports")
                .join("export-01JEXPORTONE")
        )
        .await,
        "the staging dir must be cleaned up"
    );

    std::env::remove_var("CLAUDE_CONFIG_DIR");
}

/// An export with no events is worthless, so a non-2xx event feed is the one
/// fatal collector — and the failure has to reach the waiting browser tab,
/// which only listens on the upload endpoint.
#[tokio::test]
async fn a_failed_event_download_reports_through_the_upload_url() {
    let repos = tempfile::tempdir().unwrap();
    let cwd = repos
        .path()
        .canonicalize()
        .unwrap()
        .join("agents/56/scratch");
    std::fs::create_dir_all(&cwd).unwrap();
    let (base, shared) = serve("boom", StatusCode::INTERNAL_SERVER_ERROR).await;
    let engine = RuntimeEngine::new().with_repos_dir(Some(repos.path().to_path_buf()));

    engine
        .handle_command(Command::ExportAgentSession {
            agent_id: AgentId::new("56"),
            adapter: "codex".into(),
            session_id: None,
            repo_url: None,
            verified_owner: None,
            worktree_path: Some(cwd.to_str().unwrap().into()),
            export_id: "01JEXPORTTWO".into(),
            events_url: format!("{base}/events"),
            upload_url: format!("{base}/upload"),
            manifest: "{}".into(),
        })
        .await
        .expect("accepted");

    let upload = wait_for_upload(&shared).await;
    assert!(upload.body.is_empty(), "a failed export uploads no bytes");
    let header = upload.error_header.expect("X-Unc-Export-Error must be set");
    assert!(header.contains("500"), "got: {header}");
}

/// `export_id` names a directory on the runtime's disk, so it is validated
/// before anything is created — and the rejection is a command error, not a
/// silent no-op.
#[tokio::test]
async fn a_traversing_export_id_is_rejected() {
    let repos = tempfile::tempdir().unwrap();
    let engine = RuntimeEngine::new().with_repos_dir(Some(repos.path().to_path_buf()));
    let err = engine
        .handle_command(Command::ExportAgentSession {
            agent_id: AgentId::new("57"),
            adapter: "claude".into(),
            session_id: None,
            repo_url: None,
            verified_owner: None,
            worktree_path: None,
            export_id: "../../etc".into(),
            events_url: "http://127.0.0.1:1/events".into(),
            upload_url: "http://127.0.0.1:1/upload".into(),
            manifest: "{}".into(),
        })
        .await
        .expect_err("an unsafe export id must be rejected");
    assert!(err.to_string().contains("unsafe export id"), "got: {err}");
}
