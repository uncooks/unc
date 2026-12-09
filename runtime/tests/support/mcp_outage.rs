//! Real-CLI outage harness. The observer is transparent to the production proxy:
//! it only records CLI traffic and turns the app off before forwarding initialize.
//! Run live tests with --test-threads=1 (CLI home/configuration is process-global).
//! Models are configurable with CLAUDE_MCP_TEST_MODEL, OPENCODE_MCP_TEST_MODEL and
//! CODEX_MCP_TEST_MODEL. Host verification: sonnet, zai-coding-plan/glm-5.3-flash,
//! and gpt-6.1-sol respectively; no credentials are embedded in the fixtures.

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::body::Bytes;
use axum::extract::State;
use axum::http::{HeaderMap, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::{Json, Router};
use futures_util::FutureExt;
use serde_json::{json, Value};
use tokio::net::TcpListener;
use tokio::sync::{broadcast, mpsc};
use tokio::task::JoinHandle;
use unc_runtime::engine::RuntimeEngine;
use unc_runtime::mcp_proxy::{McpProxy, McpProxyConfig};
use unc_runtime::types::{
    AgentId, AgentState, Command, McpConfig, McpServerEntry, SessionResumePolicy, Signal,
    SpawnConfig,
};

#[allow(dead_code)]
#[path = "codex_live.rs"]
pub(crate) mod live;

const TOOL: &str = "outage_probe";
const OUTAGE: Duration = Duration::from_secs(125);

#[derive(Clone, Copy, Debug)]
pub enum FailureMode {
    Refused,
    Gateway503,
}

#[derive(Clone, Default)]
struct AppState {
    unavailable: Arc<AtomicBool>,
    executions: Arc<Mutex<HashMap<String, usize>>>,
    attempts: Arc<AtomicUsize>,
    catalog_requests: Arc<AtomicUsize>,
    // Generated privately by the app, not present in the prompt/catalog.
    token: Arc<String>,
}

async fn app_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(rpc): Json<Value>,
) -> Response {
    state.attempts.fetch_add(1, Ordering::SeqCst);
    if state.unavailable.load(Ordering::SeqCst) {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            [("connection", "close")],
            "",
        )
            .into_response();
    }
    let Some(id) = rpc.get("id") else {
        return StatusCode::ACCEPTED.into_response();
    };
    let result = match rpc["method"].as_str().unwrap_or("") {
        "initialize" => {
            json!({"protocolVersion":"2025-06-18", "serverInfo":{"name":"outage-app", "version":"1"}, "capabilities":{"tools":{}}})
        }
        "tools/list" => {
            state.catalog_requests.fetch_add(1, Ordering::SeqCst);
            json!({"tools":[{"name":TOOL,"description":"Returns the private outage probe token.","inputSchema":{"type":"object","properties":{},"additionalProperties":false}}]})
        }
        "tools/call" => {
            assert_eq!(rpc["params"]["name"], TOOL);
            let call = headers
                .get("x-unc-mcp-call-id")
                .expect("proxy invocation identity")
                .to_str()
                .unwrap()
                .to_string();
            // Count executions, without deduplication: an unsafe retry fails the test.
            *state.executions.lock().unwrap().entry(call).or_default() += 1;
            json!({"content":[{"type":"text","text":*state.token}],"isError":false})
        }
        "ping" => json!({}),
        _ => return (
            [("connection", "close")],
            Json(json!({"jsonrpc":"2.0","id":id,"error":{"code":-32601,"message":"unsupported"}})),
        )
            .into_response(),
    };
    (
        [("connection", "close")],
        Json(json!({"jsonrpc":"2.0","id":id,"result":result})),
    )
        .into_response()
}

