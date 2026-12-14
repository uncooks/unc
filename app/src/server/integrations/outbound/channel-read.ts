import { isEligibleUncUser } from "../routing/eligibility";
import { and, eq, sql, type SQL } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { members, projects, taskChannels, tasks } from "@/server/db/schema";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import type { JsonValue } from "@/lib/json-value";
import { McpToolError } from "@/server/engine/mcp-tool-error";
import {
  getIntegrationProvider,
  listIntegrationProviders,
  type ChannelReadInput,
  type ChannelReadScope,
  type TaskChannelRow,
} from "../routing/registry";
import type { Tx } from "@/server/task-state/tx";
import {
  prepareChannelViewerAccess,
  verifyViewerAccess,
  type PreparedViewerAccess,
} from "../routing/viewer-access";

function fingerprint(channel: TaskChannelRow) {
  return JSON.stringify([
    channel.taskId,
    channel.provider,
    channel.kind,
    channel.logicalKey,
    channel.coordinates,
    channel.status,
    channel.privacy,
    channel.ownerUserId,
    channel.side,
    channel.accessRevision,
    channel.bindingRevision,
    channel.rootGeneration,
  ]);
}
export interface TaskChannelViewer {
  accountId: string;
  projectId: string;
  userId: string;
}

/** SQL and source reads share membership and the registered private-kind policy. */
export function canViewerSeeTaskChannelSql(
  viewer: TaskChannelViewer,
  allowedChannelIds: readonly string[] = [],
): SQL<boolean> {
  const scopedKinds = listIntegrationProviders().flatMap((provider) =>
    Object.entries(provider.channelKinds ?? {}).flatMap(([kind, spec]) =>
      spec.privateAccess
        ? [sql`(${taskChannels.provider} = ${provider.id} and ${taskChannels.kind} = ${kind})`]
        : [],
    ),
  );
  const scoped = scopedKinds.length ? sql`(${sql.join(scopedKinds, sql` or `)})` : sql`false`;
  return sql<boolean>`coalesce((
    (${taskChannels.privacy} <> 'private' or (not ${scoped} and ${taskChannels.ownerUserId} = ${viewer.userId}) or (${scoped} and ${
      allowedChannelIds.length
        ? sql`${taskChannels.id} in (${sql.join(
            allowedChannelIds.map((id) => sql`${id}::uuid`),
            sql`, `,
          )})`
        : sql`false`
    }))
    and exists (select 1 from ${tasks}
      inner join ${projects} on ${projects.id} = ${tasks.projectId}
      inner join ${members} on ${members.organizationId} = ${projects.accountId}
      where ${tasks.id} = ${taskChannels.taskId}
        and ${projects.id} = ${viewer.projectId} and ${projects.accountId} = ${viewer.accountId}
        and ${members.userId} = ${viewer.userId})
  ), false)`;
}

