use std::path::{Path, PathBuf};
use std::process::Command;

use unc_runtime::repo::{normalize_repo_name, worktrees_root};

pub fn bare_path(repos: &Path, url: &str) -> PathBuf {
    repos.join(format!("{}.git", normalize_repo_name(url)))
}

pub fn checkout_path(repos: &Path, url: &str, agent: &str) -> PathBuf {
    worktrees_root(repos)
        .join(normalize_repo_name(url))
        .join(agent)
}

/// Seed an unmarked store with the flattened layout expected by park fixtures.
pub fn seed_bare(repos: &Path, origin: &Path) -> PathBuf {
    std::fs::create_dir_all(repos).unwrap();
    let bare = bare_path(repos, origin.to_str().unwrap());
    let result = Command::new("git")
        .args(["clone", "--bare", "--quiet", "--"])
        .arg(origin.canonicalize().unwrap())
        .arg(&bare)
        .output()
        .unwrap();
    assert!(
        result.status.success(),
        "seed legacy bare repo: {}",
        String::from_utf8_lossy(&result.stderr)
    );
    bare
}
