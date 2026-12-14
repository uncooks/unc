use std::io;
use std::process::{Child, Command};
use std::time::Duration;

/// A child forked by another test can briefly retain the write fd for a new executable.
pub fn spawn_fresh_executable(command: &mut Command) -> io::Result<Child> {
    for attempt in 0..50 {
        match command.spawn() {
            Err(error) if error.raw_os_error() == Some(nix::libc::ETXTBSY) && attempt < 49 => {
                std::thread::sleep(Duration::from_millis(10));
            }
            result => return result,
        }
    }
    unreachable!("the final attempt returns its result")
}
