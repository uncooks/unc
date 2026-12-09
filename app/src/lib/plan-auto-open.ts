/**
 * When the task chat's full-screen plan panel opens on its own.
 *
 * A pending Plan auto-opens once per Plan id, the first time the coordinator
 * is idle and the task is awaiting user approval. Validation, coordinator
 * work, or a pending question hides an auto-opened panel; becoming ready
 * again does not reopen it. A panel the user opened through "Review plan"
 * stays open.
 *
 * Any opening, auto or user, spends the Plan's one-time auto-open, so closing a
 * Plan the user opened before the first idle does not bounce it back open.
 * Shown Plan ids live in a module-level set, which holds for the page's
 * lifetime, and in `sessionStorage`, which carries them across a reload of the
 * same tab when storage works.
 */

import type { TaskState } from "@/lib/task-state/state";

/** Matches the left sidebar's Plan-approval ping, including validation settlement. */
export function planAwaitingUserApproval(
  state: Pick<TaskState, "phase" | "planGate"> | null | undefined,
): boolean {
  return state?.phase === "plan" && state.planGate === "awaiting_user";
}

/** `auto`: opened by `nextPlanView`. `user`: opened through "Review plan". */
export type PlanView = "closed" | "auto" | "user";

/** `unknown` until every input that can make the plan yield has loaded. */
export type PlanAttention = "unknown" | "idle" | "yield";

export function planAttention(input: {
  inputsReady: boolean;
  coordinatorState: string | null;
  questionPending: boolean;
}): PlanAttention {
  if (!input.inputsReady) return "unknown";
  if (input.coordinatorState === "working" || input.questionPending) return "yield";
  return "idle";
}

/**
 * `suppressAuto`: a message focus request outranks the panel. The panel then
 * never opens on its own and an auto-opened one closes, while "Review plan"
 * still opens it.
 */
export function nextPlanView(input: {
  view: PlanView;
  hasPlan: boolean;
  awaitingApproval: boolean;
  attention: PlanAttention;
  shown: boolean;
  suppressAuto?: boolean;
}): PlanView {
  if (!input.hasPlan) return "closed";
  if (
    input.view === "auto" &&
    (input.suppressAuto || !input.awaitingApproval || input.attention === "yield")
  )
    return "closed";
  if (
    input.view === "closed" &&
    !input.suppressAuto &&
    input.awaitingApproval &&
    input.attention === "idle" &&
    !input.shown
  )
    return "auto";
  return input.view;
}

/**
 * The Plan revision a message landing holds back. `resolved` is false while the
 * plan slice had not loaded when the request arrived; its first load fixes `id`.
 */
export interface SuppressedPlan {
  id: string | null;
  resolved: boolean;
}

/**
 * Whether auto-open is held back. Any revision is while a message request is
 * unsettled, since the panel would replace the transcript the request lands in.
 * Afterwards only the captured revision is: the one pending when the hit was
 * activated, or when the Plan slice first loaded if it was not loaded yet. A
 * revision that replaced it meanwhile is no longer suppressed once the request
 * settles; the usual readiness, idle and once-shown gates still decide.
 */
export function planSuppressed(input: {
  requestActive: boolean;
  suppressed: SuppressedPlan | null;
  pendingPlanId: string | null;
}): boolean {
  if (input.requestActive) return true;
  if (!input.suppressed) return false;
  if (!input.suppressed.resolved) return true;
  return input.suppressed.id !== null && input.pendingPlanId === input.suppressed.id;
}

const KEY_PREFIX = "unc.planShown.";
const shownPlanIds = new Set<string>();

function storage(): Storage | null {
  try {
    return typeof globalThis.sessionStorage === "undefined" ? null : globalThis.sessionStorage;
  } catch {
    return null;
  }
}

export function hasShownPlan(planId: string): boolean {
  if (shownPlanIds.has(planId)) return true;
  try {
    return storage()?.getItem(KEY_PREFIX + planId) != null;
  } catch {
    return false;
  }
}

export function markPlanShown(planId: string): void {
  shownPlanIds.add(planId);
  try {
    storage()?.setItem(KEY_PREFIX + planId, "1");
  } catch {
    // Storage full or blocked: the in-memory set still holds for this page;
    // only a reload may pop the Plan again.
  }
}
