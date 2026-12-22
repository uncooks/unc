import * as runtimeConnection from "@/server/runtime/connection";
import * as runtimeCommands from "@/server/runtime/commands";
import { acceptRuntimeCommand, checkedSpyOn } from "../helpers/runtime-command-mocks";
import { dispatchPendingInputsForAgent } from "@/server/engine/delivery";
import { storeTestBlob } from "../helpers/upload-storage";
import { seedTaskOwners } from "../helpers/fixtures";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import { agents, pendingAgentInputs, runtimes, tasks, uploads } from "@/server/db/schema";
import { attachUploadsAckTimeoutMs, extractAndAttachUploads } from "@/server/engine/uploads";
import { flushBackgroundWork } from "@/server/engine/background";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";

const ackMode = vi.hoisted(() => ({ value: "valid" as "valid" | "missing" | "duplicate" }));

import { sendRuntimeCommand } from "@/server/runtime/commands";

vi.mock("@/server/runtime/connection", { spy: true });
vi.mock("@/server/runtime/commands", { spy: true });
const runtimeCommand = checkedSpyOn(runtimeCommands, "sendRuntimeCommand");

const UPLOAD_A = "550e8400-e29b-41d4-a716-4466554400a1";
const UPLOAD_B = "550e8400-e29b-41d4-a716-4466554400b2";
const INCARNATION = "00000000-0000-4000-8000-000000000044";

beforeEach(() => {
  vi.mocked(runtimeConnection.isRuntimeConnected).mockReturnValue(true);
  vi.mocked(runtimeConnection.runtimeHasCapability).mockReturnValue(true);
  vi.mocked(runtimeConnection.authorityForRuntime).mockReturnValue(null);
  runtimeCommand.mockReset().mockImplementation(async (...args) => {
    const ack = await acceptRuntimeCommand(...args);
    const command = args[1];
    if (command.type !== "AttachUploads") return ack;
    const valid = command.files.map((file) => ({
      uploadId: file.uploadId,
      path: `/repos/agents/${command.agentId}/${command.projectSlug}/upload/${String(command.taskNumber)}/${file.uploadId}/${file.filename}`,
    }));
    return {
      ...ack,
      result: {
        files:
          ackMode.value === "missing"
            ? valid.slice(0, -1)
            : ackMode.value === "duplicate"
              ? [valid[0], valid[0]]
              : valid,
      },
    };
  });
  vi.clearAllMocks();
  ackMode.value = "valid";
});

async function liveFixture() {
  const database = await createTestDatabase();
  const { runtimeId } = await createTestRuntime(database.db, {
    accountId: crypto.randomUUID(),
  });
  const task = await scaffoldTask(database.db, {
    withWorker: false,
    withRuntime: { coordinatorRuntimeId: runtimeId },
    coordinatorState: "idle",
  });
  await database.db.update(runtimes).set({ status: "connected" }).where(eq(runtimes.id, runtimeId));
  await database.db
    .update(agents)
    .set({ turnIncarnationId: INCARNATION })
    .where(eq(agents.id, task.coordinator.id));

  return { ...database, task, runtimeId };
}

async function seedUpload(
  db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
  task: Awaited<ReturnType<typeof scaffoldTask>>,
  id: string,
  taskId = task.taskId,
  filename = `${id}.txt`,
) {
  await db.insert(uploads).values({
    id,
    projectId: task.projectId,
    taskId,
    uploadedBy: task.userId,
    filename,
    blobId: await storeTestBlob(db),
    sizeBytes: 3,
    mimeType: "text/plain",
  });
}

