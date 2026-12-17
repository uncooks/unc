use super::{
    error_body::{self, PublicCode},
    pat::Denial,
};
use crate::{
    kbs::SecretString,
    types::{GitProviderKind, ProviderResultFeature},
};
use futures_util::StreamExt;
use percent_encoding::{utf8_percent_encode, NON_ALPHANUMERIC};
use reqwest::{header::HeaderMap, Method, StatusCode};
use serde::Serialize;
use serde_json::Value;
use std::{
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc,
    },
    time::{Duration, Instant},
};
use url::Url;

pub(super) const MAX_PAGES: usize = 100;
const JSON_CAP: usize = 16 * 1024 * 1024;
pub(super) const LOG_CAP: usize = 4 * 1024 * 1024;
fn client(ca: Option<&Path>) -> std::result::Result<reqwest::Client, ProviderError> {
    let mut builder = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(10))
        .user_agent("unc-runtime");
    if let Some(path) = ca {
        let pem = std::fs::read(path)
            .map_err(|_| ProviderError::invalid("cannot read provider CA bundle"))?;
        let roots = reqwest::Certificate::from_pem_bundle(&pem)
            .map_err(|_| ProviderError::invalid("invalid provider CA bundle"))?;
        if roots.is_empty() {
            return Err(ProviderError::invalid("empty provider CA bundle"));
        }
        for cert in roots {
            builder = builder.add_root_certificate(cert);
        }
    }
    builder
        .build()
        .map_err(|_| ProviderError::invalid("cannot build provider HTTP client"))
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ProviderError {
    pub class: &'static str,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub http_status: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub diagnostic: Option<String>,
    #[serde(skip)]
    pub public_code_override: Option<PublicCode>,
}
impl ProviderError {
    pub(super) fn public_code(&self) -> PublicCode {
        self.public_code_override
            .unwrap_or_else(|| PublicCode::fallback(self.class, self.http_status))
    }

    pub fn invalid(message: &str) -> Self {
        Self {
            class: "invalid",
            message: message.into(),
            http_status: None,
            diagnostic: None,
            public_code_override: None,
        }
    }
    pub fn class(class: &'static str, message: &str) -> Self {
        Self {
            class,
            message: message.into(),
            http_status: None,
            diagnostic: None,
            public_code_override: None,
        }
    }
}
pub(super) type Result<T> = std::result::Result<T, ProviderError>;
pub(super) fn segment(value: &str) -> Result<String> {
    if value.is_empty()
        || value
            .split(['/', '\\'])
            .any(|part| matches!(part, "." | ".."))
        || value.chars().any(char::is_control)
    {
        return Err(ProviderError::invalid("invalid API path segment"));
    }
    Ok(utf8_percent_encode(value, NON_ALPHANUMERIC).to_string())
}
pub(super) fn path_segments(value: &str) -> Result<String> {
    value
        .split('/')
        .map(segment)
        .collect::<Result<Vec<_>>>()
        .map(|v| v.join("/"))
}
pub(super) fn string(value: &Value, name: &str) -> Result<String> {
    value
        .get(name)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .ok_or_else(|| ProviderError::invalid("provider response missing string"))
}
pub(super) fn id(value: &Value, name: &str) -> Result<String> {
    match value.get(name) {
        Some(Value::Number(n)) => Ok(n.to_string()),
        Some(Value::String(s)) if !s.is_empty() => Ok(s.clone()),
        _ => Err(ProviderError::invalid("provider response missing id")),
    }
}
pub(super) fn array(value: &Value) -> Result<&Vec<Value>> {
    value
        .as_array()
        .ok_or_else(|| ProviderError::invalid("provider response is not an array"))
}

