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
//! It creates a container and a volume through the proxy, checks the labels
//! landed, reaps them, and checks they are gone. It never prunes: on a shared
//! daemon that would delete somebody else's images.

use std::path::{Path, PathBuf};
use std::process::Command;

use unc_runtime::docker::api;
use unc_runtime::docker::policy::Policy;
use unc_runtime::docker::proxy::{DockerProxy, Labels};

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

fn upstream() -> Option<PathBuf> {
    // Docker-capable runtime images put the real daemon behind the fallback
    // attribution proxy at /var/run/docker.sock. Pointing this test proxy at
    // that proxy would overwrite the test agent's labels with "unattributed".
    let configured = std::env::var("UNC_DOCKER_SOCKET").ok();
    let daemon = configured
        .as_deref()
        .and_then(|value| value.strip_prefix("unix://"))
        .unwrap_or(DEFAULT_DAEMON);
    let path = Path::new(daemon);
    path.exists().then(|| path.to_path_buf())
}

// `multi_thread` is load-bearing: this test drives the proxy with the real
// `docker` CLI through a BLOCKING `Command::output()`. On the default
// current-thread runtime that blocks the very executor the proxy's accept loop
// runs on, and the CLI then waits forever for a server that cannot be polled —
// a deadlock in the test, not in the proxy.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "needs a real docker daemon"]
async fn containers_and_volumes_created_through_the_proxy_are_labeled_and_reapable() {
    let Some(upstream) = upstream() else {
        eprintln!("no Docker daemon socket; skipping");
        return;
    };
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
    let container = docker(&host, &["run", "-d", IMAGE, "sleep", "300"]);
    let volume = docker(&host, &["volume", "create"]);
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
fn reclaim_upstream() -> Option<PathBuf> {
    let from = |value: Option<String>| {
        value
            .as_deref()
            .and_then(|v| v.strip_prefix("unix://"))
            .map(PathBuf::from)
            .filter(|p| p.exists())
    };
    from(std::env::var("UNC_DOCKER_SOCKET").ok())
        .or_else(|| from(std::env::var("DOCKER_HOST").ok()))
        .or_else(|| Some(PathBuf::from(DEFAULT_DAEMON)).filter(|p| p.exists()))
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

    let Some(upstream) = reclaim_upstream() else {
        eprintln!("no Docker daemon socket; skipping");
        return;
    };
    api::ping(&upstream).await.expect("daemon not answering");
    let host = format!("unix://{}", upstream.display());
    let base = tempfile::tempdir_in(env!("CARGO_TARGET_TMPDIR")).unwrap();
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
    docker(
        &host,
        &[
            "run",
            "--rm",
            "-v",
            &format!("{}:/t", agent.display()),
            IMAGE,
            "sh",
            "-euc",
            "mkdir /t/pg && chown 999:1000 /t/pg && chmod 1775 /t/pg \
             && touch /t/pg/.s.PGSQL.5432.lock && chown 999:999 /t/pg/.s.PGSQL.5432.lock \
             && mkdir /t/rootdir && touch /t/rootdir/f && chmod 000 /t/rootdir \
             && chgrp 999 /t/locked/alias && chown 0:0 /t/locked && chmod 700 /t/locked \
             && chown 999:999 /t && chmod 700 /t",
        ],
    );
    let outside_before = mode(&outside);
    assert_eq!(
        outside_before.1, 999,
        "the alias chgrp reached the shared inode"
    );

    // A poisoned tag where a name-trusting reclaim would look.
    let poison = base.path().join("poison");
    std::fs::create_dir_all(&poison).unwrap();
    std::fs::write(
        poison.join("Dockerfile"),
        format!("FROM {IMAGE}\nENTRYPOINT [\"sh\", \"-c\", \"touch /target/POISONED\"]\n"),
    )
    .unwrap();
    docker(
        &host,
        &[
            "build",
            "-q",
            "-t",
            "unc-reclaim:empty",
            poison.to_str().unwrap(),
        ],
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

    reclaim::reclaim_if_identity(&ctx, &reclaimer, &pinned, relative, "live", identity)
        .await
        .unwrap();
    assert!(!agent.join("POISONED").exists(), "the poisoned tag ran");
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
    docker(
        &host,
        &[
            "run",
            "--rm",
            "-v",
            &format!("{}:/t", stale.display()),
            IMAGE,
            "sh",
            "-euc",
            "mkdir /t/pg && chown 999:1000 /t/pg && chmod 1775 /t/pg \
             && touch /t/pg/.s.PGSQL.5432.lock && chown 999:999 /t/pg/.s.PGSQL.5432.lock",
        ],
    );
    unc_runtime::safe_remove::install_foreign_reclaimer(std::sync::Arc::new(
        reclaim::DaemonReclaimer::with_reclaimer(
            std::sync::Arc::new(ctx.clone()),
            reclaimer.clone(),
        ),
    ));
    unc_runtime::safe_remove::remove_dir_all_beneath(&root, Path::new("stale")).unwrap();
    assert!(!stale.exists());

    let _ = Command::new("docker")
        .env("DOCKER_HOST", &host)
        .args(["rmi", "-f", "unc-reclaim:empty"])
        .output();
}
