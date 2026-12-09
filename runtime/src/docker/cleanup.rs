//! The two cleanup moments: runtime startup and agent exit.
//!
//! There is deliberately no third. A periodic sweeper has to reason about
//! agents that are mid-spawn and resources created a millisecond ago; these two
//! moments do not, because at startup nothing of ours is alive and at agent exit
//! the only resources in scope are one dead incarnation's.
//!
//! **The prune is gated on the runtime staying idle.** Observing an empty proxy
//! registry once is not enough: the prune that follows runs for minutes, and an
//! agent spawning during it must not lose an image it just pulled. So the prune
//! is a list followed by individual deletes ([`api::prune_unused`]) and the gate
//! is re-checked before every one of them. A spawn stops it mid-flight instead
//! of waiting for it.
//!
//! **The orphan-volume sweep runs before the gate, never behind it.** Both
//! moments start with [`api::reap_orphan_anonymous_volumes`], the only pass
//! that reaches a dangling anonymous volume. Gating it would mean never running
//! it: a runtime holding several agents at once is never idle, so the startup
//! prune dies a few hundred milliseconds in, when the control plane replays its
//! agents, and `may_prune` is false on every exit. The gate would buy nothing
//! anyway, since an orphaned volume cannot become live again.
//!
//! **The reap is awaited; the prune never is.** Deleting a handful of labeled
//! containers is a few bounded API calls. A prune is not: `POST /images/prune`
//! on a full data-root runs for minutes. Every caller here sits on a path where
//! that would be damaging — a `StopAgent` ack the control plane times out after
//! 30s, the `AgentExited` signal an agent's UI is waiting for, the SIGTERM
//! shutdown k8s will SIGKILL through, the WS connect that decides whether the
//! runtime looks online. So the prune is detached into its own task and nobody
//! waits for it. The handle comes back only so tests can.

use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use tokio::task::JoinHandle;

use super::claim::ProxyRegistry;
use super::{api, DockerContext, LABEL_AGENT_ID, LABEL_RUNTIME_ID, UNATTRIBUTED};

/// How old a dangling anonymous volume must be before the sweep takes it.
///
/// Margin rather than the safety argument, which
/// [`api::reap_orphan_anonymous_volumes`] carries. Five minutes outlasts any
/// create, and still clears a volume within an agent exit or two of it being
/// orphaned.
const ORPHAN_VOLUME_MIN_AGE: Duration = Duration::from_secs(300);

/// Reclaim everything left over from a previous run of this runtime.
///
/// After a restart every labeled resource is an orphan by definition — the
/// process that could have owned it is gone, `unattributed` ones included. On
/// an owned daemon that means a key-only label filter (nothing else is on this
/// daemon). On a shared host socket the filter is narrowed to this runtime's
/// id, because a second runtime on the same daemon has live agents of its own
/// and restarting one must not gut the other.
///
/// Then the hard prune, on owned daemons only: images, build cache, unused
/// volumes and networks. Nothing is running yet, so there is nothing to
/// sabotage. It runs detached — see the module header — so a fat data-root
/// cannot delay the runtime's WS connect and make it look offline.
pub async fn startup_cleanup(
    ctx: &DockerContext,
    registry: &ProxyRegistry,
    repos_dir: Option<&Path>,
) -> Option<JoinHandle<()>> {
    if let Some(dir) = repos_dir {
        remove_stale_sockets(&DockerContext::socket_dir(dir)).await;
    }

    let filters = if ctx.owned {
        vec![LABEL_AGENT_ID.to_string()]
    } else {
        vec![
            LABEL_AGENT_ID.to_string(),
            format!("{LABEL_RUNTIME_ID}={}", ctx.runtime_id),
        ]
    };
    let reaped = api::reap_labeled(&ctx.socket, &filters).await;
    if !reaped.is_empty() {
        tracing::info!(
            containers = reaped.containers,
            networks = reaped.networks,
            volumes = reaped.volumes,
            "docker startup cleanup: reclaimed leftovers from a previous run"
        );
    }

    ctx.owned
        .then(|| spawn_reclaim(ctx, registry, "startup", true))
}

