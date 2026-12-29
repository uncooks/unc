//! Transport tests use the production Claude formatter, parser, and supervisor.
//! The ignored test also checks the real CLI's buffering and JSONL payload,
//! which the CLI stores either raw or inside a `<pasted_content id="…">`
//! wrapper depending on its version; `recorded_user_text` normalizes both to
//! the bytes that were submitted.
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime};

use tokio::sync::{mpsc, watch};
use unc_runtime::adapter::claude_jsonl::unwrap_pasted_content;
use unc_runtime::adapter::{Adapter, ClaudeAdapter, ComposerState};
use unc_runtime::detector::StateDetector;
use unc_runtime::engine::agent_supervisor::{run_supervisor, SupervisorMsg};
use unc_runtime::engine::RuntimeEngine;
use unc_runtime::pty::PtySession;
use unc_runtime::types::{AgentId, AgentRecord, AgentState, Signal};

struct KillOnDrop(Option<u32>);
impl Drop for KillOnDrop {
    fn drop(&mut self) {
        if let Some(pid) = self.0 {
            let _ = nix::sys::signal::kill(
                nix::unistd::Pid::from_raw(pid as i32),
                nix::sys::signal::Signal::SIGKILL,
            );
        }
    }
}

fn payload(multiline: bool) -> String {
    let sep = if multiline { "\n" } else { " " };
    format!(
        "Do not use tools. This is inert transport test data. Reply only OK.{sep}{}{sep}END_OF_PASTE_776",
        (0..16).map(|i| format!("row{i:02}: {} café 日本語", "abcdefghij ".repeat(14))).collect::<Vec<_>>().join(sep)
    )
}

async fn observe(
    rx: &mut mpsc::Receiver<Vec<u8>>,
    detector: &mut StateDetector,
    duration: Duration,
    must_be_empty: bool,
) {
    let end = tokio::time::Instant::now() + duration;
    while let Ok(Some(bytes)) = tokio::time::timeout_at(end, rx.recv()).await {
        detector.on_bytes(&bytes);
        if must_be_empty {
            assert_eq!(
                detector.composer_state(),
                ComposerState::Empty,
                "an incomplete framed paste must not expose eligible text: {}",
                detector.screen_contents()
            );
        }
    }
}

async fn wait_empty(
    session: &mut PtySession,
    rx: &mut mpsc::Receiver<Vec<u8>>,
    detector: &mut StateDetector,
    trust_test_dir: bool,
) {
    let deadline = Instant::now() + Duration::from_secs(20);
    let mut last_trust_key = Instant::now();
    loop {
        observe(rx, detector, Duration::from_millis(100), false).await;
        if detector.composer_state() == ComposerState::Empty {
            return;
        }
        // Only authorize the fresh test directory. Observe the selection
        // change before Enter; startup can paint before accepting keystrokes.
        if trust_test_dir && last_trust_key.elapsed() >= Duration::from_millis(500) {
            let screen = detector.screen_contents();
            if screen.contains("❯ No, exit") {
                session.write_all(b"\x1b[B").await.unwrap();
                last_trust_key = Instant::now();
            } else if screen.contains("❯ Yes, I trust this folder") {
                session.write_all(b"\r").await.unwrap();
                last_trust_key = Instant::now();
            }
        }
        assert!(
            Instant::now() < deadline,
            "no empty composer: {}",
            detector.screen_contents()
        );
    }
}

/// Fragment the opening marker, byte 2048 of the payload, a UTF-8 character,
/// and the closing marker. Hold the closing marker back for a full second.
/// Escape-sequence bytes are contiguous in time, as in a real terminal write.
async fn fragmented_preflight(
    session: &mut PtySession,
    rx: &mut mpsc::Receiver<Vec<u8>>,
    detector: &mut StateDetector,
    text: &str,
) {
    let framed = ClaudeAdapter.format_unsubmitted_input(text);
    let unicode = framed.find('é').unwrap() + 1;
    let mut cuts = vec![
        1,
        5,
        6,
        6 + 2048,
        unicode,
        framed.len() - 6,
        framed.len() - 1,
    ];
    cuts.sort_unstable();
    cuts.dedup();
    let mut at = 0;
    for cut in cuts {
        session
            .write_all(&framed.as_bytes()[at..cut])
            .await
            .unwrap();
        if cut >= 6 && cut <= framed.len() - 6 {
            observe(rx, detector, Duration::from_millis(100), true).await;
            assert_eq!(detector.composer_state(), ComposerState::Empty);
        }
        if cut == framed.len() - 6 {
            observe(rx, detector, Duration::from_secs(1), true).await;
        }
        at = cut;
    }
    session.write_all(&framed.as_bytes()[at..]).await.unwrap();
    observe(rx, detector, Duration::from_millis(600), false).await;
    let ComposerState::Text(paste, _) = detector.composer_state() else {
        panic!("completed paste missing: {}", detector.screen_contents());
    };
    assert!(
        paste.starts_with("[Pasted text #") && paste.ends_with(']'),
        "{paste}"
    );
}

