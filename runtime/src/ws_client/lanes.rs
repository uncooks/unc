//! Per-agent ordering for the reconnect-owned command worker.
//!
//! Every work item names the lanes it occupies. An item starts only when no
//! running item and no earlier waiting item holds any of its lanes, so work
//! for one agent keeps admission order while other agents proceed. A graceful
//! `StopAgent` that waits for a busy provider therefore delays only commands
//! for that agent.

use std::collections::{HashSet, VecDeque};

use crate::wire::WireCommand;

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub(super) enum LaneKey {
    /// Commands and teardown scoped to one agent id.
    Agent(String),
    /// Commands that name no agent: CLI auth, usage queries, worktree
    /// listing, orphan reclaim, and text the worker cannot parse.
    Global,
    Provider(u8),
    AvailableProvider,
    Integration(String),
    /// Refresh-only work must not occupy the coordinator's command lane.
    BoundedFetch(String),
    SshPushPermission,
    /// Long housekeeping over every clone, kept off the global lane so CLI
    /// auth and worktree listing never wait behind it.
    Maintenance,
}

/// Lanes a command occupies. A fork also occupies its source agent's lane,
/// so it reads the source session after every earlier command for the source.
pub(super) fn command_lane_keys(command: &WireCommand) -> Vec<LaneKey> {
    let agent = |id: &String| LaneKey::Agent(id.clone());
    match command {
        WireCommand::RewrapAccountSecrets { .. } => vec![LaneKey::Global],
        WireCommand::PrepareRepo { .. } => vec![LaneKey::Global],
        WireCommand::PruneBranches { .. } => vec![LaneKey::Maintenance],
        WireCommand::FetchRepo {
            repo_url,
            deadline_ms: Some(_),
            ..
        } => vec![LaneKey::BoundedFetch(repo_url.clone())],
        WireCommand::ProviderOp {
            upgrade_read: Some(true),
            op,
            ..
        } if {
            use crate::types::ProviderOperation::*;
            matches!(
                op,
                VerifyGitPatRepository {
                    cutover_expiry: Some(true),
                    expected_repository_id: Some(_),
                    ..
                } | Probe {
                    expected_repository_id: Some(_)
                } | BranchRules {
                    expected_repository_id: Some(_),
                    ..
                } | GitlabBotIdentity
                    | GitlabBotCoverage {
                        cutover_pagination: Some(true),
                        include_evidence: Some(true),
                        ..
                    }
            )
        } =>
        {
            vec![LaneKey::AvailableProvider]
        }
        WireCommand::ProviderOp { repo_url, .. } => {
            // Stable buckets bound REST concurrency without occupying the CLI lane.
            let bucket = repo_url
                .bytes()
                .fold(0u8, |hash, byte| hash.wrapping_mul(31).wrapping_add(byte))
                % 4;
            vec![LaneKey::Provider(bucket)]
        }
        WireCommand::McpOAuthRefresh { integration_id, .. } => {
            vec![LaneKey::Integration(integration_id.clone())]
        }
        WireCommand::UpdateMcpServers { agent_id, .. } => vec![agent(agent_id)],
        WireCommand::SpawnAgent {
            agent_id,
            fork_from,
            ..
        } => {
            let mut keys = vec![agent(agent_id)];
            if let Some(source) = fork_from {
                if source.agent_id != *agent_id {
                    keys.push(agent(&source.agent_id));
                }
            }
            keys
        }
        WireCommand::RemoveWorktree {
            expected_agent_id, ..
        } => vec![expected_agent_id.as_ref().map_or(LaneKey::Global, agent)],
        WireCommand::CleanWorktree {
            expected_agent_id, ..
        } => vec![agent(expected_agent_id)],
        WireCommand::GetGitPushStatus { agent_id, .. }
        | WireCommand::GitPush { agent_id, .. }
        | WireCommand::GitPushSsh { agent_id, .. }
        | WireCommand::StopAgent { agent_id, .. }
        | WireCommand::WorktreeStatus { agent_id, .. }
        | WireCommand::InspectGitMerge { agent_id, .. }
        | WireCommand::InspectGitMergeability { agent_id, .. }
        | WireCommand::ListBranchCommits { agent_id, .. }
        | WireCommand::RefreshWorktree { agent_id, .. }
        | WireCommand::FetchRepo { agent_id, .. }
        | WireCommand::SendInput { agent_id, .. }
        | WireCommand::CheckoutReviewHead { agent_id, .. }
        | WireCommand::CancelQueuedInput { agent_id, .. }
        | WireCommand::InterruptAgent { agent_id, .. }
        | WireCommand::CompactAgent { agent_id, .. }
        | WireCommand::PtyInput { agent_id, .. }
        | WireCommand::PtyResize { agent_id, .. }
        | WireCommand::PtyStreamStart { agent_id, .. }
        | WireCommand::PtyStreamStop { agent_id, .. }
        | WireCommand::PtyStreamStopAll { agent_id, .. }
        | WireCommand::ProvideAnswers { agent_id, .. }
        | WireCommand::ProvideFeedback { agent_id, .. }
        | WireCommand::WriteAgentFiles { agent_id, .. }
        | WireCommand::AttachUploads { agent_id, .. }
        | WireCommand::AttachTaskRef { agent_id, .. }
        | WireCommand::AttachWireframeBundle { agent_id, .. }
        | WireCommand::RunDevServer { agent_id, .. }
        | WireCommand::StopDevServer { agent_id, .. }
        | WireCommand::PresentFile { agent_id, .. }
        | WireCommand::PresentWireframe { agent_id, .. }
        | WireCommand::ExportAgentSession { agent_id, .. }
        | WireCommand::StartPreviewTunnel { agent_id, .. }
        | WireCommand::StopPreviewTunnel { agent_id, .. }
        | WireCommand::PurgeAgentSession { agent_id, .. } => vec![agent(agent_id)],
        WireCommand::SetGitPushSshPermission(_) => vec![LaneKey::SshPushPermission],
        WireCommand::RefuseGitPushCredentialRenewal { .. }
        | WireCommand::RenewGitPushCredential { .. }
        | WireCommand::ListRetainedMetadata { .. }
        | WireCommand::ReconcileRetainedMetadata { .. }
        | WireCommand::ListWorktrees { .. }
        | WireCommand::AuthenticateCLI { .. }
        | WireCommand::ProvideAuthInput { .. }
        | WireCommand::ConfigureToolchains(_)
        | WireCommand::OpencodeAuth { .. }
        | WireCommand::QueryClaudeUsage { .. } => vec![LaneKey::Global],
    }
}

