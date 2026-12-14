// Chronological folds over the `/ws/ui` event stream.
//
// ORDERING CONTRACT: every fold here assumes `events` is already ascending by
// `id`, and callers must keep it that way. Both producers guarantee it:
// `useTaskUiEvents`'s `events` accumulates in arrival order (the server replays
// `ORDER BY id ASC`, then live pushes follow), and `task-chat-view.tsx`'s merge
// `useMemo` — the one that folds the IndexedDB journal in — explicitly re-sorts
// the merged array by `id`.
//
// `id` — not `createdAt` — is the authoritative order. Event ids are monotonic
// ULIDs minted by `insertTaskEventRow`, and every other part of the system
// already treats them as THE cursor: the `?after=` resume cursor, the
// `eventsVisibleAfterId` session floor, the `caughtUp` comparison, the
// IndexedDB journal's stored prefix. These folds used to each take a
// `[...events].sort(createdAt)` copy, which was both redundant work on every
// render (7 copies of the whole array, re-run on every 16ms catch-up flush) and
// a WEAKER ordering than the array already carried — `createdAt` can tie or
// skew across app instances where the id sequence cannot.
import type { JsonValue } from "@/lib/json-value";
import { wireFeedbackRequestSchema, type WireFeedbackRequest } from "@/lib/feedback";
import type { UiEventWire } from "@/lib/ui-event-wire";
import type { WireUserQuestion, WireWorkingActivity } from "@/server/runtime/protocol";
import { normalizeErrorLabel } from "@/lib/agent-error-kind";

/** Parse `activityType` / `activityDetail` from persisted `AgentStateChanged` UI payloads (see `signalToPayload`). */
function payloadToActivity(p: {
  activityType?: string;
  activityDetail?: string;
}): WireWorkingActivity | null {
  const at = p.activityType;
  const ad = p.activityDetail;
  if (!at) return null;
  if (at === "compacting") return { type: "compacting" };
  if (!ad) return null;
  if (at === "tool_call") return { type: "tool_call", detail: ad };
  if (at === "subagent") return { type: "subagent", detail: ad };
  if (at === "mcp_tool_call") return { type: "mcp_tool_call", detail: ad };
  if (at === "responding") return { type: "responding", detail: ad };
  if (at === "asking_user") {
    try {
      const questions = JSON.parse(ad) as WireUserQuestion[];
      if (Array.isArray(questions)) return { type: "asking_user" as const, detail: questions };
    } catch {
      /* fall through */
    }
    return null;
  }
  if (at === "retrying") {
    try {
      const r = JSON.parse(ad) as { reason?: string; attempt?: number; max?: number };
      if (typeof r.reason === "string" && typeof r.attempt === "number") {
        return {
          type: "retrying" as const,
          detail: {
            reason: r.reason,
            attempt: r.attempt,
            ...(typeof r.max === "number" ? { max: r.max } : {}),
          },
        };
      }
    } catch {
      /* fall through */
    }
    return null;
  }
  return null;
}

/**
 * An in-flight working activity plus when the control plane recorded it.
 *
 * `since` is the `createdAt` of the latest `working` event carrying this
 * activity, with no carry-forward when the same activity is re-emitted. The
 * journal keeps every state fact. This read fold is the presentation collapse
 * that makes a live stream and a replay select the same latest row.
 */
export interface WorkingActivitySnapshot {
  /**
   * What the agent is doing, or `null` when the provider has told us it is
   * working and nothing more. That is most of a turn: the model streams a tool
   * call's arguments for tens of seconds and the provider says nothing until
   * the call is ready to run, and an adapter that reports honestly has nothing
   * to name in the meantime. The status line renders its stub row off this.
   */
  activity: WireWorkingActivity | null;
  /** ISO timestamp of the event that recorded this activity. */
  since: string;
  /**
   * The tool, MCP or subagent activity that the latest no-activity `working`
   * run retracted. Present only while that run lasts.
   *
   * The Claude adapter retracts every finished call immediately, so a turn of
   * quick sequential calls alternates between the tool and nothing several
   * times a second. The status line holds this label briefly after a live
   * retraction (`useDisplayedWorkingActivity`) and anchors its counter and
   * stub word at `since` here, the tool's start.
   */
  held?: HeldWorkingActivity;
}

