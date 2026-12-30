use std::path::{Path, PathBuf};

use reqwest::StatusCode;
use serde::de::DeserializeOwned;
use serde::Deserialize;
use serde_json::{json, Value};

use crate::document_mutation::{
    NormalizedDocumentMutationRequest, DOCUMENT_CLIENT_HEADER, DOCUMENT_CLIENT_NAME,
    DOCUMENT_INVOCATION_HEADER,
};

const MCP_PROTOCOL_VERSION: &str = "2024-11-05";

#[derive(Debug, thiserror::Error)]
pub enum DocumentClientError {
    #[error("MCP proxy URL not configured; set UNC_MCP_PROXY_URL or pass --url <url>")]
    MissingUrl,
    #[error("HTTP error: {0}")]
    Http(#[from] reqwest::Error),
    #[error("MCP request failed with status {status}")]
    Status { status: StatusCode },
    #[error("MCP error: {0}")]
    Mcp(String),
    #[error("invalid document mutation request: {0}")]
    InvalidMutationRequest(String),
    #[error("invalid MCP response: {0}")]
    InvalidResponse(String),
    #[error("invalid document read result: {0}")]
    InvalidRead(String),
    #[error("invalid document ref: {0}")]
    InvalidRef(String),
    #[error("invalid document diff result: {0}")]
    InvalidDiff(String),
    #[error("document file error: {0}")]
    File(#[from] std::io::Error),
}

impl DocumentClientError {
    /// An incomplete mutation reply leaves the saved invocation unresolved.
    pub fn mutation_outcome_unknown(&self) -> bool {
        match self {
            Self::Http(error) => !error.is_connect() && !error.is_builder(),
            Self::Status { status } => !status.is_client_error(),
            Self::InvalidResponse(_) => true,
            _ => false,
        }
    }
}

#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
pub struct DocumentList {
    pub documents: Vec<DocumentListEntry>,
}

#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
pub struct DocumentListEntry {
    pub id: String,
    pub title: String,
    pub kind: String,
}

#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
pub struct DocumentKinds {
    pub kinds: Vec<DocumentKind>,
}

#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
pub struct DocumentKind {
    pub name: String,
    pub description: String,
}

#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct DocumentRead {
    #[serde(rename = "ref")]
    pub exact_ref: String,
    pub title: String,
    pub kind: Option<String>,
    pub source: DocumentSource,
    pub path: PathBuf,
}

#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct DocumentSource {
    pub placement: DocumentPlacement,
    pub task_ref: Option<String>,
    pub backing: DocumentBacking,
}

#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum DocumentPlacement {
    Task,
    Library,
}

#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum DocumentBacking {
    Native,
    Provider,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocumentDiff {
    pub document_ref: String,
    pub from_ref: Option<String>,
    pub to_ref: String,
    pub path: PathBuf,
}

