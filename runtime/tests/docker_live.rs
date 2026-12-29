//! End-to-end against a REAL docker daemon. Ignored by default.
//!
//! The unit tests in `src/docker` run against a fake daemon, which proves the
//! wire shapes but not that a real `docker` CLI is happy talking to the proxy or
//! that the daemon accepts our label filters. Run this on a machine that has
//! docker:
//!
//! ```sh
//! cargo test --test docker_live -- --ignored --nocapture
//! ```
//!
//! A missing daemon fails these tests.
//!
//! They remove what they create and never prune: on a shared daemon that would
//! delete somebody else's images.

use std::path::{Path, PathBuf};
use std::process::Command;

use unc_runtime::docker::api;
use unc_runtime::docker::policy::Policy;
use unc_runtime::docker::proxy::{DockerProxy, Labels};
use unc_runtime::engine::RuntimeEngine;
use unc_runtime::types::{AgentId, Command as RuntimeCommand};

const DEFAULT_DAEMON: &str = "/var/run/docker.sock";
const IMAGE: &str = "alpine:latest";

fn docker(docker_host: &str, args: &[&str]) -> String {
    let out = Command::new("docker")
        .env("DOCKER_HOST", docker_host)
        .args(args)
        .output()
        .expect("docker CLI not on PATH");
    assert!(
        out.status.success(),
        "docker {args:?} failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

/// Removes what a test created by exact id, also when the test panics.
struct Created {
    host: String,
    container: Option<String>,
    volume: Option<String>,
}

impl Drop for Created {
    fn drop(&mut self) {
        let remove = |args: &[&str]| {
            // No asserting helper here: a panic while unwinding aborts the run.
            // One the reap already removed is reported as missing.
            let _ = Command::new("docker")
                .env("DOCKER_HOST", &self.host)
                .args(args)
                .output();
        };
        if let Some(container) = &self.container {
            remove(&["rm", "-f", container]);
        }
        if let Some(volume) = &self.volume {
            remove(&["volume", "rm", "-f", volume]);
        }
    }
}

fn upstream() -> PathBuf {
    // Docker-capable runtime images put the real daemon behind the fallback
    // attribution proxy at /var/run/docker.sock. Pointing this test proxy at
    // that proxy would overwrite the test agent's labels with "unattributed".
    let configured = std::env::var("UNC_DOCKER_SOCKET").ok();
    let daemon = configured
        .as_deref()
        .and_then(|value| value.strip_prefix("unix://"))
        .unwrap_or(DEFAULT_DAEMON);
    let path = PathBuf::from(daemon);
    assert!(
        path.exists(),
        "no Docker daemon socket at {daemon}; set UNC_DOCKER_SOCKET"
    );
    println!("using the Docker socket {daemon}");
    path
}

// `multi_thread` is load-bearing: this test drives the proxy with the real
// `docker` CLI through a BLOCKING `Command::output()`. On the default
// current-thread runtime that blocks the very executor the proxy's accept loop
// runs on, and the CLI then waits forever for a server that cannot be polled —
// a deadlock in the test, not in the proxy.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "needs a real docker daemon"]
async fn containers_and_volumes_created_through_the_proxy_are_labeled_and_reapable() {
    let upstream = upstream();
    api::ping(&upstream).await.expect("daemon not answering");

    let agent_id = format!("live-test-{}", std::process::id());
    let dir = tempfile::tempdir().unwrap();
    let proxy = DockerProxy::start(
        upstream.clone(),
        dir.path().join("agent.sock"),
        Labels::for_agent(&agent_id, "live-runtime", 1, None),
        Policy::fallback(Vec::new()),
        1,
    )
    .await
    .unwrap();
    let host = proxy.docker_host();

    // Two resources, created exactly as an agent would create them.
    let mut created = Created {
        host: format!("unix://{}", upstream.display()),
        container: None,
        volume: None,
    };
    // Created and started separately, so the guard knows the container before
    // a start that fails.
    let container = docker(&host, &["create", IMAGE, "sleep", "300"]);
    created.container = Some(container.clone());
    docker(&host, &["start", &container]);
    let volume = docker(&host, &["volume", "create"]);
    created.volume = Some(volume.clone());
    println!("created container {container} and volume {volume} through {host}");

    let labels = docker(
        &host,
        &[
            "inspect",
            "-f",
            "{{index .Config.Labels \"unc.agent-id\"}}",
            &container,
        ],
    );
    assert_eq!(labels, agent_id, "container was not labeled");
    let vol_label = docker(
        &host,
        &[
            "volume",
            "inspect",
            "-f",
            "{{index .Labels \"unc.agent-id\"}}",
            &volume,
        ],
    );
    assert_eq!(vol_label, agent_id, "volume was not labeled");

    // What an agent exit does.
    let reaped = api::reap_labeled(&upstream, &[format!("unc.agent-id={agent_id}")]).await;
    println!("reaped: {reaped:?}");
    assert_eq!(reaped.containers, 1);
    assert_eq!(reaped.volumes, 1);

    // And nothing of ours is left.
    let still_there = Command::new("docker")
        .args([
            "ps",
            "-aq",
            "--filter",
            &format!("label=unc.agent-id={agent_id}"),
        ])
        .output()
        .unwrap();
    assert!(
        String::from_utf8_lossy(&still_there.stdout)
            .trim()
            .is_empty(),
        "containers survived the reap"
    );
    proxy.shutdown().await;
}

// --- foreign-ownership reclaim -------------------------------------------

/// The daemon the reclaim helper runs on. Unlike the labeling test above, an
/// agent's own `DOCKER_HOST` proxy is fine here: labels are not asserted, and
/// its bind filter admits a test root under the agent's worktree.
fn reclaim_upstream() -> PathBuf {
    let from = |value: Option<String>| {
        value
            .as_deref()
            .and_then(|v| v.strip_prefix("unix://"))
            .map(PathBuf::from)
            .filter(|p| p.exists())
    };
    let socket = from(std::env::var("UNC_DOCKER_SOCKET").ok())
        .or_else(|| from(std::env::var("DOCKER_HOST").ok()))
        .or_else(|| Some(PathBuf::from(DEFAULT_DAEMON)).filter(|p| p.exists()))
        .expect("no Docker daemon socket; set UNC_DOCKER_SOCKET or DOCKER_HOST");
    println!("using the Docker socket {}", socket.display());
    socket
}

/// A directory containers write into as other users. This process cannot
/// delete what they leave, so a container does, also when the test panics.
struct Fixture {
    dir: tempfile::TempDir,
    host: String,
}

impl Fixture {
    fn new(host: String) -> Self {
        Self {
            dir: tempfile::tempdir_in(env!("CARGO_TARGET_TMPDIR")).unwrap(),
            host,
        }
    }

    fn path(&self) -> &Path {
        self.dir.path()
    }

    /// Run `script` as root in a container that sees `dir` as `/t`.
    fn run_as_root(&self, dir: &Path, script: &str) {
        let mount = format!("{}:/t", dir.display());
        docker(
            &self.host,
            &["run", "--rm", "-v", &mount, IMAGE, "sh", "-euc", script],
        );
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        // No asserting helper here: a panic while unwinding aborts the run.
        let emptied = Command::new("docker")
            .env("DOCKER_HOST", &self.host)
            .args(["run", "--rm", "-v"])
            .arg(format!("{}:/t", self.path().display()))
            .args([IMAGE, "find", "/t", "-mindepth", "1", "-delete"])
            .output();
        match emptied {
            Ok(out) if out.status.success() => {}
            Ok(out) => eprintln!(
                "could not empty {}: {}",
                self.path().display(),
                String::from_utf8_lossy(&out.stderr)
            ),
            Err(error) => eprintln!("could not empty {}: {error}", self.path().display()),
        }
    }
}

/// Stage the runtime binary and the libraries `ldd` reports under `stage`,
/// mirroring their paths. A runtime binds the host's own `/usr` and `/lib*`;
/// an agent's proxy only admits binds below its own trees, so the test brings
/// a private copy instead.
fn stage_helper(stage: &Path) -> unc_runtime::docker::reclaim::Reclaimer {
    let exe = PathBuf::from(env!("CARGO_BIN_EXE_runtime"));
    let staged_exe = stage.join("unc");
    std::fs::copy(&exe, &staged_exe).unwrap();
    let ldd = Command::new("ldd").arg(&exe).output().expect("ldd");
    let mut tops = std::collections::BTreeSet::new();
    for line in String::from_utf8_lossy(&ldd.stdout).lines() {
        let path = line
            .split_whitespace()
            .find(|word| word.starts_with('/'))
            .map(PathBuf::from);
        let Some(path) = path else { continue };
        let relative = path.strip_prefix("/").unwrap();
        let dest = stage.join("root").join(relative);
        std::fs::create_dir_all(dest.parent().unwrap()).unwrap();
        std::fs::copy(&path, &dest).unwrap();
        tops.insert(relative.components().next().unwrap().as_os_str().to_owned());
    }
    unc_runtime::docker::reclaim::Reclaimer {
        exe: staged_exe,
        library_binds: tops
            .into_iter()
            .map(|top| (stage.join("root").join(&top), Path::new("/").join(&top)))
            .collect(),
        timeout: std::time::Duration::from_secs(120),
    }
}

fn mode(path: &Path) -> (u32, u32, u32) {
    use std::os::unix::fs::MetadataExt;
    let meta = std::fs::symlink_metadata(path).unwrap();
    (meta.uid(), meta.gid(), meta.mode() & 0o7777)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "needs a real docker daemon"]
async fn container_owned_agent_trees_are_reclaimed_through_the_owned_daemon() {
    use std::os::unix::fs::PermissionsExt;
    use unc_runtime::docker::reclaim;
    use unc_runtime::docker::DockerContext;
    use unc_runtime::safe_remove::PinnedRoot;

    let upstream = reclaim_upstream();
    api::ping(&upstream).await.expect("daemon not answering");
    let host = format!("unix://{}", upstream.display());
    let base = Fixture::new(host);
    let root = base.path().join("agents");
    std::fs::create_dir_all(&root).unwrap();
    let root = root.canonicalize().unwrap();
    let reclaimer = stage_helper(&base.path().canonicalize().unwrap());
    let ctx = DockerContext {
        socket: upstream.clone(),
        runtime_id: "live-reclaim".into(),
        owned: true,
    };

    // A runtime-owned file outside the tree, hard-linked into it.
    let outside = base.path().join("outside");
    std::fs::write(&outside, b"keep").unwrap();
    std::fs::set_permissions(&outside, std::fs::Permissions::from_mode(0o604)).unwrap();
    let agent = root.join("agent");
    std::fs::create_dir_all(agent.join("locked")).unwrap();
    std::fs::hard_link(&outside, agent.join("locked/alias")).unwrap();

    // What a postgres container leaves, plus a root `0000` dir, plus the bind
    // root itself handed to 999 and closed to everyone else.
    base.run_as_root(
        &agent,
        "mkdir /t/pg && chown 999:1000 /t/pg && chmod 1775 /t/pg \
             && touch /t/pg/.s.PGSQL.5432.lock && chown 999:999 /t/pg/.s.PGSQL.5432.lock \
             && mkdir /t/rootdir && touch /t/rootdir/f && chmod 000 /t/rootdir \
             && chgrp 999 /t/locked/alias && chown 0:0 /t/locked && chmod 700 /t/locked \
             && chown 999:999 /t && chmod 700 /t",
    );
    let outside_before = mode(&outside);
    assert_eq!(
        outside_before.1, 999,
        "the alias chgrp reached the shared inode"
    );

    let pinned = PinnedRoot::admit(&root, false).unwrap();
    let denied = pinned.remove_dir_all(Path::new("agent")).unwrap_err();
    assert_eq!(
        denied.kind(),
        std::io::ErrorKind::PermissionDenied,
        "{denied}"
    );
    let relative = Path::new("agent");
    let identity = pinned.directory_identity(relative).unwrap().unwrap();
    let scan = reclaim::repair_and_scan_if_identity(&pinned, relative, Some(identity)).unwrap();
    assert_eq!(scan.foreign.as_ref().map(|f| f.uid), Some(999), "{scan:?}");

    reclaim::reclaim_if_identity(
        &ctx,
        &reclaimer,
        &pinned,
        relative,
        "live",
        identity,
        reclaim::ReclaimScope::All,
    )
    .await
    .unwrap();
    assert_eq!(
        reclaim::repair_and_scan_if_identity(&pinned, relative, Some(identity)).unwrap(),
        reclaim::Scan::default()
    );
    pinned.remove_dir_all(Path::new("agent")).unwrap();
    assert!(!agent.exists());
    assert_eq!(mode(&outside), outside_before, "an outside alias changed");

    // A target swapped for a symlink after the pin: the daemon would mount
    // wherever the link points, and the helper's identity check refuses it.
    let swapped = root.join("swapped");
    let elsewhere = base.path().join("elsewhere");
    std::fs::create_dir_all(swapped.join("x")).unwrap();
    std::fs::create_dir_all(&elsewhere).unwrap();
    std::fs::set_permissions(&elsewhere, std::fs::Permissions::from_mode(0o500)).unwrap();
    let error = reclaim::reclaim_after_pin(
        &ctx,
        &reclaimer,
        &pinned,
        Path::new("swapped"),
        "live",
        None,
        reclaim::ReclaimScope::All,
        || {
            std::fs::rename(&swapped, root.join("swapped.real")).unwrap();
            std::os::unix::fs::symlink(&elsewhere, &swapped).unwrap();
        },
    )
    .await
    .unwrap_err();
    assert!(
        error.to_string().contains("identity changed"),
        "unexpected: {error}"
    );
    assert_eq!(
        mode(&elsewhere).2,
        0o500,
        "the helper touched the link target"
    );
    std::fs::set_permissions(&elsewhere, std::fs::Permissions::from_mode(0o700)).unwrap();

    // Every runtime deletion, once the daemon reclaimer is installed: a stale
    // worktree holding postgres' sticky socket dir is removed by the plain path
    // entry point the spawn-time worktree reclaim uses.
    let stale = root.join("stale");
    std::fs::create_dir_all(&stale).unwrap();
    base.run_as_root(
        &stale,
        "mkdir /t/pg && chown 999:1000 /t/pg && chmod 1775 /t/pg \
             && touch /t/pg/.s.PGSQL.5432.lock && chown 999:999 /t/pg/.s.PGSQL.5432.lock",
    );
    unc_runtime::safe_remove::install_foreign_reclaimer(std::sync::Arc::new(
        reclaim::DaemonReclaimer::with_reclaimer(
            std::sync::Arc::new(ctx.clone()),
            reclaimer.clone(),
        ),
    ));
    unc_runtime::safe_remove::remove_dir_all_beneath(&root, Path::new("stale")).unwrap();
    assert!(!stale.exists());

    // A cleanup command stopped by two container-owned directories: one helper
    // run takes both back, and the runtime's own directory inside keeps its
    // mode. `CleanWorktree` never makes a second pass.
    let repos = base.path().canonicalize().unwrap().join("repos");
    let worktree = repos.join("worktrees/repo/agent-1");
    let own = worktree.join("target/pg/own");
    std::fs::create_dir_all(&own).unwrap();
    std::fs::set_permissions(&own, std::fs::Permissions::from_mode(0o500)).unwrap();
    let own_before = mode(&own);
    base.run_as_root(
        &worktree.join("target"),
        "mkdir /t/cache && touch /t/cache/f /t/pg/f \
         && chown 999:999 /t/cache /t/pg && chmod 755 /t/cache /t/pg",
    );
    let engine = RuntimeEngine::new().with_repos_dir(Some(repos));
    let mut signals = engine.signal_sender().subscribe();
    let clean = |command: &str| RuntimeCommand::CleanWorktree {
        worktree_path: worktree.to_str().unwrap().into(),
        command: command.into(),
        expected_agent_id: AgentId::new("agent-1"),
        expected_execution_generation: 1,
        timeout_secs: 120,
    };
    engine
        .handle_command(clean(
            "echo run >> runs; rm -rf target/cache && rm -f target/pg/f && touch cleaned",
        ))
        .await
        .unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(120), async {
        while !worktree.join("cleaned").exists() {
            assert!(
                signals.try_recv().is_err(),
                "the cleanup command failed for good"
            );
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("the cleanup command never succeeded");
    assert_eq!(
        std::fs::read_to_string(worktree.join("runs")).unwrap(),
        "run\nrun\n"
    );
    assert!(!worktree.join("target/cache").exists());
    assert_eq!(mode(&worktree.join("target/pg")).0, own_before.0);
    assert_eq!(
        mode(&own),
        own_before,
        "the runtime's own directory changed"
    );
}
