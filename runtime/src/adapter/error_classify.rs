//! One classifier for provider errors, shared by every adapter.
//!
//! Adapters hand in whatever evidence they hold and get back a closed
//! [`AgentErrorKind`] plus the provider's own detail. The rule is
//! **Code beats Status beats Text**: a machine-readable discriminant the
//! provider chose is always better than an HTTP status, and a status is always
//! better than guessing from prose. A code that classifies as
//! [`AgentErrorKind::Network`] only says the HTTP exchange failed. Codex sends
//! `{"httpConnectionFailed":{"httpStatusCode":401}}` for a rejected API key, so
//! a status with its own verdict decides over a transport code. Codex's
//! `responseTooManyFailedAttempts` also defers specifically to 401/403:
//! those statuses identify rejected credentials throughout retry exhaustion.
//!
//! Text matching is on token boundaries, never `contains` on a short word.
//! That is not a stylistic preference — the previous substring matcher tested
//! `contains("rate")` first, so "failed to generate a response" classified as
//! rate-limited, and it tested `timeout` before `auth`, so
//! "401 Unauthorized: upstream timeout" classified as a network fault.

use crate::types::{AgentError, AgentErrorKind};

/// Longest `provider_code` that leaves the classifier.
pub const PROVIDER_CODE_MAX_CHARS: usize = 64;
/// Longest `message` that leaves the classifier.
pub const ERROR_MESSAGE_MAX_CHARS: usize = 400;

