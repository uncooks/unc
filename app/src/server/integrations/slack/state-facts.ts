import { revokeSlackBindingToken } from "./teardown";
import { requestCanvasSyncForAccountIntegration } from "./canvas-sync-requests";
import { requestInstallationChannelRebind } from "../outbound/channel-rebind-demand";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import {
  accountIntegrations,
  projectIntegrations,
  projects,
  taskChannels,
  tasks,
} from "@/server/db/schema";
import { dbNow } from "@/server/db/sql-clock";
import { publishTaskEntitySources } from "@/server/engine/user-signals";
import type { Tx } from "@/server/task-state/tx";
import { collectPostcommitPublication } from "@/server/scheduler/dispatch-collection";
import { mergeDueDemandForColumn } from "@/server/scheduler/retry-demand";
import { closeTaskChannel } from "../outbound/channels";
import type { InboxDelivery, InboxOccurrence } from "../routing/registry";
import { invalidateSlackUser } from "./directory-cache";
import {
  lockSlackAccountIntegration,
  resetSlackBindingRosterForStateFact,
  recordSlackRateLimitForStateFact,
} from "./provider-storage";
import { asSlackAccountIntegration, type SlackClient, type SlackWorkspaceRow } from "./client";
import { slackStatePayloadSchema } from "./state-payload";
import { writeEntityName, expireEntityName } from "../entity-names";

/** Installation first, then bindings. No external work or independent commits. */
export async function disableInstallationForStateFact(
  tx: Tx,
  installationId: string,
  reason: "uninstalled" | "revoked",
): Promise<void> {
  await tx
    .update(accountIntegrations)
    .set({
      disabledAt: dbNow(),
      disabledReason: reason,
      lifecycleRevision: sql`${accountIntegrations.lifecycleRevision} + 1`,
      accessRevision: sql`${accountIntegrations.accessRevision} + 1`,
      teardownPendingAt: dbNow(),
      teardownNextAttemptAt: mergeDueDemandForColumn(
        accountIntegrations.teardownNextAttemptAt,
        dbNow(),
      ),
      updatedAt: dbNow(),
    })
    .where(eq(accountIntegrations.id, installationId));
  const bindings = await tx
    .select({ id: projectIntegrations.id })
    .from(projectIntegrations)
    .where(eq(projectIntegrations.accountIntegrationId, installationId))
    .orderBy(projectIntegrations.id)
    .for("update");
  for (const binding of bindings) {
    await tx
      .update(projectIntegrations)
      .set({
        disabledAt: sql`coalesce(${projectIntegrations.disabledAt}, ${dbNow()})`,
        disabledReason: sql`coalesce(${projectIntegrations.disabledReason}, ${reason})`,
        bindingRevision: sql`${projectIntegrations.bindingRevision} + 1`,
        teardownPendingAt: sql`coalesce(${projectIntegrations.teardownPendingAt}, ${dbNow()})`,
        teardownNextAttemptAt: mergeDueDemandForColumn(
          projectIntegrations.teardownNextAttemptAt,
          dbNow(),
        ),
        updatedAt: dbNow(),
      })
      .where(eq(projectIntegrations.id, binding.id));
  }
  await requestInstallationChannelRebind(tx, installationId, { disableAccess: true });
  await requestCanvasSyncForAccountIntegration(tx, installationId);
}

export async function rearmRosterForStateFact(tx: Tx, installationId: string): Promise<void> {
  const bindings = await tx
    .select({ id: projectIntegrations.id })
    .from(projectIntegrations)
    .where(
      and(
        eq(projectIntegrations.accountIntegrationId, installationId),
        isNull(projectIntegrations.disabledAt),
      ),
    )
    .orderBy(projectIntegrations.id)
    .for("update");
  await resetSlackBindingRosterForStateFact(
    tx,
    bindings.map((binding) => binding.id),
  );
  await tx
    .update(accountIntegrations)
    .set({
      rosterScanDueAt: mergeDueDemandForColumn(accountIntegrations.rosterScanDueAt, dbNow()),
      rosterRetryAttempts: 0,
      rosterRetryFirstFailedAt: null,
      rosterRetryNotBefore: null,
      rosterRetryGaveUpAt: null,
      rosterRetryLastError: null,
    })
    .where(eq(accountIntegrations.id, installationId));
}

export async function writeStateFactEntityName(
  tx: Tx,
  installationId: string,
  channelId: string,
  name: string | null,
): Promise<void> {
  await writeEntityName(
    tx,
    { accountIntegrationId: installationId, kind: "channel", externalId: channelId },
    name,
  );
  collectPostcommitPublication(
    tx,
    `slack-channel-name:${installationId}:${channelId}`,
    async (db) => {
      const channels = await matchingChannels(db, installationId, channelId);
      await publishTaskEntitySources(
        db,
        [...new Set(channels.map((c) => c.taskId))].map((taskId) => ({
          taskId,
          sources: ["account_integration_entities.channel_name"],
        })),
      );
    },
  );
}

