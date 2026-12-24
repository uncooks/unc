use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use tokio::time::Instant;

use super::{
    wait_for_spawn_filesystem, DeferredSpawnTerminal, RuntimeEngine, StopTarget,
    TerminalCompletion, WorkspaceClaimKind,
};
use crate::blocking::BlockingExecutor;
use crate::types::AgentId;
use crate::wire::{RemoveAgentDataAckResult, RetainedCheckoutSession};

mod moves;
pub(super) use super::agent_sessions::RemovalScope as Scope;

pub(crate) const MAX_AGENT_REMOVALS: usize = 8;
const REMOVAL_TIME_LIMIT: Duration = Duration::from_secs(60);
const REMOVAL_FILE_CONCURRENCY: usize = 2;
const SERVICE_EXIT_POLL: Duration = Duration::from_millis(25);
const DOCKER_REMOVAL_SETTLE_TIMEOUT: Duration = Duration::from_secs(2);
const DOCKER_REMOVAL_POLL: Duration = Duration::from_millis(50);

struct ClaimedWorkspaces {
    checkouts: Vec<PathBuf>,
    _lease: Arc<super::WorkspaceClaimLease>,
}

enum Incomplete {
    Busy,
    Blocked(&'static str),
}

impl Incomplete {
    fn answer(self) -> RemoveAgentDataAckResult {
        RemoveAgentDataAckResult {
            done: false,
            retry_soon: matches!(self, Self::Busy).then_some(true),
            error: match self {
                Self::Busy => None,
                Self::Blocked(reason) => Some(reason.into()),
            },
            session: None,
        }
    }
}

pub(crate) fn busy_answer() -> serde_json::Value {
    serde_json::to_value(Incomplete::Busy.answer()).expect("removal answer serializes")
}

pub(crate) fn failed_answer() -> serde_json::Value {
    serde_json::to_value(
        Incomplete::Blocked("The runtime could not finish removing the agent data.").answer(),
    )
    .expect("removal answer serializes")
}

fn file_executor() -> &'static BlockingExecutor {
    static FILES: OnceLock<BlockingExecutor> = OnceLock::new();
    FILES.get_or_init(|| BlockingExecutor::named("agent-removal", REMOVAL_FILE_CONCURRENCY))
}

#[derive(Default)]
pub(super) struct SessionUses(Mutex<HashMap<AgentId, SessionUse>>);

enum SessionUse {
    Reading(usize),
    Removing,
}

pub(super) struct SessionUseGuard {
    uses: Arc<SessionUses>,
    agent: AgentId,
}

impl SessionUses {
    pub(super) fn reading(&self, agent: &AgentId) -> bool {
        matches!(
            self.0.lock().unwrap().get(agent),
            Some(SessionUse::Reading(_))
        )
    }

    pub(super) fn read(self: &Arc<Self>, agent: &AgentId) -> Option<SessionUseGuard> {
        let mut uses = self.0.lock().unwrap();
        match uses.entry(agent.clone()).or_insert(SessionUse::Reading(0)) {
            SessionUse::Removing => return None,
            SessionUse::Reading(readers) => *readers += 1,
        }
        Some(SessionUseGuard {
            uses: self.clone(),
            agent: agent.clone(),
        })
    }

    fn remove(self: &Arc<Self>, agent: &AgentId) -> Option<SessionUseGuard> {
        let mut uses = self.0.lock().unwrap();
        let std::collections::hash_map::Entry::Vacant(slot) = uses.entry(agent.clone()) else {
            return None;
        };
        slot.insert(SessionUse::Removing);
        Some(SessionUseGuard {
            uses: self.clone(),
            agent: agent.clone(),
        })
    }
}

impl Drop for SessionUseGuard {
    fn drop(&mut self) {
        let mut uses = self.uses.0.lock().unwrap();
        match uses.get_mut(&self.agent) {
            Some(SessionUse::Reading(readers)) if *readers > 1 => *readers -= 1,
            _ => {
                uses.remove(&self.agent);
            }
        }
    }
}

#[derive(Clone, Copy)]
struct RemovalDeadline(Instant);

impl RemovalDeadline {
    fn check(self, agent: &AgentId, phase: &'static str) -> Result<(), Incomplete> {
        if Instant::now() >= self.0 {
            tracing::error!(agent_id = %agent, phase, "agent removal deadline elapsed");
            Err(Incomplete::Busy)
        } else {
            Ok(())
        }
    }
}

const STOP_REASON: &str = "Agent data is being removed.";

impl RuntimeEngine {
    pub(super) fn begin_fork_read(
        &self,
        source: &crate::types::ForkSource,
    ) -> crate::types::Result<SessionUseGuard> {
        self.session_uses.read(&source.agent_id).ok_or_else(|| {
            crate::types::RuntimeError::Other("The source agent's data is being removed.".into())
        })
    }

    /// Revalidate a parked fork without recreating the source agent's journal.
    pub(super) async fn check_fork_conversation(
        &self,
        source: &crate::types::ForkSource,
    ) -> crate::types::Result<()> {
        let Some(records) = self.conversation_records() else {
            return Ok(());
        };
        let session = source.session_id.clone();
        let given_up = super::blocking_phase(move || Ok(records.is_given_up(&session)?)).await;
        match given_up {
            Ok(false) => Ok(()),
            Ok(true) => Err(crate::types::RuntimeError::Other(
                super::agent_sessions::MISSING_SESSION.into(),
            )),
            Err(error) => {
                tracing::error!(agent_id = %source.agent_id, %error, "could not check fork source conversation");
                Err(crate::types::RuntimeError::Other(
                    "The runtime could not verify the source conversation.".into(),
                ))
            }
        }
    }

