import {
  mountedMetadataMode,
  projectRepositoryMetadata,
} from "@/server/git/project-repository-metadata";
import { and, eq, inArray, isNull } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { projectLinks, tasks, workflows, type ValidationEffort } from "@/server/db/schema";
import { lockWorkflowForKind, type WorkflowKindDb } from "@/server/engine/workflow-kind";
import { workflowsWithDefaultValidator } from "@/server/engine/validator-selection";
import type { AgentConfig, WorkerAgentOverrides } from "@/server/db/json-types";
import { parseChildConfigKey } from "@/lib/child-workflow-keys";

/**
 * A goal task limits which non-goal workflows its goalie may use for children,
 * AND pins a coordinator + per-worker-role `AgentConfig` for each allowed
 * workflow's children. The allow-list + configs are stored on the goal task's
 * `workerAgentOverrides` jsonb column, REUSING the same field a regular task uses
 * for its own per-worker-role overrides — no new column/migration.
 *
 * Two key-namespaces coexist in that one flat `Record<string, AgentConfig>`:
 * - **Plain role-id keys** — the goal workflow's OWN worker (validator) overrides,
 *   exactly like a regular task.
 * - **Composite `"<workflowId>:<roleId>"` keys** — the child-workflow allow-list:
 *   presence of any composite key with a given workflow-id prefix marks that
 *   non-goal workflow as allowed; the value is the config that workflow's child
 *   spawns that role with (its coordinator role id, or one of its worker roles).
 *
 * Role ids and workflow ids are ULIDs and never contain ":", so the two
 * namespaces are unambiguous. A checked workflow always stores at least its
 * coordinator composite key (the allow marker), so the allowed set is derivable
 * from the keys alone.
 */

/** Per-child-workflow config: role id → the AgentConfig that role spawns with. */
export type ChildWorkflowConfig = Record<string, AgentConfig>;

/**
 * Resolve a goal's or collab's child-workflow policy for one target project
 * from the parent's `workerAgentOverrides`:
 * - `null` when UNRESTRICTED for that project — no composite key matches an
 *   eligible workflow there (the pristine "all allowed" default). Children may
 *   use any eligible workflow with role defaults.
 * - otherwise a `Map<workflowId, ChildWorkflowConfig>` of the explicitly
 *   allowed child workflows in that project and the per-role config each child
 *   spawns with.
 *
 * A goal's children are standard workflows of its own project. A collab's
 * children are standard or goal workflows of its own project or a directly
 * linked one, so its single key map holds one independent policy per project.
 */
export async function resolveChildWorkflowPolicy(
  db: AppDbOrTx,
  parent: {
    kind: "goal" | "collab";
    projectId: string;
    workerAgentOverrides: WorkerAgentOverrides | null;
  },
  targetProjectId: string = parent.projectId,
): Promise<Map<string, ChildWorkflowConfig> | null> {
  const overrides = parent.workerAgentOverrides;
  if (!overrides) return null;
  if (parent.kind === "goal" && targetProjectId !== parent.projectId) return null;

  const byWorkflow = new Map<string, ChildWorkflowConfig>();
  for (const [key, cfg] of Object.entries(overrides)) {
    const parsed = parseChildConfigKey(key);
    if (!parsed) continue; // plain role-id key = the parent's own worker override
    const existing = byWorkflow.get(parsed.workflowId);
    if (existing) existing[parsed.roleId] = cfg;
    else byWorkflow.set(parsed.workflowId, { [parsed.roleId]: cfg });
  }
  if (byWorkflow.size === 0) return null; // only role-id keys → unrestricted

  // A temporarily unavailable Goal still restricts a collab. Filter availability in discovery only.
  // Keep only keys that are eligible child workflows of the target project; a
  // workflow deleted after being pinned drops out (and if that empties the
  // set, the project reads as unrestricted rather than dead-ended).
  const wfRows = await db
    .select({ id: workflows.id })
    .from(workflows)
    .where(
      and(
        eq(workflows.projectId, targetProjectId),
        isNull(workflows.deletedAt),
        eq(workflows.isManagerWorkflow, false),
        eq(workflows.isCollabWorkflow, false),
        ...(parent.kind === "goal" ? [eq(workflows.isGoalWorkflow, false)] : []),
        inArray(workflows.id, [...byWorkflow.keys()]),
      ),
    );
  const valid = new Set(wfRows.map((r) => r.id));
  const result = new Map<string, ChildWorkflowConfig>();
  for (const [wfId, cfgs] of byWorkflow) {
    if (valid.has(wfId)) result.set(wfId, cfgs);
  }
  return result.size > 0 ? result : null;
}

