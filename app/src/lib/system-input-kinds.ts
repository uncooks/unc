import type { SystemInputKind } from "@/server/db/json-types";

/**
 * What a `SystemInput` kind IS, independent of how any surface chooses to
 * render it.
 *
 * - `comms` — one participant addressing another. The transcript renders these
 *   as a directed message (sender → recipient) when the payload carries the
 *   structured sender fields.
 * - `lifecycle` — something happened to an agent or the task. A quiet metadata
 *   row; nobody said it.
 * - `noise` — machine-facing prodding the agent needs and a reader does not.
 *
 * Exhaustive by construction: `satisfies Record<SystemInputKind, …>` means a
 * new kind fails to compile until it is classified here, rather than silently
 * inheriting whichever bucket happens to be the default.
 */
export const SYSTEM_INPUT_CLASS = {
  // Comms
  task_notice: "comms",
  assignment: "comms",
  question: "comms",
  blocker: "comms",
  question_answered: "comms",
  assignment_finished: "comms",
  blocker_resolved: "comms",
  blocker_cascade_ready: "comms",
  // A message or event from an external integration, rendered in its own transcript rows.
  integration_delivery: "comms",
  // A question or answer exchanged with the coordinator of a parent or child
  // task, recorded on this task's transcript only.
  cross_task_question: "comms",
  cross_task_answer: "comms",

  // Lifecycle
  worker_errored: "lifecycle",
  worker_exited: "lifecycle",
  worker_spawn_failed: "lifecycle",
  goal_child_notice: "lifecycle",
  child_status_notice: "lifecycle",

  result_invalidated_notice: "lifecycle",
  chat_mention_notice: "lifecycle",
  colleague_joined_notice: "lifecycle",
  todo_cancelled_notice: "lifecycle",
  goal_replacement_notice: "lifecycle",
  goal_relation_notice: "lifecycle",
  goal_feedback_notice: "lifecycle",
  review_notice: "lifecycle",
  document_repair_notice: "lifecycle",
  replanning_notice: "lifecycle",
  user_chat: "lifecycle",
  handoff_return_notice: "lifecycle",
  memory_repair_notice: "lifecycle",
  document_attachment_notice: "lifecycle",
  document_comments: "lifecycle",
  plan_comments: "lifecycle",
  wireframe_comments: "lifecycle",
  code_comments: "lifecycle",
  git_sync_request: "lifecycle",
  finding_notice: "lifecycle",
  validation_notice: "lifecycle",
  git_push_request: "lifecycle",
  fork_failure_notice: "lifecycle",
  merge_conflict_notice: "lifecycle",
  channel_routing_notice: "lifecycle",
  channel_attached_notice: "lifecycle",

  // Noise
  // Pure scaffolding: an instruction to read the current task ref. The reader
  // is looking at the task; this row tells them nothing the header does not.
  task_assignment: "noise",
  memory_review: "noise",
  resume_continue_nudge: "noise",
  incomplete_todos_nudge: "noise",
  pre_plan_changes_nudge: "noise",
  unsubmitted_result_nudge: "noise",
  ci_failure_unfixed_nudge: "noise",
  worker_work_unintegrated_nudge: "noise",
  workers_idle_unstopped_nudge: "noise",
  result_accept_workers_unstopped_nudge: "noise",
  result_accept_work_unintegrated_nudge: "noise",
  result_accept_goal_children_nudge: "noise",
  long_idle_workers_nudge: "noise",
  stale_blocker_nudge: "noise",
  run_dev_server_nudge: "noise",
  finish_task_nudge: "noise",
  goal_idle_nudge: "noise",
  goal_pending_decision_nudge: "noise",
  plan_validation_findings_nudge: "noise",
  result_validation_findings_nudge: "noise",
  // The line a coordinator receives when a person approves or rejects its plan.
  // Scaffolding on both sides: "Plan approved by user." says nothing the decision
  // row does not, and a rejection's prose is now rendered as the person's own
  // turn (`UserActRow`), rather than a second copy of the feedback.
  plan_verdict: "noise",
  // The validator's prompt for one pass. The reader's row for the pass is
  // `ValidationStarted`; this prompt is written for the validator. Its
  // pending-input and todo rows keep kind `question`.
  validation_assignment: "noise",
  // A settled validation round, delivered to the coordinator or goalie as text.
  // The reader gets the same report first-class on the `ValidationCompleted`
  // row; verbose still shows the text under its own label.
  validation_settlement: "noise",
} as const satisfies Record<SystemInputKind, "comms" | "lifecycle" | "noise">;

