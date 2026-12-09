//! Process-level hardening for the runtime.
//!
//! The runtime holds forge credentials (project tokens, SSH keys), the control
//! plane admission key and per-agent MCP bearers in its own memory. Agents run
//! as the same UID. A dumpable same-UID process exposes `/proc/<pid>/environ`,
//! `/proc/<pid>/mem` and ptrace attach to every sibling, so the runtime turns
//! dumping off before it does anything else.
//!
//! `PR_SET_DUMPABLE` is reset by `execve`, so children (git, agents, helpers)
//! stay inspectable by their own parent. Root or `CAP_SYS_PTRACE`
//! still bypasses it; the UID boundary that would stop those is out of reach
//! of a single-UID runtime.

/// Mark the current process non-dumpable. No-op off Linux.
pub fn disable_dumping() -> std::io::Result<()> {
    #[cfg(target_os = "linux")]
    {
        nix::sys::prctl::set_dumpable(false).map_err(std::io::Error::from)
    }
    #[cfg(not(target_os = "linux"))]
    {
        Ok(())
    }
}

/// Variables the runtime removes from its own environment at startup, after
/// reading them. Every child inherits that environment, and none of these
/// belong to an agent.
pub const SCRUBBED_ENV: [&str; 4] = [
    "UNC_RUNTIME_API_KEY",
    "UNC_DOCKER_SOCKET",
    "UNC_DOCKER_OWNED",
    "HYPERDX_API_KEY",
];

/// Prefixes of variables removed the same way: telemetry exporter settings
/// carry collector credentials in headers.
pub const SCRUBBED_ENV_PREFIXES: [&str; 1] = ["OTEL_"];

/// Whether `name` is removed by [`scrub_credential_env`].
pub fn is_scrubbed(name: &str) -> bool {
    SCRUBBED_ENV.contains(&name)
        || SCRUBBED_ENV_PREFIXES
            .iter()
            .any(|prefix| name.starts_with(prefix))
}

/// Remove [`SCRUBBED_ENV`] and [`SCRUBBED_ENV_PREFIXES`] from the process
/// environment and return the names removed. Runs once in `main`, after
/// telemetry and the CLI have read them and before any child exists.
///
/// `/proc/self/environ` keeps the block the process was exec'd with; only
/// non-dumpability and the agents' Landlock ptrace scope keep agents from it.
pub fn scrub_credential_env() -> Vec<String> {
    let names: Vec<String> = std::env::vars_os()
        .filter_map(|(name, _)| name.into_string().ok())
        .filter(|name| is_scrubbed(name))
        .collect();
    for name in &names {
        std::env::remove_var(name);
    }
    names
}

// --- docker group fence -------------------------------------------------
//
// The runtime and its agents share uid 1000. On the dind/kata images uid 1000
// is in the `docker` group, which owns the real daemon socket
// (`/run/unc-docker/dockerd.sock`, mode 0660). An agent can therefore reach the
// daemon directly, past the labeling proxy and its request filter. The fence
// removes that group from every child the runtime starts, and sets
// `no_new_privs` so a setuid `newgrp`/`sg` cannot put it back. The runtime
// process keeps the group so its own proxy still forwards.
//
// `CAP_SETGID` is what the fence needs. The dind/kata entrypoints start the
// runtime with it (setpriv, ambient+inheritable), and it survives the
// workload exec. When the socket's group is present but the
// capability is not, the fence cannot run and the bypass is open, so the fence
// fails closed: every child spawn errors.

#[cfg(target_os = "linux")]
mod fence {
    use std::os::unix::fs::MetadataExt;
    use std::path::Path;
    use std::sync::OnceLock;

    /// CAP_SETGID lives in capability word 0, bit 6.
    const CAP_SETGID: u32 = 6;
    /// `_LINUX_CAPABILITY_VERSION_3`.
    const CAP_VERSION_3: u32 = 0x2008_0522;
    /// `prctl(PR_CAP_AMBIENT, …)` and its clear-all subcommand.
    const PR_CAP_AMBIENT: libc::c_int = 47;
    const PR_CAP_AMBIENT_CLEAR_ALL: libc::c_ulong = 4;

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct CapHeader {
        version: u32,
        pid: libc::c_int,
    }

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct CapData {
        effective: u32,
        permitted: u32,
        inheritable: u32,
    }