/** A retracted activity, its start time, and the id of the retracting event. */
export interface HeldWorkingActivity {
  activity: WireWorkingActivity;
  since: string;
  /** Id of the `working` event that retracted `activity`. */
  key: string;
}

const HOLDABLE_ACTIVITY_TYPES: ReadonlySet<WireWorkingActivity["type"]> = new Set([
  "tool_call",
  "mcp_tool_call",
  "subagent",
]);

function retractedFrom(
  prev: WorkingActivitySnapshot | null,
  key: string,
): HeldWorkingActivity | undefined {
  if (!prev) return undefined;
  if (prev.activity == null) return prev.held;
  if (!HOLDABLE_ACTIVITY_TYPES.has(prev.activity.type)) return undefined;
  return { activity: prev.activity, since: prev.since, key };
}

/**
 * Latest in-flight working activity from `AgentStateChanged` events (chronological).
 * Clears when the agent leaves `working` (idle, errored, …).
 *
 * A `working` event carrying no activity keeps its `since` and reports a null
 * activity rather than clearing: the agent IS working, we just cannot name what
 * it is doing, and the elapsed counter still has a state to measure. When it
 * retracts a tool, MCP or subagent activity, the snapshot keeps that activity
 * in `held` until the next activity or non-working state.
 */
export function latestWorkingActivityFromUiEvents(
  events: UiEventWire[],
  agentId?: number | null,
): WorkingActivitySnapshot | null {
  let last: WorkingActivitySnapshot | null = null;
  for (const ev of events) {
    if (ev.payload.type === "ConversationReset") {
      last = null;
      continue;
    }
    if (ev.source !== "runtime") continue;
    if (agentId != null && ev.agentId !== agentId) continue;
    // Live signal that the agent is currently emitting text — clears any
    // prior tool/subagent activity. Note: `AgentMessage` is intentionally
    // NOT handled here — it's a delayed finalize sourced from the JSONL
    // session tailer and can land AFTER a subsequent `AgentStateChanged →
    // working/<activity>`, which would incorrectly wipe a still-active
    // tool/subagent. `AgentResponseDelta` is real-time from the terminal
    // and stays in proper order with state transitions.
    if (ev.payload.type === "AgentResponseDelta") {
      last = null;
      continue;
    }
    if (ev.payload.type !== "AgentStateChanged") continue;
    if (ev.payload.newState === "working") {
      const activity = payloadToActivity(ev.payload);
      const held: HeldWorkingActivity | undefined = activity
        ? undefined
        : retractedFrom(last, ev.id);
      last = held ? { activity, since: ev.createdAt, held } : { activity, since: ev.createdAt };
    } else {
      last = null;
    }
  }
  return last;
}

function activeAgentsSnapshotNonEmpty(payload: { count: string }): boolean {
  const n = Number.parseInt(payload.count, 10);
  return Number.isFinite(n) && n > 0;
}

export type AgentStatusLabel =
  | "starting"
  | "idle"
  | "working"
  | "errored"
  | "dreaming"
  | "unknown"
  | "disconnected"
  | "exited"
  | "exited-error";

/**
 * Latest agent state from runtime UI events (chronological fold).
 * Covers states that `latestWorkingActivityFromUiEvents` and
 * `isTaskAgentDisconnectedFromUiEvents` do not surface on their own.
 *
 * Dreaming is sticky: once `AgentDreamingStarted` fires, subsequent
 * `working`/`starting` runtime states are ignored until the agent reaches
 * a non-working state (idle/errored/unknown) — at which point
 * dreaming ends and the new state takes effect.
 */
