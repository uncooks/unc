import type { AppDb } from "@/server/db/client";
import type { tasks } from "@/server/db/schema";
import {
  heldTaskPhase,
  heldTaskPhaseCycle,
  mentionOwners,
  readChatMentionWitness,
  taskCoordinatorId,
} from "@/server/engine/mention-owners";
import { memoizeOwnerValue, type OwnerContext } from "@/server/task-state/owner-context";
import type { Tx } from "@/server/task-state/tx";
import type { ChatMentionWitness } from "@/server/task-state/effects/intents";
import { resolveTaskState } from "@/server/task-state/resolve";

/** Read-only admission checks for a task-chat validator mention. */
export async function validatorMentionRefusal(
  db: AppDb | Tx,
  input: { task: Pick<typeof tasks.$inferSelect, "id" | "kind"> },
  owners?: OwnerContext,
): Promise<string | null> {
  if (input.task.kind === "goal") return "A goal runs reviews per child task";
  if (input.task.kind === "manager") return "A Manager task has no validation";
  const phase =
    heldTaskPhase(db, owners, input.task.id) ?? (await resolveTaskState(db, input.task.id))?.phase;
  if (!phase) return "Task state is unavailable";
  if ((await taskCoordinatorId(db, owners, input.task.id)) === null)
    return "The task has no coordinator";
  if (!(await chatMentionWitness(db, input.task.id, owners)))
    return phase === "plan"
      ? "there is no submitted plan to validate"
      : "there is no submitted Result to review";
  // The mention runs on a fresh instance of the validator's role, so the
  // mentioned agent's own state does not refuse it.
  return null;
}

export async function chatMentionWitness(
  db: AppDb | Tx,
  taskId: string,
  owners?: OwnerContext,
): Promise<ChatMentionWitness | undefined> {
  const held = heldTaskPhaseCycle(db, owners, taskId);
  const bound = mentionOwners(db, owners);
  if (held && bound)
    return memoizeOwnerValue(bound.tx, bound.owners, `mention-witness:${taskId}`, () =>
      readChatMentionWitness(db, taskId, held),
    );
  const state = await resolveTaskState(db, taskId);
  if (state?.phase === "plan")
    return state.currentPlanId === null ? undefined : { kind: "plan", planId: state.currentPlanId };
  return readChatMentionWitness(db, taskId, {
    phase: state?.phase ?? "setup",
    cycle: state?.cycle ?? 0,
  });
}
