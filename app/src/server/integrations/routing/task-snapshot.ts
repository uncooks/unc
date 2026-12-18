import { and, eq } from "drizzle-orm";
import type { JsonObject } from "@/lib/json-value";
import { formatTaskRef } from "@/lib/unc-ref";
import { projects, tasks, users, workflows } from "@/server/db/schema";
import { readTaskBinding } from "@/server/git/task-repository-metadata";
import { pinnedRepositoryMatchesSnapshot } from "@/server/git/task-repository";
import { getCoordinatorAgentForTask } from "@/server/engine/coordinator";
import { formatUserWire } from "@/server/ids/wire";
import type { Tx } from "@/server/task-state/tx";
import type { RoutingTask } from "./registry";
import { RoutingRetry } from "./settlement-errors";

/** Only for a resolved, authority-scoped destination. Live callers hold its task lock. */
export async function readRoutingTaskSnapshot(tx: Tx, task: RoutingTask): Promise<JsonObject> {
  const [row] = await tx
    .select({
      projectSlug: projects.slug,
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
  const executionRepo = coordinator?.executionRepo;
  const binding = await readTaskBinding(tx, task);
  const baseBranch =
    task.baseBranch ??
    (binding.kind === "legacy" && binding.hasRepository ? binding.summary.defaultBranch : null);
  const verified =
    binding.kind === "legacy" ||
    (binding.kind === "pinned" &&
      executionRepo &&
      pinnedRepositoryMatchesSnapshot(binding, executionRepo));
  return {
    id: task.number,
    ref: formatTaskRef(row.projectSlug, task.number),
    title: task.title,
    kind: task.kind,
    source: task.source,
    ...(verified &&
    coordinator?.branchName &&
    executionRepo?.kind === "git" &&
    !executionRepo.readOnly
      ? { branch: coordinator.branchName }
      : {}),
    ...(baseBranch !== null ? { baseBranch } : {}),
    user: formatUserWire(row.user),
    ...(row.workflow !== null ? { workflow: row.workflow } : {}),
  };
}
