//! A non-dumpable runtime keeps its environ and memory away from same-UID
//! processes. The test re-executes this binary as a child that calls
//! `disable_dumping()` and parks with a marker in its environment; the parent
//! (same UID, and an ancestor, which Yama would otherwise allow) then tries to
//! read the child's `/proc/<pid>/environ` and `/proc/<pid>/mem`.

#![cfg(target_os = "linux")]

use std::io::{BufRead, BufReader, Read};
use std::process::{Command, Stdio};

const CHILD_FLAG: &str = "UNC_PROCESS_HARDENING_CHILD";
const MARKER: &str = "UNC_HARDENING_MARKER_8d1f0c";

#[test]
fn non_dumpable_child() {
    let Some(mode) = std::env::var_os(CHILD_FLAG) else {
        return;
    };
    if mode == "harden" {
        unc_runtime::process_hardening::disable_dumping().expect("prctl");
    }
    println!("\nUNC-CHILD-READY");
    // Parked until the parent kills it.
    let mut line = String::new();
    let _ = std::io::stdin().read_line(&mut line);
}

fn spawn_child(harden: bool) -> std::process::Child {
    let mut cmd = Command::new(std::env::current_exe().unwrap());
    cmd.args([
        "--exact",
        "non_dumpable_child",
        "--nocapture",
        "--test-threads=1",
    ])
    .env("UNC_HARDENING_SECRET", MARKER)
    .stdin(Stdio::piped())
    .stdout(Stdio::piped())
    .stderr(Stdio::null())
    .env(CHILD_FLAG, if harden { "harden" } else { "plain" });
    let mut child = cmd.spawn().expect("spawn child");
    {
        let stdout = child.stdout.take().unwrap();
        let mut reader = BufReader::new(stdout);
        let mut line = String::new();
        loop {
            line.clear();
            assert!(
                reader.read_line(&mut line).unwrap() > 0,
                "child exited early"
            );
            if line.contains("UNC-CHILD-READY") {
                break;
            }
        }
        // Keep the pipe open so the child stays parked.
        std::mem::forget(reader);
    }
    child
}

#[test]
fn same_uid_process_cannot_read_a_non_dumpable_runtime() {
    if rustix::process::geteuid().is_root() {
        eprintln!("skipped: root has CAP_SYS_PTRACE, which bypasses PR_SET_DUMPABLE");
        return;
    }
    let mut child = spawn_child(true);
    let pid = child.id();

    let environ = std::fs::read(format!("/proc/{pid}/environ"));
    let mem = std::fs::File::open(format!("/proc/{pid}/mem")).and_then(|mut file| {
        let mut buf = [0u8; 1];
        file.read(&mut buf)
    });

    let _ = child.kill();
    let _ = child.wait();

    let environ_error = environ.expect_err("environ of a non-dumpable process was readable");
    assert_eq!(environ_error.kind(), std::io::ErrorKind::PermissionDenied);
    let mem_error = mem.expect_err("mem of a non-dumpable process was readable");
    assert_eq!(mem_error.kind(), std::io::ErrorKind::PermissionDenied);
}

#[test]
fn the_control_child_without_hardening_is_readable() {
    // Proves the denial above comes from `disable_dumping`, not the sandbox.
    let mut child = spawn_child(false);
    let pid = child.id();
    let environ = std::fs::read(format!("/proc/{pid}/environ"));
    let _ = child.kill();
    let _ = child.wait();
    let environ = environ.expect("dumpable child environ readable");
    assert!(String::from_utf8_lossy(&environ).contains(MARKER));
}
