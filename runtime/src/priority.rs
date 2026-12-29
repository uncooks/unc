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
use std::path::Path;
use std::sync::{LazyLock, Mutex, Once, RwLock};
use std::time::{Duration, Instant};

#[cfg(test)]
use crate::proc_stat::parse_stat;
use crate::proc_stat::{read_stat as read_stat_file, Stat};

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

type ProcessKey = (u32, u64);
type Ticks = HashMap<ProcessKey, u128>;

impl Root {
    fn key(&self) -> ProcessKey {
        (self.pid, self.start_time)
    }
}

static ROOTS: Mutex<Vec<Root>> = Mutex::new(Vec::new());
const RESOURCE_SAMPLE_INTERVAL: Duration = Duration::from_secs(10);
const RESOURCE_SAMPLE_MAX_AGE: Duration = Duration::from_secs(30);

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ResourceSample {
    pub rss_bytes: u64,
    pub cpu_percent: Option<f64>,
    pub sampled_at: Instant,
}

type ResourceSamples = HashMap<ProcessKey, ResourceSample>;
static RESOURCE_SAMPLES: LazyLock<RwLock<ResourceSamples>> =
    LazyLock::new(|| RwLock::new(HashMap::new()));

/// Copy the most recent usable sample for the exact leader.
pub fn resource_sample(pid: u32, start_time: u64) -> Option<ResourceSample> {
    let sample = RESOURCE_SAMPLES
        .read()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .get(&(pid, start_time))
        .copied()?;
    sample_is_fresh(sample, Instant::now()).then_some(sample)
}

fn sample_is_fresh(sample: ResourceSample, now: Instant) -> bool {
    now.saturating_duration_since(sample.sampled_at) <= RESOURCE_SAMPLE_MAX_AGE
}

/// Register an agent CLI and return the starttime read at launch.
pub fn register_harness(pid: u32, program: &str) -> Option<u64> {
    register_in(&ROOTS, pid, program)
}

fn register_in(roots: &Mutex<Vec<Root>>, pid: u32, program: &str) -> Option<u64> {
    if pid == 0 {
        return None;
    }
    let stat = read_stat(pid).ok().filter(|stat| stat.is_alive())?;
    let root = Root {
        pid,
        start_time: stat.start_time,
        stem: program_stem(program),
    };
    let mut roots = roots
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    roots.retain(|existing| existing.pid != pid);
    roots.push(root);
    Some(stat.start_time)
}

/// Start the sweep thread. Later calls do nothing.
pub fn spawn_sweeper() {
    static START: Once = Once::new();
    START.call_once(|| {
        let spawned = std::thread::Builder::new()
            .name("unc-priority-sweep".into())
            .spawn(|| {
                let page_size = sysconf_positive(libc::_SC_PAGESIZE);
                let ticks_per_sec = sysconf_positive(libc::_SC_CLK_TCK);
                let mut samples = Sampler::default();
                loop {
                    std::thread::sleep(SWEEP_PERIOD);
                    let now = Instant::now();
                    let since_boot = boot_time();
                    let Some((table, live, children)) = prepare_sweep(&ROOTS, read_table()) else {
                        continue;
                    };
                    let changed = samples.update(
                        &live, &table, &children, now, since_boot, page_size, ticks_per_sec,
                    );
                    if changed {
                        let replacement = samples.latest.clone();
                        let previous = std::mem::replace(
                            &mut *RESOURCE_SAMPLES.write().unwrap_or_else(std::sync::PoisonError::into_inner),
                            replacement,
                        );
                        drop(previous);
                    }
                    demote_workload(&table, &children, &live);
                }
            });
        if let Err(error) = spawned {
            tracing::warn!(%error, "priority sweep did not start; harness tools keep the harness nice");
        }
    });
}

fn sysconf_positive(name: libc::c_int) -> Option<u64> {
    // SAFETY: sysconf takes a selector and no pointers.
    u64::try_from(unsafe { libc::sysconf(name) })
        .ok()
        .filter(|n| *n > 0)
}

