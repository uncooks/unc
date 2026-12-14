//! Test fixtures that the tests then execute.
use std::io::Write;
use std::path::Path;
use std::process::{Command, Stdio};

/// Install an executable script without this process holding a write
/// descriptor to it. A concurrent test fork can inherit such a descriptor
/// until exec, and Linux then refuses execve of the inode with ETXTBSY.
pub(crate) fn install_executable(path: &Path, script: &str) {
    let mut child = Command::new("sh")
        .args(["-c", "cat > \"$1\" && chmod 755 \"$1\"", "sh"])
        .arg(path)
        .stdin(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(script.as_bytes())
        .unwrap();
    assert!(child.wait().unwrap().success());
}