/// Admission-ordered conflict scheduler over lane keys.
pub(super) struct LaneScheduler<T> {
    waiting: VecDeque<(Vec<LaneKey>, T)>,
    held: HashSet<LaneKey>,
}

impl<T> LaneScheduler<T> {
    pub(super) fn new() -> Self {
        Self {
            waiting: VecDeque::new(),
            held: HashSet::new(),
        }
    }

    pub(super) fn waiting_len(&self) -> usize {
        self.waiting.len()
    }

    pub(super) fn push(&mut self, keys: Vec<LaneKey>, item: T) {
        self.waiting.push_back((keys, item));
    }

    /// Remove every waiting item that may start now, in admission order, and
    /// hold its lanes until [`Self::release`].
    pub(super) fn take_ready(&mut self) -> Vec<(Vec<LaneKey>, T)> {
        let mut blocked = self.held.clone();
        let mut ready = Vec::new();
        let mut still_waiting = VecDeque::with_capacity(self.waiting.len());
        for (mut keys, item) in self.waiting.drain(..) {
            if keys == [LaneKey::AvailableProvider] {
                let Some(free) = (0..4)
                    .map(LaneKey::Provider)
                    .find(|key| !blocked.contains(key))
                else {
                    still_waiting.push_back((keys, item));
                    continue;
                };
                keys[0] = free;
            }
            if keys.iter().any(|key| blocked.contains(key)) {
                blocked.extend(keys.iter().cloned());
                still_waiting.push_back((keys, item));
            } else {
                blocked.extend(keys.iter().cloned());
                self.held.extend(keys.iter().cloned());
                ready.push((keys, item));
            }
        }
        self.waiting = still_waiting;
        ready
    }

