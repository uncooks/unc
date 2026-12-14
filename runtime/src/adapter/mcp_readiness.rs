//! Incarnation-bound admission after the CLI receives its unc tool catalog.

use std::time::{Duration, Instant};

use tokio::sync::watch;

use crate::types::{AgentError, AgentErrorKind, AgentState};

pub const STARTUP_BUDGET: Duration = Duration::from_secs(60);

/// A local initialize creates a generation; only that generation's completed
/// tool inventory response can certify it. Upstream warming never certifies it.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ToolsServed {
    pub generation: u64,
    pub served: bool,
}

/// The receiver and its deadline travel with a proxy claim, never an agent-id
/// lookup. Call `observe` when the watch changes and before servicing timers.
#[derive(Debug, Clone)]
pub struct StartupBarrier {
    receiver: watch::Receiver<ToolsServed>,
    pub required_generation: u64,
    closed_since: Option<Instant>,
    seen_open: bool,
    pub budget: Duration,
}

impl StartupBarrier {
    pub fn new(receiver: watch::Receiver<ToolsServed>, launched_at: Instant) -> Self {
        Self {
            receiver,
            required_generation: 1,
            closed_since: Some(launched_at),
            seen_open: false,
            budget: STARTUP_BUDGET,
        }
    }

    pub fn receiver(&self) -> watch::Receiver<ToolsServed> {
        self.receiver.clone()
    }

    /// Wait on the owned receiver so its observed watch version advances.
    pub async fn changed(&mut self) -> Result<(), watch::error::RecvError> {
        self.receiver.changed().await
    }

    pub fn evidence(&self) -> ToolsServed {
        *self.receiver.borrow()
    }

    pub fn is_open(&self) -> bool {
        let evidence = self.evidence();
        evidence.served && evidence.generation >= self.required_generation
    }

    /// Before re-establishing a CLI thread, require its next initialize rather
    /// than accepting the previous thread client's completed inventory.
    pub fn require_next_generation(&mut self, now: Instant) {
        self.required_generation = self.evidence().generation.saturating_add(1);
        self.closed_since.get_or_insert(now);
    }

    pub fn observe(&mut self, now: Instant) -> bool {
        if self.is_open() {
            let opened = self.closed_since.take().is_some();
            self.seen_open = true;
            opened
        } else {
            if self.seen_open {
                self.closed_since.get_or_insert(now);
            }
            false
        }
    }

    pub fn deadline(&self) -> Option<Instant> {
        if self.is_open() {
            None
        } else {
            self.closed_since.map(|since| since + self.budget)
        }
    }

    pub fn failure(&mut self, now: Instant) -> Option<AgentError> {
        self.observe(now);
        self.deadline()
            .filter(|deadline| now >= *deadline)
            .map(|_| unavailable_error())
    }

    pub fn permits_input(&self) -> bool {
        self.is_open()
    }

    /// Keep the detector/provider state intact while withholding published Idle.
    pub fn permits_state(&self, state: &AgentState) -> bool {
        !matches!(state, AgentState::Idle) || self.is_open()
    }
}

pub fn unavailable_error() -> AgentError {
    AgentError {
        kind: AgentErrorKind::Network,
        provider_code: Some("mcp_unavailable".into()),
        message: Some(
            "required unc MCP tool inventory was not served before the startup deadline".into(),
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn initial_deadline_and_new_episodes_do_not_share_a_clock() {
        let launch = Instant::now();
        let (tx, rx) = watch::channel(ToolsServed::default());
        let mut barrier = StartupBarrier::new(rx, launch);
        assert_eq!(barrier.deadline(), Some(launch + STARTUP_BUDGET));
        assert!(!barrier.permits_state(&AgentState::Idle));
        assert!(barrier.failure(launch + STARTUP_BUDGET).is_some());
        tx.send_replace(ToolsServed {
            generation: 1,
            served: true,
        });
        assert!(barrier.observe(launch + Duration::from_secs(2)));
        assert!(barrier.permits_input());
        let later = launch + Duration::from_secs(1000);
        barrier.require_next_generation(later);
        assert!(!barrier.is_open());
        assert_eq!(barrier.deadline(), Some(later + STARTUP_BUDGET));
        assert!(barrier.failure(later).is_none());
        tx.send_replace(ToolsServed {
            generation: 2,
            served: false,
        });
        assert!(!barrier.is_open());
        tx.send_replace(ToolsServed {
            generation: 2,
            served: true,
        });
        assert!(barrier.observe(later));
    }
}
