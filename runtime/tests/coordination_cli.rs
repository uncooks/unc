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
use unc_runtime::materialization::{Execution, MaterializationContext, META_KEY};
use unc_runtime::mcp_proxy::{McpProxy, McpProxyConfig, ASSIGNMENT_BYTES};
use unc_runtime::safe_remove::PinnedRoot;
use unc_runtime::types::AgentId;

const WORKERS: &str = env!("CARGO_BIN_EXE_workers");
const TODOS: &str = env!("CARGO_BIN_EXE_todos");
const MEM: &str = env!("CARGO_BIN_EXE_mem");
type Case<'a> = (&'a [&'a str], &'a str, Value, Option<&'a [u8]>);

#[derive(Clone, Copy)]
enum Reply {
    Success(&'static str),
    ToolError(&'static str, bool),
    Http(StatusCode),
    HttpBody(StatusCode, &'static str),
    Truncated,
    MaterializedTodo {
        incarnation: uuid::Uuid,
        body: &'static str,
    },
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
        self.proxy_with_materialization(None).await
    }

    async fn proxy_with_materialization(
        &self,
        materialization: Option<MaterializationContext>,
    ) -> McpProxy {
        McpProxy::start(McpProxyConfig {
            upstream_origin: self.origin.clone(),
            session_token: "session-bearer".into(),
            agent_id: AgentId::new("7"),
            direct: None,
            agent_root: materialization.as_ref().map(|context| context.root.clone()),
            materialization,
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
        Reply::HttpBody(status, body) => return (status, body).into_response(),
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
        Reply::MaterializedTodo { incarnation, body } => json!({
            "content": [{"type": "text", "text": "fallback body"}],
            "_meta": {META_KEY: {
                "v": 1,
                "execution": {
                    "agentId": 7,
                    "executionGeneration": 3,
                    "spawnIncarnationId": incarnation,
                },
                "uploads": [],
                "files": [{
                    "relativePath": "project/todo/42/7.md",
                    "content": [{"t": "text", "value": body}],
                }],
                "text": [
                    {"t": "text", "value": "id: 7\nkind: assignment\ncompleted: false\n\npath: "},
                    {"t": "file", "index": 0},
                ],
            }},
        }),
    };
    Json(json!({"jsonrpc": "2.0", "id": id, "result": result})).into_response()
}

async fn run(bin: &str, url: &str, bearer: &str, args: &[&str], stdin: Option<&[u8]>) -> Output {
    let mut child = Command::new(bin)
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
        .unwrap_or_else(|_| panic!("{bin} did not exit for {args:?}"))
        .unwrap()
}

fn stderr<'a>(client: &str, output: &'a Output) -> &'a str {
    assert_eq!(output.status.code(), Some(1), "{output:?}");
    assert!(output.stdout.is_empty(), "{output:?}");
    let message = std::str::from_utf8(&output.stderr).unwrap();
    assert!(message.starts_with(&format!("{client}:")), "{message}");
    message
}

fn assert_body_help(help: &str, example: &str) {
    let content = help.find("\nUse --content TEXT").expect(help);
    let heredoc = help.find(example).expect(help);
    let file = help.find("--file PATH").expect(help);
    assert!(content < heredoc && heredoc < file, "{help}");
    if let Some(file_option) = help.find("--file <PATH>") {
        assert!(
            help.find("--content <TEXT>").expect(help) < file_option,
            "{help}"
        );
    }
}

#[tokio::test]
async fn workers_maps_each_command_to_one_tagged_call() {
    const TEXT: &str = "agent\tfailed: reason\n";
    let stub = Stub::start(Reply::Success(TEXT)).await;
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("first.md");
    std::fs::write(&file, "first file\n").unwrap();
    let path = file.to_str().unwrap();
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
    assert_mappings(WORKERS, "workers", &stub, cases, TEXT).await;
}

async fn assert_mappings(bin: &str, client: &str, stub: &Stub, cases: &[Case<'_>], text: &str) {
    for (args, _, _, stdin) in cases {
        let output = run(bin, &stub.origin, "test-bearer", args, *stdin).await;
        assert!(output.status.success(), "{args:?}: {output:?}");
        assert_eq!(output.stdout, text.as_bytes());
        assert!(output.stderr.is_empty());
    }
    let calls = stub.calls.lock().unwrap();
    assert_eq!(calls.len(), cases.len());
    let mut ids = HashSet::new();
    for (call, (_, name, arguments, _)) in calls.iter().zip(cases) {
        assert_eq!(call.uri.path(), "/mcp");
        assert_eq!(call.headers["authorization"], "Bearer test-bearer");
        assert_eq!(call.headers["x-unc-client"], client);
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
async fn todos_maps_each_command_to_one_tagged_call_with_inline_bodies() {
    const TEXT: &str = "todo response\n";
    const ANSWER: &str = "Use `status` to see the result.\nThe report is in $HOME.\n";
    let stub = Stub::start(Reply::Success(TEXT)).await;
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("input with spaces.md");
    std::fs::write(&file, "file body ε\n").unwrap();
    let path = file.to_str().unwrap();
    let cases: &[Case<'_>] = &[
        (&[], "list_todos", json!({}), None),
        (&["list"], "list_todos", json!({}), None),
        (
            &[
                "list", "--status", "done", "--limit", "200", "--offset", "0", "--agent", "@dev",
            ],
            "list_todos",
            json!({"status":"done","limit":200,"offset":0,"agent_id":"@dev"}),
            None,
        ),
        (
            &["get", "9007199254740991"],
            "get_todo",
            json!({"id":9_007_199_254_740_991_u64}),
            None,
        ),
        (
            &["get", "37", "--summary"],
            "get_todo",
            json!({"id":37,"summary_only":true}),
            None,
        ),
        (
            &["create", "--content", "- first item"],
            "create_todo",
            json!({"content":"- first item"}),
            None,
        ),
        (&["complete", "1"], "complete_todo", json!({"id":1}), None),
        (
            &["complete", "1", "--commit", "sha"],
            "complete_todo",
            json!({"id":1,"commit_sha":"sha"}),
            None,
        ),
        (
            &["complete", "1", "--file", "-"],
            "complete_todo",
            json!({"id":1,"resolution":"done\n"}),
            Some(b"done\n"),
        ),
        (
            &["assign", "dev", "--file", path],
            "assign",
            json!({"agent_id":"dev","content":"file body ε\n"}),
            None,
        ),
        (
            &["ask", "@dev", "--blocker", "37", "--content", "question"],
            "ask_agent",
            json!({"agent_id":"@dev","parent_id":37,"content":"question"}),
            None,
        ),
        (
            &["answer", "9", "--file", "-"],
            "answer_question",
            json!({"id":9,"answer":ANSWER}),
            Some(ANSWER.as_bytes()),
        ),
        (
            &["raise", "--content", "blocked"],
            "raise_blocker",
            json!({"content":"blocked"}),
            None,
        ),
        (
            &["resolve", "9", "--commit", "sha", "--file", path],
            "resolve_blocker",
            json!({"id":9,"commit_sha":"sha","resolution":"file body ε\n"}),
            None,
        ),
        (
            &["finish", "9", "--content", "result", "--commit", "sha"],
            "finish_assignment",
            json!({"id":9,"commit_sha":"sha","outcome":"result"}),
            None,
        ),
    ];
    assert_mappings(TODOS, "todos", &stub, cases, TEXT).await;
}

#[tokio::test]
async fn todos_rejects_invalid_ids_filters_and_bodies_without_a_call() {
    let stub = Stub::start(Reply::Success("unexpected")).await;
    for args in [
        &["get", "0"][..],
        &["complete", "9007199254740992"],
        &["assign", "dev", "--blocker", "0", "--content", "work"],
        &[
            "ask",
            "dev",
            "--blocker",
            "9007199254740992",
            "--content",
            "question",
        ],
        &["list", "--limit", "0"],
        &["list", "--limit", "201"],
        &["list", "--offset", "-1"],
        &["list", "--offset", "9007199254740992"],
        &["list", "--status", "invalid"],
        &["--status", "done"],
        &["create"],
        &["assign", "dev"],
        &["ask", "dev"],
        &["answer", "9"],
        &["raise"],
        &["resolve", "9"],
        &["finish", "9"],
        &["create", "--file", "-", "--content", "mixed"],
        &["create", "--file", "-", "--file", "-"],
        &["create", "--content", "a", "--content", "b"],
        &["complete", "1", "--file", "-", "--content", "mixed"],
    ] {
        let output = run(TODOS, &stub.origin, "test-bearer", args, None).await;
        let message = stderr("todos", &output);
        assert!(!message.contains("Outcome unknown"), "{args:?}: {output:?}");
        if args == ["create"] {
            assert!(
                message.contains("provide a body with --content or --file"),
                "{message}"
            );
        }
    }

    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("input.md");
    let path = file.to_str().unwrap();
    for (bytes, expected) in [
        (vec![b'a'; ASSIGNMENT_BYTES + 1], "byte limit"),
        (vec![0xff], "not UTF-8"),
    ] {
        std::fs::write(&file, &bytes).unwrap();
        for (path, stdin) in [(path, None), ("-", Some(bytes.as_slice()))] {
            let output = run(
                TODOS,
                &stub.origin,
                "test-bearer",
                &["finish", "1", "--file", path],
                stdin,
            )
            .await;
            let message = stderr("todos", &output);
            assert!(message.contains(expected), "{message}");
            assert!(!message.contains("Outcome unknown"), "{message}");
        }
    }
    let output = run(
        TODOS,
        &stub.origin,
        "test-bearer",
        &["create", "--file", dir.path().to_str().unwrap()],
        None,
    )
    .await;
    assert!(stderr("todos", &output).contains("not a regular file"));
    for (args, example) in [
        (
            &["--help"][..],
            "todos create --file - <<'EOF'\nFirst line\nSecond line\nEOF\n",
        ),
        (
            &["finish", "--help"],
            "todos finish 12 --file - <<'EOF'\nFinished the change.\nTests passed.\nEOF\n",
        ),
    ] {
        let help = run(TODOS, &stub.origin, "test-bearer", args, None).await;
        assert!(help.status.success());
        assert_body_help(&String::from_utf8(help.stdout).unwrap(), example);
    }
    assert!(stub.calls.lock().unwrap().is_empty());
}

#[tokio::test]
async fn successive_receipts_without_server_newlines_print_on_separate_lines() {
    let stub = Stub::start(Reply::Success("assigned: #18")).await;
    let mut receipts = Vec::new();
    for agent in ["first", "second"] {
        let output = run(
            TODOS,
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
async fn workers_rejects_moved_commands_and_invalid_bodies_without_a_call() {
    let stub = Stub::start(Reply::Success("unexpected")).await;
    for verb in ["assign", "ask"] {
        for args in [
            vec![verb],
            vec!["--url", &stub.origin, verb, "dev", "--content", "message"],
            vec![verb, "--help"],
            vec![verb, "--unrecognized-argument"],
        ] {
            let output = run(WORKERS, &stub.origin, "test-bearer", &args, None).await;
            let message = stderr("workers", &output);
            assert!(
                message.contains(&format!("use `todos {verb}`")),
                "{args:?}: {message}"
            );
            assert!(!message.contains("Outcome unknown"), "{message}");
        }
    }

    let nine = ["add", "dev"]
        .into_iter()
        .chain(["--content", "body"].into_iter().cycle().take(18))
        .collect::<Vec<_>>();
    for args in [
        &["add", "dev", "--file", "-", "--content", "mixed"][..],
        &["add", "dev", "--file", "-", "--file", "-"],
        &["fork", "dev", "--file", "-", "--source-file", "-"],
        &[
            "fork",
            "dev",
            "--content",
            "body",
            "--source-file",
            "-",
            "--source-content",
            "both",
        ],
        &nine,
    ] {
        let output = run(WORKERS, &stub.origin, "test-bearer", args, None).await;
        assert!(
            !stderr("workers", &output).contains("Outcome unknown"),
            "{output:?}"
        );
    }
    let help = run(WORKERS, &stub.origin, "test-bearer", &["--help"], None).await;
    assert!(help.status.success());
    let help = String::from_utf8(help.stdout).unwrap();
    assert!(help.contains("six minutes"), "{help}");
    assert_body_help(
        &help,
        "workers fork AGENT --file - <<'EOF'\nFirst line\nSecond line\nEOF\n",
    );
    assert!(
        !help
            .lines()
            .any(|line| matches!(line.split_whitespace().next(), Some("assign" | "ask"))),
        "{help}"
    );
    for verb in ["add", "fork"] {
        let help = run(
            WORKERS,
            &stub.origin,
            "test-bearer",
            &[verb, "--help"],
            None,
        )
        .await;
        assert!(help.status.success());
        let help = String::from_utf8(help.stdout).unwrap();
        assert_body_help(
            &help,
            &format!("workers {verb} AGENT --file - <<'EOF'\nFirst line\nSecond line\nEOF\n"),
        );
        assert!(help.contains("Only one body may come from stdin"), "{help}");
        if verb == "fork" {
            assert!(help.contains("six minutes"), "{help}");
            assert!(
                help.find("--source-content <TEXT>").unwrap()
                    < help.find("--source-file <PATH>").unwrap(),
                "{help}"
            );
        }
    }
    assert!(stub.calls.lock().unwrap().is_empty());
}

#[tokio::test]
async fn marked_refusal_survives_the_proxy() {
    let stub = Stub::start(Reply::ToolError("error: task is paused", true)).await;
    let proxy = stub.proxy().await;
    let output = run(
        TODOS,
        &format!("http://127.0.0.1:{}", proxy.port),
        proxy.agent_token(),
        &["finish", "9", "--content", "done"],
        None,
    )
    .await;
    let message = stderr("todos", &output);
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
            TODOS,
            &stub.origin,
            "token",
            &["ask", "dev", "--content", "question"],
            None,
        )
        .await;
        let message = stderr("todos", &output);
        assert!(message.contains(expected), "{message}");
        assert!(message.contains("Outcome unknown"), "{message}");
        assert!(
            message.contains("End your turn so the reply can arrive; if you have access, check `todos list --status all`."),
            "{message}"
        );
        assert!(!message.contains("raw details"), "{message}");
        assert_eq!(stub.calls.lock().unwrap().len(), 1);
    }
    let stub = Stub::start(Reply::Http(StatusCode::FORBIDDEN)).await;
    let output = run(
        TODOS,
        &stub.origin,
        "token",
        &["raise", "--content", "blocked"],
        None,
    )
    .await;
    let message = stderr("todos", &output);
    assert!(message.contains("403"), "{message}");
    assert!(!message.contains("Outcome unknown"), "{message}");
}

#[tokio::test]
async fn gateway_errors_leave_mutation_outcomes_unknown_without_replay() {
    for (bin, client, status, tool, args, check) in [
        (
            TODOS, "todos", StatusCode::BAD_GATEWAY, "create_todo",
            &["create", "--content", "progress"][..], "Check `todos list`.",
        ),
        (
            TODOS, "todos", StatusCode::SERVICE_UNAVAILABLE, "assign",
            &["assign", "@dev", "--content", "work"], "Check `todos list --agent @dev --status all`.",
        ),
        (
            TODOS, "todos", StatusCode::GATEWAY_TIMEOUT, "ask_agent",
            &["ask", "dev", "--content", "question"], "End your turn so the reply can arrive; if you have access, check `todos list --status all`.",
        ),
        (
            TODOS, "todos", StatusCode::BAD_GATEWAY, "complete_todo",
            &["complete", "1"], "Check `todos get 1 --summary`.",
        ),
        (
            TODOS, "todos", StatusCode::SERVICE_UNAVAILABLE, "answer_question",
            &["answer", "2", "--content", "answer"], "Check `todos get 2 --summary`.",
        ),
        (
            TODOS, "todos", StatusCode::GATEWAY_TIMEOUT, "raise_blocker",
            &["raise", "--content", "blocked"], "End your turn so the reply can arrive; if you have access, check `todos list --status all`.",
        ),
        (
            TODOS, "todos", StatusCode::BAD_GATEWAY, "resolve_blocker",
            &["resolve", "3", "--content", "resolution"], "Check `todos get 3 --summary`.",
        ),
        (
            TODOS, "todos", StatusCode::SERVICE_UNAVAILABLE, "finish_assignment",
            &["finish", "4", "--content", "result"], "Check `todos get 4 --summary`.",
        ),
        (
            WORKERS, "workers", StatusCode::GATEWAY_TIMEOUT, "add_worker",
            &["add", "dev", "--content", "one"], "Check `workers list`",
        ),
        (
            WORKERS, "workers", StatusCode::GATEWAY_TIMEOUT, "fork_agent",
            &["fork", "dev", "--content", "one"], "Check `workers list`",
        ),
        (
            WORKERS, "workers", StatusCode::GATEWAY_TIMEOUT, "stop_agent",
            &["stop", "dev"], "Check `workers list`",
        ),
    ] {
        // A gateway can lose a committed reply. A replay could hit the pause
        // gate and misreport the first attempt as a definite refusal.
        let stub = Stub::start_with_replies(
            Reply::Http(status),
            Reply::ToolError("error: task is paused", true),
        )
        .await;
        let proxy = stub.proxy().await;
        let url = format!("http://127.0.0.1:{}", proxy.port);
        let output = run(bin, &url, proxy.agent_token(), args, None).await;
        let message = stderr(client, &output);
        assert!(message.contains(status.as_str()), "{args:?}: {message}");
        assert!(message.contains("Outcome unknown"), "{args:?}: {message}");
        assert!(!message.contains("request rejected"), "{args:?}: {message}");
        assert!(message.contains(check), "{args:?}: {message}");
        {
            let calls = stub.calls.lock().unwrap();
            assert_eq!(calls.len(), 1, "{args:?}");
            assert_eq!(calls[0].body["params"]["name"], tool);
            assert_eq!(calls[0].headers["x-unc-client"], client);
        }
        proxy.shutdown().await;
    }

    for (bin, client, tool, args, expected) in [
        (
            MEM,
            "mem",
            "save_memory",
            &[
                "save",
                "--kind",
                "arch",
                "--desc",
                "test",
                "--content",
                "body",
            ][..],
            "Outcome unknown",
        ),
        (
            TODOS,
            "todos",
            "get_todo",
            &["get", "3"],
            "Pending input may already have been acknowledged",
        ),
        (
            TODOS,
            "todos",
            "get_todo",
            &["get", "3", "--summary"],
            "Pending input may already have been acknowledged",
        ),
    ] {
        for body in ["", r#"{"error":"request rejected"}"#] {
            let stub = Stub::start_with_replies(
                Reply::HttpBody(StatusCode::BAD_GATEWAY, body),
                Reply::ToolError("error: task is paused", true),
            )
            .await;
            let proxy = stub.proxy().await;
            let url = format!("http://127.0.0.1:{}", proxy.port);
            let output = run(bin, &url, proxy.agent_token(), args, None).await;
            let message = stderr(client, &output);
            assert!(message.contains("502"), "{message}");
            assert!(message.contains(expected), "{message}");
            assert!(
                !message.contains("request rejected") && !message.contains("task is paused"),
                "{message}"
            );
            if bin == MEM {
                assert!(message.contains("mem search"), "{message}");
            } else {
                assert!(
                    message.contains("reply was lost")
                        && message.contains("safe to run this command again"),
                    "{message}"
                );
                assert!(!message.contains("Do not repeat"), "{message}");
            }
            {
                let calls = stub.calls.lock().unwrap();
                assert_eq!(calls.len(), 1);
                assert_eq!(calls[0].body["params"]["name"], tool);
                assert_eq!(calls[0].headers["x-unc-client"], client);
            }
            proxy.shutdown().await;
        }
    }
}

#[tokio::test]
async fn cli_reads_and_confirmed_refusals_keep_the_error_diagnostic() {
    for (bin, client, args, reply, expected) in [
        (
            MEM,
            "mem",
            &["search", "test"][..],
            Reply::HttpBody(
                StatusCode::INTERNAL_SERVER_ERROR,
                r#"{"error":"search unavailable"}"#,
            ),
            "search unavailable",
        ),
        (
            TODOS,
            "todos",
            &["list"],
            Reply::HttpBody(
                StatusCode::INTERNAL_SERVER_ERROR,
                r#"{"error":"list unavailable"}"#,
            ),
            "list unavailable",
        ),
        (
            MEM,
            "mem",
            &[
                "save",
                "--kind",
                "arch",
                "--desc",
                "test",
                "--content",
                "body",
            ],
            Reply::ToolError(r#"{"error":"task is paused"}"#, false),
            "task is paused",
        ),
        (
            TODOS,
            "todos",
            &["get", "3"],
            Reply::ToolError("error: todo not found", true),
            "todo not found",
        ),
    ] {
        let stub = Stub::start(reply).await;
        let proxy = stub.proxy().await;
        let url = format!("http://127.0.0.1:{}", proxy.port);
        let output = run(bin, &url, proxy.agent_token(), args, None).await;
        let message = stderr(client, &output);
        assert!(message.contains(expected), "{message}");
        assert!(
            !message.contains("Outcome unknown") && !message.contains("reply was lost"),
            "{message}"
        );
        assert_eq!(stub.calls.lock().unwrap().len(), 1);
        proxy.shutdown().await;
    }
}

#[tokio::test]
async fn invalid_url_is_not_an_unknown_outcome_for_writes() {
    for (bin, client, args) in [
        (
            MEM,
            "mem",
            &[
                "save",
                "--kind",
                "arch",
                "--desc",
                "test",
                "--content",
                "body",
            ][..],
        ),
        (TODOS, "todos", &["create", "--content", "test"]),
    ] {
        let mut args = args.to_vec();
        args.extend(["--url", "not-a-url"]);
        let output = run(bin, "http://127.0.0.1:1", "token", &args, None).await;
        let message = stderr(client, &output);
        assert!(message.contains("HTTP error"), "{message}");
        assert!(!message.contains("Outcome unknown"), "{message}");
    }
}

#[tokio::test]
async fn todos_get_prints_materialized_assignment_path_and_inline_progress() {
    let dir = tempfile::tempdir().unwrap();
    let root = PinnedRoot::admit(&dir.path().join("agent"), true).unwrap();
    let private = PinnedRoot::admit(&dir.path().join("private"), true).unwrap();
    let incarnation = uuid::Uuid::new_v4();
    let context = MaterializationContext::new(
        Execution {
            agent_id: 7,
            execution_generation: 3,
            spawn_incarnation_id: incarnation,
        },
        root.clone(),
        private,
    );
    const BODY: &str = "# Assignment\n\nWork to do.\n";
    const PROGRESS: &str = "id: 8\nkind: todo\ncompleted: false\n\ncontent:\nSelf tracking\n";
    let stub = Stub::start_with_replies(
        Reply::MaterializedTodo {
            incarnation,
            body: BODY,
        },
        Reply::Success(PROGRESS),
    )
    .await;
    let proxy = stub.proxy_with_materialization(Some(context)).await;
    let url = format!("http://127.0.0.1:{}", proxy.port);
    let output = run(TODOS, &url, proxy.agent_token(), &["get", "7"], None).await;
    let path = root.path().join("project/todo/42/7.md");
    assert!(output.status.success(), "{output:?}");
    assert_eq!(
        String::from_utf8(output.stdout).unwrap(),
        format!(
            "id: 7\nkind: assignment\ncompleted: false\n\npath: {}\n",
            path.display()
        )
    );
    assert_eq!(std::fs::read(path).unwrap(), BODY.as_bytes());
    let output = run(TODOS, &url, proxy.agent_token(), &["get", "8"], None).await;
    assert!(output.status.success(), "{output:?}");
    assert_eq!(output.stdout, PROGRESS.as_bytes());
    let calls = stub.calls.lock().unwrap();
    assert_eq!(calls.len(), 2);
    for call in &*calls {
        assert_eq!(call.headers["x-unc-client"], "todos");
        assert_eq!(call.body["params"]["name"], "get_todo");
    }
    drop(calls);
    proxy.shutdown().await;
}
