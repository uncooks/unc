//! Bounded Kata init-data discovery, before privilege drop or store mutation.
use flate2::read::GzDecoder;
use std::{
    fs,
    io::{self, Read},
    os::unix::ffi::OsStrExt,
    path::Path,
};
use zeroize::Zeroizing;

pub const MAX_INITDATA: usize = 8 * 1024;

fn invalid() -> io::Error {
    io::Error::other("invalid Kata init data")
}

fn parse(mut reader: impl Read) -> io::Result<Option<Zeroizing<String>>> {
    let mut magic = [0; 8];
    let mut count = 0;
    while count < magic.len() {
        let n = reader.read(&mut magic[count..])?;
        if n == 0 {
            return Ok(None);
        }
        count += n;
    }
    if &magic != b"initdata" {
        return Ok(None);
    }
    let mut length = [0; 8];
    reader.read_exact(&mut length).map_err(|_| invalid())?;
    let length = u64::from_le_bytes(length);
    if length == 0 || length > MAX_INITDATA as u64 {
        return Err(invalid());
    }
    let mut gzip = Zeroizing::new(vec![0; length as usize]);
    reader.read_exact(&mut gzip).map_err(|_| invalid())?;
    let mut text = Zeroizing::new(String::new());
    GzDecoder::new(gzip.as_slice())
        .take(MAX_INITDATA as u64 + 1)
        .read_to_string(&mut text)
        .map_err(|_| invalid())?;
    if text.len() > MAX_INITDATA || text.is_empty() {
        return Err(invalid());
    }
    Ok(Some(text))
}

fn select(
    found: &mut Option<Zeroizing<String>>,
    next: Option<Zeroizing<String>>,
) -> io::Result<()> {
    if let Some(text) = next {
        if found.is_some() {
            return Err(io::Error::other("multiple Kata init-data disks"));
        }
        *found = Some(text);
    }
    Ok(())
}

fn candidate(path: &Path) -> bool {
    let name = path.file_name().unwrap_or_default().as_bytes();
    (name.starts_with(b"vd") || name.starts_with(b"sd")) && !path.join("partition").exists()
}

pub(super) fn discover() -> io::Result<Option<Zeroizing<String>>> {
    #[cfg(debug_assertions)]
    if let Some(path) = std::env::var_os("UNC_TEST_INITDATA_DEVICE") {
        return parse(fs::File::open(path)?);
    }
    let mut found = None;
    let dir = tempfile::Builder::new()
        .prefix("unc-initdata-")
        .tempdir_in("/run")?;
    for entry in fs::read_dir("/sys/class/block")? {
        let path = entry?.path();
        if !candidate(&path) {
            continue;
        }
        let dev = fs::read_to_string(path.join("dev"))?;
        let (major, minor) = dev.trim().split_once(':').ok_or_else(invalid)?;
        let major = major.parse::<u32>().map_err(|_| invalid())?;
        let minor = minor.parse::<u32>().map_err(|_| invalid())?;
        let node = dir.path().join("device");
        let cpath = std::ffi::CString::new(node.as_os_str().as_bytes()).map_err(|_| invalid())?;
        if unsafe {
            libc::mknod(
                cpath.as_ptr(),
                libc::S_IFBLK | 0o600,
                libc::makedev(major, minor),
            )
        } != 0
        {
            return Err(io::Error::last_os_error());
        }
        let result = fs::File::open(&node).and_then(parse);
        fs::remove_file(&node)?;
        select(&mut found, result?)?;
    }
    Ok(found)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    fn disk(text: &[u8]) -> Vec<u8> {
        let mut gzip = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        gzip.write_all(text).unwrap();
        let gzip = gzip.finish().unwrap();
        let mut bytes = b"initdata".to_vec();
        bytes.extend((gzip.len() as u64).to_le_bytes());
        bytes.extend(gzip);
        bytes
    }
    #[test]
    fn bounded_disk_parser() {
        assert_eq!(
            parse(disk(b"exact\n").as_slice())
                .unwrap()
                .unwrap()
                .as_str(),
            "exact\n"
        );
        assert!(parse(b"no magic".as_slice()).unwrap().is_none());
        for bytes in [
            disk(&[255]),
            disk(&vec![b'x'; MAX_INITDATA + 1]),
            b"initdata".to_vec(),
            [b"initdata".as_slice(), &0u64.to_le_bytes()].concat(),
            [b"initdata".as_slice(), &8193u64.to_le_bytes()].concat(),
        ] {
            assert!(parse(bytes.as_slice()).is_err());
        }
        let mut bytes = disk(b"test");
        bytes.pop();
        assert!(parse(bytes.as_slice()).is_err());
        let truncated_length = (bytes.len() - 16) as u64;
        bytes[8..16].copy_from_slice(&truncated_length.to_le_bytes());
        assert!(parse(bytes.as_slice()).is_err());
        let mut found = Some(Zeroizing::new("one".into()));
        assert!(select(&mut found, Some(Zeroizing::new("two".into()))).is_err());
    }
    #[test]
    fn scanner_skips_partitions() {
        let dir = tempfile::tempdir().unwrap();
        let disk = dir.path().join("vda");
        fs::create_dir(&disk).unwrap();
        assert!(candidate(&disk));
        fs::write(disk.join("partition"), "1").unwrap();
        assert!(!candidate(&disk));
        assert!(!candidate(&dir.path().join("loop0")));
    }
}
