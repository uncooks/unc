//! Record real Claude CLI terminal output as test fixtures.
//!
//! Two modes:
//!
//! 1. **Automated** (`record_claude_terminal_output`): Spawns Claude CLI,
//!    navigates dialogs, sends a canned prompt, captures phases to fixture files.
//!    ```
//!    cargo test -p unc --test record_claude_output -- --ignored --nocapture record_claude_terminal_output
//!    ```
//!
//! 2. **Interactive** (`record_claude_interactive`): Spawns Claude CLI, connects
//!    your stdin/stdout so you drive the session. All PTY output is recorded to
//!    `tests/fixtures/claude_interactive.{bin,txt}`. Ctrl-D to stop recording.
//!    ```
//!    cargo test -p unc --test record_claude_output -- --ignored --nocapture record_claude_interactive
//!    ```

use std::path::PathBuf;
use std::time::{Duration, Instant};

use tokio::io::AsyncReadExt;
use tokio::time::timeout;
use unc_runtime::pty::output_parser::strip_ansi_to_string;
use unc_runtime::pty::PtySession;

const FIXTURE_DIR: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures");

/// How long to wait for output to settle before considering a phase "done".
const SETTLE: Duration = Duration::from_millis(3000);

/// Maximum time to wait for any phase.
const PHASE_TIMEOUT: Duration = Duration::from_secs(90);

struct PhaseCapture {
    raw: Vec<u8>,
    started_at: Instant,
}

impl PhaseCapture {
    fn new() -> Self {
        Self {
            raw: Vec::new(),
            started_at: Instant::now(),
        }
    }

    fn push(&mut self, chunk: &[u8]) {
        self.raw.extend_from_slice(chunk);
    }

    fn stripped(&self) -> String {
        strip_ansi_to_string(&self.raw)
    }
}

fn save_fixture(name: &str, raw: &[u8], stripped: &str) {
    let dir = PathBuf::from(FIXTURE_DIR);
    std::fs::create_dir_all(&dir).unwrap();

    let bin_path = dir.join(format!("{name}.bin"));
    let txt_path = dir.join(format!("{name}.txt"));

    std::fs::write(&bin_path, raw).unwrap();
    std::fs::write(&txt_path, stripped).unwrap();

    eprintln!("  saved {bin_path:?} ({} bytes raw)", raw.len());
    eprintln!("  saved {txt_path:?} ({} bytes stripped)", stripped.len());
}

fn print_phase(label: &str, capture: &PhaseCapture) {
    let text = capture.stripped();
    eprintln!(
        "  {label} captured in {:?} ({} bytes raw, {} bytes stripped)",
        capture.started_at.elapsed(),
        capture.raw.len(),
        text.len()
    );
    eprintln!("  --- stripped {label} output ---");
    for line in text.lines() {
        eprintln!("  | {line}");
    }
    eprintln!("  --- end {label} output ---");
}

/// Drain output from rx until no new data arrives for `settle` duration.
async fn drain_until_quiet(
    rx: &mut tokio::sync::mpsc::Receiver<Vec<u8>>,
    capture: &mut PhaseCapture,
    settle: Duration,
) {
    while let Ok(Some(chunk)) = timeout(settle, rx.recv()).await {
        capture.push(&chunk);
    }
}

/// Drain output until `predicate` matches the accumulated stripped text.
/// Returns true if matched, false on timeout.
async fn drain_until_match(
    rx: &mut tokio::sync::mpsc::Receiver<Vec<u8>>,
    capture: &mut PhaseCapture,
    deadline: Duration,
    predicate: impl Fn(&str) -> bool,
) -> bool {
    let start = Instant::now();
    loop {
        let remaining = deadline.saturating_sub(start.elapsed());
        if remaining.is_zero() {
            return false;
        }
        match timeout(remaining, rx.recv()).await {
            Ok(Some(chunk)) => {
                capture.push(&chunk);
                if predicate(&capture.stripped()) {
                    return true;
                }
            }
            Ok(None) | Err(_) => return false,
        }
    }
}

