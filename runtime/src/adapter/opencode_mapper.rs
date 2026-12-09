//! Pure event → runtime-type mappers for the opencode adapter.
//!
//! No I/O, no state. All functions are referentially transparent. Anything
//! that needs to remember previous events lives in `opencode_aggregator.rs`.

use super::error_classify::{classify, ErrorEvidence};
use super::opencode_sse::OpenCodeTokens;
use crate::types::{AgentError, AgentErrorKind, TokenUsage, WorkingActivity};

/// Map opencode's per-message token totals to the runtime's `TokenUsage`
/// shape. Per spec §5: `output_tokens = output + reasoning`; the runtime
/// doesn't break reasoning out separately.
pub fn map_tokens(t: &OpenCodeTokens) -> TokenUsage {
    TokenUsage {
        input_tokens: t.input,
        output_tokens: t.output.saturating_add(t.reasoning),
        cache_read_input_tokens: t.cache_read,
        cache_creation_input_tokens: t.cache_write,
    }
}

/// Tool-name → activity classification per spec §5.
/// Tools whose name begins with the `unc_` MCP prefix surface as
/// `McpToolCall("<name after prefix>")`; everything else is `ToolCall(<name>)`.
pub fn classify_tool(tool_name: &str) -> WorkingActivity {
    if let Some(rest) = tool_name.strip_prefix("unc_") {
        WorkingActivity::McpToolCall(rest.to_string())
    } else {
        WorkingActivity::ToolCall(tool_name.to_string())
    }
}

/// Map a `session.error` event to the runtime's [`AgentError`].
///
/// Everything opencode gives us goes to the shared classifier: the
/// `NamedError` class name (`ProviderAuthError`, `APIError`, …), the HTTP
/// status under `data`, and the human message. Precedence is Code, then
/// Status, then Text, so `ProviderAuthError` decides outright while the
/// generic `APIError` steps aside and lets the status speak.
#[cfg(test)]
pub fn map_error_to_kind(message: &str, status: Option<u16>, name: Option<&str>) -> AgentError {
    map_error_with_context(
        message,
        status,
        name,
        &super::opencode_reset::OpenCodeErrorContext::default(),
    )
}

