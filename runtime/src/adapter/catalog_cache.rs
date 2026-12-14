//! Bounded, descriptor-relative adapter catalogs for cold boot.

use super::catalog::{AdapterInfo, MAX_MODELS_PER_ADAPTER};
use rustix::fs::{self, Mode, OFlags};
use std::collections::HashSet;
use std::io::{self, Read, Write};
use std::os::fd::OwnedFd;
use std::path::{Component, Path};

const MAX_CACHE_BYTES: u64 = 8 * 1024 * 1024;
const DIRECTORY_FLAGS: OFlags = OFlags::RDONLY
    .union(OFlags::DIRECTORY)
    .union(OFlags::NOFOLLOW)
    .union(OFlags::CLOEXEC);

#[derive(Debug)]
pub struct CatalogCache {
    dir: OwnedFd,
    filename: String,
}

/// Format of the cache file, covering every `ModelEntry` field including
/// `tier`. A file of any other version is rejected, so the runtime discovers
/// before connecting.
const CACHE_VERSION: u8 = 2;

#[derive(serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct CacheFile {
    version: u8,
    adapters: Vec<AdapterInfo>,
}

fn invalid() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, "invalid adapter catalog cache")
}
fn os(error: rustix::io::Errno) -> io::Error {
    error.into()
}
fn bounded(value: &str) -> bool {
    !value.is_empty() && value.encode_utf16().count() <= 256
}

pub fn validate(adapters: &[AdapterInfo]) -> io::Result<()> {
    if adapters.len() > 256 {
        return Err(invalid());
    }
    let mut ids = HashSet::new();
    for adapter in adapters {
        if !["claude", "codex", "opencode"].contains(&adapter.id.as_str())
            || !ids.insert(&adapter.id)
            || !bounded(&adapter.name)
            || adapter.name.trim().is_empty()
            || adapter.models.len() > MAX_MODELS_PER_ADAPTER
        {
            return Err(invalid());
        }
        let mut models = HashSet::new();
        for model in &adapter.models {
            if !bounded(&model.id)
                || !models.insert(&model.id)
                || [
                    &model.family,
                    &model.version,
                    &model.label,
                    &model.resolves_to,
                ]
                .into_iter()
                .flatten()
                .any(|s| !bounded(s))
                || model.efforts.len() > 64
                || model.efforts.iter().any(|s| !bounded(s))
                || model.context_length == Some(0)
                || model.output_limit == Some(0)
            {
                return Err(invalid());
            }
            if let Some(target) = &model.resolves_to {
                if model.family.as_deref() != Some(model.id.as_str())
                    || !adapter.models.iter().any(|m| {
                        &m.id == target && m.resolves_to.is_none() && m.family == model.family
                    })
                {
                    return Err(invalid());
                }
            }
        }
    }
    Ok(())
}

impl CatalogCache {
    pub fn open(workdir: &Path, runtime_id: &str) -> io::Result<Self> {
        let valid_id = runtime_id.len() == 26
            && matches!(runtime_id.as_bytes().first(), Some(b'0'..=b'7'))
            && runtime_id
                .bytes()
                .all(|b| matches!(b,b'0'..=b'9'|b'A'..=b'H'|b'J'..=b'N'|b'P'..=b'T'|b'V'..=b'Z'));
        if !valid_id {
            return Err(invalid());
        }
        // The configured workdir is trusted. Every descendant is opened no-follow.
        let path = workdir.canonicalize()?;
        let mut dir = fs::open("/", DIRECTORY_FLAGS, Mode::empty()).map_err(os)?;
        for component in path.components() {
            if let Component::Normal(name) = component {
                dir = fs::openat(&dir, name, DIRECTORY_FLAGS, Mode::empty()).map_err(os)?;
            }
        }
        for name in [".unc", "adapter-catalog-v1"] {
            match fs::mkdirat(&dir, name, Mode::from_bits_truncate(0o700)) {
                Ok(()) => fs::fsync(&dir).map_err(os)?,
                Err(rustix::io::Errno::EXIST) => {}
                Err(e) => return Err(os(e)),
            }
            dir = fs::openat(&dir, name, DIRECTORY_FLAGS, Mode::empty()).map_err(os)?;
            fs::fchmod(&dir, Mode::from_bits_truncate(0o700)).map_err(os)?;
        }
        Ok(Self {
            dir,
            filename: format!("{runtime_id}.json"),
        })
    }

