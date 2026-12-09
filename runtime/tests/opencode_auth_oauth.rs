//! OAuth coverage for the `OpencodeAuth` handler against a controllable HTTP
//! fixture standing in for `opencode serve`.
//!
//! The live api-key test never touches authorize, callback or the session map,
//! so a broken device flow would pass everything else here. The fixture is a
//! real server reached through the real helper: a fake `opencode` on PATH
//! prints a listen URL pointing at it and hands back the private
//! `XDG_DATA_HOME` the helper gave it, which is where the fixture writes the
//! credential opencode would write. That keeps the private-store lift, the
//! commit lock, the login lock and the session map all in the test.
//!
//! One live test at the end runs a real `github-copilot` authorize. Finishing
//! it needs a human at a browser, so it asserts the device URL and cancels.

use std::collections::HashMap;
use std::net::SocketAddr;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::extract::{Path as AxumPath, State};
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::routing::{get, post};
use axum::{Json, Router};
use serde_json::{json, Map, Value};
use unc_runtime::adapter::opencode_auth_store::{self as store, StoreLock};
use unc_runtime::adapter::{AdapterCatalog, AdapterInfo, OpencodeAuthState};
use unc_runtime::safe_remove::PinnedRoot;
use unc_runtime::types::OpencodeAuthOp;

#[path = "support/test_spawn.rs"]
mod test_spawn;

const PROVIDER: &str = "github-copilot";
const OTHER: &str = "openai";
const DEVICE_URL: &str = "https://github.com/login/device";

/// What the fixture's `auto` callback does when the helper posts to it.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Callback {
    /// Write the credential and answer 200, like an approved device flow.
    Succeed,
    /// Answer 500, like a provider that refused.
    Fail,
    /// Never answer, like a device flow the user abandons.
    Hang,
    /// Answer 200 and write NOTHING. opencode does this when the provider
    /// hook returns a success arm carrying neither `key` nor `refresh`: the
    /// route only raises `ProviderAuthOauthCallbackFailed` (HTTP 400) for a
    /// non-success arm, so an empty success is a 2xx with no credential.
    SucceedWithoutWriting,
    /// Write the credential, then keep the request open until
    /// `release_callback` fires. Puts a `List` inside the window between
    /// opencode's write and unc's capture.
    WriteThenPause,
}

struct FixtureState {
    /// `"auto"` or `"code"`, the `method` field of an `Authorization`.
    mode: Mutex<&'static str>,
    /// The URL authorize hands back. Overridden to a loopback redirect in one
    /// test.
    url: Mutex<String>,
    callback: Mutex<Callback>,
    /// The only code `mode:"code"` accepts.
    code: Mutex<String>,
    /// How long the code callback sits on the request before it writes. Puts
    /// the session deadline INSIDE the provider round trip.
    code_delay: Mutex<Duration>,
    /// Where the running fake helper was told to keep its data, so the fixture
    /// can write exactly where opencode would.
    handoff: PathBuf,
    authorize_calls: Mutex<usize>,
    callback_calls: Mutex<usize>,
    /// Report `OTHER` as connected without a store entry, the way opencode
    /// reports a provider whose api-key variable is set in the environment.
    env_connected: Mutex<bool>,
    /// Report nothing as connected, whatever the store holds — a server that
    /// is reading some other file than the one unc just wrote.
    blind: Mutex<bool>,
    /// Ends a `WriteThenPause` callback.
    release_callback: tokio::sync::Notify,
}

impl FixtureState {
    /// The private `auth.json` of the helper that is currently running.
    fn private_auth(&self) -> PathBuf {
        let raw =
            std::fs::read_to_string(&self.handoff).expect("the fake helper wrote its handoff");
        PathBuf::from(raw.trim()).join("opencode").join("auth.json")
    }

    fn read_private(&self) -> Map<String, Value> {
        let path = self.private_auth();
        let raw = std::fs::read_to_string(path).unwrap_or_else(|_| "{}".into());
        serde_json::from_str::<Value>(&raw)
            .ok()
            .and_then(|v| v.as_object().cloned())
            .unwrap_or_default()
    }

    /// Write the credential into the private store, as opencode's `auth.set`
    /// would.
    fn store_credential(&self, provider: &str) {
        let path = self.private_auth();
        let mut store = self.read_private();
        store.insert(
            provider.to_string(),
            json!({
                "type": "oauth",
                "refresh": "fixture-refresh-token",
                "access": "fixture-access-token",
                "expires": 0,
            }),
        );
        std::fs::write(
            &path,
            serde_json::to_vec(&Value::Object(store)).expect("serialize"),
        )
        .expect("write the private store");
    }
}

/// `GET /provider`. `connected` is derived from the store the helper is
/// actually reading, which is what makes the post-write verification
/// meaningful.
async fn provider(State(state): State<Arc<FixtureState>>) -> impl IntoResponse {
    let mut connected: Vec<String> = if *state.blind.lock().expect("blind") {
        Vec::new()
    } else {
        state.read_private().keys().cloned().collect()
    };
    if *state.env_connected.lock().expect("env_connected") && !connected.iter().any(|p| p == OTHER)
    {
        connected.push(OTHER.to_string());
    }
    Json(json!({
        "all": [
            {
                "id": PROVIDER,
                "name": "GitHub Copilot",
                "env": [],
                "models": {"gpt-5": {"limit": {"context": 128000, "output": 16000}}},
            },
            {
                "id": OTHER,
                "name": "OpenAI",
                "env": ["OPENAI_API_KEY"],
                "models": {"gpt-5.5": {"limit": {"context": 400000}}},
            },
        ],
        "connected": connected,
    }))
}

/// `GET /provider/auth`. Copilot declares one oauth method; openai declares
/// the browser method that binds a loopback port plus an api-key fallback,
/// which is the pair the loopback refusal has to choose between.
async fn provider_auth() -> impl IntoResponse {
    Json(json!({
        PROVIDER: [{"type": "oauth", "label": "GitHub (device code)", "prompts": []}],
        OTHER: [
            {"type": "oauth", "label": "ChatGPT Pro/Plus (browser)", "prompts": []},
            {"type": "api", "label": "API key", "prompts": []},
        ],
    }))
}

async fn authorize(
    State(state): State<Arc<FixtureState>>,
    AxumPath(_provider): AxumPath<String>,
    Json(_body): Json<Value>,
) -> impl IntoResponse {
    *state.authorize_calls.lock().expect("authorize counter") += 1;
    let mode = *state.mode.lock().expect("mode");
    let url = state.url.lock().expect("url").clone();
    Json(json!({
        "url": url,
        "method": mode,
        "instructions": "Enter code: TEST-1234",
    }))
}

