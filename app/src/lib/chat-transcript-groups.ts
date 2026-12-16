import type { CommandOverlayEntry } from "@/lib/command-contract";
import { isGoalReturnToWorkEvent, type ChatTranscriptEvent } from "@/lib/chat-transcript-events";

type SystemEvent = Extract<ChatTranscriptEvent, { kind: "system" }>;

/**
 * One rendered row of the transcript: either a single event or a collapsed run
 * of consecutive same-kind events. `idx` is the index of the run's FIRST event
 * in the sorted input — the caller uses it to walk backwards for sender
 * attribution, so it must stay an index into the original array, not into the
 * display list.
 */
export type AtomicDisplayItem =
  | { type: "event"; ev: ChatTranscriptEvent; idx: number }
  | { type: "system-group"; events: SystemEvent[]; idx: number };

export type DisplayItem =
  | AtomicDisplayItem
  | { type: "activity-group"; items: AtomicDisplayItem[]; idx: number }
  | { type: "local-command"; entry: CommandOverlayEntry; ev: ChatTranscriptEvent; idx: number };

const TASK_CREATE_TOOLS = new Set(["create_task", "create_child"]);
const DOCUMENT_WRITE_TOOLS = new Set(["create_document", "update_document", "patch_document"]);
const MEMORY_CREATE_TOOLS = new Set(["save_memory"]);
const RESULT_SUBMIT_TOOLS = new Set(["submit_result"]);

/**
 * A merge in flight is shown by the Result decisions and the status line, so
 * its `merge_requested` act has no row of its own. It reappears only when the
 * provider never confirmed that merge (`unknownMergeCommandIds`), where the row
 * carries "outcome unknown". The merged and merge-failed acts always show.
 */
export function withoutPendingMergeActs(
  events: ChatTranscriptEvent[],
  unknownMergeCommandIds: ReadonlySet<string>,
): ChatTranscriptEvent[] {
  return events.filter(
    (ev) =>
      ev.kind !== "user-act" ||
      ev.variant !== "result-merging" ||
      (ev.commandId !== undefined && unknownMergeCommandIds.has(ev.commandId)),
  );
}

/**
 * A successful task-create tool emits two adjacent transcript events:
 * `ArtifactCreated(task)` first, then the generic `McpToolCall`. The artifact
 * is the canonical human-facing outcome, so remove the redundant invocation.
 * Document writes have the same shape (`DocumentUpdated` then `McpToolCall`,
 * because `runTool` journals the call after the handler returns) and get the
 * same treatment — one row per document write, not two. So does `save_memory`
 * (`ArtifactCreated(memory-created)` then `McpToolCall`), matched on the memory
 * seq the two events share, and a completed validation pass
 * (`ValidationCompleted` then the `question_answered` that delivers its
 * findings to the coordinator).
 *
 * New task artifacts carry `taskDbId` directly. For legacy events, copy it
 * from the adjacent tool entity reference before dropping the tool so the
 * retained task row remains openable.
 */
