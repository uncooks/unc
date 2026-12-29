use std::path::{Path, PathBuf};
use std::time::Duration;

use super::*;
use crate::git_transport::test_forge::{
    commit_on, git, seed_repo, Event, ForgeOptions, TestForge, TOKEN,
};
use crate::git_transport::{clone_bare_controlled, fetch_controlled, Credential, RetryPolicy};
use crate::repo::{push_branch_with_permission, PushTarget};

const FAST: RetryPolicy = RetryPolicy {
    attempts: 1,
    backoffs: &[],
};

const LONG: Duration = Duration::from_secs(60);

/// A forge repo, the runtime's bare clone of it and a coordinator-style
/// worktree on `feature` whose committed `.githooks/pre-push` is active
/// through a relative `core.hooksPath`.
struct Fixture {
    forge: TestForge,
    _dir: tempfile::TempDir,
    bare: PathBuf,
    worktree: PathBuf,
    /// Where the hook writes what it saw; outside the worktree.
    seen: tempfile::TempDir,
}

impl Fixture {
    fn new() -> Self {
        let forge = TestForge::start(ForgeOptions::default());
        seed_repo(&forge, "repo");
        let dir = tempfile::tempdir().unwrap();
        let bare = dir.path().join("clone.git");
        clone_bare_controlled(
            &bare,
            &forge.url("repo"),
            &Credential::Token {
                token: TOKEN.into(),
                auth_scheme: crate::types::GitAuthScheme::GithubToken,
            },
            FAST,
            None,
        )
        .result
        .expect("clone");
        let worktree = dir.path().join("worktrees").join("7");
        git(
            &bare,
            &[
                "worktree",
                "add",
                "-q",
                worktree.to_str().unwrap(),
                "feature",
            ],
        );
        git(&worktree, &["config", "core.hooksPath", ".githooks"]);
        let seen = tempfile::tempdir().unwrap();
        Self {
            forge,
            _dir: dir,
            bare,
            worktree,
            seen,
        }
    }

    fn target(&self) -> PushTarget {
        PushTarget::token(
            &self.forge.url("repo"),
            TOKEN,
            Some(crate::types::GitAuthScheme::GithubToken),
        )
    }

    /// Write `.githooks/pre-push` (`body` after a recording prologue) and
    /// commit it with new work. Returns the new head.
    fn hook(&self, body: &str) -> String {
        let seen = self.seen.path().display();
        let script = format!(
            "#!/bin/sh\n\
             printf '%s\\n' \"$@\" > {seen}/argv\n\
             cat > {seen}/stdin\n\
             cat /proc/$$/environ > {seen}/environ\n\
             cat /proc/$$/cmdline > {seen}/cmdline\n\
             {body}\n"
        );
        self.write_hook(&script, 0o755)
    }

    fn write_hook(&self, script: &str, mode: u32) -> String {
        use std::os::unix::fs::PermissionsExt;
        let dir = self.worktree.join(".githooks");
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("pre-push");
        std::fs::write(&path, script).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(mode)).unwrap();
        self.commit("hook and work")
    }

    fn commit(&self, message: &str) -> String {
        std::fs::write(self.worktree.join("work.txt"), message).unwrap();
        git(&self.worktree, &["add", "-A"]);
        git(
            &self.worktree,
            &["commit", "-q", "--no-verify", "-m", message],
        );
        git(&self.worktree, &["rev-parse", "HEAD"])
    }

    fn seen(&self, name: &str) -> Option<String> {
        std::fs::read(self.seen.path().join(name))
            .ok()
            .map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
    }

    fn forge_feature(&self) -> Option<String> {
        git2::Repository::open_bare(self.forge.repo_path("repo"))
            .unwrap()
            .refname_to_id("refs/heads/feature")
            .ok()
            .map(|oid| oid.to_string())
    }

    fn receive_pack_posts(&self) -> usize {
        self.forge
            .events()
            .iter()
            .filter(|event| {
                matches!(event, Event::Served { method, path, .. }
                    if method == "POST" && path.contains("git-receive-pack"))
            })
            .count()
    }

    /// The runtime's sequence: find and pin, run the hook, push the pin.
    fn checked_push(&self, timeout: Duration) -> Result<String, WorktreeCliError> {
        let target = self.target();
        let pin = match prepare_with_expected(&self.worktree, &self.bare, &target, "feature", None)?
        {
            Some(check) => {
                run(
                    &check,
                    &self.worktree,
                    &target.url,
                    "feature",
                    timeout,
                    None,
                )?;
                Some(check.pin)
            }
            None => None,
        };
        push_branch_with_permission(&self.bare, &target, "feature", pin, None, None, None, None)
    }
}

fn tracking_ref(bare: &Path) -> Option<String> {
    git2::Repository::open_bare(bare)
        .unwrap()
        .refname_to_id("refs/remotes/origin/feature")
        .ok()
        .map(|oid| oid.to_string())
}

