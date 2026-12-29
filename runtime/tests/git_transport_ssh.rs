//! SSH push with an in-memory key, against a loopback SSH forge.
//!
//! The forge (russh) accepts public-key auth for one ed25519 key and runs
//! `git-upload-pack` / `git-receive-pack` on its bare repository. This binary
//! is its own process, so it points `HOME` at a directory holding a hostile
//! `~/.ssh/config` and `~/.gitconfig`; the runtime bare clone also carries
//! hostile hooks. None of them may run.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use russh::keys::ssh_key;
use russh::server::{Auth, Msg, Server as _, Session};
use russh::{Channel, ChannelId};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use unc_runtime::git_transport;
use unc_runtime::repo::{self, PushTarget, SshHostPins};
use unc_runtime::safe_remove::PinnedRoot;

fn git(dir: &Path, args: &[&str]) -> String {
    let output = std::process::Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(args)
        .env("GIT_AUTHOR_NAME", "t")
        .env("GIT_AUTHOR_EMAIL", "t@example.com")
        .env("GIT_COMMITTER_NAME", "t")
        .env("GIT_COMMITTER_EMAIL", "t@example.com")
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8_lossy(&output.stdout).trim().to_string()
}

fn keygen(dir: &Path, name: &str) -> Option<(String, String)> {
    let path = dir.join(name);
    let status = std::process::Command::new("ssh-keygen")
        .args(["-q", "-t", "ed25519", "-N", "", "-C", name, "-f"])
        .arg(&path)
        .status()
        .ok()?;
    assert!(status.success());
    Some((
        std::fs::read_to_string(&path).unwrap(),
        std::fs::read_to_string(path.with_extension("pub")).unwrap(),
    ))
}

#[derive(Clone)]
struct Forge {
    root: PathBuf,
    accepted: ssh_key::PublicKey,
    auth_log: Arc<Mutex<Vec<String>>>,
    services: Arc<Mutex<Vec<String>>>,
    stall_write: Arc<std::sync::atomic::AtomicBool>,
}

struct Conn {
    forge: Forge,
    stdins: HashMap<ChannelId, tokio::process::ChildStdin>,
}

impl russh::server::Server for Forge {
    type Handler = Conn;
    fn new_client(&mut self, _: Option<std::net::SocketAddr>) -> Conn {
        Conn {
            forge: self.clone(),
            stdins: HashMap::new(),
        }
    }
}

impl russh::server::Handler for Conn {
    type Error = russh::Error;

    async fn auth_publickey(
        &mut self,
        user: &str,
        key: &ssh_key::PublicKey,
    ) -> Result<Auth, Self::Error> {
        let accepted = key.key_data() == self.forge.accepted.key_data();
        self.forge.auth_log.lock().unwrap().push(format!(
            "{user}:{}",
            if accepted { "accepted" } else { "rejected" }
        ));
        Ok(if accepted {
            Auth::Accept
        } else {
            Auth::reject()
        })
    }

    async fn channel_open_session(
        &mut self,
        _channel: Channel<Msg>,
        reply: russh::server::ChannelOpenHandle,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        reply.accept().await;
        Ok(())
    }

