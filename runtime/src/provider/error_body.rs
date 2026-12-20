use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::types::{failure_diagnostic, GitProviderKind};

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum PublicCode {
    AccessMissing,
    PermissionDenied,
    ProviderNotFound,
    ProviderValidation,
    PrNoCommits,
    PrBaseMissing,
    ProtectedBranch,
    MergeConflict,
    ProviderRateLimited,
    ProviderUnavailable,
    Unknown,
}

impl PublicCode {
    pub(super) fn fallback(class: &str, status: Option<u16>) -> Self {
        if class == "rate_limited" {
            return Self::ProviderRateLimited;
        }
        match (status, class) {
            (Some(401), _) | (None, "unauthorized") => Self::AccessMissing,
            (Some(403), _) | (None, "forbidden") => Self::PermissionDenied,
            (Some(404), _) | (None, "not_found") => Self::ProviderNotFound,
            (Some(409), _) | (None, "conflict") => Self::MergeConflict,
            (Some(429), _) => Self::ProviderRateLimited,
            (Some(408 | 425 | 500..=599), _) | (None, "transient" | "deadline") => {
                Self::ProviderUnavailable
            }
            (Some(400 | 422), _) => Self::ProviderValidation,
            _ => Self::Unknown,
        }
    }
}

/// Only the designated response fields enter diagnostics. Never expand the
/// entire response or copy provider text into a public code.
pub(super) fn parse(
    provider: GitProviderKind,
    bytes: &[u8],
    status: u16,
    fallback: PublicCode,
) -> (Option<String>, PublicCode) {
    let Ok(body) = serde_json::from_slice::<Value>(bytes) else {
        return (None, fallback);
    };
    let mut parts = Vec::new();
    let mut code = fallback;
    collect(&body["message"], &mut parts, 0);
    match provider {
        GitProviderKind::Github => {
            if let Some(items) = body["errors"].as_array() {
                for item in items.iter().take(16) {
                    if let Some(message) = item.as_str() {
                        collect(&Value::String(message.into()), &mut parts, 0);
                    } else {
                        for field in ["message", "resource", "field", "code"] {
                            collect(&item[field], &mut parts, 0);
                        }
                    }
                    if code == PublicCode::ProviderValidation && status == 422 {
                        code = github_validation(item).unwrap_or(code);
                    } else if code == PublicCode::PermissionDenied
                        && item["code"].as_str() == Some("protected_branch")
                    {
                        code = PublicCode::ProtectedBranch;
                    }
                }
            }
        }
        GitProviderKind::Gitlab => {
            collect(&body["error"], &mut parts, 0);
            collect(&body["error_description"], &mut parts, 0);
        }
    }
    let mut text = if parts.is_empty() {
        String::new()
    } else {
        failure_diagnostic(&parts.join("; "), 1536)
    };
    if provider == GitProviderKind::Github {
        // Keep only public documentation links and strip their query strings.
        if let Some(url) = body["documentation_url"]
            .as_str()
            .and_then(|url| url::Url::parse(url).ok())
            .filter(|url| {
                url.scheme() == "https"
                    && matches!(
                        url.host_str(),
                        Some("docs.github.com" | "developer.github.com")
                    )
            })
        {
            if !text.is_empty() {
                text.push_str("; ");
            }
            let docs = format!("https://{}{}", url.host_str().unwrap(), url.path());
            let docs = crate::redaction::redact_bytes(docs.as_bytes());
            text.extend(String::from_utf8_lossy(&docs).chars().take(128));
        }
    }
    ((!text.is_empty()).then_some(text), code)
}

fn collect(value: &Value, parts: &mut Vec<String>, depth: u8) {
    if depth >= 4 || parts.len() >= 24 {
        return;
    }
    match value {
        Value::String(text) if !text.trim().is_empty() => {
            parts.push(failure_diagnostic(text, 512));
        }
        Value::Array(items) => {
            for item in items.iter().take(24) {
                collect(item, parts, depth + 1);
            }
        }
        Value::Object(items) => {
            for item in items.values().take(24) {
                collect(item, parts, depth + 1);
            }
        }
        _ => {}
    }
}

/// A diagnostic from one entry cannot certify the outcome of the whole POST.
pub(super) fn github_no_commits(bytes: &[u8], base: &str, head: &str) -> bool {
    let Ok(body) = serde_json::from_slice::<Value>(bytes) else {
        return false;
    };
    let Some([item]) = body["errors"].as_array().map(Vec::as_slice) else {
        return false;
    };
    body["message"] == "Validation Failed"
        && body.get("status").is_none_or(|s| s == "422" || s == 422)
        && body.get("documentation_url").is_none_or(Value::is_string)
        && item.get("field").is_none_or(Value::is_string)
        && github_validation(item) == Some(PublicCode::PrNoCommits)
        && match item.get("message") {
            Some(message) => message == &format!("No commits between {base} and {head}"),
            None => item["code"] == "no_commits",
        }
}

fn github_validation(item: &Value) -> Option<PublicCode> {
    if item["resource"].as_str() != Some("PullRequest") {
        return None;
    }
    let field = item["field"].as_str();
    let code = item["code"].as_str()?;
    match (field, code) {
        (_, "no_commits") => Some(PublicCode::PrNoCommits),
        (Some("base"), "missing" | "missing_field" | "invalid") => Some(PublicCode::PrBaseMissing),
        // GitHub can encode this condition as a PR-specific custom message.
        // Match only its known wording, without carrying any branch names.
        (_, "custom")
            if item["message"]
                .as_str()
                .is_some_and(|message| message.starts_with("No commits between ")) =>
        {
            Some(PublicCode::PrNoCommits)
        }
        _ => None,
    }
}
