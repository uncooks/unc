//! Claude's config files under the agent sandbox.
//!
//! Claude saves its global config with a temp file and a rename in the
//! config's own directory. On Linux agents cannot create files in HOME, so
//! every Claude the runtime launches there gets `CLAUDE_CONFIG_DIR` (see
//! [`child_config_dir`]) and keeps `.claude.json` inside that directory.
//!
//! [`prepare`] runs once at startup. It seeds a relocated config from
//! `~/.claude.json` and clears what earlier runs left behind: `projects`
//! entries for deleted worktrees, orphaned `.claude.json.tmp.<pid>.<hex>`
//! files, and the empty OAuth records Claude stored for runtime MCP proxies.
//! Every step is best effort and logs a warning when it fails.

#[cfg(test)]
use std::collections::HashMap;
use std::io::Write;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};

use serde_json::Value;

use super::claude_jsonl::{account_home, claude_config_dir};

const CONFIG_DIR_ENV: &str = "CLAUDE_CONFIG_DIR";
const CUSTOM_OAUTH_ENV: &str = "CLAUDE_CODE_CUSTOM_OAUTH_URL";

/// The `CLAUDE_CONFIG_DIR` a Claude child runs with.
///
/// On Linux the default is `$HOME/.claude`, because the sandbox closes HOME
/// to Claude's temp-file rename. macOS has no such sandbox and leaves the
/// variable unset: Claude keys its Keychain login on whether
/// `CLAUDE_CONFIG_DIR` is set, so even naming the default directory points
/// the child at a different, usually empty, credential.
pub fn child_config_dir(spawn_env: &crate::kbs::SecretMap) -> Option<String> {
    if let Some(homes) = crate::agent_env::configured_provider_homes() {
        return homes.claude_config_env();
    }
    spawn_env
        .get(CONFIG_DIR_ENV)
        .filter(|dir| !dir.is_empty())
        .map(|v| v.to_string())
        .or_else(|| {
            std::env::var(CONFIG_DIR_ENV)
                .ok()
                .filter(|dir| !dir.is_empty())
        })
        .or_else(default_child_config_dir)
}

#[cfg(target_os = "macos")]
fn default_child_config_dir() -> Option<String> {
    None
}

#[cfg(not(target_os = "macos"))]
fn default_child_config_dir() -> Option<String> {
    Some(claude_config_dir().display().to_string())
}

/// Seed the relocated config and clear leftovers. `repos_dir` bounds which
/// `projects` entries may be dropped.
pub fn prepare(repos_dir: &Path) {
    let env = |key: &str| std::env::var(key).ok();
    let Some(home) = crate::agent_env::configured_provider_homes()
        .map(|homes| homes.home.clone())
        .or_else(|| account_home(&env))
    else {
        tracing::warn!("no home directory; skipping Claude config preparation");
        return;
    };
    let config_dir = claude_config_dir();
    let name = config_file_name(env(CUSTOM_OAUTH_ENV).is_some_and(|v| !v.is_empty()));
    if child_config_dir(&Default::default()).is_some() {
        report(
            "seed Claude config",
            &config_dir,
            seed(&home, &config_dir, &name),
        );
    }

    let mut roots = vec![repos_dir.to_path_buf()];
    if let Ok(canonical) = std::fs::canonicalize(repos_dir) {
        if canonical != repos_dir {
            roots.push(canonical);
        }
    }
    let mut dirs = vec![home.clone()];
    if config_dir != home {
        dirs.push(config_dir.clone());
    }
    for dir in &dirs {
        let path = dir.join(&name);
        report(
            "prune Claude projects",
            &path,
            prune_projects(&path, &roots),
        );
        report("remove Claude temp files", dir, remove_dead_temp_files(dir));
    }
    let credentials = config_dir.join(".credentials.json");
    report(
        "prune Claude MCP OAuth records",
        &credentials,
        prune_proxy_oauth(&credentials),
    );
}

fn report(step: &str, path: &Path, result: std::io::Result<()>) {
    if let Err(error) = result {
        tracing::warn!(path = %path.display(), %error, "{step} failed");
    }
}

/// Claude's legacy global config name, `.claude.json`, or
/// `.claude-custom-oauth.json` under a custom OAuth URL.
fn config_file_name(custom_oauth: bool) -> String {
    if custom_oauth {
        ".claude-custom-oauth.json".to_string()
    } else {
        ".claude.json".to_string()
    }
}