async fn callback(
    State(state): State<Arc<FixtureState>>,
    AxumPath(provider): AxumPath<String>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    *state.callback_calls.lock().expect("callback counter") += 1;
    if let Some(code) = body.get("code").and_then(Value::as_str) {
        if code != state.code.lock().expect("code").as_str() {
            return (StatusCode::BAD_REQUEST, Json(json!({"type": "failed"}))).into_response();
        }
        // Copied out before the await, or this handler's future is not Send.
        let delay = *state.code_delay.lock().expect("code delay");
        if !delay.is_zero() {
            tokio::time::sleep(delay).await;
        }
        state.store_credential(&provider);
        return Json(json!({"type": "success"})).into_response();
    }
    // Copied out before the await: a std MutexGuard held across it would make
    // this handler's future non-Send.
    let behaviour = *state.callback.lock().expect("callback mode");
    match behaviour {
        Callback::Succeed => {
            state.store_credential(&provider);
            Json(json!({"type": "success"})).into_response()
        }
        Callback::Fail => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({"type": "failed"})),
        )
            .into_response(),
        Callback::SucceedWithoutWriting => Json(json!({"type": "success"})).into_response(),
        Callback::WriteThenPause => {
            state.store_credential(&provider);
            state.release_callback.notified().await;
            Json(json!({"type": "success"})).into_response()
        }
        Callback::Hang => {
            // Longer than any test's session cap, so the cap is what trips.
            tokio::time::sleep(Duration::from_secs(3600)).await;
            Json(json!({"type": "success"})).into_response()
        }
    }
}

/// Everything one test needs: the fixture server, a fake `opencode` pointing
/// at it, an isolated credential store and a state object to drive it with.
struct Harness {
    _dir: tempfile::TempDir,
    state: Arc<FixtureState>,
    env: unc_runtime::kbs::SecretMap,
    auth_path: PathBuf,
    auth: Arc<OpencodeAuthState>,
    catalog: Arc<AdapterCatalog>,
}

impl Harness {
    async fn new() -> Self {
        Self::with_session_timeout(Duration::from_secs(600)).await
    }

    async fn with_session_timeout(session_timeout: Duration) -> Self {
        let dir = tempfile::tempdir().expect("temp dir");
        let root = dir.path().to_path_buf();
        let bin = root.join("bin");
        std::fs::create_dir_all(&bin).expect("create fake bin");
        let handoff = root.join("handoff");

        let state = Arc::new(FixtureState {
            mode: Mutex::new("auto"),
            url: Mutex::new(DEVICE_URL.to_string()),
            callback: Mutex::new(Callback::Succeed),
            code: Mutex::new("TEST-1234".to_string()),
            code_delay: Mutex::new(Duration::ZERO),
            handoff: handoff.clone(),
            authorize_calls: Mutex::new(0),
            callback_calls: Mutex::new(0),
            env_connected: Mutex::new(false),
            blind: Mutex::new(false),
            release_callback: tokio::sync::Notify::new(),
        });

        let app = Router::new()
            .route("/provider", get(provider))
            .route("/provider/auth", get(provider_auth))
            .route("/provider/{provider}/oauth/authorize", post(authorize))
            .route("/provider/{provider}/oauth/callback", post(callback))
            .with_state(Arc::clone(&state));
        let listener = tokio::net::TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], 0)))
            .await
            .expect("bind the fixture");
        let base = format!("http://{}", listener.local_addr().expect("fixture addr"));
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        // The helper spawns `opencode serve` and waits for its listen line.
        // This one reports the fixture's address and hands back the private
        // data home it was given, then stays alive to be killed by the
        // helper's process-group teardown.
        let script = format!(
            "#!/bin/sh\n[ \"${{1:-}}\" = \"--probe\" ] && exit 0\nprintf '%s\\n' \"$XDG_DATA_HOME\" > {handoff}\n\
             echo 'opencode server listening on {base}'\nexec sleep 3600\n",
            handoff = handoff.display(),
        );
        let fake = bin.join("opencode");
        std::fs::write(&fake, script).expect("write the fake opencode");
        std::fs::set_permissions(&fake, std::fs::Permissions::from_mode(0o755))
            .expect("make it executable");
        // Clear inherited write fds before the runtime spawns this fixture.
        let mut probe = std::process::Command::new(&fake);
        probe.arg("--probe");
        assert!(test_spawn::spawn_fresh_executable(&mut probe)
            .expect("spawn the fake opencode binary")
            .wait()
            .unwrap()
            .success());

        let data_home = root.join("data");
        let env: unc_runtime::kbs::SecretMap = HashMap::from([
            (
                "XDG_DATA_HOME".to_string(),
                data_home.display().to_string().into(),
            ),
            (
                "PATH".to_string(),
                format!("{}:/usr/bin:/bin", bin.display()).into(),
            ),
        ]);
        let auth_path = data_home.join("opencode").join("auth.json");

        let empty_proc = root.join("proc");
        std::fs::create_dir_all(&empty_proc).expect("create the empty proc root");
        let pinned = PinnedRoot::admit(&root.join("helper-root"), true).expect("pin helper root");
        let auth = OpencodeAuthState::with_timeouts(
            Some(pinned),
            session_timeout,
            // The callback client's own cap. Long enough that the session cap
            // is always the thing that trips.
            Duration::from_secs(600),
            // An empty process table. The host's real `/proc` may hold an
            // opencode this test does not own, and one with a closed
            // environment fails every guarded commit.
            empty_proc,
        );
        let catalog = Arc::new(AdapterCatalog::new(vec![AdapterInfo {
            id: "opencode".into(),
            name: "OpenCode".into(),
            models: Vec::new(),
        }]));

        Self {
            _dir: dir,
            state,
            env,
            auth_path,
            auth,
            catalog,
        }
    }

    async fn run(&self, op: OpencodeAuthOp) -> Value {
        self.auth
            .handle(&op, &self.env, &self.catalog)
            .await
            .unwrap_or_else(|e| panic!("op failed: {e}"))
    }

    /// Ops whose refusal is an error rather than a result.
    async fn try_run(&self, op: OpencodeAuthOp) -> Result<Value, String> {
        self.auth
            .handle(&op, &self.env, &self.catalog)
            .await
            .map_err(|e| e.to_string())
    }

    async fn begin(&self, provider: &str) -> Value {
        self.run(OpencodeAuthOp::BeginOauth {
            provider: provider.into(),
            method: 0,
            inputs: HashMap::new(),
        })
        .await
    }

    async fn poll(&self, provider: &str) -> Value {
        self.run(OpencodeAuthOp::PollOauth {
            provider: provider.into(),
        })
        .await
    }

    /// Plant a writer record that no scan can judge dead, which is what makes
    /// the next commit report `blockedByOauthRefresh`.
    fn block_commits(&self) -> PathBuf {
        let dir = store::writers_dir(&self.auth_path).expect("writers dir");
        std::fs::create_dir_all(&dir).expect("create the writers dir");
        let path = dir.join("01RUNTIME-agent-0-00000000-0000-0000-0000-000000000001.json");
        std::fs::write(
            &path,
            json!({
                "runtimeId": "01RUNTIME",
                "agentId": "agent",
                "executionGeneration": 0,
                "spawnIncarnationId": "00000000-0000-0000-0000-000000000001",
            })
            .to_string(),
        )
        .expect("write the writer record");
        path
    }

    /// A blocking writer plus the oauth entry that arms the guard at all.
    fn block_commits_with_oauth(&self, auth_path: &Path) -> PathBuf {
        let mut store = self.store();
        store.insert(
            OTHER.to_string(),
            json!({"type": "oauth", "refresh": "pre-existing"}),
        );
        std::fs::write(
            auth_path,
            serde_json::to_vec(&Value::Object(store)).unwrap(),
        )
        .expect("seed the store");
        self.block_commits()
    }

    fn store(&self) -> Map<String, Value> {
        let raw = std::fs::read_to_string(&self.auth_path).unwrap_or_else(|_| "{}".into());
        serde_json::from_str::<Value>(&raw)
            .ok()
            .and_then(|v| v.as_object().cloned())
            .unwrap_or_default()
    }
}

