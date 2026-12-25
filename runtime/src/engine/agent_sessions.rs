pub(crate) mod list;
pub(super) mod providers;

pub(crate) use providers::delete_conversations;
use serde::{Deserialize, Serialize};
use std::{
    io,
    path::{Component, Path},
};

pub(super) const MISSING_SESSION: &str = "conversation missing; reset required";

#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Provider {
    Claude,
    Codex,
    Opencode,
}

impl Provider {
    pub(super) const ALL: [Self; 3] = [Self::Claude, Self::Codex, Self::Opencode];

    pub(super) fn from_adapter(name: &str) -> Option<Self> {
        match name {
            "claude" => Some(Self::Claude),
            "codex" => Some(Self::Codex),
            "opencode" => Some(Self::Opencode),
            _ => None,
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LegacyClaim {
    pub agent_id: String,
    pub id: String,
    pub provider: Option<Provider>,
    pub generation: u64,
    pub ordinal: u64,
    pub resumable: bool,
    pub replaces: Option<String>,
    pub current: bool,
}

fn folder_owner<'a>(repos: &Path, cwd: &'a Path) -> Result<Option<&'a str>, ()> {
    if !cwd.is_absolute()
        || cwd
            .components()
            .any(|part| matches!(part, Component::ParentDir))
    {
        return Err(());
    }
    let Ok(relative) = cwd.strip_prefix(repos) else {
        return Ok(None);
    };
    let mut parts = relative.components();
    let component = |part| match part {
        Some(Component::Normal(value)) => value.to_str(),
        _ => None,
    };
    let id = match component(parts.next()) {
        Some("worktrees") => {
            if !matches!(parts.next(), Some(Component::Normal(_))) {
                return Ok(None);
            }
            component(parts.next())
        }
        Some("agents") => {
            let id = component(parts.next());
            if component(parts.next()) != Some("scratch") {
                return Ok(None);
            }
            id
        }
        _ => None,
    };
    Ok(id.filter(|id| {
        id.parse::<i32>()
            .is_ok_and(|value| value > 0 && value.to_string() == *id)
    }))
}

fn invalid(message: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 256
        && name
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
}
