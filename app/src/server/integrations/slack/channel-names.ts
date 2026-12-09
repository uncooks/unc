// `C04AB…` → `eng`, cached so a transcript row or a task's Channels roster can
// print `#eng`.
//
// ## Nothing here runs on the post path, and nothing here runs on a render path
//
// Resolving a channel name means `conversations.info`. Putting that call in
// the outbound transport would buy a label at the cost of a Slack round trip
// on every outbound message, and putting it in the transcript query would make
// reading a task depend on Slack being up. So the name is written to
// `account_integration_entities` by the events that need it, and read from
// there by whoever renders:
//
// - an inbound message routed to a task with that Slack conversation attached
//   (`createSlackEntityNameFollowUp`, after routing committed), which also fills
//   the handles of the message's author and the people it mentions;
// - Canvas publication preparation and the loop destination picker;
// - `channel_rename` / `group_rename` state facts (`state-facts.ts`).
//
// ## Renames cost no call
//
// A `channel_rename` event carries the new name in its own payload, so it
// writes directly. The lazy refresh exists for the first sighting of a channel
// and as a backstop for a rename we never heard about; its 24-hour TTL says how
// much it is trusted to matter.
//
// The rename OUTRANKS the refresh, and which one STARTED first does not decide
// it. A refresh holds a claim across its `conversations.info` round trip and may
// only write if that claim still stands, so a rename landing mid-flight wins and
// the lookup's now-stale answer is thrown away. Without that, a rename would
// appear to work and then quietly undo itself when the older response arrived —
// with the old name stamped fresh for the next 24 hours.
import type { AppDb } from "@/server/db/client";
import { and, eq, inArray, isNotNull, ne, sql } from "drizzle-orm";
import { isJsonObject, jsonStringField } from "@/lib/json-value";
import { integrationInboxDeliveries, taskChannels, tasks } from "@/server/db/schema";
import { publishTaskEntitySources } from "@/server/engine/user-signals";
import {
  claimEntityNameRefresh,
  completeEntityNameRefresh,
  type EntityNameKey,
} from "@/server/integrations/entity-names";
import type { InboxOccurrence } from "../routing/registry";
import { slackMentionedUserIds } from "./blocks";
import {
  asSlackAccountIntegration,
  defaultAccountSlackClientFactory,
  isSlackUserId,
  type AccountSlackClientFactory,
  type SlackClient,
} from "./client";
import { refreshSlackUserNames } from "./directory-cache";
import { slackInstallationBlockedSql } from "./external-work";
import { loadSlackAccountIntegration } from "./provider-storage";

/** One attempt, no retries: a label never holds a delivery job for long. */
export const SLACK_CHANNEL_NAME_REFRESH_TIMEOUT_MS = 3_000;
/** The whole batch of `users.info` lookups one routed message may spend on names. */
export const SLACK_USER_NAME_REFRESH_BUDGET_MS = 5_000;

/** The entity key for one Slack conversation. */
export function slackChannelKey(accountIntegrationId: string, channelId: string): EntityNameKey {
  return { accountIntegrationId, kind: "channel", externalId: channelId };
}

/**
 * A `D…` id is a 1:1 DM, which has no name and never will.
 *
 * Cheaper than the negative cache and more honest: there is nothing to ask
 * about. An mpim is NOT excluded here — its id is shaped like a channel's and
 * only `conversations.info` can tell them apart, so it takes the round trip
 * once and then lives in the negative cache like anything else.
 */
function couldHaveAName(channelId: string): boolean {
  return channelId.length > 0 && !channelId.startsWith("D");
}

async function publishSlackChannelNameChanged(db: AppDb, key: EntityNameKey): Promise<void> {
  const rows = await db
    .selectDistinct({ taskId: tasks.id })
    .from(tasks)
    .innerJoin(taskChannels, eq(taskChannels.taskId, tasks.id))
    .where(
      and(
        sql`${taskChannels.coordinates}->>'installationId' = ${key.accountIntegrationId}`,
        eq(taskChannels.provider, "slack"),
        // The Channels roster lists every non-closed row, root-pending ones included.
        ne(taskChannels.status, "closed"),
        sql`${taskChannels.coordinates}->>'channel' = ${key.externalId}`,
      ),
    );
  await publishTaskEntitySources(
    db,
    rows.map((row) => ({
      taskId: row.taskId,
      sources: ["account_integration_entities.channel_name"],
    })),
  );
}

/**
 * Refresh one channel's cached name if nobody else is already doing it.
 *
 * BEST EFFORT by contract. Every caller is on a path whose real job is
 * delivering a message, and a label is never worth failing that for — so this
 * swallows, logs the error's name only, and returns.
 *
 * A failed or abandoned refresh writes nothing. The claim's short lease expires
 * on its own and the next inbound message retries, which is why there is no
 * rollback here to forget.
 */
