//! Fail-open correction of Claude-native wait loops.
//!
//! Claude's asynchronous work (`Bash` with `run_in_background`, `Monitor`, an
//! `Agent` subagent) already pushes a `<task-notification>` into the session
//! when it finishes, so an agent never has to watch it. Watching it anyway,
//! re-reading the task output, re-listing the roster, or filling time with a
//! no-op shell command, keeps the turn alive, and anything the control plane
//! wants to deliver queues behind that turn. None of it is an MCP call, so the
//! control-plane polling guardrail cannot see it; this is the Claude half of
//! what `codex_rollout.rs` does for `wait_agent`.
//!
//! Resources are learned from evidence, never guessed: only a background,
//! monitor, or subagent tool result that names a task id (and usually its
//! output path) creates one. Three resources, one ladder each per turn, so
//! interleaving two of them cannot make each reset the other:
//!
//!   * `Task` — one background task or subagent, polled by reading its output,
//!     by `BashOutput`/`TaskOutput`/`TaskStop`, or by arming a watcher on it.
//!   * `Fleet` — the subagent roster as a whole, polled by `ListAgents`. Its
//!     fingerprint drops the relative ages the roster prints, which tick on
//!     their own; only membership and status are new information.
//!   * `Repeat` — a call whose tool, input, and result are byte-identical to
//!     the previous non-poll call. `sleep` is commonly denied by the command
//!     policy, and the substitute is a no-op that spins as fast as the model
//!     can emit it (one run logged 413 `echo waiting` calls interleaved with 71
//!     `ListAgents` calls in 19 minutes, waiting on one fork). An unchanged
//!     repeat produced no new information by definition, so it neither counts
//!     as progress nor excuses a wait episode, and a run of them ladders on its
//!     own while any tracked task is still unfinished.
//!
//! Two strengths of correction, matching how much the tracker can prove:
//!
//! * The task has already announced its completion in this session. Further
//!   polls are provably redundant (the answer was pushed), so the episode is
//!   `sticky` and unrelated work in the same turn does not excuse it.
//! * The task is still running. An unchanged repeat still ladders, but any
//!   productive tool call resets it: output may legitimately arrive at any
//!   moment, and a turn doing real work around a cheap poll is not a loop.

use std::collections::HashMap;

use serde_json::Value;

use super::wait_observer::{ResourceState, WaitDecision, WaitObservation, WaitObserver};

/// What a poll is waiting on.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WaitResource {
    /// One background task, monitor, or subagent, by harness id.
    Task(String),
    /// The subagent roster as a whole (`ListAgents`).
    Fleet,
    /// An unchanged repeat of a non-poll call. Which call it is lives in the
    /// observation's fingerprint, so the resource itself carries no payload.
    Repeat,
}

/// Episode key component: each resource kind ladders independently within a
/// turn. A loop that alternates a roster poll with a no-op shell command would
/// otherwise reset both ladders on every round and never reach a threshold.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
enum ResourceKind {
    Task,
    Fleet,
    Repeat,
}

