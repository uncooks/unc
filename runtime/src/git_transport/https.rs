//! Strict HTTPS RPC for verified repositories. libgit2's redirect flag only
//! controls off-site redirects; this subtransport refuses all redirects while
//! libgit2 still owns pack negotiation, leases, object storage and ref updates.
use std::cell::RefCell;
use std::future::Future;
use std::io::{self, Read, Write};
use std::path::Path;
use std::time::{Duration, Instant};

use bytes::{Buf as _, Bytes};
use git2::transport::{Service, SmartSubtransport, SmartSubtransportStream, Transport};
use tokio::runtime::Handle;
use tokio::sync::mpsc;
use tokio::task::JoinHandle;

use super::{policy_error, AttemptCheck, Credential, FetchDeadline, OperationControl};

#[derive(Clone)]
struct Attempt {
    virtual_url: String,
    endpoint: url::Url,
    client: reqwest::Client,
    token: crate::kbs::SecretString,
    username: &'static str,
    handle: Handle,
    deadline: Instant,
    control: Option<OperationControl>,
}

thread_local! {
    static ATTEMPT: RefCell<Option<Attempt>> = const { RefCell::new(None) };
}

/// Registered once at the same process barrier as the other transport globals.
pub(super) fn register() {
    // SAFETY: init_libgit2 serializes registration before any runtime transport
    // starts. No registration or removal runs after initialization.
    unsafe {
        git2::transport::register("unc-https", |remote| {
            let attempt = ATTEMPT
                .with(|slot| slot.borrow().clone())
                .filter(|attempt| remote.url().ok() == Some(attempt.virtual_url.as_str()))
                .ok_or_else(|| policy_error("no verified HTTPS attempt for Git remote"))?;
            Transport::smart(remote, true, attempt)
        })
    }
    .expect("register verified HTTPS Git transport");
}

pub(super) fn run<T>(
    url: &str,
    credential: &Credential,
    deadline: Option<FetchDeadline>,
    control: Option<&OperationControl>,
    op: impl FnOnce(&str) -> Result<T, git2::Error>,
) -> Result<T, git2::Error> {
    let Credential::Verified(verified) = credential else {
        return op(url);
    };
    let AttemptCheck::Provider { .. } = &verified.check else {
        return op(url);
    };
    let Credential::Token { token, auth_scheme } = verified.credential.as_ref() else {
        return Err(policy_error("verified HTTPS route requires a Git token"));
    };
    let endpoint = url::Url::parse(url).map_err(|_| policy_error("invalid HTTPS remote"))?;
    if endpoint.scheme() != "https" || url != verified.endpoint {
        return Err(policy_error(
            "Git transport route differs from verified HTTPS endpoint",
        ));
    }
    let virtual_url = format!("unc-{url}");
    let attempt = Attempt {
        virtual_url: virtual_url.clone(),
        endpoint,
        client: client(url)?,
        token: token.clone(),
        username: auth_scheme.git_username(),
        handle: Handle::try_current()
            .map_err(|_| policy_error("Git HTTPS requires the runtime executor"))?,
        deadline: match (deadline, control) {
            (Some(d), Some(c)) => d.0.min(c.deadline),
            (Some(d), None) => d.0,
            (None, Some(c)) => c.deadline,
            (None, None) => return Err(policy_error("missing Git HTTPS deadline")),
        },
        control: control.cloned(),
    };
    struct ClearAttempt;
    impl Drop for ClearAttempt {
        fn drop(&mut self) {
            ATTEMPT.with(|slot| slot.borrow_mut().take());
        }
    }
    ATTEMPT.with(|slot| {
        let mut slot = slot.borrow_mut();
        if slot.is_some() {
            return Err(policy_error("nested Git HTTPS attempt"));
        }
        *slot = Some(attempt);
        Ok(())
    })?;
    let _clear = ClearAttempt;
    op(&virtual_url)
}

