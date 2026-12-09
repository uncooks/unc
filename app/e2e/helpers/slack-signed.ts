import { createHmac } from "node:crypto";
import { expect, type APIRequestContext } from "@playwright/test";

/** The secret Playwright's web server signs Result card button values with. */
const AUTH_SECRET =
  process.env.BETTER_AUTH_SECRET ?? "playwright-e2e-better-auth-secret-32chars-min";
export const SLACK_RESPONSE_URL = "https://hooks.slack.com/actions/T0E2E/1/e2e-response";

/** The Slack side of one fake workspace, as signed requests name it. */
export interface SlackSigningWorkspace {
  signingSecret: string;
  team: string;
  channel: string;
  bot: string;
  /** The Slack member mapped to the seeded user. */
  human: string;
  appId: string;
}

/** The installation a signed request is posted to. */
export interface SlackSignedInstallation {
  accountIntegrationId: string;
  projectIntegrationId: string;
  projectId: string;
}

/** One card row of `getSlackResultCardState`, as the press helpers need it. */
export interface SlackResultCardRef {
  id: string;
  attemptId: string;
  frozenTaskRefId: string;
  messageTs: string | null;
  channel: string | null;
  thread: string | null;
}

export type SlackResultCardAction = "publish" | "accept" | "reject";

const CARD_ACTION_IDS: Record<SlackResultCardAction, string> = {
  publish: "result_card_publish",
  accept: "result_card_accept",
  reject: "result_card_reject",
};

/**
 * The value Slack echoes back for a card button: the app signs it when it
 * renders the card, and the spec signs the same value with the server's secret.
 */
export function signCardAction(card: SlackResultCardRef, action: SlackResultCardAction): string {
  const prefix = "slack-result-card:";
  const mac = createHmac("sha256", AUTH_SECRET)
    .update(`${prefix}${card.id}:${card.attemptId}:${card.frozenTaskRefId}:${action}`)
    .digest("base64url");
  return `${prefix}${card.id}.${card.attemptId}.${card.frozenTaskRefId}.${action}.${mac}`;
}

function slackSignature(secret: string, body: string, timestamp: string): string {
  return `v0=${createHmac("sha256", secret).update(`v0:${timestamp}:${body}`).digest("hex")}`;
}

/** POST one body to the installation's events or interactivity route, signed as Slack signs it. */
export async function postSignedSlack(
  request: APIRequestContext,
  workspace: SlackSigningWorkspace,
  accountIntegrationId: string,
  route: "events" | "interactivity",
  body: string,
): Promise<void> {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const response = await request.post(`/api/integrations/slack/${accountIntegrationId}/${route}`, {
    headers: {
      Connection: "close",
      "Content-Type": route === "events" ? "application/json" : "application/x-www-form-urlencoded",
      "x-slack-request-timestamp": timestamp,
      "x-slack-signature": slackSignature(workspace.signingSecret, body, timestamp),
    },
    data: body,
  });
  expect(response.status()).toBe(200);
}

export async function postSlackInteractivity(
  request: APIRequestContext,
  workspace: SlackSigningWorkspace,
  accountIntegrationId: string,
  payload: object,
): Promise<void> {
  await postSignedSlack(
    request,
    workspace,
    accountIntegrationId,
    "interactivity",
    `payload=${encodeURIComponent(JSON.stringify(payload))}`,
  );
}

/** A channel thread message from the mapped member that mentions the bot. */
export function directedSlackMessage(
  workspace: SlackSigningWorkspace,
  threadTs: string,
  eventTs: string,
  text: string,
) {
  const { bot, channel, human } = workspace;
  return {
    type: "message",
    channel_type: "channel",
    channel,
    user: human,
    ts: eventTs,
    thread_ts: threadTs,
    text: `<@${bot}> ${text}`,
    blocks: [
      {
        type: "rich_text",
        elements: [
          {
            type: "rich_text_section",
            elements: [
              { type: "user", user_id: bot },
              { type: "text", text: ` ${text}` },
            ],
          },
        ],
      },
    ],
  };
}

/** The signed `event_callback` body for one directed thread mention. */
export function slackMentionEventBody(
  workspace: SlackSigningWorkspace,
  input: { eventId: string; threadTs: string; eventTs: string; text: string },
): string {
  return JSON.stringify({
    type: "event_callback",
    team_id: workspace.team,
    api_app_id: workspace.appId,
    event_id: input.eventId,
    event: directedSlackMessage(workspace, input.threadTs, input.eventTs, input.text),
  });
}

/** A `block_actions` press of one Work Object card button. */
export function cardActionPayload(
  workspace: SlackSigningWorkspace,
  input: {
    card: SlackResultCardRef;
    action: SlackResultCardAction;
    user?: string;
    triggerId: string;
  },
): object {
  const { card } = input;
  const user = input.user ?? workspace.human;
  return {
    type: "block_actions",
    team: { id: workspace.team },
    user: { id: user, team_id: workspace.team },
    api_app_id: workspace.appId,
    trigger_id: input.triggerId,
    container: {
      type: "message",
      message_ts: card.messageTs,
      channel_id: card.channel,
    },
    channel: { id: card.channel },
    response_url: SLACK_RESPONSE_URL,
    actions: [
      {
        type: "button",
        action_id: CARD_ACTION_IDS[input.action],
        value: signCardAction(card, input.action),
        action_ts: `${String(Math.floor(Date.now() / 1000))}.000001`,
      },
    ],
  };
}

/** The Reject modal's `view_submission`, carrying the typed feedback. */
export function rejectModalPayload(
  workspace: SlackSigningWorkspace,
  installation: SlackSignedInstallation,
  input: { card: SlackResultCardRef; feedback: string; user?: string },
): object {
  const user = input.user ?? workspace.human;
  return {
    type: "view_submission",
    team: { id: workspace.team },
    user: { id: user, team_id: workspace.team },
    api_app_id: workspace.appId,
    view: {
      id: `V-${input.card.id}`,
      callback_id: "result_card_reject_modal",
      private_metadata: JSON.stringify({
        v: 1,
        tok: signCardAction(input.card, "reject"),
        integrationId: installation.projectIntegrationId,
        projectId: installation.projectId,
        r: SLACK_RESPONSE_URL,
      }),
      state: {
        values: {
          feedback: { text: { type: "plain_text_input", value: input.feedback } },
        },
      },
    },
  };
}