export async function canViewerSeeTaskChannel(
  tx: Tx,
  viewer: TaskChannelViewer,
  channel: TaskChannelRow,
  prepared?: PreparedViewerAccess,
  allowedChannelIds: readonly string[] = [],
): Promise<boolean> {
  if (prepared) {
    if (
      prepared.scopes.some((scope) => scope.input.actorOrViewerUserId !== viewer.userId) ||
      !(await verifyViewerAccess(tx, prepared))
    )
      return false;
    allowedChannelIds = prepared.scopes.flatMap((scope) =>
      "channel" in scope.input ? [scope.input.channel.id] : [],
    );
  }
  const [visible] = await tx
    .select({ id: taskChannels.id })
    .from(taskChannels)
    .where(
      and(eq(taskChannels.id, channel.id), canViewerSeeTaskChannelSql(viewer, allowedChannelIds)),
    )
    .limit(1);
  return Boolean(visible);
}
/** Human read evidence is request-local and never prepared while a transaction is held. */
export async function prepareHumanChannelReadAccess(db: AppDb, scope: ChannelReadScope) {
  return scope.kind === "human" && scope.userId && scope.sourceChannelId
    ? prepareChannelViewerAccess(db, scope.sourceChannelId, scope.userId)
    : undefined;
}
/** Source visibility and private/side confinement apply cumulatively. */
export async function hasHumanChannelReadAccess(
  tx: Tx,
  scope: ChannelReadScope,
  source: TaskChannelRow | undefined,
  channel: TaskChannelRow,
  prepared?: PreparedViewerAccess,
): Promise<boolean> {
  return Boolean(
    source &&
    scope.userId &&
    (await canViewerSeeTaskChannel(tx, { ...scope, userId: scope.userId }, source, prepared)) &&
    source.status === "active" &&
    (source.privacy === "private" || source.side
      ? channel.id === source.id
      : channel.privacy === "public" && !channel.side),
  );
}
async function load(
  tx: Tx,
  scope: ChannelReadScope,
  id: string,
  prepared?: PreparedViewerAccess,
): Promise<ChannelReadInput> {
  const [row] = await tx
    .select({ channel: taskChannels })
    .from(taskChannels)
    .innerJoin(tasks, eq(tasks.id, taskChannels.taskId))
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(
      and(
        eq(taskChannels.id, id),
        eq(tasks.id, scope.taskId),
        eq(tasks.projectId, scope.projectId),
        eq(projects.accountId, scope.accountId),
      ),
    );
  if (!row)
    throw new McpToolError(
      scope.kind === "human" ? "channel_read_unauthorized" : "channel_not_found",
    );
  const channel = row.channel;
  if (scope.kind === "human") {
    const [source] = scope.sourceChannelId
      ? await tx
          .select()
          .from(taskChannels)
          .where(
            and(eq(taskChannels.id, scope.sourceChannelId), eq(taskChannels.taskId, scope.taskId)),
          )
      : [];
    if (!(await hasHumanChannelReadAccess(tx, scope, source, channel, prepared)))
      throw new McpToolError("channel_read_unauthorized");
  }
  if (channel.status === "pending") throw new McpToolError("channel_root_pending");
  if (channel.status === "closed") throw new McpToolError("channel_closed");
  return { ...scope, channel };
}
/** No provider I/O holds a DB transaction. Revocation or coordinate changes discard the entire result. */
export async function readTaskChannel(
  db: AppDb,
  scope: ChannelReadScope,
  channelId: string,
  operation: "readChannel" | "listParticipants",
  signal?: AbortSignal,
): Promise<JsonValue> {
  signal?.throwIfAborted();
  const preparedAccess = await prepareHumanChannelReadAccess(db, scope);
  const snapshot = await db.transaction(async (tx) => {
    const input = await load(tx, scope, channelId, preparedAccess);
    const spec = getIntegrationProvider(input.channel.provider).channelKinds?.[
      input.channel.kind
    ]?.[operation];
    if (!spec) throw new McpToolError("channel_read_unsupported");
    const prepared = await spec.prepare(tx, input);
    if ("refused" in prepared) throw new McpToolError("channel_read_unauthorized");
    const check = await spec.verify(tx, input, prepared.witness);
    if (
      "refused" in check ||
      (scope.kind === "human" &&
        (!scope.userId ||
          !(await isEligibleUncUser(tx, {
            accountId: scope.accountId,
            projectId: scope.projectId,
            userId: scope.userId,
          }))))
    )
      throw new McpToolError("channel_read_unauthorized");
    return { input, spec, witness: prepared.witness };
  });
  // The caller budget may have expired while the snapshot was prepared; start no provider I/O then.
  signal?.throwIfAborted();
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  let raw: JsonValue;
  try {
    raw = await Promise.race([
      snapshot.spec.read(db, snapshot.input, snapshot.witness, controller.signal),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new McpToolError("channel_read_timeout"));
        }, 15000);
        // A caller budget shorter than the read deadline aborts the provider read too.
        onAbort = () => {
          controller.abort();
          reject(new McpToolError("channel_read_timeout"));
        };
        signal?.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
    controller.abort();
  }
  return db.transaction(async (tx) => {
    const input = await load(tx, scope, channelId, preparedAccess);
    // Provider authority precedes task/channel locks, including owner/mapping verification.
    const check = await snapshot.spec.verify(tx, input, snapshot.witness);
    if (
      "refused" in check ||
      (scope.kind === "human" &&
        (!scope.userId ||
          !(await isEligibleUncUser(tx, {
            accountId: scope.accountId,
            projectId: scope.projectId,
            userId: scope.userId,
          }))))
    )
      throw new McpToolError("channel_read_unauthorized");
    // Mapping/member projection locks belong to the authority prefix, before task/channel locks.
    const projected = snapshot.spec.project ? await snapshot.spec.project(tx, input, raw) : raw;
    await tx.select().from(tasks).where(eq(tasks.id, scope.taskId)).for(TASK_ROW_LOCK);
    const [task] = await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(and(eq(tasks.id, scope.taskId), eq(tasks.projectId, scope.projectId)));
    if (!task) throw new McpToolError("channel_read_unauthorized");
    const [current] = await tx
      .select()
      .from(taskChannels)
      .where(eq(taskChannels.id, channelId))
      .for("share");
    if (!current || fingerprint(current) !== fingerprint(snapshot.input.channel))
      throw new McpToolError("channel_read_stale");
    if (scope.kind === "human") await load(tx, scope, channelId, preparedAccess);
    return projected;
  });
}