    pub(super) fn release(&mut self, keys: &[LaneKey]) {
        for key in keys {
            self.held.remove(key);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[allow(dead_code)]
    mod fixtures {
        include!(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/support/kbs.rs"));
    }

    #[test]
    fn colliding_held_reads_share_four_physical_lanes() {
        let mut scheduler = LaneScheduler::new();
        let mut ordinary = HashSet::new();
        for n in 0..13 {
            let suffix = 100 + 11 * (n % 9) + 4 * (n / 9);
            let mut wrapped = serde_json::json!({"command":{
              "type":"ProviderOp","provider":"gitlab","authScheme":"gitlab_private_token","token":"token",
              "repoUrl":format!("https://forge.example/o/r{suffix}"),"deadlineMs":5000,
              "op":{"type":"verifyGitPatRepository","expectedRepositoryId":suffix.to_string(),"cutoverExpiry":true}
            }});
            fixtures::seal_command(&mut wrapped);
            ordinary.insert(lane_keys(wrapped["command"].clone()));
            wrapped["command"]["upgradeRead"] = serde_json::json!(true);
            scheduler.push(lane_keys(wrapped["command"].clone()), n);
        }
        assert_eq!(ordinary.len(), 1);
        for size in [4, 4, 4, 1] {
            let ready = scheduler.take_ready();
            assert_eq!(ready.len(), size);
            assert!(scheduler.take_ready().is_empty());
            for (keys, _) in ready {
                scheduler.release(&keys);
            }
        }
    }

    fn agent(id: &str) -> LaneKey {
        LaneKey::Agent(id.into())
    }

    fn labels(ready: Vec<(Vec<LaneKey>, &'static str)>) -> Vec<&'static str> {
        ready.into_iter().map(|(_, item)| item).collect()
    }

    #[test]
    fn bounded_fetch_lane_leaves_agent_commands_responsive() {
        let bounded: WireCommand = serde_json::from_value(serde_json::json!({
            "type":"FetchRepo", "agentId":"coordinator", "repoUrl":"https://forge/repo","verifiedOwner":{"provider":"gitlab","forgeOrigin":"https://forge","repositoryId":"17"},
            "gitToken":null, "authScheme":null, "branch":"main", "deadlineMs":123,
        }))
        .unwrap();
        let normal: WireCommand = serde_json::from_value(serde_json::json!({
            "type":"FetchRepo", "agentId":"coordinator", "repoUrl":"https://forge/repo","verifiedOwner":{"provider":"gitlab","forgeOrigin":"https://forge","repositoryId":"17"}, "gitToken":null, "authScheme":null,
        })).unwrap();
        assert_eq!(command_lane_keys(&normal), vec![agent("coordinator")]);
        let mut lanes = LaneScheduler::new();
        lanes.push(command_lane_keys(&bounded), "fetch");
        assert_eq!(labels(lanes.take_ready()), ["fetch"]);
        // Input, stop and push all retain this agent lane, independent of the fetch lane.
        let commands = [
            (
                "input",
                serde_json::json!({"type":"SendInput","agentId":"coordinator","text":"hello","expectedExecutionGeneration":1,"expectedSpawnIncarnationId":"00000000-0000-0000-0000-000000000001"}),
            ),
            (
                "stop",
                serde_json::json!({"type":"StopAgent","agentId":"coordinator","expectedExecutionGeneration":1,"expectedSpawnIncarnationId":"00000000-0000-0000-0000-000000000001"}),
            ),
            (
                "push",
                serde_json::json!({"type":"GitPush","agentId":"coordinator","repoUrl":"https://forge/repo","verifiedOwner":{"provider":"gitlab","forgeOrigin":"https://forge","repositoryId":"17"},"gitToken":null,"authScheme":null,"credentialExpiresAt":null,"branch":"feature","pushId":"push","prePushHookTimeoutSecs":30}),
            ),
        ];
        for (label, value) in commands {
            let command: WireCommand = serde_json::from_value(value).unwrap();
            assert_eq!(command_lane_keys(&command), vec![agent("coordinator")]);
            lanes.push(command_lane_keys(&command), label);
            assert_eq!(labels(lanes.take_ready()), [label]);
            lanes.release(&[agent("coordinator")]);
        }
        lanes.push(command_lane_keys(&bounded), "next-fetch");
        assert!(lanes.take_ready().is_empty());
        lanes.release(&command_lane_keys(&bounded));
        assert_eq!(labels(lanes.take_ready()), ["next-fetch"]);
    }

    #[test]
    fn distinct_agents_start_together_and_one_agent_stays_fifo() {
        let mut lanes = LaneScheduler::new();
        lanes.push(vec![agent("b")], "stop-b");
        lanes.push(vec![agent("a")], "status-a");
        lanes.push(vec![agent("b")], "status-b");
        lanes.push(vec![LaneKey::Global], "auth");
        assert_eq!(labels(lanes.take_ready()), ["stop-b", "status-a", "auth"]);
        assert!(lanes.take_ready().is_empty());
        lanes.release(&[agent("a")]);
        assert!(lanes.take_ready().is_empty(), "status-b waits for stop-b");
        lanes.release(&[agent("b")]);
        assert_eq!(labels(lanes.take_ready()), ["status-b"]);
        assert_eq!(lanes.waiting_len(), 0);
    }

    #[test]
    fn fork_waits_for_both_lanes_and_later_source_work_waits_for_fork() {
        let mut lanes = LaneScheduler::new();
        lanes.push(vec![agent("a")], "input-a");
        lanes.push(vec![agent("b"), agent("a")], "fork-b-from-a");
        lanes.push(vec![agent("a")], "stop-a");
        lanes.push(vec![agent("c")], "status-c");
        assert_eq!(labels(lanes.take_ready()), ["input-a", "status-c"]);
        lanes.release(&[agent("a")]);
        assert_eq!(labels(lanes.take_ready()), ["fork-b-from-a"]);
        lanes.release(&[agent("b"), agent("a")]);
        assert_eq!(labels(lanes.take_ready()), ["stop-a"]);
    }

    #[test]
    fn waiting_fork_holds_its_destination_lane_for_later_work() {
        let mut lanes = LaneScheduler::new();
        lanes.push(vec![agent("a")], "input-a");
        lanes.push(vec![agent("b"), agent("a")], "fork-b-from-a");
        lanes.push(vec![agent("b")], "input-b");
        assert_eq!(labels(lanes.take_ready()), ["input-a"]);
        assert_eq!(lanes.waiting_len(), 2, "input-b waits behind the fork");
        lanes.release(&[agent("a")]);
        assert_eq!(labels(lanes.take_ready()), ["fork-b-from-a"]);
        lanes.release(&[agent("b"), agent("a")]);
        assert_eq!(labels(lanes.take_ready()), ["input-b"]);
    }

    fn lane_keys(command: serde_json::Value) -> Vec<LaneKey> {
        let message: crate::wire::ControlPlaneMessage = serde_json::from_value(serde_json::json!({
            "v": crate::wire::PROTOCOL_VERSION,
            "kind": "command",
            "commandId": "c",
            "command": command,
        }))
        .unwrap();
        command_lane_keys(&message.command)
    }

    #[test]
    fn git_push_status_waits_for_prior_start_admission() {
        let status = lane_keys(serde_json::json!({
            "type": "GetGitPushStatus", "agentId": "a", "pushId": "push",
        }));
        assert_eq!(status, [agent("a")]);
        let mut lanes = LaneScheduler::new();
        lanes.push(vec![agent("a")], "start-push");
        lanes.push(status, "probe-push");
        assert_eq!(labels(lanes.take_ready()), ["start-push"]);
        lanes.release(&[agent("a")]);
        assert_eq!(labels(lanes.take_ready()), ["probe-push"]);
    }

    #[test]
    fn fork_occupies_target_and_source_lanes() {
        let keys = lane_keys(serde_json::json!({
            "type": "SpawnAgent", "taskId": "1", "executionGeneration": 0,
            "agentId": "b",
            "adapterType": "opencode",
            "config": {
                "model": "m",
                "extraArgs": [],
                "env": {},
                "sealedEnv": {},
                "guardrailPolicy": {"commandPrefixes": []},
                "inactivityIdleSecs": 300,
                "autoCompactTokens": 0,
            },
            "mcpConfig": { "mcpConfigRevision": 1, "servers": {} },
            "projectSlug": "unc",
            "files": [],
            "forkFrom": { "sessionId": "s", "agentId": "a", "attemptId": "t" },
        }));
        assert_eq!(keys, [agent("b"), agent("a")]);
    }

    #[test]
    fn orphan_reclaim_uses_global_lane_and_owned_reclaim_uses_agent_lane() {
        assert_eq!(
            lane_keys(serde_json::json!({ "type": "RemoveWorktree", "worktreePath": "/w" })),
            [LaneKey::Global]
        );
        assert_eq!(
            lane_keys(serde_json::json!({
                "type": "RemoveWorktree",
                "worktreePath": "/w",
                "expectedAgentId": "a",
            })),
            [agent("a")]
        );
    }

    #[test]
    fn prune_branches_runs_on_the_maintenance_lane() {
        let keys = lane_keys(serde_json::json!({
            "type": "PruneBranches",
            "repos": [{ "repoUrl": "https://forge/repo", "keepBranches": ["main"] }],
        }));
        assert_eq!(keys, [LaneKey::Maintenance]);
        let mut lanes = LaneScheduler::new();
        lanes.push(keys.clone(), "prune");
        lanes.push(vec![LaneKey::Global], "auth");
        lanes.push(keys, "next-prune");
        assert_eq!(labels(lanes.take_ready()), ["prune", "auth"]);
        lanes.release(&[LaneKey::Maintenance]);
        assert_eq!(labels(lanes.take_ready()), ["next-prune"]);
    }

    #[test]
    fn write_agent_files_occupies_the_receiving_agents_input_lane() {
        let command = WireCommand::WriteAgentFiles {
            agent_id: "7".into(),
            project_slug: "unc".into(),
            files: vec![],
            expected_execution_generation: 3,
            expected_spawn_incarnation_id: uuid::Uuid::new_v4(),
        };
        assert_eq!(command_lane_keys(&command), vec![agent("7")]);
    }
}
