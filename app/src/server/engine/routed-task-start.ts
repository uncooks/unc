import { registerRootFinalCheck } from "@/server/task-state/card-cursor-intents";
import { isDeepStrictEqual } from "node:util";
import { CoverageChangedError } from "@/server/git/coverage-changed-error";
import { checkRetainedAccess } from "@/server/git/remote-connection";
import { ForgeStartDenied, lockForgeStart } from "@/server/integrations/forge/start-authority";
import { and, asc, eq, isNotNull, like, lt, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { limitLockWaits } from "@/server/runtime/authority-gate";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { events, projects, runtimes, tasks, taskStates, workflows } from "@/server/db/schema";
import { resolveTaskRoleConfigs } from "./initiator-runtime";
import { assessRuntimeDispatchability, lockRuntimeForRouting } from "./runtime-dispatchability";
import { isRuntimePlaceableDb } from "@/server/runtime/presence";
import { claimTaskCloseTransition } from "./close-transition";
import {
  TerminalPreconditionFailedError,
  StaleTerminalProposalPhaseError,
} from "@/server/task-state/terminal-writers";
import {
  readScheduledDispatchConfigurations,
  spawnCoordinatorAndDeliverTask,
} from "./scheduled-dispatch";
import { resolveCoordinatorStartConfig } from "./coordinator-start-config";
import { logStateDecision } from "@/server/logging/state-decisions";
import {
  CodeTargetRepositoryMismatchError,
  assertCodeTargetRepository,
  resolveCodeTargetExecutionTarget,
} from "./code-target-launch";
import { RoutedStartDemandWithdrawnError } from "@/server/task-state/seams/first-start";
import { acquireGoalChildEntry } from "./goal-child-entry";
import { getCoordinatorAgentForTask } from "./coordinator";
import { markTaskOwnerAcquisition } from "@/server/task-state/entry-lock-order";
import { withDispatchCollection } from "@/server/scheduler/dispatch-collection";
import { resolveNewAgentExecutionTarget } from "./agent-execution-repo";
import {
  assertPinnedRepositoryReady,
  readTaskExecutionRepository,
} from "@/server/git/task-repository";

export type RoutedTaskStartOutcome = "skipped" | "started" | "waiting" | "failed";
type Task = typeof tasks.$inferSelect;
type FailureReason =
  | "no_runtime_bound"
  | "runtime_ineligible"
  | "models_unavailable"
  | "code_target_repository_mismatch";
type Assessment =
  | { kind: "ready" }
  | { kind: "waiting" }
  | { kind: "blocked"; reason: FailureReason; detail?: string };

/** Assess under a stable runtime pin and the caller's task/state owners. */
async function assessPinnedRuntime(
  tx: AppDbOrTx,
  task: Task,
  lockedRuntime?: typeof runtimes.$inferSelect | null,
): Promise<Assessment> {
  const [project] = await tx
    .select({ accountId: projects.accountId })
    .from(projects)
    .where(eq(projects.id, task.projectId))
    .limit(1);
  if (!project) return { kind: "blocked", reason: "runtime_ineligible" };
  const locked = await lockRuntimeForRouting(tx, {
    runtimeId: task.runtimeId,
    projectId: task.projectId,
    accountId: project.accountId,
    actorUserId: null,
    creatorUserId: task.createdBy,
    lockedRuntime,
  });
  if (locked.kind === "blocked") return locked;
  const roleConfigs = await resolveTaskRoleConfigs(tx, task, { lock: true });
  const assessment = assessRuntimeDispatchability({
    runtime: locked.runtime,
    roleConfigs: roleConfigs ?? [],
  });
  if (assessment.kind === "blocked") return assessment;
  if (!(await isRuntimePlaceableDb(tx, locked.runtime.id))) return { kind: "waiting" };
  try {
    const repository = await readTaskExecutionRepository(tx, task);
    if (repository.kind === "pinned") await assertPinnedRepositoryReady(tx, repository);
    if (task.codeTarget && task.workflowId) {
      const [workflow] = await tx
        .select()
        .from(workflows)
        .where(eq(workflows.id, task.workflowId))
        .limit(1);
      if (workflow) {
        const target = await resolveCodeTargetExecutionTarget(task, () =>
          resolveNewAgentExecutionTarget(
            tx,
            task.projectId,
            workflow.coordinatorRoleId,
            "required",
            task,
          ),
        );
        assertCodeTargetRepository(task, target);
      }
    }
  } catch (error) {
    if (error instanceof CodeTargetRepositoryMismatchError)
      return { kind: "blocked", reason: error.code, detail: error.message };
    throw error;
  }
  return { kind: "ready" };
}

async function clearMarker(db: AppDbOrTx, task: Task) {
  if (task.autoStartRequestedAt === null) return;
  // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Internal first-start demand is not projected; canonical phase transitions own entity publication.
  await db
    .update(tasks)
    .set({ autoStartRequestedAt: null })
    .where(and(eq(tasks.id, task.id), eq(tasks.autoStartRequestedAt, task.autoStartRequestedAt)));
}

async function hasFirstStart(db: AppDbOrTx, taskId: string, cycle: number) {
  const [event] = await db
    .select({ id: events.id })
    .from(events)
    .where(
      and(
        eq(events.taskId, taskId),
        like(events.dedupeKey, "task-first-start:%"),
        sql`${events.payload}->>'cycle' = ${String(cycle)}`,
      ),
    )
    .limit(1);
  return event !== undefined;
}

/**
 * Pause owns runtime capacity before parent/child owners, so an orchestrated
 * child (goal or collab, often on its parent's runtime) SHARE-locks its pinned
 * runtime first. `undefined` leaves the runtime lock to the routing assessment.
 */
async function lockChildRuntime(
  tx: AppDbOrTx,
  task: Pick<Task, "parentTaskId" | "runtimeId">,
): Promise<typeof runtimes.$inferSelect | null | undefined> {
  if (!task.parentTaskId) return undefined;
  if (!task.runtimeId) return null;
  const [runtime] = await tx
    .select()
    .from(runtimes)
    .where(eq(runtimes.id, task.runtimeId))
    .limit(1)
    .for("share");
  return runtime ?? null;
}

async function lockRoutedProject(tx: AppDbOrTx, projectId: string) {
  const [project] = await tx
    .select({ id: projects.id })
    .from(projects)
    .where(eq(projects.id, projectId))
    .for("share")
    .limit(1);
  return project !== undefined;
}

/** Permanent diagnoses are repeated under the terminal writer's locked owners. */
async function failRoutedTask(
  db: AppDb,
  task: Task,
  cycle: number,
  failure: Extract<Assessment, { kind: "blocked" }>,
  signal?: AbortSignal,
): Promise<RoutedTaskStartOutcome> {
  // The recheck reuses a runtime row locked before the terminal owners, the
  // same runtime-first order as pause and the initial assessment.
  let lockedRuntime: typeof runtimes.$inferSelect | null | undefined;
  let projectLocked = false;
  const key = task.integrationProvenance?.forgeStart;
  let check: Awaited<ReturnType<typeof lockForgeStart>> = null;
  const retained = async (tx: Parameters<typeof checkRetainedAccess>[0]) => {
    try {
      await checkRetainedAccess(tx);
    } catch (error) {
      if (error instanceof CoverageChangedError) throw new ForgeStartDenied();
      throw error;
    }
  };
  try {
    const closed = await claimTaskCloseTransition(db, task.id, {
      status: "failed",
      cause: "runtime",
      ingress: "scheduler",
      signal,
      commandId: `routing-start-failed:${task.id}:${String(cycle)}`,
      failureReason: failure.detail ?? failure.reason,
      limitLockWaits: true,
      beforeTaskLock: async (tx) => {
        if (key) check = await lockForgeStart(tx, task.id, key);
        lockedRuntime = await lockChildRuntime(tx, task);
        projectLocked = await lockRoutedProject(tx, task.projectId);
      },
      precondition: async (tx, locked) => {
        if (
          !projectLocked ||
          locked.task.projectId !== task.projectId ||
          locked.state.phase !== "setup" ||
          locked.state.cycle !== cycle ||
          locked.task.runtimeId !== task.runtimeId ||
          locked.task.autoStartRequestedAt?.getTime() !== task.autoStartRequestedAt?.getTime()
        )
          return false;
        // Every orchestration parent (goal or collab) must still be executing;
        // a closed parent's cascade owns the child's close.
        if (locked.task.parentTaskId !== null) {
          const [parent] = await tx
            .select({ phase: taskStates.phase })
            .from(taskStates)
            .where(eq(taskStates.taskId, locked.task.parentTaskId))
            .limit(1);
          if (parent?.phase !== "execute") return false;
        }
        const current = await assessPinnedRuntime(tx, locked.task, lockedRuntime);
        if (current.kind !== "blocked" || current.reason !== failure.reason) return false;
        if (!isDeepStrictEqual(key, locked.task.integrationProvenance?.forgeStart)) return false;
        if (key) {
          if (!check?.(locked.task)) throw new ForgeStartDenied();
          await retained(tx);
          registerRootFinalCheck(tx, retained);
        }
        await clearMarker(tx, task);
        return true;
      },
    });
    return closed === null ? "skipped" : "failed";
  } catch (error) {
    if (error instanceof ForgeStartDenied && key) {
      if (signal?.aborted) return "waiting";
      // A refused close unwinds its marker update too. Withdraw only that demand.
      await db.transaction(async (tx) => {
        await limitLockWaits(tx);
        const [live] = await tx
          .select()
          .from(tasks)
          .where(eq(tasks.id, task.id))
          .for("no key update");
        if (
          !live ||
          live.autoStartRequestedAt?.getTime() !== task.autoStartRequestedAt?.getTime() ||
          !isDeepStrictEqual(live.integrationProvenance?.forgeStart, key)
        )
          return;
        const [state] = await tx
          .select()
          .from(taskStates)
          .where(eq(taskStates.taskId, task.id))
          .for("update");
        if (state?.phase === "setup" && state.cycle === cycle) await clearMarker(tx, task);
      });
      return "skipped";
    }
    if (
      error instanceof TerminalPreconditionFailedError ||
      error instanceof StaleTerminalProposalPhaseError
    )
      return "skipped";
    throw error;
  }
}

/**
 * Durable pinned first-start demand. Unknown/transient failures keep the marker for the next pass,
 * so every transaction of a pass gives up a busy lock instead of holding up the sweep.
 */
export async function startRoutedTask(
  db: AppDb,
  taskId: string,
  signal?: AbortSignal,
): Promise<RoutedTaskStartOutcome> {
  if (signal?.aborted) return "waiting";
  try {
    const snapshot = await withDispatchCollection(db).transaction(async (tx) => {
      await limitLockWaits(tx);
      const [discovered] = await tx
        .select({
          provenance: tasks.integrationProvenance,
          goalTaskId: tasks.goalTaskId,
          projectId: tasks.projectId,
          parentTaskId: tasks.parentTaskId,
          runtimeId: tasks.runtimeId,
          autoStartRequestedAt: tasks.autoStartRequestedAt,
        })
        .from(tasks)
        .where(eq(tasks.id, taskId))
        .limit(1);
      // Runtime-first prefix (`lockChildRuntime`) before any parent/child owner.
      if (!discovered || discovered.autoStartRequestedAt === null) return null;
      const key = discovered.provenance?.forgeStart;
      const check = key ? await lockForgeStart(tx, taskId, key) : null;
      const lockedRuntime = await lockChildRuntime(tx, discovered);
      // Serialize the selected pair with setup edits and remote changes.
      if (!(await lockRoutedProject(tx, discovered.projectId))) return null;
      const goalie = discovered.parentTaskId
        ? await getCoordinatorAgentForTask(tx, discovered.parentTaskId)
        : null;
      const entry = discovered.parentTaskId
        ? await acquireGoalChildEntry(tx, taskId, discovered.parentTaskId, goalie?.id ?? null)
        : null;
      markTaskOwnerAcquisition(tx, taskId);
      const [task] = await tx
        .select()
        .from(tasks)
        .where(eq(tasks.id, taskId))
        .limit(1)
        .for("no key update");
      if (!task || task.autoStartRequestedAt === null) return null;
      await checkRetainedAccess(tx);
      if (task.integrationProvenance?.forgeStart && !check?.(task)) {
        await clearMarker(tx, task);
        return null;
      }
      // A user-managed child cannot carry automatic start demand: it waits for
      // a member's Start, and any marker it carries is withdrawn.
      if (task.parentTaskId !== null && task.userManaged) {
        await clearMarker(tx, task);
        return null;
      }
      if (
        task.projectId !== discovered.projectId ||
        task.parentTaskId !== discovered.parentTaskId ||
        task.goalTaskId !== discovered.goalTaskId ||
        task.runtimeId !== discovered.runtimeId
      )
        throw new Error("Routed task ownership changed");
      const [state] = await tx
        .select()
        .from(taskStates)
        .where(eq(taskStates.taskId, taskId))
        .limit(1)
        .for("update");
      if (!state) return null;
      if (
        state.phase === "closed" ||
        (state.phase !== "setup" && (await hasFirstStart(tx, taskId, state.cycle)))
      ) {
        await clearMarker(tx, task);
        return null;
      }
      if (state.phase !== "setup") return null;
      // Every orchestration parent must be executing; only a goal child is
      // bound to its goal's project and its goalie's runtime.
      if (
        entry != null &&
        (entry.locked.goalState?.phase !== "execute" ||
          (task.goalTaskId !== null &&
            (entry.locked.goal?.projectId !== task.projectId ||
              entry.locked.goalie?.runtimeId !== task.runtimeId)))
      )
        return { task, cycle: state.cycle, assessment: { kind: "waiting" as const } };
      return {
        task,
        cycle: state.cycle,
        assessment: await assessPinnedRuntime(tx, task, lockedRuntime),
      };
    });
    if (!snapshot) return "skipped";
    if (signal?.aborted) return "waiting";
    const { task, cycle } = snapshot;
    if (snapshot.assessment.kind === "blocked")
      return await failRoutedTask(db, task, cycle, snapshot.assessment, signal);
    if (snapshot.assessment.kind === "waiting") return "waiting";
    const configuration = (await readScheduledDispatchConfigurations(db, [taskId])).get(taskId);
    if (!configuration) throw new Error("Routed task start configuration is unavailable");
    if (signal?.aborted) return "waiting";
    const spawnConfig = await resolveCoordinatorStartConfig(
      db,
      task,
      configuration.workflow,
      configuration.coordinatorRole,
    );
    if (signal?.aborted) return "waiting";
    try {
      await spawnCoordinatorAndDeliverTask(db, {
        task,
        project: configuration.project,
        coordinatorRoleId: configuration.workflow.coordinatorRoleId,
        rt: { id: task.runtimeId ?? "" },
        spawnConfig,
        autoResumeOnQuota: false,
        action: { commandId: `routing-start:${taskId}` },
        ingress: "scheduler",
        pinTaskRuntime: true,
        requireRoutedStartDemand: true,
        signal,
      });
    } catch (error) {
      if (error instanceof ForgeStartDenied || error instanceof RoutedStartDemandWithdrawnError)
        return "skipped";
      if (error instanceof CodeTargetRepositoryMismatchError) {
        if (signal?.aborted) return "waiting";
        return await failRoutedTask(
          db,
          task,
          cycle,
          {
            kind: "blocked",
            reason: error.code,
            detail: error.message,
          },
          signal,
        );
      }
      throw error;
    }
    // The next assessment can clear the marker for an already committed start.
    if (signal?.aborted) return "started";
    await db.transaction(async (tx) => {
      await limitLockWaits(tx);
      const [state] = await tx
        .select()
        .from(taskStates)
        .where(eq(taskStates.taskId, taskId))
        .limit(1);
      if (state && state.phase !== "setup" && (await hasFirstStart(tx, taskId, state.cycle)))
        await clearMarker(tx, task);
    });
    return "started";
  } catch (error) {
    if (signal?.aborted && error === signal.reason) return "waiting";
    logStateDecision({
      subject: "task",
      subjectId: taskId,
      taskId,
      decision: "not_applied",
      reason: "routed_start_retry",
      site: "routing.auto_start",
      detail: { error: error instanceof Error ? error.message : String(error) },
    });
    return "waiting";
  }
}

export type RoutedStartCursor =
  | { afterTaskId: null }
  | { afterTaskId: string; requestedAt: string };

/** Bounded keyset sweep wraps after a short page; retained demand retries every 15 seconds without extra backoff. */
export function routedStartCandidatesQuery(
  db: AppDb,
  cursor: RoutedStartCursor,
  limit: number,
  now: Date,
) {
  // Keep the timestamp's database precision at the keyset boundary.
  return db
    .select({
      id: tasks.id,
      requestedAt: sql<string>`${tasks.autoStartRequestedAt}::text`.as("cursor_requested_at_text"),
    })
    .from(tasks)
    .where(
      and(
        isNotNull(tasks.autoStartRequestedAt),
        lt(tasks.autoStartRequestedAt, new Date(now.getTime() - 10_000)),
        cursor.afterTaskId === null
          ? undefined
          : sql`(${tasks.autoStartRequestedAt}, ${tasks.id}) > (${cursor.requestedAt}::timestamptz, ${cursor.afterTaskId})`,
      ),
    )
    .orderBy(asc(tasks.autoStartRequestedAt), asc(tasks.id))
    .limit(limit);
}

export async function startRoutedTaskBatch(
  db: AppDb,
  cursor: RoutedStartCursor,
  limit: number,
  now = new Date(),
  signal?: AbortSignal,
): Promise<{ cursor: RoutedStartCursor; outcomes: RoutedTaskStartOutcome[] }> {
  signal?.throwIfAborted();
  const rows = await routedStartCandidatesQuery(db, cursor, limit, now);
  const outcomes: RoutedTaskStartOutcome[] = [];
  for (const row of rows) {
    if (signal?.aborted) break;
    outcomes.push(await startRoutedTask(db, row.id, signal));
  }
  const last = rows[outcomes.length - 1];
  if (signal?.aborted && !last) return { cursor, outcomes };
  return {
    cursor:
      last && (signal?.aborted || rows.length === limit)
        ? { afterTaskId: last.id, requestedAt: last.requestedAt }
        : { afterTaskId: null },
    outcomes,
  };
}
