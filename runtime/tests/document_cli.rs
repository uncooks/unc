use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::process::Output;
use std::sync::Arc;

use axum::body::Body;
use axum::extract::State;
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::Router;
use serde_json::{json, Value};
use tokio::process::Command;
use tokio::sync::Mutex;

const DOC_BIN: &str = env!("CARGO_BIN_EXE_doc");

struct Reply {
    status: StatusCode,
    body: Vec<u8>,
    write: Option<(PathBuf, Vec<u8>)>,
}

fn tool_result(value: Value, write: Option<(PathBuf, Vec<u8>)>) -> Reply {
    Reply {
        status: StatusCode::OK,
        body: serde_json::to_vec(&json!({
            "jsonrpc": "2.0", "id": 1,
            "result": { "content": [{ "type": "text", "text": value.to_string() }] }
        }))
        .unwrap(),
        write,
    }
}

fn tool_error(message: &str) -> Reply {
    Reply {
        status: StatusCode::OK,
        body: serde_json::to_vec(&json!({
            "jsonrpc": "2.0", "id": 1,
            "result": { "isError": true, "content": [{ "type": "text", "text": message }] }
        }))
        .unwrap(),
        write: None,
    }
}

fn http_error(status: StatusCode, body: &str) -> Reply {
    Reply {
        status,
        body: body.as_bytes().to_vec(),
        write: None,
    }
}

async fn serve(
    replies: Vec<Reply>,
) -> (String, Arc<Mutex<Vec<Value>>>, tokio::task::JoinHandle<()>) {
    let queue = Arc::new(Mutex::new(VecDeque::from(replies)));
    let calls = Arc::new(Mutex::new(Vec::new()));
    let app = Router::new()
        .fallback({
            let calls = calls.clone();
            move |State(queue): State<Arc<Mutex<VecDeque<Reply>>>>, body: Body| {
                let calls = calls.clone();
                async move {
                    let bytes = axum::body::to_bytes(body, 1024 * 1024).await.unwrap();
                    calls
                        .lock()
                        .await
                        .push(serde_json::from_slice(&bytes).unwrap());
                    let reply = queue.lock().await.pop_front().expect("one reply per call");
                    if let Some((path, bytes)) = reply.write {
                        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
                        std::fs::write(path, bytes).unwrap();
                    }
                    (
                        reply.status,
                        [("content-type", "application/json")],
                        reply.body,
                    )
                        .into_response()
                }
            }
        })
        .with_state(queue);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let handle = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (origin, calls, handle)
}

fn read_reply(reference: &str, path: &Path, body: &str) -> Reply {
    tool_result(
        json!({
            "ref": reference, "title": "Incident runbook", "kind": "runbook",
            "source": {"placement": "library", "task_ref": null, "backing": "native"},
            "path": path,
        }),
        Some((path.to_path_buf(), body.as_bytes().to_vec())),
    )
}

async fn doc(origin: &str, agent_dir: &Path, args: &[&str]) -> Output {
    Command::new(DOC_BIN)
        .arg("--url")
        .arg(origin)
        .args(args)
        .env("UNC_AGENT_DIR", agent_dir)
        .env("UNC_PROJECT_SLUG", "alpha")
        .env_remove("UNC_AGENT_TMP_DIR")
        .output()
        .await
        .unwrap()
}

fn stderr(output: &Output) -> String {
    String::from_utf8(output.stderr.clone()).unwrap()
}
fn stdout(output: &Output) -> String {
    String::from_utf8(output.stdout.clone()).unwrap()
}

#[tokio::test]
async fn get_uses_returned_path_and_keeps_local_edits_across_success_and_failure() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("alpha/doc/7-3.md");
    let (origin, calls, server) = serve(vec![
        read_reply("unc://alpha/document/7-3", &path, "server one\n"),
        read_reply("unc://alpha/document/7-3", &path, "server two\n"),
        tool_error("read failed"),
        read_reply("unc://alpha/document/7-3", &path, "server three\n"),
    ])
    .await;
    let first = doc(&origin, root.path(), &["get", "unc://alpha/document/7"]).await;
    assert!(first.status.success(), "{}", stderr(&first));
    assert!(stdout(&first).contains(&format!("file: {}", path.display())));
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "server one\n");
    let sidecar = path.with_file_name(".7-3.md.ref");
    assert!(std::fs::read_to_string(&sidecar)
        .unwrap()
        .starts_with("unc://alpha/document/7-3\n"));

    std::fs::write(&path, "my edit\n").unwrap();
    let kept = doc(&origin, root.path(), &["get", "unc://alpha/document/7"]).await;
    assert!(kept.status.success(), "{}", stderr(&kept));
    assert!(stderr(&kept).contains("kept local edits"));
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "my edit\n");

    let failed = doc(&origin, root.path(), &["get", "unc://alpha/document/7"]).await;
    assert!(!failed.status.success());
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "my edit\n");

    let overwritten = doc(
        &origin,
        root.path(),
        &["get", "unc://alpha/document/7", "--overwrite"],
    )
    .await;
    assert!(overwritten.status.success(), "{}", stderr(&overwritten));
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "server three\n");
    assert_eq!(calls.lock().await.len(), 4);
    server.abort();
}

