//! Exact-turn repeat gate shared by the provider-native wait guardrails.
//!
//! Every adapter has wait surfaces unc cannot see as MCP calls — Codex's
//! `collaboration.wait_agent` / `functions.wait`, Claude's `Monitor` and
//! background-task output polling — so a wait loop has to be corrected from
//! provider evidence instead. What the *resource* is and how its state is read
//! differs per adapter; the repeat contract below does not, and duplicating it
//! is how the two halves drift apart.
//!
//! The contract: the first terminal/missing result is new information and only
//! establishes a baseline. One identical later result is steered, another is
//! interrupted. Progress, a changed resource, an unknown state, and explicit
//! lifecycle operations all fail open.

use std::collections::HashMap;
use std::hash::Hash;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ResourceState {
    Active,
    Progressing,
    Terminal,
    Missing,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WaitDecision {
    Continue,
    Steer,
    Interrupt,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WaitObservation<K, R> {
    /// The turn that issued the wait. Corrections are bound to it exactly, so a
    /// later turn is never punished for an earlier one.
    pub issuing_turn: K,
    pub resource: R,
    pub state: ResourceState,
    pub fingerprint: String,
    /// Historical evidence read before a cold resume is never actionable.
    pub post_resume: bool,
    /// An explicit lifecycle operation (`functions.wait({terminate:true})`) is
    /// not polling and is always exempt.
    pub terminate: bool,
    /// Unrelated activity in the same turn does NOT excuse this episode. Set it
    /// only where other activity provably cannot change the resource — waiting
    /// on a child that was never spawned, say — otherwise a loop that
    /// interleaves one status call per round is never correctable.
    pub sticky: bool,
}

#[derive(Debug, Clone)]
struct RepeatEpisode<R> {
    resource: R,
    fingerprint: String,
    steered: bool,
    sticky: bool,
}

#[derive(Debug)]
pub struct WaitObserver<K, R> {
    episodes: HashMap<K, RepeatEpisode<R>>,
}

impl<K, R> Default for WaitObserver<K, R> {
    fn default() -> Self {
        Self {
            episodes: HashMap::new(),
        }
    }
}

impl<K: Clone + Eq + Hash, R: Clone + PartialEq> WaitObserver<K, R> {
    pub fn observe(&mut self, observation: &WaitObservation<K, R>) -> WaitDecision {
        if observation.terminate {
            self.episodes.remove(&observation.issuing_turn);
            return WaitDecision::Continue;
        }
        if !observation.post_resume {
            return WaitDecision::Continue;
        }
        match observation.state {
            ResourceState::Active | ResourceState::Progressing | ResourceState::Unknown => {
                self.episodes.remove(&observation.issuing_turn);
                WaitDecision::Continue
            }
            ResourceState::Terminal | ResourceState::Missing => {
                let episode = RepeatEpisode {
                    resource: observation.resource.clone(),
                    fingerprint: observation.fingerprint.clone(),
                    steered: false,
                    sticky: observation.sticky,
                };
                let Some(previous) = self.episodes.get_mut(&observation.issuing_turn) else {
                    self.episodes
                        .insert(observation.issuing_turn.clone(), episode);
                    return WaitDecision::Continue;
                };
                if previous.resource != observation.resource
                    || previous.fingerprint != observation.fingerprint
                {
                    *previous = episode;
                    return WaitDecision::Continue;
                }
                if previous.steered {
                    WaitDecision::Interrupt
                } else {
                    previous.steered = true;
                    WaitDecision::Steer
                }
            }
        }
    }

    /// Lifecycle reset: the turn ended, was interrupted, or a new one is being
    /// dispatched. Drops the episode unconditionally.
    pub fn reset_turn(&mut self, turn: &K) {
        self.episodes.remove(turn);
    }

    /// Lifecycle reset across every turn.
    pub fn reset_all(&mut self) {
        self.episodes.clear();
    }

    /// "Something else happened in this turn" reset — unrelated activity is
    /// evidence the turn is doing work, which excuses a wait on a resource that
    /// may have progressed. Sticky episodes survive it.
    pub fn reset_progress(&mut self, turn: &K) {
        if self
            .episodes
            .get(turn)
            .is_some_and(|episode| episode.sticky)
        {
            return;
        }
        self.episodes.remove(turn);
    }

    /// `reset_progress` for every turn.
    pub fn reset_progress_all(&mut self) {
        self.episodes.retain(|_, episode| episode.sticky);
    }

    #[cfg(test)]
    pub fn episode_count(&self) -> usize {
        self.episodes.len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn observation(turn: &str, sticky: bool) -> WaitObservation<String, &'static str> {
        WaitObservation {
            issuing_turn: turn.to_string(),
            resource: "resource",
            state: ResourceState::Terminal,
            fingerprint: "same".into(),
            post_resume: true,
            terminate: false,
            sticky,
        }
    }

    #[test]
    fn baseline_then_steer_then_interrupt_per_exact_turn() {
        let mut observer = WaitObserver::default();
        let first = observation("t1", false);
        assert_eq!(observer.observe(&first), WaitDecision::Continue);
        assert_eq!(observer.observe(&first), WaitDecision::Steer);
        assert_eq!(observer.observe(&first), WaitDecision::Interrupt);
        assert_eq!(
            observer.observe(&observation("t2", false)),
            WaitDecision::Continue,
            "another turn starts its own episode"
        );
    }

    #[test]
    fn progress_change_and_terminate_fail_open() {
        for mutate in [
            |o: &mut WaitObservation<String, &'static str>| o.state = ResourceState::Active,
            |o: &mut WaitObservation<String, &'static str>| o.state = ResourceState::Unknown,
            |o: &mut WaitObservation<String, &'static str>| o.fingerprint = "grew".into(),
            |o: &mut WaitObservation<String, &'static str>| o.resource = "other",
            |o: &mut WaitObservation<String, &'static str>| o.terminate = true,
            |o: &mut WaitObservation<String, &'static str>| o.post_resume = false,
        ] {
            let mut observer = WaitObserver::default();
            let base = observation("t1", false);
            assert_eq!(observer.observe(&base), WaitDecision::Continue);
            let mut changed = base.clone();
            mutate(&mut changed);
            assert_eq!(observer.observe(&changed), WaitDecision::Continue);
        }
    }

    #[test]
    fn sticky_episodes_survive_progress_resets_only() {
        for sticky in [true, false] {
            let mut observer = WaitObserver::default();
            let base = observation("t1", sticky);
            assert_eq!(observer.observe(&base), WaitDecision::Continue);
            observer.reset_progress(&"t1".to_string());
            assert_eq!(observer.episode_count(), usize::from(sticky));
            observer.reset_progress_all();
            assert_eq!(observer.episode_count(), usize::from(sticky));
            observer.reset_turn(&"t1".to_string());
            assert_eq!(observer.episode_count(), 0, "lifecycle reset is absolute");
        }
    }
}
