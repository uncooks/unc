//! One decision for a reserved SSH push. No waiter survives a runtime process.

use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::Duration,
};

use tokio::sync::oneshot;
use uuid::Uuid;

use crate::types::{Result, RuntimeError, Signal, WorktreeCliError};

use super::SignalSender;

const TIMEOUT: Duration = Duration::from_secs(15);
type Key = (String, Uuid);

#[derive(Default)]
struct State {
    pending: HashMap<Key, oneshot::Sender<bool>>,
    closed: bool,
}

#[derive(Clone, Default)]
pub(super) struct SshPushPermissions(Arc<Mutex<State>>);

struct Reservation<'a> {
    registry: &'a SshPushPermissions,
    key: Key,
}

impl Drop for Reservation<'_> {
    fn drop(&mut self) {
        self.registry.0.lock().unwrap().pending.remove(&self.key);
    }
}

fn unavailable(message: &str) -> WorktreeCliError {
    WorktreeCliError::Transport {
        message: message.into(),
        transient: true,
    }
}

impl SshPushPermissions {
    pub fn decide(&self, push_id: String, permission_id: Uuid, allowed: bool) -> Result<()> {
        let missing = || RuntimeError::Other("no SSH push awaiting this permission".into());
        self.0
            .lock()
            .unwrap()
            .pending
            .remove(&(push_id, permission_id))
            .ok_or_else(missing)?
            .send(allowed)
            .map_err(|_| missing())
    }

    pub fn shutdown(&self) {
        let mut state = self.0.lock().unwrap();
        state.closed = true;
        state.pending.clear();
    }

    pub fn check_open(&self) -> std::result::Result<(), WorktreeCliError> {
        if self.0.lock().unwrap().closed {
            return Err(unavailable("SSH push permission cancelled"));
        }
        Ok(())
    }

    pub async fn request(
        &self,
        push_id: &str,
        signals: &SignalSender,
        remaining: Duration,
    ) -> std::result::Result<(), WorktreeCliError> {
        let budget = TIMEOUT.min(remaining);
        if budget.is_zero() {
            return Err(unavailable("SSH push permission timed out"));
        }
        let deadline = tokio::time::Instant::now() + budget;
        let key = (push_id.to_owned(), Uuid::new_v4());
        let (sender, receiver) = oneshot::channel();
        {
            let mut state = self.0.lock().unwrap();
            if state.closed {
                return Err(unavailable("SSH push permission cancelled"));
            }
            state.pending.insert(key.clone(), sender);
        }
        let reservation = Reservation {
            registry: self,
            key,
        };
        let request = Signal::GitPushSshPermissionRequested {
            push_id: reservation.key.0.clone(),
            permission_id: reservation.key.1,
        };
        let allowed = tokio::time::timeout_at(deadline, async {
            signals
                .send(request)
                .await
                .map_err(|_| unavailable("SSH push permission request could not be published"))?;
            receiver
                .await
                .map_err(|_| unavailable("SSH push permission cancelled"))
        })
        .await
        .map_err(|_| unavailable("SSH push permission timed out"))??;
        if tokio::time::Instant::now() >= deadline {
            return Err(unavailable("SSH push permission timed out"));
        }
        self.check_open()?;
        if !allowed {
            return Err(WorktreeCliError::PermissionDenied(
                "SSH push is no longer authorized".into(),
            ));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::engine::RuntimeEngine;

    #[tokio::test]
    async fn ssh_permission_is_one_shot_and_bound_to_push_and_nonce() {
        let engine = RuntimeEngine::new();
        let mut signals = engine.subscribe_signals();
        let registry = SshPushPermissions::default();
        for allowed in [true, false] {
            let waiting = registry.clone();
            let sender = engine.signal_tx.clone();
            let task = tokio::spawn(async move {
                waiting
                    .request("push", &sender, Duration::from_secs(5))
                    .await
            });
            let Signal::GitPushSshPermissionRequested {
                push_id,
                permission_id,
            } = signals.recv().await.unwrap()
            else {
                panic!("expected SSH permission request");
            };
            assert!(registry
                .decide("other".into(), permission_id, true)
                .is_err());
            assert!(registry
                .decide(push_id.clone(), Uuid::new_v4(), true)
                .is_err());
            assert!(!task.is_finished());
            registry
                .decide(push_id.clone(), permission_id, allowed)
                .unwrap();
            assert!(registry.decide(push_id, permission_id, true).is_err());
            assert_eq!(task.await.unwrap().is_ok(), allowed);
        }
    }

    #[tokio::test]
    async fn ssh_permission_timeout_and_shutdown_leave_no_usable_waiter() {
        let engine = RuntimeEngine::new();
        let mut signals = engine.subscribe_signals();
        let registry = SshPushPermissions::default();
        for shutdown in [false, true] {
            let waiting = registry.clone();
            let sender = engine.signal_tx.clone();
            let budget = if shutdown {
                Duration::from_secs(5)
            } else {
                Duration::from_millis(50)
            };
            let task = tokio::spawn(async move { waiting.request("push", &sender, budget).await });
            let Signal::GitPushSshPermissionRequested {
                push_id,
                permission_id,
            } = signals.recv().await.unwrap()
            else {
                panic!("expected SSH permission request");
            };
            if shutdown {
                registry.shutdown();
            }
            assert!(task.await.unwrap().is_err());
            assert!(registry.decide(push_id, permission_id, true).is_err());
        }
    }
}