/// Every main-session user payload in the file, as submitted. A Claude Code
/// version that stores a pasted prompt wrapped in `<pasted_content id="…">`
/// tags is normalized through the production helper, so the comparisons below
/// hold under either storage shape while still proving the fragmented write
/// arrived byte for byte.
fn recorded_user_text(path: &Path) -> Vec<String> {
    std::fs::read_to_string(path)
        .unwrap_or_default()
        .lines()
        .filter_map(|line| {
            let v: serde_json::Value = serde_json::from_str(line).ok()?;
            if v["type"] != "user" {
                return None;
            }
            let c = &v["message"]["content"];
            let text = if let Some(text) = c.as_str() {
                text.to_owned()
            } else {
                c.as_array()?
                    .iter()
                    .filter_map(|b| b["text"].as_str())
                    .collect::<Vec<_>>()
                    .join("")
            };
            Some(unwrap_pasted_content(&text).to_owned())
        })
        .collect()
}

async fn exercise(real: bool, multiline: bool) {
    let dir = tempfile::tempdir().unwrap();
    let text = payload(multiline);
    let sid = uuid::Uuid::new_v4().to_string();
    let mut jsonl = unc_runtime::adapter::claude_jsonl::jsonl_path_for(dir.path(), &sid);
    let (program, mut args) = if real {
        (
            "claude",
            vec![
                "--model".into(),
                "haiku".into(),
                "--permission-mode".into(),
                "bypassPermissions".into(),
                "--strict-mcp-config".into(),
                "--mcp-config".into(),
                "{\"mcpServers\":{}}".into(),
                "--session-id".into(),
                sid,
                "--tools".into(),
                "".into(),
                "--system-prompt".into(),
                "Reply only OK. Never use tools.".into(),
            ],
        )
    } else {
        (
            "/bin/bash",
            vec![Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("tests/support/paste_cli.sh")
                .display()
                .to_string()],
        )
    };
    let (mut session, mut output) = PtySession::spawn_recorded(
        program,
        &args,
        Some(dir.path()),
        &[],
        None,
        &unc_runtime::sandbox::Restriction::None,
    )
    .await
    .unwrap();
    let mut cleanup = KillOnDrop(session.child.id());
    let mut detector = StateDetector::new(ClaudeAdapter.screen_parser(), Duration::ZERO);
    wait_empty(&mut session, &mut output, &mut detector, real).await;
    fragmented_preflight(&mut session, &mut output, &mut detector, &text).await;
    assert!(
        recorded_user_text(&jsonl).is_empty(),
        "preflight must not submit"
    );
    assert!(!dir.path().join("enters").exists());

    // Verify the fragmented payload itself, not just its placeholder. Each
    // phase has its own process/session so both deliveries must occur once.
    session.write_all(b"\r").await.unwrap();
    let deadline = Instant::now() + Duration::from_secs(15);
    loop {
        observe(
            &mut output,
            &mut detector,
            Duration::from_millis(100),
            false,
        )
        .await;
        let received = if real {
            recorded_user_text(&jsonl) == vec![text.clone()]
        } else {
            std::fs::read(dir.path().join("accepted.bin"))
                .ok()
                .as_deref()
                == Some(text.as_bytes())
        };
        if received {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "fragmented payload was not recorded intact"
        );
    }
    observe(&mut output, &mut detector, Duration::from_secs(1), false).await;
    session.child.kill().await.unwrap();
    cleanup.0 = None;
    if real {
        assert_eq!(recorded_user_text(&jsonl), vec![text.clone()]);
        let sid = uuid::Uuid::new_v4().to_string();
        jsonl = unc_runtime::adapter::claude_jsonl::jsonl_path_for(dir.path(), &sid);
        let at = args.iter().position(|s| s == "--session-id").unwrap() + 1;
        args[at] = sid;
    } else {
        assert_eq!(std::fs::read(dir.path().join("enters")).unwrap(), b"1");
        std::fs::remove_file(dir.path().join("accepted.bin")).unwrap();
        std::fs::remove_file(dir.path().join("enters")).unwrap();
    }
    (session, output) = PtySession::spawn_recorded(
        program,
        &args,
        Some(dir.path()),
        &[],
        None,
        &unc_runtime::sandbox::Restriction::None,
    )
    .await
    .unwrap();
    cleanup.0 = session.child.id();
    detector = StateDetector::new(ClaudeAdapter.screen_parser(), Duration::ZERO);
    wait_empty(&mut session, &mut output, &mut detector, real).await;

    // Seed the supervisor detector with the empty screen and forward new bytes.
    let (forward_tx, forward_rx) = mpsc::channel(256);
    forward_tx
        .send(detector.screen_state_snapshot())
        .await
        .unwrap();
    let forwarder = tokio::spawn(async move {
        while let Some(bytes) = output.recv().await {
            if forward_tx.send(bytes).await.is_err() {
                break;
            }
        }
    });
    let engine = RuntimeEngine::new();
    let mut signals = engine.subscribe_signals();
    let (cmd, commands) = mpsc::unbounded_channel();
    let id = AgentId::new("paste-delivery");
    let record = AgentRecord {
        id: id.clone(),
        execution_generation: None,
        spawn_incarnation_id: None,
        turn_epoch: None,
        last_turn_epoch: 0,
        pending_delivery_ids: vec![],
        delivery_dispositions: vec![],
        adapter: "claude".into(),
        state: AgentState::Starting,
        pid: session.child.id(),
        worktree_name: None,
        worktree_path: None,
        last_activity: SystemTime::now(),
    };
    let (status_tx, status) = watch::channel(record);
    let proxy = unc_runtime::mcp_proxy::McpProxyClaim::capture(
        Arc::new(tokio::sync::RwLock::new(std::collections::HashMap::new())),
        id.clone(),
    )
    .await;
    let task = tokio::spawn(run_supervisor(
        id,
        None,
        None,
        Arc::new(ClaudeAdapter),
        session,
        forward_rx,
        commands,
        engine.signal_sender(),
        status_tx,
        Duration::from_secs(60),
        unc_runtime::engine::agent_supervisor::StallPolicy::default(),
        None,
        false,
        None,
        None,
        None,
        dir.path().to_path_buf(),
        None,
        None,
        proxy,
        unc_runtime::docker::DockerClaim::none(),
        tokio::sync::mpsc::unbounded_channel().1,
        std::sync::Arc::new(unc_runtime::engine::agent_supervisor::LiveSessionFacts::default()),
    ));
    cmd.send(SupervisorMsg::Input {
        text: text.clone(),
        triggering_event_id: Some("paste-event".into()),
        delivery_attempt_id: Some("paste-attempt".into()),
    })
    .unwrap();
    let mut receipts = 0;
    let mut correlated = 0;
    let mut failure = None;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(if real { 35 } else { 8 });
    let mut settled_at = None;
    while tokio::time::Instant::now() < deadline {
        if let Ok(Ok(signal)) =
            tokio::time::timeout(Duration::from_millis(100), signals.recv()).await
        {
            match signal {
                Signal::InputSent {
                    text: actual,
                    triggering_event_id,
                    ..
                } => {
                    assert_eq!(actual, text);
                    assert_eq!(triggering_event_id.as_deref(), Some("paste-event"));
                    receipts += 1;
                }
                Signal::AgentStateChanged {
                    started_delivery_id: Some(delivery),
                    ..
                } => {
                    assert_eq!(delivery, "paste-attempt");
                    correlated += 1;
                }
                Signal::AgentStateChanged {
                    new_state: AgentState::Errored(error),
                    ..
                } => {
                    failure = Some(format!("{error:?}"));
                    break;
                }
                _ => {}
            }
        }
        let accepted = if real {
            recorded_user_text(&jsonl) == vec![text.clone()] && correlated > 0
        } else {
            std::fs::read(dir.path().join("accepted.bin"))
                .ok()
                .as_deref()
                == Some(text.as_bytes())
        };
        // The fake CLI writes no transcript, so no turn ever takes its
        // submission in and the receipt stays owed.
        if accepted && (receipts > 0 || !real) {
            let at = settled_at.get_or_insert_with(Instant::now);
            if at.elapsed() > Duration::from_secs(2) {
                break;
            }
        }
    }
    let pending = status.borrow().pending_delivery_ids.clone();
    cmd.send(SupervisorMsg::Stop { reason: None }).unwrap();
    tokio::time::timeout(Duration::from_secs(8), task)
        .await
        .expect("supervisor did not stop")
        .expect("supervisor panicked");
    cleanup.0 = None;
    forwarder.abort();
    assert!(failure.is_none(), "delivery failed: {failure:?}");
    assert_eq!(
        receipts,
        usize::from(real),
        "one receipt for the complete payload, at transcript intake"
    );
    if real {
        assert_eq!(
            recorded_user_text(&jsonl),
            vec![text],
            "JSONL must contain the complete message exactly once"
        );
        assert_eq!(correlated, 1);
        assert!(pending.is_empty());
    } else {
        assert_eq!(
            std::fs::read(dir.path().join("accepted.bin")).unwrap(),
            text.as_bytes()
        );
        assert_eq!(std::fs::read(dir.path().join("enters")).unwrap(), b"1");
        assert_eq!(pending, vec!["paste-attempt"]);
    }
}

