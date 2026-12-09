//! Shared parser for Claude reset-time strings. Used by:
//! - the quota-error classifier in `claude.rs` (lines like
//!   `"⎿  you're out of extra usage · resets 7pm (utc)"`)
//! - the `/usage` probe (lines like `"Resets 1:20pm (UTC)"` and
//!   `"Resets Apr 30, 3am (UTC)"`).
//! - the quota auto-continue notice (`"● usage limit reached · continuing
//!   automatically at 10:10pm · esc to cancel"`), whose time carries no zone
//!   and is read in the agent CLI's own zone ([`ResetZone`]).
//!
//! Always returns the **next future occurrence** of the reset time —
//! reset strings can never refer to a past moment, so a `today + time`
//! that's already elapsed is rolled forward by one day, and a date-prefixed
//! string whose date is in the past rolls forward by one year.

use chrono::{
    DateTime, Datelike, Duration, LocalResult, NaiveDate, NaiveDateTime, NaiveTime, Offset,
    TimeZone, Utc,
};
use chrono_tz::Tz;

/// Keeps a time-only reset banner tied to the absolute occurrence it originally
/// described. Claude leaves the banner on screen after that occurrence passes;
/// reparsing it against a later `Utc::now()` would otherwise roll it to tomorrow.
///
/// It also owns the zone a zone-less auto-continue time is read in: the
/// screen classifier parses those against the runtime's own zone, and the
/// agent CLI may run in another one.
#[derive(Debug, Default)]
pub struct QuotaResetFreeze {
    cached: Option<(String, Option<DateTime<Utc>>)>,
    zone: ResetZone,
}

impl QuotaResetFreeze {
    pub fn with_zone(zone: ResetZone) -> Self {
        Self { cached: None, zone }
    }

    /// Freeze the reset time of a quota error to its first parse for this
    /// exact banner line.
    ///
    /// Only the reset time inside `QuotaExceeded` is rewritten — `kind` for
    /// every other variant, and `provider_code`/`message` always, pass through
    /// untouched. Rebuilding the error from the kind alone here would silently
    /// strip the provider detail off every quota transition.
    pub fn stabilize(
        &mut self,
        line: &str,
        error: crate::types::AgentError,
    ) -> crate::types::AgentError {
        self.stabilize_at(line, error, Utc::now())
    }

    /// [`Self::stabilize`] with an injectable clock for tests.
    pub fn stabilize_at(
        &mut self,
        line: &str,
        error: crate::types::AgentError,
        now: DateTime<Utc>,
    ) -> crate::types::AgentError {
        let crate::types::AgentErrorKind::QuotaExceeded(parsed) = error.kind else {
            return error;
        };
        let reset = match &self.cached {
            Some((cached_line, cached_reset)) if cached_line == line => *cached_reset,
            _ => {
                // An auto-continue notice is re-read in the CLI's zone; every
                // other quota line already names its zone.
                let parsed = match parse_auto_continue_at(&line.to_lowercase(), now, &self.zone) {
                    Some(AutoContinueWhen::At(reset)) => reset,
                    _ => parsed,
                };
                self.cached = Some((line.to_owned(), parsed));
                parsed
            }
        };
        crate::types::AgentError {
            kind: crate::types::AgentErrorKind::QuotaExceeded(reset),
            ..error
        }
    }

    pub fn clear(&mut self) {
        self.cached = None;
    }
}

/// Parse a lowercased line containing `"resets <time> (<tz>)"` or
/// `"resets <month> <day>, <time> (<tz>)"`. Returns the next future
/// reset time in UTC, or `None` if the line doesn't match.
pub fn parse_reset_line(line: &str) -> Option<DateTime<Utc>> {
    parse_reset_line_at(line, Utc::now())
}

/// Variant with an injectable clock for tests.
pub fn parse_reset_line_at(line: &str, now: DateTime<Utc>) -> Option<DateTime<Utc>> {
    let resets_idx = line.find("resets ")?;
    let after = &line[resets_idx + "resets ".len()..];

    // Date-prefixed form: "<month-abbr> <day>, <time> (<tz>)".
    if let Some(comma_idx) = after.find(',') {
        let prefix = after[..comma_idx].trim();
        if let Some((month, day)) = parse_month_day(prefix) {
            return parse_with_date(after[comma_idx + 1..].trim(), month, day, now);
        }
    }

    // Time-only form: "<time> (<tz>)".
    parse_time_only(after, now)
}

