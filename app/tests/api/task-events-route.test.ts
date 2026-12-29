import { createRemoteDeletion } from "@/server/engine/remote-deletion";
import { repositoryDeletionOwner } from "@/server/engine/repository-deletion";
import { projectRouter } from "@/server/trpc/routers/project";
import { getMcpJwtSecret, signMcpJwt } from "@/server/mcp/auth";
import { handleMcpRequest } from "@/server/mcp/handler";
import { formatTaskSessionClaimForTest } from "../helpers/session-claims";
import { ensureTaskPlanCycleClaimTx } from "@/server/engine/plan-serial";
import { captureMcpTaskReferences } from "@/server/engine/handoff-authority";
import { formatPlanRef, formatTaskRef } from "@/lib/unc-ref";
import WebSocket from "ws";
import { randomUUID } from "node:crypto";
import { scaffoldHandoffReturn } from "../helpers/handoff-return";
import { startUiWsTestServer } from "../helpers/ui-ws-server";
import { waitFor } from "../helpers/assert";
import { resolvePublicOrigin } from "@/server/lib/public-origin";
import { dispatchHandoffReturn } from "@/server/engine/handoff-return";
import { publishUiTaskEvent, uiSubscriberCountForTests } from "@/server/ui/hub";
import { taskRouter } from "@/server/trpc/routers/task";
import { taskHeavySlicesRouter } from "@/server/trpc/routers/task-heavy-slices";
import { createTRPCContext } from "@/server/trpc/context";
import { beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import { uiEventWireFromRowOrNull } from "@/server/ui/event-wire";
import { GET } from "@/app/api/task-events/[taskId]/route";
import { setResumeHorizonReaderForTests } from "@/server/ui/catch-up";
import { getAuth } from "@/server/auth/auth";
import {
  agents,
  projects,
  tasks,
  members,
  taskChannels,
  taskHandoffs,
  taskPlanCycleClaims,
  events,
  projectLinks,
} from "@/server/db/schema";
import { appendTaskEvent } from "@/server/engine/events";
import { seedDevTaskHandoff } from "@/server/e2e/dev-task-handoff-seed";
import { parseUiEventBatchMessage, UI_RESUME_HORIZON_HEADER } from "@/lib/ui-event-wire";
import type { JsonValue } from "@/lib/json-value";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask, signUpAndCreateOrganization } from "../helpers/fixtures";

beforeEach(() => {
  process.env.VITEST = "true";
});

async function signUp(prefix: string) {
  const unique = ulid().slice(0, 10).toLowerCase();
  return signUpAndCreateOrganization({
    auth: await getAuth(),
    email: `${prefix}-${unique}@example.com`,
    password: "password12345",
    handle: `${prefix}${unique}`,
    organizationHandle: `${prefix}-org-${unique}`,
  });
}

async function setup(db: TestDb) {
  const owner = await signUp("te");
  const s = await scaffoldTask(db, {
    accountId: owner.organizationId,
    userId: owner.userId,
    withWorker: false,
    taskSlug: `task-events-${ulid().slice(0, 8).toLowerCase()}`,
  });
  const ids: string[] = [];
  // A conversation row, a tool call the concise stream drops, and a second
  // conversation row.
  for (const payload of [
    { type: "UserChat", userId: "system", text: "first" },
    { type: "McpToolCall", tool: "get_memory", args: "{}" },
    { type: "UserChat", userId: "system", text: "second" },
  ] as const) {
    const row = await appendTaskEvent(db, {
      taskId: s.taskId,
      agentId: null,
      eventType: payload.type,
      source: "system",
      payload,
    });
    if (!row) throw new Error("event insert returned no row");
    ids.push(row.id);
  }
  return { headers: owner.headers, taskId: s.taskId, ids };
}

function get(taskId: string, headers: Headers, query = ""): Promise<Response> {
  const req = new Request(`http://localhost/api/task-events/${taskId}${query}`, { headers });
  return GET(req, { params: Promise.resolve({ taskId }) });
}

async function eventIds(res: Response): Promise<string[]> {
  expect(res.status).toBe(200);
  expect(res.headers.get("cache-control")).toBe("private, no-store");
  const batch = parseUiEventBatchMessage((await res.json()) as JsonValue);
  if (!batch) throw new Error("body is not an EventBatch");
  return batch.map((e) => e.id);
}

