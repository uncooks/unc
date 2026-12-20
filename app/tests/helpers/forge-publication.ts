import { defaultProjectRemote } from "@/server/git/project-remotes";
import { prepareForgeRemoteAuthority } from "@/server/integrations/forge/remote-authority";
import type { RemoteRef } from "@/server/git/remote-connection";
import { configureForgeAutomationFixture } from "./forge-routing";
import type { AppDb } from "@/server/db/client";
import { prepareLoopCreation } from "@/server/integrations/routing/metadata-authority";
import { createLoop } from "@/server/integrations/routing/loop-publication";
import { FORGE_OWNER_RESOLVER } from "@/server/integrations/forge/routing-types";

interface LoopOwner {
  projectId: string;
  userId: string;
  accountId: string;
  remote?: RemoteRef;
}

async function loopAuthority(db: AppDb, owner: LoopOwner) {
  const attachment =
    owner.remote ??
    (await defaultProjectRemote(db, owner).then((remote) =>
      remote
        ? { accountId: remote.accountId, projectId: remote.projectId, remoteId: remote.id }
        : null,
    ));
  const current = attachment && (await prepareForgeRemoteAuthority(db, attachment));
  if (!current) throw new Error("Missing exact publication repository");
  return current;
}

/** Publish the real follow-up profile without pre-installing a channel or claim. */
export async function publishForgeAttachmentLoop(
  db: AppDb,
  owner: LoopOwner & { workflowId: string },
  options: {
    provider?: "github" | "gitlab";
    event?: "pr.updated" | "push";
    replies?: string;
  } = {},
) {
  const current = await configureForgeAutomationFixture(db, {
    ...owner,
    remoteId: owner.remote?.remoteId ?? undefined,
  });
  const provider = options.provider ?? current.provider;
  if (provider !== current.provider)
    throw new Error("Publication loop provider disagrees with pin");
  const eventType = `${provider}.${options.event ?? "pr.updated"}`;
  const definition: Parameters<typeof createLoop>[1] = {
    projectId: owner.projectId,
    name: `Publication attachment ${eventType}`,
    action: "follow_up",
    runAsUserId: owner.userId,
    trigger: {
      provider,
      eventTypes: [eventType],
      authorityConfig: {
        ...current.config,
        repository: { host: current.repository.host, id: current.repository.id },
      },
    },
    config: {
      ownerResolver: FORGE_OWNER_RESOLVER,
      messages: { [eventType]: "{event.text}" },
      channelReplies: options.replies ?? "{event.text}",
      attachAsChannel: true,
      afterClose: { mode: "stop", ttlDays: 0 },
    },
  };
  return db.transaction(async (tx) => {
    await prepareLoopCreation(tx, definition);
    return createLoop(tx, definition, owner.userId);
  });
}

/** Owner-authored repository follow-ups, independent of the seeded catalogue. */
export async function publishForgePushFollowUpLoop(
  db: AppDb,
  owner: LoopOwner,
  provider: "github" | "gitlab" = "github",
  event: "push" | "pr.updated" = "push",
) {
  const current = await loopAuthority(db, owner);
  if (provider !== current.provider)
    throw new Error("Publication loop provider disagrees with pin");
  const eventType = `${provider}.${event}`;
  const definition: Parameters<typeof createLoop>[1] = {
    projectId: owner.projectId,
    name: `${provider === "github" ? "PR" : "MR"} follow-up — ${event}`,
    action: "follow_up",
    runAsUserId: owner.userId,
    trigger: {
      provider,
      eventTypes: [eventType],
      authorityConfig: {
        ...current.config,
        repository: { host: current.repository.host, id: current.repository.id },
      },
    },
    config: {
      ownerResolver: FORGE_OWNER_RESOLVER,
      messages: { [eventType]: "{event.text}" },
      channelReplies: "{event.text}",
      attachAsChannel: true,
      afterClose: { mode: "reopen", ttlDays: 7 },
    },
  };
  return db.transaction(async (tx) => {
    await prepareLoopCreation(tx, definition);
    return createLoop(tx, definition, owner.userId);
  });
}
