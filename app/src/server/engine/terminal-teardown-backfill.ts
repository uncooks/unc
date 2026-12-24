// Arm the terminal process stops that exceed one transition’s effect budget.
import type { ReportedProcessIdentity } from "@/server/runtime/runtime-processing-failure-contract";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { and, eq, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { agents, taskEffects, tasks } from "@/server/db/schema";
import type { TaskEffectIntent } from "@/server/task-state/effects/intents";
import { mutateTaskPresentationInTransaction } from "@/server/task-state/presentation-mutation";
import { readTaskLifecycleState } from "@/server/engine/task-lifecycle-state";
import { serializeProjectionMutationInput } from "@/server/task-state/transition-input";
import { publishCommittedTaskMutationWithoutPreImage } from "@/server/engine/user-signals";

const TERMINAL_TEARDOWN_BACKFILL_PREFIX = "terminal_teardown_backfill:";

/** The reason string every terminal stop carries, and the one this counts as
 * already covering an owner. A validation-cancel stop on the same cycle says
 * something else and must not stand in for the closure's own stop. */
export const TERMINAL_STOP_REASON = "terminal error";

/** How many intents one continuation attempt arms. The chunk's command id lists
 * its owner ids, because pre-execution checks each target against that list, and
 * a projection owner key holds 447 characters. 32 ten-digit ids with a UUID task
 * id and a ten-digit cycle take 417. */
const BACKFILL_CHUNK = 32;

export function terminalTeardownBackfillKey(taskId: string): string {
  return `${TERMINAL_TEARDOWN_BACKFILL_PREFIX}${taskId}`;
}

export function parseTerminalTeardownBackfillKey(repairKey: string): string | null {
  if (!repairKey.startsWith(TERMINAL_TEARDOWN_BACKFILL_PREFIX)) return null;
  const taskId = repairKey.slice(TERMINAL_TEARDOWN_BACKFILL_PREFIX.length);
  return taskId.length > 0 ? taskId : null;
}

export function isTerminalTeardownBackfillKey(repairKey: string): boolean {
  return parseTerminalTeardownBackfillKey(repairKey) !== null;
}

export type TerminalTeardownBackfill =
  | { outcome: "armed"; count: number; remaining: boolean }
  | { outcome: "complete" }
  | { outcome: "refused"; reason: string };

/**
 * Arm the next chunk of terminal teardown intents for a closed task.
 *
 * Everything runs under `tasks(id) FOR NO KEY UPDATE`, the same row lock the kernel
 * takes for a transition. That is what makes the phase/cycle check binding: a
 * reopen that lands between an unlocked check and the write would otherwise let
 * this stamp the dead closure's intents onto the live cycle, where they are
 * killed before execution but still read as "covered" by the next close, which
 * would then arm nothing for those owners.
 *
 * Idempotent by construction: an owner that already has the closure's intent
 * for this cycle is skipped, so a retry after a partial run (or after a lease
 * expired mid-flight) picks up exactly what is missing.
 */
export async function backfillTerminalTeardownEffects(
  db: AppDb,
  input: { taskId: string; originCycle: number; exactStops?: readonly ReportedProcessIdentity[] },
): Promise<TerminalTeardownBackfill> {
  const result = await db.transaction(async (tx) => {
    const [project] = await tx
      .select({ id: tasks.projectId })
      .from(tasks)
      .where(eq(tasks.id, input.taskId))
      .limit(1);
    if (project === undefined) {
      return { outcome: "refused", reason: "task row is missing" } as const;
    }
    const [locked] = await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(eq(tasks.id, input.taskId))
      .for(TASK_ROW_LOCK)
      .limit(1);
    if (locked === undefined) {
      return { outcome: "refused", reason: "task row is missing" } as const;
    }

    const state = await readTaskLifecycleState(tx, input.taskId);
    if (state === null) {
      return { outcome: "refused", reason: "task state is missing" } as const;
    }
    if (state.phase !== "closed") {
      return { outcome: "refused", reason: `task is ${state.phase}, not closed` } as const;
    }
    if (state.cycle !== input.originCycle) {
      return {
        outcome: "refused",
        reason: "task advanced past the closure that armed this",
      } as const;
    }
    if (state.outcome !== "error") return { outcome: "complete" } as const;

    const owners = await tx
      .select({
        id: agents.id,
        state: agents.state,
        pid: agents.pid,
        runtimeId: agents.runtimeId,
        executionGeneration: agents.executionGeneration,
        spawnIncarnationId: agents.turnIncarnationId,
      })
      .from(agents)
      .where(eq(agents.taskId, input.taskId))
      .orderBy(agents.id)
      .for("update");

    const covered = new Set(
      (
        await tx
          .select({ target: taskEffects.target })
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.taskId, input.taskId),
              eq(taskEffects.originCycle, state.cycle),
              eq(taskEffects.effectKind, "runtime_stop"),
              sql`${taskEffects.payload}->>'reason' = ${TERMINAL_STOP_REASON}`,
            ),
          )
      ).map((row) => row.target),
    );

    const eligible = owners.filter(
      (owner) =>
        !covered.has(String(owner.id)) &&
        owner.runtimeId !== null &&
        owner.spawnIncarnationId !== null &&
        (!(owner.state === "unknown" && owner.pid === null) ||
          input.exactStops?.some(
            (reported) =>
              reported.agentId === owner.id &&
              reported.runtimeId === owner.runtimeId &&
              reported.executionGeneration === owner.executionGeneration &&
              reported.spawnIncarnationId === owner.spawnIncarnationId,
          )),
    );
    if (eligible.length === 0) return { outcome: "complete" } as const;

    const exactIds = new Set(input.exactStops?.map((reported) => reported.agentId) ?? []);
    const chunk = [...eligible]
      .sort((a, b) => Number(exactIds.has(b.id)) - Number(exactIds.has(a.id)) || a.id - b.id)
      .slice(0, BACKFILL_CHUNK);
    const effects: TaskEffectIntent[] = chunk.map((owner) => {
      const { runtimeId, spawnIncarnationId } = owner;
      if (runtimeId === null || spawnIncarnationId === null)
        throw new Error("terminal stop owner has no runtime identity");
      return {
        kind: "runtime_stop",
        target: String(owner.id),
        payload: { reason: TERMINAL_STOP_REASON },
        runtimeOwner: {
          runtimeId,
          agentId: String(owner.id),
          executionGeneration: owner.executionGeneration,
          spawnIncarnationId,
        },
      };
    });

    const transition = await mutateTaskPresentationInTransaction(
      tx,
      {
        taskId: input.taskId,
        commandId: `terminal-teardown:${input.taskId}:${String(state.cycle)}:${chunk.map((owner) => owner.id).join(",")}`,
        kind: "recompute_projections",
        ingress: "effect_callback",
      },
      serializeProjectionMutationInput({ ownerMutations: [], effects }),
    );

    void transition;
    return {
      outcome: "armed",
      count: chunk.length,
      remaining: eligible.length > chunk.length,
    } as const;
  });
  if (result.outcome === "armed") {
    await publishCommittedTaskMutationWithoutPreImage(db, {
      taskId: input.taskId,
      signals: [{ tag: "taskChanged" }, { tag: "agentChanged" }],
    });
  }
  return result;
}