#[tokio::test]
async fn fragmented_paste_and_tagged_delivery() {
    exercise(false, true).await;
    exercise(false, false).await;
}

#[tokio::test]
#[ignore = "requires real Claude CLI, credentials, and network"]
async fn real_claude_fragmented_paste_and_exact_jsonl_delivery() {
    exercise(true, true).await;
    exercise(true, false).await;
}

#[test]
fn recorded_late_placeholder_is_recognized() {
    let dir = std::env::var_os("LATE_COMPOSER_RECORDING_DIR")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| {
            Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/claude_late_composer")
        });
    let mut detector = {
        let mut detector = StateDetector::new(ClaudeAdapter.screen_parser(), Duration::ZERO);
        detector.resize(50, 250);
        detector
    };
    for i in 0..11 {
        detector.on_bytes(&std::fs::read(dir.join(format!("{i:04}.bin"))).unwrap());
        if (6..10).contains(&i) {
            assert_eq!(
                detector.composer_state(),
                ComposerState::Empty,
                "record {}",
                i + 1
            );
        }
    }
    let ComposerState::Text(text, _) = detector.composer_state() else {
        panic!("late placeholder absent: {}", detector.screen_contents());
    };
    assert_eq!(text, "[Pasted text #1]");
}

/// Replay the incident's ~12-second empty-to-placeholder delay with a peer
/// that records framed bytes and emits provider consumption only on Enter.
#[tokio::test]
async fn late_recorded_paste_consumes_once_and_releases_follower() {
    let dir = tempfile::tempdir().unwrap();
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/claude_late_composer");
    let sid = uuid::Uuid::new_v4().to_string();
    let jsonl = unc_runtime::adapter::claude_jsonl::jsonl_path_for(dir.path(), &sid);
    std::fs::create_dir_all(jsonl.parent().unwrap()).unwrap();
    std::fs::write(&jsonl, "").unwrap();
    let (session, output) = PtySession::spawn_recorded(
        "python3",
        &[
            fixture.join("peer.py").display().to_string(),
            fixture.display().to_string(),
            jsonl.display().to_string(),
        ],
        Some(dir.path()),
        &[],
        None,
        &unc_runtime::sandbox::Restriction::None,
    )
    .await
    .unwrap();
    let mut cleanup = KillOnDrop(session.child.id());
    let engine = RuntimeEngine::new();
    let mut signals = engine.subscribe_signals();
    let (cmd, commands) = mpsc::unbounded_channel();
    let id = AgentId::new("late-recorded-paste");
    let (status_tx, status) = watch::channel(AgentRecord {
        id: id.clone(),
        execution_generation: None,
        spawn_incarnation_id: None,
        turn_epoch: None,
        last_turn_epoch: 0,
        pending_delivery_ids: vec![],
        delivery_dispositions: vec![],
        adapter: "claude".into(),
        state: AgentState::Starting,
        pid: session.child.id(),
        worktree_name: None,
        worktree_path: None,
        last_activity: SystemTime::now(),
    });
    let proxy = unc_runtime::mcp_proxy::McpProxyClaim::capture(
        Arc::new(tokio::sync::RwLock::new(std::collections::HashMap::new())),
        id.clone(),
    )
    .await;
    let task = tokio::spawn(run_supervisor(
        id,
        None,
        None,
        Arc::new(ClaudeAdapter),
        session,
        output,
        commands,
        engine.signal_sender(),
        status_tx,
        Duration::from_secs(1),
        unc_runtime::engine::agent_supervisor::StallPolicy::default(),
        None,
        false,
        None,
        None,
        None,
        dir.path().to_path_buf(),
        Some(sid),
        None,
        proxy,
        unc_runtime::docker::DockerClaim::none(),
        mpsc::unbounded_channel().1,
        std::sync::Arc::new(unc_runtime::engine::agent_supervisor::LiveSessionFacts::default()),
    ));
    let text = format!("{} END", "x".repeat(1765));
    let follower = format!("{} END", "f".repeat(600));
    for (i, text) in [&text, &follower].into_iter().enumerate() {
        cmd.send(SupervisorMsg::Input {
            text: text.clone(),
            triggering_event_id: Some(format!("late-event-{i}")),
            delivery_attempt_id: Some(format!("late-attempt-{i}")),
        })
        .unwrap();
    }
    // Gate the placeholder until the short confirmation attempt has completed.
    tokio::time::timeout(Duration::from_secs(15), async {
        while !dir.path().join("written-1.bin").exists() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        let (reply, done) = tokio::sync::oneshot::channel();
        cmd.send(SupervisorMsg::ObserveTick { reply }).unwrap();
        done.await.unwrap();
    })
    .await
    .unwrap();
    assert_eq!(
        std::fs::read(dir.path().join("written-1.bin")).unwrap(),
        text.as_bytes()
    );
    assert!(!dir.path().join("enters").exists());
    std::fs::write(dir.path().join("release"), b"release").unwrap();
    let mut receipts = [0; 2];
    let mut starts = [0; 2];
    let result = tokio::time::timeout(Duration::from_secs(25), async {
        loop {
            match signals.recv().await.unwrap() {
                Signal::InputSent {
                    text: actual,
                    triggering_event_id,
                    ..
                } => {
                    let i = if actual == text {
                        0
                    } else {
                        assert_eq!(actual, follower);
                        1
                    };
                    assert_eq!(triggering_event_id, Some(format!("late-event-{i}")));
                    receipts[i] += 1;
                }
                Signal::AgentStateChanged {
                    started_delivery_id: Some(id),
                    new_state,
                    ..
                } => {
                    assert!(matches!(new_state, AgentState::Working(_)));
                    let i = if id == "late-attempt-0" {
                        0
                    } else {
                        assert_eq!(id, "late-attempt-1");
                        1
                    };
                    starts[i] += 1;
                }
                Signal::AgentStateChanged {
                    new_state: AgentState::Errored(e),
                    ..
                } => panic!("premature failure: {e:?}"),
                Signal::InputDeliveryDropped { .. } => panic!("queued delivery dropped"),
                Signal::AgentInactivityObserved { .. } => {
                    panic!("active confirmation must not emit a stale heartbeat")
                }
                _ => {}
            }
            if receipts == [1, 1] && starts == [1, 1] {
                break;
            }
        }
    })
    .await;
    cmd.send(SupervisorMsg::Stop { reason: None }).unwrap();
    tokio::time::timeout(Duration::from_secs(8), task)
        .await
        .unwrap()
        .unwrap();
    cleanup.0 = None;
    result.expect("late paste or follower never consumed");
    assert_eq!(
        std::fs::read(dir.path().join("accepted-1.bin")).unwrap(),
        text.as_bytes()
    );
    assert_eq!(
        std::fs::read(dir.path().join("accepted-2.bin")).unwrap(),
        follower.as_bytes()
    );
    assert!(!dir.path().join("accepted-3.bin").exists());
    assert_eq!(recorded_user_text(&jsonl), vec![text, follower]);
    assert!(status.borrow().pending_delivery_ids.is_empty());
    while let Ok(signal) = signals.try_recv() {
        assert!(
            !matches!(
                signal,
                Signal::InputSent { .. }
                    | Signal::AgentStateChanged {
                        started_delivery_id: Some(_),
                        ..
                    }
            ),
            "duplicate receipt: {signal:?}"
        );
    }
    std::fs::remove_dir_all(jsonl.parent().unwrap()).unwrap();
}

