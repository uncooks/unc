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
        workspace: observe(&root, &rel)?,
        agent_dir: observe(&roots.agents, id)?,
        runtime_dir: observe(&roots.runtime_private, id)?,
    })
}

fn remove_observed(
    root: &PinnedRoot,
    path: &Path,
    expected: &RetainedDirectory,
    bare: Option<&PinnedRoot>,
) -> Result<()> {
    if identity(root.identity()?) != expected.root {
        return Err(RuntimeError::Other(
            "retained filesystem root changed".into(),
        ));
    }
    if let Some(id) = root.directory_identity(path)? {
        // The authorized target has already gone when the directory differs.
        // Never unlink the replacement, even on an interrupted cleanup replay.
        if expected.target.as_ref() == Some(&identity(id)) {
            if let Some(repo) = bare {
                worktree::reclaim_worktree_beneath_if_identity(
                    &repo.descriptor_path(),
                    root,
                    path,
                    id.0,
                    id.1,
                )?;
            } else {
                root.remove_dir_all_if_identity(path, id.0, id.1)?;
            }
        }
    } else if let Some(repo) = bare {
        // Crash recovery can see an absent directory before its git registration is pruned.
        worktree::prune_worktrees(&repo.descriptor_path());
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
            let done = store.advance_retirement(entry.clone(), scope, 0).await?;
            for (i, (root, path, witness)) in resources.into_iter().enumerate().skip(done) {
                let check_scratch = i == 1 && r.bare_repo.is_none();
                if let Some(bare) = r.bare_repo.as_ref().filter(|_| i == 0) {
                    let bucket = bare
                        .relative
                        .strip_suffix(".git")
                        .ok_or_else(|| RuntimeError::Other("invalid retained repo".into()))?;
                    let guard = self.repo_locks.acquire_normalized(bucket).await;
                    let bare = bare.clone();
                    let repos = roots.repos.clone();
                    git_blocking_phase(move || {
                        let _guard = guard;
                        if !Self::durable_root_matches(&repos, &bare) {
                            // The old record cannot authorize pruning this repository.
                            // The workspace has its own current, CP-authorized witness.
                            return remove_observed(&root, &path, &witness, None);
                        }
                        let repo = match repos.child(Path::new(&bare.relative), false) {
                            Ok(child) => Some(child),
                            Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
                            Err(error) => {
                                // Repo metadata is optional; the independent workspace
                                // witness still fences every destructive operation.
                                tracing::warn!(%error,"bare repository unavailable for retained worktree prune");
                                None
                            }
                        };
                        remove_observed(&root, &path, &witness, repo.as_ref())
                    })
                    .await?;
                } else {
                    blocking_phase(move || {
                        // The artifact root contains scratch. Never recurse through it
                        // if a new scratch appeared after the workspace phase.
                        if check_scratch
                            && root.directory_identity(&path.join("scratch"))?.is_some()
                        {
                            return Ok(());
                        }
                        remove_observed(&root, &path, &witness, None)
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