fn client(url: &str) -> Result<reqwest::Client, git2::Error> {
    let socket_timeout = Duration::from_millis(super::SOCKET_TIMEOUT_MS as u64);
    let mut builder = reqwest::Client::builder()
        .https_only(true)
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .no_proxy()
        .connect_timeout(socket_timeout)
        .read_timeout(socket_timeout)
        .user_agent("unc-runtime Git");
    if let Some(proxy) = super::proxy_for(super::origin_of(url).as_ref()) {
        builder = builder.proxy(
            reqwest::Proxy::https(proxy)
                .map_err(|_| policy_error("invalid runtime HTTPS proxy configuration"))?,
        );
    }
    let add_bundle = |builder: reqwest::ClientBuilder,
                      path: &Path|
     -> Result<reqwest::ClientBuilder, git2::Error> {
        let pem =
            std::fs::read(path).map_err(|_| policy_error("cannot read Git HTTPS CA bundle"))?;
        let roots = reqwest::Certificate::from_pem_bundle(&pem)
            .map_err(|_| policy_error("invalid Git HTTPS CA bundle"))?;
        if roots.is_empty() {
            return Err(policy_error("empty Git HTTPS CA bundle"));
        }
        Ok(roots
            .into_iter()
            .fold(builder, |builder, root| builder.add_root_certificate(root)))
    };
    if let Some(file) = super::env_first(&["GIT_SSL_CAINFO"]) {
        builder = add_bundle(builder, Path::new(&file))?;
    }
    if let Some(dir) = super::env_first(&["GIT_SSL_CAPATH"]) {
        let entries = std::fs::read_dir(dir)
            .map_err(|_| policy_error("cannot read Git HTTPS CA directory"))?;
        for entry in entries {
            let path = entry
                .map_err(|_| policy_error("cannot read Git HTTPS CA directory entry"))?
                .path();
            // Match OpenSSL's subject-hash entry naming. Unmanaged files and
            // revocation lists are not CA roots.
            let hashed_ca_entry = path
                .file_name()
                .and_then(|name| name.to_str())
                .and_then(|name| name.split_once('.'))
                .is_some_and(|(hash, index)| {
                    hash.len() == 8
                        && hash
                            .bytes()
                            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
                        && !index.is_empty()
                        && index.bytes().all(|b| b.is_ascii_digit())
                });
            if hashed_ca_entry && path.is_file() {
                if let Ok(pem) = std::fs::read(&path) {
                    if let Ok(roots) = reqwest::Certificate::from_pem_bundle(&pem) {
                        for root in roots {
                            builder = builder.add_root_certificate(root);
                        }
                    }
                }
            }
        }
    }
    builder
        .build()
        .map_err(|_| policy_error("cannot build verified HTTPS Git client"))
}

impl SmartSubtransport for Attempt {
    fn action(
        &self,
        url: &str,
        action: Service,
    ) -> Result<Box<dyn SmartSubtransportStream>, git2::Error> {
        if url != self.virtual_url || !self.active() {
            return Err(policy_error(
                "Git HTTPS attempt route changed or deadline expired",
            ));
        }
        let (service, advertise) = match action {
            Service::UploadPackLs => ("git-upload-pack", true),
            Service::UploadPack => ("git-upload-pack", false),
            Service::ReceivePackLs => ("git-receive-pack", true),
            Service::ReceivePack => ("git-receive-pack", false),
        };
        let suffix = if advertise { "info/refs" } else { service };
        // Build on the verified URL, not on request or response data. URL
        // construction preserves path encoding and appends the RPC suffix.
        let mut endpoint = self.endpoint.clone();
        let path = format!("{}/{}", endpoint.path().trim_end_matches('/'), suffix);
        endpoint.set_path(&path);
        if advertise {
            endpoint.query_pairs_mut().append_pair("service", service);
        }
        let media = format!(
            "application/x-{service}-{}",
            if advertise { "advertisement" } else { "result" }
        );
        let mut request = self
            .client
            .request(
                if advertise {
                    reqwest::Method::GET
                } else {
                    reqwest::Method::POST
                },
                endpoint,
            )
            .header(reqwest::header::ACCEPT, &media)
            .basic_auth(self.username, Some(self.token.as_str()))
            .timeout(self.deadline.saturating_duration_since(Instant::now()));
        let body = if advertise {
            None
        } else {
            let (send, receive) = mpsc::channel::<Bytes>(4);
            let stream = futures_util::stream::unfold(receive, |mut receive| async {
                receive
                    .recv()
                    .await
                    .map(|b| (Ok::<_, io::Error>(b), receive))
            });
            request = request
                .header(
                    reqwest::header::CONTENT_TYPE,
                    format!("application/x-{service}-request"),
                )
                .body(reqwest::Body::wrap_stream(stream));
            Some(send)
        };
        let attempt = self.clone();
        let pending = self.handle.spawn(async move {
            let response = attempt.wait(request.send()).await?;
            let status = response.status();
            if status.is_redirection() {
                return Err(io::Error::other("Git HTTPS redirect refused"));
            }
            if status != reqwest::StatusCode::OK {
                return Err(io::Error::other(format!(
                    "unexpected http status code: {}",
                    status.as_u16()
                )));
            }
            if response
                .headers()
                .get(reqwest::header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .and_then(|v| v.split(';').next())
                != Some(media.as_str())
            {
                return Err(io::Error::other("unexpected Git HTTPS response media type"));
            }
            Ok(response)
        });
        Ok(Box::new(RpcStream {
            attempt: self.clone(),
            body,
            pending: Some(pending),
            response: None,
            buffer: Bytes::new(),
        }))
    }

    fn close(&self) -> Result<(), git2::Error> {
        Ok(())
    }
}

impl Attempt {
    fn active(&self) -> bool {
        Instant::now() < self.deadline && self.control.as_ref().is_none_or(OperationControl::active)
    }

