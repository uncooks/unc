//! CP-authorized cleanup of retained execution metadata.
use super::*;
use crate::{
    safe_remove::PinnedRoot,
    types::{RetainedDirectory, RetainedEntry, RetainedScope},
    ws_client::{DurableSignalStore, ExitedAgentRecord, RetainedItem},
};
use std::path::{Path, PathBuf};

fn workspace(roots: &CleanupRoots, r: &ExitedAgentRecord) -> Result<(PinnedRoot, PathBuf)> {
    let p = r
        .worktree
        .as_ref()
        .ok_or_else(|| RuntimeError::Other("missing retained workspace".into()))?;
    let rel = Path::new(&p.relative);
    let git = r.bare_repo.is_some();
    let parts = rel
        .components()
        .map(|p| match p {
            std::path::Component::Normal(p) => p.to_str(),
            _ => None,
        })
        .collect::<Option<Vec<_>>>();
    if !parts.is_some_and(|p| {
        p.len() == 2
            && if git {
                p[1] == r.agent_id
            } else {
                p[0] == r.agent_id && p[1] == "scratch"
            }
    }) {
        return Err(RuntimeError::Other("invalid retained workspace".into()));
    }
    Ok((
        if git {
            roots.worktrees.clone()
        } else {
            roots.agents.clone()
        },
        rel.to_owned(),
    ))
}
fn identity((d, i): (u64, u64)) -> Box<str> {
    format!("{d}:{i}").into_boxed_str()
}
fn observe(root: &PinnedRoot, path: &Path) -> Result<RetainedDirectory> {
    Ok(RetainedDirectory {
        root: identity(root.identity()?),
        target: root.directory_identity(path)?.map(identity),
    })
}
// A Git exit pins its registered checkout before inventory. Keep that
// identity stable through replacement, disappearance and partial cleanup.
fn pinned_git_workspace(r: &ExitedAgentRecord) -> Option<RetainedDirectory> {
    r.bare_repo.as_ref()?;
    let w = r.worktree.as_ref().filter(|w| w.target_inode != 0)?;
    Some(RetainedDirectory {
        root: identity((w.root_device, w.root_inode)),
        target: Some(identity((w.target_device, w.target_inode))),
    })
}

fn snapshot(
    roots: &CleanupRoots,
    r: &ExitedAgentRecord,
    owner_ordinal: u64,
) -> Result<RetainedEntry> {
    let (root, rel) = workspace(roots, r)?;
    let id = Path::new(&r.agent_id);
    Ok(RetainedEntry::Workspace {
        agent_id: r.agent_id.clone(),
        execution_generation: r.execution_generation,
        spawn_incarnation_id: r.spawn_incarnation_id,
        revision: r.signal_id.unwrap(),
        ordinal: r.ordinal.unwrap(),
        owner_ordinal,
        path: root
            .path()
            .join(&rel)
            .to_str()
            .ok_or_else(|| RuntimeError::Other("invalid workspace path".into()))?
            .to_owned(),
        workspace: match pinned_git_workspace(r) {
            Some(witness) => witness,
            None => observe(&root, &rel)?,
        },
        agent_dir: observe(&roots.agents, id)?,
        runtime_dir: observe(&roots.runtime_private, id)?,
    })
}

