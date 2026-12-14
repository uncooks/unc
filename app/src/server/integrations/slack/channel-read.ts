import type { JsonValue } from "@/lib/json-value";
import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { externalIdentities, members, users } from "@/server/db/schema";
import { fenceUntrusted, UNTRUSTED_NOTICE } from "@/server/engine/messages/untrusted-input";
import { formatUserWire } from "@/server/ids/wire";
import { lockProviderSystemBindingContext } from "../access";
import { isEligibleUncUser } from "../routing/eligibility";
import type { ChannelReadOperation, ChannelReadInput } from "../routing/registry";
import type { Tx } from "@/server/task-state/tx";
import { readSlackRoutingBinding } from "./routing-authority";
import { loadSlackAccountIntegration } from "./provider-storage";
import { isSlackBotMessage, type AccountSlackClientFactory, type SlackMessage } from "./client";
import { slackCoordinatesSchema } from "./routing-types";

const witnessSchema = z.object({
  installationId: z.string(),
  lifecycleRevision: z.number(),
  accessRevision: z.number(),
  bindingId: z.string(),
  bindingRevision: z.number(),
  workspaceId: z.string(),
});
const messagesSchema = z.object({
  messages: z.array(
    z.object({
      user: z.string().nullable(),
      bot: z.boolean(),
      text: z.string(),
      ts: z.string().nullable(),
    }),
  ),
  truncated: z.boolean(),
});
async function prepare(tx: Tx, input: ChannelReadInput) {
  const coordinates = slackCoordinatesSchema.safeParse(input.channel.coordinates);
  if (!coordinates.success || input.channel.provider !== "slack")
    return { refused: "channel_read_unauthorized" };
  const context = await readSlackRoutingBinding(
    tx,
    input.accountId,
    coordinates.data.installationId,
    input.projectId,
  );
  if (
    !context ||
    input.channel.accessRevision !== context.integration.accessRevision ||
    input.channel.bindingRevision !== context.binding.bindingRevision ||
    !context.integration.healthCheckedAt ||
    context.integration.healthError !== null
  )
    return { refused: "channel_read_unauthorized" };
  return {
    witness: {
      installationId: context.integration.id,
      lifecycleRevision: context.integration.lifecycleRevision,
      accessRevision: context.integration.accessRevision,
      bindingId: context.binding.id,
      bindingRevision: context.binding.bindingRevision,
      workspaceId: context.integration.externalWorkspaceId,
    },
  };
}
async function verify(
  tx: Tx,
  input: ChannelReadInput,
  witness: Parameters<ChannelReadOperation["verify"]>[2],
) {
  const parsed = witnessSchema.safeParse(witness);
  const coordinates = slackCoordinatesSchema.safeParse(input.channel.coordinates);
  if (
    !parsed.success ||
    !coordinates.success ||
    coordinates.data.installationId !== parsed.data.installationId ||
    input.channel.accessRevision !== parsed.data.accessRevision ||
    input.channel.bindingRevision !== parsed.data.bindingRevision
  )
    return { refused: "channel_read_unauthorized" };
  const context = await lockProviderSystemBindingContext(tx, {
    accountIntegrationId: parsed.data.installationId,
    provider: "slack",
    projectId: input.projectId,
    bindingId: parsed.data.bindingId,
    lifecycleRevision: parsed.data.lifecycleRevision,
    accessRevision: parsed.data.accessRevision,
    bindingRevision: parsed.data.bindingRevision,
  });
  if (!context) return { refused: "channel_read_unauthorized" };
  if (input.channel.privacy === "private") {
    if (!input.channel.ownerUserId || !coordinates.data.ownerProviderUserId)
      return { refused: "channel_read_unauthorized" };
    const [identity] = await tx
      .select()
      .from(externalIdentities)
      .where(
        and(
          eq(externalIdentities.accountId, input.accountId),
          eq(externalIdentities.provider, "slack"),
          eq(externalIdentities.externalWorkspaceId, parsed.data.workspaceId),
          eq(externalIdentities.externalUserId, coordinates.data.ownerProviderUserId),
          eq(externalIdentities.userId, input.channel.ownerUserId),
        ),
      )
      .for("share");
    if (
      !identity ||
      !(await isEligibleUncUser(tx, {
        accountId: input.accountId,
        projectId: input.projectId,
        userId: input.channel.ownerUserId,
      }))
    )
      return { refused: "channel_read_unauthorized" };
  }
  return { ok: true as const };
}
export function createSlackChannelReads(clientFactory: AccountSlackClientFactory): {
  readChannel: ChannelReadOperation;
  listParticipants: ChannelReadOperation;
} {
  const base: ChannelReadOperation = {
    prepare,
    verify,
    async read(db, input, witness, signal) {
      const proof = witnessSchema.parse(witness);
      const coordinates = slackCoordinatesSchema.parse(input.channel.coordinates);
      const installation = await loadSlackAccountIntegration(db, proof.installationId);
      if (!installation || installation.accountId !== input.accountId)
        throw new Error("channel_read_unavailable");
      const client = clientFactory(installation);
      const messages: SlackMessage[] = [];
      let cursor: string | undefined;
      let truncated = false;
      for (let page = 0; page < 3; page++) {
        const response = coordinates.thread_ts
          ? await client.conversationsReplies(
              {
                channel: coordinates.channel,
                ts: coordinates.thread_ts,
                limit: 100,
                cursor,
                maxRetries: 0,
              },
              { signal },
            )
          : await client.conversationsHistory(
              { channel: coordinates.channel, limit: 100, cursor, maxRetries: 0 },
              { signal },
            );
        messages.push(...response.messages.slice(0, 100));
        if (!response.nextCursor) break;
        if (response.nextCursor === cursor || page === 2) {
          truncated = true;
          break;
        }
        cursor = response.nextCursor;
      }
      return {
        messages: messages.map((message) => ({
          user: message.user ?? null,
          bot:
            isSlackBotMessage(message) ||
            message.user === installation.botUserId ||
            message.user === "USLACKBOT",
          text: (message.text ?? "").slice(0, 16000),
          ts: message.ts ?? null,
        })),
        truncated,
      };
    },
    async project(tx, input, raw) {
      return project(tx, input, raw, false);
    },
  };
  return {
    readChannel: base,
    listParticipants: {
      ...base,
      async project(tx, input, raw) {
        return project(tx, input, raw, true);
      },
    } satisfies ChannelReadOperation,
  };
}
async function project(
  tx: Tx,
  input: ChannelReadInput,
  raw: Parameters<NonNullable<ChannelReadOperation["project"]>>[2],
  roster: boolean,
): Promise<JsonValue> {
  const result = messagesSchema.parse(raw);
  const ids = [...new Set(result.messages.flatMap((m) => (m.user && !m.bot ? [m.user] : [])))]
    .sort()
    .slice(0, 100);
  const coordinates = slackCoordinatesSchema.parse(input.channel.coordinates);
  const context = await readSlackRoutingBinding(
    tx,
    input.accountId,
    coordinates.installationId,
    input.projectId,
  );
  if (!context) throw new Error("channel_read_unavailable");
  const identities = ids.length
    ? await tx
        .select({
          externalUserId: externalIdentities.externalUserId,
          userId: users.id,
          name: users.name,
        })
        .from(externalIdentities)
        .innerJoin(users, eq(users.id, externalIdentities.userId))
        .innerJoin(
          members,
          and(eq(members.userId, users.id), eq(members.organizationId, input.accountId)),
        )
        .where(
          and(
            eq(externalIdentities.accountId, input.accountId),
            eq(externalIdentities.provider, "slack"),
            eq(externalIdentities.externalWorkspaceId, context.integration.externalWorkspaceId),
            inArray(externalIdentities.externalUserId, ids),
          ),
        )
        .orderBy(externalIdentities.externalUserId)
        .for("share", { of: [externalIdentities, members] })
    : [];
  const mapped = new Map(identities.map((identity) => [identity.externalUserId, identity]));
  if (roster)
    return {
      channelId: input.channel.id,
      truncated: result.truncated || ids.length >= 100,
      participants: ids.map((id) => {
        const person = mapped.get(id);
        return {
          providerUserId: id,
          userId: person?.userId ?? null,
          wire: person ? formatUserWire(person.name) : null,
          trust: person ? "principal" : "third_party",
        };
      }),
    };
  return {
    channelId: input.channel.id,
    truncated: result.truncated,
    ...(result.messages.length ? { untrusted_notice: UNTRUSTED_NOTICE } : {}),
    messages: result.messages.map((message) => ({
      providerUserId: message.user,
      ts: message.ts,
      trust: !message.bot && message.user && mapped.has(message.user) ? "principal" : "third_party",
      text: fenceUntrusted(message.text, "channel-message"),
    })),
  };
}
