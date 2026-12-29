import { z } from "zod";
import { setFileStorageForTests } from "@/server/storage";
import { resetServerEnvCache } from "@/env/server";
import { seedAccount } from "../helpers/secrets";
import { TEST_SPAWN_INCARNATION_ID, testSignalContext } from "../helpers/runtime-signal";
/**
 * Coverage for the HTML-snippet artifact classification + per-task `seq`
 * assignment for project-qualified artifact references.
 *
 * `handleRuntimeSignal({type:"AgentArtifact", ...})`:
 *  - classifies a `.diff`/`.patch` FILENAME into `diff`, and otherwise
 *    `mimeType` into `html-snippet` (text/html*), `screenshot` (image/*), or
 *    `file` (everything else) — see signals.ts `case "AgentArtifact"`.
 *  - assigns a per-task monotonic `seq` (1, 2, 3, ...) inside a `db.transaction`
 *    (MAX(seq)+1, retried up to 5 times on a unique `(task_id, seq)` conflict).
 *  - carries the assigned `seq` on the `ArtifactCreated` event payload as
 *    `artifactSeq`.
 *
 * This file drives `handleRuntimeSignal` directly (no real runtime/WS needed),
 * mirroring the pattern in `tests/mcp/dev-server.test.ts` and
 * `tests/api/artifact-file.test.ts`.
 */
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { and, asc, eq } from "drizzle-orm";
import { ulid } from "ulid";
import { agents, artifacts, events, users, members } from "@/server/db/schema";
import { publicFailureReason } from "@/server/engine/chat-failure-copy";
import type { RuntimeSignal } from "@/server/runtime/protocol";
import { handleRuntimeSignal } from "@/server/runtime/signals";
import type { RuntimeSignalContext } from "@/server/runtime/connection";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";

const uploadDirs: string[] = [];

async function createUploadsDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "unc-artifact-seq-"));
  uploadDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    uploadDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

beforeEach(() => {
  setFileStorageForTests("local", null);
  process.env.VITEST = "true";
  vi.clearAllMocks();
});

function mockWs(): import("ws").WebSocket {
  return {
    close: vi.fn(),
    send: vi.fn(),
    // eslint-disable-next-line @typescript-eslint/no-restricted-types
  } as unknown as import("ws").WebSocket;
}

/**
 * Build the account/user/member rows ourselves (rather than letting
 * `scaffoldTask` mint them) and key the slug off `taskNumber` — two
 * back-to-back `ulid()` calls in the same test can share the same
 * millisecond timestamp prefix, so slicing a fresh ulid for a slug (as
 * `scaffoldTask`'s own default path does) risks a unique-constraint
 * collision when this helper is invoked more than once per test.
 */
async function setupTaskWithRuntime(db: TestDb, taskNumber: number) {
  const accountId = ulid();
  const userId = ulid();
  await seedAccount(db, {
    id: accountId,
    slug: `sig-artifact-${String(taskNumber)}`,
    createdAt: new Date(),
  });
  await db
    .insert(users)
    .values({ id: userId, name: "testuser", email: `u-${String(taskNumber)}@test.local` });
  await db.insert(members).values({
    id: ulid(),
    organizationId: accountId,
    userId,
    role: "admin",
    createdAt: new Date(),
  });

  const { runtimeId } = await createTestRuntime(db, { accountId: accountId });
  const s = await scaffoldTask(db, {
    accountId,
    userId,
    taskNumber,
    taskSlug: `sig-artifact-${String(taskNumber)}`,
    withRuntime: { coordinatorRuntimeId: runtimeId },
    coordinatorState: "idle",
  });
  await db
    .update(agents)
    .set({ turnIncarnationId: TEST_SPAWN_INCARNATION_ID })
    .where(eq(agents.id, s.coordinator.id));
  return { runtimeId, agentId: s.coordinator.id, taskId: s.taskId };
}