export type CommsSystemInputKind = {
  [K in keyof typeof SYSTEM_INPUT_CLASS]: (typeof SYSTEM_INPUT_CLASS)[K] extends "comms"
    ? K
    : never;
}[keyof typeof SYSTEM_INPUT_CLASS];

export function isCommsSystemInputKind(kind: SystemInputKind): kind is CommsSystemInputKind {
  return SYSTEM_INPUT_CLASS[kind] === "comms";
}

/**
 * Records of a question or answer exchanged with another task. Journal
 * transports send them only to clients that negotiated `crossTaskKinds`.
 */
export const CROSS_TASK_SYSTEM_INPUT_KINDS: ReadonlySet<string> = new Set<SystemInputKind>([
  "cross_task_question",
  "cross_task_answer",
]);

/**
 * The directed header as a sentence rather than a noun and an arrow.
 *
 * Both forms are past tense and read from the SENDER's side, because the row
 * sits under the sender's avatar. `withPeer` is a verb phrase the recipient's
 * name completes — "asked · TS". `bare` is the same act with the recipient
 * dropped, used when the recipient IS the agent the transcript is filtered to:
 * under a coordinator filter, "replied to Coordinator" on every inbound row
 * would repeat information the surrounding view already provides.
 */
export const COMMS_KIND_PHRASES = {
  task_notice: { withPeer: "updated", bare: "reported a task update" },
  assignment: { withPeer: "assigned", bare: "assigned work" },
  question: { withPeer: "asked", bare: "asked a question" },
  question_answered: { withPeer: "replied to", bare: "replied" },
  blocker: { withPeer: "raised a blocker with", bare: "raised a blocker" },
  blocker_resolved: { withPeer: "unblocked", bare: "resolved the blocker" },
  blocker_cascade_ready: { withPeer: "cleared the way for", bare: "cleared the way" },
  assignment_finished: { withPeer: "finished work for", bare: "finished the assignment" },
  integration_delivery: { withPeer: "messaged", bare: "sent a message" },
  cross_task_question: { withPeer: "asked", bare: "asked a question" },
  cross_task_answer: { withPeer: "replied to", bare: "replied" },
} as const satisfies Record<CommsSystemInputKind, { withPeer: string; bare: string }>;

/**
 * Whether a comms message ASKS for something or REPORTS something.
 *
 * The two are written for different people. A request is addressed to the agent
 * that has to act on it — task framing, constraints, the anchors to verify — and
 * the reader is overhearing it. A result is the answer that request produced,
 * which is what the reader opened the transcript for.
 *
 * Rendered identically, the four-line brief a coordinator issues outweighs the
 * reply it comes back with on every screen, so a request takes the quieter
 * treatment (`audience: "agent"` on `TranscriptProseRow`) and a result keeps
 * full weight.
 *
 * Keyed on the KIND, not on direction. Direction only separates the two under
 * an agent filter; unfiltered, every row is outbound from someone, and a reply
 * would be demoted alongside the brief that prompted it.
 */
export const COMMS_KIND_INTENT = {
  assignment: "request",
  question: "request",
  blocker: "request",
  blocker_cascade_ready: "request",
  cross_task_question: "request",

  task_notice: "result",
  cross_task_answer: "result",
  question_answered: "result",
  assignment_finished: "result",
  blocker_resolved: "result",
  integration_delivery: "result",
} as const satisfies Record<CommsSystemInputKind, "request" | "result">;