impl WaitResource {
    fn kind(&self) -> ResourceKind {
        match self {
            WaitResource::Task(_) => ResourceKind::Task,
            WaitResource::Fleet => ResourceKind::Fleet,
            WaitResource::Repeat => ResourceKind::Repeat,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TaskKind {
    /// `Bash{run_in_background}` or `Monitor`.
    Background,
    /// An `Agent` subagent, which is also what `ListAgents` reports on.
    Subagent,
}

#[derive(Debug)]
struct TrackedTask {
    kind: TaskKind,
    output_path: Option<String>,
    /// A `<task-notification>` for this task has been delivered in-session.
    finished: bool,
}

#[derive(Debug, Default)]
pub struct ClaudeWaitTracker {
    observer: WaitObserver<(u64, ResourceKind), WaitResource>,
    /// Monotonic turn counter. Claude's JSONL has no turn ids, and corrections
    /// must never cross a turn boundary.
    turn: u64,
    tasks: HashMap<String, TrackedTask>,
    /// In-flight `tool_use` id → the resource that call polls.
    pending_polls: HashMap<String, WaitResource>,
    /// `tool_use` ids of calls that may establish a resource from their result.
    pending_spawns: Vec<String>,
    /// In-flight `tool_use` id → tool name and input, for calls that are
    /// neither polls nor spawns. Whether such a call made progress is only
    /// knowable once its result lands, so the judgement waits for it.
    pending_calls: HashMap<String, String>,
    /// Fingerprint of the last resolved non-poll call in this turn.
    last_call: Option<String>,
}

impl ClaudeWaitTracker {
    /// A main-session `tool_use`. Classifies the call as establishing a
    /// resource, polling one, or ordinary work whose progress is judged from
    /// its result.
    pub fn observe_tool_use(&mut self, tool_use_id: &str, name: &str, input: &Value) {
        // One call can be both: arming a watcher ON a tracked task polls that
        // task and creates a second one.
        let spawns = may_spawn_background_work(name, input);
        if spawns {
            self.pending_spawns.push(tool_use_id.to_string());
        }
        if let Some(resource) = self.poll_target(name, input) {
            self.pending_polls.insert(tool_use_id.to_string(), resource);
            return;
        }
        // An arming call is the start of a wait, not work, so it never excuses
        // an episode either.
        if !spawns {
            self.pending_calls
                .insert(tool_use_id.to_string(), call_signature(name, input));
        }
    }

    /// The matching `tool_result`. Returns a correction when this call closed an
    /// unchanged repeat of a wait.
    pub fn observe_tool_result(&mut self, tool_use_id: &str, text: &str) -> Option<WaitDecision> {
        if let Some(index) = self.pending_spawns.iter().position(|id| id == tool_use_id) {
            self.pending_spawns.remove(index);
            self.register_task(text);
        }
        if let Some(resource) = self.pending_polls.remove(tool_use_id) {
            return self.observe_poll(resource, text);
        }
        let signature = self.pending_calls.remove(tool_use_id)?;
        self.observe_call(signature, text)
    }

    /// A poll of a known resource closed.
    fn observe_poll(&mut self, resource: WaitResource, text: &str) -> Option<WaitDecision> {
        let sticky = match &resource {
            WaitResource::Task(task_id) => {
                self.tasks.get(task_id).is_some_and(|task| task.finished)
            }
            _ => false,
        };
        let fingerprint = match &resource {
            WaitResource::Fleet => normalize_roster(text),
            _ => normalize(text),
        };
        let decision = self.observer.observe(&WaitObservation {
            issuing_turn: (self.turn, resource.kind()),
            resource,
            state: ResourceState::Terminal,
            fingerprint,
            post_resume: true,
            terminate: false,
            sticky,
        });
        (decision != WaitDecision::Continue).then_some(decision)
    }

    /// An ordinary (non-poll, non-arming) call closed. Identical tool, input,
    /// and result as the previous one means the turn learned nothing between
    /// them: that is not progress, and repeating it is its own wait loop.
    fn observe_call(&mut self, signature: String, text: &str) -> Option<WaitDecision> {
        let fingerprint = format!("{signature}\u{1}{}", normalize(text));
        let repeat = self.last_call.as_deref() == Some(fingerprint.as_str());
        self.last_call = Some(fingerprint.clone());
        if !repeat {
            self.observer.reset_progress_all();
        }
        // Without outstanding asynchronous work there is nothing to be waiting
        // FOR, and "end your turn" is not the right correction for whatever
        // else a repeat might be.
        if !self.tasks.values().any(|task| !task.finished) {
            return None;
        }
        let decision = self.observer.observe(&WaitObservation {
            issuing_turn: (self.turn, ResourceKind::Repeat),
            resource: WaitResource::Repeat,
            state: ResourceState::Terminal,
            fingerprint,
            post_resume: true,
            terminate: false,
            sticky: false,
        });
        (decision != WaitDecision::Continue).then_some(decision)
    }

    /// Any main-session user text, plus the harness's own queue records for
    /// pushed results (see `claude_jsonl.rs`). A `<task-notification>` block is
    /// the proof that a task's result was pushed rather than needing to be
    /// fetched.
    pub fn observe_user_text(&mut self, text: &str) {
        for task_id in extract_between_all(text, "<task-id>", "</task-id>") {
            if !text.contains("<status>completed</status>")
                && !text.contains("<status>failed</status>")
                && !text.contains("<status>killed</status>")
            {
                continue;
            }
            // A notification can name a task this tracker never saw armed (its
            // arming call predates a cold resume). Recording it still makes a
            // later `BashOutput`/`TaskOutput` poll of that id provably
            // redundant.
            self.tasks
                .entry(task_id)
                .or_insert(TrackedTask {
                    kind: TaskKind::Background,
                    output_path: None,
                    finished: false,
                })
                .finished = true;
        }
    }

    /// The turn ended (or was interrupted, or superseded): every episode dies
    /// with it, and later polls belong to a new turn.
    pub fn end_turn(&mut self) {
        self.observer.reset_all();
        self.pending_polls.clear();
        self.pending_spawns.clear();
        self.pending_calls.clear();
        self.last_call = None;
        self.turn = self.turn.wrapping_add(1);
    }

    /// Learn a task id (and output path) from an arming call's result.
    fn register_task(&mut self, text: &str) {
        let Some((task_id, kind)) = launched_task(text) else {
            return;
        };
        let path = extract_between(text, "Output is being written to: ", "\n")
            .map(|value| value.trim_end_matches('.').to_string());
        let entry = self.tasks.entry(task_id).or_insert(TrackedTask {
            kind,
            output_path: None,
            finished: false,
        });
        if entry.output_path.is_none() {
            entry.output_path = path;
        }
    }

    /// The resource this call polls, if any.
    fn poll_target(&self, name: &str, input: &Value) -> Option<WaitResource> {
        let by_id = |key: &str| {
            input
                .get(key)
                .and_then(Value::as_str)
                .filter(|id| self.tasks.contains_key(*id))
                .map(|id| WaitResource::Task(id.to_string()))
        };
        match name {
            "BashOutput" => by_id("bash_id").or_else(|| by_id("shell_id")),
            "TaskOutput" | "TaskStop" => by_id("task_id"),
            // The roster is only a wait surface once this session has actually
            // delegated to a subagent; otherwise it reports on nothing this
            // tracker knows about and stays unknown.
            "ListAgents" => self
                .tasks
                .values()
                .any(|task| task.kind == TaskKind::Subagent)
                .then_some(WaitResource::Fleet),
            // Reading, tailing or watching a tracked task's output file: the
            // shape of the call does not matter, the target does.
            "Read" => self.resource_for_text(input.get("file_path").and_then(Value::as_str)?),
            "Bash" | "Monitor" => {
                self.resource_for_text(input.get("command").and_then(Value::as_str)?)
            }
            _ => None,
        }
    }

    fn resource_for_text(&self, text: &str) -> Option<WaitResource> {
        self.tasks.iter().find_map(|(task_id, task)| {
            let path = task.output_path.as_deref()?;
            text.contains(path)
                .then(|| WaitResource::Task(task_id.clone()))
        })
    }
}

/// Calls that can start asynchronous work whose result is pushed later.
fn may_spawn_background_work(name: &str, input: &Value) -> bool {
    match name {
        "Monitor" | "Agent" => true,
        "Bash" => input.get("run_in_background").and_then(Value::as_bool) == Some(true),
        _ => false,
    }
}

/// Harness wording for the id, across the forms that announce one:
/// `Command running in background with ID: x`, `moved to the background (ID: x)`,
/// `Monitor started (task x, timeout ...)`, and the `Agent` launch receipt.
fn launched_task(text: &str) -> Option<(String, TaskKind)> {
    if text.contains("Async agent launched successfully") {
        let id = text
            .split("agentId: ")
            .nth(1)?
            .split_whitespace()
            .next()
            .filter(|id| !id.is_empty())?;
        return Some((id.to_string(), TaskKind::Subagent));
    }
    for (open, close) in [
        ("background with ID: ", "."),
        ("background (ID: ", ")"),
        ("Monitor started (task ", ","),
    ] {
        if let Some(id) = extract_between(text, open, close) {
            let id = id.trim();
            if !id.is_empty() {
                return Some((id.to_string(), TaskKind::Background));
            }
        }
    }
    None
}

fn extract_between(text: &str, open: &str, close: &str) -> Option<String> {
    let rest = text.split(open).nth(1)?;
    Some(rest.split(close).next().unwrap_or(rest).trim().to_string())
}

fn extract_between_all(text: &str, open: &str, close: &str) -> Vec<String> {
    text.split(open)
        .skip(1)
        .filter_map(|rest| rest.split(close).next())
        .map(str::to_string)
        .collect()
}

/// Tool and input, the half of a call's identity known before its result.
fn call_signature(name: &str, input: &Value) -> String {
    format!("{name}\u{1}{}", normalize(&input.to_string()))
}

fn normalize(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// `ListAgents` prints one `·`-separated row per subagent and peer session,
/// ending in a relative age (`started 14m ago`) that advances on its own. Only
/// membership and status say anything about progress, so the age is dropped. A
/// format change simply leaves the age in the fingerprint, and the roster
/// ladder then fails open.
fn normalize_roster(text: &str) -> String {
    let rows = text
        .lines()
        .map(|line| {
            line.split('·')
                .map(str::trim)
                .filter(|segment| !(segment.starts_with("started ") && segment.ends_with(" ago")))
                .collect::<Vec<_>>()
                .join(" · ")
        })
        .collect::<Vec<_>>()
        .join("\n");
    normalize(&rows)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const OUTPUT: &str = "/tmp/claude-1000/session/tasks/bg1.output";

    fn spawn_background(tracker: &mut ClaudeWaitTracker) {
        tracker.observe_tool_use(
            "t-spawn",
            "Bash",
            &json!({"command":"pnpm lint","run_in_background":true}),
        );
        assert_eq!(
            tracker.observe_tool_result(
                "t-spawn",
                &format!("Command running in background with ID: bg1. Output is being written to: {OUTPUT}\n"),
            ),
            None,
            "arming background work is never itself a violation"
        );
    }

    fn spawn_subagent(tracker: &mut ClaudeWaitTracker, call: &str, agent_id: &str) {
        tracker.observe_tool_use(
            call,
            "Agent",
            &json!({"subagent_type":"fork","description":"review","prompt":"…"}),
        );
        assert_eq!(
            tracker.observe_tool_result(
                call,
                &format!(
                    "Async agent launched successfully. (This tool result is internal metadata.)\nagentId: {agent_id} (internal ID - do not quote)"
                ),
            ),
            None,
            "launching a subagent is not a poll"
        );
    }

    fn poll(tracker: &mut ClaudeWaitTracker, call: &str, output: &str) -> Option<WaitDecision> {
        tracker.observe_tool_use(
            call,
            "Bash",
            &json!({"command": format!("tail -c 600 {OUTPUT}")}),
        );
        tracker.observe_tool_result(call, output)
    }

    fn spin(tracker: &mut ClaudeWaitTracker, call: &str) -> Option<WaitDecision> {
        tracker.observe_tool_use(call, "Bash", &json!({"command":"echo waiting"}));
        tracker.observe_tool_result(call, "waiting")
    }

    fn list_agents(
        tracker: &mut ClaudeWaitTracker,
        call: &str,
        roster: &str,
    ) -> Option<WaitDecision> {
        tracker.observe_tool_use(call, "ListAgents", &json!({}));
        tracker.observe_tool_result(call, roster)
    }

    fn work(tracker: &mut ClaudeWaitTracker, call: &str, file: &str, result: &str) {
        tracker.observe_tool_use(call, "Read", &json!({ "file_path": file }));
        tracker.observe_tool_result(call, result);
    }

    fn notify_finished(tracker: &mut ClaudeWaitTracker) {
        tracker.observe_user_text(
            "<task-notification>\n<task-id>bg1</task-id>\n<status>completed</status>\n</task-notification>",
        );
    }

    fn roster(status: &str, age: &str) -> String {
        format!("Subagents (1):\n  ab6d124e907903bd8  ·  fork  ·  {status}  ·  started {age} ago\n\nPeer sessions (1):\n  1264-c5 [3eb494]  ·  interactive  ·  idle  ·  started 1d ago")
    }

    /// The incident shape: `sleep` is denied by the command policy, so the turn
    /// fills time with a no-op that returns the same bytes forever while a fork
    /// it launched is still running.
    #[test]
    fn no_op_spin_while_a_subagent_runs_steers_then_interrupts() {
        let mut tracker = ClaudeWaitTracker::default();
        spawn_subagent(&mut tracker, "a1", "ab6d124e907903bd8");
        assert_eq!(spin(&mut tracker, "s1"), None);
        assert_eq!(spin(&mut tracker, "s2"), Some(WaitDecision::Steer));
        assert_eq!(spin(&mut tracker, "s3"), Some(WaitDecision::Interrupt));
    }

    /// Real work between the repeats is progress and starts a fresh baseline.
    #[test]
    fn work_between_repeats_resets_the_spin_ladder() {
        let mut tracker = ClaudeWaitTracker::default();
        spawn_subagent(&mut tracker, "a1", "ab6d124e907903bd8");
        assert_eq!(spin(&mut tracker, "s1"), None);
        assert_eq!(spin(&mut tracker, "s2"), Some(WaitDecision::Steer));
        work(&mut tracker, "w1", "/repo/src/main.rs", "fn main() {}");
        assert_eq!(spin(&mut tracker, "s3"), None);
        assert_eq!(spin(&mut tracker, "s4"), Some(WaitDecision::Steer));
    }

    /// Nothing asynchronous is outstanding, so a repeat is somebody's odd
    /// working habit and not a wait loop.
    #[test]
    fn repeats_without_outstanding_async_work_fail_open() {
        let mut tracker = ClaudeWaitTracker::default();
        for call in ["s1", "s2", "s3", "s4"] {
            assert_eq!(spin(&mut tracker, call), None);
        }
        spawn_background(&mut tracker);
        notify_finished(&mut tracker);
        for call in ["s5", "s6", "s7"] {
            assert_eq!(
                spin(&mut tracker, call),
                None,
                "the only tracked task already announced its completion"
            );
        }
    }

    /// The roster is a wait surface of its own, and its relative ages are not
    /// progress.
    #[test]
    fn unchanged_roster_ladders_despite_ticking_ages() {
        let mut tracker = ClaudeWaitTracker::default();
        spawn_subagent(&mut tracker, "a1", "ab6d124e907903bd8");
        assert_eq!(
            list_agents(&mut tracker, "l1", &roster("running", "14m")),
            None
        );
        assert_eq!(
            list_agents(&mut tracker, "l2", &roster("running", "15m")),
            Some(WaitDecision::Steer)
        );
        assert_eq!(
            list_agents(&mut tracker, "l3", &roster("running", "16m")),
            Some(WaitDecision::Interrupt)
        );
    }

    /// A subagent finishing changes the roster: that is new information.
    #[test]
    fn roster_status_change_resets_the_fleet_ladder() {
        let mut tracker = ClaudeWaitTracker::default();
        spawn_subagent(&mut tracker, "a1", "ab6d124e907903bd8");
        assert_eq!(
            list_agents(&mut tracker, "l1", &roster("running", "14m")),
            None
        );
        assert_eq!(
            list_agents(&mut tracker, "l2", &roster("running", "14m")),
            Some(WaitDecision::Steer)
        );
        assert_eq!(
            list_agents(&mut tracker, "l3", &roster("completed", "15m")),
            None
        );
    }

    /// The two ladders are independent: alternating them must not reset either,
    /// which is what the incident did 71 times.
    #[test]
    fn alternating_roster_polls_and_no_op_spins_correct_both() {
        let mut tracker = ClaudeWaitTracker::default();
        spawn_subagent(&mut tracker, "a1", "ab6d124e907903bd8");
        assert_eq!(spin(&mut tracker, "s1"), None);
        assert_eq!(
            list_agents(&mut tracker, "l1", &roster("running", "14m")),
            None
        );
        assert_eq!(spin(&mut tracker, "s2"), Some(WaitDecision::Steer));
        assert_eq!(
            list_agents(&mut tracker, "l2", &roster("running", "15m")),
            Some(WaitDecision::Steer)
        );
        assert_eq!(spin(&mut tracker, "s3"), Some(WaitDecision::Interrupt));
        assert_eq!(
            list_agents(&mut tracker, "l3", &roster("running", "15m")),
            Some(WaitDecision::Interrupt)
        );
    }

    /// A session that never delegated has no roster resource to reason about,
    /// so the ages it prints are ordinary output and every call reads as new
    /// information.
    #[test]
    fn list_agents_without_a_tracked_subagent_is_not_a_fleet_poll() {
        let mut tracker = ClaudeWaitTracker::default();
        spawn_background(&mut tracker);
        for (call, age) in [("l1", "14m"), ("l2", "15m"), ("l3", "16m")] {
            assert_eq!(
                list_agents(&mut tracker, call, &roster("running", age)),
                None
            );
        }
    }

    /// The incident shape: the completion notification already arrived, so the
    /// polls are provably redundant and interleaved work does not excuse them.
    #[test]
    fn polling_an_already_notified_task_steers_then_interrupts_despite_other_work() {
        let mut tracker = ClaudeWaitTracker::default();
        spawn_background(&mut tracker);
        notify_finished(&mut tracker);
        assert_eq!(poll(&mut tracker, "p0", "$ tsc --noEmit"), None);
        tracker.observe_tool_use("w1", "Bash", &json!({"command":"git diff --cached"}));
        tracker.observe_tool_result("w1", "diff --git ...");
        assert_eq!(
            poll(&mut tracker, "p1", "$ tsc --noEmit"),
            Some(WaitDecision::Steer)
        );
        tracker.observe_tool_use("w2", "Read", &json!({"file_path":"/repo/src/main.rs"}));
        tracker.observe_tool_result("w2", "fn main() {}");
        assert_eq!(
            poll(&mut tracker, "p2", "$ tsc --noEmit"),
            Some(WaitDecision::Interrupt)
        );
    }

    /// A live task may produce output at any moment: unchanged repeats still
    /// ladder, but real work in between is not a loop.
    #[test]
    fn live_task_polls_ladder_but_productive_work_resets() {
        let mut tracker = ClaudeWaitTracker::default();
        spawn_background(&mut tracker);
        assert_eq!(poll(&mut tracker, "p0", "still running"), None);
        assert_eq!(
            poll(&mut tracker, "p1", "still running"),
            Some(WaitDecision::Steer)
        );
        tracker.observe_tool_use("w1", "Edit", &json!({"file_path":"/repo/a.rs"}));
        tracker.observe_tool_result("w1", "ok");
        assert_eq!(
            poll(&mut tracker, "p2", "still running"),
            None,
            "productive work excuses a live-task episode"
        );
    }

    /// Growing output is progress, not a repeat.
    #[test]
    fn changed_output_resets_the_episode() {
        let mut tracker = ClaudeWaitTracker::default();
        spawn_background(&mut tracker);
        notify_finished(&mut tracker);
        assert_eq!(poll(&mut tracker, "p0", "line one"), None);
        assert_eq!(
            poll(&mut tracker, "p1", "line one"),
            Some(WaitDecision::Steer)
        );
        assert_eq!(poll(&mut tracker, "p2", "line one\nline two"), None);
        assert_eq!(
            poll(&mut tracker, "p3", "line one\nline two"),
            Some(WaitDecision::Steer),
            "the new content starts a new baseline"
        );
    }

    /// Arming a watcher on a task whose result was already pushed is itself a
    /// poll of that task.
    #[test]
    fn monitor_on_a_tracked_task_counts_as_a_poll_and_registers_its_own_id() {
        let mut tracker = ClaudeWaitTracker::default();
        spawn_background(&mut tracker);
        notify_finished(&mut tracker);
        let watch = json!({"command": format!("tail -f {OUTPUT} | grep error")});
        for (call, expected) in [
            ("m0", None),
            ("m1", Some(WaitDecision::Steer)),
            ("m2", Some(WaitDecision::Interrupt)),
        ] {
            tracker.observe_tool_use(call, "Monitor", &watch);
            assert_eq!(
                tracker.observe_tool_result(call, "Monitor started (task mon9, timeout 300000ms)"),
                expected
            );
        }
        assert!(
            tracker.tasks.contains_key("mon9"),
            "a monitor also becomes a trackable task"
        );
    }

    /// Nothing is corrigible without evidence, and nothing crosses a turn.
    #[test]
    fn unknown_targets_fail_open_and_turn_end_clears_episodes() {
        let mut tracker = ClaudeWaitTracker::default();
        for call in ["u0", "u1", "u2"] {
            tracker.observe_tool_use(call, "Read", &json!({"file_path":"/tmp/some/other.log"}));
            assert_eq!(tracker.observe_tool_result(call, "same bytes"), None);
        }
        spawn_background(&mut tracker);
        notify_finished(&mut tracker);
        assert_eq!(poll(&mut tracker, "p0", "idle"), None);
        tracker.end_turn();
        assert_eq!(
            poll(&mut tracker, "p1", "idle"),
            None,
            "a new turn starts from a fresh baseline"
        );
        assert_eq!(poll(&mut tracker, "p2", "idle"), Some(WaitDecision::Steer));
    }

    /// A spin run dies with its turn too.
    #[test]
    fn turn_end_clears_the_spin_ladder() {
        let mut tracker = ClaudeWaitTracker::default();
        spawn_subagent(&mut tracker, "a1", "ab6d124e907903bd8");
        assert_eq!(spin(&mut tracker, "s1"), None);
        assert_eq!(spin(&mut tracker, "s2"), Some(WaitDecision::Steer));
        tracker.end_turn();
        assert_eq!(spin(&mut tracker, "s3"), None);
        assert_eq!(spin(&mut tracker, "s4"), Some(WaitDecision::Steer));
    }
}
