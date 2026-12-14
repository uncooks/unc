import { and, eq, inArray } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import {
  externalIdentities,
  members,
  projects,
  taskChannels,
  tasks,
  users,
} from "@/server/db/schema";
import { readEntityPersonVerdicts } from "@/server/integrations/entity-names";
import type { OutboxRow } from "../routing/registry";
import { slackMentionedUserIds } from "./blocks";
import { isSlackBotMessage, isSlackUserId, type SlackClient } from "./client";
import { resolveSlackUserCached, slackUserPersonVerdict } from "./directory-cache";
import type { SlackOutboxCoordinates } from "./outbox-reconcile";
import { loadSlackAccountIntegration } from "./provider-storage";

export interface SlackMentionRecipient {
  /** The unc user, or null for a Slack member who is not linked to one. */
  userId: string | null;
  providerUserId: string;
  /** `@user_<name>` / `@<name>` for a linked person; a bare id always works. */
  handles: readonly string[];
}

/** Unlinked, mention-only ids one post may verify with Slack. */
export const SLACK_MENTION_VERIFY_MAX = 8;
/** Total time one post may spend on those `users.info` calls. */
export const SLACK_MENTION_VERIFY_BUDGET_MS = 3_000;

/**
 * Members of this exact source (or its proven private counterparty) who may be
 * pinged: every human author, linked or not, plus everyone a human mentioned
 * outside quotes and code.
 *
 * A mentioned id can be another app's bot user, which a ping would invoke. A
 * linked person is human by construction. An unlinked one is pinged only when
 * the post actually names them (`candidateIds`) and Slack confirms an active
 * human, from the cached verdict or a bounded `users.info`.
 */
export async function readSlackMentionAudience(
  db: AppDb,
  client: SlackClient,
  op: OutboxRow,
  coordinates: SlackOutboxCoordinates,
  signal: AbortSignal,
  candidateIds: readonly string[] = [],
): Promise<readonly SlackMentionRecipient[]> {
  if (!op.taskId || !op.channelId) return [];
  try {
    const installation = await loadSlackAccountIntegration(db, coordinates.installationId);
    const [scope] = await db
      .select({ channel: taskChannels, accountId: projects.accountId })
      .from(taskChannels)
      .innerJoin(tasks, eq(tasks.id, taskChannels.taskId))
      .innerJoin(projects, eq(projects.id, tasks.projectId))
      .where(and(eq(taskChannels.id, op.channelId), eq(taskChannels.taskId, op.taskId)));
    if (
      !scope ||
      !installation ||
      installation.accountId !== scope.accountId ||
      scope.channel.coordinates.installationId !== coordinates.installationId ||
      scope.channel.coordinates.channel !== coordinates.channel ||
      (scope.channel.coordinates.thread_ts ?? undefined) !== coordinates.thread_ts
    )
      return [];
    const ids = new Set<string>();
    const authors = new Set<string>();
    const notMember = (id: string) => id === installation.botUserId || id === "USLACKBOT";
    let cursor: string | undefined;
    for (let page = 0; page < 3; page++) {
      const result = coordinates.thread_ts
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
      for (const message of result.messages.slice(0, 100)) {
        if (
          !message.user ||
          !isSlackUserId(message.user) ||
          isSlackBotMessage(message) ||
          notMember(message.user)
        )
          continue;
        ids.add(message.user);
        authors.add(message.user);
        for (const id of slackMentionedUserIds(message)) if (!notMember(id)) ids.add(id);
      }
      if (ids.size >= 100 || result.messages.length > 100) return [];
      if (!result.nextCursor) break;
      if (result.nextCursor === cursor || page === 2) return [];
      cursor = result.nextCursor;
    }
    const owner = scope.channel.coordinates.ownerProviderUserId;
    const isPrivate = scope.channel.privacy === "private";
    if (isPrivate && scope.channel.ownerUserId && typeof owner === "string" && isSlackUserId(owner))
      ids.add(owner);
    if (!ids.size) return [];
    const mapped = await db
      .select({
        userId: users.id,
        name: users.name,
        providerUserId: externalIdentities.externalUserId,
      })
      .from(externalIdentities)
      .innerJoin(users, eq(users.id, externalIdentities.userId))
      .innerJoin(
        members,
        and(eq(members.userId, users.id), eq(members.organizationId, scope.accountId)),
      )
      .where(
        and(
          eq(externalIdentities.accountId, scope.accountId),
          eq(externalIdentities.provider, "slack"),
          eq(externalIdentities.externalWorkspaceId, installation.externalWorkspaceId),
          inArray(externalIdentities.externalUserId, [...ids]),
        ),
      );
    const linked: SlackMentionRecipient[] = mapped
      .filter((person) => !isPrivate || person.userId === scope.channel.ownerUserId)
      .map((person) => ({
        userId: person.userId,
        providerUserId: person.providerUserId,
        handles: [`user_${person.name}`, person.name],
      }));
    if (isPrivate) return linked;
    const linkedIds = new Set(mapped.map((person) => person.providerUserId));
    const unlinked = [...ids].filter((id) => !linkedIds.has(id));
    const candidates = new Set(candidateIds);
    const verified = await verifiedPeople(
      db,
      client,
      installation.id,
      unlinked.filter((id) => !authors.has(id) && candidates.has(id)),
      signal,
    );
    return [
      ...linked,
      ...unlinked
        .filter((id) => authors.has(id) || verified.has(id))
        .map((id) => ({ userId: null, providerUserId: id, handles: [] })),
    ];
  } catch {
    // Missing/bounded evidence suppresses a ping, not the durable message.
    return [];
  }
}

/**
 * The ids among `ids` that are active humans. A fresh cached verdict decides
 * without Slack; the rest cost one `users.info` each, at most
 * {@link SLACK_MENTION_VERIFY_MAX} of them inside
 * {@link SLACK_MENTION_VERIFY_BUDGET_MS}. Anything unanswered is not a person.
 */
async function verifiedPeople(
  db: AppDb,
  client: SlackClient,
  installationId: string,
  ids: readonly string[],
  signal: AbortSignal,
): Promise<ReadonlySet<string>> {
  const people = new Set<string>();
  if (!ids.length) return people;
  const cached = await readEntityPersonVerdicts(db, {
    accountIntegrationId: installationId,
    externalIds: ids,
  });
  const budget = AbortSignal.any([signal, AbortSignal.timeout(SLACK_MENTION_VERIFY_BUDGET_MS)]);
  let asked = 0;
  for (const id of ids) {
    const verdict = cached.get(id);
    if (verdict !== undefined) {
      if (verdict) people.add(id);
      continue;
    }
    if (asked >= SLACK_MENTION_VERIFY_MAX || budget.aborted) continue;
    asked += 1;
    try {
      const user = await resolveSlackUserCached(db, client, installationId, id, { signal: budget });
      if (slackUserPersonVerdict(user, id) === true) people.add(id);
    } catch {
      // Unverified means not pinged; the rest of the audience still holds.
    }
  }
  return people;
}