struct App {
    state: AppState,
    address: SocketAddr,
    server: Option<JoinHandle<()>>,
}
impl App {
    async fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let state = AppState {
            token: Arc::new(format!("UNC-{}", uuid::Uuid::new_v4())),
            ..Default::default()
        };
        let server = Some(Self::serve(listener, state.clone()));
        Self {
            state,
            address,
            server,
        }
    }
    fn serve(listener: TcpListener, state: AppState) -> JoinHandle<()> {
        tokio::spawn(async move {
            axum::serve(
                listener,
                Router::new()
                    .route(
                        "/mcp",
                        axum::routing::post(app_handler)
                            .get(|| async { StatusCode::METHOD_NOT_ALLOWED }),
                    )
                    .with_state(state),
            )
            .await
            .unwrap();
        })
    }
    async fn down(&mut self, mode: FailureMode) {
        self.state.unavailable.store(true, Ordering::SeqCst);
        if matches!(mode, FailureMode::Refused) {
            if let Some(task) = self.server.take() {
                task.abort();
                let _ = task.await;
            }
            assert!(
                tokio::net::TcpStream::connect(self.address).await.is_err(),
                "listener must actually refuse connections"
            );
        }
    }
    async fn up(&mut self) {
        if self.server.is_none() {
            self.server = Some(Self::serve(
                TcpListener::bind(self.address).await.unwrap(),
                self.state.clone(),
            ));
        }
        self.state.unavailable.store(false, Ordering::SeqCst);
    }
}
impl Drop for App {
    fn drop(&mut self) {
        if let Some(task) = &self.server {
            task.abort();
        }
    }
}

#[derive(Clone)]
struct Observer {
    app: Arc<tokio::sync::Mutex<App>>,
    mode: FailureMode,
    first_initialize: Arc<AtomicBool>,
    outage: Arc<AtomicBool>,
    listed: Arc<AtomicBool>,
    initialized: Arc<AtomicBool>,
    calls: mpsc::UnboundedSender<Value>,
    proxy: String,
    client: reqwest::Client,
}
async fn observe(
    State(state): State<Observer>,
    method: Method,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let rpc: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
    if rpc["method"] == "initialize" && !state.first_initialize.swap(true, Ordering::SeqCst) {
        let mut app = state.app.lock().await;
        assert!(
            app.state.catalog_requests.load(Ordering::SeqCst) > 0,
            "engine prewarm must complete before CLI initialize"
        );
        app.down(state.mode).await;
        state.outage.store(true, Ordering::SeqCst);
    }
    let during_outage = state.outage.load(Ordering::SeqCst);
    if rpc["method"] == "tools/call" {
        assert!(
            during_outage,
            "CLI tool call must be pending before app recovery"
        );
        state.calls.send(rpc["id"].clone()).unwrap();
    }
    let upstream = state
        .client
        .request(method, &state.proxy)
        .headers(headers)
        .body(body)
        .send()
        .await
        .unwrap();
    let status = upstream.status();
    let mut headers = upstream.headers().clone();
    headers.remove("transfer-encoding");
    headers.remove("content-length");
    let bytes = upstream.bytes().await.unwrap();
    if rpc["method"] == "initialize" {
        assert!(during_outage && status.is_success());
        state.initialized.store(true, Ordering::SeqCst);
    }
    if rpc["method"] == "tools/list" {
        assert!(during_outage && status.is_success());
        let result: Value = serde_json::from_slice(&bytes).unwrap();
        assert!(!result["result"]["tools"].as_array().unwrap().is_empty());
        state.listed.store(true, Ordering::SeqCst);
    }
    (status, headers, bytes).into_response()
}

