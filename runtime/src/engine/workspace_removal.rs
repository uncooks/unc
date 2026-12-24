//! Descriptor-based teardown after an execution or workspace claim.
use super::*;
use std::path::Path;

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

/// Open an agent's checkout below the worktrees root.
pub(super) fn open_checkout(
    roots: &CleanupRoots,
    relative: &Path,
) -> Result<crate::safe_remove::PinnedRoot> {
    bucket(relative)?;
    Ok(roots.worktrees.child(relative, false)?)
}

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
    retire_replaced_checkout(roots, retained)?;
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

/// Retire what the journal keeps for a checkout that is now gone.
fn retire_replaced_checkout(
    roots: &CleanupRoots,
    retained: Option<RetainedCheckout>,
) -> Result<()> {
    let Some(journal) = roots.signals.as_ref().and_then(SignalSender::durable_store) else {
        return Ok(());
    };
    let runtime = tokio::runtime::Handle::current();
    match retained {
        Some(RetainedCheckout::Review(saved)) => {
            runtime.block_on(journal.retire_review(saved))?;
        }
        Some(RetainedCheckout::Legacy(mut park)) => {
            park.worktree_disposition = crate::ws_client::ExitedAgentDisposition::Cleaned;
            runtime.block_on(journal.update_exited_agent(park))?;
        }
        _ => {}
    }
    Ok(())
}
