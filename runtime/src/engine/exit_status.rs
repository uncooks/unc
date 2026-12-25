//! Turning a reaped `ExitStatus` into the pair the wire carries.
//!
//! On Unix a process that dies from a signal has NO exit code — `ExitStatus::code()`
//! returns `None` and the signal number lives behind `ExitStatusExt::signal()`. Code
//! that reduces a status to `.code()` alone therefore erases the entire difference
//! between "the agent exited non-zero", "the agent aborted itself" (SIGABRT, e.g. a
//! failed thread spawn) and "something killed it" (SIGKILL, e.g. an OOM reaper) —
//! all three collapse to `exit_code=None`, which is what made a runtime-wide
//! `RLIMIT_NPROC` exhaustion look like an unexplained agent crash.

/// Split a reaped status into `(exit_code, signal_name)`.
///
/// Exactly one side is `Some` for a process that actually ran: a normal exit yields
/// a code, a signal death yields a name (`"SIGKILL"`, or `"signal <n>"` for a number
/// `nix` does not know).
pub fn exit_code_and_signal(status: &std::process::ExitStatus) -> (Option<i32>, Option<String>) {
    use std::os::unix::process::ExitStatusExt;
    let code = status.code();
    let signal = status.signal().map(|s| {
        nix::sys::signal::Signal::try_from(s)
            .map(|sig| sig.as_str().to_string())
            .unwrap_or_else(|_| format!("signal {s}"))
    });
    (code, signal)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    #[test]
    fn normal_exit_yields_a_code_and_no_signal() {
        let status = Command::new("sh").args(["-c", "exit 3"]).status().unwrap();
        assert_eq!(exit_code_and_signal(&status), (Some(3), None));
    }

    #[test]
    fn signal_death_yields_a_name_and_no_code() {
        let status = Command::new("sh")
            .args(["-c", "kill -9 $$"])
            .status()
            .unwrap();
        let (code, signal) = exit_code_and_signal(&status);
        assert_eq!(code, None, "a signal death has no exit code");
        assert_eq!(signal.as_deref(), Some("SIGKILL"));
    }

    #[test]
    fn abort_is_distinguishable_from_kill() {
        // No core: it would replace a crashed test's own in this directory
        // (scripts/with-crash-reports.sh).
        let status = Command::new("sh")
            .args(["-c", "ulimit -c 0; kill -ABRT $$"])
            .status()
            .unwrap();
        let (_, signal) = exit_code_and_signal(&status);
        assert_eq!(signal.as_deref(), Some("SIGABRT"));
    }
}
