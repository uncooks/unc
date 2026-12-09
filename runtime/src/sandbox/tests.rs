use super::*;

fn mount(device: &str, root: &str, mount_point: &str) -> MountEntry {
    MountEntry {
        device: device.into(),
        root: root.into(),
        mount_point: mount_point.into(),
    }
}

/// `home/{.bashrc, .cache/, .unc/, repos/{runtime/a, worktrees/, notes}}`.
fn tree() -> (tempfile::TempDir, Layout) {
    let temp = tempfile::tempdir().unwrap();
    let root = std::fs::canonicalize(temp.path()).unwrap();
    let home = root.join("home");
    std::fs::create_dir_all(home.join(".cache")).unwrap();
    std::fs::create_dir_all(home.join("repos/runtime/a")).unwrap();
    std::fs::create_dir_all(home.join("repos/worktrees")).unwrap();
    std::fs::write(home.join(".bashrc"), "x").unwrap();
    std::fs::write(home.join("repos/notes"), "x").unwrap();
    std::os::unix::fs::symlink("/etc", home.join("link")).unwrap();
    let layout = Layout::prepare(&home.join("repos"), &home).unwrap();
    (temp, layout)
}

#[test]
fn prepare_creates_and_resolves_the_protected_set() {
    let (_temp, layout) = tree();
    let repos = layout.repos_dir().to_path_buf();
    let home = repos.parent().unwrap().to_path_buf();
    for path in [
        repos.join("runtime"),
        repos.join("opencode-auth"),
        repos.join("session-exports"),
        home.join(".unc"),
    ] {
        assert!(layout.protected().contains(&path), "{path:?} not protected");
        assert!(path.is_dir());
    }
}

#[test]
fn prepare_creates_a_missing_repos_dir_and_workdir() {
    let temp = tempfile::tempdir().unwrap();
    let root = std::fs::canonicalize(temp.path()).unwrap();
    let repos = root.join("fresh/repos");
    let workdir = root.join("fresh/work");
    let layout = Layout::prepare(&repos, &workdir).unwrap();
    assert_eq!(layout.repos_dir(), repos);
    assert!(repos.join("runtime").is_dir());
    assert!(workdir.join(".unc").is_dir());
}

#[test]
fn base_rules_grant_siblings_and_skip_protected_ancestors_and_symlinks() {
    let (_temp, layout) = tree();
    let repos = layout.repos_dir().to_path_buf();
    let home = repos.parent().unwrap().to_path_buf();
    let rules = layout.base_rules().unwrap();
    let kind_of = |path: &Path| {
        rules
            .iter()
            .find(|rule| rule.path == path)
            .map(|rule| rule.kind)
    };
    assert_eq!(kind_of(Path::new("/")), Some(RuleKind::ListOnly));
    assert_eq!(kind_of(&home.join(".bashrc")), Some(RuleKind::Full));
    assert_eq!(kind_of(&home.join(".cache")), Some(RuleKind::Full));
    assert_eq!(kind_of(&repos.join("worktrees")), Some(RuleKind::Full));
    assert_eq!(kind_of(&repos.join("notes")), Some(RuleKind::Full));
    for absent in [
        repos.join("runtime"),
        repos.join("opencode-auth"),
        home.join(".unc"),
        home.clone(),
        repos.clone(),
        home.join("link"),
    ] {
        assert_eq!(kind_of(&absent), None, "{absent:?} must have no rule");
    }
}

#[test]
fn agent_rules_add_own_runtime_dir_read_only_and_cache_read_write() {
    let (_temp, layout) = tree();
    let own = layout.repos_dir().join("runtime/a");
    let rules = layout.agent_rules("a").unwrap();
    assert!(rules.contains(&Rule {
        path: own.clone(),
        kind: RuleKind::ReadOnly
    }));
    assert!(rules.contains(&Rule {
        path: own.join("playwright-cache"),
        kind: RuleKind::Full
    }));
    assert!(!rules
        .iter()
        .any(|rule| rule.path == layout.repos_dir().join("runtime/b")));
}

#[test]
fn agent_rules_reject_ids_that_are_not_one_component() {
    let (_temp, layout) = tree();
    for id in ["", "..", "a/b", "/a", "."] {
        assert!(layout.agent_rules(id).is_err(), "{id:?} accepted");
    }
}