/// Wait for a dialog to fully render, then save it as a fixture.
async fn wait_for_dialog(
    rx: &mut tokio::sync::mpsc::Receiver<Vec<u8>>,
    label: &str,
    fixture_name: &str,
    detect: impl Fn(&str) -> bool,
) -> (PhaseCapture, bool) {
    eprintln!("\n  Waiting for {label}...");
    let mut capture = PhaseCapture::new();
    let detected = drain_until_match(rx, &mut capture, PHASE_TIMEOUT, &detect).await;

    // Let the rest of the dialog render
    tokio::time::sleep(Duration::from_millis(500)).await;
    drain_until_quiet(rx, &mut capture, Duration::from_millis(1000)).await;

    print_phase(label, &capture);
    save_fixture(fixture_name, &capture.raw, &capture.stripped());
    (capture, detected)
}

#[tokio::test]
#[ignore = "requires real Claude CLI and credentials"]
async fn record_claude_terminal_output() {
    eprintln!("\n=== Recording Claude CLI terminal output ===\n");

    // Use a real git repo as the working directory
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
        &[],
        None,
        &unc_runtime::sandbox::Restriction::None,
    )
    .await
    .expect("failed to spawn claude CLI — is it on PATH and authenticated?");

    let mut all_raw = Vec::<u8>::new();

    // Phase 1: Workspace trust dialog
    let (trust_cap, has_trust) = wait_for_dialog(
        &mut rx,
        "workspace trust dialog",
        "claude_trust_dialog",
        |text| text.contains("trust") && text.contains("confirm"),
    )
    .await;
    all_raw.extend_from_slice(&trust_cap.raw);

    if has_trust {
        // Default selection is "No, exit". Down selects "Yes, I trust this folder".
        eprintln!("  → Pressing Down + Enter to confirm trust...");
        session.write_all(b"\x1b[B").await.unwrap();
        tokio::time::sleep(Duration::from_millis(200)).await;
        session.write_all(b"\r").await.unwrap();
        tokio::time::sleep(Duration::from_millis(300)).await;
    }

    // Phase 2: Bypass permissions dialog
    let (bypass_cap, has_bypass) = wait_for_dialog(
        &mut rx,
        "bypass permissions dialog",
        "claude_bypass_dialog",
        |text| text.contains("Bypass") || text.contains("bypass") || text.contains("accept"),
    )
    .await;
    all_raw.extend_from_slice(&bypass_cap.raw);

    if has_bypass {
        // Default is "No, exit" (option 1). Need Down arrow to select "Yes, I accept" (option 2).
        eprintln!("  → Pressing Down + Enter to accept bypass permissions...");
        // Down arrow escape sequence
        session.write_all(b"\x1b[B").await.unwrap();
        tokio::time::sleep(Duration::from_millis(200)).await;
        session.write_all(b"\r").await.unwrap();
        tokio::time::sleep(Duration::from_millis(300)).await;
    }

    // Phase 3: Capture startup → idle (the actual REPL prompt)
    eprintln!("\nPhase 3: Capturing startup → idle REPL...");
    let mut startup = PhaseCapture::new();
    let _ = timeout(PHASE_TIMEOUT, async {
        drain_until_quiet(&mut rx, &mut startup, SETTLE).await;
    })
    .await;
    all_raw.extend_from_slice(&startup.raw);

    print_phase("startup", &startup);
    save_fixture("claude_startup", &startup.raw, &startup.stripped());

    // Phase 4: Send a simple prompt, capture working → idle
    // Claude Code TUI uses \r (CR) for Enter, not \n (LF).
    eprintln!("\nPhase 4: Sending prompt and capturing working → idle...");
    let prompt = "Reply with only the word: pong";
    session.write_all(prompt.as_bytes()).await.unwrap();
    tokio::time::sleep(Duration::from_millis(200)).await;
    session.write_all(b"\r").await.unwrap();
    eprintln!("  sent: {prompt:?} + CR");

    let mut working = PhaseCapture::new();
    let _ = timeout(PHASE_TIMEOUT, async {
        drain_until_quiet(&mut rx, &mut working, SETTLE).await;
    })
    .await;
    all_raw.extend_from_slice(&working.raw);

    print_phase("working", &working);
    save_fixture("claude_working", &working.raw, &working.stripped());

    // Phase 5: Send /exit, capture shutdown
    eprintln!("\nPhase 5: Sending /exit and capturing shutdown...");
    session.write_all(b"/exit").await.unwrap();
    tokio::time::sleep(Duration::from_millis(200)).await;
    session.write_all(b"\r").await.unwrap();

    let mut shutdown = PhaseCapture::new();
    let _ = timeout(Duration::from_secs(15), async {
        drain_until_quiet(&mut rx, &mut shutdown, SETTLE).await;
    })
    .await;
    all_raw.extend_from_slice(&shutdown.raw);

    print_phase("shutdown", &shutdown);
    save_fixture("claude_shutdown", &shutdown.raw, &shutdown.stripped());

    // Clean up
    let _ = session.child.start_kill();
    let _ = session.child.wait().await;

    // Save combined full session
    let full_text = strip_ansi_to_string(&all_raw);
    save_fixture("claude_full_session", &all_raw, &full_text);

    eprintln!("\n=== Done. Fixtures saved to {FIXTURE_DIR} ===");
    eprintln!("Fixture files:");
    eprintln!("  claude_trust_dialog.{{bin,txt}}  — workspace trust prompt");
    eprintln!("  claude_bypass_dialog.{{bin,txt}} — bypass permissions prompt");
    eprintln!("  claude_startup.{{bin,txt}}       — post-dialogs → idle REPL");
    eprintln!("  claude_working.{{bin,txt}}       — prompt → working → idle");
    eprintln!("  claude_shutdown.{{bin,txt}}      — /exit → process exit");
    eprintln!("  claude_full_session.{{bin,txt}}  — entire session combined");
}

