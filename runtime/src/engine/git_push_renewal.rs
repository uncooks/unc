//! Push-scoped credential replies, retained across WebSocket reconnects.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::sync::oneshot;
use uuid::Uuid;

use crate::kbs::SecretString;
use crate::types::{
    GitAuthScheme, RepoProbeCredential, Result, RuntimeError, Signal, VerifiedRepoOwner,
    WorktreeCliError,
};

use super::SignalSender;

pub(super) const RENEWAL_TIMEOUT: Duration = Duration::from_secs(120);
const RENEWAL_REEMIT: Duration = Duration::from_secs(20);
const NO_WAITER: &str = "no push awaiting this renewal";

type RenewalKey = (String, Uuid);

pub(super) struct RenewedCredential {
    pub token: SecretString,
    pub auth_scheme: GitAuthScheme,
    pub expires_at: Option<String>,
    pub probe_credential: Option<RepoProbeCredential>,
}

struct Pending {
    repo_url: String,
    verified_owner: VerifiedRepoOwner,
    auth_scheme: GitAuthScheme,
    reply: oneshot::Sender<Result<RenewedCredential>>,
}

#[derive(Default)]
struct State {
    entries: HashMap<RenewalKey, Pending>,
    closed: bool,
}

#[derive(Clone, Default)]
pub(super) struct PushCredentialRenewals(Arc<Mutex<State>>);

struct Reservation {
    registry: PushCredentialRenewals,
    key: RenewalKey,
}

impl Drop for Reservation {
    fn drop(&mut self) {
        self.registry
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .entries
            .remove(&self.key);
    }
}

fn transient(message: &str) -> RuntimeError {
    WorktreeCliError::Transport {
        message: message.into(),
        transient: true,
    }
    .into()
}

impl PushCredentialRenewals {
    fn reserve(
        &self,
        push_id: &str,
        repo_url: &str,
        verified_owner: &VerifiedRepoOwner,
        auth_scheme: GitAuthScheme,
    ) -> Result<(Reservation, oneshot::Receiver<Result<RenewedCredential>>)> {
        if !auth_scheme.matches_provider(verified_owner.provider) {
            return Err(transient("git credential renewal has invalid authority"));
        }
        let key = (push_id.to_owned(), Uuid::new_v4());
        let (reply, receive) = oneshot::channel();
        let mut state = self
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if state.closed {
            return Err(transient("git credential renewal cancelled"));
        }
        state.entries.insert(
            key.clone(),
            Pending {
                repo_url: repo_url.to_owned(),
                verified_owner: verified_owner.clone(),
                auth_scheme,
                reply,
            },
        );
        Ok((
            Reservation {
                registry: self.clone(),
                key,
            },
            receive,
        ))
    }

    /// A mismatch leaves the exact pending sender available for its valid reply.
    pub fn deliver(
        &self,
        push_id: &str,
        renewal_id: Uuid,
        repo_url: &str,
        verified_owner: &VerifiedRepoOwner,
        credential: RenewedCredential,
    ) -> Result<()> {
        self.complete(
            push_id,
            renewal_id,
            repo_url,
            Some(verified_owner),
            Ok(credential),
        )
    }

    pub fn refuse(&self, push_id: &str, renewal_id: Uuid, repo_url: &str) -> Result<()> {
        self.complete(
            push_id,
            renewal_id,
            repo_url,
            None,
            Err(transient("git credential renewal refused")),
        )
    }

    fn complete(
        &self,
        push_id: &str,
        renewal_id: Uuid,
        repo_url: &str,
        verified_owner: Option<&VerifiedRepoOwner>,
        reply: Result<RenewedCredential>,
    ) -> Result<()> {
        let key = (push_id.to_owned(), renewal_id);
        let mut state = self
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if !state.entries.get(&key).is_some_and(|pending| {
            pending.repo_url == repo_url
                && reply.as_ref().map_or(true, |credential| {
                    verified_owner == Some(&pending.verified_owner)
                        && pending.auth_scheme == credential.auth_scheme
                        && (pending.auth_scheme == GitAuthScheme::GitlabOauth)
                            == credential.probe_credential.is_some()
                        && credential.probe_credential.as_ref().is_none_or(|probe| {
                            probe
                                .auth_scheme
                                .matches_provider(pending.verified_owner.provider)
                        })
                })
        }) {
            return Err(RuntimeError::Other(NO_WAITER.into()));
        }
        let pending = state.entries.remove(&key).expect("matched renewal");
        pending
            .reply
            .send(reply)
            .map_err(|_| RuntimeError::Other(NO_WAITER.into()))
    }

    pub fn shutdown(&self) {
        let mut state = self
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        state.closed = true;
        state.entries.clear();
    }

