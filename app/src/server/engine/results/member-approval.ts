import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import type { AppDb } from "@/server/db/client";
import type { Tx } from "@/server/task-state/tx";
import {
  resultAttemptMemberApprovals,
  resultAttempts,
  taskResults,
  tasks,
  projects,
  members,
} from "@/server/db/schema";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { McpToolError } from "../delivery";
import { acquireGoalChildEntry, assertGoalChildEntry } from "../goal-child-entry";
import { requiresGoalChildMemberApproval } from "../child-routing";
import { resolveTaskState } from "@/server/task-state/resolve";
import { lockTaskCardMutation, recordTaskCardUpsert } from "@/server/task-state/card-publication";
import {
  browserCommandMetadata,
  recordBrowserCommandAdmission,
} from "@/server/task-state/browser-command-context";
import { armResultNotice } from "@/server/integrations/outbound/result-notices";
import {
  productionTaskEntityMutationBoundary,
  publishCommittedTaskMutation,
} from "../user-signals";
import { armChildStatusNotice } from "../child-status-notice";
import { memberApprovalRequestHash } from "./member-approval-identity";
import type { AcceptResultAsMemberInput } from "./member-decision";
import type { ResultReviewTransaction } from "./review";

export interface ResultMemberApprovalOutcome {
  approved: true;
  approvalId: string;
  attemptId: string;
  replayed: boolean;
}

/** Insert-only approval gate shared by the goalie preflight and final-lock writer. */
export async function assertGoalChildMemberApproval(
  db: AppDb | Tx,
  task: Pick<typeof tasks.$inferSelect, "parentTaskId" | "goalTaskId" | "userManaged">,
  attemptId: string,
): Promise<void> {
  if (!requiresGoalChildMemberApproval(task)) return;
  const [approval] = await db
    .select({ id: resultAttemptMemberApprovals.id })
    .from(resultAttemptMemberApprovals)
    .where(
      and(
        eq(resultAttemptMemberApprovals.attemptId, attemptId),
        eq(resultAttemptMemberApprovals.parentTaskId, task.parentTaskId ?? ""),
      ),
    )
    .limit(1);
  if (approval) return;
  const [attempt] = await db
    .select({ number: resultAttempts.attemptNumber })
    .from(resultAttempts)
    .where(eq(resultAttempts.id, attemptId))
    .limit(1);
  throw new McpToolError(
    `user-managed child: waiting for member approval of attempt ${String(attempt?.number ?? "unknown")}`,
  );
}

