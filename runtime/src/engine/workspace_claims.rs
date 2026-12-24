//! Short admission claims for workspace-lifetime operations. Filesystem work
//! retains an Arc lease, never a runtime-wide ownership-map guard.
use crate::types::AgentId;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct WorkspaceKey {
    pub root_identity: (u64, u64),
    pub relative_path: PathBuf,
}

#[derive(Clone, Debug)]
pub(super) struct WorkspaceClaimKeys {
    pub agent_id: Option<AgentId>,
    pub workspaces: Vec<WorkspaceKey>,
}
impl WorkspaceClaimKeys {
    fn conflicts(&self, other: &Self) -> bool {
        self.agent_id
            .as_ref()
            .is_some_and(|id| other.agent_id.as_ref() == Some(id))
            || self
                .workspaces
                .iter()
                .any(|key| other.workspaces.contains(key))
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum WorkspaceClaimKind {
    SpawnAdmission,
    Removing,
    AgentOperation,
}

#[derive(Default)]
pub(super) struct WorkspaceClaims {
    inner: Mutex<ClaimState>,
    pub(super) changed: tokio::sync::Notify,
}
#[derive(Default)]
struct ClaimState {
    next: u64,
    claims: Vec<(u64, WorkspaceClaimKind, WorkspaceClaimKeys)>,
}

pub(super) struct WorkspaceClaimLease {
    registry: Arc<WorkspaceClaims>,
    id: u64,
    keys: WorkspaceClaimKeys,
    kind: WorkspaceClaimKind,
}

/// Evidence of non-reentrant exclusion for one agent.
pub(super) struct AgentClaimProof<'a> {
    lease: &'a WorkspaceClaimLease,
}
impl WorkspaceClaimLease {
    pub fn agent_proof(&self, agent_id: &AgentId) -> AgentClaimProof<'_> {
        assert_eq!(self.keys.agent_id.as_ref(), Some(agent_id));
        assert!(matches!(
            self.kind,
            WorkspaceClaimKind::SpawnAdmission | WorkspaceClaimKind::AgentOperation
        ));
        AgentClaimProof { lease: self }
    }
}
impl AgentClaimProof<'_> {
    pub fn assert_agent(&self, agent_id: &AgentId) {
        assert_eq!(self.lease.keys.agent_id.as_ref(), Some(agent_id));
    }
}
impl WorkspaceClaims {
    pub fn try_claim(
        self: &Arc<Self>,
        keys: WorkspaceClaimKeys,
        kind: WorkspaceClaimKind,
    ) -> std::result::Result<Arc<WorkspaceClaimLease>, WorkspaceClaimKind> {
        let mut state = self.inner.lock().unwrap();
        if let Some((_, occupied, _)) = state
            .claims
            .iter()
            .find(|(_, _, existing)| keys.conflicts(existing))
        {
            return Err(*occupied);
        }
        let id = state.next;
        state.next += 1;
        state.claims.push((id, kind, keys.clone()));
        Ok(Arc::new(WorkspaceClaimLease {
            registry: self.clone(),
            id,
            keys,
            kind,
        }))
    }

    pub fn has_claim(&self, agent_id: &AgentId, kind: WorkspaceClaimKind) -> bool {
        self.inner
            .lock()
            .unwrap()
            .claims
            .iter()
            .any(|(_, existing_kind, keys)| {
                *existing_kind == kind && keys.agent_id.as_ref() == Some(agent_id)
            })
    }
}
impl Drop for WorkspaceClaimLease {
    fn drop(&mut self) {
        self.registry
            .inner
            .lock()
            .unwrap()
            .claims
            .retain(|(id, _, _)| *id != self.id);
        self.registry.changed.notify_waiters();
    }
}

use super::{
    blocking_phase, CleanupRoots, DeferredSpawn, RuntimeEngine, SpawnReservation, SupervisorHandle,
};
use crate::types::{Result, RuntimeError};
use std::collections::HashMap;
use std::path::Path;

