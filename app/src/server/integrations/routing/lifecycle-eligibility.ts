import { dueWorkTime } from "@/server/scheduler/due-work-time";
import { and, eq } from "drizzle-orm";
import type { Tx } from "@/server/task-state/tx";
import { loadTaskLifecycleReplay } from "@/server/lifecycle/projector";
import { taskFollowupCycleOwners, events } from "@/server/db/schema";
import type { InboxDelivery } from "./registry";

/** Event timestamps identify the closed cycle, independently of projection cursor advances. */
export async function routingCloseEligibility(
  tx: Tx,
  taskId: string,
  delivery: InboxDelivery,
  afterClose: { mode: "stop" | "reopen"; ttlDays: number },
  claim?: { closedEventId: string | null; expiresAt: Date | null; hardExpiresAt?: Date | null },
  reopenAuthority = true,
  carried?: { cycle: number; acceptedCycle: number; expiresAt?: string },
) {
  const hardExpired = claim?.hardExpiresAt && claim.hardExpiresAt <= (await dueWorkTime(tx));
  const replay = await loadTaskLifecycleReplay(tx, taskId);
  const terminal = replay.state.terminalOwner;
  if (
    replay.state.phase !== "closed" ||
    replay.state.outcome !== "success" ||
    terminal?.type !== "TaskCompleted"
  )
    return { eligible: false, closedEventId: null, cycle: replay.state.cycle };
  const close = replay.orderedEvents.find((event) => event.id === terminal.eventId);
  const [cycleOwner] = await tx
    .select({ cycle: taskFollowupCycleOwners.cycle, startedAt: events.createdAt })
    .from(taskFollowupCycleOwners)
    .innerJoin(events, eq(events.id, taskFollowupCycleOwners.reopenedEventId))
    .where(
      and(
        eq(taskFollowupCycleOwners.taskId, taskId),
        eq(taskFollowupCycleOwners.cycle, replay.state.cycle),
      ),
    );
  const reopened = replay.orderedEvents.find(
    (event) =>
      replay.appliedEventIds.has(event.id) &&
      event.eventType === "TaskReopened" &&
      event.payload.type === "TaskReopened" &&
      event.payload.cycle === replay.state.cycle,
  );
  const creation = replay.orderedEvents.find(
    (event) => replay.appliedEventIds.has(event.id) && event.eventType === "TaskCreated",
  );
  const start =
    cycleOwner?.cycle === replay.state.cycle
      ? cycleOwner.startedAt
      : (reopened?.createdAt ?? creation?.createdAt);
  const expiresAt = close
    ? new Date(close.createdAt.getTime() + afterClose.ttlDays * 86_400_000)
    : null;
  return {
    eligible: Boolean(
      !hardExpired &&
      reopenAuthority &&
      afterClose.mode === "reopen" &&
      afterClose.ttlDays > 0 &&
      close &&
      start &&
      (delivery.admittedAt >= start ||
        (carried?.cycle === replay.state.cycle &&
          carried.acceptedCycle < carried.cycle &&
          !!carried.expiresAt)) &&
      expiresAt &&
      delivery.admittedAt < expiresAt &&
      (!claim ||
        (claim.closedEventId === close.id &&
          claim.expiresAt &&
          delivery.admittedAt < claim.expiresAt)),
    ),
    expiresAt,
    closedEventId: close?.id ?? null,
    cycle: replay.state.cycle,
  };
}
