//! One agent incarnation's claim on the docker resources it created.
//!
//! Modelled on [`McpProxyClaim`](crate::mcp_proxy::McpProxyClaim), because the
//! hazard is the same one. A manual respawn stops a live process and starts a
//! replacement immediately, so the new incarnation's proxy is registered while
//! the old supervisor is still winding down. An unconditional
//! "delete everything labeled with this agent id" in that teardown would kill
//! the *new* incarnation's containers. Every teardown that belongs to a
//! particular incarnation therefore goes through a claim, which only ever
//! touches what its own incarnation created.
//!
//! Teardowns that are not tied to an incarnation — `StopAgent`, engine shutdown
//! — stay unconditional, exactly as they are for the MCP proxy: they are
//! ordered before any replacement spawn.

use std::collections::HashMap;
use std::sync::Arc;

use tokio::sync::RwLock;
use tokio::task::JoinHandle;

use super::proxy::{DockerProxy, Labels};
use super::{cleanup, DockerContext, LABEL_AGENT_ID, LABEL_INCARNATION};
use crate::types::AgentId;

/// Live proxies, one per agent incarnation. Also the runtime's answer to "is
/// any agent able to touch docker right now?" — a proxy exists for exactly as
/// long as an incarnation that could create a container, which is what gates
/// the prune at agent exit.
pub type ProxyRegistry = Arc<ProxyState>;

#[derive(Default)]
pub struct ProxyState {
    proxies: RwLock<HashMap<AgentId, Arc<DockerProxy>>>,
    creates: std::sync::Mutex<HashMap<AgentId, usize>>,
    creates_changed: tokio::sync::Notify,
}

impl std::ops::Deref for ProxyState {
    type Target = RwLock<HashMap<AgentId, Arc<DockerProxy>>>;
    fn deref(&self) -> &Self::Target {
        &self.proxies
    }
}

pub(super) struct CreateRequest {
    registry: ProxyRegistry,
    agent: AgentId,
}

impl ProxyState {
    pub(super) fn begin_create(self: &Arc<Self>, agent: &AgentId) -> CreateRequest {
        *self
            .creates
            .lock()
            .unwrap()
            .entry(agent.clone())
            .or_default() += 1;
        CreateRequest {
            registry: self.clone(),
            agent: agent.clone(),
        }
    }

    pub(crate) async fn wait_for_creates(&self, agent: &AgentId) {
        loop {
            let changed = self.creates_changed.notified();
            tokio::pin!(changed);
            changed.as_mut().enable();
            if !self.creates.lock().unwrap().contains_key(agent) {
                return;
            }
            changed.await;
        }
    }
}

impl Drop for CreateRequest {
    fn drop(&mut self) {
        let mut creates = self.registry.creates.lock().unwrap();
        let count = creates
            .get_mut(&self.agent)
            .expect("active create is registered");
        *count -= 1;
        if *count == 0 {
            creates.remove(&self.agent);
            self.registry.creates_changed.notify_waiters();
        }
    }
}

/// A claim captured at spawn and cashed in by the supervisor's exit block.
#[derive(Clone)]
pub struct DockerClaim {
    inner: Option<Arc<ClaimInner>>,
}

struct ClaimInner {
    ctx: Arc<DockerContext>,
    registry: ProxyRegistry,
    agent_id: AgentId,
    incarnation: u64,
}

impl DockerClaim {
    /// A claim that does nothing: no daemon, or this agent never got a proxy.
    pub fn none() -> Self {
        Self { inner: None }
    }

    pub fn new(
        ctx: Arc<DockerContext>,
        registry: ProxyRegistry,
        agent_id: AgentId,
        incarnation: u64,
    ) -> Self {
        Self {
            inner: Some(Arc::new(ClaimInner {
                ctx,
                registry,
                agent_id,
                incarnation,
            })),
        }
    }

