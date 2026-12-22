import * as runtimeConnection from "@/server/runtime/connection";
import * as runtimeCommands from "@/server/runtime/commands";
import { acceptRuntimeCommand, checkedSpyOn } from "../helpers/runtime-command-mocks";
import { dispatchPendingInputsForAgent } from "@/server/engine/delivery";
import { storeTestBlob } from "../helpers/upload-storage";
import { seedTaskOwners } from "../helpers/fixtures";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import { agents, events, pendingAgentInputs, runtimes, tasks, uploads } from "@/server/db/schema";
import { CommandNotDispatchedError } from "@/server/runtime/command-errors";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";

// The pending-input drain treats an unresolvable upload ref as final: the
// input is sent with the ref left as text and a short note. Only transient
// attach failures keep the row for the next drain.

import { sendRuntimeCommand } from "@/server/runtime/commands";

vi.mock("@/server/runtime/connection", { spy: true });
vi.mock("@/server/runtime/commands", { spy: true });
const runtimeCommand = checkedSpyOn(runtimeCommands, "sendRuntimeCommand");

const INCARNATION = "00000000-0000-4000-8000-000000000077";
const MISSING_ID = "550e8400-e29b-41d4-a716-446655440001";
const FOREIGN_ID = "550e8400-e29b-41d4-a716-446655440002";
const SIBLING_ID = "550e8400-e29b-41d4-a716-446655440003";

beforeEach(() => {
  vi.mocked(runtimeConnection.isRuntimeConnected).mockReturnValue(true);
  vi.mocked(runtimeConnection.runtimeHasCapability).mockReturnValue(true);
  vi.mocked(runtimeConnection.authorityForRuntime).mockReturnValue(null);
  runtimeCommand
    .mockReset()
    .mockImplementation(async (...args: Parameters<typeof acceptRuntimeCommand>) => {
      const ack = await acceptRuntimeCommand(...args);
      const command = args[1];
      return command.type === "AttachUploads"
        ? {
            ...ack,
            result: {
              files: command.files.map((file) => ({
                uploadId: file.uploadId,
                path: `/mirror/${String(command.taskNumber)}/${file.uploadId}/${file.filename}`,
              })),
            },
          }
        : ack;
    });
  vi.clearAllMocks();
});

