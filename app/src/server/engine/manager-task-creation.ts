import { taskRepositoryMode } from "@/server/git/task-repository";
import { createHash } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { isManagerTask } from "@/lib/manager-task";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import type { AppDb } from "@/server/db/client";
import { lockNormalTaskCreation } from "@/server/db/normal-work-authority";
import { tasks, workflows } from "@/server/db/schema";
import {
  createTaskWithLifecycle,
  DuplicateCreateClaim,
  CreateClaimPayloadConflictError,
  recoverTaskCreateClaim,
  type CreateTaskWithLifecycleInput,
} from "@/server/task-state/create";
import { lockWorkflowForKind } from "@/server/engine/workflow-kind";
import type { Tx } from "@/server/task-state/tx";
import { getProjectForDeliverable, getProjectForUser } from "@/server/trpc/access";
import { allocateProjectOwnedSerial, lockProjectInsertFence } from "./serials";
import { codeDeliverableNotReady, hasRepo } from "./repo";
import { managerTitleFromBrief, slugFromBrief } from "@/lib/quick-create-brief";
import {
  attachDirectHumanDocumentRefsInTransaction,
  prepareNormalDirectHumanDocumentRefsInTransaction,
} from "@/server/engine/document-ref-ingress";
import {
  dispatchDocumentAttachmentNotices,
  type DocumentAttachmentNoticeTrigger,
} from "@/server/engine/document-attachments";
import { EmittedSystemInputs } from "@/server/engine/pending-input-insert";
import { getExternalDocumentUrlPolicy } from "@/server/routing/document-url-policy";

export function managerCreationCommand(userId: string, commandId: string): string {
  return `create-manager:${createHash("sha256")
    .update(JSON.stringify([userId, commandId]))
    .digest("hex")}`;
}
export async function readManagerCreationReceipt(
  db: AppDb | Tx,
  input: {
    projectId: string;
    userId: string;
    creationCommandId: string;
    requestHash?: string;
  },
) {
  const [task] = await db
    .select()
    .from(tasks)
    .where(
      and(
        eq(tasks.creationCommandScope, "project"),
        eq(tasks.creationCommandScopeId, input.projectId),
        eq(tasks.creationCommandId, input.creationCommandId),
      ),
    )
    .limit(1);
  if (!task) return null;
  if (task.createdBy !== input.userId || task.projectId !== input.projectId || !isManagerTask(task))
    throw new TRPCError({ code: "NOT_FOUND", message: "Manager task not found" });
  if (input.requestHash && task.creationRequestHash !== input.requestHash)
    throw new TRPCError({
      code: "CONFLICT",
      message: "Command id belongs to a different browser request",
    });
  return task;
}

/** The Manager workflow a new Manager task is created on, locked for share. */
async function lockManagerWorkflow(tx: Tx, projectId: string) {
  const [candidate] = await tx
    .select({ id: workflows.id })
    .from(workflows)
    .where(
      and(
        eq(workflows.projectId, projectId),
        eq(workflows.isManagerWorkflow, true),
        isNull(workflows.deletedAt),
      ),
    )
    .limit(1);
  if (!candidate)
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "Project has no Manager workflow",
    });
  const workflow = await lockWorkflowForKind(tx, candidate.id, "share");
  if (!workflow || !workflow.isManagerWorkflow || workflow.deletedAt !== null)
    throw new TRPCError({ code: "CONFLICT", message: "Manager workflow changed; retry" });
  return workflow;
}

/** A Manager task row: title and content from the brief, waiting in setup for Go. */
function managerTaskRow(input: {
  id: string;
  projectId: string;
  userId: string;
  number: number;
  workflowId: string;
  brief: string;
  code: boolean;
}) {
  return withTaskExecutionPolicy({
    id: input.id,
    projectId: input.projectId,
    createdBy: input.userId,
    number: input.number,
    kind: "manager",
    workflowId: input.workflowId,
    slug: slugFromBrief(input.brief, "manager"),
    title: managerTitleFromBrief(input.brief),
    content: input.brief,
    origin: "ui",
    deliveryCode: input.code ? "required" : "not_required",
    requirePlanApproval: false,
  });
}

/**
 * Creates a Manager task from a brief. It waits in setup like any task and
 * starts through the ordinary Go (`task.startTask`).
 */
