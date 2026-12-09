import { createHash } from "node:crypto";

export function memberApprovalRequestHash(input: {
  taskId: string;
  resultId: string;
  attemptId: string;
  parentTaskId: string;
  actorUserId: string;
  browserRequestHash?: string;
}): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        operation: "approve",
        taskId: input.taskId,
        resultId: input.resultId,
        attemptId: input.attemptId,
        parentTaskId: input.parentTaskId,
        actorUserId: input.actorUserId,
        browserRequestHash: input.browserRequestHash ?? null,
      }),
    )
    .digest("hex");
}
