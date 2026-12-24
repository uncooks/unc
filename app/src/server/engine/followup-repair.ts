import { nextRemovalRecheckAt } from "@/server/engine/agent-data-removal-state";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import type { AppDb } from "@/server/db/client";
import { events, pendingAgentInputs, projects, taskStates, tasks, users } from "@/server/db/schema";
import { readCodeTargetRecoveryClosedOwner } from "@/server/engine/code-target-launch";
import { getCoordinatorAgentForTask } from "@/server/engine/coordinator";
import { formatUserChatInput } from "@/server/engine/messages";
import { resolveFollowupBase } from "@/server/engine/followup-base";
import { maybeReopenCoordinatorForFollowup } from "@/server/engine/review";
import { readTaskLifecycleState } from "@/server/engine/task-lifecycle-state";
import { hasValidFollowupCycleOwner } from "@/server/engine/task-owner-state";
import { formatUserWire } from "@/server/ids/wire";
import { and, asc, eq, isNotNull, isNull, or, sql } from "drizzle-orm";
const FOLLOWUP_REPAIR_LIMIT = 32;

export type SuccessfulFollowupRepairResult =
  | "recovered"
  | "already_converged"
  | "retryable_pending_disposition"
  | "refused"
  | { next: Date; preserveRetry: true };

type FollowupSource = Extract<(typeof events.$inferSelect)["payload"], { type: "UserChat" }>;

/** Retry one source event whose closed-success intent has not produced an input yet. */
export async function recoverSuccessfulFollowupInput(
  db: AppDb,
  eventId: string,
  now?: Date,
): Promise<SuccessfulFollowupRepairResult> {
  const [snapshot] = await db
    .select({ event: events, task: tasks, project: projects, state: taskStates })
    .from(events)
    .innerJoin(tasks, eq(tasks.id, events.taskId))
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
    .where(eq(events.id, eventId))
    .limit(1);
  if (!snapshot) return "already_converged";
  const rawPayload = snapshot.event.payload;
  if (rawPayload.type !== "UserChat") return "refused";
  const payload: FollowupSource = rawPayload;
  const intent = payload.followupIntent;
  if (!intent) return "refused";
  if (snapshot.event.followupInputEnqueuedAt !== null) return "already_converged";
  const recoveryClosedOwner =
    snapshot.event.source === "user" &&
    snapshot.task.codeTarget !== null &&
    snapshot.state.phase === "closed" &&
    snapshot.state.outcome === "abandoned" &&
    snapshot.state.cycle === intent.cycle
      ? await readCodeTargetRecoveryClosedOwner(db, snapshot.task.id)
      : null;
  const ownsClosedCycle =
    snapshot.state.phase === "closed" &&
    snapshot.state.cycle === intent.cycle &&
    (snapshot.state.outcome === "success" || recoveryClosedOwner?.cycle === intent.cycle);
  const lifecycleState = await readTaskLifecycleState(db, snapshot.task.id);
  const ownsReopenedCycle = lifecycleState
    ? lifecycleState.cycle === intent.cycle + 1 &&
      (await hasValidFollowupCycleOwner(db, snapshot.task.id, lifecycleState))
    : false;
  if (!ownsClosedCycle && !ownsReopenedCycle) return "refused";

  const notificationId = `successful-followup-chat:${snapshot.event.id}`;
  const [pending] = await db
    .select({ id: pendingAgentInputs.id })
    .from(pendingAgentInputs)
    .where(eq(pendingAgentInputs.notificationId, notificationId))
    .limit(1);
  const coordinator = await getCoordinatorAgentForTask(db, snapshot.task.id);
  if (!coordinator) return "refused";
  const [user] = await db
    .select({ name: users.name })
    .from(users)
    .where(eq(users.id, payload.userId))
    .limit(1);
  if (!user) return "refused";
  const userText = formatUserChatInput(snapshot.event, formatUserWire(user.name));
  const base = pending ? null : await resolveFollowupBase(db, snapshot.task, snapshot.project);
  const reopened = await maybeReopenCoordinatorForFollowup(
    db,
    snapshot.task,
    snapshot.project,
    coordinator,
    {
      userId: payload.userId,
      source: "user",
      ...(base
        ? {
            pendingUserChat: {
              id: notificationId,
              notificationId,
              triggeringEventId: snapshot.event.id,
              userText,
              ...base,
            },
          }
        : {}),
    },
  );
  const outcome = reopened.outcome;
  if (outcome === "blocked_pending_disposition") {
    if (reopened.removalWait)
      return {
        next: nextRemovalRecheckAt(await dueWorkTime(db, now), reopened.removalWait.until),
        preserveRetry: true,
      };
    return "retryable_pending_disposition";
  }
  if (outcome === "not_reopenable") return "refused";
  if (pending) {
    await db
      .update(events)
      .set({
        followupInputEnqueuedAt: new Date(),
        followupRepairAt: null,
        followupRepairClaimToken: null,
        followupRepairClaimUntil: null,
      })
      .where(and(eq(events.id, snapshot.event.id), isNull(events.followupInputEnqueuedAt)));
  }
  const [inserted] = await db
    .select({ id: pendingAgentInputs.id })
    .from(pendingAgentInputs)
    .where(eq(pendingAgentInputs.notificationId, notificationId))
    .limit(1);
  return inserted ? "recovered" : "already_converged";
}

/** Scheduler repair for source events waiting on agent data removal or a concurrent reopen. */
export async function sweepSuccessfulFollowupInputs(db: AppDb): Promise<void> {
  const candidates = await db
    .select({ id: events.id })
    .from(events)
    .innerJoin(taskStates, eq(taskStates.taskId, events.taskId))
    .innerJoin(tasks, eq(tasks.id, events.taskId))
    .where(
      and(
        isNull(events.followupInputEnqueuedAt),
        sql`${events.payload}->'followupIntent'->>'kind' = 'closed_success_followup'`,
        or(
          and(eq(taskStates.phase, "closed"), eq(taskStates.outcome, "success")),
          and(
            eq(taskStates.phase, "closed"),
            eq(taskStates.outcome, "abandoned"),
            eq(taskStates.closureCause, "user"),
            isNotNull(tasks.codeTarget),
            eq(events.source, "user"),
            eq(events.eventType, "UserChat"),
          ),
          eq(taskStates.phase, "execute"),
        ),
      ),
    )
    .orderBy(asc(events.createdAt), asc(events.id))
    .limit(FOLLOWUP_REPAIR_LIMIT);
  for (const candidate of candidates) {
    try {
      await recoverSuccessfulFollowupInput(db, candidate.id);
    } catch (error) {
      console.warn(
        `[followup-repair] event ${candidate.id} remains pending:`,
        error instanceof Error ? error.message : String(error),
      );
    }
  }
}
