import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ulid } from "ulid";
import { POST as postExport } from "@/app/api/session-export/[exportId]/route";
import { GET as downloadExport } from "@/app/api/session-export/[exportId]/download/route";
import { signSessionExportToken } from "@/server/engine/session-export";
import { getExport, registerExport, waitForExport } from "@/server/engine/session-export-store";
import {
  createSessionExportWaiter,
  setSessionExportWaiterForTests,
} from "@/server/runtime/session-export-waiter";
import { eq, sql } from "drizzle-orm";
import { expect, it, vi } from "vitest";
import { POST } from "@/app/api/upload/route";
import { GET as getUpload } from "@/app/api/upload/[id]/route";
import { GET as getArtifact } from "@/app/api/artifact-file/[artifactId]/route";
import { resetServerEnvCache } from "@/env/server";
import { getAuth } from "@/server/auth/auth";
import {
  agents,
  artifacts,
  fileBlobs,
  storageMaintenance,
  tasks,
  uploads,
} from "@/server/db/schema";
import { signArtifactReadToken } from "@/server/engine/artifact-file";
import { signUploadToken } from "@/server/engine/uploads";
import { handleRuntimeSignal } from "@/server/runtime/signals";
import { createFileStorage, setFileStorageForTests } from "@/server/storage";
import { PRIVATE_CACHE_CONTROL } from "@/server/storage/file-storage";
import {
  claimBlobDeletes,
  deleteClaimedBlob,
  seedStorageMaintenance,
  STORAGE_REFERENCE_RECHECK_MS,
  transitionStorageBlobs,
} from "@/server/storage/maintenance";
import { S3FileStorage } from "@/server/storage/s3";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask, signUpAndCreateOrganization } from "../helpers/fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { TEST_SPAWN_INCARNATION_ID, testSignalContext } from "../helpers/runtime-signal";
import { describeS3, s3FixtureConfig } from "../helpers/s3-fixture";

function redirect(response: Response): URL {
  expect(response.status).toBe(302);
  expect(response.headers.get("Cache-Control")).toContain("no-store");
  const location = response.headers.get("Location");
  if (!location) throw new Error("Missing presigned redirect");
  return new URL(location);
}

async function checkRange(url: URL, bytes: Buffer, type: string, filename: string) {
  const response = await fetch(url, { headers: { Range: "bytes=1-4" } });
  expect(response.status).toBe(206);
  expect(response.headers.get("Content-Range")).toBe(`bytes 1-4/${String(bytes.length)}`);
  expect(response.headers.get("Content-Type")).toBe(type);
  expect(response.headers.get("Content-Disposition")).toContain(`inline; filename="${filename}"`);
  expect(response.headers.get("Cache-Control")).toBe(PRIVATE_CACHE_CONTROL);
  expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes.subarray(1, 5));
}

