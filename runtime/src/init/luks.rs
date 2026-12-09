//! LUKS2 store key custody and cryptsetup orchestration.
use super::{banner::Boot, checked, storage, system_command, INIT_STORAGE_TIMEOUT};
use crate::kbs::{bootstrap::Admission, client::KeyStatus, envelope};
use crate::timing::DeadlineCommand;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use std::{
    io,
    os::unix::fs::{FileTypeExt, MetadataExt},
    path::{Path, PathBuf},
    process::{Command, Stdio},
};
use zeroize::Zeroizing;

const INFO: &[u8] = b"unc/volume-dek/v1";
const MAPPER: &str = "unc-store";
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Token {
    #[serde(rename = "type")]
    kind: String,
    keyslots: Vec<String>,
    v: u8,
    kid: String,
    enc: String,
    ct: String,
}
impl Token {
    fn validate(&self) -> io::Result<()> {
        if self.kind != "unc-hpke-dek"
            || self.v != 1
            || self.keyslots != ["0"]
            || self.kid.is_empty()
            || self.kid.len() > crate::kbs::bootstrap::MAX_STORE_KID_BYTES
        {
            return Err(io::Error::other("invalid unc LUKS token"));
        }
        Ok(())
    }
}
fn aad(kid: &str, uuid: &str) -> io::Result<Vec<u8>> {
    let mut out = Vec::new();
    for part in [kid, uuid] {
        out.extend_from_slice(
            &u32::try_from(part.len())
                .map_err(io::Error::other)?
                .to_be_bytes(),
        );
        out.extend_from_slice(part.as_bytes());
    }
    Ok(out)
}
fn wrap(kid: &str, uuid: &str, public: &[u8; 32], dek: &[u8]) -> io::Result<Token> {
    let (enc, ct) =
        envelope::seal(public, dek, INFO, &aad(kid, uuid)?).map_err(io::Error::other)?;
    Ok(Token {
        kind: "unc-hpke-dek".into(),
        keyslots: vec!["0".into()],
        v: 1,
        kid: kid.into(),
        enc,
        ct,
    })
}
fn unwrap(token: &Token, uuid: &str, admission: &Admission) -> io::Result<Zeroizing<Vec<u8>>> {
    token.validate()?;
    let key = admission
        .account_keys
        .get(&token.kid)
        .filter(|key| key.account_id == admission.account_id)
        .ok_or_else(|| io::Error::other("LUKS token kid not released"))?;
    let dek = envelope::open(
        &*key.private,
        &token.enc,
        &token.ct,
        INFO,
        &aad(&token.kid, uuid)?,
    )
    .map_err(|_| io::Error::other("cannot unwrap store DEK"))?;
    if dek.len() != 64 {
        return Err(io::Error::other("invalid store DEK length"));
    }
    Ok(dek)
}
fn crypt(args: &[&str]) -> io::Result<Command> {
    let mut command = system_command("cryptsetup")?;
    command.arg("--batch-mode").args(args);
    Ok(command)
}
fn keyed(command: &mut Command, input: &[u8]) -> io::Result<()> {
    // A sealed memory-only descriptor feeds secrets through stdin without a
    // potentially blocked pipe writer or a persistent plaintext key file.
    let input = super::spawn::memfd(input)?;
    let status = command
        .stdin(input)
        .stdout(Stdio::null())
        .deadline_status(INIT_STORAGE_TIMEOUT)?;
    if !status.success() {
        return Err(io::Error::other(format!(
            "cryptsetup operation failed ({status})"
        )));
    }
    Ok(())
}
fn uuid(device: &Path) -> io::Result<String> {
    let out = crypt(&["luksUUID"])?
        .arg(device)
        .deadline_output(INIT_STORAGE_TIMEOUT)?;
    if !out.status.success() {
        return Err(io::Error::other("cannot read LUKS UUID"));
    }
    let value = String::from_utf8(out.stdout).map_err(io::Error::other)?;
    let value = value.trim();
    uuid::Uuid::parse_str(value).map_err(|_| io::Error::other("invalid LUKS UUID"))?;
    Ok(value.into())
}
struct IdentifiedToken {
    id: u32,
    token: Token,
}
impl std::ops::Deref for IdentifiedToken {
    type Target = Token;
    fn deref(&self) -> &Token {
        &self.token
    }
}
fn metadata_token(value: serde_json::Value) -> io::Result<Option<IdentifiedToken>> {
    let tokens = value
        .get("tokens")
        .and_then(|v| v.as_object())
        .ok_or_else(|| io::Error::other("invalid LUKS2 token metadata"))?;
    let mut selected = None;
    for (id, value) in tokens.iter().filter(|(_, v)| v["type"] == "unc-hpke-dek") {
        if selected.is_some() {
            return Err(io::Error::other("multiple unc LUKS tokens"));
        }
        let token: Token = serde_json::from_value(value.clone())
            .map_err(|_| io::Error::other("invalid unc LUKS token"))?;
        token.validate()?;
        let id = id
            .parse::<u32>()
            .map_err(|_| io::Error::other("invalid token id"))?;
        selected = Some(IdentifiedToken { id, token });
    }
    Ok(selected)
}
fn read_token(device: &Path) -> io::Result<Option<IdentifiedToken>> {
    let out = crypt(&["luksDump", "--dump-json-metadata"])?
        .arg(device)
        .deadline_output(INIT_STORAGE_TIMEOUT)?;
    if !out.status.success() {
        return Err(io::Error::other("not a readable LUKS2 header"));
    }
    metadata_token(
        serde_json::from_slice(&out.stdout)
            .map_err(|_| io::Error::other("invalid LUKS2 metadata"))?,
    )
}
fn dm_control() -> io::Result<()> {
    std::fs::create_dir_all("/dev/mapper")?;
    let path = c"/dev/mapper/control";
    if !Path::new("/dev/mapper/control").exists()
        && unsafe { libc::mknod(path.as_ptr(), libc::S_IFCHR | 0o600, libc::makedev(10, 236)) } != 0
    {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}
/// Owns only the mapping and mounts created during this boot. A successful
/// workload spawn transfers their lifetime to the guest instead of this guard.
pub(super) struct OpenedStore {
    mounts: Vec<&'static str>,
    armed: bool,
}
impl OpenedStore {
    pub(super) fn track_mount(&mut self, path: &'static str) {
        self.mounts.push(path);
    }
    pub(super) fn disarm(mut self) {
        self.armed = false;
    }
}
impl Drop for OpenedStore {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        for path in self.mounts.iter().rev() {
            // A mount helper may fail after the mount syscall succeeds.
            // Register attempts in advance and inspect before undoing them.
            match super::mounts::mounted(Path::new(path)) {
                Ok(false) => continue,
                Ok(true) => (),
                Err(error) => eprintln!("unc-init: store cleanup inspect {path}: {error}"),
            }
            let name = std::ffi::CString::new(*path).expect("static mount path");
            if unsafe { libc::umount2(name.as_ptr(), 0) } != 0 {
                eprintln!(
                    "unc-init: store cleanup unmount {path}: {}",
                    io::Error::last_os_error()
                );
            }
        }
        if let Err(error) = crypt(&["close", MAPPER]).and_then(|mut cmd| checked(&mut cmd)) {
            eprintln!("unc-init: store cleanup close: {error}");
        }
    }
}

