import { readTaskExecutionPaused } from "@/server/task-state/pause-policy";
import { TaskExecutionPausedBeforeDispatchError } from "@/server/runtime/command-errors";
import { schedulerAdmissionSchema } from "@/server/scheduler/admission-context";
import { z } from "zod";
import { defineDispatchPolicy } from "@/server/runtime/dispatch-policy";
import { schedulerAdmissionFromWitness } from "@/server/scheduler/admission";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import type { WireCommandId } from "@/server/runtime/command-id";
import { withSchedulerAdmission, type SchedulerAdmissionHooks } from "@/server/scheduler/admission";
import { WakeupLeaseLostError } from "@/server/scheduler/wakeups";
import { SessionSupersededError, type SessionAuthority } from "@/server/runtime/session-authority";
/**
 * Running a project's `cleanupCommand` in a worktree the control plane is
 * keeping.
 *
 * A goal task runs on the order of 200 validators. Each is a fresh agent with
 * its own worktree, each builds the project to review it, and each directory
 * stays on disk until the goal closes. Same for a failed task, whose trees are
 * kept deliberately so the user can resume the failure with the work in them.
 * This is how those trees give their gigabytes back without giving up the work:
 * a validator's as soon as its recycle confirms, the rest once their agent is
 * stopped for good.
 *
 * Several callers reach it — the retire path, the coordinator's `stop_agent`
 * tail, the exit commit, the validator recycle confirmation, the failed-closure
 * effect, and the retention sweeper — and they race
 * each other on the same workspace by construction. So none of them sends the command
 * directly: the claim below is what makes exactly one of them win, and what
 * keeps a late ack from stamping a row that has moved on.
 */