/// Reap the resources matching `filters`, then kick off the background
/// reclaim: always the orphan-volume sweep, plus a prune when asked.
///
/// `may_prune` is the caller's answer to "is anything else of ours alive?" —
/// see [`DockerClaim::shutdown_and_reap`](super::DockerClaim::shutdown_and_reap).
/// Pruning while another agent runs would delete the image it pulled ten
/// seconds ago and is about to start a container from.
///
/// It does **not** gate the volume sweep. `may_prune` asks for a state a busy
/// runtime never reaches, since six concurrent agents leave the registry
/// non-empty at every exit, and gating the sweep on it let orphaned volumes
/// accumulate for as long as the runtime stayed up.
pub async fn agent_exit_cleanup(
    ctx: &DockerContext,
    registry: &ProxyRegistry,
    filters: &[String],
    may_prune: bool,
) -> Option<JoinHandle<()>> {
    let reaped = api::reap_labeled(&ctx.socket, filters).await;
    if !reaped.is_empty() {
        tracing::info!(
            containers = reaped.containers,
            networks = reaped.networks,
            volumes = reaped.volumes,
            "docker: reclaimed an exited agent's resources"
        );
    }
    ctx.owned
        .then(|| spawn_reclaim(ctx, registry, "idle runtime", may_prune))
}

/// Detach the reclaim work. The task outlives the caller and is never joined
/// outside tests; on shutdown it dies with the process, and the next startup
/// reclaims anyway. Callers only ever reach here for an owned daemon.
///
/// The orphan-volume sweep runs first and unconditionally. Nothing labeled
/// points at an anonymous volume, and a runtime that always has an agent live
/// never opens the gate below, so this is the only pass that ever reclaims one.
///
/// Then, only when `prune`, two things that do need an idle runtime:
///
/// 1. Anything created through the fallback socket is reclaimed. It carries
///    [`UNATTRIBUTED`] rather than an agent id, so no agent exit can ever be the
///    right moment to delete it, and a bulk container prune would miss the ones
///    still *running*. With nothing live, nothing legitimately owns them.
/// 2. Everything unused goes: stopped containers, dangling volumes and
///    networks, unused images, build cache.
///
/// Both stop the moment an agent registers a proxy.
fn spawn_reclaim(
    ctx: &DockerContext,
    registry: &ProxyRegistry,
    when: &'static str,
    prune: bool,
) -> JoinHandle<()> {
    let ctx = ctx.clone();
    let registry = Arc::clone(registry);
    tokio::spawn(async move {
        let volumes = api::reap_orphan_anonymous_volumes(&ctx.socket, ORPHAN_VOLUME_MIN_AGE).await;
        if volumes > 0 {
            tracing::info!(
                volumes,
                trigger = when,
                "docker: reclaimed orphaned anonymous volumes"
            );
        }
        if !prune {
            return;
        }

        let idle = || {
            let registry = Arc::clone(&registry);
            async move {
                if registry.read().await.is_empty() {
                    api::Step::Continue
                } else {
                    tracing::info!("docker: an agent spawned, stopping the prune early");
                    api::Step::Stop
                }
            }
        };

        if matches!(idle().await, api::Step::Stop) {
            return;
        }
        let orphans =
            api::reap_labeled(&ctx.socket, &[format!("{LABEL_AGENT_ID}={UNATTRIBUTED}")]).await;
        if !orphans.is_empty() {
            tracing::info!(
                containers = orphans.containers,
                networks = orphans.networks,
                volumes = orphans.volumes,
                "docker: reclaimed resources created through the fallback socket"
            );
        }

        let reclaimed = api::prune_unused(&ctx.socket, idle).await;
        tracing::info!(
            reclaimed_mb = reclaimed / 1_048_576,
            trigger = when,
            "docker: pruned"
        );
    })
}

