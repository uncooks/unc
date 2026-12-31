import { resolvePublicOrigin } from "@/server/lib/public-origin";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { RawData } from "ws";
import WebSocket from "ws";
import RuntimeWebSocket from "../helpers/runtime-test-websocket";
import { WS_KEEPALIVE_FRAME } from "@/server/ws-heartbeat";
import { SpanStatusCode, trace, type Attributes } from "@opentelemetry/api";
import { logs, type LogRecord } from "@opentelemetry/api-logs";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
  type ReadableSpan,
} from "@opentelemetry/sdk-trace-base";
import { and, asc, eq } from "drizzle-orm";
import { ulid } from "ulid";
import { getAuth } from "@/server/auth/auth";
import {
  appendTaskEvent,
  insertTaskEventRow,
  publishInsertedTaskEvent,
} from "@/server/engine/events";
import { taskEventIdSql } from "@/server/engine/event-id";
import type { EventPayloadJson } from "@/server/db/json-types";
import { setResumeHorizonReaderForTests } from "@/server/ui/catch-up";
import type { RuntimeSignal } from "@/server/runtime/protocol";
import { getDb } from "@/server/db/client";
import {
  agents,
  events,
  members,
  pendingAgentInputs,
  roles,
  runtimes,
  tasks,
} from "@/server/db/schema";
import {
  productionTaskEntityMutationBoundary,
  publishCommittedTaskMutationWithoutPreImage,
} from "@/server/engine/user-signals";
import { uiEventWireFromRowOrNull } from "@/server/ui/event-wire";
import { uiEventWireSchema } from "@/lib/ui-event-wire";
import { latestWorkingActivityFromUiEvents } from "@/lib/working-activity-from-ui-events";
import { stripSupersededDeltasFromWireEvents } from "@/lib/ui-event-wire-dedupe";
import { displayedWorkingActivity } from "@/components/agent-status-line";
import {
  isUiReplayComplete,
  parseUiReplayComplete,
  parseUiEventBatchMessage,
  UI_WIRE_CAPABILITIES_HEADER,
  type UiEventWire,
} from "@/lib/ui-event-wire";
import { isJsonObject, type JsonObject, type JsonValue } from "@/lib/json-value";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { signUpAndCreateOrganization } from "../helpers/fixtures";
import { startUiWsTestServer } from "../helpers/ui-ws-server";
import { must } from "../helpers/assert";
import { waitFor } from "../helpers/assert";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { setUiFanoutAdmissionForTests } from "@/server/ui/membership-authority";
import { seedAgentLifecycleProjection } from "../helpers/lifecycle";
import { activeAgentsSignal, signalEnvelope } from "../helpers/runtime-signal";
import {
  setAfterUiReplayReadForTests,
  setBeforeBrowserRuntimeDispatchForTests,
} from "@/server/ui/connection";
import {
  RUNTIME_PROTOCOL_VERSION,
  controlPlaneToRuntimeMessageSchema,
} from "@/server/runtime/protocol";
import { isRuntimeConnected } from "@/server/runtime/connection";
import {
  addPtyStreamer,
  ptyStreamerEntriesForTests,
  publishUiTaskEventLocal,
  publishUiTaskRawLocal,
  removePtyStreamer,
  UI_HELD_DRAIN_MAX_ROUNDS,
  UI_HELD_SUBSCRIBER_MAX_IDS,
  uiSubscriberCountForTests,
} from "@/server/ui/hub";

// Lets one test make the task-access query itself fail, and others hold it
// until the browser has sent; every other call runs the real `getTaskForUser`.
const accessFault = vi.hoisted(() => ({
  error: null as Error | null,
  gate: null as Promise<void> | null,
}));
vi.mock("@/server/trpc/access", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/trpc/access")>();
  return {
    ...actual,
    getTaskForUser: async (...args: Parameters<typeof actual.getTaskForUser>) => {
      await accessFault.gate;
      if (accessFault.error) throw accessFault.error;
      return actual.getTaskForUser(...args);
    },
  };
});

function wsRawToUtf8(raw: RawData): string {
  if (typeof raw === "string") return raw;
  if (Buffer.isBuffer(raw)) return raw.toString("utf8");
  if (raw instanceof ArrayBuffer) return Buffer.from(raw).toString("utf8");
  if (Array.isArray(raw)) return Buffer.concat(raw).toString("utf8");
  return Buffer.from(raw).toString("utf8");
}

async function admitRuntime(
  ws: WebSocket,
  handshake: Omit<Extract<RuntimeSignal, { type: "Handshake" }>, "admission"> & { apiKey: string },
): Promise<void> {
  if (!(ws instanceof RuntimeWebSocket)) throw new Error("Expected a runtime admission client");
  ws.send(JSON.stringify(signalEnvelope(handshake)));
  await ws.waitForAdmission();
}

function collectNextMessages(ws: WebSocket, count: number, ms: number): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const out: string[] = [];
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`timeout: got ${String(out.length)}, need ${String(count)}`));
    }, ms);
    const onMsg = (raw: RawData) => {
      out.push(wsRawToUtf8(raw));
      if (out.length >= count) {
        cleanup();
        resolve(out);
      }
    };
    const onErr = (e: Error) => {
      cleanup();
      reject(e);
    };
    function cleanup() {
      clearTimeout(timer);
      ws.off("message", onMsg);
      ws.off("error", onErr);
    }
    ws.on("message", onMsg);
    ws.on("error", onErr);
  });
}

/**
 * Record frames until the caller stops recording after the completion barrier.
 * Whole-replay assertions include every frame consumed before that barrier.
 */
function recordFrames(ws: WebSocket): () => string[] {
  const frames: string[] = [];
  const onMessage = (raw: RawData) => {
    const text = wsRawToUtf8(raw);
    if (text !== WS_KEEPALIVE_FRAME) frames.push(text);
  };
  ws.on("message", onMessage);
  return () => {
    ws.off("message", onMessage);
    return frames;
  };
}

/**
 * Open a `/ws/ui` socket and return every frame of its initial catch-up.
 *
 * Also asserts the connection negotiated `permessage-deflate`: `ws` clients
 * offer it by default and browsers always do, so a server that fails to
 * advertise it silently ships the whole (highly compressible) transcript
 * uncompressed. Checked here rather than in a dedicated test so every catch-up
 * test doubles as a regression guard on the extension.
 */
async function catchUpFrames(
  port: number,
  settle: () => Promise<void>,
  cookie: string,
  query: string,
  { expectedEventIds = [] }: { empty?: boolean; expectedEventIds?: string[] } = {},
): Promise<string[]> {
  const ws = new WebSocket(`ws://127.0.0.1:${String(port)}/ws/ui?${query}`, {
    headers: { Origin: resolvePublicOrigin(), Cookie: cookie },
  });
  try {
    const finish = recordFrames(ws);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => {
        resolve();
      });
      ws.once("error", reject);
    });
    // `ws.extensions` is the negotiated extension header, a STRING.
    expect(ws.extensions).toContain("permessage-deflate");
    await settle();
    const frames = finish();
    const ids = rawEventsFromFrames(frames).flatMap((event) =>
      isJsonObject(event) && typeof event.id === "string" ? [event.id] : [],
    );
    expect(ids).toEqual(expect.arrayContaining(expectedEventIds));
    return frames;
  } finally {
    // Unconditional: `startUiWsTestServer`'s `close()` waits for open sockets,
    // so leaking one on a failed assertion turns a clean failure into a
    // 60s test timeout that hides the real error.
    ws.close();
  }
}

interface CatchUpFixture {
  organizationId: string;
  port: number;
  cookie: string;
  taskId: string;
  agentA: number;
  agentB: number;
}

/** Org + project + task + two agents, plus an authenticated cookie for `/ws/ui`. */
async function seedCatchUpFixture(port: number, seq: string): Promise<CatchUpFixture> {
  const auth = await getAuth();
  const { headers, organizationId } = await signUpAndCreateOrganization({
    auth,
    email: `collapse${seq}@example.com`,
    password: "password12345",
    handle: `collapse${seq}`,
    organizationHandle: `collapse-org-${seq}`,
  });
  const callerHeaders = new Headers(headers);
  const { createTRPCContext } = await import("@/server/trpc/context");
  const { appRouter } = await import("@/server/trpc/router");
  const caller = appRouter.createCaller(await createTRPCContext(callerHeaders));

  const project = must(
    await caller.projectRemotes.createForAccount({
      accountId: organizationId,
      slug: `collapse-proj-${seq}`,
    }),
    "project",
  );
  const task = must(
    await caller.task.create({ projectId: project.id, slug: "t", title: "T", content: "T" }),
    "task",
  );

  const db = getDb();
  const roleRows = await db
    .select({ id: roles.id })
    .from(roles)
    .where(eq(roles.projectId, project.id))
    .limit(1);
  const roleId = must(roleRows[0], "role").id;
  const inserted = await db
    .insert(agents)
    .values(
      ["a", "b"].map((wire, i) => ({
        taskId: task.id,
        roleId,
        state: "idle" as const,
        agentConfig: { type: "claude" as const, model: "sonnet" },
        worktreePath: "",
        branchName: "",
        wireName: wire,
        instanceIndex: i + 1,
      })),
    )
    .returning();
  const agentA = must(inserted[0], "agentA").id;
  const agentB = must(inserted[1], "agentB").id;

  return {
    port,
    organizationId,
    cookie: callerHeaders.get("cookie") ?? "",
    taskId: task.id,
    agentA,
    agentB,
  };
}

const changedFile = (path: string) => ({
  path,
  diff: `diff for ${path}`,
  kind: "modified" as const,
  additions: 1,
  deletions: 1,
});

/** The `AgentStateChanged` payloads among raw wire events (frames or batch members). */
function agentStatePayloads(rawEvents: JsonValue[]): JsonObject[] {
  return rawEvents.flatMap((raw) => {
    const payload = isJsonObject(raw) ? raw.payload : undefined;
    return payload !== undefined && isJsonObject(payload) && payload.type === "AgentStateChanged"
      ? [payload]
      : [];
  });
}

/** Raw events from catch-up frames, unwrapping `EventBatch` frames and dropping the replay marker. */
function rawEventsFromFrames(frames: string[]): JsonValue[] {
  return frames.flatMap((f) => {
    const raw = JSON.parse(f) as JsonValue;
    if (isUiReplayComplete(raw)) return [];
    if (isJsonObject(raw) && raw.type === "EventBatch" && Array.isArray(raw.events)) {
      return raw.events;
    }
    return [raw];
  });
}

/** Parsed wire events from catch-up frames (see `rawEventsFromFrames`). */
function wireEventsFromFrames(frames: string[]): UiEventWire[] {
  return rawEventsFromFrames(frames).map((raw) => uiEventWireSchema.parse(raw));
}

function worktreeChanged(agentId: number, path: string) {
  return {
    agentId,
    eventType: "WorktreeChanged",
    source: "runtime" as const,
    payload: {
      type: "WorktreeChanged" as const,
      agentId: String(agentId),
      dirty: true,
      changedFiles: [changedFile(path)],
      uncommittedOnly: true as const,
    },
  };
}

/**
 * An `AgentStateChanged` row in the shape the runtime path actually persists:
 * the RAW signal, with `state.newState` NESTED. The collapse reads
 * `payload->'state'->>'newState'`, and a fixture that wrote the flattened wire
 * shape would exercise nothing.
 */
function agentStateChanged(
  agentId: number,
  state: Extract<RuntimeSignal, { type: "AgentStateChanged" }>["state"],
) {
  return {
    agentId,
    eventType: "AgentStateChanged",
    source: "runtime" as const,
    payload: {
      type: "AgentStateChanged" as const,
      agentId: String(agentId),
      executionGeneration: 0,
      state,
    },
  };
}

function contextLength(agentId: number, tokensUsed: number) {
  return {
    agentId,
    eventType: "ContextLength",
    source: "runtime" as const,
    payload: {
      type: "ContextLength" as const,
      agentId: String(agentId),
      tokensUsed,
      tokensMax: 200_000,
    },
  };
}

function tokenUsage(agentId: number, inputTokens: number) {
  return {
    agentId,
    eventType: "TokenUsage",
    source: "runtime" as const,
    payload: {
      type: "TokenUsage" as const,
      agentId: String(agentId),
      usage: { inputTokens, outputTokens: 1, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
    },
  };
}

function userChat(text: string) {
  return {
    agentId: null,
    eventType: "UserChat",
    source: "system" as const,
    payload: { type: "UserChat" as const, userId: "system", text },
  };
}

function documentMutationOutcome(i: number) {
  return {
    agentId: null,
    eventType: "DocumentMutationOutcome",
    source: "agent" as const,
    payload: {
      type: "DocumentMutationOutcome" as const,
      commandId: `command-${String(i)}`,
      requestHash: "a".repeat(64),
      operation: "update" as const,
      resultRef: "unc://p/document/1-2",
    },
  };
}

// Unit tests don't run `server/tracing/sdk`, so no tracer provider is
// registered and `withSpan` would produce non-recording spans whose attributes
// go nowhere. Register an in-memory one. `src/server/tracing.ts` grabs its
// tracer at module load, but the API hands out a lazily-resolving ProxyTracer,
// so registering afterwards still takes effect.
const spanExporter = new InMemorySpanExporter();

beforeAll(() => {
  trace.setGlobalTracerProvider(
    new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(spanExporter)] }),
  );
});

beforeEach(() => {
  spanExporter.reset();
});

/** The most recent finished span with `name`, or undefined. */
function lastSpan(name: string): ReadableSpan | undefined {
  return spanExporter
    .getFinishedSpans()
    .filter((s) => s.name === name)
    .at(-1);
}

/** Attributes of the most recent `ws.ui.connection` span. */
function lastConnectionAttrs(): Attributes {
  const span = lastSpan("ws.ui.connection");
  if (!span) throw new Error("no ws.ui.connection span was exported");
  return span.attributes;
}

