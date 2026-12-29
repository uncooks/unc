import { MemoryFileStorage } from "../helpers/memory-file-storage";
import os from "node:os";
import zlib from "node:zlib";
import { readUploadText } from "../helpers/upload-storage";
import { accounts, fileBlobs, images, members, projects, roles, users } from "@/server/db/schema";
import { blobHasNoReferences } from "@/server/storage/blobs";
import { POST as postImageRoute } from "@/app/api/images/route";
import { GET as getImageRoute } from "@/app/api/images/[file]/route";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import { getFileStorage, setFileStorageForTests } from "@/server/storage";
/**
 * Tenancy tests for the two upload HTTP routes, driven through the real route
 * handlers against PGlite with real Better-Auth sessions.
 *
 * Two boundaries are pinned here:
 *
 *  - **`POST /api/upload`** must refuse a `taskId` that does not live in the
 *    supplied `projectId`. `uploads.project_id` is denormalized with nothing
 *    tying it to the referenced task's project, so without this check a row
 *    with the caller's `project_id` and somebody else's `task_id` is
 *    insertable.
 *  - **`GET /api/upload/<id>`** accepts either an exact-id, short-lived runtime
 *    capability or a browser session joined through account membership. The
 *    session path must not reveal whether a refused id exists.
 *
 * Every "indistinguishable" assertion compares the two responses field by
 * field rather than checking each against a literal, so a future change that
 * moves both in the same direction stays green and one that splits them fails.
 */
import { describe, expect, it, beforeEach, vi } from "vitest";
import * as path from "node:path";
import * as fsp from "node:fs/promises";
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import { getAuth } from "@/server/auth/auth";
import { setTestDb } from "@/server/db/client";
import { tasks, uploads } from "@/server/db/schema";
import { resetServerEnvCache } from "@/env/server";
import { POST } from "@/app/api/upload/route";
import { GET } from "@/app/api/upload/[id]/route";
import { signUploadToken } from "@/server/engine/uploads";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask, signUpAndCreateOrganization } from "../helpers/fixtures";

beforeEach(() => {
  process.env.VITEST = "true";
  vi.clearAllMocks();
});

/** Point UPLOADS_DIR at a fresh temp dir and clear the memoized env. */
async function useUploadsDir(): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "unc-uploads-route-"));
  process.env.UPLOADS_DIR = dir;
  resetServerEnvCache();
  return dir;
}

async function releaseUploadsDir(dir: string): Promise<void> {
  await fsp.rm(dir, { recursive: true, force: true });
  delete process.env.UPLOADS_DIR;
  resetServerEnvCache();
}

/**
 * One authed user/org owning TWO projects, each with a task. Same account on
 * purpose: only the task→project link can refuse the cross-project write, so
 * the test cannot pass by accident on account-level membership.
 */
async function setupTwoProjects(db: TestDb) {
  const auth = await getAuth();
  const unique = ulid().slice(0, 10).toLowerCase();
  const { headers, organizationId, userId } = await signUpAndCreateOrganization({
    auth,
    email: `ul-${unique}@example.com`,
    password: "password12345",
    handle: `ul${unique}`,
    organizationHandle: `ul-org-${unique}`,
  });
  const a = await scaffoldTask(db, {
    accountId: organizationId,
    userId,
    taskNumber: 1,
    taskSlug: `upload-a-${unique}`,
    withWorker: false,
  });
  const b = await scaffoldTask(db, {
    accountId: organizationId,
    userId,
    taskNumber: 2,
    taskSlug: `upload-b-${unique}`,
    withWorker: false,
  });
  return { headers, organizationId, userId, a, b };
}

/** A second, unrelated user in their own org — the cross-tenant reader. */
async function setupOutsider() {
  const auth = await getAuth();
  const unique = ulid().slice(0, 10).toLowerCase();
  const { headers } = await signUpAndCreateOrganization({
    auth,
    email: `out-${unique}@example.com`,
    password: "password12345",
    handle: `out${unique}`,
    organizationHandle: `out-org-${unique}`,
  });
  return headers;
}

function postUpload(
  headers: Headers,
  fields: { projectId: string; taskId?: string; draftId?: string },
  file: { name: string; type: string; bytes: Buffer },
): Promise<Response> {
  const fd = new FormData();
  fd.set("projectId", fields.projectId);
  if (fields.taskId !== undefined) fd.set("taskId", fields.taskId);
  if (fields.draftId !== undefined) fd.set("draftId", fields.draftId);
  fd.set("file", new File([new Uint8Array(file.bytes)], file.name, { type: file.type }));
  const req = new Request("http://localhost/api/upload", {
    method: "POST",
    body: fd,
    headers,
  });
  return POST(req);
}

function getUpload(id: string, headers?: Headers, query = ""): Promise<Response> {
  const req = new Request(
    `http://localhost/api/upload/${encodeURIComponent(id)}${query}`,
    headers ? { headers } : undefined,
  );
  return GET(req, { params: Promise.resolve({ id }) });
}

/** Status + parsed body, for comparing two refusals to each other. */
async function shape(res: Response): Promise<{ status: number; body: { error?: string } }> {
  return { status: res.status, body: (await res.json()) as { error?: string } };
}