async function matchingChannels(
  db: AppDb | Tx,
  installationId: string,
  channelId?: string,
  projectId?: string,
  limit?: number,
) {
  const query = db
    .select({ id: taskChannels.id, taskId: taskChannels.taskId })
    .from(taskChannels)
    .innerJoin(tasks, eq(tasks.id, taskChannels.taskId))
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .innerJoin(accountIntegrations, eq(accountIntegrations.accountId, projects.accountId))
    .where(
      and(
        eq(accountIntegrations.id, installationId),
        eq(taskChannels.provider, "slack"),
        inArray(taskChannels.status, ["pending", "active"]),
        sql`${taskChannels.coordinates}->>'installationId' = ${installationId}`,
        channelId === undefined
          ? undefined
          : sql`${taskChannels.coordinates}->>'channel' = ${channelId}`,
        projectId === undefined ? undefined : eq(tasks.projectId, projectId),
      ),
    )
    .orderBy(taskChannels.taskId, taskChannels.id);
  return limit === undefined ? query : query.limit(limit);
}

/** Provider facts only mutate channels and provider-owned state; never task lifecycle. */
export async function applyStateFact(
  tx: Tx,
  { inbox, delivery }: { inbox: InboxOccurrence; delivery: InboxDelivery },
): Promise<{ decision: "action" | "ignored"; reason: string | null }> {
  const parsed = slackStatePayloadSchema.safeParse(inbox.payload);
  if (!parsed.success || inbox.provider !== "slack")
    return { decision: "ignored", reason: "invalid_state_fact" };
  const fact = parsed.data;
  const installation = await lockSlackAccountIntegration(tx, inbox.connectionKey);
  if (
    !installation ||
    installation.accountId !== inbox.accountId ||
    installation.lifecycleRevision !== fact.lifecycleRevision ||
    installation.accessRevision !== fact.accessRevision ||
    delivery.status === "settled"
  ) {
    return { decision: "ignored", reason: "stale_state_fact" };
  }
  if (fact.type === "app_uninstalled" || fact.type === "tokens_revoked") {
    if (fact.type === "tokens_revoked" && !fact.botUserIds.includes(installation.botUserId))
      return { decision: "ignored", reason: "other_token_revoked" };
    if (installation.disabledAt) return { decision: "ignored", reason: "installation_disabled" };
    await disableInstallationForStateFact(
      tx,
      installation.id,
      fact.type === "app_uninstalled" ? "uninstalled" : "revoked",
    );
    return { decision: "action", reason: null };
  }
  if (installation.disabledAt) return { decision: "ignored", reason: "installation_disabled" };
  switch (fact.type) {
    case "channel_unarchive":
    case "group_unarchive":
      return { decision: "ignored", reason: "unarchive_noop" };
    case "channel_rename":
    case "group_rename":
      await writeStateFactEntityName(tx, installation.id, fact.channelId, fact.name);
      break;
    case "channel_archive":
    case "group_archive":
    case "channel_deleted":
    case "group_deleted":
    case "channel_left":
    case "group_left":
    case "member_left_channel": {
      if (fact.type === "member_left_channel" && fact.userId !== installation.botUserId)
        return { decision: "ignored", reason: "other_member_left" };
      const channels = await matchingChannels(tx, installation.id, fact.channelId);
      // Closure takes task → sorted routing keys → channel locks, matching root confirmation.
      for (const channel of channels) await closeTaskChannel(tx, channel.id, fact.type);
      break;
    }
    case "user_change":
      await expireEntityName(tx, {
        accountIntegrationId: installation.id,
        kind: "user",
        externalId: fact.userId,
      });
      collectPostcommitPublication(
        tx,
        `slack-user-invalidate:${installation.id}:${fact.userId}`,
        () => {
          invalidateSlackUser(installation.id, fact.userId);
          return Promise.resolve();
        },
      );
      break;
    case "team_join":
    case "subteam_created":
    case "subteam_updated":
    case "subteam_members_changed":
      await rearmRosterForStateFact(tx, installation.id);
      break;
    case "app_rate_limited":
      await recordSlackRateLimitForStateFact(tx, installation.id, fact.minute);
      break;
    case "link_shared":
      // The unfurl ran in `prepareStateFact`, which does nothing for an unhealthy installation.
      if (installation.healthCheckedAt === null || installation.healthError !== null)
        return { decision: "ignored", reason: "installation_unhealthy" };
      break;
  }
  return { decision: "action", reason: null };
}

