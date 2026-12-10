import type { ChannelAttachmentRequestJson } from "@/server/db/json-types";
import { projectChannelCoordinates } from "@/server/integrations/routing/channel-projection";
import { and, asc, eq, ne, sql, type SQLWrapper } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { taskChannels, tasks, users } from "@/server/db/schema";
import {
  listIntegrationProviders,
  type TaskChannelRow,
} from "@/server/integrations/routing/registry";
import { formatChannelPrivacyMarker } from "./delivery";
import type { Tx } from "@/server/task-state/tx";

export interface ChannelDescription {
  id: string;
  provider: string;
  kind: string;
  label: string;
  result: boolean;
  side: boolean;
  privacy: "public" | "private";
  ownerName: string | null;
  postable: boolean;
  supportedOps: string[];
}

type ChannelDescriptionSource = Pick<
  TaskChannelRow,
  "id" | "provider" | "kind" | "coordinates" | "result" | "side" | "privacy"
>;
type PromptChannelSource = ChannelDescriptionSource & Pick<TaskChannelRow, "logicalKey" | "status">;

/** Ordered scalar projection for a task's contiguous DB-only prompt preparation. */
export function taskPromptChannelRowsSql(taskId: SQLWrapper) {
  return sql<{ channel: PromptChannelSource; ownerName: string | null }[]>`(
    SELECT coalesce(jsonb_agg(jsonb_build_object(
      'channel', jsonb_build_object('id', task_channels.id, 'provider', task_channels.provider,
        'kind', task_channels.kind, 'coordinates', task_channels.coordinates,
        'result', task_channels.result, 'side', task_channels.side, 'privacy', task_channels.privacy,
        'logicalKey', task_channels.logical_key, 'status', task_channels.status),
      'ownerName', users.name) ORDER BY task_channels.created_at, task_channels.id), '[]'::jsonb)
    FROM task_channels LEFT JOIN users ON users.id = task_channels.owner_user_id
    WHERE task_channels.task_id = ${taskId})`;
}

export function taskPromptChannelsFromRows(
  taskId: string,
  origin: string | null,
  rows: readonly { channel: PromptChannelSource; ownerName: string | null }[],
) {
  return {
    taskId,
    descriptions: rows
      .filter(({ channel }) => channel.status !== "closed")
      .map(({ channel, ownerName }) => describeChannel(channel, ownerName)),
    slackOrigin: rows.some(
      ({ channel }) =>
        channel.provider === "slack" &&
        ["channel", "thread", "dm"].includes(channel.kind) &&
        !channel.side &&
        channel.logicalKey === origin,
    ),
  };
}

/** Advisory prompt inventory, including the frozen origin of closed channels. */
export async function loadTaskPromptChannels(db: AppDb, taskId: string) {
  const rows = await db
    .select({
      channel: taskChannels,
      ownerName: users.name,
      origin: tasks.integrationOriginChannelKey,
    })
    .from(taskChannels)
    .innerJoin(tasks, eq(tasks.id, taskChannels.taskId))
    .leftJoin(users, eq(users.id, taskChannels.ownerUserId))
    .where(eq(tasks.id, taskId))
    .orderBy(asc(taskChannels.createdAt), asc(taskChannels.id));
  return taskPromptChannelsFromRows(taskId, rows[0]?.origin ?? null, rows);
}

export type TaskPromptChannels = Awaited<ReturnType<typeof loadTaskPromptChannels>>;

export function describeChannel(
  channel: ChannelDescriptionSource,
  ownerName: string | null,
): ChannelDescription {
  const spec = listIntegrationProviders().find((provider) => provider.id === channel.provider)
    ?.channelKinds?.[channel.kind]?.outbound;
  return {
    id: channel.id,
    provider: channel.provider,
    kind: channel.kind,
    label:
      spec?.label(projectChannelCoordinates(channel.provider, channel.kind, channel.coordinates)) ??
      `${channel.provider}/${channel.kind}`,
    result: channel.result,
    side: channel.side,
    privacy: channel.privacy,
    ownerName,
    postable: spec?.postable ?? false,
    supportedOps: [...(spec?.supportedOps ?? [])],
  };
}