struct FrontDoor {
    task: JoinHandle<()>,
    observer: Observer,
    pending: mpsc::UnboundedReceiver<Value>,
    mcp: McpConfig,
}
impl Drop for FrontDoor {
    fn drop(&mut self) {
        self.task.abort();
    }
}
impl FrontDoor {
    async fn new(
        engine: &RuntimeEngine,
        agent: &AgentId,
        app: Arc<tokio::sync::Mutex<App>>,
        mode: FailureMode,
    ) -> Self {
        let (root, created) = engine.pin_agent_root_for_spawn(agent).unwrap();
        let proxy = McpProxy::start(McpProxyConfig {
            direct: None,
            upstream_origin: format!("http://{}", app.lock().await.address),
            session_token: "app-test-token".into(),
            agent_id: agent.clone(),
            agent_root: Some(root),
            materialization: None,
            created_agent_root: created,
            repository_flush: None,
        })
        .await
        .unwrap();
        let proxy_url = format!("http://127.0.0.1:{}/mcp", proxy.port);
        let headers = proxy.agent_facing_headers();
        engine.register_mcp_proxy(agent.clone(), proxy).await;
        let (calls, pending) = mpsc::unbounded_channel();
        let observer = Observer {
            app,
            mode,
            first_initialize: Arc::new(AtomicBool::new(false)),
            outage: Arc::new(AtomicBool::new(false)),
            listed: Arc::new(AtomicBool::new(false)),
            initialized: Arc::new(AtomicBool::new(false)),
            calls,
            proxy: proxy_url,
            client: reqwest::Client::new(),
        };
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/mcp", listener.local_addr().unwrap());
        let router = Router::new()
            .route("/mcp", axum::routing::any(observe))
            .with_state(observer.clone());
        let task = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        Self {
            task,
            observer,
            pending,
            mcp: McpConfig {
                servers: HashMap::from([("unc".into(), McpServerEntry { url, headers })]),
            },
        }
    }
    async fn recover_after_pending(&mut self, duration: Duration) {
        let call = tokio::time::timeout(Duration::from_secs(120), self.pending.recv())
            .await
            .expect("CLI never issued outage tool request")
            .unwrap();
        assert!(
            self.observer.initialized.load(Ordering::SeqCst),
            "local initialize during outage"
        );
        assert!(
            self.observer.listed.load(Ordering::SeqCst),
            "local tools/list during outage"
        );
        assert!(
            self.observer
                .app
                .lock()
                .await
                .state
                .executions
                .lock()
                .unwrap()
                .is_empty(),
            "outage call executed before recovery"
        );
        eprintln!("CLI request {call} pending; holding outage for {duration:?}");
        tokio::time::sleep(duration).await;
        assert!(self
            .observer
            .app
            .lock()
            .await
            .state
            .executions
            .lock()
            .unwrap()
            .is_empty());
        self.observer.app.lock().await.up().await;
        self.observer.outage.store(false, Ordering::SeqCst);
    }
}

fn model(adapter: &str) -> String {
    std::env::var(format!("{}_MCP_TEST_MODEL", adapter.to_ascii_uppercase())).unwrap_or_else(|_| {
        match adapter {
            "claude" => "sonnet".into(),
            "opencode" => "anthropic/claude-sonnet-4-6".into(),
            _ => live::codex_model(),
        }
    })
}
async fn spawn(
    engine: &RuntimeEngine,
    adapter: &str,
    agent: &AgentId,
    mcp: McpConfig,
    session: Option<String>,
    incarnation: uuid::Uuid,
) {
    engine
        .handle_command(Command::SpawnAgent {
            task_id: "1".into(),
            agent_id: agent.clone(),
            adapter: adapter.into(),
            spawn: Box::new(SpawnConfig {
                model: model(adapter),
                execution_generation: Some(1),
                spawn_incarnation_id: Some(incarnation),
                working_dir: "/tmp".into(),
                inactivity_idle_secs: 900,
                ..Default::default()
            }),
            mcp,
            git: None,
            linked_repos: vec![],
            initial_prompt: Some("Always call outage_probe when requested. Do not invent its private token. Do not use shell commands or any other tools.".into()),
            session_id: session,
            session_resume_policy: SessionResumePolicy::Required,
            fork_from: None,
            project_slug: "unc".into(),
            files: vec![],
        })
        .await
        .unwrap();
}
async fn send(engine: &RuntimeEngine, agent: &AgentId, incarnation: uuid::Uuid) {
    engine
        .handle_command(Command::SendInput {
            agent_id: agent.clone(),
            text: format!(
                "New request {}: call the {TOOL} MCP tool on unc exactly once with empty arguments. \
                 Wait for its response even if it is slow, then reply with its text verbatim. \
                 Do not reuse an earlier token or use other tools.",
                uuid::Uuid::new_v4()
            ),
            triggering_event_id: None,
            delivery_attempt_id: Some(uuid::Uuid::new_v4().to_string()),
            expected_execution_generation: 1,
            expected_spawn_incarnation_id: incarnation,
            review_head_sha: None,
        })
        .await
        .unwrap();
}