describeS3("shared S3 objects across app replicas", () => {
  it("writes on A and previews, streams capabilities, downloads, clones and collects on B", async () => {
    const { db, pglite } = await createTestDatabase();
    const config = s3FixtureConfig();
    const roots = await Promise.all(
      ["a", "b"].map((name) => fs.mkdtemp(path.join(os.tmpdir(), `unc-replica-${name}-`))),
    );
    const replicas = roots.map((root) => ({
      root,
      storage: createFileStorage({ backend: "s3", ...config }),
      waiter: createSessionExportWaiter(),
    }));
    const [a, b] = replicas;
    if (!a || !b) throw new Error("Both replicas are required");
    const ownedKeys = new Set<string>();
    let exportId: string | undefined;
    try {
      expect(a.storage).not.toBe(b.storage);
      for (const [name, value] of Object.entries({
        FILE_STORAGE_BACKEND: "s3",
        FILE_STORAGE_PROXY_PREVIEWS: "false",
        S3_ENDPOINT: config.endpoint,
        S3_PUBLIC_ENDPOINT: config.publicEndpoint,
        S3_BUCKET: config.bucket,
        S3_REGION: config.region,
        S3_FORCE_PATH_STYLE: "true",
        AWS_ACCESS_KEY_ID: config.accessKeyId,
        AWS_SECRET_ACCESS_KEY: config.secretAccessKey,
      }))
        vi.stubEnv(name, value);
      function activate(replica: (typeof replicas)[number]) {
        vi.stubEnv("UPLOADS_DIR", replica.root);
        resetServerEnvCache();
        setFileStorageForTests("local", null);
        setFileStorageForTests("s3", replica.storage);
        setSessionExportWaiterForTests(replica.waiter);
      }
      activate(a);
      const unique = randomUUID();
      const { headers, organizationId, userId } = await signUpAndCreateOrganization({
        auth: await getAuth(),
        email: `${unique}@example.com`,
        password: "password12345",
        handle: `rep${unique.slice(0, 8)}`,
        organizationHandle: `replica-${unique.slice(0, 8)}`,
      });
      const { runtimeId } = await createTestRuntime(db, {
        accountId: organizationId,
      });
      const task = await scaffoldTask(db, {
        accountId: organizationId,
        userId,
        taskNumber: 1,
        taskSlug: "replica-storage",
        withRuntime: { coordinatorRuntimeId: runtimeId },
        coordinatorState: "idle",
      });
      await db
        .update(agents)
        .set({ turnIncarnationId: TEST_SPAWN_INCARNATION_ID })
        .where(eq(agents.id, task.coordinator.id));
      const uploadBytes = Buffer.from("0123456789 upload on A\n");
      const artifactBytes = Buffer.from("0123456789 video on A\n");
      const form = new FormData();
      form.set("projectId", task.projectId);
      form.set("taskId", task.taskId);
      form.set("file", new File([uploadBytes], "notes.txt", { type: "text/plain" }));
      const posted = await POST(
        new Request("http://localhost/api/upload", { method: "POST", headers, body: form }),
      );
      expect(posted.status).toBe(200);
      const upload = (await posted.json()) as { id: string };
      await handleRuntimeSignal(
        {
          type: "AgentArtifact",
          presentId: crypto.randomUUID(),
          executionGeneration: 0,
          spawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
          agentId: String(task.coordinator.id),
          mimeType: "video/mp4",
          filename: "clip.mp4",
          title: "Replica clip",
          contents: artifactBytes.toString("base64"),
        },
        testSignalContext({ runtimeId }),
      );
      const [artifact] = await db.select().from(artifacts).where(eq(artifacts.taskId, task.taskId));
      if (!artifact) throw new Error("Missing runtime artifact");
      expect(artifact.blobId).toBeTruthy();
      expect(artifact.refData).not.toHaveProperty("storedPath");
      const sourceBlobs = await db.select().from(fileBlobs);
      expect(sourceBlobs).toHaveLength(2);
      expect(sourceBlobs.every((blob) => blob.backend === "s3" && blob.state === "live")).toBe(
        true,
      );
      sourceBlobs.forEach((blob) => ownedKeys.add(blob.objectKey));

      activate(b);
      const uploadRoute = (query = "", requestHeaders = headers) =>
        getUpload(
          new Request(`http://localhost/api/upload/${upload.id}${query}`, {
            headers: requestHeaders,
          }),
          { params: Promise.resolve({ id: upload.id }) },
        );
      const artifactRoute = (query = "", requestHeaders = headers) =>
        getArtifact(
          new Request(`http://localhost/api/artifact-file/${artifact.id}${query}`, {
            headers: requestHeaders,
          }),
          { params: Promise.resolve({ artifactId: artifact.id }) },
        );
      const uploadPreview = redirect(await uploadRoute());
      const artifactPreview = redirect(await artifactRoute());
      expect(uploadPreview.origin).toBe(new URL(config.publicEndpoint).origin);
      expect(artifactPreview.origin).toBe(new URL(config.publicEndpoint).origin);
      await checkRange(uploadPreview, uploadBytes, "text/plain; charset=utf-8", "notes.txt");
      await checkRange(artifactPreview, artifactBytes, "video/mp4", "clip.mp4");

      for (const [route, token, bytes] of [
        [uploadRoute, await signUploadToken(upload.id), uploadBytes],
        [artifactRoute, await signArtifactReadToken(artifact.id), artifactBytes],
      ] as const) {
        const response = await route(
          `?token=${encodeURIComponent(token)}&download=1`,
          new Headers({ Range: "bytes=1-4" }),
        );
        expect(response.status).toBe(206);
        expect(response.headers.get("Location")).toBeNull();
        expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
        expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes.subarray(1, 5));
        const wrongId = await route(
          `?token=${encodeURIComponent(await signUploadToken(randomUUID()))}`,
          new Headers(),
        );
        expect(wrongId.status).toBe(401);
        expect(wrongId.headers.get("Location")).toBeNull();
        const denied = await route("", new Headers());
        expect(denied.status).toBe(401);
        expect(denied.headers.get("Location")).toBeNull();
      }
      for (const [route, bytes, filename] of [
        [uploadRoute, uploadBytes, "notes.txt"],
        [artifactRoute, artifactBytes, "clip.mp4"],
      ] as const) {
        const downloaded = await fetch(redirect(await route("?download=1")));
        expect(downloaded.status).toBe(200);
        expect(downloaded.headers.get("Content-Disposition")).toContain(
          `attachment; filename="${filename}"`,
        );
        expect(Buffer.from(await downloaded.arrayBuffer())).toEqual(bytes);
      }

      await db
        .update(tasks)
        .set({ brief: "", content: `See [notes](upload://${upload.id})` })
        .where(eq(tasks.id, task.taskId));
      const caller = appRouter.createCaller(await createTRPCContext(headers));
      const cloned = await caller.task.duplicate({
        projectId: task.projectId,
        sourceTaskId: task.taskId,
      });
      const [copy] = await db.select().from(uploads).where(eq(uploads.taskId, cloned.id));
      if (!copy?.blobId) throw new Error("Clone did not publish its upload");
      expect(copy.id).not.toBe(upload.id);
      expect(copy.storedPath).toBeNull();
      expect(cloned.content).toContain(`upload://${copy.id}`);
      expect(cloned.content).not.toContain(`upload://${upload.id}`);
      const [copyBlob] = await db.select().from(fileBlobs).where(eq(fileBlobs.id, copy.blobId));
      if (!copyBlob) throw new Error("Missing cloned blob");
      ownedKeys.add(copyBlob.objectKey);
      expect(sourceBlobs.map((blob) => blob.objectKey)).not.toContain(copyBlob.objectKey);
      const copied = await getUpload(
        new Request(`http://localhost/api/upload/${copy.id}`, { headers }),
        { params: Promise.resolve({ id: copy.id }) },
      );
      expect(Buffer.from(await (await fetch(redirect(copied))).arrayBuffer())).toEqual(uploadBytes);

      await seedStorageMaintenance(db);
      const claim = { token: randomUUID() };
      await db.update(storageMaintenance).set({
        claimToken: claim.token,
        claimUntil: sql`clock_timestamp() + interval '10 minutes'`,
      });
      await db.update(fileBlobs).set({ createdAt: sql`clock_timestamp() - interval '1 hour'` });
      await caller.upload.delete({ id: upload.id });
      await db.delete(artifacts).where(eq(artifacts.id, artifact.id));
      expect((await uploadRoute()).status).toBe(404);
      expect((await artifactRoute()).status).toBe(404);
      await transitionStorageBlobs(db, claim);
      const deletes = await claimBlobDeletes(db, claim);
      expect(new Set(deletes.map((blob) => blob.id))).toEqual(
        new Set(sourceBlobs.map((blob) => blob.id)),
      );
      for (const blob of deletes) expect(await deleteClaimedBlob(db, blob)).toBe(true);
      for (const blob of sourceBlobs) expect(await b.storage.stat(blob.objectKey)).toBeNull();
      expect(await b.storage.stat(copyBlob.objectKey)).toEqual({ size: uploadBytes.length });
      await caller.upload.delete({ id: copy.id });
      expect((await transitionStorageBlobs(db, claim)).references).toBe(0);
      expect(await claimBlobDeletes(db, claim)).toEqual([]);
      await db
        .update(fileBlobs)
        .set({ referenceCheckedAt: new Date(Date.now() - STORAGE_REFERENCE_RECHECK_MS) })
        .where(eq(fileBlobs.id, copyBlob.id));
      await transitionStorageBlobs(db, claim);
      for (const blob of await claimBlobDeletes(db, claim))
        expect(await deleteClaimedBlob(db, blob)).toBe(true);
      expect(await b.storage.stat(copyBlob.objectKey)).toBeNull();
      expect(await db.select().from(fileBlobs)).toEqual([]);
      activate(a);
      exportId = ulid();
      const meta = {
        exportId,
        taskId: task.taskId,
        agentId: task.coordinator.id,
        accountId: organizationId,
        requestedBy: userId,
        projectId: task.projectId,
        filename: "session.zip",
        createdAt: Date.now(),
      };
      await registerExport(db, meta);
      const hint = a.waiter.register(meta);
      hint.catch(() => undefined);
      const completionOnA = waitForExport(db, exportId, hint);
      const zip = Buffer.from("PK\x03\x04 session bytes posted to B");
      activate(b);
      const token = await signSessionExportToken(exportId);
      const postedExport = await postExport(
        new Request(
          `http://localhost/api/session-export/${exportId}?token=${encodeURIComponent(token)}`,
          {
            method: "POST",
            body: zip,
            headers: { "Content-Length": String(zip.length) },
          },
        ),
        { params: Promise.resolve({ exportId }) },
      );
      expect(postedExport.status).toBe(204);
      expect(a.waiter.count()).toBe(1);
      expect(b.waiter.count()).toBe(0);
      activate(a);
      expect(await completionOnA).toBe(true);
      const completed = await getExport(db, exportId);
      expect(completed?.state).toBe("completed");
      if (!completed?.blobId) throw new Error("Export did not publish a blob");
      const [exportBlob] = await db
        .select()
        .from(fileBlobs)
        .where(eq(fileBlobs.id, completed.blobId));
      if (!exportBlob) throw new Error("Missing export object");
      ownedKeys.add(exportBlob.objectKey);
      expect(await a.storage.stat(exportBlob.objectKey)).toEqual({ size: zip.length });
      a.waiter.reject(exportId, "test observed durable completion");
      await hint.catch(() => undefined);
      activate(b);
      const download = () =>
        downloadExport(
          new Request(`http://localhost/api/session-export/${exportId}/download`, { headers }),
          { params: Promise.resolve({ exportId: meta.exportId }) },
        );
      const exported = await download();
      expect(exported.status).toBe(200);
      expect(exported.headers.get("Location")).toBeNull();
      expect(exported.headers.get("Content-Type")).toBe("application/zip");
      expect(exported.headers.get("Content-Disposition")).toContain(
        'attachment; filename="session.zip"',
      );
      expect(Buffer.from(await exported.arrayBuffer())).toEqual(zip);
      expect((await download()).status).toBe(404);
      await vi.waitFor(async () => {
        expect((await getExport(db, meta.exportId))?.blobId).toBeNull();
      });
      for (const blob of await claimBlobDeletes(db, claim))
        expect(await deleteClaimedBlob(db, blob)).toBe(true);
      expect(await b.storage.stat(exportBlob.objectKey)).toBeNull();
      expect(await db.select().from(fileBlobs)).toEqual([]);
      for (const root of roots) expect(await fs.readdir(root)).toEqual([]);
    } finally {
      try {
        const remaining = await db.select().from(fileBlobs);
        remaining.forEach((blob) => ownedKeys.add(blob.objectKey));
        await Promise.all([...ownedKeys].map((key) => b.storage.delete(key)));
      } finally {
        for (const { storage, waiter } of replicas) {
          if (exportId) waiter.reject(exportId, "test teardown");
          if (storage instanceof S3FileStorage) {
            storage.ioClient.destroy();
            storage.signingClient.destroy();
          }
        }
        setSessionExportWaiterForTests(createSessionExportWaiter());
        setFileStorageForTests("s3", null);
        setFileStorageForTests("local", null);
        vi.unstubAllEnvs();
        resetServerEnvCache();
        await destroyTestDatabase(pglite);
        await Promise.all(roots.map((root) => fs.rm(root, { recursive: true, force: true })));
      }
    }
  });
});

