import { runCanvasSyncDrainLane } from "../helpers/canvas-due-work";
/* eslint-disable @typescript-eslint/no-restricted-types -- the fake MCP server narrows SDK callback internals at the registration boundary */
/**
 * A Slack task agent's direct `canvas` update runs under the MCP mutation
 * fence and takes the document owner's Canvas advisory lock. Mirror editable
 * conversion and task retention take that Canvas lock first and the task row
 * second. The fence therefore takes the Canvas lock before the session task
 * row. Each case parks one side while it holds its first lock and lets the
 * other side queue behind it. A fence that locked the task row first would
 * close a cycle there, and PostgreSQL would abort one side with 40P01.
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import type { JsonValue } from "@/lib/json-value";
import { parseUncRef } from "@/lib/unc-ref";
import type { AppDb } from "@/server/db/client";
import {
  documentBindings,
  slackBreakoutIntents,
  slackChannelOffers,
  tasks,
} from "@/server/db/schema";
import { prepareTaskDocumentsForRetention } from "@/server/db/wave1-deletion";
import { flushBackgroundWork } from "@/server/engine/background";
import { mcpCreateDocument } from "@/server/engine/documents";
import { withDeferredSpawnDispatch } from "@/server/engine/spawn-repair";
import { productionTaskEntityMutationBoundary } from "@/server/engine/user-signals";
import { ownedBindingId } from "@/server/integrations/provider-sync-storage";
import { lockCanvasTaskInTransaction } from "@/server/integrations/slack/canvas-lock";
import { createSlackChannelOffer } from "@/server/integrations/slack/channel-offer-storage";

import { withRuntimeMcpMutationFence } from "@/server/mcp/mutation-authority";
import {
  errText,
  okJson,
  type RunMutationTool,
  type RunRuntimeIoMutationTool,
  type RunTool,
} from "@/server/mcp/register-tools";
import type { ResolvedMcpSession } from "@/server/mcp/session";
import { registerDocumentHybridTools } from "@/server/mcp/tools/documents";
import { buildMcpSession, scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  pgErrorInfo,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import { seedSlackTaskChannel } from "../helpers/slack-core";
import { bindTaskToSlackConversation, seedSlackIntegration } from "../helpers/slack";

type Handler = (
  input: Record<string, JsonValue>,
  extra: { requestId: string },
) => Promise<{ content: { type: "text"; text: string }[]; isError?: true }>;

type Tx = Parameters<Parameters<AppDb["transaction"]>[0]>[0];

function captureServer(): { server: McpServer; handlers: Map<string, Handler> } {
  const handlers = new Map<string, Handler>();
  const server = {
    registerTool(name: string, _config: object, handler: Handler) {
      handlers.set(name, handler);
      return {};
    },
  } as unknown as McpServer;
  return { server, handlers };
}

const passthroughRunTool: RunTool = async (_name, _input, fn) => okJson((await fn()) as JsonValue);

/** The production fence, with the `withMcpMeta` carrier stripped the way `runTool` strips it. */
function fencedRunner(db: AppDb, session: ResolvedMcpSession): RunMutationTool {
  return async (name, _input, fn, options) => {
    try {
      const value = await withRuntimeMcpMutationFence(db, session, name, fn, options);
      const wire =
        typeof value === "object" && value !== null && "_brand" in value && "data" in value
          ? (value as { data: JsonValue }).data
          : (value as JsonValue);
      return okJson(wire);
    } catch (error) {
      return errText(error instanceof Error ? error.message : "error");
    }
  };
}

const refusingIoRunner: RunRuntimeIoMutationTool = () =>
  Promise.reject(new Error("a native canvas update must not take the runtime-I/O runner"));

const CANVAS_LOCK = "pg_advisory_xact_lock";
const TASK_LOCK = /from "tasks".*for no key update/;

/**
 * The first transaction in the log, the fenced attempt: its statements and how
 * it ended. Post-commit work opens further transactions on the same session.
 */
function fencedTransaction(log: readonly string[]): {
  statements: string[];
  end: "commit" | "rollback";
} {
  const start = log.indexOf("begin");
  const end = log.findIndex(
    (query, index) => index > start && (query === "commit" || query === "rollback"),
  );
  if (start === -1 || end === -1) throw new Error("fenced transaction not found");
  return {
    statements: log.slice(start + 1, end),
    end: log[end] === "commit" ? "commit" : "rollback",
  };
}

function expectNoDeadlock(result: PromiseSettledResult<unknown>): void {
  if (result.status === "fulfilled") return;
  const error = result.reason instanceof Error ? result.reason : new Error(String(result.reason));
  // A refusal is an application error. A PostgreSQL code (40P01 above all)
  // would mean the two transactions crossed.
  expect(pgErrorInfo(error)).toEqual({ message: error.message });
}