describe("POST /api/upload — taskId must belong to projectId", () => {
  it("accepts a task in the supplied project, and a draft scope", async () => {
    const { db, pglite } = await createTestDatabase();
    const dir = await useUploadsDir();
    try {
      const { headers, a } = await setupTwoProjects(db);

      const taskRes = await postUpload(
        headers,
        { projectId: a.projectId, taskId: a.taskId },
        { name: "notes.txt", type: "text/plain", bytes: Buffer.from("hello task") },
      );
      expect(taskRes.status).toBe(200);
      const taskBody = (await taskRes.json()) as { id: string; filename: string };
      expect(taskBody.filename).toBe("notes.txt");

      const taskRow = (await db.select().from(uploads).where(eq(uploads.id, taskBody.id)))[0];
      expect(taskRow?.projectId).toBe(a.projectId);
      expect(taskRow?.taskId).toBe(a.taskId);
      expect(taskRow?.draftId).toBeNull();
      expect(taskRow?.blobId).toBeTruthy();
      expect(taskRow && (await readUploadText(db, taskRow))).toBe("hello task");

      // The QuickCreatePopover path: no task exists yet, so no task check applies.
      const draftId = crypto.randomUUID();
      const draftRes = await postUpload(
        headers,
        { projectId: a.projectId, draftId },
        { name: "draft.txt", type: "text/plain", bytes: Buffer.from("hello draft") },
      );
      expect(draftRes.status).toBe(200);
      const draftBody = (await draftRes.json()) as { id: string };
      const draftRow = (await db.select().from(uploads).where(eq(uploads.id, draftBody.id)))[0];
      expect(draftRow?.draftId).toBe(draftId);
      expect(draftRow?.taskId).toBeNull();
    } finally {
      await releaseUploadsDir(dir);
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses a taskId from another project, writing no row and no file", async () => {
    const { db, pglite } = await createTestDatabase();
    const dir = await useUploadsDir();
    try {
      const { headers, a, b } = await setupTwoProjects(db);

      // Caller legitimately owns project A; task B is in project B.
      const res = await postUpload(
        headers,
        { projectId: a.projectId, taskId: b.taskId },
        { name: "evil.txt", type: "text/plain", bytes: Buffer.from("cross tenant") },
      );
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: "TASK_NOT_FOUND" });

      const rows = await db
        .select()
        .from(uploads)
        .where(and(eq(uploads.projectId, a.projectId), eq(uploads.taskId, b.taskId)));
      expect(rows).toHaveLength(0);
      // Nothing must be left on disk either — the check runs before the write.
      expect(await fsp.readdir(dir)).toHaveLength(0);
    } finally {
      await releaseUploadsDir(dir);
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps a durable cleanup record when the row fails to persist", async () => {
    const { db, pglite } = await createTestDatabase();
    const dir = await useUploadsDir();
    try {
      const { headers, a } = await setupTwoProjects(db);

      const storage = getFileStorage("local");
      const put = storage.put.bind(storage);
      const write = vi.spyOn(storage, "put").mockImplementationOnce(async (...args) => {
        const result = await put(...args);
        await db.delete(tasks).where(eq(tasks.id, a.taskId));
        return result;
      });
      const res = await postUpload(
        headers,
        { projectId: a.projectId, taskId: a.taskId },
        { name: "doomed.txt", type: "text/plain", bytes: Buffer.from("no row for me") },
      );
      setTestDb(db);

      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({
        error: "UPLOAD_FAILED",
        message: "Could not store doomed.txt (13 bytes)",
      });

      write.mockRestore();
      expect(await db.select().from(uploads)).toHaveLength(0);
      const [orphan] = await db.select().from(fileBlobs);
      expect(orphan?.state).toBe("deleting");
      expect(orphan && (await storage.stat(orphan.objectKey))).toEqual({ size: 13 });
    } finally {
      await releaseUploadsDir(dir);
      await destroyTestDatabase(pglite);
    }
  });

  it("names the file but never the storage failure text", async () => {
    const { db, pglite } = await createTestDatabase();
    const dir = await useUploadsDir();
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const { headers, a } = await setupTwoProjects(db);
      const storage = getFileStorage("local");
      const write = vi
        .spyOn(storage, "put")
        .mockRejectedValueOnce(new Error("EACCES: permission denied, open '/srv/unc/uploads/x'"));
      const res = await postUpload(
        headers,
        { projectId: a.projectId, taskId: a.taskId },
        { name: "notes.txt", type: "text/plain", bytes: Buffer.from("hello") },
      );
      setTestDb(db);
      write.mockRestore();

      expect(res.status).toBe(500);
      const body = await res.text();
      expect(JSON.parse(body)).toEqual({
        error: "UPLOAD_FAILED",
        message: "Could not store notes.txt (5 bytes)",
      });
      expect(body).not.toContain("/srv/unc");
      expect(logged).toHaveBeenCalledWith("[api/upload] writeUpload failed:", expect.any(Error));
    } finally {
      logged.mockRestore();
      await releaseUploadsDir(dir);
      await destroyTestDatabase(pglite);
    }
  });

  it("gives a cross-project taskId exactly the same answer as a nonexistent one", async () => {
    const { db, pglite } = await createTestDatabase();
    const dir = await useUploadsDir();
    try {
      const { headers, a, b } = await setupTwoProjects(db);
      const bytes = Buffer.from("probe");

      const foreign = await shape(
        await postUpload(
          headers,
          { projectId: a.projectId, taskId: b.taskId },
          { name: "probe.txt", type: "text/plain", bytes },
        ),
      );
      const absent = await shape(
        await postUpload(
          headers,
          { projectId: a.projectId, taskId: ulid() },
          { name: "probe.txt", type: "text/plain", bytes },
        ),
      );

      // "exists but isn't yours" must not be distinguishable from "doesn't exist"
      expect(foreign).toEqual(absent);
    } finally {
      await releaseUploadsDir(dir);
      await destroyTestDatabase(pglite);
    }
  });
});

