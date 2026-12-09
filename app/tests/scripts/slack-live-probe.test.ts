import { describe, expect, it, vi } from "vitest";

import {
  parseSlackLiveProbeArgs,
  readSlackBotTokenFromEnvText,
  runSlackLiveProbe,
  splitSlackLiveProbeEnvFile,
} from "../../scripts/slack-live-probe";
import { createFakeSlackClient } from "../helpers/fake-slack";
import { SlackApiError, type SlackClient } from "@/server/integrations/slack/client";
import type { JsonValue } from "@/lib/json-value";

function outputCollector(): { lines: string[]; write: (line: string) => void } {
  const lines: string[] = [];
  return { lines, write: (line) => lines.push(line) };
}

function clientWith(overrides: Partial<SlackClient>): SlackClient {
  return overrides as SlackClient;
}

describe("slack-live-probe argument grammar", () => {
  it.each([
    ["unknown flag", ["--operation", "auth", "--wat"]],
    ["duplicate operation", ["--operation", "auth", "--operation", "thread"]],
    ["target on auth", ["--operation", "auth", "--channel", "C123"]],
    [
      "write flag on thread",
      [
        "--operation",
        "thread",
        "--channel",
        "C123",
        "--root-ts",
        "1.2",
        "--page-limit",
        "2",
        "--expected-reply-count",
        "5",
        "--allow-write",
      ],
    ],
    [
      "thread without qualifying count",
      ["--operation", "thread", "--channel", "C123", "--root-ts", "1.2", "--page-limit", "2"],
    ],
    [
      "thread that does not exceed its limit",
      [
        "--operation",
        "thread",
        "--channel",
        "C123",
        "--root-ts",
        "1.2",
        "--page-limit",
        "3",
        "--expected-reply-count",
        "3",
      ],
    ],
    [
      "non-decimal thread limit",
      [
        "--operation",
        "thread",
        "--channel",
        "C123",
        "--root-ts",
        "1.2",
        "--page-limit",
        "2e0",
        "--expected-reply-count",
        "5",
      ],
    ],
    [
      "missing DM residue acknowledgement",
      ["--operation", "dm", "--allow-write", "--user", "U123"],
    ],
    ["missing canvas write consent", ["--operation", "canvas", "--channel", "C123"]],
    ["missing mrkdwn write consent", ["--operation", "mrkdwn", "--channel", "C123"]],
    ["missing Home write consent", ["--operation", "home", "--user", "U123"]],
    [
      "mrkdwn cleanup with only one timestamp",
      [
        "--operation",
        "mrkdwn",
        "--allow-write",
        "--channel",
        "C123",
        "--cleanup",
        "--message-ts",
        "123.456",
      ],
    ],
    [
      "mrkdwn timestamps without cleanup consent",
      [
        "--operation",
        "mrkdwn",
        "--allow-write",
        "--channel",
        "C123",
        "--message-ts",
        "123.456",
        "--root-ts",
        "123.123",
      ],
    ],
    [
      "conflicting interaction capabilities",
      [
        "--operation",
        "interactivity",
        "--allow-write",
        "--response-url",
        "https://hooks.slack.com/actions/T/B/secret",
        "--trigger-id",
        "trigger",
      ],
    ],
    ["inline value", ["--operation=auth"]],
  ])("rejects %s before constructing a client or making a request", async (_name, argv) => {
    const createClient = vi.fn();
    const fetchImpl = vi.fn();
    const output = outputCollector();

    const exitCode = await runSlackLiveProbe(argv, {
      env: { SLACK_BOT_OAUTH_TOKEN: "xoxb-should-not-be-read" },
      createClient,
      fetchImpl,
      write: output.write,
    });

    expect(exitCode).toBe(2);
    expect(createClient).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(output.lines).toEqual([
      `${JSON.stringify({ ok: false, operation: null, code: "invalid_usage", stage: "parse" })}\n`,
    ]);
  });

  it("accepts only the fixed operation-specific shapes", () => {
    expect(parseSlackLiveProbeArgs(["--operation", "auth"])).toEqual({ operation: "auth" });
    expect(
      parseSlackLiveProbeArgs([
        "--operation",
        "thread-build",
        "--allow-write",
        "--channel-name",
        "tmp",
        "--page-limit",
        "15",
        "--expected-reply-count",
        "34",
      ]),
    ).toEqual({
      operation: "thread-build",
      channelName: "tmp",
      pageLimit: 15,
      expectedReplyCount: 34,
    });
    expect(
      parseSlackLiveProbeArgs([
        "--operation",
        "thread",
        "--channel",
        "C123",
        "--root-ts",
        "123.456",
        "--page-limit",
        "2",
        "--expected-reply-count",
        "5",
      ]),
    ).toEqual({
      operation: "thread",
      channel: "C123",
      rootTs: "123.456",
      pageLimit: 2,
      expectedReplyCount: 5,
    });
    expect(
      parseSlackLiveProbeArgs([
        "--operation",
        "dm",
        "--allow-write",
        "--user",
        "U123",
        "--ack-residue",
      ]),
    ).toEqual({ operation: "dm", user: "U123" });
    expect(
      parseSlackLiveProbeArgs(["--operation", "canvas", "--allow-write", "--channel", "C123"]),
    ).toEqual({ operation: "canvas", channel: "C123", dumpRoundTrip: false });
    expect(
      parseSlackLiveProbeArgs([
        "--operation",
        "home",
        "--allow-write",
        "--user",
        "U123",
        "--cleanup",
      ]),
    ).toEqual({ operation: "home", user: "U123", cleanup: true, keep: false });
    expect(
      parseSlackLiveProbeArgs(["--operation", "home", "--allow-write", "--user", "U123", "--keep"]),
    ).toEqual({ operation: "home", user: "U123", cleanup: false, keep: true });
    expect(() =>
      parseSlackLiveProbeArgs([
        "--operation",
        "home",
        "--allow-write",
        "--user",
        "U123",
        "--keep",
        "--cleanup",
      ]),
    ).toThrow();
    // The round-trip dump is opt-in: it REPLACES the canvas body with a probe
    // projection and prints the downloaded HTML, so it must never be something
    // an ordinary canvas probe does by accident.
    expect(
      parseSlackLiveProbeArgs([
        "--operation",
        "canvas",
        "--allow-write",
        "--channel",
        "C123",
        "--dump-round-trip",
      ]),
    ).toEqual({ operation: "canvas", channel: "C123", dumpRoundTrip: true });
    expect(
      parseSlackLiveProbeArgs([
        "--operation",
        "mrkdwn",
        "--allow-write",
        "--channel",
        "C123",
        "--cleanup",
      ]),
    ).toEqual({ operation: "mrkdwn", channel: "C123", cleanup: true });
    expect(
      parseSlackLiveProbeArgs([
        "--operation",
        "mrkdwn",
        "--allow-write",
        "--channel",
        "C123",
        "--cleanup",
        "--message-ts",
        "123.456",
        "--root-ts",
        "123.123",
      ]),
    ).toEqual({
      operation: "mrkdwn",
      channel: "C123",
      cleanup: true,
      cleanupTs: { postedTs: "123.456", anchorTs: "123.123" },
    });
    expect(
      parseSlackLiveProbeArgs([
        "--operation",
        "interactivity",
        "--allow-write",
        "--trigger-id",
        "human-trigger",
      ]),
    ).toEqual({ operation: "interactivity", triggerId: "human-trigger" });
  });

  it("reports that interactivity needs a live human capability without constructing a client", async () => {
    const createClient = vi.fn();
    const output = outputCollector();

    const exitCode = await runSlackLiveProbe(["--operation", "interactivity", "--allow-write"], {
      env: { SLACK_BOT_OAUTH_TOKEN: "token" },
      createClient,
      write: output.write,
    });

    expect(exitCode).toBe(2);
    expect(createClient).not.toHaveBeenCalled();
    expect(output.lines).toEqual([
      `${JSON.stringify({
        ok: false,
        operation: "interactivity",
        code: "live_human_capability_required",
        stage: "parse",
      })}\n`,
    ]);
  });
});

