import { insertChildAdmission } from "@/server/engine/child-admissions";
import { and, eq } from "drizzle-orm";
import { expect } from "vitest";
import { updateTaskPolicy } from "./fixtures";
import { connectTestRuntime, createTestRuntime } from "./runtime-fixtures";

import { randomUUID } from "node:crypto";
import { ulid } from "ulid";
import {
  agents,
  pendingAgentInputs,
  projectLinks,
  projects,
  resultAttemptMemberApprovals,
  taskChannels,
  taskResults,
  tasks,
} from "@/server/db/schema";
import type { ResolvedMcpSession } from "@/server/mcp/session";
import type { AppDb } from "@/server/db/client";
import {
  buildMcpSession,
  childStatusEffects,
  scaffoldCollabChildAdmission,
  scaffoldTask,
  type ScaffoldResult,
} from "./fixtures";
import type { JsonValue } from "@/lib/json-value";
import { formatResultRef, formatTaskRef } from "@/lib/unc-ref";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { armChildStatusNotice } from "@/server/engine/child-status-notice";
import { mcpRequestCollabChildChanges } from "@/server/engine/collab-child-tools";
import { isRuntimeMaterialization } from "@/server/mcp/runtime-materialization";
import { okJson, type RunTool, type ToolRegistrar } from "@/server/mcp/register-tools";
import { registerReadTool } from "@/server/mcp/tools/read";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { must } from "./assert";
import { seedSubmittedResult } from "./result-fixtures";
import { seedSlackIntegration } from "./slack";
import { loadSlackBindingContext } from "@/server/integrations/slack/access";

export interface DevTaskHandoffFixture {
  source: ScaffoldResult;
  target: ScaffoldResult;
  integration: Awaited<ReturnType<typeof seedSlackIntegration>>["integration"];
  binding: Awaited<ReturnType<typeof seedSlackIntegration>>["binding"];
  sourceChannel: typeof taskChannels.$inferSelect;
  runtimeId: string | null;
  session: ResolvedMcpSession;
}

interface DevTaskHandoffOptions {
  linked?: boolean;
  runtime?: "ready" | "models_missing" | "none";
  channel?: string;
  ts?: string;
}

type DevTaskHandoffWithRuntime = Omit<DevTaskHandoffFixture, "runtimeId"> & {
  runtimeId: string;
};

/** Complete source-conversation → linked runnable repository fixture. */
export function scaffoldDevTaskHandoff(
  db: AppDb,
  opts?: Omit<DevTaskHandoffOptions, "runtime"> & { runtime?: "ready" | "models_missing" },
): Promise<DevTaskHandoffWithRuntime>;
export function scaffoldDevTaskHandoff(
  db: AppDb,
  opts: Omit<DevTaskHandoffOptions, "runtime"> & { runtime: "none" },
): Promise<Omit<DevTaskHandoffFixture, "runtimeId"> & { runtimeId: null }>;
export function scaffoldDevTaskHandoff(
  db: AppDb,
  opts: DevTaskHandoffOptions,
): Promise<DevTaskHandoffFixture>;
export async function scaffoldDevTaskHandoff(
  db: AppDb,
  opts: DevTaskHandoffOptions = {},
): Promise<DevTaskHandoffFixture> {
  const source = await scaffoldTask(db, { withWorker: false });
  await updateTaskPolicy(db, source.taskId, {
    kind: "collab",
    deliveryCode: "not_required",
    origin: "channel",
  });
  const target = await scaffoldTask(db, {
    withoutCheckout: true,
    accountId: source.accountId,
    userId: source.userId,
    withWorker: false,
    taskNumber: 1,
  });
  if (opts.linked !== false) {
    await db.insert(projectLinks).values({
      id: ulid(),
      accountId: source.accountId,
      sourceProjectId: source.projectId,
      targetProjectId: target.projectId,
    });
  }
  let runtimeId: string | null = null;
  if (opts.runtime !== "none") {
    ({ runtimeId } = await createTestRuntime(db, {
      accountId: source.accountId,
      name: "dev-runtime",
      availableAdapters:
        opts.runtime === "models_missing"
          ? []
          : [
              {
                id: "claude",
                name: "Claude",
                models: [
                  { efforts: [], id: "opus" },
                  { efforts: [], id: "sonnet" },
                ],
              },
            ],
    }));
    await connectTestRuntime(db, runtimeId);
  }
  const { integration, binding } = await seedSlackIntegration(db, source, {
    binding: { runtimeId },
  });
  const context = await loadSlackBindingContext(db, {
    bindingId: binding.id,
    projectId: source.projectId,
  });
  if (!context) throw new Error("scaffoldDevTaskHandoff: Slack binding is not accessible");
  const session = buildMcpSession(source, "coordinator", {
    taskKind: "collab",
    taskOrigin: "channel",
    taskDeliveryCode: "not_required",
  });
  const [sourceChannel] = await db
    .insert(taskChannels)
    .values({
      id: randomUUID(),
      taskId: source.taskId,
      provider: "slack",
      kind: "thread",
      logicalKey: `handoff:${source.taskId}`,
      accessRevision: context.integration.accessRevision,
      bindingRevision: context.binding.bindingRevision,
      coordinates: {
        installationId: integration.id,
        channel: opts.channel ?? "C1",
        thread_ts: opts.ts ?? "1.0",
      },
    })
    .returning();
  if (!sourceChannel) throw new Error("source channel missing");
  await db
    .update(tasks)
    .set({ integrationOriginChannelKey: sourceChannel.logicalKey })
    .where(eq(tasks.id, source.taskId));
  return { source, target, integration, binding, sourceChannel, runtimeId, session };
}