/// Parse a time fragment like "7pm", "7:30pm", "19:00".
pub fn parse_time_str(s: &str) -> Option<NaiveTime> {
    let s = s.trim();
    if let Some(rest) = s.strip_suffix("pm") {
        let parts: Vec<&str> = rest.split(':').collect();
        let hour: u32 = parts[0].parse().ok()?;
        let minute: u32 = if parts.len() > 1 {
            parts[1].parse().ok()?
        } else {
            0
        };
        let hour24 = if hour == 12 { 12 } else { hour + 12 };
        NaiveTime::from_hms_opt(hour24, minute, 0)
    } else if let Some(rest) = s.strip_suffix("am") {
        let parts: Vec<&str> = rest.split(':').collect();
        let hour: u32 = parts[0].parse().ok()?;
        let minute: u32 = if parts.len() > 1 {
            parts[1].parse().ok()?
        } else {
            0
        };
        let hour24 = if hour == 12 { 0 } else { hour };
        NaiveTime::from_hms_opt(hour24, minute, 0)
    } else {
        let parts: Vec<&str> = s.split(':').collect();
        let hour: u32 = parts.first()?.parse().ok()?;
        let minute: u32 = if parts.len() > 1 {
            parts[1].parse().ok()?
        } else {
            0
        };
        NaiveTime::from_hms_opt(hour, minute, 0)
    }
}

fn parse_time_only(after: &str, now: DateTime<Utc>) -> Option<DateTime<Utc>> {
    let time_end = after.find('(')?;
    let time_str = after[..time_end].trim();
    let tz_start = time_end + 1;
    let tz_end = after.find(')')?;
    if tz_end <= tz_start {
        return None;
    }
    let tz_str = after[tz_start..tz_end].trim();

    let naive_time = parse_time_str(time_str)?;

    if tz_str == "utc" {
        next_daily(&Utc, naive_time, now)
    } else {
        next_daily(&resolve_tz(tz_str)?, naive_time, now)
    }
}

fn parse_with_date(
    time_and_tz: &str,
    month: u32,
    day: u32,
    now: DateTime<Utc>,
) -> Option<DateTime<Utc>> {
    let time_end = time_and_tz.find('(')?;
    let time_str = time_and_tz[..time_end].trim();
    let tz_start = time_end + 1;
    let tz_end = time_and_tz.find(')')?;
    if tz_end <= tz_start {
        return None;
    }
    let tz_str = time_and_tz[tz_start..tz_end].trim();

    let naive_time = parse_time_str(time_str)?;
    let year = now.year();

    let candidate = build_dt(year, month, day, naive_time, tz_str)?;
    if candidate > now {
        return Some(candidate);
    }
    // Year rollover.
    build_dt(year + 1, month, day, naive_time, tz_str)
}

fn build_dt(
    year: i32,
    month: u32,
    day: u32,
    naive_time: NaiveTime,
    tz_str: &str,
) -> Option<DateTime<Utc>> {
    let date = NaiveDate::from_ymd_opt(year, month, day)?;
    let dt = date.and_time(naive_time);
    if tz_str == "utc" {
        Some(Utc.from_utc_datetime(&dt))
    } else {
        local_to_utc(&resolve_tz(tz_str)?, dt)
    }
}

/// The instant a wall-clock time names in `tz`. A time the clock passes twice
/// (DST ending) is its first pass; a time the clock skips (DST starting) is
/// read on the offset in force before the skip, which lands just past it.
fn local_to_utc<Z: TimeZone>(tz: &Z, local: NaiveDateTime) -> Option<DateTime<Utc>> {
    match tz.from_local_datetime(&local) {
        LocalResult::Single(at) | LocalResult::Ambiguous(at, _) => Some(at.with_timezone(&Utc)),
        LocalResult::None => {
            let before = tz
                .from_local_datetime(&(local - Duration::hours(DST_GAP_LOOKBACK_HOURS)))
                .earliest()?;
            Some(Utc.from_utc_datetime(&(local - before.offset().fix())))
        }
    }
}