async fn next(signals: &mut broadcast::Receiver<Signal>, start: Instant) -> Signal {
    let signal = tokio::time::timeout(Duration::from_secs(300), signals.recv())
        .await
        .expect("no runtime signals for 300s")
        .unwrap();
    eprintln!("[{:.1}s] {signal:?}", start.elapsed().as_secs_f64());
    match &signal {
        Signal::SpawnFailed { error, .. } => panic!("spawn failed: {error}"),
        Signal::AgentStateChanged {
            new_state: AgentState::Errored(error),
            ..
        } => panic!("agent error: {error:?}"),
        _ => {}
    }
    signal
}
async fn finished(
    signals: &mut broadcast::Receiver<Signal>,
    token: &str,
    session: &mut Option<String>,
    start: Instant,
) {
    let mut answered = false;
    let deadline = Instant::now() + Duration::from_secs(330);
    loop {
        assert!(Instant::now() < deadline, "turn did not finish");
        match next(signals, start).await {
            Signal::SessionStarted { session_id, .. } => *session = Some(session_id),
            Signal::AgentMessage { text, .. } => {
                assert!(
                    !text.to_ascii_lowercase().contains("tool unavailable"),
                    "tool-less turn: {text}"
                );
                if text.contains(token) {
                    answered = true;
                }
            }
            Signal::AgentStateChanged {
                new_state: AgentState::Idle,
                ..
            } if answered => return,
            Signal::AgentExited { .. } => panic!("CLI exited before completing tool turn"),
            _ => {}
        }
    }
}
async fn stop(
    engine: &RuntimeEngine,
    agent: &AgentId,
    incarnation: uuid::Uuid,
    signals: &mut broadcast::Receiver<Signal>,
    start: Instant,
) {
    engine
        .handle_command(Command::StopAgent {
            agent_id: agent.clone(),
            reason: Some("outage test complete".into()),
            keep_worktree: true,
            expected_execution_generation: Some(1),
            expected_spawn_incarnation_id: Some(incarnation),
        })
        .await
        .unwrap();
    loop {
        if matches!(next(signals, start).await, Signal::AgentExited { .. }) {
            break;
        }
    }
}

/// Both gateway responses and refused TCP connections are pre-dispatch failures.
/// The complete 125s is measured from the observed CLI tool request, not launch.
pub async fn outage(adapter: &str) {
    let _home = live::CodexHome::isolated().await;
    let engine = live::LiveEngine::new(_home.path()).await;
    let result = std::panic::AssertUnwindSafe(async {
        for mode in [FailureMode::Refused, FailureMode::Gateway503] {
            let app = Arc::new(tokio::sync::Mutex::new(App::start().await));
            let agent = AgentId::new(format!("{adapter}-outage-{mode:?}"));
            let mut front = FrontDoor::new(&engine, &agent, app.clone(), mode).await;
            let incarnation = uuid::Uuid::new_v4();
            let mut signals = engine.subscribe_signals();
            let start = Instant::now();
            spawn(
                &engine,
                adapter,
                &agent,
                front.mcp.clone(),
                None,
                incarnation,
            )
            .await;
            // Immediate delivered input, without waiting for provider Idle.
            send(&engine, &agent, incarnation).await;
            let mut session = None;
            let token = app.lock().await.state.token.clone();
            let ((), ()) = tokio::join!(
                front.recover_after_pending(OUTAGE),
                finished(&mut signals, &token, &mut session, start)
            );
            let state = app.lock().await.state.clone();
            let executions = state.executions.lock().unwrap().clone();
            assert_eq!(executions.len(), 1, "one real invocation: {executions:?}");
            assert_eq!(
                executions.values().copied().sum::<usize>(),
                1,
                "no deduplicating receipts: {executions:?}"
            );
            stop(&engine, &agent, incarnation, &mut signals, start).await;
        }
    })
    .catch_unwind()
    .await;
    engine.stop_all_agents().await;
    if let Err(error) = result {
        std::panic::resume_unwind(error);
    }
}

