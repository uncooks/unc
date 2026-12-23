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

/// Open an agent's checkout below the worktrees root.
pub(super) fn open_checkout(
    roots: &CleanupRoots,
    relative: &Path,
) -> Result<crate::safe_remove::PinnedRoot> {
    bucket(relative)?;
    Ok(roots.worktrees.child(relative, false)?)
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
                    .is_none())
        })
        .await
    }

    /// Check that the exit's workspace was not replaced before making discard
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
        let proof = store
            .review_for_cleanup(
                record.agent_id.clone(),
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
        let cwd = roots.worktrees.path().join(&wt.relative);
        let wt = wt.clone();
        let present = blocking_phase(move || {
            let current = roots
                .worktrees
                .directory_identity(Path::new(&wt.relative))?;
            if !Self::durable_root_matches(&roots.worktrees, &wt)
                || current
                    .is_some_and(|inode| complete || inode != (wt.target_device, wt.target_inode))
            {
                return Err(review::mismatch());
            }
            Ok(current.is_some())
        })
        .await?;
        if legacy && present {
            self.persist_session_locator_before_removal(record, Some(&cwd))
                .await?;
        }
        Ok(())
    }
}

/// What the journal keeps for a checkout that outlived its execution.
enum RetainedCheckout {
    Review(crate::ws_client::ReviewProof),
    Legacy(crate::ws_client::ExitedAgentRecord),
    Installed,
}

/// Only the execution that parked a checkout may discard it. A cancelled
/// attempt to resume it, or an older execution, may not. A different directory
/// at the parked path is not that checkout.
fn retained_checkout(
    roots: &CleanupRoots,
    relative: &Path,
    owner: Option<&CleanupExecutionKey>,
) -> Result<Option<RetainedCheckout>> {
    let Some(journal) = roots.signals.as_ref().and_then(SignalSender::durable_store) else {
        return Ok(None);
    };
    let id = relative
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(review::mismatch)?;
    let key = owner.filter(|key| key.agent_id.0 == id);
    let (generation, incarnation) = (
        key.and_then(|key| key.execution_generation),
        key.and_then(|key| key.spawn_incarnation_id),
    );
    let runtime = tokio::runtime::Handle::current();
    let check_directory = |parked: &crate::ws_client::DurableRelativePath| {
        let current = roots.worktrees.directory_identity(relative)?;
        let expected = (parked.target_device, parked.target_inode);
        if Path::new(&parked.relative) == relative
            && parked.target_inode != 0
            && current.is_some_and(|current| current != expected)
        {
            return Err(review::mismatch());
        }
        Ok(())
    };
    if let Some(saved) =
        runtime.block_on(journal.review_for_cleanup(id.to_owned(), generation, incarnation))?
    {
        check_directory(&saved.workspace)?;
        return Ok(Some(RetainedCheckout::Review(saved)));
    }
    if let Some(park) = runtime.block_on(journal.legacy_review(id.to_owned()))? {
        if (park.execution_generation, park.spawn_incarnation_id) != (generation, incarnation) {
            return Err(review::mismatch());
        }
        park.worktree.as_ref().map_or(Ok(()), check_directory)?;
        return Ok(Some(RetainedCheckout::Legacy(park)));
    }
    if let Some(address) = runtime.block_on(journal.session_execution(id.to_owned()))? {
        if let Some(park) = runtime.block_on(review::installed_park(&journal, &address.key))? {
            if (Some(address.key.generation), Some(address.key.incarnation))
                != (generation, incarnation)
            {
                return Err(review::mismatch());
            }
            park.worktree.as_ref().map_or(Ok(()), check_directory)?;
            return Ok(Some(RetainedCheckout::Installed));
        }
    }
    Ok(None)
}

/// Refuse a removal on behalf of an execution that a later one has replaced.
/// A checkout retained for that exact execution stays its own to remove.
pub(super) fn check_removal_owner(
    roots: &CleanupRoots,
    relative: &Path,
    key: Option<&CleanupExecutionKey>,
) -> Result<()> {
    let retained = retained_checkout(roots, relative, key)?;
    let (Some(key), Some(journal)) = (
        key,
        roots.signals.as_ref().and_then(SignalSender::durable_store),
    ) else {
        return Ok(());
    };
    let replaced = tokio::runtime::Handle::current()
        .block_on(journal.session_attempt(key.agent_id.0.clone()))?
        .is_some_and(|attempt| {
            Some(attempt.generation) != key.execution_generation
                || Some(attempt.incarnation) != key.spawn_incarnation_id
        });
    if replaced && retained.is_none() {
        return Err(RuntimeError::Other(
            "RemoveWorktree execution owner changed".into(),
        ));
    }
    Ok(())
}

/// Delete an agent's checkout and prune its registration. Call with the path
/// claim and the store lock held. `expected` is the directory the caller
/// observed; a different one at the same path is left alone.
pub(super) fn unlink_git_workspace(
    roots: &CleanupRoots,
    relative: &Path,
    expected: Option<(u64, u64)>,
    owner: Option<&CleanupExecutionKey>,
) -> Result<()> {
    let retained = retained_checkout(roots, relative, owner)?;
    unlink(roots, relative, expected, owner)?;
    settle(roots, owner, retained, Settle::Replaced)?;
    #[cfg(test)]
    fail_after_unlink(roots)?;
    Ok(())
}

