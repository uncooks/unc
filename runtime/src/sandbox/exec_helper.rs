//! Runtime git without a fork of the runtime.
//!
//! A `pre_exec` closure makes std fall back from `posix_spawn` to `fork()`,
//! which copies the runtime's page tables while holding its mmap lock, so
//! every runtime thread that faults a page waits for each git spawn. Git is
//! therefore started as `<runtime binary> __sandbox-exec <spec> -- git <args>`
//! with no `pre_exec`. std spawns that through `posix_spawn` (a `CLONE_VFORK`
//! clone that shares the address space). The helper builds the tool ruleset
//! from the protected paths in its argv, applies the docker group fence,
//! enters the Landlock domain and execs git in place, so git keeps the pid,
//! stdio, process group and environment the caller configured. Hooks,
//! fsmonitor and filters run inside that git, in the domain.
//!
//! The helper fails closed: a bad spec, a kernel below [`super::MIN_ABI`]
//! when Landlock is asked for, a ruleset or fence error all exit
//! [`EXIT_REFUSED`] before git runs.

use std::ffi::{OsStr, OsString};
use std::path::{Path, PathBuf};
use std::sync::RwLock;

use crate::process_hardening::FencePlan;

/// `argv[1]` that turns the runtime binary into the helper.
pub const HELPER_ARG: &str = "__sandbox-exec";

/// Exit status when the helper refuses to start the program, or exec fails
/// for a reason other than a missing program.
pub const EXIT_REFUSED: i32 = 126;
/// Exit status when the program is not found.
pub const EXIT_NOT_FOUND: i32 = 127;

static HELPER: RwLock<Option<PathBuf>> = RwLock::new(None);

/// Set the executable git is started through. `None` keeps git on the
/// `pre_exec` path, as unit tests and library users do.
pub fn set_helper(path: Option<PathBuf>) {
    *HELPER
        .write()
        .unwrap_or_else(|poisoned| poisoned.into_inner()) = path;
}

pub fn helper() -> Option<PathBuf> {
    HELPER
        .read()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clone()
}

/// The Landlock part of a spec: the layout the tool ruleset is built from.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LandlockSpec {
    pub repos_dir: PathBuf,
    pub protected: Vec<PathBuf>,
}

/// Everything the helper applies before exec.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Spec {
    pub landlock: Option<LandlockSpec>,
    pub fence: FencePlan,
}

/// The spec for a runtime tool under `sandbox` (Landlock only when it is
/// enforced) and `fence`. `None` when the fence refuses every spawn: the
/// caller then keeps the failing `pre_exec` hook so spawn errors with EACCES.
pub fn spec_for(sandbox: Option<&super::Sandbox>, fence: FencePlan) -> Option<Spec> {
    if fence == FencePlan::Refuse {
        return None;
    }
    let landlock = sandbox
        .filter(|sandbox| sandbox.abi().is_some())
        .map(|sandbox| LandlockSpec {
            repos_dir: sandbox.layout().repos_dir().to_path_buf(),
            protected: sandbox.layout().protected().to_vec(),
        });
    Some(Spec { landlock, fence })
}

/// `helper __sandbox-exec <spec> -- program`. Callers append program args.
pub fn command(helper: &Path, spec: &Spec, program: impl AsRef<OsStr>) -> std::process::Command {
    let mut cmd = std::process::Command::new(helper);
    cmd.args(encode(spec)).arg(program);
    cmd
}

/// The helper argv up to and including `--`, starting with [`HELPER_ARG`].
pub fn encode(spec: &Spec) -> Vec<OsString> {
    let mut out: Vec<OsString> = vec![HELPER_ARG.into()];
    if let Some(landlock) = &spec.landlock {
        out.push("--repos".into());
        out.push(landlock.repos_dir.clone().into_os_string());
        for path in &landlock.protected {
            out.push("--protected".into());
            out.push(path.clone().into_os_string());
        }
    }
    match &spec.fence {
        FencePlan::NoNewPrivs => out.extend(["--fence".into(), "nnp".into()]),
        FencePlan::Clear { setgroups: None } => out.extend(["--fence".into(), "clear".into()]),
        FencePlan::Clear {
            setgroups: Some(groups),
        } => {
            out.extend(["--fence".into(), "groups".into()]);
            for gid in groups {
                out.push("--group".into());
                out.push(gid.to_string().into());
            }
        }
        // `spec_for` never builds one; encoded anyway so the helper refuses.
        FencePlan::Refuse => out.extend(["--fence".into(), "refuse".into()]),
    }
    out.push("--".into());
    out
}

/// A parsed helper invocation: the spec, the program and its arguments.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Invocation {
    pub spec: Spec,
    pub program: OsString,
    pub args: Vec<OsString>,
}