async function sendArtifact(
  ctx: RuntimeSignalContext,
  agentId: number,
  opts: { mimeType: string; filename: string; title: string; contents?: string },
): Promise<void> {
  await handleRuntimeSignal(
    {
      type: "AgentArtifact",
      presentId: crypto.randomUUID(),
      executionGeneration: 0,
      spawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
      agentId: String(agentId),
      mimeType: opts.mimeType,
      filename: opts.filename,
      title: opts.title,
      contents: Buffer.from(opts.contents ?? "hello").toString("base64"),
    },
    { ...ctx, signalId: crypto.randomUUID() },
  );
}

describe("AgentArtifact signal — html-snippet classification", () => {
  it("classifies text/html mimeType as html-snippet and carries seq on the event", async () => {
    const { db, pglite } = await createTestDatabase();
    const uploadsDir = await createUploadsDir();
    process.env.UPLOADS_DIR = uploadsDir;
    resetServerEnvCache();
    try {
      const { runtimeId, agentId, taskId } = await setupTaskWithRuntime(db, 9001);
      const ctx: RuntimeSignalContext = testSignalContext({ runtimeId, ws: mockWs() });

      await sendArtifact(ctx, agentId, {
        mimeType: "text/html",
        filename: "report.html",
        title: "HTML report",
        contents: "<html><body>hi</body></html>",
      });

      const rows = await db.select().from(artifacts).where(eq(artifacts.taskId, taskId));
      expect(rows).toHaveLength(1);
      const row = rows[0];
      if (!row) throw new Error("expected artifact row");
      expect(row.type).toBe("html-snippet");
      expect(row.seq).toBe(1);

      const evRows = await db
        .select()
        .from(events)
        .where(and(eq(events.taskId, taskId), eq(events.eventType, "ArtifactCreated")));
      expect(evRows).toHaveLength(1);
      const payload = evRows[0]?.payload as { artifactType?: string; artifactSeq?: number };
      expect(payload.artifactType).toBe("html-snippet");
      expect(payload.artifactSeq).toBe(1);
    } finally {
      delete process.env.UPLOADS_DIR;
      resetServerEnvCache();
      await destroyTestDatabase(pglite);
    }
  });

  it("still classifies image/* as screenshot and arbitrary binary as file (regression)", async () => {
    const { db, pglite } = await createTestDatabase();
    const uploadsDir = await createUploadsDir();
    process.env.UPLOADS_DIR = uploadsDir;
    resetServerEnvCache();
    try {
      const { runtimeId, agentId, taskId } = await setupTaskWithRuntime(db, 9002);
      const ctx: RuntimeSignalContext = testSignalContext({ runtimeId, ws: mockWs() });

      await sendArtifact(ctx, agentId, {
        mimeType: "image/png",
        filename: "shot.png",
        title: "Shot",
      });
      await sendArtifact(ctx, agentId, {
        mimeType: "application/octet-stream",
        filename: "blob.bin",
        title: "Blob",
        // Real binary: UTF-8 text with no NUL byte would classify as `text`.
        contents: "\u0000\u0001binary",
      });

      const rows = await db
        .select()
        .from(artifacts)
        .where(eq(artifacts.taskId, taskId))
        .orderBy(asc(artifacts.seq));
      expect(rows).toHaveLength(2);
      expect(rows[0]?.type).toBe("screenshot");
      expect(rows[1]?.type).toBe("file");
    } finally {
      delete process.env.UPLOADS_DIR;
      resetServerEnvCache();
      await destroyTestDatabase(pglite);
    }
  });
});

