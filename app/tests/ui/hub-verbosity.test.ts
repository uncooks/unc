import { createUiHub } from "@/server/ui/hub";
import { BrowserPublications, type BrowserMessage } from "@/server/replica/browser";
import { ReplicaTransport } from "@/server/replica/transport";
import { replicaTestNetwork } from "../helpers/replica";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { WebSocket } from "ws";
import {
  registerUiTaskSubscriber,
  publishUiTaskEvent,
  publishUiTaskRaw,
  resetUiHubForTests,
  type EventRow,
} from "@/server/ui/hub";
import type { AppDb } from "@/server/db/client";
import { setUiFanoutAdmissionForTests } from "@/server/ui/membership-authority";
import { serializeTaskEntityChangeFrame } from "@/lib/task-entity-frame";

/** A serialized entity frame carrying an agent patch. */
const agentPatchedEntityFrame = serializeTaskEntityChangeFrame({
  type: "TaskEntityChanged",
  taskId: "task-1",
  projectId: "p-1",
  fromVersion: 3,
  toVersion: 4,
  entity: {},
  lazySlices: [],
  actions: [],
  agentPatch: {
    replace: false,
    agents: [],
    usage: [{ agentId: 1, main: null, subagent: null, context: null }],
  },
});

// The hub only touches `readyState` and `send`; stub just those and keep the
// cast to the real `ws.WebSocket` in one helper.
class MockWebSocket {
  readyState = 1;
  sentMessages: string[] = [];
  closes: number[] = [];
  close(code: number): void {
    this.closes.push(code);
    this.readyState = 2;
  }
  send(data: string): void {
    this.sentMessages.push(data);
  }
}

function asWs(m: MockWebSocket): WebSocket {
  // eslint-disable-next-line @typescript-eslint/no-restricted-types
  return m as unknown as WebSocket;
}

const TASK_ID = "task-1";
const identity = {
  membershipId: "member-1",
  accountId: "account-1",
  userId: "user-1",
  projectId: "project-1",
};
const testDb = {} as AppDb;

/** The subset of a payload these tests set. `type` is filled in from
 *  `eventType`, keeping the row's two copies of it equal — the invariant the
 *  verbosity predicate reads. */
type PayloadFields = Record<string, string | number | boolean | null | object>;

function row(id: string, eventType: string, payload: PayloadFields): EventRow {
  return {
    id,
    taskId: TASK_ID,
    agentId: null,
    conversationRefId: null,
    eventType,
    source: "system",
    payload: { type: eventType, ...payload },
    createdAt: new Date("2026-08-17T10:00:00.000Z"),
    // eslint-disable-next-line @typescript-eslint/no-restricted-types -- a hand-built row for a fan-out test; the columns the hub reads are all present
  } as unknown as EventRow;
}

function types(ws: MockWebSocket): string[] {
  return ws.sentMessages.map((m) => (JSON.parse(m) as { eventType: string }).eventType);
}

