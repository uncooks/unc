import type { TaskCardWire } from "@/lib/user-event-wire";
import { matchesTaskStateFilter, type TaskStateFilterInput } from "@/lib/task-state/external";
import type { TaskActivity, TaskAttention, TaskMode } from "@/lib/task-state/sets";

// ---------------------------------------------------------------------------
// Reconnect page merge (`task.listCardChanges`, Step 5) — see
// `app/src/contexts/user-ui-events.tsx`'s `onResync` for the orchestration
// that reads the durable cursor, fetches bounded pages, and calls `mergeTaskListDelta`
// per mounted `task.list` instance.
// ---------------------------------------------------------------------------

/** Manager rows are admitted server-side only for their creator. */
export type ListableTaskKind = TaskCardWire["kind"];

/** Task kinds a `task.list` query returns when the caller doesn't narrow
 *  `kinds` — mirrors `taskKindsInput`'s zod default in
 *  `server/trpc/routers/task.ts`. */
export const DEFAULT_TASK_LIST_KINDS: ListableTaskKind[] = ["regular", "goal", "collab"];

export function isArchivedCard(
  card: Pick<TaskCardWire, "phase" | "outcome" | "errorArchived">,
): boolean {
  if (card.phase !== "closed") return false;
  if (card.outcome === "success" || card.outcome === "abandoned") return true;
  // A failure is archived only once the user says so.
  return card.outcome === "error" && card.errorArchived;
}

/** The subset of `task.list`'s input that decides card membership —
 *  everything except `projectId` (matching always happens per-project, at
 *  the `onResync` orchestration layer). */
export interface TaskListFilterInput {
  relatedTaskId?: string | null;
  includeArchived?: boolean;
  kinds?: ListableTaskKind[];
  /** Interactive state filter applied to entities already resident in the client cache. */
  state?: TaskStateFilterInput;
}

function entityFilterState(card: TaskCardWire) {
  const attention: TaskAttention[] = [];
  if (card.openUserQuestion) attention.push("user_question");
  if (card.findingDecisionNeeded) attention.push("finding_decision");
  if (card.reviewTargetId !== null) attention.push("deliverable_review");
  if (card.degraded || card.hasAmbiguousRuntimeInputEffect || card.codeTargetPushRefused)
    attention.push("recovery");
  const activity: TaskActivity[] = [];
  if (card.agentWorking) activity.push("working");
  if (card.agentDreaming) activity.push("dreaming");
  if (card.planValidationRunning) activity.push("plan_validation");
  if (card.codeValidationRunning) activity.push("code_validation");
  if (card.ciRunning) activity.push("ci");
  const mode: TaskMode[] = [];
  if (card.quotaPausedUntil !== null && card.quotaPausedUntil.getTime() > Date.now()) {
    mode.push("quota_paused");
  }
  if (card.followup) mode.push("followup");
  return {
    phase: card.phase,
    outcome: card.outcome,
    planGate: card.planGate,
    assessMode: card.assessMode,
    attention,
    activity,
    mode,
    health: card.degraded ? ("degraded" as const) : ("healthy" as const),
  };
}

/**
 * Pure client mirror of `task.list`'s ordinary WHERE clause,
 * answering "would `card` be included if `task.list` were called fresh with
 * `input` right now?". Deliberately does NOT implement the
 * archived-referenced carve-out (an archived task stays visible while a
 * live task still points at it via `relatedTaskId`) — that's a cross-row
 * condition no single card can decide. Callers route affected instances
 * through a targeted refetch instead — see `mergeTaskListDelta`'s N2
 * handling below.
 */