/// Interactive recording: spawns Claude CLI in a PTY, pipes your terminal
/// through it, and records all PTY output. Use it like a normal Claude session.
/// Ctrl-D (EOF on stdin) stops recording and saves fixtures.
///
/// Run with:
///   cargo test -p unc --test record_claude_output -- --ignored --nocapture record_claude_interactive
#[tokio::test]
#[ignore = "interactive — requires real Claude CLI, credentials, and a terminal"]
async fn record_claude_interactive() {
    eprintln!("\n=== Interactive Claude CLI recording ===");
    eprintln!("You are now driving a real Claude session.");
    eprintln!("All PTY output is being recorded.");
    eprintln!("Press Ctrl-D to stop recording and save.\n");

    let dir = tempfile::tempdir().unwrap();
    // let dir = std::env::current_dir().unwrap();

    let (mut session, mut rx) = PtySession::spawn_recorded(
        "claude",
        &[],
        Some(dir.path()),
        &[],
        None,
        &unc_runtime::sandbox::Restriction::None,
    )
    .await
    .expect("failed to spawn claude CLI — is it on PATH and authenticated?");

    use std::io::Write;

    let snapshot_dir = PathBuf::from(FIXTURE_DIR).join("interactive_ask");
    // Clean previous run
    let _ = std::fs::remove_dir_all(&snapshot_dir);
    std::fs::create_dir_all(&snapshot_dir).unwrap();

    let mut all_raw = Vec::<u8>::new();
    let mut snapshot_seq: u32 = 0;
    let mut last_snapshot_hash: u64 = 0;

    let mut stdin = tokio::io::stdin();
    let mut stdin_buf = [0u8; 1024];
    let mut snapshot_tick = tokio::time::interval(Duration::from_secs(1));
    let mut last_snapshot_len: usize = 0;

    let _raw_guard = RawModeGuard::enter();

    loop {
        tokio::select! {
            chunk = rx.recv() => {
                match chunk {
                    Some(bytes) => {
                        all_raw.extend_from_slice(&bytes);
                        let _ = std::io::stdout().write_all(&bytes);
                        let _ = std::io::stdout().flush();
                    }
                    None => {
                        eprintln!("\n[PTY closed]");
                        break;
                    }
                }
            }
            n = stdin.read(&mut stdin_buf) => {
                match n {
                    Ok(0) => {
                        eprintln!("\n[EOF on stdin — stopping recording]");
                        break;
                    }
                    Ok(n) => {
                        let _ = session.write_all(&stdin_buf[..n]).await;
                    }
                    Err(_) => break,
                }
            }
            // Save a snapshot each second, but only if output changed
            _ = snapshot_tick.tick() => {
                if all_raw.len() > last_snapshot_len {
                    let chunk = &all_raw[last_snapshot_len..];
                    let hash = {
                        use std::hash::{Hash, Hasher};
                        let mut h = std::collections::hash_map::DefaultHasher::new();
                        chunk.hash(&mut h);
                        h.finish()
                    };
                    if hash != last_snapshot_hash {
                        let name = format!("{snapshot_seq:04}");
                        std::fs::write(
                            snapshot_dir.join(format!("{name}.bin")),
                            chunk,
                        ).unwrap();
                        std::fs::write(
                            snapshot_dir.join(format!("{name}.txt")),
                            strip_ansi_to_string(chunk),
                        ).unwrap();
                        last_snapshot_hash = hash;
                        snapshot_seq += 1;
                    }
                    last_snapshot_len = all_raw.len();
                }
            }
            exit = session.child.wait() => {
                let code = exit.ok().and_then(|s| s.code());
                eprintln!("\n[Claude exited with code {code:?}]");
                break;
            }
        }
    }

    drop(_raw_guard);

    // Final snapshot
    if all_raw.len() > last_snapshot_len {
        let chunk = &all_raw[last_snapshot_len..];
        let name = format!("{snapshot_seq:04}");
        std::fs::write(snapshot_dir.join(format!("{name}.bin")), chunk).unwrap();
        std::fs::write(
            snapshot_dir.join(format!("{name}.txt")),
            strip_ansi_to_string(chunk),
        )
        .unwrap();
        snapshot_seq += 1;
    }

    // Combined session
    let stripped = strip_ansi_to_string(&all_raw);
    save_fixture("claude_interactive", &all_raw, &stripped);

    eprintln!("\n=== Recording saved ===");
    eprintln!(
        "  claude_interactive.{{bin,txt}} — {} bytes raw",
        all_raw.len()
    );
    eprintln!(
        "  interactive_ask/0000..{:04} — {snapshot_seq} snapshots (deduped)",
        snapshot_seq.saturating_sub(1)
    );
}

