import type { AppDb } from "@/server/db/client";
import type { AgentConfig } from "@/server/db/json-types";
import type { tasks, workflows, roles } from "@/server/db/schema";
import { resolveGoalChildCoordinatorConfig } from "./goal-child-workflows";

/** Goal-child pin, task override, workflow override, then the role default. */
export async function resolveCoordinatorStartConfig(
  db: AppDb,
  task: typeof tasks.$inferSelect,
  workflow: typeof workflows.$inferSelect,
  coordinatorRole: typeof roles.$inferSelect,
): Promise<AgentConfig> {
  return (
    (await resolveGoalChildCoordinatorConfig(db, task, workflow.coordinatorRoleId)) ??
    task.coordinatorAgentOverride ??
    workflow.agentOverrides?.[workflow.coordinatorRoleId] ??
    coordinatorRole.agent
  );
}
