import { seedTaskOwners } from "../helpers/fixtures";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { describe, expect, it, vi, beforeAll, beforeEach } from "vitest";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import { wireCommandIdSchema } from "@/server/runtime/protocol";
import {
  agents,
  tasks,
  uploads,
  memories,
  memoryKinds,
  memoryStages,
  pendingAgentInputs,
  taskEffects,
  taskStates,
  projects,
} from "@/server/db/schema";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";

async function scaffoldUploadTask(...args: Parameters<typeof scaffoldTask>) {
  const result = await scaffoldTask(...args);
  await args[0]
    .update(agents)
    .set({ turnIncarnationId: crypto.randomUUID() })
    .where(eq(agents.id, result.coordinator.id));
  return result;
}
import { createTestRuntime } from "../helpers/runtime-fixtures";
import {
  prepareAndDeliverPayloadWithUploads,
  extractAndAttachUploads,
} from "@/server/engine/uploads";

import { publishUserSignal } from "@/server/ui/user-hub";

vi.mock("@/server/ui/user-hub", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/ui/user-hub")>()),
  publishUserSignal: vi.fn(() => Promise.resolve()),
}));

// ——— Mocks ———

vi.mock("@/server/runtime/connection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/runtime/connection")>()),
  isRuntimeConnected: vi.fn(() => false),
}));

vi.mock("@/server/runtime/commands", async (importOriginal) => {
  const { acceptRuntimeCommand, checkedRuntimeCommandMock } =
    await import("../helpers/runtime-command-mocks");
  return {
    ...(await importOriginal<typeof import("@/server/runtime/commands")>()),
    sendRuntimeCommand: checkedRuntimeCommandMock(
      async (...args: Parameters<typeof acceptRuntimeCommand>) => {
        const ack = await acceptRuntimeCommand(...args);
        const command = args[1];
        if (command.type === "WriteAgentFiles")
          return {
            ...ack,
            result: {
              files: command.files.map((file) => ({
                relativePath: file.relativePath,
                path: `/repos/agents/${command.agentId}/${file.relativePath}`,
              })),
            },
          };
        return command.type === "AttachUploads"
          ? {
              ...ack,
              result: {
                files: command.files.map((file) => ({
                  uploadId: file.uploadId,
                  path: `/repos/agents/${command.agentId}/${command.projectSlug}/upload/${String(command.taskNumber)}/${file.uploadId}/${file.filename}`,
                })),
              },
            }
          : ack;
      },
    ),
    attachUploadsCommand: vi.fn(
      (opts: {
        agentId: string;
        projectSlug: string;
        taskNumber: number;
        files: { uploadId: string; filename: string; url: string; sizeBytes: number }[];
      }) => ({ type: "AttachUploads", ...opts }),
    ),
  };
});

vi.mock("@/server/engine/delivery", { spy: true });

import { isRuntimeConnected } from "@/server/runtime/connection";
import { sendRuntimeCommand, attachUploadsCommand } from "@/server/runtime/commands";
import { deliverOrQueueToAgent } from "@/server/engine/delivery";

// ——— Setup ———

beforeAll(() => {
  process.env.VITEST = "true";
  process.env.MCP_SESSION_JWT_SECRET = "test-mcp-jwt-secret-min-16-chars!!";
  process.env.UNC_PUBLIC_URL = "http://127.0.0.1:3000";
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(deliverOrQueueToAgent).mockResolvedValue({ outcome: "sent" });
});

// ——— Helpers ———

function testUploadDir(taskId: string): string {
  const runDir = process.env.UNC_TEST_RUN_DIR;
  if (!runDir) throw new Error("UNC_TEST_RUN_DIR is not set by vitest global setup");
  return path.join(runDir, "uploads", taskId);
}

const UPLOAD_ID = "550e8400-e29b-41d4-a716-446655440abc";

function payloadWithUpload(id = UPLOAD_ID): string {
  return `Please review [the file](upload://${id})`;
}

// ——— Tests ———

