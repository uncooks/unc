//! Exactly one Enter may cross the workspace-trust boundary.
//!
//! Sending a single `\x1b[B\r` can race the repaint. If Claude paints the
//! Yes-selected frame while that Enter is still queued, the
//! supervisor could observe the new frame and answer it too — and the surplus
//! Enter does not vanish when the menu closes. It lands on whatever startup
//! dialog Claude paints next and takes its default, which for the resume menu
//! is "Resume from summary". The resume handler exists precisely to choose the
//! other option, so a worker would silently resume without its tool history.
//!
//! The real `ClaudeAdapter` drives a mock CLI through the actual sequence. The
//! two trust screens are frames from a workspace-trust session recording,
//! replayed verbatim; the resume menu is painted underneath them. Whatever the
//! supervisor types at the resume menu is recorded and must be exactly `2`.

use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, SystemTime};

use tokio::sync::{mpsc, watch};
use unc_runtime::adapter::ClaudeAdapter;
use unc_runtime::engine::agent_supervisor::{run_supervisor, StallPolicy};
use unc_runtime::engine::RuntimeEngine;
use unc_runtime::pty::PtySession;
use unc_runtime::types::{AgentId, AgentRecord, AgentState};

const RESUME_MENU: &str = "\
 Choose how to resume this session

 ❯ 1. Resume from summary (recommended)
   2. Resume full session as-is
   3. Don't ask me again
";

/// Paints the recorded trust frames, then the resume menu, recording every byte
/// the supervisor types once the resume menu is up. Answering the resume menu
/// clears it to an idle composer, so the retry gate disarms and the recording
/// is the full set of keystrokes that dialog ever received.
///
/// Each paint clears the screen first, so a closed menu really is gone —
/// otherwise a trust handler would keep matching scrollback and the test would
/// measure the wrong thing.
fn script(no_screen: &Path, yes_screen: &Path, resume_screen: &Path, out: &Path) -> String {
    format!(
        r#"#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C
# Fatal on purpose: in canonical mode `read -N 1` blocks until a newline and
# the tty echoes our own keystrokes back onto the screen, so the test would be
# measuring nothing. Better to die here than to report an empty recording.
stty raw -echo
printf -v bar '\342\224\200%.0s' {{1..80}}
paint() {{ printf '\033[2J\033[H'; awk '{{ printf "%s\r\n", $0 }}' "$1"; }}
idle() {{ printf '\033[2J\033[H%s\r\n\342\235\257 \r\n%s\r\n' "$bar" "$bar"; }}
paint '{no}'
state=no
buf=""
settle=""
# Integer `-t` only: bash 3.2 rejects a fractional one outright.
deadline=$((SECONDS + 20))
while [ "$SECONDS" -lt "$deadline" ]; do
  if IFS= read -r -N 1 -t 1 ch; then
    if [ "$state" = "resume" ]; then
      buf="${{buf}}${{ch}}"
      if [ "$ch" = "2" ] && [ -z "$settle" ]; then
        # Answered: leave the menu, the way the real CLI would.
        idle
        settle=$SECONDS
      fi
    else
      case "$ch" in
        B) if [ "$state" = "no" ]; then state=yes; paint '{yes}'; fi ;;
        # Bash's terminal read can map the Enter CR to LF.
        ""|$'\r'|$'\n') if [ "$state" = "yes" ]; then state=resume; paint '{resume}'; fi ;;
      esac
    fi
  fi
  # Keep listening a few seconds past the answer, so a late stray keystroke is
  # still recorded rather than missed.
  if [ -n "$settle" ] && [ $((SECONDS - settle)) -ge 4 ]; then
    break
  fi
done
# Write through a sibling and rename: `> '{out}'` creates the file empty and
# only then runs `od`, and a reader polling for the file's existence can land
# in that gap and read nothing. Rename inside the same directory is atomic, so
# the file appears already complete.
printf 'state=%s bytes=%s' "$state" "$(printf '%s' "$buf" | od -An -tx1 | tr -d ' \n')" > '{out}.part'
mv '{out}.part' '{out}'
sleep 2
"#,
        no = no_screen.display(),
        yes = yes_screen.display(),
        resume = resume_screen.display(),
        out = out.display()
    )
}

