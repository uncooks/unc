import { storeTestBlob } from "../helpers/upload-storage";
import type { RawData as WsRawData } from "ws";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import WebSocket from "../helpers/runtime-test-websocket";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import { resetServerEnvCache } from "@/env/server";
import {
  attachArtifactRefToRuntime,
  attachTaskRefAckTimeoutMs,
  taskRefSourcePathSuffix,
} from "@/server/engine/task-ref-attach";
import { agents, artifacts, taskAttachments } from "@/server/db/schema";
import { formatArtifactRef } from "@/lib/unc-ref";
import { verifyArtifactReadToken } from "@/server/engine/artifact-file";
import { assertRefReadableInTransaction } from "@/server/engine/ref-read-scope";
import { attachTaskRefCommand } from "@/server/runtime/commands";
import { resetRuntimeConnectionsForTests } from "@/server/runtime/connection";
import {
  RUNTIME_PROTOCOL_VERSION,
  controlPlaneToRuntimeMessageSchema,
  runtimeCommandBodySchema,
} from "@/server/runtime/protocol";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { buildMcpSession, scaffoldTask } from "../helpers/fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { signalEnvelope } from "../helpers/runtime-signal";
import { startRuntimeWsTestServer } from "../helpers/runtime-ws-server";

const INCARNATION = "11111111-1111-4111-8111-111111111111";

beforeEach(() => {
  resetRuntimeConnectionsForTests();
});

afterEach(() => {
  resetRuntimeConnectionsForTests();
});

function wsRawToUtf8(raw: WsRawData): string {
  if (typeof raw === "string") return raw;
  if (Buffer.isBuffer(raw)) return raw.toString("utf8");
  if (raw instanceof ArrayBuffer) return Buffer.from(raw).toString("utf8");
  return Buffer.concat(raw).toString("utf8");
}

async function connect(
  port: number,
  runtimeId: string,
  apiKey: string,
  capabilities: string[],
): Promise<WebSocket> {
  const ws = new WebSocket(`ws://127.0.0.1:${String(port)}/ws/runtime`);
  await new Promise<void>((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", reject);
  });
  ws.send(
    JSON.stringify(
      signalEnvelope({
        type: "Handshake",
        store: { encrypted: false, tokenKid: null },
        connectionId: crypto.randomUUID(),
        runtimeId,
        apiKey,
        version: "test",
        availableAdapters: [],
        capabilities,
      }),
    ),
  );
  await ws.waitForAdmission();
  return ws;
}

const COMMAND = attachTaskRefCommand({
  agentId: "42",
  agentWireName: "coordinator",
  taskId: "unc://host-project/task/638",
  source: {
    kind: "artifact",
    ref: "unc://linked-project/artifact/41",
    filename: "settings-after-save.png",
  },
  url: "https://control.example/api/artifact-file/artifact-row-41?token=jwt",
  sizeBytes: 1234,
  expectedExecutionGeneration: 7,
  expectedSpawnIncarnationId: INCARNATION,
});

describe("AttachTaskRef protocol and capability gate", () => {
  it("builds the exact v11 command shape with a canonical task and tagged artifact source", () => {
    expect(COMMAND).toEqual({
      type: "AttachTaskRef",
      agentId: "42",
      agentWireName: "coordinator",
      taskId: "unc://host-project/task/638",
      source: {
        kind: "artifact",
        ref: "unc://linked-project/artifact/41",
        filename: "settings-after-save.png",
      },
      url: "https://control.example/api/artifact-file/artifact-row-41?token=jwt",
      sizeBytes: 1234,
      expectedExecutionGeneration: 7,
      expectedSpawnIncarnationId: INCARNATION,
    });
    expect(runtimeCommandBodySchema.safeParse(COMMAND).success).toBe(true);
    expect(attachTaskRefAckTimeoutMs(0)).toBe(180_000);
    expect(attachTaskRefAckTimeoutMs(50 * 1024 * 1024)).toBe(190_000);
    expect(attachTaskRefAckTimeoutMs(4 * 1024 * 1024 * 1024)).toBe(660_000);
  });

  it("refuses both a v8 envelope and the flat pre-v9 AttachTaskRef shape", () => {
    const envelope = { kind: "command" as const, commandId: ulid(), command: COMMAND };
    expect(controlPlaneToRuntimeMessageSchema.safeParse({ v: 8, ...envelope }).success).toBe(false);
    expect(
      controlPlaneToRuntimeMessageSchema.safeParse({
        v: RUNTIME_PROTOCOL_VERSION,
        ...envelope,
        command: {
          type: "AttachTaskRef",
          agentId: "42",
          taskId: "task_638",
          projectSlug: "linked-project",
          seq: 41,
          artifactId: "artifact-row-41",
          filename: "settings-after-save.png",
          url: "https://control.example/file",
          sizeBytes: 5,
          expectedExecutionGeneration: 7,
          expectedSpawnIncarnationId: INCARNATION,
        },
      }).success,
    ).toBe(false);
  });

  it("derives stable proposal and diff suffixes for ACK validation", () => {
    expect(
      taskRefSourcePathSuffix({
        kind: "artifact",
        ref: "unc://source/artifact/7",
        filename: "proposal.md",
      }),
    ).toBe("source/artifact/7/proposal.md");
    expect(
      taskRefSourcePathSuffix({
        kind: "artifact",
        ref: "unc://source/artifact/8",
        filename: "evidence.diff",
      }),
    ).toBe("source/artifact/8/evidence.diff");
    expect(() =>
      taskRefSourcePathSuffix({
        kind: "artifact",
        ref: "unc://source/task/8",
        filename: "evidence.diff",
      }),
    ).toThrow();
  });
});