describe("prepareAndDeliverPayloadWithUploads", () => {
  it("holds uploads for an accepted null-PID reservation until the process is live", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId } = await createTestRuntime(db, {
        accountId: "upload-reservation",
      });
      const scaffold = await scaffoldUploadTask(db, {
        withRuntime: { coordinatorRuntimeId: runtimeId },
        withWorker: false,
        coordinatorState: "unknown",
      });
      const incarnation = crypto.randomUUID();
      await db
        .update(agents)
        .set({
          pid: null,
          turnIncarnationId: incarnation,
          runtimeSpawnAcceptedIncarnationId: incarnation,
          runtimeSpawnAcceptedConnectionSeq: 1,
        })
        .where(eq(agents.id, scaffold.coordinator.id));
      await db.insert(uploads).values({
        id: UPLOAD_ID,
        projectId: scaffold.projectId,
        taskId: scaffold.taskId,
        uploadedBy: scaffold.userId,
        filename: "queued.png",
        storedPath: path.join(testUploadDir(scaffold.taskId), "queued.png"),
        sizeBytes: 42,
        mimeType: "image/png",
      });
      vi.mocked(isRuntimeConnected).mockReturnValue(true);
      const opts = {
        taskId: scaffold.taskId,
        targetAgentId: scaffold.coordinator.id,
        uploadIds: [UPLOAD_ID],
      };
      await expect(extractAndAttachUploads(db, opts)).rejects.toThrow("Cannot attach uploads");
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
      await db.update(agents).set({ pid: 4242 }).where(eq(agents.id, scaffold.coordinator.id));
      await extractAndAttachUploads(db, opts);
      expect(sendRuntimeCommand).toHaveBeenCalledOnce();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("queues the original upload mention for live dispatch", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      // Create a runtime row to satisfy FK constraint, then scaffold agent with it
      const { runtimeId } = await createTestRuntime(db, {
        accountId: "acct-1",
      });

      const s = await scaffoldUploadTask(db, {
        withRuntime: { coordinatorRuntimeId: runtimeId },
        withWorker: false,
      });

      // Create test file on disk
      const tempDir = testUploadDir(s.taskId);
      const storedPath = path.join(tempDir, "file.pdf");
      await fsp.mkdir(tempDir, { recursive: true });
      await fsp.writeFile(storedPath, Buffer.from("pdf content here"));

      // Insert an upload row linked to this task
      await db.insert(uploads).values({
        id: UPLOAD_ID,
        projectId: s.projectId,
        taskId: s.taskId,
        uploadedBy: s.userId,
        filename: "file.pdf",
        storedPath,
        sizeBytes: 1000,
        mimeType: "application/pdf",
      });

      // Make runtime appear connected
      vi.mocked(isRuntimeConnected).mockReturnValue(true);

      const opts = {
        kind: "review_notice" as const,
        taskId: s.taskId,
        targetAgentId: s.coordinator.id,
        payload: payloadWithUpload(),
        interruptAfterInput: false,
      };

      const result = await prepareAndDeliverPayloadWithUploads(db, opts);

      expect(attachUploadsCommand).not.toHaveBeenCalled();
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
      expect(deliverOrQueueToAgent).toHaveBeenCalledOnce();
      const deliverCallArg = vi.mocked(deliverOrQueueToAgent).mock.calls[0]?.[1];
      expect(deliverCallArg?.payload).toBe(payloadWithUpload());
      expect(deliverCallArg?.taskId).toBe(s.taskId);

      expect(result).toEqual({ outcome: "sent" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("offline delivery also retains the upload mention", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      // Scaffold: agent WITHOUT runtimeId
      const s = await scaffoldUploadTask(db, { withWorker: false });

      await db.insert(uploads).values({
        id: UPLOAD_ID,
        projectId: s.projectId,
        taskId: s.taskId,
        uploadedBy: s.userId,
        filename: "doc.txt",
        storedPath: path.join(testUploadDir(s.taskId), "doc.txt"),
        sizeBytes: 500,
        mimeType: "text/plain",
      });

      // isRuntimeConnected won't matter since runtimeId is null, but keep it false
      vi.mocked(isRuntimeConnected).mockReturnValue(false);

      const opts = {
        kind: "review_notice" as const,
        taskId: s.taskId,
        targetAgentId: s.coordinator.id,
        payload: payloadWithUpload(),
        interruptAfterInput: false,
      };

      await prepareAndDeliverPayloadWithUploads(db, opts);

      // No runtime command sent
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
      expect(attachUploadsCommand).not.toHaveBeenCalled();

      expect(deliverOrQueueToAgent).toHaveBeenCalledOnce();
      const deliverCallArg = vi.mocked(deliverOrQueueToAgent).mock.calls[0]?.[1];
      expect(deliverCallArg?.payload).toBe(payloadWithUpload());
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("retries AttachUploads on the next invocation after a send failure", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId } = await createTestRuntime(db, {
        accountId: "acct-retry",
      });

      const s = await scaffoldUploadTask(db, {
        withRuntime: { coordinatorRuntimeId: runtimeId },
        withWorker: false,
      });

      // Create test file on disk
      const tempDir = testUploadDir(s.taskId);
      const storedPath = path.join(tempDir, "retry.png");
      await fsp.mkdir(tempDir, { recursive: true });
      await fsp.writeFile(storedPath, Buffer.from("png content"));

      await db.insert(uploads).values({
        id: UPLOAD_ID,
        projectId: s.projectId,
        taskId: s.taskId,
        uploadedBy: s.userId,
        filename: "retry.png",
        storedPath,
        sizeBytes: 1000,
        mimeType: "image/png",
      });

      vi.mocked(isRuntimeConnected).mockReturnValue(true);

      const opts = {
        taskId: s.taskId,
        targetAgentId: s.coordinator.id,
        uploadIds: [UPLOAD_ID],
      };

      // First call — sendRuntimeCommand throws (e.g. supervisor stopped). The
      // would skip AttachUploads and the agent would never get the file.
      vi.mocked(sendRuntimeCommand).mockRejectedValueOnce(new Error("supervisor stopped"));
      await expect(extractAndAttachUploads(db, opts)).rejects.toThrow("supervisor stopped");

      expect(sendRuntimeCommand).toHaveBeenCalledOnce();

      vi.clearAllMocks();
      vi.mocked(isRuntimeConnected).mockReturnValue(true);

      await extractAndAttachUploads(db, opts);
      expect(sendRuntimeCommand).toHaveBeenCalledOnce();
      expect(attachUploadsCommand).toHaveBeenCalledOnce();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("reattaches uploads on each invocation for the same runtime and agent", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId } = await createTestRuntime(db, {
        accountId: "acct-dedup",
      });

      const s = await scaffoldUploadTask(db, {
        withRuntime: { coordinatorRuntimeId: runtimeId },
        withWorker: false,
      });

      // Create test file on disk
      const tempDir = testUploadDir(s.taskId);
      const storedPath = path.join(tempDir, "image.png");
      await fsp.mkdir(tempDir, { recursive: true });
      await fsp.writeFile(storedPath, Buffer.from("png image data"));

      await db.insert(uploads).values({
        id: UPLOAD_ID,
        projectId: s.projectId,
        taskId: s.taskId,
        uploadedBy: s.userId,
        filename: "image.png",
        storedPath,
        sizeBytes: 2000,
        mimeType: "image/png",
      });

      vi.mocked(isRuntimeConnected).mockReturnValue(true);

      const opts = {
        taskId: s.taskId,
        targetAgentId: s.coordinator.id,
        uploadIds: [UPLOAD_ID],
      };

      // First call — should send AttachUploads
      await extractAndAttachUploads(db, opts);
      expect(sendRuntimeCommand).toHaveBeenCalledOnce();

      vi.clearAllMocks();
      vi.mocked(isRuntimeConnected).mockReturnValue(true);
      // Every invocation validates a fresh attachment ACK.
      await extractAndAttachUploads(db, opts);
      expect(sendRuntimeCommand).toHaveBeenCalledOnce();
      expect(attachUploadsCommand).toHaveBeenCalledOnce();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("sends only a signed URL and metadata, never the file bytes", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId } = await createTestRuntime(db, {
        accountId: "acct-base64",
      });

      const s = await scaffoldUploadTask(db, {
        withRuntime: { coordinatorRuntimeId: runtimeId },
        withWorker: false,
      });

      const fileContent = Buffer.from("hello attached file");
      const tempDir = testUploadDir(s.taskId);
      const storedPath = path.join(tempDir, "test-data.bin");

      // Create directory and write test file
      await fsp.mkdir(tempDir, { recursive: true });
      await fsp.writeFile(storedPath, fileContent);

      await db.insert(uploads).values({
        id: UPLOAD_ID,
        projectId: s.projectId,
        taskId: s.taskId,
        uploadedBy: s.userId,
        filename: "test-data.bin",
        storedPath,
        sizeBytes: fileContent.length,
        mimeType: "application/octet-stream",
      });

      vi.mocked(isRuntimeConnected).mockReturnValue(true);

      const opts = {
        taskId: s.taskId,
        targetAgentId: s.coordinator.id,
        uploadIds: [UPLOAD_ID],
      };

      await extractAndAttachUploads(db, opts);

      // Extract the AttachUploads command and verify the lightweight reference.
      expect(attachUploadsCommand).toHaveBeenCalledOnce();
      const attachCallArg = vi.mocked(attachUploadsCommand).mock.calls[0]?.[0];
      expect(attachCallArg?.files).toHaveLength(1);

      const file = attachCallArg?.files[0];
      expect(file?.uploadId).toBe(UPLOAD_ID);
      expect(file?.filename).toBe("test-data.bin");
      expect(file?.sizeBytes).toBe(fileContent.length);
      expect(file?.url).toContain(`/api/upload/${UPLOAD_ID}?token=`);
      expect(file).not.toHaveProperty("contents");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does not read files into the WebSocket command", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId } = await createTestRuntime(db, {
        accountId: "acct-missing",
      });

      const s = await scaffoldUploadTask(db, {
        withRuntime: { coordinatorRuntimeId: runtimeId },
        withWorker: false,
      });

      const uploadAId = "550e8400-e29b-41d4-a716-446655440aac";
      const uploadBId = "550e8400-e29b-41d4-a716-446655440aad";

      const tempDir = testUploadDir(s.taskId);
      const storedPathA = path.join(tempDir, "file-a.txt");
      const storedPathB = path.join(tempDir, "file-b.txt");

      // Create directory and write only file A (B is deliberately missing).
      await fsp.mkdir(tempDir, { recursive: true });
      await fsp.writeFile(storedPathA, Buffer.from("content of file A"));

      // Insert both uploads but only A has a file on disk
      await db.insert(uploads).values([
        {
          id: uploadAId,
          projectId: s.projectId,
          taskId: s.taskId,
          uploadedBy: s.userId,
          filename: "file-a.txt",
          storedPath: storedPathA,
          sizeBytes: 17,
          mimeType: "text/plain",
        },
        {
          id: uploadBId,
          projectId: s.projectId,
          taskId: s.taskId,
          uploadedBy: s.userId,
          filename: "file-b.txt",
          storedPath: storedPathB,
          sizeBytes: 0,
          mimeType: "text/plain",
        },
      ]);

      vi.mocked(isRuntimeConnected).mockReturnValue(true);
      // Both database-backed references are sent. The runtime HTTP request will
      // receive a 404 for B and reject the command, keeping dedup retryable.
      const pathMap = await extractAndAttachUploads(db, {
        taskId: s.taskId,
        targetAgentId: s.coordinator.id,
        uploadIds: [uploadAId, uploadBId],
      });

      // Verify the command contains URLs for both without touching storedPath.
      const attachCallArg = vi.mocked(attachUploadsCommand).mock.calls[0]?.[0];
      expect(attachCallArg?.files).toHaveLength(2);
      expect(new Set(attachCallArg?.files.map((file) => file.uploadId))).toEqual(
        new Set([uploadAId, uploadBId]),
      );
      expect(attachCallArg?.files.every((file) => "url" in file && !("contents" in file))).toBe(
        true,
      );

      // Verify pathMap contains both A and B (all database rows are included in the map)
      expect(pathMap.size).toBe(2);
      expect(pathMap.has(uploadAId.toLowerCase())).toBe(true);
      expect(pathMap.has(uploadBId.toLowerCase())).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

// ——— Project scoping (cross-tenant boundary) ———
//
// `extractAndAttachUploads` resolves upload links ONLY inside the
// delivering task's project. Everything below pins one half of that boundary:
// the positive cases prove legitimate same-project attachments (including
// cross-task ones) still resolve, the negative cases prove an id from another
// project or another account is neither attached to the runtime nor rewritten
// in the payload — and is indistinguishable from an id that exists nowhere.
//
// Every negative test wires a CONNECTED runtime and writes the file to disk on
// purpose: without that, `extractAndAttachUploads` would skip AttachUploads for
// an unrelated reason (`uploads.ts` only sends when `isRuntimeConnected`), and
// the "not attached" assertions would pass on the vulnerable code for the wrong
// reason. With this setup the pre-fix code DOES attach, so each test is red
// before the scoping predicates land.

const OTHER_PROJECT_UPLOAD_ID = "550e8400-e29b-41d4-a716-4466554409ff";
const NOWHERE_UPLOAD_ID = "550e8400-e29b-41d4-a716-4466554400ee";

/** Write a real file under /tmp so the pre-fix code can actually read+attach it. */
async function seedFile(dir: string, filename: string, body: string): Promise<string> {
  await fsp.mkdir(dir, { recursive: true });
  const storedPath = path.join(dir, filename);
  await fsp.writeFile(storedPath, Buffer.from(body));
  return storedPath;
}

/**
 * A second task inside an EXISTING project — `scaffoldTask` always mints a new
 * project, so it cannot express "same project, different task".
 */
async function insertSiblingTask(
  db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
  opts: { projectId: string; workflowId: string; userId: string; number: number },
): Promise<string> {
  const taskId = ulid();
  await db.insert(tasks).values(
    withTaskExecutionPolicy({
      id: taskId,
      projectId: opts.projectId,
      number: opts.number,
      workflowId: opts.workflowId,
      slug: `sibling-${String(opts.number)}`,
      title: "sibling",
      content: "sibling",
      createdBy: opts.userId,
    }),
  );
  await seedTaskOwners(db);
  return taskId;
}

describe("extractAndAttachUploads project scoping", () => {
  it("same project, different task: upload still resolves and attaches", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId } = await createTestRuntime(db, {
        accountId: "acct-sibling",
      });

      // Delivering task A (has the agent) and sibling task B in the SAME project.
      // Models the real cross-task case: an upload created in the manager chat
      // (or a goal task) referenced from another task of the same project.
      const s = await scaffoldUploadTask(db, {
        withRuntime: { coordinatorRuntimeId: runtimeId },
        withWorker: false,
      });
      const siblingTaskId = await insertSiblingTask(db, {
        projectId: s.projectId,
        workflowId: s.workflowId,
        userId: s.userId,
        number: s.taskNumber + 1,
      });

      const storedPath = await seedFile(
        `/tmp/test-repos/scope-sibling-${siblingTaskId}`,
        "shared.txt",
        "shared bytes",
      );
      await db.insert(uploads).values({
        id: UPLOAD_ID,
        projectId: s.projectId,
        taskId: siblingTaskId,
        uploadedBy: s.userId,
        filename: "shared.txt",
        storedPath,
        sizeBytes: 12,
        mimeType: "text/plain",
      });

      vi.mocked(isRuntimeConnected).mockReturnValue(true);

      const pathMap = await extractAndAttachUploads(db, {
        taskId: s.taskId,
        targetAgentId: s.coordinator.id,
        uploadIds: [UPLOAD_ID],
      });

      // Resolves to the runtime ACK path for the upload's own task number.
      expect(pathMap.get(UPLOAD_ID)).toBe(
        `/repos/agents/${String(s.coordinator.id)}/${s.projectSlug}/upload/${String(s.taskNumber + 1)}/${UPLOAD_ID}/shared.txt`,
      );
      expect(attachUploadsCommand).toHaveBeenCalledOnce();
      const command = vi.mocked(attachUploadsCommand).mock.calls[0]?.[0];
      expect(command?.projectSlug).toBe(s.projectSlug);
      expect(command?.taskNumber).toBe(s.taskNumber + 1);
      expect(command?.files).toHaveLength(1);
      expect(sendRuntimeCommand).toHaveBeenCalledOnce();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("cross-project (same account): id is neither attached nor rewritten", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId } = await createTestRuntime(db, {
        accountId: "acct-xproj",
      });

      // Victim project A — the delivering task, with a connected runtime.
      const victim = await scaffoldUploadTask(db, {
        withRuntime: { coordinatorRuntimeId: runtimeId },
        withWorker: false,
      });
      // Project B: same account, different project.
      const other = await scaffoldUploadTask(db, {
        accountId: victim.accountId,
        userId: victim.userId,
        withWorker: false,
      });
      expect(other.projectId).not.toBe(victim.projectId);

      const storedPath = await seedFile(
        `/tmp/test-repos/scope-xproj-${other.taskId}`,
        "secret.pdf",
        "other project secret",
      );
      await db.insert(uploads).values({
        id: OTHER_PROJECT_UPLOAD_ID,
        projectId: other.projectId,
        taskId: other.taskId,
        uploadedBy: other.userId,
        filename: "secret.pdf",
        storedPath,
        sizeBytes: 20,
        mimeType: "application/pdf",
      });

      vi.mocked(isRuntimeConnected).mockReturnValue(true);

      await expect(
        extractAndAttachUploads(db, {
          taskId: victim.taskId,
          targetAgentId: victim.coordinator.id,
          uploadIds: [OTHER_PROJECT_UPLOAD_ID],
        }),
      ).rejects.toThrow("Cannot attach 1 referenced upload(s)");

      // Not attached: no bytes ever leave the control plane for this id.
      expect(attachUploadsCommand).not.toHaveBeenCalled();
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
      expect(deliverOrQueueToAgent).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("cross-account: id is neither attached nor rewritten", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId } = await createTestRuntime(db, {
        accountId: "acct-xacct",
      });

      const victim = await scaffoldUploadTask(db, {
        withRuntime: { coordinatorRuntimeId: runtimeId },
        withWorker: false,
      });
      // Fully independent tenant: its own account, user and project.
      const other = await scaffoldUploadTask(db, { withWorker: false });
      expect(other.accountId).not.toBe(victim.accountId);

      const storedPath = await seedFile(
        `/tmp/test-repos/scope-xacct-${other.taskId}`,
        "tenant.pdf",
        "other tenant secret",
      );
      await db.insert(uploads).values({
        id: OTHER_PROJECT_UPLOAD_ID,
        projectId: other.projectId,
        taskId: other.taskId,
        uploadedBy: other.userId,
        filename: "tenant.pdf",
        storedPath,
        sizeBytes: 19,
        mimeType: "application/pdf",
      });

      vi.mocked(isRuntimeConnected).mockReturnValue(true);

      await expect(
        extractAndAttachUploads(db, {
          taskId: victim.taskId,
          targetAgentId: victim.coordinator.id,
          uploadIds: [OTHER_PROJECT_UPLOAD_ID],
        }),
      ).rejects.toThrow("Cannot attach 1 referenced upload(s)");
      expect(attachUploadsCommand).not.toHaveBeenCalled();
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("out-of-scope id is indistinguishable from an id that exists nowhere", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId } = await createTestRuntime(db, {
        accountId: "acct-oracle",
      });

      const victim = await scaffoldUploadTask(db, {
        withRuntime: { coordinatorRuntimeId: runtimeId },
        withWorker: false,
      });
      const other = await scaffoldUploadTask(db, { withWorker: false });

      const storedPath = await seedFile(
        `/tmp/test-repos/scope-oracle-${other.taskId}`,
        "probe.txt",
        "probe bytes",
      );
      await db.insert(uploads).values({
        id: OTHER_PROJECT_UPLOAD_ID,
        projectId: other.projectId,
        taskId: other.taskId,
        uploadedBy: other.userId,
        filename: "probe.txt",
        storedPath,
        sizeBytes: 11,
        mimeType: "text/plain",
      });

      vi.mocked(isRuntimeConnected).mockReturnValue(true);

      const outOfScope = extractAndAttachUploads(db, {
        taskId: victim.taskId,
        targetAgentId: victim.coordinator.id,
        uploadIds: [OTHER_PROJECT_UPLOAD_ID],
      });
      const nowhere = extractAndAttachUploads(db, {
        taskId: victim.taskId,
        targetAgentId: victim.coordinator.id,
        uploadIds: [NOWHERE_UPLOAD_ID],
      });
      await expect(outOfScope).rejects.toThrow("Cannot attach 1 referenced upload(s)");
      await expect(nowhere).rejects.toThrow("Cannot attach 1 referenced upload(s)");

      // (b) Wrapper API: the delivered payload is identical modulo the id.
      vi.clearAllMocks();
      vi.mocked(isRuntimeConnected).mockReturnValue(true);
      vi.mocked(deliverOrQueueToAgent).mockResolvedValue({ outcome: "sent" });

      const resOutOfScope = await prepareAndDeliverPayloadWithUploads(db, {
        kind: "review_notice",
        taskId: victim.taskId,
        targetAgentId: victim.coordinator.id,
        payload: payloadWithUpload(OTHER_PROJECT_UPLOAD_ID),
        interruptAfterInput: false,
      });
      const resNowhere = await prepareAndDeliverPayloadWithUploads(db, {
        kind: "review_notice",
        taskId: victim.taskId,
        targetAgentId: victim.coordinator.id,
        payload: payloadWithUpload(NOWHERE_UPLOAD_ID),
        interruptAfterInput: false,
      });

      const deliveredOutOfScope = vi.mocked(deliverOrQueueToAgent).mock.calls[0]?.[1]?.payload;
      const deliveredNowhere = vi.mocked(deliverOrQueueToAgent).mock.calls[1]?.[1]?.payload;
      expect(deliveredOutOfScope?.replace(OTHER_PROJECT_UPLOAD_ID, "<ID>")).toBe(
        deliveredNowhere?.replace(NOWHERE_UPLOAD_ID, "<ID>"),
      );
      expect(resOutOfScope).toEqual(resNowhere);
      // Neither probe produced a runtime side effect the sender could time or observe.
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
      expect(attachUploadsCommand).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("mixed batch: one unresolved id prevents every attachment", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId } = await createTestRuntime(db, {
        accountId: "acct-mixed",
      });

      const victim = await scaffoldUploadTask(db, {
        withRuntime: { coordinatorRuntimeId: runtimeId },
        withWorker: false,
      });
      const other = await scaffoldUploadTask(db, { withWorker: false });

      const minePath = await seedFile(
        `/tmp/test-repos/scope-mixed-${victim.taskId}`,
        "mine.txt",
        "my bytes",
      );
      await db.insert(uploads).values({
        id: UPLOAD_ID,
        projectId: victim.projectId,
        taskId: victim.taskId,
        uploadedBy: victim.userId,
        filename: "mine.txt",
        storedPath: minePath,
        sizeBytes: 8,
        mimeType: "text/plain",
      });
      const theirsPath = await seedFile(
        `/tmp/test-repos/scope-mixed-${other.taskId}`,
        "theirs.txt",
        "their bytes",
      );
      await db.insert(uploads).values({
        id: OTHER_PROJECT_UPLOAD_ID,
        projectId: other.projectId,
        taskId: other.taskId,
        uploadedBy: other.userId,
        filename: "theirs.txt",
        storedPath: theirsPath,
        sizeBytes: 11,
        mimeType: "text/plain",
      });

      vi.mocked(isRuntimeConnected).mockReturnValue(true);

      await expect(
        extractAndAttachUploads(db, {
          taskId: victim.taskId,
          targetAgentId: victim.coordinator.id,
          uploadIds: [UPLOAD_ID, OTHER_PROJECT_UPLOAD_ID],
        }),
      ).rejects.toThrow("Cannot attach 1 referenced upload(s)");
      expect(attachUploadsCommand).not.toHaveBeenCalled();
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("fail closed: an unknown delivering task resolves nothing", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId } = await createTestRuntime(db, {
        accountId: "acct-notask",
      });

      const s = await scaffoldUploadTask(db, {
        withRuntime: { coordinatorRuntimeId: runtimeId },
        withWorker: false,
      });
      const storedPath = await seedFile(
        `/tmp/test-repos/scope-notask-${s.taskId}`,
        "doc.txt",
        "doc bytes",
      );
      await db.insert(uploads).values({
        id: UPLOAD_ID,
        projectId: s.projectId,
        taskId: s.taskId,
        uploadedBy: s.userId,
        filename: "doc.txt",
        storedPath,
        sizeBytes: 9,
        mimeType: "text/plain",
      });

      vi.mocked(isRuntimeConnected).mockReturnValue(true);

      // No project can be derived, so nothing may resolve — a deleted-mid-flight
      // task must not become a wildcard scope.
      await expect(
        extractAndAttachUploads(db, {
          taskId: ulid(),
          targetAgentId: s.coordinator.id,
          uploadIds: [UPLOAD_ID],
        }),
      ).rejects.toThrow("Cannot attach 1 referenced upload(s)");
      expect(attachUploadsCommand).not.toHaveBeenCalled();
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("fail closed: a deleted delivering task stops resolving a surviving sibling's upload", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId } = await createTestRuntime(db, {
        accountId: "acct-deleted",
      });

      // The upload hangs off a SIBLING task, so deleting the delivering task
      // does not cascade it away — the row is still there, still in the project
      // the delivering task used to belong to. Scope existence and upload
      // resolution are one statement (the `delivering_task` join), so the scope
      // cannot outlive the row it was derived from.
      const s = await scaffoldUploadTask(db, {
        withRuntime: { coordinatorRuntimeId: runtimeId },
        withWorker: false,
      });
      const siblingTaskId = await insertSiblingTask(db, {
        projectId: s.projectId,
        workflowId: s.workflowId,
        userId: s.userId,
        number: s.taskNumber + 1,
      });
      const storedPath = await seedFile(
        `/tmp/test-repos/scope-deleted-${siblingTaskId}`,
        "sib.txt",
        "sibling bytes",
      );
      await db.insert(uploads).values({
        id: UPLOAD_ID,
        projectId: s.projectId,
        taskId: siblingTaskId,
        uploadedBy: s.userId,
        filename: "sib.txt",
        storedPath,
        sizeBytes: 13,
        mimeType: "text/plain",
      });

      vi.mocked(isRuntimeConnected).mockReturnValue(true);

      // Sanity: it resolves while the delivering task exists.
      const before = await extractAndAttachUploads(db, {
        taskId: s.taskId,
        targetAgentId: s.coordinator.id,
        uploadIds: [UPLOAD_ID],
      });
      expect(before.size).toBe(1);

      // The agent row cascades with the task; keep the same targetAgentId so the
      // only variable is the delivering task's existence.
      const targetAgentId = s.coordinator.id;
      await db.delete(tasks).where(eq(tasks.id, s.taskId));
      vi.clearAllMocks();
      vi.mocked(isRuntimeConnected).mockReturnValue(true);

      await expect(
        extractAndAttachUploads(db, {
          taskId: s.taskId,
          targetAgentId,
          uploadIds: [UPLOAD_ID],
        }),
      ).rejects.toThrow("Cannot attach 1 referenced upload(s)");
      expect(attachUploadsCommand).not.toHaveBeenCalled();
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("desync: uploads.projectId in scope but the owning task is in another project — blocked", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId } = await createTestRuntime(db, {
        accountId: "acct-desync-a",
      });

      const victim = await scaffoldUploadTask(db, {
        withRuntime: { coordinatorRuntimeId: runtimeId },
        withWorker: false,
      });
      const other = await scaffoldUploadTask(db, { withWorker: false });

      // Nothing in the schema ties `uploads.project_id` to the referenced task's
      // project, so a desynced row is representable. The `tasks.projectId`
      // predicate is what refuses it.
      const storedPath = await seedFile(
        `/tmp/test-repos/scope-desync-a-${other.taskId}`,
        "d1.txt",
        "desync a",
      );
      await db.insert(uploads).values({
        id: OTHER_PROJECT_UPLOAD_ID,
        projectId: victim.projectId,
        taskId: other.taskId,
        uploadedBy: other.userId,
        filename: "d1.txt",
        storedPath,
        sizeBytes: 8,
        mimeType: "text/plain",
      });

      vi.mocked(isRuntimeConnected).mockReturnValue(true);

      await expect(
        extractAndAttachUploads(db, {
          taskId: victim.taskId,
          targetAgentId: victim.coordinator.id,
          uploadIds: [OTHER_PROJECT_UPLOAD_ID],
        }),
      ).rejects.toThrow("Cannot attach 1 referenced upload(s)");
      expect(attachUploadsCommand).not.toHaveBeenCalled();
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("desync: owning task in scope but uploads.projectId points elsewhere — blocked", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId } = await createTestRuntime(db, {
        accountId: "acct-desync-b",
      });

      const victim = await scaffoldUploadTask(db, {
        withRuntime: { coordinatorRuntimeId: runtimeId },
        withWorker: false,
      });
      const other = await scaffoldUploadTask(db, { withWorker: false });

      // Mirror image of the previous case: here the `uploads.projectId`
      // predicate is the one that refuses it.
      const storedPath = await seedFile(
        `/tmp/test-repos/scope-desync-b-${victim.taskId}`,
        "d2.txt",
        "desync b",
      );
      await db.insert(uploads).values({
        id: OTHER_PROJECT_UPLOAD_ID,
        projectId: other.projectId,
        taskId: victim.taskId,
        uploadedBy: victim.userId,
        filename: "d2.txt",
        storedPath,
        sizeBytes: 8,
        mimeType: "text/plain",
      });

      vi.mocked(isRuntimeConnected).mockReturnValue(true);

      await expect(
        extractAndAttachUploads(db, {
          taskId: victim.taskId,
          targetAgentId: victim.coordinator.id,
          uploadIds: [OTHER_PROJECT_UPLOAD_ID],
        }),
      ).rejects.toThrow("Cannot attach 1 referenced upload(s)");
      expect(attachUploadsCommand).not.toHaveBeenCalled();
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("memory conflict file prerequisites", () => {
  async function fixture(taskStatus: "created" | "running" = "running") {
    const { db, pglite } = await createTestDatabase();
    const s = await scaffoldUploadTask(db, { taskStatus });
    const { runtimeId } = await createTestRuntime(db, {
      accountId: s.accountId,
    });
    const incarnationId = crypto.randomUUID();
    await db
      .update(agents)
      .set({
        runtimeId,
        pid: 123,
        executionGeneration: 2,
        turnIncarnationId: incarnationId,
      })
      .where(eq(agents.id, s.coordinator.id));
    const kindId = ulid(),
      memoryId = ulid(),
      stageId = ulid(),
      pendingInputId = `provider-result-feedback:${ulid()}`;
    await db
      .insert(memoryKinds)
      .values({ id: kindId, projectId: s.projectId, name: "entity", description: "Entities" });
    await db.insert(memories).values({
      id: memoryId,
      projectId: s.projectId,
      seq: 1,
      kindId,
      description: "Current description",
      content: "Current body",
    });
    const current = {
      description: "Current description",
      content: "Current body",
      kindId,
      visibility: 63,
      version: "1",
    };
    await db.insert(memoryStages).values({
      id: stageId,
      projectId: s.projectId,
      ownerTaskId: s.taskId,
      cycle: 1,
      memoryId,
      seq: 1,
      op: "update",
      status: "conflict",
      baseKind: "shared",
      baseVersion: 1,
      baseDescription: current.description,
      baseContent: current.content,
      baseKindId: kindId,
      baseVisibility: 63,
      description: "Proposed description",
      content: "Proposed body",
      kindId,
      conflict: {
        base: current,
        current,
        proposed: { ...current, content: "Proposed body" },
        categories: ["content"],
        markerContent: "<<<<<<< current\nCurrent body\n=======\nProposed body\n>>>>>>> proposed",
      },
    });
    await db.insert(pendingAgentInputs).values({
      id: pendingInputId,
      taskId: s.taskId,
      targetAgentId: s.coordinator.id,
      kind: "review_notice",
      payload: "Immutable conflict notice",
      contentHash: "frozen-hash",
      notificationId: `memory-conflict:${stageId}`,
    });
    const { armMemoryConflictMaterialize } =
      await import("@/server/engine/memory/conflict-materialization");
    await db.transaction((tx) =>
      armMemoryConflictMaterialize(tx, {
        taskId: s.taskId,
        pendingInputId,
        recipientAgentId: s.coordinator.id,
        heads: [{ stageId, revision: 1, seq: 1 }],
      }),
    );
    async function effect() {
      const [row] = (await db.select().from(taskEffects))
        .filter((entry) => entry.effectKind === "memory_conflict_materialize")
        .sort((a, b) => b.id.localeCompare(a.id));
      if (!row) throw new Error("materialization effect missing");
      const [leased] = await db
        .update(taskEffects)
        .set({
          state: "leased",
          leaseToken: ulid(),
          leaseExpiresAt: new Date(Date.now() + 300_000),
        })
        .where(eq(taskEffects.id, row.id))
        .returning();
      if (!leased) throw new Error("lease missing");
      return leased;
    }
    return { db, pglite, s, stageId, pendingInputId, incarnationId, effect };
  }

  it.each(["project", "account"] as const)(
    "compensates queued repair files after accepted %s hard deletion without dispatch",
    async (kind) => {
      const f = await fixture();
      try {
        const { requestHardDeletion } = await import("@/server/engine/hard-deletion");
        await requestHardDeletion(f.db, {
          target:
            kind === "project"
              ? { kind, accountId: f.s.accountId, projectId: f.s.projectId }
              : { kind, accountId: f.s.accountId },
          actorUserId: f.s.userId,
          forceAbandonSlackCanvases: false,
          forceAbandonSlackTokens: false,
        });
        const { handleMemoryConflictMaterialize } =
          await import("@/server/engine/memory/conflict-materialization");
        expect(await handleMemoryConflictMaterialize(f.db, await f.effect())).toEqual({
          outcome: "compensated",
          error: kind + "_deletion_started",
        });
        expect(
          vi.mocked(sendRuntimeCommand).mock.calls.filter((c) => c[1].type === "WriteAgentFiles"),
        ).toHaveLength(0);
      } finally {
        await destroyTestDatabase(f.pglite);
      }
    },
  );

  it("holds delivery until exact ACKs, preserves notice bytes, and never replays ACKed files", async () => {
    const f = await fixture();
    try {
      const { handleMemoryConflictMaterialize, assertMemoryConflictResolutionReady } =
        await import("@/server/engine/memory/conflict-materialization");
      const { claimPendingInputDispatchRow } = await import("@/server/engine/delivery");
      const claim = () =>
        claimPendingInputDispatchRow(f.db, {
          id: f.pendingInputId,
          deliveryAttemptId: crypto.randomUUID(),
          executionGeneration: 2,
          spawnIncarnationId: f.incarnationId,
        });
      expect(await claim()).toBeNull();
      await expect(assertMemoryConflictResolutionReady(f.db, f.stageId, 1)).rejects.toThrow(
        "conflict notification pending, retry",
      );
      expect(
        vi
          .mocked(publishUserSignal)
          .mock.calls.some(
            (call) => call[2].type === "memoryChanged" && call[2].taskId === f.s.taskId,
          ),
      ).toBe(true);
      vi.mocked(publishUserSignal).mockClear();
      const effect = await f.effect();
      expect(await handleMemoryConflictMaterialize(f.db, effect)).toEqual({ outcome: "succeeded" });
      const [notice] = await f.db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.id, f.pendingInputId));
      expect(notice).toMatchObject({
        payload: "Immutable conflict notice",
        contentHash: "frozen-hash",
        materialization: {
          status: "materialized",
          incarnationId: f.incarnationId,
          ackedBatches: [`${f.stageId}.1`],
        },
      });
      expect(
        vi
          .mocked(publishUserSignal)
          .mock.calls.some(
            (call) => call[2].type === "memoryChanged" && call[2].taskId === f.s.taskId,
          ),
      ).toBe(true);
      expect(await claim()).not.toBeNull();
      await expect(
        assertMemoryConflictResolutionReady(f.db, f.stageId, 1),
      ).resolves.toBeUndefined();
      expect(await handleMemoryConflictMaterialize(f.db, effect)).toEqual({ outcome: "succeeded" });
      expect(
        vi
          .mocked(sendRuntimeCommand)
          .mock.calls.filter((call) => call[1].type === "WriteAgentFiles"),
      ).toHaveLength(1);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("rejects malformed paths and retains held notices across terminal cleanup", async () => {
    const f = await fixture();
    try {
      const { handleMemoryConflictMaterialize } =
        await import("@/server/engine/memory/conflict-materialization");
      const { acceptRuntimeCommand } = await import("../helpers/runtime-command-mocks");
      vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => ({
        ...(await acceptRuntimeCommand(...args)),
        result: {
          files: [{ relativePath: `${f.s.projectSlug}/mem/1.md`, path: "/wrong/agent/path" }],
        },
      }));
      expect((await handleMemoryConflictMaterialize(f.db, await f.effect())).outcome).toBe(
        "retryable",
      );
      const { terminallyRemovePendingInputsForTask } =
        await import("@/server/engine/pending-input-outbox");
      await f.db.transaction((tx) =>
        terminallyRemovePendingInputsForTask(tx, {
          taskId: f.s.taskId,
          reason: "task_terminal",
          commandIdPrefix: "test",
        }),
      );
      expect((await f.db.select().from(pendingAgentInputs))[0]?.materialization).toMatchObject({
        status: "materializing",
      });
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it.each(["materialized", "materializing"] as const)(
    "cancellation retracts an unconsumed %s notice and releases retention",
    async (status) => {
      const f = await fixture("created");
      try {
        const { handleMemoryConflictMaterialize } =
          await import("@/server/engine/memory/conflict-materialization");
        const { discardTaskMemoryHeads } = await import("@/server/engine/memory/stage-apply");
        const { terminallyRemovePendingInputsForTask } =
          await import("@/server/engine/pending-input-outbox");
        const { hasWave1TaskRetentionPin } = await import("@/server/db/wave1-deletion");
        const { installLegacyTaskStatusPreset } = await import("../helpers/task-state-preset");
        if (status === "materialized") {
          expect(await handleMemoryConflictMaterialize(f.db, await f.effect())).toEqual({
            outcome: "succeeded",
          });
          await f.db
            .update(taskEffects)
            .set({ state: "succeeded", leaseToken: null, leaseExpiresAt: null })
            .where(eq(taskEffects.effectKind, "memory_conflict_materialize"));
        }
        // Terminal cleanup must not remove a live repair prerequisite.
        await terminallyRemovePendingInputsForTask(f.db, {
          taskId: f.s.taskId,
          reason: "task_terminal",
          commandIdPrefix: "live-repair",
        });
        expect((await f.db.select().from(pendingAgentInputs))[0]?.materialization?.status).toBe(
          status,
        );
        expect(await hasWave1TaskRetentionPin(f.db, f.s.taskId)).toBe(true);
        await f.db
          .update(projects)
          .set({ taskDataRetentionDays: 1 })
          .where(eq(projects.id, f.s.projectId));
        await installLegacyTaskStatusPreset(f.db, f.s.taskId, "cancelled");
        await terminallyRemovePendingInputsForTask(f.db, {
          taskId: f.s.taskId,
          reason: "task_terminal",
          commandIdPrefix: "cancel-repair",
        });
        const [state] = await f.db
          .select()
          .from(taskStates)
          .where(eq(taskStates.taskId, f.s.taskId));
        if (!state) throw new Error("task state missing");
        await discardTaskMemoryHeads(f.db, {
          taskId: f.s.taskId,
          closureStamp: {
            kind: "abandoned",
            stamp: state.phaseChangedAt.toISOString(),
          },
        });
        expect((await f.db.select().from(memoryStages))[0]?.status).toBe("discarded");
        expect(await f.db.select().from(pendingAgentInputs)).toEqual([]);
        expect(
          (await f.db.select().from(taskEffects))
            .filter((effect) => effect.effectKind === "memory_conflict_materialize")
            .every((effect) => effect.state === "succeeded" && effect.leaseToken === null),
        ).toBe(true);
        expect(await hasWave1TaskRetentionPin(f.db, f.s.taskId)).toBe(false);
        expect(
          (await f.db.select().from(tasks).where(eq(tasks.id, f.s.taskId)))[0]
            ?.taskDataRetentionDueAt,
        ).not.toBeNull();
        await discardTaskMemoryHeads(f.db, {
          taskId: f.s.taskId,
          closureStamp: {
            kind: "abandoned",
            stamp: state.phaseChangedAt.toISOString(),
          },
        });
        expect(await f.db.select().from(pendingAgentInputs)).toEqual([]);
      } finally {
        await destroyTestDatabase(f.pglite);
      }
    },
  );

  it("requires an exact replacement before superseding manager-repaired notices and preserves uncovered heads", async () => {
    const f = await fixture();
    try {
      const { supersedeMemoryConflictNoticesAfterManagerRepair } =
        await import("@/server/engine/memory/conflict-materialization");
      const { completeEffect } = await import("@/server/task-state/effects/lease");
      const originalEffect = await f.effect();
      const [original] = await f.db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.id, f.pendingInputId));
      if (!original?.materialization || !originalEffect.leaseToken)
        throw new Error("Missing original prerequisite");
      await f.db
        .update(memoryStages)
        .set({ status: "pending", revision: 2, conflict: null })
        .where(eq(memoryStages.id, f.stageId));
      const replacementId = ulid(),
        unrelatedId = ulid();
      const input = {
        taskId: f.s.taskId,
        replacementPendingInputId: replacementId,
        resolvedHeads: [{ stageId: f.stageId, revision: 2, seq: 1 }],
        unresolvedHeads: [],
      };
      await expect(
        f.db.transaction((tx) => supersedeMemoryConflictNoticesAfterManagerRepair(tx, input)),
      ).rejects.toThrow("no replacement prerequisite");
      await f.db.insert(pendingAgentInputs).values({
        id: replacementId,
        taskId: f.s.taskId,
        targetAgentId: f.s.coordinator.id,
        kind: "review_notice",
        payload: "Authorized repair complete",
        contentHash: "replacement",
        materialization: original.materialization,
      });
      await expect(
        f.db.transaction((tx) => supersedeMemoryConflictNoticesAfterManagerRepair(tx, input)),
      ).rejects.toThrow("no replacement prerequisite");
      expect(
        (
          await f.db
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.id, f.pendingInputId))
        )[0]?.materialization,
      ).toEqual(original.materialization);
      expect(
        (await f.db.select().from(taskEffects).where(eq(taskEffects.id, originalEffect.id)))[0]
          ?.leaseToken,
      ).toBe(originalEffect.leaseToken);
      await f.db
        .update(pendingAgentInputs)
        .set({ materialization: null })
        .where(eq(pendingAgentInputs.id, replacementId));
      await f.db.insert(pendingAgentInputs).values({
        id: unrelatedId,
        taskId: f.s.taskId,
        targetAgentId: f.s.coordinator.id,
        kind: "review_notice",
        payload: "Independent repair obligation",
        contentHash: "unrelated",
        materialization: {
          ...original.materialization,
          heads: [...original.materialization.heads, { stageId: ulid(), revision: 1, seq: 2 }],
        },
      });
      await expect(
        f.db.transaction((tx) =>
          supersedeMemoryConflictNoticesAfterManagerRepair(tx, {
            ...input,
            resolvedHeads: [{ stageId: f.stageId, revision: 3, seq: 1 }],
          }),
        ),
      ).rejects.toThrow("transfer head changed");
      await f.db.transaction(async (tx) => {
        await tx.select().from(tasks).where(eq(tasks.id, f.s.taskId)).for("no key update");
        await tx.select().from(taskStates).where(eq(taskStates.taskId, f.s.taskId)).for("update");
        await supersedeMemoryConflictNoticesAfterManagerRepair(tx, input);
      });
      expect(
        await f.db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.id, f.pendingInputId)),
      ).toHaveLength(0);
      expect(
        (
          await f.db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.id, unrelatedId))
        )[0]?.materialization?.heads,
      ).toHaveLength(2);
      expect(
        (await f.db.select().from(taskEffects).where(eq(taskEffects.id, originalEffect.id)))[0],
      ).toMatchObject({ state: "succeeded", leaseToken: null, leaseExpiresAt: null });
      expect(
        (
          await completeEffect(f.db, {
            id: originalEffect.id,
            leaseToken: originalEffect.leaseToken,
          })
        ).outcome,
      ).toBe("lost_lease");
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("a late ACK cannot materialize a new incarnation, which gets its own file write", async () => {
    const f = await fixture();
    try {
      const { handleMemoryConflictMaterialize, ensureMemoryConflictMaterialized } =
        await import("@/server/engine/memory/conflict-materialization");
      const { acceptRuntimeCommand } = await import("../helpers/runtime-command-mocks");
      const next = crypto.randomUUID();
      vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => {
        const ack = await acceptRuntimeCommand(...args);
        await f.db
          .update(agents)
          .set({ turnIncarnationId: next })
          .where(eq(agents.id, f.s.coordinator.id));
        const command = args[1];
        return command.type === "WriteAgentFiles"
          ? {
              ...ack,
              result: {
                files: command.files.map((file) => ({
                  relativePath: file.relativePath,
                  path: `/repos/agents/${command.agentId}/${file.relativePath}`,
                })),
              },
            }
          : ack;
      });
      expect((await handleMemoryConflictMaterialize(f.db, await f.effect())).outcome).toBe(
        "retryable",
      );
      expect(
        await ensureMemoryConflictMaterialized(f.db, f.pendingInputId, f.s.coordinator.id, next, 2),
      ).toBe(false);
      expect((await handleMemoryConflictMaterialize(f.db, await f.effect())).outcome).toBe(
        "succeeded",
      );
      const ids = vi.mocked(sendRuntimeCommand).mock.calls.map((call) => call[4]);
      expect(ids).toHaveLength(2);
      expect(ids.every((id) => wireCommandIdSchema.safeParse(id).success)).toBe(true);
      expect(ids[1]).not.toBe(ids[0]);
      expect((await f.db.select().from(pendingAgentInputs))[0]?.materialization).toMatchObject({
        status: "materialized",
        incarnationId: next,
      });
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("cancels a settled head notice without publishing obsolete conflict files", async () => {
    const f = await fixture();
    try {
      const { handleMemoryConflictMaterialize } =
        await import("@/server/engine/memory/conflict-materialization");
      const { analyzeTaskMemoryHeads, publishTaskMemoryHeads } =
        await import("@/server/engine/memory/stage-apply");
      await f.db
        .update(memoryStages)
        .set({ status: "pending", revision: 2, conflict: null })
        .where(eq(memoryStages.id, f.stageId));
      const lease = { renew: () => Promise.resolve() };
      const analysis = await analyzeTaskMemoryHeads(f.db, {
        ownerTaskId: f.s.taskId,
        destination: "shared",
        lease,
        mode: "direct",
      });
      await publishTaskMemoryHeads(f.db, {
        ownerTaskId: f.s.taskId,
        destination: "shared",
        ...analysis,
        lease,
        assertOwner: () => Promise.resolve(),
      });
      expect(await f.db.select().from(pendingAgentInputs)).toEqual([]);
      expect((await handleMemoryConflictMaterialize(f.db, await f.effect())).outcome).toBe(
        "succeeded",
      );
      expect(await f.db.select().from(pendingAgentInputs)).toEqual([]);
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("holds oversized conflict fixtures without truncation", async () => {
    const f = await fixture();
    try {
      const content = "x".repeat(1024 * 1024 + 1);
      const [head] = await f.db.select().from(memoryStages).where(eq(memoryStages.id, f.stageId));
      if (!head?.conflict) throw new Error("conflict missing");
      await f.db
        .update(memoryStages)
        .set({ conflict: { ...head.conflict, markerContent: content } })
        .where(eq(memoryStages.id, f.stageId));
      const { handleMemoryConflictMaterialize } =
        await import("@/server/engine/memory/conflict-materialization");
      expect((await handleMemoryConflictMaterialize(f.db, await f.effect())).outcome).toBe(
        "retryable",
      );
      expect(
        (await f.db.select().from(pendingAgentInputs))[0]?.materialization?.lastError,
      ).toContain("exceeds runtime transport limits");
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });
  it("retries prefixed notice IDs with a stable valid wire command ID", async () => {
    const f = await fixture();
    try {
      const { handleMemoryConflictMaterialize } =
        await import("@/server/engine/memory/conflict-materialization");
      vi.mocked(sendRuntimeCommand).mockRejectedValueOnce(new Error("transport unavailable"));
      const effect = await f.effect();
      expect((await handleMemoryConflictMaterialize(f.db, effect)).outcome).toBe("retryable");
      expect((await handleMemoryConflictMaterialize(f.db, effect)).outcome).toBe("succeeded");
      const ids = vi.mocked(sendRuntimeCommand).mock.calls.map((call) => call[4]);
      expect(ids).toHaveLength(2);
      expect(ids[0]).toBe(ids[1]);
      expect(wireCommandIdSchema.safeParse(ids[0]).success).toBe(true);
      expect(ids[0]).toMatch(new RegExp(`^${effect.id}:memory:`));
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("bounds batches by escaped envelopes and head pairs, with stable per-head sidecars", async () => {
    const { batchMemoryConflictFiles } =
      await import("@/server/engine/memory/conflict-materialization");
    const batches = batchMemoryConflictFiles({
      projectSlug: "unc",
      agentId: 7,
      incarnationId: crypto.randomUUID(),
      executionGeneration: 2,
      heads: Array.from({ length: 40 }, (_, index) => ({
        stageId: ulid(),
        revision: 2,
        seq: index + 1,
        content: "\u0001".repeat(250_000),
      })),
    });
    expect(batches.length).toBeGreaterThan(2);
    for (const batch of batches) {
      expect(batch.heads.length).toBeLessThanOrEqual(32);
      expect(Buffer.byteLength(JSON.stringify(batch.files))).toBeLessThan(
        8 * 1024 * 1024 - 512 * 1024,
      );
      expect(batch.files.length).toBe(batch.heads.length * 2);
    }
  });
  it("does not replay ACKed batches after a later batch fails", async () => {
    const f = await fixture();
    try {
      const [first] = await f.db.select().from(memoryStages).where(eq(memoryStages.id, f.stageId));
      if (!first) throw new Error("head missing");
      const extra = Array.from({ length: 39 }, (_, index) => ({
        id: ulid(),
        projectId: f.s.projectId,
        ownerTaskId: f.s.taskId,
        cycle: 1,
        seq: index + 2,
        op: "create" as const,
        status: "conflict" as const,
        baseKind: "none" as const,
        kindId: first.kindId,
        description: "conflict",
        content: "body",
        conflict: {
          base: null,
          current: null,
          proposed: null,
          markerContent: "body",
          categories: ["content"],
        },
      }));
      await f.db.insert(memoryStages).values(extra);
      const heads = [
        { stageId: f.stageId, revision: 1, seq: 1 },
        ...extra.map((head) => ({ stageId: head.id, revision: 1, seq: head.seq })),
      ];
      const { armMemoryConflictMaterialize, handleMemoryConflictMaterialize } =
        await import("@/server/engine/memory/conflict-materialization");
      await f.db.transaction((tx) =>
        armMemoryConflictMaterialize(tx, {
          taskId: f.s.taskId,
          pendingInputId: f.pendingInputId,
          recipientAgentId: f.s.coordinator.id,
          heads,
        }),
      );
      const original = vi.mocked(sendRuntimeCommand).getMockImplementation();
      if (!original) throw new Error("mock missing");
      vi.mocked(sendRuntimeCommand)
        .mockImplementationOnce(original)
        .mockRejectedValueOnce(new Error("later batch unavailable"));
      const effect = await f.effect();
      expect((await handleMemoryConflictMaterialize(f.db, effect)).outcome).toBe("retryable");
      expect(
        (await f.db.select().from(pendingAgentInputs))[0]?.materialization?.ackedBatches,
      ).toHaveLength(32);
      expect((await handleMemoryConflictMaterialize(f.db, effect)).outcome).toBe("succeeded");
      expect(
        vi
          .mocked(sendRuntimeCommand)
          .mock.calls.filter((call) => call[1].type === "WriteAgentFiles")
          .map((call) => (call[1].type === "WriteAgentFiles" ? call[1].files.length : 0)),
      ).toEqual([64, 16, 16]);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("fences an expired materialization lease before file dispatch", async () => {
    const f = await fixture();
    try {
      const effect = await f.effect();
      await f.db
        .update(taskEffects)
        .set({ leaseExpiresAt: new Date(Date.now() - 1000) })
        .where(eq(taskEffects.id, effect.id));
      const { handleMemoryConflictMaterialize } =
        await import("@/server/engine/memory/conflict-materialization");
      expect((await handleMemoryConflictMaterialize(f.db, effect)).outcome).toBe("retryable");
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
      expect((await f.db.select().from(pendingAgentInputs))[0]?.materialization?.status).toBe(
        "materializing",
      );
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });
});