export async function refreshSlackChannelName(
  db: AppDb,
  args: {
    accountIntegrationId: string;
    channelId: string;
    client: SlackClient;
    signal?: AbortSignal;
    maxRetries?: number;
  },
): Promise<void> {
  if (!couldHaveAName(args.channelId)) return;
  const key = slackChannelKey(args.accountIntegrationId, args.channelId);
  try {
    const claim = await claimEntityNameRefresh(db, key, {
      predicate: sql`NOT ${slackInstallationBlockedSql(args.accountIntegrationId)}`,
    });
    if (!claim) return;
    const info = await args.client.conversationsInfo(
      { channel: args.channelId, maxRetries: args.maxRetries },
      { signal: args.signal },
    );
    // Conditional on still holding the claim. A `channel_rename` can land while
    // this lookup is on the wire, and this response is then already out of date
    // — writing it would undo the rename and stamp the old name fresh for a day.
    //
    // An im or mpim genuinely has no name. Writing null is the answer, not a
    // failure — it stops this channel being re-asked on every message.
    const changed = await completeEntityNameRefresh(
      db,
      key,
      info.isIm || info.isMpim ? null : (info.name ?? null),
      claim,
    );
    if (changed) await publishSlackChannelNameChanged(db, key);
  } catch (error) {
    console.warn(
      `[slack-channel-names] could not resolve a channel name (${
        error instanceof Error ? error.name : "unknown error"
      })`,
    );
  }
}

/**
 * The people a routed message makes worth naming: its human author first, then
 * everyone it mentions outside quotes and code. Never our own bot.
 */
function slackPeopleToName(inbox: InboxOccurrence, botUserId: string): string[] {
  if (!isJsonObject(inbox.payload)) return [];
  const author = inbox.envelope.actor.isBot
    ? null
    : jsonStringField(inbox.payload, "authenticatedActorProviderUserId");
  const stored = inbox.payload.message ?? null;
  const message = isJsonObject(stored) ? stored : {};
  const mentioned = slackMentionedUserIds({
    text: jsonStringField(message, "text") ?? undefined,
    ...(message.blocks === undefined ? {} : { blocks: message.blocks }),
  });
  return [...new Set([...(author ? [author] : []), ...mentioned])].filter(
    (id) => isSlackUserId(id) && id !== botUserId && id !== "USLACKBOT",
  );
}

/**
 * `afterRouted` for Slack: fill the names a task's views print for a routed
 * message, once that task holds its conversation as an active channel — the
 * conversation's own name (none for a DM) and the handles of its author and the
 * people it mentions, each with the person verdict an outbound ping checks.
 *
 * The committed delivery decides eligibility, so ignored, `no_loop` and
 * identity-held inputs never call Slack. The account client is unwrapped, like
 * the loop picker's cache fill: a failed lookup records no external failure
 * cause, so it can never block the installation's other Slack work.
 */
export function createSlackEntityNameFollowUp(
  clientFactory: AccountSlackClientFactory = defaultAccountSlackClientFactory,
) {
  return async (db: AppDb, input: { inbox: InboxOccurrence; deliveryId: string }) => {
    const { inbox } = input;
    const channelId = isJsonObject(inbox.payload)
      ? jsonStringField(inbox.payload, "channelId")
      : null;
    if (!channelId) return;
    const [attached] = await db
      .select({ id: taskChannels.id })
      .from(integrationInboxDeliveries)
      .innerJoin(taskChannels, eq(taskChannels.taskId, integrationInboxDeliveries.taskId))
      .where(
        and(
          eq(integrationInboxDeliveries.id, input.deliveryId),
          eq(integrationInboxDeliveries.status, "settled"),
          inArray(integrationInboxDeliveries.decision, ["created", "followup"]),
          isNotNull(integrationInboxDeliveries.taskId),
          eq(taskChannels.provider, "slack"),
          eq(taskChannels.status, "active"),
          sql`${taskChannels.coordinates}->>'installationId' = ${inbox.connectionKey}`,
          sql`${taskChannels.coordinates}->>'channel' = ${channelId}`,
        ),
      )
      .limit(1);
    if (!attached) return;
    const installation = await loadSlackAccountIntegration(db, inbox.connectionKey);
    if (
      !installation ||
      installation.accountId !== inbox.accountId ||
      installation.disabledAt !== null
    )
      return;
    const client = clientFactory(asSlackAccountIntegration(installation));
    if (couldHaveAName(channelId))
      await refreshSlackChannelName(db, {
        accountIntegrationId: installation.id,
        channelId,
        client,
        signal: AbortSignal.timeout(SLACK_CHANNEL_NAME_REFRESH_TIMEOUT_MS),
        maxRetries: 0,
      });
    const people = slackPeopleToName(inbox, installation.botUserId);
    if (people.length)
      await refreshSlackUserNames(db, {
        accountIntegrationId: installation.id,
        userIds: people,
        client,
        signal: AbortSignal.timeout(SLACK_USER_NAME_REFRESH_BUDGET_MS),
      });
  };
}