async function seedArtifact(db: TestDb) {
  const scaffold = await scaffoldTask(db, { taskNumber: 638, withWorker: false });
  const runtime = await createTestRuntime(db, {
    accountId: scaffold.accountId,
  });
  await db
    .update(agents)
    .set({ runtimeId: runtime.runtimeId, turnIncarnationId: INCARNATION })
    .where(eq(agents.id, scaffold.coordinator.id));

  await db.insert(artifacts).values({
    id: "artifact-row-41",
    taskId: scaffold.taskId,
    projectId: scaffold.projectId,
    seq: 41,
    agentId: scaffold.coordinator.id,
    type: "file",
    title: "settings",
    blobId: await storeTestBlob(db, "bytes", "artifact"),
    refData: { filename: "settings-after-save.png", mimeType: "image/png" },
  });
  return { scaffold, runtime };
}

describe("attachArtifactRefToRuntime", () => {
  it("dispatches a scoped URL and refuses to mint again from a revoked proof", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close } = await startRuntimeWsTestServer();
    try {
      const { scaffold: source, runtime } = await seedArtifact(db);
      const holder = await scaffoldTask(db, {
        accountId: source.accountId,
        userId: source.userId,
        withWorker: false,
        withRuntime: { coordinatorRuntimeId: runtime.runtimeId },
      });
      await db
        .update(agents)
        .set({ turnIncarnationId: INCARNATION })
        .where(eq(agents.id, holder.coordinator.id));
      await db.insert(taskAttachments).values({
        id: "mirror-grant",
        kind: "artifact",
        independent: true,
        artifactId: "artifact-row-41",
        accountId: holder.accountId,
        taskProjectId: holder.projectId,
        taskId: holder.taskId,
        sourceProjectId: source.projectId,
        retentionSourceTaskId: source.taskId,
      });
      const ref = formatArtifactRef(source.projectSlug, 41);
      const session = buildMcpSession(holder, "coordinator", { runtimeId: runtime.runtimeId });
      const readProof = await assertRefReadableInTransaction(db, session, ref);
      const opts = {
        callingAgentId: holder.coordinator.id,
        callingTaskId: holder.taskId,
        callingRuntimeId: runtime.runtimeId,
        expectedExecutionGeneration: 0,
        sourceProjectId: source.projectId,
        sourceProjectSlug: source.projectSlug,
        seq: 41,
        readProof,
      };
      const ws = await connect(port, runtime.runtimeId, runtime.apiKey, []);
      const expected = `/tmp/task/${source.projectSlug}/artifact/41/settings-after-save.png`;
      const dispatchedUrls: string[] = [];
      ws.on("message", (raw) => {
        const envelope = controlPlaneToRuntimeMessageSchema.safeParse(JSON.parse(wsRawToUtf8(raw)));
        if (!envelope.success || envelope.data.command.type !== "AttachTaskRef") return;
        dispatchedUrls.push(envelope.data.command.url);
        ws.send(
          JSON.stringify({
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck",
            commandId: envelope.data.commandId,
            accepted: true,
            result: { path: expected },
          }),
        );
      });

      await expect(attachArtifactRefToRuntime(db, opts)).resolves.toBe(expected);
      expect(dispatchedUrls).toHaveLength(1);
      const [url] = dispatchedUrls;
      if (!url) throw new Error("Missing dispatch URL");
      const token = new URL(url).searchParams.get("token") ?? "";
      await expect(verifyArtifactReadToken(token)).resolves.toMatchObject({
        artifactId: "artifact-row-41",
        scope: {
          taskId: holder.taskId,
          agentId: holder.coordinator.id,
          attachmentId: "mirror-grant",
          spawnIncarnationId: INCARNATION,
          sourceProjectId: source.projectId,
          sourceRef: ref,
        },
      });
      await db.delete(taskAttachments).where(eq(taskAttachments.id, "mirror-grant"));
      await expect(attachArtifactRefToRuntime(db, opts)).rejects.toThrow("artifact is unavailable");
      expect(dispatchedUrls).toHaveLength(1);
      ws.close();
    } finally {
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects an oversized artifact before dispatch", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { scaffold, runtime } = await seedArtifact(db);
      process.env.UNC_MAX_AGENT_FILE_BYTES = "4";
      resetServerEnvCache();
      await expect(
        attachArtifactRefToRuntime(db, {
          callingAgentId: scaffold.coordinator.id,
          callingTaskId: scaffold.taskId,
          callingRuntimeId: runtime.runtimeId,
          expectedExecutionGeneration: 0,
          sourceProjectId: scaffold.projectId,
          sourceProjectSlug: scaffold.projectSlug,
          seq: 41,
        }),
      ).rejects.toThrow("exceeds the configured file size cap");
    } finally {
      delete process.env.UNC_MAX_AGENT_FILE_BYTES;
      resetServerEnvCache();
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects a malformed accepted ack and names the ref", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close } = await startRuntimeWsTestServer();
    try {
      const { scaffold, runtime } = await seedArtifact(db);
      const ws = await connect(port, runtime.runtimeId, runtime.apiKey, []);
      ws.on("message", (raw) => {
        const envelope = controlPlaneToRuntimeMessageSchema.safeParse(JSON.parse(wsRawToUtf8(raw)));
        if (!envelope.success || envelope.data.command.type !== "AttachTaskRef") return;
        ws.send(
          JSON.stringify({
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck",
            commandId: envelope.data.commandId,
            accepted: true,
            result: { path: 42 },
          }),
        );
      });

      await expect(
        attachArtifactRefToRuntime(db, {
          callingAgentId: scaffold.coordinator.id,
          callingTaskId: scaffold.taskId,
          callingRuntimeId: runtime.runtimeId,
          expectedExecutionGeneration: 0,
          sourceProjectId: scaffold.projectId,
          sourceProjectSlug: scaffold.projectSlug,
          seq: 41,
        }),
      ).rejects.toThrow(`unc://${scaffold.projectSlug}/artifact/41`);
      ws.close();
    } finally {
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects an absolute accepted path with the wrong deterministic suffix", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close } = await startRuntimeWsTestServer();
    try {
      const { scaffold, runtime } = await seedArtifact(db);
      const ws = await connect(port, runtime.runtimeId, runtime.apiKey, []);
      ws.on("message", (raw) => {
        const envelope = controlPlaneToRuntimeMessageSchema.safeParse(JSON.parse(wsRawToUtf8(raw)));
        if (!envelope.success || envelope.data.command.type !== "AttachTaskRef") return;
        ws.send(
          JSON.stringify({
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck",
            commandId: envelope.data.commandId,
            accepted: true,
            result: { path: "/tmp/task/linked-project/artifact/41/wrong.png" },
          }),
        );
      });

      await expect(
        attachArtifactRefToRuntime(db, {
          callingAgentId: scaffold.coordinator.id,
          callingTaskId: scaffold.taskId,
          callingRuntimeId: runtime.runtimeId,
          expectedExecutionGeneration: 0,
          sourceProjectId: scaffold.projectId,
          sourceProjectSlug: scaffold.projectSlug,
          seq: 41,
        }),
      ).rejects.toThrow("runtime returned an unexpected AttachTaskRef path");
      ws.close();
    } finally {
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("materializes an artifact only when the runtime acknowledges its exact suffix", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close } = await startRuntimeWsTestServer();
    try {
      const { scaffold, runtime } = await seedArtifact(db);
      const expected = `/tmp/task/${scaffold.projectSlug}/artifact/41/settings-after-save.png`;
      const ws = await connect(port, runtime.runtimeId, runtime.apiKey, []);
      ws.on("message", (raw) => {
        const envelope = controlPlaneToRuntimeMessageSchema.safeParse(JSON.parse(wsRawToUtf8(raw)));
        if (!envelope.success || envelope.data.command.type !== "AttachTaskRef") return;
        expect(envelope.data.command).toMatchObject({
          agentWireName: scaffold.coordinator.wireName,
          taskId: `unc://${scaffold.projectSlug}/task/638`,
          source: {
            kind: "artifact",
            ref: `unc://${scaffold.projectSlug}/artifact/41`,
            filename: "settings-after-save.png",
          },
          sizeBytes: 5,
        });
        ws.send(
          JSON.stringify({
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck",
            commandId: envelope.data.commandId,
            accepted: true,
            result: { path: expected },
          }),
        );
      });

      await expect(
        attachArtifactRefToRuntime(db, {
          callingAgentId: scaffold.coordinator.id,
          callingTaskId: scaffold.taskId,
          callingRuntimeId: runtime.runtimeId,
          expectedExecutionGeneration: 0,
          sourceProjectId: scaffold.projectId,
          sourceProjectSlug: scaffold.projectSlug,
          seq: 41,
        }),
      ).resolves.toBe(expected);
      ws.close();
    } finally {
      await close();
      await destroyTestDatabase(pglite);
    }
  });
});
