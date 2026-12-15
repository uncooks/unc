//! Offline runtime-volume ownership recording. Never run with active writers.
use std::io::{self, Read};
use std::path::PathBuf;

use serde::Deserialize;
use unc_runtime::repo::{RepoBinding, RepoStore};
use unc_runtime::safe_remove::PinnedRoot;
use unc_runtime::types::GitProviderKind;

#[derive(Deserialize)]
#[serde(
    tag = "action",
    deny_unknown_fields,
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
enum Request {
    RecordLegacy {
        bucket: String,
        repo_url: String,
        provider: GitProviderKind,
        forge_origin: String,
        repository_id: String,
    },
    Quarantine {
        bucket: String,
        repo_urls: Vec<String>,
    },
}

fn run() -> io::Result<()> {
    let mut args = std::env::args_os().skip(1);
    let path = args
        .next()
        .map(PathBuf::from)
        .filter(|path| path.is_absolute());
    let path = path.filter(|_| args.next().is_none()).ok_or_else(|| {
        io::Error::other(
            "usage: repo_store_preflight <absolute-repos-root> < request.json (offline only)",
        )
    })?;
    let root = PinnedRoot::admit(&path, false)?;
    if root.path() != path {
        return Err(io::Error::other(
            "provide the exact original canonical runtime volume path",
        ));
    }
    let mut bytes = vec![];
    io::stdin().lock().take(262_145).read_to_end(&mut bytes)?;
    if bytes.len() > 262_144 {
        return Err(io::Error::other("offline preflight request is too large"));
    }
    let request = serde_json::from_slice(&bytes)
        .map_err(|_| io::Error::other("invalid offline preflight request"))?;
    match request {
        Request::RecordLegacy {
            bucket,
            repo_url,
            provider,
            forge_origin,
            repository_id,
        } => {
            let binding = RepoBinding::new(&repo_url, provider, &forge_origin, &repository_id)?;
            let result =
                RepoStore::open(root)?.record_legacy_offline(&bucket, &binding, &repo_url)?;
            serde_json::to_writer(io::stdout().lock(), &result).map_err(io::Error::other)?;
            println!();
        }
        Request::Quarantine { bucket, repo_urls } => {
            RepoStore::quarantine_offline(root, &bucket, &repo_urls)?;
            println!(r#"{{"quarantined":true}}"#);
        }
    }
    Ok(())
}

fn main() -> std::process::ExitCode {
    if let Err(error) = run() {
        eprintln!("offline Git store preflight refused: {error}");
        return std::process::ExitCode::FAILURE;
    }
    std::process::ExitCode::SUCCESS
}
