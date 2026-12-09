/**
 * Status colour system — single source of truth for status indicators.
 *
 * Two vocabularies over one hue set:
 *
 * - **`StatusTone`** — five hues for CHIPS, BARS and TEXT: `active` (emerald),
 *   `done` (pale emerald), `inactive` (gray), `attention` (amber), `error`
 *   (red). Rendered by the `.chip.*` classes in `components.css`.
 * - **`StatusMark`** — ten states for DOTS. A mark is a tone, plus an
 *   animation, plus the option of no dot at all. Rendered by `.dot.*`.
 *
 * A dot carries exactly ONE mark. Nothing layers: a task that needs you is
 * `amber-ping` and nothing else, so the ping can never read as decoration
 * sitting on top of some other state. That is what makes it worth spending.
 *
 * Marks are decided in exactly two places — `agentStateMark` here for agents,
 * `taskStateMark` in `task-state/presentation.ts` for tasks — so no consumer
 * ever re-derives which animation it meant.
 */
import type { agents, RuntimeStatus, TodoKind } from "@/server/db/schema";
import { isReversibleIdleRest } from "@/server/engine/idle-agent-rest";
import type { AgentStatusLabel } from "@/lib/working-activity-from-ui-events";
import type { AssessMode, TaskOutcome, TaskPhase } from "@/lib/task-state/axes";

export type StatusTone = "active" | "done" | "inactive" | "attention" | "error";

// ---------------------------------------------------------------------------
// Marks — the dot vocabulary
// ---------------------------------------------------------------------------

/**
 * Every state a status dot may be in, most urgent first.
 *
 * The order is also the PRECEDENCE: when a subject matches several rules —
 * a working agent whose CI is running, a task with both validation activity
 * and a pending user question — the earlier mark wins. `markRank` exposes it for sorting.
 * `gray-pulse` sits above `green-pale`: something pending (a slot wait, a
 * provider retry) outranks a settled, quiet subject.
 */
export const statusMarkEnum = [
  "red",
  "amber-ping",
  "amber-pulse",
  "amber",
  "green-pulse",
  "green",
  "gray-pulse",
  "green-pale",
  "gray",
  "none",
] as const;
export type StatusMark = (typeof statusMarkEnum)[number];

/** `pulse` is a soft fade meaning "running"; `ping` is an expanding halo
 *  meaning "blocked on you". Terminal states do not animate. */
export type MarkAnimation = "none" | "pulse" | "ping";

/**
 * The tone a mark paints with. `null` means no dot is drawn at all.
 *
 * Amber carries three marks, and the animation is what separates them: PING is
 * "act now", PULSE is "the machine is working on it", SOLID is "parked, waiting
 * on you, but nothing is burning". Attention is not one urgency.
 */
const MARK_TONE = {
  red: "error",
  "amber-ping": "attention",
  "amber-pulse": "attention",
  amber: "attention",
  "green-pulse": "active",
  green: "active",
  "green-pale": "done",
  "gray-pulse": "inactive",
  gray: "inactive",
  none: null,
} satisfies Record<StatusMark, StatusTone | null>;

const MARK_ANIMATION = {
  red: "none",
  "amber-ping": "ping",
  "amber-pulse": "pulse",
  amber: "none",
  "green-pulse": "pulse",
  green: "none",
  "green-pale": "none",
  "gray-pulse": "pulse",
  gray: "none",
  none: "none",
} satisfies Record<StatusMark, MarkAnimation>;

/** The tone a mark paints with, or `null` when the mark draws no dot. */
export function markTone(mark: StatusMark): StatusTone | null {
  return MARK_TONE[mark];
}

export function markAnimation(mark: StatusMark): MarkAnimation {
  return MARK_ANIMATION[mark];
}

/**
 * Sort key for a mark — higher is more urgent, matching `statusMarkEnum`
 * order. Callers rank rows with it instead of re-listing the precedence.
 */
export function markRank(mark: StatusMark): number {
  return statusMarkEnum.length - statusMarkEnum.indexOf(mark);
}

// ---------------------------------------------------------------------------
// Mappers
// ---------------------------------------------------------------------------

export interface TaskStatusPresentationInput {
  state: {
    phase: TaskPhase;
    outcome: TaskOutcome | null;
    assessMode: AssessMode;
    pausedAt?: Date | null;
  };
}