    pub(crate) fn removal_would_interrupt_read(&self, agent: &AgentId) -> bool {
        self.session_uses.reading(agent)
    }

    pub(super) async fn remove_agent_data(
        &self,
        agent: AgentId,
        scope: Scope,
    ) -> serde_json::Value {
        if !super::is_safe_filename(&agent.0) {
            return failed_answer();
        }
        let deadline = RemovalDeadline(Instant::now() + REMOVAL_TIME_LIMIT);
        let Some(removal) = self.session_uses.remove(&agent) else {
            return busy_answer();
        };
        let engine = self.clone();
        let id = agent.clone();
        let work = tokio::spawn(async move {
            let _removal = removal;
            engine.try_remove_agent_data(&id, scope, deadline).await
        });
        let result = match work.await {
            Ok(result) => result,
            Err(error) => {
                tracing::error!(agent_id = %agent, %error, "agent removal task ended abnormally");
                return failed_answer();
            }
        };
        let answer = match result {
            Ok(session) => RemoveAgentDataAckResult {
                done: true,
                retry_soon: None,
                error: None,
                session,
            },
            Err(reason) => reason.answer(),
        };
        serde_json::to_value(answer).expect("removal answer serializes")
    }

    async fn try_remove_agent_data(
        &self,
        agent: &AgentId,
        scope: Scope,
        deadline: RemovalDeadline,
    ) -> Result<Option<RetainedCheckoutSession>, Incomplete> {
        deadline.check(agent, "stop executions")?;
        let stopped_paths = self.stop_agent_for_removal(agent, deadline).await?;
        deadline.check(agent, "stop services")?;
        self.stop_services_for_removal(agent, deadline).await?;
        deadline.check(agent, "cancel worktree cleanup")?;
        self.cancel_cleanup_for_agent(agent)
            .await
            .map_err(|error| {
                tracing::warn!(agent_id = %agent, %error, "worktree cleanup has not stopped");
                Incomplete::Busy
            })?;

        deadline.check(agent, "claim checkouts")?;
        let workspaces = self.claim_removal_workspaces(agent, deadline).await?;
        deadline.check(agent, "capture final snapshots")?;
        let _build = match self
            .signal_tx
            .snapshots
            .capture_for_agent_removal(
                agent,
                workspaces.checkouts.clone(),
                stopped_paths,
                file_executor(),
                deadline.0,
            )
            .await
        {
            Ok(permit) => permit,
            Err(error) if error.kind() == std::io::ErrorKind::TimedOut => {
                tracing::error!(agent_id = %agent, phase = "capture final snapshots", "agent removal deadline elapsed");
                return Err(Incomplete::Busy);
            }
            Err(error) => {
                tracing::error!(agent_id = %agent, %error, "agent removal could not join snapshot work");
                return Err(Incomplete::Blocked(
                    "The runtime could not finish capturing the agent's snapshots.",
                ));
            }
        };
        deadline.check(agent, "move agent data")?;
        let session = self
            .move_agent_data(agent, scope, &workspaces, deadline)
            .await?;
        deadline.check(agent, "finish move")?;
        Ok(session)
    }

    async fn stop_agent_for_removal(
        &self,
        agent: &AgentId,
        deadline: RemovalDeadline,
    ) -> Result<HashSet<PathBuf>, Incomplete> {
        let mut stopped_paths = HashSet::new();
        loop {
            let changed = self.workspace_claims.changed.notified();
            tokio::pin!(changed);
            changed.as_mut().enable();
            let (mut completions, filesystem, admitting) = {
                let agents = self.agents.read().await;
                let spawning = self.spawning.read().await;
                let mut deferred = self.deferred_spawns.write().await;
                let terminals = self.terminal_completions.read().await;
                deadline.check(agent, "request execution stop")?;

                let mut completions: Vec<_> = terminals
                    .iter()
                    .filter(|(key, completion)| {
                        &key.agent_id == agent && !*completion.state.borrow()
                    })
                    .map(|(_, completion)| {
                        completion.removal.cancel();
                        completion.subscribe()
                    })
                    .collect();
                let mut filesystem = None;
                if let Some(handle) = agents.get(agent) {
                    if let Some(path) = &handle.worktree_path {
                        stopped_paths.insert(path.clone());
                    }
                    completions.push(handle.completion.subscribe());
                    StopTarget::Live(handle).request(Some(STOP_REASON.into()));
                    handle.completion.removal.cancel();
                }
                if let Some(reservation) = spawning.get(agent) {
                    completions.push(reservation.completion.subscribe());
                    filesystem = Some((
                        reservation.filesystem_ops.clone(),
                        reservation.filesystem_notify.clone(),
                    ));
                    StopTarget::Starting(reservation).request(None);
                    reservation.completion.removal.cancel();
                }
                if let Some(entry) = deferred.remove(agent) {
                    StopTarget::Deferred(&entry).request(None);
                    let engine = self.clone();
                    let agent = agent.clone();
                    tokio::spawn(async move {
                        engine
                            .finish_deferred_spawn(
                                &agent,
                                entry,
                                DeferredSpawnTerminal::Stopped,
                                None,
                                true,
                            )
                            .await;
                    });
                }
                let admitting = self
                    .workspace_claims
                    .has_claim(agent, WorkspaceClaimKind::SpawnAdmission);
                (completions, filesystem, admitting)
            };
            if completions.is_empty() && !admitting {
                return Ok(stopped_paths);
            }

            // These are observations of ownership and file writers; the
            // supervisor and blocking jobs own their work through completion.
            tokio::time::timeout_at(deadline.0, async {
                for completion in &mut completions {
                    TerminalCompletion::wait(completion).await.map_err(|()| {
                        tracing::error!(agent_id = %agent, "agent stopped without storing terminal facts");
                        Incomplete::Blocked("The runtime could not confirm that the agent stopped.")
                    })?;
                }
                if let Some((count, notify)) = filesystem {
                    wait_for_spawn_filesystem(&count, &notify, 0).await;
                    loop {
                        let released = notify.notified();
                        tokio::pin!(released);
                        released.as_mut().enable();
                        if !self.spawning.read().await.get(agent).is_some_and(|reservation| {
                            Arc::ptr_eq(&count, &reservation.filesystem_ops)
                        }) {
                            break;
                        }
                        released.await;
                    }
                }
                if completions.is_empty() && admitting {
                    changed.await;
                }
                Ok(())
            }).await.map_err(|_| {
                tracing::error!(agent_id = %agent, phase = "wait for executions", "agent removal deadline elapsed");
                Incomplete::Busy
            })??;
        }
    }

