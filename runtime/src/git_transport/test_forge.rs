//! Loopback HTTPS git forge for transport tests.
//!
//! A hyper server behind a native-tls acceptor fronts `git http-backend`. It
//! requires Basic auth (`x-access-token:<token>`), records every request with
//! its Authorization header, and injects faults on demand. Certificates come
//! from two rcgen CAs: [`trusted_ca`] is registered with libgit2 through the
//! production `GIT_SSL_CAINFO` path; [`untrusted_ca`] never is.

use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use base64::Engine;
use bytes::Bytes;
use http_body_util::{BodyExt, Full};
use hyper::body::Incoming;
use hyper::{Request, Response};
use tokio::io::AsyncReadExt;

pub const TOKEN: &str = "forge-token-5f0d2c9a";

pub struct TestCa {
    pub cert_pem: String,
    issuer: rcgen::Issuer<'static, rcgen::KeyPair>,
}

impl TestCa {
    fn new(name: &str) -> Self {
        let key = rcgen::KeyPair::generate().unwrap();
        let mut params = rcgen::CertificateParams::new(Vec::<String>::new()).unwrap();
        params.is_ca = rcgen::IsCa::Ca(rcgen::BasicConstraints::Unconstrained);
        params
            .distinguished_name
            .push(rcgen::DnType::CommonName, name);
        params.key_usages = vec![
            rcgen::KeyUsagePurpose::KeyCertSign,
            rcgen::KeyUsagePurpose::CrlSign,
        ];
        let cert = params.self_signed(&key).unwrap();
        Self {
            cert_pem: cert.pem(),
            issuer: rcgen::Issuer::new(params, key),
        }
    }

    /// A `localhost` leaf: (certificate PEM, PKCS#8 key PEM).
    fn leaf(&self) -> (String, String) {
        let key = rcgen::KeyPair::generate().unwrap();
        let mut params = rcgen::CertificateParams::new(vec!["localhost".to_string()]).unwrap();
        params
            .distinguished_name
            .push(rcgen::DnType::CommonName, "localhost");
        let cert = params.signed_by(&key, &self.issuer).unwrap();
        (cert.pem(), key.serialize_pem())
    }
}

/// The CA libgit2 trusts in this test binary. [`super::init_tls_roots`] calls
/// this before reading `GIT_SSL_CAINFO`, so the CA is registered whichever
/// test makes the first transport call.
pub fn trusted_ca() -> &'static TestCa {
    &trusted_ca_files().0
}

fn trusted_ca_files() -> &'static (TestCa, tempfile::TempDir) {
    static CA: OnceLock<(TestCa, tempfile::TempDir)> = OnceLock::new();
    CA.get_or_init(|| {
        let ca = TestCa::new("unc test forge CA");
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("ca.pem");
        std::fs::write(&path, &ca.cert_pem).unwrap();
        // SAFETY: runs inside the OnceLock in `init_tls_roots`, before it
        // reads the variable and before any TLS connection exists.
        unsafe { std::env::set_var("GIT_SSL_CAINFO", &path) };
        (ca, dir)
    })
}

