//! opencode's credential store: where it lives, how unc locks it, and the
//! read-modify-write transactions unc performs on it.
//!
//! The store is a flat JSON map, `{ providerID: {"type": "api"|"oauth"|
//! "wellknown", …} }`, at `$XDG_DATA_HOME/opencode/auth.json` (mode 0600).
//! `opencode auth login` writes exactly this file and nothing else, so unc
//! writing it directly is the same operation the CLI performs.
//!
//! Every write here is a whole-file rename, which is the reason for the
//! commit lock. opencode's own OAuth refresh rewrites the entire map without
//! any lock of its own, and the refreshed token pair ROTATES: writing a
//! snapshot taken before someone else's refresh reverts a token whose
//! predecessor the provider has already invalidated, which costs a re-login
//! rather than a retry. So a mutation takes the commit lock, decides whether
//! any other writer could be in play, and only then renames.
//!
//! Two locks live beside the store, both `flock`:
//!
//! - `auth.json.lock`, the commit lock, held across one transaction: read the
//!   writer registry, scan, merge, rename. Short and free of network I/O, so
//!   an agent spawn registering through it never waits on anything slow.
//! - `auth.json.login.lock`, held for an OAuth session's whole lifetime, so
//!   one login runs at a time and a credential write cannot land in the
//!   middle of a session whose final merge would reverse it.
//!
//! `flock` is advisory: it binds processes that ask for it. That covers every
//! unc runtime sharing the filesystem, across PID namespaces, and it cannot
//! bind an opencode process a human started by hand. That writer is what the
//! registry and the `/proc` scan in `opencode_auth_registry` address.

use crate::kbs::SecretMap;
use std::collections::HashMap;
use std::fs::{File, OpenOptions};
use std::io;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};

use fs2::FileExt;
use serde_json::{Map, Value};

/// Directory opencode keeps its data in, below the XDG data dir.
const DATA_SUBDIR: &str = "opencode";
/// The credential file itself.
pub const AUTH_FILE_NAME: &str = "auth.json";
/// Serializes one credential transaction. See the module docs.
pub const COMMIT_LOCK_NAME: &str = "auth.json.lock";
/// Held for an OAuth session's lifetime.
pub const LOGIN_LOCK_NAME: &str = "auth.json.login.lock";
/// Directory of per-writer records. One file per opencode process unc
/// launched against this store.
pub const WRITERS_DIR_NAME: &str = "auth.json.unc-writers.d";

/// Env var that replaces the whole store on read. A hard stop for every
/// mutation: opencode would keep answering from the blob while unc wrote a
/// file nobody reads.
pub const AUTH_CONTENT_VAR: &str = "OPENCODE_AUTH_CONTENT";

/// The auth environment includes the container's provider credentials and the
/// runtime-owned data home, plus non-store settings from the runtime editor.
pub fn effective_env(overlay: &SecretMap) -> SecretMap {
    let mut env: SecretMap = crate::agent_env::agent_base_env(&[])
        .into_iter()
        .filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?.into())))
        .collect();
    for (key, value) in overlay {
        env.insert(key.clone(), value.clone());
    }
    if let Some(homes) = crate::agent_env::configured_provider_homes() {
        env.retain(|key, _| !crate::agent_env::is_provider_store_var(key));
        env.insert("HOME".into(), homes.home.display().to_string().into());
        env.extend(homes.opencode_env().map(|(key, value)| (key, value.into())));
    }
    env
}

/// Resolve `auth.json` from an effective environment.
///
/// `XDG_DATA_HOME` wins; otherwise `$HOME/.local/share`, which is what
/// opencode's `Global.Path.data` computes. A relative `XDG_DATA_HOME` is
/// ignored the way the XDG spec requires, and with neither variable usable
/// there is no store to talk about.
pub fn auth_file<V: AsRef<str>>(env: &HashMap<String, V>) -> Result<PathBuf, StoreError> {
    let data_home = env
        .get("XDG_DATA_HOME")
        .map(|v| PathBuf::from(v.as_ref()))
        .filter(|p| p.is_absolute())
        .or_else(|| {
            env.get("HOME")
                .map(|v| PathBuf::from(v.as_ref()))
                .filter(|p| p.is_absolute())
                .map(|home| home.join(".local").join("share"))
        })
        .ok_or(StoreError::NoDataHome)?;
    Ok(data_home.join(DATA_SUBDIR).join(AUTH_FILE_NAME))
}

