use super::env;
use std::{
    ffi::CString,
    fs::File,
    io::{self, Seek, Write},
    os::{
        fd::{AsRawFd, FromRawFd},
        unix::process::CommandExt,
    },
    process::Command,
};

pub(super) fn memfd(payload: &[u8]) -> io::Result<File> {
    if payload.len() > 65536 {
        return Err(io::Error::other("bootstrap exceeds 64 KiB"));
    }
    let name = c"unc-bootstrap";
    let fd =
        unsafe { libc::memfd_create(name.as_ptr(), libc::MFD_CLOEXEC | libc::MFD_ALLOW_SEALING) };
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    let mut file = unsafe { File::from_raw_fd(fd) };
    file.write_all(payload)?;
    if unsafe {
        libc::fcntl(
            fd,
            libc::F_ADD_SEALS,
            libc::F_SEAL_WRITE | libc::F_SEAL_GROW | libc::F_SEAL_SHRINK | libc::F_SEAL_SEAL,
        )
    } < 0
    {
        return Err(io::Error::last_os_error());
    }
    file.rewind()?;
    Ok(file)
}

pub(super) fn command(
    user: &str,
    args: &[std::ffi::OsString],
    payload: Option<&[u8]>,
) -> io::Result<Command> {
    let user_info = nix::unistd::User::from_name(user)
        .map_err(io::Error::other)?
        .ok_or_else(|| io::Error::other("RUN_AS_USER not found"))?;
    let name = CString::new(user).map_err(io::Error::other)?;
    let mut count = 0;
    unsafe {
        libc::getgrouplist(
            name.as_ptr(),
            user_info.gid.as_raw(),
            std::ptr::null_mut(),
            &mut count,
        );
    }
    if count <= 0 {
        return Err(io::Error::other("cannot resolve supplementary groups"));
    }
    let mut groups = vec![0; count as usize];
    if unsafe {
        libc::getgrouplist(
            name.as_ptr(),
            user_info.gid.as_raw(),
            groups.as_mut_ptr(),
            &mut count,
        )
    } < 0
    {
        return Err(io::Error::other("supplementary group list changed"));
    }
    groups.truncate(count as usize);
    let uid = user_info.uid.as_raw();
    let gid = user_info.gid.as_raw();
    let bootstrap = payload.map(memfd).transpose()?;
    let mut command = Command::new("/usr/local/bin/runtime-home");
    command
        .args(args)
        .env_clear()
        .envs(env::capture())
        .env("HOME", user_info.dir)
        .env("USER", user)
        .env("LOGNAME", user)
        .env("UNC_DOCKER_SOCKET", "unix:///run/unc-docker/dockerd.sock");
    if let Some(file) = &bootstrap {
        command.env("UNC_BOOTSTRAP_FD", file.as_raw_fd().to_string());
    }
    // All allocation, passwd lookup and serialization finish before fork.
    unsafe {
        command.pre_exec(move || {
            if libc::setgroups(groups.len(), groups.as_ptr()) != 0
                || libc::setresgid(gid, gid, gid) != 0
                || libc::prctl(libc::PR_SET_KEEPCAPS, 1, 0, 0, 0) != 0
                || libc::setresuid(uid, uid, uid) != 0
            {
                return Err(io::Error::last_os_error());
            }
            #[repr(C)]
            struct Header {
                version: u32,
                pid: libc::c_int,
            }
            #[repr(C)]
            struct Data {
                effective: u32,
                permitted: u32,
                inheritable: u32,
            }
            let header = Header {
                version: 0x20080522,
                pid: 0,
            };
            let data = [
                Data {
                    effective: 1 << 6,
                    permitted: 1 << 6,
                    inheritable: 1 << 6,
                },
                Data {
                    effective: 0,
                    permitted: 0,
                    inheritable: 0,
                },
            ];
            if libc::syscall(libc::SYS_capset, &header, data.as_ptr()) != 0
                || libc::prctl(
                    libc::PR_CAP_AMBIENT,
                    libc::PR_CAP_AMBIENT_CLEAR_ALL,
                    0,
                    0,
                    0,
                ) != 0
                || libc::prctl(libc::PR_CAP_AMBIENT, libc::PR_CAP_AMBIENT_RAISE, 6, 0, 0) != 0
            {
                return Err(io::Error::last_os_error());
            }
            if let Some(file) = &bootstrap {
                if libc::fcntl(file.as_raw_fd(), libc::F_SETFD, 0) < 0 {
                    return Err(io::Error::last_os_error());
                }
            }
            Ok(())
        });
    }
    Ok(command)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn sealed_memfd_is_bounded_and_rewound() {
        use std::io::Read;
        assert!(memfd(&vec![0; 65537]).is_err());
        let mut file = memfd(b"payload").unwrap();
        let mut data = String::new();
        file.read_to_string(&mut data).unwrap();
        assert_eq!(data, "payload");
        assert!(file.write_all(b"bad").is_err());
        assert_eq!(
            unsafe { libc::fcntl(file.as_raw_fd(), libc::F_GET_SEALS) },
            libc::F_SEAL_WRITE | libc::F_SEAL_GROW | libc::F_SEAL_SHRINK | libc::F_SEAL_SEAL
        );
    }
}