// Linux uapi/linux/dm-ioctl.h, interface version 4.
const DM_IOCTL_SIZE: usize = 312;
const DM_SPEC_SIZE: usize = 40;
const DM_UUID: std::ops::Range<usize> = 176..305;
const DM_STATUS_TABLE_FLAG: u32 = 1 << 4;
const DM_BUFFER_FULL_FLAG: u32 = 1 << 8;
const DM_SECURE_DATA_FLAG: u32 = 1 << 15;
const DM_TABLE_STATUS: u32 = (3 << 30) | ((DM_IOCTL_SIZE as u32) << 16) | (0xfd << 8) | 12;

/// One kernel device-mapper table, borrowed from the ioctl reply buffer.
/// `params` can carry key material and must never be logged.
#[derive(Debug, PartialEq)]
struct Mapping<'a> {
    uuid: &'a str,
    target: &'a str,
    params: &'a str,
}
fn u32_at(buf: &[u8], at: usize) -> u32 {
    u32::from_ne_bytes(buf[at..at + 4].try_into().expect("four bytes"))
}
fn c_str(bytes: &[u8]) -> io::Result<&str> {
    let end = bytes
        .iter()
        .position(|b| *b == 0)
        .ok_or_else(|| io::Error::other("store mapping mismatch: unterminated dm field"))?;
    std::str::from_utf8(&bytes[..end])
        .map_err(|_| io::Error::other("store mapping mismatch: invalid dm field"))
}
fn table_request(buf: &mut [u8]) {
    for (i, part) in [4u32, 0, 0].into_iter().enumerate() {
        buf[i * 4..i * 4 + 4].copy_from_slice(&part.to_ne_bytes());
    }
    let size = u32::try_from(buf.len()).expect("dm buffer fits u32");
    buf[12..16].copy_from_slice(&size.to_ne_bytes());
    buf[16..20].copy_from_slice(&(DM_IOCTL_SIZE as u32).to_ne_bytes());
    buf[28..32].copy_from_slice(&(DM_STATUS_TABLE_FLAG | DM_SECURE_DATA_FLAG).to_ne_bytes());
    buf[48..48 + MAPPER.len()].copy_from_slice(MAPPER.as_bytes());
}
fn decode_table(reply: &[u8]) -> io::Result<Mapping<'_>> {
    let invalid = || io::Error::other("store mapping mismatch: invalid dm table reply");
    if reply.len() < DM_IOCTL_SIZE {
        return Err(invalid());
    }
    if u32_at(reply, 28) & DM_BUFFER_FULL_FLAG != 0 {
        return Err(io::Error::other(
            "store mapping mismatch: dm table exceeds buffer",
        ));
    }
    if u32_at(reply, 20) != 1 {
        return Err(io::Error::other(
            "store mapping mismatch: expected exactly one target",
        ));
    }
    let start = usize::try_from(u32_at(reply, 16)).map_err(|_| invalid())?;
    let end = usize::try_from(u32_at(reply, 12))
        .map_err(|_| invalid())?
        .min(reply.len());
    let data = reply
        .get(start..end)
        .filter(|data| data.len() > DM_SPEC_SIZE)
        .ok_or_else(invalid)?;
    Ok(Mapping {
        uuid: c_str(&reply[DM_UUID])?,
        target: c_str(&data[24..DM_SPEC_SIZE])?,
        params: c_str(&data[DM_SPEC_SIZE..])?,
    })
}
/// Reads the `unc-store` table from the kernel, independent of which device
/// nodes this container's `/dev` has. `None` when no such mapping exists.
fn read_table(buf: &mut [u8]) -> io::Result<Option<Mapping<'_>>> {
    let control = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open("/dev/mapper/control")?;
    table_request(buf);
    let rc = unsafe {
        libc::ioctl(
            std::os::fd::AsRawFd::as_raw_fd(&control),
            DM_TABLE_STATUS as _,
            buf.as_mut_ptr(),
        )
    };
    if rc != 0 {
        let error = io::Error::last_os_error();
        return match error.raw_os_error() {
            Some(libc::ENXIO) => Ok(None),
            _ => Err(error),
        };
    }
    decode_table(buf).map(Some)
}
/// The backing `major:minor` of a dm-crypt table:
/// `<cipher> <key> <iv_offset> <device> <offset> [<#opts> <opts>...]`.
fn crypt_backing(params: &str) -> io::Result<libc::dev_t> {
    let invalid = || io::Error::other("store mapping mismatch: invalid crypt table");
    let fields: Vec<_> = params.split_ascii_whitespace().collect();
    if fields.len() < 5 {
        return Err(invalid());
    }
    let number = |part: &str| {
        (!part.is_empty() && part.bytes().all(|b| b.is_ascii_digit()))
            .then(|| part.parse::<u32>().ok())
            .flatten()
            .ok_or_else(invalid)
    };
    let (major, minor) = fields[3].split_once(':').ok_or_else(invalid)?;
    Ok(libc::makedev(number(major)?, number(minor)?))
}
fn mapping_uuid(luks_uuid: &str) -> String {
    format!("CRYPT-LUKS2-{}-{MAPPER}", luks_uuid.replace('-', ""))
}
/// A stale mapping is ours only if it is dm-crypt over the configured device
/// with the dm UUID cryptsetup derives from that device's LUKS2 header.
fn check_mapping(
    mapping: &Mapping,
    device: libc::dev_t,
    luks_uuid: impl FnOnce() -> io::Result<String>,
) -> io::Result<()> {
    if mapping.target != "crypt" {
        return Err(io::Error::other(
            "store mapping mismatch: not a crypt mapping",
        ));
    }
    same_device(device, crypt_backing(mapping.params)?)?;
    let expected = luks_uuid()
        .map_err(|error| io::Error::other(format!("store mapping mismatch: {error}")))?;
    if mapping.uuid != mapping_uuid(&expected) {
        return Err(io::Error::other(format!(
            "store mapping mismatch: dm uuid {}",
            mapping.uuid
        )));
    }
    Ok(())
}
fn device_number(device: &Path) -> io::Result<libc::dev_t> {
    let metadata = std::fs::metadata(device)?;
    if !metadata.file_type().is_block_device() {
        return Err(io::Error::other("not a block device"));
    }
    Ok(metadata.rdev())
}
fn same_device(expected: libc::dev_t, actual: libc::dev_t) -> io::Result<()> {
    let number = |dev| (libc::major(dev), libc::minor(dev));
    if number(expected) != number(actual) {
        let (major, minor) = number(actual);
        let (want_major, want_minor) = number(expected);
        return Err(io::Error::other(format!(
            "store mapping mismatch: backing {major}:{minor}, expected {want_major}:{want_minor}"
        )));
    }
    Ok(())
}
fn close_stale(device: &Path) -> io::Result<()> {
    let mut buf = Zeroizing::new(vec![0u8; 16 * 1024]);
    let Some(mapping) = read_table(&mut buf).map_err(|error| {
        io::Error::other(format!(
            "store mapping mismatch: cannot inspect mapping: {error}"
        ))
    })?
    else {
        return Ok(());
    };
    check_mapping(&mapping, device_number(device)?, || uuid(device))?;
    checked(&mut crypt(&["close", MAPPER])?)
        .map_err(|error| io::Error::other(format!("store mapping busy: {error}")))
}