    async fn stop_services_for_removal(
        &self,
        agent: &AgentId,
        deadline: RemovalDeadline,
    ) -> Result<(), Incomplete> {
        let _claim = self
            .workspace_claims
            .try_claim(
                super::WorkspaceClaimKeys {
                    agent_id: Some(agent.clone()),
                    workspaces: Vec::new(),
                },
                WorkspaceClaimKind::AgentOperation,
            )
            .map_err(|_| Incomplete::Busy)?;

        deadline.check(agent, "stop dev server")?;
        let dev = self.dev_servers.read().await.get(agent).map(|server| {
            server
                .stopped
                .store(true, std::sync::atomic::Ordering::SeqCst);
            server.removal_capacity.cancel();
            (server.pgid, server.reaped.clone())
        });
        if let Some((pgid, reaped)) = dev {
            reap_service_group(agent, pgid, reaped, deadline).await?;
            self.dev_servers.write().await.remove(agent);
        }

        deadline.check(agent, "stop Playwright dashboard")?;
        self.reap_playwright_dashboard(agent, deadline).await?;

        deadline.check(agent, "stop Playwright daemons")?;
        if let Some(roots) = &self.cleanup_roots {
            let cache = roots
                .runtime_private
                .descriptor_path()
                .join(&agent.0)
                .join("playwright-cache");
            let id = agent.clone();
            let pids = file_executor().run(move || {
                deadline.check(&id, "stop Playwright daemons")?;
                Ok(crate::playwright::kill_daemons_for_cache(&cache))
            }).await.map_err(|error| {
                tracing::error!(agent_id = %agent, %error, "Playwright daemon stop worker failed");
                Incomplete::Blocked("The runtime could not stop the agent's browser sessions.")
            })??;
            if !pids.is_empty() {
                wait_for_service_exit(agent, deadline, move || {
                    pids.iter()
                        .any(|pid| super::process_tree::process_is_running(*pid as u32))
                })
                .await?;
            }
        }

        deadline.check(agent, "stop MCP proxy")?;
        let proxy = self.mcp_proxies.write().await.remove(agent);
        if let Some(proxy) = proxy {
            proxy.shutdown().await;
        }

        deadline.check(agent, "stop Docker proxy")?;
        let proxy = self.docker_proxies.write().await.remove(agent);
        if let Some(proxy) = proxy {
            proxy.shutdown().await;
        }
        tokio::time::timeout_at(deadline.0, self.docker_proxies.wait_for_creates(agent))
            .await
            .map_err(|_| {
                tracing::error!(agent_id = %agent, phase = "wait for Docker creates", "agent removal deadline elapsed");
                Incomplete::Busy
            })?;
        self.remove_agent_containers(agent, deadline).await
    }

    pub(super) async fn stop_playwright_dashboard_checked(&self, agent: &AgentId) {
        const DASHBOARD_STOP_LIMIT: Duration = Duration::from_secs(10);
        let deadline = RemovalDeadline(Instant::now() + DASHBOARD_STOP_LIMIT);
        let _ = self.reap_playwright_dashboard(agent, deadline).await;
    }

    async fn reap_playwright_dashboard(
        &self,
        agent: &AgentId,
        deadline: RemovalDeadline,
    ) -> Result<(), Incomplete> {
        let dashboard = self
            .playwright_dashboards
            .read()
            .await
            .get(agent)
            .map(|dashboard| (dashboard.pgid, dashboard.reaped.clone()));
        if let Some((pgid, reaped)) = dashboard {
            reap_service_group(agent, pgid, reaped, deadline).await?;
            let mut dashboards = self.playwright_dashboards.write().await;
            if dashboards
                .get(agent)
                .is_some_and(|handle| handle.pgid == pgid)
            {
                dashboards.remove(agent);
            }
        }

        Ok(())
    }

