import type { TaskOwnerMutation, TaskOwnerConflictDiff } from "./owner-mutations";

export class TaskOwnerMutationConflictError extends Error {
  constructor(
    readonly mutation: TaskOwnerMutation,
    readonly taskId: string,
    /** Which expected columns moved, when the owner row could be re-read. */
    readonly diff?: TaskOwnerConflictDiff | null,
  ) {
    const moved =
      diff?.kind === "cas_lost" && diff.diverged.length > 0
        ? ` (diverged: ${diff.diverged.join(", ")})`
        : "";
    super(
      `${mutation.ownerKind} owner ${String(mutation.ownerId)} changed before task ${taskId} could apply its mutation${moved}`,
    );
    this.name = "TaskOwnerMutationConflictError";
  }
}