#[tokio::test]
async fn diff_uses_returned_path_and_protects_local_edits() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("alpha/doc/7/diff/1-to-3.diff");
    let response = json!({
        "document_ref": "unc://alpha/document/7",
        "from_ref": "unc://alpha/document/7-1",
        "to_ref": "unc://alpha/document/7-3",
        "path": path,
    });
    let (origin, _, server) = serve(vec![
        tool_result(
            response.clone(),
            Some((path.clone(), b"first diff".to_vec())),
        ),
        tool_result(response, Some((path.clone(), b"second diff".to_vec()))),
    ])
    .await;
    let args = [
        "diff",
        "unc://alpha/document/7-3",
        "unc://alpha/document/7-1",
    ];
    let first = doc(&origin, root.path(), &args).await;
    assert!(first.status.success(), "{}", stderr(&first));
    assert!(stdout(&first).contains(&format!("file: {}", path.display())));
    std::fs::write(&path, "my diff").unwrap();
    let second = doc(&origin, root.path(), &args).await;
    assert!(second.status.success(), "{}", stderr(&second));
    assert!(stderr(&second).contains("kept local edits"));
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "my diff");
    server.abort();
}

#[tokio::test]
async fn create_uses_host_project_lock_and_returned_proposal_path() {
    let root = tempfile::tempdir().unwrap();
    let input = root.path().join("input.md");
    std::fs::write(&input, "new document").unwrap();
    let path = root.path().join("alpha/doc/7/proposal/2.md");
    let (origin, calls, server) = serve(vec![
        tool_result(
            json!({"result_ref": "unc://alpha/document/7/proposal/2"}),
            None,
        ),
        read_reply("unc://alpha/document/7/proposal/2", &path, "new document"),
    ])
    .await;
    let result = doc(
        &origin,
        root.path(),
        &[
            "create",
            "--title",
            "New",
            "--file",
            input.to_str().unwrap(),
            "--rationale",
            "new",
        ],
    )
    .await;
    assert!(result.status.success(), "{}", stderr(&result));
    assert!(stdout(&result).contains(&format!("file: {}", path.display())));
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "new document");
    assert!(!stdout(&result).contains("updated:"));
    assert!(!root
        .path()
        .join("alpha/doc/.doc-pending-mutation.json")
        .exists());
    assert_eq!(calls.lock().await[0]["params"]["name"], "create_document");
    server.abort();
}

#[tokio::test]
async fn update_without_fields_rejects_before_http_and_preserves_local_edits() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("alpha/doc/7-3.md");
    let (origin, calls, server) = serve(vec![read_reply(
        "unc://alpha/document/7-3",
        &path,
        "server body\n",
    )])
    .await;
    let fetched = doc(&origin, root.path(), &["get", "unc://alpha/document/7"]).await;
    assert!(fetched.status.success(), "{}", stderr(&fetched));
    std::fs::write(&path, "local edits\n").unwrap();
    let result = doc(
        &origin,
        root.path(),
        &[
            "update",
            "unc://alpha/document/7-3",
            "--rationale",
            "revise",
        ],
    )
    .await;
    assert!(!result.status.success());
    assert!(stderr(&result).contains("no updates specified"));
    assert!(stderr(&result).contains("local edits require --file"));
    assert!(!stdout(&result).contains("updated:"));
    assert_eq!(calls.lock().await.len(), 1);
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "local edits\n");
    assert!(!root
        .path()
        .join("alpha/doc/.doc-pending-mutation.json")
        .exists());
    server.abort();
}

