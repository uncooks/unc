use std::ffi::{OsStr, OsString};
use std::os::unix::ffi::OsStrExt;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;
use std::{fs, io};

use tokio::time::Instant;

use super::{
    file_executor, AgentId, ClaimedWorkspaces, Incomplete, RemovalDeadline, RuntimeEngine, Scope,
};
use crate::engine::{agent_sessions::list::SessionLists, agent_trash, CleanupRoots};
use crate::safe_remove::PinnedRoot;

const REPOSITORY_LOCK_WAIT_LIMIT: Duration = Duration::from_secs(10);

impl RuntimeEngine {
    pub(super) async fn move_agent_data(
        &self,
        agent: &AgentId,
        scope: Scope,
        workspace: &ClaimedWorkspaces,
        deadline: RemovalDeadline,
        lists: Arc<SessionLists>,
    ) -> Result<Option<super::RetainedCheckoutSession>, Incomplete> {
        let Some(roots) = self.cleanup_roots.clone() else {
            return Ok(None);
        };
        let id = agent.clone();
        let reservation = self.trash_wake.reserve();
        let disk = move_io(agent, deadline, move || {
            let trash = roots
                .runtime_private
                .child(Path::new(agent_trash::RUNTIME_TRASH), true)?;
            let target = trash.child(Path::new(&reservation.id.to_string()), true)?;
            Ok(Arc::new(MoveDisk {
                opencode: agent_trash::opencode_root(&roots.runtime_private)?,
                roots,
                reservation,
                trash,
                target,
                agent: id,
            }))
        })
        .await?;

        let mut wait_left = REPOSITORY_LOCK_WAIT_LIMIT;
        for checkout in &workspace.checkouts {
            let bucket = checkout
                .iter()
                .next()
                .expect("checkout has a bucket")
                .to_string_lossy();
            let checkout = checkout.clone();
            disk.in_repo(&bucket, deadline, &mut wait_left, move |disk| {
                disk.move_checkout(&checkout, deadline)
            })
            .await?;
        }
        let stores = {
            let disk = disk.clone();
            move_io(agent, deadline, move || {
                disk.move_private_and_scan(deadline)
            })
            .await?
        };
        for bucket in stores {
            let store = bucket.clone();
            disk.in_repo(&bucket, deadline, &mut wait_left, move |disk| {
                disk.unregister(&store, deadline)
            })
            .await?;
        }
        self.settle_removal_service_records(agent, deadline).await?;
        self.retire_removed_workspace(agent, scope == Scope::Agent, deadline)
            .await?;
        move_io(agent, deadline, move || {
            disk.sync_moves(deadline)?;
            if scope == Scope::Checkout {
                return lists.retained_current(&disk.agent);
            }
            lists.hand_off(&disk.agent, disk.reservation.id)?;
            Ok(None)
        })
        .await
    }

    async fn retire_removed_workspace(
        &self,
        agent: &AgentId,
        full: bool,
        deadline: RemovalDeadline,
    ) -> Result<(), Incomplete> {
        deadline.check(agent, "retire workspace ownership")?;
        if let Some(store) = self.signal_tx.durable_store() {
            let remaining = store.retire_removed_agent_workspace(agent.0.clone(), full).await.map_err(|error| {
                tracing::error!(agent_id = %agent, %error, "could not retire removed workspace ownership");
                Incomplete::Blocked("The runtime could not clear the removed workspace's ownership.")
            })?;
            let mut exits = self.exited_agents.write().await;
            exits.retain(|key, _| &key.agent_id != agent);
            for record in remaining {
                exits.insert(
                    crate::engine::CleanupExecutionKey {
                        agent_id: agent.clone(),
                        execution_generation: record.execution_generation,
                        spawn_incarnation_id: record.spawn_incarnation_id,
                    },
                    record,
                );
            }
        }
        self.workspace_identities.write().await.remove(agent);
        Ok(())
    }
}

struct MoveDisk {
    roots: CleanupRoots,
    opencode: Option<PinnedRoot>,
    reservation: Arc<agent_trash::Reservation>,
    trash: PinnedRoot,
    target: PinnedRoot,
    agent: AgentId,
}

impl MoveDisk {
    async fn in_repo(
        self: &Arc<Self>,
        bucket: &str,
        deadline: RemovalDeadline,
        wait_left: &mut Duration,
        op: impl Fn(&Self) -> io::Result<()> + Send + Sync + 'static,
    ) -> Result<(), Incomplete> {
        let mutex = self.roots.repo_locks.try_lock_normalized(bucket).await;
        let op = Arc::new(op);
        loop {
            let (disk, lock, op) = (self.clone(), mutex.clone(), op.clone());
            if move_io(&self.agent, deadline, move || {
                let Ok(_lock) = lock.try_lock() else {
                    return Ok(false);
                };
                op(&disk).map(|()| true)
            })
            .await?
            {
                return Ok(());
            }
            let started = Instant::now();
            let until = (started + *wait_left).min(deadline.0);
            #[cfg(test)]
            tests::report_repository_wait(&self.agent, bucket);
            if let Ok(guard) = tokio::time::timeout_at(until, mutex.lock()).await {
                drop(guard);
                let now = Instant::now();
                if now < until {
                    *wait_left -= now - started;
                    continue;
                }
            }
            tracing::info!(agent_id = %self.agent, repository = bucket, "agent removal repository lock wait expired");
            return Err(Incomplete::Busy);
        }
    }

