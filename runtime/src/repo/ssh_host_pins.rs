use std::collections::BTreeMap;
use std::io::{self, Read};
use std::os::unix::fs::MetadataExt;
use std::path::Path;

use base64_022::{engine::general_purpose::STANDARD_NO_PAD, Engine};
use serde::de::{Error as _, MapAccess, Visitor};

use crate::safe_remove::PinnedRoot;

const MAX_FILE_BYTES: u64 = 256 * 1024;

/// Snapshot of the runtime's operator-provisioned SSH trust, loaded at startup.
#[derive(Clone, Debug, Default)]
pub struct SshHostPins(BTreeMap<String, Vec<[u8; 32]>>);

impl SshHostPins {
    pub fn load(root: &PinnedRoot) -> io::Result<Self> {
        let file = match root.open_regular(Path::new(".unc-repo-stores/ssh-host-keys.json")) {
            Ok(file) => file,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Self::default()),
            Err(error) => return Err(error),
        };
        let metadata = file.metadata()?;
        if metadata.uid() != rustix::process::geteuid().as_raw() || metadata.mode() & 0o7177 != 0 {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "SSH host-key pins must be a private file owned by the runtime user",
            ));
        }
        let mut bytes = Vec::new();
        file.take(MAX_FILE_BYTES + 1).read_to_end(&mut bytes)?;
        if bytes.len() as u64 > MAX_FILE_BYTES {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "SSH host-key pins file exceeds size limit",
            ));
        }
        serde_json::from_slice(&bytes).map_err(|_| {
            io::Error::new(io::ErrorKind::InvalidData, "invalid SSH host-key pins file")
        })
    }

    pub(crate) fn for_authority(&self, authority: &str) -> Option<&[[u8; 32]]> {
        self.0.get(authority).map(Vec::as_slice)
    }
}

impl<'de> serde::Deserialize<'de> for SshHostPins {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct PinsVisitor;
        impl<'de> Visitor<'de> for PinsVisitor {
            type Value = SshHostPins;

            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("a mapping of normalized host:port to SHA256 host-key fingerprints")
            }

            fn visit_map<M: MapAccess<'de>>(self, mut map: M) -> Result<Self::Value, M::Error> {
                let mut pins = BTreeMap::new();
                while let Some((key, entries)) = map.next_entry::<String, Vec<String>>()? {
                    let host_port =
                        url::Url::parse(&format!("https://{key}/"))
                            .ok()
                            .and_then(|url| {
                                let host = url.host_str()?;
                                let port = url.port_or_known_default().filter(|p| *p != 0)?;
                                Some(format!("{host}:{port}"))
                            });
                    if host_port.as_ref() != Some(&key)
                        || entries.is_empty()
                        || pins.contains_key(&key)
                    {
                        return Err(M::Error::custom("invalid or duplicate SSH authority"));
                    }
                    let mut fingerprints = Vec::new();
                    for entry in entries {
                        let decoded = entry
                            .strip_prefix("SHA256:")
                            .and_then(|encoded| STANDARD_NO_PAD.decode(encoded).ok())
                            .and_then(|bytes| <[u8; 32]>::try_from(bytes).ok())
                            .ok_or_else(|| M::Error::custom("invalid SSH SHA256 fingerprint"))?;
                        if entry != format!("SHA256:{}", STANDARD_NO_PAD.encode(decoded))
                            || fingerprints.contains(&decoded)
                        {
                            return Err(M::Error::custom(
                                "noncanonical or duplicate SSH fingerprint",
                            ));
                        }
                        fingerprints.push(decoded);
                    }
                    pins.insert(key, fingerprints);
                }
                Ok(SshHostPins(pins))
            }
        }
        deserializer.deserialize_map(PinsVisitor)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pins_require_exact_authorities_and_unique_canonical_fingerprints() {
        let fingerprint = "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
        let another = format!("SHA256:{}", STANDARD_NO_PAD.encode([1; 32]));
        let json = format!(
            r#"{{"git.example:22":["{fingerprint}","{another}"],"[::1]:2200":["{fingerprint}"]}}"#
        );
        let pins: SshHostPins = serde_json::from_str(&json).unwrap();
        assert_eq!(
            pins.for_authority("git.example:22").unwrap(),
            &[[0; 32], [1; 32]]
        );
        assert!(pins.for_authority("git.example:2200").is_none());
        for json in [
            format!(r#"{{"GIT.example:22":["{fingerprint}"]}}"#),
            format!(r#"{{"git.example":["{fingerprint}"]}}"#),
            format!(r#"{{"git.example:022":["{fingerprint}"]}}"#),
            format!(r#"{{"git.example:0":["{fingerprint}"]}}"#),
            format!(r#"{{"git.example:22":["{fingerprint}="]}}"#),
            format!(r#"{{"git.example:22":["{fingerprint}","{fingerprint}"]}}"#),
            format!(r#"{{"git.example:22":["{fingerprint}"],"git.example:22":["{another}"]}}"#),
            r#"{"git.example:22":[]}"#.to_owned(),
        ] {
            assert!(
                serde_json::from_str::<SshHostPins>(&json).is_err(),
                "{json}"
            );
        }
    }
}
