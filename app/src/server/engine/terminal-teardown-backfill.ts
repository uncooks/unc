import { executionGitRepository } from "@/server/git/verified-repository-owner";
import type { ReportedProcessIdentity } from "@/server/runtime/runtime-processing-failure-contract";
// Durable owner for the terminal teardown intents one transition cannot carry.
//
// A close mints one intent per agent row on the task, and agent rows are
// append-only: nothing deletes one, and a stopped or retired worker keeps its
// runtime and worktree path, so it stays an owner for the life of the task. A
// task that has run a few hundred workers therefore proposes a few hundred
// intents, and the proposal grammar refuses more than MAX_EFFECT_INTENTS —
// which made EVERY close of such a task throw `expected at most 128 effect
// intents`, with no way through.
//
// Both closure shapes fan out per owner and both are bounded here:
//   - success/cancel arms `worktree_cleanup`, which reclaims the tree;
//   - error arms `runtime_stop`, which stops the process and touches nothing
//     the agent left behind.
//
// So the closing transaction arms what fits and one of these, and this arms the
// rest in chunks. Each attempt covers the owners that still have no intent for
// the closure's cycle and returns `retryable` while more remain, so the effect
// outbox drives it to completion with the ordinary backoff. Per-agent targets,
// payload fences and independent retry are exactly what the closing transaction
// would have armed; only the moment of arming moves.
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { and, eq, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { AppDb } from "@/server/db/client";
import { agents, resultAttempts, taskEffects, tasks } from "@/server/db/schema";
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
    const failedClosure = state.outcome === "error";
    const replacement = alias(tasks, "teardown_replacement");
    const [replacementRetirement] = failedClosure
      ? await tx
          .select({ replacementTaskId: replacement.id })
          .from(replacement)
          .innerJoin(
            resultAttempts,
            and(
              eq(resultAttempts.id, replacement.replacementSourceAttemptId),
              eq(resultAttempts.taskId, input.taskId),
            ),
          )
          .where(sql`${replacement.initialAssignmentHandedOffAt} IS NOT NULL`)
          .limit(1)
      : [];
    const reclaimFailedWorktrees = replacementRetirement !== undefined;

    const owners = await tx
      .select({
        id: agents.id,
        state: agents.state,
        pid: agents.pid,
        worktreePath: agents.worktreePath,
        executionRepo: agents.executionRepo,
        runtimeId: agents.runtimeId,
        executionGeneration: agents.executionGeneration,
        spawnIncarnationId: agents.turnIncarnationId,
      })
      .from(agents)
      .where(eq(agents.taskId, input.taskId))
      .orderBy(agents.id)
      .for("update");

    // On a non-error closure a retained scratch coordinator is stopped instead
    // of cleaned, and that stop is always armed by the close itself, so reading
    // it as covering here is what keeps this from re-arming it forever.
    const coverageShape =
      failedClosure && !reclaimFailedWorktrees
        ? and(
            eq(taskEffects.effectKind, "runtime_stop"),
            sql`${taskEffects.payload}->>'reason' = ${TERMINAL_STOP_REASON}`,
          )
        : or(
            eq(taskEffects.effectKind, "worktree_cleanup"),
            and(
              eq(taskEffects.effectKind, "runtime_stop"),
              sql`${taskEffects.payload}->'workspaceRetention' IS NOT NULL`,
            ),
          );
    const covered = new Set(
      (
        await tx
          .select({ target: taskEffects.target })
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.taskId, input.taskId),
              eq(taskEffects.originCycle, state.cycle),
              coverageShape,
            ),
          )
      ).map((row) => row.target),
    );

    // The closure's own owner predicate, read from the rows as they stand now.
    // The pre-execution fence compares each payload against the live row anyway,
    // so a fresh read is the only correct source for these fields.
    const uncovered = owners.filter(
      (owner) =>
        !covered.has(String(owner.id)) &&
        (owner.runtimeId !== null ||
          owner.worktreePath !== "" ||
          owner.pid !== null ||
          (owner.state !== "unknown" && owner.state !== "errored")),
    );
    // A failed close stops live processes and nothing else: an owner with no
    // runtime or no spawn incarnation has no process to stop, and the kernel
    // refuses a stop without an exact incarnation.
    const eligible =
      failedClosure && !reclaimFailedWorktrees
        ? uncovered.filter(
            (owner) =>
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
          )
        : uncovered;
    if (eligible.length === 0) {
      return { outcome: "complete" } as const;
    }
    if (reclaimFailedWorktrees && eligible.some((owner) => owner.runtimeId === null)) {
      return { outcome: "refused", reason: "source_runtime_deleted" } as const;
    }

    const exactIds = new Set(input.exactStops?.map((reported) => reported.agentId) ?? []);
    const chunk = [...eligible]
      .sort((a, b) => Number(exactIds.has(b.id)) - Number(exactIds.has(a.id)) || a.id - b.id)
      .slice(0, BACKFILL_CHUNK);
    const effects: TaskEffectIntent[] = chunk.map((owner) => {
      const { runtimeId, spawnIncarnationId } = owner;
      if (
        !failedClosure ||
        reclaimFailedWorktrees ||
        runtimeId === null ||
        spawnIncarnationId === null
      ) {
        const repository = executionGitRepository(owner.executionRepo);
        return {
          kind: "worktree_cleanup",
          target: String(owner.id),
          payload: {
            worktreePath: owner.worktreePath,
            runtimeId: owner.runtimeId,
            executionGeneration: owner.executionGeneration,
            spawnIncarnationId: owner.spawnIncarnationId,
            ...(repository === null ? {} : { repository }),
          },
        };
      }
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