/// Socket files from a previous process. `bind` fails with `EADDRINUSE` on an
/// existing path even when nothing is listening, and a SIGKILLed runtime leaves
/// one behind per agent.
async fn remove_stale_sockets(dir: &Path) {
    let Ok(mut entries) = tokio::fs::read_dir(dir).await else {
        return;
    };
    while let Ok(Some(entry)) = entries.next_entry().await {
        if entry.path().extension().is_some_and(|e| e == "sock") {
            let _ = tokio::fs::remove_file(entry.path()).await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::docker::fake::FakeDaemon;
    use std::path::PathBuf;

    /// No live agents: the state every prune assertion here assumes.
    fn idle_registry() -> ProxyRegistry {
        Arc::new(tokio::sync::RwLock::new(std::collections::HashMap::new()))
    }

    fn ctx(daemon: &FakeDaemon, owned: bool) -> DockerContext {
        DockerContext {
            socket: daemon.socket().to_path_buf(),
            runtime_id: "rt1".into(),
            owned,
        }
    }

    async fn decoded_filters(daemon: &FakeDaemon) -> String {
        let list = daemon.requests().await.into_iter().next().unwrap();
        let query = list.path.split_once("filters=").unwrap().1;
        url::form_urlencoded::parse(query.as_bytes())
            .map(|(k, v)| format!("{k}{v}"))
            .collect()
    }

    #[tokio::test]
    async fn startup_reaps_every_labeled_resource_on_an_owned_daemon() {
        let daemon = FakeDaemon::start().await;
        daemon
            .respond(
                "/containers/json",
                serde_json::json!([{"Id": "c1"}, {"Id": "c2"}]),
            )
            .await;
        startup_cleanup(&ctx(&daemon, true), &idle_registry(), None).await;

        // Key-only filter: any agent id, `unattributed` included.
        assert_eq!(
            decoded_filters(&daemon).await,
            r#"{"label":["unc.agent-id"]}"#
        );
        let deletes: Vec<String> = daemon
            .requests()
            .await
            .into_iter()
            .filter(|r| r.method == "DELETE")
            .map(|r| r.path)
            .collect();
        assert_eq!(
            deletes,
            vec![
                "/containers/c1?force=true&v=true",
                "/containers/c2?force=true&v=true"
            ]
        );
    }

    #[tokio::test]
    async fn startup_on_a_shared_daemon_scopes_to_this_runtime_and_never_prunes() {
        let daemon = FakeDaemon::start().await;
        assert!(
            startup_cleanup(&ctx(&daemon, false), &idle_registry(), None)
                .await
                .is_none(),
            "a shared host daemon must never be pruned"
        );
        assert_eq!(
            decoded_filters(&daemon).await,
            r#"{"label":["unc.agent-id","unc.runtime-id=rt1"]}"#
        );
        assert!(
            !daemon
                .requests()
                .await
                .iter()
                .any(|r| r.path.contains("prune")),
            "a shared host daemon must never be pruned"
        );
    }

    /// Containers created through the fallback socket carry `unattributed`, so
    /// no agent exit is ever the right moment to delete them, and a bulk
    /// container prune would skip the ones still running. The idle prune is
    /// where they get reclaimed, forcibly.
    #[tokio::test]
    async fn the_idle_prune_reclaims_running_unattributed_containers() {
        let daemon = FakeDaemon::start().await;
        daemon
            .respond("/containers/json", serde_json::json!([{"Id": "stray"}]))
            .await;

        agent_exit_cleanup(
            &ctx(&daemon, true),
            &idle_registry(),
            &["unc.agent-id=a1".into()],
            true,
        )
        .await
        .unwrap()
        .await
        .unwrap();

        let filters: Vec<String> = daemon
            .requests()
            .await
            .into_iter()
            .filter(|r| r.method == "GET" && r.path.contains("filters="))
            .map(|r| {
                url::form_urlencoded::parse(r.path.split_once("filters=").unwrap().1.as_bytes())
                    .map(|(k, v)| format!("{k}{v}"))
                    .collect::<String>()
            })
            .collect();
        assert!(
            filters
                .iter()
                .any(|f| f.contains("unc.agent-id=unattributed")),
            "fallback resources were never looked for: {filters:?}"
        );
        // `force=true` is what takes a RUNNING one; a prune alone would not.
        assert!(daemon
            .requests()
            .await
            .iter()
            .any(|r| r.method == "DELETE" && r.path == "/containers/stray?force=true&v=true"));
    }

    /// And the same sweep must not happen while an agent is live: an
    /// `unattributed` container may well be that agent's.
    #[tokio::test]
    async fn a_live_agent_stops_the_unattributed_sweep() {
        let daemon = FakeDaemon::start().await;
        let repos = tempfile::tempdir().unwrap();
        let registry = idle_registry();
        crate::docker::claim::start_for_agent(
            Some(&Arc::new(ctx(&daemon, true))),
            &registry,
            Some(repos.path()),
            &crate::types::AgentId("live".into()),
            None,
            Vec::new(),
        )
        .await
        .unwrap()
        .unwrap();
        let before = daemon.requests().await.len();

        // `may_prune` is the caller's stale observation; the gate is what makes
        // it safe.
        agent_exit_cleanup(
            &ctx(&daemon, true),
            &registry,
            &["unc.agent-id=a1".into()],
            true,
        )
        .await
        .unwrap()
        .await
        .unwrap();

        let after: Vec<String> = daemon
            .requests()
            .await
            .into_iter()
            .skip(before)
            .map(|r| r.path)
            .collect();
        assert!(
            !after.iter().any(|p| p.contains("unattributed")),
            "swept fallback resources while an agent was live: {after:?}"
        );
    }

    #[tokio::test]
    async fn startup_prunes_an_owned_daemon() {
        let daemon = FakeDaemon::start().await;
        // Detached: join it, or the assertions race the prune.
        startup_cleanup(&ctx(&daemon, true), &idle_registry(), None)
            .await
            .unwrap()
            .await
            .unwrap();
        let paths: Vec<String> = daemon
            .requests()
            .await
            .into_iter()
            .map(|r| r.path)
            .collect();
        // The prune is a list-then-delete pass now, so what proves it ran is the
        // image listing and the one bulk call that survives (build cache).
        assert!(paths.iter().any(|p| p == "/images/json"), "{paths:?}");
        assert!(
            paths.iter().any(|p| p == "/build/prune?all=true"),
            "{paths:?}"
        );
    }

    #[tokio::test]
    async fn startup_removes_stale_socket_files() {
        let daemon = FakeDaemon::start().await;
        let repos = tempfile::tempdir().unwrap();
        let sockets: PathBuf = DockerContext::socket_dir(repos.path());
        std::fs::create_dir_all(&sockets).unwrap();
        let stale = sockets.join("agent1.sock");
        std::fs::write(&stale, b"").unwrap();
        let keep = sockets.join("notes.txt");
        std::fs::write(&keep, b"").unwrap();

        let _prune =
            startup_cleanup(&ctx(&daemon, true), &idle_registry(), Some(repos.path())).await;
        assert!(!stale.exists());
        assert!(keep.exists(), "only .sock files are ours to delete");
    }

    /// An anonymous volume old enough to be garbage, as the daemon lists it.
    fn orphan_volume() -> serde_json::Value {
        serde_json::json!({"Volumes": [{
            "Name": "orphan",
            "CreatedAt": "2020-01-01T00:00:00Z",
            "Labels": {"com.docker.volume.anonymous": ""},
        }]})
    }

    /// The regression this whole path exists for. `may_prune` is false on every
    /// exit of a runtime that keeps several agents alive, and the orphaned
    /// anonymous volumes piled up for as long as it gated the sweep too.
    ///
    /// The reap's own volume deletes carry `?force=true`; the bare path is the
    /// sweep's and nothing else's.
    #[tokio::test]
    async fn agent_exit_sweeps_orphan_volumes_even_when_it_may_not_prune() {
        let daemon = FakeDaemon::start().await;
        daemon.respond("/volumes", orphan_volume()).await;

        agent_exit_cleanup(
            &ctx(&daemon, true),
            &idle_registry(),
            &["unc.agent-id=a1".into()],
            false,
        )
        .await
        .expect("an owned daemon always gets a reclaim task")
        .await
        .unwrap();

        let paths: Vec<String> = daemon
            .requests()
            .await
            .into_iter()
            .map(|r| format!("{} {}", r.method, r.path))
            .collect();
        assert!(
            paths.iter().any(|p| p == "DELETE /volumes/orphan"),
            "the orphan sweep did not run: {paths:?}"
        );
        assert!(
            !paths
                .iter()
                .any(|p| p.contains("prune") || p == "GET /images/json"),
            "nothing may be pruned when the runtime is not idle: {paths:?}"
        );
    }

    /// The sweep is reclamation on somebody else's daemon otherwise: those
    /// orphans may be another tenant's.
    #[tokio::test]
    async fn a_shared_daemon_is_never_swept() {
        let daemon = FakeDaemon::start().await;
        daemon.respond("/volumes", orphan_volume()).await;
        assert!(agent_exit_cleanup(
            &ctx(&daemon, false),
            &idle_registry(),
            &["unc.agent-id=a1".into()],
            true,
        )
        .await
        .is_none());
        assert!(
            !daemon
                .requests()
                .await
                .iter()
                .any(|r| r.method == "DELETE" && r.path == "/volumes/orphan"),
            "swept a daemon this runtime does not own"
        );
    }

    #[tokio::test]
    async fn agent_exit_cleanup_prunes_only_when_allowed() {
        let daemon = FakeDaemon::start().await;
        agent_exit_cleanup(
            &ctx(&daemon, true),
            &idle_registry(),
            &["unc.agent-id=a1".into()],
            false,
        )
        .await
        .expect("an owned daemon always gets a reclaim task")
        .await
        .unwrap();
        assert!(!daemon
            .requests()
            .await
            .iter()
            .any(|r| r.path.contains("prune")));

        let daemon2 = FakeDaemon::start().await;
        agent_exit_cleanup(
            &ctx(&daemon2, true),
            &idle_registry(),
            &["unc.agent-id=a1".into()],
            true,
        )
        .await
        .unwrap()
        .await
        .unwrap();
        let paths: Vec<String> = daemon2
            .requests()
            .await
            .into_iter()
            .map(|r| r.path)
            .collect();
        assert!(paths.iter().any(|p| p == "/images/json"), "{paths:?}");
        assert!(
            paths.iter().any(|p| p == "/build/prune?all=true"),
            "{paths:?}"
        );
    }
}