describe("AgentArtifact signal — diff classification", () => {
  it("classifies a .diff / .patch filename as diff even when the runtime says octet-stream", async () => {
    // Extension, not mimeType: a runtime that predates `text/x-diff` in
    // `mime_from_extension` reports a patch as `application/octet-stream`, and
    // version skew must not cost the user the rendered diff.
    const { db, pglite } = await createTestDatabase();
    const uploadsDir = await createUploadsDir();
    process.env.UPLOADS_DIR = uploadsDir;
    resetServerEnvCache();
    try {
      const { runtimeId, agentId, taskId } = await setupTaskWithRuntime(db, 9005);
      const ctx: RuntimeSignalContext = testSignalContext({ runtimeId, ws: mockWs() });

      await sendArtifact(ctx, agentId, {
        mimeType: "application/octet-stream",
        filename: "changes.diff",
        title: "Changes",
        contents: "diff --git a/a.ts b/a.ts\n",
      });
      await sendArtifact(ctx, agentId, {
        mimeType: "text/x-diff",
        filename: "0001-feat.PATCH",
        title: "Patch",
        contents: "diff --git a/a.ts b/a.ts\n",
      });

      const rows = await db
        .select()
        .from(artifacts)
        .where(eq(artifacts.taskId, taskId))
        .orderBy(asc(artifacts.seq));
      expect(rows.map((r) => r.type)).toEqual(["diff", "diff"]);

      const evRows = await db
        .select()
        .from(events)
        .where(and(eq(events.taskId, taskId), eq(events.eventType, "ArtifactCreated")));
      expect(evRows.map((e) => (e.payload as { artifactType?: string }).artifactType)).toEqual([
        "diff",
        "diff",
      ]);
    } finally {
      delete process.env.UPLOADS_DIR;
      resetServerEnvCache();
      await destroyTestDatabase(pglite);
    }
  });

  it("does not steal an html or image artifact whose name merely mentions a patch", async () => {
    const { db, pglite } = await createTestDatabase();
    const uploadsDir = await createUploadsDir();
    process.env.UPLOADS_DIR = uploadsDir;
    resetServerEnvCache();
    try {
      const { runtimeId, agentId, taskId } = await setupTaskWithRuntime(db, 9006);
      const ctx: RuntimeSignalContext = testSignalContext({ runtimeId, ws: mockWs() });

      await sendArtifact(ctx, agentId, {
        mimeType: "text/html",
        filename: "patch-report.html",
        title: "Patch report",
        contents: "<html><body>hi</body></html>",
      });
      await sendArtifact(ctx, agentId, {
        mimeType: "image/png",
        filename: "diff.png",
        title: "Diff screenshot",
      });

      const rows = await db
        .select()
        .from(artifacts)
        .where(eq(artifacts.taskId, taskId))
        .orderBy(asc(artifacts.seq));
      expect(rows.map((r) => r.type)).toEqual(["html-snippet", "screenshot"]);
    } finally {
      delete process.env.UPLOADS_DIR;
      resetServerEnvCache();
      await destroyTestDatabase(pglite);
    }
  });
});

describe("AgentArtifact signal — Markdown classification", () => {
  it("classifies a .md filename from an older octet-stream runtime", async () => {
    const { db, pglite } = await createTestDatabase();
    const uploadsDir = await createUploadsDir();
    process.env.UPLOADS_DIR = uploadsDir;
    resetServerEnvCache();
    try {
      const { runtimeId, agentId, taskId } = await setupTaskWithRuntime(db, 9007);
      const ctx: RuntimeSignalContext = testSignalContext({ runtimeId, ws: mockWs() });
      await sendArtifact(ctx, agentId, {
        mimeType: "application/octet-stream",
        filename: "README.MD",
        title: "Readme",
        contents: "# Readme",
      });
      const [row] = await db.select().from(artifacts).where(eq(artifacts.taskId, taskId));
      expect(row?.type).toBe("markdown");
      const [event] = await db
        .select()
        .from(events)
        .where(and(eq(events.taskId, taskId), eq(events.eventType, "ArtifactCreated")));
      expect((event?.payload as { artifactType?: string } | undefined)?.artifactType).toBe(
        "markdown",
      );
    } finally {
      delete process.env.UPLOADS_DIR;
      resetServerEnvCache();
      await destroyTestDatabase(pglite);
    }
  });
});

