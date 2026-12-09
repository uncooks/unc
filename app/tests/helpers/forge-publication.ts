import type { AppDb } from "@/server/db/client";
import { prepareLoopCreation } from "@/server/integrations/routing/metadata-authority";
import { createLoop } from "@/server/integrations/routing/loop-publication";
import { FORGE_OWNER_RESOLVER } from "@/server/integrations/forge/routing-types";

/** Publish the real follow-up profile without pre-installing a channel or claim. */
export async function publishForgeAttachmentLoop(
  db: AppDb,
  owner: { projectId: string; userId: string; workflowId: string; accountId: string },
  options: {
    provider?: "github" | "gitlab";
    event?: "pr.updated" | "push";
    replies?: string;
  } = {},
) {
  const { configureForgeAutomationFixture } = await import("./forge-routing");
  const { currentForgeConnection } = await import("@/server/integrations/forge/automation");
  await configureForgeAutomationFixture(db, owner);
  const current = await currentForgeConnection(db, owner.projectId);
  if (!current?.repositoryId) throw new Error("Missing publication repository");
  const provider = options.provider ?? "github";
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
        repository: { host: current.host, id: current.repositoryId },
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
  owner: { projectId: string; userId: string },
  provider: "github" | "gitlab" = "github",
  event: "push" | "pr.updated" = "push",
) {
  const { currentForgeConnection } = await import("@/server/integrations/forge/automation");
  const current = await currentForgeConnection(db, owner.projectId);
  if (!current?.repositoryId) throw new Error("Missing push follow-up repository");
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
        repository: { host: current.host, id: current.repositoryId },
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

/** Immutable successful push evidence supplied by the durable push owner in production. */
export async function seedForgePublicationPush(
  db: AppDb,
  owner: { projectId: string; taskId: string; accountId: string; coordinator: { id: number } },
  headSha: string,
) {
  const { ulid } = await import("ulid");
  const { projects, gitPushRequests, tasks } = await import("@/server/db/schema");
  const { eq } = await import("drizzle-orm");
  const { createTestRuntime } = await import("./runtime-fixtures");
  const runtime = await createTestRuntime(db, { accountId: owner.accountId });
  const [project] = await db.select().from(projects).where(eq(projects.id, owner.projectId));
  const [task] = await db.select().from(tasks).where(eq(tasks.id, owner.taskId));
  if (!project?.repoUrl || !project.gitProvider || !task)
    throw new Error("Repository fixture missing");
  const [push] = await db
    .insert(gitPushRequests)
    .values({
      id: ulid(),
      taskId: owner.taskId,
      projectId: owner.projectId,
      runtimeId: runtime.runtimeId,
      coordinatorAgentId: owner.coordinator.id,
      repoUrl: project.repoUrl,
      forgeRepoId: project.forgeRepoId,
      gitProvider: project.gitProvider,
      defaultBranch: "main",
      branch: "b1",
      codeTargetEpoch: task.codeTargetEpoch,
      origin: "manual",
      timeoutSeconds: 60,
      state: "succeeded",
      headSha,
      deadlineAt: new Date(),
      completedAt: new Date(),
    })
    .returning();
  if (!push?.forgeRepoId) throw new Error("Publication push identity missing");
  return {
    ...runtime,
    publicationRepository: {
      repoUrl: push.repoUrl,
      provider: push.gitProvider,
      forgeRepoId: push.forgeRepoId,
    },
  };
}