export interface TaskEntityStatusPresentationInput {
  phase: TaskPhase;
  outcome: TaskOutcome | null;
  assessMode: AssessMode;
  pausedAt?: Date | null;
}

type TaskStatusInput = TaskStatusPresentationInput | TaskEntityStatusPresentationInput;

function taskStatusAxes(task: TaskStatusInput): TaskEntityStatusPresentationInput {
  return "state" in task ? task.state : task;
}

/** A conversational task in review is parked between messages, not awaiting
 * finite-task approval. Keep this lifecycle rule shared across every status
 * surface instead of teaching individual components about the raw tuple. */
export function isParkedConversation(task: TaskStatusInput): boolean {
  const state = taskStatusAxes(task);
  return state.phase === "assess" && state.assessMode === "dormant";
}

/** Lifecycle-aware user-facing status. A real pending user action still wins
 * over the parked/idle presentation, so new messages and questions remain
 * visible even while a conversation is parked. */
export function taskStatusPresentation(
  task: TaskStatusInput,
  needsUserAttention = false,
): { label: string; tone: StatusTone } {
  const state = taskStatusAxes(task);
  if (state.phase !== "closed" && state.pausedAt != null)
    return { label: "Paused", tone: "inactive" };
  if (needsUserAttention) return { label: "Needs attention", tone: "attention" };
  if (isParkedConversation(task)) return { label: "Idle", tone: "inactive" };
  if (state.phase === "closed") {
    switch (state.outcome) {
      case "success":
        return { label: "Completed", tone: "done" };
      case "abandoned":
        return { label: "Cancelled", tone: "inactive" };
      case "error":
        return { label: "Failed", tone: "error" };
      case null:
        return { label: "Closed", tone: "inactive" };
    }
  }
  switch (state.phase) {
    case "setup":
      return { label: "Created", tone: "inactive" };
    case "plan":
      return { label: "Planning", tone: "active" };
    case "execute":
      return { label: "Running", tone: "active" };
    case "assess":
      return { label: "Review", tone: "attention" };
  }
}

/**
 * What an agent surface draws: the event or row state, plus `resting` for an
 * agent whose process idle rest stopped. Any input wakes it in the same
 * session, so it reads as ready rather than stopped. A rested agent whose
 * runtime is offline (not live, idle or queued) cannot wake, so it is
 * `offline` instead.
 */
export type AgentDisplayState =
  | AgentStatusLabel
  | "resting"
  | "offline"
  | "waiting_slot"
  | "paused";

/**
 * The display state of an agent row. `runtimes` is the project's runtime list;
 * a rested agent is `offline` only when its runtime is in that list and offline,
 * so a list still loading never flips it.
 */
export function agentDisplayState(
  agent: Pick<typeof agents.$inferSelect, "state" | "stopReason" | "runtimeId"> & {
    hasProcess: boolean;
    executionPaused?: boolean;
    slotWait?: { runtimeId: string } | null;
    startPending?: boolean;
    hasStartOwner?: boolean;
  },
  runtimes?: readonly { id: string; socketConnected: boolean; status: RuntimeStatus }[],
): AgentDisplayState {
  if (agent.executionPaused) return "paused";
  if (agent.slotWait) return "waiting_slot";
  if (!agent.hasProcess && (agent.startPending || agent.hasStartOwner)) {
    const runtime = runtimes?.find((row) => row.id === agent.runtimeId);
    return runtime && !runtimePresencePlaceable(runtimePresenceLabel(runtime))
      ? "offline"
      : "starting";
  }
  // A respawned agent the runtime has observed before keeps `unknown` from its
  // last stop until the new process reports a state. The process exists, so it
  // is still starting, not "Not running".
  if (agent.hasProcess && agent.state === "unknown") return "starting";
  if (!(isReversibleIdleRest(agent) && agent.state === "unknown" && !agent.hasProcess)) {
    return agent.state;
  }
  const runtime = runtimes?.find((row) => row.id === agent.runtimeId);
  return runtime && !runtimePresencePlaceable(runtimePresenceLabel(runtime))
    ? "offline"
    : "resting";
}

/** Humanized, user-facing label for an agent state. Single source of truth
 *  shared by the agent status line and the right-sidebar agent list. */