/** Bounded demand drain; installation and binding fences serialize reinstall. */
export async function drainStateFactBindingTeardown(
  db: AppDb,
  bindingId: string,
  lease: import("./due-work/housekeeping-lease").SlackHousekeepingLease,
  now?: () => Date,
): Promise<import("@/server/scheduler/due-work").DueWorkOutcome | null> {
  const [snapshot] = await db
    .select()
    .from(projectIntegrations)
    .where(eq(projectIntegrations.id, bindingId))
    .limit(1);
  if (!snapshot) return null;
  return db.transaction(async (tx) => {
    const installation = await lockSlackAccountIntegration(tx, snapshot.accountIntegrationId);
    if (!installation) return null;
    const [binding] = await tx
      .select()
      .from(projectIntegrations)
      .where(eq(projectIntegrations.id, bindingId))
      .for("update");
    await lease.assert(tx);
    if (
      !binding?.disabledAt ||
      !binding.teardownPendingAt ||
      binding.bindingRevision !== snapshot.bindingRevision
    )
      return null;
    const channels = await matchingChannels(tx, installation.id, undefined, binding.projectId, 64);
    for (const channel of channels)
      await closeTaskChannel(tx, channel.id, binding.disabledReason ?? "installation_disabled");
    if (channels.length === 64) return { retryable: "teardown_pending" };
    await tx
      .update(projectIntegrations)
      .set({
        teardownPendingAt: null,
        teardownLastAttemptAt: now?.() ?? dbNow(),
        updatedAt: now?.() ?? dbNow(),
      })
      .where(eq(projectIntegrations.id, bindingId));
    if (installation.teardownPendingAt) {
      const due = now ? sql`${now()}::timestamptz` : dbNow();
      await tx
        .update(accountIntegrations)
        .set({
          teardownNextAttemptAt: mergeDueDemandForColumn(
            accountIntegrations.teardownNextAttemptAt,
            due,
          ),
        })
        .where(eq(accountIntegrations.id, installation.id));
    }
    return null;
  });
}

export async function drainStateFactInstallationTeardown(
  db: AppDb,
  installationId: string,
  lease: import("./due-work/housekeeping-lease").SlackHousekeepingLease,
  now?: () => Date,
  revokeClientFactory?: (installation: SlackWorkspaceRow) => Pick<SlackClient, "authRevoke">,
): Promise<import("@/server/scheduler/due-work").DueWorkOutcome | null> {
  const drained = await db.transaction(async (tx) => {
    const installation = await lockSlackAccountIntegration(tx, installationId);
    await lease.assert(tx);
    if (!installation?.disabledAt || !installation.teardownPendingAt) return null;
    const channels = await matchingChannels(tx, installationId, undefined, undefined, 64);
    for (const channel of channels)
      await closeTaskChannel(
        tx,
        channel.id,
        installation.disabledReason ?? "installation_disabled",
      );
    if (channels.length === 64) return { retryable: "teardown_pending" } as const;
    const [binding] = await tx
      .select({ id: projectIntegrations.id })
      .from(projectIntegrations)
      .where(
        and(
          eq(projectIntegrations.accountIntegrationId, installationId),
          sql`${projectIntegrations.teardownPendingAt} IS NOT NULL`,
        ),
      )
      .limit(1);
    if (binding) return { retryable: "teardown_pending" } as const;
    if (installation.disabledReason === "disconnected") return { revoke: installation };
    await tx
      .update(accountIntegrations)
      .set({
        teardownPendingAt: null,
        teardownLastAttemptAt: now?.() ?? dbNow(),
        updatedAt: now?.() ?? dbNow(),
      })
      .where(eq(accountIntegrations.id, installationId));
    return null;
  });
  if (!drained || !("revoke" in drained)) return drained;
  const installationToRevoke = drained.revoke;
  if (!installationToRevoke)
    throw new Error("Slack installation teardown requires a revocation runtime");
  // Revocation is external I/O; the durable demand remains pending until a fenced completion.
  await revokeSlackBindingToken(db, asSlackAccountIntegration(installationToRevoke), {
    clientFactory: revokeClientFactory,
    beforeAttempt: lease.beforeAttempt,
  });
  return db.transaction(async (tx) => {
    const current = await lockSlackAccountIntegration(tx, installationId);
    await lease.assert(tx);
    if (
      !current ||
      current.lifecycleRevision !== installationToRevoke.lifecycleRevision ||
      current.disabledReason !== "disconnected" ||
      !current.teardownPendingAt
    )
      return null;
    await tx
      .update(accountIntegrations)
      .set({
        teardownPendingAt: null,
        teardownLastAttemptAt: now?.() ?? dbNow(),
        updatedAt: now?.() ?? dbNow(),
      })
      .where(eq(accountIntegrations.id, installationId));
    return null;
  });
}
