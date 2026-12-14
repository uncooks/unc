//! Private proof that the managed config has completed a successful install.

use std::ffi::OsString;
use std::io::{self, Read as _};
use std::path::{Path, PathBuf};
use std::time::Duration;

use sha2::{Digest as _, Sha256};
use tokio::sync::oneshot;
use tokio::time::Instant;

use super::{config_matches_in_dir, mise_config_dir, ToolchainPin};
use crate::safe_remove::PinnedRoot;

pub(super) const MARKER_FILE: &str = "mise-toolchains-installed.json";
const MARKER_VERSION: u8 = 1;
const MARKER_MAX_BYTES: usize = 64 * 1024;
const PROOF_IO_TIMEOUT: Duration = Duration::from_secs(1);
const GLOBAL_CONFIG_ENTRY_LIMIT: usize = 256;

#[derive(serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Marker {
    version: u8,
    config_sha256: String,
    tools: Vec<ToolchainPin>,
}

pub(super) struct Selection {
    pub(super) rendered: String,
    marker: Marker,
}

impl Selection {
    pub(super) fn new(rendered: String, tools: Vec<ToolchainPin>) -> Self {
        Self {
            marker: Marker {
                version: MARKER_VERSION,
                config_sha256: crate::wire::lowercase_hex(&Sha256::digest(rendered.as_bytes())),
                tools,
            },
            rendered,
        }
    }

    pub(super) fn matches(
        &self,
        runtime: &PinnedRoot,
        home: &Path,
        user_data: Option<&Path>,
        system_data: Option<&Path>,
    ) -> io::Result<bool> {
        let mut bytes = Vec::new();
        runtime
            .open_regular(Path::new(MARKER_FILE))?
            .take((MARKER_MAX_BYTES + 1) as u64)
            .read_to_end(&mut bytes)?;
        if bytes.len() > MARKER_MAX_BYTES {
            return Ok(false);
        }
        let marker: Marker = serde_json::from_slice(&bytes)?;
        if marker.version != self.marker.version
            || marker.config_sha256 != self.marker.config_sha256
            || marker.tools != self.marker.tools
        {
            return Ok(false);
        }
        if !self.matches_global_config(home)? {
            return Ok(false);
        }
        if self.marker.tools.is_empty() {
            return Ok(true);
        }
        let Some(user_data) = user_data else {
            return Ok(false);
        };
        let user_installs = open_installs(user_data)?;
        let mut system_installs = None;
        for pin in &self.marker.tools {
            let Some(tool_dir) = tool_directory(&pin.tool) else {
                return Ok(false);
            };
            let relative = Path::new(&tool_dir).join(&pin.version);
            if let Some(installs) = &user_installs {
                if installs.is_directory(&relative)? {
                    continue;
                }
            }
            if system_installs.is_none() {
                system_installs = match system_data {
                    Some(data) => open_installs(data)?,
                    None => None,
                };
            }
            let Some(installs) = &system_installs else {
                return Ok(false);
            };
            if !installs.is_directory(&relative)? {
                return Ok(false);
            }
        }
        Ok(true)
    }

    fn matches_global_config(&self, home: &Path) -> io::Result<bool> {
        let config = mise_config_dir(home)?;
        Ok(config_matches_in_dir(&config, self.rendered.as_bytes())?
            && !has_global_fragments(&config)?)
    }

    pub(super) fn write(&self, runtime: &PinnedRoot, home: &Path) -> io::Result<()> {
        // Certify only a successful install of the standalone managed
        // config; a fragment can override rather than install a managed pin.
        if !self.matches_global_config(home)? {
            return Ok(());
        }
        let bytes = serde_json::to_vec(&self.marker)?;
        runtime.write_regular_atomic(Path::new(MARKER_FILE), &bytes)
    }
}

