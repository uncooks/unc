import { and, eq, sql, type SQL } from "drizzle-orm";
import { integrationOutbox, taskChannels } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import { listIntegrationProviders, type OutboxRow } from "../routing/registry";
import { outboundSpec } from "./processor";
import {
  canViewerSeeTaskChannel,
  canViewerSeeTaskChannelSql,
  type TaskChannelViewer,
} from "./channel-read";

function sourceChannelSql(): SQL {
  const sources = listIntegrationProviders().flatMap((provider) =>
    Object.entries(provider.channelKinds ?? {}).flatMap(([kind, spec]) =>
      spec.outbound?.failureSourceChannelSql
        ? [
            sql`when ${integrationOutbox.destination}->>'provider' = ${provider.id}
              and ${integrationOutbox.destination}->>'kind' = ${kind}
              then ${spec.outbound.failureSourceChannelSql()}`,
          ]
        : [],
    ),
  );
  return sources.length ? sql`(case ${sql.join(sources, sql` `)} else null end)` : sql`null::uuid`;
}

/** Owner-private rows are excluded before ordering/limits; unresolved provenance permits redacted metadata only. */
export function outboxViewerVisibilitySql(
  viewer: TaskChannelViewer,
  allowedChannelIds: readonly string[] = [],
): SQL<boolean> {
  const source = sourceChannelSql();
  const channelVisible = canViewerSeeTaskChannelSql(viewer, allowedChannelIds);
  return sql<boolean>`coalesce((
    ${integrationOutbox.accountId} = ${viewer.accountId} and ${integrationOutbox.projectId} = ${viewer.projectId}
    and case
      when ${integrationOutbox.channelId} is not null then exists (
        select 1 from ${taskChannels} where ${taskChannels.id} = ${integrationOutbox.channelId}
          and ${taskChannels.taskId} = ${integrationOutbox.taskId} and ${channelVisible})
      when ${integrationOutbox.subjectKind} = 'task_user' then ${integrationOutbox.principalUserId} = ${viewer.userId}
      when ${integrationOutbox.subjectKind} in ('connection_user','connection_identity') then false
      when ${source} is not null then exists (
        select 1 from ${taskChannels} where ${taskChannels.id} = ${source}
          and ${taskChannels.taskId} = ${integrationOutbox.taskId} and ${channelVisible})
      else true
    end
  ), false)`;
}

export async function outboxViewerVisibility(
  tx: Tx,
  viewer: TaskChannelViewer,
  op: OutboxRow,
  allowedChannelIds: readonly string[] = [],
): Promise<"visible" | "redacted" | "hidden"> {
  const [allowed] = await tx
    .select({ id: integrationOutbox.id })
    .from(integrationOutbox)
    .where(
      and(eq(integrationOutbox.id, op.id), outboxViewerVisibilitySql(viewer, allowedChannelIds)),
    )
    .limit(1);
  if (!allowed) return "hidden";
  if (op.channelId || op.subjectKind === "task_user") return "visible";
  const sourceId = (await outboundSpec(op)?.resolveFailureVisibility?.(tx, op))
    ?.sourceTaskChannelId;
  if (!sourceId) return "redacted";
  const [source] = await tx
    .select()
    .from(taskChannels)
    .where(and(eq(taskChannels.id, sourceId), eq(taskChannels.taskId, op.taskId ?? "")));
  return source && (await canViewerSeeTaskChannel(tx, viewer, source, undefined, allowedChannelIds))
    ? "visible"
    : "hidden";
}