import { and, asc, eq, isNull, lt, or, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { agents, projects, taskStates, tasks } from "@/server/db/schema";
import {
  agentWorkspaceIsRetired,
  RETIRED_STOP_REASON,
  WORKSPACE_CLEAN_CLAIM_TTL_MS,
} from "@/server/db/lifecycle";
import { cleanWorktreeCommand, sendRuntimeCommand } from "@/server/runtime/commands";
import { isRuntimeConnected } from "@/server/runtime/connection";
import { noAgentDataRemovalSql } from "./agent-data-removal-state";
import { WORKSPACE_CLEAN_TIMEOUT_SECS } from "@/server/runtime/protocol";
import type { AppDb } from "@/server/db/client";
import { productionTaskEntityMutationBoundary } from "@/server/engine/user-signals";

const CLEAN_WORKTREE_ACK_TIMEOUT_MS = 30_000;
const WORKSPACE_CLEAN_SWEEP_LIMIT = 50;

/** The exact workspace owner a clean is claimed and settled against. */
export interface WorkspaceCleanOwner {
  agentId: number;
  runtimeId: string;
  worktreePath: string;
  executionGeneration: number;
  spawnIncarnationId: string | null;
}

/**
 * Whether `path` is an agent's scratch workspace,
 * `<repos>/agents/<agentId>/scratch`. The runtime's `CleanWorktree` admits only
 * paths under its pinned `worktrees` root and refuses this one.
 */
export function isScratchWorkspacePath(path: string, agentId: number): boolean {
  return path.endsWith(`/agents/${String(agentId)}/scratch`);
}

export type WorkspaceCleanOutcome = "cleaned" | "not_claimed" | "no_command" | "failed";

/**
 * Run the project's cleanup command in this agent's worktree, once.
 *
 * Returns rather than throws: every caller is on a path whose real work is
 * already done, and none of them should fail because a disk-hygiene command
 * did. `"not_claimed"` covers all the ordinary skips — another path got there
 * first, the tree was already cleaned for this spawn, the owner moved.
 *
 * The claim is one conditional UPDATE fenced on the whole owner identity. Two
 * paths racing therefore produce one command, and the loser's UPDATE simply
 * matches no row. Settlement re-checks that identity AND the claim id, so a
 * command still in flight when its agent is resurrected (which clears these
 * columns) or when its workspace moves to another runtime stamps nothing.
 *
 * The ack means the command STARTED, not that it finished: the runtime's WS
 * session handles commands one at a time, so it detaches the child rather than
 * stalling every other command on that runtime for the length of an `rm -rf`.
 * An attempt is therefore consumed at launch, and how the command exited is in
 * the runtime's log. That is the right trade for disk hygiene — the alternative
 * is a broken command re-launched on every sweep forever.
 *
 * A REFUSED send (runtime rejected the path, the agent turned out to be live)
 * releases the claim without stamping, because nothing ran: the sweeper will
 * come back to it, at most once per pass.
 */
export async function cleanAgentWorkspace(
  db: AppDb,
  owner: WorkspaceCleanOwner,
  opts: {
    commandId?: WireCommandId;
    authority?: SessionAuthority;
    admission?: SchedulerAdmissionHooks;
    now?: Date;
  } = {},
): Promise<WorkspaceCleanOutcome> {
  db = withSchedulerAdmission(db, opts.admission);
  try {
    if (owner.worktreePath.length === 0) return "not_claimed";
    // A refused send releases the claim, which leaves the workspace eligible for
    // every later pass.
    if (isScratchWorkspacePath(owner.worktreePath, owner.agentId)) return "not_claimed";
    if (!isRuntimeConnected(owner.runtimeId)) return "not_claimed";

    const [project] = await db
      .select({ cleanupCommand: projects.cleanupCommand, taskId: tasks.id })
      .from(agents)
      .innerJoin(tasks, eq(tasks.id, agents.taskId))
      .innerJoin(projects, eq(projects.id, tasks.projectId))
      .where(eq(agents.id, owner.agentId))
      .limit(1);
    const command = project?.cleanupCommand?.trim() ?? "";
    if (command === "" || project === undefined) return "no_command";
    const taskId = project.taskId;
    const boundary = productionTaskEntityMutationBoundary(db);

    // Checked before the claim: taking one against a runtime that cannot run
    // the command would park the tree behind a 15-minute TTL for nothing.

    const claimId = ulid();
    const staleBefore = new Date(
      (opts.now?.getTime() ?? Date.now()) - WORKSPACE_CLEAN_CLAIM_TTL_MS,
    );
    const claimed = await boundary.settle(
      db.transaction((tx) =>
        boundary.mutateInTransaction(tx, taskId, async (ownerTx) => {
          if (await readTaskExecutionPaused(ownerTx, { taskId, agentId: owner.agentId }))
            return { value: [], sources: [] };
          const rows = await ownerTx
            .update(agents)
            .set({
              workspaceCleanClaimId: claimId,
              workspaceCleanClaimedAt: opts.now ?? new Date(),
            })
            .where(
              and(
                ownerFence(owner),
                isNull(agents.workspaceCleanedAt),
                // A claim whose owner died mid-flight is reclaimable, otherwise one
                // crash would park the tree forever.
                or(
                  isNull(agents.workspaceCleanClaimId),
                  lt(agents.workspaceCleanClaimedAt, staleBefore),
                ),
              ),
            )
            .returning({ id: agents.id });
          // The three columns this function writes are sweeper bookkeeping. No
          // entity field, lazy slice or action reads any of them, so the boundary
          // is here for the task lock and declares nothing.
          return { value: rows, sources: [] };
        }),
      ),
      [taskId],
    );
    if (claimed.length === 0) return "not_claimed";

    try {
      await sendRuntimeCommand(
        owner.runtimeId,
        cleanWorktreeCommand({
          worktreePath: owner.worktreePath,
          command,
          expectedOwner: {
            agentId: String(owner.agentId),
            executionGeneration: owner.executionGeneration,
          },
          timeoutSecs: WORKSPACE_CLEAN_TIMEOUT_SECS,
        }),
        CLEAN_WORKTREE_ACK_TIMEOUT_MS,
        opts.authority,
        opts.commandId,
        undefined,
        Object.assign(
          async (dispatch: () => void) => {
            await db.transaction(async (tx) => {
              await tx
                .select({ id: tasks.id })
                .from(tasks)
                .where(eq(tasks.id, taskId))
                .for(TASK_ROW_LOCK);
              await tx
                .select({ id: taskStates.taskId })
                .from(taskStates)
                .where(eq(taskStates.taskId, taskId))
                .for("update");
              const [current] = await tx
                .select({ id: agents.id })
                .from(agents)
                .where(and(ownerFence(owner), eq(agents.workspaceCleanClaimId, claimId)))
                .for("update");
              if (!current) throw new Error("Workspace clean owner changed before send");
              if (await readTaskExecutionPaused(tx, { taskId, agentId: owner.agentId }))
                throw new TaskExecutionPausedBeforeDispatchError();
              await opts.admission?.beforeCommit?.(tx);
              dispatch();
            });
          },
          {
            policy: workspaceCleanDispatchPolicy.descriptor({
              owner,
              taskId,
              claimId,
              admission: opts.admission?.witness,
            }),
          },
        ),
      );
    } catch (error) {
      if (
        opts.admission &&
        (error instanceof WakeupLeaseLostError || error instanceof SessionSupersededError)
      )
        throw error;
      // Release, never stamp: the artifacts are still there. Fenced the same way
      // as the settle below, so a release cannot unclaim a newer attempt.
      await boundary.settle(
        db.transaction((tx) =>
          boundary.mutateInTransaction(tx, taskId, async (ownerTx) => {
            await ownerTx
              .update(agents)
              .set({ workspaceCleanClaimId: null, workspaceCleanClaimedAt: null })
              .where(and(ownerFence(owner), eq(agents.workspaceCleanClaimId, claimId)));
            return { value: undefined, sources: [] };
          }),
        ),
        [taskId],
      );
      if (error instanceof TaskExecutionPausedBeforeDispatchError) return "not_claimed";
      console.warn(
        `[workspace-clean] agent ${String(owner.agentId)}:`,
        error instanceof Error ? error.message : String(error),
      );
      return "failed";
    }

    await boundary.settle(
      db.transaction((tx) =>
        boundary.mutateInTransaction(tx, taskId, async (ownerTx) => {
          await ownerTx
            .update(agents)
            .set({
              workspaceCleanedAt: opts.now ?? new Date(),
              workspaceCleanClaimId: null,
              workspaceCleanClaimedAt: null,
            })
            .where(and(ownerFence(owner), eq(agents.workspaceCleanClaimId, claimId)));
          return { value: undefined, sources: [] };
        }),
      ),
      [taskId],
    );
    return "cleaned";
  } catch (error) {
    if (
      opts.admission &&
      (error instanceof WakeupLeaseLostError || error instanceof SessionSupersededError)
    )
      throw error;
    console.warn(
      `[workspace-clean] agent ${String(owner.agentId)}:`,
      error instanceof Error ? error.message : String(error),
    );
    return "failed";
  }
}

/**
 * Every column that says "this row is still the workspace the clean was claimed
 * against". A respawn moves the generation and incarnation, a reopen blanks the
 * path, a takeover moves the runtime — any of them and the settle matches
 * nothing, which is the point.
 */
function ownerFence(owner: WorkspaceCleanOwner) {
  return and(
    eq(agents.id, owner.agentId),
    eq(agents.runtimeId, owner.runtimeId),
    eq(agents.worktreePath, owner.worktreePath),
    eq(agents.executionGeneration, owner.executionGeneration),
    owner.spawnIncarnationId === null
      ? isNull(agents.turnIncarnationId)
      : eq(agents.turnIncarnationId, owner.spawnIncarnationId),
  );
}

/**
 * Resolve the owner from an agent row and clean it, when the row says the agent
 * is done with its directory. The shape the stop paths use, where all they hold
 * is the row they just stopped.
 */
export async function cleanWorkspaceForStoppedAgent(
  db: AppDb,
  agent: typeof agents.$inferSelect,
  opts: { commandId?: WireCommandId } = {},
): Promise<WorkspaceCleanOutcome> {
  if (agent.runtimeId === null || agent.worktreePath === "") return "not_claimed";
  return cleanAgentWorkspace(
    db,
    {
      agentId: agent.id,
      runtimeId: agent.runtimeId,
      worktreePath: agent.worktreePath,
      executionGeneration: agent.executionGeneration,
      spawnIncarnationId: agent.turnIncarnationId,
    },
    opts,
  );
}

/**
 * Re-read one agent and clean its worktree if the row now says it is done with
 * it. The shape the post-commit signal handlers use: they know a stop was just
 * sent, not what the row ended up looking like, and the answer has to come from
 * the durable state rather than from which branch sent the stop.
 */
export async function cleanWorkspaceIfRetired(
  db: AppDb,
  agentId: number,
  opts: { commandId?: WireCommandId } = {},
): Promise<WorkspaceCleanOutcome> {
  const [row] = await db
    .select({ agent: agents, phase: taskStates.phase })
    .from(agents)
    .leftJoin(taskStates, eq(taskStates.taskId, agents.taskId))
    .where(eq(agents.id, agentId))
    .limit(1);
  if (row === undefined) return "not_claimed";
  const retired = agentWorkspaceIsRetired({
    state: row.agent.state,
    shutdownRequestedAt: row.agent.shutdownRequestedAt,
    stopReason: row.agent.stopReason,
    taskClosed: row.phase === "closed",
    validatorRecycleStopConfirmedAt: row.agent.validatorRecycleStopConfirmedAt,
    lastSpawnAt: row.agent.lastSpawnAt,
  });
  if (!retired) return "not_claimed";
  return cleanWorkspaceForStoppedAgent(db, row.agent, opts);
}

/** Cleanup commands keep the checkout; select retired owners from the database, not disk. */
export async function cleanRetiredRuntimeWorkspaces(
  db: AppDb,
  runtimeId: string,
  opts: { authority: SessionAuthority; admission: SchedulerAdmissionHooks; now: Date },
): Promise<void> {
  const staleBefore = new Date(opts.now.getTime() - WORKSPACE_CLEAN_CLAIM_TTL_MS);
  const candidates = await db
    .select({
      agentId: agents.id,
      worktreePath: agents.worktreePath,
      executionGeneration: agents.executionGeneration,
      spawnIncarnationId: agents.turnIncarnationId,
    })
    .from(agents)
    .innerJoin(tasks, eq(tasks.id, agents.taskId))
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
    .where(
      and(
        eq(agents.runtimeId, runtimeId),
        sql`${agents.state} IN ('unknown','errored')`,
        sql`${agents.worktreePath} <> '' AND right(${agents.worktreePath}, length('/agents/' || ${agents.id}::text || '/scratch')) <> '/agents/' || ${agents.id}::text || '/scratch'`,
        sql`btrim(${projects.cleanupCommand}) <> ''`,
        isNull(agents.workspaceCleanedAt),
        or(isNull(agents.workspaceCleanClaimId), lt(agents.workspaceCleanClaimedAt, staleBefore)),
        or(
          eq(taskStates.phase, "closed"),
          sql`${agents.shutdownRequestedAt} IS NOT NULL`,
          eq(agents.stopReason, RETIRED_STOP_REASON),
          and(
            eq(agents.state, "unknown"),
            sql`${agents.validatorRecycleStopConfirmedAt} IS NOT NULL AND
            (${agents.lastSpawnAt} IS NULL OR ${agents.lastSpawnAt} <= ${agents.validatorRecycleStopConfirmedAt})`,
          ),
        ),
        noAgentDataRemovalSql(runtimeId, sql`${agents.id}`),
      ),
    )
    .orderBy(asc(agents.id))
    .limit(WORKSPACE_CLEAN_SWEEP_LIMIT);
  for (const owner of candidates) {
    await cleanAgentWorkspace(db, { ...owner, runtimeId }, opts);
  }
}

const workspaceCleanDispatchPolicy = defineDispatchPolicy(
  "workspace-clean",
  z.object({
    owner: z.object({
      agentId: z.number().int(),
      runtimeId: z.string(),
      worktreePath: z.string(),
      executionGeneration: z.number().int(),
      spawnIncarnationId: z.string().nullable(),
    }),
    taskId: z.string(),
    claimId: z.string(),
    admission: schedulerAdmissionSchema.optional(),
  }),
  async (context, { owner, taskId, claimId, admission: witness }, dispatch) => {
    const admission = witness ? schedulerAdmissionFromWitness(context.db, witness) : undefined;
    const db = withSchedulerAdmission(context.db, admission);

    await db.transaction(async (tx) => {
      await tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, taskId)).for(TASK_ROW_LOCK);
      await tx
        .select({ id: taskStates.taskId })
        .from(taskStates)
        .where(eq(taskStates.taskId, taskId))
        .for("update");
      const [current] = await tx
        .select({ id: agents.id })
        .from(agents)
        .where(and(ownerFence(owner), eq(agents.workspaceCleanClaimId, claimId)))
        .for("update");
      if (!current) throw new Error("Workspace clean owner changed before send");
      if (await readTaskExecutionPaused(tx, { taskId, agentId: owner.agentId }))
        throw new TaskExecutionPausedBeforeDispatchError();
      await admission?.beforeCommit?.(tx);
      dispatch?.();
    });
  },
);
