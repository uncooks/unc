import { e2eFixturesEnabled } from "@/lib/e2e-mode";
import { TRPCError } from "@trpc/server";
import { and, asc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import {
  externalIdentities,
  events,
  projectLoopRevisions,
  taskStates,
  integrationInbox,
  integrationInboxDeliveries,
  slackDmChooserProjections,
  taskChannels,
  tasks,
  taskSubscriptions,
} from "@/server/db/schema";
import { loadTaskLifecycleReplay } from "@/server/lifecycle/projector";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { productionTaskEntityMutationBoundary } from "@/server/engine/user-signals";
import type { TaskEntityMutationCommit } from "@/server/task-state/entity-mutation";
import { prepareNormalWorkProjectParticipants } from "@/server/db/normal-work-authority";
import { loadSlackBindingContext } from "@/server/integrations/slack/access";
import { slackDmGroupKey } from "@/server/integrations/slack/dm-chooser";
import { slackRoutingPayloadSchema } from "@/server/integrations/slack/routing-types";
import { scopedKey } from "@/server/integrations/routing/registry";
import { lockRoutingKeys } from "@/server/integrations/routing/claims";
import { lockDecisionGroup } from "@/server/integrations/routing/decision-lock";
import {
  decisionMembersWhere,
  decisionRoutingOutcome,
} from "@/server/integrations/routing/decision-group-state";
import { lockOriginalDestination } from "@/server/integrations/routing/mutations";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import { assertAdminOfAccount, getProjectForUser } from "@/server/trpc/access";
import { protectedProcedure } from "@/server/trpc/init";

export const slackDmTimeInput = z.strictObject({
  projectId: z.string().min(1),
  integrationId: z.string().min(1),
  rootDeliveryId: z.uuid(),
  expectedGeneration: z.number().int().positive(),
  mode: z.enum(["outside_burst", "age_awaiting_hour", "expire_awaiting", "expire_quote_gate"]),
});

const threadSuccessTimeInput = z.strictObject({
  projectId: z.string().min(1),
  integrationId: z.string().min(1),
  rootDeliveryId: z.uuid(),
  expectedCycle: z.number().int().positive(),
  mode: z.enum(["inside_success_ttl", "outside_success_ttl"]),
});

function missing(): never {
  throw new TRPCError({ code: "NOT_FOUND", message: "Owned Slack fixture not found" });
}
function conflict(message: string): never {
  throw new TRPCError({ code: "CONFLICT", message });
}
const shifted = (at: Date, delta: number) => new Date(at.getTime() - delta);

/** Bounded DM and F09 success-TTL anchor aging; production routing reads database time. */
export const slackDmTimeE2eProcedures = {
  ageSlackDmFixtureTime: protectedProcedure
    .input(z.discriminatedUnion("mode", [slackDmTimeInput, threadSuccessTimeInput]))
    .mutation(async ({ ctx, input }) => {
      if (!e2eFixturesEnabled() || process.env.UNC_SLACK_FAKE !== "1")
        throw new TRPCError({ code: "FORBIDDEN", message: "Slack E2E-only fixture" });
      const userId = ctx.session.user.id;
      const project = await getProjectForUser(ctx.db, userId, input.projectId);
      await assertAdminOfAccount(ctx.db, userId, project.accountId);
      const context = await loadSlackBindingContext(ctx.db, {
        bindingId: input.integrationId,
        projectId: project.id,
      });
      if (!context || context.project.accountId !== project.accountId) missing();
      const boundary = productionTaskEntityMutationBoundary(ctx.db);
      let publication: TaskEntityMutationCommit<null> | undefined;
      let changedTaskId: string | undefined;
      const result = await ctx.db.transaction(async (tx) => {
        await prepareNormalWorkProjectParticipants(tx, [project.id], [project.accountId]);
        const [observed] = await tx
          .select({ root: integrationInboxDeliveries, inbox: integrationInbox })
          .from(integrationInboxDeliveries)
          .innerJoin(integrationInbox, eq(integrationInbox.id, integrationInboxDeliveries.inboxId))
          .where(
            and(
              eq(integrationInboxDeliveries.id, input.rootDeliveryId),
              eq(integrationInbox.accountId, project.accountId),
              eq(integrationInbox.provider, "slack"),
              eq(integrationInbox.connectionKey, context.integration.id),
              eq(integrationInboxDeliveries.createProjectId, project.id),
            ),
          );
        if (!observed || observed.root.decisionGroupId || observed.root.identityHoldActive)
          missing();
        const { inbox } = observed;
        const payload = slackRoutingPayloadSchema.safeParse(inbox.payload);
        if ("expectedCycle" in input) {
          if (
            !payload.success ||
            payload.data.channelType !== "channel" ||
            !payload.data.channelId ||
            !payload.data.threadTs ||
            inbox.eventClass !== "fresh" ||
            inbox.eventType !== "slack.mention" ||
            inbox.actor.isBot ||
            inbox.actor.machine ||
            observed.root.status !== "settled" ||
            observed.root.decision !== "created" ||
            !observed.root.taskId
          )
            missing();
          const access = await lockOriginalDestination(tx, {
            inbox,
            projectId: project.id,
            machineUserId: userId,
            stage: "e2e_thread_time",
            deferPrincipal: true,
          });
          if ("refused" in access) missing();
          const [identity] = await tx
            .select({ userId: externalIdentities.userId })
            .from(externalIdentities)
            .where(
              and(
                eq(externalIdentities.accountId, project.accountId),
                eq(externalIdentities.provider, "slack"),
                eq(externalIdentities.externalWorkspaceId, context.integration.externalWorkspaceId),
                eq(externalIdentities.externalUserId, inbox.actor.providerUserId),
                eq(externalIdentities.userId, userId),
              ),
            );
          if (!identity) missing();
          const [task] = await tx
            .select()
            .from(tasks)
            .where(
              and(
                eq(tasks.id, observed.root.taskId),
                eq(tasks.projectId, project.id),
                eq(tasks.source, "slack"),
                eq(tasks.createdBy, userId),
              ),
            )
            .for(TASK_ROW_LOCK);
          if (!task) missing();
          const [state] = await tx
            .select()
            .from(taskStates)
            .where(eq(taskStates.taskId, task.id))
            .for("update");
          const replay = await loadTaskLifecycleReplay(tx, task.id);
          const terminal = replay.state.terminalOwner;
          const close = replay.orderedEvents.find((row) => row.id === terminal?.eventId);
          if (
            state?.phase !== "closed" ||
            state.outcome !== "success" ||
            state.cycle !== input.expectedCycle ||
            replay.state.phase !== "closed" ||
            replay.state.outcome !== "success" ||
            terminal?.type !== "TaskCompleted" ||
            !close ||
            !replay.appliedEventIds.has(close.id) ||
            state.finishedAt?.getTime() !== close.createdAt.getTime() ||
            state.phaseChangedAt.getTime() !== close.createdAt.getTime()
          )
            conflict("An exact successful closed thread cycle is required");
          const [channel] = await tx
            .select()
            .from(taskChannels)
            .where(
              and(
                eq(taskChannels.taskId, task.id),
                eq(taskChannels.provider, "slack"),
                eq(taskChannels.kind, "thread"),
                eq(taskChannels.privacy, "public"),
                eq(taskChannels.status, "active"),
              ),
            );
          if (
            !channel ||
            channel.coordinates.installationId !== context.integration.id ||
            channel.coordinates.channel !== payload.data.channelId ||
            channel.coordinates.thread_ts !== payload.data.threadTs
          )
            missing();
          const sourceKeys = [
            ...inbox.routingKeys,
            ...(inbox.parentSubjectKey === inbox.conversationKey && inbox.parentSubjectKey
              ? [
                  {
                    scope: scopedKey(inbox, "pending-root", inbox.parentSubjectKey),
                    key: inbox.parentSubjectKey,
                  },
                ]
              : []),
          ];
          await lockRoutingKeys(tx, sourceKeys);
          const claims = await tx
            .select({ claim: taskSubscriptions, revision: projectLoopRevisions })
            .from(taskSubscriptions)
            .innerJoin(
              projectLoopRevisions,
              eq(projectLoopRevisions.id, taskSubscriptions.loopRevisionId),
            )
            .where(
              and(
                eq(taskSubscriptions.taskId, task.id),
                eq(taskSubscriptions.accountId, project.accountId),
                eq(taskSubscriptions.projectId, project.id),
                eq(taskSubscriptions.triggerConnectionKey, context.integration.id),
                eq(taskSubscriptions.purpose, "continuation"),
                eq(taskSubscriptions.followupRow, "replies"),
                eq(taskSubscriptions.status, "reopenable"),
                eq(taskSubscriptions.closedEventId, close.id),
              ),
            )
            .for("update", { of: taskSubscriptions });
          const week = 7 * 86_400_000;
          if (claims.length === 0 || claims.length > sourceKeys.length)
            conflict("Expected bounded source-owned seven-day thread claims");
          for (const { claim, revision } of claims) {
            if (!sourceKeys.some((key) => key.scope === claim.keyScope && key.key === claim.key))
              conflict("Thread claim does not match the signed source key");
            if (claim.channelId !== null && claim.channelId !== channel.id)
              conflict("Thread claim belongs to another channel");
            if (
              revision.id !== observed.root.selectedRevisionId ||
              claim.loopId !== observed.root.selectedLoopId ||
              revision.config.afterClose.mode !== "reopen" ||
              revision.config.afterClose.ttlDays !== 7
            )
              conflict("Thread claim does not retain the source's seven-day policy");
            if (!claim.closedAt || !claim.expiresAt || claim.hardExpiresAt !== null)
              conflict("Thread claim has missing or bounded close anchors");
            if (claim.expiresAt.getTime() - claim.closedAt.getTime() !== week)
              conflict(
                `Thread claim TTL duration differs: ${String(claim.expiresAt.getTime() - claim.closedAt.getTime())}ms`,
              );
            if (Math.abs(claim.closedAt.getTime() - close.createdAt.getTime()) > 5000)
              conflict("Thread close timestamp does not match its continuation");
          }
          const [root] = await tx
            .select()
            .from(integrationInboxDeliveries)
            .where(eq(integrationInboxDeliveries.id, input.rootDeliveryId))
            .for("update");
          const now = await dueWorkTime(tx);
          if (
            !root ||
            root.taskId !== task.id ||
            root.status !== "settled" ||
            (root.claimUntil && root.claimUntil > now) ||
            (root.decisionClaimUntil && root.decisionClaimUntil > now)
          )
            conflict("Thread fixture work is leased or changed");
          if (
            now.getTime() - close.createdAt.getTime() < 0 ||
            now.getTime() - close.createdAt.getTime() > 300_000
          )
            conflict("A fresh unaged successful close is required");
          const deadline = new Date(
            now.getTime() + (input.mode === "inside_success_ttl" ? 60_000 : -60_000),
          );
          const deltaMs = close.createdAt.getTime() + week - deadline.getTime();
          if (deltaMs <= 0 || deltaMs > week + 60_000)
            conflict("Success TTL aging exceeds its bound");
          const closedAt = shifted(close.createdAt, deltaMs);
          changedTaskId = task.id;
          publication = await boundary.mutateInTransaction(tx, task.id, async (ownerTx) => {
            await ownerTx
              .update(events)
              .set({ createdAt: closedAt })
              .where(
                and(
                  eq(events.id, close.id),
                  eq(events.taskId, task.id),
                  eq(events.eventType, "TaskCompleted"),
                ),
              );
            await ownerTx
              .update(taskStates)
              .set({
                finishedAt: closedAt,
                phaseChangedAt: closedAt,
                ...(state.projectionUpdatedAt?.getTime() === close.createdAt.getTime()
                  ? { projectionUpdatedAt: closedAt }
                  : {}),
              })
              .where(eq(taskStates.taskId, task.id));
            for (const { claim } of claims) {
              if (!claim.closedAt || !claim.expiresAt) conflict("Missing success TTL anchors");
              await ownerTx
                .update(taskSubscriptions)
                .set({
                  closedAt: shifted(claim.closedAt, deltaMs),
                  expiresAt: shifted(claim.expiresAt, deltaMs),
                })
                .where(eq(taskSubscriptions.id, claim.id));
            }
            return { value: null, sources: ["reducer"] };
          });
          return {
            mode: input.mode,
            now,
            deltaMs,
            before: {
              closedAt: close.createdAt,
              deadline: new Date(close.createdAt.getTime() + week),
            },
            after: { closedAt, deadline },
          };
        }
        const key = slackDmGroupKey(inbox);
        if (
          !key ||
          !payload.success ||
          payload.data.channelType !== "im" ||
          inbox.actor.isBot ||
          inbox.actor.machine ||
          observed.root.decisionKey !== key
        )
          missing();
        const access = await lockOriginalDestination(tx, {
          inbox,
          projectId: project.id,
          machineUserId: userId,
          stage: "e2e_dm_time",
          deferPrincipal: true,
        });
        if ("refused" in access) missing();
        const [identity] = await tx
          .select({ userId: externalIdentities.userId })
          .from(externalIdentities)
          .where(
            and(
              eq(externalIdentities.accountId, project.accountId),
              eq(externalIdentities.provider, "slack"),
              eq(externalIdentities.externalWorkspaceId, context.integration.externalWorkspaceId),
              eq(externalIdentities.externalUserId, inbox.actor.providerUserId),
              eq(externalIdentities.userId, userId),
            ),
          );
        if (!identity) missing();
        await lockDecisionGroup(tx, key);
        const [discovered] = await tx
          .select()
          .from(integrationInboxDeliveries)
          .where(eq(integrationInboxDeliveries.id, input.rootDeliveryId));
        if (
          !discovered?.decisionState ||
          discovered.decisionGeneration !== input.expectedGeneration
        )
          conflict("DM group generation changed");
        const taskId = decisionRoutingOutcome(discovered.decisionState)?.taskId;
        const [task] = taskId
          ? await tx
              .select()
              .from(tasks)
              .where(and(eq(tasks.id, taskId), eq(tasks.projectId, project.id)))
              .for(TASK_ROW_LOCK)
          : [];
        if (taskId && !task) missing();
        if (task) {
          const [channel] = await tx
            .select()
            .from(taskChannels)
            .where(
              and(
                eq(taskChannels.taskId, task.id),
                eq(taskChannels.provider, "slack"),
                eq(taskChannels.kind, "dm"),
                eq(taskChannels.privacy, "private"),
                eq(taskChannels.ownerUserId, userId),
                eq(taskChannels.status, "active"),
              ),
            );
          if (
            !channel ||
            channel.coordinates.installationId !== context.integration.id ||
            channel.coordinates.channel !== payload.data.channelId ||
            channel.coordinates.ownerProviderUserId !== inbox.actor.providerUserId
          )
            missing();
        }
        await lockRoutingKeys(tx, [{ scope: "decision-group", key }]);
        const members = await tx
          .select()
          .from(integrationInboxDeliveries)
          .where(decisionMembersWhere(input.rootDeliveryId))
          .orderBy(asc(integrationInboxDeliveries.id))
          .for("update");
        const root = members.find((row) => row.id === input.rootDeliveryId);
        if (!root?.decisionState || root.decisionGeneration !== input.expectedGeneration)
          conflict("DM group generation changed");
        const now = await dueWorkTime(tx);
        if (
          members.some(
            (row) =>
              (!!row.claimToken && !!row.claimUntil && row.claimUntil > now) ||
              (!!row.decisionClaimToken &&
                !!row.decisionClaimUntil &&
                row.decisionClaimUntil > now),
          )
        )
          conflict("DM fixture work is leased");
        const [projection] = await tx
          .select()
          .from(slackDmChooserProjections)
          .where(
            and(
              eq(slackDmChooserProjections.rootDeliveryId, root.id),
              eq(slackDmChooserProjections.generation, input.expectedGeneration),
              eq(slackDmChooserProjections.accountId, project.accountId),
              eq(slackDmChooserProjections.projectId, project.id),
              eq(slackDmChooserProjections.installationId, context.integration.id),
              eq(slackDmChooserProjections.channelId, payload.data.channelId ?? ""),
              eq(slackDmChooserProjections.providerUserId, inbox.actor.providerUserId),
            ),
          )
          .for("update");
        if (input.mode === "outside_burst") {
          if (
            task?.source !== "slack" ||
            !["active", "activating"].includes(root.decisionState.phase)
          )
            conflict("A created DM burst is required");
          const claims = await tx
            .select()
            .from(taskSubscriptions)
            .where(
              and(
                eq(taskSubscriptions.taskId, task.id),
                eq(taskSubscriptions.accountId, project.accountId),
                eq(taskSubscriptions.projectId, project.id),
                eq(taskSubscriptions.keyScope, "decision-group"),
                eq(taskSubscriptions.key, key),
                eq(taskSubscriptions.orderingGroupId, root.id),
                eq(taskSubscriptions.triggerConnectionKey, context.integration.id),
                inArray(taskSubscriptions.status, ["open", "reopenable"]),
              ),
            )
            .for("update");
          if (
            !claims.length ||
            claims.some(
              (claim) =>
                !claim.hardExpiresAt ||
                claim.hardExpiresAt.getTime() - task.createdAt.getTime() !== 90_000,
            )
          )
            conflict("Expected the creation-anchored 90-second burst");
          changedTaskId = task.id;
          publication = await boundary.mutateInTransaction(tx, task.id, async (ownerTx) => {
            await ownerTx
              .update(tasks)
              .set({ createdAt: shifted(task.createdAt, 91_000) })
              .where(eq(tasks.id, task.id));
            return { value: null, sources: ["tasks"] };
          });
          for (const claim of claims) {
            const hard = claim.hardExpiresAt;
            if (!hard) conflict("Missing burst deadline");
            await tx
              .update(taskSubscriptions)
              .set({
                hardExpiresAt: shifted(hard, 91_000),
                expiresAt: claim.expiresAt ? shifted(claim.expiresAt, 91_000) : null,
              })
              .where(eq(taskSubscriptions.id, claim.id));
          }
          return {
            mode: input.mode,
            now,
            deltaMs: 91_000,
            before: { createdAt: task.createdAt, deadline: claims[0]?.hardExpiresAt },
            after: {
              createdAt: shifted(task.createdAt, 91_000),
              deadline: shifted(task.createdAt, 1_000),
            },
          };
        }
        if (input.mode === "expire_quote_gate") {
          const gate = root.activationGate;
          if (
            !projection?.quoteDeadline ||
            !gate ||
            gate.released ||
            projection.quoteLastOpId !== gate.outboxId ||
            projection.quoteRevision !== root.decisionState.renderRevision ||
            projection.quoteDeadline.getTime() !== new Date(gate.deadline).getTime()
          )
            conflict("A matching unreleased quote checkpoint is required");
          const deadline = new Date(now.getTime() - 1_000);
          const deltaMs = projection.quoteDeadline.getTime() - deadline.getTime();
          if (deltaMs <= 0 || deltaMs > 61_000) conflict("Quote aging exceeds its bound");
          await tx
            .update(slackDmChooserProjections)
            .set({ quoteDeadline: deadline })
            .where(eq(slackDmChooserProjections.id, projection.id));
          await tx
            .update(integrationInboxDeliveries)
            .set({ activationGate: { ...gate, deadline: deadline.toISOString() } })
            .where(eq(integrationInboxDeliveries.id, root.id));
          return {
            mode: input.mode,
            now,
            deltaMs,
            before: { deadline: projection.quoteDeadline },
            after: { deadline },
          };
        }
        if (
          root.decisionState.phase !== "awaiting" ||
          !root.decisionExpiresAt ||
          root.decisionState.policy.expiry !== "sliding" ||
          root.decisionState.policy.durationMs !== 7_200_000 ||
          !root.decisionReserved ||
          root.decisionDueAt?.getTime() !== root.decisionExpiresAt.getTime()
        )
          conflict("An awaiting two-hour sliding chooser with expiry demand is required");
        const deltaMs =
          input.mode === "age_awaiting_hour"
            ? 3_600_000
            : root.decisionExpiresAt.getTime() - now.getTime() + 1_000;
        if (deltaMs <= 0 || deltaMs > 7_201_000) conflict("Chooser aging exceeds its bound");
        for (const member of members) {
          if (!member.decisionExpiresAt) conflict("Missing member expiry snapshot");
          await tx
            .update(integrationInboxDeliveries)
            .set({
              decisionExpiresAt: shifted(member.decisionExpiresAt, deltaMs),
              ...(member.id === root.id
                ? { decisionDueAt: shifted(root.decisionExpiresAt, deltaMs) }
                : {}),
            })
            .where(eq(integrationInboxDeliveries.id, member.id));
        }
        return {
          mode: input.mode,
          now,
          deltaMs,
          before: { deadline: root.decisionExpiresAt },
          after: { deadline: shifted(root.decisionExpiresAt, deltaMs) },
        };
      });
      if (publication && changedTaskId)
        await boundary.settle(Promise.resolve(publication), [changedTaskId]);
      return result;
    }),
};
