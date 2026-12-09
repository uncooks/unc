//! Discover and refresh MCP OAuth credentials inside the runtime.
use std::time::{Duration, Instant};

use async_trait::async_trait;
use chrono::{SecondsFormat, Utc};
use serde::{Deserialize, Serialize};
use url::Url;
use zeroize::Zeroizing;

use crate::kbs::{
    envelope::{canonical_origin, canonical_server_url, SealedEnvelope, SecretBinding},
    key_store::SealingContext,
    SecretString,
};

const RESPONSE_LIMIT: usize = 1024 * 1024;
const TOKEN_LIMIT: usize = 262_140;
const REFRESH_TIMEOUT: Duration = Duration::from_secs(30);

/// Each request must use public DNS admission, address pinning, and no redirects.
#[async_trait]
pub trait OAuthTransport: Send + Sync {
    async fn request(
        &self,
        url: &str,
        form: Option<&str>,
        response_limit: usize,
    ) -> Result<OAuthResponse, OAuthTransportError>;
}
#[async_trait]
impl OAuthTransport for crate::mcp_proxy::public_transport::PublicTransportOptions {
    async fn request(
        &self,
        url: &str,
        form: Option<&str>,
        response_limit: usize,
    ) -> Result<OAuthResponse, OAuthTransportError> {
        use crate::mcp_proxy::public_transport::{read_capped_body, PublicTransportOptions};
        use axum::http::{header, HeaderMap, HeaderValue, Method};
        let mut headers = HeaderMap::new();
        headers.insert(header::ACCEPT, HeaderValue::from_static("application/json"));
        let method = if form.is_some() {
            headers.insert(
                header::CONTENT_TYPE,
                HeaderValue::from_static("application/x-www-form-urlencoded"),
            );
            Method::POST
        } else {
            Method::GET
        };
        let response = PublicTransportOptions::request(
            self,
            method,
            url,
            headers,
            form.map(|body| body.as_bytes().to_vec()),
        )
        .await
        .map_err(transport_error)?;
        let status = response.status().as_u16();
        let body = Zeroizing::new(
            read_capped_body(response, response_limit)
                .await
                .map_err(transport_error)?,
        );
        Ok(OAuthResponse { status, body })
    }
}
fn transport_error(
    error: crate::mcp_proxy::public_transport::TransportError,
) -> OAuthTransportError {
    use crate::mcp_proxy::public_transport::TransportError;
    match error {
        TransportError::BlockedDestination
        | TransportError::Certificate
        | TransportError::BodyLimit => OAuthTransportError::Rejected,
        TransportError::Deadline | TransportError::Request | TransportError::Body => {
            OAuthTransportError::Unavailable
        }
    }
}

pub struct OAuthResponse {
    pub status: u16,
    pub body: Zeroizing<Vec<u8>>,
}
#[derive(Clone, Copy, Debug)]
pub enum OAuthTransportError {
    Rejected,
    Unavailable,
}

pub enum RefreshResult {
    Success { value: Box<RefreshedTokens> },
    Failure { error: RefreshError },
}
impl RefreshResult {
    pub fn to_value(self) -> serde_json::Value {
        match self {
            Self::Success { value } => serde_json::json!({"ok":true,"value":value}),
            Self::Failure { error } => serde_json::json!({"ok":false,"error":error}),
        }
    }
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RefreshedTokens {
    pub access_token: SealedEnvelope,
    pub refresh_token: Option<SealedEnvelope>,
    pub expires_at: Option<String>,
}
#[derive(Serialize)]
pub struct RefreshError {
    pub class: RefreshErrorClass,
    pub message: &'static str,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RefreshErrorClass {
    RedactionCapacityExceeded,
    InvalidGrant,
    Transient,
    Discovery,
    Invalid,
}
impl RefreshError {
    fn sealing(error: String) -> Self {
        if error == crate::redaction::CAPACITY_ERROR_CODE {
            Self {
                class: RefreshErrorClass::RedactionCapacityExceeded,
                message: crate::redaction::CAPACITY_ERROR_MESSAGE,
            }
        } else {
            Self::invalid()
        }
    }

