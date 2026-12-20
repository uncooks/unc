import { isDeepStrictEqual } from "node:util";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { taskChannels, tasks } from "@/server/db/schema";
import { CoverageChangedError } from "@/server/git/coverage-changed-error";
import type { RemoteAnchor } from "@/server/git/remote-connection";
import type { Tx } from "@/server/task-state/tx";
import type { ChannelReadInput } from "../routing/registry";
import { forgeChannelRevisions } from "./authority";
import { forgeConnectionKey, forgeRemoteCoordinatesSchema } from "./contracts";

export const confidentialForgeChannelSchema = z.strictObject({
  channelId: z.uuid(),
  taskId: z.string(),
  targetKind: z.enum(["issue", "pr"]),
  number: z.number().int().positive(),
});
export type ConfidentialForgeChannel = z.infer<typeof confidentialForgeChannelSchema>;

export function forgeChannelReadCoordinates(input: ChannelReadInput) {
  const parsed = forgeRemoteCoordinatesSchema.safeParse(input.channel.coordinates);
  if (!parsed.success) return null;
  const c = parsed.data,
    frozen = c.authority;
  const revisions = forgeChannelRevisions(frozen);
  return frozen.accountId === input.accountId &&
    frozen.provider === input.channel.provider &&
    frozen.anchor.projectId === input.projectId &&
    c.host === frozen.repository.host &&
    c.repoId === frozen.repository.id &&
    c.repoPath === frozen.repository.fullPath &&
    c.connectionKey === forgeConnectionKey(frozen.provider, frozen.config) &&
    input.channel.kind === (c.targetKind === "issue" ? "issue_comment" : "pr_comment") &&
    input.channel.accessRevision === revisions.accessRevision &&
    input.channel.bindingRevision === revisions.bindingRevision
    ? c
    : null;
}

/** Bind confidential provider dispatch to the same persisted private task channel. */
export async function assertConfidentialForgeChannel(
  tx: Tx,
  anchor: RemoteAnchor,
  target: ConfidentialForgeChannel,
) {
  const { projectId } = anchor;
  if (!projectId || anchor.provider !== "gitlab") throw new CoverageChangedError();
  const [row] = await tx
    .select({ channel: taskChannels })
    .from(taskChannels)
    .innerJoin(tasks, eq(tasks.id, taskChannels.taskId))
    .where(
      and(
        eq(taskChannels.id, target.channelId),
        eq(tasks.id, target.taskId),
        eq(tasks.projectId, projectId),
      ),
    );
  if (row?.channel.status !== "active" || row.channel.privacy !== "private")
    throw new CoverageChangedError();
  const coordinates = forgeChannelReadCoordinates({
    channel: row.channel,
    accountId: anchor.accountId,
    projectId,
    taskId: target.taskId,
    kind: "agent",
  });
  if (
    !coordinates?.confidential ||
    coordinates.targetKind !== target.targetKind ||
    coordinates.number !== target.number ||
    !isDeepStrictEqual(coordinates.authority.anchor, anchor)
  )
    throw new CoverageChangedError();
}
