use super::{CleanupRoots, RuntimeEngine};
use std::{io, path::Path};

use super::agent_sessions::{providers::list_conversations, Provider};
use crate::{
    blocking::BlockingExecutor, safe_remove::PinnedRoot, types::RuntimeError,
    wire::ListAgentIdsAckResult,
};
use std::{collections::BTreeSet, time::Duration};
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

struct ProviderJob(JoinHandle<()>);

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
    provider_files: BlockingExecutor,
}

impl Default for AgentIdListing {
    fn default() -> Self {
        Self {
            state: Mutex::default(),
            files: BlockingExecutor::named("agent ID inventory", 1),
            provider_files: BlockingExecutor::named("provider inventory", 1),
        }
    }
}

fn agent_id(name: &str) -> Option<i32> {
    name.parse::<i32>()
        .ok()
        .filter(|id| *id > 0 && id.to_string() == name)
}

fn disk_agent_ids(roots: &CleanupRoots) -> io::Result<Vec<i32>> {
    fn read(root: &PinnedRoot, files: bool, ids: &mut BTreeSet<i32>) -> io::Result<()> {
        for entry in std::fs::read_dir(root.descriptor_path())? {
            let entry = entry?;
            let kind = entry.file_type()?;
            if if files { kind.is_file() } else { kind.is_dir() } {
                let name = entry.file_name();
                ids.extend(name.to_str().and_then(agent_id));
            }
        }
        Ok(())
    }
    let mut ids = BTreeSet::new();
    read(&roots.agents, false, &mut ids)?;
    read(&roots.runtime_private, false, &mut ids)?;
    read(
        &roots.runtime_private.child(Path::new(".sessions"), false)?,
        true,
        &mut ids,
    )?;
    for entry in std::fs::read_dir(roots.worktrees.descriptor_path())? {
        let entry = entry?;
        if entry.file_type()?.is_dir() {
            match roots.worktrees.child(Path::new(&entry.file_name()), false) {
                Ok(bucket) => read(&bucket, false, &mut ids)?,
                Err(error)
                    if matches!(
                        error.kind(),
                        io::ErrorKind::NotFound | io::ErrorKind::NotADirectory
                    ) || error.raw_os_error() == Some(libc::ELOOP) => {}
                Err(error) => return Err(error),
            }
        }
    }
    Ok(ids.into_iter().collect())
}

async fn wait_for_inventory(job: &mut Option<ProviderJob>, deadline: Instant) {
    if let Some(active) = job {
        if let Ok(result) = tokio::time::timeout_at(deadline, &mut active.0).await {
            if let Err(error) = result {
                tracing::warn!(%error, "agent ID discovery task failed");
            }
            *job = None;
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
        let (Some(roots), Some(lists)) = (self.cleanup_roots.clone(), self.session_lists()) else {
            return Ok(list_page(&[], after));
        };
        let mut state = self.agent_ids.state.lock().await;
        if after.is_some() {
            if let Some(snapshot) = &state.snapshot {
                return Ok(list_page(snapshot, after));
            }
        } else {
            let homes = crate::agent_env::provider_homes();
            for (provider, slot) in Provider::ALL.into_iter().zip(&mut state.providers) {
                if slot.is_some() {
                    continue;
                }
                let (lists, homes) = (lists.clone(), homes.clone().into_owned());
                let files = self.agent_ids.files.clone();
                let provider_files = self.agent_ids.provider_files.clone();
                let repos = roots.repos.path().to_owned();
                *slot = Some(ProviderJob(tokio::spawn(async move {
                    let result = async {
                        let complete = list_conversations(provider, homes, provider_files)
                            .await
                            .map_err(io::Error::other)?;
                        files
                            .run(move || lists.add_found(&repos, complete))
                            .await
                            .map_err(io::Error::other)
                    }
                    .await;
                    if let Err(error) = result {
                        tracing::warn!(?provider, %error, "provider inventory incomplete");
                    }
                })));
            }
            let deadline = Instant::now() + LIST_PROVIDER_WAIT;
            let [claude, codex, opencode] = &mut state.providers;
            tokio::join!(
                wait_for_inventory(claude, deadline),
                wait_for_inventory(codex, deadline),
                wait_for_inventory(opencode, deadline),
            );
        }
        let snapshot = self
            .agent_ids
            .files
            .run(move || disk_agent_ids(&roots))
            .await
            .map_err(io::Error::other)??;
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
        engine.session_lists = Some(std::sync::Arc::new(
            super::super::agent_sessions::list::SessionLists::load(&roots.runtime_private).unwrap(),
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

    fn empty_job(_: Provider) -> Option<ProviderJob> {
        Some(ProviderJob(tokio::spawn(async {})))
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
    async fn listing_includes_only_physical_disk_ids_and_hints_are_not_owners() {
        use crate::types::AgentId;
        let dir = tempfile::tempdir().unwrap();
        let engine = fixture(dir.path());
        let roots = engine.cleanup_roots.as_ref().unwrap();
        let lists = engine.session_lists().unwrap();
        let p = Provider::Claude;
        let trash = uuid::Uuid::new_v4();
        fs::create_dir(
            roots
                .runtime_private
                .path()
                .join(".trash")
                .join(trash.to_string()),
        )
        .unwrap();
        lists
            .before_use(&AgentId::new("41"), p, "retired", None)
            .unwrap();
        lists.hand_off(&AgentId::new("41"), trash).unwrap();
        lists
            .before_use(&AgentId::new("42"), p, "live", None)
            .unwrap();
        let repos = roots.repos.path().to_owned();
        let folder = roots.worktrees.path().join("store");
        engine.agent_ids.state.lock().await.providers = [
            Some(ProviderJob(tokio::spawn({
                let lists = lists.clone();
                async move {
                    lists.add_found(
                        &repos,
                        [
                            (p, "found".into(), folder.join("43")),
                            (p, "live".into(), folder.join("44")),
                            (p, "retired".into(), folder.join("45")),
                        ],
                    );
                }
            }))),
            empty_job(Provider::Codex),
            empty_job(Provider::Opencode),
        ];
        assert_eq!(
            engine.list_agent_ids_inner(None).await.unwrap().ids,
            [42, 43]
        );
        let agent = AgentId::new("43");
        let hint = lists.check_source(&agent, p, "found").unwrap();
        assert!(hint.found);
        assert!(lists.retained_current(&agent).unwrap().is_none());
    }

    #[tokio::test(start_paused = true)]
    async fn timed_out_provider_keeps_search_and_healthy_provider_finishes_independently() {
        let (ready, wait) = tokio::sync::oneshot::channel();
        let mut slow = Some(ProviderJob(tokio::spawn(async move {
            wait.await.unwrap();
        })));
        let mut healthy = empty_job(Provider::Codex);
        let deadline = Instant::now() + LIST_PROVIDER_WAIT;
        tokio::join!(
            wait_for_inventory(&mut slow, deadline),
            wait_for_inventory(&mut healthy, deadline),
        );
        assert!(slow.is_some());
        assert!(healthy.is_none());
        assert_eq!(Instant::now(), deadline);
        ready.send(()).unwrap();
        wait_for_inventory(&mut slow, deadline + LIST_PROVIDER_WAIT).await;
        assert!(slow.is_none());
    }
}
