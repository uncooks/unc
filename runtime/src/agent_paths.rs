//! Paths owned by one agent, with descriptor-relative file access.

use crate::safe_remove::PinnedRoot;
use std::fs::File;
use std::io;
use std::path::{Path, PathBuf};

fn absolute_repos_dir(repos_dir: &Path) -> PathBuf {
    if repos_dir.is_absolute() {
        repos_dir.to_path_buf()
    } else {
        std::env::current_dir()
            .unwrap_or_else(|_| PathBuf::from("."))
            .join(repos_dir)
    }
}

pub fn agent_dir_for(repos_dir: &Path, agent_id: &str) -> PathBuf {
    absolute_repos_dir(repos_dir).join("agents").join(agent_id)
}

pub fn runtime_dir_for(repos_dir: &Path, agent_id: &str) -> PathBuf {
    absolute_repos_dir(repos_dir).join("runtime").join(agent_id)
}

pub fn validate_project_slug(slug: &str) -> io::Result<()> {
    validate_component(slug)
}

fn validate_component(component: &str) -> io::Result<()> {
    if component.is_empty()
        || component == "."
        || component == ".."
        || component.contains('/')
        || component.contains('\\')
        || component.contains('\0')
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "unsafe path component",
        ));
    }
    Ok(())
}

pub fn validate_relative_agent_path(raw: &str) -> io::Result<PathBuf> {
    if raw.is_empty() || raw.starts_with('/') {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "agent path must be relative",
        ));
    }
    for component in raw.split('/') {
        validate_component(component)?;
    }
    Ok(PathBuf::from(raw))
}

fn expanded_input(agent_dir: &Path, raw: &str) -> io::Result<PathBuf> {
    for token in ["$UNC_AGENT_DIR", "${UNC_AGENT_DIR}"] {
        if let Some(rest) = raw.strip_prefix(token) {
            if rest.is_empty() {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "path names a directory",
                ));
            }
            let relative = rest.strip_prefix('/').ok_or_else(|| {
                io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "invalid UNC_AGENT_DIR token boundary",
                )
            })?;
            return Ok(agent_dir.join(validate_relative_agent_path(relative)?));
        }
    }
    let path = Path::new(raw);
    if path.is_absolute() {
        Ok(path.to_path_buf())
    } else {
        Ok(agent_dir.join(validate_relative_agent_path(raw)?))
    }
}

/// Open a file under the agent's directory. The returned descriptor is the
/// authority for reads; the path is only the agent-facing name.
pub fn open_agent_input_file(root: &PinnedRoot, raw: &str) -> io::Result<(PathBuf, File)> {
    let candidate = expanded_input(root.path(), raw)?;
    let relative = candidate.strip_prefix(root.path()).map_err(|_| {
        io::Error::new(
            io::ErrorKind::PermissionDenied,
            "path is outside agent directory",
        )
    })?;
    let relative = validate_relative_agent_path(&relative.to_string_lossy())?;
    let file = root.open_regular(&relative)?;
    Ok((root.path().join(relative), file))
}

/// Replace one agent-owned regular file with a complete private file.
pub fn write_agent_file_atomic(root: &PinnedRoot, rel: &str, bytes: &[u8]) -> io::Result<PathBuf> {
    let relative = validate_relative_agent_path(rel)?;
    root.write_regular_atomic(&relative, bytes)?;
    Ok(root.path().join(relative))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;

    #[test]
    fn refuses_links_and_bad_tokens() {
        let repos = tempfile::tempdir().unwrap();
        let agent = agent_dir_for(repos.path(), "1");
        let private = runtime_dir_for(repos.path(), "1");
        std::fs::create_dir_all(&agent).unwrap();
        std::fs::create_dir_all(&private).unwrap();
        let secret = private.join(".mcp.json");
        std::fs::write(&secret, "secret").unwrap();
        std::fs::hard_link(&secret, agent.join("hard")).unwrap();
        std::os::unix::fs::symlink(&secret, agent.join("sym")).unwrap();
        let root = PinnedRoot::admit(&agent, false).unwrap();
        assert!(open_agent_input_file(&root, "hard").is_err());
        assert!(open_agent_input_file(&root, "sym").is_err());
        assert!(open_agent_input_file(&root, "$UNC_AGENT_DIRfoo").is_err());
        assert!(open_agent_input_file(&root, "../runtime/1/.mcp.json").is_err());
        write_agent_file_atomic(&root, "project/task/1/content.md", b"ok").unwrap();
        let (_, mut file) =
            open_agent_input_file(&root, "$UNC_AGENT_DIR/project/task/1/content.md").unwrap();
        let mut body = String::new();
        file.read_to_string(&mut body).unwrap();
        assert_eq!(body, "ok");
    }

    #[test]
    fn retained_root_ignores_replaced_agent_directory() {
        for symlink in [true, false] {
            let repos = tempfile::tempdir().unwrap();
            let agents = repos.path().join("agents");
            std::fs::create_dir(&agents).unwrap();
            let root = PinnedRoot::admit(&agents, false)
                .unwrap()
                .child(Path::new("1"), true)
                .unwrap();
            let agent = root.path().to_path_buf();
            let private = runtime_dir_for(repos.path(), "1");
            std::fs::create_dir_all(&private).unwrap();
            std::fs::write(private.join(".mcp.json"), b"secret").unwrap();
            std::fs::rename(&agent, agents.join("old")).unwrap();
            if symlink {
                std::os::unix::fs::symlink(&private, &agent).unwrap();
            } else {
                std::fs::rename(&private, &agent).unwrap();
            }
            assert!(open_agent_input_file(&root, "$UNC_AGENT_DIR/.mcp.json").is_err());
            let reported = write_agent_file_atomic(&root, "new.txt", b"safe").unwrap();
            assert_eq!(reported, agent.join("new.txt"));
            assert!(!agent.join("new.txt").exists());
            assert_eq!(std::fs::read(agents.join("old/new.txt")).unwrap(), b"safe");
        }
    }
}