pub(super) struct Reply {
    pub provider: GitProviderKind,
    pub status: StatusCode,
    pub headers: HeaderMap,
    pub bytes: Vec<u8>,
    pub truncated: bool,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum PatRequest {
    Repository,
    Identity,
    GitlabGroup,
    GitlabDirectMember,
    PublicCollaborator,
}

impl Reply {
    pub fn json(self) -> Result<Value> {
        self.check()?;
        serde_json::from_slice(&self.bytes)
            .map_err(|_| ProviderError::invalid("provider returned invalid JSON"))
    }
    pub fn message(&self, fallback: &str) -> String {
        fn flatten(value: &Value, parts: &mut Vec<String>) {
            match value {
                Value::String(value) => parts.push(value.clone()),
                Value::Array(values) => {
                    for value in values {
                        flatten(value, parts);
                    }
                }
                Value::Object(values) => {
                    for value in values.values() {
                        flatten(value, parts);
                    }
                }
                _ => {}
            }
        }
        let text = if let Ok(value) = serde_json::from_slice::<Value>(&self.bytes) {
            let mut parts = Vec::new();
            flatten(value.get("message").unwrap_or(&value), &mut parts);
            parts.join("; ")
        } else {
            String::from_utf8_lossy(&self.bytes).into_owned()
        };
        let stripped = strip_ansi_escapes::strip(text.as_bytes());
        let text = String::from_utf8_lossy(&stripped)
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");
        let text = if text.is_empty() {
            fallback.to_owned()
        } else {
            text.chars().take(300).collect()
        };
        String::from_utf8_lossy(&crate::redaction::redact_bytes(text.as_bytes())).into_owned()
    }
    pub fn is_rate_limited(&self) -> bool {
        self.status.as_u16() == 429
            || (self.status.as_u16() == 403
                && (self
                    .headers
                    .get("x-ratelimit-remaining")
                    .is_some_and(|h| h == "0")
                    || self.headers.contains_key("retry-after")
                    || serde_json::from_slice::<Value>(&self.bytes)
                        .ok()
                        .and_then(|v| v["message"].as_str().map(str::to_ascii_lowercase))
                        .is_some_and(|message| message.contains("secondary rate limit"))))
    }
    pub fn check(&self) -> Result<()> {
        if self.status.is_success() {
            return Ok(());
        }
        let status = self.status.as_u16();
        let class = match status {
            401 => "unauthorized",
            _ if self.is_rate_limited() => "rate_limited",
            403 => "forbidden",
            404 => "not_found",
            409 => "conflict",
            408 | 425 | 500..=599 => "transient",
            _ => "invalid",
        };
        Err(self.error(class, self.message(&format!("provider HTTP {status}"))))
    }

    pub(super) fn error(&self, class: &'static str, message: String) -> ProviderError {
        let status = self.status.as_u16();
        let (diagnostic, public_code) = error_body::parse(
            self.provider,
            &self.bytes,
            status,
            PublicCode::fallback(class, Some(status)),
        );
        if let Some(diagnostic) = diagnostic.as_ref() {
            tracing::warn!(http_status = status, error_class = class, %diagnostic, "forge HTTP request failed");
        }
        ProviderError {
            class,
            message,
            http_status: Some(status),
            diagnostic,
            public_code_override: Some(public_code),
        }
    }

