/**
 * Work Object plumbing: what the typed client puts on the wire, and what the
 * two fakes record, for `chat.postMessage` / `chat.update` / `chat.delete` /
 * `entity.presentDetails`.
 *
 * Whether Slack RENDERS a card is live evidence only (`pnpm probe:slack
 * --operation work-object`). Nothing here can
 * answer it.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createEnvGatedSlackClient,
  createSlackClient,
  inspectEnvGatedSlackThread,
  inspectEnvGatedSlackWorkObjects,
  resetEnvGatedSlackFake,
  SlackApiError,
  type IntegrationRow,
  type SlackWorkObjectEntity,
} from "@/server/integrations/slack/client";
import { createFakeSlackClient } from "../helpers/fake-slack";

function json(body: object): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function card(title: string, status: string): SlackWorkObjectEntity {
  return {
    entity_type: "slack#/entities/task",
    url: "https://unc.sh/p/demo/tasks/7",
    external_ref: { id: "attempt-1", type: "unc_result" },
    entity_payload: {
      attributes: {
        title: { text: title },
        full_size_preview: { is_supported: true, mime_type: "application/vnd.slack-embed" },
      },
      fields: { status: { value: status } },
      actions: {
        primary_actions: [
          { text: "Accept", action_id: "result_accept", value: "v1", style: "primary" },
          { text: "Accept and publish to Canvas", action_id: "result_accept_publish", value: "v1" },
        ],
        overflow_actions: [
          { text: "Request changes", action_id: "result_request_changes", value: "v1" },
        ],
      },
    },
  };
}

function recordingFetch(responses: object[]): {
  fetchImpl: typeof fetch;
  requests: { method: string; params: Record<string, string> }[];
} {
  const requests: { method: string; params: Record<string, string> }[] = [];
  const fetchImpl: typeof fetch = (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const body = typeof init?.body === "string" ? init.body : "";
    requests.push({
      method: url.split("/").at(-1) ?? "",
      params: Object.fromEntries(new URLSearchParams(body)),
    });
    return Promise.resolve(json(responses.shift() ?? { ok: true }));
  };
  return { fetchImpl, requests };
}

describe("typed client encodes Work Objects", () => {
  it("requires the entity url Slack's schema requires", () => {
    // @ts-expect-error `url` is required on a Work Object entity.
    const missingUrl: SlackWorkObjectEntity = {
      entity_type: "slack#/entities/task",
      external_ref: { id: "attempt-1" },
      entity_payload: { attributes: { title: { text: "Result" } }, fields: {} },
    };
    expect(missingUrl).not.toHaveProperty("url");
  });

  it("merges entities with event metadata on chat.postMessage and surfaces warnings", async () => {
    const { fetchImpl, requests } = recordingFetch([
      {
        ok: true,
        ts: "1.1",
        warning: "missing_charset",
        response_metadata: {
          warnings: ["missing_charset"],
          messages: ["App does not support rich preview type slack#/entities/task"],
        },
        message: { metadata: { event_type: "unc_outbound", event_payload: {} } },
      },
    ]);
    const client = createSlackClient({ token: "secret", fetchImpl, maxRetries: 0 });
    const entity = card("Result: draft", "ready_for_review");

    const posted = await client.chatPostMessage({
      channel: "C1",
      thread_ts: "0.9",
      text: "Result ready for review",
      metadata: { event_type: "unc_outbound", event_payload: { id: "x" } },
      entities: [entity],
    });

    expect(posted).toEqual({
      ts: "1.1",
      appId: undefined,
      warnings: ["missing_charset", "App does not support rich preview type slack#/entities/task"],
      messageMetadata: { event_type: "unc_outbound", event_payload: {} },
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.method).toBe("chat.postMessage");
    expect(JSON.parse(requests[0]?.params.metadata ?? "null")).toEqual({
      event_type: "unc_outbound",
      event_payload: { id: "x" },
      entities: [entity],
    });
  });

  it("sends metadata on chat.update only when asked, so omission keeps the card", async () => {
    const { fetchImpl, requests } = recordingFetch([{ ok: true }, { ok: true }]);
    const client = createSlackClient({ token: "secret", fetchImpl, maxRetries: 0 });
    const next = card("Result: accepted", "accepted");

    await expect(
      client.chatUpdate({ channel: "C1", ts: "1.1", text: "accepted", entities: [next] }),
    ).resolves.toEqual({});
    await client.chatUpdate({ channel: "C1", ts: "1.1", text: "text only" });

    expect(JSON.parse(requests[0]?.params.metadata ?? "null")).toEqual({ entities: [next] });
    expect(requests[1]?.params).not.toHaveProperty("metadata");
  });

  it("encodes entity.presentDetails and never retries its single-use trigger", async () => {
    const { fetchImpl, requests } = recordingFetch([{ ok: true }]);
    const client = createSlackClient({ token: "secret", fetchImpl, maxRetries: 3 });
    const entity = card("Result", "ready_for_review");
    const metadata = {
      ...entity,
      entity_payload: {
        ...entity.entity_payload,
        attributes: {
          ...entity.entity_payload.attributes,
          full_size_preview: {
            is_supported: true,
            mime_type: "application/vnd.slack-embed",
            preview_url: "https://unc.sh/embed/slack/result/opaque",
          },
        },
      },
    };
    await client.entityPresentDetails({ trigger_id: "13.14.abc", metadata });
    expect(requests[0]?.method).toBe("entity.presentDetails");
    expect(requests[0]?.params.trigger_id).toBe("13.14.abc");
    expect(JSON.parse(requests[0]?.params.metadata ?? "null")).toEqual(metadata);

    let attempts = 0;
    const failing = createSlackClient({
      token: "secret",
      maxRetries: 3,
      sleep: () => Promise.resolve(),
      fetchImpl: () => {
        attempts += 1;
        return Promise.reject(new TypeError("fetch failed"));
      },
    });
    await expect(
      failing.entityPresentDetails({ trigger_id: "t", error: { status: "restricted" } }),
    ).rejects.toMatchObject({ code: "network_error" });
    expect(attempts).toBe(1);
  });
});

describe("env-gated fake records Work Object cards", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("records post, in-place update, delete and details-panel answers", async () => {
    vi.stubEnv("UNC_SLACK_FAKE", "1");
    const integration = {
      id: "I-wo",
      botToken: "never-used",
      botUserId: "U_BOT",
      externalWorkspaceId: "T1",
      appId: "A1",
      disabledAt: null,
    } as IntegrationRow;
    resetEnvGatedSlackFake(integration.id);
    const client = createEnvGatedSlackClient(integration);

    const { ts } = await client.chatPostMessage({
      channel: "C1",
      thread_ts: "0.9",
      text: "Result ready",
      entities: [card("Result", "ready_for_review")],
    });
    await client.chatUpdate({
      channel: "C1",
      ts,
      text: "Result accepted",
      entities: [card("Result", "accepted")],
    });
    // Text-only update: Slack keeps the previous metadata, so the card stays.
    await client.chatUpdate({ channel: "C1", ts, text: "Result accepted." });
    await client.entityPresentDetails({
      trigger_id: "trig-1",
      metadata: card("Result", "accepted"),
    });
    await client.chatDelete({ channel: "C1", ts });

    const observed = inspectEnvGatedSlackWorkObjects(integration.id);
    expect(observed.cards).toEqual([
      {
        channel: "C1",
        ts,
        threadTs: "0.9",
        text: "Result accepted.",
        entities: [card("Result", "accepted")],
        updates: 2,
        deleted: true,
      },
    ]);
    expect(observed.presentedDetails).toEqual([
      {
        triggerId: "trig-1",
        metadata: card("Result", "accepted"),
        userAuthRequired: false,
        error: null,
      },
    ]);
  });

  it("reads one thread's posts, plain text and Work Objects, with their edits", async () => {
    vi.stubEnv("UNC_SLACK_FAKE", "1");
    const integration = {
      id: "I-thread",
      botToken: "never-used",
      botUserId: "U_BOT",
      externalWorkspaceId: "T1",
      appId: "A1",
      disabledAt: null,
    } as IntegrationRow;
    resetEnvGatedSlackFake(integration.id);
    const client = createEnvGatedSlackClient(integration);

    const progress = await client.chatPostMessage({
      channel: "C1",
      thread_ts: "0.9",
      text: "Handed off.",
      entities: [card("Task", "queued")],
    });
    await client.chatUpdate({
      channel: "C1",
      ts: progress.ts,
      text: "Handed off.",
      entities: [card("Task", "started")],
    });
    const summary = await client.chatPostMessage({
      channel: "C1",
      thread_ts: "0.9",
      text: "Done.",
    });
    await client.chatPostMessage({ channel: "C1", thread_ts: "0.8", text: "Other thread." });
    const deleted = await client.chatPostMessage({
      channel: "C1",
      thread_ts: "0.9",
      text: "Gone.",
    });
    await client.chatDelete({ channel: "C1", ts: deleted.ts });

    expect(inspectEnvGatedSlackThread(integration.id, { channel: "C1", ts: "0.9" })).toEqual([
      {
        channel: "C1",
        ts: progress.ts,
        threadTs: "0.9",
        text: "Handed off.",
        updates: 1,
        entities: [card("Task", "started")],
      },
      {
        channel: "C1",
        ts: summary.ts,
        threadTs: "0.9",
        text: "Done.",
        updates: 0,
        entities: null,
      },
    ]);
  });
});

describe("unit fake follows chat.update's metadata rule", () => {
  it("keeps metadata when an update omits it and replaces it when an update sends it", async () => {
    const client = createFakeSlackClient({ trackPostedMessages: true });
    const { ts } = await client.chatPostMessage({
      channel: "C1",
      text: "card",
      metadata: { event_type: "unc_outbound", event_payload: { id: "x" } },
      entities: [card("A", "ready_for_review")],
    });
    const read = async () =>
      (
        await client.conversationsReplies({ channel: "C1", ts, include_all_metadata: true })
      ).messages.find((message) => message.ts === ts);

    expect((await read())?.metadata).toEqual({
      event_type: "unc_outbound",
      event_payload: { id: "x" },
      entities: [card("A", "ready_for_review")],
    });

    await client.chatUpdate({ channel: "C1", ts, text: "text only" });
    expect((await read())?.metadata).toEqual({
      event_type: "unc_outbound",
      event_payload: { id: "x" },
      entities: [card("A", "ready_for_review")],
    });

    await client.chatUpdate({ channel: "C1", ts, text: "B", entities: [card("B", "accepted")] });
    expect((await read())?.metadata).toEqual({ entities: [card("B", "accepted")] });

    await client.chatDelete({ channel: "C1", ts });
    expect(await read()).toBeUndefined();
    expect(client.callsTo("chat.update")[1]?.args).toMatchObject({
      entities: [card("B", "accepted")],
    });
  });

  it("records entity.presentDetails and can fail it", async () => {
    const ok = createFakeSlackClient();
    await ok.entityPresentDetails({ trigger_id: "t1", error: { status: "not_found" } });
    expect(ok.callsTo("entity.presentDetails")).toEqual([
      {
        method: "entity.presentDetails",
        args: { trigger_id: "t1", error: { status: "not_found" } },
      },
    ]);
    const failing = createFakeSlackClient({ presentDetailsError: "invalid_trigger_id" });
    await expect(failing.entityPresentDetails({ trigger_id: "t2" })).rejects.toBeInstanceOf(
      SlackApiError,
    );
  });

  it("records applied writes before surfacing one-shot timeouts", async () => {
    const hooks: string[] = [];
    const client = createFakeSlackClient({
      trackPostedMessages: true,
      postOutcomes: [{ kind: "applied_then_timeout" }],
      updateOutcomes: [{ kind: "applied_then_timeout" }],
      deleteOutcomes: [{ kind: "applied_then_timeout" }],
      onPost: () => {
        hooks.push("post");
        return Promise.resolve();
      },
      onUpdate: () => {
        hooks.push("update");
        return Promise.resolve();
      },
      onDelete: () => {
        hooks.push("delete");
        return Promise.resolve();
      },
    });

    await expect(
      client.chatPostMessage({
        channel: "C1",
        thread_ts: "100.001",
        text: "Result attempt 1",
        metadata: { event_type: "unc_outbound", event_payload: { id: "result-1" } },
        entities: [card("Result", "submitted")],
      }),
    ).rejects.toMatchObject({ method: "chat.postMessage", code: "timeout" });

    const read = async () =>
      (
        await client.conversationsReplies({
          channel: "C1",
          ts: "100.001",
          include_all_metadata: true,
        })
      ).messages;
    const [posted] = await read();
    expect(posted).toMatchObject({
      text: "Result attempt 1",
      metadata: {
        event_type: "unc_outbound",
        event_payload: { id: "result-1" },
        entities: [card("Result", "submitted")],
      },
    });
    if (!posted?.ts) throw new Error("tracked post did not receive a ts");

    await expect(
      client.chatUpdate({
        channel: "C1",
        ts: posted.ts,
        text: "Result accepted",
        entities: [card("Result", "accepted")],
      }),
    ).rejects.toMatchObject({ method: "chat.update", code: "timeout" });
    expect(await read()).toEqual([
      expect.objectContaining({
        ts: posted.ts,
        text: "Result accepted",
        metadata: { entities: [card("Result", "accepted")] },
      }),
    ]);

    await expect(client.chatDelete({ channel: "C1", ts: posted.ts })).rejects.toMatchObject({
      method: "chat.delete",
      code: "timeout",
    });
    expect(await read()).toEqual([]);
    expect(hooks).toEqual(["post", "update", "delete"]);
  });

  it("queues definite errors and can omit metadata from read-back", async () => {
    const client = createFakeSlackClient({
      trackPostedMessages: true,
      stripReplyMetadata: true,
      postOutcomes: [{ kind: "error", code: "channel_not_found" }, { kind: "success" }],
    });
    const input = {
      channel: "C1",
      thread_ts: "100.002",
      text: "Result attempt 2",
      metadata: { event_type: "unc_outbound", event_payload: { id: "result-2" } },
      entities: [card("Result", "ready_for_review")],
    };

    await expect(client.chatPostMessage(input)).rejects.toMatchObject({
      method: "chat.postMessage",
      code: "channel_not_found",
    });
    expect((await client.conversationsReplies({ channel: "C1", ts: "100.002" })).messages).toEqual(
      [],
    );

    const posted = await client.chatPostMessage(input);
    expect((await client.conversationsReplies({ channel: "C1", ts: "100.002" })).messages).toEqual([
      expect.objectContaining({
        ts: posted.ts,
        text: "Result attempt 2",
      }),
    ]);
    expect(
      (await client.conversationsReplies({ channel: "C1", ts: "100.002" })).messages[0],
    ).not.toHaveProperty("metadata");
  });
});
