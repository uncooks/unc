import { getUrlPolicy } from "@/server/routing/url-policy";
import { externalUrlFor } from "@/lib/tenant-host";
import { createHash } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import { taskPath } from "@/lib/entity-urls";
import { isJsonObject, jsonStringField, type JsonObject } from "@/lib/json-value";
import type { AppDb } from "@/server/db/client";
import { projectIntegrations } from "@/server/db/schema";
import { taskStateStatusLabel } from "@/lib/task-state/dashboard";
import { readSlackHomeChannelRows } from "./provider-storage";
import { readSlackRoutingBinding } from "./routing-authority";
import { registerSlackAccountEventHandler } from "./account-event-registry";
import { resolveUsableExternalPublicOrigin } from "@/server/lib/external-origin";
import {
  buildAppHomeView,
  HOME_OPEN_MAX,
  type AppHomeViewInput,
  type HomeConversation,
} from "./app-home-blocks";
import {
  SlackApiError,
  type SlackAccountIntegrationRow,
  type SlackClient,
  type AccountSlackClientFactory,
} from "./client";
import { isSlackUserEligibleForAutoBinding } from "./eligibility";
import { isAccountMember, lookupIdentity } from "./identity";

const HOME_CARD_VERSION = "v2";
const HOME_METADATA_PREFIX = `unc-home:${HOME_CARD_VERSION}:`;
const HOME_METADATA_PATTERN = new RegExp(`^unc-home:${HOME_CARD_VERSION}:([a-f0-9]{64}):(c|d)$`);
const CLOSED_LOOKBACK_MS = 30 * 24 * 60 * 60 * 1000;
const CLOSED_MAX = 10;

interface PreviousHomeMetadata {
  digest: string;
  complete: boolean;
}

function previousHomeMetadata(value: string | null): PreviousHomeMetadata | null {
  if (!value?.startsWith(HOME_METADATA_PREFIX)) return null;
  const match = HOME_METADATA_PATTERN.exec(value);
  return match?.[1] ? { digest: match[1], complete: match[2] === "c" } : null;
}

function digestInput(input: AppHomeViewInput): string {
  const content =
    input.kind === "connect"
      ? {
          version: HOME_CARD_VERSION,
          kind: input.kind,
          slackUserId: input.slackUserId,
          claimButton: input.claimButton,
        }
      : {
          version: HOME_CARD_VERSION,
          kind: input.kind,
          openOverflowed: input.openOverflowed,
          open: input.open.map(digestConversation),
          closed: input.closed.map(digestConversation),
        };
  return createHash("sha256").update(JSON.stringify(content)).digest("hex");
}

function digestConversation(conversation: HomeConversation) {
  return {
    refId: conversation.refId,
    kind: conversation.kind,
    taskNumber: conversation.taskNumber,
    title: conversation.title,
    status: conversation.status,
    activityAt: conversation.activityAt.getTime(),
    closedAt: conversation.closedAt?.getTime() ?? null,
  };
}

function homeView(input: AppHomeViewInput, digest: string, complete: boolean): JsonObject {
  return {
    ...buildAppHomeView(input),
    private_metadata: `${HOME_METADATA_PREFIX}${digest}:${complete ? "c" : "d"}`,
  };
}

async function publish(
  client: SlackClient,
  args: {
    slackUserId: string;
    input: AppHomeViewInput;
    digest: string;
    complete: boolean;
    hash?: string;
  },
): Promise<boolean> {
  try {
    await client.viewsPublish({
      user_id: args.slackUserId,
      view: homeView(args.input, args.digest, args.complete),
      ...(args.hash ? { hash: args.hash } : {}),
    });
    return true;
  } catch (error) {
    if (error instanceof SlackApiError && error.code === "hash_conflict") {
      console.info("[slack-app-home] views.publish lost a hash race");
      return false;
    }
    throw error;
  }
}

/** Republish the connect card after its Home-origin identity-link button was pressed. */
export async function publishAppHomeConnectNotice(args: {
  client: SlackClient;
  slackUserId: string;
  claimButton: boolean;
  notice: string;
  hash?: string;
}): Promise<boolean> {
  const input: AppHomeViewInput = {
    kind: "connect",
    slackUserId: args.slackUserId,
    claimButton: args.claimButton,
    notice: args.notice,
  };
  return publish(args.client, {
    slackUserId: args.slackUserId,
    input,
    digest: digestInput(input),
    // A notice is one-open feedback. `d` makes the next Home open rebuild the
    // same digest without the notice instead of leaving it pinned forever.
    complete: false,
    ...(args.hash ? { hash: args.hash } : {}),
  });
}