/// `OPENCODE_AUTH_CONTENT` as opencode reads it: the providers it supplies,
/// or `Err` when it is set but will not parse.
pub fn auth_content_providers(env: &SecretMap) -> Option<Result<Vec<String>, String>> {
    let raw = env.get(AUTH_CONTENT_VAR)?;
    match serde_json::from_str::<Value>(raw) {
        Ok(Value::Object(map)) => Some(Ok(map.keys().cloned().collect())),
        Ok(_) => Some(Err("not a JSON object".to_string())),
        // The parse error can quote the blob, which is entirely secrets.
        Err(_) => Some(Err("not valid JSON".to_string())),
    }
}

#[derive(Debug, thiserror::Error)]
pub enum StoreError {
    #[error("neither XDG_DATA_HOME nor HOME names an absolute path, so opencode's credential store cannot be located")]
    NoDataHome,
    #[error("{0} is not a JSON object")]
    NotAnObject(String),
    #[error("credential store {path}: {source}")]
    Io {
        path: PathBuf,
        #[source]
        source: io::Error,
    },
}

impl StoreError {
    fn io(path: &Path, source: io::Error) -> Self {
        Self::Io {
            path: path.to_path_buf(),
            source,
        }
    }
}

/// The parsed credential map. Entries other than unc's own are carried
/// through every write untouched.
pub type AuthStore = Map<String, Value>;

/// Read the store. A missing file is an empty store, which is what a host
/// that has never logged in anywhere has.
pub fn read_store(path: &Path) -> Result<AuthStore, StoreError> {
    let text = match std::fs::read_to_string(path) {
        Ok(text) => text,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(AuthStore::new()),
        Err(e) => return Err(StoreError::io(path, e)),
    };
    if text.trim().is_empty() {
        return Ok(AuthStore::new());
    }
    match serde_json::from_str::<Value>(&text) {
        Ok(Value::Object(map)) => Ok(map),
        Ok(_) => Err(StoreError::NotAnObject(path.display().to_string())),
        // The message would quote the file, which is all secrets.
        Err(_) => Err(StoreError::NotAnObject(path.display().to_string())),
    }
}