/// Copy `<home>/<name>` into `config_dir` when the config dir has neither that
/// file nor a v5 `.config.json`.
fn seed(home: &Path, config_dir: &Path, name: &str) -> std::io::Result<()> {
    if config_dir == home {
        return Ok(());
    }
    let target = config_dir.join(name);
    if target.exists() || config_dir.join(".config.json").exists() {
        return Ok(());
    }
    let source = home.join(name);
    let bytes = match std::fs::read(&source) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error),
    };
    std::fs::create_dir_all(config_dir)?;
    let temp = temp_path(&target);
    write_private(&temp, &bytes, 0o600)?;
    // A Claude that wrote its own config meanwhile wins.
    match std::fs::hard_link(&temp, &target) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(error) => {
            let _ = std::fs::remove_file(&temp);
            return Err(error);
        }
    }
    std::fs::remove_file(&temp)
}

/// Drop `projects` entries under one of `roots` whose directory is gone.
fn prune_projects(path: &Path, roots: &[PathBuf]) -> std::io::Result<()> {
    edit_json(path, |config| {
        let Some(projects) = config.get_mut("projects").and_then(Value::as_object_mut) else {
            return false;
        };
        let before = projects.len();
        projects.retain(|key, _| {
            let project = Path::new(key);
            !(roots.iter().any(|root| project.starts_with(root)) && !project.exists())
        });
        projects.len() != before
    })
}

/// Remove `.claude*.json.tmp.<pid>.<hex>` files whose writer has exited.
fn remove_dead_temp_files(dir: &Path) -> std::io::Result<()> {
    let entries = match std::fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error),
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(pid) = name.to_str().and_then(claude_temp_pid) else {
            continue;
        };
        if process_alive(pid) {
            continue;
        }
        if let Err(error) = std::fs::remove_file(entry.path()) {
            tracing::warn!(path = %entry.path().display(), %error, "cannot remove Claude temp file");
        }
    }
    Ok(())
}

/// `kill(pid, 0)`: no such process means the writer exited; success or
/// EPERM means some process holds that pid.
pub(crate) fn process_alive(pid: u32) -> bool {
    let Ok(pid) = i32::try_from(pid) else {
        return false;
    };
    !matches!(
        nix::sys::signal::kill(nix::unistd::Pid::from_raw(pid), None),
        Err(nix::errno::Errno::ESRCH)
    )
}

/// The writer pid of a Claude config temp file name.
fn claude_temp_pid(name: &str) -> Option<u32> {
    let (base, rest) = name.split_once(".json.tmp.")?;
    if !base.starts_with(".claude") || base.contains('/') {
        return None;
    }
    let (pid, hex) = rest.split_once('.')?;
    if hex.is_empty() || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    if pid.is_empty() || !pid.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    pid.parse().ok()
}

/// Drop `mcpOAuth` records Claude stored for a runtime MCP proxy: a loopback
/// `serverUrl` on `/mcp` or `/api/mcp-proxy/...` with no access token.
fn prune_proxy_oauth(path: &Path) -> std::io::Result<()> {
    edit_json(path, |credentials| {
        let Some(records) = credentials
            .get_mut("mcpOAuth")
            .and_then(Value::as_object_mut)
        else {
            return false;
        };
        let before = records.len();
        records.retain(|_, record| !is_empty_proxy_record(record));
        records.len() != before
    })
}

fn is_empty_proxy_record(record: &Value) -> bool {
    let token_empty = match record.get("accessToken") {
        None | Some(Value::Null) => true,
        Some(Value::String(token)) => token.is_empty(),
        Some(_) => false,
    };
    let Some(server) = record
        .get("serverUrl")
        .and_then(Value::as_str)
        .and_then(|url| url::Url::parse(url).ok())
    else {
        return false;
    };
    let loopback = matches!(server.host_str(), Some("127.0.0.1" | "localhost"));
    let proxy_path = server.path() == "/mcp" || server.path().starts_with("/api/mcp-proxy/");
    token_empty && loopback && proxy_path
}