describe("GET /api/upload/[id] — scoped capability or session", () => {
  it("serves the stored bytes to a member of the upload's account", async () => {
    const { db, pglite } = await createTestDatabase();
    const dir = await useUploadsDir();
    try {
      const { headers, a } = await setupTwoProjects(db);
      const created = await postUpload(
        headers,
        { projectId: a.projectId, taskId: a.taskId },
        { name: "réponse.txt", type: "text/plain", bytes: Buffer.from("served bytes") },
      );
      expect(created.status).toBe(200);
      const { id } = (await created.json()) as { id: string };

      const res = await getUpload(id, headers);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
      expect(res.headers.get("content-disposition") ?? "").toMatch(/^inline; filename=/);
      expect(Buffer.from(await res.arrayBuffer()).toString("utf8")).toBe("served bytes");
    } finally {
      await releaseUploadsDir(dir);
      await destroyTestDatabase(pglite);
    }
  });

  it("never renders an upload the browser could execute", async () => {
    const { db, pglite } = await createTestDatabase();
    const dir = await useUploadsDir();
    try {
      const { headers, a } = await setupTwoProjects(db);

      // The declared type is whatever the uploader put in the multipart part,
      // and the bytes are theirs too. Anything served `inline` on this origin
      // runs with the *reader's* session, so a member could escalate to an
      // owner just by getting one clicked.
      const cases: {
        type: string;
        name: string;
        disposition: "inline" | "attachment";
        served: string;
      }[] = [
        // Executable in a browser — must download, never render.
        {
          type: "text/html",
          name: "evil.html",
          disposition: "attachment",
          served: "application/octet-stream",
        },
        // SVG is the trap inside `image/*`: an image by name, a scriptable
        // document in fact.
        {
          type: "image/svg+xml",
          name: "evil.svg",
          disposition: "attachment",
          served: "application/octet-stream",
        },
        {
          type: "application/xhtml+xml",
          name: "evil.xhtml",
          disposition: "attachment",
          served: "application/octet-stream",
        },
        {
          type: "application/pdf",
          name: "doc.pdf",
          disposition: "attachment",
          served: "application/octet-stream",
        },
        // Parameters and case are stripped from the untrusted string, so a
        // dressed-up HTML type cannot slip past the essence comparison.
        {
          type: "TEXT/HTML; charset=utf-8",
          name: "shout.html",
          disposition: "attachment",
          served: "application/octet-stream",
        },
        // Garbage degrades to a download rather than to the browser's guess.
        {
          type: "not a mime type",
          name: "weird.bin",
          disposition: "attachment",
          served: "application/octet-stream",
        },
        // ...and the affordance that must survive: images and plain text open
        // in a tab, which is how attachments are actually read.
        { type: "image/png", name: "shot.png", disposition: "inline", served: "image/png" },
        {
          type: "text/plain",
          name: "notes.txt",
          disposition: "inline",
          served: "text/plain; charset=utf-8",
        },
      ];

      for (const c of cases) {
        const created = await postUpload(
          headers,
          { projectId: a.projectId, taskId: a.taskId },
          {
            name: c.name,
            type: c.type,
            bytes: Buffer.from("<script>alert(document.cookie)</script>"),
          },
        );
        expect(created.status, `uploading ${c.name}`).toBe(200);
        const { id } = (await created.json()) as { id: string };

        const res = await getUpload(id, headers);
        expect(res.status, c.name).toBe(200);
        expect(res.headers.get("content-type"), c.name).toBe(c.served);
        expect(res.headers.get("content-disposition") ?? "", c.name).toMatch(
          new RegExp(`^${c.disposition}; filename=`),
        );
        // Unconditional: without it the browser may sniff past the declared
        // type and hand the allowlist decision back to itself.
        expect(res.headers.get("x-content-type-options"), c.name).toBe("nosniff");
        await res.arrayBuffer();
      }
    } finally {
      await releaseUploadsDir(dir);
      await destroyTestDatabase(pglite);
    }
  });

  it("answers a non-member exactly as it answers a nonexistent id", async () => {
    const { db, pglite } = await createTestDatabase();
    const dir = await useUploadsDir();
    try {
      const { headers, a } = await setupTwoProjects(db);
      const created = await postUpload(
        headers,
        { projectId: a.projectId, taskId: a.taskId },
        { name: "secret.txt", type: "text/plain", bytes: Buffer.from("not yours") },
      );
      const { id } = (await created.json()) as { id: string };

      const outsiderHeaders = await setupOutsider();
      const foreign = await shape(await getUpload(id, outsiderHeaders));
      const absent = await shape(await getUpload(crypto.randomUUID(), outsiderHeaders));

      expect(foreign).toEqual(absent);
      expect(foreign).toEqual({ status: 404, body: { error: "NOT_FOUND" } });
    } finally {
      await releaseUploadsDir(dir);
      await destroyTestDatabase(pglite);
    }
  });

  it("stops serving a member once the account's deletion has started", async () => {
    const { db, pglite } = await createTestDatabase();
    const dir = await useUploadsDir();
    try {
      const { headers, organizationId, a } = await setupTwoProjects(db);
      const created = await postUpload(
        headers,
        { projectId: a.projectId, taskId: a.taskId },
        { name: "doomed.txt", type: "text/plain", bytes: Buffer.from("doomed") },
      );
      const { id } = (await created.json()) as { id: string };
      expect((await getUpload(id, headers)).status).toBe(200);

      await db
        .update(accounts)
        .set({ deletionStartedAt: new Date() })
        .where(eq(accounts.id, organizationId));
      const fenced = await shape(await getUpload(id, headers));
      expect(fenced).toEqual(await shape(await getUpload(crypto.randomUUID(), headers)));
      expect(fenced).toEqual({ status: 404, body: { error: "NOT_FOUND" } });
    } finally {
      await releaseUploadsDir(dir);
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps a manager chat's upload readable by other members of the project", async () => {
    const { db, pglite } = await createTestDatabase();
    const dir = await useUploadsDir();
    try {
      const { headers, organizationId, a } = await setupTwoProjects(db);
      const created = await postUpload(
        headers,
        { projectId: a.projectId, taskId: a.taskId },
        { name: "handoff.txt", type: "text/plain", bytes: Buffer.from("handed off") },
      );
      const { id } = (await created.json()) as { id: string };
      await db.update(tasks).set({ kind: "manager" }).where(eq(tasks.id, a.taskId));
      const unique = ulid().slice(0, 10).toLowerCase();
      const teammate = await signUpAndCreateOrganization({
        auth: await getAuth(),
        email: `mate-${unique}@example.com`,
        password: "password12345",
        handle: `mate${unique}`,
        organizationHandle: `mate-org-${unique}`,
      });
      await db.insert(members).values({
        id: crypto.randomUUID(),
        organizationId,
        userId: teammate.userId,
        role: "member",
        createdAt: new Date(),
      });
      const res = await getUpload(id, teammate.headers);
      expect(res.status).toBe(200);
      expect(Buffer.from(await res.arrayBuffer()).toString("utf8")).toBe("handed off");
    } finally {
      await releaseUploadsDir(dir);
      await destroyTestDatabase(pglite);
    }
  });

  it("answers an unauthenticated caller identically for a real and an invented id", async () => {
    const { db, pglite } = await createTestDatabase();
    const dir = await useUploadsDir();
    try {
      const { headers, a } = await setupTwoProjects(db);
      const created = await postUpload(
        headers,
        { projectId: a.projectId, taskId: a.taskId },
        { name: "anon.txt", type: "text/plain", bytes: Buffer.from("anon") },
      );
      const { id } = (await created.json()) as { id: string };

      const real = await shape(await getUpload(id));
      const invented = await shape(await getUpload(crypto.randomUUID()));

      expect(real).toEqual(invented);
      expect(real).toEqual({ status: 401, body: { error: "UNAUTHORIZED" } });
    } finally {
      await releaseUploadsDir(dir);
      await destroyTestDatabase(pglite);
    }
  });

  it("accepts only a valid capability bound to the requested upload id", async () => {
    const { db, pglite } = await createTestDatabase();
    const dir = await useUploadsDir();
    try {
      const { headers, a } = await setupTwoProjects(db);
      const created = await postUpload(
        headers,
        { projectId: a.projectId, taskId: a.taskId },
        { name: "bearer.txt", type: "text/plain", bytes: Buffer.from("bearer bytes") },
      );
      const { id } = (await created.json()) as { id: string };

      const token = await signUploadToken(id);
      const valid = await getUpload(id, undefined, `?token=${encodeURIComponent(token)}`);
      expect(valid.status).toBe(200);
      expect(valid.headers.get("x-content-type-options")).toBe("nosniff");
      expect(Buffer.from(await valid.arrayBuffer()).toString("utf8")).toBe("bearer bytes");

      const invalid = await getUpload(id, undefined, "?token=not-a-jwt");
      expect(invalid.status).toBe(401);
      expect(await invalid.json()).toEqual({ error: "UNAUTHORIZED" });

      const wrongId = crypto.randomUUID();
      const wrongIdToken = await signUploadToken(wrongId);
      const mismatched = await getUpload(
        id,
        undefined,
        `?token=${encodeURIComponent(wrongIdToken)}`,
      );
      expect(mismatched.status).toBe(401);
      expect(await mismatched.json()).toEqual({ error: "UNAUTHORIZED" });
    } finally {
      await releaseUploadsDir(dir);
      await destroyTestDatabase(pglite);
    }
  });
});

/**
 * A streamed body with no Content-Length (chunked / HTTP/2). The source records
 * every byte it hands out and whether the consumer cancelled it, so a test can
 * prove the route stopped reading instead of buffering the whole body.
 */
function streamedBody(head: Uint8Array, opts: { fillerBytes: number; tail?: Uint8Array }) {
  const chunk = new Uint8Array(16 * 1024).fill(0x61);
  const probe = { delivered: 0, cancelled: false };
  let sentHead = false;
  let filler = 0;
  let sentTail = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      let next: Uint8Array | null = null;
      if (!sentHead) {
        sentHead = true;
        next = head;
      } else if (filler < opts.fillerBytes) {
        next = chunk.subarray(0, Math.min(chunk.byteLength, opts.fillerBytes - filler));
        filler += next.byteLength;
      } else if (opts.tail && !sentTail) {
        sentTail = true;
        next = opts.tail;
      }
      if (next === null) {
        controller.close();
        return;
      }
      probe.delivered += next.byteLength;
      controller.enqueue(next);
    },
    cancel() {
      probe.cancelled = true;
    },
  });
  return { body, probe, chunkBytes: chunk.byteLength };
}

