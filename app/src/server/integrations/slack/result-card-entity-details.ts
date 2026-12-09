import { z } from "zod";
import { signResultCardAction } from "./result-card-token";
import { eq } from "drizzle-orm";
import { slackResultCardProjections, taskChannels } from "@/server/db/schema";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import {
  registerSlackEntityDetailsHandler,
  type SlackCoreEntityDetailsContext,
} from "./entity-details-registry";
import { loadResultCardProjectionView } from "./result-card-projections";
import { resultCardActions } from "./result-card-action-registry";
import { renderSlackResultCard, RESULT_CARD_EXTERNAL_REF_TYPE } from "./result-card-render";
import { mintSlackReviewCapability } from "./review-capability";
import { logSlackWriteWarnings } from "./write-warnings";

export async function presentCoreResultCardDetails(
  input: SlackCoreEntityDetailsContext,
): Promise<void> {
  const { db, integration, request } = input;
  const [row] = z.uuid().safeParse(request.externalRef.id).success
    ? await db
        .select({ projection: slackResultCardProjections, channel: taskChannels })
        .from(slackResultCardProjections)
        .innerJoin(taskChannels, eq(taskChannels.id, slackResultCardProjections.channelId))
        .where(eq(slackResultCardProjections.id, request.externalRef.id))
    : [];
  const sourceMatches =
    row &&
    row.channel.coordinates.installationId === integration.id &&
    (!request.channel || request.channel === row.channel.coordinates.channel) &&
    (!request.messageTs || request.messageTs === row.projection.messageTs) &&
    (!request.threadTs || request.threadTs === row.channel.coordinates.thread_ts);
  const view = sourceMatches ? await loadResultCardProjectionView(db, row.projection) : null;
  const minted = view
    ? await mintSlackReviewCapability(db, {
        integration,
        slackUserId: request.user,
        cardId: view.cardId,
      })
    : { kind: "unavailable" as const };
  if (view && row && minted.kind === "minted") {
    const now = await dueWorkTime(db);
    const { entity } = renderSlackResultCard(view, {
      actions: resultCardActions({
        view,
        taskId: row.projection.taskId,
        generation: row.projection.generation,
        expiresAt: new Date(now.getTime() + 600_000),
      }),
    });
    const echo = await input.client().entityPresentDetails({
      trigger_id: request.triggerId,
      metadata: {
        ...entity,
        entity_payload: {
          ...entity.entity_payload,
          attributes: {
            ...entity.entity_payload.attributes,
            full_size_preview: {
              is_supported: true,
              mime_type: "application/vnd.slack-embed",
              preview_url: minted.url,
            },
          },
        },
      },
    });
    logSlackWriteWarnings(
      {
        surface: "details_panel",
        method: "entity.presentDetails",
        projectionId: row.projection.id,
      },
      echo,
    );
    return;
  }
  const echo = await input.client().entityPresentDetails({
    trigger_id: request.triggerId,
    error:
      minted.kind === "unlinked"
        ? {
            status: "custom",
            custom_title: "Link your Slack account",
            ...(integration.selfServeClaimEnabled && view
              ? {
                  actions: [
                    {
                      text: "Link my account",
                      action_id: "result_card_link",
                      value: signResultCardAction({
                        cardId: view.cardId,
                        attemptId: view.attemptId,
                        refId: view.refId,
                        action: "link",
                      }),
                      style: "primary" as const,
                    },
                  ],
                }
              : {}),
            custom_message: integration.selfServeClaimEnabled
              ? "Link your Slack account to unc to review this Result."
              : "Ask an unc admin to link your Slack account.",
          }
        : { status: "not_found" },
  });
  logSlackWriteWarnings({ surface: "details_panel", method: "entity.presentDetails" }, echo);
}
let registered = false;
export function registerResultCardEntityDetails(): void {
  if (registered) return;
  registered = true;
  registerSlackEntityDetailsHandler(RESULT_CARD_EXTERNAL_REF_TYPE, presentCoreResultCardDetails);
}