    async fn remove_agent_containers(
        &self,
        agent: &AgentId,
        deadline: RemovalDeadline,
    ) -> Result<(), Incomplete> {
        use crate::docker::{api, reclaim::HELPER_LABEL_PREFIX, LABEL_AGENT_ID, LABEL_RUNTIME_ID};

        deadline.check(agent, "find Docker daemon")?;
        let socket = if let Some(docker) = &self.docker {
            Some((docker.socket.clone(), docker.runtime_id.clone()))
        } else if let Some((env, runtime_id)) = self.docker_env.clone().zip(self.runtime_id.clone())
        {
            let id = agent.clone();
            file_executor()
                .run(move || {
                    deadline.check(&id, "find Docker daemon")?;
                    Ok(env.removal_socket().map(|socket| (socket, runtime_id)))
                })
                .await
                .map_err(|error| {
                    tracing::error!(agent_id = %agent, %error, "Docker socket probe worker failed");
                    Incomplete::Blocked("The runtime could not find the Docker daemon.")
                })??
        } else {
            None
        };
        let Some((socket, runtime_id)) = socket else {
            return Ok(());
        };

        let docker_error = |error: api::DockerApiError| {
            tracing::warn!(agent_id = %agent, path = %socket.display(), %error, "could not confirm Docker container removal");
            Incomplete::Blocked(
                "The runtime could not confirm that Docker removed the agent's containers.",
            )
        };
        for label in [agent.0.clone(), format!("{HELPER_LABEL_PREFIX}{agent}")] {
            deadline.check(agent, "list Docker containers")?;
            let labels = [
                format!("{LABEL_RUNTIME_ID}={runtime_id}"),
                format!("{LABEL_AGENT_ID}={label}"),
            ];
            let containers = match api::checked_container_ids(&socket, &labels).await {
                Err(api::DockerApiError::Connect { source, .. })
                    if source.kind() == std::io::ErrorKind::PermissionDenied
                        && self.docker.is_none() =>
                {
                    if !self
                        .docker_access_denied_logged
                        .swap(true, std::sync::atomic::Ordering::Relaxed)
                    {
                        tracing::info!(path = %socket.display(), "Docker socket is not accessible to this runtime");
                    }
                    return Ok(());
                }
                result => result.map_err(docker_error)?,
            };
            if containers.is_empty() {
                continue;
            }
            for container in containers {
                deadline.check(agent, "remove Docker container")?;
                api::remove_container(&socket, &container)
                    .await
                    .map_err(docker_error)?;
            }
            let settle_by = (Instant::now() + DOCKER_REMOVAL_SETTLE_TIMEOUT).min(deadline.0);
            loop {
                deadline.check(agent, "verify Docker containers are gone")?;
                if api::checked_container_ids(&socket, &labels)
                    .await
                    .map_err(docker_error)?
                    .is_empty()
                {
                    break;
                }
                if Instant::now() >= settle_by {
                    tracing::debug!(agent_id = %agent, label, "Docker container removal is still in progress");
                    return Err(Incomplete::Busy);
                }
                tokio::time::sleep_until((Instant::now() + DOCKER_REMOVAL_POLL).min(settle_by))
                    .await;
            }
        }
        Ok(())
    }

    async fn retained_checkout_session(
        &self,
        agent: &AgentId,
        deadline: RemovalDeadline,
    ) -> Result<Option<RetainedCheckoutSession>, Incomplete> {
        let Some(records) = self.conversation_records() else {
            return Ok(None);
        };
        let id = agent.clone();
        let result = file_executor()
            .run(move || {
                deadline.check(&id, "read kept conversation")?;
                records.current(&id).map_err(|error| {
                    tracing::error!(agent_id = %id, %error, "could not read retained conversation");
                    Incomplete::Blocked("The runtime could not read the kept conversation.")
                })
            })
            .await
            .map_err(|error| {
                tracing::error!(agent_id = %agent, %error, "retained conversation reader ended abnormally");
                Incomplete::Blocked("The runtime could not read the kept conversation.")
            })?;
        result
    }

    async fn claim_removal_workspaces(
        &self,
        agent: &AgentId,
        deadline: RemovalDeadline,
    ) -> Result<ClaimedWorkspaces, Incomplete> {
        let mut keys = super::WorkspaceClaimKeys {
            agent_id: Some(agent.clone()),
            workspaces: Vec::new(),
        };
        let Some(roots) = self.cleanup_roots.clone() else {
            let lease = self
                .workspace_claims
                .try_claim(keys, WorkspaceClaimKind::Removing)
                .map_err(|_| Incomplete::Busy)?;
            return Ok(ClaimedWorkspaces {
                checkouts: Vec::new(),
                _lease: lease,
            });
        };
        let id = agent.clone();
        let discover = roots.clone();
        let io_failed = |error: &dyn std::fmt::Display| {
            tracing::error!(agent_id = %agent, path = %roots.worktrees.path().display(), %error, "could not enumerate agent checkouts");
            Incomplete::Blocked("The runtime could not inspect the agent's checkouts.")
        };
        let (paths, agents_identity) = file_executor().run(move || {
            deadline.check(&id, "enumerate checkouts")?;
            let inspect = || std::io::Result::Ok((worktree_locations(&discover, &id)?, discover.agents.identity()?));
            inspect().map_err(|error| {
                tracing::error!(agent_id = %id, path = %discover.worktrees.path().display(), %error, "could not enumerate agent checkouts");
                Incomplete::Blocked("The runtime could not inspect the agent's checkouts.")
            })
        }).await.map_err(|error| io_failed(&error))??;
        keys.workspaces = paths
            .iter()
            .map(|relative_path| super::WorkspaceKey {
                root_identity: roots.worktrees_identity,
                relative_path: relative_path.clone(),
            })
            .collect();
        keys.workspaces.push(super::WorkspaceKey {
            root_identity: agents_identity,
            relative_path: PathBuf::from(&agent.0).join("scratch"),
        });
        deadline.check(agent, "acquire checkout claim")?;
        let lease = self
            .claim_agent_checkout_removal(keys, file_executor(), deadline.0)
            .await
            .map_err(|error| match error {
                crate::types::RuntimeError::WorkspaceCleanupInProgress => {
                    let _ = deadline.check(agent, "acquire checkout claim");
                    Incomplete::Busy
                }
                _ => io_failed(&error),
            })?;
        let checkouts = paths
            .into_iter()
            .map(|path| roots.worktrees.path().join(path))
            .collect();
        Ok(ClaimedWorkspaces {
            checkouts,
            _lease: lease,
        })
    }