const BOUNDARY = "unc-streamed-boundary";

function multipartFileHead(fields: Record<string, string>, filename: string): Uint8Array {
  const parts = Object.entries(fields).map(
    ([name, value]) =>
      `--${BOUNDARY}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
  );
  return new TextEncoder().encode(
    `${parts.join("")}--${BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`,
  );
}

const multipartTail = new TextEncoder().encode(`\r\n--${BOUNDARY}--\r\n`);

function streamedRequest(url: string, headers: Headers, body: ReadableStream<Uint8Array>) {
  const sent = new Headers(headers);
  sent.set("content-type", `multipart/form-data; boundary=${BOUNDARY}`);
  sent.delete("content-length");
  return new Request(url, { method: "POST", headers: sent, body, duplex: "half" } as RequestInit);
}

describe("POST /api/upload and /api/images — streamed bodies without Content-Length", () => {
  it("refuses an oversized streamed upload once the cap is passed, reading no further and writing nothing", async () => {
    const { db, pglite } = await createTestDatabase();
    const dir = await useUploadsDir();
    process.env.UPLOADS_MAX_FILE_BYTES = "1024";
    resetServerEnvCache();
    try {
      const { headers, a } = await setupTwoProjects(db);
      const cap = 1024 + 64 * 1024;
      const { body, probe, chunkBytes } = streamedBody(
        multipartFileHead({ projectId: a.projectId, draftId: crypto.randomUUID() }, "big.bin"),
        { fillerBytes: 64 * cap, tail: multipartTail },
      );
      const req = streamedRequest("http://localhost/api/upload", headers, body);
      expect(req.headers.get("content-length")).toBeNull();
      const res = await POST(req);
      expect(res.status).toBe(413);
      expect(await res.json()).toEqual({ error: "FILE_TOO_LARGE", maxBytes: 1024 });
      expect(probe.cancelled).toBe(true);
      expect(probe.delivered).toBeLessThanOrEqual(cap + 2 * chunkBytes);
      expect(await db.select().from(uploads)).toHaveLength(0);
      expect(await db.select().from(fileBlobs)).toHaveLength(0);
    } finally {
      delete process.env.UPLOADS_MAX_FILE_BYTES;
      await releaseUploadsDir(dir);
      await destroyTestDatabase(pglite);
    }
  });

  it("accepts a streamed upload under the cap", async () => {
    const { db, pglite } = await createTestDatabase();
    const dir = await useUploadsDir();
    try {
      const { headers, a } = await setupTwoProjects(db);
      const { body, probe } = streamedBody(
        multipartFileHead({ projectId: a.projectId, draftId: crypto.randomUUID() }, "small.bin"),
        { fillerBytes: 40 * 1024, tail: multipartTail },
      );
      const res = await POST(streamedRequest("http://localhost/api/upload", headers, body));
      expect(res.status).toBe(200);
      expect(((await res.json()) as { size: number }).size).toBe(40 * 1024);
      expect(probe.cancelled).toBe(false);
      expect(await db.select().from(uploads)).toHaveLength(1);
    } finally {
      await releaseUploadsDir(dir);
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses an oversized streamed image once the cap is passed, reading no further and writing nothing", async () => {
    const { db, pglite } = await createTestDatabase();
    const dir = await useUploadsDir();
    try {
      const { headers, userId } = await setupTwoProjects(db);
      const cap = 512 * 1024 + 16 * 1024;
      const { body, probe, chunkBytes } = streamedBody(
        multipartFileHead({ kind: "user", targetId: userId }, "pic.png"),
        { fillerBytes: 16 * cap, tail: multipartTail },
      );
      const res = await postImageRoute(
        streamedRequest("http://localhost/api/images", headers, body),
      );
      expect(res.status).toBe(413);
      expect(await res.json()).toEqual({ error: "FILE_TOO_LARGE", maxBytes: 512 * 1024 });
      expect(probe.cancelled).toBe(true);
      expect(probe.delivered).toBeLessThanOrEqual(cap + 2 * chunkBytes);
      expect(await db.select().from(images)).toHaveLength(0);
      expect(await db.select().from(fileBlobs)).toHaveLength(0);
    } finally {
      await releaseUploadsDir(dir);
      await destroyTestDatabase(pglite);
    }
  });
});

describe("shared upload storage serving", () => {
  it("redirects browser downloads and previews on a second replica while proxying capabilities and SVG", async () => {
    const { db, pglite } = await createTestDatabase();
    const dir = await useUploadsDir();
    const aStorage = new MemoryFileStorage("s3");
    for (const [key, value] of Object.entries({
      FILE_STORAGE_BACKEND: "s3",
      S3_ENDPOINT: "http://internal.test",
      S3_PUBLIC_ENDPOINT: "https://public.test",
      S3_BUCKET: "private",
      S3_REGION: "garage",
      AWS_ACCESS_KEY_ID: "synthetic",
      AWS_SECRET_ACCESS_KEY: "synthetic",
    }))
      vi.stubEnv(key, value);
    resetServerEnvCache();
    setFileStorageForTests("s3", aStorage);
    try {
      const { headers, a } = await setupTwoProjects(db);
      const posted = await postUpload(
        headers,
        { projectId: a.projectId, taskId: a.taskId },
        { name: "report.txt", type: "text/plain", bytes: Buffer.from("shared bytes") },
      );
      expect(posted.status).toBe(200);
      const { id } = (await posted.json()) as { id: string };
      const bStorage = new MemoryFileStorage("s3", aStorage.objects);
      setFileStorageForTests("s3", bStorage);
      expect((await getUpload(id, headers)).status).toBe(302);
      expect(bStorage.signed[0]?.options.ttlSeconds).toBe(3600);
      expect(bStorage.reads).toHaveLength(0);
      const download = await getUpload(id, headers, "?download=1");
      expect(download.status).toBe(302);
      expect(download.headers.get("referrer-policy")).toBe("no-referrer");
      expect(download.headers.get("cache-control")).toBe("private, no-store");
      expect(bStorage.signed[1]?.options).toMatchObject({
        ttlSeconds: 300,
        contentType: "text/plain; charset=utf-8",
      });
      expect(bStorage.signed[1]?.options.contentDisposition).toMatch(/^attachment;/);
      const token = await signUploadToken(id);
      const runtime = await getUpload(id, undefined, `?token=${token}&download=1`);
      expect(runtime.status).toBe(200);
      expect(await runtime.text()).toBe("shared bytes");
      expect(bStorage.signed).toHaveLength(2);
      const stat = vi.spyOn(bStorage, "stat");
      expect((await getUpload(id)).status).toBe(401);
      expect(stat).not.toHaveBeenCalled();
      const svg = await postUpload(
        headers,
        { projectId: a.projectId, taskId: a.taskId },
        { name: "drawing.svg", type: "image/svg+xml", bytes: Buffer.from("<svg/>") },
      );
      const svgId = ((await svg.json()) as { id: string }).id;
      const preview = await getUpload(svgId, headers);
      expect(preview.status).toBe(200);
      expect(preview.headers.get("content-type")).toBe("application/octet-stream");
      await preview.text();
      vi.stubEnv("FILE_STORAGE_PROXY_PREVIEWS", "true");
      resetServerEnvCache();
      const proxied = await getUpload(id, headers);
      expect(proxied.status).toBe(200);
      await proxied.text();
    } finally {
      setFileStorageForTests("s3", null);
      vi.unstubAllEnvs();
      resetServerEnvCache();
      await releaseUploadsDir(dir);
      await destroyTestDatabase(pglite);
    }
  });
});

/** A real, decodable RGBA PNG of `w`×`h`, optionally padded past the size cap with an ancillary chunk. */
function pngBytes(w: number, h: number, padBytes = 0): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length, 0);
    head.write(type, 4, "latin1");
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(Buffer.concat([head.subarray(4), data])), 0);
    return Buffer.concat([head, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr.set([8, 6, 0, 0, 0], 8);
  const raw = Buffer.alloc((w * 4 + 1) * h);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    ...(padBytes > 0 ? [chunk("tEXt", Buffer.alloc(padBytes, 0x61))] : []),
    chunk("IDAT", zlib.deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function postImage(
  headers: Headers | undefined,
  fields: { kind: string; targetId: string; projectId?: string },
  bytes: Buffer = pngBytes(4, 4),
): Promise<Response> {
  const fd = new FormData();
  fd.set("kind", fields.kind);
  fd.set("targetId", fields.targetId);
  if (fields.projectId !== undefined) fd.set("projectId", fields.projectId);
  fd.set("file", new File([new Uint8Array(bytes)], "pic.png", { type: "image/png" }));
  return postImageRoute(
    new Request("http://localhost/api/images", { method: "POST", body: fd, headers }),
  );
}

function getImage(file: string): Promise<Response> {
  return getImageRoute(new Request(`http://localhost/api/images/${file}`), {
    params: Promise.resolve({ file }),
  });
}

