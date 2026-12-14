import { expect, type APIRequestContext } from "@playwright/test";
import type { BehavioralInbox } from "./behavioral-inbox";
import type { BehavioralTask } from "./behavioral-runtime";
import { postSignedSlack } from "./slack-signed";

let sequence = 0;
/** External provider messages only. Normalization, claims and task/input writes stay production-owned. */
export function signedInboxSlack(inbox: BehavioralInbox, request: APIRequestContext) {
  const { client, projectId, slack } = inbox;
  const { workspace } = slack;
  const ts = () =>
    `${String(Math.floor(Date.now() / 1000))}.${String(++sequence).padStart(6, "0")}`;
  const threads = new Map<
    string,
    { userId: string; ts: string; text: string; threadTs?: string }[]
  >();
  const send = async (input: {
    text: string;
    channel?: string;
    root?: string;
    timestamp?: string;
    user?: string;
    bot?: boolean;
    directed?: boolean;
    files?: import("@/lib/json-value").JsonObject[];
  }) => {
    const timestamp = input.timestamp ?? ts();
    const channel = input.channel ?? workspace.channel;
    const text = input.directed ? `<@${workspace.bot}> ${input.text}` : input.text;
    const user = input.user ?? workspace.human;
    const root = input.root ?? timestamp;
    const key = `${channel}:${root}`;
    const messages = [
      ...(threads.get(key) ?? []),
      { userId: user, ts: timestamp, text, ...(input.root ? { threadTs: root } : {}) },
    ];
    threads.set(key, messages);
    await client.e2e.setSlackFakeThread.mutate({
      projectId,
      integrationId: slack.projectIntegrationId,
      channelId: channel,
      rootTs: root,
      messages,
    });
    const event = {
      type: "message",
      channel,
      channel_type: channel.startsWith("D") ? "im" : "channel",
      user,
      ts: timestamp,
      text,
      ...(input.files ? { files: input.files } : {}),
      ...(input.root ? { thread_ts: root } : {}),
      ...(input.bot ? { bot_id: "B_INB_CONTEXT", subtype: "bot_message" } : {}),
    };
    const eventId = `Ev-inb-${workspace.team}-${timestamp}`;
    const body = (type: "message" | "app_mention", id = eventId) =>
      JSON.stringify({
        type: "event_callback",
        team_id: workspace.team,
        api_app_id: workspace.appId,
        event_id: id,
        event: { ...event, type },
      });
    const post = (value: string) =>
      postSignedSlack(request, workspace, slack.accountIntegrationId, "events", value);
    const immutable = body("message");
    await post(immutable);
    const mutate = async (input: { text: string } | { deleted: true }, revision = ts()) => {
      const changed = "text" in input;
      const body = JSON.stringify({
        type: "event_callback",
        team_id: workspace.team,
        api_app_id: workspace.appId,
        event_id: `Ev-inb-mutation-${workspace.team}-${revision}`,
        event: {
          type: "message",
          subtype: changed ? "message_changed" : "message_deleted",
          channel,
          channel_type: event.channel_type,
          event_ts: revision,
          previous_message: event,
          ...(changed
            ? { message: { ...event, text: input.text, edited: { user, ts: revision } } }
            : { deleted_ts: timestamp }),
        },
      });
      const send = () => post(body);
      await send();
      return { revision, replay: send };
    };
    return {
      timestamp,
      root,
      channel,
      body: immutable,
      edit: (text: string, revision?: string) => mutate({ text }, revision),
      delete: (revision?: string) => mutate({ deleted: true }, revision),
      replay: () => post(immutable),
      twin: () => post(body("app_mention", `${eventId}-twin`)),
    };
  };
  const tasks = () =>
    client.task.list.query({
      projectId,
      includeArchived: true,
      kinds: ["regular", "collab"],
    });
  const task = async (index = 0): Promise<BehavioralTask> => {
    await expect
      .poll(async () => (await tasks()).length, { timeout: 40000 })
      .toBeGreaterThan(index);
    const row = (await tasks()).toSorted((a, b) => a.number - b.number)[index];
    if (!row) throw new Error("Signed Slack task missing");
    return { id: row.id, number: row.number, slug: row.slug };
  };
  const deliveries = (message: { channel: string; root: string }, messageTs?: string) =>
    client.e2e.getSlackPublicIngressFixtureState.query({
      projectId,
      integrationId: slack.projectIntegrationId,
      channel: message.channel,
      threadTs: message.root,
      messageTs,
    });
  const publishMention = async (replies: boolean, reopen = true, standard = false) => {
    const seed = (await client.loop.list.query({ projectId })).find(
      (row) => row.systemKey === `slack:${slack.accountIntegrationId}:mention`,
    );
    const workflowId = standard ? inbox.workflowId : seed?.revision?.workflowId;
    if (!seed || !workflowId) throw new Error("Slack mention seed/workflow missing");
    return client.loop.publish.mutate({
      loopId: seed.id,
      name: seed.name,
      action: "create",
      runAsUserId: inbox.runAsUserId,
      workflowId,
      runtimeId: slack.runtimeId,
      trigger: {
        provider: "slack",
        eventTypes: ["slack.mention"],
        authorityConfig: { connectionId: slack.accountIntegrationId },
        conditions: [{ path: "event.command.addressed", op: "eq", value: true }],
      },
      config: {
        title: "{event.text}",
        brief: "{event.text}",
        content: "{event.text}",
        afterClose: { mode: reopen ? "reopen" : "stop", ttlDays: 7 },
        followups: {
          repeats: { enabled: false, message: "" },
          replies: { enabled: replies, message: "{event.text}" },
        },
        channels: [{ triggerOrigin: true, result: true }],
      },
    });
  };
  return { send, ts, tasks, task, deliveries, publishMention };
}
