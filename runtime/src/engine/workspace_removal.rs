//! Descriptor-based teardown after an execution or workspace claim.
use super::*;
use std::path::Path;

pub(super) fn verified_binding(
    url: Option<String>,
    owner: Option<crate::types::VerifiedRepoOwner>,
) -> Result<Option<repo::RepoBinding>> {
    match (url, owner) {
        (None, None) => Ok(None),
        (Some(url), Some(owner)) => Ok(Some(repo_binding_for_command(&url, &owner)?)),
        _ => Err(RuntimeError::Other(
            "repoUrl and verifiedOwner must be supplied together".into(),
        )),
    }
}

pub(super) fn repo_fingerprint(endpoint_key: &str, owner: &repo::RepoOwner) -> [u8; 32] {
    use sha2::{Digest, Sha256};
    Sha256::digest(serde_json::to_vec(&(endpoint_key, owner)).expect("serializable store owner"))
        .into()
}

pub(super) fn binding_fingerprint(binding: &repo::RepoBinding) -> [u8; 32] {
    repo_fingerprint(binding.endpoint_key(), binding.owner())
}

pub(super) fn check_repo_fingerprint(binding: &repo::RepoBinding, proof: [u8; 32]) -> Result<()> {
    if binding_fingerprint(binding) == proof {
        Ok(())
    } else {
        Err(RuntimeError::Other(
            "RemoveWorktree repository ownership mismatch".into(),
        ))
    }
}

fn proof_matches(
    proof: &repo::PartialUnlinkProof,
    key: &CleanupExecutionKey,
    workspace: Option<(u64, u64)>,
) -> bool {
    proof.agent_id == key.agent_id.0
        && Some(proof.execution_generation) == key.execution_generation
        && Some(proof.spawn_incarnation_id) == key.spawn_incarnation_id
        && workspace.is_none_or(|inode| proof.workspace_identity == inode)
}

/// A partial unlink proof survives loss of a reciprocal registration and
/// does not depend on whatever store now occupies the bucket.
pub(super) fn retained_cleanup_repo(
    roots: &CleanupRoots,
    path: &Path,
    key: &CleanupExecutionKey,
    workspace: Option<(u64, u64)>,
) -> Result<Option<[u8; 32]>> {
    let Some(proof) = roots.repo_store.partial_unlink_proof(path)? else {
        return Ok(None);
    };
    if !proof_matches(&proof, key, workspace) {
        return Err(RuntimeError::Other(
            "RemoveWorktree pre-unlink owner mismatch".into(),
        ));
    }
    Ok(Some(repo_fingerprint(
        &proof.store.endpoint_key,
        &proof.store.owner,
    )))
}

/// Prove the physical checkout before admitting qualified cleanup. Under its
/// bucket lock and workspace claim, preserve reciprocal registration evidence
/// across the interval between fsyncing the cleanup journal and unlinking.
pub(super) fn prepare_qualified_removal(
    roots: &CleanupRoots,
    relative: &Path,
    binding: &repo::RepoBinding,
    key: Option<&CleanupExecutionKey>,
    workspace: (u64, u64),
) -> Result<[u8; 32]> {
    let store = &roots.repo_store;
    let bucket = bucket(relative)?;
    let path = roots.worktrees.path().join(relative);
    if store.root().directory_identity(Path::new("worktrees"))? != Some(roots.worktrees.identity()?)
        || roots.worktrees.directory_identity(relative)? != Some(workspace)
    {
        return Err(RuntimeError::Other(
            "RemoveWorktree workspace identity changed".into(),
        ));
    }
    let resolved = store
        .lookup(binding)?
        .filter(|r| r.bucket() == bucket)
        .ok_or_else(|| {
            RuntimeError::Other("RemoveWorktree repository ownership mismatch".into())
        })?;
    let fingerprint = repo_fingerprint(&resolved.marker().endpoint_key, &resolved.marker().owner);
    if let Some(proof) = store.partial_unlink_proof(&path)? {
        if key.is_none_or(|key| !proof_matches(&proof, key, Some(workspace))) {
            return Err(RuntimeError::Other(
                "RemoveWorktree pre-unlink owner mismatch".into(),
            ));
        }
        store
            .resume_partial_unlink(&resolved, &proof)?
            .ok_or_else(|| {
                RuntimeError::Other("RemoveWorktree workspace identity changed".into())
            })?;
    } else if let Some((key, generation, incarnation)) =
        key.and_then(|k| Some((k, k.execution_generation?, k.spawn_incarnation_id?)))
    {
        let proof =
            store.record_pre_unlink(&resolved, &path, &key.agent_id.0, generation, incarnation)?;
        if proof.workspace_identity != workspace {
            return Err(RuntimeError::Other(
                "RemoveWorktree workspace identity changed".into(),
            ));
        }
    } else if store.verify_workspace(&resolved, &path)?.identity()? != workspace {
        return Err(RuntimeError::Other(
            "RemoveWorktree workspace identity changed".into(),
        ));
    }
    Ok(fingerprint)
}

