import { isResultAcceptOutcomeStatus } from "@/lib/result-accept-outcome";
import { resolveAdmissionAncestry } from "./child-admissions";
import {
  readLinkedChildStructure,
  authorizeLinkedChild,
  HandoffRefusal,
} from "./handoff-authority";
import { and, eq, isNull } from "drizzle-orm";
import { loadTaskLifecycleReplay } from "@/server/lifecycle/projector";
import { isOrchestrationParentKind } from "./goal-child-locks";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import {
  childStatusNoticeStatusEnum,
  type ChildStatusNoticeStatus,
  pendingAgentInputs,
  resultAttemptMemberApprovals,
  resultAttempts,
  taskResults,
  tasks,
  taskStates,
} from "@/server/db/schema";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import type { ChildStatusDropReason } from "@/lib/task-state/effects";
import { terminallyRemovePendingInputsMatching } from "./pending-input-outbox";
import { loadParentContext, type TaskParentContext } from "./task-parent";
import { resolveChildRouting } from "./child-routing";

/** `db_repair` key prefix of a child status transition effect. */
export const CHILD_STATUS_REPAIR_PREFIX = "child_status:";

/**
 * `child-status:<childTaskId>:<status>:<discriminator>` names one status
 * transition: the applied terminal lifecycle event id for closed, the Result
 * attempt id for member_approved, or the apply effect id for acceptance outcomes.
 */
export function parseChildStatusRef(refId: string | null | undefined): {
  childTaskId: string;
  status: ChildStatusNoticeStatus;
  discriminator: string;
} | null {
  if (!refId?.startsWith("child-status:")) return null;
  const [childTaskId, status, discriminator, ...rest] = refId
    .slice("child-status:".length)
    .split(":");
  const known = childStatusNoticeStatusEnum.find((value) => value === status);
  return childTaskId && known && discriminator && rest.length === 0
    ? { childTaskId, status: known, discriminator }
    : null;
}

interface ChildStatusInputSubject {
  taskId: string;
  sourceChildTaskId?: string | null;
  refId?: string | null;
}

/**
 * Parent ownership precedes the child lock. Locked callers also settle stale
 * markers and retract queued copies; unlocked preparation only reads evidence.
 * Closed children remain valid sources of status-only inputs.
 */
export async function childStatusInputIsCurrent(
  db: AppDbOrTx,
  input: ChildStatusInputSubject,
  options: { lockChild?: boolean } = {},
): Promise<boolean> {
  return (await childStatusInputDropReason(db, input, options)) === null;
}

/** `childStatusInputIsCurrent`, naming why a stale notice is dropped. */
export async function childStatusInputDropReason(
  db: AppDbOrTx,
  input: ChildStatusInputSubject,
  options: { lockChild?: boolean } = {},
): Promise<ChildStatusDropReason | null> {
  const checked = await checkChildStatusInput(db, input, options);
  return "stale" in checked ? checked.stale : null;
}

/** The facts a current notice was authorized by; a closed notice names its applied outcome. */
export interface CurrentChildStatusNotice {
  child: typeof tasks.$inferSelect;
  parent: TaskParentContext;
  closedOutcome: "completed" | "cancelled" | "failed" | null;
}

const CLOSED_OUTCOMES = {
  TaskCompleted: "completed",
  TaskCancelled: "cancelled",
  TaskFailed: "failed",
} as const;

/**
 * The notice's currency check, returning either why it is stale or the child,
 * parent and terminal outcome it was checked against.
 */