/// What an adapter knows about one error.
///
/// Pass as many as are available, in any order; precedence is by kind, not by
/// position in the slice.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ErrorEvidence<'a> {
    /// A machine-readable discriminant the provider chose: codex
    /// `codexErrorInfo`, opencode `error.name`.
    Code(&'a str),
    /// An HTTP status the transport reported.
    Status(u16),
    /// Human-readable prose. Lowest precedence, and never decisive while a
    /// `Code` or `Status` has an opinion.
    Text(&'a str),
}

/// Classify one error.
///
/// Returns `None` for "no decision" — no evidence matched anything known.
/// That is deliberately distinct from `Some(Unknown)`, which means "this is
/// definitely an error and we know no retry will help". Callers that have
/// already established an error occurred (every adapter here) map `None` to
/// [`AgentErrorKind::Unknown`]; `claude.rs` relies on the distinction to keep
/// its own gate as the thing that decides whether a line is an error at all.
pub fn classify(evidence: &[ErrorEvidence<'_>]) -> Option<AgentError> {
    let code = evidence.iter().find_map(|e| match e {
        ErrorEvidence::Code(c) if !c.trim().is_empty() => Some(*c),
        _ => None,
    });
    let status = evidence.iter().find_map(|e| match e {
        ErrorEvidence::Status(s) => Some(*s),
        _ => None,
    });
    let text = evidence.iter().find_map(|e| match e {
        ErrorEvidence::Text(t) if !t.trim().is_empty() => Some(*t),
        _ => None,
    });

    // Code beats Status beats Text, except that a transport code defers to
    // the status it carries; retry exhaustion also defers to auth statuses.
    let kind = match code.and_then(classify_code) {
        // Codex's retry exhaustion retains the provider status;
        // 401/403 identify rejected credentials.
        Some(AgentErrorKind::Overloaded)
            if code
                .is_some_and(|code| code.eq_ignore_ascii_case("responseTooManyFailedAttempts"))
                && matches!(status, Some(401 | 403)) =>
        {
            AgentErrorKind::AuthFailure
        }
        Some(AgentErrorKind::Network) => status
            .and_then(classify_status)
            .unwrap_or(AgentErrorKind::Network),
        Some(kind) => kind,
        None => status
            .and_then(classify_status)
            .or_else(|| text.and_then(classify_text))?,
    };

    // The provider's discriminant, whichever form we have. A `Code` wins even
    // when it did not decide the kind (opencode's `APIError` is a real class
    // name worth recording); the status string is the fallback so an error
    // classified purely from a status is still greppable.
    let provider_code = code
        .map(|c| c.trim().to_string())
        .or_else(|| status.map(|s| s.to_string()))
        .map(|c| truncate_scalars(&c, PROVIDER_CODE_MAX_CHARS));

    let message = text
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .map(|t| truncate_scalars(t, ERROR_MESSAGE_MAX_CHARS));

    Some(AgentError {
        kind,
        provider_code,
        message,
    })
}

/// Cap `s` at `max` Unicode scalar values, appending `…` when it was cut.
///
/// Scalars, not bytes: the input is arbitrary provider text and must not be
/// split mid-codepoint.
pub fn truncate_scalars(s: &str, max: usize) -> String {
    match s.char_indices().nth(max) {
        Some((idx, _)) => format!("{}…", &s[..idx]),
        None => s.to_string(),
    }
}

/// The error for a provider that refused to resume the persisted session
/// ("no rollout found", "session not found; reset required"). Every retry gets
/// the same answer, so it is `Unknown`, which waits for a human, and the
/// provider's words ride in the message.
pub fn session_rejected(message: &str) -> AgentError {
    AgentError {
        kind: AgentErrorKind::Unknown,
        provider_code: None,
        message: Some(truncate_scalars(message, ERROR_MESSAGE_MAX_CHARS)),
    }
}

/// Codex `codexErrorInfo` and opencode `error.name`.
///
/// Every arm below is checked against the provider's own source. Codex
/// citations without a hash are against `openai/codex` at `6042ec3`, read on
/// 2026-10-13; those marked `2c8cfbf` or `0b4f8609` were read on 2026-08-31
/// and the cited code is unchanged at `6042ec3`. opencode citations are
/// against `sst/opencode` at `9f69463`, except the error union, which is
/// cited at tag `v1.19.0` (`733b2c6`), the npm `opencode-ai` 1.19.0 release.
///
/// The codex arm is **total over the app-server enum**
/// (`codex-rs/app-server-protocol/src/protocol/v2/shared.rs:76-131`, 22
/// variants at rust-v0.167.0). The 21 named members and `other` cover the
/// installed app-server's error vocabulary. Listing every member explicitly
/// means a codex release that adds one shows up as a test-visible gap in
/// `codex_error_info_table_is_total`.
///
/// Serde note: the enum mixes unit variants with struct variants carrying
/// `httpStatusCode`, so half of these arrive as a bare string and half as a
/// single-key object. `codex.rs::codex_error_info` unwraps both to the key.
///
/// Anything not listed returns `None` (no decision) rather than a kind:
/// opencode's `NamedError` namespace is open, and its status and message are
/// worth consulting. Codex `other` declines the same way. A codex code that
/// reaches `None` still lands on `Unknown` at the adapter, with the code
/// preserved in `provider_code`.
fn classify_code(code: &str) -> Option<AgentErrorKind> {
    let c = code.trim().to_ascii_lowercase();
    Some(match c.as_str() {
        // ---- codex `codexErrorInfo` ----
        // Transport and 5xx family: exactly the failures a bounded backoff
        // fixes, so each one has to name a kind the retry policy arms on.
        // `protocol/src/error.rs:447-458` builds all four from a connection or
        // stream fault (`ConnectionFailed`, `ResponseStreamFailed`) or from
        // `InternalServerError`, whose own message is "We're currently
        // experiencing high demand, which may cause temporary errors."
        // (`protocol/src/error.rs:153`).
        "httpconnectionfailed"
        | "responsestreamconnectionfailed"
        | "responsestreamdisconnected"
        | "internalservererror" => AgentErrorKind::Network,
        // `protocol/src/error.rs:134` — `ServerOverloaded`'s own message is
        // "Selected model is at capacity. Please try a different model.",
        // asserted end to end at `core/tests/suite/retry_after.rs:378-386`.
        // That is byte-for-byte the message in the production trace.
        "serveroverloaded" => AgentErrorKind::Overloaded,
        // rust-v0.167.0 app-server-protocol/src/protocol/v2/shared.rs:84-85:
        // capacity is unavailable on a route restricted by server policy.
        "policycapacityunavailable" => AgentErrorKind::Overloaded,
        // `protocol/src/error.rs:444` — codex exhausted its own retry budget
        // (`RetryLimit`) against a provider that kept failing. Bounded backoff
        // on our side is the right answer.
        "responsetoomanyfailedattempts" => AgentErrorKind::Overloaded,
        // An account cap, not a blip. `protocol/src/error.rs:222-224` (at
        // `0b4f8609`) folds `UsageLimitReached`, `QuotaExceeded` and
        // `UsageNotIncluded` into this one code, and `is_retryable`
        // (`error.rs:178-192`) calls all three non-retryable: a backoff only
        // spends turns against a wall. The reset time is the only way out, and
        // the app-server drops `resets_at` from the unit variant, so the codex
        // adapter reads it back out of the message ("… try again at 2:54 PM.")
        // and fills it in. Without one, `QuotaExceeded(None)` arms nothing and
        // the row surfaces for a human, which is the right answer for a plan
        // that does not include Codex at all.
        "usagelimitexceeded" => AgentErrorKind::QuotaExceeded(None),
        // `sessionBudgetExceeded` is `error.rs:434` at `2c8cfbf`;
        // `rateLimitExceeded` is `error.rs:435`, newer than the installed
        // 0.149.1 build and named for exactly this kind.
        "sessionbudgetexceeded" | "ratelimitexceeded" => AgentErrorKind::RateLimited,
        // `protocol/src/error.rs:433`. Codex's own message says what recovery
        // is: "Codex ran out of room in the model's context window. Start a
        // new thread or clear earlier history before retrying."
        // (`protocol/src/error.rs:157`). Also the 554 trace's blob.
        "contextwindowexceeded" => AgentErrorKind::ContextExhausted,
        // `protocol/src/error.rs:455` (`RefreshTokenFailed`). In-repo
        // evidence too: `codex.rs` request/turn error fixtures.
        "unauthorized" => AgentErrorKind::AuthFailure,
        // The provider refused the content. `protocol/src/error.rs:157-165`:
        // both carry the server's own message (`#[error("{message}")]`), with
        // fallbacks "This request has been flagged for possible cybersecurity
        // risk." and "This request was blocked due to a misalignment policy
        // violation." (`codex-api/src/api_bridge.rs:288-295`). `retry_delay`
        // returns `None` for both (`error.rs:424-426`): the same content gets
        // the same refusal. `bioPolicy` has no arm because the v2 wire sends
        // it as `other` (`v2/shared.rs:159`); the `biological risk` phrase in
        // `TEXT_PHRASES` catches it.
        "cyberpolicy" | "misalignmentpolicyviolation" => AgentErrorKind::PolicyRefusal,
        // Deliberately `Unknown`: none of these fix themselves on a retry, and
        // `Unknown` is the user-action policy. Each has an explicit arm, so the
        // table is total. All are members of the v2 enum at `app-server-protocol/.../v2/shared.rs:76-128`.
        // - `flexUnavailable`: "Flex capacity unavailable."
        //   (`protocol/src/error.rs:155`), terminal per `retry_delay`
        //   (`error.rs:423`). It arrives with no `httpStatusCode`.
        // - `tooManyDenials`: codex's Guardian approval-review circuit breaker
        //   interrupts the turn after repeated denials of tool calls
        //   (`ext/guardian-reviewer/src/review.rs:188-198`), message
        //   "Automatic approval review rejected too many approval requests for
        //   this turn (…); interrupting the turn."
        //   (`ext/guardian-reviewer/src/reporting.rs:159-161`). Guardian runs
        //   inside codex, and the model provider takes no part in the denial.
        "badrequest"
        | "threadrollbackfailed"
        | "sandboxerror"
        | "activeturnnotsteerable"
        | "flexunavailable"
        | "toomanydenials" => AgentErrorKind::Unknown,
        // The catch-all (`v2/shared.rs:121-127`). Core folds every detail it
        // has no code for into it (`protocol/src/error.rs:513`): stream and
        // timeout faults, content filtering, `InvalidPrompt`, `BioPolicy`. The
        // code names no kind, so the prose decides, as it does for an
        // undeclared opencode name. No phrase match still lands on `Unknown`
        // at the adapter with `provider_code: "other"`.
        // v0.167.0 shared.rs: missing-model detail remains in the message.
        "other" | "modelnotfound" => return None,

        // ---- opencode `NamedError` class names ----
        // The complete set an assistant message can carry is the eight-member
        // union at `packages/sdk/js/src/v2/gen/types.gen.ts:341-349`, declared
        // at `packages/schema/src/v1/session.ts:385-394` (both at `v1.19.0`).
        //
        // `ProviderAuthError` — `session.ts:38`.
        "providerautherror" => AgentErrorKind::AuthFailure,
        // `ContextOverflowError` — `session.ts:57`, raised by
        // `message-v2.ts:686` and `:721` whenever `parseAPICallError` or
        // `parseStreamError` returns `type: "context_overflow"`. That covers a
        // 413, an `error.code === "context_length_exceeded"`, and 27 provider
        // wordings in `packages/llm/src/provider-error.ts:4-32` — most of
        // which none of our four context phrases match ("request_too_large",
        // "reduce the length of the messages", "maximum context length is N
        // tokens"). Without this arm those land on `Unknown`, which never
        // retries and never compacts. opencode agrees on the policy:
        // `session/retry.ts:87` refuses to retry a context overflow.
        "contextoverflowerror" => AgentErrorKind::ContextExhausted,
        // `APIError` (`session.ts:48`) is the generic wrapper — the
        // `statusCode` and `message` under `data` carry the real signal, so
        // decline and let them decide. `MessageAbortedError` (`session.ts:43`)
        // is an interrupt we asked for and is filtered out by the aggregator
        // before it reaches here; declining is defence-in-depth, never a
        // classification.
        "apierror" | "messageabortederror" => return None,

        // The remaining four members of that union — `UnknownError`,
        // `MessageOutputLengthError`, `StructuredOutputError`,
        // `ContentFilterError` — are deliberately NOT listed. Declining sends
        // them to the text fallback and then to `Unknown` at the adapter,
        // which is both the right kind (none is fixed by a retry) and the
        // right precedence: `UnknownError`'s message is an arbitrary JS error
        // string (`message-v2.ts:699`) that the text table should still get to
        // read. Naming them here would suppress that.
        _ => return None,
    })
}

/// HTTP status, when no code decided.
///
/// Every arm is cited the same way as [`classify_code`].
fn classify_status(status: u16) -> Option<AgentErrorKind> {
    Some(match status {
        // opencode keys its two gateway-auth messages on exactly these two
        // (`packages/opencode/src/provider/error.ts:60-65`).
        401 | 403 => AgentErrorKind::AuthFailure,
        // Out of credits. Real captured evidence, both OpenRouter: the
        // opencode payload in `opencode_sse.rs` — `{"name":"APIError","data":
        // {"message":"This request requires more credits, or fewer
        // max_tokens.","statusCode":402,"isRetryable":false}}` — and the
        // in-flight variant from a production session export (2026-10-02),
        // "This request would exceed your available credits given your
        // current in-flight requests. Retry after in-flight requests settle,
        // or add credits." with `metadata.reason: in_flight_budget_exhausted`
        // and `retry-after: 120`. Both mean the account balance cannot pay for
        // the request. A balance has no reset, so this is not a quota: the
        // `retry-after` hint keeps failing until someone adds credits.
        402 => AgentErrorKind::InsufficientCredits,
        // `packages/opencode/src/provider/error.ts:175` treats a 413 as a
        // context overflow outright, ahead of any message matching.
        413 => AgentErrorKind::ContextExhausted,
        // `packages/opencode/src/session/retry.ts:34` — first retryable
        // pattern is `/429|500|502|503|504|524/`.
        429 => AgentErrorKind::RateLimited,
        // Anthropic's overload status. No provider-repo citation: neither
        // codex nor opencode names 529, and Node has no reason phrase for it.
        // The evidence is our own PTY capture,
        // `runtime/tests/fixtures/claude_api_error_overloaded_retry` — "API
        // Error: 529 Overloaded."
        529 => AgentErrorKind::Overloaded,
        // Same `retry.ts:34` pattern, plus `retry.ts:90-94`: "5xx errors are
        // transient server failures and should always be retried, even when
        // the provider SDK doesn't explicitly mark them as retryable." 524 is
        // Cloudflare's origin timeout and rides in that same pattern.
        500 | 502 | 503 | 504 | 524 => AgentErrorKind::Network,
        _ => return None,
    })
}

/// Prose phrases, in precedence order.
///
/// Auth comes before network on purpose: the old chain tested `timeout` first,
/// so an auth failure whose message mentioned a timeout was reported as a
/// network fault.
///
/// Policy refusals come first of all. A refusal is the provider's verdict on
/// the content, and a refusal message that also named a timeout or an auth
/// word would otherwise retry, or send a human to reconnect an account that
/// works.
///
/// **Every entry carries a citation.** Three kinds appear:
///
/// - `codex:` — `openai/codex` @ `2c8cfbf`, paths under `codex-rs/`.
/// - `opencode:` — `sst/opencode` @ `9f69463`, paths under `packages/`.
/// - `fixture:` — a PTY capture under `runtime/tests/fixtures/`. These are
///   Claude Code's own on-screen banners, which no third-party repo can
///   source; the capture is the primary evidence.
///
/// An entry with no citation is marked `UNVERIFIED` and says what was searched.
///
/// `node:` cites Node's `http.STATUS_CODES` reason phrases, which reach us as
/// prose through opencode's `provider/error.ts:37-41` — when an `APICallError`
/// has an empty message, opencode substitutes the status's reason phrase.
const TEXT_PHRASES: &[(&str, AgentErrorKind)] = &[
    // ---- policy refusal ----
    // codex `bioPolicy`, which the v2 wire sends as `other` (`app-server-protocol/
    // src/protocol/v2/shared.rs:159`), so only its message names it. codex:
    // `codex-api/src/api_bridge.rs:291` fallback "This content was flagged for
    // possible biological risk."; server wording in
    // `core/tests/suite/safety_check_downgrade.rs:41` "This request has been
    // flagged for possible biological risk."
    ("biological risk", AgentErrorKind::PolicyRefusal),
    // ---- auth ----
    // node: STATUS_CODES[401]. opencode: `provider/error.ts:61` — "Unauthorized:
    // request was blocked by a gateway or proxy…". codex: `CodexErrorInfo::Unauthorized`.
    ("unauthorized", AgentErrorKind::AuthFailure),
    // codex: `core/src/client.rs:2457` "provider authentication recovery failed";
    // `model-provider/src/auth.rs:164` "managed authentication is unavailable".
    ("authentication", AgentErrorKind::AuthFailure),
    // codex: `http-client/src/route_aware_client_pool.rs:127` "tunnel error:
    // proxy authorization required". opencode: `core/src/integration.ts:480`
    // "Authorization failed".
    ("authorization", AgentErrorKind::AuthFailure),
    // codex: `login/src/device_code_auth.rs:143` "device auth failed with
    // status {}"; `app-server-transport/…/remote_control/websocket.rs:1426`
    // "remote control websocket auth failed with HTTP {}".
    ("auth failed", AgentErrorKind::AuthFailure),
    // codex: `codex-api/src/auth.rs:13` `#[error("transient auth error: {0}")]`
    // is the token-refresh transport failing, which codex retries itself; it
    // must precede the `auth error` phrase below, which it contains.
    ("transient auth error", AgentErrorKind::Network),
    // Any other `auth error` names a credential failure.
    ("auth error", AgentErrorKind::AuthFailure),
    // Codex rust-v0.167.0 login/src/auth/manager.rs:224-229. These
    // sentences identify permanent refresh failures.
    (
        "your access token could not be refreshed",
        AgentErrorKind::AuthFailure,
    ),
    // codex rust-v0.167.0 login/src/auth/manager.rs:1362,1455.
    ("chatgpt login is required", AgentErrorKind::AuthFailure),
    // Recorded 0.167.0 response endpoint rejection without credentials.
    (
        "missing bearer or basic authentication",
        AgentErrorKind::AuthFailure,
    ),
    // UNVERIFIED. Carried from the pre-existing `claude.rs` pattern list. The
    // only hit in either provider repo is an unrelated console UI string
    // (opencode `console/app/src/i18n/en.ts:378` "Invalid API key."), and no
    // fixture here captures it. Kept because Claude Code's own auth banner is
    // the thing this was written for and deleting it would silently drop the
    // one auth wording the claude adapter is most likely to meet. Searched:
    // both provider repos for the literal, all 78 fixtures, `spec/`.
    ("invalid api key", AgentErrorKind::AuthFailure),
    // node: STATUS_CODES[401]/[403] as bare numbers. Claude Code prefixes the
    // status into the banner — fixture: `claude_api_error_500` renders
    // "API Error: 500 {…}", the same shape a 401 or 403 takes. No fixture
    // captures those two numbers in a banner, so the SHAPE is verified and the
    // specific numbers are not.
    ("401", AgentErrorKind::AuthFailure),
    ("403", AgentErrorKind::AuthFailure),
    // ---- account quota ----
    // The two Claude Code banner phrases are unreachable from the claude
    // adapter: `claude.rs:2207-2221` matches its own quota banner first,
    // because it also has to parse the reset time out of the same line, and
    // `classify_text` is only ever reached from `api_error_frame`, i.e. for an
    // `API Error:` banner, which never carries quota wording. Kept as the
    // fixture-verified record of what those banners say, so a caller that
    // does feed quota prose here gets the right kind.
    // Bare `usage limit` is NOT here: it is ordinary English, and only the
    // codex code spellings further down are specific enough to name a cap.
    // fixture: `interactive_usage/0004` — "out of extra usage · resets 7pm
    // (Europe/Istanbul)".
    ("out of extra usage", AgentErrorKind::QuotaExceeded(None)),
    // fixture: `claude_quota_idle_prompt/0000`,
    // `claude_quota_stale_scrollback/0000`, `claude_quota_newer_than_response`
    // — "hit your session limit · resets 3:20pm (UTC)".
    (
        "hit your session limit",
        AgentErrorKind::QuotaExceeded(None),
    ),
    // The provider caps below reach us through opencode, whose APIError
    // carries the provider's own message over an HTTP 429 that would
    // otherwise read as a short rate limit (`opencode_mapper.rs`).
    // Z.AI (docs.z.ai/api-reference/api-code, fetched 2026-12-06): 1308
    // "Usage limit reached for {number} {unit}. Your limit will reset at
    // {next_flush_time}"; 1316-1321 "Usage limit reached for the past 5
    // hours." / "… the past 7 days." Captured from opencode 1.19.6 on
    // `zai-coding-plan`: 429 body `{"error":{"code":"1308","message":"Usage
    // limit reached for 5 hour. Your limit will reset at 2026-12-06 19:57:20"}}`.
    ("usage limit reached", AgentErrorKind::QuotaExceeded(None)),
    // Z.AI 1308 (above) and 1310 "Weekly/Monthly Limit Exhausted. Your limit
    // will reset at {next_flush_time}".
    ("limit will reset", AgentErrorKind::QuotaExceeded(None)),
    // Kimi Code (kimi.com/code/docs/en/kimi-code/error-reference.html,
    // fetched 2026-12-06), HTTP 429: "You've reached your 5-hour usage limit.
    // Your quota will reset when the current 5-hour window ends." and the
    // weekly "(7-day)" variant with "… current 7-day window ends."
    ("quota will reset", AgentErrorKind::QuotaExceeded(None)),
    // Kimi Code, same page: "You've reached your monthly usage limit for this
    // billing cycle. Your quota will be refreshed in the next cycle."
    (
        "quota will be refreshed",
        AgentErrorKind::QuotaExceeded(None),
    ),
    // ---- insufficient credits ----
    // After the quota block on purpose: Z.AI 1316/1317 say "Usage limit
    // reached for the past 5 hours. Insufficient balance for extra usage.
    // Resets at …", a cap with a reset, which the quota phrase claims first.
    // Z.AI (api-code page above) 1113, HTTP 429: "Insufficient balance or no
    // resource package. Please recharge."
    ("insufficient balance", AgentErrorKind::InsufficientCredits),
    // Kimi Code (error reference above), HTTP 429: "Your credit balance is
    // insufficient." Moonshot platform (platform.kimi.ai/docs/api/errors.md)
    // `exceeded_current_quota_error`, typical message "Account balance is
    // insufficient or the account has been disabled".
    (
        "balance is insufficient",
        AgentErrorKind::InsufficientCredits,
    ),
    // Kimi Code, HTTP 429: "Your organization's Extra Usage balance has run
    // out."
    ("balance has run out", AgentErrorKind::InsufficientCredits),
    // Kimi Code, HTTP 429: "You've reached the Extra Usage limit set for your
    // account by your organization."
    ("extra usage limit", AgentErrorKind::InsufficientCredits),
    // Z.AI 1309, HTTP 429: "Your GLM Coding Plan package has expired and is
    // temporarily unavailable."; 1314: "Your enterprise package has expired."
    ("package has expired", AgentErrorKind::InsufficientCredits),
    // ---- context ----
    // codex: `protocol/src/error.rs:157` — "Codex ran out of room in the
    // model's context window." opencode: `llm/src/provider-error.ts:8`
    // `/exceeds the context window/i` and `:20` `/context window exceeds limit/i`.
    ("context window", AgentErrorKind::ContextExhausted),
    // opencode: `llm/src/provider-error.ts:19,22,24,25`
    // (`/greater than the context length/i`, `/context[_ ]length[_ ]exceeded/i`,
    // `/context length is only \d+ tokens/i`, `/input length.*exceeds.*context length/i`).
    ("context length", AgentErrorKind::ContextExhausted),
    // opencode: `llm/src/provider-error.ts:30` `/too many tokens/i`.
    ("too many tokens", AgentErrorKind::ContextExhausted),
    // opencode: `llm/src/provider-error.ts:5` `/prompt is too long/i`.
    ("prompt is too long", AgentErrorKind::ContextExhausted),
    // ---- rate limit ----
    // opencode: `session/retry.ts:35` `/…|rate limit|rate-limit|rate_limit|…/i`
    // (`rate_limit` and `rate-limit` tokenize to this same pair, so one entry
    // covers all three spellings). codex: `protocol/src/error.rs:159`
    // `#[error("rate limit exceeded: {0}")]`.
    ("rate limit", AgentErrorKind::RateLimited),
    // opencode: `session/retry.ts:34` `/429|500|502|503|504|524/`.
    ("429", AgentErrorKind::RateLimited),
    // The three codex codes again, as single lowercase tokens. They matter
    // because a camelCase code flattened into prose tokenizes to ONE token, so
    // the spaced phrases below cannot reach it. codex:
    // `app-server-protocol/…/v2/shared.rs:78-83`.
    // Same kinds as the code arm, see `classify_code` for why a usage limit is
    // a quota.
    ("usagelimitexceeded", AgentErrorKind::QuotaExceeded(None)),
    ("sessionbudgetexceeded", AgentErrorKind::RateLimited),
    ("ratelimitexceeded", AgentErrorKind::RateLimited),
    // The same three in codex's snake_case rendering, which tokenizes to the
    // separated words. codex: `protocol/src/protocol.rs:1824-1832`, whose
    // `#[serde(rename_all = "snake_case")]` emits `usage_limit_exceeded`,
    // `session_budget_exceeded`, `rate_limit_exceeded`.
    ("usage limit exceeded", AgentErrorKind::QuotaExceeded(None)),
    ("session budget exceeded", AgentErrorKind::RateLimited),
    // ---- overload ----
    // opencode: `session/retry.ts:36` `/overloaded|…/i`, and `:145` maps a
    // message containing "Overloaded" to "Provider is overloaded".
    // fixture: `claude_api_error_overloaded_retry` — "API Error: 529 Overloaded."
    ("overload", AgentErrorKind::Overloaded),
    // fixture: same. See the 529 arm of `classify_status` for why there is no
    // provider-repo citation for this number.
    ("529", AgentErrorKind::Overloaded),
    // ---- network / transport / 5xx ----
    // The 5xx reason phrases are here so claude's `● API Error: 500 Internal
    // server error` lands on the same kind as an HTTP 500 from codex or
    // opencode, and so opencode's empty-message fallback (which substitutes
    // the Node reason phrase) classifies without a status.
    // opencode: `session/retry.ts:37` `/…|network[-_\s]error|…/i`.
    // codex: `http-client/src/error.rs`.
    ("network", AgentErrorKind::Network),
    // opencode: `session/retry.ts:37` `/…|connection error|connection refused|…/i`.
    ("connection error", AgentErrorKind::Network),
    ("connection refused", AgentErrorKind::Network),
    // opencode: `session/message-v2.ts:630-632` builds an `APIError` with the
    // literal message "Connection reset by server" for `ECONNRESET`.
    ("connection reset", AgentErrorKind::Network),
    // opencode: `session/retry.ts:38`
    // `/\b(?:request|response|connection|network|stream|read) (?:timeout|timed out|time out)\b/i`.
    ("connection timed out", AgentErrorKind::Network),
    // fixture: `claude_api_error_connection_closed` — "API Error: Connection
    // closed mid-response. The response above may be incomplete."
    // opencode: `session/retry.ts:37` `/…|socket connection was closed|…/i`.
    ("connection closed", AgentErrorKind::Network),
    // codex: `protocol/src/error.rs:504` — `ConnectionFailedError`'s Display is
    // "Connection failed: {source}". This is the text fallback for the
    // `httpConnectionFailed` code above, for the paths that lose the code.
    ("connection failed", AgentErrorKind::Network),
    // The syscall and resolver tokens a Node-side transport fault actually
    // carries. opencode: `session/retry.ts:37`
    // `/…|getaddrinfo|enotfound|eai_again|econnrefused|econnreset|etimedout/i`.
    // Without these a raw `getaddrinfo ENOTFOUND api.anthropic.com` reaching us
    // as a bare `UnknownError` message lands on `Unknown`, which never retries
    // — a transient DNS blip taking the user-action policy.
    ("getaddrinfo", AgentErrorKind::Network),
    ("enotfound", AgentErrorKind::Network),
    ("eai again", AgentErrorKind::Network),
    ("econnrefused", AgentErrorKind::Network),
    ("econnreset", AgentErrorKind::Network),
    // undici (Node/Bun `fetch`, used by opencode's providers): a request that
    // never got a response rejects with `TypeError: fetch failed`; opencode's
    // `MessageV2.fromError` wraps it as UnknownError with that message.
    ("fetch failed", AgentErrorKind::Network),
    // node `_http_client.js` `connResetException('socket hang up')`: the peer
    // closed the connection before responding.
    ("socket hang up", AgentErrorKind::Network),
    ("etimedout", AgentErrorKind::Network),
    // opencode: `session/retry.ts:38` `/^timeout$/i`. codex:
    // `protocol/src/error.rs:108` "timeout waiting for child process to exit".
    ("timeout", AgentErrorKind::Network),
    // opencode: `session/retry.ts:38` (`timed out` branch). codex:
    // `protocol/src/error.rs:110` `#[error("request timed out")]`.
    ("timed out", AgentErrorKind::Network),
    // node: STATUS_CODES[500]. opencode: `session/retry.ts:36`
    // `/…|internal server error|…/i`. fixture: `claude_api_error_500_bullet` —
    // "API Error: 500 Internal server error. This is a server-side issue,
    // usually temporary".
    ("internal server error", AgentErrorKind::Network),
    // node: STATUS_CODES[502], reachable as prose via `provider/error.ts:38`.
    ("bad gateway", AgentErrorKind::Network),
    // node: STATUS_CODES[503]. opencode: `session/retry.ts:36`
    // `/…|service unavailable|service_unavailable|service-unavailable|…/i`.
    ("service unavailable", AgentErrorKind::Network),
    // node: STATUS_CODES[504], reachable as prose via `provider/error.ts:38`.
    ("gateway timeout", AgentErrorKind::Network),
];

/// Classify prose. Public so `claude.rs` can run a confirmed banner's detail
/// through this table rather than keeping its own copy of it.
pub fn classify_text(text: &str) -> Option<AgentErrorKind> {
    if let Some(kind) = classify_oauth_endpoint_failure(text) {
        return Some(kind);
    }
    // undici aborts a response body stream mid-read with `TypeError:
    // terminated`, which opencode surfaces as the bare message `terminated`.
    // Matched only as the whole message: the word alone in prose ("the user
    // terminated the run") names no transport failure.
    if text.trim().eq_ignore_ascii_case("terminated") {
        return Some(AgentErrorKind::Network);
    }
    let tokens = tokenize(text);
    if tokens.is_empty() {
        return None;
    }
    TEXT_PHRASES
        .iter()
        .find(|(phrase, _)| contains_phrase(&tokens, phrase))
        .map(|(_, kind)| kind.clone())
}

/// OpenCode v1.19.5, `packages/opencode/src/plugin/openai/codex.ts`:
/// refreshAccessToken (line 135) and token exchange throw plain Error values
/// with `Token refresh failed: ${response.status}` / `Token exchange failed:`.
/// `session/message-v2.ts::fromError` wraps these in UnknownError without an
/// HTTP status field, so parse only this anchored endpoint-error shape.
fn classify_oauth_endpoint_failure(text: &str) -> Option<AgentErrorKind> {
    let lower = text.trim().to_ascii_lowercase();
    let status = lower
        .strip_prefix("token refresh failed:")
        .or_else(|| lower.strip_prefix("token exchange failed:"))?;
    Some(match status.trim().parse::<u16>() {
        Ok(400 | 401 | 403) => AgentErrorKind::AuthFailure,
        Ok(429) => AgentErrorKind::RateLimited,
        Ok(408 | 500..=599) => AgentErrorKind::Network,
        _ => AgentErrorKind::Unknown,
    })
}

/// Split on anything that is not alphanumeric, lowercasing as we go.
///
/// Splitting is what keeps `generate`/`moderate`/`separate` off the `rate`
/// phrase: they are whole tokens of their own, not substrings to be scanned.
fn tokenize(text: &str) -> Vec<String> {
    text.split(|c: char| !c.is_alphanumeric())
        .filter(|t| !t.is_empty())
        .map(|t| t.to_lowercase())
        .collect()
}

/// True when `phrase`'s tokens appear as a contiguous run inside `tokens`.
///
/// Each token matches exactly, or exactly plus one of [`TOKEN_INFLECTIONS`].
/// Numeric phrase tokens match exactly and nothing else, so `429` does not
/// match the `4291` in a request id.
fn contains_phrase(tokens: &[String], phrase: &str) -> bool {
    let needle = tokenize(phrase);
    if needle.is_empty() || needle.len() > tokens.len() {
        return false;
    }
    tokens.windows(needle.len()).any(|window| {
        window
            .iter()
            .zip(&needle)
            .all(|(actual, want)| token_matches(actual, want))
    })
}

/// The endings an alphabetic phrase token is allowed to pick up in provider
/// prose. Plural and participle, named one by one.
///
/// The list is short on purpose. A phrase token that matched every word
/// sharing its prefix let `auth failed` swallow `author failed to generate a
/// response`, and with no code and no status behind it that lands on
/// `AuthFailure`, which is the user-action policy: nothing retries, and a
/// failure nobody classified waits for a human who was never told.
const TOKEN_INFLECTIONS: &[&str] = &["s", "es", "d", "ed", "ing"];

fn token_matches(actual: &str, want: &str) -> bool {
    if actual == want {
        return true;
    }
    // `429` must not reach `4290`, and no digit run inflects.
    if want.chars().all(|c| c.is_ascii_digit()) {
        return false;
    }
    match actual.strip_prefix(want) {
        Some(rest) => TOKEN_INFLECTIONS.contains(&rest),
        None => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn kind(evidence: &[ErrorEvidence<'_>]) -> Option<AgentErrorKind> {
        classify(evidence).map(|e| e.kind)
    }

    #[test]
    fn transport_prose_is_network_and_auth_prose_stays_auth() {
        for (text, expected) in [
            (
                "transient auth error: error sending request",
                Some(AgentErrorKind::Network),
            ),
            (
                "auth error: token revoked",
                Some(AgentErrorKind::AuthFailure),
            ),
            ("TypeError: fetch failed", Some(AgentErrorKind::Network)),
            ("socket hang up", Some(AgentErrorKind::Network)),
            ("terminated", Some(AgentErrorKind::Network)),
            ("  Terminated\n", Some(AgentErrorKind::Network)),
            ("terminated early by user", None),
            ("the user terminated the run", None),
            ("determinated", None),
        ] {
            assert_eq!(classify_text(text), expected, "{text}");
        }
        // Opencode's UnknownError carrying the transport message.
        assert_eq!(
            kind(&[
                ErrorEvidence::Code("UnknownError"),
                ErrorEvidence::Text("terminated"),
            ]),
            Some(AgentErrorKind::Network)
        );
    }

    #[test]
    fn oauth_endpoint_failures_parse_the_anchored_status() {
        for operation in ["refresh", "exchange"] {
            for (status, expected) in [
                ("400", AgentErrorKind::AuthFailure),
                ("401", AgentErrorKind::AuthFailure),
                ("403", AgentErrorKind::AuthFailure),
                ("429", AgentErrorKind::RateLimited),
                ("408", AgentErrorKind::Network),
                ("500", AgentErrorKind::Network),
                ("599", AgentErrorKind::Network),
                ("404", AgentErrorKind::Unknown),
                ("422", AgentErrorKind::Unknown),
                ("", AgentErrorKind::Unknown),
                ("4010", AgentErrorKind::Unknown),
                ("bad status", AgentErrorKind::Unknown),
                ("400 Unauthorized", AgentErrorKind::Unknown),
            ] {
                let message = format!("Token {operation} failed: {status}");
                let error = classify(&[
                    ErrorEvidence::Code("UnknownError"),
                    ErrorEvidence::Text(&message),
                ])
                .expect(&message);
                assert_eq!(error.kind, expected, "{message}");
                assert_eq!(error.provider_code.as_deref(), Some("UnknownError"));
                assert_eq!(error.message.as_deref(), Some(message.trim()));
            }
        }
        for message in [
            "src/login.ts: Token refresh failed: 400",
            "$ echo Token exchange failed: 400",
            "could not save refresh token: disk full",
            "Token refresh failed without a status",
        ] {
            assert_eq!(classify_text(message), None, "{message}");
        }
        assert_eq!(classify(&[ErrorEvidence::Status(400)]), None);
        assert_eq!(
            kind(&[
                ErrorEvidence::Code("APIError"),
                ErrorEvidence::Status(429),
                ErrorEvidence::Text("Token refresh failed: 400"),
            ]),
            Some(AgentErrorKind::RateLimited)
        );
    }

    /// Every member of the codex app-server `codexErrorInfo` enum, read from
    /// `codex-rs/app-server-protocol/src/protocol/v2/shared.rs:76-128` at
    /// `openai/codex` `6042ec3` and cross-checked against the string table of
    /// the installed `codex` 0.162.1 binary, which has all 19 named members.
    /// If codex adds one, this test is where the gap should be noticed.
    ///
    /// `None` is the one member that declines: `other` names no kind, so the
    /// prose decides.
    #[test]
    fn codex_error_info_table_is_total() {
        let cases: &[(&str, Option<AgentErrorKind>)] = &[
            (
                "contextWindowExceeded",
                Some(AgentErrorKind::ContextExhausted),
            ),
            ("sessionBudgetExceeded", Some(AgentErrorKind::RateLimited)),
            (
                "usageLimitExceeded",
                Some(AgentErrorKind::QuotaExceeded(None)),
            ),
            ("rateLimitExceeded", Some(AgentErrorKind::RateLimited)),
            ("flexUnavailable", Some(AgentErrorKind::Unknown)),
            ("serverOverloaded", Some(AgentErrorKind::Overloaded)),
            (
                "policyCapacityUnavailable",
                Some(AgentErrorKind::Overloaded),
            ),
            ("modelNotFound", None),
            ("cyberPolicy", Some(AgentErrorKind::PolicyRefusal)),
            (
                "misalignmentPolicyViolation",
                Some(AgentErrorKind::PolicyRefusal),
            ),
            ("tooManyDenials", Some(AgentErrorKind::Unknown)),
            ("httpConnectionFailed", Some(AgentErrorKind::Network)),
            (
                "responseStreamConnectionFailed",
                Some(AgentErrorKind::Network),
            ),
            ("internalServerError", Some(AgentErrorKind::Network)),
            ("unauthorized", Some(AgentErrorKind::AuthFailure)),
            ("badRequest", Some(AgentErrorKind::Unknown)),
            ("threadRollbackFailed", Some(AgentErrorKind::Unknown)),
            ("sandboxError", Some(AgentErrorKind::Unknown)),
            ("responseStreamDisconnected", Some(AgentErrorKind::Network)),
            (
                "responseTooManyFailedAttempts",
                Some(AgentErrorKind::Overloaded),
            ),
            ("activeTurnNotSteerable", Some(AgentErrorKind::Unknown)),
            ("other", None),
        ];
        assert_eq!(
            cases.len(),
            22,
            "codex app-server `CodexErrorInfo` has 22 variants at rust-v0.167.0"
        );
        for (code, want) in cases {
            let code = *code;
            assert_eq!(&classify_code(code), want, "codexErrorInfo {code}");
            let Some(want) = want else { continue };
            let classified = classify(&[ErrorEvidence::Code(code)])
                .unwrap_or_else(|| panic!("codexErrorInfo {code} must classify"));
            assert_eq!(&classified.kind, want, "codexErrorInfo {code}");
            // Verbatim, including the members parked on `Unknown`. Remapping
            // one later is then a one-line change with the evidence already on
            // the wire, rather than an archaeology exercise.
            assert_eq!(
                classified.provider_code.as_deref(),
                Some(code),
                "codexErrorInfo {code} must be recorded verbatim"
            );
        }
    }

    /// `bioPolicy` reaches the v2 wire as `other`, so its message is the only
    /// evidence. Both wordings codex can send name the refusal.
    #[test]
    fn codex_other_with_bio_policy_text_is_a_policy_refusal() {
        for msg in [
            "This content was flagged for possible biological risk.",
            "This request has been flagged for possible biological risk.",
        ] {
            let classified = classify(&[ErrorEvidence::Code("other"), ErrorEvidence::Text(msg)])
                .expect("bio refusal must classify");
            assert_eq!(classified.kind, AgentErrorKind::PolicyRefusal, "{msg}");
            assert_eq!(classified.provider_code.as_deref(), Some("other"));
            assert_eq!(classified.message.as_deref(), Some(msg));
        }
    }

    /// `other` declines, so its prose decides like any undeclared code, and
    /// prose naming nothing leaves the decision to the adapter.
    #[test]
    fn codex_other_defers_to_prose() {
        assert_eq!(
            kind(&[
                ErrorEvidence::Code("other"),
                ErrorEvidence::Text("stream error: request timed out"),
            ]),
            Some(AgentErrorKind::Network)
        );
        assert_eq!(
            kind(&[
                ErrorEvidence::Code("other"),
                ErrorEvidence::Text("This prompt was rejected."),
            ]),
            None
        );
    }

    /// The e2e fake opencode scripts a policy refusal as `APIError` with a
    /// status that names no kind, so the phrase alone has to decide it.
    #[test]
    fn opencode_api_error_with_bio_policy_text_is_a_policy_refusal() {
        assert_eq!(
            kind(&[
                ErrorEvidence::Code("APIError"),
                ErrorEvidence::Status(418),
                ErrorEvidence::Text("scripted biological risk"),
            ]),
            Some(AgentErrorKind::PolicyRefusal)
        );
    }

    /// The policy phrase outranks every other table entry, so a refusal that
    /// also mentions a timeout is not retried.
    #[test]
    fn policy_refusal_prose_outranks_network_prose() {
        assert_eq!(
            classify_text("flagged for possible biological risk; connection timed out"),
            Some(AgentErrorKind::PolicyRefusal)
        );
    }

    /// `None` means "no decision", and it is load-bearing: `claude.rs` calls
    /// this only for text a gate has already confirmed is an error, so a
    /// classifier that answered `Unknown` for anything at all would give the
    /// caller no way to say "not my decision".
    #[test]
    fn text_that_names_no_failure_declines_rather_than_returning_unknown() {
        for msg in [
            "something weird",
            "Read 42 lines from src/main.rs",
            "the build finished",
            "$ cargo test --lib",
        ] {
            assert_eq!(
                classify_text(msg),
                None,
                "{msg:?} must yield no decision, not Unknown"
            );
            assert_eq!(kind(&[ErrorEvidence::Text(msg)]), None, "{msg:?}");
        }
    }

    /// This table names kinds; it does NOT decide whether a line is an error.
    ///
    /// A grep result quoting this codebase's own error kinds contains those
    /// words legitimately, and `classify_text` will happily name a kind for
    /// it — correctly, because it was asked "what failure does this text
    /// describe", not "is this a failure". Keeping the two apart is why
    /// `claude.rs` gates on its anchored `starts_with` table first and only
    /// then asks for a kind; `claude.rs::classify_error` has the paired
    /// assertions that such a line never becomes an `Errored` transition.
    #[test]
    fn naming_a_kind_is_not_the_same_as_deciding_a_line_is_an_error() {
        let grep_hit = "runtime/src/wire.rs:120:    AgentErrorKind::Overloaded";
        assert_eq!(
            classify_text(grep_hit),
            Some(AgentErrorKind::Overloaded),
            "the text does describe an overload; the GATE is what rejects this line"
        );
    }

    /// The eight `error.name` values an opencode assistant message can carry,
    /// per the union at `packages/sdk/js/src/v2/gen/types.gen.ts:341-349` at
    /// opencode `v1.19.0`.
    #[test]
    fn opencode_named_errors() {
        assert_eq!(
            kind(&[ErrorEvidence::Code("ProviderAuthError")]),
            Some(AgentErrorKind::AuthFailure)
        );
        // Decisive on its own: a context overflow reaches us with no status
        // and with a provider-specific message the text table cannot cover.
        assert_eq!(
            kind(&[ErrorEvidence::Code("ContextOverflowError")]),
            Some(AgentErrorKind::ContextExhausted)
        );
        // The message opencode actually attaches for a 413 or a
        // `context_length_exceeded` code (`provider/error.ts:175`,
        // `message-v2.ts:686`) is provider prose the phrase table misses —
        // which is the whole reason the name has to decide.
        assert_eq!(
            kind(&[
                ErrorEvidence::Code("ContextOverflowError"),
                ErrorEvidence::Text("request_too_large: reduce the length of the messages"),
            ]),
            Some(AgentErrorKind::ContextExhausted)
        );
        // The other four members decline so the text still gets a say, and
        // land on `Unknown` at the adapter.
        for name in [
            "UnknownError",
            "MessageOutputLengthError",
            "StructuredOutputError",
            "ContentFilterError",
        ] {
            assert_eq!(
                kind(&[ErrorEvidence::Code(name)]),
                None,
                "{name} must decline, not classify"
            );
        }
        // `APIError` declines so the status decides.
        assert_eq!(
            kind(&[ErrorEvidence::Code("APIError"), ErrorEvidence::Status(402)]),
            Some(AgentErrorKind::InsufficientCredits)
        );
        assert_eq!(kind(&[ErrorEvidence::Code("APIError")]), None);
        assert_eq!(kind(&[ErrorEvidence::Code("MessageAbortedError")]), None);
    }

    #[test]
    fn status_table() {
        for (status, want) in [
            (401, AgentErrorKind::AuthFailure),
            (403, AgentErrorKind::AuthFailure),
            (402, AgentErrorKind::InsufficientCredits),
            (413, AgentErrorKind::ContextExhausted),
            (429, AgentErrorKind::RateLimited),
            (529, AgentErrorKind::Overloaded),
            (500, AgentErrorKind::Network),
            (502, AgentErrorKind::Network),
            (503, AgentErrorKind::Network),
            (504, AgentErrorKind::Network),
            (524, AgentErrorKind::Network),
        ] {
            assert_eq!(
                kind(&[ErrorEvidence::Status(status)]),
                Some(want),
                "status {status}"
            );
        }
        // Anything else declines.
        assert_eq!(kind(&[ErrorEvidence::Status(418)]), None);
        assert_eq!(kind(&[ErrorEvidence::Status(404)]), None);
    }

    #[test]
    fn codex_retry_exhaustion_auth_status_override_is_narrow() {
        for status in [401, 403] {
            assert_eq!(
                kind(&[
                    ErrorEvidence::Code("responseTooManyFailedAttempts"),
                    ErrorEvidence::Status(status)
                ]),
                Some(AgentErrorKind::AuthFailure)
            );
            assert_eq!(
                kind(&[
                    ErrorEvidence::Code("serverOverloaded"),
                    ErrorEvidence::Status(status)
                ]),
                Some(AgentErrorKind::Overloaded)
            );
        }
        for status in [400, 429, 500] {
            assert_eq!(
                kind(&[
                    ErrorEvidence::Code("responseTooManyFailedAttempts"),
                    ErrorEvidence::Status(status)
                ]),
                Some(AgentErrorKind::Overloaded)
            );
        }
    }

    #[test]
    fn codex_verified_auth_sentences_and_token_prose_negatives() {
        for message in [
            "ChatGPT login is required",
            "ChatGPT login is required, but an API key is currently being used. Logging out.",
            "Your access token could not be refreshed because your refresh token has expired. Please log out and sign in again.",
            "Your access token could not be refreshed because your refresh token was already used. Please log out and sign in again.",
            "Your access token could not be refreshed because your refresh token was revoked. Please log out and sign in again.",
            "Your access token could not be refreshed. Please log out and sign in again.",
            "Your access token could not be refreshed because you have since logged out or signed in to another account. Please sign in again.",
            "Missing bearer or basic authentication in header",
        ] {
            assert_eq!(kind(&[ErrorEvidence::Code("other"), ErrorEvidence::Text(message)]), Some(AgentErrorKind::AuthFailure), "{message}");
        }
        for message in [
            "could not save refresh token: disk full",
            "refresh tokens are unavailable",
            "refresh token was written to disk",
            "missing bears or basic information",
        ] {
            assert_ne!(
                classify_text(message),
                Some(AgentErrorKind::AuthFailure),
                "{message}"
            );
        }
    }

    #[test]
    fn code_beats_status_beats_text() {
        // Code wins over a status that says something else.
        assert_eq!(
            kind(&[
                ErrorEvidence::Code("serverOverloaded"),
                ErrorEvidence::Status(401),
                ErrorEvidence::Text("rate limit"),
            ]),
            Some(AgentErrorKind::Overloaded)
        );
        // With no decisive code, the status wins over the text.
        assert_eq!(
            kind(&[
                ErrorEvidence::Code("APIError"),
                ErrorEvidence::Status(429),
                ErrorEvidence::Text("connection refused"),
            ]),
            Some(AgentErrorKind::RateLimited)
        );
        // Text only decides last.
        assert_eq!(
            kind(&[ErrorEvidence::Text("connection refused")]),
            Some(AgentErrorKind::Network)
        );
    }

    /// Codex 0.149 reports a rejected API key as a transport failure carrying
    /// the HTTP status. The status names the cause.
    #[test]
    fn transport_code_defers_to_its_status() {
        for code in ["httpConnectionFailed", "responseStreamDisconnected"] {
            assert_eq!(
                kind(&[
                    ErrorEvidence::Code(code),
                    ErrorEvidence::Status(401),
                    ErrorEvidence::Text("unexpected status 401 Unauthorized"),
                ]),
                Some(AgentErrorKind::AuthFailure),
                "{code} with 401"
            );
            assert_eq!(
                kind(&[ErrorEvidence::Code(code), ErrorEvidence::Status(429)]),
                Some(AgentErrorKind::RateLimited),
                "{code} with 429"
            );
            assert_eq!(
                kind(&[ErrorEvidence::Code(code), ErrorEvidence::Status(503)]),
                Some(AgentErrorKind::Network),
                "{code} with 503"
            );
            assert_eq!(
                kind(&[ErrorEvidence::Code(code), ErrorEvidence::Status(418)]),
                Some(AgentErrorKind::Network),
                "{code} with an unclassified status"
            );
            // Without a status the code still decides, ahead of the prose.
            assert_eq!(
                kind(&[
                    ErrorEvidence::Code(code),
                    ErrorEvidence::Text("401 Unauthorized"),
                ]),
                Some(AgentErrorKind::Network),
                "{code} without a status"
            );
        }
    }

    /// The two ordering bugs the old `map_http_error` shipped with.
    #[test]
    fn regression_generate_is_not_rate_limited() {
        for msg in [
            "failed to generate a response",
            "moderate confidence",
            "separate the concerns",
            "could not accelerate",
        ] {
            let got = kind(&[ErrorEvidence::Text(msg)]);
            assert_ne!(
                got,
                Some(AgentErrorKind::RateLimited),
                "{msg} must not be rate-limited"
            );
        }
    }

    #[test]
    fn regression_auth_outranks_timeout() {
        assert_eq!(
            kind(&[ErrorEvidence::Text("401 Unauthorized: upstream timeout")]),
            Some(AgentErrorKind::AuthFailure)
        );
        assert_eq!(
            kind(&[ErrorEvidence::Text(
                "authentication rejected after gateway timeout"
            )]),
            Some(AgentErrorKind::AuthFailure)
        );
    }

    #[test]
    fn regression_numeric_tokens_need_an_exact_match() {
        // A request id that merely contains 429 is not a rate limit.
        assert_eq!(
            kind(&[ErrorEvidence::Text("request req_42910 failed")]),
            None
        );
        assert_eq!(kind(&[ErrorEvidence::Text("trace 5291 aborted")]), None);
        // The bare status token still classifies.
        assert_eq!(
            kind(&[ErrorEvidence::Text("upstream returned 529")]),
            Some(AgentErrorKind::Overloaded)
        );
    }

    /// `auth` is a prefix of `author`, `authority` and `authentic`, and the
    /// first of those turns up in ordinary provider prose. Getting it wrong is
    /// not just a mislabel: `AuthFailure` with no code and no status takes the
    /// user-action policy, so the failure never retries and waits for a human
    /// nobody paged.
    ///
    /// Each case here puts a real second token after the `auth`-alike, so the
    /// whole `auth failed` / `auth error` phrase is in play. A case whose
    /// second token misses would pass no matter what the matcher does.
    #[test]
    fn regression_author_is_not_auth_failure() {
        for msg in [
            "author failed to generate a response",
            "author error while writing the file",
            "the authority failed to respond",
            "authored by someone",
            "author unavailable",
        ] {
            assert_eq!(
                kind(&[ErrorEvidence::Text(msg)]),
                None,
                "{msg:?} must name no failure"
            );
        }
    }

    /// The same class of false positive, swept out of the rest of the table.
    ///
    /// Each string feeds a phrase whose short tokens (`too`, `is`, `out`,
    /// `of`, `bad`, `key`, `extra`) are prefixes of common words. `took many
    /// tokens` is the one that reads like something a provider would actually
    /// say; the others are here because the phrase they attack is one short
    /// token away from the same trap.
    #[test]
    fn regression_short_phrase_tokens_do_not_swallow_longer_words() {
        for msg in [
            // `too many tokens`
            "it took many tokens to finish the turn",
            "the tool many tokens later gave up",
            // `prompt is too long`
            "prompt issues took longer than expected",
            // `timed out`
            "timed outputs are buffered",
            "timed outage report",
            // `out of extra usage`
            "output offsets extraction usages",
            // `bad gateway`
            "badge gateways are printed",
            // `invalid api key`
            "invalid apis keyword",
        ] {
            assert_eq!(
                kind(&[ErrorEvidence::Text(msg)]),
                None,
                "{msg:?} must name no failure"
            );
        }
    }

    /// The endings the matcher does accept, named here so shrinking
    /// [`TOKEN_INFLECTIONS`] fails loudly instead of silently dropping real
    /// provider wording.
    #[test]
    fn phrase_tokens_still_match_plural_and_participle() {
        for (msg, want) in [
            ("the model is overloaded", AgentErrorKind::Overloaded),
            ("overloading upstream", AgentErrorKind::Overloaded),
            ("rate limits exceeded", AgentErrorKind::RateLimited),
            ("rate limiting in effect", AgentErrorKind::RateLimited),
            ("rate limited by the provider", AgentErrorKind::RateLimited),
            ("repeated network timeouts", AgentErrorKind::Network),
            ("connections refused", AgentErrorKind::Network),
            (
                "the context windows are full",
                AgentErrorKind::ContextExhausted,
            ),
        ] {
            assert_eq!(kind(&[ErrorEvidence::Text(msg)]), Some(want), "{msg:?}");
        }
    }

    /// Every message the previous `map_http_error` classified, and every
    /// message asserted in the opencode mapper tests, keeps its kind.
    #[test]
    fn carries_over_every_legacy_phrase() {
        for (msg, want) in [
            ("rate limit hit", AgentErrorKind::RateLimited),
            ("anthropic overloaded", AgentErrorKind::Overloaded),
            ("network unavailable", AgentErrorKind::Network),
            ("request timeout", AgentErrorKind::Network),
            ("auth failed", AgentErrorKind::AuthFailure),
            ("unauthorized", AgentErrorKind::AuthFailure),
            ("upstream returned 529", AgentErrorKind::Overloaded),
            (
                "UsageLimitExceeded: try again later",
                AgentErrorKind::QuotaExceeded(None),
            ),
            ("session budget exceeded", AgentErrorKind::RateLimited),
            ("network error", AgentErrorKind::Network),
            ("connection error", AgentErrorKind::Network),
            ("connection refused", AgentErrorKind::Network),
            ("connection reset by peer", AgentErrorKind::Network),
            ("connection timed out", AgentErrorKind::Network),
        ] {
            assert_eq!(
                kind(&[ErrorEvidence::Text(msg)]),
                Some(want),
                "legacy phrase {msg:?}"
            );
        }
    }

    #[test]
    fn claude_500_banner_matches_the_http_500_kind() {
        // The `claude_api_error_500_bullet` fixture's banner detail and an
        // HTTP 500 from codex must land on the same kind.
        assert_eq!(
            kind(&[ErrorEvidence::Text(
                "500 internal server error. this is a server-side issue"
            )]),
            Some(AgentErrorKind::Network)
        );
        assert_eq!(
            kind(&[ErrorEvidence::Status(500)]),
            Some(AgentErrorKind::Network)
        );
    }

    #[test]
    fn context_phrases() {
        for msg in [
            "context window exceeded",
            "input exceeds the context length",
            "too many tokens in the request",
            "prompt is too long",
        ] {
            assert_eq!(
                kind(&[ErrorEvidence::Text(msg)]),
                Some(AgentErrorKind::ContextExhausted),
                "{msg}"
            );
        }
    }

    #[test]
    fn quota_banner_phrases() {
        for msg in [
            "you're out of extra usage",
            "you've hit your session limit",
            "Usage limit reached for 5 hour. Your limit will reset at 2026-12-06 19:57:20",
            "Weekly/Monthly Limit Exhausted. Your limit will reset at 2026-12-10 08:00:00",
            "Usage limit reached for the past 5 hours. Insufficient balance for extra usage. Resets at 2026-12-06 19:57:20.",
            "Usage limit reached for the past 7 days. Extra usage is not available due to monthly spend limit. Resets at 2026-12-10 08:00:00.",
            "You've reached your 5-hour usage limit. Your quota will reset when the current 5-hour window ends.",
            "You've reached your weekly (7-day) usage limit. Your quota will reset when the current 7-day window ends.",
            "You've reached your monthly usage limit for this billing cycle. Your quota will be refreshed in the next cycle.",
        ] {
            assert_eq!(
                kind(&[ErrorEvidence::Text(msg)]),
                Some(AgentErrorKind::QuotaExceeded(None)),
                "{msg}"
            );
        }
    }

    #[test]
    fn provider_balance_and_plan_expiry_phrases_are_insufficient_credits() {
        for msg in [
            "Insufficient balance or no resource package. Please recharge.",
            "Your GLM Coding Plan package has expired and is temporarily unavailable.",
            "Your enterprise package has expired. Please contact your enterprise administrator.",
            "Your credit balance is insufficient. To continue, purchase extra usage or upgrade your plan.",
            "Account balance is insufficient or the account has been disabled",
            "Your organization's Extra Usage balance has run out.",
            "You've reached the Extra Usage limit set for your account by your organization.",
        ] {
            assert_eq!(
                classify_text(msg),
                Some(AgentErrorKind::InsufficientCredits),
                "{msg}"
            );
        }
    }

    /// Short provider throttles share the 429 with the caps above and must not
    /// read as a cap or an empty balance.
    #[test]
    fn provider_transient_throttles_are_not_caps() {
        for msg in [
            "Rate limit reached for requests",
            "You've reached your concurrent request limit. Please wait for your ongoing requests to finish and try again.",
            "We're receiving too many requests at the moment. Please wait a moment and try again.",
        ] {
            assert!(
                !matches!(
                    classify_text(msg),
                    Some(AgentErrorKind::QuotaExceeded(_) | AgentErrorKind::InsufficientCredits)
                ),
                "{msg}"
            );
        }
    }

    /// The transport tokens a Node-side fault actually carries, per
    /// `packages/opencode/src/session/retry.ts:37`. Each of these reaches us
    /// inside a bare `UnknownError` message with no status attached, so the
    /// text table is the only thing standing between a transient blip and the
    /// user-action policy.
    #[test]
    fn transport_syscall_tokens_are_network() {
        for msg in [
            "getaddrinfo ENOTFOUND api.anthropic.com",
            "connect ECONNREFUSED 127.0.0.1:443",
            "read ECONNRESET",
            "connect ETIMEDOUT",
            "getaddrinfo EAI_AGAIN gateway.internal",
            "Connection failed: tls handshake aborted",
        ] {
            assert_eq!(
                kind(&[ErrorEvidence::Text(msg)]),
                Some(AgentErrorKind::Network),
                "{msg:?}"
            );
        }
    }

    /// Phrases deleted in the 2026-08-31 audit, pinned so nobody reinstates
    /// them without finding the source that was missing.
    ///
    /// `spend control` and `dns` came from the previous `map_http_error`, which
    /// had no tests of its own and two ordering bugs; neither string appears
    /// anywhere in `openai/codex` or `sst/opencode`, in any of the 78 PTY
    /// fixtures, or in `spec/`. `hit your limit` is one of three Claude Code
    /// quota wordings named in a `claude.rs` comment, and the only one no
    /// fixture captures — and `claude.rs:2213-2221` matches it directly
    /// anyway, so the claude quota path is untouched by its removal.
    ///
    /// Both replacements are cited: real DNS and socket faults arrive as the
    /// syscall tokens above, and a real spend cap is not a rate limit that
    /// clears on backoff — `Unknown`, the user-action policy, is the honest
    /// answer for it.
    #[test]
    fn deleted_phrases_stay_deleted() {
        for msg in [
            "request blocked by spend control",
            "dns lookup failed",
            "you've hit your limit",
        ] {
            assert_eq!(
                kind(&[ErrorEvidence::Text(msg)]),
                None,
                "{msg:?} was deleted as unsourced; reinstating it needs a citation"
            );
        }
    }

    /// `rate_limit`, `rate-limit` and `rate limit` are one entry, not three:
    /// the tokenizer splits on every non-alphanumeric character, so all three
    /// spellings reduce to the same token pair. A separate `ratelimit` entry
    /// was deleted for a different reason — nothing emits it. A camelCase code
    /// flattened into prose becomes ONE token, which is why the explicit
    /// single-token codes are listed alongside.
    #[test]
    fn rate_limit_spellings_collapse_to_one_entry() {
        for msg in [
            "rate limit exceeded",
            "rate_limit_exceeded",
            "rate-limit reached",
            "rateLimitExceeded",
            "sessionBudgetExceeded",
        ] {
            assert_eq!(
                kind(&[ErrorEvidence::Text(msg)]),
                Some(AgentErrorKind::RateLimited),
                "{msg:?}"
            );
        }
    }

    #[test]
    fn no_evidence_declines() {
        assert_eq!(kind(&[]), None);
        assert_eq!(kind(&[ErrorEvidence::Text("")]), None);
        assert_eq!(kind(&[ErrorEvidence::Text("   ")]), None);
        assert_eq!(kind(&[ErrorEvidence::Code("")]), None);
        assert_eq!(kind(&[ErrorEvidence::Text("something weird")]), None);
    }

    #[test]
    fn provider_code_is_verbatim_and_capped() {
        let classified = classify(&[ErrorEvidence::Code("serverOverloaded")]).unwrap();
        assert_eq!(
            classified.provider_code.as_deref(),
            Some("serverOverloaded")
        );

        // A status-only classification records the status as the code.
        let from_status = classify(&[ErrorEvidence::Status(429)]).unwrap();
        assert_eq!(from_status.provider_code.as_deref(), Some("429"));

        let long = "x".repeat(500);
        let classified = classify(&[ErrorEvidence::Code(&long), ErrorEvidence::Status(429)])
            .expect("status decides");
        let code = classified.provider_code.unwrap();
        assert_eq!(code.chars().count(), PROVIDER_CODE_MAX_CHARS + 1);
        assert!(code.ends_with('…'));
    }

    #[test]
    fn message_is_capped_without_splitting_a_codepoint() {
        let long = "🙂".repeat(500);
        let classified = classify(&[ErrorEvidence::Status(429), ErrorEvidence::Text(&long)])
            .expect("status decides");
        let msg = classified.message.unwrap();
        assert_eq!(msg.chars().count(), ERROR_MESSAGE_MAX_CHARS + 1);
        assert!(msg.ends_with('…'));
    }

    #[test]
    fn message_survives_a_code_decision() {
        let classified = classify(&[
            ErrorEvidence::Code("serverOverloaded"),
            ErrorEvidence::Text("the model is overloaded, try again"),
        ])
        .unwrap();
        assert_eq!(classified.kind, AgentErrorKind::Overloaded);
        assert_eq!(
            classified.message.as_deref(),
            Some("the model is overloaded, try again")
        );
    }
}
