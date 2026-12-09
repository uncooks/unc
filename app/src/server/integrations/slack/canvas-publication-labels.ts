import { wrapSlackInbound, ensureInboundFailureRegistry } from "../routing/external-failure";
import { and, eq, ne } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { projects, taskChannels, tasks } from "@/server/db/schema";
import { readEntityName } from "../entity-names";
import type { SyncDb } from "../provider-sync-storage";
import type { SlackCanvasPublicationSnapshot } from "@/server/db/json-types";
import { refreshSlackChannelName, slackChannelKey } from "./channel-names";
import { resolveSlackUserCached, slackUserKey } from "./directory-cache";
import { slackCoordinatesSchema } from "./routing-types";
import { readSlackRoutingBindingRuntime } from "./routing-authority";
import { asSlackAccountIntegration, type AccountSlackClientFactory } from "./client";
import { readSlackCanvasChannelAuthority } from "./canvas-authority";
import { sanitizeDisplayName } from "./display-name";

/** Preparation-only metadata I/O; locked admission and render paths read the shared directory. */
export async function refreshCanvasPublicationDestinationNames(
  db: AppDb,
  input: { taskId: string; accountId: string },
  clientFactory: AccountSlackClientFactory,
): Promise<void> {
  const [task] = await db
    .select({ projectId: tasks.projectId })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(and(eq(tasks.id, input.taskId), eq(projects.accountId, input.accountId)));
  if (!task) return;
  const channels = await db
    .select()
    .from(taskChannels)
    .where(
      and(
        eq(taskChannels.taskId, input.taskId),
        eq(taskChannels.provider, "slack"),
        ne(taskChannels.status, "closed"),
      ),
    )
    .limit(100);
  for (const channel of channels) {
    const parsed = slackCoordinatesSchema.safeParse(channel.coordinates);
    if (!parsed.success) continue;
    const coordinates = parsed.data;
    const binding = await readSlackRoutingBindingRuntime(
      db,
      input.accountId,
      coordinates.installationId,
      task.projectId,
    );
    if (!binding) continue;
    ensureInboundFailureRegistry();
    const client = wrapSlackInbound(
      db,
      clientFactory(asSlackAccountIntegration(binding.integration)),
      binding.integration,
      "slack_inbound_metadata",
    );
    if (channel.kind === "dm") {
      const authority = channel.ownerUserId
        ? await readSlackCanvasChannelAuthority(db, {
            taskId: input.taskId,
            channelId: channel.id,
            actorUserId: channel.ownerUserId,
          })
        : null;
      const externalUserId = coordinates.ownerProviderUserId ?? authority?.actorExternalUserId;
      if (!externalUserId) continue;
      try {
        await resolveSlackUserCached(db, client, coordinates.installationId, externalUserId);
      } catch {
        /* A missing name is reported by confirmation preparation, without exposing raw IDs. */
      }
    } else
      await refreshSlackChannelName(db, {
        accountIntegrationId: coordinates.installationId,
        channelId: coordinates.channel,
        client,
      });
  }
}

export async function canvasPublicationAudienceLabel(
  db: SyncDb,
  snapshot: SlackCanvasPublicationSnapshot,
): Promise<string | null> {
  const key =
    snapshot.principal.kind === "user"
      ? slackUserKey(snapshot.installation.accountIntegrationId, snapshot.principal.id)
      : slackChannelKey(snapshot.installation.accountIntegrationId, snapshot.principal.id);
  const raw = await readEntityName(db, key);
  const name = raw ? sanitizeDisplayName(raw) : "";
  return name
    ? `${snapshot.principal.kind === "user" ? "@" : "#"}${name.replace(/^[@#]/, "")}`
    : null;
}
