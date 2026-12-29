import { integrationOutboxRouter } from "@/server/trpc/routers/integration-outbox";
import type { AppDb } from "@/server/db/client";
import { trace } from "@opentelemetry/api";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { inspect } from "node:util";
import { withSpan } from "@/server/tracing";
import { formatArtifactRef } from "@/lib/unc-ref";
import { MemoryFileStorage } from "../helpers/memory-file-storage";
import { setFileStorageForTests } from "@/server/storage";
import { lockPendingBlob, publishBlob, reserveBlob } from "@/server/storage/blobs";
import { enqueueOutboxOp } from "@/server/integrations/outbound/enqueue";
import { createSlackCoreMention, slackCoreMessage, SLACK_CORE } from "../helpers/slack-core";
import type { FakeSlackOptions } from "../helpers/fake-slack";
import { afterAll, beforeAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { isJsonObject } from "@/lib/json-value";
import {
  artifacts,
  integrationOutbox,
  integrationInbox,
  integrationInboxDeliveries,
} from "@/server/db/schema";
import { type IntegrationRow, type SlackMessage } from "@/server/integrations/slack/client";
import { type SlackBindingContext } from "@/server/integrations/slack/access";
import { clearSlackSelfIdentityCache } from "@/server/integrations/slack/echo";
import { publishCommittedTaskMutation } from "@/server/engine/user-signals";
import { sendCommandWithAck } from "@/server/runtime/connection";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { type FakeSlackClient } from "../helpers/fake-slack";
import { type ScaffoldResult } from "../helpers/fixtures";

vi.mock("@/server/engine/user-signals", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/engine/user-signals")>();
  return {
    ...actual,
    publishCommittedTaskMutation: vi.fn(actual.publishCommittedTaskMutation),
  };
});

const runtimeConnected = { value: true };
vi.mock("@/server/runtime/connection", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/runtime/connection")>();
  const { currentRuntimeConnectionMock } = await import("../helpers/runtime-connection-mocks");
  const { acceptCommandWithAck, checkedCommandWithAckMock } =
    await import("../helpers/runtime-command-mocks");
  const mock = currentRuntimeConnectionMock(actual);
  return {
    ...mock,
    authorityForRuntime: vi.fn((runtimeId: string) =>
      runtimeConnected.value ? mock.authorityForRuntime(runtimeId) : null,
    ),
    isRuntimeConnected: vi.fn(() => runtimeConnected.value),
    sendCommandWithAck: checkedCommandWithAckMock(acceptCommandWithAck),
    DEFAULT_COMMAND_TIMEOUT_MS: 5_000,
  };
});

vi.mock("@/server/runtime/commands", async () => {
  const actual = await vi.importActual<typeof import("@/server/runtime/commands")>(
    "@/server/runtime/commands",
  );
  const { acceptRuntimeCommand, checkedRuntimeCommandMock } =
    await import("../helpers/runtime-command-mocks");
  return {
    ...actual,
    sendRuntimeCommand: checkedRuntimeCommandMock(acceptRuntimeCommand),
  };
});

interface Fixture {
  db: TestDb;
  pglite: Parameters<typeof destroyTestDatabase>[0];
  scaffold: ScaffoldResult;
  integration: IntegrationRow;
  context: SlackBindingContext;
  client: FakeSlackClient;
  refId: string;
  runtimeId: string;
}

const live: Fixture[] = [];

beforeEach(() => {
  process.env.VITEST = "true";
  runtimeConnected.value = true;
  clearSlackSelfIdentityCache();
  vi.mocked(sendCommandWithAck).mockClear();
  vi.mocked(sendRuntimeCommand).mockClear();
  vi.mocked(publishCommittedTaskMutation).mockClear();
});

afterEach(async () => {
  for (const f of live.splice(0)) await destroyTestDatabase(f.pglite);
});

