use std::{io, path::Path};

const TARGET: u64 = 32768;
const SETTINGS: [&str; 2] = ["nf_conntrack_buckets", "nf_conntrack_max"];

fn read(path: &Path) -> io::Result<u64> {
    std::fs::read_to_string(path)?
        .trim()
        .parse()
        .map_err(io::Error::other)
}

fn raise_setting(
    mut read: impl FnMut() -> io::Result<u64>,
    mut write: impl FnMut(u64) -> io::Result<()>,
) -> io::Result<u64> {
    if read()? < TARGET {
        write(TARGET)?;
    }
    let actual = read()?;
    if actual < TARGET {
        return Err(io::Error::other(format!(
            "readback {actual} below floor {TARGET}"
        )));
    }
    Ok(actual)
}

fn raise_at(root: &Path, warnings: &mut Vec<String>) -> [Option<u64>; 2] {
    // Resize the hash table before admitting more entries. Failures are independent.
    SETTINGS.map(|name| {
        let path = root.join(name);
        match raise_setting(
            || read(&path),
            |value| std::fs::write(&path, format!("{value}\n")),
        ) {
            Ok(value) => Some(value),
            Err(error) => {
                warnings.push(format!("conntrack budget: {name}: {error}"));
                read(&path).ok()
            }
        }
    })
}

pub(super) fn raise(warnings: &mut Vec<String>) -> [Option<u64>; 2] {
    raise_at(Path::new("/proc/sys/net/netfilter"), warnings)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fixed_floor_only_writes_lower_values_and_reads_back() {
        for initial in [3584, TARGET, 65536] {
            let value = std::cell::Cell::new(initial);
            let writes = std::cell::Cell::new(0);
            let reads = std::cell::Cell::new(0);
            let actual = raise_setting(
                || {
                    reads.set(reads.get() + 1);
                    Ok(value.get())
                },
                |v| {
                    writes.set(writes.get() + 1);
                    value.set(v);
                    Ok(())
                },
            )
            .unwrap();
            assert_eq!(actual, initial.max(TARGET));
            assert_eq!(writes.get(), u32::from(initial < TARGET));
            assert_eq!(reads.get(), 2);
        }
    }

    #[test]
    fn failed_write_and_inadequate_readback_are_errors() {
        let error = raise_setting(
            || Ok(3584),
            |_| Err(io::Error::from(io::ErrorKind::PermissionDenied)),
        )
        .unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::PermissionDenied);
        assert!(raise_setting(|| Ok(3584), |_| Ok(()))
            .unwrap_err()
            .to_string()
            .contains("readback 3584 below floor 32768"));
        let mut reads = 0;
        assert!(raise_setting(
            || {
                reads += 1;
                if reads == 1 {
                    Ok(3584)
                } else {
                    Err(io::Error::from(io::ErrorKind::NotFound))
                }
            },
            |_| Ok(())
        )
        .is_err());
    }

    #[test]
    fn file_budgets_preserve_higher_values() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join(SETTINGS[0]), "3584\n").unwrap();
        std::fs::write(dir.path().join(SETTINGS[1]), "65536\n").unwrap();
        let mut warnings = vec![];
        assert_eq!(
            raise_at(dir.path(), &mut warnings),
            [Some(TARGET), Some(65536)]
        );
        assert!(warnings.is_empty());
        assert_eq!(read(&dir.path().join(SETTINGS[0])).unwrap(), TARGET);
        assert_eq!(read(&dir.path().join(SETTINGS[1])).unwrap(), 65536);
    }

    #[test]
    fn missing_and_malformed_settings_warn_independently_in_bucket_order() {
        let dir = tempfile::tempdir().unwrap();
        let mut warnings = vec![];
        assert_eq!(raise_at(dir.path(), &mut warnings), [None, None]);
        assert_eq!(warnings.len(), 2);
        assert!(warnings[0].contains(SETTINGS[0]));
        assert!(warnings[1].contains(SETTINGS[1]));
        for failed in 0..2 {
            warnings.clear();
            for (i, name) in SETTINGS.iter().enumerate() {
                std::fs::write(
                    dir.path().join(name),
                    if i == failed { "invalid" } else { "3584" },
                )
                .unwrap();
            }
            let actual = raise_at(dir.path(), &mut warnings);
            assert_eq!(actual[failed], None);
            assert_eq!(actual[1 - failed], Some(TARGET));
            assert_eq!(warnings.len(), 1);
            assert!(warnings[0].contains(SETTINGS[failed]));
        }
    }
}