describe("AgentArtifact signal — text and media classification", () => {
  it("classifies text by name or bytes and media by name from an octet-stream runtime", async () => {
    const { db, pglite } = await createTestDatabase();
    const uploadsDir = await createUploadsDir();
    process.env.UPLOADS_DIR = uploadsDir;
    resetServerEnvCache();
    try {
      const { runtimeId, agentId, taskId } = await setupTaskWithRuntime(db, 9008);
      const ctx: RuntimeSignalContext = testSignalContext({ runtimeId, ws: mockWs() });
      const sent: { filename: string; mimeType: string; contents?: string }[] = [
        { filename: "server.log", mimeType: "application/octet-stream" },
        { filename: "output", mimeType: "application/octet-stream" },
        { filename: "report.pdf", mimeType: "application/pdf" },
        { filename: "run.mov", mimeType: "application/octet-stream", contents: "\u0000moov" },
        { filename: "voice.mp3", mimeType: "application/octet-stream", contents: "\u0000ID3" },
        { filename: "blob", mimeType: "application/octet-stream", contents: "\u0000\u0001" },
      ];
      for (const item of sent) {
        await sendArtifact(ctx, agentId, { ...item, title: item.filename });
      }
      const rows = await db
        .select()
        .from(artifacts)
        .where(eq(artifacts.taskId, taskId))
        .orderBy(asc(artifacts.seq));
      expect(rows.map((r) => r.type)).toEqual(["text", "text", "pdf", "video", "audio", "file"]);
      const evRows = await db
        .select()
        .from(events)
        .where(and(eq(events.taskId, taskId), eq(events.eventType, "ArtifactCreated")))
        .orderBy(asc(events.id));
      expect(evRows.map((e) => (e.payload as { artifactType?: string }).artifactType)).toEqual([
        "text",
        "text",
        "pdf",
        "video",
        "audio",
        "file",
      ]);
    } finally {
      delete process.env.UPLOADS_DIR;
      resetServerEnvCache();
      await destroyTestDatabase(pglite);
    }
  });
});