    /// A cache is usable only when every enabled adapter is represented.
    pub fn load(&self, enabled: &[&str]) -> io::Result<Option<Vec<AdapterInfo>>> {
        let fd = match fs::openat(
            &self.dir,
            self.filename.as_str(),
            OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC,
            Mode::empty(),
        ) {
            Ok(fd) => fd,
            Err(rustix::io::Errno::NOENT) => return Ok(None),
            Err(e) => return Err(os(e)),
        };
        let stat = fs::fstat(&fd).map_err(os)?;
        if !fs::FileType::from_raw_mode(stat.st_mode).is_file()
            || stat.st_nlink != 1
            || stat.st_size < 0
            || stat.st_size as u64 > MAX_CACHE_BYTES
        {
            return Err(invalid());
        }
        fs::fchmod(&fd, Mode::from_bits_truncate(0o600)).map_err(os)?;
        let mut bytes = Vec::new();
        std::fs::File::from(fd)
            .take(MAX_CACHE_BYTES + 1)
            .read_to_end(&mut bytes)?;
        if bytes.len() as u64 > MAX_CACHE_BYTES {
            return Err(invalid());
        }
        let raw: serde_json::Value = serde_json::from_slice(&bytes).map_err(|_| invalid())?;
        // ModelEntry is shared with wire decoding. Enforce the wire's strict
        // object keys here before deserializing that shared type.
        for adapter in raw
            .get("adapters")
            .and_then(|a| a.as_array())
            .ok_or_else(invalid)?
        {
            for model in adapter
                .get("models")
                .and_then(|m| m.as_array())
                .ok_or_else(invalid)?
            {
                if model
                    .as_object()
                    .ok_or_else(invalid)?
                    .values()
                    .any(|v| v.is_null())
                {
                    return Err(invalid());
                }
                if model.as_object().ok_or_else(invalid)?.keys().any(|k| {
                    ![
                        "id",
                        "family",
                        "version",
                        "label",
                        "resolvesTo",
                        "contextLength",
                        "outputLimit",
                        "efforts",
                        "tier",
                    ]
                    .contains(&k.as_str())
                }) {
                    return Err(invalid());
                }
            }
        }
        let file: CacheFile = serde_json::from_value(raw).map_err(|_| invalid())?;
        if file.version != CACHE_VERSION {
            return Err(invalid());
        }
        validate(&file.adapters)?;
        if enabled
            .iter()
            .any(|id| !file.adapters.iter().any(|a| &a.id == id))
        {
            return Ok(None);
        }
        Ok(Some(
            file.adapters
                .into_iter()
                .filter(|a| enabled.contains(&a.id.as_str()))
                .collect(),
        ))
    }