#[tokio::test]
async fn only_one_enter_crosses_the_trust_boundary() {
    let fixtures = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures");
    let dir = tempfile::tempdir().unwrap();
    let resume_path = dir.path().join("resume_menu.txt");
    std::fs::write(&resume_path, RESUME_MENU).unwrap();
    let out_path = dir.path().join("typed_at_resume_menu.hex");

    let body = script(
        &fixtures.join("claude_trust_dialog_pointer_no.txt"),
        &fixtures.join("claude_trust_dialog_pointer_yes.txt"),
        &resume_path,
        &out_path,
    );

    let (session, output_rx) = PtySession::spawn_recorded(
        "/bin/bash",
        &["-c".into(), body],
        Some(dir.path()),
        &[],
        None,
        &unc_runtime::sandbox::Restriction::None,
    )
    .await
    .unwrap();

    let engine = RuntimeEngine::new();
    // Subscribe and drain: the supervisor's first act is to send AgentSpawned,
    // and a signal bus with no reader parks it there.
    let mut signals = engine.subscribe_signals();
    tokio::spawn(async move { while signals.recv().await.is_ok() {} });
    let signal_tx = engine.signal_sender();
    let (_cmd_tx, cmd_rx) = mpsc::unbounded_channel();
    let agent_id = AgentId::new("trust-transition");
    let (status_tx, _status_rx) = watch::channel(AgentRecord {
        id: agent_id.clone(),
        execution_generation: None,
        spawn_incarnation_id: None,
        turn_epoch: None,
        last_turn_epoch: 0,
        pending_delivery_ids: Vec::new(),
        delivery_dispositions: Vec::new(),
        adapter: "claude".to_string(),
        state: AgentState::Starting,
        pid: session.child.id(),
        worktree_name: None,
        worktree_path: None,
        last_activity: SystemTime::now(),
    });
    let proxy_claim = unc_runtime::mcp_proxy::McpProxyClaim::capture(
        Arc::new(tokio::sync::RwLock::new(std::collections::HashMap::new())),
        agent_id.clone(),
    )
    .await;

    tokio::spawn(run_supervisor(
        agent_id,
        None,
        None,
        Arc::new(ClaudeAdapter),
        session,
        output_rx,
        cmd_rx,
        signal_tx,
        status_tx,
        Duration::from_secs(3600),
        // The watchdog has its own target; it must not interfere here.
        StallPolicy {
            after_spawn: Duration::from_secs(3600),
            quiet: Duration::from_secs(3600),
            turn_quiet: Duration::from_secs(3600),
            ..StallPolicy::default()
        },
        None,
        false,
        None,
        None,
        None,
        dir.path().to_path_buf(),
        None,
        None,
        proxy_claim,
        unc_runtime::docker::DockerClaim::none(),
        tokio::sync::mpsc::unbounded_channel().1,
        std::sync::Arc::new(unc_runtime::engine::agent_supervisor::LiveSessionFacts::default()),
    ));

    let deadline = tokio::time::Instant::now() + Duration::from_secs(25);
    let mut typed: Option<String> = None;
    while tokio::time::Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(250)).await;
        if let Ok(text) = std::fs::read_to_string(&out_path) {
            typed = Some(text.trim().to_string());
            break;
        }
    }

    // `state` rides along so a failure says WHERE the sequence stopped rather
    // than only that the recording was wrong.
    assert_eq!(
        typed.as_deref(),
        Some("state=resume bytes=32"),
        "the resume menu must receive its own `2` and nothing else. Against the old combined \
         `\\x1b[B\\r` this fails: the surplus Enter either shows up here ahead of the `2`, \
         or lands in the composer and takes the CLI somewhere the resume handler never sees"
    );
}

// The peer holds each menu until the test explicitly advances it. It captures
// all PTY bytes before repainting, including anything mistakenly submitted
// while the menu is live. Control messages travel outside the agent PTY.
const GATED_PEER: &str = r#"
import os, pathlib, select, socket, tty

tty.setraw(0)
os.set_blocking(0, False)
control = socket.socket(socket.AF_UNIX)
control.connect('gate.sock')
commands = control.makefile('rb')
received = bytearray()
draft = bytearray()
stage = 'no'

def paint():
    if stage == 'composer':
        bar = ('─' * 80).encode()
        screen = b'\r\n'.join([bar, '❯ '.encode() + draft, bar])
    else:
        screen = pathlib.Path(stage + '.txt').read_bytes().replace(b'\n', b'\r\n')
    os.write(1, b'\x1b[2J\x1b[H' + screen)

def drain():
    while True:
        try:
            data = os.read(0, 65536)
        except BlockingIOError:
            return
        if not data:
            return
        received.extend(data)
        if stage == 'composer':
            for ch in data:
                if ch in (10, 13):
                    draft.clear()
                else:
                    draft.append(ch)
            paint()

paint()
while True:
    ready, _, _ = select.select([0, control], [], [])
    if 0 in ready:
        drain()
    if control in ready:
        command = commands.readline().strip().decode()
        if not command:
            break
        drain()
        snapshot = received.hex()
        if command != 'snapshot':
            stage = command
            received.clear()
            paint()
        control.sendall((snapshot + '\n').encode())
"#;

