use std::{ffi::CString, io, os::unix::ffi::OsStrExt, path::Path};

pub(super) fn mounted(path: &Path) -> io::Result<bool> {
    let mounts = std::fs::read_to_string("/proc/self/mountinfo")?;
    Ok(mounts.lines().any(|line| {
        line.split_whitespace()
            .nth(4)
            .is_some_and(|target| Path::new(target) == path)
    }))
}
fn mount_fs(fs: &str, source: &str, target: &str) -> io::Result<()> {
    let fs = CString::new(fs).map_err(io::Error::other)?;
    let source = CString::new(source).map_err(io::Error::other)?;
    let target =
        CString::new(Path::new(target).as_os_str().as_bytes()).map_err(io::Error::other)?;
    if unsafe {
        libc::mount(
            source.as_ptr(),
            target.as_ptr(),
            fs.as_ptr(),
            0,
            std::ptr::null(),
        )
    } != 0
    {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}
pub(super) fn prepare(warnings: &mut Vec<String>) {
    // No subprocess may inherit the API key before init captures and removes it.
    let mut attempt = |needed: bool, fs: &str, source: &str, path: &str| {
        if needed {
            if let Err(error) =
                std::fs::create_dir_all(path).and_then(|_| mount_fs(fs, source, path))
            {
                warnings.push(format!("mount {path}: {error}"));
            }
        }
    };
    attempt(
        !Path::new("/proc/meminfo").is_file(),
        "proc",
        "proc",
        "/proc",
    );
    attempt(!Path::new("/sys/kernel").exists(), "sysfs", "sys", "/sys");
    attempt(
        !mounted(Path::new("/sys/fs/cgroup")).unwrap_or(false),
        "cgroup2",
        "cgroup2",
        "/sys/fs/cgroup",
    );
}
