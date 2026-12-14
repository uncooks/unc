import { eq } from "drizzle-orm";
import {
  armSlackResultNotice,
  requestPublishedResultCardProjectionRefresh,
} from "./result-card-projections";
import { slackChannelOffers } from "@/server/db/schema";
import { readEntityName } from "../entity-names";
import { readSlackUnfurlOperation, slackUnfurlOperationSourceChannelSql } from "./provider-storage";
import { createSlackChannelOffer } from "./channel-offer-storage";
import { prepareSlackChannelRebind } from "./channel-rebind";
import type { ChannelKindSpec, ChannelOutboundSpec } from "../routing/registry";
import { recheckSlackSendDestination, slackSendFence } from "./routing-authority";
import { resolveSlackDestination } from "./destinations";
import { SLACK_AUTHORITY, slackCoordinatesSchema } from "./routing-types";

export function createSlackChannelKinds(
  outbound: Pick<ChannelOutboundSpec, "handlers" | "reconcile" | "inPlaceStatus" | "errorCodes">,
  reads: Pick<ChannelKindSpec, "readChannel" | "listParticipants"> = {},
): Record<string, ChannelKindSpec> {
  return Object.fromEntries(
    ["channel", "thread", "dm"].map((kind) => [
      kind,
      {
        kind,
        ...reads,
        prepareRebind: prepareSlackChannelRebind,
        coordinateSchema: slackCoordinatesSchema,
        spawnsThreads: kind === "channel",
        ...(kind === "dm"
          ? { automaticResultDelivery: "origin" as const, requiresBoundContinuationSource: true }
          : {}),
        connectionKey(coordinates) {
          const value = slackCoordinatesSchema.safeParse(coordinates);
          return value.success ? value.data.installationId : null;
        },
        conversationKey(coordinates) {
          const value = slackCoordinatesSchema.safeParse(coordinates);
          return value.success && value.data.thread_ts
            ? `${value.data.channel}:${value.data.thread_ts}`
            : null;
        },
        replyEventTypes: [
          "slack.thread_reply",
          "slack.mention",
          "slack.message_edited",
          "slack.message_deleted",
          ...(kind === "dm" ? ["slack.dm_message"] : []),
        ],
        destinationFence(input) {
          const coordinates = slackCoordinatesSchema.parse(input.channel.destination);
          return {
            authorityKind: SLACK_AUTHORITY,
            lockOwner: coordinates.installationId,
            projectId: input.projectId,
          };
        },
        checkDestination: resolveSlackDestination,
        resolveDestination: resolveSlackDestination,
        outbound: {
          ...outbound,
          armResultNotice: armSlackResultNotice,
          refreshPublishedResultForDocument: requestPublishedResultCardProjectionRefresh,
          failureSourceChannelSql: slackUnfurlOperationSourceChannelSql,
          async resolveFailureVisibility(tx, op) {
            const projection = await readSlackUnfurlOperation(tx, op);
            return { sourceTaskChannelId: projection?.sourceChannelId ?? undefined };
          },
          async resolveDisplayName(tx, input) {
            const coordinates = slackCoordinatesSchema.parse(input.coordinates);
            const name = await readEntityName(tx, {
              accountIntegrationId: coordinates.installationId,
              kind: "channel",
              externalId: coordinates.channel,
            });
            if (kind === "dm" || coordinates.channel.startsWith("D")) return "Slack DM";
            if (name) return `#${name}${coordinates.thread_ts ? " thread" : ""}`;
            // A channel destination stays a channel until its root post opens the thread.
            return coordinates.thread_ts ? "Slack thread" : "Slack channel";
          },
          createOffer: createSlackChannelOffer,
          async bindOffer(tx, offerId, outboxId) {
            await tx
              .update(slackChannelOffers)
              .set({ outboxId })
              .where(eq(slackChannelOffers.id, offerId));
          },
          composerStatus: kind === "dm",
          supportedOps: [
            "create_root",
            "closure_notice",
            "post",
            "update",
            "delete",
            "reaction",
            "status",
            "upload",
            "result_card",
            "unfurl",
          ],
          postable: true,
          revocable: true,
          rootRequired(coordinates) {
            return (
              (kind === "channel" || kind === "dm") &&
              !slackCoordinatesSchema.parse(coordinates).thread_ts
            );
          },
          threadCoordinates(coordinates, receipt) {
            const before = slackCoordinatesSchema.parse(coordinates);
            const after = slackCoordinatesSchema.parse(receipt.coordinates);
            if (
              before.installationId !== after.installationId ||
              before.channel !== after.channel ||
              !after.thread_ts
            )
              throw new Error("destination_invalid");
            return { ...before, thread_ts: after.thread_ts };
          },
          sendAuthorityKind: SLACK_AUTHORITY,
          sendFence: slackSendFence,
          recheckDestination: recheckSlackSendDestination,
          label(coordinates) {
            const value = slackCoordinatesSchema.parse(coordinates);
            return `${kind === "dm" ? "Slack DM" : `#${value.channel}`}${value.thread_ts ? " thread" : ""}`;
          },
        },
      } satisfies ChannelKindSpec,
    ]),
  );
}