/**
 * Permalinks decorate conversation rows. They never decide whether a row is
 * present because the unc task can keep running after its Slack thread is gone,
 * and the row retains the only unc link plus its status and activity. The ref
 * text is stable database content, while `message_not_found` confirms that one
 * root is gone, so both are settled buttonless results and keep the pass
 * complete. Other API failures may recover. The channel-wide
 * `channel_not_found` therefore keeps the same buttonless row but degrades the
 * pass so the next Home open retries. Neither outcome removes a conversation.
 */
async function addPermalinks(
  client: SlackClient,
  conversations: HomeConversation[],
  coordinates: Map<string, { channel: string; ts: string }>,
): Promise<{ conversations: HomeConversation[]; complete: boolean }> {
  const result: HomeConversation[] = [];
  let complete = true;
  for (const conversation of conversations) {
    const parsed = coordinates.get(conversation.refId);
    if (!parsed) {
      result.push(conversation);
      continue;
    }
    try {
      const { permalink } = await client.chatGetPermalink({
        channel: parsed.channel,
        message_ts: parsed.ts,
      });
      result.push({ ...conversation, permalink });
    } catch (error) {
      const permanent = error instanceof SlackApiError && error.code === "message_not_found";
      if (permanent) {
        result.push(conversation);
        continue;
      }
      // A transient failure must not make a live conversation disappear. Keep
      // its row buttonless for this render and mark the view degraded so the
      // next open retries the permalink.
      complete = false;
      result.push(conversation);
    }
  }
  return { conversations: result, complete };
}

