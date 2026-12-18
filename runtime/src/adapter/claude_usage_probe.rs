//! `/usage` probe: spawns a one-shot `claude` REPL, sends the slash command,
//! captures the rendered TUI, and parses out the rate-limit windows.
//!
//! See `parse_usage_screen` for the screen → `ParsedUsage` step (pure, easy
//! to test against recorded fixtures). Scripted PTY children exercise command delivery,
//! capture and closure without a Claude account.

use std::path::Path;
use std::time::{Duration, Instant};

use chrono::{DateTime, Utc};

use super::claude::ClaudeScreenParser;
use super::claude_reset_parse;
use super::ScreenParser;
use crate::pty::{PtySession, ReaderEnd};
use crate::types::{AgentErrorKind, Result, RuntimeFailureCause};

/// One window of utilisation parsed from `/usage`'s TUI output.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UsageWindow {
    pub utilization_pct: u8,
    /// `None` if the reset string was absent or could not be parsed.
    pub resets_at: Option<DateTime<Utc>>,
}

/// All four possible windows. Each is `None` if the section was absent
/// from the rendered TUI (e.g. Opus-only typically not shown for Pro plans).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ParsedUsage {
    pub five_hour: Option<UsageWindow>,
    pub seven_day: Option<UsageWindow>,
    pub seven_day_sonnet: Option<UsageWindow>,
}

impl ParsedUsage {
    pub fn is_empty(&self) -> bool {
        self.five_hour.is_none() && self.seven_day.is_none() && self.seven_day_sonnet.is_none()
    }
}

impl From<UsageWindow> for crate::types::UsageWindow {
    fn from(w: UsageWindow) -> Self {
        Self {
            utilization_pct: w.utilization_pct,
            resets_at: w.resets_at,
            window_duration_mins: None,
        }
    }
}

/// Why the probe loop terminated. Useful for diagnosing empty results.
#[derive(Debug, Clone, Copy)]
pub enum ExitReason {
    /// 500ms elapsed without a screen change after `/usage` was sent.
    Stable,
    /// 15s overall budget exceeded.
    Timeout,
    WriteFailed(std::io::ErrorKind),
    /// PTY output ended before stability (not proof of child exit).
    PtyClosed,
    /// The opened panel stayed stable without quota after Claude showed it is
    /// signed out (its footer or an auth-failure banner, on any frame).
    SignedOut,
    /// The opened panel stayed stable saying it has no limits for this
    /// sign-in, or that it could not load them.
    NoQuota,
}

/// What the `/usage` panel shows. Classified from screen chrome only; the
/// diagnostic carries the variant, never the text.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
enum UsagePanel {
    #[default]
    NotOpened,
    /// Claude is still fetching the quota.
    Loading,
    /// The Settings panel is open on screen.
    Shown,
    /// "No usage limits to show for this sign-in."
    NoLimits,
    /// "Couldn't load usage data".
    LoadFailed,
}

impl UsagePanel {
    fn classify(screen: &str) -> Self {
        let (mut loading, mut no_limits, mut load_failed, mut shown) = (false, false, false, false);
        for line in screen.lines().map(str::trim) {
            loading |=
                line.starts_with("Loading usage data") || line.starts_with("Refreshing usage");
            no_limits |= line == "No usage limits to show for this sign-in.";
            load_failed |= line.starts_with("Couldn't load usage data");
            // The Settings tab row: `Settings  Status   Config   Usage   Stats`.
            shown |= line
                .split_whitespace()
                .collect::<Vec<_>>()
                .windows(3)
                .any(|tabs| tabs == ["Status", "Config", "Usage"]);
        }
        if loading {
            Self::Loading
        } else if no_limits {
            Self::NoLimits
        } else if load_failed {
            Self::LoadFailed
        } else if shown {
            Self::Shown
        } else {
            Self::NotOpened
        }
    }

    fn label(self) -> &'static str {
        match self {
            Self::NotOpened => "not opened",
            Self::Loading => "loading",
            Self::Shown => "shown",
            Self::NoLimits => "no limits",
            Self::LoadFailed => "load failed",
        }
    }
}

/// How the probe's child ended once the loop was done with it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Teardown {
    /// The child had already exited.
    NotNeeded,
    /// Esc and the double Ctrl-C ended it.
    Exited,
    /// It ignored them and was killed and reaped.
    Killed,
    /// It was killed but not reaped within the grace.
    Unreaped,
}

impl Teardown {
    fn label(self) -> &'static str {
        match self {
            Self::NotNeeded => "not needed",
            Self::Exited => "exited",
            Self::Killed => "killed",
            Self::Unreaped => "unreaped",
        }
    }
}

/// Full outcome of a probe run, including diagnostics needed to figure out
/// why a probe returned no parseable windows.
pub struct ProbeOutcome {
    pub parsed: ParsedUsage,
    exit_reason: ExitReason,
    total_bytes: usize,
    elapsed_ms: u64,
    usage_sent: bool,
    saw_quota_label: bool,
    signed_out: bool,
    panel: UsagePanel,
    reader_end: Option<ReaderEnd>,
    child_status: String,
    teardown: Teardown,
}