    async fn wait<T>(
        &self,
        future: impl Future<Output = Result<T, reqwest::Error>>,
    ) -> io::Result<T> {
        tokio::pin!(future);
        loop {
            if !self.active() {
                return Err(io::Error::new(
                    io::ErrorKind::TimedOut,
                    "Git HTTPS deadline or cancellation",
                ));
            }
            tokio::select! {
                result = &mut future => return result.map_err(|error| {
                    let mut cause = std::error::Error::source(&error);
                    while let Some(inner) = cause {
                        if inner.to_string().to_ascii_lowercase().contains("certificate") {
                            return io::Error::other("Git HTTPS certificate validation failed");
                        }
                        cause = inner.source();
                    }
                    if error.is_timeout() {
                        io::Error::new(io::ErrorKind::TimedOut, "Git HTTPS operation timed out")
                    } else {
                        io::Error::other("Git HTTPS connection reset or transport failed")
                    }
                }),
                () = tokio::time::sleep(Duration::from_millis(50)) => {}
            }
        }
    }
}

struct RpcStream {
    attempt: Attempt,
    body: Option<mpsc::Sender<Bytes>>,
    pending: Option<JoinHandle<io::Result<reqwest::Response>>>,
    response: Option<reqwest::Response>,
    buffer: Bytes,
}

impl Write for RpcStream {
    fn write(&mut self, data: &[u8]) -> io::Result<usize> {
        if !self.attempt.active() {
            return Err(io::Error::new(
                io::ErrorKind::TimedOut,
                "Git HTTPS deadline or cancellation",
            ));
        }
        let body = self
            .body
            .as_ref()
            .ok_or_else(|| io::Error::other("Git HTTPS stream is not writable"))?;
        let data = &data[..data.len().min(64 * 1024)];
        if body.blocking_send(Bytes::copy_from_slice(data)).is_err() {
            // Recover an early HTTP refusal instead of losing it to BrokenPipe.
            self.response()?;
            return Err(io::Error::other(
                "Git HTTPS response closed the request body",
            ));
        }
        Ok(data.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

impl RpcStream {
    fn response(&mut self) -> io::Result<()> {
        self.body.take();
        if let Some(pending) = self.pending.take() {
            self.response = Some(
                self.attempt
                    .handle
                    .block_on(pending)
                    .map_err(|_| io::Error::other("Git HTTPS request task stopped"))??,
            );
        }
        Ok(())
    }
}

impl Read for RpcStream {
    fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
        if out.is_empty() {
            return Ok(0);
        }
        self.response()?;
        while self.buffer.is_empty() {
            let response = self
                .response
                .as_mut()
                .ok_or_else(|| io::Error::other("missing Git HTTPS response"))?;
            let Some(chunk) = self
                .attempt
                .handle
                .block_on(self.attempt.wait(response.chunk()))?
            else {
                return Ok(0);
            };
            self.buffer = chunk;
        }
        let read = out.len().min(self.buffer.len());
        self.buffer.copy_to_slice(&mut out[..read]);
        Ok(read)
    }
}

impl Drop for RpcStream {
    fn drop(&mut self) {
        if let Some(pending) = self.pending.take() {
            pending.abort();
            let _ = self.attempt.handle.block_on(pending);
        }
    }
}
