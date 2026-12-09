//! Playwright-cli daemon session management for the unc runtime.
//!
//! Each agent gets a dedicated `XDG_CACHE_HOME` (the *playwright cache dir*)
//! so its daemon registry is fully isolated.  Sessions are stored at:
//!
//! ```text
//! <playwright_cache>/ms-playwright/daemon/<workspaceHash>/<sessionName>.session
//! ```
//!
//! The runtime polls the cache dir on the 2 s git-tick, diffs the session list
//! against the previous emission, and fires `PlaywrightSessionsChanged` on
//! change.

use std::ffi::OsString;
use std::path::{Path, PathBuf};

use crate::types::PlaywrightSession;

/// Glob `<cache>/ms-playwright/daemon/**/*.session`, parse each JSON file, and
/// return a sorted Vec of [`PlaywrightSession`]s.  A missing or unreadable
/// directory returns an empty Vec (best-effort, never errors).
pub fn scan_playwright_sessions(cache_dir: &Path) -> Vec<PlaywrightSession> {
    let daemon_dir = cache_dir.join("ms-playwright").join("daemon");
    let mut sessions = Vec::new();

    let hash_iter = match std::fs::read_dir(&daemon_dir) {
        Ok(it) => it,
        Err(_) => return sessions,
    };

    for hash_entry in hash_iter.flatten() {
        let hash_path = hash_entry.path();
        if !hash_path.is_dir() {
            continue;
        }
        let session_iter = match std::fs::read_dir(&hash_path) {
            Ok(it) => it,
            Err(_) => continue,
        };
        for session_entry in session_iter.flatten() {
            let p = session_entry.path();
            if p.extension().and_then(|e| e.to_str()) != Some("session") {
                continue;
            }
            if let Some(s) = parse_session_file(&p) {
                sessions.push(s);
            }
        }
    }

    // Sort deterministically so dedup comparison is stable.
    sessions.sort_by(|a, b| a.name.cmp(&b.name));
    sessions
}

/// Parse a single `.session` JSON file into a [`PlaywrightSession`].
/// Returns `None` on any parse/IO failure (best-effort).
fn parse_session_file(path: &Path) -> Option<PlaywrightSession> {
    let data = std::fs::read(path).ok()?;
    let v: serde_json::Value = serde_json::from_slice(&data).ok()?;
    let name = v["name"].as_str()?.to_string();
    let browser = v["browser"]["browserName"]
        .as_str()
        .unwrap_or("unknown")
        .to_string();
    let started_at = v["timestamp"].as_i64().unwrap_or(0);
    Some(PlaywrightSession {
        name,
        browser,
        started_at,
    })
}

/// Idempotently append `.playwright-cli/` to `<bare_repo>/info/exclude` so
/// that playwright-cli's auto-created output directory is invisible to git in
/// every linked worktree of the bare repo.
///
/// Reads the file first; appends only if the line is absent.  Safe to call
/// concurrently (repeated calls on the same repo → one copy of the line).
pub fn ensure_playwright_gitexclude(bare_repo: &Path) {
    let exclude_path = bare_repo.join("info").join("exclude");
    // Create the info/ directory if needed (fresh bare repos always have it,
    // but be defensive).
    if let Some(parent) = exclude_path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    const ENTRY: &str = ".playwright-cli/";
    // Read existing content (empty string if missing).
    let existing = std::fs::read_to_string(&exclude_path).unwrap_or_default();
    if existing.lines().any(|l| l.trim() == ENTRY) {
        return; // already present
    }
    // Append with a trailing newline.
    let append = if existing.ends_with('\n') || existing.is_empty() {
        format!("{ENTRY}\n")
    } else {
        format!("\n{ENTRY}\n")
    };
    if let Err(e) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&exclude_path)
        .and_then(|mut f| {
            use std::io::Write as _;
            f.write_all(append.as_bytes())
        })
    {
        tracing::warn!(
            path = %exclude_path.display(),
            "could not append .playwright-cli/ to git exclude: {e}"
        );
    }
}

