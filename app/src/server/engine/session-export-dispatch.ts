import { AgentDataRemovalPendingError, removalPending } from "./agent-data-removal-state";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { agents, tasks } from "@/server/db/schema";
import { EXECUTION_REPO_INVALIDATED } from "@/server/engine/agent-execution-repo";
import { isScratchWorkspacePath } from "@/server/engine/workspace-clean";
import {
  executionGitRepository,
  sameVerifiedGitRepository,
  verifiedGitRepositorySchema,
} from "@/server/git/verified-repository-owner";
import { runtimeAdapterTypeSchema } from "@/server/runtime/protocol";
import { defineDispatchPolicy } from "@/server/runtime/dispatch-policy";
import { SessionSupersededError } from "@/server/runtime/session-superseded-error";
type ExportAgent = typeof agents.$inferSelect;

/** No project defaults: an unverified Git locator cannot authorize an export. */
export function sessionExportCheckout(agent: ExportAgent) {
  if (agent.errorType === EXECUTION_REPO_INVALIDATED) return null;
  const snapshot = agent.executionRepo;
  const repository = executionGitRepository(snapshot);
  const scratch =
    snapshot?.kind === "scratch" ||
    (snapshot === null && isScratchWorkspacePath(agent.worktreePath, agent.id));
  if (!repository && !scratch) return null;
  return { repository, executionProjectId: agent.executionProjectId };
}

export const sessionExportDispatchPolicy = defineDispatchPolicy(
  "session-export",
  z.strictObject({
    agentId: z.number().int().positive(),
    taskId: z.string(),
    projectId: z.string(),
    runtimeId: z.string(),
    sessionId: z.string().nullable(),
    adapter: runtimeAdapterTypeSchema,
    executionGeneration: z.number().int().nonnegative(),
    spawnIncarnationId: z.string().nullable(),
    executionProjectId: z.string().nullable(),
    repository: verifiedGitRepositorySchema.nullable(),
    worktreePath: z.string(),
  }),
  async ({ db, authority }, expected, dispatch) => {
    if (authority.runtimeId !== expected.runtimeId) throw new SessionSupersededError();
    const sent = await authority.runFenced(db, async (tx) => {
      const [task] = await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(and(eq(tasks.id, expected.taskId), eq(tasks.projectId, expected.projectId)))
        .for("share");
      if (!task) return false;
      const [current] = await tx
        .select()
        .from(agents)
        .where(and(eq(agents.id, expected.agentId), eq(agents.taskId, task.id)))
        .for("share");
      if (
        !current ||
        current.runtimeId !== expected.runtimeId ||
        current.sessionProvisional ||
        current.sessionId !== expected.sessionId ||
        current.agentConfig.type !== expected.adapter ||
        current.executionGeneration !== expected.executionGeneration ||
        current.turnIncarnationId !== expected.spawnIncarnationId ||
        current.worktreePath !== expected.worktreePath
      )
        return false;
      const removal = await removalPending(tx, expected.runtimeId, current.id);
      if (removal) throw new AgentDataRemovalPendingError(removal.lastError);
      const checkout = sessionExportCheckout(current);
      if (
        checkout === null ||
        checkout.executionProjectId !== expected.executionProjectId ||
        (expected.repository === null
          ? checkout.repository !== null
          : checkout.repository === null ||
            !sameVerifiedGitRepository(expected.repository, checkout.repository))
      )
        return false;
      dispatch?.();
      return true;
    });
    if (sent !== true) throw new SessionSupersededError();
  },
);
