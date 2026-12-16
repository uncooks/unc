import { and, eq } from "drizzle-orm";
import { tasks } from "@/server/db/schema";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import type { Tx } from "@/server/task-state/tx";
import type { RoutingTask } from "./registry";
import { resolveCodeOwnership, type CodeOwnershipInput } from "./code-ownership";
import { attachTaskChannel, type TaskChannelAttachmentProof } from "./channels";
import { RoutingRefusal, RoutingRetry } from "./settlement";

/** Addressed owner delivery uses a fenced head check and atomic continuation attachment. */
export async function attachTaskPullRequest(
  tx: Tx,
  input: {
    task: RoutingTask;
    connection: Pick<
      CodeOwnershipInput,
      "accountId" | "provider" | "host" | "repoId" | "repoUrl" | "remoteMode"
    >;
    prNumber: number;
    headSha: string;
    branch?: string;
    livePullRequestHead?: CodeOwnershipInput["livePullRequestHead"];
    requireConfirmedPush?: boolean;
    expectedPushOwner?: CodeOwnershipInput["expectedPushOwner"];
    attachmentProof: TaskChannelAttachmentProof;
    taskAlreadyLocked?: boolean;
  },
) {
  let task = input.task;
  if (!input.taskAlreadyLocked) {
    const [locked] = await tx
      .select()
      .from(tasks)
      .where(and(eq(tasks.id, input.task.id), eq(tasks.projectId, input.task.projectId)))
      .for(TASK_ROW_LOCK)
      .limit(1);
    if (!locked) throw new RoutingRetry("owner_changed");
    task = locked;
  }
  const owner = await resolveCodeOwnership(tx, {
    ...input.connection,
    pullRequestNumber: input.prNumber,
    headSha: input.headSha,
    branch: input.branch,
    livePullRequestHead: input.livePullRequestHead,
    requireConfirmedPush: input.requireConfirmedPush,
    expectedPushOwner: input.expectedPushOwner,
  });
  if (owner.kind === "ambiguous" || owner.kind === "stale") throw new RoutingRefusal(owner.reason);
  if (owner.kind !== "owner" || owner.taskId !== task.id) throw new RoutingRetry("owner_changed");
  const attached = await attachTaskChannel(tx, input.attachmentProof, { side: false });
  if (attached.conversationClaimed) throw new RoutingRefusal("conversation_claimed");
  return attached;
}
