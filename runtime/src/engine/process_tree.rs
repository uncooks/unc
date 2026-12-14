//! Process-tree discovery via `/proc`.
//!
//! Used by the agent supervisor to find the CLI's background shells at nudge
//! time, so the agent receives concrete PIDs it can stop rather than a generic
//! "background tasks running" message, and to reap an agent's process tree on
//! teardown.
//!
//! **Linux-only.** Everything here parses `/proc/<pid>/stat`, which is where the
//! runtime actually runs. On other platforms (a macOS dev box) the reads simply
//! fail and every function degrades to empty/`None`: the nudge lists no PIDs and
//! teardown falls back to killing the agent's process group alone, so a child
//! that escaped that group survives. The tests that need real `/proc` data are
//! `cfg`-gated to Linux rather than left failing on darwin.

use std::collections::HashMap;

/// Read PPID from `/proc/<pid>/stat` (field index 3, 0-based).
fn read_ppid(pid: u32) -> Option<u32> {
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    // Format: pid (comm) state ppid ...
    // The comm field may contain spaces and parentheses, so find the last ')'.
    let after_comm = stat.rfind(')')?;
    let rest = stat[after_comm + 1..].trim_start();
    // rest = "state ppid ..."
    let mut fields = rest.split_whitespace();
    let _state = fields.next()?;
    let ppid: u32 = fields.next()?.parse().ok()?;
    Some(ppid)
}

/// Read the process-group id (`pgrp`) from `/proc/<pid>/stat`.
///
/// After the comm field, the layout is: `state ppid pgrp ...` — pgrp is the
/// 3rd whitespace-separated field. Returns `None` if the process is gone or
/// the line can't be parsed.
pub fn read_pgid(pid: u32) -> Option<u32> {
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let after_comm = stat.rfind(')')?;
    let rest = stat[after_comm + 1..].trim_start();
    let mut fields = rest.split_whitespace();
    let _state = fields.next()?;
    let _ppid = fields.next()?;
    let pgid: u32 = fields.next()?.parse().ok()?;
    Some(pgid)
}

/// Whether a process can still execute. Zombies remain in `/proc` until their
/// parent reaps them, but they cannot retain work or spawn more descendants.
pub fn process_is_running(pid: u32) -> bool {
    let stat = match std::fs::read_to_string(format!("/proc/{pid}/stat")) {
        Ok(stat) => stat,
        Err(_) => return false,
    };
    let Some(after_comm) = stat.rfind(')') else {
        return false;
    };
    let Some(state) = stat[after_comm + 1..].split_whitespace().next() else {
        return false;
    };
    !matches!(state, "Z" | "X")
}

/// Whether a process group still has a member that can execute.
pub fn process_group_has_running_members(pgid: u32) -> bool {
    if pgid == 0 {
        return false;
    }
    let proc_dir = match std::fs::read_dir("/proc") {
        Ok(dir) => dir,
        Err(_) => return false,
    };
    proc_dir.flatten().any(|entry| {
        let pid = match entry.file_name().to_string_lossy().parse::<u32>() {
            Ok(pid) => pid,
            Err(_) => return false,
        };
        read_pgid(pid) == Some(pgid) && process_is_running(pid)
    })
}

/// Whether `pid` is a running direct child of `root_pid` whose command line
/// contains `needle`.
fn is_marked_child(pid: u32, root_pid: u32, needle: &str) -> bool {
    read_ppid(pid) == Some(root_pid)
        && process_is_running(pid)
        && read_cmdline(pid).contains(needle)
}

/// Numeric `/proc` entries, or nothing when `/proc` cannot be read.
fn proc_pids() -> impl Iterator<Item = u32> {
    std::fs::read_dir("/proc")
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| entry.file_name().to_string_lossy().parse::<u32>().ok())
}

/// Whether `root_pid` has a running direct child whose command line contains
/// `needle`. Scans every `/proc` entry with no cap.
///
/// The agent supervisor uses this to see Claude's `run_in_background` shells:
/// Claude spawns each one as a direct child running
/// `/bin/bash -c source <dir>/shell-snapshots/snapshot-bash-<id>.sh …`.
pub fn has_child_with_cmdline(root_pid: u32, needle: &str) -> bool {
    root_pid != 0 && proc_pids().any(|pid| is_marked_child(pid, root_pid, needle))
}

