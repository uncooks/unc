use super::*;

fn entry(ppid: u32, stem: &str) -> ProcEntry {
    ProcEntry {
        stat: Stat {
            state: b'S',
            ppid,
            start_time: 100,
            nice: 0,
            utime: 0,
            stime: 0,
            rss_pages: 0,
        },
        stem: stem.to_string(),
    }
}

fn root(pid: u32, program: &str) -> Root {
    Root {
        pid,
        start_time: 100,
        stem: program_stem(program),
    }
}

fn sorted(mut pids: Vec<u32>) -> Vec<u32> {
    pids.sort_unstable();
    pids
}

#[test]
fn stat_fields_are_counted_from_the_last_paren() {
    let line = "4242 (we) (ird) S 17 4242 4242 0 -1 4194560 1 0 0 0 3 4 0 0 25 5 9 0 778899 1 2 3";
    assert_eq!(
        parse_stat(line.as_bytes()),
        Some(Stat {
            state: b'S',
            ppid: 17,
            nice: 5,
            start_time: 778899,
            utime: 3,
            stime: 4,
            rss_pages: 2,
        })
    );
    assert_eq!(parse_stat(b"4242 (truncated) S 17"), None);
    assert_eq!(
        parse_stat(line.replace(" 3 4 ", " nope 4 ").as_bytes()),
        None
    );
    let mut invalid_comm = line.as_bytes().to_vec();
    invalid_comm[6] = 0xff;
    assert_eq!(parse_stat(&invalid_comm), parse_stat(line.as_bytes()));
}

#[test]
fn resource_sampling_uses_the_whole_tree_and_a_monotonic_deadline() {
    let mut sampler = Sampler::default();
    let roots = [root(10, "codex")];
    let mut table = Table::from([
        (10, entry(1, "codex")),
        (11, entry(10, "codex")),
        (12, entry(11, "tool")),
        (20, entry(1, "foreign")),
    ]);
    for pid in [10, 11, 12, 20] {
        table.get_mut(&pid).unwrap().stat.rss_pages = 2;
        table.get_mut(&pid).unwrap().stat.utime = 100;
    }
    let origin = Instant::now();
    let tick = |sampler: &mut Sampler, table: &Table, secs| {
        sampler.update(
            &roots,
            table,
            &child_index(table),
            origin + Duration::from_secs(secs),
            Some(Duration::from_secs(11 + secs)),
            Some(4096),
            Some(100),
        );
        sampler.latest[&(10, 100)]
    };
    let first = tick(&mut sampler, &table, 0);
    assert_eq!(first.rss_bytes, 6 * 4096);
    assert_eq!(first.cpu_percent, Some(30.0));

    table.get_mut(&10).unwrap().stat.stime = 900;
    for _ in 0..15 {
        assert_eq!(tick(&mut sampler, &table, 9), first);
    }
    // Reused descendant started inside the interval, so count its full ticks
    // even though the old process had more ticks at the last observation.
    let reused = &mut table.get_mut(&11).unwrap().stat;
    reused.start_time = 1200;
    reused.utime = 200;
    // Newly visible, but older than the preceding baseline: cannot assign
    // its lifetime ticks to this interval.
    table.insert(13, entry(11, "old"));
    table.get_mut(&13).unwrap().stat.utime = 99_000;
    let second = tick(&mut sampler, &table, 11);
    assert_eq!(second.cpu_percent, Some(100.0));
    assert_eq!(second.sampled_at, origin + Duration::from_secs(11));
    assert!(sample_is_fresh(second, origin + Duration::from_secs(41)));
    assert!(!sample_is_fresh(second, origin + Duration::from_secs(42)));
}

#[test]
fn resource_root_pruning_distinguishes_death_from_missing_samples() {
    let roots = Mutex::new(vec![
        root(10, "claude"),
        root(11, "claude"),
        root(12, "claude"),
        root(13, "claude"),
        root(14, "claude"),
    ]);
    let mut table = Table::from([(10, entry(1, "claude")), (11, entry(1, "claude"))]);
    table.get_mut(&11).unwrap().stat.state = b'Z';
    let fallback = |pid| match pid {
        12 => Err(io::ErrorKind::NotFound.into()),
        13 => Ok(Stat {
            start_time: 101,
            ..entry(1, "claude").stat
        }),
        14 => Err(io::ErrorKind::InvalidData.into()),
        _ => panic!("a matching snapshot entry is enough"),
    };
    let origin = Instant::now();
    let mut sampler = Sampler::default();
    let samples = |sampler: &mut Sampler, live: &[Root], table: &Table, now| {
        sampler.update(
            live,
            table,
            &child_index(table),
            now,
            Some(Duration::from_secs(2)),
            Some(4096),
            Some(100),
        )
    };
    samples(
        &mut sampler,
        &[root(11, "claude")],
        &Table::from([(11, entry(1, "claude"))]),
        origin,
    );
    assert_eq!(sampler.latest.len(), 1);
    assert_eq!(sampler.baselines.len(), 1);
    let live = retain_live_roots(&roots, &table, fallback);
    assert_eq!(
        live.iter().map(|root| root.pid).collect::<Vec<_>>(),
        [10, 14]
    );
    assert!(samples(
        &mut sampler,
        &live,
        &table,
        origin + Duration::from_secs(1)
    ));
    assert!(sampler.latest.is_empty());
    assert!(sampler.baselines.is_empty());
    assert!(prepare_sweep(&roots, Err(io::ErrorKind::NotFound.into())).is_none());
    assert_eq!(*roots.lock().unwrap(), live);

    // A snapshot of a previous owner of a newly registered PID does not
    // override the current identity; a fresh stat supplies the evidence.
    assert_eq!(
        retain_live_roots(&Mutex::new(vec![root(13, "claude")]), &table, |_| Ok(
            entry(1, "claude").stat
        ))
        .len(),
        1,
    );
    assert!(tree_usage(&root(14, "claude"), &table, &child_index(&table), 4096).is_none());
}