#[test]
fn nested_protected_paths_collapse_into_the_outer_one() {
    let layout = Layout::from_protected(
        PathBuf::from("/r"),
        vec![
            PathBuf::from("/r/runtime/x"),
            PathBuf::from("/r/runtime"),
            PathBuf::from("/w/.unc"),
            PathBuf::from("/"),
        ],
    );
    assert_eq!(
        layout.protected(),
        &[PathBuf::from("/r/runtime"), PathBuf::from("/w/.unc")]
    );
}

#[test]
fn rulesets_build_over_directories_and_regular_files() {
    // The kernel rejects directory-only rights on a regular file with EINVAL.
    // `home/.bashrc` and `repos/notes` sit beside protected paths.
    let Some(abi) = kernel_abi().filter(|abi| *abi >= MIN_ABI) else {
        eprintln!("skipping: Landlock ABI >= {MIN_ABI} unavailable");
        return;
    };
    let (_temp, layout) = tree();
    build_ruleset(abi, &layout.agent_rules("a").unwrap()).unwrap();
    build_ruleset(abi, &layout.base_rules().unwrap()).unwrap();
}

#[test]
fn bind_mount_sources_are_aliases_of_protected_paths() {
    let mounts = vec![
        mount("0:1", "/", "/"),
        mount("8:16", "/", "/mnt/store"),
        mount("8:16", "/home", "/home"),
        mount("8:16", "/tmp", "/tmp"),
        mount("0:9", "/", "/proc"),
    ];
    let protected = vec![
        PathBuf::from("/home/unc/repos/runtime"),
        PathBuf::from("/home/unc/.unc"),
    ];
    assert_eq!(
        aliases_in(&mounts, &protected),
        vec![
            PathBuf::from("/mnt/store/home/unc/.unc"),
            PathBuf::from("/mnt/store/home/unc/repos/runtime"),
        ]
    );
}

#[test]
fn a_second_bind_of_a_subtree_is_an_alias_too() {
    let mounts = vec![
        mount("0:1", "/", "/"),
        mount("8:1", "/data/home", "/home"),
        mount("8:1", "/data/home/unc/repos", "/srv/repos"),
    ];
    let protected = vec![PathBuf::from("/home/unc/repos/runtime")];
    assert_eq!(
        aliases_in(&mounts, &protected),
        vec![PathBuf::from("/srv/repos/runtime")]
    );
}

#[test]
fn mountinfo_lines_parse_with_octal_escapes() {
    let text = "36 35 98:0 /mnt1 /mnt/with\\040space rw,noatime master:1 - ext3 /dev/root rw\n\
                37 35 0:5 / /proc rw - proc proc rw\n";
    assert_eq!(
        parse_mountinfo(text),
        vec![
            mount("98:0", "/mnt1", "/mnt/with space"),
            mount("0:5", "/", "/proc"),
        ]
    );
}

#[test]
fn unsandboxed_restriction_hook_is_only_the_docker_fence() {
    // Linux children always get the docker group fence and no_new_privs;
    // elsewhere an unsandboxed child has nothing to run.
    assert_eq!(
        Restriction::None.hook().is_some(),
        cfg!(target_os = "linux")
    );
    assert!(!Restriction::None.is_enforced());
    assert!(Restriction::Failed.hook().is_some());
}

#[test]
fn a_failed_ruleset_refuses_to_start_the_child() {
    let mut cmd = std::process::Command::new("true");
    Restriction::Failed.apply_std(&mut cmd);
    let error = cmd.status().unwrap_err();
    assert_eq!(error.raw_os_error(), Some(libc::EACCES));
}

