//! Runtime-owned local provider servers. The caller owns an entire provider
//! batch; neither request IO nor process teardown borrows conversation state.

use std::{
    ffi::{OsStr, OsString},
    io,
    process::Stdio,
    time::Duration,
};

use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio::{
    io::{AsyncRead, AsyncReadExt},
    process::Child,
    sync::mpsc,
    task::JoinHandle,
};
use tokio_tungstenite::{tungstenite::Message, MaybeTlsStream, WebSocketStream};

use crate::agent_env::{agent_base_env, provider_homes, ProviderHomes};

const LISTEN_TIMEOUT: Duration = Duration::from_secs(15);
const CONNECT_TIMEOUT: Duration = crate::http_timeouts::HTTP_CONNECT_TIMEOUT;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(10);
const REAP_TIMEOUT: Duration = Duration::from_secs(2);
const MAX_BANNER_LINE: usize = 4096;

#[derive(Debug, thiserror::Error)]
pub enum ServerError {
    #[error("could not start provider server: {0}")]
    Spawn(io::Error),
    #[error("provider server did not announce a loopback listener")]
    Listen,
    #[error("provider server connect failed")]
    Connect,
    #[error("provider request timed out")]
    Timeout,
    #[error("provider request or response transport failed")]
    Transport,
    #[error("invalid provider response")]
    InvalidResponse,
    #[error("provider RPC error {code}")]
    Rpc { code: i64, message: String },
}

impl ServerError {
    pub fn binary_missing(&self) -> bool {
        matches!(self, Self::Spawn(error) if error.kind() == io::ErrorKind::NotFound)
    }
}

struct Process {
    child: Child,
    group: Option<nix::unistd::Pid>,
    readers: Vec<JoinHandle<()>>,
}

impl Process {
    async fn start(
        program: &OsStr,
        args: &[OsString],
        env: Vec<(OsString, OsString)>,
        prefix: &'static str,
        suffix: &'static str,
    ) -> Result<(Self, u16), ServerError> {
        let mut cmd = crate::sandbox::tokio_tool_command(program);
        crate::priority::Tier::Harness.apply_tokio(&mut cmd);
        cmd.args(args)
            .env_clear()
            .envs(env)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .stdin(Stdio::null())
            .process_group(0)
            .kill_on_drop(true);
        let child = cmd.spawn().map_err(ServerError::Spawn)?;
        let mut process = Self {
            group: child.id().map(|pid| nix::unistd::Pid::from_raw(pid as i32)),
            child,
            readers: Vec::new(),
        };
        let (tx, mut rx) = mpsc::channel(1);
        let stdout = process.child.stdout.take().ok_or(ServerError::Listen)?;
        let stderr = process.child.stderr.take().ok_or(ServerError::Listen)?;
        process.readers.push(tokio::spawn(read_banner(
            stdout,
            tx.clone(),
            prefix,
            suffix,
        )));
        process
            .readers
            .push(tokio::spawn(read_banner(stderr, tx, prefix, suffix)));
        match tokio::time::timeout(LISTEN_TIMEOUT, rx.recv()).await {
            Ok(Some(port)) => Ok((process, port)),
            _ => {
                process.close().await;
                Err(ServerError::Listen)
            }
        }
    }

    fn terminate(&mut self) {
        if let Some(group) = self.group.take() {
            let _ = nix::sys::signal::killpg(group, nix::sys::signal::Signal::SIGKILL);
        }
        for reader in &self.readers {
            reader.abort();
        }
    }

    async fn close(mut self) {
        self.terminate();
        let _ = tokio::time::timeout(REAP_TIMEOUT, self.child.wait()).await;
    }
}

impl Drop for Process {
    fn drop(&mut self) {
        self.terminate();
    }
}

fn banner_port(line: &[u8], prefix: &str, suffix: &str) -> Option<u16> {
    let line = std::str::from_utf8(line).ok()?;
    let (_, address) = line.split_once(prefix)?;
    let address = address.trim();
    let port = address
        .strip_prefix("http://127.0.0.1:")?
        .strip_suffix(suffix)?;
    port.parse().ok().filter(|port| *port != 0)
}