    /// Shut down this incarnation's proxy and delete what it created.
    ///
    /// The registry entry is only removed when it is still *ours* — a
    /// replacement that registered in the meantime is left alone, and so are
    /// its containers, because the reap filters on the incarnation label as
    /// well as the agent id.
    ///
    /// Prunes when no proxy remains after ours is gone: an empty registry means
    /// no agent can currently create anything, which is the only moment where
    /// deleting every unused image cannot pull the rug out from under a
    /// concurrent test run. The returned handle is that prune task — callers
    /// drop it (a prune runs for minutes and nothing may wait on it), tests
    /// await it.
    pub async fn shutdown_and_reap(&self) -> Option<JoinHandle<()>> {
        let inner = self.inner.as_ref()?;

        let (proxy, remaining) = {
            let mut registry = inner.registry.write().await;
            let ours = match registry.get(&inner.agent_id) {
                Some(p) if p.incarnation() == inner.incarnation => registry.remove(&inner.agent_id),
                _ => None,
            };
            (ours, registry.len())
        };
        if let Some(proxy) = proxy {
            proxy.shutdown().await;
        }

        let filters = vec![
            format!("{LABEL_AGENT_ID}={}", inner.agent_id),
            format!("{LABEL_INCARNATION}={}", inner.incarnation),
        ];
        cleanup::agent_exit_cleanup(&inner.ctx, &inner.registry, &filters, remaining == 0).await
    }
}

/// Start a proxy for one agent and register it. Returns the claim and the
/// `DOCKER_HOST` value to stamp on the agent, or `None` when there is no daemon
/// or no `--repos-dir` to put the socket in.
///
/// A bind/start failure is distinct from an unconfigured daemon. The caller
/// can report it without preventing the agent from starting.
pub async fn start_for_agent(
    ctx: Option<&Arc<DockerContext>>,
    registry: &ProxyRegistry,
    repos_dir: Option<&std::path::Path>,
    agent_id: &AgentId,
    execution_generation: Option<u64>,
    bind_roots: Vec<super::policy::BindRoot>,
) -> std::io::Result<Option<(DockerClaim, String)>> {
    let (Some(ctx), Some(repos_dir)) = (ctx, repos_dir) else {
        return Ok(None);
    };
    let incarnation = super::proxy::next_incarnation();
    let socket_path = DockerContext::agent_socket_path(repos_dir, &agent_id.0);
    let labels = Labels::for_agent(
        &agent_id.0,
        &ctx.runtime_id,
        incarnation,
        execution_generation,
    );
    // Binds may target the agent's own proxy socket (testcontainers' Ryuk) or
    // the fallback socket: both route through a filtering proxy, so neither
    // reaches the raw daemon.
    let policy = super::policy::Policy::new(
        bind_roots,
        vec![
            socket_path.clone(),
            std::path::PathBuf::from(super::DEFAULT_SOCKET),
        ],
    );

    let proxy = Arc::new(
        DockerProxy::start_tracked(
            ctx.socket.clone(),
            socket_path.clone(),
            labels,
            policy,
            incarnation,
            Some((Arc::downgrade(registry), agent_id.clone())),
        )
        .await?,
    );
    let docker_host = proxy.docker_host();
    registry
        .write()
        .await
        .insert(agent_id.clone(), Arc::clone(&proxy));

    Ok(Some((
        DockerClaim::new(
            Arc::clone(ctx),
            Arc::clone(registry),
            agent_id.clone(),
            incarnation,
        ),
        docker_host,
    )))
}