    pub async fn renew(
        &self,
        push_id: &str,
        repo_url: &str,
        verified_owner: &VerifiedRepoOwner,
        auth_scheme: GitAuthScheme,
        signals: &SignalSender,
    ) -> Result<RenewedCredential> {
        self.renew_with_timeout(
            push_id,
            (repo_url, verified_owner, auth_scheme),
            signals,
            RENEWAL_TIMEOUT,
            RENEWAL_REEMIT,
        )
        .await
    }

    async fn renew_with_timeout(
        &self,
        push_id: &str,
        authority: (&str, &VerifiedRepoOwner, GitAuthScheme),
        signals: &SignalSender,
        timeout: Duration,
        reemit: Duration,
    ) -> Result<RenewedCredential> {
        let (repo_url, verified_owner, auth_scheme) = authority;
        let (reservation, mut reply) =
            self.reserve(push_id, repo_url, verified_owner, auth_scheme)?;
        let request = Signal::GitPushCredentialRenewalRequested {
            push_id: reservation.key.0.clone(),
            renewal_id: reservation.key.1,
        };
        let wait = async {
            let mut interval = tokio::time::interval(reemit);
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                tokio::select! {
                    biased;
                    result = &mut reply => return result.map_err(|_| transient("git credential renewal cancelled"))?,
                    _ = interval.tick() => {
                        tokio::select! {
                            biased;
                            result = &mut reply => return result.map_err(|_| transient("git credential renewal cancelled"))?,
                            result = signals.send(request.clone()) => {
                                result.map_err(|_| transient("git credential renewal request could not be published"))?;
                            }
                        }
                    }
                }
            }
        };
        let credential = tokio::time::timeout(timeout, wait)
            .await
            .map_err(|_| transient("git credential renewal timed out"))??;
        if credential.expires_at.as_ref().is_some_and(|expiry| {
            chrono::DateTime::parse_from_rfc3339(expiry)
                .map_or(true, |expiry| expiry <= chrono::Utc::now())
        }) {
            return Err(transient("renewed git credential has expired"));
        }
        Ok(credential)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ROUTE: &str = "https://github.com/org/repo.git";

    fn owner() -> VerifiedRepoOwner {
        VerifiedRepoOwner {
            provider: crate::types::GitProviderKind::Github,
            forge_origin: "https://github.com".into(),
            repository_id: "17".into(),
        }
    }

    fn credential(expires_at: Option<String>) -> RenewedCredential {
        RenewedCredential {
            token: "new-token".into(),
            auth_scheme: GitAuthScheme::GithubToken,
            expires_at,
            probe_credential: None,
        }
    }

    #[tokio::test]
    async fn renewal_mismatches_keep_the_waiter_and_the_matching_reply_consumes_it() {
        let registry = PushCredentialRenewals::default();
        let (reservation, receive) = registry
            .reserve("push", ROUTE, &owner(), GitAuthScheme::GithubToken)
            .unwrap();
        for (push, id, url) in [
            (
                "other-push",
                reservation.key.1,
                "https://github.com/org/repo.git",
            ),
            ("push", Uuid::new_v4(), "https://github.com/org/repo.git"),
            (
                "push",
                reservation.key.1,
                "https://other.example/org/repo.git",
            ),
            ("push", reservation.key.1, "http://github.com/org/repo.git"),
            (
                "push",
                reservation.key.1,
                "https://github.com/other/path.git",
            ),
        ] {
            let error = registry
                .deliver(push, id, url, &owner(), credential(None))
                .unwrap_err();
            assert_eq!(error.to_string(), NO_WAITER);
            assert_eq!(registry.0.lock().unwrap().entries.len(), 1);
        }
        let wrong_owner = VerifiedRepoOwner {
            repository_id: "99".into(),
            ..owner()
        };
        assert!(registry
            .deliver(
                "push",
                reservation.key.1,
                ROUTE,
                &wrong_owner,
                credential(None)
            )
            .is_err());
        assert_eq!(registry.0.lock().unwrap().entries.len(), 1);
        registry
            .deliver("push", reservation.key.1, ROUTE, &owner(), credential(None))
            .unwrap();
        assert_eq!(receive.await.unwrap().unwrap().token.as_str(), "new-token");
        assert!(registry.0.lock().unwrap().entries.is_empty());
        assert!(registry
            .deliver(
                "push",
                reservation.key.1,
                "https://github.com/org/repo.git",
                &owner(),
                credential(None)
            )
            .is_err());
    }