/// Further back than any DST skip is long, so the wall time it lands on
/// carries the offset in force before the skip.
const DST_GAP_LOOKBACK_HOURS: i64 = 3;

/// The next instant `tz`'s clock reads `time`: today's if it is still ahead,
/// otherwise tomorrow's. Tomorrow is the next local calendar date, read on
/// that date's own offset.
fn next_daily<Z: TimeZone>(tz: &Z, time: NaiveTime, now: DateTime<Utc>) -> Option<DateTime<Utc>> {
    let today = now.with_timezone(tz).date_naive();
    let candidate = local_to_utc(tz, today.and_time(time))?;
    if candidate > now {
        return Some(candidate);
    }
    local_to_utc(tz, today.succ_opt()?.and_time(time))
}

fn resolve_tz(tz_str: &str) -> Option<Tz> {
    tz_str.parse::<Tz>().ok().or_else(|| {
        // chrono-tz wants exact casing; lowercase IANA inputs need title-casing.
        let canonical = tz_str
            .split('/')
            .map(|p| {
                let mut c = p.chars();
                match c.next() {
                    None => String::new(),
                    Some(f) => f.to_uppercase().to_string() + &c.as_str().to_lowercase(),
                }
            })
            .collect::<Vec<_>>()
            .join("/");
        canonical.parse().ok()
    })
}

fn parse_month_day(s: &str) -> Option<(u32, u32)> {
    let s = s.trim();
    let mut parts = s.splitn(2, ' ');
    let mon_abbr = parts.next()?;
    let day_str = parts.next()?.trim();
    let month = match mon_abbr {
        "jan" => 1,
        "feb" => 2,
        "mar" => 3,
        "apr" => 4,
        "may" => 5,
        "jun" => 6,
        "jul" => 7,
        "aug" => 8,
        "sep" => 9,
        "oct" => 10,
        "nov" => 11,
        "dec" => 12,
        _ => return None,
    };
    let day: u32 = day_str.parse().ok()?;
    if !(1..=31).contains(&day) {
        return None;
    }
    Some((month, day))
}

/// The zone the agent CLI renders local times in, derived from the `TZ` its
/// process was launched with (the runtime's own, or a launch override).
#[derive(Debug, Clone, Default, PartialEq)]
pub enum ResetZone {
    /// No `TZ` in the child's environment: the CLI and the runtime both read
    /// the system zone, which is what `chrono::Local` resolves.
    #[default]
    Local,
    Named(Tz),
    /// A `TZ` that names no known zone. The CLI's JavaScript runtime falls
    /// back to UTC for one.
    Utc,
}

impl ResetZone {
    /// Map a child's `TZ` value. A leading `:` (POSIX "read this zone file")
    /// is dropped before lookup.
    pub fn from_tz_env(tz: Option<&str>) -> Self {
        let Some(tz) = tz.map(str::trim).filter(|tz| !tz.is_empty()) else {
            return Self::Local;
        };
        let name = tz.strip_prefix(':').unwrap_or(tz);
        if name.eq_ignore_ascii_case("utc") {
            return Self::Utc;
        }
        resolve_tz(name).map_or(Self::Utc, Self::Named)
    }

    fn today(&self, now: DateTime<Utc>) -> NaiveDate {
        match self {
            Self::Local => now.with_timezone(&chrono::Local).date_naive(),
            Self::Named(tz) => now.with_timezone(tz).date_naive(),
            Self::Utc => now.date_naive(),
        }
    }

    fn to_utc(&self, local: NaiveDateTime) -> Option<DateTime<Utc>> {
        match self {
            Self::Local => local_to_utc(&chrono::Local, local),
            Self::Named(tz) => local_to_utc(tz, local),
            Self::Utc => Some(Utc.from_utc_datetime(&local)),
        }
    }

    fn next_daily(&self, time: NaiveTime, now: DateTime<Utc>) -> Option<DateTime<Utc>> {
        match self {
            Self::Local => next_daily(&chrono::Local, time, now),
            Self::Named(tz) => next_daily(tz, time, now),
            Self::Utc => next_daily(&Utc, time, now),
        }
    }
}