describe("GET /api/task-events/[taskId]", () => {
  it("refuses private manager catch-up to teammates and PAT catch-up even to the owner", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db);
      const b = await signUp("private");
      const task = (await db.select().from(tasks).where(eq(tasks.id, s.taskId)))[0];
      if (!task) throw new Error("missing task");
      const project = (await db.select().from(projects).where(eq(projects.id, task.projectId)))[0];
      if (!project) throw new Error("missing project");
      await db.insert(members).values({
        id: randomUUID(),
        userId: b.userId,
        organizationId: project.accountId,
        role: "member",
        createdAt: new Date(),
      });
      await db.update(tasks).set({ kind: "manager" }).where(eq(tasks.id, s.taskId));
      expect((await get(s.taskId, s.headers)).status).toBe(200);
      expect((await get(s.taskId, b.headers)).status).toBe(404);
      await db.update(tasks).set({ workflowId: null }).where(eq(tasks.id, s.taskId));
      expect((await get(s.taskId, s.headers)).status).toBe(404);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["slack-dm", "native"] as const)(
    "exposes a %s handoff to project members across REST, history and WS replay/live",
    async (surface) => {
      const { db, pglite } = await createTestDatabase();
      const server = await startUiWsTestServer();
      const sockets: WebSocket[] = [];
      try {
        const f = await scaffoldHandoffReturn(db);
        await db
          .update(agents)
          .set({ turnIncarnationId: randomUUID() })
          .where(eq(agents.id, f.source.coordinator.id));
        const alice = await signUp("alice");
        const bob = await signUp("bob");
        for (const person of [alice, bob])
          await db.insert(members).values({
            id: randomUUID(),
            organizationId: f.source.accountId,
            userId: person.userId,
            role: "member",
            createdAt: new Date(),
          });
        // A native task is shown in the web UI and has no channel at all.
        if (surface === "native")
          await db.delete(taskChannels).where(eq(taskChannels.taskId, f.source.taskId));
        const [origin] =
          surface === "slack-dm"
            ? await db
                .update(taskChannels)
                .set({
                  provider: "slack",
                  kind: "dm",
                  coordinates: {
                    installationId: f.integration.id,
                    channel: "DALICE",
                    thread_ts: "1.0",
                  },
                  privacy: "private",
                  ownerUserId: alice.userId,
                })
                .where(eq(taskChannels.taskId, f.source.taskId))
                .returning()
            : [];
        if (surface === "slack-dm" && !origin) throw new Error("missing origin");
        await db
          .update(tasks)
          .set({
            createdBy: alice.userId,
            integrationOriginChannelKey: origin?.logicalKey ?? null,
            automaticResultChannelKey: origin?.logicalKey ?? null,
          })
          .where(eq(tasks.id, f.source.taskId));
        await db
          .update(taskHandoffs)
          .set({
            principalUserId: alice.userId,
            targetTitle: "PRIVATE-HANDOFF-TITLE",
            terminalResult: { attemptId: null, summary: "PRIVATE-HANDOFF-SENTINEL" },
          })
          .where(eq(taskHandoffs.id, f.handoff.id));
        const token = await signMcpJwt(
          {
            sub: f.source.coordinator.wireName,
            task: formatTaskSessionClaimForTest(f.source.taskNumber),
            projectId: f.source.projectId,
            role: "coordinator",
            executionGeneration: 0,
          },
          getMcpJwtSecret(),
        );
        const sourceJournal = () =>
          db.select().from(events).where(eq(events.taskId, f.source.taskId));
        // A creation journal row over a seeded handoff record, bound by its typed result.
        const createThroughMcp = async (key = "private-journal") => {
          const input = {
            target_project_id: f.target.projectId,
            workflow_id: f.target.workflowId,
            idempotency_key: key,
            title: "PRIVATE-JOURNAL-TITLE",
            brief: "PRIVATE-JOURNAL-BRIEF",
          };
          const created = await seedDevTaskHandoff(db, f.session, input);
          const row = await appendTaskEvent(db, {
            taskId: f.source.taskId,
            agentId: f.source.coordinator.id,
            eventType: "McpToolCall",
            source: "agent",
            payload: {
              type: "McpToolCall",
              tool: "create_task",
              args: JSON.stringify(input),
              taskListPublication: "committed_creation",
              entityRef: { kind: "task", taskDbId: created.taskId, projectId: created.projectId },
            },
          });
          if (row?.payload.type !== "McpToolCall" || row.payload.entityRef?.kind !== "task")
            throw new Error("MCP creation journal missing");
          return { row, targetId: row.payload.entityRef.taskDbId };
        };
        const readThroughMcp = async (targetId: string, plan = false) => {
          const [target] = await db.select().from(tasks).where(eq(tasks.id, targetId));
          if (!target) throw new Error("MCP target missing");
          await ensureTaskPlanCycleClaimTx(db, targetId, 1);
          const [claim] = await db
            .select()
            .from(taskPlanCycleClaims)
            .where(eq(taskPlanCycleClaims.taskId, targetId));
          if (!claim) throw new Error("plan claim missing");
          const ref = plan
            ? formatPlanRef(f.handoff.targetProjectSlug, claim.number)
            : formatTaskRef(f.handoff.targetProjectSlug, target.number);
          const beforeIds = new Set((await sourceJournal()).map((event) => event.id));
          const response = await handleMcpRequest(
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
                id: 2,
                method: "tools/call",
                params: { name: "read", arguments: { ref } },
              }),
            }),
          );
          const body = (await response.json()) as { result?: { isError?: boolean } };
          expect(body.result?.isError, JSON.stringify(body)).not.toBe(true);
          const journals = (await sourceJournal()).filter(
            (event) =>
              !beforeIds.has(event.id) &&
              event.payload.type === "McpToolCall" &&
              event.payload.tool === "read",
          );
          expect(journals).toHaveLength(1);
          const [row] = journals;
          if (row?.payload.type !== "McpToolCall") throw new Error("MCP read journal missing");
          expect(JSON.parse(row.payload.args)).toEqual({ ref });
          expect(row.payload.taskRefBindings).toEqual([
            {
              projectSlug: f.handoff.targetProjectSlug,
              taskNumber: target.number,
              taskDbId: target.id,
              ...(plan ? { ref } : {}),
            },
          ]);
          const wire = uiEventWireFromRowOrNull(row);
          expect(wire).not.toBeNull();
          expect(JSON.stringify(wire)).not.toContain("taskRefBindings");
          return { row, ref };
        };
        const askPlan = async (ref: string, bind: boolean) => {
          const args = JSON.stringify({
            agent_id: "worker",
            content: `Review ${ref}: PRIVATE-PLAN-SENTINEL`,
          });
          const row = await appendTaskEvent(db, {
            taskId: f.source.taskId,
            agentId: f.source.coordinator.id,
            eventType: "McpToolCall",
            source: "agent",
            payload: {
              type: "McpToolCall",
              tool: "ask_agent",
              args,
              ...(bind
                ? {
                    taskRefBindings: await captureMcpTaskReferences(db, f.source.accountId, {
                      args,
                    }),
                  }
                : {}),
            },
          });
          if (!row) throw new Error("ask_agent journal missing");
          expect(JSON.stringify(uiEventWireFromRowOrNull(row))).not.toContain("taskRefBindings");
          return row;
        };
        const journal = await createThroughMcp();
        expect((await createThroughMcp()).targetId).toBe(journal.targetId);
        const readJournal = await readThroughMcp(journal.targetId);
        const planJournal = await readThroughMcp(journal.targetId, true);
        const askJournals = [
          await askPlan(planJournal.ref, false),
          await askPlan(planJournal.ref, true),
        ];
        const referenceJournals = [readJournal.row, planJournal.row, ...askJournals];
        await dispatchHandoffReturn(db, f.handoff.id);
        const [handoff] = await db
          .select()
          .from(taskHandoffs)
          .where(eq(taskHandoffs.id, f.handoff.id));
        const [entry] = await db
          .select()
          .from(events)
          .where(eq(events.id, handoff?.returnTranscriptEventId ?? ""));
        if (!entry) throw new Error("missing return");
        const privateRef = formatTaskRef(f.handoff.targetProjectSlug, f.devTask.number);
        for (const person of [alice, bob]) {
          const rest = await get(f.source.taskId, person.headers, "?verbose=1");
          expect(rest.status).toBe(200);
          const text = await rest.text();
          expect(text.includes("PRIVATE-JOURNAL-TITLE")).toBe(true);
          expect(text.includes("PRIVATE-JOURNAL-BRIEF")).toBe(true);
          expect(text.includes(journal.targetId)).toBe(true);
          const restRows = parseUiEventBatchMessage(JSON.parse(text) as JsonValue);
          expect(restRows?.find((row) => row.id === readJournal.row.id)?.payload.type).toBe(
            "McpToolCall",
          );
          expect(text.includes(readJournal.ref)).toBe(true);
          expect(text.includes(planJournal.ref)).toBe(true);
          expect(text.includes("PRIVATE-PLAN-SENTINEL")).toBe(true);
          for (const row of referenceJournals)
            expect(restRows?.find((event) => event.id === row.id)?.payload.type).toBe(
              "McpToolCall",
            );
          expect(text.includes("PRIVATE-HANDOFF-SENTINEL")).toBe(true);
          expect(text.includes("PRIVATE-HANDOFF-TITLE")).toBe(true);
          expect(text.includes(privateRef)).toBe(true);

          const ctx = await createTRPCContext(person.headers);
          const history = await taskRouter.createCaller(ctx).loadPreviousSession({
            projectId: f.source.projectId,
            taskId: f.source.taskId,
            beforeEventId: "ZZZZZZZZ",
            verbose: true,
          });
          expect(JSON.stringify(history).includes("PRIVATE-HANDOFF-SENTINEL")).toBe(true);
          expect(JSON.stringify(history).includes(privateRef)).toBe(true);
          expect(JSON.stringify(history).includes("PRIVATE-JOURNAL-BRIEF")).toBe(true);
          expect(JSON.stringify(history).includes(journal.targetId)).toBe(true);
          expect(history.find((row) => row.id === readJournal.row.id)?.payload.type).toBe(
            "McpToolCall",
          );
          expect(JSON.stringify(history).includes(readJournal.ref)).toBe(true);
          expect(JSON.stringify(history).includes(planJournal.ref)).toBe(true);
          expect(JSON.stringify(history).includes("PRIVATE-PLAN-SENTINEL")).toBe(true);
          for (const row of referenceJournals)
            expect(history.find((event) => event.id === row.id)?.payload.type).toBe("McpToolCall");
          const slice = await taskHeavySlicesRouter.createCaller(ctx).artifactSlice({
            projectId: f.target.projectId,
            taskId: f.devTask.taskId,
          });
          const reverse = slice.artifacts.find(
            (row) =>
              row.refData.handoff_id === f.handoff.id && row.refData.handoff_direction === "source",
          );
          expect(reverse?.refData).toMatchObject({
            target_task_id: f.source.taskId,
            target_project_id: f.source.projectId,
          });
          const messages: string[] = [];
          const ws = new WebSocket(
            `ws://127.0.0.1:${String(server.port)}/ws/ui?taskId=${f.source.taskId}&verbose=1`,
            {
              headers: {
                Origin: resolvePublicOrigin(),
                Cookie: person.headers.get("cookie") ?? "",
              },
            },
          );
          sockets.push(ws);
          ws.on("message", (data) =>
            messages.push(
              (Buffer.isBuffer(data)
                ? data
                : data instanceof ArrayBuffer
                  ? Buffer.from(data)
                  : Buffer.concat(data)
              ).toString("utf8"),
            ),
          );
          await waitFor(() => messages.some((text) => text.includes('"EventBatch"')));
          await waitFor(() => uiSubscriberCountForTests(f.source.taskId) === sockets.length);
          expect(messages.join("\n").includes("PRIVATE-HANDOFF-SENTINEL")).toBe(true);
          expect(messages.join("\n").includes(privateRef)).toBe(true);
          expect(messages.join("\n").includes("PRIVATE-JOURNAL-BRIEF")).toBe(true);
          expect(messages.join("\n").includes(journal.targetId)).toBe(true);
          expect(messages.join("\n").includes(readJournal.ref)).toBe(true);
          expect(messages.join("\n")).toContain(readJournal.row.id);
          expect(messages.join("\n").includes(planJournal.ref)).toBe(true);
          expect(messages.join("\n").includes("PRIVATE-PLAN-SENTINEL")).toBe(true);
          for (const row of referenceJournals) expect(messages.join("\n")).toContain(row.id);
          messages.length = 0;
          const liveKey = `private-live-${person.userId}`;
          const liveJournal = await createThroughMcp(liveKey);
          await waitFor(() => messages.some((text) => text.includes(liveJournal.row.id)));
          expect(messages.join("\n").includes("PRIVATE-JOURNAL-TITLE")).toBe(true);
          expect(messages.join("\n").includes("PRIVATE-JOURNAL-BRIEF")).toBe(true);
          expect(messages.join("\n").includes(liveJournal.targetId)).toBe(true);

          messages.length = 0;
          const replayJournal = await createThroughMcp(liveKey);
          expect(replayJournal.targetId).toBe(liveJournal.targetId);
          await waitFor(() => messages.some((text) => text.includes(replayJournal.row.id)));
          expect(messages.join("\n").includes("PRIVATE-JOURNAL-TITLE")).toBe(true);
          expect(messages.join("\n").includes("PRIVATE-JOURNAL-BRIEF")).toBe(true);
          expect(messages.join("\n").includes(liveJournal.targetId)).toBe(true);

          messages.length = 0;
          const liveRead = await readThroughMcp(liveJournal.targetId);
          await waitFor(() => messages.some((text) => text.includes(liveRead.row.id)));
          expect(messages.join("\n").includes(liveRead.ref)).toBe(true);

          messages.length = 0;
          const livePlan = await readThroughMcp(liveJournal.targetId, true);
          await waitFor(() => messages.some((text) => text.includes(livePlan.row.id)));
          expect(messages.join("\n").includes(livePlan.ref)).toBe(true);

          for (const bind of [false, true]) {
            messages.length = 0;
            const liveAsk = await askPlan(livePlan.ref, bind);
            await waitFor(() => messages.some((text) => text.includes(liveAsk.id)));
            expect(messages.join("\n").includes(livePlan.ref)).toBe(true);
            expect(messages.join("\n").includes("PRIVATE-PLAN-SENTINEL")).toBe(true);
          }
          messages.length = 0;
          await publishUiTaskEvent(db, entry);
          await waitFor(() => messages.some((text) => text.includes(entry.id)));
          expect(messages.join("\n").includes("PRIVATE-HANDOFF-SENTINEL")).toBe(true);
          expect(messages.join("\n").includes(privateRef)).toBe(true);
        }
        await createRemoteDeletion(db, repositoryDeletionOwner(db)).remove({
          target: { kind: "project", accountId: f.source.accountId, projectId: f.target.projectId },
          actorUserId: f.source.userId,
          forceAbandonSlackCanvases: false,
          forceAbandonSlackTokens: false,
        });
        const replacement = await scaffoldTask(db, {
          accountId: f.source.accountId,
          userId: alice.userId,
          taskNumber: f.devTask.number,
          withWorker: false,
        });
        const renameContext = await createTRPCContext(alice.headers);
        renameContext.db = db;
        await projectRouter
          .createCaller(renameContext)
          .update({ id: replacement.projectId, slug: f.handoff.targetProjectSlug });
        await db.insert(projectLinks).values({
          id: ulid(),
          accountId: f.source.accountId,
          sourceProjectId: f.source.projectId,
          targetProjectId: replacement.projectId,
        });
        const ordinary = await readThroughMcp(replacement.taskId);
        for (const person of [alice, bob]) {
          const batch = parseUiEventBatchMessage(
            (await (await get(f.source.taskId, person.headers, "?verbose=1")).json()) as JsonValue,
          );
          for (const row of referenceJournals)
            expect(batch?.find((event) => event.id === row.id)?.payload.type).toBe("SystemInput");
          expect(batch?.find((row) => row.id === ordinary.row.id)?.payload.type).toBe(
            "McpToolCall",
          );
        }
      } finally {
        for (const ws of sockets) ws.terminate();
        await server.close();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("serves the catch-up as one EventBatch, honouring verbosity, after and the visibility floor", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { headers, taskId, ids } = await setup(db);
      const [first, toolCall, second] = ids;

      expect(await eventIds(await get(taskId, headers))).toEqual(ids);
      expect(await eventIds(await get(taskId, headers, "?verbose=1"))).toEqual(ids);
      expect(await eventIds(await get(taskId, headers, "?verbose=0"))).toEqual([first, second]);
      setResumeHorizonReaderForTests(() => Promise.resolve("7ZZZZZZZZY" + "Z".repeat(16)));
      const resumed = await get(taskId, headers, `?after=${String(first)}`);
      expect(resumed.headers.get(UI_RESUME_HORIZON_HEADER)).not.toBeNull();
      expect(await eventIds(resumed)).toEqual([toolCall, second]);
      // A bounded evidence read keeps its lower bound and certifies nothing.
      const tail = await get(taskId, headers, `?tail=1&after=${String(first)}`);
      expect(tail.headers.get(UI_RESUME_HORIZON_HEADER)).toBeNull();
      expect(await eventIds(tail)).toEqual([toolCall, second]);

      await db.update(tasks).set({ eventsVisibleAfterId: toolCall }).where(eq(tasks.id, taskId));
      expect(await eventIds(await get(taskId, headers))).toEqual([second]);
    } finally {
      setResumeHorizonReaderForTests(null);
      await destroyTestDatabase(pglite);
    }
  });

  it("answers 401 without a session and 404 to a non-member or an unknown task", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { headers, taskId } = await setup(db);
      const outsider = await signUp("out");

      expect((await get(taskId, new Headers())).status).toBe(401);
      expect((await get(taskId, outsider.headers)).status).toBe(404);
      expect((await get(`task_${ulid()}`, headers)).status).toBe(404);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