fn remove_observed(root: &PinnedRoot, path: &Path, expected: &RetainedDirectory) -> Result<()> {
    if identity(root.identity()?) != expected.root {
        return Err(RuntimeError::Other(
            "retained filesystem root changed".into(),
        ));
    }
    if let Some(id) = root.directory_identity(path)? {
        // A replaced directory is not the authorized target, even on replay.
        if expected.target.as_ref() == Some(&identity(id)) {
            root.remove_dir_all_if_identity(path, id.0, id.1)?;
        }
    }
    Ok(())
}
impl RuntimeEngine {
    async fn retention_context(&self) -> Result<(Arc<DurableSignalStore>, CleanupRoots)> {
        Ok((
            self.durable_store
                .read()
                .await
                .clone()
                .ok_or_else(|| RuntimeError::Other("no retained store".into()))?,
            self.cleanup_roots
                .clone()
                .ok_or_else(|| RuntimeError::Other("no admitted cleanup roots".into()))?,
        ))
    }
    pub(super) async fn retained_metadata_page(
        &self,
        size: usize,
        cursor: Option<String>,
    ) -> Result<Option<serde_json::Value>> {
        let (store, roots) = self.retention_context().await?;
        let (items, next) = store.retained_page(cursor, size).await?;
        blocking_phase(move || {
            let entries = items
                .into_iter()
                .map(|i| match i {
                    RetainedItem::Locator(l) => Ok(RetainedEntry::SessionLocator {
                        agent_id: l.agent_id,
                        revision: l.revision,
                    }),
                    RetainedItem::Exit(_, _, Some(p)) => Ok(p.entry),
                    RetainedItem::Exit(r, o, None) => snapshot(&roots, &r, o),
                })
                .collect::<Result<Vec<_>>>()?;
            Ok(Some(
                serde_json::json!({"entries":entries,"nextCursor":next}),
            ))
        })
        .await
    }
    pub(super) async fn reconcile_retained(
        &self,
        entry: RetainedEntry,
        scope: RetainedScope,
    ) -> Result<Option<serde_json::Value>> {
        let (store, roots) = self.retention_context().await?;
        let id = AgentId::new(entry.agent_id().to_owned());
        let keys = match &entry {
            RetainedEntry::SessionLocator { .. } if scope == RetainedScope::Locator => {
                workspace_claims::WorkspaceClaimKeys {
                    agent_id: Some(id.clone()),
                    workspace: None,
                }
            }
            RetainedEntry::Workspace { path, .. } if scope != RetainedScope::Locator => {
                let Some(r) = store.retained_record(entry.clone()).await? else {
                    return Ok(None);
                };
                let (root, relative) = workspace(&roots, &r)?;
                let expected = root.path().join(relative);
                if expected != Path::new(path) {
                    return Err(RuntimeError::Other(
                        "retained workspace path changed".into(),
                    ));
                }
                self.workspace_claim_keys(Some(id.clone()), &expected, true)
                    .await?
            }
            _ => return Err(RuntimeError::Other("invalid retained cleanup scope".into())),
        };
        let permit = crate::blocking::acquire_cleanup_permit().await;
        let lease = self
            .claim_workspace_removal(keys, "ReconcileRetainedMetadata")
            .await?;
        crate::blocking::with_operation_lifetime(Arc::new((lease, permit)), async {
            if let RetainedEntry::SessionLocator { revision, .. } = &entry {
                store.retire_locator(id.0.clone(), *revision).await?;
                return Ok(None);
            }
            let Some(r) = store.retained_record(entry.clone()).await? else {
                return Ok(None);
            };
            let (root, rel) = workspace(&roots, &r)?;
            let RetainedEntry::Workspace {
                workspace,
                agent_dir,
                runtime_dir,
                ..
            } = &entry
            else {
                unreachable!()
            };
            let mut resources = vec![(root, rel, workspace.clone())];
            if scope == RetainedScope::Agent {
                resources.push((
                    roots.agents.clone(),
                    PathBuf::from(&id.0),
                    agent_dir.clone(),
                ));
                resources.push((
                    roots.runtime_private.clone(),
                    PathBuf::from(&id.0),
                    runtime_dir.clone(),
                ));
            }
            if r.bare_repo.is_some() && !store.retirement_started(entry.clone()).await? {
                if pinned_git_workspace(&r)
                    .as_ref()
                    .is_some_and(|pin| pin != workspace)
                {
                    return Err(review::mismatch());
                }
                self.admit_retained_git_cleanup(&r).await?;
            }
            let done = store.advance_retirement(entry.clone(), scope, 0).await?;
            let key = CleanupExecutionKey {
                agent_id: id.clone(),
                execution_generation: r.execution_generation,
                spawn_incarnation_id: r.spawn_incarnation_id,
            };
            if done == 0 && workspace.target.is_some() {
                // Refuse ambiguous linked state before publishing any locator
                // for a workspace that cannot be retired.
                if r.bare_repo.is_none() {
                    let roots = roots.clone();
                    let relative = resources[0].1.clone();
                    blocking_phase(move || {
                        workspace_removal::verify_agent_subtree(&roots, &relative)
                    })
                    .await?;
                }
                self.persist_session_locator_before_removal(&r, None)
                    .await?;
            }
            for (i, (root, path, witness)) in resources.into_iter().enumerate().skip(done) {
                let roots = roots.clone();
                let check_scratch = i == 1 && r.bare_repo.is_none();
                if let Some(bare) = r.bare_repo.as_ref().filter(|_| i == 0) {
                    let bucket = workspace_removal::bucket(&path)?;
                    let guard = self.repo_locks.acquire_normalized(bucket).await;
                    let bare = bare.clone();
                    let recorded = r.worktree.clone().ok_or_else(review::mismatch)?;
                    let key = key.clone();
                    git_blocking_phase(move || {
                        let _guard = guard;
                        if identity(root.identity()?) != witness.root
                            || (recorded.target_inode != 0
                                && !Self::durable_root_matches(&root, &recorded))
                        {
                            return Err(RuntimeError::Other(
                                "retained workspace root changed".into(),
                            ));
                        }
                        let target = root.directory_identity(&path)?;
                        if target.is_some_and(|id| witness.target.as_ref() != Some(&identity(id))) {
                            return Err(RuntimeError::Other(
                                "retained workspace target changed".into(),
                            ));
                        }
                        workspace_removal::unlink_git_workspace(
                            &roots,
                            &path,
                            None,
                            Some(&bare),
                            Some((recorded.target_device, recorded.target_inode)),
                            Some(&key),
                        )?;
                        Ok(())
                    })
                    .await?;
                } else {
                    blocking_phase(move || {
                        if root.path() == roots.agents.path() {
                            if identity(root.identity()?) != witness.root {
                                return Err(RuntimeError::Other(
                                    "retained agent root changed".into(),
                                ));
                            }
                            if check_scratch
                                && root.directory_identity(&path.join("scratch"))?.is_some()
                            {
                                return Err(RuntimeError::Other(
                                    "scratch appeared after retained workspace removal".into(),
                                ));
                            }
                            let Some(target) = root.directory_identity(&path)? else {
                                return Ok(());
                            };
                            if witness.target.as_ref() != Some(&identity(target)) {
                                // A replacement without linked state cannot be
                                // deleted, but it does not own the original
                                // retirement's independent runtime artifacts.
                                if root.directory_identity(&path.join("scratch"))?.is_some()
                                    || !crate::linked_repos::read_manifest(
                                        &roots.repos,
                                        path.to_str().ok_or_else(|| {
                                            RuntimeError::Other(
                                                "invalid retained agent path".into(),
                                            )
                                        })?,
                                    )?
                                    .is_empty()
                                {
                                    return Err(RuntimeError::Other(
                                        "retained agent target changed with linked state".into(),
                                    ));
                                }
                                return Ok(());
                            }
                            workspace_removal::unlink_agent_subtree(
                                &roots,
                                &path,
                                Some(target),
                                None,
                            )
                        } else {
                            remove_observed(&root, &path, &witness)
                        }
                    })
                    .await?;
                }
                store
                    .advance_retirement(entry.clone(), scope, i + 1)
                    .await?;
            }
            store.finish_retirement(entry, scope).await?;
            self.exited_agents
                .write()
                .await
                .remove(&CleanupExecutionKey {
                    agent_id: id.clone(),
                    execution_generation: r.execution_generation,
                    spawn_incarnation_id: r.spawn_incarnation_id,
                });
            if scope == RetainedScope::Agent {
                self.workspace_identities.write().await.remove(&id);
            }
            Ok(None)
        })
        .await
    }
}