pub fn untrusted_ca() -> &'static TestCa {
    static CA: OnceLock<TestCa> = OnceLock::new();
    CA.get_or_init(|| TestCa::new("unc untrusted CA"))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Fault {
    /// Answer a request with this HTTP status.
    Status(u16),
    /// Hold a response until the forge's gate is released.
    Hold,
    /// Close the first connection after reading its request, without a
    /// response.
    DropConnection,
    /// Reassign the Git path, then return a retryable transfer failure.
    Reassign(u64),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Event {
    /// Injected fault on this request.
    Fault {
        path: String,
        fault: Fault,
    },
    /// Answered with a 401 challenge (no Authorization header).
    Challenge {
        path: String,
    },
    /// Authorization header present but wrong.
    Rejected {
        path: String,
        authorization: String,
    },
    /// Redirected elsewhere.
    Redirected {
        path: String,
    },
    Probe {
        path: String,
        status: u16,
    },
    /// Served by `git http-backend`.
    Served {
        method: String,
        path: String,
        authorization: String,
        status: u16,
    },
}

impl Event {
    pub fn authorization(&self) -> Option<&str> {
        match self {
            Event::Rejected { authorization, .. } | Event::Served { authorization, .. } => {
                Some(authorization)
            }
            _ => None,
        }
    }
}

type Hook = Box<dyn Fn() + Send + Sync>;

#[derive(Default)]
pub struct ForgeOptions {
    pub token_username: Option<String>,
    pub untrusted_certificate: bool,
    pub fault_once: Option<Fault>,
    pub faults: Vec<Fault>,
    /// Redirect every request to this base URL (no auth asked).
    pub redirect_to: Option<String>,
    /// Runs once, before the first `git-receive-pack` advertisement.
    pub before_receive_pack: Option<Hook>,
    /// Return a truncated push reply; true applies the update before truncating.
    pub truncate_push_reply: Option<bool>,
}

pub struct TestForge {
    pub root: tempfile::TempDir,
    pub port: u16,
    events: Arc<Mutex<Vec<Event>>>,
    shared: Arc<Shared>,
    pub hold_gate: Arc<crate::blocking::DelayGate>,
    runtime: Option<tokio::runtime::Runtime>,
}

impl TestForge {
    pub fn start(options: ForgeOptions) -> Self {
        let ca = if options.untrusted_certificate {
            trusted_ca();
            untrusted_ca()
        } else {
            trusted_ca()
        };
        let (cert_pem, key_pem) = ca.leaf();
        let identity =
            native_tls::Identity::from_pkcs8(cert_pem.as_bytes(), key_pem.as_bytes()).unwrap();
        let acceptor =
            tokio_native_tls::TlsAcceptor::from(native_tls::TlsAcceptor::new(identity).unwrap());

        let root = tempfile::tempdir().unwrap();
        let events = Arc::new(Mutex::new(Vec::new()));
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .unwrap();
        let listener = runtime
            .block_on(tokio::net::TcpListener::bind("127.0.0.1:0"))
            .unwrap();
        let port = listener.local_addr().unwrap().port();

        let hold_gate = Arc::new(crate::blocking::DelayGate::default());
        let shared = Arc::new(Shared {
            root: root.path().to_path_buf(),
            token_username: options
                .token_username
                .unwrap_or_else(|| "x-access-token".into()),
            token: Mutex::new(TOKEN.into()),
            rejection: Mutex::new(None),
            events: events.clone(),
            faults: Mutex::new(
                options
                    .fault_once
                    .into_iter()
                    .chain(options.faults)
                    .collect(),
            ),
            hold_gate: hold_gate.clone(),
            redirect_to: options.redirect_to,
            redirect_repo: Mutex::new(None),
            repository_identity: Mutex::new(None),
            read_token: Mutex::new(TOKEN.to_owned()),
            before_receive_pack: Mutex::new(options.before_receive_pack),
            truncate_push_reply: options.truncate_push_reply,
        });
        let server = shared.clone();
        runtime.spawn(async move {
            let shared = server;
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    return;
                };
                let acceptor = acceptor.clone();
                let shared = shared.clone();
                tokio::spawn(async move {
                    let Ok(mut tls) = acceptor.accept(stream).await else {
                        return;
                    };
                    let drop_fault = {
                        let mut faults = shared.faults.lock().unwrap();
                        if faults.front() == Some(&Fault::DropConnection) {
                            faults.pop_front();
                            true
                        } else {
                            false
                        }
                    };
                    if drop_fault {
                        let mut seen = Vec::new();
                        let mut buf = [0u8; 1024];
                        while !seen.windows(4).any(|w| w == b"\r\n\r\n") {
                            match tls.read(&mut buf).await {
                                Ok(0) | Err(_) => break,
                                Ok(n) => seen.extend_from_slice(&buf[..n]),
                            }
                        }
                        let head = String::from_utf8_lossy(&seen);
                        let path = head
                            .lines()
                            .next()
                            .and_then(|line| line.split_whitespace().nth(1))
                            .unwrap_or_default()
                            .to_string();
                        shared.events.lock().unwrap().push(Event::Fault {
                            path,
                            fault: Fault::DropConnection,
                        });
                        return;
                    }
                    let service = hyper::service::service_fn(move |request| {
                        let shared = shared.clone();
                        async move { Ok::<_, std::convert::Infallible>(shared.handle(request).await) }
                    });
                    let _ = hyper::server::conn::http1::Builder::new()
                        .serve_connection(hyper_util::rt::TokioIo::new(tls), service)
                        .await;
                });
            }
        });
        Self {
            root,
            port,
            events,
            shared,
            hold_gate,
            runtime: Some(runtime),
        }
    }

    /// `https://localhost:<port>/<name>.git`
    pub fn url(&self, name: &str) -> String {
        format!("https://localhost:{}/{name}.git", self.port)
    }

    pub fn repo_path(&self, name: &str) -> PathBuf {
        self.root.path().join(format!("{name}.git"))
    }

    pub fn set_token(&self, token: &str) {
        *self.shared.token.lock().unwrap() = token.to_owned();
    }

    pub fn set_repository_identity(&self, id: u64, path: &str) {
        *self.shared.repository_identity.lock().unwrap() = Some((id, path.to_owned()));
    }

    pub fn set_read_token(&self, token: &str) {
        *self.shared.read_token.lock().unwrap() = token.to_owned();
    }

    pub fn ca_path(&self) -> PathBuf {
        test_ca_path()
    }

    pub fn redirect_repository(&self, from: &str, to: &str) {
        *self.shared.redirect_repo.lock().unwrap() =
            Some((format!("/{from}.git/"), format!("/{to}.git/")));
    }

    pub fn reject_push(&self, reason: &str) {
        *self.shared.rejection.lock().unwrap() = Some(reason.into());
    }

    pub fn set_faults(&self, faults: impl IntoIterator<Item = Fault>) {
        *self.shared.faults.lock().unwrap() = faults.into_iter().collect();
    }

    pub fn events(&self) -> Vec<Event> {
        self.events.lock().unwrap().clone()
    }

    pub fn authenticated_requests(&self) -> usize {
        self.events()
            .iter()
            .filter(|event| event.authorization().is_some())
            .count()
    }
}