describe("publishUiTaskEvent verbosity fan-out", () => {
  beforeEach(() => {
    resetUiHubForTests();
    setUiFanoutAdmissionForTests(() => true);
  });
  afterEach(() => {
    setUiFanoutAdmissionForTests(undefined);
    resetUiHubForTests();
  });

  it("sends a subagent drawer trigger to both subscribers", async () => {
    const verbose = new MockWebSocket();
    const concise = new MockWebSocket();
    registerUiTaskSubscriber(TASK_ID, asWs(verbose), "verbose", identity);
    registerUiTaskSubscriber(TASK_ID, asWs(concise), "concise", identity);

    await publishUiTaskEvent(
      testDb,
      row("e1", "SubagentMessage", {
        agentId: "a1",
        subagentId: "s1",
        agentType: "general",
        description: "d",
      }),
    );

    expect(types(verbose)).toEqual(["SubagentMessage"]);
    expect(types(concise)).toEqual(["SubagentMessage"]);
  });

  it("sends recorded uncover activity in concise with its uncover field", async () => {
    const concise = new MockWebSocket();
    registerUiTaskSubscriber(TASK_ID, asWs(concise), "concise", identity);
    const payload = { tool: "uncover_create_post", args: "{}" };
    await publishUiTaskEvent(testDb, row("unrecorded", "McpToolCall", payload));
    const uncover = { op: "post", outcome: "published", private: true };
    await publishUiTaskEvent(testDb, row("recorded", "McpToolCall", { ...payload, uncover }));
    expect(types(concise)).toEqual(["McpToolCall"]);
    expect(JSON.parse(concise.sentMessages[0] ?? "{}")).toMatchObject({
      id: "recorded",
      payload: { ...payload, uncover },
    });
  });

  it("sends stdio exit warnings to concise and verbose live subscribers", async () => {
    const verbose = new MockWebSocket();
    const concise = new MockWebSocket();
    registerUiTaskSubscriber(TASK_ID, asWs(verbose), "verbose", identity);
    registerUiTaskSubscriber(TASK_ID, asWs(concise), "concise", identity);
    const event = {
      ...row("exit-1", "McpStdioExited", {
        type: "McpStdioExited",
        agentId: "7",
        executionGeneration: 0,
        spawnIncarnationId: "incarnation",
        alias: "fetch",
        integrationId: "integration",
        launchId: "00000000-0000-4000-8000-000000000007",
        command: "uvx",
        package: "mcp-server-fetch",
        exitCode: 1,
        signal: null,
        error: null,
        stderrTail: "diagnostic",
      }),
      source: "runtime" as const,
    };
    await publishUiTaskEvent(testDb, event);
    for (const socket of [verbose, concise]) {
      expect(types(socket)).toEqual(["McpStdioExited"]);
      expect(JSON.parse(socket.sentMessages[0] ?? "{}")).toMatchObject({
        source: "runtime",
        payload: event.payload,
      });
    }
  });

  it("sends a state carrier to both", async () => {
    const verbose = new MockWebSocket();
    const concise = new MockWebSocket();
    registerUiTaskSubscriber(TASK_ID, asWs(verbose), "verbose", identity);
    registerUiTaskSubscriber(TASK_ID, asWs(concise), "concise", identity);

    await publishUiTaskEvent(
      testDb,
      row("e1", "AgentStateChanged", { agentId: "a1", state: { newState: "working" } }),
    );

    expect(types(verbose)).toEqual(["AgentStateChanged"]);
    expect(types(concise)).toEqual(["AgentStateChanged"]);
  });

  it("decides an McpToolCall per tool, per subscriber", async () => {
    const verbose = new MockWebSocket();
    const concise = new MockWebSocket();
    registerUiTaskSubscriber(TASK_ID, asWs(verbose), "verbose", identity);
    registerUiTaskSubscriber(TASK_ID, asWs(concise), "concise", identity);

    await publishUiTaskEvent(testDb, row("e1", "McpToolCall", { tool: "get_memory", args: "{}" }));
    await publishUiTaskEvent(testDb, row("e2", "McpToolCall", { tool: "submit_plan", args: "{}" }));

    expect(verbose.sentMessages).toHaveLength(2);
    expect(concise.sentMessages).toHaveLength(1);
    expect(
      (JSON.parse(concise.sentMessages[0] ?? "{}") as { payload: { tool: string } }).payload.tool,
    ).toBe("submit_plan");
  });

  it("decides a SystemInput per kind", async () => {
    const concise = new MockWebSocket();
    registerUiTaskSubscriber(TASK_ID, asWs(concise), "concise", identity);

    await publishUiTaskEvent(
      testDb,
      row("e1", "SystemInput", { kind: "worker_exited", text: "x" }),
    );
    await publishUiTaskEvent(testDb, row("e2", "SystemInput", { kind: "assignment", text: "y" }));

    expect(concise.sentMessages).toHaveLength(1);
    expect(
      (JSON.parse(concise.sentMessages[0] ?? "{}") as { payload: { kind: string } }).payload.kind,
    ).toBe("assignment");
  });

  it("skips unknown SystemInput kinds for both live subscribers without dropping known neighbours", async () => {
    const verbose = new MockWebSocket();
    const concise = new MockWebSocket();
    registerUiTaskSubscriber(TASK_ID, asWs(verbose), "verbose", identity);
    registerUiTaskSubscriber(TASK_ID, asWs(concise), "concise", identity);
    await publishUiTaskEvent(
      testDb,
      row("unknown", "SystemInput", { kind: "unknown_retired_kind", text: "hidden" }),
    );
    await publishUiTaskEvent(
      testDb,
      row("known", "SystemInput", { kind: "assignment", text: "visible" }),
    );
    for (const socket of [verbose, concise]) {
      expect(socket.sentMessages.map((m) => (JSON.parse(m) as { id: string }).id)).toEqual([
        "known",
      ]);
    }
  });

  it("sends non-persisted frames to every subscriber regardless of mode", async () => {
    const verbose = new MockWebSocket();
    const concise = new MockWebSocket();
    registerUiTaskSubscriber(TASK_ID, asWs(verbose), "verbose", identity);
    registerUiTaskSubscriber(TASK_ID, asWs(concise), "concise", identity);

    await publishUiTaskRaw(testDb, TASK_ID, '{"type":"TaskViews"}');

    expect(verbose.sentMessages).toHaveLength(1);
    expect(concise.sentMessages).toHaveLength(1);
  });

  it("sends an agent-patched entity frame unchanged to every socket", async () => {
    const verbose = new MockWebSocket();
    const concise = new MockWebSocket();
    registerUiTaskSubscriber(TASK_ID, asWs(verbose), "verbose", identity);
    registerUiTaskSubscriber(TASK_ID, asWs(concise), "concise", identity);

    await publishUiTaskRaw(testDb, TASK_ID, agentPatchedEntityFrame);

    expect(verbose.sentMessages).toEqual([agentPatchedEntityFrame]);
    expect(concise.sentMessages).toEqual([agentPatchedEntityFrame]);
  });

  it("stops sending after unsubscribe", async () => {
    const ws = new MockWebSocket();
    const off = registerUiTaskSubscriber(TASK_ID, asWs(ws), "verbose", identity);
    off();

    await publishUiTaskEvent(
      testDb,
      row("e1", "AgentStateChanged", { agentId: "a1", state: { newState: "idle" } }),
    );
    expect(ws.sentMessages).toHaveLength(0);
  });

  it("re-registering the same socket replaces its mode rather than duplicating it", async () => {
    const ws = new MockWebSocket();
    registerUiTaskSubscriber(TASK_ID, asWs(ws), "verbose", identity);
    registerUiTaskSubscriber(TASK_ID, asWs(ws), "concise", identity);

    await publishUiTaskEvent(
      testDb,
      row("e1", "TokenUsage", {
        agentId: "a1",
        inputTokens: "1",
        outputTokens: "2",
        cacheReadInputTokens: "0",
        cacheCreationInputTokens: "0",
      }),
    );
    expect(ws.sentMessages).toHaveLength(0);

    await publishUiTaskEvent(
      testDb,
      row("e2", "AgentStateChanged", { agentId: "a1", state: { newState: "idle" } }),
    );
    expect(ws.sentMessages).toHaveLength(1);
  });
});

