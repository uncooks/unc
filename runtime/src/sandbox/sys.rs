//! Raw Landlock syscalls. The kernel ABI is small and stable, so the structs
//! are declared here and the calls go through `libc::syscall`.

use std::io;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};

pub const ACCESS_EXECUTE: u64 = 1 << 0;
pub const ACCESS_WRITE_FILE: u64 = 1 << 1;
pub const ACCESS_READ_FILE: u64 = 1 << 2;
pub const ACCESS_READ_DIR: u64 = 1 << 3;
pub const ACCESS_TRUNCATE: u64 = 1 << 14;
pub const ACCESS_IOCTL_DEV: u64 = 1 << 15;

pub const SCOPE_SIGNAL: u64 = 1 << 1;

/// The rights a rule on a non-directory may carry. The kernel rejects any
/// other bit on such a rule with `EINVAL`.
pub const FILE_ACCESS: u64 =
    ACCESS_EXECUTE | ACCESS_WRITE_FILE | ACCESS_READ_FILE | ACCESS_TRUNCATE | ACCESS_IOCTL_DEV;

/// Read and execute, without any way to change the tree.
pub const READ_ONLY_ACCESS: u64 = ACCESS_EXECUTE | ACCESS_READ_FILE | ACCESS_READ_DIR;

const CREATE_RULESET_VERSION: u32 = 1 << 0;
const RULE_PATH_BENEATH: libc::c_int = 1;

#[repr(C)]
struct RulesetAttr {
    handled_access_fs: u64,
    handled_access_net: u64,
    scoped: u64,
}

#[repr(C, packed)]
struct PathBeneathAttr {
    allowed_access: u64,
    parent_fd: i32,
}

/// Filesystem rights handled at `abi`. ABI 1 has bits 0..=12, ABI 2 adds
/// REFER, ABI 3 adds TRUNCATE, ABI 5 adds IOCTL_DEV.
pub fn handled_fs(abi: u32) -> u64 {
    match abi {
        0 => 0,
        1 => (1 << 13) - 1,
        2 => (1 << 14) - 1,
        3 | 4 => (1 << 15) - 1,
        _ => (1 << 16) - 1,
    }
}

/// IPC scopes handled at `abi`. Signal scoping arrived in ABI 6.
pub fn handled_scopes(abi: u32) -> u64 {
    if abi >= 6 {
        SCOPE_SIGNAL
    } else {
        0
    }
}

/// The Landlock ABI version the kernel supports.
pub fn abi_version() -> io::Result<u32> {
    // SAFETY: the version query takes no attribute pointer.
    let ret = unsafe {
        libc::syscall(
            libc::SYS_landlock_create_ruleset,
            std::ptr::null::<RulesetAttr>(),
            0usize,
            CREATE_RULESET_VERSION,
        )
    };
    if ret < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(ret as u32)
}

pub fn create_ruleset(handled_access_fs: u64, scoped: u64) -> io::Result<OwnedFd> {
    let attr = RulesetAttr {
        handled_access_fs,
        handled_access_net: 0,
        scoped,
    };
    // Kernels before ABI 6 know only the first field (ABI 4 adds the second);
    // they reject a larger struct whose extra fields they cannot interpret.
    let size = if scoped == 0 {
        std::mem::size_of::<u64>()
    } else {
        std::mem::size_of::<RulesetAttr>()
    };
    // SAFETY: `attr` outlives the call and `size` never exceeds it.
    let ret = unsafe {
        libc::syscall(
            libc::SYS_landlock_create_ruleset,
            &attr as *const RulesetAttr,
            size,
            0u32,
        )
    };
    if ret < 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: the kernel returned a fresh descriptor that nothing else owns.
    Ok(unsafe { OwnedFd::from_raw_fd(ret as RawFd) })
}

pub fn add_path_rule(ruleset: &OwnedFd, allowed_access: u64, parent: &OwnedFd) -> io::Result<()> {
    let attr = PathBeneathAttr {
        allowed_access,
        parent_fd: parent.as_raw_fd(),
    };
    // SAFETY: `attr` outlives the call; both descriptors are open.
    let ret = unsafe {
        libc::syscall(
            libc::SYS_landlock_add_rule,
            ruleset.as_raw_fd(),
            RULE_PATH_BENEATH,
            &attr as *const PathBeneathAttr,
            0u32,
        )
    };
    if ret < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

/// Enter the domain described by `ruleset`. Runs between `fork` and `exec`,
/// so it only makes raw syscalls and never allocates.
pub fn restrict_self(ruleset: RawFd) -> io::Result<()> {
    // SAFETY: plain syscalls on integers.
    unsafe {
        if libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0 {
            return Err(io::Error::last_os_error());
        }
        if libc::syscall(libc::SYS_landlock_restrict_self, ruleset, 0u32) != 0 {
            return Err(io::Error::last_os_error());
        }
    }
    Ok(())
}