describe("SLK core outbox recovery", () => {
  const exporter = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
  beforeAll(() => {
    trace.setGlobalTracerProvider(provider);
  });
  afterAll(async () => {
    await provider.shutdown();
    trace.disable();
  });

  async function queuedPost(fake: FakeSlackOptions = {}) {
    const database = await createTestDatabase();
    try {
      const f = await createSlackCoreMention(database.db, { fake });
      const op = await database.db.transaction((tx) =>
        enqueueOutboxOp(tx, {
          subject: { taskId: f.task.id, channelId: f.channel.id },
          op: "post",
          payload: { op: "post", text: "one durable Slack post" },
          actor: { kind: "system" },
          idempotencyKey: "core-recovery-post",
        }),
      );
      return { ...database, ...f, op };
    } catch (error) {
      await destroyTestDatabase(database.pglite);
      throw error;
    }
  }
  function repairCaller(db: AppDb, scaffold: { userId: string; accountId: string }) {
    const now = new Date();
    return integrationOutboxRouter.createCaller({
      db,
      session: {
        session: {
          id: "test",
          userId: scaffold.userId,
          expiresAt: new Date(Date.now() + 86_400_000),
          token: "test",
          createdAt: now,
          updatedAt: now,
          activeOrganizationId: scaffold.accountId,
        },
        user: {
          id: scaffold.userId,
          name: "test",
          email: "test@test.local",
          emailVerified: true,
          image: null,
          createdAt: now,
          updatedAt: now,
        },
      },
    });
  }
  /** One task artifact plus a queued core upload operation for it. */
  async function queuedUpload(
    db: AppDb,
    f: Awaited<ReturnType<typeof createSlackCoreMention>>,
    storage: MemoryFileStorage,
    key: string,
  ) {
    const agent = await f.startTask(f.task.id);
    await f.outboxPass();
    const blob = await reserveBlob(db, {
      backend: "local",
      kind: "artifact",
      key: `artifacts/${key}`,
    });
    const stored = await storage.put(blob.objectKey, Buffer.from("upload bytes"), {
      contentLength: 12,
    });
    await db.transaction(async (tx) => {
      await lockPendingBlob(tx, blob.id);
      await tx.insert(artifacts).values({
        id: ulid(),
        taskId: f.task.id,
        projectId: f.task.projectId,
        agentId: agent.id,
        type: "file",
        seq: 1,
        title: "Resend file",
        blobId: blob.id,
        refData: { filename: "resend.txt", mimeType: "text/plain" },
      });
      await publishBlob(tx, blob.id, stored);
    });
    return db.transaction((tx) =>
      enqueueOutboxOp(tx, {
        subject: { taskId: f.task.id, channelId: f.channel.id },
        op: "upload",
        payload: { op: "upload", ref: formatArtifactRef(f.scaffold.projectSlug, 1) },
        actor: { kind: "system" },
        idempotencyKey: key,
      }),
    );
  }
  async function opRow(db: AppDb, id: string) {
    const [op] = await db.select().from(integrationOutbox).where(eq(integrationOutbox.id, id));
    if (!op) throw new Error("outbox operation missing");
    return op;
  }

  it("SLK-T07 applied post timeout reconciles exact Slack metadata without a second write", async () => {
    const thread: SlackMessage[] = [slackCoreMessage()];
    const f = await queuedPost({
      postOutcomes: [{ kind: "applied_then_timeout" }],
      replies: { [`${SLACK_CORE.channelId}:${SLACK_CORE.rootTs}`]: thread },
    });
    try {
      await f.outboxPass();
      expect((await opRow(f.db, f.op.id)).status).toBe("unconfirmed");
      expect(f.client.callsTo("chat.postMessage")).toHaveLength(1);
      // Expose the accepted write in this scripted thread, as Slack read-back does.
      const accepted = await f.client.conversationsHistory({
        channel: SLACK_CORE.channelId,
        include_all_metadata: true,
      });
      thread.push(...accepted.messages);
      const hidden = await f.client.conversationsReplies({
        channel: SLACK_CORE.channelId,
        ts: SLACK_CORE.rootTs,
      });
      expect(JSON.stringify(hidden.messages)).not.toContain("event_payload");
      const visible = await f.client.conversationsReplies({
        channel: SLACK_CORE.channelId,
        ts: SLACK_CORE.rootTs,
        include_all_metadata: true,
      });
      expect(
        visible.messages.some(
          (message) =>
            message.metadata != null &&
            isJsonObject(message.metadata) &&
            message.metadata.event_type === "unc_outbox" &&
            message.metadata.event_payload != null &&
            isJsonObject(message.metadata.event_payload) &&
            message.metadata.event_payload.marker === (f.op.marker ?? f.op.idempotencyKey),
        ),
      ).toBe(true);
      await f.reconcilePass(new Date(Date.now() + 60_000));
      const reconciled = await opRow(f.db, f.op.id);
      expect(reconciled.status).toBe("sent");
      expect(reconciled.providerMessageId).toBeTypeOf("string");
      await f.outboxPass();
      expect(f.client.callsTo("chat.postMessage")).toHaveLength(1);
      expect(
        f.client
          .callsTo("conversations.replies")
          .some((call) => JSON.stringify(call.args).includes('"include_all_metadata":true')),
      ).toBe(true);
    } finally {
      f.dispose();
      await destroyTestDatabase(f.pglite);
    }
  });

  it.each(["http-429", "json-rate-limit", "http-500"] as const)(
    "SLK-T10 durable write boundary: %s has no hidden retries",
    async (kind) => {
      const f = await queuedPost({
        postOutcomes: [
          kind === "http-429"
            ? { kind: "http_error", status: 429, retryAfterMs: 5000 }
            : kind === "http-500"
              ? { kind: "http_error", status: 500 }
              : { kind: "error", code: "ratelimited", status: 200 },
        ],
      });
      try {
        await f.outboxPass();
        const op = await opRow(f.db, f.op.id);
        expect(f.client.callsTo("chat.postMessage")).toHaveLength(1);
        expect(op.status).toBe(
          kind === "http-429" ? "pending" : kind === "http-500" ? "unconfirmed" : "failed",
        );
        if (kind === "http-429") {
          if (!op.retryAfter) throw new Error("Retry-After gate missing");
          expect(op.retryAfter.getTime() - Date.now()).toBeGreaterThan(3500);
          expect(await f.outboxPass(new Date(op.retryAfter.getTime() - 1))).toHaveLength(0);
          expect(f.client.callsTo("chat.postMessage")).toHaveLength(1);
          await f.outboxPass(op.retryAfter);
          expect((await opRow(f.db, f.op.id)).status).toBe("sent");
          expect(f.client.callsTo("chat.postMessage")).toHaveLength(2);
        } else {
          await f.outboxPass(new Date(Date.now() + 60_000));
          expect(f.client.callsTo("chat.postMessage")).toHaveLength(1);
        }
      } finally {
        f.dispose();
        await destroyTestDatabase(f.pglite);
      }
    },
  );

  it("Retry uploads after a definite allocation rejection clears its durable checkpoint", async () => {
    const { db, pglite } = await createTestDatabase();
    const storage = new MemoryFileStorage();
    setFileStorageForTests("local", storage);
    let f: Awaited<ReturnType<typeof createSlackCoreMention>> | undefined;
    try {
      f = await createSlackCoreMention(db, {
        fake: { allocationOutcomes: [{ kind: "error", code: "provider_rejected" }] },
      });
      const current = f;
      const agent = await f.startTask(f.task.id);
      await f.outboxPass();
      const blob = await reserveBlob(db, {
        backend: "local",
        kind: "artifact",
        key: "artifacts/core-rejected-upload",
      });
      const stored = await storage.put(blob.objectKey, Buffer.from("upload bytes"), {
        contentLength: 12,
      });
      await db.transaction(async (tx) => {
        await lockPendingBlob(tx, blob.id);
        await tx.insert(artifacts).values({
          id: ulid(),
          taskId: current.task.id,
          projectId: current.task.projectId,
          agentId: agent.id,
          type: "file",
          seq: 1,
          title: "Allocation retry file",
          blobId: blob.id,
          refData: { filename: "retry.txt", mimeType: "text/plain" },
        });
        await publishBlob(tx, blob.id, stored);
      });
      const op = await db.transaction((tx) =>
        enqueueOutboxOp(tx, {
          subject: { taskId: current.task.id, channelId: current.channel.id },
          op: "upload",
          payload: { op: "upload", ref: formatArtifactRef(current.scaffold.projectSlug, 1) },
          actor: { kind: "system" },
          idempotencyKey: "core-rejected-upload",
        }),
      );
      await f.outboxPass();
      expect(await opRow(db, op.id)).toMatchObject({
        status: "failed",
        lastErrorCode: "provider_rejected",
        providerCheckpoint: null,
      });
      expect(f.client.callsTo("files.getUploadURLExternal")).toHaveLength(1);
      expect(f.client.callsTo("files.completeUploadExternal")).toHaveLength(0);
      await repairCaller(db, f.scaffold).retry({ opId: op.id });
      await f.outboxPass();
      expect(await opRow(db, op.id)).toMatchObject({ status: "sent" });
      expect(f.client.callsTo("files.getUploadURLExternal")).toHaveLength(2);
      expect(f.client.callsTo("files.uploadExternal")).toHaveLength(1);
      expect(f.client.callsTo("files.completeUploadExternal")).toHaveLength(1);
    } finally {
      f?.dispose();
      setFileStorageForTests("local", null);
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["before-file-id", "allocated", "uploaded-share"] as const)(
    "SLK-T07 upload crash at %s never allocates a second file",
    async (phase) => {
      const { db, pglite } = await createTestDatabase();
      const storage = new MemoryFileStorage();
      setFileStorageForTests("local", storage);
      let f: Awaited<ReturnType<typeof createSlackCoreMention>> | undefined;
      try {
        f = await createSlackCoreMention(db, {
          fake: {
            ...(phase === "allocated"
              ? { uploadOutcomes: [{ kind: "applied_then_timeout" }] }
              : {}),
            ...(phase === "uploaded-share"
              ? { completeOutcomes: [{ kind: "applied_then_timeout" }] }
              : {}),
          },
        });
        const agent = await f.startTask(f.task.id);
        const { task, channel } = f;
        const projectSlug = f.scaffold.projectSlug;
        await f.outboxPass();
        const blob = await reserveBlob(db, {
          backend: "local",
          kind: "artifact",
          key: `artifacts/core-crash-${phase}`,
        });
        const stored = await storage.put(blob.objectKey, Buffer.from("upload bytes"), {
          contentLength: 12,
        });
        await db.transaction(async (tx) => {
          await lockPendingBlob(tx, blob.id);
          await tx.insert(artifacts).values({
            id: ulid(),
            taskId: task.id,
            projectId: task.projectId,
            agentId: agent.id,
            type: "file",
            seq: 1,
            title: "Core recovery file",
            blobId: blob.id,
            refData: { filename: "core.txt", mimeType: "text/plain" },
          });
          await publishBlob(tx, blob.id, stored);
        });
        const op = await db.transaction((tx) =>
          enqueueOutboxOp(tx, {
            subject: { taskId: task.id, channelId: channel.id },
            op: "upload",
            payload: { op: "upload", ref: formatArtifactRef(projectSlug, 1) },
            actor: { kind: "system" },
            idempotencyKey: `core-upload-${phase}`,
          }),
        );
        if (phase === "before-file-id") {
          await db.execute(
            sql.raw(
              `CREATE FUNCTION core_checkpoint_crash() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.id = '${op.id}' AND NEW.provider_checkpoint->>'stage' = 'allocated' THEN RAISE EXCEPTION 'checkpoint failed'; END IF; RETURN NEW; END $$;`,
            ),
          );
          await db.execute(
            sql.raw(
              `CREATE TRIGGER core_checkpoint_crash BEFORE UPDATE ON integration_outbox FOR EACH ROW EXECUTE FUNCTION core_checkpoint_crash();`,
            ),
          );
        }
        await f.outboxPass();
        const uncertain = await opRow(db, op.id);
        expect(uncertain.status).toBe("unconfirmed");
        expect(uncertain.providerCheckpoint).toMatchObject({
          stage:
            phase === "before-file-id"
              ? "allocating"
              : phase === "allocated"
                ? "allocated"
                : "uploaded",
        });
        if (phase === "before-file-id") {
          await db.execute(sql.raw("DROP TRIGGER core_checkpoint_crash ON integration_outbox"));
          await db.execute(sql.raw("DROP FUNCTION core_checkpoint_crash()"));
        }
        await f.reconcilePass(new Date(Date.now() + 60_000));
        expect((await opRow(db, op.id)).status).toBe(
          phase === "uploaded-share" ? "sent" : "unconfirmed",
        );
        await f.outboxPass(new Date(Date.now() + 120_000));
        expect(f.client.callsTo("files.getUploadURLExternal")).toHaveLength(1);
        expect(f.client.callsTo("files.completeUploadExternal")).toHaveLength(
          phase === "uploaded-share" ? 1 : 0,
        );
        if (phase === "uploaded-share") expect(f.client.callsTo("files.info")).toHaveLength(1);
      } finally {
        await db.execute(
          sql.raw("DROP TRIGGER IF EXISTS core_checkpoint_crash ON integration_outbox"),
        );
        await db.execute(sql.raw("DROP FUNCTION IF EXISTS core_checkpoint_crash()"));
        f?.dispose();
        setFileStorageForTests("local", null);
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each(["current", "legacy"] as const)(
    "Resend of an allocated but unshared upload (%s checkpoint) uploads a replacement",
    async (checkpoint) => {
      const { db, pglite } = await createTestDatabase();
      const storage = new MemoryFileStorage();
      setFileStorageForTests("local", storage);
      let f: Awaited<ReturnType<typeof createSlackCoreMention>> | undefined;
      try {
        f = await createSlackCoreMention(db, {
          fake: { uploadOutcomes: [{ kind: "applied_then_timeout" }] },
        });
        const op = await queuedUpload(db, f, storage, `core-resend-${checkpoint}`);
        await f.outboxPass();
        const stranded = await opRow(db, op.id);
        expect(stranded).toMatchObject({
          status: "unconfirmed",
          providerCheckpoint: { stage: "allocated", resend: 0 },
        });
        if (checkpoint === "legacy")
          await db
            .update(integrationOutbox)
            .set({ providerCheckpoint: sql`${integrationOutbox.providerCheckpoint} - 'resend'` })
            .where(eq(integrationOutbox.id, op.id));
        await f.reconcilePass(new Date(Date.now() + 60_000));
        expect((await opRow(db, op.id)).status).toBe("unconfirmed");
        await repairCaller(db, f.scaffold).resend({ opId: op.id });
        await f.outboxPass(new Date(Date.now() + 120_000));
        expect(await opRow(db, op.id)).toMatchObject({
          status: "sent",
          resendCount: 1,
          providerCheckpoint: { stage: "uploaded", resend: 1 },
        });
        expect(f.client.callsTo("files.getUploadURLExternal")).toHaveLength(2);
        expect(f.client.callsTo("files.uploadExternal")).toHaveLength(2);
        expect(f.client.callsTo("files.completeUploadExternal")).toHaveLength(1);
      } finally {
        f?.dispose();
        setFileStorageForTests("local", null);
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("an ambiguous Resend replacement checkpoints its generation and blocks another allocation", async () => {
    const { db, pglite } = await createTestDatabase();
    const storage = new MemoryFileStorage();
    setFileStorageForTests("local", storage);
    let f: Awaited<ReturnType<typeof createSlackCoreMention>> | undefined;
    try {
      f = await createSlackCoreMention(db, {
        fake: {
          uploadOutcomes: [{ kind: "applied_then_timeout" }, { kind: "applied_then_timeout" }],
        },
      });
      const op = await queuedUpload(db, f, storage, "core-resend-ambiguous");
      await f.outboxPass();
      const first = await opRow(db, op.id);
      await repairCaller(db, f.scaffold).resend({ opId: op.id });
      await f.outboxPass(new Date(Date.now() + 60_000));
      const replacement = await opRow(db, op.id);
      expect(replacement).toMatchObject({
        status: "unconfirmed",
        providerCheckpoint: { stage: "allocated", resend: 1 },
      });
      expect(replacement.providerCheckpoint).not.toEqual(first.providerCheckpoint);
      await f.reconcilePass(new Date(Date.now() + 120_000));
      await f.outboxPass(new Date(Date.now() + 180_000));
      expect((await opRow(db, op.id)).status).toBe("unconfirmed");
      expect(f.client.callsTo("files.getUploadURLExternal")).toHaveLength(2);
      expect(f.client.callsTo("files.completeUploadExternal")).toHaveLength(0);
    } finally {
      f?.dispose();
      setFileStorageForTests("local", null);
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["inbox", "outbox"] as const)(
    "SLK-T11 %s settlement faults expose no text, filename or token in logs or spans",
    async (boundary) => {
      const f = await queuedPost();
      const sentinels = ["SLK_PRIVATE_TEXT", "SLK_PRIVATE_FILENAME.csv", "xoxb-SLK_PRIVATE_TOKEN"];
      const fault = sentinels.join(" ");
      let faultId = f.op.id;
      const table = boundary === "inbox" ? "integration_inbox_deliveries" : "integration_outbox";
      const status = boundary === "inbox" ? "settled" : "sent";
      if (boundary === "inbox") {
        await f.receive(
          { type: "channel_rename", channel: { id: SLACK_CORE.channelId, name: "renamed" } },
          "EVTELEMETRY",
        );
        const [row] = await f.db
          .select({ id: integrationInboxDeliveries.id })
          .from(integrationInboxDeliveries)
          .innerJoin(integrationInbox, eq(integrationInbox.id, integrationInboxDeliveries.inboxId))
          .where(eq(integrationInbox.occurrenceId, "EVTELEMETRY"));
        if (!row) throw new Error("telemetry inbox delivery missing");
        faultId = row.id;
      }
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
      try {
        await f.db.execute(
          sql.raw(
            `CREATE FUNCTION core_outbox_fault() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.id = '${faultId}' AND NEW.status = '${status}' THEN RAISE EXCEPTION '${fault}'; END IF; RETURN NEW; END $$;`,
          ),
        );
        await f.db.execute(
          sql.raw(
            `CREATE TRIGGER core_outbox_fault BEFORE UPDATE ON ${table} FOR EACH ROW EXECUTE FUNCTION core_outbox_fault();`,
          ),
        );
        exporter.reset();
        let surfaced: Error | undefined;
        try {
          await withSpan("test.slack.worker", {}, async () => {
            if (boundary === "outbox") await f.outboxPass();
            else await f.inboxPass();
          });
        } catch (cause) {
          if (cause instanceof Error) surfaced = cause;
        }
        expect(surfaced).toBeInstanceOf(Error);
        expect(surfaced?.message).toBe(
          boundary === "outbox" ? "integration_outbox_worker_failed" : "integration_routing_failed",
        );
        const span = exporter.getFinishedSpans().find((span) => span.name === "test.slack.worker");
        expect(span?.events.some((event) => event.name === "exception")).toBe(true);
        // The traced closed-code failure is observable without logging provider payloads.
        expect(span?.status.code).toBe(2);
        const telemetry = inspect(
          {
            surfaced,
            logs: [warn.mock.calls, error.mock.calls, info.mock.calls],
            spans: exporter.getFinishedSpans().map((span) => ({
              attributes: span.attributes,
              events: span.events,
              status: span.status,
            })),
          },
          { depth: null },
        );
        for (const sentinel of sentinels) expect(telemetry).not.toContain(sentinel);
      } finally {
        warn.mockRestore();
        error.mockRestore();
        info.mockRestore();
        await f.db.execute(sql.raw(`DROP TRIGGER IF EXISTS core_outbox_fault ON ${table}`));
        await f.db.execute(sql.raw("DROP FUNCTION IF EXISTS core_outbox_fault()"));
        f.dispose();
        await destroyTestDatabase(f.pglite);
      }
    },
  );
});
