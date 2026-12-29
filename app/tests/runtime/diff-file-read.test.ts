import { settleAgentDataRemoval } from "@/server/engine/agent-data-removal-settlement";
import { removalPending, requestAgentDataRemoval } from "@/server/engine/agent-data-removal";
import { serveSnapshotContent, serveSnapshotPatch } from "@/server/engine/diff-snapshots/http";
import { createHash } from "node:crypto";
import JSZip from "jszip";
import { beforeAll, afterAll, describe, expect, it, vi } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { getAuth } from "@/server/auth/auth";
import { agents, diffSnapshots, fileBlobs, members, projects, tasks } from "@/server/db/schema";
import { hashApiKey } from "@/server/runtime/api-key-hash";
import { runtimes } from "@/server/db/schema";
import { uploadSnapshot } from "@/server/engine/diff-snapshots/store";
import { readScope, readVersion, readFile } from "@/server/engine/diff-snapshots/read";
import { indexArchive, memberBytes } from "@/server/engine/diff-snapshots/archive";
import { MemoryFileStorage } from "../helpers/memory-file-storage";
import { setFileStorageForTests } from "@/server/storage";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask, signUpAndCreateOrganization } from "../helpers/fixtures";
import { seedRuntimeAuthorityGates } from "../helpers/runtime-fixtures";
import type { SnapshotManifest } from "@/lib/diff-snapshot";

