use super::{CleanupRoots, RuntimeEngine};
use std::{io, path::Path};

use super::agent_sessions::{
    providers::{list_provider_conversations, CompleteInventory, ProviderError},
    Provider,
};
use crate::{
    blocking::BlockingExecutor, safe_remove::PinnedRoot, types::RuntimeError,
    wire::ListAgentIdsAckResult,
};
use std::{collections::BTreeSet, ffi::OsStr, sync::Arc, time::Duration};
use tokio::{sync::Mutex, task::JoinHandle, time::Instant};

impl RuntimeEngine {
    /// Complete startup-only work before the command receiver can admit a launch.
    pub(crate) async fn recover_startup_checkouts(&self) {
        let Some(roots) = self.cleanup_roots.clone() else {
            return;
        };
        let files = crate::blocking::BlockingExecutor::named("agent startup recovery", 1);
        if let Err(error) = files.run(move || recover_checkouts(&roots)).await {
            tracing::error!(%error, "checkout startup recovery task failed");
        }
    }
}

fn recover_checkouts(roots: &CleanupRoots) {
    match roots.repo_store.stores() {
        Ok(stores) => {
            for (bucket, bare) in stores {
                if let Err(error) =
                    crate::repo::recover_missing_registrations(&bare, &roots.worktrees, &bucket)
                {
                    tracing::warn!(bucket, %error, "cannot recover managed checkout registrations");
                }
            }
        }
        Err(error) => tracing::warn!(%error, "cannot inventory Git stores at startup"),
    }
    if let Err(error) = discard_abandoned_add_stages(roots) {
        tracing::warn!(%error, "cannot inventory abandoned checkout staging directories");
    }
}

fn discard_abandoned_add_stages(roots: &CleanupRoots) -> io::Result<()> {
    let runtime = &roots.runtime_private;
    for entry in std::fs::read_dir(runtime.descriptor_path())? {
        let entry = entry?;
        let name = entry.file_name();
        let Some(suffix) = name.to_str().and_then(|n| n.strip_prefix(".unc-add-")) else {
            continue;
        };
        if !uuid::Uuid::parse_str(suffix).is_ok_and(|id| id.to_string() == suffix)
            || !entry.file_type()?.is_dir()
        {
            continue;
        }
        let relative = Path::new(&name);
        let result = runtime.directory_identity(relative).and_then(|identity| {
            if let Some(identity) = identity {
                runtime.remove_private_dir_if_identity(relative, identity)?;
                runtime.sync_directory()?;
            }
            Ok(())
        });
        if let Err(error) = result {
            tracing::warn!(path = %relative.display(), %error, "cannot clear abandoned checkout stage");
        }
    }
    Ok(())
}

const PAGE_SIZE: usize = 1_000;
const LIST_PROVIDER_WAIT: Duration = Duration::from_secs(12);
const LIST_AGENT_IDS_BUDGET: Duration = Duration::from_secs(24);

struct ProviderJob(JoinHandle<Result<Arc<CompleteInventory>, ProviderError>>);

impl Drop for ProviderJob {
    fn drop(&mut self) {
        self.0.abort();
    }
}

#[derive(Default)]
struct ListingState {
    snapshot: Option<Vec<i32>>,
    providers: [Option<ProviderJob>; 3],
}

pub(super) struct AgentIdListing {
    state: Mutex<ListingState>,
    files: BlockingExecutor,
}

impl Default for AgentIdListing {
    fn default() -> Self {
        Self {
            state: Mutex::default(),
            files: BlockingExecutor::named("agent ID inventory", 1),
        }
    }
}

fn agent_id(name: &OsStr) -> Option<i32> {
    let name = name.to_str()?;
    name.parse::<i32>()
        .ok()
        .filter(|id| *id > 0 && id.to_string() == name)
}