export function latestAgentStateFromUiEvents(
  events: UiEventWire[],
  agentId?: number | null,
): AgentStatusLabel | null {
  let state: AgentStatusLabel | null = null;
  let isDreaming = false;
  // What the agent was doing immediately before a `RuntimeDisconnected`, so an
  // `ActiveAgents` snapshot that proves it survived can put it back. See the
  // `ActiveAgents` case below.
  let preDisconnect: { state: AgentStatusLabel | null; isDreaming: boolean } = {
    state: null,
    isDreaming: false,
  };
  for (const ev of events) {
    if (ev.payload.type === "ConversationReset") {
      state = null;
      isDreaming = false;
      preDisconnect = { state: null, isDreaming: false };
      continue;
    }
    if (ev.payload.type === "AgentDreamingStarted") {
      if (agentId != null && ev.agentId !== agentId) continue;
      state = "dreaming";
      isDreaming = true;
      continue;
    }
    // AgentStateChanged is accepted from both `runtime` (standard) and `system`
    // (control-plane-initiated transitions such as the nudge_loop circuit
    // breaker). Other event types are runtime-only.
    if (ev.payload.type === "AgentStateChanged") {
      if (ev.source !== "runtime" && ev.source !== "system") continue;
    } else if (ev.source !== "runtime") continue;
    // RuntimeDisconnected and ActiveAgents are runtime-wide: neither carries an
    // agentId of its own (ActiveAgents names its agents in the payload instead),
    // so the per-agent filter cannot apply to them.
    if (
      ev.payload.type !== "RuntimeDisconnected" &&
      ev.payload.type !== "ActiveAgents" &&
      agentId != null &&
      ev.agentId !== agentId
    )
      continue;
    switch (ev.payload.type) {
      case "AgentStateChanged": {
        const next = ev.payload.newState as AgentStatusLabel;
        if (isDreaming && (next === "working" || next === "starting")) {
          // Sticky dreaming — ignore in-flight working signals while the
          // agent is processing the memory-review prompt.
          break;
        }
        isDreaming = false;
        state = next;
        break;
      }
      case "AgentSpawned":
        state = "starting";
        isDreaming = false;
        break;
      case "SpawnFailed":
        state = "errored";
        isDreaming = false;
        break;
      case "AgentExited":
        state = ev.payload.exitReason === "error" ? "exited-error" : "exited";
        isDreaming = false;
        break;
      case "RuntimeDisconnected":
        // Keep the first drop's snapshot: a second disconnect before any
        // ActiveAgents must not overwrite it with "disconnected" itself.
        if (state !== "disconnected") preDisconnect = { state, isDreaming };
        state = "disconnected";
        isDreaming = false;
        break;
      case "ActiveAgents": {
        // A re-attached runtime's roster. `signalToPayload` flattens it to a
        // count plus a comma-joined id list, so it says nothing about WHAT the
        // agent is doing — only that its process is still there. That is enough
        // to undo a `RuntimeDisconnected`, which is a transport event: the
        // socket died, the agent did not. Without this the chat sits on a stale
        // "Agent exited" until the next `AgentStateChanged`, which mid-turn can
        // be many minutes away. `isTaskAgentDisconnectedFromUiEvents` already
        // clears on this signal; the two folds must not disagree.
        //
        // Absence is deliberately NOT treated as an exit: the UI payload has no
        // runtime id, so a snapshot from a sibling runtime cannot be told from
        // the one this agent lives on, and a task's agents can span runtimes.
        // A real exit arrives as `AgentExited`.
        if (state !== "disconnected" || agentId == null) break;
        if (preDisconnect.state === null) break;
        if (!activeAgentsSnapshotNonEmpty(ev.payload)) break;
        if (!ev.payload.agentIds.split(",").includes(String(agentId))) break;
        state = preDisconnect.state;
        isDreaming = preDisconnect.isDreaming;
        break;
      }
      default:
        break;
    }
  }
  return state;
}

export function formatWorkingActivityLabel(activity: WireWorkingActivity): string {
  switch (activity.type) {
    case "tool_call": {
      // Codex command activities already carry a semantic action prefix. Keep
      // the generic label for legacy adapters and unknown tool detail strings.
      if (
        /^(Searching|Reading|Editing|Testing|Building|Inspecting|Running) · /.test(activity.detail)
      ) {
        return activity.detail;
      }
      return `Tool · ${activity.detail}`;
    }
    case "subagent":
      return `Subagent · ${activity.detail}`;
    case "mcp_tool_call":
      return `MCP · ${activity.detail}`;
    case "asking_user": {
      const q = activity.detail[0];
      return q ? `Question · ${q.title}` : "Asking user";
    }
    case "compacting":
      return "Compacting conversation";
    case "retrying": {
      const { reason, attempt, max } = activity.detail;
      const count =
        max != null ? `${String(attempt)}/${String(max)}` : `attempt ${String(attempt)}`;
      return `Retrying · ${reason} (${count})`;
    }
    case "responding":
      return activity.detail;
    default: {
      const _x: never = activity;
      return _x;
    }
  }
}