impl Drop for TestForge {
    fn drop(&mut self) {
        if let Some(runtime) = self.runtime.take() {
            runtime.shutdown_background();
        }
    }
}

struct Shared {
    token_username: String,
    root: PathBuf,
    token: Mutex<String>,
    rejection: Mutex<Option<String>>,
    events: Arc<Mutex<Vec<Event>>>,
    faults: Mutex<VecDeque<Fault>>,
    hold_gate: Arc<crate::blocking::DelayGate>,
    redirect_to: Option<String>,
    redirect_repo: Mutex<Option<(String, String)>>,
    repository_identity: Mutex<Option<(u64, String)>>,
    read_token: Mutex<String>,
    before_receive_pack: Mutex<Option<Hook>>,
    truncate_push_reply: Option<bool>,
}

fn response(status: u16, headers: &[(&str, &str)], body: Vec<u8>) -> Response<Full<Bytes>> {
    let mut builder = Response::builder().status(status);
    for (name, value) in headers {
        builder = builder.header(*name, *value);
    }
    builder.body(Full::new(Bytes::from(body))).unwrap()
}

impl Shared {
    async fn handle(&self, request: Request<Incoming>) -> Response<Full<Bytes>> {
        let path = request.uri().path().to_string();
        let query = request.uri().query().unwrap_or_default().to_string();
        let path_and_query = if query.is_empty() {
            path.clone()
        } else {
            format!("{path}?{query}")
        };

        if let Some(api_path) = path.strip_prefix("/api/v4/projects/") {
            let api_path = percent_encoding::percent_decode_str(api_path).decode_utf8_lossy();
            let read_token = self.read_token.lock().unwrap();
            let private_token = request
                .headers()
                .get("private-token")
                .and_then(|v| v.to_str().ok());
            let bearer = request
                .headers()
                .get("authorization")
                .and_then(|v| v.to_str().ok())
                .and_then(|v| v.strip_prefix("Bearer "));
            let (status, body) = if private_token != Some(read_token.as_str())
                && bearer != Some(read_token.as_str())
            {
                (403, Vec::new())
            } else {
                match self.repository_identity.lock().unwrap().as_ref() {
                    Some((id, path)) if path == &api_path => (
                        200,
                        serde_json::to_vec(
                            &serde_json::json!({"id": id, "path_with_namespace": path}),
                        )
                        .unwrap(),
                    ),
                    _ => (404, Vec::new()),
                }
            };
            self.events
                .lock()
                .unwrap()
                .push(Event::Probe { path, status });
            return response(status, &[("Content-Type", "application/json")], body);
        }

        let fault = self.faults.lock().unwrap().pop_front();
        if let Some(fault) = fault {
            self.events.lock().unwrap().push(Event::Fault {
                path: path_and_query.clone(),
                fault,
            });
            match fault {
                Fault::Status(status) => return response(status, &[], b"injected status".to_vec()),
                Fault::Hold => {
                    let gate = self.hold_gate.clone();
                    tokio::task::spawn_blocking(move || gate.wait())
                        .await
                        .unwrap();
                }
                Fault::DropConnection => unreachable!("drop fault is handled on accept"),
                Fault::Reassign(replacement) => {
                    if let Some((id, _)) = self.repository_identity.lock().unwrap().as_mut() {
                        *id = replacement;
                    }
                    return response(503, &[], Vec::new());
                }
            }
        }

        if let Some(base) = &self.redirect_to {
            self.events.lock().unwrap().push(Event::Redirected {
                path: path_and_query.clone(),
            });
            let location = format!("{}{}", base.trim_end_matches('/'), path_and_query);
            return response(302, &[("Location", &location)], Vec::new());
        }

        if let Some((from, to)) = self.redirect_repo.lock().unwrap().as_ref() {
            if let Some(rest) = path_and_query.strip_prefix(from) {
                self.events.lock().unwrap().push(Event::Redirected {
                    path: path_and_query.clone(),
                });
                let location = format!("{to}{rest}");
                return response(302, &[("Location", &location)], Vec::new());
            }
        }

        let authorization = request
            .headers()
            .get("authorization")
            .and_then(|value| value.to_str().ok())
            .map(str::to_owned);
        let expected = format!(
            "Basic {}",
            base64::engine::general_purpose::STANDARD.encode(format!(
                "{}:{}",
                self.token_username,
                self.token.lock().unwrap()
            ))
        );
        match authorization {
            None => {
                self.events.lock().unwrap().push(Event::Challenge {
                    path: path_and_query,
                });
                response(
                    401,
                    &[("WWW-Authenticate", "Basic realm=\"forge\"")],
                    Vec::new(),
                )
            }
            Some(value) if value != expected => {
                self.events.lock().unwrap().push(Event::Rejected {
                    path: path_and_query,
                    authorization: value,
                });
                response(
                    401,
                    &[("WWW-Authenticate", "Basic realm=\"forge\"")],
                    Vec::new(),
                )
            }
            Some(authorization) => {
                if query == "service=git-receive-pack" {
                    if let Some(hook) = self.before_receive_pack.lock().unwrap().take() {
                        hook();
                    }
                }
                let method = request.method().to_string();
                let (status, reply) = self.cgi(request, &path, &query).await;
                self.events.lock().unwrap().push(Event::Served {
                    method,
                    path: path_and_query,
                    authorization,
                    status: reply.status().as_u16(),
                });
                let _ = status;
                reply
            }
        }
    }

