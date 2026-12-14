import type { JsonObject, JsonValue } from "@/lib/json-value";
import { BLOCK_TEXT_MAX, plainText, truncate } from "./block-text";
import { identityLinkButton, identityOfferIdHint } from "./identity-offer";
import { escapeSlackEntities } from "./entities";

export const HOME_OPEN_MAX = 25;

const HOME_TITLE_MAX = 200;

export interface HomeConversation {
  refId: string;
  kind: "breakout" | "dm";
  taskNumber: number;
  title: string;
  status: string;
  activityAt: Date;
  closedAt?: Date;
  permalink?: string;
  taskUrl?: string;
}

export type AppHomeViewInput =
  | { kind: "connect"; slackUserId: string; claimButton: boolean; notice?: string }
  | {
      kind: "index";
      open: HomeConversation[];
      closed: HomeConversation[];
      openOverflowed: boolean;
    };

function dateToken(date: Date): string {
  const unix = Math.floor(date.getTime() / 1000);
  return `<!date^${String(unix)}^{date_short_pretty} at {time}|${date.toISOString()}>`;
}

function conversationBlock(conversation: HomeConversation): JsonObject {
  const title = escapeSlackEntities(
    truncate(conversation.title.trim() || "Untitled", HOME_TITLE_MAX),
  );
  const taskLabel = `#${String(conversation.taskNumber)}`;
  const task = conversation.taskUrl ? `<${conversation.taskUrl}|${taskLabel}>` : taskLabel;
  return {
    type: "section",
    text: {
      type: "mrkdwn",
      text: `*${title}* · ${task} · ${escapeSlackEntities(conversation.status)} · ${dateToken(conversation.activityAt)}`,
    },
    ...(conversation.permalink
      ? {
          accessory: {
            type: "button",
            text: plainText("Open thread", BLOCK_TEXT_MAX),
            url: conversation.permalink,
          },
        }
      : {}),
  };
}

/** Build one App Home view. Pure Block Kit projection, with no Slack or DB I/O. */
export function buildAppHomeView(input: AppHomeViewInput): JsonObject {
  if (input.kind === "connect") {
    const blocks: JsonValue[] = [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: "Your Slack account isn't linked to unc yet. Link it to see your conversations here.",
        },
      },
      {
        type: "context",
        block_id: "unc_identity_id",
        elements: [{ type: "mrkdwn", text: identityOfferIdHint(input.slackUserId) }],
      },
    ];
    if (input.notice) {
      blocks.push({
        type: "section",
        text: { type: "mrkdwn", text: escapeSlackEntities(input.notice) },
      });
    }
    if (input.claimButton) {
      blocks.push({
        type: "actions",
        block_id: "unc_identity_actions",
        elements: [identityLinkButton()],
      });
    }
    return { type: "home", private_metadata: "", blocks };
  }

  const blocks: JsonValue[] = [
    { type: "header", text: plainText("Your conversations") },
    ...(input.open.length > 0
      ? input.open.map(conversationBlock)
      : [
          {
            type: "section",
            text: { type: "mrkdwn", text: "You have no open conversations." },
          },
        ]),
  ];
  if (input.openOverflowed) {
    blocks.push({
      type: "context",
      elements: [{ type: "mrkdwn", text: "More open conversations aren't shown here." }],
    });
  }
  if (input.closed.length > 0) {
    blocks.push(
      { type: "divider" },
      { type: "header", text: plainText("Recently closed") },
      ...input.closed.map(conversationBlock),
    );
  }
  return { type: "home", private_metadata: "", blocks };
}
