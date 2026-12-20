import { and, asc, eq, ne } from "drizzle-orm";
import type { Tx } from "@/server/task-state/tx";
import type { AppDb } from "@/server/db/client";
import { taskChannels } from "@/server/db/schema";
import { getTaskForUser } from "@/server/trpc/access";
import { forgeCoordinatesSchema, forgeRemoteCoordinatesSchema } from "../forge/contracts";
import { forgeItemLinks } from "../forge/items";
import { canViewerSeeTaskChannel } from "../outbound/channel-read";
import { outboundDisplayName } from "../outbound/display-name";
import { createViewerPreparationCache, prepareChannelViewerAccess } from "./viewer-access";

export async function listHumanTaskChannels(db: AppDb, userId: string, taskId: string) {
  await getTaskForUser(db, userId, taskId);
  const channels = await db
    .select()
    .from(taskChannels)
    .where(and(eq(taskChannels.taskId, taskId), ne(taskChannels.status, "closed")))
    .orderBy(asc(taskChannels.createdAt), asc(taskChannels.id));
  const cache = createViewerPreparationCache();
  const prepared = await Promise.all(
    channels.map(async (row) => {
      if (row.privacy !== "private") return { id: row.id, access: undefined };
      try {
        return { id: row.id, access: await prepareChannelViewerAccess(db, row.id, userId, cache) };
      } catch {
        // Private evidence is required; an unavailable provider must not break the public roster.
        return null;
      }
    }),
  );
  return db.transaction(async (tx) => {
    const currentAccess = await getTaskForUser(tx, userId, taskId);
    const viewer = {
      userId,
      accountId: currentAccess.accountId,
      projectId: currentAccess.task.projectId,
    };
    const projectChannel = async (reader: Tx, pinned: NonNullable<(typeof prepared)[number]>) => {
      const [row] = await reader
        .select()
        .from(taskChannels)
        .where(
          and(
            eq(taskChannels.id, pinned.id),
            eq(taskChannels.taskId, taskId),
            ne(taskChannels.status, "closed"),
          ),
        );
      if (
        !row ||
        row.status === "closed" ||
        !(await canViewerSeeTaskChannel(reader, viewer, row, pinned.access))
      )
        return null;
      const forge =
        row.provider === "github" || row.provider === "gitlab"
          ? (forgeRemoteCoordinatesSchema.safeParse(row.coordinates).data ??
            forgeCoordinatesSchema.safeParse(row.coordinates).data)
          : undefined;
      return {
        id: row.id,
        provider: row.provider,
        kind: row.kind,
        // Human names only: the agent-facing coordinate label prints provider ids.
        label: forge
          ? `${forge.repoPath} #${forge.number}`
          : await outboundDisplayName(reader, {
              accountId: viewer.accountId,
              projectId: viewer.projectId,
              provider: row.provider,
              kind: row.kind,
              coordinates: row.coordinates,
            }),
        url: forge ? forgeItemLinks(forge.authority, forge).url : null,
        manual: row.manual,
        privacy: row.privacy,
        status: row.status,
        attachedByUserId: row.attachedByUserId,
      };
    };
    const visible = [];
    for (const pinned of prepared) {
      if (!pinned) continue;
      const channel = pinned.access
        ? await tx.transaction((reader) => projectChannel(reader, pinned)).catch(() => null)
        : await projectChannel(tx, pinned);
      if (channel) visible.push(channel);
    }
    return { channels: visible };
  });
}