/** Extract the full question array from an `asking_user` activity, or null. */
export function askingUserQuestions(
  activity: WireWorkingActivity | null,
): WireUserQuestion[] | null {
  if (activity?.type !== "asking_user") return null;
  return activity.detail;
}

/** Format a quota reset time for display (e.g. "resets at 7:00 PM"). */
function formatQuotaResetTime(iso: string): string {
  try {
    const d = new Date(iso);
    if (isNaN(d.getTime())) return "";
    return ` · resets at ${d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`;
  } catch {
    return "";
  }
}

/**
 * The latest error, as the status line renders it.
 *
 * `detail` is always a token {@link normalizeErrorLabel} recognises, optionally
 * followed by a formatted suffix this module built. `providerMessage` is the
 * provider's sentence carried by the SAME errored event, or null. Both come
 * from one event so the copy can never pair one error's kind with another's
 * message.
 */
export interface LatestErrorSnapshot {
  detail: string;
  providerMessage: string | null;
}

/**
 * Latest error snapshot from error events (SpawnFailed, AgentStateChanged→errored).
 *
 * `agentId` scopes the fold to one agent: a task stream interleaves every
 * agent's events, so without it a sibling's state change clears this agent's
 * error and a sibling's error reads as this agent's. `ConversationReset`
 * applies to every agent.
 *
 * Its one consumer is `buildAgentStatusLine`, which hands both fields to
 * `humanizeErrorDetail`, so anything free-form arriving in `detail` would be a
 * provider sentence rendered as a status label. Normalizing at the fold keeps
 * the raw text in the transcript row, where `SpawnFailed`'s own message is
 * printed verbatim and has room to be read. `providerMessage` is the one
 * free-form field, and only the `policy_refusal` copy prints it.
 */
export function latestErrorDetailFromUiEvents(
  events: UiEventWire[],
  agentId?: number | null,
): LatestErrorSnapshot | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i];
    if (!ev) continue;
    if (ev.payload.type === "ConversationReset") return null;
    if (agentId != null && ev.agentId !== agentId) continue;
    // AgentStateChanged carries error detail. We accept both `runtime` source
    // (the standard path) and `system` source (control-plane-initiated
    // transitions like the loop circuit breaker's nudge_loop errored).
    // SpawnFailed is runtime-only.
    if (
      ev.payload.type === "AgentStateChanged" &&
      (ev.source === "runtime" || ev.source === "system")
    ) {
      if (ev.payload.newState === "errored") {
        // A bare errored frame carries no `errorType` at all; that stays null so
        // the status line shows the state without inventing a cause for it.
        const raw = ev.payload.errorType;
        if (!raw) return null;
        const base = normalizeErrorLabel(raw);
        const providerMessage = ev.payload.errorMessage ?? null;
        if (base === "quota_exceeded" && ev.payload.quotaResetTime) {
          return {
            detail: base + formatQuotaResetTime(ev.payload.quotaResetTime),
            providerMessage,
          };
        }
        return { detail: base, providerMessage };
      }
      return null; // non-errored state clears
    }
    if (ev.source !== "runtime") continue;
    // Any non-error state clears the error detail
    if (ev.payload.type === "AgentSpawned") return null;
    if (ev.payload.type === "SpawnFailed") {
      // Free-form by construction — a spawn failure is a worktree, git, or
      // process message, not a classified provider kind.
      return { detail: normalizeErrorLabel(ev.payload.error), providerMessage: null };
    }
  }
  return null;
}

/**
 * The instant the agent's latest spawn failure is retried automatically, when
 * that failure scheduled one (`SpawnFailed.retryAt`, ISO).
 *
 * Scoped to `agentId` like the error fold. `ConversationReset`, the agent's
 * `AgentSpawned`, and any later `AgentStateChanged` for it end the wait. A
 * failure without a retry (exhausted budget, permanent, or a retry due at once)
 * yields null.
 */