pub fn map_error_with_context(
    message: &str,
    status: Option<u16>,
    name: Option<&str>,
    context: &super::opencode_reset::OpenCodeErrorContext,
) -> AgentError {
    let mut evidence: Vec<ErrorEvidence<'_>> = Vec::with_capacity(3);
    if let Some(name) = name {
        evidence.push(ErrorEvidence::Code(name));
    }
    if let Some(status) = status {
        evidence.push(ErrorEvidence::Status(status));
    }
    if !message.is_empty() {
        evidence.push(ErrorEvidence::Text(message));
    }
    let mut error = classify(&evidence).unwrap_or_else(|| AgentError {
        kind: AgentErrorKind::Unknown,
        provider_code: name.map(|n| {
            crate::adapter::error_classify::truncate_scalars(
                n,
                crate::adapter::error_classify::PROVIDER_CODE_MAX_CHARS,
            )
        }),
        message: (!message.is_empty()).then(|| {
            crate::adapter::error_classify::truncate_scalars(
                message,
                crate::adapter::error_classify::ERROR_MESSAGE_MAX_CHARS,
            )
        }),
    });
    // Providers send account caps and empty balances with the same 429 as a
    // short rate limit, so the message decides: explicit cap or balance prose
    // wins, and prose that is otherwise silent or only says "rate limit" is a
    // cap when it names an hours/days window. Any other decisive prose (auth,
    // context, overload, network, policy) keeps the status reading.
    if error.kind == AgentErrorKind::RateLimited
        && status == Some(429)
        && name.is_none_or(|name| {
            name.eq_ignore_ascii_case("APIError") || name.eq_ignore_ascii_case("UnknownError")
        })
    {
        match super::error_classify::classify_text(message) {
            Some(AgentErrorKind::QuotaExceeded(_)) => {
                error.kind = AgentErrorKind::QuotaExceeded(None);
            }
            Some(AgentErrorKind::InsufficientCredits) => {
                error.kind = AgentErrorKind::InsufficientCredits;
            }
            None | Some(AgentErrorKind::RateLimited)
                if super::opencode_reset::usage_window(message).is_some() =>
            {
                error.kind = AgentErrorKind::QuotaExceeded(None);
            }
            _ => {}
        }
    }
    if matches!(error.kind, AgentErrorKind::QuotaExceeded(_)) {
        error.kind =
            AgentErrorKind::QuotaExceeded(super::opencode_reset::quota_reset_at(message, context));
    }
    error
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn map_tokens_sums_output_and_reasoning() {
        let t = OpenCodeTokens {
            input: 10,
            output: 30,
            reasoning: 7,
            cache_read: 2,
            cache_write: 1,
            total: None,
        };
        let u = map_tokens(&t);
        assert_eq!(u.input_tokens, 10);
        assert_eq!(u.output_tokens, 37);
        assert_eq!(u.cache_read_input_tokens, 2);
        assert_eq!(u.cache_creation_input_tokens, 1);
    }

    #[test]
    fn classify_tool_handles_unc_prefix() {
        match classify_tool("unc_save_memory") {
            WorkingActivity::McpToolCall(n) => assert_eq!(n, "save_memory"),
            other => panic!("got {other:?}"),
        }
    }

    #[test]
    fn classify_tool_keeps_plain_name() {
        match classify_tool("bash") {
            WorkingActivity::ToolCall(n) => assert_eq!(n, "bash"),
            other => panic!("got {other:?}"),
        }
    }

    #[test]
    fn classify_tool_uncprefix_with_trailing() {
        match classify_tool("unc_") {
            WorkingActivity::McpToolCall(n) => assert_eq!(n, ""),
            other => panic!("got {other:?}"),
        }
    }

    #[test]
    fn map_error_http_status_priority() {
        assert!(matches!(
            map_error_to_kind("some message", Some(429), None).kind,
            AgentErrorKind::RateLimited
        ));
        assert!(matches!(
            map_error_to_kind("any", Some(529), None).kind,
            AgentErrorKind::Overloaded
        ));
        assert!(matches!(
            map_error_to_kind("nope", Some(401), None).kind,
            AgentErrorKind::AuthFailure
        ));
        assert!(matches!(
            map_error_to_kind("nope", Some(403), None).kind,
            AgentErrorKind::AuthFailure
        ));
    }

    #[test]
    fn map_error_substring_fallback() {
        assert!(matches!(
            map_error_to_kind("rate limit hit", None, None).kind,
            AgentErrorKind::RateLimited
        ));
        assert!(matches!(
            map_error_to_kind("anthropic overloaded", None, None).kind,
            AgentErrorKind::Overloaded
        ));
        assert!(matches!(
            map_error_to_kind("network unavailable", None, None).kind,
            AgentErrorKind::Network
        ));
        // `getaddrinfo`/`ENOTFOUND` is what a real resolver failure carries
        // (`packages/opencode/src/session/retry.ts:37`). The bare word "dns"
        // was deleted in the 2026-08-31 audit — no provider emits it.
        assert!(matches!(
            map_error_to_kind("getaddrinfo ENOTFOUND api.anthropic.com", None, None).kind,
            AgentErrorKind::Network
        ));
        assert!(matches!(
            map_error_to_kind("request timeout", None, None).kind,
            AgentErrorKind::Network
        ));
        assert!(matches!(
            map_error_to_kind("auth failed", None, None).kind,
            AgentErrorKind::AuthFailure
        ));
    }

    #[test]
    fn map_error_shares_quota_wording_with_codex() {
        assert!(matches!(
            map_error_to_kind("UsageLimitExceeded: try again later", None, None).kind,
            AgentErrorKind::QuotaExceeded(None)
        ));
        for msg in ["session budget exceeded", "rateLimitExceeded"] {
            assert!(
                matches!(
                    map_error_to_kind(msg, None, None).kind,
                    AgentErrorKind::RateLimited
                ),
                "{msg} should classify as RateLimited"
            );
        }
        assert!(matches!(
            map_error_to_kind("unauthorized", None, None).kind,
            AgentErrorKind::AuthFailure
        ));
        assert!(matches!(
            map_error_to_kind("upstream returned 529", None, None).kind,
            AgentErrorKind::Overloaded
        ));
    }

    #[test]
    fn map_error_prefers_the_named_error_class() {
        // `ProviderAuthError` decides outright, even against a status that
        // says something else. The class name used to be parsed and dropped.
        let e = map_error_to_kind("boom", Some(429), Some("ProviderAuthError"));
        assert_eq!(e.kind, AgentErrorKind::AuthFailure);
        assert_eq!(e.provider_code.as_deref(), Some("ProviderAuthError"));

        // The generic `APIError` wrapper steps aside and lets the status
        // speak, but still records itself as the provider code.
        let e = map_error_to_kind(
            "This request requires more credits, or fewer max_tokens.",
            Some(402),
            Some("APIError"),
        );
        assert_eq!(e.kind, AgentErrorKind::InsufficientCredits);
        assert_eq!(e.provider_code.as_deref(), Some("APIError"));
        assert_eq!(
            e.message.as_deref(),
            Some("This request requires more credits, or fewer max_tokens.")
        );
    }

    /// OpenRouter's in-flight credit budget, verbatim from a production
    /// session export (2026-10-02). It carries `retry-after: 120`, but the
    /// account balance is what refuses the request, and that has no reset.
    #[test]
    fn map_error_openrouter_in_flight_credit_budget_is_insufficient_credits() {
        let e = map_error_to_kind(
            "This request would exceed your available credits given your current in-flight requests. Retry after in-flight requests settle, or add credits.",
            Some(402),
            Some("APIError"),
        );
        assert_eq!(e.kind, AgentErrorKind::InsufficientCredits);
        assert_eq!(e.provider_code.as_deref(), Some("APIError"));
    }

    #[test]
    fn map_error_oauth_endpoint_failure_preserves_unknown_error_detail() {
        for (message, expected) in [
            ("Token refresh failed: 400", AgentErrorKind::AuthFailure),
            ("Token exchange failed: 403", AgentErrorKind::AuthFailure),
            ("Token refresh failed: 429", AgentErrorKind::RateLimited),
            ("Token refresh failed: 408", AgentErrorKind::Network),
            ("Token exchange failed: 500", AgentErrorKind::Network),
            ("Token refresh failed:", AgentErrorKind::Unknown),
        ] {
            let error = map_error_to_kind(message, None, Some("UnknownError"));
            assert_eq!(error.kind, expected, "{message}");
            assert_eq!(error.provider_code.as_deref(), Some("UnknownError"));
            assert_eq!(error.message.as_deref(), Some(message));
        }
    }

    #[test]
    fn map_error_fallback_other() {
        let e = map_error_to_kind("something weird", None, None);
        assert_eq!(e.kind, AgentErrorKind::Unknown);
        // The prose no longer becomes the kind; it is carried as detail.
        assert_eq!(e.message.as_deref(), Some("something weird"));
        assert_eq!(e.provider_code, None);
    }

    #[test]
    fn map_error_empty_falls_back_to_unknown() {
        let e = map_error_to_kind("", None, None);
        assert_eq!(e.kind, AgentErrorKind::Unknown);
        assert_eq!(e.message, None);
    }
    #[test]
    fn quota_429_keeps_headers_and_only_account_caps_get_deadlines() {
        let mut context = super::super::opencode_reset::OpenCodeErrorContext::default();
        context
            .response_headers
            .insert("Retry-After".into(), "120".into());
        let e = map_error_with_context(
            "Usage limit exceeded",
            Some(429),
            Some("APIError"),
            &context,
        );
        assert_eq!(
            e.kind,
            AgentErrorKind::QuotaExceeded(Some(
                context.received_at + chrono::Duration::seconds(120)
            ))
        );
        assert_eq!(e.provider_code.as_deref(), Some("APIError"));
        for (message, status, name, kind) in [
            (
                "rate limit exceeded",
                429,
                "APIError",
                AgentErrorKind::RateLimited,
            ),
            (
                "usage limit exceeded",
                402,
                "APIError",
                AgentErrorKind::InsufficientCredits,
            ),
            (
                "usage limit exceeded",
                401,
                "APIError",
                AgentErrorKind::AuthFailure,
            ),
            (
                "usage limit exceeded",
                429,
                "ProviderAuthError",
                AgentErrorKind::AuthFailure,
            ),
            (
                "authentication failed; usage limit exceeded",
                429,
                "APIError",
                AgentErrorKind::RateLimited,
            ),
        ] {
            assert_eq!(
                map_error_with_context(message, Some(status), Some(name), &context).kind,
                kind
            );
        }
        assert_eq!(
            map_error_to_kind("usage limit exceeded", Some(429), Some("APIError")).kind,
            AgentErrorKind::QuotaExceeded(None)
        );
    }

    /// Z.AI and Kimi Code wording (cited in `error_classify::TEXT_PHRASES`)
    /// and the generic named-window rule, all on the 429 opencode forwards.
    #[test]
    fn provider_caps_and_balances_on_429_leave_the_rate_limit_reading() {
        let mut context = super::super::opencode_reset::OpenCodeErrorContext::default();
        let hours = |h: i64| Some(context.received_at + chrono::Duration::hours(h));
        let quota = |h: Option<i64>| AgentErrorKind::QuotaExceeded(h.and_then(hours));
        for (message, name, kind) in [
            (
                "Usage limit reached for 5 hour. Your limit will reset at 2026-12-06 19:57:20",
                Some("APIError"),
                quota(Some(5)),
            ),
            (
                "You've reached your 5-hour usage limit. Your quota will reset when the current 5-hour window ends.",
                Some("APIError"),
                quota(Some(5)),
            ),
            (
                "You've reached your weekly (7-day) usage limit. Your quota will reset when the current 7-day window ends.",
                Some("APIError"),
                quota(Some(7 * 24)),
            ),
            (
                "You've reached your monthly usage limit for this billing cycle. Your quota will be refreshed in the next cycle.",
                Some("APIError"),
                quota(None),
            ),
            (
                "limit exceeded, try again in 3 hours",
                Some("UnknownError"),
                quota(Some(3)),
            ),
            ("429: request limit for 3 hours", None, quota(Some(3))),
            (
                "Insufficient balance or no resource package. Please recharge.",
                Some("APIError"),
                AgentErrorKind::InsufficientCredits,
            ),
            (
                "Your GLM Coding Plan package has expired and is temporarily unavailable.",
                Some("APIError"),
                AgentErrorKind::InsufficientCredits,
            ),
            (
                "Your credit balance is insufficient.",
                Some("APIError"),
                AgentErrorKind::InsufficientCredits,
            ),
            (
                "Rate limit reached for requests",
                Some("APIError"),
                AgentErrorKind::RateLimited,
            ),
            (
                "You've reached your concurrent request limit. Please wait for your ongoing requests to finish and try again.",
                Some("APIError"),
                AgentErrorKind::RateLimited,
            ),
            (
                "Overloaded, try again in 2 hours",
                Some("APIError"),
                AgentErrorKind::RateLimited,
            ),
            (
                "authentication failed, retry in 3 hours",
                Some("APIError"),
                AgentErrorKind::RateLimited,
            ),
            (
                "Usage limit reached for 5 hour.",
                Some("ProviderAuthError"),
                AgentErrorKind::AuthFailure,
            ),
        ] {
            assert_eq!(
                map_error_with_context(message, Some(429), name, &context).kind,
                kind,
                "{message}"
            );
        }
        context
            .response_headers
            .insert("retry-after".into(), "120".into());
        assert_eq!(
            map_error_with_context(
                "Usage limit reached for 5 hour.",
                Some(429),
                Some("APIError"),
                &context
            )
            .kind,
            AgentErrorKind::QuotaExceeded(Some(
                context.received_at + chrono::Duration::seconds(120)
            ))
        );
    }
}
