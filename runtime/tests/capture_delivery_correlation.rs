//! Live captures settling two open questions for the delivery-correlation
//! design:
//!
//! 1. Does `/compact` submission produce a genuine `is_main_user_prompt_line`
//!    main-session turn start, or does Claude Code wrap/filter it?
//! 2. For a submission ESC'd almost immediately after Enter, is the user
//!    prompt line written to JSONL synchronously at Enter, before the model
//!    responds?
//!
//! Both need a real, authenticated Claude CLI, so this stays `#[ignore]`d
//! like the other live-capture tests in this directory. Run with:
//!
//!   cargo test -p unc --test capture_delivery_correlation -- --ignored --nocapture capture_writer_jsonl_shapes

use std::path::PathBuf;
use std::time::Duration;

use tokio::time::timeout;
use unc_runtime::adapter::claude_jsonl::project_dir_for;
use unc_runtime::pty::output_parser::strip_ansi_to_string;
use unc_runtime::pty::PtySession;

const FIXTURE_DIR: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures");

async fn drain_until_match(
    rx: &mut tokio::sync::mpsc::Receiver<Vec<u8>>,
    deadline: Duration,
    predicate: impl Fn(&str) -> bool,
) -> (bool, Vec<u8>) {
    let start = tokio::time::Instant::now();
    let mut raw = Vec::new();
    loop {
        let remaining = deadline.saturating_sub(start.elapsed());
        if remaining.is_zero() {
            return (false, raw);
        }
        match timeout(remaining, rx.recv()).await {
            Ok(Some(chunk)) => {
                raw.extend_from_slice(&chunk);
                if predicate(&strip_ansi_to_string(&raw)) {
                    return (true, raw);
                }
            }
            Ok(None) | Err(_) => return (false, raw),
        }
    }
}

/// Drain until no output arrives for `settle`, or the PTY closes.
async fn drain_quiet(rx: &mut tokio::sync::mpsc::Receiver<Vec<u8>>, settle: Duration) {
    while let Ok(Some(_)) = timeout(settle, rx.recv()).await {}
}

/// Find the newest `.jsonl` under `dir`, return (path, len at call time).
fn newest_jsonl(dir: &std::path::Path) -> Option<(PathBuf, u64)> {
    let mut best: Option<(PathBuf, std::time::SystemTime)> = None;
    for entry in std::fs::read_dir(dir).ok()?.filter_map(|e| e.ok()) {
        let path = entry.path();
        if path.extension().is_some_and(|e| e == "jsonl") {
            let modified = entry.metadata().ok()?.modified().ok()?;
            if best.as_ref().is_none_or(|(_, t)| modified > *t) {
                best = Some((path, modified));
            }
        }
    }
    let (path, _) = best?;
    let len = std::fs::metadata(&path).ok()?.len();
    Some((path, len))
}

fn read_from(path: &std::path::Path, offset: u64) -> String {
    let bytes = std::fs::read(path).unwrap_or_default();
    String::from_utf8_lossy(&bytes[(offset as usize).min(bytes.len())..]).to_string()
}