/// Only a runtime admission provides keys to encrypt a fresh store.
fn encrypt_fresh(admission: Option<&Admission>, requested: bool) -> bool {
    requested && admission.is_some()
}
fn active_key(admission: &Admission) -> io::Result<(&str, &crate::kbs::key_store::AccountKey)> {
    let mut keys = admission.account_keys.iter().filter(|(_, key)| {
        key.account_id == admission.account_id && key.status == KeyStatus::Active
    });
    let key = keys
        .next()
        .ok_or_else(|| io::Error::other("no active account key for encrypted store"))?;
    if keys.next().is_some() {
        return Err(io::Error::other("ambiguous active store account key"));
    }
    if key.0.len() > crate::kbs::bootstrap::MAX_STORE_KID_BYTES {
        return Err(io::Error::other("store kid too long"));
    }
    Ok(key)
}
/// The marker lets a later boot tell its own interrupted format, a header
/// without the token, from a LUKS2 volume unc never created.
fn format_args() -> [&'static str; 15] {
    [
        "luksFormat",
        "--type",
        "luks2",
        "--label",
        storage::LUKS_LABEL,
        "--subsystem",
        storage::LUKS_SUBSYSTEM,
        "--key-file",
        "-",
        "--key-slot",
        "0",
        "--pbkdf",
        "pbkdf2",
        "--pbkdf-force-iterations",
        "1000",
    ]
}
fn format(
    device: &Path,
    admission: &Admission,
) -> io::Result<(Zeroizing<Vec<u8>>, IdentifiedToken)> {
    let (kid, key) = active_key(admission)?;
    let mut dek = Zeroizing::new(vec![0; 64]);
    rand::rng().fill_bytes(&mut dek);
    keyed(crypt(&format_args())?.arg(device), &dek)?;
    let token = wrap(kid, &uuid(device)?, &key.public, &dek)?;
    let json = serde_json::to_vec(&token).map_err(io::Error::other)?;
    keyed(
        crypt(&[
            "token",
            "import",
            "--token-id",
            "0",
            "--json-file",
            "-",
            "--key-slot",
            "0",
        ])?
        .arg(device),
        &json,
    )?;
    Ok((dek, IdentifiedToken { id: 0, token }))
}

