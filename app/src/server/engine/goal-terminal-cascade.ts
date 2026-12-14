import { resolveAdmissionAncestry } from "./child-admissions";
import { authorizeLinkedChild, HandoffRefusal } from "./handoff-authority";
import { isOrchestrationParentKind } from "./goal-child-locks";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { and, eq, inArray, sql } from "drizzle-orm";
import { parentFirstTaskOrder } from "@/server/task-state/task-batch-locks";
import type { Tx } from "@/server/task-state/tx";
import type { AppDb } from "@/server/db/client";
import { projects, tasks, type TaskKind } from "@/server/db/schema";
import { cleanupTaskWorktrees } from "@/server/engine/worktree-cleanup";
import { publishCommittedTaskMutationWithoutPreImage } from "@/server/engine/user-signals";
import { claimTaskCloseTransition } from "@/server/engine/close-transition";
import type { TerminalCommandEvidence } from "@/lib/task-state/commands";
import { readTaskLifecycleState } from "@/server/engine/task-lifecycle-state";
import {
  GoalCascadeOwnershipChangedError,
  goalOwnedDescendantsSql,
} from "@/server/engine/goal-ownership";
import { recordTaskCardUpsert } from "@/server/task-state/card-publication";

/**
 * The admission ancestor precedes a nested Goal's immediate parent entry. A
 * linked `create_task` collab draft is a root collab with no parent entry: when
 * `parentFirstTaskOrder` puts it before the ancestor, it locks first, in the
 * order its own `create_task` owner prelock takes the pair.
 */
async function lockAdmissionParent(tx: Tx, parentTaskId: string, childTaskId: string) {
  const order = await tx
    .select({ id: tasks.id })
    .from(tasks)
    .where(inArray(tasks.id, [parentTaskId, childTaskId]))
    .orderBy(...parentFirstTaskOrder);
  const ids = order[0]?.id === childTaskId ? [childTaskId, parentTaskId] : [parentTaskId];
  await tx
    .select({ id: tasks.id })
    .from(tasks)
    .where(inArray(tasks.id, ids))
    .orderBy(...parentFirstTaskOrder)
    .for(TASK_ROW_LOCK);
}

