import {
  mountedMetadataMode,
  projectRepositoryMetadata,
} from "@/server/git/project-repository-metadata";
import { TRPCError } from "@trpc/server";
import { and, count, eq, isNull, ne, or, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import {
  projectLoops,
  projectLoopRevisions,
  integrationInboxDeliveries,
  projectIntegrations,
  projectLinks,
  tasks,
  workflows,
  type TaskKind,
} from "@/server/db/schema";

type Tx = Parameters<Parameters<AppDb["transaction"]>[0]>[0];
export type WorkflowKindDb = AppDb | Tx;

export interface WorkflowKindFlags {
  isGoalWorkflow: boolean;
  isCollabWorkflow: boolean;
  isManagerWorkflow?: boolean;
}

export type WorkflowTaskKind = Extract<TaskKind, "regular" | "goal" | "collab" | "manager">;

export const WORKFLOW_KIND_CONFLICT_MESSAGE =
  "A workflow cannot be both a goal workflow and a collab workflow";

export function assertWorkflowKindFlags(flags: WorkflowKindFlags): void {
  if (
    Number(flags.isGoalWorkflow) +
      Number(flags.isCollabWorkflow) +
      Number(flags.isManagerWorkflow ?? false) >
    1
  ) {
    throw new Error(
      flags.isManagerWorkflow
        ? "Goal, collab and manager workflow kinds are mutually exclusive"
        : WORKFLOW_KIND_CONFLICT_MESSAGE,
    );
  }
}

/** Resolve the task identity snapshotted when a task is created. */
export function resolveTaskKindForWorkflow(flags: WorkflowKindFlags): WorkflowTaskKind {
  assertWorkflowKindFlags(flags);
  if (flags.isManagerWorkflow) return "manager";
  if (flags.isGoalWorkflow) return "goal";
  if (flags.isCollabWorkflow) return "collab";
  return "regular";
}

/** Stored task identity must match the selected workflow. */
export function isTaskKindCompatibleWithWorkflow(
  taskKind: TaskKind,
  flags: WorkflowKindFlags,
): boolean {
  const workflowKind = resolveTaskKindForWorkflow(flags);
  if (workflowKind === "regular") return taskKind === "regular";
  return taskKind === workflowKind;
}

/**
 * Serialize workflow identity reads with identity changes. Callers that create
 * or reassign a dependent row take a shared lock; identity writers take an
 * update lock before checking blockers and writing the flags. PostgreSQL's row
 * lock conflict table then closes the read-old-flags/insert-after-flip race
 * without serializing independent creators with each other.
 */
export async function lockWorkflowForKind(
  db: WorkflowKindDb,
  workflowId: string,
  mode: "share" | "update",
): Promise<typeof workflows.$inferSelect | undefined> {
  const rows = await db
    .select()
    .from(workflows)
    .where(eq(workflows.id, workflowId))
    .limit(1)
    .for(mode);
  return rows[0];
}

export async function countTasksBlockingWorkflowKindChange(
  db: WorkflowKindDb,
  workflowId: string,
  nextFlags: WorkflowKindFlags,
): Promise<number> {
  const nextKind = resolveTaskKindForWorkflow(nextFlags);
  const incompatible = ne(tasks.kind, nextKind);
  const rows = await db
    .select({ n: count() })
    .from(tasks)
    .where(and(eq(tasks.workflowId, workflowId), incompatible));
  return rows[0]?.n ?? 0;
}

export async function countIntegrationsBlockingWorkflowKindChange(
  db: WorkflowKindDb,
  workflowId: string,
  nextFlags: WorkflowKindFlags,
): Promise<number> {
  if (!["goal", "manager"].includes(resolveTaskKindForWorkflow(nextFlags))) return 0;
  const rows = await db
    .select({ n: count() })
    .from(projectIntegrations)
    .where(eq(projectIntegrations.workflowId, workflowId));
  return rows[0]?.n ?? 0;
}

/**
 * Goal and collab child policies that would stop matching `workflowId` after
 * the kind change and silently widen. A goal policy holds standard workflows
 * only. A collab policy holds standard or goal workflows of its own project or
 * a currently linked one (an unlinked collab's leftover key no longer applies),
 * and a goal workflow only where the project has a repository.
 */
export async function countChildPoliciesBlockingWorkflowKindChange(
  db: WorkflowKindDb,
  workflowId: string,
  nextFlags: WorkflowKindFlags,
): Promise<number> {
  const nextKind = resolveTaskKindForWorkflow(nextFlags);
  if (nextKind === "regular") return 0;
  const [workflow] = await db
    .select({ projectId: workflows.projectId })
    .from(workflows)
    .where(eq(workflows.id, workflowId))
    .limit(1);
  const collabBlocks =
    nextKind !== "goal" ||
    !workflow ||
    !(await projectRepositoryMetadata(db, [workflow.projectId], mountedMetadataMode)).get(
      workflow.projectId,
    )?.hasRepository;
  const childKeyPattern = `${workflowId}:%`;
  const rows = await db
    .select({ n: count() })
    .from(tasks)
    .where(
      and(
        collabBlocks && workflow
          ? or(
              eq(tasks.kind, "goal"),
              and(
                eq(tasks.kind, "collab"),
                or(
                  eq(tasks.projectId, workflow.projectId),
                  sql`exists (
                    select 1 from ${projectLinks}
                    where ${projectLinks.sourceProjectId} = ${tasks.projectId}
                      and ${projectLinks.targetProjectId} = ${workflow.projectId}
                  )`,
                ),
              ),
            )
          : eq(tasks.kind, "goal"),
        sql`exists (
          select 1
          from jsonb_object_keys(coalesce(${tasks.workerAgentOverrides}, '{}'::jsonb)) as entry(key)
          where entry.key like ${childKeyPattern}
        )`,
      ),
    );
  return rows[0]?.n ?? 0;
}

export interface WorkflowKindChangeBlockers {
  taskCount: number;
  integrationCount: number;
  childPolicyCount: number;
  loopRevisionCount: number;
  queuedDeliveryCount: number;
}

export function hasWorkflowKindChangeBlockers(blockers: WorkflowKindChangeBlockers): boolean {
  return Object.values(blockers).some((countValue) => countValue > 0);
}

export function workflowKindChangeBlockedMessage(
  blockers: WorkflowKindChangeBlockers,
  nextFlags: WorkflowKindFlags,
): string {
  const nextKind = resolveTaskKindForWorkflow(nextFlags);
  const reasons = [];
  const { taskCount, integrationCount, childPolicyCount } = blockers;
  if (taskCount > 0) {
    reasons.push(
      `${String(taskCount)} incompatible ${taskCount === 1 ? "task is" : "tasks are"} already using this workflow`,
    );
  }
  if (integrationCount > 0) {
    reasons.push(
      `${String(integrationCount)} Slack ${integrationCount === 1 ? "integration depends" : "integrations depend"} on this conversation-capable workflow`,
    );
  }
  if (childPolicyCount > 0) {
    reasons.push(
      `${String(childPolicyCount)} child workflow ${childPolicyCount === 1 ? "policy references" : "policies reference"} this workflow`,
    );
  }
  if (blockers.loopRevisionCount > 0 || blockers.queuedDeliveryCount > 0)
    reasons.push("referenced by a loop revision or a queued integration delivery");
  return `${reasons.join(" and ")} — create a separate ${nextKind} workflow instead of converting this one`;
}

export async function workflowKindChangeBlockers(
  db: WorkflowKindDb,
  workflowId: string,
  nextFlags: WorkflowKindFlags,
): Promise<WorkflowKindChangeBlockers> {
  // Sequential, not Promise.all: callers pass a transaction handle (workflow
  // router, manager MCP tool, project transfer), and a transaction is one
  // connection, which node-postgres serializes anyway (and pg@9 refuses).
  const taskCount = await countTasksBlockingWorkflowKindChange(db, workflowId, nextFlags);
  const integrationCount = await countIntegrationsBlockingWorkflowKindChange(
    db,
    workflowId,
    nextFlags,
  );
  const childPolicyCount = await countChildPoliciesBlockingWorkflowKindChange(
    db,
    workflowId,
    nextFlags,
  );
  const nextKind = resolveTaskKindForWorkflow(nextFlags);
  const [revisionCount] = await db
    .select({ n: count() })
    .from(projectLoopRevisions)
    .where(
      and(
        eq(projectLoopRevisions.workflowId, workflowId),
        sql`${projectLoopRevisions.workflowKind} <> ${nextKind}`,
      ),
    );
  const [deliveryCount] = await db
    .select({ n: count() })
    .from(integrationInboxDeliveries)
    .where(
      and(
        ne(integrationInboxDeliveries.status, "settled"),
        sql`exists (select 1 from ${projectLoopRevisions} revision where revision.workflow_id = ${workflowId} and revision.workflow_kind <> ${nextKind} and (${integrationInboxDeliveries.selectedRevisionId} = revision.id or exists (select 1 from jsonb_array_elements(${integrationInboxDeliveries.candidates}) candidate where candidate->>'revisionId' = revision.id::text)))`,
      ),
    );
  return {
    taskCount,
    integrationCount,
    childPolicyCount,
    loopRevisionCount: revisionCount?.n ?? 0,
    queuedDeliveryCount: deliveryCount?.n ?? 0,
  };
}

export interface WorkflowDeleteBlockers {
  currentLoopCount: number;
  queuedDeliveryCount: number;
}

/** Called under workflow FOR UPDATE, shared with loop publication. */
export async function workflowDeleteBlockers(
  db: WorkflowKindDb,
  workflowId: string,
): Promise<WorkflowDeleteBlockers> {
  const [headCount] = await db
    .select({ n: count() })
    .from(projectLoops)
    .innerJoin(projectLoopRevisions, eq(projectLoopRevisions.id, projectLoops.currentRevisionId))
    .where(and(isNull(projectLoops.deletedAt), eq(projectLoopRevisions.workflowId, workflowId)));
  const [deliveryCount] = await db
    .select({ n: count() })
    .from(integrationInboxDeliveries)
    .where(
      and(
        ne(integrationInboxDeliveries.status, "settled"),
        sql`exists (select 1 from project_loop_revisions revision where revision.workflow_id = ${workflowId} and (integration_inbox_deliveries.selected_revision_id = revision.id or exists (select 1 from jsonb_array_elements(integration_inbox_deliveries.candidates) candidate where candidate->>'revisionId' = revision.id::text)))`,
      ),
    );
  return { currentLoopCount: headCount?.n ?? 0, queuedDeliveryCount: deliveryCount?.n ?? 0 };
}

export function workflowDeleteBlockedMessage(blockers: WorkflowDeleteBlockers): string | null {
  const reasons = [];
  if (blockers.currentLoopCount > 0)
    reasons.push(`${String(blockers.currentLoopCount)} current loop heads`);
  if (blockers.queuedDeliveryCount > 0)
    reasons.push(`${String(blockers.queuedDeliveryCount)} queued integration deliveries`);
  if (reasons.length === 0) return null;
  return `Workflow is referenced by ${reasons.join(" and ")}. Clear these loop references and settle queued deliveries before archiving the workflow.`;
}

export const MANAGER_WORKFLOW_PROTECTED_MESSAGE = "The Manager workflow is protected";
export function assertGeneralWorkflow(
  flags: { isManagerWorkflow?: boolean },
  refusal: (message: string) => Error = (message) =>
    new TRPCError({ code: "BAD_REQUEST", message }),
): void {
  if (flags.isManagerWorkflow) throw refusal(MANAGER_WORKFLOW_PROTECTED_MESSAGE);
}
export function resolveGeneralTaskKindForWorkflow(
  flags: WorkflowKindFlags,
  refusal?: (message: string) => Error,
): Exclude<WorkflowTaskKind, "manager"> {
  assertGeneralWorkflow(flags, refusal);
  const kind = resolveTaskKindForWorkflow(flags);
  if (kind === "manager") throw new Error(MANAGER_WORKFLOW_PROTECTED_MESSAGE);
  return kind;
}