/// Build the playwright-cli env vars that every agent process should
/// inherit. `PLAYWRIGHT_BROWSERS_PATH` is included when [`browsers_path`]
/// resolves one.
///
/// `playwright_cache` — per-agent XDG_CACHE_HOME (daemon registry isolation).
/// `agent_id`        — used as the session name.
/// `capture_dir`     — absolute agent scratch directory for screenshots/traces.
pub fn playwright_env_vars(
    playwright_cache: &Path,
    capture_dir: &Path,
    agent_id: &str,
) -> Vec<(String, String)> {
    let mut vars = vec![
        (
            "XDG_CACHE_HOME".into(),
            playwright_cache.to_string_lossy().into_owned(),
        ),
        ("PLAYWRIGHT_CLI_SESSION".into(), format!("agent-{agent_id}")),
        (
            "PLAYWRIGHT_MCP_OUTPUT_DIR".into(),
            capture_dir.to_string_lossy().into_owned(),
        ),
        ("PLAYWRIGHT_MCP_BROWSER".into(), "chromium".into()),
    ];
    // Must be set even though XDG_CACHE_HOME is repointed: browsers are shared
    // by every agent, not kept under the per-agent XDG_CACHE_HOME.
    if let Some(browsers) = browsers_path() {
        vars.push((
            "PLAYWRIGHT_BROWSERS_PATH".into(),
            browsers.to_string_lossy().into_owned(),
        ));
    }
    vars
}

/// The Playwright browsers dir agent processes are pointed at: the one
/// Playwright itself would use if it ran with the runtime's environment and
/// working directory.
///
/// 1. The runtime's `PLAYWRIGHT_BROWSERS_PATH`. `0` (browsers inside each
///    playwright-core package, `.local-browsers`) is passed on as is, since
///    every package resolves it to its own dir. A relative path is resolved
///    against `INIT_CWD`, else the runtime's working directory, as Playwright
///    does, so children in other dirs see the same one.
/// 2. On Linux, `${XDG_CACHE_HOME:-$HOME/.cache}/ms-playwright`, Playwright's
///    default. In the runtime images that is `/home/unc/.cache/ms-playwright`
///    on the store, which the image's playwright toolchain hook seeds with
///    links to the browsers baked into `/opt/ms-playwright`.
/// 3. Otherwise `None`: the variable is not stamped, and Playwright's platform
///    default applies.
///
/// Empty values count as unset, as in Playwright.
pub fn browsers_path() -> Option<PathBuf> {
    browsers_path_from(
        |key| std::env::var_os(key),
        cfg!(target_os = "linux"),
        std::env::current_dir().ok().as_deref(),
    )
}

fn browsers_path_from(
    var: impl Fn(&str) -> Option<OsString>,
    linux: bool,
    cwd: Option<&Path>,
) -> Option<PathBuf> {
    let set = |key: &str| var(key).filter(|value| !value.is_empty());
    let base = set("INIT_CWD")
        .map(PathBuf::from)
        .or_else(|| cwd.map(Path::to_path_buf));
    let absolute = |path: PathBuf| match &base {
        Some(base) if path.is_relative() => base.join(path),
        _ => path,
    };
    if let Some(explicit) = set("PLAYWRIGHT_BROWSERS_PATH") {
        if explicit == "0" {
            return Some(PathBuf::from(explicit));
        }
        return Some(absolute(PathBuf::from(explicit)));
    }
    if !linux {
        return None;
    }
    let cache = set("XDG_CACHE_HOME")
        .map(PathBuf::from)
        .or_else(|| set("HOME").map(|home| PathBuf::from(home).join(".cache")))?;
    Some(absolute(cache.join("ms-playwright")))
}

/// Command-line fragments of playwright-cli daemon and dashboard processes,
/// the same list `playwright-cli kill-all` matches.
pub const DAEMON_CMDLINE_PATTERNS: [&str; 5] = [
    "run-mcp-server",
    "run-cli-server",
    "cli-daemon",
    "cliDaemon.js",
    "dashboardApp.js",
];