    pub fn next_page(&self) -> Result<Option<usize>> {
        match self
            .headers
            .get("x-next-page")
            .and_then(|h| h.to_str().ok())
            .filter(|s| !s.is_empty())
        {
            None => Ok(None),
            Some(s) => s
                .parse::<usize>()
                .ok()
                .filter(|p| *p > 0 && *p <= MAX_PAGES)
                .map(Some)
                .ok_or_else(|| ProviderError::invalid("provider pagination limit exceeded")),
        }
    }
}
#[derive(Clone)]
pub(super) struct Transport {
    pub provider: GitProviderKind,
    pub(super) result_features: Vec<ProviderResultFeature>,
    pub project: String,
    pub repository_url: Url,
    pub owner: String,
    pub ca_bundle: Option<PathBuf>,
    pub base: Url,
    pub client: reqwest::Client,
    token: SecretString,
    auth_scheme: crate::types::GitAuthScheme,
    pub(super) deadline: Instant,
    #[cfg(test)]
    pub(super) clock: fn() -> Instant,
    mutated: Arc<AtomicBool>,
    body_budget: Arc<AtomicUsize>,
}
impl Transport {
    #[allow(
        clippy::too_many_arguments,
        reason = "Construction validates the credential binding, auth scheme, admission deadline and CA policy together."
    )]
    pub fn new(
        provider: GitProviderKind,
        repo_url: &str,
        bound_origin: &str,
        token: SecretString,
        auth_scheme: crate::types::GitAuthScheme,
        admitted: Instant,
        deadline_ms: u64,
        ca_bundle: Option<&Path>,
        host: bool,
    ) -> Result<Self> {
        if !auth_scheme.matches_provider(provider) {
            return Err(ProviderError::invalid("authScheme does not match provider"));
        }
        crate::redaction::register(token.as_bytes()).map_err(|_| {
            ProviderError::class(
                crate::redaction::CAPACITY_ERROR_CODE,
                crate::redaction::CAPACITY_ERROR_MESSAGE,
            )
        })?;
        let canonical = crate::kbs::envelope::canonical_server_url(repo_url)
            .map_err(|_| ProviderError::invalid("invalid repository URL"))?;
        let url =
            Url::parse(&canonical).map_err(|_| ProviderError::invalid("invalid repository URL"))?;
        let origin = url.origin().ascii_serialization();
        if !crate::kbs::envelope::same_git_origin(&origin, bound_origin) {
            return Err(ProviderError::invalid(
                "repository origin does not match credential binding",
            ));
        }
        let path = url.path().trim_matches('/');
        let path = if path.to_ascii_lowercase().ends_with(".git") {
            &path[..path.len() - 4]
        } else {
            path
        };
        if host {
            // Host operations name no repository: a bare origin and root API paths only.
            if !path.is_empty() {
                return Err(ProviderError::invalid(
                    "host operation requires a bare origin",
                ));
            }
            let api_base = match provider {
                GitProviderKind::Github => {
                    if url.as_str() != "https://github.com/" {
                        return Err(ProviderError::invalid(
                            "GitHub host operation requires https://github.com",
                        ));
                    }
                    "https://api.github.com".to_owned()
                }
                GitProviderKind::Gitlab => format!("{origin}/api/v4"),
            };
            let base = Url::parse(&api_base)
                .map_err(|_| ProviderError::invalid("invalid provider API base"))?;
            return Ok(Self {
                provider,
                result_features: Vec::new(),
                repository_url: url.clone(),
                project: String::new(),
                owner: String::new(),
                ca_bundle: ca_bundle.map(Path::to_path_buf),
                base,
                client: client(ca_bundle)?,
                token,
                auth_scheme,
                deadline: admitted
                    .checked_add(Duration::from_millis(deadline_ms.min(120_000)))
                    .unwrap_or(admitted),
                #[cfg(test)]
                clock: Instant::now,
                mutated: Arc::new(AtomicBool::new(false)),
                body_budget: Arc::new(AtomicUsize::new(64 * 1024 * 1024)),
            });
        }
        let parts = path.split('/').collect::<Vec<_>>();
        if parts.len() < 2
            || parts
                .iter()
                .any(|p| p.is_empty() || matches!(*p, "." | ".."))
        {
            return Err(ProviderError::invalid("repository requires owner and name"));
        }
        let (base, project) = match provider {
            GitProviderKind::Github => {
                if !matches!(url.host_str(), Some("github.com" | "www.github.com"))
                    || url.port().is_some()
                    || url.scheme() != "https"
                {
                    return Err(ProviderError::invalid(
                        "GitHub requires https://github.com repository URL",
                    ));
                }
                (
                    "https://api.github.com".into(),
                    format!("repos/{}/{}", segment(parts[0])?, segment(parts[1])?),
                )
            }
            GitProviderKind::Gitlab => (
                format!("{origin}/api/v4"),
                format!("projects/{}", segment(path)?),
            ),
        };
        let base =
            Url::parse(&base).map_err(|_| ProviderError::invalid("invalid provider API base"))?;
        Ok(Self {
            provider,
            result_features: Vec::new(),
            repository_url: url.clone(),
            project,
            owner: parts[0].into(),
            ca_bundle: ca_bundle.map(Path::to_path_buf),
            base,
            client: client(ca_bundle)?,
            token,
            auth_scheme,
            deadline: admitted
                .checked_add(Duration::from_millis(deadline_ms.min(120_000)))
                .unwrap_or(admitted),
            #[cfg(test)]
            clock: Instant::now,
            mutated: Arc::new(AtomicBool::new(false)),
            body_budget: Arc::new(AtomicUsize::new(64 * 1024 * 1024)),
        })
    }
    /// Verify the mutable path, then address all repository requests by immutable id.
    /// Clones share mutation state, response budget, and the original deadline.
    pub(super) async fn bind_repository(&self, expected: &str) -> Result<Self> {
        self.bind_repository_at_path(expected, None).await
    }

    async fn bind_repository_at_path(&self, expected: &str, path: Option<&str>) -> Result<Self> {
        if expected.is_empty()
            || expected.len() > 20
            || expected.starts_with('0')
            || !expected.bytes().all(|c| c.is_ascii_digit())
        {
            return Err(ProviderError::invalid("invalid expected repository id"));
        }
        let repository = self.get("", &[]).await?;
        let exact_path_matches = match (self.provider, path) {
            (GitProviderKind::Github, Some(path)) => {
                string(&repository, "full_name")?.eq_ignore_ascii_case(path)
            }
            (GitProviderKind::Gitlab, Some(path)) => {
                string(&repository, "path_with_namespace")? == path
            }
            (_, None) => true,
        };
        if !exact_path_matches || id(&repository, "id")? != expected {
            return Err(ProviderError::class(
                "repository_identity_mismatch",
                "repository identity does not match frozen authority",
            ));
        }
        let mut bound = self.clone();
        bound.project = match self.provider {
            GitProviderKind::Github => format!("repositories/{expected}"),
            GitProviderKind::Gitlab => format!("projects/{expected}"),
        };
        Ok(bound)
    }

    /// Registration compensation has a separate, bounded budget after admission expires.
    pub(super) fn webhook_cleanup(&self) -> Self {
        #[cfg(test)]
        let now = (self.clock)();
        #[cfg(not(test))]
        let now = Instant::now();
        Self {
            provider: self.provider,
            result_features: Vec::new(),
            repository_url: self.repository_url.clone(),
            project: self.project.clone(),
            owner: self.owner.clone(),
            ca_bundle: self.ca_bundle.clone(),
            base: self.base.clone(),
            client: self.client.clone(),
            token: self.token.clone(),
            auth_scheme: self.auth_scheme,
            deadline: now + Duration::from_secs(5),
            #[cfg(test)]
            clock: self.clock,
            mutated: Arc::new(AtomicBool::new(false)),
            body_budget: Arc::new(AtomicUsize::new(64 * 1024 * 1024)),
        }
    }

    pub fn remaining(&self) -> Result<Duration> {
        #[cfg(test)]
        let now = (self.clock)();
        #[cfg(not(test))]
        let now = Instant::now();
        self.deadline
            .checked_duration_since(now)
            .filter(|d| !d.is_zero())
            .ok_or_else(|| self.deadline_error())
    }
    fn deadline_error(&self) -> ProviderError {
        ProviderError::class(
            if self.mutated.load(Ordering::Relaxed) {
                "ambiguous"
            } else {
                "deadline"
            },
            "provider operation deadline exceeded",
        )
    }
    /// Whether a mutating request has started on this transport.
    pub fn mutation_started(&self) -> bool {
        self.mutated.load(Ordering::Relaxed)
    }
    /// A clone for an optional read that leaves the rest of the budget to the
    /// operation: its deadline is at most `cap`, and at most a third of what
    /// remains.
    pub(super) fn capped(&self, cap: Duration) -> Result<Transport> {
        let remaining = self.remaining()?;
        let mut probe = self.clone();
        probe.deadline = self.now() + cap.min(remaining / 3);
        Ok(probe)
    }
    fn now(&self) -> Instant {
        #[cfg(test)]
        return (self.clock)();
        #[cfg(not(test))]
        Instant::now()
    }
    pub fn uncertain(&self, error: ProviderError) -> ProviderError {
        if self.mutated.load(Ordering::Relaxed) && matches!(error.class, "deadline" | "transient") {
            ProviderError {
                class: "ambiguous",
                ..error
            }
        } else {
            error
        }
    }
    pub fn url(&self, suffix: &str, query: &[(&str, &str)], root: bool) -> Result<Url> {
        if !suffix.is_empty()
            && (!suffix.starts_with('/')
                || suffix.contains('?')
                || suffix.contains('#')
                || suffix.contains('\\'))
        {
            return Err(ProviderError::invalid("invalid provider API path"));
        }
        for part in suffix.split('/').filter(|p| !p.is_empty()) {
            let decoded = percent_encoding::percent_decode_str(part)
                .decode_utf8()
                .map_err(|_| ProviderError::invalid("invalid API encoding"))?;
            if matches!(decoded.as_ref(), "." | "..") {
                return Err(ProviderError::invalid("API path escapes repository"));
            }
        }
        if !root && self.project.is_empty() {
            return Err(ProviderError::invalid(
                "host operation requires a root API path",
            ));
        }
        let prefix = if root {
            String::new()
        } else {
            format!("/{}", self.project)
        };
        let mut url = Url::parse(&format!(
            "{}{prefix}{suffix}",
            self.base.as_str().trim_end_matches('/')
        ))
        .map_err(|_| ProviderError::invalid("invalid provider API URL"))?;
        if url.origin() != self.base.origin() {
            return Err(ProviderError::invalid("provider API origin escape"));
        }
        if !query.is_empty() {
            url.query_pairs_mut().extend_pairs(query.iter().copied());
        }
        Ok(url)
    }
    #[allow(
        clippy::too_many_arguments,
        reason = "Forge endpoints select request routing, media type and response limits per operation."
    )]
    pub async fn request(
        &self,
        method: Method,
        suffix: &str,
        query: &[(&str, &str)],
        body: Option<Value>,
        root: bool,
        accept: Option<&str>,
        logs: bool,
    ) -> Result<Reply> {
        let response = self.send(method, suffix, query, body, root, accept).await?;
        self.read_response(response, logs).await
    }

    /// Held inventory needs the refusal status, never an error body.
    pub(super) async fn inventory_page(&self, path: &str, query: &[(&str, &str)]) -> Result<Reply> {
        let response = self
            .send(Method::GET, path, query, None, true, None)
            .await?;
        let status = response.status();
        if status.is_client_error() || status.is_server_error() {
            return Ok(Reply {
                provider: self.provider,
                status,
                headers: response.headers().clone(),
                bytes: Vec::new(),
                truncated: false,
            });
        }
        self.read_response(response, false).await
    }

    pub(super) fn is_classic_github_pat(&self) -> bool {
        self.token
            .as_str()
            .strip_prefix("ghp_")
            .is_some_and(|suffix| !suffix.is_empty())
    }

    /// Keep forge response content out of the generic diagnostic paths.
    pub(super) async fn pat_get(
        &self,
        suffix: &str,
        root: bool,
        purpose: PatRequest,
    ) -> std::result::Result<Reply, Denial> {
        if self.repository_url.scheme() != "https"
            || self.auth_scheme == crate::types::GitAuthScheme::GitlabOauth
        {
            return Err(Denial::Unverified);
        }
        let accept =
            (self.provider == GitProviderKind::Github).then_some("application/vnd.github+json");
        let query = if purpose == PatRequest::GitlabGroup {
            &[("with_projects", "false")][..]
        } else {
            &[]
        };
        let response = self
            .send(Method::GET, suffix, query, None, root, accept)
            .await
            .map_err(Denial::transport)?;
        let status = response.status();
        let headers = response.headers();
        let code = status.as_u16();
        let gitlab_grant_lookup = matches!(
            purpose,
            PatRequest::GitlabGroup | PatRequest::GitlabDirectMember
        );
        let empty_reply = || Reply {
            provider: self.provider,
            status,
            headers: HeaderMap::new(),
            bytes: Vec::new(),
            truncated: false,
        };
        if code == 429 || code >= 500 || matches!(code, 408 | 425) {
            return Err(Denial::Transient);
        }
        if code == 403
            && (headers.contains_key("retry-after")
                || headers
                    .get("x-ratelimit-remaining")
                    .is_some_and(|h| h == "0"))
        {
            return Err(Denial::Transient);
        }
        if code == 401 {
            return Err(Denial::CredentialRejected);
        }
        if matches!(code, 301 | 308) && purpose == PatRequest::Repository {
            return Err(Denial::RepositoryIdentityMismatch);
        }
        if code == 403 {
            let saml_required = self.provider == GitProviderKind::Github
                && matches!(
                    purpose,
                    PatRequest::Repository | PatRequest::PublicCollaborator
                )
                && headers
                    .get("x-github-sso")
                    .and_then(|header| header.to_str().ok())
                    .and_then(|header| header.split(';').next())
                    .is_some_and(|state| state.trim().eq_ignore_ascii_case("required"));
            // Secondary rate limits can lack headers. Inspect the bounded body
            // for the fixed marker without formatting or logging its contents.
            let reply = self
                .read_response(response, false)
                .await
                .map_err(Denial::transport)?;
            if reply.is_rate_limited() {
                return Err(Denial::Transient);
            }
            if saml_required {
                return Err(Denial::WriteDenied);
            }
            if gitlab_grant_lookup {
                return Ok(empty_reply());
            }
            return Err(if purpose == PatRequest::PublicCollaborator {
                Denial::PublicWriteUnverified
            } else {
                Denial::Unverified
            });
        }
        if (purpose == PatRequest::PublicCollaborator && code == 204)
            || (gitlab_grant_lookup && code == 404)
        {
            return Ok(empty_reply());
        }
        if purpose == PatRequest::PublicCollaborator {
            return Err(Denial::PublicWriteUnverified);
        }
        if code != 200 {
            return Err(Denial::Unverified);
        }
        self.read_response(response, false)
            .await
            .map_err(Denial::transport)
    }
    async fn send(
        &self,
        method: Method,
        suffix: &str,
        query: &[(&str, &str)],
        body: Option<Value>,
        root: bool,
        accept: Option<&str>,
    ) -> Result<reqwest::Response> {
        let mutation = method != Method::GET && method != Method::HEAD;
        self.send_marked(method, suffix, query, body, root, accept, mutation)
            .await
    }

    /// A read-only GraphQL query. It is sent as a POST but never marks the
    /// operation as mutated, so its deadline stays a plain `deadline`.
    pub(super) async fn graphql_read(&self, body: Value) -> Result<Reply> {
        let response = self
            .send_marked(Method::POST, "/graphql", &[], Some(body), true, None, false)
            .await?;
        self.read_response(response, false).await
    }

    #[allow(
        clippy::too_many_arguments,
        reason = "The request shape plus whether it may change provider state."
    )]
    async fn send_marked(
        &self,
        method: Method,
        suffix: &str,
        query: &[(&str, &str)],
        body: Option<Value>,
        root: bool,
        accept: Option<&str>,
        mutation: bool,
    ) -> Result<reqwest::Response> {
        let remaining = self.remaining()?;
        let url = self.url(suffix, query, root)?;
        let mut request = self.client.request(method, url).timeout(remaining);
        request = match self.auth_scheme {
            crate::types::GitAuthScheme::GithubToken => request
                .bearer_auth(self.token.as_str())
                .header("X-GitHub-Api-Version", "2022-11-28"),
            crate::types::GitAuthScheme::GitlabOauth => request.bearer_auth(self.token.as_str()),
            crate::types::GitAuthScheme::GitlabPrivateToken => {
                let mut value = reqwest::header::HeaderValue::from_str(self.token.as_str())
                    .map_err(|_| {
                        ProviderError::invalid("credential cannot be used as an HTTP header")
                    })?;
                value.set_sensitive(true);
                request.header("PRIVATE-TOKEN", value)
            }
        }
        .header("Accept", accept.unwrap_or("application/json"));
        if let Some(body) = body {
            request = request.json(&body);
        }
        if mutation {
            self.mutated.store(true, Ordering::Relaxed);
        }
        let response = tokio::time::timeout(self.remaining()?, request.send())
            .await
            .map_err(|_| self.deadline_error())?
            .map_err(|e| {
                if e.is_timeout() {
                    self.deadline_error()
                } else {
                    self.uncertain(ProviderError::class(
                        "transient",
                        "provider transport failed",
                    ))
                }
            })?;
        Ok(response)
    }

    pub async fn public_log(&self, location: &str) -> Result<Reply> {
        let response = self.public_response(location).await?;
        let reply = self.read_response(response, true).await?;
        reply.check()?;
        Ok(reply)
    }
    async fn public_response(&self, location: &str) -> Result<reqwest::Response> {
        let url =
            Url::parse(location).map_err(|_| ProviderError::invalid("invalid log destination"))?;
        if url.scheme() != "https" {
            return Err(ProviderError::invalid(
                "log destination must use public HTTPS",
            ));
        }
        let options = crate::mcp_proxy::public_transport::PublicTransportOptions {
            allow_private_upstreams: false,
            ca_bundle: self.ca_bundle.clone(),
        };
        // This request has no forge token, cookies, or caller-supplied headers.
        // The public transport pins DNS and refuses further redirects.
        let response = tokio::time::timeout(
            self.remaining()?,
            options.request(Method::GET, location, HeaderMap::new(), None),
        )
        .await
        .map_err(|_| self.deadline_error())?
        .map_err(|_| ProviderError::invalid("public log destination refused or unavailable"))?;
        Ok(response)
    }
    /// Streams a binary download into `file`, following one redirect through
    /// the credential-free public transport. `None` when the body exceeds `cap`.
    pub async fn download(
        &self,
        suffix: &str,
        accept: &str,
        cap: u64,
        file: &mut tokio::fs::File,
    ) -> Result<Option<u64>> {
        use tokio::io::AsyncWriteExt;
        let response = self
            .send(Method::GET, suffix, &[], None, false, Some(accept))
            .await?;
        let response = if response.status().is_redirection() {
            let location = response
                .headers()
                .get("location")
                .and_then(|v| v.to_str().ok())
                .ok_or_else(|| ProviderError::invalid("missing download location"))?
                .to_owned();
            self.public_response(&location).await?
        } else {
            response
        };
        if !response.status().is_success() {
            let reply = self.read_response(response, true).await?;
            reply.check()?;
            return Err(ProviderError::invalid("unexpected download response"));
        }
        if response.content_length().is_some_and(|length| length > cap) {
            return Ok(None);
        }
        let mut stream = response.bytes_stream();
        let mut received = 0u64;
        loop {
            let next = tokio::time::timeout(self.remaining()?, stream.next())
                .await
                .map_err(|_| self.deadline_error())?;
            let Some(chunk) = next else { break };
            let chunk = chunk.map_err(|_| {
                ProviderError::class("transient", "provider download body read failed")
            })?;
            received = received.saturating_add(chunk.len() as u64);
            if received > cap {
                return Ok(None);
            }
            file.write_all(&chunk)
                .await
                .map_err(|_| ProviderError::invalid("download staging write failed"))?;
        }
        file.flush()
            .await
            .map_err(|_| ProviderError::invalid("download staging write failed"))?;
        Ok(Some(received))
    }
    pub async fn read_response(&self, response: reqwest::Response, logs: bool) -> Result<Reply> {
        let status = response.status();
        let headers = response.headers().clone();
        let mut stream = response.bytes_stream();
        let mut bytes = Vec::new();
        let mut truncated = false;
        loop {
            let next = tokio::time::timeout(self.remaining()?, stream.next())
                .await
                .map_err(|_| self.deadline_error())?;
            let Some(chunk) = next else { break };
            let chunk = chunk.map_err(|_| {
                self.uncertain(ProviderError::class(
                    "transient",
                    "provider body read failed",
                ))
            })?;
            if !logs
                && self
                    .body_budget
                    .try_update(Ordering::Relaxed, Ordering::Relaxed, |left| {
                        left.checked_sub(chunk.len())
                    })
                    .is_err()
            {
                return Err(ProviderError::invalid(
                    "provider operation body budget exceeded",
                ));
            }
            let cap = if logs { LOG_CAP } else { JSON_CAP };
            if bytes.len() + chunk.len() > cap {
                if !logs {
                    return Err(self.uncertain(ProviderError::invalid(
                        "provider response body limit exceeded",
                    )));
                }
                truncated = true;
                if chunk.len() >= cap {
                    bytes.clear();
                    bytes.extend_from_slice(&chunk[chunk.len() - cap..]);
                } else {
                    let drop = bytes.len() + chunk.len() - cap;
                    bytes.drain(..drop);
                    bytes.extend_from_slice(&chunk);
                }
            } else {
                bytes.extend_from_slice(&chunk);
            }
        }
        Ok(Reply {
            provider: self.provider,
            status,
            headers,
            bytes,
            truncated,
        })
    }
    pub async fn json(
        &self,
        method: Method,
        suffix: &str,
        query: &[(&str, &str)],
        body: Option<Value>,
    ) -> Result<Value> {
        self.request(method, suffix, query, body, false, None, false)
            .await?
            .json()
    }
    pub async fn get(&self, suffix: &str, query: &[(&str, &str)]) -> Result<Value> {
        self.json(Method::GET, suffix, query, None).await
    }
}