#[tokio::test]
#[ignore = "requires real Claude CLI and credentials"]
async fn capture_writer_jsonl_shapes() {
    let dir = tempfile::tempdir().unwrap();
    std::process::Command::new("git")
        .args(["init", dir.path().to_str().unwrap()])
        .output()
        .unwrap();

    let (mut session, mut rx) = PtySession::spawn_recorded(
        "claude",
        &[
            "--permission-mode".to_string(),
            "bypassPermissions".to_string(),
        ],
        Some(dir.path()),
        &[(
            "CLAUDE_CODE_FORCE_SESSION_PERSISTENCE".to_string(),
            "1".into(),
        )],
        None,
        &unc_runtime::sandbox::Restriction::None,
    )
    .await
    .expect("failed to spawn claude CLI — is it on PATH and authenticated?");

    if let Ok(Some(status)) = session.child.try_wait() {
        panic!("claude exited immediately with status {status:?}");
    }

    // Clear trust / bypass dialogs.
    let (has_trust, _) = drain_until_match(&mut rx, Duration::from_secs(20), |t| {
        t.contains("trust") && t.contains("confirm")
    })
    .await;
    if has_trust {
        // Default selection is "No, exit". Down selects "Yes, I trust this
        // folder", once the dialog has settled: it paints before it reads keys.
        drain_quiet(&mut rx, Duration::from_millis(1000)).await;
        session.write_all(b"\x1b[B").await.unwrap();
        tokio::time::sleep(Duration::from_millis(200)).await;
        session.write_all(b"\r").await.unwrap();
        tokio::time::sleep(Duration::from_millis(400)).await;
    }
    let (has_bypass, _) = drain_until_match(&mut rx, Duration::from_secs(10), |t| {
        t.contains("Bypass") || t.contains("bypass")
    })
    .await;
    if has_bypass {
        session.write_all(b"\x1b[B").await.unwrap();
        tokio::time::sleep(Duration::from_millis(200)).await;
        session.write_all(b"\r").await.unwrap();
        tokio::time::sleep(Duration::from_millis(400)).await;
    }
    if let Ok(Some(status)) = session.child.try_wait() {
        panic!("claude exited during dialog clearing with status {status:?}");
    }
    drain_quiet(&mut rx, Duration::from_millis(3000)).await;

    let project_dir = project_dir_for(dir.path());
    eprintln!("project dir: {project_dir:?}");

    // ============ Capture 2: ESC almost immediately after Enter ============
    // Send a prompt long enough that the model definitely hasn't answered in
    // the gap, then ESC ~150ms later — comfortably before any response, but
    // after the CLI has had time to accept the Enter into its own loop.
    let (_, before_len) = newest_jsonl(&project_dir).unwrap_or((PathBuf::new(), 0));
    let prompt = "Count slowly from 1 to 20, one number per line, waiting between each.";
    session.write_all(prompt.as_bytes()).await.unwrap();
    tokio::time::sleep(Duration::from_millis(150)).await;
    session.write_all(b"\r").await.unwrap();
    tokio::time::sleep(Duration::from_millis(150)).await;
    session.write_all(&[0x1b]).await.unwrap(); // ESC
    eprintln!("→ sent prompt + CR, then ESC ~150ms later");

    // Give the CLI a moment to write/flush and repaint.
    tokio::time::sleep(Duration::from_millis(1500)).await;
    drain_quiet(&mut rx, Duration::from_millis(1000)).await;

    let (jsonl_path, _) = newest_jsonl(&project_dir).expect("no jsonl file found after ESC test");
    let esc_capture = read_from(&jsonl_path, before_len);
    eprintln!("\n=== CAPTURE 2: JSONL written between submit and post-ESC settle ===");
    eprintln!("{esc_capture}");
    eprintln!("=== end capture 2 ===\n");
    std::fs::write(
        PathBuf::from(FIXTURE_DIR).join("capture_esc_immediately_after_submit.jsonl.txt"),
        &esc_capture,
    )
    .unwrap();

    // Settle back to idle before the next capture (best-effort; the ESC
    // cancellation may already have restored the idle prompt).
    drain_quiet(&mut rx, Duration::from_millis(2000)).await;
    // Clear whatever ESC bounced back to the input field so it doesn't bleed
    // into the compact capture below.
    session.write_all(&[0x15]).await.unwrap(); // Ctrl-U: clear line
    tokio::time::sleep(Duration::from_millis(300)).await;
    drain_quiet(&mut rx, Duration::from_millis(1500)).await;

    // Give /compact real content to work with — a plain no-op prompt run to
    // completion produces "Error: No messages to compact" and tells us
    // nothing about the real (model-invoking) compaction path.
    let warm_prompt = "Reply with only the word: pong";
    session.write_all(warm_prompt.as_bytes()).await.unwrap();
    tokio::time::sleep(Duration::from_millis(200)).await;
    session.write_all(b"\r").await.unwrap();
    eprintln!("→ sent warm-up prompt so /compact has content");
    let (_, warm_raw) = drain_until_match(&mut rx, Duration::from_secs(60), |t| {
        t.to_lowercase().contains("pong")
    })
    .await;
    eprintln!("warm-up prompt settled, raw_len={}", warm_raw.len());
    tokio::time::sleep(Duration::from_millis(1000)).await;
    drain_quiet(&mut rx, Duration::from_millis(1500)).await;

    // ============ Capture 1: /compact ============
    let (_, before_compact_len) = newest_jsonl(&project_dir).unwrap_or((PathBuf::new(), 0));
    session.write_all(b"/compact").await.unwrap();
    tokio::time::sleep(Duration::from_millis(200)).await;
    session.write_all(b"\r").await.unwrap();
    eprintln!("→ sent /compact + CR");

    let (_, _raw) = drain_until_match(&mut rx, Duration::from_secs(60), |t| {
        t.to_lowercase().contains("compact")
    })
    .await;
    // Let compaction actually run/settle.
    tokio::time::sleep(Duration::from_millis(1500)).await;
    drain_quiet(&mut rx, Duration::from_millis(2000)).await;

    let (jsonl_path2, _) = newest_jsonl(&project_dir).expect("no jsonl file found after compact");
    let compact_capture = read_from(&jsonl_path2, before_compact_len);
    eprintln!("\n=== CAPTURE 1: JSONL written for /compact ===");
    eprintln!("{compact_capture}");
    eprintln!("=== end capture 1 ===\n");
    std::fs::write(
        PathBuf::from(FIXTURE_DIR).join("capture_compact_submission.jsonl.txt"),
        &compact_capture,
    )
    .unwrap();

    let _ = session.child.start_kill();
    let _ = session.child.wait().await;
}