fn has_global_fragments(config: &PinnedRoot) -> io::Result<bool> {
    // The pinned mise loads config/mise TOML variants (including environment,
    // local and override files). Treat any additional TOML as a possible layer
    // without needing to reconstruct the active environments.
    if config.has_matching_entry(GLOBAL_CONFIG_ENTRY_LIMIT, |name| {
        name.to_str()
            .is_none_or(|name| name != "config.toml" && name.ends_with(".toml"))
    })? {
        return Ok(true);
    }
    match config.child(Path::new("conf.d"), false) {
        Ok(fragments) => fragments.has_matching_entry(1, |_| true),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error),
    }
}

fn open_installs(data: &Path) -> io::Result<Option<PinnedRoot>> {
    match PinnedRoot::open_absolute_no_follow(data)
        .and_then(|root| root.child(Path::new("installs"), false))
    {
        Ok(root) => Ok(Some(root)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

pub(super) fn invalidate(runtime: &PinnedRoot) -> io::Result<()> {
    match runtime.remove_regular(Path::new(MARKER_FILE)) {
        // A non-regular leaf cannot serve as proof either.
        Err(error)
            if matches!(
                error.kind(),
                io::ErrorKind::NotFound | io::ErrorKind::InvalidInput
            ) =>
        {
            Ok(())
        }
        result => result,
    }
}

pub(super) async fn bounded_io<T: Send + 'static>(
    apply_deadline: Option<Instant>,
    io: impl FnOnce() -> io::Result<T> + Send + 'static,
) -> io::Result<T> {
    let now = Instant::now();
    let deadline = apply_deadline
        .map(|deadline| deadline.min(now + PROOF_IO_TIMEOUT))
        .unwrap_or(now + PROOF_IO_TIMEOUT);
    if deadline <= now {
        return Err(io::ErrorKind::TimedOut.into());
    }
    let (send, done) = oneshot::channel();
    std::thread::Builder::new()
        .name("toolchain-install-proof".into())
        .spawn(move || {
            let _ = send.send(io());
        })?;
    tokio::time::timeout_at(deadline, done)
        .await
        .map_err(|_| io::Error::from(io::ErrorKind::TimedOut))?
        .map_err(io::Error::other)?
}

pub(super) fn data_dir(home: &Path, var: impl Fn(&str) -> Option<OsString>) -> Option<PathBuf> {
    // The hook inherits MISE_DATA_DIR and XDG_DATA_HOME from the agent base
    // environment. Mise resolves relative/expanded overrides itself; don't
    // guess its interpretation for the proof.
    let nonempty = |key| {
        var(key)
            .filter(|value| !value.is_empty())
            .map(PathBuf::from)
    };
    if nonempty("MISE_INSTALLS_DIR").is_some() {
        return None;
    }
    let data = nonempty("MISE_DATA_DIR").unwrap_or_else(|| {
        nonempty("XDG_DATA_HOME")
            .unwrap_or_else(|| home.join(".local/share"))
            .join("mise")
    });
    data.is_absolute().then_some(data)
}

pub(super) fn system_data_dir(var: impl Fn(&str) -> Option<OsString>) -> Option<PathBuf> {
    if var("MISE_SYSTEM_INSTALLS_DIR").is_some_and(|value| !value.is_empty()) {
        return None;
    }
    let data = var("MISE_SYSTEM_DATA_DIR")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| "/usr/local/share/mise".into());
    data.is_absolute().then_some(data)
}

fn tool_directory(tool: &str) -> Option<String> {
    // Mise uses a kebab-cased spelling (backend included). Map only spellings
    // with unambiguous word boundaries; other layouts need the normal install.
    fn kebab(text: &str) -> bool {
        text.split('-').all(|word| {
            !word.is_empty()
                && word
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
        })
    }
    if let Some((backend, spec)) = tool.split_once(':') {
        if matches!(backend, "aqua" | "github" | "gitlab") && spec.split('/').all(kebab) {
            return Some(format!("{backend}-{}", spec.replace('/', "-")));
        }
        return None;
    }
    Some(
        match tool {
            "dotnet-core" => "dotnet",
            "nodejs" => "node",
            "golang" => "go",
            tool if kebab(tool) => tool,
            _ => return None,
        }
        .to_owned(),
    )
}