    async fn settle_removal_service_records(
        &self,
        agent: &AgentId,
        deadline: RemovalDeadline,
    ) -> Result<(), Incomplete> {
        let records = self
            .exited_agents
            .read()
            .await
            .iter()
            .filter(|(key, record)| {
                &key.agent_id == agent
                    && record.service_disposition
                        == crate::ws_client::ExitedAgentDisposition::Pending
            })
            .map(|(key, record)| (key.clone(), record.clone()))
            .collect::<Vec<_>>();
        for (key, mut record) in records {
            deadline.check(agent, "settle stopped services")?;
            record.service_disposition = crate::ws_client::ExitedAgentDisposition::Cleaned;
            self.persist_exited_agent(&key, record)
                .await
                .map_err(|error| {
                    tracing::error!(agent_id = %agent, %error, "could not settle stopped services");
                    Incomplete::Blocked("The runtime could not save the agent's service cleanup.")
                })?;
        }
        Ok(())
    }
}

fn worktree_locations(
    roots: &super::CleanupRoots,
    agent: &AgentId,
) -> std::io::Result<Vec<PathBuf>> {
    let mut paths = Vec::new();
    for entry in std::fs::read_dir(roots.worktrees.descriptor_path())? {
        let entry = entry?;
        if !entry.file_type()?.is_dir() {
            continue;
        }
        let name = PathBuf::from(entry.file_name());
        let bucket = match roots.worktrees.child(&name, false) {
            Ok(bucket) => bucket,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(error) => return Err(error),
        };
        match std::fs::symlink_metadata(bucket.descriptor_path().join(&agent.0)) {
            Ok(_) => paths.push(name.join(&agent.0)),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }
    }
    paths.sort_unstable();
    Ok(paths)
}

async fn reap_service_group(
    agent: &AgentId,
    pgid: i32,
    reaped: Option<tokio::sync::watch::Receiver<bool>>,
    deadline: RemovalDeadline,
) -> Result<(), Incomplete> {
    if pgid > 0 {
        crate::dev_server::send_pgroup_signal(pgid, nix::sys::signal::Signal::SIGKILL);
    }
    if let Some(mut reaped) = reaped {
        match tokio::time::timeout_at(deadline.0, reaped.wait_for(|done| *done)).await {
            Ok(Ok(_)) => {}
            Ok(Err(_)) => {
                tracing::warn!(agent_id = %agent, pgid, "service reaper closed before reporting completion")
            }
            Err(_) => {
                tracing::error!(agent_id = %agent, pgid, phase = "reap service", "agent removal deadline elapsed");
                return Err(Incomplete::Busy);
            }
        }
    }
    wait_for_service_exit(agent, deadline, move || {
        pgid > 0 && super::process_tree::process_group_has_running_members(pgid as u32)
    })
    .await
}

