import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import type { JsonValue } from "@/lib/json-value";
import { taskChannels } from "@/server/db/schema";
import type { SlackMessage } from "@/server/integrations/slack/client";
import { setSlackRoutingClientFactory } from "@/server/integrations/slack/routing-provider";
import { registerChannelTools } from "@/server/mcp/channel-tools";
import { okJson, type RunTool, type ToolRegistrar } from "@/server/mcp/register-tools";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { createFakeSlackClient } from "../helpers/fake-slack";
import { buildMcpSession, scaffoldTask } from "../helpers/fixtures";
import { acceptRuntimeCommand } from "../helpers/runtime-command-mocks";
import { seedSlackIntegration } from "../helpers/slack";

vi.mock("@/server/runtime/commands", async () => {
  const actual = await vi.importActual<typeof import("@/server/runtime/commands")>(
    "@/server/runtime/commands",
  );
  const { acceptRuntimeCommand, checkedRuntimeCommandMock } =
    await import("../helpers/runtime-command-mocks");
  return { ...actual, sendRuntimeCommand: checkedRuntimeCommandMock(acceptRuntimeCommand) };
});

interface ToolResponse {
  content?: { type: string; text: string }[];
}
type ReadChannel = (input: { channel: string }) => Promise<ToolResponse>;

beforeEach(() => {
  vi.mocked(sendRuntimeCommand).mockReset();
  vi.mocked(sendRuntimeCommand).mockImplementation(acceptRuntimeCommand);
});
afterEach(() => {
  setSlackRoutingClientFactory();
});

async function fixture(replies?: SlackMessage[] | SlackMessage[][]) {
  const { db, pglite } = await createTestDatabase();
  const s = await scaffoldTask(db, { withWorker: false, taskNumber: 9220 });
  const { integration, binding } = await seedSlackIntegration(db, s);
  const [channel] = await db
    .insert(taskChannels)
    .values({
      taskId: s.taskId,
      provider: "slack",
      kind: "thread",
      logicalKey: "read-channel",
      coordinates: {
        installationId: integration.id,
        channel: "C_THREAD",
        thread_ts: "1700000000.000100",
      },
      accessRevision: integration.accessRevision,
      bindingRevision: binding.bindingRevision,
    })
    .returning();
  if (!channel) throw new Error("channel fixture missing");
  const client = createFakeSlackClient({
    replies: {
      "C_THREAD:1700000000.000100": replies ?? [
        { user: "U1", ts: "1700000000.000100", text: "Thread parent" },
        { user: "U2", ts: "1700000001.000100", text: "A reply" },
      ],
    },
  });
  setSlackRoutingClientFactory(() => client);
  let call: ReadChannel | undefined;
  const names: string[] = [];
  const registrar: ToolRegistrar = {
    registerTool(name, _config, callback) {
      names.push(name);
      if (name === "read_channel") call = callback as never;
    },
  };
  const runTool: RunTool = async (_name, _input, fn) => okJson((await fn()) as JsonValue);
  registerChannelTools(registrar, db, buildMcpSession(s, "coordinator"), runTool, () =>
    Promise.reject(new Error("read must not invoke a mutation runner")),
  );
  if (!call) throw new Error("read_channel handler missing");
  return { db, pglite, s, channel, client, call, names };
}

interface ChannelTranscript {
  channelId: string;
  truncated: boolean;
  untrusted_notice?: string;
  messages: { providerUserId: string; text: string; trust: string }[];
}
function payload(response: ToolResponse): ChannelTranscript {
  return JSON.parse(response.content?.[0]?.text ?? "{}") as ChannelTranscript;
}

describe("read_channel inline transcript", () => {
  it("returns bounded untrusted inline JSON without runtime file materialization or legacy registration", async () => {
    const f = await fixture();
    try {
      const result = await f.call({ channel: f.channel.id });
      expect(payload(result)).toMatchObject({
        channelId: f.channel.id,
        truncated: false,
        messages: [
          {
            providerUserId: "U1",
            trust: "third_party",
          },
          { providerUserId: "U2", trust: "third_party" },
        ],
      });
      expect(payload(result).messages[0]?.text).toContain("Thread parent");
      expect(payload(result).messages[1]?.text).toContain("A reply");
      // The read carries the notice once; each message keeps only its markers.
      expect(payload(result).untrusted_notice).toContain("UNTRUSTED");
      expect(
        payload(result).messages.every(
          (message) =>
            message.text.startsWith("<<<channel-message\n") && !message.text.includes("UNTRUSTED"),
        ),
      ).toBe(true);
      expect(result).not.toHaveProperty("files");
      expect(result.content?.[0]?.text).not.toContain("/repos/agents/");
      expect(f.names).not.toContain("read_thread");
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("does not depend on runtime command ACKs", async () => {
    const f = await fixture();
    try {
      vi.mocked(sendRuntimeCommand).mockRejectedValue(new Error("runtime unavailable"));
      expect(payload(await f.call({ channel: f.channel.id })).messages).toHaveLength(2);
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("bounds provider pages, message counts and text instead of creating oversized runtime files", async () => {
    const pages = Array.from({ length: 4 }, (_, page) =>
      Array.from({ length: 101 }, (_, i) => ({
        user: "U2",
        ts: `${page}.${i}`,
        text: "x".repeat(20_000),
      })),
    );
    const f = await fixture(pages);
    try {
      const result = payload(await f.call({ channel: f.channel.id }));
      expect(result.truncated).toBe(true);
      expect(result.messages).toHaveLength(300);
      expect(
        result.messages.every(
          (m) => m.text.includes("x".repeat(16_000)) && !m.text.includes("x".repeat(16_001)),
        ),
      ).toBe(true);
      expect(f.client.callsTo("conversations.replies")).toHaveLength(3);
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("refuses unknown, foreign-task and closed channels before reading provider content", async () => {
    const f = await fixture();
    try {
      await expect(f.call({ channel: crypto.randomUUID() })).rejects.toThrow("channel_not_found");
      const other = await scaffoldTask(f.db, { withWorker: false, taskNumber: 9221 });
      await f.db
        .update(taskChannels)
        .set({ taskId: other.taskId })
        .where(eq(taskChannels.id, f.channel.id));
      await expect(f.call({ channel: f.channel.id })).rejects.toThrow("channel_not_found");
      await f.db
        .update(taskChannels)
        .set({ taskId: f.s.taskId, status: "closed" })
        .where(eq(taskChannels.id, f.channel.id));
      await expect(f.call({ channel: f.channel.id })).rejects.toThrow("channel_closed");
      expect(f.client.callsTo("conversations.replies")).toHaveLength(0);
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });
});
