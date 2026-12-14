//! Engine setup shared by the `CODEX_LIVE=1` tests.
//!
//! A live Codex spawn needs three things a bare `RuntimeEngine::new()` lacks:
//! a repos dir, a durable signal store (Codex persists its session candidate
//! before `SessionStarted`), and one Codex home that the engine root, the CLI
//! and the store all agree on. The engine admits `CODEX_HOME` in
//! `with_repos_dir`, the CLI inherits it at spawn, and the store takes it as
//! an argument.

use std::ffi::OsString;
use std::path::Path;
use std::sync::OnceLock;

use unc_runtime::engine::RuntimeEngine;

const DEFAULT_CODEX_MODEL: &str = "gpt-5.5";

/// The model live tests spawn: `CODEX_MODEL` when set, for accounts that do
/// not serve the default.
pub fn codex_model() -> String {
    std::env::var("CODEX_MODEL").unwrap_or_else(|_| DEFAULT_CODEX_MODEL.to_string())
}

/// Valid ULID. Each `LiveEngine` has its own outbox dir and Codex home, so
/// the id need not be unique.
const RUNTIME_ID: &str = "01TESTC0DEXE2E000000000000";

pub fn live_enabled() -> bool {
    std::env::var("CODEX_LIVE").ok().as_deref() == Some("1")
}

/// `CODEX_HOME` is process-global, and cargo runs the tests of one binary in
/// parallel. Holding this lock for a whole test keeps each test's engine,
/// CLI and store on the home that test created.
fn home_lock() -> &'static tokio::sync::Mutex<()> {
    static LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
}

/// A temporary Codex home holding copies of the host's `auth.json` and
/// `config.toml`, exported as `CODEX_HOME` while the guard lives. Threads and
/// readiness records stay out of the user's home, and the copied credentials
/// are deleted with the guard.
pub struct CodexHome {
    dir: tempfile::TempDir,
    previous: Option<OsString>,
    _lock: tokio::sync::MutexGuard<'static, ()>,
}

impl CodexHome {
    pub async fn isolated() -> Self {
        let lock = home_lock().lock().await;
        let real_home = unc_runtime::adapter::codex_home();
        let dir = tempfile::tempdir().expect("create isolated CODEX_HOME");
        for file in ["auth.json", "config.toml"] {
            let source = real_home.join(file);
            if source.exists() {
                std::fs::copy(&source, dir.path().join(file)).expect("copy Codex credentials");
            }
        }
        let previous = std::env::var_os("CODEX_HOME");
        std::env::set_var("CODEX_HOME", dir.path());
        Self {
            dir,
            previous,
            _lock: lock,
        }
    }

    pub fn path(&self) -> &Path {
        self.dir.path()
    }
}

impl Drop for CodexHome {
    fn drop(&mut self) {
        match self.previous.take() {
            Some(value) => std::env::set_var("CODEX_HOME", value),
            None => std::env::remove_var("CODEX_HOME"),
        }
    }
}

/// An engine with a repos dir and a durable signal store rooted at
/// `codex_home`. `CODEX_HOME` must already point at `codex_home`.
pub struct LiveEngine {
    engine: RuntimeEngine,
    repos: tempfile::TempDir,
    _outbox: tempfile::TempDir,
}

impl LiveEngine {
    pub async fn new(codex_home: &Path) -> Self {
        assert_eq!(
            std::env::var_os("CODEX_HOME").as_deref(),
            Some(codex_home.as_os_str()),
            "CODEX_HOME must match the store's Codex home"
        );
        let repos = tempfile::tempdir().expect("create repos dir");
        let outbox = tempfile::tempdir().expect("create outbox dir");
        let engine = RuntimeEngine::new().with_repos_dir(Some(repos.path().to_path_buf()));
        engine
            .install_durable_signal_store_at(outbox.path(), RUNTIME_ID, codex_home.to_path_buf())
            .await
            .expect("install durable signal store");
        Self {
            engine,
            repos,
            _outbox: outbox,
        }
    }

    #[allow(dead_code)]
    pub fn repos_dir(&self) -> &Path {
        self.repos.path()
    }
}

impl std::ops::Deref for LiveEngine {
    type Target = RuntimeEngine;

    fn deref(&self) -> &RuntimeEngine {
        &self.engine
    }
}