const REPO_TRUST_NO: &str = include_str!("fixtures/claude_repository_trust_120.txt");
const CUSTOM_API_KEY_NO: &str = include_str!("fixtures/claude_custom_api_key_dialog.txt");
const QUEUED_TEXT: &str = "queued startup prompt";

struct GatedStartupPeer {
    _dir: tempfile::TempDir,
    gate: tokio::io::BufReader<tokio::net::UnixStream>,
    cmd: mpsc::UnboundedSender<unc_runtime::engine::agent_supervisor::SupervisorMsg>,
    status: watch::Receiver<AgentRecord>,
    join: tokio::task::JoinHandle<()>,
}

impl GatedStartupPeer {
    async fn spawn_repository_trust(git_backed: bool) -> Self {
        let yes = REPO_TRUST_NO
            .replace("❯ No, continue", "  No, continue")
            .replace("  Yes, I trust", "❯ Yes, I trust");
        Self::spawn(git_backed, REPO_TRUST_NO, &yes).await
    }

    async fn spawn(git_backed: bool, no: &str, yes: &str) -> Self {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("no.txt"), no).unwrap();
        std::fs::write(dir.path().join("yes.txt"), yes).unwrap();
        std::fs::write(dir.path().join("resume.txt"), RESUME_MENU).unwrap();

        let listener = tokio::net::UnixListener::bind(dir.path().join("gate.sock")).unwrap();
        let (session, output_rx) = PtySession::spawn_recorded(
            "python3",
            &["-u".into(), "-c".into(), GATED_PEER.into()],
            Some(dir.path()),
            &[],
            None,
            &unc_runtime::sandbox::Restriction::None,
        )
        .await
        .unwrap();
        let (gate, _) = tokio::time::timeout(Duration::from_secs(10), listener.accept())
            .await
            .expect("peer did not connect")
            .unwrap();

        let engine = RuntimeEngine::new();
        let mut signals = engine.subscribe_signals();
        tokio::spawn(async move { while signals.recv().await.is_ok() {} });
        let (cmd, cmd_rx) = mpsc::unbounded_channel();
        let agent_id = AgentId::new("startup-dialog-transition");
        let (status_tx, status) = watch::channel(AgentRecord {
            id: agent_id.clone(),
            execution_generation: None,
            spawn_incarnation_id: None,
            turn_epoch: None,
            last_turn_epoch: 0,
            pending_delivery_ids: Vec::new(),
            delivery_dispositions: Vec::new(),
            adapter: "claude".to_string(),
            state: AgentState::Starting,
            pid: session.child.id(),
            worktree_name: None,
            worktree_path: None,
            last_activity: SystemTime::now(),
        });
        let proxy_claim = unc_runtime::mcp_proxy::McpProxyClaim::capture(
            Arc::new(tokio::sync::RwLock::new(std::collections::HashMap::new())),
            agent_id.clone(),
        )
        .await;
        let join = tokio::spawn(run_supervisor(
            agent_id,
            None,
            None,
            Arc::new(ClaudeAdapter),
            session,
            output_rx,
            cmd_rx,
            engine.signal_sender(),
            status_tx,
            Duration::from_secs(3600),
            StallPolicy {
                after_spawn: Duration::from_secs(3600),
                quiet: Duration::from_secs(3600),
                turn_quiet: Duration::from_secs(3600),
                ..StallPolicy::default()
            },
            None,
            git_backed,
            None,
            None,
            None,
            dir.path().to_path_buf(),
            None,
            None,
            proxy_claim,
            unc_runtime::docker::DockerClaim::none(),
            mpsc::unbounded_channel().1,
            std::sync::Arc::new(unc_runtime::engine::agent_supervisor::LiveSessionFacts::default()),
        ));
        Self {
            _dir: dir,
            gate: tokio::io::BufReader::new(gate),
            cmd,
            status,
            join,
        }
    }

    async fn checkpoint(&self) -> unc_runtime::engine::agent_supervisor::SupervisorObservation {
        use unc_runtime::engine::agent_supervisor::SupervisorMsg;
        let (reply, done) = tokio::sync::oneshot::channel();
        self.cmd.send(SupervisorMsg::ObserveTick { reply }).unwrap();
        tokio::time::timeout(Duration::from_secs(10), done)
            .await
            .expect("supervisor did not reach its checkpoint")
            .unwrap()
    }

    async fn wait_for_screen(
        &self,
        marker: &str,
    ) -> unc_runtime::engine::agent_supervisor::SupervisorObservation {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
        loop {
            let observation = self.checkpoint().await;
            if observation.screen.contains(marker) {
                return observation;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "waiting for {marker}: {:?}",
                observation.screen
            );
        }
    }

    fn queue_prompt(&self) {
        self.cmd
            .send(
                unc_runtime::engine::agent_supervisor::SupervisorMsg::Input {
                    text: QUEUED_TEXT.into(),
                    triggering_event_id: None,
                    delivery_attempt_id: Some("startup-prompt".into()),
                },
            )
            .unwrap();
    }

    async fn assert_held(&self, marker: &str) {
        let observation = self.wait_for_screen(marker).await;
        assert!(!observation.detector_idle, "{observation:?}");
        let status = self.status.borrow();
        assert!(!matches!(status.state, AgentState::Idle));
        assert!(status
            .pending_delivery_ids
            .iter()
            .any(|id| id == "startup-prompt"));
    }

    async fn advance(&mut self, stage: &str) -> Vec<u8> {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt};
        self.gate
            .get_mut()
            .write_all(format!("{stage}\n").as_bytes())
            .await
            .unwrap();
        let mut line = String::new();
        let read = tokio::time::timeout(Duration::from_secs(10), self.gate.read_line(&mut line))
            .await
            .expect("peer did not acknowledge gate")
            .unwrap();
        assert_ne!(read, 0, "peer closed its control socket");
        let encoded = line.trim();
        assert_eq!(encoded.len() % 2, 0);
        (0..encoded.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&encoded[i..i + 2], 16).unwrap())
            .collect()
    }

    async fn stop(self) {
        self.cmd
            .send(unc_runtime::engine::agent_supervisor::SupervisorMsg::Stop { reason: None })
            .unwrap();
        tokio::time::timeout(Duration::from_secs(10), self.join)
            .await
            .expect("supervisor did not stop")
            .unwrap();
    }
}

