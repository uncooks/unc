use crate::timing::DeadlineCommand;
const PREPARE_SCRIPT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(300);
use std::{
    io,
    path::{Path, PathBuf},
    process::Command,
};

pub(super) struct Warnings {
    path: PathBuf,
    seen: usize,
}
impl Warnings {
    fn take_new(&mut self) -> io::Result<Vec<String>> {
        let text = std::fs::read_to_string(&self.path)?;
        let lines = text
            .get(self.seen..)
            .unwrap_or(&text)
            .lines()
            .map(str::to_owned)
            .collect();
        self.seen = text.len();
        Ok(lines)
    }
    pub fn print_new(&mut self) {
        if let Ok(lines) = self.take_new() {
            for line in lines {
                eprintln!("unc-init: warning: {line}");
            }
        }
    }
}

fn command(script: &Path) -> Command {
    let mut command = Command::new(script);
    // Pin the child's environment before the kernel starts its interpreter.
    command.env("PATH", super::SYSTEM_DIRS.join(":"));
    command
}

pub(super) fn run(script: &Path, warnings: &mut Vec<String>) -> io::Result<Warnings> {
    if !script.is_absolute() {
        return Err(io::Error::other("prepare script must be absolute"));
    }
    std::fs::create_dir_all("/run/unc-init")?;
    let file = Path::new("/run/unc-init/warnings");
    // Root-owned /run is independent of durable workload-writable paths.
    std::fs::write(file, "")?;
    let status = command(script)
        .env("UNC_INIT_WARNINGS", file)
        .deadline_status(PREPARE_SCRIPT_TIMEOUT)?;
    if !status.success() {
        return Err(io::Error::other(format!("prepare failed ({status})")));
    }
    let text = std::fs::read_to_string(file)?;
    warnings.extend(text.lines().map(str::to_owned));
    Ok(Warnings {
        path: file.into(),
        seen: text.len(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn prepare_child_path_is_fixed_before_the_interpreter_starts() {
        let child = command(Path::new("/prepare"));
        let (_, path) = child.get_envs().find(|(name, _)| *name == "PATH").unwrap();
        assert_eq!(
            path,
            Some(std::ffi::OsStr::new(
                "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
            ))
        );
    }
    #[test]
    fn late_background_warnings_are_read_once() {
        let file = tempfile::NamedTempFile::new().unwrap();
        std::fs::write(file.path(), "boot warning\n").unwrap();
        let mut tail = Warnings {
            path: file.path().into(),
            seen: 13,
        };
        assert!(tail.take_new().unwrap().is_empty());
        std::fs::write(file.path(), "boot warning\nlate trim warning\n").unwrap();
        assert_eq!(tail.take_new().unwrap(), ["late trim warning"]);
        assert!(tail.take_new().unwrap().is_empty());
    }
}