impl ProbeOutcome {
    /// The typed cause the empty outcome is reported with.
    pub fn failure_cause(&self) -> RuntimeFailureCause {
        match self.exit_reason {
            ExitReason::SignedOut => RuntimeFailureCause::AccessMissing,
            ExitReason::NoQuota if self.panel == UsagePanel::LoadFailed => {
                RuntimeFailureCause::ProviderUnavailable
            }
            ExitReason::NoQuota => RuntimeFailureCause::AccessMissing,
            ExitReason::Timeout => RuntimeFailureCause::Timeout,
            ExitReason::Stable | ExitReason::WriteFailed(_) | ExitReason::PtyClosed => {
                RuntimeFailureCause::Unknown
            }
        }
    }

    pub fn empty_diagnostic(&self) -> String {
        format!(
            "Claude usage probe returned no parseable windows ({:?}, {}ms; /usage write={}, PTY reader={}, child={}, bytes={}, quota label seen={}, signed out={}, usage panel={}, teardown={})",
            self.exit_reason, self.elapsed_ms,
            match self.exit_reason {
                ExitReason::WriteFailed(_) => "failed",
                _ if self.usage_sent => "completed",
                _ => "not attempted",
            },
            match self.reader_end {
                Some(ReaderEnd::Eof) => "EOF".to_string(),
                Some(ReaderEnd::ReadError { kind, errno: Some(n) }) => format!("read error {kind:?} (errno {n})"),
                Some(ReaderEnd::ReadError { kind, errno: None }) => format!("read error {kind:?}"),
                None => "no end observed".to_string(),
            },
            self.child_status, self.total_bytes, self.saw_quota_label,
            self.signed_out, self.panel.label(), self.teardown.label(),
        )
    }
}

#[derive(Default)]
struct SampleCapture {
    best: ParsedUsage,
    saw_quota_label: bool,
    /// Sticky: opening the panel erases the footer that proved it.
    signed_out: bool,
    panel: UsagePanel,
}

impl SampleCapture {
    /// Any frame, from spawn on: does Claude show it is signed out?
    fn observe_auth(&mut self, screen: &str) {
        let parser = ClaudeScreenParser;
        self.signed_out |= parser.live_auth_footer(screen)
            || screen.lines().any(|line| {
                parser
                    .classify_error(line)
                    .is_some_and(|error| error.kind == AgentErrorKind::AuthFailure)
            });
    }

    /// A frame after `/usage`: record what the panel shows. Once opened, the
    /// panel is never demoted to not opened.
    fn observe_panel(&mut self, screen: &str) {
        let panel = UsagePanel::classify(screen);
        self.panel = match (panel, self.panel) {
            (UsagePanel::NotOpened, UsagePanel::NotOpened) => UsagePanel::NotOpened,
            (UsagePanel::NotOpened, _) => UsagePanel::Shown,
            (panel, _) => panel,
        };
    }

    /// For a stable frame after `/usage`: positive evidence that no quota
    /// will come. Signed-out evidence wins over the panel's own message.
    fn verdict(&self) -> Option<ExitReason> {
        if self.saw_quota_label || self.panel == UsagePanel::Loading {
            return None;
        }
        if self.signed_out {
            return Some(ExitReason::SignedOut);
        }
        matches!(self.panel, UsagePanel::NoLimits | UsagePanel::LoadFailed)
            .then_some(ExitReason::NoQuota)
    }

    /// Retain a single frame, not a combination of windows from different renders.
    fn observe(&mut self, screen: &str) -> bool {
        let parsed = parse_usage_screen(screen);
        let rank = |p: &ParsedUsage| {
            let windows = [&p.five_hour, &p.seven_day, &p.seven_day_sonnet]
                .into_iter()
                .flatten();
            (
                windows.clone().count(),
                windows.filter(|w| w.resets_at.is_some()).count(),
            )
        };
        let (windows, resets) = rank(&parsed);
        self.saw_quota_label |= windows > 0
            || screen.lines().any(|line| {
                matches!(
                    line.trim(),
                    LABEL_FIVE_HOUR | LABEL_SEVEN_DAY | LABEL_SEVEN_DAY_SONNET
                )
            });
        if windows > 0 && (windows, resets) >= rank(&self.best) {
            self.best = parsed;
        }
        windows == 3
    }
}

/// Minimum-config invocation: bypass permissions so no tool confirmation
/// appears, and that's it. No --mcp-config, no --resume, no
/// --system-prompt-file. claude inherits the runtime's env so it finds its
/// OAuth credentials normally.
///
/// Bypass mode opens the "WARNING: Claude Code running in Bypass Permissions
/// mode" menu until consent is recorded, and `/usage` typed into that menu
/// reads nothing. The main spawn skips it through its `--settings` file; the
/// probe passes the same key as inline settings JSON.
fn probe_args() -> Vec<String> {
    vec![
        "--permission-mode".into(),
        "bypassPermissions".into(),
        "--settings".into(),
        serde_json::json!({ "skipDangerousModePermissionPrompt": true }).to_string(),
    ]
}

/// How long the REPL gets to come up before `/usage` is typed.
const STARTUP_WAIT: Duration = Duration::from_secs(3);
/// How long a child gets to exit on its own after closing the PTY, and after
/// the double Ctrl-C.
const EXIT_GRACE: Duration = Duration::from_secs(1);
/// How long the reap after SIGKILL may take before the probe gives up on it.
const REAP_GRACE: Duration = Duration::from_secs(2);
/// How long Claude gets to close the `/usage` panel on Esc; with the panel
/// open it ignores the double Ctrl-C.
const ESC_SETTLE: Duration = Duration::from_millis(200);