async fn assert_startup_transition(
    mut peer: GatedStartupPeer,
    no_marker: &str,
    yes_marker: &str,
    navigation: &[u8],
) {
    peer.wait_for_screen(no_marker).await;
    peer.queue_prompt();
    peer.assert_held(no_marker).await;
    let no_bytes = peer.advance("yes").await;
    // Frozen-frame retry is allowed; every response on this frame must be
    // navigation only, with no Enter and no queued prompt payload.
    assert!(!no_bytes.is_empty());
    assert_eq!(
        no_bytes,
        navigation.repeat(no_bytes.len() / navigation.len())
    );

    peer.assert_held(yes_marker).await;
    let yes_bytes = peer.advance("resume").await;
    assert!(!yes_bytes.is_empty());
    assert!(yes_bytes.iter().all(|&b| b == b'\r'), "{yes_bytes:?}");

    peer.assert_held("Resume from summary").await;
    assert_eq!(peer.advance("composer").await, b"2");

    // The peer echoes the actual draft into the genuine composer; the
    // production confirmation path sees the text and submits with Enter.
    let expected = format!("{QUEUED_TEXT}\r").into_bytes();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
    loop {
        let _ = peer.checkpoint().await;
        let bytes = peer.advance("snapshot").await;
        if bytes == expected {
            break;
        }
        assert!(
            expected.starts_with(&bytes),
            "unexpected composer bytes: {bytes:?}"
        );
        assert!(
            tokio::time::Instant::now() < deadline,
            "prompt was never submitted: {bytes:?}"
        );
    }
    peer.stop().await;
}

#[tokio::test]
async fn managed_repository_trust_holds_prompt_until_the_composer() {
    let peer = GatedStartupPeer::spawn_repository_trust(true).await;
    assert_startup_transition(
        peer,
        "❯ No, continue without these permissions",
        "❯ Yes, I trust this folder and its repository",
        b"\x1b[B",
    )
    .await;
}

#[tokio::test]
async fn custom_api_key_confirmation_holds_prompt_until_the_composer() {
    let yes = CUSTOM_API_KEY_NO
        .replace("❯ No (recommended)", "  No (recommended)")
        .replace("  Yes", "❯ Yes");
    // A scratch launch needs no API key in its environment for the specific
    // confirmation to be handled: Claude may source the key from settings.
    let peer = GatedStartupPeer::spawn(false, CUSTOM_API_KEY_NO, &yes).await;
    assert_startup_transition(peer, "❯ No (recommended)", "❯ Yes", b"\x1b[A").await;
}

#[tokio::test]
async fn repo_less_repository_trust_remains_unresolved() {
    let mut peer = GatedStartupPeer::spawn_repository_trust(false).await;
    peer.wait_for_screen("❯ No, continue without these permissions")
        .await;
    peer.queue_prompt();
    peer.assert_held("❯ No, continue without these permissions")
        .await;
    assert!(peer.advance("yes").await.is_empty());

    // Even if the affirmative pointer is on screen, a repo-less spawn
    // cannot authorize repository-wide consent automatically.
    peer.assert_held("❯ Yes, I trust this folder and its repository")
        .await;
    assert!(peer.advance("snapshot").await.is_empty());
    peer.stop().await;
}