#[test]
fn a_passing_hook_gets_standard_input_and_no_credential() {
    let fx = Fixture::new();
    let remote_before = fx.forge_feature().unwrap();
    assert_eq!(tracking_ref(&fx.bare), None, "clone makes no tracking refs");
    let head = fx.hook("exit 0");

    assert_eq!(fx.checked_push(LONG).expect("push"), head);
    assert_eq!(fx.forge_feature(), Some(head.clone()));

    let url = fx.target().url;
    assert!(!url.contains(TOKEN));
    assert_eq!(fx.seen("argv").unwrap(), format!("origin\n{url}\n"));
    // No tracking ref, yet the hook is told the remote's real value.
    assert_eq!(
        fx.seen("stdin").unwrap(),
        format!("refs/heads/feature {head} refs/heads/feature {remote_before}\n")
    );
    let environ = fx.seen("environ").unwrap();
    let cmdline = fx.seen("cmdline").unwrap();
    assert!(!environ.contains(TOKEN), "token in hook environ");
    assert!(!cmdline.contains(TOKEN), "token in hook cmdline");
    assert!(
        !environ.split('\0').any(|var| var.starts_with("GIT_")),
        "GIT_* reached the hook: {environ:?}"
    );
}

#[test]
fn a_failing_hook_blocks_the_push_and_reports_its_output() {
    let fx = Fixture::new();
    let before = fx.forge_feature();
    fx.hook("echo 'lint failed: src/a.rs:3' >&2\nexit 3");

    let error = fx.checked_push(LONG).expect_err("hook rejects").to_string();
    assert!(
        error.contains("pre-push hook rejected the push (exit 3)"),
        "{error}"
    );
    assert!(error.contains("lint failed: src/a.rs:3"), "{error}");
    assert_eq!(fx.forge_feature(), before);
    assert_eq!(
        fx.receive_pack_posts(),
        0,
        "no push request reached the forge"
    );
}

#[test]
fn no_hook_or_a_non_executable_hook_lets_the_push_proceed() {
    let fx = Fixture::new();
    let head = fx.commit("no hook yet");
    assert_eq!(resolve_hook(&fx.worktree, "pre-push").unwrap(), None);
    assert_eq!(fx.checked_push(LONG).expect("push"), head);

    let marker = fx.seen.path().join("ran");
    let head = fx.write_hook(
        &format!("#!/bin/sh\ntouch {}\nexit 1\n", marker.display()),
        0o644,
    );
    assert_eq!(resolve_hook(&fx.worktree, "pre-push").unwrap(), None);
    assert_eq!(fx.checked_push(LONG).expect("push"), head);
    assert!(!marker.exists(), "a non-executable hook ran");
    assert_eq!(fx.forge_feature(), Some(head));
}

#[test]
fn a_hook_path_resolves_through_relative_core_hooks_path() {
    let fx = Fixture::new();
    fx.hook("exit 0");
    assert_eq!(
        resolve_hook(&fx.worktree, "pre-push").unwrap(),
        Some(fx.worktree.join(".githooks/pre-push"))
    );
}

#[test]
fn a_verbose_hook_is_drained_while_it_runs_and_keeps_the_tail() {
    let fx = Fixture::new();
    // ~300 KiB, far past a pipe's 64 KiB capacity.
    let head = fx.hook("i=0; while [ $i -lt 3000 ]; do echo \"line $i $(printf '%080d' 0)\"; i=$((i+1)); done; echo END-OF-TESTS; exit 0");
    assert_eq!(fx.checked_push(LONG).expect("verbose hook passes"), head);

    fx.hook("i=0; while [ $i -lt 3000 ]; do echo \"line $i $(printf '%080d' 0)\"; i=$((i+1)); done; echo FAILED-SUMMARY; exit 1");
    let error = fx.checked_push(LONG).expect_err("hook fails").to_string();
    assert!(
        error.contains("[output truncated to the last 16384 bytes]"),
        "{error}"
    );
    assert!(error.trim_end().ends_with("FAILED-SUMMARY"), "{error}");
    assert!(error.len() < OUTPUT_TAIL_BYTES + 512, "{}", error.len());
}

#[cfg(target_os = "linux")]
#[test]
fn a_hook_and_its_children_run_at_the_workload_nice() {
    let fx = Fixture::new();
    let nice_file = fx.seen.path().join("nice");
    // awk is a child of the hook and reports its own nice (field 19).
    fx.hook(&format!(
        "awk '{{print $19}}' /proc/self/stat > {}",
        nice_file.display()
    ));
    fx.checked_push(LONG).expect("push");
    assert_eq!(
        std::fs::read_to_string(&nice_file).unwrap().trim(),
        crate::priority::WORKLOAD_NICE.to_string()
    );
}