fn disk_agent_ids(roots: &CleanupRoots) -> io::Result<BTreeSet<i32>> {
    fn read(root: &PinnedRoot, ids: &mut BTreeSet<i32>) -> io::Result<()> {
        for entry in std::fs::read_dir(root.descriptor_path())? {
            let entry = entry?;
            if !entry.file_type()?.is_dir() {
                continue;
            }
            if let Some(id) = agent_id(&entry.file_name()) {
                ids.insert(id);
            }
        }
        Ok(())
    }
    let mut ids = BTreeSet::new();
    read(&roots.agents, &mut ids)?;
    read(&roots.runtime_private, &mut ids)?;
    for entry in std::fs::read_dir(roots.worktrees.descriptor_path())? {
        let entry = entry?;
        if !entry.file_type()?.is_dir() {
            continue;
        }
        match roots.worktrees.child(Path::new(&entry.file_name()), false) {
            Ok(bucket) => read(&bucket, &mut ids)?,
            Err(error)
                if error.kind() == io::ErrorKind::NotFound
                    || matches!(
                        error.raw_os_error(),
                        Some(libc::ENOTDIR) | Some(libc::ELOOP)
                    ) => {}
            Err(error) => return Err(error),
        }
    }
    Ok(ids)
}

async fn wait_for_inventory(
    provider: Provider,
    job: &mut Option<ProviderJob>,
    deadline: Instant,
) -> Option<Arc<CompleteInventory>> {
    let finished = tokio::time::timeout_at(deadline, &mut job.as_mut()?.0).await;
    if finished.is_ok() {
        *job = None;
    }
    match finished {
        Ok(Ok(Ok(inventory))) => Some(inventory),
        Ok(Ok(Err(error))) => {
            tracing::warn!(?provider, %error, "provider omitted from agent ID inventory");
            None
        }
        Ok(Err(error)) => {
            tracing::warn!(?provider, %error, "agent ID inventory provider task failed");
            None
        }
        Err(_) => {
            tracing::warn!(
                ?provider,
                "provider inventory not ready; keeping search for the next listing"
            );
            None
        }
    }
}

fn list_page(ids: &[i32], after: Option<i32>) -> ListAgentIdsAckResult {
    let start = ids.partition_point(|id| after.is_some_and(|after| *id <= after));
    let end = (start + PAGE_SIZE).min(ids.len());
    ListAgentIdsAckResult {
        ids: ids[start..end].to_vec(),
        next: (end < ids.len()).then(|| ids[end - 1]),
    }
}

impl RuntimeEngine {
    pub(super) async fn list_agent_ids(
        &self,
        after: Option<i32>,
    ) -> super::Result<Option<serde_json::Value>> {
        let page = tokio::time::timeout(LIST_AGENT_IDS_BUDGET, self.list_agent_ids_inner(after))
            .await
            .map_err(|_| RuntimeError::Other("agent ID listing exceeded its deadline".into()))??;
        Ok(Some(
            serde_json::to_value(page).expect("serializable agent ID page"),
        ))
    }

