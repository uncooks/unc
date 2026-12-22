use futures_util::{Sink, Stream};
use std::{
    pin::Pin,
    task::{Context, Poll},
};
use tokio::net::TcpStream;
use tokio_tungstenite::{
    tungstenite::{self, Message},
    WebSocketStream,
};
use unc_runtime::kbs::{
    client::{HandshakeAck, WrappedValue},
    envelope,
};

pub const KID: &str = "fixture-account-key";
pub fn account_private() -> zeroize::Zeroizing<[u8; 32]> {
    zeroize::Zeroizing::new([42; 32])
}
#[allow(dead_code)]
pub fn sealed(value: &str) -> serde_json::Value {
    sealed_for(
        value,
        envelope::SecretBinding::new("cli-auth", "codex", "input"),
    )
}
pub fn sealed_for(value: &str, binding: envelope::SecretBinding) -> serde_json::Value {
    static ENVELOPES: std::sync::OnceLock<
        std::sync::Mutex<std::collections::HashMap<String, serde_json::Value>>,
    > = std::sync::OnceLock::new();
    let cache_key = serde_json::to_string(&(value, &binding)).unwrap();
    let mut envelopes = ENVELOPES.get_or_init(Default::default).lock().unwrap();
    if let Some(envelope) = envelopes.get(&cache_key) {
        return envelope.clone();
    }
    let pk = envelope::public_key(&*account_private()).unwrap();
    let sealed = serde_json::to_value(
        envelope::SealedEnvelope::seal(&pk, KID, value.as_bytes(), binding).unwrap(),
    )
    .unwrap();
    envelopes.insert(cache_key, sealed.clone());
    sealed
}
pub fn ack_for(handshake: &serde_json::Value) -> HandshakeAck {
    let signal = &handshake["signal"];
    let admission = &signal["admission"];
    let id: uuid::Uuid = serde_json::from_value(signal["connectionId"].clone()).unwrap();
    let public = envelope::decode(admission["runtimePublicKey"].as_str().unwrap()).unwrap();
    let (enc, ct) = envelope::seal(
        &public,
        &[7; 32],
        envelope::POP_INFO,
        id.to_string().as_bytes(),
    )
    .unwrap();
    HandshakeAck {
        max_agent_file_bytes: 1_073_741_824,
        v: unc_runtime::wire::PROTOCOL_VERSION,
        kind: "handshakeAck".into(),
        connection_id: id,
        pop_challenge: Some(WrappedValue { enc, ct }),
        pop_challenge_jwe: None,
    }
}
pub fn seal_command(value: &mut serde_json::Value) {
    use envelope::{canonical_origin, canonical_server_url, ssh_origin, SecretBinding};
    fn field(value: &mut serde_json::Value, binding: SecretBinding) {
        if let Some(text) = value.as_str() {
            *value = sealed_for(text, binding);
        }
    }
    fn field_at(value: &mut serde_json::Value, name: &str, binding: SecretBinding) {
        if let Some(value) = value.get_mut(name) {
            field(value, binding);
        }
    }
    fn values(value: &mut serde_json::Value, purpose: &str, target: &str, prefix: &str) {
        if let Some(map) = value.as_object_mut() {
            for (name, value) in map {
                field(
                    value,
                    SecretBinding::new(purpose, target, &format!("{prefix}{name}")),
                );
            }
        }
    }
    fn git(value: &mut serde_json::Value, name: &str, ssh: bool) {
        let url = value["repoUrl"].as_str().unwrap_or("");
        let target = if ssh {
            ssh_origin(url)
        } else {
            canonical_origin(url)
        };
        if !ssh && target.is_err() && value[name].as_str() == Some("") {
            value.as_object_mut().unwrap().remove(name);
            return;
        }
        let target = target.unwrap_or_default();
        field_at(
            value,
            name,
            SecretBinding::new(if ssh { "ssh-key" } else { "git-token" }, &target, ""),
        );
    }
    fn servers(value: &mut serde_json::Value) {
        if let Some(servers) = value.as_object_mut() {
            for (alias, server) in servers {
                if alias == "unc" {
                    continue;
                }
                // Synthetic direct entries use an explicit integration route identity.
                if server.get("integrationId").is_none() {
                    server["integrationId"] = serde_json::json!(alias);
                }
                if server["transport"] == "stdio" {
                    let command = server["command"].as_str().unwrap_or_default();
                    let package = server["package"].as_str().unwrap_or_default();
                    let target = format!("mcp-stdio:{command}:{package}");
                    if let Some(env) = server.get_mut("env").and_then(|v| v.as_object_mut()) {
                        for (name, secret) in env {
                            field(secret, SecretBinding::new("mcp-env", &target, name));
                        }
                    }
                    continue;
                }
                let target =
                    canonical_server_url(server["url"].as_str().unwrap_or("")).unwrap_or_default();
                if let Some(auth) = server.get_mut("auth") {
                    field_at(
                        auth,
                        "bearer",
                        SecretBinding::new("mcp-bearer", &target, ""),
                    );
                    field_at(
                        auth,
                        "oauthAccess",
                        SecretBinding::new("mcp-oauth-access", &target, ""),
                    );
                    if let Some(headers) = auth.get_mut("headers").and_then(|v| v.as_object_mut()) {
                        for (name, secret) in headers {
                            field(
                                secret,
                                SecretBinding::new(
                                    "mcp-header",
                                    &target,
                                    &name.to_ascii_lowercase(),
                                ),
                            );
                        }
                    }
                }
            }
        }
    }
    let Some(command) = value.get_mut("command") else {
        return;
    };
    match command["type"].as_str().unwrap_or("") {
        "GitPush" | "RenewGitPushCredential" => {
            let origin = canonical_origin(command["repoUrl"].as_str().unwrap_or_default())
                .unwrap_or_default();
            if let Some(probe) = command.get_mut("probeCredential") {
                field_at(
                    probe,
                    "gitToken",
                    SecretBinding::new("git-token", &origin, ""),
                );
            }
            git(command, "gitToken", false);
        }
        "PrepareRepo" | "FetchRepo" | "RefreshWorktree" => git(command, "gitToken", false),
        "ProviderOp" => {
            git(command, "token", false);
            git(command, "existenceToken", false);
        }
        "GitPushSsh" => git(command, "sshPrivateKey", true),
        "SpawnAgent" => {
            if let Some(config) = command.get_mut("mcpConfig").and_then(|v| v.as_object_mut()) {
                config
                    .entry("mcpConfigRevision")
                    .or_insert(serde_json::json!(1));
            }
            if let Some(git_config) = command.get_mut("gitConfig") {
                git(git_config, "gitToken", false);
            }
            if let Some(repos) = command
                .get_mut("linkedRepos")
                .and_then(|v| v.as_array_mut())
            {
                for repo in repos {
                    git(repo, "gitToken", false);
                }
            }
            if let Some(env) = command.pointer_mut("/config/sealedEnv") {
                values(env, "runtime-env", "", "");
            }
            if let Some(entries) = command.pointer_mut("/mcpConfig/servers") {
                servers(entries);
            }
        }
        "UpdateMcpServers" => {
            if let Some(entries) = command.get_mut("servers") {
                servers(entries);
            }
        }
        "McpOAuthRefresh" => {
            let target = canonical_server_url(command["serverUrl"].as_str().unwrap()).unwrap();
            field_at(
                command,
                "refreshToken",
                SecretBinding::new("mcp-oauth-refresh", &target, ""),
            );
        }
        "AuthenticateCLI" => {
            let adapter = command["adapterType"].as_str().unwrap().to_owned();
            if let Some(v) = command.get_mut("credentials") {
                values(v, "cli-auth", &adapter, "credentials.");
            }
        }
        "ProvideAuthInput" => {
            let adapter = command["adapterType"].as_str().unwrap().to_owned();
            field_at(
                command,
                "input",
                SecretBinding::new("cli-auth", &adapter, "input"),
            );
        }
        "OpencodeAuth" => {
            if let Some(env) = command.as_object_mut().unwrap().remove("env") {
                command["sealedEnv"] = env;
            }
            if let Some(env) = command.get_mut("sealedEnv") {
                values(env, "runtime-env", "", "");
            }
            if let Some(op) = command.get_mut("op") {
                let provider = op["provider"].as_str().unwrap_or("").to_owned();
                for name in ["key", "code"] {
                    field_at(
                        op,
                        name,
                        SecretBinding::new("opencode-auth", &provider, name),
                    );
                }
                for name in ["inputs", "metadata"] {
                    if let Some(values_map) = op.get_mut(name) {
                        values(values_map, "opencode-auth", &provider, &format!("{name}."));
                    }
                }
            }
        }
        _ => {}
    }
}