async function imageCaller(db: TestDb, headers: Headers) {
  const ctx = await createTRPCContext(headers);
  ctx.db = db;
  return appRouter.createCaller(ctx);
}

/** Owner + project (with a role), a plain member of the same org, and an outsider. */
async function setupImageOwners(db: TestDb) {
  const owner = await setupTwoProjects(db);
  const auth = await getAuth();
  const unique = ulid().slice(0, 10).toLowerCase();
  const [org] = await db
    .select({ slug: accounts.slug })
    .from(accounts)
    .where(eq(accounts.id, owner.organizationId));
  if (!org) throw new Error("owner org missing");
  const member = await signUpAndCreateOrganization({
    auth,
    email: `mem-${unique}@example.com`,
    password: "password12345",
    handle: `mem${unique}`,
    organizationHandle: org.slug,
  });
  await db
    .update(members)
    .set({ role: "member" })
    .where(
      and(eq(members.userId, member.userId), eq(members.organizationId, owner.organizationId)),
    );
  return { ...owner, member, outsider: await setupOutsider() };
}

describe("POST /api/images — avatar, logo and role image ownership", () => {
  it("lets a user set only their own avatar, an admin the org logo, and a project member a role image", async () => {
    const { db, pglite } = await createTestDatabase();
    const dir = await useUploadsDir();
    try {
      const s = await setupImageOwners(db);

      const self = await postImage(s.headers, { kind: "user", targetId: s.userId });
      expect(self.status).toBe(200);
      const selfBody = (await self.json()) as { id: string; url: string };
      expect(selfBody.url).toBe(`/api/images/${selfBody.id}.png`);
      const [user] = await db
        .select({ image: users.image })
        .from(users)
        .where(eq(users.id, s.userId));
      expect(user?.image).toBe(selfBody.url);
      expect((await postImage(s.member.headers, { kind: "user", targetId: s.userId })).status).toBe(
        404,
      );

      expect(
        (await postImage(s.headers, { kind: "account", targetId: s.organizationId })).status,
      ).toBe(200);
      const [account] = await db
        .select({ logo: accounts.logo })
        .from(accounts)
        .where(eq(accounts.id, s.organizationId));
      expect(account?.logo).toMatch(/^\/api\/images\/[0-9a-f-]{36}\.png$/);
      const memberLogo = await shape(
        await postImage(s.member.headers, { kind: "account", targetId: s.organizationId }),
      );
      const absentId = crypto.randomUUID();
      const absentLogo = await shape(
        await postImage(s.member.headers, { kind: "account", targetId: absentId }),
      );
      const refusal = (targetId: string) => ({
        status: 404,
        body: {
          error: "NOT_FOUND",
          message: `account ${targetId} was not found or you cannot edit its image`,
        },
      });
      // Only the caller-supplied id differs: a forbidden target reads as an absent one.
      expect(memberLogo).toEqual(refusal(s.organizationId));
      expect(absentLogo).toEqual(refusal(absentId));

      const role = { kind: "role", targetId: s.a.workerRoleId, projectId: s.a.projectId };
      expect((await postImage(s.member.headers, role)).status).toBe(200);
      const [roleRow] = await db
        .select({ avatarImage: roles.avatarImage })
        .from(roles)
        .where(eq(roles.id, s.a.workerRoleId));
      expect(roleRow?.avatarImage).toMatch(/^\/api\/images\/[0-9a-f-]{36}\.png$/);
      expect((await postImage(s.outsider, role)).status).toBe(404);
      // A role from another project, the manager role, and an archived role all refuse.
      expect((await postImage(s.headers, { ...role, targetId: s.b.workerRoleId })).status).toBe(
        404,
      );
      await db
        .update(projects)
        .set({ managerRoleId: s.a.coordinatorRoleId })
        .where(eq(projects.id, s.a.projectId));
      expect(
        (await postImage(s.headers, { ...role, targetId: s.a.coordinatorRoleId })).status,
      ).toBe(404);
      await db.update(roles).set({ deletedAt: new Date() }).where(eq(roles.id, s.a.workerRoleId));
      expect((await postImage(s.headers, role)).status).toBe(404);

      expect((await postImage(undefined, { kind: "user", targetId: s.userId })).status).toBe(401);
      expect(await db.select().from(images)).toHaveLength(3);
    } finally {
      await releaseUploadsDir(dir);
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses anything but a PNG within 256px and 512 KiB, writing nothing", async () => {
    const { db, pglite } = await createTestDatabase();
    const dir = await useUploadsDir();
    try {
      const { headers, userId } = await setupTwoProjects(db);
      const target = { kind: "user", targetId: userId };
      expect(
        await shape(await postImage(headers, target, Buffer.from("GIF89a not a png"))),
      ).toEqual({
        status: 400,
        body: { error: "INVALID_IMAGE", message: "The image is not an accepted PNG (not_png)" },
      });
      expect((await postImage(headers, target, pngBytes(257, 4))).status).toBe(400);
      expect((await postImage(headers, target, pngBytes(0, 4))).status).toBe(400);
      const big = await postImage(headers, target, pngBytes(4, 4, 520 * 1024));
      expect(big.status).toBe(413);
      expect(((await big.json()) as { error: string }).error).toBe("FILE_TOO_LARGE");
      expect((await postImage(headers, { kind: "nope", targetId: userId })).status).toBe(400);
      expect(await db.select().from(images)).toHaveLength(0);
      expect(await db.select().from(fileBlobs)).toHaveLength(0);
      expect((await postImage(headers, target, pngBytes(256, 256))).status).toBe(200);
    } finally {
      await releaseUploadsDir(dir);
      await destroyTestDatabase(pglite);
    }
  });

  it("releases the previous blob on replace and remove, and on owner delete leaves it reclaimable", async () => {
    const { db, pglite } = await createTestDatabase();
    const dir = await useUploadsDir();
    try {
      const { headers, a } = await setupTwoProjects(db);
      const role = { kind: "role", targetId: a.workerRoleId, projectId: a.projectId };
      const first = (await (await postImage(headers, role)).json()) as { id: string };
      const second = (await (await postImage(headers, role)).json()) as { id: string };
      const blobState = async (imageBlobId: string) =>
        (
          await db
            .select({ state: fileBlobs.state })
            .from(fileBlobs)
            .where(eq(fileBlobs.id, imageBlobId))
        )[0]?.state;

      const blobs = await db.select().from(fileBlobs);
      expect(blobs).toHaveLength(2);
      const [current] = await db.select().from(images);
      expect(current?.id).toBe(second.id);
      expect(blobs.find((b) => b.id !== current?.blobId)?.state).toBe("deleting");
      expect((await getImage(`${first.id}.png`)).status).toBe(404);

      const caller = await imageCaller(db, headers);
      await caller.image.remove({ kind: "role", targetId: a.workerRoleId, projectId: a.projectId });
      expect(await db.select().from(images)).toHaveLength(0);
      expect(await blobState(current?.blobId ?? "")).toBe("deleting");
      const [cleared] = await db
        .select({ avatarImage: roles.avatarImage })
        .from(roles)
        .where(eq(roles.id, a.workerRoleId));
      expect(cleared?.avatarImage).toBeNull();
      await expect(
        caller.image.remove({
          kind: "role",
          targetId: a.workerRoleId,
          projectId: crypto.randomUUID(),
        }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });

      // Deleting the owner cascades the image row; maintenance's predicate then sees the blob unreferenced.
      const third = (await (await postImage(headers, role)).json()) as { id: string };
      const [row] = await db.select().from(images).where(eq(images.id, third.id));
      await db.delete(roles).where(eq(roles.id, a.workerRoleId));
      expect(await db.select().from(images)).toHaveLength(0);
      const unreferenced = await db
        .select({ id: fileBlobs.id })
        .from(fileBlobs)
        .where(and(eq(fileBlobs.id, row?.blobId ?? ""), blobHasNoReferences()));
      expect(unreferenced).toHaveLength(1);
    } finally {
      await releaseUploadsDir(dir);
      await destroyTestDatabase(pglite);
    }
  });
});

describe("GET /api/images/<id>.png — public by unguessable id", () => {
  it("serves the PNG to anyone with immutable caching, and 404s malformed and unknown ids alike", async () => {
    const { db, pglite } = await createTestDatabase();
    const dir = await useUploadsDir();
    try {
      const { headers, userId } = await setupTwoProjects(db);
      const bytes = pngBytes(8, 8);
      const posted = (await (
        await postImage(headers, { kind: "user", targetId: userId }, bytes)
      ).json()) as {
        id: string;
      };

      const res = await getImage(`${posted.id}.png`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("image/png");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("content-disposition") ?? "").toMatch(/^inline;/);
      expect(res.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
      expect(Buffer.from(await res.arrayBuffer()).equals(bytes)).toBe(true);

      const unknown = await getImage(`${crypto.randomUUID()}.png`);
      const malformed = await getImage(`${posted.id}.svg`);
      expect(unknown.status).toBe(404);
      expect(malformed.status).toBe(404);
      expect(unknown.headers.get("cache-control")).not.toContain("public");
      expect(await unknown.text()).toBe(await malformed.text());
      expect((await getImage("../etc/passwd")).status).toBe(404);
    } finally {
      await releaseUploadsDir(dir);
      await destroyTestDatabase(pglite);
    }
  });

  it("redirects to a signed URL on S3 like every other stored file", async () => {
    const { db, pglite } = await createTestDatabase();
    const dir = await useUploadsDir();
    const storage = new MemoryFileStorage("s3");
    for (const [key, value] of Object.entries({
      FILE_STORAGE_BACKEND: "s3",
      S3_ENDPOINT: "http://internal.test",
      S3_PUBLIC_ENDPOINT: "https://public.test",
      S3_BUCKET: "private",
      S3_REGION: "garage",
      AWS_ACCESS_KEY_ID: "synthetic",
      AWS_SECRET_ACCESS_KEY: "synthetic",
    }))
      vi.stubEnv(key, value);
    resetServerEnvCache();
    setFileStorageForTests("s3", storage);
    try {
      const { headers, userId } = await setupTwoProjects(db);
      const posted = await postImage(headers, { kind: "user", targetId: userId });
      expect(posted.status).toBe(200);
      const { id } = (await posted.json()) as { id: string };
      const [blob] = await db.select().from(fileBlobs);
      expect(blob).toMatchObject({ backend: "s3", kind: "image", state: "live" });
      expect(blob?.objectKey).toMatch(/^images\//);
      const res = await getImage(`${id}.png`);
      expect(res.status).toBe(302);
      expect(storage.signed[0]?.options.contentType).toBe("image/png");
    } finally {
      setFileStorageForTests("s3", null);
      vi.unstubAllEnvs();
      resetServerEnvCache();
      await releaseUploadsDir(dir);
      await destroyTestDatabase(pglite);
    }
  });
});