/// SIGKILL every playwright-cli daemon that belongs to the agent owning
/// `cache_dir`, and return the pids signalled.
///
/// `playwright-cli kill-all` kills every matching process on the host, other
/// agents' daemons included, and a sandboxed copy could not signal outside
/// its own domain. The runtime does it instead: a process qualifies when its
/// cmdline matches [`DAEMON_CMDLINE_PATTERNS`] and its environ carries
/// `XDG_CACHE_HOME` naming `cache_dir`. A process whose environ cannot be read
/// is left alone.
pub fn kill_daemons_for_cache(cache_dir: &Path) -> Vec<i32> {
    let Ok(target) = std::fs::canonicalize(cache_dir) else {
        return Vec::new();
    };
    let own = std::process::id() as i32;
    let Ok(entries) = std::fs::read_dir("/proc") else {
        return Vec::new();
    };
    let mut killed = Vec::new();
    for entry in entries.flatten() {
        let Some(pid) = entry
            .file_name()
            .to_str()
            .and_then(|name| name.parse::<i32>().ok())
        else {
            continue;
        };
        if pid == own || !daemon_owned_by(pid, &target) {
            continue;
        }
        if nix::sys::signal::kill(
            nix::unistd::Pid::from_raw(pid),
            nix::sys::signal::Signal::SIGKILL,
        )
        .is_ok()
        {
            killed.push(pid);
        }
    }
    killed
}