/// Retain only enough of a line to recognize a banner, then keep draining the
/// pipe. Provider output can contain user text and is never logged here.
async fn read_banner(
    mut source: impl AsyncRead + Unpin,
    tx: mpsc::Sender<u16>,
    prefix: &'static str,
    suffix: &'static str,
) {
    let mut buffer = [0; MAX_BANNER_LINE];
    let mut line = Vec::with_capacity(MAX_BANNER_LINE);
    let mut overlong = false;
    while let Ok(count @ 1..) = source.read(&mut buffer).await {
        for &byte in &buffer[..count] {
            if byte == b'\n' {
                if !overlong {
                    if let Some(port) = banner_port(&line, prefix, suffix) {
                        let _ = tx.try_send(port);
                    }
                }
                line.clear();
                overlong = false;
            } else if line.len() < MAX_BANNER_LINE {
                line.push(byte);
            } else {
                overlong = true;
            }
        }
    }
}

pub struct CodexServer {
    process: Process,
    socket: WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>,
    next_id: u64,
}

impl CodexServer {
    pub async fn start() -> Result<Self, ServerError> {
        Self::start_with(OsStr::new("codex"), &provider_homes(), agent_base_env(&[])).await
    }

    pub(crate) async fn start_with(
        binary: &OsStr,
        homes: &ProviderHomes,
        env: Vec<(OsString, OsString)>,
    ) -> Result<Self, ServerError> {
        let args = ["app-server", "--listen", "ws://127.0.0.1:0", "-c"]
            .map(OsString::from)
            .into_iter()
            .chain(std::iter::once(homes.codex_sqlite_arg().into()))
            .collect::<Vec<_>>();
        let mut env = env;
        env.push(("CODEX_HOME".into(), homes.codex_home.as_os_str().into()));
        let (process, port) = Process::start(binary, &args, env, "readyz: ", "/readyz").await?;
        let url = format!("ws://127.0.0.1:{port}");
        let (socket, _) = match tokio::time::timeout(
            CONNECT_TIMEOUT,
            tokio_tungstenite::connect_async(url),
        )
        .await
        {
            Ok(Ok(socket)) => socket,
            _ => {
                process.close().await;
                return Err(ServerError::Connect);
            }
        };
        let mut server = Self {
            process,
            socket,
            next_id: 0,
        };
        let initialize = server
            .rpc(
                "initialize",
                json!({
                    "clientInfo": {"name": "unc-runtime", "version": env!("CARGO_PKG_VERSION")},
                    "capabilities": {"experimentalApi": true},
                }),
            )
            .await;
        if let Err(error) = initialize {
            server.close().await;
            return Err(error);
        }
        Ok(server)
    }

    pub async fn rpc(&mut self, method: &str, params: Value) -> Result<Value, ServerError> {
        self.rpc_with_timeout(method, params, REQUEST_TIMEOUT).await
    }

    pub(crate) async fn rpc_with_timeout(
        &mut self,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value, ServerError> {
        let id = self.next_id.to_string();
        self.next_id += 1;
        tokio::time::timeout(timeout, async {
            let request = json!({"id": id, "method": method, "params": params});
            self.socket
                .send(Message::Text(request.to_string().into()))
                .await
                .map_err(|_| ServerError::Transport)?;
            while let Some(frame) = self.socket.next().await {
                let frame = frame.map_err(|_| ServerError::Transport)?;
                let response: Value = match frame {
                    Message::Text(text) => serde_json::from_slice(text.as_bytes()),
                    Message::Binary(bytes) => serde_json::from_slice(&bytes),
                    Message::Ping(_) => {
                        self.socket
                            .flush()
                            .await
                            .map_err(|_| ServerError::Transport)?;
                        continue;
                    }
                    Message::Close(_) => return Err(ServerError::Transport),
                    _ => continue,
                }
                .map_err(|_| ServerError::InvalidResponse)?;
                if response["id"].as_str() != Some(&id) {
                    continue;
                }
                return match (response.get("result"), response.get("error")) {
                    (Some(result), None) => Ok(result.clone()),
                    (None, Some(error)) => Err(ServerError::Rpc {
                        code: error["code"].as_i64().ok_or(ServerError::InvalidResponse)?,
                        message: error["message"]
                            .as_str()
                            .ok_or(ServerError::InvalidResponse)?
                            .to_owned(),
                    }),
                    _ => Err(ServerError::InvalidResponse),
                };
            }
            Err(ServerError::Transport)
        })
        .await
        .map_err(|_| ServerError::Timeout)?
    }

    pub async fn close(self) {
        self.process.close().await;
    }
}

pub struct OpencodeServer {
    process: Process,
    client: reqwest::Client,
    port: u16,
}

impl OpencodeServer {
    pub async fn start() -> Result<Self, ServerError> {
        Self::start_with(
            OsStr::new("opencode"),
            &provider_homes(),
            agent_base_env(&[]),
        )
        .await
    }

