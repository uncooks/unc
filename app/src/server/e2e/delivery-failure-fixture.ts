import { declareTaskEntitySources } from "@/server/task-state/entity-source-declarations";
import { writeEntityName } from "@/server/integrations/entity-names";
import { loadSlackBindingContext } from "@/server/integrations/slack/access";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import type { AppDb } from "@/server/db/client";
import {
  externalIdentities,
  integrationOutbox,
  members,
  taskChannels,
  users,
} from "@/server/db/schema";
import {
  createDisclosureGrant,
  enqueueDisclosureOutbox,
  revokeDisclosureGrant,
  recordDisclosureOutcome,
} from "@/server/integrations/outbound/disclosure-grants";
import { enqueueOutboxOp } from "@/server/integrations/outbound/enqueue";

/** Called only behind the authenticated two-key E2E gate and account-admin check. */
export async function seedDeliveryFailures(
  db: AppDb,
  input: {
    taskId: string;
    channelId?: string;
    projectId: string;
    slack?: { bindingId: string; channel: string; threadTs: string; channelName?: string };
    ownerUserId: string;
    accountId: string;
    viewerEmail: string;
  },
) {
  const slack = input.slack
    ? await loadSlackBindingContext(db, {
        bindingId: input.slack.bindingId,
        projectId: input.projectId,
      })
    : null;
  return db.transaction(async (tx) => {
    const [destination] = input.channelId
      ? await tx
          .select()
          .from(taskChannels)
          .where(and(eq(taskChannels.id, input.channelId), eq(taskChannels.taskId, input.taskId)))
      : slack && input.slack
        ? await tx
            .insert(taskChannels)
            .values({
              taskId: input.taskId,
              provider: "slack",
              kind: "thread",
              logicalKey: randomUUID(),
              coordinates: {
                installationId: slack.integration.id,
                channel: input.slack.channel,
                thread_ts: input.slack.threadTs,
              },
              privacy: "public",
              result: true,
              accessRevision: slack.integration.accessRevision,
              bindingRevision: slack.binding.bindingRevision,
            })
            .returning()
        : [];
    if (slack && input.slack?.channelName)
      await writeEntityName(
        tx,
        {
          accountIntegrationId: slack.integration.id,
          kind: "channel",
          externalId: input.slack.channel,
        },
        input.slack.channelName,
      );
    const [viewer] = await tx.select().from(users).where(eq(users.email, input.viewerEmail));
    if (!destination || !viewer) throw new TRPCError({ code: "NOT_FOUND" });
    await tx.insert(members).values({
      id: randomUUID(),
      organizationId: input.accountId,
      userId: viewer.id,
      role: "member",
      createdAt: new Date(),
    });
    const [ownerIdentity] = slack?.integration.externalWorkspaceId
      ? await tx
          .select({ externalUserId: externalIdentities.externalUserId })
          .from(externalIdentities)
          .where(
            and(
              eq(externalIdentities.accountId, input.accountId),
              eq(externalIdentities.provider, "slack"),
              eq(externalIdentities.externalWorkspaceId, slack.integration.externalWorkspaceId),
              eq(externalIdentities.userId, input.ownerUserId),
            ),
          )
      : [];
    if (slack && !ownerIdentity) throw new Error("Missing mapped delivery fixture owner");
    const [source] = await tx
      .insert(taskChannels)
      .values({
        taskId: input.taskId,
        provider: destination.provider,
        kind: slack ? "dm" : destination.kind,
        coordinates:
          slack && ownerIdentity
            ? {
                installationId: slack.integration.id,
                channel: "D0DELIVERYFAILURES",
                thread_ts: input.slack?.threadTs ?? "1999999999.000100",
                ownerProviderUserId: ownerIdentity.externalUserId,
              }
            : destination.coordinates,
        logicalKey: randomUUID(),
        privacy: "private",
        side: true,
        ownerUserId: input.ownerUserId,
        result: false,
        status: "active",
        accessRevision: destination.accessRevision,
        bindingRevision: destination.bindingRevision,
      })
      .returning();
    if (!source) throw new Error("Missing delivery failure fixture source");
    const grant = await createDisclosureGrant(tx, {
      taskId: input.taskId,
      ownerUserId: input.ownerUserId,
      sourceChannelId: source.id,
      generation: 1,
      purpose: "summary",
      target: { kind: "summary_draft", id: randomUUID(), revision: "1" },
      coveredEntities: [],
      destinationChannelIds: [destination.id],
      idempotencyKey: randomUUID(),
    });
    const posted = await enqueueDisclosureOutbox(tx, {
      disclosure: { grantId: grant.id, generation: grant.generation },
      subject: { taskId: input.taskId, channelId: destination.id },
      op: "post",
      payload: { op: "post", text: "Delivery payload must never appear in the sidebar" },
      actor: { kind: "user", userId: input.ownerUserId },
      idempotencyKey: randomUUID(),
    });
    // Seed a confirmed receipt, then let the production revoke writer create its delete operation.
    await tx
      .update(integrationOutbox)
      .set({ status: "sent", providerMessageId: "1999999999.000123", sentAt: new Date() })
      .where(eq(integrationOutbox.id, posted.id));
    await recordDisclosureOutcome(tx, posted, "1999999999.000123", null);
    const revoked = await revokeDisclosureGrant(tx, {
      grantId: grant.id,
      generation: grant.generation,
      ownerUserId: input.ownerUserId,
    });
    const cleanupId = revoked.postedMessages[0]?.deleteOpId;
    if (!cleanupId) throw new Error("Missing disclosure delete fixture");
    await tx
      .update(integrationOutbox)
      .set({
        status: "failed",
        lastErrorCode: "provider_rejected",
        dueAt: new Date(Date.now() + 86400000),
      })
      .where(eq(integrationOutbox.id, cleanupId));
    const privateOp = await enqueueOutboxOp(tx, {
      subject: { taskId: input.taskId, channelId: source.id },
      op: "post",
      payload: { op: "post", text: "Private failure payload" },
      actor: { kind: "system" },
      idempotencyKey: randomUUID(),
    });
    await tx
      .update(integrationOutbox)
      .set({
        status: "failed",
        lastErrorCode: "provider_rejected",
        dueAt: new Date(Date.now() + 86400000),
      })
      .where(eq(integrationOutbox.id, privateOp.id));
    const unconfirmed = await enqueueOutboxOp(tx, {
      subject: { taskId: input.taskId, channelId: destination.id },
      op: "post",
      payload: { op: "post", text: "Unconfirmed delivery payload" },
      actor: { kind: "system" },
      idempotencyKey: randomUUID(),
    });
    await tx
      .update(integrationOutbox)
      .set({
        status: "unconfirmed",
        lastErrorCode: "ambiguous",
        dueAt: null,
        reconcileDueAt: null,
      })
      .where(eq(integrationOutbox.id, unconfirmed.id));
    await declareTaskEntitySources(tx, input.taskId, ["task_channels"]);
    return { cleanupId, privateOpId: privateOp.id, unconfirmedId: unconfirmed.id };
  });
}