describe("slack-live-probe execution", () => {
  it("deletes a retained mrkdwn reply before its anchor without posting a new corpus", async () => {
    const chatDelete = vi.fn<SlackClient["chatDelete"]>().mockResolvedValue();
    const authTest = vi.fn<SlackClient["authTest"]>();
    const chatPostMessage = vi.fn<SlackClient["chatPostMessage"]>();
    const output = outputCollector();

    const exitCode = await runSlackLiveProbe(
      [
        "--operation",
        "mrkdwn",
        "--allow-write",
        "--channel",
        "C123",
        "--cleanup",
        "--message-ts",
        "123.456",
        "--root-ts",
        "123.123",
      ],
      {
        env: { SLACK_BOT_OAUTH_TOKEN: "token" },
        createClient: () => clientWith({ authTest, chatPostMessage, chatDelete }),
        write: output.write,
      },
    );

    expect(exitCode).toBe(0);
    expect(chatDelete.mock.calls.map(([args]) => args)).toEqual([
      { channel: "C123", ts: "123.456" },
      { channel: "C123", ts: "123.123" },
    ]);
    expect(authTest).not.toHaveBeenCalled();
    expect(chatPostMessage).not.toHaveBeenCalled();
    expect(JSON.parse(output.lines[0] ?? "null")).toEqual({
      ok: true,
      operation: "mrkdwn",
      checks: [{ name: "retained_mrkdwn_messages_deleted", passed: true }],
      cleanup: { attempted: true, succeeded: true },
      residue: false,
    });
  });

  it("publishes the production Home view, proves the hash trio, and cleans up", async () => {
    const viewsPublish = vi
      .fn<SlackClient["viewsPublish"]>()
      .mockResolvedValueOnce({ hash: "hash-1", privateMetadata: "unc-home-live-probe:v1" })
      .mockResolvedValueOnce({ hash: "hash-2", privateMetadata: "unc-home-live-probe:v1" })
      .mockRejectedValueOnce(new SlackApiError("views.publish", "hash_conflict"))
      .mockResolvedValueOnce({ hash: "hash-3", privateMetadata: "unc-home-live-probe:v1" })
      .mockResolvedValueOnce({ hash: "hash-4", privateMetadata: "unc-home-live-probe:cleaned" });
    const output = outputCollector();

    const exitCode = await runSlackLiveProbe(
      ["--operation", "home", "--allow-write", "--user", "U123", "--cleanup"],
      {
        env: { SLACK_BOT_OAUTH_TOKEN: "token" },
        createClient: () => clientWith({ viewsPublish }),
        write: output.write,
      },
    );

    expect(exitCode).toBe(0);
    expect(viewsPublish).toHaveBeenCalledTimes(5);
    expect(viewsPublish.mock.calls[1]?.[0].hash).toBe("hash-1");
    expect(viewsPublish.mock.calls[2]?.[0].hash).toBe("hash-1");
    expect(viewsPublish.mock.calls[3]?.[0].hash).toBeUndefined();
    expect(JSON.stringify(viewsPublish.mock.calls[0]?.[0].view)).toContain(
      "DM title with &lt;angle&gt; &amp; ampersand",
    );
    expect(JSON.stringify(viewsPublish.mock.calls[0]?.[0].view)).toContain(
      "More open conversations",
    );
    expect(JSON.stringify(viewsPublish.mock.calls[0]?.[0].view)).toContain(
      "Breakout without a permalink",
    );
    expect(JSON.parse(output.lines[0] ?? "null")).toMatchObject({
      ok: true,
      operation: "home",
      cleanup: { attempted: true, succeeded: true },
      residue: false,
      home: { hash: "hash-3", privateMetadata: "unc-home-live-probe:v1" },
    });
    expect(output.lines).toHaveLength(1);
  });

  it("keeps the production Home view and reports its exact cleanup command", async () => {
    const viewsPublish = vi
      .fn<SlackClient["viewsPublish"]>()
      .mockResolvedValueOnce({ hash: "hash-1", privateMetadata: "unc-home-live-probe:v1" })
      .mockResolvedValueOnce({ hash: "hash-2", privateMetadata: "unc-home-live-probe:v1" })
      .mockRejectedValueOnce(new SlackApiError("views.publish", "hash_conflict"))
      .mockResolvedValueOnce({ hash: "hash-3", privateMetadata: "unc-home-live-probe:v1" });
    const output = outputCollector();

    const exitCode = await runSlackLiveProbe(
      ["--operation", "home", "--allow-write", "--user", "U123", "--keep"],
      {
        env: { SLACK_BOT_OAUTH_TOKEN: "token" },
        createClient: () => clientWith({ viewsPublish }),
        write: output.write,
      },
    );

    expect(exitCode).toBe(0);
    expect(viewsPublish).toHaveBeenCalledTimes(4);
    expect(JSON.parse(output.lines[0] ?? "null")).toEqual({
      ok: true,
      operation: "home",
      checks: [
        { name: "production_home_view_published", passed: true },
        { name: "current_hash_succeeded", passed: true },
        { name: "stale_hash_conflicted", passed: true },
        { name: "hashless_publish_succeeded", passed: true },
        { name: "private_metadata_echoed", passed: true },
        { name: "production_home_view_retained", passed: true },
      ],
      cleanup: { attempted: false, succeeded: false },
      residue: true,
      cleanupCommand: "pnpm probe:slack --operation home --allow-write --user U123 --cleanup",
      home: { hash: "hash-3", privateMetadata: "unc-home-live-probe:v1" },
    });
    expect(output.lines).toHaveLength(1);
  });

  it("reports possible residue when root creation has an ambiguous outcome", async () => {
    const output = outputCollector();
    const exitCode = await runSlackLiveProbe(
      [
        "--operation",
        "thread-build",
        "--allow-write",
        "--channel-name",
        "tmp",
        "--page-limit",
        "15",
        "--expected-reply-count",
        "34",
      ],
      {
        env: { SLACK_BOT_OAUTH_TOKEN: "token" },
        createClient: () =>
          clientWith({
            conversationsList: vi.fn().mockResolvedValue({
              channels: [{ id: "C_SECRET", name: "tmp", isMember: true }],
              nextCursor: null,
            }),
            chatPostMessage: vi
              .fn()
              .mockRejectedValue(new SlackApiError("chat.postMessage", "timeout")),
          }),
        write: output.write,
      },
    );
    expect(exitCode).toBe(1);
    expect(JSON.parse(output.lines[0] ?? "null")).toEqual({
      ok: false,
      operation: "thread-build",
      code: "probe_failed",
      stage: "execute",
      cleanup: { attempted: false, succeeded: false },
      residue: true,
    });
    expect(output.lines.join("")).not.toContain("C_SECRET");
  });

  it("builds only in a pre-invited channel, redacts paging data, and deletes every probe message", async () => {
    const deleted: string[] = [];
    let next = 0;
    const client = clientWith({
      conversationsList: vi.fn().mockResolvedValue({
        channels: [{ id: "C_SECRET", name: "tmp", isMember: true }],
        nextCursor: null,
      }),
      chatPostMessage: vi
        .fn()
        .mockImplementation(() => Promise.resolve({ ts: `10.${String(next++).padStart(6, "0")}` })),
      conversationsReplies: vi.fn().mockResolvedValue({ messages: [], nextCursor: null }),
      chatDelete: vi.fn<SlackClient["chatDelete"]>().mockImplementation(({ ts }) => {
        deleted.push(ts);
        return Promise.resolve();
      }),
    });
    const output = outputCollector();
    const exitCode = await runSlackLiveProbe(
      [
        "--operation",
        "thread-build",
        "--allow-write",
        "--channel-name",
        "tmp",
        "--page-limit",
        "15",
        "--expected-reply-count",
        "34",
      ],
      { env: { SLACK_BOT_OAUTH_TOKEN: "token" }, createClient: () => client, write: output.write },
    );
    expect(exitCode).toBe(1);
    expect(deleted).toHaveLength(35);
    expect(output.lines.join("")).not.toMatch(/C_SECRET|10\.|probe 0|cursor/i);
  });

  it("runs auth through the shipped client with injected fetch and emits one allowlisted line", async () => {
    const fetchImpl = vi.fn((_input: string | URL | Request, _init?: RequestInit) =>
      Promise.resolve(
        new Response(JSON.stringify({ ok: true, user_id: "U_SECRET", bot_id: "B_SECRET" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    );
    const output = outputCollector();

    const exitCode = await runSlackLiveProbe(["--operation", "auth"], {
      env: { SLACK_BOT_OAUTH_TOKEN: "xoxb-CANARY_TOKEN" },
      fetchImpl,
      write: output.write,
    });

    expect(exitCode).toBe(0);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls[0]?.[0]).toBe("https://slack.com/api/auth.test");
    expect(output.lines).toEqual([
      `${JSON.stringify({
        ok: true,
        operation: "auth",
        checks: [{ name: "auth_test", passed: true }],
        cleanup: { attempted: false, succeeded: false },
        residue: false,
      })}\n`,
    ]);
    expect(output.lines.join("")).not.toMatch(/CANARY|U_SECRET|B_SECRET|xoxb/i);
  });

  it("redacts tokens, arguments, Slack bodies, URLs, and stack-bearing errors", async () => {
    const canaries = [
      "xoxb-CANARY_TOKEN",
      "CANARY_API_BODY",
      "CANARY_CHANNEL",
      "1700000000.123456",
    ] as const;
    const fetchImpl = vi.fn(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            ok: false,
            error: canaries[1],
            response_metadata: { messages: ["CANARY_RAW_ENVELOPE"] },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      ),
    );
    const output = outputCollector();

    const exitCode = await runSlackLiveProbe(
      [
        "--operation",
        "thread",
        "--channel",
        canaries[2],
        "--root-ts",
        canaries[3],
        "--page-limit",
        "2",
        "--expected-reply-count",
        "5",
      ],
      {
        env: { SLACK_BOT_OAUTH_TOKEN: canaries[0] },
        fetchImpl,
        write: output.write,
      },
    );

    expect(exitCode).toBe(1);
    expect(output.lines).toEqual([
      `${JSON.stringify({ ok: false, operation: "thread", code: "probe_failed", stage: "execute" })}\n`,
    ]);
    for (const canary of [...canaries, "CANARY_RAW_ENVELOPE"]) {
      expect(output.lines.join("")).not.toContain(canary);
    }
  });

  it("sanitizes client-construction failures", async () => {
    const output = outputCollector();
    const exitCode = await runSlackLiveProbe(["--operation", "auth"], {
      env: { SLACK_BOT_OAUTH_TOKEN: "xoxb-CONSTRUCTOR_CANARY" },
      createClient: () => {
        throw new Error("STACK_CANARY");
      },
      write: output.write,
    });

    expect(exitCode).toBe(1);
    expect(output.lines).toEqual([
      `${JSON.stringify({ ok: false, operation: "auth", code: "probe_failed", stage: "execute" })}\n`,
    ]);
    expect(output.lines.join("")).not.toMatch(/CONSTRUCTOR|STACK|xoxb/);
  });

  it("qualifies both reply-window directions and emits only allowlisted booleans/counts", async () => {
    const root = { ts: "10.000000", text: "ROOT_CANARY" };
    const reply = (ordinal: number) => ({
      ts: `10.${String(ordinal).padStart(6, "0")}`,
      text: `REPLY_CANARY_${String(ordinal)}`,
    });
    const defaultPages = [
      { messages: [root, reply(4), reply(5)], nextCursor: "DEFAULT_CURSOR_1" },
      { messages: [root, reply(2), reply(3)], nextCursor: "DEFAULT_CURSOR_2" },
      { messages: [root, reply(1)], nextCursor: null },
    ];
    const oldestPages = [
      { messages: [root, reply(1), reply(2)], nextCursor: "OLDEST_CURSOR_1" },
      { messages: [root, reply(3), reply(4)], nextCursor: "OLDEST_CURSOR_2" },
      { messages: [root, reply(5)], nextCursor: null },
    ];
    const replies = vi.fn<SlackClient["conversationsReplies"]>((args) => {
      const pages = args.oldest === undefined ? defaultPages : oldestPages;
      const index = args.cursor ? Number(args.cursor.at(-1)) : 0;
      return Promise.resolve(pages[index] ?? { messages: [], nextCursor: null });
    });
    const client = clientWith({
      conversationsReplies: replies,
      chatGetPermalink: vi.fn().mockResolvedValue({ permalink: "https://example.invalid/secret" }),
    });
    const output = outputCollector();

    const exitCode = await runSlackLiveProbe(
      [
        "--operation",
        "thread",
        "--channel",
        "C123",
        "--root-ts",
        "10.000000",
        "--page-limit",
        "2",
        "--expected-reply-count",
        "5",
      ],
      {
        env: { SLACK_BOT_OAUTH_TOKEN: "token" },
        createClient: () => client,
        write: output.write,
      },
    );

    expect(exitCode).toBe(0);
    expect(replies).toHaveBeenCalledTimes(6);
    expect(replies.mock.calls[0]?.[0]).toMatchObject({ limit: 2 });
    expect(replies.mock.calls[3]?.[0]).toMatchObject({ limit: 2, oldest: "10.000000" });
    expect(JSON.parse(output.lines[0] ?? "null")).toEqual({
      ok: true,
      operation: "thread",
      checks: [
        { name: "qualifying_thread_exceeds_limit", passed: true },
        { name: "default_returns_newest_window", passed: true },
        { name: "default_cursors_walk_backward", passed: true },
        { name: "oldest_bound_returns_oldest_window", passed: true },
        { name: "oldest_cursors_walk_forward", passed: true },
        { name: "walks_cover_same_replies", passed: true },
        { name: "root_repeats_unaccounted", passed: true },
        { name: "permalink_read", passed: true },
      ],
      counts: {
        configuredPageLimit: 2,
        expectedReplyCount: 5,
        observedReplyCount: 5,
        defaultPageCount: 3,
        oldestPageCount: 3,
        rootRepetitions: 6,
      },
      cleanup: { attempted: false, succeeded: false },
      residue: false,
    });
    expect(output.lines.join("")).not.toMatch(
      /C123|10\.000000|CANARY|CURSOR|example\.invalid|REPLY_/,
    );
  });

  it("fails closed and redacts the thread when the default cursor walks forward", async () => {
    const root = { ts: "20.000000", text: "ROOT_ORDER_CANARY" };
    const pages = [
      { messages: [root, { ts: "20.000001" }, { ts: "20.000002" }], nextCursor: "CURSOR_1" },
      { messages: [root, { ts: "20.000003" }, { ts: "20.000004" }], nextCursor: "CURSOR_2" },
      { messages: [root, { ts: "20.000005" }], nextCursor: null },
    ];
    const replies = vi.fn<SlackClient["conversationsReplies"]>((args) => {
      const index = args.cursor ? Number(args.cursor.at(-1)) : 0;
      return Promise.resolve(pages[index] ?? { messages: [], nextCursor: null });
    });
    const output = outputCollector();

    const exitCode = await runSlackLiveProbe(
      [
        "--operation",
        "thread",
        "--channel",
        "CHANNEL_ORDER_CANARY",
        "--root-ts",
        "20.000000",
        "--page-limit",
        "2",
        "--expected-reply-count",
        "5",
      ],
      {
        env: { SLACK_BOT_OAUTH_TOKEN: "token" },
        createClient: () =>
          clientWith({
            conversationsReplies: replies,
            chatGetPermalink: vi.fn().mockResolvedValue({ permalink: "https://secret.invalid" }),
          }),
        write: output.write,
      },
    );

    expect(exitCode).toBe(1);
    expect(output.lines).toEqual([
      `${JSON.stringify({ ok: false, operation: "thread", code: "probe_failed", stage: "execute" })}\n`,
    ]);
    expect(output.lines.join("")).not.toMatch(/CANARY|20\.000000|CURSOR|secret\.invalid/);
  });

  it("clears DM status after a mid-probe error while acknowledging message residue", async () => {
    const status = vi.fn<SlackClient["assistantThreadsSetStatus"]>().mockResolvedValue();
    const post = vi
      .fn<SlackClient["chatPostMessage"]>()
      .mockResolvedValueOnce({ ts: "100.200" })
      .mockRejectedValueOnce(new Error("CANARY_POST_ERROR"));
    const client = clientWith({
      conversationsOpen: vi.fn().mockResolvedValue({ channelId: "D_SECRET" }),
      chatPostMessage: post,
      assistantThreadsSetStatus: status,
    });
    const output = outputCollector();

    const exitCode = await runSlackLiveProbe(
      ["--operation", "dm", "--allow-write", "--user", "U_SECRET", "--ack-residue"],
      {
        env: { SLACK_BOT_OAUTH_TOKEN: "token" },
        createClient: () => client,
        write: output.write,
      },
    );

    expect(exitCode).toBe(1);
    expect(status).toHaveBeenCalledTimes(2);
    expect(status.mock.calls[1]?.[0]).toMatchObject({ status: "" });
    expect(output.lines.join("")).not.toMatch(/SECRET|CANARY|100\.200/);
  });

  it("deletes a created canvas in finally when editing fails", async () => {
    const deleteCanvas = vi.fn<SlackClient["canvasesDelete"]>().mockResolvedValue();
    const client = clientWith({
      canvasesCreate: vi.fn().mockResolvedValue({ canvasId: "F_CANARY" }),
      canvasesSectionsLookup: vi.fn().mockResolvedValue({ sections: [{ id: "SECTION_CANARY" }] }),
      canvasesEdit: vi.fn().mockRejectedValue(new Error("CANARY_EDIT_ERROR")),
      canvasesDelete: deleteCanvas,
    });
    const output = outputCollector();

    const exitCode = await runSlackLiveProbe(
      ["--operation", "canvas", "--allow-write", "--channel", "C_CANARY"],
      {
        env: { SLACK_BOT_OAUTH_TOKEN: "token" },
        createClient: () => client,
        write: output.write,
      },
    );

    expect(exitCode).toBe(1);
    expect(deleteCanvas).toHaveBeenCalledWith({ canvas_id: "F_CANARY" });
    expect(output.lines).toEqual([
      `${JSON.stringify({ ok: false, operation: "canvas", code: "probe_failed", stage: "execute" })}\n`,
    ]);
    expect(output.lines.join("")).not.toMatch(/CANARY/);
  });

  it("uses a fresh human trigger with the shipped modal builder and never emits the capability", async () => {
    const viewsOpen = vi.fn<SlackClient["viewsOpen"]>().mockResolvedValue();
    const output = outputCollector();

    const exitCode = await runSlackLiveProbe(
      ["--operation", "interactivity", "--allow-write", "--trigger-id", "TRIGGER_CANARY"],
      {
        env: { SLACK_BOT_OAUTH_TOKEN: "token" },
        createClient: () => clientWith({ viewsOpen }),
        write: output.write,
      },
    );

    expect(exitCode).toBe(0);
    expect(viewsOpen).toHaveBeenCalledTimes(1);
    expect(viewsOpen.mock.calls[0]?.[0].view).toMatchObject({ type: "modal" });
    expect(output.lines.join("")).not.toMatch(/TRIGGER_CANARY|modal delivery|live-probe/);
    expect(JSON.parse(output.lines[0] ?? "null")).toMatchObject({
      ok: true,
      operation: "interactivity",
      checks: [
        { name: "live_human_capability_supplied", passed: true },
        { name: "interactive_modal_opened", passed: true },
      ],
    });
  });
});

describe("slack-live-probe --env-file", () => {
  it("takes only the bot token from the file and never prints it", async () => {
    const { lines, write } = outputCollector();
    const tokens: string[] = [];
    const code = await runSlackLiveProbe(
      ["--env-file", "/secrets/slack.env", "--operation", "auth"],
      {
        env: {},
        readFile: (path) => {
          expect(path).toBe("/secrets/slack.env");
          return Promise.resolve(
            '# comment\nSLACK_SIGNING_SECRET=sig\nexport SLACK_BOT_OAUTH_TOKEN="xoxb-file-token"\n',
          );
        },
        createClient: (token) => {
          tokens.push(token);
          return clientWith({
            authTest: () => Promise.resolve({ user_id: "U1", team_id: "T1" }),
          });
        },
        write,
      },
    );
    expect(code).toBe(0);
    expect(tokens).toEqual(["xoxb-file-token"]);
    expect(lines.join("")).not.toContain("xoxb-file-token");
    expect(lines.join("")).not.toContain("sig");
  });

  it("reports missing credentials for an unreadable file or a file without the token", async () => {
    for (const readFile of [
      () => Promise.reject(new Error("ENOENT")),
      () => Promise.resolve("SLACK_SIGNING_SECRET=sig\n"),
    ]) {
      const { lines, write } = outputCollector();
      const code = await runSlackLiveProbe(["--operation", "auth", "--env-file", "/x"], {
        env: { SLACK_BOT_OAUTH_TOKEN: "from-env" },
        readFile,
        write,
      });
      expect(code).toBe(2);
      expect(JSON.parse(lines[0] ?? "{}")).toMatchObject({ code: "missing_credentials" });
    }
  });

  it("parses dotenv lines and rejects a repeated or empty flag", () => {
    expect(readSlackBotTokenFromEnvText("SLACK_BOT_OAUTH_TOKEN='a b'")).toBe("a b");
    expect(readSlackBotTokenFromEnvText("SLACK_BOT_OAUTH_TOKEN=")).toBeNull();
    expect(readSlackBotTokenFromEnvText("#SLACK_BOT_OAUTH_TOKEN=x")).toBeNull();
    expect(() => splitSlackLiveProbeEnvFile(["--env-file", "a", "--env-file", "b"])).toThrow();
    expect(() => splitSlackLiveProbeEnvFile(["--env-file", "--operation"])).toThrow();
    expect(splitSlackLiveProbeEnvFile(["--operation", "auth", "--env-file", "p"])).toEqual({
      envFile: "p",
      rest: ["--operation", "auth"],
    });
  });
});

describe("slack-live-probe work-object", () => {
  it.each([
    ["no write flag", ["--operation", "work-object", "--channel", "C1"]],
    ["no channel", ["--operation", "work-object", "--allow-write"]],
    [
      "unknown phase",
      ["--operation", "work-object", "--allow-write", "--channel", "C1", "--phase", "x"],
    ],
    [
      "update without ts",
      ["--operation", "work-object", "--allow-write", "--channel", "C1", "--phase", "update"],
    ],
    [
      "matrix with ts",
      ["--operation", "work-object", "--allow-write", "--channel", "C1", "--message-ts", "1.2"],
    ],
    [
      "http origin",
      [
        "--operation",
        "work-object",
        "--allow-write",
        "--channel",
        "C1",
        "--entity-origin",
        "http://unc.sh",
      ],
    ],
  ])("rejects %s", (_name, argv) => {
    expect(() => parseSlackLiveProbeArgs(argv)).toThrow();
  });

  it("defaults to the matrix on unc.sh", () => {
    expect(
      parseSlackLiveProbeArgs(["--operation", "work-object", "--allow-write", "--channel", "C1"]),
    ).toEqual({
      operation: "work-object",
      phase: "matrix",
      channel: "C1",
      entityOrigin: "https://unc.sh",
    });
  });

  it("runs every variant, reads back each step, and deletes everything", async () => {
    const client = createFakeSlackClient({ trackPostedMessages: true });
    const { lines, write } = outputCollector();
    const code = await runSlackLiveProbe(
      ["--operation", "work-object", "--allow-write", "--channel", "C1"],
      { env: { SLACK_BOT_OAUTH_TOKEN: "t" }, createClient: () => client, write },
    );
    expect(code).toBe(0);
    const output = JSON.parse(lines[0] ?? "{}") as {
      checks: { name: string; passed: boolean }[];
      residue: boolean;
      workObject: {
        marker: string;
        variants: {
          variant: string;
          deleted: boolean;
          post?: { readBack: { entityType: string | null; primaryActionIds: string[] } };
          update?: { readBack: { title: string | null; status: string | null } };
          textOnlyUpdate?: { readBack: { entityType: string | null } };
        }[];
      };
    };
    expect(output.checks.every((check) => check.passed)).toBe(true);
    expect(output.residue).toBe(false);
    expect(output.workObject.marker).toMatch(/^unc-wo-probe-/);
    expect(output.workObject.variants.map((variant) => variant.variant)).toEqual([
      "task_full",
      "task_minimal",
      "task_app_unfurl_url",
      "task_with_event_metadata",
      "item_full",
      "file_full",
    ]);
    const full = output.workObject.variants[0];
    expect(full?.post?.readBack).toMatchObject({
      entityType: "slack#/entities/task",
      primaryActionIds: ["wo_probe_accept", "wo_probe_accept_publish"],
    });
    expect(full?.update?.readBack).toMatchObject({
      title: "Probe task_full (updated)",
      status: "accepted",
    });
    expect(full?.textOnlyUpdate?.readBack.entityType).toBe("slack#/entities/task");
    expect(output.workObject.variants.every((variant) => variant.deleted)).toBe(true);
    expect(client.callsTo("chat.delete")).toHaveLength(6);
    const posted = client.callsTo("chat.postMessage")[0]?.args as { text: string };
    expect(posted.text).toContain(output.workObject.marker);
  });

  it("reports residue with the marker when a post fails ambiguously", async () => {
    const client = createFakeSlackClient({ postMessageError: "timeout" });
    const { lines, write } = outputCollector();
    await runSlackLiveProbe(
      [
        "--env-file",
        "/home/me/slack.env",
        "--operation",
        "work-object",
        "--allow-write",
        "--channel",
        "C1",
      ],
      {
        readFile: () => Promise.resolve("SLACK_BOT_OAUTH_TOKEN=t\n"),
        createClient: () => client,
        write,
      },
    );
    const output = JSON.parse(lines[0] ?? "{}") as {
      residue: boolean;
      workObject: { marker: string; cleanupProcedure?: string };
    };
    expect(output.residue).toBe(true);
    expect(output.workObject.cleanupProcedure).toContain(output.workObject.marker);
    expect(output.workObject.cleanupProcedure).toContain("--env-file /home/me/slack.env");
    expect(client.callsTo("chat.delete")).toHaveLength(0);
  });

  /** `conversations.history` served from the fake's posted messages. */
  function historyFrom(client: ReturnType<typeof createFakeSlackClient>) {
    return async (channel: string, ts: string) => {
      const { messages } = await client.conversationsReplies({ channel, ts, limit: 1 });
      const message = messages.find((candidate) => candidate.ts === ts);
      return message === undefined
        ? undefined
        : {
            ts,
            ...(message.text === undefined ? {} : { text: message.text }),
            ...(message.blocks === undefined ? {} : { blocks: message.blocks }),
            ...(message.metadata === undefined ? {} : { metadata: message.metadata }),
          };
    };
  }

  it("posts the production Result card, checks history, and prints how to remove it", async () => {
    const client = createFakeSlackClient({ trackPostedMessages: true });
    const { lines, write } = outputCollector();
    await runSlackLiveProbe(
      ["--operation", "work-object", "--allow-write", "--channel", "C1", "--phase", "post"],
      {
        env: { SLACK_BOT_OAUTH_TOKEN: "t" },
        createClient: () => client,
        readHistory: historyFrom(client),
        write,
      },
    );
    const output = JSON.parse(lines[0] ?? "{}") as {
      checks: { name: string; passed: boolean }[];
      residue: boolean;
      postedTs: string;
      cleanupCommand: string;
      workObject: { permalink?: string };
    };
    expect(output.checks.map((check) => check.name)).toEqual([
      "result_card_posted",
      "result_card_no_warning",
      "result_card_metadata_near_cap",
      "result_card_description_kept",
      "result_card_post_history_found",
      "result_card_post_history_text_matches",
      "result_card_post_history_blocks_from_text",
      "result_card_post_history_event_metadata",
    ]);
    expect(output.checks.every((check) => check.passed)).toBe(true);
    expect(client.callsTo("chat.postMessage")[0]?.args).toMatchObject({
      entities: [
        {
          entity_type: "slack#/entities/task",
          external_ref: { type: "result_card" },
          entity_payload: {
            fields: { status: { value: "Ready for review" } },
            actions: {
              primary_actions: [{ text: "Request changes" }, { text: "Publish" }],
              overflow_actions: [{ text: "Accept (library only)" }, { text: "Share result" }],
            },
          },
        },
      ],
      blocks: [],
      metadata: {
        event_type: "unc_outbox",
        event_payload: {
          marker: expect.stringMatching(/^unc-wo-probe-/) as string,
          generation: "1",
        },
      },
    });
    expect(output.residue).toBe(true);
    expect(output.cleanupCommand).toContain(`--phase delete --message-ts ${output.postedTs}`);
    expect(output.workObject.permalink).toContain("/archives/C1/");
    expect(client.callsTo("chat.delete")).toHaveLength(0);
  });

  it("posts the card as a reply under a plain root and keeps Slack's raw warnings", async () => {
    const client = createFakeSlackClient({
      trackPostedMessages: true,
      postWarnings: [[], ["raw Slack warning for a thread reply"], [], []],
    });
    const { lines, write } = outputCollector();
    await runSlackLiveProbe(
      ["--operation", "work-object", "--allow-write", "--channel", "C1", "--phase", "thread"],
      { env: { SLACK_BOT_OAUTH_TOKEN: "t" }, createClient: () => client, write },
    );
    const output = JSON.parse(lines[0] ?? "{}") as {
      checks: { name: string; passed: boolean }[];
      residue: boolean;
      postedTs: string;
      cleanupCommand: string;
      workObject: {
        variants: {
          variant: string;
          ts: string;
          post?: { warnings: string[]; readBack: { found: boolean } };
          update?: { warnings: string[]; readBack: { found: boolean } };
        }[];
      };
    };
    expect(output.checks).toEqual([
      { name: "thread_root_posted", passed: true },
      { name: "result_card_reply_no_warning", passed: false },
      { name: "result_card_reply_metadata_near_cap", passed: true },
      { name: "result_card_reply_description_kept", passed: true },
      { name: "result_card_reply_update_no_warning", passed: true },
      { name: "result_card_reply_update_metadata_near_cap", passed: true },
      { name: "result_card_reply_update_description_kept", passed: true },
      { name: "result_card_reply_no_actions_no_warning", passed: true },
      { name: "result_card_top_level_no_warning", passed: true },
      { name: "result_card_top_level_metadata_near_cap", passed: true },
      { name: "result_card_top_level_description_kept", passed: true },
    ]);
    const [root, reply, bare, topLevel] = output.workObject.variants;
    expect(output.workObject.variants.map((variant) => variant.variant)).toEqual([
      "thread_root",
      "result_card_reply",
      "result_card_reply_no_actions",
      "result_card_top_level",
    ]);
    expect(reply?.post?.warnings).toEqual(["raw Slack warning for a thread reply"]);
    expect(reply?.update).toMatchObject({ warnings: [], readBack: { found: true } });
    expect(client.callsTo("chat.update")[0]?.args).toMatchObject({
      ts: reply?.ts,
      entities: [{ entity_type: "slack#/entities/task" }],
    });
    expect(output.workObject.variants.every((variant) => variant.post?.readBack.found)).toBe(true);
    const posts = client.callsTo("chat.postMessage").map(
      (call) =>
        call.args as {
          text: string;
          thread_ts?: string;
          entities?: { entity_payload: { actions?: JsonValue } }[];
        },
    );
    // The root carries the raw title as its text; every card posts the render's empty text.
    expect(posts[0]?.entities).toBeUndefined();
    expect(posts[0]?.thread_ts).toBeUndefined();
    expect(posts[0]?.text).toMatch(/^#1 Work Object live probe unc-wo-probe-/);
    expect(posts[1]).toMatchObject({ thread_ts: root?.ts, text: "" });
    expect(posts[1]?.entities?.[0]?.entity_payload.actions).toBeDefined();
    expect(posts[2]).toMatchObject({ thread_ts: root?.ts, text: "" });
    expect(posts[2]?.entities?.[0]?.entity_payload.actions).toBeUndefined();
    expect(posts[3]?.thread_ts).toBeUndefined();
    expect(posts[3]).toMatchObject({ text: "" });
    expect(posts[3]?.entities).toHaveLength(1);
    expect(output.residue).toBe(true);
    expect(output.postedTs).toBe(root?.ts);
    expect(output.cleanupCommand.split(" && ")).toEqual(
      [topLevel, bare, reply, root].map(
        (variant) =>
          `pnpm probe:slack --operation work-object --allow-write --channel C1 --phase delete --message-ts ${variant?.ts}`,
      ),
    );
    expect(client.callsTo("chat.delete")).toHaveLength(0);
  });

  function urlOf(input: string | URL | Request): string {
    return typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  }

  it("reports a deleted message gone when Slack answers the read-back with thread_not_found", async () => {
    const fetchImpl = vi.fn((input: string | URL | Request, _init?: RequestInit) => {
      const body = urlOf(input).endsWith("/chat.delete")
        ? { ok: true }
        : { ok: false, error: "thread_not_found" };
      return Promise.resolve(
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    });
    const { lines, write } = outputCollector();
    await runSlackLiveProbe(
      [
        "--operation",
        "work-object",
        "--allow-write",
        "--channel",
        "C1",
        "--phase",
        "delete",
        "--message-ts",
        "1.2",
      ],
      { env: { SLACK_BOT_OAUTH_TOKEN: "t" }, fetchImpl, write },
    );
    const output = JSON.parse(lines[0] ?? "{}") as {
      checks: { name: string; passed: boolean }[];
      residue: boolean;
    };
    expect(output.checks).toEqual([{ name: "probe_message_deleted", passed: true }]);
    expect(output.residue).toBe(false);
    expect(fetchImpl.mock.calls.map(([input]) => urlOf(input))).toEqual([
      "https://slack.com/api/chat.delete",
      "https://slack.com/api/conversations.replies",
    ]);
  });

  it("updates with the posted marker when Slack reads back no entities", async () => {
    const client = createFakeSlackClient({ trackPostedMessages: true });
    // Live `conversations.replies` returns no `entities`, and the card's text is
    // empty; the event metadata sent beside the card carries the marker.
    const { ts } = await client.chatPostMessage({
      channel: "C1",
      text: "",
      metadata: { event_type: "unc_outbox", event_payload: { marker: "unc-wo-probe-01abc" } },
    });
    const { lines, write } = outputCollector();
    await runSlackLiveProbe(
      [
        "--operation",
        "work-object",
        "--allow-write",
        "--channel",
        "C1",
        "--phase",
        "update",
        "--message-ts",
        ts,
      ],
      {
        env: { SLACK_BOT_OAUTH_TOKEN: "t" },
        createClient: () => client,
        readHistory: historyFrom(client),
        write,
      },
    );
    const output = JSON.parse(lines[0] ?? "{}") as { checks: { name: string; passed: boolean }[] };
    expect(output.checks.every((check) => check.passed)).toBe(true);
    expect(output.checks.map((check) => check.name)).toEqual(
      expect.arrayContaining([
        "result_card_update_history_blocks_from_text",
        "result_card_update_history_event_metadata",
      ]),
    );
    expect(client.callsTo("chat.update")[0]?.args).toMatchObject({
      entities: [
        {
          external_ref: { id: "unc-wo-probe-01abc", type: "result_card" },
          entity_payload: { fields: { status: { value: "Accepted" } } },
        },
      ],
      metadata: { event_type: "unc_outbox", event_payload: { marker: "unc-wo-probe-01abc" } },
    });
    expect(JSON.stringify(client.callsTo("chat.update")[0]?.args)).toContain("Published to Canvas");
  });
});