fn daemon_owned_by(pid: i32, canonical_cache: &Path) -> bool {
    let proc_dir = Path::new("/proc").join(pid.to_string());
    let Ok(cmdline) = std::fs::read(proc_dir.join("cmdline")) else {
        return false;
    };
    let cmdline = String::from_utf8_lossy(&cmdline);
    if !DAEMON_CMDLINE_PATTERNS
        .iter()
        .any(|pattern| cmdline.contains(pattern))
    {
        return false;
    }
    let Ok(environ) = std::fs::read(proc_dir.join("environ")) else {
        return false;
    };
    environ.split(|byte| *byte == 0).any(|entry| {
        entry.strip_prefix(b"XDG_CACHE_HOME=").is_some_and(|value| {
            use std::os::unix::ffi::OsStrExt;
            std::fs::canonicalize(std::ffi::OsStr::from_bytes(value))
                .is_ok_and(|path| path == canonical_cache)
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::tempdir;

    // ── playwright_env_vars ───────────────────────────────────────────────

    #[test]
    fn browsers_path_resolution_order() {
        let env = |pairs: &'static [(&'static str, &'static str)]| {
            move |key: &str| {
                pairs
                    .iter()
                    .find(|(k, _)| *k == key)
                    .map(|(_, v)| OsString::from(v))
            }
        };
        let cwd = Some(Path::new("/work"));
        let all = env(&[
            ("PLAYWRIGHT_BROWSERS_PATH", "/opt/browsers"),
            ("XDG_CACHE_HOME", "/xdg"),
            ("HOME", "/home/u"),
        ]);
        assert_eq!(
            browsers_path_from(all, true, cwd),
            Some(PathBuf::from("/opt/browsers"))
        );
        assert_eq!(
            browsers_path_from(all, false, cwd),
            Some(PathBuf::from("/opt/browsers"))
        );
        let xdg = env(&[("XDG_CACHE_HOME", "/xdg"), ("HOME", "/home/u")]);
        assert_eq!(
            browsers_path_from(xdg, true, cwd),
            Some(PathBuf::from("/xdg/ms-playwright"))
        );
        assert_eq!(browsers_path_from(xdg, false, cwd), None);
        // Empty values count as unset.
        let home = env(&[
            ("PLAYWRIGHT_BROWSERS_PATH", ""),
            ("XDG_CACHE_HOME", ""),
            ("HOME", "/home/u"),
        ]);
        assert_eq!(
            browsers_path_from(home, true, cwd),
            Some(PathBuf::from("/home/u/.cache/ms-playwright"))
        );
        assert_eq!(browsers_path_from(env(&[]), true, cwd), None);
    }

    #[test]
    fn browsers_path_keeps_hermetic_zero_and_resolves_relative_paths() {
        let env = |pairs: &'static [(&'static str, &'static str)]| {
            move |key: &str| {
                pairs
                    .iter()
                    .find(|(k, _)| *k == key)
                    .map(|(_, v)| OsString::from(v))
            }
        };
        let cwd = Some(Path::new("/work"));
        // `0` is Playwright's per-package `.local-browsers`, on every platform.
        for linux in [true, false] {
            assert_eq!(
                browsers_path_from(
                    env(&[("PLAYWRIGHT_BROWSERS_PATH", "0"), ("HOME", "/home/u")]),
                    linux,
                    cwd
                ),
                Some(PathBuf::from("0"))
            );
        }
        // Relative values resolve against INIT_CWD, else the working dir.
        assert_eq!(
            browsers_path_from(env(&[("PLAYWRIGHT_BROWSERS_PATH", "pw")]), false, cwd),
            Some(PathBuf::from("/work/pw"))
        );
        assert_eq!(
            browsers_path_from(
                env(&[("PLAYWRIGHT_BROWSERS_PATH", "pw"), ("INIT_CWD", "/init")]),
                true,
                cwd
            ),
            Some(PathBuf::from("/init/pw"))
        );
        assert_eq!(
            browsers_path_from(env(&[("XDG_CACHE_HOME", "rel")]), true, cwd),
            Some(PathBuf::from("/work/rel/ms-playwright"))
        );
        // No working dir to resolve against: passed on as given.
        assert_eq!(
            browsers_path_from(env(&[("PLAYWRIGHT_BROWSERS_PATH", "pw")]), true, None),
            Some(PathBuf::from("pw"))
        );
    }

    #[test]
    fn env_vars_contain_every_key() {
        let cache = Path::new("/repos/runtime/abc/playwright-cache");
        let vars = playwright_env_vars(cache, Path::new("/repos/agents/abc/scratch"), "abc");
        let keys: Vec<&str> = vars.iter().map(|(k, _)| k.as_str()).collect();
        assert!(keys.contains(&"XDG_CACHE_HOME"), "missing XDG_CACHE_HOME");
        assert!(
            keys.contains(&"PLAYWRIGHT_CLI_SESSION"),
            "missing PLAYWRIGHT_CLI_SESSION"
        );
        assert_eq!(
            keys.contains(&"PLAYWRIGHT_BROWSERS_PATH"),
            browsers_path().is_some(),
            "PLAYWRIGHT_BROWSERS_PATH is stamped exactly when it resolves"
        );
        assert!(
            keys.contains(&"PLAYWRIGHT_MCP_BROWSER"),
            "missing PLAYWRIGHT_MCP_BROWSER"
        );
        assert!(keys.contains(&"PLAYWRIGHT_MCP_OUTPUT_DIR"));
        assert_eq!(vars.len(), 4 + usize::from(browsers_path().is_some()));
    }

    #[test]
    fn env_vars_values_match_inputs() {
        let cache = Path::new("/repos/runtime/xyz/playwright-cache");
        let vars = playwright_env_vars(cache, Path::new("/repos/agents/xyz/scratch"), "xyz");
        let get = |k: &str| {
            vars.iter()
                .find(|(key, _)| key == k)
                .map(|(_, v)| v.as_str())
        };
        assert_eq!(
            get("XDG_CACHE_HOME"),
            Some("/repos/runtime/xyz/playwright-cache")
        );
        assert_eq!(get("PLAYWRIGHT_CLI_SESSION"), Some("agent-xyz"));
        assert_eq!(
            get("PLAYWRIGHT_MCP_OUTPUT_DIR"),
            Some("/repos/agents/xyz/scratch")
        );
        assert_eq!(get("PLAYWRIGHT_MCP_BROWSER"), Some("chromium"));
        assert_eq!(
            get("PLAYWRIGHT_BROWSERS_PATH").map(PathBuf::from),
            browsers_path()
        );
    }

    // ── ensure_playwright_gitexclude (idempotency) ────────────────────────

    #[test]
    fn gitexclude_append_idempotent() {
        let dir = tempdir().unwrap();
        let info = dir.path().join("info");
        fs::create_dir_all(&info).unwrap();
        let exclude = info.join("exclude");

        // First call — creates entry.
        ensure_playwright_gitexclude(dir.path());
        let content1 = fs::read_to_string(&exclude).unwrap();
        let count1 = content1
            .lines()
            .filter(|l| l.trim() == ".playwright-cli/")
            .count();
        assert_eq!(count1, 1, "expected exactly one entry after first call");

        // Second call — must not duplicate.
        ensure_playwright_gitexclude(dir.path());
        let content2 = fs::read_to_string(&exclude).unwrap();
        let count2 = content2
            .lines()
            .filter(|l| l.trim() == ".playwright-cli/")
            .count();
        assert_eq!(count2, 1, "expected exactly one entry after second call");
    }

    #[test]
    fn gitexclude_appends_to_existing_content() {
        let dir = tempdir().unwrap();
        let info = dir.path().join("info");
        fs::create_dir_all(&info).unwrap();
        let exclude = info.join("exclude");
        fs::write(&exclude, "# existing\n*.log\n").unwrap();

        ensure_playwright_gitexclude(dir.path());
        let content = fs::read_to_string(&exclude).unwrap();
        assert!(content.contains("# existing"), "existing content lost");
        assert!(content.contains(".playwright-cli/"), "new entry missing");
        let count = content
            .lines()
            .filter(|l| l.trim() == ".playwright-cli/")
            .count();
        assert_eq!(count, 1);
    }

    // ── scan_playwright_sessions ──────────────────────────────────────────

    #[test]
    fn scan_missing_dir_returns_empty() {
        let dir = tempdir().unwrap();
        let result = scan_playwright_sessions(&dir.path().join("nonexistent"));
        assert!(result.is_empty());
    }

    #[test]
    fn scan_parses_session_files() {
        let dir = tempdir().unwrap();
        let hash_dir = dir
            .path()
            .join("ms-playwright")
            .join("daemon")
            .join("abc123");
        fs::create_dir_all(&hash_dir).unwrap();

        let session_json = serde_json::json!({
            "name": "agent-test",
            "timestamp": 1782311302298_i64,
            "browser": { "browserName": "chromium" }
        });
        fs::write(
            hash_dir.join("agent-test.session"),
            serde_json::to_string(&session_json).unwrap(),
        )
        .unwrap();

        let sessions = scan_playwright_sessions(dir.path());
        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0].name, "agent-test");
        assert_eq!(sessions[0].browser, "chromium");
        assert_eq!(sessions[0].started_at, 1782311302298);
    }

    #[test]
    fn scan_returns_sorted_sessions() {
        let dir = tempdir().unwrap();
        let hash_dir = dir.path().join("ms-playwright").join("daemon").join("abc");
        fs::create_dir_all(&hash_dir).unwrap();
        for name in &["beta", "alpha", "gamma"] {
            let j = serde_json::json!({
                "name": name,
                "timestamp": 0_i64,
                "browser": { "browserName": "chromium" }
            });
            fs::write(
                hash_dir.join(format!("{name}.session")),
                serde_json::to_string(&j).unwrap(),
            )
            .unwrap();
        }
        let sessions = scan_playwright_sessions(dir.path());
        assert_eq!(sessions.len(), 3);
        assert_eq!(sessions[0].name, "alpha");
        assert_eq!(sessions[1].name, "beta");
        assert_eq!(sessions[2].name, "gamma");
    }

    #[test]
    fn scan_dedup_change_detection() {
        // Simulate: prev == current → no change; prev != current → change.
        let dir = tempdir().unwrap();
        let hash_dir = dir.path().join("ms-playwright").join("daemon").join("h");
        fs::create_dir_all(&hash_dir).unwrap();

        let make_session = |name: &str| PlaywrightSession {
            name: name.into(),
            browser: "chromium".into(),
            started_at: 0,
        };

        let prev: Vec<PlaywrightSession> = vec![make_session("alpha")];
        let current1 = vec![make_session("alpha")];
        assert_eq!(prev, current1, "same → no change");

        let current2 = vec![make_session("alpha"), make_session("beta")];
        assert_ne!(prev, current2, "different → change");
    }
}