/// Fresh and resumed native sessions each receive input before any startup Idle.
/// The test observer takes the app down before the CLI's real initialize.
pub async fn immediate_fresh_and_resume(adapter: &str) {
    let _home = live::CodexHome::isolated().await;
    let engine = live::LiveEngine::new(_home.path()).await;
    let result = std::panic::AssertUnwindSafe(async {
        let agent = AgentId::new(format!("{adapter}-immediate-resume"));
        let mut session = None;
        for resumed in [false, true] {
            let app = Arc::new(tokio::sync::Mutex::new(App::start().await));
            let mut front =
                FrontDoor::new(&engine, &agent, app.clone(), FailureMode::Gateway503).await;
            let incarnation = uuid::Uuid::new_v4();
            let mut signals = engine.subscribe_signals();
            let start = Instant::now();
            if resumed {
                assert!(session.is_some(), "native session id required for resume");
            }
            let expected = session.clone();
            spawn(
                &engine,
                adapter,
                &agent,
                front.mcp.clone(),
                session.clone(),
                incarnation,
            )
            .await;
            send(&engine, &agent, incarnation).await;
            let token = app.lock().await.state.token.clone();
            tokio::join!(
                front.recover_after_pending(Duration::from_secs(3)),
                finished(&mut signals, &token, &mut session, start)
            );
            if resumed {
                assert_eq!(session, expected, "must actually resume the native session");
            }
            let counts = app.lock().await.state.executions.lock().unwrap().clone();
            assert_eq!(counts.len(), 1);
            assert_eq!(counts.values().copied().sum::<usize>(), 1);
            stop(&engine, &agent, incarnation, &mut signals, start).await;
        }
    })
    .catch_unwind()
    .await;
    engine.stop_all_agents().await;
    if let Err(error) = result {
        std::panic::resume_unwind(error);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn app_stub_refuses_or_returns_empty_503_and_counts_executions_not_receipts() {
        let mut app = App::start().await;
        let url = format!("http://{}/mcp", app.address);
        let client = reqwest::Client::new();
        let call = json!({"jsonrpc":"2.0","id":42,"method":"tools/call","params":{"name":TOOL,"arguments":{}}});
        for mode in [FailureMode::Refused, FailureMode::Gateway503] {
            app.down(mode).await;
            let result = client
                .post(&url)
                .header("x-unc-mcp-call-id", "same-id")
                .json(&call)
                .send()
                .await;
            match mode {
                FailureMode::Refused => assert!(result.unwrap_err().is_connect()),
                FailureMode::Gateway503 => {
                    let response = result.unwrap();
                    assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
                    assert!(response.bytes().await.unwrap().is_empty());
                }
            }
            assert!(app.state.executions.lock().unwrap().is_empty());
            app.up().await;
        }
        for _ in 0..2 {
            assert!(client
                .post(&url)
                .header("x-unc-mcp-call-id", "same-id")
                .json(&call)
                .send()
                .await
                .unwrap()
                .status()
                .is_success());
        }
        assert_eq!(app.state.executions.lock().unwrap()["same-id"], 2);
    }
}