    pub fn store(&self, adapters: Vec<AdapterInfo>) -> io::Result<()> {
        validate(&adapters)?;
        let bytes = serde_json::to_vec(&CacheFile {
            version: CACHE_VERSION,
            adapters,
        })
        .map_err(|_| invalid())?;
        if bytes.len() as u64 > MAX_CACHE_BYTES {
            return Err(invalid());
        }
        let temp = format!(".partial-{}", uuid::Uuid::new_v4());
        let fd = fs::openat(
            &self.dir,
            temp.as_str(),
            OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL | OFlags::NOFOLLOW | OFlags::CLOEXEC,
            Mode::from_bits_truncate(0o600),
        )
        .map_err(os)?;
        let result = (|| {
            let mut file = std::fs::File::from(fd);
            file.write_all(&bytes)?;
            file.sync_all()?;
            fs::renameat(&self.dir, temp.as_str(), &self.dir, self.filename.as_str())
                .map_err(os)?;
            fs::fsync(&self.dir).map_err(os)
        })();
        if result.is_err() {
            let _ = fs::unlinkat(&self.dir, temp.as_str(), fs::AtFlags::empty());
        }
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    const ID: &str = "01TEST00000000000000000000";
    fn adapters() -> Vec<AdapterInfo> {
        vec![
            AdapterInfo {
                id: "codex".into(),
                name: "Codex".into(),
                models: super::super::codex_models::fallback_catalog(),
            },
            AdapterInfo {
                id: "claude".into(),
                name: "Claude".into(),
                models: super::super::claude_models::fallback_catalog(),
            },
        ]
    }
    fn path(root: &Path) -> std::path::PathBuf {
        root.join(format!(".unc/adapter-catalog-v1/{ID}.json"))
    }
    #[test]
    fn cache_round_trip_filters_disabled_adapters_and_requires_coverage() {
        use std::os::unix::fs::PermissionsExt;
        let root = tempfile::tempdir().unwrap();
        let cache = CatalogCache::open(root.path(), ID).unwrap();
        assert!(cache.load(&["codex"]).unwrap().is_none());
        cache.store(adapters()).unwrap();
        let loaded = cache.load(&["codex"]).unwrap().unwrap();
        assert_eq!(loaded.len(), 1);
        assert_eq!(loaded[0], adapters()[0]);
        assert!(
            loaded[0].models.iter().any(|m| m.tier.is_some()),
            "tiers survive the round trip"
        );
        assert!(cache.load(&["opencode"]).unwrap().is_none());
        assert_eq!(
            std::fs::metadata(path(root.path()))
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o600
        );
        assert!(!std::fs::read_dir(path(root.path()).parent().unwrap())
            .unwrap()
            .any(|e| e
                .unwrap()
                .file_name()
                .to_string_lossy()
                .starts_with(".partial-")));
    }
    #[test]
    fn cache_rejects_versions_bounds_duplicates_and_dangling_targets() {
        let root = tempfile::tempdir().unwrap();
        let cache = CatalogCache::open(root.path(), ID).unwrap();
        let valid = serde_json::to_value(CacheFile {
            version: CACHE_VERSION,
            adapters: adapters(),
        })
        .unwrap();
        for mutation in 0..9 {
            let mut json = valid.clone();
            match mutation {
                0 => json["version"] = 1.into(),
                6 => json["adapters"][0]["models"][0]["tier"] = "ultra".into(),
                8 => {
                    json["adapters"][0]["models"][0]
                        .as_object_mut()
                        .unwrap()
                        .remove("efforts");
                }
                1 => json["adapters"][0]["models"][0]["resolvesTo"] = "missing".into(),
                2 => json["adapters"][0]["models"][0]["label"] = "".into(),
                3 => json["adapters"][0]["models"][0]["unknown"] = true.into(),
                4 => {
                    json["adapters"][0]["models"][0]["efforts"] =
                        serde_json::json!(["\u{1f600}".repeat(129)])
                }
                5 => {
                    json["adapters"][0]["models"][1]["id"] =
                        json["adapters"][0]["models"][0]["id"].clone()
                }
                _ => json["adapters"][0]["models"][0]["contextLength"] = 0.into(),
            }
            std::fs::write(path(root.path()), json.to_string()).unwrap();
            assert!(cache.load(&["codex"]).is_err(), "mutation {mutation}");
        }
    }
    #[test]
    fn cache_rejects_symlinks_hardlinks_fifos_and_oversized_files() {
        use std::os::unix::fs::symlink;
        let root = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        symlink(outside.path(), root.path().join(".unc")).unwrap();
        assert!(CatalogCache::open(root.path(), ID).is_err());
        std::fs::remove_file(root.path().join(".unc")).unwrap();
        let cache = CatalogCache::open(root.path(), ID).unwrap();
        let target = outside.path().join("data");
        std::fs::write(&target, "unchanged").unwrap();
        symlink(&target, path(root.path())).unwrap();
        assert!(cache.load(&["codex"]).is_err());
        cache.store(adapters()).unwrap();
        assert_eq!(std::fs::read_to_string(&target).unwrap(), "unchanged");
        std::fs::remove_file(path(root.path())).unwrap();
        std::fs::hard_link(&target, path(root.path())).unwrap();
        assert!(cache.load(&["codex"]).is_err());
        std::fs::remove_file(path(root.path())).unwrap();
        // rustix has no mknodat/mkfifoat on Apple; mkfifo is POSIX everywhere.
        let fifo =
            std::ffi::CString::new(path(root.path()).as_os_str().as_encoded_bytes()).unwrap();
        assert_eq!(unsafe { libc::mkfifo(fifo.as_ptr(), 0o600) }, 0);
        assert!(cache.load(&["codex"]).is_err());
        std::fs::remove_file(path(root.path())).unwrap();
        let file = std::fs::File::create(path(root.path())).unwrap();
        file.set_len(MAX_CACHE_BYTES + 1).unwrap();
        assert!(cache.load(&["codex"]).is_err());
        assert!(CatalogCache::open(root.path(), "../unsafe").is_err());
    }
}