async fn wait_for_service_exit(
    agent: &AgentId,
    deadline: RemovalDeadline,
    mut running: impl FnMut() -> bool + Send + 'static,
) -> Result<(), Incomplete> {
    loop {
        deadline.check(agent, "verify service process exit")?;
        let id = agent.clone();
        let (alive, observation) = file_executor()
            .run(move || {
                deadline.check(&id, "verify service process exit")?;
                Ok((running(), running))
            })
            .await
            .map_err(|error| {
                tracing::error!(agent_id = %agent, %error, "service process probe worker failed");
                Incomplete::Blocked(
                    "The runtime could not confirm that the agent's services stopped.",
                )
            })??;
        if !alive {
            return Ok(());
        }
        running = observation;
        tokio::time::sleep_until((Instant::now() + SERVICE_EXIT_POLL).min(deadline.0)).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::Command;

    #[tokio::test]
    async fn removal_and_active_read_are_mutually_exclusive() {
        let engine = RuntimeEngine::new();
        let agent = AgentId::new("1");
        let read = engine.session_uses.read(&agent).unwrap();
        let other_read = engine.session_uses.read(&agent).unwrap();
        drop(read);
        let command = Command::RemoveAgent {
            agent_id: agent.clone(),
        };
        assert_eq!(
            engine
                .handle_command(command.clone())
                .await
                .unwrap()
                .unwrap(),
            busy_answer()
        );
        drop(other_read);
        let removal = engine.session_uses.remove(&agent).unwrap();
        assert!(engine.session_uses.read(&agent).is_none());
        assert_eq!(
            engine
                .handle_command(command.clone())
                .await
                .unwrap()
                .unwrap(),
            busy_answer()
        );
        drop(removal);
        assert!(engine.session_uses.read(&agent).is_some());
        assert_eq!(
            engine.handle_command(command).await.unwrap().unwrap(),
            serde_json::json!({"done": true})
        );
    }

    #[tokio::test]
    async fn parked_fork_cannot_reopen_a_given_up_conversation() {
        use super::super::agent_sessions::{Provider, RemovalRecord, MISSING_SESSION};

        let root = tempfile::tempdir().unwrap();
        let engine = RuntimeEngine::new().with_repos_dir(Some(root.path().join("repos")));
        let records = engine.conversation_records().unwrap();
        let agent = AgentId::new("42");
        let sources = [
            (Provider::Claude, "claude-id"),
            (Provider::Codex, "codex-id"),
        ];
        for (provider, id) in sources {
            records
                .started(&agent, provider, id, true, None)
                .await
                .unwrap();
        }
        let fork_source = |id: &str| crate::types::ForkSource {
            agent_id: agent.clone(),
            session_id: id.into(),
            attempt_id: "attempt".into(),
            capture_id: None,
            reuse_capture: false,
        };
        for (_, id) in sources {
            engine
                .check_fork_conversation(&fork_source(id))
                .await
                .unwrap();
        }
        let mut removal = RemovalRecord::new(&agent);
        super::super::blocking_phase(move || {
            records.import_legacy(&[])?;
            records.give_up_journal(uuid::Uuid::new_v4(), &mut removal)?;
            Ok(())
        })
        .await
        .unwrap();
        for (_, id) in sources {
            let result = engine.check_fork_conversation(&fork_source(id)).await;
            assert!(
                matches!(result, Err(crate::types::RuntimeError::Other(msg)) if msg == MISSING_SESSION)
            );
        }
    }

    #[tokio::test]
    async fn removal_stops_live_and_parked_runs_with_a_full_outbox() {
        let root = tempfile::tempdir().unwrap();
        let engine = RuntimeEngine::new().with_repos_dir(Some(root.path().join("repos")));
        engine
            .conversation_records()
            .unwrap()
            .import_legacy(&[])
            .unwrap();
        let durable = Arc::new(
            crate::ws_client::DurableSignalStore::open(root.path(), "01TEST00000000000000000000")
                .await
                .unwrap(),
        );
        engine
            .install_durable_signal_store(durable.clone())
            .await
            .unwrap();
        durable.force_count_quota_full().unwrap();
        let agent = AgentId::new("1");
        let incarnation = uuid::Uuid::new_v4();
        engine
            .install_exact_agent_for_test(agent.clone(), 1, incarnation)
            .await;
        let (stop, mut requested) = tokio::sync::mpsc::unbounded_channel();
        let (completion, parked) = {
            let mut agents = engine.agents.write().await;
            let handle = agents.get_mut(&agent).unwrap();
            handle.tx = stop;
            let parked = handle.status_rx.borrow().clone();
            (handle.completion.clone(), parked)
        };
        engine.deferred_spawns.write().await.insert(
            agent.clone(),
            super::super::DeferredSpawn {
                record: crate::types::AgentRecord {
                    execution_generation: Some(2),
                    spawn_incarnation_id: Some(uuid::Uuid::new_v4()),
                    ..parked
                },
                queued_inputs: Vec::new(),
                cancel: Arc::default(),
                wake: Arc::default(),
                handed_over: Arc::default(),
                completion: TerminalCompletion::pending(),
                fork_from: None,
            },
        );
        let remove = tokio::spawn({
            let engine = engine.clone();
            let agent = agent.clone();
            async move { engine.remove_agent_data(agent, Scope::Agent).await }
        });
        assert!(matches!(
            requested.recv().await,
            Some(super::super::SupervisorMsg::Stop { .. })
        ));
        assert!(!remove.is_finished());
        assert!(!engine.deferred_spawns.read().await.contains_key(&agent));
        let (tx, mut terminal) = engine
            .signal_tx
            .with_removal_capacity(completion.removal.clone())
            .capture_terminal();
        let tx = tx.ordered_publisher();
        tx.send(crate::types::Signal::SessionStarted {
            agent_id: agent.clone(),
            execution_generation: Some(1),
            spawn_incarnation_id: Some(incarnation),
            session_id: "kept".into(),
            replaces_session_id: None,
            resumable: true,
        })
        .await
        .unwrap();
        tx.send(crate::types::Signal::AgentExited {
            agent_id: agent.clone(),
            execution_generation: Some(1),
            spawn_incarnation_id: Some(incarnation),
            exit_code: None,
            signal: None,
            exit_reason: crate::types::ExitReason::Stopped,
        })
        .await
        .unwrap();
        engine
            .finish_terminal_signal(
                super::super::TerminalOwner::Installed,
                agent,
                Some(1),
                Some(incarnation),
                terminal.recv().await.unwrap(),
                completion,
            )
            .await;
        assert_eq!(remove.await.unwrap(), serde_json::json!({"done": true}));
        assert_eq!(
            durable.persisted_next(),
            1,
            "only the exact terminal reached the full outbox"
        );
    }
    #[tokio::test]
    async fn removal_queries_docker_without_a_proxy_or_successful_boot_probe() {
        let daemon = crate::docker::fake::FakeDaemon::start().await;
        let engine = RuntimeEngine::new()
            .with_runtime_id(Some("runtime".into()))
            .with_docker_env(crate::docker::DockerEnv {
                unc_docker_socket: Some(daemon.socket().display().to_string()),
                ..Default::default()
            });
        daemon.respond_status("/containers/json", 503).await;
        let agent = AgentId::new("15");
        let answer = engine.remove_agent_data(agent.clone(), Scope::Agent).await;
        assert_eq!(answer["done"], false);
        assert!(answer["retrySoon"].is_null());
        assert!(answer["error"].as_str().unwrap().contains("Docker"));

        daemon.respond_status("/containers/json", 200).await;
        daemon
            .respond_in_order(
                "/containers/json",
                [serde_json::json!([{"Id": "c1"}]), serde_json::json!([])],
            )
            .await;
        assert_eq!(
            engine.remove_agent_data(agent, Scope::Agent).await["done"],
            true
        );
        let requests = daemon.requests().await;
        assert!(requests
            .iter()
            .any(|r| r.method == "DELETE" && r.path == "/containers/c1?force=true&v=true"));
        let filters: Vec<_> = requests
            .iter()
            .filter_map(|r| {
                let query = r.path.split_once('?')?.1;
                url::form_urlencoded::parse(query.as_bytes())
                    .find(|(k, _)| k == "filters")
                    .map(|(_, value)| value.into_owned())
            })
            .collect();
        assert!(filters.iter().all(|f| f.contains("unc.runtime-id=runtime")));
        assert!(filters
            .iter()
            .any(|f| f.contains("unc.agent-id=reclaim/15")));
    }

    #[tokio::test(start_paused = true)]
    async fn docker_conflict_polls_until_gone_or_retries_soon() {
        for gone in [true, false] {
            let daemon = crate::docker::fake::FakeDaemon::start().await;
            let engine = RuntimeEngine::new()
                .with_runtime_id(Some("runtime".into()))
                .with_docker_env(crate::docker::DockerEnv {
                    unc_docker_socket: Some(daemon.socket().display().to_string()),
                    ..Default::default()
                });
            let listed = serde_json::json!([{"Id": "c1"}]);
            daemon.respond_status("/containers/c1", 409).await;
            if gone {
                daemon
                    .respond_in_order(
                        "/containers/json",
                        [listed.clone(), listed, serde_json::json!([])],
                    )
                    .await;
            } else {
                daemon.respond("/containers/json", listed).await;
            }
            let deadline = RemovalDeadline(Instant::now() + REMOVAL_TIME_LIMIT);
            let result = engine
                .remove_agent_containers(&AgentId::new("15"), deadline)
                .await;
            if gone {
                assert!(result.is_ok());
            } else {
                assert!(matches!(result, Err(Incomplete::Busy)));
            }
            let requests = daemon.requests().await;
            assert_eq!(requests.iter().filter(|r| r.method == "DELETE").count(), 1);
            assert!(requests.iter().filter(|r| r.method == "GET").count() >= 3);
        }
    }

    #[tokio::test]
    async fn removal_waits_for_dev_server_reaper() {
        let engine = RuntimeEngine::new();
        let agent = AgentId::new("1");
        engine
            .install_dev_server_for_test(agent.clone(), Some(1), Some(uuid::Uuid::new_v4()))
            .await;
        let (reaped, receiver) = tokio::sync::watch::channel(false);
        let requested = {
            let mut servers = engine.dev_servers.write().await;
            let server = servers.get_mut(&agent).unwrap();
            server.reaped = Some(receiver);
            server.removal_capacity.clone()
        };
        let remove = tokio::spawn({
            let engine = engine.clone();
            let agent = agent.clone();
            async move { engine.remove_agent_data(agent, Scope::Checkout).await }
        });
        requested.cancelled().await;
        assert!(!remove.is_finished());
        assert!(engine.dev_servers.read().await.contains_key(&agent));
        reaped.send_replace(true);
        assert_eq!(remove.await.unwrap()["done"], true);
        assert!(!engine.dev_servers.read().await.contains_key(&agent));
    }
    #[tokio::test]
    async fn one_removal_claim_excludes_every_checkout_path() {
        let root = tempfile::tempdir().unwrap();
        let engine = RuntimeEngine::new().with_repos_dir(Some(root.path().join("repos")));
        engine
            .conversation_records()
            .unwrap()
            .import_legacy(&[])
            .unwrap();
        let worktrees = engine.cleanup_roots.as_ref().unwrap().worktrees.path();
        let paths = [worktrees.join("first/15"), worktrees.join("second/15")];
        for path in &paths {
            std::fs::create_dir_all(path).unwrap();
        }
        let agent = AgentId::new("15");
        let deadline = RemovalDeadline(Instant::now() + REMOVAL_TIME_LIMIT);
        let keys = engine
            .workspace_claim_keys(None, &paths[1], false)
            .await
            .unwrap();
        let push = engine
            .workspace_claims
            .try_claim(keys.clone(), WorkspaceClaimKind::AgentOperation)
            .unwrap();
        assert!(matches!(
            engine.claim_removal_workspaces(&agent, deadline).await,
            Err(Incomplete::Busy)
        ));
        drop(push);
        let removal = engine
            .claim_removal_workspaces(&agent, deadline)
            .await
            .ok()
            .unwrap();
        assert_eq!(removal.checkouts, paths);
        for path in &paths {
            let keys = engine
                .workspace_claim_keys(None, path, false)
                .await
                .unwrap();
            assert!(matches!(
                engine
                    .workspace_claims
                    .try_claim(keys, WorkspaceClaimKind::SpawnAdmission),
                Err(WorkspaceClaimKind::Removing)
            ));
        }
        drop(removal);
        assert!(engine
            .workspace_claims
            .try_claim(keys, WorkspaceClaimKind::AgentOperation)
            .is_ok());
    }
    #[tokio::test]
    async fn starting_removal_waits_for_files_even_after_terminal_is_stored() {
        assert_starting_removal_waits_for_files(false).await;
        assert_starting_removal_waits_for_files(true).await;
    }

    async fn assert_starting_removal_waits_for_files(timed_out: bool) {
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
        let root = tempfile::tempdir().unwrap();
        let engine = RuntimeEngine::new().with_repos_dir(Some(root.path().join("repos")));
        engine
            .conversation_records()
            .unwrap()
            .import_legacy(&[])
            .unwrap();
        let durable = Arc::new(
            crate::ws_client::DurableSignalStore::open(root.path(), "01TEST00000000000000000000")
                .await
                .unwrap(),
        );
        engine
            .install_durable_signal_store(durable.clone())
            .await
            .unwrap();
        durable.force_count_quota_full().unwrap();
        let agent = AgentId::new("15");
        let incarnation = uuid::Uuid::new_v4();
        let completion = TerminalCompletion::pending();
        let count = Arc::new(AtomicUsize::new(0));
        let notify = Arc::new(tokio::sync::Notify::new());
        let files = super::super::filesystem_operation(&count, &notify);
        let finished = Arc::new(AtomicBool::new(false));
        let cancel = Arc::new(AtomicBool::new(false));
        let worker = tokio::spawn(std::future::pending::<()>());
        engine.spawning.write().await.insert(
            agent.clone(),
            super::super::SpawnReservation {
                checkout: Default::default(),
                review: false,
                cancel: cancel.clone(),
                worktree_relative: None,
                bare_relative: None,
                finished: finished.clone(),
                filesystem_ops: count,
                filesystem_notify: notify.clone(),
                abort: worker.abort_handle(),
                record: engine.starting_spawn_record(
                    &agent,
                    Some(1),
                    Some(incarnation),
                    "test",
                    None,
                ),
                queued_inputs: Vec::new(),
                completion: completion.clone(),
            },
        );
        super::super::release_finished_spawn(
            engine.spawning.clone(),
            agent.clone(),
            Some(1),
            Some(incarnation),
            notify.clone(),
        );
        let remove = tokio::spawn({
            let engine = engine.clone();
            let agent = agent.clone();
            async move { engine.remove_agent_data(agent, Scope::Agent).await }
        });
        completion.removal.cancelled().await;
        assert!(cancel.load(Ordering::SeqCst));
        let signal = if timed_out {
            crate::types::Signal::SpawnFailed {
                agent_id: agent.clone(),
                execution_generation: Some(1),
                spawn_incarnation_id: Some(incarnation),
                error: "spawn timed out".into(),
                error_class: Some(crate::types::ErrorClass::Transient),
                failed_repo_url: None,
            }
        } else {
            crate::types::Signal::AgentExited {
                agent_id: agent.clone(),
                execution_generation: Some(1),
                spawn_incarnation_id: Some(incarnation),
                exit_code: None,
                signal: None,
                exit_reason: crate::types::ExitReason::Stopped,
            }
        };
        engine
            .finish_terminal_signal(
                super::super::TerminalOwner::Spawning,
                agent.clone(),
                Some(1),
                Some(incarnation),
                signal,
                completion,
            )
            .await;
        finished.store(true, Ordering::SeqCst);
        notify.notify_waiters();
        assert!(engine.spawning.read().await.contains_key(&agent));
        assert!(!remove.is_finished());
        let scratch = root.path().join("repos/agents/15/scratch");
        std::fs::create_dir_all(&scratch).unwrap();
        std::fs::write(scratch.join("last-write"), b"written before release").unwrap();
        drop(files);
        assert_eq!(remove.await.unwrap()["done"], true);
        assert!(!scratch.exists());
        worker.abort();
    }
    #[tokio::test]
    async fn checkout_ack_carries_kept_session_without_an_emitted_signal() {
        let root = tempfile::tempdir().unwrap();
        let engine = RuntimeEngine::new().with_repos_dir(Some(root.path().join("repos")));
        engine
            .conversation_records()
            .unwrap()
            .import_legacy(&[])
            .unwrap();
        let agent = AgentId::new("1");
        let mut signals = engine.subscribe_signals();
        engine
            .conversation_records()
            .unwrap()
            .started(
                &agent,
                super::super::agent_sessions::Provider::Claude,
                "kept",
                true,
                Some("replaced"),
            )
            .await
            .unwrap();
        let checkout = engine
            .remove_agent_data(agent.clone(), Scope::Checkout)
            .await;
        assert_eq!(
            checkout,
            serde_json::json!({
                "done": true, "session": {"id": "kept", "resumable": true, "replaces": "replaced"}
            })
        );
        assert!(signals.try_recv().is_err());
        assert_eq!(
            engine.remove_agent_data(agent, Scope::Agent).await,
            serde_json::json!({"done": true})
        );
    }
}