/// Sorted PIDs of every running direct child of `root_pid` whose command line
/// contains `needle`. Same scan as [`has_child_with_cmdline`]; grandchildren
/// are never listed, so the background-tasks nudge names only the shells the
/// CLI itself started.
pub fn children_with_cmdline(root_pid: u32, needle: &str) -> Vec<u32> {
    if root_pid == 0 {
        return Vec::new();
    }
    let mut pids: Vec<u32> = proc_pids()
        .filter(|&pid| is_marked_child(pid, root_pid, needle))
        .collect();
    pids.sort_unstable();
    pids
}

/// Uncapped list of all transitive descendant PIDs of `root_pid`
/// (root itself excluded), from a `/proc` ppid walk — used for teardown-time
/// process-tree reaping where every descendant matters.
pub fn all_descendant_pids(root_pid: u32) -> Vec<u32> {
    let mut ppid_map: HashMap<u32, u32> = HashMap::new();
    let proc_dir = match std::fs::read_dir("/proc") {
        Ok(d) => d,
        Err(_) => return Vec::new(),
    };
    for entry in proc_dir.flatten() {
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        let pid: u32 = match name_str.parse() {
            Ok(n) => n,
            Err(_) => continue,
        };
        if let Some(ppid) = read_ppid(pid) {
            ppid_map.insert(pid, ppid);
        }
    }

    let mut result = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let mut queue = vec![root_pid];
    while let Some(parent) = queue.pop() {
        for (&pid, &ppid) in &ppid_map {
            if ppid == parent && pid != root_pid && seen.insert(pid) {
                result.push(pid);
                queue.push(pid);
            }
        }
    }
    result
}

/// Best-effort SIGKILL of every process an agent left behind.
///
/// 1. SIGKILL the agent's process group (`kill(-pgid)`). The PTY agent CLI is
///    a session leader, so all in-session descendants (background servers,
///    `cargo test`, watchers) share `pgid` and die in one shot. Works even
///    after the group leader was reaped, as long as any member is still
///    alive (the kernel keeps `pgid` reserved).
/// 2. SIGKILL each explicitly supplied `escapee` pid — descendants that had
///    `setsid`'d into their own session/group and thus escaped step 1. These
///    must be snapshotted (via [`all_descendant_pids`]) while the tree is
///    still intact, before the agent is killed.
///
/// Both steps ignore ESRCH (already-gone). **`pgid == 0` is treated as a
/// no-op for step 1** — `kill(-0, …)` would signal the runtime's own process
/// group, which must never happen.
pub fn kill_agent_process_tree(pgid: u32, escapees: &[u32]) {
    use nix::sys::signal::{kill, Signal};
    use nix::unistd::Pid;

    if pgid != 0 {
        let _ = kill(Pid::from_raw(-(pgid as i32)), Signal::SIGKILL);
    }
    for &pid in escapees {
        if pid != 0 {
            let _ = kill(Pid::from_raw(pid as i32), Signal::SIGKILL);
        }
    }
}

