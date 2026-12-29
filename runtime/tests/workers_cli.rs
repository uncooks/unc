use std::collections::HashSet;
use std::io;
use std::process::{Output, Stdio};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::body::{Body, Bytes};
use axum::http::{HeaderMap, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::{Json, Router};
use serde_json::{json, Value};
use tokio::io::AsyncWriteExt as _;
use tokio::process::Command;
use unc_runtime::mcp_proxy::{McpProxy, McpProxyConfig, ASSIGNMENT_BYTES};
use unc_runtime::types::AgentId;

const BIN: &str = env!("CARGO_BIN_EXE_workers");

#[derive(Clone, Copy)]
enum Reply {
    Success(&'static str),
    ToolError(&'static str, bool),
    Http(StatusCode),
    Truncated,
}

struct Call {
    uri: Uri,
    headers: HeaderMap,
    body: Value,
}

struct Stub {
    origin: String,
    calls: Arc<Mutex<Vec<Call>>>,
    task: tokio::task::JoinHandle<()>,
}

impl Stub {
    async fn start(reply: Reply) -> Self {
        Self::start_with_replies(reply, reply).await
    }

    async fn start_with_replies(first: Reply, subsequent: Reply) -> Self {
        let calls = Arc::new(Mutex::new(Vec::new()));
        let seen = calls.clone();
        let app = Router::new().fallback(
            move |uri: Uri, headers: HeaderMap, Json(body): Json<Value>| {
                let seen = seen.clone();
                async move {
                    let id = body["id"].clone();
                    let mut calls = seen.lock().unwrap();
                    let reply = if calls.is_empty() { first } else { subsequent };
                    calls.push(Call { uri, headers, body });
                    response(reply, id)
                }
            },
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let task = tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        Self {
            origin,
            calls,
            task,
        }
    }

    async fn proxy(&self) -> McpProxy {
        McpProxy::start(McpProxyConfig {
            upstream_origin: self.origin.clone(),
            session_token: "session-bearer".into(),
            agent_id: AgentId::new("workers-cli"),
            direct: None,
            agent_root: None,
            materialization: None,
            repository_flush: None,
        })
        .await
        .unwrap()
    }
}

impl Drop for Stub {
    fn drop(&mut self) {
        self.task.abort();
    }
}

fn response(reply: Reply, id: Value) -> Response {
    let result = match reply {
        Reply::Success(text) => json!({"content": [{"type": "text", "text": text}]}),
        Reply::ToolError(text, marked) => {
            let mut result = json!({"isError": true, "content": [{"type": "text", "text": text}]});
            if marked {
                result["_meta"] = json!({"unc/refusal": true});
            }
            result
        }
        Reply::Http(status) => return (status, "not a JSON-RPC response").into_response(),
        Reply::Truncated => {
            let stream = futures_util::stream::once(async {
                Ok(Bytes::from_static(b"{\"jsonrpc\": \"2.0\","))
            });
            let rest = futures_util::stream::once(async {
                tokio::time::sleep(Duration::from_millis(25)).await;
                Err(io::Error::other("reply interrupted"))
            });
            use futures_util::StreamExt as _;
            return (
                [("content-type", "application/json")],
                Body::from_stream(stream.chain(rest)),
            )
                .into_response();
        }
    };
    Json(json!({"jsonrpc": "2.0", "id": id, "result": result})).into_response()
}

async fn run(url: &str, bearer: &str, args: &[&str], stdin: Option<&[u8]>) -> Output {
    let mut child = Command::new(BIN)
        .env("UNC_MCP_PROXY_URL", url)
        .env("UNC_MCP_PROXY_TOKEN", bearer)
        .args(args)
        .kill_on_drop(true)
        .stdin(if stdin.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    if let Some(stdin) = stdin {
        child.stdin.take().unwrap().write_all(stdin).await.unwrap();
    }
    tokio::time::timeout(Duration::from_secs(15), child.wait_with_output())
        .await
        .expect("workers did not exit")
        .unwrap()
}

fn stderr(output: &Output) -> &str {
    assert_eq!(output.status.code(), Some(1), "{output:?}");
    assert!(output.stdout.is_empty(), "{output:?}");
    let message = std::str::from_utf8(&output.stderr).unwrap();
    assert!(message.starts_with("workers:"), "{message}");
    message
}

#[tokio::test]
async fn maps_every_command_to_one_tagged_call_with_inline_bodies() {
    const TEXT: &str = "agent\tfailed: reason\n";
    let stub = Stub::start(Reply::Success(TEXT)).await;
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("first.md");
    std::fs::write(&file, "first file\n").unwrap();
    let path = file.to_str().unwrap();
    type Case<'a> = (&'a [&'a str], &'a str, Value, Option<&'a [u8]>);
    let cases: &[Case<'_>] = &[
        (&[], "list_agents", json!({}), None),
        (&["list"], "list_agents", json!({}), None),
        (
            &["get", "dev"],
            "get_agent",
            json!({"agent_id":"dev"}),
            None,
        ),
        (
            &["stop", "dev"],
            "stop_agent",
            json!({"agent_id":"dev"}),
            None,
        ),
        (
            &["ask", "dev", "--content", "- first item", "--blocker", "37"],
            "ask_agent",
            json!({"agent_id":"dev","content":"- first item","parent_id":37}),
            None,
        ),
        (
            &["assign", "dev", "--file", path],
            "assign",
            json!({"agent_id":"dev","content":"first file\n"}),
            None,
        ),
        (
            &["add", "dev", "--content", "one", "--content", "two"],
            "add_worker",
            json!({"agent_id":"dev","n":2,"assignments":["one","two"]}),
            None,
        ),
        (
            &[
                "fork",
                "dev",
                "--file",
                path,
                "--file",
                "-",
                "--source-content",
                "- stay",
            ],
            "fork_agent",
            json!({"source_agent_id":"dev","n":2,"assignments":["first file\n","from stdin\n"],"source_assignment":"- stay"}),
            Some(b"from stdin\n"),
        ),
        (
            &["fork", "dev", "--content", "copy", "--source-file", "-"],
            "fork_agent",
            json!({"source_agent_id":"dev","n":1,"assignments":["copy"],"source_assignment":"source stdin"}),
            Some(b"source stdin"),
        ),
    ];
    for (args, _, _, stdin) in cases {
        let output = run(&stub.origin, "test-bearer", args, *stdin).await;
        assert!(output.status.success(), "{args:?}: {output:?}");
        assert_eq!(output.stdout, TEXT.as_bytes());
        assert!(output.stderr.is_empty());
    }
    let calls = stub.calls.lock().unwrap();
    assert_eq!(calls.len(), cases.len());
    let mut ids = HashSet::new();
    for (call, (_, name, arguments, _)) in calls.iter().zip(cases) {
        assert_eq!(call.uri.path(), "/mcp");
        assert_eq!(call.headers["authorization"], "Bearer test-bearer");
        assert_eq!(call.headers["x-unc-client"], "workers");
        assert_eq!(call.body["jsonrpc"], "2.0");
        assert_eq!(call.body["method"], "tools/call");
        assert_eq!(
            call.body["params"],
            json!({ "name": name, "arguments": arguments })
        );
        let id = call.body["id"].as_str().unwrap();
        assert_eq!(uuid::Uuid::parse_str(id).unwrap().get_version_num(), 4);
        assert!(ids.insert(id), "reused a JSON-RPC id");
    }
}

#[tokio::test]
async fn successive_receipts_without_server_newlines_print_on_separate_lines() {
    let stub = Stub::start(Reply::Success("assigned: #18")).await;
    let mut receipts = Vec::new();
    for agent in ["first", "second"] {
        let output = run(
            &stub.origin,
            "token",
            &["assign", agent, "--content", "take this"],
            None,
        )
        .await;
        assert!(output.status.success(), "{output:?}");
        receipts.extend(output.stdout);
    }
    assert_eq!(receipts, b"assigned: #18\nassigned: #18\n");
}

#[tokio::test]
async fn usage_and_invalid_files_fail_before_the_call() {
    let stub = Stub::start(Reply::Success("unexpected")).await;
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("body.md");
    let path = file.to_str().unwrap();
    let nine = ["add", "dev"]
        .into_iter()
        .chain(["--content", "body"].into_iter().cycle().take(18))
        .collect::<Vec<_>>();
    for args in [
        &["ask", "dev"][..],
        &["ask", "dev", "--content", "a", "--content", "b"],
        &["assign", "dev", "--content", "a", "--blocker", "0"],
        &["add", "dev", "--file", "-", "--content", "mixed"],
        &["add", "dev", "--file", "-", "--file", "-"],
        &["fork", "dev", "--file", "-", "--source-file", "-"],
        &[
            "fork",
            "dev",
            "--file",
            path,
            "--source-file",
            path,
            "--source-content",
            "both",
        ],
        &nine,
    ] {
        let output = run(&stub.origin, "test-bearer", args, None).await;
        assert!(!stderr(&output).contains("Outcome unknown"), "{output:?}");
    }
    for (bytes, expected) in [
        (vec![b'a'; ASSIGNMENT_BYTES + 1], "byte limit"),
        (vec![0xff], "not UTF-8"),
    ] {
        std::fs::write(&file, &bytes).unwrap();
        let output = run(
            &stub.origin,
            "test-bearer",
            &["assign", "dev", "--file", path],
            None,
        )
        .await;
        assert!(stderr(&output).contains(expected), "{output:?}");
        let output = run(
            &stub.origin,
            "test-bearer",
            &["assign", "dev", "--file", "-"],
            Some(&bytes),
        )
        .await;
        assert!(stderr(&output).contains(expected), "{output:?}");
    }
    let help = run(&stub.origin, "test-bearer", &["--help"], None).await;
    assert!(help.status.success());
    assert!(String::from_utf8(help.stdout)
        .unwrap()
        .contains("six minutes"));
    assert!(stub.calls.lock().unwrap().is_empty());
}

#[tokio::test]
async fn marked_refusal_survives_the_proxy() {
    let stub = Stub::start(Reply::ToolError("error: task is paused", true)).await;
    let proxy = stub.proxy().await;
    let output = run(
        &format!("http://127.0.0.1:{}", proxy.port),
        proxy.agent_token(),
        &["stop", "dev"],
        None,
    )
    .await;
    let message = stderr(&output);
    assert!(message.contains("task is paused"), "{message}");
    assert!(!message.contains("Outcome unknown"), "{message}");
    assert_eq!(
        stub.calls.lock().unwrap()[0].headers["authorization"],
        "Bearer session-bearer"
    );
    proxy.shutdown().await;
}

#[tokio::test]
async fn unconfirmed_mutation_failure_is_unknown() {
    for (reply, expected) in [
        (
            Reply::ToolError("error: dispatch interrupted", false),
            "dispatch interrupted",
        ),
        (
            Reply::ToolError("Materialization failed: raw details", false),
            "tool request failed",
        ),
        (Reply::Truncated, "HTTP error"),
    ] {
        let stub = Stub::start(reply).await;
        let output = run(
            &stub.origin,
            "token",
            &["ask", "dev", "--content", "question"],
            None,
        )
        .await;
        let message = stderr(&output);
        assert!(message.contains(expected), "{message}");
        assert!(message.contains("Outcome unknown"), "{message}");
        assert!(
            message.contains("Wait for the answer or check `list_todos`"),
            "{message}"
        );
        assert!(!message.contains("raw details"), "{message}");
        assert_eq!(stub.calls.lock().unwrap().len(), 1);
    }
    let stub = Stub::start(Reply::Http(StatusCode::FORBIDDEN)).await;
    let output = run(&stub.origin, "token", &["stop", "dev"], None).await;
    let message = stderr(&output);
    assert!(message.contains("403"), "{message}");
    assert!(!message.contains("Outcome unknown"), "{message}");
}

#[tokio::test]
async fn gateway_errors_leave_all_worker_mutation_outcomes_unknown_without_replay() {
    for (args, check) in [
        (
            &["assign", "dev", "--content", "one"][..],
            "Check `list_todos`",
        ),
        (
            &["ask", "dev", "--content", "one"][..],
            "Wait for the answer",
        ),
        (
            &["add", "dev", "--content", "one"][..],
            "Check `workers list`",
        ),
        (
            &["fork", "dev", "--content", "one"][..],
            "Check `workers list`",
        ),
        (&["stop", "dev"][..], "Check `workers list`"),
    ] {
        // The gateway can lose a committed reply. On replay, the pause gate
        // can refuse the request before the control plane checks its receipt.
        let stub = Stub::start_with_replies(
            Reply::Http(StatusCode::GATEWAY_TIMEOUT),
            Reply::ToolError("error: task is paused", true),
        )
        .await;
        let proxy = stub.proxy().await;
        let url = format!("http://127.0.0.1:{}", proxy.port);
        let output = run(&url, proxy.agent_token(), args, None).await;
        let message = stderr(&output);
        assert!(message.contains("504"), "{args:?}: {message}");
        assert!(message.contains("Outcome unknown"), "{args:?}: {message}");
        assert!(message.contains(check), "{args:?}: {message}");
        assert_eq!(stub.calls.lock().unwrap().len(), 1, "{args:?}");
        proxy.shutdown().await;
    }
}