    async fn list_agent_ids_inner(&self, after: Option<i32>) -> io::Result<ListAgentIdsAckResult> {
        let (Some(roots), Some(records)) =
            (self.cleanup_roots.clone(), self.conversation_records())
        else {
            return Ok(list_page(&[], after));
        };
        let mut state = self.agent_ids.state.lock().await;
        if after.is_some() {
            if let Some(snapshot) = &state.snapshot {
                return Ok(list_page(snapshot, after));
            }
        }
        let files = &self.agent_ids.files;
        let homes = crate::agent_env::provider_homes();
        for (provider, slot) in Provider::ALL.into_iter().zip(&mut state.providers) {
            if slot.is_none() {
                let homes = homes.clone().into_owned();
                let files = files.clone();
                *slot = Some(ProviderJob(tokio::spawn(list_provider_conversations(
                    provider, homes, files,
                ))));
            }
        }
        let deadline = Instant::now() + LIST_PROVIDER_WAIT;
        let [claude, codex, opencode] = &mut state.providers;
        let inventories = async {
            let (claude, codex, opencode) = tokio::join!(
                wait_for_inventory(Provider::Claude, claude, deadline),
                wait_for_inventory(Provider::Codex, codex, deadline),
                wait_for_inventory(Provider::Opencode, opencode, deadline),
            );
            [claude, codex, opencode]
                .into_iter()
                .flatten()
                .collect::<Vec<_>>()
        };
        let disk_roots = roots.clone();
        let (ids, inventories) =
            tokio::join!(files.run(move || disk_agent_ids(&disk_roots)), inventories);
        let mut ids = ids.map_err(io::Error::other)??;
        let reconciled = files
            .run(move || {
                let inventory = inventories.iter().map(Arc::as_ref).collect::<Vec<_>>();
                records.conversation_agent_ids(roots.repos.path(), &inventory)
            })
            .await
            .map_err(io::Error::other)??;
        ids.extend(reconciled.iter().filter_map(|id| agent_id(OsStr::new(id))));
        let snapshot: Vec<_> = ids.into_iter().collect();
        let page = list_page(&snapshot, after);
        state.snapshot = Some(snapshot);
        Ok(page)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn fixture(path: &Path) -> RuntimeEngine {
        let mut engine = RuntimeEngine::new();
        let roots = CleanupRoots::admit_with(
            &path.join("repos"),
            &path.join("claude"),
            &path.join("codex"),
        )
        .unwrap();
        engine.conversation_records = Some(super::super::agent_sessions::ConversationRecords::new(
            roots.runtime_private.clone(),
        ));
        engine.cleanup_roots = Some(roots);
        engine
    }

    fn register(roots: &CleanupRoots, bucket: &str, name: &str, gitdir: &Path) {
        let registration = roots
            .repos
            .path()
            .join(format!("{bucket}.git/worktrees/{name}"));
        fs::create_dir_all(&registration).unwrap();
        fs::write(
            registration.join("gitdir"),
            format!("{}\n", gitdir.display()),
        )
        .unwrap();
        fs::write(registration.join("locked"), "hold").unwrap();
    }

    #[tokio::test]
    async fn startup_recovery_clears_exact_staging_and_missing_registrations_in_each_store() {
        let dir = tempfile::tempdir().unwrap();
        let engine = fixture(dir.path());
        let roots = engine.cleanup_roots.as_ref().unwrap();
        let runtime = roots.runtime_private.path();
        let stage = runtime.join(format!(".unc-add-{}", uuid::Uuid::new_v4()));
        let staged_link = runtime.join(format!(".unc-add-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(stage.join("nested")).unwrap();
        fs::create_dir_all(runtime.join(".unc-add-foreign")).unwrap();
        fs::create_dir_all(runtime.join("37")).unwrap();
        std::os::unix::fs::symlink(runtime.join("37"), &staged_link).unwrap();
        for bucket in ["legacy", "alternate"] {
            let folder = roots.worktrees.path().join(bucket);
            let live = folder.join("37");
            fs::create_dir_all(&live).unwrap();
            let registrations = roots.repos.path().join(format!("{bucket}.git/worktrees"));
            for (name, gitdir) in [
                ("gone", folder.join("31/.git")),
                ("live", live.join(".git")),
                ("linked", dir.path().join("user-managed/.git")),
                ("backlinked", folder.join("35/.git")),
            ] {
                register(roots, bucket, name, &gitdir);
            }
            fs::write(
                live.join(".git"),
                format!("gitdir: {}\n", registrations.join("backlinked").display()),
            )
            .unwrap();
        }
        engine.recover_startup_checkouts().await;
        assert!(!stage.exists());
        assert!(staged_link.is_symlink());
        assert!(runtime.join("37").exists());
        assert!(runtime.join(".unc-add-foreign").exists());
        for bucket in ["legacy", "alternate"] {
            let registrations = roots.repos.path().join(format!("{bucket}.git/worktrees"));
            assert!(!registrations.join("gone").exists());
            for kept in ["live", "linked", "backlinked"] {
                assert!(registrations.join(kept).is_dir());
            }
        }
    }

    fn empty_job(provider: Provider) -> Option<ProviderJob> {
        Some(ProviderJob(tokio::spawn(async move {
            Ok(Arc::new(CompleteInventory::new(provider)))
        })))
    }

    #[tokio::test]
    async fn private_folders_are_listed_in_order_with_a_single_snapshot_across_pages() {
        let dir = tempfile::tempdir().unwrap();
        let engine = fixture(dir.path());
        engine.agent_ids.state.lock().await.providers = Provider::ALL.map(empty_job);
        let roots = engine.cleanup_roots.as_ref().unwrap();
        fs::create_dir(roots.runtime_private.path().join("1003")).unwrap();
        fs::create_dir(roots.runtime_private.path().join("0008")).unwrap();
        fs::create_dir(roots.runtime_private.path().join("-9")).unwrap();
        fs::create_dir(roots.runtime_private.path().join("2147483648")).unwrap();
        for id in 1..=1002 {
            fs::create_dir(roots.agents.path().join(id.to_string())).unwrap();
        }
        let first = engine.list_agent_ids_inner(None).await.unwrap();
        assert_eq!(first.ids, (1..=1000).collect::<Vec<_>>());
        assert_eq!(first.next, Some(1000));
        fs::remove_dir(roots.agents.path().join("1001")).unwrap();
        fs::create_dir(roots.runtime_private.path().join("1004")).unwrap();
        let second = engine.list_agent_ids_inner(first.next).await.unwrap();
        assert_eq!(second.ids, [1001, 1002, 1003]);
        assert_eq!(second.next, None);
        engine.agent_ids.state.lock().await.providers = Provider::ALL.map(empty_job);
        engine.list_agent_ids_inner(None).await.unwrap();
        let second = engine.list_agent_ids_inner(first.next).await.unwrap();
        assert_eq!(second.ids, [1002, 1003, 1004]);
    }

    #[tokio::test]
    async fn listing_keeps_new_files_and_open_ids_and_does_not_claim_discovered_conversations() {
        use super::super::agent_sessions::{providers::Conversation, RemovalRecord, RemovalScope};
        use crate::types::AgentId;
        let dir = tempfile::tempdir().unwrap();
        let engine = fixture(dir.path());
        let roots = engine.cleanup_roots.as_ref().unwrap();
        let records = engine.conversation_records().unwrap();
        let agent = AgentId::new("37");
        let mut old = RemovalRecord::new(&agent);
        old.closed = true;
        old.scope = RemovalScope::Agent;
        old.conversations
            .insert("old".into(), Some(Provider::Claude));
        records
            .update_removal(uuid::Uuid::new_v4(), Some(old), |_| Ok(()))
            .unwrap();
        records
            .update_removal(
                uuid::Uuid::new_v4(),
                Some(RemovalRecord::new(&AgentId::new("50"))),
                |_| Ok(()),
            )
            .unwrap();
        fs::create_dir(roots.runtime_private.path().join("37")).unwrap();
        let mut provider = CompleteInventory::new(Provider::Claude);
        for (conversation, agent) in [("old", "99"), ("resume-me", "66")] {
            provider.insert(Conversation {
                id: conversation.into(),
                cwd: Some(roots.worktrees.path().join("repo").join(agent)),
                created_ms: Some(1),
                parent: None,
            });
        }
        engine.agent_ids.state.lock().await.providers = [
            Some(ProviderJob(tokio::spawn(async { Ok(Arc::new(provider)) }))),
            empty_job(Provider::Codex),
            empty_job(Provider::Opencode),
        ];
        assert_eq!(
            engine.list_agent_ids_inner(None).await.unwrap().ids,
            [37, 50, 66]
        );
        assert!(!records.is_given_up("resume-me").unwrap());
        engine
            .record_conversation_use(
                &AgentId::new("66"),
                "claude",
                "resume-me",
                roots.worktrees.path(),
            )
            .await
            .unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn timed_out_provider_search_is_not_restarted_or_cancelled() {
        let (ready, wait) = tokio::sync::oneshot::channel();
        let mut job = Some(ProviderJob(tokio::spawn(async move {
            wait.await.unwrap();
            Ok(Arc::new(CompleteInventory::new(Provider::Claude)))
        })));
        assert!(wait_for_inventory(
            Provider::Claude,
            &mut job,
            Instant::now() + LIST_PROVIDER_WAIT
        )
        .await
        .is_none());
        assert!(job.is_some());
        ready.send(()).unwrap();
        assert!(wait_for_inventory(
            Provider::Claude,
            &mut job,
            Instant::now() + LIST_PROVIDER_WAIT
        )
        .await
        .is_some());
        assert!(job.is_none());
    }
}