fn replacement_args(id: u32) -> Vec<String> {
    [
        "token",
        "import",
        "--token-id",
        &id.to_string(),
        "--token-replace",
        "--json-file",
        "-",
    ]
    .into_iter()
    .map(String::from)
    .collect()
}
fn replacement_command(device: &Path, id: u32) -> io::Result<Command> {
    let args = replacement_args(id);
    let args: Vec<_> = args.iter().map(String::as_str).collect();
    let mut command = crypt(&args)?;
    command.arg(device);
    Ok(command)
}
fn verify_replacement(
    persisted: &IdentifiedToken,
    id: u32,
    kid: &str,
    uuid: &str,
    admission: &Admission,
    dek: &[u8],
) -> io::Result<()> {
    persisted.validate()?;
    if persisted.id != id || persisted.kid != kid || &**unwrap(persisted, uuid, admission)? != dek {
        return Err(io::Error::other("unverified store token replacement"));
    }
    Ok(())
}
fn rewrap(
    device: &Path,
    token: &IdentifiedToken,
    dek: &[u8],
    admission: &Admission,
) -> io::Result<Option<String>> {
    let (kid, key) = active_key(admission)?;
    if token.kid == kid {
        return Ok(None);
    }
    let uuid = uuid(device)?;
    let replacement = wrap(kid, &uuid, &key.public, dek)?;
    replacement.validate()?;
    let json = serde_json::to_vec(&replacement).map_err(io::Error::other)?;
    keyed(&mut replacement_command(device, token.id)?, &json)?;
    let persisted =
        read_token(device)?.ok_or_else(|| io::Error::other("missing replaced store token"))?;
    verify_replacement(&persisted, token.id, kid, &uuid, admission, dek)?;
    Ok(Some(kid.into()))
}

