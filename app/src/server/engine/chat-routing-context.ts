import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { AsyncLocalStorage } from "node:async_hooks";
import { and, eq, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import type { ChatInputOrigin, RouteFailure } from "@/server/db/json-types";
import { events, taskResults, tasks } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import type { TaskEntityMutationTaskLocks } from "@/server/task-state/entity-mutation";
import { OwnerContext } from "@/server/task-state/owner-context";
import type { ChatMentionWitness } from "@/server/task-state/effects/intents";
import { resolveTaskState } from "@/server/task-state/resolve";

interface ChatRoutingContext {
  taskId: string;
  origin: ChatInputOrigin;
  witness?: ChatMentionWitness;
  validateWitness?: boolean;
}

/** Carries the chat owner through assignment and validation reservation helpers. */
export const chatRoutingContext = new AsyncLocalStorage<ChatRoutingContext>();

export class ChatRoutingRefused extends Error {
  constructor(
    public readonly causeCode: RouteFailure["cause"],
    message: string,
  ) {
    super(message);
    this.name = "ChatRoutingRefused";
  }
}
export class ChatRoutingCancelled extends Error {
  constructor() {
    super("The message was discarded");
    this.name = "ChatRoutingCancelled";
  }
}

export async function chatIsCancelled(
  db: AppDb | Tx,
  taskId: string,
  eventId: string,
): Promise<boolean> {
  const [cancelled] = await db
    .select({ id: events.id })
    .from(events)
    .where(
      and(
        eq(events.taskId, taskId),
        eq(events.eventType, "UserChatCancelled"),
        sql`${events.payload}->>'triggeringEventId' = ${eventId}`,
      ),
    )
    .limit(1);
  return cancelled !== undefined;
}

/** Only lock ownership; cancellation, state and target facts still come from fresh reads. */
export function holdsChatRoutingTaskLock(
  tx: Tx,
  taskId: string,
  proof?: OwnerContext | TaskEntityMutationTaskLocks,
): boolean {
  if (proof instanceof OwnerContext)
    return (
      OwnerContext.bound(tx) === proof &&
      proof.held(tx, "task", taskId, { lock: "no_key_update", fields: ["id"] }) !== null
    );
  return proof?.holds(tx, taskId) ?? false;
}

/** Task locking serializes Discard against every new routing obligation. */
export async function assertChatRoutingActive(
  tx: Tx,
  taskId: string,
  proof?: OwnerContext | TaskEntityMutationTaskLocks,
): Promise<void> {
  const context = chatRoutingContext.getStore();
  if (!context || context.taskId !== taskId) return;
  if (!holdsChatRoutingTaskLock(tx, taskId, proof))
    await tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, taskId)).for(TASK_ROW_LOCK);
  if (await chatIsCancelled(tx, taskId, context.origin.userChatEventId))
    throw new ChatRoutingCancelled();
  if (context.validateWitness) await assertChatValidationWitness(tx, taskId, context.witness);
}

export async function assertChatValidationWitness(
  db: AppDb | Tx,
  taskId: string,
  witness?: ChatMentionWitness,
): Promise<void> {
  if (!witness)
    throw new ChatRoutingRefused(
      "witness_missing",
      "This message has no retained validation target; retry to review the current target",
    );
  const state = await resolveTaskState(db, taskId);
  if (witness.kind === "plan") {
    if (state?.phase !== "plan" || state.currentPlanId !== witness.planId)
      throw new ChatRoutingRefused(
        "plan_replaced",
        "The plan was replaced before the review started",
      );
  } else {
    const [result] = await db
      .select({ currentAttemptId: taskResults.currentAttemptId, state: taskResults.state })
      .from(taskResults)
      .where(and(eq(taskResults.id, witness.resultId), eq(taskResults.taskId, taskId)))
      .limit(1);
    if (
      result?.state !== "open" ||
      result.currentAttemptId !== witness.attemptId ||
      state?.phase === "plan"
    )
      throw new ChatRoutingRefused(
        "result_superseded",
        "The Result was superseded before the review started",
      );
  }
}