describe("AgentArtifact signal — per-task seq assignment", () => {
  it("assigns monotonic, unique seqs (1..n) across sequential inserts for the same task", async () => {
    const { db, pglite } = await createTestDatabase();
    const uploadsDir = await createUploadsDir();
    process.env.UPLOADS_DIR = uploadsDir;
    resetServerEnvCache();
    try {
      const { runtimeId, agentId, taskId } = await setupTaskWithRuntime(db, 9003);
      const ctx: RuntimeSignalContext = testSignalContext({ runtimeId, ws: mockWs() });

      for (let i = 0; i < 3; i++) {
        await sendArtifact(ctx, agentId, {
          mimeType: "text/html",
          filename: `f${String(i)}.html`,
          title: `f${String(i)}`,
        });
      }

      const rows = await db
        .select()
        .from(artifacts)
        .where(eq(artifacts.taskId, taskId))
        .orderBy(asc(artifacts.seq));
      expect(rows.map((r) => r.seq)).toEqual([1, 2, 3]);
      // Unique per task.
      expect(new Set(rows.map((r) => r.seq)).size).toBe(3);
    } finally {
      delete process.env.UPLOADS_DIR;
      resetServerEnvCache();
      await destroyTestDatabase(pglite);
    }
  });

  it("exercises the transaction/retry path under concurrent inserts for the same task (two distinct sequential seqs)", async () => {
    const { db, pglite } = await createTestDatabase();
    const uploadsDir = await createUploadsDir();
    process.env.UPLOADS_DIR = uploadsDir;
    resetServerEnvCache();
    try {
      const { runtimeId, agentId, taskId } = await setupTaskWithRuntime(db, 9004);
      const ctx: RuntimeSignalContext = testSignalContext({ runtimeId, ws: mockWs() });

      // Fire two AgentArtifact signals concurrently for the same task — both
      // race to read MAX(seq) and insert; the unique index + bounded retry in
      // signals.ts must serialize them onto distinct seqs, never a collision.
      await Promise.all([
        sendArtifact(ctx, agentId, { mimeType: "text/html", filename: "a.html", title: "A" }),
        sendArtifact(ctx, agentId, { mimeType: "text/html", filename: "b.html", title: "B" }),
      ]);

      const rows = await db.select().from(artifacts).where(eq(artifacts.taskId, taskId));
      expect(rows).toHaveLength(2);
      const seqs = rows.map((r) => r.seq).sort((a, b) => a - b);
      expect(seqs).toEqual([1, 2]);
    } finally {
      delete process.env.UPLOADS_DIR;
      resetServerEnvCache();
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps seq sequences independent across different tasks", async () => {
    const { db, pglite } = await createTestDatabase();
    const uploadsDir = await createUploadsDir();
    process.env.UPLOADS_DIR = uploadsDir;
    resetServerEnvCache();
    try {
      const taskA = await setupTaskWithRuntime(db, 9005);
      const taskB = await setupTaskWithRuntime(db, 9006);
      const ctxA: RuntimeSignalContext = testSignalContext({
        runtimeId: taskA.runtimeId,
        ws: mockWs(),
      });
      const ctxB: RuntimeSignalContext = testSignalContext({
        runtimeId: taskB.runtimeId,
        ws: mockWs(),
      });

      // Two artifacts on task A, one on task B.
      await sendArtifact(ctxA, taskA.agentId, {
        mimeType: "text/html",
        filename: "a1.html",
        title: "A1",
      });
      await sendArtifact(ctxA, taskA.agentId, {
        mimeType: "text/html",
        filename: "a2.html",
        title: "A2",
      });
      await sendArtifact(ctxB, taskB.agentId, {
        mimeType: "text/html",
        filename: "b1.html",
        title: "B1",
      });

      const rowsA = await db
        .select()
        .from(artifacts)
        .where(eq(artifacts.taskId, taskA.taskId))
        .orderBy(asc(artifacts.seq));
      const rowsB = await db
        .select()
        .from(artifacts)
        .where(eq(artifacts.taskId, taskB.taskId))
        .orderBy(asc(artifacts.seq));

      expect(rowsA.map((r) => r.seq)).toEqual([1, 2]);
      // Task B's first artifact also starts at seq 1 — independent per-task counters.
      expect(rowsB.map((r) => r.seq)).toEqual([1]);
    } finally {
      delete process.env.UPLOADS_DIR;
      resetServerEnvCache();
      await destroyTestDatabase(pglite);
    }
  });
});

describe("streamed presented artifact completion", () => {
  it("streams 50 MiB, completes one artifact and event, and admits replay without another body", async () => {
    const { db, pglite } = await createTestDatabase();
    process.env.UPLOADS_DIR = await createUploadsDir();
    resetServerEnvCache();
    const { POST } = await import("@/app/api/artifact-upload/[presentId]/route");
    const { signArtifactUploadToken, verifyArtifactUploadToken } =
      await import("@/server/engine/artifact-upload");
    const { signArtifactReadToken } = await import("@/server/engine/artifact-file");
    const { registerArtifactHint } = await import("@/server/runtime/artifact-waiter");
    const { agents, fileBlobs } = await import("@/server/db/schema");
    const { Readable } = await import("node:stream");
    try {
      const owner = await setupTaskWithRuntime(db, 9901);
      const incarnation = crypto.randomUUID();
      await db
        .update(agents)
        .set({ turnIncarnationId: incarnation })
        .where(eq(agents.id, owner.agentId));
      const presentId = ulid();
      const claims = {
        agentId: owner.agentId,
        taskId: owner.taskId,
        title: "Large report",
        executionGeneration: 0,
        spawnIncarnationId: incarnation,
        maxBytes: 1073741824,
      };
      const token = await signArtifactUploadToken(presentId, claims);
      expect(await verifyArtifactUploadToken(token, "wrong-present")).toBeNull();
      expect(
        await verifyArtifactUploadToken(await signArtifactReadToken(presentId), presentId),
      ).toBeNull();
      expect(
        await verifyArtifactUploadToken(
          await signArtifactUploadToken(presentId, claims, -1),
          presentId,
        ),
      ).toBeNull();
      const chunk = Buffer.alloc(1024 * 1024, "x");
      let chunks = 0;
      function* source() {
        for (let i = 0; i < 50; i++) {
          chunks++;
          yield chunk;
        }
      }
      const url = `http://localhost/api/artifact-upload/${presentId}?token=${encodeURIComponent(token)}`;
      const request = new Request(url, {
        method: "POST",
        body: Readable.toWeb(Readable.from(source())) as ReadableStream<Uint8Array>,
        headers: {
          "content-length": String(50 * chunk.length),
          "x-unc-filename": "large.txt",
          "x-unc-mime-type": "text/plain",
        },
        ...{ duplex: "half" },
      });
      const hint = registerArtifactHint(presentId, 1000);
      try {
        const result = await POST(request, { params: Promise.resolve({ presentId }) });
        expect(result.status).toBe(201);
        const completed = z.object({ id: z.string(), seq: z.number() }).parse(await result.json());
        expect(chunks).toBe(50);
        await hint.settled;
        const rows = await db.select().from(artifacts).where(eq(artifacts.presentId, presentId));
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
          id: completed.id,
          seq: completed.seq,
          type: "text",
          refData: { filename: "large.txt", mimeType: "text/plain" },
        });
        const [blob] = await db
          .select()
          .from(fileBlobs)
          .where(eq(fileBlobs.id, rows[0]?.blobId ?? ""));
        expect(blob).toMatchObject({ state: "live", sizeBytes: 50 * chunk.length });
        const replay = await POST(new Request(url, { method: "POST" }), {
          params: Promise.resolve({ presentId }),
        });
        expect(replay.status).toBe(200);
        expect(await replay.json()).toEqual(completed);
        await handleRuntimeSignal(
          {
            type: "AgentArtifact",
            agentId: String(owner.agentId),
            executionGeneration: 0,
            spawnIncarnationId: incarnation,
            presentId,
            filename: "other.txt",
            mimeType: "text/plain",
            title: "Replay",
            contents: Buffer.from("replay").toString("base64"),
          },
          testSignalContext({ runtimeId: owner.runtimeId, ws: mockWs() }),
        );
        expect(
          await db.select().from(artifacts).where(eq(artifacts.presentId, presentId)),
        ).toHaveLength(1);
        expect(
          await db
            .select()
            .from(events)
            .where(and(eq(events.taskId, owner.taskId), eq(events.eventType, "ArtifactCreated"))),
        ).toHaveLength(1);
      } finally {
        hint.release();
      }
      async function denied(headers: HeadersInit, uploadToken = token) {
        const id = ulid();
        const signed =
          uploadToken === token ? await signArtifactUploadToken(id, claims) : uploadToken;
        return POST(
          new Request(
            `http://localhost/api/artifact-upload/${id}?token=${encodeURIComponent(signed)}`,
            { method: "POST", headers, body: "x" },
          ),
          { params: Promise.resolve({ presentId: id }) },
        );
      }
      expect((await denied({}, "wrong-token")).status).toBe(401);
      expect((await denied({ "content-length": "1073741825" })).status).toBe(413);
      expect((await denied({ "content-length": "1", "x-unc-filename": "../bad" })).status).toBe(
        400,
      );
      expect((await denied({ "content-length": "2", "x-unc-filename": "short.txt" })).status).toBe(
        400,
      );
      const cappedId = ulid();
      const cappedToken = await signArtifactUploadToken(cappedId, { ...claims, maxBytes: 1 });
      const cappedRequest = () =>
        new Request(
          `http://localhost/api/artifact-upload/${cappedId}?token=${encodeURIComponent(cappedToken)}`,
          {
            method: "POST",
            body: "xx",
            headers: { "content-length": "2", "x-unc-filename": "report.txt" },
          },
        );
      expect(
        (await POST(cappedRequest(), { params: Promise.resolve({ presentId: cappedId }) })).status,
      ).toBe(413);
      process.env.UNC_MAX_AGENT_FILE_BYTES = "1";
      resetServerEnvCache();
      expect((await denied({ "content-length": "2" })).status).toBe(413);
      delete process.env.UNC_MAX_AGENT_FILE_BYTES;
      resetServerEnvCache();
      await db.update(agents).set({ executionGeneration: 1 }).where(eq(agents.id, owner.agentId));
      expect((await denied({ "content-length": "1" })).status).toBe(409);
    } finally {
      delete process.env.UPLOADS_DIR;
      delete process.env.UNC_MAX_AGENT_FILE_BYTES;
      resetServerEnvCache();
      await destroyTestDatabase(pglite);
    }
  });
});