/// Production source lines of every runtime `.rs` file outside `src/sandbox/`
/// and test-only files, as `(path:line, text)`. A `#[cfg(test)]` module is
/// skipped up to its closing brace at the same indentation, so a nested test
/// module does not hide the production code after it.
fn production_lines() -> Vec<(String, String)> {
    fn is_test_mod(line: &str) -> bool {
        let line = line.trim_start();
        ["mod ", "pub mod ", "pub(crate) mod ", "pub(super) mod "]
            .iter()
            .any(|prefix| line.starts_with(prefix))
    }
    fn visit(dir: &Path, out: &mut Vec<(String, String)>) {
        for entry in std::fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                if path.file_name().is_some_and(|name| name == "sandbox") {
                    continue;
                }
                visit(&path, out);
                continue;
            }
            let name = path.file_name().unwrap().to_string_lossy().into_owned();
            if !name.ends_with(".rs") || name == "tests.rs" || name.starts_with("test_") {
                continue;
            }
            let text = std::fs::read_to_string(&path).unwrap();
            let lines: Vec<&str> = text.lines().collect();
            let mut index = 0;
            while index < lines.len() {
                let line = lines[index];
                if line.trim() == "#[cfg(test)]"
                    && lines.get(index + 1).is_some_and(|l| is_test_mod(l))
                {
                    let module = lines[index + 1];
                    if !module.trim_end().ends_with('{') {
                        // `mod tests;` lives in its own file, skipped by name.
                        index += 2;
                        continue;
                    }
                    let indent = &module[..module.len() - module.trim_start().len()];
                    let close = format!("{indent}}}");
                    index += 2;
                    while index < lines.len() && lines[index] != close {
                        index += 1;
                    }
                    index += 1;
                    continue;
                }
                out.push((
                    format!("{}:{}", path.display(), index + 1),
                    line.to_string(),
                ));
                index += 1;
            }
        }
    }
    let mut out = Vec::new();
    visit(&Path::new(env!("CARGO_MANIFEST_DIR")).join("src"), &mut out);
    out
}

/// Production code reaches git only through [`git_command`] or
/// [`tokio_git_command`], so every hook and fsmonitor runs in the tool domain.
#[test]
fn no_production_git_bypasses_the_sandbox() {
    let offenders: Vec<String> = production_lines()
        .into_iter()
        .filter(|(_, line)| line.contains("Command::new(\"git\")"))
        .map(|(place, _)| place)
        .collect();
    assert!(
        offenders.is_empty(),
        "use crate::sandbox::git_command(): {offenders:?}"
    );
}

/// Every production child goes through a [`Restriction`] (`apply_std`,
/// `apply_tokio` or `hook`), whose pre_exec hook also runs the docker group
/// fence. A spawn that skips it keeps the daemon socket's group and reaches
/// the daemon past the filtering proxy. The check looks for one of those calls
/// between the constructor and the line that starts the child.
#[test]
fn every_production_spawn_goes_through_the_sandbox_hook() {
    // Sites that start no child of the runtime, each with the reason.
    const ALLOWED: &[(&str, &str)] = &[
        // PID 1 host setup tools run before any workload exists.
        ("src/init/mod.rs", "Command::new(path)"),
        // PID 1 forwards a direct child command without a workload sandbox.
        ("src/init/mod.rs", "Command::new(&options.command[0])"),
        // PID 1 creates the runtime child with its explicit privilege-drop hook.
        (
            "src/init/spawn.rs",
            "Command::new(\"/usr/local/bin/runtime-home\")",
        ),
        // The root prepare script configures the host before the runtime starts.
        ("src/init/prepare.rs", "Command::new(script)"),
    ];
    let lines = production_lines();
    let mut offenders = Vec::new();
    for (index, (place, line)) in lines.iter().enumerate() {
        let constructs = ["Command::new(", "PtyCommand::new(", "CommandBuilder::new("]
            .iter()
            .any(|pattern| line.contains(pattern));
        if !constructs {
            continue;
        }
        if ALLOWED
            .iter()
            .any(|(file, code)| place.contains(file) && line.contains(code))
        {
            continue;
        }
        let file = place.rsplit_once(':').unwrap().0;
        let fenced = lines[index..]
            .iter()
            .take(60)
            .take_while(|(next, _)| next.rsplit_once(':').unwrap().0 == file)
            .map(|(_, text)| text.as_str())
            .scan(false, |started, text| {
                if *started {
                    return None;
                }
                *started = [".spawn(", ".exec(", ".output(", ".status("]
                    .iter()
                    .any(|start| text.contains(start));
                Some(text)
            })
            .any(|text| {
                [".apply_tokio(", ".apply_std(", ".hook()"]
                    .iter()
                    .any(|call| text.contains(call))
            });
        if !fenced {
            offenders.push(place.clone());
        }
    }
    assert!(
        offenders.is_empty(),
        "apply a crate::sandbox Restriction (or use sandbox::tool_command) before spawning: {offenders:?}"
    );
}

fn helper_spec(fence: crate::process_hardening::FencePlan) -> exec_helper::Spec {
    exec_helper::Spec {
        landlock: Some(exec_helper::LandlockSpec {
            repos_dir: "/home/u/repos".into(),
            protected: vec!["/home/u/repos/runtime".into(), "/mnt/alias dir/--".into()],
        }),
        fence,
    }
}