    #[tokio::test]
    async fn gitlab_oauth_renewal_requires_both_credentials_without_write_fallback() {
        let registry = PushCredentialRenewals::default();
        let route = "https://gitlab.example/team/repo.git";
        let owner = VerifiedRepoOwner {
            provider: crate::types::GitProviderKind::Gitlab,
            forge_origin: "https://gitlab.example".into(),
            repository_id: "17".into(),
        };
        let (reservation, receive) = registry
            .reserve("push", route, &owner, GitAuthScheme::GitlabOauth)
            .unwrap();
        let credential = |auth_scheme, probe_credential| RenewedCredential {
            token: "linked-user".into(),
            auth_scheme,
            expires_at: None,
            probe_credential,
        };
        let deliver =
            |credential| registry.deliver("push", reservation.key.1, route, &owner, credential);
        assert!(deliver(credential(GitAuthScheme::GitlabPrivateToken, None)).is_err());
        assert!(deliver(credential(GitAuthScheme::GitlabOauth, None)).is_err());
        deliver(credential(
            GitAuthScheme::GitlabOauth,
            Some(RepoProbeCredential {
                git_token: "project-read".into(),
                auth_scheme: GitAuthScheme::GitlabPrivateToken,
            }),
        ))
        .unwrap();
        let renewed = receive.await.unwrap().unwrap();
        assert_eq!(renewed.auth_scheme, GitAuthScheme::GitlabOauth);
        assert_eq!(renewed.token.as_str(), "linked-user");
        assert_eq!(
            renewed.probe_credential.unwrap().git_token.as_str(),
            "project-read"
        );
    }

    #[tokio::test]
    async fn renewal_refusal_checks_identity_and_releases_the_waiter_without_a_token() {
        let engine = crate::engine::RuntimeEngine::new();
        let mut signals = engine.subscribe_signals();
        let registry = PushCredentialRenewals::default();
        let waiting = registry.clone();
        let sender = engine.signal_tx.clone();
        let task = tokio::spawn(async move {
            waiting
                .renew("push", ROUTE, &owner(), GitAuthScheme::GithubToken, &sender)
                .await
        });
        let Signal::GitPushCredentialRenewalRequested { renewal_id, .. } =
            signals.recv().await.unwrap()
        else {
            panic!("renewal signal")
        };
        for (push, id, url) in [
            ("other", renewal_id, "https://github.com/org/repo.git"),
            ("push", Uuid::new_v4(), "https://github.com/org/repo.git"),
            ("push", renewal_id, "https://other.example/org/repo.git"),
        ] {
            assert!(registry.refuse(push, id, url).is_err());
            assert_eq!(registry.0.lock().unwrap().entries.len(), 1);
        }
        registry
            .refuse("push", renewal_id, "https://github.com/org/repo.git")
            .unwrap();
        let error = task.await.unwrap().err().expect("refused renewal");
        assert_eq!(
            error.to_string(),
            "git command failed: git credential renewal refused"
        );
        assert!(registry.0.lock().unwrap().entries.is_empty());
    }

    #[tokio::test]
    async fn renewal_reemits_the_same_request_until_the_absolute_deadline() {
        let engine = crate::engine::RuntimeEngine::new();
        let mut signals = engine.subscribe_signals();
        let registry = PushCredentialRenewals::default();
        let result = registry
            .renew_with_timeout(
                "push",
                (ROUTE, &owner(), GitAuthScheme::GithubToken),
                &engine.signal_tx,
                Duration::from_millis(50),
                Duration::from_millis(10),
            )
            .await;
        let error = result.err().expect("renewal must time out");
        assert_eq!(error.error_class(), crate::types::ErrorClass::Transient);
        assert!(error
            .to_string()
            .contains("git credential renewal timed out"));
        assert!(registry.0.lock().unwrap().entries.is_empty());
        let mut ids = Vec::new();
        while let Ok(Signal::GitPushCredentialRenewalRequested {
            push_id,
            renewal_id,
        }) = signals.try_recv()
        {
            assert_eq!(push_id, "push");
            ids.push(renewal_id);
        }
        assert!(ids.len() >= 2);
        assert!(ids.iter().all(|id| *id == ids[0]));
    }

