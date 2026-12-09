//! CPU priority tiers for the processes the runtime starts.
//!
//! The runtime, the harness CLIs and the code those CLIs run all share one
//! container. At equal priority an agent's test run takes CPU from the runtime
//! and from a harness that is still starting, whose PTY then goes quiet long
//! enough to report `startup_stalled`. Three tiers order them:
//!
//! - runtime: nice 0, inherited. Runtime-launched git and the clean-worktree
//!   command stay here too.
//! - harness: [`HARNESS_NICE`]. The agent CLI and the harness binaries the
//!   runtime runs itself (usage probe, model discovery, auth helpers).
//! - workload: [`WORKLOAD_NICE`]. Everything a harness starts, dev servers, the
//!   Playwright dashboard and repository pre-push hooks.
//!
//! The runtime is unprivileged, so it can only raise nice values: it stays at
//! 0 and every other tier sits above it. `RLIMIT_NICE` is 0 by default, so a
//! process cannot lower its nice back.
//!
//! Spawn sites set their tier in `pre_exec`. Processes a harness starts are
//! out of the runtime's reach at spawn, so a sweep re-nices them every
//! [`SWEEP_PERIOD`]. Nice is per thread on Linux and a child inherits the nice
//! of the thread that forked it, so the sweep re-nices every thread.
//!
//! A harness is a chain of processes: codex is a `node` wrapper over the native
//! `codex` binary, opencode a launcher over the native `opencode`. A
//! descendant whose argv0 stem equals the launched program's, with only
//! harness processes above it, is part of the harness. Every other descendant
//! is workload, and so is everything below a workload process. argv0 comes from
//! `/proc/<pid>/cmdline`: codex marks itself non-dumpable, which makes
//! `/proc/<pid>/exe` unreadable even to the runtime.
//!
//! Gap: a process forked by a harness-tier process and orphaned to PID 1 inside
//! one sweep period keeps the harness nice. Continuous load is caught on the
//! next sweep.

use std::collections::{HashMap, HashSet};
use std::io;
use std::sync::{Mutex, Once};
use std::time::Duration;

/// Nice value of harness processes.
pub const HARNESS_NICE: i32 = 5;
/// Nice value of everything a harness or an agent runs.
pub const WORKLOAD_NICE: i32 = 19;
/// How often the sweep re-nices harness descendants.
pub const SWEEP_PERIOD: Duration = Duration::from_secs(1);

/// The tier a spawn site puts its child in. The runtime tier is the absence
/// of one: the child inherits the runtime's nice.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Tier {
    Harness,
    Workload,
}

impl Tier {
    pub const fn nice(self) -> i32 {
        match self {
            Self::Harness => HARNESS_NICE,
            Self::Workload => WORKLOAD_NICE,
        }
    }

    /// Set the calling thread's nice to this tier's. Runs in `pre_exec`, so
    /// it makes one syscall and nothing else. A failure (a parent already
    /// above this nice, which an unprivileged child cannot lower) leaves the
    /// inherited value; priority never fails a spawn.
    pub fn enter(self) {
        set_nice(0, self.nice());
    }

    /// Add [`Tier::enter`] to `cmd`'s `pre_exec` hooks.
    pub fn apply_std(self, cmd: &mut std::process::Command) -> &mut std::process::Command {
        use std::os::unix::process::CommandExt;
        // SAFETY: `enter` makes a single async-signal-safe syscall.
        unsafe {
            cmd.pre_exec(move || {
                self.enter();
                Ok(())
            });
        }
        cmd
    }

    /// [`Tier::apply_std`] for tokio.
    pub fn apply_tokio(self, cmd: &mut tokio::process::Command) -> &mut tokio::process::Command {
        // SAFETY: `enter` makes a single async-signal-safe syscall.
        unsafe {
            cmd.pre_exec(move || {
                self.enter();
                Ok(())
            });
        }
        cmd
    }