impl<'de> Deserialize<'de> for DocumentDiff {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Wire {
            document_ref: String,
            from_ref: Value,
            to_ref: String,
            path: PathBuf,
        }
        let wire = Wire::deserialize(deserializer)?;
        let from_ref = match wire.from_ref {
            Value::Null => None,
            Value::String(reference) => Some(reference),
            _ => {
                return Err(serde::de::Error::custom(
                    "from_ref must be a string or null",
                ))
            }
        };
        Ok(Self {
            document_ref: wire.document_ref,
            from_ref,
            to_ref: wire.to_ref,
            path: wire.path,
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DocumentRefKind {
    Document,
    Revision {
        revision: u32,
    },
    Proposal {
        base_revision: Option<u32>,
        proposal: u32,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CanonicalDocumentRef {
    pub project: String,
    pub sequence: u32,
    pub kind: DocumentRefKind,
}

#[derive(Debug, Clone)]
pub struct DocumentClient {
    endpoint: String,
    http: reqwest::Client,
    /// `Bearer <UNC_MCP_PROXY_TOKEN>`, which the agent's MCP proxy requires.
    authorization: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum MutationBusinessResponse {
    Success(Value),
    Rejected(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocumentMutationResult {
    pub result_ref: String,
    pub kind: DocumentRefKind,
}

pub fn parse_mutation_result(value: Value) -> Result<DocumentMutationResult, DocumentClientError> {
    let result = value.as_object().ok_or_else(|| {
        DocumentClientError::InvalidResponse(
            "document mutation result must contain only result_ref".to_string(),
        )
    })?;
    if result.len() != 1 {
        return Err(DocumentClientError::InvalidResponse(
            "document mutation result must contain only result_ref".to_string(),
        ));
    }
    let result_ref = result
        .get("result_ref")
        .and_then(Value::as_str)
        .ok_or_else(|| {
            DocumentClientError::InvalidResponse(
                "document mutation result must contain only result_ref".to_string(),
            )
        })?
        .to_string();
    let parsed = parse_document_ref(&result_ref)?;
    if parsed.kind == DocumentRefKind::Document {
        return Err(DocumentClientError::InvalidResponse(
            "document mutation result_ref must be an exact revision or proposal ref".to_string(),
        ));
    }
    Ok(DocumentMutationResult {
        result_ref,
        kind: parsed.kind,
    })
}

impl DocumentClient {
    pub fn from_url(url: Option<String>) -> Result<Self, DocumentClientError> {
        let base = url
            .or_else(proxy_url_from_env)
            .ok_or(DocumentClientError::MissingUrl)?;
        Ok(Self {
            endpoint: mcp_endpoint(&base),
            http: crate::http_timeouts::finite_client(crate::http_timeouts::MCP_RPC_TIMEOUT)?,
            authorization: proxy_authorization(
                std::env::var(crate::mcp_proxy::PROXY_TOKEN_ENV).ok(),
            ),
        })
    }

    pub async fn list(
        &self,
        query: Option<&str>,
        scope: Option<&str>,
        kind: Option<&str>,
    ) -> Result<DocumentList, DocumentClientError> {
        let mut arguments = serde_json::Map::new();
        if let Some(query) = query {
            arguments.insert("query".into(), Value::String(query.to_string()));
        }
        if let Some(scope) = scope {
            arguments.insert("scope".into(), Value::String(scope.to_string()));
        }
        if let Some(kind) = kind {
            arguments.insert("kind".into(), Value::String(kind.to_string()));
        }
        self.call_tool("list_documents", Value::Object(arguments))
            .await
    }

    pub async fn kinds(&self) -> Result<DocumentKinds, DocumentClientError> {
        self.call_tool("list_document_kinds", json!({})).await
    }

    pub async fn read(&self, reference: &str) -> Result<DocumentRead, DocumentClientError> {
        let result: DocumentRead = self.call_tool("read", json!({ "ref": reference })).await?;
        validate_document_read(&result)?;
        Ok(result)
    }

    pub async fn diff(
        &self,
        reference: &str,
        against: Option<&str>,
    ) -> Result<DocumentDiff, DocumentClientError> {
        let requested_to = parse_document_ref(reference)?;
        if requested_to.kind == DocumentRefKind::Document {
            return Err(DocumentClientError::InvalidRef(format!(
                "expected an exact document revision or proposal ref, got {reference}"
            )));
        }
        if let Some(against) = against {
            let requested_from = parse_document_ref(against)?;
            if requested_from.kind == DocumentRefKind::Document {
                return Err(DocumentClientError::InvalidRef(format!(
                    "expected an exact document revision or proposal ref, got {against}"
                )));
            }
            if requested_from.project != requested_to.project
                || requested_from.sequence != requested_to.sequence
            {
                return Err(DocumentClientError::InvalidRef(
                    "document diff operands identify different documents".to_string(),
                ));
            }
        }
        let mut arguments = serde_json::Map::new();
        arguments.insert("ref".into(), Value::String(reference.to_string()));
        if let Some(against) = against {
            arguments.insert("against".into(), Value::String(against.to_string()));
        }
        let result: DocumentDiff = self
            .call_tool("diff_document", Value::Object(arguments))
            .await?;
        validate_document_diff(&result)?;
        if result.to_ref != reference
            || against.is_some_and(|against| result.from_ref.as_deref() != Some(against))
        {
            return Err(DocumentClientError::InvalidDiff(
                "document diff result does not match the requested operands".to_string(),
            ));
        }
        Ok(result)
    }

    /// Dispatch one saved mutation identity. Errors from this method are
    /// ambiguous and must retain the pending request. A returned rejection is
    /// a complete MCP business response and may clear it after stderr flushes.
    pub async fn mutate(
        &self,
        invocation_id: uuid::Uuid,
        request: &NormalizedDocumentMutationRequest,
    ) -> Result<MutationBusinessResponse, DocumentClientError> {
        if !request.is_supported_tool() || request.path != "/mcp" {
            return Err(DocumentClientError::InvalidMutationRequest(
                "saved document mutation has an unsupported tool or path".to_string(),
            ));
        }
        let envelope = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": { "name": request.tool, "arguments": request.arguments },
        });
        let response = self
            .post()
            .header("content-type", "application/json")
            .header("accept", "application/json, text/event-stream")
            .header("mcp-protocol-version", MCP_PROTOCOL_VERSION)
            .header(DOCUMENT_CLIENT_HEADER, DOCUMENT_CLIENT_NAME)
            .header(DOCUMENT_INVOCATION_HEADER, invocation_id.to_string())
            .json(&envelope)
            .send()
            .await?;
        let status = response.status();
        if !status.is_success() {
            return Err(DocumentClientError::Status { status });
        }
        let body = response.text().await?;
        decode_mutation_response(&body)
    }

    async fn call_tool<T: DeserializeOwned>(
        &self,
        name: &str,
        arguments: Value,
    ) -> Result<T, DocumentClientError> {
        let request = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": { "name": name, "arguments": arguments },
        });
        let response = self
            .post()
            .header("content-type", "application/json")
            .header("accept", "application/json, text/event-stream")
            .header("mcp-protocol-version", MCP_PROTOCOL_VERSION)
            .header("x-unc-client", "doc")
            .json(&request)
            .send()
            .await?;
        let status = response.status();
        if !status.is_success() {
            return Err(DocumentClientError::Status { status });
        }
        let body = response.text().await?;
        decode_tool_response(&body)
    }
}

fn validate_document_read(read: &DocumentRead) -> Result<(), DocumentClientError> {
    validate_document_source_ref(&read.exact_ref)?;
    if !read.path.is_absolute() {
        return Err(DocumentClientError::InvalidRead(
            "runtime document path must be absolute".to_string(),
        ));
    }
    Ok(())
}

pub fn validate_document_read_ref(reference: &str) -> Result<(), DocumentClientError> {
    parse_document_ref(reference).map(|_| ())
}

pub fn validate_document_source_ref(reference: &str) -> Result<(), DocumentClientError> {
    let parsed = parse_document_ref(reference)?;
    if parsed.kind == DocumentRefKind::Document {
        return Err(DocumentClientError::InvalidRef(format!(
            "expected an exact document revision or proposal ref, got {reference}"
        )));
    }
    Ok(())
}

pub fn parse_document_ref(reference: &str) -> Result<CanonicalDocumentRef, DocumentClientError> {
    let rest = reference.strip_prefix("unc://").ok_or_else(|| {
        DocumentClientError::InvalidRef(format!(
            "expected a canonical document ref, got {reference}"
        ))
    })?;
    let (project, tail) = rest.split_once("/document/").ok_or_else(|| {
        DocumentClientError::InvalidRef(format!(
            "expected a canonical document ref, got {reference}"
        ))
    })?;
    let valid_project = project.len() <= 128
        && project.split('-').all(|part| {
            !part.is_empty()
                && part
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
        })
        && project
            .as_bytes()
            .first()
            .is_some_and(u8::is_ascii_lowercase);
    if !valid_project {
        return Err(DocumentClientError::InvalidRef(format!(
            "expected a canonical document ref, got {reference}"
        )));
    }
    let parse_number = |value: &str| {
        if value.starts_with('0') || value.is_empty() {
            return None;
        }
        value
            .parse::<u32>()
            .ok()
            .filter(|number| *number <= i32::MAX as u32)
    };
    let segments = tail.split('/').collect::<Vec<_>>();
    let (subject, proposal) = match segments.as_slice() {
        [subject] => (*subject, None),
        [subject, "proposal", proposal] => (*subject, Some(*proposal)),
        _ => {
            return Err(DocumentClientError::InvalidRef(format!(
                "expected a canonical document ref, got {reference}"
            )))
        }
    };
    let subject_parts = subject.split('-').collect::<Vec<_>>();
    let (sequence, base_revision) = match subject_parts.as_slice() {
        [sequence] => (*sequence, None),
        [sequence, revision] => (*sequence, Some(*revision)),
        _ => {
            return Err(DocumentClientError::InvalidRef(format!(
                "expected a canonical document ref, got {reference}"
            )))
        }
    };
    let sequence = parse_number(sequence).ok_or_else(|| {
        DocumentClientError::InvalidRef(format!(
            "expected a canonical document ref, got {reference}"
        ))
    })?;
    let parsed = match proposal {
        Some(proposal) => {
            let base_revision = match base_revision {
                Some(value) => Some(parse_number(value).ok_or_else(|| {
                    DocumentClientError::InvalidRef(format!(
                        "expected a canonical document ref, got {reference}"
                    ))
                })?),
                None => None,
            };
            let proposal = parse_number(proposal).ok_or_else(|| {
                DocumentClientError::InvalidRef(format!(
                    "expected a canonical document ref, got {reference}"
                ))
            })?;
            CanonicalDocumentRef {
                project: project.to_string(),
                sequence,
                kind: DocumentRefKind::Proposal {
                    base_revision,
                    proposal,
                },
            }
        }
        None => match base_revision {
            Some(revision) => CanonicalDocumentRef {
                project: project.to_string(),
                sequence,
                kind: DocumentRefKind::Revision {
                    revision: parse_number(revision).ok_or_else(|| {
                        DocumentClientError::InvalidRef(format!(
                            "expected a canonical document ref, got {reference}"
                        ))
                    })?,
                },
            },
            None => CanonicalDocumentRef {
                project: project.to_string(),
                sequence,
                kind: DocumentRefKind::Document,
            },
        },
    };
    Ok(parsed)
}

pub fn read_mutation_file(path: &Path) -> Result<String, DocumentClientError> {
    require_regular_file(path, "document mutation file")?;
    let bytes = std::fs::read(path)?;
    String::from_utf8(bytes).map_err(|error| {
        DocumentClientError::InvalidRead(format!(
            "document mutation file is not valid UTF-8: {error}"
        ))
    })
}

fn validate_document_diff(diff: &DocumentDiff) -> Result<(), DocumentClientError> {
    let document = parse_document_ref(&diff.document_ref)?;
    if document.kind != DocumentRefKind::Document {
        return Err(DocumentClientError::InvalidDiff(
            "document_ref must be a canonical bare document ref".to_string(),
        ));
    }
    let to = parse_document_ref(&diff.to_ref)?;
    if to.kind == DocumentRefKind::Document {
        return Err(DocumentClientError::InvalidDiff(
            "to_ref must be an exact revision or proposal ref".to_string(),
        ));
    }
    if document.project != to.project || document.sequence != to.sequence {
        return Err(DocumentClientError::InvalidDiff(
            "document_ref and to_ref identify different documents".to_string(),
        ));
    }
    if let Some(from_ref) = &diff.from_ref {
        let from = parse_document_ref(from_ref)?;
        if from.kind == DocumentRefKind::Document {
            return Err(DocumentClientError::InvalidDiff(
                "from_ref must be an exact revision or proposal ref".to_string(),
            ));
        }
        if from.project != to.project || from.sequence != to.sequence {
            return Err(DocumentClientError::InvalidDiff(
                "diff operands identify different documents".to_string(),
            ));
        }
    }
    if !diff.path.is_absolute() {
        return Err(DocumentClientError::InvalidDiff(
            "runtime document diff path must be absolute".to_string(),
        ));
    }
    Ok(())
}

impl DocumentClient {
    fn post(&self) -> reqwest::RequestBuilder {
        let request = self.http.post(&self.endpoint);
        match &self.authorization {
            Some(value) => request.header("authorization", value),
            None => request,
        }
    }
}

/// The proxy bearer header for a non-empty token.
fn proxy_authorization(token: Option<String>) -> Option<String> {
    token
        .map(|token| token.trim().to_string())
        .filter(|token| !token.is_empty())
        .map(|token| format!("Bearer {token}"))
}

fn proxy_url_from_env() -> Option<String> {
    std::env::var("UNC_MCP_PROXY_URL")
        .ok()
        .filter(|value| !value.trim().is_empty())
}

fn mcp_endpoint(base: &str) -> String {
    let trimmed = base.trim_end_matches('/');
    if trimmed.ends_with("/mcp") {
        trimmed.to_string()
    } else {
        format!("{trimmed}/mcp")
    }
}

fn decode_tool_response<T: DeserializeOwned>(body: &str) -> Result<T, DocumentClientError> {
    let envelope: Value = serde_json::from_str(body).map_err(|error| {
        DocumentClientError::InvalidResponse(format!("response is not JSON: {error}"))
    })?;
    if let Some(error) = envelope.get("error") {
        let message = error_message(error).unwrap_or_else(|| "unknown MCP error".to_string());
        return Err(DocumentClientError::Mcp(message));
    }
    let result = envelope
        .get("result")
        .ok_or_else(|| DocumentClientError::InvalidResponse("missing result".to_string()))?;
    let text = result
        .get("content")
        .and_then(Value::as_array)
        .and_then(|content| content.first())
        .and_then(|content| content.get("text"))
        .and_then(Value::as_str)
        .ok_or_else(|| {
            DocumentClientError::InvalidResponse("missing text tool result".to_string())
        })?;
    if result
        .get("isError")
        .and_then(Value::as_bool)
        .unwrap_or(false)
    {
        let message = serde_json::from_str::<Value>(text)
            .ok()
            .as_ref()
            .and_then(error_message)
            .unwrap_or_else(|| "document request failed".to_string());
        return Err(DocumentClientError::Mcp(message));
    }
    serde_json::from_str(text).map_err(|_| {
        DocumentClientError::InvalidResponse(
            "tool result does not match the document response contract".to_string(),
        )
    })
}

fn decode_mutation_response(body: &str) -> Result<MutationBusinessResponse, DocumentClientError> {
    let envelope: Value = serde_json::from_str(body).map_err(|error| {
        DocumentClientError::InvalidResponse(format!("response is not JSON: {error}"))
    })?;
    if envelope.get("jsonrpc").and_then(Value::as_str) != Some("2.0")
        || envelope.get("id") != Some(&json!(1))
    {
        return Err(DocumentClientError::InvalidResponse(
            "document mutation response has an invalid JSON-RPC version or id".to_string(),
        ));
    }
    if envelope.get("error").is_some() {
        return Err(DocumentClientError::InvalidResponse(
            "document mutation returned a JSON-RPC error without a conclusive tool result"
                .to_string(),
        ));
    }
    let result = envelope
        .get("result")
        .ok_or_else(|| DocumentClientError::InvalidResponse("missing result".to_string()))?;
    let content = result
        .get("content")
        .and_then(Value::as_array)
        .and_then(|content| content.first())
        .ok_or_else(|| {
            DocumentClientError::InvalidResponse("missing text tool result".to_string())
        })?;
    if content.get("type").and_then(Value::as_str) != Some("text") {
        return Err(DocumentClientError::InvalidResponse(
            "first tool result content item is not text".to_string(),
        ));
    }
    let text = content.get("text").and_then(Value::as_str).ok_or_else(|| {
        DocumentClientError::InvalidResponse("missing text tool result".to_string())
    })?;
    let is_error = match result.get("isError") {
        None => false,
        Some(Value::Bool(value)) => *value,
        Some(_) => {
            return Err(DocumentClientError::InvalidResponse(
                "tool result isError must be a boolean".to_string(),
            ))
        }
    };
    if is_error {
        let message = serde_json::from_str::<Value>(text)
            .ok()
            .as_ref()
            .and_then(error_message)
            .unwrap_or_else(|| "document mutation rejected".to_string());
        return Ok(MutationBusinessResponse::Rejected(message));
    }
    let value = serde_json::from_str(text).map_err(|error| {
        DocumentClientError::InvalidResponse(format!(
            "document mutation tool result is not JSON: {error}"
        ))
    })?;
    Ok(MutationBusinessResponse::Success(value))
}

fn error_message(error: &Value) -> Option<String> {
    error
        .get("message")
        .and_then(Value::as_str)
        .or_else(|| error.get("error").and_then(Value::as_str))
        .or_else(|| error.pointer("/error/message").and_then(Value::as_str))
        .or_else(|| error.as_str())
        .map(str::to_owned)
}

fn require_regular_file(path: &Path, label: &str) -> Result<(), DocumentClientError> {
    let metadata = std::fs::symlink_metadata(path)?;
    if !metadata.file_type().is_file() {
        return Err(DocumentClientError::InvalidRead(format!(
            "{label} is not a regular file: {}",
            path.display()
        )));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn read_errors_display_only_extracted_messages_or_fixed_diagnostics() {
        for (error, expected) in [
            (
                json!({"message":"retry later","private":"secret"}),
                "retry later",
            ),
            (json!({"error":"refused","private":"secret"}), "refused"),
            (
                json!({"error":{"message":"access denied"},"private":"secret"}),
                "access denied",
            ),
            (json!({"private":"secret"}), "document request failed"),
        ] {
            let body = json!({"result":{"isError":true,"content":[{"type":"text","text":error.to_string()}]}}).to_string();
            let diagnostic = decode_tool_response::<Value>(&body)
                .unwrap_err()
                .to_string();
            assert_eq!(diagnostic, format!("MCP error: {expected}"));
            assert!(!diagnostic.contains("secret"));
        }
        for body in [
            "{secret".to_string(),
            json!({"private":"secret"}).to_string(),
            json!({"result":{"private":"secret"}}).to_string(),
            json!({"error":{"message":"retry later","private":"secret"}}).to_string(),
            json!({"result":{"isError":true,"content":[{"text":"{secret"}]}}).to_string(),
        ] {
            let diagnostic = decode_tool_response::<Value>(&body)
                .unwrap_err()
                .to_string();
            assert!(!diagnostic.contains("secret"), "{diagnostic}");
            assert!(!diagnostic.contains('{'), "{diagnostic}");
        }
    }

    #[test]
    fn malformed_typed_results_do_not_echo_server_values() {
        let body = json!({"result":{"content":[{"type":"text","text":r#"{"kinds":"secret"}"#}]}})
            .to_string();
        let diagnostic = decode_tool_response::<DocumentKinds>(&body)
            .unwrap_err()
            .to_string();
        assert_eq!(
            diagnostic,
            "invalid MCP response: tool result does not match the document response contract"
        );
    }

    #[test]
    fn mutation_rejections_do_not_echo_response_payloads() {
        for (text, expected) in [
            (
                r#"{"message":"retry later","private":"secret"}"#,
                "retry later",
            ),
            (
                r#"{"error":{"message":"conflict"},"private":"secret"}"#,
                "conflict",
            ),
            (r#"{"private":"secret"}"#, "document mutation rejected"),
            ("{secret", "document mutation rejected"),
        ] {
            let body = json!({"jsonrpc":"2.0","id":1,"result":{"isError":true,"content":[{"type":"text","text":text}]}}).to_string();
            match decode_mutation_response(&body).unwrap() {
                MutationBusinessResponse::Rejected(message) => assert_eq!(message, expected),
                MutationBusinessResponse::Success(_) => panic!("error response accepted"),
            }
        }
    }

    #[test]
    fn proxy_token_becomes_a_bearer_header() {
        assert_eq!(
            proxy_authorization(Some("abc".into())).as_deref(),
            Some("Bearer abc")
        );
        assert_eq!(proxy_authorization(Some("  ".into())), None);
        assert_eq!(proxy_authorization(None), None);
    }

    #[tokio::test]
    async fn document_requests_carry_the_proxy_bearer() {
        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let record = seen.clone();
        let app = axum::Router::new().fallback(move |headers: axum::http::HeaderMap| {
            let record = record.clone();
            async move {
                record.lock().unwrap().push(
                    headers
                        .get("authorization")
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or_default()
                        .to_string(),
                );
                (axum::http::StatusCode::FORBIDDEN, "")
            }
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.ok();
        });
        let client = DocumentClient {
            endpoint: mcp_endpoint(&base),
            http: reqwest::Client::new(),
            authorization: proxy_authorization(Some("tok".into())),
        };
        let _ = client.list(None, None, None).await;
        assert_eq!(*seen.lock().unwrap(), vec!["Bearer tok".to_string()]);
        server.abort();
    }

    #[test]
    fn canonical_document_refs_reject_aliases_and_wrong_shapes() {
        for reference in [
            "unc://alpha/document/1",
            "unc://alpha/document/1-2",
            "unc://alpha/document/1/proposal/3",
            "unc://alpha/document/1-2/proposal/3",
        ] {
            assert!(parse_document_ref(reference).is_ok(), "{reference}");
        }
        for reference in [
            "unc://Alpha/document/1-2",
            "unc://alpha/document/01-2",
            "unc://alpha/document/1-02",
            "unc://alpha/document/1/proposal/03",
            "unc://alpha/document/1-2/proposal/3/extra",
            "unc://alpha/document/2147483648-1",
        ] {
            assert!(parse_document_ref(reference).is_err(), "{reference}");
        }
        assert!(validate_document_source_ref("unc://alpha/document/1").is_err());
    }

    #[test]
    fn diff_dto_requires_nullable_from_ref_and_rejects_inline_content() {
        let missing_from = json!({
            "document_ref": "unc://alpha/document/1",
            "to_ref": "unc://alpha/document/1-2",
            "path": "/tmp/diff",
        });
        assert!(serde_json::from_value::<DocumentDiff>(missing_from).is_err());
        let inline_body = json!({
            "document_ref": "unc://alpha/document/1",
            "from_ref": null,
            "to_ref": "unc://alpha/document/1-2",
            "path": "/tmp/diff",
            "body": "must stay in the file",
        });
        assert!(serde_json::from_value::<DocumentDiff>(inline_body).is_err());
    }

    #[test]
    fn runtime_read_dto_refuses_inline_body() {
        let dto = json!({
            "ref": "unc://alpha/document/1-2",
            "title": "Title",
            "kind": null,
            "source": { "placement": "task", "task_ref": "unc://alpha/task/2", "backing": "provider" },
            "path": "/tmp/source.md",
            "body": "must not be accepted"
        });
        assert!(serde_json::from_value::<DocumentRead>(dto).is_err());
    }

    #[test]
    fn mcp_endpoint_uses_the_unc_server_path() {
        assert_eq!(
            mcp_endpoint("http://127.0.0.1:1234"),
            "http://127.0.0.1:1234/mcp"
        );
        assert_eq!(
            mcp_endpoint("http://127.0.0.1:1234/mcp/"),
            "http://127.0.0.1:1234/mcp"
        );
    }
}
