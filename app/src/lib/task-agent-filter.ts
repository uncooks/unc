import type { UiEventWire } from "@/lib/ui-event-wire";

/**
 * Does this wire event belong in the transcript when it is filtered to one
 * agent?
 *
 * Runs on WIRE events, before the transcript mapper, so it must reason in wire
 * terms — where `agentId` is the agent the event was recorded AGAINST.
 *
 * Three event groups have their own visibility rules:
 *
 * - Chat delivery, routing, retry and cancellation evidence is always kept.
 *   These events update the corresponding UserChat row across recipient
 *   filters and render no row of their own.
 * - A directed `SystemInput` is recorded against its RECIPIENT but rendered
 *   under its SENDER. Matching only `agentId` would drop every question and
 *   assignment the filtered agent SENT — and since coordinator chat mode
 *   defaults the filter to the coordinator, that is most of what a coordinator
 *   does. Keeping both sides is also the correct semantic: the message belongs
 *   to the exchange, not to one end of it.
 * - Validation events are recorded against the VALIDATOR, but a pass is a gate
 *   on the task, not one agent's chatter. Filtering it out of the narrative
 *   left both of its echoes behind — the `question_answered` that hands the
 *   findings to the coordinator, and the `UserRejectPlan` it triggers
 *   (`agentId: null`), which is one act rendered twice with the canonical row,
 *   the one carrying the verdict and the findings link, missing from between
 *   them. Dropping a cause while keeping its consequences is never the right
 *   filter.
 *
 * `taskScope` decides whether the filter target owns that narrative. Task-scope
 * rows — every `agentId: null` event and the validation gates — belong to the
 * view the task reads as a whole, which is the coordinator's (the auto-set
 * target in coordinator chat mode) and the unfiltered one. Filter to a WORKER
 * and none of it is that worker's doing: it never saw the user's chat, never
 * ran the gate, never parked or resumed the task. Its view is its own events
 * plus the exchanges it was part of. The caller decides who owns the narrative
 * and passes the answer down; when it cannot tell, it keeps everything.
 */
const CHAT_EVIDENCE_EVENT_TYPES: ReadonlySet<UiEventWire["payload"]["type"]> = new Set([
  "InputSent",
  "UserChatCancelled",
  "UserChatDeliveryFailed",
  "UserChatRouted",
  "UserChatDeliveryRetried",
  "UserChatRouteRetried",
  "UserChatRouteFailed",
  "UserChatAttemptDelivered",
]);

const TASK_GATE_EVENT_TYPES: ReadonlySet<string> = new Set([
  "ValidationStarted",
  "ValidationCompleted",
  "ValidationErrored",
  "ValidationCancelled",
]);

export function isEventVisibleForAgentFilter(
  ev: UiEventWire,
  filterAgentId: number,
  opts: { taskScope: boolean },
): boolean {
  if (ev.agentId === filterAgentId) return true;
  if (CHAT_EVIDENCE_EVENT_TYPES.has(ev.payload.type)) return true;
  if (ev.payload.type === "SystemInput" && ev.payload.senderAgentId === filterAgentId) return true;
  if (ev.agentId === null) return opts.taskScope;
  if (TASK_GATE_EVENT_TYPES.has(ev.payload.type)) return opts.taskScope;
  return false;
}

/**
 * `events` as the transcript filtered to one agent shows them.
 *
 * A suppression marker is recorded against the input's RECIPIENT, but the row
 * it marks may be the sender's (a directed message) or the task's (a person's
 * comment act). Correlation extends the per-event rule: a marker the rule drops
 * is still kept when a row it names is kept, so a worker's unrelated drop never
 * surfaces in another agent's view.
 *
 * A channel delivery failure is the task's (`agentId: null`) but belongs to
 * the post whose outbox op failed, so it is kept exactly when that post is.
 */
export function filterEventsForAgentView(
  events: readonly UiEventWire[],
  filterAgentId: number,
  opts: { taskScope: boolean },
): UiEventWire[] {
  const kept = new Set<string>();
  const keptPostOpIds = new Set<string>();
  for (const ev of events) {
    if (!isEventVisibleForAgentFilter(ev, filterAgentId, opts)) continue;
    kept.add(ev.id);
    if (ev.payload.type === "McpToolCall")
      for (const opId of ev.payload.channelPost?.opIds ?? []) keptPostOpIds.add(opId);
  }
  return events.filter(
    (ev) =>
      kept.has(ev.id) ||
      (ev.payload.type === "SystemInputSuppressed" &&
        ev.payload.systemInputEventIds.some((id) => kept.has(id))) ||
      (ev.payload.type === "TaskChannelDeliveryFailed" && keptPostOpIds.has(ev.payload.outboxId)),
  );
}

/**
 * The chat's agent filter, tagged with the task it was chosen for. One slot is
 * shared by every task the provider shows; a slot tagged with another task
 * reads as no filter.
 */
export interface TaskAgentFilter {
  taskId: string | undefined;
  agentId: number | null;
}

/** The agent `taskId`'s chat is filtered to, or null when the slot belongs to another task. */
export function agentFilterForTask(
  filter: TaskAgentFilter,
  taskId: string | undefined,
): number | null {
  return filter.taskId === taskId ? filter.agentId : null;
}

/**
 * The slot after the shown task becomes `nextTaskId`. A filter already chosen
 * for `nextTaskId` survives: `TaskChatView` mounts and picks its coordinator in
 * the same commit that registers the task, before the provider renders with it.
 * Any other slot is cleared.
 */
export function agentFilterOnTaskSwitch(
  filter: TaskAgentFilter,
  nextTaskId: string | undefined,
): TaskAgentFilter {
  return filter.taskId === nextTaskId ? filter : { taskId: nextTaskId, agentId: null };
}

/** Goal chat omits commit noise without deleting durable repository evidence. */
export function isEventVisibleForTaskKind(ev: UiEventWire, kind: string | undefined): boolean {
  return (
    kind !== "goal" || ev.payload.type !== "ArtifactCreated" || ev.payload.artifactType !== "commit"
  );
}