    /// One `pre_exec` closure that enters this tier, then runs `hook`. For
    /// builders that keep a single hook, such as `pty_process::Command`.
    pub fn compose(self, hook: Option<PreExecHook>) -> PreExecHook {
        let mut hook = hook;
        Box::new(move || {
            self.enter();
            match hook.as_mut() {
                Some(hook) => hook(),
                None => Ok(()),
            }
        })
    }
}

pub type PreExecHook = Box<dyn FnMut() -> io::Result<()> + Send + Sync + 'static>;

/// `setpriority(PRIO_PROCESS, who, nice)`. `who == 0` is the calling thread.
fn set_nice(who: u32, nice: i32) -> bool {
    // SAFETY: plain syscall with no pointers.
    unsafe { libc::setpriority(libc::PRIO_PROCESS as _, who as _, nice) == 0 }
}

/// `getpriority(PRIO_PROCESS, who)`. -1 is both a valid nice and the error
/// value; callers only compare it against [`WORKLOAD_NICE`].
fn get_nice(who: u32) -> i32 {
    // SAFETY: plain syscall with no pointers.
    unsafe { libc::getpriority(libc::PRIO_PROCESS as _, who as _) }
}

/// A registered harness process.
#[derive(Clone, Debug, PartialEq, Eq)]
struct Root {
    pid: u32,
    /// `starttime` from `/proc/<pid>/stat`. A reused pid has another one.
    start_time: u64,
    /// Stem of the launched program, matched against descendants' argv0.
    stem: String,
}

static ROOTS: Mutex<Vec<Root>> = Mutex::new(Vec::new());

/// Register an agent CLI so the sweep demotes the processes it starts.
/// `program` is what the runtime launched. The entry is dropped once the
/// process is gone or its pid is reused.
pub fn register_harness(pid: u32, program: &str) {
    register_in(&ROOTS, pid, program);
}

fn register_in(roots: &Mutex<Vec<Root>>, pid: u32, program: &str) {
    if pid == 0 {
        return;
    }
    let Some(stat) = read_stat(pid) else {
        return;
    };
    let root = Root {
        pid,
        start_time: stat.start_time,
        stem: program_stem(program),
    };
    let mut roots = roots
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    roots.retain(|existing| existing.pid != pid);
    roots.push(root);
}

/// Start the sweep thread. Later calls do nothing.
pub fn spawn_sweeper() {
    static START: Once = Once::new();
    START.call_once(|| {
        let spawned = std::thread::Builder::new()
            .name("unc-priority-sweep".into())
            .spawn(|| loop {
                std::thread::sleep(SWEEP_PERIOD);
                sweep_in(&ROOTS);
            });
        if let Err(error) = spawned {
            tracing::warn!(%error, "priority sweep did not start; harness tools keep the harness nice");
        }
    });
}

/// One sweep: snapshot `/proc`, drop dead roots, demote every workload thread.
fn sweep_in(roots: &Mutex<Vec<Root>>) {
    sweep_with(roots, read_table());
}

fn sweep_with(roots: &Mutex<Vec<Root>>, table: Table) {
    let live = {
        let mut roots = roots
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        // A root registered after the snapshot is absent from it; re-read its
        // stat under the lock so only a dead or reused pid is dropped.
        roots.retain(|root| {
            root_is_live(&table, root)
                || read_stat(root.pid).is_some_and(|stat| stat.start_time == root.start_time)
        });
        roots.clone()
    };
    if live.is_empty() {
        return;
    }
    for pid in workload_pids(&table, &live) {
        demote(pid);
    }
}

/// Raise every thread of `pid` to [`WORKLOAD_NICE`]. Threads that exit or
/// refuse (EPERM for another user's process) are skipped.
fn demote(pid: u32) {
    let Ok(tasks) = std::fs::read_dir(format!("/proc/{pid}/task")) else {
        return;
    };
    for task in tasks.flatten() {
        let Ok(tid) = task.file_name().to_string_lossy().parse::<u32>() else {
            continue;
        };
        if get_nice(tid) != WORKLOAD_NICE {
            set_nice(tid, WORKLOAD_NICE);
        }
    }
}

