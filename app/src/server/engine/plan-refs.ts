import { and, eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { plans, projects, taskPlanCycleClaims, tasks } from "@/server/db/schema";
import { formatPlanRevisionRef, parseUncRef } from "@/lib/unc-ref";
import { McpToolError } from "@/server/engine/delivery";
import { resolveTaskState } from "@/server/task-state/resolve";
import type { Tx } from "@/server/task-state/tx";

type Db = AppDb | Tx;

export async function formatPlanRevisionRefById(
  db: Db,
  input: { projectId: string; projectSlug: string; taskId: string; planId: string },
): Promise<string> {
  const [plan] = await db
    .select({ number: taskPlanCycleClaims.number, revision: plans.revision })
    .from(plans)
    .innerJoin(
      taskPlanCycleClaims,
      and(eq(taskPlanCycleClaims.taskId, plans.taskId), eq(taskPlanCycleClaims.cycle, plans.cycle)),
    )
    .where(
      and(
        eq(taskPlanCycleClaims.projectId, input.projectId),
        eq(plans.taskId, input.taskId),
        eq(plans.id, input.planId),
      ),
    )
    .limit(1);
  if (!plan) throw new McpToolError("current plan not found");
  return formatPlanRevisionRef(input.projectSlug, plan.number, plan.revision);
}

export async function resolveCurrentPlanRevisionRef(
  db: AppDb,
  input: {
    accountId: string;
    projectId: string;
    projectSlug: string;
    taskId: string;
    ref: string;
  },
): Promise<string> {
  const parsed = parseUncRef(input.ref);
  if (parsed?.kind !== "planRevision") {
    throw new McpToolError("current_plan must be a plan revision ref");
  }
  if (parsed.projectSlug !== input.projectSlug) {
    throw new McpToolError("current_plan is not in this project");
  }
  const [plan] = await db
    .select({ id: plans.id, taskId: plans.taskId, isCurrent: plans.isCurrent })
    .from(plans)
    .innerJoin(
      taskPlanCycleClaims,
      and(eq(taskPlanCycleClaims.taskId, plans.taskId), eq(taskPlanCycleClaims.cycle, plans.cycle)),
    )
    .innerJoin(
      tasks,
      and(eq(tasks.id, plans.taskId), eq(tasks.projectId, taskPlanCycleClaims.projectId)),
    )
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(
      and(
        eq(projects.accountId, input.accountId),
        eq(projects.id, input.projectId),
        eq(projects.slug, parsed.projectSlug),
        eq(taskPlanCycleClaims.number, parsed.planSequence),
        eq(plans.revision, parsed.revision),
      ),
    )
    .limit(1);
  if (!plan) throw new McpToolError("current_plan not found");
  if (plan.taskId !== input.taskId) {
    throw new McpToolError("current_plan names another task");
  }
  const state = await resolveTaskState(db, input.taskId);
  if (!plan.isCurrent || state?.currentPlanId !== plan.id) {
    throw new McpToolError("current_plan is not the current revision");
  }
  return plan.id;
}