#[tokio::test]
async fn update_submits_only_explicit_fields_and_reports_them() {
    for mode in ["scratch", "path", "title", "kind", "combined"] {
        let root = tempfile::tempdir().unwrap();
        let source_ref = "unc://alpha/document/7-3";
        let source_path = root.path().join("alpha/doc/7-3.md");
        let result_ref = "unc://alpha/document/7-3/proposal/4";
        let result_path = root.path().join("alpha/doc/7/proposal/4.md");
        let explicit_path = root.path().join("input.md");
        std::fs::write(&explicit_path, "explicit body\n").unwrap();
        let (origin, calls, server) = serve(vec![
            read_reply(source_ref, &source_path, "server body\n"),
            tool_result(json!({"result_ref": result_ref}), None),
            read_reply(result_ref, &result_path, "result body\n"),
        ])
        .await;
        let fetched = doc(&origin, root.path(), &["get", source_ref]).await;
        assert!(fetched.status.success(), "{}", stderr(&fetched));
        std::fs::write(&source_path, "local edits\n").unwrap();
        let mut args = vec!["update", source_ref, "--rationale", "revise"];
        let (fields, expected_body) = match mode {
            "scratch" => {
                args.push("--file");
                ("body", Some("local edits\n"))
            }
            "path" => {
                args.extend(["--file", explicit_path.to_str().unwrap()]);
                ("body", Some("explicit body\n"))
            }
            "title" => {
                args.extend(["--title", "New title"]);
                ("title", None)
            }
            "kind" => {
                args.extend(["--kind", "guide"]);
                ("kind", None)
            }
            "combined" => {
                args.extend(["--title", "New title", "--kind", "guide", "--file"]);
                ("title, kind, body", Some("local edits\n"))
            }
            _ => unreachable!(),
        };
        let result = doc(&origin, root.path(), &args).await;
        assert!(result.status.success(), "{mode}: {}", stderr(&result));
        assert!(stdout(&result).contains(&format!("proposal: {result_ref}\n")));
        assert!(stdout(&result).contains(&format!("file: {}\n", result_path.display())));
        assert!(stdout(&result).contains(&format!("updated: {fields}\n")));
        assert!(stderr(&result).contains("kept local edits"));
        assert_eq!(
            std::fs::read_to_string(&source_path).unwrap(),
            "local edits\n"
        );
        assert_eq!(
            std::fs::read_to_string(&result_path).unwrap(),
            "result body\n"
        );
        let recorded = calls.lock().await;
        assert_eq!(recorded.len(), 3);
        assert_eq!(recorded[1]["params"]["name"], "update_document");
        let mut expected = json!({"ref": source_ref, "rationale": "revise"});
        if let Some(body) = expected_body {
            expected["body"] = json!(body);
        }
        if matches!(mode, "title" | "combined") {
            expected["title"] = json!("New title");
        }
        if matches!(mode, "kind" | "combined") {
            expected["kind"] = json!("guide");
        }
        assert_eq!(recorded[1]["params"]["arguments"], expected, "{mode}");
        assert!(!root
            .path()
            .join("alpha/doc/.doc-pending-mutation.json")
            .exists());
        server.abort();
    }
}

#[tokio::test]
async fn scratch_update_requires_a_matching_sidecar_before_http() {
    for sidecar_ref in [None, Some("unc://alpha/document/7-2")] {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("alpha/doc/7-3.md");
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, "local edits\n").unwrap();
        if let Some(reference) = sidecar_ref {
            std::fs::write(
                path.with_file_name(".7-3.md.ref"),
                format!("{reference}\nhash"),
            )
            .unwrap();
        }
        let (origin, calls, server) = serve(vec![]).await;
        let result = doc(
            &origin,
            root.path(),
            &[
                "update",
                "unc://alpha/document/7-3",
                "--file",
                "--rationale",
                "revise",
            ],
        )
        .await;
        assert!(!result.status.success());
        if sidecar_ref.is_some() {
            assert!(stderr(&result).contains("document sidecar ref differs"));
        }
        assert!(calls.lock().await.is_empty());
        assert!(!stdout(&result).contains("updated:"));
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "local edits\n");
        server.abort();
    }
}

#[tokio::test]
async fn update_summary_describes_saved_request_on_replay() {
    use unc_runtime::document_mutation::{NormalizedDocumentMutationRequest, PendingMutationLock};

    let root = tempfile::tempdir().unwrap();
    let scratch = root.path().join("alpha/doc");
    std::fs::create_dir_all(&scratch).unwrap();
    let saved_arguments = json!({
        "ref": "unc://alpha/document/7-3", "body": "saved body", "rationale": "saved rationale"
    });
    let lock = PendingMutationLock::acquire(&scratch).unwrap();
    lock.prepare(NormalizedDocumentMutationRequest::new(
        "/mcp",
        "update_document",
        saved_arguments.clone(),
    ))
    .unwrap();
    drop(lock);
    let result_ref = "unc://alpha/document/7-4";
    let result_path = scratch.join("7-4.md");
    let (origin, calls, server) = serve(vec![
        tool_result(json!({"result_ref": result_ref}), None),
        read_reply(result_ref, &result_path, "saved body"),
    ])
    .await;
    let result = doc(
        &origin,
        root.path(),
        &[
            "update",
            "unc://alpha/document/7-3",
            "--title",
            "New title",
            "--rationale",
            "new rationale",
        ],
    )
    .await;
    assert!(result.status.success(), "{}", stderr(&result));
    assert!(stdout(&result).contains("revision: unc://alpha/document/7-4\n"));
    assert!(stdout(&result).contains("updated: body\n"));
    assert!(!stdout(&result).contains("updated: title"));
    assert_eq!(
        calls.lock().await[0]["params"]["arguments"],
        saved_arguments
    );
    assert!(!scratch.join(".doc-pending-mutation.json").exists());
    server.abort();
}

