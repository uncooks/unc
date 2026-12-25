//! Docker attribution and cleanup.
//!
//! Runtimes built from `Dockerfile.runtime+docker`, `Dockerfile.runtime+dind`
//! and `Dockerfile.kata-base` hand agents a working Docker for testcontainers
//! and ad-hoc `docker run`. Agents leave containers, anonymous volumes, images
//! and build cache behind, and the daemon records no owner for any of them.
//!
//! This module labels what each agent creates with its owner and reclaims the
//! labeled resources:
//!
//! * [`proxy`] — a per-agent unix socket the agent's `DOCKER_HOST` points at.
//!   It forwards to the real daemon and stamps [`LABEL_AGENT_ID`] and friends
//!   onto every container, volume, network and image build that passes through.
//! * [`api`] — the client used to find labeled resources again and delete them,
//!   plus the prune calls.
//! * [`DockerClaim`] — one agent incarnation's claim on the resources it
//!   created, reaped from the supervisor's exit block.
//!
//! **Cleanup happens at exactly two moments** and there is no periodic sweeper:
//!
//! 1. **Runtime startup** ([`startup_cleanup`]) — every labeled resource is an
//!    orphan by definition (the process that could have owned it is gone), so
//!    all of them go, `unattributed` included, followed by a prune.
//! 2. **Agent exit** ([`DockerClaim::shutdown_and_reap`]) — that agent's
//!    resources go, plus a prune when the runtime is otherwise idle.
//!
//! The prune deletes one resource at a time and re-checks that the runtime is
//! still idle before each one, so a spawn landing mid-prune stops it rather
//! than losing the image it just pulled. See [`cleanup`].
//!
//! Both moments also sweep dangling **anonymous** volumes by age, outside that
//! gate. The daemon mints those during container create, so they never reach
//! the proxy's `POST /volumes/create` and carry no label of ours; an agent that
//! removes its own container without `-v` orphans one nothing labeled can find
//! again. The gate would mean never sweeping at all, because a runtime carrying
//! several agents is never idle, and it protects nothing here: an orphan cannot
//! come back to life.
//!
//! A teardown missed by a `SIGKILL -9` of the runtime therefore leaks until the
//! next restart. That is the deliberate trade: two well-understood moments beat
//! a background task whose interaction with in-flight spawns has to be argued
//! about.
//!
//! ## Enforcement
//!
//! On top of attribution, the proxy filters requests ([`policy`]): a create,
//! exec, volume, start or archive that would make a container privileged (a
//! privileged flag, an added capability, a host namespace, a device, a
//! security-profile downgrade, a daemon-managed restart) or bind-mount a host
//! path outside the agent's own worktree and agent dir is refused with a 403.
//! Plugin install and swarm entry are refused too, since each runs code outside
//! `/containers/create`. The fallback proxy applies the same filter with no
//! worktree roots.
//!
//! The filter alone is bypassable: the runtime and its agents share uid 1000
//! and the `docker` group, so an agent could open the relocated daemon socket
//! directly. The group fence closes that ([`crate::process_hardening`]): on the
//! dind/kata images the entrypoint starts the runtime with `CAP_SETGID`
//! (setpriv), and every child the runtime spawns drops the daemon socket's
//! group and gains `no_new_privs` in `pre_exec`, so a direct connect to
//! `/run/unc-docker/dockerd.sock` gets `EACCES`. When the group is reachable
//! but the capability is missing (an old gosu image), the fence fails closed:
//! agent spawns error rather than run unfenced.
//!
//! Two gaps remain, both documented at their site: the start-time mount
//! re-check cannot close the sub-millisecond window before the daemon's own
//! `mount(2)` (see [`proxy`]), and a container the agent legitimately runs in
//! its worktree still has no Landlock domain, so it can read anything the
//! agent itself can read there.

pub mod api;
pub mod claim;
pub mod cleanup;
pub mod policy;
pub mod proxy;
pub mod reclaim;

#[cfg(test)]
pub mod fake;

pub use claim::DockerClaim;
pub use cleanup::{agent_exit_cleanup, startup_cleanup};
pub use proxy::{DockerProxy, Labels};

use std::path::{Path, PathBuf};
use std::sync::Arc;

/// Label carrying the agent id, or [`UNATTRIBUTED`] for traffic that arrived
/// through the fallback socket. Every resource this runtime touches has it —
/// it is the key both cleanup paths filter on.
pub const LABEL_AGENT_ID: &str = "unc.agent-id";
/// Label carrying the runtime instance id. Informational: two runtimes sharing
/// one daemon (the bind-mounted host socket) each clean up only their own
/// agents, which the agent id already guarantees, but the runtime id is what
/// makes a stray container traceable to a machine.
pub const LABEL_RUNTIME_ID: &str = "unc.runtime-id";
/// Label carrying the proxy's process-local incarnation id. This is what stops
/// a stale teardown from deleting a live agent's containers: a respawn starts a
/// new process under the *same* agent id while the old supervisor is still
/// winding down, so an agent-id-only filter in that teardown would delete the
/// new incarnation's resources.
pub const LABEL_INCARNATION: &str = "unc.incarnation";
/// Label carrying the control plane's execution generation, when it supplied
/// one. Purely for humans reading `docker inspect` — it is an `Option<u64>` and
/// cannot carry the incarnation invariant on its own.
pub const LABEL_GENERATION: &str = "unc.execution-generation";