/// Keeps test observers focused on signals while performing transport admission.
pub struct AdmittedSocket {
    inner: WebSocketStream<TcpStream>,
    pending: Option<Message>,
    observing: Option<Message>,
    flushing: bool,
    state: FakeKbs,
    token: Option<String>,
}
pub async fn accept(
    stream: TcpStream,
    state: FakeKbs,
) -> Result<AdmittedSocket, tungstenite::Error> {
    Ok(AdmittedSocket {
        inner: tokio_tungstenite::accept_async(stream).await?,
        pending: None,
        observing: None,
        flushing: false,
        state,
        token: None,
    })
}
impl Stream for AdmittedSocket {
    type Item = Result<Message, tungstenite::Error>;
    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        loop {
            if self.pending.is_some() {
                match Pin::new(&mut self.inner).poll_ready(cx) {
                    Poll::Pending => return Poll::Pending,
                    Poll::Ready(Err(error)) => return Poll::Ready(Some(Err(error))),
                    Poll::Ready(Ok(())) => {}
                }
                let message = self.pending.take().unwrap();
                if let Err(error) = Pin::new(&mut self.inner).start_send(message) {
                    return Poll::Ready(Some(Err(error)));
                }
                self.flushing = true;
            }
            if self.flushing {
                match Pin::new(&mut self.inner).poll_flush(cx) {
                    Poll::Pending => return Poll::Pending,
                    Poll::Ready(Err(error)) => return Poll::Ready(Some(Err(error))),
                    Poll::Ready(Ok(())) => self.flushing = false,
                }
            }
            if let Some(message) = self.observing.take() {
                return Poll::Ready(Some(Ok(message)));
            }
            let incoming = match Pin::new(&mut self.inner).poll_next(cx) {
                Poll::Pending => return Poll::Pending,
                Poll::Ready(item) => item,
            };
            if let Some(Ok(Message::Text(text))) = &incoming {
                let value: serde_json::Value = serde_json::from_str(text).unwrap_or_default();
                if value["kind"] == "admissionProof" {
                    assert_eq!(value["pop"], envelope::encode(&[7; 32]));
                    assert_eq!(value["admissionToken"].as_str(), self.token.as_deref());
                    continue;
                }
                if value["signal"]["type"] == "Handshake" {
                    let signal = &value["signal"];
                    assert!(signal.get("apiKey").is_none());
                    self.state.verify(signal);
                    self.token = Some(
                        signal["admission"]["admissionToken"]
                            .as_str()
                            .unwrap()
                            .into(),
                    );
                    self.pending = Some(Message::Text(
                        serde_json::to_string(&ack_for(&value)).unwrap().into(),
                    ));
                    self.observing = incoming.map(Result::unwrap);
                    continue;
                }
            }
            return Poll::Ready(incoming);
        }
    }
}
impl Sink<Message> for AdmittedSocket {
    type Error = tungstenite::Error;
    fn poll_ready(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
        Pin::new(&mut self.inner).poll_ready(cx)
    }
    fn start_send(mut self: Pin<&mut Self>, mut message: Message) -> Result<(), Self::Error> {
        if let Message::Text(text) = &message {
            if let Ok(mut value) = serde_json::from_str::<serde_json::Value>(text) {
                if value["kind"] == "command" {
                    seal_command(&mut value);
                    message = Message::Text(value.to_string().into());
                }
            }
        }
        Pin::new(&mut self.inner).start_send(message)
    }
    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
        Pin::new(&mut self.inner).poll_flush(cx)
    }
    fn poll_close(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
        Pin::new(&mut self.inner).poll_close(cx)
    }
}
impl AdmittedSocket {
    pub async fn close(
        &mut self,
        frame: Option<tungstenite::protocol::CloseFrame>,
    ) -> Result<(), tungstenite::Error> {
        self.inner.close(frame).await
    }
}