const incarnation = "550e8400-e29b-41d4-a716-446655440000";
const storage = new MemoryFileStorage();
const body = "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-a\n+b\n";
function manifestFor(
  scope: SnapshotManifest["scope"],
  contentHash: string,
  files: SnapshotManifest["files"],
): SnapshotManifest {
  return {
    version: 1,
    scope,
    commitSha: scope === "commit" ? "a".repeat(40) : null,
    base: "b".repeat(40),
    head: null,
    baseRef: "main",
    uncommittedIncluded: true,
    capturedAt: new Date().toISOString(),
    contentHash,
    filesOmitted: 0,
    files,
  };
}
async function archive(text = body, scope: SnapshotManifest["scope"] = "task", image = false) {
  const zip = new JSZip();
  const manifest = manifestFor(scope, createHash("sha256").update(text).digest("hex"), [
    {
      path: "a.ts",
      oldPath: null,
      kind: "modified",
      binary: image,
      additions: 1,
      deletions: 1,
      size: 2,
      mimeType: "text/plain",
      diff: "f/0.diff",
      old: "f/0.old",
      new: "f/0.new",
      omitted: [],
    },
  ]);
  zip.file("manifest.json", JSON.stringify(manifest));
  zip.file("f/0.diff", text, { createFolders: false });
  zip.file("f/0.old", "a\n", { createFolders: false, compression: "STORE" });
  zip.file("f/0.new", image ? '<svg xmlns="http://www.w3.org/2000/svg"></svg>' : "b\n", {
    createFolders: false,
  });
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}
async function patchArchive(patches: (string | Buffer)[]) {
  const zip = new JSZip();
  const hash = createHash("sha256");
  const files = patches.map((patch, i): SnapshotManifest["files"][number] => {
    const diff = `f/${i}.diff`;
    hash.update(patch);
    zip.file(diff, patch, { createFolders: false });
    return {
      path: `file-${i}.ts`,
      oldPath: null,
      kind: "modified",
      binary: false,
      additions: 1,
      deletions: 1,
      size: null,
      mimeType: null,
      diff,
      old: null,
      new: null,
      omitted: [],
    };
  });
  zip.file("manifest.json", JSON.stringify(manifestFor("uncommitted", hash.digest("hex"), files)));
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}
describe("immutable diff snapshots", () => {
  let db: TestDb, pg: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
  let headers: Headers;
  let taskId: string, projectId: string, userId: string, runtimeId: string, agentId: number;
  let accountId: string;
  const key = "snapshot-test-key";
  beforeAll(async () => {
    const created = await createTestDatabase();
    db = created.db;
    pg = created.pglite;
    setFileStorageForTests("local", storage);
    const owner = await signUpAndCreateOrganization({
      auth: await getAuth(),
      email: "snapshots@example.com",
      password: "password12345",
      handle: "snapshot-test",
      organizationHandle: "snapshot-org",
    });
    const task = await scaffoldTask(db, {
      accountId: owner.organizationId,
      userId: owner.userId,
      taskNumber: 1,
      taskSlug: "snapshot-test",
    });
    headers = owner.headers;
    accountId = owner.organizationId;
    taskId = task.taskId;
    projectId = task.projectId;
    userId = owner.userId;
    runtimeId = ulid();
    await db.insert(runtimes).values({
      id: runtimeId,
      accountId: owner.organizationId,
      name: "snapshots",
      apiKeyHash: hashApiKey(key),
      status: "disconnected",
    });
    await seedRuntimeAuthorityGates(db);
    const [agent] = await db.select().from(agents).where(eq(agents.taskId, taskId)).limit(1);
    if (!agent) throw new Error("Missing fixture agent");
    agentId = agent.id;
    await db
      .update(agents)
      .set({ runtimeId, turnIncarnationId: incarnation })
      .where(eq(agents.id, agentId));
  });
  afterAll(async () => {
    setFileStorageForTests("local", null);
    await destroyTestDatabase(pg);
  });
  async function send(
    seq: number,
    text = body,
    token = key,
    scope: "task" | "uncommitted" | "commit" = "task",
    image = false,
    spawnIncarnationId = incarnation,
    declaredSize?: number,
  ) {
    return sendArchive(
      await archive(text, scope, image),
      seq,
      token,
      spawnIncarnationId,
      declaredSize,
    );
  }
  function sendArchive(
    bytes: Buffer,
    seq: number,
    token = key,
    spawnIncarnationId = incarnation,
    declaredSize = bytes.length,
  ) {
    return uploadSnapshot(
      db,
      new Request("http://localhost/api/runtime/diff-snapshots", {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "x-unc-runtime-id": runtimeId,
          "x-unc-agent-id": String(agentId),
          "x-unc-execution-generation": "0",
          "x-unc-spawn-incarnation-id": spawnIncarnationId,
          "x-unc-snapshot-seq": String(seq),
          "content-type": "application/zip",
          "content-length": String(declaredSize),
        },
        body: new Uint8Array(bytes),
      }),
    );
  }
  async function publishPatches(patches: (string | Buffer)[], seq: number) {
    expect(await sendArchive(await patchArchive(patches), seq)).toBe(201);
    const [current] = await db
      .select()
      .from(diffSnapshots)
      .where(and(eq(diffSnapshots.taskId, taskId), eq(diffSnapshots.seq, seq)));
    if (!current) throw new Error("Missing snapshot fixture");
    const starts = patches.map((_, i) => {
      const member = current.manifest.members[`f/${i}.diff`];
      if (!member) throw new Error("Missing patch fixture");
      return member.dataOffset;
    });
    return { starts, snapshotId: current.id };
  }
  function readUncommitted() {
    return readScope(db, userId, { taskId, projectId, scope: "uncommitted", agentId });
  }
  it("rejects authentication before body storage", async () => {
    await expect(send(1, body, "wrong-key")).rejects.toMatchObject({ status: 401 });
    await expect(send(1, body, key, "task", false, incarnation, 1073741825)).rejects.toMatchObject({
      status: 413,
    });
    expect(await db.select().from(fileBlobs)).toHaveLength(0);
  });
  it("publishes snapshots without a runtime socket and serves immutable file bodies", async () => {
    expect(await send(1)).toBe(201);
    const result = await readScope(db, userId, { taskId, projectId, scope: "task" });
    expect(result.files[0]?.diff).toBe(body);
    expect(result.snapshotAt).toBeTruthy();
    expect(result.scopes).toContain("task");
    expect(await send(3)).toBe(200);
    expect(await send(2, body + "older")).toBe(200);
    expect((await readScope(db, userId, { taskId, projectId, scope: "task" })).snapshotId).toBe(
      result.snapshotId,
    );
    expect(await send(4, body + "newer")).toBe(201);
    const version = await readVersion(db, userId, {
      taskId,
      projectId,
      snapshotId: result.snapshotId ?? "",
      path: "a.ts",
    });
    expect(
      (
        await readFile(
          version,
          version.snapshot.manifest.manifest.files[0] ??
            (() => {
              throw new Error("file");
            })(),
        )
      ).diff,
    ).toBe(body);
    await db
      .update(diffSnapshots)
      .set({ supersededAt: sql`clock_timestamp() - interval '11 minutes'` })
      .where(eq(diffSnapshots.id, result.snapshotId ?? ""));
    await expect(
      readVersion(db, userId, {
        taskId,
        projectId,
        snapshotId: result.snapshotId ?? "",
        path: "a.ts",
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
  it("offers uncommitted snapshots and keeps commit publication immutable", async () => {
    expect(await send(5, body, key, "uncommitted")).toBe(201);
    expect(
      (await readScope(db, userId, { taskId, projectId, scope: "uncommitted", agentId })).files,
    ).toHaveLength(1);
    expect(await send(6, body, key, "commit")).toBe(201);
    expect(await send(7, body + "different", key, "commit")).toBe(200);
    const commits = await db
      .select()
      .from(diffSnapshots)
      .where(and(eq(diffSnapshots.taskId, taskId), eq(diffSnapshots.scope, "commit")));
    expect(commits).toHaveLength(1);
  });
  it("serves a rebased commit from its pre-rebase snapshot on every scope request", async () => {
    // The commit snapshot published above is at "a"*40. The reconcile moved
    // its row to the replay "c"*40, which has no snapshot of its own yet.
    const { insertArtifact } = await import("@/server/engine/artifacts");
    const replay = "c".repeat(40);
    await insertArtifact(db, {
      id: ulid(),
      taskId,
      agentId,
      type: "commit",
      title: "rebased",
      refData: {
        sha: replay,
        branch: "b",
        message: "rebased",
        alignKey: "patch-a",
        priorShas: ["e".repeat(40), "a".repeat(40)],
      },
    });
    const direct = await readScope(db, userId, {
      taskId,
      projectId,
      scope: "commit",
      sha: "a".repeat(40),
    });
    expect(direct.snapshotId).toBeTruthy();
    expect(direct.capturedSha).toBeNull();
    const rebased = await readScope(db, userId, {
      taskId,
      projectId,
      scope: "commit",
      sha: replay,
    });
    expect(rebased.snapshotId).toBe(direct.snapshotId);
    expect(rebased.capturedSha).toBe("a".repeat(40));
    expect(rebased.files[0]?.diff).toBe(body);
    expect(rebased.scopes).toContain("commit");
    for (const scope of ["task", "uncommitted"] as const) {
      const other = await readScope(db, userId, { taskId, projectId, scope, sha: replay });
      expect(other.scopes).toContain("commit");
      expect(other.capturedSha).toBeNull();
    }
    const unrelated = await readScope(db, userId, {
      taskId,
      projectId,
      scope: "commit",
      sha: "d".repeat(40),
    });
    expect(unrelated.snapshotId).toBeNull();
    expect(unrelated.scopes).not.toContain("commit");
  });
  it("checks task/project ownership even when no snapshot exists", async () => {
    await expect(
      readScope(db, userId, { taskId, projectId: "other", scope: "task" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      readScope(db, userId, { taskId, projectId, scope: "uncommitted", agentId: 999999 }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("reads 342 patches in manifest order with bounded overlapping ranges", async () => {
    const patches = Array.from({ length: 342 }, (_, i) => `${body} context ${i}\n`);
    const { snapshotId } = await publishPatches(patches, 20);
    const read = storage.read.bind(storage);
    let active = 0;
    let peak = 0;
    const spy = vi.spyOn(storage, "read").mockImplementation(async (...args) => {
      const stream = await read(...args);
      peak = Math.max(peak, ++active);
      stream.once("end", () => {
        active--;
      });
      return stream;
    });
    try {
      const result = await readUncommitted();
      expect(result.snapshotId).toBe(snapshotId);
      expect(result.files.map(({ path, diff }) => ({ path, diff }))).toEqual(
        patches.map((diff, i) => ({ path: `file-${i}.ts`, diff })),
      );
      expect(spy).toHaveBeenCalledTimes(342);
      expect(peak).toBe(24);
      expect(active).toBe(0);
    } finally {
      spy.mockRestore();
    }
  });

  it("admits raw-fitting patches and debits their decoded bytes in order", async () => {
    const prefix = "a".repeat(4 * 1024 * 1024 - 7);
    const { starts } = await publishPatches(
      [prefix, "too big!", "x", Buffer.alloc(5, 0xff), "z"],
      21,
    );
    const before = storage.reads.length;
    const { files } = await readUncommitted();
    expect(files[0]?.diff).toHaveLength(prefix.length);
    expect(
      files.slice(1).map(({ diff, bodyDeferred, truncated }) => [diff, bodyDeferred, truncated]),
    ).toEqual([
      [null, true, false],
      ["x", false, false],
      ["\ufffd".repeat(5), false, false],
      [null, true, false],
    ]);
    expect(storage.reads.slice(before).map(({ range }) => range?.start)).toEqual([
      starts[0],
      starts[2],
      starts[3],
    ]);
  });

  it("truncates an oversized patch when earlier files returned zero patch bytes", async () => {
    const oversized = "\n" + "x".repeat(4 * 1024 * 1024);
    const { starts } = await publishPatches(["", oversized, oversized, "ok"], 22);
    const before = storage.reads.length;
    const { files } = await readUncommitted();
    expect(
      files.map(({ diff, bodyDeferred, truncated }) => [diff, bodyDeferred, truncated]),
    ).toEqual([
      ["", false, false],
      ["\n", false, true],
      [null, true, false],
      ["ok", false, false],
    ]);
    expect(storage.reads.slice(before).map(({ range }) => range?.start)).toEqual([
      starts[1],
      starts[3],
    ]);
  });

  it("rejects a mixed-success batch without starting a later batch", async () => {
    const { starts } = await publishPatches(Array<string>(25).fill(body), 23);
    const read = storage.read.bind(storage);
    const spy = vi.spyOn(storage, "read").mockImplementation((objectKey, range, options) => {
      if (range?.start === starts[1]) return Promise.reject(new Error("Member unavailable"));
      return read(objectKey, range, options);
    });
    try {
      await expect(readUncommitted()).rejects.toThrow("Member unavailable");
      const ranges = spy.mock.calls.map(([, range]) => range?.start);
      expect(ranges).toContain(starts[0]);
      expect(ranges).toContain(starts[1]);
      expect(ranges).not.toContain(starts[24]);
    } finally {
      spy.mockRestore();
    }
  });

  it("returns a truncated prefix and defers bodies outside the response budget", async () => {
    const text = body.repeat(100000);
    expect(await send(9, text)).toBe(201);
    const result = await readScope(db, userId, { taskId, projectId, scope: "task" });
    expect(result.files[0]?.truncated).toBe(true);
    expect(Buffer.byteLength(result.files[0]?.diff ?? "")).toBeLessThanOrEqual(4 * 1024 * 1024);
    const row = await readVersion(db, userId, {
      taskId,
      projectId,
      snapshotId: result.snapshotId ?? "",
      path: "a.ts",
    });
    const first = row.snapshot.manifest.manifest.files[0];
    if (!first) throw new Error("file");
    expect((await readFile(row, first, 0)).bodyDeferred).toBe(true);
  });

  it("authorizes HTTP content, supports stored-member ranges, and streams a patch", async () => {
    const scope = await readScope(db, userId, { taskId, projectId, scope: "task" });
    const id = scope.snapshotId ?? "";
    const url = "http://localhost/api/diff-snapshot/" + id + "/content?path=a.ts&side=old";
    expect((await serveSnapshotContent(new Request(url), id)).status).toBe(401);
    const rangedHeaders = new Headers(headers);
    rangedHeaders.set("range", "bytes=1-1");
    const ranged = await serveSnapshotContent(new Request(url, { headers: rangedHeaders }), id);
    expect(ranged.status).toBe(206);
    expect(await ranged.text()).toBe("\n");
    const patch = await serveSnapshotPatch(new Request("http://localhost/patch", { headers }), id);
    expect(patch.headers.get("content-type")).toContain("text/x-patch");
    expect((await patch.text()).startsWith("diff --git")).toBe(true);
    expect(await send(10, body + "svg", key, "task", true)).toBe(201);
    const image = await readScope(db, userId, { taskId, projectId, scope: "task" });
    const svg = await serveSnapshotContent(
      new Request(url.replace("side=old", "side=new"), { headers }),
      image.snapshotId ?? "",
    );
    expect(svg.headers.get("content-type")).toBe("image/svg+xml");
    expect(svg.headers.get("content-security-policy")).toContain("sandbox");
    await svg.text();
  });

  it("refuses HTTP reads of another user's manager task and of a project being deleted", async () => {
    // Publishes the same current snapshot the serving case leaves behind (a
    // replay when run in sequence), so this case also stands alone.
    expect([200, 201]).toContain(await send(10, body + "svg", key, "task", true));
    const scope = await readScope(db, userId, { taskId, projectId, scope: "task" });
    const id = scope.snapshotId ?? "";
    const teammate = await signUpAndCreateOrganization({
      auth: await getAuth(),
      email: "snapshot-mate@example.com",
      password: "password12345",
      handle: "snapshot-mate",
      organizationHandle: "snapshot-mate-org",
    });
    await db.insert(members).values({
      id: ulid(),
      organizationId: accountId,
      userId: teammate.userId,
      role: "member",
      createdAt: new Date(),
    });
    const content = (h: Headers) =>
      serveSnapshotContent(
        new Request(`http://localhost/api/diff-snapshot/${id}/content?path=a.ts&side=old`, {
          headers: h,
        }),
        id,
      );
    const patch = (h: Headers) =>
      serveSnapshotPatch(new Request("http://localhost/patch", { headers: h }), id);
    const statuses = async (h: Headers) => {
      const responses = [await content(h), await patch(h)];
      await Promise.all(responses.map((r) => r.text()));
      return responses.map((r) => r.status);
    };
    expect(await statuses(teammate.headers)).toEqual([200, 200]);
    try {
      await db.update(tasks).set({ kind: "manager" }).where(eq(tasks.id, taskId));
      expect(await statuses(teammate.headers)).toEqual([404, 404]);
      expect(await statuses(headers)).toEqual([200, 200]);
      await db
        .update(projects)
        .set({ canvasDeletionStartedAt: new Date() })
        .where(eq(projects.id, projectId));
      expect(await statuses(headers)).toEqual([404, 404]);
    } finally {
      await db.update(tasks).set({ kind: "regular" }).where(eq(tasks.id, taskId));
      await db
        .update(projects)
        .set({ canvasDeletionStartedAt: null })
        .where(eq(projects.id, projectId));
    }
  });

  it("advances the high-water mark on equal content across incarnations", async () => {
    const before = await readScope(db, userId, { taskId, projectId, scope: "task" });
    const next = "550e8400-e29b-41d4-a716-446655440001";
    await db.update(agents).set({ turnIncarnationId: next }).where(eq(agents.id, agentId));
    expect(await send(2, body + "svg", key, "task", true, next)).toBe(200);
    expect(await send(1, body + "stale", key, "task", false, next)).toBe(200);
    const after = await readScope(db, userId, { taskId, projectId, scope: "task" });
    expect(after.snapshotId).toBe(before.snapshotId);
    const [current] = await db
      .select()
      .from(diffSnapshots)
      .where(eq(diffSnapshots.id, before.snapshotId ?? ""));
    expect(current).toMatchObject({ seq: 2, spawnIncarnationId: next });
    await expect(send(11)).rejects.toMatchObject({ status: 409 });
  });

  it("accepts only the final diff from the just-removed incarnation", async () => {
    const ended = "550e8400-e29b-41d4-a716-446655440001";
    await db.transaction((tx) =>
      requestAgentDataRemoval(tx, [{ runtimeId, agentId, scope: "checkout" }]),
    );
    const removal = await removalPending(db, runtimeId, agentId);
    if (!removal) throw new Error("Missing removal");
    await settleAgentDataRemoval(db, removal, { done: true });
    await expect(send(20, body, key, "task", false, incarnation)).rejects.toMatchObject({
      status: 409,
    });
    expect(await send(20, body + "final removal diff", key, "task", false, ended)).toBe(201);
    const restarted = "550e8400-e29b-41d4-a716-446655440002";
    await db.update(agents).set({ turnIncarnationId: restarted }).where(eq(agents.id, agentId));
    await expect(send(21, body, key, "task", false, ended)).rejects.toMatchObject({ status: 409 });
  });

  it("indexes deflate members and verifies CRC", async () => {
    const data = await archive();
    await storage.put("zip-test", data, { contentLength: data.length });
    const index = await indexArchive(storage, "zip-test", data.length, 1073741824);
    const member = index.members["f/0.diff"];
    if (!member) throw new Error("member");
    expect((await memberBytes(storage, "zip-test", member, member.size)).toString()).toBe(body);
    await expect(
      memberBytes(storage, "zip-test", { ...member, crc32: 0 }, member.size),
    ).rejects.toThrow("CRC");
    const blobs = await db.select().from(fileBlobs);
    expect(blobs.some((b) => b.state === "live")).toBe(true);
  });
});

it("accepts a ZIP64 central directory and rejects encrypted, duplicate and out-of-bounds members", async () => {
  const bytes = await archive();
  const footer = bytes.subarray(bytes.length - 22);
  const start = bytes.length - 22;
  const record = Buffer.alloc(56);
  record.writeUInt32LE(0x06064b50, 0);
  record.writeBigUInt64LE(BigInt(44), 4);
  record.writeUInt16LE(45, 12);
  record.writeUInt16LE(45, 14);
  const count = BigInt(footer.readUInt16LE(10));
  record.writeBigUInt64LE(count, 24);
  record.writeBigUInt64LE(count, 32);
  record.writeBigUInt64LE(BigInt(footer.readUInt32LE(12)), 40);
  record.writeBigUInt64LE(BigInt(footer.readUInt32LE(16)), 48);
  const locator = Buffer.alloc(20);
  locator.writeUInt32LE(0x07064b50, 0);
  locator.writeBigUInt64LE(BigInt(start), 8);
  locator.writeUInt32LE(1, 16);
  const end = Buffer.from(footer);
  end.writeUInt16LE(65535, 8);
  end.writeUInt16LE(65535, 10);
  end.writeUInt32LE(0xffffffff, 12);
  end.writeUInt32LE(0xffffffff, 16);
  const zip64 = Buffer.concat([bytes.subarray(0, start), record, locator, end]);
  await storage.put("zip64", zip64, { contentLength: zip64.length });
  expect((await indexArchive(storage, "zip64", zip64.length, 1073741824)).manifest.scope).toBe(
    "task",
  );
  const central = footer.readUInt32LE(16);
  const bad = Buffer.from(bytes);
  bad.writeUInt16LE(1, central + 8);
  await storage.put("encrypted", bad, { contentLength: bad.length });
  await expect(indexArchive(storage, "encrypted", bad.length, 1073741824)).rejects.toThrow(
    "encoding",
  );
  const duplicate = Buffer.from(bytes);
  const lastName = duplicate.indexOf(Buffer.from("f/0.new"), central);
  Buffer.from("f/0.old").copy(duplicate, lastName);
  await storage.put("duplicate", duplicate, { contentLength: duplicate.length });
  await expect(indexArchive(storage, "duplicate", duplicate.length, 1073741824)).rejects.toThrow(
    "duplicate",
  );
  const offset = Buffer.from(bytes);
  offset.writeUInt32LE(0xffffff00, central + 42);
  await storage.put("bad-offset", offset, { contentLength: offset.length });
  await expect(indexArchive(storage, "bad-offset", offset.length, 1073741824)).rejects.toThrow(
    "bounds",
  );
  const inflated = await archive("x".repeat(10000));
  await storage.put("zip-bomb", inflated, { contentLength: inflated.length });
  await expect(
    indexArchive(storage, "zip-bomb", inflated.length, inflated.length),
  ).rejects.toMatchObject({ status: 413 });
});