async function fixture() {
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

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function insertUpload(
  db: Fixture["db"],
  opts: { id: string; projectId: string; taskId: string; userId: string; filename: string },
) {
  await db.insert(uploads).values({
    id: opts.id,
    projectId: opts.projectId,
    taskId: opts.taskId,
    uploadedBy: opts.userId,
    filename: opts.filename,
    blobId: await storeTestBlob(db),
    sizeBytes: 4,
    mimeType: "text/plain",
  });
}

async function queueInput(f: Fixture, payload: string) {
  await f.db.insert(pendingAgentInputs).values({
    id: ulid(),
    taskId: f.task.taskId,
    targetAgentId: f.task.coordinator.id,
    payload,
    kind: "review_notice",
  });
}

function drain(f: Fixture) {
  return dispatchPendingInputsForAgent(f.db, f.task.coordinator.id, {
    permitSocketAuthorityFallback: true,
  });
}

function sent(type: "SendInput" | "AttachUploads") {
  return vi
    .mocked(sendRuntimeCommand)
    .mock.calls.map(([, command]) => command)
    .filter((command) => command.type === type);
}

function sentText(): string[] {
  return sent("SendInput").map((command) => (command.type === "SendInput" ? command.text : ""));
}

describe("pending-input drain with upload refs", () => {
  it("delivers a missing upload ref as text with an unavailable note", async () => {
    const f = await fixture();
    try {
      await queueInput(f, `see [log](upload://${MISSING_ID}) please`);

      await expect(drain(f)).resolves.toBe("sent");

      expect(sent("AttachUploads")).toEqual([]);
      const [text] = sentText();
      expect(text).toContain(`[log](upload://${MISSING_ID}) please`);
      expect(text).toContain(`[attachment unavailable: ${MISSING_ID}]`);
      // The send-time note reaches the chat beside the queued row, once.
      const [row] = await f.db.select({ id: pendingAgentInputs.id }).from(pendingAgentInputs);
      const notes = (
        await f.db
          .select({ payload: events.payload })
          .from(events)
          .where(
            and(
              eq(events.taskId, f.task.taskId),
              eq(events.dedupeKey, `pending-input:${row?.id ?? ""}:unavailable-uploads`),
            ),
          )
      ).map((event) => event.payload);
      expect(notes).toEqual([
        {
          type: "SystemInput",
          kind: "review_notice",
          pendingInputId: row?.id,
          text: `[attachment unavailable: ${MISSING_ID}]`,
        },
      ]);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("delivers a foreign-project ref without attaching it, alongside a resolvable one", async () => {
    const f = await fixture();
    try {
      const other = await scaffoldTask(f.db, {
        accountId: f.task.accountId,
        userId: f.task.userId,
        withWorker: false,
      });
      expect(other.projectId).not.toBe(f.task.projectId);
      await insertUpload(f.db, {
        id: FOREIGN_ID,
        projectId: other.projectId,
        taskId: other.taskId,
        userId: other.userId,
        filename: "secret.txt",
      });
      await insertUpload(f.db, {
        id: SIBLING_ID,
        projectId: f.task.projectId,
        taskId: f.task.taskId,
        userId: f.task.userId,
        filename: "own.txt",
      });
      await queueInput(f, `a upload://${FOREIGN_ID} b [own](upload://${SIBLING_ID})`);

      await expect(drain(f)).resolves.toBe("sent");

      const attach = sent("AttachUploads");
      expect(attach).toHaveLength(1);
      const [command] = attach;
      if (command?.type !== "AttachUploads") throw new Error("AttachUploads missing");
      expect(command.files.map((file) => file.uploadId)).toEqual([SIBLING_ID]);
      const [text] = sentText();
      expect(text).toContain(`a upload://${FOREIGN_ID} b`);
      expect(text).toContain(`[own](file:///mirror/`);
      expect(text).toContain(`[attachment unavailable: ${FOREIGN_ID}]`);

      // The input left the queue; a second drain has nothing to send.
      vi.mocked(sendRuntimeCommand).mockClear();
      await drain(f);
      expect(sentText()).toEqual([]);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("attaches a same-project sibling task's upload", async () => {
    const f = await fixture();
    try {
      const siblingTaskId = ulid();
      await f.db.insert(tasks).values(
        withTaskExecutionPolicy({
          id: siblingTaskId,
          projectId: f.task.projectId,
          number: f.task.taskNumber + 1,
          workflowId: f.task.workflowId,
          slug: "sibling",
          title: "sibling",
          content: "sibling",
          createdBy: f.task.userId,
        }),
      );
      await seedTaskOwners(f.db);
      await insertUpload(f.db, {
        id: SIBLING_ID,
        projectId: f.task.projectId,
        taskId: siblingTaskId,
        userId: f.task.userId,
        filename: "shared.txt",
      });
      await queueInput(f, `[shared](upload://${SIBLING_ID})`);

      await expect(drain(f)).resolves.toBe("sent");

      const [command] = sent("AttachUploads");
      if (command?.type !== "AttachUploads") throw new Error("AttachUploads missing");
      expect(command.taskNumber).toBe(f.task.taskNumber + 1);
      const [text] = sentText();
      expect(text).toBe(
        `[shared](file:///mirror/${String(f.task.taskNumber + 1)}/${SIBLING_ID}/shared.txt)`,
      );
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("keeps the input queued when the attach fails transiently, then sends it", async () => {
    const f = await fixture();
    try {
      await insertUpload(f.db, {
        id: SIBLING_ID,
        projectId: f.task.projectId,
        taskId: f.task.taskId,
        userId: f.task.userId,
        filename: "own.txt",
      });
      await queueInput(f, `[own](upload://${SIBLING_ID})`);
      vi.mocked(sendRuntimeCommand).mockRejectedValueOnce(
        new CommandNotDispatchedError("socket closed"),
      );

      await expect(drain(f)).resolves.toBe("failed");
      expect(sentText()).toEqual([]);
      const queued = await f.db.select().from(pendingAgentInputs);
      expect(queued).toHaveLength(1);
      expect(queued[0]?.dispatchClaimedAt).toBeNull();

      await expect(drain(f)).resolves.toBe("sent");
      const [text] = sentText();
      expect(text).toContain(`[own](file:///mirror/`);
      expect(text).not.toContain("attachment unavailable");
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });
});