#[test]
fn helper_argv_round_trips() {
    use crate::process_hardening::FencePlan;
    for fence in [
        FencePlan::NoNewPrivs,
        FencePlan::Clear { setgroups: None },
        FencePlan::Clear {
            setgroups: Some(vec![]),
        },
        FencePlan::Clear {
            setgroups: Some(vec![1000, 4]),
        },
    ] {
        let spec = helper_spec(fence);
        let mut args = exec_helper::encode(&spec);
        assert_eq!(args.remove(0), exec_helper::HELPER_ARG);
        args.extend(["git".into(), "-C".into(), "--".into(), "--x".into()]);
        let parsed = exec_helper::parse(args).unwrap();
        assert_eq!(parsed.spec, spec);
        assert_eq!(parsed.program, "git");
        assert_eq!(parsed.args, ["-C", "--", "--x"]);
    }
    let unconfined = exec_helper::Spec {
        landlock: None,
        fence: crate::process_hardening::FencePlan::NoNewPrivs,
    };
    let mut args = exec_helper::encode(&unconfined);
    args.remove(0);
    args.push("git".into());
    assert_eq!(exec_helper::parse(args).unwrap().spec, unconfined);
}

#[test]
fn helper_argv_errors_are_refused() {
    let parse = |args: &[&str]| exec_helper::parse(args.iter().map(Into::into).collect());
    for bad in [
        &["--fence", "nnp", "git"][..],
        &["--fence", "nnp", "--"],
        &["--", "git"],
        &["--fence", "sometimes", "--", "git"],
        &["--fence", "nnp", "--group", "4", "--", "git"],
        &["--fence", "groups", "--group", "x", "--", "git"],
        &["--repos", "/r", "--fence", "nnp", "--", "git"],
        &["--protected", "/r/runtime", "--fence", "nnp", "--", "git"],
        &["--fence", "nnp", "--verbose", "--", "git"],
        &["--fence"],
    ] {
        assert!(parse(bad).is_err(), "accepted {bad:?}");
    }
}

#[test]
fn git_starts_through_the_helper_when_one_is_set() {
    use crate::process_hardening::FencePlan;
    let plain = git_command_with(None, None, FencePlan::NoNewPrivs);
    assert_eq!(plain.get_program(), "git");

    let (_temp, layout) = tree();
    let sandbox = Sandbox::new(layout.clone());
    let helper = Path::new("/proc/self/exe");
    let wrapped = git_command_with(Some(helper), Some(&sandbox), FencePlan::NoNewPrivs);
    assert_eq!(wrapped.get_program(), helper);
    let (program, args) = exec_helper::unwrap(&wrapped).unwrap();
    assert_eq!((program, args.len()), (OsStr::new("git"), 0));
    let spec = exec_helper::spec_for(Some(&sandbox), FencePlan::NoNewPrivs).unwrap();
    assert_eq!(
        spec.landlock.is_some(),
        sandbox.abi().is_some(),
        "Landlock rides along only when enforced"
    );
    if let Some(landlock) = spec.landlock {
        assert_eq!(landlock.protected, layout.protected());
        assert_eq!(landlock.repos_dir, layout.repos_dir());
    }
    assert!(exec_helper::unwrap(&plain).is_none());
    // Runtime git never takes optional index locks an agent's commit could hit.
    for cmd in [&plain, &wrapped] {
        assert!(cmd
            .get_envs()
            .any(|(k, v)| k == "GIT_OPTIONAL_LOCKS" && v == Some(OsStr::new("0"))));
    }
}

/// A fence that must drop the socket group but lacks `CAP_SETGID` refuses
/// git with the helper set too: spawn errors with EACCES.
#[test]
fn a_refusing_fence_keeps_git_from_starting_through_the_helper() {
    use crate::process_hardening::FencePlan;
    assert!(exec_helper::spec_for(None, FencePlan::Refuse).is_none());
    let mut cmd = git_command_with(Some(Path::new("/proc/self/exe")), None, FencePlan::Refuse);
    cmd.arg("--version");
    if cfg!(target_os = "linux") {
        let error = cmd.status().unwrap_err();
        assert_eq!(error.raw_os_error(), Some(libc::EACCES));
    }
}