export async function checkChildStatusInput(
  db: AppDbOrTx,
  input: ChildStatusInputSubject,
  options: { lockChild?: boolean } = {},
): Promise<{ stale: ChildStatusDropReason } | { current: CurrentChildStatusNotice }> {
  const notice = parseChildStatusRef(input.refId);
  if (!notice || !input.refId || notice.childTaskId !== input.sourceChildTaskId)
    return { stale: "not_parent" };
  const childQuery = db.select().from(tasks).where(eq(tasks.id, notice.childTaskId)).limit(1);
  const [child] = await (options.lockChild ? childQuery.for(TASK_ROW_LOCK) : childQuery);
  let stale: ChildStatusDropReason | null = null;
  let closedOutcome: CurrentChildStatusNotice["closedOutcome"] = null;
  const parent = child ? await loadParentContext(db, child) : null;
  const routing = parent ? resolveChildRouting(parent) : null;
  if (
    !parent ||
    !routing ||
    parent.parentTaskId !== input.taskId ||
    (!isResultAcceptOutcomeStatus(notice.status) &&
      !routing.parentStatusNotices &&
      !(
        notice.status === "closed" &&
        routing.contentRecipient === "parent" &&
        isOrchestrationParentKind(parent.parentKind)
      ))
  )
    stale = "not_parent";
  if (!stale && parent && child && parent.parentProjectId !== child.projectId) {
    const admission = await resolveAdmissionAncestry(db, child.id);
    if (!admission || admission.parentTaskIdentity !== input.taskId) stale = "not_parent";
    else {
      try {
        if (options.lockChild && !("$client" in db)) await authorizeLinkedChild(db, admission);
        else await readLinkedChildStructure(db, admission);
      } catch (error) {
        if (!(error instanceof HandoffRefusal)) throw error;
        stale = "not_parent";
      }
    }
  }
  const [parentState] = await db
    .select({ phase: taskStates.phase })
    .from(taskStates)
    .where(eq(taskStates.taskId, input.taskId))
    .limit(1);
  if (!stale && (!parentState || parentState.phase === "closed")) stale = "parent_closed";
  if (!stale && child && notice.status === "closed") {
    // Only the child's applied terminal owner speaks: a later fact that applied
    // in the same cycle, a reopen, or a later cycle's closure supersedes it.
    const [childState] = await db
      .select({ phase: taskStates.phase })
      .from(taskStates)
      .where(eq(taskStates.taskId, child.id))
      .limit(1);
    const owner =
      childState?.phase === "closed"
        ? (await loadTaskLifecycleReplay(db, child.id)).state.terminalOwner
        : null;
    if (
      owner?.eventId !== notice.discriminator ||
      // A failed child retired by its parent needs no recovery any more.
      (owner.type === "TaskFailed" && child.errorArchivedAt !== null)
    )
      stale = "superseded";
    else closedOutcome = CLOSED_OUTCOMES[owner.type];
  }
  if (!stale && notice.status === "member_approved") {
    const attemptId = notice.discriminator;
    const [approved] = await db
      .select({ id: resultAttemptMemberApprovals.id })
      .from(resultAttemptMemberApprovals)
      .innerJoin(
        resultAttempts,
        and(
          eq(resultAttempts.id, resultAttemptMemberApprovals.attemptId),
          eq(resultAttempts.taskId, resultAttemptMemberApprovals.taskId),
          eq(resultAttempts.resultId, resultAttemptMemberApprovals.resultId),
        ),
      )
      .innerJoin(
        taskResults,
        and(
          eq(taskResults.id, resultAttempts.resultId),
          eq(taskResults.taskId, resultAttempts.taskId),
        ),
      )
      .where(
        and(
          eq(resultAttemptMemberApprovals.attemptId, attemptId),
          eq(resultAttemptMemberApprovals.taskId, notice.childTaskId),
          eq(resultAttemptMemberApprovals.parentTaskId, input.taskId),
          eq(taskResults.currentAttemptId, attemptId),
          eq(taskResults.state, "open"),
          eq(resultAttempts.state, "submitted"),
        ),
      )
      .limit(1);
    if (!approved) stale = "stale_attempt";
  }
  if (!stale) {
    if (!child || !parent) throw new Error("current child status notice lost its owners");
    return { current: { child, parent, closedOutcome } };
  }
  if (options.lockChild) {
    await terminallyRemovePendingInputsMatching(db, {
      where: and(
        eq(pendingAgentInputs.taskId, input.taskId),
        eq(pendingAgentInputs.kind, "child_status_notice"),
        eq(pendingAgentInputs.refId, input.refId),
        // A claimed superseded copy meets the final dispatch fence instead.
        stale === "superseded" ? isNull(pendingAgentInputs.dispatchClaimedAt) : undefined,
      ),
      reason: "dropped",
      cause: "refused",
      heldOwners: { recipientTaskId: input.taskId, sourceChildTaskId: input.sourceChildTaskId },
    });
  }
  return { stale };
}
