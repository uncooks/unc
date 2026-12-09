import { RoutingRefusal } from "../routing/settlement-errors";
import { wrapSlackInbound, ensureInboundFailureRegistry } from "../routing/external-failure";
import { slackPermissionWitnessSchema } from "./witness-schema";
export { slackPermissionWitnessSchema } from "./witness-schema";
import { and, eq } from "drizzle-orm";
import type { IntegrationProvider } from "../routing/registry";
import { externalIdentities } from "@/server/db/schema";
import { loadSlackAccountIntegration } from "./provider-storage";
import { defaultAccountSlackClientFactory, type AccountSlackClientFactory } from "./client";
import { readSlackRoutingBinding } from "./routing-authority";
import { slackRoutingPayloadSchema } from "./routing-types";

export const resolveSlackSender: NonNullable<IntegrationProvider["resolveSender"]> = async (
  tx,
  inbox,
  options,
) => {
  if (inbox.actor.isBot || inbox.actor.machine) return null;
  const installation = await loadSlackAccountIntegration(tx, inbox.connectionKey);
  if (!installation || installation.accountId !== inbox.accountId) return null;
  const query = tx
    .select({ userId: externalIdentities.userId })
    .from(externalIdentities)
    .where(
      and(
        eq(externalIdentities.accountId, inbox.accountId),
        eq(externalIdentities.provider, "slack"),
        eq(externalIdentities.externalWorkspaceId, installation.externalWorkspaceId),
        eq(externalIdentities.externalUserId, inbox.actor.providerUserId),
      ),
    )
    .limit(1);
  const [identity] = await (options?.lock ? query.for("share", { of: externalIdentities }) : query);
  return identity?.userId ?? { pending_identity: true };
};
export function createSlackPermissionWitness(
  clientFactory: AccountSlackClientFactory = defaultAccountSlackClientFactory,
): NonNullable<IntegrationProvider["permissionWitness"]> {
  return async (db, occurrence) => {
    try {
      if (occurrence.envelope.actor.isBot || occurrence.envelope.actor.machine) return null;
      const payload = slackRoutingPayloadSchema.parse(occurrence.payload);
      if (
        !payload.channelId &&
        occurrence.eventClass !== "capability_press" &&
        occurrence.envelope.type !== "slack.identity_link"
      )
        return null;
      const installation = await loadSlackAccountIntegration(db, occurrence.connectionKey);
      if (
        !installation ||
        installation.accountId !== occurrence.accountId ||
        installation.disabledAt ||
        !installation.healthCheckedAt ||
        installation.healthError !== null
      )
        return null;
      ensureInboundFailureRegistry();
      const client = wrapSlackInbound(
        db,
        clientFactory(installation),
        installation,
        "slack_inbound_permission",
      );
      const providerUserId = occurrence.envelope.actor.providerUserId;
      const user = await client.usersInfo(providerUserId);
      const authTest = await client.authTest();
      const directMessage = payload.channelType === "im";
      // A signed IM event proves the bot is a party and its human actor is the counterpart.
      let member =
        directMessage &&
        occurrence.envelope.subject.channelType === "im" &&
        occurrence.envelope.subject.channelId === payload.channelId &&
        payload.authenticatedActorProviderUserId === providerUserId &&
        authTest.user_id === installation.botUserId &&
        (authTest.is_enterprise_install === true ||
          authTest.team_id === installation.externalWorkspaceId);
      if (occurrence.envelope.type === "slack.identity_link")
        member =
          user.id === providerUserId &&
          authTest.user_id === installation.botUserId &&
          (authTest.is_enterprise_install === true ||
            authTest.team_id === installation.externalWorkspaceId);
      let cursor: string | undefined;
      if (occurrence.eventClass === "capability_press" && !payload.channelId) member = true;
      for (let page = 0; !directMessage && payload.channelId && page < 20; page++) {
        const result = await client.conversationsMembers({
          channel: payload.channelId,
          cursor,
          limit: 200,
        });
        if (result.members.includes(providerUserId)) {
          member = true;
          break;
        }
        if (!result.nextCursor) break;
        if (result.nextCursor === cursor || page === 19)
          throw new Error("permission_witness_pending");
        cursor = result.nextCursor;
      }
      return slackPermissionWitnessSchema.parse({
        installationId: installation.id,
        accountId: installation.accountId,
        lifecycleRevision: installation.lifecycleRevision,
        accessRevision: installation.accessRevision,
        workspaceId: installation.externalWorkspaceId,
        providerUserId,
        channelId: payload.channelId ?? "capability",
        member,
        user,
        authTest,
      });
    } catch (error) {
      if (error instanceof RoutingRefusal) return null;
      throw error;
    }
  };
}
export const revalidateSlackPermission: NonNullable<
  IntegrationProvider["revalidatePermission"]
> = async (tx, { inbox, projectId, userId, witness }) => {
  const parsed = slackPermissionWitnessSchema.safeParse(witness);
  const payload = slackRoutingPayloadSchema.safeParse(inbox.payload);
  if (!parsed.success || !payload.success) return { refused: "context_only" };
  const evidence = parsed.data;
  if (
    evidence.installationId !== inbox.connectionKey ||
    evidence.accountId !== inbox.accountId ||
    evidence.providerUserId !== inbox.actor.providerUserId ||
    evidence.channelId !==
      (payload.data.channelId ??
        (inbox.eventClass === "capability_press" || inbox.eventType === "slack.identity_link"
          ? "capability"
          : undefined)) ||
    evidence.user.id !== inbox.actor.providerUserId ||
    !evidence.member ||
    evidence.user.deleted ||
    evidence.user.is_bot
  )
    return { refused: "context_only" };
  const context = await readSlackRoutingBinding(
    tx,
    inbox.accountId,
    inbox.connectionKey,
    projectId,
  );
  if (
    !context ||
    context.integration.lifecycleRevision !== evidence.lifecycleRevision ||
    context.integration.accessRevision !== evidence.accessRevision ||
    context.integration.externalWorkspaceId !== evidence.workspaceId ||
    context.integration.botUserId !== evidence.authTest.user_id
  )
    return { refused: "destination_access_revoked" };
  const sender = await resolveSlackSender(tx, inbox);
  return sender === userId ? { ok: true } : { refused: "context_only" };
};
