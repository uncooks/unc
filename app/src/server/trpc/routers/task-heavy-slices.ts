import { taskLinkMetadata } from "@/server/git/task-repository-metadata";
import {
  ROLLOVER_REPOSITORY_ERROR,
  activeConversationBranchRollover,
} from "@/server/engine/results/conversation-branch-rollover-query";
import type { AppDb } from "@/server/db/client";
import type { Tx } from "@/server/task-state/tx";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { historicalCommitCandidates } from "@/server/git/source-authority";
import { withDbRetry } from "@/server/db/retry";
import { disableTransactionJit } from "@/server/db/jit";
import { taskVisibleToUserSql } from "@/server/db/task-visibility";
import { TRPCError } from "@trpc/server";
import { and, eq, getColumns } from "drizzle-orm";
import { z } from "zod";
import { plans, taskPlanCycleClaims, taskStates, tasks } from "@/server/db/schema";
import {
  resolveAgentSliceRows,
  resolveAllWorkflows,
  resolveArtifacts,
  resolveGoalChildExecution,
  resolveTaskChildren,
  resolvePlanSummaries,
  resolvePreviousPlan,
  resolveRoles,
  resolveTodos,
  resolvePendingUserQuestion,
  resolvePrStatuses,
  resolveRuntime,
  resolveUsageBundle,
  resolveValidationState,
  taskClientColumns,
} from "@/server/engine/task-views";
import { loadTaskResultViews } from "@/server/engine/results/task-view";
import { withProjectReadSnapshot } from "@/server/trpc/access";
import { router } from "@/server/trpc/init";
import { taskProtectedProcedure as protectedProcedure } from "@/server/trpc/task-procedure";
import { storedTaskPresentationSelect } from "@/server/task-state/presentation-read";
import { resolveBrowserValidationGate } from "@/server/engine/browser-validation-gate";
import { resolveTaskMetaSlice } from "@/server/engine/task-meta-view";
import { resolveTaskUncover } from "@/server/engine/task-uncover-view";
import { resolveTaskDocuments } from "@/server/engine/task-documents-view";
import { listJoinableRoles } from "@/server/engine/task-colleagues";
import { resolveAgentCommandAttempts } from "@/server/engine/agent-command-attempts";

const inputSchema = z.object({
  projectId: z.string().min(1),
  taskId: z.string().min(1),
});

/**
 * Slices read through one repeatable-read snapshot and write nothing, so a
 * row lock adds no consistency. A locking read in that snapshot also fails
 * with 40001 when a task writer commits after the snapshot began.
 */
const SNAPSHOT_READ = { lockRows: false } as const;

async function readVisibleTask(
  db: AppDbOrTx,
  userId: string,
  projectId: string,
  taskId: string,
): Promise<{
  id: string;
  projectId: string;
  kind: typeof tasks.$inferSelect.kind;
  remoteId: string | null;
  cardChangeSeq: number;
  createdBy: string | null;
}> {
  const [task] = await db
    .select({
      id: tasks.id,
      projectId: tasks.projectId,
      kind: tasks.kind,
      remoteId: tasks.remoteId,
      cardChangeSeq: tasks.cardChangeSeq,
      createdBy: tasks.createdBy,
    })
    .from(tasks)
    .where(and(eq(tasks.id, taskId), eq(tasks.projectId, projectId), taskVisibleToUserSql(userId)))
    .limit(1);
  if (!task || task.cardChangeSeq === null) {
    throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
  }
  return { ...task, cardChangeSeq: task.cardChangeSeq };
}

function withTaskSnapshot<T>(
  ctx: { db: AppDb; session: { user: { id: string } } },
  input: z.infer<typeof inputSchema>,
  read: (tx: AppDb & Tx, task: Awaited<ReturnType<typeof readVisibleTask>>) => Promise<T> | T,
): Promise<T> {
  const userId = ctx.session.user.id;
  return withProjectReadSnapshot(ctx.db, userId, input.projectId, async (tx) => {
    const task = await readVisibleTask(tx, userId, input.projectId, input.taskId);
    return read(tx as AppDb & Tx, task);
  });
}

/**
 * Large task-detail reads live behind separate query keys. Every answer names
 * the committed task-card version observed in the same repeatable-read
 * transaction as its rows. That version is an answer, not a request: the client
 * feeds it to the entity cache, which heals the resident task when a slice
 * reads ahead of it. It is deliberately absent from the query key, so a slice
 * refetches when a change frame names it and not on every version bump.
 */