/// When Claude Code's quota auto-continue notice says the task resumes.
#[derive(Debug, Clone, PartialEq)]
pub enum AutoContinueWhen {
    /// `continuing automatically at <when>`, with the parsed reset (`None`
    /// when `<when>` does not parse).
    At(Option<DateTime<Utc>>),
    /// `continuing automatically shortly`: the reset has already passed and
    /// the CLI continues on its next check.
    Shortly,
}

/// Parse the `{when}` of a lowercased quota auto-continue notice (Claude Code
/// 2.1.326: `Usage limit reached · continuing automatically {when} · esc to
/// cancel`, and the `Usage limit reached again · …` re-arm). `{when}` is
/// `at <time>`, `at <mon> <day>, <time>` (more than 24h out),
/// `at <mon> <day>, <year>, <time>` (another year), or `shortly`. The CLI
/// prints it in its own local zone without naming it, so `zone` supplies it;
/// a `(<tz>)` suffix, if present, wins.
///
/// `None` when the line is not such a notice.
pub fn parse_auto_continue_at(
    line_lower: &str,
    now: DateTime<Utc>,
    zone: &ResetZone,
) -> Option<AutoContinueWhen> {
    if !line_lower.contains("usage limit reached") {
        return None;
    }
    const MARKER: &str = "continuing automatically";
    let after = &line_lower[line_lower.find(MARKER)? + MARKER.len()..];
    let when = after.split('·').next().unwrap_or(after).trim();
    let when = when.trim_end_matches('…').trim();
    if when.starts_with("shortly") {
        return Some(AutoContinueWhen::Shortly);
    }
    let Some(when) = when.strip_prefix("at ") else {
        return Some(AutoContinueWhen::At(None));
    };
    let when = when.trim();
    if when.contains('(') {
        return Some(AutoContinueWhen::At(parse_reset_line_at(
            &format!("resets {when}"),
            now,
        )));
    }
    Some(AutoContinueWhen::At(parse_zoneless_when(when, now, zone)))
}

