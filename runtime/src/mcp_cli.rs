//! Transport shared by shell-native agent CLIs: one
//! stateless JSON-RPC `tools/call` per invocation through the agent's MCP
//! proxy, tagged with an `x-unc-client` dialect.

use std::io::{self, Read, Write};
use std::os::unix::fs::OpenOptionsExt as _;
use std::path::Path;
use std::process::ExitCode;
use std::time::Duration;

use serde_json::{json, Value};

use crate::http_timeouts::MCP_RPC_TIMEOUT;

pub const PROTOCOL_VERSION: &str = "2024-11-05";
pub const CLIENT_HEADER: &str = "x-unc-client";
/// The agent's MCP proxy base, set for shell-native helpers.
pub const PROXY_URL_ENV: &str = "UNC_MCP_PROXY_URL";
const REFUSAL_MARK: &str = "unc/refusal";

#[derive(Debug, thiserror::Error)]
pub enum McpCliError {
    #[error("MCP proxy URL not configured; set UNC_MCP_PROXY_URL or pass --url <url>")]
    MissingUrl,
    #[error("HTTP error: {0}")]
    Http(#[from] reqwest::Error),
    #[error("MCP request failed with status {status}: {message}")]
    Status {
        status: reqwest::StatusCode,
        message: String,
    },
    #[error("MCP error: {0}")]
    Mcp(String),
    #[error("MCP error: {message}")]
    Tool { message: String, refused: bool },
    #[error("invalid MCP response: {0}")]
    InvalidResponse(String),
}

impl McpCliError {
    /// Only confirmed failures establish that a mutation did not run.
    pub fn outcome_unknown(&self) -> bool {
        match self {
            Self::MissingUrl | Self::Tool { refused: true, .. } => false,
            Self::Http(error) => !error.is_connect() && !error.is_builder(),
            Self::Status { status, .. } => !status.is_client_error(),
            _ => true,
        }
    }