    fn invalid() -> Self {
        Self {
            class: RefreshErrorClass::Invalid,
            message: "OAuth refresh request or response is invalid",
        }
    }
    fn discovery() -> Self {
        Self {
            class: RefreshErrorClass::Discovery,
            message: "Could not discover trusted OAuth metadata",
        }
    }
    fn transient() -> Self {
        Self {
            class: RefreshErrorClass::Transient,
            message: "OAuth server is temporarily unavailable",
        }
    }
}

#[derive(Deserialize)]
struct ResourceMetadata {
    resource: String,
    #[serde(default)]
    authorization_servers: Vec<String>,
}
#[derive(Deserialize)]
struct AuthorizationMetadata {
    issuer: String,
    authorization_endpoint: String,
    token_endpoint: String,
    registration_endpoint: Option<String>,
    response_types_supported: Vec<String>,
}
#[derive(Deserialize)]
struct TokenResponse {
    access_token: SecretString,
    refresh_token: Option<SecretString>,
    token_type: String,
    expires_in: Option<u64>,
}
#[derive(Deserialize)]
struct TokenErrorResponse {
    error: SecretString,
}

/// The caller passes only the bound server URL and the admitted public sealing context.
pub async fn refresh_with_transport(
    transport: &dyn OAuthTransport,
    server_url: &str,
    client_id: &str,
    refresh_token: &SecretString,
    sealing_context: &SealingContext,
    admitted_at: Instant,
) -> RefreshResult {
    refresh_with_clock(
        transport,
        server_url,
        client_id,
        refresh_token,
        sealing_context,
        admitted_at,
        Instant::now,
    )
    .await
}

async fn refresh_with_clock(
    transport: &dyn OAuthTransport,
    server_url: &str,
    client_id: &str,
    refresh_token: &SecretString,
    sealing_context: &SealingContext,
    admitted_at: Instant,
    now: fn() -> Instant,
) -> RefreshResult {
    let Some(remaining) = REFRESH_TIMEOUT
        .checked_sub(now().saturating_duration_since(admitted_at))
        .filter(|time| !time.is_zero())
    else {
        return RefreshResult::Failure {
            error: RefreshError::transient(),
        };
    };
    let result = tokio::time::timeout(
        remaining,
        refresh_inner(
            transport,
            server_url,
            client_id,
            refresh_token,
            sealing_context,
        ),
    )
    .await
    .unwrap_or_else(|_| Err(RefreshError::transient()));
    match result {
        Ok(value) => RefreshResult::Success {
            value: Box::new(value),
        },
        Err(error) => RefreshResult::Failure { error },
    }
}

async fn refresh_inner(
    transport: &dyn OAuthTransport,
    server_url: &str,
    client_id: &str,
    refresh_token: &SecretString,
    sealing_context: &SealingContext,
) -> Result<RefreshedTokens, RefreshError> {
    let target = canonical_server_url(server_url).map_err(|_| RefreshError::invalid())?;
    if client_id.is_empty() || client_id.len() > 8192 || refresh_token.is_empty() {
        return Err(RefreshError::invalid());
    }
    let server = Url::parse(&target).map_err(|_| RefreshError::invalid())?;
    let origin = canonical_origin(&target).map_err(|_| RefreshError::invalid())?;
    let resource_metadata = discover_resource(transport, &server).await?;
    let issuer = resource_metadata
        .as_ref()
        .and_then(|metadata| metadata.authorization_servers.first())
        .map(String::as_str)
        .unwrap_or(&origin);
    let issuer = same_origin(issuer, &origin)?;
    let metadata = discover_authorization(transport, &issuer).await?;
    same_origin(&metadata.issuer, &origin)?;
    same_origin(&metadata.authorization_endpoint, &origin)?;
    let token_endpoint = same_origin(&metadata.token_endpoint, &origin)?;
    if let Some(endpoint) = &metadata.registration_endpoint {
        same_origin(endpoint, &origin)?;
    }
    let resource = match resource_metadata {
        Some(metadata) => same_origin(&metadata.resource, &origin)?.to_string(),
        None => {
            let stripped = server_url.trim_end_matches('/');
            canonical_server_url(stripped).map_err(|_| RefreshError::invalid())?
        }
    };
    let form = Zeroizing::new(
        url::form_urlencoded::Serializer::new(String::new())
            .append_pair("grant_type", "refresh_token")
            .append_pair("refresh_token", refresh_token.as_str())
            .append_pair("client_id", client_id)
            .append_pair("resource", &resource)
            .finish(),
    );
    let response = request(transport, token_endpoint.as_str(), Some(&form))
        .await
        .map_err(|error| match error {
            OAuthTransportError::Rejected => RefreshError::invalid(),
            OAuthTransportError::Unavailable => RefreshError::transient(),
        })?;
    if !(200..300).contains(&response.status) {
        if let Ok(error) = serde_json::from_slice::<TokenErrorResponse>(&response.body) {
            if error.error.as_str() == "invalid_grant" {
                return Err(RefreshError {
                    class: RefreshErrorClass::InvalidGrant,
                    message: "OAuth refresh token is no longer valid",
                });
            }
        }
        return Err(if transient_status(response.status) {
            RefreshError::transient()
        } else {
            RefreshError::invalid()
        });
    }
    let tokens: TokenResponse =
        serde_json::from_slice(&response.body).map_err(|_| RefreshError::invalid())?;
    if !tokens.token_type.eq_ignore_ascii_case("bearer")
        || tokens.access_token.is_empty()
        || tokens.access_token.len() > TOKEN_LIMIT
        || tokens
            .refresh_token
            .as_ref()
            .is_some_and(|token| token.is_empty() || token.len() > TOKEN_LIMIT)
    {
        return Err(RefreshError::invalid());
    }
    let expires_at = tokens
        .expires_in
        .map(|seconds| {
            let delta = i64::try_from(seconds)
                .ok()
                .and_then(chrono::TimeDelta::try_seconds)
                .ok_or_else(RefreshError::invalid)?;
            Utc::now()
                .checked_add_signed(delta)
                .map(|date| date.to_rfc3339_opts(SecondsFormat::Millis, true))
                .ok_or_else(RefreshError::invalid)
        })
        .transpose()?;
    let access_token = sealing_context
        .seal(
            SecretBinding::new("mcp-oauth-access", &target, ""),
            tokens.access_token.as_bytes(),
        )
        .map_err(RefreshError::sealing)?;
    let refresh_token = tokens
        .refresh_token
        .map(|token| {
            sealing_context.seal(
                SecretBinding::new("mcp-oauth-refresh", &target, ""),
                token.as_bytes(),
            )
        })
        .transpose()
        .map_err(RefreshError::sealing)?;
    Ok(RefreshedTokens {
        access_token,
        refresh_token,
        expires_at,
    })
}

fn same_origin(value: &str, origin: &str) -> Result<Url, RefreshError> {
    let canonical = canonical_server_url(value).map_err(|_| RefreshError::discovery())?;
    if canonical_origin(&canonical).map_err(|_| RefreshError::discovery())? != origin {
        return Err(RefreshError::discovery());
    }
    Url::parse(&canonical).map_err(|_| RefreshError::discovery())
}
async fn request(
    transport: &dyn OAuthTransport,
    url: &str,
    form: Option<&str>,
) -> Result<OAuthResponse, OAuthTransportError> {
    let response = transport.request(url, form, RESPONSE_LIMIT).await?;
    if response.body.len() > RESPONSE_LIMIT {
        return Err(OAuthTransportError::Rejected);
    }
    Ok(response)
}

fn discovery_transport_error(error: OAuthTransportError) -> RefreshError {
    match error {
        OAuthTransportError::Rejected => RefreshError::discovery(),
        OAuthTransportError::Unavailable => RefreshError::transient(),
    }
}

fn transient_status(status: u16) -> bool {
    status == 429 || status >= 500
}

async fn discover_resource(
    transport: &dyn OAuthTransport,
    server: &Url,
) -> Result<Option<ResourceMetadata>, RefreshError> {
    let path = server.path().strip_suffix('/').unwrap_or(server.path());
    let mut path_url = server.clone();
    path_url.set_path(&format!("/.well-known/oauth-protected-resource{path}"));
    let mut response = request(transport, path_url.as_str(), None)
        .await
        .map_err(discovery_transport_error)?;
    if !(200..300).contains(&response.status) {
        if transient_status(response.status) {
            return Err(RefreshError::transient());
        }
        if server.path() != "/" {
            let root = server
                .join("/.well-known/oauth-protected-resource")
                .map_err(|_| RefreshError::discovery())?;
            response = request(transport, root.as_str(), None)
                .await
                .map_err(discovery_transport_error)?;
        }
    }
    if transient_status(response.status) {
        return Err(RefreshError::transient());
    }
    if !(200..300).contains(&response.status) {
        return Ok(None);
    }
    serde_json::from_slice(&response.body)
        .map(Some)
        .map_err(|_| RefreshError::discovery())
}

async fn discover_authorization(
    transport: &dyn OAuthTransport,
    issuer: &Url,
) -> Result<AuthorizationMetadata, RefreshError> {
    let path = issuer.path().strip_suffix('/').unwrap_or(issuer.path());
    let paths = if issuer.path() == "/" {
        vec![
            "/.well-known/oauth-authorization-server".to_string(),
            "/.well-known/openid-configuration".to_string(),
        ]
    } else {
        vec![
            format!("/.well-known/oauth-authorization-server{path}"),
            format!("/.well-known/openid-configuration{path}"),
            format!("{path}/.well-known/openid-configuration"),
        ]
    };
    for path in paths {
        let url = issuer.join(&path).map_err(|_| RefreshError::discovery())?;
        match request(transport, url.as_str(), None).await {
            Ok(response) if (200..300).contains(&response.status) => {
                let metadata: AuthorizationMetadata = serde_json::from_slice(&response.body)
                    .map_err(|_| RefreshError::discovery())?;
                if metadata.response_types_supported.is_empty() {
                    return Err(RefreshError::discovery());
                }
                return Ok(metadata);
            }
            Ok(response) if transient_status(response.status) => {
                return Err(RefreshError::transient());
            }
            Err(error) => return Err(discovery_transport_error(error)),
            _ => {}
        }
    }
    Err(RefreshError::discovery())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::kbs::{client::KeyStatus, envelope, key_store::AccountKeyStore};
    use serde_json::{json, Value};
    use std::{
        collections::HashMap,
        sync::{Arc, Mutex},
    };
    use tokio::sync::Notify;

    const SERVER: &str = "https://mcp.example/api/tool?project=one";
    const ORIGIN: &str = "https://mcp.example";
    const ACCESS: &str = "oauth-new-access-token-55fe18";
    const ROTATED: &str = "oauth-rotated-refresh-token-445a12";

    #[derive(Default)]
    struct FakeTransport {
        routes: HashMap<String, (u16, Vec<u8>)>,
        calls: Mutex<Vec<(String, Option<SecretString>)>>,
        pause_post: Option<(Arc<Notify>, Arc<Notify>)>,
    }
    impl FakeTransport {
        fn route(&mut self, url: &str, status: u16, body: Value) {
            self.routes
                .insert(url.into(), (status, serde_json::to_vec(&body).unwrap()));
        }
        fn ready() -> Self {
            let mut transport = Self::default();
            transport.route("https://mcp.example/.well-known/oauth-protected-resource/api/tool?project=one", 200,
                json!({"resource":"https://mcp.example/canonical-resource","authorization_servers":["https://mcp.example/tenant"]}));
            transport.route(
                "https://mcp.example/.well-known/oauth-authorization-server/tenant",
                200,
                metadata(),
            );
            transport.route(
                "https://mcp.example/token",
                200,
                json!({"access_token":ACCESS,"token_type":"Bearer","expires_in":3600}),
            );
            transport
        }
        fn urls(&self) -> Vec<String> {
            self.calls
                .lock()
                .unwrap()
                .iter()
                .map(|call| call.0.clone())
                .collect()
        }
        fn form(&self) -> HashMap<String, String> {
            let calls = self.calls.lock().unwrap();
            let form = calls.iter().find_map(|call| call.1.as_ref()).unwrap();
            url::form_urlencoded::parse(form.as_bytes())
                .into_owned()
                .collect()
        }
    }
    #[async_trait]
    impl OAuthTransport for FakeTransport {
        async fn request(
            &self,
            url: &str,
            form: Option<&str>,
            limit: usize,
        ) -> Result<OAuthResponse, OAuthTransportError> {
            assert_eq!(limit, RESPONSE_LIMIT);
            self.calls
                .lock()
                .unwrap()
                .push((url.into(), form.map(SecretString::from)));
            if form.is_some() {
                if let Some((started, release)) = &self.pause_post {
                    started.notify_one();
                    release.notified().await;
                }
            }
            let (status, body) = self.routes.get(url).cloned().unwrap_or((404, Vec::new()));
            Ok(OAuthResponse {
                status,
                body: Zeroizing::new(body),
            })
        }
    }
    type Routes = Arc<Mutex<HashMap<String, (u16, Vec<u8>)>>>;
    struct MetadataServer {
        origin: String,
        routes: Routes,
        task: tokio::task::JoinHandle<()>,
    }
    impl MetadataServer {
        async fn start() -> Self {
            use axum::{extract::Request, http::StatusCode, Router};
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let origin = format!("http://{}", listener.local_addr().unwrap());
            let routes = Arc::new(Mutex::new(HashMap::<String, (u16, Vec<u8>)>::new()));
            let handler_routes = routes.clone();
            let app = Router::new().fallback(move |request: Request| {
                let routes = handler_routes.clone();
                async move {
                    let (status, body) = routes
                        .lock()
                        .unwrap()
                        .get(request.uri().path())
                        .cloned()
                        .unwrap_or((404, Vec::new()));
                    (StatusCode::from_u16(status).unwrap(), body)
                }
            });
            let task = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
            let server = Self {
                origin,
                routes,
                task,
            };
            server.set(
                "/.well-known/oauth-protected-resource/api/tool",
                200,
                serde_json::to_vec(&json!({
                    "resource": format!("{}/api/tool", server.origin),
                    "authorization_servers": [format!("{}/tenant", server.origin)]
                }))
                .unwrap(),
            );
            server.set(
                "/.well-known/oauth-authorization-server/tenant",
                200,
                serde_json::to_vec(&json!({
                    "issuer": format!("{}/tenant", server.origin),
                    "authorization_endpoint": format!("{}/authorize", server.origin),
                    "token_endpoint": format!("{}/token", server.origin),
                    "response_types_supported": ["code"]
                }))
                .unwrap(),
            );
            server.set(
                "/token",
                200,
                serde_json::to_vec(&json!({"access_token": ACCESS, "token_type": "Bearer"}))
                    .unwrap(),
            );
            server
        }
        fn set(&self, path: &str, status: u16, body: Vec<u8>) {
            self.routes
                .lock()
                .unwrap()
                .insert(path.into(), (status, body));
        }
        async fn refresh(&self) -> Value {
            let transport = crate::mcp_proxy::public_transport::PublicTransportOptions {
                allow_private_upstreams: true,
                ..Default::default()
            };
            run_for_server(&transport, &format!("{}/api/tool", self.origin)).await
        }
    }
    impl Drop for MetadataServer {
        fn drop(&mut self) {
            self.task.abort();
        }
    }
    fn metadata() -> Value {
        json!({"issuer":"https://mcp.example/tenant","authorization_endpoint":"https://mcp.example/authorize","token_endpoint":"https://mcp.example/token","registration_endpoint":"https://mcp.example/register","response_types_supported":["code"]})
    }
    fn context() -> (AccountKeyStore, SealingContext) {
        let mut keys = AccountKeyStore::default();
        keys.insert_released(
            "account".into(),
            "old".into(),
            KeyStatus::Retiring,
            Zeroizing::new([41; 32]),
        )
        .unwrap();
        keys.insert_released(
            "account".into(),
            "active".into(),
            KeyStatus::Active,
            Zeroizing::new([42; 32]),
        )
        .unwrap();
        let context = keys.sealing_context("old").unwrap();
        (keys, context)
    }
    async fn run(transport: &dyn OAuthTransport) -> Value {
        run_for_server(transport, SERVER).await
    }
    async fn run_for_server(transport: &dyn OAuthTransport, server: &str) -> Value {
        let (_, context) = context();
        refresh_with_transport(
            transport,
            server,
            "client+id&safe",
            &SecretString::from("old+refresh&=secret"),
            &context,
            Instant::now(),
        )
        .await
        .to_value()
    }
    fn assert_error(result: &Value, class: &str) {
        assert_eq!(result["ok"], false);
        assert_eq!(result["error"]["class"], class);
        let serialized = result.to_string();
        for secret in [ACCESS, ROTATED, "old+refresh&=secret", "evil.internal"] {
            assert!(!serialized.contains(secret));
        }
    }
    #[tokio::test]
    async fn oauth_refresh_never_serializes_unregistered_generated_tokens() {
        // The access value registers successfully; the refresh value exceeds
        // capacity. No successful response containing either envelope escapes.
        let (_, mut context) = context();
        let redactor = crate::redaction::Redactor::with_capacity(1, 1024);
        context.redactor = Some(redactor.clone());
        let mut transport = FakeTransport::ready();
        transport.route("https://mcp.example/token", 200,
            json!({"access_token":ACCESS,"refresh_token":ROTATED,"token_type":"Bearer","expires_in":3600}));
        let result = refresh_with_transport(
            &transport,
            SERVER,
            "client",
            &SecretString::from("old-refresh"),
            &context,
            Instant::now(),
        )
        .await
        .to_value();
        assert_error(&result, "redaction_capacity_exceeded");
        assert_eq!(
            result["error"]["message"],
            crate::redaction::CAPACITY_ERROR_MESSAGE
        );
        assert!(result.get("value").is_none());
        assert_eq!(redactor.size().needles, 1);
        assert_eq!(
            redactor.redact_bytes(ACCESS.as_bytes()),
            crate::redaction::REDACTED
        );
    }

    #[tokio::test]
    async fn oauth_metadata_outages_are_transient_and_recovery_refreshes_tokens() {
        for path in [
            "/.well-known/oauth-protected-resource/api/tool",
            "/.well-known/oauth-protected-resource",
            "/.well-known/oauth-authorization-server/tenant",
            "/tenant/.well-known/openid-configuration",
        ] {
            let server = MetadataServer::start().await;
            let source = if path.contains("protected-resource") {
                "/.well-known/oauth-protected-resource/api/tool"
            } else {
                "/.well-known/oauth-authorization-server/tenant"
            };
            let healthy_body = server.routes.lock().unwrap().get(source).unwrap().1.clone();
            if path != source {
                server.set(source, 404, Vec::new());
            }
            for status in [503, 429] {
                crate::test_clock::frozen(async {
                    server.set(path, status, ACCESS.as_bytes().to_vec());
                    assert_error(&server.refresh().await, "transient");
                    server.set(path, 200, healthy_body.clone());
                    let result = server.refresh().await;
                    assert_eq!(result["ok"], true, "{path}: {result}");
                    assert!(!result.to_string().contains(ACCESS));
                })
                .await;
            }
        }
    }
    #[tokio::test]
    async fn oauth_metadata_connection_refused_is_transient() {
        let socket = tokio::net::TcpSocket::new_v4().unwrap();
        socket.bind("127.0.0.1:0".parse().unwrap()).unwrap();
        let address = socket.local_addr().unwrap();
        let transport = crate::mcp_proxy::public_transport::PublicTransportOptions {
            allow_private_upstreams: true,
            ..Default::default()
        };
        assert_error(
            &run_for_server(&transport, &format!("http://{address}/api/tool")).await,
            "transient",
        );
    }
    #[tokio::test]
    async fn oauth_invalid_or_absent_metadata_stays_discovery() {
        for path in [
            "/.well-known/oauth-protected-resource/api/tool",
            "/.well-known/oauth-authorization-server/tenant",
        ] {
            let server = MetadataServer::start().await;
            server.set(path, 200, ACCESS.as_bytes().to_vec());
            crate::test_clock::frozen(async {
                assert_error(&server.refresh().await, "discovery");
            })
            .await;
        }
        for field in ["token_endpoint", "response_types_supported"] {
            let mut transport = FakeTransport::ready();
            let mut body = metadata();
            body.as_object_mut().unwrap().remove(field);
            transport.route(
                "https://mcp.example/.well-known/oauth-authorization-server/tenant",
                200,
                body,
            );
            assert_error(&run(&transport).await, "discovery");
        }
        let server = MetadataServer::start().await;
        for status in [404, 400, 403] {
            server.set(
                "/.well-known/oauth-authorization-server/tenant",
                status,
                ACCESS.as_bytes().to_vec(),
            );
            crate::test_clock::frozen(async {
                assert_error(&server.refresh().await, "discovery");
            })
            .await;
        }
    }
    #[test]
    fn oauth_discovery_transport_classes_match_token_transport_classes() {
        use crate::mcp_proxy::public_transport::TransportError;
        for error in [
            TransportError::Request,
            TransportError::Deadline,
            TransportError::Body,
        ] {
            assert_eq!(
                discovery_transport_error(transport_error(error)).class,
                RefreshErrorClass::Transient
            );
        }
        for error in [
            TransportError::BlockedDestination,
            TransportError::Certificate,
            TransportError::BodyLimit,
        ] {
            assert_eq!(
                discovery_transport_error(transport_error(error)).class,
                RefreshErrorClass::Discovery
            );
        }
    }
    #[tokio::test]
    async fn oauth_rotation_seals_for_the_active_key_and_redacts_plaintexts() {
        let mut transport = FakeTransport::ready();
        transport.route("https://mcp.example/token", 200, json!({"access_token":ACCESS,"refresh_token":ROTATED,"token_type":"bearer","expires_in":3600}));
        let before = Utc::now();
        let result = run(&transport).await;
        assert_eq!(result["ok"], true);
        let (keys, _) = context();
        for (field, purpose, plaintext) in [
            ("accessToken", "mcp-oauth-access", ACCESS),
            ("refreshToken", "mcp-oauth-refresh", ROTATED),
        ] {
            let envelope: SealedEnvelope =
                serde_json::from_value(result["value"][field].clone()).unwrap();
            assert_eq!(envelope.kid, "active");
            envelope
                .validate_binding(&SecretBinding::new(purpose, SERVER, ""))
                .unwrap();
            assert_eq!(keys.open(&envelope).unwrap().as_str(), plaintext);
            assert_eq!(
                crate::redaction::redact_bytes(plaintext.as_bytes()),
                b"[redacted]"
            );
            assert!(!result.to_string().contains(plaintext));
        }
        let expiry =
            chrono::DateTime::parse_from_rfc3339(result["value"]["expiresAt"].as_str().unwrap())
                .unwrap()
                .with_timezone(&Utc);
        assert!((expiry - before).num_seconds() >= 3599);
        assert!((expiry - Utc::now()).num_seconds() <= 3600);
        let form = transport.form();
        assert_eq!(form.get("grant_type").unwrap(), "refresh_token");
        assert_eq!(form.get("refresh_token").unwrap(), "old+refresh&=secret");
        assert_eq!(form.get("client_id").unwrap(), "client+id&safe");
        assert_eq!(
            form.get("resource").unwrap(),
            "https://mcp.example/canonical-resource"
        );
        assert_eq!(form.len(), 4);
    }
    #[tokio::test]
    async fn oauth_omitted_refresh_token_and_expiry_mean_unchanged_and_unknown() {
        let mut transport = FakeTransport::ready();
        transport.route(
            "https://mcp.example/token",
            200,
            json!({"access_token":ACCESS,"token_type":"Bearer"}),
        );
        let result = run(&transport).await;
        assert_eq!(result["ok"], true);
        assert_eq!(result["value"]["refreshToken"], Value::Null);
        assert_eq!(result["value"]["expiresAt"], Value::Null);
    }
    #[tokio::test]
    async fn oauth_cross_origin_issuer_is_refused_before_metadata_or_token_requests() {
        let mut transport = FakeTransport::ready();
        transport.route(
            "https://mcp.example/.well-known/oauth-protected-resource/api/tool?project=one",
            200,
            json!({"resource":SERVER,"authorization_servers":["https://evil.internal/issuer"]}),
        );
        assert_error(&run(&transport).await, "discovery");
        assert_eq!(transport.urls().len(), 1);
    }
    #[tokio::test]
    async fn oauth_untrusted_metadata_endpoints_and_resources_never_receive_tokens() {
        for field in [
            "issuer",
            "token_endpoint",
            "authorization_endpoint",
            "registration_endpoint",
            "resource",
        ] {
            let mut transport = FakeTransport::ready();
            if field == "resource" {
                transport.route("https://mcp.example/.well-known/oauth-protected-resource/api/tool?project=one", 200,
                    json!({"resource":"https://evil.internal/resource","authorization_servers":[ORIGIN]}));
                transport.route(
                    "https://mcp.example/.well-known/oauth-authorization-server",
                    200,
                    metadata(),
                );
            } else {
                let mut body = metadata();
                body[field] = json!("https://evil.internal/endpoint");
                transport.route(
                    "https://mcp.example/.well-known/oauth-authorization-server/tenant",
                    200,
                    body,
                );
            }
            assert_error(&run(&transport).await, "discovery");
            assert!(
                !transport
                    .urls()
                    .iter()
                    .any(|url| url.contains("evil.internal") || url.ends_with("/token")),
                "{field}"
            );
        }
    }
    #[tokio::test]
    async fn oauth_discovery_uses_path_aware_prm_root_and_oidc_fallbacks() {
        let mut transport = FakeTransport::default();
        transport.route(
            "https://mcp.example/.well-known/oauth-protected-resource",
            200,
            json!({"resource":SERVER,"authorization_servers":["https://mcp.example/tenant/"]}),
        );
        transport.route(
            "https://mcp.example/tenant/.well-known/openid-configuration",
            200,
            metadata(),
        );
        transport.route(
            "https://mcp.example/token",
            200,
            json!({"access_token":ACCESS,"token_type":"Bearer"}),
        );
        assert_eq!(run(&transport).await["ok"], true);
        assert_eq!(
            transport.urls(),
            vec![
                "https://mcp.example/.well-known/oauth-protected-resource/api/tool?project=one",
                "https://mcp.example/.well-known/oauth-protected-resource",
                "https://mcp.example/.well-known/oauth-authorization-server/tenant",
                "https://mcp.example/.well-known/openid-configuration/tenant",
                "https://mcp.example/tenant/.well-known/openid-configuration",
                "https://mcp.example/token",
            ]
        );
    }
    #[tokio::test]
    async fn oauth_prm_absence_uses_origin_discovery_and_computes_resource_from_bound_url() {
        for server in ["https://mcp.example/api/tool/", SERVER] {
            let mut transport = FakeTransport::default();
            transport.route(
                "https://mcp.example/.well-known/openid-configuration",
                200,
                metadata(),
            );
            transport.route(
                "https://mcp.example/token",
                200,
                json!({"access_token":ACCESS,"token_type":"Bearer"}),
            );
            let (_, context) = context();
            let result = refresh_with_transport(
                &transport,
                server,
                "client",
                &SecretString::from("refresh"),
                &context,
                Instant::now(),
            )
            .await
            .to_value();
            assert_eq!(result["ok"], true);
            assert_eq!(transport.form()["resource"], server.trim_end_matches('/'));
        }
    }
    #[tokio::test]
    async fn oauth_errors_return_fixed_messages_and_classify_revoked_grants() {
        for (status, body, class) in [
            (
                400,
                json!({"error":"invalid_grant","error_description":ACCESS}),
                "invalid_grant",
            ),
            (
                503,
                json!({"error":"server_error","error_description":ACCESS}),
                "transient",
            ),
            (429, json!({"error":"slow_down"}), "transient"),
            (
                400,
                json!({"error":"invalid_client","error_description":ROTATED}),
                "invalid",
            ),
            (302, json!({"location":"https://evil.internal"}), "invalid"),
            (
                200,
                json!({"access_token":"","token_type":"Bearer"}),
                "invalid",
            ),
            (
                200,
                json!({"access_token":ACCESS,"token_type":"MAC"}),
                "invalid",
            ),
            (
                200,
                json!({"access_token":ACCESS,"token_type":"Bearer","expires_in":u64::MAX}),
                "invalid",
            ),
        ] {
            let mut transport = FakeTransport::ready();
            transport.route("https://mcp.example/token", status, body);
            assert_error(&run(&transport).await, class);
        }
    }
    #[tokio::test]
    async fn oauth_reconnect_during_refresh_keeps_only_the_public_sealing_context() {
        let mut transport = FakeTransport::ready();
        let started = Arc::new(Notify::new());
        let release = Arc::new(Notify::new());
        transport.pause_post = Some((started.clone(), release.clone()));
        let transport = Arc::new(transport);
        let (mut session_keys, context) = context();
        let task = tokio::spawn(async move {
            refresh_with_transport(
                transport.as_ref(),
                SERVER,
                "client",
                &SecretString::from("refresh"),
                &context,
                Instant::now(),
            )
            .await
            .to_value()
        });
        started.notified().await;
        session_keys.clear();
        drop(session_keys);
        release.notify_one();
        let result = task.await.unwrap();
        assert_eq!(result["ok"], true);
        let (new_session_keys, _) = self::context();
        let envelope = serde_json::from_value(result["value"]["accessToken"].clone()).unwrap();
        assert_eq!(new_session_keys.open(&envelope).unwrap().as_str(), ACCESS);
    }
    #[tokio::test]
    async fn oauth_command_ignores_control_plane_endpoints_and_uses_the_admitted_binding() {
        let (keys, _) = context();
        let old_key = Zeroizing::new([41; 32]);
        let refresh = SealedEnvelope::seal(
            &envelope::public_key(&*old_key).unwrap(),
            "old",
            b"refresh",
            SecretBinding::new("mcp-oauth-refresh", SERVER, ""),
        )
        .unwrap();
        let mut command: crate::wire::WireCommand = serde_json::from_value(json!({
            "type":"McpOAuthRefresh","integrationId":"integration","serverUrl":SERVER,"clientId":"client","refreshToken":refresh,
            "tokenEndpoint":"https://evil.internal/token","issuer":"https://evil.internal","resource":"https://evil.internal/resource"
        })).unwrap();
        command.open_secrets(&keys).unwrap();
        let crate::types::Command::McpOAuthRefresh {
            server_url,
            client_id,
            refresh_token,
            sealing_context,
            admitted_at,
            ..
        } = crate::wire::wire_command_to_command(command).unwrap()
        else {
            panic!("wrong command")
        };
        let transport = FakeTransport::ready();
        let result = refresh_with_transport(
            &transport,
            &server_url,
            &client_id,
            &refresh_token,
            &sealing_context,
            admitted_at,
        )
        .await
        .to_value();
        assert_eq!(result["ok"], true);
        assert_eq!(sealing_context.active_kid, "active");
        assert!(!transport
            .urls()
            .iter()
            .any(|url| url.contains("evil.internal")));
    }
    #[tokio::test]
    async fn oauth_expired_admission_deadline_sends_no_requests() {
        let transport = FakeTransport::ready();
        let (_, context) = context();
        let result = refresh_with_transport(
            &transport,
            SERVER,
            "client",
            &SecretString::from("refresh"),
            &context,
            Instant::now() - Duration::from_secs(31),
        )
        .await
        .to_value();
        assert_error(&result, "transient");
        assert!(transport.urls().is_empty());
    }
    #[tokio::test]
    async fn oauth_origin_checks_include_scheme_port_credentials_and_fragment() {
        for endpoint in [
            "http://mcp.example/token",
            "https://mcp.example:444/token",
            "https://user:password@mcp.example/token",
            "https://mcp.example/token#fragment",
        ] {
            let mut transport = FakeTransport::ready();
            let mut body = metadata();
            body["token_endpoint"] = json!(endpoint);
            transport.route(
                "https://mcp.example/.well-known/oauth-authorization-server/tenant",
                200,
                body,
            );
            assert_error(&run(&transport).await, "discovery");
            assert!(transport
                .calls
                .lock()
                .unwrap()
                .iter()
                .all(|call| call.1.is_none()));
        }
    }
    #[tokio::test]
    async fn oauth_json_responses_are_bounded() {
        let mut transport = FakeTransport::ready();
        transport.routes.insert(
            "https://mcp.example/token".into(),
            (200, vec![b' '; RESPONSE_LIMIT + 1]),
        );
        assert_error(&run(&transport).await, "invalid");
    }
    #[tokio::test]
    async fn oauth_admission_budget_bounds_a_stalled_refresh() {
        crate::test_clock::frozen(async {
            let mut transport = FakeTransport::ready();
            let started = Arc::new(Notify::new());
            let release = Arc::new(Notify::new());
            transport.pause_post = Some((started.clone(), release));
            let (_, context) = context();
            let budget = Duration::from_millis(50);
            let admitted_at = crate::test_clock::now() - REFRESH_TIMEOUT + budget;
            let refresh_token = SecretString::from("refresh");
            let refresh = refresh_with_clock(
                &transport,
                SERVER,
                "client",
                &refresh_token,
                &context,
                admitted_at,
                crate::test_clock::now,
            );
            tokio::pin!(refresh);
            assert!(futures_util::poll!(refresh.as_mut()).is_pending());
            started.notified().await;
            assert_eq!(
                transport.urls().last().unwrap(),
                "https://mcp.example/token"
            );
            tokio::time::advance(budget / 2).await;
            assert!(futures_util::poll!(refresh.as_mut()).is_pending());
            // Cross the deadline and Tokio's millisecond timer rounding.
            tokio::time::advance(budget * 2).await;
            assert_error(&refresh.await.to_value(), "transient");
        })
        .await;
    }
}
