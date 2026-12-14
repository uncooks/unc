/** Core mailbox admission and channel lifecycle projections. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createSlackClient } from "@/server/integrations/slack/client";
import { clearSlackSelfIdentityCache } from "@/server/integrations/slack/echo";

// The spawn seam: what the scheduler does with a queued task is somebody else's
// tested behaviour, and no runtime is connected in these tests anyway.

vi.mock("@/server/runtime/connection", async (importOriginal) => {
  const { acceptCommandWithAck, checkedCommandWithAckMock } =
    await import("../helpers/runtime-command-mocks");
  return {
    ...(await importOriginal<typeof import("@/server/runtime/connection")>()),
    isRuntimeConnected: vi.fn(() => false),
    sendCommandWithAck: checkedCommandWithAckMock(acceptCommandWithAck),
    DEFAULT_COMMAND_TIMEOUT_MS: 5000,
  };
});
const CHANNEL = "C_ROOM";
const ROOT_TS = "1700000000.000100";

beforeEach(() => {
  process.env.VITEST = "true";
  clearSlackSelfIdentityCache();
});

describe("the client whitelist in client.ts, not a router behaviour", () => {
  /**
   * `already_reacted` and `no_reaction` are ERRORS in Slack's API and SUCCESSES
   * for us: a repeat means the end state we wanted already holds. The whitelist
   * lives in `client.ts`'s `reactionsAdd`/`reactionsRemove` so every caller
   * inherits it — this test pins it THERE, against a fake `fetch`.
   *
   * Worth saying plainly, because the next reader will look for the production
   * path and mostly not find one: with the ack now on these branches, an inbound
   * Slack event RETRY is short-circuited by the durable marker check in
   * `router.ts` (gate 5b) and returns `"duplicate"` long before `reactions.add`
   * runs. The only remaining way to reach `already_reacted` is a genuine
   * cross-instance race — two processes acking the same message at once.
   */
  it("reactions.add resolves on `already_reacted`, and reactions.remove on `no_reaction`", async () => {
    const fetchImpl = vi.fn((input: string | URL | Request, _init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const error = url.includes("reactions.add") ? "already_reacted" : "no_reaction";
      return Promise.resolve(
        new Response(JSON.stringify({ ok: false, error }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    });
    const client = createSlackClient({
      token: "secret",
      fetchImpl,
      sleep: () => Promise.resolve(),
    });
    await expect(
      client.reactionsAdd({ channel: CHANNEL, timestamp: ROOT_TS, name: "eyes" }),
    ).resolves.toBeUndefined();
    await expect(
      client.reactionsRemove({ channel: CHANNEL, timestamp: ROOT_TS, name: "eyes" }),
    ).resolves.toBeUndefined();
  });

  it("still surfaces a REAL reactions.add failure", async () => {
    const fetchImpl = vi.fn(() =>
      Promise.resolve(
        new Response(JSON.stringify({ ok: false, error: "channel_not_found" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    );
    const client = createSlackClient({
      token: "secret",
      fetchImpl,
      sleep: () => Promise.resolve(),
    });
    await expect(
      client.reactionsAdd({ channel: CHANNEL, timestamp: ROOT_TS, name: "eyes" }),
    ).rejects.toMatchObject({ code: "channel_not_found" });
  });
});
