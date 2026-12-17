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

/// Replay the gap between the physical checkpoint and durable witness retirement.
/// The caller holds the recorded Git bucket lock, even on a scratch-path retry.
pub(super) fn finish_recorded_unlink(
    roots: &CleanupRoots,
    record: &crate::ws_client::WorktreeCleanupRecord,
) -> Result<()> {
    if record.agent_scratch {
        return Ok(());
    }
    let relative = Path::new(&record.worktree_relative);
    let store = &roots.repo_store;
    let root = (record.root_device, record.root_inode);
    if roots.worktrees.identity()? != root
        || store.root().directory_identity(Path::new("worktrees"))? != Some(root)
        || roots.worktrees.directory_identity(relative)?.is_some()
    {
        return Err(RuntimeError::Other(
            "RemoveWorktree workspace identity changed".into(),
        ));
    }
    let path = roots.worktrees.path().join(relative);
    if let Some(proof) = store.partial_unlink_proof(&path)? {
        let key = RuntimeEngine::worktree_cleanup_key(record);
        // A qualified receipt opened after unlink pins absence (0/0)
        // together with the original store and execution key.
        let workspace = (record.workspace_device, record.workspace_inode);
        if !proof_matches(&proof, &key, (workspace != (0, 0)).then_some(workspace))
            || record.repo_fingerprint.is_some_and(|expected| {
                expected != repo_fingerprint(&proof.store.endpoint_key, &proof.store.owner)
            })
        {
            return Err(RuntimeError::Other(
                "RemoveWorktree pre-unlink owner mismatch".into(),
            ));
        }
        store.finish_partial_unlink(&proof)?;
    } else {
        store.sync_partial_directory()?;
    }
    Ok(())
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
    checkout_evidence(roots, relative, key, &resolved, Some(workspace))?;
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
    } else if store
        .verify_removable_workspace(&resolved, &path)?
        .identity()?
        != workspace
    {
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

impl RuntimeEngine {
    /// A failed reservation can outlive the exact owner's discard. Settle
    /// its own empty record without acquiring any authority to unlink.
    pub(super) async fn empty_review_reservation(
        &self,
        record: &crate::ws_client::ExitedAgentRecord,
    ) -> Result<bool> {
        if !record.review_reservation {
            return Ok(false);
        }
        let store = self
            .signal_tx
            .durable_store()
            .ok_or_else(review::mismatch)?;
        if store.review_proof(record.agent_id.clone()).await?.is_some()
            || store
                .legacy_review(record.agent_id.clone())
                .await?
                .is_some()
        {
            return Ok(false);
        }
        let Some(wt) = record.worktree.clone() else {
            return Ok(true);
        };
        let roots = self.cleanup_roots.clone().ok_or_else(review::mismatch)?;
        blocking_phase(move || {
            Ok(Self::durable_root_matches(&roots.worktrees, &wt)
                && roots
                    .worktrees
                    .directory_identity(Path::new(&wt.relative))?
                    .is_none()
                && roots
                    .repo_store
                    .partial_unlink_proof(&roots.worktrees.path().join(&wt.relative))?
                    .is_none())
        })
        .await
    }

    /// Check the exit's pinned Git identities before making discard
    /// or reconciliation durable, including parks before first assignment.
    pub(super) async fn admit_retained_git_cleanup(
        &self,
        record: &crate::ws_client::ExitedAgentRecord,
    ) -> Result<()> {
        let Some(store) = self.signal_tx.durable_store() else {
            return Ok(());
        };
        let (Some(bare), Some(wt)) = (&record.bare_repo, &record.worktree) else {
            return Ok(());
        };
        let id = record.agent_id.clone();
        let proof = store
            .review_for_cleanup(
                id.clone(),
                record.execution_generation,
                record.spawn_incarnation_id,
            )
            .await?;
        if proof.is_none() && record.review_reservation {
            return Err(RuntimeError::Other(
                "review reservation lacks checkout proof".into(),
            ));
        }
        let legacy = bare.target_inode == 0 && wt.target_inode != 0;
        if wt.target_inode == 0 && proof.is_none() {
            return Ok(());
        }
        let complete = record.physical_cleanup_complete;
        let roots = self.cleanup_roots.clone().ok_or_else(review::mismatch)?;
        let key = CleanupExecutionKey {
            agent_id: AgentId::new(id),
            execution_generation: record.execution_generation,
            spawn_incarnation_id: record.spawn_incarnation_id,
        };
        let path = roots.worktrees.path().join(&wt.relative);
        let wt = wt.clone();
        let name = bucket(Path::new(&wt.relative))?;
        let guard = self.repo_locks.acquire_normalized(name).await;
        let cwd = path.clone();
        let bare = bare.clone();
        let partial = git_blocking_phase(move || {
            let _guard = guard;
            let target = (wt.target_device, wt.target_inode);
            let current = roots
                .worktrees
                .directory_identity(Path::new(&wt.relative))?;
            if !Self::durable_root_matches(&roots.worktrees, &wt)
                || current.is_some_and(|inode| inode != target)
            {
                return Err(review::mismatch());
            }
            if complete {
                return current
                    .is_none()
                    .then_some(true)
                    .ok_or_else(review::mismatch);
            }
            if retained_cleanup_repo(&roots, &path, &key, Some(target))?.is_some() {
                return Ok(true);
            }
            if current.is_none() {
                return Err(review::mismatch());
            }
            let repo = roots
                .repo_store
                .lookup_bucket(bucket(Path::new(&wt.relative))?)?
                .ok_or_else(review::mismatch)?;
            if !Self::durable_root_matches(&roots.repos, &bare)
                || repo.layout().bare_relative() != Path::new(&bare.relative)
                || (!legacy && repo.bare().identity()? != (bare.target_device, bare.target_inode))
                || roots
                    .repo_store
                    .verify_removable_workspace(&repo, &path)?
                    .identity()?
                    != target
            {
                return Err(review::mismatch());
            }
            Ok(false)
        })
        .await?;
        if legacy && !partial {
            self.persist_session_locator_before_removal(record, Some(&cwd))
                .await?;
        }
        Ok(())
    }
}

enum CheckoutEvidence {
    Review(crate::ws_client::ReviewProof),
    Legacy(crate::ws_client::ExitedAgentRecord),
    Installed,
}

fn checkout_evidence(
    roots: &CleanupRoots,
    relative: &Path,
    owner: Option<&CleanupExecutionKey>,
    resolved: &repo::ResolvedRepo,
    target: Option<(u64, u64)>,
) -> Result<Option<CheckoutEvidence>> {
    // Exact checkout evidence authorizes unlink for the matching execution.
    let abs = roots.worktrees.path().join(relative);
    if let Some(journal) = roots.signals.as_ref().and_then(SignalSender::durable_store) {
        let id = relative
            .file_name()
            .and_then(|p| p.to_str())
            .ok_or_else(review::mismatch)?;
        let runtime = tokio::runtime::Handle::current();
        let key = owner.filter(|key| key.agent_id.0 == id);
        let matches_pins = |workspace: &crate::ws_client::DurableRelativePath,
                            bare: &crate::ws_client::DurableRelativePath|
         -> Result<bool> {
            Ok(*workspace
                == RuntimeEngine::durable_relative_path(&roots.worktrees, relative, target)?
                && *bare
                    == RuntimeEngine::durable_relative_path(
                        &roots.repos,
                        &resolved.layout().bare_relative(),
                        Some(resolved.bare().identity()?),
                    )?)
        };
        // A prelaunch exit is not an installed park. Its pins constrain
        // removal without granting authority or bypassing session checks.
        if let Some(key) = key.filter(|_| target.is_some()) {
            let exit = runtime.block_on(journal.exited_agent((
                id.to_owned(),
                key.execution_generation,
                key.spawn_incarnation_id,
            )))?;
            if let Some((workspace, bare)) = exit
                .filter(|r| !r.installed_checkout && !r.review_reservation)
                .and_then(|r| r.worktree.zip(r.bare_repo))
            {
                if workspace.target_inode != 0
                    && bare.target_inode != 0
                    && !matches_pins(&workspace, &bare)?
                {
                    return Err(review::mismatch());
                }
            }
        }
        let matches_checkout = |address: &crate::ws_client::SessionExecution,
                                workspace: &crate::ws_client::DurableRelativePath,
                                bare: &crate::ws_client::DurableRelativePath|
         -> Result<()> {
            if !key.is_some_and(|k| {
                k.execution_generation == Some(address.key.generation)
                    && k.spawn_incarnation_id == Some(address.key.incarnation)
            }) || address.cwd.as_deref() != abs.to_str()
                || !address.repo.as_ref().is_some_and(|r| {
                    r.endpoint_key == resolved.marker().endpoint_key
                        && r.owner == resolved.marker().owner
                })
                || !matches_pins(workspace, bare)?
            {
                return Err(review::mismatch());
            }
            Ok(())
        };
        if let Some(saved) = runtime.block_on(journal.review_for_cleanup(
            id.to_owned(),
            key.and_then(|k| k.execution_generation),
            key.and_then(|k| k.spawn_incarnation_id),
        ))? {
            matches_checkout(&saved.execution, &saved.workspace, &saved.bare)?;
            return Ok(Some(CheckoutEvidence::Review(saved)));
        } else if let Some(park) = runtime.block_on(journal.legacy_review(id.to_owned()))? {
            if !key.is_some_and(|k| {
                k.execution_generation == park.execution_generation
                    && k.spawn_incarnation_id == park.spawn_incarnation_id
            }) || park.worktree.as_ref()
                != Some(&RuntimeEngine::durable_relative_path(
                    &roots.worktrees,
                    relative,
                    target,
                )?)
                || park.bare_repo.as_ref()
                    != Some(&RuntimeEngine::durable_relative_path(
                        &roots.repos,
                        &resolved.layout().bare_relative(),
                        None,
                    )?)
            {
                return Err(review::mismatch());
            }
            return Ok(Some(CheckoutEvidence::Legacy(park)));
        }
        // A parked installation owns its pinned checkout from the moment
        // it exits, including across a cancelled first assignment.
        if let Some(address) = runtime.block_on(journal.session_execution(id.to_owned()))? {
            if let Some(park) = runtime.block_on(review::installed_park(&journal, &address.key))? {
                matches_checkout(
                    &address,
                    park.worktree.as_ref().ok_or_else(review::mismatch)?,
                    park.bare_repo.as_ref().ok_or_else(review::mismatch)?,
                )?;
                return Ok(Some(CheckoutEvidence::Installed));
            }
        }
    }
    Ok(None)
}

/// Read-only check. The caller holds either the store lock or the matching
/// CleanWorktree reservation (whose process owns that lock).
pub(super) fn check_removal_owner(
    roots: &CleanupRoots,
    relative: &Path,
    binding: Option<&repo::RepoBinding>,
    key: Option<&CleanupExecutionKey>,
    pending: bool,
) -> Result<()> {
    let store = &roots.repo_store;
    let path = roots.worktrees.path().join(relative);
    let current = roots.worktrees.directory_identity(relative)?;
    let partial = store.partial_unlink_proof(&path)?;
    let resolved = store.lookup_bucket(bucket(relative)?)?;
    let Some(resolved) = resolved else {
        if current.is_some() && binding.is_some() {
            return Err(review::mismatch());
        }
        return Ok(());
    };
    if let Some(binding) = binding {
        check_repo_fingerprint(
            binding,
            repo_fingerprint(&resolved.marker().endpoint_key, &resolved.marker().owner),
        )?;
    }
    let evidence = checkout_evidence(
        roots,
        relative,
        key,
        &resolved,
        partial.as_ref().map(|p| p.workspace_identity).or(current),
    )?;
    if let Some(partial) = partial {
        if key.is_none_or(|k| !proof_matches(&partial, k, current)) {
            return Err(review::mismatch());
        }
        store.resume_partial_unlink(&resolved, &partial)?;
        return Ok(());
    }
    if evidence.is_some() {
        let pinned = store.verify_removable_workspace(&resolved, &path)?;
        if Some(pinned.identity()?) != current {
            return Err(review::mismatch());
        }
    } else if let (Some(key), Some(journal)) = (
        key,
        roots.signals.as_ref().and_then(SignalSender::durable_store),
    ) {
        let rt = tokio::runtime::Handle::current();
        if binding.is_some()
            && rt
                .block_on(journal.session_attempt(key.agent_id.0.clone()))?
                .is_some_and(|a| {
                    Some(a.generation) != key.execution_generation
                        || Some(a.incarnation) != key.spawn_incarnation_id
                })
        {
            return Err(RuntimeError::Other(
                "RemoveWorktree execution owner changed".into(),
            ));
        }
        if pending && current.is_none() && binding.is_some() {
            return Err(review::mismatch());
        }
    }
    Ok(())
}

/// Call with the path claim and physical store lock held. Registration
/// pruning requires a binding, a retained bare witness or exact unlink proof.
pub(super) fn unlink_git_workspace(
    roots: &CleanupRoots,
    relative: &Path,
    binding: Option<&repo::RepoBinding>,
    expected_bare: Option<&crate::ws_client::DurableRelativePath>,
    expected_workspace: Option<(u64, u64)>,
    owner: Option<&CleanupExecutionKey>,
) -> Result<()> {
    unlink_with_checkpoint(
        roots,
        relative,
        binding,
        expected_bare,
        expected_workspace,
        owner,
        None,
    )
}

pub(super) fn unlink_with_checkpoint(
    roots: &CleanupRoots,
    relative: &Path,
    binding: Option<&repo::RepoBinding>,
    expected_bare: Option<&crate::ws_client::DurableRelativePath>,
    expected_workspace: Option<(u64, u64)>,
    owner: Option<&CleanupExecutionKey>,
    checkpoint: Option<(&RuntimeEngine, crate::ws_client::WorktreeCleanupRecord)>,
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
        store.sync_partial_directory()?;
        if expected_bare.is_some() && expected_workspace.is_some_and(|(_, ino)| ino != 0) {
            let journal = roots
                .signals
                .as_ref()
                .and_then(SignalSender::durable_store)
                .ok_or_else(review::mismatch)?;
            let key = owner.ok_or_else(review::mismatch)?;
            let record = tokio::runtime::Handle::current()
                .block_on(journal.exited_agent((
                    key.agent_id.0.clone(),
                    key.execution_generation,
                    key.spawn_incarnation_id,
                )))?
                .ok_or_else(review::mismatch)?;
            if !record.physical_cleanup_complete
                || record.bare_repo.as_ref() != expected_bare
                || record.worktree
                    != Some(RuntimeEngine::durable_relative_path(
                        &roots.worktrees,
                        relative,
                        expected_workspace,
                    )?)
            {
                return Err(review::mismatch());
            }
        }
        // A missing checkout needs no unlink or prune, but a supplied
        // binding must not transfer authority over that agent's artifacts.
        if let Some(binding) = binding {
            store.lookup(binding)?;
        }
        return Ok(());
    }
    if expected_workspace.is_some_and(|expected| {
        current_workspace.is_some_and(|current| current != expected)
            || (expected_bare.is_some()
                && proof
                    .as_ref()
                    .is_some_and(|p| p.workspace_identity != expected))
    }) {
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

    if let Some(bare) = expected_bare {
        let expected = (bare.target_device, bare.target_inode);
        let have_bare_inode = expected != (0, 0);
        if !RuntimeEngine::durable_root_matches(&roots.repos, bare)
            || resolved.layout().bare_relative() != Path::new(&bare.relative)
            || (have_bare_inode && resolved.bare().identity()? != expected)
        {
            return Err(RuntimeError::Other(
                "worktree cleanup bare identity changed".into(),
            ));
        }
    }
    let evidence = checkout_evidence(
        roots,
        relative,
        owner,
        &resolved,
        proof
            .as_ref()
            .map(|p| p.workspace_identity)
            .or(current_workspace),
    )?;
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
            let workspace = store.verify_removable_workspace(&resolved, &abs)?;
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
    let parent = roots.worktrees.child(Path::new(bucket), false)?;
    if let Some(workspace) = workspace {
        let leaf = relative.file_name().ok_or_else(review::mismatch)?;
        remove_pinned(&parent, Path::new(leaf), workspace.identity()?)?;
    }
    // A replay seeing absence must also make that deletion durable
    // before retiring any evidence on the independent outbox volume.
    parent.sync_directory()?;
    // Revalidate the store after unlink and use its pinned descriptor. Never
    // invoke Git on a same-name repository installed during the removal.
    if proof.is_some()
        || (current_workspace.is_some() && (binding.is_some() || expected_bare.is_some()))
    {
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
        let rt = tokio::runtime::Handle::current();
        if let Some(journal) = roots.signals.as_ref().and_then(SignalSender::durable_store) {
            // Keep the exit available for its own retirement progress,
            // even if this legacy witness also has an adopted review proof.
            if checkpoint.is_some() || expected_bare.is_some() {
                let key = (
                    proof.agent_id.clone(),
                    Some(proof.execution_generation),
                    Some(proof.spawn_incarnation_id),
                );
                if let Some(mut exit) = rt.block_on(journal.exited_agent(key))? {
                    exit.physical_cleanup_complete = true;
                    // Standalone removal has no later Stop or retention
                    // progress write to retire the adopted legacy park.
                    if checkpoint.is_some()
                        && exit.bare_repo.as_ref().is_some_and(|b| b.target_inode == 0)
                    {
                        exit.keep_worktree = false;
                        exit.worktree_disposition =
                            crate::ws_client::ExitedAgentDisposition::Cleaned;
                    }
                    rt.block_on(journal.update_exited_agent(exit))?;
                }
            }
            if let Some(CheckoutEvidence::Review(saved)) = evidence {
                rt.block_on(journal.retire_review(saved))?;
            } else if let Some(CheckoutEvidence::Legacy(mut park)) =
                evidence.filter(|_| expected_bare.is_none() && checkpoint.is_none())
            {
                park.keep_worktree = false;
                park.worktree_disposition = crate::ws_client::ExitedAgentDisposition::Cleaned;
                rt.block_on(journal.update_exited_agent(park))?;
            }
        }
        if let Some((engine, mut record)) = checkpoint {
            record.phase = crate::ws_client::WorktreeCleanupPhase::WorktreeRemoved;
            rt.block_on(engine.persist_worktree_cleanup(record))?;
            #[cfg(test)]
            if roots.fail_after_checkpoint.swap(false, Ordering::SeqCst) {
                return Err(RuntimeError::Other(
                    "injected post-checkpoint interruption".into(),
                ));
            }
        }
        store.finish_partial_unlink(&proof)?;
        #[cfg(test)]
        if roots.fail_after_unlink.swap(false, Ordering::SeqCst) {
            return Err(RuntimeError::Other(
                "injected post-unlink interruption".into(),
            ));
        }
    }
    Ok(())
}