    fn without_status_body(&self) -> String {
        match self {
            Self::Status { status, .. } => format!("MCP request failed with status {status}"),
            other => other.to_string(),
        }
    }
}

#[derive(Debug, thiserror::Error)]
pub enum CommandError {
    #[error("{0}")]
    Usage(String),
    #[error("{0}")]
    Input(String),
    #[error(transparent)]
    Transport(#[from] McpCliError),
    #[error("{}\nOutcome unknown. Do not repeat this command right away; it may still go through. {check}", .error.without_status_body())]
    Unknown { error: McpCliError, check: String },
    #[error("{}\nThe reply was lost. Pending input may already have been acknowledged. It is safe to run this command again.", .0.without_status_body())]
    TodoReplyLost(McpCliError),
    #[error("cannot write result: {0}")]
    Output(#[from] io::Error),
}

pub struct Call {
    name: &'static str,
    arguments: Value,
    timeout: Duration,
    recovery: Option<Recovery>,
}

enum Recovery {
    Check(String),
    RetryTodoGet,
}

impl Call {
    pub fn read(name: &'static str, arguments: Value) -> Self {
        Self {
            name,
            arguments,
            timeout: MCP_RPC_TIMEOUT,
            recovery: None,
        }
    }

    pub fn mutation(name: &'static str, arguments: Value, check: impl Into<String>) -> Self {
        Self {
            recovery: Some(Recovery::Check(check.into())),
            ..Self::read(name, arguments)
        }
    }

    pub fn todo_get(arguments: Value) -> Self {
        Self {
            recovery: Some(Recovery::RetryTodoGet),
            ..Self::read("get_todo", arguments)
        }
    }

    pub fn with_timeout(mut self, timeout: Duration) -> Self {
        self.timeout = timeout;
        self
    }
}

/// Run a CLI command, checking proxy configuration before reading any inputs.
pub async fn run(
    client: &str,
    url: Option<String>,
    make_call: impl FnOnce() -> Result<Call, CommandError>,
) -> Result<(), CommandError> {
    let base = url
        .or_else(|| env_url(&[PROXY_URL_ENV]))
        .ok_or(McpCliError::MissingUrl)?;
    let call = make_call()?;
    let text = call_tool_text_with_timeout(
        &mcp_endpoint(&base),
        client,
        call.name,
        call.arguments,
        call.timeout,
    )
    .await
    .map_err(|error| match call.recovery {
        Some(Recovery::Check(check)) if error.outcome_unknown() => {
            CommandError::Unknown { error, check }
        }
        Some(Recovery::RetryTodoGet) if error.outcome_unknown() => {
            CommandError::TodoReplyLost(error)
        }
        _ => CommandError::Transport(error),
    })?;
    let mut stdout = io::stdout().lock();
    stdout.write_all(text.as_bytes())?;
    if !text.ends_with('\n') {
        stdout.write_all(b"\n")?;
    }
    stdout.flush()?;
    Ok(())
}

pub fn parse_exit(client: &str, error: clap::Error, hint: Option<&str>) -> ExitCode {
    if error.use_stderr() {
        eprintln!("{client}: {error}");
        if let Some(hint) = hint {
            eprintln!("{hint}");
        }
        ExitCode::FAILURE
    } else {
        exit(client, error.print())
    }
}

pub fn exit(client: &str, result: Result<(), impl std::fmt::Display>) -> ExitCode {
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("{client}: {error}");
            ExitCode::FAILURE
        }
    }
}

/// Read a bounded UTF-8 body from a regular file, or from stdin for `-`.
pub fn read_body(path: &Path, max_bytes: usize) -> Result<String, CommandError> {
    let stdin = path == Path::new("-");
    let source = if stdin {
        "stdin".to_string()
    } else {
        format!("file {}", path.display())
    };
    let input_error =
        |error: io::Error| CommandError::Input(format!("cannot read {source}: {error}"));
    let mut bytes = Vec::new();
    let limit = max_bytes as u64 + 1;
    if stdin {
        io::stdin()
            .lock()
            .take(limit)
            .read_to_end(&mut bytes)
            .map_err(input_error)?;
    } else {
        let file = std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NONBLOCK)
            .open(path)
            .map_err(input_error)?;
        if !file.metadata().map_err(input_error)?.is_file() {
            return Err(CommandError::Input(format!(
                "{source} is not a regular file"
            )));
        }
        file.take(limit)
            .read_to_end(&mut bytes)
            .map_err(input_error)?;
    }
    if bytes.len() > max_bytes {
        return Err(CommandError::Input(format!(
            "{source} exceeds the {max_bytes}-byte limit"
        )));
    }
    String::from_utf8(bytes).map_err(|_| CommandError::Input(format!("{source} is not UTF-8")))
}

/// The first non-blank URL among `keys`.
pub fn env_url(keys: &[&str]) -> Option<String> {
    keys.iter()
        .find_map(|k| std::env::var(k).ok().filter(|v| !v.trim().is_empty()))
}

/// Resolve the JSON-RPC endpoint to POST to.
///
/// The CLIs talk only to the built-in `unc` MCP server, which lives at the
/// `/mcp` path. The runtime per-agent proxy is **path-preserving** (it forwards
/// `<upstream_origin> + <incoming path>`), and `UNC_MCP_PROXY_URL` is set to the
/// bare proxy *base* (`http://127.0.0.1:<port>`, no path) for shell-native helpers.
/// A POST to that bare base therefore forwards to the control-plane app root (an
/// HTML login page), not `/mcp`. So append `/mcp` here.
///
/// Idempotent: a base already ending in `/mcp` (e.g. an explicit
/// `--url https://host/mcp`) is left unchanged, and a trailing slash is trimmed.
pub fn mcp_endpoint(base: &str) -> String {
    let trimmed = base.trim_end_matches('/');
    if trimmed.ends_with("/mcp") {
        trimmed.to_string()
    } else {
        format!("{trimmed}/mcp")
    }
}

/// `Bearer <UNC_MCP_PROXY_TOKEN>`: the agent's MCP proxy rejects requests
/// without it.
pub fn proxy_authorization(token: Option<String>) -> Option<String> {
    token
        .map(|token| token.trim().to_string())
        .filter(|token| !token.is_empty())
        .map(|token| format!("Bearer {token}"))
}

/// One `tools/call` with the proxy bearer from the environment. Returns the
/// text of the first content item.
pub async fn call_tool_text(
    url: &str,
    client: &str,
    name: &str,
    arguments: Value,
) -> Result<String, McpCliError> {
    let authorization = proxy_authorization(std::env::var(crate::mcp_proxy::PROXY_TOKEN_ENV).ok());
    call_tool_text_with(url, client, authorization.as_deref(), name, arguments).await
}

