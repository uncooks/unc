import { and, eq, sql } from "drizzle-orm";
import { artifacts, gitPushRequests, tasks } from "@/server/db/schema";
import { lockProjectRow } from "@/server/engine/project-row-lock";
import type { ChatFailureStageOwner } from "@/server/engine/chat-failure-events";
import { getCoordinatorAgentForTask } from "@/server/engine/coordinator";
import { gitPushOwnerMatches } from "@/server/engine/git-push-requests";
import { ownsReachedGoalPush } from "@/server/engine/push";
import { loadGoalPublicationOwner } from "@/server/task-state/effects/goal-publication-owner";
import { readTaskLifecycleState } from "@/server/engine/task-lifecycle-state";

export async function lockPushChatFailureProject(
  tx: Parameters<ChatFailureStageOwner>[0],
  projectId: string,
  options: { noWait?: boolean } = {},
): Promise<void> {
  await lockProjectRow(tx, projectId, "share", options.noWait ? { nonWaiting: true } : {});
}

/** Called with the project and task locked by the effect settlement. */
export const pushChatFailureOwner: ChatFailureStageOwner = async (tx, effect, notice) => {
  const [task] = await tx.select().from(tasks).where(eq(tasks.id, effect.taskId)).limit(1);
  if (!task) return null;
  if (
    effect.effectKind === "goal_reached_publish" &&
    !(await ownsReachedGoalPush(tx, effect, task))
  )
    return null;
  if (notice.stage === "goal_push_start") {
    const coordinator = await getCoordinatorAgentForTask(tx, task.id);
    return { taskId: task.id, agentId: coordinator?.id ?? null };
  }
  if (notice.stage !== "push_pr" || !notice.pushId || task.codeTarget !== null) return null;
  const [push] = await tx
    .select()
    .from(gitPushRequests)
    .where(
      and(
        eq(gitPushRequests.id, notice.pushId),
        eq(gitPushRequests.taskId, task.id),
        eq(gitPushRequests.projectId, task.projectId),
        eq(gitPushRequests.ownerEffectId, effect.id),
        eq(gitPushRequests.state, "succeeded"),
      ),
    );
  if (!push || !(await gitPushOwnerMatches(tx, push, true))) return null;

  if (task.kind === "goal" && effect.effectKind !== "goal_reached_publish") {
    const state = await readTaskLifecycleState(tx, task.id);
    if (
      state?.phase !== "assess" ||
      state.cycle !== effect.originCycle ||
      (await loadGoalPublicationOwner(tx, task.id, state.cycle))
    )
      return null;
  }

  // Compare the stored times without JavaScript truncation.
  const [newerPush] = await tx
    .select({ id: gitPushRequests.id })
    .from(gitPushRequests)
    .where(
      and(
        eq(gitPushRequests.taskId, task.id),
        eq(gitPushRequests.branch, push.branch),
        eq(gitPushRequests.state, "succeeded"),
        sql`(${gitPushRequests.createdAt}, ${gitPushRequests.id}) >
      (select created_at, id from git_push_requests where id = ${push.id})`,
      ),
    )
    .limit(1);
  if (newerPush) return null;
  const [laterPr] = await tx
    .select({ id: artifacts.id })
    .from(artifacts)
    .where(
      and(
        eq(artifacts.taskId, task.id),
        eq(artifacts.type, "pr"),
        sql`${artifacts.refData}->>'headBranch' = ${push.branch}`,
        sql`${artifacts.createdAt} >
      (select completed_at from git_push_requests where id = ${push.id})`,
      ),
    )
    .limit(1);
  if (laterPr) return null;
  return { taskId: task.id, agentId: push.coordinatorAgentId };
};