/// Write the store: a 0600 temp file in the same directory, then a rename.
///
/// The temp file is created with `mode(0o600)` rather than chmod'ed
/// afterwards, so the credentials are never briefly world-readable, and the
/// rename is atomic within the directory, so a concurrent reader sees either
/// the old map or the new one.
pub fn write_store(path: &Path, store: &AuthStore) -> Result<(), StoreError> {
    let parent = path.parent().ok_or_else(|| {
        StoreError::io(
            path,
            io::Error::new(io::ErrorKind::InvalidInput, "no parent directory"),
        )
    })?;
    std::fs::create_dir_all(parent).map_err(|e| StoreError::io(parent, e))?;
    let bytes = serde_json::to_vec_pretty(&Value::Object(store.clone()))
        .map_err(|e| StoreError::io(path, io::Error::other(e)))?;

    let tmp = parent.join(format!(".auth.json.unc-{}.tmp", uuid::Uuid::new_v4()));
    let result = (|| -> io::Result<()> {
        {
            use std::io::Write as _;
            let mut file = OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&tmp)?;
            file.write_all(&bytes)?;
            // The rename below publishes the file; an unflushed tail would
            // publish a truncated credential map.
            file.sync_all()?;
        }
        std::fs::rename(&tmp, path)
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    result.map_err(|e| StoreError::io(path, e))
}

/// An exclusive `flock` on one of the two lock files beside the store.
///
/// Released by the kernel when the holder exits, so a runtime killed
/// mid-transaction leaves nothing to break and no lease to expire.
#[derive(Debug)]
pub struct StoreLock {
    file: File,
    #[allow(dead_code, reason = "included in the derived Debug representation")]
    path: PathBuf,
}

impl StoreLock {
    /// Block until the lock is ours. Call from `spawn_blocking`: this parks
    /// the thread in `flock(2)`.
    pub fn acquire(auth_path: &Path, name: &str) -> Result<Self, StoreError> {
        let (file, path) = Self::open(auth_path, name)?;
        #[cfg(test)]
        if let Some(hook) = test_hooks::get(auth_path) {
            match FileExt::try_lock_exclusive(&file) {
                Ok(()) => return Ok(Self { file, path }),
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                    let _ = hook.contended.send(());
                }
                Err(error) => return Err(StoreError::io(&path, error)),
            }
        }
        FileExt::lock_exclusive(&file).map_err(|e| StoreError::io(&path, e))?;
        Ok(Self { file, path })
    }

    /// Take the lock if it is free, `Ok(None)` if someone holds it. The login
    /// lock is always taken this way — a caller that waited on a login would
    /// wait for a human at a browser.
    pub fn try_acquire(auth_path: &Path, name: &str) -> Result<Option<Self>, StoreError> {
        let (file, path) = Self::open(auth_path, name)?;
        match FileExt::try_lock_exclusive(&file) {
            Ok(()) => Ok(Some(Self { file, path })),
            Err(e) if e.kind() == io::ErrorKind::WouldBlock => Ok(None),
            Err(e) => Err(StoreError::io(&path, e)),
        }
    }

    fn open(auth_path: &Path, name: &str) -> Result<(File, PathBuf), StoreError> {
        let parent = auth_path.parent().ok_or_else(|| {
            StoreError::io(
                auth_path,
                io::Error::new(io::ErrorKind::InvalidInput, "no parent directory"),
            )
        })?;
        std::fs::create_dir_all(parent).map_err(|e| StoreError::io(parent, e))?;
        let path = parent.join(name);
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .mode(0o600)
            .open(&path)
            .map_err(|e| StoreError::io(&path, e))?;
        // A lock file created by an earlier umask could be group-readable. It
        // holds no content, but a mode mismatch beside a 0600 store invites
        // the wrong conclusion in an audit.
        let _ = file.set_permissions(std::fs::Permissions::from_mode(0o600));
        Ok((file, path))
    }
}

impl Drop for StoreLock {
    fn drop(&mut self) {
        let _ = FileExt::unlock(&self.file);
    }
}

/// Directory holding one record per opencode process unc launched against
/// this store.
pub fn writers_dir(auth_path: &Path) -> Result<PathBuf, StoreError> {
    let parent = auth_path.parent().ok_or_else(|| {
        StoreError::io(
            auth_path,
            io::Error::new(io::ErrorKind::InvalidInput, "no parent directory"),
        )
    })?;
    Ok(parent.join(WRITERS_DIR_NAME))
}

/// Whether the store holds an OAuth credential for anyone.
///
/// This is the whole reason a mutation can be blocked. With no `type:"oauth"`
/// entry no opencode process ever writes this file: api keys are never
/// rewritten, and the refresh that does write lives in the model-call `fetch`
/// wrapper, which the auth routes never enter. So the api-key-only case, the
/// ordinary one, costs nothing.
pub fn oauth_providers(store: &AuthStore) -> Vec<String> {
    store
        .iter()
        .filter(|(_, v)| v.get("type").and_then(Value::as_str) == Some("oauth"))
        .map(|(k, _)| k.clone())
        .collect()
}