fn parse_zoneless_when(when: &str, now: DateTime<Utc>, zone: &ResetZone) -> Option<DateTime<Utc>> {
    let parts: Vec<&str> = when.split(',').map(str::trim).collect();
    match parts.as_slice() {
        [time] => zone.next_daily(parse_time_str(time)?, now),
        [month_day, time] => {
            let (month, day) = parse_month_day(month_day)?;
            let time = parse_time_str(time)?;
            let year = zone.today(now).year();
            let at_year =
                |year: i32| zone.to_utc(NaiveDate::from_ymd_opt(year, month, day)?.and_time(time));
            let candidate = at_year(year)?;
            if candidate > now {
                Some(candidate)
            } else {
                at_year(year + 1)
            }
        }
        [month_day, year, time] => {
            let (month, day) = parse_month_day(month_day)?;
            let year: i32 = year.parse().ok()?;
            let time = parse_time_str(time)?;
            zone.to_utc(NaiveDate::from_ymd_opt(year, month, day)?.and_time(time))
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quota_reset_freeze_reuses_occurrence_until_banner_changes_or_clears() {
        use crate::types::{AgentError, AgentErrorKind};

        let first = Utc.with_ymd_and_hms(2026, 8, 7, 14, 0, 0).unwrap();
        let tomorrow = Utc.with_ymd_and_hms(2026, 8, 8, 14, 0, 0).unwrap();
        let mut freeze = QuotaResetFreeze::default();

        // Provider detail rides along so the freeze can be checked for
        // stripping it while it rewrites the reset time.
        let quota = |at: DateTime<Utc>| AgentError {
            kind: AgentErrorKind::QuotaExceeded(Some(at)),
            provider_code: Some("banner".to_string()),
            message: Some("You've hit your limit".to_string()),
        };
        let reset_of = |e: &AgentError| match e.kind {
            AgentErrorKind::QuotaExceeded(r) => r,
            ref other => panic!("expected QuotaExceeded, got {other:?}"),
        };

        let a = freeze.stabilize("resets 2pm", quota(first));
        assert_eq!(reset_of(&a), Some(first));
        // The detail survives the rewrite.
        assert_eq!(a.provider_code.as_deref(), Some("banner"));
        assert_eq!(a.message.as_deref(), Some("You've hit your limit"));

        // Same banner text, freshly re-parsed a day later: the frozen reset wins.
        let b = freeze.stabilize("resets 2pm", quota(tomorrow));
        assert_eq!(reset_of(&b), Some(first));
        assert_eq!(b.provider_code.as_deref(), Some("banner"));

        // A genuinely different banner re-parses.
        let c = freeze.stabilize("resets 3pm", quota(tomorrow));
        assert_eq!(reset_of(&c), Some(tomorrow));

        freeze.clear();
        let d = freeze.stabilize("resets 2pm", quota(tomorrow));
        assert_eq!(reset_of(&d), Some(tomorrow));
    }

    #[test]
    fn quota_reset_freeze_passes_other_kinds_through_untouched() {
        use crate::types::{AgentError, AgentErrorKind};

        let mut freeze = QuotaResetFreeze::default();
        let err = AgentError {
            kind: AgentErrorKind::Overloaded,
            provider_code: Some("serverOverloaded".to_string()),
            message: Some("try again".to_string()),
        };
        assert_eq!(freeze.stabilize("some line", err.clone()), err);
    }

    use chrono::{NaiveDate, TimeZone};

    fn at(y: i32, m: u32, d: u32, hh: u32, mm: u32) -> DateTime<Utc> {
        Utc.from_utc_datetime(
            &NaiveDate::from_ymd_opt(y, m, d)
                .unwrap()
                .and_hms_opt(hh, mm, 0)
                .unwrap(),
        )
    }

    #[test]
    fn next_occurrence_advances_when_time_is_in_past() {
        // "now" is 11:00 UTC, "resets 3am (utc)" → tomorrow 03:00 UTC.
        let now = at(2026, 4, 27, 11, 0);
        let r = parse_reset_line_at("resets 3am (utc)", now).unwrap();
        assert_eq!(r, at(2026, 4, 28, 3, 0));
    }

    #[test]
    fn next_occurrence_keeps_today_when_time_is_in_future() {
        // "now" is 13:00 UTC, "resets 7pm (utc)" → today 19:00 UTC.
        let now = at(2026, 4, 27, 13, 0);
        let r = parse_reset_line_at("resets 7pm (utc)", now).unwrap();
        assert_eq!(r, at(2026, 4, 27, 19, 0));
    }

    #[test]
    fn time_only_with_minutes() {
        let now = at(2026, 4, 27, 9, 0);
        let r = parse_reset_line_at("resets 1:20pm (utc)", now).unwrap();
        assert_eq!(r, at(2026, 4, 27, 13, 20));
    }

    #[test]
    fn time_only_with_iana_tz() {
        // 8pm Europe/Istanbul on 2026-04-27 = 17:00 UTC same day (UTC+3).
        let now = at(2026, 4, 27, 9, 0);
        let r = parse_reset_line_at("resets 8pm (europe/istanbul)", now).unwrap();
        assert_eq!(r, at(2026, 4, 27, 17, 0));
    }

    #[test]
    fn date_prefixed_future() {
        // "now" is Apr 27 9am UTC. "Apr 30, 3am (UTC)" is in the future.
        let now = at(2026, 4, 27, 9, 0);
        let r = parse_reset_line_at("resets apr 30, 3am (utc)", now).unwrap();
        assert_eq!(r, at(2026, 4, 30, 3, 0));
    }

    #[test]
    fn date_prefixed_with_minutes_and_iana_tz() {
        // 11:30pm Europe/Istanbul on Dec 31 = 20:30 UTC (UTC+3).
        let now = at(2026, 4, 27, 9, 0);
        let r = parse_reset_line_at("resets dec 31, 11:30pm (europe/istanbul)", now).unwrap();
        assert_eq!(r, at(2026, 12, 31, 20, 30));
    }

    #[test]
    fn date_prefixed_year_rollover() {
        // Parsing "jan 5, 9am (utc)" on Dec 31 → next year.
        let now = at(2026, 12, 31, 12, 0);
        let r = parse_reset_line_at("resets jan 5, 9am (utc)", now).unwrap();
        assert_eq!(r, at(2027, 1, 5, 9, 0));
    }

    #[test]
    fn malformed_missing_tz() {
        let now = at(2026, 4, 27, 9, 0);
        assert!(parse_reset_line_at("resets 3am", now).is_none());
    }

    #[test]
    fn malformed_missing_time() {
        let now = at(2026, 4, 27, 9, 0);
        assert!(parse_reset_line_at("resets (utc)", now).is_none());
    }

    #[test]
    fn malformed_gibberish() {
        let now = at(2026, 4, 27, 9, 0);
        assert!(parse_reset_line_at("hello world", now).is_none());
        assert!(parse_reset_line_at("resets banana (utc)", now).is_none());
    }

    #[test]
    fn picks_up_resets_substring_inside_a_longer_line() {
        // Original quota-error path passes lines like:
        //   "⎿  you're out of extra usage · resets 7pm (utc)"
        let now = at(2026, 4, 27, 9, 0);
        let r =
            parse_reset_line_at("⎿  you're out of extra usage · resets 7pm (utc)", now).unwrap();
        assert_eq!(r, at(2026, 4, 27, 19, 0));
    }

    // Berlin: DST starts 2026-03-29 02:00 CET -> 03:00 CEST and ends
    // 2026-10-25 03:00 CEST -> 02:00 CET.
    #[test]
    fn rolling_to_tomorrow_keeps_the_wall_clock_hour_across_dst() {
        // 05:00 CET on the 28th: today's 3am has passed, tomorrow's is CEST.
        let now = at(2026, 3, 28, 4, 0);
        assert_eq!(
            parse_reset_line_at("resets 3am (europe/berlin)", now),
            Some(at(2026, 3, 29, 1, 0))
        );
        let berlin = ResetZone::Named("Europe/Berlin".parse().unwrap());
        assert_eq!(
            parse_auto_continue_at(
                "● usage limit reached · continuing automatically at 3am · esc to cancel",
                now,
                &berlin
            ),
            Some(AutoContinueWhen::At(Some(at(2026, 3, 29, 1, 0))))
        );
    }

    #[test]
    fn a_reset_in_the_skipped_hour_is_read_past_the_skip() {
        let now = at(2026, 3, 28, 4, 0);
        assert_eq!(
            parse_reset_line_at("resets mar 29, 2:30am (europe/berlin)", now),
            Some(at(2026, 3, 29, 1, 30))
        );
    }

    #[test]
    fn a_reset_in_the_repeated_hour_is_its_first_pass() {
        let now = at(2026, 10, 24, 12, 0);
        assert_eq!(
            parse_reset_line_at("resets oct 25, 2:30am (europe/berlin)", now),
            Some(at(2026, 10, 25, 0, 30))
        );
    }

    const NOTICE: &str =
        "● usage limit reached · continuing automatically at 10:10pm · esc to cancel";

    fn istanbul() -> ResetZone {
        ResetZone::Named("Europe/Istanbul".parse().unwrap())
    }

    #[test]
    fn auto_continue_time_only_reads_in_the_given_zone() {
        let now = at(2026, 11, 17, 18, 2);
        assert_eq!(
            parse_auto_continue_at(NOTICE, now, &ResetZone::Utc),
            Some(AutoContinueWhen::At(Some(at(2026, 11, 17, 22, 10))))
        );
        // Istanbul is UTC+3: the CLI's 10:10pm is 19:10 UTC.
        assert_eq!(
            parse_auto_continue_at(NOTICE, now, &istanbul()),
            Some(AutoContinueWhen::At(Some(at(2026, 11, 17, 19, 10))))
        );
    }

    #[test]
    fn auto_continue_time_only_rolls_to_tomorrow_once_past() {
        let now = at(2026, 11, 17, 23, 0);
        assert_eq!(
            parse_auto_continue_at(NOTICE, now, &ResetZone::Utc),
            Some(AutoContinueWhen::At(Some(at(2026, 11, 18, 22, 10))))
        );
    }

    #[test]
    fn auto_continue_rearm_date_year_and_tz_suffix_forms() {
        let now = at(2026, 11, 17, 18, 0);
        assert_eq!(
            parse_auto_continue_at(
                "● usage limit reached again · continuing automatically at 3pm · esc to cancel",
                now,
                &ResetZone::Utc,
            ),
            Some(AutoContinueWhen::At(Some(
                at(2026, 11, 17, 15, 0) + Duration::days(1)
            )))
        );
        assert_eq!(
            parse_auto_continue_at(
                "usage limit reached · continuing automatically at nov 18, 7:30pm · esc to cancel",
                now,
                &istanbul(),
            ),
            Some(AutoContinueWhen::At(Some(at(2026, 11, 18, 16, 30))))
        );
        assert_eq!(
            parse_auto_continue_at(
                "usage limit reached · continuing automatically at jan 2, 2027, 3am · esc to cancel",
                now,
                &ResetZone::Utc,
            ),
            Some(AutoContinueWhen::At(Some(at(2027, 1, 2, 3, 0))))
        );
        // A named zone beats the CLI's zone.
        assert_eq!(
            parse_auto_continue_at(
                "usage limit reached · continuing automatically at 10:10pm (utc) · esc to cancel",
                now,
                &istanbul(),
            ),
            Some(AutoContinueWhen::At(Some(at(2026, 11, 17, 22, 10))))
        );
    }

    #[test]
    fn auto_continue_shortly_unparseable_and_non_notice() {
        let now = at(2026, 11, 17, 18, 0);
        assert_eq!(
            parse_auto_continue_at(
                "● usage limit reached · continuing automatically shortly · esc to cancel",
                now,
                &ResetZone::Utc,
            ),
            Some(AutoContinueWhen::Shortly)
        );
        assert_eq!(
            parse_auto_continue_at(
                "usage limit reached · continuing automatically at teatime · esc to cancel",
                now,
                &ResetZone::Utc,
            ),
            Some(AutoContinueWhen::At(None))
        );
        assert_eq!(
            parse_auto_continue_at(
                "⎿  you've hit your limit · resets 7pm (utc)",
                now,
                &ResetZone::Utc
            ),
            None
        );
    }

    #[test]
    fn reset_zone_from_child_tz() {
        assert_eq!(ResetZone::from_tz_env(None), ResetZone::Local);
        assert_eq!(ResetZone::from_tz_env(Some("  ")), ResetZone::Local);
        assert_eq!(ResetZone::from_tz_env(Some("Europe/Istanbul")), istanbul());
        assert_eq!(ResetZone::from_tz_env(Some(":Europe/Istanbul")), istanbul());
        assert_eq!(ResetZone::from_tz_env(Some("UTC")), ResetZone::Utc);
        assert_eq!(ResetZone::from_tz_env(Some("Not/AZone")), ResetZone::Utc);
    }

    #[test]
    fn quota_reset_freeze_reads_a_notice_in_its_zone() {
        use crate::types::{AgentError, AgentErrorKind};

        let now = at(2026, 11, 17, 18, 2);
        let mut freeze = QuotaResetFreeze::with_zone(istanbul());
        // The classifier read the time in the runtime's zone (here UTC).
        let classified = AgentError {
            kind: AgentErrorKind::QuotaExceeded(Some(at(2026, 11, 17, 22, 10))),
            provider_code: None,
            message: Some("Usage limit reached".to_string()),
        };
        let line = "● Usage limit reached · continuing automatically at 10:10pm · esc to cancel";
        let out = freeze.stabilize_at(line, classified.clone(), now);
        assert_eq!(
            out.kind,
            AgentErrorKind::QuotaExceeded(Some(at(2026, 11, 17, 19, 10)))
        );
        assert_eq!(out.message, classified.message);

        // A banner that names its zone keeps the classifier's reading.
        let banner = AgentError {
            kind: AgentErrorKind::QuotaExceeded(Some(at(2026, 11, 17, 22, 10))),
            ..classified
        };
        let out = freeze.stabilize_at(
            "⎿  You've hit your limit · resets 10:10pm (UTC)",
            banner,
            now,
        );
        assert_eq!(
            out.kind,
            AgentErrorKind::QuotaExceeded(Some(at(2026, 11, 17, 22, 10)))
        );
    }
}