/** No validation cancellation, writer stop, document publication or lifecycle acceptance. */
export async function approveResultAsMemberInTransaction(
  tx: Tx,
  input: AcceptResultAsMemberInput,
): Promise<ResultReviewTransaction<ResultMemberApprovalOutcome>> {
  if (
    input.action.kind !== "approve_deliverable" ||
    input.action.ownerKind !== "result" ||
    input.action.ownerId !== input.attemptId
  )
    throw new McpToolError("Expected exact Result approval action");
  if (input.documentPublication) throw new McpToolError("member approval cannot publish documents");
  const metadata = browserCommandMetadata(input.commandId);
  const [recorded] = await tx
    .select()
    .from(resultAttemptMemberApprovals)
    .where(
      and(
        eq(resultAttemptMemberApprovals.taskId, input.taskId),
        eq(resultAttemptMemberApprovals.actorUserId, input.actorUserId),
        eq(resultAttemptMemberApprovals.commandId, input.commandId),
      ),
    )
    .limit(1);
  if (recorded) {
    const hash = memberApprovalRequestHash({
      ...input,
      parentTaskId: recorded.parentTaskId,
      browserRequestHash: metadata?.requestHash,
    });
    if (
      recorded.requestHash !== hash ||
      recorded.attemptId !== input.attemptId ||
      recorded.resultId !== input.resultId
    )
      throw new McpToolError("command_id already belongs to a different Result approval");
    return {
      outcome: {
        approved: true,
        approvalId: recorded.id,
        attemptId: recorded.attemptId,
        replayed: true,
      },
      postcommit: [],
    };
  }
  const [discovered] = await tx.select().from(tasks).where(eq(tasks.id, input.taskId)).limit(1);
  if (!discovered || !requiresGoalChildMemberApproval(discovered))
    throw new McpToolError("this Result does not admit member approval");
  await acquireGoalChildEntry(tx, input.taskId, discovered.parentTaskId);
  const card = await lockTaskCardMutation(tx, {
    taskId: input.taskId,
    projectId: discovered.projectId,
    writerKind: "result",
  });
  const [task] = await tx
    .select()
    .from(tasks)
    .where(eq(tasks.id, input.taskId))
    .for(TASK_ROW_LOCK)
    .limit(1);
  if (
    !task ||
    task.parentTaskId !== discovered.parentTaskId ||
    !requiresGoalChildMemberApproval(task)
  )
    throw new McpToolError("Result approval parent changed");
  assertGoalChildEntry(tx, input.taskId, task.parentTaskId);
  const [concurrent] = await tx
    .select()
    .from(resultAttemptMemberApprovals)
    .where(
      and(
        eq(resultAttemptMemberApprovals.taskId, input.taskId),
        eq(resultAttemptMemberApprovals.actorUserId, input.actorUserId),
        eq(resultAttemptMemberApprovals.commandId, input.commandId),
      ),
    )
    .limit(1);
  if (concurrent) return approveResultAsMemberInTransaction(tx, input);
  const [membership] = await tx
    .select({ id: members.id })
    .from(projects)
    .innerJoin(
      members,
      and(eq(members.organizationId, projects.accountId), eq(members.userId, input.actorUserId)),
    )
    .where(eq(projects.id, task.projectId))
    .for("share", { of: members })
    .limit(1);
  if (!membership) throw new McpToolError("project membership is no longer active");
  const state = await resolveTaskState(tx, input.taskId);
  if (!state) throw new McpToolError("Result approval action is stale");
  if (
    !state.availableActions.some(
      (action) =>
        action.kind === "approve_deliverable" &&
        action.ownerKind === "result" &&
        action.ownerId === input.attemptId,
    )
  )
    throw new McpToolError("Result approval action is stale");
  const [row] = await tx
    .select({ attempt: resultAttempts, result: taskResults })
    .from(resultAttempts)
    .innerJoin(taskResults, eq(taskResults.id, resultAttempts.resultId))
    .where(
      and(
        eq(resultAttempts.id, input.attemptId),
        eq(resultAttempts.taskId, input.taskId),
        eq(resultAttempts.resultId, input.resultId),
      ),
    )
    .for("update")
    .limit(1);
  if (
    row?.attempt.state !== "submitted" ||
    row.result.state !== "open" ||
    row.result.currentAttemptId !== input.attemptId ||
    row.attempt.cycle !== state.cycle
  )
    throw new McpToolError("Result approval attempt is stale");
  const parentTaskId = task.parentTaskId;
  if (!parentTaskId) throw new McpToolError("Result approval parent is missing");
  const requestHash = memberApprovalRequestHash({
    ...input,
    parentTaskId,
    browserRequestHash: metadata?.requestHash,
  });
  const id = ulid();
  const mutation = await productionTaskEntityMutationBoundary().mutateInTransaction(
    tx,
    task.id,
    async (ownerTx) => {
      const [inserted] = await ownerTx
        .insert(resultAttemptMemberApprovals)
        .values({
          id,
          projectId: task.projectId,
          taskId: task.id,
          resultId: input.resultId,
          attemptId: input.attemptId,
          parentTaskId,
          actorUserId: input.actorUserId,
          commandId: input.commandId,
          requestHash,
        })
        .returning();
      if (!inserted) throw new McpToolError("Result approval was not recorded");
      recordBrowserCommandAdmission(metadata);
      await armChildStatusNotice(ownerTx, {
        childId: task.id,
        child: task,
        status: "member_approved",
        discriminator: input.attemptId,
      });
      await armResultNotice(ownerTx, { attemptId: input.attemptId });
      await recordTaskCardUpsert(ownerTx, card);
      return { value: undefined, sources: ["task_results"] };
    },
  );
  return {
    outcome: { approved: true, approvalId: id, attemptId: input.attemptId, replayed: false },
    postcommit: [
      async (db) => {
        const settlement = await productionTaskEntityMutationBoundary(db).settleForPublication(
          Promise.resolve({
            ...mutation,
            installs: mutation.installs.map((install) => ({ ...install, notificationDb: db })),
          }),
          [task.id],
        );
        await publishCommittedTaskMutation(db, {
          taskId: task.id,
          signals: [{ tag: "taskChanged" }, { tag: "taskListChanged" }],
          slices: ["results"],
          settlement,
        });
      },
    ],
  };
}