describe("UI WebSocket /ws/ui", () => {
  it("isolates feedback delivery, restart cancellation and runtime loss from access revocation", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close } = await startUiWsTestServer();
    const sockets: WebSocket[] = [];
    try {
      const { taskId, cookie, agentA, agentB, organizationId } = await seedCatchUpFixture(
        port,
        "feedback",
      );
      const member = must(
        (await db.select().from(members).where(eq(members.organizationId, organizationId)))[0],
        "member",
      );
      const commands: { type: string }[] = [];
      const open = async (ws: WebSocket) => {
        sockets.push(ws);
        await new Promise<void>((resolve, reject) => {
          ws.once("open", resolve);
          ws.once("error", reject);
        });
      };
      const target = async (id: number) => {
        const { runtimeId, apiKey } = await createTestRuntime(db, {
          accountId: organizationId,
          assigneeUserId: member.userId,
          name: ulid(),
        });
        const spawnIncarnationId = crypto.randomUUID();
        await db
          .update(agents)
          .set({ runtimeId, turnIncarnationId: spawnIncarnationId, executionGeneration: 1 })
          .where(eq(agents.id, id));
        const connect = async (capabilities: string[]) => {
          const rt = new RuntimeWebSocket(`ws://127.0.0.1:${String(port)}/ws/runtime`);
          await open(rt);
          rt.on("message", (raw) => {
            const frame = JSON.parse(wsRawToUtf8(raw)) as {
              kind: string;
              commandId: string;
              command: { type: string };
            };
            if (frame.kind !== "command") return;
            if (frame.command.type === "ProvideFeedback") commands.push(frame.command);
            rt.send(
              JSON.stringify({
                v: RUNTIME_PROTOCOL_VERSION,
                kind: "commandAck",
                commandId: frame.commandId,
                accepted: true,
              }),
            );
          });
          await admitRuntime(rt, {
            type: "Handshake",
            store: { encrypted: false, tokenKid: null },
            runtimeId,
            connectionId: crypto.randomUUID(),
            apiKey,
            version: "test",
            capabilities,
            availableAdapters: [
              { id: "claude", name: "Claude", models: [{ efforts: [], id: "sonnet" }] },
            ],
          });
          await waitFor(() => isRuntimeConnected(runtimeId), {
            timeout: 5000,
            message: "runtime admission",
          });
        };
        return {
          runtimeId,
          connect,
          input: { agentId: String(id), executionGeneration: 1, spawnIncarnationId },
        };
      };
      const a = await target(agentA);
      const b = await target(agentB);
      await b.connect(["guarded_feedback_v1"]);
      const ui = new WebSocket(
        `ws://127.0.0.1:${String(port)}/ws/ui?taskId=${encodeURIComponent(taskId)}`,
        { headers: { Origin: resolvePublicOrigin(), Cookie: cookie } },
      );
      await open(ui);
      const results = new Map<string, string>();
      ui.on("message", (raw) => {
        const frame = JSON.parse(wsRawToUtf8(raw)) as {
          type: string;
          requestId: string;
          outcome: string;
        };
        if (frame.type === "ProvideFeedbackAck") results.set(frame.requestId, frame.outcome);
      });
      const submit = (input: typeof a.input) => {
        const requestId = crypto.randomUUID();
        ui.send(JSON.stringify({ type: "provideFeedback", ...input, requestId, option: "3" }));
        return requestId;
      };
      const answer = async (input: typeof a.input) => {
        const id = submit(input);
        await waitFor(() => results.has(id), { timeout: 5000, message: "feedback reply" });
        return results.get(id);
      };
      expect(await answer(a.input)).toBe("retry");
      await a.connect([]);
      expect(await answer(a.input)).toBe("retry");
      expect(await answer(b.input)).toBe("submitted");
      expect(commands).toEqual([
        expect.objectContaining({
          agentId: String(agentB),
          option: "3",
          expectedSpawnIncarnationId: b.input.spawnIncarnationId,
        }),
      ]);
      const next = crypto.randomUUID();
      setBeforeBrowserRuntimeDispatchForTests(async () => {
        await db.update(agents).set({ turnIncarnationId: next }).where(eq(agents.id, agentB));
      });
      expect(await answer(b.input)).toBe("cancelled");
      setBeforeBrowserRuntimeDispatchForTests(undefined);
      expect(await answer(b.input)).toBe("cancelled");
      const replacement = { ...b.input, spawnIncarnationId: next };
      setBeforeBrowserRuntimeDispatchForTests(async () => {
        await db
          .update(runtimes)
          .set({ activeConnectionId: crypto.randomUUID() })
          .where(eq(runtimes.id, b.runtimeId));
      });
      expect(await answer(replacement)).toBe("retry");
      expect(ui.readyState).toBe(WebSocket.OPEN);
      setBeforeBrowserRuntimeDispatchForTests(undefined);
      const fresh = await target(agentA);
      await fresh.connect(["guarded_feedback_v1"]);
      setBeforeBrowserRuntimeDispatchForTests(async () => {
        await db.delete(members).where(eq(members.id, member.id));
      });
      const closed = new Promise<number>((resolve) => ui.once("close", resolve));
      submit(fresh.input);
      expect(await closed).toBe(1008);
      expect(commands).toHaveLength(1);
    } finally {
      setBeforeBrowserRuntimeDispatchForTests(undefined);
      for (const ws of sockets) ws.terminate();
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("journals a survey step closed only on a typed answer or a dismissal", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close, settle } = await startUiWsTestServer();
    const sockets: WebSocket[] = [];
    try {
      const { taskId, cookie, agentA, agentB, organizationId } = await seedCatchUpFixture(
        port,
        "resolve",
      );
      const member = must(
        (await db.select().from(members).where(eq(members.organizationId, organizationId)))[0],
        "member",
      );
      const open = async (ws: WebSocket) => {
        sockets.push(ws);
        await new Promise<void>((resolve, reject) => {
          ws.once("open", resolve);
          ws.once("error", reject);
        });
      };
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId: organizationId,
        assigneeUserId: member.userId,
        name: ulid(),
      });
      const identity = { executionGeneration: 1, spawnIncarnationId: crypto.randomUUID() };
      await db
        .update(agents)
        .set({ runtimeId, turnIncarnationId: identity.spawnIncarnationId, executionGeneration: 1 })
        .where(eq(agents.id, agentB));
      // Each ProvideFeedback takes the next scripted reply; "hold" keeps the ACK back.
      const replies: string[] = [];
      const typed: string[] = [];
      const held: (() => void)[] = [];
      const rt = new RuntimeWebSocket(`ws://127.0.0.1:${String(port)}/ws/runtime`);
      await open(rt);
      rt.on("message", (raw) => {
        const frame = JSON.parse(wsRawToUtf8(raw)) as {
          kind: string;
          commandId: string;
          command: { type: string; option?: string };
        };
        if (frame.kind !== "command") return;
        const ack = (error?: string) => {
          rt.send(
            JSON.stringify({
              v: RUNTIME_PROTOCOL_VERSION,
              kind: "commandAck",
              commandId: frame.commandId,
              accepted: error === undefined,
              ...(error === undefined ? {} : { error }),
            }),
          );
        };
        if (frame.command.type !== "ProvideFeedback") {
          ack();
          return;
        }
        typed.push(frame.command.option ?? "");
        const reply = replies.shift();
        if (reply === "hold")
          held.push(() => {
            ack();
          });
        else ack(reply);
      });
      await admitRuntime(rt, {
        type: "Handshake",
        store: { encrypted: false, tokenKid: null },
        runtimeId,
        connectionId: crypto.randomUUID(),
        apiKey,
        version: "test",
        capabilities: ["guarded_feedback_v1"],
        availableAdapters: [
          { id: "claude", name: "Claude", models: [{ efforts: [], id: "sonnet" }] },
        ],
      });
      await waitFor(() => isRuntimeConnected(runtimeId), {
        timeout: 5000,
        message: "runtime admission",
      });

      const quality = [
        { key: "1", label: "Bad" },
        { key: "3", label: "Good" },
        { key: "0", label: "Dismiss" },
      ];
      const share = [
        { key: "y", label: "Yes" },
        { key: "n", label: "No" },
        { key: "d", label: "Don't ask again" },
      ];
      const survey = async (options: typeof quality, agentId = agentB) => {
        const [row] = await db
          .insert(events)
          .values({
            id: taskEventIdSql(taskId),
            taskId,
            agentId,
            eventType: "FeedbackRequested",
            source: "runtime",
            payload: {
              type: "FeedbackRequested",
              agentId: String(agentId),
              ...identity,
              request: { question: "Rate?", options },
            },
          })
          .returning({ id: events.id });
        return must(row, "survey").id;
      };
      const resolvedSteps = async () =>
        (
          await db
            .select({ payload: events.payload })
            .from(events)
            .where(and(eq(events.taskId, taskId), eq(events.eventType, "FeedbackResolved")))
        ).map(({ payload }) => (payload.type === "FeedbackResolved" ? payload.requestEventId : ""));

      const acks = new Map<string, string>();
      const live: string[] = [];
      const openUi = async () => {
        const socket = new WebSocket(
          `ws://127.0.0.1:${String(port)}/ws/ui?taskId=${encodeURIComponent(taskId)}`,
          { headers: { Origin: resolvePublicOrigin(), Cookie: cookie } },
        );
        let replayed = false;
        socket.on("message", (raw) => {
          const text = wsRawToUtf8(raw);
          if (text === WS_KEEPALIVE_FRAME) return;
          const frame = JSON.parse(text) as {
            type?: string;
            requestId?: string;
            outcome?: string;
            payload?: { type?: string; requestEventId?: string };
          };
          if (isUiReplayComplete(frame)) replayed = true;
          if (frame.type === "ProvideFeedbackAck" && frame.requestId && frame.outcome)
            acks.set(frame.requestId, frame.outcome);
          if (frame.payload?.type === "FeedbackResolved" && frame.payload.requestEventId)
            live.push(frame.payload.requestEventId);
        });
        await open(socket);
        await waitFor(() => replayed, { timeout: 5000, message: "ui replay" });
        return socket;
      };
      const ui = await openUi();
      const send = async (message: object) => {
        const requestId = crypto.randomUUID();
        ui.send(JSON.stringify({ ...message, requestId }));
        await waitFor(() => acks.has(requestId), { timeout: 5000, message: "feedback reply" });
        return acks.get(requestId);
      };
      const step = { agentId: String(agentB), ...identity };
      const answer = (eventId: string, option: string, at = step) =>
        send({ type: "provideFeedback", ...at, eventId, option });
      const dismiss = (eventId: string, at = step) =>
        send({ type: "dismissFeedback", ...at, eventId });

      // Unverifiable steps are dropped before the runtime sees a key.
      const rate = await survey(quality);
      const sharing = await survey(share);
      expect(await answer(ulid(), "3")).toBe("cancelled");
      expect(await answer(sharing, "3")).toBe("cancelled");
      expect(await answer(rate, "3", { ...step, spawnIncarnationId: crypto.randomUUID() })).toBe(
        "cancelled",
      );
      expect(typed).toEqual([]);

      // A rejected key can be screen uncertainty, never proof of an answer.
      replies.push(
        "feedback option not available on the live survey",
        "session log still settling",
      );
      expect(await answer(rate, "3")).toBe("retry");
      expect(await answer(rate, "3")).toBe("retry");
      expect(await resolvedSteps()).toEqual([]);

      // A typed answer is journaled once; a transient rollback retries only the write.
      await pglite.exec(`
        CREATE SEQUENCE feedback_resolved_attempts;
        CREATE FUNCTION fail_first_feedback_resolved() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW.event_type = 'FeedbackResolved' AND nextval('feedback_resolved_attempts') = 1 THEN
            RAISE EXCEPTION 'transient' USING ERRCODE = '40001';
          END IF;
          RETURN NEW;
        END $$;
        CREATE TRIGGER fail_first_feedback_resolved BEFORE INSERT ON events
          FOR EACH ROW EXECUTE FUNCTION fail_first_feedback_resolved();
      `);
      try {
        typed.length = 0;
        expect(await answer(rate, "3")).toBe("submitted");
        expect(typed).toEqual(["3"]);
        expect(await resolvedSteps()).toEqual([rate]);
        const attempts = await pglite.query<{ last_value: number }>(
          "SELECT last_value FROM feedback_resolved_attempts",
        );
        expect(Number(attempts.rows[0]?.last_value)).toBe(2);
      } finally {
        await pglite.exec(`
          DROP TRIGGER fail_first_feedback_resolved ON events;
          DROP FUNCTION fail_first_feedback_resolved();
          DROP SEQUENCE feedback_resolved_attempts;
        `);
      }
      await waitFor(() => live.includes(rate), { timeout: 5000, message: "live resolution" });
      expect(await answer(rate, "3")).toBe("submitted");
      expect(await resolvedSteps()).toEqual([rate]);

      // Dismissal is durable and fanned out while the runtime ACK is still held.
      const second = await survey(quality);
      typed.length = 0;
      replies.push("hold");
      expect(await dismiss(second)).toBe("submitted");
      await waitFor(() => live.includes(second), { timeout: 5000, message: "live dismissal" });
      const replayed = await catchUpFrames(
        port,
        settle,
        cookie,
        `taskId=${encodeURIComponent(taskId)}`,
      );
      expect(
        wireEventsFromFrames(replayed).some(
          (event) =>
            event.payload.type === "FeedbackResolved" && event.payload.requestEventId === second,
        ),
      ).toBe(true);
      await waitFor(() => typed.length === 1, { timeout: 5000, message: "dismiss key" });
      expect(typed).toEqual(["0"]);
      for (const release of held.splice(0)) release();

      // A step without a Dismiss option is closed without typing anything; so is one
      // whose agent has no runtime at all.
      const sharingStep = await survey(share);
      expect(await dismiss(sharingStep)).toBe("submitted");
      const offline = await survey(quality, agentA);
      expect(await dismiss(offline, { ...step, agentId: String(agentA) })).toBe("submitted");
      expect(typed).toEqual(["0"]);
      expect(await resolvedSteps()).toEqual(
        expect.arrayContaining([rate, second, sharingStep, offline]),
      );

      // A committed dismissal whose live fanout fails stays committed and acknowledged,
      // and still types the step's own Dismiss key.
      const unpublished = await survey(quality);
      setUiFanoutAdmissionForTests(() => {
        throw new Error("fanout unavailable");
      });
      try {
        expect(await dismiss(unpublished)).toBe("submitted");
      } finally {
        setUiFanoutAdmissionForTests(undefined);
      }
      await waitFor(() => typed.length === 2, {
        timeout: 5000,
        message: "unpublished dismiss key",
      });
      expect(typed).toEqual(["0", "0"]);
      expect(await resolvedSteps()).toContain(unpublished);
      expect(live).not.toContain(unpublished);

      // Revoked access records nothing.
      const late = await survey(quality);
      await db.delete(members).where(eq(members.id, member.id));
      expect(await dismiss(late)).toBe("cancelled");
      expect(await resolvedSteps()).not.toContain(late);
    } finally {
      for (const ws of sockets) ws.terminate();
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["membership removal", "incarnation replacement"] as const)(
    "sends nothing after send-boundary %s and clears the pending-input claim",
    async (replacementKind) => {
      const { db, pglite } = await createTestDatabase();
      const { port, close, settle } = await startUiWsTestServer();
      let runtimeWs: WebSocket | undefined;
      let uiWs: WebSocket | undefined;
      try {
        const auth = await getAuth();
        const { headers, organizationId } = await signUpAndCreateOrganization({
          auth,
          email: "ui-offboard@example.com",
          password: "password12345",
          handle: "uioffboard",
          organizationHandle: "ui-offboard-org",
        });
        const callerHeaders = new Headers(headers);
        const { createTRPCContext } = await import("@/server/trpc/context");
        const { appRouter } = await import("@/server/trpc/router");
        const caller = appRouter.createCaller(await createTRPCContext(callerHeaders));
        const project = must(
          await caller.projectRemotes.createForAccount({
            accountId: organizationId,
            slug: "ui-offboard-project",
          }),
          "project",
        );
        const task = must(
          await caller.task.create({
            projectId: project.id,
            slug: "offboard",
            title: "T",
            content: "T",
          }),
          "task",
        );
        const [member] = await db
          .select({ userId: members.userId })
          .from(members)
          .where(eq(members.organizationId, organizationId))
          .limit(1);
        const [role] = await db.select({ id: roles.id }).from(roles).limit(1);
        if (!member || !role) throw new Error("fixture owner missing");
        const { runtimeId, apiKey } = await createTestRuntime(db, {
          accountId: organizationId,
          assigneeUserId: member.userId,
        });
        runtimeWs = new RuntimeWebSocket(`ws://127.0.0.1:${String(port)}/ws/runtime`);
        await new Promise<void>((resolve, reject) => {
          runtimeWs?.once("open", resolve);
          runtimeWs?.once("error", reject);
        });
        let receivedCommandCount = 0;
        runtimeWs.on("message", (raw) => {
          const value = JSON.parse(wsRawToUtf8(raw)) as { kind?: string };
          if (value.kind === "command") receivedCommandCount += 1;
        });
        const connectionId = crypto.randomUUID();
        await admitRuntime(runtimeWs, {
          type: "Handshake",
          store: { encrypted: false, tokenKid: null },
          runtimeId,
          connectionId,
          apiKey,
          version: "test",
          capabilities: [],
          availableAdapters: [
            { id: "claude", name: "Claude", models: [{ efforts: [], id: "sonnet" }] },
          ],
        });
        await waitFor(
          async () => {
            const [runtime] = await db.select().from(runtimes).where(eq(runtimes.id, runtimeId));
            return runtime?.activeConnectionId === connectionId && isRuntimeConnected(runtimeId);
          },
          { timeout: 5_000, message: "runtime did not connect" },
        );
        const [agent] = await db
          .insert(agents)
          .values({
            taskId: task.id,
            runtimeId,
            roleId: role.id,
            state: "working",
            agentConfig: { type: "claude", model: "sonnet" },
            worktreePath: "",
            branchName: "",
            wireName: "coordinator",
            executionGeneration: 0,
            turnIncarnationId: crypto.randomUUID(),
          })
          .returning({ id: agents.id });
        if (!agent) throw new Error("agent insert failed");
        await db.insert(pendingAgentInputs).values({
          id: ulid(),
          taskId: task.id,
          targetAgentId: agent.id,
          payload: "queued before offboarding",
          kind: "question",
        });

        uiWs = new WebSocket(
          `ws://127.0.0.1:${String(port)}/ws/ui?taskId=${encodeURIComponent(task.id)}`,
          { headers: { Origin: resolvePublicOrigin(), Cookie: callerHeaders.get("cookie") ?? "" } },
        );
        await new Promise<void>((resolve, reject) => {
          uiWs?.once("open", resolve);
          uiWs?.once("error", reject);
        });
        let replacement: Promise<void> | undefined;
        setBeforeBrowserRuntimeDispatchForTests(async (witness) => {
          expect(witness.executionGeneration).toBe(0);
          replacement ??=
            replacementKind === "membership removal"
              ? db
                  .delete(members)
                  .where(
                    and(
                      eq(members.organizationId, organizationId),
                      eq(members.userId, member.userId),
                    ),
                  )
                  .then(() => undefined)
              : db
                  .update(agents)
                  .set({ turnIncarnationId: crypto.randomUUID() })
                  .where(eq(agents.id, agent.id))
                  .then(() => undefined);
          await replacement;
        });

        const closed = new Promise<number>((resolve) => uiWs?.once("close", resolve));
        const agentId = String(agent.id);
        uiWs.send(JSON.stringify({ type: "interruptAgent", agentId }));
        expect(await closed).toBe(1008);
        await settle();

        expect(receivedCommandCount).toBe(0);
        expect(
          await db
            .select({
              id: pendingAgentInputs.id,
              dispatchClaimedAt: pendingAgentInputs.dispatchClaimedAt,
              deliveryAttemptId: pendingAgentInputs.deliveryAttemptId,
            })
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.taskId, task.id)),
        ).toEqual([expect.objectContaining({ dispatchClaimedAt: null, deliveryAttemptId: null })]);
      } finally {
        setBeforeBrowserRuntimeDispatchForTests(undefined);
        uiWs?.terminate();
        runtimeWs?.terminate();
        await close();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each(["git-comment", "result-invalidated"] as const)(
    "dispatches queued %s input before the browser interrupt",
    async (notificationKind) => {
      const { db, pglite } = await createTestDatabase();
      const { port, close } = await startUiWsTestServer();
      let runtimeWs: WebSocket | undefined;
      let uiWs: WebSocket | undefined;
      try {
        const auth = await getAuth();
        const suffix = notificationKind.replace("-", "");
        const { headers, organizationId } = await signUpAndCreateOrganization({
          auth,
          email: `ui-${suffix}@example.com`,
          password: "password12345",
          handle: `ui${suffix}`,
          organizationHandle: `ui-${suffix}-org`,
        });
        const callerHeaders = new Headers(headers);
        const { createTRPCContext } = await import("@/server/trpc/context");
        const { appRouter } = await import("@/server/trpc/router");
        const caller = appRouter.createCaller(await createTRPCContext(callerHeaders));
        const project = must(
          await caller.projectRemotes.createForAccount({
            accountId: organizationId,
            slug: `ui-${suffix}-project`,
          }),
          "project",
        );
        const task = must(
          await caller.task.create({
            projectId: project.id,
            slug: `interrupt-${suffix}`,
            title: "T",
            content: "T",
          }),
          "task",
        );
        const [member] = await db
          .select({ userId: members.userId })
          .from(members)
          .where(eq(members.organizationId, organizationId))
          .limit(1);
        const [role] = await db.select({ id: roles.id }).from(roles).limit(1);
        if (!member || !role) throw new Error("fixture owner missing");

        const { runtimeId, apiKey } = await createTestRuntime(db, {
          accountId: organizationId,
          assigneeUserId: member.userId,
        });
        runtimeWs = new RuntimeWebSocket(`ws://127.0.0.1:${String(port)}/ws/runtime`);
        await new Promise<void>((resolve, reject) => {
          runtimeWs?.once("open", resolve);
          runtimeWs?.once("error", reject);
        });
        const commands: { type: string }[] = [];
        runtimeWs.on("message", (raw) => {
          const parsed = controlPlaneToRuntimeMessageSchema.safeParse(JSON.parse(wsRawToUtf8(raw)));
          if (!parsed.success) return;
          commands.push(parsed.data.command);
          runtimeWs?.send(
            JSON.stringify({
              v: RUNTIME_PROTOCOL_VERSION,
              kind: "commandAck",
              commandId: parsed.data.commandId,
              accepted: true,
            }),
          );
        });
        const connectionId = crypto.randomUUID();
        await admitRuntime(runtimeWs, {
          type: "Handshake",
          store: { encrypted: false, tokenKid: null },
          runtimeId,
          connectionId,
          apiKey,
          version: "test",
          capabilities: [],
          availableAdapters: [
            { id: "claude", name: "Claude", models: [{ efforts: [], id: "sonnet" }] },
          ],
        });
        await waitFor(
          async () => {
            const [runtime] = await db.select().from(runtimes).where(eq(runtimes.id, runtimeId));
            return runtime?.activeConnectionId === connectionId && isRuntimeConnected(runtimeId);
          },
          { timeout: 5_000, message: "runtime did not connect" },
        );

        const turnIncarnationId = crypto.randomUUID();
        const [agent] = await db
          .insert(agents)
          .values({
            taskId: task.id,
            runtimeId,
            roleId: role.id,
            state: "working",
            agentConfig: { type: "claude", model: "sonnet" },
            worktreePath: "",
            branchName: "",
            wireName: "coordinator",
            executionGeneration: 0,
            turnIncarnationId,
          })
          .returning({ id: agents.id });
        if (!agent) throw new Error("agent insert failed");
        const notificationId =
          notificationKind === "git-comment"
            ? `git-comment:${ulid()}`
            : `result-invalidated:${ulid()}`;
        await db.insert(pendingAgentInputs).values({
          id: ulid(),
          taskId: task.id,
          targetAgentId: agent.id,
          payload: "purpose-owned input",
          kind: "review_notice",
          notificationId,
        });

        // Task access stays unresolved until the interrupt is on the wire, so it
        // arrives before the server's message handler exists.
        const access = Promise.withResolvers<undefined>();
        accessFault.gate = access.promise;
        uiWs = new WebSocket(
          `ws://127.0.0.1:${String(port)}/ws/ui?taskId=${encodeURIComponent(task.id)}`,
          { headers: { Origin: resolvePublicOrigin(), Cookie: callerHeaders.get("cookie") ?? "" } },
        );
        await new Promise<void>((resolve, reject) => {
          uiWs?.once("open", resolve);
          uiWs?.once("error", reject);
        });
        const ui = uiWs;
        await new Promise<void>((resolve, reject) => {
          ui.send(
            JSON.stringify({ type: "interruptAgent", agentId: String(agent.id) }),
            (error) => {
              if (error) reject(error);
              else resolve();
            },
          );
        });
        // Let the server read the frame while task access is still pending.
        await new Promise((resolve) => setTimeout(resolve, 50));
        accessFault.gate = null;
        access.resolve(undefined);
        await waitFor(
          () => (commands.some((command) => command.type === "InterruptAgent") ? true : null),
          { timeout: 5_000, message: "browser interrupt was not sent" },
        );

        expect(commands.some((command) => command.type === "SendInput")).toBe(true);
        const [pending] = await db
          .select({
            notificationId: pendingAgentInputs.notificationId,
            dispatchClaimedAt: pendingAgentInputs.dispatchClaimedAt,
            deliveryAttemptId: pendingAgentInputs.deliveryAttemptId,
          })
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.targetAgentId, agent.id));
        expect(pending?.notificationId).toBe(notificationId);
        expect(pending?.dispatchClaimedAt).toBeInstanceOf(Date);
        expect(typeof pending?.deliveryAttemptId).toBe("string");
      } finally {
        accessFault.gate = null;
        uiWs?.terminate();
        runtimeWs?.terminate();
        await close();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("binds PTY cleanup to the captured registration and drops it locally after revocation", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close, settle } = await startUiWsTestServer();
    let runtimeWs: WebSocket | undefined;
    let uiWs: WebSocket | undefined;
    try {
      const auth = await getAuth();
      const { headers, organizationId } = await signUpAndCreateOrganization({
        auth,
        email: "ui-pty-owner@example.com",
        password: "password12345",
        handle: "uiptyowner",
        organizationHandle: "ui-pty-owner-org",
      });
      const callerHeaders = new Headers(headers);
      const { createTRPCContext } = await import("@/server/trpc/context");
      const { appRouter } = await import("@/server/trpc/router");
      const caller = appRouter.createCaller(await createTRPCContext(callerHeaders));
      const project = must(
        await caller.projectRemotes.createForAccount({
          accountId: organizationId,
          slug: "ui-pty-owner-project",
        }),
        "project",
      );
      const task = must(
        await caller.task.create({ projectId: project.id, slug: "pty", title: "T", content: "T" }),
        "task",
      );
      const [member] = await db
        .select({ userId: members.userId })
        .from(members)
        .where(eq(members.organizationId, organizationId))
        .limit(1);
      const [role] = await db.select({ id: roles.id }).from(roles).limit(1);
      if (!member || !role) throw new Error("fixture owner missing");
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId: organizationId,
        assigneeUserId: member.userId,
      });
      runtimeWs = new RuntimeWebSocket(`ws://127.0.0.1:${String(port)}/ws/runtime`);
      await new Promise<void>((resolve, reject) => {
        runtimeWs?.once("open", resolve);
        runtimeWs?.once("error", reject);
      });
      const commands: {
        type: string;
        agentId?: string;
        streamId?: string;
        expectedSpawnIncarnationId?: string;
      }[] = [];
      runtimeWs.on("message", (raw) => {
        const value = JSON.parse(wsRawToUtf8(raw)) as {
          kind?: string;
          commandId?: string;
          command?: {
            type: string;
            agentId?: string;
            streamId?: string;
            expectedSpawnIncarnationId?: string;
          };
        };
        if (value.kind !== "command" || !value.command || !value.commandId) return;
        commands.push(value.command);
        runtimeWs?.send(
          JSON.stringify({
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck",
            commandId: value.commandId,
            accepted: true,
          }),
        );
      });
      const connectionId = crypto.randomUUID();
      await admitRuntime(runtimeWs, {
        type: "Handshake",
        store: { encrypted: false, tokenKid: null },
        runtimeId,
        connectionId,
        apiKey,
        version: "test",
        capabilities: [],
        availableAdapters: [
          { id: "claude", name: "Claude", models: [{ efforts: [], id: "sonnet" }] },
        ],
      });
      await waitFor(
        async () => {
          const [runtime] = await db.select().from(runtimes).where(eq(runtimes.id, runtimeId));
          return runtime?.activeConnectionId === connectionId && isRuntimeConnected(runtimeId);
        },
        { timeout: 5_000, message: "runtime did not connect" },
      );
      const incarnations = [crypto.randomUUID(), crypto.randomUUID()] as const;
      const inserted = await db
        .insert(agents)
        .values(
          ["owner-a", "owner-b"].map((wireName, index) => ({
            taskId: task.id,
            runtimeId,
            roleId: role.id,
            state: "working" as const,
            agentConfig: { type: "claude" as const, model: "sonnet" },
            worktreePath: "",
            branchName: "",
            wireName,
            instanceIndex: index + 1,
            executionGeneration: 0,
            turnIncarnationId: incarnations[index],
          })),
        )
        .returning({ id: agents.id });
      const owner = must(inserted[0], "owner agent");
      const other = must(inserted[1], "other agent");

      uiWs = new WebSocket(
        `ws://127.0.0.1:${String(port)}/ws/ui?taskId=${encodeURIComponent(task.id)}`,
        { headers: { Origin: resolvePublicOrigin(), Cookie: callerHeaders.get("cookie") ?? "" } },
      );
      await new Promise<void>((resolve, reject) => {
        uiWs?.once("open", resolve);
        uiWs?.once("error", reject);
      });

      uiWs.send(JSON.stringify({ type: "ptyStreamStart", agentId: String(owner.id) }));
      await waitFor(() => commands.length === 1, {
        timeout: 5_000,
        message: "PTY start did not reach the runtime",
      });
      await waitFor(() => ptyStreamerEntriesForTests(task.id).length === 1, {
        timeout: 5_000,
        message: "PTY registration was not installed",
      });
      const registered = must(ptyStreamerEntriesForTests(task.id)[0], "registered PTY stream");
      const registeredStreamId = registered.entry.streamId;

      uiWs.send(JSON.stringify({ type: "ptyStreamStop", agentId: String(other.id) }));
      await settle();
      expect(commands).toHaveLength(1);

      const replacementStreamId = ulid();
      let replacementInstalled = false;
      setBeforeBrowserRuntimeDispatchForTests(() => {
        if (replacementInstalled) return Promise.resolve();
        expect(removePtyStreamer(task.id, registered.ws, registered.entry)).not.toBeNull();
        addPtyStreamer(
          task.id,
          registered.ws,
          {
            agentId: String(owner.id),
            runtimeId,
            executionGeneration: 0,
            turnIncarnationId: incarnations[0],
          },
          replacementStreamId,
        );
        replacementInstalled = true;
        return Promise.resolve();
      });
      uiWs.send(JSON.stringify({ type: "ptyStreamStop", agentId: String(owner.id) }));
      await waitFor(() => commands.length === 2, {
        timeout: 5_000,
        message: "exact PTY stop did not reach the runtime",
      });
      expect(commands).toHaveLength(2);
      expect(commands[1]).toMatchObject({
        type: "PtyStreamStop",
        agentId: String(owner.id),
        streamId: registeredStreamId,
        expectedSpawnIncarnationId: incarnations[0],
      });
      expect(replacementInstalled).toBe(true);
      expect(ptyStreamerEntriesForTests(task.id).map(({ entry }) => entry)).toEqual([
        {
          streamId: replacementStreamId,
          agentId: String(owner.id),
          runtimeId,
          executionGeneration: 0,
          turnIncarnationId: incarnations[0],
        },
      ]);

      await db
        .delete(members)
        .where(and(eq(members.organizationId, organizationId), eq(members.userId, member.userId)));
      const closed = new Promise<void>((resolve) =>
        uiWs?.once("close", () => {
          resolve();
        }),
      );
      uiWs.close();
      await closed;
      await waitFor(() => ptyStreamerEntriesForTests(task.id).length === 0, {
        timeout: 5_000,
        message: "revoked socket leaked its local PTY registration",
      });
      // The revoked member commands nothing: no second `PtyStreamStop` goes
      // out on their behalf. But the local delete just orphaned a stream id on
      // a runtime that is still connected, and the control plane's own
      // authority is what clears it — otherwise this agent streams `PtyOutput`
      // nobody reads for the rest of its life.
      await waitFor(() => commands.length === 3, {
        timeout: 5_000,
        message: "the orphaned stream was never dropped",
      });
      expect(commands.filter((command) => command.type === "PtyStreamStop")).toHaveLength(1);
      expect(commands[2]).toMatchObject({
        type: "PtyStreamStopAll",
        agentId: String(owner.id),
        expectedSpawnIncarnationId: incarnations[0],
      });
    } finally {
      setBeforeBrowserRuntimeDispatchForTests(undefined);
      uiWs?.terminate();
      runtimeWs?.terminate();
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("drops an orphan left by one viewer when a later viewer detaches cleanly", async () => {
    // Two viewers, and only the first one's stop fails. The heal at that moment
    // can do nothing: the second viewer is still watching, so the agent is not
    // orphaned yet. The second viewer's own detach then succeeds — and if the
    // heal were keyed on its delivery, the first viewer's id would stay on the
    // runtime, streaming, with nothing left to notice it.
    const { db, pglite } = await createTestDatabase();
    const { port, close } = await startUiWsTestServer();
    let runtimeWs: WebSocket | undefined;
    let uiA: WebSocket | undefined;
    let uiB: WebSocket | undefined;
    try {
      const auth = await getAuth();
      const { headers, organizationId } = await signUpAndCreateOrganization({
        auth,
        email: "ui-pty-two@example.com",
        password: "password12345",
        handle: "uiptytwo",
        organizationHandle: "ui-pty-two-org",
      });
      const callerHeaders = new Headers(headers);
      const { createTRPCContext } = await import("@/server/trpc/context");
      const { appRouter } = await import("@/server/trpc/router");
      const caller = appRouter.createCaller(await createTRPCContext(callerHeaders));
      const project = must(
        await caller.projectRemotes.createForAccount({
          accountId: organizationId,
          slug: "ui-pty-two-project",
        }),
        "project",
      );
      const task = must(
        await caller.task.create({
          projectId: project.id,
          slug: "pty-two",
          title: "T",
          content: "T",
        }),
        "task",
      );
      const [member] = await db
        .select({ userId: members.userId })
        .from(members)
        .where(eq(members.organizationId, organizationId))
        .limit(1);
      const [role] = await db.select({ id: roles.id }).from(roles).limit(1);
      if (!member || !role) throw new Error("fixture owner missing");
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId: organizationId,
        assigneeUserId: member.userId,
      });

      const commands: { type: string; agentId?: string; streamId?: string }[] = [];
      runtimeWs = new RuntimeWebSocket(`ws://127.0.0.1:${String(port)}/ws/runtime`);
      await new Promise<void>((resolve, reject) => {
        runtimeWs?.once("open", resolve);
        runtimeWs?.once("error", reject);
      });
      runtimeWs.on("message", (raw) => {
        const value = JSON.parse(wsRawToUtf8(raw)) as {
          kind?: string;
          commandId?: string;
          command?: { type: string; agentId?: string; streamId?: string };
        };
        if (value.kind !== "command" || !value.command || !value.commandId) return;
        commands.push(value.command);
        runtimeWs?.send(
          JSON.stringify({
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck",
            commandId: value.commandId,
            accepted: true,
          }),
        );
      });
      const connectionId = crypto.randomUUID();
      await admitRuntime(runtimeWs, {
        type: "Handshake",
        store: { encrypted: false, tokenKid: null },
        runtimeId,
        connectionId,
        apiKey,
        version: "test",
        capabilities: [],
        availableAdapters: [
          { id: "claude", name: "Claude", models: [{ efforts: [], id: "sonnet" }] },
        ],
      });
      await waitFor(
        async () => {
          const [runtime] = await db.select().from(runtimes).where(eq(runtimes.id, runtimeId));
          return runtime?.activeConnectionId === connectionId && isRuntimeConnected(runtimeId);
        },
        { timeout: 5_000, message: "runtime did not connect" },
      );

      const turnIncarnationId = crypto.randomUUID();
      const [inserted] = await db
        .insert(agents)
        .values({
          taskId: task.id,
          runtimeId,
          roleId: role.id,
          state: "working",
          agentConfig: { type: "claude", model: "sonnet" },
          worktreePath: "",
          branchName: "",
          wireName: "two-viewer-owner",
          instanceIndex: 1,
          executionGeneration: 0,
          turnIncarnationId,
        })
        .returning({ id: agents.id });
      const owner = must(inserted, "owner agent");

      const openViewer = async (): Promise<WebSocket> => {
        const ws = new WebSocket(
          `ws://127.0.0.1:${String(port)}/ws/ui?taskId=${encodeURIComponent(task.id)}`,
          { headers: { Origin: resolvePublicOrigin(), Cookie: callerHeaders.get("cookie") ?? "" } },
        );
        await new Promise<void>((resolve, reject) => {
          ws.once("open", resolve);
          ws.once("error", reject);
        });
        const before = ptyStreamerEntriesForTests(task.id).length;
        ws.send(JSON.stringify({ type: "ptyStreamStart", agentId: String(owner.id) }));
        await waitFor(() => ptyStreamerEntriesForTests(task.id).length === before + 1, {
          timeout: 5_000,
          message: "PTY registration was not installed",
        });
        return ws;
      };

      uiA = await openViewer();
      uiB = await openViewer();
      expect(commands.map((command) => command.type)).toEqual(["PtyStreamStart", "PtyStreamStart"]);

      // The first viewer's stop never reaches the runtime.
      let failNextDispatch = true;
      setBeforeBrowserRuntimeDispatchForTests(() => {
        if (!failNextDispatch) return Promise.resolve();
        failNextDispatch = false;
        return Promise.reject(new Error("dispatch refused for this test"));
      });
      uiA.send(JSON.stringify({ type: "ptyStreamStop", agentId: String(owner.id) }));
      await waitFor(() => ptyStreamerEntriesForTests(task.id).length === 1, {
        timeout: 5_000,
        message: "the first viewer kept its registration",
      });
      setBeforeBrowserRuntimeDispatchForTests(undefined);

      // Nothing reached the runtime, and nothing should: the second viewer is
      // still watching, so the agent is not orphaned yet.
      expect(commands.map((command) => command.type)).toEqual(["PtyStreamStart", "PtyStreamStart"]);

      // The second viewer leaves cleanly. Its own stop is delivered, and the
      // first viewer's id is still on the runtime.
      uiB.send(JSON.stringify({ type: "ptyStreamStop", agentId: String(owner.id) }));
      await waitFor(() => commands.some((command) => command.type === "PtyStreamStopAll"), {
        timeout: 5_000,
        message: "the earlier orphan survived the last viewer's clean detach",
      });
      expect(commands.map((command) => command.type)).toEqual([
        "PtyStreamStart",
        "PtyStreamStart",
        "PtyStreamStop",
        "PtyStreamStopAll",
      ]);
      expect(commands[3]).toMatchObject({
        type: "PtyStreamStopAll",
        agentId: String(owner.id),
      });
    } finally {
      setBeforeBrowserRuntimeDispatchForTests(undefined);
      uiA?.terminate();
      uiB?.terminate();
      runtimeWs?.terminate();
      await close();
      await destroyTestDatabase(pglite);
    }
  });
  it("drops a stream orphaned by an outage once the runtime reconnects", async () => {
    // The reported failure, end to end. The browser closes while the runtime's
    // command channel is down: `/ws/ui` unregisters locally, the
    // `PtyStreamStop` goes nowhere, and nothing can be dispatched at that
    // moment. The runtime's reconnect snapshot is the whole recovery.
    const { db, pglite } = await createTestDatabase();
    const { port, close } = await startUiWsTestServer();
    let firstRuntimeWs: WebSocket | undefined;
    let secondRuntimeWs: WebSocket | undefined;
    let uiWs: WebSocket | undefined;
    try {
      const auth = await getAuth();
      const { headers, organizationId } = await signUpAndCreateOrganization({
        auth,
        email: "ui-pty-outage@example.com",
        password: "password12345",
        handle: "uiptyoutage",
        organizationHandle: "ui-pty-outage-org",
      });
      const callerHeaders = new Headers(headers);
      const { createTRPCContext } = await import("@/server/trpc/context");
      const { appRouter } = await import("@/server/trpc/router");
      const caller = appRouter.createCaller(await createTRPCContext(callerHeaders));
      const project = must(
        await caller.projectRemotes.createForAccount({
          accountId: organizationId,
          slug: "ui-pty-outage-project",
        }),
        "project",
      );
      const task = must(
        await caller.task.create({
          projectId: project.id,
          slug: "pty-outage",
          title: "T",
          content: "T",
        }),
        "task",
      );
      const [member] = await db
        .select({ userId: members.userId })
        .from(members)
        .where(eq(members.organizationId, organizationId))
        .limit(1);
      const [role] = await db.select({ id: roles.id }).from(roles).limit(1);
      if (!member || !role) throw new Error("fixture owner missing");
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId: organizationId,
        assigneeUserId: member.userId,
      });

      const commands: { type: string; agentId?: string; streamId?: string }[] = [];
      const connectRuntime = async (): Promise<{ ws: WebSocket; connectionId: string }> => {
        const ws = new RuntimeWebSocket(`ws://127.0.0.1:${String(port)}/ws/runtime`);
        await new Promise<void>((resolve, reject) => {
          ws.once("open", resolve);
          ws.once("error", reject);
        });
        ws.on("message", (raw) => {
          const value = JSON.parse(wsRawToUtf8(raw)) as {
            kind?: string;
            commandId?: string;
            command?: { type: string; agentId?: string; streamId?: string };
          };
          if (value.kind !== "command" || !value.command || !value.commandId) return;
          commands.push(value.command);
          ws.send(
            JSON.stringify({
              v: RUNTIME_PROTOCOL_VERSION,
              kind: "commandAck",
              commandId: value.commandId,
              accepted: true,
            }),
          );
        });
        const connectionId = crypto.randomUUID();
        await admitRuntime(ws, {
          type: "Handshake",
          store: { encrypted: false, tokenKid: null },
          runtimeId,
          connectionId,
          apiKey,
          version: "test",
          capabilities: [],
          availableAdapters: [
            { id: "claude", name: "Claude", models: [{ efforts: [], id: "sonnet" }] },
          ],
        });
        await waitFor(
          async () => {
            const [runtime] = await db.select().from(runtimes).where(eq(runtimes.id, runtimeId));
            return runtime?.activeConnectionId === connectionId && isRuntimeConnected(runtimeId);
          },
          { timeout: 5_000, message: "runtime did not connect" },
        );
        return { ws, connectionId };
      };

      firstRuntimeWs = (await connectRuntime()).ws;
      const turnIncarnationId = crypto.randomUUID();
      const [agent] = await db
        .insert(agents)
        .values({
          taskId: task.id,
          runtimeId,
          roleId: role.id,
          state: "working",
          agentConfig: { type: "claude", model: "sonnet" },
          worktreePath: "",
          branchName: "",
          wireName: "outage-owner",
          instanceIndex: 1,
          executionGeneration: 0,
          turnIncarnationId,
        })
        .returning({ id: agents.id });
      const owner = must(agent, "owner agent");
      await seedAgentLifecycleProjection(db, owner.id);

      uiWs = new WebSocket(
        `ws://127.0.0.1:${String(port)}/ws/ui?taskId=${encodeURIComponent(task.id)}`,
        { headers: { Origin: resolvePublicOrigin(), Cookie: callerHeaders.get("cookie") ?? "" } },
      );
      await new Promise<void>((resolve, reject) => {
        uiWs?.once("open", resolve);
        uiWs?.once("error", reject);
      });
      uiWs.send(JSON.stringify({ type: "ptyStreamStart", agentId: String(owner.id) }));
      await waitFor(() => ptyStreamerEntriesForTests(task.id).length === 1, {
        timeout: 5_000,
        message: "PTY registration was not installed",
      });
      expect(commands.map((command) => command.type)).toEqual(["PtyStreamStart"]);

      // The outage. The stop has nowhere to go from here.
      firstRuntimeWs.terminate();
      await waitFor(() => !isRuntimeConnected(runtimeId), {
        timeout: 5_000,
        message: "runtime socket stayed connected",
      });

      const closed = new Promise<void>((resolve) =>
        uiWs?.once("close", () => {
          resolve();
        }),
      );
      uiWs.close();
      await closed;
      await waitFor(() => ptyStreamerEntriesForTests(task.id).length === 0, {
        timeout: 5_000,
        message: "closed socket leaked its local PTY registration",
      });

      // Reconnecting alone changes nothing: the heal runs off the snapshot.
      const second = await connectRuntime();
      secondRuntimeWs = second.ws;
      expect(commands.map((command) => command.type)).toEqual(["PtyStreamStart"]);

      secondRuntimeWs.send(
        JSON.stringify(
          signalEnvelope(
            activeAgentsSignal(
              [
                {
                  agentId: String(owner.id),
                  state: "working",
                  pid: 4242,
                  worktreePath: "/w",
                  spawnIncarnationId: turnIncarnationId,
                },
              ],
              second.connectionId,
            ),
          ),
        ),
      );

      await waitFor(() => commands.some((command) => command.type === "PtyStreamStopAll"), {
        timeout: 5_000,
        message: "the orphaned stream survived the reconnect snapshot",
      });
      expect(commands.filter((command) => command.type === "PtyStreamStopAll")).toEqual([
        expect.objectContaining({ type: "PtyStreamStopAll", agentId: String(owner.id) }),
      ]);
    } finally {
      uiWs?.terminate();
      firstRuntimeWs?.terminate();
      secondRuntimeWs?.terminate();
      await close();
      await destroyTestDatabase(pglite);
    }
  });
  it("fans out PTY output only from the registered agent execution and runtime session", async () => {
    const { db, pglite } = await createTestDatabase();
    const handledPtyData: string[] = [];
    const { port, close, settle } = await startUiWsTestServer({
      observeSignal: (signal) => {
        if (signal.type === "PtyOutput") handledPtyData.push(signal.data);
      },
    });
    const runtimeSockets: WebSocket[] = [];
    let uiWs: WebSocket | undefined;
    try {
      const { headers, organizationId } = await signUpAndCreateOrganization({
        auth: await getAuth(),
        email: "ui-pty-output@example.com",
        password: "password12345",
        handle: "uiptyoutput",
        organizationHandle: "ui-pty-output-org",
      });
      const callerHeaders = new Headers(headers);
      const { createTRPCContext } = await import("@/server/trpc/context");
      const { appRouter } = await import("@/server/trpc/router");
      const caller = appRouter.createCaller(await createTRPCContext(callerHeaders));
      const project = must(
        await caller.projectRemotes.createForAccount({
          accountId: organizationId,
          slug: "ui-pty-output-project",
        }),
        "project",
      );
      const task = must(
        await caller.task.create({
          projectId: project.id,
          slug: "pty-output",
          title: "PTY output",
          content: "PTY output",
        }),
        "task",
      );
      const member = must(
        (
          await db
            .select({ userId: members.userId })
            .from(members)
            .where(eq(members.organizationId, organizationId))
            .limit(1)
        )[0],
        "fixture owner",
      );
      const role = must(
        (
          await db
            .select({ id: roles.id })
            .from(roles)
            .where(eq(roles.projectId, project.id))
            .limit(1)
        )[0],
        "fixture role",
      );
      const runtimeA = await createTestRuntime(db, {
        accountId: organizationId,
        assigneeUserId: member.userId,
        name: "PTY owner runtime",
      });
      const runtimeB = await createTestRuntime(db, {
        accountId: organizationId,
        assigneeUserId: member.userId,
        name: "spoofing runtime",
      });

      const connectRuntime = async (runtimeId: string, apiKey: string) => {
        const ws = new RuntimeWebSocket(`ws://127.0.0.1:${String(port)}/ws/runtime`);
        runtimeSockets.push(ws);
        await new Promise<void>((resolve, reject) => {
          ws.once("open", resolve);
          ws.once("error", reject);
        });
        ws.on("message", (raw) => {
          const value = JSON.parse(wsRawToUtf8(raw)) as {
            kind?: string;
            commandId?: string;
          };
          if (value.kind !== "command" || !value.commandId) return;
          ws.send(
            JSON.stringify({
              v: RUNTIME_PROTOCOL_VERSION,
              kind: "commandAck",
              commandId: value.commandId,
              accepted: true,
            }),
          );
        });
        const connectionId = crypto.randomUUID();
        await admitRuntime(ws, {
          type: "Handshake",
          store: { encrypted: false, tokenKid: null },
          runtimeId,
          connectionId,
          apiKey,
          version: "test",
          capabilities: [],
          availableAdapters: [
            { id: "claude", name: "Claude", models: [{ efforts: [], id: "sonnet" }] },
          ],
        });
        await waitFor(
          async () =>
            (await db.select().from(runtimes).where(eq(runtimes.id, runtimeId)).limit(1))[0]
              ?.activeConnectionId === connectionId,
          { timeout: 5_000, message: `runtime ${runtimeId} did not connect` },
        );
        return ws;
      };

      const runtimeAWs = await connectRuntime(runtimeA.runtimeId, runtimeA.apiKey);
      const runtimeBWs = await connectRuntime(runtimeB.runtimeId, runtimeB.apiKey);
      const executionGeneration = 4;
      const turnIncarnationId = crypto.randomUUID();
      const [agent] = await db
        .insert(agents)
        .values({
          taskId: task.id,
          runtimeId: runtimeA.runtimeId,
          roleId: role.id,
          state: "working",
          agentConfig: { type: "claude", model: "sonnet" },
          worktreePath: "",
          branchName: "",
          wireName: "pty-output-owner",
          instanceIndex: 1,
          executionGeneration,
          turnIncarnationId,
        })
        .returning({ id: agents.id });
      if (!agent) throw new Error("agent insert failed");

      uiWs = new WebSocket(
        `ws://127.0.0.1:${String(port)}/ws/ui?taskId=${encodeURIComponent(task.id)}`,
        { headers: { Origin: resolvePublicOrigin(), Cookie: callerHeaders.get("cookie") ?? "" } },
      );
      const uiMessages: string[] = [];
      uiWs.on("message", (raw) => uiMessages.push(wsRawToUtf8(raw)));
      await new Promise<void>((resolve, reject) => {
        uiWs?.once("open", resolve);
        uiWs?.once("error", reject);
      });
      uiWs.send(JSON.stringify({ type: "ptyStreamStart", agentId: String(agent.id) }));
      await waitFor(() => ptyStreamerEntriesForTests(task.id).length === 1, {
        timeout: 5_000,
        message: "PTY registration was not installed",
      });
      expect(ptyStreamerEntriesForTests(task.id)[0]?.entry).toMatchObject({
        agentId: String(agent.id),
        runtimeId: runtimeA.runtimeId,
        executionGeneration,
        turnIncarnationId,
      });
      await settle();
      uiMessages.length = 0;

      runtimeAWs.send(
        JSON.stringify(
          signalEnvelope({
            type: "PtyOutput",
            agentId: String(agent.id),
            executionGeneration,
            spawnIncarnationId: turnIncarnationId,
            data: "authorized",
          }),
        ),
      );
      await waitFor(() => uiMessages.length === 1, {
        timeout: 5_000,
        message: "authorized PTY output did not arrive",
      });
      expect(uiMessages).toEqual([
        JSON.stringify({ type: "PtyOutput", agentId: String(agent.id), data: "authorized" }),
      ]);

      uiMessages.length = 0;
      runtimeAWs.send(
        JSON.stringify(
          signalEnvelope({
            type: "PtyOutput",
            agentId: String(agent.id),
            executionGeneration: executionGeneration - 1,
            spawnIncarnationId: turnIncarnationId,
            data: "delayed old generation",
          }),
        ),
      );
      // A respawn that resumes the session keeps the execution generation and
      // mints a fresh incarnation. That is the case the generation compare
      // alone cannot see, so the replacement process's output must not reach a
      // stream registered against the incarnation it replaced.
      runtimeAWs.send(
        JSON.stringify(
          signalEnvelope({
            type: "PtyOutput",
            agentId: String(agent.id),
            executionGeneration,
            spawnIncarnationId: crypto.randomUUID(),
            data: "replacement incarnation",
          }),
        ),
      );
      // An unstamped chunk fails closed: a runtime too old to name its
      // incarnation cannot be streamed from at all.
      runtimeAWs.send(
        JSON.stringify(
          signalEnvelope({
            type: "PtyOutput",
            agentId: String(agent.id),
            executionGeneration,
            data: "unstamped",
          }),
        ),
      );
      runtimeAWs.send(
        JSON.stringify(
          signalEnvelope({
            type: "PtyOutput",
            agentId: String(agent.id),
            executionGeneration,
            spawnIncarnationId: turnIncarnationId,
            data: "authorized after stale output",
          }),
        ),
      );
      await waitFor(() => uiMessages.length === 1, {
        timeout: 5_000,
        message: "authorized PTY output after stale output did not arrive",
      });
      expect(uiMessages).toEqual([
        JSON.stringify({
          type: "PtyOutput",
          agentId: String(agent.id),
          data: "authorized after stale output",
        }),
      ]);

      uiMessages.length = 0;
      handledPtyData.length = 0;
      runtimeBWs.send(
        JSON.stringify(
          signalEnvelope({
            type: "PtyOutput",
            agentId: String(agent.id),
            executionGeneration,
            spawnIncarnationId: turnIncarnationId,
            data: "cross-runtime spoof",
          }),
        ),
      );
      // The barrier must sit on the SAME lane as the frame under test. PTY
      // handling is serialized per socket but runs independently of the durable
      // chain, so an ACK for a durable signal would prove nothing about the
      // spoof: observing this second chunk means the spoof's handler already
      // resolved, and delivered nothing.
      runtimeBWs.send(
        JSON.stringify(
          signalEnvelope({
            type: "PtyOutput",
            agentId: String(agent.id),
            executionGeneration,
            spawnIncarnationId: turnIncarnationId,
            data: "cross-runtime spoof barrier",
          }),
        ),
      );
      await waitFor(() => handledPtyData.includes("cross-runtime spoof barrier"), {
        timeout: 5_000,
        message: "the spoofing runtime's PTY lane never reached the barrier chunk",
      });
      expect(handledPtyData).toEqual(["cross-runtime spoof", "cross-runtime spoof barrier"]);
      expect(uiMessages).toEqual([]);
    } finally {
      uiWs?.terminate();
      for (const socket of runtimeSockets) socket.terminate();
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("closes when unauthenticated", async () => {
    const { pglite } = await createTestDatabase();
    const { port, close } = await startUiWsTestServer();
    try {
      const ws = new WebSocket(`ws://127.0.0.1:${String(port)}/ws/ui?taskId=any`, {
        headers: { Origin: resolvePublicOrigin() },
      });
      const code = await new Promise<number>((resolve, reject) => {
        const t = setTimeout(() => {
          reject(new Error("close timeout"));
        }, 5000);
        ws.once("close", (c) => {
          clearTimeout(t);
          resolve(c);
        });
        ws.once("error", (e) => {
          clearTimeout(t);
          reject(e);
        });
      });
      expect(code).toBe(1008);
    } finally {
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("sends snapshot and live events; catch-up respects after=", async () => {
    const { pglite } = await createTestDatabase();
    const { port, close } = await startUiWsTestServer();
    try {
      const auth = await getAuth();
      const { headers, organizationId } = await signUpAndCreateOrganization({
        auth,
        email: "ui@example.com",
        password: "password12345",
        handle: "uiuser",
        organizationHandle: "ui-org",
      });

      const callerHeaders = new Headers(headers);
      const { createTRPCContext } = await import("@/server/trpc/context");
      const { appRouter } = await import("@/server/trpc/router");
      const ctx = await createTRPCContext(callerHeaders);
      const caller = appRouter.createCaller(ctx);

      const project = must(
        await caller.projectRemotes.createForAccount({
          accountId: organizationId,
          slug: "ui-proj",
        }),
        "project",
      );
      const task = must(
        await caller.task.create({
          projectId: project.id,
          slug: "t",
          title: "T",
          content: "T",
        }),
        "task",
      );

      const db = getDb();
      await appendTaskEvent(db, {
        taskId: task.id,
        agentId: null,
        eventType: "UserChat",
        source: "system",
        payload: { type: "UserChat", userId: "system", text: "one" },
      });
      const rows = await db
        .select()
        .from(events)
        .where(eq(events.taskId, task.id))
        .orderBy(asc(events.id));
      const firstRow = rows.find((r) => r.eventType === "UserChat");
      if (!firstRow) {
        throw new Error("expected UserChat");
      }

      const cookie = callerHeaders.get("cookie") ?? "";
      // `verbose=1` explicitly: the socket defaults to concise, which would
      // drop the `live_ping` tool call this test asserts on. The subject here
      // is catch-up and live delivery, not the verbosity filter — that has its
      // own spec in `ui-ws-verbosity.test.ts`.
      const urlSnap = `ws://127.0.0.1:${String(port)}/ws/ui?verbose=1&taskId=${encodeURIComponent(task.id)}`;
      const ws1 = new WebSocket(urlSnap, {
        headers: { Origin: resolvePublicOrigin(), Cookie: cookie },
      });

      // The catch-up batch, then the replay marker.
      const firstMessages = collectNextMessages(ws1, 2, 5000);
      await new Promise<void>((resolve, reject) => {
        ws1.once("open", () => {
          resolve();
        });
        ws1.once("error", reject);
      });

      const snapshot = await firstMessages;
      expect(isUiReplayComplete(JSON.parse(snapshot[1] ?? "{}") as JsonValue)).toBe(true);
      const initial = must(wireEventsFromFrames(snapshot)[0], "first catch-up event");
      expect(initial.eventType).toBe("UserChat");

      await appendTaskEvent(db, {
        taskId: task.id,
        agentId: null,
        eventType: "McpToolCall",
        source: "system",
        payload: { type: "McpToolCall", tool: "live_ping", args: "{}" },
      });
      const live = await collectNextMessages(ws1, 1, 5000);
      const liveEv = uiEventWireSchema.parse(JSON.parse(live[0] ?? "{}"));
      expect(liveEv.eventType).toBe("McpToolCall");
      ws1.close();

      const urlCatchup = `ws://127.0.0.1:${String(port)}/ws/ui?verbose=1&taskId=${encodeURIComponent(task.id)}&after=${encodeURIComponent(firstRow.id)}`;
      const ws2 = new WebSocket(urlCatchup, {
        headers: { Origin: resolvePublicOrigin(), Cookie: cookie },
      });
      const catchupP = collectNextMessages(ws2, 2, 5000);
      await new Promise<void>((resolve, reject) => {
        ws2.once("open", () => {
          resolve();
        });
        ws2.once("error", reject);
      });
      const catchup = await catchupP;
      expect(isUiReplayComplete(JSON.parse(catchup[1] ?? "{}") as JsonValue)).toBe(true);
      const c0 = must(wireEventsFromFrames(catchup)[0], "first resumed event");
      expect(c0.eventType).toBe("McpToolCall");
      ws2.close();
    } finally {
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("replays only the newest WorktreeChanged/ContextLength/TokenUsage per agent", async () => {
    const { pglite } = await createTestDatabase();
    const { port, close, settle } = await startUiWsTestServer();
    try {
      const fx = await seedCatchUpFixture(port, "1");
      const db = getDb();
      const { agentA, agentB, taskId } = fx;

      // Interleaved so a bug that keeps "the last N rows" instead of "the last
      // row per (type, agent)" cannot pass by accident.
      for (const ev of [
        worktreeChanged(agentA, "a-old-1.ts"),
        contextLength(agentA, 100),
        worktreeChanged(agentB, "b-old.ts"),
        tokenUsage(agentA, 10),
        userChat("keep me 1"),
        worktreeChanged(agentA, "a-old-2.ts"),
        contextLength(agentA, 200),
        worktreeChanged(agentB, "b-newest.ts"),
        tokenUsage(agentA, 20),
        userChat("keep me 2"),
        worktreeChanged(agentA, "a-newest.ts"),
        contextLength(agentA, 300),
        tokenUsage(agentA, 30),
      ]) {
        await appendTaskEvent(db, { taskId, ...ev });
      }

      const frames = await catchUpFrames(
        port,
        settle,
        fx.cookie,
        `taskId=${encodeURIComponent(taskId)}`,
      );
      const wire = wireEventsFromFrames(frames);
      const ofType = (t: string) => wire.filter((e) => e.eventType === t);

      // Exactly one WorktreeChanged per agent — the newest one.
      const wt = ofType("WorktreeChanged");
      expect(wt).toHaveLength(2);
      expect(
        wt.map((e) =>
          e.payload.type === "WorktreeChanged" ? e.payload.changedFiles[0]?.path : null,
        ),
      ).toEqual(["b-newest.ts", "a-newest.ts"]);

      // Gauges collapse to their newest value.
      const ctx = ofType("ContextLength");
      expect(ctx).toHaveLength(1);
      expect(ctx[0]?.payload.type === "ContextLength" ? ctx[0].payload.tokensUsed : null).toBe(
        "300",
      );
      const usage = ofType("TokenUsage");
      expect(usage).toHaveLength(1);
      expect(usage[0]?.payload.type === "TokenUsage" ? usage[0].payload.inputTokens : null).toBe(
        "30",
      );

      // Non-collapsible types are untouched, and the replay stays id-ascending.
      expect(ofType("UserChat")).toHaveLength(2);
      const ids = wire.map((e) => e.id);
      expect([...ids].sort()).toEqual(ids);
    } finally {
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("collapses working AgentStateChanged per agent and keeps every other state", async () => {
    const { pglite } = await createTestDatabase();
    const { port, close, settle } = await startUiWsTestServer();
    try {
      const fx = await seedCatchUpFixture(port, "as1");
      const db = getDb();
      const { agentA, agentB, taskId } = fx;

      for (const ev of [
        agentStateChanged(agentA, { newState: "starting" }),
        agentStateChanged(agentA, { newState: "working" }),
        agentStateChanged(agentB, { newState: "working" }),
        agentStateChanged(agentA, { newState: "working" }),
        agentStateChanged(agentA, { newState: "idle" }),
        agentStateChanged(agentA, { newState: "working" }),
        agentStateChanged(agentB, { newState: "working" }),
        agentStateChanged(agentA, { newState: "working" }),
      ]) {
        await appendTaskEvent(db, { taskId, ...ev });
      }

      const frames = await catchUpFrames(
        port,
        settle,
        fx.cookie,
        `taskId=${encodeURIComponent(taskId)}`,
      );
      const wire = wireEventsFromFrames(frames);
      const states = wire.filter((e) => e.eventType === "AgentStateChanged");
      const seen = states.map((e) =>
        e.payload.type === "AgentStateChanged"
          ? `${e.payload.agentId}:${e.payload.newState}`
          : null,
      );

      // Six `working` rows in, the first and newest per agent out (none carries
      // an activity, so the first is the retraction a held tool would key on).
      // `agentA`'s middle rows collapse, and `starting` and `idle` both
      // survive, so the collapse cannot be reading the type alone.
      expect(seen).toEqual([
        `${String(agentA)}:starting`,
        `${String(agentA)}:working`,
        `${String(agentB)}:working`,
        `${String(agentA)}:idle`,
        `${String(agentB)}:working`,
        `${String(agentA)}:working`,
      ]);
      const ids = wire.map((e) => e.id);
      expect([...ids].sort()).toEqual(ids);
    } finally {
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("a resumed replay folds to the same working snapshot as continuous delivery", async () => {
    const { pglite } = await createTestDatabase();
    const { port, close, settle } = await startUiWsTestServer();
    try {
      const db = getDb();
      type Step = (
        agentId: number,
      ) => Parameters<typeof appendTaskEvent>[1] extends infer O ? Omit<O, "taskId"> : never;
      const tool =
        (detail: string): Step =>
        (agentId) =>
          agentStateChanged(agentId, {
            newState: "working",
            activity: { type: "tool_call", detail },
          });
      const bare: Step = (agentId) => agentStateChanged(agentId, { newState: "working" });
      const idle: Step = (agentId) => agentStateChanged(agentId, { newState: "idle" });
      const delta =
        (responseId: number): Step =>
        (agentId) => ({
          agentId,
          eventType: "AgentResponseDelta",
          source: "runtime" as const,
          payload: {
            type: "AgentResponseDelta" as const,
            agentId: String(agentId),
            responseId,
            delta: "thinking",
          },
        });
      const message =
        (responseId: number): Step =>
        (agentId) => ({
          agentId,
          eventType: "AgentMessage",
          source: "runtime" as const,
          payload: {
            type: "AgentMessage" as const,
            agentId: String(agentId),
            responseId,
            text: "done",
          },
        });

      // `heldKey`/`heldSince` index into `range`; `replayedWorking` lists the
      // `range` indexes of the `working` rows the replay must carry.
      const cases: {
        name: string;
        prefix: Step[];
        range: Step[];
        heldKey: number | null;
        heldSince?: number;
        replayedWorking?: number[];
      }[] = [
        {
          // The prefix holds a retracted tool; a newer tool above the cursor
          // must replace it.
          name: "newer tool above the cursor",
          prefix: [tool("Read"), bare],
          range: [tool("Bash"), bare, bare, bare],
          heldKey: 1,
          heldSince: 0,
          replayedWorking: [0, 1, 3],
        },
        {
          name: "cursor right after a tool",
          prefix: [tool("Bash")],
          range: [bare, bare, bare],
          heldKey: 0,
          replayedWorking: [0, 2],
        },
        {
          name: "surviving delta clears the hold",
          prefix: [bare],
          range: [tool("Bash"), bare, delta(1), bare, bare],
          heldKey: null,
        },
        {
          name: "idle clears the hold",
          prefix: [bare],
          range: [tool("Bash"), bare, idle, bare, bare],
          heldKey: null,
        },
        {
          // The finalized delta is stripped on both sides, and the message
          // deliberately does not clear the fold.
          name: "finalized delta keeps the hold",
          prefix: [bare],
          range: [tool("Bash"), bare, delta(2), message(2), bare, bare],
          heldKey: 1,
          heldSince: 0,
        },
      ];

      for (const [index, c] of cases.entries()) {
        const fx = await seedCatchUpFixture(port, `wp${String(index)}`);
        const append = async (step: Step) =>
          must(await appendTaskEvent(db, { taskId: fx.taskId, ...step(fx.agentA) }), c.name);
        const prefixRows: (typeof events.$inferSelect)[] = [];
        for (const step of c.prefix) prefixRows.push(await append(step));
        const rangeRows: (typeof events.$inferSelect)[] = [];
        for (const step of c.range) rangeRows.push(await append(step));
        const cursor = must(prefixRows.at(-1), c.name).id;

        const frames = await catchUpFrames(
          port,
          settle,
          fx.cookie,
          `taskId=${encodeURIComponent(fx.taskId)}&after=${encodeURIComponent(cursor)}`,
        );
        const replayed = wireEventsFromFrames(frames);
        const all = (
          await db.select().from(events).where(eq(events.taskId, fx.taskId)).orderBy(asc(events.id))
        ).flatMap((row) => uiEventWireFromRowOrNull(row) ?? []);

        // The baseline is the continuous client: every row, through the same
        // delta projection the journal applies. Only working-row collapse
        // differs between the two sides.
        const continuous = latestWorkingActivityFromUiEvents(
          stripSupersededDeltasFromWireEvents(all),
          fx.agentA,
        );
        const resumedEvents = [...all.filter((e) => e.id <= cursor), ...replayed].sort((a, b) =>
          a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
        );
        const resumed = latestWorkingActivityFromUiEvents(
          stripSupersededDeltasFromWireEvents(resumedEvents),
          fx.agentA,
        );

        expect(resumed, c.name).toEqual(continuous);
        expect(displayedWorkingActivity(resumed, null), c.name).toEqual(
          displayedWorkingActivity(continuous, null),
        );
        expect(displayedWorkingActivity(resumed, resumed?.held?.key ?? null), c.name).toEqual(
          displayedWorkingActivity(continuous, continuous?.held?.key ?? null),
        );

        const newest = must(rangeRows.at(-1), c.name);
        expect(continuous?.since, c.name).toBe(newest.createdAt.toISOString());
        if (c.heldKey === null) {
          expect(continuous?.held, c.name).toBeUndefined();
        } else {
          expect(continuous?.held?.key, c.name).toBe(must(rangeRows[c.heldKey], c.name).id);
        }
        if (c.heldSince !== undefined) {
          expect(continuous?.held?.since, c.name).toBe(
            must(rangeRows[c.heldSince], c.name).createdAt.toISOString(),
          );
        }
        if (c.replayedWorking) {
          const working = replayed
            .filter(
              (e) =>
                e.payload.type === "AgentStateChanged" &&
                e.payload.newState === "working" &&
                e.agentId === fx.agentA,
            )
            .map((e) => e.id);
          expect(working, c.name).toEqual(
            c.replayedWorking.map((i) => must(rangeRows[i], c.name).id),
          );
        }
      }
    } finally {
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps every errored AgentStateChanged so past error rails survive a reload", async () => {
    const { pglite } = await createTestDatabase();
    const { port, close, settle } = await startUiWsTestServer();
    try {
      const fx = await seedCatchUpFixture(port, "as2");
      const db = getDb();
      const { agentA, taskId } = fx;

      // `chat-transcript-events.ts` renders a permanent error rail row for every
      // one of these. Collapsing them — even newest-per-state — silently erases
      // the history of a task that failed twice.
      for (const ev of [
        agentStateChanged(agentA, { newState: "errored", errorType: "quota_exceeded" }),
        agentStateChanged(agentA, { newState: "working" }),
        agentStateChanged(agentA, { newState: "errored", errorType: "provider_error" }),
        agentStateChanged(agentA, { newState: "working" }),
      ]) {
        await appendTaskEvent(db, { taskId, ...ev });
      }

      const frames = await catchUpFrames(
        port,
        settle,
        fx.cookie,
        `taskId=${encodeURIComponent(taskId)}`,
      );
      const wire = wireEventsFromFrames(frames);
      const errored = wire.filter(
        (e) => e.payload.type === "AgentStateChanged" && e.payload.newState === "errored",
      );
      expect(errored).toHaveLength(2);
      expect(
        errored.map((e) => (e.payload.type === "AgentStateChanged" ? e.payload.errorType : null)),
      ).toEqual(["quota_exceeded", "provider_error"]);
    } finally {
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("negotiates feedback binding for mixed replay batches, HTTP warm-up and live sockets", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close, settle } = await startUiWsTestServer();
    const sockets: WebSocket[] = [];
    try {
      const { taskId, agentA, cookie } = await seedCatchUpFixture(port, "survey");
      const identity = { executionGeneration: 1, spawnIncarnationId: crypto.randomUUID() };
      const options = [{ key: "3", label: "Good" }];
      const survey = {
        type: "FeedbackRequested" as const,
        agentId: String(agentA),
        question: "Rate?",
        options: JSON.stringify(options),
      };
      const append = async () => {
        await appendTaskEvent(db, {
          taskId,
          agentId: agentA,
          eventType: "FeedbackRequested",
          source: "runtime",
          payload: {
            type: survey.type,
            agentId: survey.agentId,
            ...identity,
            request: { question: survey.question, options },
          },
        });
        await appendTaskEvent(db, { taskId, ...userChat("sibling row") });
      };
      await append();
      const { GET } = await import("@/app/api/task-events/[taskId]/route");
      const viewers = [];
      for (const binding of ["", "&boundFeedback=1"]) {
        const expected = binding ? { ...survey, ...identity } : survey;
        const check = (frames: string[]) => {
          const events = rawEventsFromFrames(frames)
            .filter((raw) => !isJsonObject(raw) || raw.type !== "TaskEntityChanged")
            .map((raw) => uiEventWireSchema.parse(raw));
          expect(events.find((e) => e.payload.type === "FeedbackRequested")?.payload).toStrictEqual(
            expected,
          );
          expect(
            events.some((e) => e.payload.type === "UserChat" && e.payload.text === "sibling row"),
          ).toBe(true);
        };
        const res = await GET(
          new Request(`http://localhost/api/task-events/${taskId}?verbose=1${binding}`, {
            headers: { cookie },
          }),
          { params: Promise.resolve({ taskId }) },
        );
        check([await res.text()]);
        const ws = new WebSocket(
          `ws://127.0.0.1:${String(port)}/ws/ui?taskId=${encodeURIComponent(taskId)}${binding}`,
          { headers: { Origin: resolvePublicOrigin(), Cookie: cookie } },
        );
        sockets.push(ws);
        const replay = recordFrames(ws);
        await new Promise<void>((resolve, reject) => {
          ws.once("open", resolve);
          ws.once("error", reject);
        });
        await settle();
        check(replay());
        viewers.push({ check, live: recordFrames(ws) });
      }
      await append();
      await settle();
      for (const { check, live } of viewers) check(live());
    } finally {
      for (const ws of sockets) ws.close();
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("sends rowTarget only to clients that negotiated it, on every journal transport", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close, settle } = await startUiWsTestServer();
    const sockets: WebSocket[] = [];
    try {
      const { taskId, agentA, cookie } = await seedCatchUpFixture(port, "rowtargets");
      const rowTarget = { ref: "unc://p/artifact/1" };
      const append = async () => {
        await appendTaskEvent(db, {
          taskId,
          agentId: agentA,
          eventType: "McpToolCall",
          source: "agent",
          payload: { type: "McpToolCall", tool: "present_file", args: "{}", rowTarget },
        });
        await appendTaskEvent(db, { taskId, ...userChat("sibling row") });
      };
      await append();
      const { GET } = await import("@/app/api/task-events/[taskId]/route");
      const viewers = [];
      for (const params of ["", "&boundFeedback=1&crossTaskKinds=1", "&rowTargets=1"]) {
        const call = { type: "McpToolCall", tool: "present_file", args: "{}" };
        const expected = params.includes("rowTargets") ? { ...call, rowTarget } : call;
        const check = (frames: string[]) => {
          const received = wireEventsFromFrames(frames);
          expect(
            received.flatMap(({ payload }) => (payload.type === "McpToolCall" ? [payload] : [])),
          ).toStrictEqual([expected]);
          expect(received.some(({ payload }) => payload.type === "UserChat")).toBe(true);
        };
        const res = await GET(
          new Request(`http://localhost/api/task-events/${taskId}?verbose=1${params}`, {
            headers: { cookie },
          }),
          { params: Promise.resolve({ taskId }) },
        );
        check([await res.text()]);
        const ws = new WebSocket(
          `ws://127.0.0.1:${String(port)}/ws/ui?taskId=${encodeURIComponent(taskId)}&verbose=1${params}`,
          { headers: { Origin: resolvePublicOrigin(), Cookie: cookie } },
        );
        sockets.push(ws);
        const replay = recordFrames(ws);
        await new Promise<void>((resolve, reject) => {
          ws.once("open", resolve);
          ws.once("error", reject);
        });
        await settle();
        check(replay());
        viewers.push({ check, live: recordFrames(ws) });
      }
      await append();
      await settle();
      for (const { check, live } of viewers) check(live());
    } finally {
      for (const ws of sockets) ws.close();
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("negotiates cross-task kinds on HTTP warm-up, replay and live sockets and echoes the applied capabilities", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close, settle } = await startUiWsTestServer();
    const sockets: WebSocket[] = [];
    try {
      const { taskId, agentA, cookie } = await seedCatchUpFixture(port, "crosstask");
      const append = async (body: string) => {
        await appendTaskEvent(db, {
          taskId,
          agentId: agentA,
          eventType: "SystemInput",
          source: "system",
          payload: {
            type: "SystemInput",
            kind: "cross_task_answer",
            text: body,
            senderWire: "child #2",
            todoSeq: 1,
            body,
            peerProjectId: "linked-project",
          },
        });
        await appendTaskEvent(db, { taskId, ...userChat(`sibling of ${body}`) });
      };
      const kinds = (frames: string[]) =>
        wireEventsFromFrames(frames).flatMap((event) =>
          event.payload.type === "SystemInput"
            ? [event.payload.kind]
            : event.payload.type === "UserChat"
              ? ["chat"]
              : [],
        );
      await append("replayed");
      const { GET } = await import("@/app/api/task-events/[taskId]/route");
      const viewers = [];
      for (const [params, applied] of [
        ["", []],
        ["&boundFeedback=1", ["boundFeedback"]],
        ["&boundFeedback=1&crossTaskKinds=1", ["boundFeedback", "crossTaskKinds"]],
      ] as const) {
        const expected = (applied as readonly string[]).includes("crossTaskKinds")
          ? ["cross_task_answer", "chat"]
          : ["chat"];
        const res = await GET(
          new Request(`http://localhost/api/task-events/${taskId}?verbose=0${params}`, {
            headers: { cookie },
          }),
          { params: Promise.resolve({ taskId }) },
        );
        expect(res.headers.get(UI_WIRE_CAPABILITIES_HEADER)).toBe(applied.join(","));
        expect(kinds([await res.text()])).toEqual(expected);
        const ws = new WebSocket(
          `ws://127.0.0.1:${String(port)}/ws/ui?taskId=${encodeURIComponent(taskId)}&verbose=0${params}`,
          { headers: { Origin: resolvePublicOrigin(), Cookie: cookie } },
        );
        sockets.push(ws);
        const replay = recordFrames(ws);
        await new Promise<void>((resolve, reject) => {
          ws.once("open", resolve);
          ws.once("error", reject);
        });
        await settle();
        const frames = replay();
        expect(kinds(frames)).toEqual(expected);
        const marker = must(
          parseUiReplayComplete(
            must(
              frames.map((frame) => JSON.parse(frame) as JsonValue).find(isUiReplayComplete),
              "marker",
            ),
          ),
          "marker fields",
        );
        expect(marker.capabilities).toEqual(applied);
        viewers.push({ expected, live: recordFrames(ws) });
      }
      await append("live");
      await settle();
      for (const { expected, live } of viewers) expect(kinds(live())).toEqual(expected);
    } finally {
      for (const ws of sockets) ws.close();
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("sends errorMessage and toolchain failure details to every client", async () => {
    const { pglite } = await createTestDatabase();
    const { port, close, settle } = await startUiWsTestServer();
    const live: WebSocket[] = [];
    try {
      const fx = await seedCatchUpFixture(port, "pm");
      const db = getDb();
      const { agentA, taskId } = fx;
      const message = "This request has been flagged for potentially high-risk cyber activity.";
      const refusal = agentStateChanged(agentA, {
        newState: "errored",
        errorType: "policy_refusal",
        errorMessage: message,
      });
      const toolchainFailure = {
        agentId: null,
        eventType: "SystemExternalFailed",
        source: "system" as const,
        payload: {
          type: "SystemExternalFailed" as const,
          operation: "toolchain_install" as const,
          reason: "Runtime runner could not install its toolchains (install failed).",
          errorTail: "npm ERR! private diagnostic text",
        },
      };
      const appendBoth = async () => {
        await appendTaskEvent(db, { taskId, ...refusal });
        await appendTaskEvent(db, { taskId, ...toolchainFailure });
      };
      await appendBoth();

      const externalFailurePayloads = (rawEvents: JsonValue[]) =>
        rawEvents.flatMap((raw) => {
          const payload = isJsonObject(raw) ? raw.payload : undefined;
          return payload !== undefined &&
            isJsonObject(payload) &&
            payload.type === "SystemExternalFailed"
            ? [payload]
            : [];
        });
      const expectFullWire = (rawEvents: JsonValue[], copies: number) => {
        expect(agentStatePayloads(rawEvents).map((p) => p.errorMessage)).toEqual(
          Array.from({ length: copies }, () => message),
        );
        expect(externalFailurePayloads(rawEvents)).toEqual(
          Array.from({ length: copies }, () => toolchainFailure.payload),
        );
      };

      const task = `taskId=${encodeURIComponent(taskId)}`;
      expectFullWire(rawEventsFromFrames(await catchUpFrames(port, settle, fx.cookie, task)), 1);

      // Live push.
      const ws = new WebSocket(`ws://127.0.0.1:${String(port)}/ws/ui?${task}`, {
        headers: { Origin: resolvePublicOrigin(), Cookie: fx.cookie },
      });
      live.push(ws);
      const replay = recordFrames(ws);
      await new Promise<void>((resolve, reject) => {
        ws.once("open", () => {
          resolve();
        });
        ws.once("error", reject);
      });
      await settle();
      replay();
      const pushed = recordFrames(ws);
      await appendBoth();
      await settle();
      expectFullWire(rawEventsFromFrames(pushed()), 1);

      // The HTTP catch-up.
      const { GET } = await import("@/app/api/task-events/[taskId]/route");
      const res = await GET(
        new Request(`http://localhost/api/task-events/${taskId}?verbose=1`, {
          headers: { cookie: fx.cookie },
        }),
        { params: Promise.resolve({ taskId }) },
      );
      expect(res.status).toBe(200);
      expectFullWire(rawEventsFromFrames([JSON.stringify((await res.json()) as JsonValue)]), 2);
    } finally {
      for (const ws of live) ws.close();
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("sends recorded hit stage ids to every client", async () => {
    const { pglite } = await createTestDatabase();
    const { port, close, settle } = await startUiWsTestServer();
    const live: WebSocket[] = [];
    try {
      const fx = await seedCatchUpFixture(port, "sp");
      const db = getDb();
      const { agentA, taskId } = fx;
      const search = {
        agentId: agentA,
        eventType: "McpToolCall",
        source: "agent" as const,
        payload: {
          type: "McpToolCall" as const,
          tool: "memory_search",
          args: JSON.stringify({ query: "alpha" }),
          resultSeqs: [1, 2],
          resultHits: [
            { projectId: "p-host", seq: 1, description: "shared", staged: false },
            { projectId: "p-host", seq: 2, description: "staged", staged: true },
          ],
          resultHitStageIds: [null, "stage-2"],
        },
      };
      await appendTaskEvent(db, { taskId, ...userChat("before search") });
      await appendTaskEvent(db, { taskId, ...search });
      await appendTaskEvent(db, { taskId, ...userChat("after search") });

      const searchHits = (rawEvents: JsonValue[]) =>
        rawEvents.flatMap((raw) => {
          const payload = isJsonObject(raw) ? raw.payload : undefined;
          return payload !== undefined &&
            isJsonObject(payload) &&
            payload.type === "McpToolCall" &&
            Array.isArray(payload.resultHits)
            ? [payload.resultHits]
            : [];
        });
      const chats = (rawEvents: JsonValue[]) =>
        rawEvents.filter(
          (raw) =>
            isJsonObject(raw) &&
            raw.payload !== undefined &&
            isJsonObject(raw.payload) &&
            raw.payload.type === "UserChat",
        );
      const task = `taskId=${encodeURIComponent(taskId)}`;
      const expectStageIds = (rawEvents: JsonValue[], searches: number) => {
        const pages = searchHits(rawEvents);
        expect(pages).toHaveLength(searches);
        for (const page of pages) {
          expect(page).toEqual([
            { projectId: "p-host", seq: 1, description: "shared", staged: false },
            {
              projectId: "p-host",
              seq: 2,
              description: "staged",
              staged: true,
              stageId: "stage-2",
            },
          ]);
        }
      };
      const catchUp = rawEventsFromFrames(await catchUpFrames(port, settle, fx.cookie, task));
      expectStageIds(catchUp, 1);
      expect(chats(catchUp)).toHaveLength(2);

      const ws = new WebSocket(`ws://127.0.0.1:${String(port)}/ws/ui?${task}`, {
        headers: { Origin: resolvePublicOrigin(), Cookie: fx.cookie },
      });
      live.push(ws);
      const replay = recordFrames(ws);
      await new Promise<void>((resolve, reject) => {
        ws.once("open", () => {
          resolve();
        });
        ws.once("error", reject);
      });
      await settle();
      replay();
      const pushed = recordFrames(ws);
      await appendTaskEvent(db, { taskId, ...search });
      await settle();
      expectStageIds(rawEventsFromFrames(pushed()), 1);

      const { GET } = await import("@/app/api/task-events/[taskId]/route");
      const res = await GET(
        new Request(`http://localhost/api/task-events/${taskId}?verbose=1`, {
          headers: { cookie: fx.cookie },
        }),
        { params: Promise.resolve({ taskId }) },
      );
      expect(res.status).toBe(200);
      expectStageIds(rawEventsFromFrames([JSON.stringify((await res.json()) as JsonValue)]), 2);
    } finally {
      for (const ws of live) ws.close();
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("collapse honours the after= floor and replays nothing collapsible below it", async () => {
    const { pglite } = await createTestDatabase();
    const { port, close, settle } = await startUiWsTestServer();
    try {
      const fx = await seedCatchUpFixture(port, "2");
      const db = getDb();
      const { agentA, taskId } = fx;

      await appendTaskEvent(db, { taskId, ...worktreeChanged(agentA, "below-floor-1.ts") });
      await appendTaskEvent(db, { taskId, ...contextLength(agentA, 100) });
      const floorRow = must(
        await appendTaskEvent(db, { taskId, ...worktreeChanged(agentA, "below-floor-2.ts") }),
        "floor row",
      );
      await appendTaskEvent(db, { taskId, ...userChat("above floor") });

      const frames = await catchUpFrames(
        port,
        settle,
        fx.cookie,
        `taskId=${encodeURIComponent(taskId)}&after=${encodeURIComponent(floorRow.id)}`,
      );
      const wire = wireEventsFromFrames(frames);

      // The range above the floor holds no collapsible rows at all, which is
      // also the `inArray(id, [])` → `false` path: it must narrow the query to
      // "non-collapsible types only", never drop everything.
      expect(wire.map((e) => e.eventType)).toEqual(["UserChat"]);
    } finally {
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("catch-up skips internal document journal rows silently and keeps renderable order", async () => {
    const { pglite } = await createTestDatabase();
    const { port, close, settle } = await startUiWsTestServer();
    const errors = vi.spyOn(console, "error");
    try {
      const fx = await seedCatchUpFixture(port, "internal-doc");
      const db = getDb();
      const { taskId } = fx;

      const chats: string[] = [];
      const outcomes: string[] = [];
      for (let i = 0; i < 3; i++) {
        chats.push(
          must(await appendTaskEvent(db, { taskId, ...userChat(`msg ${String(i)}`) }), "chat").id,
        );
        outcomes.push(
          must(await appendTaskEvent(db, { taskId, ...documentMutationOutcome(i) }), "outcome").id,
        );
      }
      errors.mockClear();

      const full = await catchUpFrames(
        port,
        settle,
        fx.cookie,
        `taskId=${encodeURIComponent(taskId)}`,
      );
      const fullIds = wireEventsFromFrames(full).map((event) => event.id);
      expect(fullIds.filter((id) => chats.includes(id))).toEqual(chats);
      expect(fullIds.some((id) => outcomes.includes(id))).toBe(false);

      // Resume floor on an internal row: every renderable row above it, in order.
      const resumed = await catchUpFrames(
        port,
        settle,
        fx.cookie,
        `taskId=${encodeURIComponent(taskId)}&after=${encodeURIComponent(must(outcomes[0], "o0"))}`,
      );
      expect(wireEventsFromFrames(resumed).map((event) => event.id)).toEqual(chats.slice(1));
      expect(errors).not.toHaveBeenCalled();
    } finally {
      errors.mockRestore();
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("catch-up hides legacy lifecycle rows and renders rows carrying server-only keys", async () => {
    const { pglite } = await createTestDatabase();
    const { port, close, settle } = await startUiWsTestServer();
    const errors = vi.spyOn(console, "error");
    try {
      const fx = await seedCatchUpFixture(port, "legacy-wire");
      const db = getDb();
      const { taskId } = fx;

      const chat = must(await appendTaskEvent(db, { taskId, ...userChat("before") }), "chat").id;
      // Persisted before validation rounds and findings: `validationId`, no
      // `roundId`, and a `verdict`. Raw inserts, since the append path only
      // accepts today's shapes.
      const legacyLifecycle = [
        { type: "PlanValidationStarted", cycle: 1, planId: "plan-1", validationId: "v-1" },
        {
          type: "PlanValidationCompleted",
          cycle: 1,
          planId: "plan-1",
          validationId: "v-1",
          verdict: "PASS",
        },
      ];
      const lifecycleIds: string[] = [];
      for (const payload of legacyLifecycle) {
        const id = ulid();
        lifecycleIds.push(id);
        await db.insert(events).values({
          id,
          taskId,
          eventType: payload.type,
          source: "system",
          payload: payload as never,
        });
      }
      const legacyCompletedId = ulid();
      await db.insert(events).values({
        id: legacyCompletedId,
        taskId,
        eventType: "ValidationCompleted",
        source: "system",
        payload: {
          type: "ValidationCompleted",
          validationId: "v-1",
          kind: "plan",
          validatorWire: "validator",
          attempt: 1,
          verdict: "PASS",
        } as never,
      });
      const followup = must(
        await appendTaskEvent(db, {
          taskId,
          agentId: null,
          eventType: "UserChat",
          source: "system",
          payload: {
            type: "UserChat",
            userId: "system",
            text: "after close",
            followupIntent: { kind: "closed_success_followup", cycle: 1 },
          },
        }),
        "followup",
      ).id;
      errors.mockClear();

      const frames = await catchUpFrames(
        port,
        settle,
        fx.cookie,
        `taskId=${encodeURIComponent(taskId)}`,
      );
      const wires = wireEventsFromFrames(frames);
      const ids = wires.map((w) => w.id);
      // Raw-inserted ids are not monotonic with the journal's, so only the two
      // appended chats have a fixed order.
      expect(ids.filter((id) => id === chat || id === followup)).toEqual([chat, followup]);
      expect(ids).toContain(legacyCompletedId);
      expect(ids.some((id) => lifecycleIds.includes(id))).toBe(false);
      expect(wires.find((w) => w.id === followup)?.payload).toEqual({
        type: "UserChat",
        userId: "system",
        text: "after close",
      });
      expect(wires.find((w) => w.id === legacyCompletedId)?.payload).not.toHaveProperty("verdict");
      expect(errors).not.toHaveBeenCalled();
    } finally {
      errors.mockRestore();
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("catch-up delivers EventBatch frames followed by the replay marker", async () => {
    const { pglite } = await createTestDatabase();
    const { port, close, settle } = await startUiWsTestServer();
    try {
      const fx = await seedCatchUpFixture(port, "3");
      const db = getDb();
      const { agentA, taskId } = fx;

      const expectedEventIds: string[] = [];
      for (let i = 0; i < 12; i++) {
        const chat = must(
          await appendTaskEvent(db, { taskId, ...userChat(`msg ${String(i)}`) }),
          "chat",
        );
        expectedEventIds.push(chat.id);
        const worktree = must(
          await appendTaskEvent(db, { taskId, ...worktreeChanged(agentA, `f${String(i)}.ts`) }),
          "worktree",
        );
        // Replay collapses WorktreeChanged to the newest row for each agent.
        if (i === 11) expectedEventIds.push(worktree.id);
      }

      const raw = await catchUpFrames(
        port,
        settle,
        fx.cookie,
        `taskId=${encodeURIComponent(taskId)}`,
        {
          expectedEventIds,
        },
      );
      const frames = raw.map((frame) => JSON.parse(frame) as JsonValue);
      // Every frame but the last is an `EventBatch`; the last is the marker.
      expect(isUiReplayComplete(must(frames.at(-1), "last replay frame"))).toBe(true);
      const batches = frames.slice(0, -1);
      expect(batches.length).toBeGreaterThan(0);
      const events = batches.flatMap((frame) => {
        const parsed = parseUiEventBatchMessage(frame);
        expect(parsed).not.toBeNull();
        return parsed ?? [];
      });
      expect(events.map((event) => event.id)).toEqual(expectedEventIds);
      const markers = frames.filter(isUiReplayComplete);
      expect(markers).toHaveLength(1);
      // The marker certifies a resume cursor no newer than the task's head.
      const marker = must(parseUiReplayComplete(must(markers[0], "marker")), "marker fields");
      const head = must(marker.head, "marker head");
      expect(head >= must(expectedEventIds.at(-1), "last replayed id")).toBe(true);
      expect(must(marker.horizon, "marker horizon") <= head).toBe(true);
      expect(marker.resync).toBe(false);
    } finally {
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("GET /api/task-events serves the same events as the /ws/ui catch-up for one floor", async () => {
    const { pglite } = await createTestDatabase();
    const { port, close, settle } = await startUiWsTestServer();
    try {
      const fx = await seedCatchUpFixture(port, "http");
      const db = getDb();
      const { agentA, taskId } = fx;
      const ids: string[] = [];
      for (let i = 0; i < 4; i++) {
        const chat = await appendTaskEvent(db, { taskId, ...userChat(`msg ${String(i)}`) });
        if (chat) ids.push(chat.id);
        await appendTaskEvent(db, { taskId, ...worktreeChanged(agentA, `f${String(i)}.ts`) });
      }
      const { GET } = await import("@/app/api/task-events/[taskId]/route");
      for (const query of [
        `after=${String(ids[1])}&verbose=1`,
        `after=${String(ids[1])}&verbose=0`,
      ]) {
        const frames = await catchUpFrames(
          port,
          settle,
          fx.cookie,
          `taskId=${encodeURIComponent(taskId)}&${query}`,
        );
        const socketEvents = frames.flatMap(
          (f) => parseUiEventBatchMessage(JSON.parse(f) as JsonValue) ?? [],
        );
        const res = await GET(
          new Request(`http://localhost/api/task-events/${taskId}?${query}`, {
            headers: { cookie: fx.cookie },
          }),
          { params: Promise.resolve({ taskId }) },
        );
        expect(res.status).toBe(200);
        expect(socketEvents.length).toBeGreaterThan(0);
        expect(parseUiEventBatchMessage((await res.json()) as JsonValue)).toEqual(socketEvents);
      }
    } finally {
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("records what the catch-up actually sent on the ws.ui.connection span", async () => {
    const { pglite } = await createTestDatabase();
    const { port, close, settle } = await startUiWsTestServer();
    let restoreKeepaliveSend: (() => void) | undefined;
    try {
      const fx = await seedCatchUpFixture(port, "4");
      const db = getDb();
      const { agentA, taskId } = fx;

      // A fat diff so `WorktreeChanged` unambiguously dominates the byte tally.
      const fat = "x".repeat(4000);
      for (const ev of [
        worktreeChanged(agentA, `a1.ts${fat}`),
        contextLength(agentA, 100),
        userChat("hello"),
        worktreeChanged(agentA, `a2.ts${fat}`),
        contextLength(agentA, 200),
        userChat("world"),
        worktreeChanged(agentA, `a3.ts${fat}`),
      ]) {
        await appendTaskEvent(db, { taskId, ...ev });
      }

      // A heartbeat can overlap replay collection whenever the shared WSS timer
      // ticks. Send its exact frame after the first replay frame without a 30s wait.
      // eslint-disable-next-line @typescript-eslint/unbound-method -- Calls below supply the exact socket as this.
      const send = WebSocket.prototype.send;
      let injectedKeepalive = false;
      const keepaliveSend = vi.spyOn(WebSocket.prototype, "send").mockImplementation(function (
        this: WebSocket,
        ...args: Parameters<WebSocket["send"]>
      ) {
        send.apply(this, args);
        if (!injectedKeepalive && args[0] !== WS_KEEPALIVE_FRAME) {
          injectedKeepalive = true;
          send.call(this, WS_KEEPALIVE_FRAME, {});
        }
      });
      restoreKeepaliveSend = () => {
        keepaliveSend.mockRestore();
      };
      const frames = await catchUpFrames(
        port,
        settle,
        fx.cookie,
        `taskId=${encodeURIComponent(taskId)}`,
      );
      expect(injectedKeepalive).toBe(true);
      const attrs = lastConnectionAttrs();

      // The span must describe the frames that genuinely went out, not a
      // separately-derived count that could drift from them. The replay marker
      // is not a catch-up frame.
      const batchFrames = frames.filter(
        (frame) => !isUiReplayComplete(JSON.parse(frame) as JsonValue),
      );
      const sentEvents = rawEventsFromFrames(frames);
      expect(attrs["ws.catchup.events"]).toBe(sentEvents.length);
      expect(attrs["ws.catchup.frames"]).toBe(batchFrames.length);
      // `bytes` counts each serialized event, not the batch envelope.
      expect(attrs["ws.catchup.bytes"]).toBe(
        sentEvents.reduce<number>((n, event) => n + JSON.stringify(event).length, 0),
      );

      // 3 WorktreeChanged + 2 ContextLength seeded, newest of each kept.
      expect(attrs["ws.catchup.collapsed_dropped"]).toBe(3);

      expect(attrs["ws.catchup.top_event_type"]).toBe("WorktreeChanged");
      expect(attrs["ws.catchup.top_event_type_bytes"]).toBeGreaterThan(4000);
      expect(attrs["ws.catchup.top_event_type_bytes"]).toBeLessThanOrEqual(
        attrs["ws.catchup.bytes"] as number,
      );
    } finally {
      restoreKeepaliveSend?.();
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("reports collapsed_dropped 0 when the range holds nothing collapsible", async () => {
    const { pglite } = await createTestDatabase();
    const { port, close, settle } = await startUiWsTestServer();
    try {
      const fx = await seedCatchUpFixture(port, "5");
      const db = getDb();
      await appendTaskEvent(db, { taskId: fx.taskId, ...userChat("only chat here") });

      await catchUpFrames(port, settle, fx.cookie, `taskId=${encodeURIComponent(fx.taskId)}`);
      expect(lastConnectionAttrs()["ws.catchup.collapsed_dropped"]).toBe(0);
    } finally {
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("emits a ws.ui.catchup_flush span only when the catch-up sends frames", async () => {
    const { pglite } = await createTestDatabase();
    const { port, close, settle } = await startUiWsTestServer();
    try {
      const fx = await seedCatchUpFixture(port, "7");
      const db = getDb();
      const floorRow = must(
        await appendTaskEvent(db, { taskId: fx.taskId, ...userChat("something to send") }),
        "floor row",
      );

      await catchUpFrames(port, settle, fx.cookie, `taskId=${encodeURIComponent(fx.taskId)}`);
      // This span is the whole point: it outlives `ws.ui.connection` and is the
      // only place the real socket drain is measured.
      expect(lastSpan("ws.ui.catchup_flush")).toBeDefined();

      // Nothing above the floor — no frames, so no flush span to record.
      spanExporter.reset();
      await catchUpFrames(
        port,
        settle,
        fx.cookie,
        `taskId=${encodeURIComponent(fx.taskId)}&after=${encodeURIComponent(floorRow.id)}`,
        { empty: true },
      );
      await vi.waitFor(() => {
        expect(lastSpan("ws.ui.connection")).toBeDefined();
      });
      expect(lastSpan("ws.ui.catchup_flush")).toBeUndefined();
    } finally {
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["close between frames", "close after enqueue", "keep open"] as const)(
    "handles catch-up send errors: %s",
    async (scenario) => {
      const { pglite } = await createTestDatabase();
      const { port, close, settle } = await startUiWsTestServer();
      try {
        const fx = await seedCatchUpFixture(port, "flush");
        // Two non-collapsible events exceed the batch byte cap.
        for (const text of ["a", "b"]) {
          await appendTaskEvent(getDb(), {
            taskId: fx.taskId,
            ...userChat(text.repeat(300 * 1024)),
          });
        }
        const emitted = captureErrorRecords();
        const attempts: string[] = [];
        const firstCompletion = Promise.withResolvers<{
          state: number;
          error: Error | undefined;
        }>();
        // eslint-disable-next-line @typescript-eslint/unbound-method -- Calls below supply the exact socket as this.
        const send = WebSocket.prototype.send;
        vi.spyOn(WebSocket.prototype, "send").mockImplementation(function (
          this: WebSocket,
          ...args: Parameters<WebSocket["send"]>
        ) {
          const data = args[0];
          if (typeof data === "string" && data.startsWith('{"type":"EventBatch"')) {
            attempts.push("batch");
            if (attempts.length === 1) {
              const callback = must(
                typeof args[1] === "function" ? args[1] : args[2],
                "catch-up send callback",
              );
              send.call(this, data, {}, (err) => {
                const error = scenario === "keep open" ? new Error("injected send failure") : err;
                callback(error);
                firstCompletion.resolve({ state: this.readyState, error });
              });
              // Terminate while the first compressed frame is still queued.
              // ws reports that frame's failure through its send callback.
              if (scenario === "close between frames") this.terminate();
              if (scenario === "close after enqueue") {
                queueMicrotask(() => {
                  this.terminate();
                });
              }
              return;
            }
          } else if (typeof data === "string" && data.startsWith('{"type":"replayComplete"')) {
            attempts.push("marker");
          }
          send.apply(this, args);
        });

        await catchUpFrames(port, settle, fx.cookie, `taskId=${encodeURIComponent(fx.taskId)}`);
        const completion = await firstCompletion.promise;
        expect(completion.error).toBeInstanceOf(Error);
        const spans = spanExporter
          .getFinishedSpans()
          .filter((s) => s.name === "ws.ui.catchup_flush");
        expect(spans).toHaveLength(1);
        const errors = emitted.filter((r) => r.severityText === "ERROR");
        if (scenario !== "keep open") {
          expect(completion.state).not.toBe(WebSocket.OPEN);
          expect(attempts).toEqual(
            scenario === "close between frames" ? ["batch"] : ["batch", "batch"],
          );
          expect(spans[0]?.status.code).toBe(SpanStatusCode.UNSET);
          expect(lastSpan("ws.ui.connection")?.status.code).toBe(SpanStatusCode.UNSET);
          expect(errors).toEqual([]);
          expect(uiSubscriberCountForTests(fx.taskId)).toBe(0);
        } else {
          expect(completion.state).toBe(WebSocket.OPEN);
          expect(attempts).toEqual(["batch", "batch", "marker"]);
          expect(spans[0]?.status.code).toBe(SpanStatusCode.ERROR);
          expect(errors).toHaveLength(1);
          expect(errors[0]?.attributes?.["exception.message"]).toBe("injected send failure");
        }
      } finally {
        vi.restoreAllMocks();
        await close();
        await destroyTestDatabase(pglite);
      }
    },
  );

  async function closeCodeForForeignTask(port: number, handle: string): Promise<number> {
    const { headers } = await signUpAndCreateOrganization({
      auth: await getAuth(),
      email: `${handle}@example.com`,
      password: "password12345",
      handle,
      organizationHandle: `${handle}-org`,
    });
    const cookie = headers.get("cookie") ?? "";
    const ws = new WebSocket(
      `ws://127.0.0.1:${String(port)}/ws/ui?taskId=${encodeURIComponent(crypto.randomUUID())}`,
      { headers: { Origin: resolvePublicOrigin(), Cookie: cookie } },
    );
    return new Promise<number>((resolve, reject) => {
      const t = setTimeout(() => {
        reject(new Error("close timeout"));
      }, 5000);
      ws.once("close", (c) => {
        clearTimeout(t);
        resolve(c);
      });
      ws.once("error", reject);
    });
  }

  function captureErrorRecords(): LogRecord[] {
    const emitted: LogRecord[] = [];
    vi.spyOn(logs, "getLogger").mockReturnValue({
      emit: (rec) => {
        emitted.push(rec);
      },
      enabled: () => true,
    });
    return emitted;
  }

  it("closes when task not in account, as a rejection without an ERROR record", async () => {
    const { pglite } = await createTestDatabase();
    const { port, close } = await startUiWsTestServer();
    const emitted = captureErrorRecords();
    try {
      expect(await closeCodeForForeignTask(port, "u2member")).toBe(1008);
      const span = must(lastSpan("ws.ui.connection"), "ws.ui.connection span");
      expect(span.attributes["rejection.reason"]).toBe("task_not_found");
      expect(span.status.code).toBe(SpanStatusCode.UNSET);
      expect(emitted.filter((r) => r.severityText === "ERROR")).toEqual([]);
    } finally {
      vi.restoreAllMocks();
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps a failed task-access query on the ERROR path", async () => {
    const { pglite } = await createTestDatabase();
    const { port, close } = await startUiWsTestServer();
    const emitted = captureErrorRecords();
    const stderr = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      accessFault.error = new Error("Connection terminated unexpectedly");
      expect(await closeCodeForForeignTask(port, "u3member")).toBe(1008);
      const span = must(lastSpan("ws.ui.connection"), "ws.ui.connection span");
      expect(span.status.code).toBe(SpanStatusCode.ERROR);
      expect(span.attributes["rejection.reason"]).toBeUndefined();
      const errors = emitted.filter((r) => r.severityText === "ERROR");
      expect(errors).toHaveLength(1);
      expect(errors[0]?.attributes?.["exception.message"]).toBe(
        "Connection terminated unexpectedly",
      );
      expect(stderr).toHaveBeenCalledTimes(1);
    } finally {
      accessFault.error = null;
      vi.restoreAllMocks();
      await close();
      await destroyTestDatabase(pglite);
    }
  });
});

it("keeps a known neighbour in a mixed EventBatch containing an unknown input kind", () => {
  const base = {
    taskId: "task",
    agentId: null,
    createdAt: "2026-10-25T00:00:00Z",
    source: "system",
    eventType: "SystemInput",
  };
  const parsed = parseUiEventBatchMessage({
    type: "EventBatch",
    events: [
      {
        ...base,
        id: "unknown",
        payload: { type: "SystemInput", kind: "unknown_retired_kind", text: "hidden" },
      },
      {
        ...base,
        id: "known",
        payload: { type: "SystemInput", kind: "assignment", text: "visible" },
      },
    ],
  });
  expect(
    parsed?.some(
      (event) =>
        event.id === "known" &&
        event.payload.type === "SystemInput" &&
        event.payload.kind === "assignment",
    ),
  ).toBe(true);
});

describe("held replay on /ws/ui", () => {
  afterEach(() => {
    setAfterUiReplayReadForTests(null);
    setResumeHorizonReaderForTests(null);
  });

  /** One frame as the client sees it: an event id, the marker, or something else. */
  type Seen = { kind: "event"; id: string; type: string } | { kind: "marker" } | { kind: "other" };
  function seen(frame: string): Seen[] {
    const value = JSON.parse(frame) as JsonValue;
    if (isUiReplayComplete(value)) return [{ kind: "marker" }];
    const batch = parseUiEventBatchMessage(value);
    const list = batch ?? (isJsonObject(value) && typeof value.id === "string" ? [value] : null);
    if (!list) return [{ kind: "other" }];
    return list.map((event) => ({
      kind: "event" as const,
      id: (event as { id: string }).id,
      type: (event as { eventType: string }).eventType,
    }));
  }

  /** A certified-resume socket; `frames()` reads everything received so far. */
  async function openSocket(fx: CatchUpFixture) {
    const ws = new WebSocket(
      `ws://127.0.0.1:${String(fx.port)}/ws/ui?taskId=${encodeURIComponent(fx.taskId)}`,
      { headers: { Origin: resolvePublicOrigin(), Cookie: fx.cookie } },
    );
    const raw: string[] = [];
    ws.on("message", (data: RawData) => {
      const text = wsRawToUtf8(data);
      if (text !== WS_KEEPALIVE_FRAME) raw.push(text);
    });
    const closed = new Promise<number>((resolve) => {
      ws.once("close", (code) => {
        resolve(code);
      });
    });
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => {
        resolve();
      });
      ws.once("error", reject);
    });
    const frames = () => raw.flatMap(seen);
    const marker = async () => {
      await waitFor(() => frames().some((frame) => frame.kind === "marker"));
      const text = must(
        raw.find((frame) => isUiReplayComplete(JSON.parse(frame) as JsonValue)),
        "marker",
      );
      return must(parseUiReplayComplete(JSON.parse(text) as JsonValue), "marker fields");
    };
    return { ws, frames, marker, closed, raw };
  }

  const eventIds = (frames: Seen[]) =>
    frames.flatMap((frame) => (frame.kind === "event" ? [frame.id] : ["MARKER"]));

  /** A row written without publication, like one whose publisher is still in flight. */
  async function insertUnpublished(taskId: string, payload: EventPayloadJson) {
    const [row] = await getDb()
      .insert(events)
      .values({
        id: taskEventIdSql(taskId),
        taskId,
        agentId: null,
        eventType: payload.type,
        source: "system",
        payload,
      })
      .returning();
    return must(row, "row");
  }

  it.each([
    ["a stubbed null", 1],
    ["the real", 2],
  ] as const)(
    "sends a row committed during the held replay before the marker, with %s horizon",
    async (_label, n) => {
      const { pglite } = await createTestDatabase();
      const { port, close } = await startUiWsTestServer();
      try {
        if (n === 1) setResumeHorizonReaderForTests(() => Promise.resolve(null));
        const fx = await seedCatchUpFixture(port, `held${String(n)}`);
        const db = getDb();
        const before = must(
          await appendTaskEvent(db, { taskId: fx.taskId, ...userChat("before") }),
          "chat",
        );
        let during = "";
        setAfterUiReplayReadForTests(async () => {
          setAfterUiReplayReadForTests(null);
          during = must(
            await appendTaskEvent(db, { taskId: fx.taskId, ...userChat("during") }),
            "chat",
          ).id;
        });
        const socket = await openSocket(fx);
        try {
          const marker = await socket.marker();
          const after = must(
            await appendTaskEvent(db, { taskId: fx.taskId, ...userChat("after") }),
            "chat",
          );
          await waitFor(() => eventIds(socket.frames()).includes(after.id));
          // Replay, held drain, marker, then direct live frames — each row once.
          expect(eventIds(socket.frames())).toEqual([before.id, during, "MARKER", after.id]);
          if (n === 1) expect(marker.horizon).toBeNull();
          else expect(must(marker.horizon, "horizon") <= must(marker.head, "head")).toBe(true);
          expect(marker.resync).toBe(false);
        } finally {
          socket.ws.close();
        }
      } finally {
        await close();
        await destroyTestDatabase(pglite);
      }
    },
  );

  /** Commits an owner write that advances the task version and publishes its frame. */
  async function moveTask(taskId: string): Promise<number> {
    const boundary = productionTaskEntityMutationBoundary(getDb());
    await boundary.settle(
      getDb().transaction((tx) =>
        boundary.mutateInTransaction(tx, taskId, () =>
          Promise.resolve({ value: null, sources: ["artifacts" as const] }),
        ),
      ),
      [taskId],
    );
    const [row] = await getDb()
      .select({ version: tasks.cardChangeSeq })
      .from(tasks)
      .where(eq(tasks.id, taskId));
    return must(row?.version, "task version");
  }

  it("states the version of a write before registration, and asks for a resync after a later one", async () => {
    const { pglite } = await createTestDatabase();
    const { port, close } = await startUiWsTestServer();
    try {
      const fx = await seedCatchUpFixture(port, "marker-version");
      const first = await moveTask(fx.taskId);
      const before = await moveTask(fx.taskId);
      expect(before).toBeGreaterThan(first);
      const socket = await openSocket(fx);
      expect(await socket.marker()).toMatchObject({ version: before, resync: false });
      socket.ws.close();

      let during = 0;
      setAfterUiReplayReadForTests(async () => {
        setAfterUiReplayReadForTests(null);
        during = await moveTask(fx.taskId);
      });
      const next = await openSocket(fx);
      expect(await next.marker()).toMatchObject({ version: before, resync: true });
      expect(during).toBeGreaterThan(before);
      next.ws.close();
    } finally {
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("asks open pages to read the task again when an artifact change cannot be captured", async () => {
    const { pglite } = await createTestDatabase();
    const { port, close } = await startUiWsTestServer();
    try {
      const fx = await seedCatchUpFixture(port, "capture-fails");
      const db = getDb();
      const socket = await openSocket(fx);
      await socket.marker();
      const requests = () =>
        socket.raw
          .map((frame) => JSON.parse(frame) as JsonObject)
          .filter((frame) => frame.type === "TaskEntityChanged");
      const publish = () =>
        publishCommittedTaskMutationWithoutPreImage(db, {
          taskId: fx.taskId,
          signals: [{ tag: "taskChanged" }],
          entitySources: ["artifacts", "artifacts.detail"],
        });
      const failure = new Error("connection lost");
      const boundary = productionTaskEntityMutationBoundary(db);
      // Before any row of the task was read, then after its parents were looked up.
      const failures = [
        () => vi.spyOn(db, "transaction").mockRejectedValueOnce(failure),
        () =>
          vi.spyOn(boundary, "captureCommittedBatchInTransaction").mockRejectedValueOnce(failure),
      ];
      for (const [index, fail] of failures.entries()) {
        const spy = fail();
        try {
          await expect(publish()).rejects.toBe(failure);
        } finally {
          spy.mockRestore();
        }
        await waitFor(() => requests().length === index + 1);
        expect(requests()[index]).toEqual({ type: "TaskEntityChanged", taskId: fx.taskId });
      }
      socket.ws.close();
    } finally {
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("bounds the drain rounds and fences publications behind the final drain, keeping a held reset ahead of a newer row", async () => {
    const { pglite } = await createTestDatabase();
    const { port, close } = await startUiWsTestServer();
    try {
      const fx = await seedCatchUpFixture(port, "held-stream");
      const db = getDb();
      const before = must(
        await appendTaskEvent(db, { taskId: fx.taskId, ...userChat("before") }),
        "chat",
      );
      const streamed: string[] = [];
      let reset = "";
      const rounds: number[] = [];
      const enteredFinal = Promise.withResolvers<null>();
      const chatQueued = Promise.withResolvers<null>();
      setAfterUiReplayReadForTests(async (_taskId, round) => {
        rounds.push(round);
        if (round < UI_HELD_DRAIN_MAX_ROUNDS) {
          streamed.push(
            must(
              await appendTaskEvent(db, {
                taskId: fx.taskId,
                ...userChat(`stream ${String(round)}`),
              }),
              "chat",
            ).id,
          );
        } else if (round === UI_HELD_DRAIN_MAX_ROUNDS) {
          // Still pending when the bounded rounds run out: the final drain sends it.
          reset = must(
            await appendTaskEvent(db, {
              taskId: fx.taskId,
              agentId: null,
              eventType: "ConversationReset",
              source: "system",
              payload: { type: "ConversationReset" },
            }),
            "reset",
          ).id;
        } else {
          // Inside the final turn: hold it until a newer row's publication waits on it.
          enteredFinal.resolve(null);
          await chatQueued.promise;
        }
      });
      const socket = await openSocket(fx);
      try {
        await enteredFinal.promise;
        const row = must(
          await insertTaskEventRow(db, { taskId: fx.taskId, ...userChat("after reset") }),
          "chat",
        );
        // Enters the task's publication turn synchronously, behind the final drain.
        const published = publishUiTaskEventLocal(db, row);
        chatQueued.resolve(null);
        await published;
        // The row follows the marker on the wire: wait for its receipt before reading the order.
        await waitFor(() => eventIds(socket.frames()).includes(row.id));
        expect(rounds).toEqual(Array.from({ length: UI_HELD_DRAIN_MAX_ROUNDS + 2 }, (_, i) => i));
        expect(eventIds(socket.frames())).toEqual([
          before.id,
          ...streamed,
          reset,
          "MARKER",
          row.id,
        ]);
      } finally {
        socket.ws.close();
      }
    } finally {
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("sends a row both replayed and held once, and never resends a replayed ConversationReset", async () => {
    const { pglite } = await createTestDatabase();
    const { port, close } = await startUiWsTestServer();
    try {
      const fx = await seedCatchUpFixture(port, "held3");
      const db = getDb();
      // Committed before the replay read; their publications arrive while held and after release.
      const heldReset = await insertUnpublished(fx.taskId, { type: "ConversationReset" });
      const lateReset = await insertUnpublished(fx.taskId, { type: "ConversationReset" });
      const chat = await insertUnpublished(fx.taskId, {
        type: "UserChat",
        userId: "system",
        text: "replayed",
      });
      setAfterUiReplayReadForTests(async () => {
        setAfterUiReplayReadForTests(null);
        await publishInsertedTaskEvent(db, heldReset);
        await publishInsertedTaskEvent(db, chat);
      });
      const socket = await openSocket(fx);
      try {
        await socket.marker();
        await publishInsertedTaskEvent(db, lateReset);
        const after = must(
          await appendTaskEvent(db, { taskId: fx.taskId, ...userChat("after") }),
          "chat",
        );
        await waitFor(() => eventIds(socket.frames()).includes(after.id));
        expect(eventIds(socket.frames())).toEqual([
          heldReset.id,
          lateReset.id,
          chat.id,
          "MARKER",
          after.id,
        ]);
      } finally {
        socket.ws.close();
      }
    } finally {
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("drops a task entity frame published while held and asks the client to resync", async () => {
    const { pglite } = await createTestDatabase();
    const { port, close } = await startUiWsTestServer();
    try {
      const fx = await seedCatchUpFixture(port, "held4");
      const db = getDb();
      await appendTaskEvent(db, { taskId: fx.taskId, ...userChat("before") });
      const entity = JSON.stringify({ type: "taskCardChanged", taskId: fx.taskId });
      setAfterUiReplayReadForTests(async () => {
        setAfterUiReplayReadForTests(null);
        await publishUiTaskRawLocal(db, fx.taskId, entity);
      });
      const socket = await openSocket(fx);
      try {
        expect((await socket.marker()).resync).toBe(true);
        expect(socket.raw).not.toContain(entity);
        // Released: the next entity frame goes straight out.
        await publishUiTaskRawLocal(db, fx.taskId, entity);
        await waitFor(() => socket.raw.includes(entity));
      } finally {
        socket.ws.close();
      }
    } finally {
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("leaves no subscriber behind when the socket closes during the held replay", async () => {
    const { pglite } = await createTestDatabase();
    const { port, close } = await startUiWsTestServer();
    try {
      const fx = await seedCatchUpFixture(port, "held5");
      await appendTaskEvent(getDb(), { taskId: fx.taskId, ...userChat("before") });
      const opened = Promise.withResolvers<Awaited<ReturnType<typeof openSocket>>>();
      setAfterUiReplayReadForTests(async () => {
        setAfterUiReplayReadForTests(null);
        expect(uiSubscriberCountForTests(fx.taskId)).toBe(1);
        (await opened.promise).ws.close();
        await waitFor(() => uiSubscriberCountForTests(fx.taskId) === 0);
      });
      const socket = await openSocket(fx);
      opened.resolve(socket);
      await socket.closed;
      await waitFor(() => uiSubscriberCountForTests(fx.taskId) === 0);
      expect(socket.frames().some((frame) => frame.kind === "marker")).toBe(false);
    } finally {
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("closes with 1012 when the held backlog overflows", async () => {
    const { pglite } = await createTestDatabase();
    const { port, close } = await startUiWsTestServer();
    try {
      const fx = await seedCatchUpFixture(port, "held6");
      const db = getDb();
      const row = must(
        await appendTaskEvent(db, { taskId: fx.taskId, ...userChat("before") }),
        "chat",
      );
      setAfterUiReplayReadForTests(async () => {
        setAfterUiReplayReadForTests(null);
        for (let i = 0; i <= UI_HELD_SUBSCRIBER_MAX_IDS; i++)
          await publishUiTaskEventLocal(db, {
            ...row,
            id: row.id.slice(0, 10) + String(i + 1).padStart(16, "0"),
          });
      });
      const socket = await openSocket(fx);
      expect(await socket.closed).toBe(1012);
      expect(socket.frames().some((frame) => frame.kind === "marker")).toBe(false);
    } finally {
      await close();
      await destroyTestDatabase(pglite);
    }
  });
});
