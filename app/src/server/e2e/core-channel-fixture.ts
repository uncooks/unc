import { and, count, eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { projectIntegrations, projects, taskChannels, tasks } from "@/server/db/schema";
import { canViewerSeeTaskChannel } from "@/server/integrations/outbound/channel-read";

export interface CoreFixtureScope {
  accountId: string;
  projectId: string;
  taskId: string;
  integrationId: string;
  userId: string;
}

/** Relationship-fenced metadata shared by provider-specific E2E transport inspectors. */
export async function readCoreFixtureChannels(db: AppDb, scope: CoreFixtureScope) {
  return db.transaction(async (tx) => {
    const [binding] = await tx
      .select()
      .from(projectIntegrations)
      .where(
        and(
          eq(projectIntegrations.id, scope.integrationId),
          eq(projectIntegrations.projectId, scope.projectId),
          eq(projectIntegrations.accountId, scope.accountId),
        ),
      );
    if (!binding) return null;
    const channels = await tx
      .select({ channel: taskChannels })
      .from(taskChannels)
      .innerJoin(tasks, eq(tasks.id, taskChannels.taskId))
      .where(and(eq(tasks.id, scope.taskId), eq(tasks.projectId, scope.projectId)));
    const visible = [];
    for (const { channel } of channels) {
      if (
        channel.coordinates.installationId === binding.accountIntegrationId &&
        (await canViewerSeeTaskChannel(tx, scope, channel))
      )
        visible.push(channel);
    }
    return visible.length ? { binding, channels: visible } : null;
  });
}

/** Current source and transport evidence for core fixture inspectors. */
export async function readCoreFixtureEvidence(db: AppDb, scope: CoreFixtureScope) {
  const [task] = await db
    .select({ source: tasks.source })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(
      and(
        eq(tasks.id, scope.taskId),
        eq(tasks.projectId, scope.projectId),
        eq(projects.accountId, scope.accountId),
      ),
    );
  if (!task) return null;
  const [channels] = await db
    .select({ count: count() })
    .from(taskChannels)
    .where(eq(taskChannels.taskId, scope.taskId));
  return { taskSource: task.source, coreChannelCount: channels?.count ?? 0 };
}