describe("replicated task publications", () => {
  it("applies remote verbosity, membership and exact PTY execution checks without echoes", async () => {
    const { db, pglite } = await createTestDatabase();
    const network = replicaTestNetwork();
    const endpointB = network.endpoint();
    const a = new ReplicaTransport(network.endpoint().io);
    const b = new ReplicaTransport(endpointB.io);
    const hubA = createUiHub(() => portA);
    const hubB = createUiHub(() => portB);
    const event = row("remote-event", "McpToolCall", { tool: "get_memory", args: "{}" });
    const deliver = (hub: ReturnType<typeof createUiHub>) => async (message: BrowserMessage) => {
      switch (message.type) {
        case "task-event":
          if (message.eventId === event.id) await hub.publishUiTaskEventLocal(db, event);
          return;
        case "task-raw":
          return hub.publishUiTaskRawLocal(db, message.taskId, message.text);
        case "task-verbosity":
          return hub.publishUiTaskRawByVerbosityLocal(db, message.taskId, message.texts);
      }
    };
    const portA: BrowserPublications = new BrowserPublications(db, a, {
      deliver: deliver(hubA),
      pty: ({ source, data }) => {
        hubA.publishPtyOutputLocal(source, data);
      },
      reconnect: hubA.reconnectUiSockets,
      localPtyViewers: hubA.localPtyViewers,
    });
    const portB: BrowserPublications = new BrowserPublications(db, b, {
      deliver: deliver(hubB),
      pty: ({ source, data }) => {
        hubB.publishPtyOutputLocal(source, data);
      },
      reconnect: hubB.reconnectUiSockets,
      localPtyViewers: hubB.localPtyViewers,
    });
    setUiFanoutAdmissionForTests((candidate) => candidate.userId !== "revoked");
    await a.start();
    await b.start();
    await portA.start();
    await portB.start();
    try {
      const local = new MockWebSocket(),
        concise = new MockWebSocket(),
        verbose = new MockWebSocket(),
        revoked = new MockWebSocket(),
        unrelated = new MockWebSocket();
      hubA.registerUiTaskSubscriber(TASK_ID, asWs(local), "verbose", identity);
      hubB.registerUiTaskSubscriber(TASK_ID, asWs(concise), "concise", identity);
      hubB.registerUiTaskSubscriber(TASK_ID, asWs(verbose), "verbose", identity);
      hubB.registerUiTaskSubscriber(TASK_ID, asWs(revoked), "verbose", {
        ...identity,
        userId: "revoked",
      });
      hubB.registerUiTaskSubscriber("other-task", asWs(unrelated), "verbose", identity);
      await hubA.publishUiTaskEvent(db, event);
      await vi.waitFor(() => {
        expect(verbose.sentMessages).toHaveLength(1);
      });
      expect(local.sentMessages).toHaveLength(1);
      expect(concise.sentMessages).toHaveLength(0);
      expect(revoked.sentMessages).toHaveLength(0);
      expect(revoked.closes).toEqual([1008]);
      expect(unrelated.sentMessages).toHaveLength(0);
      await portA.publish(db, {
        type: "task-verbosity",
        taskId: TASK_ID,
        texts: {
          concise: "concise-snapshot",
          verbose: "verbose-snapshot",
        },
      });
      await vi.waitFor(() => {
        expect(concise.sentMessages).toEqual(["concise-snapshot"]);
      });
      expect(verbose.sentMessages.at(-1)).toBe("verbose-snapshot");
      expect(local.sentMessages).toHaveLength(1);
      // Entity frames with an agent patch reach every authorized socket on both
      // replicas unchanged.
      await hubA.publishUiTaskRaw(db, TASK_ID, agentPatchedEntityFrame);
      await vi.waitFor(() => {
        expect(verbose.sentMessages.at(-1)).toBe(agentPatchedEntityFrame);
      });
      expect(concise.sentMessages.at(-1)).toBe(agentPatchedEntityFrame);
      expect(local.sentMessages.at(-1)).toBe(agentPatchedEntityFrame);
      expect(revoked.sentMessages).toHaveLength(0);
      expect(unrelated.sentMessages).toHaveLength(0);

      const witness = {
        agentId: "agent",
        runtimeId: "runtime",
        executionGeneration: 2,
        turnIncarnationId: "incarnation",
      };
      const release = hubB.reservePtyStart(asWs(verbose), witness);
      await portB.syncPtyViewers();
      expect(hubA.hasLivePtyViewerForAgent(witness.agentId)).toBe(true);
      hubB.addPtyStreamer(TASK_ID, asWs(verbose), witness);
      release();
      hubA.publishPtyOutput({ ...witness, executionGeneration: 1 }, "stale");
      hubA.publishPtyOutput(witness, "valid");
      await vi.waitFor(() => {
        expect(verbose.sentMessages.at(-1)).toBe(
          JSON.stringify({ type: "PtyOutput", agentId: "agent", data: "valid" }),
        );
      });
      expect(verbose.sentMessages.some((text) => text.includes("stale"))).toBe(false);
      expect(local.sentMessages).toHaveLength(2);
      await endpointB.disconnect();
      await hubA.publishUiTaskRaw(db, TASK_ID, "missed-snapshot");
      expect(verbose.closes).toHaveLength(0);
      endpointB.reconnect();
      await vi.waitFor(() => {
        expect(verbose.closes).toEqual([1012]);
      });
    } finally {
      setUiFanoutAdmissionForTests(undefined);
      await portA.close();
      await portB.close();
      await a.close();
      await b.close();
      await destroyTestDatabase(pglite);
    }
  });
});