type OwnerSnapshot = Vec<(AgentId, Option<PathBuf>, &'static str)>;
fn owner_snapshot(
    agents: &HashMap<AgentId, SupervisorHandle>,
    spawning: &HashMap<AgentId, SpawnReservation>,
    deferred: &HashMap<AgentId, DeferredSpawn>,
) -> OwnerSnapshot {
    let mut owners: OwnerSnapshot = agents
        .iter()
        .map(|(id, h)| (id.clone(), h.worktree_path.clone(), "live"))
        .chain(
            spawning
                .iter()
                .map(|(id, h)| (id.clone(), h.record.worktree_path.clone(), "spawning")),
        )
        .chain(
            deferred
                .iter()
                .map(|(id, h)| (id.clone(), h.record.worktree_path.clone(), "deferred")),
        )
        .collect();
    owners.sort_by(|(a, _, a_state), (b, _, b_state)| (&a.0, a_state).cmp(&(&b.0, b_state)));
    owners
}

fn workspace_key(roots: &CleanupRoots, path: &Path) -> Result<Option<WorkspaceKey>> {
    let canonical = path.canonicalize().unwrap_or_else(|_| path.to_owned());
    for root in [&roots.agents, &roots.worktrees] {
        let real_root = root
            .descriptor_path()
            .canonicalize()
            .unwrap_or_else(|_| root.path().to_owned());
        // Display ancestors may be renamed or replaced while the pinned
        // descriptor still owns the original tree. Its relative key remains
        // authoritative even when pathname canonicalization resolves elsewhere.
        let relative = canonical
            .strip_prefix(&real_root)
            .or_else(|_| canonical.strip_prefix(root.path()))
            .or_else(|_| path.strip_prefix(root.path()));
        if let Ok(relative) = relative {
            return Ok(Some(WorkspaceKey {
                root_identity: root.identity()?,
                relative_path: relative.to_owned(),
            }));
        }
    }
    Ok(None)
}

impl RuntimeEngine {
    /// Wait outside ownership maps; a live owner is allowed to operate.
    pub(super) async fn claim_agent_operation(
        &self,
        agent_id: &AgentId,
    ) -> Arc<WorkspaceClaimLease> {
        loop {
            let changed = self.workspace_claims.changed.notified();
            tokio::pin!(changed);
            changed.as_mut().enable();
            if let Ok(lease) = self.workspace_claims.try_claim(
                WorkspaceClaimKeys {
                    agent_id: Some(agent_id.clone()),
                    workspaces: Vec::new(),
                },
                WorkspaceClaimKind::AgentOperation,
            ) {
                return lease;
            }
            changed.await;
        }
    }

    #[cfg(test)]
    pub(crate) fn hold_workspace_removal_for_test(
        &self,
        agent_id: AgentId,
    ) -> Arc<dyn Send + Sync> {
        self.workspace_claims
            .try_claim(
                WorkspaceClaimKeys {
                    agent_id: Some(agent_id),
                    workspaces: Vec::new(),
                },
                WorkspaceClaimKind::Removing,
            )
            .unwrap()
    }

    pub(super) async fn workspace_claim_keys(
        &self,
        agent_id: Option<AgentId>,
        path: &Path,
        infer_owner: bool,
    ) -> Result<WorkspaceClaimKeys> {
        let roots = self
            .cleanup_roots
            .clone()
            .ok_or_else(|| RuntimeError::Other("cleanup roots were not admitted".into()))?;
        let path = path.to_owned();
        blocking_phase(move || {
            let workspace = workspace_key(&roots, &path)?;
            let agent_id = agent_id.or_else(|| {
                if !infer_owner {
                    return None;
                }
                let key = workspace.as_ref()?;
                let owner = if key.root_identity == roots.agents.identity().ok()? {
                    key.relative_path
                        .components()
                        .next()?
                        .as_os_str()
                        .to_str()?
                } else {
                    key.relative_path.file_name()?.to_str()?
                };
                Some(AgentId::new(owner))
            });
            Ok(WorkspaceClaimKeys {
                agent_id,
                workspaces: workspace.into_iter().collect(),
            })
        })
        .await
    }

    #[cfg(test)]
    pub(super) async fn ensure_workspace_idle(
        &self,
        keys: WorkspaceClaimKeys,
        operation: &'static str,
    ) -> Result<()> {
        self.admit_workspace_removal(keys, operation, false, None)
            .await
            .map(|_| ())
    }

    pub(super) async fn claim_workspace_removal(
        &self,
        keys: WorkspaceClaimKeys,
        operation: &'static str,
    ) -> Result<Arc<WorkspaceClaimLease>> {
        Ok(self
            .admit_workspace_removal(keys, operation, true, None)
            .await?
            .expect("removal admission installs a lease"))
    }

    pub(super) async fn claim_agent_checkout_removal(
        &self,
        keys: WorkspaceClaimKeys,
        executor: &crate::blocking::BlockingExecutor,
        deadline: tokio::time::Instant,
    ) -> Result<Arc<WorkspaceClaimLease>> {
        Ok(self
            .admit_workspace_removal(keys, "Agent data removal", true, Some((executor, deadline)))
            .await?
            .expect("removal admission installs a lease"))
    }

    async fn admit_workspace_removal(
        &self,
        keys: WorkspaceClaimKeys,
        operation: &'static str,
        reserve: bool,
        bounded: Option<(&crate::blocking::BlockingExecutor, tokio::time::Instant)>,
    ) -> Result<Option<Arc<WorkspaceClaimLease>>> {
        let roots = self
            .cleanup_roots
            .clone()
            .ok_or_else(|| RuntimeError::Other("cleanup roots were not admitted".into()))?;
        loop {
            let snapshot = {
                let agents = self.agents.read().await;
                let spawning = self.spawning.read().await;
                let deferred = self.deferred_spawns.read().await;
                owner_snapshot(&agents, &spawning, &deferred)
            };
            // Resolve aliases outside the maps, then recheck the exact snapshot
            // before claiming. Ownership publication cannot cross that recheck.
            let probe = snapshot.clone();
            let roots = roots.clone();
            let target = keys.clone();
            let deadline = bounded.map(|(_, deadline)| deadline);
            let probe = move || {
                if deadline.is_some_and(|deadline| tokio::time::Instant::now() >= deadline) {
                    return Err(RuntimeError::WorkspaceCleanupInProgress);
                }
                for (id, path, state) in probe {
                    if target.agent_id.as_ref() == Some(&id)
                        || path
                            .as_deref()
                            .map(|p| workspace_key(&roots, p))
                            .transpose()?
                            .flatten()
                            .is_some_and(|key| target.workspaces.contains(&key))
                    {
                        return Ok(Some((id, state)));
                    }
                }
                Ok(None)
            };
            let owner = if let Some((executor, _)) = bounded {
                executor.run(probe).await.map_err(|error| {
                    RuntimeError::Other(format!("workspace probe worker failed: {error}"))
                })??
            } else {
                blocking_phase(probe).await?
            };
            let agents = self.agents.read().await;
            let spawning = self.spawning.read().await;
            let deferred = self.deferred_spawns.read().await;
            if snapshot != owner_snapshot(&agents, &spawning, &deferred) {
                continue;
            }
            if deadline.is_some_and(|deadline| tokio::time::Instant::now() >= deadline) {
                return Err(RuntimeError::WorkspaceCleanupInProgress);
            }
            if let Some((id, state)) = owner {
                if bounded.is_some() {
                    return Err(RuntimeError::WorkspaceCleanupInProgress);
                }
                return Err(RuntimeError::Other(format!(
                    "{operation} refused: ownership mismatch: path is used by {state} agent {id}"
                )));
            }
            if !reserve {
                let state = self.workspace_claims.inner.lock().unwrap();
                return if state
                    .claims
                    .iter()
                    .any(|(_, _, existing)| keys.conflicts(existing))
                {
                    Err(RuntimeError::WorkspaceCleanupInProgress)
                } else {
                    Ok(None)
                };
            }
            return self
                .workspace_claims
                .try_claim(keys, WorkspaceClaimKind::Removing)
                .map(Some)
                .map_err(|_| RuntimeError::WorkspaceCleanupInProgress);
        }
    }
}
