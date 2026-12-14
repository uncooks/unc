//! Fail-open observation of Codex-native wait tools.  Codex has two wait
//! surfaces: app-server `collabAgentToolCall` items and response items written
//! by code mode (`collaboration.wait_agent` and `functions.wait`).  Neither is
//! an unc MCP call, so correction has to be derived from provider lifecycle
//! evidence rather than from the MCP polling guardrail.

use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

use serde_json::Value;

pub use super::wait_observer::{ResourceState, WaitDecision};
use super::wait_observer::{WaitObservation, WaitObserver};

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct IssuingTurn {
    pub thread_id: String,
    pub turn_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum WaitResource {
    CollabChildren {
        thread_ids: Vec<String>,
    },
    /// `collaboration.wait_agent` issued with NO known child at all, on a turn
    /// whose start this tracker observed.  Distinct from
    /// `Unknown{coldCollabWait}`: there the child map is merely unverified
    /// (cold resume), here it is verifiably empty, so a timed-out wait is a
    /// wait on nothing and no amount of unrelated activity can change that.
    NoCollabChildren,
    CodeCell {
        cell_id: String,
    },
    Unknown {
        kind: String,
    },
}

#[derive(Debug)]
pub enum TailerItem {
    Json(Value),
    ParserDrift { line: String, error: String },
}

/// A rollout line recording a finished history compaction:
/// `{"timestamp":…,"ordinal":…,"type":"compacted","payload":{…}}`. Codex writes
/// one per compaction, which is what makes the rollout the authoritative count.
fn is_compacted_item(value: &Value) -> bool {
    value.get("type").and_then(Value::as_str) == Some("compacted")
}

/// Append-only JSONL reader. A cold resume starts at the last complete line so
/// historical terminal items cannot become post-resume evidence. Incomplete
/// lines wait for their trailing newline.
pub struct CodexRolloutTailer {
    path: PathBuf,
    offset: u64,
    partial: Vec<u8>,
    compactions: u32,
}

impl CodexRolloutTailer {
    pub async fn open_worker(
        path: impl Into<PathBuf>,
        cold_resume: bool,
    ) -> std::io::Result<(super::tailer_worker::TailerWorker<Self>, u32)> {
        let path = path.into();
        // Small opens/scans retain capacity independent of git jobs. Larger
        // history scans run on the main lane inside the protocol's open job.
        const SHORT_SCAN_MAX_BYTES: u64 = 1024 * 1024;
        let opened = crate::blocking::run_short_blocking(move || {
            if cold_resume && std::fs::metadata(&path)?.len() > SHORT_SCAN_MAX_BYTES {
                Ok::<_, std::io::Error>(Err(path))
            } else {
                Self::open(path, cold_resume).map(Ok)
            }
        })
        .await
        .map_err(std::io::Error::other)??;
        let tailer = match opened {
            Ok(tailer) => tailer,
            Err(path) => crate::blocking::run_blocking(move || Self::open(path, true))
                .await
                .map_err(std::io::Error::other)??,
        };
        let compactions = tailer.compactions();
        Ok((
            super::tailer_worker::TailerWorker::start(tailer),
            compactions,
        ))
    }

    pub fn open(path: impl Into<PathBuf>, cold_resume: bool) -> std::io::Result<Self> {
        let path = path.into();
        let mut file = File::open(&path)?;
        // A cold resume skips what is already written, but the compactions in
        // it still happened. Count them, and start the tail at the same
        // boundary the count stopped at: past the last newline within one
        // captured length. A line appended while this runs is then read exactly
        // once, by the tail, instead of being counted here and replayed there.
        let (offset, compactions) = if cold_resume {
            let len = file.metadata()?.len();
            let mut buf = vec![0u8; usize::try_from(len).unwrap_or(usize::MAX)];
            file.read_exact(&mut buf)?;
            let boundary = buf
                .iter()
                .rposition(|byte| *byte == b'\n')
                .map(|index| index as u64 + 1)
                .unwrap_or(0);
            let counted = buf[..usize::try_from(boundary).unwrap_or(0)]
                .split(|byte| *byte == b'\n')
                .filter(|line| !line.is_empty())
                .filter(|line| {
                    serde_json::from_slice::<Value>(line)
                        .is_ok_and(|value| is_compacted_item(&value))
                })
                .count() as u32;
            (boundary, counted)
        } else {
            (0, 0)
        };
        Ok(Self {
            path,
            offset,
            partial: Vec::new(),
            compactions,
        })
    }

    /// Compactions recorded in this rollout: the ones already written when the
    /// tailer opened plus every one it has read since.
    pub fn compactions(&self) -> u32 {
        self.compactions
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn poll(&mut self) -> std::io::Result<Vec<TailerItem>> {
        let mut file = match File::open(&self.path) {
            Ok(file) => file,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(error) => return Err(error),
        };
        let len = file.metadata()?.len();
        if len < self.offset {
            // Truncated or replaced: the history this count described is gone,
            // so the re-read from the top must not add to it.
            self.offset = 0;
            self.partial.clear();
            self.compactions = 0;
        }
        file.seek(SeekFrom::Start(self.offset))?;
        let mut appended = Vec::new();
        file.read_to_end(&mut appended)?;
        self.offset += appended.len() as u64;
        self.partial.extend(appended);

        let complete_len = self
            .partial
            .iter()
            .rposition(|byte| *byte == b'\n')
            .map(|index| index + 1)
            .unwrap_or(0);
        if complete_len == 0 {
            return Ok(Vec::new());
        }
        let complete: Vec<u8> = self.partial.drain(..complete_len).collect();
        Ok(complete
            .split(|byte| *byte == b'\n')
            .filter(|line| !line.is_empty())
            .map(|line| match serde_json::from_slice::<Value>(line) {
                Ok(value) => {
                    if is_compacted_item(&value) {
                        self.compactions += 1;
                    }
                    TailerItem::Json(value)
                }
                Err(error) => TailerItem::ParserDrift {
                    line: String::from_utf8_lossy(line).into_owned(),
                    error: error.to_string(),
                },
            })
            .collect())
    }
}

#[derive(Debug, Clone)]
struct PendingWait {
    turn: IssuingTurn,
    resource: WaitResource,
    terminate: bool,
}

/// Stateful decoder shared by app-server frames and rollout response items.
#[derive(Debug)]
pub struct NativeWaitTracker {
    root_thread_id: String,
    post_resume: bool,
    observer: WaitObserver<IssuingTurn, WaitResource>,
    seen_items: HashSet<String>,
    pending_waits: HashMap<String, PendingWait>,
    exec_calls: HashSet<String>,
    cells: HashMap<String, ResourceState>,
    children: HashMap<String, (ResourceState, String)>,
    /// Turn whose `task_started` this tracker actually read from the rollout.
    /// Only there is an empty child map authoritative: a cold resume (or a
    /// reconnect) tails from EOF, so a child spawned before the tailer opened
    /// would be invisible and the wait must keep failing open.
    observed_turn: Option<String>,
}

impl NativeWaitTracker {
    pub fn new(root_thread_id: impl Into<String>) -> Self {
        Self {
            root_thread_id: root_thread_id.into(),
            post_resume: true,
            observer: WaitObserver::default(),
            seen_items: HashSet::new(),
            pending_waits: HashMap::new(),
            exec_calls: HashSet::new(),
            cells: HashMap::new(),
            children: HashMap::new(),
            observed_turn: None,
        }
    }

    pub fn reset_all(&mut self) {
        self.observer.reset_all();
    }

    pub fn reset_turn(&mut self, turn: &IssuingTurn) {
        self.observer.reset_turn(turn);
    }

    pub fn note_child_state(&mut self, thread_id: &str, status: &str) {
        let state = collab_status(status);
        self.children
            .insert(thread_id.to_string(), (state, status.to_string()));
        if matches!(state, ResourceState::Active | ResourceState::Progressing) {
            self.observer.reset_all();
        }
    }

    #[cfg(test)]
    pub fn episode_count(&self) -> usize {
        self.observer.episode_count()
    }

    /// Canonical app-server v1/v2 `collabAgentToolCall` wait item.
    pub fn observe_collab_item(
        &mut self,
        fallback_turn: Option<&IssuingTurn>,
        item: &Value,
    ) -> Option<(IssuingTurn, WaitDecision)> {
        if item.get("type").and_then(Value::as_str) != Some("collabAgentToolCall")
            || item.get("tool").and_then(Value::as_str) != Some("wait")
        {
            if item
                .get("type")
                .and_then(Value::as_str)
                .is_some_and(|kind| !matches!(kind, "agentMessage" | "reasoning" | "userMessage"))
            {
                self.observer.reset_progress_all();
            }
            return None;
        }
        let item_id = item.get("id").and_then(Value::as_str)?;
        if !self.seen_items.insert(format!("collab:{item_id}")) {
            return None;
        }
        let turn = fallback_turn.cloned().or_else(|| {
            Some(IssuingTurn {
                thread_id: item.get("senderThreadId")?.as_str()?.to_string(),
                turn_id: item.get("turnId")?.as_str()?.to_string(),
            })
        })?;
        let states = item.get("agentsStates").and_then(Value::as_object)?;
        let mut entries: Vec<(String, String, String)> = states
            .iter()
            .filter_map(|(thread_id, value)| {
                let status = value.get("status")?.as_str()?.to_string();
                let message = value
                    .get("message")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                Some((thread_id.clone(), status, message))
            })
            .collect();
        entries.sort();
        if entries.is_empty() {
            return None;
        }
        for (thread_id, status, _) in &entries {
            self.note_child_state(thread_id, status);
        }
        let state = aggregate_states(entries.iter().map(|(_, status, _)| collab_status(status)));
        let resource = WaitResource::CollabChildren {
            thread_ids: entries.iter().map(|(id, _, _)| id.clone()).collect(),
        };
        let fingerprint = entries
            .iter()
            .map(|(id, status, message)| format!("{id}:{status}:{message}"))
            .collect::<Vec<_>>()
            .join("|");
        let decision = self.observer.observe(&WaitObservation {
            issuing_turn: turn.clone(),
            resource,
            state,
            fingerprint,
            post_resume: self.post_resume,
            terminate: false,
            sticky: false,
        });
        Some((turn, decision))
    }

    /// Decode one raw rollout line. Unknown shapes are intentionally ignored.
    pub fn observe_rollout(&mut self, line: &Value) -> Vec<(IssuingTurn, WaitDecision)> {
        let payload = if line.get("type").and_then(Value::as_str) == Some("response_item") {
            line.get("payload").unwrap_or(line)
        } else {
            line
        };
        // `task_started` is the rollout's own turn boundary, and it carries the
        // same `turn_id` the wait items carry in their metadata passthrough —
        // no cross-protocol assumption about app-server turn ids is needed. It
        // arrives as an `event_msg`, which no other arm here decodes.
        if line.get("type").and_then(Value::as_str) == Some("event_msg") {
            let event = line.get("payload").unwrap_or(line);
            if event.get("type").and_then(Value::as_str) == Some("task_started") {
                if let Some(turn_id) = event.get("turn_id").and_then(Value::as_str) {
                    self.observed_turn = Some(turn_id.to_string());
                }
            }
            return Vec::new();
        }
        let item_type = payload.get("type").and_then(Value::as_str).unwrap_or("");
        let call_id = payload.get("call_id").and_then(Value::as_str).unwrap_or("");
        let turn_id = payload
            .pointer("/internal_chat_message_metadata_passthrough/turn_id")
            .and_then(Value::as_str)
            .unwrap_or("");
        let turn = || IssuingTurn {
            thread_id: self.root_thread_id.clone(),
            turn_id: turn_id.to_string(),
        };

        match item_type {
            "custom_tool_call" if payload.get("name").and_then(Value::as_str) == Some("exec") => {
                if !call_id.is_empty() {
                    self.exec_calls.insert(call_id.to_string());
                }
                if !turn_id.is_empty() {
                    self.observer.reset_progress(&turn());
                }
            }
            "function_call" => {
                let name = payload.get("name").and_then(Value::as_str).unwrap_or("");
                if name == "wait_agent" {
                    if turn_id.is_empty() || call_id.is_empty() {
                        return Vec::new();
                    }
                    let mut ids: Vec<String> = self.children.keys().cloned().collect();
                    ids.sort();
                    let resource = if !ids.is_empty() {
                        WaitResource::CollabChildren { thread_ids: ids }
                    } else if self.observed_turn.as_deref() == Some(turn_id) {
                        WaitResource::NoCollabChildren
                    } else {
                        WaitResource::Unknown {
                            kind: "coldCollabWait".into(),
                        }
                    };
                    self.pending_waits.insert(
                        call_id.to_string(),
                        PendingWait {
                            turn: turn(),
                            resource,
                            terminate: false,
                        },
                    );
                } else if name == "wait" {
                    let arguments = parse_arguments(payload.get("arguments"));
                    let Some(cell_id) = arguments.get("cell_id").and_then(Value::as_str) else {
                        return Vec::new();
                    };
                    if turn_id.is_empty() || call_id.is_empty() || !self.cells.contains_key(cell_id)
                    {
                        return Vec::new();
                    }
                    self.pending_waits.insert(
                        call_id.to_string(),
                        PendingWait {
                            turn: turn(),
                            resource: WaitResource::CodeCell {
                                cell_id: cell_id.to_string(),
                            },
                            terminate: arguments.get("terminate").and_then(Value::as_bool)
                                == Some(true),
                        },
                    );
                } else if !turn_id.is_empty() {
                    self.observer.reset_progress(&turn());
                }
            }
            "custom_tool_call_output" if self.exec_calls.remove(call_id) => {
                let output = output_text(payload.get("output"));
                if let Some(cell_id) = running_cell_id(&output) {
                    self.cells.insert(cell_id, ResourceState::Active);
                }
            }
            "function_call_output" => {
                let Some(wait) = self.pending_waits.remove(call_id) else {
                    return Vec::new();
                };
                if !self.seen_items.insert(format!("wait-output:{call_id}")) {
                    return Vec::new();
                }
                let output = output_text(payload.get("output"));
                let resource_sticky = wait.resource == WaitResource::NoCollabChildren;
                let (state, fingerprint) = match &wait.resource {
                    WaitResource::CodeCell { cell_id } => {
                        let state = code_wait_state(&output);
                        if matches!(state, ResourceState::Terminal | ResourceState::Missing) {
                            self.cells.insert(cell_id.clone(), state);
                        }
                        (state, normalize_output(&output))
                    }
                    WaitResource::CollabChildren { thread_ids } => {
                        let states = thread_ids.iter().filter_map(|id| self.children.get(id));
                        let collected: Vec<&(ResourceState, String)> = states.collect();
                        let state = aggregate_states(collected.iter().map(|entry| entry.0));
                        let fingerprint = collected
                            .iter()
                            .map(|entry| entry.1.as_str())
                            .collect::<Vec<_>>()
                            .join("|");
                        (state, fingerprint)
                    }
                    // A wait that returned without a timeout carried real
                    // information (a child this tracker never saw), and a child
                    // that appeared meanwhile makes the emptiness stale: both
                    // fail open. Only "timed out, still no child anywhere" is a
                    // verified wait on nothing.
                    WaitResource::NoCollabChildren => {
                        if self.children.is_empty() && collab_wait_timed_out(&output) {
                            (ResourceState::Missing, normalize_output(&output))
                        } else {
                            (ResourceState::Unknown, String::new())
                        }
                    }
                    WaitResource::Unknown { .. } => (ResourceState::Unknown, String::new()),
                };
                let decision = self.observer.observe(&WaitObservation {
                    issuing_turn: wait.turn.clone(),
                    resource: wait.resource,
                    state,
                    fingerprint,
                    post_resume: self.post_resume,
                    terminate: wait.terminate,
                    // Waiting on a child that was never spawned cannot be
                    // excused by unrelated activity: only `spawn_agent` could
                    // change the resource, and that lands as a child state.
                    sticky: resource_sticky,
                });
                return vec![(wait.turn, decision)];
            }
            _ => {}
        }
        Vec::new()
    }
}

/// `collaboration.wait_agent` reports a timeout as `{"message":"Wait timed
/// out.","timed_out":true}`. Parsed structurally where possible; the textual
/// fallback keeps a reworded/wrapped payload readable. Anything unrecognised is
/// not treated as a timeout, so the wait fails open.
fn collab_wait_timed_out(output: &str) -> bool {
    if let Ok(value) = serde_json::from_str::<Value>(output.trim()) {
        if let Some(flag) = value.get("timed_out").and_then(Value::as_bool) {
            return flag;
        }
    }
    let lower = output.to_ascii_lowercase();
    lower.contains("\"timed_out\": true")
        || lower.contains("\"timed_out\":true")
        || lower.contains("wait timed out")
}

fn collab_status(status: &str) -> ResourceState {
    match status {
        "pendingInit" | "running" | "inProgress" => ResourceState::Active,
        "completed" | "errored" | "failed" | "shutdown" | "interrupted" => ResourceState::Terminal,
        "notFound" => ResourceState::Missing,
        _ => ResourceState::Unknown,
    }
}

fn aggregate_states(states: impl IntoIterator<Item = ResourceState>) -> ResourceState {
    let states: Vec<ResourceState> = states.into_iter().collect();
    if states.is_empty() || states.contains(&ResourceState::Unknown) {
        ResourceState::Unknown
    } else if states
        .iter()
        .any(|state| matches!(state, ResourceState::Active | ResourceState::Progressing))
    {
        ResourceState::Active
    } else if states.contains(&ResourceState::Missing) {
        ResourceState::Missing
    } else {
        ResourceState::Terminal
    }
}

fn parse_arguments(value: Option<&Value>) -> Value {
    match value {
        Some(Value::String(text)) => serde_json::from_str(text).unwrap_or(Value::Null),
        Some(value) => value.clone(),
        None => Value::Null,
    }
}

fn output_text(value: Option<&Value>) -> String {
    match value {
        Some(Value::String(text)) => text.clone(),
        Some(Value::Array(parts)) => parts
            .iter()
            .filter_map(|part| part.get("text").and_then(Value::as_str))
            .collect::<Vec<_>>()
            .join(""),
        Some(value) => value.to_string(),
        None => String::new(),
    }
}

fn running_cell_id(output: &str) -> Option<String> {
    let rest = output.split("Script running with cell ID ").nth(1)?;
    rest.split_whitespace().next().map(str::to_string)
}

fn code_wait_state(output: &str) -> ResourceState {
    let lower = output.to_ascii_lowercase();
    if lower.contains("script running with cell id") || lower.contains("still running") {
        ResourceState::Active
    } else if lower.contains("script completed")
        || lower.contains("process exited")
        || lower.contains("terminated")
        || lower.contains("script failed")
    {
        ResourceState::Terminal
    } else if lower.contains("cell")
        && (lower.contains("not found") || lower.contains("does not exist"))
    {
        ResourceState::Missing
    } else {
        // A timeout or empty/no-output response is not proof of inactivity.
        ResourceState::Unknown
    }
}

fn normalize_output(output: &str) -> String {
    output.split_whitespace().collect::<Vec<_>>().join(" ")
}

pub struct RolloutSnapshot {
    pub items: std::io::Result<Vec<TailerItem>>,
    pub compactions: u32,
}
impl super::tailer_worker::WorkerTailer for CodexRolloutTailer {
    type Output = RolloutSnapshot;
    fn execute(&mut self, operation: super::tailer_worker::TailerOperation) -> Self::Output {
        let items = match operation {
            super::tailer_worker::TailerOperation::Poll
            | super::tailer_worker::TailerOperation::Flush => self.poll(),
            _ => Ok(Vec::new()),
        };
        RolloutSnapshot {
            items,
            compactions: self.compactions(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::io::Write;

    fn turn(id: &str) -> IssuingTurn {
        IssuingTurn {
            thread_id: "root".into(),
            turn_id: id.into(),
        }
    }

    // The bare repeat contract (baseline → steer → interrupt, and the
    // progress/terminate exemptions) lives with the shared observer in
    // `wait_observer.rs`; the tests below cover the Codex-specific decoding.

    #[test]
    fn canonical_collab_v1_v2_statuses_require_unchanged_repeat() {
        let mut tracker = NativeWaitTracker::new("root");
        let t = turn("turn-1");
        for (id, expected) in [
            ("w1", WaitDecision::Continue),
            ("w2", WaitDecision::Steer),
            ("w3", WaitDecision::Interrupt),
        ] {
            let item = json!({
                "type":"collabAgentToolCall", "id":id, "tool":"wait",
                "senderThreadId":"root", "status":"completed",
                "receiverThreadIds":["child"],
                "agentsStates":{"child":{"status":"completed","message":"done"}}
            });
            assert_eq!(
                tracker.observe_collab_item(Some(&t), &item).unwrap().1,
                expected
            );
        }
        tracker.note_child_state("child", "running");
        let active = json!({
            "type":"collabAgentToolCall", "id":"w4", "tool":"wait",
            "agentsStates":{"child":{"status":"running"}}
        });
        assert_eq!(
            tracker.observe_collab_item(Some(&t), &active).unwrap().1,
            WaitDecision::Continue
        );
    }

    fn response(payload: Value) -> Value {
        json!({"type":"response_item","payload":payload})
    }

    #[test]
    fn code_mode_exec_wait_correlates_cell_and_exempts_terminate() {
        let mut tracker = NativeWaitTracker::new("root");
        let meta = json!({"turn_id":"turn-1"});
        tracker.observe_rollout(&response(json!({"type":"custom_tool_call","name":"exec","call_id":"exec-1","internal_chat_message_metadata_passthrough":meta})));
        tracker.observe_rollout(&response(json!({"type":"custom_tool_call_output","call_id":"exec-1","output":"Script running with cell ID 9\n"})));
        for (index, expected) in [
            WaitDecision::Continue,
            WaitDecision::Steer,
            WaitDecision::Interrupt,
        ]
        .into_iter()
        .enumerate()
        {
            let call = format!("wait-{index}");
            tracker.observe_rollout(&response(json!({"type":"function_call","name":"wait","call_id":call,"arguments":"{\"cell_id\":\"9\"}","internal_chat_message_metadata_passthrough":{"turn_id":"turn-1"}})));
            let decisions = tracker.observe_rollout(&response(json!({"type":"function_call_output","call_id":call,"output":"Script completed\nWall time 1s"})));
            assert_eq!(decisions[0].1, expected);
        }
        tracker.observe_rollout(&response(json!({"type":"function_call","name":"wait","call_id":"terminate","arguments":"{\"cell_id\":\"9\",\"terminate\":true}","internal_chat_message_metadata_passthrough":{"turn_id":"turn-1"}})));
        assert_eq!(tracker.observe_rollout(&response(json!({"type":"function_call_output","call_id":"terminate","output":"Script terminated"})))[0].1, WaitDecision::Continue);
    }

    #[test]
    fn cold_unknown_collab_wait_fails_open_until_positive_child_state() {
        let mut tracker = NativeWaitTracker::new("root");
        for index in 0..3 {
            let call = format!("c{index}");
            tracker.observe_rollout(&response(json!({"type":"function_call","name":"wait_agent","namespace":"collaboration","call_id":call,"arguments":"{\"timeout_ms\":1000}","internal_chat_message_metadata_passthrough":{"turn_id":"turn-1"}})));
            assert_eq!(tracker.observe_rollout(&response(json!({"type":"function_call_output","call_id":call,"output":"{\"message\":\"Wait completed.\",\"timed_out\":false}"})))[0].1, WaitDecision::Continue);
        }
    }

    fn task_started(turn_id: &str) -> Value {
        json!({"type":"event_msg","payload":{"type":"task_started","turn_id":turn_id}})
    }

    fn empty_wait_round(tracker: &mut NativeWaitTracker, call: &str) -> WaitDecision {
        // One round of the observed loop: an interleaved status-poll cell, the
        // wait, and its timeout. The cell is what used to reset the episode and
        // make the loop permanently uncorrectable.
        tracker.observe_rollout(&response(json!({"type":"custom_tool_call","name":"exec","call_id":format!("exec-{call}"),"input":"tools.mcp__unc__list_agents({})","internal_chat_message_metadata_passthrough":{"turn_id":"turn-1"}})));
        tracker.observe_rollout(&response(json!({"type":"custom_tool_call_output","call_id":format!("exec-{call}"),"output":"Script completed\n"})));
        tracker.observe_rollout(&response(json!({"type":"function_call","name":"wait_agent","namespace":"collaboration","call_id":call,"arguments":"{\"timeout_ms\":300000}","internal_chat_message_metadata_passthrough":{"turn_id":"turn-1"}})));
        tracker
            .observe_rollout(&response(json!({"type":"function_call_output","call_id":call,"output":"{\"message\":\"Wait timed out.\",\"timed_out\":true}"})))[0]
            .1
    }

    /// The incident shape: `wait_agent` looped against zero subagents, one
    /// status poll per round. Interleaved activity must not excuse it.
    #[test]
    fn empty_collab_wait_loop_steers_then_interrupts_despite_interleaved_activity() {
        let mut tracker = NativeWaitTracker::new("root");
        tracker.observe_rollout(&task_started("turn-1"));
        assert_eq!(empty_wait_round(&mut tracker, "w0"), WaitDecision::Continue);
        assert_eq!(empty_wait_round(&mut tracker, "w1"), WaitDecision::Steer);
        assert_eq!(
            empty_wait_round(&mut tracker, "w2"),
            WaitDecision::Interrupt
        );
    }

    /// Non-message app-server items are "progress" for every other resource but
    /// cannot conjure a child that was never spawned.
    #[test]
    fn empty_collab_wait_survives_non_message_items_and_resets_on_a_real_child() {
        let mut tracker = NativeWaitTracker::new("root");
        tracker.observe_rollout(&task_started("turn-1"));
        assert_eq!(empty_wait_round(&mut tracker, "w0"), WaitDecision::Continue);
        tracker.observe_collab_item(None, &json!({"type":"commandExecution","id":"i1"}));
        assert_eq!(empty_wait_round(&mut tracker, "w1"), WaitDecision::Steer);
        // A child finally exists: hard reset, and the next wait is a different
        // resource entirely.
        tracker.note_child_state("child", "running");
        assert_eq!(empty_wait_round(&mut tracker, "w2"), WaitDecision::Continue);
    }

    /// Without an observed `task_started` (cold resume / reconnect at EOF) an
    /// empty child map is unverified, so the wait keeps failing open.
    #[test]
    fn empty_collab_wait_fails_open_without_an_observed_turn_start() {
        let mut tracker = NativeWaitTracker::new("root");
        for index in 0..3 {
            assert_eq!(
                empty_wait_round(&mut tracker, &format!("w{index}")),
                WaitDecision::Continue
            );
        }
        // A `task_started` for a DIFFERENT turn does not vouch for this one.
        tracker.observe_rollout(&task_started("turn-9"));
        assert_eq!(empty_wait_round(&mut tracker, "w3"), WaitDecision::Continue);
    }

    /// A wait that returned real information is not a wait on nothing.
    #[test]
    fn observed_turn_empty_wait_that_completes_fails_open() {
        let mut tracker = NativeWaitTracker::new("root");
        tracker.observe_rollout(&task_started("turn-1"));
        for index in 0..3 {
            let call = format!("c{index}");
            tracker.observe_rollout(&response(json!({"type":"function_call","name":"wait_agent","namespace":"collaboration","call_id":call,"arguments":"{\"timeout_ms\":1000}","internal_chat_message_metadata_passthrough":{"turn_id":"turn-1"}})));
            assert_eq!(tracker.observe_rollout(&response(json!({"type":"function_call_output","call_id":call,"output":"{\"message\":\"Wait completed.\",\"timed_out\":false}"})))[0].1, WaitDecision::Continue);
        }
    }

    /// Lifecycle resets stay hard; only "other activity" resets spare the
    /// wait-on-nothing episode.
    #[test]
    fn lifecycle_resets_clear_the_empty_wait_episode() {
        for hard in [true, false] {
            let mut tracker = NativeWaitTracker::new("root");
            tracker.observe_rollout(&task_started("turn-1"));
            assert_eq!(empty_wait_round(&mut tracker, "w0"), WaitDecision::Continue);
            if hard {
                tracker.reset_all();
            } else {
                tracker.observer.reset_progress(&turn("turn-1"));
            }
            assert_eq!(tracker.observer.episode_count(), usize::from(!hard));
            let expected = if hard {
                WaitDecision::Continue
            } else {
                WaitDecision::Steer
            };
            assert_eq!(empty_wait_round(&mut tracker, "w1"), expected);
        }
    }

    fn compacted_line(ordinal: u32) -> String {
        format!(
            "{{\"timestamp\":\"2026-09-03T17:15:14.287Z\",\"ordinal\":{ordinal},\"type\":\"compacted\",\"payload\":{{\"message\":\"\"}}}}\n"
        )
    }

    #[test]
    fn cold_resume_counts_existing_compactions_and_adds_live_ones() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("rollout.jsonl");
        let mut existing = String::new();
        existing.push_str("{\"type\":\"turn.started\"}\n");
        existing.push_str(&compacted_line(1));
        existing.push_str(&compacted_line(2));
        std::fs::write(&path, existing.as_bytes()).unwrap();

        let mut tailer = CodexRolloutTailer::open(&path, true).unwrap();
        assert_eq!(tailer.compactions(), 2);
        assert!(tailer.poll().unwrap().is_empty());

        let mut file = std::fs::OpenOptions::new()
            .append(true)
            .open(&path)
            .unwrap();
        file.write_all(compacted_line(3).as_bytes()).unwrap();
        file.flush().unwrap();
        assert_eq!(tailer.poll().unwrap().len(), 1);
        assert_eq!(tailer.compactions(), 3);
    }

    /// A line appended while the tailer is opening belongs to the tail, not to
    /// the pre-scan: counted there AND read here it would be two compactions.
    #[test]
    fn a_line_appended_across_initialization_counts_once() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("rollout.jsonl");
        // A trailing partial line is what an in-progress append looks like.
        let mut existing = compacted_line(1);
        existing.push_str("{\"ordinal\":2,\"type\":\"compa");
        std::fs::write(&path, existing.as_bytes()).unwrap();

        let mut tailer = CodexRolloutTailer::open(&path, true).unwrap();
        assert_eq!(tailer.compactions(), 1);

        let mut file = std::fs::OpenOptions::new()
            .append(true)
            .open(&path)
            .unwrap();
        file.write_all(b"cted\",\"payload\":{}}\n").unwrap();
        file.flush().unwrap();
        assert_eq!(tailer.poll().unwrap().len(), 1);
        assert_eq!(tailer.compactions(), 2);
    }

    #[test]
    fn truncation_resets_the_compaction_count() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("rollout.jsonl");
        std::fs::write(&path, compacted_line(1).as_bytes()).unwrap();
        let mut tailer = CodexRolloutTailer::open(&path, true).unwrap();
        assert_eq!(tailer.compactions(), 1);
        std::fs::write(&path, b"{\"type\":\"turn.started\"}\n").unwrap();
        assert_eq!(tailer.poll().unwrap().len(), 1);
        assert_eq!(tailer.compactions(), 0);
    }

    #[test]
    fn tailer_is_partial_line_safe_and_cold_resume_starts_at_eof() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("rollout.jsonl");
        std::fs::write(&path, b"{\"old\":true}\n").unwrap();
        let mut tailer = CodexRolloutTailer::open(&path, true).unwrap();
        assert!(tailer.poll().unwrap().is_empty());
        let mut file = std::fs::OpenOptions::new()
            .append(true)
            .open(&path)
            .unwrap();
        write!(file, "{{\"new\":").unwrap();
        file.flush().unwrap();
        assert!(tailer.poll().unwrap().is_empty());
        writeln!(file, "true}}").unwrap();
        file.flush().unwrap();
        assert!(
            matches!(&tailer.poll().unwrap()[..], [TailerItem::Json(value)] if value["new"] == true)
        );
    }
}
