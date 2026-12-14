import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import type { Tx } from "@/server/task-state/tx";
import type { IntegrationAccessTarget } from "@/server/db/json-types";
import { integrationUserNotices, members, projects, taskChannels, tasks } from "@/server/db/schema";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import { jsonValueSchema } from "@/lib/json-value";
import { canonicalJson } from "@/server/task-state/effective-launch";
import type { ConnectionIdentity } from "../routing/registry";
import { OutboxError, markOutboxBearingTx } from "./errors";
import { assertJsonbSafe } from "../routing/jsonb-safe";

export interface CreateIntegrationUserNotice {
  connection: ConnectionIdentity;
  principalUserId: string;
  recipientProviderUserId: string;
  sourceTaskId?: string;
  sourceChannelId?: string;
  accessTarget: IntegrationAccessTarget;
  body: string;
  idempotencyKey: string;
  expiresAt?: Date;
}
export type IntegrationUserNotice = typeof integrationUserNotices.$inferSelect;

/** Server producers supply immutable recipient/content/source provenance, never transport secrets. */
export async function createIntegrationUserNotice(
  tx: Tx,
  input: CreateIntegrationUserNotice,
): Promise<IntegrationUserNotice> {
  markOutboxBearingTx(tx);
  if (
    !z.string().min(1).max(100_000).safeParse(input.body).success ||
    !input.idempotencyKey ||
    input.idempotencyKey.length > 512 ||
    !input.principalUserId ||
    !input.recipientProviderUserId ||
    (input.sourceChannelId && !input.sourceTaskId)
  )
    throw new OutboxError("invalid_payload");
  assertJsonbSafe(input.body);
  assertJsonbSafe({ ...input.accessTarget });
  const [member] = await tx
    .select({ id: members.id })
    .from(members)
    .where(
      and(
        eq(members.organizationId, input.connection.accountId),
        eq(members.userId, input.principalUserId),
      ),
    )
    .for("share");
  if (!member) throw new OutboxError("destination_unauthorized");
  const [task] = input.sourceTaskId
    ? await tx
        .select({ task: tasks, accountId: projects.accountId })
        .from(tasks)
        .innerJoin(projects, eq(projects.id, tasks.projectId))
        .where(eq(tasks.id, input.sourceTaskId))
        .for("share", { of: tasks })
    : [];
  if (input.sourceTaskId && (!task || task.accountId !== input.connection.accountId))
    throw new OutboxError("destination_unauthorized");
  if (input.sourceChannelId) {
    const [channel] = await tx
      .select()
      .from(taskChannels)
      .where(
        and(
          eq(taskChannels.id, input.sourceChannelId),
          eq(taskChannels.taskId, input.sourceTaskId ?? ""),
        ),
      )
      .for("share");
    if (
      !channel ||
      channel.status === "closed" ||
      (channel.privacy === "private" && channel.ownerUserId !== input.principalUserId)
    )
      throw new OutboxError("destination_unauthorized");
  }
  const values = {
    accountId: input.connection.accountId,
    provider: input.connection.provider,
    connectionKey: input.connection.connectionKey,
    principalUserId: input.principalUserId,
    recipientProviderUserId: input.recipientProviderUserId,
    sourceTaskId: input.sourceTaskId ?? null,
    sourceChannelId: input.sourceChannelId ?? null,
    sourceProjectId: task?.task.projectId ?? null,
    accessTarget: input.accessTarget,
    body: input.body,
    idempotencyKey: input.idempotencyKey,
    expiresAt: input.expiresAt ?? null,
  };
  const [created] = await tx
    .insert(integrationUserNotices)
    .values(values)
    .onConflictDoNothing()
    .returning();
  const [existing] = created
    ? [created]
    : await tx
        .select()
        .from(integrationUserNotices)
        .where(
          and(
            eq(integrationUserNotices.accountId, values.accountId),
            eq(integrationUserNotices.idempotencyKey, values.idempotencyKey),
          ),
        );
  if (!existing) throw new OutboxError("invalid_payload");
  const stored = Object.fromEntries(
    Object.keys(values).map((key) => [key, existing[key as keyof typeof values]]),
  );
  const expectedIdentity = canonicalJson(jsonValueSchema.parse(JSON.parse(JSON.stringify(values))));
  const storedIdentity = canonicalJson(jsonValueSchema.parse(JSON.parse(JSON.stringify(stored))));
  if (JSON.stringify(expectedIdentity) !== JSON.stringify(storedIdentity))
    throw new OutboxError("invalid_payload");
  return existing;
}

/** Call under the provider's complete connection/source authority fence. */
export async function authorizeIntegrationUserNotice(
  tx: Tx,
  notice: IntegrationUserNotice,
): Promise<boolean> {
  if (notice.revokedAt || (notice.expiresAt && notice.expiresAt <= (await dueWorkTime(tx))))
    return false;
  const [member] = await tx
    .select({ id: members.id })
    .from(members)
    .where(
      and(eq(members.organizationId, notice.accountId), eq(members.userId, notice.principalUserId)),
    )
    .for("share");
  if (!member) return false;
  if (notice.sourceTaskId) {
    const [task] = await tx
      .select({
        projectId: tasks.projectId,
        accountId: projects.accountId,
      })
      .from(tasks)
      .innerJoin(projects, eq(projects.id, tasks.projectId))
      .where(eq(tasks.id, notice.sourceTaskId))
      .for("share", { of: tasks });
    if (!task || task.accountId !== notice.accountId || task.projectId !== notice.sourceProjectId)
      return false;
  }
  if (notice.sourceChannelId) {
    const [channel] = await tx
      .select()
      .from(taskChannels)
      .where(
        and(
          eq(taskChannels.id, notice.sourceChannelId),
          eq(taskChannels.taskId, notice.sourceTaskId ?? ""),
        ),
      )
      .for("share");
    if (
      !channel ||
      channel.status === "closed" ||
      (channel.privacy === "private" && channel.ownerUserId !== notice.principalUserId)
    )
      return false;
  }
  const [current] = await tx
    .select({ id: integrationUserNotices.id })
    .from(integrationUserNotices)
    .where(and(eq(integrationUserNotices.id, notice.id), isNull(integrationUserNotices.revokedAt)))
    .for("share");
  return Boolean(current);
}

export async function revokeIntegrationUserNotice(tx: Tx, noticeId: string): Promise<void> {
  await tx
    .update(integrationUserNotices)
    .set({ revokedAt: await dueWorkTime(tx) })
    .where(and(eq(integrationUserNotices.id, noticeId), isNull(integrationUserNotices.revokedAt)));
}
