import { attachFixtureRepository, type TestRepository } from "../helpers/fixtures";
import { pinConvertedTask } from "../helpers/converted-task";
import { members } from "@/server/db/schema";
import { storeTestBlob } from "../helpers/upload-storage";
import * as artifactEngine from "@/server/engine/artifacts";
import { MemoryFileStorage } from "../helpers/memory-file-storage";
import { fileBlobs } from "@/server/db/schema";
import { GET as GETImage } from "@/app/api/artifact-image/[artifactId]/route";
import { setFileStorageForTests } from "@/server/storage";
import { resetServerEnvCache } from "@/env/server";
import os from "node:os";
import { TEST_SPAWN_INCARNATION_ID, testSignalContext } from "../helpers/runtime-signal";
/**
 * Integration test for the generalized file-artifact flow, driven
 * through the runtime-signal handler + the `/api/artifact-file/[artifactId]`
 * route — no real runtime, browser, or agent needed.
 *
 * Replaces the brittle real-runtime e2e (`e2e/agent-playwright.spec.ts`): the
 * runtime-process behavior (playwright daemon teardown, dir removal, no orphans)
 * is covered by the Rust unit tests; here we deterministically assert the
 * control-plane half end-to-end:
 *   - `AgentArtifact{mimeType}` → artifact row typed `screenshot` (images) or
 *     `file` (anything else: PDF, arbitrary JSON), file written to disk.
 *   - `GET /api/artifact-file/<id>` serves the stored bytes with the stored
 *     Content-Type and the right Content-Disposition (inline for images,
 *     attachment otherwise), behind real session + membership auth.
 *   - non-file artifact types are rejected with 400.
 *   - `text/html` → artifact row typed `html-snippet`, served
 *     inline as `text/html` behind a hardened CSP (`sandbox allow-scripts`,
 *     `default-src 'none'`) + `X-Content-Type-Options: nosniff`.
 *   - a `.diff`/`.patch` filename → artifact row typed `diff`, served inline as
 *     `text/plain` with `nosniff` so a browser tab reads it instead of
 *     downloading it.
 */
import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import * as path from "node:path";
import * as fsp from "node:fs/promises";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import { getAuth } from "@/server/auth/auth";
import {
  accounts,
  agents,
  artifacts,
  projectLinks,
  projects,
  taskAttachments,
  tasks,
} from "@/server/db/schema";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import { handleRuntimeSignal } from "@/server/runtime/signals";
import type { RuntimeSignalContext } from "@/server/runtime/connection";
import { GET } from "@/app/api/artifact-file/[artifactId]/route";
import { runtimeArtifactFileUrl, signArtifactReadToken } from "@/server/engine/artifact-file";
import { formatArtifactRef } from "@/lib/unc-ref";
import { publishBlob, reserveBlob } from "@/server/storage/blobs";
import { signSessionExportToken } from "@/server/engine/session-export";
import { signUploadToken } from "@/server/engine/uploads";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask, signUpAndCreateOrganization } from "../helpers/fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";

beforeEach(() => {
  setFileStorageForTests("local", null);
  process.env.VITEST = "true";
  vi.clearAllMocks();
});

afterEach(() => {
  vi.unstubAllEnvs();
  setFileStorageForTests("local", null);
  setFileStorageForTests("s3", null);
  resetServerEnvCache();
});

function mockWs(): import("ws").WebSocket {
  return {
    close: vi.fn(),
    send: vi.fn(),
    // eslint-disable-next-line @typescript-eslint/no-restricted-types
  } as unknown as import("ws").WebSocket;
}

interface Capture {
  mimeType: string;
  filename: string;
  title: string;
  bytes: Buffer;
  type: string;
  contentType: string;
  inline: boolean;
}

const CAPTURES: Capture[] = [
  {
    mimeType: "image/png",
    filename: "shot.png",
    title: "Screenshot",
    bytes: Buffer.from("\x89PNG\r\n fake png"),
    type: "screenshot",
    contentType: "image/png",
    inline: true,
  },
  {
    mimeType: "application/pdf",
    filename: "report.pdf",
    title: "PDF report",
    bytes: Buffer.from("%PDF-1.4 fake pdf"),
    type: "pdf",
    contentType: "application/pdf",
    inline: true,
  },
  {
    mimeType: "application/json",
    filename: "info.json",
    title: "Generated JSON",
    bytes: Buffer.from('{"ok":true}'),
    type: "text",
    contentType: "text/plain; charset=utf-8",
    inline: true,
  },
  {
    mimeType: "application/octet-stream",
    filename: "server.log",
    title: "Server log",
    bytes: Buffer.from("<script>alert(1)</script>\n"),
    type: "text",
    contentType: "text/plain; charset=utf-8",
    inline: true,
  },
  {
    mimeType: "application/octet-stream",
    filename: "run.webm",
    title: "Recording",
    bytes: Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x00]),
    type: "video",
    contentType: "video/webm",
    inline: true,
  },
  {
    mimeType: "application/zip",
    filename: "bundle.zip",
    title: "Bundle",
    bytes: Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00]),
    type: "file",
    contentType: "application/zip",
    inline: false,
  },
];