/// What the sweep needs from one `/proc/<pid>` entry.
#[derive(Clone, Debug, PartialEq, Eq)]
struct ProcEntry {
    ppid: u32,
    start_time: u64,
    /// Stem of argv0. Empty for kernel threads and unreadable cmdlines.
    stem: String,
}

type Table = HashMap<u32, ProcEntry>;

fn read_table() -> Table {
    let mut table = Table::new();
    let Ok(dir) = std::fs::read_dir("/proc") else {
        return table;
    };
    for entry in dir.flatten() {
        let Ok(pid) = entry.file_name().to_string_lossy().parse::<u32>() else {
            continue;
        };
        let Some(stat) = read_stat(pid) else {
            continue;
        };
        let stem = std::fs::read(format!("/proc/{pid}/cmdline"))
            .map(|cmdline| argv0_stem(&cmdline))
            .unwrap_or_default();
        table.insert(
            pid,
            ProcEntry {
                ppid: stat.ppid,
                start_time: stat.start_time,
                stem,
            },
        );
    }
    table
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Stat {
    ppid: u32,
    nice: i32,
    start_time: u64,
}

fn read_stat(pid: u32) -> Option<Stat> {
    parse_stat(&std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?)
}

/// Parse `ppid`, `nice` and `starttime` (fields 4, 19 and 22) from a
/// `/proc/<pid>/stat` line. `comm` may hold spaces and parentheses, so fields
/// are counted from the last `)`.
fn parse_stat(stat: &str) -> Option<Stat> {
    let rest = &stat[stat.rfind(')')? + 1..];
    // rest starts at field 3 (state).
    let fields: Vec<&str> = rest.split_whitespace().collect();
    Some(Stat {
        ppid: fields.get(1)?.parse().ok()?,
        nice: fields.get(16)?.parse().ok()?,
        start_time: fields.get(19)?.parse().ok()?,
    })
}

/// File name of `program` without a trailing `.exe`.
fn program_stem(program: &str) -> String {
    let name = program.rsplit('/').next().unwrap_or(program);
    name.strip_suffix(".exe").unwrap_or(name).to_string()
}

/// [`program_stem`] of the first NUL-separated argument.
fn argv0_stem(cmdline: &[u8]) -> String {
    let argv0 = cmdline.split(|byte| *byte == 0).next().unwrap_or_default();
    program_stem(&String::from_utf8_lossy(argv0))
}

fn root_is_live(table: &Table, root: &Root) -> bool {
    table
        .get(&root.pid)
        .is_some_and(|entry| entry.start_time == root.start_time)
}

/// Every workload process under `roots`: descendants that are not part of a
/// harness chain (see the module docs).
fn workload_pids(table: &Table, roots: &[Root]) -> Vec<u32> {
    let mut children: HashMap<u32, Vec<u32>> = HashMap::new();
    for (&pid, entry) in table {
        children.entry(entry.ppid).or_default().push(pid);
    }
    let mut workload = Vec::new();
    let mut seen = HashSet::new();
    for root in roots.iter().filter(|root| root_is_live(table, root)) {
        seen.insert(root.pid);
        // (pid, part of the harness chain)
        let mut stack = vec![(root.pid, true)];
        while let Some((parent, parent_is_harness)) = stack.pop() {
            for &pid in children.get(&parent).into_iter().flatten() {
                if !seen.insert(pid) {
                    continue;
                }
                let is_harness = parent_is_harness && table[&pid].stem == root.stem;
                if !is_harness {
                    workload.push(pid);
                }
                stack.push((pid, is_harness));
            }
        }
    }
    workload
}

/// The calling thread's nice value.
pub fn current_nice() -> i32 {
    get_nice(0)
}

/// Nice of `pid`'s main thread, from `/proc/<pid>/stat`.
pub fn nice_of(pid: u32) -> Option<i32> {
    read_stat(pid).map(|stat| stat.nice)
}

#[cfg(test)]
mod tests;