    struct FenceState {
        /// The daemon socket's group is in the runtime's supplementary groups,
        /// so a child that keeps it could reach the daemon.
        required: bool,
        /// The runtime holds `CAP_SETGID` in its permitted set.
        have_cap: bool,
        /// Supplementary groups to keep: the runtime's own, minus the socket
        /// group. Pre-allocated so `setgroups` in `pre_exec` allocates nothing.
        retained: Vec<libc::gid_t>,
    }

    static STATE: OnceLock<FenceState> = OnceLock::new();

    fn capget_permitted() -> Option<u32> {
        let header = CapHeader {
            version: CAP_VERSION_3,
            pid: 0,
        };
        let mut data = [CapData::default(); 2];
        // SAFETY: header is a valid v3 query, data holds the two words v3 fills.
        let ret = unsafe { libc::syscall(libc::SYS_capget, &header, data.as_mut_ptr()) };
        (ret == 0).then_some(data[0].permitted)
    }

    /// Resolve the fence state once, at startup, before any child is spawned.
    pub fn init(socket: Option<&Path>) {
        let socket_gid = socket.and_then(|p| std::fs::metadata(p).ok().map(|m| m.gid()));
        let groups = current_groups();
        let required = socket_gid.is_some_and(|gid| groups.contains(&gid));
        let retained: Vec<libc::gid_t> = match socket_gid {
            Some(gid) => groups.into_iter().filter(|g| *g != gid).collect(),
            None => groups,
        };
        let have_cap = capget_permitted()
            .map(|p| p & (1 << CAP_SETGID) != 0)
            .unwrap_or(false);
        let _ = STATE.set(FenceState {
            required,
            have_cap,
            retained,
        });
    }

    fn current_groups() -> Vec<libc::gid_t> {
        // SAFETY: first call learns the count, second fills the buffer.
        let count = unsafe { libc::getgroups(0, std::ptr::null_mut()) };
        if count <= 0 {
            return Vec::new();
        }
        let mut buf = vec![0 as libc::gid_t; count as usize];
        let got = unsafe { libc::getgroups(count, buf.as_mut_ptr()) };
        if got < 0 {
            return Vec::new();
        }
        buf.truncate(got as usize);
        buf
    }

    /// True when the fence is required but the capability to apply it is
    /// missing — the runtime should log and every spawn should fail.
    pub fn required_without_cap() -> bool {
        STATE
            .get()
            .map(|s| s.required && !s.have_cap)
            .unwrap_or(false)
    }

    /// Async-signal-safe. Runs in the child between fork and exec: drop the
    /// socket group, clear every capability so exec grants none, and set
    /// `no_new_privs`. Returns an error (failing the spawn) when the fence is
    /// required but cannot be applied.
    pub fn apply_in_child() -> std::io::Result<()> {
        let state = match STATE.get() {
            Some(s) => s,
            // Never initialized (no docker): still deny privilege regain.
            None => return set_no_new_privs(),
        };
        if state.required && !state.have_cap {
            return Err(std::io::Error::from_raw_os_error(libc::EACCES));
        }
        apply(state.required.then_some(state.retained.as_slice()))
    }

    /// The fence as data, for a process that applies it after its own exec
    /// (the sandbox exec helper).
    pub fn plan() -> super::FencePlan {
        match STATE.get() {
            None => super::FencePlan::NoNewPrivs,
            Some(s) if s.required && !s.have_cap => super::FencePlan::Refuse,
            Some(s) => super::FencePlan::Clear {
                setgroups: s.required.then(|| s.retained.clone()),
            },
        }
    }

    /// Apply `plan` to the calling process: the same steps as
    /// [`apply_in_child`] for the state `plan` was taken from.
    pub fn apply_plan(plan: &super::FencePlan) -> std::io::Result<()> {
        match plan {
            super::FencePlan::NoNewPrivs => set_no_new_privs(),
            super::FencePlan::Refuse => Err(std::io::Error::from_raw_os_error(libc::EACCES)),
            super::FencePlan::Clear { setgroups } => apply(setgroups.as_deref()),
        }
    }