    async fn exec_request(
        &mut self,
        channel: ChannelId,
        data: &[u8],
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        let command = String::from_utf8_lossy(data).to_string();
        let (program, path) = command.split_once(' ').unwrap_or((&command, ""));
        let name = path.trim_matches('\'').trim_start_matches('/');
        if !matches!(program, "git-upload-pack" | "git-receive-pack") || name.contains("..") {
            session.channel_failure(channel)?;
            return Ok(());
        }
        self.forge.services.lock().unwrap().push(program.to_owned());
        if program == "git-receive-pack" && self.forge.stall_write.swap(false, Ordering::SeqCst) {
            session.channel_success(channel)?;
            return Ok(());
        }
        let mut child = tokio::process::Command::new(program)
            .arg(self.forge.root.join(name))
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null())
            .spawn()
            .expect("spawn pack service");
        self.stdins.insert(channel, child.stdin.take().unwrap());
        let mut stdout = child.stdout.take().unwrap();
        let handle = session.handle();
        session.channel_success(channel)?;
        tokio::spawn(async move {
            let mut buf = vec![0u8; 32 * 1024];
            loop {
                match stdout.read(&mut buf).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        if handle.data(channel, buf[..n].to_vec()).await.is_err() {
                            break;
                        }
                    }
                }
            }
            let code = child.wait().await.ok().and_then(|s| s.code()).unwrap_or(1);
            let _ = handle.exit_status_request(channel, code as u32).await;
            let _ = handle.eof(channel).await;
            let _ = handle.close(channel).await;
        });
        Ok(())
    }

    async fn data(
        &mut self,
        channel: ChannelId,
        data: &[u8],
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        if let Some(stdin) = self.stdins.get_mut(&channel) {
            let _ = stdin.write_all(data).await;
        }
        Ok(())
    }

    async fn channel_eof(
        &mut self,
        channel: ChannelId,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        self.stdins.remove(&channel);
        Ok(())
    }
}

