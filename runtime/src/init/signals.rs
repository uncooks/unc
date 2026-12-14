use std::io;
use std::os::unix::process::CommandExt;
use std::sync::atomic::{AtomicI32, Ordering};

/// Signals delivered to `unc-init` and passed on to the main child.
const FORWARDED: [libc::c_int; 7] = [
    libc::SIGHUP,
    libc::SIGINT,
    libc::SIGQUIT,
    libc::SIGTERM,
    libc::SIGUSR1,
    libc::SIGUSR2,
    libc::SIGWINCH,
];

/// The main child's pid, 0 while there is none to forward to.
static CHILD: AtomicI32 = AtomicI32::new(0);

extern "C" fn forward(signal: libc::c_int) {
    // Only async-signal-safe calls here. `kill` may set errno, which the
    // interrupted `waitpid` loop reads, so it is saved and restored.
    unsafe {
        let errno = libc::__errno_location();
        let saved = *errno;
        let pid = CHILD.load(Ordering::SeqCst);
        if pid > 0 {
            libc::kill(pid, signal);
        } else if signal == libc::SIGTERM {
            libc::_exit(143);
        }
        *errno = saved;
    }
}

fn forwarded_set() -> libc::sigset_t {
    unsafe {
        let mut set: libc::sigset_t = std::mem::zeroed();
        libc::sigemptyset(&mut set);
        for signal in FORWARDED {
            libc::sigaddset(&mut set, signal);
        }
        set
    }
}

fn fail(message: &str, code: i32) -> ! {
    eprintln!("unc-init: {message}");
    std::process::exit(code);
}

fn exit_code(status: libc::c_int) -> i32 {
    if libc::WIFEXITED(status) {
        libc::WEXITSTATUS(status)
    } else if libc::WIFSIGNALED(status) {
        128 + libc::WTERMSIG(status)
    } else {
        1
    }
}

pub fn initialize() {
    // Orphans of the tree get reparented here even when this is not PID 1
    // (tests); as PID 1 it is what the kernel does anyway.
    if unsafe { libc::prctl(libc::PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) } != 0 {
        eprintln!(
            "unc-init: PR_SET_CHILD_SUBREAPER failed: {}",
            io::Error::last_os_error()
        );
    }

    let forwarded = forwarded_set();
    for signal in FORWARDED {
        let mut action: libc::sigaction = unsafe { std::mem::zeroed() };
        action.sa_sigaction = forward as *const () as libc::sighandler_t;
        action.sa_mask = forwarded;
        action.sa_flags = libc::SA_RESTART;
        if unsafe { libc::sigaction(signal, &action, std::ptr::null_mut()) } != 0 {
            fail(
                &format!("sigaction({signal}) failed: {}", io::Error::last_os_error()),
                1,
            );
        }
    }
}

pub(super) fn run(prepared: super::Prepared) -> ! {
    let super::Prepared {
        mut command,
        mut warnings,
        store,
    } = prepared;
    let forwarded = forwarded_set();
    let mut previous: libc::sigset_t = unsafe { std::mem::zeroed() };
    if unsafe { libc::pthread_sigmask(libc::SIG_BLOCK, &forwarded, &mut previous) } != 0 {
        drop(store);
        fail("cannot block the forwarded signals", 1);
    }
    // exec resets caught handlers but keeps the signal mask, and std does
    // not clear it, so without this the child would start with every
    // forwarded signal blocked and never see the SIGTERM sent to it.
    unsafe {
        command.pre_exec(|| {
            let mut empty: libc::sigset_t = std::mem::zeroed();
            libc::sigemptyset(&mut empty);
            if libc::sigprocmask(libc::SIG_SETMASK, &empty, std::ptr::null_mut()) != 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let child = match command.spawn() {
        Ok(child) => child,
        Err(error) => {
            let code = if error.kind() == io::ErrorKind::NotFound {
                127
            } else {
                126
            };
            drop(store);
            fail(&format!("cannot run workload: {error}"), code);
        }
    };
    if let Some(store) = store {
        store.disarm();
    }
    drop(command);
    let child_pid = child.id() as libc::pid_t;
    CHILD.store(child_pid, Ordering::SeqCst);
    if unsafe { libc::pthread_sigmask(libc::SIG_SETMASK, &previous, std::ptr::null_mut()) } != 0 {
        fail("cannot unblock the forwarded signals", 1);
    }

    let code = loop {
        let mut status: libc::c_int = 0;
        let pid = unsafe { libc::waitpid(-1, &mut status, 0) };
        if pid < 0 {
            let error = io::Error::last_os_error();
            if error.raw_os_error() == Some(libc::EINTR) {
                continue;
            }
            fail(&format!("waitpid failed: {error}"), 1);
        }
        // Clear a reaped main pid before doing any I/O: it is free for reuse.
        if pid == child_pid {
            CHILD.store(0, Ordering::SeqCst);
        }
        // Background prepare children can append warnings after the boot banner.
        if let Some(warnings) = &mut warnings {
            warnings.print_new();
        }
        if pid == child_pid {
            break exit_code(status);
        }
    };
    // Reap what already exited. Anything still running is killed by the
    // kernel when PID 1 exits.
    loop {
        let mut status: libc::c_int = 0;
        if unsafe { libc::waitpid(-1, &mut status, libc::WNOHANG) } <= 0 {
            break;
        }
    }
    std::process::exit(code);
}
