import {
  forgeAuthorityKind,
  forgeRemoteSubscriptionConfigSchema,
} from "@/server/integrations/forge/contracts";
import { publishLoopChanged } from "@/server/engine/user-signals";
import {
  currentLoopInvalidReason,
  currentLoopInvalidReasons,
  unsupportedLoopProviderReader,
} from "@/server/integrations/routing/loop-validity";
import { senderLinkUnavailableLoopCopy } from "@/lib/sender-linking";
import {
  prepareLoopCreation,
  prepareLoopRevision,
  prepareLoopWithdrawal,
  prepareConnectionDefault,
  withRoutingMetadataRetry,
} from "@/server/integrations/routing/metadata-authority";
import { assertAccountNotDeletingAuthorityHeld } from "@/server/db/account-deletion-authority";
import { assertNormalWorkProjectAuthorityHeld } from "@/server/db/normal-work-authority";
import { loopReasonLabel } from "@/lib/loop-labels";
import { previewSchedule } from "@/server/integrations/schedule/config";
import { runScheduleNow } from "@/server/integrations/schedule/due-work";
import { connectionEventAvailability } from "@/server/integrations/routing/event-availability";
import {
  listLoopConnections,
  loopTriggerCatalog,
} from "@/server/integrations/routing/loop-catalog";
import { projectLoopEvents } from "@/server/integrations/routing/event-projection";
import { listChannelDestinations } from "@/server/integrations/outbound/destinations";
import { and, asc, desc, eq, gte, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import {
  loopPreviewRows,
  loopPreviewSubscription,
  loopPreviewActor,
  normalizedMatchSampleSchema,
} from "./loop-preview";
import { jsonValueSchema } from "@/lib/json-value";
import {
  integrationInbox,
  integrationInboxDeliveries,
  projectGitRemotes,
  projectSubscriptions,
  projectLoopRevisions,
  projectLoops,
} from "@/server/db/schema";
import type { AppDb } from "@/server/db/client";
import type { Tx } from "@/server/task-state/tx";
import { dbNow } from "@/server/db/sql-clock";
import { getProjectForUser, assertAdminOfAccount } from "@/server/trpc/access";
import { protectedProcedure, router } from "@/server/trpc/init";
import {
  getAuthorityKind,
  getIntegrationProvider,
  listIntegrationProviders,
  deriveDeclaredTriggerChannel,
  type AuthorityCheck,
  type InboxDelivery,
} from "@/server/integrations/routing/registry";
import { planRouting, type RoutingPlan } from "@/server/integrations/routing/processor";
import {
  IntegrationAdmissionRefused,
  setConnectionDefaultProject,
  selectCandidateSnapshot,
} from "@/server/integrations/routing/admission";
import { createLoopInput, publishLoopInput } from "./loop-input";
import { eventEnvelopeSchemaForType } from "@/server/integrations/routing/template-language/schema";
import { eventType, invalid, updateRoutingKeyOwners } from "./loop-validation";

import {
  createLoop,
  publishLoopRevision,
  lockLoop,
  lockLoopNowait,
  lockLoopOrder,
  lockCurrentDestination,
  subscriptionSnapshot,
  notifySubscriptionLifecycle,
} from "@/server/integrations/routing/loop-publication";

import { channelLogicalKey } from "@/server/integrations/routing/channel-identity";
import { materializationChannels } from "@/server/integrations/routing/materialize";
import { redactPublicPayload } from "@/server/integrations/routing/public-payload";
import {
  projectChannelCoordinates,
  projectProviderValue,
} from "@/server/integrations/routing/channel-projection";
import type { ChannelSpec } from "@/server/db/json-types";

const loopIdInput = z.strictObject({ loopId: z.uuid() });
async function authorize(db: AppDb, userId: string, projectId: string, write: boolean) {
  const project = await getProjectForUser(db, userId, projectId);
  if (write) await assertAdminOfAccount(db, userId, project.accountId);
  return project;
}
async function findLoop(db: AppDb, userId: string, loopId: string, write: boolean) {
  const [head] = await db
    .select()
    .from(projectLoops)
    .where(and(eq(projectLoops.id, loopId), isNull(projectLoops.deletedAt)))
    .limit(1);
  if (!head) throw new TRPCError({ code: "NOT_FOUND", message: "Loop not found" });
  await authorize(db, userId, head.projectId, write);
  return head;
}
async function publicLoop(db: AppDb, head: typeof projectLoops.$inferSelect) {
  const [subscription] = await db
    .select()
    .from(projectSubscriptions)
    .where(eq(projectSubscriptions.loopId, head.id))
    .limit(1);
  const [revision] = head.currentRevisionId
    ? await db
        .select()
        .from(projectLoopRevisions)
        .where(eq(projectLoopRevisions.id, head.currentRevisionId))
        .limit(1)
    : [];
  return publicLoopDto(
    head,
    subscription,
    revision,
    await currentLoopInvalidReason(db, subscription, revision),
    (await unsupportedLoopProviderReader(db)(subscription)) !== null,
  );
}
function publicLoopDto(
  head: typeof projectLoops.$inferSelect,
  subscription: typeof projectSubscriptions.$inferSelect | null | undefined,
  revision: typeof projectLoopRevisions.$inferSelect | null | undefined,
  invalidReason: string | null,
  unsupported: boolean,
) {
  return {
    ...head,
    revision: revision ?? null,
    invalidReason,
    unsupportedReason: unsupported ? ("sender_link_unavailable" as const) : null,
    subscription: subscription
      ? {
          id: subscription.id,
          provider: subscription.provider,
          eventTypes: subscription.eventTypes,
          subtype: subscription.subtype,
          filter: subscription.filter,
          routingKey: subscription.routingKey,
          conditions: subscription.conditions,
          payloadSchemas: subscription.payloadSchemas,
          eventEnvelopeSchemas: Object.fromEntries(
            subscription.eventTypes.map((type) => [
              type,
              eventEnvelopeSchemaForType(eventType(subscription.provider, type)),
            ]),
          ),
          samplePayload: subscription.samplePayload,
          enabled: subscription.enabled,
          connectionKey: subscription.connectionKey,
          authorityMetadata:
            getAuthorityKind(subscription.authorityKind).readSubscription?.({
              ...subscriptionSnapshot(head, subscription),
              endpointId: subscription.endpointId,
            }) ?? null,
          authorityConfig: getAuthorityKind(subscription.authorityKind).redactConfig(
            subscription.authorityConfig,
          ),
        }
      : null,
  };
}
async function checked<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    if (error instanceof z.ZodError) invalid(error.issues.map((issue) => issue.message).join("; "));
    if (error instanceof Error && !("code" in error || "cause" in error)) invalid(error.message);
    throw error;
  }
}
interface MatchResult {
  diagnostics?: { step: string; reason: string }[];
  previousChannelContext?: RoutingPlan["previousChannelContext"];
  decision: RoutingPlan["decision"];
  reason: string | null;
  conditionResults: RoutingPlan["conditionResults"];
  renderedIntent: RoutingPlan["renderedIntent"];
  runAsUserId: string | null;
  targetTaskId: string | null;
  check: { status: "allowed" | "refused"; reason: string | null; label: string };
  winningLoopId: string | null;
  pending: "permission_witness"[];
  channels: (ChannelSpec & { label: string })[];
}
function publicAuthorityCheck(check: AuthorityCheck): MatchResult["check"] {
  return "refused" in check
    ? { status: "refused", reason: check.refused, label: loopReasonLabel(check.refused) }
    : { status: "allowed", reason: null, label: "Connection is available" };
}
class MatchRollback extends Error {
  constructor(readonly result: MatchResult) {
    super("Test match rollback");
  }
}

