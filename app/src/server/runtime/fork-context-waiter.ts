import { declareTaskEntitySources } from "@/server/task-state/entity-source-declarations";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { agents, tasks, forkSpawnAttempts } from "@/server/db/schema";
import type { AppDbOrTx } from "./session-authority";
import {
  createCompletionHints,
  pollRuntimeCompletion,
  type CompletionHints,
} from "./completion-hints";

export const FORK_CONTEXT_TIMEOUT_MS = 330_000;
export interface ForkContextOwner {
  attemptId: string;
  taskId: string;
  runtimeId: string;
  agentId: number;
  generation: number;
  incarnation: string;
}
const globalHints = globalThis as { __forkCompletionHints?: CompletionHints };
const hints =
  process.env.VITEST === "true"
    ? createCompletionHints()
    : (globalHints.__forkCompletionHints ??= createCompletionHints());
export const createForkContextWaiter = createCompletionHints;
const key = (attemptId: string, agentId: number) => `${attemptId}:${String(agentId)}`;
export function registerForkContextHint(
  owner: ForkContextOwner,
  timeoutMs = FORK_CONTEXT_TIMEOUT_MS,
) {
  return hints.register(key(owner.attemptId, owner.agentId), timeoutMs);
}
export function resolveForkContext(attemptId: string, agentId: number): void {
  hints.wake(key(attemptId, agentId));
}
export function pendingForkContextWaiterCount(): number {
  return hints.count();
}
function ownerPredicate(owner: ForkContextOwner) {
  return and(
    eq(forkSpawnAttempts.attemptId, owner.attemptId),
    eq(forkSpawnAttempts.taskId, owner.taskId),
    eq(forkSpawnAttempts.runtimeId, owner.runtimeId),
    eq(forkSpawnAttempts.agentId, owner.agentId),
    eq(forkSpawnAttempts.generation, owner.generation),
    eq(forkSpawnAttempts.incarnation, owner.incarnation),
  );
}
export async function waitForForkContext(
  db: AppDb,
  owner: ForkContextOwner,
  hint: Promise<void>,
  deadline: number,
  onPending?: () => void,
): Promise<void> {
  const found = await pollRuntimeCompletion(
    async () => {
      const [row] = await db
        .select({ state: forkSpawnAttempts.state, error: forkSpawnAttempts.captureError })
        .from(forkSpawnAttempts)
        .where(ownerPredicate(owner))
        .limit(1);
      if (row?.state === "cancelled") throw new Error(row.error ?? "cancelled: task paused");
      if (row?.state === "failed" || (row?.state === "dispatching" && row.error !== null))
        throw new Error(row.error ?? "fork context capture failed");
      return row?.state === "captured" || row?.state === "superseded" ? true : null;
    },
    hint,
    deadline,
    onPending,
  );
  if (!found)
    throw new Error(`fork context capture timed out after ${String(FORK_CONTEXT_TIMEOUT_MS)}ms`);
}
export async function rejectForkContext(
  db: AppDbOrTx,
  owner: ForkContextOwner,
  error: string,
): Promise<void> {
  // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Dispatching-only capture settlement cannot change waiting_slot or pause applicability; declared fork sources retain the receipt publication path.
  await db
    .update(forkSpawnAttempts)
    .set({ captureError: error })
    .where(
      and(
        ownerPredicate(owner),
        eq(forkSpawnAttempts.state, "dispatching"),
        isNull(forkSpawnAttempts.captureError),
      ),
    );
  await declareTaskEntitySources(db, owner.taskId, ["fork_spawn_attempts"]);
  resolveForkContext(owner.attemptId, owner.agentId);
}
export async function rejectForkContextsForRuntime(
  db: AppDbOrTx,
  runtimeId: string,
): Promise<void> {
  // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Disconnect settles capture evidence only from dispatching; it cannot change waiting_slot or pause applicability, and declares each affected task below.
  const rows = await db
    .update(forkSpawnAttempts)
    .set({ captureError: "runtime disconnected during fork context capture" })
    .where(
      and(
        eq(forkSpawnAttempts.runtimeId, runtimeId),
        eq(forkSpawnAttempts.state, "dispatching"),
        isNull(forkSpawnAttempts.captureError),
        sql`EXISTS (SELECT 1 FROM ${agents} WHERE ${agents.id} = ${forkSpawnAttempts.agentId}
        AND ${agents.runtimeId} = ${forkSpawnAttempts.runtimeId} AND ${agents.executionGeneration} = ${forkSpawnAttempts.generation}
        AND ${agents.turnIncarnationId} = ${forkSpawnAttempts.incarnation})`,
      ),
    )
    .returning({
      attemptId: forkSpawnAttempts.attemptId,
      agentId: forkSpawnAttempts.agentId,
      taskId: forkSpawnAttempts.taskId,
    });
  for (const taskId of new Set(rows.map((row) => row.taskId)))
    await declareTaskEntitySources(db, taskId, ["fork_spawn_attempts"]);
  for (const row of rows) resolveForkContext(row.attemptId, row.agentId);
}

/** Capture signals carry an attempt ID; its durable row supplies execution ownership. */
export async function completeForkContext(
  db: AppDbOrTx,
  runtimeId: string,
  input: {
    attemptId: string;
    agentId: number;
    error?: string;
  },
): Promise<void> {
  await db.transaction(async (tx) => {
    const [attempt] = await tx
      .select()
      .from(forkSpawnAttempts)
      .where(
        and(
          eq(forkSpawnAttempts.attemptId, input.attemptId),
          eq(forkSpawnAttempts.agentId, input.agentId),
          eq(forkSpawnAttempts.runtimeId, runtimeId),
        ),
      )
      .limit(1);
    if (attempt?.state !== "dispatching") return;
    await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(eq(tasks.id, attempt.taskId))
      .for(TASK_ROW_LOCK);
    const [owner] = await tx
      .select({ id: agents.id })
      .from(agents)
      .where(
        and(
          eq(agents.id, attempt.agentId),
          eq(agents.taskId, attempt.taskId),
          eq(agents.runtimeId, runtimeId),
          eq(agents.executionGeneration, attempt.generation),
          eq(agents.turnIncarnationId, attempt.incarnation),
        ),
      )
      .for("update")
      .limit(1);
    if (!owner) return;
    // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Exact task/agent-locked dispatching capture evidence only; cancelled/waiting_slot owners cannot match and fork sources join the receipt transaction below.
    await tx
      .update(forkSpawnAttempts)
      .set({
        state: input.error === undefined ? "captured" : "dispatching",
        captureError: input.error ?? null,
      })
      .where(
        and(
          ownerPredicate(attempt),
          eq(forkSpawnAttempts.state, "dispatching"),
          isNull(forkSpawnAttempts.captureError),
        ),
      );
    await declareTaskEntitySources(tx, attempt.taskId, ["fork_spawn_attempts"]);
  });
}
