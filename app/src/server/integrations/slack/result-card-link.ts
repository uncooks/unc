import { slackPressContext } from "./press-normalize";
import { respondToSlackPress } from "./press-response";
import { slackRoutingClientFactory, withSlackRoutingClientFactory } from "./routing-provider";
import { z } from "zod";
import { and, eq } from "drizzle-orm";
import { isJsonObject, jsonStringField, type JsonObject } from "@/lib/json-value";
import type { AppDb } from "@/server/db/client";
import { resultAttempts, slackResultCardProjections, taskChannels } from "@/server/db/schema";
import {
  defaultSlackClientFactory,
  flattenSlackBindingContext,
  type AccountIntegrationRow,
  type SlackClientFactory,
} from "./client";
import { readSlackRoutingBindingRuntime } from "./routing-authority";
import { verifyResultCardAction } from "./result-card-token";
import { actorId, responseUrlOf } from "./interactivity-payload";
import { isBotActor } from "./identity-link-press";
import { requestSlackIdentityLink, slackIdentityFeedback } from "./identity-intake";

/** Identity-only bridge: a Result link control can never reach a legacy decision handler. */
export async function handleCoreResultCardLink(
  deps: { db: AppDb; clientFactory?: SlackClientFactory },
  integration: AccountIntegrationRow,
  payload: JsonObject,
): Promise<boolean> {
  const action = Array.isArray(payload.actions) ? payload.actions[0] : null;
  if (!action || !isJsonObject(action) || action.action_id !== "result_card_link") return false;
  const refuse = async () => {
    const transient = slackPressContext(payload);
    if (transient)
      await respondToSlackPress(
        integration,
        transient,
        { decision: "refused", reason: "invalid_capability" },
        { clientFactory: slackRoutingClientFactory },
      );
    return true;
  };
  const value = jsonStringField(action, "value");
  const target = value ? verifyResultCardAction(value) : null;
  if (target?.action !== "link") return refuse();
  if (!z.uuid().safeParse(target.cardId).success || !z.uuid().safeParse(target.refId).success)
    return refuse();
  const [row] = await deps.db
    .select({
      projection: slackResultCardProjections,
      channel: taskChannels,
      projectId: resultAttempts.projectId,
      attemptState: resultAttempts.state,
    })
    .from(slackResultCardProjections)
    .innerJoin(taskChannels, eq(taskChannels.id, slackResultCardProjections.channelId))
    .innerJoin(resultAttempts, eq(resultAttempts.id, slackResultCardProjections.attemptId))
    .where(
      and(
        eq(slackResultCardProjections.id, target.cardId),
        eq(slackResultCardProjections.attemptId, target.attemptId),
        eq(slackResultCardProjections.channelId, target.refId),
      ),
    );
  if (!row) return refuse();
  if (
    row.projection.desiredDeleted ||
    row.attemptState === "invalidated" ||
    row.channel.status === "closed" ||
    row.channel.coordinates.installationId !== integration.id
  )
    return refuse();
  const context = await readSlackRoutingBindingRuntime(
    deps.db,
    integration.accountId,
    integration.id,
    row.projectId,
  );
  if (!context) return refuse();
  const bound = flattenSlackBindingContext(context);
  const user = actorId(payload);
  if (!user || isBotActor(payload, user, bound)) return true;
  const client = (deps.clientFactory ?? defaultSlackClientFactory)(bound);
  const response = responseUrlOf(payload.response_url);
  const channel = jsonStringField(row.channel.coordinates, "channel");
  const thread = jsonStringField(row.channel.coordinates, "thread_ts");
  const say = async (text: string) => {
    if (response) {
      try {
        await client.postInteractionResponse({ responseUrl: response, text });
        return;
      } catch {
        /* Expired response URLs fall back to the presser only. */
      }
    }
    if (channel)
      await client.chatPostEphemeral({
        channel,
        user,
        text,
        ...(thread ? { thread_ts: thread } : {}),
        maxRetries: 0,
      });
  };
  try {
    const result = await withSlackRoutingClientFactory(
      () => client,
      () => requestSlackIdentityLink(deps.db, integration, payload, "result"),
    );
    await say(
      result?.decision === "awaiting_identity" && !integration.selfServeClaimEnabled
        ? "Self-service linking is turned off for this workspace. Ask an unc admin to map your Slack account. No task action has been taken."
        : slackIdentityFeedback(result),
    );
  } catch {
    await say(
      "This account could not be linked right now. Ask an unc admin for help. No task action has been taken.",
    );
  }
  return true;
}