/// Verify the repository named by the actual Git route. Do not send an ID-routed
/// probe: it could succeed after the mutable Git path has been reassigned.
pub(super) async fn verify_git_repository(
    binding: &crate::repo::RepoBinding,
    token: SecretString,
    auth: crate::types::GitAuthScheme,
    ca_bundle: Option<&Path>,
    budget: Duration,
) -> Result<()> {
    let owner = binding.owner();
    let mut transport = Transport::new(
        owner.provider,
        binding.endpoint(),
        &owner.forge_origin,
        token,
        auth,
        Instant::now(),
        budget.as_millis().try_into().unwrap_or(u64::MAX),
        ca_bundle,
        false,
    )?;

    let raw = transport.repository_url.path().trim_matches('/');
    let raw = if raw.to_ascii_lowercase().ends_with(".git") {
        &raw[..raw.len() - 4]
    } else {
        raw
    };
    let path = percent_encoding::percent_decode_str(raw)
        .decode_utf8()
        .map_err(|_| ProviderError::invalid("invalid Git repository path"))?;
    let parts: Vec<_> = path.split('/').collect();
    if parts.len() < 2 || parts.iter().any(|part| part.is_empty()) {
        return Err(ProviderError::invalid("unsupported Git repository path"));
    }
    transport.project = match owner.provider {
        GitProviderKind::Github if parts.len() == 2 => {
            format!("repos/{}/{}", segment(parts[0])?, segment(parts[1])?)
        }
        GitProviderKind::Gitlab => format!("projects/{}", segment(&path)?),
        _ => return Err(ProviderError::invalid("unsupported Git repository path")),
    };
    transport
        .bind_repository_at_path(&owner.repository_id, Some(&path))
        .await?;
    Ok(())
}