/// Read the command line of `pid` from `/proc/<pid>/cmdline`.
/// Falls back to `/proc/<pid>/comm` when cmdline is empty (kernel threads).
fn read_cmdline(pid: u32) -> String {
    if let Ok(bytes) = std::fs::read(format!("/proc/{pid}/cmdline")) {
        if !bytes.is_empty() {
            // Args are NUL-separated; replace NULs with spaces and trim.
            let s: String = bytes
                .into_iter()
                .map(|b| if b == 0 { b' ' } else { b })
                .map(char::from)
                .collect();
            return s.trim().to_string();
        }
    }
    // Fallback: process name.
    std::fs::read_to_string(format!("/proc/{pid}/comm"))
        .unwrap_or_default()
        .trim()
        .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(target_os = "linux")]
    use std::process::{Command, Stdio};

    // Needs a real `/proc` ppid map — see the module docs.
    #[cfg(target_os = "linux")]
    #[test]
    fn has_child_with_cmdline_tracks_a_live_marked_child() {
        // The trailing `:` keeps bash from exec'ing `sleep`, which would drop
        // the marker argument from the child's cmdline.
        let marker = format!("shell-snapshots/snapshot-test-{}", std::process::id());
        let mut child = Command::new("bash")
            .arg("-c")
            .arg("sleep 30; :")
            .arg(&marker)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("bash must be available");
        let me = std::process::id();

        let mut seen = false;
        for _ in 0..200 {
            if has_child_with_cmdline(me, &marker) {
                seen = true;
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        assert!(!has_child_with_cmdline(me, "no-such-marker-anywhere"));

        child.kill().ok();
        child.wait().ok();

        assert!(seen, "live marked child must be found");
        assert!(
            !has_child_with_cmdline(me, &marker),
            "reaped child must not be found"
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn children_with_cmdline_lists_only_marked_direct_children() {
        use std::os::unix::process::CommandExt;

        // A dedicated parent keeps the listing independent of every other
        // test's children. Its direct children are a marked shell and an
        // unmarked `sleep`; the marked shell starts a marked grandchild. The
        // trailing `:` keeps bash from exec'ing its last command, which would
        // drop the marker argument.
        let marker = format!("shell-snapshots/snapshot-list-{}", std::process::id());
        let mut parent = {
            let mut cmd = Command::new("bash");
            cmd.arg("-c")
                .arg(r#"bash -c 'bash -c "sleep 30; :" "$0"; :' "$0" & sleep 30 & wait"#)
                .arg(&marker)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null());
            // Own session, so the cleanup kill(-pgid) reaches every descendant.
            unsafe {
                cmd.pre_exec(|| {
                    nix::unistd::setsid()
                        .map(|_| ())
                        .map_err(std::io::Error::other)
                });
            }
            cmd.spawn().expect("bash must be available")
        };
        let parent_pid = parent.id();

        let marked_grandchild =
            |pid: u32| read_ppid(pid) != Some(parent_pid) && read_cmdline(pid).contains(&marker);
        let mut found = Vec::new();
        let mut grandchild_seen = false;
        for _ in 0..200 {
            let all = all_descendant_pids(parent_pid);
            grandchild_seen = all.iter().any(|&pid| marked_grandchild(pid));
            found = children_with_cmdline(parent_pid, &marker);
            if grandchild_seen && all.len() >= 4 {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }

        nix::sys::signal::killpg(
            nix::unistd::Pid::from_raw(parent_pid as i32),
            nix::sys::signal::Signal::SIGKILL,
        )
        .ok();
        parent.wait().ok();

        assert!(grandchild_seen, "marked grandchild never started");
        assert_eq!(found.len(), 1, "exactly the marked direct child: {found:?}");
    }

    #[test]
    fn children_with_cmdline_empty_for_nonexistent_pid() {
        assert!(children_with_cmdline(u32::MAX, "shell-snapshots/").is_empty());
        assert!(children_with_cmdline(0, "shell-snapshots/").is_empty());
    }

    // `all_descendant_pids` + `read_pgid` both need `/proc` — see the module docs.
    #[cfg(target_os = "linux")]
    #[test]
    fn kill_agent_process_tree_reaps_group_and_grandchildren() {
        use std::os::unix::process::CommandExt;

        // Spawn a session leader (`setsid`-style) that forks a child + a
        // grandchild, all in the leader's process group, all long-lived.
        // `exec sh` keeps the leader alive as the group leader.
        let mut leader = {
            let mut cmd = Command::new("sh");
            cmd.arg("-c")
                .arg("sleep 300 & sleep 300 & exec sleep 300")
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null());
            // Own session/group so pgid == leader pid and our kill(-pgid)
            // can't touch the test runner's own group.
            unsafe {
                cmd.pre_exec(|| {
                    nix::unistd::setsid()
                        .map(|_| ())
                        .map_err(std::io::Error::other)
                });
            }
            cmd.spawn().expect("spawn leader")
        };
        let leader_pid = leader.id();

        // Wait until the grandchildren are visible as descendants.
        let mut descendants = Vec::new();
        for _ in 0..200 {
            descendants = all_descendant_pids(leader_pid);
            if descendants.len() >= 2 {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        assert!(
            descendants.len() >= 2,
            "expected the leader to have spawned children; got {descendants:?}"
        );

        let pgid = read_pgid(leader_pid).expect("leader pgid");
        assert_eq!(pgid, leader_pid, "setsid leader should be its own pgroup");

        kill_agent_process_tree(pgid, &descendants);
        leader.wait().ok();

        // After the group kill, none of the pids should still be alive.
        let mut alive = Vec::new();
        for _ in 0..200 {
            alive = descendants
                .iter()
                .copied()
                .filter(|&p| {
                    nix::sys::signal::kill(nix::unistd::Pid::from_raw(p as i32), None).is_ok()
                })
                .collect();
            if alive.is_empty() {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        assert!(
            alive.is_empty(),
            "descendants survived the process-tree kill: {alive:?}"
        );
    }
}