/// What a resumed Claude does with the `continue` its spawn carries, behind
/// the sign-in banner it repainted from the old transcript.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum ResumeAnswer {
    /// The new key works: an empty composer, then a turn.
    SignedIn,
    /// Still signed out, answered in the same repaint as the empty composer.
    Immediate,
    /// Still signed out, answered after the empty composer confirmed Enter.
    Delayed,
}

fn is_auth_failure(state: &AgentState) -> bool {
    matches!(
        state,
        AgentState::Errored(error)
            if error.kind == unc_runtime::types::AgentErrorKind::AuthFailure
    )
}

/// Drive the production Claude confirmation path against a resumed peer.
/// Returns every signal and the status snapshot at the post-Enter barrier
/// (before `release`), then every later signal and the final snapshot.
async fn continue_behind_replayed_banner(
    answer: ResumeAnswer,
) -> (Vec<Signal>, AgentState, Vec<Signal>, AgentState) {
    let dir = tempfile::tempdir().unwrap();
    let sid = uuid::Uuid::new_v4().to_string();
    let jsonl = unc_runtime::adapter::claude_jsonl::jsonl_path_for(dir.path(), &sid);
    std::fs::create_dir_all(jsonl.parent().unwrap()).unwrap();
    std::fs::write(&jsonl, "").unwrap();
    let mode = match answer {
        ResumeAnswer::SignedIn => "signed_in",
        ResumeAnswer::Immediate => "immediate",
        ResumeAnswer::Delayed => "delayed",
    };
    let (session, output) = PtySession::spawn_recorded(
        "/bin/bash",
        &[
            Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("tests/support/resume_banner_cli.sh")
                .display()
                .to_string(),
            mode.to_string(),
            jsonl.display().to_string(),
        ],
        Some(dir.path()),
        &[],
        None,
        &unc_runtime::sandbox::Restriction::None,
    )
    .await
    .unwrap();
    let mut cleanup = KillOnDrop(session.child.id());
    let engine = RuntimeEngine::new();
    let mut signals = engine.subscribe_signals();
    let (cmd, commands) = mpsc::unbounded_channel();
    let id = AgentId::new("resume-continue");
    let (status_tx, status) = watch::channel(AgentRecord {
        id: id.clone(),
        execution_generation: None,
        spawn_incarnation_id: None,
        turn_epoch: None,
        last_turn_epoch: 0,
        pending_delivery_ids: vec![],
        delivery_dispositions: vec![],
        adapter: "claude".into(),
        state: AgentState::Starting,
        pid: session.child.id(),
        worktree_name: None,
        worktree_path: None,
        last_activity: SystemTime::now(),
    });
    let proxy = unc_runtime::mcp_proxy::McpProxyClaim::capture(
        Arc::new(tokio::sync::RwLock::new(std::collections::HashMap::new())),
        id.clone(),
    )
    .await;
    let task = tokio::spawn(run_supervisor(
        id,
        None,
        None,
        Arc::new(ClaudeAdapter),
        session,
        output,
        commands,
        engine.signal_sender(),
        status_tx,
        Duration::from_secs(60),
        unc_runtime::engine::agent_supervisor::StallPolicy::default(),
        None,
        false,
        None,
        None,
        None,
        dir.path().to_path_buf(),
        Some(sid),
        None,
        proxy,
        unc_runtime::docker::DockerClaim::none(),
        mpsc::unbounded_channel().1,
        std::sync::Arc::new(unc_runtime::engine::agent_supervisor::LiveSessionFacts::default()),
    ));
    // The engine queues the spawn's `continueInput` as its first input.
    cmd.send(SupervisorMsg::Input {
        text: "continue".into(),
        triggering_event_id: Some("continue-event".into()),
        delivery_attempt_id: None,
    })
    .unwrap();
    let barrier = || async {
        let (reply, done) = tokio::sync::oneshot::channel();
        cmd.send(SupervisorMsg::ObserveTick { reply }).unwrap();
        done.await.unwrap();
    };
    // Enter reached the peer, and the supervisor has run a full iteration
    // since, so the confirmation's own publications are out.
    tokio::time::timeout(Duration::from_secs(15), async {
        while !dir.path().join("enters").exists() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("the continue was never submitted");
    barrier().await;
    let mut before = Vec::new();
    while let Ok(signal) = signals.try_recv() {
        before.push(signal);
    }
    let status_before = status.borrow().state.clone();

    let mut after = Vec::new();
    // The log line of an immediate answer may be read before the barrier.
    if answer != ResumeAnswer::Immediate || auth_failures(&before) == 0 {
        std::fs::write(dir.path().join("release"), b"release").unwrap();
        tokio::time::timeout(Duration::from_secs(15), async {
            loop {
                let signal = signals.recv().await.unwrap();
                let done = match (&signal, answer) {
                    (
                        Signal::InputSent {
                            triggering_event_id,
                            ..
                        },
                        ResumeAnswer::SignedIn,
                    ) => triggering_event_id.as_deref() == Some("continue-event"),
                    (
                        Signal::AgentStateChanged { new_state, .. },
                        ResumeAnswer::Immediate | ResumeAnswer::Delayed,
                    ) => is_auth_failure(new_state),
                    _ => false,
                };
                after.push(signal);
                if done {
                    break;
                }
            }
        })
        .await
        .expect("the peer's answer was never published");
        barrier().await;
        while let Ok(signal) = signals.try_recv() {
            after.push(signal);
        }
    }
    let status_after = status.borrow().state.clone();
    cmd.send(SupervisorMsg::Stop { reason: None }).unwrap();
    tokio::time::timeout(Duration::from_secs(8), task)
        .await
        .unwrap()
        .unwrap();
    cleanup.0 = None;
    std::fs::remove_dir_all(jsonl.parent().unwrap()).unwrap();
    assert_eq!(
        std::fs::read(dir.path().join("enters")).unwrap(),
        b"1",
        "the continue is submitted exactly once"
    );
    (before, status_before, after, status_after)
}

fn auth_failures(signals: &[Signal]) -> usize {
    signals
        .iter()
        .filter(|signal| {
            matches!(signal, Signal::AgentStateChanged { new_state, .. } if is_auth_failure(new_state))
        })
        .count()
}

/// A working key: the replayed banner never reaches the signals or the
/// reconnect snapshot, not even in the empty-composer frame between Enter and
/// the turn, and the turn confirms the continue by its triggering event.
#[tokio::test]
async fn a_resumed_continue_behind_a_replayed_banner_publishes_no_error() {
    let (before, status_before, after, status_after) =
        continue_behind_replayed_banner(ResumeAnswer::SignedIn).await;
    let errors = |signals: &[Signal]| {
        signals
            .iter()
            .filter(|signal| {
                matches!(
                    signal,
                    Signal::AgentStateChanged {
                        new_state: AgentState::Errored(_),
                        ..
                    }
                )
            })
            .count()
    };
    assert_eq!(errors(&before), 0, "{before:?}");
    assert_eq!(errors(&after), 0, "{after:?}");
    assert!(!matches!(status_before, AgentState::Errored(_)));
    assert!(!matches!(status_after, AgentState::Errored(_)));
    let receipts: Vec<_> = before
        .iter()
        .chain(&after)
        .filter_map(|signal| match signal {
            Signal::InputSent {
                text,
                triggering_event_id,
                ..
            } => Some((text.as_str(), triggering_event_id.as_deref())),
            _ => None,
        })
        .collect();
    assert_eq!(receipts, vec![("continue", Some("continue-event"))]);
}

/// Still signed out, answered in the very repaint that empties the composer,
/// with no footer: the session log reports the failure, so it is published,
/// exactly once.
#[tokio::test]
async fn a_resumed_continue_answered_at_once_by_a_sign_in_banner_publishes_it() {
    let (before, _, after, status_after) =
        continue_behind_replayed_banner(ResumeAnswer::Immediate).await;
    assert_eq!(
        auth_failures(&before) + auth_failures(&after),
        1,
        "{before:?} {after:?}"
    );
    assert!(is_auth_failure(&status_after), "{status_after:?}");
}

/// Still signed out, answered after the empty composer confirmed Enter with an
/// identical banner and no footer: the session log reports the failure, so it
/// is published, exactly once.
#[tokio::test]
async fn a_resumed_continue_answered_later_by_a_sign_in_banner_publishes_it_once() {
    let (before, status_before, after, status_after) =
        continue_behind_replayed_banner(ResumeAnswer::Delayed).await;
    assert_eq!(auth_failures(&before), 0, "{before:?}");
    assert!(!matches!(status_before, AgentState::Errored(_)));
    assert_eq!(auth_failures(&after), 1, "{after:?}");
    assert!(is_auth_failure(&status_after), "{status_after:?}");
}