export function agentStateLabel(state: AgentDisplayState): string {
  switch (state) {
    case "paused":
      return "Paused";
    case "waiting_slot":
      return "Waiting for slot";
    case "starting":
      return "Starting…";
    case "idle":
    case "resting":
      return "Ready";
    case "working":
      return "Working";
    case "errored":
      return "Error";
    case "dreaming":
      return "Dreaming";
    case "unknown":
      // The wire state is "unknown", but for the user it always means the same
      // concrete thing: the agent has no process (never started, or stopped).
      return "Not running";
    case "offline":
      return "Offline";
    case "disconnected":
      return "Agent exited";
    case "exited":
      return "Done";
    case "exited-error":
      return "Crashed";
  }
}

/**
 * The dot for one agent.
 *
 * Four states draw NO dot, because all four mean the same concrete thing —
 * the agent has no process. `unknown` never started; `exited` stopped cleanly;
 * `offline` rested on a runtime that is gone and so cannot wake;
 * `disconnected` is a runtime socket drop that an `ActiveAgents` snapshot can
 * still undo, so it is an absence of information rather than a failure. Only a
 * process that actually broke (`errored`, `exited-error`) is red.
 *
 * `idle` and `paused` are pale green: settled, nothing running. `resting` is
 * gray: idle rest stopped the process, and any input wakes the same session
 * once it starts again.
 */
export function agentStateMark(state: AgentDisplayState): StatusMark {
  switch (state) {
    case "working":
      return "green";
    case "idle":
    case "paused":
      return "green-pale";
    case "dreaming":
      return "green-pulse";
    case "waiting_slot":
    case "starting":
      return "gray-pulse";
    case "resting":
      return "gray";
    case "errored":
    case "exited-error":
      return "red";
    case "unknown":
    case "offline":
    case "disconnected":
    case "exited":
      return "none";
  }
}

/** Tone for an open todo's kind. */
export function todoKindTone(kind: TodoKind): StatusTone {
  switch (kind) {
    case "assignment":
      return "active";
    case "question":
      return "attention";
    case "blocker":
      return "error";
    case "todo":
      return "inactive";
  }
}

// ---------------------------------------------------------------------------
// Visual builders
// ---------------------------------------------------------------------------

export type RuntimePresenceLabel = "Live" | "Idle" | "Queued" | "Offline";
export const TOOLCHAINS_PREPARING_LABEL = "Preparing toolchains";

/**
 * A runtime's presence for pickers and chips. A live socket wins; without one
 * an asleep runtime still takes placements: a deliberately `idle` one reads
 * "Idle", one whose host is waiting for capacity reads "Queued".
 */
export function runtimePresenceLabel(runtime: {
  socketConnected: boolean;
  status: RuntimeStatus;
}): RuntimePresenceLabel {
  if (runtime.socketConnected) return "Live";
  if (runtime.status === "queued") return "Queued";
  return runtime.status === "idle" ? "Idle" : "Offline";
}

/**
 * A runtime's presence as a dot, for pickers that show the dot instead of the
 * word: live is green, an asleep runtime that still takes placements is grey
 * (pulsing while it waits for host capacity), offline is red.
 */
export function runtimePresenceMark(label: RuntimePresenceLabel): StatusMark {
  switch (label) {
    case "Live":
      return "green";
    case "Idle":
      return "gray";
    case "Queued":
      return "gray-pulse";
    case "Offline":
      return "red";
  }
}

/** The presence labels whose runtime takes placements (its demand waits durably). */
export function runtimePresencePlaceable(label: RuntimePresenceLabel): boolean {
  return label !== "Offline";
}

/**
 * Status-line bar (a thin pill above the composer / inline with state text).
 *
 * The only Tailwind-literal builder left: bars have no `.dot`/`.chip`
 * equivalent in `components.css`. Everything else pairs a tone or a mark with
 * those classes instead.
 */
export function barClass(tone: StatusTone, pulse = false): string {
  switch (tone) {
    case "active":
      return pulse ? "bg-emerald-500/70 pulse-soft" : "bg-emerald-500/70";
    case "done":
      return "bg-emerald-500/40";
    case "inactive":
      return pulse ? "bg-t3/50 pulse-soft inactive" : "bg-t3/50";
    case "attention":
      return pulse ? "bg-amber-500/70 pulse-soft" : "bg-amber-500/70";
    case "error":
      return "bg-destructive/70";
  }
}