export function dedupeTaskOutcomeToolCalls(sorted: ChatTranscriptEvent[]): ChatTranscriptEvent[] {
  const deduped: ChatTranscriptEvent[] = [];

  for (const ev of sorted) {
    if (ev.kind === "tool" && DOCUMENT_WRITE_TOOLS.has(ev.tool)) {
      const previous = deduped[deduped.length - 1];
      if (previous?.kind === "document" && previous.agentId === ev.agentId) continue;
    }
    // The submission card is the canonical human-facing outcome of
    // `submit_result`; the tool invocation that follows it (journaled after
    // the handler returns, same as the document writes above) says nothing the
    // card has not already said.
    if (ev.kind === "tool" && RESULT_SUBMIT_TOOLS.has(ev.tool)) {
      const previous = deduped[deduped.length - 1];
      if (previous?.kind === "result" && previous.agentId === ev.agentId) continue;
    }
    if (ev.kind === "tool" && TASK_CREATE_TOOLS.has(ev.tool) && ev.entityRef?.kind === "task") {
      const previous = deduped[deduped.length - 1];
      if (
        previous?.kind === "artifact" &&
        previous.artifactType === "task" &&
        previous.agentId === ev.agentId &&
        (previous.taskDbId == null || previous.taskDbId === ev.entityRef.taskDbId)
      ) {
        if (previous.taskDbId == null) {
          deduped[deduped.length - 1] = {
            ...previous,
            taskDbId: ev.entityRef.taskDbId,
          };
        }
        continue;
      }
    }
    // A failed plan gate emits `ValidationCompleted(FAIL)` and then rejects the
    // plan itself (`engine/validation.ts`, `UserRejectPlan` with an empty
    // `userId`). Two rows for one act, and the second one names no actor — so
    // it read as if somebody else had rejected what the validator just failed.
    // Fold it INTO the validation row, which then says so outright: the
    // validator rejected the plan.
    //
    // `bySystem` is load-bearing. A person rejecting a plan moments after a
    // failed pass is a different event with a different author, and folding
    // that would credit the validator with someone else's decision.
    if (ev.kind === "rail" && ev.variant === "plan-rejected" && ev.bySystem) {
      const previous = deduped[deduped.length - 1];
      if (
        previous?.kind === "validation" &&
        previous.status === "completed" &&
        previous.validationKind === "plan"
      ) {
        deduped[deduped.length - 1] = { ...previous, rejectedPlan: true };
        continue;
      }
    }
    // The mirror of the fold above. A PASSING plan gate on a task nobody has to
    // approve releases the plan itself (`engine/validation.ts`, `recordPlanApproval`
    // with an empty `userId`), so the same two-rows-for-one-act problem showed
    // up on the happy path: `reviewed the plan — no problems`, then an
    // unattributed `Plan approved` that read as if a person had walked past and
    // clicked it.
    //
    // `bySystem` is load-bearing here for the same reason it is above — a person
    // approving moments after a passing pass is their own decision, and the
    // mapper keeps it off this kind entirely.
    if (ev.kind === "rail" && ev.variant === "plan-approved" && ev.bySystem) {
      const previous = deduped[deduped.length - 1];
      if (
        previous?.kind === "validation" &&
        previous.status === "completed" &&
        previous.validationKind === "plan"
      ) {
        deduped[deduped.length - 1] = { ...previous, approvedPlan: true };
        continue;
      }
    }
    if (ev.kind === "tool" && MEMORY_CREATE_TOOLS.has(ev.tool) && ev.entityRef?.kind === "memory") {
      const previous = deduped[deduped.length - 1];
      if (
        previous?.kind === "artifact" &&
        previous.artifactType === "memory-created" &&
        previous.agentId === ev.agentId &&
        previous.memorySeq === ev.entityRef.memoryId
      ) {
        continue;
      }
    }

    deduped.push(ev);
  }

  return deduped;
}

/**
 * Activity clusters intentionally hide only passive history. Errors, running
 * work, and non-tool rows that open another surface remain directly visible.
 * Tool calls always participate: any entity link remains available when the
 * activity cluster is expanded.
 */
function isPassiveActivityItem(item: AtomicDisplayItem): boolean {
  switch (item.type) {
    case "system-group":
      return true;
    case "event": {
      const { ev } = item;
      switch (ev.kind) {
        // The goalie's return-to-work brief is the one tool call with writing
        // under it. Swallowed into a cluster, the findings sit behind a
        // disclosure headed `Activity` — which is the same row the reader
        // already could not read, one level deeper.
        case "tool":
          return !isGoalReturnToWorkEvent(ev);
        case "system":
          return ev.deliveryFailure === undefined;
        case "dreaming":
          return true;
        // A directed message is somebody talking. It is the content, not the
        // metadata around it — it never folds into an activity cluster.
        case "directed":
        // Cross-task messages and milestones remain readable without opening Activity.
        case "child-transition":
        case "goal-findings":
          return false;
        // Explicit, not left to the default: a rail row lives on the opposite
        // side of the transcript, and swallowing it into a left-rail cluster
        // would move it across the page. A check run is a rail row too,
        // passing or failed.
        case "rail":
        case "check":
          return false;
        // Traffic with the task's channels: a person writing in, an event that
        // fired, a reply that left unc. Each is why the agents did what follows
        // (or what they produced), so none of it hides behind `Activity`; what
        // came from outside sits on the right rail besides.
        case "channel-message":
        case "channel-event":
        case "channel-post":
          return false;
        case "external-mcp-call":
          return ev.status === "ok";
        case "artifact":
          if (ev.artifactType === "task") return true;
          // A pushed branch is a deliverable, whether or not it can be opened.
          if (ev.artifactType === "branch-pushed") return false;
          return ev.url == null && ev.artifactId == null && ev.memorySeq == null;
        // A document write is the deliverable of an `answer` task, so it stays
        // directly visible rather than folding into an activity cluster.
        case "document":
          return false;
        default:
          return false;
      }
    }
  }
}

