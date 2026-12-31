import { RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
import { formatTaskSessionClaimForTest } from "../helpers/session-claims";
import type { TimerArgs } from "../helpers/timer-args";
import { formatArtifactRef } from "@/lib/unc-ref";
import { testSignalContext } from "../helpers/runtime-signal";
/**
 * Coverage for the blocking `present_file` MCP tool: the tool
 * mints a `presentId`, registers a waiter (`artifact-waiter.ts`), sends the
 * `PresentFile` command carrying it, and blocks until the runtime reports the
 * created artifact via an `AgentArtifact` signal carrying the same
 * `presentId` — at which point it resolves to a canonical artifact ref
 * (NOT `artifactId` / a raw file URL).
 *
 * Since `presentId` is minted internally via `ulid()`, tests intercept it by
 * mocking `sendRuntimeCommand`: the mock inspects the `PresentFile` command it
 * was called with, extracts `presentId`, and (for the success case) fires the
 * matching `AgentArtifact` signal through the real `handleRuntimeSignal` path
 * to resolve the waiter — mirroring what the runtime would do.
 */
import { describe, expect, it, vi, beforeEach } from "vitest";
import { ulid } from "ulid";
import { getMcpJwtSecret, signMcpJwt } from "@/server/mcp/auth";
import { handleMcpRequest } from "@/server/mcp/handler";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { agents, accounts, artifacts, events } from "@/server/db/schema";
import { eq } from "drizzle-orm";
import { handleRuntimeSignal } from "@/server/runtime/signals";
import type { RuntimeSignalContext } from "@/server/runtime/connection";
import { CommandAckRejectedError } from "@/server/runtime/commands";
import type { RuntimeCommandBody } from "@/server/runtime/protocol";
import {
  createArtifactWaiter,
  pendingArtifactWaiterCount,
  setArtifactWaiterForTests,
} from "@/server/runtime/artifact-waiter";
import { findPresentedArtifact } from "@/server/engine/artifacts";
import type { AppDb } from "@/server/db/client";
import {
  presentFileTimeoutMs,
  waitForPresentedArtifact,
} from "@/server/engine/presented-artifact-wait";

vi.mock("@/server/runtime/commands", async () => {
  const { acceptRuntimeCommand, checkedRuntimeCommandMock } =
    await import("../helpers/runtime-command-mocks");
  const actual = await vi.importActual<typeof import("@/server/runtime/commands")>(
    "@/server/runtime/commands",
  );
  return {
    ...actual,
    sendRuntimeCommand: checkedRuntimeCommandMock(acceptRuntimeCommand),
  };
});

vi.mock("@/server/runtime/connection", async () => {
  const actual = await vi.importActual<typeof import("@/server/runtime/connection")>(
    "@/server/runtime/connection",
  );
  return { ...actual, isRuntimeConnected: vi.fn(() => true) };
});

vi.mock("@/server/engine/presented-artifact-wait", async () => {
  const actual = await vi.importActual<typeof import("@/server/engine/presented-artifact-wait")>(
    "@/server/engine/presented-artifact-wait",
  );
  return { ...actual, waitForPresentedArtifact: vi.fn(actual.waitForPresentedArtifact) };
});

// Pass-through spy so the two-replica test can see replica A's empty lookups.
vi.mock("@/server/engine/artifacts", async () => {
  const actual = await vi.importActual<typeof import("@/server/engine/artifacts")>(
    "@/server/engine/artifacts",
  );
  return { ...actual, findPresentedArtifact: vi.fn(actual.findPresentedArtifact) };
});

beforeEach(() => {
  process.env.VITEST = "true";
  vi.clearAllMocks();
});

interface McpTextContent {
  type: string;
  text: string;
}
interface McpToolResponse {
  result?: { content: McpTextContent[] };
  error?: { message: string };
}
type ToolArgs = Record<string, string | number | boolean>;

async function callTool(
  token: string,
  toolName: string,
  args: ToolArgs = {},
): Promise<McpToolResponse> {
  const res = await handleMcpRequest(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${token}`,
        "mcp-protocol-version": "2024-11-05",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: toolName, arguments: args },
      }),
    }),
  );
  return res.json() as Promise<McpToolResponse>;
}

function parseToolResponse(body: McpToolResponse): Record<string, string | number | boolean> {
  const text = body.result?.content[0]?.text ?? "";
  if (text.startsWith("error: ")) return { error: text.slice(7).split("\n")[0] ?? "" };
  const [url = ""] = text.split("\t");
  return { url, id: Number(url.split("/").at(-1)) };
}

function isErrorResponse(body: McpToolResponse): boolean {
  const parsed = parseToolResponse(body);
  return typeof parsed.error === "string";
}

function mockWs(): import("ws").WebSocket {
  return {
    close: vi.fn(),
    send: vi.fn(),
    // eslint-disable-next-line @typescript-eslint/no-restricted-types
  } as unknown as import("ws").WebSocket;
}

describe("present_file MCP tool — blocking resolve/reject/timeout", () => {
  it("resolves to the canonical project artifact ref once AgentArtifact arrives", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const accountId = ulid();
      await db
        .insert(accounts)
        .values({ id: accountId, slug: `pf-ok-${accountId.slice(0, 8)}`, createdAt: new Date() });
      const { runtimeId } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const s = await scaffoldTask(db, {
        taskNumber: 9101,
        taskSlug: "present-file-ok",
        withRuntime: { coordinatorRuntimeId: runtimeId },
        coordinatorState: "idle",
      });
      await db
        .update(agents)
        .set({ turnIncarnationId: crypto.randomUUID() })
        .where(eq(agents.id, s.coordinator.id));

      const token = await signMcpJwt(
        {
          sub: s.coordinator.wireName,
          task: formatTaskSessionClaimForTest(9101),
          projectId: s.projectId,
          role: "coordinator",
          executionGeneration: 0,
        },
        getMcpJwtSecret(),
      );

      const { sendRuntimeCommand } = await import("@/server/runtime/commands");
      vi.mocked(sendRuntimeCommand).mockImplementation(
        (rtId: string, command: RuntimeCommandBody) => {
          if (command.type === "PresentFile") {
            // Simulate the runtime: it received PresentFile, produced the file,
            // and reports it back via AgentArtifact carrying the same presentId —
            // asynchronously, like a real network round-trip.
            const ctx: RuntimeSignalContext = testSignalContext({ runtimeId: rtId, ws: mockWs() });
            void handleRuntimeSignal(
              {
                type: "AgentArtifact",
                agentId: command.agentId,
                executionGeneration: command.expectedExecutionGeneration,
                spawnIncarnationId: command.expectedSpawnIncarnationId,
                mimeType: "text/html",
                filename: "snippet.html",
                title: command.title,
                contents: Buffer.from("<html></html>").toString("base64"),
                presentId: command.presentId,
              },
              ctx,
            );
          }
          return Promise.resolve({
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck",
            commandId: "test",
            accepted: true,
            result: { sizeBytes: 0 },
          });
        },
      );

      expect(pendingArtifactWaiterCount()).toBe(0);

      const body = await callTool(token, "present_file", {
        path: "/tmp/snippet.html",
        title: "My snippet",
      });

      const result = parseToolResponse(body);
      expect(result.error).toBeUndefined();
      expect(typeof result.id).toBe("number");
      expect(result.id).toBe(1);
      expect(result.url).toBe(formatArtifactRef(s.projectSlug, 1));
      // No leaked artifactId / raw file URL in the tool result.
      expect(Object.keys(result).sort()).toEqual(["id", "url"]);
      expect(JSON.stringify(result)).not.toMatch(/artifactId/);
      expect(JSON.stringify(result)).not.toMatch(/\/api\/artifact-file/);
      const [call] = await db
        .select({ payload: events.payload })
        .from(events)
        .where(eq(events.eventType, "McpToolCall"));
      expect(call?.payload).toMatchObject({
        tool: "present_file",
        rowTarget: { ref: formatArtifactRef(s.projectSlug, 1) },
      });

      // Waiter cleaned up after resolve.
      expect(pendingArtifactWaiterCount()).toBe(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects promptly (no waiter leak) when sendRuntimeCommand fails (send-failure / ack rejected)", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const accountId = ulid();
      await db
        .insert(accounts)
        .values({ id: accountId, slug: `pf-fail-${accountId.slice(0, 8)}`, createdAt: new Date() });
      const { runtimeId } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const s = await scaffoldTask(db, {
        taskNumber: 9102,
        taskSlug: "present-file-send-fail",
        withRuntime: { coordinatorRuntimeId: runtimeId },
        coordinatorState: "idle",
      });
      await db
        .update(agents)
        .set({ turnIncarnationId: crypto.randomUUID() })
        .where(eq(agents.id, s.coordinator.id));

      const token = await signMcpJwt(
        {
          sub: s.coordinator.wireName,
          task: formatTaskSessionClaimForTest(9102),
          projectId: s.projectId,
          role: "coordinator",
          executionGeneration: 0,
        },
        getMcpJwtSecret(),
      );

      const { sendRuntimeCommand } = await import("@/server/runtime/commands");
      vi.mocked(sendRuntimeCommand).mockRejectedValueOnce(
        new CommandAckRejectedError("test-cmd", "unknown agent"),
      );

      expect(pendingArtifactWaiterCount()).toBe(0);

      const deadline = captureResultDeadline();
      const request = callTool(token, "present_file", {
        path: "/tmp/snippet.html",
        title: "My snippet",
      });
      try {
        const body = await request;
        expect(deadline.handle()).toBeDefined();
        expect(deadline.cleared).toHaveBeenCalledWith(deadline.handle());

        expect(isErrorResponse(body)).toBe(true);
        expect(pendingArtifactWaiterCount()).toBe(0);
        expect(parseToolResponse(body).error).toBe("Command rejected: unknown agent");
      } finally {
        deadline.fire();
        try {
          await request;
        } finally {
          deadline.restore();
        }
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("returns an error when there's no connected runtime for the agent", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        taskNumber: 9103,
        taskSlug: "present-file-not-connected",
        withRuntime: undefined,
        coordinatorState: "idle",
      });

      const token = await signMcpJwt(
        {
          sub: s.coordinator.wireName,
          task: formatTaskSessionClaimForTest(9103),
          projectId: s.projectId,
          role: "coordinator",
          executionGeneration: 0,
        },
        getMcpJwtSecret(),
      );

      expect(pendingArtifactWaiterCount()).toBe(0);
      const body = await callTool(token, "present_file", {
        path: "/tmp/snippet.html",
        title: "My snippet",
      });
      expect(isErrorResponse(body)).toBe(true);
      const result = parseToolResponse(body);
      expect(String(result.error)).toMatch(/has no runtime assigned \(runtime: none\)/i);
      expect(pendingArtifactWaiterCount()).toBe(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("yields an McpToolError on timeout, with no waiter leak", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const accountId = ulid();
      await db.insert(accounts).values({
        id: accountId,
        slug: `pf-timeout-${accountId.slice(0, 8)}`,
        createdAt: new Date(),
      });
      const { runtimeId } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const s = await scaffoldTask(db, {
        taskNumber: 9104,
        taskSlug: "present-file-timeout",
        withRuntime: { coordinatorRuntimeId: runtimeId },
        coordinatorState: "idle",
      });
      await db
        .update(agents)
        .set({ turnIncarnationId: crypto.randomUUID() })
        .where(eq(agents.id, s.coordinator.id));

      const token = await signMcpJwt(
        {
          sub: s.coordinator.wireName,
          task: formatTaskSessionClaimForTest(9104),
          projectId: s.projectId,
          role: "coordinator",
          executionGeneration: 0,
        },
        getMcpJwtSecret(),
      );

      // Command ack succeeds but the runtime never reports back an
      // AgentArtifact. Fire only the captured result deadline.
      const { sendRuntimeCommand } = await import("@/server/runtime/commands");
      vi.mocked(sendRuntimeCommand).mockResolvedValue({
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "commandAck",
        commandId: "test",
        accepted: true,
        result: { sizeBytes: 0 },
      });

      expect(pendingArtifactWaiterCount()).toBe(0);

      const deadline = captureResultDeadline();
      const request = callTool(token, "present_file", {
        path: "/tmp/snippet.html",
        title: "My snippet",
      });
      try {
        await deadline.registered;
        expect(pendingArtifactWaiterCount()).toBe(1);
        deadline.fire();
        const body = await request;
        deadline.assertDeadline();
        expect(isErrorResponse(body)).toBe(true);
        expect(String(parseToolResponse(body).error)).toMatch(
          /has no committed payload before the presentation deadline/i,
        );
        expect(pendingArtifactWaiterCount()).toBe(0);
      } finally {
        deadline.fire();
        try {
          await request;
        } finally {
          deadline.restore();
        }
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

function captureResultDeadline() {
  const durableWait = vi.mocked(waitForPresentedArtifact);
  const actualWait = durableWait.getMockImplementation();
  if (!actualWait) throw new Error("Missing durable wait implementation");
  const deadlineAt = Date.now() + 45_000;
  const clock = vi.spyOn(Date, "now").mockReturnValue(deadlineAt - 45_000);
  durableWait.mockImplementation((db, owner, hint, deadline) => {
    // Reject a renewed budget before it can strand a request on the fixed clock.
    if (deadline !== deadlineAt)
      return Promise.reject(new Error("present_file changed its deadline"));
    return actualWait(db, owner, hint, deadline);
  });
  const nativeSetTimeout = globalThis.setTimeout;
  const nativeClearTimeout = globalThis.clearTimeout;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let fire: (() => void) | undefined;
  let registered!: () => void;
  const registration = new Promise<void>((resolve) => {
    registered = resolve;
  });
  const expire = () => {
    clock.mockReturnValue(deadlineAt);
    const callback = fire;
    fire = undefined;
    callback?.();
  };
  const cleared = vi.spyOn(globalThis, "clearTimeout");
  const scheduled = vi
    .spyOn(globalThis, "setTimeout")
    .mockImplementation((callback, delay, ...args: TimerArgs) => {
      if (delay !== 45_000) return nativeSetTimeout(callback, delay, ...args);
      if (timer) nativeClearTimeout(timer);
      fire = () => {
        callback(...args);
      };
      // A native hang guard expires both the durable deadline and local hint.
      timer = nativeSetTimeout(expire, 60_000);
      timer.unref();
      registered();
      return timer;
    });
  return {
    registered: registration,
    cleared,
    handle: () => timer,
    fire: expire,
    assertDeadline: () => {
      expect(durableWait.mock.calls.map((args) => args[3])).toEqual([deadlineAt]);
    },
    restore: () => {
      if (timer) nativeClearTimeout(timer);
      scheduled.mockRestore();
      cleared.mockRestore();
      clock.mockRestore();
      durableWait.mockImplementation(actualWait);
    },
  };
}

it("keeps the local artifact hint pending until its exact deadline", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  let settled = false;
  const waiter = createArtifactWaiter();
  const result = waiter.register("exact-boundary", 1000).settled.then(
    () => {
      throw new Error("unexpected resolution");
    },
    (error: Error) => {
      settled = true;
      return error;
    },
  );
  try {
    await vi.advanceTimersByTimeAsync(999);
    expect(settled).toBe(false);
    expect(waiter.count()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect((await result).message).toContain("1000ms");
    expect(waiter.count()).toBe(0);
  } finally {
    try {
      // PGlite can register recurring WASM timers; only finish the hint window.
      await vi.advanceTimersByTimeAsync(1000);
      await result;
    } finally {
      vi.useRealTimers();
    }
  }
});

async function presentFileFixture(db: AppDb, taskNumber: number, slug: string) {
  const accountId = ulid();
  await db
    .insert(accounts)
    .values({ id: accountId, slug: `${slug}-${accountId.slice(0, 8)}`, createdAt: new Date() });
  const { runtimeId } = await createTestRuntime(db, { accountId: accountId });
  const s = await scaffoldTask(db, {
    taskNumber,
    taskSlug: slug,
    withRuntime: { coordinatorRuntimeId: runtimeId },
    coordinatorState: "idle",
  });
  await db
    .update(agents)
    .set({ turnIncarnationId: crypto.randomUUID() })
    .where(eq(agents.id, s.coordinator.id));
  const token = await signMcpJwt(
    {
      sub: s.coordinator.wireName,
      task: formatTaskSessionClaimForTest(taskNumber),
      projectId: s.projectId,
      role: "coordinator",
      executionGeneration: 0,
    },
    getMcpJwtSecret(),
  );
  return { s, token };
}

const ack = () =>
  ({
    v: RUNTIME_PROTOCOL_VERSION,
    kind: "commandAck",
    commandId: "test",
    accepted: true,
    result: { sizeBytes: 0 },
  }) as const;

describe("present_file MCP tool — completion across replicas", () => {
  it("completes from the durable row when another replica handles AgentArtifact", async () => {
    const { db, pglite } = await createTestDatabase();
    const actual = await vi.importActual<typeof import("@/server/engine/artifacts")>(
      "@/server/engine/artifacts",
    );
    const lookup = vi.mocked(findPresentedArtifact);
    const replicaA = createArtifactWaiter();
    const replicaB = createArtifactWaiter();
    const resolvedOnA = vi.spyOn(replicaA, "resolve");
    const resolvedOnB = vi.spyOn(replicaB, "resolve");
    let signalDone: Promise<void> = Promise.resolve();
    try {
      const { s, token } = await presentFileFixture(db, 9105, "present-file-remote");
      setArtifactWaiterForTests(replicaA);

      // Replica A must miss the row at least once before replica B stores it,
      // so a single read followed by a hint-only wait cannot pass.
      let firstMiss!: () => void;
      const missed = new Promise<void>((resolve) => {
        firstMiss = resolve;
      });
      lookup.mockImplementation(async (...args) => {
        const row = await actual.findPresentedArtifact(...args);
        if (!row) firstMiss();
        return row;
      });

      let presentId = "";
      const { sendRuntimeCommand } = await import("@/server/runtime/commands");
      vi.mocked(sendRuntimeCommand).mockImplementation(
        (rtId: string, command: RuntimeCommandBody) => {
          if (command.type === "PresentFile") {
            presentId = command.presentId;
            // The ACK returns at once; the runtime then reconnects through
            // replica B, which handles the replayed AgentArtifact.
            signalDone = missed.then(async () => {
              setArtifactWaiterForTests(replicaB);
              try {
                await handleRuntimeSignal(
                  {
                    type: "AgentArtifact",
                    agentId: command.agentId,
                    executionGeneration: command.expectedExecutionGeneration,
                    spawnIncarnationId: command.expectedSpawnIncarnationId,
                    mimeType: "text/plain",
                    filename: "notes.txt",
                    title: command.title,
                    contents: Buffer.from("hello").toString("base64"),
                    presentId: command.presentId,
                  },
                  testSignalContext({ runtimeId: rtId, ws: mockWs() }),
                );
              } finally {
                setArtifactWaiterForTests(replicaA);
              }
            });
          }
          return Promise.resolve(ack());
        },
      );

      const body = await callTool(token, "present_file", {
        path: "/tmp/notes.txt",
        title: "Notes",
      });
      await signalDone;

      const result = parseToolResponse(body);
      expect(result.error).toBeUndefined();
      expect(result).toEqual({ id: 1, url: formatArtifactRef(s.projectSlug, 1) });
      const [row] = await db
        .select({ presentId: artifacts.presentId })
        .from(artifacts)
        .where(eq(artifacts.taskId, s.taskId));
      expect(row?.presentId).toBe(presentId);
      expect(resolvedOnB).toHaveBeenCalledWith(presentId);
      expect(resolvedOnA).not.toHaveBeenCalled();
      expect(replicaA.count()).toBe(0);
      expect(replicaB.count()).toBe(0);
    } finally {
      await signalDone.catch(() => undefined);
      lookup.mockImplementation(actual.findPresentedArtifact);
      setArtifactWaiterForTests(createArtifactWaiter());
      await destroyTestDatabase(pglite);
    }
  });

  it("spends the budget on a slow ACK instead of waiting a fresh timeout after it", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { token } = await presentFileFixture(db, 9106, "present-file-slow-ack");
      let presentId = "";
      let entered!: () => void;
      let releaseAck!: () => void;
      const ackEntered = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const ackReleased = new Promise<void>((resolve) => {
        releaseAck = resolve;
      });
      const { sendRuntimeCommand } = await import("@/server/runtime/commands");
      vi.mocked(sendRuntimeCommand).mockImplementation(
        async (_rtId: string, command: RuntimeCommandBody) => {
          if (command.type === "PresentFile") presentId = command.presentId;
          entered();
          await ackReleased;
          return ack();
        },
      );

      const deadline = captureResultDeadline();
      const request = callTool(token, "present_file", { path: "/tmp/late.txt", title: "Late" });
      try {
        await deadline.registered;
        await ackEntered;
        deadline.fire();
        releaseAck();
        const body = await request;
        deadline.assertDeadline();
        expect(String(parseToolResponse(body).error)).toMatch(
          /has no committed payload before the presentation deadline/i,
        );
        // The expired pre-dispatch budget permits one durable lookup.
        const reads = vi
          .mocked(findPresentedArtifact)
          .mock.calls.filter(([, owner]) => owner.presentId === presentId);
        expect(reads).toHaveLength(1);
        expect(pendingArtifactWaiterCount()).toBe(0);
      } finally {
        deadline.fire();
        releaseAck();
        try {
          await request;
        } finally {
          deadline.restore();
        }
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

it("sizes the transfer wait above the runtime job deadline", () => {
  expect(presentFileTimeoutMs(0)).toBe(45_000);
  expect(presentFileTimeoutMs(50 * 1024 * 1024)).toBe(65_000);
  expect(presentFileTimeoutMs(1024 * 1024 * 1024)).toBe(455_000);
  expect(presentFileTimeoutMs(4 * 1024 * 1024 * 1024)).toBe(660_000);
});

it("returns a durable AgentArtifactFailed error even without a caller-local hint", async () => {
  const { db, pglite } = await createTestDatabase();
  try {
    const fixture = await presentFileFixture(db, 9107, "present-file-runtime-failure");
    const { sendRuntimeCommand } = await import("@/server/runtime/commands");
    vi.mocked(sendRuntimeCommand).mockImplementation(async (runtimeId, command) => {
      if (command.type !== "PresentFile") throw new Error("Unexpected command");
      await handleRuntimeSignal(
        {
          type: "AgentArtifactFailed",
          agentId: command.agentId,
          executionGeneration: command.expectedExecutionGeneration,
          spawnIncarnationId: command.expectedSpawnIncarnationId,
          presentId: command.presentId,
          error: "Upload was cancelled by agent stop",
        },
        testSignalContext({ runtimeId, ws: mockWs() }),
      );
      return ack();
    });
    const result = parseToolResponse(
      await callTool(fixture.token, "present_file", { path: "/tmp/fail.txt", title: "Failed" }),
    );
    expect(result.error).toBe("Upload was cancelled by agent stop");
    expect(pendingArtifactWaiterCount()).toBe(0);
  } finally {
    await destroyTestDatabase(pglite);
  }
});