/// Linux proc stat starttime is expressed in clock ticks since boot.
#[cfg(target_os = "linux")]
fn boot_time() -> Option<Duration> {
    let mut time = libc::timespec {
        tv_sec: 0,
        tv_nsec: 0,
    };
    // SAFETY: time is valid writable storage for the selected clock.
    (unsafe { libc::clock_gettime(libc::CLOCK_BOOTTIME, &mut time) } == 0).then_some(Duration::new(
        time.tv_sec.try_into().ok()?,
        time.tv_nsec.try_into().ok()?,
    ))
}

#[cfg(not(target_os = "linux"))]
fn boot_time() -> Option<Duration> {
    None
}

#[cfg(test)]
fn sweep_in(roots: &Mutex<Vec<Root>>) {
    if let Some((table, live, children)) = prepare_sweep(roots, read_table()) {
        demote_workload(&table, &children, &live);
    }
}

fn prepare_sweep(
    roots: &Mutex<Vec<Root>>,
    snapshot: io::Result<Table>,
) -> Option<(Table, Vec<Root>, Children)> {
    let table = snapshot.ok()?;
    let live = retain_live_roots(roots, &table, read_stat);
    let children = child_index(&table);
    Some((table, live, children))
}

fn demote_workload(table: &Table, children: &Children, live: &[Root]) {
    for pid in workload_pids_with_index(table, children, live) {
        demote(pid);
    }
}

fn retain_live_roots(
    roots: &Mutex<Vec<Root>>,
    table: &Table,
    read_root: impl Fn(u32) -> io::Result<Stat>,
) -> Vec<Root> {
    let registered = roots
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .clone();
    let dead: HashSet<_> = registered
        .iter()
        .filter(|root| {
            // The root may have registered after this snapshot, including at a
            // PID occupied by a different process when the sweep read it.
            let observed = table
                .get(&root.pid)
                .filter(|entry| entry.stat.start_time == root.start_time)
                .map(|entry| Ok(entry.stat))
                .unwrap_or_else(|| read_root(root.pid));
            match observed {
                Ok(stat) => root.start_time != stat.start_time || !stat.is_alive(),
                Err(error) => error.kind() == io::ErrorKind::NotFound,
            }
        })
        .map(Root::key)
        .collect();

    let mut roots = roots
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    roots.retain(|root| !dead.contains(&root.key()));
    roots.clone()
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
    stat: Stat,
    /// Stem of argv0. Empty for kernel threads and unreadable cmdlines.
    stem: String,
}

type Table = HashMap<u32, ProcEntry>;
type Children = HashMap<u32, Vec<u32>>;

fn read_table() -> io::Result<Table> {
    let mut table = Table::new();
    for entry in std::fs::read_dir("/proc")? {
        let entry = entry?;
        let Ok(pid) = entry.file_name().to_string_lossy().parse::<u32>() else {
            continue;
        };
        let Ok(stat) = read_stat_file(&entry.path().join("stat")) else {
            continue;
        };
        let stem = std::fs::read(entry.path().join("cmdline"))
            .map(|cmdline| argv0_stem(&cmdline))
            .unwrap_or_default();
        table.insert(pid, ProcEntry { stat, stem });
    }
    Ok(table)
}

fn read_stat(pid: u32) -> io::Result<Stat> {
    read_stat_file(Path::new(&format!("/proc/{pid}/stat")))
}

#[derive(Default)]
struct Sampler {
    next_sample: Option<Instant>,
    latest: ResourceSamples,
    baselines: HashMap<ProcessKey, (Duration, Ticks)>,
}

