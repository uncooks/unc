//! Kernel evidence for a parked Claude hook. A shared uid is not a launch id.

use tokio::net::UnixStream;

#[cfg(not(target_os = "macos"))]
pub(super) fn peer_pid(stream: &UnixStream) -> Option<u32> {
    u32::try_from(stream.peer_cred().ok()?.pid()?)
        .ok()
        .filter(|pid| *pid != 0)
}

#[cfg(target_os = "macos")]
pub(super) fn peer_pid(stream: &UnixStream) -> Option<u32> {
    use std::os::fd::AsRawFd;

    // LOCAL_PEERPID identifies the socket peer, not a delegated effective PID.
    let mut pid: libc::pid_t = 0;
    let size = size_of::<libc::pid_t>() as libc::socklen_t;
    let mut len = size;
    // SAFETY: the live stream owns the fd and len bounds the writable pid.
    let result = unsafe {
        libc::getsockopt(
            stream.as_raw_fd(),
            libc::SOL_LOCAL,
            libc::LOCAL_PEERPID,
            (&raw mut pid).cast(),
            &mut len,
        )
    };
    (result == 0 && len == size && pid > 0).then_some(pid as u32)
}

#[cfg(target_os = "linux")]
fn live_parent(pid: u32) -> Option<u32> {
    let path = format!("/proc/{pid}/stat");
    let stat = crate::proc_stat::read_stat(std::path::Path::new(&path)).ok()?;
    stat.is_alive().then_some(stat.ppid)
}

#[cfg(target_os = "macos")]
fn live_parent(pid: u32) -> Option<u32> {
    let mut info = std::mem::MaybeUninit::<libc::proc_bsdshortinfo>::uninit();
    let size = size_of::<libc::proc_bsdshortinfo>() as libc::c_int;
    // SAFETY: the flavor and buffer match; only read a complete kernel reply.
    let bytes = unsafe {
        libc::proc_pidinfo(
            pid.try_into().ok()?,
            libc::PROC_PIDT_SHORTBSDINFO,
            0,
            info.as_mut_ptr().cast(),
            size,
        )
    };
    if bytes != size {
        return None;
    }
    // SAFETY: proc_pidinfo filled the complete short BSD record.
    let info = unsafe { info.assume_init() };
    (info.pbsi_pid == pid && matches!(info.pbsi_status, libc::SRUN | libc::SSLEEP | libc::SSTOP))
        .then_some(info.pbsi_ppid)
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
fn live_parent(_: u32) -> Option<u32> {
    None
}

// The supervisor holds the unreaped PTY child while checking the hook's shell
// chain. Ignore known outsiders; unreadable identity must refuse installation.
pub(super) fn descends_from(mut peer: u32, child: u32) -> Option<bool> {
    for _ in 0..64 {
        if peer == std::process::id() || peer == 1 {
            return Some(false);
        }
        peer = live_parent(peer)?;
        if peer == 0 {
            return None;
        }
        if peer == child {
            return Some(true);
        }
    }
    None
}