describeS3("independent Redis control-plane processes", () => {
  it.skipIf(!process.env.UNC_TEST_REDIS_URL || !process.env.UNC_TEST_POSTGRES_URL)(
    "routes browser updates and runtime commands across two processes with shared S3",
    async () => {
      const { createPostgresTestEnv } = await import("../helpers/postgres");
      const { startReplicaProcess } = await import("../helpers/replica");
      const { setTestDb } = await import("@/server/db/client");
      const { resetAuthForTests } = await import("@/server/auth/instance-cache");
      const { drizzle } = await import("drizzle-orm/node-postgres");
      const { appRelations, agents, members } = await import("@/server/db/schema");
      const { default: RuntimeWebSocket } = await import("../helpers/runtime-test-websocket");
      const { default: WebSocket } = await import("ws");
      const { signalEnvelope, TEST_RUNTIME_INSTANCE_ID } =
        await import("../helpers/runtime-signal");
      const { RUNTIME_PROTOCOL_VERSION } = await import("@/server/runtime/protocol");
      const { waitFor } = await import("../helpers/assert");
      const pg = await createPostgresTestEnv({
        label: "replica-processes",
        schema: { kind: "app" },
      });
      const db = drizzle({ client: pg.pool(10), relations: appRelations });
      setTestDb(db);
      resetAuthForTests();
      const config = s3FixtureConfig();
      const storage = new S3FileStorage(config);
      const key = `tests/${randomUUID()}/replica-shared`;
      const processes: Awaited<ReturnType<typeof startReplicaProcess>>[] = [];
      const sockets: import("ws").WebSocket[] = [];
      const rawText = (raw: import("ws").RawData) =>
        Buffer.isBuffer(raw)
          ? raw.toString("utf8")
          : Array.isArray(raw)
            ? Buffer.concat(raw).toString("utf8")
            : Buffer.from(raw).toString("utf8");
      const origin = process.env.UNC_PUBLIC_URL ?? "http://localhost:3000";
      try {
        const unique = randomUUID().slice(0, 8);
        const identity = await signUpAndCreateOrganization({
          auth: await getAuth(),
          email: `replica-process-${unique}@example.com`,
          password: "password12345",
          handle: `repp${unique}`,
          organizationHandle: `repp-${unique}`,
        });
        const runtime = await createTestRuntime(db, {
          accountId: identity.organizationId,
        });
        const task = await scaffoldTask(db, {
          accountId: identity.organizationId,
          userId: identity.userId,
          withWorker: false,
          withRuntime: { coordinatorRuntimeId: runtime.runtimeId },
        });
        const incarnation = randomUUID();
        await db
          .update(agents)
          .set({ turnIncarnationId: incarnation })
          .where(eq(agents.id, task.coordinator.id));
        const [membership] = await db
          .select()
          .from(members)
          .where(eq(members.organizationId, identity.organizationId));
        if (!membership) throw new Error("Missing fixture membership");
        const env: NodeJS.ProcessEnv = {
          DATABASE_URL: pg.url,
          E2E_DB: "",
          VITEST: "true",
          NODE_ENV: "test",
          UNC_PUBLIC_URL: origin,
          UNC_REDIS_URL: process.env.UNC_TEST_REDIS_URL,
          UNC_REDIS_PREFIX: `process-test-${randomUUID()}`,
          FILE_STORAGE_BACKEND: "s3",
          S3_ENDPOINT: config.endpoint,
          S3_PUBLIC_ENDPOINT: config.publicEndpoint,
          S3_BUCKET: config.bucket,
          S3_REGION: config.region,
          S3_FORCE_PATH_STYLE: "true",
          AWS_ACCESS_KEY_ID: config.accessKeyId,
          AWS_SECRET_ACCESS_KEY: config.secretAccessKey,
        };
        const a = await startReplicaProcess(env);
        processes.push(a);
        const b = await startReplicaProcess(env);
        processes.push(b);
        expect(a.pid).not.toBe(b.pid);
        const runtimeWs = new RuntimeWebSocket(`ws://127.0.0.1:${b.port}/ws/runtime`);
        sockets.push(runtimeWs);
        await new Promise<void>((resolve, reject) => {
          runtimeWs.once("open", resolve);
          runtimeWs.once("error", reject);
        });
        runtimeWs.send(
          JSON.stringify(
            signalEnvelope({
              type: "Handshake",
              store: { encrypted: false, tokenKid: null },
              instanceId: TEST_RUNTIME_INSTANCE_ID,
              runtimeId: runtime.runtimeId,
              connectionId: randomUUID(),
              apiKey: runtime.apiKey,
              version: "test",
              capabilities: [],
              availableAdapters: [{ id: "claude", name: "Claude", models: [] }],
            }),
          ),
        );
        await waitFor(
          async () =>
            JSON.stringify(await a.request({ action: "ready", runtimeId: runtime.runtimeId })) ===
            '{"connected":true}',
          { timeout: 15_000 },
        );
        const commands: string[] = [];
        runtimeWs.on("message", (raw) => {
          const message = JSON.parse(rawText(raw)) as {
            kind: string;
            commandId: string;
            command?: { type: string; rows?: number; devServerId?: string; agentId: string };
          };
          if (message.kind !== "command" || !message.command) return;
          const command = message.command;
          commands.push(command.type);
          runtimeWs.send(
            JSON.stringify({
              v: RUNTIME_PROTOCOL_VERSION,
              kind: "commandAck",
              commandId: message.commandId,
              accepted: command.rows !== 13,
              ...(command.rows === 13 ? { error: "fixture rejection" } : {}),
            }),
          );
          if (command.type === "RunDevServer")
            runtimeWs.send(
              JSON.stringify(
                signalEnvelope({
                  type: "DevServerStarted",
                  agentId: command.agentId,
                  devServerId: command.devServerId,
                  url: "http://localhost:4321",
                  executionGeneration: 0,
                  spawnIncarnationId: incarnation,
                }),
              ),
            );
        });
        const witness = {
          runtimeId: runtime.runtimeId,
          taskId: task.taskId,
          projectId: task.projectId,
          userId: identity.userId,
          accountId: identity.organizationId,
          agentId: task.coordinator.id,
          incarnation,
          membershipId: membership.id,
        };
        await expect(a.request({ action: "command", ...witness })).resolves.toMatchObject({
          accepted: true,
        });
        await expect(a.request({ action: "command", ...witness, rows: 13 })).rejects.toThrow(
          "fixture rejection",
        );
        await expect(a.request({ action: "devServer", ...witness })).resolves.toEqual({
          url: "http://localhost:4321",
        });
        expect(commands).toContain("RunDevServer");
        await a.request({ action: "storagePut", key, title: "written by replica A" });
        await expect(b.request({ action: "storageRead", key })).resolves.toEqual({
          contents: "written by replica A",
        });
        async function browser(endpoint: string) {
          const frames: string[] = [];
          const ws = new WebSocket(`ws://127.0.0.1:${b.port}${endpoint}`, {
            headers: { Cookie: identity.headers.get("cookie") ?? "", Origin: origin },
          });
          sockets.push(ws);
          ws.on("message", (raw) => frames.push(rawText(raw)));
          await new Promise<void>((resolve, reject) => {
            ws.once("open", resolve);
            ws.once("error", reject);
          });
          return { ws, frames };
        }
        let user = await browser("/ws/user");
        let ui = await browser(`/ws/ui?taskId=${task.taskId}`);
        await waitFor(() => user.frames.some((frame) => frame.includes("noticesChanged")), {
          timeout: 10_000,
        });
        await a.request({ action: "publish", ...witness, title: "cross-replica-live" });
        await waitFor(
          () =>
            ui.frames.some((frame) => frame.includes("cross-replica-live")) &&
            user.frames.some((frame) => frame.includes("cross-replica-live")),
          { timeout: 10_000 },
        );
        expect(ui.frames.filter((frame) => frame.includes("fixtureMutation"))).toHaveLength(1);
        for (const mode of ["receiver", "publisher"] as const) {
          const title = `during-${mode}-outage`;
          const userClosed = new Promise<number>((resolve) => user.ws.once("close", resolve));
          const uiClosed = new Promise<number>((resolve) => ui.ws.once("close", resolve));
          await (mode === "receiver" ? b : a).request({
            action: "fault",
            mode: mode === "receiver" ? "receive-off" : "publisher-off",
          });
          await a.request({ action: "publish", ...witness, title });
          expect(user.frames.some((frame) => frame.includes(title))).toBe(false);
          expect(ui.ws.readyState).toBe(WebSocket.OPEN);
          // Native ping/pong stays healthy while Redis publications are unavailable.
          await new Promise<void>((resolve) => {
            user.ws.once("pong", () => {
              resolve();
            });
            user.ws.ping("healthy");
          });
          await (mode === "receiver" ? b : a).request({
            action: "fault",
            mode: mode === "receiver" ? "receive-on" : "publisher-on",
          });
          expect(await userClosed).toBe(1012);
          expect(await uiClosed).toBe(1012);
          user = await browser("/ws/user");
          ui = await browser(`/ws/ui?taskId=${task.taskId}`);
          await waitFor(() => user.frames.some((frame) => frame.includes(title)), {
            timeout: 15_000,
          });
          expect(
            (
              await db.select({ title: tasks.title }).from(tasks).where(eq(tasks.id, task.taskId))
            )[0]?.title,
          ).toBe(title);
        }
        await a.request({ action: "revoke", ...witness });
        const revoked = await browser(`/ws/ui?taskId=${task.taskId}`);
        const revokedCode = await new Promise<number>((resolve) =>
          revoked.ws.once("close", resolve),
        );
        expect(revokedCode).toBe(1008);
        expect(revoked.frames.some((frame) => frame.includes("fixtureMutation"))).toBe(false);
      } finally {
        for (const socket of sockets) socket.terminate();
        await Promise.all(processes.map((child) => child.close()));
        await storage.delete(key);
        storage.ioClient.destroy();
        storage.signingClient.destroy();
        setTestDb(null);
        resetAuthForTests();
        await pg.destroy();
      }
    },
    180_000,
  );
});