    pub(crate) async fn start_with(
        binary: &OsStr,
        homes: &ProviderHomes,
        env: Vec<(OsString, OsString)>,
    ) -> Result<Self, ServerError> {
        let client = reqwest::Client::builder()
            .connect_timeout(CONNECT_TIMEOUT)
            .timeout(REQUEST_TIMEOUT)
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|_| ServerError::Connect)?;
        let args = ["serve", "--port", "0", "--hostname", "127.0.0.1"].map(OsString::from);
        let mut env = env;
        env.extend(
            homes
                .opencode_env()
                .map(|(key, value)| (key.into(), value.into())),
        );
        env.push(("OPENCODE_DISABLE_PROJECT_CONFIG".into(), "1".into()));
        let (process, port) =
            Process::start(binary, &args, env, "opencode server listening on ", "").await?;
        Ok(Self {
            process,
            client,
            port,
        })
    }

    pub async fn request(
        &self,
        method: reqwest::Method,
        route: &str,
    ) -> Result<reqwest::Response, ServerError> {
        self.request_with_timeout(method, route, REQUEST_TIMEOUT)
            .await
    }

    pub(crate) async fn request_with_timeout(
        &self,
        method: reqwest::Method,
        route: &str,
        timeout: Duration,
    ) -> Result<reqwest::Response, ServerError> {
        if !route.starts_with('/') {
            return Err(ServerError::InvalidResponse);
        }
        self.client
            .request(method, format!("http://127.0.0.1:{}{route}", self.port))
            .timeout(timeout)
            .send()
            .await
            .map_err(|error| {
                if error.is_timeout() {
                    ServerError::Timeout
                } else {
                    ServerError::Transport
                }
            })
    }

    #[cfg(test)]
    pub(crate) async fn create_session_fixture(
        &self,
        parent: Option<&str>,
    ) -> Result<String, ServerError> {
        let payload = parent.map_or_else(|| json!({}), |id| json!({"parentID": id}));
        let response = self
            .client
            .post(format!("http://127.0.0.1:{}/session", self.port))
            .json(&payload)
            .send()
            .await
            .map_err(|_| ServerError::Transport)?;
        if response.status() != reqwest::StatusCode::OK {
            return Err(ServerError::InvalidResponse);
        }
        let result: Value = response
            .json()
            .await
            .map_err(|_| ServerError::InvalidResponse)?;
        result["id"]
            .as_str()
            .map(str::to_owned)
            .ok_or(ServerError::InvalidResponse)
    }

    pub async fn close(self) {
        self.process.close().await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_loopback_provider_banner_supplies_an_endpoint() {
        let prefix = "readyz: ";
        let suffix = "/readyz";
        assert_eq!(
            banner_port(b"readyz: http://127.0.0.1:1234/readyz\r", prefix, suffix),
            Some(1234)
        );
        for line in [
            "readyz: http://192.0.2.1:1234/readyz",
            "readyz: http://127.0.0.1:0/readyz",
            "readyz: http://127.0.0.1:1234/another-path",
        ] {
            assert_eq!(banner_port(line.as_bytes(), prefix, suffix), None);
        }
    }
}