    fn move_checkout(&self, checkout: &Path, deadline: RemovalDeadline) -> io::Result<()> {
        let leaf = OsStr::new(&self.agent.0);
        let bucket = checkout.iter().next().expect("checkout has a bucket");
        let Some(source) =
            agent_trash::optional(self.roots.worktrees.child(Path::new(bucket), false))?
        else {
            return Ok(());
        };
        if agent_trash::optional(source.descriptor_path().join(leaf).symlink_metadata())?
            .is_some_and(|entry| entry.is_dir())
        {
            if let Some(opencode) = &self.opencode {
                self.move_snapshots(opencode, &source.path().join(leaf), deadline)?;
            }
        }
        let mut name = OsString::from("checkout-");
        name.push(bucket);
        rename(&source, leaf, &self.target, &name)
    }

    fn move_snapshots(
        &self,
        opencode: &PinnedRoot,
        checkout: &Path,
        deadline: RemovalDeadline,
    ) -> io::Result<()> {
        let Some(snapshots) = agent_trash::optional(opencode.child(Path::new("snapshot"), false))?
        else {
            return Ok(());
        };
        let hash = snapshot_key(checkout);
        for source in child_dirs(&snapshots)? {
            check_time(deadline)?;
            let source = source?;
            if source.directory_identity(Path::new(&hash))?.is_some() {
                let trash = opencode.child(Path::new(agent_trash::OPENCODE_TRASH), true)?;
                let dest = trash.child(Path::new(&self.reservation.id.to_string()), true)?;
                let mut name = OsString::from(&hash);
                name.push("-");
                name.push(source.path().file_name().expect("project name"));
                rename(&source, OsStr::new(&hash), &dest, &name)?;
                trash.sync_directory()?;
                opencode.sync_directory()?;
            }
        }
        Ok(())
    }

    fn move_private_and_scan(&self, deadline: RemovalDeadline) -> io::Result<Vec<String>> {
        let leaf = OsStr::new(&self.agent.0);
        rename(&self.roots.agents, leaf, &self.target, OsStr::new("agent"))?;
        rename(
            &self.roots.runtime_private,
            leaf,
            &self.target,
            OsStr::new("runtime"),
        )?;
        let mut matched = Vec::new();
        let mut warned = false;
        for entry in fs::read_dir(self.roots.repos.descriptor_path())? {
            check_time(deadline)?;
            let entry = entry?;
            let name = entry.file_name();
            let Some(bucket) = name
                .to_str()
                .and_then(|s| s.strip_suffix(".git"))
                .filter(|s| super::super::is_safe_filename(s))
            else {
                continue;
            };
            if !entry.file_type()?.is_dir() {
                continue;
            }
            let Some(bare) = self.roots.repo_store.bare(bucket)? else {
                continue;
            };
            let mut found = false;
            self.registrations(&bare, deadline, &mut warned, |_, _| {
                found = true;
                Ok(())
            })?;
            if found {
                matched.push(bucket.to_owned());
            }
        }
        Ok(matched)
    }

    fn unregister(&self, bucket: &str, deadline: RemovalDeadline) -> io::Result<()> {
        let Some(bare) = self.roots.repo_store.bare(bucket)? else {
            return Ok(());
        };
        self.registrations(&bare, deadline, &mut true, |root, name| {
            let target = format!("git-{}", snapshot_key(&Path::new(bucket).join(name)));
            rename(root, name.as_os_str(), &self.target, OsStr::new(&target))?;
            if agent_trash::optional(root.descriptor_path().join(name).symlink_metadata())?
                .is_some()
            {
                return Err(io::Error::other(format!(
                    "Git registration remains: {}",
                    root.path().join(name).display()
                )));
            }
            Ok(())
        })
    }

    fn registrations(
        &self,
        bare: &PinnedRoot,
        deadline: RemovalDeadline,
        warned: &mut bool,
        visit: impl FnMut(&PinnedRoot, &Path) -> io::Result<()>,
    ) -> io::Result<()> {
        crate::repo::scan_agent_registrations(
            bare,
            self.roots.worktrees.path(),
            &self.roots.agents.path().join(&self.agent.0).join("scratch"),
            &self.agent.0,
            || check_time(deadline),
            visit,
            warned,
        )
    }

    fn sync_moves(&self, deadline: RemovalDeadline) -> io::Result<()> {
        self.roots.agents.sync_directory()?;
        sync_children(&self.roots.worktrees, deadline)?;
        sync_children(&self.trash, deadline)?;
        self.roots.runtime_private.sync_directory()?;
        if let Some(opencode) = &self.opencode {
            for name in ["snapshot", agent_trash::OPENCODE_TRASH] {
                if let Some(root) = agent_trash::optional(opencode.child(Path::new(name), false))? {
                    sync_children(&root, deadline)?;
                }
            }
            opencode.sync_directory()?;
        }
        Ok(())
    }
}

fn child_dirs(root: &PinnedRoot) -> io::Result<impl Iterator<Item = io::Result<PinnedRoot>> + '_> {
    Ok(fs::read_dir(root.descriptor_path())?.filter_map(|entry| {
        let open = || {
            let entry = entry?;
            if !entry.file_type()?.is_dir() {
                return Ok(None);
            }
            agent_trash::optional(root.child(Path::new(&entry.file_name()), false))
        };
        open().transpose()
    }))
}

