use super::*;

fn entry(ppid: u32, stem: &str) -> ProcEntry {
    ProcEntry {
        ppid,
        start_time: 100,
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
        parse_stat(line),
        Some(Stat {
            ppid: 17,
            nice: 5,
            start_time: 778899,
        })
    );
    assert_eq!(parse_stat("4242 (truncated) S 17"), None);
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
    let snapshot = read_table();
    let mut harness = std::process::Command::new("sleep")
        .arg("30")
        .spawn()
        .expect("spawn sleep");
    let roots = Mutex::new(Vec::new());
    register_in(&roots, harness.id(), "claude");
    sweep_with(&roots, snapshot);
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
            std::fs::read_to_string(task.path().join("stat"))
                .ok()
                .and_then(|stat| parse_stat(&stat))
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
