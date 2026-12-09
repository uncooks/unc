import type { Tx } from "@/server/task-state/tx";
import { and, eq, inArray } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { todos } from "@/server/db/schema";

/**
 * True when `agentId` has at least one open outgoing question or blocker —
 * i.e. an unanswered `ask_user`, `ask_agent`, or `raise_blocker` it created.
 *
 * Used as a per-agent guard before firing system-input nudges and before
 * starting coordinator dreaming: an agent waiting on someone else's reply
 * shouldn't be nudged on the same chat, and shouldn't enter a memory-review
 * session that the incoming reply would interrupt.
 *
 * Suppressing counted nudges this way does not strand the loop circuit
 * breaker on the kinds that currently matter (`incomplete_todos_nudge`,
 * `pre_plan_changes_nudge`; `worker_work_unintegrated_nudge` and
 * `unsubmitted_result_nudge` are not counted): `answerQuestionAsUser` / `dismissQuestionAsUser` call
 * `resetCounterForUserAction` when the awaited user reply lands, so the
 * budget is reset before the next round of nudges becomes eligible. Note:
 * `mcpResolveBlocker` does NOT reset the counter, but no counted nudge
 * currently flows to an agent that could be waiting on a blocker (coords
 * can't `raise_blocker`).
 *
 * Lives in its own file (rather than `engine/todos.ts`) to avoid a circular
 * import: `engine/delivery.ts` calls this helper, and `engine/todos.ts`
 * imports from `engine/delivery.ts`.
 */
export async function agentIsAwaitingResponse(db: AppDb | Tx, agentId: number): Promise<boolean> {
  const rows = await db
    .select({ id: todos.id })
    .from(todos)
    .where(
      and(
        eq(todos.createdByAgentId, agentId),
        inArray(todos.kind, ["question", "blocker"]),
        eq(todos.completed, false),
      ),
    )
    .limit(1);
  return rows.length > 0;
}

/**
 * True when `agentId` has at least one open **assignment it created** —
 * i.e. work it delegated to a worker (`assign` is coordinator-only) that hasn't
 * been finished yet. Such an agent is waiting on its delegate, not stuck, so it
 * should not be nudged about its own incomplete todos (typically an inbound
 * blocker it is deliberately holding open until the delegate lands).
 *
 * Kept separate from `agentIsAwaitingResponse` (which the poll-loop breaker,
 * quiescence nudges and coordinator dreaming also consume) so this waiting-on-a-
 * delegate notion only affects the `incomplete_todos_nudge` call site — a coord
 * legitimately has open worker assignments for most of a task and must still be
 * eligible for those other gates.
 */
export async function agentHasOpenOutboundAssignment(db: AppDb, agentId: number): Promise<boolean> {
  const rows = await db
    .select({ id: todos.id })
    .from(todos)
    .where(
      and(
        eq(todos.createdByAgentId, agentId),
        eq(todos.kind, "assignment"),
        eq(todos.completed, false),
      ),
    )
    .limit(1);
  return rows.length > 0;
}
