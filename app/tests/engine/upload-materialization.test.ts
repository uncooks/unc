import { storeTestBlob } from "../helpers/upload-storage";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { uploads } from "@/server/db/schema";
import { resolveUploadRefs } from "@/server/engine/uploads";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";

vi.mock("@/server/runtime/commands", async (original) => {
  const { checkedRuntimeCommandMock } = await import("../helpers/runtime-command-mocks");
  return {
    ...(await original<typeof import("@/server/runtime/commands")>()),
    sendRuntimeCommand: checkedRuntimeCommandMock(),
  };
});
let database: Awaited<ReturnType<typeof createTestDatabase>>;
beforeEach(async () => {
  database = await createTestDatabase();
  vi.mocked(sendRuntimeCommand).mockReset();
});
afterEach(async () => {
  await destroyTestDatabase(database.pglite);
});

it("resolves at most 100 distinct result uploads and reports the excess without runtime I/O", async () => {
  const { db } = database;
  const s = await scaffoldTask(db, { withWorker: false });
  const ids = Array.from({ length: 101 }, () => crypto.randomUUID());
  const blobId = await storeTestBlob(db);
  await db.insert(uploads).values(
    ids.map((id) => ({
      id,
      projectId: s.projectId,
      taskId: s.taskId,
      uploadedBy: s.userId,
      filename: 'résumé "final".txt',
      blobId,
      sizeBytes: 3,
      mimeType: "text/plain",
    })),
  );
  const resolved = await resolveUploadRefs(db, {
    taskId: s.taskId,
    uploadIds: [...ids.slice(0, 1), ...ids],
  });
  expect(resolved.uploads).toHaveLength(100);
  expect(resolved.unresolvedIds).toEqual(ids.slice(100));
  expect(resolved.uploads[0]).toMatchObject({
    uploadId: ids[0],
    filename: 'résumé "final".txt',
    projectSlug: s.projectSlug,
    taskNumber: s.taskNumber,
  });
  expect(resolved.uploads.every((upload) => upload.url.startsWith("http"))).toBe(true);
  expect(sendRuntimeCommand).not.toHaveBeenCalled();
});

it("refuses foreign-project uploads even within the same account", async () => {
  const { db } = database;
  const s = await scaffoldTask(db, { withWorker: false });
  const foreign = await scaffoldTask(db, {
    accountId: s.accountId,
    userId: s.userId,
    withWorker: false,
    taskNumber: 2,
  });
  const id = crypto.randomUUID();
  await db.insert(uploads).values({
    id,
    projectId: foreign.projectId,
    taskId: foreign.taskId,
    uploadedBy: s.userId,
    filename: "secret.txt",
    blobId: await storeTestBlob(db),
    sizeBytes: 3,
    mimeType: "text/plain",
  });
  expect(await resolveUploadRefs(db, { taskId: s.taskId, uploadIds: [id] })).toEqual({
    uploads: [],
    unresolvedIds: [id],
  });
  expect(sendRuntimeCommand).not.toHaveBeenCalled();
});