#[test]
fn stems_drop_directories_and_exe() {
    assert_eq!(program_stem("claude"), "claude");
    assert_eq!(
        program_stem("/usr/lib/node_modules/opencode-ai/bin/opencode.exe"),
        "opencode"
    );
    assert_eq!(
        argv0_stem(b"/usr/lib/node_modules/@openai/codex/vendor/bin/codex\0app-server\0"),
        "codex"
    );
    assert_eq!(argv0_stem(b""), "");
}

#[test]
fn every_descendant_of_a_single_binary_harness_is_workload() {
    // claude -> bash -> pnpm -> node; bash setsid'd into its own session
    // still has claude as its parent.
    let table = Table::from([
        (10, entry(1, "claude")),
        (11, entry(10, "bash")),
        (12, entry(11, "pnpm")),
        (13, entry(12, "node")),
        (20, entry(1, "git")),
    ]);
    assert_eq!(
        sorted(workload_pids(&table, &[root(10, "claude")])),
        vec![11, 12, 13]
    );
}

#[test]
fn a_wrapper_chain_with_the_program_name_stays_harness() {
    // node wrapper (argv0 node) -> native codex -> tools.
    let table = Table::from([
        (10, entry(1, "node")),
        (11, entry(10, "codex")),
        (12, entry(11, "codex-code-mode-host")),
        (13, entry(11, "bash")),
        (14, entry(13, "codex")),
        (15, entry(14, "cargo")),
    ]);
    assert_eq!(
        sorted(workload_pids(&table, &[root(10, "codex")])),
        vec![12, 13, 14, 15],
        "a codex below a shell is the agent's workload"
    );
}

#[test]
fn dead_or_reused_roots_are_skipped() {
    let table = Table::from([(10, entry(1, "claude")), (11, entry(10, "bash"))]);
    let reused = Root {
        start_time: 99,
        ..root(10, "claude")
    };
    assert!(workload_pids(&table, std::slice::from_ref(&reused)).is_empty());
    assert!(!root_is_live(&table, &reused));
    assert!(!root_is_live(&table, &root(30, "claude")));
    assert!(root_is_live(&table, &root(10, "claude")));
}

#[test]
fn a_ppid_cycle_does_not_loop() {
    // A snapshot is not atomic; a reused pid can point back into the tree.
    let table = Table::from([
        (10, entry(12, "claude")),
        (11, entry(10, "bash")),
        (12, entry(11, "sleep")),
    ]);
    assert_eq!(
        sorted(workload_pids(&table, &[root(10, "claude")])),
        vec![11, 12]
    );
}

#[cfg(target_os = "linux")]
#[test]
fn the_tier_hook_sets_the_child_nice() {
    let own = current_nice();
    for tier in [Tier::Harness, Tier::Workload] {
        let mut cmd = std::process::Command::new("sleep");
        cmd.arg("5");
        tier.apply_std(&mut cmd);
        let mut child = cmd.spawn().expect("spawn sleep");
        let nice = nice_of(child.id());
        let _ = child.kill();
        let _ = child.wait();
        // An unprivileged child cannot go below its parent's nice.
        assert_eq!(nice, Some(own.max(tier.nice())), "{tier:?}");
    }
}

#[cfg(target_os = "linux")]
#[test]
fn registration_drops_a_pid_already_gone() {
    let roots = Mutex::new(Vec::new());
    register_in(&roots, 0, "claude");
    register_in(&roots, u32::MAX, "claude");
    assert!(roots.lock().unwrap().is_empty());
}