impl Sampler {
    #[allow(clippy::too_many_arguments)]
    fn update(
        &mut self,
        live: &[Root],
        table: &Table,
        children: &Children,
        now: Instant,
        since_boot: Option<Duration>,
        page_size: Option<u64>,
        ticks_per_sec: Option<u64>,
    ) -> bool {
        let live_keys: HashSet<_> = live.iter().map(Root::key).collect();
        let before = self.latest.len();
        self.latest.retain(|key, _| live_keys.contains(key));
        self.baselines.retain(|key, _| live_keys.contains(key));
        if self.next_sample.is_some_and(|next| now < next) {
            return self.latest.len() != before;
        }
        self.next_sample = Some(now + RESOURCE_SAMPLE_INTERVAL);
        let Some(page_size) = page_size else {
            return self.latest.len() != before;
        };
        for root in live {
            let Some((rss_bytes, ticks)) = tree_usage(root, table, children, page_size) else {
                continue;
            };
            let key = root.key();
            let cpu_percent = since_boot.zip(ticks_per_sec).and_then(|(since_boot, hz)| {
                let cpu = cpu_usage(root, &ticks, self.baselines.get(&key), since_boot, hz);
                self.baselines.insert(key, (since_boot, ticks));
                cpu
            });
            self.latest.insert(
                key,
                ResourceSample {
                    rss_bytes,
                    cpu_percent,
                    sampled_at: now,
                },
            );
        }
        true
    }
}

fn tree_usage(
    root: &Root,
    table: &Table,
    children: &Children,
    page_size: u64,
) -> Option<(u64, Ticks)> {
    if !root_is_live(table, root) {
        return None;
    }
    let mut ticks = Ticks::new();
    let mut rss_pages = 0u64;
    let mut pending = vec![root.pid];
    while let Some(pid) = pending.pop() {
        let stat = table.get(&pid)?.stat;
        if ticks
            .insert(
                (pid, stat.start_time),
                u128::from(stat.utime) + u128::from(stat.stime),
            )
            .is_some()
        {
            continue;
        }
        rss_pages = rss_pages.checked_add(stat.rss_pages.max(0) as u64)?;
        pending.extend(children.get(&pid).into_iter().flatten().copied());
    }
    let rss_bytes = rss_pages.checked_mul(page_size)?;
    (rss_bytes <= crate::wire::MAX_JAVASCRIPT_SAFE_INTEGER).then_some((rss_bytes, ticks))
}

fn cpu_usage(
    root: &Root,
    ticks: &Ticks,
    previous: Option<&(Duration, Ticks)>,
    now: Duration,
    hz: u64,
) -> Option<f64> {
    fn tick_nanos(ticks: u64, hz: u64) -> u128 {
        u128::from(ticks) * 1_000_000_000 / u128::from(hz)
    }
    if hz == 0 {
        return None;
    }
    let now_ns = now.as_nanos();
    let (elapsed, total): (u128, u128) = match previous {
        Some((time, previous_ticks)) => {
            let then_ns = time.as_nanos();
            (
                now_ns.checked_sub(then_ns)?,
                ticks
                    .iter()
                    .map(|(key, current)| match previous_ticks.get(key) {
                        Some(previous) => current.saturating_sub(*previous),
                        None if tick_nanos(key.1, hz) > then_ns => *current,
                        None => 0,
                    })
                    .sum(),
            )
        }
        None => (
            now_ns.checked_sub(tick_nanos(root.start_time, hz))?,
            ticks.values().sum(),
        ),
    };
    (elapsed > 0).then(|| (total as f64 / hz as f64) / (elapsed as f64 / 1e9) * 100.0)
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
        .is_some_and(|entry| entry.stat.start_time == root.start_time && entry.stat.is_alive())
}

fn child_index(table: &Table) -> Children {
    let mut children = Children::new();
    for (&pid, entry) in table {
        children.entry(entry.stat.ppid).or_default().push(pid);
    }
    children
}

#[cfg(test)]
fn workload_pids(table: &Table, roots: &[Root]) -> Vec<u32> {
    workload_pids_with_index(table, &child_index(table), roots)
}

/// Every workload process under `roots`: descendants that are not part of a harness chain.
fn workload_pids_with_index(table: &Table, children: &Children, roots: &[Root]) -> Vec<u32> {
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
#[cfg(test)]
pub fn current_nice() -> i32 {
    get_nice(0)
}

/// Nice of `pid`'s main thread, from `/proc/<pid>/stat`.
#[cfg(test)]
pub fn nice_of(pid: u32) -> Option<i32> {
    read_stat(pid).ok().map(|stat| stat.nice)
}

#[cfg(test)]
mod tests;