/// Run the probe: spawn `claude` in `cwd`, send `/usage`, capture and parse.
/// Returns `ProbeOutcome` with the parsed result *and* enough context to
/// diagnose empty results. The caller is responsible for translating empty
/// results into a "no signal emitted" outcome.
pub async fn run_probe(cwd: &Path) -> Result<ProbeOutcome> {
    run_probe_with_env(cwd, &Default::default()).await
}

/// [`run_probe`] with an explicit spawn environment; its `CLAUDE_CONFIG_DIR`
/// selects the Claude login the probe reads.
pub async fn run_probe_with_env(
    cwd: &Path,
    spawn_env: &crate::kbs::SecretMap,
) -> Result<ProbeOutcome> {
    probe_in("claude", cwd, spawn_env, STARTUP_WAIT).await
}

async fn probe_in(
    program: &str,
    cwd: &Path,
    spawn_env: &crate::kbs::SecretMap,
    startup_wait: Duration,
) -> Result<ProbeOutcome> {
    if !tokio::fs::try_exists(cwd).await.unwrap_or(false) {
        return Err(crate::types::RuntimeError::Other(format!(
            "claude /usage probe: cwd does not exist: {}",
            cwd.display()
        )));
    }
    // The control plane may pick any agent's worktree, including one no
    // Claude ever ran in. There Claude opens the workspace-trust menu with
    // the pointer on "No, exit", and the Enter after `/usage` picks it.
    super::claude::seed_global_config(spawn_env, cwd).await;

    let args = probe_args();
    tracing::debug!(
        cwd = %cwd.display(),
        args = ?args,
        "claude /usage probe: spawning"
    );
    let sandbox = crate::sandbox::tool();
    // Claude rewrites its global config through a temp file in the config's
    // directory; HOME is closed to the probe.
    let env: Vec<(String, crate::kbs::SecretString)> =
        super::claude_home::child_config_dir(spawn_env)
            .map(|dir| ("CLAUDE_CONFIG_DIR".to_string(), dir.into()))
            .into_iter()
            .collect();
    let (session, rx) =
        PtySession::spawn_recorded(program, &args, Some(cwd), &env, None, &sandbox).await?;

    Ok(collect_probe(session, rx, startup_wait).await)
}

async fn collect_probe(
    mut session: PtySession,
    mut rx: tokio::sync::mpsc::Receiver<Vec<u8>>,
    startup_wait: Duration,
) -> ProbeOutcome {
    let mut parser = vt100::Parser::new(crate::pty::PTY_ROWS, crate::pty::PTY_COLS, 0);
    let start = Instant::now();
    // 3s wait for the REPL to come up, then send /usage. After that we
    // need ~2-3s for the TUI to render the windows as their async fetch
    // completes; cap total time at 15s.
    let stable_threshold = Duration::from_millis(500);
    let overall_timeout = Duration::from_secs(15);

    let mut sent_usage = false;
    let mut last_change = Instant::now();
    let mut last_screen = String::new();
    let mut total_bytes: usize = 0;
    let mut capture = SampleCapture::default();
    let mut current_complete = false;
    let exit_reason;

    loop {
        let elapsed = start.elapsed();
        if elapsed >= overall_timeout {
            exit_reason = ExitReason::Timeout;
            break;
        }
        if !sent_usage && elapsed >= startup_wait {
            if let Err(error) = session.write_all(b"/usage\r").await {
                exit_reason = ExitReason::WriteFailed(error.kind());
                break;
            }
            sent_usage = true;
            last_change = Instant::now();
            tracing::debug!("claude /usage probe: sent /usage");
        }

        match tokio::time::timeout(Duration::from_millis(100), rx.recv()).await {
            Ok(Some(bytes)) => {
                total_bytes += bytes.len();
                parser.process(&bytes);
                let cur = parser.screen().contents();
                if cur != last_screen {
                    capture.observe_auth(&cur);
                    if sent_usage {
                        current_complete = capture.observe(&cur);
                        capture.observe_panel(&cur);
                    }
                    last_screen = cur;
                    last_change = Instant::now();
                }
            }
            Ok(None) => {
                exit_reason = ExitReason::PtyClosed;
                break;
            }
            Err(_) => {} // recv timeout; continue loop
        }

        if sent_usage && last_change.elapsed() >= stable_threshold {
            if current_complete {
                exit_reason = ExitReason::Stable;
                break;
            }
            if let Some(reason) = capture.verdict() {
                exit_reason = reason;
                break;
            }
        }
    }

    let elapsed_ms = u64::try_from(start.elapsed().as_millis()).unwrap_or(u64::MAX);
    let parsed = capture.best;
    let reader_end = session.reader_end();
    // An exiting child closes the PTY before it can be reaped, so a closed
    // PTY gets the exit grace before the child counts as running.
    let exited = match exit_reason {
        ExitReason::PtyClosed => tokio::time::timeout(EXIT_GRACE, session.child.wait())
            .await
            .ok(),
        _ => session.child.try_wait().transpose(),
    };
    let child_status = match &exited {
        Some(Ok(status)) => status.to_string(),
        Some(Err(e)) => format!("status unavailable ({:?})", e.kind()),
        None => "still running".to_string(),
    };
    tracing::debug!(
        exit_reason = ?exit_reason,
        elapsed_ms,
        total_bytes,
        screen_len = last_screen.len(),
        sent_usage,
        five_hour = parsed.five_hour.is_some(),
        seven_day = parsed.seven_day.is_some(),
        seven_day_sonnet = parsed.seven_day_sonnet.is_some(),
        "claude /usage probe: loop done"
    );

    let teardown = if matches!(exited, Some(Ok(_))) {
        Teardown::NotNeeded
    } else {
        teardown(&mut session).await
    };

    ProbeOutcome {
        parsed,
        reader_end,
        child_status,
        saw_quota_label: capture.saw_quota_label,
        signed_out: capture.signed_out,
        panel: capture.panel,
        teardown,
        exit_reason,
        total_bytes,
        elapsed_ms,
        usage_sent: sent_usage,
    }
}