function effectiveAgentIdAt(sorted: ChatTranscriptEvent[], idx: number): number | null {
  const ev = sorted[idx];
  if (!ev || ev.kind === "user" || ev.kind === "reset") return null;
  if (ev.agentId != null) return ev.agentId;
  for (let i = idx - 1; i >= 0; i--) {
    const previous = sorted[i];
    if (previous?.agentId != null) return previous.agentId;
  }
  return null;
}

function clusterPassiveActivity(
  items: AtomicDisplayItem[],
  sorted: ChatTranscriptEvent[],
): DisplayItem[] {
  const clustered: DisplayItem[] = [];
  let i = 0;

  while (i < items.length) {
    const item = items[i];
    if (!item) break;
    if (!isPassiveActivityItem(item)) {
      clustered.push(item);
      i++;
      continue;
    }

    const run = [item];
    const agentId = effectiveAgentIdAt(sorted, item.idx);
    let j = i + 1;
    while (j < items.length) {
      const next = items[j];
      if (
        !next ||
        !isPassiveActivityItem(next) ||
        effectiveAgentIdAt(sorted, next.idx) !== agentId
      ) {
        break;
      }
      run.push(next);
      j++;
    }

    clustered.push(run.length > 1 ? { type: "activity-group", items: run, idx: item.idx } : item);
    i = j;
  }

  return clustered;
}

/**
 * Collapse consecutive system inputs from the same agent into an expandable
 * row, then collect adjacent passive metadata into an activity cluster. Tool
 * calls and external MCP calls deliberately stay atomic so Activity is their
 * only disclosure layer.
 *
 * A run needs at least two members — a lone event stays a plain `event` item so
 * it keeps its existing single-row rendering. Any event of another kind breaks
 * a run, which is what keeps interleaved agent prose in chronological place
 * rather than letting distant calls collapse together.
 *
 * Invariant: input MUST be in chronological order (the caller sorts).
 *
 * `opts.cluster: false` disables BOTH passes, not just the activity clusters:
 * the system-input run is formed before any passivity check, so leaving it on
 * would still collapse two consecutive questions into one expandable row.
 * With both off, every display item is a plain `{type:"event"}`.
 */
export function groupTranscriptDisplayItems(
  sorted: ChatTranscriptEvent[],
  opts?: { cluster?: boolean },
): DisplayItem[] {
  const cluster = opts?.cluster ?? true;
  if (!cluster) return sorted.map((ev, idx) => ({ type: "event", ev, idx }));

  const items: AtomicDisplayItem[] = [];
  let i = 0;
  while (i < sorted.length) {
    const ev = sorted[i];
    if (!ev) break;

    // A failed input stays its own row: folded into a run, its error is hidden.
    if (ev.kind === "system" && ev.deliveryFailure === undefined) {
      const group: SystemEvent[] = [ev];
      let j = i + 1;
      while (j < sorted.length) {
        const next = sorted[j];
        if (
          next?.kind !== "system" ||
          next.agentId !== ev.agentId ||
          next.deliveryFailure !== undefined
        )
          break;
        group.push(next);
        j++;
      }
      items.push(
        group.length > 1
          ? { type: "system-group", events: group, idx: i }
          : { type: "event", ev, idx: i },
      );
      i = j;
      continue;
    }

    items.push({ type: "event", ev, idx: i });
    i++;
  }
  return clusterPassiveActivity(items, sorted);
}

/**
 * First underlying event of a display item, whatever its run type. Sender
 * attribution keys off this, so every new run type must be handled here —
 * returning `undefined` for an unhandled one would silently drop the row.
 */
export function firstEventOfDisplayItem(item: DisplayItem): ChatTranscriptEvent | undefined {
  switch (item.type) {
    case "activity-group": {
      const first = item.items[0];
      return first ? firstEventOfDisplayItem(first) : undefined;
    }
    case "system-group":
      return item.events[0];
    case "local-command":
    case "event":
      return item.ev;
  }
}

/**
 * Run-length-encode consecutive identical labels into `name`, `name ×3`.
 * Only ADJACENT repeats collapse, so `a, b, a` stays three entries — the label
 * must read as a chronological sequence, not a multiset.
 */
export function dedupeConsecutiveLabels(labels: string[]): string {
  const deduped: { name: string; count: number }[] = [];
  for (const name of labels) {
    const last = deduped[deduped.length - 1];
    if (last?.name === name) last.count++;
    else deduped.push({ name, count: 1 });
  }
  return deduped.map((d) => (d.count > 1 ? `${d.name} ×${String(d.count)}` : d.name)).join(", ");
}
