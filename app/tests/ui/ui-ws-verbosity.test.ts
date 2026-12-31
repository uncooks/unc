import { resolvePublicOrigin } from "@/server/lib/public-origin";
import { describe, expect, it } from "vitest";
import WebSocket from "ws";
import { asc, eq } from "drizzle-orm";
import { GET as getTaskEventBatch } from "@/app/api/task-events/[taskId]/route";
import type { JsonValue } from "@/lib/json-value";
import { parseUiEventBatchMessage, UI_REPLAY_COMPLETE } from "@/lib/ui-event-wire";
import { getAuth } from "@/server/auth/auth";
import { appendTaskEvent, mintTaskEventId } from "@/server/engine/events";
import { getDb } from "@/server/db/client";
import { events } from "@/server/db/schema";
import { uiEventWireSchema } from "@/lib/ui-event-wire";
import { readStaleJournals } from "@/server/ui/journal-heads";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { signUpAndCreateOrganization } from "../helpers/fixtures";
import { startUiWsTestServer } from "../helpers/ui-ws-server";
import { must } from "../helpers/assert";

function wsRawToUtf8(raw: WebSocket.RawData): string {
  if (typeof raw === "string") return raw;
  if (Buffer.isBuffer(raw)) return raw.toString("utf8");
  if (raw instanceof ArrayBuffer) return Buffer.from(raw).toString("utf8");
  if (Array.isArray(raw)) return Buffer.concat(raw).toString("utf8");
  return Buffer.from(raw).toString("utf8");
}

/**
 * A socket that records EVERYTHING it is ever sent.
 *
 * These assertions are about what is ABSENT, which a wait-for-N helper cannot
 * express — and the recorder has to be attached at construction, or the
 * catch-up burst lands before anything is listening.
 */
function recordingSocket(url: string, cookie: string) {
  const ws = new WebSocket(url, { headers: { Origin: resolvePublicOrigin(), Cookie: cookie } });
  const received: string[] = [];
  ws.on("message", (raw: WebSocket.RawData) => {
    received.push(wsRawToUtf8(raw));
  });
  const opened = new Promise<void>((resolve, reject) => {
    ws.once("open", () => {
      resolve();
    });
    ws.once("error", reject);
  });
  return {
    ws,
    opened,
    drainRaw: () => received.splice(0),
    /** Event types received since the last `drain()`, unwrapping catch-up batches. */
    drain(): string[] {
      // The socket also carries task-view patches and the replay marker, which
      // are not event wires.
      return received.splice(0).flatMap((m) => {
        const raw = JSON.parse(m) as JsonValue;
        const batched = parseUiEventBatchMessage(raw);
        if (batched !== null) return batched.map((event) => event.eventType);
        const parsed = uiEventWireSchema.safeParse(raw);
        return parsed.success ? [parsed.data.eventType] : [];
      });
    },
  };
}