describe("AttachUploads ACK contract", () => {
  it.each(["missing", "duplicate"] as const)(
    "keeps a pending row when the ACK has %s upload ids",
    async (mode) => {
      const { db, pglite, task } = await liveFixture();
      try {
        await seedUpload(db, task, UPLOAD_A);
        await seedUpload(db, task, UPLOAD_B);
        const pendingId = ulid();
        await db.insert(pendingAgentInputs).values({
          id: pendingId,
          taskId: task.taskId,
          targetAgentId: task.coordinator.id,
          payload: `[a](upload://${UPLOAD_A}) [b](upload://${UPLOAD_B})`,
          kind: "review_notice",
        });
        ackMode.value = mode;

        await expect(
          dispatchPendingInputsForAgent(db, task.coordinator.id, {
            permitSocketAuthorityFallback: true,
          }),
        ).resolves.toBe("failed");

        expect(
          vi
            .mocked(sendRuntimeCommand)
            .mock.calls.some(([, command]) => command.type === "SendInput"),
        ).toBe(false);
        const [pending] = await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.id, pendingId));
        expect(pending?.payload).toContain("upload://");
        expect(pending?.dispatchClaimedAt).toBeNull();
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("re-prepares an upload row for the replacement incarnation when the admission refuses", async () => {
    const { db, pglite, task } = await liveFixture();
    try {
      await seedUpload(db, task, UPLOAD_A);
      const pendingId = ulid();
      await db.insert(pendingAgentInputs).values({
        id: pendingId,
        taskId: task.taskId,
        targetAgentId: task.coordinator.id,
        payload: `[a](upload://${UPLOAD_A})`,
        kind: "review_notice",
      });
      const replacement = "00000000-0000-4000-8000-0000000000b4";
      let replaced = false;
      await expect(
        dispatchPendingInputsForAgent(db, task.coordinator.id, {
          permitSocketAuthorityFallback: true,
          // Incarnation B replaces A after A's paths were prepared, before the admission.
          onCommandBuilt: async () => {
            if (replaced) return;
            replaced = true;
            await db
              .update(agents)
              .set({ turnIncarnationId: replacement })
              .where(eq(agents.id, task.coordinator.id));
          },
        }),
      ).resolves.toBe("sent");
      await flushBackgroundWork();

      const { calls, settledResults } = vi.mocked(sendRuntimeCommand).mock;
      const incarnationsOf = (type: string, dispatchedOnly: boolean) =>
        calls.flatMap(([, command], index) =>
          command.type === type &&
          (!dispatchedOnly || settledResults[index]?.type === "fulfilled") &&
          "expectedSpawnIncarnationId" in command
            ? [command.expectedSpawnIncarnationId]
            : [],
        );
      expect(incarnationsOf("AttachUploads", false)).toEqual([INCARNATION, replacement]);
      const sent = calls.flatMap(([, command], index) =>
        command.type === "SendInput" && settledResults[index]?.type === "fulfilled"
          ? [command]
          : [],
      );
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({ expectedSpawnIncarnationId: replacement });
      expect(sent[0]?.text).toContain(`/upload/${String(task.taskNumber)}/${UPLOAD_A}/`);
      const [pending] = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.id, pendingId));
      expect(pending?.sentSpawnIncarnationId).toBe(replacement);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("groups uploads by source task and returns only absolute ACK paths", async () => {
    const { db, pglite, task } = await liveFixture();
    try {
      const [source] = await db.select().from(tasks).where(eq(tasks.id, task.taskId)).limit(1);
      if (!source) throw new Error("source task missing");
      const otherTaskId = ulid();
      await db.insert(tasks).values(
        withTaskExecutionPolicy({
          ...source,
          id: otherTaskId,
          number: source.number + 1,
          slug: `${source.slug}-other`,
          creationCommandId: `test:other:${otherTaskId}`,
          creationRequestHash: "b".repeat(64),
          createdAt: new Date(),
          updatedAt: new Date(),
        }),
      );
      await seedTaskOwners(db);
      await seedUpload(db, task, UPLOAD_A, task.taskId, "a.txt");
      await seedUpload(db, task, UPLOAD_B, otherTaskId, "b.txt");

      const paths = await extractAndAttachUploads(db, {
        taskId: task.taskId,
        targetAgentId: task.coordinator.id,
        uploadIds: [UPLOAD_A, UPLOAD_B],
      });

      const attachCommands = vi
        .mocked(sendRuntimeCommand)
        .mock.calls.map(([, command]) => command)
        .filter((command) => command.type === "AttachUploads");
      expect(attachCommands).toHaveLength(2);
      // The ACK wait follows the runtime's download budget for each command's bytes.
      for (const [, command, timeout] of vi
        .mocked(sendRuntimeCommand)
        .mock.calls.filter(([, command]) => command.type === "AttachUploads"))
        expect(timeout).toBe(
          command.type === "AttachUploads"
            ? attachUploadsAckTimeoutMs(command.files.reduce((sum, f) => sum + f.sizeBytes, 0))
            : 0,
        );
      expect(attachUploadsAckTimeoutMs(0)).toBe(150_000);
      expect(attachUploadsAckTimeoutMs(100 * 1024 * 1024)).toBe(170_000);
      expect(attachUploadsAckTimeoutMs(10 * 1024 * 1024 * 1024)).toBe(630_000);
      expect(new Set(attachCommands.map((command) => command.taskNumber))).toEqual(
        new Set([source.number, source.number + 1]),
      );
      expect([...paths.values()].every((value) => value.startsWith("/"))).toBe(true);
      expect(
        [...paths.values()].every((value) =>
          value.includes(`/agents/${String(task.coordinator.id)}/`),
        ),
      ).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