export async function handleAppHomeOpenedEvent(
  deps: { db: AppDb; clientFactory: AccountSlackClientFactory; now?: () => Date },
  args: { integration: SlackAccountIntegrationRow; event: JsonObject },
): Promise<{ published: boolean; reason: string }> {
  const tab = jsonStringField(args.event, "tab");
  const slackUserId = jsonStringField(args.event, "user");
  const channel = jsonStringField(args.event, "channel");
  if (
    tab !== "home" ||
    !slackUserId ||
    !channel ||
    args.integration.disabledAt !== null ||
    !args.integration.healthCheckedAt ||
    args.integration.healthError
  ) {
    return { published: false, reason: "ignored" };
  }

  const eventView =
    args.event.view != null && isJsonObject(args.event.view) ? args.event.view : null;
  const oldMetadata = previousHomeMetadata(
    eventView ? jsonStringField(eventView, "private_metadata") : null,
  );
  const viewHash = eventView ? jsonStringField(eventView, "hash") : null;
  const identity = await lookupIdentity(deps.db, {
    accountId: args.integration.accountId,
    provider: "slack",
    externalWorkspaceId: args.integration.externalWorkspaceId,
    externalUserId: slackUserId,
  });

  if (!identity) {
    const client = deps.clientFactory(args.integration);
    let claimButton = false;
    let notice: string | undefined;
    try {
      const [authTest, slackUser] = await Promise.all([
        client.authTest(),
        client.usersInfo(slackUserId),
      ]);
      claimButton =
        isSlackUserEligibleForAutoBinding(slackUser, {
          integration: args.integration,
          authTest,
        }).eligible &&
        args.integration.selfServeClaimEnabled &&
        resolveUsableExternalPublicOrigin() !== null;
    } catch {
      notice =
        "I couldn't check whether this Slack account can be linked just now. Ask an unc admin for help.";
    }
    const input: AppHomeViewInput = {
      kind: "connect",
      slackUserId,
      claimButton,
      ...(notice ? { notice } : {}),
    };
    const digest = digestInput(input);
    if (oldMetadata?.complete === true && oldMetadata.digest === digest) {
      return { published: false, reason: "unchanged" };
    }
    const published = await publish(client, {
      slackUserId,
      input,
      digest,
      complete: notice === undefined,
      ...(viewHash ? { hash: viewHash } : {}),
    });
    return { published, reason: published ? "connect" : "hash_conflict" };
  }

  if (!(await isAccountMember(deps.db, identity.userId, args.integration.accountId))) {
    // `external_identities_account_member_fkey` requires this identity's
    // `(account_id, user_id)` membership and cascades it on offboarding. A
    // successful lookup without membership is therefore an impossible database
    // state, not a user-facing card. Keep the explicit authorization check so
    // this read surface still fails closed if that invariant is ever broken.
    console.error("[slack-app-home] identity exists without account membership", {
      integrationId: args.integration.id,
      slackUserId,
    });
    return { published: false, reason: "identity_without_membership" };
  }

  const now = (deps.now ?? (() => new Date()))();
  const bindings = await deps.db
    .select({ projectId: projectIntegrations.projectId })
    .from(projectIntegrations)
    .where(
      and(
        eq(projectIntegrations.accountId, args.integration.accountId),
        eq(projectIntegrations.accountIntegrationId, args.integration.id),
        isNull(projectIntegrations.disabledAt),
      ),
    );
  const scopes: { projectId: string; accessRevision: number; bindingRevision: number }[] = [];
  for (const binding of bindings) {
    const context = await readSlackRoutingBinding(
      deps.db,
      args.integration.accountId,
      args.integration.id,
      binding.projectId,
    );
    if (context)
      scopes.push({
        projectId: binding.projectId,
        accessRevision: context.integration.accessRevision,
        bindingRevision: context.binding.bindingRevision,
      });
  }
  const common = {
    accountId: args.integration.accountId,
    installationId: args.integration.id,
    ownerUserId: identity.userId,
    scopes,
  };
  const [openRows, closedRows] = await Promise.all([
    readSlackHomeChannelRows(deps.db, { ...common, closed: false, limit: HOME_OPEN_MAX + 1 }),
    readSlackHomeChannelRows(deps.db, {
      ...common,
      closed: true,
      limit: CLOSED_MAX,
      since: new Date(now.getTime() - CLOSED_LOOKBACK_MS),
    }),
  ]);
  const openOverflowed = openRows.length > HOME_OPEN_MAX;
  const visibleOpen = openRows.slice(0, HOME_OPEN_MAX);
  const origin = resolveUsableExternalPublicOrigin();
  const conversationFromChannel = (row: (typeof openRows)[number]): HomeConversation => ({
    refId: row.channel.id,
    kind: row.channel.side ? "breakout" : "dm",
    taskNumber: row.taskNumber,
    title: row.title,
    status: taskStateStatusLabel({ phase: row.phase, outcome: row.outcome }),
    activityAt: row.activityAt,
    ...(row.channel.closedAt ? { closedAt: row.channel.closedAt } : {}),
    ...(origin
      ? {
          taskUrl: externalUrlFor(
            {
              accountSlug: row.accountSlug,
              canonicalPath: taskPath(row.accountSlug, row.projectSlug, row.taskNumber),
            },
            getUrlPolicy(),
            origin,
          ),
        }
      : {}),
  });
  const open = visibleOpen.map(conversationFromChannel);
  const closed = closedRows.map(conversationFromChannel);
  const input: AppHomeViewInput = { kind: "index", open, closed, openOverflowed };
  const digest = digestInput(input);
  if (oldMetadata?.complete === true && oldMetadata.digest === digest) {
    return { published: false, reason: "unchanged" };
  }

  const coordinates = new Map<string, { channel: string; ts: string }>();
  for (const row of [...visibleOpen, ...closedRows]) {
    const channelId = jsonStringField(row.channel.coordinates, "channel");
    const ts = jsonStringField(row.channel.coordinates, "thread_ts");
    if (channelId && ts) coordinates.set(row.channel.id, { channel: channelId, ts });
  }
  const client = deps.clientFactory(args.integration);
  // Keep each list serial so one Home open does not burst as many as 25 calls
  // into chat.getPermalink's shared method-level rate limit. The lists are
  // disjoint, though, so a full closed list need not wait behind every open row.
  const [openWithPermalinks, closedWithPermalinks] = await Promise.all([
    addPermalinks(client, open, coordinates),
    addPermalinks(client, closed, coordinates),
  ]);
  // Keep the +1 probe's pre-permalink answer. A permanent drop can make the
  // visible list shorter, but the overflow notice still truthfully means there
  // are more database conversations than this tab lists.
  const resolvedInput: AppHomeViewInput = {
    kind: "index",
    open: openWithPermalinks.conversations,
    closed: closedWithPermalinks.conversations,
    openOverflowed,
  };
  const published = await publish(client, {
    slackUserId,
    input: resolvedInput,
    digest,
    complete: openWithPermalinks.complete && closedWithPermalinks.complete,
    ...(viewHash ? { hash: viewHash } : {}),
  });
  return { published, reason: published ? "index" : "hash_conflict" };
}

let registered = false;
export function registerSlackAppHome(): void {
  if (registered) return;
  registered = true;
  registerSlackAccountEventHandler(
    "app_home_opened",
    async ({ db, integration, event, clientFactory, now }) => {
      await handleAppHomeOpenedEvent(
        { db, clientFactory, ...(now ? { now } : {}) },
        { integration, event },
      );
    },
  );
}