/** A task created in the web UI: no channel and no integration origin. */
export async function makeNativeSource(db: AppDb, taskId: string): Promise<void> {
  await db.delete(taskChannels).where(eq(taskChannels.taskId, taskId));
  await db
    .update(tasks)
    .set({ integrationOriginChannelKey: null, automaticResultChannelKey: null })
    .where(eq(tasks.id, taskId));
}

/** A real recorded handoff with a source channel and durable provider dispatch. */
export async function scaffoldSlackHandoffCard(db: AppDb, key = "card") {
  const f = await scaffoldDevTaskHandoff(db);
  const { seedDevTaskHandoff } = await import("@/server/e2e/dev-task-handoff-seed");
  const { createFakeSlackClient } = await import("./fake-slack");
  const { setSlackRoutingClientFactory } =
    await import("@/server/integrations/slack/routing-provider");
  const { createIntegrationOutboxDispatchJob } =
    await import("@/server/integrations/outbound/processor");
  const { executeDueWorkItem } = await import("@/server/scheduler/due-work");
  const { taskHandoffs } = await import("@/server/db/schema");
  const { eq } = await import("drizzle-orm");
  const result = await seedDevTaskHandoff(db, f.session, {
    target_project_id: f.target.projectId,
    workflow_id: f.target.workflowId,
    idempotency_key: key,
    title: "Implement visible handoff",
    brief: "Implementation brief",
  });
  const [handoff] = await db
    .select()
    .from(taskHandoffs)
    .where(eq(taskHandoffs.targetTaskId, result.taskId));
  if (!handoff) throw new Error("handoff missing");
  const fake = createFakeSlackClient({
    trackPostedMessages: true,
    authTest: { team_id: "T1", user_id: f.integration.botUserId },
  });
  setSlackRoutingClientFactory(() => fake);
  async function drain() {
    const job = createIntegrationOutboxDispatchJob(db);
    for (let i = 0; i < 4; i++)
      for (const row of await job.claim(db, { limit: 32 })) await executeDueWorkItem(job, row);
  }
  return {
    ...f,
    result,
    handoff,
    fake,
    drain,
    cleanup: () => {
      setSlackRoutingClientFactory();
    },
  };
}

