import { and, eq } from "drizzle-orm";
import type { JsonObject } from "@/lib/json-value";
import { formatTaskRef } from "@/lib/unc-ref";
import { projects, tasks, users, workflows } from "@/server/db/schema";
import { legacyAgentExecutionSnapshot } from "@/server/engine/agent-execution-repo";
import { getCoordinatorAgentForTask } from "@/server/engine/coordinator";
import { hasRepo } from "@/server/engine/repo";
import { formatUserWire } from "@/server/ids/wire";
import type { Tx } from "@/server/task-state/tx";
import type { RoutingTask } from "./registry";
import { RoutingRetry } from "./settlement-errors";

/** Only for a resolved, authority-scoped destination. Live callers hold its task lock. */
export async function readRoutingTaskSnapshot(tx: Tx, task: RoutingTask): Promise<JsonObject> {
  const [row] = await tx
    .select({
      projectSlug: projects.slug,
      repoUrl: projects.repoUrl,
      defaultBranch: projects.defaultBranch,
      gitProvider: projects.gitProvider,
      user: users.name,
      workflow: workflows.name,
    })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .innerJoin(users, eq(users.id, tasks.createdBy))
    .leftJoin(
      workflows,
      and(eq(workflows.id, tasks.workflowId), eq(workflows.projectId, tasks.projectId)),
    )
    .where(and(eq(tasks.id, task.id), eq(tasks.projectId, task.projectId)))
    .limit(1);
  if (!row) throw new RoutingRetry("owner_changed");
  const coordinator = await getCoordinatorAgentForTask(tx, task.id);
  const executionRepo = coordinator?.branchName
    ? (coordinator.executionRepo ?? (await legacyAgentExecutionSnapshot(tx, task.id)))
    : null;
  const baseBranch = task.baseBranch ?? (hasRepo(row) ? row.defaultBranch : null);
  return {
    id: task.number,
    ref: formatTaskRef(row.projectSlug, task.number),
    title: task.title,
    kind: task.kind,
    source: task.source,
    ...(coordinator?.branchName && executionRepo?.kind === "git" && !executionRepo.readOnly
      ? { branch: coordinator.branchName }
      : {}),
    ...(baseBranch !== null ? { baseBranch } : {}),
    user: formatUserWire(row.user),
    ...(row.workflow !== null ? { workflow: row.workflow } : {}),
  };
}
