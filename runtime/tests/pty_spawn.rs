use std::time::Duration;

use tokio::time::timeout;
use unc_runtime::pty::PtySession;

#[tokio::test]
async fn spawn_echo_reads_output() {
    let (mut session, mut rx) = PtySession::spawn_recorded(
        "echo",
        &["hello-pty".to_string()],
        None,
        &[],
        None,
        &unc_runtime::sandbox::Restriction::None,
    )
    .await
    .expect("spawn echo");

    let mut acc = Vec::new();
    let _ = timeout(Duration::from_secs(2), async {
        while let Some(chunk) = rx.recv().await {
            acc.extend(chunk);
            if acc.windows(9).any(|w| w == b"hello-pty") {
                break;
            }
        }
    })
    .await;

    let _ = session.child.wait().await;
    let s = String::from_utf8_lossy(&acc);
    assert!(s.contains("hello-pty"), "got {s:?}");
}

#[tokio::test]
async fn spawn_cat_roundtrip() {
    let (mut session, mut rx) = PtySession::spawn_recorded(
        "cat",
        &[],
        None,
        &[],
        None,
        &unc_runtime::sandbox::Restriction::None,
    )
    .await
    .expect("spawn cat");

    tokio::time::sleep(Duration::from_millis(80)).await;
    session.write_all(b"roundtrip\n").await.unwrap();

    let mut acc = Vec::new();
    let _ = timeout(Duration::from_secs(3), async {
        while let Some(chunk) = rx.recv().await {
            acc.extend(chunk);
            if acc
                .windows(10)
                .any(|w| w == b"roundtrip\n" || w == b"roundtrip\r\n")
            {
                break;
            }
        }
    })
    .await;

    let _ = session.child.start_kill();
    let _ = session.child.wait().await;
    let s = String::from_utf8_lossy(&acc);
    assert!(s.contains("roundtrip"), "got {s:?}");
}

#[tokio::test]
async fn spawn_bash_echo() {
    let (mut session, mut rx) = PtySession::spawn_recorded(
        "bash",
        &[
            "--norc".to_string(),
            "-c".to_string(),
            "echo hi-from-bash".to_string(),
        ],
        None,
        &[],
        None,
        &unc_runtime::sandbox::Restriction::None,
    )
    .await
    .expect("spawn bash");

    let mut acc = Vec::new();
    let _ = timeout(Duration::from_secs(3), async {
        while let Some(chunk) = rx.recv().await {
            acc.extend(chunk);
            if acc.windows(12).any(|w| w == b"hi-from-bash") {
                break;
            }
        }
    })
    .await;

    let _ = session.child.wait().await;
    let s = String::from_utf8_lossy(&acc);
    assert!(s.contains("hi-from-bash"), "got {s:?}");
}

/// A runtime started inside a Claude Code session must not hand that
/// session's child marker to the agent CLI it spawns.
#[tokio::test]
async fn spawn_drops_inherited_claude_child_session_marker() {
    std::env::set_var("CLAUDE_CODE_CHILD_SESSION", "1");
    let (mut session, mut rx) = PtySession::spawn_recorded(
        "/bin/sh",
        &[
            "-c".to_string(),
            "echo marker=${CLAUDE_CODE_CHILD_SESSION-unset}".to_string(),
        ],
        None,
        &[],
        None,
        &unc_runtime::sandbox::Restriction::None,
    )
    .await
    .expect("spawn sh");

    let mut acc = Vec::new();
    let _ = timeout(Duration::from_secs(2), async {
        while let Some(chunk) = rx.recv().await {
            acc.extend(chunk);
        }
    })
    .await;

    let _ = session.child.wait().await;
    let s = String::from_utf8_lossy(&acc);
    assert!(s.contains("marker=unset"), "got {s:?}");
}