/**
 * Resolve the coordinator config pinned by a goal for one of its child tasks.
 * The parent goal remains the source of truth: child tasks only copy worker
 * configs into their own plain role-id override map, while the coordinator pin
 * stays in the goal's composite workflow:role namespace.
 */
export async function resolveGoalChildCoordinatorConfig(
  db: AppDb,
  childTask: {
    projectId: string;
    goalTaskId: string | null;
    workflowId: string | null;
  },
  coordinatorRoleId?: string,
): Promise<AgentConfig | null> {
  if (!childTask.goalTaskId || !childTask.workflowId) return null;

  // The task meta slice hands its transaction as `db`: one statement at a time.
  const [goal] = await db
    .select({
      projectId: tasks.projectId,
      workerAgentOverrides: tasks.workerAgentOverrides,
    })
    .from(tasks)
    .where(eq(tasks.id, childTask.goalTaskId))
    .limit(1);
  if (goal?.projectId !== childTask.projectId) return null;

  const resolvedCoordinatorRoleId =
    coordinatorRoleId ??
    (
      await db
        .select({ coordinatorRoleId: workflows.coordinatorRoleId })
        .from(workflows)
        .where(eq(workflows.id, childTask.workflowId))
        .limit(1)
    )[0]?.coordinatorRoleId;
  if (!resolvedCoordinatorRoleId) return null;

  const policy = await resolveChildWorkflowPolicy(db, { ...goal, kind: "goal" });
  return policy?.get(childTask.workflowId)?.[resolvedCoordinatorRoleId] ?? null;
}

/**
 * The coordinator config a collab pinned for one of its direct children. A
 * collab child holds its pins as copies (`create_child` writes them onto the
 * child row), so this only reports the child's own stored override when its
 * parent is a collab — the setup view seeds its coordinator picker from it.
 */
export async function resolveCollabChildCoordinatorConfig(
  db: AppDb,
  childTask: {
    goalTaskId: string | null;
    parentTaskId: string | null;
    coordinatorAgentOverride: AgentConfig | null;
  },
): Promise<AgentConfig | null> {
  if (childTask.goalTaskId || !childTask.parentTaskId || !childTask.coordinatorAgentOverride)
    return null;
  const [parent] = await db
    .select({ kind: tasks.kind })
    .from(tasks)
    .where(eq(tasks.id, childTask.parentTaskId))
    .limit(1);
  return parent?.kind === "collab" ? childTask.coordinatorAgentOverride : null;
}

/**
 * Why a collab may not newly allow `workflowIds` for its children, or null.
 * Each workflow (locked `share`, in id order) must be an active standard or
 * goal workflow of the collab's project or of a project it currently links
 * to; a goal workflow also needs its project to have a repository, since a
 * goal child is Code. Only added or changed entries are checked, so a key
 * left behind by an unlink or an archive never blocks editing other projects.
 * With `effort`, the workflow takes a per-child validation effort: it must be
 * standard, and a non-off effort needs a validator role.
 */
export async function collabChildPolicyRefusal(
  tx: WorkflowKindDb,
  collab: { projectId: string },
  workflowIds: readonly string[],
  options: { effort?: ValidationEffort } = {},
): Promise<string | null> {
  const goalTargets = new Map<string, string>();
  for (const workflowId of [...new Set(workflowIds)].sort()) {
    const wf = await lockWorkflowForKind(tx, workflowId, "share");
    if (wf?.deletedAt !== null) return `Child workflow ${workflowId} is not active`;
    if (wf.isManagerWorkflow) return "The Manager workflow is protected";
    if (wf.isCollabWorkflow) return `Child workflow "${wf.name}" is a collab workflow`;
    if (wf.projectId !== collab.projectId) {
      const [link] = await tx
        .select({ id: projectLinks.id })
        .from(projectLinks)
        .where(
          and(
            eq(projectLinks.sourceProjectId, collab.projectId),
            eq(projectLinks.targetProjectId, wf.projectId),
          ),
        )
        .limit(1);
      if (!link) return `Child workflow "${wf.name}" is not in this project or a linked project`;
    }
    if (wf.isGoalWorkflow) goalTargets.set(wf.projectId, wf.name);
    if (options.effort !== undefined) {
      if (wf.isGoalWorkflow) return "A goal child has no validation effort of its own";
      if (
        options.effort !== "off" &&
        !(await workflowsWithDefaultValidator(tx, [wf.id])).has(wf.id)
      )
        return "This workflow has no validator role";
    }
  }
  const repositories = await projectRepositoryMetadata(
    tx,
    [...goalTargets.keys()],
    mountedMetadataMode,
  );
  for (const [id, name] of goalTargets) {
    if (!repositories.get(id)?.hasRepository)
      return `Child workflow "${name}" is a goal workflow in a project without a repository`;
  }
  return null;
}