/// Rewrite the JSON file at `path` when `edit` reports a change. A symlinked
/// config is resolved first, so the link stays and its target is rewritten.
/// The new contents go to a temp file beside the target, and the rename
/// happens only when the target's inode, mtime and size still match what was
/// read.
fn edit_json(path: &Path, edit: impl FnOnce(&mut Value) -> bool) -> std::io::Result<()> {
    let path = match std::fs::canonicalize(path) {
        Ok(path) => path,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error),
    };
    let path = path.as_path();
    let before = match std::fs::metadata(path) {
        Ok(meta) => meta,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error),
    };
    let bytes = std::fs::read(path)?;
    let mut value: Value = serde_json::from_slice(&bytes)
        .map_err(|error| std::io::Error::new(std::io::ErrorKind::InvalidData, error))?;
    if !edit(&mut value) {
        return Ok(());
    }
    let mut text = serde_json::to_vec_pretty(&value).map_err(std::io::Error::other)?;
    text.push(b'\n');
    let temp = temp_path(path);
    write_private(&temp, &text, before.permissions().mode() & 0o777)?;
    let now = std::fs::metadata(path)?;
    let unchanged = now.ino() == before.ino()
        && now.dev() == before.dev()
        && now.mtime() == before.mtime()
        && now.mtime_nsec() == before.mtime_nsec()
        && now.len() == before.len();
    if !unchanged {
        tracing::warn!(path = %path.display(), "file changed while pruning; left as is");
        return std::fs::remove_file(&temp);
    }
    if let Err(error) = std::fs::rename(&temp, path) {
        let _ = std::fs::remove_file(&temp);
        return Err(error);
    }
    Ok(())
}