/** Canonically admitted collaboration with a direct linked-project child. */
export async function scaffoldLinkedCollabChild(db: AppDb) {
  const parent = await scaffoldTask(db, { withWorker: false });
  await updateTaskPolicy(db, parent.taskId, {
    kind: "collab",
    deliveryCode: "not_required",
    resultRequirement: "optional",
  });
  const child = await scaffoldTask(db, {
    withoutCheckout: true,
    accountId: parent.accountId,
    userId: parent.userId,
    withWorker: false,
  });
  await db.update(tasks).set({ parentTaskId: parent.taskId }).where(eq(tasks.id, child.taskId));
  const linkId = ulid();
  await db.insert(projectLinks).values({
    id: linkId,
    accountId: parent.accountId,
    sourceProjectId: parent.projectId,
    targetProjectId: child.projectId,
  });
  const admission = await db.transaction((tx) =>
    insertChildAdmission(tx, {
      id: ulid(),
      accountId: parent.accountId,
      parentTaskId: parent.taskId,
      parentTaskIdentity: parent.taskId,
      childTaskId: child.taskId,
      childTaskIdentity: child.taskId,
      sourceProjectId: parent.projectId,
      sourceProjectIdentity: parent.projectId,
      targetProjectId: child.projectId,
      targetProjectIdentity: child.projectId,
      childNumber: child.taskNumber,
      principalUserId: parent.userId,
      admissionSource: {
        kind: "collab_parent",
        parentTaskId: parent.taskId,
        principalSource: { sourceTaskId: parent.taskId, loopRevisionId: null },
        createCommandId: "test:linked-child",
        requestHash: "test:linked-child-hash",
      },
    }),
  );
  return { parent, child, admission, linkId };
}