export async function createManagerTask(
  db: AppDb,
  input: {
    projectId: string;
    userId: string;
    creationCommandId: string;
    requestHash: string;
    /** Normalized markdown; becomes the task's content and, via its first line, its title. */
    brief: string;
    /** Canonical document refs picked outside the brief. */
    documentRefs?: readonly string[];
  },
  beforeCommit?: (tx: Tx, task: typeof tasks.$inferSelect) => Promise<void>,
) {
  const receipt = await readManagerCreationReceipt(db, input);
  if (receipt) return { task: receipt, replayed: true };
  await getProjectForUser(db, input.userId, input.projectId);
  const urlPolicy = getExternalDocumentUrlPolicy();
  const emitted = new EmittedSystemInputs();
  let attachmentNotices: DocumentAttachmentNoticeTrigger[] = [];
  let request: CreateTaskWithLifecycleInput | undefined;
  try {
    const created = await db.transaction(async (tx) => {
      const id = crypto.randomUUID();
      const preparedRefs = await prepareNormalDirectHumanDocumentRefsInTransaction(tx, {
        kind: "direct_human_message",
        taskId: id,
        projectId: input.projectId,
        userId: input.userId,
        normalizedText: input.brief,
        selectedDocumentRefs: input.documentRefs,
        urlPolicy,
        unresolvable: "throw",
      });
      await lockNormalTaskCreation(tx, input.projectId);
      await lockProjectInsertFence(tx, input.projectId);
      const project = await getProjectForDeliverable(tx, input.userId, input.projectId);
      const workflow = await lockManagerWorkflow(tx, input.projectId);
      const mode = await taskRepositoryMode(tx, input.projectId);
      const code = mode === "legacy" ? hasRepo(project) : mode === "attached";
      const notReady =
        mode === "legacy" && (await codeDeliverableNotReady(tx, project, code ? "code" : "answer"));
      if (notReady) throw new TRPCError({ code: "PRECONDITION_FAILED", message: notReady.message });
      const number = await allocateProjectOwnedSerial(tx, input.projectId, "task");
      request = {
        task: managerTaskRow({
          id,
          projectId: input.projectId,
          userId: input.userId,
          number,
          workflowId: workflow.id,
          brief: input.brief,
          code,
        }),
        commandId: input.creationCommandId,
        ingress: "browser",
        receipt: { scope: "project", scopeId: input.projectId },
        receiptPayloadHash: input.requestHash,
      };
      await createTaskWithLifecycle(tx, request);
      attachmentNotices = await attachDirectHumanDocumentRefsInTransaction(tx, {
        prepared: preparedRefs,
        emitted,
        kind: "direct_human_message",
        normalizedText: input.brief,
        selectedDocumentRefs: input.documentRefs,
        urlPolicy,
        userId: input.userId,
        taskId: id,
      });
      const [task] = await tx.select().from(tasks).where(eq(tasks.id, id)).limit(1);
      if (!task) throw new Error("Manager task insert failed");
      await beforeCommit?.(tx, task);
      return { task, replayed: false };
    });
    await emitted.publish(db);
    await dispatchDocumentAttachmentNotices(db, attachmentNotices);
    return created;
  } catch (error) {
    if (!(error instanceof DuplicateCreateClaim) || !request) throw error;
    try {
      await recoverTaskCreateClaim(db, request);
    } catch (conflict) {
      if (
        conflict instanceof CreateClaimPayloadConflictError ||
        (conflict instanceof Error && conflict.name === "CreateClaimPayloadConflictError")
      )
        throw new TRPCError({
          code: "CONFLICT",
          message: "Command id belongs to a different browser request",
        });
      throw conflict;
    }
    const task = await readManagerCreationReceipt(db, input);
    if (!task) throw new Error("Manager creation receipt missing");
    return { task, replayed: true };
  }
}

/** The Manager tasks every new project starts with, in list order. */
export const ONBOARDING_MANAGER_TASKS = [
  { step: "kinds", brief: "Propose initial memory kinds and document kinds for this project" },
  { step: "memories", brief: "Seed the project's initial memories" },
  { step: "workflows", brief: "Propose initial roles and workflows for this project" },
] as const;

/** The onboarding steps for a project created with memory off: no memory kinds, no memories. */
export const MEMORY_OFF_ONBOARDING_MANAGER_TASKS = [
  { step: "kinds", brief: "Propose initial document kinds for this project" },
  { step: "workflows", brief: "Propose initial roles and workflows for this project" },
] as const;

/** Creation receipt id of an onboarding Manager task; `project.managerHome` finds them by it. */
export const ONBOARDING_COMMAND_PREFIX = "onboarding:";

/**
 * Pre-creates the onboarding Manager tasks inside the project creation
 * transaction, owned by the project's creator. They wait in setup: starting
 * one needs a runtime and costs tokens, so the user presses Go. Chosen once,
 * at creation: toggling memory later leaves existing onboarding tasks alone.
 */
export async function createOnboardingManagerTasks(
  tx: Tx,
  input: { projectId: string; userId: string; code: boolean; memoryEnabled: boolean },
): Promise<void> {
  const workflow = await lockManagerWorkflow(tx, input.projectId);
  const steps = input.memoryEnabled
    ? ONBOARDING_MANAGER_TASKS
    : MEMORY_OFF_ONBOARDING_MANAGER_TASKS;
  for (const { step, brief } of steps) {
    const number = await allocateProjectOwnedSerial(tx, input.projectId, "task");
    await createTaskWithLifecycle(tx, {
      task: managerTaskRow({
        id: crypto.randomUUID(),
        projectId: input.projectId,
        userId: input.userId,
        number,
        workflowId: workflow.id,
        brief,
        code: input.code,
      }),
      commandId: `${ONBOARDING_COMMAND_PREFIX}${step}`,
      ingress: "browser",
      receipt: { scope: "project", scopeId: input.projectId },
    });
  }
}