/// [`LABEL_AGENT_ID`] value for resources created through the fallback socket,
/// where the creator is by definition unknown. Reclaimed at runtime startup.
pub const UNATTRIBUTED: &str = "unattributed";

/// The default docker socket path. Also the path the fallback proxy serves when
/// the real daemon has been relocated (kata), and never bound when the upstream
/// *is* this path (bind-mounted host socket).
pub const DEFAULT_SOCKET: &str = "/var/run/docker.sock";

/// Everything the docker feature needs to know about the daemon it fronts.
///
/// Absent (`None` on the engine) whenever no daemon answered at boot, which is
/// the normal case for a runtime built from the plain `Dockerfile.runtime`. The
/// whole feature is then inert: no `DOCKER_HOST` stamped on agents, no proxies,
/// no cleanup.
#[derive(Debug, Clone)]
pub struct DockerContext {
    /// Unix socket of the real daemon. Everything the proxy forwards and every
    /// API call the reaper makes goes here.
    pub socket: PathBuf,
    /// This runtime's instance id, stamped as [`LABEL_RUNTIME_ID`].
    pub runtime_id: String,
    /// Whether the daemon belongs to this runtime alone (the kata dind guest
    /// runs its own dockerd; see `Dockerfile.kata-base`). Only an owned daemon
    /// is ever pruned — on a bind-mounted host socket a prune would eat the
    /// operator's own containers and images.
    pub owned: bool,
}

/// The docker settings the runtime reads from its environment at startup.
/// Captured once, because the runtime then removes `UNC_DOCKER_SOCKET` and
/// `UNC_DOCKER_OWNED` from its environment so agents never inherit them.
#[derive(Debug, Clone, Default)]
pub struct DockerEnv {
    pub unc_docker_socket: Option<String>,
    pub docker_host: Option<String>,
    pub owned: bool,
}

impl DockerEnv {
    pub(crate) fn removal_socket(&self) -> Option<PathBuf> {
        use std::os::unix::fs::FileTypeExt;
        let path = resolve_socket_path(self)?;
        std::fs::metadata(&path)
            .ok()?
            .file_type()
            .is_socket()
            .then_some(path)
    }

    pub fn capture() -> Self {
        Self {
            unc_docker_socket: std::env::var("UNC_DOCKER_SOCKET").ok(),
            docker_host: std::env::var("DOCKER_HOST").ok(),
            owned: std::env::var("UNC_DOCKER_OWNED")
                .map(|v| matches!(v.trim(), "1" | "true" | "TRUE" | "yes"))
                .unwrap_or(false),
        }
    }
}

impl DockerContext {
    /// Probe for a usable daemon.
    ///
    /// Socket resolution, first hit wins: `UNC_DOCKER_SOCKET` (the kata image
    /// sets it, because the daemon there is relocated so the default path can
    /// host the fallback proxy), then `DOCKER_HOST` when it is a `unix://` URL,
    /// then [`DEFAULT_SOCKET`]. Returns `None` unless `GET /_ping` answers, so
    /// a stale socket file or a daemon that has not come up yet leaves the
    /// feature off rather than breaking spawns.
    pub async fn detect(runtime_id: &str, env: &DockerEnv) -> Option<Arc<Self>> {
        let lookup = env.clone();
        let socket = crate::blocking::run_blocking(move || resolve_socket_path(&lookup))
            .await
            .ok()??;
        if let Err(e) = api::ping(&socket).await {
            tracing::info!(
                socket = %socket.display(),
                "docker socket present but not answering, docker integration disabled: {e}"
            );
            return None;
        }
        let owned = env.owned;
        tracing::info!(
            socket = %socket.display(),
            owned,
            "docker integration enabled"
        );
        Some(Arc::new(Self {
            socket,
            runtime_id: runtime_id.to_string(),
            owned,
        }))
    }

    /// Directory holding the per-agent proxy sockets, under `--repos-dir`.
    pub fn socket_dir(repos_dir: &Path) -> PathBuf {
        repos_dir.join("docker")
    }

    /// Socket path for one agent's proxy.
    pub fn agent_socket_path(repos_dir: &Path, agent_id: &str) -> PathBuf {
        Self::socket_dir(repos_dir).join(format!("{agent_id}.sock"))
    }

    /// Where the fallback proxy should listen, or `None` when the upstream *is*
    /// the default path (bind-mounted host socket) and binding there would mean
    /// proxying to ourselves.
    pub fn fallback_socket_path(&self) -> Option<PathBuf> {
        fallback_bind_path(Path::new(DEFAULT_SOCKET), &self.socket)
    }
}

