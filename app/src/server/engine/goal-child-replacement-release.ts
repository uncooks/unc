import {
  pendingInputTerminalRemovalIdentity,
  terminallyRemovePendingInput,
} from "@/server/engine/pending-input-outbox";

import { armMemoryStageDiscard } from "./memory/stage-effects";
import { armTaskDataRetention } from "@/server/scheduler/due-work-producers";
import { and, asc, eq, inArray, like } from "drizzle-orm";
import { pendingAgentInputs, resultAttempts, tasks, validationFindings } from "@/server/db/schema";
import type { TaskOwnerMutation } from "@/server/task-state/owner-mutations";
import type { Tx } from "@/server/task-state/tx";

export interface UnconsumedReplacementRelease {
  ownerMutation: Extract<TaskOwnerMutation, { ownerKind: "task" }>;
  clearCarry: (tx: Tx, updatedAt: Date) => Promise<void>;
}

/**
 * Lock and prepare the release shared by every terminal close of an unconsumed
 * replacement. Callers put ownerMutation on the terminal command, then call
 * clearCarry after that command wins in the same transaction. The caller owns
 * the separate decision to acquire the failure archive marker.
 */
export async function prepareUnconsumedReplacementRelease(
  tx: Tx,
  input: {
    task: Pick<
      typeof tasks.$inferSelect,
      | "id"
      | "projectId"
      | "errorArchivedAt"
      | "initialAssignmentHandedOffAt"
      | "replacementSourceAttemptId"
    >;
    archivedAt: Date;
    archiveFailure?: boolean;
  },
): Promise<UnconsumedReplacementRelease | null> {
  const sourceAttemptId = input.task.replacementSourceAttemptId;
  if (sourceAttemptId === null || input.task.errorArchivedAt !== null) return null;

  const [sourceAttempt] = await tx
    .select({ id: resultAttempts.id, taskId: resultAttempts.taskId })
    .from(resultAttempts)
    .where(
      and(
        eq(resultAttempts.id, sourceAttemptId),
        eq(resultAttempts.projectId, input.task.projectId),
      ),
    )
    .for("update")
    .limit(1);
  if (!sourceAttempt) throw new Error("replacement source attempt owner changed before release");

  if (input.task.initialAssignmentHandedOffAt !== null) return null;

  const initialAssignments = await tx
    .select({
      id: pendingAgentInputs.id,
      deliveryAttemptId: pendingAgentInputs.deliveryAttemptId,
      sentSpawnIncarnationId: pendingAgentInputs.sentSpawnIncarnationId,
    })
    .from(pendingAgentInputs)
    .where(
      and(
        eq(pendingAgentInputs.taskId, input.task.id),
        like(pendingAgentInputs.notificationId, "first-start-assignment:%"),
      ),
    )
    .orderBy(asc(pendingAgentInputs.id))
    .for("update");

  const carriedFindings = await tx
    .select({ id: validationFindings.id })
    .from(validationFindings)
    .where(
      and(
        eq(validationFindings.projectId, input.task.projectId),
        eq(validationFindings.carriedToTaskId, input.task.id),
      ),
    )
    .orderBy(validationFindings.id)
    .for("update");
  const findingIds = carriedFindings.map((finding) => finding.id);

  return {
    ownerMutation: {
      ownerKind: "task",
      ownerId: null,
      expected: {
        ...(input.archiveFailure === false ? {} : { errorArchivedAt: null }),
        replacementSourceAttemptId: sourceAttemptId,
      },
      changes: {
        ...(input.archiveFailure === false ? {} : { errorArchivedAt: input.archivedAt }),
        replacementSourceAttemptId: null,
      },
    },
    clearCarry: async (writer, updatedAt) => {
      if (input.archiveFailure !== false)
        await armMemoryStageDiscard(writer, {
          taskId: input.task.id,
          stamp: { kind: "error_archived", stamp: input.archivedAt.toISOString() },
        });
      await armTaskDataRetention(writer, sourceAttempt.taskId);
      if (findingIds.length > 0) {
        const cleared = await writer
          .update(validationFindings)
          .set({ carriedToTaskId: null, updatedAt })
          .where(
            and(
              inArray(validationFindings.id, findingIds),
              eq(validationFindings.carriedToTaskId, input.task.id),
            ),
          )
          .returning({ id: validationFindings.id });
        if (cleared.length !== findingIds.length) {
          throw new Error("replacement finding carry owner changed before release");
        }
      }
      if (initialAssignments.length > 0) {
        for (const assignment of initialAssignments) {
          await terminallyRemovePendingInput(writer, {
            identity: pendingInputTerminalRemovalIdentity(assignment),
            reason: "task_terminal",
          });
        }
      }
    },
  };
}