/** Coordinator-only inventory. Human-facing adapters use listChannelsVisibleFrom instead. */
export async function listTaskChannelDescriptions(
  db: AppDb | Tx,
  taskId: string,
): Promise<ChannelDescription[]> {
  return (await loadTaskChannelInventory(db, taskId)).descriptions;
}

/** One current inventory for a caller's contiguous DB-only preparation. */
export async function loadTaskChannelInventory(db: AppDb | Tx, taskId: string) {
  const rows = await db
    .select({ channel: taskChannels, ownerName: users.name })
    .from(taskChannels)
    .leftJoin(users, eq(users.id, taskChannels.ownerUserId))
    .where(and(eq(taskChannels.taskId, taskId), ne(taskChannels.status, "closed")))
    .orderBy(asc(taskChannels.createdAt), asc(taskChannels.id));
  return {
    transaction: db,
    taskId,
    channels: rows.map(({ channel }) => channel),
    descriptions: rows.map(({ channel, ownerName }) => describeChannel(channel, ownerName)),
  };
}

function renderChannel(channel: ChannelDescription): string {
  const traits = [
    `${channel.provider}/${channel.kind}`,
    channel.ownerName
      ? `${channel.privacy}, owner ${JSON.stringify(channel.ownerName)}`
      : channel.privacy,
    ...(channel.side ? ["side conversation, separate from the task's main thread"] : []),
    channel.postable ? "supports posting through `post_to_channel`" : "posting not supported",
  ];
  return `- ${channel.id}: ${JSON.stringify(channel.label)} (${traits.join("; ")})`;
}

const guidance = [
  "Use `list_channels` for the current inventory. Name a channel's exact id in `post_to_channel({channel, text, files?})`; never guess a destination.",
  "Your replies reach a channel only when you post them with `post_to_channel`. `ask_user` questions and their answers stay in unc: users answer them in the unc web UI, never in a channel. To ask someone in a channel, post the question there.",
].join("\n");

export function renderChannelSection(
  channels: readonly ChannelDescription[],
  forgeBrowsable = false,
): string {
  if (!channels.length && !forgeBrowsable) return "";
  return [
    "## Task channels",
    ...channels.map(renderChannel),
    ...(channels.length ? [guidance] : []),
    ...(forgeBrowsable
      ? [
          'Browse the project’s issues and PRs/MRs with `list_channels {source:"forge"}` and read them with `read_channel`. Posting requires an attached channel.',
        ]
      : []),
  ].join("\n");
}

export function renderChannelAttachedBlock(channel: ChannelDescription): string {
  return ["## Channel attached", renderChannel(channel), guidance].join("\n");
}

export function renderChannelDetachedNotice(channelId: string): string {
  return `Channel ${channelId} detached.`;
}

export function formatChannelAttachmentRequestQuestion(
  request: Pick<ChannelAttachmentRequestJson, "items" | "messages">,
): string {
  const items = request.items.map(({ ref }) => `- ${ref}`).join("\n");
  return `${request.messages.join("\n\n")}\n\nChannels:\n${items}`;
}

export function formatIntegrationInputSource(input: {
  sender:
    | { kind: "member"; handle: string }
    | { kind: "bot" }
    | { kind: "event"; eventType: string };
  provider: string;
  arrival: { channelId: string; closed: boolean } | null;
  ownerOnly: boolean;
}): string {
  const { sender, provider, arrival, ownerOnly } = input;
  const subject =
    sender.kind === "member"
      ? `Message from ${sender.handle}`
      : sender.kind === "bot"
        ? `Message from a ${provider} bot`
        : `Event ${sender.eventType}`;
  const marker = formatChannelPrivacyMarker(ownerOnly ? "private" : "public");
  if (arrival?.closed)
    return `${subject} on closed channel ${arrival.channelId}${marker}; it is no longer one of this task's channels, so post_to_channel cannot reach it.`;
  if (arrival) return `${subject} on channel ${arrival.channelId}${marker}.`;
  const source = sender.kind === "event" ? subject : `${subject} via ${provider}`;
  return `${source}, outside this task's channels${marker}.`;
}