export const taskHeavySlicesRouter = router({
  planSlice: protectedProcedure.input(inputSchema).query(async ({ ctx, input }) =>
    withTaskSnapshot(ctx, input, async (tx, task) => {
      const [owner] = await tx
        .select({ currentPlanId: storedTaskPresentationSelect.planOwnerId })
        .from(tasks)
        .leftJoin(taskStates, eq(taskStates.taskId, tasks.id))
        .where(and(eq(tasks.id, input.taskId), taskVisibleToUserSql(ctx.session.user.id)))
        .limit(1);
      const [currentPlan] = owner?.currentPlanId
        ? await tx
            .select({ ...getColumns(plans), number: taskPlanCycleClaims.number })
            .from(plans)
            .innerJoin(
              taskPlanCycleClaims,
              and(
                eq(taskPlanCycleClaims.taskId, plans.taskId),
                eq(taskPlanCycleClaims.cycle, plans.cycle),
              ),
            )
            .where(and(eq(plans.taskId, input.taskId), eq(plans.id, owner.currentPlanId)))
            .limit(1)
        : [];
      const pendingPlan = currentPlan?.approvalStatus === "pending" ? currentPlan : null;
      const previousPlan =
        currentPlan && currentPlan.approvalStatus !== "pending"
          ? currentPlan
          : await resolvePreviousPlan(tx, input.taskId);
      return {
        viewVersion: task.cardChangeSeq,
        plans: await resolvePlanSummaries(tx, input.taskId),
        pendingPlan,
        previousPlan,
      };
    }),
  ),

  todoSlice: protectedProcedure.input(inputSchema).query(async ({ ctx, input }) =>
    withDbRetry(() =>
      withTaskSnapshot(ctx, input, async (tx, task) => {
        const todos = await resolveTodos(tx, input.taskId);
        const pendingUserQuestion = await resolvePendingUserQuestion(tx, input.taskId);
        return { viewVersion: task.cardChangeSeq, todos, pendingUserQuestion };
      }),
    ),
  ),

  resultSlice: protectedProcedure.input(inputSchema).query(async ({ ctx, input }) =>
    withDbRetry(() =>
      withTaskSnapshot(ctx, input, async (tx, task) => {
        return {
          viewVersion: task.cardChangeSeq,
          ...(await loadTaskResultViews(tx, input.taskId, { userId: ctx.session.user.id })),
        };
      }),
    ),
  ),

  artifactSlice: protectedProcedure.input(inputSchema).query(async ({ ctx, input }) => {
    return withDbRetry(() =>
      withTaskSnapshot(ctx, input, async (tx, task) => {
        return {
          viewVersion: task.cardChangeSeq,
          remoteId: task.remoteId,
          commitCandidates: task.remoteId
            ? await historicalCommitCandidates(tx, { ...input, remoteId: task.remoteId })
            : [],
          artifacts: await resolveArtifacts(tx, input.taskId, ctx.session.user.id),
          prEventStatuses: await resolvePrStatuses(tx, input.taskId),
        };
      }),
    );
  }),

  agentSlice: protectedProcedure.input(inputSchema).query(async ({ ctx, input }) =>
    withTaskSnapshot(ctx, input, async (tx, task) => {
      const agents = await resolveAgentSliceRows(tx, input.taskId);
      const usage = await resolveUsageBundle(tx, input.taskId);
      const goalChildExecution =
        task.kind === "goal"
          ? await resolveGoalChildExecution(tx, input.taskId)
          : { runningMs: 0, openSince: [] };
      return {
        viewVersion: task.cardChangeSeq,
        agents,
        goalChildExecution,
        ...usage,
      };
    }),
  ),

  /** Project roles that can still join the task as colleagues. */
  joinableRolesSlice: protectedProcedure.input(inputSchema).query(async ({ ctx, input }) =>
    withTaskSnapshot(ctx, input, async (tx, task) => {
      return {
        viewVersion: task.cardChangeSeq,
        roles: await listJoinableRoles(tx, input.taskId, SNAPSHOT_READ),
      };
    }),
  ),

  /**
   * Evidence for the browser's pending agent commands, keyed by the attempt ids
   * their outcomes named. The client mounts it only while such a command is
   * outstanding.
   */
  agentCommandAttempts: protectedProcedure
    .input(inputSchema.extend({ attemptIds: z.array(z.string().min(1)).min(1).max(50) }))
    .query(async ({ ctx, input }) =>
      withTaskSnapshot(ctx, input, async (tx) => {
        return resolveAgentCommandAttempts(tx, input.taskId, input.attemptIds);
      }),
    ),

  validationSlice: protectedProcedure.input(inputSchema).query(async ({ ctx, input }) =>
    withTaskSnapshot(ctx, input, async (tx, task) => {
      const [taskRow] = await tx
        .select(taskClientColumns)
        .from(tasks)
        .where(and(eq(tasks.id, input.taskId), taskVisibleToUserSql(ctx.session.user.id)))
        .limit(1);
      if (!taskRow) throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
      const [owner] = await tx
        .select({ currentPlanId: storedTaskPresentationSelect.planOwnerId })
        .from(tasks)
        .leftJoin(taskStates, eq(taskStates.taskId, tasks.id))
        .where(and(eq(tasks.id, input.taskId), taskVisibleToUserSql(ctx.session.user.id)))
        .limit(1);
      const planId = owner?.currentPlanId ?? null;
      const validationState = await resolveValidationState(tx, taskRow);
      return {
        viewVersion: task.cardChangeSeq,
        ...validationState,
        browserValidationGates: {
          plan:
            planId === null
              ? null
              : {
                  planId,
                  gate: await resolveBrowserValidationGate(
                    tx,
                    { taskId: input.taskId, target: { targetKind: "plan", planId } },
                    SNAPSHOT_READ,
                  ),
                },
        },
      };
    }),
  ),

  taskMetaSlice: protectedProcedure.input(inputSchema).query(async ({ ctx, input }) =>
    withTaskSnapshot(ctx, input, async (tx, task) => {
      const [taskRow] = await tx
        .select({
          ...taskClientColumns,
          codeTarget: tasks.codeTarget,
          coordinatorAgentOverride: tasks.coordinatorAgentOverride,
        })
        .from(tasks)
        .where(and(eq(tasks.id, input.taskId), taskVisibleToUserSql(ctx.session.user.id)))
        .limit(1);
      if (!taskRow) throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
      const { coordinatorAgentOverride, ...clientRow } = taskRow;
      const rollover = await activeConversationBranchRollover(tx, input.taskId);
      return {
        repository: await taskLinkMetadata(tx, { ...clientRow, remoteId: task.remoteId }),
        rolloverRefusal:
          rollover?.state === "dead" && rollover.lastError === ROLLOVER_REPOSITORY_ERROR
            ? ROLLOVER_REPOSITORY_ERROR
            : null,
        viewVersion: task.cardChangeSeq,
        ...(await resolveTaskMetaSlice(tx, clientRow, coordinatorAgentOverride)),
      };
    }),
  ),

  runtimeSlice: protectedProcedure.input(inputSchema).query(async ({ ctx, input }) =>
    withTaskSnapshot(ctx, input, async (tx, task) => {
      const [row] = await tx
        .select({ runtimeId: tasks.runtimeId })
        .from(tasks)
        .where(and(eq(tasks.id, input.taskId), taskVisibleToUserSql(ctx.session.user.id)))
        .limit(1);
      return {
        viewVersion: task.cardChangeSeq,
        runtime: await resolveRuntime(tx, row?.runtimeId ?? null, input.projectId),
      };
    }),
  ),

  goalSlice: protectedProcedure
    .input(inputSchema)
    .query(async ({ ctx, input }) =>
      withTaskSnapshot(ctx, input, (_tx, task) => ({ viewVersion: task.cardChangeSeq })),
    ),

  documentsSlice: protectedProcedure.input(inputSchema).query(async ({ ctx, input }) =>
    withTaskSnapshot(ctx, input, async (tx, task) => {
      const documents = await resolveTaskDocuments(tx, {
        userId: ctx.session.user.id,
        projectId: input.projectId,
        taskId: input.taskId,
      });
      if (documents === null) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
      }
      return { viewVersion: task.cardChangeSeq, ...documents };
    }),
  ),

  uncoverSlice: protectedProcedure.input(inputSchema).query(async ({ ctx, input }) =>
    withTaskSnapshot(ctx, input, async (tx, task) => {
      const userId = ctx.session.user.id;
      return {
        viewVersion: task.cardChangeSeq,
        rows: await resolveTaskUncover(tx, task.id, task.createdBy === userId),
      };
    }),
  ),

  projectSetupSlice: protectedProcedure.input(inputSchema).query(async ({ ctx, input }) =>
    withTaskSnapshot(ctx, input, async (tx, task) => {
      const workflowList = await resolveAllWorkflows(tx, input.projectId);
      const roles = await resolveRoles(tx, input.projectId);
      return { viewVersion: task.cardChangeSeq, workflowList, roles };
    }),
  ),

  childrenSlice: protectedProcedure.input(inputSchema).query(async ({ ctx, input }) =>
    withDbRetry(() =>
      withTaskSnapshot(ctx, input, async (tx, task) => {
        await disableTransactionJit(tx);
        const children = await resolveTaskChildren(tx, task, ctx.session.user.id);
        return { viewVersion: task.cardChangeSeq, ...children };
      }),
    ),
  ),
});
