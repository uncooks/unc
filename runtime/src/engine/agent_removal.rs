use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use tokio::time::Instant;

use super::RuntimeEngine;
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
}