fn sync_children(root: &PinnedRoot, deadline: RemovalDeadline) -> io::Result<()> {
    for dir in child_dirs(root)? {
        check_time(deadline)?;
        dir?.sync_directory()?;
    }
    root.sync_directory()
}

fn rename(from: &PinnedRoot, name: &OsStr, to: &PinnedRoot, target: &OsStr) -> io::Result<()> {
    if let Err(error) = from.move_entry_to(name, to, target) {
        if error.kind() != io::ErrorKind::NotFound
            || !from
                .descriptor_path()
                .join(name)
                .symlink_metadata()
                .is_err_and(|e| e.kind() == io::ErrorKind::NotFound)
        {
            return Err(io::Error::new(
                error.kind(),
                format!(
                    "rename {} into {}: {error}",
                    from.path().join(name).display(),
                    to.path().display()
                ),
            ));
        }
    }
    to.sync_directory().and(from.sync_directory())
}

fn snapshot_key(path: &Path) -> String {
    use std::fmt::Write as _;
    let mut hash = String::with_capacity(40);
    for byte in openssl::sha::sha1(path.as_os_str().as_bytes()) {
        write!(hash, "{byte:02x}").expect("writing to a string cannot fail");
    }
    hash
}

async fn move_io<T: Send + 'static>(
    agent: &AgentId,
    deadline: RemovalDeadline,
    job: impl FnOnce() -> io::Result<T> + Send + 'static,
) -> Result<T, Incomplete> {
    let result = file_executor()
        .run(move || {
            check_time(deadline)?;
            job()
        })
        .await
        .map_err(io::Error::other)
        .and_then(|result| result);
    result.map_err(|error| {
        tracing::error!(agent_id = %agent, %error, "could not move agent data");
        if matches!(
            error.kind(),
            io::ErrorKind::TimedOut | io::ErrorKind::WouldBlock
        ) {
            Incomplete::Busy
        } else {
            Incomplete::Blocked("The runtime could not move the agent's files.")
        }
    })
}