pub async fn call_tool_text_with(
    url: &str,
    client: &str,
    authorization: Option<&str>,
    name: &str,
    arguments: Value,
) -> Result<String, McpCliError> {
    let http = crate::http_timeouts::finite_client(crate::http_timeouts::MCP_RPC_TIMEOUT)?;
    send_tool(http, url, client, authorization, name, arguments, false).await
}

/// One call with the given total and read-idle limits, without redirects or
/// automatic resends, for tools that may commit a mutation before replying.
pub async fn call_tool_text_with_timeout(
    url: &str,
    client: &str,
    name: &str,
    arguments: Value,
    timeout: Duration,
) -> Result<String, McpCliError> {
    let authorization = proxy_authorization(std::env::var(crate::mcp_proxy::PROXY_TOKEN_ENV).ok());
    let http = crate::http_timeouts::silent_finite_client_builder(timeout)
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .build()?;
    send_tool(
        http,
        url,
        client,
        authorization.as_deref(),
        name,
        arguments,
        true,
    )
    .await
}

async fn send_tool(
    http: reqwest::Client,
    url: &str,
    client: &str,
    authorization: Option<&str>,
    name: &str,
    arguments: Value,
    check_reply: bool,
) -> Result<String, McpCliError> {
    let id = uuid::Uuid::new_v4().to_string();
    let body = json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": "tools/call",
        "params": {
            "name": name,
            "arguments": arguments,
        },
    });
    let mut request = http
        .post(url)
        .header("content-type", "application/json")
        .header("accept", "application/json, text/event-stream")
        .header("mcp-protocol-version", PROTOCOL_VERSION)
        .header(CLIENT_HEADER, client);
    if let Some(value) = authorization {
        request = request.header("authorization", value);
    }
    let resp = request.json(&body).send().await?;
    let status = resp.status();
    if !status.is_success() {
        let message = resp
            .text()
            .await
            .ok()
            .and_then(|body| serde_json::from_str::<Value>(&body).ok())
            .as_ref()
            .and_then(server_error_message)
            .unwrap_or("request rejected")
            .to_string();
        return Err(McpCliError::Status { status, message });
    }
    let body = resp.text().await?;
    let value: Value = serde_json::from_str(&body)
        .map_err(|_| McpCliError::InvalidResponse("response is not JSON".into()))?;
    if let Some(err) = value.get("error") {
        let message = server_error_message(err).unwrap_or("unknown MCP error");
        return Err(McpCliError::Mcp(message.to_string()));
    }
    if check_reply
        && (value.get("jsonrpc").and_then(Value::as_str) != Some("2.0")
            || value.get("id").and_then(Value::as_str) != Some(id.as_str()))
    {
        return Err(McpCliError::InvalidResponse(
            "invalid JSON-RPC version or id".into(),
        ));
    }
    let result = value
        .get("result")
        .ok_or_else(|| McpCliError::InvalidResponse("missing result".into()))?;
    let item = result
        .get("content")
        .and_then(Value::as_array)
        .and_then(|c| c.first())
        .filter(|item| !check_reply || item.get("type").and_then(Value::as_str) == Some("text"));
    let text = item
        .and_then(|item| item.get("text"))
        .and_then(Value::as_str)
        .ok_or_else(|| McpCliError::InvalidResponse("missing text tool result".into()))?;
    let is_error = match result.get("isError") {
        Some(Value::Bool(value)) => *value,
        Some(_) if check_reply => {
            return Err(McpCliError::InvalidResponse(
                "isError must be a boolean".into(),
            ));
        }
        _ => false,
    };
    if is_error {
        let parsed = serde_json::from_str::<Value>(text).ok();
        let message = parsed
            .as_ref()
            .and_then(server_error_message)
            .or_else(|| text.strip_prefix("error: "))
            .unwrap_or("tool request failed")
            .to_string();
        let refused =
            result.get("_meta").and_then(|meta| meta.get(REFUSAL_MARK)) == Some(&Value::Bool(true));
        return Err(McpCliError::Tool { message, refused });
    }
    Ok(text.to_string())
}