/// [`unlink_git_workspace`] for an exited execution, whose record stays until
/// its own retirement finishes.
pub(super) fn unlink_exited_workspace(
    roots: &CleanupRoots,
    relative: &Path,
    expected: Option<(u64, u64)>,
    owner: &CleanupExecutionKey,
) -> Result<()> {
    let retained = retained_checkout(roots, relative, Some(owner))?;
    unlink(roots, relative, expected, Some(owner))?;
    settle(roots, Some(owner), retained, Settle::Exited)?;
    #[cfg(test)]
    fail_after_unlink(roots)?;
    Ok(())
}

/// [`unlink_git_workspace`] for a RemoveWorktree command. Records the physical
/// removal so that a retry continues after it.
pub(super) fn unlink_with_checkpoint(
    roots: &CleanupRoots,
    relative: &Path,
    expected: Option<(u64, u64)>,
    owner: Option<&CleanupExecutionKey>,
    checkpoint: Option<(&RuntimeEngine, crate::ws_client::WorktreeCleanupRecord)>,
) -> Result<()> {
    let retained = retained_checkout(roots, relative, owner)?;
    unlink(roots, relative, expected, owner)?;
    settle(roots, owner, retained, Settle::Removed)?;
    if let Some((engine, mut record)) = checkpoint {
        record.phase = crate::ws_client::WorktreeCleanupPhase::WorktreeRemoved;
        tokio::runtime::Handle::current().block_on(engine.persist_worktree_cleanup(record))?;
        #[cfg(test)]
        if roots.fail_after_checkpoint.swap(false, Ordering::SeqCst) {
            return Err(RuntimeError::Other(
                "injected post-checkpoint interruption".into(),
            ));
        }
    }
    #[cfg(test)]
    fail_after_unlink(roots)?;
    Ok(())
}

#[cfg(test)]
fn fail_after_unlink(roots: &CleanupRoots) -> Result<()> {
    if roots.fail_after_unlink.swap(false, Ordering::SeqCst) {
        return Err(RuntimeError::Other(
            "injected post-unlink interruption".into(),
        ));
    }
    Ok(())
}

fn unlink(
    roots: &CleanupRoots,
    relative: &Path,
    expected: Option<(u64, u64)>,
    owner: Option<&CleanupExecutionKey>,
) -> Result<()> {
    let bucket = bucket(relative)?;
    if owner.is_some_and(|key| relative.file_name() != Some(key.agent_id.0.as_ref())) {
        return Err(RuntimeError::Other(
            "worktree cleanup path belongs to another agent".into(),
        ));
    }
    if roots
        .repo_store
        .root()
        .directory_identity(Path::new("worktrees"))?
        != Some(roots.worktrees.identity()?)
    {
        return Err(RuntimeError::Other("worktree root identity changed".into()));
    }
    let current = roots.worktrees.directory_identity(relative)?;
    if current.is_some() && expected.is_some() && current != expected {
        return Err(RuntimeError::Other(
            "worktree cleanup target replaced".into(),
        ));
    }
    let bare = roots.repo_store.bare(bucket).unwrap_or_else(|error| {
        tracing::warn!(bucket, %error, "removing a worktree without its Git store");
        None
    });
    match (bare, current) {
        // Also after an unlink that was interrupted before its prune.
        (Some(bare), None) => worktree::prune_worktrees(&bare.descriptor_path()),
        (Some(bare), Some((device, inode))) => worktree::reclaim_worktree_beneath_if_identity(
            &bare.descriptor_path(),
            &roots.worktrees,
            relative,
            device,
            inode,
        )?,
        (None, Some((device, inode))) => roots
            .worktrees
            .remove_dir_all_if_identity(relative, device, inode)?,
        (None, None) => {}
    }
    // The journal is on another volume, so the deletion must be durable first.
    match roots.worktrees.child(Path::new(bucket), false) {
        Ok(parent) => parent.sync_directory()?,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.into()),
    }
    Ok(())
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Settle {
    /// Another checkout of the same agent takes the path.
    Replaced,
    /// The exit record's own retirement continues.
    Exited,
    /// A command removed the workspace; nothing later retires the record.
    Removed,
}

/// Retire what the journal keeps for a checkout that is now gone.
fn settle(
    roots: &CleanupRoots,
    owner: Option<&CleanupExecutionKey>,
    retained: Option<RetainedCheckout>,
    settle: Settle,
) -> Result<()> {
    let (Some(key), Some(journal)) = (
        owner
            .filter(|key| key.execution_generation.is_some() && key.spawn_incarnation_id.is_some()),
        roots.signals.as_ref().and_then(SignalSender::durable_store),
    ) else {
        return Ok(());
    };
    let runtime = tokio::runtime::Handle::current();
    if settle != Settle::Replaced {
        let exit = runtime.block_on(journal.exited_agent((
            key.agent_id.0.clone(),
            key.execution_generation,
            key.spawn_incarnation_id,
        )))?;
        if let Some(mut exit) = exit {
            exit.physical_cleanup_complete = true;
            if settle == Settle::Removed
                && exit.bare_repo.as_ref().is_some_and(|b| b.target_inode == 0)
            {
                exit.keep_worktree = false;
                exit.worktree_disposition = crate::ws_client::ExitedAgentDisposition::Cleaned;
            }
            runtime.block_on(journal.update_exited_agent(exit))?;
        }
    }
    match retained {
        Some(RetainedCheckout::Review(saved)) => {
            runtime.block_on(journal.retire_review(saved))?;
        }
        Some(RetainedCheckout::Legacy(mut park)) if settle == Settle::Replaced => {
            park.keep_worktree = false;
            park.worktree_disposition = crate::ws_client::ExitedAgentDisposition::Cleaned;
            runtime.block_on(journal.update_exited_agent(park))?;
        }
        _ => {}
    }
    Ok(())
}