/// Esc to close the `/usage` panel, two Ctrl-Cs (Claude exits the REPL on
/// double-Ctrl-C), the exit grace, then SIGKILL and a bounded reap. Every step
/// has a deadline: the caller reports the probe only after this returns.
async fn teardown(session: &mut PtySession) -> Teardown {
    let interrupt = async {
        let _ = session.write_all(b"\x1b").await;
        tokio::time::sleep(ESC_SETTLE).await;
        let _ = session.send_interrupt().await;
        tokio::time::sleep(Duration::from_millis(50)).await;
        let _ = session.send_interrupt().await;
    };
    let _ = tokio::time::timeout(EXIT_GRACE, interrupt).await;
    if let Ok(Ok(_)) = tokio::time::timeout(EXIT_GRACE, session.child.wait()).await {
        return Teardown::Exited;
    }
    if let Err(error) = session.child.start_kill() {
        tracing::warn!(%error, "claude /usage probe: SIGKILL failed");
    }
    match tokio::time::timeout(REAP_GRACE, session.child.wait()).await {
        Ok(Ok(_)) => Teardown::Killed,
        Ok(Err(error)) => {
            tracing::warn!(%error, "claude /usage probe: reaping the killed child failed");
            Teardown::Unreaped
        }
        Err(_) => {
            tracing::warn!(
                grace_secs = REAP_GRACE.as_secs(),
                "claude /usage probe: killed child did not reap in time"
            );
            Teardown::Unreaped
        }
    }
}

const LABEL_FIVE_HOUR: &str = "Current session";
const LABEL_SEVEN_DAY: &str = "Current week (all models)";
const LABEL_SEVEN_DAY_SONNET: &str = "Current week (Sonnet only)";

/// Parse a screen capture (post vt100, no ANSI) into the three windows.
pub fn parse_usage_screen(screen: &str) -> ParsedUsage {
    parse_usage_screen_at(screen, Utc::now())
}

/// Variant with an injectable clock for tests.
pub fn parse_usage_screen_at(screen: &str, now: DateTime<Utc>) -> ParsedUsage {
    let lines: Vec<&str> = screen.lines().collect();
    ParsedUsage {
        five_hour: find_window(&lines, LABEL_FIVE_HOUR, now),
        seven_day: find_window(&lines, LABEL_SEVEN_DAY, now),
        seven_day_sonnet: find_window(&lines, LABEL_SEVEN_DAY_SONNET, now),
    }
}

fn find_window(lines: &[&str], label: &str, now: DateTime<Utc>) -> Option<UsageWindow> {
    let label_idx = lines.iter().position(|l| l.trim() == label)?;

    let mut pct: Option<u8> = None;
    let mut reset: Option<DateTime<Utc>> = None;

    for line in lines.iter().skip(label_idx + 1) {
        let t = line.trim();
        if pct.is_none() {
            if let Some(p) = parse_pct_line(t) {
                pct = Some(p);
            } else if is_section_break(t) {
                return None;
            }
            continue;
        }
        if t.is_empty() {
            continue;
        }
        let lower = t.to_lowercase();
        if let Some(rest) = lower.strip_prefix("resets ") {
            let canonical = format!("resets {rest}");
            reset = claude_reset_parse::parse_reset_line_at(&canonical, now);
            break;
        }
        // Anything else means the section ended without a Resets line.
        break;
    }

    pct.map(|p| UsageWindow {
        utilization_pct: p,
        resets_at: reset,
    })
}

fn parse_pct_line(s: &str) -> Option<u8> {
    let used_idx = s.find("% used")?;
    let prefix = &s[..used_idx];
    let digits: String = prefix
        .chars()
        .rev()
        .take_while(|c| c.is_ascii_digit())
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect();
    if digits.is_empty() {
        return None;
    }
    digits.parse::<u8>().ok()
}

fn is_section_break(t: &str) -> bool {
    t.starts_with("Current ")
        || t.starts_with("What's contributing")
        || t.starts_with("Status ")
        || t == "Session"
}