/// Extract a diagnostic without displaying the server's response payload.
pub fn server_error_message(value: &Value) -> Option<&str> {
    value
        .get("message")
        .and_then(Value::as_str)
        .or_else(|| value.get("error").and_then(Value::as_str))
        .or_else(|| value.pointer("/error/message").and_then(Value::as_str))
        .or_else(|| value.as_str())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn tool_calls_carry_the_proxy_bearer_and_client_dialect() {
        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::<(String, String)>::new()));
        let record = seen.clone();
        let app = axum::Router::new().fallback(move |headers: axum::http::HeaderMap| {
            let record = record.clone();
            async move {
                let header = |name: &str| {
                    headers
                        .get(name)
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or_default()
                        .to_string()
                };
                record
                    .lock()
                    .unwrap()
                    .push((header("authorization"), header(CLIENT_HEADER)));
                (axum::http::StatusCode::FORBIDDEN, "")
            }
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/mcp", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.ok();
        });
        let authorization = proxy_authorization(Some("tok".into()));
        let _ =
            call_tool_text_with(&url, "workers", authorization.as_deref(), "x", json!({})).await;
        assert_eq!(
            *seen.lock().unwrap(),
            vec![("Bearer tok".to_string(), "workers".to_string())]
        );
        assert_eq!(proxy_authorization(Some(" ".into())), None);
        server.abort();
    }

    #[tokio::test]
    async fn server_failures_never_display_response_payloads() {
        use axum::http::StatusCode;

        let failure = |text: &str| {
            json!({"result": {"isError": true, "content": [{"type": "text", "text": text}]}})
                .to_string()
        };
        let cases = [
            (
                StatusCode::FORBIDDEN,
                json!({"error": {"message": "access denied"}, "private": "secret"}).to_string(),
                "access denied",
            ),
            (
                StatusCode::BAD_GATEWAY,
                json!({"private": "secret"}).to_string(),
                "request rejected",
            ),
            (StatusCode::OK, "{secret".into(), "response is not JSON"),
            (
                StatusCode::OK,
                json!({"private": "secret"}).to_string(),
                "missing result",
            ),
            (
                StatusCode::OK,
                json!({"result": {"private": "secret"}}).to_string(),
                "missing text tool result",
            ),
            (
                StatusCode::OK,
                json!({"error": {"message": "retry later", "private": "secret"}}).to_string(),
                "retry later",
            ),
            (
                StatusCode::OK,
                failure(r#"{"message":"conflict","private":"secret"}"#),
                "conflict",
            ),
            (
                StatusCode::OK,
                failure(r#"{"error":"refused","private":"secret"}"#),
                "refused",
            ),
            (
                StatusCode::OK,
                failure(r#"{"private":"secret"}"#),
                "tool request failed",
            ),
            (StatusCode::OK, failure("{secret"), "tool request failed"),
        ];
        for (status, body, expected) in cases {
            let app = axum::Router::new().fallback(move || {
                let body = body.clone();
                async move { (status, body) }
            });
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let url = format!("http://{}/mcp", listener.local_addr().unwrap());
            let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
            let diagnostic = call_tool_text_with(&url, "mem", None, "x", json!({}))
                .await
                .unwrap_err()
                .to_string();
            server.abort();
            assert!(diagnostic.contains(expected), "{diagnostic}");
            assert!(!diagnostic.contains("secret"), "{diagnostic}");
            assert!(!diagnostic.contains('{'), "{diagnostic}");
        }
    }

    #[test]
    fn mcp_endpoint_appends_mcp_to_bare_base() {
        assert_eq!(
            mcp_endpoint("http://127.0.0.1:36631"),
            "http://127.0.0.1:36631/mcp"
        );
    }

    #[test]
    fn mcp_endpoint_is_idempotent_for_existing_mcp_path() {
        assert_eq!(
            mcp_endpoint("https://unc.example.com/mcp"),
            "https://unc.example.com/mcp"
        );
    }

    #[test]
    fn mcp_endpoint_trims_trailing_slash_before_appending() {
        assert_eq!(
            mcp_endpoint("http://127.0.0.1:36631/"),
            "http://127.0.0.1:36631/mcp"
        );
        assert_eq!(
            mcp_endpoint("https://unc.example.com/mcp/"),
            "https://unc.example.com/mcp"
        );
    }
}