fn check_time(deadline: RemovalDeadline) -> io::Result<()> {
    if Instant::now() >= deadline.0 {
        return Err(io::ErrorKind::TimedOut.into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::timing::LOCAL_GIT_TIMEOUT;
    use crate::{
        blocking::{DelayGate, ReleaseGateOnDrop},
        engine::agent_sessions::Provider,
    };
    use std::{cell::RefCell, collections::BTreeSet, path::PathBuf, process::Command};
    use tokio::{sync::mpsc, task::JoinHandle};
    use uuid::Uuid;

    type RepositoryWait = (AgentId, String);

    thread_local! {
        static REPOSITORY_WAITS: RefCell<Option<mpsc::UnboundedSender<RepositoryWait>>> =
            const { RefCell::new(None) };
    }

    pub(super) fn report_repository_wait(agent: &AgentId, bucket: &str) {
        REPOSITORY_WAITS.with_borrow(|sender| {
            if let Some(sender) = sender {
                let _ = sender.send((agent.clone(), bucket.to_owned()));
            }
        });
    }

    fn repository_waits() -> mpsc::UnboundedReceiver<RepositoryWait> {
        let (sender, receiver) = mpsc::unbounded_channel();
        REPOSITORY_WAITS.set(Some(sender));
        receiver
    }

    async fn wait_for_repository<T: std::fmt::Debug>(
        waits: &mut mpsc::UnboundedReceiver<RepositoryWait>,
        task: &mut JoinHandle<T>,
    ) -> RepositoryWait {
        tokio::select! {
            result = task => panic!("removal answered before waiting for a repository: {result:?}"),
            wait = waits.recv() => wait.unwrap(),
        }
    }

    fn checkout_removal(engine: &RuntimeEngine, agent: &AgentId) -> JoinHandle<serde_json::Value> {
        let engine = engine.clone();
        let agent = agent.clone();
        tokio::spawn(async move { engine.remove_agent_data(agent, Scope::Checkout).await })
    }

    fn fixture() -> (tempfile::TempDir, RuntimeEngine) {
        let dir = tempfile::tempdir().unwrap();
        let engine = RuntimeEngine::new().with_repos_dir(Some(dir.path().join("repos")));
        (dir, engine)
    }

    fn deadline() -> RemovalDeadline {
        RemovalDeadline(Instant::now() + super::super::REMOVAL_TIME_LIMIT)
    }

    fn git(path: &Path, args: &[&OsStr]) {
        use crate::timing::DeadlineCommand;
        let output = Command::new("git")
            .arg("-C")
            .arg(path)
            .args(args)
            .deadline_output(LOCAL_GIT_TIMEOUT)
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
    }

    fn staged_registration(bare: &Path, checkout: &Path, branch: &str) -> PathBuf {
        let repo = git2::Repository::init_bare(bare).unwrap();
        let signer = git2::Signature::now("test", "test@example.org").unwrap();
        let tree = repo
            .find_tree(repo.index().unwrap().write_tree().unwrap())
            .unwrap();
        repo.commit(Some("HEAD"), &signer, &signer, "seed", &tree, &[])
            .unwrap();
        fs::create_dir_all(checkout.parent().unwrap()).unwrap();
        git(
            bare,
            &[
                OsStr::new("worktree"),
                OsStr::new("add"),
                OsStr::new("-b"),
                OsStr::new(branch),
                checkout.as_os_str(),
            ],
        );
        let pointer = fs::read_to_string(checkout.join(".git")).unwrap();
        PathBuf::from(pointer.trim_end().strip_prefix("gitdir: ").unwrap())
    }

    #[tokio::test]
    async fn removal_unregisters_locked_and_linked_checkouts_without_pruning_others() {
        let (dir, engine) = fixture();
        let repos = dir.path().join("repos");
        let agent = AgentId::new("123");
        let bare = repos.join("one.git");
        let checkout = repos.join("worktrees/one/123");
        let reg = staged_registration(&bare, &checkout, "feature");
        let linked_bare = repos.join("two.git");
        let linked = repos.join("agents/123/scratch/deps/linked");
        let linked_reg = staged_registration(&linked_bare, &linked, "linked");
        let neighbor = repos.join("worktrees/one/124");
        git(
            &bare,
            &[
                OsStr::new("worktree"),
                OsStr::new("add"),
                OsStr::new("--detach"),
                neighbor.as_os_str(),
            ],
        );
        git(
            &bare,
            &[
                OsStr::new("worktree"),
                OsStr::new("lock"),
                checkout.as_os_str(),
            ],
        );
        git(
            &linked_bare,
            &[
                OsStr::new("worktree"),
                OsStr::new("lock"),
                linked.as_os_str(),
            ],
        );
        let result = engine.remove_agent_data(agent, Scope::Checkout).await;
        assert_eq!(result, serde_json::json!({"done": true}));
        assert!(!checkout.exists() && !reg.exists() && !linked.exists() && !linked_reg.exists());
        assert!(neighbor.join(".git").is_file());
        git(
            &bare,
            &[
                OsStr::new("worktree"),
                OsStr::new("add"),
                checkout.as_os_str(),
                OsStr::new("feature"),
            ],
        );
        assert!(checkout.join(".git").is_file());
    }

    #[tokio::test]
    async fn simultaneous_removals_in_one_repository_all_finish_on_the_first_command() {
        let (dir, engine) = fixture();
        let repos = dir.path().join("repos");
        let bare = repos.join("one.git");
        let mut paths = Vec::new();
        let lock = engine
            .cleanup_roots
            .as_ref()
            .unwrap()
            .repo_locks
            .acquire_normalized("one")
            .await;
        let mut waits = repository_waits();
        let mut commands = tokio::task::JoinSet::new();
        for n in 1..=8 {
            let agent = AgentId::new(n.to_string());
            let checkout = repos.join("worktrees/one").join(&agent.0);
            let reg = if n == 1 {
                staged_registration(&bare, &checkout, "feature")
            } else {
                detached_registration(&bare, &checkout)
            };
            paths.push((checkout, reg));
            let engine = engine.clone();
            commands.spawn(async move { engine.remove_agent_data(agent, Scope::Checkout).await });
        }
        let mut waiting = BTreeSet::new();
        for _ in 1..=8 {
            tokio::select! {
                early = commands.join_next() => panic!("removal answered with the lock held: {early:?}"),
                wait = waits.recv() => {
                    let (agent, bucket) = wait.unwrap();
                    assert_eq!(bucket, "one");
                    assert!(waiting.insert(agent.0));
                }
            }
        }
        drop(lock);
        while let Some(answer) = commands.join_next().await {
            assert_eq!(answer.unwrap(), serde_json::json!({"done": true}));
        }
        for (checkout, reg) in paths {
            assert!(!checkout.exists() && !reg.exists());
        }
    }

    fn detached_registration(bare: &Path, checkout: &Path) -> PathBuf {
        git(
            bare,
            &[
                OsStr::new("worktree"),
                OsStr::new("add"),
                OsStr::new("--detach"),
                checkout.as_os_str(),
            ],
        );
        let pointer = fs::read_to_string(checkout.join(".git")).unwrap();
        PathBuf::from(pointer.trim_end().strip_prefix("gitdir: ").unwrap())
    }

    #[tokio::test]
    async fn removals_wait_for_a_same_repository_operation_without_holding_file_workers() {
        let (_dir, engine) = fixture();
        let roots = engine.cleanup_roots.as_ref().unwrap();
        let repos = roots.repos.path();
        let bare = repos.join("one.git");
        let agent = AgentId::new("123");
        let second = AgentId::new("124");
        let other = AgentId::new("125");
        let checkout = repos.join("worktrees/one/123");
        let second_checkout = repos.join("worktrees/one/124");
        let sibling = repos.join("worktrees/one/126");
        let other_checkout = repos.join("worktrees/two/125");
        let registration = staged_registration(&bare, &checkout, "feature");
        let second_registration = detached_registration(&bare, &second_checkout);
        let other_registration =
            staged_registration(&repos.join("two.git"), &other_checkout, "other");

        let repository = roots.repo_locks.acquire_normalized("one").await;
        let mut waits = repository_waits();
        let mut first = checkout_removal(&engine, &agent);
        assert_eq!(
            wait_for_repository(&mut waits, &mut first).await,
            (agent.clone(), "one".into())
        );
        let mut second_command = checkout_removal(&engine, &second);
        assert_eq!(
            wait_for_repository(&mut waits, &mut second_command).await,
            (second, "one".into())
        );
        assert!(checkout.exists() && registration.exists());
        assert!(second_checkout.exists() && second_registration.exists());

        // Both file workers must be available to run jobs while removals wait on Git.
        tokio::select! {
            early = &mut first => panic!("first removal answered while Git held the lock: {early:?}"),
            early = &mut second_command => panic!("second removal answered while Git held the lock: {early:?}"),
            result = engine.remove_agent_data(other, Scope::Checkout) => {
                assert_eq!(result, serde_json::json!({"done": true}));
            }
        }
        assert!(!other_checkout.exists() && !other_registration.exists());
        let starting = AgentId::new("127");
        let mut signals = engine.subscribe_signals();
        engine
            .handle_command(crate::engine::tests::mock_spawn_command(
                &starting,
                1,
                Uuid::new_v4(),
            ))
            .await
            .unwrap();
        crate::engine::tests::wait_for_replacement_spawn(&starting, &mut signals).await;

        detached_registration(&bare, &sibling);
        drop(repository);
        for answer in [first.await.unwrap(), second_command.await.unwrap()] {
            assert_eq!(answer, serde_json::json!({"done": true}));
        }
        assert!(sibling.join(".git").is_file());
        assert!(!checkout.exists() && !registration.exists());
        assert!(!second_checkout.exists() && !second_registration.exists());
        engine.stop_all_agents().await;
    }

    #[tokio::test(start_paused = true)]
    async fn removal_leaves_the_checkout_in_place_behind_a_same_repository_operation() {
        let (dir, engine) = fixture();
        let roots = engine.cleanup_roots.as_ref().unwrap();
        let repos = dir.path().join("repos");
        let agent = AgentId::new("123");
        let checkout = repos.join("worktrees/one/123");
        let linked = repos.join("agents/123/scratch/linked");
        let registration = staged_registration(&repos.join("one.git"), &checkout, "feature");
        let linked_registration = staged_registration(&repos.join("two.git"), &linked, "linked");
        let first = roots.repo_locks.acquire_normalized("one").await;
        let _held = roots.repo_locks.acquire_normalized("two").await;
        // Keep virtual time under test control even when all file workers are busy.
        let clock_gate = Arc::new(DelayGate::default());
        let _release = ReleaseGateOnDrop(clock_gate.clone());
        let clock = tokio::task::spawn_blocking({
            let gate = clock_gate.clone();
            move || gate.wait()
        });
        clock_gate.wait_for_entries(1).await;
        let mut waits = repository_waits();
        let mut command = checkout_removal(&engine, &agent);
        assert_eq!(
            wait_for_repository(&mut waits, &mut command).await,
            (agent.clone(), "one".into())
        );
        let started = Instant::now();
        tokio::time::advance(REPOSITORY_LOCK_WAIT_LIMIT / 2).await;
        drop(first);
        assert_eq!(
            wait_for_repository(&mut waits, &mut command).await,
            (agent.clone(), "two".into())
        );
        // A later contested repository shares the first one's wait budget.
        tokio::time::advance(REPOSITORY_LOCK_WAIT_LIMIT / 2 - Duration::from_secs(1)).await;
        assert!(!command.is_finished());
        tokio::time::advance(Duration::from_secs(1)).await;
        clock_gate.release();
        clock.await.unwrap();
        assert_eq!(
            command.await.unwrap(),
            serde_json::json!({"done": false, "retrySoon": true})
        );
        let elapsed = started.elapsed();
        assert!(elapsed >= REPOSITORY_LOCK_WAIT_LIMIT, "{elapsed:?}");
        assert!(
            elapsed <= REPOSITORY_LOCK_WAIT_LIMIT + Duration::from_millis(1),
            "{elapsed:?}"
        );
        assert!(!checkout.exists() && !linked.exists());
        assert!(!registration.exists() && linked_registration.exists());
    }

    #[tokio::test]
    async fn queued_move_cannot_own_the_repo_lock_and_caller_cancellation_does_not_free_trash() {
        let (dir, engine) = fixture();
        let roots = engine.cleanup_roots.as_ref().unwrap();
        let checkout = dir.path().join("repos/worktrees/one/123");
        staged_registration(&dir.path().join("repos/one.git"), &checkout, "test");
        let agent = AgentId::new("123");
        let lock = roots.repo_locks.try_lock_normalized("one").await;

        let held = lock.lock().await;
        let mut waits = repository_waits();
        let mut caller = checkout_removal(&engine, &agent);
        assert_eq!(
            wait_for_repository(&mut waits, &mut caller).await,
            (agent.clone(), "one".into())
        );

        let gate = Arc::new(DelayGate::default());
        let _release = ReleaseGateOnDrop(gate.clone());
        let files = file_executor();
        let workers: Vec<_> = (0..2)
            .map(|_| {
                let gate = gate.clone();
                tokio::spawn(files.run(move || gate.wait()))
            })
            .collect();
        gate.wait_for_entries(2).await;
        drop(held);
        let held = tokio::time::timeout(Duration::from_secs(5), lock.lock())
            .await
            .expect("a queued file move must not hold Git's lock");
        caller.abort();
        assert!(caller.await.unwrap_err().is_cancelled());
        let trash = roots.runtime_private.path().join(".trash");
        let active = fs::read_dir(trash).unwrap().next().unwrap().unwrap().path();
        engine
            .start_agent_trash(|_| async { BTreeSet::new() })
            .unwrap()
            .finish()
            .await;
        assert!(active.exists());
        assert!(checkout.exists());

        drop(held);
        gate.release();
        for worker in workers {
            worker.await.unwrap().unwrap();
        }
        while engine.session_uses.read(&agent).is_none() {
            tokio::task::yield_now().await;
        }
        assert!(!checkout.exists());
    }

    #[tokio::test]
    async fn missing_gitdir_does_not_authorize_removing_a_neighbors_registration() {
        let (dir, engine) = fixture();
        let bare = dir.path().join("repos/one.git");
        let neighbor = dir.path().join("repos/agents/124/scratch/deps/123");
        let registration = staged_registration(&bare, &neighbor, "neighbor");
        fs::remove_file(registration.join("gitdir")).unwrap();

        let answer = engine
            .remove_agent_data(AgentId::new("123"), Scope::Agent)
            .await;
        assert_eq!(answer["done"], true, "{answer}");
        assert!(registration.exists());
        git(
            &neighbor,
            &[OsStr::new("status"), OsStr::new("--porcelain")],
        );
    }

    #[tokio::test]
    async fn empty_registration_allows_removal_and_git_can_reattach_the_branch() {
        let (dir, engine) = fixture();
        let bare = dir.path().join("repos/one.git");
        let checkout = dir.path().join("repos/worktrees/one/123");
        let registration = staged_registration(&bare, &checkout, "feature");
        fs::rename(&checkout, dir.path().join("parked")).unwrap();
        fs::write(registration.join("gitdir"), b"").unwrap();

        let answer = engine
            .remove_agent_data(AgentId::new("123"), Scope::Agent)
            .await;
        assert_eq!(answer["done"], true, "{answer}");
        assert!(registration.is_dir());
        git(
            &bare,
            &[
                OsStr::new("worktree"),
                OsStr::new("add"),
                checkout.as_os_str(),
                OsStr::new("feature"),
            ],
        );
        assert!(checkout.join(".git").exists());
    }

    #[tokio::test]
    async fn damaged_registrations_cannot_block_a_valid_removal_or_be_removed_by_guessing() {
        let (dir, engine) = fixture();
        let bare = dir.path().join("repos/one.git");
        let checkout = dir.path().join("repos/worktrees/one/123");
        let registration = staged_registration(&bare, &checkout, "feature");
        let damaged = [
            vec![b'x'; 4097],
            b"n\0ul/.git".to_vec(),
            b"embedded\nline/.git".to_vec(),
            b"path/without/git-suffix".to_vec(),
        ];
        for (index, link) in damaged.iter().enumerate() {
            let orphan = bare.join("worktrees").join(format!("damaged-{index}"));
            fs::create_dir(&orphan).unwrap();
            fs::write(orphan.join("gitdir"), link).unwrap();
        }

        let answer = engine
            .remove_agent_data(AgentId::new("123"), Scope::Agent)
            .await;
        assert_eq!(answer["done"], true, "{answer}");
        assert!(!registration.exists());
        for (index, link) in damaged.iter().enumerate() {
            assert_eq!(
                fs::read(
                    bare.join("worktrees")
                        .join(format!("damaged-{index}/gitdir"))
                )
                .unwrap(),
                *link
            );
        }
    }

    #[tokio::test]
    async fn unreadable_registration_does_not_hand_off_the_list_and_retry_finds_it_without_checkout(
    ) {
        let (dir, engine) = fixture();
        let checkout = dir.path().join("repos/worktrees/one/123");
        let registration =
            staged_registration(&dir.path().join("repos/one.git"), &checkout, "test");
        let backlink = registration.join("gitdir");
        let agent = AgentId::new("123");
        let lists = engine.session_lists().unwrap();
        lists
            .started(&agent, Provider::Opencode, "session", None, false, None)
            .unwrap();

        let good = fs::read(&backlink).unwrap();
        fs::remove_file(&backlink).unwrap();
        fs::create_dir(&backlink).unwrap();
        let answer = engine.remove_agent_data(agent.clone(), Scope::Agent).await;
        assert_eq!(answer["done"], false, "{answer}");
        assert!(registration.exists() && !checkout.exists());
        assert!(lists
            .check_source(&agent, Provider::Opencode, "session")
            .is_ok());

        fs::remove_dir(&backlink).unwrap();
        fs::write(backlink, good).unwrap();
        let answer = engine.remove_agent_data(agent.clone(), Scope::Agent).await;
        assert_eq!(answer["done"], true, "{answer}");
        assert!(!registration.exists());
        assert!(lists
            .check_source(&agent, Provider::Opencode, "session")
            .is_err());
    }

    #[tokio::test]
    async fn restart_repeats_a_full_removal_across_each_disk_cut() {
        for cut in 0..=6 {
            let (dir, engine) = fixture();
            let repos = dir.path().join("repos");
            let roots = engine.cleanup_roots.clone().unwrap();
            let checkout = repos.join("worktrees/one/123");
            let registration = staged_registration(&repos.join("one.git"), &checkout, "test");
            let agent = AgentId::new("123");
            let lists = engine.session_lists().unwrap();
            lists
                .started(&agent, Provider::Opencode, "session", None, false, None)
                .unwrap();
            for path in ["runtime/123", "agents/123/scratch", "agents/124/scratch"] {
                fs::create_dir_all(repos.join(path)).unwrap();
            }
            if cut >= 1 {
                let batch = Uuid::new_v4();
                let target = roots
                    .runtime_private
                    .child(&Path::new(".trash").join(batch.to_string()), true)
                    .unwrap();
                if cut >= 2 {
                    // Simulate an interrupted move before the source and target fsyncs.
                    fs::rename(&checkout, target.path().join("checkout-one")).unwrap();
                }
                if cut >= 3 {
                    fs::rename(repos.join("agents/123"), target.path().join("agent")).unwrap();
                    fs::rename(repos.join("runtime/123"), target.path().join("runtime")).unwrap();
                }
                if cut >= 4 {
                    fs::rename(&registration, target.path().join("registration")).unwrap();
                }
                if cut >= 5 {
                    engine
                        .retire_removed_workspace(&agent, true, deadline())
                        .await
                        .unwrap();
                }
                if cut >= 6 {
                    lists.hand_off(&agent, batch).unwrap();
                }
            }
            drop(engine);
            let restarted = RuntimeEngine::new().with_repos_dir(Some(repos.clone()));
            let response = restarted.remove_agent_data(agent, Scope::Agent).await;
            assert_eq!(response["done"], true, "cut {cut}: {response}");
            assert!(!checkout.exists() && !registration.exists());
            assert!(!repos.join("runtime/123").exists());
            assert!(!repos.join("agents/123").exists());
            assert!(repos.join("agents/124/scratch").exists());
            let mut ids = Vec::new();
            for entry in fs::read_dir(repos.join("runtime/.trash")).unwrap() {
                let id = Uuid::parse_str(entry.unwrap().file_name().to_str().unwrap()).unwrap();
                ids.extend(
                    restarted
                        .session_lists()
                        .unwrap()
                        .pending(id)
                        .unwrap()
                        .into_iter()
                        .map(|entry| entry.key.id),
                );
            }
            assert_eq!(ids, ["session"]);
        }
    }

    #[tokio::test]
    async fn checkout_keeps_current_and_second_run_gets_a_different_trash_batch() {
        let (dir, engine) = fixture();
        let repos = dir.path().join("repos");
        let agent = AgentId::new("123");
        let data = repos.join("agents/123");
        let lists = engine.session_lists().unwrap();
        lists
            .started(&agent, Provider::Opencode, "kept", None, false, None)
            .unwrap();
        for (marker, scope) in [("first", Scope::Checkout), ("second", Scope::Agent)] {
            fs::create_dir(&data).unwrap();
            fs::write(data.join(marker), b"payload").unwrap();
            let answer = engine.remove_agent_data(agent.clone(), scope).await;
            assert_eq!(answer["done"], true, "{answer}");
            if scope == Scope::Checkout {
                assert_eq!(answer["session"]["id"], "kept");
            }
        }
        let trash = repos.join("runtime/.trash");
        let batches: Vec<_> = fs::read_dir(trash)
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .collect();
        assert_eq!(batches.len(), 2);
        for marker in ["first", "second"] {
            assert!(batches
                .iter()
                .any(|entry| entry.join("agent").join(marker).exists()));
        }
        assert!(batches
            .iter()
            .any(|entry| entry.join("conversations.json").exists()));
    }

    #[tokio::test]
    async fn rename_failure_cannot_ack_or_hand_off_and_does_not_delete_the_source() {
        let (dir, engine) = fixture();
        let roots = engine.cleanup_roots.clone().unwrap();
        let target = roots
            .runtime_private
            .child(Path::new(".trash/test-batch"), true)
            .unwrap();
        fs::create_dir(target.path().join("agent")).unwrap();
        let agent = AgentId::new("123");
        let source = dir.path().join("repos/agents/123");
        fs::create_dir(&source).unwrap();
        fs::write(source.join("keep"), b"keep").unwrap();
        assert!(rename(
            &roots.agents,
            OsStr::new("123"),
            &target,
            OsStr::new("agent")
        )
        .is_err());
        assert_eq!(fs::read(source.join("keep")).unwrap(), b"keep");
        assert!(!target.path().join("conversations.json").exists());

        // Block the trash root itself, so the real command cannot start moving.
        let trash = roots
            .runtime_private
            .path()
            .join(agent_trash::RUNTIME_TRASH);
        fs::rename(&trash, trash.with_extension("blocked")).unwrap();
        fs::write(&trash, b"not a directory").unwrap();
        let answer = engine.remove_agent_data(agent, Scope::Agent).await;
        assert_eq!(answer["done"], false, "{answer}");
        assert!(source.join("keep").exists());
    }
    #[tokio::test]
    async fn failed_list_sync_and_new_discovery_replay_into_two_batches() {
        let (dir, engine) = fixture();
        let repos = dir.path().join("repos");
        let lists = engine.session_lists().unwrap();
        let agent = AgentId::new("123");
        lists
            .started(&agent, Provider::Opencode, "old", None, false, None)
            .unwrap();
        lists
            .fail_handoff_sync
            .store(true, std::sync::atomic::Ordering::Relaxed);

        let first = engine.remove_agent_data(agent.clone(), Scope::Agent).await;
        assert_eq!(first["done"], false, "{first}");
        lists.add_found(
            &repos,
            [(
                Provider::Opencode,
                "found".into(),
                repos.join("agents/123/scratch"),
            )],
        );
        let second = engine.remove_agent_data(agent, Scope::Agent).await;
        assert_eq!(second["done"], true, "{second}");

        let batches: BTreeSet<_> = fs::read_dir(repos.join("runtime/.trash"))
            .unwrap()
            .map(|entry| {
                let id = Uuid::parse_str(entry.unwrap().file_name().to_str().unwrap()).unwrap();
                let pending = lists.pending(id).unwrap();
                assert_eq!(pending.len(), 1);
                pending.into_iter().next().unwrap().key.id
            })
            .collect();
        assert_eq!(batches, BTreeSet::from(["old".into(), "found".into()]));
    }

    #[test]
    fn snapshot_key_matches_opencode_1_19_6() {
        assert_eq!(
            snapshot_key(Path::new(
                "/tmp/unc-opencode-snapshot-example/worktrees/example/42"
            )),
            "d29b27546446bc47405762271ea8111235ad2f4b",
        );
    }

    #[tokio::test]
    async fn moves_snapshot_created_by_installed_opencode() {
        use axum::{http::header::CONTENT_TYPE, routing::post, Router};

        let (dir, engine) = fixture();
        let roots = engine.cleanup_roots.clone().unwrap();
        let checkout = roots.worktrees.path().join("one/123");
        staged_registration(&roots.repos.path().join("one.git"), &checkout, "test");
        let local = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}/v1", local.local_addr().unwrap());
        let reply = concat!(
            "data: {\"id\":\"id\",\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":\"Done\"},\"finish_reason\":null}]}\n\n",
            "data: {\"id\":\"id\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n",
            "data: [DONE]\n\n"
        );
        let server = tokio::spawn(async move {
            axum::serve(
                local,
                Router::new().route(
                    "/v1/chat/completions",
                    post(move || async move { ([(CONTENT_TYPE, "text/event-stream")], reply) }),
                ),
            )
            .await
            .unwrap();
        });
        let config = serde_json::json!({
            "model": "probe/test", "snapshot": true,
            "provider": { "probe": {
                "npm": "@ai-sdk/openai-compatible", "name": "Probe",
                "options": { "baseURL": base, "apiKey": "test-key" },
                "models": { "test": { "name": "Test", "limit": { "context": 100000, "output": 1000 } } }
            }}
        });
        let mut cli = tokio::process::Command::new("opencode");
        cli.env_clear()
            .env("PATH", std::env::var_os("PATH").unwrap())
            .env("OPENCODE_CONFIG_CONTENT", config.to_string())
            .env("OPENCODE_DISABLE_MODELS_FETCH", "true")
            .env("OPENCODE_DISABLE_AUTOUPDATE", "true")
            .current_dir(&checkout)
            .args(["run", "--format", "json", "Answer with Done"])
            .kill_on_drop(true);
        for (key, name) in [
            ("HOME", "home"),
            ("XDG_DATA_HOME", "data"),
            ("XDG_CONFIG_HOME", "config"),
            ("XDG_CACHE_HOME", "cache"),
            ("XDG_STATE_HOME", "state"),
        ] {
            let path = dir.path().join(name);
            fs::create_dir(&path).unwrap();
            cli.env(key, path);
        }
        let result = tokio::time::timeout(Duration::from_secs(30), cli.output())
            .await
            .unwrap();
        server.abort();
        let output = match result {
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                eprintln!("Skipping: OpenCode CLI is not installed");
                return;
            }
            result => result.unwrap(),
        };
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let opencode = PinnedRoot::admit(&dir.path().join("data/opencode"), false).unwrap();
        let project = fs::read_dir(opencode.path().join("snapshot"))
            .unwrap()
            .next()
            .unwrap()
            .unwrap()
            .path();
        let actual = fs::read_dir(&project)
            .unwrap()
            .next()
            .unwrap()
            .unwrap()
            .path();
        let neighbor = project.join("another-checkout");
        fs::create_dir(&neighbor).unwrap();
        let reservation = engine.trash_wake.reserve();
        let trash = roots
            .runtime_private
            .child(Path::new(".trash"), true)
            .unwrap();
        let target = trash
            .child(Path::new(&reservation.id.to_string()), true)
            .unwrap();
        let dest = opencode
            .path()
            .join(".unc-trash")
            .join(reservation.id.to_string());
        let agent = AgentId::new("123");
        let mut disk = MoveDisk {
            roots,
            opencode: Some(opencode.clone()),
            reservation,
            trash,
            target,
            agent,
        };
        disk.move_snapshots(&opencode, &checkout, deadline())
            .unwrap();
        assert!(!actual.exists());
        assert!(
            checkout.exists(),
            "crash cut between snapshot and checkout moves"
        );
        assert!(neighbor.exists());
        assert_eq!(fs::read_dir(&dest).unwrap().count(), 1);

        disk.reservation = engine.trash_wake.reserve();
        disk.target = disk
            .trash
            .child(Path::new(&disk.reservation.id.to_string()), true)
            .unwrap();
        disk.move_checkout(Path::new("one/123"), deadline())
            .unwrap();
        disk.unregister("one", deadline()).unwrap();
        disk.sync_moves(deadline()).unwrap();
        assert!(!checkout.exists());
        assert!(!actual.exists());
        assert!(neighbor.exists());
        assert_eq!(fs::read_dir(dest).unwrap().count(), 1);
    }
}