#[test]
fn ssh_push_authenticates_from_memory_and_runs_no_repo_or_ssh_config_code() {
    let keys = tempfile::tempdir().unwrap();
    let Some((private, public)) = keygen(keys.path(), "accepted") else {
        eprintln!("skipped: ssh-keygen not installed");
        return;
    };
    let (other_private, _) = keygen(keys.path(), "other").unwrap();
    let (host_private, _) = keygen(keys.path(), "host").unwrap();

    // Hostile HOME: ssh config that would run commands, and a git config
    // that would run a credential helper and hooks.
    let home = tempfile::tempdir().unwrap();
    let markers = tempfile::tempdir().unwrap();
    let marker = |name: &str| markers.path().join(name);
    std::fs::create_dir_all(home.path().join(".ssh")).unwrap();
    std::fs::write(
        home.path().join(".ssh/config"),
        format!(
            "Host *\n  ProxyCommand sh -c 'touch {}; exec nc %h %p'\n  PermitLocalCommand yes\n  LocalCommand touch {}\n",
            marker("proxy-command").display(),
            marker("local-command").display()
        ),
    )
    .unwrap();
    std::fs::write(
        home.path().join(".gitconfig"),
        format!(
            "[core]\n\tsshCommand = sh -c 'touch {}'\n[credential]\n\thelper = \"!touch {}\"\n",
            marker("ssh-command").display(),
            marker("global-helper").display()
        ),
    )
    .unwrap();

    // Forge repository with `main` and `feature`.
    let forge_root = tempfile::tempdir().unwrap();
    let work = tempfile::tempdir().unwrap();
    git(work.path(), &["init", "-q", "-b", "main"]);
    std::fs::write(work.path().join("README"), "seed\n").unwrap();
    git(work.path(), &["add", "README"]);
    git(work.path(), &["commit", "-q", "-m", "seed"]);
    git(work.path(), &["branch", "feature"]);
    let forge_repo = forge_root.path().join("repo.git");
    git(
        forge_root.path(),
        &[
            "clone",
            "-q",
            "--bare",
            work.path().to_str().unwrap(),
            forge_repo.to_str().unwrap(),
        ],
    );

    // Runtime bare clone (local transport) with a new commit on `feature`,
    // extra refs a matching push would carry, and hostile hooks/config.
    let runtime_dir = tempfile::tempdir().unwrap();
    let bare = runtime_dir.path().join("clone.git");
    git(
        runtime_dir.path(),
        &[
            "clone",
            "-q",
            "--bare",
            forge_repo.to_str().unwrap(),
            bare.to_str().unwrap(),
        ],
    );
    let hooks = markers.path().join("hooks");
    std::fs::create_dir_all(&hooks).unwrap();
    for hook in ["pre-push", "reference-transaction", "post-update"] {
        for dir in [hooks.clone(), bare.join("hooks")] {
            std::fs::create_dir_all(&dir).unwrap();
            let path = dir.join(hook);
            std::fs::write(
                &path,
                format!("#!/bin/sh\ntouch {}\n", marker(hook).display()),
            )
            .unwrap();
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
    }
    git(
        &bare,
        &["config", "core.hooksPath", hooks.to_str().unwrap()],
    );
    git(
        &bare,
        &["config", "remote.origin.push", "refs/heads/*:refs/heads/*"],
    );
    git(&bare, &["config", "push.default", "matching"]);
    let work2 = tempfile::tempdir().unwrap();
    git(
        work2.path(),
        &[
            "clone",
            "-q",
            "-b",
            "feature",
            forge_repo.to_str().unwrap(),
            ".",
        ],
    );
    std::fs::write(work2.path().join("agent.txt"), "agent work\n").unwrap();
    git(work2.path(), &["add", "agent.txt"]);
    git(work2.path(), &["commit", "-q", "-m", "agent work"]);
    let head = git(work2.path(), &["rev-parse", "HEAD"]);
    git(
        work2.path(),
        &[
            "push",
            "-q",
            bare.to_str().unwrap(),
            "HEAD:refs/heads/feature",
            "HEAD:refs/heads/other",
        ],
    );
    // That fixture push ran the planted hooks; clear their markers.
    for entry in std::fs::read_dir(markers.path()).unwrap().flatten() {
        if entry.file_type().unwrap().is_file() {
            std::fs::remove_file(entry.path()).unwrap();
        }
    }
    let main_before = git(&forge_repo, &["rev-parse", "refs/heads/main"]);
    // Fixture setup is done; from here on HOME is hostile.
    // SAFETY: single test in this binary, no other thread reads HOME now.
    unsafe { std::env::set_var("HOME", home.path()) };

    // Loopback SSH forge on an ephemeral port.
    let auth_log = Arc::new(Mutex::new(Vec::new()));
    let services = Arc::new(Mutex::new(Vec::<String>::new()));
    let stall_write = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let mut forge = Forge {
        root: forge_root.path().to_path_buf(),
        accepted: ssh_key::PublicKey::from_openssh(public.trim()).unwrap(),
        auth_log: auth_log.clone(),
        services: services.clone(),
        stall_write: stall_write.clone(),
    };
    let runtime = tokio::runtime::Runtime::new().unwrap();
    let listener = runtime
        .block_on(tokio::net::TcpListener::bind("127.0.0.1:0"))
        .unwrap();
    let port = listener.local_addr().unwrap().port();
    let host_key = russh::keys::PrivateKey::from_openssh(&host_private).unwrap();
    let fingerprint = host_key.public_key().fingerprint(ssh_key::HashAlg::Sha256);
    let config = Arc::new(russh::server::Config {
        auth_rejection_time: Duration::from_millis(1),
        auth_rejection_time_initial: Some(Duration::ZERO),
        keys: vec![host_key],
        ..Default::default()
    });
    runtime.spawn(async move {
        let _ = forge.run_on_socket(config, &listener).await;
    });
    let url = format!("ssh://git@127.0.0.1:{port}/repo.git");

    let authority = format!("127.0.0.1:{port}");
    let root = PinnedRoot::admit(runtime_dir.path(), false).unwrap();
    let proof: repo::VerifyPushStore = Arc::new(|| Ok(()));
    let missing = SshHostPins::load(&root).unwrap();
    assert!(PushTarget::ssh_pinned_url(&url, &private, &missing, proof.clone()).is_err());
    let pins_path = runtime_dir
        .path()
        .join(".unc-repo-stores/ssh-host-keys.json");
    std::fs::create_dir(pins_path.parent().unwrap()).unwrap();
    let set_pins = |pins: serde_json::Value| {
        use std::io::Write as _;
        use std::os::unix::fs::OpenOptionsExt as _;
        std::fs::OpenOptions::new()
            .create(true)
            .truncate(true)
            .write(true)
            .mode(0o600)
            .open(&pins_path)
            .unwrap()
            .write_all(pins.to_string().as_bytes())
            .unwrap();
        SshHostPins::load(&root).unwrap()
    };
    let other_port = if port == 22 { 23 } else { 22 };
    let wrong_port = set_pins(
        serde_json::json!({ format!("127.0.0.1:{other_port}"): [fingerprint.to_string()] }),
    );
    assert!(PushTarget::ssh_pinned_url(&url, &private, &wrong_port, proof.clone()).is_err());
    let mismatched = set_pins(
        serde_json::json!({ &authority: ["SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"] }),
    );
    let target = PushTarget::ssh_pinned_url(&url, &private, &mismatched, proof.clone()).unwrap();
    let refused = repo::remote_branch_head(&bare, &target, "feature").unwrap_err();
    assert!(
        refused.to_string().contains("host key") || refused.to_string().contains("hostkey"),
        "{refused}"
    );
    assert!(
        auth_log.lock().unwrap().is_empty(),
        "host pin must precede auth"
    );
    let pins = set_pins(serde_json::json!({ &authority: [fingerprint.to_string()] }));
    let target = PushTarget::ssh_pinned_url(&url, &private, &pins, proof.clone()).unwrap();
    let bad_key = PushTarget::ssh_pinned_url(&url, &other_private, &pins, proof.clone()).unwrap();

    // The transport cannot start a pinned SSH push without a final check.
    services.lock().unwrap().clear();
    let ungated =
        repo::push_branch_with_permission(&bare, &target, "feature", None, None, None, None, None)
            .unwrap_err();
    assert_eq!(
        ungated.error_class(),
        unc_runtime::types::ErrorClass::PermissionDenied
    );
    assert!(services.lock().unwrap().is_empty());

    // A key the forge does not know fails authentication before asking permission.
    let unexpected =
        |_| panic!("final permission requested without an authenticated advertisement");
    let rejected = repo::push_branch_with_permission(
        &bare,
        &bad_key,
        "feature",
        None,
        None,
        None,
        None,
        Some(&unexpected),
    );
    assert!(rejected.is_err(), "unknown key must not authenticate");
    assert_eq!(
        git(&forge_repo, &["rev-parse", "refs/heads/feature"]),
        git(&forge_repo, &["rev-parse", "refs/heads/main"])
    );

    let expected = git(&forge_repo, &["rev-parse", "refs/heads/feature"]);
    let tree = git(&forge_repo, &["rev-parse", "feature^{tree}"]);
    let moved = git(
        &forge_repo,
        &[
            "commit-tree",
            &tree,
            "-p",
            &expected,
            "-m",
            "external SSH movement",
        ],
    );
    git(&forge_repo, &["update-ref", "refs/heads/feature", &moved]);
    let error = repo::push_branch_with_permission(
        &bare,
        &target,
        "feature",
        None,
        Some(&expected),
        None,
        None,
        Some(&|_| panic!("final permission requested for a failed lease")),
    )
    .unwrap_err();
    assert_eq!(
        error.error_class(),
        unc_runtime::types::ErrorClass::RemoteHeadMoved
    );
    assert!(error.to_string().starts_with("ExpectedRemoteRefMoved:"));
    assert_eq!(
        git(&forge_repo, &["rev-parse", "refs/heads/feature"]),
        moved
    );
    // On a no-hook push, only a non-mutating upload-pack advertisement
    // precedes the final permission, even when the remote has extra refs.
    let read_only_service = ["git-upload-pack"];
    git(&forge_repo, &["update-ref", "refs/tags/foreign", &moved]);
    let refs_before = git(
        &bare,
        &["for-each-ref", "--format=%(refname) %(objectname)"],
    );
    let calls = AtomicUsize::new(0);
    let refuse = |_| {
        assert_eq!(calls.fetch_add(1, Ordering::SeqCst), 0);
        assert_eq!(services.lock().unwrap().as_slice(), read_only_service);
        Err(unc_runtime::types::WorktreeCliError::PermissionDenied(
            "known route conflict".into(),
        ))
    };
    services.lock().unwrap().clear();
    let error = repo::push_branch_with_permission(
        &bare,
        &target,
        "feature",
        None,
        Some(&moved),
        None,
        None,
        Some(&refuse),
    )
    .unwrap_err();
    assert_eq!(
        error.error_class(),
        unc_runtime::types::ErrorClass::PermissionDenied
    );
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    assert_eq!(services.lock().unwrap().as_slice(), read_only_service);
    assert_eq!(
        git(
            &bare,
            &["for-each-ref", "--format=%(refname) %(objectname)"]
        ),
        refs_before
    );
    assert_eq!(
        git(&forge_repo, &["rev-parse", "refs/heads/feature"]),
        moved
    );

    // Loss of the first write's response does not trigger a second write.
    calls.store(0, Ordering::SeqCst);
    services.lock().unwrap().clear();
    stall_write.store(true, Ordering::SeqCst);
    let allow = |_| {
        calls.fetch_add(1, Ordering::SeqCst);
        assert_eq!(services.lock().unwrap().as_slice(), read_only_service);
        Ok(())
    };
    assert!(repo::push_branch_with_permission(
        &bare,
        &target,
        "feature",
        None,
        Some(&moved),
        None,
        None,
        Some(&allow)
    )
    .is_err());
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    assert_eq!(
        services
            .lock()
            .unwrap()
            .iter()
            .filter(|s| s.as_str() == "git-receive-pack")
            .count(),
        1
    );
    assert_eq!(
        git(&forge_repo, &["rev-parse", "refs/heads/feature"]),
        moved
    );

    // Publishing is allowed only after the caller explicitly supplies the new lease.
    services.lock().unwrap().clear();
    calls.store(0, Ordering::SeqCst);
    let pushed_head = repo::push_branch_with_permission(
        &bare,
        &target,
        "feature",
        None,
        Some(&moved),
        None,
        None,
        Some(&allow),
    )
    .expect("ssh push");
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    assert_eq!(pushed_head, head);
    assert_eq!(git(&forge_repo, &["rev-parse", "refs/heads/feature"]), head);
    assert_eq!(
        git(&forge_repo, &["rev-parse", "refs/heads/main"]),
        main_before
    );
    let forge_refs = git(&forge_repo, &["for-each-ref", "--format=%(refname)"]);
    assert!(!forge_refs.contains("refs/heads/other"), "{forge_refs}");
    // Only the branch that successfully landed gets a tracking ref.
    let local_refs = git(&bare, &["for-each-ref", "--format=%(refname)"]);
    assert!(
        !local_refs.contains("refs/remotes/origin/main"),
        "{local_refs}"
    );
    assert!(!local_refs.contains("refs/tags/foreign"), "{local_refs}");
    assert_eq!(
        git(&bare, &["rev-parse", "refs/remotes/origin/feature"]),
        head
    );

    let log = auth_log.lock().unwrap().clone();
    assert!(log.iter().any(|entry| entry == "git:accepted"), "{log:?}");
    assert!(log.iter().any(|entry| entry == "git:rejected"), "{log:?}");

    let ran: Vec<String> = std::fs::read_dir(markers.path())
        .unwrap()
        .flatten()
        .filter(|entry| entry.file_type().unwrap().is_file())
        .map(|entry| entry.file_name().to_string_lossy().to_string())
        .collect();
    assert!(ran.is_empty(), "repo or ssh config code ran: {ran:?}");

    // The worktree's pre-push hook over SSH: the remote value comes from a
    // listing with the in-memory key, a failing hook blocks the push, and a
    // passing one lets the pinned push through. The hook never sees the key.
    let worktree = runtime_dir.path().join("worktrees/repo/7");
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
    git(&worktree, &["config", "user.email", "t@t.c"]);
    git(&worktree, &["config", "user.name", "t"]);
    git(&worktree, &["config", "commit.gpgsign", "false"]);
    std::fs::write(worktree.join("agent.txt"), "more agent work\n").unwrap();
    git(&worktree, &["commit", "-qam", "more agent work"]);
    let next = git(&worktree, &["rev-parse", "HEAD"]);
    let checked_hooks = tempfile::tempdir().unwrap();
    let record = tempfile::tempdir().unwrap();
    let write_hook = |exit: u8| {
        let path = checked_hooks.path().join("pre-push");
        std::fs::write(
            &path,
            format!(
                "#!/bin/sh\nprintf '%s\\n' \"$@\" > {argv}\ncat > {stdin}\ncat /proc/$$/environ > {env}\necho 'hook says no'\nexit {exit}\n",
                argv = record.path().join("argv").display(),
                stdin = record.path().join("stdin").display(),
                env = record.path().join("environ").display(),
            ),
        )
        .unwrap();
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
    };
    git(
        &bare,
        &[
            "config",
            "core.hooksPath",
            checked_hooks.path().to_str().unwrap(),
        ],
    );
    write_hook(1);
    let check = unc_runtime::pre_push_hook::prepare_with_expected(
        &worktree, &bare, &target, "feature", None,
    )
    .expect("prepare over ssh")
    .expect("hook found");
    assert_eq!(check.pin.head.to_string(), next);
    assert_eq!(
        check.pin.remote.map(|oid| oid.to_string()),
        Some(head.clone())
    );
    let refused = unc_runtime::pre_push_hook::run(
        &check,
        &worktree,
        &target.url,
        "feature",
        Duration::from_secs(30),
        None,
    )
    .expect_err("failing hook blocks the push")
    .to_string();
    assert!(
        refused.contains("pre-push hook rejected the push (exit 1)"),
        "{refused}"
    );
    assert!(refused.contains("hook says no"), "{refused}");
    assert_eq!(git(&forge_repo, &["rev-parse", "refs/heads/feature"]), head);

    write_hook(0);
    let check = unc_runtime::pre_push_hook::prepare_with_expected(
        &worktree, &bare, &target, "feature", None,
    )
    .unwrap()
    .unwrap();
    unc_runtime::pre_push_hook::run(
        &check,
        &worktree,
        &target.url,
        "feature",
        Duration::from_secs(30),
        None,
    )
    .expect("passing hook");
    let pushed = repo::push_branch_with_permission(
        &bare,
        &target,
        "feature",
        Some(check.pin),
        None,
        None,
        None,
        Some(&|_| Ok(())),
    )
    .expect("pinned ssh push");
    assert_eq!(pushed, next);
    assert_eq!(git(&forge_repo, &["rev-parse", "refs/heads/feature"]), next);
    assert_eq!(
        std::fs::read_to_string(record.path().join("argv")).unwrap(),
        format!("origin\n{url}\n")
    );
    assert_eq!(
        std::fs::read_to_string(record.path().join("stdin")).unwrap(),
        format!("refs/heads/feature {next} refs/heads/feature {head}\n")
    );
    let environ = std::fs::read(record.path().join("environ")).unwrap();
    let key_line = private.lines().nth(1).unwrap();
    assert!(
        !String::from_utf8_lossy(&environ).contains(key_line),
        "hook env carries the private key"
    );
    // A held hook on a branch with no prior lease sees a replacement at
    // release: a matching remote OID still needs permission, not a success.
    git(&worktree, &["switch", "-c", "absent"]);
    let ready = record.path().join("ready");
    let release = record.path().join("release");
    assert!(std::process::Command::new("mkfifo")
        .args([&ready, &release])
        .status()
        .unwrap()
        .success());
    let hook = checked_hooks.path().join("pre-push");
    std::fs::write(
        &hook,
        format!(
            "#!/bin/sh
cat >/dev/null
printf ready > '{}'
read decision < '{}'
",
            ready.display(),
            release.display()
        ),
    )
    .unwrap();
    services.lock().unwrap().clear();
    let check = unc_runtime::pre_push_hook::prepare_with_expected(
        &worktree, &bare, &target, "absent", None,
    )
    .unwrap()
    .unwrap();
    assert!(check.pin.remote.is_none());
    std::thread::scope(|scope| {
        let held = scope.spawn(|| {
            unc_runtime::pre_push_hook::run(
                &check,
                &worktree,
                &target.url,
                "absent",
                Duration::from_secs(10),
                None,
            )
        });
        assert_eq!(std::fs::read_to_string(&ready).unwrap(), "ready");
        git(&forge_repo, &["update-ref", "refs/heads/absent", &next]);
        std::fs::write(
            &release,
            "continue
",
        )
        .unwrap();
        held.join().unwrap().unwrap();
    });
    let refs_before = git(
        &bare,
        &["for-each-ref", "--format=%(refname) %(objectname)"],
    );
    let refused = repo::push_branch_with_permission(
        &bare,
        &target,
        "absent",
        Some(check.pin),
        None,
        None,
        None,
        Some(&|_| {
            Err(unc_runtime::types::WorktreeCliError::PermissionDenied(
                "replacement".into(),
            ))
        }),
    )
    .unwrap_err();
    assert_eq!(
        refused.error_class(),
        unc_runtime::types::ErrorClass::PermissionDenied
    );
    assert_eq!(
        services.lock().unwrap().as_slice(),
        ["git-upload-pack", "git-upload-pack"]
    );
    assert_eq!(
        git(
            &bare,
            &["for-each-ref", "--format=%(refname) %(objectname)"]
        ),
        refs_before
    );

    // A forge that accepts TCP but never sends an SSH banner must release
    // the in-process libssh2 call without a detached worker or helper process.
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let authority = listener.local_addr().unwrap().to_string();
    let stalled_url = format!("ssh://git@{authority}/repo.git");
    let pins = set_pins(serde_json::json!({ authority: [fingerprint.to_string()] }));
    let stalled_target = PushTarget::ssh_pinned_url(&stalled_url, &private, &pins, proof).unwrap();
    let (release, held) = std::sync::mpsc::channel();
    let stalled = std::thread::spawn(move || {
        listener.set_nonblocking(true).unwrap();
        let until = std::time::Instant::now() + Duration::from_secs(15);
        let mut connections = Vec::new();
        loop {
            // Keep every socket open without a banner, and count connections
            // queued before the fetch completes, including any retries.
            match listener.accept() {
                Ok((socket, _)) => connections.push(socket),
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                    if std::time::Instant::now() >= until
                        || !matches!(
                            held.recv_timeout(Duration::from_millis(5)),
                            Err(std::sync::mpsc::RecvTimeoutError::Timeout)
                        )
                    {
                        while let Ok((socket, _)) = listener.accept() {
                            connections.push(socket);
                        }
                        return connections.len();
                    }
                }
                Err(error) => panic!("stalled SSH listener failed: {error}"),
            }
        }
    });
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64;
    let start = std::time::Instant::now();
    let result = stalled_target.fetch(
        &bare,
        Some("main"),
        Some(git_transport::FetchDeadline::from_unix_ms(now_ms + 1_000)),
    );
    let elapsed = start.elapsed();
    let _ = release.send(());
    assert_eq!(stalled.join().unwrap(), 1);
    let error = result.unwrap_err();
    assert!(error.to_string().contains("deadline elapsed"), "{error}");
    assert!(
        elapsed < Duration::from_secs(10),
        "stalled SSH handshake took {elapsed:?}"
    );
    runtime.shutdown_background();
}