/** Authed user + org, a runtime, and a task whose project lives under that org. */
async function setupAuthedTask(db: TestDb, repository?: TestRepository) {
  const auth = await getAuth();
  const unique = ulid().slice(0, 10).toLowerCase();
  const { headers, organizationId, userId } = await signUpAndCreateOrganization({
    auth,
    email: `af-${unique}@example.com`,
    password: "password12345",
    handle: `af${unique}`,
    organizationHandle: `af-org-${unique}`,
  });
  const { runtimeId } = await createTestRuntime(db, {
    accountId: organizationId,
  });
  const s = await scaffoldTask(db, {
    accountId: organizationId,
    userId,
    taskNumber: 1,
    taskSlug: `artifact-file-${unique}`,
    withRuntime: { coordinatorRuntimeId: runtimeId },
    coordinatorState: "idle",
    repository,
  });
  await db
    .update(agents)
    .set({ turnIncarnationId: TEST_SPAWN_INCARNATION_ID })
    .where(eq(agents.id, s.coordinator.id));
  return {
    headers,
    accountId: organizationId,
    userId,
    runtimeId,
    agentId: s.coordinator.id,
    taskId: s.taskId,
    projectId: s.projectId,
  };
}

function getRoute(artifactId: string, headers: Headers, token?: string): Promise<Response> {
  const suffix = token ? `?token=${encodeURIComponent(token)}` : "";
  const req = new Request(`http://localhost/api/artifact-file/${artifactId}${suffix}`, { headers });
  return GET(req, { params: Promise.resolve({ artifactId }) });
}

