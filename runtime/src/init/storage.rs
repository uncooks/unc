use super::{banner::Boot, checked, mounts, system_command, INIT_COMMAND_TIMEOUT};
use crate::timing::DeadlineCommand;
use std::{io, os::unix::fs::FileTypeExt, path::Path};

/// Header label and subsystem every unc LUKS2 format carries. A tokenless
/// header bearing both is unc's own interrupted format; anything else is not
/// unc's to wipe.
pub(super) const LUKS_LABEL: &str = "unc-store";
pub(super) const LUKS_SUBSYSTEM: &str = "unc";
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Device {
    Blank,
    Ext4,
    LuksToken,
    LuksInterrupted,
    LuksForeign,
    Other,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Action {
    FormatPlain,
    FormatLuks,
    MountPlain,
    OpenLuks,
    RefusePlain,
    Reject,
}
pub(super) fn decide(device: Device, encrypted: bool) -> Action {
    match device {
        Device::Blank | Device::LuksInterrupted => {
            if encrypted {
                Action::FormatLuks
            } else {
                Action::FormatPlain
            }
        }
        Device::Ext4 if encrypted => Action::RefusePlain,
        Device::Ext4 => Action::MountPlain,
        Device::LuksToken => Action::OpenLuks,
        Device::LuksForeign | Device::Other => Action::Reject,
    }
}
#[derive(Debug, Default, PartialEq, Eq)]
pub(super) struct Signature {
    pub(super) kind: String,
    label: Option<String>,
    subsystem: Option<String>,
}
pub(super) fn classify(signature: &Signature, has_token: bool) -> Device {
    match signature.kind.as_str() {
        "" => Device::Blank,
        "ext4" => Device::Ext4,
        "crypto_LUKS" if has_token => Device::LuksToken,
        "crypto_LUKS"
            if signature.label.as_deref() == Some(LUKS_LABEL)
                && signature.subsystem.as_deref() == Some(LUKS_SUBSYSTEM) =>
        {
            Device::LuksInterrupted
        }
        "crypto_LUKS" => Device::LuksForeign,
        _ => Device::Other,
    }
}
pub(super) fn require_block(device: &Path) -> io::Result<()> {
    if !std::fs::metadata(device)?.file_type().is_block_device() {
        return Err(io::Error::other("store is not a block device"));
    }
    Ok(())
}
fn signature_fields(export: &str) -> io::Result<Signature> {
    // A partition table is not a blank raw store, even when TYPE is absent.
    if export.lines().any(|line| line.starts_with("PTTYPE=")) {
        return Ok(Signature {
            kind: "partition-table".into(),
            ..Signature::default()
        });
    }
    let field = |name: &str| {
        export
            .lines()
            .find_map(|line| line.strip_prefix(name)?.strip_prefix('='))
            .filter(|value| !value.is_empty())
            .map(str::to_owned)
    };
    Ok(Signature {
        kind: field("TYPE").ok_or_else(|| io::Error::other("unrecognized store signature"))?,
        label: field("LABEL"),
        subsystem: field("SUBSYSTEM"),
    })
}
pub(super) fn fs_type(device: &Path) -> io::Result<Signature> {
    let out = system_command("blkid")?
        .args(["-p", "-o", "export"])
        .arg(device)
        .deadline_output(INIT_COMMAND_TIMEOUT)?;
    let fields = String::from_utf8(out.stdout).map_err(io::Error::other)?;
    if out.status.code() == Some(2) && fields.trim().is_empty() {
        return Ok(Signature::default());
    }
    // Operational failures and ambiguous signatures must never trigger mkfs.
    if !out.status.success() {
        return Err(io::Error::other("store signature probe failed"));
    }
    signature_fields(&fields)
}
pub(super) fn mkfs(device: &Path) -> io::Result<()> {
    checked(
        system_command("mkfs.ext4")?
            .args(["-F", "-L", "unc-store"])
            .arg(device),
    )
}
pub(super) fn mount_store(
    device: &Path,
    boot: &mut Boot,
    dek: Option<&[u8]>,
    mut opened: Option<&mut super::luks::OpenedStore>,
) -> io::Result<()> {
    let store = Path::new("/mnt/unc-store");
    std::fs::create_dir_all(store)?;
    if !mounts::mounted(store)? {
        if let Some(opened) = opened.as_deref_mut() {
            opened.track_mount("/mnt/unc-store");
        }
        checked(
            system_command("mount")?
                .args(["-o", "noatime"])
                .arg(device)
                .arg(store),
        )?;
    }
    if let Some(dek) = dek {
        if let Err(error) = super::luks::grow(dek) {
            boot.warnings
                .push(format!("online crypt mapping grow: {error}"));
        }
    }
    if let Err(error) =
        system_command("resize2fs").and_then(|mut command| checked(command.arg(device)))
    {
        boot.warnings
            .push(format!("online filesystem grow: {error}"));
    }
    for (source, target) in [
        ("docker", "/var/lib/docker"),
        ("home", "/home"),
        ("tmp", "/tmp"),
    ] {
        let source = store.join(source);
        std::fs::create_dir_all(&source)?;
        std::fs::create_dir_all(target)?;
        if target == "/tmp" {
            for entry in std::fs::read_dir(&source)? {
                let entry = entry?;
                if entry.file_type()?.is_dir() {
                    std::fs::remove_dir_all(entry.path())?;
                } else {
                    std::fs::remove_file(entry.path())?;
                }
            }
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&source, std::fs::Permissions::from_mode(0o1777))?;
        }
        if !mounts::mounted(Path::new(target))? {
            if let Some(opened) = opened.as_deref_mut() {
                opened.track_mount(target);
            }
            checked(
                system_command("mount")?
                    .arg("--bind")
                    .arg(&source)
                    .arg(target),
            )?;
        }
    }
    std::fs::create_dir_all("/home/unc")?;
    let name = std::env::var("RUN_AS_USER").unwrap_or_else(|_| "unc".into());
    let user = nix::unistd::User::from_name(&name)
        .map_err(io::Error::other)?
        .ok_or_else(|| io::Error::other("RUN_AS_USER not found"))?;
    checked(
        system_command("chown")?
            .arg(format!("{}:{}", user.uid, user.gid))
            .arg("/home/unc"),
    )
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn store_decision_table() {
        for encrypted in [false, true] {
            for state in [Device::Blank, Device::LuksInterrupted] {
                assert_eq!(
                    decide(state, encrypted),
                    if encrypted {
                        Action::FormatLuks
                    } else {
                        Action::FormatPlain
                    }
                );
            }
            assert_eq!(
                decide(Device::Ext4, encrypted),
                if encrypted {
                    Action::RefusePlain
                } else {
                    Action::MountPlain
                }
            );
            assert_eq!(decide(Device::LuksToken, encrypted), Action::OpenLuks);
            assert_eq!(decide(Device::LuksForeign, encrypted), Action::Reject);
            assert_eq!(decide(Device::Other, encrypted), Action::Reject);
        }
    }
    #[test]
    fn only_a_unc_marked_tokenless_header_counts_as_interrupted() {
        let luks = |extra: &str| {
            signature_fields(&format!(
                "DEVNAME=/dev/vdb\nVERSION=2\n{extra}TYPE=crypto_LUKS\n"
            ))
            .unwrap()
        };
        let marked = luks("LABEL=unc-store\nSUBSYSTEM=unc\n");
        assert_eq!(classify(&marked, false), Device::LuksInterrupted);
        assert_eq!(classify(&marked, true), Device::LuksToken);
        assert_eq!(classify(&luks(""), true), Device::LuksToken);
        for foreign in [
            "",
            "LABEL=unc-store\n",
            "SUBSYSTEM=unc\n",
            "LABEL=data\nSUBSYSTEM=unc\n",
            "LABEL=unc-store\nSUBSYSTEM=other\n",
            "LABEL=\nSUBSYSTEM=\n",
        ] {
            assert_eq!(
                classify(&luks(foreign), false),
                Device::LuksForeign,
                "{foreign}"
            );
        }
        let probe = |export: &str| classify(&signature_fields(export).unwrap(), false);
        assert_eq!(classify(&Signature::default(), false), Device::Blank);
        assert_eq!(probe("TYPE=ext4\nLABEL=unc-store\n"), Device::Ext4);
        assert_eq!(probe("TYPE=xfs\n"), Device::Other);
        assert_eq!(probe("PTTYPE=gpt\nTYPE=crypto_LUKS\n"), Device::Other);
    }
    #[test]
    fn partition_tables_and_unknown_signatures_are_not_blank() {
        let kind = |export: &str| signature_fields(export).unwrap().kind;
        assert_eq!(kind("DEVNAME=/dev/vdb\nPTTYPE=gpt\n"), "partition-table");
        assert_eq!(kind("PTTYPE=dos\nTYPE=ext4\n"), "partition-table");
        assert!(signature_fields("DEVNAME=/dev/vdb\nUNKNOWN=1").is_err());
        assert!(signature_fields("DEVNAME=/dev/vdb\nTYPE=\n").is_err());
        assert_eq!(kind("DEVNAME=/dev/vdb\nTYPE=ext4\n"), "ext4");
        assert_eq!(
            kind("DEVNAME=/dev/vdb\nPART_ENTRY_TYPE=x\nTYPE=ext4\n"),
            "ext4"
        );
    }
    #[test]
    fn real_probe_distinguishes_blank_and_ext4() {
        if system_command("blkid").is_err() || system_command("mkfs.ext4").is_err() {
            return;
        }
        let image = tempfile::NamedTempFile::new().unwrap();
        image.as_file().set_len(16 * 1024 * 1024).unwrap();
        assert_eq!(fs_type(image.path()).unwrap(), Signature::default());
        mkfs(image.path()).unwrap();
        assert_eq!(fs_type(image.path()).unwrap().kind, "ext4");
    }
    #[test]
    fn reject_non_block_device() {
        let file = tempfile::NamedTempFile::new().unwrap();
        assert!(require_block(file.path()).is_err());
        assert!(require_block(Path::new("/no/store/here")).is_err());
    }
}