/// Live smoke test for the multi-select AskUserQuestion driving contract.
///
/// Forces a 2-question dialog whose first question is multi-select, then drives
/// it the way the runtime does — toggle options by digit, `Tab` to advance the
/// multi-select question (Tab switches question tabs in the Claude Code TUI),
/// pick the single-select answer, then submit from the Review screen — and
/// asserts the dialog actually submits ("User answered …"). This is the
/// empirical guard for the contract the supervisor relies on; it needs a real
/// authenticated Claude CLI so it stays `#[ignore]`d.
///
/// Run with:
///   cargo test -p unc --test record_claude_output -- --ignored --nocapture drive_multiselect_ask_submits
#[tokio::test]
#[ignore = "requires real Claude CLI and credentials"]
async fn drive_multiselect_ask_submits() {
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
        &[],
        None,
        &unc_runtime::sandbox::Restriction::None,
    )
    .await
    .expect("failed to spawn claude CLI — is it on PATH and authenticated?");

    // Clear trust / bypass dialogs. Use drain_until_match (NOT wait_for_dialog)
    // so this test never writes into the checked-in fixtures directory.
    let mut warmup = PhaseCapture::new();
    if drain_until_match(&mut rx, &mut warmup, Duration::from_secs(20), |t| {
        t.contains("trust") && t.contains("confirm")
    })
    .await
    {
        // Default selection is "No, exit". Down selects "Yes, I trust this
        // folder", once the dialog has settled: it paints before it reads keys.
        drain_until_quiet(&mut rx, &mut warmup, Duration::from_millis(1000)).await;
        session.write_all(b"\x1b[B").await.unwrap();
        tokio::time::sleep(Duration::from_millis(200)).await;
        session.write_all(b"\r").await.unwrap();
        tokio::time::sleep(Duration::from_millis(400)).await;
    }
    if drain_until_match(&mut rx, &mut warmup, Duration::from_secs(10), |t| {
        t.contains("Bypass") || t.contains("bypass")
    })
    .await
    {
        session.write_all(b"\x1b[B").await.unwrap();
        tokio::time::sleep(Duration::from_millis(200)).await;
        session.write_all(b"\r").await.unwrap();
        tokio::time::sleep(Duration::from_millis(400)).await;
    }

    // Settle to the REPL.
    drain_until_quiet(&mut rx, &mut warmup, SETTLE).await;

    // Force the dialog.
    let prompt = "Call the AskUserQuestion tool right now. No other tool, no text first. \
        Q1: header \"Fruit\", question \"Pick fruits\", multiSelect true, options Apple, Banana, Cherry. \
        Q2: header \"Color\", question \"Pick a color\", multiSelect false, options Red, Blue.";
    session.write_all(prompt.as_bytes()).await.unwrap();
    tokio::time::sleep(Duration::from_millis(300)).await;
    session.write_all(b"\r").await.unwrap();

    // The Claude TUI positions glyphs with cursor-move escapes, so ANSI-stripped
    // text has the inter-word spaces collapsed (e.g. `Tab/Arrowkeystonavigate`).
    // Match on whitespace-free, lowercased text so the assertions are robust.
    fn squash(t: &str) -> String {
        t.chars()
            .filter(|c| !c.is_whitespace())
            .flat_map(|c| c.to_lowercase())
            .collect()
    }

    let mut cap = PhaseCapture::new();
    let got = drain_until_match(&mut rx, &mut cap, PHASE_TIMEOUT, |t| {
        squash(t).contains("tab/arrowkeystonavigate")
    })
    .await;
    if !got {
        eprintln!("--- screen when dialog wait timed out ---");
        for line in cap.stripped().lines() {
            let t = line.trim_end();
            if !t.is_empty() {
                eprintln!("| {t}");
            }
        }
    }
    assert!(got, "multi-select dialog never rendered");
    drain_until_quiet(&mut rx, &mut cap, Duration::from_millis(800)).await;

    // Drive the dialog, waiting for each expected screen before the next key
    // (mirrors the supervisor's poll-based driving; fixed delays race the TUI
    // re-render). Toggle options 1 and 2 on the multi-select question…
    for key in ["1", "2"] {
        session.write_all(key.as_bytes()).await.unwrap();
        tokio::time::sleep(Duration::from_millis(250)).await;
        drain_until_quiet(&mut rx, &mut cap, Duration::from_millis(400)).await;
    }
    // …Tab to the next question tab, and wait until the single-select question
    // ("Pick a color") is actually active before answering it.
    session.write_all(b"\t").await.unwrap();
    let at_q2 = drain_until_match(&mut rx, &mut cap, Duration::from_secs(8), |t| {
        squash(t).contains("pickacolor")
    })
    .await;
    assert!(at_q2, "Tab did not advance to the single-select question");
    drain_until_quiet(&mut rx, &mut cap, Duration::from_millis(400)).await;
    // Answer the single-select question, then wait for the Review/Submit screen.
    session.write_all(b"1").await.unwrap();
    let at_submit = drain_until_match(&mut rx, &mut cap, Duration::from_secs(8), |t| {
        squash(t).contains("submitanswers")
    })
    .await;
    assert!(at_submit, "never reached the Review/Submit screen");
    session.write_all(b"1").await.unwrap();

    let submitted = drain_until_match(&mut rx, &mut cap, Duration::from_secs(20), |t| {
        squash(t).contains("useransweredclaude") || squash(t).contains("useranswered")
    })
    .await;
    let _ = session.child.start_kill();
    assert!(
        submitted,
        "dialog did not submit — final screen:\n{}",
        cap.stripped()
    );
}

/// RAII guard that puts the terminal into raw mode and restores on drop.
struct RawModeGuard {
    original: nix::libc::termios,
}

impl RawModeGuard {
    fn enter() -> Self {
        unsafe {
            let mut original: nix::libc::termios = std::mem::zeroed();
            nix::libc::tcgetattr(nix::libc::STDIN_FILENO, &mut original);
            let mut raw = original;
            nix::libc::cfmakeraw(&mut raw);
            nix::libc::tcsetattr(nix::libc::STDIN_FILENO, nix::libc::TCSANOW, &raw);
            Self { original }
        }
    }
}

impl Drop for RawModeGuard {
    fn drop(&mut self) {
        unsafe {
            nix::libc::tcsetattr(nix::libc::STDIN_FILENO, nix::libc::TCSANOW, &self.original);
        }
    }
}