#[test]
fn a_hook_past_its_timeout_is_killed_with_its_children() {
    let fx = Fixture::new();
    let before = fx.forge_feature();
    let pid_file = fx.seen.path().join("grandchild");
    fx.hook(&format!(
        "sleep 1000 &\necho $! > {}\nsleep 1000",
        pid_file.display()
    ));

    let error = fx
        .checked_push(Duration::from_secs(1))
        .expect_err("times out")
        .to_string();
    assert!(
        error.contains("pre-push hook timed out after 1s"),
        "{error}"
    );
    let pid: i32 = std::fs::read_to_string(&pid_file)
        .unwrap()
        .trim()
        .parse()
        .unwrap();
    let mut alive = true;
    for _ in 0..100 {
        alive = nix::sys::signal::kill(nix::unistd::Pid::from_raw(pid), None).is_ok();
        if !alive {
            break;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    assert!(!alive, "the hook's background child survived");
    assert_eq!(fx.forge_feature(), before);
}

#[test]
fn a_branch_moved_during_the_hook_is_not_pushed() {
    let fx = Fixture::new();
    let before = fx.forge_feature();
    fx.hook(
        "git -c user.name=t -c user.email=t@example.com commit -q --allow-empty --no-verify -m sneaked\nexit 0",
    );

    let error = fx.checked_push(LONG).expect_err("moved").to_string();
    assert!(error.contains("moved during pre-push hook"), "{error}");
    assert_eq!(fx.forge_feature(), before);
}

#[test]
fn a_remote_moved_during_the_hook_fails_the_lease() {
    let fx = Fixture::new();
    let forge_bare = fx.forge.repo_path("repo");
    let other = commit_on(&forge_bare, "main", "elsewhere");
    fx.hook(&format!(
        "git -C {} update-ref refs/heads/feature {other}\nexit 0",
        forge_bare.display()
    ));

    let error = fx.checked_push(LONG).expect_err("stale").to_string();
    assert!(error.contains("stale lease"), "{error}");
    assert_eq!(fx.forge_feature(), Some(other));
}

#[test]
fn a_stale_tracking_ref_for_a_deleted_remote_branch_reads_as_absent() {
    let fx = Fixture::new();
    fetch_controlled(
        &fx.bare,
        &fx.forge.url("repo"),
        &Credential::Token {
            token: TOKEN.into(),
            auth_scheme: crate::types::GitAuthScheme::GithubToken,
        },
        FAST,
        None,
    )
    .result
    .expect("fetch");
    let cached = tracking_ref(&fx.bare).expect("tracking ref after fetch");
    git(
        &fx.forge.repo_path("repo"),
        &["update-ref", "-d", "refs/heads/feature"],
    );
    let head = fx.hook("exit 0");

    assert_eq!(fx.checked_push(LONG).expect("recreates"), head);
    let zeros = "0".repeat(40);
    assert_eq!(
        fx.seen("stdin").unwrap(),
        format!("refs/heads/feature {head} refs/heads/feature {zeros}\n"),
        "the cached {cached} must not reach the hook"
    );
    assert_eq!(fx.forge_feature(), Some(head));
}

#[test]
fn a_branch_created_remotely_during_the_hook_fails_an_absent_lease() {
    let fx = Fixture::new();
    let forge_bare = fx.forge.repo_path("repo");
    git(&forge_bare, &["update-ref", "-d", "refs/heads/feature"]);
    let main = git(&forge_bare, &["rev-parse", "refs/heads/main"]);
    fx.hook(&format!(
        "git -C {} update-ref refs/heads/feature {main}\nexit 0",
        forge_bare.display()
    ));

    let error = fx.checked_push(LONG).expect_err("stale").to_string();
    assert!(error.contains("expected it absent"), "{error}");
    assert_eq!(fx.forge_feature(), Some(main));
}

#[test]
fn stdin_line_uses_zeros_for_an_absent_remote() {
    let head = Oid::from_str("1111111111111111111111111111111111111111").unwrap();
    assert_eq!(
        stdin_line("b", PushPin { head, remote: None }),
        format!("refs/heads/b {head} refs/heads/b {}\n", "0".repeat(40))
    );
}

#[test]
fn explicit_remote_head_lease_survives_hook_remote_movement() {
    let fx = Fixture::new();
    let expected = fx.forge_feature().unwrap();
    fx.hook("exit 0");
    let target = fx.target();
    let check = prepare_with_expected(&fx.worktree, &fx.bare, &target, "feature", Some(&expected))
        .unwrap()
        .unwrap();
    assert_eq!(
        stdin_line("feature", check.pin).split_whitespace().last(),
        Some(expected.as_str())
    );
    run(&check, &fx.worktree, &target.url, "feature", LONG, None).unwrap();
    let moved = commit_on(
        &fx.forge.repo_path("repo"),
        "feature",
        "external during hook",
    );
    let error = push_branch_with_permission(
        &fx.bare,
        &target,
        "feature",
        Some(check.pin),
        Some(&expected),
        None,
        None,
        None,
    )
    .unwrap_err();
    assert!(
        matches!(error, WorktreeCliError::ExpectedRemoteHeadMoved { actual: Some(ref actual), .. } if actual == &moved),
        "{error:?}"
    );
    assert_eq!(fx.forge_feature().unwrap(), moved);
    let error = prepare_with_expected(&fx.worktree, &fx.bare, &target, "feature", Some(&expected))
        .unwrap_err();
    assert_eq!(
        error.error_class(),
        crate::types::ErrorClass::RemoteHeadMoved
    );
}