/// A per-control-plane HTTP broker. Tokens are unguessable JWT-shaped handles,
/// bound to the attested key; the map stands in for CP signature verification.
#[derive(Clone, Default)]
pub struct FakeKbs(std::sync::Arc<std::sync::Mutex<BrokerState>>);
#[derive(Default)]
struct BrokerState {
    sessions: std::collections::HashMap<String, (String, String)>,
    tokens: std::collections::HashMap<String, (String, String, u64)>,
    generation: u64,
    attests: usize,
    releases: usize,
    ttl: Option<u64>,
    deny_attestation: bool,
}
#[allow(dead_code)]
impl FakeKbs {
    pub fn counts(&self) -> (usize, usize) {
        let s = self.0.lock().unwrap();
        (s.attests, s.releases)
    }
    pub fn deny_attestation(&self) {
        self.0.lock().unwrap().deny_attestation = true;
    }
    pub fn rotate(&self) {
        self.0.lock().unwrap().generation += 1;
    }
    pub fn token_lifetime(&self, seconds: u64) {
        self.0.lock().unwrap().ttl = Some(seconds);
    }
    fn verify(&self, signal: &serde_json::Value) {
        let s = self.0.lock().unwrap();
        let (runtime, public, generation) = s
            .tokens
            .get(signal["admission"]["admissionToken"].as_str().unwrap())
            .expect("issued token");
        assert_eq!(runtime, signal["runtimeId"].as_str().unwrap());
        assert_eq!(
            public,
            signal["admission"]["runtimePublicKey"].as_str().unwrap()
        );
        assert_eq!(*generation, s.generation, "stale token must re-attest");
    }
    /// Multiplex HTTP admission and the WebSocket upgrade on one CP origin.
    pub async fn route(&self, mut stream: TcpStream) -> Option<TcpStream> {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let mut peek = [0; 32];
        let n = loop {
            let n = stream.peek(&mut peek).await.unwrap();
            if n == 0 || n >= 20 {
                break n;
            }
            tokio::time::sleep(std::time::Duration::from_millis(1)).await;
        };
        if !String::from_utf8_lossy(&peek[..n]).contains("/api/kbs/") {
            return Some(stream);
        }
        let mut bytes = Vec::new();
        let end = loop {
            let mut byte = [0];
            stream.read_exact(&mut byte).await.unwrap();
            bytes.push(byte[0]);
            assert!(bytes.len() <= 16 * 1024);
            if bytes.ends_with(b"\r\n\r\n") {
                break bytes.len();
            }
        };
        let headers = String::from_utf8(bytes).unwrap();
        let header = |name: &str| {
            headers.lines().skip(1).find_map(|line| {
                let (key, value) = line.split_once(':')?;
                key.eq_ignore_ascii_case(name)
                    .then(|| value.trim().to_owned())
            })
        };
        let len: usize = header("content-length")
            .unwrap_or_else(|| "0".into())
            .parse()
            .unwrap();
        assert!(end + len <= 16 * 1024);
        let mut body = vec![0; len];
        stream.read_exact(&mut body).await.unwrap();
        let body: serde_json::Value = serde_json::from_slice(&body).unwrap_or_default();
        let request = headers.lines().next().unwrap();
        let (status, response, cookie) =
            self.respond(request, &body, header("cookie"), header("authorization"));
        let response = response.to_string();
        let cookie = cookie.map(|c| format!("Set-Cookie: kbs-session-id={c}; HttpOnly; Path=/api/kbs/v0; SameSite=Strict\r\n")).unwrap_or_default();
        let reply = format!("HTTP/1.1 {status} Response\r\nContent-Type: application/json\r\nCache-Control: no-store\r\nConnection: close\r\n{cookie}Content-Length: {}\r\n\r\n{response}", response.len());
        stream.write_all(reply.as_bytes()).await.unwrap();
        None
    }
    fn respond(
        &self,
        request: &str,
        body: &serde_json::Value,
        cookie: Option<String>,
        auth: Option<String>,
    ) -> (u16, serde_json::Value, Option<String>) {
        use serde_json::json;
        let error = |code, name| (code, json!({"error":name}), None);
        let mut s = self.0.lock().unwrap();
        if request.starts_with("POST /api/kbs/v0/auth ") {
            assert_eq!(body["version"], "0.1.0");
            assert_eq!(body["tee"], "unc-software");
            let runtime = body["extra-params"]["runtimeId"]
                .as_str()
                .unwrap()
                .to_owned();
            let nonce = envelope::encode(&envelope::generate_keypair().1);
            let cookie = uuid::Uuid::new_v4().to_string();
            s.sessions.insert(cookie.clone(), (runtime, nonce.clone()));
            return (200, json!({"nonce":nonce,"extra-params":""}), Some(cookie));
        }
        if request.starts_with("POST /api/kbs/v0/attest ") {
            let session = cookie.and_then(|c| {
                c.strip_prefix("kbs-session-id=")
                    .and_then(|c| s.sessions.get(c))
                    .cloned()
            });
            let Some((runtime, nonce)) = session else {
                return error(401, "session_expired");
            };
            let evidence = &body["tee-evidence"];
            if s.deny_attestation
                || evidence["runtimeId"] != runtime
                || evidence["nonce"] != nonce
                || evidence["apiKey"] != "test-api-key"
            {
                return error(401, "unauthorized");
            }
            assert_eq!(body["tee-pubkey"]["kty"], "OKP");
            assert_eq!(body["tee-pubkey"]["crv"], "X25519");
            let public = body["tee-pubkey"]["x"].as_str().unwrap().to_owned();
            envelope::key_bytes(&public).unwrap();
            let exp = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_secs()
                + s.ttl.take().unwrap_or(86400);
            let token = format!(
                "e30.{}.{}",
                envelope::encode(json!({"exp":exp}).to_string().as_bytes()),
                uuid::Uuid::new_v4()
            );
            let generation = s.generation;
            s.tokens
                .insert(token.clone(), (runtime, public, generation));
            s.attests += 1;
            return (
                200,
                json!({"token":token,"accountId":"fixture-account"}),
                None,
            );
        }
        if request.starts_with("GET /api/kbs/v0/resource/fixture-account/account-key/current ") {
            let token = auth.and_then(|a| a.strip_prefix("Bearer ").map(str::to_owned));
            let Some((_, public, generation)) = token.and_then(|t| s.tokens.get(&t)).cloned()
            else {
                return error(401, "unauthorized");
            };
            if generation != s.generation {
                return error(409, "stale_admission");
            }
            let public = envelope::key_bytes(&public).unwrap();
            let (enc, ct) = envelope::seal(
                &*public,
                &*account_private(),
                envelope::RELEASE_INFO,
                KID.as_bytes(),
            )
            .unwrap();
            let mut keys = vec![
                json!({"kid":KID,"status":if generation == 0 { "active" } else { "retiring" },"publicKey":envelope::encode(&envelope::public_key(&*account_private()).unwrap()),"enc":enc,"ct":ct}),
            ];
            if generation > 0 {
                let private = [43; 32];
                let kid = format!("fixture-account-key-{generation}");
                let (enc, ct) =
                    envelope::seal(&*public, &private, envelope::RELEASE_INFO, kid.as_bytes())
                        .unwrap();
                keys.push(json!({"kid":kid,"status":"active","publicKey":envelope::encode(&envelope::public_key(&private).unwrap()),"enc":enc,"ct":ct}));
            }
            s.releases += 1;
            return (
                200,
                json!({"accountId":"fixture-account","keys":keys}),
                None,
            );
        }
        error(401, "unauthorized")
    }
}

#[allow(dead_code)]
pub async fn accept_from(listener: &tokio::net::TcpListener, state: &FakeKbs) -> AdmittedSocket {
    loop {
        let (stream, _) = listener.accept().await.unwrap();
        if let Some(stream) = state.route(stream).await {
            return accept(stream, state.clone()).await.unwrap();
        }
    }
}