    async fn cgi(
        &self,
        request: Request<Incoming>,
        path: &str,
        query: &str,
    ) -> (u16, Response<Full<Bytes>>) {
        let method = request.method().to_string();
        let header = |name: &str| {
            request
                .headers()
                .get(name)
                .and_then(|value| value.to_str().ok())
                .unwrap_or_default()
                .to_string()
        };
        let content_type = header("content-type");
        let content_encoding = header("content-encoding");
        let git_protocol = header("git-protocol");
        let body = request.into_body().collect().await.unwrap().to_bytes();

        if method == "POST" && path.ends_with("/git-receive-pack") {
            if self.truncate_push_reply == Some(false) {
                return (
                    200,
                    response(
                        200,
                        &[("Content-Type", "application/x-git-receive-pack-result")],
                        vec![],
                    ),
                );
            }
            if let Some(reason) = self.rejection.lock().unwrap().as_ref() {
                fn packet(bytes: &[u8]) -> Vec<u8> {
                    let mut result = format!("{:04x}", bytes.len() + 4).into_bytes();
                    result.extend_from_slice(bytes);
                    result
                }
                let command = &body[4..];
                let reference = String::from_utf8_lossy(command)
                    .split(' ')
                    .nth(2)
                    .unwrap()
                    .split(['\0', '\n'])
                    .next()
                    .unwrap()
                    .to_owned();
                let mut status = vec![1];
                status.extend(packet(b"unpack ok\n"));
                status.extend(packet(format!("ng {reference} {reason}\n").as_bytes()));
                status.extend(b"0000");
                let mut reply = packet(&status);
                reply.extend(b"0000");
                return (
                    200,
                    response(
                        200,
                        &[("Content-Type", "application/x-git-receive-pack-result")],
                        reply,
                    ),
                );
            }
        }

        let mut child = tokio::process::Command::new("git")
            .arg("http-backend")
            .env_clear()
            .env("PATH", std::env::var_os("PATH").unwrap_or_default())
            .env("GIT_PROJECT_ROOT", &self.root)
            .env("GIT_HTTP_EXPORT_ALL", "1")
            .env("REMOTE_USER", "x-access-token")
            .env("REQUEST_METHOD", &method)
            .env("PATH_INFO", path)
            .env("QUERY_STRING", query)
            .env("CONTENT_TYPE", content_type)
            .env("CONTENT_LENGTH", body.len().to_string())
            .env("HTTP_CONTENT_ENCODING", content_encoding)
            .env("GIT_PROTOCOL", git_protocol)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null())
            .spawn()
            .unwrap();
        let mut stdin = child.stdin.take().unwrap();
        let writer = tokio::spawn(async move {
            use tokio::io::AsyncWriteExt;
            let _ = stdin.write_all(&body).await;
        });
        let output = child.wait_with_output().await.unwrap();
        let _ = writer.await;