pub(super) fn bucket(relative: &Path) -> Result<&str> {
    use std::path::Component::Normal;
    let [Normal(bucket), Normal(agent)] = relative.components().collect::<Vec<_>>()[..] else {
        return Err(RuntimeError::Other("invalid Git worktree path".into()));
    };
    bucket
        .to_str()
        .filter(|bucket| is_safe_filename(bucket))
        .filter(|_| agent.to_str().is_some_and(is_safe_filename))
        .ok_or_else(|| RuntimeError::Other("invalid Git worktree key".into()))
}

fn remove_pinned(
    root: &crate::safe_remove::PinnedRoot,
    path: &Path,
    identity: (u64, u64),
) -> Result<()> {
    root.remove_dir_all_if_identity(path, identity.0, identity.1)?;
    Ok(())
}

pub(super) fn verify_agent_subtree(roots: &CleanupRoots, rel: &Path) -> Result<()> {
    crate::linked_repos::verify_linked_subtree(
        &roots.repo_store,
        &roots.agents,
        rel,
        &roots.repo_locks,
    )?;
    Ok(())
}

pub(super) fn unlink_agent_subtree(
    roots: &CleanupRoots,
    relative: &Path,
    expected: Option<(u64, u64)>,
    held_bucket: Option<&str>,
) -> Result<()> {
    crate::linked_repos::unlink_agent_subtree(
        &roots.repo_store,
        &roots.agents,
        &roots.repo_locks,
        relative,
        expected,
        held_bucket,
    )?;
    Ok(())
}

pub(super) fn verify_checkout(
    roots: &CleanupRoots,
    relative: &Path,
    expected_bare: Option<&Path>,
    allow_unbacked: bool,
) -> Result<crate::safe_remove::PinnedRoot> {
    let store = &roots.repo_store;
    let bucket = bucket(relative)?;
    let abs = roots.worktrees.path().join(relative);
    if store.root().directory_identity(Path::new("worktrees"))? != Some(roots.worktrees.identity()?)
    {
        return Err(RuntimeError::Other("worktree root identity changed".into()));
    }
    if let Some(repo) = store.lookup_bucket(bucket)? {
        if expected_bare.is_some_and(|path| path != repo.layout().bare_path()) {
            return Err(RuntimeError::Other(
                "worktree checkout does not match the live Git store".into(),
            ));
        }
        return Ok(store.verify_workspace(&repo, &abs)?);
    }
    if allow_unbacked {
        if let Some(workspace) = store.verify_unbacked_orphan(&abs)? {
            return Ok(workspace);
        }
    }
    Err(RuntimeError::Other(
        "no verified Git store for worktree".into(),
    ))
}