/// The credential type stored for a provider, if any.
pub fn entry_type(store: &AuthStore, provider: &str) -> Option<String> {
    store
        .get(provider)?
        .get("type")?
        .as_str()
        .map(str::to_string)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn env_of(pairs: &[(&str, &str)]) -> SecretMap {
        pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string().into()))
            .collect()
    }

    #[test]
    fn auth_file_prefers_xdg_then_home() {
        let env = env_of(&[("XDG_DATA_HOME", "/data"), ("HOME", "/home/u")]);
        assert_eq!(
            auth_file(&env).unwrap(),
            PathBuf::from("/data/opencode/auth.json")
        );

        let env = env_of(&[("HOME", "/home/u")]);
        assert_eq!(
            auth_file(&env).unwrap(),
            PathBuf::from("/home/u/.local/share/opencode/auth.json")
        );

        // A relative XDG_DATA_HOME is invalid per the spec, and resolving it
        // against the runtime's cwd would write a store no agent reads.
        let env = env_of(&[("XDG_DATA_HOME", "rel/ative"), ("HOME", "/home/u")]);
        assert_eq!(
            auth_file(&env).unwrap(),
            PathBuf::from("/home/u/.local/share/opencode/auth.json")
        );

        assert!(matches!(
            auth_file(&env_of(&[])),
            Err(StoreError::NoDataHome)
        ));
    }

    #[test]
    fn missing_store_reads_as_empty() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("opencode").join("auth.json");
        assert!(read_store(&path).unwrap().is_empty());
    }

    #[test]
    fn write_then_read_round_trips_at_0600() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("opencode").join("auth.json");
        let mut store = AuthStore::new();
        store.insert("zai-coding-plan".into(), json!({"type":"api","key":"k"}));
        write_store(&path, &store).unwrap();

        let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(
            mode, 0o600,
            "credentials must not be readable by anyone else"
        );
        assert_eq!(read_store(&path).unwrap(), store);
        // No temp file survives a successful write.
        let leftovers: Vec<_> = std::fs::read_dir(path.parent().unwrap())
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().to_string())
            .filter(|n| n != "auth.json")
            .collect();
        assert!(leftovers.is_empty(), "stray files: {leftovers:?}");
    }

    #[test]
    fn a_garbled_store_is_an_error_that_quotes_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("auth.json");
        std::fs::write(&path, "{\"anthropic\": {\"key\": \"sk-secret-tail\"").unwrap();
        let message = read_store(&path).unwrap_err().to_string();
        assert!(!message.contains("sk-secret-tail"), "leaked: {message}");
    }

    #[test]
    fn the_commit_lock_excludes_a_second_holder_and_releases_on_drop() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("auth.json");
        let held = StoreLock::acquire(&path, COMMIT_LOCK_NAME).unwrap();
        assert!(StoreLock::try_acquire(&path, COMMIT_LOCK_NAME)
            .unwrap()
            .is_none());
        drop(held);
        assert!(StoreLock::try_acquire(&path, COMMIT_LOCK_NAME)
            .unwrap()
            .is_some());
    }

    /// The lock is the kernel's, so a holder that dies releases it. There is
    /// no lease, no timeout and no stale-lock recovery anywhere in this
    /// module, and that is only correct if this holds.
    #[test]
    fn a_killed_holder_releases_the_lock_with_no_recovery_logic() {
        use std::os::unix::process::CommandExt as _;

        let dir = tempfile::tempdir().unwrap();
        let auth = dir.path().join("opencode/auth.json");
        write_store(&auth, &AuthStore::new()).unwrap();
        let lock = dir.path().join("opencode").join(COMMIT_LOCK_NAME);

        // Its own session, because `flock` holds the descriptor and passes it
        // to the command it runs: killing one and not the other would leave
        // the lock held by the survivor.
        let mut cmd = std::process::Command::new("flock");
        cmd.arg(&lock).arg("-c").arg("sleep 30");
        unsafe {
            cmd.pre_exec(|| {
                nix::unistd::setsid()
                    .map(|_| ())
                    .map_err(std::io::Error::other)
            });
        }
        let mut holder = cmd.spawn().expect("spawn a lock holder");

        let mut held = false;
        for _ in 0..60 {
            if StoreLock::try_acquire(&auth, COMMIT_LOCK_NAME)
                .unwrap()
                .is_none()
            {
                held = true;
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        assert!(held, "the child never took the lock");

        let _ = nix::sys::signal::kill(
            nix::unistd::Pid::from_raw(-(holder.id() as i32)),
            nix::sys::signal::Signal::SIGKILL,
        );
        let _ = holder.wait();

        for _ in 0..60 {
            if let Some(lock) = StoreLock::try_acquire(&auth, COMMIT_LOCK_NAME).unwrap() {
                drop(lock);
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        panic!("the lock outlived the process that held it");
    }

    #[test]
    fn the_two_locks_are_independent() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("auth.json");
        let _commit = StoreLock::acquire(&path, COMMIT_LOCK_NAME).unwrap();
        assert!(
            StoreLock::try_acquire(&path, LOGIN_LOCK_NAME)
                .unwrap()
                .is_some(),
            "a login must not be blocked by an unrelated commit"
        );
    }

    #[test]
    fn oauth_providers_and_entry_type_read_the_map() {
        let store: AuthStore = serde_json::from_value(json!({
            "anthropic": {"type":"oauth","refresh":"r"},
            "zai-coding-plan": {"type":"api","key":"k"},
            "legacy": {"type":"wellknown","key":"k","token":"t"},
        }))
        .unwrap();
        assert_eq!(oauth_providers(&store), vec!["anthropic".to_string()]);
        assert_eq!(
            entry_type(&store, "zai-coding-plan").as_deref(),
            Some("api")
        );
        assert_eq!(entry_type(&store, "legacy").as_deref(), Some("wellknown"));
        assert_eq!(entry_type(&store, "absent"), None);
    }

    #[test]
    fn auth_content_is_reported_without_its_values() {
        let env = env_of(&[(
            AUTH_CONTENT_VAR,
            r#"{"anthropic":{"type":"api","key":"s"}}"#,
        )]);
        assert_eq!(
            auth_content_providers(&env).unwrap().unwrap(),
            vec!["anthropic".to_string()]
        );

        let env = env_of(&[(AUTH_CONTENT_VAR, "{oops sk-leak")]);
        let message = auth_content_providers(&env).unwrap().unwrap_err();
        assert!(!message.contains("sk-leak"), "leaked: {message}");

        assert!(auth_content_providers(&env_of(&[])).is_none());
    }

    #[test]
    fn effective_env_isolates_process_secrets_and_applies_overlay() {
        let key = "UNC_OPENCODE_AUTH_STORE_TEST";
        std::env::set_var(key, "from-process");
        let plain = effective_env(&HashMap::new());
        assert!(!plain.contains_key(key));
        if let Ok(path) = std::env::var("PATH") {
            assert_eq!(plain.get("PATH").map(|v| v.as_str()), Some(path.as_str()));
        }

        let env = effective_env(&env_of(&[(key, "from-overlay")]));
        assert_eq!(env.get(key).map(|v| v.as_str()), Some("from-overlay"));
        std::env::remove_var(key);
    }
}

#[cfg(test)]
pub(crate) mod test_hooks {
    use super::*;
    use std::sync::{Arc, Mutex, OnceLock};
    pub struct Hook {
        pub contended: tokio::sync::mpsc::UnboundedSender<()>,
        pub after_scan: Option<Arc<crate::blocking::DelayGate>>,
    }
    fn hooks() -> &'static Mutex<HashMap<PathBuf, Arc<Hook>>> {
        static HOOKS: OnceLock<Mutex<HashMap<PathBuf, Arc<Hook>>>> = OnceLock::new();
        HOOKS.get_or_init(Mutex::default)
    }
    pub fn get(auth: &Path) -> Option<Arc<Hook>> {
        hooks().lock().unwrap().get(auth).cloned()
    }
    pub struct Registration(PathBuf);
    impl Drop for Registration {
        fn drop(&mut self) {
            hooks().lock().unwrap().remove(&self.0);
        }
    }
    pub fn install(
        auth: &Path,
        after_scan: Option<Arc<crate::blocking::DelayGate>>,
    ) -> (Registration, tokio::sync::mpsc::UnboundedReceiver<()>) {
        let (contended, rx) = tokio::sync::mpsc::unbounded_channel();
        hooks().lock().unwrap().insert(
            auth.to_path_buf(),
            Arc::new(Hook {
                contended,
                after_scan,
            }),
        );
        (Registration(auth.to_path_buf()), rx)
    }
}