describe("/ws/ui verbosity filtering", () => {
  it("filters catch-up and live delivery per socket, and honours after= across a dropped row", async () => {
    const { pglite } = await createTestDatabase();
    const { port, close, settle } = await startUiWsTestServer();
    const openSockets: WebSocket[] = [];
    try {
      const auth = await getAuth();
      const { headers, organizationId, userId } = await signUpAndCreateOrganization({
        auth,
        email: "verbosity@example.com",
        password: "password12345",
        handle: "vuser",
        organizationHandle: "v-org",
      });

      const callerHeaders = new Headers(headers);
      const { createTRPCContext } = await import("@/server/trpc/context");
      const { appRouter } = await import("@/server/trpc/router");
      const caller = appRouter.createCaller(await createTRPCContext(callerHeaders));

      const project = must(
        await caller.projectRemotes.createForAccount({
          accountId: organizationId,
          slug: "v-proj",
        }),
        "project",
      );
      const task = must(
        await caller.task.create({ projectId: project.id, slug: "t", title: "T", content: "T" }),
        "task",
      );

      const db = getDb();
      const stdioExit = {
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
      } as const;
      await appendTaskEvent(db, {
        taskId: task.id,
        agentId: null,
        eventType: "McpStdioExited",
        source: "runtime",
        payload: stdioExit,
      });
      // One row per decision the filter makes: conversation, a dropped tool
      // call, a kept tool call, a dropped nudge, a kept assignment.
      for (const payload of [
        { type: "UserChat", userId: "system", text: "hello" },
        { type: "McpToolCall", tool: "get_memory", args: "{}" },
        { type: "McpToolCall", tool: "submit_plan", args: "{}" },
        { type: "SystemInput", kind: "worker_exited", text: "nudge" },
        { type: "SystemInput", kind: "assignment", text: "do the thing" },
      ] as const) {
        await appendTaskEvent(db, {
          taskId: task.id,
          agentId: null,
          eventType: payload.type,
          source: "system",
          payload,
        });
      }

      await db.insert(events).values({
        id: mintTaskEventId(),
        taskId: task.id,
        agentId: null,
        eventType: "SystemInput",
        source: "system",
        payload: {
          type: "SystemInput",
          kind: "unknown_retired_kind",
          text: "hidden catch-up",
        } as never,
      });

      const cookie = callerHeaders.get("cookie") ?? "";
      const base = `ws://127.0.0.1:${String(port)}/ws/ui?taskId=${encodeURIComponent(task.id)}`;

      // -- Catch-up: two modes, same task, at the same time --------------------
      const verbose = recordingSocket(`${base}&verbose=1`, cookie);
      // Explicit `verbose=0`: an ABSENT param means the unfiltered stream, so
      // that a client from before this existed keeps the behaviour its journal
      // was recorded under.
      const concise = recordingSocket(`${base}&verbose=0`, cookie);
      openSockets.push(verbose.ws, concise.ws);
      await Promise.all([verbose.opened, concise.opened]);
      await settle();

      const verboseCatchup = verbose.drain();
      const conciseCatchup = concise.drain();
      expect(verboseCatchup.filter((t) => t === "McpToolCall")).toHaveLength(2);
      expect(conciseCatchup.filter((t) => t === "McpToolCall")).toHaveLength(1);
      expect(verboseCatchup.filter((t) => t === "SystemInput")).toHaveLength(2);
      expect(conciseCatchup.filter((t) => t === "SystemInput")).toHaveLength(1);
      // The conversation reaches both.
      expect(conciseCatchup).toContain("UserChat");
      expect(conciseCatchup.filter((t) => t === "McpStdioExited")).toHaveLength(1);
      expect(verboseCatchup.filter((t) => t === "McpStdioExited")).toHaveLength(1);
      expect(conciseCatchup).not.toContain("UserCreateTask");

      // -- Live fan-out, both sockets still open -------------------------------
      await appendTaskEvent(db, {
        taskId: task.id,
        agentId: null,
        eventType: "McpStdioExited",
        source: "runtime",
        payload: { ...stdioExit, launchId: "00000000-0000-4000-8000-000000000008" },
      });
      await appendTaskEvent(db, {
        taskId: task.id,
        agentId: null,
        eventType: "ExternalMcpCall",
        source: "system",
        payload: { type: "ExternalMcpCall", server: "s", method: "m", status: "ok", latencyMs: 1 },
      });
      await appendTaskEvent(db, {
        taskId: task.id,
        agentId: null,
        eventType: "AgentMessage",
        source: "runtime",
        payload: { type: "AgentMessage", agentId: "a1", responseId: 1, text: "done" },
      });
      const [unknownLive] = await db
        .insert(events)
        .values({
          id: mintTaskEventId(),
          taskId: task.id,
          agentId: null,
          eventType: "SystemInput",
          source: "system",
          payload: {
            type: "SystemInput",
            kind: "unknown_retired_kind",
            text: "hidden live",
          } as never,
        })
        .returning();
      if (!unknownLive) throw new Error("missing persisted unknown event");
      const { publishUiTaskEvent } = await import("@/server/ui/hub");
      await publishUiTaskEvent(db, unknownLive);
      await settle();
      expect(verbose.drain()).toEqual(["McpStdioExited", "ExternalMcpCall", "AgentMessage"]);
      expect(concise.drain()).toEqual(["McpStdioExited", "AgentMessage"]);

      // -- `after=` sitting BELOW a row concise never received -----------------
      // A concise client's cursor trails the true max, because the rows above it
      // were filtered out. Reconnecting from it must re-scan and deliver only
      // the visible tail — neither resending the noise nor skipping the visible
      // rows in between.
      const rows = await db
        .select()
        .from(events)
        .where(eq(events.taskId, task.id))
        .orderBy(asc(events.id));
      const droppedToolCall = must(
        rows.find(
          (r) =>
            r.eventType === "McpToolCall" && (r.payload as { tool?: string }).tool === "get_memory",
        ),
        "dropped tool call",
      );
      const resumed = recordingSocket(
        `${base}&verbose=0&after=${encodeURIComponent(droppedToolCall.id)}`,
        cookie,
      );
      openSockets.push(resumed.ws);
      await resumed.opened;
      await settle();

      expect(resumed.drain()).toEqual([
        "McpToolCall",
        "SystemInput",
        "McpStdioExited",
        "AgentMessage",
      ]);

      const scope = { projectId: project.id, taskId: task.id };
      const visibleHead = must(
        await appendTaskEvent(db, {
          taskId: task.id,
          agentId: null,
          eventType: "UserChat",
          source: "user",
          payload: { type: "UserChat", userId, text: "Keep this visible in the journal." },
        }),
        "newest visible event",
      );
      const before = must(await caller.task.snapshot(scope), "task snapshot before retract");
      expect(before.latestEventId).toBe(visibleHead.id);
      await settle();
      expect(verbose.drain()).toContain("UserChat");
      expect(concise.drain()).toContain("UserChat");

      const marker = must(
        await appendTaskEvent(db, {
          taskId: task.id,
          agentId: null,
          eventType: "UncoverRetracted",
          source: "user",
          payload: { type: "UncoverRetracted", ref: "/unc/8/1" },
        }),
        "persisted retract marker",
      );
      expect(marker.id > visibleHead.id).toBe(true);
      await publishUiTaskEvent(db, marker);
      await settle();
      for (const live of [verbose, concise, resumed]) {
        const frames = live.drainRaw().join("\n");
        expect(frames).not.toContain("UncoverRetracted");
        expect(frames).not.toContain(marker.id);
      }

      const replayAfter = encodeURIComponent(must(rows.at(-1), "event before visible head").id);
      const reconnect = recordingSocket(`${base}&verbose=1&after=${replayAfter}`, cookie);
      openSockets.push(reconnect.ws);
      await reconnect.opened;
      await settle();
      const replay = reconnect.drainRaw();
      const replayComplete = `"type":"${UI_REPLAY_COMPLETE.type}"`;
      expect(replay.at(-1)).toContain(replayComplete);
      // The completion frame reports the raw journal cursor, not a transcript row.
      const replayedEvents = replay.filter((frame) => !frame.includes(replayComplete)).join("\n");
      expect(replayedEvents).toContain(visibleHead.id);
      expect(replayedEvents).not.toContain("UncoverRetracted");
      expect(replayedEvents).not.toContain(marker.id);

      const after = must(await caller.task.snapshot(scope), "task snapshot after retract");
      expect(after.latestEventId).toBe(visibleHead.id);
      const http = await getTaskEventBatch(
        new Request(`http://localhost/api/task-events/${task.id}?after=${replayAfter}`, {
          headers,
        }),
        { params: Promise.resolve({ taskId: task.id }) },
      );
      expect(http.status).toBe(200);
      const batch = await http.text();
      expect(batch).toContain(visibleHead.id);
      expect(batch).not.toContain("UncoverRetracted");
      expect(batch).not.toContain(marker.id);
      const history = await caller.task.loadPreviousSession({
        ...scope,
        beforeEventId: "ZZZZZZZZZZZZZZZZZZZZZZZZZZ",
        verbose: true,
      });
      expect(history.map(({ id }) => id)).toContain(visibleHead.id);
      expect(history.map(({ id }) => id)).not.toContain(marker.id);
      // The earlier session is the one between two resets.
      const appendReset = async () =>
        must(
          await appendTaskEvent(db, {
            taskId: task.id,
            agentId: null,
            eventType: "ConversationReset",
            source: "user",
            payload: { type: "ConversationReset" },
          }),
          "conversation reset",
        );
      await appendReset();
      const presented = must(
        await appendTaskEvent(db, {
          taskId: task.id,
          agentId: null,
          eventType: "McpToolCall",
          source: "agent",
          payload: {
            type: "McpToolCall",
            tool: "present_file",
            args: "{}",
            rowTarget: { ref: "unc://p/artifact/1" },
          },
        }),
        "tool row with a target",
      );
      const newerReset = await appendReset();
      const loaded = await caller.task.loadPreviousSession({
        ...scope,
        beforeEventId: newerReset.id,
        verbose: true,
      });
      expect(loaded.map(({ id }) => id)).not.toContain(visibleHead.id);
      expect(loaded.find(({ id }) => id === presented.id)?.payload).toMatchObject({
        rowTarget: { ref: "unc://p/artifact/1" },
      });
      expect(
        await readStaleJournals(db, userId, {
          verbosity: "verbose",
          cursors: [{ taskId: task.id, cursor: newerReset.id }],
        }),
      ).toEqual([]);
    } finally {
      // Close before `close()`: the test server will not shut down while a
      // socket is attached, so an assertion failure above would otherwise
      // surface as a test timeout that hides the real failure.
      for (const ws of openSockets) ws.close();
      await close();
      await destroyTestDatabase(pglite);
    }
  });
});
