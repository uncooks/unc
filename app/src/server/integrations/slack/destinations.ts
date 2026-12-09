import { readWakeBotPrincipal } from "../routing/wake-bots";
import { and, eq, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import {
  claimEntityNameRefresh,
  completeEntityNameRefresh,
  ENTITY_NAME_TTL_MS,
} from "../entity-names";
import {
  asSlackAccountIntegration,
  defaultAccountSlackClientFactory,
  type AccountSlackClientFactory,
  type SlackClient,
} from "./client";
import { slackChannelKey } from "./channel-names";
import {
  accountIntegrationEntities,
  externalIdentities,
  projectIntegrations,
} from "@/server/db/schema";
import type {
  InboxChannelDestinationInput,
  ChannelDestinationCheck,
  IntegrationProvider,
} from "../routing/registry";
import type { Tx } from "@/server/task-state/tx";
import { isPreparedHumanCapabilityDestination } from "../routing/capability-preparation";
import { readSlackRoutingBinding, readSlackRoutingBindingRuntime } from "./routing-authority";
import { slackCoordinatesSchema, slackRoutingPayloadSchema } from "./routing-types";

/** Local-only checks; sender channel-membership evidence is revalidated separately. */
export async function resolveSlackDestination(
  tx: Tx,
  input: InboxChannelDestinationInput,
): Promise<ChannelDestinationCheck> {
  const coordinates = slackCoordinatesSchema.safeParse(input.channel.destination);
  if (!coordinates.success || input.channel.provider !== "slack")
    return { refused: "destination_invalid" };
  if (
    !["channel", "thread", "dm"].includes(input.channel.kind) ||
    (input.channel.kind !== "dm" && coordinates.data.channel.startsWith("D")) ||
    (input.channel.kind === "thread" && !coordinates.data.thread_ts)
  )
    return { refused: "destination_invalid" };
  const context = await readSlackRoutingBinding(
    tx,
    input.accountId,
    coordinates.data.installationId,
    input.projectId,
  );
  if (!context) return { refused: "destination_access_revoked" };
  const revisions = {
    accessRevision: context.integration.accessRevision,
    bindingRevision: context.binding.bindingRevision,
  };
  if (input.channel.kind !== "dm") return { privacy: "public", ownerUserId: null, ...revisions };
  const origin = slackRoutingPayloadSchema.safeParse(input.inbox.payload);
  if (
    !origin.success ||
    input.inbox.connectionKey !== coordinates.data.installationId ||
    (origin.data.channelId !== coordinates.data.channel &&
      !isPreparedHumanCapabilityDestination(tx, input))
  )
    return { refused: "destination_private_owner_required" };
  if (!coordinates.data.channel.startsWith("D") || !coordinates.data.ownerProviderUserId)
    return { refused: "destination_private_owner_required" };
  if (input.actor.isBot && !input.actor.machine) {
    const hint = input.inbox.wakeBotDestinationSponsor;
    const sponsor =
      input.inbox.wakeBotAuthority?.sponsorUserId ??
      (hint?.projectId === input.projectId ? hint.userId : "");
    const principal = await readWakeBotPrincipal(tx, input.projectId, input.inbox, sponsor);
    return principal
      ? { privacy: "private", ownerUserId: principal.sponsorUserId, ...revisions }
      : { refused: "destination_private_owner_required" };
  }
  const [identity] = await tx
    .select({ userId: externalIdentities.userId })
    .from(externalIdentities)
    .where(
      and(
        eq(externalIdentities.accountId, input.accountId),
        eq(externalIdentities.provider, "slack"),
        eq(externalIdentities.externalWorkspaceId, context.integration.externalWorkspaceId),
        eq(externalIdentities.externalUserId, coordinates.data.ownerProviderUserId),
      ),
    )
    .limit(1)
    .for("share", { of: externalIdentities });
  if (
    !identity ||
    (input.actor.uncUserId !== undefined && identity.userId !== input.actor.uncUserId) ||
    (!input.actor.machine && input.actor.providerUserId !== coordinates.data.ownerProviderUserId)
  )
    return { refused: "destination_private_owner_required" };
  return { privacy: "private", ownerUserId: identity.userId, ...revisions };
}
// A picker request discovers at most 600 channels (three pages of 200).
// No retries: a provider outage must degrade to cached destinations promptly.
const DISCOVERY_PAGE_LIMIT = 200;
const DISCOVERY_MAX_PAGES = 3;

function cachedChannels(db: AppDb, installationId: string) {
  return db
    .select({
      externalId: accountIntegrationEntities.externalId,
      name: accountIntegrationEntities.name,
      stale: sql<boolean>`${accountIntegrationEntities.fetchedAt} < now() - make_interval(secs => ${ENTITY_NAME_TTL_MS / 1000})`,
    })
    .from(accountIntegrationEntities)
    .where(
      and(
        eq(accountIntegrationEntities.accountIntegrationId, installationId),
        eq(accountIntegrationEntities.kind, "channel"),
      ),
    );
}

async function discoverChannels(db: AppDb, installationId: string, client: SlackClient) {
  const channels = new Map<string, string>();
  let cursor: string | undefined;
  for (let page = 0; page < DISCOVERY_MAX_PAGES; page++) {
    const result = await client.conversationsList({
      types: "public_channel,private_channel",
      limit: DISCOVERY_PAGE_LIMIT,
      maxRetries: 0,
      ...(cursor ? { cursor } : {}),
    });
    for (const channel of result.channels.slice(0, DISCOVERY_PAGE_LIMIT)) {
      if (channel.isMember && !channel.id.startsWith("D")) channels.set(channel.id, channel.name);
    }
    if (!result.nextCursor || result.nextCursor === cursor) break;
    cursor = result.nextCursor;
  }
  // The same TTL/claim helpers as inbound name refresh preserve a rename that
  // arrives during discovery. Fresh names outrank this best-effort lookup.
  for (const [channelId, name] of channels) {
    const key = slackChannelKey(installationId, channelId);
    const claim = await claimEntityNameRefresh(db, key);
    if (claim) await completeEntityNameRefresh(db, key, name, claim);
  }
}

export function createSlackDestinationLister(
  clientFactory: AccountSlackClientFactory = defaultAccountSlackClientFactory,
): NonNullable<IntegrationProvider["listDestinations"]> {
  return async (db, input) => {
    const bindings = await db
      .select({ installationId: projectIntegrations.accountIntegrationId })
      .from(projectIntegrations)
      .where(
        and(
          eq(projectIntegrations.accountId, input.accountId),
          eq(projectIntegrations.projectId, input.projectId),
        ),
      );
    const destinations: Awaited<ReturnType<NonNullable<IntegrationProvider["listDestinations"]>>> =
      [];
    for (const binding of bindings) {
      const context = await readSlackRoutingBindingRuntime(
        db,
        input.accountId,
        binding.installationId,
        input.projectId,
      );
      if (!context) continue;
      let names = (await cachedChannels(db, binding.installationId)).filter(
        (name) => !name.externalId.startsWith("D"),
      );
      if (names.length === 0 || names.some((name) => name.stale)) {
        try {
          await discoverChannels(
            db,
            binding.installationId,
            clientFactory(asSlackAccountIntegration(context.integration)),
          );
          names = await cachedChannels(db, binding.installationId);
        } catch {
          // No provider errors, channel names, workspace ids or credentials in telemetry.
          console.warn("[slack-destinations] channel discovery unavailable");
        }
      }
      for (const name of names) {
        if (name.externalId.startsWith("D")) continue;
        destinations.push({
          provider: "slack",
          kind: "channel",
          label: `#${name.name ?? name.externalId}`,
          destination: { installationId: binding.installationId, channel: name.externalId },
        });
      }
    }
    return destinations;
  };
}

/** @public Slack routing tests consume this function through a spread of dynamic module imports. */
export const listSlackDestinations = createSlackDestinationLister();