/// Call with the path claim and its physical store lock held. Path-only
/// authority can establish confinement, but cannot select a bare clone to
/// prune without an independent binding or a persisted bare inode.
pub(super) fn unlink_git_workspace(
    roots: &CleanupRoots,
    relative: &Path,
    binding: Option<&repo::RepoBinding>,
    expected_bare: Option<&crate::ws_client::DurableRelativePath>,
    expected_workspace: Option<(u64, u64)>,
    owner: Option<&CleanupExecutionKey>,
) -> Result<()> {
    let store = &roots.repo_store;
    let bucket = bucket(relative)?;
    let abs = roots.worktrees.path().join(relative);
    if store.root().directory_identity(Path::new("worktrees"))? != Some(roots.worktrees.identity()?)
    {
        return Err(RuntimeError::Other("worktree root identity changed".into()));
    }
    if let Some(binding) = binding {
        if store.provisional(binding)?.bucket() != bucket {
            return Err(RuntimeError::Other(
                "worktree path belongs to a different Git store".into(),
            ));
        }
    }
    let current_workspace = roots.worktrees.directory_identity(relative)?;
    let mut proof = store.partial_unlink_proof(&abs)?;
    if current_workspace.is_none() && proof.is_none() {
        // A missing checkout needs no unlink or prune, but a supplied
        // binding must not transfer authority over that agent's artifacts.
        if let Some(binding) = binding {
            store.lookup(binding)?;
        }
        return Ok(());
    }
    if current_workspace.is_some()
        && expected_workspace.is_some()
        && current_workspace != expected_workspace
    {
        return Err(RuntimeError::Other(
            "worktree cleanup target replaced".into(),
        ));
    }
    let resolved = match binding {
        Some(binding) => store.lookup(binding)?,
        None => store.lookup_bucket(bucket)?,
    };
    let Some(resolved) = resolved else {
        if binding.is_some() || expected_bare.is_some() {
            return Err(RuntimeError::Other(
                "no verified Git store for worktree cleanup".into(),
            ));
        }
        if let Some(workspace) = store.verify_unbacked_orphan(&abs)? {
            remove_pinned(&roots.worktrees, relative, workspace.identity()?)?;
        }
        return Ok(());
    };
    if resolved.bucket() != bucket {
        return Err(RuntimeError::Other("resolved Git store changed".into()));
    }
    let mut have_bare_inode = false;
    if let Some(bare) = expected_bare {
        let expected = (bare.target_device, bare.target_inode);
        have_bare_inode = expected != (0, 0);
        if !RuntimeEngine::durable_root_matches(&roots.repos, bare)
            || resolved.layout().bare_relative() != Path::new(&bare.relative)
            || (have_bare_inode && resolved.bare().identity()? != expected)
        {
            return Err(RuntimeError::Other(
                "worktree cleanup bare identity changed".into(),
            ));
        }
    }
    // A terminal receipt identifies a cleanup attempt, not necessarily
    // the checkout it is allowed to remove. Fence both before unlink.
    let mut retire = None;
    if let Some(journal) = roots.signals.as_ref().and_then(SignalSender::durable_store) {
        let id = relative
            .file_name()
            .and_then(|p| p.to_str())
            .ok_or_else(review::mismatch)?;
        let runtime = tokio::runtime::Handle::current();
        if let Some(saved) = runtime.block_on(journal.review_proof(id.to_owned()))? {
            let key = owner.ok_or_else(review::mismatch)?;
            let address = &saved.execution;
            let target = proof
                .as_ref()
                .map(|p| p.workspace_identity)
                .or(current_workspace);
            let exact = |execution: &crate::ws_client::SessionExecutionKey| {
                key.agent_id.0 == execution.agent_id
                    && key.execution_generation == Some(execution.generation)
                    && key.spawn_incarnation_id == Some(execution.incarnation)
            };
            if (!exact(&address.key)
                && !runtime
                    .block_on(journal.session_attempt(id.to_owned()))?
                    .as_ref()
                    .is_some_and(exact))
                || address.cwd.as_deref() != abs.to_str()
                || !address.repo.as_ref().is_some_and(|r| {
                    r.endpoint_key == resolved.marker().endpoint_key
                        && r.owner == resolved.marker().owner
                })
                || saved.workspace
                    != RuntimeEngine::durable_relative_path(&roots.worktrees, relative, target)?
                || saved.bare
                    != RuntimeEngine::durable_relative_path(
                        &roots.repos,
                        &resolved.layout().bare_relative(),
                        Some(resolved.bare().identity()?),
                    )?
            {
                return Err(review::mismatch());
            }
            retire = Some((journal, saved));
        }
    }
    let tuple = owner.and_then(|key| {
        Some((
            key.agent_id.0.as_str(),
            key.execution_generation?,
            key.spawn_incarnation_id?,
        ))
    });
    let workspace = match proof.as_ref() {
        Some(proof) => {
            if tuple
                != Some((
                    proof.agent_id.as_str(),
                    proof.execution_generation,
                    proof.spawn_incarnation_id,
                ))
            {
                return Err(RuntimeError::Other(
                    "pre-unlink proof belongs to a different execution".into(),
                ));
            }
            store.resume_partial_unlink(&resolved, proof)?
        }
        None if current_workspace.is_none() => None,
        None => {
            let workspace = store.verify_workspace(&resolved, &abs)?;
            if Some(workspace.identity()?) != current_workspace {
                return Err(RuntimeError::Other(
                    "worktree cleanup target replaced".into(),
                ));
            }
            if let Some((agent, generation, incarnation)) = tuple {
                proof = Some(store.record_pre_unlink(
                    &resolved,
                    &abs,
                    agent,
                    generation,
                    incarnation,
                )?);
                if proof.as_ref().map(|p| p.workspace_identity) != current_workspace {
                    return Err(RuntimeError::Other(
                        "worktree cleanup target replaced".into(),
                    ));
                }
            }
            Some(workspace)
        }
    };
    if let Some(workspace) = workspace {
        remove_pinned(&roots.worktrees, relative, workspace.identity()?)?;
    }
    // Revalidate the store after unlink and use its pinned descriptor. Never
    // invoke Git on a same-name repository installed during the removal.
    if (binding.is_some() || have_bare_inode) && (current_workspace.is_some() || proof.is_some()) {
        let current = store
            .lookup_bucket(bucket)?
            .ok_or_else(|| RuntimeError::Other("Git store vanished before prune".into()))?;
        if current.marker() != resolved.marker() {
            return Err(RuntimeError::Other("Git store changed before prune".into()));
        }
        store.prune_absent_workspace(&current, &abs)?;
    }
    if let Some(proof) = proof {
        // Keep the exact pre-unlink witness until proof retirement is durable.
        if let Some((journal, saved)) = retire {
            tokio::runtime::Handle::current().block_on(journal.retire_review(saved))?;
        }
        store.finish_partial_unlink(&proof)?;
    }
    Ok(())
}
