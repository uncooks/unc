//! Reset deadlines carried by OpenCode APIError response headers and messages.
use chrono::{DateTime, Duration, Utc};
use regex::Regex;
use std::collections::HashMap;
use std::sync::LazyLock;

#[derive(Debug, Clone)]
pub struct OpenCodeErrorContext {
    pub response_headers: HashMap<String, String>,
    pub received_at: DateTime<Utc>,
}

impl Default for OpenCodeErrorContext {
    fn default() -> Self {
        Self {
            response_headers: HashMap::new(),
            received_at: Utc::now(),
        }
    }
}

/// Account-quota classification is the caller's responsibility. Rate-limit
/// replenishment headers alone do not establish an account quota.
///
/// Precedence: an RFC3339 "resets at" in the message, then Retry-After
/// (seconds or HTTP date), then Retry-After-Ms, then the longest usage window
/// the message names ([`usage_window`]) counted from ingestion. A window is an
/// upper bound: the cap began inside it, so the reset is never later than one
/// window from now. Zone-less wall-clock resets such as Z.AI's "Your limit
/// will reset at 2026-12-06 19:57:20" are not read; their zone is undocumented.
pub fn quota_reset_at(message: &str, context: &OpenCodeErrorContext) -> Option<DateTime<Utc>> {
    if let Some(index) = message.to_ascii_lowercase().find("resets at ") {
        if let Some(value) = message[index + "resets at ".len()..]
            .split_whitespace()
            .next()
        {
            if let Ok(at) = DateTime::parse_from_rfc3339(value.trim_end_matches([',', '.', ';'])) {
                return Some(at.with_timezone(&Utc));
            }
        }
    }
    let header = |key: &str| {
        context
            .response_headers
            .iter()
            .find(|(name, _)| name.eq_ignore_ascii_case(key))
            .map(|(_, value)| value.trim())
    };
    if let Some(value) = header("retry-after") {
        if let Some(at) = relative_deadline(value, 1000.0, context.received_at) {
            return Some(at);
        }
        if let Ok(at) = DateTime::parse_from_rfc2822(value) {
            return Some(at.with_timezone(&Utc));
        }
    }
    if let Some(at) = header("retry-after-ms")
        .and_then(|value| relative_deadline(value, 1.0, context.received_at))
    {
        return Some(at);
    }
    usage_window(message).and_then(|window| context.received_at.checked_add_signed(window))
}

/// The longest usage window a provider message names: "for 5 hour",
/// "5-hour", "the past 7 days", "(7-day)". Z.AI and Kimi Code state their cap
/// as a window rather than a zoned reset time.
pub fn usage_window(message: &str) -> Option<Duration> {
    static WINDOW: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)\b(\d{1,3})\s*-?\s*(hours?|days?)\b").unwrap());
    WINDOW
        .captures_iter(message)
        .filter_map(|caps| {
            let count: i64 = caps[1].parse().ok().filter(|n| *n > 0)?;
            if caps[2].to_ascii_lowercase().starts_with("day") {
                Duration::try_days(count)
            } else {
                Duration::try_hours(count)
            }
        })
        .max()
}

fn relative_deadline(value: &str, scale: f64, now: DateTime<Utc>) -> Option<DateTime<Utc>> {
    let milliseconds = value.parse::<f64>().ok()? * scale;
    if !milliseconds.is_finite() || milliseconds < 0.0 || milliseconds >= i64::MAX as f64 {
        return None;
    }
    now.checked_add_signed(Duration::try_milliseconds(milliseconds.ceil() as i64)?)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn context(headers: &[(&str, &str)]) -> OpenCodeErrorContext {
        OpenCodeErrorContext {
            received_at: DateTime::parse_from_rfc3339("2026-10-15T12:00:00Z")
                .unwrap()
                .with_timezone(&Utc),
            response_headers: headers
                .iter()
                .map(|(k, v)| (k.to_string(), v.to_string()))
                .collect(),
        }
    }
    #[test]
    fn absolute_text_precedes_headers_and_retains_past_deadlines() {
        let ctx = context(&[("retry-after", "120")]);
        assert_eq!(
            quota_reset_at(
                "Usage limit exceeded; resets at 2026-10-15T11:00:00Z.",
                &ctx
            )
            .unwrap()
            .to_rfc3339(),
            "2026-10-15T11:00:00+00:00"
        );
    }
    #[test]
    fn seconds_http_date_milliseconds_and_case() {
        for (key, value, seconds) in [
            ("Retry-After", "120", 120),
            ("retry-after", "Thu, 15 Oct 2026 12:02:00 GMT", 120),
            ("Retry-After-Ms", "1500", 1),
        ] {
            let ctx = context(&[(key, value)]);
            assert_eq!(
                (quota_reset_at("quota", &ctx).unwrap() - ctx.received_at).num_seconds(),
                seconds
            );
        }
        let ctx = context(&[("retry-after", "2"), ("retry-after-ms", "9000")]);
        assert_eq!(
            (quota_reset_at("quota", &ctx).unwrap() - ctx.received_at).num_seconds(),
            2
        );
    }
    #[test]
    fn named_usage_window_bounds_the_reset_after_text_and_headers() {
        let ctx = context(&[]);
        for (message, hours) in [
            (
                "Usage limit reached for 5 hour. Your limit will reset at 2026-12-06 19:57:20",
                5,
            ),
            (
                "You've reached your 5-hour usage limit. Your quota will reset when the current 5-hour window ends.",
                5,
            ),
            (
                "You've reached your weekly (7-day) usage limit. Your quota will reset when the current 7-day window ends.",
                7 * 24,
            ),
            (
                "Usage limit reached for the past 7 days. Resets at 2026-12-10 08:00:00.",
                7 * 24,
            ),
            ("5-hour cap reached; resets in 2 hours", 5),
        ] {
            assert_eq!(
                (quota_reset_at(message, &ctx).unwrap() - ctx.received_at).num_hours(),
                hours,
                "{message}"
            );
        }
        let message = "Usage limit reached for 5 hour.";
        assert_eq!(
            (quota_reset_at(message, &context(&[("retry-after", "120")])).unwrap()
                - ctx.received_at)
                .num_seconds(),
            120
        );
        assert_eq!(
            quota_reset_at(
                "Usage limit reached for 5 hour; resets at 2026-10-15T13:00:00Z",
                &ctx
            )
            .unwrap()
            .to_rfc3339(),
            "2026-10-15T13:00:00+00:00"
        );
        for message in [
            "You've reached your monthly usage limit for this billing cycle.",
            "0 hours left",
            "Rate limit reached for requests",
            "Weekly/Monthly Limit Exhausted. Your limit will reset at 2026-12-10 08:00:00",
        ] {
            assert_eq!(quota_reset_at(message, &ctx), None, "{message}");
        }
    }

    #[test]
    fn invalid_values_do_not_invent_a_deadline() {
        for value in [
            "-1",
            "NaN",
            "inf",
            "1e999",
            "9223372036854775807",
            "tomorrow",
            "",
        ] {
            assert_eq!(
                quota_reset_at("resets at invalid", &context(&[("retry-after", value)])),
                None,
                "{value}"
            );
        }
        assert_eq!(
            quota_reset_at(
                "quota",
                &context(&[("anthropic-ratelimit-requests-reset", "2026-10-16T00:00:00Z")])
            ),
            None
        );
    }
}