describe("file artifact flow: AgentArtifact signal → artifact-file route", () => {
  it("renders Markdown as inert text with owner-scoped viewer metadata", async () => {
    const { db, pglite } = await createTestDatabase();
    const uploadsDir = await fsp.mkdtemp(path.join(os.tmpdir(), "unc-uploads-artifact-"));
    process.env.UPLOADS_DIR = uploadsDir;
    resetServerEnvCache();
    try {
      const { headers, runtimeId, agentId, taskId, projectId, accountId } = await setupAuthedTask(
        db,
        { repoUrl: "https://github.com/o/r", forgeRepoId: "7" },
      );
      const docs = await attachFixtureRepository(
        db,
        { accountId, projectId },
        {
          name: "docs",
          repoUrl: "https://github.com/acme/docs",
          forgeRepoId: "127",
        },
      );
      await db
        .update(tasks)
        .set({ remoteId: docs.id, baseBranch: "release" })
        .where(eq(tasks.id, taskId));
      const bytes = Buffer.from("# Docs\n<script>alert(1)</script>\n");
      await handleRuntimeSignal(
        {
          type: "AgentArtifact",
          presentId: crypto.randomUUID(),
          executionGeneration: 0,
          spawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
          agentId: String(agentId),
          mimeType: "application/octet-stream",
          filename: "guide.MD",
          title: "Guide",
          contents: bytes.toString("base64"),
        },
        testSignalContext({ runtimeId, ws: mockWs() }),
      );
      const [row] = await db.select().from(artifacts).where(eq(artifacts.taskId, taskId));
      if (!row) throw new Error("expected Markdown artifact");
      expect(row.type).toBe("markdown");
      const ownerCtx = await createTRPCContext(headers);
      ownerCtx.db = db;
      const owner = appRouter.createCaller(ownerCtx);
      const [ownerProject] = await db
        .select({ slug: projects.slug })
        .from(projects)
        .where(eq(projects.id, projectId));
      if (!ownerProject) throw new Error("expected numbered artifact");
      const expectedMetadata = {
        previewTtlSeconds: 3600,
        type: "markdown",
        filename: "guide.MD",
        projectId,
        projectSlug: ownerProject.slug,
        seq: row.seq,
        taskId,
        repoUrl: "https://github.com/acme/docs",
        defaultBranch: "release",
      };
      expect(await owner.project.artifactViewer({ artifactId: row.id })).toEqual(expectedMetadata);
      const target = await owner.project.resolveUncRef({
        projectId,
        ref: `unc://${ownerProject.slug}/artifact/${String(row.seq)}`,
      });
      expect(target).toMatchObject({ kind: "artifact", artifact: { type: "markdown" } });
      const res = await getRoute(row.id, headers);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
      expect(res.headers.get("content-disposition")).toMatch(/^inline/);
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(Buffer.from(await res.arrayBuffer()).equals(bytes)).toBe(true);
      expect((await getRoute(row.id, new Headers())).status).toBe(401);
      const outsider = await signUpAndCreateOrganization({
        auth: await getAuth(),
        email: `md-outsider-${ulid().toLowerCase()}@example.com`,
        password: "password12345",
        handle: `mdout${ulid().slice(0, 10).toLowerCase()}`,
        organizationHandle: `mdoutorg${ulid().slice(0, 10).toLowerCase()}`,
      });
      const outsiderCtx = await createTRPCContext(outsider.headers);
      outsiderCtx.db = db;
      expect(
        await appRouter.createCaller(outsiderCtx).project.artifactViewer({ artifactId: row.id }),
      ).toBeNull();
      expect((await getRoute(row.id, outsider.headers)).status).toBe(404);
      const { a } = await pinConvertedTask(db, { accountId, projectId, taskId });
      expect(await owner.project.artifactViewer({ artifactId: row.id })).toMatchObject({
        repoUrl: a.repoUrl,
        defaultBranch: "main",
      });
      await db.insert(members).values({
        id: ulid(),
        organizationId: accountId,
        userId: outsider.userId,
        role: "member",
        createdAt: new Date(),
      });
      await db.update(tasks).set({ kind: "manager" }).where(eq(tasks.id, taskId));
      expect(
        await appRouter.createCaller(outsiderCtx).project.artifactViewer({ artifactId: row.id }),
      ).toMatchObject({ repoUrl: null, defaultBranch: null });
    } finally {
      await fsp.rm(uploadsDir, { recursive: true, force: true });
      delete process.env.UPLOADS_DIR;
      resetServerEnvCache();
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["project", "account"] as const)(
    "hides artifactViewer metadata under the %s deletion clock",
    async (clock) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { headers, agentId, taskId, projectId } = await setupAuthedTask(db);
        const artifactId = ulid();
        await db.insert(artifacts).values({
          seq: 6,
          id: artifactId,
          taskId,
          agentId,
          type: "markdown",
          title: "Guide",
          refData: { filename: "guide.md" },
        });
        const ctx = await createTRPCContext(headers);
        ctx.db = db;
        const caller = appRouter.createCaller(ctx);
        expect(await caller.project.artifactViewer({ artifactId })).toMatchObject({
          projectId,
          taskId,
          type: "markdown",
          filename: "guide.md",
        });

        if (clock === "project") {
          await db
            .update(projects)
            .set({ canvasDeletionStartedAt: new Date() })
            .where(eq(projects.id, projectId));
        } else {
          const [project] = await db
            .select({ accountId: projects.accountId })
            .from(projects)
            .where(eq(projects.id, projectId));
          if (!project) throw new Error("expected project");
          await db
            .update(accounts)
            .set({ deletionStartedAt: new Date() })
            .where(eq(accounts.id, project.accountId));
        }
        expect(await caller.project.artifactViewer({ artifactId })).toBeNull();
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("stores each capture and serves it with the right type + disposition", async () => {
    const { db, pglite } = await createTestDatabase();
    const uploadsDir = await fsp.mkdtemp(path.join(os.tmpdir(), "unc-uploads-artifact-"));
    process.env.UPLOADS_DIR = uploadsDir;
    resetServerEnvCache();
    try {
      const { headers, runtimeId, agentId, taskId } = await setupAuthedTask(db);
      for (const cap of CAPTURES) {
        await handleRuntimeSignal(
          {
            type: "AgentArtifact",
            presentId: crypto.randomUUID(),
            executionGeneration: 0,
            spawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
            agentId: String(agentId),
            mimeType: cap.mimeType,
            filename: cap.filename,
            title: cap.title,
            contents: cap.bytes.toString("base64"),
          },
          testSignalContext({ runtimeId, ws: mockWs(), signalId: crypto.randomUUID() }),
        );
      }

      const rows = await db.select().from(artifacts).where(eq(artifacts.taskId, taskId));
      expect(rows).toHaveLength(CAPTURES.length);

      for (const cap of CAPTURES) {
        const refMatch = (r: (typeof rows)[number]): boolean =>
          (r.refData as { filename?: string }).filename === cap.filename;
        const row = rows.find(refMatch);
        if (!row) throw new Error(`no artifact row for ${cap.filename}`);

        expect(row.type, cap.filename).toBe(cap.type);
        expect((row.refData as { mimeType?: string }).mimeType).toBe(cap.mimeType);

        const res = await getRoute(row.id, headers);
        expect(res.status, `serving ${cap.filename}`).toBe(200);
        expect(res.headers.get("content-type"), cap.filename).toBe(cap.contentType);
        expect(res.headers.get("x-content-type-options")).toBe("nosniff");
        expect(res.headers.get("accept-ranges")).toBe("bytes");
        expect(res.headers.get("content-disposition") ?? "").toMatch(
          cap.inline ? /^inline/ : /^attachment/,
        );
        const served = Buffer.from(await res.arrayBuffer());
        expect(served.equals(cap.bytes)).toBe(true);
      }
    } finally {
      await fsp.rm(uploadsDir, { recursive: true, force: true });
      delete process.env.UPLOADS_DIR;
      resetServerEnvCache();
      await destroyTestDatabase(pglite);
    }
  });

  it("sandboxes images, serves text rows and byte ranges", async () => {
    const { db, pglite } = await createTestDatabase();
    const uploadsDir = await fsp.mkdtemp(path.join(os.tmpdir(), "unc-uploads-artifact-"));
    process.env.UPLOADS_DIR = uploadsDir;
    resetServerEnvCache();
    try {
      const { headers, agentId, taskId } = await setupAuthedTask(db);
      const store = async (
        filename: string,
        type: "screenshot" | "text" | "video",
        mimeType: string,
        bytes: string,
      ) => {
        const id = ulid();
        await db.insert(artifacts).values({
          seq: 7,
          id,
          taskId,
          agentId,
          type,
          title: filename,
          blobId: await storeTestBlob(db, bytes, "artifact"),
          refData: { filename, mimeType },
        });
        return id;
      };

      const svg = await store(
        "diagram.svg",
        "screenshot",
        "image/svg+xml",
        '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
      );
      const svgRes = await getRoute(svg, headers);
      expect(svgRes.headers.get("content-type")).toBe("image/svg+xml");
      expect(svgRes.headers.get("content-security-policy") ?? "").toMatch(/sandbox/);
      expect(svgRes.headers.get("content-security-policy") ?? "").not.toMatch(/script-src/);

      const csv = await store("export.csv", "text", "text/csv", "a,b\n1,2\n");
      const csvRes = await getRoute(csv, headers);
      expect(csvRes.headers.get("content-type")).toBe("text/plain; charset=utf-8");
      expect(csvRes.headers.get("content-disposition") ?? "").toMatch(/^inline/);

      const ranged = await store("run.mp4", "video", "application/octet-stream", "0123456789");
      const rangeReq = (range: string) => {
        const h = new Headers(headers);
        h.set("range", range);
        return getRoute(ranged, h);
      };
      const mid = await rangeReq("bytes=2-5");
      expect(mid.status).toBe(206);
      expect(mid.headers.get("content-type")).toBe("video/mp4");
      expect(mid.headers.get("content-range")).toBe("bytes 2-5/10");
      expect(mid.headers.get("content-length")).toBe("4");
      expect(await mid.text()).toBe("2345");
      const open = await rangeReq("bytes=7-");
      expect(open.status).toBe(206);
      expect(await open.text()).toBe("789");
      const suffix = await rangeReq("bytes=-3");
      expect(suffix.headers.get("content-range")).toBe("bytes 7-9/10");
      expect(await suffix.text()).toBe("789");
      const clamped = await rangeReq("bytes=8-100");
      expect(await clamped.text()).toBe("89");
      const past = await rangeReq("bytes=10-");
      expect(past.status).toBe(416);
      expect(past.headers.get("content-range")).toBe("bytes */10");
      const multi = await rangeReq("bytes=0-1,4-5");
      expect(multi.status).toBe(200);
      expect(await multi.text()).toBe("0123456789");
      const reversed = await rangeReq("bytes=5-2");
      expect(reversed.status).toBe(200);
    } finally {
      await fsp.rm(uploadsDir, { recursive: true, force: true });
      delete process.env.UPLOADS_DIR;
      resetServerEnvCache();
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects a non-file artifact type with 400", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { headers, agentId, taskId } = await setupAuthedTask(db);
      const artifactId = ulid();
      await db.insert(artifacts).values({
        seq: 8,
        id: artifactId,
        taskId,
        agentId,
        type: "memory-created",
        title: "not a file",
        refData: { memoryId: "m1" },
      });

      const res = await getRoute(artifactId, headers);
      expect(res.status).toBe(400);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("serves a diff artifact inline as text/plain, pinned with nosniff", async () => {
    const { db, pglite } = await createTestDatabase();
    const uploadsDir = await fsp.mkdtemp(path.join(os.tmpdir(), "unc-uploads-artifact-"));
    process.env.UPLOADS_DIR = uploadsDir;
    resetServerEnvCache();
    try {
      const { headers, runtimeId, agentId, taskId } = await setupAuthedTask(db);
      const ctx: RuntimeSignalContext = testSignalContext({ runtimeId, ws: mockWs() });

      const patchBytes = Buffer.from(
        "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-const a = 1;\n+const a = 2;\n",
      );
      await handleRuntimeSignal(
        {
          type: "AgentArtifact",
          presentId: crypto.randomUUID(),
          executionGeneration: 0,
          spawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
          agentId: String(agentId),
          // The runtime's own mime for a patch. The row is typed from the
          // filename either way.
          mimeType: "text/x-diff",
          filename: "changes.diff",
          title: "Changes",
          contents: patchBytes.toString("base64"),
        },
        ctx,
      );

      const rows = await db.select().from(artifacts).where(eq(artifacts.taskId, taskId));
      const row = rows[0];
      if (!row) throw new Error("expected diff artifact row");
      expect(row.type).toBe("diff");

      const res = await getRoute(row.id, headers);
      expect(res.status).toBe(200);
      // text/plain, never text/html: the bytes are whatever an agent wrote and
      // this route is same-origin.
      expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
      expect(res.headers.get("content-disposition") ?? "").toMatch(/^inline/);
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      const served = Buffer.from(await res.arrayBuffer());
      expect(served.equals(patchBytes)).toBe(true);
    } finally {
      await fsp.rm(uploadsDir, { recursive: true, force: true });
      delete process.env.UPLOADS_DIR;
      resetServerEnvCache();
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects an unauthenticated request for a diff artifact with 401", async () => {
    const { db, pglite } = await createTestDatabase();
    const uploadsDir = await fsp.mkdtemp(path.join(os.tmpdir(), "unc-uploads-artifact-"));
    process.env.UPLOADS_DIR = uploadsDir;
    resetServerEnvCache();
    try {
      const { agentId, taskId } = await setupAuthedTask(db);
      const artifactId = ulid();
      await db.insert(artifacts).values({
        seq: 9,
        id: artifactId,
        taskId,
        agentId,
        type: "diff",
        title: "Changes",
        blobId: await storeTestBlob(db, "diff --git a/a.ts b/a.ts\n", "artifact"),
        refData: { filename: "changes.diff", mimeType: "text/x-diff" },
      });

      const res = await getRoute(artifactId, new Headers());
      expect(res.status).toBe(401);
    } finally {
      await fsp.rm(uploadsDir, { recursive: true, force: true });
      delete process.env.UPLOADS_DIR;
      resetServerEnvCache();
      await destroyTestDatabase(pglite);
    }
  });

  it("serves html-snippet artifacts inline as text/html with a hardened CSP (task #415)", async () => {
    const { db, pglite } = await createTestDatabase();
    const uploadsDir = await fsp.mkdtemp(path.join(os.tmpdir(), "unc-uploads-artifact-"));
    process.env.UPLOADS_DIR = uploadsDir;
    resetServerEnvCache();
    try {
      const { headers, runtimeId, agentId, taskId } = await setupAuthedTask(db);
      const ctx: RuntimeSignalContext = testSignalContext({ runtimeId, ws: mockWs() });

      const htmlBytes = Buffer.from("<html><body><script>alert(1)</script></body></html>");
      await handleRuntimeSignal(
        {
          type: "AgentArtifact",
          presentId: crypto.randomUUID(),
          executionGeneration: 0,
          spawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
          agentId: String(agentId),
          mimeType: "text/html",
          filename: "snippet.html",
          title: "HTML snippet",
          contents: htmlBytes.toString("base64"),
        },
        ctx,
      );

      const rows = await db.select().from(artifacts).where(eq(artifacts.taskId, taskId));
      expect(rows).toHaveLength(1);
      const row = rows[0];
      if (!row) throw new Error("expected html-snippet artifact row");
      expect(row.type).toBe("html-snippet");

      const res = await getRoute(row.id, headers);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toMatch(/^text\/html/);
      expect(res.headers.get("content-disposition") ?? "").toMatch(/^inline/);
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      const csp = res.headers.get("content-security-policy") ?? "";
      expect(csp).toMatch(/sandbox allow-scripts/);
      expect(csp).toMatch(/default-src 'none'/);
      const served = Buffer.from(await res.arrayBuffer());
      expect(served.equals(htmlBytes)).toBe(true);
    } finally {
      await fsp.rm(uploadsDir, { recursive: true, force: true });
      delete process.env.UPLOADS_DIR;
      resetServerEnvCache();
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects an unauthenticated request for an html-snippet artifact with 401 (task #415)", async () => {
    const { db, pglite } = await createTestDatabase();
    const uploadsDir = await fsp.mkdtemp(path.join(os.tmpdir(), "unc-uploads-artifact-"));
    process.env.UPLOADS_DIR = uploadsDir;
    resetServerEnvCache();
    try {
      const { runtimeId, agentId, taskId } = await setupAuthedTask(db);
      const ctx: RuntimeSignalContext = testSignalContext({ runtimeId, ws: mockWs() });
      await handleRuntimeSignal(
        {
          type: "AgentArtifact",
          presentId: crypto.randomUUID(),
          executionGeneration: 0,
          spawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
          agentId: String(agentId),
          mimeType: "text/html",
          filename: "snippet.html",
          title: "HTML snippet",
          contents: Buffer.from("<html></html>").toString("base64"),
        },
        ctx,
      );
      const row = (await db.select().from(artifacts).where(eq(artifacts.taskId, taskId)))[0];
      if (!row) throw new Error("expected artifact row");

      const res = await getRoute(row.id, new Headers());
      expect(res.status).toBe(401);
    } finally {
      await fsp.rm(uploadsDir, { recursive: true, force: true });
      delete process.env.UPLOADS_DIR;
      resetServerEnvCache();
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects an unauthenticated request with 401", async () => {
    const { db, pglite } = await createTestDatabase();
    const uploadsDir = await fsp.mkdtemp(path.join(os.tmpdir(), "unc-uploads-artifact-"));
    process.env.UPLOADS_DIR = uploadsDir;
    resetServerEnvCache();
    try {
      const { runtimeId, agentId, taskId } = await setupAuthedTask(db);
      const ctx: RuntimeSignalContext = testSignalContext({ runtimeId, ws: mockWs() });
      await handleRuntimeSignal(
        {
          type: "AgentArtifact",
          presentId: crypto.randomUUID(),
          executionGeneration: 0,
          spawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
          agentId: String(agentId),
          mimeType: "image/png",
          filename: "shot.png",
          title: "Screenshot",
          contents: Buffer.from("png").toString("base64"),
        },
        ctx,
      );
      const row = (await db.select().from(artifacts).where(eq(artifacts.taskId, taskId)))[0];
      if (!row) throw new Error("expected artifact row");

      // No auth headers → 401.
      const res = await getRoute(row.id, new Headers());
      expect(res.status).toBe(401);
    } finally {
      await fsp.rm(uploadsDir, { recursive: true, force: true });
      delete process.env.UPLOADS_DIR;
      resetServerEnvCache();
      await destroyTestDatabase(pglite);
    }
  });

  it("requires the artifact-read audience but lets an authenticated member ignore a bad token", async () => {
    const { db, pglite } = await createTestDatabase();
    const uploadsDir = await fsp.mkdtemp(path.join(os.tmpdir(), "unc-uploads-artifact-"));
    process.env.UPLOADS_DIR = uploadsDir;
    resetServerEnvCache();
    try {
      const { headers, runtimeId, agentId, taskId } = await setupAuthedTask(db);
      await handleRuntimeSignal(
        {
          type: "AgentArtifact",
          presentId: crypto.randomUUID(),
          executionGeneration: 0,
          spawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
          agentId: String(agentId),
          mimeType: "text/plain",
          filename: "note.txt",
          title: "Note",
          contents: Buffer.from("artifact bytes").toString("base64"),
        },
        testSignalContext({ runtimeId, ws: mockWs() }),
      );
      const row = (await db.select().from(artifacts).where(eq(artifacts.taskId, taskId)))[0];
      if (!row) throw new Error("expected artifact row");

      const exact = await signArtifactReadToken(row.id);
      expect((await getRoute(row.id, new Headers(), exact)).status).toBe(200);

      // Both tokens have valid signatures under the shared secret. One omits
      // aud and one carries the wrong aud, so neither may authorize a runtime.
      const missingAudience = await signUploadToken(row.id);
      const wrongAudience = await signSessionExportToken(row.id);
      expect((await getRoute(row.id, new Headers(), missingAudience)).status).toBe(401);
      expect((await getRoute(row.id, new Headers(), wrongAudience)).status).toBe(401);

      // A malformed capability is ignored for a real browser session. Normal
      // membership authorization still admits this account member.
      expect((await getRoute(row.id, headers, wrongAudience)).status).toBe(200);
    } finally {
      await fsp.rm(uploadsDir, { recursive: true, force: true });
      delete process.env.UPLOADS_DIR;
      resetServerEnvCache();
      await destroyTestDatabase(pglite);
    }
  });

  it("stops serving a member once the project's deletion has started", async () => {
    const { db, pglite } = await createTestDatabase();
    const uploadsDir = await fsp.mkdtemp(path.join(os.tmpdir(), "unc-uploads-artifact-"));
    process.env.UPLOADS_DIR = uploadsDir;
    resetServerEnvCache();
    try {
      const { headers, runtimeId, agentId, taskId, projectId } = await setupAuthedTask(db);
      await handleRuntimeSignal(
        {
          type: "AgentArtifact",
          presentId: crypto.randomUUID(),
          executionGeneration: 0,
          spawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
          agentId: String(agentId),
          mimeType: "image/png",
          filename: "shot.png",
          title: "Shot",
          contents: Buffer.from("png bytes").toString("base64"),
        },
        testSignalContext({ runtimeId, ws: mockWs() }),
      );
      const row = (await db.select().from(artifacts).where(eq(artifacts.taskId, taskId)))[0];
      if (!row) throw new Error("expected artifact row");
      const image = (h: Headers) =>
        GETImage(new Request(`http://localhost/api/artifact-image/${row.id}`, { headers: h }), {
          params: Promise.resolve({ artifactId: row.id }),
        });
      expect((await getRoute(row.id, headers)).status).toBe(200);
      expect((await image(headers)).status).toBe(200);

      await db
        .update(projects)
        .set({ canvasDeletionStartedAt: new Date() })
        .where(eq(projects.id, projectId));
      expect((await getRoute(row.id, headers)).status).toBe(404);
      expect((await image(headers)).status).toBe(404);
    } finally {
      await fsp.rm(uploadsDir, { recursive: true, force: true });
      delete process.env.UPLOADS_DIR;
      resetServerEnvCache();
      await destroyTestDatabase(pglite);
    }
  });
});

describe("shared artifact storage", () => {
  it("streams only while the exact attachment, source and caller execution are live", async () => {
    const { db, pglite } = await createTestDatabase();
    const storage = new MemoryFileStorage("s3");
    setFileStorageForTests("s3", storage);
    try {
      const holder = await setupAuthedTask(db);
      const source = await scaffoldTask(db, {
        accountId: holder.accountId,
        userId: holder.userId,
        withWorker: false,
      });
      const blob = await reserveBlob(db, {
        backend: "s3",
        kind: "artifact",
        key: "artifacts/scoped",
      });
      const stored = await storage.put(blob.objectKey, Buffer.from("scoped bytes"), {
        contentLength: 12,
      });
      await db.transaction((tx) => publishBlob(tx, blob.id, stored));
      const artifactId = "scoped-artifact";
      const artifact = {
        projectId: source.projectId,
        taskId: source.taskId,
        agentId: source.coordinator.id,
        type: "file" as const,
        title: "Scoped artifact",
        blobId: blob.id,
        refData: { filename: "scoped.dat", mimeType: "application/octet-stream" },
      };
      await db.insert(artifacts).values([
        { ...artifact, id: artifactId, seq: 4 },
        { ...artifact, id: "substitute", seq: 5 },
      ]);
      const grant = {
        accountId: holder.accountId,
        taskProjectId: holder.projectId,
        taskId: holder.taskId,
        sourceProjectId: source.projectId,
        retentionSourceTaskId: source.taskId,
        artifactId,
        kind: "artifact" as const,
        independent: true,
      };
      await db.insert(taskAttachments).values({ ...grant, id: "grant-at-mint" });
      const scope = {
        accountId: holder.accountId,
        hostProjectId: holder.projectId,
        taskId: holder.taskId,
        agentId: holder.agentId,
        runtimeId: holder.runtimeId,
        executionGeneration: 0,
        spawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
        sourceProjectId: source.projectId,
        sourceTaskId: source.taskId,
        sourceRef: formatArtifactRef(source.projectSlug, 4),
        attachmentId: "grant-at-mint",
      };
      const tokenFor = async (overrides: Partial<typeof scope> = {}) => {
        const url = new URL(await runtimeArtifactFileUrl(artifactId, { ...scope, ...overrides }));
        const token = url.searchParams.get("token");
        if (!token) throw new Error("Missing token");
        return token;
      };
      const token = await tokenFor();
      const request = new Request(
        `http://localhost/api/artifact-image/${artifactId}?download=1&token=${encodeURIComponent(token)}`,
        {
          headers: { Range: "bytes=0-5" },
        },
      );
      const res = await GETImage(request, { params: Promise.resolve({ artifactId }) });
      expect(res.status).toBe(206);
      expect(await res.text()).toBe("scoped");
      expect(res.headers.get("location")).toBeNull();
      expect(storage.signed).toHaveLength(0);

      expect((await getRoute("substitute", holder.headers, token)).status).toBe(404);
      expect(
        (
          await getRoute(
            artifactId,
            holder.headers,
            await tokenFor({
              sourceRef: formatArtifactRef(source.projectSlug, 5),
            }),
          )
        ).status,
      ).toBe(404);
      expect(
        (
          await getRoute(
            artifactId,
            holder.headers,
            await tokenFor({
              agentId: source.coordinator.id,
            }),
          )
        ).status,
      ).toBe(404);
      await db
        .update(agents)
        .set({ turnIncarnationId: crypto.randomUUID() })
        .where(eq(agents.id, holder.agentId));
      expect((await getRoute(artifactId, holder.headers, token)).status).toBe(404);
      await db
        .update(agents)
        .set({ turnIncarnationId: TEST_SPAWN_INCARNATION_ID, executionGeneration: 1 })
        .where(eq(agents.id, holder.agentId));
      expect((await getRoute(artifactId, holder.headers, token)).status).toBe(404);
      await db.update(agents).set({ executionGeneration: 0 }).where(eq(agents.id, holder.agentId));
      await db
        .update(projects)
        .set({ canvasDeletionStartedAt: new Date() })
        .where(eq(projects.id, source.projectId));
      expect((await getRoute(artifactId, holder.headers, token)).status).toBe(404);
      await db
        .update(projects)
        .set({ canvasDeletionStartedAt: null })
        .where(eq(projects.id, source.projectId));

      await db.delete(taskAttachments).where(eq(taskAttachments.id, "grant-at-mint"));
      await db.insert(taskAttachments).values({ ...grant, id: "replacement-grant" });
      await db.insert(projectLinks).values({
        id: "ordinary-link",
        accountId: holder.accountId,
        sourceProjectId: holder.projectId,
        targetProjectId: source.projectId,
      });
      expect((await getRoute(artifactId, holder.headers, token)).status).toBe(404);
      expect(storage.reads).toHaveLength(1);
      expect(storage.signed).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("publishes S3 artifacts, redirects browsers, and proxies exact capabilities and sandboxed previews", async () => {
    const { db, pglite } = await createTestDatabase();
    const storage = new MemoryFileStorage("s3");
    for (const [key, value] of Object.entries({
      FILE_STORAGE_BACKEND: "s3",
      S3_ENDPOINT: "http://internal.test:3900",
      S3_PUBLIC_ENDPOINT: "https://public.test",
      S3_BUCKET: "private",
      S3_REGION: "garage",
      AWS_ACCESS_KEY_ID: "synthetic-key",
      AWS_SECRET_ACCESS_KEY: "synthetic-secret",
    }))
      vi.stubEnv(key, value);
    resetServerEnvCache();
    setFileStorageForTests("s3", storage);
    try {
      const { headers, runtimeId, agentId, taskId } = await setupAuthedTask(db);
      for (const [filename, mimeType, bytes] of [
        ["clip.mp4", "video/mp4", "movie"],
        ["preview.html", "text/html", "<h1>test</h1>"],
        ["diagram.svg", "image/svg+xml", "<svg/>"],
      ]) {
        if (!filename || !mimeType || !bytes) throw new Error("missing capture");
        await handleRuntimeSignal(
          {
            type: "AgentArtifact",
            presentId: crypto.randomUUID(),
            executionGeneration: 0,
            spawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
            agentId: String(agentId),
            filename,
            mimeType,
            title: filename,
            contents: Buffer.from(bytes).toString("base64"),
          },
          testSignalContext({ runtimeId, ws: mockWs(), signalId: crypto.randomUUID() }),
        );
      }
      const rows = await db.select().from(artifacts).where(eq(artifacts.taskId, taskId));
      const movie = rows.find((row) => row.type === "video");
      const html = rows.find((row) => row.type === "html-snippet");
      const svg = rows.find((row) => row.type === "screenshot");
      if (!movie || !html || !svg) throw new Error("missing artifacts");
      const blobs = await db.select().from(fileBlobs);
      expect(blobs).toHaveLength(3);
      expect(
        blobs.every((blob) => blob.state === "live" && blob.sha256 && blob.sizeBytes !== null),
      ).toBe(true);
      expect(rows.every((row) => row.blobId)).toBe(true);
      expect([...storage.objects.values()].map((object) => object.headers?.contentType)).toEqual([
        "video/mp4",
        "application/octet-stream",
        "application/octet-stream",
      ]);
      const browser = await getRoute(movie.id, headers);
      expect(browser.status).toBe(302);
      expect(browser.headers.get("Cache-Control")).toBe("private, no-store");
      expect(browser.headers.get("Referrer-Policy")).toBe("no-referrer");
      expect(storage.reads).toHaveLength(0);
      const token = await signArtifactReadToken(movie.id);
      const runtime = await GET(
        new Request(
          `https://app.test/api/artifact-file/${movie.id}?token=${encodeURIComponent(token)}`,
          { headers: { range: "bytes=1-3" } },
        ),
        { params: Promise.resolve({ artifactId: movie.id }) },
      );
      expect(runtime.status).toBe(206);
      expect(await runtime.text()).toBe("ovi");
      for (const row of [html, svg]) {
        const preview = await getRoute(row.id, headers);
        expect(preview.status).toBe(200);
        expect(preview.headers.get("Content-Security-Policy")).toContain("sandbox");
        await preview.arrayBuffer();
      }
      const download = await GET(
        new Request(`https://app.test/api/artifact-file/${svg.id}?download=1`, { headers }),
        { params: Promise.resolve({ artifactId: svg.id }) },
      );
      expect(download.status).toBe(302);
      expect(storage.signed.at(-1)?.options).toMatchObject({
        contentType: "application/octet-stream",
        ttlSeconds: 300,
      });
      expect(storage.signed.at(-1)?.options.contentDisposition).toMatch(/^attachment;/);
      const alias = await GETImage(
        new Request(`https://app.test/api/artifact-image/${movie.id}`, { headers }),
        { params: Promise.resolve({ artifactId: movie.id }) },
      );
      expect(alias.status).toBe(302);
      const signedCount = storage.signed.length,
        readsCount = storage.reads.length;
      const denied = await GETImage(
        new Request(`https://app.test/api/artifact-image/${movie.id}`),
        { params: Promise.resolve({ artifactId: movie.id }) },
      );
      expect(denied.status).toBe(401);
      const outsiderId = ulid().slice(0, 10).toLowerCase();
      const outsider = await signUpAndCreateOrganization({
        auth: await getAuth(),
        email: `s3-${outsiderId}@example.com`,
        password: "password12345",
        handle: `s3${outsiderId}`,
        organizationHandle: `s3-org-${outsiderId}`,
      });
      const foreign = await GETImage(
        new Request(`https://app.test/api/artifact-image/${movie.id}`, {
          headers: outsider.headers,
        }),
        { params: Promise.resolve({ artifactId: movie.id }) },
      );
      expect(foreign.status).toBe(404);
      expect(foreign.headers.get("Cache-Control")).toBe("private, no-store");
      expect(storage.signed).toHaveLength(signedCount);
      expect(storage.reads).toHaveLength(readsCount);
      vi.stubEnv("FILE_STORAGE_PROXY_PREVIEWS", "true");
      resetServerEnvCache();
      const proxy = await getRoute(movie.id, headers);
      expect(proxy.status).toBe(200);
      expect(await proxy.text()).toBe("movie");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
  it("publishes the e2e artifact fixture with its blob in the same transaction", async () => {
    const { db, pglite } = await createTestDatabase();
    const storage = new MemoryFileStorage();
    setFileStorageForTests("local", storage);
    const oldE2eDb = process.env.E2E_DB;
    try {
      const { headers, taskId, projectId } = await setupAuthedTask(db);
      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);
      vi.stubEnv("E2E_DB", "pglite");
      const result = await caller.e2e.injectSeqArtifact({
        projectId,
        taskId,
        title: "Fixture",
        markdown: "# Fixture",
      });
      vi.stubEnv("E2E_DB", oldE2eDb);
      const [row] = await db.select().from(artifacts).where(eq(artifacts.id, result.artifactId));
      expect(row?.blobId).not.toBeNull();
      const [blob] = await db.select().from(fileBlobs);
      expect(blob?.state).toBe("live");
      expect(await (await getRoute(result.artifactId, headers)).text()).toBe("# Fixture");
    } finally {
      vi.stubEnv("E2E_DB", oldE2eDb);
      await destroyTestDatabase(pglite);
    }
  });

  it("abandons written bytes when the artifact publishing transaction rolls back", async () => {
    const { db, pglite } = await createTestDatabase();
    const storage = new MemoryFileStorage();
    setFileStorageForTests("local", storage);
    const insert = vi
      .spyOn(artifactEngine, "insertArtifact")
      .mockRejectedValueOnce(new Error("publication failed"));
    try {
      const { runtimeId, agentId, taskId } = await setupAuthedTask(db);
      await expect(
        handleRuntimeSignal(
          {
            type: "AgentArtifact",
            presentId: crypto.randomUUID(),
            executionGeneration: 0,
            spawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
            agentId: String(agentId),
            filename: "failed.txt",
            mimeType: "text/plain",
            title: "failed",
            contents: Buffer.from("test").toString("base64"),
          },
          testSignalContext({ runtimeId, ws: mockWs(), signalId: crypto.randomUUID() }),
        ),
      ).rejects.toThrow("publication failed");
      expect(await db.select().from(artifacts).where(eq(artifacts.taskId, taskId))).toHaveLength(0);
      const [blob] = await db.select().from(fileBlobs);
      expect(blob?.state).toBe("deleting");
      expect(storage.objects.size).toBe(1);
    } finally {
      insert.mockRestore();
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps a durable cleanup reservation when artifact bytes fail to store", async () => {
    const { db, pglite } = await createTestDatabase();
    const storage = new MemoryFileStorage();
    setFileStorageForTests("local", storage);
    vi.spyOn(storage, "put").mockRejectedValueOnce(new Error("storage unavailable"));
    try {
      const { runtimeId, agentId, taskId } = await setupAuthedTask(db);
      await expect(
        handleRuntimeSignal(
          {
            type: "AgentArtifact",
            presentId: crypto.randomUUID(),
            executionGeneration: 0,
            spawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
            agentId: String(agentId),
            filename: "failed.txt",
            mimeType: "text/plain",
            title: "failed",
            contents: Buffer.from("test").toString("base64"),
          },
          testSignalContext({ runtimeId, ws: mockWs(), signalId: crypto.randomUUID() }),
        ),
      ).rejects.toThrow("storage unavailable");
      expect(await db.select().from(artifacts).where(eq(artifacts.taskId, taskId))).toHaveLength(0);
      const [blob] = await db.select().from(fileBlobs);
      expect(blob?.state).toBe("deleting");
      expect(blob?.nextAttemptAt).not.toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