describe("replicated delivery order", () => {
  it("keeps receipts in arrival order while an earlier row is still loading", async () => {
    const hub = createUiHub();
    const socket = new MockWebSocket();
    setUiFanoutAdmissionForTests(() => true);
    hub.registerUiTaskSubscriber("task-replica-order", asWs(socket), "verbose", identity);
    const base = {
      taskId: "task-replica-order",
      agentId: 1,
      channelId: null,
      createdAt: new Date(),
    };
    try {
      let loadOlder!: (row: EventRow) => void;
      const olderRow = new Promise<EventRow>((resolve) => {
        loadOlder = resolve;
      });
      const older = hub.publishUiTaskEventLocal(testDb, {
        taskId: base.taskId,
        id: "01",
        load: () => olderRow,
      });
      const newer = hub.publishUiTaskEventLocal(testDb, {
        ...base,
        id: "02",
        eventType: "AgentMessage",
        source: "runtime",
        payload: { type: "AgentMessage", agentId: "1", responseId: 1, text: "reply" },
      } as never);
      await new Promise((resolve) => setTimeout(resolve, 0));
      loadOlder({
        ...base,
        id: "01",
        eventType: "McpToolCall",
        source: "agent",
        payload: { type: "McpToolCall", tool: "read", args: "{}" },
      } as never);
      await Promise.all([older, newer]);
      expect(socket.sentMessages.map((text) => (JSON.parse(text) as { id: string }).id)).toEqual([
        "01",
        "02",
      ]);
    } finally {
      setUiFanoutAdmissionForTests(undefined);
    }
  });
});
