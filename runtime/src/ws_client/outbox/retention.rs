//! Legacy checkout locators read only during conversation ownership import.
use super::*;

pub(super) const LOCATOR_PREFIX: &str = "metadata.retention.v1.session.";

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct SessionLocator {
    pub agent_id: String,
    pub revision: Uuid,
    pub generation: u64,
    pub ordinal: u64,
    pub git: bool,
    pub cwd: Option<DurableRelativePath>,
    pub rollout: Option<DurableRelativePath>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default)]
    pub execution: Option<SessionExecution>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub archived_checkout: Option<ArchivedCheckoutLocation>,
}

/// A checked or durably recorded cwd for transcript reads, not a launch or
/// review witness. The checkout can be gone when this address is used.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct ArchivedCheckoutLocation {
    pub cwd: String,
    pub repo: Option<SessionRepo>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(super) enum Sidecar {
    Session(SessionLocator),
}
impl Sidecar {
    fn name(&self) -> String {
        match self {
            Self::Session(l) => format!("{LOCATOR_PREFIX}{}.json", hex_encode(&l.agent_id)),
        }
    }
}

#[derive(Default, Debug)]
pub(super) struct Sidecars {
    pub(super) sessions: BTreeMap<String, SessionLocator>,
    pub(super) session_journal: session::SessionJournal,
}
impl Sidecars {
    fn insert(&mut self, c: Sidecar) {
        match c {
            Sidecar::Session(l) => {
                self.sessions.insert(l.agent_id.clone(), l);
            }
        }
    }
    pub(super) fn load_legacy_locator(&mut self, dir: &OwnedFd, name: &str) -> io::Result<()> {
        let (bytes, _) = read_regular_file(dir, name, MAX_EXITED_AGENT_BYTES)?;
        let c: Sidecar = serde_json::from_slice(&bytes)?;
        if c.name() != name {
            return Err(redacted_error("retention sidecar identity mismatch"));
        }
        let Sidecar::Session(l) = &c;
        if l.cwd.as_ref().is_some_and(|p| !valid_relative_path(p, 2))
            || l.rollout
                .as_ref()
                .is_some_and(|p| !valid_relative_path(p, 16))
            || l.archived_checkout
                .as_ref()
                .is_some_and(|c| !Path::new(&c.cwd).is_absolute())
        {
            return Err(redacted_error("invalid session locator"));
        }
        self.insert(c);
        Ok(())
    }
}
impl DurableSignalStore {
    pub(crate) async fn session_locator(&self, id: String) -> io::Result<Option<SessionLocator>> {
        self.writer
            .run(move |o| o.exited.sidecars.sessions.get(&id).cloned())
            .await
            .map_err(|_| redacted_error("legacy session locator lookup failed"))
    }

    pub(crate) async fn persist_checkout_removal_locator(
        &self,
        _locator: SessionLocator,
    ) -> io::Result<()> {
        Err(io::Error::other(
            "legacy checkout locator writes are disabled",
        ))
    }
}