#[cfg(test)]
mod tests {
    use super::*;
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
    fn parses_three_window_layout_from_recording() {
        // Composite of the chunks 0012-0014 in the recorded /usage output
        // (post vt100 render). Reproduced inline so the test is self-contained
        // and independent of the fixture-replay test.
        let screen = "
  Current session
  ████████████████████████████▌                      57% used
  Resets 1:20pm (UTC)
  Current week (all models)
  ██████████████████████▌                            45% used
  Resets Apr 30, 3am (UTC)
  Current week (Sonnet only)
  █████████████                                      26% used
  Resets Apr 30, 3am (UTC)
  What's contributing to your limits usage?
";
        // "now" set to Apr 27 9am UTC so 1:20pm UTC is in the future today.
        let now = at(2026, 4, 27, 9, 0);
        let parsed = parse_usage_screen_at(screen, now);

        assert_eq!(
            parsed.five_hour,
            Some(UsageWindow {
                utilization_pct: 57,
                resets_at: Some(at(2026, 4, 27, 13, 20)),
            })
        );
        assert_eq!(
            parsed.seven_day,
            Some(UsageWindow {
                utilization_pct: 45,
                resets_at: Some(at(2026, 4, 30, 3, 0)),
            })
        );
        assert_eq!(
            parsed.seven_day_sonnet,
            Some(UsageWindow {
                utilization_pct: 26,
                resets_at: Some(at(2026, 4, 30, 3, 0)),
            })
        );
    }

    #[test]
    fn closing_tui_keeps_most_complete_single_frame() {
        let partial = "Current session\n10% used";
        let full = format!(
            "{partial}\nCurrent week (all models)\n20% used\nCurrent week (Sonnet only)\n30% used"
        );
        for first in [partial, full.as_str()] {
            let mut capture = SampleCapture::default();
            capture.observe(first);
            if first == full {
                // A later partial is not merged into the complete sample.
                assert!(!capture.observe("Current session\n99% used"));
            }
            assert!(!capture.observe(""));
            assert_eq!(capture.best, parse_usage_screen(first));
        }
    }

    #[test]
    fn closing_tui_keeps_resets_when_percentages_remain() {
        let sections = [LABEL_FIVE_HOUR, LABEL_SEVEN_DAY, LABEL_SEVEN_DAY_SONNET];
        let frame = |reset: &str| {
            sections
                .map(|label| format!("{label}\n10% used{reset}"))
                .join("\n")
        };
        let mut capture = SampleCapture::default();
        capture.observe(&frame("\nResets 1:20pm (UTC)"));
        let full = capture.best.clone();
        assert!([&full.five_hour, &full.seven_day, &full.seven_day_sonnet]
            .iter()
            .all(|w| w.as_ref().unwrap().resets_at.is_some()));
        capture.observe(&frame(""));
        capture.observe("");
        assert_eq!(capture.best, full);
    }

    async fn scripted_probe(output: &str) -> ProbeOutcome {
        let script = format!("IFS= read -r cmd && [ \"$cmd\" = /usage ] || exit 1; {output}");
        let (session, rx) = PtySession::spawn("/bin/sh", &["-c".into(), script], None, &[])
            .await
            .unwrap();
        collect_probe(session, rx, Duration::ZERO).await
    }

    #[tokio::test]
    async fn pty_probe_keeps_sample_through_clear_and_closure() {
        // More than one PTY read of inert bytes separates the sample and clear;
        // coalesced writes cannot turn them into a single unobservable frame.
        let outcome = scripted_probe(
            r"printf 'Current session\n34%% used\n'; dd if=/dev/zero bs=16384 count=1 2>/dev/null; printf '\033[2J\033[H'"
        ).await;
        assert!(matches!(outcome.exit_reason, ExitReason::PtyClosed));
        assert_eq!(outcome.parsed.five_hour.unwrap().utilization_pct, 34);
    }

    #[tokio::test]
    async fn empty_pty_probe_reports_reader_and_write_without_output_text() {
        let outcome = scripted_probe("printf 'private terminal text\\n'; exit 2").await;
        assert!(outcome.parsed.is_empty());
        assert!(outcome.reader_end.is_some());
        let diagnostic = outcome.empty_diagnostic();
        assert!(diagnostic.contains("PtyClosed") && diagnostic.contains("write=completed"));
        assert!(!diagnostic.contains("private terminal text"));
    }