/** Shared scenario for the project and member routers' independent removal triggers. */
export async function scaffoldLinkedChildSurvival(db: AppDb, parent: ScaffoldResult) {
  const f = await scaffoldCollabChildAdmission(db, true, false, parent);
  const { runtimeId } = await createTestRuntime(db, {
    accountId: parent.accountId,
  });
  await db
    .update(agents)
    .set({
      runtimeId,
      turnIncarnationId: randomUUID(),
    })
    .where(eq(agents.id, parent.coordinator.id));
  const session = { ...f.session, agentRuntimeId: runtimeId };
  let read: ((input: { ref: string }) => Promise<ReturnType<typeof okJson>>) | undefined;
  const registrar: ToolRegistrar = {
    registerTool(name, _config, handler) {
      if (name === "read") read = handler as never;
    },
  };
  const runTool: RunTool = async (_name, _input, fn) => {
    const value = await fn();
    return typeof value === "object" && value !== null && isRuntimeMaterialization(value)
      ? { content: [{ type: "text", text: value.text }] }
      : okJson(value as JsonValue);
  };
  registerReadTool(registrar, db, session, runTool);
  const invokeRead = must(read, "read tool registration missing");
  const readRef = async (ref: string) => (await invokeRead({ ref })).content[0]?.text;

  const { resultId, attemptId } = await seedSubmittedResult(
    db,
    f.child.taskId,
    "Linked child Result",
  );
  const [result] = await db
    .select({ number: taskResults.number })
    .from(taskResults)
    .where(eq(taskResults.id, resultId));
  const childRef = formatTaskRef(f.child.projectSlug, f.child.taskNumber);
  const resultRef = formatResultRef(
    f.child.projectSlug,
    must(result, "child Result missing").number,
  );
  const unrelatedTaskId = ulid();
  const unrelatedNumber = f.child.taskNumber + 1;
  await createTaskWithLifecycle(db, {
    task: withTaskExecutionPolicy({
      id: unrelatedTaskId,
      projectId: f.child.projectId,
      workflowId: f.child.workflowId,
      number: unrelatedNumber,
      slug: "unrelated-to-parent",
      title: "Unrelated target task",
      content: "Not a child of this parent.",
      createdBy: parent.userId,
      deliveryCode: "not_required",
      resultRequirement: "required",
    }),
    commandId: `test:linked-child-survival:${unrelatedTaskId}`,
    ingress: "browser",
    receipt: { scope: "project", scopeId: f.child.projectId },
  });
  const unrelatedRef = formatTaskRef(f.child.projectSlug, unrelatedNumber);

  return {
    ...f,
    async expectUnrelatedReadWithGrant() {
      await expect(readRef(unrelatedRef)).resolves.toContain("title: Unrelated target task");
    },
    async expectOwnedReads() {
      await expect(readRef(childRef)).resolves.toContain(`parent_task: ${session.taskWire}`);
      await expect(readRef(resultRef)).resolves.toContain(childRef);
    },
    async expectNoticeAndCommand() {
      // Use the normal member-routed status pipeline.
      await db.insert(resultAttemptMemberApprovals).values({
        id: ulid(),
        projectId: f.child.projectId,
        taskId: f.child.taskId,
        resultId,
        attemptId,
        parentTaskId: parent.taskId,
        actorUserId: parent.userId,
        commandId: ulid(),
        requestHash: "a".repeat(64),
      });
      await db.transaction((tx) =>
        armChildStatusNotice(tx, {
          childId: f.child.taskId,
          status: "member_approved",
          discriminator: attemptId,
        }),
      );
      const notice = must(
        (await childStatusEffects(db, f.child.taskId)).find(
          (row) => row.discriminator === attemptId,
        ),
        "Result status effect missing",
      );
      expect(await runEffectSweep(db, { effectIds: [notice.effect.id] })).toMatchObject({
        claimed: 1,
        completed: 1,
      });
      expect(
        await db
          .select()
          .from(pendingAgentInputs)
          .where(
            and(
              eq(pendingAgentInputs.refId, notice.refId),
              eq(pendingAgentInputs.kind, "child_status_notice"),
            ),
          ),
      ).toMatchObject([
        {
          taskId: parent.taskId,
          sourceChildTaskId: f.child.taskId,
          targetAgentId: parent.coordinator.id,
          notificationId: `child-admission:${f.admission.id}:${notice.refId}`,
        },
      ]);

      const assignment = "Continue the linked child work";
      await expect(
        mcpRequestCollabChildChanges(
          db,
          session,
          { ref: childRef, assignment },
          { commandId: "linked-parent-feedback" },
        ),
      ).resolves.toMatchObject({ taskDbId: f.child.taskId });
      expect(
        await db
          .select()
          .from(pendingAgentInputs)
          .where(
            and(
              eq(pendingAgentInputs.taskId, f.child.taskId),
              eq(pendingAgentInputs.payload, assignment),
            ),
          ),
      ).toMatchObject([{ targetAgentId: f.child.coordinator.id, kind: "goal_feedback_notice" }]);
    },
    async expectNoUnrelatedOrDeletingProjectAccess() {
      await expect(readRef(unrelatedRef)).rejects.toThrow(`Ref not found: ${unrelatedRef}`);
      await db
        .update(projects)
        .set({ canvasDeletionStartedAt: new Date() })
        .where(eq(projects.id, f.child.projectId));
      await expect(readRef(childRef)).rejects.toThrow(`Ref not found: ${childRef}`);
      await expect(readRef(resultRef)).rejects.toThrow(`Ref not found: ${resultRef}`);
      expect(
        await db.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, f.child.taskId)),
      ).toEqual([{ id: f.child.taskId }]);
    },
  };
}

/**
 * A `create_task` draft as the registered tool writes it: parentless, related
 * to its creator, an `mcp:create_task:` command receipt scoped to the creator
 * and an agent-sourced TaskCreated event.
 */
export async function insertCreatedDraft(
  db: AppDb,
  input: {
    projectId: string;
    creatorTaskId: string;
    userId: string;
    number: number;
    kind?: "regular" | "collab";
    id?: string;
  },
): Promise<string> {
  const id = input.id ?? ulid();
  await createTaskWithLifecycle(db, {
    task: withTaskExecutionPolicy({
      id,
      projectId: input.projectId,
      number: input.number,
      kind: input.kind ?? "regular",
      slug: `draft-${String(input.number)}`,
      title: `draft ${String(input.number)}`,
      content: "c",
      requirePlanApproval: true,
      relatedTaskId: input.creatorTaskId,
      createdBy: input.userId,
    }),
    commandId: `mcp:create_task:${id}`,
    ingress: "mcp_agent",
    receipt: { scope: "task", scopeId: input.creatorTaskId },
  });
  return id;
}