describePostgres("direct Canvas update vs Canvas-first mirror conversion and retention", () => {
  let env: PostgresTestEnv;
  let seeder: PostgresSession;
  let actor: PostgresSession;
  let peer: PostgresSession;
  let gate: PostgresSession;
  const actorLog: string[] = [];
  let taskNumber = 9_760;
  /** Barriers a failed case must still open so teardown is not left waiting. */
  let openBarriers: { release(): void }[] = [];

  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "canvas_direct_write", schema: { kind: "app" } });
    seeder = await env.session("seeder");
    actor = await env.session("fenced canvas writer", {
      onQuery: (query) => {
        actorLog.push(query);
      },
    });
    peer = await env.session("Canvas-first peer");
    gate = await env.session("agent row gate");
  }, 180_000);

  afterAll(async () => {
    for (const open of openBarriers) open.release();
    await gate.query("ROLLBACK").catch(() => undefined);
    await env.destroy();
  });

  beforeEach(async () => {
    for (const open of openBarriers) open.release();
    openBarriers = [];
    await gate.query("ROLLBACK").catch(() => undefined);
    actorLog.length = 0;
  });

  interface Seeded {
    s: ScaffoldResult;
    session: ResolvedMcpSession;
    ref: string;
    documentId: string;
    bindingId: string;
    publicChannelId: string;
    update: Handler;
  }

  /**
   * A Slack task with a `canvas` document whose mirror binding is still
   * provisioning: the hybrid tool routes the update to the native direct path.
   */
  async function seedCanvas(): Promise<Seeded> {
    taskNumber += 1;
    const s = await scaffoldTask(seeder.db, {
      withWorker: false,
      coordinatorState: "working",
      taskNumber,
      taskSlug: `canvas-direct-write-${String(taskNumber)}`,
    });
    const integration = await seedSlackIntegration(seeder.db, s, {
      integration: { externalWorkspaceId: `T_DIRECT_${String(taskNumber)}` },
    });
    await bindTaskToSlackConversation(seeder.db, s, integration.binding);
    const publicChannel = await seedSlackTaskChannel(seeder.db, s, {
      channel: "CDIRECT",
      ts: "1800000000.000100",
    });
    const session = buildMcpSession(s, "coordinator", {
      isSlackTask: true,
      taskDeliveryCode: "not_required",
    });
    const created = await mcpCreateDocument(seeder.db, session, {
      title: "Scratchpad",
      kind: "canvas",
      body: "Draft one.",
      rationale: "Seed the direct Canvas write race.",
    });
    await runCanvasSyncDrainLane(seeder.db);
    const bindingId = ownedBindingId(created.id, 1);
    const [binding] = await env.readCommitted<{ state: string }>(
      "SELECT state FROM document_bindings WHERE id = $1",
      [bindingId],
    );
    expect(binding?.state).toBe("provisioning");

    const { server, handlers } = captureServer();
    registerDocumentHybridTools(
      server,
      actor.db,
      session,
      passthroughRunTool,
      fencedRunner(actor.db, session),
      refusingIoRunner,
    );
    const update = handlers.get("update_document");
    if (!update) throw new Error("update_document was not registered");
    return {
      s,
      session,
      ref: created.resultRef,
      documentId: created.id,
      bindingId,
      publicChannelId: publicChannel.id,
      update,
    };
  }

  function runUpdate(seeded: Seeded) {
    return seeded.update(
      { ref: seeded.ref, body: "Draft two.", rationale: "Refresh the scratchpad." },
      { requestId: ulid() },
    );
  }

  /** Task retention's order: Canvas lock, task row, then bindings and documents. */
  function retention(seeded: Seeded, afterCanvasLock: () => Promise<void>) {
    return peer.db.transaction(async (tx) => {
      await lockCanvasTaskInTransaction(tx, seeded.s.taskId);
      await afterCanvasLock();
      await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.id, seeded.s.taskId))
        .for("update");
      await prepareTaskDocumentsForRetention(tx, {
        projectId: seeded.s.projectId,
        taskId: seeded.s.taskId,
      });
    });
  }

  /**
   * Mirror editable conversion's order: Canvas lock, the task row through the
   * task entity mutation boundary, then the binding it converts.
   */
  function conversion(seeded: Seeded, afterCanvasLock: () => Promise<void>) {
    const boundary = productionTaskEntityMutationBoundary(peer.db);
    return boundary.settle(
      peer.db.transaction(async (tx: Tx) => {
        await lockCanvasTaskInTransaction(tx, seeded.s.taskId);
        await afterCanvasLock();
        return boundary.mutateInTransaction(tx, seeded.s.taskId, async (ownerTx) => {
          await ownerTx
            .select({ id: documentBindings.id })
            .from(documentBindings)
            .where(eq(documentBindings.id, seeded.bindingId))
            .for("update");
          await ownerTx
            .update(documentBindings)
            .set({ creationProvenance: "slack_canvas_mirror_conversion" })
            .where(eq(documentBindings.id, seeded.bindingId));
          return { value: true, sources: [] };
        });
      }),
      [seeded.s.taskId],
    );
  }

  type Peer = (seeded: Seeded, afterCanvasLock: () => Promise<void>) => Promise<unknown>;

  /**
   * The fenced update goes first. A gate on the agent row parks it after the
   * fence's first locks; the peer then queues behind it. With the Canvas lock
   * taken first the peer waits on it; with the task row taken first the peer
   * would hold the Canvas lock the update still needs.
   */
  async function raceWriterFirst(seeded: Seeded, runPeer: Peer) {
    await gate.query("BEGIN");
    await gate.query("SELECT id FROM agents WHERE id = $1 FOR KEY SHARE", [seeded.session.agentId]);
    const writing = runUpdate(seeded);
    expect(await env.waitUntilBlocked(actor)).toContain(gate.pid);

    const peering = runPeer(seeded, () => Promise.resolve());
    expect(await env.waitUntilBlocked(peer)).toContain(actor.pid);
    await gate.query("COMMIT");

    const [written, peered] = await Promise.allSettled([writing, peering]);
    return { written, peered };
  }

  /**
   * The peer goes first and parks holding only the Canvas lock. The fenced
   * update then waits on that lock without holding its task row, so the peer
   * reaches the task row when it resumes.
   */
  async function racePeerFirst(seeded: Seeded, runPeer: Peer) {
    const holding = barrier();
    const resume = barrier();
    openBarriers.push(holding, resume);
    const peering = runPeer(seeded, async () => {
      holding.release();
      await resume.wait;
    });
    await holding.wait;

    const writing = runUpdate(seeded);
    expect(await env.waitUntilBlocked(actor)).toContain(peer.pid);
    const start = actorLog.indexOf("begin");
    expect(start).toBeGreaterThanOrEqual(0);
    const beforeResume = actorLog.slice(start + 1);
    expect(beforeResume.some((query) => query.includes(CANVAS_LOCK))).toBe(true);
    expect(beforeResume.some((query) => TASK_LOCK.test(query))).toBe(false);
    resume.release();

    const [written, peered] = await Promise.allSettled([writing, peering]);
    return { written, peered };
  }

  /**
   * The first fenced attempt ended as expected, and its Canvas lock precedes
   * its first task row lock. A deadlock victim would roll back and retry under
   * `withDbRetry`, so a committed write must commit on its first attempt.
   */
  function expectCanvasBeforeTask(end: "commit" | "rollback" = "commit"): void {
    const fenced = fencedTransaction(actorLog);
    expect(fenced.end).toBe(end);
    const canvas = fenced.statements.findIndex((query) => query.includes(CANVAS_LOCK));
    const task = fenced.statements.findIndex((query) => TASK_LOCK.test(query));
    expect(canvas).toBeGreaterThanOrEqual(0);
    expect(task).toBeGreaterThan(canvas);
  }

  function resultRefOf(written: PromiseSettledResult<Awaited<ReturnType<Handler>>>): string {
    expect(written.status).toBe("fulfilled");
    if (written.status !== "fulfilled") throw new Error("update rejected");
    expect(written.value.isError).not.toBe(true);
    const body = JSON.parse(written.value.content[0]?.text ?? "{}") as { result_ref?: string };
    return body.result_ref ?? "";
  }

  async function documentVersion(documentId: string) {
    const [row] = await env.readCommitted<{ version: number; task_id: string | null }>(
      "SELECT version, task_id FROM documents WHERE id = $1",
      [documentId],
    );
    return row;
  }

  it("admits a breakout summary as soon as the fenced Canvas update commits", async () => {
    const seeded = await seedCanvas();
    const { taskId, userId } = seeded.s;
    const { agentId } = seeded.session;
    const source = await seedSlackTaskChannel(seeder.db, seeded.s, {
      channel: "DPRIVATE",
      ts: "1800000000.000200",
      ownerUserId: userId,
      side: true,
    });
    const openingId = await seeder.db.transaction((tx) =>
      createSlackChannelOffer(tx, {
        taskId,
        agentId,
        channelId: seeded.publicChannelId,
        kind: "breakout",
        text: "Continue in private.",
        idempotencyKey: ulid(),
      }),
    );
    await seeder.db.insert(slackBreakoutIntents).values({
      offerId: openingId,
      taskId,
      ownerUserId: userId,
      providerUserId: "UOWNER",
      generation: 1,
      channelId: source.id,
      state: "attached",
    });
    const summary = () =>
      peer.db.transaction((tx) =>
        createSlackChannelOffer(tx, {
          taskId,
          agentId,
          channelId: source.id,
          kind: "summary",
          text: "The scratchpad now reflects the latest decision.",
          idempotencyKey: ulid(),
        }),
      );

    // The seed document predates the breakout. No owner message can unlock the gate.
    await expect(summary()).rejects.toThrow("summary_new_development_required");
    try {
      // The real MCP fence commits inside this scope; the scope holds every
      // committed callback and publication until this body returns.
      await withDeferredSpawnDispatch(actor.db, async () => {
        const written = await runUpdate(seeded);
        const ref = parseUncRef(resultRefOf({ status: "fulfilled", value: written }));
        expect(ref?.kind === "documentRevision" ? ref.revision : null).toBe(2);
        expect((await documentVersion(seeded.documentId))?.version).toBe(2);

        const offerId = await summary();
        const [journal] = await env.readCommitted<{ id: string }>(
          `SELECT id FROM events WHERE task_id = $1 AND agent_id = $2
           AND event_type = 'DocumentUpdated' AND payload->>'action' = 'updated'`,
          [taskId, agentId],
        );
        expect(journal).toBeDefined();
        const [offer] = await peer.db
          .select({ activityKey: slackChannelOffers.activityKey })
          .from(slackChannelOffers)
          .where(eq(slackChannelOffers.id, offerId));
        expect(offer?.activityKey).toBe(JSON.stringify([null, null, journal?.id]));
      });
    } finally {
      await flushBackgroundWork();
    }
  }, 180_000);

  it("serializes a direct Canvas update ahead of mirror editable conversion", async () => {
    const seeded = await seedCanvas();
    const { written, peered } = await raceWriterFirst(seeded, conversion);
    expectNoDeadlock(peered);
    expect(peered.status).toBe("fulfilled");
    const ref = parseUncRef(resultRefOf(written));
    expect(ref?.kind === "documentRevision" ? ref.revision : null).toBe(2);
    expectCanvasBeforeTask();
    expect((await documentVersion(seeded.documentId))?.version).toBe(2);
  }, 180_000);

  it("serializes a direct Canvas update behind mirror editable conversion", async () => {
    const seeded = await seedCanvas();
    const { written, peered } = await racePeerFirst(seeded, conversion);
    expectNoDeadlock(peered);
    expect(peered.status).toBe("fulfilled");
    const ref = parseUncRef(resultRefOf(written));
    expect(ref?.kind === "documentRevision" ? ref.revision : null).toBe(2);
    expectCanvasBeforeTask();
    const [binding] = await env.readCommitted<{ creation_provenance: string }>(
      "SELECT creation_provenance FROM document_bindings WHERE id = $1",
      [seeded.bindingId],
    );
    expect(binding?.creation_provenance).toBe("slack_canvas_mirror_conversion");
  }, 180_000);

  it("serializes a direct Canvas update ahead of task retention", async () => {
    const seeded = await seedCanvas();
    const { written, peered } = await raceWriterFirst(seeded, retention);
    expectNoDeadlock(peered);
    expect(peered.status).toBe("fulfilled");
    const ref = parseUncRef(resultRefOf(written));
    expect(ref?.kind === "documentRevision" ? ref.revision : null).toBe(2);
    expectCanvasBeforeTask();
  }, 180_000);

  it("serializes a direct Canvas update behind task retention", async () => {
    const seeded = await seedCanvas();
    const { written, peered } = await racePeerFirst(seeded, retention);
    expectNoDeadlock(peered);
    expect(peered.status).toBe("fulfilled");
    // Retention committed first and deleted the task's unpinned document, so
    // the update, which waited on the Canvas lock, refuses on its one attempt.
    expect(written).toMatchObject({ status: "fulfilled", value: { isError: true } });
    expect(written.status === "fulfilled" ? written.value.content[0]?.text : "").toMatch(
      /not found/,
    );
    expect(actorLog.filter((query) => query === "begin")).toHaveLength(1);
    expectCanvasBeforeTask("rollback");
    expect(await documentVersion(seeded.documentId)).toBeUndefined();
  }, 180_000);
});