const eventKeysetSchema = z.tuple([z.iso.datetime(), z.uuid()]);
const eventCursor = z
  .string()
  .max(128)
  .regex(/^[A-Za-z0-9_-]+$/)
  .transform((value, ctx) => {
    try {
      const decoded = eventKeysetSchema.safeParse(
        JSON.parse(Buffer.from(value, "base64url").toString("utf8")),
      );
      if (decoded.success) return { at: decoded.data[0], id: decoded.data[1] };
    } catch {
      // Report malformed cursors as input errors.
    }
    ctx.addIssue({ code: "custom", message: "Invalid event cursor" });
    return z.NEVER;
  });
// Keep the database sort key exact even when a row has sub-millisecond precision.
const eventSortAt = sql<string>`to_char(${integrationInboxDeliveries.admittedAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
function encodeEventCursor(row: { sortAt: string; delivery: { id: string } } | undefined) {
  return row
    ? Buffer.from(JSON.stringify([row.sortAt, row.delivery.id])).toString("base64url")
    : null;
}

function forgeRefusalScope(accountId: string, projectId: string) {
  // Project selection failed before any loop could own this copy. A matching
  // sibling subscription cannot confer visibility into another attachment.
  const frozen = sql`${integrationInbox.accessTarget}->'frozen'`;
  const anchor = sql`${frozen}->'authority'->'anchor'`;
  const sourceRefusal = sql<boolean | null>`(${integrationInbox.provider} IN ('github', 'gitlab')
    AND ${integrationInboxDeliveries.destinationProjectId} IS NULL
    AND ${integrationInboxDeliveries.createProjectId} IS NULL
    AND ${integrationInboxDeliveries.reason} = 'forge_automation_not_configured'
    AND ${frozen}->>'mode' = 'remote_ingress'
    AND ${frozen}->'routing'->>'createProjectId' IS NULL
    AND ${frozen}->'routing'->'owner'->>'projectId' IS NULL
    AND (${integrationInboxDeliveries.candidates} = '[]'::jsonb OR (
      ${integrationInboxDeliveries.status} = 'settled'
      AND ${integrationInboxDeliveries.decision} = 'ignored'
      AND ${integrationInboxDeliveries.taskId} IS NULL
      AND ${integrationInboxDeliveries.selectedLoopId} IS NULL
      AND ${frozen}->'routing'->>'projectRefusal' = 'forge_automation_not_configured')))`;
  const localCopy = sql`${integrationInboxDeliveries.accountId} = ${accountId}
    AND ${integrationInbox.accountId} = ${accountId}
    AND ${frozen}->'authority'->>'accountId' = ${accountId}
    AND ${anchor}->>'accountId' = ${accountId}
    AND ${anchor}->>'projectId' = ${projectId}
    AND ${anchor}->>'remoteId' <> ''`;
  function visibleDelivery({
    delivery,
    sourceRefusal,
  }: {
    delivery: InboxDelivery;
    sourceRefusal: boolean | null;
  }) {
    return sourceRefusal
      ? { ...delivery, candidates: delivery.candidates.filter((c) => c.projectId === projectId) }
      : delivery;
  }
  return { sourceRefusal, localCopy, visibleDelivery };
}

export const loopRouter = router({
  listProjectForgeEvents: protectedProcedure
    .input(
      z.strictObject({
        projectId: z.string().min(1),
        cursor: eventCursor.optional(),
        // `useInfiniteQuery` sends its paging direction with every page.
        direction: z.literal("forward").optional(),
      }),
    )
    .query(async ({ ctx, input }) => {
      const project = await authorize(ctx.db, ctx.session.user.id, input.projectId, false);
      // Selected mutations belong to their origin, not every project sharing its repo.
      const mutationProject = sql`coalesce(${integrationInboxDeliveries.destinationProjectId}, ${integrationInboxDeliveries.createProjectId})`;
      const { sourceRefusal, localCopy, visibleDelivery } = forgeRefusalScope(
        project.accountId,
        project.id,
      );
      const scope = sql`CASE WHEN ${integrationInbox.eventClass} = 'input_mutation' AND ${mutationProject} IS NOT NULL
        THEN ${mutationProject} = ${project.id}
        WHEN ${sourceRefusal} THEN ${localCopy}
        ELSE (${integrationInboxDeliveries.createProjectId} = ${project.id} OR ${integrationInboxDeliveries.destinationProjectId} = ${project.id} OR ${integrationInboxDeliveries.candidates} @> ${JSON.stringify([{ projectId: project.id }])}::jsonb) END`;
      const cursor = input.cursor;
      const rows = await ctx.db
        .select({
          sourceRefusal,
          delivery: integrationInboxDeliveries,
          inbox: integrationInbox,
          sortAt: eventSortAt,
        })
        .from(integrationInboxDeliveries)
        .innerJoin(integrationInbox, eq(integrationInbox.id, integrationInboxDeliveries.inboxId))
        .where(
          and(
            scope,
            eq(integrationInboxDeliveries.accountId, project.accountId),
            sql`${integrationInbox.provider} IN ('github', 'gitlab')`,
            sql`${integrationInbox.eventClass} <> 'provider_state_fact'`,
            gte(integrationInboxDeliveries.admittedAt, sql`now() - interval '30 days'`),
            cursor
              ? sql`(${integrationInboxDeliveries.admittedAt}, ${integrationInboxDeliveries.id}) < (${cursor.at}::timestamptz, ${cursor.id}::uuid)`
              : undefined,
          ),
        )
        .orderBy(desc(integrationInboxDeliveries.admittedAt), desc(integrationInboxDeliveries.id))
        .limit(51);
      return {
        events: await projectLoopEvents(
          ctx.db,
          rows.slice(0, 50).map(visibleDelivery),
          new Map(rows.slice(0, 50).map((row) => [row.delivery.inboxId, row.inbox])),
        ),
        cursor: rows.length > 50 ? encodeEventCursor(rows[49]) : null,
      };
    }),
  previewSchedule: protectedProcedure
    .input(
      z.strictObject({
        projectId: z.string().min(1),
        cron: z.string().max(256),
        timezone: z.string().max(100),
        from: z.iso.datetime().optional(),
      }),
    )
    .query(async ({ ctx, input }) => {
      await authorize(ctx.db, ctx.session.user.id, input.projectId, false);
      return previewSchedule(
        input.cron,
        input.timezone,
        input.from ? new Date(input.from) : new Date(),
      );
    }),
  triggerCatalog: protectedProcedure
    .input(z.strictObject({ projectId: z.string().min(1), loopId: z.uuid().optional() }))
    .query(async ({ ctx, input }) => {
      const project = await authorize(ctx.db, ctx.session.user.id, input.projectId, false);
      const catalogProject = {
        id: project.id,
        slug: project.slug,
        repoUrl: null,
        forgeRepoId: null,
      };
      if (!input.loopId) return loopTriggerCatalog(catalogProject);
      const [subscription] = await ctx.db
        .select({
          provider: projectSubscriptions.provider,
          config: projectSubscriptions.authorityConfig,
        })
        .from(projectSubscriptions)
        .innerJoin(projectLoops, eq(projectLoops.id, projectSubscriptions.loopId))
        .where(
          and(
            eq(projectLoops.id, input.loopId),
            eq(projectLoops.projectId, project.id),
            eq(projectLoops.accountId, project.accountId),
            eq(projectSubscriptions.projectId, project.id),
            eq(projectSubscriptions.accountId, project.accountId),
            isNull(projectLoops.deletedAt),
          ),
        )
        .limit(1);
      const provider = subscription?.provider;
      if (provider !== "github" && provider !== "gitlab") return loopTriggerCatalog(catalogProject);
      const config = forgeRemoteSubscriptionConfigSchema.safeParse(subscription?.config).data;
      if (!config) return loopTriggerCatalog(catalogProject);
      const r = projectGitRemotes;
      const candidates = await ctx.db
        .select({ repoUrl: r.repoUrl, origin: r.origin, forgeRepoId: r.forgeRepoId })
        .from(r)
        .where(
          and(
            eq(r.accountId, project.accountId),
            eq(r.projectId, project.id),
            eq(r.state, "attached"),
            eq(r.gitProvider, provider),
            eq(r.forgeRepoId, config.repository.id),
            isNull(r.repositoryConflictRevision),
          ),
        );
      const matching = candidates.filter(
        (row) => new URL(row.origin).host === config.repository.host,
      );
      const [remote] = matching;
      return loopTriggerCatalog(
        matching.length === 1 && remote
          ? { ...catalogProject, repoUrl: remote.repoUrl, forgeRepoId: remote.forgeRepoId }
          : catalogProject,
      );
    }),
  listConnections: protectedProcedure
    .input(
      z.strictObject({
        projectId: z.string().min(1),
        authorityKind: z.string().min(1),
        eventType: z.string().min(1).optional(),
      }),
    )
    .query(async ({ ctx, input }) => {
      const project = await authorize(ctx.db, ctx.session.user.id, input.projectId, false);
      return checked(() =>
        ctx.db.transaction((tx) =>
          listLoopConnections(tx, project, input.authorityKind, input.eventType),
        ),
      );
    }),
  listDestinations: protectedProcedure
    .input(z.strictObject({ projectId: z.string() }))
    .query(async ({ ctx, input }) => {
      const project = await authorize(ctx.db, ctx.session.user.id, input.projectId, false);
      return listChannelDestinations(ctx.db, project);
    }),
  create: protectedProcedure.input(createLoopInput).mutation(async ({ ctx, input }) => {
    await authorize(ctx.db, ctx.session.user.id, input.projectId, true);
    const created = await checked(() =>
      withRoutingMetadataRetry(() =>
        ctx.db.transaction(async (tx) => {
          await prepareLoopCreation(tx, input);
          return createLoop(tx, input, ctx.session.user.id);
        }),
      ),
    );
    await publishLoopChanged(ctx.db, input.projectId);
    return created;
  }),
  publish: protectedProcedure.input(publishLoopInput).mutation(async ({ ctx, input }) => {
    const loop = await findLoop(ctx.db, ctx.session.user.id, input.loopId, true);
    const published = await checked(() =>
      withRoutingMetadataRetry(() =>
        ctx.db.transaction(async (tx) => {
          await prepareLoopRevision(tx, input.loopId, input);
          return publishLoopRevision(tx, input, ctx.session.user.id);
        }),
      ),
    );
    await publishLoopChanged(ctx.db, loop.projectId);
    return published;
  }),
  list: protectedProcedure
    .input(z.strictObject({ projectId: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      await authorize(ctx.db, ctx.session.user.id, input.projectId, false);
      const heads = await ctx.db
        .select({
          head: projectLoops,
          subscription: projectSubscriptions,
          revision: projectLoopRevisions,
        })
        .from(projectLoops)
        .leftJoin(projectSubscriptions, eq(projectSubscriptions.loopId, projectLoops.id))
        .leftJoin(projectLoopRevisions, eq(projectLoopRevisions.id, projectLoops.currentRevisionId))
        .where(and(eq(projectLoops.projectId, input.projectId), isNull(projectLoops.deletedAt)))
        .orderBy(asc(projectLoops.priority), asc(projectSubscriptions.id));
      const reasons = await currentLoopInvalidReasons(ctx.db, heads);
      const readUnsupported = unsupportedLoopProviderReader(ctx.db);
      const unsupported = await Promise.all(
        heads.map(({ subscription }) => readUnsupported(subscription)),
      );
      return heads.map(({ head, subscription, revision }, index) =>
        publicLoopDto(
          head,
          subscription,
          revision,
          reasons[index] ?? null,
          unsupported[index] != null,
        ),
      );
    }),
  get: protectedProcedure
    .input(loopIdInput)
    .query(async ({ ctx, input }) =>
      publicLoop(ctx.db, await findLoop(ctx.db, ctx.session.user.id, input.loopId, false)),
    ),
  setEnabled: protectedProcedure
    .input(loopIdInput.extend({ enabled: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      const loop = await findLoop(ctx.db, ctx.session.user.id, input.loopId, true);
      await withRoutingMetadataRetry(() =>
        ctx.db.transaction(async (tx) => {
          if (input.enabled) await prepareLoopRevision(tx, input.loopId);
          else await prepareLoopWithdrawal(tx, input.loopId);
          const { head, subscription } = await lockLoopNowait(tx, input.loopId);
          if (input.enabled) {
            const provider = await unsupportedLoopProviderReader(tx)(subscription);
            if (provider)
              throw new TRPCError({
                code: "PRECONDITION_FAILED",
                message: senderLinkUnavailableLoopCopy(provider),
              });
            await assertAccountNotDeletingAuthorityHeld(tx, head.accountId);
            await assertNormalWorkProjectAuthorityHeld(tx, head.projectId);
          }
          // Explicit seed choices survive reconciliation, including identical disable requests.
          if (head.systemKey !== null && head.seedEnabledOverride !== input.enabled)
            await tx
              .update(projectLoops)
              .set({ seedEnabledOverride: input.enabled })
              .where(eq(projectLoops.id, head.id));
          if (head.enabled === input.enabled && subscription.enabled === input.enabled) return;
          await lockCurrentDestination(tx, subscription);
          const before = subscriptionSnapshot(head, subscription);
          await tx
            .update(projectLoops)
            .set({ enabled: input.enabled, updatedAt: dbNow() })
            .where(eq(projectLoops.id, head.id));
          await tx
            .update(projectSubscriptions)
            .set({ enabled: input.enabled })
            .where(eq(projectSubscriptions.id, subscription.id));
          await notifySubscriptionLifecycle(tx, {
            event: input.enabled ? "enable" : "disable",
            before,
            after: { ...before, enabled: input.enabled },
            revisionId: head.currentRevisionId,
          });
        }),
      );
      await publishLoopChanged(ctx.db, loop.projectId);
      return { ok: true };
    }),
  /** Admits one off-cycle Schedule run; routing applies overlap and records the outcome in Events. */
  runNow: protectedProcedure.input(loopIdInput).mutation(async ({ ctx, input }) => {
    const head = await findLoop(ctx.db, ctx.session.user.id, input.loopId, true);
    const [subscription] = await ctx.db
      .select({ id: projectSubscriptions.id, provider: projectSubscriptions.provider })
      .from(projectSubscriptions)
      .where(eq(projectSubscriptions.loopId, head.id))
      .limit(1);
    if (subscription?.provider !== "schedule") invalid("Only Schedule loops can run now");
    let admitted;
    try {
      admitted = await runScheduleNow(ctx.db, subscription.id);
    } catch (error) {
      if (error instanceof IntegrationAdmissionRefused) invalid(loopReasonLabel(error.reason));
      throw error;
    }
    if (!admitted) invalid("Enable the loop to run it now");
    if (admitted.decision === "refused") invalid(loopReasonLabel(admitted.reason ?? "refused"));
    return { ok: true };
  }),
  reorder: protectedProcedure
    .input(
      z.strictObject({
        projectId: z.string().min(1),
        orderedLoopIds: z.array(z.uuid()).max(1000),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await authorize(ctx.db, ctx.session.user.id, input.projectId, true);
      await ctx.db.transaction(async (tx) => {
        await lockLoopOrder(tx, input.projectId);
        const heads = await tx
          .select({ id: projectLoops.id })
          .from(projectLoops)
          .where(and(eq(projectLoops.projectId, input.projectId), isNull(projectLoops.deletedAt)))
          .orderBy(asc(projectLoops.id))
          .for("update");
        const ids = new Set(input.orderedLoopIds);
        if (
          ids.size !== input.orderedLoopIds.length ||
          heads.length !== ids.size ||
          heads.some((head) => !ids.has(head.id))
        )
          invalid("Order must include every loop exactly once");
        for (const [priority, id] of input.orderedLoopIds.entries())
          await tx
            .update(projectLoops)
            .set({ priority, updatedAt: dbNow() })
            .where(eq(projectLoops.id, id));
      });
      await publishLoopChanged(ctx.db, input.projectId);
      return { ok: true };
    }),
  delete: protectedProcedure.input(loopIdInput).mutation(async ({ ctx, input }) => {
    const loop = await findLoop(ctx.db, ctx.session.user.id, input.loopId, true);
    await withRoutingMetadataRetry(() =>
      ctx.db.transaction(async (tx) => {
        await prepareLoopWithdrawal(tx, input.loopId);
        const { head, subscription } = await lockLoopNowait(tx, input.loopId);
        if (!head.deletable) invalid("System loop cannot be deleted");
        await lockCurrentDestination(tx, subscription);
        const [deleted] = await tx
          .update(projectLoops)
          .set({ deletedAt: dbNow(), enabled: false, updatedAt: dbNow() })
          .where(eq(projectLoops.id, head.id))
          .returning();
        if (!deleted) throw new Error("Loop missing");
        await tx
          .update(projectSubscriptions)
          .set({ enabled: false })
          .where(eq(projectSubscriptions.id, subscription.id));
        await notifySubscriptionLifecycle(tx, {
          event: "delete",
          before: subscriptionSnapshot(head, subscription),
          after: subscriptionSnapshot(deleted, { ...subscription, enabled: false }),
          revisionId: head.currentRevisionId,
        });
        await updateRoutingKeyOwners(tx, [subscription]);
      }),
    );
    await publishLoopChanged(ctx.db, loop.projectId);
    return { ok: true };
  }),
  rotateCredentials: protectedProcedure.input(loopIdInput).mutation(async ({ ctx, input }) => {
    await findLoop(ctx.db, ctx.session.user.id, input.loopId, true);
    return checked(() =>
      ctx.db.transaction(async (tx) => {
        const { subscription } = await lockLoop(tx, input.loopId);
        const kind = getAuthorityKind(subscription.authorityKind);
        if (!kind.rotateCredentials) invalid("Credential rotation is unsupported");
        await lockCurrentDestination(tx, subscription);
        return kind.rotateCredentials(tx, { subscriptionId: subscription.id });
      }),
    );
  }),
  setConnectionDefaultProject: protectedProcedure
    .input(
      z.strictObject({
        accountId: z.string().min(1).optional(),
        provider: z.string().min(1),
        connectionKey: z.string().min(1),
        projectId: z.string().min(1),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const project = await authorize(ctx.db, ctx.session.user.id, input.projectId, true);
      if (input.accountId && project.accountId !== input.accountId)
        invalid("Project belongs to a different account");
      await withRoutingMetadataRetry(() =>
        ctx.db.transaction(async (tx) => {
          const connection = {
            accountId: project.accountId,
            provider: input.provider,
            connectionKey: input.connectionKey,
          };
          await prepareConnectionDefault(tx, connection, input.projectId);
          await setConnectionDefaultProject(tx, connection, input.projectId);
        }),
      );
      return { ok: true };
    }),
  testMatch: protectedProcedure
    .input(
      loopIdInput.extend({
        payload: jsonValueSchema,
        eventType: z.string().min(1).optional(),
        sample: normalizedMatchSampleSchema.optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const head = await findLoop(ctx.db, ctx.session.user.id, input.loopId, false);
      const destinations = await listChannelDestinations(ctx.db, {
        id: head.projectId,
        accountId: head.accountId,
      });
      try {
        const preview = async (tx: Tx) => {
          const [subscription] = await tx
            .select()
            .from(projectSubscriptions)
            .where(eq(projectSubscriptions.loopId, head.id))
            .limit(1);
          if (!subscription) invalid(`Loop ${head.name} has no subscription to test against`);
          if (!head.currentRevisionId)
            invalid(`Loop ${head.name} is not published: it has no current revision`);
          const [revision] = await tx
            .select()
            .from(projectLoopRevisions)
            .where(eq(projectLoopRevisions.id, head.currentRevisionId))
            .limit(1);
          if (!revision) invalid("Revision not found");
          const previewSubscription = loopPreviewSubscription(subscription, input.sample);
          const authority = await getAuthorityKind(subscription.authorityKind).testMatchAuthority(
            tx,
            {
              accountId: head.accountId,
              projectId: head.projectId,
              subscriptionId: subscription.id,
              config: previewSubscription.authorityConfig,
              ...(["github", "gitlab"].includes(subscription.provider)
                ? {
                    occurrence: loopPreviewRows(
                      head,
                      previewSubscription,
                      input.payload,
                      ctx.session.user.id,
                      revision.id,
                      input.sample,
                      undefined,
                      input.eventType,
                    ).occurrence,
                  }
                : {}),
              actor: loopPreviewActor(subscription, input.sample),
              payload: input.payload,
            },
          );
          if ("refused" in authority && !authority.accessTarget)
            throw new MatchRollback({
              decision: "refused",
              reason: authority.refused,
              conditionResults: [],
              renderedIntent: null,
              runAsUserId: null,
              targetTaskId: null,
              check: publicAuthorityCheck(authority),
              winningLoopId: null,
              pending: [],
              channels: [],
            });
          const { inbox, delivery, occurrence } = loopPreviewRows(
            head,
            previewSubscription,
            input.payload,
            ctx.session.user.id,
            revision.id,
            input.sample,
            authority.accessTarget,
            input.eventType,
            authority.actor,
          );
          const { forgeRoutingEvidenceSchema } =
            await import("@/server/integrations/forge/remote-ingress-contracts");
          const snapshot =
            forgeRoutingEvidenceSchema.safeParse(authority.accessTarget?.frozen).data?.routing ??
            (await selectCandidateSnapshot(tx, occurrence, {
              accessTarget: authority.accessTarget,
            }));
          delivery.createProjectId = snapshot.createProjectId;
          delivery.candidates = snapshot.candidates;
          if (snapshot.projectRefusal)
            delivery.routingTrace.push({
              step: "project_selection",
              reason: snapshot.projectRefusal,
            });
          const plan = await planRouting(tx, delivery, {
            dryRun: true,
            viewerUserId: ctx.session.user.id,
            inbox,
          });
          throw new MatchRollback({
            decision: plan.decision,
            reason: plan.reason,
            conditionResults: plan.conditionResults,
            renderedIntent: plan.renderedIntent,
            previousChannelContext: plan.previousChannelContext,
            ...(delivery.routingTrace.some((entry) => entry.step === "wake_bot")
              ? {
                  diagnostics: delivery.routingTrace.filter((entry) => entry.step === "wake_bot"),
                }
              : {}),
            runAsUserId: plan.runAsUserId ?? null,
            targetTaskId: plan.targetTaskId ?? null,
            check: publicAuthorityCheck(authority),
            winningLoopId: plan.revision?.loopId ?? null,
            pending: plan.pending ?? [],
            channels: (plan.revision?.config.action === "create"
              ? materializationChannels(inbox, plan.revision)
              : plan.revision?.config.action === "follow_up" && plan.revision.config.attachAsChannel
                ? (() => {
                    const { channel } = deriveDeclaredTriggerChannel(inbox);
                    return channel ? [channel] : [];
                  })()
                : []
            ).map((channel) => ({
              provider: channel.provider,
              kind: channel.kind,
              result: channel.result,
              triggerOrigin: channel.triggerOrigin,
              destination: projectChannelCoordinates(
                channel.provider,
                channel.kind,
                channel.destination,
              ),
              label:
                destinations.find(
                  (option) =>
                    channelLogicalKey({
                      ...option,
                      result: channel.result,
                      triggerOrigin: channel.triggerOrigin,
                    }) === channelLogicalKey(channel),
                )?.label ??
                getIntegrationProvider(channel.provider).channelKinds?.[
                  channel.kind
                ]?.outbound?.label(channel.destination) ??
                `${channel.provider} · ${channel.kind}`,
            })),
          });
        };
        await ctx.db.transaction(preview, { isolationLevel: "repeatable read" });
      } catch (error) {
        if (error instanceof MatchRollback) return error.result;
        throw error;
      }
      throw new Error("Test match must roll back");
    }),
  listEvents: protectedProcedure
    .input(
      loopIdInput.extend({
        direction: z.literal("forward").optional(),
        decision: z
          .enum([
            "created",
            "followup",
            "deduped",
            "action",
            "ignored",
            "refused",
            "awaiting_decision",
            "awaiting_identity",
          ])
          .optional(),
        cursor: eventCursor.optional(),
      }),
    )
    .query(async ({ ctx, input }) => {
      const head = await findLoop(ctx.db, ctx.session.user.id, input.loopId, false);
      const [subscription] = await ctx.db
        .select()
        .from(projectSubscriptions)
        .where(eq(projectSubscriptions.loopId, head.id))
        .limit(1);
      const eventAvailability = subscription
        ? await ctx.db.transaction(async (tx) => {
            const authority = getAuthorityKind(subscription.authorityKind);
            if (!authority.listConnections) return null;
            const forge = (["github", "gitlab"] as const).some(
              (provider) => forgeAuthorityKind(provider) === subscription.authorityKind,
            );
            const pin = forge
              ? forgeRemoteSubscriptionConfigSchema.safeParse(subscription.authorityConfig).data
                  ?.repository
              : undefined;
            const connection = (
              await authority.listConnections(tx, {
                accountId: subscription.accountId,
                projectId: head.projectId,
              })
            ).find((option) => {
              if (option.key !== subscription.connectionKey) return false;
              if (!forge) return true;
              const candidate = forgeRemoteSubscriptionConfigSchema.safeParse(
                option.authorityConfig,
              ).data?.repository;
              return !!pin && candidate?.host === pin.host && candidate.id === pin.id;
            });
            return connection
              ? Object.fromEntries(
                  Object.entries(
                    await connectionEventAvailability(tx, {
                      accountId: subscription.accountId,
                      projectId: head.projectId,
                      authorityKind: subscription.authorityKind,
                      connection,
                    }),
                  ).filter(([type]) => subscription.eventTypes.includes(type)),
                )
              : Object.fromEntries(
                  subscription.eventTypes.map((type) => [
                    type,
                    {
                      state: "unavailable" as const,
                      reasonCode: "connection_inactive",
                      message: "Connection is unavailable",
                      checkedAt: null,
                    },
                  ]),
                );
          })
        : null;
      const states = Object.values(eventAvailability ?? {});
      const availability =
        states.find((state) => state.state === "unavailable") ??
        states.find((state) => state.state === "unknown") ??
        states[0] ??
        null;
      const { sourceRefusal, localCopy, visibleDelivery } = forgeRefusalScope(
        head.accountId,
        head.projectId,
      );
      const belongsToLoop = sql`(${integrationInboxDeliveries.eventsLoopId} = ${input.loopId}::uuid or ${integrationInboxDeliveries.selectedLoopId} = ${input.loopId}::uuid or ${integrationInboxDeliveries.candidates} @> ${JSON.stringify([{ loopId: input.loopId }])}::jsonb or ${integrationInboxDeliveries.candidates} @> ${JSON.stringify([{ templateId: input.loopId }])}::jsonb)`;
      const cursor = input.cursor;
      const rows = await ctx.db
        .select({
          sourceRefusal,
          delivery: integrationInboxDeliveries,
          inbox: integrationInbox,
          sortAt: eventSortAt,
        })
        .from(integrationInboxDeliveries)
        .leftJoin(integrationInbox, eq(integrationInbox.id, integrationInboxDeliveries.inboxId))
        .where(
          and(
            belongsToLoop,
            sql`CASE WHEN ${sourceRefusal} THEN ${localCopy} ELSE true END`,
            gte(integrationInboxDeliveries.admittedAt, sql`now() - interval '30 days'`),
            input.decision ? eq(integrationInboxDeliveries.decision, input.decision) : undefined,
            cursor
              ? sql`(${integrationInboxDeliveries.admittedAt}, ${integrationInboxDeliveries.id}) < (${cursor.at}::timestamptz, ${cursor.id}::uuid)`
              : undefined,
          ),
        )
        .orderBy(desc(integrationInboxDeliveries.admittedAt), desc(integrationInboxDeliveries.id))
        .limit(51);
      return {
        availability,
        eventAvailability,
        events: (
          await projectLoopEvents(
            ctx.db,
            rows.slice(0, 50).map(visibleDelivery),
            new Map(rows.slice(0, 50).map((row) => [row.delivery.inboxId, row.inbox])),
          )
        ).map((event, index) => {
          const inbox = rows[index]?.inbox;
          if (!inbox) return event;
          const type = listIntegrationProviders().find((provider) => provider.id === inbox.provider)
            ?.eventTypes[inbox.eventType];
          return {
            ...event,
            inbox: {
              ...event.inbox,
              eventClass: inbox.eventClass,
              actor: {
                providerUserId: inbox.actor.providerUserId.slice(0, 1024),
                ...(inbox.actor.uncUserId
                  ? { uncUserId: inbox.actor.uncUserId.slice(0, 1024) }
                  : {}),
                machine: inbox.actor.machine,
                isBot: inbox.actor.isBot,
              },
              occurrenceId: inbox.occurrenceId.slice(0, 1024),
              subjectKey: inbox.subjectKey?.slice(0, 1024) ?? null,
              conversationKey: inbox.conversationKey?.slice(0, 1024) ?? null,
              envelope: redactPublicPayload(event.inbox.envelope),
              payload: redactPublicPayload(
                projectProviderValue(
                  inbox.provider,
                  type?.publicPayload ? type.publicPayload(inbox) : event.inbox.payload,
                ),
              ),
            },
          };
        }),
        cursor: rows.length > 50 ? encodeEventCursor(rows[49]) : null,
      };
    }),
});