        let raw = output.stdout;
        let split = raw
            .windows(4)
            .position(|w| w == b"\r\n\r\n")
            .map(|i| (i, 4))
            .or_else(|| raw.windows(2).position(|w| w == b"\n\n").map(|i| (i, 2)))
            .unwrap_or((raw.len(), 0));
        let head = String::from_utf8_lossy(&raw[..split.0]).to_string();
        let body = if method == "POST"
            && path.ends_with("/git-receive-pack")
            && self.truncate_push_reply == Some(true)
        {
            vec![]
        } else {
            raw[(split.0 + split.1).min(raw.len())..].to_vec()
        };
        let mut status = 200;
        let mut headers: VecDeque<(String, String)> = VecDeque::new();
        for line in head.lines() {
            let Some((name, value)) = line.split_once(':') else {
                continue;
            };
            let value = value.trim().to_string();
            if name.eq_ignore_ascii_case("status") {
                status = value
                    .split_whitespace()
                    .next()
                    .and_then(|code| code.parse().ok())
                    .unwrap_or(500);
            } else {
                headers.push_back((name.to_string(), value));
            }
        }
        let header_refs: Vec<(&str, &str)> = headers
            .iter()
            .map(|(name, value)| (name.as_str(), value.as_str()))
            .collect();
        (status, response(status, &header_refs, body))
    }
}

/// Run git (CLI) for fixture setup only; never with credentials.
pub fn git(dir: &Path, args: &[&str]) -> String {
    let output = std::process::Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(args)
        .env("GIT_AUTHOR_NAME", "t")
        .env("GIT_AUTHOR_EMAIL", "t@example.com")
        .env("GIT_COMMITTER_NAME", "t")
        .env("GIT_COMMITTER_EMAIL", "t@example.com")
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "git {args:?} failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8_lossy(&output.stdout).trim().to_string()
}

/// A forge repository `name` with `main` and `feature` branches, each one
/// commit. Returns the `feature` commit.
pub fn seed_repo(forge: &TestForge, name: &str) -> String {
    let work = tempfile::tempdir().unwrap();
    git(work.path(), &["init", "-q", "-b", "main"]);
    std::fs::write(work.path().join("README"), "seed\n").unwrap();
    git(work.path(), &["add", "README"]);
    git(work.path(), &["commit", "-q", "-m", "seed"]);
    git(work.path(), &["branch", "feature"]);
    let bare = forge.repo_path(name);
    std::fs::create_dir_all(bare.parent().unwrap()).unwrap();
    git(
        forge.root.path(),
        &[
            "clone",
            "-q",
            "--bare",
            work.path().to_str().unwrap(),
            bare.to_str().unwrap(),
        ],
    );
    git(&bare, &["config", "http.receivepack", "true"]);
    git(&bare, &["rev-parse", "refs/heads/feature"])
}

