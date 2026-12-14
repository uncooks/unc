import { and, asc, eq, inArray, isNull } from "drizzle-orm";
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
  forgeCoordinatesSchema,
  forgeSeedSystemKey,
  forgeSubscriptionConfigSchema,
  parseForgeConnectionKey,
  parseForgeSeedSystemKey,
  type ForgeAuthorityConfig,
  type ForgeFrozenAuthority,
  type ForgeProvider,
  type ForgeRepository,
} from "./contracts";

const CONTINUATION_OPEN = ["open", "reopenable", "pending_root"] as const;

interface ForgeConnectionTarget {
  projectId: string;
  provider: ForgeProvider;
  repository: Pick<ForgeRepository, "host" | "id">;
  connectionKey: string;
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
    .innerJoin(projectSubscriptions, eq(projectSubscriptions.loopId, projectLoops.id))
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
      const config = forgeSubscriptionConfigSchema.safeParse(row.authorityConfig);
      if (
        !config.success ||
        config.data.repository.host !== target.repository.host ||
        config.data.repository.id !== target.repository.id
      )
        return false;
      const seed =
        row.systemKey === null
          ? null
          : parseForgeSeedSystemKey(target.provider, target.repository, row.systemKey);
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
    config: ForgeAuthorityConfig;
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
        const seed = parseForgeSeedSystemKey(target.provider, repository, systemKey);
        const seeded = seed && parseForgeConnectionKey(target.provider, seed.connectionKey);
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
  target: ForgeConnectionTarget & { accountId: string; frozen: ForgeFrozenAuthority },
): Promise<void> {
  const { frozen } = target;
  const stale = (coordinates: JsonObject) => {
    const parsed = forgeCoordinatesSchema.safeParse(coordinates);
    return parsed.success &&
      parsed.data.host === frozen.repository.host &&
      parsed.data.repoId === frozen.repository.id &&
      parsed.data.connectionKey !== target.connectionKey
      ? parsed.data
      : null;
  };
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
    if (channel?.status !== "active" || !stale(channel.coordinates)) continue;
    const coordinates = moved(channel);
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
            eq(taskSubscriptions.keyScope, previousKey.scope),
            eq(taskSubscriptions.key, previousKey.key),
            inArray(taskSubscriptions.status, [...CONTINUATION_OPEN]),
          ),
        );
    await notifyTaskChannelLifecycle(tx, {
      reason: "rebind",
      taskId: channel.taskId,
      before: channel,
      after: updated,
    });
    await requestChannelStatusRefresh(tx, channel.taskId);
  }
}
