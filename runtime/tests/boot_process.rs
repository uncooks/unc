//! Binary startup, cached discovery, and cancellation contracts.

use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::time::Duration;
use tokio_tungstenite::{accept_async, tungstenite::Message};
use unc_runtime::adapter::{catalog_cache::CatalogCache, codex_models, AdapterInfo};

#[path = "support/kbs.rs"]
mod test_kbs;

#[path = "support/trustee.rs"]
mod trustee;

const ID: &str = "01TEST00000000000000000000";
const T: Duration = Duration::from_secs(8);

#[tokio::test]
async fn claude_resume_sender_needs_no_node_and_stays_live_for_peer_check() {
    use std::process::Stdio;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use unc_runtime::adapter::claude::RESUME_HOOK_ARG;

    let root = tempfile::tempdir().unwrap();
    let socket = root.path().join("start");
    let listener = tokio::net::UnixListener::bind(&socket).unwrap();
    let mut helper = tokio::process::Command::new(env!("CARGO_BIN_EXE_runtime"))
        .arg(RESUME_HOOK_ARG)
        .arg(&socket)
        .env_clear()
        .env("PATH", root.path())
        .stdin(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let event = br#"{"hook_event_name":"SessionStart","source":"resume"}"#;
    tokio::time::timeout(T, async {
        helper.stdin.take().unwrap().write_all(event).await.unwrap();
        let (mut stream, _) = listener.accept().await.unwrap();
        let mut bytes = Vec::new();
        stream.read_to_end(&mut bytes).await.unwrap();
        assert_eq!(bytes, event);
        assert_eq!(
            stream.peer_cred().unwrap().pid(),
            Some(helper.id().unwrap() as i32)
        );
        assert!(helper.try_wait().unwrap().is_none());
        drop(stream);
        assert!(helper.wait().await.unwrap().success());
    })
    .await
    .unwrap();
}

struct Fixture {
    root: tempfile::TempDir,
    workdir: PathBuf,
    repos: PathBuf,
    tools: PathBuf,
}
impl Fixture {
    fn new() -> Self {
        let root = tempfile::tempdir().unwrap();
        let workdir = root.path().join("work");
        let repos = root.path().join("repos");
        let tools = root.path().join("tools");
        for dir in [&workdir, &repos, &tools, &root.path().join("control")] {
            std::fs::create_dir_all(dir).unwrap();
        }
        std::fs::write(root.path().join("absent-docker.sock"), b"").unwrap();
        Self {
            root,
            workdir,
            repos,
            tools,
        }
    }
    fn cache(&self) -> CatalogCache {
        CatalogCache::open(&self.workdir, ID).unwrap()
    }
    fn seed_codex(&self) {
        let (models, _) =
            codex_models::parse_page(&json!({"data":[{"id":"gpt-5.6-sol"}]})).unwrap();
        self.cache()
            .store(vec![AdapterInfo {
                id: "codex".into(),
                name: "Codex".into(),
                models: codex_models::advertised_from(models),
            }])
            .unwrap();
    }
    fn probe(&self, port: u16) {
        use std::os::unix::fs::PermissionsExt;
        let script = format!(
            "#!/bin/sh\necho $$ > '{}'\n/bin/sleep 3600 &\necho $! > '{}'\nwhile [ ! -f '{}' ]; do /bin/sleep 0.05; done\necho 'readyz: http://127.0.0.1:{port}/readyz' >&2\nwhile :; do /bin/sleep 1; done\n",
            self.root.path().join("control/probe-pid").display(),
            self.root.path().join("control/probe-child-pid").display(),
            self.root.path().join("control/release").display(),
        );
        let path = self.tools.join("codex");
        std::fs::write(&path, script).unwrap();
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700)).unwrap();
    }
    fn start(&self, port: u16, adapters: &str) -> Runtime {
        let stdout = std::fs::File::create(self.root.path().join("runtime.log")).unwrap();
        let stderr = std::fs::File::create(self.root.path().join("runtime.stderr.log")).unwrap();
        let mut command = tokio::process::Command::new(env!("CARGO_BIN_EXE_runtime"));
        command
            .args([
                "connect",
                "--url",
                &format!("ws://127.0.0.1:{port}"),
                "--runtime-id",
                ID,
                "--workdir",
                self.workdir.to_str().unwrap(),
                "--repos-dir",
                self.repos.to_str().unwrap(),
                "--adapters",
                adapters,
            ])
            .env("UNC_RUNTIME_API_KEY", "test-api-key")
            .env("TOKIO_WORKER_THREADS", "2")
            .env(
                "UNC_DOCKER_SOCKET",
                self.root.path().join("absent-docker.sock"),
            )
            .env("CODEX_HOME", self.root.path().join("codex-home"))
            .env("HOME", self.root.path())
            .env_remove("ANTHROPIC_API_KEY")
            .env_remove("RUST_LOG")
            .env_remove("OTEL_EXPORTER_OTLP_ENDPOINT")
            .env_remove("HYPERDX_API_KEY")
            .env(
                "DOCKER_HOST",
                format!(
                    "unix://{}",
                    self.root.path().join("absent-docker.sock").display()
                ),
            )
            .env("PATH", self.tools.as_os_str())
            .stdout(stdout)
            .stderr(stderr)
            .kill_on_drop(true);
        unsafe {
            command.pre_exec(|| {
                nix::unistd::setsid()
                    .map(|_| ())
                    .map_err(std::io::Error::other)
            });
        }
        let child = command.spawn().unwrap();
        Runtime {
            child,
            root: self.root.path().into(),
        }
    }
}
struct Runtime {
    child: tokio::process::Child,
    root: PathBuf,
}
fn runtime_logs(root: &Path) -> String {
    let stdout = std::fs::read_to_string(root.join("runtime.log")).unwrap_or_default();
    let stderr = std::fs::read_to_string(root.join("runtime.stderr.log")).unwrap_or_default();
    format!("{stdout}{stderr}")
}
impl Runtime {
    fn term(&self) {
        nix::sys::signal::kill(
            nix::unistd::Pid::from_raw(self.child.id().unwrap() as i32),
            nix::sys::signal::Signal::SIGTERM,
        )
        .unwrap();
    }
    async fn wait(&mut self) -> std::process::ExitStatus {
        tokio::time::timeout(T, self.child.wait())
            .await
            .unwrap_or_else(|_| panic!("runtime did not stop: {}", runtime_logs(&self.root)))
            .unwrap()
    }
}
impl Drop for Runtime {
    fn drop(&mut self) {
        if let Ok(pid) = std::fs::read_to_string(self.root.join("control/probe-pid")) {
            if let Ok(pid) = pid.trim().parse::<i32>() {
                let _ = nix::sys::signal::kill(
                    nix::unistd::Pid::from_raw(-pid),
                    nix::sys::signal::Signal::SIGKILL,
                );
            }
        }
        let _ = self.child.start_kill();
    }
}
async fn wait_file(path: &Path) {
    tokio::time::timeout(T, async {
        while !path.exists() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap_or_else(|_| {
        panic!(
            "missing {}: {}",
            path.display(),
            runtime_logs(path.parent().unwrap().parent().unwrap())
        )
    });
}
async fn receive(socket: &mut test_kbs::AdmittedSocket, kind: &str) -> Value {
    tokio::time::timeout(T, async {
        while let Some(frame) = socket.next().await {
            let frame = frame.unwrap();
            if let Message::Text(text) = frame {
                let value: Value = serde_json::from_str(&text).unwrap();
                if value["signal"]["type"] == kind {
                    return value;
                }
            }
        }
        panic!("socket closed before {kind}")
    })
    .await
    .unwrap()
}

#[tokio::test]
async fn cached_boot_connects_before_discovery_and_publishes_fresh_catalog() {
    let fixture = Fixture::new();
    fixture.seed_codex();
    let control = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let kbs = test_kbs::FakeKbs::default();
    let probe = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    fixture.probe(probe.local_addr().unwrap().port());
    let mut runtime = fixture.start(control.local_addr().unwrap().port(), "codex");
    let mut socket = tokio::time::timeout(T, test_kbs::accept_from(&control, &kbs))
        .await
        .unwrap();
    let handshake = receive(&mut socket, "Handshake").await;
    assert_eq!(
        handshake["signal"]["availableAdapters"][0]["models"][0]["resolvesTo"],
        "gpt-5.6-sol"
    );
    assert!(!fixture.root.path().join("control/release").exists());
    wait_file(&fixture.root.path().join("control/probe-pid")).await;
    std::fs::write(fixture.root.path().join("control/release"), "").unwrap();
    let (stream, _) = tokio::time::timeout(T, probe.accept())
        .await
        .unwrap()
        .unwrap();
    let mut discovery = accept_async(stream).await.unwrap();
    let init: Value =
        serde_json::from_str(discovery.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
    assert_eq!(init["method"], "initialize");
    discovery
        .send(Message::Text(
            json!({"id":init["id"],"result":{}}).to_string().into(),
        ))
        .await
        .unwrap();
    for page in 0..2 {
        let request: Value =
            serde_json::from_str(discovery.next().await.unwrap().unwrap().to_text().unwrap())
                .unwrap();
        assert_eq!(request["method"], "model/list");
        let result = if page == 0 {
            json!({"data":[{"id":"gpt-5.6-sol"}],"nextCursor":"next"})
        } else {
            assert_eq!(request["params"]["cursor"], "next");
            json!({"data":[{"id":"gpt-6-sol"}],"nextCursor":null})
        };
        discovery
            .send(Message::Text(
                json!({"id":request["id"],"result":result})
                    .to_string()
                    .into(),
            ))
            .await
            .unwrap();
    }
    let updated = receive(&mut socket, "AdapterCatalogUpdated").await;
    assert_eq!(
        updated["signal"]["adapters"][0]["models"][0]["resolvesTo"],
        "gpt-6-sol"
    );
    assert_eq!(
        fixture.cache().load(&["codex"]).unwrap().unwrap()[0].models[0]
            .resolves_to
            .as_deref(),
        Some("gpt-6-sol")
    );
    socket.close(None).await.unwrap();
    let mut socket = tokio::time::timeout(T, test_kbs::accept_from(&control, &kbs))
        .await
        .unwrap();
    let handshake = receive(&mut socket, "Handshake").await;
    assert_eq!(
        handshake["signal"]["availableAdapters"][0]["models"][0]["resolvesTo"],
        "gpt-6-sol"
    );
    runtime.term();
    assert!(runtime.wait().await.success());
    let stdout = std::fs::read_to_string(fixture.root.path().join("runtime.log")).unwrap();
    assert!(
        stdout.contains("using cached adapter catalog; discovery will run in background"),
        "missing the binary's startup info event with RUST_LOG unset:\n{stdout}"
    );
}

#[tokio::test]
async fn invalid_outbox_path_exits_nonzero() {
    let fixture = Fixture::new();
    fixture.seed_codex();
    std::fs::write(
        fixture.workdir.join(".unc/runtime-signal-outbox-v6"),
        "invalid directory",
    )
    .unwrap();
    let mut runtime = fixture.start(1, "codex");
    assert!(!runtime.wait().await.success());
    let log = runtime_logs(fixture.root.path());
    assert!(log.contains("fatal WebSocket client error"), "{log}");
    assert!(log.contains("outbox"), "{log}");
}

async fn terminate_discovery(cached: bool) {
    let fixture = Fixture::new();
    if cached {
        fixture.seed_codex();
    }
    fixture.probe(1);
    let mut runtime = fixture.start(1, "codex");
    let pid_path = fixture.root.path().join("control/probe-pid");
    wait_file(&pid_path).await;
    let pid: i32 = std::fs::read_to_string(pid_path)
        .unwrap()
        .trim()
        .parse()
        .unwrap();
    let child_pid_path = fixture.root.path().join("control/probe-child-pid");
    wait_file(&child_pid_path).await;
    let child_pid: u32 = std::fs::read_to_string(child_pid_path)
        .unwrap()
        .trim()
        .parse()
        .unwrap();
    runtime.term();
    assert!(runtime.wait().await.success());
    tokio::time::timeout(T, async {
        while unc_runtime::engine::process_tree::process_is_running(pid as u32)
            || unc_runtime::engine::process_tree::process_is_running(child_pid)
        {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("discovery process survived shutdown");
}

#[tokio::test]
async fn sigterm_during_cold_discovery_kills_probe_process_group() {
    terminate_discovery(false).await;
}

#[tokio::test]
async fn sigterm_during_background_discovery_kills_probe_process_group() {
    terminate_discovery(true).await;
}

#[tokio::test]
async fn cached_probe_failure_keeps_catalog_and_sigint_stops_runtime() {
    let fixture = Fixture::new();
    fixture.seed_codex();
    let control = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let kbs = test_kbs::FakeKbs::default();
    let mut runtime = fixture.start(control.local_addr().unwrap().port(), "codex");
    let mut socket = tokio::time::timeout(T, test_kbs::accept_from(&control, &kbs))
        .await
        .unwrap();
    receive(&mut socket, "Handshake").await;
    receive(&mut socket, "ActiveAgents").await;
    // Missing codex exits discovery at once. It must leave the cached snapshot.
    assert!(
        tokio::time::timeout(Duration::from_millis(400), socket.next())
            .await
            .is_err()
    );
    assert_eq!(
        fixture.cache().load(&["codex"]).unwrap().unwrap()[0].models[0]
            .resolves_to
            .as_deref(),
        Some("gpt-5.6-sol")
    );
    nix::sys::signal::kill(
        nix::unistd::Pid::from_raw(runtime.child.id().unwrap() as i32),
        nix::sys::signal::Signal::SIGINT,
    )
    .unwrap();
    // Terminal shutdown announces draining on the live session before it stops
    // agents, so the control plane stops dispatching to this instance.
    let draining = receive(&mut socket, "RuntimeDraining").await;
    assert_eq!(draining["kind"], "signal");
    assert!(
        draining["ordinal"].is_null(),
        "draining notice is not durable"
    );
    assert!(runtime.wait().await.success());
}

#[tokio::test]
async fn unexpected_kbs_status_exits_with_generic_fatal_error() {
    use axum::{http::StatusCode, routing::post, Router};
    let fixture = Fixture::new();
    fixture.seed_codex();
    let control = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = control.local_addr().unwrap().port();
    let router = Router::new().route(
        "/api/kbs/v0/auth",
        post(|| async { (StatusCode::UPGRADE_REQUIRED, "secret response body") }),
    );
    let server = tokio::spawn(async move { axum::serve(control, router).await.unwrap() });
    let mut runtime = fixture.start(port, "codex");
    assert_eq!(runtime.wait().await.code(), Some(1));
    server.abort();
    let log = runtime_logs(fixture.root.path());
    assert!(
        log.contains("key broker returned unexpected HTTP 426 for /api/kbs/v0/auth"),
        "{log}"
    );
    assert!(!log.contains("refused runtime credentials"), "{log}");
    assert!(!log.contains("secret response body"), "{log}");
    assert!(!log.contains("test-api-key"), "{log}");
}

#[tokio::test]
async fn unauthorized_reattest_exits_with_configuration_error() {
    let fixture = Fixture::new();
    fixture.seed_codex();
    let control = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let kbs = test_kbs::FakeKbs::default();
    let mut runtime = fixture.start(control.local_addr().unwrap().port(), "codex");
    let mut socket = tokio::time::timeout(T, test_kbs::accept_from(&control, &kbs))
        .await
        .unwrap();
    receive(&mut socket, "Handshake").await;
    receive(&mut socket, "ActiveAgents").await;
    assert_eq!(kbs.counts(), (1, 1));
    kbs.deny_attestation();
    socket
        .close(Some(tokio_tungstenite::tungstenite::protocol::CloseFrame {
            code: 4001.into(),
            reason: "readmit".into(),
        }))
        .await
        .unwrap();
    let server = tokio::spawn(async move {
        loop {
            let (stream, _) = control.accept().await.unwrap();
            assert!(
                kbs.route(stream).await.is_none(),
                "unauthorized admission cannot open a WebSocket"
            );
        }
    });
    let status = tokio::time::timeout(T, runtime.wait())
        .await
        .expect("unauthorized re-attest must terminate the runtime");
    server.abort();
    assert_eq!(status.code(), Some(78));
}

#[cfg(debug_assertions)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn init_launch_signer_denials_exit_78_before_storage_or_spawn() {
    use std::io::Write;
    let fake = trustee::FakeTrustee::default();
    let (kbs_url, kbs_task) = fake.start().await;
    let init=format!("version='0.1.0'\nalgorithm='sha256'\n[data]\n'unc.account'='account'\n'unc.runtime_id'='{ID}'\n'unc.runtime_image'='digest'\n'unc.toolchain'='digest'\n'unc.kbs_url'='{kbs_url}'");
    let mut gzip = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
    gzip.write_all(init.as_bytes()).unwrap();
    let gzip = gzip.finish().unwrap();
    let mut disk = tempfile::NamedTempFile::new().unwrap();
    disk.write_all(b"initdata").unwrap();
    disk.write_all(&(gzip.len() as u64).to_le_bytes()).unwrap();
    disk.write_all(&gzip).unwrap();
    disk.flush().unwrap();
    for status in [401, 403] {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let router = axum::Router::new().route(
            "/api/kbs/v0/launch-statement",
            axum::routing::post(move || async move {
                axum::http::StatusCode::from_u16(status).unwrap()
            }),
        );
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let mut command = tokio::process::Command::new(env!("CARGO_BIN_EXE_unc-init"));
        command
            .args([
                "--mode",
                "kata",
                "--",
                "runtime",
                "connect",
                "--url",
                &format!("ws://{addr}/ws/runtime"),
                "--runtime-id",
                ID,
                "--repos-dir",
                "/nonexistent",
            ])
            .env("UNC_TEST_INITDATA_DEVICE", disk.path())
            .env("UNC_RUNTIME_API_KEY", "do-not-log-this-launch-key")
            .env_remove("UNC_STORE_DEVICE");
        let result = tokio::time::timeout(Duration::from_secs(10), command.output())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            result.status.code(),
            Some(78),
            "{}",
            String::from_utf8_lossy(&result.stderr)
        );
        assert!(!String::from_utf8_lossy(&result.stderr).contains("do-not-log-this-launch-key"));
        server.abort();
    }
    kbs_task.abort();
}