/// Unconditional teardown for the paths that are not tied to an incarnation:
/// `StopAgent`, engine shutdown, and a cancelled spawn. Removes whatever proxy
/// is registered for the agent and reaps by agent id alone.
pub async fn reap_agent_unconditionally(
    ctx: Option<&Arc<DockerContext>>,
    registry: &ProxyRegistry,
    agent_id: &AgentId,
) -> Option<JoinHandle<()>> {
    let ctx = ctx?;
    let (proxy, remaining) = {
        let mut registry = registry.write().await;
        let proxy = registry.remove(agent_id);
        (proxy, registry.len())
    };
    if let Some(proxy) = proxy {
        proxy.shutdown().await;
    }
    let filters = vec![format!("{LABEL_AGENT_ID}={agent_id}")];
    cleanup::agent_exit_cleanup(ctx, registry, &filters, remaining == 0).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::docker::fake::FakeDaemon;

    fn ctx(daemon: &FakeDaemon) -> Arc<DockerContext> {
        Arc::new(DockerContext {
            socket: daemon.socket().to_path_buf(),
            runtime_id: "rt1".into(),
            owned: true,
        })
    }

    async fn delete_paths(daemon: &FakeDaemon) -> Vec<String> {
        daemon
            .requests()
            .await
            .into_iter()
            .filter(|r| r.method == "DELETE")
            .map(|r| r.path)
            .collect()
    }

    async fn list_filters(daemon: &FakeDaemon) -> Vec<String> {
        daemon
            .requests()
            .await
            .into_iter()
            .filter(|r| r.method == "GET" && r.path.contains("filters="))
            .map(|r| {
                url::form_urlencoded::parse(r.path.split_once("filters=").unwrap().1.as_bytes())
                    .map(|(k, v)| format!("{k}{v}"))
                    .collect()
            })
            .collect()
    }

    #[tokio::test]
    async fn a_claim_reaps_its_own_incarnation_and_removes_its_socket() {
        let daemon = FakeDaemon::start().await;
        daemon
            .respond("/containers/json", serde_json::json!([{"Id": "c1"}]))
            .await;
        let repos = tempfile::tempdir().unwrap();
        let registry: ProxyRegistry = Arc::default();
        let agent = AgentId("agent1".into());

        let (claim, docker_host) = start_for_agent(
            Some(&ctx(&daemon)),
            &registry,
            Some(repos.path()),
            &agent,
            Some(4),
            Vec::new(),
        )
        .await
        .unwrap()
        .unwrap();
        let socket = docker_host.strip_prefix("unix://").unwrap().to_string();
        assert!(std::path::Path::new(&socket).exists());

        // The incarnation counter is process-global and tests run in parallel,
        // so read the value rather than assuming it.
        let incarnation = registry.read().await[&agent].incarnation();

        claim.shutdown_and_reap().await;
        assert!(!std::path::Path::new(&socket).exists());
        assert!(registry.read().await.is_empty());
        assert_eq!(
            delete_paths(&daemon).await[0],
            "/containers/c1?force=true&v=true"
        );
        assert!(list_filters(&daemon)
            .await
            .iter()
            .all(|f| f.contains("unc.agent-id=agent1")
                && f.contains(&format!("unc.incarnation={incarnation}"))));
    }

    /// The reason claims exist: a respawn registers a new proxy under the same
    /// agent id while the old supervisor is still finishing.
    #[tokio::test]
    async fn a_stale_claim_leaves_the_replacement_alone() {
        let daemon = FakeDaemon::start().await;
        let repos = tempfile::tempdir().unwrap();
        let registry: ProxyRegistry = Arc::default();
        let agent = AgentId("agent1".into());
        let ctx = ctx(&daemon);

        let (old_claim, _) = start_for_agent(
            Some(&ctx),
            &registry,
            Some(repos.path()),
            &agent,
            None,
            Vec::new(),
        )
        .await
        .unwrap()
        .unwrap();
        let old_incarnation = registry.read().await[&agent].incarnation();
        let (_new_claim, new_host) = start_for_agent(
            Some(&ctx),
            &registry,
            Some(repos.path()),
            &agent,
            None,
            Vec::new(),
        )
        .await
        .unwrap()
        .unwrap();
        let new_incarnation = registry.read().await[&agent].incarnation();
        assert_ne!(old_incarnation, new_incarnation);

        old_claim.shutdown_and_reap().await;

        // The replacement is still registered and still serving.
        let registered = registry.read().await;
        assert_eq!(registered.len(), 1);
        assert_eq!(registered[&agent].docker_host(), new_host);
        drop(registered);

        // And the reap was scoped to the old incarnation, so the replacement's
        // containers were never candidates.
        let incarnations: Vec<String> = list_filters(&daemon)
            .await
            .into_iter()
            .filter(|f| f.contains("unc.incarnation"))
            .collect();
        assert!(
            incarnations
                .iter()
                .all(|f| f.contains(&format!("unc.incarnation={old_incarnation}"))),
            "{incarnations:?}"
        );
    }

    /// A prune while another agent is live would delete the image it just
    /// pulled. The registry is the liveness signal.
    #[tokio::test]
    async fn no_prune_while_another_agent_still_has_a_proxy() {
        let daemon = FakeDaemon::start().await;
        let repos = tempfile::tempdir().unwrap();
        let registry: ProxyRegistry = Arc::default();
        let ctx = ctx(&daemon);

        let (claim_a, _) = start_for_agent(
            Some(&ctx),
            &registry,
            Some(repos.path()),
            &AgentId("a".into()),
            None,
            Vec::new(),
        )
        .await
        .unwrap()
        .unwrap();
        let (claim_b, _) = start_for_agent(
            Some(&ctx),
            &registry,
            Some(repos.path()),
            &AgentId("b".into()),
            None,
            Vec::new(),
        )
        .await
        .unwrap()
        .unwrap();

        // A reclaim task still comes back — it sweeps orphaned anonymous
        // volumes, which is safe with agent b live. Join it, then prove the
        // pruning half of it stayed shut.
        claim_a
            .shutdown_and_reap()
            .await
            .expect("an owned daemon always gets a reclaim task")
            .await
            .unwrap();
        assert!(
            !daemon
                .requests()
                .await
                .iter()
                .any(|r| r.path.contains("prune") || r.path == "/images/json"),
            "pruned while agent b was still live"
        );

        // The prune is detached; join it before asserting it happened.
        claim_b.shutdown_and_reap().await.unwrap().await.unwrap();
        let paths: Vec<String> = daemon
            .requests()
            .await
            .into_iter()
            .map(|r| r.path)
            .collect();
        assert!(
            paths.iter().any(|p| p == "/images/json") && paths.iter().any(|p| p.contains("prune")),
            "the last agent out should prune: {paths:?}"
        );
    }

    #[tokio::test]
    async fn unconditional_reap_filters_on_the_agent_id_alone() {
        let daemon = FakeDaemon::start().await;
        let repos = tempfile::tempdir().unwrap();
        let registry: ProxyRegistry = Arc::default();
        let agent = AgentId("agent1".into());
        let ctx = ctx(&daemon);
        start_for_agent(
            Some(&ctx),
            &registry,
            Some(repos.path()),
            &agent,
            None,
            Vec::new(),
        )
        .await
        .unwrap()
        .unwrap();

        reap_agent_unconditionally(Some(&ctx), &registry, &agent).await;
        assert!(registry.read().await.is_empty());
        assert!(list_filters(&daemon)
            .await
            .iter()
            .all(|f| f == r#"{"label":["unc.agent-id=agent1"]}"#));
    }

    #[tokio::test]
    async fn proxy_bind_failure_is_distinct_from_unconfigured_docker() {
        let daemon = FakeDaemon::start().await;
        let repos = tempfile::NamedTempFile::new().unwrap();
        let registry: ProxyRegistry = Arc::default();
        assert!(start_for_agent(
            Some(&ctx(&daemon)),
            &registry,
            Some(repos.path()),
            &AgentId::new("bind-failure"),
            Some(4),
            Vec::new(),
        )
        .await
        .is_err());
        assert!(registry.read().await.is_empty());
    }

    #[tokio::test]
    async fn a_claim_without_a_daemon_is_inert() {
        DockerClaim::none().shutdown_and_reap().await;
        let registry: ProxyRegistry = Arc::default();
        assert!(start_for_agent(
            None,
            &registry,
            None,
            &AgentId("a".into()),
            None,
            Vec::new()
        )
        .await
        .unwrap()
        .is_none());
        reap_agent_unconditionally(None, &registry, &AgentId("a".into())).await;
    }
}