it("fences failed presentations and reads their durable error without a local wake", async () => {
  const { db, pglite } = await createTestDatabase();
  const { agents, presentedArtifactFailures } = await import("@/server/db/schema");
  const { waitForPresentedArtifact } = await import("@/server/engine/presented-artifact-wait");
  try {
    const owner = await setupTaskWithRuntime(db, 9902);
    const incarnation = crypto.randomUUID();
    await db
      .update(agents)
      .set({ turnIncarnationId: incarnation })
      .where(eq(agents.id, owner.agentId));
    const presentId = ulid();
    const signal = {
      type: "AgentArtifactFailed" as const,
      agentId: String(owner.agentId),
      presentId,
      executionGeneration: 0,
      spawnIncarnationId: incarnation,
      error: "Upload failed",
    };
    await handleRuntimeSignal(
      { ...signal, spawnIncarnationId: crypto.randomUUID() },
      testSignalContext({
        runtimeId: owner.runtimeId,
        ws: mockWs(),
        signalId: crypto.randomUUID(),
      }),
    );
    expect(await db.select().from(presentedArtifactFailures)).toHaveLength(0);
    await handleRuntimeSignal(
      signal,
      testSignalContext({
        runtimeId: owner.runtimeId,
        ws: mockWs(),
        signalId: crypto.randomUUID(),
      }),
    );
    await expect(
      waitForPresentedArtifact(
        db,
        { ...owner, presentId },
        new Promise<void>(() => undefined),
        Date.now() + 1000,
      ),
    ).rejects.toThrow("Upload failed");
  } finally {
    await destroyTestDatabase(pglite);
  }
});

