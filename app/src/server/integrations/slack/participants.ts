import { and, eq, ne } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { taskChannels, tasks, projects } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import { filterTasksForUser } from "@/server/trpc/access";
import type { SlackBindingContext, SlackBindingAuthorityContext } from "./access";
import { defaultSlackClientFactory, type SlackClientFactory, type SlackClient } from "./client";
import { readSlackRoutingBinding, readSlackRoutingBindingRuntime } from "./routing-authority";
import { slackClientIntegration } from "./binding-context";
import { canViewerSeeTaskChannel } from "../outbound/channel-read";
import { prepareChannelViewerAccess } from "../routing/viewer-access";
import { readEntityNamesForIds } from "../entity-names";
import { slackCoordinatesSchema } from "./routing-types";

export interface SlackTaskContext {
  context: SlackBindingContext;
  channel: string;
  threadTs: string;
  client: SlackClient;
}

/** Resolve an accessible origin channel for best-effort task presentation. */
export async function loadSlackTaskContext(
  db: AppDb,
  taskId: string,
  clientFactory: SlackClientFactory = defaultSlackClientFactory,
  viewerUserId?: string,
): Promise<SlackTaskContext | null> {
  const channels = await db
    .select({
      channel: taskChannels,
      task: tasks,
      accountId: projects.accountId,
      projectId: projects.id,
    })
    .from(taskChannels)
    .innerJoin(tasks, eq(tasks.id, taskChannels.taskId))
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(
      and(
        eq(taskChannels.taskId, taskId),
        eq(taskChannels.provider, "slack"),
        eq(taskChannels.side, false),
        eq(taskChannels.status, "active"),
      ),
    )
    .orderBy(taskChannels.createdAt, taskChannels.id);
  channels.sort(
    (a, b) =>
      Number(b.channel.logicalKey === b.task.integrationOriginChannelKey) -
      Number(a.channel.logicalKey === a.task.integrationOriginChannelKey),
  );
  for (const { channel, accountId, projectId } of channels) {
    const { installationId, channel: channelId, thread_ts } = channel.coordinates;
    if (
      typeof installationId !== "string" ||
      typeof channelId !== "string" ||
      typeof thread_ts !== "string"
    )
      continue;
    if (
      viewerUserId &&
      !(await db.transaction((tx) =>
        canViewerSeeTaskChannel(tx, { accountId, projectId, userId: viewerUserId }, channel),
      ))
    )
      continue;
    const context = await readSlackRoutingBindingRuntime(db, accountId, installationId, projectId);
    if (!context) continue;
    return {
      context,
      channel: channelId,
      threadTs: thread_ts,
      client: clientFactory(slackClientIntegration(context)),
    };
  }
  return null;
}

/** Resolve immutable Slack origin for cached display reads under current viewer access. */
export async function loadSlackOriginBindingContext(
  db: AppDb,
  taskId: string,
  viewerUserId: string,
): Promise<SlackBindingAuthorityContext | null> {
  const [row] = await db
    .select({ channel: taskChannels, accountId: projects.accountId, projectId: projects.id })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .innerJoin(
      taskChannels,
      and(
        eq(taskChannels.taskId, tasks.id),
        eq(taskChannels.logicalKey, tasks.integrationOriginChannelKey),
        eq(taskChannels.provider, "slack"),
      ),
    )
    .where(eq(tasks.id, taskId));
  if (!row || typeof row.channel.coordinates.installationId !== "string") return null;
  if (
    !(await db.transaction((tx) =>
      canViewerSeeTaskChannel(
        tx,
        { accountId: row.accountId, projectId: row.projectId, userId: viewerUserId },
        row.channel,
      ),
    ))
  )
    return null;
  return readSlackRoutingBinding(
    db,
    row.accountId,
    row.channel.coordinates.installationId,
    row.projectId,
  );
}

/** Resolve cached names from a specific visible task channel, including side channels. */
export async function readSlackChannelMentionNames(
  db: AppDb,
  input: {
    taskId: string;
    projectId: string;
    channelId: string;
    viewerUserId: string;
    ids: readonly string[];
  },
): Promise<Record<string, string>> {
  const { taskId, projectId, channelId, viewerUserId, ids } = input;
  const readChannel = async (reader: AppDb | Tx) => {
    const [row] = await reader
      .select({ channel: taskChannels, accountId: projects.accountId })
      .from(taskChannels)
      .innerJoin(tasks, eq(tasks.id, taskChannels.taskId))
      .innerJoin(projects, eq(projects.id, tasks.projectId))
      .where(
        and(
          eq(taskChannels.id, channelId),
          eq(taskChannels.taskId, taskId),
          eq(tasks.projectId, projectId),
          eq(taskChannels.provider, "slack"),
          ne(taskChannels.status, "closed"),
        ),
      );
    return row;
  };
  if (!(await filterTasksForUser(db, viewerUserId, [taskId])).length) return {};
  const initial = await readChannel(db);
  if (!initial) return {};
  const prepared =
    initial.channel.privacy === "private"
      ? await prepareChannelViewerAccess(db, channelId, viewerUserId).catch(() => null)
      : undefined;
  if (prepared === null) return {};

  const readNames = async (tx: Tx) => {
    if (!(await filterTasksForUser(tx, viewerUserId, [taskId])).length) return {};
    const row = await readChannel(tx);
    if (
      !row ||
      !(await canViewerSeeTaskChannel(
        tx,
        { accountId: row.accountId, projectId, userId: viewerUserId },
        row.channel,
        prepared,
      ))
    )
      return {};
    const coordinates = slackCoordinatesSchema.safeParse(row.channel.coordinates);
    if (!coordinates.success) return {};
    const binding = await readSlackRoutingBinding(
      tx,
      row.accountId,
      coordinates.data.installationId,
      projectId,
    );
    if (!binding) return {};
    return Object.fromEntries(
      await readEntityNamesForIds(tx, {
        accountIntegrationId: binding.integration.id,
        kind: "user",
        externalIds: ids,
      }),
    );
  };
  // As in the channel roster, a failed private access verification is invisible.
  return prepared ? db.transaction(readNames).catch(() => ({})) : db.transaction(readNames);
}