#[tokio::test]
async fn lost_reply_leaves_pending_request_and_resumed_refusal_explains_ambiguity() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("input.md");
    std::fs::write(&path, "original body").unwrap();
    let args = [
        "create",
        "--title",
        "New",
        "--file",
        path.to_str().unwrap(),
        "--rationale",
        "test",
    ];
    let (origin, calls, server) = serve(vec![
        http_error(StatusCode::BAD_GATEWAY, r#"{"error":"request rejected"}"#),
        tool_error(r#"{"error":"Task paused by user"}"#),
    ])
    .await;
    let first = doc(&origin, root.path(), &args).await;
    assert_eq!(first.status.code(), Some(1));
    let message = stderr(&first);
    assert!(
        message.contains("502") && message.contains("Outcome unknown"),
        "{message}"
    );
    assert!(
        message.contains("same agent directory") && message.contains("resumes the saved request"),
        "{message}"
    );
    assert!(!message.contains("request rejected"), "{message}");
    let pending = root.path().join("alpha/doc/.doc-pending-mutation.json");
    assert!(pending.is_file());
    std::fs::write(&path, "changed body").unwrap();
    let resumed = doc(&origin, root.path(), &args).await;
    assert_eq!(resumed.status.code(), Some(1));
    let message = stderr(&resumed);
    assert!(
        message.contains("Task paused by user")
            && message.contains("The earlier attempt may have been applied"),
        "{message}"
    );
    assert!(
        message.contains("doc get") && message.contains("doc list"),
        "{message}"
    );
    assert!(!pending.exists());
    let calls = calls.lock().await;
    assert_eq!(calls.len(), 2);
    assert_eq!(calls[0], calls[1]);
    server.abort();
}

#[tokio::test]
async fn failed_readback_reports_a_successful_writes_exact_ref() {
    for upstream_error in [true, false] {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("input.md");
        std::fs::write(&path, "new body").unwrap();
        let reference = "unc://alpha/document/7-3";
        let expected_path = root.path().join("alpha/doc/7-3.md");
        let (readback, reason) = if upstream_error {
            (http_error(StatusCode::GATEWAY_TIMEOUT, ""), "504")
        } else {
            let mut reply = read_reply(reference, &expected_path, "new body");
            reply.write = None;
            (reply, "document file error")
        };
        let (origin, calls, server) = serve(vec![
            tool_result(json!({"result_ref":reference}), None),
            readback,
        ])
        .await;
        let output = doc(
            &origin,
            root.path(),
            &[
                "create",
                "--title",
                "New",
                "--file",
                path.to_str().unwrap(),
                "--rationale",
                "test",
            ],
        )
        .await;
        assert_eq!(output.status.code(), Some(1));
        assert!(output.stdout.is_empty());
        let message = stderr(&output);
        assert!(
            message.contains(&format!(
                "write succeeded: {reference}; could not read it back:"
            )) && message.contains(reason),
            "{message}"
        );
        assert!(!message.contains("Outcome unknown"), "{message}");
        assert!(!expected_path.exists());
        assert!(root
            .path()
            .join("alpha/doc/.doc-pending-mutation.json")
            .exists());
        let calls = calls.lock().await;
        assert_eq!(calls.len(), 2);
        assert_eq!(calls[0]["params"]["name"], "create_document");
        assert_eq!(calls[1]["params"]["arguments"]["ref"], reference);
        server.abort();
    }
}

#[tokio::test]
async fn rejected_update_has_no_success_summary_and_keeps_local_edits() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("alpha/doc/7-3.md");
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(&path, "local edits\n").unwrap();
    let (origin, calls, server) = serve(vec![tool_error(
        &json!({"error": "update refused"}).to_string(),
    )])
    .await;
    let result = doc(
        &origin,
        root.path(),
        &[
            "update",
            "unc://alpha/document/7-3",
            "--title",
            "New title",
            "--rationale",
            "revise",
        ],
    )
    .await;
    assert!(!result.status.success());
    assert!(stderr(&result).contains("update refused"));
    assert!(!stdout(&result).contains("updated:"));
    assert_eq!(calls.lock().await.len(), 1);
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "local edits\n");
    server.abort();
}
