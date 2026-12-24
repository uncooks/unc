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

pub(crate) const MAX_AGENT_REMOVALS: usize = 8;
const REMOVAL_TIME_LIMIT: Duration = Duration::from_secs(60);
const REMOVAL_FILE_CONCURRENCY: usize = 2;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Scope {
    Checkout,
    Agent,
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
    fn check(self) -> Result<(), Incomplete> {
        if Instant::now() >= self.0 {
            Err(Incomplete::Blocked(
                "Removing the agent data took too long.",
            ))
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

    pub(crate) fn removal_would_interrupt_read(&self, agent: &AgentId) -> bool {
        self.session_uses.reading(agent)
    }

    pub(super) async fn remove_agent_data(
        &self,
        agent: AgentId,
        scope: Scope,
    ) -> serde_json::Value {
        let deadline = RemovalDeadline(Instant::now() + REMOVAL_TIME_LIMIT);
        let result = match self.session_uses.remove(&agent) {
            Some(_removal) => self.try_remove_agent_data(&agent, scope, deadline).await,
            None => Err(Incomplete::Busy),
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
        deadline.check()?;
        let _stopped_paths = self.stop_agent_for_removal(agent, deadline).await?;
        deadline.check()?;
        let session = if scope == Scope::Checkout {
            self.retained_checkout_session(agent, deadline).await?
        } else {
            None
        };
        deadline.check()?;
        self.move_agent_data(agent, scope).await?;
        deadline.check()?;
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
                deadline.check()?;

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
                    StopTarget::Live(handle).request(Some(STOP_REASON.into()), true);
                    handle.completion.removal.cancel();
                }
                if let Some(reservation) = spawning.get(agent) {
                    completions.push(reservation.completion.subscribe());
                    filesystem = Some((
                        reservation.filesystem_ops.clone(),
                        reservation.filesystem_notify.clone(),
                    ));
                    StopTarget::Starting(reservation).request(None, true);
                    reservation.completion.removal.cancel();
                }
                if let Some(entry) = deferred.remove(agent) {
                    StopTarget::Deferred(&entry).request(None, true);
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
                }
                if completions.is_empty() && admitting {
                    changed.await;
                }
                Ok(())
            }).await.map_err(|_| {
                tracing::warn!(agent_id = %agent, "agent did not stop within the removal deadline");
                Incomplete::Busy
            })??;
        }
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
                deadline.check()?;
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

    async fn move_agent_data(&self, _agent: &AgentId, _scope: Scope) -> Result<(), Incomplete> {
        #[cfg(not(test))]
        return Err(Incomplete::Blocked(
            "Agent data removal is not available yet.",
        ));
        #[cfg(test)]
        return Ok(());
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
    async fn removal_stops_live_and_parked_runs_with_a_full_outbox() {
        let root = tempfile::tempdir().unwrap();
        let engine = RuntimeEngine::new().with_repos_dir(Some(root.path().join("repos")));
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
                keep_worktree_on_cancel: Arc::new(std::sync::atomic::AtomicBool::new(true)),
                wake: Arc::default(),
                handed_over: Arc::default(),
                completion: TerminalCompletion::pending(),
                worktree_relative: None,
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
                true,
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
}