/// Parse the helper argv after [`HELPER_ARG`].
pub fn parse(args: Vec<OsString>) -> Result<Invocation, String> {
    let mut iter = args.into_iter();
    let mut repos_dir = None;
    let mut protected = Vec::new();
    let mut fence = None;
    let mut groups = Vec::new();
    let value = |iter: &mut std::vec::IntoIter<OsString>, flag: &str| {
        iter.next().ok_or_else(|| format!("{flag} needs a value"))
    };
    loop {
        let Some(arg) = iter.next() else {
            return Err("missing `--` before the program".into());
        };
        match arg.to_str() {
            Some("--") => break,
            Some("--repos") => repos_dir = Some(PathBuf::from(value(&mut iter, "--repos")?)),
            Some("--protected") => protected.push(PathBuf::from(value(&mut iter, "--protected")?)),
            Some("--fence") => fence = Some(value(&mut iter, "--fence")?),
            Some("--group") => {
                let gid = value(&mut iter, "--group")?;
                let gid = gid
                    .to_str()
                    .and_then(|text| text.parse::<u32>().ok())
                    .ok_or_else(|| format!("bad --group {gid:?}"))?;
                groups.push(gid);
            }
            _ => return Err(format!("unknown argument {arg:?}")),
        }
    }
    let fence = match fence.as_ref().and_then(|fence| fence.to_str()) {
        Some("nnp") => FencePlan::NoNewPrivs,
        Some("clear") => FencePlan::Clear { setgroups: None },
        Some("groups") => FencePlan::Clear {
            setgroups: Some(groups.clone()),
        },
        Some("refuse") => FencePlan::Refuse,
        _ => return Err(format!("bad or missing --fence {fence:?}")),
    };
    if !groups.is_empty() && !matches!(&fence, FencePlan::Clear { setgroups: Some(_) }) {
        return Err("--group needs --fence groups".into());
    }
    let landlock = match (repos_dir, protected.is_empty()) {
        (None, true) => None,
        (Some(repos_dir), false) => Some(LandlockSpec {
            repos_dir,
            protected,
        }),
        _ => return Err("--repos and --protected go together".into()),
    };
    let program = iter.next().ok_or("no program after `--`")?;
    Ok(Invocation {
        spec: Spec { landlock, fence },
        program,
        args: iter.collect(),
    })
}

/// The program and arguments a helper command runs, when `command` is one.
pub fn unwrap(command: &std::process::Command) -> Option<(&OsStr, Vec<&OsStr>)> {
    let mut args = command.get_args();
    if args.next()? != HELPER_ARG {
        return None;
    }
    let mut args = args.skip_while(|arg| *arg != "--").skip(1);
    let program = args.next()?;
    Some((program, args.collect()))
}

/// Run the helper over `args` (argv after [`HELPER_ARG`]). Never returns.
pub fn run(args: Vec<OsString>) -> ! {
    let invocation = parse(args).unwrap_or_else(|error| refuse(&error));
    let ruleset = invocation.spec.landlock.as_ref().map(|landlock| {
        let Some(abi) = super::kernel_abi().filter(|abi| *abi >= super::MIN_ABI) else {
            refuse(&format_args!(
                "Landlock ABI {} or later is unavailable",
                super::MIN_ABI
            ));
        };
        super::Layout::from_protected(landlock.repos_dir.clone(), landlock.protected.clone())
            .base_rules()
            .and_then(|rules| super::build_ruleset(abi, &rules))
            .unwrap_or_else(|error| refuse(&format_args!("tool ruleset failed: {error}")))
    });
    if let Err(error) = crate::process_hardening::disable_dumping() {
        refuse(&format_args!(
            "cannot mark the helper non-dumpable: {error}"
        ));
    }
    // The fence first: `setgroups` needs the capability it then drops, and
    // `restrict_self` sets `no_new_privs` again. Same order as the hook.
    if let Err(error) = crate::process_hardening::apply_docker_fence_plan(&invocation.spec.fence) {
        refuse(&format_args!("docker group fence failed: {error}"));
    }
    if let Some(ruleset) = &ruleset {
        enter(ruleset).unwrap_or_else(|error| refuse(&format_args!("restrict_self: {error}")));
    }
    use std::os::unix::process::CommandExt;
    let error = std::process::Command::new(&invocation.program)
        .args(&invocation.args)
        .exec();
    eprintln!(
        "runtime sandbox-exec: cannot run {:?}: {error}",
        invocation.program
    );
    std::process::exit(if error.kind() == std::io::ErrorKind::NotFound {
        EXIT_NOT_FOUND
    } else {
        EXIT_REFUSED
    });
}

fn refuse(what: &dyn std::fmt::Display) -> ! {
    eprintln!("runtime sandbox-exec: {what}");
    std::process::exit(EXIT_REFUSED);
}

#[cfg(target_os = "linux")]
fn enter(ruleset: &std::os::fd::OwnedFd) -> std::io::Result<()> {
    use std::os::fd::AsRawFd;
    super::sys::restrict_self(ruleset.as_raw_fd())
}

#[cfg(not(target_os = "linux"))]
fn enter(_ruleset: &std::os::fd::OwnedFd) -> std::io::Result<()> {
    Err(std::io::Error::from_raw_os_error(libc::ENOSYS))
}