    /// The production failure: a Claude in an untrusted cwd. Claude 2.1.341
    /// opens the workspace-trust menu on "No, exit"; the Enter after `/usage`
    /// picks it and the CLI exits 1 without drawing the REPL.
    #[tokio::test]
    async fn untrusted_cwd_is_trusted_before_usage_is_typed() {
        let dir = tempfile::tempdir().unwrap();
        let config_dir = dir.path().join("config");
        let cwd = dir.path().join("codex-worktree");
        std::fs::create_dir_all(&config_dir).unwrap();
        std::fs::create_dir_all(&cwd).unwrap();
        // An existing `.config.json` wins over the legacy file names, whichever
        // OAuth environment the host test run inherits.
        let config = config_dir.join(".config.json");
        std::fs::write(&config, "{}").unwrap();
        let fake = dir.path().join("claude");
        crate::test_exec::install_executable(
            &fake,
            r#"#!/bin/sh
config="$CLAUDE_CONFIG_DIR/.config.json"
if ! grep -qF "\"$(pwd -P)\"" "$config" || ! grep -q '"hasTrustDialogAccepted": true' "$config"; then
  printf '\342\235\257 No, exit\n  Yes, I trust this folder\n'
  IFS= read -r _
  printf "Claude Code didn't start because this folder isn't trusted.\n"
  exit 1
fi
IFS= read -r cmd && [ "$cmd" = /usage ] || exit 1
printf 'Current session\n57%% used\nResets 1:20pm (UTC)\n'
printf 'Current week (all models)\n45%% used\nResets Apr 30, 3am (UTC)\n'
printf 'Current week (Sonnet only)\n26%% used\nResets Apr 30, 3am (UTC)\n'
"#,
        );
        let env = crate::kbs::SecretMap::from([(
            "CLAUDE_CONFIG_DIR".to_string(),
            config_dir.display().to_string().into(),
        )]);

        let outcome = probe_in(fake.to_str().unwrap(), &cwd, &env, Duration::ZERO)
            .await
            .unwrap();

        let windows = [
            &outcome.parsed.five_hour,
            &outcome.parsed.seven_day,
            &outcome.parsed.seven_day_sonnet,
        ];
        assert!(
            windows.iter().all(|w| w.is_some()),
            "{}",
            outcome.empty_diagnostic()
        );
        let written: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&config).unwrap()).unwrap();
        let key = std::fs::canonicalize(&cwd).unwrap().display().to_string();
        assert_eq!(
            written["projects"][key.as_str()]["hasTrustDialogAccepted"],
            serde_json::json!(true)
        );
    }

    /// An exiting CLI closes the PTY before it can be reaped. The child here
    /// stays alive after closing its terminal, so the reader always ends
    /// first; the probe must still report how the child exited.
    #[tokio::test]
    async fn trust_refusal_reports_the_child_exit_without_quota() {
        let outcome = scripted_probe(
            r"printf '\342\235\257 No, exit\n  Yes, I trust this folder\n'; exec 0<&- 1>&- 2>&-; sleep 0.2; exit 1",
        )
        .await;
        assert!(matches!(outcome.exit_reason, ExitReason::PtyClosed));
        assert!(outcome.reader_end.is_some());
        assert!(outcome.parsed.is_empty());
        let diagnostic = outcome.empty_diagnostic();
        assert!(diagnostic.contains("child=exit status: 1"), "{diagnostic}");
    }

    /// A child that closes the PTY but neither exits nor obeys Ctrl-C is
    /// killed and reaped within the teardown's deadlines.
    #[tokio::test]
    async fn live_child_after_pty_closure_is_killed_and_reaped() {
        let script = "trap '' INT; IFS= read -r cmd; exec 0<&- 1>&- 2>&-; exec sleep 30";
        let (session, rx) = PtySession::spawn("/bin/sh", &["-c".into(), script.into()], None, &[])
            .await
            .unwrap();
        let pid = nix::unistd::Pid::from_raw(i32::try_from(session.child.id().unwrap()).unwrap());

        let outcome = tokio::time::timeout(
            Duration::from_secs(10),
            collect_probe(session, rx, Duration::ZERO),
        )
        .await
        .expect("probe teardown is bounded");

        assert!(matches!(outcome.exit_reason, ExitReason::PtyClosed));
        assert!(outcome.parsed.is_empty());
        let diagnostic = outcome.empty_diagnostic();
        assert!(diagnostic.contains("child=still running"), "{diagnostic}");
        assert!(diagnostic.contains("teardown=killed"), "{diagnostic}");
        assert_eq!(
            nix::sys::signal::kill(pid, None),
            Err(nix::errno::Errno::ESRCH),
            "the killed child is reaped"
        );
    }

    /// A real Claude 2.1.346 signed out: the footer before `/usage`, then the
    /// Usage tab with no quota. Replayed frame by frame as the probe sees it.
    #[test]
    fn signed_out_recording_ends_with_signed_out_verdict() {
        let cast = include_str!("../../tests/fixtures/claude_usage_signed_out/session.cast");
        let mut lines = cast.lines();
        let header: serde_json::Value = serde_json::from_str(lines.next().unwrap()).unwrap();
        assert_eq!(
            (header["width"].as_u64(), header["height"].as_u64()),
            (
                Some(u64::from(crate::pty::PTY_COLS)),
                Some(u64::from(crate::pty::PTY_ROWS))
            )
        );
        let mut parser = vt100::Parser::new(crate::pty::PTY_ROWS, crate::pty::PTY_COLS, 0);
        let mut capture = SampleCapture::default();
        let mut sent_usage = false;
        for line in lines {
            let event: (f64, String, String) = serde_json::from_str(line).unwrap();
            match event.1.as_str() {
                "i" => {
                    assert_eq!(event.2, "/usage\r");
                    sent_usage = true;
                }
                "o" => {
                    parser.process(event.2.as_bytes());
                    let screen = parser.screen().contents();
                    capture.observe_auth(&screen);
                    if sent_usage {
                        assert!(!capture.observe(&screen));
                        capture.observe_panel(&screen);
                    }
                }
                other => panic!("unexpected event kind {other}"),
            }
        }
        assert!(sent_usage);
        assert!(capture.signed_out);
        assert_eq!(capture.panel, UsagePanel::Shown);
        assert!(!capture.saw_quota_label);
        assert!(capture.best.is_empty());
        assert!(matches!(capture.verdict(), Some(ExitReason::SignedOut)));
    }

    /// A signed-out child that opens the panel ends on the verdict, not the
    /// 15s budget; teardown reports whether Ctrl-C ended it or SIGKILL did.
    #[tokio::test]
    async fn signed_out_live_pty_ends_promptly_with_bounded_teardown() {
        for (trap, ending, expected) in [
            ("trap '' INT", "exec sleep 30", Teardown::Killed),
            ("trap 'exit 0' INT", "sleep 30", Teardown::Exited),
        ] {
            let script = format!(
                "{trap}; printf '  \\342\\217\\265\\342\\217\\265 bypass permissions on \\302\\267 Not logged in \\302\\267 Run /login\\n'; \
                 IFS= read -r cmd && [ \"$cmd\" = /usage ] || exit 1; \
                 printf '  Settings  Status   Config   Usage   Stats\\n  Session\\n  Estimated cost: SECRET\\n'; {ending}"
            );
            let (session, rx) = PtySession::spawn("/bin/sh", &["-c".into(), script], None, &[])
                .await
                .unwrap();
            let pid =
                nix::unistd::Pid::from_raw(i32::try_from(session.child.id().unwrap()).unwrap());
            let started = Instant::now();
            let outcome = tokio::time::timeout(
                Duration::from_secs(10),
                collect_probe(session, rx, Duration::ZERO),
            )
            .await
            .expect("probe ends and tears down within its deadlines");

            assert!(
                matches!(outcome.exit_reason, ExitReason::SignedOut),
                "{}",
                outcome.empty_diagnostic()
            );
            assert!(started.elapsed() < Duration::from_secs(8));
            assert!(outcome.parsed.is_empty());
            assert_eq!(outcome.teardown, expected);
            assert_eq!(outcome.failure_cause(), RuntimeFailureCause::AccessMissing);
            let diagnostic = outcome.empty_diagnostic();
            for field in [
                "signed out=true",
                "usage panel=shown",
                &format!("teardown={}", expected.label()),
            ] {
                assert!(diagnostic.contains(field), "{diagnostic}");
            }
            assert!(!diagnostic.contains("SECRET"), "{diagnostic}");
            assert_eq!(
                nix::sys::signal::kill(pid, None),
                Err(nix::errno::Errno::ESRCH),
                "the child is reaped"
            );
        }
    }

    #[test]
    fn panel_and_auth_evidence_decide_the_early_verdict() {
        const FOOTER: &str = "  ⏵⏵ bypass permissions on · Not logged in · Run /login";
        const TABS: &str = "  Settings  Status   Config   Usage   Stats";
        let panel = |body: &str| format!("{TABS}\n  {body}");
        let loading = panel("Loading usage data…");
        let shown = panel("Session");
        let no_limits = panel("No usage limits to show for this sign-in.");
        let load_failed = panel("Couldn't load usage data · r to retry");
        let quota = panel("Current session\n  10% used");
        // (frames before `/usage`, frames after, panel, verdict, cause)
        type Case<'a> = (
            &'a [&'a str],
            Vec<&'a str>,
            UsagePanel,
            Option<&'a str>,
            RuntimeFailureCause,
        );
        let cases: [Case<'_>; 9] = [
            (
                &[],
                vec!["❯ /usage"],
                UsagePanel::NotOpened,
                None,
                RuntimeFailureCause::Unknown,
            ),
            (
                &[FOOTER],
                vec![&loading],
                UsagePanel::Loading,
                None,
                RuntimeFailureCause::Unknown,
            ),
            (
                &[],
                vec![&shown],
                UsagePanel::Shown,
                None,
                RuntimeFailureCause::Unknown,
            ),
            (
                &[],
                vec![&shown, ""],
                UsagePanel::Shown,
                None,
                RuntimeFailureCause::Unknown,
            ),
            (
                &[FOOTER],
                vec![&shown],
                UsagePanel::Shown,
                Some("SignedOut"),
                RuntimeFailureCause::AccessMissing,
            ),
            (
                &[],
                vec![&no_limits],
                UsagePanel::NoLimits,
                Some("NoQuota"),
                RuntimeFailureCause::AccessMissing,
            ),
            (
                &[],
                vec![&loading, &load_failed],
                UsagePanel::LoadFailed,
                Some("NoQuota"),
                RuntimeFailureCause::ProviderUnavailable,
            ),
            (
                &[FOOTER],
                vec![&load_failed],
                UsagePanel::LoadFailed,
                Some("SignedOut"),
                RuntimeFailureCause::AccessMissing,
            ),
            (
                &[FOOTER],
                vec![&quota],
                UsagePanel::Shown,
                None,
                RuntimeFailureCause::Unknown,
            ),
        ];
        for (before, after, expected_panel, expected_verdict, cause) in cases {
            let mut capture = SampleCapture::default();
            for frame in before {
                capture.observe_auth(frame);
            }
            for frame in &after {
                capture.observe_auth(frame);
                capture.observe(frame);
                capture.observe_panel(frame);
            }
            assert_eq!(capture.panel, expected_panel, "{after:?}");
            let verdict = capture.verdict();
            assert_eq!(
                verdict.map(|reason| format!("{reason:?}")).as_deref(),
                expected_verdict,
                "{before:?} {after:?}"
            );
            let outcome = ProbeOutcome {
                parsed: ParsedUsage::default(),
                exit_reason: verdict.unwrap_or(ExitReason::Stable),
                total_bytes: 0,
                elapsed_ms: 0,
                usage_sent: true,
                saw_quota_label: capture.saw_quota_label,
                signed_out: capture.signed_out,
                panel: capture.panel,
                reader_end: None,
                child_status: "still running".into(),
                teardown: Teardown::Exited,
            };
            assert_eq!(outcome.failure_cause(), cause, "{before:?} {after:?}");
        }
    }

    #[test]
    fn equally_complete_samples_use_latest_frame() {
        let mut capture = SampleCapture::default();
        capture.observe("Current session\n90% used");
        let later = "Current week (all models)\n1% used";
        capture.observe(later);
        assert_eq!(capture.best, parse_usage_screen(later));
    }

    #[test]
    fn empty_failure_is_bounded_and_distinguishes_probe_stages() {
        for (reason, sent, reader, write, end, frame, label, cause) in [
            (
                ExitReason::PtyClosed,
                false,
                Some(ReaderEnd::Eof),
                "not attempted",
                "EOF",
                "",
                false,
                RuntimeFailureCause::Unknown,
            ),
            (
                ExitReason::WriteFailed(std::io::ErrorKind::BrokenPipe),
                false,
                None,
                "failed",
                "no end observed",
                "",
                false,
                RuntimeFailureCause::Unknown,
            ),
            (
                ExitReason::PtyClosed,
                true,
                Some(ReaderEnd::ReadError {
                    kind: std::io::ErrorKind::Other,
                    errno: Some(5),
                }),
                "completed",
                "read error Other (errno 5)",
                "Current session\nSECRET",
                true,
                RuntimeFailureCause::Unknown,
            ),
            (
                ExitReason::Timeout,
                true,
                None,
                "completed",
                "no end observed",
                "SECRET",
                false,
                RuntimeFailureCause::Timeout,
            ),
            (
                ExitReason::SignedOut,
                true,
                None,
                "completed",
                "no end observed",
                "SECRET\n  ⏵⏵ bypass permissions on · Not logged in · Run /login",
                false,
                RuntimeFailureCause::AccessMissing,
            ),
            (
                ExitReason::Stable,
                true,
                None,
                "completed",
                "no end observed",
                "SECRET",
                false,
                RuntimeFailureCause::Unknown,
            ),
        ] {
            let mut capture = SampleCapture::default();
            capture.observe_auth(frame);
            capture.observe(frame);
            capture.observe_panel(frame);
            assert!(capture.best.is_empty());
            let outcome = ProbeOutcome {
                parsed: capture.best,
                exit_reason: reason,
                total_bytes: frame.len(),
                elapsed_ms: 3900,
                usage_sent: sent,
                saw_quota_label: capture.saw_quota_label,
                signed_out: capture.signed_out,
                panel: capture.panel,
                reader_end: reader,
                child_status: "still running".into(),
                teardown: Teardown::Unreaped,
            };
            assert_eq!(outcome.failure_cause(), cause);
            let diagnostic = outcome.empty_diagnostic();
            for expected in [
                format!("{reason:?}"),
                format!("/usage write={write}"),
                format!("PTY reader={end}"),
                format!("quota label seen={label}"),
                "child=still running".into(),
                format!("signed out={}", matches!(reason, ExitReason::SignedOut)),
                "usage panel=not opened".into(),
                "teardown=unreaped".into(),
            ] {
                assert!(diagnostic.contains(&expected), "{diagnostic}");
            }
            assert!(diagnostic.len() < 320 && !diagnostic.contains("SECRET"));
        }
    }

    #[test]
    fn probe_args_skip_the_bypass_permissions_warning() {
        let args = super::probe_args();
        let at = args.iter().position(|arg| arg == "--settings").unwrap();
        let settings: serde_json::Value = serde_json::from_str(&args[at + 1]).unwrap();
        assert_eq!(
            settings["skipDangerousModePermissionPrompt"],
            serde_json::json!(true)
        );
        assert!(args
            .windows(2)
            .any(|pair| pair == ["--permission-mode", "bypassPermissions"]));
    }

    #[test]
    fn empty_screen_yields_empty() {
        let parsed = parse_usage_screen("");
        assert!(parsed.is_empty());
    }

    #[test]
    fn missing_reset_keeps_percentage() {
        let screen = "
  Current session
  ████                                               12% used
  Current week (all models)
  ██                                                  5% used
  Resets Apr 30, 3am (UTC)
";
        let now = at(2026, 4, 27, 9, 0);
        let parsed = parse_usage_screen_at(screen, now);
        assert_eq!(
            parsed.five_hour,
            Some(UsageWindow {
                utilization_pct: 12,
                resets_at: None,
            })
        );
        assert!(parsed.seven_day.is_some());
    }

    #[test]
    fn parse_pct_handles_decorations() {
        assert_eq!(parse_pct_line("57% used"), Some(57));
        assert_eq!(parse_pct_line("  ▌  100% used"), Some(100));
        assert_eq!(parse_pct_line("nothing here"), None);
        assert_eq!(parse_pct_line("% used"), None);
    }
}