/** Close owned descendants under the terminal effect's authority. */
export async function cascadeGoalTerminal(
  db: AppDb,
  goal: { id: string },
  /** Null for a repo-less project — teardown still runs, see `cleanupTaskWorktrees`. */
  _repoUrl: string | null,
  reason: "cancelled" | "completed" | "failed",
  cascadeIdentity = `goal-cascade:${goal.id}:${reason}`,
  terminalEvidence?: Extract<TerminalCommandEvidence, { kind: "effect_callback" }>,
): Promise<void> {
  const [goalOwner] = await db
    .select({ kind: tasks.kind, projectId: tasks.projectId, accountId: projects.accountId })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(eq(tasks.id, goal.id))
    .limit(1);
  if (goalOwner === undefined || !isOrchestrationParentKind(goalOwner.kind)) return;
  // Ordered by creation, so the teardown sequence (and the events it emits) is
  // reproducible rather than whatever order the planner happens to return — an
  // unordered scan here is a latent flake for anything that observes the loop.
  const descendantRows = await db.execute(sql`
    ${goalOwnedDescendantsSql(goalOwner.projectId, goal.id)}
    SELECT DISTINCT t.id, t.number, p.repo_url AS "repoUrl"

    FROM descendants d
    JOIN tasks t ON t.id = d.id
    JOIN task_states s ON s.task_id = t.id
    JOIN projects p ON p.id = t.project_id
    WHERE s.outcome IS NULL
    ORDER BY t.number ASC
  `);
  const children = descendantRows.rows as { id: string; number: number; repoUrl: string | null }[];

  let cancelled = 0;
  const failures: Error[] = [];
  for (const child of children) {
    try {
      const admission = await resolveAdmissionAncestry(db, child.id);
      const linkedAdmission =
        admission && admission.targetProjectIdentity !== goalOwner.projectId ? admission : null;
      // Re-read rather than trust the snapshot: this loop awaits per-child runtime
      // teardown (each `cleanupTaskWorktrees` can burn a 30s command timeout) and
      // the goalie stays ALIVE throughout, so by the time a later child comes up
      // its status may have moved. The read is only for the event's `from` — the
      // UPDATE below is the authority.
      const freshState = await readTaskLifecycleState(db, child.id);
      if (freshState === null || freshState.phase === "closed") continue;

      // Conditional flip: Result acceptance gates on the child's own status,
      // so the live goalie can legitimately land a merged child as
      // `completed` mid-cascade — an unconditional write would clobber that (and
      // its merge sha) with `cancelled`. Only the winning flip proceeds, which is
      // also what makes the cascade idempotent and safe to run twice concurrently
      // (a webhook PR-close racing an `updateStatus` cancel).
      const won = await claimTaskCloseTransition(db, child.id, {
        status: "cancelled",
        cause: "goal_cascade",
        beforeTaskLock: linkedAdmission
          ? (tx) => lockAdmissionParent(tx, linkedAdmission.parentTaskIdentity, child.id)
          : undefined,
        precondition: linkedAdmission
          ? async (tx) => {
              await authorizeLinkedChild(tx, linkedAdmission);
              return true;
            }
          : undefined,
        commandId: `${cascadeIdentity}:${child.id}`,
        // Production cascades are leased effects and retain their exact lease
        // evidence. Scheduler ingress is the stable compatibility path for
        // old direct callers and is explicitly admitted for every predecessor.
        ingress: terminalEvidence !== undefined ? "effect_callback" : "scheduler",
        terminalEvidence,
        statusEvent: {
          reason: `goal_${reason}`,
          originTaskId: goal.id,
        },
      });
      if (!won) continue;
      cancelled += 1;
      await cleanupTaskWorktrees(db, child.id, child.repoUrl);
    } catch (err) {
      if (err instanceof GoalCascadeOwnershipChangedError || err instanceof HandoffRefusal)
        continue;
      console.warn(`[goal-${reason}] cascade onto child ${child.id} of goal ${goal.id}:`, err);
      failures.push(err instanceof Error ? err : new Error(String(err)));
    }
  }

  // Refresh the goal's `children` slice explicitly. This slice lives outside
  // the entity dependency registry and needs a version to reflect cancelled children.
  const final = await db.transaction(async (tx) => {
    const [lockedGoal] = await tx
      .select({ id: tasks.id, kind: tasks.kind })
      .from(tasks)
      .where(and(eq(tasks.id, goal.id), eq(tasks.projectId, goalOwner.projectId)))
      .for(TASK_ROW_LOCK)
      .limit(1);
    if (!lockedGoal || !isOrchestrationParentKind(lockedGoal.kind)) {
      return { parentChanged: false };
    }
    if (cancelled === 0) return { parentChanged: false };
    await recordTaskCardUpsert(tx, {
      projectId: goalOwner.projectId,
      taskId: goal.id,
      writerKind: "task",
    });
    return { parentChanged: true };
  });
  if (final.parentChanged) {
    await publishCommittedTaskMutationWithoutPreImage(db, {
      taskId: goal.id,
      projectId: goalOwner.projectId,
      signals: [{ tag: "taskChanged" }],
      slices: ["children"],
      entitySources: ["tasks", "tasks.goal_task"],
    });
  }
  if (failures.length > 0) {
    throw new AggregateError(
      failures,
      `goal ${goal.id} cascade left ${String(failures.length)} descendant(s) nonterminal`,
    );
  }
}

/**
 * {@link cascadeGoalTerminal} for callers that don't already hold the project's
 * `repoUrl` — the crash paths (`signals.ts`, `goal-bridge.ts`), which reach a goal's
 * terminal transition from an agent signal rather than a project-scoped mutation.
 * No-ops when the project is gone (nothing to tear worktrees down against).
 */
export async function cascadeGoalTerminalForTask(
  db: AppDb,
  goal: { id: string; projectId: string },
  reason: "cancelled" | "completed" | "failed",
  cascadeIdentity?: string,
  terminalEvidence?: Extract<TerminalCommandEvidence, { kind: "effect_callback" }>,
): Promise<void> {
  const projRows = await db
    .select({ repoUrl: projects.repoUrl })
    .from(projects)
    .where(eq(projects.id, goal.projectId))
    .limit(1);
  const projectRow = projRows[0];
  if (!projectRow) return;
  await cascadeGoalTerminal(
    db,
    goal,
    projectRow.repoUrl,
    reason,
    cascadeIdentity,
    terminalEvidence,
  );
}

/**
 * The side-effects a task cancel must apply after its status is `cancelled`:
 * tear down task worktrees.
 *
 * For a `kind='goal'` task the row-local teardown is only half the job — the
 * terminal winner atomically arms {@link cascadeGoalTerminal} as a leased effect,
 * and its durable dispatcher owns the descendant closure.
 */
export async function finalizeCancel(
  db: AppDb,
  task: { id: string; kind: TaskKind },
  /** Null for a repo-less project — teardown still runs, see `cleanupTaskWorktrees`. */
  repoUrl: string | null,
): Promise<void> {
  await cleanupTaskWorktrees(db, task.id, repoUrl);
  // A goal winner already armed and eagerly attempted its leased cascade.
}
