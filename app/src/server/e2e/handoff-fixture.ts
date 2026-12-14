import { e2eFixturesEnabled } from "@/lib/e2e-mode";
import { isJsonObject } from "@/lib/json-value";
import { inspectEnvGatedSlackFake } from "@/server/integrations/slack/client";
import { randomUUID } from "node:crypto";
import { executionPolicyFields } from "@/lib/task-policy";
import { submitResult } from "@/server/engine/results/service";
import { acceptResultAttempt } from "@/server/engine/results/review";
import { productionTaskEntityMutationBoundary } from "@/server/engine/user-signals";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import {
  agents,
  roles,
  tasks,
  workflows,
  taskChannels,
  taskHandoffs,
  pendingAgentInputs,
  integrationOutbox,
  externalIdentities,
  projectIntegrations,
} from "@/server/db/schema";
import { protectedProcedure } from "@/server/trpc/init";
import { getProjectForUser } from "@/server/trpc/access";
import { seedDevTaskHandoff } from "@/server/e2e/dev-task-handoff-seed";
import { resolveMcpSession } from "@/server/mcp/session";
import { formatTaskSessionClaim } from "@/server/mcp/session-claim";
import { loadSlackBindingContext } from "@/server/integrations/slack/access";
import { armHandoffStarted, materializeHandoffNotices } from "@/server/engine/handoff-notices";
import { dispatchHandoffReturn } from "@/server/engine/handoff-return";
import { resolveTaskState } from "@/server/task-state/resolve";
import { claimTaskCloseTransition } from "@/server/engine/close-transition";
import { drainTaskOutboxForE2e } from "@/server/trpc/e2e-scheduler-drivers";

