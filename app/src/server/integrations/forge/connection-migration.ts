import { isDeepStrictEqual } from "node:util";
import { and, asc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { legacyOriginId, matchesClone, originalPatAuthority } from "@/server/git/legacy-authority";
import { repositoryCoordinates } from "@/server/git/repo-url";
import type { AppDb } from "@/server/db/client";
import type { JsonObject } from "@/lib/json-value";
import {
  projectLoops,
  projectSubscriptions,
  projectLoopRevisions,
  taskChannels,
  taskStates,
  taskSubscriptions,
  tasks,
  integrationOutbox,
} from "@/server/db/schema";
import { lockTaskBatch } from "@/server/task-state/task-batch-locks";
import type { Tx } from "@/server/task-state/tx";
import { lockRoutingKeys } from "../routing/claims";
import { channelRoutingKey } from "../routing/channels";
import { rebindLoopAuthority } from "../routing/loop-publication";
import { notifyTaskChannelLifecycle } from "../routing/registry";
import { requestChannelStatusRefresh } from "../outbound/status-refresh";
import { forgeChannelRevisions } from "./authority";
import { forgePublicCoordinatesSchema } from "./destinations";
import {
  forgeAuthorityKind,
  forgeConnectionKey,
  forgeCoordinatesSchema,
  forgeRemoteCoordinatesSchema,
  forgeSeedSystemKey,
  forgeSubscriptionConfigSchema,
  forgeRemoteSubscriptionConfigSchema,
  parseForgeConnectionKey,
  parseForgeRemoteConnectionKey,
  parseForgeSeedSystemKey,
  type ForgeRemoteAuthorityConfig,
  type ForgeRemoteAuthority,
  type ForgeRoutingAuthority,
  type ForgeProvider,
  type ForgeRepository,
} from "./contracts";

const CONTINUATION_OPEN = ["open", "reopenable", "pending_root"] as const;

interface ForgeConnectionTarget {
  projectId: string;
  provider: ForgeProvider;
  repository: Pick<ForgeRepository, "host" | "id">;
  connectionKey: string;
  remote?: ForgeRemoteAuthority;
}

export interface ForgeLoopAdoption {
  loopId: string;
  runAsUserId: string | null;
}

/**
 * Unlocked discovery of the repository's live Forge loops still pinned to another
 * connection, including seeds whose identity names one. Preparation locks their
 * run-as members; locked publication refuses drift through the metadata retry.
 */
export async function discoverForgeLoopAdoptions(
  db: AppDb | Tx,
  target: ForgeConnectionTarget,
): Promise<ForgeLoopAdoption[]> {
  const rows = await db
    .select({
      loopId: projectLoops.id,
      systemKey: projectLoops.systemKey,
      connectionKey: projectSubscriptions.connectionKey,
      authorityConfig: projectSubscriptions.authorityConfig,
      runAsUserId: projectLoopRevisions.runAsUserId,
    })
    .from(projectLoops)
    .innerJoin(
      projectSubscriptions,
      and(
        eq(projectSubscriptions.loopId, projectLoops.id),
        eq(projectSubscriptions.projectId, projectLoops.projectId),
      ),
    )
    .innerJoin(projectLoopRevisions, eq(projectLoopRevisions.id, projectLoops.currentRevisionId))
    .where(
      and(
        eq(projectLoops.projectId, target.projectId),
        isNull(projectLoops.deletedAt),
        eq(projectSubscriptions.provider, target.provider),
        eq(projectSubscriptions.authorityKind, forgeAuthorityKind(target.provider)),
      ),
    )
    .orderBy(asc(projectLoops.id));
  return rows
    .filter((row) => {
      const config = (
        target.remote ? forgeRemoteSubscriptionConfigSchema : forgeSubscriptionConfigSchema
      ).safeParse(row.authorityConfig);
      if (
        !config.success ||
        (config.data.via === "pat" && config.data.projectId !== target.projectId) ||
        forgeConnectionKey(target.provider, config.data) !== row.connectionKey ||
        config.data.repository.host !== target.repository.host ||
        config.data.repository.id !== target.repository.id
      )
        return false;
      const seed =
        row.systemKey === null
          ? null
          : parseForgeSeedSystemKey(
              target.provider,
              target.repository,
              row.systemKey,
              target.remote ? "remote" : "scalar",
            );
      return (
        row.connectionKey !== target.connectionKey ||
        (seed !== null && seed.connectionKey !== target.connectionKey)
      );
    })
    .map((row) => ({ loopId: row.loopId, runAsUserId: row.runAsUserId }));
}

interface FixedChannel {
  provider: string;
  kind: string;
  destination: object;
}

/**
 * A fixed conversation on this repository follows the loop to the current connection;
 * its frozen authority is dropped so publication and delivery freeze the new one.
 */
function movedDestination<T extends FixedChannel>(target: ForgeConnectionTarget, channel: T): T {
  const coordinates = forgePublicCoordinatesSchema.safeParse(channel.destination);
  if (
    channel.provider !== target.provider ||
    !["issue_comment", "pr_comment"].includes(channel.kind) ||
    !coordinates.success ||
    coordinates.data.host !== target.repository.host ||
    coordinates.data.repoId !== target.repository.id ||
    coordinates.data.connectionKey === target.connectionKey
  )
    return channel;
  const destination = Object.fromEntries(
    Object.entries(channel.destination).filter(([key]) => key !== "authority"),
  );
  return { ...channel, destination: { ...destination, connectionKey: target.connectionKey } };
}

/** Republish discovered loops on the current connection and move their seed identities. */
export async function adoptForgeLoops(
  tx: Tx,
  target: ForgeConnectionTarget & {
    config: ForgeRemoteAuthorityConfig;
    createdBy: string;
    adoptions: readonly ForgeLoopAdoption[];
  },
): Promise<void> {
  const repository = { host: target.repository.host, id: target.repository.id };
  const authorityConfig = { ...target.config, repository };
  for (const { loopId } of target.adoptions)
    await rebindLoopAuthority(tx, {
      loopId,
      authorityConfig,
      createdBy: target.createdBy,
      rewriteDefinition: (definition) =>
        definition.action === "create" && definition.config.channels
          ? {
              ...definition,
              config: {
                ...definition.config,
                channels: definition.config.channels.map((channel) =>
                  "destination" in channel ? movedDestination(target, channel) : channel,
                ),
              },
            }
          : definition,
      rekeySeed(systemKey) {
        const seed = parseForgeSeedSystemKey(
          target.provider,
          repository,
          systemKey,
          target.remote ? "remote" : "scalar",
        );
        const parse = target.remote ? parseForgeRemoteConnectionKey : parseForgeConnectionKey;
        const seeded = seed && parse(target.provider, seed.connectionKey);
        return seed && seeded && seed.connectionKey !== target.connectionKey
          ? {
              systemKey: forgeSeedSystemKey(
                target.provider,
                target.connectionKey,
                repository,
                seed.suffix,
              ),
              seededAuthorityConfig: { ...seeded, repository },
            }
          : null;
      },
    });
}

/**
 * Move the project's active conversation channels for this repository, and their
 * continuation claims, onto the frozen current connection. The caller holds the
 * account/provider/project prefix; tasks, states, routing keys and channels follow.
 */
export async function rebindForgeTaskChannels(
  tx: Tx,
  target: ForgeConnectionTarget & { accountId: string; frozen: ForgeRoutingAuthority },
): Promise<void> {
  const { frozen } = target;
  const remote = "mode" in frozen ? frozen : null;
  const stale = (coordinates: JsonObject) => {
    const staged = remote ? forgeRemoteCoordinatesSchema.safeParse(coordinates).data : null;
    const value = staged ?? forgeCoordinatesSchema.safeParse(coordinates).data;
    if (!value || value.host !== frozen.repository.host || value.repoId !== frozen.repository.id)
      return null;
    if (!remote) return value.connectionKey !== target.connectionKey ? value : null;

    const { authority } = value;
    if (
      authority.accountId !== target.accountId ||
      authority.provider !== target.provider ||
      authority.repository.id !== value.repoId ||
      authority.repository.host !== value.host ||
      authority.repository.fullPath !== value.repoPath ||
      forgeConnectionKey(authority.provider, authority.config) !== value.connectionKey ||
      !matchesClone(
        repositoryCoordinates(remote.repository.url),
        authority.repository.url,
        remote.provider,
      )
    )
      return null;
    if (staged) {
      return staged.authority.anchor.remoteId === remote.anchor.remoteId &&
        staged.authority.anchor.projectId === target.projectId &&
        !isDeepStrictEqual(staged.authority, remote)
        ? staged
        : null;
    }
    // Scalar history is never adopted from a sibling, and matching logical keys
    // retain their existing witness instead of renewing it onto a new generation.
    if (
      "mode" in authority ||
      value.connectionKey === target.connectionKey ||
      remote.anchor.remoteId !== legacyOriginId(target) ||
      authority.config.via !== "pat" ||
      authority.config.projectId !== target.projectId ||
      authority.lifecycleRevision !== null ||
      authority.accessRevision !== null ||
      authority.secretId === null ||
      authority.secretUpdatedAt === null
    )
      return null;
    return value;
  };
  const liveStatuses = remote ? (["open", "reopenable"] as const) : CONTINUATION_OPEN;
  const candidates = (
    await tx
      .select({ channel: taskChannels })
      .from(taskChannels)
      .innerJoin(tasks, eq(tasks.id, taskChannels.taskId))
      .where(
        and(
          eq(tasks.projectId, target.projectId),
          eq(taskChannels.provider, target.provider),
          inArray(taskChannels.kind, ["issue_comment", "pr_comment"]),
          eq(taskChannels.status, "active"),
        ),
      )
      .orderBy(asc(taskChannels.taskId), asc(taskChannels.id))
  )
    .map(({ channel }) => channel)
    .filter((channel) => stale(channel.coordinates));
  if (!candidates.length) return;
  const taskIds = [...new Set(candidates.map((channel) => channel.taskId))].sort();
  const locked = await lockTaskBatch(tx, taskIds);
  for (const { id: taskId } of locked)
    await tx
      .select({ taskId: taskStates.taskId })
      .from(taskStates)
      .where(eq(taskStates.taskId, taskId))
      .for("update");
  // The path follows the freshly validated repository so coordinates match their authority.
  const moved = (channel: typeof taskChannels.$inferSelect): JsonObject => ({
    ...channel.coordinates,
    connectionKey: target.connectionKey,
    repoPath: frozen.repository.fullPath,
    authority: frozen,
  });
  const keyOf = (channel: typeof taskChannels.$inferSelect, destination: JsonObject) =>
    channelRoutingKey(target.accountId, {
      provider: channel.provider,
      kind: channel.kind,
      destination,
      result: channel.result,
      triggerOrigin: false,
    });
  const claims = await tx
    .select({ keyScope: taskSubscriptions.keyScope, key: taskSubscriptions.key })
    .from(taskSubscriptions)
    .where(inArray(taskSubscriptions.taskId, taskIds));
  await lockRoutingKeys(tx, [
    ...claims.map((claim) => ({ scope: claim.keyScope, key: claim.key })),
    ...candidates.flatMap((channel) => {
      const key = keyOf(channel, moved(channel));
      return key ? [key] : [];
    }),
  ]);
  for (const snapshot of candidates) {
    const [channel] = await tx
      .select()
      .from(taskChannels)
      .where(eq(taskChannels.id, snapshot.id))
      .for("update");
    if (
      channel?.status !== "active" ||
      (remote &&
        (channel.taskId !== snapshot.taskId ||
          channel.kind !== snapshot.kind ||
          channel.provider !== snapshot.provider ||
          channel.manual !== snapshot.manual ||
          !isDeepStrictEqual(channel.coordinates, snapshot.coordinates)))
    )
      continue;
    const previous = stale(channel.coordinates);
    if (!previous) continue;
    if (remote) {
      const { authority } = previous;
      const revisions = forgeChannelRevisions(authority);
      if (
        channel.accessRevision !== revisions.accessRevision ||
        channel.bindingRevision !== revisions.bindingRevision ||
        previous.targetKind !== (channel.kind === "issue_comment" ? "issue" : "pr")
      )
        continue;
      if (!("mode" in authority)) {
        const mapped =
          authority.secretId &&
          authority.secretUpdatedAt &&
          (await originalPatAuthority(tx, {
            accountId: target.accountId,
            projectId: target.projectId,
            provider: target.provider,
            repoUrl: authority.repository.url,
            forgeRepoId: authority.repository.id,
            secretId: authority.secretId,
            secretUpdatedAt: authority.secretUpdatedAt,
          }));
        if (!mapped || mapped.remoteId !== remote.anchor.remoteId) continue;
      }
      const [task] = await tx
        .select({ remoteId: tasks.remoteId, projectId: tasks.projectId })
        .from(tasks)
        .where(eq(tasks.id, channel.taskId));
      if (
        !task ||
        task.projectId !== target.projectId ||
        (task.remoteId !== null && task.remoteId !== remote.anchor.remoteId)
      )
        continue;
      // Do not change the channel underneath an unsent or unresolved provider obligation.
      const [outstanding] = await tx
        .select({ id: integrationOutbox.id })
        .from(integrationOutbox)
        .where(
          and(
            eq(integrationOutbox.channelId, channel.id),
            or(
              sql`${integrationOutbox.providerDispatchLeaseUntil} > now()`,
              sql`${integrationOutbox.status} NOT IN ('sent','superseded') AND NOT (
                ${integrationOutbox.status} IN ('failed','unconfirmed') AND
                ${integrationOutbox.resolution} IS NOT DISTINCT FROM 'dismissed' AND
                ${integrationOutbox.resolvedAt} IS NOT NULL AND ${integrationOutbox.dueAt} IS NULL)`,
              sql`${integrationOutbox.claimToken} IS NOT NULL`,
              sql`${integrationOutbox.reconcileClaimToken} IS NOT NULL`,
              sql`${integrationOutbox.reconcileDueAt} IS NOT NULL`,
            ),
          ),
        )
        .limit(1);
      if (outstanding) continue;
      if (!channel.manual) {
        const previousKey = keyOf(channel, channel.coordinates);
        if (!previousKey) continue;
        const [claim] = await tx
          .select({ id: taskSubscriptions.id })
          .from(taskSubscriptions)
          .where(
            and(
              eq(taskSubscriptions.channelId, channel.id),
              eq(taskSubscriptions.accountId, target.accountId),
              eq(taskSubscriptions.projectId, target.projectId),
              eq(taskSubscriptions.taskId, channel.taskId),
              eq(taskSubscriptions.purpose, "continuation"),
              eq(taskSubscriptions.keyScope, previousKey.scope),
              eq(taskSubscriptions.key, previousKey.key),
              eq(taskSubscriptions.triggerConnectionKey, previous.connectionKey),
              inArray(taskSubscriptions.status, [...liveStatuses]),
            ),
          )
          .limit(1);
        if (!claim) continue;
      }
    }
    const coordinates = moved(channel);
    const priorReply = remote && forgeRemoteCoordinatesSchema.safeParse(channel.coordinates).data;
    if (
      remote &&
      channel.manual &&
      channel.attachedByUserId &&
      !channel.result &&
      channel.privacy === "public" &&
      priorReply &&
      !priorReply.confidential &&
      isDeepStrictEqual(priorReply.sourceAuthority, priorReply.authority)
    ) {
      // Manual attachment uses the same repository grant for source and destination.
      // An authenticated inbound source is a separate witness and must never be renewed here.
      coordinates.sourceAuthority = remote;
    }
    // Manual channels share the conversation for read/post without owning its continuation.
    const previousKey = channel.manual ? null : keyOf(channel, channel.coordinates);
    const nextKey = channel.manual ? null : keyOf(channel, coordinates);
    if (!channel.manual) {
      if (!previousKey || !nextKey) continue;
      const [holder] = await tx
        .select({ id: taskSubscriptions.id })
        .from(taskSubscriptions)
        .where(
          and(
            eq(taskSubscriptions.purpose, "continuation"),
            eq(taskSubscriptions.keyScope, nextKey.scope),
            eq(taskSubscriptions.key, nextKey.key),
            inArray(taskSubscriptions.status, [...CONTINUATION_OPEN]),
            remote ? sql`${taskSubscriptions.channelId} IS DISTINCT FROM ${channel.id}` : undefined,
          ),
        )
        .limit(1);
      // The conversation already continues elsewhere on the new connection.
      if (holder) continue;
    }
    const [updated] = await tx
      .update(taskChannels)
      .set({ coordinates, ...forgeChannelRevisions(frozen) })
      .where(eq(taskChannels.id, channel.id))
      .returning();
    if (!updated) continue;
    if (previousKey && nextKey)
      await tx
        .update(taskSubscriptions)
        .set({
          keyScope: nextKey.scope,
          key: nextKey.key,
          triggerConnectionKey: target.connectionKey,
        })
        .where(
          and(
            eq(taskSubscriptions.channelId, channel.id),
            eq(taskSubscriptions.purpose, "continuation"),
            remote ? eq(taskSubscriptions.accountId, target.accountId) : undefined,
            remote ? eq(taskSubscriptions.projectId, target.projectId) : undefined,
            remote ? eq(taskSubscriptions.taskId, channel.taskId) : undefined,
            remote ? eq(taskSubscriptions.triggerConnectionKey, previous.connectionKey) : undefined,
            eq(taskSubscriptions.keyScope, previousKey.scope),
            eq(taskSubscriptions.key, previousKey.key),
            inArray(taskSubscriptions.status, [...liveStatuses]),
          ),
        );
    if (remote) continue;
    await notifyTaskChannelLifecycle(tx, {
      reason: "rebind",
      taskId: channel.taskId,
      before: channel,
      after: updated,
    });
    await requestChannelStatusRefresh(tx, channel.taskId);
  }
}