fn temp_path(path: &Path) -> PathBuf {
    let name = path
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();
    path.with_file_name(format!(
        "{name}.unc-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ))
}

fn write_private(path: &Path, bytes: &[u8], mode: u32) -> std::io::Result<()> {
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(mode)
        .open(path)?;
    let result = file.write_all(bytes).and_then(|()| file.sync_all());
    if result.is_err() {
        let _ = std::fs::remove_file(path);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn write_json(path: &Path, value: &Value) {
        std::fs::write(path, serde_json::to_vec(value).unwrap()).unwrap();
    }

    fn read_json(path: &Path) -> Value {
        serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap()
    }

    #[test]
    fn child_config_dir_prefers_the_spawn_env() {
        let env = HashMap::from([(CONFIG_DIR_ENV.to_string(), "/x/claude".into())]);
        assert_eq!(child_config_dir(&env).as_deref(), Some("/x/claude"));
        let empty = HashMap::from([(CONFIG_DIR_ENV.to_string(), Default::default())]);
        let expected = std::env::var(CONFIG_DIR_ENV)
            .ok()
            .filter(|dir| !dir.is_empty())
            .or_else(default_child_config_dir);
        assert_eq!(child_config_dir(&empty), expected);
    }

    #[test]
    fn seed_copies_the_home_config_once() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path();
        let config_dir = home.join(".claude");
        write_json(&home.join(".claude.json"), &json!({"theme": "dark"}));

        seed(home, &config_dir, ".claude.json").unwrap();
        let seeded = config_dir.join(".claude.json");
        assert_eq!(read_json(&seeded), json!({"theme": "dark"}));
        let mode = std::fs::metadata(&seeded).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);

        write_json(&seeded, &json!({"theme": "light"}));
        seed(home, &config_dir, ".claude.json").unwrap();
        assert_eq!(read_json(&seeded), json!({"theme": "light"}));
        assert_eq!(std::fs::read_dir(&config_dir).unwrap().count(), 1);
    }

    #[test]
    fn seed_skips_a_v5_config_and_a_missing_source() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path();
        let config_dir = home.join(".claude");
        seed(home, &config_dir, ".claude.json").unwrap();
        assert!(!config_dir.join(".claude.json").exists());

        std::fs::create_dir_all(&config_dir).unwrap();
        std::fs::write(config_dir.join(".config.json"), "{}").unwrap();
        write_json(&home.join(".claude.json"), &json!({}));
        seed(home, &config_dir, ".claude.json").unwrap();
        assert!(!config_dir.join(".claude.json").exists());
    }

    #[test]
    fn prune_projects_drops_only_missing_paths_under_the_repos_dir() {
        let temp = tempfile::tempdir().unwrap();
        let repos = temp.path().join("repos");
        let live = repos.join("worktrees/live");
        std::fs::create_dir_all(&live).unwrap();
        let gone = repos.join("worktrees/gone");
        let elsewhere = temp.path().join("elsewhere/gone");
        let path = temp.path().join(".claude.json");
        write_json(
            &path,
            &json!({
                "theme": "dark",
                "projects": {
                    live.display().to_string(): {"a": 1},
                    gone.display().to_string(): {"a": 2},
                    elsewhere.display().to_string(): {"a": 3},
                }
            }),
        );
        let mode_before = 0o640;
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(mode_before)).unwrap();

        prune_projects(&path, &[repos]).unwrap();
        let config = read_json(&path);
        let projects = config["projects"].as_object().unwrap();
        assert!(projects.contains_key(&live.display().to_string()));
        assert!(!projects.contains_key(&gone.display().to_string()));
        assert!(projects.contains_key(&elsewhere.display().to_string()));
        assert_eq!(config["theme"], "dark");
        let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, mode_before);
        assert_eq!(std::fs::read_dir(temp.path()).unwrap().count(), 2);
    }

    #[test]
    fn an_unchanged_config_is_not_rewritten() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join(".claude.json");
        std::fs::write(&path, r#"{"projects":{}}"#).unwrap();
        prune_projects(&path, &[temp.path().to_path_buf()]).unwrap();
        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            r#"{"projects":{}}"#
        );
    }

    #[test]
    fn a_config_that_changes_mid_edit_is_left_alone() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join(".claude.json");
        write_json(&path, &json!({"projects": {"/r/gone": {}}}));
        edit_json(&path, |value| {
            value["projects"] = json!({});
            std::fs::write(&path, r#"{"theme":"concurrent"}"#).unwrap();
            true
        })
        .unwrap();
        assert_eq!(read_json(&path), json!({"theme": "concurrent"}));
        assert_eq!(std::fs::read_dir(temp.path()).unwrap().count(), 1);
    }

    #[test]
    fn a_symlinked_config_keeps_its_link() {
        let temp = tempfile::tempdir().unwrap();
        let dotfiles = temp.path().join("dotfiles");
        std::fs::create_dir_all(&dotfiles).unwrap();
        let target = dotfiles.join("claude.json");
        write_json(&target, &json!({"projects": {"/r/gone": {}}}));
        let link = temp.path().join(".claude.json");
        std::os::unix::fs::symlink(&target, &link).unwrap();

        prune_projects(&link, &[PathBuf::from("/r")]).unwrap();
        assert!(std::fs::symlink_metadata(&link)
            .unwrap()
            .file_type()
            .is_symlink());
        assert_eq!(read_json(&target), json!({"projects": {}}));
        assert_eq!(std::fs::read_dir(&dotfiles).unwrap().count(), 1);
    }

    #[test]
    fn temp_file_names_parse_to_their_writer_pid() {
        assert_eq!(claude_temp_pid(".claude.json.tmp.1234.a1b2c3"), Some(1234));
        assert_eq!(
            claude_temp_pid(".claude-custom-oauth.json.tmp.7.ff"),
            Some(7)
        );
        for name in [
            ".claude.json",
            ".claude.json.tmp.12",
            ".claude.json.tmp.x1.ff",
            ".claude.json.tmp.12.zz",
            "other.json.tmp.12.ff",
        ] {
            assert_eq!(claude_temp_pid(name), None, "{name}");
        }
    }

    #[test]
    fn only_temp_files_of_dead_writers_are_removed() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path();
        let mut child = std::process::Command::new("true").spawn().unwrap();
        let dead = child.id();
        child.wait().unwrap();
        let alive = std::process::id();
        let dead_file = dir.join(format!(".claude.json.tmp.{dead}.abc123"));
        let alive_file = dir.join(format!(".claude.json.tmp.{alive}.abc123"));
        let config = dir.join(".claude.json");
        for path in [&dead_file, &alive_file, &config] {
            std::fs::write(path, "{}").unwrap();
        }
        remove_dead_temp_files(dir).unwrap();
        assert!(!dead_file.exists());
        assert!(alive_file.exists());
        assert!(config.exists());
    }

    #[test]
    fn empty_loopback_proxy_oauth_records_are_dropped() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join(".credentials.json");
        write_json(
            &path,
            &json!({
                "claudeAiOauth": {"accessToken": "kept"},
                "mcpOAuth": {
                    "unc|1": {"serverUrl": "http://127.0.0.1:4100/mcp", "accessToken": ""},
                    "proxy|2": {"serverUrl": "http://localhost:4100/api/mcp-proxy/s1", "accessToken": ""},
                    "signed|3": {"serverUrl": "http://127.0.0.1:4100/mcp", "accessToken": "t"},
                    "remote|4": {"serverUrl": "https://mcp.example.com/mcp", "accessToken": ""},
                    "other|5": {"serverUrl": "http://127.0.0.1:4100/other", "accessToken": ""},
                }
            }),
        );
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();

        prune_proxy_oauth(&path).unwrap();
        let credentials = read_json(&path);
        let mut kept: Vec<_> = credentials["mcpOAuth"]
            .as_object()
            .unwrap()
            .keys()
            .cloned()
            .collect();
        kept.sort();
        assert_eq!(kept, ["other|5", "remote|4", "signed|3"]);
        assert_eq!(credentials["claudeAiOauth"]["accessToken"], "kept");
        let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
    }
}