    #[tokio::test]
    async fn renewal_ack_does_not_remove_the_waiter_or_stop_fresh_durable_signals() {
        let dir = tempfile::tempdir().unwrap();
        let engine = crate::engine::RuntimeEngine::new();
        let store = Arc::new(
            crate::ws_client::DurableSignalStore::open(dir.path(), "01TEST00000000000000000000")
                .await
                .unwrap(),
        );
        engine
            .install_durable_signal_store(store.clone())
            .await
            .unwrap();
        let mut signals = engine.subscribe_signals();
        let registry = PushCredentialRenewals::default();
        let waiting = registry.clone();
        let sender = engine.signal_tx.clone();
        let task = tokio::spawn(async move {
            waiting
                .renew_with_timeout(
                    "push",
                    (ROUTE, &owner(), GitAuthScheme::GithubToken),
                    &sender,
                    Duration::from_secs(5),
                    Duration::from_millis(50),
                )
                .await
        });
        let Signal::GitPushCredentialRenewalRequested { renewal_id, .. } =
            signals.recv().await.unwrap()
        else {
            panic!("renewal signal")
        };
        let first = store.pending().await.unwrap().unwrap();
        assert!(store.acknowledge(&first, first.signal_id).await.unwrap());
        assert_eq!(registry.0.lock().unwrap().entries.len(), 1);
        // Replacing the observer models a WebSocket session reconnect. The
        // engine's waiter remains independent of either observer's lifetime.
        drop(signals);
        let mut reconnected = engine.subscribe_signals();
        let Signal::GitPushCredentialRenewalRequested {
            renewal_id: repeated_id,
            ..
        } = reconnected.recv().await.unwrap()
        else {
            panic!("renewal signal")
        };
        let second = store.pending().await.unwrap().unwrap();
        assert_eq!(renewal_id, repeated_id);
        assert_ne!(first.signal_id, second.signal_id);
        registry
            .deliver(
                "push",
                renewal_id,
                "https://github.com/org/repo.git",
                &owner(),
                credential(None),
            )
            .unwrap();
        assert!(task.await.unwrap().is_ok());
        assert!(registry.0.lock().unwrap().entries.is_empty());
    }

    #[tokio::test]
    async fn renewal_deadline_includes_waiting_for_outbox_capacity() {
        let dir = tempfile::tempdir().unwrap();
        let engine = crate::engine::RuntimeEngine::new();
        let store = Arc::new(
            crate::ws_client::DurableSignalStore::open(dir.path(), "01TEST00000000000000000000")
                .await
                .unwrap(),
        );
        engine
            .install_durable_signal_store(store.clone())
            .await
            .unwrap();
        store.force_count_quota_full().unwrap();
        let registry = PushCredentialRenewals::default();
        let error = registry
            .renew_with_timeout(
                "push",
                (ROUTE, &owner(), GitAuthScheme::GithubToken),
                &engine.signal_tx,
                Duration::from_millis(50),
                Duration::from_millis(10),
            )
            .await
            .err()
            .unwrap();
        assert_eq!(error.error_class(), crate::types::ErrorClass::Transient);
        assert!(error
            .to_string()
            .contains("git credential renewal timed out"));
        assert!(registry.0.lock().unwrap().entries.is_empty());
    }

    #[tokio::test]
    async fn renewal_accepts_nonexpiring_and_future_credentials_but_refuses_expired() {
        let engine = crate::engine::RuntimeEngine::new();
        let mut signals = engine.subscribe_signals();
        for (expiry, accepted) in [
            (None, true),
            (
                Some((chrono::Utc::now() + chrono::Duration::minutes(5)).to_rfc3339()),
                true,
            ),
            (
                Some((chrono::Utc::now() - chrono::Duration::minutes(5)).to_rfc3339()),
                false,
            ),
            (Some("invalid".to_owned()), false),
        ] {
            let registry = PushCredentialRenewals::default();
            let waiting = registry.clone();
            let sender = engine.signal_tx.clone();
            let task = tokio::spawn(async move {
                waiting
                    .renew("push", ROUTE, &owner(), GitAuthScheme::GithubToken, &sender)
                    .await
            });
            let Signal::GitPushCredentialRenewalRequested { renewal_id, .. } =
                signals.recv().await.unwrap()
            else {
                panic!("renewal signal")
            };
            registry
                .deliver(
                    "push",
                    renewal_id,
                    "https://github.com/org/repo.git",
                    &owner(),
                    credential(expiry),
                )
                .unwrap();
            assert_eq!(task.await.unwrap().is_ok(), accepted);
            assert!(registry.0.lock().unwrap().entries.is_empty());
        }
    }

    #[tokio::test]
    async fn renewal_cancellation_and_shutdown_remove_pending_entries() {
        let engine = crate::engine::RuntimeEngine::new();
        let mut signals = engine.subscribe_signals();
        let registry = PushCredentialRenewals::default();
        for shutdown in [false, true] {
            let waiting = registry.clone();
            let sender = engine.signal_tx.clone();
            let task = tokio::spawn(async move {
                waiting
                    .renew("push", ROUTE, &owner(), GitAuthScheme::GithubToken, &sender)
                    .await
            });
            let _ = signals.recv().await.unwrap();
            assert_eq!(registry.0.lock().unwrap().entries.len(), 1);
            if shutdown {
                registry.shutdown();
                assert!(task.await.unwrap().is_err());
                assert!(registry
                    .reserve("push", ROUTE, &owner(), GitAuthScheme::GithubToken)
                    .is_err());
            } else {
                task.abort();
                let _ = task.await;
            }
            assert!(registry.0.lock().unwrap().entries.is_empty());
        }
    }
}