/// Pick the path the fallback proxy should actually `bind`.
///
/// `None` when `default` and `upstream` are the same socket. Comparison is on
/// resolved paths, because on Debian `/var/run` is a symlink to `/run` and the
/// same socket therefore has two spellings.
///
/// The subtle part is the symlink. The docker-capable images point
/// `/var/run/docker.sock` at a directory the unprivileged runtime owns, because
/// `/run` itself is root-owned and the runtime cannot create anything there.
/// `bind(2)` will not follow a symlink in the final component: it wants to
/// create the node itself, sees something already at that name, and fails with
/// `EADDRINUSE`. So we bind the symlink's *target*, which lives in the
/// runtime-owned directory. `connect(2)` has no such rule, so clients opening
/// the default path still land on us. Verified in a privileged container: bind
/// on the link fails, bind on the target succeeds and the default path reaches
/// it.
fn fallback_bind_path(default: &Path, upstream: &Path) -> Option<PathBuf> {
    let same = std::fs::canonicalize(default)
        .ok()
        .zip(std::fs::canonicalize(upstream).ok())
        .map(|(a, b)| a == b)
        .unwrap_or(false);
    if same {
        return None;
    }
    match std::fs::read_link(default) {
        Ok(target) if target.is_absolute() => Some(target),
        // A relative link resolves against the directory holding the link.
        Ok(relative) => Some(default.parent()?.join(relative)),
        // Not a symlink (or unreadable): bind the path itself.
        Err(_) => Some(default.to_path_buf()),
    }
}

/// Resolve the daemon socket path from the captured environment, without
/// probing it.
fn resolve_socket_path(env: &DockerEnv) -> Option<PathBuf> {
    if let Some(p) = env.unc_docker_socket.as_deref().and_then(unix_socket_from) {
        return Some(p);
    }
    if let Some(p) = env.docker_host.as_deref().and_then(unix_socket_from) {
        return Some(p);
    }
    let default = PathBuf::from(DEFAULT_SOCKET);
    default.exists().then_some(default)
}

/// Accept either a bare path or a `unix://` URL; reject `tcp://` and friends
/// (the proxy speaks unix sockets only — a TCP daemon is somebody else's
/// deployment and we should not silently half-support it).
fn unix_socket_from(value: &str) -> Option<PathBuf> {
    let path = value.strip_prefix("unix://").unwrap_or(value);
    if !path.starts_with('/') {
        return None;
    }
    let path = PathBuf::from(path);
    path.exists().then_some(path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unix_socket_from_accepts_path_and_url() {
        let dir = tempfile::tempdir().unwrap();
        let sock = dir.path().join("docker.sock");
        std::fs::write(&sock, b"").unwrap();
        let as_url = format!("unix://{}", sock.display());
        assert_eq!(unix_socket_from(&as_url), Some(sock.clone()));
        assert_eq!(unix_socket_from(&sock.to_string_lossy()), Some(sock));
    }

    #[test]
    fn unix_socket_from_rejects_tcp_and_missing() {
        assert_eq!(unix_socket_from("tcp://127.0.0.1:2375"), None);
        assert_eq!(unix_socket_from("/nonexistent/docker.sock"), None);
    }

    #[test]
    fn fallback_is_none_when_upstream_is_the_default_path() {
        let dir = tempfile::tempdir().unwrap();
        let sock = dir.path().join("docker.sock");
        std::fs::write(&sock, b"").unwrap();
        assert_eq!(fallback_bind_path(&sock, &sock), None);
    }

    #[test]
    fn fallback_is_the_path_itself_when_it_is_not_a_symlink() {
        let dir = tempfile::tempdir().unwrap();
        let default = dir.path().join("docker.sock");
        let upstream = dir.path().join("dockerd.sock");
        assert_eq!(
            fallback_bind_path(&default, &upstream),
            Some(default.clone())
        );
    }

    /// The one that matters in the kata and dind images: the default path is a
    /// symlink into a directory the unprivileged runtime owns. Binding the link
    /// itself fails with EADDRINUSE, so the target is what we hand to `bind`.
    #[test]
    fn fallback_resolves_a_symlink_to_its_target() {
        let dir = tempfile::tempdir().unwrap();
        let owned = dir.path().join("fallback");
        std::fs::create_dir(&owned).unwrap();
        let target = owned.join("docker.sock");
        let default = dir.path().join("docker.sock");
        // Deliberately dangling: this is the state at boot, before the runtime
        // has bound anything.
        std::os::unix::fs::symlink(&target, &default).unwrap();

        assert_eq!(
            fallback_bind_path(&default, Path::new("/nope")),
            Some(target)
        );
    }

    #[test]
    fn fallback_resolves_a_relative_symlink_against_its_own_directory() {
        let dir = tempfile::tempdir().unwrap();
        let owned = dir.path().join("fallback");
        std::fs::create_dir(&owned).unwrap();
        let default = dir.path().join("docker.sock");
        std::os::unix::fs::symlink("fallback/docker.sock", &default).unwrap();

        assert_eq!(
            fallback_bind_path(&default, Path::new("/nope")),
            Some(dir.path().join("fallback/docker.sock"))
        );
    }
}