export function latestSpawnRetryFromUiEvents(
  events: UiEventWire[],
  agentId?: number | null,
): string | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i];
    if (!ev) continue;
    if (ev.payload.type === "ConversationReset") return null;
    if (agentId != null && ev.agentId !== agentId) continue;
    if (
      ev.payload.type === "AgentStateChanged" &&
      (ev.source === "runtime" || ev.source === "system")
    )
      return null;
    if (ev.source !== "runtime") continue;
    if (ev.payload.type === "AgentSpawned") return null;
    if (ev.payload.type === "SpawnFailed") return ev.payload.retryAt ?? null;
  }
  return null;
}

export interface WorktreeChangedSnapshot {
  dirty: boolean;
  summaryOnly: boolean;
  changedFiles: Extract<UiEventWire["payload"], { type: "WorktreeChanged" }>["changedFiles"];
}

/**
 * Latest worktree changes snapshot for the agent (chronological fold).
 *
 * The runtime emits `WorktreeChanged` as the full uncommitted snapshot:
 * tracked changes relative to `HEAD` plus untracked files. A clean commit
 * clears the snapshot; its committed diff remains available through the
 * separate commit artifact.
 *
 * Returns null when the latest WorktreeChanged is clean (`dirty=false` or
 * empty file list). Each WorktreeChanged event is a full uncommitted snapshot,
 * so the latest one fully describes the current state.
 */
export function latestWorktreeChangedFromUiEvents(
  events: UiEventWire[],
  agentId?: number | null,
): WorktreeChangedSnapshot | null {
  let last: WorktreeChangedSnapshot | null = null;
  for (const ev of events) {
    if (ev.source !== "runtime") continue;
    if (ev.payload.type !== "WorktreeChanged") continue;
    if (agentId != null && ev.agentId !== agentId) continue;
    if (!ev.payload.dirty || ev.payload.changedFiles.length === 0) {
      last = null;
      continue;
    }
    last = {
      dirty: ev.payload.dirty,
      summaryOnly: ev.payload.summaryOnly ?? false,
      changedFiles: ev.payload.changedFiles,
    };
  }
  return last;
}

/** Return the agentId from the latest `asking_user` state change, or null. */
export function latestAskingUserAgentId(events: UiEventWire[]): string | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i];
    if (!ev) continue;
    if (ev.payload.type === "ConversationReset") return null;
    if (ev.source !== "runtime" || ev.payload.type !== "AgentStateChanged") continue;
    if (ev.payload.newState === "working" && ev.payload.activityType === "asking_user") {
      return ev.payload.agentId;
    }
    break;
  }
  return null;
}

export interface PendingFeedback {
  id: string;
  agentId: string;
  executionGeneration: number;
  spawnIncarnationId: string;
  request: WireFeedbackRequest;
}

/** The latest survey step per agent wins, even when malformed. Neither
 * spinner flaps nor delayed session-log messages establish dismissal; only a
 * `FeedbackResolved` naming that exact step closes it. */
export function pendingFeedbackRequests(events: UiEventWire[]): PendingFeedback[] {
  const closedSteps = new Set<string>();
  for (const ev of events) {
    if (ev.payload.type === "ConversationReset") closedSteps.clear();
    else if (ev.payload.type === "FeedbackResolved") closedSteps.add(ev.payload.requestEventId);
  }
  const resolved = new Set<string>();
  const pending: PendingFeedback[] = [];
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i];
    if (!ev) continue;
    const p = ev.payload;
    if (p.type === "ConversationReset") break;
    if (ev.source !== "runtime") continue;
    if (p.type === "AgentExited" || p.type === "AgentSpawned") {
      resolved.add(p.agentId);
      continue;
    }
    if (p.type !== "FeedbackRequested" || resolved.has(p.agentId)) continue;
    resolved.add(p.agentId);
    if (closedSteps.has(ev.id)) continue;
    const { agentId, executionGeneration, spawnIncarnationId, question } = p;
    if (executionGeneration == null || !spawnIncarnationId) continue;
    try {
      const request = wireFeedbackRequestSchema.safeParse({
        question,
        options: JSON.parse(p.options) as JsonValue,
      });
      if (request.success)
        pending.push({
          id: ev.id,
          agentId,
          executionGeneration,
          spawnIncarnationId,
          request: request.data,
        });
    } catch {
      // Invalid JSON affects only this agent's latest step.
    }
  }
  return pending.reverse();
}