/// Commit `content` as `path` on top of `branch` in a bare repository.
pub fn commit_file(bare: &Path, branch: &str, path: &str, content: &str) -> String {
    let repo = git2::Repository::open_bare(bare).unwrap();
    let parent = repo
        .find_reference(&format!("refs/heads/{branch}"))
        .unwrap()
        .peel_to_commit()
        .unwrap();
    let mut builder = repo.treebuilder(Some(&parent.tree().unwrap())).unwrap();
    let blob = repo.blob(content.as_bytes()).unwrap();
    builder.insert(path, blob, 0o100644).unwrap();
    let tree = repo.find_tree(builder.write().unwrap()).unwrap();
    let signature = git2::Signature::now("t", "t@example.com").unwrap();
    repo.commit(
        Some(&format!("refs/heads/{branch}")),
        &signature,
        &signature,
        content,
        &tree,
        &[&parent],
    )
    .unwrap()
    .to_string()
}

/// Add a commit on top of `branch` in a bare repository, without a worktree.
pub fn commit_on(bare: &Path, branch: &str, message: &str) -> String {
    let repo = git2::Repository::open_bare(bare).unwrap();
    let parent = repo
        .find_reference(&format!("refs/heads/{branch}"))
        .unwrap()
        .peel_to_commit()
        .unwrap();
    let mut builder = repo.treebuilder(Some(&parent.tree().unwrap())).unwrap();
    let blob = repo.blob(message.as_bytes()).unwrap();
    builder
        .insert(format!("{message}.txt"), blob, 0o100644)
        .unwrap();
    let tree = repo.find_tree(builder.write().unwrap()).unwrap();
    let signature = git2::Signature::now("t", "t@example.com").unwrap();
    repo.commit(
        Some(&format!("refs/heads/{branch}")),
        &signature,
        &signature,
        message,
        &tree,
        &[&parent],
    )
    .unwrap()
    .to_string()
}

/// Plain TCP listener that counts connections: stands in for an
/// attacker-chosen proxy or capture host.
pub struct CaptureListener {
    pub port: u16,
    pub connections: Arc<std::sync::atomic::AtomicUsize>,
    stop: Arc<AtomicBool>,
}

impl CaptureListener {
    pub fn start() -> Self {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let port = listener.local_addr().unwrap().port();
        let connections = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let stop = Arc::new(AtomicBool::new(false));
        let (count, halt) = (connections.clone(), stop.clone());
        std::thread::spawn(move || {
            while !halt.load(Ordering::SeqCst) {
                match listener.accept() {
                    Ok(_) => {
                        count.fetch_add(1, Ordering::SeqCst);
                    }
                    Err(_) => std::thread::sleep(std::time::Duration::from_millis(5)),
                }
            }
        });
        Self {
            port,
            connections,
            stop,
        }
    }

    pub fn count(&self) -> usize {
        self.connections.load(Ordering::SeqCst)
    }
}

impl Drop for CaptureListener {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
    }
}

/// Scans every readable `/proc/<pid>/{cmdline,environ}` for `needle` until
/// stopped; returns the pids where it was found.
pub struct ProcScanner {
    stop: Arc<AtomicBool>,
    handle: Option<std::thread::JoinHandle<(Vec<String>, usize)>>,
}

impl ProcScanner {
    pub fn start(needle: &str) -> Self {
        let needle = needle.as_bytes().to_vec();
        let stop = Arc::new(AtomicBool::new(false));
        let halt = stop.clone();
        let handle = std::thread::spawn(move || {
            let mut hits = Vec::new();
            let mut passes = 0;
            loop {
                let finished = halt.load(Ordering::SeqCst);
                passes += 1;
                if let Ok(entries) = std::fs::read_dir("/proc") {
                    for entry in entries.flatten() {
                        let name = entry.file_name();
                        let Some(pid) = name
                            .to_str()
                            .filter(|n| n.bytes().all(|b| b.is_ascii_digit()))
                        else {
                            continue;
                        };
                        for file in ["cmdline", "environ"] {
                            if let Ok(bytes) = std::fs::read(format!("/proc/{pid}/{file}")) {
                                if bytes.windows(needle.len()).any(|w| w == needle.as_slice()) {
                                    hits.push(format!("{pid}/{file}"));
                                }
                            }
                        }
                    }
                }
                if finished {
                    return (hits, passes);
                }
            }
        });
        Self {
            stop,
            handle: Some(handle),
        }
    }

    /// (hits, completed scan passes)
    pub fn finish(mut self) -> (Vec<String>, usize) {
        self.stop.store(true, Ordering::SeqCst);
        self.handle.take().unwrap().join().unwrap()
    }
}

pub(crate) fn test_ca_path() -> PathBuf {
    trusted_ca_files().1.path().join("ca.pem")
}