export function taskMatchesListInput(card: TaskCardWire, input: TaskListFilterInput): boolean {
  const visibleKinds = input.kinds ?? DEFAULT_TASK_LIST_KINDS;
  // Widen for the membership check: `card.kind` includes `"manager"` (never
  // listable, see `ListableTaskKind`), so it can never be a member of
  // `visibleKinds` — but TS needs the cast to compare the two.
  if (!(visibleKinds as readonly TaskCardWire["kind"][]).includes(card.kind)) return false;
  if (!input.includeArchived) {
    if (isArchivedCard(card)) return false;
  }
  if (input.relatedTaskId === null) {
    if (card.relatedTaskId !== null) return false;
  } else if (input.relatedTaskId !== undefined) {
    if (card.relatedTaskId !== input.relatedTaskId) return false;
  }
  if (input.state && !matchesTaskStateFilter(entityFilterState(card), input.state)) return false;
  return true;
}

/** Insert `card` into `list` at its sorted position — `task.list` orders
 *  `desc(tasks.number)`, and `number` is fully derivable from the card, so
 *  no refetch is needed just to place a newly-visible card correctly. */
function insertSortedByNumberDesc(list: TaskCardWire[], card: TaskCardWire): TaskCardWire[] {
  const next = list.slice();
  const idx = next.findIndex((c) => c.number < card.number);
  if (idx === -1) next.push(card);
  else next.splice(idx, 0, card);
  return next;
}

export type MergeTaskListDeltaResult =
  | { needsRefetch: false; list: TaskCardWire[] }
  | { needsRefetch: true };

/**
 * Apply a `task.listCardChanges` page (every card that changed project-wide,
 * UNFILTERED by any instance's own input) to one cached `task.list` instance.
 * For each delta card `C`:
 *  - present in `list` & `taskMatchesListInput(C, listInput)` → replaced in place.
 *  - present & no longer matches → removed.
 *  - absent & matches → inserted at its sorted position.
 *  - absent & doesn't match → ignored.
 *
 * N2 — archived-referenced carve-out routing: for an `includeArchived: false`,
 * instance, if
 * ANY delta card newly went archived, re-parented, or is absent from this
 * cache while its reference can add or remove an archived row, the WHOLE
 * instance is routed to a targeted refetch instead of the pure merge below.
 * An absent card has no prior `relatedTaskId` to compare. Treating it as
 * harmless misses the common filtered case: a child is absent under
 * a narrowed state filter, but the server still counts it when deciding whether
 * its archived parent remains visible.
 */
export function mergeTaskListDelta(
  list: TaskCardWire[],
  deltaCards: TaskCardWire[],
  listInput: TaskListFilterInput,
): MergeTaskListDeltaResult {
  if (!listInput.includeArchived) {
    const cachedById = new Map(list.map((c) => [c.id, c]));
    for (const card of deltaCards) {
      const cached = cachedById.get(card.id);
      // A live websocket card with a later cursor may arrive while a stable
      // reconnect page is in flight. Never let that older page trigger an N2
      // refetch or overwrite the newer card.
      if (cached?.version != null && card.version != null && cached.version >= card.version)
        continue;
      if (isArchivedCard(card)) return { needsRefetch: true };
      if (cached && cached.relatedTaskId !== card.relatedTaskId) return { needsRefetch: true };
      if (!cached) {
        const visibleKinds = listInput.kinds ?? DEFAULT_TASK_LIST_KINDS;
        const canAffectArchivedReference =
          card.relatedTaskId !== null || list.some((listed) => isArchivedCard(listed));
        if (
          canAffectArchivedReference &&
          (visibleKinds as readonly TaskCardWire["kind"][]).includes(card.kind)
        ) {
          return { needsRefetch: true };
        }
      }
    }
  }

  let next = list;
  for (const card of deltaCards) {
    const idx = next.findIndex((c) => c.id === card.id);
    const cached = idx === -1 ? undefined : next[idx];
    if (cached?.version != null && card.version != null && cached.version >= card.version) continue;
    if (cached && (cached.version == null || card.version == null)) continue;
    const matches = taskMatchesListInput(card, listInput);
    if (idx !== -1) {
      if (matches) {
        const replaced = next.slice();
        replaced[idx] = card;
        next = replaced;
      } else {
        next = next.filter((c) => c.id !== card.id);
      }
    } else if (matches) {
      next = insertSortedByNumberDesc(next, card);
    }
  }
  return { needsRefetch: false, list: next };
}
