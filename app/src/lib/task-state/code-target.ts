import { taskLifecycleEventPayloadSchema } from "@/lib/lifecycle-events";
import type { EventPayloadJson, TaskCodeTarget } from "@/server/db/json-types";

interface CodeTargetTask {
  codeTarget: TaskCodeTarget | null;
}

export function isCodeTargetTask(
  task: CodeTargetTask,
): task is CodeTargetTask & { codeTarget: TaskCodeTarget } {
  return task.codeTarget !== null;
}

interface CodeTargetPushLease extends CodeTargetTask {
  codeTargetRemoteHeadSha: string | null;
  codeTargetAdoptFromSha: string | null;
  codeTargetPushRefusedAt: Date | null;
}

/** A confirmed checkout or push is the only authority for another remote push. */
export function codeTargetPushBlockedReason(
  task: CodeTargetPushLease,
): "code_target_push_blocked" | null {
  if (!isCodeTargetTask(task)) return null;
  return task.codeTargetRemoteHeadSha === null ||
    task.codeTargetAdoptFromSha !== null ||
    task.codeTargetPushRefusedAt !== null
    ? "code_target_push_blocked"
    : null;
}

/** Durable user-cancel authority; mutable task attention is not reopen evidence. */
export function isCodeTargetRecoveryCancel(payload: EventPayloadJson): boolean {
  const parsed = taskLifecycleEventPayloadSchema.safeParse(payload);
  return (
    parsed.success &&
    parsed.data.type === "TaskCancelled" &&
    parsed.data.cause === "user" &&
    parsed.data.codeTargetRecoveryReopen === true
  );
}