fn report_rewrap(old_kid: &str, outcome: io::Result<Option<String>>, boot: &mut Boot) {
    let kid = match outcome {
        Ok(Some(kid)) => kid,
        Ok(None) => old_kid.into(),
        Err(_) => {
            boot.warnings
                .push("store token re-wrap unverified; reporting old kid".into());
            old_kid.into()
        }
    };
    boot.store_report = crate::kbs::bootstrap::StoreReport {
        encrypted: true,
        token_kid: Some(kid),
    };
}

pub(super) fn prepare(
    device: &Path,
    admission: Option<&Admission>,
    requested: bool,
    boot: &mut Boot,
) -> io::Result<Option<OpenedStore>> {
    use storage::{Action, Device};
    storage::require_block(device)?;
    let signature = storage::fs_type(device)?;
    let token = if signature.kind == "crypto_LUKS" {
        read_token(device)?
    } else {
        None
    };
    let state = storage::classify(&signature, token.is_some());
    let action = storage::decide(state, encrypt_fresh(admission, requested));
    match action {
        Action::Reject if state == Device::LuksForeign => Err(io::Error::other(
            "store holds a LUKS2 volume without the unc token or marker; refusing to wipe it",
        )),
        Action::Reject => Err(io::Error::other("unsupported store signature")),
        Action::RefusePlain => Err(io::Error::other(
            "plain ext4 store while encryption is required: recreate the store or set UNC_STORE_ENCRYPTION=plain",
        )),
        Action::FormatPlain | Action::MountPlain => {
            if action == Action::FormatPlain {
                if state == Device::LuksInterrupted {
                    checked(system_command("wipefs")?.arg("--all").arg(device))?;
                }
                storage::mkfs(device)?;
            }
            boot.store = "plain".into();
            storage::mount_store(device, boot, None, None)?;
            Ok(None)
        }
        Action::FormatLuks | Action::OpenLuks => {
            let admission = admission
                .ok_or_else(|| io::Error::other("encrypted store requires account admission"))?;
            dm_control()?;
            close_stale(device)?;
            let (dek, token) = if action == Action::FormatLuks {
                format(device, admission)?
            } else {
                let token = token.ok_or_else(|| io::Error::other("missing store token"))?;
                (unwrap(&token, &uuid(device)?, admission)?, token)
            };
            // Discards return freed blocks to the backing zvol. A fresh format
            // persists the flag in the LUKS2 header, so every open carries it.
            let mut open = crypt(&[
                "open",
                "--type",
                "luks2",
                "--allow-discards",
                "--key-file",
                "-",
                "--key-slot",
                "0",
            ])?;
            if action == Action::FormatLuks {
                open.arg("--persistent");
            }
            keyed(open.arg(device).arg(MAPPER), &dek).map_err(|e| {
                io::Error::other(format!(
                    "dm-crypt open failed (check guest dm_crypt support): {e}"
                ))
            })?;
            report_rewrap(
                &token.kid,
                rewrap(device, &token, &dek, admission),
                boot,
            );
            let mut opened = OpenedStore {
                mounts: Vec::new(),
                armed: true,
            };
            let mapper = PathBuf::from("/dev/mapper").join(MAPPER);
            match storage::fs_type(&mapper)?.kind.as_str() {
                "" => storage::mkfs(&mapper)?,
                "ext4" => (),
                _ => {
                    return Err(io::Error::other(
                        "unsupported filesystem inside encrypted store",
                    ))
                }
            }
            boot.store = if action == Action::FormatLuks {
                "luks2 formatted".into()
            } else {
                format!("luks2 opened kid={}", token.kid)
            };
            storage::mount_store(&mapper, boot, Some(&dek), Some(&mut opened))?;
            Ok(Some(opened))
        }
    }
}
pub(super) fn grow(dek: &[u8]) -> io::Result<()> {
    keyed(&mut crypt(&["resize", MAPPER, "--key-file", "-"])?, dek)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::kbs::{bootstrap::RuntimeKeypair, key_store::AccountKeyStore};
    const UUID: &str = "9b321959-1ff2-4f8b-b644-09ebd1f9bcb8";
    const DM_UUID: &str = "CRYPT-LUKS2-9b3219591ff24f8bb64409ebd1f9bcb8-unc-store";
    const PARAMS: &str = "aes-xts-plain64 :64:logon:cryptsetup:9b321959-d0 0 254:0 32768";
    fn reply(targets: u32, flags: u32, uuid: &str, target: &str, params: &str) -> Vec<u8> {
        let mut buf = vec![0u8; 1024];
        table_request(&mut buf);
        buf[20..24].copy_from_slice(&targets.to_ne_bytes());
        buf[28..32].copy_from_slice(&flags.to_ne_bytes());
        buf[176..176 + uuid.len()].copy_from_slice(uuid.as_bytes());
        let spec = DM_IOCTL_SIZE;
        buf[spec + 24..spec + 24 + target.len()].copy_from_slice(target.as_bytes());
        let at = spec + DM_SPEC_SIZE;
        buf[at..at + params.len()].copy_from_slice(params.as_bytes());
        buf
    }
    #[test]
    fn unverified_import_or_readback_reports_old_generation() {
        for message in ["import failed", "verify failed"] {
            let mut boot = Boot::new(super::super::Mode::Kata);
            report_rewrap("old", Err(io::Error::other(message)), &mut boot);
            assert_eq!(boot.store_report.token_kid.as_deref(), Some("old"));
            assert_eq!(boot.warnings.len(), 1);
        }
        let mut boot = Boot::new(super::super::Mode::Kata);
        report_rewrap("old", Ok(Some("new".into())), &mut boot);
        assert_eq!(boot.store_report.token_kid.as_deref(), Some("new"));
        assert!(boot.warnings.is_empty());
    }
    #[test]
    fn retiring_token_replacement_verifies_dek_id_and_binding() {
        let mut keys = AccountKeyStore::default();
        keys.insert_released(
            "account".into(),
            "old".into(),
            KeyStatus::Retiring,
            Zeroizing::new([31; 32]),
        )
        .unwrap();
        keys.insert_released(
            "account".into(),
            "new".into(),
            KeyStatus::Active,
            Zeroizing::new([32; 32]),
        )
        .unwrap();
        let admitted = admission("account", keys);
        let dek = vec![99; 64];
        let old = wrap(
            "old",
            "uuid",
            &admitted.account_keys.get("old").unwrap().public,
            &dek,
        )
        .unwrap();
        assert_eq!(&**unwrap(&old, "uuid", &admitted).unwrap(), &dek);
        let new = wrap(
            "new",
            "uuid",
            &admitted.account_keys.get("new").unwrap().public,
            &dek,
        )
        .unwrap();
        let persisted = metadata_token(serde_json::json!({"tokens":{"7":new}}))
            .unwrap()
            .unwrap();
        verify_replacement(&persisted, 7, "new", "uuid", &admitted, &dek).unwrap();
        assert!(verify_replacement(&persisted, 0, "new", "uuid", &admitted, &dek).is_err());
        assert!(verify_replacement(&persisted, 7, "new", "other", &admitted, &dek).is_err());
        assert!(verify_replacement(&persisted, 7, "old", "uuid", &admitted, &dek).is_err());
        assert!(verify_replacement(&persisted, 7, "new", "uuid", &admitted, &[0; 64]).is_err());
        let args = replacement_args(7);
        assert!(args.windows(2).any(|w| w == ["--token-id", "7"]));
        assert!(args.iter().any(|s| s == "--token-replace"));
        assert!(!args.iter().any(|s| s == "remove"));
    }
    #[test]
    fn unc_format_marks_the_header_and_a_plain_format_does_not() {
        if system_command("cryptsetup").is_err() || system_command("blkid").is_err() {
            return;
        }
        let probe = |args: &[&str]| {
            let image = tempfile::NamedTempFile::new().unwrap();
            image.as_file().set_len(32 * 1024 * 1024).unwrap();
            keyed(crypt(args).unwrap().arg(image.path()), &[7; 64]).unwrap();
            storage::classify(&storage::fs_type(image.path()).unwrap(), false)
        };
        let ours = format_args();
        assert_eq!(probe(&ours), storage::Device::LuksInterrupted);
        let foreign: Vec<_> = ours
            .iter()
            .enumerate()
            .filter(|(i, _)| !(3..7).contains(i))
            .map(|(_, arg)| *arg)
            .collect();
        assert_eq!(probe(&foreign), storage::Device::LuksForeign);
    }
    #[test]
    fn keyed_child_reads_its_input_from_sealed_memory() {
        let mut command = Command::new("sh");
        command.args(["-c", "test \"$(cat)\" = memory-only-input"]);
        keyed(&mut command, b"memory-only-input").unwrap();
    }

    #[test]
    fn dm_table_request_and_reply_layout() {
        let mut request = vec![0u8; 512];
        table_request(&mut request);
        assert_eq!(u32_at(&request, 0), 4);
        assert_eq!(u32_at(&request, 12), 512);
        assert_eq!(u32_at(&request, 16), 312);
        assert_eq!(
            u32_at(&request, 28),
            DM_STATUS_TABLE_FLAG | DM_SECURE_DATA_FLAG
        );
        assert_eq!(c_str(&request[48..176]).unwrap(), "unc-store");
        assert_eq!(DM_TABLE_STATUS, 0xc138_fd0c);
        let buf = reply(1, DM_STATUS_TABLE_FLAG, DM_UUID, "crypt", PARAMS);
        assert_eq!(
            decode_table(&buf).unwrap(),
            Mapping {
                uuid: DM_UUID,
                target: "crypt",
                params: PARAMS
            }
        );
        for (buf, error) in [
            (reply(0, 0, DM_UUID, "crypt", PARAMS), "exactly one target"),
            (reply(2, 0, DM_UUID, "crypt", PARAMS), "exactly one target"),
            (
                reply(1, DM_BUFFER_FULL_FLAG, DM_UUID, "crypt", PARAMS),
                "exceeds buffer",
            ),
            (vec![0u8; 100], "invalid dm table reply"),
        ] {
            let message = decode_table(&buf).unwrap_err().to_string();
            assert!(message.contains("store mapping mismatch"), "{message}");
            assert!(message.contains(error), "{message}");
        }
        let mut truncated = reply(1, 0, DM_UUID, "crypt", PARAMS);
        truncated[12..16].copy_from_slice(&(DM_IOCTL_SIZE as u32 + 8).to_ne_bytes());
        assert!(decode_table(&truncated).is_err());
    }
    #[test]
    fn crypt_table_backing_is_the_kernel_device_number() {
        assert_eq!(crypt_backing(PARAMS).unwrap(), libc::makedev(254, 0));
        assert_eq!(
            crypt_backing("aes-xts-plain64 - 0 7:3 32768 1 allow_discards").unwrap(),
            libc::makedev(7, 3)
        );
        for params in [
            "",
            "aes-xts-plain64 :64:logon:k 0 254:0",
            "aes-xts-plain64 :64:logon:k 0 /dev/vda 32768",
            "aes-xts-plain64 :64:logon:k 0 254 32768",
            "aes-xts-plain64 :64:logon:k 0 254:0:1 32768",
            "aes-xts-plain64 :64:logon:k 0 +254:0 32768",
            "aes-xts-plain64 :64:logon:k 0 254: 32768",
            "aes-xts-plain64 :64:logon:k 0 99999999999:0 32768",
        ] {
            assert!(crypt_backing(params)
                .unwrap_err()
                .to_string()
                .contains("store mapping mismatch"));
        }
    }
    #[test]
    fn stale_mapping_must_be_our_luks2_crypt_over_the_store_device() {
        let store = libc::makedev(254, 0);
        let ours = Mapping {
            uuid: DM_UUID,
            target: "crypt",
            params: PARAMS,
        };
        assert_eq!(mapping_uuid(UUID), DM_UUID);
        assert!(check_mapping(&ours, store, || Ok(UUID.into())).is_ok());
        let foreign_uuid = "CRYPT-LUKS2-00000000000000000000000000000000-unc-store";
        let cases = [
            (
                Mapping {
                    target: "linear",
                    ..ours
                },
                "not a crypt mapping",
            ),
            (
                Mapping {
                    params: "aes-xts-plain64 - 0 254:16 32768",
                    ..ours
                },
                "backing 254:16, expected 254:0",
            ),
            (
                Mapping {
                    uuid: foreign_uuid,
                    ..ours
                },
                "dm uuid",
            ),
            (
                Mapping {
                    uuid: "CRYPT-PLAIN-unc-store",
                    ..ours
                },
                "dm uuid",
            ),
            (
                Mapping {
                    uuid: "CRYPT-LUKS1-9b3219591ff24f8bb64409ebd1f9bcb8-unc-store",
                    ..ours
                },
                "dm uuid",
            ),
        ];
        for (mapping, error) in cases {
            let message = check_mapping(&mapping, store, || Ok(UUID.into()))
                .unwrap_err()
                .to_string();
            assert!(message.contains("store mapping mismatch"), "{message}");
            assert!(message.contains(error), "{message}");
        }
        let unreadable = check_mapping(&ours, store, || {
            Err(io::Error::other("cannot read LUKS UUID"))
        })
        .unwrap_err()
        .to_string();
        assert!(unreadable.contains("store mapping mismatch: cannot read LUKS UUID"));
        // A foreign backing device is refused before its header is read.
        let other = Mapping {
            params: "aes-xts-plain64 - 0 7:1 32768",
            ..ours
        };
        assert!(check_mapping(&other, store, || unreachable!()).is_err());
    }
    #[test]
    fn backing_comparison_uses_both_device_numbers_not_names() {
        let expected = libc::makedev(7, 0);
        assert!(same_device(expected, libc::makedev(7, 0)).is_ok());
        for actual in [
            libc::makedev(7, 1),
            libc::makedev(8, 0),
            libc::makedev(7, 256),
        ] {
            assert!(same_device(expected, actual)
                .unwrap_err()
                .to_string()
                .contains("store mapping mismatch"));
        }
    }
    fn admission(account_id: &str, keys: AccountKeyStore) -> Admission {
        Admission {
            mode: crate::kbs::bootstrap::AdmissionMode::Local {
                keypair: RuntimeKeypair::generate(),
            },
            token: "token".into(),
            account_id: account_id.into(),
            account_keys: keys,
        }
    }
    #[test]
    fn admitted_fresh_store_defaults_to_encryption_without_downgrading_luks() {
        use storage::{Action, Device};
        let account = admission("account", AccountKeyStore::default());
        let required = encrypt_fresh(Some(&account), true);
        let opted_out = encrypt_fresh(Some(&account), false);
        let unadmitted = encrypt_fresh(None, true);
        assert_eq!(storage::decide(Device::Blank, required), Action::FormatLuks);
        assert_eq!(storage::decide(Device::Ext4, required), Action::RefusePlain);
        assert_eq!(storage::decide(Device::Ext4, opted_out), Action::MountPlain);
        for plain in [opted_out, unadmitted] {
            assert_eq!(storage::decide(Device::Blank, plain), Action::FormatPlain);
            assert_eq!(storage::decide(Device::LuksToken, plain), Action::OpenLuks);
        }
    }
    #[test]
    fn store_keys_come_only_from_the_admitted_account() {
        let (served_private, served_public) = envelope::generate_keypair();
        let (other_private, other_public) = envelope::generate_keypair();
        let mut keys = AccountKeyStore::default();
        keys.insert_released(
            "other".into(),
            "other-kid".into(),
            KeyStatus::Active,
            other_private,
        )
        .unwrap();
        keys.insert_released(
            "served".into(),
            "served-kid".into(),
            KeyStatus::Active,
            served_private,
        )
        .unwrap();
        let admitted = admission("served", keys);
        let (kid, key) = active_key(&admitted).unwrap();
        assert_eq!(kid, "served-kid");
        assert_eq!(key.public, served_public);
        let dek = [9; 64];
        let served = wrap("served-kid", "uuid", &served_public, &dek).unwrap();
        assert_eq!(&**unwrap(&served, "uuid", &admitted).unwrap(), &dek);
        let foreign = wrap("other-kid", "uuid", &other_public, &dek).unwrap();
        assert!(unwrap(&foreign, "uuid", &admitted)
            .unwrap_err()
            .to_string()
            .contains("kid not released"));
    }
    #[test]
    fn volume_token_roundtrip_binding_and_metadata() {
        let (private, public) = envelope::generate_keypair();
        let mut keys = AccountKeyStore::default();
        keys.insert_released("account".into(), "kid".into(), KeyStatus::Active, private)
            .unwrap();
        let admission = admission("account", keys);
        let dek = [7; 64];
        let token = wrap("kid", "uuid", &public, &dek).unwrap();
        assert_eq!(&**unwrap(&token, "uuid", &admission).unwrap(), &dek);
        assert!(unwrap(&token, "other-uuid", &admission).is_err());
        let value = serde_json::json!({"tokens":{"0":token}});
        let token = metadata_token(value).unwrap().unwrap();
        assert_eq!(token.kid, "kid");
        assert_eq!(
            aad("k", "u").unwrap(),
            vec![0, 0, 0, 1, b'k', 0, 0, 0, 1, b'u']
        );
        assert!(
            metadata_token(serde_json::json!({"tokens":{"0":{"type":"unc-hpke-dek"}}})).is_err()
        );
        assert!(metadata_token(serde_json::json!({"tokens":{}}))
            .unwrap()
            .is_none());
    }
    #[test]
    fn reject_unknown_key_and_bad_token_version() {
        let (_, public) = envelope::generate_keypair();
        let admission = admission("account", AccountKeyStore::default());
        let mut token = wrap("missing", "uuid", &public, &[0; 64]).unwrap();
        assert!(unwrap(&token, "uuid", &admission).is_err());
        token.v = 2;
        assert!(token.validate().is_err());
    }
}