fn status(value: &Value) -> &str {
    value.get("status").and_then(Value::as_str).unwrap_or("")
}

fn reason(value: &Value) -> &str {
    value.get("reason").and_then(Value::as_str).unwrap_or("")
}

/// Poll until the session leaves `pending`, or give up. The background
/// callback completes on its own schedule.
async fn poll_until_settled(h: &Harness, provider: &str) -> Value {
    for _ in 0..200 {
        let result = h.poll(provider).await;
        if status(&result) != "pending" {
            return result;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("session never left pending");
}

#[tokio::test]
async fn an_auto_login_merges_the_credential_and_refreshes_the_models() {
    let h = Harness::new().await;
    let begin = h.begin(PROVIDER).await;
    assert_eq!(status(&begin), "ok", "{begin}");
    assert_eq!(begin.get("mode").and_then(Value::as_str), Some("auto"));
    assert_eq!(begin.get("url").and_then(Value::as_str), Some(DEVICE_URL));
    assert!(
        h.store().get(PROVIDER).is_none(),
        "nothing is written before the callback resolves"
    );

    let done = poll_until_settled(&h, PROVIDER).await;
    assert_eq!(status(&done), "ok", "{done}");
    assert_eq!(
        done.get("credentialType").and_then(Value::as_str),
        Some("oauth")
    );
    let entry = h.store();
    assert_eq!(
        entry[PROVIDER].get("refresh").and_then(Value::as_str),
        Some("fixture-refresh-token"),
        "the credential must be lifted out of the helper's private store"
    );
    assert_eq!(
        h.catalog.context_length("opencode", "github-copilot/gpt-5"),
        Some(128_000),
        "a completed login must reach the shared catalog"
    );

    // The session is gone, so the next login is free to start.
    let again = h.begin(PROVIDER).await;
    assert_eq!(status(&again), "ok", "{again}");
}

#[tokio::test]
async fn an_abandoned_auto_login_expires_and_reports_the_reason() {
    let h = Harness::with_session_timeout(Duration::from_millis(300)).await;
    *h.state.callback.lock().unwrap() = Callback::Hang;
    assert_eq!(status(&h.begin(PROVIDER).await), "ok");
    assert_eq!(status(&h.poll(PROVIDER).await), "pending");

    tokio::time::sleep(Duration::from_millis(400)).await;
    let failed = h.poll(PROVIDER).await;
    assert_eq!(status(&failed), "failed", "{failed}");
    assert_eq!(reason(&failed), "timed_out");
    assert!(h.store().get(PROVIDER).is_none(), "nothing may be written");

    // The expired session no longer holds the login lock.
    assert_eq!(status(&h.begin(PROVIDER).await), "ok");
}

#[tokio::test]
async fn a_refused_callback_fails_the_session_and_writes_nothing() {
    let h = Harness::new().await;
    *h.state.callback.lock().unwrap() = Callback::Fail;
    assert_eq!(status(&h.begin(PROVIDER).await), "ok");
    let failed = poll_until_settled(&h, PROVIDER).await;
    assert_eq!(status(&failed), "failed", "{failed}");
    assert_eq!(reason(&failed), "callback_failed");
    assert!(h.store().get(PROVIDER).is_none());
}

#[tokio::test]
async fn a_code_login_accepts_the_right_code_and_rejects_a_wrong_one() {
    let h = Harness::new().await;
    *h.state.mode.lock().unwrap() = "code";
    let begin = h.begin(PROVIDER).await;
    assert_eq!(begin.get("mode").and_then(Value::as_str), Some("code"));

    let wrong = h
        .run(OpencodeAuthOp::SubmitCode {
            provider: PROVIDER.into(),
            code: "NOPE-0000".into(),
        })
        .await;
    assert_eq!(status(&wrong), "failed", "{wrong}");
    assert_eq!(reason(&wrong), "code_rejected");
    assert!(
        h.store().get(PROVIDER).is_none(),
        "a rejected code must write nothing"
    );

    // The session survives a wrong code, so the user can try again.
    let right = h
        .run(OpencodeAuthOp::SubmitCode {
            provider: PROVIDER.into(),
            code: "TEST-1234".into(),
        })
        .await;
    assert_eq!(status(&right), "ok", "{right}");
    assert!(h.store().contains_key(PROVIDER));
}

#[tokio::test]
async fn one_login_at_a_time_and_cancellation_releases_it() {
    let h = Harness::new().await;
    *h.state.mode.lock().unwrap() = "code";
    assert_eq!(status(&h.begin(PROVIDER).await), "ok");

    // Same provider and a different one are both refused: the completion
    // merges the whole map either way.
    for provider in [PROVIDER, OTHER] {
        let blocked = h.begin(provider).await;
        assert_eq!(status(&blocked), "blockedByLogin", "{blocked}");
        assert_eq!(
            blocked
                .get("holder")
                .and_then(|h| h.get("provider"))
                .and_then(Value::as_str),
            Some(PROVIDER),
            "the refusal must name what is holding the login"
        );
    }

    // A credential write during a login would be reversed by its final merge.
    let key = h
        .run(OpencodeAuthOp::SetApiKey {
            provider: OTHER.into(),
            key: "sk-would-be-lost".into(),
            metadata: HashMap::new(),
        })
        .await;
    assert_eq!(status(&key), "blockedByLogin", "{key}");
    let out = h
        .run(OpencodeAuthOp::Logout {
            provider: OTHER.into(),
        })
        .await;
    assert_eq!(status(&out), "blockedByLogin", "{out}");
    assert!(h.store().is_empty(), "no refused op may have written");

    let cancelled = h
        .run(OpencodeAuthOp::CancelOauth {
            provider: PROVIDER.into(),
        })
        .await;
    assert_eq!(status(&cancelled), "ok");
    assert_eq!(
        status(&h.begin(OTHER).await),
        "ok",
        "cancelling must release the login"
    );
}

#[tokio::test]
async fn a_pending_session_dies_when_the_runtime_environment_changes() {
    let mut h = Harness::new().await;
    *h.state.mode.lock().unwrap() = "code";
    assert_eq!(status(&h.begin(PROVIDER).await), "ok");

    // A new env fingerprint replaces the helper, and the PKCE verifier of the
    // in-flight session went with the process that held it.
    h.env.insert("SOMETHING_NEW".to_string(), "1".into());
    let _ = h.run(OpencodeAuthOp::List).await;

    let failed = h.poll(PROVIDER).await;
    assert_eq!(status(&failed), "failed", "{failed}");
    assert_eq!(reason(&failed), "env_changed");
    assert!(h.store().get(PROVIDER).is_none());
}

#[tokio::test]
async fn a_loopback_redirect_is_refused_and_leaves_no_session() {
    let h = Harness::new().await;
    *h.state.url.lock().unwrap() =
        "https://auth.openai.com/authorize?redirect_uri=http%3A%2F%2F127.0.0.1%3A1455%2Fcallback"
            .to_string();

    let refused = h.begin(OTHER).await;
    assert_eq!(status(&refused), "loopbackUnsupported", "{refused}");
    assert_eq!(
        refused
            .get("headlessMethod")
            .and_then(|m| m.get("label"))
            .and_then(Value::as_str),
        Some("API key"),
        "the refusal must name the method that works without a local browser"
    );

    // No session was kept, so nothing is blocked and nothing to poll.
    assert!(h
        .try_run(OpencodeAuthOp::PollOauth {
            provider: OTHER.into()
        })
        .await
        .is_err());
    *h.state.url.lock().unwrap() = DEVICE_URL.to_string();
    assert_eq!(status(&h.begin(PROVIDER).await), "ok");
}

#[tokio::test]
async fn a_late_callback_writes_into_the_private_store_and_cannot_touch_the_real_one() {
    let h = Harness::new().await;
    *h.state.mode.lock().unwrap() = "code";
    assert_eq!(status(&h.begin(PROVIDER).await), "ok");
    let private = h.state.private_auth();
    assert_eq!(
        std::fs::metadata(&private)
            .expect("private store")
            .permissions()
            .mode()
            & 0o777,
        0o600,
        "the private copy holds real credentials and must stay owner-only"
    );

    // Cancel, then let the abandoned server-side flow finish. opencode writes
    // where it always writes: its own store.
    assert_eq!(
        status(
            &h.run(OpencodeAuthOp::CancelOauth {
                provider: PROVIDER.into()
            })
            .await
        ),
        "ok"
    );
    h.state.store_credential(PROVIDER);
    assert!(
        h.store().get(PROVIDER).is_none(),
        "a cancelled login must not reach the real store"
    );

    // And a following api-key write is unaffected by the leftover.
    let key = h
        .run(OpencodeAuthOp::SetApiKey {
            provider: OTHER.into(),
            key: "sk-fixture".into(),
            metadata: HashMap::new(),
        })
        .await;
    assert_eq!(status(&key), "ok", "{key}");
    let store = h.store();
    assert_eq!(store.keys().collect::<Vec<_>>(), vec![OTHER]);
}

#[tokio::test]
async fn authorize_is_never_called_when_the_login_is_already_taken() {
    let h = Harness::new().await;
    *h.state.mode.lock().unwrap() = "code";
    assert_eq!(status(&h.begin(PROVIDER).await), "ok");
    assert_eq!(*h.state.authorize_calls.lock().unwrap(), 1);
    assert_eq!(status(&h.begin(OTHER).await), "blockedByLogin");
    assert_eq!(
        *h.state.authorize_calls.lock().unwrap(),
        1,
        "a refused login must not start a flow at the provider"
    );
}

// ------------------------------------------------------------------ live

fn live_enabled() -> bool {
    std::env::var("OPENCODE_LIVE").ok().as_deref() == Some("1")
}

/// The fixture cannot prove opencode's real authorize route answers the shape
/// this code reads. This runs it for real, against GitHub's device flow.
#[tokio::test]
#[ignore = "needs a real opencode install and network access"]
async fn a_real_copilot_authorize_returns_a_device_url() {
    if !live_enabled() {
        eprintln!("skip: OPENCODE_LIVE!=1");
        return;
    }
    let dir = tempfile::tempdir().expect("temp dir");
    let data_home = dir.path().join("data");
    let env: unc_runtime::kbs::SecretMap = HashMap::from([(
        "XDG_DATA_HOME".to_string(),
        data_home.display().to_string().into(),
    )]);
    let pinned =
        PinnedRoot::admit(&dir.path().join("helper-root"), true).expect("pin the helper root");
    let auth = OpencodeAuthState::new(Some(pinned));
    let catalog = Arc::new(AdapterCatalog::new(vec![AdapterInfo {
        id: "opencode".into(),
        name: "OpenCode".into(),
        models: Vec::new(),
    }]));

    let list = auth
        .handle(&OpencodeAuthOp::List, &env, &catalog)
        .await
        .expect("list providers");
    let method = list
        .get("providers")
        .and_then(Value::as_array)
        .expect("providers")
        .iter()
        .find(|row| row.get("id").and_then(Value::as_str) == Some(PROVIDER))
        .and_then(|row| row.get("methods"))
        .and_then(Value::as_array)
        .and_then(|methods| {
            methods
                .iter()
                .position(|m| m.get("type").and_then(Value::as_str) == Some("oauth"))
        })
        .expect("copilot declares an oauth method");

    let begin = auth
        .handle(
            &OpencodeAuthOp::BeginOauth {
                provider: PROVIDER.into(),
                method,
                inputs: HashMap::new(),
            },
            &env,
            &catalog,
        )
        .await
        .expect("begin the copilot device flow");
    assert_eq!(status(&begin), "ok", "{begin}");
    let url = begin.get("url").and_then(Value::as_str).unwrap_or_default();
    assert!(
        url.contains("github.com/login"),
        "unexpected authorize URL: {url}"
    );
    assert!(
        begin
            .get("instructions")
            .and_then(Value::as_str)
            .is_some_and(|text| !text.is_empty()),
        "the device flow must carry a user code: {begin}"
    );

    // Completing it needs a human, so stop here rather than leaving a session
    // holding the login lock.
    auth.handle(
        &OpencodeAuthOp::CancelOauth {
            provider: PROVIDER.into(),
        },
        &env,
        &catalog,
    )
    .await
    .expect("cancel the device flow");
    auth.shutdown().await;
}

#[tokio::test]
async fn a_provider_connected_by_an_environment_variable_offers_no_logout_and_leaks_no_value() {
    let mut h = Harness::new().await;
    h.env.insert(
        "OPENAI_API_KEY".to_string(),
        "sk-lives-only-in-the-environment".into(),
    );
    *h.state.env_connected.lock().unwrap() = true;

    let list = h.run(OpencodeAuthOp::List).await;
    let row = list
        .get("providers")
        .and_then(Value::as_array)
        .expect("providers")
        .iter()
        .find(|row| row.get("id").and_then(Value::as_str) == Some(OTHER))
        .expect("the env-connected provider")
        .clone();

    assert_eq!(row.get("connected").and_then(Value::as_bool), Some(true));
    assert_eq!(row.get("source").and_then(Value::as_str), Some("env"));
    assert_eq!(row.get("credentialType"), Some(&Value::Null));
    assert_eq!(
        row.get("envVars").and_then(Value::as_array),
        Some(&vec![json!("OPENAI_API_KEY")]),
        "the view needs the variable's NAME to point the user at the Env editor"
    );
    assert!(
        !list
            .to_string()
            .contains("sk-lives-only-in-the-environment"),
        "a variable's value is the credential and must never cross the wire"
    );

    // And a logout has nothing to remove, so it is refused rather than
    // reporting a success that changes nothing.
    let out = h
        .try_run(OpencodeAuthOp::Logout {
            provider: OTHER.into(),
        })
        .await;
    assert!(out.is_err(), "{out:?}");
}

#[tokio::test]
async fn a_provider_with_both_a_file_entry_and_a_variable_is_labelled_both() {
    let mut h = Harness::new().await;
    h.env.insert("OPENAI_API_KEY".to_string(), "sk-env".into());
    *h.state.env_connected.lock().unwrap() = true;
    assert_eq!(
        status(
            &h.run(OpencodeAuthOp::SetApiKey {
                provider: OTHER.into(),
                key: "sk-file".into(),
                metadata: HashMap::new(),
            })
            .await
        ),
        "ok"
    );

    let list = h.run(OpencodeAuthOp::List).await;
    let row = list
        .get("providers")
        .and_then(Value::as_array)
        .expect("providers")
        .iter()
        .find(|row| row.get("id").and_then(Value::as_str) == Some(OTHER))
        .expect("the provider")
        .clone();
    assert_eq!(row.get("source").and_then(Value::as_str), Some("both"));
    assert_eq!(
        row.get("credentialType").and_then(Value::as_str),
        Some("api"),
        "the file entry is what a logout would remove, so its type is reported"
    );
}

#[tokio::test]
async fn a_write_that_does_not_reach_the_running_server_fails_instead_of_reporting_success() {
    // The one direction a lost write IS detectable in: `GET /provider` reports
    // `connected` from the store it just read, so a provider missing from it
    // means the credential did not take. Reporting success here would send the
    // user back to an agent that still cannot authenticate.
    let h = Harness::new().await;
    *h.state.blind.lock().unwrap() = true;

    let refused = h
        .try_run(OpencodeAuthOp::SetApiKey {
            provider: OTHER.into(),
            key: "sk-fixture".into(),
            metadata: HashMap::new(),
        })
        .await;
    let Err(message) = refused else {
        panic!("expected a refusal, got {refused:?}");
    };
    assert!(
        message.contains("does not report the provider as connected"),
        "unexpected message: {message}"
    );
    assert!(
        !message.contains("sk-fixture"),
        "a failure message must not quote the credential: {message}"
    );

    // The entry is on disk: the write happened, and the next List will show
    // it. What failed is the claim that opencode can use it.
    assert!(h.store().contains_key(OTHER));
}

/// The credential lives in the session, not in the helper's private store.
///
/// Two things proved together, because the same window produces both. A
/// `List` re-seeds the helper's private store from the real one, which the
/// view does on window focus — exactly when a user comes back from the
/// provider's tab. And a blocked commit has to keep the session, or the user
/// who stops the agent it named has nothing left to finish.
#[tokio::test]
async fn a_blocked_completion_survives_a_list_that_wipes_the_private_store() {
    let h = Harness::new().await;
    // An existing oauth entry is what arms the writer guard at all.
    std::fs::create_dir_all(h.auth_path.parent().unwrap()).unwrap();
    std::fs::write(
        &h.auth_path,
        json!({OTHER: {"type": "oauth", "refresh": "pre-existing"}}).to_string(),
    )
    .unwrap();
    *h.state.mode.lock().unwrap() = "code";
    // The guard also runs up front, so the agent has to start DURING the
    // login: the user opened the browser, then a task began a turn.
    assert_eq!(status(&h.begin(PROVIDER).await), "ok");
    let writer = h.block_commits();
    let blocked = h
        .run(OpencodeAuthOp::SubmitCode {
            provider: PROVIDER.into(),
            code: "TEST-1234".into(),
        })
        .await;
    assert_eq!(status(&blocked), "blockedByOauthRefresh", "{blocked}");
    assert!(
        h.store().get(PROVIDER).is_none(),
        "a blocked commit writes nothing"
    );

    // The user goes back to the settings view, which lists providers, and the
    // helper re-seeds its private store from the real one. The credential
    // opencode wrote is gone from disk from here on.
    let _ = h.run(OpencodeAuthOp::List).await;
    assert!(
        !h.state.read_private().contains_key(PROVIDER),
        "the list must have re-seeded the private store, or this proves nothing"
    );

    // They stop the agent the notice named, then poll again.
    std::fs::remove_file(&writer).unwrap();
    let done = h.poll(PROVIDER).await;
    assert_eq!(status(&done), "ok", "{done}");
    assert_eq!(
        h.store().get(PROVIDER).and_then(|e| e.get("refresh")),
        Some(&json!("fixture-refresh-token")),
        "the retry must commit the credential the session captured"
    );
}

/// A code submitted after the helper was replaced reports the replacement.
///
/// `submit_code` posts to whatever helper `ensure` returns, and a replacement
/// has none of this session's PKCE state. Calling the code rejected would send
/// the user for another one that cannot work either, and would hold the login
/// lock for the full session timeout.
#[tokio::test]
async fn a_code_submitted_to_a_replaced_helper_reports_the_environment_change() {
    let mut h = Harness::new().await;
    *h.state.mode.lock().unwrap() = "code";
    assert_eq!(status(&h.begin(PROVIDER).await), "ok");

    h.env.insert("SOMETHING_NEW".to_string(), "1".into());
    let failed = h
        .run(OpencodeAuthOp::SubmitCode {
            provider: PROVIDER.into(),
            code: "TEST-1234".into(),
        })
        .await;
    assert_eq!(status(&failed), "failed", "{failed}");
    assert_eq!(reason(&failed), "env_changed");
    assert!(h.store().get(PROVIDER).is_none());
    // The login lock went with the session, so the next one can start.
    assert_eq!(
        status(&h.begin(OTHER).await),
        "ok",
        "a dead session must not hold the login lock"
    );
}

/// A 2xx callback that wrote nothing must not pass off the credential the
/// provider already had as a fresh login.
#[tokio::test]
async fn a_callback_that_writes_nothing_fails_instead_of_reusing_the_old_credential() {
    let h = Harness::new().await;
    // A provider being RECONNECTED: an entry is already in the real store, so
    // the helper seeds its private copy with it.
    std::fs::create_dir_all(h.auth_path.parent().unwrap()).unwrap();
    std::fs::write(
        &h.auth_path,
        json!({PROVIDER: {"type": "oauth", "refresh": "the-old-token"}}).to_string(),
    )
    .unwrap();

    *h.state.callback.lock().unwrap() = Callback::SucceedWithoutWriting;
    assert_eq!(status(&h.begin(PROVIDER).await), "ok");
    let settled = poll_until_settled(&h, PROVIDER).await;
    assert_eq!(status(&settled), "failed", "{settled}");
    assert_eq!(reason(&settled), "callback_failed");
    assert_eq!(
        h.store().get(PROVIDER).and_then(|e| e.get("refresh")),
        Some(&json!("the-old-token")),
        "the old credential stays as it was; nothing re-committed it"
    );
}

/// An abandoned login stops blocking other writers on its own.
///
/// Nothing polls here, which is the whole point: a user who closed the tab
/// issues no further command, and `PollOauth` is the only other thing that
/// notices the deadline.
#[tokio::test]
async fn an_abandoned_login_releases_the_cross_process_lock_without_another_command() {
    let h = Harness::with_session_timeout(Duration::from_millis(300)).await;
    *h.state.mode.lock().unwrap() = "code";
    assert_eq!(status(&h.begin(PROVIDER).await), "ok");
    assert!(
        StoreLock::try_acquire(&h.auth_path, store::LOGIN_LOCK_NAME)
            .unwrap()
            .is_none(),
        "a live login holds the lock"
    );

    tokio::time::sleep(Duration::from_millis(900)).await;

    // The flock itself, which is what another runtime process would contend
    // on — an in-memory session check cannot answer for that process.
    let taken = StoreLock::try_acquire(&h.auth_path, store::LOGIN_LOCK_NAME).unwrap();
    assert!(taken.is_some(), "the expiry must release the login lock");
    drop(taken);

    let stored = h
        .run(OpencodeAuthOp::SetApiKey {
            provider: OTHER.into(),
            key: "sk-after-the-deadline".into(),
            metadata: HashMap::new(),
        })
        .await;
    assert_eq!(status(&stored), "ok", "{stored}");
}

/// A captured credential is not something the next `BeginOauth` may discard.
#[tokio::test]
async fn a_second_login_cannot_silently_drop_a_credential_pending_commit() {
    let h = Harness::new().await;
    std::fs::create_dir_all(h.auth_path.parent().unwrap()).unwrap();
    std::fs::write(
        &h.auth_path,
        json!({OTHER: {"type": "oauth", "refresh": "pre-existing"}}).to_string(),
    )
    .unwrap();

    *h.state.mode.lock().unwrap() = "code";
    assert_eq!(status(&h.begin(PROVIDER).await), "ok");
    let writer = h.block_commits();
    let blocked = h
        .run(OpencodeAuthOp::SubmitCode {
            provider: PROVIDER.into(),
            code: "TEST-1234".into(),
        })
        .await;
    assert_eq!(status(&blocked), "blockedByOauthRefresh", "{blocked}");

    // The user goes back and starts the same login again. Told no, rather
    // than silently handed a new flow while the earned credential evaporates.
    let refused = h.begin(PROVIDER).await;
    assert_eq!(status(&refused), "blockedByLogin", "{refused}");
    assert_eq!(
        refused.get("holder").and_then(|h| h.get("provider")),
        Some(&json!(PROVIDER))
    );
    // The lock is still held THROUGH the pending commit, so no other process
    // can land a credential this session's merge would then reverse.
    assert!(StoreLock::try_acquire(&h.auth_path, store::LOGIN_LOCK_NAME)
        .unwrap()
        .is_none());

    std::fs::remove_file(&writer).unwrap();
    let done = h.poll(PROVIDER).await;
    assert_eq!(status(&done), "ok", "{done}");
    assert_eq!(
        h.store().get(PROVIDER).and_then(|e| e.get("refresh")),
        Some(&json!("fixture-refresh-token"))
    );
    // Committed, so the session is gone and the lock with it.
    assert!(StoreLock::try_acquire(&h.auth_path, store::LOGIN_LOCK_NAME)
        .unwrap()
        .is_some());
}

/// A `List` inside the callback's write window does not cost the user the
/// login.
///
/// The settings view refetches providers on window focus, which is exactly
/// when the user comes back from the provider's browser tab, so this lands in
/// the middle of an `auto` callback as a matter of course. Re-seeding the
/// helper's private store there renames the real store over the credential
/// opencode has just written into it.
#[tokio::test]
async fn a_list_during_the_callback_window_does_not_erase_the_credential() {
    let h = Harness::new().await;
    *h.state.callback.lock().unwrap() = Callback::WriteThenPause;
    assert_eq!(status(&h.begin(PROVIDER).await), "ok");

    // The credential is in the private store and the callback has not
    // returned yet, so nothing has captured it.
    let mut written = false;
    for _ in 0..200 {
        if h.state.read_private().contains_key(PROVIDER) {
            written = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert!(written, "the callback never wrote the credential");
    let _ = h.run(OpencodeAuthOp::List).await;
    assert!(
        h.state.read_private().contains_key(PROVIDER),
        "the re-seed must be suspended while a callback is writing"
    );
    h.state.release_callback.notify_one();

    let done = poll_until_settled(&h, PROVIDER).await;
    assert_eq!(status(&done), "ok", "{done}");
    assert_eq!(
        h.store().get(PROVIDER).and_then(|e| e.get("refresh")),
        Some(&json!("fixture-refresh-token"))
    );
}

/// A credential the deadline passed on must never land, even if a poll
/// arrives later.
///
/// The shape that makes this matter: runtime A captures a credential, its
/// session expires with nobody polling, runtime B wins a newer login for the
/// same provider, and only then does A poll. Releasing A's lock without
/// voiding its captured entry lets that late poll merge the stale credential
/// over B's, both writes having reported success.
#[tokio::test]
async fn a_late_poll_after_the_deadline_cannot_overwrite_a_newer_credential() {
    let h = Harness::with_session_timeout(Duration::from_millis(300)).await;
    *h.state.mode.lock().unwrap() = "code";
    assert_eq!(status(&h.begin(PROVIDER).await), "ok");
    // The blocker arrives DURING the login, which is also the only order the
    // guard allows: `BeginOauth` refuses up front when it is already there.
    let writer = h.block_commits_with_oauth(&h.auth_path);
    let blocked = h
        .run(OpencodeAuthOp::SubmitCode {
            provider: PROVIDER.into(),
            code: "TEST-1234".into(),
        })
        .await;
    assert_eq!(status(&blocked), "blockedByOauthRefresh", "{blocked}");

    // Nobody polls. The deadline passes.
    tokio::time::sleep(Duration::from_millis(900)).await;
    std::fs::remove_file(&writer).unwrap();

    // Another writer lands a newer credential for the same provider.
    let mut store = h.store();
    store.insert(
        PROVIDER.to_string(),
        json!({"type": "oauth", "refresh": "newer-token-from-another-runtime"}),
    );
    std::fs::write(
        &h.auth_path,
        serde_json::to_vec(&Value::Object(store)).unwrap(),
    )
    .unwrap();

    let late = h.poll(PROVIDER).await;
    assert_eq!(status(&late), "failed", "{late}");
    assert_eq!(reason(&late), "timed_out");
    assert_eq!(
        h.store().get(PROVIDER).and_then(|e| e.get("refresh")),
        Some(&json!("newer-token-from-another-runtime")),
        "an expired session must not reverse a write that came after it"
    );
}

/// A session that captured its credential is still a login the UI has to
/// reach, or a remounted form has no way to finish it and no way to let it go
/// while it holds the login lock.
#[tokio::test]
async fn list_reports_a_session_whose_credential_is_waiting_to_commit() {
    let h = Harness::new().await;
    std::fs::create_dir_all(h.auth_path.parent().unwrap()).unwrap();
    std::fs::write(
        &h.auth_path,
        json!({OTHER: {"type": "oauth", "refresh": "pre-existing"}}).to_string(),
    )
    .unwrap();

    *h.state.mode.lock().unwrap() = "code";
    assert_eq!(status(&h.begin(PROVIDER).await), "ok");
    let writer = h.block_commits();
    let blocked = h
        .run(OpencodeAuthOp::SubmitCode {
            provider: PROVIDER.into(),
            code: "TEST-1234".into(),
        })
        .await;
    assert_eq!(status(&blocked), "blockedByOauthRefresh", "{blocked}");

    // What a remounted panel reads.
    let listed = h.run(OpencodeAuthOp::List).await;
    let login = listed.get("login").expect("login field");
    assert_eq!(
        login.get("provider"),
        Some(&json!(PROVIDER)),
        "a captured session must still be reported: {listed}"
    );

    // And the controls it offers both work: a resubmitted code completes the
    // pending merge rather than spending the code again, and cancel releases
    // the lock.
    std::fs::remove_file(&writer).unwrap();
    let completed = h
        .run(OpencodeAuthOp::SubmitCode {
            provider: PROVIDER.into(),
            code: "TEST-1234".into(),
        })
        .await;
    assert_eq!(status(&completed), "ok", "{completed}");
    assert_eq!(
        *h.state.callback_calls.lock().unwrap(),
        1,
        "the code was posted once"
    );
    assert!(h
        .run(OpencodeAuthOp::List)
        .await
        .get("login")
        .unwrap()
        .is_null());
}

/// The completing call HOLDS the login lock while its merge is in flight.
///
/// Checking that the session holds one is not the same thing: the expiry
/// timer runs between the check and the commit, and another runtime then
/// writes this provider underneath the merge. Proven by stalling the commit
/// on its own flock and looking at the login lock while the merge waits.
#[tokio::test]
async fn the_merge_holds_the_login_lock_for_as_long_as_it_takes() {
    let h = Harness::new().await;
    *h.state.mode.lock().unwrap() = "code";
    assert_eq!(status(&h.begin(PROVIDER).await), "ok");
    let writer = h.block_commits_with_oauth(&h.auth_path);
    let blocked = h
        .run(OpencodeAuthOp::SubmitCode {
            provider: PROVIDER.into(),
            code: "TEST-1234".into(),
        })
        .await;
    assert_eq!(status(&blocked), "blockedByOauthRefresh", "{blocked}");
    std::fs::remove_file(&writer).unwrap();

    // Stall the commit the way a concurrent credential write would.
    let commit_lock = StoreLock::acquire(&h.auth_path, store::COMMIT_LOCK_NAME).unwrap();

    let auth = Arc::clone(&h.auth);
    let env = h.env.clone();
    let catalog = Arc::clone(&h.catalog);
    let merge = tokio::spawn(async move {
        auth.handle(
            &OpencodeAuthOp::PollOauth {
                provider: PROVIDER.into(),
            },
            &env,
            &catalog,
        )
        .await
        .expect("poll")
    });

    // The merge is parked on the commit lock. The login lock must be gone for
    // exactly this stretch, or another process writes into the gap.
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(
        StoreLock::try_acquire(&h.auth_path, store::LOGIN_LOCK_NAME)
            .unwrap()
            .is_none(),
        "the completing call must hold the login lock across its commit"
    );

    drop(commit_lock);
    let done = merge.await.unwrap();
    assert_eq!(status(&done), "ok", "{done}");
    assert!(
        StoreLock::try_acquire(&h.auth_path, store::LOGIN_LOCK_NAME)
            .unwrap()
            .is_some(),
        "and release it once the merge has landed"
    );
}

/// A merge parked on the commit lock while the deadline passes must leave the
/// login lock free.
///
/// The completing call owns that lock for the length of its commit, so the
/// expiry timer finds nothing to release and the session it voids keeps no
/// claim on it. Handing the lock back to that session afterwards would wedge
/// every later credential write: the timer is one-shot and has already run,
/// and `SetApiKey` never sweeps a finished session.
#[tokio::test]
async fn a_blocked_merge_that_crosses_the_deadline_frees_the_login_lock() {
    let h = Harness::with_session_timeout(Duration::from_millis(1000)).await;
    *h.state.mode.lock().unwrap() = "code";
    assert_eq!(status(&h.begin(PROVIDER).await), "ok");
    let writer = h.block_commits_with_oauth(&h.auth_path);
    let blocked = h
        .run(OpencodeAuthOp::SubmitCode {
            provider: PROVIDER.into(),
            code: "TEST-1234".into(),
        })
        .await;
    assert_eq!(status(&blocked), "blockedByOauthRefresh", "{blocked}");

    // The retry parks inside its merge, holding the session's login lock,
    // until well past the deadline. The writer record stays, so the merge is
    // blocked again when it finally gets the commit lock.
    let commit_lock = StoreLock::acquire(&h.auth_path, store::COMMIT_LOCK_NAME).unwrap();
    let auth = Arc::clone(&h.auth);
    let env = h.env.clone();
    let catalog = Arc::clone(&h.catalog);
    let parked = tokio::spawn(async move {
        auth.handle(
            &OpencodeAuthOp::PollOauth {
                provider: PROVIDER.into(),
            },
            &env,
            &catalog,
        )
        .await
        .expect("poll")
    });
    tokio::time::sleep(Duration::from_millis(1300)).await;
    drop(commit_lock);
    let crossed = parked.await.unwrap();
    assert_eq!(status(&crossed), "blockedByOauthRefresh", "{crossed}");

    let free = StoreLock::try_acquire(&h.auth_path, store::LOGIN_LOCK_NAME).unwrap();
    assert!(
        free.is_some(),
        "the expired session cannot be given the login lock back"
    );
    drop(free);
    std::fs::remove_file(&writer).unwrap();
    let other = h
        .run(OpencodeAuthOp::SetApiKey {
            provider: OTHER.into(),
            key: "sk-after-the-deadline".into(),
            metadata: HashMap::new(),
        })
        .await;
    assert_eq!(status(&other), "ok", "{other}");
}

/// A merge that ERRORS voids the session instead of keeping the credential
/// for a later poll.
///
/// The write did not happen and the lock is gone, so another runtime can win
/// the same provider in the meantime. Retrying the captured entry then
/// reverses that newer write, with both calls reporting success.
#[tokio::test]
async fn a_failed_merge_cannot_come_back_and_reverse_a_newer_credential() {
    let h = Harness::new().await;
    *h.state.mode.lock().unwrap() = "code";
    assert_eq!(status(&h.begin(PROVIDER).await), "ok");
    let writer = h.block_commits_with_oauth(&h.auth_path);
    let blocked = h
        .run(OpencodeAuthOp::SubmitCode {
            provider: PROVIDER.into(),
            code: "TEST-1234".into(),
        })
        .await;
    assert_eq!(status(&blocked), "blockedByOauthRefresh", "{blocked}");
    std::fs::remove_file(&writer).unwrap();

    // The retry gets into the transaction and fails there. A store the commit
    // cannot parse is the error that needs no special privileges to arrange,
    // so this reproduces under a root CI runner too.
    std::fs::write(&h.auth_path, b"{ this is not a store").unwrap();
    let failed = h
        .try_run(OpencodeAuthOp::PollOauth {
            provider: PROVIDER.into(),
        })
        .await;
    assert!(
        failed.is_err(),
        "the merge must report its error: {failed:?}"
    );

    // Another runtime logs the same provider in while this session sits on a
    // credential it could not write.
    std::fs::write(
        &h.auth_path,
        serde_json::to_vec(&json!({
            PROVIDER: {"type": "oauth", "refresh": "newer-from-another-runtime"},
        }))
        .unwrap(),
    )
    .unwrap();

    let after = h
        .try_run(OpencodeAuthOp::PollOauth {
            provider: PROVIDER.into(),
        })
        .await;
    assert!(
        after.is_err(),
        "the session is void, so there is nothing left to poll: {after:?}"
    );
    assert_eq!(
        h.store().get(PROVIDER).and_then(|e| e.get("refresh")),
        Some(&json!("newer-from-another-runtime")),
        "the stale captured entry must not land on top of it"
    );
}

/// A code that the provider accepts AFTER the deadline is not committed.
///
/// The expiry already voided the session and released its login lock, so
/// another runtime may have written this provider by now. The credential the
/// response carries has nowhere to go.
#[tokio::test]
async fn a_code_accepted_after_the_deadline_is_not_committed() {
    let h = Harness::with_session_timeout(Duration::from_millis(400)).await;
    *h.state.mode.lock().unwrap() = "code";
    *h.state.code_delay.lock().unwrap() = Duration::from_millis(900);
    assert_eq!(status(&h.begin(PROVIDER).await), "ok");
    let late = h
        .run(OpencodeAuthOp::SubmitCode {
            provider: PROVIDER.into(),
            code: "TEST-1234".into(),
        })
        .await;
    assert_eq!(status(&late), "failed", "{late}");
    assert_eq!(reason(&late), "timed_out");
    assert!(
        h.store().get(PROVIDER).is_none(),
        "a credential earned past the deadline stays out of the store"
    );
    assert!(
        StoreLock::try_acquire(&h.auth_path, store::LOGIN_LOCK_NAME)
            .unwrap()
            .is_some(),
        "and the login lock is free"
    );
}

/// A poll that arrives while a merge is in flight does not void the session.
///
/// The merging call has the login lock out of the session, and reading that
/// gap as an expiry would hand the second poller a failure and throw away the
/// credential the first one is busy committing.
#[tokio::test]
async fn a_poll_during_the_merge_waits_instead_of_voiding_the_session() {
    let h = Harness::new().await;
    *h.state.mode.lock().unwrap() = "code";
    assert_eq!(status(&h.begin(PROVIDER).await), "ok");
    let writer = h.block_commits_with_oauth(&h.auth_path);
    let blocked = h
        .run(OpencodeAuthOp::SubmitCode {
            provider: PROVIDER.into(),
            code: "TEST-1234".into(),
        })
        .await;
    assert_eq!(status(&blocked), "blockedByOauthRefresh", "{blocked}");
    std::fs::remove_file(&writer).unwrap();

    let commit_lock = StoreLock::acquire(&h.auth_path, store::COMMIT_LOCK_NAME).unwrap();
    let auth = Arc::clone(&h.auth);
    let env = h.env.clone();
    let catalog = Arc::clone(&h.catalog);
    let merge = tokio::spawn(async move {
        auth.handle(
            &OpencodeAuthOp::PollOauth {
                provider: PROVIDER.into(),
            },
            &env,
            &catalog,
        )
        .await
        .expect("poll")
    });
    tokio::time::sleep(Duration::from_millis(200)).await;

    let second = h.poll(PROVIDER).await;
    assert_eq!(
        status(&second),
        "pending",
        "the merging call owns the answer: {second}"
    );

    drop(commit_lock);
    let done = merge.await.unwrap();
    assert_eq!(status(&done), "ok", "{done}");
    assert_eq!(
        h.store().get(PROVIDER).and_then(|e| e.get("refresh")),
        Some(&json!("fixture-refresh-token"))
    );
}