#[cfg(target_os = "linux")]
#[test]
fn a_root_registered_after_the_sweep_snapshot_stays_registered() {
    let snapshot = read_table().unwrap();
    let mut harness = std::process::Command::new("sleep")
        .arg("30")
        .spawn()
        .expect("spawn sleep");
    let roots = Mutex::new(Vec::new());
    register_in(&roots, harness.id(), "claude");
    assert_eq!(prepare_sweep(&roots, Ok(snapshot)).unwrap().1.len(), 1);
    let retained = roots.lock().unwrap().len();
    let _ = harness.kill();
    let _ = harness.wait();
    assert_eq!(
        retained, 1,
        "a live root missing from the snapshot was dropped"
    );
    sweep_in(&roots);
    assert!(
        roots.lock().unwrap().is_empty(),
        "a dead root stays registered"
    );
}

/// Nice of every thread of `pid`.
#[cfg(target_os = "linux")]
fn thread_nices(pid: u32) -> Vec<i32> {
    std::fs::read_dir(format!("/proc/{pid}/task"))
        .unwrap()
        .flatten()
        .filter_map(|task| {
            read_stat_file(&task.path().join("stat"))
                .ok()
                .map(|stat| stat.nice)
        })
        .collect()
}

#[cfg(target_os = "linux")]
#[test]
fn the_sweep_demotes_a_harness_child_and_keeps_the_harness() {
    let own = current_nice();
    if own >= WORKLOAD_NICE {
        eprintln!("skipped: tests run at nice {own}, so no child can be below {WORKLOAD_NICE}");
        return;
    }
    let mut harness = std::process::Command::new("sh")
        .args(["-c", "sleep 30 & echo $!; wait"])
        .stdout(std::process::Stdio::piped())
        .spawn()
        .expect("spawn sh");
    let mut line = String::new();
    std::io::BufRead::read_line(
        &mut std::io::BufReader::new(harness.stdout.take().unwrap()),
        &mut line,
    )
    .unwrap();
    let child: u32 = line.trim().parse().expect("child pid");

    let roots = Mutex::new(Vec::new());
    // Registered as claude: right after `&` the child may not have exec'd
    // `sleep` yet, and an `sh` root would count an `sh` child as harness.
    register_in(&roots, harness.id(), "claude");
    assert_eq!(
        nice_of(child),
        Some(own),
        "child starts at the inherited nice"
    );
    sweep_in(&roots);

    let child_nices = thread_nices(child);
    let harness_nice = nice_of(harness.id());
    let _ = nix::sys::signal::kill(
        nix::unistd::Pid::from_raw(child as i32),
        nix::sys::signal::Signal::SIGKILL,
    );
    let _ = harness.kill();
    let _ = harness.wait();

    assert!(!child_nices.is_empty());
    assert!(
        child_nices.iter().all(|nice| *nice == WORKLOAD_NICE),
        "{child_nices:?}"
    );
    assert_eq!(harness_nice, Some(own), "the harness keeps its nice");
    assert_eq!(
        roots.lock().unwrap().len(),
        1,
        "a live root stays registered"
    );
}

#[cfg(target_os = "linux")]
#[test]
fn codex_exec_keeps_root_at_harness_tier_and_demotes_node() {
    use std::{
        io::{BufRead, Write},
        os::unix::process::CommandExt,
        process::{Command, Stdio},
    };
    let dir = tempfile::tempdir().unwrap();
    let codex = dir.path().join("codex");
    let node = dir.path().join("node");
    std::os::unix::fs::symlink("/bin/sh", &codex).unwrap();
    std::os::unix::fs::symlink("/bin/sh", &node).unwrap();

    let mut command = Command::new("/bin/sh");
    command
        .args([
            "-c",
            r#"echo wrapper-ready; read go; exec "$1" -c 'exec 3<&0; "$1" -c "echo \$\$; read stop" <&3 & wait' codex "$2""#,
            "wrapper",
        ])
        .arg(codex)
        .arg(node)
        .process_group(0)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped());
    Tier::Harness.apply_std(&mut command);
    let mut child = command.spawn().unwrap();
    let mut stdout = std::io::BufReader::new(child.stdout.take().unwrap());
    let mut line = String::new();
    stdout.read_line(&mut line).unwrap();
    assert_eq!(line.trim(), "wrapper-ready");
    let roots = Mutex::new(Vec::new());
    register_in(&roots, child.id(), "codex");
    child.stdin.as_mut().unwrap().write_all(b"go\n").unwrap();
    line.clear();
    stdout.read_line(&mut line).unwrap();
    let descendant = line.trim().parse::<u32>().unwrap();
    sweep_in(&roots);
    let root_nice = nice_of(child.id());
    let descendant_nice = nice_of(descendant);
    let _ = nix::sys::signal::killpg(
        nix::unistd::Pid::from_raw(child.id() as i32),
        nix::sys::signal::Signal::SIGKILL,
    );
    child.wait().unwrap();
    assert_eq!(root_nice, Some(current_nice().max(HARNESS_NICE)));
    assert_eq!(descendant_nice, Some(WORKLOAD_NICE));
}