    /// Set the supplementary groups to `groups` when given (needs
    /// `CAP_SETGID`), then clear capabilities and set `no_new_privs`.
    /// Allocates nothing.
    fn apply(groups: Option<&[libc::gid_t]>) -> std::io::Result<()> {
        if let Some(groups) = groups {
            // SAFETY: `groups` points at memory allocated before fork; length
            // fits. CAP_SETGID (held effective) authorizes the call.
            let ret = unsafe { libc::setgroups(groups.len(), groups.as_ptr()) };
            if ret != 0 {
                return Err(std::io::Error::last_os_error());
            }
        }
        clear_all_capabilities()?;
        set_no_new_privs()
    }

    fn clear_all_capabilities() -> std::io::Result<()> {
        // Ambient first: it can only hold bits also inheritable, and clearing
        // inheritable below does not clear ambient on its own.
        // SAFETY: plain prctl.
        if unsafe { libc::prctl(PR_CAP_AMBIENT, PR_CAP_AMBIENT_CLEAR_ALL, 0, 0, 0) } != 0 {
            return Err(std::io::Error::last_os_error());
        }
        let header = CapHeader {
            version: CAP_VERSION_3,
            pid: 0,
        };
        let data = [CapData::default(); 2];
        // SAFETY: zeroed v3 data drops effective/permitted/inheritable. The
        // exec'd image has no file caps, so it starts with nothing.
        if unsafe { libc::syscall(libc::SYS_capset, &header, data.as_ptr()) } != 0 {
            return Err(std::io::Error::last_os_error());
        }
        Ok(())
    }

    fn set_no_new_privs() -> std::io::Result<()> {
        // SAFETY: plain prctl.
        if unsafe { libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) } != 0 {
            return Err(std::io::Error::last_os_error());
        }
        Ok(())
    }

    #[cfg(test)]
    mod tests {
        #[test]
        fn retained_groups_drop_only_the_socket_gid() {
            // Pure filter check, independent of the process's real groups.
            let groups: Vec<libc::gid_t> = vec![1000, 999, 4];
            let socket_gid = 999;
            let retained: Vec<libc::gid_t> =
                groups.into_iter().filter(|g| *g != socket_gid).collect();
            assert_eq!(retained, vec![1000, 4]);
        }
    }
}

/// What a child does for the docker group fence, as plain data.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FencePlan {
    /// The fence was never initialized: set `no_new_privs` only.
    NoNewPrivs,
    /// Set the supplementary groups to `setgroups` when given, then clear
    /// every capability and set `no_new_privs`.
    Clear { setgroups: Option<Vec<u32>> },
    /// The socket group must go but `CAP_SETGID` is missing: refuse to start.
    Refuse,
}

#[cfg(target_os = "linux")]
pub use fence::{
    apply_in_child as apply_docker_fence_in_child, apply_plan as apply_docker_fence_plan,
    init as init_docker_fence, plan as docker_fence_plan,
    required_without_cap as docker_fence_required_without_cap,
};

/// No-op docker fence off Linux.
#[cfg(not(target_os = "linux"))]
pub fn init_docker_fence(_socket: Option<&std::path::Path>) {}
#[cfg(not(target_os = "linux"))]
pub fn docker_fence_required_without_cap() -> bool {
    false
}
#[cfg(not(target_os = "linux"))]
pub fn apply_docker_fence_in_child() -> std::io::Result<()> {
    Ok(())
}
#[cfg(not(target_os = "linux"))]
pub fn docker_fence_plan() -> FencePlan {
    FencePlan::NoNewPrivs
}
#[cfg(not(target_os = "linux"))]
pub fn apply_docker_fence_plan(_plan: &FencePlan) -> std::io::Result<()> {
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn scrubbed_names_cover_credentials_and_telemetry() {
        for name in [
            "UNC_RUNTIME_API_KEY",
            "UNC_DOCKER_SOCKET",
            "UNC_DOCKER_OWNED",
            "HYPERDX_API_KEY",
            "OTEL_EXPORTER_OTLP_HEADERS",
            "OTEL_SERVICE_NAME",
        ] {
            assert!(is_scrubbed(name), "{name}");
        }
        for name in ["DOCKER_HOST", "HOME", "PATH", "UNC_MCP_PROXY_URL"] {
            assert!(!is_scrubbed(name), "{name}");
        }
    }
}