/** Browser fixture drives real creation/lifecycle/outbox services; no provider or runtime sends are faked here. */
export const handoffE2eProcedures = {
  acceptHandoffFixtureResult: protectedProcedure
    .input(z.strictObject({ projectId: z.string(), taskId: z.string() }))
    .mutation(async ({ ctx, input }) => {
      if (!e2eFixturesEnabled() || process.env.UNC_SLACK_FAKE !== "1")
        throw new TRPCError({ code: "FORBIDDEN" });
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const [task] = await ctx.db
        .select()
        .from(tasks)
        .where(and(eq(tasks.id, input.taskId), eq(tasks.projectId, input.projectId)));
      const [handoff] = await ctx.db
        .select()
        .from(taskHandoffs)
        .where(eq(taskHandoffs.targetTaskId, input.taskId));
      const [coordinator] = await ctx.db
        .select()
        .from(agents)
        .where(and(eq(agents.taskId, input.taskId), eq(agents.wireName, "coordinator")));
      if (!task || !handoff || !coordinator) throw new TRPCError({ code: "NOT_FOUND" });
      await getProjectForUser(ctx.db, ctx.session.user.id, handoff.sourceProjectIdentity);
      const boundary = productionTaskEntityMutationBoundary(ctx.db);
      await boundary.settle(
        ctx.db.transaction((tx) =>
          boundary.mutateInTransaction(tx, task.id, async (ownerTx) => {
            await ownerTx
              .update(tasks)
              .set({
                ...executionPolicyFields({
                  ...task.executionPolicy,
                  deliveryCode: "not_required",
                  resultRequirement: "required",
                }),
                validationEffort: "off",
              })
              .where(eq(tasks.id, task.id));
            return { value: null, sources: ["tasks"] };
          }),
        ),
        [task.id],
      );
      const attempt = await submitResult(
        ctx.db,
        {
          taskId: task.id,
          projectId: task.projectId,
          coordinatorAgentId: coordinator.id,
          executionGeneration: coordinator.executionGeneration,
        },
        {
          commandId: "capstone-handoff-result:" + task.id,
          summary: "The implementation Result is ready.",
          include: [],
        },
      );
      const before = await resolveTaskState(ctx.db, task.id);
      if (!before) throw new Error("target state missing");
      await acceptResultAttempt(ctx.db, {
        taskId: task.id,
        resultId: attempt.resultId,
        attemptId: attempt.attemptId,
        actor: { kind: "user", id: ctx.session.user.id },
        decision: "accept",
        commandId: "capstone-handoff-accept:" + task.id,
        expectedRevision: before.revision,
        expectedCycle: before.cycle,
      });
      const state = await resolveTaskState(ctx.db, task.id);
      if (!state) throw new Error("target state missing");
      return { state };
    }),

  inspectHandoffDelivery: protectedProcedure
    .input(
      z.strictObject({
        projectId: z.string(),
        sourceProjectId: z.string(),
        sourceTaskId: z.string(),
        targetTaskId: z.string(),
        integrationId: z.string(),
      }),
    )
    .query(async ({ ctx, input }) => {
      if (!e2eFixturesEnabled() || process.env.UNC_SLACK_FAKE !== "1")
        throw new TRPCError({ code: "FORBIDDEN" });
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      await getProjectForUser(ctx.db, ctx.session.user.id, input.sourceProjectId);
      const [handoff] = await ctx.db
        .select()
        .from(taskHandoffs)
        .where(
          and(
            eq(taskHandoffs.sourceTaskId, input.sourceTaskId),
            eq(taskHandoffs.targetTaskId, input.targetTaskId),
            eq(taskHandoffs.targetProjectIdentity, input.projectId),
            eq(taskHandoffs.sourceProjectIdentity, input.sourceProjectId),
          ),
        );
      const [binding] = await ctx.db
        .select()
        .from(projectIntegrations)
        .where(
          and(
            eq(projectIntegrations.id, input.integrationId),
            eq(projectIntegrations.projectId, input.sourceProjectId),
          ),
        );
      if (!handoff || !binding) throw new TRPCError({ code: "NOT_FOUND" });
      const ops = (
        await ctx.db
          .select()
          .from(integrationOutbox)
          .where(eq(integrationOutbox.taskId, input.sourceTaskId))
      ).filter(
        (op) =>
          isJsonObject(op.payload.notice?.data ?? null) &&
          op.payload.notice?.data &&
          isJsonObject(op.payload.notice.data) &&
          op.payload.notice.data.handoffId === handoff.id,
      );
      return {
        handoff: {
          id: handoff.id,
          terminalStatus: handoff.terminalStatus,
          returnState: handoff.returnState,
          pendingInputId: handoff.pendingInputId,
        },
        outbox: ops.map((op) => ({
          id: op.id,
          status: op.status,
          op: op.op,
          notice: op.payload.notice?.kind,
          providerMessageId: op.providerMessageId,
        })),
        fakePostCount: inspectEnvGatedSlackFake(binding.accountIntegrationId).total.chatPostMessage,
      };
    }),
  advanceHandoffDelivery: protectedProcedure
    .input(z.strictObject({ projectId: z.string(), targetTaskId: z.string() }))
    .mutation(async ({ ctx, input }) => {
      if (!e2eFixturesEnabled() || process.env.UNC_SLACK_FAKE !== "1")
        throw new TRPCError({ code: "FORBIDDEN" });
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const [handoff] = await ctx.db
        .select()
        .from(taskHandoffs)
        .where(
          and(
            eq(taskHandoffs.sourceProjectIdentity, input.projectId),
            eq(taskHandoffs.targetTaskId, input.targetTaskId),
          ),
        );
      if (!handoff?.sourceProjectId) throw new TRPCError({ code: "NOT_FOUND" });
      await getProjectForUser(ctx.db, ctx.session.user.id, handoff.targetProjectIdentity);
      await materializeHandoffNotices(ctx.db, handoff.id);
      await dispatchHandoffReturn(ctx.db, handoff.id);
      await drainTaskOutboxForE2e(ctx.db, handoff.sourceTaskIdentity);
      return { ok: true };
    }),

  driveHandoffFixture: protectedProcedure
    .input(
      z.strictObject({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
        targetProjectId: z.string().min(1),
        workflowId: z.string().min(1),
        surface: z.enum(["native", "slack"]),
        bindingId: z.string().optional(),
        step: z.enum(["create", "started", "cancel", "accept"]),
        dispatch: z.boolean().optional(),
        title: z.string().min(1).optional(),
        brief: z.string().min(1).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if (!e2eFixturesEnabled() || process.env.UNC_SLACK_FAKE !== "1")
        throw new TRPCError({ code: "FORBIDDEN", message: "E2E-only endpoint" });
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      await getProjectForUser(ctx.db, ctx.session.user.id, input.targetProjectId);
      const [source] = await ctx.db
        .select()
        .from(tasks)
        .where(and(eq(tasks.id, input.taskId), eq(tasks.projectId, input.projectId)));
      if (!source?.workflowId) throw new TRPCError({ code: "NOT_FOUND" });
      const [workflow] = await ctx.db
        .select()
        .from(workflows)
        .where(eq(workflows.id, source.workflowId));
      const [role] = workflow
        ? await ctx.db.select().from(roles).where(eq(roles.id, workflow.coordinatorRoleId))
        : [];
      if (!role) throw new TRPCError({ code: "NOT_FOUND" });
      const [owner] = await ctx.db
        .select()
        .from(agents)
        .where(and(eq(agents.taskId, source.id), eq(agents.wireName, "coordinator")));
      if (!owner) {
        const boundary = productionTaskEntityMutationBoundary(ctx.db);
        await boundary.settle(
          ctx.db.transaction((tx) =>
            boundary.mutateInTransaction(tx, source.id, async (ownerTx) => {
              await ownerTx.insert(agents).values({
                taskId: source.id,
                roleId: role.id,
                wireName: "coordinator",
                instanceIndex: 1,
                state: "idle",
                agentConfig: role.agent,
                source: "runtime",
                worktreePath: "",
                branchName: "",
              });
              return { value: null, sources: ["agents"] };
            }),
          ),
          [source.id],
        );
      }
      if (input.step === "create") {
        // Every task is shown in the web UI; a native source needs no channel.
        if (input.surface !== "native") {
          const context = input.bindingId
            ? await loadSlackBindingContext(ctx.db, {
                bindingId: input.bindingId,
                projectId: input.projectId,
              })
            : null;
          if (!context) throw new TRPCError({ code: "NOT_FOUND" });
          await ctx.db
            .insert(externalIdentities)
            .values({
              id: randomUUID(),
              accountId: context.integration.accountId,
              provider: "slack",
              externalWorkspaceId: context.integration.externalWorkspaceId,
              externalUserId: "U_HANDOFF_OWNER",
              userId: ctx.session.user.id,
              provenance: "admin_mapping",
              mappedByUserId: ctx.session.user.id,
            })
            .onConflictDoNothing();
          await ctx.db
            .insert(taskChannels)
            .values({
              taskId: source.id,
              provider: "slack",
              kind: "dm",
              logicalKey: "handoff-e2e-slack",
              privacy: "private",
              ownerUserId: ctx.session.user.id,
              coordinates: {
                installationId: context.integration.id,
                channel: "D_HANDOFF",
                ownerProviderUserId: "U_HANDOFF_OWNER",
                thread_ts: "1465.0",
              },
              accessRevision: context.integration.accessRevision,
              bindingRevision: context.binding.bindingRevision,
              result: true,
            })
            .onConflictDoNothing();
          const boundary = productionTaskEntityMutationBoundary(ctx.db);
          await boundary.settle(
            ctx.db.transaction((tx) =>
              boundary.mutateInTransaction(tx, source.id, async (ownerTx) => {
                await ownerTx
                  .update(tasks)
                  .set({
                    integrationOriginChannelKey: "handoff-e2e-slack",
                    automaticResultChannelKey: "handoff-e2e-slack",
                  })
                  .where(eq(tasks.id, source.id));
                return { value: null, sources: ["tasks", "task_channels"] };
              }),
            ),
            [source.id],
          );
        }
      }
      const session = await resolveMcpSession(ctx.db, {
        projectId: source.projectId,
        task: formatTaskSessionClaim(source.number),
        sub: "coordinator",
        role: "coordinator",
        executionGeneration: owner?.executionGeneration ?? 0,
      });
      const created = await seedDevTaskHandoff(
        ctx.db,
        session,
        {
          target_project_id: input.targetProjectId,
          workflow_id: input.workflowId,
          idempotency_key: "browser-handoff",
          title: input.title ?? "Browser handoff implementation",
          brief: input.brief ?? "Implement the browser handoff slice.",
        },
        { dispatch: input.dispatch },
      ).catch((error: Error) => {
        throw new TRPCError({ code: "BAD_REQUEST", message: error.message, cause: error });
      });
      if (input.step === "started") {
        const [targetWorkflow] = await ctx.db
          .select()
          .from(workflows)
          .where(eq(workflows.id, input.workflowId));
        const [targetRole] = targetWorkflow
          ? await ctx.db.select().from(roles).where(eq(roles.id, targetWorkflow.coordinatorRoleId))
          : [];
        if (!targetRole) throw new Error("target coordinator role missing");
        const boundary = productionTaskEntityMutationBoundary(ctx.db);
        await boundary.settle(
          ctx.db.transaction((tx) =>
            boundary.mutateInTransaction(tx, created.taskId, async (ownerTx) => {
              await ownerTx.insert(agents).values({
                taskId: created.taskId,
                roleId: targetRole.id,
                wireName: "coordinator",
                instanceIndex: 1,
                state: "idle",
                agentConfig: targetRole.agent,
                source: "runtime",
                worktreePath: "",
                branchName: "",
              });
              await armHandoffStarted(ownerTx, created.taskId);
              return { value: null, sources: ["agents"] };
            }),
          ),
          [created.taskId],
        );
      }
      if (input.step === "accept") {
        const [target] = await ctx.db.select().from(tasks).where(eq(tasks.id, created.taskId));
        const [coordinator] = await ctx.db
          .select()
          .from(agents)
          .where(and(eq(agents.taskId, created.taskId), eq(agents.wireName, "coordinator")));
        if (!target || !coordinator) throw new Error("target owner missing");
        const boundary = productionTaskEntityMutationBoundary(ctx.db);
        await boundary.settle(
          ctx.db.transaction((tx) =>
            boundary.mutateInTransaction(tx, target.id, async (ownerTx) => {
              await ownerTx
                .update(tasks)
                .set({
                  ...executionPolicyFields({
                    ...target.executionPolicy,
                    deliveryCode: "not_required",
                    resultRequirement: "required",
                  }),
                  validationEffort: "off",
                })
                .where(eq(tasks.id, target.id));

              return { value: null, sources: ["tasks"] };
            }),
          ),
          [target.id],
        );
        const attempt = await submitResult(
          ctx.db,
          {
            taskId: target.id,
            projectId: target.projectId,
            coordinatorAgentId: coordinator.id,
            executionGeneration: coordinator.executionGeneration,
          },
          {
            commandId: `browser-handoff-result:${target.id}`,
            summary: "Private accepted implementation Result.",
            include: [],
          },
        );
        const state = await resolveTaskState(ctx.db, target.id);
        if (!state) throw new Error("target state missing");
        await acceptResultAttempt(ctx.db, {
          taskId: target.id,
          resultId: attempt.resultId,
          attemptId: attempt.attemptId,
          actor: { kind: "user", id: ctx.session.user.id },
          decision: "accept",
          commandId: `browser-handoff-accept:${target.id}`,
          expectedRevision: state.revision,
          expectedCycle: state.cycle,
        });
      }
      if (input.step === "cancel") {
        const state = await resolveTaskState(ctx.db, created.taskId);
        if (!state) throw new Error("handoff target missing");
        await claimTaskCloseTransition(ctx.db, created.taskId, {
          status: "cancelled",
          cause: "user",
          commandId: `browser-handoff-cancel:${created.taskId}`,
          ingress: "browser",
          expectedRevision: state.revision,
          eagerDevNotification: false,
        });
      }
      const [handoff] = await ctx.db
        .select()
        .from(taskHandoffs)
        .where(eq(taskHandoffs.targetTaskId, created.taskId));
      if (!handoff) throw new Error("handoff missing");
      await materializeHandoffNotices(ctx.db, handoff.id);
      await dispatchHandoffReturn(ctx.db, handoff.id);
      await drainTaskOutboxForE2e(ctx.db, source.id);
      return {
        created,
        handoff: (
          await ctx.db.select().from(taskHandoffs).where(eq(taskHandoffs.id, handoff.id))
        )[0],
        pending: await ctx.db
          .select({ id: pendingAgentInputs.id })
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.refId, handoff.id)),
        outbox: await ctx.db
          .select({ status: integrationOutbox.status, notice: integrationOutbox.payload })
          .from(integrationOutbox)
          .where(eq(integrationOutbox.taskId, source.id)),
      };
    }),
};