describe("RuntimeOperationFailed signal", () => {
  it("records a proven WorktreeStatus timeout once for the current incarnation", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { taskId, agentId, runtimeId } = await setupTaskWithRuntime(db, 9022);
      const spawnIncarnationId = crypto.randomUUID();
      await db
        .update(agents)
        .set({ executionGeneration: 7, turnIncarnationId: spawnIncarnationId })
        .where(eq(agents.id, agentId));
      const failed = {
        type: "RuntimeOperationFailed",
        failureId: crypto.randomUUID(),
        operation: "worktree_status",
        scope: {
          kind: "execution",
          agentId: String(agentId),
          executionGeneration: 7,
          spawnIncarnationId,
        },
        cause: "timeout",
        error: "private git timeout details",
      } as const satisfies RuntimeSignal;
      const send = (signal: RuntimeSignal) =>
        handleRuntimeSignal(
          signal,
          testSignalContext({ runtimeId, signalId: crypto.randomUUID() }),
        );
      const notices = () =>
        db.select().from(events).where(eq(events.eventType, "SystemExternalFailed"));
      await send({ ...failed, scope: { ...failed.scope, executionGeneration: 6 } });
      expect(await notices()).toEqual([]);
      await expect(send(failed)).resolves.toMatchObject({ ack: "completed" });
      await send({ ...failed, failureId: crypto.randomUUID() });
      expect(await notices()).toMatchObject([
        {
          taskId,
          agentId,
          dedupeKey: `worktree-status-failed:${agentId}:7:${spawnIncarnationId}`,
          payload: {
            type: "SystemExternalFailed",
            operation: "git_status",
            reason: publicFailureReason("timeout"),
          },
        },
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("reports only exact execution and cleanup owners, once per failure id", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId, agentId, taskId } = await setupTaskWithRuntime(db, 9020);
      const other = await setupTaskWithRuntime(db, 9021);
      const spawnIncarnationId = crypto.randomUUID();
      await db
        .update(agents)
        .set({ executionGeneration: 7, turnIncarnationId: spawnIncarnationId })
        .where(eq(agents.id, agentId));
      const ctx = testSignalContext({ runtimeId, ws: mockWs() });
      const execution = {
        type: "RuntimeOperationFailed",
        failureId: crypto.randomUUID(),
        operation: "linked_repo_checkout",
        scope: {
          kind: "execution",
          agentId: String(agentId),
          executionGeneration: 7,
          spawnIncarnationId,
        },
        cause: "git_command_failed",
        error: "private diagnostic",
      } as const satisfies RuntimeSignal;
      const send = (signal: RuntimeSignal, runtime = runtimeId) =>
        handleRuntimeSignal(signal, {
          ...testSignalContext({ runtimeId: runtime, ws: ctx.ws }),
          signalId: crypto.randomUUID(),
        });
      const report = () =>
        db.select().from(events).where(eq(events.eventType, "SystemExternalFailed"));
      await send(execution, other.runtimeId);
      await send({ ...execution, scope: { ...execution.scope, executionGeneration: 6 } });
      await send({
        ...execution,
        scope: { ...execution.scope, spawnIncarnationId: crypto.randomUUID() },
      });
      await send({
        ...execution,
        operation: "prepare_repo",
        scope: { kind: "command", commandId: "prepare" },
      });
      await send({ ...execution, operation: "snapshot_upload", scope: { kind: "runtime" } });
      expect(await report()).toEqual([]);
      await send(execution);
      await send(execution);
      expect(await report()).toMatchObject([
        {
          taskId,
          agentId,
          dedupeKey: `runtime-failure:${runtimeId}:${execution.failureId}`,
          payload: {
            type: "SystemExternalFailed",
            operation: "linked_repo",
            reason: publicFailureReason("git_command_failed"),
          },
        },
      ]);
      for (const [cause, reason] of [
        ["git_command_failed", "git_command_failed"],
        ["timeout", "timeout"],
        ["unknown", "cleanup_command_failed"],
      ] as const) {
        const cleanupId = crypto.randomUUID();
        await send({
          ...execution,
          failureId: cleanupId,
          operation: "clean_worktree",
          cause,
          scope: {
            kind: "cleanup",
            agentId: String(agentId),
            executionGeneration: 7,
            commandId: "cleanup",
          },
        });
        expect(await report()).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              taskId,
              agentId,
              dedupeKey: `runtime-failure:${runtimeId}:${cleanupId}`,
              payload: {
                type: "SystemExternalFailed",
                operation: "clean_worktree",
                reason: publicFailureReason(reason),
              },
            }),
          ]),
        );
      }
      const snapshotUpload = {
        ...execution,
        failureId: `snapshot:${crypto.randomUUID()}:upload`,
        operation: "snapshot_upload",
        cause: "runtime_auth_rejected",
        error: "private snapshot upload diagnostic",
      } as const satisfies RuntimeSignal;
      await send(snapshotUpload);
      await send(snapshotUpload);
      const reports = await report();
      expect(reports).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            taskId,
            agentId,
            dedupeKey: `runtime-failure:${runtimeId}:${snapshotUpload.failureId}`,
            payload: {
              type: "SystemExternalFailed",
              operation: "snapshot",
              reason:
                "The server rejected this runtime's API key. Verify the runtime's configured key (UNC_RUNTIME_API_KEY), replace it if needed, then restart the runtime to reconnect",
            },
          }),
        ]),
      );
      expect(reports).toHaveLength(5);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
